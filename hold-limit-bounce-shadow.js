/**
 * Hold-limit bounce exit — LOG ONLY (2026-11-29, operator: "Log only trial for the bounce
 * execution."; docs/experiments/hold-limit-bounce-exit.md, "Shadow stage (forward capture)",
 * registered before any forward record existed).
 *
 * Claim under test: when the thin-pool hold limit's proof completes (PnL at or under −25 % for
 * 60 s on a held thin-pool position), waiting for the first bounce before closing ends with more
 * SOL than closing on the proving reading. Nothing here closes, delays or stamps anything: the
 * live rule decides and acts exactly as before; this module only simulates the variant.
 *
 * The simulated rule (the replay's primary variant, exactly as registered):
 *   - fire: the proof reading — t_f, PnL_f (the limit's own figure), active bin b_f;
 *   - track the lowest active bin since the fire;
 *   - close on the first reading where the price is ≥ 5 % above that low, in bins
 *     ceil(5 / (bin step / 100)) (bin step 100 → 5 bins, 80 → 7, 125 → 4) — `bounce`;
 *   - or on the first reading at or after t_f + 30 min — `time`;
 *   - or at once on a reading with PnL ≤ PnL_f − 15 pp — `floor`;
 *   - pool readings only (after a live close at the fire): a reading at or inside the closed
 *     position's range ends it as `in_range`, valued at the range's lower edge (conservative);
 *     the fill is that same figure (no latency is applied to the capped value).
 * Pool readings (live close at the fire) are valued as (100 + PnL_f) × P ÷ P_f − 100 with
 * P ÷ P_f = (1 + binStep/1e4)^(bin − b_f), the bin capped at the range's lower edge.
 *
 * Fill latency: `pnl_fill` (the graded figure) is the first reading at least 10 s AFTER the
 * reading that triggered the simulated close; none within 60 s → the trigger's own figure with
 * `fill_late: true`. `pnl_trigger` is kept too.
 * Other ends (Δ = 0, counted): `closed` (the position was closed by something else before an
 * end), `unresolved` (no reading for 3 min, a restart of the follower, a hold release, a capital
 * change or a re-range while held, the follower limit). Reason kept in `end_reason`.
 *
 * Leaf module: rule-mode.js and exit-family.js only (no state.js / index.js / tools import).
 */
import { modeFor } from "./rule-mode.js";
import { exitFamilyFromReason } from "./exit-family.js";

export const BOUNCE_PCT = 5;
export const BOUNCE_TIME_LIMIT_MS = 30 * 60_000;
export const BOUNCE_FLOOR_PP = 15;
export const BOUNCE_FILL_DELAY_MS = 10_000;
export const BOUNCE_FILL_MAX_WAIT_MS = 60_000;
export const BOUNCE_GAP_MS = 3 * 60_000;
/** Two readings closer than this are one (the poller and the limit see the same tick). */
export const BOUNCE_MIN_SPACING_MS = 1_000;
/** state.js persists a reading that changed only the counters at most this often. */
export const BOUNCE_SAVE_EVERY_MS = 60_000;
/** Follower (hold-limit-bounce-follower.js): pool readings after a live close at the fire. */
export const BOUNCE_FOLLOWER_INTERVAL_MS = 10_000;
export const BOUNCE_FOLLOWER_FIRST_DELAY_MS = 1_000;
export const BOUNCE_FOLLOWER_MAX_MS = 31 * 60_000;
export const BOUNCE_FOLLOWER_MAX_CONCURRENT = 3;
export const BOUNCE_FOLLOWER_READ_TIMEOUT_MS = 5_000;
/** The follower takes no pool reading during this long after its own start: our own exit swap
 * sells the remainder into the same pool right after the close and would fake a dip and a bounce. */
export const BOUNCE_FOLLOWER_SETTLE_MS = 60_000;
/** A follower that starts more than this long after the fire ends `unresolved` ("late start"). */
export const BOUNCE_FOLLOWER_LATE_START_MS = 3 * 60_000;
/** Ends that carry no simulated close (Δ = 0 in the grade). */
export const BOUNCE_NO_CLOSE_ENDS = Object.freeze(["closed", "unresolved"]);
/** Accepted values of the mode key as stored (config.js keeps "enforce" so it can be logged once). */
export const HOLD_LIMIT_BOUNCE_STORED_MODES = Object.freeze(["off", "shadow", "enforce"]);

