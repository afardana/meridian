#!/usr/bin/env node
/**
 * scripts/replay/high_distance_replay.js — OFFLINE grade of docs/experiments/entry-distance-from-high.md,
 * stage A (registered 2026-12-25, commit 4ff1ac0; nothing here is tuned): net % of entries 40–55 % under
 * the pool's high against entries within 20 % of it.
 *   node scripts/replay/high_distance_replay.js --dir D   (D: see entry_path_data.js; perf.json + candles)
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { distanceFromHigh, highBand } from "./entry_context.js";
import { clusterCI, withoutTopCluster, halves, sum, mean, share, isBotDeploy, closeMs, num } from "./cluster_stats.js";
import { loadDir, candleStore, entryTimeMs, SOL, BOT_FROM, OP_FROM, STAGE_A_TO } from "./entry_path_data.js";
import { entryCandles } from "./entry_path.js";

export const WINSOR = 30;
export const winsor = (v) => Math.max(-WINSOR, Math.min(WINSOR, v));

export function grade(rows, { val = (r) => winsor(r.pct) } = {}) {
  const B = (rs, b) => rs.filter((r) => r.band === b);
  const D = (rs) => { const a = B(rs, "pullback"), b = B(rs, "near"); return a.length && b.length ? mean(a.map(val)) - mean(b.map(val)) : null; };
  const bands = Object.fromEntries(["near", "between", "pullback", "deep"].map((b) => { const g = B(rows, b); return [b, { n: g.length, tokens: new Set(g.map((r) => r.token)).size, mean: mean(g.map(val)), sum_net: sum(g.map((r) => r.net)), dis: share(g, (r) => r.pnl_pct <= -10) }]; }));
  const pair = rows.filter((r) => r.band === "near" || r.band === "pullback");
  const s = { n: rows.length, bands, D: D(pair), ci: clusterCI(pair, (r) => r.token, D), wo_top: withoutTopCluster(pair, (r) => r.token, D), halves: halves(rows, (r) => r.close_ms).map(D) };
  s.checks = [
    ["near", "pullback"].every((b) => bands[b].n >= 40 && bands[b].tokens >= 12),
    s.D != null && s.D >= 2, s.ci.lo != null && s.ci.lo > 0, (s.wo_top?.value ?? 0) > 0, s.halves.every((v) => v != null && v > 0),
    bands.pullback.dis != null && bands.pullback.dis <= bands.near.dis,
  ];
  s.verdict = !s.checks[0] ? "insufficient" : s.checks.every(Boolean) ? "stage_a_passed" : s.D <= 0 ? "drop" : "not_met";
  return s;
}

function main() {
  const a = process.argv.slice(2), D = a[a.indexOf("--dir") + 1];
  const { records } = loadDir(D), store = candleStore(D);
  const ex = { bot: {}, operator: {} }, rows = { bot: [], operator: [], operator_held: [] };
  for (const r of records) {
    if (r.rebalance_leg === true) continue;
    const bot = isBotDeploy(r), who = bot ? "bot" : "operator", t = closeMs(r), out = (k) => { ex[who][k] = (ex[who][k] || 0) + 1; };
    if (!(t >= (bot ? BOT_FROM : OP_FROM) && t < STAGE_A_TO)) continue;
    const y = r.asset_profile?.token_y_mint;
    if ((y != null && y !== SOL) || r.base_mint === SOL) { out("non_sol_quote"); continue; }
    if (num(r.pnl_sol_net) == null || !(num(r.amount_sol) > 0)) { out("no_net_or_amount"); continue; }
    if (r.backfilled === true) { out("backfilled"); continue; }
    if (!bot && (r.capital_rebase || r.rebalance_count > 0 || r.straddle_count > 0)) { out("capital_change_or_re_ranged"); continue; }
    const e = entryTimeMs(r);
    if (e == null) { out("no_entry_time"); continue; }
    const s = e / 1000, off = distanceFromHigh(entryCandles(store, r.pool, s), s);
    if (off == null) { out("no_candle_within_2h"); continue; }
    const first = store.get(r.pool, "hour")[0]?.t;
    const row = { token: r.base_mint, name: r.pool_name, net: r.pnl_sol_net, pct: (r.pnl_sol_net / r.amount_sol) * 100, pnl_pct: num(r.pnl_pct), close_ms: t, off, band: highBand(off), off24: num(r.entry_off_high_pct), age_h: first ? (s - first) / 3600 : null, vol: num(r.volatility) };
    rows[bot ? "bot" : r.was_held ? "operator_held" : "operator"].push(row);
  }
  const brief = (g) => ({ n: { near: g.bands.near.n, pullback: g.bands.pullback.n }, near: g.bands.near.mean, pullback: g.bands.pullback.mean, D: g.D, ci: [g.ci.lo, g.ci.hi] });
  const B = rows.bot, vols = B.map((r) => r.vol).filter((v) => v != null).sort((x, z) => x - z), mv = vols[Math.floor(vols.length / 2)];
  console.log(JSON.stringify({
    excluded: ex, stage_a: grade(B),
    sensitivities: {
      stored_24h_field: brief(grade(B.filter((r) => r.off24 != null).map((r) => ({ ...r, band: highBand(r.off24) })))),
      near_10: brief(grade(B.map((r) => ({ ...r, band: r.band === "near" && !(r.off > -10) ? "between" : r.band })))),
      raw_means: brief(grade(B, { val: (r) => r.pct })),
      pool_24h_or_older: brief(grade(B.filter((r) => r.age_h >= 24))), pool_under_24h: brief(grade(B.filter((r) => r.age_h < 24))),
      low_volatility_half: brief(grade(B.filter((r) => r.vol != null && r.vol < mv))), high_volatility_half: brief(grade(B.filter((r) => r.vol >= mv))),
    },
    operator: grade(rows.operator), operator_held: grade(rows.operator_held),
  }, (k, v) => (typeof v === "number" ? Math.round(v * 1e4) / 1e4 : v), 1));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
