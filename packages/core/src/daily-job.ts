import type { Routine } from "@argo/contracts";
import { isOneShotRoutineCrons } from "./cron.js";

/** A reply holding one of these waits for the person, so nothing else is suggested. */
const WAITS_FOR_PERSON = new Set([
  "ask",
  "choice",
  "app_connect",
  "connect",
  "mcp_approval",
  "call_request",
]);

/**
 * True right after a new member's first answer: their only bot has replied to their only message
 * and nothing repeats yet. Pass `routines` undefined until they load, so an offer never flashes.
 */
export function offersDailyJob(input: {
  snapshot:
    | {
        messages: readonly { role: string; blocks: readonly { kind: string }[] }[];
        olderCursor?: number | null;
        groupId?: string;
        run?: { status: string } | null;
      }
    | null
    | undefined;
  running: boolean;
  botCount: number;
  routines: readonly Pick<Routine, "crons">[] | undefined;
}): boolean {
  const { snapshot, routines } = input;
  if (!snapshot || snapshot.groupId || snapshot.olderCursor != null) return false;
  if (input.running || input.botCount !== 1 || !routines) return false;
  if (snapshot.run?.status === "failed") return false;
  if (snapshot.messages.filter((message) => message.role === "user").length !== 1) return false;
  const last = snapshot.messages.at(-1);
  if (last?.role !== "bot" || last.blocks.some((block) => WAITS_FOR_PERSON.has(block.kind))) {
    return false;
  }
  // A one-time reminder, such as the bot's own next-day check-in, is not a repeating job.
  return routines.every((routine) => isOneShotRoutineCrons([...routine.crons]));
}
