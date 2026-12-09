import { timingSafeEqual } from "node:crypto";
import {
  SHARD_FORWARDED_HEADER,
  SHARD_PEER_AUTHORIZATION_HEADER,
  SHARD_PEER_SECRET_HEADER,
} from "@argo/adapters";

/**
 * Bearer token for a peer API published behind a private edge (e.g. an
 * Instabox private port), from ARGO_SHARD_PEER_TOKENS="k=...,n=...". The
 * edge consumes Authorization, so delegation moves the caller's own
 * Authorization to a peer header the receiving API restores after checking
 * the peer secret below.
 */
export function shardPeerToken(
  owner: string | null | undefined,
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  if (!owner) return undefined;
  for (const entry of (env.ARGO_SHARD_PEER_TOKENS ?? "").split(",")) {
    const eq = entry.indexOf("=");
    if (eq <= 0 || entry.slice(0, eq).trim() !== owner) continue;
    return entry.slice(eq + 1).trim() || undefined;
  }
  return undefined;
}

/**
 * Shared secret authenticating a delegated computer operation between shard
 * APIs, from ARGO_SHARD_PEER_SECRET (the same value on every stack).
 * Undefined when unconfigured: delegation then carries no peer secret and
 * receivers must not trust forwarded headers.
 */
export function shardPeerSecret(
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  return env.ARGO_SHARD_PEER_SECRET?.trim() || undefined;
}

/**
 * Headers to authenticate a request with. A computer operation delegated
 * from another shard's API carries the forwarded marker plus the shared
 * peer secret; only then is the caller's relocated Authorization restored
 * (the peer edge token occupied the header in transit). A forwarded
 * request without a valid secret is rejected outright (null), so the
 * marker can never be used to smuggle an Authorization past the edge.
 * Ordinary requests pass through unchanged.
 */
export function peerForwardedHeaders(
  headers: Headers,
  env: Record<string, string | undefined> = process.env,
): Headers | null {
  if (!headers.has(SHARD_FORWARDED_HEADER)) return headers;
  const secret = shardPeerSecret(env);
  const supplied = Buffer.from(headers.get(SHARD_PEER_SECRET_HEADER) ?? "");
  const expected = Buffer.from(secret ?? "");
  if (!secret || supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
    return null;
  }
  const restored = new Headers(headers);
  restored.delete(SHARD_PEER_SECRET_HEADER);
  const callerAuthorization = restored.get(SHARD_PEER_AUTHORIZATION_HEADER);
  if (callerAuthorization) {
    restored.set("authorization", callerAuthorization);
    restored.delete(SHARD_PEER_AUTHORIZATION_HEADER);
  }
  return restored;
}
