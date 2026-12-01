// Efficiency review S3 (2026-12-01): with management.exitSwapEarly the after-close exit swap starts
// as soon as the close is confirmed and the position account verified closed — before the
// closed-PnL polling and the performance record — and its outcome is still applied after the
// record exists. Key off: today's sequence, pinned here step by step.
//
// closePosition itself cannot run without the chain (SDK pool, wallet, sends), so the tests drive
// the REAL executor (executeTool → close_position → the after-close swap handling, recordExitSwapOutcome
// on the real lessons store) with a fake close_position tool that runs the REAL post-landing
// skeleton closePosition uses (runPostLanding / settleSleepMs / closedPnlHoldMs, exit-swap-early.js)
// and the REAL swapBaseToSolWithRetry with fake chain deps. A source check pins that tools/dlmm.js
// wires the same skeleton the same way.
process.env.PERSIST_BACKEND = "json";
delete process.env.DRY_RUN;
delete process.env.WALLET_PRIVATE_KEY; // the rent reclaim after a swap fails at getWallet(), before any RPC
delete process.env.TELEGRAM_BOT_TOKEN;
delete process.env.TELEGRAM_CHAT_ID;

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

if (!process.env.MERIDIAN_DATA_DIR) process.env.MERIDIAN_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "meridian-test-"));
globalThis.fetch = async () => { throw new Error("no network in tests"); };

const unhandled = [];
process.on("unhandledRejection", (e) => unhandled.push(e));

const { config } = await import("../config.js");
const E = await import("../exit-swap-early.js");
const X = await import("../tools/executor.js");
const { recordPerformance, getAllPerformance } = await import("../lessons.js");
const { getDeferredExitSwaps, clearDeferredExitSwap } = await import("../state.js");
const { activitiesInFlight, txInFlight } = await import("../tx-activity.js");

const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const read = (rel) => fs.readFileSync(path.join(REPO, rel), "utf8");
const SOL = "So11111111111111111111111111111111111111112";
const MINT = "FAKEmint1111111111111111111111111111111111pump".slice(0, 44);
const POOL = "FAKEpool11111111111111111111111111111111111";
const tick = () => new Promise((r) => setImmediate(r));
let seq = 0;
const newPosition = () => `S3pos${Date.now()}x${seq++}`.padEnd(44, "1").slice(0, 44);
const recordOf = (position) => getAllPerformance().filter((r) => r.position === position);

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

/**
 * A close_position tool that behaves like closePosition after its transactions landed: the real
 * skeleton (exit-swap-early.js) with traced fake steps, then the bookkeeping (closed-PnL polls, the
 * REAL recordPerformance), then the result with the same hint fields closePosition returns.
 */
const BASELINE = { exit_mcap: 123456, exit_tvl: 78900, exit_volume: 4321 };
function fakeClose({ trace, position, slot = 4242, expected = 1000, refPrice = 0.001, verified = true, polls = 2, perfThrows = false, onReturn = null, isUrgent = false, cache = null, preCloseRow = null, resultExtra = null, baselineCalls = null }) {
  const hint = {
    position, pool: POOL, pool_name: "FAKE-SOL", base_mint: MINT, exit_ref_price_sol: refPrice,
    expected_base_tokens: expected, expected_base_source: expected == null ? null : "position_account", close_slot: slot,
  };
  return async (args) => {
    trace.push("success");
    const successAtMs = Date.now();
    const exitSwapEarly = E.exitSwapEarlyEnabled(config.management);
    const isManual = args._operator_override === true;
    // The same gating closePosition does (pinned against tools/dlmm.js by the wiring test).
    const earlyDecision = E.earlyExitSwapDecision({ exitSwapEarly, skipSwap: args.skip_swap === true, closeSlot: slot, expectedBaseTokens: hint.expected_base_tokens, refPriceSol: hint.exit_ref_price_sol });
    if (exitSwapEarly && !args.skip_swap && typeof args.on_close_landed === "function" && !earlyDecision.early) {
      trace.push(`declined:${E.earlyDeclinedLine("FAKE-SOL", earlyDecision.why)}`);
    }
    const settleMs = E.settleSleepMs({ exitSwapEarly, skipSwap: args.skip_swap === true, isManual, closeSlot: slot, expectedBaseTokens: hint.expected_base_tokens, refPriceSol: hint.exit_ref_price_sol });
    // closePosition's exit-market baseline read (S-C): one request; the value goes on the record.
    const fetchExitMarket = async () => { trace.push("baselineRequest"); baselineCalls?.push(Date.now()); await tick(); return { ...BASELINE }; };
    const landed = await E.runPostLanding({
      sleepMs: settleMs,
      sleep: async (ms) => { trace.push(`sleep:${ms}`); },
      afterSleep: () => { trace.push("afterSleep"); },
      verifyClosed: async () => { trace.push("verify"); return verified; },
      onUnconfirmed: () => ({ success: false, status: "close_unconfirmed", error: "Close txs sent but position account still exists on-chain — verify/retry", position }),
      markClosed: () => { trace.push("recordClose"); },
      startBaseline: fetchExitMarket,
      beforeExitSwap: () => preCloseRow || cache?.positions?.find((p) => p.position === position) || null,
      startExitSwap: (earlyDecision.early && typeof args.on_close_landed === "function")
        ? () => args.on_close_landed({ ...hint })
        : null,
      label: "FAKE-SOL",
    });
    if (!landed.proceed) return landed.result;
    // closePosition's cache fallback reads this row (S2) — recorded for the tests.
    Object.defineProperty(trace, "fallbackRow", { enumerable: false, configurable: true, writable: true, value: E.cacheFallbackRow({ snapshot: landed.snapshot, preCloseCachedPos: preCloseRow, liveRow: () => cache?.positions?.find((p) => p.position === position) }) });
    const hold = E.closedPnlHoldMs({ sleptMs: settleMs, skipSwap: args.skip_swap === true, isManual, successAtMs, nowMs: Date.now() });
    if (hold > 0) trace.push("closedPnlHold");
    for (let i = 1; i <= (isUrgent ? 1 : polls); i++) {
      trace.push(`closedPnlPoll${i}`);
      await tick(); await tick();
    }
    const exitMarket = landed.baseline ? await landed.baseline : await fetchExitMarket();
    if (perfThrows) {
      trace.push("recordPerformanceThrew");
      return { success: false, error: "simulated: recordPerformance threw" };
    }
    await recordPerformance({
      position, pool: POOL, pool_name: "FAKE-SOL", base_mint: MINT, strategy: "spot", amount_sol: 0.5,
      initial_value_usd: 0.5, final_value_usd: 0.505, fees_earned_usd: 0.001, minutes_held: 30, minutes_in_range: 30,
      close_reason: "Trailing TP: test", pnl_sol: 0.006, pnl_pct: 1.2,
      ...exitMarket, ...(landed.exit_swap_started === true ? { exit_swap_early: true } : {}),
    });
    trace.push("recordPerformance");
    assert.equal(recordOf(position).at(-1)?.exit_swap, undefined, "the record exists without the swap outcome yet");
    onReturn?.();
    trace.push("closeReturned");
    const out = {
      success: true, position, pool: POOL, pool_name: "FAKE-SOL", close_txs: ["CLOSETX"], txs: ["CLOSETX"],
      pnl_sol: 0.006, pnl_pct: 1.2, deployed_sol: 0.5, reason: args.reason, base_mint: MINT,
      asset_mints: [MINT, SOL], exit_ref_price_sol: 0.001,
      expected_base_tokens: hint.expected_base_tokens, expected_base_source: hint.expected_base_source, close_slot: slot,
      ...(landed.exit_swap_started === true ? { exit_swap_early: true } : {}),
    };
    resultExtra?.(out);
    return out;
  };
}

/** The real swapBaseToSolWithRetry with fake chain deps; traces start/end and the arguments it got. */
function fakeSwap({ trace, calls, gate = null, swapToken = null, quoteOutLamports = null, throwNow = null, onEnd = null, onWalletRead = null }) {
  return async (mint, label, opts) => {
    trace.push("swapStart");
    calls.push({ mint, label, opts: { ...opts } });
    if (throwNow) throw throwNow;
    let sold = false;
    const deps = {
      readWalletMintBalance: async () => ({ balance: sold ? 0 : 1000, slot: 5000 }),
      getWalletBalances: async () => (onWalletRead?.(), { sol_price: 150, tokens: sold ? [] : [{ mint, symbol: "FAKE", balance: 1000, usd: quoteOutLamports != null ? 20 : 30 }] }),
      getSwapQuote: async () => ({ out_amount: quoteOutLamports ?? 200_000_000 }),
      swapToken: async (a) => {
        if (gate) await gate;
        const r = swapToken ? await swapToken(a) : { success: true, tx: "SWAPTX", amount_out: 200_000_000, amount_out_landed: 199_800_000, amount_out_source: "tx_meta", gas_cost_sol: 0.00001 };
        if (r?.success !== false && r?.tx) sold = true;
        return r;
      },
      sleep: async () => {},
      sendHTML: async () => { trace.push("telegramRemainder"); },
      now: () => Date.now(),
    };
    const out = await X.swapBaseToSolWithRetry(mint, label, { ...opts, deps });
    trace.push("swapEnd");
    onEnd?.();
    return out;
  };
}

async function runClose({ early, closeOpts = {}, swapOpts = {}, args = {}, opts = {} }) {
  const trace = [];
  const calls = [];
  const position = closeOpts.position || newPosition();
  const prev = config.management.exitSwapEarly;
  config.management.exitSwapEarly = early;
  const restoreTool = X._setToolForTests("close_position", fakeClose({ ...closeOpts, trace, position }));
  const restoreSwap = X._setAfterCloseSwapForTests(fakeSwap({ trace, calls, ...swapOpts }));
  try {
    const result = await X.executeTool("close_position", { position_address: position, reason: "Trailing TP: test", ...args }, opts);
    trace.push("toolReturned");
    return { result, trace, calls, position };
  } finally {
    restoreTool(); restoreSwap();
    config.management.exitSwapEarly = prev;
  }
}

// ── the key and the pure helpers ──────────────────────────────────────────────────────────────

