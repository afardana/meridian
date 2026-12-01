// db/tick-dedupe.js — leaf module (no imports). Shared by db/tick-store.js (price_ticks, poller
// rows) and db/liquidity-tick-store.js (position_liquidity_ticks); `fillSteadyGaps` is for offline
// readers (scripts, replays).
//
// WHY (efficiency review P5, 2026-12-01). 95.9 % of consecutive poller rows of a position repeat the
// previous row exactly: the valuation refreshes about every 15 s while the poller runs every few
// seconds, and a quiet pool does not move. Nothing already stored is touched; only the writing of
// readings that add no information stops.
//
// THE WRITER RULE (per key = per position). A RUN is a stretch of consecutive readings with equal
// values and no observation gap (two consecutive readings more than `gapMs` apart — a poller pause
// while a management / screening cycle runs, a restart, a close). Of each run these readings are
// written, each with its own timestamp:
//   • the FIRST reading;
//   • a HEARTBEAT: any reading TICK_HEARTBEAT_MS or more after the last written row of the run;
//   • the LAST TWO readings, written when the run ends — on a change (just before the changed
//     reading), on an observation gap (just before the first reading after it), when the key goes
//     stale (no reading for more than `gapMs`: the position closed or the poller stopped; found by
//     the stores' periodic drain), at shutdown, and when a batch holding one of the key's rows was
//     lost (failed flush / buffer overflow — the next reading then starts a new run).
// Every other reading is skipped. A pending reading is written at most once.
//
// READING THE STORED SERIES. It is a step function: the value at time t is the value of the last row
// at or before t, as long as t is inside the run (a run's rows are at most TICK_HEARTBEAT_MS + gapMs
// apart; its end is its last written row). Consequences readers can rely on (test/tick-store-dedupe):
//   • "the latest row at or before t, at most W old" gives the same answer on the stored and on the
//     full series (same W on both) for any W ≥ TICK_HEARTBEAT_MS + gapMs (ledger-truth: 30 min).
//   • "the median of the first 3 rows at/after t" gives the same value (and the same first-row
//     value, and a first row within 15 min exactly when the full series had one) as on the full
//     series (max-hold.js), because every run ends in two written readings: a skipped reading is
//     always followed by at least two written rows of its own run. A reader taking the first N
//     rows needs the last N − 1 readings of each run; two covers N ≤ 3.
//   • rows within a run are at most TICK_HEARTBEAT_MS + gapMs apart (60 s + 15 s = 75 s at the
//     production poll interval of 5 s), so a reader's "a gap over 3 min is a recording gap" rule stays
//     valid on the stored rows — an argument that assumes a poll interval ≤ 10 s (gap ≤ 30 s, so
//     heartbeat + gap ≤ 90 s; a slower poller makes a run's rows further apart).
// A reader that COUNTS readings (e.g. "an unchanged valuation counts again after 30 s") must rebuild
// them first: `fillSteadyGaps` below.
// Not covered — a HARD KILL (SIGKILL / power loss; also a graceful shutdown whose 5 s tick flush times
// out): the open runs' pending last two readings are lost, so up to ≈ TICK_HEARTBEAT_MS (60 s) of
// "the value held until" is lost per position — the table then says "unknown", not "steady", for that
// time. A reader of "the first 3 rows at/after T" (max-hold's counterfactual) can read a wrong value for
// targets T within ≈ 2 heartbeat intervals (≈ 2 min) before the kill: the skipped readings after T were
// never followed by their two written readings, so the first rows at/after T come from after the
// restart. The old writer (every reading written, flushed every 30 s) lost ≈ 30 s (one unflushed
// buffer). ledger-truth is not affected: its latest row within 30 min is the latest heartbeat, which
// carries the true value of a steady run. The heartbeat interval IS this bound: shorten it to shrink it.
//
// CADENCE. The gap threshold is TICK_GAP_FACTOR × the poll interval the writer was told
// (`tickGapMs(cadenceMs)`): 15 s in production (config pnl.pollIntervalSec 5), 9 s at the code default
// of 3 s. The stored rows do not record which gap the writer used; the startup log line "PnL every Ns"
// is the only trace. A reader that fills with the wrong cadence can insert readings inside a real
// poller pause.