/** { mode: off | shadow (no enforce exists: "enforce" and unknown read as shadow), enforceRequested }. */
export function holdLimitBounceConfig(mgmt = {}) {
  const raw = mgmt?.holdLimitBounceMode;
  return { mode: modeFor("holdLimitBounceMode", raw), enforceRequested: raw === "enforce" };
}

const fin = (v) => (v == null || v === "" ? null : Number.isFinite(Number(v)) ? Number(v) : null);
const round4 = (v) => (v == null ? null : Math.round(Number(v) * 1e4) / 1e4);
/** ISO time, or null for a non-finite / invalid date (a corrupt stored time must never throw). */
const iso = (ms) => { const d = new Date(ms); return Number.isFinite(d.getTime()) ? d.toISOString() : null; };
const msOf = (v) => (typeof v === "number" ? v : Date.parse(v));

/** Bins for a 5 % bounce at this bin step (bps): ceil(5 / (binStep / 100)); null when unknown. */
export function bounceBinsFor(binStep, pct = BOUNCE_PCT) {
  const bs = fin(binStep);
  if (!(bs > 0)) return null;
  return Math.max(1, Math.ceil((pct * 100) / bs - 1e-9));
}

/** The fire state, or null when the fire cannot be simulated (no bin, no bin step, no PnL). */
export function startBounceShadow({ at, pnl_f, bin_f, bin_step, capital_sol = null, lower_bin = null } = {}) {
  const t = fin(at), pnl = fin(pnl_f), bin = fin(bin_f), bs = fin(bin_step);
  if (t == null || pnl == null || bin == null || !(bs > 0)) return null;
  return {
    version: 1,
    fired_at: iso(t),
    pnl_f: round4(pnl),
    bin_f: bin,
    capital_sol: fin(capital_sol),
    bin_step: bs,
    bounce_bins: bounceBinsFor(bs),
    lower_bin: fin(lower_bin),
    live_closed: false,
    low_bin: bin,
    ended_by: null,
    end_reason: null,
    trigger_at: null,
    pnl_trigger: null,
    trigger_bin: null,
    fill_at: null,
    pnl_fill: null,
    fill_late: false,
    wait_s: null,
    source: "own",
    readings: 1,
    sim_last_at: t,
  };
}

export function isBounceShadowFinished(st) {
  if (!st || typeof st !== "object") return false;
  return BOUNCE_NO_CLOSE_ENDS.includes(st.ended_by) || st.pnl_fill != null;
}
export function isBounceShadowOpen(st) {
  return !!st && typeof st === "object" && st.fired_at != null && !isBounceShadowFinished(st);
}
const triggerPending = (st) => st.trigger_at != null && st.pnl_fill == null;

/** PnL of a pool reading: the bin capped at the range's lower edge. */
export function poolReadingPnl(st, bin) {
  const b = fin(bin), lower = fin(st?.lower_bin), bs = fin(st?.bin_step), b0 = fin(st?.bin_f), p0 = fin(st?.pnl_f);
  if (b == null || !(bs > 0) || b0 == null || p0 == null) return null;
  const capped = lower != null ? Math.min(b, lower) : b;
  return round4((100 + p0) * Math.pow(1 + bs / 1e4, capped - b0) - 100);
}

function fillWith(st, pnl, at, late) {
  return { ...st, pnl_fill: round4(pnl), fill_at: iso(at), fill_late: late === true };
}
function trigger(st, endedBy, pnl, bin, at) {
  return { ...st, ended_by: endedBy, trigger_at: iso(at), pnl_trigger: round4(pnl), trigger_bin: bin, wait_s: Math.round((at - msOf(st.fired_at)) / 1000) };
}

/**
 * Forced end of an open simulation (hold release, capital change, re-range, shutdown, another
 * rule's close, follower limit, …): `endedBy` (closed | unresolved) with the reason and NO fill —
 * also when a simulated close had triggered and was still waiting for its fill (its trigger
 * fields are kept for the record; it counts as Δ 0). `fill_late` is only the registered case
 * (expireBounceShadow: no reading within 60 s after the trigger).
 */
