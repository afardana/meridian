#!/usr/bin/env node
/**
 * scripts/replay/operator_trailing_replay.js — OFFLINE, read-only replay that decides the
 * registered hypothesis docs/experiments/operator-trailing-young.md (a wider trailing take-profit
 * for operator positions in young tokens). The spec is pre-registered; nothing here is tuned.
 *
 * Everything is read from local files in one data directory D (no .env, no DB, no network):
 *   D/records.jsonl     perf records (operator records since 2026-10-04 + every trailing-TP record),
 *                       psql COPY text of scripts/replay/operator_trailing_export_records.sql
 *   D/rows_events.csv   position rows + events of adopted positions (…_export_rows_events.sql)
 *   D/token_ages.json   { <pool>: { token_x, created_at (epoch ms) } } — Meteora pool-discovery
 *                       `token_x.created_at`, one GET per pool (operator_trailing_fetch.js ages)
 *   D/ticks/<position>.csv   own poller ticks: t_ms,active_bin,pnl_pct
 *   D/pool/<position>.csv    pool-wide active-bin changes after the close: t_ms,active_bin
 *                       (both: operator_trailing_fetch.js sql + split, a small batch per query)
 *   D/candles/<position>.json GeckoTerminal OHLCV after the close (operator_trailing_fetch.js candles)
 *
 *   node scripts/replay/operator_trailing_replay.js population --dir D   → D/population.json
 *   node scripts/replay/operator_trailing_replay.js replay --dir D [--json out.json]
 *   node scripts/replay/operator_trailing_replay.js describe --dir D      (model-free tables)
 *
 * Positions are processed one at a time (read a tick file, compute, drop it).
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { confirmPeakStep, bootstrapSumCI } from "./grace_lock_replay.js";

export const FROM = "2026-10-05T00:00:00Z";
export const TO = "2026-11-30T00:00:00Z";
export const YOUNG_HOURS = 72;
export const GRACE_MIN = 60;
export const HORIZON_MS = 6 * 3600_000;
export const MAX_TICK_GAP_MS = 10 * 60_000;
export const MAX_PATH_GAP_MS = 15 * 60_000;
export const JUMP_PP = 15;
export const MISSING_PNL = -99.9;
export const RECONFIRM_MS = 30_000;
export const LATENCY_MS = 15_000;
export const OVERSHOOT_PP = 0.5;
export const STOP_PCT = -15;
export const TAKE_PROFIT_PCT = 45;
export const HARVEST_BINS_ABOVE = 5;
export const HARVEST_MIN_PNL = 1;
export const PUMPED_ABOVE_BINS = 50;
export const OOR_BELOW_MS = 60 * 60_000;
export const FALLBACK_SLIP = 0.003;
export const TIE_SOL = 0.0005;
export const MODEL_BAD_PP = 1.0;
export const REPRO_MS = 3 * 60_000;
export const REPRO_PP = 2;

export const VARIANTS = [
  { id: "V1_2.1_1.0", trigger: 2.1, drop: 1.0 },
  { id: "V2_2.1_2", trigger: 2.1, drop: 2 },
  { id: "V3_2.1_3", trigger: 2.1, drop: 3, primary: true },
  { id: "V4_2.1_5", trigger: 2.1, drop: 5 },
  { id: "V5_2.1_quarter", trigger: 2.1, drop: null, frac: 0.25, minDrop: 1.0 },
  { id: "V6_8_3", trigger: 8, drop: 3 },
];

/** Live trailing parameters in force at time t (ms). */
export function liveParamsAt(t) {
  if (t < Date.parse("2026-11-25T10:29:00Z")) return { id: "live", trigger: 2, drop: 1.5 };
  if (t < Date.parse("2026-11-28T15:19:00Z")) return { id: "live", trigger: 2, drop: 1.0 };
  return { id: "live", trigger: 2.1, drop: 1.0 };
}

export function dropFor(v, peak) {
  if (v.drop != null) return v.drop;
  return Math.max(v.minDrop ?? 0, (v.frac ?? 0) * peak);
}

// ─── input parsing ─────────────────────────────────────────────────────────

/** psql COPY text → JSON objects (COPY doubles every backslash). */
export function parseCopyJsonl(text) {
  return text.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l.replace(/\\\\/g, "\\")));
}

/** Minimal CSV line split (quoted fields with "" escapes). */
export function splitCsvLine(line) {
  const out = [];
  let cur = "", q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) {
      if (ch === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; }
      else cur += ch;
    } else if (ch === '"') q = true;
    else if (ch === ",") { out.push(cur); cur = ""; }
    else cur += ch;
  }
  out.push(cur);
  return out;
}

/** rows_events.csv → { rows: Map(pos → {closed_ms, pool, ...data}), events: Map(pos → [{kind, t}]) } */
export function parseRowsEvents(text) {
  const rows = new Map(), events = new Map();
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const [t, pos, ms, a, j] = splitCsvLine(line);
    if (t === "R") {
      let data = {};
      try { data = JSON.parse(j); } catch { /* keep empty */ }
      rows.set(pos, { closed_ms: ms ? Number(ms) : null, pool: a, ...data });
    } else if (t === "E") {
      if (!events.has(pos)) events.set(pos, []);
      events.get(pos).push({ kind: a, t: Number(ms) });
    }
  }
  for (const list of events.values()) list.sort((x, y) => x.t - y.t);
  return { rows, events };
}

