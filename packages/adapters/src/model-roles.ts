import type { AgentRunRequest, SecretStore } from "@argo/adapter-kit";
import type { ModelRole, ModelRoleChoice, ModelRoleSettings, SettingsScope } from "@argo/contracts";
import { backupChoiceKey, usableModelId } from "@argo/contracts";
import type { PrismaClient } from "@argo/db";
import { appliedModelRole } from "@argo/db";
import { resolveAutoReviewChecker } from "./auto-review.js";
import type { ModelChoice, ModelCredential } from "./model-selection.js";
import { findConnectedModelCredential, isCatalogModelChoice } from "./model-selection.js";
import { LOCAL_PROVIDER_ID } from "./pi-local-provider.js";

/** The deployment's configuration that stands in for a member who chose nothing. */
export type DeploymentModelDefaults = {
  /** The owner's saved default, ahead of the environment's. */
  settings?: { defaultModelProvider: string | null; defaultModelId: string | null } | null;
  /** The environment's model, when the deployment can run it. */
  deployment?: { provider: string; model: string } | null;
  env?: NodeJS.ProcessEnv;
};

/** What runs for a purpose without a member's choice, in the same shape as one. */
export function deploymentModelRole(
  role: ModelRole,
  defaults: DeploymentModelDefaults,
): ModelRoleSettings {
  if (role === "approval") {
    const checker = resolveAutoReviewChecker(defaults.env);
    return {
      primary: checker ? { provider: checker.provider, modelId: checker.model } : null,
      backups: [],
    };
  }
  const provider = defaults.settings?.defaultModelProvider ?? defaults.deployment?.provider;
  const modelId =
    usableModelId(defaults.settings?.defaultModelId) ?? usableModelId(defaults.deployment?.model);
  if (!provider || !modelId) return { primary: null, backups: [] };
  // The operator may name same-provider backups for the deployment default
  // (PI_DEFAULT_BACKUP_MODELS, comma-separated). Listing the primary among
  // them is harmless: it is dropped, so one list can serve deployments whose
  // primaries differ. A member's own backups still win over these.
  const backups = [
    ...new Set(
      (defaults.env?.PI_DEFAULT_BACKUP_MODELS ?? "")
        .split(",")
        .map((id) => usableModelId(id.trim()))
        .filter((id): id is string => Boolean(id) && id !== modelId),
    ),
  ].map((backupId) => ({ provider, modelId: backupId }));
  return { primary: { provider, modelId }, backups };
}

export type EffectiveModelRole = ModelRoleSettings & {
  /** Whose model leads: the member's own, the deployment's, or nobody's. */
  primarySource: "member" | "deployment" | null;
};

/** The member's ordered models for a purpose, with the deployment's filling what they left empty. */
export async function effectiveModelRole(
  prisma: Pick<
    PrismaClient,
    "spaceModelRoleChoice" | "userModelRoleChoice" | "spaceSettingOverride"
  >,
  scope: { userId: string; spaceId: string },
  role: ModelRole,
  defaults: DeploymentModelDefaults,
  requested?: SettingsScope,
): Promise<EffectiveModelRole> {
  const own = await appliedModelRole(prisma, scope, role, requested);
  if (own.primary) return { ...own, primarySource: "member" };
  const deployment = deploymentModelRole(role, defaults);
  return {
    primary: deployment.primary,
    backups: own.backups.length ? own.backups : deployment.backups,
    primarySource: deployment.primary ? "deployment" : null,
  };
}

export type MemberMainModel = ModelRoleChoice & {
  /** The connection that serves it; null when only the deployment can. */
  credential: ModelCredential;
};

/** The member's main model and the connection that serves it, resolved as validation does. */
export async function resolveMemberMainModel(
  deps: { prisma: PrismaClient; secretStore: Pick<SecretStore, "load"> },
  scope: { userId: string; spaceId: string },
): Promise<MemberMainModel | null> {
  return (await resolveMemberMainModelWithBackups(deps, scope)).main;
}

/**
 * The member's main model plus the backups saved behind it, from the one role
 * read. A run resolves both before the model opens; reading the role again
 * later just for the backups is a second serial lookup on the setup path.
 * Backups survive a missing primary, matching effectiveModelRole for "main",
 * whose deployment fallback carries no backups of its own.
 */
export async function resolveMemberMainModelWithBackups(
  deps: { prisma: PrismaClient; secretStore: Pick<SecretStore, "load"> },
  scope: { userId: string; spaceId: string },
): Promise<{ main: MemberMainModel | null; backups: ModelRoleChoice[] }> {
  const { primary, backups } = await appliedModelRole(deps.prisma, scope, "main");
  if (!primary) return { main: null, backups };
  const credential = await findConnectedModelCredential(
    deps.prisma,
    deps.secretStore,
    scope,
    primary.provider,
    primary.modelId,
    { credentialId: primary.credentialId },
  );
  return { main: { ...primary, credential }, backups };
}

/** Select configuration without loading secrets or applying a runtime-specific fallback. */
export function selectConfiguredModel(input: {
  /** The bot's or the run's own model; null follows the main model. */
  override: ModelChoice | null;
  hostedProvider?: string;
  overrideCredential: ModelCredential;
  main: MemberMainModel | null;
  defaults: DeploymentModelDefaults;
}) {
  const { override: bot, overrideCredential, main } = input;
  const hasOverride = Boolean(bot?.modelProvider && usableModelId(bot.modelId));
  // A model runs on its own connection, or on the deployment's: any model the operator's own
  // server still offers, or its funded provider.
  const runnable = (
    provider: string | null | undefined,
    modelId: string | null | undefined,
    credential: ModelCredential,
  ) => {
    if (credential) return true;
    if (!provider || !modelId) return false;
    return provider === LOCAL_PROVIDER_ID
      ? input.defaults.deployment?.provider === provider && isCatalogModelChoice(provider, modelId)
      : provider === input.hostedProvider;
  };
  // The override provider, model and credential must win together.
  const useOverride = hasOverride && runnable(bot?.modelProvider, bot?.modelId, overrideCredential);
  const useMain =
    !useOverride && main !== null && runnable(main.provider, main.modelId, main.credential);
  const fallback = deploymentModelRole("main", input.defaults).primary;
  const selected = useOverride
    ? {
        provider: bot!.modelProvider!,
        id: usableModelId(bot!.modelId),
        credential: overrideCredential,
        source: "override" as "override" | "main" | "deployment",
      }
    : useMain
      ? {
          provider: main.provider,
          id: main.modelId,
          credential: main.credential,
          source: "main" as "override" | "main" | "deployment",
        }
      : {
          provider: fallback?.provider,
          id: fallback?.modelId ?? null,
          credential: null,
          source: "deployment" as "override" | "main" | "deployment",
        };
  // The main model's effort belongs to that model, so an override of the same model keeps it.
  const mainThinking =
    main &&
    selected.id &&
    backupChoiceKey(main) ===
      backupChoiceKey({ provider: selected.provider ?? "", modelId: selected.id })
      ? (main.thinkingLevel ?? null)
      : null;
  return {
    ...selected,
    // Preserve bot thinking for the main model; drop it for an unavailable override.
    thinkingLevel:
      hasOverride && !useOverride
        ? null
        : (((bot?.thinkingLevel ?? mainThinking) as AgentRunRequest["model"]["thinkingLevel"]) ??
          null),
  };
}
