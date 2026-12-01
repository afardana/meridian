// Call guard for web3.js's WebSocket client (2026-12-01 hot fix). Leaf module.
//
// The library loop (web3.js 1.98.4 lib/index.cjs.js `_updateSubscriptions`, rpc-websockets 9.3.5,
// ws 8.19): a subscribe / unsubscribe is sent with `await this._rpcWebSocket.call(method, args)`
// and, when it fails, web3.js retries at once as long as the socket generation is unchanged:
//     } catch (e) {
//       …
//       if (!isCurrentConnectionStillActive()) {
//         return;
//       }
//       // TODO: Maybe add an 'errored' state or a retry limit?
//       this._setSubscription(hash, { ...subscription, state: 'pending' });
//       await this._updateSubscriptions();
//     }
// (the unsubscribe path does the same with state 'subscribed'). Two library states make `call()`
// fail IMMEDIATELY while web3.js still believes it is connected (`_rpcWebSocketConnected` true):
//   1. the ws socket is CLOSING — the server's close frame arrived, the 'close' event has not;
//   2. the socket closed but rpc-websockets reports it to web3.js only through
//      `setTimeout(() => this.emit("close", code, reason), 0)`.
// In both, web3.js's own `RpcWebSocketClient.call` (lib/index.cjs.js ~4304-4310) sees the
// underlying socket's readyState is not OPEN and returns an already-rejected promise:
//   Error('Tried to call a JSON-RPC method `' + args[0] + '` but the socket was not `CONNECTING` or
//         `OPEN` (`readyState` was ' + readyState + ')')
// (behind it, rpc-websockets' `call()` would reject "socket not ready" and ws `send()` would fail
// through `sendAfterClose` / `process.nextTick`; neither is reached). The retry then runs entirely
// in microtasks, the close is never processed (I/O and
// timers never get a turn) and the process freezes until the heap is exhausted (measured with the
// bare libraries: ~1M calls in 10 s, out of memory after ~24 s at the default 4.4 GB heap; no timer
// fired after the trigger).
//
// The guard: while the underlying socket is not OPEN, `call()` fails after GUARD_DELAY_MS on an
// (unref'd) timer instead of at once — an Error with the guard's own text (`socket not ready`, or
// `WebSocket is not open: readyState N (STATE)`), not web3.js's message above; nothing in web3.js
// or the bot reads the text (the subscription state machine only catches it). web3.js's retry
// then waits a timer turn, the close is processed, the generation
// changes and web3.js stops (`if (!isCurrentConnectionStillActive()) return;`). A call on an OPEN
// socket goes straight to the original `call` (same promise). Installed once per client;
// feature-detected (an rpc-websockets client: `call` function, boolean `ready`); anything else is
// left untouched with one log line.

import { log } from "./logger.js";

export const GUARD_DELAY_MS = 50;
const LOG_EVERY_MS = 60_000;

let _enabled = true;                // tests only: compare a guarded with an unguarded Connection
const _guarded = new WeakSet();     // rpc clients whose `call` path contains the guard
const _stats = { installed: 0, skipped: 0, deferred: 0 };
let _deferredSinceLog = 0;
let _lastLogAt = -Infinity;
let _unsupportedLogged = false;

/** Counters (tests, health). */
export function callGuardStats() { return { ..._stats }; }

/** Why this client cannot be guarded, or null. */
export function callGuardSupport(ws) {
  if (!ws || typeof ws !== "object") return "no WebSocket client";
  if (typeof ws.call !== "function") return "client has no call()";
  if (typeof ws.ready !== "boolean") return "client has no boolean ready flag";
  return null;
}

/** True while the client's socket is not OPEN (closing, closed, not yet connected). */
export function socketNotOpen(ws) {
  try {
    if (ws.ready !== true) return true;
    const raw = ws.socket;
    if (!raw) return true;
    return typeof raw.readyState === "number" && raw.readyState !== 1; // ws: 1 = OPEN
  } catch {
    return false; // cannot tell: leave the call alone
  }
}

const READY_STATES = ["CONNECTING", "OPEN", "CLOSING", "CLOSED"];

/** The guard's own error text (modelled on rpc-websockets' "socket not ready" and ws's readyState message; web3.js's own text differs). */
function libraryErrorFor(ws) {
  try {
    if (ws.ready !== true || !ws.socket) return new Error("socket not ready");
    const rs = ws.socket.readyState;
    return new Error(`WebSocket is not open: readyState ${rs} (${READY_STATES[rs]})`);
  } catch {
    return new Error("socket not ready");
  }
}

function noteDeferred() {
  _stats.deferred++;
  _deferredSinceLog++;
  const t = Date.now();
  if (t - _lastLogAt < LOG_EVERY_MS) return;
  _lastLogAt = t;
  const n = _deferredSinceLog;
  _deferredSinceLog = 0;
  try { log("socket_monitor", `[WS_HEALTH] call guard: ${n} call(s) deferred ${GUARD_DELAY_MS} ms while the socket was not open`); } catch { /* logging only */ }
}

/**
 * Wrap `originalCall` (the client's `call`) with the guard. Returns the function to use as the
 * client's `call`; returns `originalCall` itself when the client is already guarded or cannot be.
 * The caller installs the returned function (tools/rpc.js telemetry wrapper, or guardClient()).
 */
export function guardCall(ws, originalCall) {
  if (!_enabled) return originalCall; // tests only (_setCallGuardEnabledForTests)
  const why = callGuardSupport(ws);
  if (why || typeof originalCall !== "function") {
    _stats.skipped++;
    if (!_unsupportedLogged && ws && typeof ws === "object") {
      _unsupportedLogged = true;
      try { log("socket_monitor_error", `[WS_HEALTH] call guard not installed (${why || "no call()"}); the client keeps its unguarded call()`); } catch { /* logging only */ }
    }
    return originalCall;
  }
  if (_guarded.has(ws)) return originalCall;
  _guarded.add(ws);
  _stats.installed++;
  return function guardedCall(...args) {
    if (!socketNotOpen(this ?? ws)) return originalCall.apply(this, args);
    noteDeferred();
    // An error with the guard's own text, delivered on a timer instead of at once.
    const err = libraryErrorFor(this ?? ws);
    return new Promise((_, reject) => {
      const t = setTimeout(() => reject(err), GUARD_DELAY_MS);
      t.unref?.();
    });
  };
}

/** Install the guard on a client's own `call` once (used where no telemetry wrapper exists). */
export function guardClient(ws) {
  try {
    if (!ws || _guarded.has(ws)) return ws ? callGuardSupport(ws) : "no WebSocket client";
    const why = callGuardSupport(ws);
    if (why) { guardCall(ws, null); return why; }
    const wrapped = guardCall(ws, ws.call);
    Object.defineProperty(ws, "call", { configurable: true, writable: true, enumerable: false, value: wrapped });
    return null;
  } catch (err) {
    return String(err?.message || err);
  }
}

/** True when this client's call path contains the guard. */
export function isCallGuarded(ws) { return !!ws && _guarded.has(ws); }

/** Test seam: reset the log rate limit and counters. */
export function _resetCallGuardForTests() {
  _deferredSinceLog = 0;
  _lastLogAt = -Infinity;
  _stats.deferred = 0;
}

/** Test seam: install nothing while false (Connections created meanwhile stay unguarded). */
export function _setCallGuardEnabledForTests(on) { _enabled = on !== false; }
