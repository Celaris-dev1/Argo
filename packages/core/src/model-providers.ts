import type { ModelCatalogEntry } from "@argo/contracts";
import {
  canonicalPiProviderId,
  DEFAULT_MODEL_MAX_TOKENS,
  normalizeOpenAiCompatibleBaseUrl,
  OPENAI_COMPATIBLE_PROVIDER_ID,
  selectCompatibleModelCredential,
  withConnectionName,
} from "@argo/contracts";
import { matchesSearchQuery } from "./search.js";

/** Effort choices an OpenAI-compatible endpoint stores when reasoning is enabled. */
export const COMPATIBLE_THINKING_LEVELS = [
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

const THINKING_LEVELS = ["off", ...COMPATIBLE_THINKING_LEVELS] as const;

/**
 * The max-tokens field for a connection. An OpenAI-compatible endpoint always sends a limit, so
 * an unsaved one shows the default it would get; catalog providers leave it blank to use theirs.
 */
export function connectionMaxTokensField(providerId: string, stored: number | undefined): string {
  if (providerId === OPENAI_COMPATIBLE_PROVIDER_ID) {
    return String(stored ?? DEFAULT_MODEL_MAX_TOKENS);
  }
  return stored !== undefined ? String(stored) : "";
}

/**
 * Map a staged effort onto the levels a model actually supports.
 * An exact match is kept. Otherwise the nearest supported effort is used
 * (higher first, then lower). Models that cannot think, and the "off" level,
 * reset to null so the runtime default applies.
 * `supported === undefined` means the model is outside the catalog: a concrete
 * level is kept because there is no allowance list to clamp against.
 */
export function clampCatalogThinkingLevel(
  level: string | null | undefined,
  supported: readonly string[] | undefined,
): string | null {
  if (!level || level === "off") return null;
  if (supported === undefined) return level;
  const available = supported.filter((entry) => entry !== "off");
  if (available.length === 0) return null;
  if (available.includes(level)) return level;
  const requestedIndex = THINKING_LEVELS.indexOf(level as (typeof THINKING_LEVELS)[number]);
  if (requestedIndex === -1) return null;
  for (let index = requestedIndex; index < THINKING_LEVELS.length; index++) {
    const candidate = THINKING_LEVELS[index];
    if (candidate && candidate !== "off" && available.includes(candidate)) return candidate;
  }
  for (let index = requestedIndex - 1; index >= 0; index--) {
    const candidate = THINKING_LEVELS[index];
    if (candidate && candidate !== "off" && available.includes(candidate)) return candidate;
  }
  return null;
}

export const POPULAR_MODEL_PROVIDER_IDS = [
  "openai-codex",
  "anthropic",
  "openai",
  "openrouter",
  "google",
] as const;

const DEFAULT_PROVIDER_COUNT = POPULAR_MODEL_PROVIDER_IDS.length;
const POPULAR_MODEL_PROVIDER_IDS_LIST: readonly string[] = POPULAR_MODEL_PROVIDER_IDS;

/** Popular providers in curated order, then the rest in their original order. */
export function popularModelProvidersFirst<T>(
  items: readonly T[],
  providerId: (item: T) => string,
): T[] {
  const rank = (item: T) => {
    const index = POPULAR_MODEL_PROVIDER_IDS_LIST.indexOf(providerId(item));
    return index === -1 ? DEFAULT_PROVIDER_COUNT : index;
  };
  return [...items].sort((a, b) => rank(a) - rank(b));
}

/**
 * Model to preselect when a provider row is opened: the saved/preferred id
 * when that provider carries it, otherwise its recommended model, then its
 * first catalog entry.
 *
 * Aggregator providers prefix ids with the upstream vendor ("openai/gpt-6-luna"
 * on OpenRouter) while first-party providers expose the same model unprefixed
 * ("gpt-6-luna" on OpenAI Codex), so the preferred id's basename is tried after
 * the exact id. This is only a preselection — the user still confirms the pick.
 */
export function pickCatalogModelId(
  catalog: readonly { provider: string; id: string; recommended?: boolean }[],
  provider: string,
  preferredId?: string | null,
): string {
  const entries = catalog.filter(
    (entry) => canonicalPiProviderId(entry.provider) === canonicalPiProviderId(provider),
  );
  if (preferredId) {
    if (entries.some((entry) => entry.id === preferredId)) return preferredId;
    const basename = preferredId.split("/").at(-1);
    if (basename && basename !== preferredId) {
      const shared = entries.find((entry) => entry.id === basename);
      if (shared) return shared.id;
    }
  }
  return entries.find((entry) => entry.recommended)?.id ?? entries[0]?.id ?? "";
}

/** Return the active choice separately when it is not one of the search results. */
export function selectedProviderOutsideSearchResults(
  filteredProviders: readonly ModelCatalogEntry[],
  allProviders: readonly ModelCatalogEntry[],
  selectedProvider: string,
): ModelCatalogEntry | undefined {
  if (
    filteredProviders.some((entry) => entry.provider === canonicalPiProviderId(selectedProvider))
  ) {
    return undefined;
  }
  return allProviders.find((entry) => entry.provider === canonicalPiProviderId(selectedProvider));
}

/**
 * Display forms the DeepSeek API rejects. The selectable id stays the API model
 * id (`deepseek-flash`, `deepseek-v4-pro`); the catalog label can stay human-readable.
 */
const DEEPSEEK_DISPLAY_MODEL_IDS: Record<string, string> = {
  deepseekv41flash: "deepseek-flash",
  deepseekv4pro: "deepseek-v4-pro",
};

export type ConnectedModelChoice = {
  key: string;
  provider: string;
  modelId: string;
  label: string;
  providerLabel?: string;
  modelLabel?: string;
  /** The catalog says whether the model reads images; unknown for free-form ids. */
  images?: boolean;
};

type CatalogModelRef = {
  managed?: boolean;
  provider: string;
  id: string;
  label: string;
  providerName?: string;
  placeholder?: boolean;
  images?: boolean;
};

type CredentialModelRef = {
  provider: string;
  label: string;
  modelId?: string | null;
  enabledModelIds?: readonly string[] | null;
  isDefault?: boolean;
  preferenceRank?: number;
};

function modelToken(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "");
}

