process.env.OPENAI_API_KEY = "mock-key";
process.env.OPENROUTER_API_KEY = "mock-key";
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";

// Kept from test/rug-binstep-scale.test.js when the rug / crash rules were removed (2026-12-06):
// resolveBinStep (bin-step-scale.js) and the write-once tracked bin_step backfill (state.js), which
// the held-reading guard, the thin-limit crossing check, the bounce / reading-guard shadows, the
// TVL-exit distress price leg, net-cost and the simulate tools still rely on.
import { test } from "node:test";
import assert from "node:assert/strict";

const { resolveBinStep } = await import("../bin-step-scale.js");

test("resolveBinStep: first finite number > 0; a clean numeric string reads as its number", () => {
  assert.equal(resolveBinStep(undefined, 20), 20);
  assert.equal(resolveBinStep(80, 20), 80);
  assert.equal(resolveBinStep(null, "20"), 20);
  assert.equal(resolveBinStep("12.5"), 12.5);
  for (const v of [" 20", "20x", "-5", "0", "", "1e2", "0x14"]) assert.equal(resolveBinStep(v), null, JSON.stringify(v));
  assert.equal(resolveBinStep(null, 0, NaN, -3), null);
});

test("tracked bin_step is filled once from a scan row that carries it (adopted from a fallback row)", async () => {
  const S = await import("../state.js");
  await S.ensureStateInitialized();
  const pos = { bin_step: null };
  assert.equal(S.backfillTrackedBinStep(pos, undefined), false);
  assert.equal(S.backfillTrackedBinStep(pos, "20x"), false);
  assert.equal(S.backfillTrackedBinStep(pos, "20"), true);
  assert.equal(pos.bin_step, 20);
  assert.equal(S.backfillTrackedBinStep(pos, 80), false, "write-once");
  assert.equal(pos.bin_step, 20);
  // through the evaluator (the place row facts reach the tracked position each tick)
  const P = "BINSTEP_BACKFILL_TEST";
  S.trackPosition({ position: P, pool: "POOL_BF", pool_name: "BF-SOL", strategy: "manual", amount_sol: 1, bin_range: { min: -100, max: -31 }, active_bin: -60, adopted: true });
  assert.equal(S.getTrackedPosition(P).bin_step ?? null, null);
  const row = { position: P, pnl_pct: 0.1, in_range: true, active_bin: -60, lower_bin: -100, upper_bin: -31, pnl_basis: "sol" };
  S.updatePnlAndCheckExits(P, { ...row }, {});
  assert.equal(S.getTrackedPosition(P).bin_step ?? null, null, "a row without a bin step fills nothing");
  S.updatePnlAndCheckExits(P, { ...row, bin_step: 20 }, {});
  assert.equal(S.getTrackedPosition(P).bin_step, 20);
  S.updatePnlAndCheckExits(P, { ...row, bin_step: 100 }, {});
  assert.equal(S.getTrackedPosition(P).bin_step, 20, "never overwritten");
  S.recordClose(P, "test");
});
