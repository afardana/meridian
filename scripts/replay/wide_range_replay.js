#!/usr/bin/env node
/**
 * scripts/replay/wide_range_replay.js — SKELETON for the registered experiment
 * docs/experiments/wide-range-loose-stop.md (a wide SOL-only ladder at small size with a −50 % stop
 * against the bot's own ladder with its −15 % stop, on the same entries).
 *
 * Pure model only: geometry, the exit stack of the wide arm and the three size comparisons, tested
 * on synthetic paths (test/wide-range-replay.test.js). There is deliberately no data loader and no
 * verdict: the command line refuses to run. The loader (records, own ticks, pool ticks, candles)
 * comes with the run and reuses yunus_flip_replay.js `classify` / `extensionPath` / `baseline`.
 * The numbers are pre-registered; do not tune them here.
 *
 * All SOL figures; a path point is { t: ms, a: active bin, post: true after the live close }.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { initLadder, ladderValue, tokenValue, accrueCrossing } from "./bidask_flip_replay.js";
import { newTrailState, trailStep, liveParamsAt } from "./operator_trailing_replay.js";
import { NEAR_HIGH_PCT } from "./entry_context.js";

export const LIVE_STOP_PCT = -15;
export const PACKAGE_STOP_PCT = -50;
export const NEAR_DEPTH_PCT = 75;
export const PULLBACK_DEPTH_PCT = 55;
export const RISK_EQUAL_SCALE = LIVE_STOP_PCT / PACKAGE_STOP_PCT; // 0.30: same SOL lost at the stop
export const TAKE_PROFIT_PCT = 45;
export const HARVEST_BINS_ABOVE = 5;
export const HARVEST_MIN_PNL = 1;
export const PUMPED_ABOVE_BINS = 50;
export const UNFILLED_ABOVE_BINS = 25;
export const OOR_BELOW_MS = 60 * 60_000;
export const HORIZON_MS = 48 * 3600_000;
export const STOP_SLIP_MULT = 3;
export const MAX_SLIP = 0.1;
export const EXTRA_TX_GAS_SOL = 0.0002;
export const FLAT_TAIL_MS = 6 * 3600_000;
/** Live exits that do not depend on the ladder's PnL: the wide arm closes with them. */
export const IMPOSED_FAMILIES = new Set(["low_yield", "manual", "llm", "other", "external", "tvl_floor"]);

export const VARIANTS = [
  { id: "W", nearDepth: 75, stop: -50, primary: true },
  { id: "W90", nearDepth: 90, stop: -50 },
  { id: "W_S25", nearDepth: 75, stop: -25 },
  { id: "W_S15", nearDepth: 75, stop: -15 }, // width alone
  { id: "N_S50", nearDepth: null, stop: -50 }, // stop alone, on the deployed range
  { id: "W_TP10", nearDepth: 75, stop: -50, takeProfit: 10, trailing: false },
];

/** Bins (active bin included) whose lower edge is `depthPct` below the price. */
export function binsForDepth(depthPct, binStep) {
  return Math.ceil(Math.log(1 / (1 - depthPct / 100)) / Math.log(1 + binStep / 1e4) - 1e-9);
}

/** Lower-edge depth by where the price sat at entry; null (no reading) → not in the population. */
export function depthFor(offHighPct, nearDepth = NEAR_DEPTH_PCT) {
  if (offHighPct == null || !Number.isFinite(offHighPct)) return null;
  return offHighPct > NEAR_HIGH_PCT ? nearDepth : PULLBACK_DEPTH_PCT;
}

/** The wide range: same top bin and capital as `geom`, never narrower than it. */
export function wideGeometry(geom, depthPct) {
  const n = geom.hi - geom.lo + 1;
  const N = Math.max(n, binsForDepth(depthPct, geom.binStep));
  return { ...geom, lo: geom.hi - N + 1 };
}

/** Drawdown of the price (in %) at which a passive ladder first shows pnl <= stopPct, fees ignored. */
export function priceDropAtStop(geom, stopPct) {
  const L = initLadder(geom);
  for (let a = geom.hi; a > geom.hi - 5000; a--) {
    if ((ladderValue(L, a) / geom.C - 1) * 100 <= stopPct) return (1 - Math.pow(1 + geom.binStep / 1e4, a - geom.hi)) * 100;
  }
  return null;
}

