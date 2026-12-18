import type { Context, Model } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { browserStepThinking } from "./pi-runtime-fallback.js";

const target = {
  model: { id: "m", reasoning: true } as unknown as Model<"openai-completions">,
};

function pageResult(toolName: string, isError = false): Context {
  return {
    messages: [
      {
        role: "toolResult",
        toolCallId: "c1",
        toolName,
        content: [{ type: "text", text: "page" }],
        isError,
        timestamp: 0,
      },
    ],
  } as Context;
}

describe("browser step thinking", () => {
  it("thinks at most low right after a page browser step", () => {
    for (const tool of ["browser_navigate", "browser_snapshot", "browser_act"]) {
      expect(browserStepThinking(pageResult(tool), target, "high")).toBe("low");
    }
  });

  it("keeps the configured level everywhere else", () => {
    expect(browserStepThinking(pageResult("browser_act"), target, "minimal")).toBe("minimal");
    expect(browserStepThinking(pageResult("browser_act"), target, "off")).toBe("off");
    expect(browserStepThinking(pageResult("browser_act", true), target, "high")).toBe("high");
    expect(browserStepThinking(pageResult("run_command"), target, "high")).toBe("high");
    expect(browserStepThinking({ messages: [] } as Context, target, "high")).toBe("high");
  });
});
