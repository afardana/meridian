#!/usr/bin/env node
/**
 * Grader of docs/experiments/trail-start-high-fee.md: what a higher trailing start would have done after the live
 * trailing close. Read-only, on an export (export.sh); no DB, no network.
 *
 *   node scripts/experiments/trail_start_sim.js --input .experiments/status/performance.json
 *        --paths .experiments/status/trail-start-paths.json [--now <ISO>] [--json]
 *
 * Model (registered 2026-12-30; do not tune it here).
 *   The closed position's bins (trail_start_shadow.contents) are valued at the pool's later active bins
 *   (post_close_ticks, about one reading a minute, 6 h): a bin at or under the active one holds SOL worth its
 *   liquidity L_i, a bin above it holds tokens worth L_i × (1 + step)^(active − i). PnL % = PnL at the live close +
 *   100 × (value now − value then + fees) / capital. Fees while held longer = `feeShare` (0.5) × the position's own
 *   fee income per in-range minute before the close, only while in range.
 *   Rules on each reading, in the bot's order: stop (the tightest level in force at the close) → trailing (the
 *   confirmed peak goes on; armed from `start`, closes at peak − the live drop) → take-profit → ≥ 5 bins over the
 *   range with PnL ≥ 1 %, or > 25 bins over it → 60 min under the range → end of the 6 h, at that reading.
 *   Net = capital × PnL % − exit swap. Exit swap = the tier's cost × the token part (half of the active bin). The
 *   same cost is charged to the live close, so only the difference in token part and price counts.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { postClosePath } from "../replay/post_close_path.js";
import { inPopulation, bootstrapSumCI, ownerOf } from "./lib.js";
import { TRAIL_STARTS } from "../../trail-start-shadow.js";

export const PRIMARY_START = 4;
export const PASS = Object.freeze({ minFeePct: 5, minCases: 15, timeArm: "2027-06-30", maxBadShare: 0.2, badPct: -10, maxUngradedShare: 0.2 });
/** Median exit gap of trailing closes 5 Oct – 30 Dec 2026, % of the token value sold (pool-lag study). */
export const TIERS = Object.freeze([
  { id: "< 1 %", below: 1, exitCostPct: 0.4 }, { id: "1 - < 2 %", below: 2, exitCostPct: 0.9 },
  { id: "2 - < 5 %", below: 5, exitCostPct: 1.7 }, { id: ">= 5 %", below: Infinity, exitCostPct: 4.6 },
]);
export const tierOf = (fee) => (fee == null ? null : TIERS.find((t) => fee < t.below));
const HORIZON_MS = 6 * 3600_000, MAX_GAP_MS = 15 * 60_000, BELOW_MS = 60 * 60_000;
const num = (v) => (v == null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));

/** { sol: value, token: its token part } of the stamped bins at active bin `a`, in SOL. */
export function valueAt(contents, binStep, a) {
  const q = 1 + binStep / 1e4;
  const rel = (at) => contents.weights.reduce((s, w, k) => {
    const i = contents.from_bin + k, v = i > at ? w * q ** (at - i) : w;
    return { sol: s.sol + v, token: s.token + (i > at ? v : i === at ? v / 2 : 0) };
  }, { sol: 0, token: 0 });
  const scale = contents.value_sol / rel(contents.value_bin).sol, now = rel(a);
  return { sol: now.sol * scale, token: now.token * scale };
}

/**
 * One record against one start → { status: "same" | "pending" | "ungraded" | "graded", … }.
 * follow / ticks: the position's post_close_follows row and its pool's post_close_ticks rows.
 */
