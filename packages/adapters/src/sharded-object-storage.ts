import { createHash } from "node:crypto";
import type { ObjectStorage } from "@argo/adapter-kit";
import type { S3ObjectStorageConfig } from "./s3-object-storage.js";
import { S3ObjectStorage } from "./s3-object-storage.js";

/**
 * Several object stores behind one interface, so a deployment can spread homes
 * across buckets (for example free-tier buckets on more than one account).
 * Each key lives on exactly one shard, chosen by hashing the key's first two
 * path segments, so every revision of one home stays on the same shard and
 * routing never changes unless the shard list itself changes.
 */
export class ShardedObjectStorage implements ObjectStorage {
  constructor(private readonly shards: readonly ObjectStorage[]) {
    if (!shards.length) throw new Error("Sharded object storage needs at least one shard");
  }

  private shardFor(key: string): ObjectStorage {
    const home = key.split("/").slice(0, 2).join("/");
    const digest = createHash("sha256").update(home).digest();
    return this.shards[digest.readUInt32BE(0) % this.shards.length] as ObjectStorage;
  }

  async put(key: string, body: AsyncIterable<Uint8Array>): Promise<void> {
    return this.shardFor(key).put(key, body);
  }

  async *get(key: string): AsyncGenerator<Uint8Array> {
    yield* this.shardFor(key).get(key);
  }

  async *list(prefix: string): AsyncGenerator<{ key: string; lastModified: Date }> {
    for (const shard of this.shards) yield* shard.list(prefix);
  }

  async delete(keys: readonly string[]): Promise<void> {
    const byShard = new Map<ObjectStorage, string[]>();
    for (const key of keys) {
      const shard = this.shardFor(key);
      byShard.set(shard, [...(byShard.get(shard) ?? []), key]);
    }
    await Promise.all([...byShard].map(([shard, shardKeys]) => shard.delete(shardKeys)));
  }
}

/**
 * `OBJECT_STORAGE_SHARDS` is a JSON array of S3 connection objects with the
 * same fields as the single-bucket settings (`bucket`, `endpoint`, `region`,
 * `accessKeyId`, `secretAccessKey`, `prefix`, `pathStyle`). It takes
 * precedence over `OBJECT_STORAGE_BUCKET` when set.
 */
export function shardedObjectStorageFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): ShardedObjectStorage | undefined {
  const raw = env.OBJECT_STORAGE_SHARDS?.trim();
  if (!raw) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("OBJECT_STORAGE_SHARDS must be a JSON array of S3 connection objects");
  }
  if (!Array.isArray(parsed) || !parsed.length)
    throw new Error("OBJECT_STORAGE_SHARDS must be a non-empty JSON array");
  const shards = parsed.map((entry, index) => {
    const config = entry as Partial<S3ObjectStorageConfig>;
    if (!config.bucket || !config.accessKeyId || !config.secretAccessKey)
      throw new Error(
        `OBJECT_STORAGE_SHARDS[${index}] needs bucket, accessKeyId and secretAccessKey`,
      );
    if (config.endpoint && !/^https?:\/\//.test(config.endpoint))
      throw new Error(`OBJECT_STORAGE_SHARDS[${index}].endpoint must be an http(s) URL`);
    return new S3ObjectStorage({
      bucket: config.bucket,
      endpoint: config.endpoint || undefined,
      region: config.region || "us-east-1",
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
      prefix: config.prefix ? `${config.prefix.replace(/^\/+|\/+$/g, "")}/` : "",
      pathStyle: config.pathStyle === true,
    });
  });
  return new ShardedObjectStorage(shards);
}
