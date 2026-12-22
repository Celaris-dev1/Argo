import { randomInt } from "node:crypto";

/** A readable, unguessable local part: the bot's name plus 10 random characters. */
export function newInboxAddress(botName: string): string {
  const slug = botName
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 20);
  const random = Array.from({ length: 10 }, () => randomInt(36).toString(36)).join("");
  return `${slug || "bot"}-${random}`;
}
