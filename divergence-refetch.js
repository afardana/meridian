/**
 * An "extreme_divergence" reading asks Meteora again after 20 s instead of after the record
 * cache's lifetime (tools/pnl.js getMeteoraData / buildPosition). 2027-01-01, Max-SOL: one /pnl
 * answer with a wrong PnL figure was cached for 300 s and no exit rule ran for 310 s.
 *
 * It only decides when the record is fetched again. Whether a reading is trusted is still the
 * comparison of our figure with Meteora's, unchanged.
 *
 *   run    from the first divergent reading of a position to its first one that is not.
 *   due    while a run is open and the record held is at least DIVERGENCE_REFETCH_MS old. Measured
 *          on the record's own fetch time, so positions of one pool, and the not-indexed guard's
 *          20 s retry, share one request.
 *   bound  DIVERGENCE_REFETCH_MAX_MS after the run began and DIVERGENCE_REFETCH_MAX_TRIES requests;
 *          then the cache's normal lifetime. A run that begins within DIVERGENCE_FORGET_MS of the
 *          last divergent reading goes on counting, so a figure that flaps does not get a new
 *          allowance each time.
 *
 * In memory only, no clock of its own, never throws on odd input.
 */
import { totalsMoved } from "./tx-unindexed.js";

export const DIVERGENCE_REFETCH_MS = 20_000;
export const DIVERGENCE_REFETCH_MAX_MS = 10 * 60_000;
export const DIVERGENCE_REFETCH_MAX_TRIES = 30;
export const DIVERGENCE_FORGET_MS = 10 * 60_000;

/** The log line of a run that a newer record ended. */
export function divergenceEndLine({ ms, diffPp, totalsChanged, figureChanged }, pair) {
  const s = Math.round(ms / 1000);
  const pp = Math.round(diffPp);
  if (figureChanged && !totalsChanged) return `${pair}: Meteora's own figure was wrong for ${s} s (${pp} pp off), asked again — readings trusted again`;
  const why = totalsChanged ? "its deposits, withdrawals or fees have changed since" : "they agree now";
  return `${pair}: our figure and Meteora's were ${pp} pp apart for ${s} s, asked again (${why}) — readings trusted again`;
}

export function createDivergenceRefetch() {
  const runs = new Map(); // position → { open, since, tries, notBefore, last: { at, fetchedAt, diffPp, reportedPct, totals } }
  return {
    /**
     * Once per valuation that could be compared. `fetchedAt`: when the record behind it was
     * fetched. → the end of a run on a newer record ({ ms, diffPp, totalsChanged, figureChanged }), else null.
     */
    note(address, { divergent, diffPp = null, reportedPct = null, fetchedAt = null, totals = null, now = Date.now() }) {
      for (const [a, r] of runs) if (now - r.last.at > DIVERGENCE_FORGET_MS) runs.delete(a);
      let run = runs.get(address);
      if (divergent) {
        if (!run) { run = { open: false, tries: 0 }; runs.set(address, run); }
        if (!run.open) Object.assign(run, { open: true, since: now, notBefore: 0 });
        run.last = { at: now, fetchedAt, diffPp, reportedPct, totals };
        return null;
      }
      if (!run?.open) return null;
      run.open = false;
      const { last } = run;
      if (reportedPct == null || !(fetchedAt > last.fetchedAt)) return null; // nothing new to compare with
      return {
        ms: now - run.since, diffPp: last.diffPp, totalsChanged: totalsMoved(last.totals, totals),
        figureChanged: Math.abs(reportedPct - last.reportedPct) > last.diffPp / 2,
      };
    },
    /** Should the record fetched at `recordAt` be asked for again now? */
    due(address, recordAt, now = Date.now()) {
      const run = runs.get(address);
      return !!run?.open && now - recordAt >= DIVERGENCE_REFETCH_MS && now >= run.notBefore
        && now - run.since <= DIVERGENCE_REFETCH_MAX_MS && run.tries < DIVERGENCE_REFETCH_MAX_TRIES;
    },
    noteTry(address) { const run = runs.get(address); if (run) run.tries += 1; },
    noteFetchFailed(address, now, waitMs) { const run = runs.get(address); if (run) run.notBefore = now + waitMs; },
    size: () => runs.size,
    reset() { runs.clear(); },
  };
}
