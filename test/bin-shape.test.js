// Shape / rebalance fixes of 2026-12-18: the shared shape normaliser (bin-shape.js), defaultShape,
// the one-sided shape guesser + its write-once label, the top-performer hint, the rebalance's
// recorded sides, the straddle width text and stage A's X-leg headroom / base split.
process.env.OPENAI_API_KEY = "mock-key";
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import BN from "bn.js";

const { canonicalShape, parseShape, resolveDeployShape, strategyTypeOf, CANONICAL_SHAPES } = await import("../bin-shape.js");
const { stageAXWithdrawBps, straddleBaseSplit, straddleWidthText, evaluateHarvestStraddle, straddleTopUpRaw } = await import("../harvest-straddle.js");
const state = await import("../state.js");
const { rebalanceDeployedSides } = await import("../tools/dlmm.js");
const M = await import("@meteora-ag/dlmm");

const read = (rel) => fs.readFileSync(new URL(rel, import.meta.url), "utf8");

test("normaliser: aliases (any case) → canonical; unknown words refused", () => {
  assert.deepEqual(CANONICAL_SHAPES, ["spot", "curve", "bid_ask"]);
  for (const [raw, want] of [["spot", "spot"], ["SPOT", "spot"], [" Curve ", "curve"], ["bid_ask", "bid_ask"], ["BidAsk", "bid_ask"], ["bidask", "bid_ask"], ["bid-ask", "bid_ask"], ["spot_balanced", "spot"]]) {
    assert.equal(canonicalShape(raw), want, raw);
  }
  for (const bad of ["curv", "dynamic", "mixed", "manual", "x", "", null, undefined]) assert.equal(canonicalShape(bad), null, String(bad));
  assert.deepEqual(parseShape(undefined, { fallback: "curve" }), { ok: true, shape: "curve" });
  assert.deepEqual(parseShape("", { fallback: "spot" }), { ok: true, shape: "spot" });
  assert.deepEqual(parseShape("BIDASK"), { ok: true, shape: "bid_ask" });
  const bad = parseShape("banana", { what: "target_strategy" });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /Unknown target_strategy 'banana'\. Use spot, curve or bid_ask/);
  const ST = { Spot: 0, Curve: 1, BidAsk: 2 };
  assert.equal(strategyTypeOf("bidask", ST), 2);
  assert.equal(strategyTypeOf("curve", ST), 1);
  assert.equal(strategyTypeOf("spot", ST), 0);
  assert.equal(strategyTypeOf("nope", ST), null);
  // The SDK numbering the normaliser maps to (1.9.14).
  assert.equal(M.StrategyType.Spot, 0); assert.equal(M.StrategyType.Curve, 1); assert.equal(M.StrategyType.BidAsk, 2);
});

test("defaultShape: spot / unset keeps the legacy path; a non-spot value applies only without an explicit strategy or shape", () => {
  // Legacy (no shape from the resolver) for the default and for an unset key.
  assert.deepEqual(resolveDeployShape({}), { ok: true, shape: null, source: null });
  assert.deepEqual(resolveDeployShape({ defaultShape: "spot" }), { ok: true, shape: null, source: null });
  assert.deepEqual(resolveDeployShape({ defaultShape: "nonsense" }), { ok: true, shape: null, source: null });
  // Configured non-default shape: honoured when nothing else was asked.
  assert.deepEqual(resolveDeployShape({ defaultShape: "curve" }), { ok: true, shape: "curve", source: "defaultShape" });
  assert.deepEqual(resolveDeployShape({ defaultShape: "BidAsk" }), { ok: true, shape: "bid_ask", source: "defaultShape" });
  // An explicit strategy is the caller's choice; an explicit shape always wins.
  assert.deepEqual(resolveDeployShape({ defaultShape: "curve", strategy: "bid_ask" }), { ok: true, shape: null, source: null });
  assert.deepEqual(resolveDeployShape({ defaultShape: "curve", shape: "bidask" }), { ok: true, shape: "bid_ask", source: "shape" });
  assert.equal(resolveDeployShape({ shape: "wave" }).ok, false);
  // Wiring: deployPosition reads defaultShape through the resolver, records the canonical shape.
  const dlmm = read("../tools/dlmm.js");
  assert.match(dlmm, /const shapePick = resolveDeployShape\(\{ shape, strategy, defaultShape: config\.strategy\.defaultShape \}\);/);
  assert.match(dlmm, /activeStrategy = shapePick\.shape;/);
  assert.match(dlmm, /const legacyShape = canonicalShape\(activeStrategy\);/);
  const cfg = read("../config.js");
  assert.match(cfg, /defaultShape: shapeSetting\("defaultShape", u\.defaultShape\),/);
  assert.match(cfg, /harvestStraddleShape: +shapeSetting\("harvestStraddleShape", u\.harvestStraddleShape\)/);
});