export function compare(r, start, follow, ticks, { now = Date.now(), feeShare = 0.5 } = {}) {
  const s = r.trail_start_shadow, C = num(s.pct_base_sol);
  if (!s.held_starts.includes(start)) return { status: "same" }; // had started: the live rule and this one close together
  const no = (why) => ({ status: "ungraded", why });
  if (r.agent?.deferrals?.length) return no("the position agent deferred a close");
  if (!s.contents || !(C > 0) || !(s.bin_step > 0) || num(s.active_bin) == null) return no("the position's bins are not on record");
  const tier = tierOf(num(s.base_fee_pct));
  if (!tier) return no("base fee unknown");
  if (!follow) return Date.parse(s.at) + HORIZON_MS > now ? { status: "pending" } : no("the pool was not followed");
  const closed = Date.parse(follow.closed_at);
  if (!(Math.abs(closed - Date.parse(s.at)) <= 10 * 60_000)) return no("the followed close is another one");
  const end = Math.min(closed + HORIZON_MS, Date.parse(follow.followed_until));
  if (now < end) return { status: "pending" };

  const lo = s.contents.from_bin, hi = lo + s.contents.weights.length - 1;
  const then = valueAt(s.contents, s.bin_step, s.active_bin);
  const feePerMin = r.minutes_in_range > 0 ? (feeShare * Math.max(0, num(r.fees_sol_true) ?? 0)) / r.minutes_in_range : 0;
  const net = (pnl, v) => (C * pnl) / 100 - (v.token * tier.exitCostPct) / 100;
  const live = net(s.fire_pct, then);
  let prev = { ms: closed, bin: s.active_bin }, peak = s.peak_pct, fees = 0, under = null, last = null;
  const out = (rule, x) => ({ status: "graded", rule, minutes: Math.round((x.ms - closed) / 60_000), pnl_pct: x.pnl, peak_pct: peak, live_net_sol: live, net_sol: net(x.pnl, x.v), net_pct: (100 * net(x.pnl, x.v)) / C, delta_sol: net(x.pnl, x.v) - live });
  for (const p of postClosePath(follow, ticks).path) {
    const ms = Date.parse(p.at);
    if (p.bin == null || ms > end) continue;
    if (ms - prev.ms > MAX_GAP_MS) return no("a gap in the pool's path");
    if (prev.bin >= lo && prev.bin <= hi) fees += (feePerMin * (ms - prev.ms)) / 60_000;
    prev = { ms, bin: p.bin };
    const v = valueAt(s.contents, s.bin_step, p.bin);
    const pnl = s.fire_pct + (100 * (v.sol - then.sol + fees)) / C;
    last = { ms, pnl, v };
    if (s.stop_pct != null && pnl <= s.stop_pct) return out("stop", last);
    peak = Math.max(peak, pnl);
    if (peak >= start && pnl <= peak - s.drop_pct) return out("trailing", last);
    if (s.take_profit_pct > 0 && pnl >= s.take_profit_pct) return out("take_profit", last);
    if ((p.bin >= hi + 5 && pnl >= 1) || p.bin > hi + 25) return out("over the range", last);
    under = p.bin < lo ? under ?? ms : null;
    if (under != null && ms - under >= BELOW_MS) return out("under the range", last);
  }
  if (!last || end - last.ms > MAX_GAP_MS) return no("a gap in the pool's path");
  return out("6 h", last);
}

const sum = (a) => a.reduce((x, y) => x + y, 0);
/** Every start over the records of one tier (records already filtered). */
function summarize(rows, start, paths, opts) {
  const res = rows.map((r) => ({ r, ...compare(r, start, paths.follows.get(r.position), paths.ticks.get(r.pool) ?? [], opts) }));
  const g = res.filter((x) => x.status === "graded");
  const why = {};
  for (const x of res) if (x.status === "ungraded") why[x.why] = (why[x.why] || 0) + 1;
  return { closes: rows.length, held: res.filter((x) => x.status !== "same").length, pending: res.filter((x) => x.status === "pending").length, ungraded: why, graded: g, sum_delta_sol: sum(g.map((x) => x.delta_sol)), better: g.filter((x) => x.delta_sol > 0).length, ci90: bootstrapSumCI(g.map((x) => x.delta_sol)) };
}

