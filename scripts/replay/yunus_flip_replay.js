#!/usr/bin/env node
/**
 * scripts/replay/yunus_flip_replay.js — OFFLINE replay that decides the registered hypothesis
 * docs/experiments/yunus-flip-own-exits.md (the bid-ask flip run with yunus's own exits: take
 * profit +10 %, stop −10 % only after a bounce, max hold 48 h, carried past our live close on the
 * pool's bin path). The spec is pre-registered; nothing here is tuned.
 *
 * Data dir D (local files only; the `candles` command is the only one that touches the network):
 *   D/records.jsonl      scripts/replay/yunus_flip_export_records.sql (psql -At, one JSON per line)
 *   D/ticks.csv.gz       scripts/replay/bidask_flip_export.sql (own poller ticks, epoch s)
 *   D/export_time.txt    ISO time of the export
 *   D/pool_ticks.csv     `node … poolsql --dir D` → psql: pool,t_ms,active_bin (internal pool path)
 *   D/candles/<position>.json  `node … candles --dir D` (GeckoTerminal 5-min OHLCV, 2.5 s apart)
 *
 *   node scripts/replay/yunus_flip_replay.js population --dir D   → D/population.json
 *   node scripts/replay/yunus_flip_replay.js poolsql --dir D       → SQL on stdout
 *   node scripts/replay/yunus_flip_replay.js candles --dir D
 *   node scripts/replay/yunus_flip_replay.js replay --dir D [--json out.json]
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  initLadder, ladderValue, tokenValue, flipAt, accrueCrossing, ownExitSlipRatio, feesSol,
  readTicksFile, bootstrapSumCI, quantile, SOL_MINT,
} from "./bidask_flip_replay.js";
import { candlesToBins, buildPath } from "./operator_trailing_replay.js";

export const FROM = "2026-09-26T00:00:00Z";
export const HORIZON_MS = 48 * 3600_000;
export const TP_PCT = 10;
export const STOP_PCT = -10;
export const GAS_PER_FLIP = 0.0001;
export const FALLBACK_SLIP = 0.003;
export const TIE_SOL = 0.0005;
export const MAX_ERR_PP = 1;
export const MAX_MEDIAN_ERR_PP = 0.5;
export const MAX_FIRST_UNDER_TOP = 10;
export const CANDLE_TF_MS = 300_000;
export const KNOWN_HELD = ["69F2FsPS"];
export const N_MIN = 60;

export const VARIANTS = [
  { id: "V1", N: 15, bounce: 0.05, primary: true },
  { id: "V2", N: 10, bounce: 0.05 },
  { id: "V3", N: null, bounce: 0.05 },
  { id: "V1_B2", N: 15, bounce: 0.10 },
  { id: "V3_B2", N: null, bounce: 0.10 },
];

/** Bins of rise that make a bounce of `frac` (e.g. 0.05) at bin step s (fraction). */
export function bounceBins(frac, s) {
  return Math.ceil(Math.log(1 + frac) / Math.log(1 + s) - 1e-9);
}

// ─── population ───────────────────────────────────────────────────────────

