import { test } from "node:test";
import assert from "node:assert/strict";
import {
  stopStep, runStopRecorded, stopPausedAt, variantThreshold, extendStop, bookedSol, summarize, verdict,
  classifyRecord, STOP_PAUSE_FROM_MS, VARIANTS,
} from "../scripts/replay/young_stop_replay.js";
import { keptReadings } from "../scripts/replay/operator_trailing_replay.js";

const T0 = Date.parse("2026-11-20T00:00:00Z");
const unit = (over = {}) => ({
  position: "P", pool: "pool", pool_name: "X-SOL", owner: "bot", entry_ms: T0, grace_end_ms: null,
  close_ms: T0 + 3600_000, cut_ms: null, reranges: [], lo: -100, hi: -31, bin_step: 100, C: 1,
  pnl_pct: -15.5, exit_slippage_sol: 0.002, slip_ratio: 0.01, live_threshold: -15, volatility: 2, ...over,
});

test("stop fires on the second consecutive distinct reading at or under the threshold", () => {
  const st = { streak: 0 };
  assert.equal(stopStep(st, -15.2, -15), false);
  assert.equal(stopStep(st, -14.9, -15), false); // reset
  assert.equal(stopStep(st, -16, -15), false);
  assert.equal(stopStep(st, -15, -15), true);
  assert.equal(stopStep({ streak: 5 }, -99, null), false); // no stop
});

test("grace pause only after the pause mode shipped", () => {
  const u = unit({ owner: "operator", grace_end_ms: T0 + 3600_000 });
  assert.equal(stopPausedAt(u, T0 + 60_000), true);
  assert.equal(stopPausedAt(u, T0 + 3600_000), false);
  const old = unit({ owner: "operator", entry_ms: STOP_PAUSE_FROM_MS - 7200_000, grace_end_ms: STOP_PAUSE_FROM_MS - 3600_000 });
  assert.equal(stopPausedAt(old, STOP_PAUSE_FROM_MS - 7000_000), false);
});

test("runStopRecorded: live −15 fires, −25 does not on the same path; a repeat counts after 30 s", () => {
  const ticks = [
    { t: T0 + 60_000, a: -40, pnl: -5 }, { t: T0 + 70_000, a: -45, pnl: -15.5 }, { t: T0 + 80_000, a: -46, pnl: -16 },
    { t: T0 + 100_000, a: -46, pnl: -16.1 },
  ];
  const k = keptReadings(ticks);
  const live = runStopRecorded(k, unit(), -15, T0 + 3600_000);
  assert.equal(live.fired, true);
  assert.equal(live.fire_t, T0 + 80_000);
  assert.equal(live.exit_pnl, -16.1); // first reading ≥ 15 s after the fire
  assert.equal(runStopRecorded(k, unit(), -25, T0 + 3600_000).fired, false);
  // same reading repeated: second distinct only after 30 s
  const k2 = keptReadings([{ t: T0, a: -46, pnl: -16 }, { t: T0 + 10_000, a: -46, pnl: -16 }, { t: T0 + 31_000, a: -46, pnl: -16 }]);
  const r2 = runStopRecorded(k2, unit(), -15, T0 + 3600_000);
  assert.equal(r2.fire_t, T0 + 31_000);
});

test("V5 keeps the live stop under volatility 3; the others replace it", () => {
  const v5 = VARIANTS.find((v) => v.id.startsWith("V5"));
  assert.deepEqual(variantThreshold(v5, unit({ volatility: 2 })), { live: true, threshold: -15 });
  assert.deepEqual(variantThreshold(v5, unit({ volatility: 4 })), { live: false, threshold: -25 });
  assert.deepEqual(variantThreshold(VARIANTS[0], unit({ live_threshold: -10 })), { live: false, threshold: -25 });
  assert.equal(variantThreshold(VARIANTS.find((v) => v.id.startsWith("V4")), unit()).threshold, null);
});

