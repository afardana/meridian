// Closing a position over 70 bins (2026-12-28): the half-finished close is resumed with its own reason,
// the merged close falls back in the same call only when it provably did not land, and an in-place
// straddle is refused before stage A when either stage needs too much compute.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import * as web3 from "@solana/web3.js";
import BN from "bn.js";
import { loadBot, createPosition, MINT, POOL } from "./wide-close-harness.js";
import { indexSource } from "./index-source.js"; // index.js with position-step.js put back inline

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
  S.noteCloseResumeAttempt(sim.position, { sent: true }); // executeManagementActions, as it sends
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
  S.noteCloseResumeFailed(sim.position, "", 1_000_000);
  const m = S.getTrackedPosition(sim.position).close_in_progress;
  assert.equal(Date.parse(m.next_at), 1_015_000);
  const at = (nowMs, o) => !!R.dueCloseResume([S.getTrackedPosition(sim.position)], { nowMs, ...o });
  assert.deepEqual([at(1_014_999), at(1_015_000), at(1_015_000, { inFlight: () => true })], [false, true, false]);
  assert.equal(at(1_015_000, { retryAt: () => 1_300_000 }), false, "not before the rate-limit back-off ends");
  assert.equal(at(1_300_000, { retryAt: () => 1_300_000 }), true);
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
});

test("stopped while it is being sent: the transaction in flight may land, no further one is sent, one line", async () => {
  const dropped = [];
  S.setCloseDroppedNotifier((d) => dropped.push([d.landed, d.total]));
  const hold = (p) => S.setPositionHold(p, true, "stop");
  const run = async ({ during, act = hold, send = [], args = {}, prepare = () => {} }) => {
    const sim = createPosition(bot, { lower: 0, upper: 209, send }); // three transactions
    const pos = S.getTrackedPosition(sim.position);
    prepare(pos);
    const real = globalThis.__WC.sendAndConfirmWithRetry;
    globalThis.__WC.sendAndConfirmWithRetry = async (...a) => { if (sim.sent.length === during - 1) act(sim.position); return real(...a); };
    dropped.length = 0;
    const res = await close(sim, args);
    assert.equal(await resume(sim), null, "not resumed");
    return [sim, pos, res];
  };
  const handsOff = (p) => { hold(p); S.setPositionHandsOff(p, new Date(Date.now() + 3_600_000).toISOString()); };
  const holdUnhold = (p) => { hold(p); S.setPositionHold(p, false); };
  for (const [during, act, line] of [[1, hold, [1, 3]], [2, hold, [1, 3]], [1, handsOff, [1, 3]], [2, handsOff, [1, 3]], [2, holdUnhold, [1, 3]]]) {
    const [sim, pos, res] = await run({ during, act });
    assert.deepEqual([sim.sent.length, sim.closed, pos.closed, pos.close_in_progress ?? null], [during, false, false, null]);
    assert.match(res.error, new RegExp(`${during} of 3 close transactions landed; the operator stopped the close`));
    assert.deepEqual(dropped, [line]);
    pos.closed = true;
  }
  // Stopped while transaction 2 is sent, and that one fails.
  let [sim, pos, res] = await run({ during: 2, send: ["ok", expired] });
  assert.match(res.error, /expired.*1 of 3 .*operator stopped/); assert.equal(sim.sent.length, 2); assert.equal(dropped.length, 1);
  pos.closed = true;
  // The flow guard that started the close is disarmed.
  const guard = (p) => { p.hold_mode = true; p.hold_set_at = new Date(Date.now() - 60_000).toISOString(); p.flow_guard = { armed_at: p.hold_set_at, confirmed_at: new Date().toISOString() }; };
  [sim, pos, res] = await run({ during: 2, act: (p) => S.setFlowGuard(p, null), prepare: guard, args: { hold_override: "flow_guard" } });
  assert.deepEqual([sim.sent.length, pos.closed, dropped.length], [2, false, 1]); assert.match(res.error, /2 of 3 .*operator stopped/);
  pos.closed = true;
  // During the last one it lands: closed, and nothing claims otherwise.
  [sim, pos, res] = await run({ during: 3 });
  assert.deepEqual([res.success, pos.closed, sim.sent.length], [true, true, 3]);
  // The merged close did not land and HOLD came meanwhile: the separate ones are not sent.
  config.tx.closeWideInOneTx = true;
  [sim, pos, res] = await run({ during: 1, send: [withSigs(Object.assign(new Error("block height exceeded"), { name: "TransactionExpiredBlockheightExceededError" }))] });
  config.tx.closeWideInOneTx = false;
  assert.deepEqual([res.success, sim.sent.length, dropped.length], [false, 1, 0]);
  pos.closed = true;
  S.setCloseDroppedNotifier(null);
});

