import { describe, expect, it } from "vitest";
import {
  createModelProbeRateLimiter,
  MODEL_PROBE_LIMIT_PER_MINUTE,
} from "./model-probe-rate-limit.js";

describe("model probe rate limiter", () => {
  it("allows the limit, then refuses further probes in the same minute", () => {
    let now = 0;
    const allow = createModelProbeRateLimiter(() => now);
    for (let attempt = 0; attempt < MODEL_PROBE_LIMIT_PER_MINUTE; attempt++) {
      expect(allow("user-1")).toBe(true);
      now += 1_000;
    }
    expect(allow("user-1")).toBe(false);
    expect(allow("user-1")).toBe(false);
  });

  it("limits each account separately", () => {
    const allow = createModelProbeRateLimiter(() => 0);
    for (let attempt = 0; attempt < MODEL_PROBE_LIMIT_PER_MINUTE; attempt++) allow("user-1");
    expect(allow("user-1")).toBe(false);
    expect(allow("user-2")).toBe(true);
  });

  it("recovers as the window slides, without refused attempts extending it", () => {
    let now = 0;
    const allow = createModelProbeRateLimiter(() => now);
    for (let attempt = 0; attempt < MODEL_PROBE_LIMIT_PER_MINUTE; attempt++) allow("user-1");
    now = 30_000;
    expect(allow("user-1")).toBe(false);
    now = 60_000;
    expect(allow("user-1")).toBe(true);
  });
});
