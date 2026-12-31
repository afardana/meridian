// exit-rules-view.js: the state of every exit rule for the dashboard, against the contract and against the
// real evaluator (updatePnlAndCheckExits) on seeded random positions.
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const { exitRulesView, EXIT_RULE_IDS } = await import("../exit-rules-view.js");
const state = await import("../state.js");
const { publishDashboardReport, reportExitRulesField } = await import("../report.js");
const { config } = await import("../config.js");
const { dataPath } = await import("../repo-root.js");
await state.ensureStateInitialized();

const NOW = Date.now();
const ago = (min, now = NOW) => new Date(now - min * 60_000).toISOString();
const freeze = (o) => { if (o && typeof o === "object" && !Object.isFrozen(o)) { Object.freeze(o); Object.values(o).forEach(freeze); } return o; };

// Production settings of 2026-12-31.
const MGMT = freeze({
  youngStopEnabled: true, youngStopPct: -10, youngStopMaxAgeHours: 12, stopLossPct: -22.5, profitGraceStopLossMode: "paused",
  firstEntryProbationMode: "shadow", firstEntryProbationPct: -8, firstEntryProbationMin: 240, graceBackstopStopMode: "shadow", graceBackstopStopPct: -20,
  trailingTakeProfit: true, trailingTriggerPct: 2.2, trailingDropPct: 1, trailingMinPnlPct: null, trailingOvershootPct: 0.5, takeProfitPct: 45,
  roundTripHarvestEnabled: true, roundTripMinPnlPct: 1, roundTripFrozenTicks: 6, roundTripFrozenEpsilonPct: 0.05, roundTripMinBinsAbove: 5,
  outOfRangeBinsToClose: 50, outOfRangeBinsToCloseUnfilled: 25, unfilledMaxPnlPct: 1, outOfRangeWaitMinutesBelow: 60, outOfRangeWaitMinutesAbove: 720,
  minFeePerTvl24h: 1, minAgeBeforeYieldCheck: 120, adoptGraceMinutes: 30, poolHealthMinSnapshots: 3,
  maxHoldMode: "shadow", maxHoldMinutes: 360, surgeDecayExitEnabled: false, toxicConversionEnabled: false,
  adoptedProfitGraceMinutes: 60, harvestStraddleGraceMinutes: 60, degenLaneMode: "enforce", degenGraceMinutes: 5,
  tvlFloorExitMode: "enforce", tvlFloorExitUsd: 1000, tvlFloorExitLossPct: -20, holdThinPoolLimitMode: "off", holdTakeProfitMode: "enforce", holdTakeProfitPct: 45,
});
const row = (over = {}) => freeze({
  position: "P", pnl_pct: 1.63, effective_pnl_pct: 1.63, pnl_pct_suspicious: false, pnl_management_ready: true, pnl_basis: "sol", total_value_usd: 1,
  active_bin: -30, lower_bin: -69, upper_bin: 0, in_range: true, minutes_out_of_range: 0, age_minutes: 28, fee_per_tvl_24h: 12.4, fresh_snapshots: 9,
  tvl_floor_reading: { ok: true, tvl_usd: 143000 }, ...over,
});
const pos = (over = {}) => freeze({
  deployed_at: ago(28), adopted: false, token_age_hours_at_deploy: 40, first_entry: false, amount_sol: 1, peak_pnl_pct: 1.8, trailing_active: false,
  pnl_tick_history: [1.6, 1.63], entry_tvl: 140000, ...over,
});
const rulesOf = (p, t, m = {}, now = NOW) => Object.fromEntries(exitRulesView(p, t, freeze({ ...MGMT, ...m }), now).rules.map((r) => [r.id, r]));
const st = (r) => [r.state, r.why];

