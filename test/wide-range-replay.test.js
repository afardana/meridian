import { test } from "node:test";
import assert from "node:assert/strict";
import { initLadder, ladderValue, accrueCrossing } from "../scripts/replay/bidask_flip_replay.js";
import {
  binsForDepth, depthFor, wideGeometry, priceDropAtStop, runArm, sizeComparisons, RISK_EQUAL_SCALE, EXTRA_TX_GAS_SOL,
} from "../scripts/replay/wide_range_replay.js";
import { distanceFromHigh, highBand, volumeTrend, shapeForTrend, tokenTier, tierMultiplier } from "../scripts/replay/entry_context.js";

// Synthetic paths only: this experiment is registered, not run.
const T0 = Date.parse("2026-10-10T00:00:00Z");
const range = (from, to) => { const o = [], d = to >= from ? 1 : -1; for (let a = from; a !== to + d; a += d) o.push(a); return o; };
const pts = (bins, stepMs = 60_000) => bins.map((a, i) => ({ t: T0 + i * stepMs, a }));
const geom = (n = 69, over = {}) => ({ lo: -(n - 1), hi: 0, binStep: 100, C: 1, strategy: "spot", ...over });
const near = (x, y, eps = 1e-9) => assert.ok(Math.abs(x - y) < eps, `${x} vs ${y}`);
const noExit = { stopPct: -1000, trailing: false, takeProfit: 1e9 };

test("bins for a lower edge −50 … −90 % at bin steps 80 / 100 / 125", () => {
  assert.deepEqual([50, 55, 75, 90].map((d) => binsForDepth(d, 100)), [70, 81, 140, 232]);
  assert.deepEqual([50, 55, 75, 90].map((d) => binsForDepth(d, 80)), [87, 101, 174, 289]);
  assert.deepEqual([50, 55, 75, 90].map((d) => binsForDepth(d, 125)), [56, 65, 112, 186]);
});

test("width rule: near the high 75 %, otherwise 55 %, never narrower than the deployed range", () => {
  assert.equal(depthFor(-5), 75);
  assert.equal(depthFor(-20), 55);
  assert.equal(depthFor(-50), 55);
  assert.equal(depthFor(null), null);
  assert.deepEqual([wideGeometry(geom(), 75).lo, wideGeometry(geom(), 75).hi], [-139, 0]);
  assert.equal(wideGeometry(geom(69, { binStep: 125 }), 55).lo, -68); // 65 bins < 69 deployed
});

test("equal SOL per bin: 232 bins earn and lose exactly what 69 bins do while price stays inside the first 69", () => {
  const n = 69, N = 232;
  const narrow = initLadder(geom(n));
  const wide = initLadder(geom(N, { C: N / n }));
  for (const a of range(10, -68)) near(ladderValue(wide, a) - N / n, ladderValue(narrow, a) - 1);
  for (const [x, y] of [[0, -40], [-40, -10], [-10, -68], [-68, 5]]) near(accrueCrossing(wide, x, y).w, accrueCrossing(narrow, x, y).w);
  assert.ok(ladderValue(wide, -100) - N / n < ladderValue(narrow, -100) - 1 - 0.05, "below bin 69 the wide one keeps buying");
  near(n / N, 0.2974, 1e-4); // at equal capital it behaves like 30 % of the size
});

test("the identity through runArm and the control: no path below bin 69 and no early exit → wide = control", () => {
  const n = 69, N = 232, g = geom(n);
  const p = pts([...range(0, -60), ...range(-59, -20)]);
  const opts = { c: 0.02, r: 0.01, ...noExit };
  const live = runArm(g, p, opts);
  const wide = runArm(geom(N), p, opts);
  assert.ok(live.fees > 0 && live.net < 0);
  near(wide.net, (n / N) * live.net);
  const s = sizeComparisons({ n, N, wide, liveNet: live.net });
  for (const k of ["risk", "capital", "liquidity"]) near(s[k].vs_control, -EXTRA_TX_GAS_SOL);
  near(s.liquidity.wide, live.net - EXTRA_TX_GAS_SOL);
  near(s.risk.scale, 0.3);
});