/** API id for a known DeepSeek display label, when it differs from `modelId`. */
function canonicalApiModelId(provider: string, modelId: string): string | undefined {
  if (provider !== "deepseek") return undefined;
  const canonical = DEEPSEEK_DISPLAY_MODEL_IDS[modelToken(modelId)];
  if (!canonical || canonical === modelId) return undefined;
  return canonical;
}

export function modelOptionKey(provider: string, modelId: string): string {
  return `${canonicalPiProviderId(provider)}::${modelId}`;
}

export function parseModelOptionKey(key: string): { provider: string; modelId: string } | null {
  const separator = key.indexOf("::");
  if (separator <= 0) return null;
  return {
    provider: canonicalPiProviderId(key.slice(0, separator)),
    modelId: key.slice(separator + 2),
  };
}

/**
 * Model id safe to submit. Catalog ids pass through. A display label such as
 * "DeepSeek-V4.1-Flash" resolves to the API id the catalog actually calls.
 * An id the catalog does not know stays unchanged so a custom model still works.
 */
export function resolveSelectableModelId(
  catalog: readonly CatalogModelRef[],
  provider: string,
  modelId: string,
): string {
  const trimmed = modelId.trim();
  if (!trimmed) return "";
  const canonical = canonicalApiModelId(provider, trimmed);
  if (canonical) return canonical;
  const entries = catalog.filter(
    (entry) =>
      canonicalPiProviderId(entry.provider) === canonicalPiProviderId(provider) &&
      !entry.placeholder,
  );
  if (entries.some((entry) => entry.id === trimmed)) return trimmed;
  const token = modelToken(trimmed);
  const byId = entries.filter((entry) => modelToken(entry.id) === token);
  if (byId.length === 1 && byId[0]) return byId[0].id;
  const byLabel = entries.filter(
    (entry) => modelToken(entry.label) === token && modelToken(entry.id) !== token,
  );
  if (byLabel.length === 1 && byLabel[0]) return byLabel[0].id;
  return trimmed;
}

function freeFormChoice(credential: CredentialModelRef, modelId: string): ConnectedModelChoice {
  return {
    key: modelOptionKey(credential.provider, modelId),
    provider: credential.provider,
    modelId,
    label: withConnectionName(modelId, credential.label),
    providerLabel: credential.label,
    modelLabel: modelId,
  };
}

