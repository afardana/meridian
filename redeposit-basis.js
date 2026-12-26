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
 * History before adoption (2026-12-26, `preAdoptionHistory`). A round trip made before the bot
 * first saw the position cannot be classified from two readings: the totals already contain it.
 * Two operator positions were rebalanced in the Meteora UI while the bot was down and then adopted
 * with deposits of 2.0× and 5.4× the capital taken over, so their live percent read a half and a
 * quarter of the real one. The adoption basis freezes both figures, so it answers the question:
 * an adopted position whose `adoption_basis` shows withdrawals AND deposits materially above the
 * capital taken over is measured on the tracked capital. Same key, same enforce-only rule and the
 * same re-base on an open position as a counted re-deposit.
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
 * Inventory value (SOL) an adopted row was baselined at: `adoption_basis.capital_sol`, frozen at
 * adoption (2026-10-11). A basis written before that falls back to the live amount_sol, else to
 * its net deposit. Shared by the adoption rebase (state.js) and the test below.
 */
export function capitalAtAdoptionSol(tracked) {
  const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const b = tracked?.adoption_basis || {};
  if (n(b.capital_sol) > 0) return n(b.capital_sol);
  return n(tracked?.amount_sol) > 0 ? n(tracked.amount_sol) : Math.max(0, n(b.deposits_sol) - n(b.withdrawals_sol));
}

export const PRE_ADOPTION_TOL_MIN_SOL = 0.02;
export const PRE_ADOPTION_TOL_FRAC = 0.02;

/**
 * Did the account go through a withdraw / re-deposit before the bot adopted it? { deposits_sol,
 * withdrawals_sol, capital_sol, ratio } or null. Both must exceed max(◎0.02, 2 % of the capital
 * taken over): deposits − capital, and withdrawals. The withdrawals are what makes it history:
 * without any, deposits above the capital are a plain loss (or valuation gap) between the
 * operator's deposit and the adoption — the lifetime PnL already carries it, and dividing it by
 * the smaller figure would overstate the percent.
 */
export function preAdoptionHistory(tracked) {
  if (tracked?.adopted !== true) return null;
  const b = tracked.adoption_basis;
  if (!b || typeof b !== "object") return null;
  const deposits = num(b.deposits_sol), withdrawals = num(b.withdrawals_sol);
  const capital = capitalAtAdoptionSol(tracked);
  if (!(deposits > 0) || !(withdrawals > 0) || !(capital > 0)) return null;
  const tol = Math.max(PRE_ADOPTION_TOL_MIN_SOL, PRE_ADOPTION_TOL_FRAC * capital);
  if (!(deposits - capital > tol + BOUND_EPS) || !(withdrawals > tol + BOUND_EPS)) return null;
  return { deposits_sol: r6(deposits), withdrawals_sol: r6(withdrawals), capital_sol: r6(capital), ratio: Math.round((deposits / capital) * 1000) / 1000 };
}

/**
 * THE "re-ranged" test of every percent-basis site (tools/pnl.js pnlPctBasisSol, capital-rebase.js
 * rowPctBaseSol, state.js applyAdoptionBasis and syncExternalRange). A counted re-deposit and a
 * history before adoption join it only in enforce.
 */
export function reRangedForPctBasis(tracked, mode = "shadow") {
  if (reRangedByOtherCounters(tracked)) return true;
  return mode === "enforce" && (Number(tracked?.redeposit_count) > 0 || preAdoptionHistory(tracked) != null);
}

/** The percent basis (SOL): the capital for a re-ranged position with deposits above it, else the deposits. */
export function pctBasisSol(tracked, depositsSol, mode = "shadow") {
  const capital = Number(tracked?.amount_sol);
  const dep = Number(depositsSol);
  if (reRangedForPctBasis(tracked, mode) && capital > 0 && dep > capital) return capital;
  return dep;
}

/** A basis move smaller than this is no switch (both must be exceeded). */
export const BASIS_SWITCH_MIN_SOL = 0.01;
export const BASIS_SWITCH_MIN_FRAC = 0.02;
/** A capital change explains a basis move when the two ratios agree within this fraction. */
export const BASIS_CAPITAL_RATIO_TOL = 0.02;

const r6s = (v) => Math.round(Number(v) * 1e6) / 1e6;

/**
 * The percent basis this reading is on: { sol, kind: "capital" | "deposits", capital_sol,
 * redeposit, pre_adoption? } — `redeposit` true when a counted re-deposit decides it (the older
 * counters would leave it on the deposits); `pre_adoption: true` when only the history before
 * adoption does (the key is absent otherwise).
 */
export function currentPctBasis(tracked, depositsSol, mode) {
  const sol = pctBasisSol(tracked, depositsSol, mode);
  const cap = Number(tracked?.amount_sol);
  const dep = Number(depositsSol);
  const kind = cap > 0 && sol === cap && dep !== cap ? "capital" : "deposits";
  const enforceTerm = sol !== pctBasisSol(tracked, depositsSol, "shadow"); // the older counters would leave it on the deposits
  const redeposit = enforceTerm && Number(tracked?.redeposit_count) > 0;
  return { sol: r6s(sol), kind, capital_sol: Number.isFinite(cap) ? r6s(cap) : null, redeposit, ...(enforceTerm && !redeposit ? { pre_adoption: true } : {}) };
}

/**
 * Compare the basis this reading is on with the stored one (`pct_basis_last`). Pure.
 *   store  — something changed (or nothing stored yet): write `cur`
 *   rebase — re-base the %-references: the basis moved by > 2 % and > ◎0.01, the re-deposit or
 *            pre-adoption term decides it now or decided it before, and the move is NOT explained by a capital
 *            change (the reconciler moved amount_sol and the basis moved by the same ratio — the
 *            capital re-base owns that one)
 */
