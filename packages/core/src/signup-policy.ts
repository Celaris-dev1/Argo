export function parseAllowlist(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
}

export function emailAllowed(email: string, allowlist: string[]): boolean {
  if (allowlist.length === 0) return true;
  const normalized = email.trim().toLowerCase();
  const domain = normalized.split("@")[1];
  return allowlist.some((entry) => {
    if (entry.startsWith("@")) return domain === entry.slice(1);
    return normalized === entry;
  });
}

/** Domains refused at signup after automated account farming. Subdomains are refused too. */
const BLOCKED_SIGNUP_DOMAINS = ["kiwtech.my.id"];

export function isBlockedSignupEmail(email: string): boolean {
  const normalized = email.trim().toLowerCase();
  const domain = normalized.slice(normalized.lastIndexOf("@") + 1);
  return BLOCKED_SIGNUP_DOMAINS.some(
    (blocked) => domain === blocked || domain.endsWith(`.${blocked}`),
  );
}

/** Internal messaging users have no mailbox and cannot authenticate by email. */
export function isMessagingEmail(email: string): boolean {
  return email.trim().toLowerCase().endsWith("@messaging.invalid");
}

/** A successful signup with an explicit null token awaits mailbox proof. */
export function signupRequiresEmailVerification(response: unknown): boolean {
  return Boolean(
    response && typeof response === "object" && "token" in response && response.token === null,
  );
}

export function signupsOpen(enabled: string | undefined): boolean {
  if (enabled === undefined) return true;
  return enabled !== "false" && enabled !== "0";
}

export interface SignupPolicy {
  enabled: boolean;
  allowlist: string[];
  /** Accounts created from this time on must verify their email. Older ones keep signing in. */
  verifyEmailFrom?: Date;
}

export function signupPolicyFromEnv(input: {
  signupsEnabled: string | undefined;
  signupAllowlist: string | undefined;
  signupVerifyEmailFrom?: string | undefined;
}): SignupPolicy {
  const verifyEmailFrom = input.signupVerifyEmailFrom?.trim();
  if (verifyEmailFrom && Number.isNaN(Date.parse(verifyEmailFrom)))
    throw new Error("SIGNUP_VERIFY_EMAIL_FROM must be a date, such as 2026-01-31T00:00:00Z");
  return {
    enabled: signupsOpen(input.signupsEnabled),
    allowlist: parseAllowlist(input.signupAllowlist),
    ...(verifyEmailFrom ? { verifyEmailFrom: new Date(verifyEmailFrom) } : {}),
  };
}

/** Whether an unverified account created at this time may not sign in yet. */
export function mustVerifyEmail(policy: SignupPolicy, createdAt: Date | string): boolean {
  if (policy.allowlist.length > 0) return true;
  return policy.verifyEmailFrom !== undefined && new Date(createdAt) >= policy.verifyEmailFrom;
}