function catalogChoices(providerModels: readonly CatalogModelRef[]): ConnectedModelChoice[] {
  return providerModels.map((entry) => {
    const modelId = resolveSelectableModelId(providerModels, entry.provider, entry.id);
    return {
      key: modelOptionKey(entry.provider, modelId),
      provider: entry.provider,
      modelId,
      label: withConnectionName(entry.label, entry.providerName ?? entry.provider),
      providerLabel: entry.providerName ?? entry.provider,
      modelLabel: entry.label,
      images: entry.images,
    };
  });
}

/** The connected credential that runs `modelId`: an enabled id or the connection default. */
export function credentialForModel<C extends CredentialModelRef>(
  credentials: readonly C[],
  provider: string | null | undefined,
  modelId: string | null | undefined,
): C | undefined {
  if (!provider || !modelId) return undefined;
  const candidates = credentials.filter((credential) => credential.provider === provider);
  const preferences = [...candidates].sort(
    (left, right) =>
      Number(Boolean(right.isDefault)) - Number(Boolean(left.isDefault)) ||
      (left.preferenceRank ?? Infinity) - (right.preferenceRank ?? Infinity),
  );
  const matching = preferences.filter((credential) => credential.modelId === modelId);
  const preferred =
    preferences.find(
      (credential) =>
        credential.isDefault || credential.preferenceRank !== undefined || credential.modelId,
    ) ?? candidates[0];
  const selected = matching.find((credential) => credential.isDefault) ?? matching[0] ?? preferred;
  if (provider !== "openai-compatible")
    return (
      matching[0] ?? candidates.find((credential) => credential.enabledModelIds?.includes(modelId))
    );
  if (!selected) return undefined;
  const refs = candidates.map((credential) => ({
    credential,
    defaultModel: credential.modelId,
    enabledModelIds: credential.enabledModelIds,
  }));
  return selectCompatibleModelCredential(
    refs.find((ref) => ref.credential === selected)!,
    refs,
    modelId,
  )?.credential;
}

/**
 * Models a connected provider can run. Catalog entries submit their API ids.
 * A saved display label expands to those ids instead of becoming the only choice.
 * A custom id that is not a catalog label stays a single free-form option.
 * A connection with enabled ids offers one free-form option per id.
 */
export function connectedModelChoices(
  credentials: readonly CredentialModelRef[],
  catalog: readonly CatalogModelRef[],
): ConnectedModelChoice[] {
  const choices: ConnectedModelChoice[] = [];
  const seen = new Set<string>();
  for (const credential of credentials) {
    const providerModels = catalog.filter(
      (entry) =>
        canonicalPiProviderId(entry.provider) === canonicalPiProviderId(credential.provider) &&
        !entry.placeholder,
    );
    const raw = credential.modelId?.trim() ?? "";
    const resolved = raw ? resolveSelectableModelId(providerModels, credential.provider, raw) : "";
    const resolvedInCatalog = providerModels.some(
      (entry) => resolveSelectableModelId(providerModels, entry.provider, entry.id) === resolved,
    );
    const enabled = (credential.enabledModelIds ?? []).map((id) => id.trim()).filter(Boolean);
    const next: ConnectedModelChoice[] =
      enabled.length > 0
        ? enabled.map((id) => ({
            ...freeFormChoice(credential, id),
            images: providerModels.find((entry) => entry.id === id)?.images,
          }))
        : raw && !resolvedInCatalog
          ? [freeFormChoice(credential, resolved || raw)]
          : catalogChoices(providerModels);
    choices.push(...next);
  }
  choices.push(...catalogChoices(catalog.filter((entry) => entry.managed && !entry.placeholder)));
  return choices.filter((choice) => {
    if (seen.has(choice.key)) return false;
    seen.add(choice.key);
    return true;
  });
}

/** Match a model by name, id, or provider name; a blank query keeps every model. */
export function filterModelCatalog(
  entries: readonly ModelCatalogEntry[],
  query: string,
): readonly ModelCatalogEntry[] {
  if (!query.trim()) return entries;
  return entries.filter((entry) =>
    matchesSearchQuery(query, entry.label, entry.id, entry.providerName ?? entry.provider),
  );
}

/** Model lists longer than this get a search field. */
export const MODEL_SEARCH_THRESHOLD = 10;

export type ChatModelChoice = {
  key: string;
  label: string;
  provider?: string;
  modelId?: string;
  providerLabel?: string;
  modelLabel?: string;
  title?: string;
  detail?: string;
  images?: boolean;
  tier?: "free" | "paid";
};