test("an operator close that takes over a flow-guard close is stopped by HOLD only, not by the guard", async () => {
  const dropped = [];
  S.setCloseDroppedNotifier((d) => dropped.push(d));
  const during = (n, sim, act) => { const real = globalThis.__WC.sendAndConfirmWithRetry; globalThis.__WC.sendAndConfirmWithRetry = async (...a) => { if (sim.sent.length === n) act(); return real(...a); }; };
  const half = async () => {
    const sim = createPosition(bot, { lower: 0, upper: 279, send: ["ok", expired] });
    const pos = S.getTrackedPosition(sim.position);
    S.setPositionHold(sim.position, true, "operator");
    pos.hold_set_at = new Date(Date.now() - 60_000).toISOString();
    pos.flow_guard = { armed_at: pos.hold_set_at, confirmed_at: new Date().toISOString() };
    await close(sim, { hold_override: "flow_guard" });
    assert.equal(pos.close_in_progress.authority, "flow_guard");
    dropped.length = 0;
    return [sim, pos, () => S.setFlowGuard(sim.position, null)];
  };
  const operator = (sim) => close(sim, { reason: "operator close" }, { operatorOverride: true });
  // Disarmed before; during; during, with the poller looking for revoked markers as well.
  for (const kind of ["before", "during", "poller"]) {
    const [sim, pos, disarm] = await half();
    if (kind === "before") disarm();
    else during(3, sim, () => { disarm(); if (kind === "poller") assert.equal(S.dropRevokedCloseResume(sim.position, false), false); });
    const res = await operator(sim);
    assert.deepEqual([kind, res.success, pos.closed, sim.sent.length, dropped.length], [kind, true, true, 5, 0], res.error);
  }
  // A HOLD set after the operator's close began does stop it.
  let [sim, pos] = await half();
  during(2, sim, () => S.setPositionHold(sim.position, true, "stop"));
  const res = await operator(sim);
  assert.deepEqual([res.success, pos.closed, sim.sent.length, dropped.length], [false, false, 3, 1]);
  pos.closed = true;
  // It fails half-way: the rest is the operator's close, also for the resume and the HOLD guards.
  [sim, pos] = await half();
  during(3, sim, () => { S.setFlowGuard(sim.position, null); throw expired; });
  assert.equal((await operator(sim)).success, false);
  assert.equal(S.dropRevokedCloseResume(sim.position, false), false);
  globalThis.__WC.sendAndConfirmWithRetry = ((real) => async (...a) => { try { return await real(...a); } catch { return real(...a); } })(globalThis.__WC.sendAndConfirmWithRetry);
  S.noteCloseResumeAttempt(sim.position);
  assert.equal(holdOverrideActive(pos, { flowGuardMode: "off" }, "close_resume"), true);
  pos.closed = true;
  // The resume of the guard's own close is still stopped by the disarm.
  [sim, pos] = await half();
  during(2, sim, () => S.setFlowGuard(sim.position, null));
  assert.equal((await resume(sim)).success, false);
  assert.deepEqual([sim.sent.length, pos.closed, dropped.length], [3, false, 1]);
  pos.closed = true;
  S.setCloseDroppedNotifier(null);
});

test("merged flow-guard close did not land and the guard was disarmed meanwhile: no separate transaction", async () => {
  config.tx.closeWideInOneTx = true;
  const sim = createPosition(bot, { lower: 0, upper: 209, send: [withSigs(Object.assign(new Error("block height exceeded"), { name: "TransactionExpiredBlockheightExceededError" }))] });
  const pos = S.getTrackedPosition(sim.position);
  S.setPositionHold(sim.position, true, "operator");
  pos.hold_set_at = new Date(Date.now() - 60_000).toISOString();
  pos.flow_guard = { armed_at: pos.hold_set_at, confirmed_at: new Date().toISOString() };
  const real = globalThis.__WC.sendAndConfirmWithRetry;
  globalThis.__WC.sendAndConfirmWithRetry = async (...a) => { if (!sim.sent.length) S.setFlowGuard(sim.position, null); return real(...a); };
  const res = await close(sim, { hold_override: "flow_guard" });
  config.tx.closeWideInOneTx = false;
  assert.equal(sim.sent.length, 1); assert.match(res.error, /the operator stopped the close before any of it landed/);
  pos.closed = true;
});