test("ships off; only a literal true turns it on; it is not an update_config key", () => {
  assert.equal(config.management.exitSwapEarly, false);
  for (const v of [undefined, null, "true", 1, {}, "on"]) assert.equal(E.exitSwapEarlyEnabled({ exitSwapEarly: v }), false, String(v));
  assert.equal(E.exitSwapEarlyEnabled({ exitSwapEarly: true }), true);
  assert.equal(E.exitSwapEarlyEnabled(null), false);
  assert.match(read("config.js"), /exitSwapEarly:\s+u\.exitSwapEarly\s+\?\? false,/);
  assert.doesNotMatch(read("tools/executor.js"), /exitSwapEarly: \["management"/);
});

test("settle sleep: today 2 s on automatic swapping closes; with the key skipped only when the close slot AND the expected tokens are known", () => {
  const off = (o) => E.settleSleepMs({ exitSwapEarly: false, ...o });
  assert.equal(off({ closeSlot: 123, expectedBaseTokens: 1000 }), 2000);
  assert.equal(off({ closeSlot: null }), 2000);
  assert.equal(off({ skipSwap: true, closeSlot: 123 }), 0);
  assert.equal(off({ isManual: true, closeSlot: 123 }), 0);
  const on = (o) => E.settleSleepMs({ exitSwapEarly: true, ...o });
  assert.equal(on({ closeSlot: 123, expectedBaseTokens: 1000 }), 0);
  // S-B: an expectation of 0 (or dust) is declined — the swap would make one slot-guarded read and
  // fall back to the pooled read on a refusal — so the 2 s stay.
  assert.equal(on({ closeSlot: 123, expectedBaseTokens: 0 }), 2000, "an expectation of 0 keeps the sleep");
  assert.equal(on({ closeSlot: 123, expectedBaseTokens: 0.1, refPriceSol: 0.001 }), 2000, "dust keeps the sleep");
  assert.equal(on({ closeSlot: 123, expectedBaseTokens: 1000, refPriceSol: 0.001 }), 0);
  // M1: without an expectation the swap's read is the pooled one (no minContextSlot) — keep the sleep.
  for (const t of [null, undefined, NaN, "x"]) assert.equal(on({ closeSlot: 123, expectedBaseTokens: t }), 2000, `expected ${String(t)}`);
  for (const s of [null, undefined, 0, -1, NaN, "123"]) assert.equal(on({ closeSlot: s, expectedBaseTokens: 1000 }), 2000, String(s));
  assert.equal(on({ isManual: true, closeSlot: null }), 0);
});

test("earlyExitSwapDecision: early only with the key, a swap, a known slot and a known expectation; says what is missing", () => {
  const d = (o) => E.earlyExitSwapDecision({ exitSwapEarly: true, closeSlot: 7, expectedBaseTokens: 10, ...o });
  assert.deepEqual(d({}), { early: true, why: null });
  assert.deepEqual(d({ exitSwapEarly: false }), { early: false, why: null });
  assert.deepEqual(d({ skipSwap: true }), { early: false, why: null });
  assert.deepEqual(d({ closeSlot: null }), { early: false, why: "close slot unknown" });
  assert.deepEqual(d({ expectedBaseTokens: null }), { early: false, why: "expected tokens unknown" });
  assert.deepEqual(d({ closeSlot: 0, expectedBaseTokens: undefined }), { early: false, why: "close slot and expected tokens unknown" });
  assert.equal(E.earlyDeclinedLine("FAKE-SOL", "expected tokens unknown"),
    "[EXIT_SWAP_EARLY] FAKE-SOL: not started early — expected tokens unknown; swapping after the bookkeeping as before");
});

test("closed-PnL hold: 0 with the key off; the rest of the 2 s since the landing when the sleep was skipped", () => {
  const t0 = 1_000_000;
  assert.equal(E.closedPnlHoldMs({ sleptMs: 2000, successAtMs: t0, nowMs: t0 + 2300 }), 0);
  assert.equal(E.closedPnlHoldMs({ sleptMs: 0, skipSwap: true, successAtMs: t0, nowMs: t0 }), 0);
  assert.equal(E.closedPnlHoldMs({ sleptMs: 0, isManual: true, successAtMs: t0, nowMs: t0 }), 0);
  assert.equal(E.closedPnlHoldMs({ sleptMs: 0, successAtMs: t0, nowMs: t0 + 300 }), 1700);
  assert.equal(E.closedPnlHoldMs({ sleptMs: 0, successAtMs: t0, nowMs: t0 + 2500 }), 0);
  assert.equal(E.closedPnlHoldMs({ sleptMs: 0, successAtMs: null, nowMs: t0 }), 2000);
  // Key-off arithmetic: every case where today's code sleeps gives sleptMs = 2000 → never a hold.
  for (const skipSwap of [false, true]) for (const isManual of [false, true]) {
    const slept = E.settleSleepMs({ exitSwapEarly: false, skipSwap, isManual, closeSlot: 7 });
    assert.equal(E.closedPnlHoldMs({ sleptMs: slept, skipSwap, isManual, successAtMs: t0, nowMs: t0 }), 0);
  }
});

test("runPostLanding: the exit swap is started once, after the verification and recordClose, never awaited; a throw in it does not fail the close", async () => {
  const trace = [];
  const logs = [];
  let release;
  const out = await E.runPostLanding({
    sleepMs: 0, sleep: async () => trace.push("sleep"), afterSleep: () => trace.push("afterSleep"),
    verifyClosed: async () => { trace.push("verify"); return true; },
    onUnconfirmed: () => assert.fail("not unconfirmed"),
    markClosed: () => trace.push("recordClose"),
    startExitSwap: () => { trace.push("swapStart"); return new Promise((r) => { release = r; }); },
    log: (c, m) => logs.push(m), label: "P",
  });
  assert.deepEqual(trace, ["afterSleep", "verify", "recordClose", "swapStart"]);
  assert.deepEqual(out, { proceed: true, exit_swap_started: true, snapshot: null, baseline: null });
  release();
  assert.match(logs.join("\n"), /\[EXIT_SWAP_EARLY\] P: close landed and the account is verified closed — exit swap started before the closed-PnL record/);

  const t2 = [];
  const out2 = await E.runPostLanding({
    sleepMs: 2000, sleep: async (ms) => t2.push(`sleep:${ms}`), verifyClosed: async () => true,
    markClosed: () => t2.push("recordClose"),
    startExitSwap: () => { throw new Error("boom"); }, log: (c, m) => logs.push(m), label: "P",
  });
  assert.deepEqual(t2, ["sleep:2000", "recordClose"]);
  assert.deepEqual(out2, { proceed: true, exit_swap_started: false, snapshot: null, baseline: null });
  assert.match(logs.at(-1), /could not start the exit swap early \(boom\)/);

  // beforeExitSwap runs right before the start and only when there is a swap to start.
  const t4 = [];
  const out4 = await E.runPostLanding({
    verifyClosed: async () => true, markClosed: () => t4.push("recordClose"),
    beforeExitSwap: () => { t4.push("snapshot"); return { row: 1 }; }, startExitSwap: () => t4.push("swapStart"),
  });
  assert.deepEqual(t4, ["recordClose", "snapshot", "swapStart"]);
  assert.deepEqual(out4.snapshot, { row: 1 });
  const out5 = await E.runPostLanding({ verifyClosed: async () => true, beforeExitSwap: () => assert.fail("no swap to start"), startBaseline: () => assert.fail("no early baseline without an early swap"), startExitSwap: null });
  assert.equal(out5.snapshot, null);
  assert.equal(out5.baseline, null);

  // S-C: the baseline read starts before the snapshot and the swap; its promise is handed back
  // unawaited (the swap is not delayed by it), with a no-op catch so a rejection is never unhandled.
  const t6 = [];
  const gate6 = deferred();
  const out6 = await E.runPostLanding({
    verifyClosed: async () => true, markClosed: () => t6.push("recordClose"),
    startBaseline: () => { t6.push("baselineRequest"); return gate6.promise; },
    beforeExitSwap: () => { t6.push("snapshot"); return null; }, startExitSwap: () => t6.push("swapStart"),
  });
  assert.deepEqual(t6, ["recordClose", "baselineRequest", "snapshot", "swapStart"]);
  assert.equal(out6.baseline, gate6.promise, "the same promise, not awaited");
  gate6.resolve({ exit_mcap: 1 });
  assert.deepEqual(await out6.baseline, { exit_mcap: 1 });
  const out7 = await E.runPostLanding({ verifyClosed: async () => true, startBaseline: () => Promise.reject(new Error("pool api down")), startExitSwap: () => {} });
  await tick();
  await assert.rejects(out7.baseline, /pool api down/);
  // A start that throws synchronously: logged, no baseline (read after the bookkeeping as before); the swap still starts.
  const l8 = [];
  const out8 = await E.runPostLanding({ verifyClosed: async () => true, startBaseline: () => { throw new Error("sync"); }, startExitSwap: () => {}, log: (c, m) => l8.push(m), label: "P" });
  assert.equal(out8.baseline, null);
  assert.equal(out8.exit_swap_started, true);
  assert.match(l8[0], /could not start the exit-market baseline read early \(sync\)/);
  // The swap fails to start after the baseline started: the baseline is still handed back (one request).
  const out9 = await E.runPostLanding({ verifyClosed: async () => true, startBaseline: async () => ({ exit_mcap: 2 }), startExitSwap: () => { throw new Error("boom"); } });
  assert.equal(out9.exit_swap_started, false);
  assert.deepEqual(await out9.baseline, { exit_mcap: 2 });

  // Not verified closed: the swap is not started; a throw of the verification propagates (as before).
  const t3 = [];
  const out3 = await E.runPostLanding({
    verifyClosed: async () => false, onUnconfirmed: () => ({ status: "close_unconfirmed" }),
    markClosed: () => t3.push("recordClose"), startExitSwap: () => t3.push("swapStart"),
  });
  assert.deepEqual(out3, { proceed: false, result: { status: "close_unconfirmed" } });
  assert.deepEqual(t3, []);
  await assert.rejects(E.runPostLanding({ verifyClosed: async () => { throw new Error("rpc"); }, startExitSwap: () => assert.fail() }), /rpc/);
});

test("createEarlyExitSwap: started at most once; never rejects; taken once; drain only what nobody took", async () => {
  let runs = 0;
  const h = E.createEarlyExitSwap(async () => { runs++; return { swapped: true }; });
  assert.equal(h.started(), false);
  assert.equal(h.take(), null);
  const p1 = h.start({}); const p2 = h.start({});
  assert.equal(p1, p2);
  assert.equal(runs, 1);
  const s = await h.take();
  assert.deepEqual(s, { ok: true, value: { swapped: true } });
  assert.equal(h.take(), null, "taken once");
  assert.equal(await h.drain(), null, "nothing left to drain");

  const err = new Error("jupiter down");
  const bad = E.createEarlyExitSwap(() => { throw err; }); // a synchronous throw
  const sb = await bad.start({});
  assert.deepEqual(sb, { ok: false, error: err });
  assert.throws(() => E.unwrapSettled(sb), (e) => e === err, "the same throw comes back");
  const logs = [];
  const late = E.createEarlyExitSwap(async () => { throw err; });
  late.start({});
  const d = await late.drain((c, m) => logs.push(m), "close_position X");
  assert.equal(d.ok, false);
  assert.match(logs[0], /close did not report success, and its early exit swap failed: jupiter down/);
  await tick();
  assert.equal(unhandled.length, 0);
});

// ── order of the observable steps, through the real executor ─────────────────────────────────

test("key off: today's order — sleep, verification, recordClose, closed-PnL polls, record, return, then the swap; outcome on the record", async () => {
  const { result, trace, position } = await runClose({ early: false });
  assert.deepEqual(trace, [
    "success", "sleep:2000", "afterSleep", "verify", "recordClose", "closedPnlPoll1", "closedPnlPoll2",
    "baselineRequest", "recordPerformance", "closeReturned", "swapStart", "swapEnd", "toolReturned",
  ]);
  assert.equal(result.exit_swap_early, undefined, "key off: never stamped");
  assert.equal(result.auto_swapped, true);
  assert.match(result.auto_swap_note, /already auto-swapped/);
  const rec = recordOf(position);
  assert.equal(rec.length, 1);
  assert.equal(rec[0].exit_swap?.sol_received, 0.1998);
  assert.equal(rec[0].exit_swap?.sol_received_source, "tx_meta");
  assert.equal(rec[0].exit_mcap, BASELINE.exit_mcap);
  assert.equal("exit_swap_early" in rec[0], false);
});

test("key on, swap finishes first: no sleep, swap starts right after recordClose and before the first closed-PnL poll; its outcome is held and applied once the record exists", async () => {
  let recordExistedAtSwapEnd = null;
  let position = null;
  const out = await runClose({
    early: true,
    swapOpts: { onEnd: () => { recordExistedAtSwapEnd = recordOf(position).length > 0; } },
    closeOpts: { polls: 3 },
  });
  position = out.position;
  const { trace, result } = out;
  assert.equal(trace.indexOf("sleep:2000"), -1, "no settle sleep with the slot known");
  assert.deepEqual(trace.slice(0, 6), ["success", "afterSleep", "verify", "recordClose", "baselineRequest", "swapStart"]);
  assert.ok(trace.indexOf("swapStart") < trace.indexOf("closedPnlPoll1"));
  assert.ok(trace.indexOf("closedPnlHold") > trace.indexOf("swapStart"), "the closed-PnL read still waits out the 2 s");
  assert.ok(trace.indexOf("swapEnd") < trace.indexOf("recordPerformance"), `swap finished first: ${trace.join(", ")}`);
  assert.equal(recordExistedAtSwapEnd, false, "no record when the swap ended");
  const rec = recordOf(position);
  assert.equal(rec.length, 1);
  assert.equal(rec[0].exit_swap?.sol_received, 0.1998, "applied after the record was written");
  assert.equal(result.auto_swapped, true);
  assert.equal(result.sol_received, 199_800_000);
});

test("key on, bookkeeping finishes first: the swap is still in flight when closePosition returns; the outcome is applied after", async () => {
  const gate = deferred();
  const { trace, result, position } = await runClose({
    early: true,
    swapOpts: { gate: gate.promise },
    closeOpts: { onReturn: () => gate.resolve() },
  });
  assert.ok(trace.indexOf("swapStart") < trace.indexOf("closedPnlPoll1"));
  assert.ok(trace.indexOf("closeReturned") < trace.indexOf("swapEnd"), `bookkeeping first: ${trace.join(", ")}`);
  assert.equal(recordOf(position)[0].exit_swap?.sol_received, 0.1998);
  assert.equal(result.auto_swapped, true);
});

test("the swap gets identical arguments with the key on and off", async () => {
  const off = await runClose({ early: false });
  const on = await runClose({ early: true });
  assert.equal(off.calls.length, 1);
  assert.equal(on.calls.length, 1);
  assert.deepEqual(on.calls[0], off.calls[0]);
  assert.deepEqual(off.calls[0], {
    mint: MINT, label: "after close",
    opts: { urgent: false, expectedTokens: 1000, expectedSource: "position_account", minContextSlot: 4242, refPriceSol: 0.001, checkRemainder: true, pair: "FAKE-SOL" },
  });
  const offU = await runClose({ early: false, args: { urgent: true } });
  const onU = await runClose({ early: true, args: { urgent: true } });
  assert.deepEqual(onU.calls[0], offU.calls[0]);
  assert.equal(onU.calls[0].opts.urgent, true);
});

test("tool results agree with the key on and off (what the LLM sees), apart from exit_swap_early: true when the early path started the swap", async () => {
  const strip = (r) => { const { position, exit_swap_early, ...rest } = r; return rest; };
  const off = await runClose({ early: false });
  const on = await runClose({ early: true });
  assert.deepEqual(strip(on.result), strip(off.result));
  assert.equal(on.result.exit_swap_early, true);
  assert.equal("exit_swap_early" in off.result, false);
  assert.equal(on.result.on_close_landed, undefined, "no callback leaks into the result");
  assert.equal(recordOf(on.position)[0].exit_swap_early, true, "the record carries the cohort flag");
  assert.equal("exit_swap_early" in recordOf(off.position)[0], false);
});

// ── failure matrix ───────────────────────────────────────────────────────────────────────────

test("the swap throws: the tool returns the same error with the key on and off; with the key on the close still completes its record and nothing is unhandled", async () => {
  const off = await runClose({ early: false, swapOpts: { throwNow: new Error("jupiter exploded") } });
  const on = await runClose({ early: true, swapOpts: { throwNow: new Error("jupiter exploded") } });
  assert.deepEqual(off.result, { error: "jupiter exploded", tool: "close_position" });
  assert.deepEqual(on.result, { error: "jupiter exploded", tool: "close_position" });
  assert.ok(on.trace.indexOf("swapStart") < on.trace.indexOf("recordPerformance"));
  assert.equal(recordOf(on.position).length, 1, "the close did happen and is recorded");
  assert.equal(recordOf(on.position)[0].exit_swap, undefined);
  await tick();
  assert.equal(unhandled.length, 0);
});

test("the impact guard holds the token (deferred exit swap): same note and deferral with the key on and off", async () => {
  const prev = config.management.exitSwapGuardEnabled;
  config.management.exitSwapGuardEnabled = true;
  try {
    // $20 of tokens quoted at 0.1 SOL × $150 = $15 → 25 % impact > 5 % cap.
    const off = await runClose({ early: false, swapOpts: { quoteOutLamports: 100_000_000 } });
    assert.ok(getDeferredExitSwaps()[MINT], "deferred");
    clearDeferredExitSwap(MINT);
    const on = await runClose({ early: true, swapOpts: { quoteOutLamports: 100_000_000 } });
    assert.ok(getDeferredExitSwaps()[MINT], "deferred");
    clearDeferredExitSwap(MINT);
    for (const r of [off.result, on.result]) {
      assert.equal(r.auto_swapped, false);
      assert.match(r.auto_swap_note, /Auto-swap intentionally SKIPPED: quoted price impact 25\.0% exceeds the 5% cap/);
    }
    assert.equal(recordOf(on.position)[0].exit_swap, undefined);
  } finally {
    config.management.exitSwapGuardEnabled = prev;
  }
});

test("a rate-limited swap is retried the same way with the key on and off", async () => {
  const mk = () => {
    let n = 0;
    return async () => (++n === 1
      ? { success: false, error: "429 Too Many Requests" }
      : { success: true, tx: "SWAPTX", amount_out: 200_000_000, amount_out_landed: 199_800_000, amount_out_source: "tx_meta", gas_cost_sol: 0.00001 });
  };
  const counts = [];
  for (const early of [false, true]) {
    let n = 0;
    const inner = mk();
    const out = await runClose({ early, swapOpts: { swapToken: async (a) => { n++; return inner(a); } } });
    counts.push(n);
    assert.equal(out.result.auto_swapped, true);
    assert.equal(recordOf(out.position)[0].exit_swap?.sol_received, 0.1998);
  }
  assert.deepEqual(counts, [2, 2]);
});

test("close_unconfirmed: the account still exists — the swap is never started, key on or off", async () => {
  for (const early of [false, true]) {
    const { result, trace } = await runClose({ early, closeOpts: { verified: false } });
    assert.equal(result.status, "close_unconfirmed");
    assert.equal(trace.includes("swapStart"), false, `early=${early}: ${trace.join(", ")}`);
    assert.equal(trace.includes("recordClose"), false);
  }
});

test("the record write fails after the early swap started: the tool waits for the swap (activity held) and logs it; key off never swaps", async () => {
  const off = await runClose({ early: false, closeOpts: { perfThrows: true } });
  assert.equal(off.result.success, false);
  assert.equal(off.trace.includes("swapStart"), false);

  let inFlightAtSwapEnd = null;
  const gate = deferred();
  setTimeout(() => gate.resolve(), 60); // the swap outlives closePosition's (failed) return
  const on = await runClose({
    early: true, closeOpts: { perfThrows: true },
    swapOpts: { gate: gate.promise, onEnd: () => { inFlightAtSwapEnd = activitiesInFlight(); } },
  });
  assert.ok(on.trace.indexOf("recordPerformanceThrew") < on.trace.indexOf("swapEnd"));
  assert.equal(on.result.success, false);
  assert.ok(on.trace.indexOf("swapEnd") < on.trace.indexOf("toolReturned"), "executeTool did not return before the swap ended");
  assert.ok(inFlightAtSwapEnd.includes("tool:close_position"), `in flight: ${inFlightAtSwapEnd}`);
  assert.equal(recordOf(on.position).length, 0, "no record, nothing amended");
  assert.equal(txInFlight(), false);
  // S3: the failed result tells the model the tokens are already sold (same fields as the success path).
  assert.equal(on.result.auto_swapped, true);
  assert.match(on.result.auto_swap_note, /closed on chain and its base token already auto-swapped back to SOL \(FAKE → SOL\) although the close's bookkeeping failed \(no performance record\)\. Do NOT call close_position or swap_token/);
  assert.equal(on.result.sol_received, 199_800_000);
  assert.equal(on.result.error, "simulated: recordPerformance threw", "the close's own error is kept");
  assert.equal(off.result.auto_swapped, undefined, "key off: nothing sold, nothing added");
});

test("the early swap stays covered by the close's in-flight activity while it runs past closePosition", async () => {
  const gate = deferred();
  let seen = null;
  await runClose({
    early: true,
    swapOpts: { gate: gate.promise, onEnd: () => { seen = activitiesInFlight(); } },
    closeOpts: { onReturn: () => setTimeout(() => gate.resolve(), 20) },
  });
  assert.ok(seen.includes("tool:close_position"));
  assert.equal(txInFlight(), false);
});

test("skip_swap, manual (operator) and DRY_RUN-shaped results", async () => {
  // skip_swap: no callback is passed, no swap with either key.
  for (const early of [false, true]) {
    let gotCallback = null;
    const trace = [];
    const position = newPosition();
    const prev = config.management.exitSwapEarly;
    config.management.exitSwapEarly = early;
    const inner = fakeClose({ trace, position });
    const restoreTool = X._setToolForTests("close_position", async (a) => { gotCallback = typeof a.on_close_landed; return inner(a); });
    const restoreSwap = X._setAfterCloseSwapForTests(fakeSwap({ trace, calls: [] }));
    try {
      await X.executeTool("close_position", { position_address: position, reason: "test", skip_swap: true });
    } finally { restoreTool(); restoreSwap(); config.management.exitSwapEarly = prev; }
    assert.equal(gotCallback, "undefined");
    assert.equal(trace.includes("swapStart"), false);
  }
  // Manual close (operator): no settle sleep either way; the early swap applies with the key on.
  const manualOff = await runClose({ early: false, opts: { operatorOverride: true } });
  assert.equal(manualOff.trace.includes("sleep:2000"), false);
  assert.ok(manualOff.trace.indexOf("closeReturned") < manualOff.trace.indexOf("swapStart"));
  const manualOn = await runClose({ early: true, opts: { operatorOverride: true } });
  assert.equal(manualOn.trace.includes("sleep:2000"), false);
  assert.equal(manualOn.trace.includes("closedPnlHold"), false, "manual closes never waited");
  assert.ok(manualOn.trace.indexOf("swapStart") < manualOn.trace.indexOf("closedPnlPoll1"));
  assert.deepEqual(manualOn.calls[0], manualOff.calls[0]);
  // DRY_RUN: closePosition returns before anything ran — no callback invoked, no base_mint, no swap.
  for (const early of [false, true]) {
    const trace = [];
    const prev = config.management.exitSwapEarly;
    config.management.exitSwapEarly = early;
    const restoreTool = X._setToolForTests("close_position", async () => ({ dry_run: true, would_close: "x", message: "DRY RUN — no transaction sent" }));
    const restoreSwap = X._setAfterCloseSwapForTests(fakeSwap({ trace, calls: [] }));
    let r;
    try { r = await X.executeTool("close_position", { position_address: newPosition(), reason: "test" }); } finally { restoreTool(); restoreSwap(); config.management.exitSwapEarly = prev; }
    assert.equal(r.dry_run, true);
    assert.deepEqual(trace, []);
  }
});

test("the key toggled off after the executor handed over the callback: closePosition does not start it, the executor swaps after the close as before", async () => {
  const trace = [];
  const calls = [];
  const position = newPosition();
  const prev = config.management.exitSwapEarly;
  config.management.exitSwapEarly = true;
  const inner = fakeClose({ trace, position });
  const restoreTool = X._setToolForTests("close_position", async (a) => { config.management.exitSwapEarly = false; return inner(a); });
  const restoreSwap = X._setAfterCloseSwapForTests(fakeSwap({ trace, calls }));
  try {
    const r = await X.executeTool("close_position", { position_address: position, reason: "test" });
    assert.equal(r.auto_swapped, true);
  } finally { restoreTool(); restoreSwap(); config.management.exitSwapEarly = prev; }
  assert.ok(trace.indexOf("closeReturned") < trace.indexOf("swapStart"));
  assert.equal(calls.length, 1);
});

// ── wiring in tools/dlmm.js and tools/executor.js ────────────────────────────────────────────

test("wiring: closePosition runs the same skeleton the fake runs, in the same order, and starts the swap only with the key, a callback and no skip_swap", () => {
  const dlmm = read("tools/dlmm.js");
  const body = dlmm.slice(dlmm.indexOf("async function closePositionUnchecked("), dlmm.indexOf("export async function rebalancePosition("));
  assert.ok(body.length > 5000);
  assert.match(body, /on_close_landed = null \}\) \{/);
  const at = (s) => { const i = body.indexOf(s); assert.ok(i > 0, `missing: ${s}`); return i; };
  const order = [
    'log("close", `SUCCESS txs:',
    "const earlyDecision = earlyExitSwapDecision({ exitSwapEarly, skipSwap: skip_swap, closeSlot, expectedBaseTokens: exitTokenHint.expected_base_tokens, refPriceSol: exitRefPriceSol });",
    'if (exitSwapEarly && !skip_swap && typeof on_close_landed === "function" && !earlyDecision.early) {',
    'log("close", earlyDeclinedLine(earlyLabel, earlyDecision.why));',
    "const settleMs = settleSleepMs({ exitSwapEarly, skipSwap: skip_swap, isManual, closeSlot, expectedBaseTokens: exitTokenHint.expected_base_tokens, refPriceSol: exitRefPriceSol });",
    "const fetchExitMarket = async () => {",
    "const exitDetail = await fetchWithDeadline(`https://pool-discovery-api.datapi.meteora.ag/pools?page_size=1&filter_by=",
    "const landed = await runPostLanding({",
    "sleepMs: settleMs,",
    "markPositionsMutated();",
    "verifyClosed: () => verifyPositionClosed({",
    "conn: closeConnection,",
    "minContextSlot: earlyDecision.early ? closeSlot : null,",
    'status: "close_unconfirmed",',
    'recordClose(position_address, reason || "agent decision");',
    "startBaseline: tracked ? fetchExitMarket : null,",
    "beforeExitSwap: () => preCloseCachedPos || _positionsCache?.positions?.find(p => p.position === position_address) || null,",
    'startExitSwap: (earlyDecision.early && typeof on_close_landed === "function")',
    "if (!landed.proceed) return landed.result;",
    "closeGasLamports += sumCloseFeesLamports(await Promise.all(closeFeePromises));",
    "const closedPnlHold = closedPnlHoldMs({ sleptMs: settleMs, skipSwap: skip_swap, isManual, successAtMs, nowMs: Date.now() });",
    "const closedUrl = `https://dlmm.datapi.meteora.ag/positions/",
    "const exitMarket = landed.baseline ? await landed.baseline : await fetchExitMarket();",
    "await recordPerformance(closePositionPerfRecord(",
    "exitSwapEarly: landed.exit_swap_started === true,",
    "appendDecision({",
  ];
  const idx = order.map(at);
  for (let i = 1; i < idx.length; i++) assert.ok(idx[i] > idx[i - 1], `${order[i]} after ${order[i - 1]}`);
  assert.equal((body.match(/on_close_landed\(/g) || []).length, 1, "invoked from one place");
  // S-C: exactly one baseline request per close in both modes — one fetch of the pool-discovery URL
  // (inside fetchExitMarket), called once via the early start or once at the old read point.
  assert.equal((body.match(/pool-discovery-api\.datapi\.meteora\.ag\/pools\?page_size=1&filter_by=/g) || []).length, 1, "one baseline request site");
  assert.equal((body.match(/fetchExitMarket\(\)/g) || []).length, 1, "called directly only at the old read point");
  // The cache invalidation after the landing is the L2 mutation stamp, not a bare stamp reset.
  assert.doesNotMatch(body, /_positionsCacheAt = 0/, "closePosition resets the cache only through markPositionsMutated()");
  assert.equal((body.match(/\.\.\.\(landed\.exit_swap_started === true \? \{ exit_swap_early: true \} : \{\}\),/g) || []).length, 2, "both success results");
  // The expectation the decision reads is the one the hint (and so the swap) carries.
  assert.match(body, /const exitTokenHint = \{\n\s+expected_base_tokens: closeExpectedBase\?\.tokens \?\? null,/);
  // S2: both cache-fallback reads go through the snapshot taken before the early swap.
  assert.equal((body.match(/cacheFallbackRow\(\{ snapshot: landed\.snapshot, preCloseCachedPos, liveRow: \(\) => _positionsCache\?\.positions\?\.find\(p => p\.position === position_address\) \}\)/g) || []).length, 2);
  assert.doesNotMatch(body, /preCloseCachedPos \|\| _positionsCache\?\.positions\?\.find\(p => p\.position === position_address\)\)/, "no fallback read bypasses the snapshot");
  // S1: no direct position-account read left in closePosition's post-landing part.
  const post = body.slice(at("const landed = await runPostLanding({"), at("if (!landed.proceed)"));
  assert.doesNotMatch(post, /getAccountInfo\(/);
  // The hint carries exactly the swap's inputs the result carries.
  const hintBlock = body.slice(at("? () => on_close_landed({"), at("if (!landed.proceed)"));
  for (const k of ["base_mint: pool.lbPair.tokenXMint.toString()", "exit_ref_price_sol: exitRefPriceSol", "...exitTokenHint", "pool_name: tracked?.pool_name || poolMeta.name || null"]) assert.ok(hintBlock.includes(k), k);
  assert.match(body, /base_mint: closeBaseMint,[\s\S]*exit_ref_price_sol: exitRefPriceSol,\n\s+\.\.\.exitTokenHint,/);
  assert.match(body, /const closeBaseMint = pool\.lbPair\.tokenXMint\.toString\(\);/);
});

test("wiring: the executor builds the swap call in one place and uses the early swap only once it was started", () => {
  const ex = read("tools/executor.js");
  assert.equal((ex.match(/"after close", \{\s*urgent: args\.urgent === true[,\s]/g) || []).length, 2, "afterCloseSwapCall + the non-SOL Y-leg loop");
  assert.match(ex, /const earlyExitSwap = \(name === "close_position" && exitSwapEarlyEnabled\(config\.management\) && !args\.skip_swap\)/);
  assert.match(ex, /const result = await fn\(earlyExitSwap \? \{ \.\.\.callArgs, on_close_landed: earlyExitSwap\.start \} : callArgs\);/);
  assert.match(ex, /const earlySwap = earlyExitSwap\?\.take\(\) \?\? null;/);
  assert.match(ex, /\? unwrapSettled\(await earlySwap\)\n\s+: await afterCloseSwapCall\(result, args\);/);
  assert.match(ex, /\} finally \{[\s\S]{0,500}if \(earlyExitSwap\) \{\n\s+await earlyExitSwap\.drain\(log, [^\n]+\n\s+closeSucceeded: closeReportedSuccess,/);
  // S3 / S4: only with a handle; the key-off low-yield test is byte-identical to before.
  assert.match(ex, /if \(earlyExitSwap\) \{\n\s+closeReportedSuccess = success;\n[\s\S]{0,300}if \(!success && earlyExitSwap\.started\(\)\) \{\n\s+await processEarlySwapAfterFailedClose\(\{/);
  assert.match(ex, /const lowYieldReason = earlyExitSwap \? \(typeof args\.reason === "string" \? args\.reason : ""\) : args\.reason;/);
  // recordExitSwapOutcome stays after closePosition returned (inside the success block).
  const success = ex.indexOf('} else if (name === "close_position") {');
  assert.ok(ex.indexOf("recordExitSwapOutcome(result.position", success) > ex.indexOf("const earlySwap = earlyExitSwap?.take() ?? null;"));
});


// ── review fixes: M1 (declined without slot + expectation), S1, S2, S3, S4, N3 ─────────────────

const KEY_OFF_ORDER = [
  "success", "sleep:2000", "afterSleep", "verify", "recordClose", "closedPnlPoll1", "closedPnlPoll2",
  "baselineRequest", "recordPerformance", "closeReturned", "swapStart", "swapEnd", "toolReturned",
];
const declinedEntry = (why) => `declined:[EXIT_SWAP_EARLY] FAKE-SOL: not started early — ${why}; swapping after the bookkeeping as before`;

test("M1: key on but the expected tokens unknown — not started early: sleep kept, swap after recordPerformance (today's order), declined line logged", async () => {
  const { trace, calls, result, position } = await runClose({ early: true, closeOpts: { expected: null } });
  assert.deepEqual(trace.filter((t) => !t.startsWith("declined:")), KEY_OFF_ORDER);
  assert.deepEqual(trace.filter((t) => t.startsWith("declined:")), [declinedEntry("expected tokens unknown")]);
  assert.ok(trace.indexOf("recordPerformance") < trace.indexOf("swapStart"));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].opts.expectedTokens, null);
  assert.equal(result.auto_swapped, true);
  assert.equal(recordOf(position)[0].exit_swap?.sol_received, 0.1998);
  // Same tool result as the key off.
  const off = await runClose({ early: false, closeOpts: { expected: null } });
  const strip = (r) => { const { position: _p, ...rest } = r; return rest; };
  assert.deepEqual(strip(result), strip(off.result));
  assert.deepEqual(calls[0], off.calls[0]);
});

test("M1: key on but the close slot unknown — same: today's order", async () => {
  const { trace } = await runClose({ early: true, closeOpts: { slot: null } });
  assert.deepEqual(trace.filter((t) => !t.startsWith("declined:")), KEY_OFF_ORDER);
  assert.deepEqual(trace.filter((t) => t.startsWith("declined:")), [declinedEntry("close slot unknown")]);
  const both = await runClose({ early: true, closeOpts: { slot: null, expected: null } });
  assert.deepEqual(both.trace.filter((t) => !t.startsWith("declined:")), KEY_OFF_ORDER);
  assert.deepEqual(both.trace.filter((t) => t.startsWith("declined:")), [declinedEntry("close slot and expected tokens unknown")]);
});

test("M1: key on with both known — early (no sleep, swap before the closed-PnL polls); key off never logs a decline", async () => {
  const { trace } = await runClose({ early: true });
  assert.equal(trace.includes("sleep:2000"), false);
  assert.ok(trace.indexOf("swapStart") < trace.indexOf("closedPnlPoll1"));
  assert.equal(trace.some((t) => t.startsWith("declined:")), false);
  const off = await runClose({ early: false, closeOpts: { expected: null, slot: null } });
  assert.deepEqual(off.trace, KEY_OFF_ORDER);
});

/** A connection whose getAccountInfo answers from a script; records every call's arguments. */
function scriptedConn(script, { commitment = "confirmed" } = {}) {
  const calls = [];
  return {
    commitment, calls,
    async getAccountInfo(...a) {
      calls.push(a);
      const step = script.length ? script.shift() : null;
      if (step instanceof Error) throw step;
      return step;
    },
  };
}
// What web3.js 1.98 getAccountInfo throws for a node behind minContextSlot (checked against a real
// Connection below): a plain Error, the -32016 code lost, the RPC message kept in the text.
const behindError = (pk) => new Error(`failed to get info about account ${pk}: SolanaJSONRPCError: failed to get info about account ${pk}: Minimum context slot has not been reached`);

test("S1: web3.js reports a node behind minContextSlot as a plain Error with the RPC message; isMinContextSlotError recognises it, and the request carries the slot", async () => {
  const { Connection, Keypair } = await import("@solana/web3.js");
  const bodies = [];
  const conn = new Connection("http://127.0.0.1:9", {
    commitment: "confirmed",
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      bodies.push(body);
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, error: { code: -32016, message: "Minimum context slot has not been reached", data: { contextSlot: 99 } } }), { status: 200, headers: { "content-type": "application/json" } });
    },
  });
  const pk = Keypair.generate().publicKey;
  let err = null;
  try { await conn.getAccountInfo(pk, { commitment: "confirmed", minContextSlot: 123 }); } catch (e) { err = e; }
  assert.ok(err, "it throws");
  assert.equal(err.code, undefined, "the code is lost by getAccountInfo's re-wrap");
  assert.match(err.message, /Minimum context slot has not been reached/);
  assert.equal(E.isMinContextSlotError(err), true);
  assert.equal(bodies[0].method, "getAccountInfo");
  assert.equal(bodies[0].params[1].minContextSlot, 123);
  assert.equal(bodies[0].params[1].commitment, "confirmed");
  assert.equal(E.isMinContextSlotError({ code: -32016, message: "x" }), true);
  assert.equal(E.isMinContextSlotError(new Error("failed to get info about account X: fetch failed")), false);
  assert.equal(E.isMinContextSlotError(null), false);
});

test("S1: key off (no minContextSlot) — today's reads exactly: one-argument getAccountInfo, positions read, 3 s apart, final read", async () => {
  const sleeps = [];
  const logs = [];
  const conn = scriptedConn([{ data: 1 }, { data: 1 }, { data: 1 }, null]);
  let posReads = 0;
  const ok = await E.verifyPositionClosed({
    conn, pubkey: "PK", positionAddress: "POS", isManual: false, minContextSlot: null,
    getMyPositions: async (o) => { posReads++; assert.deepEqual(o, { force: true, silent: true }); return { positions: [{ position: "POS" }] }; },
    sleep: async (ms) => { sleeps.push(ms); }, log: (c, m) => logs.push(`${c}|${m}`),
  });
  assert.equal(ok, true);
  assert.deepEqual(conn.calls.map((a) => a.length), [1, 1, 1, 1, 1], "never a second argument (fast path, 3 loop reads, final read)");
  assert.equal(posReads, 2);
  assert.deepEqual(sleeps, [3000, 3000]);
  assert.deepEqual(logs, [
    "close_warn|Position POS still appears open after close txs (attempt 1/4)",
    "close_warn|Position POS still appears open after close txs (attempt 2/4)",
  ]);
  // Manual: 2 attempts 1 s apart; the final read's throw propagates (as before).
  const m = scriptedConn([{ data: 1 }, { data: 1 }, { data: 1 }, new Error("rpc down")]);
  const msleeps = [];
  await assert.rejects(E.verifyPositionClosed({
    conn: m, pubkey: "PK", positionAddress: "POS", isManual: true,
    getMyPositions: async () => ({ positions: [{ position: "POS" }] }), sleep: async (ms) => { msleeps.push(ms); },
  }), /rpc down/);
  assert.deepEqual(msleeps, [1000]);
  // Fast path closed: one read + the final read, nothing else.
  const f = scriptedConn([null, null]);
  const flogs = [];
  assert.equal(await E.verifyPositionClosed({ conn: f, pubkey: "PK", positionAddress: "POS", getMyPositions: async () => assert.fail(), sleep: async () => assert.fail(), log: (c, mm) => flogs.push(mm) }), true);
  assert.equal(f.calls.length, 2);
  assert.deepEqual(flogs, ["Position account POS confirmed closed on-chain directly"]);
});

test("S1: early path — the first read refuses (node behind the close slot), a later one returns null: confirmed, no close_unconfirmed, no positions read", async () => {
  const conn = scriptedConn([behindError("PK"), null, null]);
  const sleeps = [];
  const logs = [];
  const ok = await E.verifyPositionClosed({
    conn, pubkey: "PK", positionAddress: "POS", minContextSlot: 4242,
    getMyPositions: async () => assert.fail("no positions read"), sleep: async (ms) => { sleeps.push(ms); }, log: (c, m) => logs.push(m),
  });
  assert.equal(ok, true);
  for (const a of conn.calls) assert.deepEqual(a[1], { minContextSlot: 4242, commitment: "confirmed" });
  assert.deepEqual(sleeps, [400], "a short retry, not the loop's 3 s");
  assert.equal(conn.calls.length, 3, "fast path retried once, then the final read");
  assert.deepEqual(logs, ["Position account POS confirmed closed on-chain directly"]);
});

test("S1: early path — a node stays behind through every read: never 'account exists', never a throw; the final read falls back to the plain read", async () => {
  const pk = "PK";
  // fast path: 4 refusals (1 + 3 retries); loop 4 attempts × 4 refusals; final 4 refusals; then plain read null.
  const script = [...Array(4 + 16 + 4).fill(0).map(() => behindError(pk)), null];
  const conn = scriptedConn(script);
  const logs = [];
  const ok = await E.verifyPositionClosed({
    conn, pubkey: pk, positionAddress: "POS", minContextSlot: 4242,
    getMyPositions: async () => assert.fail("no positions read on a refusal"), sleep: async () => {}, log: (c, m) => logs.push(m),
  });
  assert.equal(ok, true, "the plain read saw the account gone");
  assert.equal(conn.calls.at(-1).length, 1, "the last read is today's plain read");
  assert.ok(logs.some((l) => /final check: the node has not reached the close's slot 4242 yet — not confirmed yet — reading without the slot/.test(l)), logs.join("\n"));
  // The plain read still sees the account (a lagging node): close_unconfirmed, as today — never a false "closed".
  const conn2 = scriptedConn([...Array(24).fill(0).map(() => behindError(pk)), { data: 1 }]);
  assert.equal(await E.verifyPositionClosed({ conn: conn2, pubkey: pk, positionAddress: "POS", minContextSlot: 4242, getMyPositions: async () => assert.fail(), sleep: async () => {} }), false);
  // S-A: a non-refusal error of a slot read makes that read today's plain read; only the PLAIN
  // read's throw propagates from the final read (tested in detail below).
  const conn3 = scriptedConn([new Error("boom"), new Error("boom"), null, new Error("final boom"), new Error("plain boom")]);
  await assert.rejects(E.verifyPositionClosed({ conn: conn3, pubkey: pk, positionAddress: "POS", minContextSlot: 4242, getMyPositions: async () => assert.fail(), sleep: async () => {} }), /plain boom/);
});

// ── second review: S-A (any error on a slot read → the plain read), S-B (dust declined), S-C (baseline first) ──

// A provider that words the refusal differently, or rejects the parameter: not the known -32016 text.
const unrecognisedSlotError = () => new Error("failed to get info about account PK: Invalid params: unknown field `minContextSlot`");

test("S-A: the final slot read fails with an unrecognised error — the plain read is used and decides exactly as with the key off", async () => {
  for (const finalPlain of [null, { data: 1 }]) {
    const off = scriptedConn([null, finalPlain]);
    const on = scriptedConn([null, unrecognisedSlotError(), finalPlain]);
    const logs = [];
    const okOff = await E.verifyPositionClosed({ conn: off, pubkey: "PK", positionAddress: "POS", getMyPositions: async () => assert.fail(), sleep: async () => assert.fail() });
    const okOn = await E.verifyPositionClosed({ conn: on, pubkey: "PK", positionAddress: "POS", minContextSlot: 4242, getMyPositions: async () => assert.fail(), sleep: async () => assert.fail(), log: (c, m) => logs.push(m) });
    assert.equal(okOn, okOff, `final plain read ${JSON.stringify(finalPlain)}`);
    assert.equal(okOn, finalPlain === null);
    assert.deepEqual(on.calls.map((a) => a.length), [2, 2, 1], "slot read, slot read (failed), plain read");
    assert.ok(logs.some((l) => /account read at the close's slot 4242 failed \(.*unknown field `minContextSlot`\) — reading without the slot/.test(l)), logs.join("\n"));
  }
});

test("S-A: the plain read after the failed slot read also fails — the same throw as with the key off (the plain read's error, not the slot error)", async () => {
  const plainErr = new Error("failed to get info about account PK: fetch failed");
  const off = scriptedConn([null, plainErr]);
  let eOff = null;
  try { await E.verifyPositionClosed({ conn: off, pubkey: "PK", positionAddress: "POS", getMyPositions: async () => assert.fail(), sleep: async () => {} }); } catch (e) { eOff = e; }
  const on = scriptedConn([null, unrecognisedSlotError(), plainErr]);
  let eOn = null;
  try { await E.verifyPositionClosed({ conn: on, pubkey: "PK", positionAddress: "POS", minContextSlot: 4242, getMyPositions: async () => assert.fail(), sleep: async () => {} }); } catch (e) { eOn = e; }
  assert.equal(eOff, plainErr);
  assert.equal(eOn, plainErr, "the plain read's error object propagates");
  // closePosition's catch returns { success: false, error: error.message } — the same message both ways.
  assert.equal(eOn.message, eOff.message);
  assert.doesNotMatch(eOn.message, /minContextSlot/);
});

test("S-A: earlier reads — an unrecognised slot error becomes the plain read (fast path and loop), never a conclusion from the error itself", async () => {
  // Fast path: the plain read sees the account gone → confirmed directly, as the key-off fast path does.
  const fp = scriptedConn([unrecognisedSlotError(), null, null]);
  const fpLogs = [];
  assert.equal(await E.verifyPositionClosed({ conn: fp, pubkey: "PK", positionAddress: "POS", minContextSlot: 4242, getMyPositions: async () => assert.fail("no positions read"), sleep: async () => assert.fail("no sleep"), log: (c, m) => fpLogs.push(m) }), true);
  assert.deepEqual(fp.calls.map((a) => a.length), [2, 1, 2]);
  assert.ok(fpLogs.includes("Position account POS confirmed closed on-chain directly"));
  // Loop: the plain read still shows the account → the forced positions read runs, as with the key off.
  const lp = scriptedConn([unrecognisedSlotError(), { data: 1 }, unrecognisedSlotError(), { data: 1 }, null, null]);
  let posReads = 0;
  const sleeps = [];
  const lpLogs = [];
  const ok = await E.verifyPositionClosed({
    conn: lp, pubkey: "PK", positionAddress: "POS", minContextSlot: 4242,
    getMyPositions: async () => { posReads++; return { positions: [{ position: "POS" }] }; },
    sleep: async (ms) => { sleeps.push(ms); }, log: (c, m) => lpLogs.push(m),
  });
  assert.equal(ok, true);
  assert.equal(posReads, 1, "the plain read's 'still there' led to the positions read, as key off");
  assert.deepEqual(sleeps, [3000]);
  assert.equal(lpLogs.filter((l) => /reading without the slot/.test(l)).length, 1, "logged once per verification");
  // Both reads of a step fail: logged as today ("Direct on-chain check error" / "Close verification
  // failed"), no conclusion — the verification goes on.
  const bf = scriptedConn([unrecognisedSlotError(), new Error("rpc down"), null, null]);
  const bfLogs = [];
  assert.equal(await E.verifyPositionClosed({ conn: bf, pubkey: "PK", positionAddress: "POS", minContextSlot: 4242, getMyPositions: async () => assert.fail(), sleep: async () => {}, log: (c, m) => bfLogs.push(m) }), true);
  assert.ok(bfLogs.includes("Direct on-chain check error: rpc down"), bfLogs.join("\n"));
  // The known refusal is still "not confirmed yet" (retried, no plain read on the early reads).
  const bh = scriptedConn([behindError("PK"), null, null]);
  assert.equal(await E.verifyPositionClosed({ conn: bh, pubkey: "PK", positionAddress: "POS", minContextSlot: 4242, getMyPositions: async () => assert.fail(), sleep: async () => {} }), true);
  assert.deepEqual(bh.calls.map((a) => a.length), [2, 2, 2]);
});

test("S-B: an expectation of zero or dust declines the early path (the real shouldWaitForCloseTokens decides); unknown price with a positive expectation stays early", async () => {
  const { shouldWaitForCloseTokens } = await import("../exit-swap-wait.js");
  const d = (o) => E.earlyExitSwapDecision({ exitSwapEarly: true, closeSlot: 7, ...o });
  const dust = { early: false, why: "expected remainder is zero or dust — nothing material to sell early" };
  assert.deepEqual(d({ expectedBaseTokens: 0, refPriceSol: 0.001 }), dust, "zero");
  assert.deepEqual(d({ expectedBaseTokens: 0, refPriceSol: null }), dust, "zero, price unknown");
  assert.deepEqual(d({ expectedBaseTokens: 0.1, refPriceSol: 0.001 }), dust, "worth ◎0.0001 < the dust threshold");
  assert.deepEqual(d({ expectedBaseTokens: 1000, refPriceSol: 0.001 }), { early: true, why: null }, "worth ◎1");
  // Missing reference price: shouldWaitForCloseTokens(positive, null) is true (it waits) — so early.
  assert.equal(shouldWaitForCloseTokens(0.1, null), true);
  assert.deepEqual(d({ expectedBaseTokens: 0.1, refPriceSol: null }), { early: true, why: null }, "price unknown, positive expectation");
  assert.deepEqual(d({ expectedBaseTokens: 0.1 }), { early: true, why: null });
  // Sweep: with a known slot and expectation, early ⇔ the swap would wait (same function, same inputs).
  for (const exp of [0, 1e-9, 0.1, 0.5, 1, 1000, -5, "1000"]) for (const px of [null, 0, 0.0001, 0.001, 1, NaN]) {
    assert.equal(d({ expectedBaseTokens: exp, refPriceSol: px }).early, shouldWaitForCloseTokens(exp, px), `exp ${exp} px ${px}`);
  }
  assert.match(read("exit-swap-early.js"), /import \{ shouldWaitForCloseTokens \} from "\.\/exit-swap-wait\.js";/);
});

test("S-B through the executor: key on with an expectation of 0 / dust — declined: today's order, sleep kept, decline line, same tool result as key off", async () => {
  for (const closeOpts of [{ expected: 0 }, { expected: 0.1, refPrice: 0.001 }]) {
    const on = await runClose({ early: true, closeOpts });
    assert.deepEqual(on.trace.filter((t) => !t.startsWith("declined:")), KEY_OFF_ORDER, JSON.stringify(closeOpts));
    assert.deepEqual(on.trace.filter((t) => t.startsWith("declined:")), [declinedEntry("expected remainder is zero or dust — nothing material to sell early")]);
    const off = await runClose({ early: false, closeOpts });
    const strip = (r) => { const { position: _p, ...rest } = r; return rest; };
    assert.deepEqual(strip(on.result), strip(off.result));
    assert.equal("exit_swap_early" in on.result, false);
    assert.deepEqual(on.calls[0], off.calls[0]);
  }
  // Price unknown, positive expectation: early (the swap waits for it).
  const early = await runClose({ early: true, closeOpts: { expected: 1000, refPrice: null } });
  assert.ok(early.trace.indexOf("swapStart") < early.trace.indexOf("closedPnlPoll1"));
});

test("S-C: key on — the baseline request is issued before the swap's first request; one request; its value is what the record gets; the record and result carry exit_swap_early", async () => {
  const baselineCalls = [];
  const { trace, result, position } = await runClose({ early: true, closeOpts: { baselineCalls } });
  assert.equal(baselineCalls.length, 1, "exactly one baseline request");
  assert.equal(trace.filter((t) => t === "baselineRequest").length, 1);
  assert.ok(trace.indexOf("baselineRequest") < trace.indexOf("swapStart"), trace.join(", "));
  assert.equal(trace.indexOf("baselineRequest") + 1, trace.indexOf("swapStart"), "nothing awaited between them");
  const rec = recordOf(position)[0];
  assert.equal(rec.exit_mcap, BASELINE.exit_mcap);
  assert.equal(rec.exit_tvl, BASELINE.exit_tvl);
  assert.equal(rec.exit_volume, BASELINE.exit_volume);
  assert.equal(rec.exit_swap_early, true);
  assert.equal(result.exit_swap_early, true);
  // Key off: one request, after the closed-PnL polls, after nothing was sold (today's order).
  const offCalls = [];
  const off = await runClose({ early: false, closeOpts: { baselineCalls: offCalls } });
  assert.equal(offCalls.length, 1);
  assert.ok(off.trace.indexOf("closedPnlPoll2") < off.trace.indexOf("baselineRequest"));
  assert.ok(off.trace.indexOf("baselineRequest") < off.trace.indexOf("swapStart"));
  assert.equal(recordOf(off.position)[0].exit_mcap, BASELINE.exit_mcap);
  // Declined (key on): one request at the old point.
  const decCalls = [];
  const dec = await runClose({ early: true, closeOpts: { expected: null, baselineCalls: decCalls } });
  assert.equal(decCalls.length, 1);
  assert.ok(dec.trace.indexOf("closedPnlPoll2") < dec.trace.indexOf("baselineRequest"));
});

test("S-C: closePositionPerfRecord stamps exit_swap_early only when the early path started the swap", async () => {
  const { closePositionPerfRecord } = await import("../perf-record.js");
  const base = {
    tracked: { pool_name: "FAKE-SOL", strategy: "spot", bin_range: { min: 1, max: 2 } }, position_address: "P", poolAddress: POOL, poolMeta: {},
    closeBaseMint: MINT, pnlSol: 0, pnlTrueUsd: 0, feesSolTrue: 0, feesUsdTrue: 0, depSolTrue: 0, depUsdTrue: 0,
    adoptionLifetime: null, realizedPnlSource: "closed_api", adoptionRebaseSkipped: null, feesUsd: 0, finalValueUsd: 0,
    initialUsd: 0, minutesHeld: 1, minutesOOR: 0, reason: "x", signalSnapshot: null, close_gas_sol: 0, exitMarket: { ...BASELINE },
  };
  const without = closePositionPerfRecord(base);
  assert.equal("exit_swap_early" in without, false, "absent by default (key off)");
  assert.equal("exit_swap_early" in closePositionPerfRecord({ ...base, exitSwapEarly: false }), false);
  const withIt = closePositionPerfRecord({ ...base, exitSwapEarly: true });
  assert.equal(withIt.exit_swap_early, true);
  const { exit_swap_early: _x, ...rest } = withIt;
  assert.deepEqual(rest, without, "nothing else differs");
  assert.equal(without.exit_mcap, BASELINE.exit_mcap);
});

test("S2: no pre-close row, a live cache row present when the swap starts, the swap's wallet read refreshes the cache without it — the fallback still finds the row (cache_fallback, not none)", async () => {
  const position = newPosition();
  const row = { position, pnl_sol: 0.004, pnl_pct: 0.8 };
  const cache = { positions: [row, { position: "other" }] };
  const out = await runClose({
    early: true,
    closeOpts: { cache, preCloseRow: null, position },
    swapOpts: { onWalletRead: () => { cache.positions = cache.positions.filter((p) => p.position !== position); } },
  });
  assert.equal(cache.positions.some((p) => p.position === position), false, "the swap's refresh removed the row");
  assert.equal(out.trace.fallbackRow, row, "booked from the snapshot");
  const source = out.trace.fallbackRow ? "cache_fallback" : "none";
  assert.equal(source, "cache_fallback");
  // Without the snapshot (what the first S3 commit did) the same sequence finds nothing.
  assert.equal(E.cacheFallbackRow({ snapshot: null, preCloseCachedPos: null, liveRow: () => cache.positions.find((p) => p.position === position) }), undefined);
  // Key off: no snapshot is taken — today's `preCloseCachedPos || live row`.
  const cache2 = { positions: [{ position: "x" }] };
  const off = await runClose({ early: false, closeOpts: { cache: cache2 } });
  assert.equal(off.trace.fallbackRow, undefined);
  const pre = { position: "pre" };
  assert.equal(E.cacheFallbackRow({ snapshot: null, preCloseCachedPos: pre, liveRow: () => assert.fail() }), pre);
});

test("S3: processEarlySwapAfterFailedClose — tokens sold: the failed result carries the sale, ONE Telegram line (pair, ◎ received, swap tx link, no record), taken once", async () => {
  const sent = [];
  const h = E.createEarlyExitSwap(async () => ({ swapped: true, result: { tx: "SWAPTX", amount_out: 200_000_000, amount_out_landed: 199_800_000, amount_out_source: "tx_meta" }, token: { symbol: "FAKE" } }));
  h.start({ position: "P", pool_name: "A<b>-SOL", base_mint: MINT });
  const result = { success: false, error: "boom" };
  const logs = [];
  const s = await E.processEarlySwapAfterFailedClose({
    handle: h, result, log: (c, m) => logs.push(m), context: "close_position P",
    notify: async (html) => { sent.push(html); },
    escape: (x) => String(x).replace(/</g, "&lt;").replace(/>/g, "&gt;"), txUrl: (tx) => `https://solscan.io/tx/${tx}`,
  });
  assert.equal(s.ok, true);
  assert.equal(result.auto_swapped, true);
  assert.equal(result.sol_received, 199_800_000);
  assert.match(result.auto_swap_note, /Do NOT call close_position or swap_token/);
  assert.equal(sent.length, 1);
  assert.equal(sent[0], `⚠️ <b>Closed and sold, but the close's bookkeeping failed</b> A&lt;b&gt;-SOL — the position was closed on chain and its tokens were sold for ◎0.1998 (<a href="https://solscan.io/tx/SWAPTX">swap tx</a>), but no performance record was written.`);
  assert.match(logs[0], /the close did not report success, but its exit swap had started after the landing — swapped=true tx SWAPTX; no record to amend/);
  assert.equal(h.take(), null, "taken");
  assert.equal(await h.drain(), null, "nothing left for the finally");
  assert.equal(await E.processEarlySwapAfterFailedClose({ handle: h, result: {} }), null, "a second call does nothing");
});

test("S3: processEarlySwapAfterFailedClose — held by the guard / swap failed / nothing to sell: notes but no Telegram line; never started: nothing", async () => {
  const sent = [];
  const notify = async (html) => { sent.push(html); };
  const held = E.createEarlyExitSwap(async () => ({ swapped: false, skipped_high_impact: true, impact_pct: 25, result: null }));
  held.start({ position: "P" });
  const r1 = { success: false };
  await E.processEarlySwapAfterFailedClose({ handle: held, result: r1, notify, maxImpactPct: 5 });
  assert.equal(r1.auto_swapped, false);
  assert.match(r1.auto_swap_note, /^Auto-swap intentionally SKIPPED: quoted price impact 25\.0% exceeds the 5% cap\..*do NOT call close_position/);
  const failed = E.createEarlyExitSwap(async () => { throw new Error("jupiter down"); });
  failed.start({ position: "P" });
  const r2 = { success: false };
  const s2 = await E.processEarlySwapAfterFailedClose({ handle: failed, result: r2, notify });
  assert.equal(s2.ok, false);
  assert.equal(r2.auto_swapped, false);
  assert.match(r2.auto_swap_note, /early exit swap of its base token failed \(jupiter down\); the base token may still be in the wallet/);
  const none = E.createEarlyExitSwap(async () => ({ swapped: false, result: null, token: null }));
  none.start({ position: "P" });
  const r3 = { success: false };
  await E.processEarlySwapAfterFailedClose({ handle: none, result: r3, notify });
  // Nit 1: nothing sold — the failed result still says the account is closed and nothing was sold.
  assert.deepEqual(r3, {
    success: false, exit_swap_early: true, auto_swapped: false,
    auto_swap_note: "The position account was verified closed on chain before the close reported this failure, but its base token was NOT sold (the exit swap found nothing to sell or every attempt failed); any remainder stays in the wallet for the dust sweeper. Do NOT call close_position for it again.",
  });
  assert.equal(r1.exit_swap_early, true);
  assert.equal(r2.exit_swap_early, true);
  assert.deepEqual(sent, []);
  const never = E.createEarlyExitSwap(async () => assert.fail());
  assert.equal(await E.processEarlySwapAfterFailedClose({ handle: never, result: {}, notify }), null);
  // A notifier that throws is logged, never thrown.
  const ok = E.createEarlyExitSwap(async () => ({ swapped: true, result: { tx: "T", amount_out: 1e9 } }));
  ok.start({ position: "P" });
  const logs = [];
  await E.processEarlySwapAfterFailedClose({ handle: ok, result: {}, notify: () => { throw new Error("tg"); }, log: (c, m) => logs.push(m) });
  assert.ok(logs.some((l) => /notice failed: tg/.test(l)));
});

test("S3 through the executor: the swap was held by the impact guard and the record write fails — the failed result says so; recordExitSwapOutcome never runs", async () => {
  const prev = config.management.exitSwapGuardEnabled;
  config.management.exitSwapGuardEnabled = true;
  try {
    const on = await runClose({ early: true, closeOpts: { perfThrows: true }, swapOpts: { quoteOutLamports: 100_000_000 } });
    clearDeferredExitSwap(MINT);
    assert.equal(on.result.success, false);
    assert.equal(on.result.auto_swapped, false);
    assert.match(on.result.auto_swap_note, /Auto-swap intentionally SKIPPED: quoted price impact 25\.0% exceeds the 5% cap/);
    assert.equal(recordOf(on.position).length, 0);
    const thrown = await runClose({ early: true, closeOpts: { perfThrows: true }, swapOpts: { throwNow: new Error("jupiter exploded") } });
    assert.equal(thrown.result.success, false);
    assert.equal(thrown.result.error, "simulated: recordPerformance threw");
    assert.match(thrown.result.auto_swap_note, /failed \(jupiter exploded\)/);
  } finally {
    config.management.exitSwapGuardEnabled = prev;
  }
});

test("S4: the close succeeded (record written) but the executor's handling throws before it takes the swap's outcome — the finally applies it to the record once", async () => {
  // A result field whose read throws: logAction's JSON.stringify of the result runs after `success`
  // is known and before the success block takes the outcome.
  const poison = (out) => Object.defineProperty(out, "poison", { enumerable: true, get() { throw new Error("poisoned result"); } });
  const on = await runClose({ early: true, closeOpts: { resultExtra: poison } });
  assert.deepEqual(on.result, { error: "poisoned result", tool: "close_position" });
  const rec = recordOf(on.position);
  assert.equal(rec.length, 1);
  assert.equal(rec[0].exit_swap?.sol_received, 0.1998, "applied by the finally");
  assert.equal(rec[0].exit_swap?.sol_received_source, "tx_meta");
  // Identical to what the success path writes (key off, no poison).
  const normal = await runClose({ early: false });
  const pick = (r) => { const { recorded_at, at, ...rest } = r.exit_swap || {}; return rest; };
  assert.deepEqual(pick(rec[0]), pick(recordOf(normal.position)[0]));
  // Key off, same poison: today's behaviour — the error, no swap at all, no exit_swap on the record.
  const off = await runClose({ early: false, closeOpts: { resultExtra: poison } });
  assert.deepEqual(off.result, { error: "poisoned result", tool: "close_position" });
  assert.equal(off.trace.includes("swapStart"), false);
  assert.equal(recordOf(off.position)[0].exit_swap, undefined);
});

test("S4: drain logs what happened — close succeeded (outcome applied / swap failed) vs close failed", async () => {
  const logs = [];
  const h = E.createEarlyExitSwap(async () => ({ swapped: true, result: { tx: "T" } }));
  h.start({ position: "P" });
  let calls = 0;
  await h.drain((c, m) => logs.push(m), "ctx", { closeSucceeded: true, onUnprocessed: async (s, hint) => { calls++; assert.equal(hint.position, "P"); return true; } });
  assert.equal(calls, 1);
  assert.match(logs[0], /ctx: the close succeeded and its record exists, but the handling after it failed before the exit swap's outcome was processed — swapped=true tx T; outcome applied to the record now/);
  assert.equal(await h.drain(() => {}, "ctx", { closeSucceeded: true, onUnprocessed: async () => { calls++; } }), null, "once");
  assert.equal(calls, 1);
  const f = E.createEarlyExitSwap(async () => { throw new Error("nope"); });
  f.start({});
  await f.drain((c, m) => logs.push(m), "ctx", { closeSucceeded: true, onUnprocessed: async () => assert.fail("not on a failed swap") });
  assert.match(logs[1], /the close succeeded, the handling after it failed, and its early exit swap failed: nope/);
  const g = E.createEarlyExitSwap(async () => ({ swapped: false }));
  g.start({});
  await g.drain((c, m) => logs.push(m), "ctx");
  assert.match(logs[2], /the close did not report success, but its exit swap had started/);
});

test("S4: a non-string reason — key off: today's TypeError result, nothing sold; key on: no throw before the outcome is taken", async () => {
  const off = await runClose({ early: false, args: { reason: 5 } });
  assert.equal(off.result.tool, "close_position");
  assert.match(off.result.error, /toLowerCase is not a function/);
  assert.equal(off.trace.includes("swapStart"), false, "key off: the throw comes before the swap");
  assert.equal(recordOf(off.position)[0].exit_swap, undefined);
  const on = await runClose({ early: true, args: { reason: 5 } });
  assert.equal(on.result.success, true);
  assert.equal(on.result.auto_swapped, true);
  assert.equal(recordOf(on.position)[0].exit_swap?.sol_received, 0.1998);
});

test("N3: the two test hooks refuse unless MERIDIAN_DATA_DIR is set", () => {
  const saved = process.env.MERIDIAN_DATA_DIR;
  delete process.env.MERIDIAN_DATA_DIR;
  try {
    assert.throws(() => X._setToolForTests("close_position", async () => ({})), /_setToolForTests is a test hook: refused \(MERIDIAN_DATA_DIR is not set\)/);
    assert.throws(() => X._setAfterCloseSwapForTests(async () => ({})), /_setAfterCloseSwapForTests is a test hook: refused/);
  } finally {
    process.env.MERIDIAN_DATA_DIR = saved;
  }
  const restore = X._setAfterCloseSwapForTests(null);
  restore();
});

// T1 + S3 (rebase onto the HTTP deadlines): the exit-market read keeps T1's 5 s deadline in BOTH
// modes. closePosition's own fetchExitMarket is a closure, so its source text is taken from
// tools/dlmm.js and evaluated with the REAL fetchWithDeadline and the real POOL_DETAIL_TIMEOUT_MS
// (after checking EXIT_MARKET_TIMEOUT_MS is that constant); the early path runs it through the REAL
// runPostLanding. The fake fetch never settles and ignores the abort signal (the hardest case).
test("exit-market read: 5 s deadline in both modes — a hanging request resolves to {} after the deadline, never rejects; early path: the swap is not delayed and its first request comes after the baseline request", async () => {
  const { fetchWithDeadline, POOL_DETAIL_TIMEOUT_MS } = await import("../http-deadline.js");
  assert.equal(POOL_DETAIL_TIMEOUT_MS, 5000);
  const dlmm = read("tools/dlmm.js");
  assert.match(dlmm, /const EXIT_MARKET_TIMEOUT_MS = POOL_DETAIL_TIMEOUT_MS;/);
  const body = dlmm.slice(dlmm.indexOf("async function closePositionUnchecked("), dlmm.indexOf("export async function rebalancePosition("));
  const start = body.indexOf("const fetchExitMarket = async () => {");
  const endMark = "return exitMarket;\n    };";
  const end = body.indexOf(endMark, start);
  assert.ok(start > 0 && end > start, "fetchExitMarket found in closePositionUnchecked");
  const src = body.slice(start, end + endMark.length);
  // Source level: the request goes through the helper with the exit-market deadline and label.
  assert.match(src, /await fetchWithDeadline\(`https:\/\/pool-discovery-api\.datapi\.meteora\.ag\/pools\?page_size=1&filter_by=[^\n]*, \{\}, \{ timeoutMs: EXIT_MARKET_TIMEOUT_MS, label: "Exit market row" \}\)\.then\(r => r\.json\(\)\)\.catch\(\(\) => null\);/);
  assert.doesNotMatch(src, /(^|[^.\w])fetch\(/m, "no bare fetch( inside fetchExitMarket");
  // eslint-disable-next-line no-new-func
  const build = new Function("fetchWithDeadline", "EXIT_MARKET_TIMEOUT_MS", "poolAddress", "config", `${src}\nreturn fetchExitMarket;`);

  const trace = [];
  const calls = [];
  const prevFetch = globalThis.fetch;
  globalThis.fetch = (url, init) => {
    calls.push(String(url));
    trace.push(`request:${String(url).includes("early") ? "early" : "off"}`);
    return new Promise(() => {}); // never settles, ignores init.signal
  };
  try {
    const off = build(fetchWithDeadline, POOL_DETAIL_TIMEOUT_MS, "POOLoff", config);
    const early = build(fetchWithDeadline, POOL_DETAIL_TIMEOUT_MS, "POOLearly", config);
    const t0 = Date.now();
    // Key off / declined: one call at the old read point.
    const offRun = off().then((v) => ({ v, ms: Date.now() - t0 }), (e) => ({ rejected: e }));
    // Early path: started by runPostLanding right before the swap.
    let swapStartMs = null;
    const landed = await E.runPostLanding({
      sleepMs: 0,
      sleep: async () => {},
      afterSleep: () => {},
      verifyClosed: async () => true,
      onUnconfirmed: () => ({ success: false }),
      markClosed: () => { trace.push("recordClose"); },
      startBaseline: () => { trace.push("baselineStart"); return early(); },
      beforeExitSwap: () => null,
      startExitSwap: () => {
        swapStartMs = Date.now() - t0;
        trace.push("swapStart");
        // The swap's first request needs at least one round trip of its own (balance read).
        setImmediate(() => trace.push("swapFirstRequest"));
      },
      label: "FAKE-SOL",
    });
    assert.equal(landed.exit_swap_started, true);
    assert.ok(landed.baseline && typeof landed.baseline.then === "function", "the baseline promise is handed back");
    await tick(); await tick();
    assert.ok(swapStartMs != null && swapStartMs < 500, `the swap started at once, not after the deadline (${swapStartMs} ms)`);
    const iBase = trace.indexOf("baselineStart");
    const iReq = trace.indexOf("request:early");
    const iSwap = trace.indexOf("swapStart");
    const iSwapReq = trace.indexOf("swapFirstRequest");
    assert.ok(trace.indexOf("recordClose") < iBase && iBase < iSwap, `order: ${trace.join(" → ")}`);
    assert.ok(iReq >= 0 && iSwapReq >= 0 && iReq < iSwapReq, `the baseline request goes out before the swap's first request: ${trace.join(" → ")}`);
    const earlyRun = landed.baseline.then((v) => ({ v, ms: Date.now() - t0 }), (e) => ({ rejected: e }));
    const [o, e] = await Promise.all([offRun, earlyRun]);
    for (const [name, r] of [["key off", o], ["early", e]]) {
      assert.equal(r.rejected, undefined, `${name}: never rejects`);
      assert.deepEqual(r.v, {}, `${name}: {} on timeout`);
      assert.ok(r.ms >= POOL_DETAIL_TIMEOUT_MS - 50 && r.ms < POOL_DETAIL_TIMEOUT_MS + 1500, `${name}: settled at the 5 s deadline (${r.ms} ms)`);
    }
    assert.equal(calls.length, 2, "exactly one request per mode");
    assert.ok(calls.every((u) => u.startsWith("https://pool-discovery-api.datapi.meteora.ag/pools?page_size=1&filter_by=")));
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test("no unhandled rejection anywhere in this file", async () => {
  await tick();
  assert.equal(unhandled.length, 0, unhandled.map(String).join("; "));
});