/** t_ms,active_bin,pnl_pct → [{t, a, pnl}] (pnl null when empty). */
export function parseTickCsv(text) {
  const out = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const [t, a, p] = line.split(",");
    const tt = Number(t), aa = a === "" ? null : Number(a);
    if (!Number.isFinite(tt)) continue;
    const pnl = p === "" || p == null ? null : Number(p);
    out.push({ t: tt, a: Number.isFinite(aa) ? aa : null, pnl: Number.isFinite(pnl) ? pnl : null });
  }
  out.sort((x, y) => x.t - y.t);
  return out;
}

// ─── population ────────────────────────────────────────────────────────────

export const isOperator = (r) => r.owner === "operator" || (r.owner == null && r.adopted === true);
const ms = (iso) => { const t = Date.parse(iso); return Number.isFinite(t) ? t : null; };

/**
 * Classify one record. Returns { reason } (excluded) or { reason: null, unit } where unit carries
 * everything the replay needs for that position. Tick-dependent exclusions happen in replay.
 */
export function classifyRecord(rec, { rows, events }, ages, { from = FROM, to = TO } = {}) {
  if (!isOperator(rec)) return { reason: "not_operator" };
  if (rec.rebalance_leg === true) return { reason: "rebalance_leg" };
  const row = rows.get(rec.position) || null;
  const ev = events.get(rec.position) || [];
  const closeMs = row?.closed_ms ?? ms(rec.recorded_at);
  if (closeMs == null) return { reason: "no_close_time" };
  if (closeMs < ms(from) || closeMs >= ms(to)) return { reason: "outside_period" };
  const adoptEv = ev.find((e) => e.kind === "adopt");
  const entryMs = ms(rec.adopted_at) ?? ms(row?.adopted_at) ?? adoptEv?.t ?? null;
  if (entryMs == null) return { reason: "no_entry_time" };
  let createdMs = ms(rec.base_token_created_at), ageSrc = "record";
  if (createdMs == null) {
    const a = ages?.[rec.pool];
    if (a && Number.isFinite(Number(a.created_at)) && (!rec.base_mint || a.token_x === rec.base_mint)) {
      createdMs = Number(a.created_at); ageSrc = "meteora_pool_discovery";
    }
  }
  if (createdMs == null) return { reason: "age_unknown" };
  if (createdMs > entryMs + 5 * 60_000) return { reason: "age_bad" };
  const ageH = Math.max(0, entryMs - createdMs) / 3600_000;
  if (!(ageH < YOUNG_HOURS)) return { reason: "not_young", age_h: ageH };
  if ((rec.straddle_count || 0) > 0) return { reason: "straddled" };
  const lo = Number(rec.bin_range?.min), hi = Number(rec.bin_range?.max), bs = Number(rec.bin_step), C = Number(rec.amount_sol);
  if (!Number.isInteger(lo) || !Number.isInteger(hi) || hi < lo || !(bs > 0) || !(C > 0)) return { reason: "missing_geometry" };
  // grace end: adoption + 60 min, earlier on a release
  let graceEnd = entryMs + GRACE_MIN * 60_000;
  const rel = ev.find((e) => e.kind === "grace_release" && e.t >= entryMs && e.t < graceEnd);
  if (rel) graceEnd = rel.t;
  const relRow = ms(row?.profit_grace_released_at);
  if (relRow != null && relRow >= entryMs && relRow < graceEnd) graceEnd = relRow;
  // cut: first hold or capital change after the grace end (or a hold started before it and still running)
  let cutMs = null, cutKind = null;
  for (const e of ev) {
    if (e.t >= closeMs) break;
    if (e.kind === "hold" && e.t >= entryMs) {
      const t = Math.max(e.t, entryMs);
      if (cutMs == null || t < cutMs) { cutMs = t; cutKind = "hold"; }
      break;
    }
  }
  for (const e of ev) {
    if (e.kind === "capital_change_external" && e.t >= graceEnd && e.t < closeMs) {
      if (cutMs == null || e.t < cutMs) { cutMs = e.t; cutKind = "capital_change"; }
      break;
    }
  }
  const reranges = ev.filter((e) => e.kind === "rebalance_external" && e.t >= entryMs && e.t < closeMs).map((e) => e.t);
  const slip = Number(rec.exit_slippage_sol);
  const recv = Number(rec.exit_swap_sol_received);
  let slipRatio = null;
  if (rec.exit_slippage_sol != null && Number.isFinite(slip) && rec.exit_swap_sol_received != null && Number.isFinite(recv) && recv + slip > 0) {
    slipRatio = Math.min(0.1, Math.max(0, slip / (recv + slip)));
  }
  const fees = Number(rec.fees_sol_true);
  return {
    reason: null,
    unit: {
      position: rec.position, pool: rec.pool, pool_name: rec.pool_name, family: rec.exit_family,
      close_ms: closeMs, entry_ms: entryMs, grace_end_ms: graceEnd, cut_ms: cutMs, cut_kind: cutKind,
      reranges, age_h: ageH, age_src: ageSrc, lo, hi, bin_step: bs, C,
      pnl_pct: Number(rec.pnl_pct), exit_slippage_sol: Number.isFinite(slip) ? slip : 0, slip_ratio: slipRatio,
      fees_sol: Number.isFinite(fees) ? fees : 0, minutes_in_range: Number(rec.minutes_in_range) || null,
      was_held: rec.was_held === true, peak_pnl_pct: rec.peak_pnl_pct ?? null,
    },
  };
}

export function buildPopulation(records, rowsEvents, ages, opts) {
  const units = [], excluded = {};
  for (const r of records) {
    const c = classifyRecord(r, rowsEvents, ages, opts);
    if (c.reason) { excluded[c.reason] = (excluded[c.reason] || 0) + 1; continue; }
    units.push(c.unit);
  }
  units.sort((a, b) => a.close_ms - b.close_ms);
  return { units, excluded };
}

