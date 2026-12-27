// Ranges wider than 70 bins (wide-range.js, 2026-12-28): the bounds, the one-transaction deploy and
// close, the straddle cap, and "no key set = the base commit, byte for byte".
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as web3 from "@solana/web3.js";
import BN from "bn.js";
import * as sdk from "@meteora-ag/dlmm";
import * as W from "../wide-range.js";
import * as R from "../straddle-range.js";
import { evaluateHarvestStraddle } from "../harvest-straddle.js";
import { rangeWidthBins } from "../perf-record.js";
import { exitGasLamports } from "../tools/dlmm.js";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const BASE = "2efd498";
const tmp = [];
after(() => { for (const d of tmp) fs.rmSync(d, { recursive: true, force: true }); });
const tmpDir = (p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); tmp.push(d); return d; };

const drive = (root, userConfig, cases) => {
  const dir = tmpDir("wide-data-");
  fs.writeFileSync(path.join(dir, "user-config.json"), JSON.stringify(userConfig));
  const file = path.join(dir, "out.json");
  execFileSync(process.execPath, [path.join(ROOT, "test/wide-range-driver.js"), root, JSON.stringify(cases), file], { env: { ...process.env, MERIDIAN_DATA_DIR: dir }, stdio: "ignore" });
  return JSON.parse(fs.readFileSync(file, "utf8"));
};
const names = (c) => c.sent.at(-1).ixs.map((i) => i.name).filter(Boolean);
const int32 = (ix, at) => Buffer.from(ix.data, "hex").readInt32LE(at);

test("the constants are the program's", () => {
  assert.equal(W.WIDE_RANGE.accountBins, Number(sdk.DEFAULT_BIN_PER_POSITION));
  assert.equal(W.WIDE_RANGE.resizeBinsPerIx, Number(sdk.MAX_RESIZE_LENGTH));
  assert.equal(W.WIDE_RANGE.bytesPerBin, sdk.POSITION_BIN_DATA_SIZE);
  assert.equal(W.WIDE_RANGE.accountBytes, 8 + sdk.POSITION_MIN_SIZE);
  assert.equal(W.WIDE_RANGE.straddleAccountMax, W.WIDE_RANGE.accountBins + W.WIDE_RANGE.resizeBinsPerIx);
  assert.ok(W.WIDE_RANGE.straddleMaxTotal <= W.WIDE_RANGE.straddleAccountMax && W.WIDE_RANGE.deployMaxTotal < 257);
});

test("wideRangeMaxBins: absent, junk and ≤ 70 are the old limit", () => {
  for (const v of [undefined, null, "", "x", NaN, true, false, {}, -5, 0, 30, 70]) assert.equal(W.wideRangeMaxTotal(v), 70, String(v));
  assert.deepEqual([71, "120", 150.9, 250, 251, 5000].map(W.wideRangeMaxTotal), [71, 120, 150, 250, 250, 250]);
});

test("resize steps, close transactions, rent and exit gas by width", () => {
  assert.deepEqual(W.resizeSteps(0, 69), []);
  assert.deepEqual(W.resizeSteps(0, 70), [70]);
  assert.deepEqual(W.resizeSteps(0, 160), [160]);
  assert.deepEqual(W.resizeSteps(-10, 151), [150, 151]);
  assert.deepEqual(W.resizeSteps(0, 249), [160, 249]);
  assert.deepEqual([1, 70, 71, 140, 141, 250, null, NaN].map(W.closeTxCount), [1, 1, 2, 2, 3, 4, 1, 1]);
  assert.equal(W.positionRentSol(70), 0.0212386); // read from the simulated accounts
  assert.equal(W.positionRentSol(250), 0.0731506);
  assert.equal(exitGasLamports(300_000), exitGasLamports(300_000, Infinity, 1));
  assert.equal(exitGasLamports(300_000, Infinity, 4) - exitGasLamports(300_000), 3 * (5000 + 120_000));
  assert.equal(rangeWidthBins({ min: -249, max: 0 }), 250);
});

