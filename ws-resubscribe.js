// Re-establishing web3.js WebSocket subscriptions the library still believes are live
// (2026-12-01, socket monitor follow-up). Leaf module: no imports.
//
// web3.js 1.98.4 (lib/index.cjs.js) keeps one entry per subscription HASH ([method, args]) in
// `_subscriptionsByHash` with a state (pending | subscribing | subscribed | unsubscribing |
// unsubscribed), the set of client callbacks, and the server's id. Two cases leave an entry in
// state `subscribed` while the server no longer has it, and nothing public can repair that:
//
//  1. The SERVER closes the socket with code 1000. `_wsOnClose(code)`:
//        if (code === 1000) {
//          // explicit close, check if any subscriptions have been made since close
//          this._updateSubscriptions();
//          return;
//        }
//        // implicit close, prepare subscriptions for auto-reconnect
//        this._subscriptionCallbacksByServerSubscriptionId = {};
//        Object.entries(this._subscriptionsByHash).forEach(([hash, subscription]) => {
//          this._setSubscription(hash, { ...subscription, state: 'pending' });
//        });
//     so after a 1000 close every entry stays `subscribed`; `_updateSubscriptions` calls
//     `this._rpcWebSocket.connect()` (immediately; rpc-websockets itself does not reconnect after
//     1000: `if (code === 1e3) return;`), and on open `_updateSubscriptions` finds nothing pending
//     and sends nothing. The server holds none of them.
//  2. A subscription the server silently stopped serving (any cause): still `subscribed`.
//
// Adding / removing client callbacks does not help: entries are reference-counted per hash, so a
// re-added callback joins the stale `subscribed` entry, and removing the last callback makes
// web3.js send `*Unsubscribe` with the dead server id — an error answer (unknown id) puts the
// entry back to `subscribed` and calls `_updateSubscriptions()` again, i.e. it retries forever.
//
// So both repairs set the entry to `pending` exactly as the library's own implicit-close branch
// does, and let the library's own `_updateSubscriptions()` send the subscribe:
//  - resetForReconnect(): while the socket is NOT open, the implicit-close branch verbatim (every
//    entry → pending, server-id map cleared); `_wsOnOpen` then resubscribes everything once.
//  - resubscribeClientIds(): on an OPEN socket, for the given client subscriptions only: forget
//    the old server id (a late notification for it is ignored by `_handleServerNotification`),
//    set the entry pending, send the old id's `*Unsubscribe` ourselves (fire-and-forget: an
//    error / unknown id is ignored, nothing retries), then `_updateSubscriptions()` subscribes it
//    once. One entry per hash and one subscribe per pending entry: nothing can be doubled.
// Every internal is feature-detected; without them nothing is touched (a reason is returned).

/** Why the library internals needed here are missing, or null when they are present. */
export function libraryResubscribeSupport(conn) {
  if (!conn || typeof conn !== "object") return "no connection";
  if (!conn._subscriptionsByHash || typeof conn._subscriptionsByHash !== "object") return "no _subscriptionsByHash";
  if (!conn._subscriptionHashByClientSubscriptionId || typeof conn._subscriptionHashByClientSubscriptionId !== "object") return "no _subscriptionHashByClientSubscriptionId";
  if (!conn._subscriptionCallbacksByServerSubscriptionId || typeof conn._subscriptionCallbacksByServerSubscriptionId !== "object") return "no _subscriptionCallbacksByServerSubscriptionId";
  if (typeof conn._setSubscription !== "function") return "no _setSubscription";
  if (typeof conn._updateSubscriptions !== "function") return "no _updateSubscriptions";
  const ws = conn._rpcWebSocket;
  if (!ws || typeof ws.call !== "function") return "no rpc client";
  return null;
}

/** The library's state for a client subscription id ('subscribed', 'pending', …) or null. */
export function clientSubscriptionState(conn, clientId) {
  try {
    if (clientId == null) return null;
    const hash = conn?._subscriptionHashByClientSubscriptionId?.[clientId];
    if (hash == null) return null;
    return conn._subscriptionsByHash?.[hash]?.state ?? null;
  } catch { return null; }
}

/** Socket open as far as rpc-websockets knows (true only between its 'open' and 'close'). */
export function socketOpen(conn) {
  try { return conn?._rpcWebSocket?.ready === true; } catch { return false; }
}

/**
 * While the socket is not open: put every entry that is not already pending back to pending (the
 * library's implicit-close branch). Returns the number of entries changed; 0 and nothing touched
 * when the socket is open, nothing is stale, or the internals are missing.
 */
