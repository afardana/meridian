// Dead-id marking after a DEFERRED code-1000 repair (ws-resubscribe.js markServerDisposed,
// tools/socket-monitor.js), real web3.js Connection against a local 127.0.0.1 server that answers
// like a real RPC node: an unsubscribe of an id the connection does not hold gets a JSON-RPC error
// (-32602 "Invalid subscription id"), and every connection numbers its subscriptions from 0 (ids
// are reused across reconnects). On such an error web3.js puts the entry back to `subscribed` and
// retries the unsubscribe at round-trip speed; with id reuse, a numeric dead-id mark collides with
// live ids. Cases:
//   (a) deferred 1000 close, then a stale pool is removed → no unsubscribe reaches the server, no loop;
//   (b) deferred 1000 close, an abnormal close before the deferred repair (the library re-subscribes
//       everything under the same small numbers), then a pool is removed → it IS unsubscribed;
//   (c) inside the deferral window a NEW pool gets the stale pool's dead id; the stale pool is
//       removed → the new pool keeps receiving its notifications, nothing is mis-routed.
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";

import { test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { Connection, Keypair } from "@solana/web3.js";
import { startRpcWsServer, waitFor, sleep } from "./ws-rpc-test-server.js";

const state = await import("../state.js");
await state.ensureStateInitialized();
const sock = await import("../tools/socket-monitor.js");
sock._setCoderForTests({ accounts: { decode: () => ({ activeId: 1 }) } });

const quiet = console.error;
let server;
const LONG = [600_000, 600_000, 600_000, 600_000, 600_000]; // the deferral window outlasts every case
before(async () => {
  console.error = () => {};
  server = await startRpcWsServer({ rttMs: 5, unknownUnsubscribe: "error", idsPerConnection: true });
});
const opened = new Map(); // pool -> position
afterEach(async () => {
  sock.setBinEventSink(null);
  for (const position of opened.values()) state.recordClose(position, "test cleanup");
  opened.clear();
  await Promise.race([sock.stopSocketMonitor(), sleep(3_000)]);
  sock._setPoolGraceMsForTests();
  sock._setCode1000RepairForTests();
  server.dropAll();
  await waitFor(() => server.openSockets() === 0, 3_000);
  await sleep(30);
});
after(async () => { await server.close(); console.error = quiet; });

// Measured figures go to the file named by WS_MEASURE_OUT when set (the runner hides stdout).
const note = (line) => { try { if (process.env.WS_MEASURE_OUT) fs.appendFileSync(process.env.WS_MEASURE_OUT, `${line}\n`); } catch { /* measurement only */ } };
const newKey = () => Keypair.generate().publicKey.toBase58();
function openPool() {
  const pool = newKey();
  const position = newKey();
  state.trackPosition({ position, pool, pool_name: "DEAD-SOL", strategy: "spot", amount_sol: 1, initial_value_usd: 1, bin_range: { min: 0, max: 60 }, active_bin: 30 });
  opened.set(pool, position);
  return pool;
}
function closePool(pool) {
  state.recordClose(opened.get(pool), "test");
  opened.delete(pool);
}
function connFor({ walletFails = false } = {}) {
  const conn = new Connection("http://127.0.0.1:9", { commitment: "confirmed", wsEndpoint: server.url });
  if (walletFails) conn.onProgramAccountChange = () => { throw new Error("Meteora PositionV2 account filters unavailable"); };
  return conn;
}
const exact = (pools, wallet) => { const c = server.accountCounts(); return pools.every((p) => c.get(p) === 1) && server.programSubs() === wallet; };
const hashOf = (conn, pool) => Object.keys(conn._subscriptionsByHash).find((h) => h.includes(pool));
const ourMarks = (conn) => [...conn._subscriptionsAutoDisposedByRpc].filter((x) => typeof x === "string");

async function startHeld(n, { walletFails = false } = {}) {
  sock._setPoolGraceMsForTests(0);
  const pools = Array.from({ length: n }, openPool);
  const conn = connFor({ walletFails });
  await sock.startSocketMonitor(conn, { walletAddress: newKey() });
  const wallet = walletFails ? 0 : 1;
  assert.ok(await waitFor(() => exact(pools, wallet) && pools.every((p) => conn._subscriptionsByHash[hashOf(conn, p)]?.state === "subscribed"), 5_000), "set up");
  return { conn, pools, wallet };
}

/** A server close with 1000 a moment after the subscribes (held < 30 s): the repair is deferred. */
async function deferredClose(conn) {
  sock._setCode1000RepairForTests({ delaysMs: LONG });
  const s0 = sock.getSocketMonitorStats();
  const conns = server.stats.connections;
  server.closeAll(1000);
  assert.ok(await waitFor(() => sock.getSocketMonitorStats().code1000_deferred_scheduled === s0.code1000_deferred_scheduled + 1, 3_000), "deferred");
  assert.ok(await waitFor(() => server.stats.connections > conns && server.openSockets() === 1 && conn._rpcWebSocketConnected === true, 3_000), "web3.js reopened");
  await sleep(30);
}

/** Unsubscribe calls reaching the server over `ms` (a retry loop runs at round-trip speed). */
async function unsubscribesOver(ms) {
  const u0 = server.stats.unsubscribeCalls;
  const e0 = server.stats.unsubscribeErrors;
  await sleep(ms);
  return { calls: server.stats.unsubscribeCalls - u0, errors: server.stats.unsubscribeErrors - e0 };
}

test("(a) deferred 1000 close, then a stale pool is removed: no unsubscribe reaches the server and nothing retries", async () => {
  const { conn, pools: [a, b] } = await startHeld(2);
  await deferredClose(conn);
  assert.ok(ourMarks(conn).length >= 3, `stale entries marked: ${ourMarks(conn).length}`);
  const u0 = server.stats.unsubscribeCalls;
  closePool(a); // grace 0: the sync removes A's callback → web3.js tears the stale entry down
  assert.ok(await waitFor(() => !sock._subscribedPoolsForTests().has(a), 3_000), "A left the monitor");
  const w = await unsubscribesOver(3_000);
  const total = server.stats.unsubscribeCalls - u0;
  note(`(a) unsubscribe calls in the 3 s after the stale removal: ${total} (error answers ${w.errors})`);
  assert.equal(total, 0, "no unsubscribe for a dead id");
  assert.equal(w.errors, 0);
  assert.equal(hashOf(conn, a), undefined, "A torn down locally");
  // the deferred repair then holds what is left, exactly once
  sock._setCode1000RepairForTests({ delaysMs: [50, 100, 200, 400, 800] });
  assert.ok(await waitFor(() => exact([b], 1) && !server.pools().has(a), 5_000), "B + wallet held after the deferred repair");
  await sleep(200);
  assert.ok(exact([b], 1));
  assert.equal(ourMarks(conn).length, 0, "every mark released once nothing is stale");
  assert.equal(sock._deadIdMarksForTests(conn).size, 0);
});

test("(b) leftover marks: deferred 1000 close, then an abnormal close before the repair (ids reused from 0) — a removed pool IS unsubscribed, no live subscription harmed", async () => {
  const { conn, pools: [a, b, c] } = await startHeld(3);
  const ids0 = [a, b, c].map((p) => server.subIds(p)[0]);
  await deferredClose(conn);
  // 1006 on the reopened socket: web3.js's implicit-close branch → every entry pending → re-sent
  server.dropAll();
  assert.ok(await waitFor(() => exact([a, b, c], 1) && [a, b, c].every((p) => conn._subscriptionsByHash[hashOf(conn, p)]?.state === "subscribed"), 6_000), "re-subscribed after the 1006");
  const ids1 = [a, b, c].map((p) => server.subIds(p)[0]);
  assert.deepEqual(ids1, ids0, "the provider handed out the same ids again (the condition for the leftover-mark collision)");
  assert.equal(ourMarks(conn).length, 0, "no mark of ours left after the 1006");
  const seen = [];
  sock.setBinEventSink((pool) => seen.push(pool));
  closePool(a);
  assert.ok(await waitFor(() => !sock._subscribedPoolsForTests().has(a), 3_000));
  const removed = await waitFor(() => !server.pools().has(a), 3_000);
  const orphans = server.pools().has(a) ? 1 : 0;
  note(`(b) orphaned server subscriptions after removing a pool: ${orphans}`);
  assert.ok(removed, "A unsubscribed on the server (no orphan)");
  await sleep(300);
  assert.ok(exact([b, c], 1), "B, C and the wallet still held exactly once");
  assert.equal(server.notify(b), 1);
  assert.equal(server.notify(c), 1);
  assert.ok(await waitFor(() => seen.includes(b) && seen.includes(c), 2_000), `live subscriptions still deliver: ${seen.length}`);
  assert.ok(!seen.includes(a));
});

test("(c) deferral-window collision: a new pool gets the stale pool's dead id; removing the stale pool leaves the new pool's notifications flowing, nothing mis-routed", async () => {
  const { conn, pools: [a, b] } = await startHeld(2, { walletFails: true });
  const deadA = server.subIds(a)[0];
  await deferredClose(conn);
  const seen = [];
  sock.setBinEventSink((pool) => seen.push(pool));
  const c = openPool(); // subscribed on the reopened socket while A and B are stale
  assert.ok(await waitFor(() => server.pools().has(c) && conn._subscriptionsByHash[hashOf(conn, c)]?.state === "subscribed", 3_000), "C subscribed");
  assert.equal(server.subIds(c)[0], deadA, "C got A's dead server id (the collision)");
  const u0 = server.stats.unsubscribeCalls;
  closePool(a);
  assert.ok(await waitFor(() => hashOf(conn, a) === undefined, 3_000), "A torn down");
  await sleep(200);
  assert.equal(server.stats.unsubscribeCalls - u0, 0, "A's removal stayed local");
  assert.ok(server.pools().has(c), "C still held on the server");
  let delivered = 0;
  for (let i = 0; i < 3; i++) { assert.equal(server.notify(c), 1); await sleep(50); }
  delivered = await waitFor(() => seen.filter((p) => p === c).length === 3, 2_000) ? 3 : seen.filter((p) => p === c).length;
  note(`(c) notifications for the new pool delivered after the stale removal: ${delivered}/3`);
  assert.equal(delivered, 3, "C's notifications keep arriving (the collision is closed)");
  assert.deepEqual([...new Set(seen)], [c], "nothing mis-routed to another pool");
  assert.equal(server.notify(b), 0, "B (stale) is not on the server until the deferred repair");
  // the deferred repair: B back, C once, A gone
  sock._setCode1000RepairForTests({ delaysMs: [50, 100, 200, 400, 800] });
  assert.ok(await waitFor(() => exact([b, c], 0) && !server.pools().has(a), 5_000), "B and C held after the deferred repair");
  await sleep(200);
  assert.ok(exact([b, c], 0));
  assert.equal(ourMarks(conn).length, 0);
});

test("marks are released on an immediate repair and on stop; a mark still carried by a stale entry is kept until web3.js consumes it", async () => {
  const { conn, pools: [a] } = await startHeld(1);
  await deferredClose(conn);
  const marked = ourMarks(conn).length;
  assert.ok(marked >= 2);
  assert.equal(sock._deadIdMarksForTests(conn).size, marked);
  // stop: the snapshot removal tears the stale entries down locally (marks consumed, nothing sent)
  const u0 = server.stats.unsubscribeCalls;
  await sock.stopSocketMonitor();
  await sleep(300);
  assert.equal(server.stats.unsubscribeCalls - u0, 0, "stop with stale entries: nothing sent for dead ids");
  assert.equal(ourMarks(conn).length, 0, "consumed by web3.js's local teardown");
  assert.ok(!server.pools().has(a));
});
