// A SERVER close with code 1000 (normal closure) of a socket whose subscriptions had been held
// ≥ 30 s (the immediate repair; the rate bound is test/socket-code1000-bound.test.js), real web3.js Connection + rpc-websockets + ws
// against a local 127.0.0.1 server (test/ws-rpc-test-server.js). web3.js 1.98.4 reconnects after
// it without re-sending its subscriptions (they stay `subscribed`); the monitor must put them back
// so the SERVER holds exactly the open pools + 1 wallet subscription again, with no duplicate.
// Also: web3.js's own idle close and a monitor stop are not treated as server-initiated; a close
// during a sync, during a stop→start, and twice in a row. (The every-2-s flapping server is
// test/socket-code1000-flap.test.js.)
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";

import { test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { Connection, Keypair } from "@solana/web3.js";
import { startRpcWsServer, waitFor, sleep } from "./ws-rpc-test-server.js";

const state = await import("../state.js");
await state.ensureStateInitialized();
const sock = await import("../tools/socket-monitor.js");
sock._setCoderForTests({ accounts: { decode: () => ({ activeId: 1 }) } });

const quiet = console.error;
let server;
// The immediate repair applies to subscriptions held ≥ 30 s (code1000-repair.js); these tests age
// the socket through the monitor's injected clock instead of waiting (ageSocket()).
let clockOffset = 0;
const ageSocket = (ms = 31_000) => { clockOffset += ms; };
before(async () => { console.error = () => {}; server = await startRpcWsServer({ rttMs: 5 }); sock._setClockForTests(() => Date.now() + clockOffset); });
const opened = [];
afterEach(async () => {
  while (opened.length) state.recordClose(opened.pop(), "test cleanup");
  await sock.stopSocketMonitor();
  sock._setPoolGraceMsForTests();
  await waitFor(() => server.openSockets() === 0, 3_000);
  await sleep(20);
});
after(async () => { sock._setClockForTests(); await server.close(); console.error = quiet; });

const newKey = () => Keypair.generate().publicKey.toBase58();
function openPositions(n) {
  return Array.from({ length: n }, () => {
    const pool = newKey();
    const position = newKey();
    state.trackPosition({ position, pool, pool_name: "C1000-SOL", strategy: "spot", amount_sol: 1, initial_value_usd: 1, bin_range: { min: 0, max: 60 }, active_bin: 30 });
    opened.push(position);
    return pool;
  });
}
const connFor = ({ walletFails = false } = {}) => {
  const conn = new Connection("http://127.0.0.1:9", { commitment: "confirmed", wsEndpoint: server.url });
  if (walletFails) conn.onProgramAccountChange = () => { throw new Error("Meteora PositionV2 account filters unavailable"); };
  return conn;
};
/** Server holds exactly `pools` once each and `wallet` program subscriptions; the monitor map agrees. */
function exact(pools, wallet) {
  const c = server.accountCounts();
  const map = sock._subscribedPoolsForTests();
  const ours = [...c.keys()].filter((p) => pools.includes(p));
  return ours.length === pools.length && ours.every((p) => c.get(p) === 1) && server.programSubs() === wallet
    && pools.every((p) => map.has(p)) && map.size === pools.length;
}
async function startHeld(nPools, { walletFails = false } = {}) {
  const pools = openPositions(nPools);
  const conn = connFor({ walletFails });
  await sock.startSocketMonitor(conn, { walletAddress: newKey() });
  assert.ok(await waitFor(() => exact(pools, walletFails ? 0 : 1), 5_000), "set up");
  return { pools, conn };
}

for (const nPools of [0, 1, 7]) {
  test(`server closes with 1000 while ${nPools} pool(s) + the wallet are held → within 3 s the server holds them again exactly once`, async () => {
    const { pools } = await startHeld(nPools);
    const before = sock.getSocketMonitorStats?.().code1000_closes; // optional: lets this test run against a monitor without stats (base check)
    const conns = server.stats.connections;
    ageSocket();
    server.closeAll(1000);
    assert.ok(await waitFor(() => server.stats.connections > conns, 3_000), "web3.js reconnected");
    assert.ok(await waitFor(() => exact(pools, 1), 3_000), `server re-holds ${nPools} pool(s) + wallet: pools=${JSON.stringify([...server.accountCounts().values()])} prog=${server.programSubs()}`);
    await sleep(300);
    assert.ok(exact(pools, 1), "still exact (no duplicate) after settling");
    assert.equal(sock.getSocketMonitorStats().code1000_closes, before + 1);
    assert.equal(server.stats.connections, conns + 1, "one reconnect");
  });
}

test("web3.js's own idle close (code 1000, nothing left) and a monitor stop are not treated as server-initiated", async () => {
  sock._setPoolGraceMsForTests(0);
  const { pools } = await startHeld(1, { walletFails: true });
  const base = sock.getSocketMonitorStats();
  state.recordClose(opened.pop(), "test");
  assert.ok(await waitFor(() => server.openSockets() === 0, 6_000), "web3.js idle-closed the socket");
  await sleep(50);
  assert.equal(sock.getSocketMonitorStats().code1000_closes, base.code1000_closes, "idle close: no resubscribe");
  assert.equal(sock.getSocketMonitorStats().stale_state_at_start, base.stale_state_at_start);
  assert.ok(!server.pools().has(pools[0]));
  // a monitor stop (its removals end in web3.js's idle close) is not either
  const again = openPositions(1);
  assert.ok(await waitFor(() => server.pools().has(again[0]), 5_000));
  await sock.stopSocketMonitor();
  assert.ok(await waitFor(() => server.openSockets() === 0, 6_000), "idle close after stop");
  assert.equal(sock.getSocketMonitorStats().code1000_closes, base.code1000_closes, "stop: no resubscribe");
});

test("a 1000-close during a sync (new pools being subscribed) ends with every pool + wallet held once", async () => {
  const { pools } = await startHeld(2);
  ageSocket();
  const extra = openPositions(3); // urgent sync in 250 ms
  await sleep(250);
  server.closeAll(1000);
  const all = [...pools, ...extra];
  assert.ok(await waitFor(() => exact(all, 1), 4_000), "all held after the close");
  await sleep(300);
  assert.ok(exact(all, 1));
});

test("a 1000-close during a stop→start on the same Connection ends with every pool + wallet held once", async () => {
  const { pools, conn } = await startHeld(3);
  const wallet = newKey();
  const stopP = sock.stopSocketMonitor();
  server.closeAll(1000); // arrives while no monitor is attached
  await sleep(30);
  await sock.startSocketMonitor(conn, { walletAddress: wallet });
  await stopP;
  assert.ok(await waitFor(() => exact(pools, 1), 4_000), `held after restart: ${JSON.stringify([...server.accountCounts().values()])} prog=${server.programSubs()}`);
  await sleep(700);
  assert.ok(exact(pools, 1));
});

test("two 1000-closes in a row: each re-established, one reconnect each, no duplicate", async () => {
  const { pools } = await startHeld(2);
  const conns = server.stats.connections;
  ageSocket();
  server.closeAll(1000);
  assert.ok(await waitFor(() => server.stats.connections >= conns + 1 && exact(pools, 1), 3_000));
  await sleep(50);
  ageSocket();
  server.closeAll(1000);
  assert.ok(await waitFor(() => server.stats.connections >= conns + 2 && exact(pools, 1), 3_000));
  await sleep(300);
  assert.ok(exact(pools, 1));
  assert.equal(server.stats.connections, conns + 2);
});

