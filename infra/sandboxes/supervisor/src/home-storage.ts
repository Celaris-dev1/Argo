/**
 * Home storage cap: computers share one host disk, so one bot filling its home fills the disk for
 * everyone. Off unless ARGO_MAX_HOME_MB is set. A full home still runs commands that show or free
 * space, or only makes empty folders, so a run can start and the bot can clean up.
 */
export function resolveMaxHomeMb(value = process.env.ARGO_MAX_HOME_MB): number {
  return wholeMegabytes("ARGO_MAX_HOME_MB", value);
}

/**
 * The same cap for /tmp, which lives on the Docker host's own disk rather than with the homes. It
 * protects that disk, so no plan or space is exempt. Off unless ARGO_MAX_TMP_MB is set.
 */
export function resolveMaxTmpMb(value = process.env.ARGO_MAX_TMP_MB): number {
  return wholeMegabytes("ARGO_MAX_TMP_MB", value);
}

function wholeMegabytes(name: string, value: string | undefined): number {
  if (value === undefined || value.trim() === "") return 0;
  const mb = Number(value);
  if (!Number.isSafeInteger(mb) || mb < 0) {
    throw new Error(`${name} must be a whole number of megabytes, or 0 for off`);
  }
  return mb;
}

/** True when the space is exempt from the cap via `ARGO_UNLIMITED_STORAGE_SPACE_IDS`. */
export function hasUnlimitedHomeStorage(
  spaceId: string | undefined,
  value = process.env.ARGO_UNLIMITED_STORAGE_SPACE_IDS,
): boolean {
  if (!spaceId) return false;
  return (value ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean)
    .includes(spaceId);
}

/** Megabytes from `du -sxm` output, or undefined when it cannot be read. */
export function parseDuMb(stdout: string): number | undefined {
  const match = stdout.match(/^(\d+)\s/);
  return match ? Number(match[1]) : undefined;
}

const CLEANUP_COMMANDS = new Set([
  "rm",
  // Bots chain cleanup as `cd <dir> && rm ... && echo done`.
  "cd",
  "echo",
  // Empty folders take no real space; runs make them before the bot can act.
  "mkdir",
  "rmdir",
  "du",
  "df",
  "ls",
  "find",
  "sort",
  "head",
  "tail",
  "trash",
  "trash-put",
]);

/** True when every command in a shell line only shows or frees space. */
export function isCleanupCommand(argv: string[]): boolean {
  const script =
    argv.length >= 3 && /(^|\/)(ba)?sh$/.test(argv[0] ?? "") && argv[1] === "-lc"
      ? (argv[2] ?? "")
      : argv.join(" ");
  const parts = script
    .split(/&&|\|\||;|\|/)
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 0) return false;
  return parts.every((part) => {
    const word = part.replace(/^(sudo|cd\s+\S+\s*&&)\s+/, "").split(/\s+/)[0] ?? "";
    return CLEANUP_COMMANDS.has(word.replace(/^.*\//, ""));
  });
}

export type HomeVerdict = { ok: true } | { ok: false; usedMb: number; maxMb: number };

const CACHE_MS = 60_000;
const cache = new Map<string, { at: number; usedMb: number | undefined }>();

export async function checkHomeStorage(
  key: string,
  measure: () => Promise<number | undefined>,
  maxMb = resolveMaxHomeMb(),
  now = Date.now(),
): Promise<HomeVerdict> {
  if (maxMb <= 0) return { ok: true };
  let entry = cache.get(key);
  if (!entry || now - entry.at > CACHE_MS) {
    let usedMb: number | undefined;
    try {
      usedMb = await measure();
    } catch {
      // Never block on a reading we cannot take.
      usedMb = undefined;
    }
    entry = { at: now, usedMb };
    cache.set(key, entry);
  }
  if (entry.usedMb === undefined || entry.usedMb < maxMb) return { ok: true };
  return { ok: false, usedMb: entry.usedMb, maxMb };
}

export function forgetHomeStorage(key: string) {
  cache.delete(key);
}

/** A command already running is stopped once the home or /tmp passes its cap by this much. */
export const RUNNING_OVERRUN_MB = 512;

const gb = (mb: number) => (mb / 1024).toFixed(1);

/** Why a running command must stop, or undefined while the home is within the cap plus overrun. */
export function homeStorageOverrun(usedMb: number | undefined, maxMb = resolveMaxHomeMb()) {
  return overrun("this computer's storage", usedMb, maxMb);
}

export function tmpStorageOverrun(usedMb: number | undefined, maxMb = resolveMaxTmpMb()) {
  return overrun("this computer's /tmp", usedMb, maxMb);
}

function overrun(what: string, usedMb: number | undefined, maxMb: number) {
  if (maxMb <= 0 || usedMb === undefined || usedMb < maxMb + RUNNING_OVERRUN_MB) return undefined;
  return `Stopped: ${what} passed its limit (${gb(usedMb)} GB of ${gb(maxMb)} GB) while the command ran. Delete files you no longer need, then try again.`;
}

export function homeStorageRefusal(verdict: { usedMb: number; maxMb: number }): string {
  return `This computer's storage is full (${gb(verdict.usedMb)} GB of ${gb(verdict.maxMb)} GB). Delete files you no longer need (rm, or find large ones with du -sh ~/* | sort -h), then try again.`;
}

export function tmpStorageRefusal(verdict: { usedMb: number; maxMb: number }): string {
  return `This computer's /tmp is full (${gb(verdict.usedMb)} GB of ${gb(verdict.maxMb)} GB). Delete temporary files you no longer need (rm, or find large ones with du -sh /tmp/* | sort -h), then try again. Keep files that matter in your home folder.`;
}
