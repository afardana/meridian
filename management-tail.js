/**
 * The end of a management cycle (efficiency review Q2, 2026-12-01). Leaf module: no imports.
 *
 * Measured on prod 2026-12-01: the 5 s PnL poller returns at once while `_managementBusy` is set,
 * and the management cycle held that flag through its post-close maintenance — the close audit
 * (up to 2 records per cycle, each one signature listing of the position, up to 4 pages of the
 * wallet's signatures and one `getParsedTransaction` per transaction, 120 ms apart), the group
 * audit (up to 150 transaction reads) and the post-close probes. Open positions went unread for
 * 25–60 s (100 s at worst) at cycle boundaries, 21 minutes a day.
 *
 * Those reads send no transaction and write only perf records of positions closed ≥ 10 min
 * earlier (synchronous load → find → mutate → save in lessons.js, so nothing interleaves inside
 * one write). They now run AFTER the cycle has released its flag, under their own single-flight
 * runner. Everything that can send a transaction (the dust sweep with the deferred exit swaps)
 * stays inside the cycle, under the flag, as before.
 *
 * Nothing here decides anything: the cycle's decisions, exits and closes are made before this
 * point and do not read what the maintenance writes.
 */

/** How often a cycle that finds the previous cycle's maintenance still running says so. */
export const MAINTENANCE_SKIP_LOG_MS = 10 * 60_000;

/**
 * Why the PnL poller may not start a tick now, or null. The post-close maintenance reads are
 * deliberately NOT a reason: the poller keeps reading positions and running the exit rules while
 * they run. Skips exactly when the inline guard it replaces did (any flag set); the returned name
 * is only the poll-gap label (poll-gap.js). `pollBusy` is named first: a close the poller fires
 * itself holds both its own tick flag and `_managementBusy`, and belongs to "the poller's tick".
 *
 * Efficiency review Q1 (screening-poller.js, screeningPollerMode): `screeningExclusive` — the
 * screening cycle's deploy section is active (only ever set in mode enforce) — always refuses
 * ("screening_deploy"); `screeningPollerEnforce` — the running cycle is in mode enforce — lifts
 * the refusal for the rest of the cycle. Both default to false, which is the parent's function
 * exactly (mode off and shadow never set either).
 */
export function pollerSkipReason({ managementBusy = false, screeningBusy = false, pollBusy = false, discoveryBusy = false, skimSendInFlight = false, screeningExclusive = false, screeningPollerEnforce = false } = {}) {
  if (pollBusy) return "poll_tick";
  if (managementBusy) return "management_cycle";
  if (screeningExclusive) return "screening_deploy";
  if (screeningBusy && !screeningPollerEnforce) return "screening_cycle";
  if (discoveryBusy) return "discovery";
  if (skimSendInFlight) return "skim_broadcast";
  return null;
}

/**
 * Single-flight runner for the post-close maintenance reads. `start(opts)` runs `run(opts)` unless
 * a run is already in progress (then it resolves at once with { started: false, reason: "running" }
 * and logs, at most once per `skipLogEveryMs`, that the earlier run is still going) or shutdown is
 * draining ({ started: false, reason: "draining" }, silent). A run that throws is logged and
 * resolves { started: true, error }; it never rejects. The work itself is derived from the perf
 * records each time (records without a current verdict, open probe slots), so a skipped start
 * loses nothing: the running pass or the next one takes it.
 */
export function createPostCloseReads({ run, log = () => {}, isDraining = () => false, now = Date.now, skipLogEveryMs = MAINTENANCE_SKIP_LOG_MS } = {}) {
  if (typeof run !== "function") throw new TypeError("createPostCloseReads: run must be a function");
  let running = null;
  let startedAt = null;
  let lastSkipLogAt = null;
  let skippedSinceLog = 0;

  function start(opts) {
    if (isDraining()) return Promise.resolve({ started: false, reason: "draining" });
    if (running) {
      skippedSinceLog++;
      const t = now();
      if (lastSkipLogAt == null || t - lastSkipLogAt >= skipLogEveryMs) {
        lastSkipLogAt = t;
        const ageS = startedAt != null ? Math.max(0, Math.round((t - startedAt) / 1000)) : null;
        log(`[MAINTENANCE] post-close maintenance of an earlier cycle is still running${ageS != null ? ` (started ${ageS} s ago)` : ""} — this cycle does not start another (${skippedSinceLog} start(s) skipped; logged at most every ${Math.round(skipLogEveryMs / 60_000)} min)`);
        skippedSinceLog = 0;
      }
      return Promise.resolve({ started: false, reason: "running" });
    }
    startedAt = now();
    let self = null;
    self = (async () => {
      // Yield once so `running` is assigned before run() can settle (a synchronous throw included).
      await Promise.resolve();
      try {
        await run(opts);
        return { started: true };
      } catch (e) {
        log(`[MAINTENANCE] post-close maintenance failed (non-fatal): ${e?.message || e}`);
        return { started: true, error: String(e?.message || e) };
      } finally {
        if (running === self) { running = null; startedAt = null; }
      }
    })();
    running = self;
    return self;
  }

  return {
    start,
    isRunning: () => running != null,
    startedAt: () => startedAt,
  };
}

/**
 * First step of a management cycle's `finally`: release the cycle's poller-excluding flag, THEN
 * start the post-close maintenance reads when the cycle reached them (`readsDue`). Returns the
 * reads' promise (never rejects) or null. The cycle runs its Telegram finalize and alerts beside
 * the reads and awaits this promise last, so the cycle's promise still covers its maintenance (the
 * CLI waits for it, as before) while the poller, a dashboard close and the next cycle are no
 * longer held up by it.
 */
export function releaseManagementCycle({ release, readsDue = false, reads = null } = {}) {
  release();
  return readsDue && reads ? reads.start() : null;
}
