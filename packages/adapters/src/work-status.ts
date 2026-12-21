import { isBackgroundRunTrigger, redactSecrets } from "@argo/core";
import type { RunContext } from "./run-context.js";
import { markRunProgress } from "./run-context.js";
import { publishMessage } from "./run-messages.js";
import { clampUserProgressMessage } from "./user-progress.js";

/** How often a run that is still going posts another status if nothing else did. */
export const WORK_STATUS_INTERVAL_MS = 5 * 60_000;

const STATUS_MAX_LENGTH = 240;

type StatusState = { at: number; text: string; count: number; pulsed?: string };

const statusState = new WeakMap<RunContext, StatusState>();

function stateFor(ctx: RunContext): StatusState {
  let state = statusState.get(ctx);
  if (!state) {
    state = { at: Date.now(), text: "", count: 0 };
    statusState.set(ctx, state);
  }
  return state;
}

function showsWorkStatus(ctx: RunContext): boolean {
  const trigger = ctx.run?.trigger;
  if (!trigger) return false;
  return !ctx.scripted && !isBackgroundRunTrigger(trigger) && trigger !== "reaction";
}

/** A chat message that stays, unlike the live activity line which the next token replaces. */
export async function postWorkStatus(
  ctx: RunContext,
  text: string,
  options?: { keepActivity?: boolean },
): Promise<void> {
  // A status from the work itself (coding, research) is progress for the
  // stall watchdog, even on runs that don't show statuses. The keepActivity
  // "still working" pulses are not: they fire on a timer whether or not
  // anything is actually progressing, so counting them would defeat it.
  if (!options?.keepActivity) markRunProgress(ctx);
  if (!showsWorkStatus(ctx)) return;
  const line = clampUserProgressMessage(redactSecrets(text, ctx.secrets), STATUS_MAX_LENGTH);
  if (!line) return;
  const state = stateFor(ctx);
  state.at = Date.now();
  if (!options?.keepActivity) state.text = line;
  const nonce = `work-status:${ctx.runId}:${state.count++}:${Date.now().toString(36)}`;
  await publishMessage(
    ctx.deps,
    ctx.run,
    "bot",
    [{ kind: "text", text: line }],
    false,
    nonce,
  ).catch(() => undefined);
}

/**
 * While the run is alive, post a status every 5 minutes unless another status
 * already did. Shell commands stay in the step list and never post here. The timer only checks; it does not post early.
 */
export function startWorkStatusPulse(ctx: RunContext): () => void {
  if (!showsWorkStatus(ctx)) return () => undefined;
  stateFor(ctx);
  const timer = setInterval(() => {
    const state = stateFor(ctx);
    if (Date.now() - state.at < WORK_STATUS_INTERVAL_MS) return;
    const line = state.text ? `Still working — ${state.text}` : "Still working.";
    // The same line again adds nothing: a stack of identical bubbles reads as a stuck bot.
    if (line === state.pulsed) {
      state.at = Date.now();
      return;
    }
    state.pulsed = line;
    void postWorkStatus(ctx, line, { keepActivity: true });
  }, 30_000);
  timer.unref?.();
  return () => clearInterval(timer);
}