export function classify(rec, ticksByPos, exportMs) {
  if (rec.adopted === true || rec.owner === "operator") return { reason: "adopted" };
  if (rec.rebalance_leg === true) return { reason: "rebalance_leg" };
  const closeMs = Date.parse(rec.recorded_at);
  if (!Number.isFinite(closeMs) || closeMs < Date.parse(FROM)) return { reason: "before_from" };
  const mh = Number(rec.minutes_held);
  if (rec.minutes_held == null || !Number.isFinite(mh)) return { reason: "no_minutes_held" };
  const deployMs = closeMs - mh * 60_000;
  if (deployMs + HORIZON_MS > exportMs) return { reason: "horizon_not_reached" };
  if ((rec.straddle_count || 0) != 0) return { reason: "straddled" };
  if ((rec.rebalance_count || 0) != 0) return { reason: "re_ranged" };
  if (rec.was_held === true || KNOWN_HELD.some((p) => String(rec.position || "").startsWith(p))) return { reason: "held" };
  if (rec.strategy !== "spot" && rec.strategy !== "bid_ask") return { reason: "strategy_not_spot_or_bid_ask" };
  const lo = Number(rec.bin_range?.min), hi = Number(rec.bin_range?.max), bs = Number(rec.bin_step), C = Number(rec.amount_sol);
  if (rec.bin_range?.min == null || !Number.isInteger(lo) || !Number.isInteger(hi) || hi < lo || !(bs > 0) || !(C > 0)) return { reason: "missing_geometry" };
  const ym = rec.asset_profile?.token_y_mint;
  if (ym != null && ym !== SOL_MINT) return { reason: "non_sol_quote" };
  const own = (ticksByPos.get(rec.position) || []).filter((x) => x.t * 1000 >= deployMs - 60_000 && x.t * 1000 <= closeMs);
  if (own.length < 2) return { reason: "fewer_than_2_ticks" };
  if (own[0].t * 1000 > deployMs + 15 * 60_000) return { reason: "first_tick_late" };
  if (own[0].a < hi - MAX_FIRST_UNDER_TOP) return { reason: "first_tick_under_top" };
  return {
    reason: null,
    unit: {
      position: rec.position, pool: rec.pool, pool_name: rec.pool_name, strategy: rec.strategy,
      lo, hi, binStep: bs, C, deployMs, closeMs, pnl_pct: Number(rec.pnl_pct),
      fees: feesSol(rec) ?? 0, r: ownExitSlipRatio(rec) ?? FALLBACK_SLIP, r_own: ownExitSlipRatio(rec) != null,
      exit_family: rec.exit_family ?? null,
      token_age_h: tokenAgeH(rec, deployMs), entry_mcap: Number(rec.entry_mcap ?? rec.signal_snapshot?.mcap) || null,
    },
    own: own.map((x) => ({ t: x.t * 1000, a: x.a })),
  };
}

export function tokenAgeH(rec, deployMs) {
  const a = Number(rec.signal_snapshot?.token_age_hours);
  if (rec.signal_snapshot?.token_age_hours != null && Number.isFinite(a)) return a;
  const c = Date.parse(rec.base_token_created_at);
  if (Number.isFinite(c)) return (deployMs - c) / 3600_000;
  const p = Number(rec.entry_pool_age_h);
  return rec.entry_pool_age_h != null && Number.isFinite(p) ? p : null;
}

// ─── extension path ───────────────────────────────────────────────────────

/** Candle offset from internal reference points [{t ms, a}] (own + pool ticks). */
export function calibrate(candles, refs, binStep, tfMs = CANDLE_TF_MS) {
  const lq = Math.log(1 + binStep / 1e4);
  const sorted = [...refs].sort((x, y) => x.t - y.t);
  const diffs = [];
  let j = 0;
  for (const k of candles) {
    const t = k.t < 1e12 ? k.t * 1000 : k.t;
    while (j < sorted.length && sorted[j].t < t) j++;
    let last = null;
    for (let q = j; q < sorted.length && sorted[q].t < t + tfMs; q++) last = sorted[q];
    if (!last || !(k.c > 0)) continue;
    diffs.push(last.a - Math.log(k.c) / lq);
  }
  if (diffs.length < 3) return null;
  diffs.sort((a, b) => a - b);
  const offset = diffs[Math.floor(diffs.length / 2)];
  const dev = diffs.map((d) => Math.abs(d - offset)).sort((a, b) => a - b);
  const mad = dev[Math.floor(dev.length / 2)];
  if (mad > 3) return null;
  return { offset, n: diffs.length, mad };
}

/**
 * Build the post-close path (t > closeMs, ≤ deploy + 48 h) or { usable: false, why }.
 * candles: [{t sec, o,h,l,c}] or null; poolTicks: [{t ms, a}] for the pool.
 */
