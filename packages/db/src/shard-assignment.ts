/**
 * Which shard a newly assigned computer lands on. All settings are optional;
 * with none of the assignment settings set, assignment hashes across every
 * shard in ARGO_SHARDS exactly as before.
 *
 * - ARGO_ASSIGN_SHARDS: comma-separated subset of ARGO_SHARDS eligible for
 *   general assignment (new computers and legacy computers assigned on
 *   sleep). Shards left out still own the computers already on them; they
 *   just receive no new assignments.
 * - ARGO_SCOUT_SHARD: a shard reserved for scout-profile computers. It is
 *   always excluded from general assignment, even if listed in
 *   ARGO_ASSIGN_SHARDS, so a paid-profile computer can never land there.
 *   Nothing routes scout computers to it yet: the profile is only known to
 *   the SANDBOX_COMPUTER_PROFILE_URL hook at provision time in the adapters
 *   package, after the computer row (and its shard) already exists, and
 *   computer creation runs inside database transactions, so the hook cannot
 *   be consulted here. Routing scouts there needs that hook resolved before
 *   creation (or a profile stored on the user/computer row) and passed into
 *   assignment; until then scout computers keep landing on general shards.
 * - ARGO_PINNED_SHARD + ARGO_PINNED_SHARD_USER_IDS: computers belonging to
 *   the listed user ids are always assigned the pinned shard, overriding
 *   the general pool and the scout exclusion. The operator resolves which
 *   user id to pin; no identity is baked into the code.
 *
 * A scout or pinned shard that is not in ARGO_SHARDS is ignored rather than
 * breaking computer creation on a misconfiguration, as are unknown entries
 * in ARGO_ASSIGN_SHARDS. An ARGO_ASSIGN_SHARDS with no usable entry falls
 * back to every shard except the scout shard. Assignment only ever sets the
 * shard of a new or legacy (null-shard) computer; it never moves a computer
 * that already has a shard.
 */
export interface ShardAssignmentPolicy {
  /** Every shard in ARGO_SHARDS; the first is the default shard. */
  shards: string[];
  /** Shards eligible for general assignment, in ARGO_SHARDS order. */
  assignShards: string[];
  scoutShard?: string;
  pinnedShard?: string;
  pinnedUserIds: string[];
}

function parseShardList(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Undefined when ARGO_SHARD is unset: single-host, no assignment. */
export function resolveShardAssignmentPolicy(
  env: Record<string, string | undefined> = process.env,
): ShardAssignmentPolicy | undefined {
  const shard = env.ARGO_SHARD?.trim();
  if (!shard) return undefined;
  const shards = parseShardList(env.ARGO_SHARDS ?? shard);
  if (!shards.includes(shard)) shards.unshift(shard);
  const scout = env.ARGO_SCOUT_SHARD?.trim();
  const scoutShard = scout && shards.includes(scout) ? scout : undefined;
  const pinned = env.ARGO_PINNED_SHARD?.trim();
  const pinnedShard = pinned && shards.includes(pinned) ? pinned : undefined;
  const requested = parseShardList(env.ARGO_ASSIGN_SHARDS);
  let assignShards = shards.filter(
    (s) => s !== scoutShard && (requested.length === 0 || requested.includes(s)),
  );
  if (assignShards.length === 0) assignShards = shards.filter((s) => s !== scoutShard);
  return {
    shards,
    assignShards,
    ...(scoutShard ? { scoutShard } : {}),
    ...(pinnedShard ? { pinnedShard } : {}),
    pinnedUserIds: pinnedShard ? parseShardList(env.ARGO_PINNED_SHARD_USER_IDS) : [],
  };
}

function shardHash(scopeKey: string): number {
  let hash = 0;
  for (let i = 0; i < scopeKey.length; i++) hash = (hash * 31 + scopeKey.charCodeAt(i)) >>> 0;
  return hash;
}

function pinnedShardFor(
  policy: ShardAssignmentPolicy,
  userId: string | undefined,
): string | undefined {
  return userId && policy.pinnedShard && policy.pinnedUserIds.includes(userId)
    ? policy.pinnedShard
    : undefined;
}

/** Deterministic general assignment for a new computer, honoring the pin. */
export function pickAssignedShard(
  scopeKey: string,
  policy: ShardAssignmentPolicy | undefined,
  userId?: string,
): string | undefined {
  if (!policy) return undefined;
  const pinned = pinnedShardFor(policy, userId);
  if (pinned) return pinned;
  if (policy.assignShards.length === 0) return undefined;
  return policy.assignShards[shardHash(scopeKey) % policy.assignShards.length];
}

/**
 * Deterministic assignment for a legacy computer leaving the default shard
 * on sleep. The default shard keeps a small share (weight 10 against 30 for
 * every other eligible shard) because the legacy tail already lives there.
 * A pinned user's computer goes to the pinned shard instead.
 */
export function pickAssignedSleepShard(
  scopeKey: string,
  policy: ShardAssignmentPolicy | undefined,
  userId?: string,
): string | undefined {
  if (!policy || policy.shards.length < 2) return undefined;
  const pinned = pinnedShardFor(policy, userId);
  if (pinned) return pinned;
  if (policy.assignShards.length === 0) return undefined;
  const weights = policy.assignShards.map((s) => (s === policy.shards[0] ? 10 : 30));
  let pick = shardHash(scopeKey) % weights.reduce((sum, weight) => sum + weight, 0);
  for (let i = 0; i < policy.assignShards.length; i++) {
    pick -= weights[i]!;
    if (pick < 0) return policy.assignShards[i];
  }
  return policy.assignShards[policy.assignShards.length - 1];
}
