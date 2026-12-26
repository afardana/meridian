#!/usr/bin/env node
/**
 * scripts/replay/size_tiers_replay.js — OFFLINE grade of docs/experiments/size-tiers-by-token-age.md
 * (registered 2026-12-25, commit 4ff1ac0; nothing here is tuned). Records only.
 *   node scripts/replay/size_tiers_replay.js --records perf.json [--balance balance.csv (t_ms,idleSol)]
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { tokenTier, tierMultiplier, PROVEN_AGE_H, TIER_NEW, TIER_PROVEN } from "./entry_context.js";
import { clusterCI, withoutTopCluster, halves, sum, mean, share, isBotDeploy, closeMs, entryMs, num } from "./cluster_stats.js";

export const FROM_MS = Date.parse("2026-09-26T00:00:00Z");
export const MAX_POOL_SHARE = 0.02;
export const MIN_PER_TIER = 60;
export const MIN_TOKENS = 15;
export const MIN_GAIN = 0.0025;

export function ageAtEntryH(r) {
  const a = num(r.signal_snapshot?.token_age_hours);
  if (a != null) return a;
  const c = Date.parse(r.base_token_created_at);
  return Number.isFinite(c) ? (entryMs(r) - c) / 3_600_000 : null;
}

/** Record → { s, net, fees, slip, gas, T (pool TVL in SOL), age, tier } or { reason }. */
export function toUnit(r) {
  if (!isBotDeploy(r)) return { reason: "not_bot" };
  if (!(closeMs(r) >= FROM_MS)) return { reason: "before_from" };
  const s = num(r.amount_sol), net = num(r.pnl_sol_net);
  if (net == null || !(s > 0)) return { reason: "no_net_or_amount" };
  const age = ageAtEntryH(r), tier = tokenTier(age);
  if (!tier) return { reason: "no_token_age" };
  const px = num(r.deposit_sol_true) > 0 && num(r.deposit_usd_true) > 0 ? r.deposit_usd_true / r.deposit_sol_true : null;
  const T = px && num(r.entry_tvl) > 0 ? r.entry_tvl / px : null;
  return { s, net, fees: num(r.fees_sol_true), slip: num(r.exit_slippage_sol), gas: num(r.total_gas_sol) ?? 0, T, age, tier, token: r.base_mint, closeMs: closeMs(r), pnl_pct: num(r.pnl_pct), entryMs: entryMs(r) };
}

/** Net SOL of the same outcome at size s2 (impact: 0 = none, 1 = registered, 2 = doubled). */
export function resultAtSize(u, s2, impact = 1) {
  const k = s2 / u.s;
  const fees = u.fees ?? 0, slip = u.slip ?? 0; // missing → inside the linear rest
  const rest = u.net - fees + slip + u.gas;
  const dil = u.T ? (u.T + u.s) / (u.T + s2) : 1;
  return rest * k + fees * k * (1 + impact * (dil - 1)) - slip * (k + impact * (k * k - k)) - u.gas;
}

/** Capital-neutral sizes: s' = min(cap, λ·m·s) with Σ s' = Σ s; cap = 2 % of the pool's TVL. */
export function neutralSizes(units, mult) {
  const target = sum(units.map((u) => u.s));
  const cap = units.map((u) => (u.T ? MAX_POOL_SHARE * u.T : Infinity));
  const w = units.map((u) => mult(u) * u.s);
  const at = (l) => w.map((x, i) => Math.min(cap[i], l * x));
  let lo = 0, hi = 1;
  while (sum(at(hi)) < target && hi < 1e6) hi *= 2;
  for (let i = 0; i < 60; i++) { const m = (lo + hi) / 2; if (sum(at(m)) < target) lo = m; else hi = m; }
  const sizes = at(hi);
  return { sizes, lambda: hi, capped: sizes.filter((x, i) => x >= cap[i] * (1 - 1e-9)).length };
}

export function deltaSum(units, mult, impact = 1) {
  const { sizes } = neutralSizes(units, mult);
  return sum(units.map((u, i) => resultAtSize(u, sizes[i], impact) - u.net));
}