test("a normal bot position: every id in order, well-formed, the documented figures", () => {
  const v = exitRulesView(row(), pos(), MGMT, NOW);
  if (process.env.SHOW_EXAMPLE) console.log(JSON.stringify(v));
  assert.equal(v.v, 1);
  assert.equal(v.at, new Date(NOW).toISOString());
  assert.deepEqual(v.rules.map((r) => r.id), EXIT_RULE_IDS);
  for (const r of v.rules) {
    assert.deepEqual(Object.keys(r), ["id", "state", "metric", "dir", "now", "trigger", "unit", "why", "until", "extra"]);
    assert.ok(["active", "counting", "waiting", "paused", "shadow", "off", "na"].includes(r.state), r.id);
    assert.equal(["waiting", "paused", "na"].includes(r.state), r.why != null, r.id);
    for (const k of ["now", "trigger"]) assert.ok(r[k] === null || Number.isFinite(r[k]), `${r.id}.${k}`);
  }
  const r = rulesOf(row(), pos());
  assert.deepEqual(st(r.young_stop), ["na", "token_not_young"]);
  assert.deepEqual([r.stop_loss.state, r.stop_loss.now, r.stop_loss.trigger], ["active", 1.63, -22.5]);
  assert.deepEqual(st(r.grace_backstop), ["na", "no_grace"]);
  assert.deepEqual([r.trailing.state, r.trailing.dir, r.trailing.trigger], ["active", "up", 2.2]);
  assert.deepEqual(r.trailing.extra, { armed: false, start_pct: 2.2, drop_pct: 1, peak_pct: 1.8, floor_pct: null });
  assert.deepEqual([r.pumped_above.now, r.pumped_above.trigger], [0, 51]); // closes on MORE than 50
  assert.deepEqual(st(r.unfilled_above), ["na", "ladder_filled"]);
  assert.deepEqual([r.oor_below.state, r.oor_below.now, r.oor_below.trigger], ["active", 0, 60]);
  assert.deepEqual(st(r.low_yield), ["waiting", "too_young"]);
  assert.deepEqual([r.tvl_exit.state, r.tvl_exit.now, r.tvl_exit.trigger], ["active", 143000, 1000]);
  assert.deepEqual(r.tvl_exit.extra, { loss_pct: -20, liquidity_left_pct: 50, readings: 0, readings_needed: 3 });
  for (const id of ["surge_decay", "toxic_conversion", "hold_limit"]) assert.equal(r[id].state, "off", id);
  assert.equal(r.max_hold.state, "shadow");
  assert.deepEqual(st(r.hold_take_profit), ["na", "not_on_hold"]);
  assert.deepEqual(st(r.flow_guard), ["na", "not_armed"]);
});

test("young stop: active beside the stop loss, counting while its confirmation runs, unknown age is not young", () => {
  const young = pos({ token_age_hours_at_deploy: 3 });
  let r = rulesOf(row(), young);
  assert.equal(r.young_stop.state, "active");
  assert.equal(r.stop_loss.state, "active");
  r = rulesOf(row({ pnl_pct: -11, effective_pnl_pct: -11 }), pos({ token_age_hours_at_deploy: 3, young_stop_violated_since: ago(0.1) }));
  assert.equal(r.young_stop.state, "counting");
  assert.deepEqual(st(rulesOf(row(), pos({ token_age_hours_at_deploy: null })).young_stop), ["na", "token_not_young"]);
  assert.equal(rulesOf(row(), young, { youngStopEnabled: false }).young_stop.state, "off");
});

test("first entry: shadow, enforce, window over, not a first entry", () => {
  const first = pos({ first_entry: true });
  assert.equal(rulesOf(row(), first).first_entry_probation.state, "shadow");
  assert.equal(rulesOf(row(), first, { firstEntryProbationMode: "enforce" }).first_entry_probation.state, "active");
  assert.equal(rulesOf(row(), first, { firstEntryProbationMode: "off" }).first_entry_probation.state, "off");
  assert.deepEqual(st(rulesOf(row(), pos({ first_entry: true, deployed_at: ago(241) })).first_entry_probation), ["na", "superseded"]);
  assert.deepEqual(st(rulesOf(row(), pos()).first_entry_probation), ["na", "not_first_entry"]);
});