export function extensionPath(unit, own, poolTicks, candles) {
  const end = unit.deployMs + HORIZON_MS;
  if (unit.closeMs >= end) return { usable: true, path: [], needed: false, cal: null, minutes: { pool: 0, candle: 0 } };
  if (!candles || !candles.length) return { usable: false, why: "no_candles" };
  const cal = calibrate(candles, [...own, ...poolTicks], unit.binStep);
  if (!cal) return { usable: false, why: "candles_not_calibrated" };
  const after = candles.filter((k) => (k.t < 1e12 ? k.t * 1000 : k.t) + CANDLE_TF_MS > unit.closeMs);
  if (!after.length) return { usable: false, why: "no_candle_after_close" };
  const cBins = candlesToBins(candles, cal.offset, unit.binStep, CANDLE_TF_MS);
  const p = buildPath(unit.closeMs, poolTicks, cBins, end - unit.closeMs);
  let pool = 0, candle = 0;
  for (let i = 0; i < p.length; i++) {
    const nextT = i + 1 < p.length ? p[i + 1].t : end;
    const m = (nextT - p[i].t) / 60_000;
    if (p[i].src === "pool") pool += m; else candle += m;
  }
  return { usable: true, path: p, needed: true, cal, minutes: { pool, candle } };
}

// ─── simulation ───────────────────────────────────────────────────────────

/** Fee constant: recorded fees ÷ passive crossing weight on the own path. */
export function feeConstant(geom, own, fees) {
  const L = initLadder(geom);
  let W = 0;
  for (let k = 1; k < own.length; k++) W += accrueCrossing(L, own[k - 1].a, own[k].a).w;
  return W > 0 ? { c: fees / W, W } : { c: null, W: 0 };
}

/** Baseline V4: passive deployed shape on the own path to the live close. */
export function baseline(unit, own) {
  const geom = { lo: unit.lo, hi: unit.hi, binStep: unit.binStep, C: unit.C, strategy: unit.strategy };
  const L = initLadder(geom);
  const aEnd = own[own.length - 1].a;
  const V = ladderValue(L, aEnd);
  const pnlModel = ((V - unit.C + unit.fees) / unit.C) * 100;
  const exitCost = tokenValue(L, aEnd) * unit.r;
  const net = V - unit.C + unit.fees - exitCost;
  return { net, pnl_model: pnlModel, err: pnlModel - unit.pnl_pct, a_end: aEnd };
}

/**
 * Run one variant. path = own readings (t ≤ close) followed by extension points (post).
 * shape: { lo, hi, strategy }; c: fee constant (null → recorded fees pro rata by time, counted).
 */