test("extension: the variant stop needs two readings; a recovery ends on the horizon", () => {
  const fit = { y: 1 / 70, u: 0, p0: -31, s: 0.01, lo: -100, hi: -31 }; // pure SOL ladder
  const u = unit();
  const start = { t: u.close_ms, a: -60, pnl: -16 };
  const down = [-70, -80, -85, -86].map((a, i) => ({ t: u.close_ms + (i + 1) * 60_000, a }));
  const e = extendStop({ stopThreshold: -25, stopState: { streak: 0 }, trailState: null, trailParams: { trigger: 2.1, drop: 1 }, fit, unit: u, start, path: down });
  assert.equal(e.rule, "stop_loss");
  assert.ok(e.exit_pnl <= -25);
  const flat = [-60, -59, -58].map((a, i) => ({ t: u.close_ms + (i + 1) * 60_000, a }));
  assert.equal(extendStop({ stopThreshold: -25, stopState: { streak: 0 }, trailState: null, trailParams: {}, fit, unit: u, start, path: flat }).rule, "horizon");
  const gap = [{ t: u.close_ms + 20 * 60_000, a: -60 }];
  assert.equal(extendStop({ stopThreshold: -25, stopState: { streak: 0 }, trailState: null, trailParams: {}, fit, unit: u, start, path: gap }).rule, "path_gap");
});

test("Δ, summary and the registered verdict", () => {
  assert.equal(bookedSol(unit()), -0.155 - 0.002);
  const rows = Array.from({ length: 16 }, (_, i) => ({ pool: `p${i % 8}`, pool_name: `N${i}`, close_ms: T0 + i, delta: i < 12 ? 0.01 : -0.002, is_stop: true }));
  const s = summarize(rows);
  assert.equal(s.better, 12);
  assert.equal(s.worse, 4);
  const v = verdict(s, { stopGradeable: 16, stopDiffer: 16, stopDifferPools: 8 }, { repro_rate: 0.9, ext_ok_rate: 0.9 });
  assert.equal(v.verdict, "met");
  assert.equal(verdict(s, { stopGradeable: 14, stopDiffer: 14, stopDifferPools: 8 }, { repro_rate: 0.9, ext_ok_rate: 0.9 }).verdict, "insufficient");
  assert.equal(verdict(s, { stopGradeable: 16, stopDiffer: 16, stopDifferPools: 8 }, { repro_rate: 0.7, ext_ok_rate: 0.9 }).verdict, "invalid_model");
});

test("population: young by age at entry, operator entry is adopted_at, bot entry is deployed_at", () => {
  const rows = new Map([["B", { closed_ms: Date.parse("2026-11-20T05:00:00Z"), deployed_at: "2026-11-20T00:00:00Z", token_age_hours_at_deploy: 5 }]]);
  const re = { rows, events: new Map() };
  const base = { pool: "pool", base_mint: "M", recorded_at: "2026-11-20T05:00:00Z", bin_range: { min: -100, max: -31 }, bin_step: 100, amount_sol: 1, pnl_pct: -15, exit_family: "stop_loss" };
  const bot = classifyRecord({ ...base, position: "B", base_token_created_at: "2026-11-19T20:00:00Z" }, re, {});
  assert.equal(bot.reason, null);
  assert.equal(Math.round(bot.unit.age_h), 4);
  assert.equal(bot.unit.live_threshold, -10);
  const op = classifyRecord({ ...base, position: "O", owner: "operator", adopted_at: "2026-11-20T01:00:00Z" }, re, { pool: { token_x: "M", created_at: Date.parse("2026-11-16T00:00:00Z") } });
  assert.equal(op.reason, "not_young"); // 97 h
  assert.equal(classifyRecord({ ...base, position: "O", owner: "operator", adopted_at: "2026-11-20T01:00:00Z" }, re, { pool: { token_x: "OTHER", created_at: 1 } }).reason, "age_unknown");
});
