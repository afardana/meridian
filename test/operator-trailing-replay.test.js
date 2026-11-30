import { test } from "node:test";
import assert from "node:assert/strict";
import {
  keptReadings, runRecorded, trailStep, newTrailState, dropFor, liveParamsAt,
  ladderCoefs, fitLadder, modelValue, extend, exitCost, bookedSol, summarize, verdict,
  parseCopyJsonl, classifyRecord, candlesToBins, buildPath,
} from "../scripts/replay/operator_trailing_replay.js";

const T0 = Date.parse("2026-11-29T00:00:00Z");
const unitBase = (over = {}) => ({
  position: "P", pool: "pool", pool_name: "X-SOL", family: "trailing_tp",
  close_ms: T0 + 3 * 3600_000, entry_ms: T0, grace_end_ms: T0 + 3600_000, cut_ms: null, cut_kind: null,
  reranges: [], lo: -100, hi: -31, bin_step: 100, C: 1, pnl_pct: 3, exit_slippage_sol: 0.001,
  slip_ratio: 0.01, fees_sol: 0, minutes_in_range: 100, ...over,
});

test("live parameters follow the config history", () => {
  assert.deepEqual([liveParamsAt(Date.parse("2026-11-01")).drop, liveParamsAt(Date.parse("2026-11-26")).drop, liveParamsAt(Date.parse("2026-11-29")).trigger], [1.5, 1.0, 2.1]);
  assert.equal(dropFor({ drop: null, frac: 0.25, minDrop: 1 }, 20), 5);
  assert.equal(dropFor({ drop: null, frac: 0.25, minDrop: 1 }, 2.5), 1);
});

test("trailing: peak confirmed on two distinct readings (the lower one), overshoot fires at once", () => {
  const st = newTrailState(0);
  const p = { trigger: 2.1, drop: 1.0 };
  assert.equal(trailStep(st, 3, p).fire, false);
  assert.equal(trailStep(st, 4, p).fire, false);
  assert.equal(st.peak, 3); // min of the streak
  // 2.2 is under 3 − 1 = 2? no (2.2 > 2.0): no breach
  assert.equal(trailStep(st, 2.2, p).fire, false);
  // 1.9: breach without overshoot (2.0 − 1.9 < 0.5) → needs a second
  assert.equal(trailStep(st, 1.9, p).fire, false);
  assert.equal(trailStep(st, 1.95, p).fire, true);
  const st2 = newTrailState(0);
  trailStep(st2, 5, p); trailStep(st2, 5.5, p); // peak 5
  assert.equal(trailStep(st2, 3.4, p).fire, true); // threshold 4, overshoot 0.6
});

test("runRecorded: grace is respected, a wider drop fires later, a re-range resets the peak", () => {
  const ticks = [];
  const path = [0, 1, 6, 6.5, 7, 6.8, 5.8, 5.6, 4.1, 3.9, 3.0, 2.5];
  path.forEach((pnl, i) => ticks.push({ t: T0 + 3600_000 + i * 20_000, a: -40 + i, pnl }));
  ticks.unshift({ t: T0 + 600_000, a: -50, pnl: 20 }); // inside the grace: no effect
  const kept = keptReadings(ticks);
  const u = unitBase();
  const narrow = runRecorded(kept, u, () => ({ trigger: 2.1, drop: 1.0 }));
  const wide = runRecorded(kept, u, () => ({ trigger: 2.1, drop: 3 }));
  assert.equal(narrow.fired, true);
  assert.equal(wide.fired, true);
  assert.ok(wide.fire_t > narrow.fire_t);
  const reset = runRecorded(kept, unitBase({ reranges: [T0 + 3600_000 + 5 * 20_000] }), () => ({ trigger: 2.1, drop: 3 }));
  assert.equal(wide.peak, 6.5);
  assert.equal(reset.peak, 6.8); // the peak was re-based to the first reading after the re-range
});

test("bin model: an all-SOL ladder loses value as the price falls through it and is flat above it", () => {
  const above = ladderCoefs(-100, -31, -30, 0.01, -20).A;
  const atTop = ladderCoefs(-100, -31, -30, 0.01, -31).A;
  const mid = ladderCoefs(-100, -31, -30, 0.01, -65).A;
  assert.ok(Math.abs(above - 70) < 1e-9);
  assert.ok(mid < atTop && atTop <= above);
  // two-sided: the token side gains above the pivot
  const lowP = ladderCoefs(-100, -31, -65, 0.01, -65).B;
  const highP = ladderCoefs(-100, -31, -65, 0.01, -40).B;
  assert.ok(highP > lowP);
});

