import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";

const PAUSED_TEXT = "[Paused here: the person sent a new message.]";
const STALLED_TEXT = "[The model stopped responding here.]";
/** A stream that goes quiet this long after it started answering has stalled; end it so the run can move on. */
export const STREAM_IDLE_MS = 45_000;

/**
 * Ends a model response early when the run's person writes, so their message is read within
 * a poll instead of after a long answer or a large tool call finishes streaming. What was
 * written so far is kept as text; a half-written tool call is dropped, never run.
 */
export function interruptOnSteering(
  model: Model<string>,
  start: (signal: AbortSignal) => AssistantMessageEventStream,
  options: {
    signal?: AbortSignal;
    waiting?: () => Promise<boolean>;
    onInterrupt: () => Promise<void>;
    pollMs?: number;
    idleMs?: number;
  },
): AssistantMessageEventStream {
  const { waiting, onInterrupt, pollMs = 1_500, idleMs = STREAM_IDLE_MS } = options;
  const controller = new AbortController();
  const signal = options.signal
    ? AbortSignal.any([options.signal, controller.signal])
    : controller.signal;
  const inner = start(signal);
  const out = new AssistantMessageEventStream();
  let partial: AssistantMessage | undefined;
  let finished = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let idle: ReturnType<typeof setTimeout> | undefined;

  const cut = async (stalled = false) => {
    finished = true;
    clearTimeout(idle);
    clearTimeout(timer);
    if (!stalled) await onInterrupt().catch(() => undefined);
    controller.abort();
    // Keep what was written, including the words of a half-written message to the person.
    const text = (partial?.content ?? []).flatMap((block, index) => {
      if (block.type === "text") return [block];
      const live = partial ? liveMessageUserText(partial, index) : undefined;
      return live ? [{ type: "text" as const, text: live }] : [];
    });
    const message: AssistantMessage = {
      role: "assistant",
      api: partial?.api ?? model.api,
      provider: partial?.provider ?? model.provider,
      model: partial?.model ?? model.id,
      usage: partial?.usage ?? {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      timestamp: partial?.timestamp ?? Date.now(),
      content: text.length ? text : [{ type: "text", text: stalled ? STALLED_TEXT : PAUSED_TEXT }],
      stopReason: "stop",
    };
    out.push({ type: "done", reason: "stop", message });
    out.end(message);
  };

  const armIdle = () => {
    clearTimeout(idle);
    idle = setTimeout(() => {
      if (!finished && !signal.aborted) void cut(true);
    }, idleMs);
  };

  const poll = () => {
    if (!waiting) return;
    timer = setTimeout(async () => {
      if (finished || signal.aborted) return;
      const steered = await waiting().catch(() => false);
      if (finished || signal.aborted) return;
      if (steered) await cut();
      else poll();
    }, pollMs);
  };
  poll();

  void (async () => {
    try {
      for await (const event of inner) {
        if (finished) return;
        if ("partial" in event) partial = event.partial;
        armIdle();
        out.push(event);
        if (event.type === "done" || event.type === "error") {
          finished = true;
          out.end(event.type === "done" ? event.message : event.error);
          return;
        }
      }
    } finally {
      clearTimeout(timer);
      clearTimeout(idle);
      if (!finished) {
        finished = true;
        out.end(await inner.result());
      }
    }
  })();
  return out;
}

/** The words of a message_user call the model is still writing, once there are enough to show. */
export function liveMessageUserText(
  partial: AssistantMessage,
  contentIndex: number,
): string | undefined {
  const block = partial.content[contentIndex];
  if (block?.type !== "toolCall" || block.name !== "message_user") return undefined;
  const message = (block.arguments as { message?: unknown } | undefined)?.message;
  return typeof message === "string" && message.trim().length >= 12 ? message.trim() : undefined;
}
