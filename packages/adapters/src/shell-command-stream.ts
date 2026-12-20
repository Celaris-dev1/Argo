import type { ProcessEvent } from "@argo/adapter-kit";
import { redactSecrets } from "@argo/core";
import { redactShellStreams } from "./agent-environment.js";
import { automated } from "./automated-messages.js";
import { shortenPlainText } from "./context-selection.js";
import { TOOL_RESULT_TEXT_LIMIT } from "./pi-runtime-limits.js";

/**
 * Device-code logins print a code and then wait. Once that output goes quiet,
 * return it while the process is still running so the bot can show the code.
 * Fast commands that exit inside this window are unchanged.
 */
export const SHELL_STREAM_IDLE_MS = 1_000;

export const SHELL_STILL_RUNNING_NOTICE =
  "Still running. Tell the user any one-time code or sign-in URL in the output.";

/** The person wrote while a command was still going. The model must answer before the next one. */
export const SHELL_USER_WAITING_NOTICE =
  "Still running, and the person sent a message while it ran. Answer that message with message_user before any more shell, computer, or browser command. Do not ignore them.";

export interface ShellCommandSnapshot {
  stdout: string;
  stderr: string;
}

export interface FinishedShellCommand extends ShellCommandSnapshot {
  code: number;
}

export interface RunningShellCommand extends ShellCommandSnapshot {
  code: null;
  running: true;
}

export type ShellCommandResult = FinishedShellCommand | RunningShellCommand;

export function isRunningShellCommand(result: unknown): result is RunningShellCommand {
  return (
    !!result &&
    typeof result === "object" &&
    (result as { running?: unknown }).running === true &&
    (result as { code?: unknown }).code === null
  );
}

export function formatFinishedShellCommand(result: FinishedShellCommand): string {
  // Delivered in the user's role after the turn, so marked as automated: models took
  // finished console output for the user replying.
  const parts = [automated("Shell command finished."), `exit code: ${result.code}`];
  if (result.stdout) parts.push(`stdout:\n${keepHeadAndTail(result.stdout)}`);
  if (result.stderr) parts.push(`stderr:\n${keepHeadAndTail(result.stderr)}`);
  return parts.join("\n");
}

// Build and install failures print last, so keep the tail as well as the head.
function keepHeadAndTail(text: string): string {
  return text.length > TOOL_RESULT_TEXT_LIMIT
    ? shortenPlainText(text, TOOL_RESULT_TEXT_LIMIT)
    : text;
}

/**
 * After the turn that first saw a still-running shell, wait for those commands
 * to exit and hand the bot the final output. The turn that received the live
 * output is skipped so the bot can relay a device code before the process ends.
 */
export async function deliverFinishedShells(
  followUp: (text: string) => void,
  pending: Array<Promise<FinishedShellCommand>>,
  turn: { toolResults: Array<{ toolName?: string; details?: unknown }> },
  signal?: AbortSignal,
  steered?: () => Promise<boolean>,
): Promise<boolean> {
  if (pending.length === 0 || turnReturnedRunningShell(turn)) return false;
  // A message from the person goes first; the commands stay pending for a later turn.
  if (steered && (await steeredBeforeSettled(pending, steered, signal))) return true;
  const batch = pending.splice(0, pending.length);
  const results = await Promise.all(batch.map((completion) => finishOrAbort(completion, signal)));
  const texts = results.filter((result): result is FinishedShellCommand => result !== undefined);
  if (texts.length > 0)
    followUp(texts.map((result) => formatFinishedShellCommand(result)).join("\n\n"));
  return false;
}

/**
 * After the bot has answered the person, wait for helper agents it left working and hand
 * it their results. The turn that set a helper aside is skipped, so the reply comes first.
 */
export async function deliverFinishedSubagents(
  followUp: (text: string) => void,
  pending: Array<Promise<string>>,
  turn: { toolResults: Array<{ toolName?: string; details?: unknown }> },
  signal?: AbortSignal,
  steered?: () => Promise<boolean>,
): Promise<boolean> {
  if (pending.length === 0) return false;
  const setAsideNow = turn.toolResults.some(
    (result) =>
      result.toolName === "run_subagent" &&
      (result.details as { backgrounded?: unknown } | undefined)?.backgrounded === true,
  );
  if (setAsideNow) return false;
  if (steered && (await steeredBeforeSettled(pending, steered, signal))) return true;
  const batch = pending.splice(0, pending.length);
  const results = await Promise.all(
    batch.map((completion) =>
      signal?.aborted
        ? undefined
        : Promise.race([
            completion,
            new Promise<undefined>((resolve) =>
              signal?.addEventListener("abort", () => resolve(undefined), { once: true }),
            ),
          ]),
    ),
  );
  const texts = results.filter((text): text is string => text !== undefined);
  if (texts.length > 0)
    followUp(texts.map((text) => `${automated("Helper agent finished.")}\n${text}`).join("\n\n"));
  return false;
}

/**
 * Waits for pending background work, checking for a new message from the person every poll.
 * True when a message arrived first; the work is left pending, untouched.
 */
