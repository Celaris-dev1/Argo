import { describe, expect, it } from "vitest";
import { ROUTINE_SPREAD_MS, routineSpreadMs, routineWakeupJob } from "./background-jobs.js";

describe("routine spread", () => {
  it("keeps each routine on its own fixed slot inside the window", () => {
    const delay = routineSpreadMs("routine-a");
    expect(routineSpreadMs("routine-a")).toBe(delay);
    expect(delay).toBeGreaterThanOrEqual(0);
    expect(delay).toBeLessThan(ROUTINE_SPREAD_MS);
  });

  it("spreads routines that share a fire time", () => {
    const delays = new Set(Array.from({ length: 50 }, (_, i) => routineSpreadMs(`r${i}`)));
    expect(delays.size).toBeGreaterThan(25);
  });

  it("delays only the start, never the recorded schedule", () => {
    const at = new Date("2026-12-06T00:00:00Z");
    const job = routineWakeupJob("routine-a", at);
    expect(job.payload).toEqual({ routineId: "routine-a", scheduledFor: at.toISOString() });
    expect(job.availableAt?.getTime()).toBe(at.getTime() + routineSpreadMs("routine-a"));
  });
});
