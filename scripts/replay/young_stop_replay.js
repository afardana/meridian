#!/usr/bin/env node
/**
 * scripts/replay/young_stop_replay.js — OFFLINE, read-only replay that grades the registered
 * hypothesis docs/experiments/young-token-wider-stop.md (a −25 % stop for positions whose base
 * token was < 72 h old at entry, instead of the −15 % stop / −10 % young-token stop). The spec is
 * pre-registered; nothing here is tuned. Machinery reused from operator_trailing_replay.js
 * (readings, passive bin model + fit, candle → bin mapping, exit cost, trailing state machine).
 *
 * Data directory D (no .env, no DB, no network in `population` / `replay` / `describe`):
 *   D/records.jsonl      perf records (young_stop_export_records.sql, psql COPY text)
 *   D/rows_events.csv    position rows + events (young_stop_export_rows_events.sql)
 *   D/token_ages.json    { <pool>: { token_x, created_at } } — Meteora pool discovery (`fetch ages`)
 *   D/summary.csv        per unit: position,kind,t_ms,active_bin,pnl_pct ('C' count rows + last-60-min ticks)
 *   D/ticks/<pos>.csv    own poller ticks of stop closes: t_ms,active_bin,pnl_pct
 *   D/pool/<pos>.csv     pool active-bin changes (price_ticks, any position) for 6 h after the close
 *   D/pct/<pos>.csv      post_close_ticks of the pool for 6 h after the close: t_ms,active_bin
 *   D/candles/<pos>.json GeckoTerminal OHLCV after the close
 *
 *   node scripts/replay/young_stop_replay.js fetch ages --dir D
 *   node scripts/replay/young_stop_replay.js population --dir D
 *   node scripts/replay/young_stop_replay.js sql summary|ticks|pool|pct <batch> <size> --dir D   (prints one COPY query)
 *   node scripts/replay/young_stop_replay.js split <outDir>      (stdin CSV "position,…" → outDir/<position>.csv)
 *   node scripts/replay/young_stop_replay.js fetch candles --dir D
 *   node scripts/replay/young_stop_replay.js replay --dir D [--json out.json]
 */
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import {
  parseCopyJsonl, parseRowsEvents, parseTickCsv, keptReadings, maxGap, fitLadder, modelValue,
  buildPath, candlesToBins, candleOffset, exitCost, liveParamsAt, trailStep, newTrailState,
} from "./operator_trailing_replay.js";
import { bootstrapSumCI } from "./grace_lock_replay.js";
import { fillSteadyGaps } from "../../db/tick-dedupe.js";

export const FROM = "2026-10-05T00:00:00Z";
export const TO = "2026-12-15T00:00:00Z";
export const YOUNG_HOURS = 72;
export const ADOPT_GRACE_MIN = 60;
/** profitGraceStopLossMode=paused shipped with b74fbb5 (2026-10-17 19:56 WIB); before it the stop ran in the grace. */
export const STOP_PAUSE_FROM_MS = Date.parse("2026-10-17T13:00:00Z");
export const RUNS_STORAGE_FROM_MS = Date.parse("2026-12-01T00:00:00Z");
export const POLL_CADENCE_MS = 5_000;
export const HORIZON_MS = 6 * 3600_000;
export const MAX_TICK_GAP_MS = 10 * 60_000;
export const LAST_WINDOW_MS = 60 * 60_000;
export const MAX_PATH_GAP_MS = 15 * 60_000;
export const LATENCY_MS = 15_000;
export const LIVE_STOP_PCT = -15;
export const YOUNG_STOP_PCT = -10;
export const YOUNG_STOP_MAX_AGE_H = 12;
export const TAKE_PROFIT_PCT = 45;
export const HARVEST_BINS_ABOVE = 5;
export const HARVEST_MIN_PNL = 1;
export const PUMPED_ABOVE_BINS = 50;
export const OOR_BELOW_MS = 60 * 60_000;
export const TIE_SOL = 0.0005;
export const MODEL_BAD_PP = 1.0;
export const REPRO_MS = 3 * 60_000;
export const REPRO_PP = 2;
export const STOP_FAMILIES = new Set(["stop_loss", "young_stop"]);

export const VARIANTS = [
  { id: "V1_-25", stop: -25, primary: true },
  { id: "V2_-20", stop: -20 },
  { id: "V3_-30", stop: -30 },
  { id: "V4_none", stop: null },
  { id: "V5_-25_vol3", stop: -25, minVolatility: 3 },
];

const ms = (v) => { if (v == null || v === "") return null; const t = typeof v === "number" ? v : Date.parse(v); return Number.isFinite(t) ? t : null; };
export const isOperator = (r) => r.owner === "operator" || (r.owner == null && r.adopted === true);

// ─── population ────────────────────────────────────────────────────────────

