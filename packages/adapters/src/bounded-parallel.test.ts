import { describe, expect, it } from "vitest";
import { boundedParallel } from "./bounded-parallel.js";

describe("boundedParallel", () => {
  it("never exceeds the limit and preserves order", async () => {
    let active = 0;
    let peak = 0;
    const tasks = Array.from({ length: 15 }, (_, index) => async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 15 - index));
      active -= 1;
      return index;
    });
    await expect(boundedParallel(tasks, 5)).resolves.toEqual(
      Array.from({ length: 15 }, (_, index) => index),
    );
    expect(peak).toBe(5);
  });

  it("rejects with the first failure and starts no further work", async () => {
    const started: number[] = [];
    const tasks = Array.from({ length: 6 }, (_, index) => async () => {
      started.push(index);
      if (index === 0) throw new Error("boom");
      await new Promise((resolve) => setTimeout(resolve, 10));
      return index;
    });
    await expect(boundedParallel(tasks, 2)).rejects.toThrow("boom");
    expect(started).toEqual([0, 1]);
  });
});
