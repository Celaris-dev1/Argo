/**
 * Shard affinity: each host stack owns one shard; a computer belongs to exactly
 * one shard (null = legacy row owned by the default/first shard). Unset
 * ARGO_SHARD means single-host behaviour with no gating.
 *
 * Takeover fencing (standby hosts): there is no in-repo rotate script, so a
 * takeover is an operator sequence, fenced by `computers.hostEpoch`:
 *   1. Confirm the old host is dead or fenced off (its API/worker/supervisor
 *      stopped). Never run two stacks with the same ARGO_SHARD.
 *   2. Start the standby with ARGO_SHARD set to its own shard and the same
 *      ARGO_SHARDS list, then claim the dead shard's computers with
 *      claimShardTakeover (bumps hostEpoch, reassigns shard). Provision and
 *      idle-sleep claims CAS on shard+hostEpoch, so a revived old host loses
 *      every claim instead of re-activating a taken-over computer; its
 *      executor/API guards also refuse foreign-shard work.
 *   3. If the dead shard was the messaging owner (first in ARGO_SHARDS),
 *      promote the standby by putting it first in ARGO_SHARDS everywhere (or
 *      set ARGO_MESSAGING_OWNER=true there and =false on every other stack)
 *      before starting its API, so Telegram polling/inbox have one owner.
 *   4. Only then let runs/boot requests reach the standby: homes hydrate from
 *      object storage, so a computer whose last checkpoint never landed keeps
 *      its previous stored revision rather than the dead host's disk.
 */
import { createHash } from "node:crypto";
import type { PrismaClient } from "@argo/db";

export interface ShardConfig {
  shard: string;
  shards: string[];
  isDefault: boolean;
}

export function resolveShardConfig(
  env: Record<string, string | undefined> = process.env,
): ShardConfig | undefined {
  const shard = env.ARGO_SHARD?.trim();
  if (!shard) return undefined;
  const shards = (env.ARGO_SHARDS ?? shard)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!shards.includes(shard)) shards.unshift(shard);
  return { shard, shards, isDefault: shards[0] === shard };
}

export function ownsComputerShard(
  computerShard: string | null | undefined,
  config: ShardConfig | undefined,
): boolean {
  if (!config) return true;
  if (!computerShard) return config.isDefault;
  return computerShard === config.shard;
}

/** The shard that owns a computer row; legacy null rows belong to the default. */
export function computerShardOwner(
  computerShard: string | null | undefined,
  config: ShardConfig | undefined,
): string | undefined {
  return computerShard ?? config?.shards[0];
}

export function shardRunTopic(shard: string | null | undefined, config?: ShardConfig): string {
  const owner = shard ?? config?.shards[0];
  return owner ? `runs:ready:${owner}` : "runs:ready";
}

export function forbiddenShardFlags(config: ShardConfig | undefined): string[] {
  if (!config) return [];
  return config.shards.filter((s) => s !== config.shard).map((s) => `shard:${s}`);
}

/** Deterministic assignment for a new computer across the configured shards. */
export function assignShard(scopeKey: string, config: ShardConfig | undefined): string | undefined {
  if (!config) return undefined;
  let hash = 0;
  for (let i = 0; i < scopeKey.length; i++) hash = (hash * 31 + scopeKey.charCodeAt(i)) >>> 0;
  return config.shards[hash % config.shards.length];
}

/**
 * Deterministic assignment for a legacy computer leaving the default shard on
 * sleep. The default shard keeps a small share (weight 10 against 30 for
 * every other shard) because the legacy tail already lives there; the rest
 * spreads evenly over the other shards.
 */
export function assignSleepShard(
  scopeKey: string,
  config: ShardConfig | undefined,
): string | undefined {
  if (!config || config.shards.length < 2) return undefined;
  let hash = 0;
  for (let i = 0; i < scopeKey.length; i++) hash = (hash * 31 + scopeKey.charCodeAt(i)) >>> 0;
  const weights = config.shards.map((_, index) => (index === 0 ? 10 : 30));
  let pick = hash % weights.reduce((sum, weight) => sum + weight, 0);
  for (let i = 0; i < config.shards.length; i++) {
    pick -= weights[i]!;
    if (pick < 0) return config.shards[i];
  }
  return config.shards[config.shards.length - 1];
}

/**
 * Give a legacy (null-shard) computer its shard once idle sleep has
 * checkpointed and suspended it, so its next wake can land on any shard
 * instead of piling back onto the default host. Only a computer whose home
 * is stored in shared object storage (`homeStorageRevision` set) may move:
 * a home that exists only on the default host's disk would start empty
 * elsewhere. Already-sharded computers are left alone. The claim CASes on
 * the suspended state, null shard, host epoch, no maintenance, and no live
 * execution lease, and bumps the epoch like a takeover, so a racing wake or
 * reassignment wins and this becomes a no-op. Returns the assigned shard.
 */
export async function assignShardOnSleep(
  prisma: Pick<PrismaClient, "computer">,
  computer: { id: string; shard: string | null; hostEpoch: number },
  config: ShardConfig | undefined = resolveShardConfig(),
): Promise<string | undefined> {
  if (computer.shard) return undefined;
  const target = assignSleepShard(computer.id, config);
  if (!target) return undefined;
  const claimed = await prisma.computer.updateMany({
    where: {
      id: computer.id,
      state: "suspended",
      shard: null,
      hostEpoch: computer.hostEpoch,
      maintenanceId: null,
      executionRunId: null,
      homeStorageRevision: { not: null },
      executionLeases: { none: { expiresAt: { gt: new Date() } } },
    },
    data: { shard: target, hostEpoch: { increment: 1 } },
  });
  return claimed.count === 1 ? target : undefined;
}

