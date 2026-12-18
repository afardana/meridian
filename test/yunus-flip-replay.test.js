import { test } from "node:test";
import assert from "node:assert/strict";
import {
  bounceBins, runVariant, baseline, feeConstant, extensionPath, calibrate, compare, verdict, HORIZON_MS,
} from "../scripts/replay/yunus_flip_replay.js";

const T0 = Date.parse("2026-10-10T00:00:00Z");
const unit = (over = {}) => ({
  position: "P1", pool: "POOL", pool_name: "X-SOL", strategy: "spot", lo: -68, hi: 0, binStep: 100, C: 1,
  deployMs: T0, closeMs: T0 + 3600_000, pnl_pct: 0, fees: 0, r: 0.003, ...over,
});
const pathOf = (bins, stepMs = 60_000, startMs = T0, post = false) => bins.map((a, i) => ({ t: startMs + i * stepMs, a, post }));
const range = (from, to) => { const out = []; const d = to >= from ? 1 : -1; for (let a = from; a !== to + d; a += d) out.push(a); return out; };

test("bounce bins: 5 % at bin step 100 is 5 bins, 10 % is 10, 5 % at bin step 80 is 7", () => {
  assert.equal(bounceBins(0.05, 0.01), 5);
  assert.equal(bounceBins(0.10, 0.01), 10);
  assert.equal(bounceBins(0.05, 0.008), 7);
});

test("flip every 15 bins: a 40-bin decline flips twice; the flip does not change the value at the active bin", () => {
  const u = unit();
  const p = pathOf(range(0, -40));
  const flipped = runVariant(u, p, { N: 15, bounce: 0.05 }, { c: 0 });
  const passive = runVariant(u, p, { N: null, bounce: 0.05 }, { c: 0 });
  assert.equal(flipped.flips, 2);
  assert.equal(passive.flips, 0);
  // no exit fired (monotone decline: no bounce, no take profit) → both held to the horizon at bin -40
  assert.equal(flipped.rule, "max_hold_flat_tail");
  assert.ok(Math.abs((flipped.net + flipped.exit_cost + flipped.gas) - (passive.net + passive.exit_cost)) < 1e-9);
});

test("stop −10 % fires only after a 5 % bounce from the low since the last flip, never into the dump", () => {
  const u = unit();
  const down = range(0, -45);                 // spot ladder 45 bins deep: well under −10 %
  const up = range(-44, -35);                 // bounce
  const p = pathOf([...down, ...up]);
  const v3 = runVariant(u, p, { N: null, bounce: 0.05 }, { c: 0 });
  assert.equal(v3.rule, "stop_after_bounce");
  // fires at the first reading 5 bins above the low (-45 → -40)
  assert.equal(v3.exit_t, p[down.length + 4].t);
  // same path without the bounce: held to the horizon
  const v3b = runVariant(u, pathOf(down), { N: null, bounce: 0.05 }, { c: 0 });
  assert.notEqual(v3b.rule, "stop_after_bounce");
  // B2 (10 %) needs 10 bins: by -35 the PnL is back above −10 %, so no stop at all
  const b2 = runVariant(u, p, { N: null, bounce: 0.10 }, { c: 0 });
  assert.equal(b2.rule, "max_hold_flat_tail");
});

test("the flip resets the low: a bounce counts from the bin of the last flip", () => {
  const u = unit();
  // 30 bins down (flips at -15 and -30), 4 bins up: under the old low it is a 4-bin bounce → no stop
  const p = pathOf([...range(0, -30), -29, -28, -27, -26]);
  const v1 = runVariant(u, p, { N: 15, bounce: 0.05 }, { c: 0 });
  assert.equal(v1.flips, 2);
  assert.notEqual(v1.rule, "stop_after_bounce");
});

test("take profit at +10 % (fees on crossings) closes before the horizon", () => {
  const u = unit();
  const p = pathOf([0, -5, 0, -5, 0, -5, 0, -5, 0]);
  const r = runVariant(u, p, { N: 15, bounce: 0.05 }, { c: 2 }); // large fee constant
  assert.equal(r.rule, "take_profit");
  assert.ok(r.pnl_net_pct >= 9.9);
});

test("baseline reproduces a flat position exactly and carries the recorded fees", () => {
  const u = unit({ fees: 0.02, pnl_pct: 2 });
  const b = baseline(u, pathOf([0, -3, 0]));
  assert.ok(Math.abs(b.err) < 1e-9);
  const fc = feeConstant({ lo: -68, hi: 0, binStep: 100, C: 1, strategy: "spot" }, pathOf([0, -3, 0]), 0.02);
  assert.ok(fc.c > 0);
});

test("path stitching: pool ticks preferred, candles fill elsewhere; no candles → unusable; long live hold → not needed", () => {
  const u = unit({ closeMs: T0 + 2 * 3600_000 });
  const own = pathOf(range(0, -10), 5 * 60_000).map(({ t, a }) => ({ t, a }));
  const lq = Math.log(1.01);
  // candles every 5 min, price exactly at the bin (offset 0), flat at -10 after the own path
  const candles = [];
  for (let k = 0; k < 600; k++) {
    const t = (T0 + k * 300_000) / 1000;
    const a = k <= 10 ? -k : -10;
    const p = Math.exp(a * lq);
    candles.push({ t, o: p, h: p, l: p, c: p });
  }
  const pool = [{ t: u.closeMs + 30 * 60_000, a: -7 }];
  const ext = extensionPath(u, own, pool, candles);
  assert.equal(ext.usable, true);
  assert.ok(Math.abs(ext.cal.offset) < 1e-6);
  assert.ok(ext.path.some((x) => x.src === "pool" && x.a === -7));
  assert.ok(!ext.path.some((x) => x.src === "candle" && Math.abs(x.t - pool[0].t) <= 10 * 60_000));
  assert.ok(ext.path.every((x) => x.t > u.closeMs && x.t <= u.deployMs + HORIZON_MS));
  assert.equal(extensionPath(u, own, pool, null).usable, false);
  assert.equal(extensionPath(unit({ closeMs: T0 + HORIZON_MS }), own, [], null).needed, false);
});

test("calibration rejects candles quoted the other way round", () => {
  const lq = Math.log(1.01);
  const refs = [], candles = [];
  for (let k = 0; k < 20; k++) {
    const a = -k * 3;
    refs.push({ t: T0 + k * 300_000 + 1000, a });
    const p = Math.exp(-a * lq); // inverted
    candles.push({ t: (T0 + k * 300_000) / 1000, o: p, h: p, l: p, c: p });
  }
  assert.equal(calibrate(candles, refs, 100), null);
});

test("compare and verdict: n < 60 is insufficient; Δ uses the baseline net", () => {
  const row = (d, i) => ({ close_ms: i, C: 1, base: { net: 0 }, v: { V1: { net: d, net_fee_halved: d }, V3: { net: 0, net_fee_halved: 0 } } });
  const rows = Array.from({ length: 10 }, (_, i) => row(0.01, i));
  const s = compare(rows, "V1");
  assert.equal(s.better, 10);
  assert.ok(Math.abs(s.sum - 0.1) < 1e-12);
  assert.equal(verdict(rows, 0.1).verdict, "insufficient");
  const many = Array.from({ length: 60 }, (_, i) => row(0.01, i));
  assert.equal(verdict(many, 0.1).verdict, "met");
  assert.equal(verdict(many, 0.9).verdict, "invalid_model");
});
