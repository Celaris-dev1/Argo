import { describe, expect, it, vi } from "vitest";
import {
  assignShard,
  assignShardOnSleep,
  assignSleepShard,
  claimShardTakeover,
  computerShardOwner,
  forbiddenShardFlags,
  isMessagingOwner,
  leastLoadedShard,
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
  it("least-loaded shard wins, ties keep config order, exclusion works", () => {
    const loads = new Map([
      ["i", 17],
      ["k", 1],
      ["n", 0],
      ["p", 3],
    ]);
    expect(leastLoadedShard(loads, cfg)).toBe("n");
    expect(leastLoadedShard(loads, cfg, "n")).toBe("k");
    expect(leastLoadedShard(new Map(), cfg)).toBe("i");
  });
  it("assigns a stored legacy computer its shard on sleep, epoch bumped", async () => {
    const updateMany = vi.fn(async () => ({ count: 1 }));
    const groupBy = vi.fn(async () => [
      { shard: null, _count: { _all: 17 } },
      { shard: "k", _count: { _all: 1 } },
      { shard: "p", _count: { _all: 3 } },
    ]);
    const prisma = { computer: { updateMany, groupBy } } as never;
    const target = await assignShardOnSleep(
      prisma,
      { id: "computer-1", shard: null, hostEpoch: 2 },
      cfg,
    );
    // n has no running or recently suspended computers, so it is least loaded.
    expect(target).toBe("n");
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
    const groupBy = vi.fn(async () => [{ shard: null, _count: { _all: 9 } }]);
    const prisma = { computer: { updateMany, groupBy } } as never;
    // Already sharded without a rebalance target: no write is even attempted.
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
  it("rebalance target moves an already-sharded computer, CAS on its shard", async () => {
    const updateMany = vi.fn(async (_args: { where: { shard: string | null } }) => ({
      count: 1,
    }));
    const prisma = { computer: { updateMany } } as never;
    await expect(
      assignShardOnSleep(prisma, { id: "computer-1", shard: "i", hostEpoch: 4 }, cfg, "n"),
    ).resolves.toBe("n");
    expect(updateMany.mock.calls[0]![0].where.shard).toBe("i");
    // Same-shard and unknown targets are no-ops.
    await expect(
      assignShardOnSleep(prisma, { id: "computer-1", shard: "i", hostEpoch: 4 }, cfg, "i"),
    ).resolves.toBeUndefined();
    await expect(
      assignShardOnSleep(prisma, { id: "computer-1", shard: "i", hostEpoch: 4 }, cfg, "z"),
    ).resolves.toBeUndefined();
    expect(updateMany).toHaveBeenCalledOnce();
  });
  it("sleep assignment honors the assign pool, scout exclusion, and owner pin", async () => {
    const policyCfg = resolveShardConfig({
      ARGO_SHARD: "i",
      ARGO_SHARDS: "i,k,n,p,s",
      ARGO_ASSIGN_SHARDS: "k,n,p",
      ARGO_SCOUT_SHARD: "s",
      ARGO_PINNED_SHARD: "i",
      ARGO_PINNED_SHARD_USER_IDS: "user-owner",
    })!;
    for (let i = 0; i < 500; i++) {
      expect(["k", "n", "p"]).toContain(assignSleepShard(`computer-${i}`, policyCfg, "user-1"));
      expect(["k", "n", "p"]).toContain(assignShard(`bot:bot-${i}`, policyCfg, "user-1"));
      expect(assignSleepShard(`computer-${i}`, policyCfg, "user-owner")).toBe("i");
      expect(assignShard(`bot:bot-${i}`, policyCfg, "user-owner")).toBe("i");
    }
    const updateMany = vi.fn(async () => ({ count: 1 }));
    const prisma = { computer: { updateMany } } as never;
    await expect(
      assignShardOnSleep(
        prisma,
        { id: "computer-1", shard: null, hostEpoch: 0, userId: "user-owner" },
        policyCfg,
      ),
    ).resolves.toBe("i");
    expect(updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { shard: "i", hostEpoch: { increment: 1 } } }),
    );
    // An already-sharded computer is never moved by the pin.
    updateMany.mockClear();
    await expect(
      assignShardOnSleep(
        prisma,
        { id: "computer-1", shard: "k", hostEpoch: 0, userId: "user-owner" },
        policyCfg,
      ),
    ).resolves.toBeUndefined();
    expect(updateMany).not.toHaveBeenCalled();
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
