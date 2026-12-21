import { describe, expect, it } from "vitest";
import type { RunContext } from "./run-context.js";
import { markRunProgress } from "./run-context.js";

describe("marking run progress", () => {
  it("stamps the lease's last progress time", () => {
    const lease = { lastProgressAt: 0 };
    const ctx = { state: { lease } } as unknown as RunContext;
    markRunProgress(ctx, 123_456);
    expect(lease.lastProgressAt).toBe(123_456);
  });
});