export function grade(records, { follows = [], ticks = [] } = {}, { now = Date.now() } = {}) {
  const paths = { follows: new Map(follows.map((f) => [f.position_address, f])), ticks: new Map() };
  for (const t of ticks) { if (!paths.ticks.has(t.pool_address)) paths.ticks.set(t.pool_address, []); paths.ticks.get(t.pool_address).push(t); }
  const all = records.filter((r) => r?.trail_start_shadow && inPopulation({ population: "bot_and_operator" }, r)).sort((a, b) => Date.parse(a.recorded_at) - Date.parse(b.recorded_at));
  const tiers = {};
  for (const id of [...TIERS.map((t) => t.id), "unknown"]) {
    const rows = all.filter((r) => (tierOf(num(r.trail_start_shadow.base_fee_pct))?.id ?? "unknown") === id);
    tiers[id] = Object.fromEntries(TRAIL_STARTS.map((s) => [s, summarize(rows, s, paths, { now })]));
  }
  const high = all.filter((r) => num(r.trail_start_shadow.base_fee_pct) >= PASS.minFeePct);
  const p = summarize(high, PRIMARY_START, paths, { now }), g = p.graded, d = g.map((x) => x.delta_sol);
  const noFees = summarize(high, PRIMARY_START, paths, { now, feeShare: 0 }).sum_delta_sol;
  const byPool = {};
  for (const x of g) byPool[x.r.pool] = (byPool[x.r.pool] || 0) + x.delta_sol;
  const total = sum(d), half = Math.ceil(d.length / 2), halves = [sum(d.slice(0, half)), sum(d.slice(half))];
  const woCase = total - Math.max(0, ...d), woPool = total - Math.max(0, ...Object.values(byPool));
  const gain = sum(d.filter((x) => x > 0)), worst = Math.min(0, ...d), bad = g.filter((x) => x.net_pct <= PASS.badPct).length;
  const lost = sum(Object.values(p.ungraded)), done = g.length + lost;
  const f = (x) => Number(x.toFixed(4)), any = g.length > 0;
  const checks = [
    { name: "1. Σ Δ net > 0", value: f(total), pass: any && total > 0 },
    { name: "2. Σ Δ net > 0 without the best case, and without the best pool", value: `${f(woCase)} / ${f(woPool)}`, pass: any && woCase > 0 && woPool > 0 },
    { name: "3. Σ Δ net > 0 in both halves", value: `${f(halves[0])} / ${f(halves[1])}`, pass: d.length > 1 && halves.every((x) => x > 0) },
    { name: "4. tail: at most 20 % of cases end at or under −10 % net, and the worst case costs at most half of all gains", value: `${bad} of ${g.length}; ${f(worst)} vs ${f(gain)}`, pass: any && bad / g.length <= PASS.maxBadShare && -worst <= gain / 2 },
    { name: "5. Σ Δ net > 0 with no fees earned while held longer", value: f(noFees), pass: any && noFees > 0 },
    { name: "6. at most 20 % of finished cases ungraded", value: `${lost} of ${done}`, pass: any && lost / done <= PASS.maxUngradedShare },
  ];
  const reached = g.length >= PASS.minCases;
  const verdict = !reached ? "insufficient" : checks.every((c) => c.pass) ? "met" : total <= 0 ? "drop" : "not_met";
  return { now: new Date(now).toISOString(), verdict, closed: !reached && now >= Date.parse(PASS.timeArm), n: g.length, need: PASS.minCases, checks, primary: p, tiers };
}

export function format(rep) {
  const s4 = (x) => (x >= 0 ? "+" : "") + x.toFixed(4), L = [`trail-start-high-fee ${rep.now}: ${rep.verdict}${rep.closed ? " (closed insufficient: time arm)" : ""}, ${rep.n} / ${rep.need} graded cases (start ${PRIMARY_START} %, pools >= ${PASS.minFeePct} %)`];
  for (const c of rep.checks) L.push(`  ${c.pass ? "PASS" : "fail"}  ${c.name}: ${c.value}`);
  L.push("", "fee tier     start  closes  held on  graded  better  sum net vs live (90 % range)  not graded");
  for (const [id, starts] of Object.entries(rep.tiers)) for (const [st, t] of Object.entries(starts)) if (t.closes) L.push(`${id.padEnd(12)} ${st} %    ${String(t.closes).padStart(5)}  ${String(t.held).padStart(7)}  ${String(t.graded.length).padStart(6)}  ${String(t.better).padStart(6)}  ${s4(t.sum_delta_sol)} ${t.ci90 ? `(${s4(t.ci90.lo)} … ${s4(t.ci90.hi)})` : ""}  ${JSON.stringify(t.ungraded)}${t.pending ? ` pending ${t.pending}` : ""}`);
  L.push("", "Cases of the primary:");
  for (const x of rep.primary.graded) L.push(`  ${x.r.recorded_at.slice(0, 16)} ${String(x.r.pool_name).padEnd(16)} ${ownerOf(x.r).padEnd(8)} peak ${x.r.trail_start_shadow.peak_pct} % closed ${x.r.trail_start_shadow.fire_pct} % | ${x.rule} after ${x.minutes} min at ${x.pnl_pct.toFixed(2)} % | net ${s4(x.net_sol)} vs ${s4(x.live_net_sol)} = ${s4(x.delta_sol)}`);
  return L.join("\n");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opt = (k) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : null; };
  if (!opt("--input") || !opt("--paths")) { console.error("need --input <performance.json> --paths <trail-start-paths.json>"); process.exit(2); }
  const read = (k) => JSON.parse(fs.readFileSync(opt(k), "utf8"));
  const rep = grade(read("--input"), read("--paths"), { now: opt("--now") ? Date.parse(opt("--now")) : Date.now() });
  console.log(process.argv.includes("--json") ? JSON.stringify(rep, null, 2) : format(rep));
}
