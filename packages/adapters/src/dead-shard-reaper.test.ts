import type { PrismaClient } from "@argo/db";
import { describe, expect, it, vi } from "vitest";
import { reconcileDeadShardRuns } from "./dead-shard-reaper.js";
import { claimShardTakeover, resolveShardConfig } from "./shard.js";

const now = new Date("2026-12-17T19:00:00.000Z");
const config = resolveShardConfig({
  ARGO_SHARD: "j",
  ARGO_SHARDS: "n,g,j,f,e",
  ARGO_ASSIGN_SHARDS: "n,g,j,f",
})!;

function computer(overrides: Record<string, unknown> = {}) {
  return {
    id: "computer-1",
    shard: "k",
    hostEpoch: 2,
    state: "running",
    homeStorageRevision: "rev-1",
    maintenanceId: null,
    executionRunId: null,
    restorePending: false,
    ...overrides,
  };
}

describe("reconcileDeadShardRuns", () => {
  it("reassigns a checkpointed trapped computer and wakes its runs", async () => {
    const runFindMany = vi.fn(async () => [{ id: "run-1", bot: { computer: computer() } }]);
    const computerUpdateMany = vi.fn(async () => ({ count: 1 }));
    const runUpdateMany = vi.fn(async () => ({ count: 1 }));
    const prisma = {
      run: { findMany: runFindMany, updateMany: runUpdateMany },
      computer: {
        updateMany: computerUpdateMany,
        groupBy: vi.fn(async () => [
          { shard: "n", _count: { _all: 5 } },
          { shard: "g", _count: { _all: 1 } },
          { shard: "j", _count: { _all: 3 } },
          { shard: "f", _count: { _all: 3 } },
        ]),
      },
    } as unknown as PrismaClient;
    await expect(reconcileDeadShardRuns({ prisma, now, batchSize: 100, config })).resolves.toBe(1);
    expect(computerUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "computer-1", shard: "k", hostEpoch: 2 }),
        data: expect.objectContaining({
          shard: "g",
          state: "suspended",
          controlHolder: "none",
          runningSince: null,
        }),
      }),
    );
    expect(runUpdateMany).toHaveBeenCalledWith({
      where: { status: "queued", bot: { computerId: "computer-1" } },
      data: { wakeAt: now },
    });
    const where = (runFindMany.mock.calls[0] as unknown as [{ where: never }])[0].where;
    expect(where).toMatchObject({
      status: "queued",
      bot: { computer: { shard: { not: null, notIn: ["n", "g", "j", "f", "e"] } } },
    });
  });

  it("leaves a no-checkpoint computer stranded instead of starting an empty home", async () => {
    const computerUpdateMany = vi.fn(async () => ({ count: 1 }));
    const prisma = {
      run: {
        findMany: vi.fn(async () => [
          { id: "run-1", bot: { computer: computer({ homeStorageRevision: null }) } },
        ]),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
      computer: {
        updateMany: computerUpdateMany,
        groupBy: vi.fn(async () => []),
      },
    } as unknown as PrismaClient;
    await expect(reconcileDeadShardRuns({ prisma, now, batchSize: 100, config })).resolves.toBe(0);
    expect(computerUpdateMany).not.toHaveBeenCalled();
  });
});

describe("claimShardTakeover legacy source", () => {
  it("claims a shard removed from ARGO_SHARDS when the operator allows it", async () => {
    const updateMany = vi.fn(async () => ({ count: 4 }));
    const prisma = { computer: { updateMany } } as never;
    await expect(
      claimShardTakeover(
        prisma,
        { fromShard: "k", includeActive: true, allowLegacyShard: true },
        config,
      ),
    ).resolves.toBe(4);
    expect(updateMany).toHaveBeenCalledWith({
      where: { OR: [{ shard: "k" }] },
      data: expect.objectContaining({
        shard: "j",
        state: "suspended",
        controlHolder: "none",
        runningSince: null,
      }),
    });
    await expect(claimShardTakeover(prisma, { fromShard: "k" }, config)).rejects.toThrow(/unknown/);
  });
});