test("adoption grace: stops, profit rules and the above caps pause; the rest runs", () => {
  const t = pos({ adopted: true, adopted_at: ago(10), peak_pnl_pct: 9, profit_grace_active: true });
  const r = rulesOf(row({ age_minutes: 500 }), t);
  const until = new Date(NOW + 50 * 60_000).toISOString();
  for (const id of ["stop_loss", "trailing", "take_profit", "harvest", "pumped_above"]) {
    assert.deepEqual(st(r[id]), ["paused", "grace"], id);
    assert.equal(r[id].until, until, id);
  }
  assert.equal(r.trailing.extra.floor_pct, null); // a peak inside a grace is not a floor
  assert.equal(r.trailing.extra.armed, false);
  assert.equal(r.grace_backstop.state, "shadow");
  assert.equal(rulesOf(row(), t, { graceBackstopStopMode: "enforce" }).grace_backstop.state, "active");
  assert.equal(r.oor_below.state, "active");
  assert.equal(r.tvl_exit.state, "active");
  assert.deepEqual(st(r.low_yield), ["waiting", "adoption_grace"]);
  // the mode that keeps the stops live inside a grace
  const live = rulesOf(row(), t, { profitGraceStopLossMode: "active", graceBackstopStopMode: "enforce" });
  assert.equal(live.stop_loss.state, "active");
  assert.deepEqual(st(live.grace_backstop), ["na", "superseded"]);
  // degen lane: 5 minutes, so 10 minutes after adoption it is over; released: over at once
  assert.equal(rulesOf(row(), pos({ adopted: true, adopted_at: ago(10), tvl_lane: "degen" })).stop_loss.state, "active");
  assert.equal(rulesOf(row(), pos({ adopted: true, adopted_at: ago(10), profit_grace_released_at: ago(1) })).stop_loss.state, "active");
});

test("a bot straddle's grace does not pause the above-range caps", () => {
  const r = rulesOf(row(), pos({ straddled_at: ago(10), profit_grace_until: ago(-50) }));
  assert.deepEqual(st(r.stop_loss), ["paused", "grace"]);
  assert.equal(r.pumped_above.state, "active");
});

test("trailing: armed floor, absolute floor, re-base pending, off", () => {
  const armed = pos({ peak_pnl_pct: 5, trailing_active: true });
  let t = rulesOf(row(), armed).trailing;
  assert.deepEqual([t.state, t.dir, t.trigger, t.extra.floor_pct, t.extra.armed], ["active", "down", 4, 4, true]);
  t = rulesOf(row(), armed, { trailingMinPnlPct: 4.5 }).trailing;
  assert.equal(t.trigger, 4.5);
  for (const k of [{ hold_resume_rebase: true }, { profit_grace_active: true }, { capital_rebase_pending: { from_sol: 1 } }]) {
    t = rulesOf(row(), pos({ peak_pnl_pct: 5, trailing_active: true, ...k })).trailing;
    assert.deepEqual([t.extra.armed, t.extra.peak_pct, t.extra.floor_pct, t.trigger], [false, null, null, 2.2]);
  }
  assert.equal(rulesOf(row(), pos(), { trailingTakeProfit: false }).trailing.state, "off");
  assert.equal(rulesOf(row(), pos(), { takeProfitPct: null }).take_profit.state, "off");
  assert.deepEqual(st(rulesOf(row(), pos({ management_profile: "range_harvest" })).take_profit), ["na", "exempt"]);
});

