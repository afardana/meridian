import { test } from "node:test";
import assert from "node:assert/strict";
import { clusterCI, withoutTopCluster, halves, sum } from "../scripts/replay/cluster_stats.js";
import { qualifyingEvents, parseFunnel, validity, supplyReader, regimeAt, nearestRank, grade as gradeRegime, loadStore } from "../scripts/replay/regime_throttle_replay.js";
import { toUnit, resultAtSize, neutralSizes, deltaSum, grade as gradeTiers } from "../scripts/replay/size_tiers_replay.js";
import { planNext, mergePages, pageCandles, entryTimeMs, SOL } from "../scripts/replay/entry_path_data.js";
import { prepareUnit } from "../scripts/replay/entry_path.js";
import { evaluateVariant, summarize, verdict, VARIANTS } from "../scripts/replay/wide_range_replay.js";
import { haircutFees, atLiveClose, evaluateShapes, bucketOf, grade as gradeShape } from "../scripts/replay/shape_trend_replay.js";
import { grade as gradeHigh, winsor } from "../scripts/replay/high_distance_replay.js";
import { initLadder, accrueCrossing } from "../scripts/replay/bidask_flip_replay.js";

// Synthetic data for the five replays registered 2026-12-25.
const near = (x, y, eps = 1e-9) => assert.ok(Math.abs(x - y) < eps, `${x} vs ${y}`);
const HOUR = 3_600_000, DAY = 24 * HOUR;
const range = (from, to) => { const o = [], d = to >= from ? 1 : -1; for (let a = from; a !== to + d; a += d) o.push(a); return o; };

test("cluster statistics: whole clusters are resampled, the top cluster is the one whose removal hurts most", () => {
  const rows = [{ k: "a", v: 5, t: 1 }, { k: "a", v: 5, t: 2 }, { k: "b", v: 1, t: 3 }, { k: "c", v: -2, t: 4 }];
  const S = (rs) => sum(rs.map((r) => r.v));
  assert.deepEqual(withoutTopCluster(rows, (r) => r.k, S), { cluster: "a", value: -1 });
  const ci = clusterCI(rows, (r) => r.k, S, { resamples: 500 });
  assert.equal(ci.clusters, 3);
  assert.ok(ci.lo < 0 && ci.hi > 9);
  assert.deepEqual(clusterCI(rows, (r) => r.k, S, { resamples: 500 }), ci); // seeded
  assert.deepEqual(halves([...rows].reverse(), (r) => r.t).map(S), [10, -1]);
});

// ─── regime throttle ───────────────────────────────────────────────────────

test("a snapshot without a reason within 50 ms is an admission; 'ranked #' qualifies too", () => {
  const store = new Map([
    ["A", { snaps: [1000, 5000], reasons: [{ t: 999, reason: "tvl above maxTvl" }] }],
    ["B", { snaps: [2000], reasons: [{ t: 2001, reason: "ranked #6 by fee rate" }] }],
    ["C", { snaps: [3000], reasons: [{ t: 2940, reason: "x" }] }],
  ]);
  assert.deepEqual(qualifyingEvents(store).map((e) => [e.pool, e.t, e.kind]), [["B", 2001, "ranked"], ["C", 3000, "admitted"], ["A", 5000, "admitted"]]);
});

test("store loader reads the archive rows, the evicted pools and the hot document", () => {
  const ts = "2026-10-01T00:00:00.000Z";
  const s = loadStore({ items: `rejected-snaps,P,${ts},\nrejected-reasons,P,${ts},"a, b"\n`, pools: `Q,"{""snaps"":[{""ts"":""${ts}""}],""reasons"":[]}"\n`, hot: { R: { snaps: [{ ts }], reasons: [{ ts, reason: "z" }] } } });
  assert.deepEqual([...s.keys()], ["P", "Q", "R"]);
  assert.equal(s.get("P").reasons[0].reason, "a, b");
  assert.deepEqual(qualifyingEvents(s).map((e) => e.pool), ["Q"]);
});

test("validity compares each logged cycle with the admissions written right after it", () => {
  const f = parseFunnel("[2026-10-05T00:00:00.000+07:00] [SCREENING] funnel[rank]: universe=9 → safety=5 → gates=2 → admitted=2\n[2026-10-05T00:05:00.000+07:00] [SCREENING] funnel[rank]: universe=9 → safety=5 → gates=3 → admitted=3\n");
  assert.equal(f[0].gates, 2);
  const e = [5, 6].map((d) => ({ t: f[0].t + d, kind: "admitted" }));
  assert.deepEqual(validity(f, e), { cycles: 2, within1: 0.5, exact: 0.5 });
});

