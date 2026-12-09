/**
 * Shard affinity: each host stack owns one shard; a computer belongs to exactly
 * one shard (null = legacy row owned by the default/first shard). Unset
 * ARGO_SHARD means single-host behaviour with no gating.
 */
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
