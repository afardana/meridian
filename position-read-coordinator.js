/**
 * position-read-coordinator.js — one position read at a time, shared by concurrent callers.
 * Leaf module (no imports): extracted from tools/dlmm.js getMyPositions on 2026-12-01
 * (efficiency review C2) so the sharing rules can be tested without RPC.
 *
 * Two kinds of read:
 *   known      the fast poll / management path: reads the accounts of the tracked positions;
 *   discovery  the owner scan (adoption, reconciliation), which may answer with a REUSED result.
 *
 * Rules (unchanged from the inline version unless marked NEW):
 *   - nothing in flight → the caller starts a read of its own kind;
 *   - a discovery caller arriving during a known read is queued behind it (never in parallel),
 *     and every discovery caller that arrives meanwhile shares that one queued read;
 *   - a caller arriving during a read of its own kind shares it;
 *   - a known caller arriving during a discovery read shares the discovery result (the caller's
 *     `deliver` filters it back to the tracked set) —
 *   - NEW (C2): unless that result is a reused one. A discovery scan that finds no change does
 *     not read any position account: it answers with the result of its last rebuild, which can
 *     be up to five minutes old (tools/pnl.js computePositions, `discovery_reused`). Handing
 *     that to the poller made a stale valuation count as a fresh reading — it differs from the
 *     previous tick's, so it confirmed peaks and exit signals or cleared a pending one. A known
 *     caller that meets a reused result asks again instead, which by then starts (or shares) a
 *     known read.
 */

/** True when a read result is a discovery scan's reused (not freshly valued) result. */
export function isReusedDiscoveryResult(result) {
  return result != null && typeof result === "object" && result.discovery_reused === true;
}

/** Age of a read result in ms from its `snapshot_at`, or null when it carries none. */
export function snapshotAgeMs(result, now = Date.now()) {
  const at = result?.snapshot_at ? Date.parse(result.snapshot_at) : NaN;
  return Number.isFinite(at) ? Math.max(0, now - at) : null;
}

/**
 * @param {{ maxReusedRetries?: number }} [opts] how many times a known caller asks again when it
 *   keeps meeting reused discovery results (each retry waits for the read in flight, so this
 *   only bounds a pathological stream of back-to-back discovery reads).
 */
export function createPositionReadCoordinator({ maxReusedRetries = 3 } = {}) {
  let inflight = null; // { kind, promise, upgradePromise }

  function start(kind, load) {
    const entry = { kind, promise: null, upgradePromise: null, startedAt: Date.now() };
    let running;
    try {
      running = Promise.resolve(load(kind === "discovery")); // started synchronously, as the inline version did
    } catch (err) {
      running = Promise.reject(err);
    }
    entry.promise = running.finally(() => { if (inflight === entry) inflight = null; });
    inflight = entry;
    return entry;
  }

  /**
   * @param {object} req
   * @param {boolean} req.discovery   the caller wants the owner scan
   * @param {number|null} [req.independentAfterMs]  (exitRulesAlwaysOn) a known caller that waits for nobody: it
   *        joins only a known read younger than this, else it reads for itself, unshared
   * @param {(discovery: boolean) => Promise<any>} req.load     runs the read (used only when this
   *        call starts one)
   * @param {(result: any, underlyingKind: "known"|"discovery", requestedDiscovery: boolean) => any} req.deliver
   *        shapes the shared result for this caller
   */
  function request({ discovery = false, load, deliver, independentAfterMs = null }, attempt = 0) {
    const current = inflight;
    if (current && independentAfterMs != null && !discovery && (current.kind === "discovery" || Date.now() - current.startedAt > independentAfterMs)) {
      return Promise.resolve().then(() => load(false)).then((own) => deliver(own, "known", false));
    }
    if (current) {
      if (discovery && current.kind !== "discovery") {
        // Do not run owner discovery in parallel with a fast/management read. Upgrade the
        // in-flight request once, and let all discovery callers share that queued promise.
        if (!current.upgradePromise) {
          current.upgradePromise = current.promise.then(
            () => start("discovery", load).promise,
            () => start("discovery", load).promise,
          );
        }
        return current.upgradePromise.then((result) => deliver(result, "discovery", true));
      }
      if (!discovery && current.kind === "discovery") {
        return current.promise.then((result) => {
          if (isReusedDiscoveryResult(result) && attempt < maxReusedRetries) {
            return request({ discovery, load, deliver }, attempt + 1);
          }
          if (isReusedDiscoveryResult(result)) {
            // Back-to-back discovery reads kept answering with reused results: read for
            // ourselves rather than deliver a stale valuation.
            return Promise.resolve().then(() => load(false)).then((own) => deliver(own, "known", false));
          }
          return deliver(result, "discovery", false);
        });
      }
      return current.promise.then((result) => deliver(result, current.kind, discovery));
    }

    const entry = start(discovery ? "discovery" : "known", load);
    return entry.promise.then((result) => deliver(result, entry.kind, discovery));
  }

  /**
   * NEW (efficiency review Q1): resolve once no read is in flight, at most `maxMs` — so a caller
   * that must not SHARE a read started before now (the screening cycle's deploy check) can let it
   * finish first. A read queued behind the one in flight (a discovery upgrade) counts as in flight
   * once it starts. Never rejects: { idle: true } or { idle: false } at the bound.
   */
  async function waitIdle({ maxMs = 5_000, now = Date.now, timeout = (ms) => new Promise((r) => { const t = setTimeout(r, ms); t.unref?.(); }) } = {}) {
    const deadline = now() + Math.max(0, Number(maxMs) || 0);
    for (;;) {
      const current = inflight;
      if (!current) return { idle: true };
      const left = deadline - now();
      if (!(left > 0)) return { idle: false };
      await Promise.race([current.promise.then(() => {}, () => {}), timeout(left)]);
      // let a queued upgrade (registered on the same promise) start before looking again
      await Promise.resolve();
    }
  }

  return {
    request,
    waitIdle,
    /** "known" | "discovery" | null — for tests and diagnostics. */
    inflightKind: () => inflight?.kind ?? null,
  };
}