test("regime: past days only, unknown without coverage or history, low = lower third and under the median", () => {
  const start = Date.parse("2026-09-26T00:00:00Z"), funnel = [], events = [];
  for (let h = 0; h < 30 * 24; h++) funnel.push({ t: start + h * HOUR + 1, gates: 1 });
  for (let d = 0; d < 30; d++) for (let k = 0; k < (d === 29 ? 1 : 4 + (d % 3)); k++) events.push({ t: start + d * DAY + 2 * HOUR, pool: `p${d}_${k}`, kind: "admitted" });
  const reader = supplyReader({ funnel, events, deploys: [], mintOf: (p) => p });
  assert.equal(reader.value(start + DAY), 4);
  assert.equal(regimeAt(start + 5 * DAY + 1, reader).why, "history");
  assert.equal(regimeAt(start + 30 * DAY - 1, reader).regime, "low");
  assert.equal(regimeAt(start + 20 * DAY, reader).regime, "normal"); // 5 tokens that day, above the lower third
  assert.equal(regimeAt(start + 40 * DAY, reader).why, "coverage");
  assert.equal(nearestRank([3, 1, 2], 0.33), 1);
  // the same token in two pools counts once
  assert.equal(supplyReader({ funnel, events, deploys: [], mintOf: () => "m" }).value(start + DAY), 1);
});

const regimeRows = (lowNet) => Array.from({ length: 120 }, (_, i) => {
  const low = i % 3 === 0, t = Date.parse("2026-10-10T12:00:00Z") + i * 8 * HOUR;
  return { regime: low ? "low" : "normal", rec: { recorded_at: new Date(t).toISOString(), minutes_held: 0, base_mint: `m${i % 20}`, amount_sol: 1, pnl_sol_net: low ? lowNet : 0.02, pnl_pct: low ? lowNet * 100 : 2 } };
});
test("regime verdict: a losing low group passes, a winning one is a drop, a small one is insufficient", () => {
  assert.equal(gradeRegime(regimeRows(-0.03)).verdict, "met");
  assert.equal(gradeRegime(regimeRows(0.01)).verdict, "drop");
  assert.equal(gradeRegime(regimeRows(-0.03).slice(0, 60)).verdict, "insufficient");
});

// ─── size tiers ────────────────────────────────────────────────────────────

test("size: same size is the identity; exit impact is quadratic, fees dilute, gas is fixed", () => {
  const u = { s: 1, net: 0.1, fees: 0.06, slip: 0.01, gas: 0.001, T: 1000 };
  near(resultAtSize(u, 1), 0.1);
  near(resultAtSize(u, 2, 0), 2 * (0.1 + 0.001) - 0.001);
  near(resultAtSize(u, 2), 0.051 * 2 + 0.06 * 2 * (1001 / 1002) - 0.04 - 0.001);
  near(resultAtSize({ ...u, fees: null, slip: null, T: null }, 2), 2 * 0.101 - 0.001);
});

test("capital-neutral sizes keep the total and respect the 2 % cap", () => {
  const us = [{ s: 1, T: 1e6 }, { s: 1, T: 1e6 }, { s: 1, T: 60 }];
  const { sizes, capped } = neutralSizes(us, (u) => (u === us[0] ? 1 / 6 : 1));
  near(sum(sizes), 3, 1e-6);
  near(sizes[2], 1.2);
  near(sizes[1] / sizes[0], 6, 1e-6);
  assert.equal(capped, 1);
});

const rec = (i, over = {}) => ({ recorded_at: new Date(Date.parse("2026-10-01T00:00:00Z") + i * HOUR).toISOString(), minutes_held: 60, amount_sol: 1, pnl_sol_net: 0, pnl_pct: 0, base_mint: `m${i % 40}`, signal_snapshot: { token_age_hours: i % 2 ? 5 : 100 }, ...over });
test("tiers: better proven tokens pass, equal tiers do not, unknown age is excluded", () => {
  assert.equal(toUnit(rec(1)).tier, "new");
  assert.equal(toUnit(rec(1, { signal_snapshot: {} })).reason, "no_token_age");
  assert.equal(toUnit(rec(1, { signal_snapshot: {}, base_token_created_at: "2026-09-29T00:00:00Z" })).tier, "proven");
  assert.equal(toUnit(rec(1, { adopted: true })).reason, "not_bot");
  const units = Array.from({ length: 200 }, (_, i) => toUnit(rec(i, { pnl_sol_net: i % 2 ? -0.02 : 0.02 })));
  assert.equal(gradeTiers(units).verdict, "met");
  const flat = Array.from({ length: 200 }, (_, i) => toUnit(rec(i, { pnl_sol_net: 0.01 })));
  near(deltaSum(flat, (u) => (u.tier === "new" ? 1 / 6 : 1)), 0, 1e-6);
  assert.equal(gradeTiers(flat).verdict, "drop");
});