test("operator and config paths: /rebalance, rebalance, straddle and update_config refuse an unknown shape", () => {
  const dlmm = read("../tools/dlmm.js");
  const reb = dlmm.slice(dlmm.indexOf("export async function rebalancePosition"), dlmm.indexOf("\nclass StraddleAbort"));
  assert.match(reb, /parseShape\(target_strategy, \{ fallback: "curve", what: "target_strategy" \}\)/);
  assert.doesNotMatch(reb, /let strategyType = StrategyType\.Curve;/, "no silent fallback to curve");
  const str = dlmm.slice(dlmm.indexOf("export async function straddlePositionInPlace"), dlmm.indexOf("// ─── Helpers ───"));
  assert.match(str, /parseShape\(target_strategy, \{ fallback: "spot", what: "target_strategy" \}\)/);
  const idx = read("../index.js");
  assert.match(idx, /const shapeArg = parseShape\(rebalanceMatch\[2\], \{ fallback: "curve", what: "shape" \}\);\s*if \(!shapeArg\.ok\)/);
  const exe = read("../tools/executor.js");
  assert.match(exe, /if \(match\[0\] === "defaultShape" \|\| match\[0\] === "harvestStraddleShape"\) \{\s*const shape = canonicalShape\(val\);\s*if \(!shape\) \{ unknown\.push\(key\); continue; \}/);
  // harvestStraddleShape may now be bid_ask (the SDK balanced builder supports BidAsk).
  const cfg = { harvestStraddleMode: "enforce", rebalanceMaxCount: 2, harvestStraddleMinProceedsSol: 0.3 };
  const tracked = { amount_sol: 1, rebalance_count: 0, straddle_count: 0 };
  const trend = { confirmed: true, reason: "3/3 green" };
  for (const [raw, want] of [["bidask", "bid_ask"], ["Curve", "curve"], ["spot", "spot"], ["junk", "spot"], [undefined, "spot"]]) {
    assert.equal(evaluateHarvestStraddle({ tracked, cfg: { ...cfg, harvestStraddleShape: raw }, trend }).params.shape, want, String(raw));
  }
  assert.equal(typeof M.getLiquidityStrategyParameterBuilder(2), "object");
});

test("item 3: the top-performer hint does not add a shape when a strategy was passed", () => {
  const exe = read("../tools/executor.js");
  assert.match(exe, /if \(args\.shape == null && \(args\.strategy == null \|\| String\(args\.strategy\)\.trim\(\) === ""\)\) args\.shape = topHint\.shape \?\? "spot";/);
});

test("item 6: a rebalance records the sides it deployed, not the requested 35 / 34", () => {
  // all SOL → [active − 69, active]
  assert.deepEqual(rebalanceDeployedSides({ minBinId: -469, maxBinId: -400, activeBinId: -400 }), { bins_below: 69, bins_above: 0 });
  // all base → [active, active + 69]
  assert.deepEqual(rebalanceDeployedSides({ minBinId: -400, maxBinId: -331, activeBinId: -400 }), { bins_below: 0, bins_above: 69 });
  // two-sided
  assert.deepEqual(rebalanceDeployedSides({ minBinId: -435, maxBinId: -366, activeBinId: -400 }), { bins_below: 35, bins_above: 34 });
  const dlmm = read("../tools/dlmm.js");
  assert.match(dlmm, /new_bin_range: \{ min: minBinId, max: maxBinId, active: activeBin\.binId, \.\.\.deployedSides \},/);
  assert.doesNotMatch(dlmm, /bins_below: bBelow, bins_above: bAbove \}/);
  const defs = read("../tools/definitions.js");
  assert.doesNotMatch(defs, /centered on the active price\./);
  assert.match(defs, /the whole width on ONE side when only one does/);
});

