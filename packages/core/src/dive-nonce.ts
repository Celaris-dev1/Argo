import { newClientId } from "./client-id.js";

/**
 * clientNonce prefix for messages sent from the Dive screen, where the person watches the bot
 * work its computer live. Like a call's nonce, it is the only thing that marks the turn.
 */
const DIVE_CLIENT_NONCE_PREFIX = "dive:";

export function diveClientNonce(): string {
  return `${DIVE_CLIENT_NONCE_PREFIX}${newClientId()}`;
}

export function isDiveClientNonce(clientNonce: string | null | undefined): boolean {
  return Boolean(clientNonce?.startsWith(DIVE_CLIENT_NONCE_PREFIX));
}
