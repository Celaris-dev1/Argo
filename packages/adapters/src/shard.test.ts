import { describe, expect, it, vi } from "vitest";
import {
  assignShard,
  claimShardTakeover,
  computerShardOwner,
  forbiddenShardFlags,
  isMessagingOwner,
  ownsComputerShard,
  resolveShardConfig,
  shardPeerUrl,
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
  it("messaging owner is the default shard, or any single host", () => {
    expect(isMessagingOwner({})).toBe(true);
    expect(isMessagingOwner({ ARGO_SHARD: "i", ARGO_SHARDS: "i,k" })).toBe(true);
    expect(isMessagingOwner({ ARGO_SHARD: "k", ARGO_SHARDS: "i,k" })).toBe(false);
    expect(
      isMessagingOwner({ ARGO_SHARD: "k", ARGO_SHARDS: "i,k", ARGO_MESSAGING_OWNER: "true" }),
    ).toBe(true);
    expect(
      isMessagingOwner({ ARGO_SHARD: "i", ARGO_SHARDS: "i,k", ARGO_MESSAGING_OWNER: "false" }),
    ).toBe(false);
  });
  it("peer urls come only from the operator map", () => {
    const env = { ARGO_SHARD_PEER_URLS: "k=https://peer.example/,n=ftp://bad.example" };
    expect(shardPeerUrl("k", env)).toBe("https://peer.example");
    expect(shardPeerUrl("n", env)).toBeUndefined();
    expect(shardPeerUrl("p", env)).toBeUndefined();
    expect(computerShardOwner(null, cfg)).toBe("i");
    expect(computerShardOwner("n", cfg)).toBe("n");
  });
  it("takeover claims the dead shard and bumps the epoch fence", async () => {
    const updateMany = vi.fn(async () => ({ count: 3 }));
    const prisma = { computer: { updateMany } } as never;
    await expect(claimShardTakeover(prisma, { fromShard: "i" }, cfg)).resolves.toBe(3);
    expect(updateMany).toHaveBeenCalledWith({
      where: {
        OR: [{ shard: "i" }, { shard: null }],
        state: { notIn: ["running", "booting", "suspending"] },
      },
      data: { shard: "k", hostEpoch: { increment: 1 } },
    });
    await expect(claimShardTakeover(prisma, { fromShard: "k" }, cfg)).rejects.toThrow(/own shard/);
    await expect(claimShardTakeover(prisma, { fromShard: "z" }, cfg)).rejects.toThrow(/unknown/);
    await expect(claimShardTakeover(prisma, { fromShard: "i" }, undefined)).rejects.toThrow(
      /ARGO_SHARD/,
    );
  });
});
