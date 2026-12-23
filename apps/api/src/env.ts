import type { TelegramBotCredentials } from "@argo/adapters";
import {
  boatApiKeyFromEnv,
  boatApiUrlFromEnv,
  mcpStdioOptionsFromEnv,
  resolveCloudAgentProvider,
  resolveDeploymentModel,
  resolveSandboxProvider,
  secretStoreOptionsFromEnv,
  telegramBotsFromEnv,
} from "@argo/adapters";
import type { OidcConfig } from "@argo/auth";
import type { MinimumClientBuilds, NavLink } from "@argo/contracts";
import { parseMinimumClientBuilds, parseNavLinks } from "@argo/contracts";
import { parseCrispWebsiteId } from "@argo/contracts/content-security-policy";
import {
  attachmentCountFromEnv,
  phoneCallSettings,
  resolveAuthSecret,
  resolveContentEncryption,
  resolveEncryptionKey,
  resolveScreenProxySecret,
  resolveSupervisorToken,
  uploadSizeFromEnv,
} from "@argo/core";
import { monitoringPseudonymSecret } from "@argo/logging";

export { resolveCloudAgentProvider, resolveSandboxProvider } from "@argo/adapters";

export interface AppEnv {
  passwordAuth?: boolean;
  /** Opt-in Have I Been Pwned check for new passwords. Default off: it calls an outside service. */
  breachedPasswordCheck?: boolean;
  oidc?: OidcConfig;
  nodeEnv: string;
  desktopStackToken?: string;
  databaseUrl: string;
  realtimeDatabaseUrl: string;
  authSecret: string;
  authUrl: string;
  webOrigin: string;
  /** Domain whose mail reaches bots' inboxes, and the token its mail relay sends; both or neither. */
  inbox?: { domain: string; token: string };
  /** `<TEAM_ID>.<bundle id>` of iOS apps that may use this domain's passkeys. */
  passkeyAppleAppIds: string[];
  /** SHA-256 signing certificate fingerprints of Android apps that may use this domain's passkeys. */
  passkeyAndroidCertFingerprints: string[];
  privacyPolicyUrl?: string;
  /** Operator Terms of Use every account must accept before AI requests; absent turns the gate off. */
  termsOfUse?: { url: string; version: string };
  apiUrl: string;
  apiHost: string;
  /** Proxies whose forwarded client address is believed; empty means local networks. */
  trustedProxies: string[];
  clientIpHeader: string;
  signupsEnabled: string | undefined;
  signupAllowlist: string | undefined;
  signupVerifyEmailFrom?: string;
  encryptionKey: string;
  contentEncryption: boolean;
  dataDir: string;
  /** Opt-in Pi JSONL session recording under DATA_DIR/pi-sessions. Default off. */
  piSessionRecording: boolean;
  ticketBoardEnabled: boolean;
  /** USER_DEVICES_ENABLED=false stops users connecting their own computers. Default on. */
  userDevicesEnabled: boolean;
  /** Operator menu links that frame a same-origin page (ARGO_NAV_LINKS). */
  navLinks?: NavLink[];
  /** Verified accounts that review plugin submissions and add stdio MCP servers
   * (ARGO_ADMIN_EMAILS), lowercased. */
  adminEmails: string[];
  phoneCallsEnabled: boolean;
  phoneCallRingSeconds: number;
  phoneCallCooldownMinutes: number;
  maxUploadSizeBytes: number;
  maxAttachmentsPerMessage: number;
  /** Bot replies longer than this are read aloud as a summary; unset reads every reply in full. */
  voiceSummaryMinChars: number | undefined;
  /** A voice the instance pays for, used by accounts that have not added their own key. */
  hostedVoice: HostedVoice | undefined;
  sandboxSupervisorUrl: string;
  sandboxSupervisorToken: string | undefined;
  screenProxySecret: string;
  sandboxProvider: string;
  cloudAgentProvider: string;
  cloudAgentSpaceId: string | undefined;
  cursorApiKey: string | undefined;
  /** Raw PAYMENT_WALLET_* values; createPaymentWalletProvider resolves them. */
  paymentWalletProvider: string | undefined;
  paymentWalletClientId: string | undefined;
  agentRuntime: string;
  deploymentModelKey: string | undefined;
  /** The deployment default model can run; see resolveDeploymentModel. */
  deploymentModelConfigured: boolean;
  /** The deployment default model runs on the host's credentials rather than a key. */
  deploymentModelHostCredentials: boolean;
  e2bApiKey: string | undefined;
  novitaApiKey: string | undefined;
  sandboxTemplate: string | undefined;
  daytonaApiKey: string | undefined;
  daytonaApiUrl: string | undefined;
  daytonaTarget: string | undefined;
  boatApiKey: string | undefined;
  boatApiUrl: string | undefined;
  composioApiKey: string | undefined;
  /** Optional integrations.sh-compatible catalog base URL. */
  integrationsCatalogUrl: string | undefined;
  pipedreamClientId: string | undefined;
  pipedreamClientSecret: string | undefined;
  pipedreamProjectId: string | undefined;
  pipedreamEnvironment: "development" | "production";
  sendblueApiKeyId: string | undefined;
  sendblueApiSecret: string | undefined;
  sendblueSigningSecret: string | undefined;
  sendbluePhoneNumber: string | undefined;
  expoAccessToken: string | undefined;
  smtpUrl: string | undefined;
  emailProvider?: string;
  welcomeEmailEnabled?: boolean;
  emailApiKey?: string;
  emailFrom: string | undefined;
  emailReplyTo?: string;
  /** Billing turns on only when all three are set; self-hosted installs leave them unset. */
  stripeSecretKey: string | undefined;
  stripeWebhookSecret: string | undefined;
  stripePriceId: string | undefined;
  emailEmulator: boolean;
  slackClientId?: string;
  slackClientSecret?: string;
  slackBotToken: string | undefined;
  slackSigningSecret: string | undefined;
  whatsappAccessToken: string | undefined;
  whatsappPhoneNumberId: string | undefined;
  whatsappAppSecret: string | undefined;
  whatsappVerifyToken: string | undefined;
  telegramBotToken: string | undefined;
  telegramWebhookSecret: string | undefined;
  /** Extra named Telegram bots (TELEGRAM_BOT_TOKEN_<NAME>), e.g. one per space. */
  telegramBots?: TelegramBotCredentials[];
  larkAppId: string | undefined;
  larkAppSecret: string | undefined;
  larkVerificationToken: string | undefined;
  larkEncryptKey: string | undefined;
  larkDomain: string | undefined;
  /** Unknown chat senders auto-provision their own accounts when true. */
  messagingOpenSignup: boolean;
  /** Bot that owns team/external chat rooms on the messaging surface. */
  teamChatBotId: string | undefined;
  /** Optional model override for ambient engagement judging. */
  teamChatJudgeProvider: string | undefined;
  teamChatJudgeModel: string | undefined;
  defaultProvider: string;
  defaultModel: string;
  wakeupDriver: string;
  mcpStdioEnabled: boolean;
  mcpStdioAllowedCommands: string[];
  mcpStdio: ReturnType<typeof mcpStdioOptionsFromEnv>;
  /** Deployment-owner escape for remote MCP on RFC1918 / Docker-network hosts. */
  mcpAllowPrivateEndpoint: boolean;
  port: number;
  gitSha: string | undefined;
  /** Oldest client build per kind the API still serves (ARGO_MIN_CLIENT_BUILD). */
  minimumClientBuilds?: MinimumClientBuilds;
  /** Browser error reporting, served to the web app at runtime. The DSN is public by design. */
  browserMonitoring:
    | { dsn: string; environment?: string; release?: string; pseudonymSecret?: string }
    | undefined;
  /** Crisp chat on the paywall, for the hosted service; self-hosted installs leave it unset. */
  crispWebsiteId?: string | null;
}

