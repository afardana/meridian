// The 6 h cooldown after three closes with a negative average was removed (operator, 2026-12-30); one that is still
// stored no longer blocks anywhere, and every other cooldown acts as before.
import test from "node:test";
import assert from "node:assert/strict";
import { config } from "../config.js";
import {
  recordPoolDeploy, getPoolMemory, isPoolOnCooldown, isBaseMintOnCooldown, getActiveCooldowns, recallForPool, setPoolMemoryForTesting,
} from "../pool-memory.js";
import { applyRankSafetyGates, recheckSharedCandidates } from "../tools/screening.js";

const SOL = "So11111111111111111111111111111111111111112";
const H = 3600_000;
const inH = (h) => new Date(Date.now() + h * H).toISOString();
const hoursLeft = (pool) => { const { cooldown_until: u } = getPoolMemory({ pool_address: pool }); return u ? (Date.parse(u) - Date.now()) / H : null; };
const close = (pool, reason, gas = -0.05) => recordPoolDeploy(pool, {
  pool_name: `${pool}-SOL`, base_mint: `${pool}_MINT`, closed_at: new Date().toISOString(), pnl_pct: -5, close_reason: reason, gas_adjusted_pnl_sol: gas,
});
const store = (pool, over) => setPoolMemoryForTesting((db) => {
  db[pool] = { name: `${pool}-SOL`, base_mint: `${pool}_MINT`, deploys: [], total_deploys: 0, notes: [], ...over };
});
const cand = (pool) => ({ pool, name: `${pool}-SOL`, base: { mint: `${pool}_MINT`, symbol: pool }, quote: { mint: SOL, symbol: "SOL" }, volatility: 2, tvl: 150000 });
const admitted = (pool) => applyRankSafetyGates([cand(pool)], { occupiedPools: new Set(), occupiedMints: new Set(), filteredOut: [] }).length === 1;
const GAS = { cooldown_until: inH(5.5), cooldown_reason: "gas-negative avg PnL (-0.012345 SOL)" };

test("losing closes in a row set no cooldown; the figure is still recorded", () => {
  for (let i = 0; i < 4; i++) close("GCR_LOSS", "Stop loss: PnL -15.20% <= -15%");
  assert.equal(isPoolOnCooldown("GCR_LOSS"), false);
  const mem = getPoolMemory({ pool_address: "GCR_LOSS" });
  assert.equal(mem.cooldown_until, null);
  assert.equal(mem.history.at(-1).gas_adjusted_pnl_sol, -0.05);
});

test("a stored one blocks nothing and is shown nowhere", async () => {
  store("GCR_OLD", GAS);
  assert.equal(isPoolOnCooldown("GCR_OLD"), false);
  assert.equal(admitted("GCR_OLD"), true);
  assert.equal((await recheckSharedCandidates([cand("GCR_OLD")])).ok, true);
  const mem = getPoolMemory({ pool_address: "GCR_OLD" });
  assert.deepEqual([mem.cooldown_until, mem.cooldown_reason], [null, null]);
  assert.equal(getActiveCooldowns().some((c) => c.address === "GCR_OLD"), false);
  assert.doesNotMatch(String(recallForPool("GCR_OLD") ?? ""), /COOLDOWN|gas-negative/);
});

test("a stored one does not hide a shorter cooldown that starts now", () => {
  store("GCR_LY", GAS);
  close("GCR_LY", "Low yield: fee/TVL 0.31% < min 1% (age: 131m)");
  assert.equal(isPoolOnCooldown("GCR_LY"), true);
  assert.equal(getPoolMemory({ pool_address: "GCR_LY" }).cooldown_reason, "low yield");
  assert.ok(Math.abs(hoursLeft("GCR_LY") - (config.management.lowYieldCooldownHours ?? 4)) < 0.01);
});

test("other cooldowns are untouched: repeated closes under the range, another or no stored reason, the token's", () => {
  for (let i = 0; i < (config.management.oorCooldownTriggerCount ?? 3); i++) close("GCR_OOR", "OOR (below): 61m below range");
  assert.equal(isPoolOnCooldown("GCR_OOR"), true);
  assert.equal(isBaseMintOnCooldown("GCR_OOR_MINT"), true);
  assert.match(getPoolMemory({ pool_address: "GCR_OOR" }).cooldown_reason, /^repeated OOR closes/);
  for (const [pool, reason] of [["GCR_X", "something"], ["GCR_N", null]]) {
    store(pool, { cooldown_until: inH(1), cooldown_reason: reason });
    assert.equal(isPoolOnCooldown(pool), true, pool);
    assert.equal(admitted(pool), false, pool);
    assert.ok(getActiveCooldowns().some((c) => c.address === pool), pool);
  }
  store("GCR_BOTH", { ...GAS, base_mint_cooldown_until: inH(2), base_mint_cooldown_reason: "repeated OOR closes (3x)" });
  assert.equal(isPoolOnCooldown("GCR_BOTH"), false);
  assert.equal(admitted("GCR_BOTH"), false, "the token's own cooldown");
});