test("HOLD set while a close of up to 70 bins is being prepared: its one transaction is sent, as before", async () => {
  const sim = createPosition(bot, { lower: 0, upper: 69 });
  const real = globalThis.__WC.getPool;
  globalThis.__WC.getPool = async (...a) => { S.setPositionHold(sim.position, true, "late"); return real(...a); };
  assert.equal((await close(sim)).success, true);
  assert.equal(sim.sent.length, 1);
});

test("bookkeeping fails after the whole close landed, or the position is untracked: the plain error", async () => {
  const sim = createPosition(bot, { lower: 0, upper: 139 });
  const pos = S.getTrackedPosition(sim.position);
  Object.defineProperty(pos, "deployed_at", { configurable: true, enumerable: false, get() { if (pos.closed) throw new Error("bookkeeping"); return new Date().toISOString(); } });
  const res = await close(sim);
  Object.defineProperty(pos, "deployed_at", { value: new Date().toISOString(), enumerable: true, writable: true, configurable: true });
  assert.deepEqual([res.success, res.error, pos.closed, sim.sent.length], [false, "bookkeeping", true, 2]);
  const lost = createPosition(bot, { lower: 0, upper: 139, send: ["ok", expired], track: false });
  seed({ position: lost.position, pool: POOL });
  assert.equal((await close(lost)).error, expired.message); assert.equal(lost.sent.length, 2);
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
  // Landed, but the account still reads as open: nothing is half-finished.
  const open = createPosition(bot, { lower: 0, upper: 69 });
  open.conn.getAccountInfo = async () => ({ data: Buffer.from("still there") });
  const res = await close(open);
  assert.deepEqual([res.success, res.status, open.sent.length], [false, "close_unconfirmed", 1]);
  assert.equal(S.getTrackedPosition(open.position).close_in_progress ?? null, null);
  S.getTrackedPosition(open.position).closed = true;
});

test("the marker is written after every transaction but the last", async () => {
  const seen = [];
  const io = { sendOne: async (t) => { seen.push(t); }, notLanded: async () => ({ proven: false }), onPartial: (k, n) => seen.push(`${k}/${n}`) };
  await R.runCloseTxs({ ...io, txs: ["a", "b", "c"] });
  await R.runCloseTxs({ ...io, txs: ["only"] });
  await R.runCloseTxs({ ...io, txs: ["x", "y"], merged: "one" });
  assert.deepEqual(seen, ["a", "1/3", "b", "2/3", "c", "only", "one"]);
});

test("a close that keeps failing: told after 10 tries or 30 minutes, then at most hourly, with the error class only", () => {
  const start = Date.UTC(2026, 11, 28);
  const m = (o) => ({ reason: REASON, started_at: new Date(start).toISOString(), attempts: 3, alerted_at: null, ...o });
  const f = (marker, min, text = "429 https://rpc.example/?key=abc") => R.closeResumeFailed(marker, text, start + min * 60_000);
  assert.equal(f(m(), 5).alert, false);
  const ten = f(m({ attempts: 10 }), 5);
  assert.deepEqual([ten.alert, ten.marker.last_error], [true, "RPC rate limit"]);
  assert.equal(f(m(), 30).alert, true);
  assert.deepEqual([64, 65].map((t) => f(ten.marker, t).alert), [false, true]);
  assert.deepEqual(["Transaction s1 was sent but its outcome is unknown", "Signature x has expired: block height exceeded.", "fetch failed", "Close txs sent but position account still exists on-chain", "odd"].map(R.closeErrorClass),
    ["transaction outcome unknown", "transaction expired", "RPC or network error", "account still open after the close", "other error"]);
});

