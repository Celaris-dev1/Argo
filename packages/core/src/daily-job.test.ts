import type { ThreadMessage } from "@argo/contracts";
import { describe, expect, it } from "vitest";
import { ONCE_ROUTINE_CRON } from "./cron.js";
import { offersDailyJob } from "./daily-job.js";

let seq = 0;
function message(
  role: ThreadMessage["role"],
  blocks: ThreadMessage["blocks"] = [{ kind: "text", text: "hi" }],
): ThreadMessage {
  seq += 1;
  return { id: `m${seq}`, threadId: "t", seq, role, blocks, createdAt: "2026-01-01T00:00:00Z" };
}

const answered = [message("bot"), message("user"), message("bot")];
function offered(change: {
  messages?: ThreadMessage[];
  olderCursor?: number | null;
  groupId?: string;
  running?: boolean;
  botCount?: number;
  routines?: { crons: string[] }[] | undefined;
}) {
  return offersDailyJob({
    snapshot: {
      messages: change.messages ?? answered,
      olderCursor: change.olderCursor ?? null,
      groupId: change.groupId,
      run: null,
    },
    running: change.running ?? false,
    botCount: change.botCount ?? 1,
    routines: "routines" in change ? change.routines : [],
  });
}

describe("offersDailyJob", () => {
  it("offers once the first message is answered", () => {
    expect(offered({})).toBe(true);
    // The bot's own next-day check-in runs once, so it does not count as a daily job.
    expect(offered({ routines: [{ crons: [ONCE_ROUTINE_CRON] }] })).toBe(true);
  });

  it("waits for the answer, and for the jobs to load", () => {
    expect(offered({ messages: [message("bot")] })).toBe(false);
    expect(offered({ messages: [message("bot"), message("user")] })).toBe(false);
    expect(offered({ running: true })).toBe(false);
    expect(offered({ routines: undefined })).toBe(false);
  });

  it("stays away once someone carries on, has a job, or knows the app", () => {
    expect(offered({ messages: [...answered, message("user"), message("bot")] })).toBe(false);
    expect(offered({ routines: [{ crons: ["0 8 * * *"] }] })).toBe(false);
    expect(offered({ botCount: 2 })).toBe(false);
    expect(offered({ groupId: "g" })).toBe(false);
    expect(offered({ olderCursor: 4 })).toBe(false);
  });

  it("does not talk over a question the bot asked", () => {
    const choice = message("bot", [{ kind: "choice" } as ThreadMessage["blocks"][number]]);
    expect(offered({ messages: [message("user"), choice] })).toBe(false);
  });
});