export function classifyRecord(rec, { rows, events }, ages, { from = FROM, to = TO } = {}) {
  if (rec.rebalance_leg === true) return { reason: "rebalance_leg" };
  const recMs = ms(rec.recorded_at);
  if (recMs == null || recMs < ms(from) || recMs >= ms(to)) return { reason: "outside_period" };
  const row = rows.get(rec.position) || null;
  const ev = events.get(rec.position) || [];
  const owner = isOperator(rec) ? "operator" : "bot";
  const closeMs = row?.closed_ms ?? recMs;
  let entryMs;
  if (owner === "operator") entryMs = ms(rec.adopted_at) ?? ms(row?.adopted_at) ?? ev.find((e) => e.kind === "adopt")?.t ?? null;
  else entryMs = ms(row?.deployed_at) ?? ev.find((e) => e.kind === "deploy")?.t ?? (Number.isFinite(Number(rec.minutes_held)) ? recMs - Number(rec.minutes_held) * 60_000 : null);
  if (entryMs == null) return { reason: "no_entry_time" };
  let createdMs = ms(rec.base_token_created_at), ageSrc = "record";
  if (createdMs == null) {
    const a = ages?.[rec.pool];
    if (a && Number.isFinite(Number(a.created_at)) && rec.base_mint && a.token_x === rec.base_mint) { createdMs = Number(a.created_at); ageSrc = "meteora_pool_discovery"; }
  }
  if (createdMs == null) return { reason: "age_unknown" };
  if (createdMs > entryMs + 5 * 60_000) return { reason: "age_bad" };
  const ageH = Math.max(0, entryMs - createdMs) / 3600_000;
  if (!(ageH < YOUNG_HOURS)) return { reason: "not_young", age_h: ageH };
  if ((rec.straddle_count || 0) > 0) return { reason: "straddled" };
  const lo = Number(rec.bin_range?.min), hi = Number(rec.bin_range?.max), bs = Number(rec.bin_step), C = Number(rec.amount_sol);
  if (!Number.isInteger(lo) || !Number.isInteger(hi) || hi < lo || !(bs > 0) || !(C > 0)) return { reason: "missing_geometry" };

  // adoption grace (operator only): entry + 60 min, earlier on a release
  let graceEnd = null;
  if (owner === "operator") {
    graceEnd = entryMs + ADOPT_GRACE_MIN * 60_000;
    const rel = ev.find((e) => e.kind === "grace_release" && e.t >= entryMs && e.t < graceEnd);
    if (rel) graceEnd = rel.t;
    const relRow = ms(row?.profit_grace_released_at);
    if (relRow != null && relRow >= entryMs && relRow < graceEnd) graceEnd = relRow;
  }
  // stop-active start: the grace end when the pause mode was in force then, else the entry
  const stopStart = graceEnd != null && STOP_PAUSE_FROM_MS <= entryMs ? graceEnd : entryMs;
  // cut: first hold (≥ entry) or capital change (≥ stop-active start) before the close
  let cutMs = null, cutKind = null;
  const hold = ev.find((e) => e.kind === "hold" && e.t >= entryMs && e.t < closeMs);
  if (hold) { cutMs = hold.t; cutKind = "hold"; }
  const cap = ev.find((e) => e.kind === "capital_change_external" && e.t >= stopStart && e.t < closeMs);
  if (cap && (cutMs == null || cap.t < cutMs)) { cutMs = cap.t; cutKind = "capital_change"; }
  const reranges = ev.filter((e) => e.kind === "rebalance_external" && e.t >= entryMs && e.t < closeMs).map((e) => e.t);

  const slip = Number(rec.exit_slippage_sol), recv = Number(rec.exit_swap_sol_received);
  let slipRatio = null;
  if (rec.exit_slippage_sol != null && Number.isFinite(slip) && rec.exit_swap_sol_received != null && Number.isFinite(recv) && recv + slip > 0) slipRatio = Math.min(0.1, Math.max(0, slip / (recv + slip)));
  const fees = Number(rec.fees_sol_true);
  const tokAgeDeploy = Number(row?.token_age_hours_at_deploy);
  const youngStopApplies = owner === "bot" && Number.isFinite(tokAgeDeploy) && tokAgeDeploy < YOUNG_STOP_MAX_AGE_H;
  return {
    reason: null,
    unit: {
      position: rec.position, pool: rec.pool, pool_name: rec.pool_name, owner, family: rec.exit_family ?? null,
      is_stop: STOP_FAMILIES.has(rec.exit_family), close_ms: closeMs, recorded_ms: recMs, entry_ms: entryMs,
      grace_end_ms: graceEnd, stop_start_ms: stopStart, cut_ms: cutMs, cut_kind: cutKind, reranges,
      age_h: ageH, age_src: ageSrc, lo, hi, bin_step: bs, C, pnl_pct: Number(rec.pnl_pct),
      exit_slippage_sol: Number.isFinite(slip) ? slip : 0, slip_ratio: slipRatio,
      fees_sol: Number.isFinite(fees) ? fees : 0, minutes_in_range: Number(rec.minutes_in_range) || null,
      volatility: Number.isFinite(Number(rec.volatility)) ? Number(rec.volatility) : null,
      live_threshold: youngStopApplies ? YOUNG_STOP_PCT : LIVE_STOP_PCT, young_stop_applies: youngStopApplies,
      post_close: rec.post_close ?? null,
    },
  };
}

export function buildPopulation(records, rowsEvents, ages, opts) {
  const units = [], excluded = {};
  for (const r of records) {
    const c = classifyRecord(r, rowsEvents, ages, opts);
    if (c.reason) { if (c.reason !== "outside_period") excluded[c.reason] = (excluded[c.reason] || 0) + 1; continue; }
    units.push(c.unit);
  }
  units.sort((a, b) => a.close_ms - b.close_ms);
  return { units, excluded };
}

// ─── stop semantics ────────────────────────────────────────────────────────

/** Stop is paused at t by the adoption grace only while the pause mode was in force. */
export function stopPausedAt(unit, t) {
  return unit.grace_end_ms != null && t >= STOP_PAUSE_FROM_MS && t >= unit.entry_ms && t < unit.grace_end_ms;
}

