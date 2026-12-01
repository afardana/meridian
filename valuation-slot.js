// The PnL poller never evaluates a valuation read older than the last one (efficiency review C4,
// 2026-12-01).
//
// The read-only RPC pool (tools/rpc.js) rotates endpoints on every call, and a `confirmed` read
// on one backend can be a few slots — on a lagging node, much more — behind another. Two
// consecutive valuation reads can therefore go back in time: an older bin and older amounts,
// which the poller would count as a new distinct valuation (it can confirm a peak or an exit
// signal, or clear a pending one).
//
// Every valuation read now records the slot its account data came from (tools/pnl.js: the same
// request as before, only the answer's context slot is kept). This module holds:
//   * the poller's SLOT REGRESSION gate: a read whose `snapshot_slot` is below the highest slot
//     of the last EVALUATED poller read is skipped (index.js `[SLOT_REGRESSION]`) — nothing
//     confirmed, nothing cleared, no tick row; the next read is one poll interval later.
//     Self-healing: the reference resets after REGRESSION_RESET_AFTER_SKIPS (3) consecutive skips
//     or REGRESSION_RESET_AFTER_MS (30 s), so one bogus high slot delays the poller by at most 3
//     ticks / 30 s. A read whose slot is more than one slot per 150 ms + 32 slots above the
//     reference (measured from when the reference was last set) does not move the reference, so a
//     bogus high slot costs no skipped tick after the first reference, even when it repeats. The
//     first reference after a start or a reset is taken as is. Reads without a slot pass untouched and
//     do not move the reference.
//   * telemetry: counters and one rate-limited `[SLOT_STATS]` line.
// Nothing here changes a request: no minContextSlot, no endpoint choice, no pool state.

import { log } from "./logger.js";

export const REGRESSION_RESET_AFTER_SKIPS = 3;
// The reference may rise at most this fast: one slot per REF_RISE_MS_PER_SLOT (faster than the
// chain's ~200 ms slots) plus REF_RISE_SLACK_SLOTS, measured from when the reference was last set.
// A read claiming a slot above that cap (a bogus high slot) is evaluated, but does not move the
// reference, so it costs no later good read a skipped tick.
export const REF_RISE_MS_PER_SLOT = 150;
export const REF_RISE_SLACK_SLOTS = 32;
/** At most one [SLOT_REGRESSION] line per this many ms; the next line says how many were held back. */
export const REGRESSION_LOG_INTERVAL_MS = 10_000;
export const REGRESSION_RESET_AFTER_MS = 30_000;
export const SLOT_SUMMARY_INTERVAL_MS = 10 * 60_000;
/** Histogram buckets (upper bounds, slots) of how far behind a skipped read was. */
export const REGRESSION_BUCKETS = [1, 2, 5, 20, 100];

