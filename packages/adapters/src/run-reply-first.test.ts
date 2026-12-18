import { describe, expect, it } from "vitest";
import type { RunContext } from "./run-context.js";
import { replyFirstRefusal } from "./run-tool-gate.js";

function ctx(pending: boolean, offered = ["message_user", "shell"], stoppedForPerson = false) {
  return {
    state: { reply: { steeringReplyPending: pending, replyFirstRefusals: 0, stoppedForPerson } },
    tools: { offered: offered.map((name) => ({ name })) },
  } as unknown as RunContext;
}

describe("replyFirstRefusal", () => {
  it("holds commands until the person's mid-task message is answered", () => {
    const run = ctx(true);
    expect(replyFirstRefusal(run, "shell")).toMatch(/message_user first/);
    expect(replyFirstRefusal(run, "message_user")).toBeUndefined();
  });

  it("lets work continue after two refusals so a run cannot stall", () => {
    const run = ctx(true);
    replyFirstRefusal(run, "shell");
    replyFirstRefusal(run, "shell");
    expect(replyFirstRefusal(run, "shell")).toBeUndefined();
  });

  it("does nothing without a pending message or without message_user", () => {
    expect(replyFirstRefusal(ctx(false), "shell")).toBeUndefined();
    expect(replyFirstRefusal(ctx(true, ["shell"]), "shell")).toBeUndefined();
  });

  it("holds every command once the bot paused for the person, but still lets it message them", () => {
    const run = ctx(false, ["message_user", "shell"], true);
    for (let i = 0; i < 5; i++) expect(replyFirstRefusal(run, "shell")).toMatch(/task is paused/);
    expect(replyFirstRefusal(run, "message_user")).toBeUndefined();
  });
});
