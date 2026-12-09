import { describe, expect, it, vi } from "vitest";
import {
  assignShard,
  assignShardOnSleep,
  assignSleepShard,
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
  it("sleep assignment weights the default shard 10 against 30 for the rest", () => {
    const counts = new Map<string, number>();
    for (let i = 0; i < 4000; i++) {
      const shard = assignSleepShard(`computer-${i}`, cfg)!;
      counts.set(shard, (counts.get(shard) ?? 0) + 1);
    }
    // Expected shares of 100: i 10, k/n/p 30 each; allow hash variance.
    expect(counts.get("i")).toBeGreaterThan(200);
    expect(counts.get("i")).toBeLessThan(600);
    for (const shard of ["k", "n", "p"]) {
      expect(counts.get(shard)).toBeGreaterThan(1000);
      expect(counts.get(shard)).toBeLessThan(1400);
    }
    expect(assignSleepShard("computer-1", cfg)).toBe(assignSleepShard("computer-1", cfg));
    expect(assignSleepShard("computer-1", undefined)).toBeUndefined();
    expect(
      assignSleepShard("computer-1", resolveShardConfig({ ARGO_SHARD: "i", ARGO_SHARDS: "i" })),
    ).toBeUndefined();
  });
  it("assigns a stored legacy computer its shard on sleep, epoch bumped", async () => {
    const updateMany = vi.fn(async () => ({ count: 1 }));
    const prisma = { computer: { updateMany } } as never;
    const target = await assignShardOnSleep(
      prisma,
      { id: "computer-1", shard: null, hostEpoch: 2 },
      cfg,
    );
    expect(target).toBe(assignSleepShard("computer-1", cfg));
    expect(updateMany).toHaveBeenCalledWith({
      where: {
        id: "computer-1",
        state: "suspended",
        shard: null,
        hostEpoch: 2,
        maintenanceId: null,
        executionRunId: null,
        homeStorageRevision: { not: null },
        executionLeases: { none: { expiresAt: { gt: expect.any(Date) } } },
      },
      data: { shard: target, hostEpoch: { increment: 1 } },
    });
  });
  it("leaves already-sharded and unstored or raced computers unchanged", async () => {
    const updateMany = vi.fn(async (_args: { where: { homeStorageRevision?: unknown } }) => ({
      count: 0,
    }));
    const prisma = { computer: { updateMany } } as never;
    // Already sharded: no write is even attempted.
    await expect(
      assignShardOnSleep(prisma, { id: "computer-1", shard: "k", hostEpoch: 0 }, cfg),
    ).resolves.toBeUndefined();
    expect(updateMany).not.toHaveBeenCalled();
    // Non-stored home or a lost CAS/lease race: the guarded claim matches
    // nothing, so the row stays legacy for the next sleep.
    await expect(
      assignShardOnSleep(prisma, { id: "computer-1", shard: null, hostEpoch: 0 }, cfg),
    ).resolves.toBeUndefined();
    expect(updateMany).toHaveBeenCalledOnce();
    expect(updateMany.mock.calls[0]![0].where.homeStorageRevision).toEqual({ not: null });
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
