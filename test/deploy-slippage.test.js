process.env.OPENAI_API_KEY = "mock-key";
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";

// Deploy price tolerance (2026-12-21, deploy-slippage.js). The SDK's `slippage` argument of
// initializePositionAndAddLiquidityByStrategy is a PERCENT of price; the bot passed 1000 ("10% in
// bps"), i.e. ~1,000 bins at bin step 100 — no tolerance at all.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import {
  deploySlippagePctFrom, slippageToleranceBins, isBinSlippageToleranceError, binSlippageRefusalText,
  toleranceLogLine, refreshedActiveBinId, depositWithToleranceRebuild,
  DEPLOY_SLIPPAGE_DEFAULT_PCT, BIN_SLIPPAGE_ERROR_CODE,
} from "../deploy-slippage.js";

const dlmmSrc = fs.readFileSync(new URL("../tools/dlmm.js", import.meta.url), "utf8");

test("percent → bins is the SDK's formula: 5 % = 7 / 5 / 4 bins at bin step 80 / 100 / 125", () => {
  assert.equal(slippageToleranceBins(5, 80), 7);
  assert.equal(slippageToleranceBins(5, 100), 5);
  assert.equal(slippageToleranceBins(5, 125), 4);
  assert.equal(slippageToleranceBins(0.5, 100), 1);
  assert.equal(slippageToleranceBins(50, 20), 250);
  // what the old value meant
  assert.equal(slippageToleranceBins(1000, 100), 1000);
  for (const [p, s] of [[0, 100], [-1, 100], [5, 0], [NaN, 100], [5, null], ["x", 100]]) assert.equal(slippageToleranceBins(p, s), null);
  for (const step of [1, 20, 50, 80, 100, 125, 200, 250]) {
    for (const pct of [0.5, 1, 2.5, 5, 10, 50]) {
      assert.equal(slippageToleranceBins(pct, step), Math.ceil(pct / (step / 100)), `${pct} @ ${step}`);
    }
  }
});

test("the installed SDK reads `slippage` as a percent, sends the cached lbPair's activeId and names the error 6004", () => {
  const sdk = fs.readFileSync(new URL("../node_modules/@meteora-ag/dlmm/dist/index.mjs", import.meta.url), "utf8");
  const fn = sdk.slice(sdk.indexOf("async initializePositionAndAddLiquidityByStrategy({"));
  const body = fn.slice(0, fn.indexOf("addLiquidityByStrategy2("));
  assert.match(body, /const maxActiveBinSlippage = slippage \? Math\.ceil\(slippage \/ \(this\.lbPair\.binStep \/ 100\)\) : MAX_ACTIVE_BIN_SLIPPAGE;/);
  assert.match(body, /const activeId = this\.lbPair\.activeId;/);
  assert.match(body, /activeId,\s*maxActiveBinSlippage,/);
  assert.match(sdk, /code: 6004,\s*name: "ExceededBinSlippageTolerance"/);
  assert.equal(BIN_SLIPPAGE_ERROR_CODE, 6004);
  assert.equal((6004).toString(16), "1774");
  // refetchStates exists and replaces this.lbPair; getActiveBin does not
  const refetch = sdk.slice(sdk.indexOf("async refetchStates() {"), sdk.indexOf("async refetchStates() {") + 6000);
  assert.match(refetch, /this\.lbPair = lbPairState;/);
  const gab = sdk.slice(sdk.indexOf("  async getActiveBin() {"), sdk.indexOf("  async getActiveBin() {") + 500);
  assert.doesNotMatch(gab.slice(0, gab.indexOf("return activeBinState;")), /this\.lbPair\s*=/);
});

test("deploySlippagePct: default 5, clamped to 0.5–50, invalid → 5 with one warning per value", () => {
  const warns = [];
  const warn = (m) => warns.push(m);
  assert.equal(DEPLOY_SLIPPAGE_DEFAULT_PCT, 5);
  assert.equal(deploySlippagePctFrom(undefined, { warn }), 5);
  assert.equal(deploySlippagePctFrom(5, { warn }), 5);
  assert.equal(deploySlippagePctFrom(2.5, { warn }), 2.5);
  assert.equal(deploySlippagePctFrom("7.5", { warn }), 7.5);
  assert.equal(deploySlippagePctFrom(0.5, { warn }), 0.5);
  assert.equal(deploySlippagePctFrom(50, { warn }), 50);
  assert.equal(warns.length, 0, "valid values do not warn");
  assert.equal(deploySlippagePctFrom(1000, { warn }), 50, "the old 1000 can no longer disable the check");
  assert.equal(deploySlippagePctFrom(0.1, { warn }), 0.5);
  assert.equal(warns.length, 2);
  assert.match(warns[0], /\[DEPLOY_SLIPPAGE\] deploySlippagePct 1000 is outside 0\.5–50 — using 50/);
  for (const bad of [null, 0, -5, NaN, Infinity, "", "  ", "abc", true, {}, [], "5%"]) {
    assert.equal(deploySlippagePctFrom(bad, { warn }), 5, JSON.stringify(bad));
  }
  const n = warns.length;
  assert.ok(n > 2);
  assert.match(warns[2], /is invalid \(a number from 0\.5 to 50 expected\) — using the default 5/);
  // once per value
  deploySlippagePctFrom(1000, { warn });
  deploySlippagePctFrom(null, { warn });
  assert.equal(warns.length, n);
});