// ─── data layer ────────────────────────────────────────────────────────────

test("candle pages: chained backwards until every window is covered, never past a complete page", () => {
  const w = [{ from: 100, to: 1000 }, { from: 5000, to: 5100 }];
  assert.deepEqual(planNext(w, []), { before: 5100 });
  let pages = [{ before: 5100, first: 900, complete: false }];
  assert.deepEqual(planNext(w, mergePages(pages)), { before: 900 });
  pages = [...pages, { before: 900, first: 300, complete: true }];
  assert.equal(planNext(w, mergePages(pages)), null);
});

test("a pool quoted the other way round is inverted; entry time of an adopted row is the adoption", () => {
  const [k] = pageCandles({ base: SOL, list: [[0, 2, 4, 1, 2, 9]] }, 300);
  assert.deepEqual([k.o, k.h, k.l, k.c], [0.5, 1, 0.25, 0.5]);
  assert.equal(entryTimeMs({ adopted: true, adopted_at: "2026-10-02T00:00:00Z", recorded_at: "2026-10-03T00:00:00Z", minutes_held: 1 }), Date.parse("2026-10-02T00:00:00Z"));
});

// ─── path replays ──────────────────────────────────────────────────────────

const T0 = Date.parse("2026-10-10T00:00:00Z");
const S = 1.01;
/** own path 1 bin a minute, candles for the whole 48 h following `later` (one bin per 5 min, then flat) */
function unit(ownBins, later, over = {}) {
  const own = ownBins.map((a, i) => ({ t: T0 + i * 60_000, a }));
  const closeMs = own[own.length - 1].t;
  const u = { position: "P", pool_name: "X", base_mint: "m", strategy: "spot", lo: -60, hi: 0, binStep: 100, C: 1, deployMs: T0, closeMs, fees: 0, r: 0.003, exit_family: "stop_loss", own, rec: {}, ...over };
  const binAt = (t) => { const i = Math.floor((t - T0) / 60_000); return i < 0 ? 0 : i < ownBins.length ? ownBins[i] : later[Math.min(later.length - 1, Math.floor((t - closeMs) / 300_000))]; };
  const m5 = [];
  for (let t = T0 - 12 * 300_000; t < T0 + 49 * HOUR; t += 300_000) { const o = Math.pow(S, binAt(t)), c = Math.pow(S, binAt(t + 299_000)); m5.push({ t: t / 1000, tf: 300, o, c, h: Math.max(o, c), l: Math.min(o, c), v: 1 }); }
  const L = initLadder({ lo: u.lo, hi: u.hi, binStep: 100, C: 1, strategy: u.strategy });
  // recorded pnl = the passive model's own figure, so the unit is valid
  const x0 = atLiveClose(L, own, 1, 0, 0);
  u.pnl_pct = (x0 + u.fees) * 100;
  return prepareUnit(u, [], m5, [], over.offHigh ?? -5);
}

test("prepared path: own ticks, then calibrated candles to 48 h; an imposed close gets a point at the live close", () => {
  const x = unit(range(0, -45), range(-45, 8));
  assert.equal(x.reason, null);
  near(x.base.err, 0, 1e-9);
  assert.ok(x.path.some((p) => p.post) && x.path[x.path.length - 1].t > T0 + 47 * HOUR);
  assert.ok(x.path.every((p, i) => i === 0 || p.t >= x.path[i - 1].t));
  const y = unit([...range(0, -30), ...range(-29, -10)], [-10], { exit_family: "low_yield" });
  assert.equal(evaluateVariant(y, VARIANTS[0]).wide.rule, "imposed");
  assert.equal(prepareUnit({ ...x.unit }, [], [], [], -5).reason, "no_path:no_candles");
});

test("wide variant: holds through the live stop and exits on the recovery; the control is the shrunk live result", () => {
  const x = unit(range(0, -45), range(-45, 8), { fees: 0.05 });
  const e = evaluateVariant(x, VARIANTS[0]);
  assert.deepEqual([e.n, e.N, e.later], [61, 140, true]);
  assert.ok(x.base.net < -0.09 && e.plain.risk.wide > 0);
  near(e.plain.risk.control, 0.3 * (61 / 140) * x.base.net);
  const s = evaluateVariant(x, VARIANTS.find((v) => v.id === "N_S50"));
  assert.equal(s.N, 61);
});