test("item 7: the straddle log states the width the in-place straddle really has", () => {
  assert.equal(straddleWidthText({ inPlace: true, bins: 34 }, { lower_bin: -469, upper_bin: -400 }), "of the account's own 70 bins, re-centred in place");
  assert.equal(straddleWidthText({ bins: 34 }, null, { bin_range: { min: 10, max: 54 } }), "of the account's own 45 bins, re-centred in place");
  assert.equal(straddleWidthText({ inPlace: true, bins: 34 }), "of the account's own width, re-centred in place");
  assert.equal(straddleWidthText({ inPlace: false, bins: 20 }), "±20 bins (new account)");
  assert.doesNotMatch(read("../harvest-straddle.js"), /range ±\$\{d\.params\.bins\} bins/);
});

// ─── item 2: one-sided shapes, from the SDK's own distributions ───────────────────────────────
function sdkBins(st, minD, maxD, ax, ay) {
  const b = M.getLiquidityStrategyParameterBuilder(st);
  const p = M.buildLiquidityStrategyParameters(new BN(ax), new BN(ay), new BN(minD), new BN(maxD), new BN(100), false, new BN(0), b);
  const raw = M.toAmountIntoBins(new BN(0), new BN(minD), new BN(maxD), p.deltaX, p.deltaY, p.x0, p.y0, new BN(100), false)
    .map((r) => {
      const bin = Number(r.binId.toString());
      const x = Number(r.amountX.toString()) / 1e9;
      const y = Number(r.amountY.toString()) / 1e9;
      // the shape tools/pnl.js normalizedPositionBins builds: value at the bin's own price
      return { b: bin, v: x * Math.pow(1.01, bin) + y, s: x > 0 && y > 0 ? "xy" : x > 0 ? "x" : "y" };
    });
  const max = Math.max(...raw.map((r) => r.v));
  return raw.map((r) => ({ ...r, v: Math.round((r.v / max) * 1000) / 1000 }));
}