test("config: the key lives in tx, defaults to 5, is hot-reloaded through the same reader, and is not an update_config key", async () => {
  const { config, reloadScreeningThresholds } = await import("../config.js");
  const saved = config.tx.deploySlippagePct;
  try {
    assert.equal(typeof config.tx.deploySlippagePct, "number");
    reloadScreeningThresholds({ deploySlippagePct: 3 });
    assert.equal(config.tx.deploySlippagePct, 3);
    reloadScreeningThresholds({ deploySlippagePct: 1000 });
    assert.equal(config.tx.deploySlippagePct, 50);
    reloadScreeningThresholds({ deploySlippagePct: "junk" });
    assert.equal(config.tx.deploySlippagePct, 5);
    reloadScreeningThresholds({ minTvl: config.screening.minTvl }); // a partial override leaves it alone
    assert.equal(config.tx.deploySlippagePct, 5);
    config.tx.deploySlippagePct = 4;
    const { executeTool } = await import("../tools/executor.js");
    const r = await executeTool("update_config", { changes: { deploySlippagePct: 40 }, reason: "test" });
    assert.equal(r.success, false);
    assert.deepEqual(r.unknown, ["deploySlippagePct"]);
    assert.equal(config.tx.deploySlippagePct, 4, "a model cannot widen it");
  } finally { config.tx.deploySlippagePct = saved; }
  const exec = fs.readFileSync(new URL("../tools/executor.js", import.meta.url), "utf8");
  const defs = fs.readFileSync(new URL("../tools/definitions.js", import.meta.url), "utf8");
  assert.doesNotMatch(exec, /deploySlippagePct/);
  assert.doesNotMatch(defs, /deploySlippagePct/);
});

test("classification: the program's bin-tolerance refusal, in every form it arrives", () => {
  const sim = Object.assign(new Error("Simulation failed. \nMessage: Transaction simulation failed: Error processing Instruction 3: custom program error: 0x1774. \nLogs: [...]"), {
    logs: ["Program log: AnchorError occurred. Error Code: ExceededBinSlippageTolerance. Error Number: 6004. Error Message: Exceeded bin slippage tolerance."],
  });
  assert.equal(isBinSlippageToleranceError(sim), true);
  assert.equal(isBinSlippageToleranceError(new Error("failed to send transaction: Transaction simulation failed: Error processing Instruction 2: custom program error: 0x1774")), true);
  assert.equal(isBinSlippageToleranceError(new Error('Transaction 5xAbc failed ({"InstructionError":[3,{"Custom":6004}]})')), true);
  assert.equal(isBinSlippageToleranceError(Object.assign(new Error("send failed"), { transactionLogs: ["Program log: Error Message: Exceeded bin slippage tolerance."] })), true);
  assert.equal(isBinSlippageToleranceError(Object.assign(new Error("send failed"), { err: { InstructionError: [3, { Custom: 6004 }] } })), true);
  assert.equal(isBinSlippageToleranceError("custom program error: 0x1774"), true);
  // not it
  for (const m of [
    "custom program error: 0x1", // insufficient funds
    "custom program error: 0x17740", "custom program error: 0x1773", // amount slippage (6003) is another rule
    '{"InstructionError":[3,{"Custom":60040}]}',
    "Blockhash not found", "block height exceeded", "Signature 5x has expired: block height exceeded.",
    "insufficient lamports", "Transaction was not confirmed in 30.00 seconds", "",
  ]) assert.equal(isBinSlippageToleranceError(new Error(m)), false, m);
  assert.equal(isBinSlippageToleranceError(null), false);
  assert.equal(isBinSlippageToleranceError(undefined), false);
});