export function runVariant(unit, path, variant, { c, shape = null }) {
  const geom = { lo: shape?.lo ?? unit.lo, hi: shape?.hi ?? unit.hi, binStep: unit.binStep, C: unit.C, strategy: shape?.strategy ?? unit.strategy };
  const L = initLadder(geom);
  const s = unit.binStep / 1e4;
  const k = bounceBins(variant.bounce, s);
  const end = unit.deployMs + HORIZON_MS;
  let anchor = geom.hi, low = path[0].a, flips = 0, fees = 0, feesHalfable = 0, gas = 0;
  let exit = null;
  const C = unit.C;
  for (let i = 0; i < path.length; i++) {
    const p = path[i];
    if (p.t > end) break;
    const a = p.a;
    if (i > 0) {
      const acc = accrueCrossing(L, path[i - 1].a, a);
      if (c != null) {
        fees += c * acc.w;
        feesHalfable += c * (p.post ? acc.w : acc.wReshaped);
      }
    }
    if (c == null) {
      // no in-range crossing on the own path: recorded fees accrue by time up to the live close
      fees = unit.fees * Math.min(1, Math.max(0, (p.t - unit.deployMs) / Math.max(1, unit.closeMs - unit.deployMs)));
    }
    low = Math.min(low, a);
    if (variant.N != null && a <= anchor - variant.N) {
      if (flipAt(L, a, "bidask")) { flips++; gas += GAS_PER_FLIP; anchor = a; low = a; }
    }
    const V = ladderValue(L, a);
    const pnl = ((V - C + fees - gas) / C) * 100;
    if (pnl >= TP_PCT) { exit = { i, rule: "take_profit" }; break; }
    if (pnl <= STOP_PCT && a >= low + k) { exit = { i, rule: "stop_after_bounce" }; break; }
  }
  if (!exit) {
    let last = path.length - 1;
    while (last > 0 && path[last].t > end) last--;
    const flat = end - path[last].t > 15 * 60_000;
    exit = { i: last, rule: flat ? "max_hold_flat_tail" : "max_hold" };
  }
  const a = path[exit.i].a;
  const V = ladderValue(L, a);
  const tok = tokenValue(L, a);
  const exitCost = tok * unit.r;
  const net = V - C + fees - gas - exitCost;
  const exitT = exit.rule.startsWith("max_hold") ? Math.min(end, Math.max(path[exit.i].t, end)) : path[exit.i].t;
  return {
    net, net_fee_halved: net - 0.5 * feesHalfable, pnl_net_pct: (net / C) * 100,
    flips, fees, fees_halfable: feesHalfable, gas, exit_cost: exitCost, rule: exit.rule,
    exit_t: exitT, hold_h: (exitT - unit.deployMs) / 3600_000, post_exit: !!path[exit.i].post,
  };
}

/** Full per-position evaluation. */
export function evaluateUnit(unit, own, ext) {
  const geom = { lo: unit.lo, hi: unit.hi, binStep: unit.binStep, C: unit.C, strategy: unit.strategy };
  const fc = feeConstant(geom, own, unit.fees);
  const base = baseline(unit, own);
  const path = [...own.map((x) => ({ t: x.t, a: x.a, post: false })), ...ext.path.map((x) => ({ t: x.t, a: x.a, post: true, src: x.src }))];
  const out = { position: unit.position, pool_name: unit.pool_name, close_ms: unit.closeMs, C: unit.C, base, c_missing: fc.c == null, v: {}, v_sec: {} };
  const sec = { lo: unit.hi - 68, hi: unit.hi, strategy: "bid_ask" };
  for (const v of VARIANTS) {
    out.v[v.id] = runVariant(unit, path, v, { c: fc.c });
    out.v_sec[v.id] = runVariant(unit, path, v, { c: fc.c, shape: sec });
  }
  return out;
}

// ─── statistics + verdict ─────────────────────────────────────────────────

const sum = (xs) => xs.reduce((s, x) => s + x, 0);

/** Compare variant A against reference B (or the baseline) over rows. */
export function compare(rows, a, b = "base", key = "v") {
  const sorted = [...rows].sort((x, y) => x.close_ms - y.close_ms);
  const val = (r, id, f = "net") => (id === "base" ? r.base.net : r[key][id][f]);
  const d = sorted.map((r) => val(r, a) - val(r, b));
  const dHalf = sorted.map((r) => val(r, a, "net_fee_halved") - (b === "base" ? r.base.net : r[key][b].net));
  const n = d.length, h = Math.floor(n / 2);
  const desc = [...d].sort((x, y) => y - x);
  const disA = sorted.filter((r) => (b === "base" || true) && (val(r, a) / r.C) * 100 <= -10).length;
  const disB = sorted.filter((r) => (val(r, b) / r.C) * 100 <= -10).length;
  return {
    n, sum: sum(d), sum_wo2: sum(desc.slice(2)), largest2: desc.slice(0, 2),
    better: d.filter((x) => x > TIE_SOL).length, worse: d.filter((x) => x < -TIE_SOL).length,
    half1: sum(d.slice(0, h)), half2: sum(d.slice(h)),
    fee_halved: sum(dHalf), dis_a: n ? disA / n : 0, dis_b: n ? disB / n : 0,
    ci: bootstrapSumCI(d), worst: n ? Math.min(...d) : null,
  };
}

