/**
 * PnL poller gap measurement (efficiency review Q2, 2026-12-01). Leaf module: no imports.
 * Bookkeeping only — it changes no decision and no timing, is O(1) per poller attempt, and never
 * throws (every entry point is wrapped).
 *
 * Why: since 2026-12-01 the tick table stores poller rows as runs (first reading, 60 s heartbeats,
 * the last two readings of a run), so a gap between poller ROWS no longer shows a poller pause.
 * This measures it where it happens.
 *
 * What is measured: the time between the START of two consecutive poller reads that returned
 * positions — how long the open positions went without a fresh valuation and an exit-rule pass.
 * Start-to-start, not end-to-start: a tick that fires a close keeps the other positions unread for
 * as long as the close runs (≈ 10–20 s), and that time belongs in the gap. A gap above
 * pollGapThresholdMs(pollMs) is recorded with its CAUSE: the guard that refused most of the
 * interval firings in between (the others are listed), or `unknown` when most interval firings
 * never reached the poller at all (the event loop was blocked or the timer ran late — told apart
 * by counting the attempts the poller saw against gap / interval).
 */

/** Gap threshold: max(PNL_POLL_GAP_INTERVALS × the poll interval, PNL_POLL_GAP_MIN_MS). */
export const PNL_POLL_GAP_INTERVALS = 3;
export const PNL_POLL_GAP_MIN_MS = 20_000;
export function pollGapThresholdMs(pollMs) {
  const p = Number(pollMs);
  return Math.max(PNL_POLL_GAP_INTERVALS * (Number.isFinite(p) && p > 0 ? p : 0), PNL_POLL_GAP_MIN_MS);
}

/** Bounded memory: gap records kept for the 24 h window (≤ 4,320 gaps of > 20 s fit in 24 h). */
export const POLL_GAP_MAX_RECORDS = 5000;
const DAY_MS = 24 * 3600_000;

/** Causes in log order, with their names in the log line. */
export const POLL_GAP_CAUSES = [
  ["management_cycle", "management cycle"],
  ["dust_sweep", "dust sweep"], // the management cycle's dust sweep (still under _managementBusy)
  ["health_check", "health check"],
  ["screening_cycle", "screening"],
  ["poll_tick", "previous poller tick or its close"],
  ["discovery", "owner discovery"],
  ["skim_broadcast", "skim send"],
  ["read_failed", "read failed"],
  ["stale_snapshot", "stale snapshot"],
  ["slot_regression", "slot regression"], // C4: the read was behind the last evaluated slot (valuation-slot.js)
  ["unknown", "never reached the poller"],
];
// Causes that exist only when a non-default mode is on (efficiency review Q1: the screening
// cycle's deploy section, screeningPollerMode=enforce). They enter a gap's counts, the log line and
// the stats buckets only once one of them actually refused a tick, so with the mode off every
// line, count object and stats answer is exactly what it was.
export const POLL_GAP_EXTRA_CAUSES = [
  ["screening_deploy", "screening deploy"],
];
const CAUSE_NAME = Object.fromEntries([...POLL_GAP_CAUSES, ...POLL_GAP_EXTRA_CAUSES]);
const CAUSE_KEYS = POLL_GAP_CAUSES.map(([k]) => k);
const EXTRA_KEYS = POLL_GAP_EXTRA_CAUSES.map(([k]) => k);

const emptyBuckets = () => Object.fromEntries(CAUSE_KEYS.map((k) => [k, { count: 0, total_s: 0, max_s: 0 }]));
const bucketFor = (buckets, k) => (buckets[k] ??= { count: 0, total_s: 0, max_s: 0 });
const round1 = (x) => Math.round(x * 10) / 10;

