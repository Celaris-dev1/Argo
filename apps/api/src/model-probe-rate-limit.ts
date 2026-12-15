/**
 * Per-account limit for model-server probes (`models.probeOpenAiCompatible`
 * and `models.probeCatalog`). A probe makes the API resolve and fetch a
 * caller-chosen endpoint, so an account hammering it can saturate the API
 * and its database pool with refused egress checks. Ten probes a minute is
 * far above testing a server by hand. In-memory per API process, like the
 * auth rate-limit audit: a restart or a second instance resets the count,
 * which only ever loosens the limit, never breaks a probe.
 */
export const MODEL_PROBE_LIMIT_PER_MINUTE = 10;
const MODEL_PROBE_WINDOW_MS = 60_000;
const MODEL_PROBE_KEYS_MAX = 10_000;

/** Returns a check that records one probe attempt for `userId` and reports
 * whether it is within the limit. Rejected attempts are not recorded, so a
 * caller who stops hammering recovers as the window slides. */
export function createModelProbeRateLimiter(
  now: () => number = Date.now,
): (userId: string) => boolean {
  const attempts = new Map<string, number[]>();
  return (userId: string): boolean => {
    const at = now();
    const recent = (attempts.get(userId) ?? []).filter(
      (attempt) => at - attempt < MODEL_PROBE_WINDOW_MS,
    );
    if (recent.length >= MODEL_PROBE_LIMIT_PER_MINUTE) {
      attempts.set(userId, recent);
      return false;
    }
    if (!attempts.has(userId) && attempts.size >= MODEL_PROBE_KEYS_MAX) {
      // Bound the map: drop accounts whose window has fully expired, and
      // only clear outright if every tracked account is still active.
      for (const [key, times] of attempts) {
        if (times.every((attempt) => at - attempt >= MODEL_PROBE_WINDOW_MS)) attempts.delete(key);
      }
      if (attempts.size >= MODEL_PROBE_KEYS_MAX) attempts.clear();
    }
    recent.push(at);
    attempts.set(userId, recent);
    return true;
  };
}
