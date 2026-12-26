#!/usr/bin/env node
/**
 * scripts/replay/regime_throttle_replay.js — OFFLINE grade of docs/experiments/regime-throttle.md
 * (registered 2026-12-25, commit 4ff1ac0; nothing here is tuned). Local files only:
 *   --records perf.json      perf records (scripts/experiments/export.sh)
 *   --items   items.csv.gz   history_archive rejected-reasons / rejected-snaps: store,pool,ts,reason
 *   --pools   pools.csv.gz   history_archive rejected-pools: pool,item json
 *   --hot     hot.json       kv_store rejected-candidates document
 *   --funnel  funnel.txt.gz  the `funnel[rank]` lines of the agent logs
 *   --mints   mints.json     { pool: base mint } (public pool lookup; a pool without one counts as its own token)
 *   [--list-pools F]         write the qualifying pools and stop (input of the mint lookup)
 */
import fs from "node:fs";
import zlib from "node:zlib";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { clusterCI, withoutTopCluster, halves, sum, mean, share, isBotDeploy, closeMs, entryMs, num } from "./cluster_stats.js";

export const FROM_MS = Date.parse("2026-09-26T00:00:00Z");
export const DAY = 86_400_000;
export const HOUR = 3_600_000;
export const PAIR_MS = 50;
export const MIN_HOURS = 12;
export const MIN_KNOWN_DAYS = 10;
export const LOOKBACK_DAYS = 28;
export const CYCLE_WINDOW_MS = 3000;

/** pool → { snaps: [ms], reasons: [{ t, reason }] } into qualification events [{ t, pool, kind }]. */
export function qualifyingEvents(store) {
  const out = [];
  for (const [pool, e] of store) {
    const snaps = [...new Set(e.snaps)].sort((a, b) => a - b);
    const reasons = [...e.reasons].sort((a, b) => a.t - b.t);
    let j = 0;
    for (const t of snaps) {
      while (j < reasons.length && reasons[j].t < t - PAIR_MS) j++;
      if (!(j < reasons.length && Math.abs(reasons[j].t - t) <= PAIR_MS)) out.push({ t, pool, kind: "admitted" });
    }
    let prev = null;
    for (const r of reasons) if (/^ranked #/.test(r.reason) && r.t !== prev) { out.push({ t: r.t, pool, kind: "ranked" }); prev = r.t; }
  }
  return out.sort((a, b) => a.t - b.t);
}

export function parseFunnel(text) {
  const out = [];
  for (const l of text.split("\n")) {
    const m = /^\[([^\]]+)\].*funnel\[rank\]: (.*)$/.exec(l);
    if (!m) continue;
    const f = { t: Date.parse(m[1]) };
    for (const [, k, v] of m[2].matchAll(/(\w+)=(\d+)/g)) f[k] = Number(v);
    if (Number.isFinite(f.t)) out.push(f);
  }
  return out.sort((a, b) => a.t - b.t);
}

/** Share of logged cycles whose reconstructed admitted count is within ±1 of the line. */
export function validity(funnel, events, windowMs = CYCLE_WINDOW_MS) {
  const adm = events.filter((e) => e.kind === "admitted").map((e) => e.t);
  let ok = 0, exact = 0, i = 0;
  for (let c = 0; c < funnel.length; c++) {
    const from = funnel[c].t - PAIR_MS, to = Math.min(funnel[c].t + windowMs, funnel[c + 1]?.t ?? Infinity);
    while (i < adm.length && adm[i] < from) i++;
    let k = i;
    while (k < adm.length && adm[k] < to) k++;
    const d = Math.abs(k - i - funnel[c].admitted);
    if (d <= 1) ok++;
    if (d === 0) exact++;
  }
  return { cycles: funnel.length, within1: funnel.length ? ok / funnel.length : null, exact: funnel.length ? exact / funnel.length : null };
}

const median = (xs) => { const s = [...xs].sort((a, b) => a - b), n = s.length; return n ? (n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2) : null; };
export const nearestRank = (xs, p) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.max(0, Math.ceil(p * s.length) - 1)] : null; };