test("HOLD, a lazy position and a half-finished close", () => {
  const evaluator = EXIT_RULE_IDS.slice(0, 15);
  const held = rulesOf(row(), pos({ hold_mode: true, peak_pnl_pct: 5, trailing_active: true }));
  for (const id of evaluator) assert.ok(!["active", "counting", "waiting"].includes(held[id].state), id);
  assert.deepEqual(st(held.stop_loss), ["paused", "hold"]);
  assert.equal(held.trailing.extra.floor_pct, null);
  assert.equal(held.tvl_exit.state, "active");
  assert.equal(held.hold_take_profit.state, "active");
  const until = ago(-90);
  const off = rulesOf(row(), pos({ hold_mode: true, hands_off_until: until }));
  for (const id of ["tvl_exit", "hold_take_profit"]) assert.deepEqual([...st(off[id]), off[id].until], ["paused", "hands_off", until], id);
  const lazy = rulesOf(row(), pos({ lazy: true }));
  assert.deepEqual(st(lazy.stop_loss), ["na", "exempt"]);
  assert.equal(lazy.tvl_exit.state, "active");
  const closing = rulesOf(row(), pos({ close_in_progress: { landed: 1 } }));
  for (const id of ["stop_loss", "oor_below", "tvl_exit"]) assert.deepEqual(st(closing[id]), ["paused", "close_in_progress"], id);
});

test("an unverified valuation: all evaluator rules when not ready, only the PnL rules when flagged", () => {
  const unready = rulesOf(row({ pnl_management_ready: false }), pos());
  for (const id of ["stop_loss", "take_profit", "pumped_above", "oor_below", "low_yield"]) assert.deepEqual(st(unready[id]), ["paused", "valuation_unverified"], id);
  assert.equal(unready.tvl_exit.state, "active");
  const flagged = rulesOf(row({ pnl_pct_suspicious: true }), pos());
  assert.deepEqual(st(flagged.stop_loss), ["paused", "valuation_unverified"]);
  assert.equal(flagged.oor_below.state, "active");
});

test("harvest, caps and out-of-range clocks", () => {
  const above = row({ active_bin: 30, in_range: false, minutes_out_of_range: 12 });
  let r = rulesOf(above, pos({ out_of_range_since: ago(12), pnl_tick_history: [3, 1.63, 1.6, 1.63] }));
  assert.deepEqual([r.harvest.state, r.harvest.now, r.harvest.trigger], ["counting", 30, 5]);
  assert.deepEqual(r.harvest.extra, { min_pnl_pct: 1, frozen_ticks: 3, frozen_needed: 6 });
  assert.deepEqual([r.oor_above.state, r.oor_above.now], ["counting", 12]);
  assert.deepEqual([r.oor_below.state, r.oor_below.now], ["active", 0]);
  r = rulesOf(row({ active_bin: 30, pnl_pct: 0.2, effective_pnl_pct: 0.2 }), pos());
  assert.deepEqual([r.unfilled_above.state, r.unfilled_above.now, r.unfilled_above.trigger], ["active", 30, 26]);
  assert.deepEqual(st(rulesOf(row({ pnl_pct: 0 }), pos(), { outOfRangeBinsToCloseUnfilled: 60 }).unfilled_above), ["na", "superseded"]);
  r = rulesOf(row({ active_bin: -80, in_range: false }), pos({ out_of_range_since: ago(33.5) }));
  assert.deepEqual([r.oor_below.state, r.oor_below.now], ["counting", 33]);
  r = rulesOf(row(), pos(), { outOfRangeWaitMinutesBelow: null, outOfRangeWaitMinutesAbove: 0, outOfRangeBinsToClose: null, outOfRangeBinsToCloseUnfilled: null, roundTripHarvestEnabled: false });
  for (const id of ["oor_below", "oor_above", "pumped_above", "unfilled_above", "harvest"]) assert.equal(r[id].state, "off", id);
});

