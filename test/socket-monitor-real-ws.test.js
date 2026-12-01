// Socket monitor with the REAL web3.js Connection, rpc-websockets client and ws against a local
// 127.0.0.1 JSON-RPC WebSocket server (test/ws-rpc-test-server.js; port 0, closed in `after`).
//   1. the wallet PositionV2 subscription cannot be created → open pools are still subscribed
//   2. a 24 h refused-connection outage with new pools opened during it: connection attempts stay
//      within the back-off's own count + one per change of the pool set; once the server is back
//      every pool is subscribed (mocked setTimeout / setInterval / Date drive the library's own
//      reconnect timer; the socket I/O is real)
//   3. web3.js's own idle close (no subscription for > 500 ms) is not counted as a failure by the
//      back-off, and a new position afterwards is subscribed
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";

import { test, before, after, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { Connection, Keypair } from "@solana/web3.js";
import { startRpcWsServer, waitFor, sleep } from "./ws-rpc-test-server.js";
import { attemptsInOutage } from "../ws-backoff.js";

const state = await import("../state.js");
await state.ensureStateInitialized();
const sock = await import("../tools/socket-monitor.js");
sock._setCoderForTests({ accounts: { decode: () => ({ activeId: 1 }) } });

const quiet = console.error;
let server;
before(async () => { console.error = () => {}; server = await startRpcWsServer({ rttMs: 2 }); });
afterEach(async () => {
  mock.timers.reset();
  await sock.stopSocketMonitor();
  sock._setPoolGraceMsForTests();
  server.setRefuse(false);
  // Let web3.js idle-close the stopped client with REAL timers before the next test may mock them
  // (its 'close' → _wsOnClose, which clears its 5 s ping interval, is emitted through setTimeout).
  await waitFor(() => server.openSockets() === 0, 3_000);
  await sleep(20);
});
after(async () => { await server.close(); console.error = quiet; });

const newKey = () => Keypair.generate().publicKey.toBase58();
const opened = [];
function openPosition(pool = newKey()) {
  const position = newKey();
  state.trackPosition({ position, pool, pool_name: "WS-SOL", strategy: "spot", amount_sol: 1, initial_value_usd: 1, bin_range: { min: 0, max: 60 }, active_bin: 30 });
  opened.push(position);
  return { position, pool };
}
function closeAll() { while (opened.length) state.recordClose(opened.pop(), "test cleanup"); }
afterEach(() => closeAll());
const connFor = ({ walletFails = false } = {}) => {
  const conn = new Connection("http://127.0.0.1:9", { commitment: "confirmed", wsEndpoint: server.url });
  if (walletFails) conn.onProgramAccountChange = () => { throw new Error("Meteora PositionV2 account filters unavailable"); };
  return conn;
};

test("wallet PositionV2 subscription cannot be created: the open pools are still subscribed (nothing else would open the socket)", async () => {
  const { pool } = openPosition();
  const conn = connFor({ walletFails: true });
  await sock.startSocketMonitor(conn, { walletAddress: newKey() });
  sock.requestSocketSync("startup");
  assert.ok(await waitFor(() => server.pools().has(pool), 5_000), "pool subscribed on the server within 5 s");
  assert.equal(server.programSubs(), 0);
  assert.equal(sock._walletSubscriptionForTests(), null);
});

test("24 h refused outage with pools opened during it: attempts ≤ back-off count + 1 per pool-set change; all pools subscribed when the server returns", async () => {
  const realNow = Date.now();
  mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: realNow });
  const first = openPosition();
  const conn = connFor();
  const ws = conn._rpcWebSocket;
  await sock.startSocketMonitor(conn, { walletAddress: newKey() });
  const pools = new Set([first.pool]);
  const held = () => [...pools].every((p) => server.pools().has(p)) && server.programSubs() === 1;
  for (let i = 0; i < 40 && !held(); i++) { mock.timers.tick(300); await sleep(25); }
  assert.ok(held(), "set up before the outage");

  // Outage: every new connection is refused; the open one is dropped (1006).
  server.setRefuse(true);
  server.dropAll();
  assert.ok(await waitFor(() => ws.socket === undefined, 3_000), "client saw the drop");
  const backoff = sock._reconnectBackoffForTests();
  assert.ok(backoff?.installed, "back-off installed on the real client");
  const startUpgrades = server.stats.upgrades;
  const DAY = 24 * 3600_000;
  const t0 = Date.now();
  const changeAt = [2, 7, 12, 18].map((h) => t0 + h * 3600_000); // pool-set changes during the outage
  let lastTimer = null;
  let dueAt = null;
  while (Date.now() - t0 < DAY) {
    // let the real socket I/O of an attempt finish (refused → socket cleared, next timer scheduled)
    await waitFor(() => ws.socket === undefined, 2_000, 1);
    if (ws.reconnect_timer_id !== lastTimer) {
      lastTimer = ws.reconnect_timer_id;
      dueAt = Date.now() + (backoff.last()?.delay_ms ?? 1_000);
    }
    if (changeAt.length && Date.now() >= changeAt[0]) {
      changeAt.shift();
      pools.add(openPosition().pool); // adoption during the outage → urgent sync → one connect()
    }
    const nextChange = changeAt.length ? changeAt[0] : Infinity;
    const step = Math.max(1, Math.min(dueAt - Date.now(), nextChange - Date.now(), t0 + DAY - Date.now()));
    mock.timers.tick(step);
    await sleep(0);
  }
  const attempts = server.stats.upgrades - startUpgrades;
  const changes = 4;
  const lo = attemptsInOutage(DAY, { jitterFactor: 1 });   // 1,448 (fewest, no jitter)
  const hi = attemptsInOutage(DAY, { jitterFactor: 0.8 }); // 1,808 (most, max jitter)
  assert.ok(attempts >= lo - 1, `attempts ${attempts} ≥ ${lo - 1}`);
  assert.ok(attempts <= hi + 1 + changes, `attempts ${attempts} ≤ back-off ${hi} + 1 + ${changes} changes`);
  assert.equal(sock._subscribedPoolsForTests().size >= pools.size, true, "the monitor recorded every new pool during the outage");

  // Server back: the next scheduled attempt connects and web3.js subscribes everything it holds.
  server.setRefuse(false);
  for (let i = 0; i < 200 && !held(); i++) {
    await waitFor(() => ws.socket === undefined || ws.ready === true, 2_000);
    mock.timers.tick(ws.ready ? 300 : 60_000);
    await sleep(20);
  }
  assert.ok(held(), `after the outage every pool (${pools.size}) and the wallet are subscribed on the server`);
});

