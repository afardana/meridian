import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { execFileSync } from "child_process";
import {
  beginActivity,
  withActivity,
  txInFlight,
  activitiesInFlight,
  waitForTxIdle,
  startDraining,
  isDraining,
  shutdownWaitMs,
  _resetTxActivityForTests,
} from "../tx-activity.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, "..");
const read = (f) => fs.readFileSync(path.join(REPO, f), "utf8");

// D2 (security audit 2026-11-30): transactions in flight, for /command/health and shutdown.

test("counter: nested operations, end() counted once, kinds sorted, released on a throw", async () => {
  _resetTxActivityForTests();
  assert.equal(txInFlight(), false);
  const a = beginActivity("tool:close_position");
  const b = beginActivity("swap");
  const c = beginActivity("swap");
  assert.deepEqual(activitiesInFlight(), ["swap", "tool:close_position"]);
  b(); b();
  assert.deepEqual(activitiesInFlight(), ["swap", "tool:close_position"]);
  c();
  assert.deepEqual(activitiesInFlight(), ["tool:close_position"]);
  a();
  assert.equal(txInFlight(), false);
  await assert.rejects(withActivity("dlmm_tx", async () => { assert.equal(txInFlight(), true); throw new Error("boom"); }), /boom/);
  assert.equal(txInFlight(), false, "released after a throw");
  assert.equal(await withActivity("dlmm_tx", async () => 7), 7);
});

test("waitForTxIdle: returns at once when idle, waits for the end, gives up at the limit", async () => {
  _resetTxActivityForTests();
  let t = 0;
  const sleep = async (ms) => { t += ms; };
  const now = () => t;
  assert.deepEqual(await waitForTxIdle(40_000, { now, sleep }), { idle: true, waited_ms: 0, still: [] });

  const end = beginActivity("tool:close_position");
  let polls = 0;
  const r1 = await waitForTxIdle(40_000, { now, sleep: async (ms) => { t += ms; if (++polls === 8) end(); } });
  assert.equal(r1.idle, true);
  assert.equal(r1.waited_ms, 800, "default poll 100 ms: returns within one poll of the end");

  t = 0;
  const stuck = beginActivity("skim_send");
  const r2 = await waitForTxIdle(3000, { now, sleep });
  assert.deepEqual(r2, { idle: false, waited_ms: 3000, still: ["skim_send"] });
  stuck();

  t = 0;
  let engine = true;
  const r3 = await waitForTxIdle(10_000, { now, sleep: async (ms) => { t += ms; if (t >= 1000) engine = false; }, isBusy: () => engine });
  assert.equal(r3.idle, true, "the engine flags count too");
});

test("the real entry points count while they run (DRY_RUN, offline) and draining refuses new tx tools only", async () => {
  _resetTxActivityForTests();
  const { executeTool, TX_TOOLS } = await import("../tools/executor.js");
  const { closeLimitOrder } = await import("../tools/limit-order-close.js");
  const { sendSkim } = await import("../tools/transfer.js");

  assert.deepEqual([...TX_TOOLS].sort(), ["claim_fees", "close_position", "deploy_position", "rebalance_position", "swap_token"]);

  let p = executeTool("close_position", { position_address: "not-an-address" });
  assert.deepEqual(activitiesInFlight(), ["tool:close_position"]);
  await p;
  assert.equal(txInFlight(), false);

  p = closeLimitOrder({ pool_address: "x", order_address: "y" });
  assert.deepEqual(activitiesInFlight(), ["limit_order_close"]);
  await p;
  assert.equal(txInFlight(), false);

  p = sendSkim({ amountSol: 0, reserveSol: 0 });
  assert.deepEqual(activitiesInFlight(), ["skim_send"]);
  await p.catch(() => {});
  assert.equal(txInFlight(), false);

  // A read-only tool is not counted.
  p = executeTool("list_strategies", {});
  assert.equal(txInFlight(), false);
  await p;

  startDraining();
  assert.equal(isDraining(), true);
  const refused = await executeTool("close_position", { position_address: "x" });
  assert.deepEqual(refused, { error: "The bot is shutting down: no new transaction is started", tool: "close_position" });
  assert.equal(txInFlight(), false, "a refused call is not counted");
  const read = await executeTool("list_strategies", {});
  assert.ok(!read.error || !/shutting down/.test(read.error), "read tools still answer while draining");
  _resetTxActivityForTests();
});