test("stop arithmetic: price drop at which a percentage stop is reached (bin step 100, no fees)", () => {
  const drop = (n, stop) => Math.round(priceDropAtStop(geom(n), stop));
  assert.deepEqual([70, 140, 232].map((n) => drop(n, -15)), [39, 52, 62]);
  assert.deepEqual([70, 140, 232].map((n) => drop(n, -25)), [48, 62, 73]);
  assert.deepEqual([70, 140, 232].map((n) => drop(n, -50)), [66, 77, 87]);
  // independent: inside the range, d bins down a spot ladder has lost Σ_{j≤d} (1 − q^j) / n
  const q = 1 / 1.01, n = 140;
  let d = 0, loss = 0;
  while (loss < 0.15) { d++; loss += (1 - Math.pow(q, d)) / n; }
  near(priceDropAtStop(geom(n), -15), (1 - Math.pow(q, d)) * 100, 1e-9);
});

test("risk-equal size loses the same SOL at the stop as the live ladder does at its own", () => {
  near(RISK_EQUAL_SCALE * 0.5, 0.15);
  const p = pts(range(0, -400), 1000);
  const live = runArm(geom(), p, { stopPct: -15, r: 0, trailing: false });
  const wide = runArm(geom(140), p, { stopPct: -50, r: 0, trailing: false });
  assert.equal(live.rule, "stop");
  assert.equal(wide.rule, "stop");
  assert.ok(wide.exit_a < live.exit_a);
  near(RISK_EQUAL_SCALE * wide.net, live.net, 0.01); // one or two bins of overshoot
});

test("a dip that stops the live ladder and recovers: the loose arm is still open, then exits at the top", () => {
  const p = pts([...range(0, -55), ...range(-54, 8)]);
  assert.equal(runArm(geom(), p, { stopPct: -15, trailing: false }).rule, "stop");
  const w = runArm(geom(140), p, { stopPct: -50, trailing: false, c: 0.05 });
  assert.equal(w.rule, "harvest");
  assert.ok(w.net > 0);
  assert.equal(w.exit_cost, 0); // all SOL above the range
});

test("the stop needs two readings in a row; a stop exit pays three times the slippage ratio", () => {
  const g = geom();
  const oneTouch = pts([0, -20, -60, -20, -20]);
  assert.equal(runArm(g, oneTouch, { stopPct: -15, trailing: false }).rule, "horizon");
  const two = pts([0, -20, -60, -61]);
  const a = runArm(g, two, { stopPct: -15, trailing: false, r: 0.01 });
  const b = runArm(g, two, { ...noExit, r: 0.01 });
  assert.equal(a.rule, "stop");
  near(a.exit_cost, 3 * b.exit_cost);
  near(runArm(g, two, { stopPct: -15, trailing: false, r: 0.09 }).exit_cost, 0.1 * (b.exit_cost / 0.01));
});

test("other exits: imposed close, out of range below for 60 min, unfilled above, horizon, trailing", () => {
  const g = geom();
  const flat = pts([0, -5, -6, -7, -8]);
  const im = runArm(g, flat, { forceCloseT: T0 + 120_000 });
  assert.deepEqual([im.rule, im.exit_a], ["imposed", -6]);
  const below = pts([0, ...Array(80).fill(-75)]);
  const o = runArm(g, below, noExit);
  assert.deepEqual([o.rule, o.exit_t], ["oor_below", T0 + 61 * 60_000]);
  assert.equal(runArm(g, pts([0, 10, 26]), {}).rule, "unfilled_above");
  const h = runArm(g, [...pts([0, -30]), { t: T0 + 49 * 3600_000, a: 0 }], noExit);
  assert.deepEqual([h.rule, h.exit_a, h.flat_tail], ["horizon", -30, true]);
  assert.ok(h.net_stress < h.net);
  const tr = runArm(g, pts([0, -30, ...range(-29, -2), ...range(-3, -40)]), { c: 0.2, takeProfit: 1e9 });
  assert.equal(tr.rule, "trailing");
});

