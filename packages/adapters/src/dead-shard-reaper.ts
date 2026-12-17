import type { PrismaClient } from "@argo/db";
import { getLogger } from "@argo/logging";
import { leastLoadedShard, resolveShardConfig, shardLoads } from "./shard.js";

/** A queued run on a dead shard is trapped, not merely slow, after this long. */
export const DEAD_SHARD_TRAP_MS = 30 * 60 * 1000;

/**
 * Rescue queued runs whose computer sits on a shard no live stack owns
 * (removed from ARGO_SHARDS, e.g. a host whose keys were revoked). Nobody
 * subscribes to that shard's wakeup topic and every worker scans only its
 * own shard, so such runs would queue forever. A computer with a stored
 * home checkpoint is CAS-reassigned to the least-loaded assignment shard
 * (epoch bumped, suspended so it hydrates from the checkpoint, stale
 * control cleared) and its runs are woken. A computer with no checkpoint
 * stays put: moving it would start an empty home and forfeit any home
 * still only on the dead host. Its queued runs are failed user-visibly by
 * the zombie reaper once they pass a day old.
 */
export async function reconcileDeadShardRuns(deps: {
  prisma: PrismaClient;
  now: Date;
  batchSize: number;
  config?: ReturnType<typeof resolveShardConfig>;
}): Promise<number> {
  const config = deps.config ?? resolveShardConfig();
  if (!config) return 0;
  const trappedBefore = new Date(deps.now.getTime() - DEAD_SHARD_TRAP_MS);
  const runs = await deps.prisma.run.findMany({
    where: {
      status: "queued",
      createdAt: { lte: trappedBefore },
      OR: [{ wakeAt: null }, { wakeAt: { lte: deps.now } }],
      bot: {
        computer: {
          shard: { not: null, notIn: config.shards },
        },
      },
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take: deps.batchSize,
    select: {
      id: true,
      bot: {
        select: {
          computer: {
            select: {
              id: true,
              shard: true,
              hostEpoch: true,
              state: true,
              homeStorageRevision: true,
              maintenanceId: true,
              executionRunId: true,
              restorePending: true,
            },
          },
        },
      },
    },
  });
  const computers = new Map<string, NonNullable<(typeof runs)[number]["bot"]["computer"]>>();
  for (const run of runs) {
    const computer = run.bot.computer;
    if (computer) computers.set(computer.id, computer);
  }
  if (computers.size === 0) return 0;
  const loads = await shardLoads(deps.prisma, config, deps.now);
  let rescued = 0;
  for (const computer of computers.values()) {
    if (
      !computer.shard ||
      !computer.homeStorageRevision ||
      computer.maintenanceId ||
      computer.executionRunId ||
      computer.restorePending ||
      computer.state === "error"
    ) {
      getLogger().warn("run.dead_shard_stranded", {
        "computer.id": computer.id,
        shard: computer.shard,
        checkpointed: Boolean(computer.homeStorageRevision),
      });
      continue;
    }
    const destination = leastLoadedShard(loads, config);
    if (!destination) continue;
    const claimed = await deps.prisma.computer.updateMany({
      where: {
        id: computer.id,
        shard: computer.shard,
        hostEpoch: computer.hostEpoch,
        maintenanceId: null,
        executionRunId: null,
        homeStorageRevision: { not: null },
        executionLeases: { none: { expiresAt: { gt: deps.now } } },
      },
      data: {
        shard: destination,
        hostEpoch: { increment: 1 },
        state: "suspended",
        controlHolder: "none",
        controlLeaseId: null,
        controlLeaseExpiresAt: null,
        controlBotId: null,
        controlRunId: null,
        runningSince: null,
      },
    });
    if (claimed.count !== 1) continue;
    loads.set(destination, (loads.get(destination) ?? 0) + 1);
    rescued += 1;
    const woken = await deps.prisma.run.updateMany({
      where: {
        status: "queued",
        bot: { computerId: computer.id },
      },
      data: { wakeAt: deps.now },
    });
    getLogger().warn("run.dead_shard_rescued", {
      "computer.id": computer.id,
      from_shard: computer.shard,
      to_shard: destination,
      runs_woken: woken.count,
    });
  }
  return rescued;
}