test("item 2: one-sided curve / bid-ask are recognised; spot and two-sided results unchanged", () => {
  const ST = { spot: 0, curve: 1, bid_ask: 2 };
  for (const [name, st] of Object.entries(ST)) {
    assert.equal(state.inferPositionStrategyFromBins(sdkBins(st, -69, 0, 0, 1e9)), name, `${name}: one-sided SOL ladder below the price`);
    assert.equal(state.inferPositionStrategyFromBins(sdkBins(st, 0, 69, 1e9, 0)), name, `${name}: one-sided token ladder above the price`);
    assert.equal(state.inferPositionStrategyFromBins(sdkBins(st, -35, 34, 1e9, 1e9)), name, `${name}: two-sided`);
    // order of the input does not matter when bin ids are given
    assert.equal(state.inferPositionStrategyFromBins(sdkBins(st, -69, 0, 0, 1e9).reverse()), name);
  }
  // A partly converted ladder (bins hold both assets) is not guessed one-sided.
  const curve = sdkBins(1, -69, 0, 0, 1e9).map((r, i) => (i > 50 ? { ...r, s: "x" } : r));
  assert.equal(state.inferPositionStrategyFromBins(curve), null);
  // Without side labels the one-sided rule never applies (the old inputs stay as they were).
  const bins = (values) => values.map((v, b) => ({ b, v }));
  assert.equal(state.inferPositionStrategyFromBins(bins(Array(15).fill(0.8))), "spot");
  assert.equal(state.inferPositionStrategyFromBins(bins([0.1, 0.2, 0.3, 0.5, 0.7, 0.9, 1, 0.9, 0.7, 0.5, 0.3, 0.2, 0.1])), "curve");
  assert.equal(state.inferPositionStrategyFromBins(bins([1, 0.9, 0.8, 0.5, 0.3, 0.2, 0.1, 0.2, 0.3, 0.5, 0.8, 0.9, 1])), "bid_ask");
  assert.equal(state.inferPositionStrategyFromBins(bins([0, 0, 0, 0, 1, 1, 1, 1, 0, 0, 0, 0])), null);
  assert.equal(state.inferPositionStrategyFromBins(sdkBins(1, -69, 0, 0, 1e9).map(({ b, v }) => ({ b, v }))), null);
  // A noisy, non-monotone one-sided ladder is not labelled.
  const zig = Array.from({ length: 30 }, (_, i) => ({ b: -i, v: i % 2 ? 1 : 0.3 + (i / 30) * 0.4, s: "y" }));
  assert.equal(state.inferPositionStrategyFromBins(zig), null);
});

test("item 2: an adopted row's inferred label is write-once for its range; a re-range re-infers", async () => {
  await state.ensureStateInitialized();
  const P = `SHAPE_${Date.now()}`;
  state.trackPosition({ position: P, pool: "POOL_S", pool_name: "SHP-SOL", strategy: "manual", amount_sol: 1, initial_value_usd: 1, bin_range: { min: -69, max: 0 }, active_bin: 0, adopted: true });
  try {
    const spotLadder = sdkBins(0, -69, 0, 0, 1e9);
    assert.equal(state.reconcileAdoptedPositionStrategy(P, spotLadder), "spot");
    let pos = state.getTrackedPosition(P);
    assert.equal(pos.strategy, "spot");
    assert.equal(pos.strategy_source, "onchain_shape");
    assert.equal(pos.strategy_inferred_range, "-69:0");
    // Same range, the reading now looks like a curve (fees, conversion): the label stays.
    assert.equal(state.reconcileAdoptedPositionStrategy(P, sdkBins(1, -69, 0, 0, 1e9)), "spot");
    assert.equal(state.getTrackedPosition(P).strategy, "spot");
    // An ambiguous reading on the same range keeps the label too.
    assert.equal(state.reconcileAdoptedPositionStrategy(P, sdkBins(1, -69, 0, 0, 1e9).map((r, i) => (i > 50 ? { ...r, s: "x" } : r))), "spot");
    // A re-range (new lower / upper bin) re-infers.
    assert.equal(state.reconcileAdoptedPositionStrategy(P, sdkBins(2, -35, 34, 1e9, 1e9)), "bid_ask");
    pos = state.getTrackedPosition(P);
    assert.equal(pos.strategy, "bid_ask");
    assert.equal(pos.strategy_inferred_range, "-35:34");
  } finally { try { state.closeTrackedPosition(P, "test"); } catch {} }
});