test("only fees after the live close are halved", () => {
  const p = pts([0, -10, 0, -10]).map((x, i) => ({ ...x, post: i >= 2 }));
  const x = runArm(geom(), p, { ...noExit, c: 0.1 });
  assert.ok(x.fees_post > 0 && x.fees_post < x.fees);
  near(x.net - x.net_fee_halved, 0.5 * x.fees_post);
});

test("the command line refuses to run", async () => {
  const { spawnSync } = await import("node:child_process");
  const r = spawnSync(process.execPath, [new URL("../scripts/replay/wide_range_replay.js", import.meta.url).pathname, "--dir", "x"]);
  assert.equal(r.status, 2);
});

// ─── entry context ─────────────────────────────────────────────────────────

const H = 3600, E0 = 1_760_000_400 - (1_760_000_400 % H); // an exact hour
const hourly = (vols, endS = E0, price = 1) => vols.map((v, i) => ({ t: endS - (vols.length - i) * H, tf: H, o: price, h: price, l: price, c: price, v }));

test("distance from the high uses only candles that ended by the entry", () => {
  const ks = hourly([1, 1, 1]);
  ks[0].h = 2;
  ks[2].c = 1.1;
  near(distanceFromHigh(ks, E0), -45);
  // the candle in progress holds a higher high: ignored
  near(distanceFromHigh([...ks, { t: E0, tf: H, o: 1, h: 9, l: 1, c: 9, v: 1 }], E0 + 600), -45);
  // completed 5-minute candles of the entry hour count
  near(distanceFromHigh([...ks, { t: E0, tf: 300, o: 1, h: 4, l: 1, c: 3, v: 1 }], E0 + 600), -25);
  assert.equal(distanceFromHigh(ks, E0 + 3 * H), null);
  assert.equal(distanceFromHigh([], E0), null);
});

test("bands are the registered ones", () => {
  assert.deepEqual([0, -19.9, -20, -39.9, -40, -55, -55.1, null].map(highBand), ["near", "near", "between", "between", "pullback", "pullback", "deep", null]);
});

test("volume trend: last 3 completed hours against the 3 before; missing hours are zero volume", () => {
  assert.deepEqual(volumeTrend(hourly([10, 10, 10, 5, 5, 5]), E0 + 100), { ratio: 0.5, bucket: "declining" });
  assert.equal(volumeTrend(hourly([10, 10, 10, 8, 8, 8]), E0).bucket, "healthy");
  assert.equal(volumeTrend(hourly([10, 10, 10, 1, 1, 1]), E0).bucket, "collapsed");
  const gap = hourly([10, 10, 10, 15, 0, 0]).filter((k) => k.v > 0);
  assert.equal(volumeTrend(gap, E0).ratio, 0.5);
  assert.equal(volumeTrend(hourly([10, 10, 5, 5, 5]), E0), null); // pool younger than six hours
  assert.equal(volumeTrend([...hourly([10, 10, 10, 5, 5, 5]), { t: E0, tf: H, o: 1, h: 1, l: 1, c: 1, v: 1e9 }], E0 + 600).ratio, 0.5);
  assert.deepEqual([{ bucket: "declining" }, { bucket: "healthy" }, { bucket: "collapsed" }, null].map(shapeForTrend), ["bid_ask", "spot", "spot", "spot"]);
});

test("token tiers: 24 h is still new; a new pair gets a sixth of a proven one", () => {
  assert.deepEqual([0, 24, 24.1, -1, null].map(tokenTier), ["new", "new", "proven", null, null]);
  near(tierMultiplier("new"), 1 / 6);
  assert.equal(tierMultiplier("proven"), 1);
});