export function loadEnv(source: NodeJS.ProcessEnv = process.env): AppEnv {
  secretStoreOptionsFromEnv(source);
  const issuer = optional(source.OIDC_ISSUER);
  const clientId = optional(source.OIDC_CLIENT_ID);
  const clientSecret = optional(source.OIDC_CLIENT_SECRET);
  const credentials = [issuer, clientId, clientSecret];
  if (credentials.some(Boolean) && !credentials.every(Boolean)) {
    throw new Error(
      "OIDC_ISSUER, OIDC_CLIENT_ID and OIDC_CLIENT_SECRET must be configured together",
    );
  }
  if (issuer) {
    try {
      const url = new URL(issuer);
      if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash)
        throw new Error();
    } catch {
      throw new Error("OIDC_ISSUER must be an HTTPS issuer URL");
    }
  }
  for (const key of [
    "AUTH_PASSWORD_ENABLED",
    "AUTH_BREACHED_PASSWORD_CHECK_ENABLED",
    "OIDC_ALLOW_SIGNUP_BYPASS",
  ]) {
    const value = source[key];
    if (value && !["true", "false"].includes(value))
      throw new Error(`${key} must be true or false`);
  }
  const passwordAuth = source.AUTH_PASSWORD_ENABLED !== "false";
  if (!passwordAuth && !issuer)
    throw new Error("AUTH_PASSWORD_ENABLED=false requires OIDC configuration");
  const oidc =
    issuer && clientId && clientSecret
      ? {
          issuer,
          clientId,
          clientSecret,
          name: optional(source.OIDC_NAME) ?? "SSO",
          scopes: (optional(source.OIDC_SCOPES) ?? "openid email profile")
            .split(/[\s,]+/)
            .filter(Boolean),
          allowSignupBypass: source.OIDC_ALLOW_SIGNUP_BYPASS === "true",
        }
      : undefined;
  const authSecret = resolveAuthSecret(source);
  const sandboxProvider = resolveSandboxProvider(source);
  const cloudAgentProvider = resolveCloudAgentProvider(source);
  const deploymentModel = resolveDeploymentModel(source);
  return {
    passwordAuth,
    breachedPasswordCheck: source.AUTH_BREACHED_PASSWORD_CHECK_ENABLED === "true",
    oidc,
    nodeEnv: source.NODE_ENV ?? "",
    databaseUrl: required(source, "DATABASE_URL"),
    realtimeDatabaseUrl: source.REALTIME_DATABASE_URL ?? required(source, "DATABASE_URL"),
    desktopStackToken: optional(source.ARGO_DESKTOP_STACK_TOKEN),
    authSecret,
    authUrl: source.BETTER_AUTH_URL ?? source.WEB_ORIGIN ?? "http://127.0.0.1:5173",
    webOrigin: source.WEB_ORIGIN ?? "http://127.0.0.1:5173",
    inbox:
      source.INBOX_DOMAIN && source.INBOX_RELAY_TOKEN
        ? { domain: source.INBOX_DOMAIN, token: source.INBOX_RELAY_TOKEN }
        : undefined,
    passkeyAppleAppIds: list(source.PASSKEY_APPLE_APP_IDS),
    passkeyAndroidCertFingerprints: androidCertFingerprints(source.PASSKEY_ANDROID_CERT_SHA256),
    privacyPolicyUrl: optional(source.PRIVACY_POLICY_URL),
    termsOfUse: termsOfUse(source.TERMS_OF_USE_URL, source.TERMS_OF_USE_VERSION),
    apiUrl: source.API_URL ?? "http://127.0.0.1:3100",
    apiHost: source.API_HOST ?? "127.0.0.1",
    trustedProxies: (source.TRUSTED_PROXIES ?? "")
      .split(/[\s,]+/)
      .map((value) => value.trim())
      .filter(Boolean),
    clientIpHeader: optional(source.CLIENT_IP_HEADER)?.toLowerCase() ?? "x-forwarded-for",
    signupsEnabled: source.SIGNUPS_ENABLED,
    signupAllowlist: source.SIGNUP_ALLOWLIST,
    signupVerifyEmailFrom: optional(source.SIGNUP_VERIFY_EMAIL_FROM),
    encryptionKey: resolveEncryptionKey(source),
    contentEncryption: resolveContentEncryption(source),
    dataDir: source.DATA_DIR ?? "./data",
    piSessionRecording: source.PI_SESSION_RECORDING === "true",
    ticketBoardEnabled: source.TICKET_BOARD_ENABLED === "true",
    userDevicesEnabled: source.USER_DEVICES_ENABLED !== "false",
    navLinks: parseNavLinks(source.ARGO_NAV_LINKS),
    adminEmails: list(source.ARGO_ADMIN_EMAILS).map((email) => email.toLowerCase()),
    ...phoneCallSettings(source),
    maxUploadSizeBytes: uploadSizeFromEnv(source),
    maxAttachmentsPerMessage: attachmentCountFromEnv(source),
    voiceSummaryMinChars: voiceSummaryMinCharsFromEnv(source.VOICE_SUMMARY_MIN_CHARS),
    hostedVoice: hostedVoiceFromEnv(source),
    sandboxSupervisorUrl: source.SANDBOX_SUPERVISOR_URL ?? "http://127.0.0.1:7091",
    sandboxSupervisorToken:
      sandboxProvider === "docker" ? resolveSupervisorToken(source) : undefined,
    screenProxySecret: resolveScreenProxySecret(source),
    sandboxProvider,
    cloudAgentProvider,
    cloudAgentSpaceId: optional(source.CLOUD_AGENT_SPACE_ID),
    cursorApiKey: optional(source.CURSOR_API_KEY),
    paymentWalletProvider: optional(source.PAYMENT_WALLET_PROVIDER),
    paymentWalletClientId: optional(source.PAYMENT_WALLET_CLIENT_ID),
    agentRuntime: source.AGENT_RUNTIME ?? "pi",
    // Provider, model and key resolve together: see resolveDeploymentModel.
    deploymentModelKey: deploymentModel.key,
    deploymentModelConfigured: deploymentModel.configured,
    deploymentModelHostCredentials: deploymentModel.hostCredentials,
    e2bApiKey: source.E2B_API_KEY,
    novitaApiKey: source.NOVITA_API_KEY,
    sandboxTemplate: source.SANDBOX_TEMPLATE,
    daytonaApiKey: source.DAYTONA_API_KEY,
    daytonaApiUrl: source.DAYTONA_API_URL,
    daytonaTarget: source.DAYTONA_TARGET,
    boatApiKey: boatApiKeyFromEnv(source),
    boatApiUrl: boatApiUrlFromEnv(source),
    composioApiKey: source.COMPOSIO_API_KEY,
    integrationsCatalogUrl: optional(source.INTEGRATIONS_CATALOG_URL),
    pipedreamClientId: optional(source.PIPEDREAM_CLIENT_ID),
    pipedreamClientSecret: optional(source.PIPEDREAM_CLIENT_SECRET),
    pipedreamProjectId: optional(source.PIPEDREAM_PROJECT_ID),
    pipedreamEnvironment:
      source.PIPEDREAM_ENVIRONMENT === "production" ? "production" : "development",
    sendblueApiKeyId: optional(source.SENDBLUE_API_KEY_ID),
    sendblueApiSecret: optional(source.SENDBLUE_API_SECRET),
    sendblueSigningSecret: optional(source.SENDBLUE_SIGNING_SECRET),
    sendbluePhoneNumber: optional(source.SENDBLUE_PHONE_NUMBER),
    expoAccessToken: optional(source.EXPO_ACCESS_TOKEN),
    smtpUrl: optional(source.SMTP_URL),
    emailProvider: optional(source.EMAIL_PROVIDER),
    emailApiKey: optional(source.EMAIL_API_KEY),
    emailFrom: optional(source.EMAIL_FROM),
    emailReplyTo: optional(source.EMAIL_REPLY_TO),
    welcomeEmailEnabled: source.WELCOME_EMAIL_ENABLED === "true",
    stripeSecretKey: optional(source.STRIPE_SECRET_KEY),
    stripeWebhookSecret: optional(source.STRIPE_WEBHOOK_SECRET),
    stripePriceId: optional(source.STRIPE_PRICE_ID),
    emailEmulator: source.EMAIL_EMULATOR === "true" && source.NODE_ENV !== "production",
    slackClientId: optional(source.SLACK_CLIENT_ID),
    slackClientSecret: optional(source.SLACK_CLIENT_SECRET),
    slackBotToken: optional(source.SLACK_BOT_TOKEN),
    slackSigningSecret: optional(source.SLACK_SIGNING_SECRET),
    whatsappAccessToken: optional(source.WHATSAPP_ACCESS_TOKEN),
    whatsappPhoneNumberId: optional(source.WHATSAPP_PHONE_NUMBER_ID),
    whatsappAppSecret: optional(source.WHATSAPP_APP_SECRET),
    whatsappVerifyToken: optional(source.WHATSAPP_VERIFY_TOKEN),
    telegramBotToken: optional(source.TELEGRAM_BOT_TOKEN),
    telegramWebhookSecret: optional(source.TELEGRAM_WEBHOOK_SECRET_TOKEN),
    telegramBots: telegramBotsFromEnv(source),
    larkAppId: optional(source.LARK_APP_ID),
    larkAppSecret: optional(source.LARK_APP_SECRET),
    larkVerificationToken: optional(source.LARK_VERIFICATION_TOKEN),
    larkEncryptKey: optional(source.LARK_ENCRYPT_KEY),
    larkDomain: optional(source.LARK_DOMAIN),
    messagingOpenSignup: source.MESSAGING_OPEN_SIGNUP === "true",
    teamChatBotId: optional(source.TEAM_CHAT_BOT_ID) ?? optional(source.SLACK_ARGO_BOT_ID),
    teamChatJudgeProvider: optional(source.TEAM_CHAT_JUDGE_PROVIDER),
    teamChatJudgeModel: optional(source.TEAM_CHAT_JUDGE_MODEL),
    defaultProvider: deploymentModel.provider,
    defaultModel: deploymentModel.model,
    wakeupDriver: source.WAKEUP_DRIVER ?? "graphile",
    mcpStdioEnabled: source.MCP_STDIO_ENABLED === "true",
    mcpStdioAllowedCommands: (source.MCP_STDIO_ALLOWED_COMMANDS ?? "")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean),
    mcpStdio: mcpStdioOptionsFromEnv(source),
    mcpAllowPrivateEndpoint: source.MCP_ALLOW_PRIVATE_ENDPOINT === "true",
    port: Number(source.API_PORT ?? 3100),
    gitSha: optional(source.GIT_SHA) ?? optional(source.ARGO_GIT_SHA),
    minimumClientBuilds: parseMinimumClientBuilds(source.ARGO_MIN_CLIENT_BUILD),
    browserMonitoring: browserMonitoringFromEnv(source),
    crispWebsiteId: parseCrispWebsiteId(source.CRISP_WEBSITE_ID),
  };
}

