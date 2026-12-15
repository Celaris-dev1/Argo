import type { MiddlewareHandler } from "hono";
import { getLogContext } from "./context.js";
import { correlationBindings, establishRequestCorrelation } from "./correlation.js";
import { formatTraceparent } from "./ids.js";
import { getLogger } from "./logger.js";
import type { Logger } from "./types.js";

export function requestLogging(logger?: Logger): MiddlewareHandler {
  return async (c, next) => {
    const log = logger ?? getLogger();
    const correlation = establishRequestCorrelation({
      requestId: c.req.header("x-request-id"),
      traceparent: c.req.header("traceparent"),
    });
    c.header("x-request-id", correlation.requestId);
    c.header("traceparent", formatTraceparent(correlation.traceId, correlation.spanId));
    const started = performance.now();
    return log.withContext(correlationBindings(correlation), async () => {
      let thrown: unknown;
      try {
        await next();
      } catch (error) {
        thrown = error;
        if (!c.error) throw error;
      } finally {
        const failure = c.error ?? thrown;
        if (failure) log.error("http.request.failed", failure);
        const status = failure && c.res.status < 400 ? 500 : c.res.status;
        // A client that disconnected never sees the status, so its 5xx is not a server failure.
        const level =
          status >= 500 && !c.req.raw.signal.aborted ? "error" : status >= 400 ? "warn" : "info";
        const procedure = rpcProcedure(c.req.path);
        log[level]("http.request.completed", {
          // Completion records stay searchable without creating a second collector issue.
          "error.report": !failure && !getLogContext()["error.reported"],
          "http.method": c.req.method,
          "http.route": matchedRoute(c.req.path, c.req.routePath),
          ...(procedure ? { "rpc.procedure": procedure } : {}),
          "http.status": status,
          "http.duration_ms": Math.round(performance.now() - started),
        });
      }
    });
  };
}

function matchedRoute(path: string, routePath: string): string {
  // Every RPC procedure shares the "/rpc/*" route, so the matched route alone
  // cannot tell a slow or failing procedure from the rest. The procedure name
  // is the path after "/rpc/", sanitized so an id-like segment never logs.
  const procedure = rpcProcedure(path);
  if (procedure) return `/rpc/${procedure}`;
  if (routePath && routePath !== "/*") return routePath;
  return path;
}

/** The oRPC procedure for a "/rpc/..." path, or undefined for other paths.
 * Only identifier-shaped segments are kept; anything else becomes ":id", so
 * request logs aggregate by procedure without recording caller-chosen ids. */
function rpcProcedure(path: string): string | undefined {
  if (!path.startsWith("/rpc/")) return undefined;
  const segments = path
    .slice("/rpc/".length)
    .split("/")
    .filter(Boolean)
    .slice(0, 4)
    .map((segment) => (/^[A-Za-z][A-Za-z0-9_]*$/.test(segment) ? segment : ":id"));
  return segments.length ? segments.join("/").slice(0, 128) : undefined;
}