test("web3.js idle close (no subscription for > 500 ms) is not a back-off failure; a new position afterwards is subscribed", async () => {
  sock._setPoolGraceMsForTests(0); // drop the closed pool at once so the socket goes idle
  const a = openPosition();
  const conn = connFor({ walletFails: true }); // no wallet subscription: the pool is the only one
  const ws = conn._rpcWebSocket;
  await sock.startSocketMonitor(conn, { walletAddress: newKey() });
  assert.ok(await waitFor(() => server.pools().has(a.pool), 5_000));
  state.recordClose(a.position, "test");
  opened.splice(opened.indexOf(a.position), 1);
  assert.ok(await waitFor(() => server.openSockets() === 0 && ws.socket === undefined, 6_000), "web3.js closed the idle socket");
  assert.equal(ws.current_reconnects, 0, "an explicit (1000) close schedules no reconnect");
  assert.equal(sock._reconnectBackoffForTests().last(), null, "the back-off scheduled nothing");
  const b = openPosition();
  assert.ok(await waitFor(() => server.pools().has(b.pool), 5_000), "new position subscribed (web3.js reopened the socket)");
  // A real drop now is failure #1 of a fresh streak (1 s), not a continuation counting the idle close.
  server.dropAll();
  assert.ok(await waitFor(() => sock._reconnectBackoffForTests().last() != null, 3_000));
  assert.deepEqual({ ...sock._reconnectBackoffForTests().last(), after_open: undefined }, { attempt: 1, delay_ms: 1_000, after_open: undefined });
  assert.ok(await waitFor(() => server.pools().has(b.pool), 5_000), "resubscribed after the reconnect");
});
