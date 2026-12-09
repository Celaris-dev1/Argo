import { describe, expect, it } from "vitest";
import { MemoryObjectStorage, objectStorageConformance } from "./object-storage.test-support.js";
import { ShardedObjectStorage, shardedObjectStorageFromEnv } from "./sharded-object-storage.js";

describe("ShardedObjectStorage", () => {
  objectStorageConformance(
    async () => new ShardedObjectStorage([new MemoryObjectStorage(), new MemoryObjectStorage()]),
  );

  it("keeps every revision of one home on one shard", async () => {
    const shards = [
      new MemoryObjectStorage(),
      new MemoryObjectStorage(),
      new MemoryObjectStorage(),
    ];
    const storage = new ShardedObjectStorage(shards);
    const body = async function* () {
      yield Buffer.from("x");
    };
    for (let revision = 0; revision < 5; revision++)
      await storage.put(`homes/abc/rev-${revision}`, body());
    const used = shards.filter((shard) => shard.objects.size > 0);
    expect(used).toHaveLength(1);
    expect(used[0]?.objects.size).toBe(5);
  });

  it("spreads different homes across shards", async () => {
    const shards = [
      new MemoryObjectStorage(),
      new MemoryObjectStorage(),
      new MemoryObjectStorage(),
    ];
    const storage = new ShardedObjectStorage(shards);
    const body = async function* () {
      yield Buffer.from("x");
    };
    for (let home = 0; home < 30; home++) await storage.put(`homes/home-${home}/rev-1`, body());
    expect(shards.every((shard) => shard.objects.size > 0)).toBe(true);
  });
});

describe("shardedObjectStorageFromEnv", () => {
  it("is unset without the variable", () => {
    expect(shardedObjectStorageFromEnv({})).toBeUndefined();
  });

  it("rejects malformed shard lists", () => {
    expect(() => shardedObjectStorageFromEnv({ OBJECT_STORAGE_SHARDS: "nope" })).toThrow();
    expect(() => shardedObjectStorageFromEnv({ OBJECT_STORAGE_SHARDS: "[]" })).toThrow();
    expect(() =>
      shardedObjectStorageFromEnv({ OBJECT_STORAGE_SHARDS: '[{"bucket":"b"}]' }),
    ).toThrow();
  });

  it("builds shards from connection objects", () => {
    const storage = shardedObjectStorageFromEnv({
      OBJECT_STORAGE_SHARDS: JSON.stringify([
        {
          bucket: "one",
          endpoint: "https://storage.example.invalid",
          accessKeyId: "a",
          secretAccessKey: "b",
          pathStyle: true,
        },
        { bucket: "two", accessKeyId: "c", secretAccessKey: "d" },
      ]),
    });
    expect(storage).toBeInstanceOf(ShardedObjectStorage);
  });
});