// ─── readings + trailing state machine ─────────────────────────────────────

/** Kept readings with a distinct flag (pnl, bin) and the 30 s reconfirm. */
export function keptReadings(ticks) {
  const out = [];
  let prev = null, lastFresh = null;
  for (const x of ticks) {
    if (x.pnl == null || x.pnl <= MISSING_PNL) continue;
    if (prev && x.pnl - prev.pnl > JUMP_PP) continue;
    let distinct = !prev || prev.pnl !== x.pnl || prev.a !== x.a;
    if (distinct) lastFresh = x.t;
    else if (lastFresh != null && x.t - lastFresh >= RECONFIRM_MS) { distinct = true; lastFresh = x.t; }
    out.push({ t: x.t, a: x.a, pnl: x.pnl, distinct });
    prev = x;
  }
  return out;
}

/** Fresh trailing state at the grace end (peak = first reading after it). */
export function newTrailState(firstPnl) {
  return { peak: firstPnl, pending: null, count: 0, breach: 0, needReset: false };
}

/**
 * One distinct reading through the trailing rule. params: {trigger, drop|frac/minDrop}.
 * Returns { fire: bool, threshold }.
 */
export function trailStep(st, pnl, params) {
  if (st.needReset) { st.peak = pnl; st.pending = null; st.count = 0; st.breach = 0; st.needReset = false; return { fire: false }; }
  confirmPeakStep(st, pnl, 2);
  if (!(st.peak >= params.trigger)) { st.breach = 0; return { fire: false }; }
  const thr = st.peak - dropFor(params, st.peak);
  if (pnl > thr) { st.breach = 0; return { fire: false, threshold: thr }; }
  if (thr - pnl >= OVERSHOOT_PP) return { fire: true, threshold: thr };
  st.breach += 1;
  if (st.breach >= 2) return { fire: true, threshold: thr };
  return { fire: false, threshold: thr };
}

/**
 * Run a trailing rule over the recorded window. paramsAt(t) gives the parameters (the live
 * baseline changes over time; a variant is constant). Returns { fired, fire_t, fire_pnl, exit_pnl,
 * exit_t, exit_a, state } — state is carried into the extension when nothing fired.
 */
export function runRecorded(kept, unit, paramsAt) {
  const end = Math.min(unit.close_ms, unit.cut_ms ?? Infinity);
  const win = kept.filter((r) => r.t >= unit.grace_end_ms && r.t <= end);
  if (!win.length) return { fired: false, state: null, last: null };
  const st = newTrailState(win[0].pnl);
  let ri = 0;
  const rr = unit.reranges.filter((t) => t >= unit.grace_end_ms);
  for (let i = 1; i < win.length; i++) {
    const r = win[i];
    while (ri < rr.length && rr[ri] <= r.t) { st.needReset = true; ri++; }
    if (!r.distinct) continue;
    const out = trailStep(st, r.pnl, paramsAt(r.t));
    if (out.fire) {
      let ex = null;
      for (let j = 0; j < kept.length; j++) { if (kept[j].t >= r.t + LATENCY_MS) { ex = kept[j]; break; } }
      if (!ex || ex.t > unit.close_ms + 60_000) ex = r;
      return { fired: true, fire_t: r.t, fire_pnl: r.pnl, exit_pnl: ex.pnl, exit_t: ex.t, exit_a: ex.a ?? r.a, threshold: out.threshold, peak: st.peak };
    }
  }
  return { fired: false, state: st, last: win[win.length - 1] };
}

/** Largest gap between consecutive raw ticks inside [a, b] (incl. edges). */
export function maxGap(ticks, a, b) {
  let prev = a, g = 0;
  for (const x of ticks) { if (x.t < a) continue; if (x.t > b) break; g = Math.max(g, x.t - prev); prev = x.t; }
  return Math.max(g, b - prev);
}

// ─── bin model ─────────────────────────────────────────────────────────────

/**
 * Passive spot ladder on [lo, hi] with pivot p0: SOL y per bin below p0, u tokens per bin at and
 * above p0 (token price p(i)/p(p0) in SOL units). Liquidity of bin i at its own price:
 * S_i = y (i < p0), u·(1+s)^(i−p0) (i ≥ p0). Value at active bin a (SOL):
 *   V(a) = Σ_{i<a} S_i + ½S_a·(1 + 1) … the active bin is valued at its own price (= S_a)
 *        + Σ_{i>a} S_i·(1+s)^(a−i).
 * A(a) / B(a) are the per-unit y / u coefficients so V = y·A + u·B.
 */
export function ladderCoefs(lo, hi, p0, s, a) {
  let A = 0, B = 0, TA = 0, TB = 0;
  const q = 1 + s;
  for (let i = lo; i <= hi; i++) {
    const unitS = i < p0 ? 1 : Math.pow(q, i - p0);
    let v, tok;
    if (i < a) { v = unitS; tok = 0; }
    else if (i === a) { v = unitS; tok = unitS / 2; }
    else { v = unitS * Math.pow(q, a - i); tok = v; }
    if (i < p0) { A += v; TA += tok; } else { B += v; TB += tok; }
  }
  return { A, B, TA, TB };
}

/**
 * Fit the token/SOL split of the ladder on readings (after the last range change), with the value
 * at the close pinned: V(a_c) = C·(1 + pnl_c/100) − fees. Grid over the share f of V(a_c) carried
 * by the token side at a_c; for each f, residual = pnl − (intercept + k·t + 100·V(a)/C), k ≥ 0
 * (fee accrual), intercept/k by least squares. Returns { y, u, p0, mad_pp, f, n } or null.
 */
