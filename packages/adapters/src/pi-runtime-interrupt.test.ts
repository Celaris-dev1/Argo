import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { describe, expect, it } from "vitest";
import { interruptOnSteering, liveMessageUserText } from "./pi-runtime-interrupt.js";
import { steeredBeforeSettled } from "./shell-command-stream.js";

const model = { api: "openai-completions", provider: "test", id: "m" } as Model<string>;

function partial(content: AssistantMessage["content"]): AssistantMessage {
  return {
    role: "assistant",
    api: "openai-completions",
    provider: "test",
    model: "m",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    timestamp: 0,
    content,
    stopReason: "stop",
  };
}

describe("interruptOnSteering", () => {
  it("ends a long response when the person writes, keeping text and dropping a half tool call", async () => {
    let aborted = false;
    let interrupted = 0;
    let pending = false;
    const stream = interruptOnSteering(
      model,
      (signal) => {
        signal.addEventListener("abort", () => {
          aborted = true;
        });
        const inner = new AssistantMessageEventStream();
        const p = partial([
          { type: "text", text: "Writing the file" },
          { type: "toolCall", id: "t1", name: "write_file", arguments: {} },
        ]);
        inner.push({ type: "start", partial: p });
        inner.push({ type: "toolcall_start", contentIndex: 1, partial: p });
        setTimeout(() => {
          pending = true;
        }, 5);
        return inner;
      },
      {
        waiting: async () => pending,
        onInterrupt: async () => {
          interrupted += 1;
        },
        pollMs: 2,
      },
    );
    const result = await stream.result();
    expect(interrupted).toBe(1);
    expect(aborted).toBe(true);
    expect(result.stopReason).toBe("stop");
    expect(result.content).toEqual([{ type: "text", text: "Writing the file" }]);
  });

  it("ends a stalled response and keeps the words of a half-written message to the person", async () => {
    let interrupted = 0;
    const stream = interruptOnSteering(
      model,
      () => {
        const inner = new AssistantMessageEventStream();
        const p = partial([
          {
            type: "toolCall",
            id: "t1",
            name: "message_user",
            arguments: { message: "Not close yet, honest answer." },
          },
        ]);
        inner.push({ type: "start", partial: p });
        inner.push({ type: "toolcall_delta", contentIndex: 0, delta: "", partial: p });
        return inner;
      },
      {
        onInterrupt: async () => {
          interrupted += 1;
        },
        idleMs: 5,
      },
    );
    const result = await stream.result();
    expect(interrupted).toBe(0);
    expect(result.stopReason).toBe("stop");
    expect(result.content).toEqual([{ type: "text", text: "Not close yet, honest answer." }]);
  });

  it("passes a response through untouched when nobody writes", async () => {
    const done = partial([{ type: "text", text: "Done" }]);
    const stream = interruptOnSteering(
      model,
      () => {
        const inner = new AssistantMessageEventStream();
        inner.push({ type: "start", partial: done });
        inner.push({ type: "done", reason: "stop", message: done });
        inner.end(done);
        return inner;
      },
      { waiting: async () => false, onInterrupt: async () => undefined, pollMs: 2 },
    );
    expect(await stream.result()).toBe(done);
  });
});

describe("liveMessageUserText", () => {
  it("returns the words of a message_user call being written", () => {
    const p = partial([
      {
        type: "toolCall",
        id: "t",
        name: "message_user",
        arguments: { message: "Found the bug, fixing it now" },
      },
    ]);
    expect(liveMessageUserText(p, 0)).toBe("Found the bug, fixing it now");
  });

  it("ignores other tools and fragments too short to read", () => {
    const other = partial([
      { type: "toolCall", id: "t", name: "bash", arguments: { message: "long enough text here" } },
    ]);
    const short = partial([
      { type: "toolCall", id: "t", name: "message_user", arguments: { message: "Fou" } },
    ]);
    expect(liveMessageUserText(other, 0)).toBeUndefined();
    expect(liveMessageUserText(short, 0)).toBeUndefined();
  });
});

describe("steeredBeforeSettled", () => {
  it("returns true when the person writes before background work ends, leaving it pending", async () => {
    let calls = 0;
    const never = new Promise(() => undefined);
    const hit = await steeredBeforeSettled([never], async () => ++calls >= 2, undefined, 2);
    expect(hit).toBe(true);
  });

  it("returns false when the work finishes first", async () => {
    const hit = await steeredBeforeSettled([Promise.resolve(1)], async () => false, undefined, 2);
    expect(hit).toBe(false);
  });
});
