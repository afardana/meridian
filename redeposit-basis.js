/**
 * Same-position round trip in Meteora's deposit totals (2026-12-06, redepositBasisMode).
 *
 * A position's PnL % is pnl_sol / basis. tools/pnl.js pnlPctBasisSol puts the basis on the tracked
 * capital (`amount_sol`) only for a RE-RANGED position (straddle_count / rebalance_count /
 * in_place_rerange_count > 0, Meteora's deposits above the capital); everything else is measured
 * on Meteora's GROSS `allTimeDeposits.total.sol`. A Meteora-UI "Rebalance" that keeps exactly the
 * same bin range withdraws the whole position and re-deposits it in one slot: the range does not
 * change, so nothing counts it, while Meteora's gross deposits roughly double — the live percent
 * becomes about half the real one. EET-SOL FM34tCS1 (operator, ◎3.0, range −653..−584 unchanged)
 * 2026-12-05 23:31:23Z: RebalanceLiquidity OUT ≈ ◎2.77 + zap IN ≈ ◎2.77 in one slot; Meteora
 * afterwards: deposits ◎3.00 → ◎5.77, withdrawals 0 → ≈ ◎2.77 in the same refresh. Final pnl_sol
 * −1.6785: live −29.09 % (on 5.77), real −55.95 % (on 3.0).
 *
 * This module decides, from two successive readings of Meteora's totals, whether the step is
 * such a round trip (withdraw and re-deposit of the same position):
 *   deposits AND withdrawals both grew, |ΔD − ΔW| ≤ max(◎0.02, 5 % of capital) and
 *   min(ΔD, ΔW) ≥ max(◎0.05, 20 % of capital).
 * Never a round trip: ΔD only (a top-up), ΔW only (a withdrawal), fee claims (allTimeFees, not
 * in these totals), anything while a bot flow is pending (the bot's own straddle stages count
 * through straddle_count / in_place_rerange_count), no earlier totals (first sight only seeds),
 * non-finite totals (ignored) or totals that went DOWN (re-seed).
 * Split index: Meteora can book the two halves in different refreshes. A one-sided step of at
 * least the minimum opens a half ({ base, at, capital_sol }); a later refresh within
 * REDEPOSIT_SPLIT_WINDOW_MS whose CUMULATIVE step from that base is a round trip counts it.
 * During the open half the existing external-capital reconciler may already have moved
 * `amount_sol` up (it sees Meteora's net ◎5.77 vs ◎3.0) and moves it back when the second half
 * arrives — exactly as before this module; nothing here changes the reconciler.
 *
 * Leaf module (imports only rule-mode.js). Pure: no state, no I/O.
 */
import { modeFor } from "./rule-mode.js";

export const REDEPOSIT_TOL_MIN_SOL = 0.02;
export const REDEPOSIT_TOL_FRAC = 0.05;
export const REDEPOSIT_MIN_SOL = 0.05;
export const REDEPOSIT_MIN_FRAC = 0.2;
export const REDEPOSIT_SPLIT_WINDOW_MS = 15 * 60_000;
export const REDEPOSIT_EVENTS_KEPT = 3;
/** A total that moved down by less than this is rounding, not a decrease. */
const EPS = 1e-6;
const BOUND_EPS = 1e-9;

const num = (v) => (v != null && typeof v !== "boolean" && v !== "" && Number.isFinite(Number(v)) ? Number(v) : null);
const r6 = (v) => Math.round(Number(v) * 1e6) / 1e6;

/** off | shadow | enforce; absent → shadow, unknown → shadow (rule-mode.js). */
export function redepositBasisMode(mgmt = {}) {
  return modeFor("redepositBasisMode", mgmt?.redepositBasisMode);
}

/** Re-ranged by the counters that existed before this module (straddle / UI re-range / in-place). */
export function reRangedByOtherCounters(tracked) {
  return Number(tracked?.straddle_count) > 0 || Number(tracked?.rebalance_count) > 0 || Number(tracked?.in_place_rerange_count) > 0;
}

/**
 * THE "re-ranged" test of every percent-basis site (tools/pnl.js pnlPctBasisSol, capital-rebase.js
 * rowPctBaseSol, state.js applyAdoptionBasis). A counted re-deposit joins it only in enforce.
 */
