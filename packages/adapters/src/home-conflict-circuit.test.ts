import { describe, expect, it } from "vitest";
import { homeConflictCircuitOpen, noteHomeConflict } from "./computer-lifecycle.js";
import { HomeSaveConflictError, isHomeConflictError } from "./home-object-store.js";

describe("home conflict circuit breaker", () => {
  it("opens on conflict, closes after the window, detects wrapped causes", () => {
    expect(isHomeConflictError(new Error("wrap", { cause: new HomeSaveConflictError() }))).toBe(
      true,
    );
    expect(isHomeConflictError(new Error("other"))).toBe(false);
    noteHomeConflict("computer-circuit", 1_000);
    expect(homeConflictCircuitOpen("computer-circuit", 2_000)).toBe(true);
    expect(homeConflictCircuitOpen("computer-circuit", 1_000 + 121_000)).toBe(false);
  });
});