export async function steeredBeforeSettled(
  pending: Array<Promise<unknown>>,
  steered: () => Promise<boolean>,
  signal?: AbortSignal,
  pollMs = 1_500,
): Promise<boolean> {
  let done = false;
  const settled = Promise.allSettled([...pending]).then(() => false);
  const poll = (async () => {
    while (!done && !signal?.aborted) {
      if (await steered().catch(() => false)) return true;
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
    return false;
  })();
  try {
    return await Promise.race([settled, poll.then((hit) => (hit ? true : settled))]);
  } finally {
    done = true;
  }
}

function turnReturnedRunningShell(turn: {
  toolResults: Array<{ toolName?: string; details?: unknown }>;
}): boolean {
  return turn.toolResults.some(
    (result) =>
      (result.toolName === "shell" || result.toolName === "user_computer_shell") &&
      isRunningShellCommand(result.details),
  );
}

async function finishOrAbort(
  completion: Promise<FinishedShellCommand>,
  signal?: AbortSignal,
): Promise<FinishedShellCommand | undefined> {
  if (signal?.aborted) return undefined;
  const settled = completion.then(
    (result) => result,
    (error: unknown) => ({
      stdout: "",
      stderr: error instanceof Error ? error.message : "command failed",
      code: 1,
    }),
  );
  if (!signal) return settled;
  return Promise.race([
    settled,
    new Promise<undefined>((resolve) => {
      if (signal.aborted) {
        resolve(undefined);
        return;
      }
      signal.addEventListener("abort", () => resolve(undefined), { once: true });
    }),
  ]);
}

/**
 * Read a command stream. When output arrives and then stays quiet, return it
 * before exit and keep collecting the rest on `completion`.
 */
export async function observeShellCommand(
  events: AsyncIterable<ProcessEvent>,
  options: {
    secrets: string[];
    idleMs?: number;
    onOutput?: (snapshot: ShellCommandSnapshot) => void;
    /** When this becomes true, hand the still-running command back so the person can be answered. */
    shouldYield?: () => boolean | Promise<boolean>;
  },
): Promise<{
  result: ShellCommandResult;
  completion?: Promise<FinishedShellCommand>;
}> {
  const idleMs = options.idleMs ?? SHELL_STREAM_IDLE_MS;
  let stdout = "";
  let stderr = "";
  let code: number | undefined;
  let finished = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let yieldTimer: ReturnType<typeof setInterval> | undefined;
  let resolveIdle: ((reason: "idle" | "done") => void) | undefined;
  const idlePromise = new Promise<"idle" | "done">((resolve) => {
    resolveIdle = resolve;
  });

  const redact = (snapshot: ShellCommandSnapshot, withholdPartial: boolean): ShellCommandSnapshot =>
    redactShellStreams(snapshot, options.secrets, { withholdPartial });

  const clearIdle = () => {
    if (timer) clearTimeout(timer);
    timer = undefined;
  };

  const stopWatching = () => {
    clearIdle();
    if (yieldTimer) clearInterval(yieldTimer);
    yieldTimer = undefined;
  };

  if (options.shouldYield) {
    const watch = () => {
      void Promise.resolve()
        .then(() => options.shouldYield?.())
        .then((waiting) => {
          if (waiting) resolveIdle?.("idle");
        })
        .catch(() => undefined);
    };
    watch();
    yieldTimer = setInterval(watch, 400);
  }

  const armIdle = () => {
    clearIdle();
    if (idleMs <= 0) {
      resolveIdle?.("idle");
      return;
    }
    timer = setTimeout(() => resolveIdle?.("idle"), idleMs);
  };

  const done = (async (): Promise<FinishedShellCommand> => {
    try {
      for await (const event of events) {
        if (event.type === "stdout") stdout += event.data;
        else if (event.type === "stderr") stderr += event.data;
        else if (event.type === "exit") {
          code = event.code;
          break;
        } else continue;
        const published = redact({ stdout, stderr }, true);
        try {
          options.onOutput?.(published);
        } catch {
          // Live output is a view. A failed update must not kill the command.
        }
        if (stdout.length > 0 || stderr.length > 0) armIdle();
      }
    } catch (error) {
      // Providers may include command environment values in errors. Never expose the raw
      // error or its cause to runtime tool handling or a background completion observer.
      throw new Error(
        redactSecrets(error instanceof Error ? error.message : String(error), options.secrets),
      );
    } finally {
      stopWatching();
      finished = true;
      resolveIdle?.("done");
    }
    return { ...redact({ stdout, stderr }, false), code: code ?? 0 };
  })();

  const reason = await Promise.race([
    idlePromise,
    done.then(
      () => "done" as const,
      () => "done" as const,
    ),
  ]);
  if (reason === "done" || finished || code !== undefined) {
    return { result: await done };
  }
  stopWatching();
  return {
    // The process is still running, so an unfinished secret prefix stays out of the
    // tool result. The completion publishes the rest once the command exits.
    result: { ...redact({ stdout, stderr }, true), code: null, running: true },
    completion: done,
  };
}