test("no key set: deploys, prompts, tool schemas, stored settings and limits equal the base commit", (t) => {
  let tar;
  try { tar = execFileSync("git", ["archive", BASE], { cwd: ROOT, maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "ignore"] }); } catch { t.skip(`base commit ${BASE} not available`); return; }
  const base = tmpDir("wide-base-");
  execFileSync("tar", ["-x", "-C", base], { input: tar });
  let nm = ROOT; while (!fs.existsSync(path.join(nm, "node_modules"))) nm = path.dirname(nm);
  fs.symlinkSync(fs.realpathSync(path.join(nm, "node_modules")), path.join(base, "node_modules"));
  const cases = [
    ...[34, 35, 50, 68, 69, 70, 71, 120, 249, 250, 5000, 60.5, -1, undefined].map((bins_below) => ({ args: { bins_below } })),
    { args: { downside_pct: 30 } }, { args: { downside_pct: 95 } }, { args: { bins_below: 40, bins_above: 40 } },
    { args: { bins_below: 69 }, missing: [-7] }, { args: { bins_below: 120 }, missing: [-8] }, { args: { bins_below: 69 }, wallet: 0.54 }, { args: { bins_below: 69 }, wallet: 0.56 },
    { args: { bins_below: 69 }, fail: "custom program error: 0x1774" }, { args: { bins_below: 69 }, fail: "timeout" }, { args: { bins_below: 69 }, fail: "timeout", landed: true },
  ];
  // A leftover maxBinsBelow over 69 (production has carried 120 and 90) must stay clamped.
  for (const cfg of [{}, { maxBinsBelow: 90, defaultBinsBelow: 90, minBinsBelow: 69 }, { playstyle: "wide", targetDownsidePct: 80 }, { maxBinsBelow: 45 }]) {
    const a = drive(base, cfg, cases), b = drive(ROOT, cfg, cases);
    assert.equal(b.strategy.wideRangeMaxBins, 70);
    assert.equal(b.tx.closeWideInOneTx, false);
    for (const o of [b.strategy, b.updated]) delete o.wideRangeMaxBins;
    delete b.tx.closeWideInOneTx;
    assert.deepEqual(b, a);
    assert.ok(a.cases.filter((c) => c.sent.length).length > 8, "the cases reach the send");
    assert.equal(b.updated.maxBinsBelow, 69);
  }
});

test("deploys at 69 / 70 / 71 / the maximum: one transaction, the asked range, SDK deposit", () => {
  const cfg = { wideRangeMaxBins: 250, maxBinsBelow: 249, defaultBinsBelow: 69 };
  const o = drive(ROOT, cfg, [69, 70, 71, 160, 161, 249, 250, 9999, undefined].map((bins_below) => ({ args: { bins_below } })));
  const got = o.cases.map((c) => { const [ix] = c.sent[0].ixs.filter((i) => i.name === "initialize_position"); return [c.sent.length, c.result.success, c.bin_range.bins_below, int32(ix, 8) - -420, int32(ix, 12), c.sent[0].ixs.filter((i) => i.name === "increase_position_length2").map((i) => int32(i, 8) + 420)]; });
  assert.deepEqual(got, [
    [1, true, 69, -69, 70, []], [1, true, 70, -70, 70, [0]], [1, true, 71, -71, 70, [0]], [1, true, 160, -160, 70, [0]], [1, true, 161, -161, 70, [-1, 0]],
    [1, true, 249, -249, 70, [-89, 0]], [1, true, 249, -249, 70, [-89, 0]], [1, true, 249, -249, 70, [-89, 0]], [1, true, 69, -69, 70, []],
  ]);
  for (const c of o.cases) assert.deepEqual(names(c).at(-1), "add_liquidity_by_strategy2");
  // The deposit carries the same program arguments apart from the lower bin, and the same accounts plus more bin arrays.
  const dep = (c) => c.sent[0].ixs.find((i) => i.name === "add_liquidity_by_strategy2");
  const [n, w] = [dep(o.cases[0]), dep(o.cases[5])];
  assert.equal(w.data.length, n.data.length);
  assert.deepEqual([...n.data].filter((ch, i) => ch !== w.data[i]).length <= 8, true);
  assert.deepEqual(w.keys.filter((k) => !n.keys.includes(k)).length, 3, "three more bin arrays for −669..−420");
  assert.equal(o.strategy.maxBinsBelow, 249);
  assert.match(o.prompt[0], /Maximum 250 total bins \(bins_below <= 249\)/);
  assert.match(o.tools, /active bin \(maximum 249\)/);
});