/** One distinct reading through a stop rule: fires on the second consecutive distinct reading ≤ threshold. */
export function stopStep(st, pnl, threshold) {
  if (threshold == null) return false;
  if (pnl <= threshold) { st.streak += 1; return st.streak >= 2; }
  st.streak = 0;
  return false;
}

/**
 * Run a stop threshold over the recorded readings [entry, until]. Returns { fired, fire_t, fire_pnl,
 * exit_t, exit_pnl, exit_a, state }. Exit figure = the first reading ≥ 15 s after the fire.
 */
export function runStopRecorded(kept, unit, threshold, until) {
  const st = { streak: 0 };
  for (let i = 0; i < kept.length; i++) {
    const r = kept[i];
    if (r.t < unit.entry_ms) continue;
    if (r.t > until) break;
    if (!r.distinct) continue;
    if (stopPausedAt(unit, r.t)) { st.streak = 0; continue; }
    if (stopStep(st, r.pnl, threshold)) {
      let ex = null;
      for (let j = i; j < kept.length; j++) if (kept[j].t >= r.t + LATENCY_MS) { ex = kept[j]; break; }
      if (!ex || ex.t > unit.close_ms + 120_000) ex = r;
      return { fired: true, fire_t: r.t, fire_pnl: r.pnl, exit_t: ex.t, exit_pnl: ex.pnl, exit_a: ex.a ?? r.a, state: st };
    }
  }
  return { fired: false, state: st };
}

/** Live trailing state at the close (not stopped on a would-fire; breach count cleared). */
export function trailingStateAt(kept, unit) {
  const start = unit.grace_end_ms ?? unit.entry_ms;
  const win = kept.filter((r) => r.t >= start && r.t <= unit.close_ms);
  if (!win.length) return { state: null, simFired: false };
  const st = newTrailState(win[0].pnl);
  let ri = 0, simFired = false;
  const rr = unit.reranges.filter((t) => t >= start);
  for (let i = 1; i < win.length; i++) {
    const r = win[i];
    while (ri < rr.length && rr[ri] <= r.t) { st.needReset = true; ri++; }
    if (!r.distinct) continue;
    if (trailStep(st, r.pnl, liveParamsAt(r.t)).fire) { simFired = true; st.breach = 0; }
  }
  st.breach = 0;
  return { state: st, simFired };
}

/** Start of the below-range stretch the close reading sits in (null when in range). */
export function belowSinceAt(kept, unit) {
  let since = null;
  for (const r of kept) {
    if (r.t > unit.close_ms) break;
    if (r.a == null) continue;
    if (r.a < unit.lo) { if (since == null) since = r.t; } else since = null;
  }
  return since;
}

/**
 * Extension past the live close on a bin path (each point = one distinct reading): the variant's stop
 * (streak carried), live trailing at the close's parameters (state carried), take-profit, harvest,
 * pumped far above, OOR below (timer carried). Returns { exit_pnl, exit_t, exit_a, rule, in_range_min }.
 */
export function extendStop({ stopThreshold, stopState, trailState, trailParams, fit, unit, start, path, belowSince = null, feeRatePerMin = 0 }) {
  const C = unit.C;
  const V0 = modelValue(fit, start.a).V;
  let prevT = start.t, prevA = start.a, feeAcc = 0, inRangeMin = 0, below = belowSince;
  let last = { t: start.t, a: start.a, pnl: start.pnl };
  const st = stopState ? { ...stopState } : { streak: 0 };
  for (const p of path) {
    if (p.t - prevT > MAX_PATH_GAP_MS) return { exit_pnl: last.pnl, exit_t: last.t, exit_a: last.a, rule: "path_gap", in_range_min: inRangeMin };
    const dtMin = (p.t - prevT) / 60_000;
    if (prevA >= unit.lo && prevA <= unit.hi) { inRangeMin += dtMin; feeAcc += feeRatePerMin * dtMin; }
    prevT = p.t; prevA = p.a;
    const pnl = start.pnl + (100 * (modelValue(fit, p.a).V - V0 + feeAcc)) / C;
    last = { t: p.t, a: p.a, pnl };
    if (stopStep(st, pnl, stopThreshold)) return { exit_pnl: pnl, exit_t: p.t, exit_a: p.a, rule: "stop_loss", in_range_min: inRangeMin };
    if (trailState && trailStep(trailState, pnl, trailParams).fire) return { exit_pnl: pnl, exit_t: p.t, exit_a: p.a, rule: "trailing", in_range_min: inRangeMin };
    if (pnl >= TAKE_PROFIT_PCT) return { exit_pnl: pnl, exit_t: p.t, exit_a: p.a, rule: "take_profit", in_range_min: inRangeMin };
    if (p.a >= unit.hi + PUMPED_ABOVE_BINS) return { exit_pnl: pnl, exit_t: p.t, exit_a: p.a, rule: "pumped_above", in_range_min: inRangeMin };
    if (p.a >= unit.hi + HARVEST_BINS_ABOVE && pnl >= HARVEST_MIN_PNL) return { exit_pnl: pnl, exit_t: p.t, exit_a: p.a, rule: "harvest", in_range_min: inRangeMin };
    if (p.a < unit.lo) { if (below == null) below = p.t; if (p.t - below >= OOR_BELOW_MS) return { exit_pnl: pnl, exit_t: p.t, exit_a: p.a, rule: "oor_below", in_range_min: inRangeMin }; }
    else below = null;
  }
  return { exit_pnl: last.pnl, exit_t: last.t, exit_a: last.a, rule: "horizon", in_range_min: inRangeMin };
}