test("shutdownWaitMs: 40 s, or less when PM2's kill_timeout would cut the final flushes", () => {
  assert.equal(shutdownWaitMs(undefined), 40_000);
  assert.equal(shutdownWaitMs(""), 40_000);
  assert.equal(shutdownWaitMs("90000"), 40_000);
  assert.equal(shutdownWaitMs("10000"), 2_000, "an entry still on the old 10 s");
  assert.equal(shutdownWaitMs("5000"), 0);
  assert.equal(shutdownWaitMs("garbage"), 40_000);
  assert.equal(shutdownWaitMs("10000", { elapsedMs: 1500 }), 500, "time already spent counts");
  assert.equal(shutdownWaitMs("90000", { elapsedMs: 3000 }), 40_000);
  assert.equal(shutdownWaitMs("10000", { elapsedMs: 9000 }), 0);
  const wd = read("scripts/watchdog.js");
  const killMs = Number(/kill_timeout: (\d+)/.exec(read("ecosystem.config.cjs"))[1]);
  const wdMs = Number(/execSync\('pm2 restart meridian', \{ timeout: ([\d_]+)/.exec(wd)[1].replace(/_/g, ""));
  assert.ok(wdMs > killMs, `the watchdog waits for pm2 (${wdMs}) longer than kill_timeout (${killMs})`);
  // The restart gate moved to scripts/watchdog-core.js createRestarter() on 2026-11-30 (injected
  // clock: `t` = now at the call); behaviour is covered by test/watchdog-core.test.js.
  const core = read("scripts/watchdog-core.js");
  assert.match(core, /if \(lastRestartAt && t - lastRestartAt < staleMs\) return "grace";/, "no second restart while the new process boots");
  assert.equal((core.match(/lastRestartAt = now\(\);/g) || []).length, 2, "set after a restart and after a timed-out one");
  assert.match(core, /if \(e\.code === 'ETIMEDOUT' \|\| e\.signal === 'SIGTERM'\) \{\n(?:\s+\/\/[^\n]*\n)+\s+restartTimestamps\.push\(t\);/);
  assert.match(wd, /staleMs: STALE_THRESHOLD_MS,/, "the grace is the stale threshold");
});

test("draining: the sweepers start nothing new, self_update goes through shutdown under PM2", async () => {
  _resetTxActivityForTests();
  startDraining();
  const { sweepWalletDust } = await import("../tools/executor.js");
  const { sweepEmptyTokenAccounts } = await import("../tools/wallet.js");
  assert.deepEqual(await sweepWalletDust(), { swept: [], skipped_large: [], reclaimed_atas: 0 });
  assert.deepEqual(await sweepEmptyTokenAccounts(), { closed: 0, reclaimed_sol: 0, found: 0 });
  assert.equal(txInFlight(), false);
  _resetTxActivityForTests();
  const ex = read("tools/executor.js");
  assert.match(ex, /self_update: async \(\) => \{\n    if \(isDraining\(\)\) return/);
  assert.match(ex, /process\.kill\(process\.pid, "SIGTERM"\);\n\s+setTimeout\(\(\) => process\.exit\(0\), 120_000\)\.unref\(\);/);
  const idx = read("index.js");
  const sd = idx.slice(idx.indexOf("async function shutdown(signal) {"), idx.indexOf('process.on("SIGINT"'));
  // The order lives in shutdown-sequence.js (test/shutdown-sequence.test.js drives it): the complete
  // flush runs before the wait (short kill_timeout), and the wait only with a wallet operation in flight.
  const seq = read("shutdown-sequence.js");
  const body = seq.slice(seq.indexOf("export async function runShutdownSequence("));
  assert.ok(body.indexOf('await completeFlush("earlyFlush")') < body.indexOf('runAsync("waitForTx"'), "a flush before the wait (short kill_timeout)");
  assert.match(body, /if \(inFlight\) await runAsync\("waitForTx", d\.waitForTx,/);
  assert.match(sd, /shutdownWaitMs\(process\.env\.kill_timeout/);
  assert.match(sd, /\n    walletOpInFlight,\n/);
  assert.doesNotMatch(sd, /engineBusy\(\)/, "an engine cycle alone does not hold the shutdown");
  assert.match(sd, /isBusy: \(\) => _commandCloseInFlight \|\| _skimSendInFlight, pollMs: 100/);
});

test("draining: skim send, limit-order close and token-account close / burn refuse in their own shape; a run started before is untouched", async () => {
  _resetTxActivityForTests();
  const os = await import("os");
  const { sendSkim } = await import("../tools/transfer.js");
  const { closeLimitOrder } = await import("../tools/limit-order-close.js");
  const { closeEmptyTokenAccount, burnAndCloseTokenAccount } = await import("../tools/wallet.js");

  // Started BEFORE draining: the inner function runs and answers as usual.
  const pLo = closeLimitOrder({ pool_address: "x", order_address: "y" });
  const pSkim = sendSkim({ amountSol: 0, reserveSol: 0 });
  startDraining();
  assert.equal((await pLo).code, "invalid_input", "a limit-order close already running is untouched");
  const skimBefore = await pSkim.catch((e) => ({ thrown: e.message }));
  assert.ok(!/shutting down/.test(JSON.stringify(skimBefore)), "a skim send already running is untouched");

  // Started AFTER draining: refused, nothing counted, nothing sent, no journal line.
  const journalDir = fs.mkdtempSync(path.join(os.tmpdir(), "skim-journal-"));
  const journalFile = path.join(journalDir, "skim-journal.jsonl");
  const skim = await sendSkim({ amountSol: 0.5, reserveSol: 0.1 }, { journalFile });
  assert.deepEqual(skim, { status: "refused", amountSol: 0.5, error: "the bot is shutting down" });
  assert.equal(fs.existsSync(journalFile), false, "no journal line for a refused skim");
  assert.deepEqual(await closeLimitOrder({ pool_address: "x", order_address: "y" }), { success: false, error: "The bot is shutting down: no new transaction is started", code: "shutting_down" });
  for (const fn of [closeEmptyTokenAccount, burnAndCloseTokenAccount]) {
    assert.deepEqual(await fn("So11111111111111111111111111111111111111112"), { success: false, reason: "The bot is shutting down: no new transaction is started" });
  }
  assert.equal(txInFlight(), false);
  fs.rmSync(journalDir, { recursive: true, force: true });
  _resetTxActivityForTests();
});

test("wiring: every wallet primitive and operation goes through withActivity", () => {
  const dlmm = read("tools/dlmm.js");
  assert.match(dlmm, /async function sendAndConfirmWithRetry\(conn, tx, signers, label, maxRetries, opts\) \{\n  return withActivity\("dlmm_tx", \(\) => sendAndConfirmWithRetryInner\(conn, tx, signers, label, maxRetries, opts\)\);/);
  const wallet = read("tools/wallet.js");
  for (const [fn, kind] of [["swapToken", "swap"], ["closeEmptyTokenAccount", "token_account_close"], ["burnAndCloseTokenAccount", "token_account_burn"], ["sweepEmptyTokenAccounts", "token_account_sweep"]]) {
    assert.match(wallet, new RegExp(`export async function ${fn}\\([^)]*\\) \\{\\n(?:  if \\(isDraining\\(\\)\\) return [^\\n]+\\n)?  return withActivity\\("${kind}", \\(\\) => ${fn}Inner\\(`), fn);
  }
  assert.match(read("tools/transfer.js"), /export async function sendSkim\(\.\.\.args\) \{\n[\s\S]{0,400}?if \(isDraining\(\)\) \{[\s\S]{0,300}?\n  \}\n  return withActivity\("skim_send"/);
  assert.match(read("tools/limit-order-close.js"), /export async function closeLimitOrder\(\.\.\.args\) \{\n(?:  \/\/[^\n]*\n)?  if \(isDraining\(\)\) return [^\n]+\n  return withActivity\("limit_order_close"/);
  const ex = read("tools/executor.js");
  assert.match(ex, /export async function sweepWalletDust\(\.\.\.args\) \{\n  if \(isDraining\(\)\) return [^\n]+\n  return withActivity\("dust_sweep"/);
  assert.match(ex, /return withActivity\(`tool:\$\{tool\}`, \(\) => executeToolInner\(name, args, opts\)\);/);
  // No other code path sends a transaction directly (a new one must be wrapped too).
  const sends = [];
  const tracked = execFileSync("git", ["ls-files", "*.js", "*.mjs", "*.cjs"], { cwd: REPO, encoding: "utf8" }).split("\n")
    .filter((f) => f && !f.startsWith("test/") && f !== "tx-activity.js");
  for (const f of tracked) {
    read(f).split("\n").forEach((line, i) => {
      if (/^\s*(\/\/|\*)/.test(line)) return;
      if (/\bsend\w*Transaction\w*\(|sendBundle\b|["'`]sendTransaction["'`]|\/execute\b/.test(line)) sends.push(`${f}:${i + 1}`);
    });
  }
  assert.deepEqual(sends.map((s) => s.replace(/:\d+$/, "")).sort(), [
    "tools/dlmm.js", // inside sendAndConfirmWithRetryInner
    "tools/transfer.js", // inside sendSkimInner
    "tools/wallet.js", "tools/wallet.js", "tools/wallet.js", "tools/wallet.js", // swapTokenInner (/execute) + the three token-account helpers
    "tx-resend.js", "tx-resend.js", // sendSignedWithResend: first send + re-send; called only from sendAndConfirmWithRetryInner (test/tx-resend.test.js)
  ], `direct sends: ${sends.join(", ")}`);
});

test("health and shutdown: tx_in_flight reported, new tx refused, in-flight work awaited before the flush, kill_timeout above it", () => {
  const idx = read("index.js");
  assert.match(idx, /tx_in_flight: walletOpInFlight\(\),\n\s+in_flight: inFlightKinds\(\),/);
  // tx_in_flight = real wallet operations only; the cycle state stays in `busy` (the dashboard's
  // F4 guard refuses a restart on busy OR tx_in_flight) and in the in_flight kinds.
  assert.match(idx, /function walletOpInFlight\(\) \{\n  return txInFlight\(\) \|\| _commandCloseInFlight \|\| _skimSendInFlight;\n\}/);
  assert.match(idx, /busy: engineBusy\(\),/);
  assert.match(idx, /if \(_managementBusy\) kinds\.push\("management_cycle"\);/);
  const sd = idx.slice(idx.indexOf("async function shutdown(signal) {"), idx.indexOf('process.on("SIGINT"'));
  // index.js wires startDraining first and the stops before anything awaited; the sequence runs
  // draining → stops → early flush → wait → final flush → socket stop → exit (shutdown-sequence.js).
  const order = ["startDraining,", "stopPolling()", "schedulerStopSteps()", "waitForTxIdle(waitMs"].map((x) => sd.indexOf(x));
  assert.ok(order.every((v) => v > 0) && order.every((v, i) => i === 0 || v > order[i - 1]), `order ${order}`);
  const seq = read("shutdown-sequence.js");
  const body = seq.slice(seq.indexOf("export async function runShutdownSequence("));
  const seqOrder = ['runSync("startDraining"', "d.stopSteps", 'completeFlush("earlyFlush")', 'runAsync("waitForTx"', 'completeFlush("finalFlush")', "d.stopSocketMonitor()", "d.exit(0)"].map((x) => body.indexOf(x));
  assert.ok(seqOrder.every((v) => v > 0) && seqOrder.every((v, i) => i === 0 || v > seqOrder[i - 1]), `sequence order ${seqOrder}`);
  const waitMs = Number(/const SHUTDOWN_TX_WAIT_MS = ([\d_]+);/.exec(idx)[1].replace(/_/g, ""));
  const killMs = Number(/kill_timeout: (\d+)/.exec(read("ecosystem.config.cjs"))[1]);
  assert.equal(waitMs, 40_000);
  assert.ok(killMs >= waitMs + 45_000, `kill_timeout ${killMs} leaves room for the wait, the snapshot and the flushes`);
});
