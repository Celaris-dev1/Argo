import type { JobPublisher } from "@argo/adapter-kit";
import { computerSleepJob } from "@argo/adapter-kit";
import type { PrismaClient } from "@argo/db";
import { describe, expect, it, vi } from "vitest";
import { withComputerSleepTimeout } from "./computer-idle.js";
import { reconcileZombieRuns } from "./stuck-work.js";

const now = new Date("2026-12-17T18:00:00.000Z");
const jobs = {
  enqueue: vi.fn(async () => undefined),
  cancel: async () => undefined,
  close: async () => undefined,
} as unknown as JobPublisher;

describe("reconcileZombieRuns", () => {
  it("only selects day-old queued or lease-expired runs", async () => {
    const findMany = vi.fn(async () => []);
    const prisma = { run: { findMany } } as unknown as PrismaClient;
    await expect(reconcileZombieRuns({ prisma, jobs, now, batchSize: 100 })).resolves.toBe(0);
    const where = (findMany.mock.calls[0] as unknown as [{ where: unknown }])[0].where;
    expect(where).toEqual({
      createdAt: { lte: new Date(now.getTime() - 24 * 60 * 60 * 1000) },
      OR: [
        { status: "queued" },
        {
          status: { in: ["leased", "running"] },
          leaseExpiresAt: { lte: new Date(now.getTime() - 60 * 60 * 1000) },
        },
        {
          status: { in: ["leased", "running"] },
          leaseExpiresAt: null,
          updatedAt: { lte: new Date(now.getTime() - 60 * 60 * 1000) },
        },
      ],
    });
  });

  it("leaves a run that moved on before the cancel landed", async () => {
    const prisma = {
      run: {
        findMany: vi.fn(async () => [
          {
            id: "run-1",
            status: "running",
            threadId: "thread-1",
            updatedAt: new Date(now.getTime() - 48 * 60 * 60 * 1000),
          },
        ]),
      },
      $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
        fn({
          $queryRaw: vi.fn(async () => []),
          run: {
            findUnique: vi.fn(async () => ({
              status: "completed",
              updatedAt: new Date(now.getTime() - 48 * 60 * 60 * 1000),
            })),
          },
        }),
      ),
    } as unknown as PrismaClient;
    await expect(reconcileZombieRuns({ prisma, jobs, now, batchSize: 100 })).resolves.toBe(0);
  });
});

describe("computer.sleep caps", () => {
  it("queues with a bounded attempt count", () => {
    expect(computerSleepJob("computer-1", now).maxAttempts).toBe(5);
  });

  it("times out a hung sleep and defers concurrent attempts for the same computer", async () => {
    let release!: () => void;
    const hung = () =>
      new Promise<void>((resolve) => {
        release = resolve;
      });
    await expect(withComputerSleepTimeout("c-timeout", hung, 20)).rejects.toThrow("timed out");
    const second = vi.fn(async () => undefined);
    await withComputerSleepTimeout("c-timeout", second, 20);
    expect(second).not.toHaveBeenCalled();
    release();
    await vi.waitFor(async () => {
      await withComputerSleepTimeout("c-timeout", second, 20);
      expect(second).toHaveBeenCalled();
    });
  });
});