export function grade(units, { mult = (u) => tierMultiplier(u.tier), impact = 1, tierOf = (u) => u.tier } = {}) {
  const D = (us) => deltaSum(us, mult, impact);
  const { sizes, lambda, capped } = neutralSizes(units, mult);
  const tiers = Object.fromEntries(["new", "proven"].map((t) => {
    const g = units.filter((u) => tierOf(u) === t);
    return [t, { n: g.length, tokens: new Set(g.map((u) => u.token)).size, sol: sum(g.map((u) => u.s)), net: sum(g.map((u) => u.net)), mean_pct: mean(g.map((u) => (u.net / u.s) * 100)), dis: share(g, (u) => u.pnl_pct <= -10) }];
  }));
  const total = D(units), S = sum(units.map((u) => u.s));
  const [a, b] = halves(units, (u) => u.closeMs).map(D);
  const dis = units.map((u, i) => [u, sizes[i]]).filter(([u]) => u.pnl_pct <= -10);
  const s = {
    n: units.length, tiers, lambda, capped, capital: S, delta: total, delta_pct_capital: (total / S) * 100,
    ci: clusterCI(units, (u) => u.token, D), wo_top_token: withoutTopCluster(units, (u) => u.token, D), half1: a, half2: b,
    disaster_actual: sum(dis.map(([u]) => u.net)), disaster_tiered: sum(dis.map(([u, z]) => resultAtSize(u, z, impact))),
    delta_impact2: deltaSum(units, mult, 2),
  };
  s.checks = [
    ["new", "proven"].every((t) => tiers[t].n >= MIN_PER_TIER && tiers[t].tokens >= MIN_TOKENS),
    total > 0 && total >= MIN_GAIN * S,
    s.ci.lo > 0,
    s.wo_top_token.value > 0,
    a > 0 && b > 0,
    s.disaster_tiered >= s.disaster_actual,
    s.delta_impact2 > 0,
  ];
  s.verdict = !s.checks[0] ? "insufficient" : s.checks.every(Boolean) ? "met" : !s.checks[1] ? "drop" : "not_met";
  return s;
}

function main() {
  const a = process.argv.slice(2), opt = (k) => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : null; };
  const excluded = {}, units = [];
  let held = 0, straddled = 0;
  for (const r of JSON.parse(fs.readFileSync(opt("--records"), "utf8"))) {
    const u = toUnit(r);
    if (u.reason) { excluded[u.reason] = (excluded[u.reason] || 0) + 1; continue; }
    units.push(u); if (r.was_held) held++; if (r.straddle_count > 0) straddled++;
  }
  const byAge = (h) => (u) => (u.age > h ? "proven" : "new");
  const two = (lo, hi) => (u) => (u.tier === "new" ? lo / hi : 1);
  const t72 = byAge(72);
  const out = {
    excluded, held, straddled, missing: { fees: units.filter((u) => u.fees == null).length, slip: units.filter((u) => u.slip == null).length, tvl: units.filter((u) => !u.T).length },
    boundary_h: PROVEN_AGE_H, primary: grade(units),
    sensitivities: {
      boundary_72h: grade(units, { mult: (u) => tierMultiplier(t72(u)), tierOf: t72 }),
      range_5_60: grade(units, { mult: two(0.05, 0.6) }), range_10_30: grade(units, { mult: two(0.1, 0.3) }), no_impact: grade(units, { impact: 0 }),
    },
  };
  if (opt("--balance")) {
    const bal = fs.readFileSync(opt("--balance"), "utf8").trim().split("\n").map((l) => l.split(",").map(Number)).filter((x) => x[1] >= 0);
    let j = 0, n = 0, d = 0, cap = 0, base = 0;
    for (const u of [...units].sort((x, y) => x.entryMs - y.entryMs)) {
      while (j + 1 < bal.length && bal[j + 1][0] <= u.entryMs) j++;
      if (!(bal[j][0] <= u.entryMs) || u.entryMs - bal[j][0] > 15 * 60_000) continue;
      const free = Math.max(0, bal[j][1] - 0.05);
      const z = Math.min(6, Math.max(1, (u.tier === "new" ? TIER_NEW : TIER_PROVEN) * free));
      n++; d += resultAtSize(u, z) - u.net; cap += z; base += u.s;
    }
    out.sensitivities.literal_tiers = { n, delta: d, capital_tiered: cap, capital_actual: base, note: "clamped to today's live minimum 1 and maximum 6 SOL; not capital-neutral" };
  }
  console.log(JSON.stringify(out, (k, v) => (typeof v === "number" ? Math.round(v * 1e4) / 1e4 : v), 1));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
