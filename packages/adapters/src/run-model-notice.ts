import { redactSecrets } from "@argo/core";
import { getLogger } from "@argo/logging";
import type { ExecutorDeps } from "./executor-deps.js";
import type { RunContext } from "./run-context.js";
import { isUniqueViolation, publishMessage } from "./run-messages.js";

export function modelAccountFailedText(label: string): string {
  return `${label} has no credit left or refused its key. Using a backup model.`;
}

/**
 * The person's own model account stopped serving, and the run moved to a backup. Say so once a
 * day in the chat: they are the only one who can top it up or replace the key.
 */
export async function reportModelAccountFailed(
  ctx: Pick<RunContext, "run" | "secrets"> & { deps: ExecutorDeps },
  credential: { id: string; label?: string | null; provider?: string | null },
  now: Date = new Date(),
): Promise<void> {
  const { deps, run } = ctx;
  const clientNonce = `model-account-failed:${credential.id}:${now.toISOString().slice(0, 10)}`;
  try {
    const told = await deps.prisma.message.findUnique({
      where: { threadId_clientNonce: { threadId: run.threadId, clientNonce } },
      select: { id: true },
    });
    if (told) return;
    const label = credential.label || credential.provider || "Your model account";
    await publishMessage(
      deps,
      run,
      "system",
      [{ kind: "meta", text: redactSecrets(modelAccountFailedText(label), ctx.secrets) }],
      false,
      clientNonce,
    );
  } catch (error) {
    // Another run in this chat said it first; any other failure must not cost the reply.
    if (isUniqueViolation(error)) return;
    getLogger().error("model account notice", error);
  }
}