test("the wide builder at 70 bins is the SDK's own transaction", async () => {
  const c = (max) => drive(ROOT, { wideRangeMaxBins: 71, maxBinsBelow: max }, [{ args: { bins_below: max } }]).cases[0].sent[0].ixs;
  const std = c(69), wide = c(70);
  assert.deepEqual(wide.map((i) => i.name ?? i.program).filter((x) => x !== "increase_position_length2"), std.map((i) => i.name ?? i.program));
  for (const i of [0, 2, 3, 4, 5, 7]) assert.deepEqual(wide.filter((x) => x.name !== "increase_position_length2")[i], std[i], `instruction ${i}`);
});

test("wide deploys: narrowed to existing bin arrays, never under 69 or the configured minimum; rent is on top of the reserve", () => {
  const cfg = { wideRangeMaxBins: 200, maxBinsBelow: 199, gasReserve: 0.2 };
  const o = drive(ROOT, cfg, [
    { args: { bins_below: 150 }, missing: [-8] },               // array −7 starts at −490 → 70 bins below
    { args: { bins_below: 150 }, missing: [-7] },               // even 69 needs −7 → refused as today
    { args: { bins_below: 199 }, missing: [-9] },
    { args: { bins_below: 199 }, wallet: 0.70 }, { args: { bins_below: 199 }, wallet: 0.74 },
    { args: { bins_below: 199 }, fail: "custom program error: 0x1774" },
    { args: { bins_below: 199 }, fail: "timeout" }, { args: { bins_below: 199 }, fail: "timeout", landed: true },
  ]);
  const [a, b, c, poor, enough, tol, lost, landed] = o.cases;
  assert.equal(a.bin_range.bins_below, 70); assert.match(a.result.range_clipped, /150 bins below narrowed to 70/);
  assert.equal(b.sent.length, 0); assert.match(b.result.error, /missing Meteora bin-array/);
  assert.equal(c.bin_range.bins_below, 140);
  assert.equal(poor.sent.length, 0); assert.match(poor.result.reason, /account rent for 200 bins/);
  assert.equal(enough.result.success, true);
  // One transaction: refused or lost → nothing tracked; landed although the send threw → adopted.
  assert.equal(tol.result.price_tolerance_refused, true); assert.equal(tol.bin_range, null);
  assert.equal(lost.result.success, false); assert.equal(lost.bin_range, null);
  assert.equal(landed.result.recovered_after_error, true); assert.notEqual(landed.bin_range, null);
  const m = drive(ROOT, { ...cfg, minBinsBelow: 100 }, [{ args: { bins_below: 150 }, missing: [-8] }]);
  assert.equal(m.cases[0].sent.length, 0, "not under the configured minimum");
});

test("update_config stores bins up to the operator's cap and cannot move the cap", () => {
  const o = drive(ROOT, { wideRangeMaxBins: 110 }, []);
  assert.deepEqual([o.updated.minBinsBelow, o.updated.maxBinsBelow, o.updated.defaultBinsBelow, o.updated.wideRangeMaxBins], [40, 109, 100, 110]);
  assert.equal(o.tx.closeWideInOneTx, false);
  assert.equal(o.strategy.maxBinsBelow, 69, "the cap alone widens nothing");
  assert.equal(drive(ROOT, { harvestStraddleLlmMaxBins: 500 }, []).limits.maxTotal, 150);
});

// ── close ──────────────────────────────────────────────────────────────────────────────────