test("low yield: each wait, then counting", () => {
  const old = row({ age_minutes: 400, fee_per_tvl_24h: 0.4 });
  assert.deepEqual(st(rulesOf(row({ age_minutes: 400, fresh_snapshots: 1 }), pos()).low_yield), ["waiting", "thin_history"]);
  const quiet = rulesOf(old, pos({ last_claim_at: ago(5) })).low_yield;
  assert.deepEqual([...st(quiet), quiet.until], ["waiting", "claim_quiet", new Date(NOW + 25 * 60_000).toISOString()]);
  const r = rulesOf(old, pos({ low_yield_streak: { since: ago(7), last_at: ago(1) } })).low_yield;
  assert.equal(r.state, "counting");
  assert.deepEqual(r.extra, { min_age_min: 120, age_min: 400, streak_min: 7, persist_min: 10 });
  assert.equal(rulesOf(old, pos({ low_yield_streak: { since: ago(70), last_at: ago(40) } })).low_yield.extra.streak_min, 0);
  assert.equal(rulesOf(row({ age_minutes: 400 }), pos()).low_yield.state, "active");
});

test("max hold, surge decay, toxic conversion", () => {
  const on = { maxHoldMode: "enforce", surgeDecayExitEnabled: true, toxicConversionEnabled: true };
  let r = rulesOf(row(), pos(), on);
  assert.deepEqual([r.max_hold.state, r.max_hold.now, r.max_hold.trigger], ["active", 28, 360]);
  assert.equal(r.surge_decay.state, "active");
  assert.deepEqual(st(r.toxic_conversion), ["na", "superseded"]);
  r = rulesOf(row({ active_bin: 3 }), pos({ deployed_at: ago(5) }), on);
  assert.deepEqual(st(r.max_hold), ["na", "superseded"]);
  assert.deepEqual(st(r.surge_decay), ["waiting", "too_young"]);
  assert.equal(r.toxic_conversion.state, "active");
  assert.equal(rulesOf(row(), pos({ adopted: true, adopted_at: ago(100) }), on).max_hold.state, "shadow"); // log only for operator positions
});

test("rules outside the evaluator: TVL streak, thin-pool limit, take profit on HOLD, flow guard", async () => {
  const streak = pos({ tvl_floor_exit: { count: 2, first_at: ago(4), last_at: ago(1) } });
  let r = rulesOf(row({ tvl_floor_reading: { ok: true, tvl_usd: 800 } }), streak).tvl_exit;
  assert.deepEqual([r.state, r.now, r.extra.readings], ["counting", 800, 2]);
  assert.equal(rulesOf(row(), streak, { tvlFloorExitMode: "shadow" }).tvl_exit.state, "shadow");
  assert.equal(rulesOf(row(), streak, { tvlFloorExitMode: "off" }).tvl_exit.state, "off");
  assert.equal(rulesOf(row({ tvl_floor_reading: { ok: false, reason: "x" } }), pos()).tvl_exit.now, null);

  const on = { holdThinPoolLimitMode: "enforce" };
  const thin = { hold_mode: true, entry_tvl: 40000 };
  assert.deepEqual(st(rulesOf(row(), pos({ entry_tvl: 40000 }), on).hold_limit), ["na", "not_on_hold"]);
  assert.deepEqual(st(rulesOf(row(), pos({ hold_mode: true }), on).hold_limit), ["na", "not_thin_pool"]);
  assert.deepEqual([rulesOf(row(), pos(thin), on).hold_limit.state, rulesOf(row(), pos(thin), on).hold_limit.trigger], ["active", -25]);
  assert.deepEqual(st(rulesOf(row(), pos({ ...thin, hold_thin_limit_exempt: true }), on).hold_limit), ["na", "exempt"]);
  const fresh = { ...thin, base_token_created_at: ago(28 + 600) };
  assert.deepEqual(st(rulesOf(row(), pos(fresh), on).hold_limit), ["na", "exempt"]); // young token
  assert.equal(rulesOf(row(), pos(fresh), { ...on, holdThinPoolYoungTokenHours: "junk" }).hold_limit.state, "active");
  const deep = rulesOf(row({ pnl_pct: -26 }), pos({ ...thin, hold_thin_limit: { streak: { count: 1 } } }), on).hold_limit;
  assert.equal(deep.state, "counting");

  const high = row({ pnl_pct: 47, effective_pnl_pct: 47 });
  assert.equal(rulesOf(high, pos({ hold_mode: true, hold_take_profit: { streak: { count: 1 } } })).hold_take_profit.state, "counting");
  assert.equal(rulesOf(high, pos({ hold_mode: true }), { holdTakeProfitMode: "shadow" }).hold_take_profit.state, "shadow");
  assert.equal(rulesOf(high, pos({ hold_mode: true }), { holdTakeProfitMode: "off" }).hold_take_profit.state, "off");

  const { newFlowGuard, FLOW_GUARD_DEFAULT_PARAMS } = await import("../flow-guard.js");
  const guard = newFlowGuard(FLOW_GUARD_DEFAULT_PARAMS, {}, NOW);
  const armed = pos({ hold_mode: true, hands_off_until: ago(-90), flow_guard: guard });
  assert.equal(rulesOf(row(), armed).flow_guard.state, "active");
  assert.equal(rulesOf(row(), armed, { flowGuardMode: "off" }).flow_guard.state, "off");
  const counting = { ...structuredClone(guard), streaks: { sell_pressure: { count: 2 } } };
  assert.equal(rulesOf(row(), pos({ flow_guard: counting })).flow_guard.state, "counting");
});