/**
 * Passive ladder on a path under the live exit order with the variant's stop.
 *   c       fee SOL per SOL value crossed (feeConstant of the deployed ladder)
 *   r       the record's exit-slippage ratio; a stop exit pays STOP_SLIP_MULT × r (cap 10 %)
 *   params  trailing parameters {trigger, drop}, or t → params (default: those in force live)
 *   forceCloseT  close at the first point at or after this time (IMPOSED_FAMILIES)
 * Stop, like live, needs two readings in a row.
 */
export function runArm(geom, pathPts, {
  c = 0, r = 0.003, stopPct = PACKAGE_STOP_PCT, params = liveParamsAt, takeProfit = TAKE_PROFIT_PCT,
  trailing = true, forceCloseT = null, startT = pathPts[0]?.t, horizonMs = HORIZON_MS, extraGas = 0,
} = {}) {
  const L = initLadder(geom);
  const end = startT + horizonMs;
  let fees = 0, feesPost = 0, stopStreak = 0, belowSince = null, trail = null, i = 0, rule = "horizon";
  let last = 0;
  for (; i < pathPts.length; i++) {
    const p = pathPts[i];
    if (p.t > end) break;
    last = i;
    if (i > 0) {
      const f = c * accrueCrossing(L, pathPts[i - 1].a, p.a).w;
      fees += f;
      if (p.post) feesPost += f;
    }
    const pnl = ((ladderValue(L, p.a) - geom.C + fees) / geom.C) * 100;
    if (forceCloseT != null && p.t >= forceCloseT) { rule = "imposed"; break; }
    stopStreak = pnl <= stopPct ? stopStreak + 1 : 0;
    if (stopStreak >= 2) { rule = "stop"; break; }
    if (trailing) {
      if (!trail) trail = newTrailState(pnl);
      else if (trailStep(trail, pnl, typeof params === "function" ? params(p.t) : params).fire) { rule = "trailing"; break; }
    }
    if (pnl >= takeProfit) { rule = "take_profit"; break; }
    const above = p.a - geom.hi;
    if (above >= HARVEST_BINS_ABOVE && pnl >= HARVEST_MIN_PNL) { rule = "harvest"; break; }
    if (above >= PUMPED_ABOVE_BINS) { rule = "pumped_above"; break; }
    if (above > UNFILLED_ABOVE_BINS && pnl < HARVEST_MIN_PNL) { rule = "unfilled_above"; break; }
    if (p.a < geom.lo) {
      if (belowSince == null) belowSince = p.t;
      if (p.t - belowSince >= OOR_BELOW_MS) { rule = "oor_below"; break; }
    } else belowSince = null;
  }
  const e = pathPts[last];
  const V = ladderValue(L, e.a);
  const tok = tokenValue(L, e.a);
  const exitCost = tok * Math.min(MAX_SLIP, r * (rule === "stop" ? STOP_SLIP_MULT : 1));
  const flatTail = rule === "horizon" && end - e.t > FLAT_TAIL_MS;
  const net = V - geom.C + fees - exitCost - extraGas;
  return {
    net, net_pct: (net / geom.C) * 100, fees, fees_post: feesPost, exit_cost: exitCost, rule, flat_tail: flatTail,
    net_fee_halved: net - 0.5 * feesPost, // fees after the live close are extrapolated
    net_stress: net - 0.5 * feesPost - (flatTail ? 0.5 * tok : 0), // a dead pool's tokens at half
    exit_t: rule === "horizon" ? end : e.t, exit_a: e.a, post_exit: !!e.post,
  };
}

/**
 * The size comparisons. `wide` = runArm at the live capital C (range of N bins); `liveNet` = the
 * model's figure for the deployed ladder of n bins at the live close. Results scale with size, so
 * one run serves all three:
 *   risk      size 0.30 C (the same SOL lost at the stop)    — decides
 *   capital   size C                                         — reported
 *   liquidity size C·N/n (the same SOL per bin)              — reported
 * `control` is the deployed ladder shrunk to the wide ladder's SOL per bin: inside the first n bins
 * the two hold the same liquidity, so wide − control is the effect of width and stop alone.
 */
export function sizeComparisons({ n, N, wide, liveNet, key = "net", extraGas = EXTRA_TX_GAS_SOL }) {
  const out = {};
  for (const [id, k] of [["risk", RISK_EQUAL_SCALE], ["capital", 1], ["liquidity", N / n]]) {
    const w = k * wide[key] - extraGas;
    const control = k * (n / N) * liveNet;
    out[id] = { scale: k, control_scale: k * (n / N), wide: w, control, live: liveNet, vs_live: w - liveNet, vs_control: w - control };
  }
  return out;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.error("wide_range_replay.js is a registered skeleton: no data loader yet (docs/experiments/wide-range-loose-stop.md).");
  process.exit(2);
}