export function endBounceShadow(st, endedBy, reason, nowMs = Date.now()) {
  if (!isBounceShadowOpen(st)) return st;
  const waiting = triggerPending(st);
  return {
    ...st,
    ended_by: BOUNCE_NO_CLOSE_ENDS.includes(endedBy) ? endedBy : "unresolved",
    end_reason: waiting ? `${reason ?? "ended"} (a ${st.ended_by} trigger was waiting for its fill)` : (reason ?? null),
    pnl_fill: null, fill_at: null, fill_late: false,
    wait_s: Math.round((nowMs - msOf(st.fired_at)) / 1000),
  };
}

/**
 * Time-based ends with no new reading: a triggered close whose fill window passed (60 s) takes
 * the trigger figure (`fill_late`); otherwise no reading for 3 min → `unresolved`.
 * Returns { state, finished }.
 */
export function expireBounceShadow(st, nowMs, lastError = null) {
  if (!isBounceShadowOpen(st)) return { state: st, finished: isBounceShadowFinished(st) };
  if (triggerPending(st)) {
    if (nowMs - msOf(st.trigger_at) > BOUNCE_FILL_MAX_WAIT_MS) return { state: fillWith(st, st.pnl_trigger, msOf(st.trigger_at), true), finished: true };
    return { state: st, finished: false };
  }
  if (nowMs - Number(st.sim_last_at) > BOUNCE_GAP_MS) {
    return { state: endBounceShadow(st, "unresolved", `no reading for 3 min${lastError ? ` (${lastError})` : ""}`, nowMs), finished: true };
  }
  return { state: st, finished: false };
}

/**
 * Feed one reading. `reading` = { pnl_pct?, bin, at?, source: "own" | "pool" } (own readings
 * carry the limit's PnL figure; a pool reading is valued from its bin). `params` may override the
 * registered constants for tests ({ bouncePct, timeLimitMs, floorPp }). Pure.
 * Returns { state, changed (a material change: low, trigger, fill, end), finished, event }.
 * A reading that only moves the counters returns changed: false with the new state.
 */
export function advanceBounceShadow(st, reading, params = {}, nowMs = Date.now()) {
  const none = (event) => ({ state: st, changed: false, finished: isBounceShadowFinished(st), event });
  if (!isBounceShadowOpen(st)) return none(null);
  const at = fin(reading?.at) ?? nowMs;
  const bin = fin(reading?.bin);
  if (bin == null) return none("unusable");
  const pool = reading?.source === "pool";
  const pnl = pool ? poolReadingPnl(st, bin) : fin(reading?.pnl_pct);
  if (pnl == null) return none("unusable");
  if (at - Number(st.sim_last_at) < BOUNCE_MIN_SPACING_MS) return none("duplicate");

  // Ends that were due before this reading arrived.
  const ex = expireBounceShadow(st, at);
  if (ex.finished) return { state: ex.state, changed: true, finished: true, event: triggerPending(st) ? "fill_late" : "unresolved" };

  let next = { ...st, readings: (Number(st.readings) || 0) + 1, sim_last_at: at, ...(pool ? { source: "pool" } : {}) };
  if (triggerPending(st)) {
    if (at - msOf(st.trigger_at) >= BOUNCE_FILL_DELAY_MS) return { state: fillWith(next, pnl, at, false), changed: true, finished: true, event: "fill" };
    return { state: next, changed: false, finished: false, event: "awaiting_fill" };
  }
  const lower = fin(st.lower_bin);
  if (pool && lower != null && bin >= lower) {
    const t = trigger(next, "in_range", pnl, bin, at);
    return { state: fillWith(t, pnl, at, false), changed: true, finished: true, event: "in_range" };
  }
  let changed = false;
  // The follower starts the low afresh (low_bin null) from its first reading after the settle window.
  if (fin(next.low_bin) == null || bin < Number(next.low_bin)) { next.low_bin = bin; changed = true; }
  const floorPp = fin(params.floorPp) ?? BOUNCE_FLOOR_PP;
  const timeLimitMs = fin(params.timeLimitMs) ?? BOUNCE_TIME_LIMIT_MS;
  const bounceBins = fin(params.bouncePct) != null ? bounceBinsFor(st.bin_step, Number(params.bouncePct)) : Number(st.bounce_bins);
  let endedBy = null;
  if (pnl <= Number(st.pnl_f) - floorPp) endedBy = "floor";
  else if (bounceBins > 0 && bin >= Number(next.low_bin) + bounceBins) endedBy = "bounce";
  else if (at - msOf(st.fired_at) >= timeLimitMs) endedBy = "time";
  if (endedBy) return { state: trigger(next, endedBy, pnl, bin, at), changed: true, finished: false, event: "trigger" };
  return { state: next, changed, finished: false, event: changed ? "low" : "reading" };
}