test("missing inputs give null, never 0; an untracked or closed position gives nothing", () => {
  const v = exitRulesView(freeze({ position: "P" }), freeze({}), freeze({}), NOW);
  assert.deepEqual(v.rules.map((r) => r.id), EXIT_RULE_IDS);
  for (const r of v.rules) assert.equal(r.now, null, r.id);
  const e = Object.fromEntries(v.rules.map((r) => [r.id, r.extra]));
  assert.equal(e.trailing.peak_pct, null);
  assert.equal(e.harvest.frozen_ticks, null);
  assert.equal(e.low_yield.age_min, null);
  assert.equal(v.rules.find((r) => r.id === "stop_loss").trigger, null);
  assert.equal(exitRulesView(row(), null, MGMT, NOW), null);
  assert.equal(exitRulesView(row(), pos({ closed: true }), MGMT, NOW), null);
});

test("report: on the row for a tracked position, not on the scan row; a throw leaves the field out", () => {
  const position = "EXITVIEW1";
  state.trackPosition({ position, pool: "POOL", pool_name: "AAA-SOL", strategy: "spot", amount_sol: 1, bin_range: { min: -69, max: 0 }, active_bin: -30 });
  const before = JSON.stringify(state.peekTrackedPosition(position));
  const scan = row({ position });
  const docRow = () => { publishDashboardReport({ positions: [scan] }); return JSON.parse(fs.readFileSync(dataPath("dashboard-report.json"), "utf8")).positions[0]; };
  assert.deepEqual(docRow().exit_rules.rules.map((r) => r.id), EXIT_RULE_IDS);
  assert.equal("exit_rules" in scan, false);
  assert.equal(JSON.stringify(state.peekTrackedPosition(position)), before);
  const own = Object.getOwnPropertyDescriptor(config.management, "stopLossPct");
  Object.defineProperty(config.management, "stopLossPct", { configurable: true, get() { throw new Error("boom"); } });
  try { assert.deepEqual(reportExitRulesField(scan), {}); } finally { Object.defineProperty(config.management, "stopLossPct", own); }
  assert.deepEqual(reportExitRulesField(row({ position: "UNTRACKED" })), {});
  // A reading only the poller distrusts (exitRulesAlwaysOn=enforce) is not published as trusted.
  const stopOf = (f) => f.exit_rules.rules.find((r) => r.id === "stop_loss");
  assert.equal(stopOf(reportExitRulesField(scan, () => true)).why, "valuation_unverified");
  assert.notEqual(stopOf(reportExitRulesField(scan, () => false)).why, "valuation_unverified");
  state.getTrackedPosition(position).closed = true;
});