/** Supply reader: { known(t), value(t) } for one metric ("tokens" | "gates" | "universe"). */
export function supplyReader({ funnel, events, deploys, mintOf, metric = "tokens" }) {
  const hours = new Set(funnel.map((f) => Math.floor(f.t / HOUR)));
  const known = (t) => {
    const last = Math.floor((t - 1) / HOUR);
    let n = 0;
    for (let k = 0; k < 24; k++) if (hours.has(last - k)) n++;
    return n >= MIN_HOURS;
  };
  const inWin = (xs, t) => xs.filter((x) => x.t >= t - DAY && x.t < t);
  const value = metric === "tokens"
    ? (t) => new Set([...inWin(events, t).map((e) => mintOf(e.pool)), ...inWin(deploys, t).map((d) => d.mint)]).size
    : (t) => median(inWin(funnel, t).map((f) => f[metric]).filter((v) => v != null));
  return { known, value };
}

/** "low" | "normal" | null (unknown) at time t from past days only. */
export function regimeAt(t, reader, pct = 0.33) {
  if (!reader.known(t)) return { regime: null, why: "coverage" };
  const today = Math.floor(t / DAY) * DAY;
  const hist = [];
  for (let d = 0; d < LOOKBACK_DAYS; d++) {
    const at = today - d * DAY;
    if (at - DAY < FROM_MS) break; // the whole 24 h window must lie in the current admission era
    if (reader.known(at)) hist.push(reader.value(at));
  }
  if (hist.length < MIN_KNOWN_DAYS) return { regime: null, why: "history", days: hist.length };
  const q = reader.value(t), cut = nearestRank(hist, pct), med = median(hist);
  return { regime: q <= cut && q < med ? "low" : "normal", q, cut, med, days: hist.length };
}

const net = (r) => Number(r.pnl_sol_net);
const netPct = (r) => (net(r) / Number(r.amount_sol)) * 100;
const dayOf = (r) => new Date(entryMs(r)).toISOString().slice(0, 10);

export function grade(rows) {
  const low = rows.filter((r) => r.regime === "low").map((r) => r.rec), rest = rows.filter((r) => r.regime === "normal").map((r) => r.rec);
  const diff = (rs) => { const a = rs.filter((x) => x.regime === "low"), b = rs.filter((x) => x.regime === "normal"); return a.length && b.length ? mean(a.map((x) => netPct(x.rec))) - mean(b.map((x) => netPct(x.rec))) : null; };
  const S = (rs) => sum(rs.map(net));
  // the losing cluster that makes the group negative: drop the most negative one
  const woWorst = (key) => withoutTopCluster(low, key, (rs) => -S(rs));
  const [h1, h2] = halves(rows, (r) => entryMs(r.rec)).map((h) => S(h.filter((x) => x.regime === "low").map((x) => x.rec)));
  const ci = clusterCI(rows, (r) => dayOf(r.rec), diff);
  const s = {
    n_low: low.length, n_rest: rest.length, low_days: new Set(low.map(dayOf)).size, low_tokens: new Set(low.map((r) => r.base_mint)).size,
    sum_low: S(low), sum_rest: S(rest), wo_worst_day: woWorst(dayOf), wo_worst_token: woWorst((r) => r.base_mint),
    mean_low: mean(low.map(netPct)), mean_rest: mean(rest.map(netPct)), diff: diff(rows), ci, half1: h1, half2: h2,
    dis_low: share(low, (r) => r.pnl_pct <= -10), dis_rest: share(rest, (r) => r.pnl_pct <= -10),
  };
  s.checks = [
    s.n_low >= 30 && s.low_days >= 10 && s.low_tokens >= 10 && s.n_rest >= 60,
    s.sum_low < 0,
    -(s.wo_worst_day?.value ?? 0) < 0 && -(s.wo_worst_token?.value ?? 0) < 0,
    s.diff != null && s.diff <= -1.5 && ci.hi != null && ci.hi < 0,
    h1 < 0 && h2 < 0,
    s.dis_low != null && s.dis_low >= s.dis_rest,
  ];
  s.verdict = !s.checks[0] ? "insufficient" : s.checks.every(Boolean) ? "met" : !s.checks[1] ? "drop" : "not_met";
  return s;
}

// ─── IO ───────────────────────────────────────────────────────────────────

