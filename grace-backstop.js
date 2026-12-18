// grace-backstop.js — a deeper stop inside a paused profit grace (2026-12-18, operator: "build
// the -20% stop inside the profit grace"; docs/experiments/grace-backstop-stop.md, met as
// written 2026-12-14).
//
// Leaf module (imports rule-mode.js only). Since 2026-10-17 a profit grace (adoption window or a
// straddle's profit_grace_until) pauses the stop loss, the young-token stop and the first-entry
// probation (profitGraceStopLossMode=paused). The backstop is the one stop that still applies
// there: the evaluator (state.js updatePnlAndCheckExits, step 2b) reads the SAME figure the plain
// stop loss reads — effective_pnl_pct ?? pnl_pct, SOL basis, not suspect — and acts once it is
// at or under graceBackstopStopPct (−20).
//   graceBackstopStopMode  off | shadow (default; absent and any unknown value) | enforce
//                          (operator only: user-config.json; update_config takes off | shadow)
//   graceBackstopStopPct   −20; a finite number in [−60, −5]; anything else → −20 with one
//                          config_warn per process per value (load, hot reload and the evaluator
//                          use this one reader). Operator only too (not an update_config key). The
//                          threshold in force is never tighter than the live stop loss:
//                          min(graceBackstopStopPct, stopLossPct) (effectiveGraceBackstopPct).

import { modeFor } from "./rule-mode.js";

export const GRACE_BACKSTOP_MODES = Object.freeze(["off", "shadow", "enforce"]);
/** What update_config accepts for the mode: enforce is the operator's (user-config.json). */
export const GRACE_BACKSTOP_UPDATE_MODES = Object.freeze(["off", "shadow"]);
export const GRACE_BACKSTOP_DEFAULT_PCT = -20;
export const GRACE_BACKSTOP_MIN_PCT = -60;
export const GRACE_BACKSTOP_MAX_PCT = -5;

/** A strict finite number from a number or a non-blank numeric string, else null. */
function strictNumber(raw) {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
  if (typeof raw === "string" && raw.trim() !== "") { const n = Number(raw); return Number.isFinite(n) ? n : null; }
  return null;
}

/** Is `raw` an accepted graceBackstopStopPct (finite, −60 … −5)? update_config validation uses this. */
export function isValidGraceBackstopPct(raw) {
  const n = strictNumber(raw);
  return n != null && n >= GRACE_BACKSTOP_MIN_PCT && n <= GRACE_BACKSTOP_MAX_PCT;
}

const _warned = new Set();
let _defaultWarn = null;
/** The warning sink used when a call passes none (config.js registers its config_warn logger). */
export function setGraceBackstopWarn(fn) { _defaultWarn = typeof fn === "function" ? fn : null; }

/**
 * The backstop's settings from config.management (or a raw user-config object — config.js load
 * and hot reload go through here too). Mode via rule-mode.js (absent / unknown → shadow).
 * Pct: absent → −20; valid → that number; present but invalid → −20 and one warning per value.
 */
export function graceBackstopConfig(mgmt = {}, { warn = _defaultWarn } = {}) {
  const mode = modeFor("graceBackstopStopMode", mgmt?.graceBackstopStopMode);
  const raw = mgmt?.graceBackstopStopPct;
  let pct = GRACE_BACKSTOP_DEFAULT_PCT;
  if (raw !== undefined) {
    if (isValidGraceBackstopPct(raw)) pct = strictNumber(raw);
    else if (typeof warn === "function") {
      let shown;
      try { shown = typeof raw === "number" ? String(raw) : JSON.stringify(raw); } catch { shown = String(raw); }
      if (shown === undefined) shown = String(raw);
      if (!_warned.has(shown)) {
        _warned.add(shown);
        try { warn(`[GRACE_BACKSTOP] graceBackstopStopPct ${shown} is invalid (a number from ${GRACE_BACKSTOP_MIN_PCT} to ${GRACE_BACKSTOP_MAX_PCT} expected) — using the default ${GRACE_BACKSTOP_DEFAULT_PCT}`); } catch { /* never breaks the reader */ }
      }
    }
  }
  return { mode, pct };
}

