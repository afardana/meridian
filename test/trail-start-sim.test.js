// The offline comparison of docs/experiments/trail-start-high-fee.md (scripts/experiments/trail_start_sim.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { compare, grade, valueAt, tierOf, PASS, PRIMARY_START } from "../scripts/experiments/trail_start_sim.js";
import { countRecords, countSpecError } from "../scripts/experiments/lib.js";

const T0 = Date.parse("2027-01-05T00:00:00Z"), MIN = 60_000, NOW = T0 + 86400_000;
const near = (a, b, e = 1e-9) => assert.ok(Math.abs(a - b) < e, `${a} vs ${b}`);
// Three bins, 0.5 SOL of liquidity each, active bin 11: worth 1 + 0.5 / 1.01 SOL.
const V11 = 1 + 0.5 / 1.01;
const contents = { from_bin: 10, weights: [1000, 1000, 1000], value_sol: V11, value_bin: 11 };
let n = 0;
const rec = ({ peak = 3, fire = 2, fee = 5, at = T0, pool = `POOL${n}`, ...over } = {}) => ({
  position: `P${n++}`, pool, pool_name: "X-SOL", recorded_at: new Date(at).toISOString(), exit_family: "trailing_tp", minutes_in_range: 100, fees_sol_true: 0.02, ...over,
  trail_start_shadow: { at: new Date(at).toISOString(), base_fee_pct: fee, drop_pct: 1, peak_pct: peak, fire_pct: fire, held_starts: [3, 4, 5].filter((s) => peak < s), stop_pct: -22.5, take_profit_pct: 45, pct_base_sol: 1.5, active_bin: 11, bin_step: 100, contents, ...over.stamp },
});
const follow = (r) => ({ position_address: r.position, pool_address: r.pool, closed_at: r.recorded_at, exit_bin: 11, followed_until: new Date(Date.parse(r.recorded_at) + 360 * MIN).toISOString() });
/** bins: [[minute, bin], …], each held until the next with a row every 5 minutes. */
const ticks = (r, bins, until = 360) => {
  const out = [];
  bins.forEach(([m, b], i) => { for (let t = m; t < (bins[i + 1]?.[0] ?? until + 1); t += 5) out.push({ pool_address: r.pool, at: new Date(Date.parse(r.recorded_at) + t * MIN).toISOString(), seen: b != null, active_bin: b, bin_step: 100 }); });
  return out;
};
const run = (r, bins, o = {}) => compare(r, o.start ?? 4, follow(r), ticks(r, bins, o.until), { now: NOW, feeShare: 0, ...o });

test("the closed position's bins at later bins, by hand", () => {
  near(valueAt(contents, 100, 11).sol, V11);
  near(valueAt(contents, 100, 11).token, 0.25 + 0.5 / 1.01);
  near(valueAt(contents, 100, 12).sol, 1.5);
  assert.deepEqual([13, 40].map((a) => valueAt(contents, 100, a).token), [0, 0], "over the range: all SOL");
  near(valueAt(contents, 100, 8).sol, 0.5 * (1.01 ** -2 + 1.01 ** -3 + 1.01 ** -4));
  near(valueAt(contents, 100, 8).token, valueAt(contents, 100, 8).sol);
  near(valueAt({ ...contents, value_sol: 2 * V11 }, 100, 12).sol, 3);
});

test("held to the end of the 6 h: PnL, exit swap and difference by hand", () => {
  const x = run(rec(), [[1, 10]]);
  const v = 0.5 + 0.5 / 1.01 + 0.5 / 1.01 ** 2, pnl = 2 + (100 * (v - V11)) / 1.5;
  assert.equal(x.rule, "6 h");
  near(x.pnl_pct, pnl);
  near(x.live_net_sol, 0.03 - 0.046 * (0.25 + 0.5 / 1.01));
  near(x.net_sol, 0.015 * pnl - 0.046 * (0.25 + 0.5 / 1.01 + 0.5 / 1.01 ** 2));
  near(x.delta_sol, x.net_sol - x.live_net_sol);
  // half of the own fee income: 0.02 SOL / 100 min × 0.5 = 0.0001 a minute in range, 356 minutes read
  near(run(rec(), [[1, 10]], { feeShare: 0.5 }).pnl_pct - pnl, (100 * 0.0001 * 356) / 1.5, 1e-9);
});

// A wide range so that the PnL can move: 60 bins of 0.05 SOL, active bin 30.
const wide = (o = {}) => { const c = { from_bin: 0, weights: Array(60).fill(1000), value_sol: 3, value_bin: 30 }; return rec({ ...o, stamp: { contents: c, active_bin: 30, pct_base_sol: 3 } }); };
test("the variant's trailing starts at its own start and closes the drop under the new peak", () => {
  const pnlAt = (a) => 2 + (100 * (valueAt(wide().trail_start_shadow.contents, 100, a).sol - 3)) / 3;
  const up = [36, 40, 44].find((a) => pnlAt(a) >= 4);
  assert.ok(pnlAt(up) < 5, "between the 4 and the 5 % start");
  const x = run(wide(), [[1, 29], [10, up], [20, 25]]);
  assert.equal(x.rule, "trailing");
  assert.equal(x.minutes, 20);
  near(x.peak_pct, pnlAt(up));
  near(x.pnl_pct, pnlAt(25));
  assert.equal(run(wide(), [[1, 29], [10, up], [20, 25]], { start: 5 }).rule, "6 h", "5 % never started");
});

