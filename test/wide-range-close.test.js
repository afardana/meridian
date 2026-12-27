// Closing a position over 70 bins (2026-12-28): the half-finished close is resumed with its own reason,
// the merged close falls back in the same call only when it provably did not land, and an in-place
// straddle is refused before stage A when either stage needs too much compute.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import * as web3 from "@solana/web3.js";
import BN from "bn.js";
import { loadBot, createPosition, MINT } from "./wide-close-harness.js";

const bot = await loadBot({ closeWideInOneTx: true, solMode: true, trailingTriggerPct: 2, trailingDropPct: 1, stopLossPct: -15, adoptedProfitGraceMinutes: 0 });
const { S, config } = bot;
const { executeTool } = bot.executor;
const R = await import("../close-resume.js");
const W = await import("../wide-range.js");
const { holdOverrideActive } = await import("../hold-override.js");
config.tx.closeWideInOneTx = false;

const REASON = "Trailing TP: peak 6.00% → 4.90% (drop 1.10 ≥ 1)";
const expired = Object.assign(new Error("Signature abc has expired: block height exceeded."), { name: "TransactionExpiredBlockheightExceededError" });
const row = (position, over = {}) => ({ position, pair: "WR-SOL", pnl_pct: 5, pnl_sol: 0.1, pnl_usd: 0.1, pnl_true_usd: 10, unclaimed_fees_usd: 0.01, unclaimed_fees_true_usd: 1, total_value_usd: 2.1, total_value_true_usd: 210, net_deposit_sol: 2, pnl_basis: "sol", pnl_quality: "valid", pnl_management_ready: true, in_range: true, active_bin: 5, lower_bin: 0, upper_bin: 249, bins: [1, 2], ...over });
const seed = (r) => bot.dlmm._persistPositionResultForTesting({ positions: [r] }, bot.dlmm._positionCacheStateForTesting().mutationSeq);
const close = (sim, args = {}, ctx) => executeTool("close_position", { position_address: sim.position, reason: REASON, ...args }, ctx);
/** What the poller and the management cycle do with a due marker (index.js takeCloseResume). */
const resume = (sim) => {
  const pos = R.dueCloseResume([S.getTrackedPosition(sim.position)]);
  if (!pos) return null;
  const exit = R.buildCloseResumeExit(S.noteCloseResumeAttempt(sim.position));
  return executeTool("close_position", { position_address: sim.position, reason: exit.reason, urgent: exit.urgent, hold_override: exit.hold_override });
};

test("transaction 2 of 4 fails: marked, no rule or capital change in between, finished with the first reason", async () => {
  const sim = createPosition(bot, { lower: 0, upper: 249, send: ["ok", expired], tracked: { peak_pnl_pct: 6, trailing_active: true } });
  seed(row(sim.position));
  const first = await close(sim, { urgent: false });
  assert.equal(first.success, false); assert.match(first.error, /1 of 4 close transactions landed/);
  assert.equal(sim.swaps.length, 0, "nothing sold yet");
  const pos = S.getTrackedPosition(sim.position);
  assert.equal(pos.closed, false);
  assert.deepEqual([pos.close_in_progress.reason, pos.close_in_progress.landed, pos.close_in_progress.total], [REASON, 1, 4]);
  assert.equal("bins" in pos.close_in_progress.pre_close_row, false, "no per-bin lists in the state");
  // Meteora shows the partial withdrawal: without the marker it is booked as the operator's.
  const later = row(sim.position, { net_deposit_sol: 1.4, pnl_pct: -40, pnl_sol: -0.8 });
  const marker = pos.close_in_progress;
  assert.equal(S.updatePnlAndCheckExits(sim.position, later, config.management), null);
  assert.deepEqual([pos.amount_sol, pos.peak_pnl_pct, pos.trailing_active], [2, 6, true]);
  pos.close_in_progress = null;
  S.updatePnlAndCheckExits(sim.position, { ...later, pnl_pct: 5 }, config.management);
  assert.equal(pos.amount_sol, 1.4, "the case the marker prevents");
  Object.assign(pos, { amount_sol: 2, capital_rebase_pending: null, peak_pnl_pct: 6, close_in_progress: marker });
  seed(later);
  const done = await resume(sim);
  assert.equal(done.success, true);
  assert.deepEqual(sim.sent.map((s) => s.range), [[0, 69], [70, 139], [70, 139], [140, 209], [210, 249]], "only what is left");
  assert.deepEqual([pos.closed, pos.close_reason, pos.close_in_progress], [true, REASON, null]);
  assert.equal(sim.swaps.length, 1); assert.equal(sim.swaps[0].input_mint, MINT);
  assert.equal(sim.base, 0, "the tokens of the first withdrawal are sold too");
  const rec = bot.lessons.getAllPerformance().find((p) => p.position === sim.position);
  assert.equal(rec.close_reason, REASON); assert.equal(rec.amount_sol, 2);
  assert.equal(rec.pnl_pct, 5, "the row from before the first withdrawal, not the −40 % in between");
});