function required(source: NodeJS.ProcessEnv, key: string): string {
  const value = source[key];
  if (!value) throw new Error(`Missing ${key}`);
  return value;
}

function browserMonitoringFromEnv(source: NodeJS.ProcessEnv): AppEnv["browserMonitoring"] {
  const dsn = optional(source.SENTRY_BROWSER_DSN);
  if (!dsn) return undefined;
  const sha = optional(source.GIT_SHA);
  return {
    dsn,
    environment: optional(source.SENTRY_ENVIRONMENT),
    release: optional(source.SENTRY_RELEASE) ?? (sha === "unknown" ? undefined : sha),
    pseudonymSecret: monitoringPseudonymSecret(source),
  };
}

export interface HostedVoice {
  provider: string;
  apiKey: string;
  voiceId: string;
  /** Characters each account may speak a day on the hosted voice. */
  dailyChars: number;
}

function hostedVoiceFromEnv(source: Record<string, string | undefined>): HostedVoice | undefined {
  const provider = source.VOICE_HOSTED_PROVIDER?.trim();
  const apiKey = source.VOICE_HOSTED_API_KEY?.trim();
  const voiceId = source.VOICE_HOSTED_VOICE_ID?.trim();
  if (!provider || !apiKey || !voiceId) return undefined;
  const raw = source.VOICE_HOSTED_DAILY_CHARS?.trim() || "20000";
  const dailyChars = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(dailyChars) || dailyChars === 0) {
    throw new Error("VOICE_HOSTED_DAILY_CHARS must be a positive whole number of characters");
  }
  return { provider, apiKey, voiceId, dailyChars };
}

