/**
 * Transactions in flight (security audit 2026-11-30, dashboard F4 / D2). Leaf module: no imports.
 *
 * A counter of wallet operations that are running right now, by kind. It is read by
 * `/command/health` (`tx_in_flight`, `in_flight`) so the dashboard never restarts the bot in the
 * middle of one, and by `shutdown()`, which waits (time-boxed) for them before exiting.
 *
 * Covered at two levels (nesting is fine, it is a counter):
 *   - operations: `executeTool` for the tools that send transactions (close, deploy, claim,
 *     rebalance, swap — a close INCLUDES its after-close swap), the dust sweeper, the
 *     limit-order close, the skim send;
 *   - primitives: every DLMM send (`sendAndConfirmWithRetry`), `swapToken`, the token-account
 *     close / burn helpers.
 *
 * Only flags around existing code: no rule, sizing, swap, close or skim behaviour changes.
 */

const _active = new Map(); // kind → count
let _total = 0;
let _draining = false;

/** Start one operation of `kind`. Returns end(); calling it more than once is harmless. */
export function beginActivity(kind) {
  const k = String(kind || "unknown");
  _total++;
  _active.set(k, (_active.get(k) || 0) + 1);
  let done = false;
  return () => {
    if (done) return;
    done = true;
    _total--;
    const n = (_active.get(k) || 1) - 1;
    if (n <= 0) _active.delete(k);
    else _active.set(k, n);
  };
}

/** Run `fn` as one operation of `kind` (released when it settles, even on a throw). */
export async function withActivity(kind, fn) {
  const end = beginActivity(kind);
  try {
    return await fn();
  } finally {
    end();
  }
}

export function txInFlight() {
  return _total > 0;
}

/** Kinds of the operations in flight, sorted (names only). */
export function activitiesInFlight() {
  return [..._active.keys()].sort();
}

/**
 * Wait until nothing is in flight, at most `maxMs`. Resolves { idle, waited_ms, still }.
 * `isBusy` adds the index.js flags that hold a multi-step wallet flow (close slot, skim broadcast).
 */
export async function waitForTxIdle(maxMs, { isBusy = () => false, pollMs = 100, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const start = now();
  for (;;) {
    const busy = _total > 0 || isBusy();
    const waited = now() - start;
    if (!busy) return { idle: true, waited_ms: waited, still: [] };
    if (waited >= maxMs) return { idle: false, waited_ms: waited, still: activitiesInFlight() };
    await sleep(Math.min(pollMs, Math.max(1, maxMs - waited)));
  }
}

/**
 * How long shutdown may wait for operations in flight, given PM2's kill_timeout (ms, from the
 * environment; absent → maxMs): at most maxMs, and always leaving `reserveMs` for the position
 * snapshot and the final flushes before PM2 kills the process.
 */
export function shutdownWaitMs(killTimeout, { maxMs = 40_000, reserveMs = 8_000, elapsedMs = 0 } = {}) {
  const k = Number(killTimeout);
  if (killTimeout == null || killTimeout === "" || !Number.isFinite(k) || k <= 0) return maxMs;
  // `elapsedMs`: time shutdown has already spent (the early flushes) — PM2's clock started then.
  return Math.max(0, Math.min(maxMs, k - reserveMs - Math.max(0, Number(elapsedMs) || 0)));
}

/** Shutdown has begun: no NEW top-level transaction is started (executeTool refuses). */
export function startDraining() {
  _draining = true;
}

export function isDraining() {
  return _draining;
}

/** Tests only. */
export function _resetTxActivityForTests() {
  _active.clear();
  _total = 0;
  _draining = false;
}