export function fitLadder(readings, { lo, hi, bin_step, C, fees }, close) {
  const s = bin_step / 1e4;
  const pts = readings.filter((r) => r.a != null && Number.isFinite(r.pnl));
  if (pts.length < 5 || close?.a == null) return null;
  const p0 = Math.min(hi, Math.max(lo, pts[0].a));
  const Vc = C * (1 + close.pnl / 100) - (fees || 0);
  if (!(Vc > 0)) return null;
  const cc = ladderCoefs(lo, hi, p0, s, close.a);
  const coefs = pts.map((r) => ladderCoefs(lo, hi, p0, s, r.a));
  const t0 = pts[0].t;
  let best = null;
  for (let k = 0; k <= 50; k++) {
    const f = k / 50;
    // f·Vc on the u side (B), (1−f)·Vc on the y side (A) at the close
    const y = cc.A > 0 ? ((1 - f) * Vc) / cc.A : 0;
    const u = cc.B > 0 ? (f * Vc) / cc.B : 0;
    if ((cc.A === 0 && f < 1) || (cc.B === 0 && f > 0)) continue;
    const m = pts.map((r, i) => (100 * (y * coefs[i].A + u * coefs[i].B)) / C);
    const z = pts.map((r, i) => r.pnl - m[i]);
    const x = pts.map((r) => (r.t - t0) / 3600_000);
    const n = z.length, mx = x.reduce((a, b) => a + b, 0) / n, mz = z.reduce((a, b) => a + b, 0) / n;
    let sxx = 0, sxz = 0;
    for (let i = 0; i < n; i++) { sxx += (x[i] - mx) ** 2; sxz += (x[i] - mx) * (z[i] - mz); }
    let slope = sxx > 0 ? sxz / sxx : 0;
    if (slope < 0) slope = 0;
    const icpt = mz - slope * mx;
    const res = z.map((zz, i) => Math.abs(zz - icpt - slope * x[i])).sort((a, b) => a - b);
    const mad = res[Math.floor(res.length / 2)];
    if (!best || mad < best.mad_pp) best = { y, u, p0, s, mad_pp: mad, f, n, lo, hi };
  }
  return best;
}

export function modelValue(fit, a) {
  const c = ladderCoefs(fit.lo, fit.hi, fit.p0, fit.s, a);
  return { V: fit.y * c.A + fit.u * c.B, tok: fit.y * c.TA + fit.u * c.TB };
}

// ─── post-close path ───────────────────────────────────────────────────────

/** Merge pool ticks (preferred) and candle bins into one time-ordered bin path after the close. */
export function buildPath(closeMs, poolTicks, candleBins, horizonMs = HORIZON_MS) {
  const end = closeMs + horizonMs;
  const pts = [];
  for (const p of poolTicks) if (p.t > closeMs && p.t <= end && p.a != null) pts.push({ t: p.t, a: p.a, src: "pool" });
  const poolTimes = pts.map((p) => p.t);
  const nearPool = (t) => {
    let lo = 0, hi = poolTimes.length - 1;
    while (lo <= hi) { const m = (lo + hi) >> 1; if (poolTimes[m] < t) lo = m + 1; else hi = m - 1; }
    const c = [poolTimes[lo - 1], poolTimes[lo]].filter((v) => v != null);
    return c.some((v) => Math.abs(v - t) <= 10 * 60_000);
  };
  for (const c of candleBins) if (c.t > closeMs && c.t <= end && !nearPool(c.t)) pts.push({ t: c.t, a: c.a, src: "candle" });
  pts.sort((x, y) => x.t - y.t);
  return pts;
}

/** Candles [{t (sec or ms), o,h,l,c}] → bin points with O→L→H→C (green) or O→H→L→C (red). */
export function candlesToBins(candles, offset, binStep, tfMs) {
  const lq = Math.log(1 + binStep / 1e4);
  const bin = (p) => Math.round(Math.log(p) / lq + offset);
  const out = [];
  for (const k of candles) {
    const t = k.t < 1e12 ? k.t * 1000 : k.t;
    const seq = k.c >= k.o ? [k.o, k.l, k.h, k.c] : [k.o, k.h, k.l, k.c];
    seq.forEach((p, i) => { if (p > 0) out.push({ t: t + (i * tfMs) / 4, a: bin(p) }); });
  }
  return out;
}

/** Offset so that log(price)/log(1+s) + offset ≈ own active bin, from candles overlapping own ticks. */
export function candleOffset(candles, ownTicks, binStep, tfMs) {
  const lq = Math.log(1 + binStep / 1e4);
  const diffs = [];
  for (const k of candles) {
    const t = k.t < 1e12 ? k.t * 1000 : k.t;
    const near = ownTicks.filter((x) => x.a != null && x.t >= t && x.t < t + tfMs);
    if (!near.length || !(k.c > 0)) continue;
    diffs.push(near[near.length - 1].a - Math.log(k.c) / lq);
  }
  if (diffs.length < 3) return null;
  diffs.sort((a, b) => a - b);
  const offset = diffs[Math.floor(diffs.length / 2)];
  const dev = diffs.map((d) => Math.abs(d - offset)).sort((a, b) => a - b);
  const mad = dev[Math.floor(dev.length / 2)];
  // an anchor that does not hold (e.g. candles quoted the other way round) is not used
  if (mad > 3) return null;
  return { offset, n: diffs.length, mad };
}

// ─── extension ─────────────────────────────────────────────────────────────

/**
 * Continue a variant past the live close on a bin path. Starting reading (pnl_c, a_c) is the last
 * recorded one. Each path point is one distinct reading. Returns { exit_pnl, exit_t, exit_a, rule,
 * in_range_min, end }.
 */
