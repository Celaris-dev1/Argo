import { describe, expect, it } from "vitest";
import {
  emailAllowed,
  isBlockedSignupEmail,
  mustVerifyEmail,
  parseAllowlist,
  signupPolicyFromEnv,
  signupRequiresEmailVerification,
  signupsOpen,
} from "./signup-policy.js";

describe("signup policy", () => {
  it("identifies pending signup consistently across clients without accepting malformed responses", () => {
    expect(signupRequiresEmailVerification({ token: null })).toBe(true);
    for (const response of [
      undefined,
      null,
      {},
      { token: "session-token" },
      { token: "" },
      { token: false },
    ]) {
      expect(signupRequiresEmailVerification(response)).toBe(false);
    }
  });
  it("blocks farmed signup domains and their subdomains only", () => {
    expect(isBlockedSignupEmail("a@kiwtech.my.id")).toBe(true);
    expect(isBlockedSignupEmail(" A@Sub.Kiwtech.My.Id ")).toBe(true);
    expect(isBlockedSignupEmail("a@notkiwtech.my.id")).toBe(false);
    expect(isBlockedSignupEmail("a@kiwtech.my.id.example.com")).toBe(false);
    expect(isBlockedSignupEmail("a@example.com")).toBe(false);
  });

  it("allows any email when the list is empty", () => {
    expect(emailAllowed("a@x.com", [])).toBe(true);
  });

  it("matches exact addresses and domains case-insensitively", () => {
    const list = parseAllowlist("You@Example.com,@company.com");
    expect(emailAllowed("you@example.com", list)).toBe(true);
    expect(emailAllowed("dev@company.com", list)).toBe(true);
    expect(emailAllowed("other@x.com", list)).toBe(false);
  });

  it("uses only environment policy, including explicit empty allowlists", () => {
    expect(signupPolicyFromEnv({ signupsEnabled: "false", signupAllowlist: "" })).toEqual({
      enabled: false,
      allowlist: [],
    });
  });

  it("honors SIGNUPS_ENABLED", () => {
    expect(signupsOpen(undefined)).toBe(true);
    expect(signupsOpen("false")).toBe(false);
  });

  it("builds a normalized policy from environment defaults", () => {
    expect(
      signupPolicyFromEnv({
        signupsEnabled: "false",
        signupAllowlist: " You@Example.com, @company.test ",
      }),
    ).toEqual({ enabled: false, allowlist: ["you@example.com", "@company.test"] });
  });

  it("asks only accounts created from the configured time on to verify", () => {
    const env = { signupsEnabled: "true", signupAllowlist: "" };
    const policy = signupPolicyFromEnv({ ...env, signupVerifyEmailFrom: "2026-01-31T00:00:00Z" });
    expect(mustVerifyEmail(policy, "2026-01-30T23:59:59Z")).toBe(false);
    expect(mustVerifyEmail(policy, "2026-01-31T00:00:00Z")).toBe(true);
    expect(mustVerifyEmail(signupPolicyFromEnv(env), new Date())).toBe(false);
    expect(() => signupPolicyFromEnv({ ...env, signupVerifyEmailFrom: "soon" })).toThrow(
      "SIGNUP_VERIFY_EMAIL_FROM",
    );
  });
});