test("fitLadder recovers a synthetic two-sided path and pins the value at the close", () => {
  const geom = { lo: -100, hi: -31, bin_step: 100, C: 1, fees: 0 };
  const fit0 = { y: 0.5 / 34, u: 0, p0: -66, s: 0.01, lo: -100, hi: -31 };
  const cB = ladderCoefs(-100, -31, -66, 0.01, -66);
  fit0.u = 0.5 / cB.B;
  const V0 = modelValue(fit0, -66).V;
  const readings = [];
  for (let i = 0; i < 40; i++) {
    const a = -66 + Math.round(8 * Math.sin(i / 4));
    readings.push({ t: T0 + i * 30_000, a, pnl: (100 * (modelValue(fit0, a).V - 1)) / 1 });
  }
  const close = readings[readings.length - 1];
  const f = fitLadder(readings, geom, close);
  assert.ok(f.mad_pp < 0.1, `mad ${f.mad_pp}`);
  assert.ok(Math.abs(modelValue(f, close.a).V - (1 + close.pnl / 100)) < 1e-9);
  assert.ok(V0 > 0);
});

test("extension: stop loss, harvest above the range, horizon; exit cost 0 when all SOL", () => {
  const u = unitBase();
  const fit = { y: 1 / 70, u: 0, p0: -31, s: 0.01, lo: -100, hi: -31 };
  const start = { t: u.close_ms, a: -31, pnl: 0 };
  const down = Array.from({ length: 40 }, (_, i) => ({ t: u.close_ms + (i + 1) * 60_000, a: -31 - 2 * (i + 1) }));
  const e = extend(null, { trigger: 2.1, drop: 3 }, fit, u, start, down);
  assert.equal(e.rule, "stop_loss");
  const up = [{ t: u.close_ms + 60_000, a: -20 }, { t: u.close_ms + 120_000, a: -10 }];
  const e2 = extend(null, { trigger: 2.1, drop: 3 }, fit, u, { ...start, pnl: 2 }, up);
  assert.equal(e2.rule, "harvest");
  assert.equal(exitCost(fit, u, -10, 2), 0);
  const gap = [{ t: u.close_ms + 20 * 60_000, a: -31 }];
  assert.equal(extend(null, { trigger: 2.1, drop: 3 }, fit, u, start, gap).rule, "path_gap");
});

test("booked result, summary and verdict", () => {
  assert.ok(Math.abs(bookedSol(unitBase()) - (0.03 - 0.001)) < 1e-12);
  const rows = Array.from({ length: 16 }, (_, i) => ({ delta: i % 4 === 0 ? -0.001 : 0.01, pool: `p${i % 8}`, pool_name: `T${i % 8}-SOL`, close_ms: i }));
  const s = summarize(rows);
  assert.equal(s.n, 16);
  assert.equal(s.better, 12);
  const v = verdict(s, { repro_rate: 0.9, ext_ok_rate: 1 });
  assert.equal(v.verdict, "met");
  assert.equal(verdict(summarize(rows.slice(0, 5)), { repro_rate: 1, ext_ok_rate: 1 }).verdict, "insufficient");
  assert.equal(verdict(s, { repro_rate: 0.5, ext_ok_rate: 1 }).verdict, "invalid_model");
});

test("inputs: COPY text and the population rule (young at entry, straddles out)", () => {
  const recs = parseCopyJsonl('{"a":"x\\\\\\\\"}\n');
  assert.equal(recs[0].a, 'x\\');
  const re = { rows: new Map(), events: new Map() };
  const rec = { position: "P", pool: "pool", owner: "operator", recorded_at: "2026-11-29T05:00:00Z", adopted_at: "2026-11-29T01:00:00Z",
    base_mint: "M", bin_range: { min: -100, max: -31 }, bin_step: 100, amount_sol: 1, pnl_pct: 3 };
  const young = classifyRecord(rec, re, { pool: { token_x: "M", created_at: Date.parse("2026-11-28T00:00:00Z") } });
  assert.equal(young.reason, null);
  assert.ok(Math.abs(young.unit.age_h - 25) < 1e-9);
  assert.equal(classifyRecord(rec, re, { pool: { token_x: "M", created_at: Date.parse("2026-11-20T00:00:00Z") } }).reason, "not_young");
  assert.equal(classifyRecord(rec, re, { pool: { token_x: "OTHER", created_at: Date.parse("2026-11-28T00:00:00Z") } }).reason, "age_unknown");
  assert.equal(classifyRecord({ ...rec, straddle_count: 1 }, re, { pool: { token_x: "M", created_at: Date.parse("2026-11-28T00:00:00Z") } }).reason, "straddled");
  assert.equal(classifyRecord({ ...rec, owner: "bot" }, re, {}).reason, "not_operator");
});

test("candles map to bins and pool ticks take precedence", () => {
  const bins = candlesToBins([{ t: 1000, o: 1, h: 1.0201, l: 0.99, c: 1.01 }], 0, 100, 60_000);
  assert.deepEqual(bins.map((b) => b.a), [0, -1, 2, 1]);
  const p = buildPath(0, [{ t: 60_000, a: 5 }], [{ t: 90_000, a: 9 }, { t: 3600_000, a: 7 }]);
  assert.deepEqual(p.map((x) => x.src), ["pool", "candle"]);
});