test("a resumed close that fails again waits longer each time; one in flight is left alone", async () => {
  const sim = createPosition(bot, { lower: 0, upper: 160, send: ["ok", expired, expired, "ok"] });
  await close(sim);
  assert.equal((await resume(sim)).success, false);
  S.noteCloseResumeFailed(sim.position, 1_000_000);
  const m = S.getTrackedPosition(sim.position).close_in_progress;
  assert.equal(Date.parse(m.next_at), 1_015_000);
  const at = (nowMs, o) => !!R.dueCloseResume([S.getTrackedPosition(sim.position)], { nowMs, ...o });
  assert.deepEqual([at(1_014_999), at(1_015_000), at(1_015_000, { inFlight: () => true })], [false, true, false]);
  assert.deepEqual([0, 1, 4, 99, NaN].map((a) => Date.parse(R.closeResumeNextAt(a, 0))), [5000, 15_000, 120_000, 120_000, 5000]);
  S.noteCloseResumeAttempt(sim.position);
  assert.equal((await close(sim, { reason: "stop loss: something else" })).success, true, "any other close finishes it as well");
  assert.equal(S.getTrackedPosition(sim.position).close_in_progress, null);
});

test("HOLD: an authorised close is finished through the guards, a newer HOLD or hands-off keeps the rest", async () => {
  const make = async () => {
    const sim = createPosition(bot, { lower: 0, upper: 139, send: ["ok", expired], tracked: {} });
    S.setPositionHold(sim.position, true, "operator");
    S.getTrackedPosition(sim.position).hold_set_at = new Date(Date.now() - 60_000).toISOString();
    assert.equal((await close(sim)).success ?? false, false);
    assert.equal(sim.sent.length, 0, "HOLD blocks an ordinary close");
    await close(sim, {}, { operatorOverride: true });
    assert.equal(S.getTrackedPosition(sim.position).close_in_progress.landed, 1);
    return sim;
  };
  const sim = await make();
  S.noteHoldCapitalReading(sim.position, row(sim.position, { net_deposit_sol: 1 }), config.management);
  assert.equal(S.getTrackedPosition(sim.position).amount_sol, 2, "nor is the withdrawal booked on HOLD");
  assert.notEqual((await close(sim, { hold_override: "close_resume" })).success, true, "the argument alone opens nothing");
  assert.equal((await resume(sim)).success, true);
  for (const stop of [(p) => S.setPositionHold(p, true, "keep it"), (p) => S.setPositionHandsOff(p, new Date(Date.now() + 3_600_000).toISOString())]) {
    const s = await make();
    S.noteCloseResumeAttempt(s.position);
    stop(s.position);
    const pos = S.getTrackedPosition(s.position);
    assert.equal(pos.close_in_progress, null);
    assert.equal(holdOverrideActive(pos, config.management, "close_resume"), false);
    assert.equal(await resume(s), null);
    pos.closed = true;
  }
  // HOLD set while the close is being sent: the same, although more of it lands afterwards.
  const live = createPosition(bot, { lower: 0, upper: 249, send: ["ok", "ok", expired] });
  const real = globalThis.__WC.sendAndConfirmWithRetry;
  globalThis.__WC.sendAndConfirmWithRetry = async (...a) => { if (live.sent.length === 1) S.setPositionHold(live.position, true, "stop"); return real(...a); };
  assert.equal((await close(live)).success, false);
  assert.equal(S.getTrackedPosition(live.position).close_in_progress ?? null, null);
  assert.equal(await resume(live), null);
});

