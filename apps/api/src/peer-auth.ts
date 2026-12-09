import { timingSafeEqual } from "node:crypto";
import {
  SHARD_FORWARDED_HEADER,
  SHARD_PEER_AUTHORIZATION_HEADER,
  SHARD_PEER_SECRET_HEADER,
  shardPeerSecret,
} from "@argo/adapters";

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
