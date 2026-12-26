#!/usr/bin/env node
/**
 * scripts/replay/shape_trend_replay.js — OFFLINE grade of docs/experiments/shape-by-volume-trend.md
 * (registered 2026-12-25, commit 4ff1ac0; nothing here is tuned): bid-ask against spot on the same
 * entry, range and path, by the volume trend known at entry.
 *   node scripts/replay/shape_trend_replay.js --dir D [--json rows.json]   (D: see entry_path_data.js)
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { initLadder, ladderValue, tokenValue, crossedRange, accrueCrossing, quantile } from "./bidask_flip_replay.js";
import { ladderFromFractions, mixFractions } from "./hybrid_shape_replay.js";
import { runArm, IMPOSED_FAMILIES, LIVE_STOP_PCT } from "./wide_range_replay.js";
import { clusterCI, withoutTopCluster, halves, sum, mean, share } from "./cluster_stats.js";

/** Fees with everything after the live close halved and liquidity the deployed shape lacked halved. */
export function haircutFees(L, deployed, pathPts, exitT, c) {
  let f = 0;
  for (let i = 1; i < pathPts.length && pathPts[i].t <= exitT; i++) {
    const r = crossedRange(pathPts[i - 1].a, pathPts[i].a);
    if (!r) continue;
    let w = 0;
    for (let b = Math.max(r[0], L.lo); b <= Math.min(r[1], L.hi); b++) {
      const k = b - L.lo, mine = L.X[k] * L.pr[k], dep = deployed.X[k] * deployed.pr[k];
      w += Math.min(mine, dep) + 0.5 * Math.max(0, mine - dep);
    }
    f += c * w * (pathPts[i].post ? 0.5 : 1);
  }
  return f;
}

/** Closed at the live close: passive value at the last own bin, fees on the own path, exit cost. */
export function atLiveClose(L, own, C, c, r) {
  let w = 0;
  for (let i = 1; i < own.length; i++) w += accrueCrossing(L, own[i - 1].a, own[i].a).w;
  const a = own[own.length - 1].a;
  return ladderValue(L, a) - C + c * w - tokenValue(L, a) * r;
}

export function evaluateShapes(x) {
  const u = x.unit, g = { lo: u.lo, hi: u.hi, binStep: u.binStep, C: u.C }, c = x.c ?? 0;
  const deployed = initLadder({ ...g, strategy: u.strategy });
  const opts = { c, r: u.r, stopPct: LIVE_STOP_PCT, forceCloseT: IMPOSED_FAMILIES.has(u.exit_family) ? u.closeMs : null, startT: u.deployMs };
  const arm = (L) => {
    const a = runArm({ ...g, strategy: "spot" }, x.path, { ...opts, ladder: L });
    return { net: a.net, rule: a.rule, exit_t: a.exit_t, haircut: a.net - a.fees + haircutFees(L, deployed, x.path, a.exit_t, c), fixed: atLiveClose(L, u.own, u.C, c, u.r) };
  };
  return {
    spot: arm(initLadder({ ...g, strategy: "spot" })), bid_ask: arm(initLadder({ ...g, strategy: "bid_ask" })),
    mix: arm(ladderFromFractions(g, mixFractions(u.hi - u.lo + 1, { spot: 0.5, bidask: 0.5 }))),
  };
}

export const bucketOf = (ratio, [lo, hi]) => (ratio == null ? null : ratio < lo ? "collapsed" : ratio < hi ? "declining" : "healthy");

