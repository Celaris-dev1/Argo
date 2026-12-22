import { randomInt } from "node:crypto";

/** Letters and digits that cannot be mistaken for each other when read aloud or retyped. */
const CODE_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";

/** The bot's name plus a short code, so strangers cannot guess the address from the name. */
export function newInboxAddress(botName: string): string {
  const slug = botName
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .slice(0, 20)
    .replace(/-+$/, "");
  const code = Array.from({ length: 6 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join(
    "",
  );
  return `${slug || "bot"}-${code}`;
}
