import { createHash } from "node:crypto";
import type { AdapterContext, ConnectorTool } from "@argo/adapter-kit";

/** Long enough to cover a burst of chat turns, short enough that a provider-side change shows up quickly. */
export const CONNECTOR_DISCOVERY_TTL_MS = 120_000;
/** An empty result may be a provider outage the registry swallowed; retry it sooner. */
export const CONNECTOR_DISCOVERY_EMPTY_TTL_MS = 30_000;
export const CONNECTOR_DISCOVERY_CACHE_MAX = 256;

type Entry = { tools: ConnectorTool[]; expiresAt: number };

/**
 * Connector discovery ran on every run, including network round trips to
 * providers whose tool lists rarely change. Cache per bot/space/user plus a
 * fingerprint of the authorized connections, so connecting, disconnecting or
 * reconnecting an app invalidates immediately; the TTL covers changes made
 * on the provider side. Bounded LRU, in-flight dedupe, failures not cached.
 */
export class ConnectorDiscoveryCache {
  private readonly entries = new Map<string, Entry>();
  private readonly inFlight = new Map<string, Promise<ConnectorTool[]>>();

  constructor(
    private readonly discover: (context: AdapterContext) => Promise<ConnectorTool[]>,
    private readonly options: {
      ttlMs?: number;
      emptyTtlMs?: number;
      maxEntries?: number;
      now?: () => number;
    } = {},
  ) {}

  async discoverTools(context: AdapterContext): Promise<ConnectorTool[]> {
    const key = discoveryCacheKey(context);
    const now = this.options.now?.() ?? Date.now();
    const cached = this.entries.get(key);
    if (cached && cached.expiresAt > now) {
      // Refresh LRU position.
      this.entries.delete(key);
      this.entries.set(key, cached);
      return structuredClone(cached.tools);
    }
    if (cached) this.entries.delete(key);
    const pending = this.inFlight.get(key);
    if (pending) return structuredClone(await pending);
    // A shared discovery must not die with the first run's abort signal.
    const shared: AdapterContext = {
      ...context,
      signal: AbortSignal.timeout(60_000),
    };
    const promise = this.discover(shared)
      .then((tools) => {
        const ttl =
          tools.length > 0
            ? (this.options.ttlMs ?? CONNECTOR_DISCOVERY_TTL_MS)
            : (this.options.emptyTtlMs ?? CONNECTOR_DISCOVERY_EMPTY_TTL_MS);
        this.entries.set(key, {
          tools: structuredClone(tools),
          expiresAt: (this.options.now?.() ?? Date.now()) + ttl,
        });
        const max = this.options.maxEntries ?? CONNECTOR_DISCOVERY_CACHE_MAX;
        while (this.entries.size > max) {
          const oldest = this.entries.keys().next().value;
          if (oldest === undefined) break;
          this.entries.delete(oldest);
        }
        return tools;
      })
      .finally(() => {
        this.inFlight.delete(key);
      });
    this.inFlight.set(key, promise);
    return structuredClone(await promise);
  }
}

export function discoveryCacheKey(context: AdapterContext): string {
  const connections = [...(context.connectedConnections ?? [])]
    .map((row) => [row.id, row.connectorId, row.externalId, row.providerRef ?? ""].join(":"))
    .sort();
  const fingerprint = createHash("sha256").update(connections.join("\n")).digest("hex");
  return [context.spaceId, context.userId, context.botId ?? "", fingerprint].join("|");
}