export function decidePctBasisSwitch(prev, cur) {
  const ok = prev && typeof prev === "object" && Number(prev.sol) > 0;
  if (!ok) return { store: true, rebase: false, reason: "nothing stored" };
  const ps = Number(prev.sol), cs = Number(cur.sol);
  const pc = Number(prev.capital_sol), cc = Number(cur.capital_sol);
  const changed = Math.abs(ps - cs) > 1e-9 || prev.kind !== cur.kind || prev.redeposit !== cur.redeposit
    || (prev.pre_adoption === true) !== (cur.pre_adoption === true)
    || (Number.isFinite(pc) !== Number.isFinite(cc)) || (Number.isFinite(pc) && Math.abs(pc - cc) > 1e-9);
  if (!changed) return { store: false, rebase: false };
  const moved = Math.abs(ps - cs) > Math.max(BASIS_SWITCH_MIN_SOL, BASIS_SWITCH_MIN_FRAC * Math.max(ps, cs));
  const ours = cur.redeposit || cur.pre_adoption === true || prev.redeposit === true || prev.pre_adoption === true;
  if (!moved || !ours) return { store: true, rebase: false, reason: moved ? "not the re-deposit term" : "basis did not move" };
  const capChanged = pc > 0 && cc > 0 && Math.abs(pc - cc) > 1e-9;
  if (capChanged && cs > 0 && Math.abs((cs / ps) / (cc / pc) - 1) <= BASIS_CAPITAL_RATIO_TOL) {
    return { store: true, rebase: false, reason: "capital change (re-based by the capital path)" };
  }
  return { store: true, rebase: true };
}

/**
 * index.js valuation reference after a basis switch: the same SOL PnL, a percent of another base —
 * pnl × from / to. Every other field (suspect, direction, window start, bin) is kept, so a suspect
 * window continues against the trusted reading on the new scale; `key` is cleared so no repeat
 * matches across the scales. Unknown factor → null (start a new reference).
 */
export function rescaleValuationRef(entry, fromSol, toSol) {
  if (!entry || typeof entry !== "object") return null;
  const f = Number(fromSol) / Number(toSol);
  if (!(f > 0) || !Number.isFinite(f)) return null;
  return { ...entry, key: null, pnl: Number.isFinite(Number(entry.pnl)) ? Number(entry.pnl) * f : entry.pnl };
}

/** Map.set with an insertion-order bound (oldest dropped). */
export function rememberBounded(map, key, value, max = 512) {
  map.delete(key);
  map.set(key, value);
  while (map.size > max) map.delete(map.keys().next().value);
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

/**
 * Meteora's totals of a /pnl record ({ deposits_sol, withdrawals_sol }), or null when they are
 * unknown: no record (a failed refresh served `{}`), a non-numeric / non-finite value, deposits
 * not above 0 (the valuation then falls back to the capital) or negative withdrawals.
 */
export function meteoraFlowTotals(meteora) {
  const d = meteora?.allTimeDeposits?.total?.sol;
  const w = meteora?.allTimeWithdrawals?.total?.sol;
  const dn = num(d), wn = num(w);
  if (dn == null || wn == null || !(dn > 0) || wn < 0) return null;
  return { deposits_sol: dn, withdrawals_sol: wn };
}

/**
 * Perf-record field: null when no re-deposit was ever counted and there is no history before
 * adoption. `pre_adoption` = { deposits_sol, capital_sol, ratio, mode } only with such a history
 * (`mode`: the one it was last logged under, null when no reading ever noted it); with
 * `includePreAdoption` false (mode off) only if a reading noted it earlier.
 */
export function redepositRecordField(tracked, { includePreAdoption = true } = {}) {
  const count = Number(tracked?.redeposit_count) > 0 ? Number(tracked.redeposit_count) : 0;
  const noted = tracked?.pre_adoption_basis && typeof tracked.pre_adoption_basis === "object" ? tracked.pre_adoption_basis : null;
  const h = includePreAdoption || noted ? preAdoptionHistory(tracked) : null;
  if (!(count > 0) && !h) return null;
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
    ...(h ? { pre_adoption: { deposits_sol: h.deposits_sol, capital_sol: h.capital_sol, ratio: h.ratio, mode: noted?.mode ?? null } } : {}),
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

/** The one log line per position (and mode) for a history before adoption. */
export function preAdoptionLine({ pair, position, history, mode, capitalSol, pctOnCapital, pctOnDeposits }) {
  const a8 = String(position || "").slice(0, 8);
  const head = `${pair} ${a8}: adopted with Meteora deposits ◎${history.deposits_sol.toFixed(4)} against capital ◎${history.capital_sol.toFixed(4)} (history before adoption)`;
  const moved = Math.abs(Number(capitalSol) - history.capital_sol) > 1e-4 ? `, now ◎${Number(capitalSol).toFixed(4)}` : "";
  return mode === "enforce"
    ? `[REDEPOSIT_BASIS] ${head} — PnL % is measured on the capital${moved} (${pct2(pctOnCapital)} instead of ${pct2(pctOnDeposits)}) (redepositBasisMode=enforce)`
    : `[REDEPOSIT_BASIS_SHADOW] ${head} — PnL % would be measured on the capital${moved} (${pct2(pctOnCapital)} instead of ${pct2(pctOnDeposits)}) (redepositBasisMode=${mode})`;
}