export function checksFor(s) {
  return [
    { id: 2, pass: s.sum > 0 }, { id: 3, pass: s.sum_wo2 > 0 }, { id: 4, pass: s.better >= s.worse },
    { id: 5, pass: s.half1 > 0 && s.half2 > 0 }, { id: 6, pass: s.fee_halved > 0 },
    { id: 7, pass: s.dis_a <= s.dis_b + 0.03 },
  ];
}

export function verdict(rows, medianErr) {
  const v1 = compare(rows, "V1"), v3 = compare(rows, "V3"), v13 = compare(rows, "V1", "V3");
  const c1 = { id: 1, pass: rows.length >= N_MIN };
  const ch = [c1, ...checksFor(v1), { id: 8, pass: v13.sum > 0 }];
  let verdictStr;
  if (!(medianErr <= MAX_MEDIAN_ERR_PP)) verdictStr = "invalid_model";
  else if (!c1.pass) verdictStr = "insufficient";
  else if (ch.every((c) => c.pass)) verdictStr = "met";
  else if (ch.slice(0, 7).every((c) => c.pass) && !ch[7].pass && checksFor(v3).every((c) => c.pass)) verdictStr = "exit_policy_not_flip";
  else verdictStr = "not_met";
  return { verdict: verdictStr, checks: ch, v1, v3, v13, v3_checks: checksFor(v3) };
}

// ─── IO commands ──────────────────────────────────────────────────────────

const readJsonl = (p) => fs.readFileSync(p, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));

function loadPopulation(D) {
  const recs = readJsonl(path.join(D, "records.jsonl"));
  const { byPos } = readTicksFile(path.join(D, "ticks.csv.gz"));
  const exportMs = Date.parse(fs.readFileSync(path.join(D, "export_time.txt"), "utf8").trim());
  const counts = {}, units = [];
  for (const r of recs) {
    const c = classify(r, byPos, exportMs);
    counts[c.reason ?? "included_pre_extension"] = (counts[c.reason ?? "included_pre_extension"] || 0) + 1;
    if (!c.reason) units.push({ ...c.unit, own: c.own });
  }
  return { units, counts, n_records: recs.length };
}

function cmdPopulation(D) {
  const { units, counts, n_records } = loadPopulation(D);
  fs.writeFileSync(path.join(D, "population.json"), JSON.stringify({ n_records, counts, units: units.map(({ own, ...u }) => u) }));
  console.log(JSON.stringify({ n_records, counts }, null, 1));
}

function cmdPoolSql(D) {
  const pop = JSON.parse(fs.readFileSync(path.join(D, "population.json"), "utf8"));
  const ok = (s) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s);
  const pools = [...new Set(pop.units.map((u) => u.pool).filter(ok))];
  const list = pools.map((p) => `'${p}'`).join(",");
  process.stdout.write(`copy (
 select pool_address, t, active_bin from (
  select pool_address, round(extract(epoch from ts)*1000)::bigint t, active_bin,
    lag(active_bin) over (partition by pool_address order by ts, id) pb
  from price_ticks where pool_address in (${list}) and active_bin is not null and ts >= '2026-09-25'
 ) s where pb is null or pb <> active_bin
 union all
 select pool_address, round(extract(epoch from at)*1000)::bigint, active_bin from post_close_ticks
  where pool_address in (${list}) and seen and active_bin is not null
 order by 1, 2
) to stdout with csv;\n`);
}