export function grade(rows, { arm = "bid_ask" } = {}) {
  const d = (r, k = "net") => r.arms[arm][k] - r.arms.spot[k], pct = (r) => (d(r) / r.C) * 100, tok = (r) => r.token;
  const B = (rs, b) => rs.filter((r) => r.bucket === b), S = (rs, k) => sum(rs.map((r) => d(r, k)));
  const dec = B(rows, "declining"), hea = B(rows, "healthy"), col = B(rows, "collapsed");
  const inter = (rs) => { const a = B(rs, "declining"), b = B(rs, "healthy"); return a.length && b.length ? mean(a.map(pct)) - mean(b.map(pct)) : null; };
  const s = {
    n: { declining: dec.length, healthy: hea.length, collapsed: col.length }, tokens_declining: new Set(dec.map(tok)).size,
    sum: { declining: S(dec, "net"), healthy: S(hea, "net"), collapsed: S(col, "net") }, spot_net: { declining: sum(dec.map((r) => r.arms.spot.net)), healthy: sum(hea.map((r) => r.arms.spot.net)) },
    mean_pct: { declining: mean(dec.map(pct)), healthy: mean(hea.map(pct)) }, better_worse: [dec.filter((r) => d(r) > 0.0005).length, dec.filter((r) => d(r) < -0.0005).length],
    ci_declining: clusterCI(dec, tok, (rs) => S(rs, "net")), wo_top: withoutTopCluster(dec, tok, (rs) => S(rs, "net")),
    interaction: inter(rows), ci_interaction: clusterCI(rows, tok, inter),
    halves: halves(rows, (r) => r.close_ms).map((h) => S(B(h, "declining"), "net")), haircut: S(dec, "haircut"), fixed: S(dec, "fixed"),
    dis: [share(dec, (r) => (r.arms[arm].net / r.C) * 100 <= -10), share(dec, (r) => (r.arms.spot.net / r.C) * 100 <= -10)],
  };
  s.checks = [
    dec.length >= 40 && hea.length >= 40 && s.tokens_declining >= 15,
    s.sum.declining > 0 && (s.wo_top?.value ?? 0) > 0,
    s.interaction > 0 && s.ci_interaction.lo > 0,
    s.halves.every((v) => v > 0), s.haircut > 0, s.fixed > 0, s.dis[0] <= s.dis[1],
  ];
  s.verdict = !s.checks[0] ? "insufficient" : s.checks.every(Boolean) ? "met" : !(s.sum.declining > 0) || !(s.interaction > 0) ? "drop" : "not_met";
  return s;
}

async function main() {
  const a = process.argv.slice(2), opt = (k) => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : null; };
  if (!opt("--dir")) { console.error("--dir required"); process.exit(2); }
  const { prepare } = await import("./entry_path.js");
  const { units, excluded, coverage } = prepare(opt("--dir"));
  const all = units.map((x) => ({
    position: x.unit.position, pool_name: x.unit.pool_name, token: x.unit.base_mint, C: x.unit.C, close_ms: x.unit.closeMs, err: Math.abs(x.base.err), family: x.unit.exit_family,
    ratio: x.trend?.ratio ?? null, ratio6: x.trend6?.ratio ?? null, bucket: x.trend?.bucket ?? null, vchg: x.unit.rec.organic_momentum?.volume_change_pct ?? null, arms: evaluateShapes(x),
  }));
  const rows = all.filter((r) => r.bucket);
  excluded.volume_trend_unknown = all.length - rows.length;
  const re = (f, o) => { const g = grade(all.map((r) => ({ ...r, bucket: f(r) })).filter((r) => r.bucket), o); return { n: g.n, sum: g.sum, interaction: g.interaction, ci: [g.ci_interaction.lo, g.ci_interaction.hi], checks: g.checks, verdict: g.verdict }; };
  const med = quantile(rows.map((r) => r.err), 0.5);
  const primary = grade(rows);
  if (!(med <= 0.5)) primary.verdict = "invalid_model";
  console.log(JSON.stringify({
    excluded, coverage, model_median_err: med, primary,
    sensitivities: {
      limits_20_90: re((r) => bucketOf(r.ratio, [0.2, 0.9])), limits_40_70: re((r) => bucketOf(r.ratio, [0.4, 0.7])), six_hours: re((r) => bucketOf(r.ratio6, [0.3, 0.8])),
      record_volume_change: re((r) => (r.vchg == null ? null : r.vchg < -42 ? "collapsed" : r.vchg <= -10 ? "declining" : "healthy")), mix_50_50: re((r) => r.bucket, { arm: "mix" }),
    },
  }, (k, v) => (typeof v === "number" ? Math.round(v * 1e4) / 1e4 : v), 1));
  if (opt("--json")) fs.writeFileSync(opt("--json"), JSON.stringify(rows));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
