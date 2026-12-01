// The hourly `[WS_HEALTH] stats:` line (tools/socket-monitor.js), the production reader of
// getSocketMonitorStats(): logged only when a counter changed since the last line (never all-zero),
// unref'd timer cleared on stop and re-armed on start; and the health-line limiter's timer cleared on
// stop. Real web3.js Connection against a local 127.0.0.1 server; the interval is shortened.
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { Connection, Keypair } from "@solana/web3.js";
import { startRpcWsServer, waitFor, sleep } from "./ws-rpc-test-server.js";

const state = await import("../state.js");
await state.ensureStateInitialized();
const sock = await import("../tools/socket-monitor.js");
sock._setCoderForTests({ accounts: { decode: () => ({ activeId: 1 }) } });

const quiet = console.error;
const lines = [];
let server;
let clockOffset = 0;
before(async () => {
  console.error = (l) => { lines.push(String(l)); };
  server = await startRpcWsServer({ rttMs: 5 });
  sock._setClockForTests(() => Date.now() + clockOffset);
});
after(async () => {
  await Promise.race([sock.stopSocketMonitor(), sleep(3_000)]);
  server.dropAll();
  sock._setStatsLineForTests?.(); sock._resetHealthLogForTests?.(); sock._setClockForTests();
  await server.close(); console.error = quiet;
});

const newKey = () => Keypair.generate().publicKey.toBase58();
const statsLines = () => lines.filter((l) => l.includes("[WS_HEALTH] stats:"));

test("stats line: none while every counter is zero; one after a change; none while unchanged; timer unref'd, cleared on stop, re-armed on start", async () => {
  sock._setStatsLineForTests({ intervalMs: 300 });
  const position = newKey();
  const pool = newKey();
  state.trackPosition({ position, pool, pool_name: "STAT-SOL", strategy: "spot", amount_sol: 1, initial_value_usd: 1, bin_range: { min: 0, max: 60 }, active_bin: 30 });
  const conn = new Connection("http://127.0.0.1:9", { commitment: "confirmed", wsEndpoint: server.url });
  await sock.startSocketMonitor(conn, { walletAddress: newKey() });
  assert.ok(await waitFor(() => server.accountCounts().get(pool) === 1 && server.programSubs() === 1, 5_000), "set up");
  const t = sock._statsTimerForTests();
  assert.equal(t.pending, true, "armed at start");
  assert.equal(t.hasRef, false, "unref'd: never keeps the process alive");
  await sleep(800);
  assert.equal(statsLines().length, 0, "all counters zero: no line");

  clockOffset += 31_000; // held ≥ 30 s: an immediate repair
  server.closeAll(1000);
  assert.ok(await waitFor(() => statsLines().length === 1, 3_000), "one line after the change");
  const line = statsLines()[0];
  assert.match(line, /\[WS_HEALTH\] stats: code1000 closes 1 \(immediate 1, deferred 0 done \/ 0 skipped\), silent resubscribes 0 pool \/ 0 full \(0 suppressed\), call-guard deferrals \d+, health lines suppressed 0 \(event lines 0\), watched 1 subscribed 1$/);
  await sleep(1_000);
  assert.equal(statsLines().length, 1, "unchanged counters: no further line");

  await sock.stopSocketMonitor();
  assert.equal(sock._statsTimerForTests().pending, false, "cleared on stop");
  assert.equal(sock._healthLimiterStateForTests().timerPending, false, "limiter summary timer cleared on stop");
  await sleep(700);
  assert.equal(statsLines().length, 1, "nothing after the stop");

  await sock.startSocketMonitor(conn, { walletAddress: newKey() });
  assert.equal(sock._statsTimerForTests().pending, true, "re-armed on start");
  await sleep(700);
  assert.equal(statsLines().length, 1, "still unchanged after the restart");
  state.recordClose(position, "test cleanup");
  await sock.stopSocketMonitor();
  assert.equal(sock._statsTimerForTests().pending, false);
});

test("health lines through the monitor: after the window's budget is used, a close after ≥ 60 s of quiet is still logged; a burst followed by silence shows its count without a later line", async () => {
  sock._resetHealthLogForTests({ max: 2, windowMs: 5_000 });
  const position = newKey();
  const pool = newKey();
  state.trackPosition({ position, pool, pool_name: "HLTH-SOL", strategy: "spot", amount_sol: 1, initial_value_usd: 1, bin_range: { min: 0, max: 60 }, active_bin: 30 });
  const conn = new Connection("http://127.0.0.1:9", { commitment: "confirmed", wsEndpoint: server.url });
  const health = () => lines.filter((l) => /\[WS_HEALTH\] state=(connected|closed|error)/.test(l));
  const summaries = () => lines.filter((l) => /\[WS_HEALTH\] \d+ more open\/close\/error line\(s\) suppressed/.test(l));
  const h0 = health().length;
  const s0 = summaries().length;
  await sock.startSocketMonitor(conn, { walletAddress: newKey() });
  assert.ok(await waitFor(() => server.accountCounts().get(pool) === 1, 5_000), "set up");
  // two drops: open + close + open + close + open → beyond the budget of 2 they are counted
  for (let i = 0; i < 2; i++) {
    const c = server.stats.connections;
    server.dropAll();
    assert.ok(await waitFor(() => server.stats.connections > c && server.openSockets() === 1, 5_000), `reconnect ${i + 1}`);
    await sleep(30);
  }
  const logged = health().length - h0;
  assert.ok(logged <= 2, `budget: ${logged} logged`);
  // (ii) the burst is over and nothing else happens: the count appears when the window ends
  assert.ok(await waitFor(() => summaries().length > s0, 7_000), "summary emitted by the window-end timer, no later line needed");
  // (i) a new window: use its budget, then a new problem after a quiet minute is still logged
  sock._resetHealthLogForTests({ max: 1, windowMs: 10 * 60_000 });
  const c1 = server.stats.connections;
  server.dropAll(); // close (logged: budget 1) + open (counted)
  assert.ok(await waitFor(() => server.stats.connections > c1 && server.openSockets() === 1, 5_000));
  await sleep(50);
  const before = health().length;
  clockOffset += 61_000;
  server.dropAll(); // the first line after ≥ 60 s of quiet
  assert.ok(await waitFor(() => health().length > before, 3_000), "logged although the window's budget is used up");
  assert.match(health().at(-1), /state=closed/);
  state.recordClose(position, "test cleanup");
  await sock.stopSocketMonitor();
  assert.equal(sock._healthLimiterStateForTests().timerPending, false, "timer cleared on stop");
  sock._resetHealthLogForTests();
});