const fmt = (v) => Number(v).toFixed(2);

/**
 * Close reason. Prefix "Grace backstop stop" (exit family grace_backstop, matched before
 * "stop loss" in exit-family.js). Never contains "oor", "below", "floor", "above" or "volume"
 * (legacy scans read those as out-of-range / volume-death families).
 */
export function graceBackstopReason(pnlPct, pct, remainingMin) {
  return `Grace backstop stop: PnL ${fmt(pnlPct)}% <= ${pct}% inside the profit grace (stop loss paused; ${Math.ceil(Number(remainingMin) || 0)} min left)`;
}

/**
 * The threshold in force: never tighter than the live stop loss — min(graceBackstopStopPct,
 * stopLossPct) when stopLossPct is a finite negative number, else graceBackstopStopPct.
 */
export function effectiveGraceBackstopPct(pct, stopLossPct) {
  const sl = typeof stopLossPct === "string" && stopLossPct.trim() !== "" ? Number(stopLossPct) : stopLossPct;
  return typeof sl === "number" && Number.isFinite(sl) && sl < 0 ? Math.min(pct, sl) : pct;
}

/** The once-per-grace shadow line. */
export function graceBackstopShadowLine(pair, pnlPct, pct, remainingMin) {
  return `[GRACE_BACKSTOP_SHADOW] would-close ${pair}: PnL ${fmt(pnlPct)}% ≤ ${pct}% inside the profit grace, ${Math.ceil(Number(remainingMin) || 0)} min left (graceBackstopStopMode=shadow)`;
}

/**
 * Advance the record on a qualifying reading (pnl ≤ pct inside a paused grace). Mutates and
 * returns { rec, first, changed }. One record per grace: a reading of a different grace
 * (`graceStartedAt` differs from the stored `grace_started_at`) starts a fresh record (`first`
 * again). `would_fire_count` counts crossings: a qualifying reading that follows a trusted reading
 * above the line (see noteGraceBackstopAbove), not every tick.
 */
export function noteGraceBackstopHit(rec, { pnlPct, pct, mode, graceKind, graceStartedAt, remainingMin, nowIso }) {
  const v = Number(pnlPct);
  if (!rec || typeof rec !== "object" || (rec.grace_started_at ?? null) !== (graceStartedAt ?? null)) {
    return {
      rec: {
        mode, threshold_pct: pct, first_at: nowIso, pnl_pct: v, worst_pnl_pct: v, would_fire_count: 1,
        last_signal_at: null, grace_kind: graceKind ?? null, grace_started_at: graceStartedAt ?? null,
        grace_remaining_min: Math.ceil(Number(remainingMin) || 0), below: true,
      },
      first: true, changed: true,
    };
  }
  let changed = false;
  if (!(Number(rec.worst_pnl_pct) <= v)) { rec.worst_pnl_pct = v; changed = true; }
  if (rec.below !== true) { rec.below = true; rec.would_fire_count = (Number(rec.would_fire_count) || 0) + 1; changed = true; }
  if (rec.mode !== mode) { rec.mode = mode; changed = true; }
  return { rec, first: false, changed };
}

/** A trusted reading above the line while a record exists: the next qualifying one is a new crossing. */
export function noteGraceBackstopAbove(rec) {
  if (rec && typeof rec === "object" && rec.below === true) { rec.below = false; return true; }
  return false;
}

/** The perf record copy (null when nothing happened; the working flag `below` is dropped). */
export function graceBackstopRecordField(tracked) {
  const r = tracked?.grace_backstop;
  if (!r || typeof r !== "object") return null;
  const { below, ...rest } = r; // eslint-disable-line no-unused-vars
  return { ...rest };
}