/**
 * Longest time a steady run goes without a written row = the checkpoint interval = what a hard kill can
 * lose ("value held until"). 60 s (was 2.5 min in the first P5 revision) keeps every "gap over 3 min"
 * reader rule valid (≤ 60 s + gapMs between rows of a run, for a poll interval ≤ 10 s).
 */
export const TICK_HEARTBEAT_MS = 60_000;
/** Code-default poller cadence (config pnl.pollIntervalSec default 3 s; production runs 5 s). The stores take the live value from index.js. */
export const TICK_DEFAULT_CADENCE_MS = 3_000;
/** An observation gap = two consecutive readings more than this many poller intervals apart. */
export const TICK_GAP_FACTOR = 3;
/** Gap threshold for a cadence. */
export const tickGapMs = (cadenceMs = TICK_DEFAULT_CADENCE_MS) => TICK_GAP_FACTOR * (cadenceMs > 0 ? cadenceMs : TICK_DEFAULT_CADENCE_MS);

const sameValue = (a, b) => (a == null && b == null) || Object.is(a, b);
const sameValues = (a, b) => a.length === b.length && a.every((v, i) => sameValue(v, b[i]));

/**
 * Per-key run memory.
 *   offer(key, values, tMs, row) → rows to write now, oldest first (0, 1, 2 or 3 rows)
 *   sweepStale(nowMs)             → ends the run of every key not seen for more than gapMs (rows)
 *   endRuns(keys)                 → ends the runs of those keys now (failed batch / overflow) (rows)
 *   endAll()                      → ends every run (shutdown) (rows)
 *   setGapMs(ms), gapMs(), size(), clear() (forget everything, nothing written — tests / restart)
 * `row` is the caller's payload; it is returned untouched when the reading has to be written.
 */
export function createRunDeduper({ heartbeatMs = TICK_HEARTBEAT_MS, gapMs = tickGapMs() } = {}) {
  let gap = gapMs;
  // key -> { lastWritten: { values, t }, ring: [{ values, t, row, written }] (the run's last ≤ 2 readings), lastSeen }
  const runs = new Map();

  function endRunOf(state) {
    const out = [];
    for (const r of state.ring) if (!r.written) { r.written = true; out.push(r.row); }
    return out;
  }
  function start(key, values, t, row) {
    runs.set(key, { lastWritten: { values, t }, ring: [{ values, t, row, written: true }], lastSeen: t });
    return row;
  }

  return {
    offer(key, values, t, row) {
      const out = [];
      let state = runs.get(key);
      // Observation gap (or the clock stepped back): the run ended at its last reading.
      if (state && (t - state.lastSeen > gap || t < state.lastSeen)) {
        out.push(...endRunOf(state));
        runs.delete(key);
        state = null;
      }
      if (!state) { out.push(start(key, values, t, row)); return out; }
      state.lastSeen = t;
      if (!sameValues(values, state.lastWritten.values)) {
        out.push(...endRunOf(state)); // the old run's last two readings, then the change
        out.push(start(key, values, t, row));
        return out;
      }
      const entry = { values, t, row, written: false };
      if (t - state.lastWritten.t >= heartbeatMs) { entry.written = true; state.lastWritten = { values, t }; out.push(row); }
      state.ring.push(entry);
      if (state.ring.length > 2) state.ring.shift();
      return out;
    },
    sweepStale(nowMs) {
      const out = [];
      for (const [k, s] of runs) if (nowMs - s.lastSeen > gap) { out.push(...endRunOf(s)); runs.delete(k); }
      return out;
    },
    endRuns(keys) {
      const out = [];
      for (const k of keys) { const s = runs.get(k); if (s) { out.push(...endRunOf(s)); runs.delete(k); } }
      return out;
    },
    endAll() {
      const out = [];
      for (const s of runs.values()) out.push(...endRunOf(s));
      runs.clear();
      return out;
    },
    setGapMs(ms) { if (ms > 0) gap = ms; },
    gapMs() { return gap; },
    size() { return runs.size; },
    clear() { runs.clear(); },
  };
}