export const bookedSol = (u) => (u.C * u.pnl_pct) / 100 - (u.exit_slippage_sol || 0);

/** Variant threshold for a unit (null = no stop). V5 keeps the live stop under volatility 3. */
export function variantThreshold(v, unit) {
  if (v.minVolatility != null && !(unit.volatility != null && unit.volatility >= v.minVolatility)) return { live: true, threshold: unit.live_threshold };
  return { live: false, threshold: v.stop };
}

/** Prepare readings: fill steady runs (runs storage since 2026-12-01) then keptReadings. */
export function prepareReadings(ticks) {
  const old = ticks.filter((x) => x.t < RUNS_STORAGE_FROM_MS);
  const recent = ticks.filter((x) => x.t >= RUNS_STORAGE_FROM_MS);
  const filled = recent.length ? fillSteadyGaps(recent, { cadenceMs: POLL_CADENCE_MS }).map(({ filled, ...x }) => x) : [];
  return keptReadings([...old, ...filled]);
}

// ─── per-unit replay of a stop close ───────────────────────────────────────

export function replayStopUnit(unit, ticks, poolPts, candles) {
  const kept = prepareReadings(ticks);
  const diag = { position: unit.position, pool_name: unit.pool_name, owner: unit.owner, age_h: unit.age_h, family: unit.family };
  const live = runStopRecorded(kept, unit, unit.live_threshold, unit.close_ms + 60_000);
  diag.repro = !!(live.fired && Math.abs(live.fire_t - unit.close_ms) <= REPRO_MS && Math.abs(live.exit_pnl - unit.pnl_pct) <= REPRO_PP);
  diag.repro_fire = live.fired ? { dt_s: Math.round((live.fire_t - unit.close_ms) / 1000), fire_pnl: live.fire_pnl, exit_pnl: live.exit_pnl } : null;
  const lastChange = Math.max(unit.entry_ms, ...unit.reranges.filter((t) => t < unit.close_ms));
  const fitPts = kept.filter((r) => r.t >= Math.max(lastChange, unit.close_ms - 120 * 60_000) && r.t <= unit.close_ms);
  const closeReading = [...kept].reverse().find((r) => r.t <= unit.close_ms + 5_000) || null;
  const fit = closeReading ? fitLadder(fitPts, unit, closeReading) : null;
  diag.fit = fit ? { mad_pp: +fit.mad_pp.toFixed(3), f: fit.f, n: fit.n } : null;
  const modelOk = !!(fit && fit.mad_pp <= MODEL_BAD_PP);
  diag.close_reading = closeReading ? { pnl: closeReading.pnl, a: closeReading.a, dt_s: Math.round((closeReading.t - unit.close_ms) / 1000) } : null;
  const booked = bookedSol(unit);

  let candleBins = [];
  if (candles?.list?.length) {
    const off = candleOffset(candles.list, kept.filter((r) => r.t >= unit.close_ms - 3600_000 && r.t <= unit.close_ms), unit.bin_step, candles.tf_ms);
    if (off) { candleBins = candlesToBins(candles.list, off.offset, unit.bin_step, candles.tf_ms); diag.candle_offset = { n: off.n, mad_bins: off.mad }; }
    else diag.candle_offset = "unusable";
  }
  const pathPts = closeReading ? buildPath(unit.close_ms, poolPts || [], candleBins) : [];
  diag.path = { points: pathPts.length, pool: pathPts.filter((p) => p.src === "pool").length, candle: pathPts.filter((p) => p.src === "candle").length };
  diag.ext_usable = modelOk && pathPts.length > 0;
  const { state: trail0, simFired } = trailingStateAt(kept, unit);
  diag.trail_sim_fired = simFired;
  const below0 = belowSinceAt(kept, unit);
  const feeRate = unit.minutes_in_range > 0 ? unit.fees_sol / unit.minutes_in_range : 0;

  const rows = [];
  for (const v of VARIANTS) {
    const row = { variant: v.id, position: unit.position, pool: unit.pool, pool_name: unit.pool_name, owner: unit.owner, age_h: unit.age_h, close_ms: unit.close_ms, family: unit.family, booked, is_stop: true };
    const vt = variantThreshold(v, unit);
    if (vt.live) { row.kind = "live_rule"; row.delta = 0; row.delta_fees = 0; rows.push(row); continue; }
    if (unit.cut_ms != null && unit.cut_ms < unit.close_ms) { row.kind = `cut_${unit.cut_kind}`; row.delta = 0; row.delta_fees = 0; rows.push(row); continue; }
    const r = runStopRecorded(kept, unit, vt.threshold, unit.close_ms);
    if (r.fired && live.fired && r.fire_t <= live.fire_t) { row.kind = "same_fire"; row.delta = 0; row.delta_fees = 0; rows.push(row); continue; }
    if (r.fired) {
      const cost = modelOk ? exitCost(fit, unit, r.exit_a, r.exit_pnl) : unit.exit_slippage_sol;
      row.kind = "recorded_fire"; row.exit_pnl = r.exit_pnl; row.exit_t = r.exit_t;
      row.delta = (unit.C * r.exit_pnl) / 100 - cost - booked; row.delta_fees = row.delta; rows.push(row); continue;
    }
    if (!modelOk || !closeReading) { row.kind = "ext_model_bad"; row.delta = null; rows.push(row); continue; }
    if (!pathPts.length) { row.kind = "ext_no_path"; row.delta = null; rows.push(row); continue; }
    const args = { stopThreshold: vt.threshold, stopState: r.state, trailParams: liveParamsAt(unit.close_ms), fit, unit, start: closeReading, path: pathPts, belowSince: below0 };
    const e0 = extendStop({ ...args, trailState: trail0 ? JSON.parse(JSON.stringify(trail0)) : null });
    const e1 = extendStop({ ...args, trailState: trail0 ? JSON.parse(JSON.stringify(trail0)) : null, feeRatePerMin: feeRate });
    const c0 = e0.rule === "harvest" ? 0 : exitCost(fit, unit, e0.exit_a, e0.exit_pnl);
    const c1 = e1.rule === "harvest" ? 0 : exitCost(fit, unit, e1.exit_a, e1.exit_pnl);
    row.kind = "extension"; row.ext_rule = e0.rule; row.exit_pnl = e0.exit_pnl; row.exit_t = e0.exit_t;
    row.ext_min = Math.round((e0.exit_t - unit.close_ms) / 60_000);
    row.delta = (unit.C * e0.exit_pnl) / 100 - c0 - booked;
    row.delta_fees = (unit.C * e1.exit_pnl) / 100 - c1 - booked;
    row.ext_rule_fees = e1.rule;
    rows.push(row);
  }
  return { rows, diag };
}

