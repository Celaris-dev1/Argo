import { runContinueJob } from "@argo/adapter-kit";
import { describe, expect, it, vi } from "vitest";
import type { ExecutorDeps } from "./executor-deps.js";
import {
  isRunStalled,
  RUN_STALL_TIMEOUT_MS,
  renewRunLease,
  startNextWaitingRun,
} from "./run-lifecycle.js";

function deps(next: { id: string } | null) {
  const findFirst = vi.fn(async () => next);
  const enqueue = vi.fn(async () => undefined);
  return {
    deps: { prisma: { run: { findFirst } }, jobs: { enqueue } } as unknown as ExecutorDeps,
    findFirst,
    enqueue,
  };
}

describe("starting the next run waiting for a bot's computer", () => {
  it("starts the oldest other due run of the bot, leaving failure backoff alone", async () => {
    vi.useFakeTimers({ now: new Date("2026-10-28T12:00:00Z") });
    try {
      const f = deps({ id: "waiting" });
      await startNextWaitingRun(f.deps, "bot", "finished");
      expect(f.findFirst).toHaveBeenCalledWith({
        where: {
          botId: "bot",
          status: "queued",
          id: { not: "finished" },
          OR: [{ wakeAt: null }, { wakeAt: { lte: new Date("2026-10-28T12:00:00Z") } }],
        },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        select: { id: true },
      });
      expect(f.enqueue).toHaveBeenCalledExactlyOnceWith(runContinueJob("waiting"));
    } finally {
      vi.useRealTimers();
    }
  });

  it("does nothing when no run is waiting", async () => {
    const f = deps(null);
    await startNextWaitingRun(f.deps, "bot", "finished");
    expect(f.enqueue).not.toHaveBeenCalled();
  });
});

describe("run stall watchdog", () => {
  it("is not stalled at or before the timeout, and stalled just past it", () => {
    const lastProgressAt = 1_000_000;
    expect(isRunStalled(lastProgressAt, lastProgressAt)).toBe(false);
    expect(isRunStalled(lastProgressAt, lastProgressAt + RUN_STALL_TIMEOUT_MS - 1)).toBe(false);
    expect(isRunStalled(lastProgressAt, lastProgressAt + RUN_STALL_TIMEOUT_MS)).toBe(false);
    expect(isRunStalled(lastProgressAt, lastProgressAt + RUN_STALL_TIMEOUT_MS + 1)).toBe(true);
  });
});

describe("renewing a run lease", () => {
  function renewDeps(count: number) {
    const updateMany = vi.fn(async () => ({ count }));
    return {
      deps: { prisma: { run: { updateMany } } } as unknown as ExecutorDeps,
      updateMany,
    };
  }

  it("only renews a lease that has not expired yet", async () => {
    vi.useFakeTimers({ now: new Date("2026-10-28T12:00:00Z") });
    try {
      const f = renewDeps(1);
      await expect(renewRunLease(f.deps, "run-1", "worker-1", 3)).resolves.toBe(true);
      expect(f.updateMany).toHaveBeenCalledExactlyOnceWith({
        where: {
          id: "run-1",
          status: "running",
          leaseOwner: "worker-1",
          leaseFence: 3,
          leaseExpiresAt: { gt: new Date("2026-10-28T12:00:00Z") },
        },
        data: { leaseExpiresAt: new Date("2026-10-28T12:05:00Z") },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports failure when no row matched, as for an expired lease", async () => {
    const f = renewDeps(0);
    await expect(renewRunLease(f.deps, "run-1", "worker-1", 3)).resolves.toBe(false);
  });
});
