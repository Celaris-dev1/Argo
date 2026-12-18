import type { WorkspaceExportLimits } from "@argo/adapter-kit";
import { shellQuote } from "@argo/core/node/desktop-runtime";

/** The most one save copies; a larger home keeps running unsaved. */
export const WORKSPACE_SAVE_LIMITS: WorkspaceExportLimits = {
  maxBytes: 5 * 1024 ** 3,
  maxFiles: 1_000_000,
};

/** Save bounds for exempt users; archive read bounds and physical disk still apply. */
export const UNLIMITED_WORKSPACE_SAVE_LIMITS: WorkspaceExportLimits = {
  maxBytes: 100 * 1024 ** 3,
  maxFiles: 2_000_000,
};

const PLAN_CACHE_MS = 60_000;
const planCache = new Map<string, { paid: boolean; until: number }>();

/** The save cap for people without a paid plan: `ARGO_MAX_HOME_MB`, else the default. */
function defaultSaveLimits(env: NodeJS.ProcessEnv): WorkspaceExportLimits {
  const mb = Number(env.ARGO_MAX_HOME_MB);
  return Number.isFinite(mb) && mb > 0
    ? { ...WORKSPACE_SAVE_LIMITS, maxBytes: Math.floor(mb * 1024 ** 2) }
    : WORKSPACE_SAVE_LIMITS;
}

/**
 * Whether the deployment's computer profile hook gives this person a paid profile. Undefined
 * when no hook is configured or it cannot answer; answers are reused briefly.
 */
async function hasPaidProfile(
  userId: string,
  env: NodeJS.ProcessEnv,
  fetchImpl: typeof fetch,
): Promise<boolean | undefined> {
  const hook = env.SANDBOX_COMPUTER_PROFILE_URL?.trim();
  if (!hook) return undefined;
  const cached = planCache.get(userId);
  if (cached && cached.until > Date.now()) return cached.paid;
  try {
    const url = new URL(hook);
    url.searchParams.set("userId", userId);
    const token = env.SANDBOX_COMPUTER_PROFILE_TOKEN?.trim();
    const res = await fetchImpl(url, {
      headers: token ? { authorization: `Bearer ${token}` } : {},
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) return undefined;
    const body = (await res.json()) as { profile?: unknown };
    const paid = typeof body.profile === "string" && body.profile.length > 0;
    if (planCache.size > 1000) planCache.clear();
    planCache.set(userId, { paid, until: Date.now() + PLAN_CACHE_MS });
    return paid;
  } catch {
    return undefined;
  }
}

/**
 * The save limits for a user. Ids in `ARGO_UNLIMITED_STORAGE_USER_IDS` and people the profile
 * hook gives a paid profile save without the cap; everyone else gets `ARGO_MAX_HOME_MB`. A hook
 * that cannot answer never caps anyone, so an outage cannot block a paid person's save.
 */
export async function workspaceSaveLimitsForUser(
  userId: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<WorkspaceExportLimits> {
  if (!userId) return defaultSaveLimits(env);
  const exempt = (env.ARGO_UNLIMITED_STORAGE_USER_IDS ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
  if (exempt.includes(userId)) return UNLIMITED_WORKSPACE_SAVE_LIMITS;
  const paid = await hasPaidProfile(userId, env, fetchImpl);
  if (paid === undefined && env.SANDBOX_COMPUTER_PROFILE_URL?.trim())
    return UNLIMITED_WORKSPACE_SAVE_LIMITS;
  return paid ? UNLIMITED_WORKSPACE_SAVE_LIMITS : defaultSaveLimits(env);
}

/** True when a paid plan would lift this person's save cap. */
export async function paidPlanLiftsSaveCap(
  userId: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  if (!userId) return false;
  return (await hasPaidProfile(userId, env, fetchImpl)) === false;
}

/** Clears cached plan answers; for tests. */
export function resetSavePlanCache(): void {
  planCache.clear();
}

const browserDirectories = [
  "Cache",
  "Code Cache",
  "CacheStorage",
  "GPUCache",
  "GrShaderCache",
  "ShaderCache",
  "DawnGraphiteCache",
  "DawnWebGPUCache",
  "GraphiteDawnCache",
  "Crashpad",
  "startup_cache",
  "cache2",
  // Components and models the browser downloads again on its own; each copy is per bot.
  "ActorSafetyLists",
  "CertificateRevocation",
  "component_crx_cache",
  "Crowd Deny",
  "DeferredBrowserMetrics",
  "Dictionaries",
  "extensions_crx_cache",
  "hyphen-data",
  "OnDeviceHeadSuggestModel",
  "optimization_guide_model_store",
  "OptimizationHints",
  "PKIMetadata",
  "Safe Browsing",
  "SafetyTips",
  "screen_ai",
  "Subresource Filter",
  "WasmTtsEngine",
  "WidevineCdm",
  "ZxcvbnData",
];
const browserFiles = [
  "BrowserMetrics",
  "BrowserMetrics-spare.pma",
  "DevToolsActivePort",
  "SingletonCookie",
  "SingletonLock",
  "SingletonSocket",
  ".parentlock",
  "lock",
];
const alternatives = (names: readonly string[]) =>
  names.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");

// POSIX extended expressions also run in GNU find. Keep the policy here, including the
// browser's historical name matching, rather than maintaining separate shell exclusions.
const exclusions = [
  {
    pattern:
      "(.*/)?(\\.cache|\\.npm|\\.pnpm-store|node_modules|\\.venv|__pycache__|\\.next|\\.turbo|\\.yarn/cache)",
    kind: "directory",
  },
  { pattern: "(.*/)?([^/]*\\.log|core|core\\.[0-9]+)", kind: "file" },
  { pattern: `\\.browser-profiles/(.*/)?(${alternatives(browserDirectories)})`, kind: "any" },
  { pattern: `\\.browser-profiles/(.*/)?(${alternatives(browserFiles)})`, kind: "entry" },
] as const;
const rules = exclusions.map((rule) => ({ ...rule, regex: new RegExp(`^${rule.pattern}$`) }));

/** Paths are relative to the home; file patterns never exclude directories. */
export function shouldSkipPortableWorkspaceFile(relative: string, isDirectory = false): boolean {
  const segments = relative.replace(/^\.\//, "").split("/");
  return rules.some((rule) =>
    segments.some((_, index) => {
      const last = index === segments.length - 1;
      if (rule.kind === "file" && (!last || isDirectory)) return false;
      if (rule.kind === "directory" && last && !isDirectory) return false;
      if (rule.kind === "entry" && !last) return false;
      return rule.regex.test(segments.slice(0, index + 1).join("/"));
    }),
  );
}

/** Run find from the home with `.`; excluded directories are never descended into. */
export function workspaceSaveFindExpression(): string {
  const expressions = exclusions.map(({ pattern, kind }) => {
    const type = kind === "directory" ? "-type d " : kind === "file" ? "-type f " : "";
    return `\\( ${type}-regex ${shellQuote(`./${pattern}`)} \\)`;
  });
  return `-regextype posix-extended \\( ${expressions.join(" -o ")} \\) -prune -o -type f`;
}
