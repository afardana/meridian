// The socket monitor with the call guard (ws-call-guard.js), REAL web3.js Connection against a local
// 127.0.0.1 server: the sequences that froze the live monitor (an un-awaited stop→start or a sync
// whose subscribe / unsubscribe lands while the socket is closing or closed-but-not-yet-reported),
// healthy reconnects (guard vs no guard: no subscription lost or delayed), and shutdown's stop.
//
// Each trigger is placed deterministically INSIDE the library window by running it from the raw
// ws socket's own 'close' listener (rpc-websockets reports the close to web3.js only one timer turn
// later). A spin is detected by an outer call() counter: past SPIN_LIMIT it returns a promise that
// never settles, which ends web3.js's retry chain (a throw would be caught and retried), so a
// regression fails fast instead of freezing the runner.
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";

import { test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { Connection, Keypair } from "@solana/web3.js";
import { startRpcWsServer, waitFor, sleep } from "./ws-rpc-test-server.js";
import { callGuardStats, isCallGuarded, _setCallGuardEnabledForTests } from "../ws-call-guard.js";

const state = await import("../state.js");
await state.ensureStateInitialized();
const sock = await import("../tools/socket-monitor.js");
sock._setCoderForTests({ accounts: { decode: () => ({ activeId: 1 }) } });

const SPIN_LIMIT = 2_000;
const quiet = console.error;
let server;
const opened = [];
const conns = [];
before(async () => { console.error = () => {}; server = await startRpcWsServer({ rttMs: 3 }); });
afterEach(async () => {
  _setCallGuardEnabledForTests(true);
  server.setRefuse(false);
  while (opened.length) state.recordClose(opened.pop(), "test cleanup");
  await Promise.race([sock.stopSocketMonitor(), sleep(3_000)]);
  for (const c of conns.splice(0)) {
    try { c._updateSubscriptions = async () => {}; c._rpcWebSocket.reconnect = false; clearTimeout(c._rpcWebSocket.reconnect_timer_id); c._rpcWebSocket.close(); } catch { /* gone */ }
  }
  server.dropAll();
  await waitFor(() => server.openSockets() === 0, 2_000);
  await sleep(20);
});
after(async () => { await server.close(); console.error = quiet; });

const newKey = () => Keypair.generate().publicKey.toBase58();
function openPositions(n) {
  return Array.from({ length: n }, () => {
    const pool = newKey();
    const position = newKey();
    state.trackPosition({ position, pool, pool_name: "GUARD-SOL", strategy: "spot", amount_sol: 1, initial_value_usd: 1, bin_range: { min: 0, max: 60 }, active_bin: 30 });
    opened.push(position);
    return pool;
  });
}
const held = (pools, wallet = 1) => pools.every((p) => server.pools().has(p)) && server.programSubs() === wallet;

/** Monitor with 3 pools + wallet on a fresh Connection; an outer call counter that stops a spin. */
async function startMonitor({ guard = true, nPools = 3 } = {}) {
  const pools = openPositions(nPools);
  _setCallGuardEnabledForTests(guard);
  const conn = new Connection("http://127.0.0.1:9", { commitment: "confirmed", wsEndpoint: server.url });
  conns.push(conn);
  const wallet = newKey();
  await sock.startSocketMonitor(conn, { walletAddress: wallet });
  _setCallGuardEnabledForTests(true);
  assert.equal(isCallGuarded(conn._rpcWebSocket), guard);
  assert.ok(await waitFor(() => held(pools), 5_000), "set up");
  await sleep(30);
  const ws = conn._rpcWebSocket;
  const counter = { calls: 0, spun: false };
  const inner = ws.call;
  ws.call = function counted(...args) {
    counter.calls++;
    if (counter.calls > SPIN_LIMIT) { counter.spun = true; return new Promise(() => {}); }
    return inner.apply(this, args);
  };
  return { conn, ws, pools, wallet, counter };
}
/** Run `inWindow` from the raw socket's own 'close' listener, then close the socket from the server. */
function closeWith(ws, code, inWindow) {
  ws.socket.once("close", () => { try { inWindow(); } catch { /* the test asserts */ } });
  if (code === 1006) server.dropAll(); else server.closeAll(code);
}
/** A timer scheduled now must fire in time (the event loop is not starved). */
function loopWatch() {
  const t0 = performance.now();
  const w = { firedAt: null };
  setTimeout(() => { w.firedAt = performance.now() - t0; }, 100);
  return w;
}

test("abrupt drop (1006) during an un-awaited stop→start on the same Connection: no spin, everything held again", async () => {
  const { conn, ws, pools, wallet, counter } = await startMonitor();
  const watch = loopWatch();
  closeWith(ws, 1006, () => {
    void sock.stopSocketMonitor(); // stopCronJobs(): not awaited
    void sock.startSocketMonitor(conn, { walletAddress: wallet }).then(() => sock.requestSocketSync("startup", { urgent: true }));
  });
  assert.ok(await waitFor(() => watch.firedAt != null, 1_000, 5), "event loop alive");
  assert.ok(watch.firedAt < 500, `timer fired after ${watch.firedAt} ms`);
  assert.equal(counter.spun, false, `${counter.calls} calls`);
  assert.ok(await waitFor(() => held(pools), 6_000), "pools + wallet held after the reconnect");
});

test("server close 1000 during an un-awaited stop→start with a new subscription (a new wallet key): no spin", async () => {
  const { conn, ws, counter } = await startMonitor();
  const watch = loopWatch();
  closeWith(ws, 1000, () => {
    void sock.stopSocketMonitor();
    void sock.startSocketMonitor(conn, { walletAddress: newKey() });
  });
  assert.ok(await waitFor(() => watch.firedAt != null, 1_000, 5));
  assert.ok(watch.firedAt < 500, `timer fired after ${watch.firedAt} ms`);
  assert.equal(counter.spun, false, `${counter.calls} calls`);
});

for (const code of [1000, 1006]) {
  test(`a sync subscribing a new pool at the moment of a ${code === 1000 ? "1000 close" : "1006 drop"}: no spin${code === 1006 ? "; the new pool is held after the reconnect" : ""}`, async () => {
    const { ws, pools, counter } = await startMonitor();
    const watch = loopWatch();
    let extra = null;
    closeWith(ws, code, () => {
      extra = openPositions(1);
      void sock.syncSocketSubscriptions(state.getTrackedPositions(true)); // as a due sync timer would
    });
    assert.ok(await waitFor(() => watch.firedAt != null, 1_000, 5));
    assert.ok(watch.firedAt < 500, `timer fired after ${watch.firedAt} ms`);
    assert.equal(counter.spun, false, `${counter.calls} calls`);
    // 1006: the library's implicit-close branch set every entry pending; nothing is dropped.
    // 1000: web3.js does not resubscribe after a normal closure at all (a separate, pre-existing gap).
    if (code === 1006) assert.ok(await waitFor(() => held([...pools, ...extra]), 6_000), "all held after the reconnect");
  });
}

test("shutdown's stop (stopSocketMonitor as stopCronJobs calls it) inside the window of a 1000 close and a 1006 drop: no spin", async () => {
  for (const code of [1000, 1006]) {
    const { ws, counter } = await startMonitor();
    const watch = loopWatch();
    closeWith(ws, code, () => { void sock.stopSocketMonitor(); });
    assert.ok(await waitFor(() => watch.firedAt != null, 1_000, 5), `code ${code}: event loop alive`);
    assert.ok(watch.firedAt < 500);
    assert.equal(counter.spun, false, `code ${code}: ${counter.calls} calls`);
    while (opened.length) state.recordClose(opened.pop(), "next round");
    await waitFor(() => server.openSockets() === 0, 2_000);
  }
});

/** Time from the client's socket 'open' to every pool + the wallet held on the server. */
async function reopenToHeld({ guard, downMs = 0, addDuringOutage = false }) {
  const { conn, ws, pools } = await startMonitor({ guard });
  const d0 = callGuardStats().deferred;
  let openedAt = null;
  ws.on("open", () => { if (openedAt == null) openedAt = performance.now(); });
  let want = pools;
  if (downMs) server.setRefuse(true);
  server.dropAll();
  if (addDuringOutage) {
    await sleep(50);
    want = [...pools, ...openPositions(1)];
    void sock.syncSocketSubscriptions(state.getTrackedPositions(true)); // an adoption during the outage
  }
  if (downMs) { await sleep(downMs); server.setRefuse(false); }
  assert.ok(await waitFor(() => openedAt != null, 40_000, 2), "reopened");
  assert.ok(await waitFor(() => held(want), 5_000, 1), "all held after the reopen");
  const ms = performance.now() - openedAt;
  void conn;
  return { ms, deferred: callGuardStats().deferred - d0 };
}

test("healthy reconnect after a 1006 drop: every pool + the wallet held again as fast as without the guard; the guard never engages", async () => {
  const unguarded = await reopenToHeld({ guard: false });
  while (opened.length) state.recordClose(opened.pop(), "next round");
  await Promise.race([sock.stopSocketMonitor(), sleep(3_000)]);
  const guarded = await reopenToHeld({ guard: true });
  assert.equal(guarded.deferred, 0, "no call was deferred: web3.js calls only on an open socket after a reconnect");
  assert.ok(guarded.ms <= unguarded.ms + 25, `reopen→held: guarded ${guarded.ms.toFixed(1)} ms vs unguarded ${unguarded.ms.toFixed(1)} ms`);
});

test("a subscribe requested while the socket is down (adoption during an outage) is held after the reconnect, no later than without the guard (+ ≤ 50 ms)", async () => {
  const unguarded = await reopenToHeld({ guard: false, downMs: 600, addDuringOutage: true });
  while (opened.length) state.recordClose(opened.pop(), "next round");
  await Promise.race([sock.stopSocketMonitor(), sleep(3_000)]);
  const guarded = await reopenToHeld({ guard: true, downMs: 600, addDuringOutage: true });
  assert.equal(guarded.deferred, 0, "while the socket is down web3.js connect()s instead of calling");
  assert.ok(guarded.ms <= unguarded.ms + 50, `reopen→held: guarded ${guarded.ms.toFixed(1)} ms vs unguarded ${unguarded.ms.toFixed(1)} ms`);
});

test("no subscribe is dropped: a call deferred while the socket is CLOSING (abnormal close code) is re-sent by web3.js after the reconnect", async () => {
  const { ws, pools, counter } = await startMonitor();
  const d0 = callGuardStats().deferred;
  ws.socket.close(4001); // CLOSING now; close event later with 4001 → implicit close → every entry pending
  const extra = openPositions(1);
  void sock.syncSocketSubscriptions(state.getTrackedPositions(true));
  assert.ok(await waitFor(() => held([...pools, ...extra]), 6_000), "everything incl. the new pool held after the reconnect");
  assert.ok(callGuardStats().deferred > d0, "the guard engaged while CLOSING");
  assert.equal(counter.spun, false);
});