function voiceSummaryMinCharsFromEnv(value: string | undefined): number | undefined {
  const raw = value?.trim();
  if (!raw) return undefined;
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) === 0) {
    throw new Error("VOICE_SUMMARY_MIN_CHARS must be a positive whole number of characters");
  }
  return Number(raw);
}

function optional(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed || undefined;
}

function list(value: string | undefined): string[] {
  return (value ?? "").split(/[\s,]+/).filter(Boolean);
}

/** SHA-256 signing certificate fingerprints, normalized to the `AA:BB:…` form Digital Asset Links uses. */
function androidCertFingerprints(value: string | undefined): string[] {
  return list(value).map((fingerprint) => {
    const hex = fingerprint.replace(/:/g, "");
    if (!/^[0-9a-f]{64}$/i.test(hex)) {
      throw new Error("PASSKEY_ANDROID_CERT_SHA256 must list SHA-256 fingerprints");
    }
    return hex.toUpperCase().match(/../g)!.join(":");
  });
}

function termsOfUse(
  url: string | undefined,
  version: string | undefined,
): { url: string; version: string } | undefined {
  const value = url?.trim();
  if (!value) return undefined;
  const parsed = new URL(value);
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:")
    throw new Error("TERMS_OF_USE_URL must be an http(s) URL");
  // Bumping the version asks every account to accept again.
  return { url: parsed.toString(), version: version?.trim() || "1" };
}