export function createPollGapTracker({ pollMs = 5000, now = Date.now, log = () => {} } = {}) {
  let interval = pollMs;
  let threshold = pollGapThresholdMs(pollMs);
  let lastReadAt = null;
  let refused = Object.create(null); // cause → refused attempts since the last read
  let attempts = 0;
  const sinceStart = emptyBuckets();
  let records = []; // { at, gap_ms, cause } — newest last, ≤ POLL_GAP_MAX_RECORDS, ≤ 24 h
  let recordedTotal = 0;

  const safe = (fn) => (...args) => { try { return fn(...args); } catch { return undefined; } };

  function prune(t) {
    let drop = 0;
    while (drop < records.length && t - records[drop].at > DAY_MS) drop++;
    if (records.length - drop > POLL_GAP_MAX_RECORDS) drop = records.length - POLL_GAP_MAX_RECORDS;
    if (drop > 0) records = records.slice(drop);
  }

  function resetWindow(t) {
    lastReadAt = t;
    refused = Object.create(null);
    attempts = 0;
  }

  /** The guard (or poller-side reason) that kept one interval firing from reading. */
  const noteRefused = safe((cause) => {
    const k = CAUSE_NAME[cause] ? cause : "unknown";
    refused[k] = (refused[k] || 0) + 1;
    attempts++;
  });

  /** Nothing to read (no tracked position): nothing is unread, the reference moves on. */
  const noteIdle = safe(() => { resetWindow(now()); });

  /** A read that returned positions started at `startedAt`. Returns the gap record or null. */
  const noteRead = safe((startedAt = now()) => {
    const t = Number(startedAt);
    if (!Number.isFinite(t)) return null;
    if (lastReadAt == null) { resetWindow(t); return null; }
    const gap = t - lastReadAt;
    let rec = null;
    if (gap > threshold) {
      const counts = Object.fromEntries(CAUSE_KEYS.map((k) => [k, refused[k] || 0]));
      for (const k of EXTRA_KEYS) if (refused[k] > 0) counts[k] = refused[k];
      // interval firings strictly between the two reads that the poller never saw
      const expected = Math.max(0, Math.round(gap / interval) - 1);
      counts.unknown += Math.max(0, expected - attempts);
      let cause = "unknown";
      let best = 0;
      for (const k of [...CAUSE_KEYS, ...EXTRA_KEYS]) if ((counts[k] || 0) > best) { best = counts[k]; cause = k; }
      rec = { at: t, gap_ms: gap, cause, counts };
      const s = bucketFor(sinceStart, cause);
      const gs = gap / 1000;
      s.count++; s.total_s = round1(s.total_s + gs); s.max_s = Math.max(s.max_s, round1(gs));
      records.push({ at: t, gap_ms: gap, cause });
      recordedTotal++;
      prune(t);
      // the cause first (most refused ticks), then every other cause in the fixed order
      const others = [...POLL_GAP_CAUSES, ...POLL_GAP_EXTRA_CAUSES.filter(([k]) => counts[k] > 0)]
        .filter(([k]) => k !== cause).map(([k, name]) => `${name} ${counts[k]}`).join(", ");
      log(`[PNL_POLL_GAP] positions unread for ${Math.round(gs)} s (threshold ${Math.round(threshold / 1000)} s) — ${CAUSE_NAME[cause]} ${counts[cause]} ticks, ${others}`);
    }
    resetWindow(t);
    return rec;
  });

  /** Since process start and over the last 24 h, by cause: { count, total_s, max_s }. */
  const stats = safe(() => {
    const t = now();
    prune(t);
    const last24h = emptyBuckets();
    for (const r of records) {
      const b = bucketFor(last24h, r.cause);
      const gs = r.gap_ms / 1000;
      b.count++; b.total_s = round1(b.total_s + gs); b.max_s = Math.max(b.max_s, round1(gs));
    }
    return {
      threshold_s: threshold / 1000,
      poll_interval_s: interval / 1000,
      gaps_recorded: recordedTotal,
      since_start: JSON.parse(JSON.stringify(sinceStart)),
      last_24h: last24h,
    };
  });

  /** New poll interval (cron jobs restarted): new threshold, and no gap across the restart. */
  const configure = safe(({ pollMs: p } = {}) => {
    if (Number(p) > 0) { interval = Number(p); threshold = pollGapThresholdMs(interval); }
    lastReadAt = null;
    refused = Object.create(null);
    attempts = 0;
  });

  return { noteRefused, noteIdle, noteRead, stats, configure, thresholdMs: () => threshold, recordCount: () => records.length };
}
