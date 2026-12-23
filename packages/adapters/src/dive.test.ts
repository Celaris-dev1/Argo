import { diveClientNonce, isDiveClientNonce } from "@argo/core";
import { describe, expect, it } from "vitest";
import { diveModelChoice, withDiveDisabledTools } from "./dive.js";
import { selectBuiltinToolsForRun } from "./run-tool-selection.js";

function offered(disabled?: string[]) {
  return selectBuiltinToolsForRun({
    graphicalToolsAllowed: true,
    groupId: null,
    trigger: "user",
    semanticMemoryEnabled: true,
    messagingChannelRun: false,
    disabledBuiltinTools: withDiveDisabledTools(disabled),
  })
    .map((tool) => tool.name)
    .sort();
}

describe("Dive turns", () => {
  it("offer only the screen tools and ways to reach the person", () => {
    expect(offered()).toEqual([
      "ask_user",
      "computer_act",
      "computer_observe",
      "launch_app",
      "open_path",
      "request_takeover",
    ]);
  });

  it("keep a tool the bot turned off turned off", () => {
    expect(offered(["computer_act"])).not.toContain("computer_act");
  });

  it("are recognised by their nonce alone", () => {
    expect(isDiveClientNonce(diveClientNonce())).toBe(true);
    expect(isDiveClientNonce("call:abc:1")).toBe(false);
    expect(isDiveClientNonce(null)).toBe(false);
  });

  it("use the operator's Dive model, and the bot's own when none is set", () => {
    const own = { modelProvider: "openai", modelId: "own", thinkingLevel: "high" };
    const deployment = { provider: "local" };
    expect(diveModelChoice(own, deployment, { ARGO_DIVE_MODEL: "fast" })).toEqual({
      modelProvider: "local",
      modelId: "fast",
      thinkingLevel: null,
    });
    expect(diveModelChoice(own, deployment, {})).toBe(own);
    expect(diveModelChoice(own, null, { ARGO_DIVE_MODEL: "fast" })).toBe(own);
  });
});
