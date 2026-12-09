import { describe, expect, it, vi } from "vitest";
import { delegateForeignComputerOp, SHARD_FORWARDED_HEADER } from "./routes/computer.js";

const env = {
  ARGO_SHARD: "k",
  ARGO_SHARDS: "i,k,n,p",
  ARGO_SHARD_PEER_URLS: "n=https://peer.example",
};
const headers = () =>
  new Headers({ authorization: "Bearer session", cookie: "a=b", "x-argo-space-id": "space-1" });

describe("foreign-shard computer delegation", () => {
  it("is a no-op without a shard or on the owning shard", async () => {
    await expect(
      delegateForeignComputerOp("boot", { botId: "b" }, "n", { headers: headers() }, { env: {} }),
    ).resolves.toBeUndefined();
    await expect(
      delegateForeignComputerOp("boot", { botId: "b" }, "k", { headers: headers() }, { env }),
    ).resolves.toBeUndefined();
  });

  it("proxies to the peer with only auth/space headers forwarded", async () => {
    const fetchFn = vi.fn(async () =>
      Response.json({ json: { state: "running" } }),
    ) as unknown as typeof fetch;
    await expect(
      delegateForeignComputerOp(
        "boot",
        { botId: "b" },
        "n",
        { headers: headers() },
        { env, fetchFn },
      ),
    ).resolves.toEqual({ state: "running" });
    const [url, init] = vi.mocked(fetchFn).mock.calls[0]!;
    expect(url).toBe("https://peer.example/rpc/computer/boot");
    expect(init?.body).toBe(JSON.stringify({ json: { botId: "b" } }));
    const sent = new Headers(init?.headers);
    expect(sent.get("authorization")).toBe("Bearer session");
    expect(sent.get(SHARD_FORWARDED_HEADER)).toBe("k");
  });

  it("fails safe with a conflict when no peer is configured or already forwarded", async () => {
    await expect(
      delegateForeignComputerOp("stop", { botId: "b" }, "p", { headers: headers() }, { env }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    const forwarded = headers();
    forwarded.set(SHARD_FORWARDED_HEADER, "i");
    await expect(
      delegateForeignComputerOp("stop", { botId: "b" }, "n", { headers: forwarded }, { env }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      delegateForeignComputerOp("stop", { botId: "b" }, "n", {}, { env }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("maps peer errors instead of acting locally", async () => {
    const fetchFn = vi.fn(async () =>
      Response.json({ json: { code: "CONFLICT", message: "Computer is busy" } }, { status: 409 }),
    ) as unknown as typeof fetch;
    await expect(
      delegateForeignComputerOp(
        "boot",
        { botId: "b" },
        "n",
        { headers: headers() },
        { env, fetchFn },
      ),
    ).rejects.toMatchObject({ code: "CONFLICT", message: "Computer is busy" });
  });
});

describe("peer edge token delegation", () => {
  it("relocates caller authorization and adds the peer secret", async () => {
    const peerEnv = {
      ARGO_SHARD: "i",
      ARGO_SHARDS: "i,k,n,p",
      ARGO_SHARD_PEER_URLS: "k=https://peer.example",
      ARGO_SHARD_PEER_TOKENS: "k=edge-token",
      ARGO_SHARD_PEER_SECRET: "peer-secret",
    };
    const fetchFn = vi.fn(async () =>
      Response.json({ json: { ok: true } }),
    ) as unknown as typeof fetch;
    await delegateForeignComputerOp(
      "files",
      { botId: "b" },
      "k",
      { headers: headers() },
      { env: peerEnv, fetchFn },
    );
    const sent = new Headers(vi.mocked(fetchFn).mock.calls[0]![1]?.headers);
    expect(sent.get("authorization")).toBe("Bearer edge-token");
    expect(sent.get("x-argo-peer-authorization")).toBe(headers().get("authorization"));
    expect(sent.get("x-argo-peer-secret")).toBe("peer-secret");
    expect(sent.get("cookie")).toBe("a=b");
  });
});
