import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import {
  beginActivity,
  withActivity,
  txInFlight,
  activitiesInFlight,
  waitForTxIdle,
  startDraining,
  isDraining,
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
  assert.equal(r1.waited_ms, 2000);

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

test("wiring: every wallet primitive and operation goes through withActivity", () => {
  const dlmm = read("tools/dlmm.js");
  assert.match(dlmm, /async function sendAndConfirmWithRetry\(conn, tx, signers, label, maxRetries\) \{\n  return withActivity\("dlmm_tx", \(\) => sendAndConfirmWithRetryInner\(/);
  const wallet = read("tools/wallet.js");
  for (const [fn, kind] of [["swapToken", "swap"], ["closeEmptyTokenAccount", "token_account_close"], ["burnAndCloseTokenAccount", "token_account_burn"], ["sweepEmptyTokenAccounts", "token_account_sweep"]]) {
    assert.match(wallet, new RegExp(`export async function ${fn}\\([^)]*\\) \\{\\n  return withActivity\\("${kind}", \\(\\) => ${fn}Inner\\(`), fn);
  }
  assert.match(read("tools/transfer.js"), /export async function sendSkim\(\.\.\.args\) \{\n  return withActivity\("skim_send"/);
  assert.match(read("tools/limit-order-close.js"), /export async function closeLimitOrder\(\.\.\.args\) \{\n  return withActivity\("limit_order_close"/);
  const ex = read("tools/executor.js");
  assert.match(ex, /export async function sweepWalletDust\(\.\.\.args\) \{\n  return withActivity\("dust_sweep"/);
  assert.match(ex, /return withActivity\(`tool:\$\{tool\}`, \(\) => executeToolInner\(name, args, opts\)\);/);
  // No other code path sends a transaction directly (a new one must be wrapped too).
  const sends = [];
  for (const f of ["index.js", "agent.js", ...fs.readdirSync(path.join(REPO, "tools")).map((x) => `tools/${x}`)].filter((f) => f.endsWith(".js"))) {
    read(f).split("\n").forEach((line, i) => {
      if (/sendAndConfirmTransaction\(|sendRawTransaction\(|\.sendTransaction\(|\/execute`/.test(line)) sends.push(`${f}:${i + 1}`);
    });
  }
  assert.deepEqual(sends.map((s) => s.replace(/:\d+$/, "")).sort(), [
    "tools/dlmm.js", // inside sendAndConfirmWithRetryInner
    "tools/transfer.js", // inside sendSkimInner
    "tools/wallet.js", "tools/wallet.js", "tools/wallet.js", "tools/wallet.js", // swapTokenInner (/execute) + the three token-account helpers
  ], `direct sends: ${sends.join(", ")}`);
});

test("health and shutdown: tx_in_flight reported, new tx refused, in-flight work awaited before the flush, kill_timeout above it", () => {
  const idx = read("index.js");
  assert.match(idx, /tx_in_flight: txInFlightNow\(\),\n\s+in_flight: inFlightKinds\(\),/);
  assert.match(idx, /function txInFlightNow\(\) \{\n  return txInFlight\(\) \|\| engineBusy\(\) \|\| _commandCloseInFlight \|\| _skimSendInFlight;\n\}/);
  const sd = idx.slice(idx.indexOf("async function shutdown(signal) {"), idx.indexOf('process.on("SIGINT"'));
  const order = ["startDraining();", "stopPolling();", "stopCronJobs();", "waitForTxIdle(SHUTDOWN_TX_WAIT_MS", "flushState()"].map((x) => sd.indexOf(x));
  assert.ok(order.every((v) => v > 0) && order.every((v, i) => i === 0 || v > order[i - 1]), `order ${order}`);
  const waitMs = Number(/const SHUTDOWN_TX_WAIT_MS = ([\d_]+);/.exec(idx)[1].replace(/_/g, ""));
  const killMs = Number(/kill_timeout: (\d+)/.exec(read("ecosystem.config.cjs"))[1]);
  assert.equal(waitMs, 40_000);
  assert.ok(killMs >= waitMs + 45_000, `kill_timeout ${killMs} leaves room for the wait, the snapshot and the flushes`);
});