test("the send-retry loop never re-sends on the tolerance refusal", () => {
  // sendAndConfirmWithRetry retries (same transaction, new blockhash) only on blockhash expiry.
  const loop = dlmmSrc.slice(dlmmSrc.indexOf("async function sendAndConfirmWithRetryInner("), dlmmSrc.indexOf("export async function closeLandedDespiteUnknownOutcome("));
  const m = /const retryable = ([\s\S]*?);\n/.exec(loop);
  assert.ok(m, "retryable expression found");
  const names = [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]).sort();
  assert.deepEqual(names, ["Blockhash not found", "TransactionExpiredBlockheightExceededError", "TransactionOutcomeUnknownError", "block height exceeded"]);
  const refusal = "Simulation failed. Message: Transaction simulation failed: Error processing Instruction 3: custom program error: 0x1774. Logs: [Program log: AnchorError occurred. Error Code: ExceededBinSlippageTolerance. Error Number: 6004. Error Message: Exceeded bin slippage tolerance.]";
  assert.ok(!refusal.includes("Blockhash not found") && !refusal.includes("block height exceeded"));
});

test("texts: the refusal names the bins, the key and the bin step; one log line per deposit", () => {
  assert.equal(
    binSlippageRefusalText({ pct: 5, binStep: 100 }),
    "Deploy refused by the price tolerance: the pool's active bin moved more than 5 bins (deploySlippagePct=5 at bin step 100) between build and landing",
  );
  assert.match(binSlippageRefusalText({ pct: 5, binStep: 80, what: "Rebalance re-deposit" }), /^Rebalance re-deposit refused by the price tolerance: .* more than 7 bins \(deploySlippagePct=5 at bin step 80\)/);
  assert.equal(
    toleranceLogLine({ pct: 5, binStep: 125, activeBin: -412, what: "deploy" }),
    "[DEPLOY_SLIPPAGE] deploy: price tolerance 4 bins (deploySlippagePct=5 at bin step 125), active bin -412 from a fresh pool state",
  );
});

test("refreshedActiveBinId: refreshes first, then reads the lbPair the SDK will send", async () => {
  const order = [];
  const pool = {
    lbPair: { activeId: 100, binStep: 100 },
    async refetchStates() { order.push("refetch"); this.lbPair = { activeId: 93, binStep: 100 }; },
  };
  assert.equal(await refreshedActiveBinId(pool), 93, "the refreshed id, not the cached 100");
  assert.deepEqual(order, ["refetch"]);
  await assert.rejects(() => refreshedActiveBinId({ lbPair: { activeId: 1 } }), /refetchStates missing/);
  await assert.rejects(() => refreshedActiveBinId({ lbPair: {}, async refetchStates() {} }), /no active bin/);
  await assert.rejects(() => refreshedActiveBinId({ lbPair: { activeId: 1 }, async refetchStates() { throw new Error("rpc down"); } }), /rpc down/);
});

test("depositWithToleranceRebuild: one rebuild on a tolerance refusal, none otherwise", async () => {
  const tol = () => new Error("custom program error: 0x1774");
  // success first time
  let builds = 0, sends = 0;
  let r = await depositWithToleranceRebuild({ build: async (n) => { builds++; return { n }; }, send: async () => { sends++; return "ok"; } });
  assert.deepEqual([builds, sends, r.rebuilt, r.built.n, r.sent], [1, 1, false, 1, "ok"]);
  // tolerance refusal → rebuilt once → success; the caller gets the SECOND build
  builds = 0; sends = 0;
  const logs = [];
  r = await depositWithToleranceRebuild({
    build: async (n) => { builds++; return { n, active: 100 - 9 * (n - 1) }; },
    send: async (b) => { sends++; if (b.n === 1) throw tol(); return "ok"; },
    log: (m) => logs.push(m),
  });
  assert.deepEqual([builds, sends, r.rebuilt, r.built.n, r.built.active], [2, 2, true, 2, 91]);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /price tolerance refusal .* rebuilding once \(1\/1\)/);
  // refused again → thrown (no third build)
  builds = 0; sends = 0;
  await assert.rejects(() => depositWithToleranceRebuild({ build: async () => { builds++; return {}; }, send: async () => { sends++; throw tol(); } }), /0x1774/);
  assert.deepEqual([builds, sends], [2, 2]);
  // another error → thrown at once
  builds = 0; sends = 0;
  await assert.rejects(() => depositWithToleranceRebuild({ build: async () => { builds++; return {}; }, send: async () => { sends++; throw new Error("insufficient lamports"); } }), /insufficient lamports/);
  assert.deepEqual([builds, sends], [1, 1]);
  // a transaction of the build already landed → never rebuilt
  builds = 0; sends = 0;
  await assert.rejects(() => depositWithToleranceRebuild({ build: async () => { builds++; return {}; }, send: async () => { sends++; throw tol(); }, landedCount: () => 1 }), /0x1774/);
  assert.deepEqual([builds, sends], [1, 1]);
  // a failing build (refresh failed) is thrown
  await assert.rejects(() => depositWithToleranceRebuild({ build: async () => { throw new Error("pool state refresh returned no active bin"); }, send: async () => "ok" }), /no active bin/);
});