test("flow guard: disarmed or switched off after transaction 1, its close of a held position stops; other closes go on", async () => {
  const dropped = [];
  S.setCloseDroppedNotifier((d) => dropped.push(d));
  const half = async (authority, held) => {
    const sim = createPosition(bot, { lower: 0, upper: 139, send: ["ok", expired] });
    const pos = S.getTrackedPosition(sim.position);
    if (held) { S.setPositionHold(sim.position, true, "operator"); pos.hold_set_at = new Date(Date.now() - 60_000).toISOString(); }
    pos.flow_guard = { armed_at: new Date().toISOString(), confirmed_at: new Date().toISOString() };
    await close(sim, authority ? { hold_override: authority } : {}, authority ? undefined : { operatorOverride: true });
    assert.equal(pos.close_in_progress.authority, authority);
    return [sim, pos];
  };
  for (const [stop, armed] of [[(pos) => S.setFlowGuard(pos.position, null), true], [() => {}, false]]) {
    const [, pos] = await half("flow_guard", true);
    assert.equal(S.dropRevokedCloseResume(pos.position, true), false, "still armed");
    stop(pos);
    assert.equal(S.dropRevokedCloseResume(pos.position, armed), true);
    assert.equal(pos.close_in_progress, null);
    assert.match(dropped.pop().why, /flow guard/);
    pos.closed = true;
  }
  const [sim, pos] = await half("flow_guard", true);
  S.noteCloseResumeAttempt(sim.position);
  assert.equal(holdOverrideActive(pos, { flowGuardMode: "off" }, "close_resume"), false, "the guards refuse it as well");
  assert.equal(holdOverrideActive(pos, {}, "close_resume"), true);
  pos.closed = true;
  for (const [authority, held] of [[null, true], ["flow_guard", false]]) {
    const [, p] = await half(authority, held);
    p.flow_guard = null;
    assert.equal(S.dropRevokedCloseResume(p.position, false), false);
    p.closed = true;
  }
  const [h] = await half(null, true);
  S.setPositionHold(h.position, true, "stop");
  assert.deepEqual([dropped.length, dropped[0].landed, dropped[0].total], [1, 1, 2]);
  S.setCloseDroppedNotifier(null);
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
  web3, BN, user: bot.wallet.publicKey, fromBins: from, toBins: to, timeouts: [50, 20],
  pool: { rebalancePosition: async () => ({ initBinArrayInstructions: [], rebalancePositionInstruction: [web3.ComputeBudgetProgram.setComputeUnitLimit({ units: 7 })] }) },
  resp: { simulationResult: { amountXDeposited: new BN(x), amountYDeposited: new BN(y) } },
  connection: { getLatestBlockhash: async () => ({ blockhash: "11111111111111111111111111111111" }), simulateTransaction: async () => { if (value instanceof Error) throw value; if (value === "hang") return new Promise(() => {}); return { value }; } },
});

test("straddle compute: both stages within 1.2M, stage C from stage A, the model without a simulation", async () => {
  const ok = async (...a) => { const r = await units(...a); return [r.ok, r.source, r.stageA, r.stageC]; };
  assert.deepEqual(await units({ unitsConsumed: 1 }, { from: 90, to: 70 }), { ok: true, skipped: true });
  assert.deepEqual(await ok({ err: null, unitsConsumed: 1_196_637 }), [true, "simulated", 1_196_637, 1_196_637]);
  assert.deepEqual(await ok({ err: null, unitsConsumed: 1_253_614 }), [false, "simulated", 1_253_614, 1_253_614]);
  assert.deepEqual(await ok({ err: null, unitsConsumed: 935_438 }, { x: 0 }), [true, "simulated", 935_438, 1_140_000], "only SOL at stage A: C costs more, at most the model");
  assert.equal((await units({ err: null, unitsConsumed: 700_000 }, { from: 70, to: 120 })).stageC, 959_375, "the bins the account grew by");
  assert.equal((await ok({ err: { InstructionError: [2, "ProgramFailedToComplete"] }, unitsConsumed: 1_400_000 }))[0], false);
  for (const v of [new Error("429 https://rpc.example/?key=abc"), "hang", { err: { InstructionError: [1, { Custom: 6004 }] }, unitsConsumed: 40_000 }, { err: null }]) {
    const r = await units(v);
    assert.deepEqual([r.ok, r.source, r.unavailable, r.stageA], [true, "model", true, 1_140_000]); assert.doesNotMatch(r.why, /key=/);
    assert.equal((await units(v, { from: 150, to: 150 })).ok, false);
  }
});