export function resetForReconnect(conn) {
  try {
    // Not in the close gap either: web3.js has not processed the close yet (its own listener and
    // then the monitor's guard run when it does).
    if (libraryResubscribeSupport(conn) || socketOpen(conn) || inCloseGap(conn)) return 0;
    const entries = Object.entries(conn._subscriptionsByHash);
    const stale = entries.filter(([, s]) => s && s.state !== "pending");
    if (!stale.length) return 0;
    conn._subscriptionCallbacksByServerSubscriptionId = {};
    for (const [hash, subscription] of entries) {
      conn._setSubscription(hash, { ...subscription, state: "pending" });
    }
    return stale.length;
  } catch { return 0; }
}

/**
 * On an open socket, re-send the subscribe of the given client subscriptions whose entry is
 * `subscribed` (others are already being handled by the library) — and of entries whose hash is in
 * `deadHashes` while still `subscribing`: a subscribe that was in flight when the server closed the
 * socket with 1000 is never answered (rpc-websockets does not settle queued calls on close), so
 * its entry would stay `subscribing` forever. Returns { reset, skipped }.
 */
export function resubscribeClientIds(conn, clientIds, { deadHashes = null } = {}) {
  const out = { reset: 0, skipped: 0 };
  try {
    if (libraryResubscribeSupport(conn) || !socketOpen(conn) || conn._rpcWebSocketConnected !== true) {
      out.skipped = clientIds.length;
      return out;
    }
    const seen = new Set();
    for (const id of clientIds) {
      const hash = id == null ? null : conn._subscriptionHashByClientSubscriptionId[id];
      const subscription = hash == null ? null : conn._subscriptionsByHash[hash];
      const deadInFlight = subscription?.state === "subscribing" && deadHashes?.has?.(hash);
      if (!subscription || seen.has(hash) || (subscription.state !== "subscribed" && !deadInFlight)) { out.skipped++; continue; }
      seen.add(hash);
      const oldId = deadInFlight ? null : subscription.serverSubscriptionId;
      if (oldId != null) delete conn._subscriptionCallbacksByServerSubscriptionId[oldId];
      conn._setSubscription(hash, { ...subscription, state: "pending" });
      // An id the server already dropped (marked by markServerDisposed) needs no unsubscribe.
      const disposed = conn._subscriptionsAutoDisposedByRpc;
      if (oldId != null && disposed instanceof Set && disposed.has(oldId)) { disposed.delete(oldId); }
      else if (isDisposedSentinel(oldId)) { /* a dead id replaced by markServerDisposed: never sent */ }
      else if (oldId != null && typeof subscription.unsubscribeMethod === "string") {
        Promise.resolve().then(() => conn._rpcWebSocket.call(subscription.unsubscribeMethod, [oldId])).catch(() => {});
      }
      out.reset++;
    }
    if (out.reset) Promise.resolve().then(() => conn._updateSubscriptions()).catch(() => {});
  } catch { /* never into the caller */ }
  return out;
}

// ── The close gap (used only to keep resetForReconnect away from it) ─────────────────────────
// Between the socket closing (or entering CLOSING) and rpc-websockets reporting it to web3.js
// (`setTimeout(() => this.emit("close", code, reason), 0)`), web3.js still believes it is connected.
// resetForReconnect must not run there: web3.js has not processed the close yet (its own listener,
// then the monitor's 1000-guard, run when it does). The retry loop web3.js can enter in that window
// is handled by the call guard (ws-call-guard.js, a separate commit), not here.

/** True while web3.js believes it is connected but the socket is not OPEN (closing / closed). */
export function inCloseGap(conn) {
  try {
    if (conn?._rpcWebSocketConnected !== true) return false;
    const ws = conn._rpcWebSocket;
    if (!ws || typeof ws.ready !== "boolean") return false;
    if (ws.ready !== true || !ws.socket) return true;
    return typeof ws.socket.readyState === "number" && ws.socket.readyState !== 1; // ws: 1 = OPEN
  } catch {
    return false;
  }
}

