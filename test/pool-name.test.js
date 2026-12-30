// deploy_position's pool_name is optional for the model (2026-12-30: a position was stored with no pair
// name): the code takes the pool's own name, and a nameless open row gets it once from a scan row.
import { loadTree, scenario, POOL } from "./runup-entry-driver.js"; // sets the env first
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const T = await loadTree(ROOT);
const { config, state, executor } = T;
const lines = [];
const stderr = console.error;
console.error = (...a) => { lines.push(a.join(" ")); stderr(...a); };
const D = await import("../runup-entry-deploy.js");
const X = await import("../tx-settle.js");
const { factsOfCandidate, fillDeployFacts } = await import("../deploy-facts.js");
let CUR = null;
executor._setRunupDepsForTests({ now: () => (CUR?.slot ?? 0) * 200, sleep: async (ms) => { CUR?.advance(ms / 200); }, flush: async () => {}, notify: () => {} });

async function go(o = {}, args = {}, opts = { defaultRange: true }, runup = "off") {
  for (const p of state.getTrackedPositions(true)) state.recordClose(p.position, "test");
  for (const p of state.getTrackedPositions(false)) p.closed_at = "2026-01-01T00:00:00Z";
  Object.assign(config.screening, { runupEntryMode: runup, runupEntryRangeMode: "fixed", runupEntryMinChangePct: 20, runupEntryBinsBelow: 54, runupEntryBinsAbove: 5 });
  D._clearUndoneForTests(); X._resetSlotsForTests(); lines.length = 0; CUR = scenario(o);
  const r = await T.run(CUR, args, opts);
  assert.equal(r.res.success, true, r.res.error || r.res.reason);
  return { ...r, named: lines.filter((l) => l.includes("[POOL_NAME]")) };
}
const names = (r) => [r.res.pool_name, r.row.pool_name];
const shown = { defaultRange: true, modelCall: { poolFacts: factsOfCandidate({ name: "Shown-SOL" }) } };

test("missing, wrong and right pool_name: the pool row's name is stored", async () => {
  for (const [given, logged] of [[undefined, 0], ["Wrong-SOL", 1], ["X-SOL", 0]]) {
    const r = await go({}, { pool_name: given });
    assert.deepEqual(names(r), ["X-SOL", "X-SOL"], String(given));
    assert.equal(r.named.length, logged, String(given));
  }
});

test("run-up entry: the same name", async () => {
  const r = await go({}, { pool_name: undefined }, { defaultRange: true }, "enforce");
  assert.equal(r.row.entry_shape, "runup_two_sided");
  assert.deepEqual(names(r), ["X-SOL", "X-SOL"]);
});

test("a pool row without a name: the candidate shown, then the caller's", async () => {
  assert.deepEqual(names(await go({ name: null }, { pool_name: "Wrong-SOL" }, shown)), ["Shown-SOL", "Shown-SOL"]);
  assert.deepEqual(names(await go({ name: null }, { pool_name: "Given-SOL" })), ["Given-SOL", "Given-SOL"]);
  assert.deepEqual(names(await go({}, { pool_name: undefined }, shown)), ["X-SOL", "X-SOL"], "the fresh row first");
  assert.equal("pool_name" in fillDeployFacts({}, shown.modelCall.poolFacts), false);
});

test("backfill: a nameless open row gets the scan row's pair, once", () => {
  const track = (p) => state.trackPosition({ position: p, pool: POOL, amount_sol: 1, bin_range: { min: 0, max: 10 }, active_bin: 5, bin_step: 100, strategy: "spot" });
  const row = () => state.getTrackedPosition("NAMELESS");
  track("NAMELESS");
  for (const pair of [null, "", "8xYz…-SOL", "?-SOL", "SOL-SOL"]) {
    state.recordPositionValuationState("NAMELESS", { quality: "valid", pair_name: pair });
    assert.equal(row().pool_name, undefined, String(pair));
  }
  const res = state.recordPositionValuationState("NAMELESS", { quality: "valid", pair_name: "Max-SOL" });
  assert.deepEqual([row().pool_name, res.pair_name], ["Max-SOL", "Max-SOL"]);
  state.recordPositionValuationState("NAMELESS", { quality: "valid", pair_name: "Other-SOL" });
  state.updatePnlAndCheckExits("NAMELESS", { pair: "Other-SOL", pnl_pct: 0, pnl_basis: "sol", active_bin: 5 }, config.management);
  assert.equal(row().pool_name, "Max-SOL", "never overwritten");
  // Meteora-fallback rows have no valuation state: the evaluator fills it.
  track("FALLBACK");
  state.updatePnlAndCheckExits("FALLBACK", { pair: "Max/SOL", pnl_pct: 0, pnl_basis: "sol", active_bin: 5 }, config.management);
  assert.equal(state.getTrackedPosition("FALLBACK").pool_name, "Max-SOL");
});