/** Display names for Argo's hosted models; raw ids never reach the picker or chip. */
const PRETTY_MODEL_NAMES: Record<string, string> = {
  "gpt-6.1-sol": "GPT-6.1 Sol",
  "gpt-6-astra": "GPT-6.3 Astra",
  "glm-5.4": "GLM 5.4",
  "glm-5.3-flash-abliterated": "GLM 5.3 Flash",
  "glm-5.3-uncensored": "GLM 5.3 Uncensored",
  "qwen4-35b-a3b-abliterated": "Qwen4 35B Abliterated",
  "mistral-5-nano-abliterated": "Mistral 5 Nano Abliterated",
  "muse-glimmer-1.5-abliterated": "Muse Glimmer 1.5 Abliterated",
  "deepseek-v4.1-flash-fast": "DeepSeek V4.1 Flash",
  "deepseek-v4.1-flash-abliterated-fast": "DeepSeek V4.1 Flash Abliterated",
  "deepseek-v4-pro-uncensored": "DeepSeek V4 Pro Uncensored",
  "minimax-m3.1-flash": "MiniMax M3.1 Flash",
  "kimi-k3.1-pro": "Kimi K3.1 Pro",
  "aethos-symbiosis-v2": "AETHOS Symbiosis v2",
  "aethos-palamedes": "AETHOS Palamedes",
  "aethos-cerberus": "AETHOS Cerberus",
  "aethos-daisanome-v1": "AETHOS Daisanome",
};
/** Alibaba Cloud models the gateway serves to paid plans. */
const ALIBABA_MODEL_IDS = [
  "deepseek-v4-pro",
  "deepseek-v4.1-flash",
  "glm-5",
  "glm-5.1",
  "glm-5.2",
  "glm-5.3",
  "glm-5.3-prime",
  "kimi-k2.5",
  "kimi-k2.6",
  "kimi-k2.7-code",
  "kimi-k3",
  "qwen-flash",
  "qwen-max",
  "qwen-max-longcontext",
  "qwen-plus",
  "qwen3-coder-flash",
  "qwen3-omni-flash",
  "qwen3-vl-plus",
  "qwen3.5-122b-a10b",
  "qwen3.5-27b",
  "qwen3.5-35b-a3b",
  "qwen3.5-397b-a17b",
  "qwen3.5-flash",
  "qwen3.5-omni-flash",
  "qwen3.5-omni-plus",
  "qwen3.5-plus",
  "qwen3.6-27b",
  "qwen3.6-35b-a3b",
  "qwen3.6-flash",
  "qwen3.6-plus",
  "qwen3.7-flash",
  "qwen3.7-max",
  "qwen3.7-plus",
  "qwen3.8-2.4t-a95b",
  "qwen3.8-27b",
  "qwen3.8-flash",
  "qwen3.8-max",
  "qwen3.8-omni-flash",
  "qwen4-35b-a3b",
  "qwen4-max",
];
const PAID_MODEL_IDS = new Set([
  ...ALIBABA_MODEL_IDS,
  "glm-5.4",
  "glm-5.3-flash-abliterated",
  "glm-5.3-uncensored",
  "deepseek-v4-pro-uncensored",
  "kimi-k3.1-pro",
]);
const FREE_MODEL_IDS = new Set([
  "gpt-6.1-sol",
  "gpt-6-astra",
  "qwen4-35b-a3b-abliterated",
  "mistral-5-nano-abliterated",
  "muse-glimmer-1.5-abliterated",
  "deepseek-v4.1-flash-fast",
  "deepseek-v4.1-flash-abliterated-fast",
  "minimax-m3.1-flash",
  "aethos-symbiosis-v2",
  "aethos-palamedes",
  "aethos-cerberus",
  "aethos-daisanome-v1",
]);
const MODEL_BLURBS: Record<string, string> = {
  "gpt-6.1-sol": "Free on every plan · smart, fast",
  "gpt-6-astra": "Free · 1M tokens/day · strongest",
  "glm-5.4": "Navigator / Desktop · coding",
  "qwen4-35b-a3b-abliterated": "Free · uncensored, fast",
  "mistral-5-nano-abliterated": "Free · uncensored",
  "muse-glimmer-1.5-abliterated": "Free · uncensored",
  "deepseek-v4.1-flash-fast": "Free · fast",
  "deepseek-v4.1-flash-abliterated-fast": "Free · uncensored",
  "minimax-m3.1-flash": "Free · fast",
  "kimi-k3.1-pro": "Navigator / Desktop · long context",
  "aethos-cerberus": "Free · fastest AETHOS",
  "aethos-symbiosis-v2": "Free · AETHOS",
  "aethos-palamedes": "Free · AETHOS",
};
const RECOMMENDED_MODEL_IDS = [
  "gpt-6.1-sol",
  "gpt-6-astra",
  "glm-5.4",
  "qwen4-35b-a3b-abliterated",
];

