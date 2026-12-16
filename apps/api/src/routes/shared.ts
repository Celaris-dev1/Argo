import {
  deploymentModelRole,
  hasHostedModelCredits,
  hostCredentialSource,
  mcpStdioAvailable,
  resolveMemberMainModel,
} from "@argo/adapters";
import type { Actor, Me } from "@argo/contracts";
import { attachmentMaxBytes, attachmentMaxCount, canonicalPiProviderId } from "@argo/contracts";
import type { RouterDeps } from "../router.js";

export { createAdapterContext as computerContext } from "@argo/adapter-kit";

function hostCredentials(active: boolean, provider: string) {
  return active
    ? { hostCredentialProvider: provider, hostCredentialSource: hostCredentialSource(provider) }
    : { hostCredentialProvider: null, hostCredentialSource: null };
}

export async function meDto(deps: RouterDeps, actor: Actor): Promise<Me> {
  const [user, setup, acceptedTerms] = await Promise.all([
    deps.prisma.user.findUniqueOrThrow({
      where: { id: actor.userId },
      select: {
        email: true,
        emailVerified: true,
        name: true,
        timezone: true,
        signupSurvey: { select: { userId: true } },
      },
    }),
    modelSetup(deps, actor),
    termsAccepted(deps, actor.userId),
  ]);
  // The admin check reads the same user row; isAdmin() would fetch it again.
  const admin = Boolean(
    user.emailVerified && (deps.env.adminEmails ?? []).includes(user.email.toLowerCase()),
  );
  const pendingTerms = acceptedTerms ? null : (deps.env.termsOfUse ?? null);
  return {
    ticketBoardEnabled: deps.env.ticketBoardEnabled === true,
    phoneCallsEnabled: deps.env.phoneCallsEnabled === true,
    navLinks: deps.env.navLinks ?? [],
    maxUploadSizeBytes: attachmentMaxBytes(deps.env),
    maxAttachmentsPerMessage: attachmentMaxCount(deps.env),
    userId: actor.userId,
    email: user.email,
    name: user.name,
    spaceId: actor.spaceId,
    isDeploymentOwner: false,
    isAdmin: admin,
    needsModel: setup.needsModel,
    defaultProvider: canonicalPiProviderId(setup.model?.provider ?? deps.env.defaultProvider),
    defaultModel: setup.model?.modelId ?? deps.env.defaultModel,
    // Set only while the active default is the deployment's own, running on host credentials.
    ...hostCredentials(
      !setup.main &&
        !setup.settings?.defaultModelProvider &&
        Boolean(deps.env.deploymentModelHostCredentials),
      deps.env.defaultProvider,
    ),
    computerHost: computerHostFor(setup.settings?.computerHost, deps.env.sandboxProvider),
    canChooseHostComputer:
      Boolean(deps.env.desktopHostChoiceEnabled) && deps.env.sandboxProvider === "docker",
    sandboxProvider: deps.env.sandboxProvider,
    mcpStdioEnabled:
      admin &&
      mcpStdioAvailable({
        stdioEnabled: deps.env.mcpStdioEnabled,
        allowedCommands: deps.env.mcpStdioAllowedCommands,
      }),
    avatarStyle: "organic",
    timezone: user.timezone ?? null,
    billingEnabled: Boolean(deps.billing),
    // Only billing deployments ask; self-hosted installs never see the survey.
    needsSignupSurvey: Boolean(deps.billing) && !user.signupSurvey,
    paymentWalletProvider: deps.paymentWallet
      ? { id: deps.paymentWallet.describe().id, name: deps.paymentWallet.displayName }
      : null,
    pendingTerms,
  };
}

/**
 * Accepted Terms, per database client. Acceptance of a version is only ever
 * added, never withdrawn, so a positive answer cannot go stale; a negative
 * is never cached, so accepting on another shard is seen on the next read.
 */
const acceptedTermsByClient = new WeakMap<object, Set<string>>();
const MAX_CACHED_TERM_ACCEPTANCES = 10_000;