/** A usable slot number (positive safe integer) or null — never throws. */
export function validSlot(value) {
  if (value == null || value === "" || typeof value === "boolean") return null;
  const n = typeof value === "bigint" ? Number(value) : Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

const bucketLabel = (i) => (i < REGRESSION_BUCKETS.length ? `<=${REGRESSION_BUCKETS[i]}` : `>${REGRESSION_BUCKETS.at(-1)}`);

function emptyStats() {
  return {
    reads_with_slot: 0,        // completed valuation reads that carried a context slot
    reads_without_slot: 0,     // completed valuation reads that did not (test fakes, odd answers)
    slot_mixed_reads: 0,       // a later call of the read answered at a lower slot than the first (recorded only)
    regressions_skipped: 0,    // poller ticks skipped by [SLOT_REGRESSION]
    regression_resets: 0,      // gate references reset after repeated skips
    reference_rises_held: 0,   // evaluated reads whose slot was implausibly far above the reference (reference not moved)
    regression_max_slots: 0,   // the furthest behind a skipped read was, in slots
    regression_slots: Object.fromEntries([...REGRESSION_BUCKETS.map((_, i) => bucketLabel(i)), bucketLabel(REGRESSION_BUCKETS.length)].map((k) => [k, 0])),
    regression_by_endpoint: {}, // keyless endpoint label (helius#k / other#k / unknown) of the skipped read's first call → count
  };
}
const NOISE_KEYS = ["slot_mixed_reads", "regressions_skipped", "regression_resets", "reference_rises_held"];

function createStats({ now, logFn }) {
  let stats = emptyStats();
  let lastLogAt = 0;
  let lastLogged = null;
  const snapshot = () => ({
    ...stats,
    regression_slots: { ...stats.regression_slots },
    regression_by_endpoint: { ...stats.regression_by_endpoint },
  });
  function maybeSummary() {
    try {
      const t = now();
      if (t - lastLogAt < SLOT_SUMMARY_INTERVAL_MS) return;
      const base = lastLogged || emptyStats();
      if (!NOISE_KEYS.some((k) => stats[k] !== base[k])) return;
      const d = (k) => stats[k] - base[k];
      const hist = Object.entries(stats.regression_slots)
        .map(([k, n]) => [k, n - (base.regression_slots[k] || 0)])
        .filter(([, n]) => n > 0)
        .map(([k, n]) => `${k}:${n}`)
        .join(" ");
      const byEp = Object.entries(stats.regression_by_endpoint)
        .map(([k, n]) => [k, n - (base.regression_by_endpoint[k] || 0)])
        .filter(([, n]) => n > 0)
        .map(([k, n]) => `${k} ${n}`)
        .join(", ");
      logFn("pnl_rpc", `[SLOT_STATS] since last summary: ${d("reads_with_slot")} valuation reads with a slot, `
        + `${d("slot_mixed_reads")} with a later call at a lower slot (recorded only), `
        + `${d("regressions_skipped")} poller ticks skipped [SLOT_REGRESSION]${hist ? ` (slots behind ${hist}; max ever ${stats.regression_max_slots})` : ""}`
        + `${byEp ? ` — answered by ${byEp}` : ""}, reference resets ${d("regression_resets")}, implausibly high slots not taken as reference ${d("reference_rises_held")}`);
      lastLogAt = t;
      lastLogged = snapshot();
    } catch { /* telemetry only */ }
  }
  return { get: () => stats, snapshot, maybeSummary, reset() { stats = emptyStats(); lastLogAt = 0; lastLogged = null; } };
}

/**
 * The poller's regression gate. `check(result)` before evaluating a read; `noteEvaluated(result)`
 * once it is evaluated. Never throws.
 */
export function createSlotRegressionGuard({ now = Date.now, stats = null } = {}) {
  let ref = null; // highest slot of an evaluated read (rise capped)
  let refAt = null; // when ref was last set
  let skipStreak = 0;
  let skipSince = null;
  let logAt = null; // [SLOT_REGRESSION] rate limit
  let logSuppressed = 0;
  return {
    check(result) {
      try {
        const slot = validSlot(result?.snapshot_slot);
        if (slot == null || ref == null || slot >= ref) return { skip: false, slot };
        const t = now();
        if (skipSince == null) skipSince = t;
        if (skipStreak + 1 > REGRESSION_RESET_AFTER_SKIPS || t - skipSince >= REGRESSION_RESET_AFTER_MS) {
          const reference = ref;
          const skipped = skipStreak;
          const span = Math.round((t - skipSince) / 1000);
          ref = null;
          refAt = null;
          skipStreak = 0;
          skipSince = null;
          if (stats) { stats.get().regression_resets++; stats.maybeSummary(); }
          return { skip: false, slot, reset: true, reference, skipped, span_s: span };
        }
        skipStreak++;
        if (stats) {
          const s = stats.get();
          const behind = ref - slot;
          s.regressions_skipped++;
          s.regression_max_slots = Math.max(s.regression_max_slots, behind);
          let i = REGRESSION_BUCKETS.findIndex((b) => behind <= b);
          if (i < 0) i = REGRESSION_BUCKETS.length;
          s.regression_slots[bucketLabel(i)]++;
          const ep = typeof result?.slot_endpoint === "string" && /^(helius|other)#\d+$/.test(result.slot_endpoint) ? result.slot_endpoint : "unknown";
          s.regression_by_endpoint[ep] = (s.regression_by_endpoint[ep] || 0) + 1;
          stats.maybeSummary();
        }
        return { skip: true, slot, reference: ref };
      } catch {
        return { skip: false, slot: null };
      }
    },
    noteEvaluated(result) {
      try {
        const slot = validSlot(result?.snapshot_slot_max) ?? validSlot(result?.snapshot_slot);
        if (slot == null) return;
        const t = now();
        if (ref == null || refAt == null) {
          ref = slot; // the first reference after a start or a reset is taken as is
          refAt = t;
        } else if (slot > ref) {
          const cap = ref + Math.ceil(Math.max(0, t - refAt) / REF_RISE_MS_PER_SLOT) + REF_RISE_SLACK_SLOTS;
          if (slot <= cap) {
            ref = slot;
            refAt = t;
          } else if (stats) {
            // Implausibly far ahead (a bogus or far-ahead answer): the read is evaluated, but the
            // reference does not move — neither to the slot nor to the cap. Raising it to the cap
            // would still put it up to ~40–55 slots ahead of the chain (and compound when bogus
            // answers repeat), skipping the next good reads. refAt stays, so the cap keeps growing
            // with time and a genuine rise is accepted by a later read.
            stats.get().reference_rises_held++;
          }
        }
        skipStreak = 0;
        skipSince = null;
      } catch { /* never throws */ }
    },
    reference: () => ref,
    /** Rate limit for the [SLOT_REGRESSION] line: { log, suppressed } — suppressed = lines held back since the last one. */
    logBudget() {
      try {
        const t = now();
        if (logAt != null && t - logAt < REGRESSION_LOG_INTERVAL_MS) { logSuppressed++; return { log: false, suppressed: 0 }; }
        const suppressed = logSuppressed;
        logAt = t;
        logSuppressed = 0;
        return { log: true, suppressed };
      } catch { return { log: false, suppressed: 0 }; }
    },
    reset() { ref = null; refAt = null; skipStreak = 0; skipSince = null; logAt = null; logSuppressed = 0; },
  };
}

// ─── Process singletons ──────────────────────────────────────────────────────
let _clockForTests = null;
const processNow = () => (_clockForTests ? _clockForTests() : Date.now());
/** Tests only: drive the process singletons' clock (null = Date.now). */
export function setValuationSlotClockForTests(fn) { _clockForTests = typeof fn === "function" ? fn : null; }
let _logForTests = null;
const processLog = (...a) => (_logForTests ? _logForTests(...a) : log(...a));
/** Tests only: route the [SLOT_STATS] line elsewhere (null = the logger). */
export function setValuationSlotLogForTests(fn) { _logForTests = typeof fn === "function" ? fn : null; }
const _stats = createStats({ now: processNow, logFn: processLog });
export const pollerSlotGuard = createSlotRegressionGuard({ now: processNow, stats: _stats });

/** A completed valuation read (tools/pnl.js): counts only. Never throws. */
export function noteValuationRead(facts) {
  try {
    const s = _stats.get();
    if (validSlot(facts?.snapshot_slot) != null) s.reads_with_slot++;
    else s.reads_without_slot++;
    if (facts?.slot_mixed === true) s.slot_mixed_reads++;
    _stats.maybeSummary();
  } catch { /* telemetry only */ }
}

/** Counters, for diagnostics and tests. */
export function getValuationSlotStats() {
  return { ..._stats.snapshot(), reference: pollerSlotGuard.reference() };
}
/** Tests only. */
export function resetValuationSlotForTests() { _stats.reset(); pollerSlotGuard.reset(); }

/**
 * The PnL poller's slot gate (index.js): true = skip this tick (logged) — nothing is confirmed,
 * nothing is cleared, no tick row. A read without a slot passes untouched. A `slot_mixed` read is
 * judged by its lowest slot like any other. A read that passes becomes the reference.
 */
export function pollerSlotGate(result, { guard = pollerSlotGuard, logFn = log } = {}) {
  const c = guard.check(result);
  const say = (line) => {
    try {
      const b = typeof guard.logBudget === "function" ? guard.logBudget() : { log: true, suppressed: 0 };
      if (!b.log) return;
      logFn("pnl_warn", b.suppressed > 0 ? `${line} (${b.suppressed} [SLOT_REGRESSION] line(s) held back in the last ${REGRESSION_LOG_INTERVAL_MS / 1000} s)` : line);
    } catch { /* logging only */ }
  };
  if (c.skip) {
    say(`[SLOT_REGRESSION] poller read at slot ${c.slot} is behind the last evaluated slot ${c.reference}${result?.slot_mixed === true ? " (slots mixed)" : ""} — tick skipped`);
    return true;
  }
  if (c.reset) {
    say(`[SLOT_REGRESSION] reference slot ${c.reference} reset after ${c.skipped} skipped tick(s) over ${c.span_s} s — evaluating the read at slot ${c.slot}`);
  }
  guard.noteEvaluated(result);
  return false;
}
