// Orderly end of a worker. Chrome never frees a worker that is stopped while its own child workers are still starting;
// with the decoder's shared memory that is hundreds of megabytes. So: let running work finish first, then close.

const jobs = new Set<Promise<unknown>>();
/** Work that may be starting child workers. */
export function track<T>(p: Promise<T>): Promise<T> {
  const q = p.catch(() => {}).finally(() => jobs.delete(q));
  jobs.add(q);
  return p;
}
export async function closeWhenIdle(last?: () => void, limitMs = 6000) {
  const until = performance.now() + limitMs;
  while (jobs.size && performance.now() < until) await Promise.race([Promise.all(jobs), new Promise(r => setTimeout(r, 100))]);
  last?.();
  setTimeout(() => close(), 250); // children that were just ended need a moment
}
/** The page stops a worker by force only after this time. */
export const FORCE_AFTER_MS = 9000;