/**
 * After a code-1000 close whose repair is deferred, the entries web3.js still calls `subscribed`
 * carry server ids the server dropped with the connection. If one of them loses its last callback
 * (a stop, a pool leaving after its grace) web3.js would send `*Unsubscribe` with the dead id and,
 * on an error answer, retry forever at round-trip speed. web3.js's own mechanism for "the server
 * already disposed this id" is `_subscriptionsAutoDisposedByRpc`: a `subscribed` entry with no
 * callback whose id is in that set is dropped locally, without a server call (and the id removed
 * from the set).
 *
 * The dead NUMERIC id is not put in that set (2026-12-01 follow-up): a provider that numbers
 * subscriptions per connection hands the same small numbers out again on the reopened socket, and
 * a numeric mark then (a) outlives the stale entry (an abnormal close re-subscribes everything under
 * the same numbers → a later removal of that pool skips its real unsubscribe: a server-side orphan)
 * and (b) collides inside the deferral window (a NEW pool gets the dead id; removing the stale pool
 * deletes the callback mapping of that number, i.e. the new pool's, so its notifications stop
 * client-side until the deferred repair). Instead each stale entry's server id is REPLACED by a
 * string that no server ever returns (`DISPOSED_PREFIX` + a counter) and only that string is
 * marked; the dead number's callback mapping is dropped (only when it still points at this entry's
 * own callbacks). The stale entry is then torn down locally on removal, and can never match a live
 * id. An entry whose id the library itself already marked (a signature subscription) is left alone.
 *
 * `marks` (optional Set) records every sentinel added here, for releaseServerDisposedMarks().
 * Returns how many entries were marked; 0 when the set or `_setSubscription` is missing (see
 * disposedMarkSupport) — then nothing is touched.
 */
export const DISPOSED_PREFIX = "meridian:server-dropped:";
let _sentinelSeq = 0;

/** True for a server id this module put in place of a dead one. */
export function isDisposedSentinel(id) {
  return typeof id === "string" && id.startsWith(DISPOSED_PREFIX);
}

/** Why the dead-id marking cannot run on this Connection, or null. */
export function disposedMarkSupport(conn) {
  if (!conn || typeof conn !== "object") return "no connection";
  if (!(conn._subscriptionsAutoDisposedByRpc instanceof Set)) return "no _subscriptionsAutoDisposedByRpc set";
  if (!conn._subscriptionsByHash || typeof conn._subscriptionsByHash !== "object") return "no _subscriptionsByHash";
  if (typeof conn._setSubscription !== "function") return "no _setSubscription";
  return null;
}

export function markServerDisposed(conn, marks = null) {
  try {
    if (disposedMarkSupport(conn)) return 0;
    const disposed = conn._subscriptionsAutoDisposedByRpc;
    const byId = conn._subscriptionCallbacksByServerSubscriptionId;
    let n = 0;
    for (const k of Object.keys(conn._subscriptionsByHash)) {
      const sub = conn._subscriptionsByHash[k];
      if (sub?.state !== "subscribed" || sub.serverSubscriptionId == null) continue;
      const oldId = sub.serverSubscriptionId;
      if (isDisposedSentinel(oldId)) { // stale since an earlier deferred close: keep its mark
        disposed.add(oldId);
        marks?.add?.(oldId);
        continue;
      }
      if (disposed.has(oldId)) continue; // the library's own mark: torn down locally already, not ours
      const sentinel = `${DISPOSED_PREFIX}${++_sentinelSeq}`;
      disposed.add(sentinel); // before the swap: the entry is never unmarked
      marks?.add?.(sentinel);
      conn._setSubscription(k, { ...sub, serverSubscriptionId: sentinel }); // same state: no callbacks fire
      if (byId && typeof byId === "object" && byId[oldId] === sub.callbacks) delete byId[oldId];
      n++;
    }
    return n;
  } catch { return 0; }
}

/**
 * Remove from web3.js's set the marks in `marks` (added by markServerDisposed) that no entry still
 * carries in state `subscribed` / `unsubscribing` — i.e. whose entry stopped being stale (an
 * abnormal close or a reset put it back to pending, a repair re-sent it, or the library tore it down
 * and consumed the mark itself). A mark still carried stays (its removal must remain local).
 * Never touches an id it did not add. Returns how many were removed from the set.
 */
export function releaseServerDisposedMarks(conn, marks) {
  try {
    if (!marks || typeof marks.size !== "number" || marks.size === 0) return 0;
    const disposed = conn?._subscriptionsAutoDisposedByRpc;
    if (!(disposed instanceof Set)) { marks.clear(); return 0; }
    const carried = new Set();
    const subs = conn._subscriptionsByHash;
    if (subs && typeof subs === "object") {
      for (const k in subs) {
        const s = subs[k];
        if ((s?.state === "subscribed" || s?.state === "unsubscribing") && isDisposedSentinel(s.serverSubscriptionId)) carried.add(s.serverSubscriptionId);
      }
    }
    let n = 0;
    for (const m of [...marks]) {
      if (carried.has(m)) continue;
      marks.delete(m);
      if (isDisposedSentinel(m) && disposed.delete(m)) n++;
    }
    return n;
  } catch { return 0; }
}
