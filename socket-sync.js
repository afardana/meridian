// Debounced, single-flight scheduler that keeps the WebSocket pool subscriptions equal to the
// pools of the tracked open positions (efficiency review, 2026-12-01).
//
// Before: the subscription set was synced only at start-up and after a deploy / close / rebalance
// TOOL call, so a position the bot ADOPTED from the operator (created in the Meteora UI) had no
// pool subscription until the next restart — no socket bin ticks and no socket crash twin for it.
//
// request() only schedules: it is synchronous, never throws, awaits nothing, and is safe to call
// from state.js's save() hook, adoption, deploy and close paths. At most one sync runs at a time;
// a request that arrives meanwhile queues exactly one more. A failed or incomplete sync is retried
// with a growing delay, and a slow pure-comparison backstop requests a sync when the two sets
// differ (no network and no request when they are equal).
//
// There is deliberately NO "socket is down, wait" gate (the first version had one and it could
// strand every pool unsubscribed after a monitor restart, see docs/system-logic/04). A sync that
// adds or removes a subscription while the socket is down makes web3.js call connect() once; that
// costs one connection attempt per change of the pool set, not a storm (the arithmetic is in the
// system-logic paragraph and in test/socket-monitor-real-ws.test.js).

export const SYNC_DEBOUNCE_MS = 1_500;        // removals / plain requests
export const SYNC_URGENT_DEBOUNCE_MS = 250;   // a request whose desired set GAINED a pool
export const SYNC_RUN_TIMEOUT_MS = 30_000;    // a run that never settles stops blocking later syncs

export function sameSet(a, b) {
  if (a.size !== b.size) return false;
  for (const x of a) if (!b.has(x)) return false;
  return true;
}

export function diffPoolSets(desired, current) {
  const toAdd = [...desired].filter((p) => !current.has(p));
  const toRemove = [...current].filter((p) => !desired.has(p));
  return { toAdd, toRemove };
}

export function createSyncScheduler({
  desired,            // () => Set<pool> the subscriptions should equal (open pools + grace-held)
  current,            // () => Set<pool> currently subscribed
  run,                // async () => void : subscribe / unsubscribe to match
  log = () => {},
  debounceMs = SYNC_DEBOUNCE_MS,
  urgentDebounceMs = SYNC_URGENT_DEBOUNCE_MS,
  retryBaseMs = 15_000,
  retryMaxMs = 60_000,
  backstopMs = 60_000,
  runTimeoutMs = SYNC_RUN_TIMEOUT_MS,
} = {}) {
  let stopped = false;
  let debounceTimer = null;   // the plain (long) debounce
  let urgentTimer = null;     // the short debounce for a gained pool; whichever fires first runs
  let retryTimer = null;
  let backstopTimer = null;
  let inFlight = false;
  let again = false;
  let againUrgent = false;
  let retryAttempt = 0;
  const stats = { requests: 0, urgent_requests: 0, syncs: 0, failures: 0, timeouts: 0, backstop_requests: 0 };

  const unref = (t) => { try { t?.unref?.(); } catch { /* not a Node timer */ } return t; };
  const safeDiff = () => {
    try { return diffPoolSets(desired(), current()); } catch { return { toAdd: [], toRemove: [] }; }
  };
  const safeDiffers = () => { const d = safeDiff(); return d.toAdd.length > 0 || d.toRemove.length > 0; };

  function clearDebounce() {
    if (debounceTimer) clearTimeout(debounceTimer);
    if (urgentTimer) clearTimeout(urgentTimer);
    debounceTimer = urgentTimer = null;
  }

  function request(reason = "", { urgent = false } = {}) {
    try {
      if (stopped) return;
      stats.requests++;
      if (urgent) stats.urgent_requests++;
      if (inFlight) { again = true; againUrgent = againUrgent || urgent; return; }
      const go = () => { clearDebounce(); void fire(reason); };
      if (urgent && !urgentTimer) urgentTimer = unref(setTimeout(go, urgentDebounceMs));
      if (!debounceTimer && !urgentTimer) debounceTimer = unref(setTimeout(go, debounceMs));
    } catch { /* scheduling must never reach the caller */ }
  }

  function scheduleRetry() {
    if (stopped || retryTimer) return;
    const delay = Math.min(retryMaxMs, retryBaseMs * 2 ** retryAttempt);
    retryAttempt++;
    retryTimer = unref(setTimeout(() => {
      retryTimer = null;
      const d = safeDiff();
      if (d.toAdd.length || d.toRemove.length) request("retry", { urgent: d.toAdd.length > 0 });
      else retryAttempt = 0; // fixed meanwhile: nothing to do
    }, delay));
  }

  function withTimeout(promise) {
    let timer = null;
    const timeout = new Promise((resolve) => {
      timer = unref(setTimeout(() => resolve("timeout"), runTimeoutMs));
    });
    return Promise.race([Promise.resolve(promise).then(() => "done"), timeout]).finally(() => { if (timer) clearTimeout(timer); });
  }

  async function fire(reason) {
    if (stopped) return;
    if (inFlight) { again = true; return; }
    inFlight = true;
    try {
      stats.syncs++;
      const outcome = await withTimeout(run());
      if (outcome === "timeout") {
        stats.timeouts++;
        try { log(`socket subscription sync did not settle within ${runTimeoutMs} ms (${reason || "request"}); later syncs are no longer blocked by it`); } catch { /* logging only */ }
      }
      if (safeDiffers()) { stats.failures++; scheduleRetry(); } else retryAttempt = 0;
    } catch (err) {
      stats.failures++;
      try { log(`socket subscription sync failed (${reason || "request"}): ${String(err?.message || err).slice(0, 160)}`); } catch { /* logging only */ }
      scheduleRetry();
    } finally {
      inFlight = false;
      if (again && !stopped) {
        const u = againUrgent;
        again = false;
        againUrgent = false;
        request("queued", { urgent: u });
      }
    }
  }

  function startBackstop() {
    if (backstopTimer || stopped) return;
    backstopTimer = unref(setInterval(() => {
      try {
        if (stopped || inFlight || debounceTimer || urgentTimer || retryTimer) return;
        const d = safeDiff();
        if (d.toAdd.length || d.toRemove.length) {
          stats.backstop_requests++;
          request("backstop", { urgent: d.toAdd.length > 0 });
        }
      } catch { /* never throws */ }
    }, backstopMs));
  }

  function stop() {
    stopped = true;
    clearDebounce();
    if (retryTimer) clearTimeout(retryTimer);
    if (backstopTimer) clearInterval(backstopTimer);
    retryTimer = backstopTimer = null;
  }

  return { request, startBackstop, stop, differs: safeDiffers, stats };
}
