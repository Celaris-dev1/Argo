import { describe, expect, it } from "vitest";
import { isCommandEcho } from "./run-progress.js";

describe("isCommandEcho", () => {
  it("treats announced commands as step notes", () => {
    expect(isCommandEcho("Running: opencode run --help 2>&1 | head -30")).toBe(true);
    expect(isCommandEcho("Running on your computer: ls ~/Desktop")).toBe(true);
    expect(isCommandEcho("`npm test`")).toBe(true);
    expect(isCommandEcho("```\ndf -h\n```")).toBe(true);
  });

  it("keeps real updates as messages", () => {
    expect(isCommandEcho("Tests pass. Next I'll deploy the site.")).toBe(false);
    expect(isCommandEcho("I'm running the tests now, then I'll fix the layout.")).toBe(false);
  });
});
