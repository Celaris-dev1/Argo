import { describe, expect, it } from "vitest";
import { peerForwardedHeaders } from "./peer-auth.js";

const env = { SCREEN_PROXY_SECRET: "shared-secret" };

describe("peer forwarded headers", () => {
  it("passes ordinary requests through unchanged", () => {
    const headers = new Headers({ authorization: "Bearer user" });
    expect(peerForwardedHeaders(headers, env)).toBe(headers);
  });

  it("rejects forwarded requests without a valid peer secret", () => {
    const forged = new Headers({
      "x-argo-shard-forwarded": "i",
      "x-argo-peer-authorization": "Bearer stolen",
    });
    expect(peerForwardedHeaders(forged, env)).toBeNull();
    forged.set("x-argo-peer-secret", "wrong");
    expect(peerForwardedHeaders(forged, env)).toBeNull();
    expect(peerForwardedHeaders(forged, {})).toBeNull();
  });

  it("restores caller authorization only with the peer secret", async () => {
    const { shardPeerSecret } = await import("@argo/adapters");
    const headers = new Headers({
      "x-argo-shard-forwarded": "i",
      "x-argo-peer-secret": shardPeerSecret(env)!,
      "x-argo-peer-authorization": "Bearer user",
      authorization: "Bearer edge-token",
      cookie: "a=b",
    });
    const restored = peerForwardedHeaders(headers, env);
    expect(restored?.get("authorization")).toBe("Bearer user");
    expect(restored?.has("x-argo-peer-secret")).toBe(false);
    expect(restored?.has("x-argo-peer-authorization")).toBe(false);
    expect(restored?.get("cookie")).toBe("a=b");
  });
});