const VALUE_SKIP = new Set(["t", "ts", "filled"]);
function rowValuesEqual(a, b) {
  const ka = Object.keys(a).filter((k) => !VALUE_SKIP.has(k));
  const kb = Object.keys(b).filter((k) => !VALUE_SKIP.has(k));
  return ka.length === kb.length && ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && sameValue(a[k], b[k]));
}

/**
 * Offline helper: rebuild the per-poll readings of one key's stored series (rows `{ t: ms, …values }`,
 * any order; every field other than `t` / `ts` is a value). Between two consecutive rows `a`, `b`
 * with EQUAL values, `1.5 × cadenceMs < b.t − a.t ≤ heartbeatMs + gapMs`, copies of `a` (marked
 * `filled: true`) are inserted every `cadenceMs` — unless `a` is the end of a run, recognised by its
 * predecessor being an equal row within `gapMs` (the writer ends every run with its last two
 * readings, and those are consecutive readings, so what follows such a row is an observation gap).
 * Nothing is inserted across a change or across a spacing longer than one heartbeat + gapMs.
 * Pure; returns a new array sorted by `t`. The count of inserted readings follows `cadenceMs`, not
 * the poller's real (jittered) timing.
 *
 * Exact properties on a series written by this module's writer from a full series with readings at
 * most `gapMs` apart inside a run (no lost batch, no crash): (1) the value in force at every time of
 * the full series equals the full series' value; (2) inserted readings lie only inside runs (between
 * two consecutive readings of the full series at most `gapMs` apart), except
 * inside an observation gap that follows a run of ONE reading whose value the first reading after
 * the gap repeats, with the two at most heartbeatMs + gapMs apart (that case is identical, row for
 * row, to a run of two readings, so no reader can tell them apart); (3) with readings exactly
 * `cadenceMs` apart, the timestamps of the result equal the full series' timestamps, apart from (2).
 * Pass the `gapMs` / `cadenceMs` the writer used (index.js: 3 × pnl.pollIntervalSec). Production polls every
 * 5 s: `fillSteadyGaps(rows, { cadenceMs: 5000 })` (gap 15 s); the code default is 3 s (gap 9 s). The stored
 * rows do not record the cadence — the startup log "PnL every Ns" is the only trace — and a wrong one can
 * insert readings inside a real poller pause.
 */
export function fillSteadyGaps(rows, { heartbeatMs = TICK_HEARTBEAT_MS, cadenceMs = TICK_DEFAULT_CADENCE_MS, gapMs = tickGapMs(cadenceMs) } = {}) {
  const sorted = [...(Array.isArray(rows) ? rows : [])].filter((r) => Number.isFinite(r?.t)).sort((x, y) => x.t - y.t);
  const out = [];
  for (let i = 0; i < sorted.length; i++) {
    const a = sorted[i];
    out.push(a);
    const b = sorted[i + 1];
    if (!b) break;
    const span = b.t - a.t;
    if (!(span > 1.5 * cadenceMs) || span > heartbeatMs + gapMs || !rowValuesEqual(a, b)) continue;
    const p = sorted[i - 1];
    if (p && a.t - p.t <= gapMs && rowValuesEqual(p, a)) continue; // a ends its run: what follows is a gap
    for (let t = a.t + cadenceMs; t < b.t - cadenceMs / 2; t += cadenceMs) out.push({ ...a, t, filled: true });
  }
  return out;
}
