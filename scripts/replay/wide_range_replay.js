#!/usr/bin/env node
/**
 * scripts/replay/wide_range_replay.js — OFFLINE grade of docs/experiments/wide-range-loose-stop.md
 * (registered 2026-12-25, commit 4ff1ac0): a wide SOL-only ladder at small size with a −50 % stop
 * against the bot's own ladder with its −15 % stop, on the same entries. Geometry, the exit stack and
 * the size comparisons are the registered skeleton; loader and verdict were added for the run.
 * The numbers are pre-registered; do not tune them here.
 *   node scripts/replay/wide_range_replay.js --dir D [--json rows.json]   (D: see entry_path_data.js)
 *
 * All SOL figures; a path point is { t: ms, a: active bin, post: true after the live close }.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { initLadder, ladderValue, tokenValue, accrueCrossing, quantile } from "./bidask_flip_replay.js";
import { newTrailState, trailStep, liveParamsAt } from "./operator_trailing_replay.js";
import { NEAR_HIGH_PCT } from "./entry_context.js";
import { clusterCI, withoutTopCluster, halves, sum, share } from "./cluster_stats.js";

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
  ladder = null,
} = {}) {
  const L = ladder ?? initLadder(geom);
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

// ─── grade ────────────────────────────────────────────────────────────────

/** One position under one variant. x = prepared unit of entry_path.js (path, c, base, offHigh). */
export function evaluateVariant(x, v) {
  const u = x.unit, n = u.hi - u.lo + 1;
  const geom = { lo: u.lo, hi: u.hi, binStep: u.binStep, C: u.C, strategy: "spot" };
  const wideGeom = v.nearDepth == null ? geom : wideGeometry(geom, depthFor(x.offHigh, v.nearDepth));
  const N = wideGeom.hi - wideGeom.lo + 1;
  const wide = runArm(wideGeom, x.path, {
    c: x.c ?? 0, r: u.r, stopPct: v.stop, takeProfit: v.takeProfit ?? TAKE_PROFIT_PCT, trailing: v.trailing !== false,
    forceCloseT: IMPOSED_FAMILIES.has(u.exit_family) ? u.closeMs : null, startT: u.deployMs,
  });
  if (x.c == null && wide.exit_t >= u.closeMs) for (const k of ["net", "net_fee_halved", "net_stress"]) wide[k] += (u.fees * n) / N; // no in-range crossing: recorded fees at W's share per bin
  const size = (key) => sizeComparisons({ n, N, wide, liveNet: x.base.net, key });
  return { n, N, wide, plain: size("net"), stress: size("net_stress"), later: wide.exit_t > u.closeMs };
}

const TOK = (r) => r.token, T = (r) => r.close_ms;

export function summarize(rows, id, comparison = "risk") {
  const w = (r) => r.v[id].plain[comparison].wide, vk = (r) => r.v[id].plain[comparison].vs_control, vb = (r) => r.v[id].plain[comparison].vs_live;
  const S = (f) => (rs) => sum(rs.map(f));
  const top = withoutTopCluster(rows, TOK, S(vk));
  const rest = rows.filter((r) => r.token !== top?.cluster);
  const hv = halves(rows, T);
  const st = (r) => r.v[id].stress[comparison];
  const rules = {};
  for (const r of rows) rules[r.v[id].wide.rule] = (rules[r.v[id].wide.rule] || 0) + 1;
  return {
    n: rows.length, tokens: new Set(rows.map(TOK)).size, later: rows.filter((r) => r.v[id].later).length, rules,
    sum_w: S(w)(rows), sum_live: sum(rows.map((r) => r.base)), sum_control: S((r) => r.v[id].plain[comparison].control)(rows), vs_live: S(vb)(rows), vs_control: S(vk)(rows),
    ci_w: clusterCI(rows, TOK, S(w)), ci_vs_live: clusterCI(rows, TOK, S(vb)), ci_vs_control: clusterCI(rows, TOK, S(vk)),
    better_worse_control: [rows.filter((r) => vk(r) > 0.0005).length, rows.filter((r) => vk(r) < -0.0005).length],
    wo_top: { token: top?.cluster, w: S(w)(rest), vs_live: S(vb)(rest), vs_control: S(vk)(rest) },
    halves: hv.map((h) => ({ w: S(w)(h), vs_control: S(vk)(h) })),
    stress: { w: S((r) => st(r).wide)(rows), vs_live: S((r) => st(r).vs_live)(rows), vs_control: S((r) => st(r).vs_control)(rows) },
    fees_post: S((r) => r.v[id].plain[comparison].scale * r.v[id].wide.fees_post)(rows), fees_own: S((r) => r.v[id].plain[comparison].scale * (r.v[id].wide.fees - r.v[id].wide.fees_post))(rows),
    exit_cost: S((r) => r.v[id].plain[comparison].scale * r.v[id].wide.exit_cost)(rows), flat_tail: rows.filter((r) => r.v[id].wide.flat_tail).length,
    deep_share: share(rows, (r) => r.v[id].wide.net_pct <= -30), lose10_w: share(rows, (r) => w(r) < -0.1 * r.C), lose10_live: share(rows, (r) => r.base < -0.1 * r.C),
    sol_hours_w: S((r) => r.v[id].plain[comparison].scale * r.C * (r.v[id].wide.exit_t - r.deploy_ms) / 3_600_000)(rows), sol_hours_live: sum(rows.map((r) => (r.C * (r.close_ms - r.deploy_ms)) / 3_600_000)),
    bin_array_charged_vs_control: S(vk)(rows) - 0.0714 * rows.length,
  };
}

