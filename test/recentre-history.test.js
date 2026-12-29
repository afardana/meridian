import { test } from "node:test";
import assert from "node:assert/strict";
import { pastRecentres, recentreOf, RECENTRE_SAME_POOL_NOTE } from "../recentre-history.js";
import { buildStraddleContext, STRADDLE_SYSTEM_PROMPT } from "../straddle-decision.js";

const NOW = Date.parse("2026-12-30T12:00:00Z");
const iso = (hAgo) => new Date(NOW - hAgo * 3_600_000).toISOString();
const decision = (o = {}) => ({ at: iso(3), action: "straddle", executed: true, pnl_pct_at_decision: 5, bins_below: 40, bins_above: 20, ...o });
const rec = (o = {}) => ({
  pool: "POOL", straddle_count: 1, rebalance_count: 0, recorded_at: iso(1), amount_sol: 2, pnl_sol_net: -0.11,
  straddle_decision: [decision()], bin_range: { bins_below: 34, bins_above: 35 }, mae_pnl_pct: -12.34, ...o,
});

test("formula, worked example: harvest at +5 %, closed at −0.11 SOL on 2 SOL → −10 % of the proceeds", () => {
  // (100 × −0.11 / 2 − 5) / 1.05 = −10.5 / 1.05 = −10
  const r = recentreOf(rec());
  assert.ok(Math.abs(r.gain + 10) < 1e-9);
  assert.deepEqual([r.before, r.below, r.above, r.min, r.lowest, r.held], [5, 34, 35, 120, -12.34, false]);
  assert.deepEqual(pastRecentres([rec()], { pool: "POOL", now: NOW }), {
    all: { n: 1, gained: 0, median_pct: -10, mean_pct: -10, lost_10_or_more: 1, held_included: 0 },
    same_pool_n: 1,
    same_pool: [{ h_ago: 1, below: 34, above: 35, pnl_before: 5, gain_pct: -10, min: 120, lowest_pnl_pct: -12.3, held: false }],
    note: RECENTRE_SAME_POOL_NOTE,
  });
});

test("before = the executed straddle decision, else the last eligible gate event; bins from the decision when not stored", () => {
  const gate = (pnl, o = {}) => ({ at: iso(5), harvest_pnl_pct: pnl, eligible: true, enforce: true, ...o });
  const events = [gate(1), gate(2), gate(9, { eligible: false }), gate(8, { enforce: false })];
  assert.equal(recentreOf(rec({ straddle_gate_events: events })).before, 5, "the decision wins");
  const byGate = recentreOf(rec({ straddle_decision: [decision({ executed: false }), decision({ action: "cash_out" })], straddle_gate_events: events }));
  assert.deepEqual([byGate.before, byGate.min], [2, 240]);
  assert.deepEqual([recentreOf(rec({ bin_range: { min: 1, max: 9 } })).below, recentreOf(rec({ bin_range: null })).above], [40, 20]);
});

test("only single bot re-centres of the last 90 days; incomplete records are left out; held losers stay", () => {
  const out = [
    rec({ straddle_count: 0 }), rec({ straddle_count: 2 }), rec({ rebalance_count: 1 }), rec({ recorded_at: iso(91 * 24) }),
    rec({ pnl_sol_net: null }), rec({ amount_sol: 0 }), rec({ straddle_decision: undefined }), null,
  ];
  assert.equal(pastRecentres(out, { pool: "POOL", now: NOW }), null);
  const held = rec({ pool: "OTHER", was_held: true, pnl_sol_net: -1, rebalance_count: undefined });
  const gain = rec({ pool: "OTHER", pnl_sol_net: 0.31 }); // +10
  const got = pastRecentres([...out, held, gain, rec()], { pool: "NONE", now: NOW });
  assert.deepEqual(got, { all: { n: 3, gained: 1, median_pct: -10, mean_pct: -17.5, lost_10_or_more: 2, held_included: 1 } });
});

test("same pool: the newest 3 whatever the result, and the block stays within about 700 characters", () => {
  const long = (h) => rec({
    recorded_at: iso(h), straddle_decision: [decision({ at: iso(h + 900), pnl_pct_at_decision: 123.45 })],
    bin_range: { bins_below: 100, bins_above: 100 }, mae_pnl_pct: -99.99, pnl_sol_net: -1.999, was_held: true,
  });
  const got = pastRecentres([2100, 10, 1200, 500, 2000].map(long), { pool: "POOL", now: NOW });
  assert.equal(got.same_pool_n, 5);
  assert.deepEqual(got.same_pool.map((e) => e.h_ago), [10, 500, 1200]);
  assert.equal(got.all.held_included, 5);
  assert.ok(JSON.stringify(got).length <= 700, String(JSON.stringify(got).length));
});

test("failure → not available, never a throw; the question carries the key", () => {
  assert.equal(pastRecentres(() => { throw new Error("not initialised"); }), null);
  assert.equal(pastRecentres(undefined), null);
  assert.equal(pastRecentres([{ get straddle_count() { throw new Error("x"); } }]), null);
  assert.equal(buildStraddleContext({}).past_recentres, null);
  const block = pastRecentres(() => [rec()], { now: NOW });
  assert.deepEqual(buildStraddleContext({ m: { past_recentres: block } }).past_recentres, block);
});

test("the system prompt states the study, without the sentences it replaced", () => {
  for (const s of [
    "Evidence to 30 Dec 2026", "78 since October, median +0.7 %, mean −1.5 % (90 % range −3.6 to +0.6); 42 gained, 12 lost 10 % or more.",
    "simulation of 186 harvests, 33 ranges from −10/+10 to −60/+5 all averaged about −1 to 0 % against cash, differences within noise.",
    "7 % of cases with 5 above and 13 % with 30 above.", "13 % of cases with 10 below, 7 % with 25, 5 % with 50.",
    "Rise size, volatility, fee/TVL and PnL so far did not separate good from bad re-centres; do not cite them as proof.",
  ]) assert.ok(STRADDLE_SYSTEM_PROMPT.includes(s), s);
  assert.doesNotMatch(STRADDLE_SYSTEM_PROMPT, /more upside is kept|move looks exhausted|fees look likely/);
});

test("index.js hands the question the block (shadow and llm share the one gather)", async () => {
  const fs = await import("node:fs");
  assert.match(fs.readFileSync(new URL("../index.js", import.meta.url), "utf8"), /past_recentres: pastRecentres\(getAllPerformance, \{ pool: p\.pool \}\),/);
});