// ── Agreement with the real evaluator ──────────────────────────────────────
const ACTION = {
  young_stop: "YOUNG_STOP", first_entry_probation: "FIRST_ENTRY_PROBATION", stop_loss: "STOP_LOSS", grace_backstop: "GRACE_BACKSTOP_STOP",
  trailing: "TRAILING_TP", take_profit: "TAKE_PROFIT", harvest: "ROUND_TRIP_HARVEST", pumped_above: "PUMPED_ABOVE", unfilled_above: "UNFILLED_ABOVE",
  oor_below: "OUT_OF_RANGE", oor_above: "OUT_OF_RANGE_ABOVE", low_yield: "LOW_YIELD", max_hold: "MAX_HOLD",
};
function rng(seed) { let a = seed; return () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

/** Would this rule close now, going by the view alone? */
function viewCloses(r) {
  if (r.state !== "active" && r.state !== "counting") return false;
  if (r.now == null || r.trigger == null) return false;
  if (r.id === "low_yield") return r.now < r.trigger;
  if (r.id === "trailing" && !r.extra.armed) return false;
  if (!(r.dir === "up" ? r.now >= r.trigger : r.now <= r.trigger)) return false;
  // the evaluator adds this reading to the ring before it tests it
  if (r.id === "harvest") return r.extra.pnl >= r.extra.min_pnl_pct && r.extra.frozen_ticks + 1 >= r.extra.frozen_needed;
  return true;
}

test("agreement: on random positions the evaluator returns exactly the first rule the view says closes", () => {
  const seen = {}, states = new Set();
  const N = 3000;
  for (let i = 0; i < N; i++) {
    const rnd = rng(1000 + i);
    const chance = (p) => rnd() < p, pick = (a) => a[Math.floor(rnd() * a.length)], int = (a, b) => a + Math.floor(rnd() * (b - a + 1));
    const mgmt = {
      ...MGMT, twapGuardEnabled: false, oorAboveStableTicks: 1,
      youngStopEnabled: chance(0.8), stopLossPct: pick([-22.5, -15, -5, null]), profitGraceStopLossMode: pick(["paused", "paused", "active"]),
      firstEntryProbationMode: pick(["off", "shadow", "enforce", "enforce"]), graceBackstopStopMode: pick(["off", "shadow", "enforce"]),
      trailingTakeProfit: chance(0.85), trailingMinPnlPct: pick([null, null, 3]), takeProfitPct: pick([45, 8, null]),
      roundTripHarvestEnabled: chance(0.7), outOfRangeBinsToClose: pick([50, 10, null]), outOfRangeBinsToCloseUnfilled: pick([25, 5, 0, null]),
      outOfRangeWaitMinutesBelow: pick([60, 5, 0, null]), outOfRangeWaitMinutesAbove: pick([720, 30, null]), minFeePerTvl24h: pick([1, null]),
      lowYieldPersistMinutes: 0, lowYieldVerifyMinutes: 0, lowYieldClaimQuietMinutes: pick([0, 30]),
      maxHoldMode: pick(["off", "shadow", "enforce"]), maxHoldAppliesToAdopted: chance(0.5),
    };
    const id = "AGREE", now = Date.now(); // one row, tracked afresh each time
    state.clearRecentActiveBins(id);
    const adopted = chance(0.35);
    state.trackPosition({ position: id, pool: `POOL_${i}`, pool_name: "AAA-SOL", strategy: "spot", amount_sol: 1, bin_range: { min: 0, max: 68 }, active_bin: 68, token_age_hours: pick([2, 40, null]), adopted, deployed_at: ago(int(1, 700), now) });
    const t = state.getTrackedPosition(id);
    if (adopted) t.adopted_at = ago(pick([3, 20, 59, 90]) + 0.5, now);
    if (chance(0.1)) t.profit_grace_released_at = ago(1, now);
    if (chance(0.1)) t.tvl_lane = "degen";
    if (chance(0.15)) { t.straddled_at = ago(20.5, now); t.profit_grace_until = ago(-39.5, now); }
    if (chance(0.15)) t.profit_grace_active = true;
    if (chance(0.07)) t.hold_resume_rebase = true;
    if (chance(0.05)) t.capital_rebase_pending = { from_sol: 1, to_sol: 1, delta_sol: 0, peak_rescaled: pick([1, 6]) };
    if (chance(0.06)) t.hold_mode = true;
    if (chance(0.04)) t.lazy = true;
    if (chance(0.04)) t.close_in_progress = { landed: 1 };
    if (chance(0.05)) t.management_profile = "range_harvest";
    if (chance(0.05)) t.pending_flow = { at: ago(2, now), net_sol_expected: 1 };
    if (chance(0.15)) t.last_claim_at = ago(pick([5.5, 45]), now);
    t.first_entry = !adopted && chance(0.5);
    t.peak_pnl_pct = pick([null, 0.5, 2.5, 6, 12]);
    t.trailing_active = t.peak_pnl_pct >= 2.2 && chance(0.6);
    t.young_stop_violated_since = ago(1, now); // its 15 s confirmation has run
    const pnl = pick([-95, -30, -21, -12, -9, -6, -1, 0, 0.4, 1, 1.3, 2, 3.1, 5.2, 9, 50]);
    t.pnl_tick_history = Array.from({ length: int(0, 8) }, () => pnl + (chance(0.9) ? 0 : 1));
    const active = pick([-20, -1, 0, 34, 68, 69, 73, 74, 78, 79, 93, 94, 118, 119, 150]);
    const inRange = active >= 0 && active <= 68;
    t.out_of_range_since = inRange ? null : ago(pick([1, 5, 29, 31, 60, 800]) + 0.5, now);
    const p = {
      position: id, pnl_pct: pnl, effective_pnl_pct: chance(0.9) ? pnl : pnl + 4, pnl_pct_suspicious: chance(0.08), pnl_management_ready: !chance(0.05),
      pnl_basis: chance(0.97) ? "sol" : "usd", total_value_usd: 1, active_bin: active, lower_bin: 0, upper_bin: 68, in_range: inRange,
      minutes_out_of_range: state.minutesOutOfRange(id), age_minutes: pick([30, 200, 600]), fee_per_tvl_24h: pick([null, 0.2, 5]), fresh_snapshots: pick([1, 9]),
    };
    const view = exitRulesView(freeze(structuredClone(p)), freeze(structuredClone(t)), freeze({ ...mgmt }), now);
    for (const r of view.rules) { states.add(`${r.id}:${r.state}`); if (r.id === "harvest") r.extra.pnl = pnl; }
    const expected = view.rules.find((r) => ACTION[r.id] && viewCloses(r));
    if (active > 68) for (let k = 0; k < 3; k++) state.isOorAbovePriceStable(id, active, 1); // the price stands still
    const got = state.updatePnlAndCheckExits(id, p, mgmt, { nowMs: now });
    assert.equal(got?.action ?? null, expected ? ACTION[expected.id] : null, `case ${i}: ${JSON.stringify({ p, view: view.rules.filter((r) => ACTION[r.id]).map((r) => [r.id, r.state, r.why, r.now, r.trigger]) })} → ${got?.reason}`);
    if (got) {
      const r = view.rules.find((x) => ACTION[x.id] === got.action);
      assert.ok(r.state === "active" || r.state === "counting", `${got.action} fired while the view says ${r.state}`);
      seen[r.id] = (seen[r.id] || 0) + 1;
    }
  }
  // not vacuous: every rule fired, and each was also seen held back
  for (const id of Object.keys(ACTION)) assert.ok(seen[id] >= 5, `${id} fired ${seen[id] || 0} times`);
  for (const id of ["stop_loss", "trailing", "take_profit", "pumped_above"]) assert.ok(states.has(`${id}:paused`), id);
});