export function verdict(s, medianErr) {
  const checks = [
    s.n >= 150 && s.tokens >= 40 && s.later >= 30,
    s.sum_w > 0,
    s.vs_live > 0 && s.vs_control > 0 && s.ci_vs_control.lo > 0,
    s.wo_top.w > 0 && s.wo_top.vs_live > 0 && s.wo_top.vs_control > 0,
    s.halves.every((h) => h.w > 0 && h.vs_control > 0),
    s.stress.w > 0 && s.stress.vs_live > 0 && s.stress.vs_control > 0,
    s.deep_share <= 0.1 && s.lose10_w <= s.lose10_live,
  ];
  const v = !(medianErr <= 0.5) ? "invalid_model" : !checks[0] ? "insufficient" : checks.every(Boolean) ? "met" : !(s.sum_w > 0 && s.vs_control > 0) ? "drop" : "not_met";
  return { checks, verdict: v };
}

async function main() {
  const a = process.argv.slice(2), opt = (k) => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : null; };
  if (!opt("--dir")) { console.error("--dir required"); process.exit(2); }
  const { prepare } = await import("./entry_path.js");
  const { units, excluded, coverage, named } = prepare(opt("--dir"));
  const use = [];
  for (const x of units) {
    if (x.unit.strategy !== "spot") { excluded.not_spot = (excluded.not_spot || 0) + 1; continue; }
    if (x.offHigh == null) { excluded.distance_unknown = (excluded.distance_unknown || 0) + 1; continue; }
    use.push(x);
  }
  const rows = use.map((x) => ({
    position: x.unit.position, pool_name: x.unit.pool_name, token: x.unit.base_mint, C: x.unit.C, base: x.base.net, err: Math.abs(x.base.err), close_ms: x.unit.closeMs, deploy_ms: x.unit.deployMs,
    off_high: x.offHigh, family: x.unit.exit_family, c_missing: x.c == null, v: Object.fromEntries(VARIANTS.map((v) => [v.id, evaluateVariant(x, v)])),
  }));
  const medErr = quantile(rows.map((r) => r.err), 0.5);
  const primary = summarize(rows, "W");
  const fam = {};
  for (const r of rows) { const k = (fam[r.family] ??= { n: 0, live: 0, w: 0, vs_control: 0 }); k.n++; k.live += r.base; k.w += r.v.W.plain.risk.wide; k.vs_control += r.v.W.plain.risk.vs_control; }
  const rank = [...rows].sort((p, q) => q.v.W.plain.risk.vs_control - p.v.W.plain.risk.vs_control).map((r) => [r.pool_name, r.position.slice(0, 8), r.v.W.plain.risk.vs_control, r.v.W.wide.rule]);
  const brief = (s) => ({ sum_w: s.sum_w, vs_live: s.vs_live, vs_control: s.vs_control, ci: [s.ci_vs_control.lo, s.ci_vs_control.hi], stress_w: s.stress.w, stress_vs_control: s.stress.vs_control, deep_share: s.deep_share, rules: s.rules });
  console.log(JSON.stringify({
    excluded, named_exclusions: named, coverage, near_high: rows.filter((r) => r.off_high > NEAR_HIGH_PCT).length, c_missing: rows.filter((r) => r.c_missing).length,
    model: { median_err: medErr, p90: quantile(rows.map((r) => r.err), 0.9) }, primary, ...verdict(primary, medErr),
    equal_capital: brief(summarize(rows, "W", "capital")), equal_liquidity: brief(summarize(rows, "W", "liquidity")),
    sensitivities: Object.fromEntries(VARIANTS.slice(1).map((v) => [v.id, brief(summarize(rows, v.id))])), by_family: fam, best: rank.slice(0, 5), worst: rank.slice(-5),
  }, (k, v) => (typeof v === "number" ? Math.round(v * 1e4) / 1e4 : v), 1));
  if (opt("--json")) fs.writeFileSync(opt("--json"), JSON.stringify(rows));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