test("wide verdict: drop when it loses to the shrunk ladder, insufficient under 150 positions", () => {
  const ok = { n: 200, tokens: 50, later: 40, sum_w: 1, vs_live: 1, vs_control: 1, ci_vs_control: { lo: 0.1 }, wo_top: { w: 1, vs_live: 1, vs_control: 1 }, halves: [{ w: 1, vs_control: 1 }, { w: 1, vs_control: 1 }], stress: { w: 1, vs_live: 1, vs_control: 1 }, deep_share: 0.05, lose10_w: 0.05, lose10_live: 0.05 };
  assert.equal(verdict(ok, 0.1).verdict, "met");
  assert.equal(verdict({ ...ok, vs_control: -1 }, 0.1).verdict, "drop");
  assert.equal(verdict({ ...ok, deep_share: 0.2 }, 0.1).verdict, "not_met");
  assert.equal(verdict({ ...ok, n: 100 }, 0.1).verdict, "insufficient");
  assert.equal(verdict(ok, 0.6).verdict, "invalid_model");
  const x = unit(range(0, -45), range(-45, 8));
  const r = { token: "m", close_ms: 1, deploy_ms: 0, C: 1, base: x.base.net, v: { W: evaluateVariant(x, VARIANTS[0]) } };
  assert.equal(summarize([r, { ...r, token: "k", close_ms: 2 }], "W").tokens, 2);
});

test("fee haircut: half after the close, half on liquidity the deployed shape did not have", () => {
  const g = { lo: -9, hi: 0, binStep: 100, C: 1 }, spot = initLadder({ ...g, strategy: "spot" }), ba = initLadder({ ...g, strategy: "bid_ask" });
  const p = [0, -9].map((a, i) => ({ t: i, a, post: false })), q = [{ t: 0, a: 0 }, { t: 1, a: -9, post: true }];
  const full = accrueCrossing(spot, 0, -9).w;
  near(haircutFees(spot, spot, p, 9, 1), full);
  near(haircutFees(spot, spot, q, 9, 1), full / 2);
  const b = haircutFees(ba, spot, p, 9, 1), raw = accrueCrossing(ba, 0, -9).w;
  assert.ok(b < raw && b > raw / 2);
});

test("bid-ask loses less than spot when the price keeps falling; both arms run their own exits", () => {
  const x = unit(range(0, -45), [-45]);
  const s = evaluateShapes(x);
  assert.ok(s.bid_ask.net > s.spot.net && s.mix.net > s.spot.net && s.mix.net < s.bid_ask.net + 1e-9);
  assert.ok(s.bid_ask.fixed > s.spot.fixed);
  assert.deepEqual([null, 0.2, 0.5, 0.8].map((r) => bucketOf(r, [0.3, 0.8])), [null, "collapsed", "declining", "healthy"]);
});

test("shape verdict needs the interaction, not an unconditional gain", () => {
  const rows = (decl, heal) => Array.from({ length: 160 }, (_, i) => {
    const d = i % 2 === 0, v = d ? decl : heal, a = (n) => ({ net: n, haircut: n, fixed: n });
    return { C: 1, token: `t${i % 32}`, close_ms: i, bucket: d ? "declining" : "healthy", arms: { spot: a(0), bid_ask: a(v) } };
  });
  assert.equal(gradeShape(rows(0.01, -0.01)).verdict, "met");
  assert.equal(gradeShape(rows(0.01, 0.01)).verdict, "drop");
  assert.equal(gradeShape(rows(-0.01, -0.02)).verdict, "drop");
});

test("distance from the high: difference of winsorised means between the two registered bands", () => {
  const rows = (pb, nr) => Array.from({ length: 200 }, (_, i) => ({ band: i % 2 ? "near" : "pullback", token: `t${i % 30}`, close_ms: i, net: 0, pct: i % 2 ? nr : pb, pnl_pct: 0 }));
  assert.equal(winsor(66), 30);
  near(gradeHigh(rows(66, 1)).D, 29);
  assert.equal(gradeHigh(rows(4, 1)).verdict, "stage_a_passed");
  assert.equal(gradeHigh(rows(0, 1)).verdict, "drop");
  assert.equal(gradeHigh(rows(2, 1)).verdict, "not_met");
  assert.equal(gradeHigh(rows(4, 1).slice(0, 50)).verdict, "insufficient");
});