test("the account is gone although the last send threw: recorded with the stored reason", async () => {
  const sim = createPosition(bot, { lower: 0, upper: 139, send: ["ok", { landed: true, error: expired }] });
  assert.equal((await close(sim)).success, false);
  assert.equal(sim.closed, true);
  assert.equal((await resume(sim)).success, true);
  assert.equal(S.getTrackedPosition(sim.position).close_reason, REASON);
  assert.equal(sim.sent.length, 2, "nothing sent for an account that is gone");
});

test("a close of up to 70 bins leaves no marker, failed or not", async () => {
  const sim = createPosition(bot, { lower: 0, upper: 69, send: [expired] });
  assert.equal((await close(sim)).success, false);
  assert.equal(S.getTrackedPosition(sim.position).close_in_progress ?? null, null);
  assert.equal((await close(sim)).success, true);
});

// ── the one-transaction close ──────────────────────────────────────────────────────────────

const withSigs = (e, sigs = ["s1"]) => Object.assign(e, { attemptSignatures: sigs, attemptSignaturesComplete: true });
const merged = async (opts, prepare = () => {}) => {
  config.tx.closeWideInOneTx = true;
  try { const sim = createPosition(bot, { lower: 0, upper: 249, ...opts }); prepare(sim); return [sim, await close(sim)]; } finally { config.tx.closeWideInOneTx = false; }
};
const ranges = (sim) => sim.sent.map((s) => s.range.join("..")).join(" ");
const ALL = "0..69 70..139 140..209 210..249";

test("merged close: one transaction; not simulated in time or not clean → the SDK's, in the same call", async () => {
  let [sim, res] = await merged({});
  assert.equal(res.success, true); assert.equal(ranges(sim), "0..249");
  assert.equal(sim.sent.length, 1);
  [sim, res] = await merged({ simulate: async () => ({ value: { err: { InstructionError: [1, "x"] } } }) });
  assert.equal(res.success, true); assert.equal(ranges(sim), ALL);
  [sim, res] = await merged({ simulate: () => new Promise(() => {}) }); // hangs: the bound ends it
  assert.equal(res.success, true); assert.equal(ranges(sim), ALL);
});

test("merged close failed to land, proven → the SDK's in the same call; any doubt → nothing more is sent", async () => {
  const lost = () => withSigs(Object.assign(new Error("Signature s1 has expired: block height exceeded."), { name: "TransactionExpiredBlockheightExceededError" }));
  let [sim, res] = await merged({ send: [lost()] });
  assert.equal(res.success, true); assert.equal(ranges(sim), `0..249 ${ALL}`);
  [sim, res] = await merged({ send: [withSigs(new Error("Transaction s1 failed"))] }, (s) => { s.statuses.s1 = { err: { InstructionError: [1, "x"] }, slot: 7 }; });
  assert.equal(res.success, true); assert.equal(ranges(sim), `0..249 ${ALL}`, "landed with an error: it changed nothing");
  const doubts = [
    [Object.assign(withSigs(new Error("outcome unknown, block height exceeded")), { name: "TransactionOutcomeUnknownError" })],
    [new Error("block height exceeded")], // signatures not known
    [Object.assign(lost(), { attemptSignaturesComplete: false })],
    [withSigs(new Error("fetch failed"))], // sent, not expired
    [lost(), (s) => { s.statuses.s1 = { err: null, confirmationStatus: "processed" }; }],
    [{ landed: true, error: lost() }],
    [lost(), (s) => { s.conn.getSignatureStatuses = async () => { throw new Error("429"); }; }],
    [lost(), (s) => { let n = 0; const real = s.conn.getAccountInfo; s.conn.getAccountInfo = async (...a) => (n++ ? { data: Buffer.from("changed") } : real(...a)); }],
  ];
  for (const [error, prepare] of doubts) {
    const [s, r] = await merged({ send: [error] }, prepare);
    assert.equal(r.success, false); assert.equal(s.sent.length, 1, String(error.message ?? error.error.message));
    S.getTrackedPosition(s.position).closed = true;
  }
});

// ── compute check of the straddle ──────────────────────────────────────────────────────────

