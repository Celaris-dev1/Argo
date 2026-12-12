/**
 * Operator-declared input modalities for `local` and `openai-compatible`
 * endpoints. They default to text-only because guessing "image" would send
 * computer-tool screenshots into a model that cannot see; operators fronting
 * a vision model through a gateway declare it here.
 */

/** Declares every model on the endpoint vision-capable, including ids added later. */
export const ALL_VISION_MODELS = "*";

/** Comma-separated model ids the operator declares vision-capable, or `*` for all of them. */
export function declaredVisionModelIds(envName: string): ReadonlySet<string> {
  return new Set(
    (process.env[envName] ?? "")
      .split(",")
      .map((id) => id.trim())
      .filter((id) => id.length > 0),
  );
}

export function visionDeclared(ids: ReadonlySet<string>, modelId: string): boolean {
  return ids.has(ALL_VISION_MODELS) || ids.has(modelId);
}

export function inputModalities(acceptsImages: boolean): ("text" | "image")[] {
  return acceptsImages ? ["text", "image"] : ["text"];
}
