import type { UsageLimit } from "@argo/contracts";
import { UsageLimitSchema } from "@argo/contracts";
import type { Model, MutableModels, Provider } from "@earendil-works/pi-ai";
import { createProvider } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { z } from "zod";

import { declaredVisionModelIds, inputModalities, visionDeclared } from "./model-modalities.js";
/**
 * Local OpenAI-compatible model server (Ollama, LM Studio, llama.cpp, MLX).
 * Keyless servers get a placeholder because Models hides providers with no
 * resolvable auth; a keyed deployment endpoint uses ARGO_LOCAL_MODELS_KEY.
 */
export const LOCAL_PROVIDER_ID = "local";

/** Model ids the local server serves with vision, declared by the operator. */
export const LOCAL_VISION_MODELS_ENV = "ARGO_LOCAL_VISION_MODELS";

export function localVisionModelIds(): ReadonlySet<string> {
  return declaredVisionModelIds(LOCAL_VISION_MODELS_ENV);
}

const DEFAULT_BASE_URL = "http://127.0.0.1:11434/v1";
const DEFAULT_CONTEXT_WINDOW = 32_768;
const DEFAULT_MAX_TOKENS = 4_096;

export function localBaseUrl(): string {
  const value = process.env.ARGO_LOCAL_MODELS_URL?.trim() || DEFAULT_BASE_URL;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("ARGO_LOCAL_MODELS_URL must be an absolute HTTP(S) URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("ARGO_LOCAL_MODELS_URL must be an absolute HTTP(S) URL");
  }
  return value;
}

/** Bearer key for a keyed deployment endpoint. Stays on the server: runs send it, clients never see it. */
function localApiKey(): string {
  return process.env.ARGO_LOCAL_MODELS_KEY?.trim() || "local";
}

/** The name members see for the deployment's models. Set, it replaces the endpoint in disclosures. */
export function localModelsName(): string | undefined {
  return process.env.ARGO_LOCAL_MODELS_NAME?.trim() || undefined;
}

/** Throws instead of `Number(x) || default`, which would swallow a typo or accept a negative window. */
function tokenLimit(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer, received "${raw}"`);
  }
  return value;
}

/** Comma-separated model ids exactly as the local server names them. */
function localModelIds(): string[] {
  return modelIdList(process.env.ARGO_LOCAL_MODELS);
}

/** Models the operator still runs for whoever chose them, but offers to nobody new. */
export function isUnofferedLocalModel(id: string): boolean {
  return modelIdList(process.env.ARGO_LOCAL_UNOFFERED_MODELS).includes(id);
}

function modelIdList(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter((id) => id.length > 0);
}

function localModel(id: string): Model<"openai-completions"> {
  return {
    id,
    name: id,
    api: "openai-completions",
    provider: LOCAL_PROVIDER_ID,
    baseUrl: localBaseUrl(),
    reasoning: false,
    compat: { supportsDeveloperRole: false, supportsReasoningEffort: false },
    input: inputModalities(visionDeclared(localVisionModelIds(), id)),
    // Runs on the operator's own hardware, so there is nothing to bill.
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: tokenLimit("ARGO_LOCAL_CONTEXT_WINDOW", DEFAULT_CONTEXT_WINDOW),
    maxTokens: tokenLimit("ARGO_LOCAL_MAX_TOKENS", DEFAULT_MAX_TOKENS),
  };
}

export function localProvider(): Provider | undefined {
  const ids = localModelIds();
  if (!ids.length) return undefined;
  return createProvider({
    id: LOCAL_PROVIDER_ID,
    name: localModelsName() ?? "Local (Ollama / LM Studio)",
    baseUrl: localBaseUrl(),
    auth: {
      apiKey: {
        name: "Local model server",
        resolve: async () => ({
          auth: { apiKey: localApiKey(), baseUrl: localBaseUrl() },
          source: "local model server",
        }),
      },
    },
    models: ids.map(localModel),
    api: openAICompletionsApi(),
  });
}

/** The deployment endpoint meters free usage per member; other providers never see the member id. */
export const MEMBER_HEADER = "x-argo-member";

export function memberHeaders(
  provider: string,
  userId: string | undefined,
  headers: Record<string, string | null> | undefined,
): Record<string, string | null> | undefined {
  if (provider !== LOCAL_PROVIDER_ID || !userId) return headers;
  return { ...headers, [MEMBER_HEADER]: userId };
}

/**
 * Today's allowances for one member from a keyed deployment endpoint. Undefined when the endpoint is
 * unkeyed, does not report limits, or does not answer quickly: usage then shows totals only.
 */
export async function localUsageLimits(userId: string): Promise<UsageLimit[] | undefined> {
  if (!process.env.ARGO_LOCAL_MODELS_KEY?.trim() || !process.env.ARGO_LOCAL_MODELS_URL?.trim()) {
    return undefined;
  }
  try {
    const response = await fetch(`${localBaseUrl().replace(/\/+$/, "")}/usage`, {
      headers: { authorization: `Bearer ${localApiKey()}`, [MEMBER_HEADER]: userId },
      signal: AbortSignal.timeout(3_000),
    });
    if (!response.ok) return undefined;
    const parsed = z.object({ limits: z.array(UsageLimitSchema) }).safeParse(await response.json());
    return parsed.success && parsed.data.limits.length > 0 ? parsed.data.limits : undefined;
  } catch {
    return undefined;
  }
}

export function registerLocalProvider(models: MutableModels): MutableModels {
  const provider = localProvider();
  if (provider) models.setProvider(provider);
  return models;
}