test("deployPosition: refresh → range → guard → build with the configured percent; refusal is returned, not retried", () => {
  const start = dlmmSrc.indexOf("export async function deployPosition(");
  const end = dlmmSrc.indexOf("const POSITIONS_CACHE_TTL", start);
  const fn = dlmmSrc.slice(start, end);
  const refresh = fn.indexOf("freshActiveBinId = await refreshedActiveBinId(pool);");
  const activeBin = fn.indexOf("const activeBin = { binId: freshActiveBinId };");
  const range = fn.indexOf("const minBinId = activeBin.binId - activeBinsBelow;");
  const guard = fn.indexOf("if (Number(pool.lbPair?.activeId) !== activeBin.binId) {");
  const line = fn.indexOf('log("deploy", toleranceLogLine({ pct: deploySlippagePct, binStep: actualBinStep, activeBin: activeBin.binId, what: "deploy" }));');
  const build = fn.indexOf("await pool.initializePositionAndAddLiquidityByStrategy({");
  const send = fn.indexOf('"deploy:initAndAdd"');
  const track = fn.indexOf("trackPosition({");
  const refusal = fn.indexOf("if (isBinSlippageToleranceError(error)) {");
  for (const [name, i] of Object.entries({ refresh, activeBin, range, guard, line, build, send, track, refusal })) assert.ok(i > 0, `${name} present`);
  assert.ok(refresh < activeBin && activeBin < range && range < guard && guard < line && line < build && build < send && send < track && track < refusal);
  // no other read of the active bin in the function: one source for the range and for active_bin_at_deploy
  assert.doesNotMatch(fn, /await pool\.getActiveBin\(\)/);
  assert.match(fn.slice(build, send), /slippage: deploySlippagePct,/);
  assert.match(fn, /const deploySlippagePct = deploySlippagePctFrom\(config\.tx\?\.deploySlippagePct\);/);
  // exactly one build and one send in the function: the refusal path does not send again
  assert.equal(fn.split("initializePositionAndAddLiquidityByStrategy({").length - 1, 1);
  assert.equal(fn.split("sendAndConfirmWithRetry(").length - 1, 1);
  const tail = fn.slice(refusal, refusal + 700);
  assert.match(tail, /return \{ success: false, price_tolerance_refused: true, error: refusal \};/);
  // tracked only after a confirmed send; the refusal comes after the landed-deploy recovery check
  assert.ok(fn.indexOf("const recovered = await recoverLandedDeploy({") < refusal);
  // nothing in the file passes the old value any more
  assert.doesNotMatch(dlmmSrc, /slippage: 1000/);
});

test("rebalance re-deposit: refresh inside each build, same tolerance, one rebuild, same keypair", () => {
  const start = dlmmSrc.indexOf("export async function rebalancePosition(");
  const end = dlmmSrc.indexOf("class StraddleAbort", start);
  const fn = dlmmSrc.slice(start, end);
  const keypair = fn.indexOf("const newPosition = Keypair.generate();");
  const buildFn = fn.indexOf("const buildRedeposit = async () => {");
  const refresh = fn.indexOf("activeBin = { binId: await refreshedActiveBinId(pool) };", buildFn);
  const sdk = fn.indexOf("await pool.initializePositionAndAddLiquidityByStrategy({", refresh);
  const helper = fn.indexOf("await depositWithToleranceRebuild({", sdk);
  const state = fn.indexOf("rebalancePositionState({", helper);
  for (const [name, i] of Object.entries({ keypair, buildFn, refresh, sdk, helper, state })) assert.ok(i > 0, `${name} present`);
  assert.ok(keypair < buildFn && buildFn < refresh && refresh < sdk && sdk < helper && helper < state, "keypair made once, outside the build");
  assert.equal(fn.split("Keypair.generate()").length - 1, 1);
  assert.match(fn.slice(sdk, helper), /slippage: deploySlippagePct,/);
  assert.match(fn.slice(helper, state), /landedCount: \(\) => redepositLanded,/);
  // the range the bookkeeping records is the one of the build that was sent
  assert.match(fn.slice(keypair, buildFn), /let activeBin, minBinId, maxBinId, deployedSides, addTx;/);
  assert.match(fn.slice(state, state + 400), /new_bin_range: \{ min: minBinId, max: maxBinId, active: activeBin\.binId, \.\.\.deployedSides \},/);
  // a failure still ends in the existing handler
  assert.match(fn, /return handleRebalanceFailure\(error, \{ position_address, closedAtStep1, straddleBought, preXForUnwind \}\);/);
  // the in-place straddle is untouched: it passes its own explicit bins to the SDK's rebalance
  const inPlace = dlmmSrc.slice(dlmmSrc.indexOf("export async function straddlePositionInPlace("));
  assert.doesNotMatch(inPlace, /deploySlippagePct|refreshedActiveBinId/);
});