const conn = { commitment: "confirmed", getLatestBlockhash: async () => ({ blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 9 }) };
const key = (b) => new web3.PublicKey(Buffer.alloc(32, b));
const program = sdk.createProgram(conn);
const pool = { pubkey: key(9), program };
const user = key(5);
/** What the SDK's removeLiquidity builds per 70-bin chunk. */
async function chunkTxs(lower, upper, { reward = false } = {}) {
  const txs = [];
  for (const { lowerBinId: lo, upperBinId: hi } of sdk.chunkBinRange(lower, upper)) {
    const arrays = sdk.getBinArrayAccountMetasCoverage(new BN(lo), new BN(hi), pool.pubkey, program.programId);
    const common = { position: key(6), lbPair: pool.pubkey, reserveX: key(10), reserveY: key(11), tokenXMint: key(12), tokenYMint: key(13), userTokenX: key(14), userTokenY: key(15), memoProgram: sdk.MEMO_PROGRAM_ID, sender: user };
    const ixs = [
      await program.methods.removeLiquidityByRange2(lo, hi, 10000, { slices: [] }).accountsPartial({ ...common, binArrayBitmapExtension: program.programId, tokenXProgram: key(16), tokenYProgram: key(16) }).remainingAccounts(arrays).instruction(),
      await program.methods.claimFee2(lo, hi, { slices: [] }).accountsPartial({ ...common, tokenProgramX: key(16), tokenProgramY: key(16) }).remainingAccounts(arrays).instruction(),
      ...(reward ? [await program.methods.claimReward2(new BN(1), lo, hi, { slices: [] }).accountsPartial({ lbPair: pool.pubkey, sender: user, position: key(6), rewardVault: key(17), rewardMint: key(18), tokenProgram: key(16), userTokenAccount: key(19), memoProgram: sdk.MEMO_PROGRAM_ID }).remainingAccounts(arrays).instruction()] : []),
      await program.methods.closePositionIfEmpty().accountsPartial({ rentReceiver: user, position: key(6), sender: user }).instruction(),
    ];
    txs.push(new web3.Transaction({ blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 1, feePayer: user }).add(web3.ComputeBudgetProgram.setComputeUnitLimit({ units: 1 }), ...ixs));
  }
  return txs;
}
const plain = (ix) => ({ p: ix.programId.toBase58(), d: Buffer.from(ix.data).toString("hex"), k: ix.keys.map((k) => [k.pubkey.toBase58(), k.isSigner, k.isWritable]) });

test("one close transaction = the SDK's instructions over the whole width", async () => {
  for (const [lower, upper] of [[-460, -230], [-420, -350], [5, 254], [-35, 100]]) {
    const txs = await chunkTxs(lower, upper, { reward: true });
    assert.equal(txs.length, W.closeTxCount(upper - lower + 1));
    const merged = W.mergeCloseInstructions({ sdk, BN, web3, pool, txs });
    // The reference: the same instructions asked for as a single chunk.
    const arrays = sdk.getBinArrayAccountMetasCoverage(new BN(lower), new BN(upper), pool.pubkey, program.programId);
    const rm = await program.methods.removeLiquidityByRange2(lower, upper, 10000, { slices: [] }).accountsPartial({ position: key(6), lbPair: pool.pubkey, reserveX: key(10), reserveY: key(11), tokenXMint: key(12), tokenYMint: key(13), userTokenX: key(14), userTokenY: key(15), memoProgram: sdk.MEMO_PROGRAM_ID, sender: user, binArrayBitmapExtension: program.programId, tokenXProgram: key(16), tokenYProgram: key(16) }).remainingAccounts(arrays).instruction();
    const rw = await program.methods.claimReward2(new BN(1), lower, upper, { slices: [] }).accountsPartial({ lbPair: pool.pubkey, sender: user, position: key(6), rewardVault: key(17), rewardMint: key(18), tokenProgram: key(16), userTokenAccount: key(19), memoProgram: sdk.MEMO_PROGRAM_ID }).remainingAccounts(arrays).instruction();
    assert.deepEqual(plain(merged[0]), plain(rm));
    assert.deepEqual(plain(merged[2]), plain(rw));
    assert.deepEqual(plain(merged[3]), plain(txs[0].instructions.at(-1)));
    assert.equal(merged.length, 4);
  }
  const txs = await chunkTxs(0, 139);
  assert.equal(W.mergeCloseInstructions({ sdk, BN, web3, pool, txs: [txs[0]] }), null);
  txs[1].instructions.pop();
  assert.equal(W.mergeCloseInstructions({ sdk, BN, web3, pool, txs }), null, "a different shape is not merged");
});

