import { describe, expect, it } from "vitest";
import {
  assignShard,
  forbiddenShardFlags,
  ownsComputerShard,
  resolveShardConfig,
} from "./shard.js";

describe("shard affinity", () => {
  const cfg = resolveShardConfig({ ARGO_SHARD: "k", ARGO_SHARDS: "i,k,n,p" })!;
  it("legacy null owned by default only", () => {
    expect(ownsComputerShard(null, cfg)).toBe(false);
    expect(
      ownsComputerShard(null, resolveShardConfig({ ARGO_SHARD: "i", ARGO_SHARDS: "i,k" })),
    ).toBe(true);
    expect(ownsComputerShard("k", cfg)).toBe(true);
    expect(ownsComputerShard("n", cfg)).toBe(false);
    expect(ownsComputerShard("n", undefined)).toBe(true);
  });
  it("flags and assignment", () => {
    expect(forbiddenShardFlags(cfg)).toEqual(["shard:i", "shard:n", "shard:p"]);
    expect(["i", "k", "n", "p"]).toContain(assignShard("scope-1", cfg));
    expect(assignShard("scope-1", cfg)).toBe(assignShard("scope-1", cfg));
  });
});
