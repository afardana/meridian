// The call guard (ws-call-guard.js) with the REAL web3.js Connection, rpc-websockets client and ws
// against a local 127.0.0.1 server (test/ws-rpc-test-server.js).
//
// Spin safety: an unguarded client in the two library states makes web3.js retry call() in
// nextTick / microtasks forever (no timer ever fires again). Every test therefore counts call()
// OUTSIDE the guard and, past SPIN_LIMIT, returns a promise that never settles — that ends
// web3.js's retry chain deterministically (a throw would not: web3.js catches it and retries), so
// a regression fails the assertion at once instead of freezing or killing the runner.
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";

import { test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { Connection, Keypair } from "@solana/web3.js";
import { startRpcWsServer, waitFor, sleep } from "./ws-rpc-test-server.js";
import { guardClient, isCallGuarded, callGuardStats, GUARD_DELAY_MS, _setCallGuardEnabledForTests, _resetCallGuardForTests } from "../ws-call-guard.js";
import { registerRpcConnection } from "../tools/rpc.js";

const SPIN_LIMIT = 2_000;
const quiet = console.error;
let server;
const conns = [];
before(async () => { console.error = () => {}; server = await startRpcWsServer({ rttMs: 3 }); });
afterEach(async () => {
  _setCallGuardEnabledForTests(true);
  for (const c of conns.splice(0)) {
    try { c._updateSubscriptions = async () => {}; c._rpcWebSocket.reconnect = false; clearTimeout(c._rpcWebSocket.reconnect_timer_id); c._rpcWebSocket.close(); } catch { /* gone */ }
  }
  server.dropAll();
  await waitFor(() => server.openSockets() === 0, 2_000);
  await sleep(20);
});
after(async () => { await server.close(); console.error = quiet; });

const key = () => Keypair.generate().publicKey;
/** A Connection with (or without) the guard, and an outer call counter that stops a spin. */
function makeConn({ guard = true } = {}) {
  _setCallGuardEnabledForTests(guard);
  const conn = new Connection("http://127.0.0.1:9", { commitment: "confirmed", wsEndpoint: server.url });
  guardClient(conn._rpcWebSocket);
  _setCallGuardEnabledForTests(true);
  conns.push(conn);
  const ws = conn._rpcWebSocket;
  const counter = { calls: 0, spun: false };
  const inner = ws.call;
  ws.call = function counted(...args) {
    counter.calls++;
    if (counter.calls > SPIN_LIMIT) { counter.spun = true; return new Promise(() => {}); }
    return inner.apply(this, args);
  };
  return { conn, ws, counter, inner };
}
async function subscribed(conn, n = 1) {
  conn.onAccountChange(key(), () => {});
  assert.ok(await waitFor(() => server.openSockets() >= 1 && server.pools().size >= n, 3_000), "subscribed");
  await sleep(20);
}

/** Schedules a 100 ms timer, runs `trigger`, and reports when (whether) the timer fired. */
async function timerAround(trigger) {
  const t0 = performance.now();
  let firedAt = null;
  setTimeout(() => { firedAt = performance.now() - t0; }, 100);
  trigger();
  await waitFor(() => firedAt != null, 1_500, 5);
  return firedAt;
}

for (const state of ["CLOSING", "closed-but-unreported"]) {
  test(`bare libraries, socket ${state}: unguarded web3.js spins; guarded it retries on a timer and the event loop keeps running`, async () => {
    for (const guard of [false, true]) {
      const { conn, ws, counter } = makeConn({ guard });
      await subscribed(conn);
      const d0 = callGuardStats().deferred;
      const firedAt = await timerAround(() => {
        if (state === "CLOSING") {
          ws.socket.close(4001); // readyState CLOSING at once; web3.js still connected, rpc-websockets still ready
          assert.equal(ws.ready, true);
          conn.onAccountChange(key(), () => {});
        } else {
          ws.socket.once("close", () => conn.onAccountChange(key(), () => {})); // before the deferred emit
          server.dropAll();
        }
      });
      if (!guard) {
        assert.equal(counter.spun, true, `unguarded: the library spins (${counter.calls} calls)`);
      } else {
        assert.equal(counter.spun, false, `guarded: ${counter.calls} calls`);
        assert.ok(counter.calls < 50, `guarded: bounded calls (${counter.calls})`);
        assert.ok(firedAt != null && firedAt < 500, `a timer scheduled before the trigger fired after ${firedAt} ms`);
        assert.ok(callGuardStats().deferred > d0, "the guard engaged");
      }
    }
  });
}

test("an OPEN socket's call is untouched: same promise, same results and errors, same timing as an unguarded client", async () => {
  const a = makeConn({ guard: true });
  const b = makeConn({ guard: false });
  assert.equal(isCallGuarded(a.ws), true);
  assert.equal(isCallGuarded(b.ws), false);
  for (const { conn } of [a, b]) await subscribed(conn, 1);
  // same promise object: on an OPEN socket the guard returns exactly what the original call returned
  const raw = Object.getPrototypeOf(a.ws).call;
  let rawPromise = null;
  const spy = function (...args) { rawPromise = raw.apply(this, args); return rawPromise; };
  const { guardCall } = await import("../ws-call-guard.js");
  const probe = guardCall({ ready: true, socket: { readyState: 1 }, call: spy }, spy);
  const back = probe.call(a.ws, "accountSubscribe", [key().toBase58()]);
  assert.equal(back, rawPromise, "same promise");
  await back;
  const d0 = callGuardStats().deferred;
  const timeIt = async (fn) => { const t = performance.now(); let out; try { out = { ok: await fn() }; } catch (e) { out = { err: e }; } return { ms: performance.now() - t, out }; };
  const sub = [await timeIt(() => a.ws.call("accountSubscribe", [key().toBase58()])), await timeIt(() => b.ws.call("accountSubscribe", [key().toBase58()]))];
  assert.equal(typeof sub[0].out.ok, "number");
  assert.equal(typeof sub[1].out.ok, "number");
  const unsub = [await timeIt(() => a.ws.call("accountUnsubscribe", [sub[0].out.ok])), await timeIt(() => b.ws.call("accountUnsubscribe", [sub[1].out.ok]))];
  assert.deepEqual(unsub[0].out, unsub[1].out);
  const rej = [await timeIt(() => a.ws.call("test_error", [])), await timeIt(() => b.ws.call("test_error", []))];
  assert.deepEqual(rej[0].out.err, rej[1].out.err, "the server's rejection object is passed through unchanged");
  assert.deepEqual(rej[0].out.err, { code: -32601, message: "Method not found" });
  for (const pair of [sub, unsub, rej]) assert.ok(Math.abs(pair[0].ms - pair[1].ms) < 25, `timing ${pair[0].ms.toFixed(1)} vs ${pair[1].ms.toFixed(1)} ms`);
  assert.equal(callGuardStats().deferred, d0, "nothing deferred on an OPEN socket");
});

test("idempotent per client, under the telemetry wrapper: a second install does not double-wrap; the bot's Connection factories install it", async () => {
  const conn = new Connection("http://127.0.0.1:9", { commitment: "confirmed", wsEndpoint: server.url });
  conns.push(conn);
  const ws = conn._rpcWebSocket;
  const s0 = callGuardStats().installed;
  assert.equal(guardClient(ws), null);                                                   // as the factories do
  registerRpcConnection(conn, { pool: "standard", url: "ws-test", source: "test" });      // telemetry wraps the guarded call
  assert.equal(isCallGuarded(ws), true);
  const afterRegister = ws.call;
  assert.equal(guardClient(ws), null);
  assert.equal(ws.call, afterRegister, "a second guardClient changes nothing");
  registerRpcConnection(conn, { pool: "standard", url: "ws-test", source: "test" });
  assert.equal(ws.call, afterRegister, "a second registration changes nothing");
  assert.equal(callGuardStats().installed, s0 + 1, "installed once");
  const d0 = callGuardStats().deferred;
  await assert.rejects(ws.call("accountSubscribe", ["x"]), /socket not ready/); // never connected
  assert.equal(callGuardStats().deferred, d0 + 1, "one guard layer");
  // the bot's factories (tools/pnl.js PnL / socket-monitor, tools/wallet.js and tools/dlmm.js transaction connections)
  const fs = await import("node:fs");
  for (const f of ["../tools/pnl.js", "../tools/dlmm.js", "../tools/wallet.js"]) {
    const src = fs.readFileSync(new URL(f, import.meta.url), "utf8");
    assert.match(src, /new Connection\([^\n]*\);\n\s*guardClient\([\w.]*_rpcWebSocket\);[^\n]*\n\s*registerRpcConnection\(/, `${f} guards the Connection it registers`);
  }
});

test("what a caller sees: the library's own rejection, GUARD_DELAY_MS later, on an unref'd timer", async () => {
  const { conn, ws } = makeConn({ guard: true });
  await subscribed(conn);
  const timers = [];
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms, ...rest) => { const t = realSetTimeout(fn, ms, ...rest); timers.push({ t, ms }); return t; };
  let p;
  try {
    ws.socket.close(4001);
    p = ws.call("accountSubscribe", [key().toBase58()]);
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
  const t0 = performance.now();
  await assert.rejects(p, (e) => e instanceof Error && /^WebSocket is not open: readyState 2 \(CLOSING\)$/.test(e.message));
  const waited = performance.now() - t0;
  assert.ok(waited >= GUARD_DELAY_MS - 5, `rejected after ${waited.toFixed(1)} ms`);
  const guardTimer = timers.find((x) => x.ms === GUARD_DELAY_MS);
  assert.ok(guardTimer, "the guard's timer");
  assert.equal(guardTimer.t.hasRef(), false, "unref'd: a pending guard timer never keeps the process alive");
});