test("stop, the range edges, and a stop level that was tighter", () => {
  assert.equal(run(wide(), [[1, 20], [30, -20]]).rule, "stop");
  const tight = wide(); tight.trail_start_shadow.stop_pct = -5;
  assert.equal(run(tight, [[1, 8]]).rule, "stop");
  assert.notEqual(run(wide(), [[1, 8]]).rule, "stop");
  const under = run(rec(), [[1, 8]]);
  assert.deepEqual([under.rule, under.minutes], ["under the range", 61]);
  assert.equal(run(rec({ peak: 2.4, fire: 1.2 }), [[1, 13], [30, 18]]).rule, "over the range");
});

test("the live rule and the variant close together once the start was reached; missing data is counted, never 0", () => {
  assert.equal(run(rec({ peak: 4.2 }), []).status, "same");
  const why = (r, b, o) => run(r, b, o).why;
  assert.match(why(rec(), [[1, 11]], { until: 100 }), /gap/);
  assert.match(why(rec(), [[20, 11]]), /gap/);
  assert.match(why(rec(), [[1, 11], [50, null], [90, 11]]), /gap/);
  assert.match(why(rec({ stamp: { contents: null } }), [[1, 11]]), /bins/);
  assert.match(why(rec({ stamp: { base_fee_pct: null } }), [[1, 11]]), /fee/);
  assert.match(why(rec({ agent: { deferrals: [{}] } }), [[1, 11]]), /agent/);
  const r = rec();
  assert.match(compare(r, 4, undefined, [], { now: NOW }).why, /not followed/);
  assert.equal(compare(r, 4, undefined, [], { now: T0 + 60 * MIN }).status, "pending");
  assert.equal(compare(r, 4, follow(r), ticks(r, [[1, 11]]), { now: T0 + 60 * MIN }).status, "pending");
  assert.match(compare(r, 4, { ...follow(r), closed_at: new Date(T0 + 3600_000).toISOString() }, [], { now: NOW }).why, /another/);
});

const up = [[1, 12]], down = [[1, 8]];
const book = (cases) => {
  const records = cases.map(([bins, o], i) => rec({ at: T0 + i * 86400_000, ...o }));
  return [records, { follows: records.map(follow), ticks: records.flatMap((r, i) => ticks(r, cases[i][0])) }, { now: T0 + 60 * 86400_000 }];
};
const failed = (rep) => rep.checks.filter((c) => !c.pass).map((c) => c.name[0]).join("");
test("the registered rule: met, drop, too few, one pool carries it, ungraded cases, lower tiers only reported", () => {
  const good = grade(...book(Array(15).fill([up])));
  assert.deepEqual([good.verdict, good.n, failed(good)], ["met", 15, ""]);
  assert.equal(grade(...book(Array(15).fill([down]))).verdict, "drop");
  const few = grade(...book(Array(14).fill([up])));
  assert.deepEqual([few.verdict, few.closed], ["insufficient", false]);
  const [rs, paths] = book(Array(14).fill([up]));
  assert.equal(grade(rs, paths, { now: Date.parse("2027-07-01") }).closed, true);
  assert.ok(failed(grade(...book([...Array(12).fill([up, { pool: "ONE" }]), ...Array(3).fill([down])]))).includes("2"));
  const lost = grade(...book([...Array(15).fill([up]), ...Array(4).fill([[[20, 12]]])]));
  assert.equal(failed(lost), "6");
  assert.equal(lost.verdict, "not_met");
  const low = grade(...book([[up, { fee: 2 }], [up, { fee: 1 }], [up, { fee: null }], [up, { rebalance_leg: true }]]));
  assert.equal(low.n, 0);
  assert.deepEqual(Object.entries(low.tiers).filter(([, t]) => t[4].closes).map(([k]) => k), ["1 - < 2 %", "2 - < 5 %", "unknown"]);
  assert.equal(tierOf(0.9).exitCostPct, 0.4);
});

test("document, schedule and grader agree; the board counts held closes in >= 5 % pools", () => {
  const doc = fs.readFileSync(new URL("../docs/experiments/trail-start-high-fee.md", import.meta.url), "utf8");
  const row = JSON.parse(fs.readFileSync(new URL("../scripts/experiments/schedule.json", import.meta.url), "utf8")).experiments["trail-start-high-fee"];
  assert.match(doc, /^config_key: trailStartShadowMode$/m);
  assert.match(doc, new RegExp(`Sample: ${PASS.minCases} graded cases`));
  assert.ok(doc.includes(`Primary: ${PRIMARY_START} %`) && doc.includes(PASS.timeArm));
  assert.deepEqual([row.need.target, row.time_arm, row.need.count.trail_start], [PASS.minCases, PASS.timeArm, { start: PRIMARY_START, min_fee: PASS.minFeePct }]);
  assert.equal(countSpecError(row.need.count), null);
  assert.match(countSpecError({ population: "bot", trail_start: {} }), /trail_start/);
  assert.equal(countRecords(row.need.count, [rec(), rec({ peak: 4.5 }), rec({ fee: 2 }), rec({ fee: null }), { ...rec(), trail_start_shadow: undefined }]), 1);
});