// ─── statistics + verdict ──────────────────────────────────────────────────

const sum = (xs) => xs.reduce((s, x) => s + x, 0);

export function summarize(rows) {
  const d = rows.map((r) => r.delta);
  const diff = rows.filter((r) => Math.abs(r.delta) > TIE_SOL).sort((a, b) => a.close_ms - b.close_ms);
  const pos = d.filter((x) => x > 0).sort((a, b) => b - a);
  const byPool = new Map();
  for (const r of rows) byPool.set(r.pool, (byPool.get(r.pool) || 0) + r.delta);
  let bestPool = null, bestPoolSum = -Infinity;
  for (const [k, v] of byPool) if (v > bestPoolSum) { bestPool = k; bestPoolSum = v; }
  const h = Math.floor(diff.length / 2);
  const worst = d.length ? Math.min(...d) : null;
  return {
    n: rows.length, n_differ: diff.length, pools_differ: new Set(diff.map((r) => r.pool)).size,
    sum: sum(d), ci90: bootstrapSumCI(d), sum_wo_top2: sum(d) - sum(pos.slice(0, 2)),
    best_pool: bestPool, best_pool_name: rows.find((r) => r.pool === bestPool)?.pool_name ?? null, best_pool_sum: bestPoolSum,
    sum_wo_best_pool: sum(rows.filter((r) => r.pool !== bestPool).map((r) => r.delta)),
    better: d.filter((x) => x > TIE_SOL).length, worse: d.filter((x) => x < -TIE_SOL).length,
    half1: sum(diff.slice(0, h).map((r) => r.delta)), half2: sum(diff.slice(h).map((r) => r.delta)),
    worst, worst_name: rows.find((r) => r.delta === worst)?.pool_name ?? null,
  };
}

/** Registered pass rule. gradeable = stop closes with a usable delta; model = { repro_rate, ext_ok_rate }. */
export function verdict(s, { stopGradeable, stopDiffer, stopDifferPools }, model) {
  const checks = [
    { id: 1, pass: stopGradeable >= 15 && stopDiffer >= 10 && stopDifferPools >= 6, v: `${stopGradeable} gradeable stop closes / ${stopDiffer} differ / ${stopDifferPools} pools` },
    { id: 2, pass: s.sum > 0 && s.ci90.lo != null && s.ci90.lo > 0, v: `Σ ${s.sum.toFixed(4)} CI ${s.ci90.lo?.toFixed(4)} … ${s.ci90.hi?.toFixed(4)}` },
    { id: 3, pass: s.sum_wo_top2 > 0, v: s.sum_wo_top2.toFixed(4) },
    { id: 4, pass: s.sum_wo_best_pool > 0, v: `${s.sum_wo_best_pool.toFixed(4)} (w/o ${s.best_pool_name})` },
    { id: 5, pass: s.better >= s.worse, v: `${s.better} / ${s.worse}` },
    { id: 6, pass: s.half1 > 0 && s.half2 > 0, v: `${s.half1.toFixed(4)} / ${s.half2.toFixed(4)}` },
    { id: 7, pass: s.sum > 0 && (s.worst == null || Math.abs(Math.min(0, s.worst)) <= 0.5 * s.sum), v: `${s.worst?.toFixed(4)} (${s.worst_name})` },
    { id: 8, pass: model.repro_rate >= 0.8 && model.ext_ok_rate >= 0.75, v: `repro ${(100 * model.repro_rate).toFixed(0)} %, fit+path ${(100 * model.ext_ok_rate).toFixed(0)} %` },
  ];
  let v;
  if (!checks[0].pass) v = "insufficient";
  else if (!checks[7].pass) v = "invalid_model";
  else v = checks.every((c) => c.pass) ? "met" : "not_met";
  return { verdict: v, checks };
}

// ─── data helpers ──────────────────────────────────────────────────────────

