/**
 * Run thunks with at most `limit` in flight, preserving result order.
 * Run setup used to fire every database read at once; on a small worker pool
 * the extra reads only queued for a connection, starving other runs and
 * tripping checkout timeouts without finishing any sooner.
 */
export async function boundedParallel<const T extends readonly (() => unknown)[]>(
  tasks: T,
  limit: number,
): Promise<{ [K in keyof T]: Awaited<ReturnType<T[K]>> }> {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("Invalid concurrency limit");
  const results = new Array(tasks.length) as unknown[];
  let next = 0;
  let failure: unknown;
  const worker = async () => {
    while (failure === undefined && next < tasks.length) {
      const index = next;
      next += 1;
      try {
        results[index] = await tasks[index]!();
      } catch (error) {
        failure ??= error;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, () => worker()));
  if (failure !== undefined) throw failure;
  return results as { [K in keyof T]: Awaited<ReturnType<T[K]>> };
}