export function reRangedForPctBasis(tracked, mode = "shadow") {
  if (reRangedByOtherCounters(tracked)) return true;
  return mode === "enforce" && Number(tracked?.redeposit_count) > 0;
}

/** The percent basis (SOL): the capital for a re-ranged position with deposits above it, else the deposits. */
export function pctBasisSol(tracked, depositsSol, mode = "shadow") {
  const capital = Number(tracked?.amount_sol);
  const dep = Number(depositsSol);
  if (reRangedForPctBasis(tracked, mode) && capital > 0 && dep > capital) return capital;
  return dep;
}

/** Does the redeposit term (and only it) move the basis on this reading? */
export function redepositMovesBasis(tracked, depositsSol, mode) {
  if (mode !== "enforce" || !(Number(tracked?.redeposit_count) > 0) || reRangedByOtherCounters(tracked)) return false;
  const capital = Number(tracked?.amount_sol);
  const dep = Number(depositsSol);
  return capital > 0 && dep > capital;
}

/** Round-trip thresholds for a capital. */
export function redepositThresholds(capitalSol) {
  const cap = Number(capitalSol);
  return {
    tol: Math.max(REDEPOSIT_TOL_MIN_SOL, REDEPOSIT_TOL_FRAC * cap),
    min: Math.max(REDEPOSIT_MIN_SOL, REDEPOSIT_MIN_FRAC * cap),
  };
}

/** Is a step (ΔD, ΔW) a round trip on this capital? */
export function isRoundTripStep(dD, dW, capitalSol) {
  const cap = Number(capitalSol);
  if (!(cap > 0) || !Number.isFinite(dD) || !Number.isFinite(dW)) return false;
  const { tol, min } = redepositThresholds(cap);
  // BOUND_EPS: a step exactly at a bound is inside it (SOL differences are not exact in binary).
  return Math.min(dD, dW) >= min - BOUND_EPS && Math.abs(dD - dW) <= tol + BOUND_EPS;
}

function okTotals(t) {
  if (!t || typeof t !== "object") return null;
  const d = num(t.deposits_sol), w = num(t.withdrawals_sol);
  return d != null && w != null && d >= 0 && w >= 0 ? { d, w } : null;
}

/**
 * One refresh of Meteora's totals. Pure.
 * @param seen     the stored `meteora_flow_seen` ({ deposits_sol, withdrawals_sol, at, open_half? }) or null
 * @param totals   { deposits_sol, withdrawals_sol } of this reading
 * @returns {{ action, seen, counted, reason? }}
 *   action: skip (totals unusable — keep `seen`) | none (unchanged — no write) | seed | reseed |
 *           track (small or non-matching change) | open_half | count
 *   seen:   the new `meteora_flow_seen` to store, or null for "no write"
 *   counted: { d_deposits, d_withdrawals, deposits_after, withdrawals_after, split, opened_at } on count
 */