const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const sleep = (t) => new Promise((r) => setTimeout(r, t));
const readIf = (p) => (fs.existsSync(p) ? fs.readFileSync(p, "utf8") : null);
const loadAll = (dir) => ({
  records: parseCopyJsonl(fs.readFileSync(path.join(dir, "records.jsonl"), "utf8")),
  re: parseRowsEvents(fs.readFileSync(path.join(dir, "rows_events.csv"), "utf8")),
  ages: JSON.parse(readIf(path.join(dir, "token_ages.json")) || "{}"),
});

async function fetchAges(dir) {
  const { records } = loadAll(dir);
  const cf = path.join(dir, "token_ages.json");
  const cache = JSON.parse(readIf(cf) || "{}");
  const pools = [...new Set(records.filter((r) => r.recorded_at >= FROM && r.recorded_at < TO && !r.base_token_created_at && r.pool).map((r) => r.pool))];
  let n = 0;
  for (const p of pools) {
    if (cache[p] && (cache[p].created_at || cache[p].missing)) continue;
    const url = `https://pool-discovery-api.datapi.meteora.ag/pools?page_size=1&filter_by=${encodeURIComponent("pool_address=" + p)}&timeframe=24h`;
    try {
      const res = await fetch(url, { headers: { "user-agent": "replay-study" } });
      const row = (await res.json())?.data?.[0];
      cache[p] = row && row.pool_address === p ? { token_x: row.token_x?.address ?? null, created_at: row.token_x?.created_at ?? null } : { missing: true, status: res.status };
    } catch (e) { cache[p] = { error: String(e).slice(0, 120) }; }
    n++;
    if (n % 25 === 0) fs.writeFileSync(cf, JSON.stringify(cache));
    await sleep(300);
  }
  fs.writeFileSync(cf, JSON.stringify(cache));
  console.log(`pools ${pools.length}, fetched ${n}, with created_at ${Object.values(cache).filter((x) => x.created_at).length}`);
}

async function fetchCandles(dir) {
  const pop = JSON.parse(fs.readFileSync(path.join(dir, "population.json"), "utf8"));
  const out = path.join(dir, "candles");
  fs.mkdirSync(out, { recursive: true });
  const tfs = [{ agg: 1, ms: 60_000 }, { agg: 5, ms: 300_000 }, { agg: 15, ms: 900_000 }];
  for (const u of pop.units.filter((x) => x.is_stop)) {
    const f = path.join(out, `${u.position}.json`);
    if (fs.existsSync(f)) continue;
    const before = Math.floor((u.close_ms + HORIZON_MS + 300_000) / 1000);
    const from = (u.close_ms - 3600_000) / 1000;
    let saved = false;
    for (const tf of tfs) {
      const limit = Math.min(1000, Math.ceil((before - from) / (tf.ms / 1000)) + 2);
      const url = `https://api.geckoterminal.com/api/v2/networks/solana/pools/${u.pool}/ohlcv/minute?aggregate=${tf.agg}&limit=${limit}&before_timestamp=${before}&currency=token`;
      let j = null;
      for (let a = 0; a < 3; a++) {
        try {
          const res = await fetch(url, { headers: { accept: "application/json", "user-agent": "replay-study" } });
          if (res.status === 429) { await sleep(20_000); continue; }
          j = res.ok ? await res.json() : null;
        } catch { j = null; }
        break;
      }
      await sleep(2500);
      const list = (j?.data?.attributes?.ohlcv_list || []).map(([t, o, h, l, c]) => ({ t, o, h, l, c })).filter((k) => k.t >= from).sort((a, b) => a.t - b.t);
      if (list.length >= 5) { fs.writeFileSync(f, JSON.stringify({ tf_ms: tf.ms, base: j?.meta?.base?.address ?? null, list })); saved = true; break; }
    }
    if (!saved) fs.writeFileSync(f, JSON.stringify({ tf_ms: null, list: [] }));
  }
}

function sql(dir, kind, bi, bs) {
  const pop = JSON.parse(fs.readFileSync(path.join(dir, "population.json"), "utf8"));
  const units = kind === "summary" ? pop.units : pop.units.filter((u) => u.is_stop);
  const batch = units.slice(Number(bi) * Number(bs), (Number(bi) + 1) * Number(bs));
  if (!batch.length) process.exit(3);
  const iso = (t) => new Date(t).toISOString();
  const ok = (s) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s);
  const parts = batch.filter((u) => ok(u.position) && ok(u.pool)).map((u) => {
    if (kind === "summary") {
      const w0 = Math.max(u.entry_ms, u.close_ms - LAST_WINDOW_MS);
      return `select '${u.position}' p, 'C' k, count(*)::bigint t, null::int a, null::float8 x from price_ticks where position_address='${u.position}' and source='poller' and ts >= '${iso(u.entry_ms)}' and ts <= '${iso(u.close_ms)}' and pnl_pct is not null and pnl_pct > -99.9`
        + ` union all select '${u.position}', 'T', round(extract(epoch from ts)*1000)::bigint, active_bin, pnl_pct from price_ticks where position_address='${u.position}' and source='poller' and ts >= '${iso(w0)}' and ts <= '${iso(u.close_ms)}'`;
    }
    if (kind === "ticks") return `select '${u.position}' p, round(extract(epoch from ts)*1000)::bigint t, active_bin a, pnl_pct x from price_ticks where position_address='${u.position}' and source='poller' and ts >= '${iso(u.entry_ms - 300_000)}' and ts <= '${iso(u.close_ms + 120_000)}'`;
    if (kind === "pool") return `select '${u.position}' p, t, active_bin a, null::float8 x from (select round(extract(epoch from ts)*1000)::bigint t, active_bin, lag(active_bin) over (order by ts, id) pb from price_ticks where pool_address='${u.pool}' and active_bin is not null and ts > '${iso(u.close_ms)}' and ts <= '${iso(u.close_ms + HORIZON_MS + 60_000)}') s where pb is null or pb <> active_bin`;
    if (kind === "pct") return `select '${u.position}' p, round(extract(epoch from at)*1000)::bigint t, active_bin a, null::float8 x from post_close_ticks where pool_address='${u.pool}' and seen and active_bin is not null and at > '${iso(u.close_ms)}' and at <= '${iso(u.close_ms + HORIZON_MS + 60_000)}'`;
    throw new Error("kind");
  });
  process.stdout.write(`copy (select * from (${parts.join(" union all ")}) q order by 1, 2${kind === "summary" ? ", 3" : ""}) to stdout with csv;\n`);
}