// ─── item 1: stage A headroom on the X leg ─────────────────────────────────────────────────────
test("item 1: stage A keeps headroom + the transfer fee of the base out of its re-deposit", () => {
  assert.equal(stageAXWithdrawBps(100), 100);
  assert.equal(stageAXWithdrawBps(100, 20), 120, "Token-2022 fee on top");
  assert.equal(stageAXWithdrawBps(0, 0), 0);
  assert.equal(stageAXWithdrawBps(500, 9999), 10000, "capped at 100 %");
  assert.equal(stageAXWithdrawBps(-5, NaN), 0);
  const dlmm = read("../tools/dlmm.js");
  const body = dlmm.slice(dlmm.indexOf("export async function straddlePositionInPlace"), dlmm.indexOf("// ─── Helpers ───"));
  assert.match(body, /simulateRebalancePositionWithBalancedStrategy\(posPk, pd, strategyType, new BN\(0\), new BN\(0\), new BN\(hs\.stageAXWithdrawBps\(headroomA, feeBpsX\)\), new BN\(Math\.round\(ratio \* 10000\)\)\)/);
  // One retry, only on a funding refusal of OUR provably failed transaction with the account unchanged.
  assert.match(body, /const gate = verdict\.outcome === "unchanged" && ourTx === "failed"\s*\? await stageAFundingRetryAllowed\(\{ attempt: attemptA, sendErr, conn: getConnection\(\), positionPubKey: posPk, rawBefore: rawBeforeA \}\)/);
  assert.match(body, /headroomA = Math\.min\(500, headroomA \* 2 \|\| 100\);[\s\S]*?respA = await simulateA\(\);\s*noteClaimableFees\(pd, solPerBaseA\);\s*beforeA = snapA\(pd\);/);
});

test("item 1: base returned by stage A is not bought base — it is re-deposited at C", () => {
  // preX 0, stage A handed back 12 base (1 % headroom), stage B bought 1,000.
  assert.deepEqual(straddleBaseSplit({ preX: 0, midX: 12, postX: 1012 }), { returnedA: 12, bought: 1000, depositable: 1012 });
  // A wallet that already held 5 of the mint: neither half counts them.
  assert.deepEqual(straddleBaseSplit({ preX: 5, midX: 17, postX: 1017 }), { returnedA: 12, bought: 1000, depositable: 1012 });
  // Read after A failed: the pre-2026-12-18 figure (A's return counted as bought).
  assert.deepEqual(straddleBaseSplit({ preX: 0, midX: null, postX: 1012 }), { returnedA: 0, bought: 1012, depositable: 1012 });
  // A lower read after A than before (a sale in between): nothing returned.
  assert.deepEqual(straddleBaseSplit({ preX: 5, midX: 2, postX: 1005 }), { returnedA: 0, bought: 1000, depositable: 1000 });
  // Entry cost uses the bought base only; stage C tops up both.
  const solPerBase = 0.001;
  const swapSol = 1.02;
  const split = straddleBaseSplit({ preX: 0, midX: 12, postX: 1012 });
  const premium = swapSol - split.bought * solPerBase;
  assert.ok(Math.abs(premium - 0.02) < 1e-12, "premium on 1,000 bought, not on 1,012");
  assert.equal(straddleTopUpRaw(split.depositable, 6, 100, 0), Math.floor(1012e6 * 0.99));
  const dlmm = read("../tools/dlmm.js");
  const body = dlmm.slice(dlmm.indexOf("export async function straddlePositionInPlace"), dlmm.indexOf("// ─── Helpers ───"));
  assert.match(body, /const split = hs\.straddleBaseSplit\(\{ preX, midX, postX: /);
  assert.match(body, /boughtX = split\.bought;\s*straddleX = split\.depositable;/);
  assert.match(body, /const topUpRaw = straddleTopUpRaw\(straddleX, decX, headroomBps, feeBpsX\);/);
  assert.match(body, /stageCLeftover\(\{ tx: landedTxFor\.get\(respC\), resp: respC, wallet: wallet\.publicKey\.toString\(\), mintX: baseMint, decX, boughtX: straddleX \}\)/);
  assert.match(body, /buy_premium_sol: straddleEntryCost\(\{ swapSol, boughtTokens: boughtX, solPerBase \}\)/);
  assert.match(body, /if \(stage === "C" && straddleX > 0 && baseMint\)[\s\S]*?amount: straddleX \}\)/);
});