async function cmdCandles(D) {
  const pop = JSON.parse(fs.readFileSync(path.join(D, "population.json"), "utf8"));
  const out = path.join(D, "candles");
  fs.mkdirSync(out, { recursive: true });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const SPAN_S = 1000 * (CANDLE_TF_MS / 1000);
  // one request per pool covers up to 1000 × 5 min ≈ 83 h: latest deploy first, reused for earlier ones
  const units = [...pop.units].sort((a, b) => (a.pool < b.pool ? -1 : a.pool > b.pool ? 1 : b.deployMs - a.deployMs));
  const fetched = new Map(); // pool → [{ before_s, list, status, base, quote }]
  let done = 0, reused = 0;
  for (const u of units) {
    const f = path.join(out, `${u.position}.json`);
    if (fs.existsSync(f)) continue;
    const before = Math.floor((u.deployMs + HORIZON_MS + 3600_000) / 1000);
    const from = (u.deployMs - 3600_000) / 1000;
    const hit = (fetched.get(u.pool) || []).find((x) => x.before_s >= before && x.before_s - SPAN_S <= from && x.status === 200);
    let rec = hit;
    if (!hit) {
      const url = `https://api.geckoterminal.com/api/v2/networks/solana/pools/${u.pool}/ohlcv/minute?aggregate=5&limit=1000&before_timestamp=${before}&currency=token`;
      let j = null, status = null;
      for (let a = 0; a < 6; a++) {
        try {
          const res = await fetch(url, { headers: { accept: "application/json", "user-agent": "replay-study" } });
          status = res.status;
          if (res.status === 429) { await sleep(30_000); continue; }
          j = res.ok ? await res.json() : null;
        } catch (e) { status = String(e).slice(0, 80); }
        break;
      }
      const list = (j?.data?.attributes?.ohlcv_list || []).map(([t, o, h, l, c]) => ({ t, o, h, l, c })).sort((a, b) => a.t - b.t);
      rec = { before_s: before, list, status, base: j?.meta?.base?.address ?? null, quote: j?.meta?.quote?.address ?? null };
      if (!fetched.has(u.pool)) fetched.set(u.pool, []);
      fetched.get(u.pool).push(rec);
      done++;
      await sleep(2500);
    } else reused++;
    fs.writeFileSync(f, JSON.stringify({ status: rec.status, base: rec.base, quote: rec.quote, list: rec.list.filter((k) => k.t >= from && k.t <= before) }));
    if ((done + reused) % 25 === 0) console.log(`candles fetched ${done}, reused ${reused}`);
  }
  console.log(`candles fetched ${done}, reused ${reused}`);
}

function loadPoolTicks(D) {
  const p = path.join(D, "pool_ticks.csv");
  const m = new Map();
  if (!fs.existsSync(p)) return m;
  for (const line of fs.readFileSync(p, "utf8").split("\n")) {
    if (!line) continue;
    const [pool, t, a] = line.split(",");
    if (!m.has(pool)) m.set(pool, []);
    m.get(pool).push({ t: Number(t), a: Number(a) });
  }
  return m;
}

export function inHisUniverse(u) {
  return u.token_age_h != null && u.token_age_h >= 48 && u.token_age_h <= 72 && u.entry_mcap != null && u.entry_mcap > 300_000;
}