function split(out) {
  fs.mkdirSync(out, { recursive: true });
  const rl = readline.createInterface({ input: process.stdin });
  let cur = null, buf = [], n = 0, files = 0;
  const flush = () => { if (cur) { fs.writeFileSync(path.join(out, `${cur}.csv`), buf.join("\n") + "\n"); files++; } buf = []; };
  rl.on("line", (l) => { if (!l) return; const i = l.indexOf(","); const p = l.slice(0, i); if (p !== cur) { flush(); cur = p; } buf.push(l.slice(i + 1)); n++; });
  rl.on("close", () => { flush(); console.log(`rows ${n}, files ${files}`); });
}

function cmdPopulation(dir) {
  const { records, re, ages } = loadAll(dir);
  const pop = buildPopulation(records, re, ages);
  fs.writeFileSync(path.join(dir, "population.json"), JSON.stringify(pop));
  const fam = {};
  for (const u of pop.units) fam[u.family] = (fam[u.family] || 0) + 1;
  console.log(`population: ${pop.units.length} units (stop closes ${pop.units.filter((u) => u.is_stop).length}); excluded ${JSON.stringify(pop.excluded)}; families ${JSON.stringify(fam)}`);
}

/** summary.csv → Map(pos → { count, ticks:[{t,a,pnl}] }) */
export function parseSummary(text) {
  const m = new Map();
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const [p, k, t, a, x] = line.split(",");
    if (!m.has(p)) m.set(p, { count: 0, ticks: [] });
    const e = m.get(p);
    if (k === "C") e.count = Number(t);
    else e.ticks.push({ t: Number(t), a: a === "" ? null : Number(a), pnl: x === "" ? null : Number(x) });
  }
  return m;
}