function bareModelId(modelId: string | undefined): string {
  if (!modelId) return "";
  const tail = modelId.trim().replace(/\s*\([^)]*\)\s*$/, "");
  return (tail.includes("/") ? tail.slice(tail.lastIndexOf("/") + 1) : tail).toLowerCase();
}

/** Human name for a model id; unknown ids are title-cased, never shown raw-kebab. */
export function prettyModelName(modelId: string | null | undefined): string {
  if (!modelId) return "";
  const bare = bareModelId(modelId);
  if (PRETTY_MODEL_NAMES[bare]) return PRETTY_MODEL_NAMES[bare];
  if (!bare.includes("-") && !bare.includes("_")) return modelId;
  return bare
    .split(/[-_]/)
    .filter(Boolean)
    .map((part) => (/^\d/.test(part) ? part : part.charAt(0).toUpperCase() + part.slice(1)))
    .join(" ");
}

/** Plan tier for Argo's hosted models; undefined for bring-your-own-key models. */
export function modelTier(modelId: string | undefined): "free" | "paid" | undefined {
  const bare = bareModelId(modelId);
  if (PAID_MODEL_IDS.has(bare)) return "paid";
  if (FREE_MODEL_IDS.has(bare)) return "free";
  return undefined;
}

/** Filter on full labels before shortening rows; saved/default choices stay first. */
export function groupModelChoices(choices: readonly ChatModelChoice[], query: string) {
  const sections: { key: string; heading?: string; data: ChatModelChoice[] }[] = [];
  const filtered = filterModelChoices(choices, query);
  // Hosted models lead: Recommended, then Free, then Paid. The space default
  // (key "") stays first and ungrouped; other models keep provider grouping.
  if (filtered.some((choice) => choice.tier)) {
    const rank = (choice: ChatModelChoice) => {
      const index = RECOMMENDED_MODEL_IDS.indexOf(bareModelId(choice.modelId));
      return index === -1 ? RECOMMENDED_MODEL_IDS.length : index;
    };
    const hosted = filtered.filter((choice) => choice.key && choice.tier);
    const recommended = hosted
      .filter((choice) => rank(choice) < RECOMMENDED_MODEL_IDS.length)
      .sort((a, b) => rank(a) - rank(b));
    const rest = hosted.filter((choice) => !recommended.includes(choice));
    const push = (key: string, heading: string, data: ChatModelChoice[]) => {
      if (data.length)
        sections.push({
          key,
          heading,
          data: data.map((c) => ({
            ...c,
            title: c.title ?? prettyModelName(c.modelId) ?? c.label,
          })),
        });
    };
    push("recommended", "Recommended", recommended);
    push(
      "free",
      "Free",
      rest.filter((c) => c.tier === "free"),
    );
    push(
      "paid",
      "Navigator / Desktop",
      rest.filter((c) => c.tier === "paid"),
    );
    const placed = new Set(sections.flatMap((section) => section.data.map((c) => c.key)));
    const defaults = filtered.filter((choice) => !choice.key);
    if (defaults.length) sections.unshift({ key: "ungrouped", data: defaults });
    for (const choice of filtered) {
      if (!choice.key || placed.has(choice.key)) continue;
      const vendor = choice.modelLabel?.match(/^([^:]+): (.+)$/);
      const heading = choice.providerLabel
        ? vendor?.[1]
          ? withConnectionName(vendor[1], choice.providerLabel)
          : choice.providerLabel
        : undefined;
      const key = heading ? `provider:${heading}` : "ungrouped-rest";
      let section = sections.find((entry) => entry.key === key);
      if (!section) {
        section = { key, heading, data: [] };
        sections.push(section);
      }
      section.data.push({
        ...choice,
        title: choice.title ?? vendor?.[2] ?? choice.modelLabel ?? choice.label,
      });
    }
    return sections;
  }
  for (const choice of filtered) {
    // The catalog has no vendor field. Its display convention is "Vendor: Model".
    const vendor = choice.modelLabel?.match(/^([^:]+): (.+)$/);
    const heading = choice.providerLabel
      ? vendor?.[1]
        ? withConnectionName(vendor[1], choice.providerLabel)
        : choice.providerLabel
      : undefined;
    const key = heading ? `provider:${heading}` : "ungrouped";
    let section = sections.find((entry) => entry.key === key);
    if (!section) {
      section = { key, heading, data: [] };
      if (heading) sections.push(section);
      else sections.unshift(section);
    }
    section.data.push({
      ...choice,
      title: choice.title ?? vendor?.[2] ?? choice.modelLabel ?? choice.label,
    });
  }
  return sections;
}