/**
 * Exactly one stack runs inbound messaging (Telegram long-poll, messaging
 * webhooks/team-chat bridges, bot inbox) and drains the messaging outbox:
 * the default (first) shard, or the single host when ARGO_SHARD is unset.
 * ARGO_MESSAGING_OWNER=true/false overrides for a takeover where the shard
 * order cannot change first; set it on every stack or none.
 */
export function isMessagingOwner(env: Record<string, string | undefined> = process.env): boolean {
  const override = env.ARGO_MESSAGING_OWNER?.trim().toLowerCase();
  if (override === "true") return true;
  if (override === "false") return false;
  const config = resolveShardConfig(env);
  return !config || config.isDefault;
}

/**
 * Peer API base URL for delegating a foreign-shard computer operation, from
 * ARGO_SHARD_PEER_URLS="k=https://peer.example,n=http://10.0.0.2:3000".
 * Only operator-configured http(s) URLs count; anything else is ignored so a
 * malformed value degrades to the safe conflict instead of a stray request.
 */
export function shardPeerUrl(
  owner: string | null | undefined,
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  if (!owner) return undefined;
  for (const entry of (env.ARGO_SHARD_PEER_URLS ?? "").split(",")) {
    const eq = entry.indexOf("=");
    if (eq <= 0 || entry.slice(0, eq).trim() !== owner) continue;
    try {
      const url = new URL(entry.slice(eq + 1).trim());
      if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
      return url.toString().replace(/\/$/, "");
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** Marks a request already delegated once, so a misrouted peer never loops or acts locally. */
export const SHARD_FORWARDED_HEADER = "x-argo-shard-forwarded";
/** Authenticates the delegating shard API; see shardPeerSecret. */
export const SHARD_PEER_SECRET_HEADER = "x-argo-peer-secret";
/** The caller's Authorization, relocated when a peer edge token takes its place. */
export const SHARD_PEER_AUTHORIZATION_HEADER = "x-argo-peer-authorization";

/**
 * Bearer token for a peer API published behind a private edge (e.g. an
 * Instabox private port), from ARGO_SHARD_PEER_TOKENS="k=...,n=...". The
 * edge consumes Authorization, so delegation moves the caller's own
 * Authorization to a peer header the receiving API restores after checking
 * the peer secret below.
 */
export function shardPeerToken(
  owner: string | null | undefined,
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  if (!owner) return undefined;
  for (const entry of (env.ARGO_SHARD_PEER_TOKENS ?? "").split(",")) {
    const eq = entry.indexOf("=");
    if (eq <= 0 || entry.slice(0, eq).trim() !== owner) continue;
    return entry.slice(eq + 1).trim() || undefined;
  }
  return undefined;
}

/**
 * Shared secret authenticating a delegated computer operation between shard
 * APIs. Explicit ARGO_SHARD_PEER_SECRET wins; otherwise it is derived from
 * SCREEN_PROXY_SECRET, which every stack already shares, so no new secret
 * has to be distributed. Undefined when neither is configured: delegation
 * then carries no peer secret and receivers must not trust forwarded
 * headers (they fail safe with the usual conflict).
 */
export function shardPeerSecret(
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  const explicit = env.ARGO_SHARD_PEER_SECRET?.trim();
  if (explicit) return explicit;
  const base = env.SCREEN_PROXY_SECRET?.trim();
  if (!base) return undefined;
  return createHash("sha256").update(`argo-shard-peer:${base}`).digest("hex");
}

/**
 * Claim every computer of a dead shard for this stack's shard, bumping
 * hostEpoch so claims CASed on the old epoch fail on a revived old host.
 * Running/booting/suspending rows are left alone unless `includeActive` is
 * set, which the operator must only do once the old host is confirmed dead:
 * its containers are unreachable, so those computers restart from their last
 * stored home revision on this host. Legacy null-shard rows belong to the
 * default shard and are claimed when taking that shard over.
 */
export async function claimShardTakeover(
  prisma: Pick<PrismaClient, "computer">,
  input: { fromShard: string; includeActive?: boolean },
  config: ShardConfig | undefined = resolveShardConfig(),
): Promise<number> {
  if (!config) throw new Error("claimShardTakeover needs ARGO_SHARD set on the standby");
  if (input.fromShard === config.shard) throw new Error("cannot take over this stack's own shard");
  if (!config.shards.includes(input.fromShard))
    throw new Error(`unknown shard ${input.fromShard}; not in ARGO_SHARDS`);
  const claimed = await prisma.computer.updateMany({
    where: {
      OR: [
        { shard: input.fromShard },
        ...(input.fromShard === config.shards[0] ? [{ shard: null }] : []),
      ],
      ...(input.includeActive ? {} : { state: { notIn: ["running", "booting", "suspending"] } }),
    },
    data: { shard: config.shard, hostEpoch: { increment: 1 } },
  });
  return claimed.count;
}
