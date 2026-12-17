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
import type { PrismaClient } from "@argo/db";
import type { ShardAssignmentPolicy } from "@argo/db/shard-assignment";
import {
  pickAssignedShard,
  pickAssignedSleepShard,
  resolveShardAssignmentPolicy,
} from "@argo/db/shard-assignment";

export interface ShardConfig {
  shard: string;
  shards: string[];
  isDefault: boolean;
  /** General-assignment pool, scout exclusion, and owner pin; see @argo/db. */
  assignment: ShardAssignmentPolicy;
}

export function resolveShardConfig(
  env: Record<string, string | undefined> = process.env,
): ShardConfig | undefined {
  const shard = env.ARGO_SHARD?.trim();
  if (!shard) return undefined;
  const assignment = resolveShardAssignmentPolicy(env)!;
  const { shards } = assignment;
  return { shard, shards, isDefault: shards[0] === shard, assignment };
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

/**
 * Deterministic assignment for a new computer across the general-assignment
 * pool (ARGO_ASSIGN_SHARDS, scout shard excluded), or the pinned shard for
 * a pinned user. New-computer creation itself assigns in @argo/db; this is
 * the same policy for callers here.
 */
export function assignShard(
  scopeKey: string,
  config: ShardConfig | undefined,
  userId?: string,
): string | undefined {
  return pickAssignedShard(scopeKey, config?.assignment, userId);
}

/**
 * Running load per shard: computers up now, plus ones suspended in the last
 * two hours. The recent suspensions count because a rebalance assigns a
 * batch of sleeping computers at once; counting only running rows would send
 * the whole batch to whichever shard looked emptiest first. Legacy null rows
 * count against the default shard.
 */
export async function shardLoads(
  prisma: Pick<PrismaClient, "computer">,
  config: ShardConfig,
  now: Date = new Date(),
  options: { runningOnly?: boolean } = {},
): Promise<Map<string, number>> {
  const loads = new Map(config.shards.map((shard) => [shard, 0]));
  const rows = await prisma.computer.groupBy({
    by: ["shard"],
    where: options.runningOnly
      ? // Rebalance decisions compare bots actually up per host. Counting
        // recently suspended rows here would let a bulk reassignment of
        // sleeping computers (which stamps updatedAt on every moved row)
        // make the receiving shard look overloaded for hours and suppress
        // rebalancing on the shard that really holds the running bots.
        { state: { in: ["running", "booting", "suspending"] } }
      : {
          OR: [
            { state: { in: ["running", "booting", "suspending"] } },
            {
              state: "suspended",
              updatedAt: { gt: new Date(now.getTime() - 2 * 60 * 60 * 1000) },
            },
          ],
        },
    _count: { _all: true },
  });
  for (const row of rows) {
    const owner = row.shard ?? config.shards[0]!;
    if (loads.has(owner)) loads.set(owner, loads.get(owner)! + row._count._all);
  }
  return loads;
}

/**
 * The least-loaded general-assignment shard, optionally excluding one; ties
 * keep config order. Shards outside the assign pool (the scout shard) never
 * receive a rebalance or sleep assignment.
 */
export function leastLoadedShard(
  loads: Map<string, number>,
  config: Pick<ShardConfig, "shards"> & { assignment?: ShardAssignmentPolicy },
  exclude?: string,
): string | undefined {
  let best: string | undefined;
  for (const shard of config.assignment?.assignShards ?? config.shards) {
    if (shard === exclude) continue;
    if (best === undefined || (loads.get(shard) ?? 0) < (loads.get(best) ?? 0)) best = shard;
  }
  return best;
}

/**
 * Deterministic assignment for a legacy computer leaving the default shard
 * on sleep: the general pool with the default shard weighted 10 against 30
 * for the rest, or the pinned shard for a pinned user.
 */
export function assignSleepShard(
  scopeKey: string,
  config: ShardConfig | undefined,
  userId?: string,
): string | undefined {
  return pickAssignedSleepShard(scopeKey, config?.assignment, userId);
}

/**
 * Give a computer its shard once idle sleep has checkpointed and suspended
 * it, so its next wake lands on the least-loaded host instead of piling back
 * onto the default. A legacy (null-shard) computer always takes a shard; an
 * already-sharded one only moves when `target` names another shard, which is
 * how the rebalance sweep spreads an overloaded host. Only a computer whose
 * home is stored in shared object storage (`homeStorageRevision` set) may
 * move: a home that exists only on one host's disk would start empty
 * elsewhere. The claim CASes on the suspended state, the current shard, host
 * epoch, no maintenance, and no live execution lease, and bumps the epoch
 * like a takeover, so a racing wake or reassignment wins and this becomes a
 * no-op. Returns the assigned shard.
 */
export async function assignShardOnSleep(
  prisma: Pick<PrismaClient, "computer">,
  computer: { id: string; shard: string | null; hostEpoch: number; userId?: string },
  config: ShardConfig | undefined = resolveShardConfig(),
  target?: string,
): Promise<string | undefined> {
  if (!config || config.shards.length < 2) return undefined;
  const owner = computer.shard ?? config.shards[0]!;
  const { assignment } = config;
  const pinned =
    computer.userId && assignment.pinnedShard && assignment.pinnedUserIds.includes(computer.userId)
      ? assignment.pinnedShard
      : undefined;
  let destination: string | undefined;
  if (target !== undefined) {
    // A rebalance target must be a general-assignment shard (never the
    // scout shard), unless it is this computer's pinned shard.
    if (!assignment.assignShards.includes(target) && target !== pinned) return undefined;
    if (target === owner) return undefined;
    destination = target;
  } else if (computer.shard) {
    return undefined;
  } else if (pinned) {
    destination = pinned;
  } else {
    destination = leastLoadedShard(await shardLoads(prisma, config), config);
    if (!destination || destination === owner) return undefined;
  }
  if (!destination) return undefined;
  const claimed = await prisma.computer.updateMany({
    where: {
      id: computer.id,
      state: "suspended",
      shard: computer.shard,
      hostEpoch: computer.hostEpoch,
      maintenanceId: null,
      executionRunId: null,
      homeStorageRevision: { not: null },
      executionLeases: { none: { expiresAt: { gt: new Date() } } },
    },
    data: { shard: destination, hostEpoch: { increment: 1 } },
  });
  return claimed.count === 1 ? destination : undefined;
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
  input: { fromShard: string; includeActive?: boolean; allowLegacyShard?: boolean },
  config: ShardConfig | undefined = resolveShardConfig(),
): Promise<number> {
  if (!config) throw new Error("claimShardTakeover needs ARGO_SHARD set on the standby");
  if (input.fromShard === config.shard) throw new Error("cannot take over this stack's own shard");
  // A dead shard is usually removed from ARGO_SHARDS before anyone claims
  // its computers; the operator names it explicitly to allow that source.
  const legacy = !config.shards.includes(input.fromShard);
  if (legacy && !input.allowLegacyShard)
    throw new Error(`unknown shard ${input.fromShard}; not in ARGO_SHARDS`);
  const claimed = await prisma.computer.updateMany({
    where: {
      OR: [
        { shard: input.fromShard },
        ...(input.fromShard === config.shards[0] ? [{ shard: null }] : []),
      ],
      ...(input.includeActive ? {} : { state: { notIn: ["running", "booting", "suspending"] } }),
    },
    data: {
      shard: config.shard,
      hostEpoch: { increment: 1 },
      // Computers taken from a legacy dead host restart from their stored
      // home; stale running/control state from that host must not carry over.
      ...(legacy && input.includeActive
        ? {
            state: "suspended",
            controlHolder: "none",
            controlLeaseId: null,
            controlLeaseExpiresAt: null,
            controlBotId: null,
            controlRunId: null,
            runningSince: null,
          }
        : {}),
    },
  });
  return claimed.count;
}