export function extend(state, params, fit, unit, startReading, path, { feeRatePerMin = 0 } = {}) {
  const C = unit.C;
  const V0 = modelValue(fit, startReading.a).V;
  let prevT = startReading.t, prevA = startReading.a, feeAcc = 0, inRangeMin = 0;
  let stopStreak = 0, belowSince = null, last = { t: startReading.t, a: startReading.a, pnl: startReading.pnl };
  for (const p of path) {
    if (p.t - prevT > MAX_PATH_GAP_MS) return { ...last, exit_pnl: last.pnl, exit_t: last.t, exit_a: last.a, rule: "path_gap", in_range_min: inRangeMin };
    const dtMin = (p.t - prevT) / 60_000;
    if (prevA >= unit.lo && prevA <= unit.hi) { inRangeMin += dtMin; feeAcc += feeRatePerMin * dtMin; }
    prevT = p.t; prevA = p.a;
    const pnl = startReading.pnl + (100 * (modelValue(fit, p.a).V - V0 + feeAcc)) / C;
    last = { t: p.t, a: p.a, pnl };
    // stop loss (two distinct readings)
    if (pnl <= STOP_PCT) { stopStreak++; if (stopStreak >= 2) return { exit_pnl: pnl, exit_t: p.t, exit_a: p.a, rule: "stop_loss", in_range_min: inRangeMin }; }
    else stopStreak = 0;
    if (state) {
      const out = trailStep(state, pnl, params);
      if (out.fire) return { exit_pnl: pnl, exit_t: p.t, exit_a: p.a, rule: "trailing", in_range_min: inRangeMin };
    }
    if (pnl >= TAKE_PROFIT_PCT) return { exit_pnl: pnl, exit_t: p.t, exit_a: p.a, rule: "take_profit", in_range_min: inRangeMin };
    if (p.a >= unit.hi + PUMPED_ABOVE_BINS) return { exit_pnl: pnl, exit_t: p.t, exit_a: p.a, rule: "pumped_above", in_range_min: inRangeMin };
    if (p.a >= unit.hi + HARVEST_BINS_ABOVE && pnl >= HARVEST_MIN_PNL) return { exit_pnl: pnl, exit_t: p.t, exit_a: p.a, rule: "harvest", in_range_min: inRangeMin };
    if (p.a < unit.lo) { if (belowSince == null) belowSince = p.t; if (p.t - belowSince >= OOR_BELOW_MS) return { exit_pnl: pnl, exit_t: p.t, exit_a: p.a, rule: "oor_below", in_range_min: inRangeMin }; }
    else belowSince = null;
  }
  return { exit_pnl: last.pnl, exit_t: last.t, exit_a: last.a, rule: "horizon", in_range_min: inRangeMin };
}

/** Exit cost of a modelled exit at bin a: base side value × slip ratio (0 when all SOL). */
export function exitCost(fit, unit, a, pnl) {
  const r = unit.slip_ratio ?? FALLBACK_SLIP;
  if (!fit) return null;
  const m = modelValue(fit, a);
  if (!(m.V > 0) || m.tok <= 1e-12) return 0;
  const scale = (unit.C * (1 + pnl / 100)) / m.V; // value the model at the exit figure
  return Math.max(0, m.tok * Math.min(scale, 2)) * r;
}

export const bookedSol = (u) => (u.C * u.pnl_pct) / 100 - (u.exit_slippage_sol || 0);

// ─── statistics + verdict ──────────────────────────────────────────────────

const sum = (xs) => xs.reduce((s, x) => s + x, 0);

export function summarize(rows) {
  const diff = rows.filter((r) => Math.abs(r.delta) > TIE_SOL).sort((a, b) => a.close_ms - b.close_ms);
  const d = rows.map((r) => r.delta);
  const pos = [...d].filter((x) => x > 0).sort((a, b) => b - a);
  const top2 = sum(pos.slice(0, 2));
  const byPool = new Map();
  for (const r of rows) byPool.set(r.pool_name, (byPool.get(r.pool_name) || 0) + r.delta);
  let bestPool = null, bestPoolSum = -Infinity;
  for (const [k, v] of byPool) if (v > bestPoolSum) { bestPool = k; bestPoolSum = v; }
  const h = Math.floor(diff.length / 2);
  const worst = d.length ? Math.min(...d) : null;
  return {
    n: rows.length,
    n_differ: diff.length,
    pools_differ: new Set(diff.map((r) => r.pool)).size,
    sum: sum(d),
    ci90: bootstrapSumCI(d),
    sum_wo_top2: sum(d) - top2,
    sum_wo_fortnite2: sum(rows.filter((r) => !/^Fortnite2-SOL$/i.test(r.pool_name || "")).map((r) => r.delta)),
    best_pool: bestPool, best_pool_sum: bestPoolSum,
    sum_wo_best_pool: sum(rows.filter((r) => r.pool_name !== bestPool).map((r) => r.delta)),
    better: d.filter((x) => x > TIE_SOL).length,
    worse: d.filter((x) => x < -TIE_SOL).length,
    half1: sum(diff.slice(0, h).map((r) => r.delta)),
    half2: sum(diff.slice(h).map((r) => r.delta)),
    worst,
    worst_name: rows.find((r) => r.delta === worst)?.pool_name ?? null,
  };
}