function cmdReplay(dir, jsonOut) {
  const pop = JSON.parse(fs.readFileSync(path.join(dir, "population.json"), "utf8"));
  const summ = parseSummary(readIf(path.join(dir, "summary.csv")) || "");
  const all = [], diags = [], excluded = {};
  for (const unit of pop.units) {
    const s = summ.get(unit.position) || { count: 0, ticks: [] };
    if (s.count < 2) { excluded.fewer_than_2_readings = (excluded.fewer_than_2_readings || 0) + 1; diags.push({ position: unit.position, pool_name: unit.pool_name, is_stop: unit.is_stop, excluded: "fewer_than_2_readings" }); continue; }
    s.ticks.sort((a, b) => a.t - b.t);
    if (maxGap(s.ticks, Math.max(unit.entry_ms, unit.close_ms - LAST_WINDOW_MS), unit.close_ms) > MAX_TICK_GAP_MS) { excluded.tick_gap = (excluded.tick_gap || 0) + 1; diags.push({ position: unit.position, pool_name: unit.pool_name, is_stop: unit.is_stop, excluded: "tick_gap" }); continue; }
    if (!unit.is_stop) {
      for (const v of VARIANTS) all.push({ variant: v.id, position: unit.position, pool: unit.pool, pool_name: unit.pool_name, owner: unit.owner, age_h: unit.age_h, close_ms: unit.close_ms, family: unit.family, kind: "not_stop", delta: 0, delta_fees: 0, is_stop: false });
      continue;
    }
    const ticks = parseTickCsv(readIf(path.join(dir, "ticks", `${unit.position}.csv`)) || "");
    const pool = parseTickCsv(readIf(path.join(dir, "pool", `${unit.position}.csv`)) || "").map((x) => ({ t: x.t, a: x.a }));
    const pct = parseTickCsv(readIf(path.join(dir, "pct", `${unit.position}.csv`)) || "").map((x) => ({ t: x.t, a: x.a }));
    const poolPts = [...pool, ...pct].sort((a, b) => a.t - b.t);
    const cText = readIf(path.join(dir, "candles", `${unit.position}.json`));
    const out = replayStopUnit(unit, ticks, poolPts, cText ? JSON.parse(cText) : null);
    out.diag.path_src = { price_ticks: pool.length, post_close_ticks: pct.length };
    out.diag.cut = unit.cut_kind && unit.cut_ms < unit.close_ms ? unit.cut_kind : null;
    diags.push(out.diag);
    all.push(...out.rows);
  }
  const stopDiags = diags.filter((d) => !d.excluded && d.family && STOP_FAMILIES.has(d.family));
  const reproRate = stopDiags.length ? stopDiags.filter((d) => d.repro).length / stopDiags.length : 0;
  const extOkRate = stopDiags.length ? stopDiags.filter((d) => d.ext_usable).length / stopDiags.length : 0;
  const report = { excluded, n_units: pop.units.length - Object.values(excluded).reduce((a, b) => a + b, 0), stop_closes: stopDiags.length, repro_rate: reproRate, ext_ok_rate: extOkRate, variants: [] };
  const f = (x) => (x == null ? "—" : x.toFixed(4));
  for (const v of VARIANTS) {
    const rows = all.filter((r) => r.variant === v.id);
    const usable = rows.filter((r) => r.delta != null);
    const stopUsable = usable.filter((r) => r.is_stop);
    const stopDiff = stopUsable.filter((r) => Math.abs(r.delta) > TIE_SOL);
    const s = summarize(usable);
    const sF = summarize(usable.map((r) => ({ ...r, delta: r.delta_fees })));
    const kinds = {};
    for (const r of rows) kinds[r.kind] = (kinds[r.kind] || 0) + 1;
    const vd = verdict(s, { stopGradeable: stopUsable.length, stopDiffer: stopDiff.length, stopDifferPools: new Set(stopDiff.map((r) => r.pool)).size }, { repro_rate: reproRate, ext_ok_rate: extOkRate });
    const sub = (pred) => { const xs = usable.filter(pred); return { n: xs.filter((r) => r.is_stop).length, sum: sum(xs.map((r) => r.delta)) }; };
    const subs = { bot: sub((r) => r.owner === "bot"), operator: sub((r) => r.owner === "operator"), age_lt24: sub((r) => r.age_h < 24), age_24_72: sub((r) => r.age_h >= 24) };
    report.variants.push({ id: v.id, primary: !!v.primary, kinds, summary: s, summary_fees: { sum: sF.sum, better: sF.better, worse: sF.worse }, subs, verdict: vd });
    console.log(`${v.id}${v.primary ? " (primary)" : ""}: n ${s.n}, stop gradeable ${stopUsable.length}, differ ${s.n_differ} (${s.pools_differ} pools), Σ ${f(s.sum)} CI ${f(s.ci90.lo)} … ${f(s.ci90.hi)}, w/o top2 ${f(s.sum_wo_top2)}, w/o best pool ${f(s.sum_wo_best_pool)} (${s.best_pool_name}), better/worse ${s.better}/${s.worse}, halves ${f(s.half1)} / ${f(s.half2)}, worst ${f(s.worst)} (${s.worst_name}); fees Σ ${f(sF.sum)}; subs ${Object.entries(subs).map(([k, x]) => `${k} ${x.n}:${f(x.sum)}`).join(" ")}; kinds ${JSON.stringify(kinds)} → ${vd.verdict} [${vd.checks.map((c) => (c.pass ? "P" : "F")).join("")}]`);
  }
  console.log(`units ${report.n_units}; excluded ${JSON.stringify(excluded)}; stop closes ${stopDiags.length}; repro ${stopDiags.filter((d) => d.repro).length}/${stopDiags.length}; fit+path ${stopDiags.filter((d) => d.ext_usable).length}/${stopDiags.length}`);
  if (jsonOut) fs.writeFileSync(jsonOut, JSON.stringify({ report, diags, rows: all }, null, 1));
}

/** Model-free: post_close mcap at +30/60/180 for young-token stop closes vs other stop closes. */
function cmdDescribe(dir) {
  const { records, re, ages } = loadAll(dir);
  const groups = { young_stop_closes: [], other_stop_closes: [] };
  for (const r of records) {
    if (!STOP_FAMILIES.has(r.exit_family)) continue;
    const t = ms(r.recorded_at);
    if (t == null || t < ms(FROM) || t >= ms(TO)) continue;
    const c = classifyRecord(r, re, ages);
    if (c.reason === null || c.reason === "straddled") groups.young_stop_closes.push(r); else groups.other_stop_closes.push(r);
  }
  const stat = (xs) => { const v = xs.filter(Number.isFinite).sort((a, b) => a - b); return v.length ? { n: v.length, median: v[Math.floor((v.length - 1) / 2)], mean: sum(v) / v.length, up: v.filter((x) => x > 0).length } : { n: 0 }; };
  const pc = (s) => (s.n ? `n ${s.n} med ${s.median.toFixed(1)} mean ${s.mean.toFixed(1)} up ${s.up}` : "n 0");
  for (const [g, rs] of Object.entries(groups)) {
    console.log(`${g}: ${rs.length}; +30m ${pc(stat(rs.map((r) => Number(r.post_close?.m30?.pct))))} | +60m ${pc(stat(rs.map((r) => Number(r.post_close?.m60?.pct))))} | +180m ${pc(stat(rs.map((r) => Number(r.post_close?.m180?.pct))))}`);
  }
}

async function main() {
  const dir = opt("--dir", null);
  const cmd = args[0];
  if (cmd === "split") return split(args[1]);
  if (!dir) { console.error("--dir required"); process.exit(2); }
  if (cmd === "fetch" && args[1] === "ages") return fetchAges(dir);
  if (cmd === "fetch" && args[1] === "candles") return fetchCandles(dir);
  if (cmd === "population") return cmdPopulation(dir);
  if (cmd === "sql") return sql(dir, args[1], args[2], args[3]);
  if (cmd === "replay") return cmdReplay(dir, opt("--json", null));
  if (cmd === "describe") return cmdDescribe(dir);
  console.error("usage: fetch ages|candles | population | sql summary|ticks|pool|pct <batch> <size> | split <dir> | replay | describe  (--dir D)");
  process.exit(2);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
