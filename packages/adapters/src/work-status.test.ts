import { describe, expect, it, vi } from "vitest";
import type { RunContext } from "./run-context.js";

vi.mock("./run-messages.js", () => ({ publishMessage: vi.fn(async () => null) }));

import { postWorkStatus } from "./work-status.js";

function ctx(trigger: string) {
  const lease = {
    valid: true,
    completed: false,
    lastCheckAt: 0,
    lastProgressAt: 0,
    retainComputer: false,
  };
  return {
    ctx: {
      deps: {},
      run: { id: "run-1", trigger },
      runId: "run-1",
      scripted: false,
      secrets: [],
      state: { lease },
    } as unknown as RunContext,
    lease,
  };
}

describe("work status as run progress", () => {
  it("marks progress for a status from the work itself", async () => {
    vi.useFakeTimers({ now: new Date("2026-10-28T12:00:00Z") });
    try {
      const f = ctx("message");
      await postWorkStatus(f.ctx, "Coding — fixing the build");
      expect(f.lease.lastProgressAt).toBe(Date.now());
    } finally {
      vi.useRealTimers();
    }
  });

  it("marks progress even when the run does not show statuses", async () => {
    vi.useFakeTimers({ now: new Date("2026-10-28T12:00:00Z") });
    try {
      const f = ctx("tickets");
      await postWorkStatus(f.ctx, "Researching — the docs");
      expect(f.lease.lastProgressAt).toBe(Date.now());
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not mark progress for the timer-driven still-working pulse", async () => {
    const f = ctx("message");
    await postWorkStatus(f.ctx, "Still working.", { keepActivity: true });
    expect(f.lease.lastProgressAt).toBe(0);
  });
});