function cmdReplay(D, jsonOut) {
  const { units, counts } = loadPopulation(D);
  const poolTicks = loadPoolTicks(D);
  const excl = { ...counts };
  delete excl.included_pre_extension;
  const rows = [];
  const cov = { pool_min: 0, candle_min: 0, not_needed: 0, mad: [] };
  for (const u of units) {
    const f = path.join(D, "candles", `${u.position}.json`);
    const cj = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : null;
    const pt = (poolTicks.get(u.pool) || []).filter((x) => x.t >= u.deployMs - 3600_000 && x.t <= u.deployMs + HORIZON_MS + 3600_000);
    const ext = extensionPath(u, u.own, pt, cj?.list || null);
    if (!ext.usable) { excl[`no_extension_path:${ext.why}`] = (excl[`no_extension_path:${ext.why}`] || 0) + 1; continue; }
    const base = baseline(u, u.own);
    if (!(Math.abs(base.err) <= MAX_ERR_PP)) { excl.model_error = (excl.model_error || 0) + 1; continue; }
    if (!ext.needed) cov.not_needed++;
    cov.pool_min += ext.minutes.pool; cov.candle_min += ext.minutes.candle;
    if (ext.cal) cov.mad.push(ext.cal.mad);
    const r = evaluateUnit(u, u.own, ext);
    r.exit_family = u.exit_family; r.his_universe = inHisUniverse(u); r.token_age_h = u.token_age_h; r.entry_mcap = u.entry_mcap;
    r.err = base.err; r.r_own = u.r_own;
    rows.push(r);
  }
  const errs = rows.map((r) => Math.abs(r.err));
  const medErr = quantile(errs, 0.5);
  const V = verdict(rows, medErr);
  const report = {
    n: rows.length, excluded: excl, coverage: { ...cov, mad_median: quantile(cov.mad, 0.5), mad: undefined },
    model: { median_abs_err: medErr, p90_abs_err: quantile(errs, 0.9) },
    verdict: V.verdict, checks: V.checks,
    table: {},
    table_secondary: {},
    v3_checks: V.v3_checks,
    capital: sum(rows.map((r) => r.C)),
    base_sum: sum(rows.map((r) => r.base.net)),
  };
  for (const v of VARIANTS) {
    report.table[v.id] = { ...compare(rows, v.id), ...variantStats(rows, v.id, "v") };
    report.table_secondary[v.id] = { ...compare(rows, v.id, "base", "v_sec"), ...variantStats(rows, v.id, "v_sec") };
  }
  report.v1_minus_v3 = V.v13;
  report.v2_minus_v3 = compare(rows, "V2", "V3");
  const his = rows.filter((r) => r.his_universe);
  report.his_universe = his.length ? { n: his.length, v1: compare(his, "V1"), v3: compare(his, "V3"), v1_v3: compare(his, "V1", "V3") } : { n: 0 };
  const fam = {};
  for (const r of rows) {
    const k = r.exit_family || "unknown";
    fam[k] ??= { n: 0, sum: 0 };
    fam[k].n++; fam[k].sum += r.v.V1.net - r.base.net;
  }
  report.by_live_family = fam;
  report.top = [...rows].map((r) => ({ p: r.pool_name, pos: r.position.slice(0, 8), d: r.v.V1.net - r.base.net, rule: r.v.V1.rule, flips: r.v.V1.flips }))
    .sort((a, b) => b.d - a.d);
  report.top = { best: report.top.slice(0, 5), worst: report.top.slice(-5) };
  console.log(JSON.stringify(report, (k, v) => (typeof v === "number" ? Math.round(v * 1e4) / 1e4 : v), 1));
  if (jsonOut) fs.writeFileSync(jsonOut, JSON.stringify({ report, rows }));
}

function variantStats(rows, id, key) {
  const vs = rows.map((r) => r[key][id]);
  const rules = {};
  for (const v of vs) rules[v.rule] = (rules[v.rule] || 0) + 1;
  const holds = vs.map((v) => v.hold_h);
  return {
    variant_sum_net: sum(vs.map((v) => v.net)), flips: sum(vs.map((v) => v.flips)), flipped_positions: vs.filter((v) => v.flips > 0).length,
    fees: sum(vs.map((v) => v.fees)), gas: sum(vs.map((v) => v.gas)), exit_cost: sum(vs.map((v) => v.exit_cost)),
    rules, hold_h: { p10: quantile(holds, 0.1), p50: quantile(holds, 0.5), p90: quantile(holds, 0.9), mean: holds.length ? sum(holds) / holds.length : null },
    exits_after_live_close: vs.filter((v) => v.post_exit).length,
  };
}

function main() {
  const args = process.argv.slice(2);
  const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null; };
  const D = opt("--dir");
  const cmd = args[0];
  if (!D) { console.error("--dir required"); process.exit(2); }
  if (cmd === "population") cmdPopulation(D);
  else if (cmd === "poolsql") cmdPoolSql(D);
  else if (cmd === "candles") return cmdCandles(D);
  else if (cmd === "replay") cmdReplay(D, opt("--json"));
  else { console.error("usage: population | poolsql | candles | replay  --dir D"); process.exit(2); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