export function verdict(s, model) {
  const checks = [
    { id: 1, pass: s.n >= 15 && s.n_differ >= 10 && s.pools_differ >= 6, v: `${s.n} / ${s.n_differ} / ${s.pools_differ} pools` },
    { id: 2, pass: s.sum > 0 && s.ci90.lo != null && s.ci90.lo > 0, v: `${s.sum.toFixed(4)} CI ${s.ci90.lo?.toFixed(4)} … ${s.ci90.hi?.toFixed(4)}` },
    { id: 3, pass: s.sum_wo_top2 > 0, v: s.sum_wo_top2.toFixed(4) },
    { id: 4, pass: s.sum_wo_fortnite2 > 0 && s.sum_wo_best_pool > 0, v: `${s.sum_wo_fortnite2.toFixed(4)} / ${s.sum_wo_best_pool.toFixed(4)} (w/o ${s.best_pool})` },
    { id: 5, pass: s.better >= s.worse, v: `${s.better} / ${s.worse}` },
    { id: 6, pass: s.half1 > 0 && s.half2 > 0, v: `${s.half1.toFixed(4)} / ${s.half2.toFixed(4)}` },
    { id: 7, pass: s.worst == null || s.worst >= -0.5 * Math.abs(s.sum) && s.sum > 0, v: `${s.worst?.toFixed(4)} (${s.worst_name})` },
    { id: 8, pass: model.repro_rate >= 0.7 && model.ext_ok_rate >= 0.75, v: `repro ${(100 * model.repro_rate).toFixed(0)} %, ext usable ${(100 * model.ext_ok_rate).toFixed(0)} %` },
  ];
  let v;
  if (!checks[0].pass) v = "insufficient";
  else if (!checks[7].pass) v = "invalid_model";
  else v = checks.every((c) => c.pass) ? "met" : "not_met";
  return { verdict: v, checks };
}

// ─── per-position replay ───────────────────────────────────────────────────

/**
 * Replay one unit. Inputs are already loaded for this position only. Returns a row per variant
 * plus model diagnostics; the caller drops the tick arrays afterwards.
 */
export function replayUnit(unit, ticks, poolTicks, candles) {
  const kept = keptReadings(ticks);
  const diag = { position: unit.position, pool_name: unit.pool_name, family: unit.family };
  const winEnd = Math.min(unit.close_ms, unit.cut_ms ?? Infinity);
  const inWin = kept.filter((r) => r.t >= unit.grace_end_ms && r.t <= winEnd);
  if (unit.grace_end_ms >= winEnd) diag.no_window = true;
  else if (inWin.length < 2) return { excluded: "fewer_than_2_readings", diag };
  else if (maxGap(ticks, unit.grace_end_ms, winEnd) > MAX_TICK_GAP_MS) return { excluded: "tick_gap", diag };

  // baseline reproduction (live trailing closes only)
  if (unit.family === "trailing_tp" && !diag.no_window) {
    const b = runRecorded(kept, unit, liveParamsAt);
    diag.repro = !!(b.fired && Math.abs(b.fire_t - unit.close_ms) <= REPRO_MS && Math.abs(b.exit_pnl - unit.pnl_pct) <= REPRO_PP);
    diag.repro_fire = b.fired ? { dt_s: Math.round((b.fire_t - unit.close_ms) / 1000), pnl: b.exit_pnl } : null;
  }
  // model fit on readings after the last range change, last 120 min before the close
  const lastChange = Math.max(unit.entry_ms, ...unit.reranges.filter((t) => t < unit.close_ms));
  const fitPts = kept.filter((r) => r.t >= Math.max(lastChange, unit.close_ms - 120 * 60_000) && r.t <= unit.close_ms);
  const closeReading = [...kept].reverse().find((r) => r.t <= unit.close_ms + 5_000) || null;
  const fit = closeReading ? fitLadder(fitPts, unit, closeReading) : null;
  diag.fit = fit ? { mad_pp: +fit.mad_pp.toFixed(3), f: fit.f, n: fit.n } : null;
  const modelOk = !!(fit && fit.mad_pp <= MODEL_BAD_PP);
  const booked = bookedSol(unit);

  // post-close path (only built when a variant needs it)
  let path = null;
  const getPath = () => {
    if (path) return path;
    let candleBins = [];
    if (candles?.list?.length) {
      const off = candleOffset(candles.list, kept.filter((r) => r.t >= unit.close_ms - 3600_000 && r.t <= unit.close_ms), unit.bin_step, candles.tf_ms);
      if (off) { candleBins = candlesToBins(candles.list, off.offset, unit.bin_step, candles.tf_ms); diag.candle_offset = { n: off.n, mad_bins: off.mad }; }
      else diag.candle_offset = "unusable";
    }
    path = buildPath(unit.close_ms, poolTicks || [], candleBins);
    diag.path = { points: path.length, pool: path.filter((p) => p.src === "pool").length, candle: path.filter((p) => p.src === "candle").length };
    return path;
  };
  const feeRate = unit.minutes_in_range > 0 ? unit.fees_sol / unit.minutes_in_range : 0;

  const rows = [];
  for (const v of VARIANTS) {
    const row = { variant: v.id, position: unit.position, pool: unit.pool, pool_name: unit.pool_name, close_ms: unit.close_ms, family: unit.family, booked };
    if (diag.no_window) { row.kind = "no_window"; row.delta = 0; row.delta_fees = 0; rows.push(row); continue; }
    const r = runRecorded(kept, unit, () => v);
    if (r.fired) {
      const cost = modelOk ? exitCost(fit, unit, r.exit_a, r.exit_pnl) : unit.exit_slippage_sol;
      const res = (unit.C * r.exit_pnl) / 100 - cost;
      row.kind = "early"; row.exit_pnl = r.exit_pnl; row.exit_t = r.exit_t;
      row.delta = res - booked; row.delta_fees = row.delta;
    } else if (unit.cut_ms != null && unit.cut_ms < unit.close_ms) {
      row.kind = `cut_${unit.cut_kind}`; row.delta = 0; row.delta_fees = 0;
    } else if (unit.family !== "trailing_tp") {
      row.kind = "imposed"; row.delta = 0; row.delta_fees = 0;
    } else {
      // extension
      if (!modelOk || !closeReading) { row.kind = "ext_model_bad"; row.delta = null; rows.push(row); continue; }
      const p = getPath();
      if (!p.length) { row.kind = "ext_no_path"; row.delta = null; rows.push(row); continue; }
      const st0 = r.state ? JSON.parse(JSON.stringify(r.state)) : null;
      const e0 = extend(st0, v, fit, unit, closeReading, p);
      const st1 = r.state ? JSON.parse(JSON.stringify(r.state)) : null;
      const e1 = extend(st1, v, fit, unit, closeReading, p, { feeRatePerMin: feeRate });
      const c0 = e0.rule === "harvest" ? 0 : exitCost(fit, unit, e0.exit_a, e0.exit_pnl);
      const c1 = e1.rule === "harvest" ? 0 : exitCost(fit, unit, e1.exit_a, e1.exit_pnl);
      row.kind = "extension"; row.ext_rule = e0.rule; row.exit_pnl = e0.exit_pnl; row.exit_t = e0.exit_t;
      row.ext_min = Math.round((e0.exit_t - unit.close_ms) / 60_000);
      row.delta = (unit.C * e0.exit_pnl) / 100 - c0 - booked;
      row.delta_fees = (unit.C * e1.exit_pnl) / 100 - c1 - booked;
      row.ext_rule_fees = e1.rule;
    }
    rows.push(row);
  }
  return { rows, diag };
}