test("straddle compute: a shrinking account is judged by the bins stage C touches; the model never passes what a simulation inside it refuses", async () => {
  const shrink = await units({ err: null, unitsConsumed: 950_000 }, { from: 150, to: 70, x: 0 });
  assert.deepEqual([shrink.ok, shrink.stageC], [true, W.rebalanceUnitsModel(70, 70)]);
  // A pool dearer than the model for stage A is dearer for stage C too.
  const dear = await units({ err: null, unitsConsumed: Math.round(W.rebalanceUnitsModel(110, 95) * 1.05) }, { from: 110, to: 95, x: 0 });
  assert.equal(dear.stageC, Math.round(W.rebalanceUnitsModel(95, 95) * dear.stageA / W.rebalanceUnitsModel(110, 95)));
  for (let from = 70; from <= 161; from += 7) for (let to = 20; to <= 120; to += 10) for (const share of [0.6, 0.8, 1]) for (const x of [0, 1]) {
    const model = await units(new Error("down"), { from, to, x });
    if (model.skipped || !model.ok) continue;
    const sim = await units({ err: null, unitsConsumed: Math.floor(W.rebalanceUnitsModel(from, to) * share) }, { from, to, x });
    assert.equal(sim.ok, true, `${from} → ${to}, ${share}: the model passes it, the simulation must too`);
  }
});

test("straddle compute: the same width with one-sided stage A must also fit the 1.4M maximum at the measured factor", async () => {
  const at = async (cu, o) => (await units({ err: null, unitsConsumed: cu }, { x: 0, ...o })).ok;
  assert.deepEqual([await at(1_076_000), await at(1_085_000), await at(1_076_000, { from: 126, to: 120 }), await at(1_190_000, { from: 126, to: 120 })], [true, false, true, true]);
  assert.equal(await at(1_190_000, { x: 1 }), true, "both sides measured: nothing to add");
  assert.match((await units({ err: null, unitsConsumed: 1_150_000 }, { x: 0 })).why, /at worst 1495k of 1400k/);
});

test("straddle compute: one more try after a hiccup", async () => {
  let n = 0;
  const r = await W.straddleUnitsCheck({ web3, BN, user: bot.wallet.publicKey, fromBins: 100, toBins: 100, resp: {}, pool: { rebalancePosition: async () => ({ initBinArrayInstructions: [], rebalancePositionInstruction: [] }) },
    connection: { getLatestBlockhash: async () => ({ blockhash: "11111111111111111111111111111111" }), simulateTransaction: async () => { if (!n++) throw new Error("429"); return { value: { err: null, unitsConsumed: 800_000 } }; } } });
  assert.deepEqual([n, r.source, r.unavailable, r.stageA], [2, "simulated", false, 800_000]); assert.doesNotMatch(r.why, /429/);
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
  const src = indexSource();
  const poll = src.slice(src.indexOf("_pollGap.noteRead(pollReadStartedAt)"));
  assert.match(poll, /resumeCloses = true;[^\n]*\n\s+if \(!result\.positions\.length\) return;/, "also when nothing was read");
  assert.match(poll, /\} finally \{\n(?:\s+\/\/[^\n]*\n)+\s+if \(resumeCloses\) await finishHalfClosed\(\)\.catch\([^\n]*\n[\s\S]{0,200}_pnlPollBusy = false;/, "last in the tick");
  assert.equal(src.split("finishHalfClosed(").length, 3, "nowhere else");
  assert.match(poll, /const heldRow = getTrackedPosition\(p\.position\);\n\s+if \(heldRow\?\.close_in_progress\) continue;/);
  const mgmt = src.slice(src.indexOf("startTvlLiquidityRefCaptures(positionData);"));
  assert.ok(mgmt.indexOf("takeCloseResume([heldRow])") < mgmt.indexOf("await checkTvlFloorExit("));
  assert.match(mgmt, /if \(tracked\?\.close_in_progress\) \{\n\s+actionMap\.set\(p\.position, \{ action: "STAY"/);
  assert.match(src, /setCloseDroppedNotifier\(/);
  assert.match(src, /dueCloseResume\(open, \{ inFlight: isPositionCloseInFlight, retryAt: /);
});
