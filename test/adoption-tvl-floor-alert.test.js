process.env.OPENAI_API_KEY = "mock-key";
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";
import { test } from "node:test";
import assert from "node:assert/strict";

// 2026-11-24: the adoption warning (Alert A) says plainly when the operator's pool is ALREADY
// under the TVL exit's minimum — three operator positions opened at $4,681 / $6,311 / $9,973
// entry TVL were each closed 7–18 min later and the warning said nothing about it. Every rule
// is described by its actual mode; the warning goes out whatever holdThinPoolLimitMode is.
const H = await import("../hold-thin-limit.js");
const I = await import("../index.js");
const { sanitizeTelegramHTML } = await import("../telegram.js");

// The liquidity gate (tvl-floor-liquidity.js, 2026-11-29) is off here unless a test names it: these
// texts describe the TVL exit and the distress gate; the liquidity wording is pinned in
// test/tvl-floor-liquidity.test.js.
const text = (tvl, mgmt = {}, owner = { adopted: true }) => I.thinPoolAdoptionAlertText({ pair: "SNOW-SOL", amountSol: 1, entryTvlUsd: tvl, mgmt: { tvlFloorExitLiquidityMode: "off", ...mgmt }, owner });

// Trimmed 2026-12-08 (plan 18, operator: "too much details on reports regarding thin pool"):
// only what the operator can act on, no config key names, null when nothing is left to say.

test("under the floor, TVL exit enforce: 🚨 with the close condition and the per-position override", () => {
  for (const hold of ["enforce", "shadow", "off"]) {
    const t = text(4681, { tvlFloorExitMode: "enforce", tvlFloorExitDistressMode: "off", holdThinPoolLimitMode: hold });
    assert.match(t, /^🚨 <b>Adopted pool is under the TVL-exit minimum<\/b>\n🧑 SNOW-SOL \(◎1\.000\): pool TVL at entry \$4,681, minimum \$10,000\.\n/);
    assert.match(t, /The TVL exit closes it even on HOLD after about 3 readings over 5\+ min under \$10,000\. Per-position override: hands-off \(on HOLD\)\./);
    assert.equal(/thin-pool limit/.test(t), hold === "enforce", `thin-limit line only in enforce (${hold})`);
    assert.doesNotMatch(t, /Mode|Switch/);
    assert.equal(sanitizeTelegramHTML(t), t, "HTML-safe");
  }
  // configured readings / minutes / floor flow into the text
  assert.match(text(14_000, { tvlFloorExitUsd: 15000, tvlFloorExitMinReadings: 4, tvlFloorExitMinMinutes: 9, tvlFloorExitDistressMode: "off" }), /minimum \$15,000\.\nThe TVL exit closes it even on HOLD after about 4 readings over 9\+ min/);
  // prod 2026-12-06: $5,000 minimum
  assert.match(text(4681, { tvlFloorExitUsd: 5000 }), /pool TVL at entry \$4,681, minimum \$5,000\./);
});

test("under the floor, distress gate enforce (default): the short gate clause", () => {
  const t = text(4681, {});
  assert.match(t, /under \$10,000 with a loss at or under -10% or heavy selling with the price falling\. Per-position override/);
  assert.match(text(4681, { tvlFloorExitLiquidityMode: "enforce" }), /with a loss at or under -10% or heavy selling with the price falling, and at least 50% of its liquidity withdrawn\./);
  assert.match(text(4681, { tvlFloorExitLossPct: -12 }), /with a loss at or under -12%/);
  assert.equal(sanitizeTelegramHTML(t), t);
});

test("under the floor, TVL exit shadow: one line; off: nothing about the TVL exit", () => {
  const s = text(6311, { tvlFloorExitMode: "shadow", holdThinPoolLimitMode: "off" });
  assert.equal(s, "⚠️ <b>Thin pool — adopted position</b>\n🧑 SNOW-SOL (◎1.000): pool TVL at entry $6,311, under the $10,000 TVL-exit minimum (the TVL exit is log-only — it will not close it).");
  assert.equal(text(6311, { tvlFloorExitMode: "off", holdThinPoolLimitMode: "off" }), null, "nothing to act on");
  const o = text(6311, { tvlFloorExitMode: "off", holdThinPoolLimitMode: "enforce" });
  assert.doesNotMatch(o, /TVL exit|TVL-exit/);
  assert.match(o, /On HOLD the thin-pool limit closes it at -25%/);
});

test("above the floor: only the thin-pool limit in enforce is worth a message", () => {
  assert.equal(text(42_000, { holdThinPoolLimitMode: "off" }), null, "prod since 2026-12-02");
  assert.equal(text(42_000, { holdThinPoolLimitMode: "shadow" }), null);
  assert.equal(text(42_000, { tvlFloorExitMode: "shadow", holdThinPoolLimitMode: "off" }), null);
  assert.equal(text(42_000, { holdThinPoolLimitMode: "enforce" }),
    "⚠️ <b>Thin pool — adopted position</b>\n🧑 SNOW-SOL (◎1.000): pool TVL at entry $42,000.\nOn HOLD the thin-pool limit closes it at -25% — exempt it on the dashboard card to keep holding.");
});

test("who gets it: once per operator position, under the floor regardless of the hold-limit mode", () => {
  const op = (tvl, extra = {}) => ({ adopted: true, entry_tvl: tvl, strategy_source: "manual_adoption", ...extra });
  for (const hold of ["enforce", "shadow", "off"]) {
    assert.equal(H.shouldWarnThinPoolAdoption(op(4681), { holdThinPoolLimitMode: hold }), true, hold);
    assert.equal(H.shouldWarnThinPoolAdoption(op(42_000), { holdThinPoolLimitMode: hold }), true, `thin, ${hold}`);
  }
  // a hold-limit bar configured below the TVL-exit floor: still warned while the TVL exit is on
  assert.equal(H.shouldWarnThinPoolAdoption(op(8000), { holdThinPoolTvlUsd: 5000 }), true);
  assert.equal(H.shouldWarnThinPoolAdoption(op(8000), { holdThinPoolTvlUsd: 5000, tvlFloorExitMode: "off" }), false);
  assert.deepEqual(H.thinPoolAdoptionWarning(op(8000), { holdThinPoolTvlUsd: 5000 }), { thin: false, under_tvl_exit_floor: true, tvl_exit_mode: "enforce", entry_tvl_usd: 8000 });
  // unchanged: bot deploys, recovered bot deploys, already warned, switched off, unknown TVL
  assert.equal(H.shouldWarnThinPoolAdoption({ adopted: false, entry_tvl: 4681 }, {}), false);
  assert.equal(H.shouldWarnThinPoolAdoption(op(4681, { strategy_source: "bot_recovery" }), {}), false);
  assert.equal(H.shouldWarnThinPoolAdoption(op(4681, { thin_pool_adopt_warned_at: "x" }), {}), false);
  assert.equal(H.shouldWarnThinPoolAdoption(op(4681), { adoptThinPoolWarnEnabled: false }), false);
  assert.equal(H.shouldWarnThinPoolAdoption(op(null), {}), false);
  assert.equal(H.shouldWarnThinPoolAdoption(op(336_184), {}), false);
});