// ─── CLI ───────────────────────────────────────────────────────────────────

function readIf(p) { return fs.existsSync(p) ? fs.readFileSync(p, "utf8") : null; }

function cmdPopulation(dir) {
  const records = parseCopyJsonl(fs.readFileSync(path.join(dir, "records.jsonl"), "utf8"));
  const re = parseRowsEvents(fs.readFileSync(path.join(dir, "rows_events.csv"), "utf8"));
  const ages = JSON.parse(readIf(path.join(dir, "token_ages.json")) || "{}");
  const pop = buildPopulation(records, re, ages);
  fs.writeFileSync(path.join(dir, "population.json"), JSON.stringify(pop));
  const fam = {};
  for (const u of pop.units) fam[u.family] = (fam[u.family] || 0) + 1;
  console.log(`population: ${pop.units.length} units; excluded ${JSON.stringify(pop.excluded)}; families ${JSON.stringify(fam)}`);
}

function cmdReplay(dir, jsonOut) {
  const pop = JSON.parse(fs.readFileSync(path.join(dir, "population.json"), "utf8"));
  const allRows = [], diags = [], excluded = {};
  for (const unit of pop.units) {
    const tickText = readIf(path.join(dir, "ticks", `${unit.position}.csv`));
    if (!tickText) { excluded.no_ticks = (excluded.no_ticks || 0) + 1; continue; }
    const ticks = parseTickCsv(tickText);
    const poolText = readIf(path.join(dir, "pool", `${unit.position}.csv`));
    const poolTicks = poolText ? parseTickCsv(poolText).map((x) => ({ t: x.t, a: x.a })) : [];
    const cText = readIf(path.join(dir, "candles", `${unit.position}.json`));
    const candles = cText ? JSON.parse(cText) : null;
    const out = replayUnit(unit, ticks, poolTicks, candles);
    if (out.excluded) { excluded[out.excluded] = (excluded[out.excluded] || 0) + 1; diags.push({ ...out.diag, excluded: out.excluded }); continue; }
    diags.push(out.diag);
    allRows.push(...out.rows);
  }
  const trailingUnits = diags.filter((d) => d.family === "trailing_tp" && !d.excluded && !d.no_window);
  const reproRate = trailingUnits.length ? trailingUnits.filter((d) => d.repro).length / trailingUnits.length : 0;
  const report = { excluded, n_units: diags.filter((d) => !d.excluded).length, repro: { n: trailingUnits.length, rate: reproRate }, variants: [] };
  for (const v of VARIANTS) {
    const rows = allRows.filter((r) => r.variant === v.id);
    const needExt = rows.filter((r) => r.kind === "extension" || r.kind?.startsWith("ext_"));
    const extOk = needExt.length ? needExt.filter((r) => r.kind === "extension").length / needExt.length : 1;
    const usable = rows.filter((r) => r.delta != null);
    const s = summarize(usable);
    const sFees = summarize(usable.map((r) => ({ ...r, delta: r.delta_fees })));
    const kinds = {};
    for (const r of rows) kinds[r.kind] = (kinds[r.kind] || 0) + 1;
    const vd = verdict(s, { repro_rate: reproRate, ext_ok_rate: extOk });
    report.variants.push({ id: v.id, primary: !!v.primary, kinds, ext_ok_rate: extOk, summary: s, summary_fees: { sum: sFees.sum, better: sFees.better, worse: sFees.worse }, verdict: vd });
    const f = (x) => (x == null ? "—" : x.toFixed(4));
    console.log(`${v.id}${v.primary ? " (primary)" : ""}: n ${s.n}, differ ${s.n_differ} (${s.pools_differ} pools), Σ ${f(s.sum)} CI ${f(s.ci90.lo)} … ${f(s.ci90.hi)}, w/o top2 ${f(s.sum_wo_top2)}, w/o Fortnite2 ${f(s.sum_wo_fortnite2)}, w/o best pool ${f(s.sum_wo_best_pool)} (${s.best_pool}), better/worse ${s.better}/${s.worse}, halves ${f(s.half1)} / ${f(s.half2)}, worst ${f(s.worst)} (${s.worst_name}); with fees Σ ${f(sFees.sum)} ${sFees.better}/${sFees.worse}; kinds ${JSON.stringify(kinds)}; ext usable ${(100 * extOk).toFixed(0)} % → ${vd.verdict} [${vd.checks.map((c) => (c.pass ? "P" : "F")).join("")}]`);
  }
  console.log(`units ${report.n_units}; excluded ${JSON.stringify(excluded)}; baseline reproduction ${trailingUnits.filter((d) => d.repro).length}/${trailingUnits.length}`);
  if (jsonOut) fs.writeFileSync(jsonOut, JSON.stringify({ report, diags, rows: allRows }, null, 1));
}

