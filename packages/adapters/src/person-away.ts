import type { PrismaClient } from "@argo/db";
import { inQuietHours } from "./call-request.js";

/** Someone who wrote this recently is taken to be at their screen. */
const RECENT_ACTIVITY_MS = 30 * 60 * 1000;

const NOBODY_HERE =
  "Nobody is here to answer right now, so the task was not paused. Make the safest reasonable choice yourself and carry on. If a step cannot be done without the person, skip it and do the rest. End your final message with the choices you made and what you still need from them.";

/** Put in the turn when the run starts with nobody there. */
export const UNATTENDED_INSTRUCTION =
  "Nobody is here while you work. Do not stop to ask a question: make the safest reasonable choice, skip a step that needs the person, and finish everything else. End with the choices you made and anything you still need from them. Payments and other actions that need approval still wait for them.";

export function nobodyHereResult(asked: string): string {
  return `${NOBODY_HERE}\nYou asked: ${asked}`;
}

/**
 * Whether a question now would only stall the run. Scheduled work asks nobody unless its person
 * is active; work a person started waits for them, except at night after they have gone quiet.
 */
export async function isPersonAway(
  prisma: PrismaClient,
  run: { trigger: string; userId: string; spaceId: string; threadId: string },
  now: Date = new Date(),
): Promise<boolean> {
  const scheduled = run.trigger === "routine";
  if (!scheduled && run.trigger !== "user" && run.trigger !== "follow_up") return false;
  try {
    const since = new Date(now.getTime() - RECENT_ACTIVITY_MS);
    const [recentRun, recentMessage] = await Promise.all([
      prisma.run.findFirst({
        where: {
          spaceId: run.spaceId,
          userId: run.userId,
          trigger: "user",
          createdAt: { gte: since },
        },
        select: { id: true },
      }),
      // A message sent while a run works steers it and creates no run of its own.
      prisma.message.findFirst({
        where: { threadId: run.threadId, role: "user", createdAt: { gte: since } },
        select: { id: true },
      }),
    ]);
    if (recentRun || recentMessage) return false;
    return scheduled || (await inQuietHours(prisma, run.userId, now));
  } catch {
    // Unknown: pause and ask, as an attended run does.
    return false;
  }
}
