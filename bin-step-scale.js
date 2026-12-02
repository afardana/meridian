// bin-step-scale.js — the in-range rug rules count bins at the pool's bin step (2026-12-02).
//
// Operator, after STONK-SOL 2Nb826ni (operator position ◎3.0, entry TVL $405k, bin step 20)
// was closed 2026-12-02 05:39:17 WIB at −3.46 % by the calm-pair in-range rule ("in-range rug
// (calm regime) 15 bins at 9.0 b/min ≥ 7.5"): "Please scale the threshold then." Both in-range
// rug rules (rug-latch.js inRangeRugHit, crash-regime.js in-range half) count BINS and were
// calibrated on bin step 80–125 pools (≈ 1 % of price per bin). At bin step 20 those 15 bins are
// a 3 % move, not a rug; the price recovered.
//
// The scale is min(1, binStep / 100): a hit must ALSO clear the bin thresholds after the bins
// (and bins / min) are multiplied by it. Never above 1, so the change only removes hits; an
// unknown bin step reads as 1 (today's behaviour). Only the IN-RANGE hit tests use it — not the
// latch's recovery bins, not the calm rule's below-range half, not the crash fast path below the
// range (which counts bins the same way and was deliberately left alone).
//
// Leaf module: no project imports. Pure.

export const BIN_STEP_REFERENCE = 100;
export const RUG_BINSTEP_LOG_EVERY_MS = 10 * 60_000;

/** min(1, binStep / reference) for a finite bin step > 0 (a number); anything else → 1. */
export function binStepScale(binStep, { reference = BIN_STEP_REFERENCE } = {}) {
  if (typeof binStep !== "number" || !Number.isFinite(binStep) || binStep <= 0) return 1;
  const ref = typeof reference === "number" && Number.isFinite(reference) && reference > 0 ? reference : BIN_STEP_REFERENCE;
  return Math.min(1, binStep / ref);
}

/**
 * First candidate that is a finite number > 0 (scan row's bin_step, then the tracked one), else
 * null. A clean numeric string ("20", "12.5") reads as its number; any other string is unknown.
 */
export function resolveBinStep(...candidates) {
  for (const c of candidates) {
    const n = typeof c === "number" ? c : typeof c === "string" && /^[0-9]+(\.[0-9]+)?$/.test(c) ? Number(c) : NaN;
    if (Number.isFinite(n) && n > 0) return n;
  }
  return null;
}

/**
 * rugBinStepScaling (management): default true; false / "false" = the unscaled rules. Same reader
 * as the neighbouring default-on boolean holdThinPoolAvgCostBasis (hold-thin-limit.js
 * avgCostBasisEnabled): only false / "false" switch it off, anything else (0, "False", null) reads
 * as on. update_config accepts true / false / "true" / "false" only.
 */
export function binStepScalingEnabled(mgmt = {}) {
  const v = mgmt?.rugBinStepScaling;
  return !(v === false || v === "false");
}

/** The scale a rule applies: 1 when the key is off or the bin step is unknown. */
export function rugBinStepScaleFor(binStep, mgmt = {}) {
  return binStepScalingEnabled(mgmt) ? binStepScale(binStep) : 1;
}

/** Reason suffix, only when the scale is below 1: "(bin step 20: = 12.0 bins at bin step 100)". */
export function binStepEquivalentNote(bins, binStep, scale) {
  if (!(scale < 1) || !Number.isFinite(Number(bins))) return "";
  return ` (bin step ${binStep}: = ${(Number(bins) * scale).toFixed(1)} bins at bin step ${BIN_STEP_REFERENCE})`;
}

/**
 * Record of in-range rug hits the scaling held back (`rug_binstep_held` on the position → perf
 * record; no rule reads it). `bins` / `rule` / `bin_step` are those of the deepest drop held back.
 * `material` = worth a save (first, deeper drop, lower pnl); count / last_at ride along with the
 * next save of the row.
 * @returns {{ rec: object, first: boolean, material: boolean }}
 */
export function advanceRugBinStepHeld(rec, { rule, bins, binStep, pnl } = {}, nowMs = Date.now()) {
  const iso = new Date(nowMs).toISOString();
  const p = Number.isFinite(Number(pnl)) && pnl != null ? Number(pnl) : null;
  const b = Number.isFinite(Number(bins)) && bins != null ? Number(bins) : null;
  const bs = Number.isFinite(Number(binStep)) && binStep != null ? Number(binStep) : null;
  if (!rec || typeof rec !== "object") {
    return {
      first: true,
      material: true,
      rec: { count: 1, first_at: iso, last_at: iso, rule: rule || "rug_latch", bins: b, bin_step: bs, pnl_pct_at_first: p, worst_pnl_pct: p },
    };
  }
  const next = { ...rec, count: (Number(rec.count) || 0) + 1, last_at: iso };
  let material = false;
  if (b != null && !(Number(rec.bins) >= b)) {
    next.bins = b;
    next.rule = rule || next.rule;
    next.bin_step = bs ?? next.bin_step ?? null;
    material = true;
  }
  if (p != null && !(Number(rec.worst_pnl_pct) <= p)) { next.worst_pnl_pct = p; material = true; }
  return { first: false, material, rec: next };
}

/** The log line (once per position per 10 min). */
export function rugBinStepHeldLine(pair, { bins, binStep, scale, rule } = {}) {
  const eq = Number.isFinite(Number(bins)) && Number.isFinite(scale) ? (Number(bins) * scale).toFixed(1) : "?";
  const what = rule === "calm_regime" ? " (calm-pair rule, in range)" : "";
  return `[RUG_BINSTEP] ${pair}: ${bins} bins at bin step ${binStep} = ${eq} step-100 bins — under the in-range rug thresholds, not a hit${what} (rugBinStepScaling=true)`;
}