/** Model-free tables: operator trailing closes, re-entries, post-close mcap moves, churn. */
export function describe(records, rowsEvents, ages, { from = FROM, to = TO } = {}) {
  const inP = (r) => { const t = ms(r.recorded_at); return t != null && t >= ms(from) && t < ms(to); };
  const trail = records.filter((r) => r.exit_family === "trailing_tp" && inP(r) && r.rebalance_leg !== true);
  const opEntries = [];
  for (const [pos, row] of rowsEvents.rows) { const t = ms(row.adopted_at); if (t != null) opEntries.push({ pos, pool: row.pool, t }); }
  const recByPos = new Map(records.map((r) => [r.position, r]));
  const groups = { operator_young: [], operator_other: [], operator_age_unknown: [], bot: [] };
  for (const r of trail) {
    if (!isOperator(r)) { groups.bot.push(r); continue; }
    const c = classifyRecord(r, rowsEvents, ages, { from, to });
    if (c.reason === null || c.reason === "straddled") groups.operator_young.push(r);
    else if (c.reason === "not_young") groups.operator_other.push(r);
    else groups.operator_age_unknown.push(r);
  }
  const stat = (xs) => {
    const v = xs.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
    if (!v.length) return { n: 0 };
    return { n: v.length, median: v[Math.floor((v.length - 1) / 2)], mean: v.reduce((a, b) => a + b, 0) / v.length, positive: v.filter((x) => x > 0).length };
  };
  const out = {};
  for (const [g, rs] of Object.entries(groups)) {
    const re10 = [], re60 = [];
    let churnSol = 0, churnN = 0, churnEntryMeasured = 0;
    if (g.startsWith("operator")) {
      for (const r of rs) {
        const close = ms(r.recorded_at);
        const nxt = opEntries.filter((e) => e.pool === r.pool && e.pos !== r.position && e.t >= close - 60_000).sort((a, b) => a.t - b.t)[0];
        if (!nxt) continue;
        const gap = nxt.t - close;
        if (gap <= 10 * 60_000) {
          re10.push(r);
          churnN++;
          churnSol += Number(r.exit_slippage_sol) || 0;
          const nr = recByPos.get(nxt.pos);
          if (nr && Number.isFinite(Number(nr.entry_cost_sol)) && nr.entry_cost_source === "measured") { churnSol += Number(nr.entry_cost_sol); churnEntryMeasured++; }
        }
        if (gap <= 60 * 60_000) re60.push(r);
      }
    }
    out[g] = {
      closes: rs.length,
      reentry_10m: re10.length, reentry_60m: re60.length,
      churn: g.startsWith("operator") ? { n: churnN, sol: churnSol, entry_cost_measured: churnEntryMeasured } : null,
      post_close: {
        m30: stat(rs.map((r) => Number(r.post_close?.m30?.pct))),
        m60: stat(rs.map((r) => Number(r.post_close?.m60?.pct))),
        m180: stat(rs.map((r) => Number(r.post_close?.m180?.pct))),
      },
      pnl_pct: stat(rs.map((r) => Number(r.pnl_pct))),
    };
  }
  return out;
}

function cmdDescribe(dir) {
  const records = parseCopyJsonl(fs.readFileSync(path.join(dir, "records.jsonl"), "utf8"));
  const re = parseRowsEvents(fs.readFileSync(path.join(dir, "rows_events.csv"), "utf8"));
  const ages = JSON.parse(readIf(path.join(dir, "token_ages.json")) || "{}");
  const d = describe(records, re, ages);
  for (const [g, x] of Object.entries(d)) {
    const pc = (s) => (s.n ? `n ${s.n} med ${s.median.toFixed(1)} mean ${s.mean.toFixed(1)} up ${s.positive}` : "n 0");
    console.log(`${g}: closes ${x.closes}, re-entry ≤10m ${x.reentry_10m}, ≤60m ${x.reentry_60m}${x.churn ? `, churn ◎${x.churn.sol.toFixed(4)} over ${x.churn.n} (${x.churn.entry_cost_measured} with a measured entry cost)` : ""}; pnl ${pc(x.pnl_pct)}; mcap +30m ${pc(x.post_close.m30)} | +60m ${pc(x.post_close.m60)} | +180m ${pc(x.post_close.m180)}`);
  }
}

function main() {
  const args = process.argv.slice(2);
  const opt = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
  const dir = opt("--dir", null);
  if (!dir) { console.error("--dir required"); process.exit(2); }
  if (args[0] === "population") cmdPopulation(dir);
  else if (args[0] === "replay") cmdReplay(dir, opt("--json", null));
  else if (args[0] === "describe") cmdDescribe(dir);
  else { console.error("usage: population|replay --dir D"); process.exit(2); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