const gz = (p) => { const b = fs.readFileSync(p); return (b[0] === 0x1f && b[1] === 0x8b ? zlib.gunzipSync(b) : b).toString("utf8"); };
const addTo = (store, pool) => { if (!store.has(pool)) store.set(pool, { snaps: [], reasons: [] }); return store.get(pool); };

export function loadStore({ items, pools, hot }) {
  const store = new Map();
  for (const l of items.split("\n")) {
    const m = /^(rejected-\w+),([^,]+),([^,]+),(.*)$/.exec(l);
    if (!m) continue;
    const e = addTo(store, m[2]), t = Date.parse(m[3]);
    if (!Number.isFinite(t)) continue;
    if (m[1] === "rejected-snaps") e.snaps.push(t); else e.reasons.push({ t, reason: m[4].replace(/^"|"$/g, "") });
  }
  const doc = (pool, d) => {
    const e = addTo(store, pool);
    for (const s of d.snaps || []) if (Number.isFinite(Date.parse(s.ts))) e.snaps.push(Date.parse(s.ts));
    for (const r of d.reasons || []) if (Number.isFinite(Date.parse(r.ts))) e.reasons.push({ t: Date.parse(r.ts), reason: String(r.reason) });
  };
  for (const l of pools.split("\n")) {
    const i = l.indexOf(",");
    if (i > 0) doc(l.slice(0, i), JSON.parse(l.slice(i + 1).replace(/^"|"$/g, "").replace(/""/g, '"')));
  }
  for (const [pool, d] of Object.entries(hot)) doc(pool, d);
  return store;
}

function main() {
  const a = process.argv.slice(2), opt = (k) => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : null; };
  const recs = JSON.parse(fs.readFileSync(opt("--records"), "utf8"));
  const store = loadStore({ items: gz(opt("--items")), pools: gz(opt("--pools")), hot: JSON.parse(fs.readFileSync(opt("--hot"), "utf8")) });
  const events = qualifyingEvents(store).filter((e) => e.t >= FROM_MS);
  const funnel = parseFunnel(gz(opt("--funnel"))).filter((f) => f.t >= FROM_MS);
  if (opt("--list-pools")) {
    fs.writeFileSync(opt("--list-pools"), JSON.stringify([...new Set(events.map((e) => e.pool))]));
    console.log(JSON.stringify({ events: events.length, pools: new Set(events.map((e) => e.pool)).size, validity: validity(funnel, events) }));
    return;
  }
  const mints = JSON.parse(fs.readFileSync(opt("--mints"), "utf8"));
  const bots = recs.filter((r) => isBotDeploy(r) && closeMs(r) >= FROM_MS && num(r.minutes_held) != null && num(r.pnl_sol_net) != null && num(r.amount_sol) > 0);
  const poolMint = new Map(recs.map((r) => [r.pool, r.base_mint]));
  const mintOf = (p) => poolMint.get(p) || mints[p] || p;
  const deploys = recs.filter(isBotDeploy).map((r) => ({ t: entryMs(r), mint: r.base_mint }));
  const valid = validity(funnel, events);
  const run = (metric, pct) => {
    const reader = supplyReader({ funnel, events, deploys, mintOf, metric });
    const rows = [], unknown = {};
    for (const rec of bots) { const g = regimeAt(entryMs(rec), reader, pct); if (g.regime) rows.push({ rec, ...g }); else unknown[g.why] = (unknown[g.why] || 0) + 1; }
    return { metric, pct, unknown, q_low: median(rows.filter((r) => r.regime === "low").map((r) => r.q)), q_rest: median(rows.filter((r) => r.regime === "normal").map((r) => r.q)), ...grade(rows) };
  };
  const primaryMetric = valid.within1 >= 0.9 ? "tokens" : "gates";
  const out = {
    bots: bots.length, validity: valid, primary_metric: primaryMetric, unmapped_pools: new Set(events.map((e) => e.pool).filter((p) => !poolMint.has(p) && !mints[p])).size,
    primary: run(primaryMetric, 0.33),
    sensitivities: [run(primaryMetric, 0.2), run(primaryMetric, 0.5), run("gates", 0.33), run("universe", 0.33)],
  };
  console.log(JSON.stringify(out, (k, v) => (typeof v === "number" ? Math.round(v * 1e4) / 1e4 : v), 1));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
