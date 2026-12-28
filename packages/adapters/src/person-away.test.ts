import type { PrismaClient } from "@argo/db";
import { describe, expect, it, vi } from "vitest";
import { isPersonAway } from "./person-away.js";

const NIGHT = new Date("2026-03-02T02:00:00.000Z");
const DAY = new Date("2026-03-02T12:00:00.000Z");

function away(
  trigger: string,
  now: Date,
  seen: { run?: boolean; message?: boolean; fails?: boolean; timezone?: string } = {},
) {
  const prisma = {
    run: {
      findFirst: vi.fn(async () => {
        if (seen.fails) throw new Error("database unavailable");
        return seen.run ? { id: "recent" } : null;
      }),
    },
    message: { findFirst: vi.fn(async () => (seen.message ? { id: "recent" } : null)) },
    user: { findUnique: vi.fn(async () => ({ timezone: seen.timezone ?? "UTC" })) },
  } as unknown as PrismaClient;
  return isPersonAway(prisma, { trigger, userId: "u", spaceId: "s", threadId: "t" }, now);
}

describe("whether anyone is there to answer", () => {
  it.each([
    ["scheduled work by day", "routine", DAY, {}, true],
    ["scheduled work while its person is active", "routine", DAY, { run: true }, false],
    ["scheduled work its person just wrote to", "routine", DAY, { message: true }, false],
    ["a person's task by day", "user", DAY, {}, false],
    ["a person's task late at night", "user", NIGHT, {}, true],
    ["a night task its person is still writing to", "user", NIGHT, { message: true }, false],
    ["a daytime task in the person's own zone", "user", NIGHT, { timezone: "Asia/Tokyo" }, false],
    ["work another system started", "webhook", NIGHT, {}, false],
    ["a failed lookup", "routine", NIGHT, { fails: true }, false],
  ] as const)("%s", async (_label, trigger, now, seen, expected) => {
    expect(await away(trigger, now, seen)).toBe(expected);
  });
});