test("oneTxClose: only after a clean simulation inside the compute bound; never throws", async () => {
  const txs = await chunkTxs(-460, -230);
  const run = (value, bins = 231) => W.oneTxClose({ sdk, BN, web3, pool, txs, user, bins, connection: { ...conn, simulateTransaction: async (_t, o) => { assert.equal(o.sigVerify, false); if (value instanceof Error) throw value; return { value }; } } });
  const ok = await run({ err: null, unitsConsumed: 1_008_239 });
  assert.equal(ok.chunks, 4); assert.equal(ok.tx.instructions.length, 4);
  assert.equal(Buffer.from(ok.tx.instructions[0].data).readUInt32LE(1), Math.ceil(1_008_239 * 1.2));
  for (const bad of [{ err: { InstructionError: [1, "x"] } }, { err: null, unitsConsumed: 1_300_000 }, { err: null }, new Error("rpc down")]) {
    const r = await run(bad); assert.equal(r.tx, null); assert.ok(r.why);
  }
  assert.equal((await run({ err: null, unitsConsumed: 5 }, 251)).tx, null);
});

// ── wiring in closePosition (source checks: the function needs a chain) ─────────────────────

test("closePosition: the merge is behind its key, tried once per position, and replaces only the transaction list", () => {
  const src = fs.readFileSync(path.join(ROOT, "tools/dlmm.js"), "utf8");
  assert.match(src, /if \(config\.tx\?\.closeWideInOneTx === true && Array\.isArray\(closeTx\) && closeTx\.length > 1\) \{\n\s+closeTx = await wideCloseTransactions\(/);
  const fn = src.slice(src.indexOf("async function wideCloseTransactions("), src.indexOf("async function sendCloseTx("));
  assert.ok(fn.indexOf("_oneTxCloseTried.has(") > 0 && fn.indexOf("_oneTxCloseTried.has(") < fn.indexOf("_oneTxCloseTried.add(") && fn.indexOf("_oneTxCloseTried.add(") < fn.indexOf("await oneTxClose("));
  assert.match(fn, /return one\.tx \? \[one\.tx\] : closeTx;/);
  assert.doesNotMatch(fn, /sendAndConfirm|sendCloseTx/);
});

// ── straddle ───────────────────────────────────────────────────────────────────────────────

test("straddle limits: the operator key raises the model's maximum to 150, the default stays 69", () => {
  const max = (v) => R.straddleRangeLimits({ harvestStraddleLlmMaxBins: v }).maxTotal;
  assert.deepEqual([undefined, "x", 60, 70, 71, 122, 150, 151, 500].map(max), [69, 69, 60, 70, 71, 122, 150, 150, 150]);
  const limits = R.straddleRangeLimits({ harvestStraddleLlmMaxBins: 150 });
  const c = (below, above) => { const r = R.clampStraddleRange({ below, above, binStep: 100, limits }); return [r.below, r.above, r.total, r.changed.length]; };
  assert.deepEqual(c(61, 60), [61, 60, 122, 0], "a 122-bin account keeps its width");
  assert.deepEqual(c(75, 74), [75, 74, 150, 0]);
  assert.deepEqual(c(100, 100).slice(2), [150, 1]);
  assert.deepEqual(c(300, 20).slice(2), [150, 1]);
});

test("harvest: an account over 161 bins is cashed out, operator positions only once wide ranges are on", () => {
  const go = (width, over = {}, cfg = {}) => evaluateHarvestStraddle({ tracked: { amount_sol: 1, bin_range: { min: 0, max: width - 1 }, ...over }, cfg: { harvestStraddleMode: "enforce", ...cfg }, trend: { confirmed: true, reason: "up" } });
  assert.equal(go(161).enforce, true);
  assert.match(go(162).reason, /162 bins is too wide/); assert.equal(go(162).enforce, false);
  assert.equal(go(220, { adopted: true }).enforce, true, "as before");
  assert.equal(go(220, { adopted: true }, { harvestStraddleLlmMaxBins: 120 }).enforce, false);
  assert.equal(go(220, {}, { harvestStraddleInPlace: false }).enforce, true, "close-and-reopen does not re-centre the account");
  assert.equal(go(70, { bin_range: undefined }).enforce, true);
});