/** Δ◎ of a finished simulation: (pnl_fill − pnl_f) / 100 × capital_sol; 0 without a fill. */
export function bounceShadowDeltaSol(st) {
  const f = fin(st?.pnl_fill), p0 = fin(st?.pnl_f), c = fin(st?.capital_sol);
  if (f == null || p0 == null || c == null) return 0;
  return ((f - p0) / 100) * c;
}

/** The perf-record shape (registration + fill_late + end_reason). */
export function bounceShadowRecord(st) {
  if (!st || typeof st !== "object" || st.fired_at == null) return null;
  return {
    fired_at: st.fired_at,
    pnl_f: st.pnl_f ?? null,
    bin_f: st.bin_f ?? null,
    capital_sol: st.capital_sol ?? null,
    live_closed: st.live_closed === true,
    low_bin: st.low_bin ?? null,
    ended_by: st.ended_by ?? null,
    trigger_at: st.trigger_at ?? null,
    pnl_trigger: st.pnl_trigger ?? null,
    fill_at: st.fill_at ?? null,
    pnl_fill: st.pnl_fill ?? null,
    wait_s: st.wait_s ?? null,
    source: st.source ?? "own",
    readings: Number(st.readings) || 0,
    fill_late: st.fill_late === true,
    end_reason: st.end_reason ?? null,
  };
}

/**
 * The perf-record field at close time (perf-record.js buildPerfRecord). No fire → null. A
 * finished simulation → its record. An open one: closed BY the thin-pool hold limit → the live
 * close at the fire (`live_closed`, source pool; the follower amends the record when it ends);
 * closed by anything else → `closed`.
 */
export function holdLimitBounceRecordField(tracked, closeReason, nowMs = Date.now()) {
  const st = tracked?.hold_limit_bounce_shadow;
  if (!st || typeof st !== "object" || st.fired_at == null) return null;
  if (isBounceShadowFinished(st)) return bounceShadowRecord(st);
  const family = exitFamilyFromReason(closeReason);
  if (family === "hold_limit") return bounceShadowRecord({ ...st, live_closed: true, source: "pool" });
  return bounceShadowRecord(endBounceShadow(st, "closed", `closed by ${family}`, nowMs));
}

const pct = (v) => `${Number(v).toFixed(2)}%`;
const END_LABEL = { bounce: "bounce", time: "time limit", floor: "hard floor", in_range: "range re-entry (valued at the range's lower edge)" };

export function bounceShadowFireLine(pair, st, mode = "shadow") {
  return `[HOLD_LIMIT_BOUNCE_SHADOW] ${pair}: hold-limit proof at pnl ${pct(st.pnl_f)} (bin ${st.bin_f}) — simulating a close on the first ${BOUNCE_PCT}% bounce (≤ ${BOUNCE_TIME_LIMIT_MS / 60_000} min, floor ${pct(Number(st.pnl_f) - BOUNCE_FLOOR_PP)}) (holdLimitBounceMode=${mode})`;
}

export function bounceShadowEndLine(pair, st) {
  const d = bounceShadowDeltaSol(st);
  const dTxt = `Δ ◎${d >= 0 ? "+" : "−"}${Math.abs(d).toFixed(4)}`;
  if (BOUNCE_NO_CLOSE_ENDS.includes(st.ended_by)) {
    return `[HOLD_LIMIT_BOUNCE_SHADOW] ${pair}: simulation ended ${st.ended_by} (${st.end_reason || "no reason"}) after ${st.wait_s ?? "?"}s, before a simulated close — ${dTxt} (counted as 0)`;
  }
  const fillGap = st.fill_at && st.trigger_at ? Math.round((msOf(st.fill_at) - msOf(st.trigger_at)) / 1000) : null;
  const fill = st.fill_late ? `fill ${pct(st.pnl_fill)}: no reading within 60 s, the trigger's figure` : `fill ${pct(st.pnl_fill)} ${fillGap ?? "?"} s later`;
  return `[HOLD_LIMIT_BOUNCE_SHADOW] ${pair}: would have closed on ${END_LABEL[st.ended_by] || st.ended_by} after ${st.wait_s ?? "?"}s at pnl ${pct(st.pnl_trigger)} (${fill}) vs ${pct(st.pnl_f)} at the proof — ${dTxt}`;
}
