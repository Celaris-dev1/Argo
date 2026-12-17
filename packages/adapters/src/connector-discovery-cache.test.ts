import type { AdapterContext, ConnectorTool } from "@argo/adapter-kit";
import { describe, expect, it, vi } from "vitest";
import { ConnectorDiscoveryCache } from "./connector-discovery-cache.js";
import { RunStageTimer } from "./run-stage-timing.js";

function context(overrides: Partial<AdapterContext> = {}): AdapterContext {
  return {
    operationId: "run-1",
    traceId: "run-1",
    spaceId: "space-1",
    userId: "user-1",
    botId: "bot-1",
    signal: new AbortController().signal,
    connectedConnections: [
      { id: "c1", connectorId: "composio", externalId: "gmail", displayName: "Gmail" },
    ],
    ...overrides,
  };
}

const tool: ConnectorTool = { name: "gmail.search", description: "Search", inputSchema: {} };

describe("ConnectorDiscoveryCache", () => {
  it("serves repeats from cache and returns copies", async () => {
    const discover = vi.fn(async () => [tool]);
    const cache = new ConnectorDiscoveryCache(discover);
    const first = await cache.discoverTools(context());
    first[0]!.name = "mutated";
    const second = await cache.discoverTools(context({ operationId: "run-2" }));
    expect(discover).toHaveBeenCalledTimes(1);
    expect(second[0]!.name).toBe("gmail.search");
  });

  it("invalidates when the authorized connections change", async () => {
    const discover = vi.fn(async () => [tool]);
    const cache = new ConnectorDiscoveryCache(discover);
    await cache.discoverTools(context());
    await cache.discoverTools(context({ connectedConnections: [] }));
    await cache.discoverTools(context({ botId: "bot-2" }));
    expect(discover).toHaveBeenCalledTimes(3);
  });

  it("expires after the TTL and does not cache failures", async () => {
    let now = 0;
    const discover = vi
      .fn<() => Promise<ConnectorTool[]>>()
      .mockRejectedValueOnce(new Error("down"))
      .mockResolvedValue([tool]);
    const cache = new ConnectorDiscoveryCache(discover, { ttlMs: 1_000, now: () => now });
    await expect(cache.discoverTools(context())).rejects.toThrow("down");
    await cache.discoverTools(context());
    now = 2_000;
    await cache.discoverTools(context());
    expect(discover).toHaveBeenCalledTimes(3);
  });

  it("dedupes concurrent discovery for the same bot", async () => {
    let release!: (tools: ConnectorTool[]) => void;
    const discover = vi.fn(() => new Promise<ConnectorTool[]>((resolve) => (release = resolve)));
    const cache = new ConnectorDiscoveryCache(discover);
    const both = Promise.all([
      cache.discoverTools(context()),
      cache.discoverTools(context({ operationId: "run-2" })),
    ]);
    release([tool]);
    await expect(both).resolves.toEqual([[tool], [tool]]);
    expect(discover).toHaveBeenCalledTimes(1);
  });

  it("stays bounded", async () => {
    const discover = vi.fn(async () => [tool]);
    const cache = new ConnectorDiscoveryCache(discover, { maxEntries: 2 });
    for (const botId of ["a", "b", "c", "a"]) await cache.discoverTools(context({ botId }));
    expect(discover).toHaveBeenCalledTimes(4);
  });
});

describe("RunStageTimer", () => {
  it("records each stage once, elapsed from creation", () => {
    const created = new Date(1_000);
    const timer = new RunStageTimer("run-1", created, 3_000, () => 9_000);
    timer.mark("discovery_done", 5_000);
    timer.mark("discovery_done", 6_000);
    timer.mark("model_sent");
    expect(timer.elapsedMs()).toEqual({
      run_created: 0,
      worker_pickup: 2_000,
      discovery_done: 4_000,
      model_sent: 8_000,
    });
  });
});
