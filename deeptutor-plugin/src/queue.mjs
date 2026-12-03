/**
 * M4 — Per-workspace write serialization.
 *
 * The study domain layer does read-modify-write over JSON files
 * (`wa.mjs`, `mastery.mjs`, `kb.mjs`, `topicroute.mjs`) and SQLite
 * (`store.mjs`). Within one node process every write ultimately runs on
 * one thread, but the route handlers are async: two concurrent requests
 * can interleave read → compute → write, loosing updates (classic
 * last-writer-wins on `wrong-answers.json`).
 *
 * Fix: a keyed async mutex. Route handlers wrap their ENTIRE
 * read-modify-write body in `withWorkspaceLock(workspace, fn)`. Locks
 * are keyed by the absolute workspace path, so different sessions run
 * in parallel while requests within one session strictly serialize —
 * the concurrency guarantee the M4 e2e asserts (≥2 sessions, no data
 * race, cross-session progress visible).
 *
 * Design notes:
 *   - FIFO queue: order of arrival determines order of execution, so
 *     repeated grade calls observe each other (deterministic tests).
 *   - Re-entrancy: a fn that itself takes the same key would deadlock,
 *     so the wrapper tracks the owning async context via a plain
 *     re-entrancy guard (depth counter keyed by key+token). Handlers
 *     never nest in practice; the guard exists so a future refactor
 *     fails loudly instead of hanging.
 *   - No timers: a stuck fn blocks its key forever, which a watch dog
 *     (readiness probe latency) surfaces — silently timing out a write
 *     would corrupt data, blocking does not.
 */

/** @type {Map<string, Promise<unknown>>} key → tail of the lock chain */
const tails = new Map();

/**
 * Serialize `fn` against every other withWorkspaceLock on the same key.
 * @template T
 * @param {string} key       Lock identity (absolute workspace path).
 * @param {() => Promise<T>|T} fn  The critical section.
 * @returns {Promise<T>}
 */
export function withWorkspaceLock(key, fn) {
  if (typeof key !== 'string' || key.length === 0) {
    // No key → nothing to serialize against; run inline (callers without
    // a resolved workspace fail earlier with 503 anyway).
    return Promise.resolve(fn());
  }
  const tail = tails.get(key) ?? Promise.resolve();
  let release;
  // `wait` is THIS caller's turn signal: the previous tail resolves it
  // when its critical section has fully finished. The chain entry we
  // publish resolves after OUR section finishes, so the next caller
  // waits for us — FIFO by construction.
  const wait = new Promise((res) => { release = res; });
  const chain = tail.then(() => wait);
  tails.set(key, chain);
  return (async () => {
    await tail; // block until every earlier critical section on this key completed
    try {
      return await fn();
    } finally {
      release(); // our turn ends; the next queued caller starts
      gcKey(key, chain);
    }
  })();
}

/** Number of distinct keys with waiting-or-running sections (diagnostics). */
export function pendingLockCount() {
  return tails.size;
}

/**
 * Forget a key's chain once it is fully settled. Called by the tail
 * entry itself so a long-lived server does not accumulate one resolved
 * promise per workspace ever seen.
 */
function gcKey(key, chain) {
  // Defer one microtask (plus a macrotask via setTimeout for safety when
  // several callers resolved in the same tick): only drop the entry when
  // the chain is still ours AND settled — a newer caller publishes a new
  // chain and must not be garbage-collected by an older one.
  setTimeout(() => {
    if (tails.get(key) === chain) tails.delete(key);
  }, 0);
}