const units = (value, { from = 120, to = 120, x = 1, y = 1 } = {}) => W.straddleUnitsCheck({
  web3, BN, user: bot.wallet.publicKey, fromBins: from, toBins: to, timeoutMs: 50,
  pool: { rebalancePosition: async () => ({ initBinArrayInstructions: [], rebalancePositionInstruction: [web3.ComputeBudgetProgram.setComputeUnitLimit({ units: 7 })] }) },
  resp: { simulationResult: { amountXDeposited: new BN(x), amountYDeposited: new BN(y) } },
  connection: { getLatestBlockhash: async () => ({ blockhash: "11111111111111111111111111111111" }), simulateTransaction: async () => { if (value instanceof Error) throw value; if (value === "hang") return new Promise(() => {}); return { value }; } },
});

test("straddle compute: both stages within 1.2M, stage C from stage A, the model without a simulation", async () => {
  const ok = async (...a) => { const r = await units(...a); return [r.ok, r.source, r.stageA, r.stageC]; };
  assert.deepEqual(await units({ unitsConsumed: 1 }, { from: 90, to: 70 }), { ok: true, skipped: true });
  assert.deepEqual(await ok({ err: null, unitsConsumed: 1_196_637 }), [true, "simulated", 1_196_637, 1_196_637]);
  assert.deepEqual(await ok({ err: null, unitsConsumed: 1_253_614 }), [false, "simulated", 1_253_614, 1_253_614]);
  assert.deepEqual(await ok({ err: null, unitsConsumed: 935_438 }, { x: 0 }), [false, "simulated", 935_438, 1_216_069], "only SOL at stage A: C costs more");
  assert.equal((await units({ err: null, unitsConsumed: 700_000 }, { from: 70, to: 120 })).stageC, 959_375, "the bins the account grew by");
  assert.equal((await ok({ err: { InstructionError: [2, "ProgramFailedToComplete"] }, unitsConsumed: 1_400_000 }))[0], false);
  for (const v of [new Error("429 https://rpc.example/?key=abc"), "hang", { err: { InstructionError: [1, { Custom: 6004 }] }, unitsConsumed: 40_000 }, { err: null }]) {
    const r = await units(v);
    assert.deepEqual([r.ok, r.source, r.stageA], [true, "model", 1_140_000]); assert.doesNotMatch(r.why, /key=/);
    assert.equal((await units(v, { from: 150, to: 150 })).ok, false);
  }
});

test("the model covers every measured rebalance", () => {
  // [withdrawn, deposited, compute units], both sides deposited, seven pools (bin step 20–125).
  for (const [w, d, cu] of [[157, 150, 1_380_520], [152, 150, 1_350_626], [152, 120, 1_253_614], [154, 150, 1_246_064], [145, 150, 1_208_893], [152, 152, 1_196_637], [151, 151, 1_147_477], [118, 118, 1_100_650], [105, 105, 900_861], [100, 100, 839_512], [88, 88, 614_681]]) {
    assert.ok(W.rebalanceUnitsModel(w, d) >= cu * 0.99, `${w} → ${d}`);
  }
  assert.ok(W.rebalanceUnitsModel(120, 120) < W.WIDE_RANGE.straddleMaxUnits, "the widest target fits where the model is the only evidence");
});

// ── wiring in index.js (cannot be run with fakes) ──────────────────────────────────────────

test("index.js: both loops finish a half-finished close before any rule looks at the position", () => {
  const src = fs.readFileSync(new URL("../index.js", import.meta.url), "utf8");
  const poll = src.slice(src.indexOf("_pollGap.noteRead(pollReadStartedAt)"));
  assert.ok(poll.indexOf("takeCloseResume(getTrackedPositions(true))") < poll.indexOf("if (!result.positions.length) return;"), "also when nothing was read");
  assert.match(poll, /const heldRow = getTrackedPosition\(p\.position\);\n\s+if \(heldRow\?\.close_in_progress\) continue;/);
  const mgmt = src.slice(src.indexOf("startTvlLiquidityRefCaptures(positionData);"));
  assert.ok(mgmt.indexOf("takeCloseResume([heldRow])") < mgmt.indexOf("await checkTvlFloorExit("));
  assert.match(mgmt, /if \(tracked\?\.close_in_progress\) \{\n\s+actionMap\.set\(p\.position, \{ action: "STAY"/);
  assert.match(src, /noteCloseResumeFailed\(p\.position\);[^\n]*\n\s+const errorText/);
  assert.match(src, /dueCloseResume\(positions, \{ inFlight: isPositionCloseInFlight \}\)/);
});