/**
 * A chat's model picker: the space default (key ""), then a saved model no
 * connection offers any more, then every connected model.
 */
export function chatModelChoices(
  connected: readonly ConnectedModelChoice[],
  selectedKey: string,
  spaceDefaultLabel: string,
  /** Whether the space's default model reads images, when the catalog knows. */
  spaceDefaultImages?: boolean,
): ChatModelChoice[] {
  const choices: ChatModelChoice[] = [
    { key: "", label: spaceDefaultLabel, images: spaceDefaultImages },
  ];
  if (selectedKey && !connected.some((option) => option.key === selectedKey)) {
    const saved = parseModelOptionKey(selectedKey);
    choices.push({
      key: selectedKey,
      label: saved?.modelId ?? selectedKey,
      provider: saved?.provider,
      modelId: saved?.modelId,
    });
  }
  return choices.concat(connected).map((choice) => {
    const tier = modelTier(choice.modelId);
    const blurb = MODEL_BLURBS[bareModelId(choice.modelId)];
    return {
      ...choice,
      // Argo's hosted models all read images; catalog flags lag the gateway.
      ...(tier ? { tier, images: true } : {}),
      ...(blurb && !choice.detail ? { detail: blurb } : {}),
      ...(choice.modelId && PRETTY_MODEL_NAMES[bareModelId(choice.modelId)]
        ? { title: PRETTY_MODEL_NAMES[bareModelId(choice.modelId)] }
        : {}),
    };
  });
}

/**
 * Match a choice by label, model id, provider id, or (for a model that names its provider) the
 * provider's display name; a blank query keeps every choice. A choice without a provider only
 * uses providerLabel as a section heading, so that heading is not searched.
 */
export function filterModelChoices<C extends ChatModelChoice>(
  choices: readonly C[],
  query: string,
): readonly C[] {
  if (!query.trim()) return choices;
  return choices.filter((choice) =>
    matchesSearchQuery(
      query,
      choice.label,
      choice.modelId,
      choice.provider,
      choice.provider ? choice.providerLabel : undefined,
    ),
  );
}

type SavedCompatibleModels = { baseUrl?: string; enabledModelIds?: readonly string[] };

/** The server's endpoint form; half-typed text that is not a URL yet compares as trimmed text. */
function comparableBaseUrl(baseUrl: string): string {
  try {
    return normalizeOpenAiCompatibleBaseUrl(baseUrl);
  } catch {
    return baseUrl.trim();
  }
}

/** The saved enabled ids, but only while the form still points at the saved endpoint. */
export function savedCompatibleModelIds(
  credential: SavedCompatibleModels | undefined,
  baseUrl: string,
): string[] {
  if (
    !credential?.enabledModelIds ||
    comparableBaseUrl(credential.baseUrl ?? "") !== comparableBaseUrl(baseUrl)
  ) {
    return [];
  }
  return [...credential.enabledModelIds];
}

/** One row per model the endpoint may run: saved ids, then local ticks, then probed ids. */
export function compatibleModelRows(
  savedIds: readonly string[],
  enabledIds: readonly string[],
  probedIds: readonly string[],
): string[] {
  return [...new Set([...savedIds, ...enabledIds, ...probedIds])];
}

export function toggleEnabledModelId(
  enabledIds: readonly string[],
  id: string,
  enabled: boolean,
): string[] {
  return enabled ? [...new Set([...enabledIds, id])] : enabledIds.filter((entry) => entry !== id);
}

/**
 * Whether "Use this model" may switch the default to `modelId`. The server
 * refuses ids outside a saved list; an unread list (undefined) is not checked.
 */
export function canUseCompatibleModelAsDefault(
  savedIds: readonly string[] | undefined,
  modelId: string,
): boolean {
  return savedIds === undefined || savedIds.includes(modelId);
}