/** Whether this account accepted the operator's current Terms of Use, or none are configured. */
export async function termsAccepted(deps: RouterDeps, userId: string): Promise<boolean> {
  const terms = deps.env.termsOfUse;
  if (!terms) return true;
  const key = `${terms.version}\u0000${userId}`;
  let accepted = acceptedTermsByClient.get(deps.prisma);
  if (accepted?.has(key)) return true;
  const row = await deps.prisma.termsAcceptance.findUnique({
    where: { userId_version: { userId, version: terms.version } },
    select: { userId: true },
  });
  if (row) {
    if (!accepted || accepted.size >= MAX_CACHED_TERM_ACCEPTANCES) {
      accepted = new Set();
      acceptedTermsByClient.set(deps.prisma, accepted);
    }
    accepted.add(key);
  }
  return row !== null;
}

function computerHostFor(
  stored: string | null | undefined,
  sandboxProvider: string,
): "docker" | "this-mac" | null {
  if (sandboxProvider === "desktop") return "this-mac";
  if (sandboxProvider !== "docker") return null;
  if (stored === "this-mac" || stored === "docker") return stored;
  return null;
}

type DeploymentModelSettings = {
  defaultModelProvider: string | null;
  defaultModelId: string | null;
  computerHost: string | null;
} | null;

/**
 * The deployment-settings fields model routing reads, cached briefly per
 * database client. They change only when the operator edits them, so each
 * shard may serve the previous default model/computer host for up to the
 * TTL after an edit; nothing here authorizes a user or moves money. The
 * credential cipher column is deliberately never selected or cached.
 */
const DEPLOYMENT_SETTINGS_TTL_MS = 5_000;
const deploymentSettingsByClient = new WeakMap<
  object,
  { expiresAt: number; settings: Promise<DeploymentModelSettings> }
>();

function deploymentModelSettings(deps: RouterDeps): Promise<DeploymentModelSettings> {
  const cached = deploymentSettingsByClient.get(deps.prisma);
  if (cached && cached.expiresAt > Date.now()) return cached.settings;
  const settings = deps.prisma.deploymentSettings
    .findUnique({
      where: { id: "default" },
      select: { defaultModelProvider: true, defaultModelId: true, computerHost: true },
    })
    .catch((error: unknown) => {
      // A failed read must not be served from cache until the TTL ends.
      if (deploymentSettingsByClient.get(deps.prisma)?.settings === settings)
        deploymentSettingsByClient.delete(deps.prisma);
      throw error;
    });
  deploymentSettingsByClient.set(deps.prisma, {
    expiresAt: Date.now() + DEPLOYMENT_SETTINGS_TTL_MS,
    settings,
  });
  return settings;
}

/** The main model chat runs: the member's while it can run, else the deployment's. */
export async function modelSetup(deps: RouterDeps, actor: Actor) {
  // Funding is independent of the member's model; start it now instead of
  // after the member chain, and read only the funding fields, not the full
  // billing status report.
  const fundingPromise = deps.billing ? deps.billing.funding(actor) : Promise.resolve(null);
  const [member, settings] = await Promise.all([
    resolveMemberMainModel({ prisma: deps.prisma, secretStore: deps.secrets }, actor),
    deploymentModelSettings(deps),
  ]);
  const [hosted, funding] = await Promise.all([
    member && !member.credential && deps.billing?.modelCreditsEnabled
      ? hasHostedModelCredits(deps.prisma, actor, member.provider)
      : Promise.resolve(false),
    fundingPromise,
  ]);
  const main = member && (member.credential || hosted) ? member : null;
  const hasDeployment =
    Boolean(deps.env.deploymentModelConfigured) &&
    (!funding?.creditPurchasesEnabled || funding.funding === "credits");
  return {
    main,
    model:
      main ??
      deploymentModelRole("main", {
        settings,
        deployment: { provider: deps.env.defaultProvider, model: deps.env.defaultModel },
      }).primary,
    settings,
    funding,
    hasDeployment,
    needsModel: deps.env.agentRuntime !== "scripted" && !main && !hasDeployment,
  };
}

export const THREAD_MESSAGE_PAGE_SIZE = 100;

/** Silence longer than this on a thread stream is indistinguishable from a dead socket. */
export const HEARTBEAT_MS = 20_000;

/** A thread stream re-checks its session at least this often while it delivers. */
export const SESSION_RECHECK_MS = 10_000;

export function isUniqueViolation(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "P2002");
}

export function isRecordNotFound(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "P2025");
}