export function classifyMeteoraFlowStep(seen, totals, { capitalSol = null, flowPending = false, nowMs = Date.now() } = {}) {
  const at = new Date(nowMs).toISOString();
  const t = okTotals(totals);
  if (!t) return { action: "skip", seen: null, counted: null, reason: "totals not finite / negative" };
  const fresh = { deposits_sol: r6(t.d), withdrawals_sol: r6(t.w), at };
  const prev = okTotals(seen);
  if (!prev) return { action: "seed", seen: fresh, counted: null, reason: "first sight" };
  const dD = t.d - prev.d, dW = t.w - prev.w;
  const openRaw = seen?.open_half && typeof seen.open_half === "object" ? seen.open_half : null;
  const openAt = openRaw ? Date.parse(openRaw.at) : NaN;
  const open = openRaw && okTotals(openRaw.base) && Number.isFinite(openAt) && nowMs - openAt >= 0 && nowMs - openAt <= REDEPOSIT_SPLIT_WINDOW_MS ? openRaw : null;
  if (Math.abs(dD) <= EPS && Math.abs(dW) <= EPS) {
    // Unchanged. An expired open half is dropped (one write); otherwise nothing to store.
    if (openRaw && !open) return { action: "track", seen: { ...fresh, at: seen.at ?? at }, counted: null, reason: "open half expired" };
    return { action: "none", seen: null, counted: null };
  }
  if (flowPending) return { action: "reseed", seen: fresh, counted: null, reason: "bot flow pending" };
  if (dD < -EPS || dW < -EPS) return { action: "reseed", seen: fresh, counted: null, reason: "totals decreased" };
  const cap = num(capitalSol);
  if (!(cap > 0)) return { action: "reseed", seen: fresh, counted: null, reason: "capital unknown" };
  if (isRoundTripStep(dD, dW, cap)) {
    return { action: "count", seen: fresh, counted: { d_deposits: r6(dD), d_withdrawals: r6(dW), deposits_before: r6(prev.d), deposits_after: r6(t.d), withdrawals_after: r6(t.w), split: false, opened_at: null } };
  }
  if (open) {
    const base = okTotals(open.base);
    const cD = t.d - base.d, cW = t.w - base.w;
    const openCap = num(open.capital_sol) > 0 ? num(open.capital_sol) : cap;
    if (isRoundTripStep(cD, cW, openCap)) {
      return { action: "count", seen: fresh, counted: { d_deposits: r6(cD), d_withdrawals: r6(cW), deposits_before: r6(base.d), deposits_after: r6(t.d), withdrawals_after: r6(t.w), split: true, opened_at: open.at } };
    }
    return { action: "track", seen: { ...fresh, open_half: open }, counted: null, reason: "open half kept" };
  }
  const { min } = redepositThresholds(cap);
  if (Math.max(dD, dW) >= min - BOUND_EPS) {
    return {
      action: "open_half",
      seen: { ...fresh, open_half: { base: { deposits_sol: r6(prev.d), withdrawals_sol: r6(prev.w) }, at, side: dD >= dW ? "deposits" : "withdrawals", amount_sol: r6(Math.max(dD, dW)), capital_sol: cap } },
      counted: null,
    };
  }
  return { action: "track", seen: fresh, counted: null, reason: "small change" };
}

/** Meteora's totals of a /pnl record ({ deposits_sol, withdrawals_sol }), or null when absent. */
export function meteoraFlowTotals(meteora) {
  const d = meteora?.allTimeDeposits?.total?.sol;
  const w = meteora?.allTimeWithdrawals?.total?.sol;
  const dn = num(d), wn = num(w);
  if (dn == null || wn == null) return null;
  return { deposits_sol: dn, withdrawals_sol: wn };
}

/** Perf-record field: null when no re-deposit was ever counted. */
export function redepositRecordField(tracked) {
  const count = Number(tracked?.redeposit_count);
  if (!(count > 0)) return null;
  const evs = Array.isArray(tracked.redeposit_events) ? tracked.redeposit_events : [];
  const last = evs[evs.length - 1] || null;
  const ratio = last && Number(last.capital_sol) > 0 && Number(last.deposits_after) > 0
    ? Math.round((Number(last.deposits_after) / Number(last.capital_sol)) * 1000) / 1000
    : null;
  return {
    count,
    first_at: tracked.redeposit_first_at ?? evs[0]?.at ?? null,
    last_at: last?.at ?? null,
    deposits_ratio: ratio,
    mode: last?.mode ?? null,
  };
}

const pct2 = (v) => (Number.isFinite(Number(v)) ? `${Number(v).toFixed(2)} %` : "n/a");

/** The one log line per counted event. */
export function redepositLine({ pair, position, event, mode, capitalSol, pctOnCapital, pctOnDeposits }) {
  const a8 = String(position || "").slice(0, 8);
  const d0 = Number(event.deposits_before), d1 = Number(event.deposits_after);
  const split = event.split ? " (split over two refreshes)" : " in one refresh";
  const head = `${pair} ${a8}: Meteora deposits ◎${d0.toFixed(4)} → ◎${d1.toFixed(4)} and withdrawals +◎${Number(event.d_withdrawals).toFixed(4)}${split} with the range unchanged — a re-deposit of the same position`;
  if (mode === "enforce") {
    return `[REDEPOSIT_BASIS] ${head}; PnL % is measured on the capital ◎${Number(capitalSol).toFixed(4)} from this reading on (${pct2(pctOnCapital)}; on Meteora's deposits it would read ${pct2(pctOnDeposits)}) (redepositBasisMode=enforce)`;
  }
  return `[REDEPOSIT_BASIS_SHADOW] ${head}; PnL % would be measured on the capital ◎${Number(capitalSol).toFixed(4)} (${pct2(pctOnCapital)} instead of ${pct2(pctOnDeposits)}) (redepositBasisMode=${mode})`;
}
