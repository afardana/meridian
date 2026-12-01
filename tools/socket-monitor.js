import { PublicKey } from "@solana/web3.js";
import fs from "fs";
import { log } from "../logger.js";
import { repoPath } from "../repo-root.js";
import { getTrackedPosition, getTrackedPositions, markOutOfRange, markInRange, setOpenPoolsListener } from "../state.js";
import { createSyncScheduler, diffPoolSets } from "../socket-sync.js";
import { installReconnectBackoff } from "../ws-backoff.js";
import { guardClient } from "../ws-call-guard.js";
import { recordTick } from "../db/tick-store.js";
import { requestPositionDiscovery } from "./dlmm.js";
import { notePositionHint } from "./pnl.js";

let _connection = null;
let _DLMM = null;
let _positionV2Filter = null;
let _positionOwnerFilter = null;
let _coder = null;
const _subscriptions = new Map(); // poolAddress -> subscriptionId
const DLMM_PROGRAM_ID = new PublicKey("LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo");
const FORCE_SYNC_MIN_INTERVAL_MS = 60 * 1000;
let _lastForceSyncRequestAt = 0;
const POSITION_DISCOVERY_HINT_COOLDOWN_MS = 5_000;
let _positionSubscription = null;
let _lastPositionDiscoveryHintAt = 0;
let _positionDiscoverySignalSink = null;
let _walletAddressForSubscription = null;
let _wsTransportHealthy = false;
let _wsHealthHandlers = null;
let _positionSubscriptionRetryTimer = null;
let _positionSubscriptionRetryAttempt = 0;
let _socketMonitorStopping = false;
const POSITION_SUBSCRIPTION_RETRY_MAX = 6;
const POSITION_SUBSCRIPTION_RETRY_BASE_MS = 1_000;
let _positionSocketStartedAt = 0;
let _positionSocketEverConnected = false;
let _positionSocketReconnects = 0;
let _positionSocketErrors = 0;
let _positionSocketHints = 0;
let _backoff = null;                 // ws-backoff.js handle for the current connection's client
let _reconnectDisabledByStop = false;
let _syncScheduler = null;           // socket-sync.js: keeps pool subscriptions equal to the open positions
// Lifecycle generation: every start and every stop increments it. An async continuation (a start
// waiting for the SDK import, a sync waiting for the coder, a stop's unsubscribe tail) captures it
// and does nothing to module state once a newer start / stop has run. A stop detaches everything
// SYNCHRONOUSLY (snapshot + clear) before its first await, so a start that follows it at any offset
// — including the un-awaited stop of index.js stopCronJobs() — begins from a clean state and a stale
// stop can only remove the subscriptions in its own snapshot (web3.js keeps a hash subscribed while
// any callback is left on it, so a newer start's subscription to the same pool survives).
let _lifecycleGen = 0;
// Grace before a pool whose last position closed is unsubscribed: a row wrongly marked closed and
// resurrected, or a rebalance whose leg close and child tracking are seconds apart, keeps its
// subscription (no gap in socket ticks). Costs a few extra notifications for 10 minutes.
export const POOL_UNSUBSCRIBE_GRACE_MS = 10 * 60_000;
let _poolGraceMs = POOL_UNSUBSCRIBE_GRACE_MS;
const _poolLastOpenAt = new Map(); // pool -> ms when it was last seen with an open position (this monitor)
const STOP_TAIL_WAIT_MS = 5_000;

// Optional bin-event sink (index.js registers the socket-fed crash-detector shadow
// here). Callback injection rather than an import so socket-monitor stays free of
// index.js circular deps. The sink must never break the socket handler.
let _binEventSink = null;
export function setBinEventSink(fn) {
  _binEventSink = typeof fn === "function" ? fn : null;
}

// Lets the scheduler slow its owner-wide fallback scan while this filtered
// wallet subscription is healthy. The periodic fallback remains enabled.
export function setPositionDiscoverySignalSink(fn) {
  _positionDiscoverySignalSink = typeof fn === "function" ? fn : null;
}

function signalPositionDiscoveryHealth(healthy) {
  try { _positionDiscoverySignalSink?.(healthy === true); } catch { /* sink is advisory */ }
}

function updatePositionDiscoveryHealth() {
  signalPositionDiscoveryHealth(_wsTransportHealthy && _positionSubscription != null);
}

function isPoolAddress(pool) {
  if (typeof pool !== "string" || !pool) return false;
  try { new PublicKey(pool); return true; } catch { return false; }
}

/**
 * The pools the subscriptions should equal: every pool with an open tracked position, plus a pool
 * that is subscribed now and whose last position closed less than the grace period ago (by the
 * row's closed_at, or by when this monitor last saw it open — whichever is later). A pool is never
 * newly subscribed for a closed position. One pass over the rows (called per sync and once a
 * minute by the backstop, never from save()).
 */
function desiredPoolSet(positions = getTrackedPositions(false), nowMs = Date.now()) {
  const want = new Set();
  const closedAt = new Map(); // subscribed pool -> latest closed_at among its rows
  for (const p of positions) {
    if (!p || typeof p.pool !== "string" || !p.pool) continue;
    if (!p.closed) { if (isPoolAddress(p.pool)) want.add(p.pool); continue; } // a malformed address would retry forever
    if (!_subscriptions.has(p.pool)) continue;
    const t = Date.parse(p.closed_at ?? "");
    if (Number.isFinite(t) && t > (closedAt.get(p.pool) ?? -Infinity)) closedAt.set(p.pool, t);
  }
  for (const pool of want) _poolLastOpenAt.set(pool, nowMs);
  for (const pool of _subscriptions.keys()) {
    if (want.has(pool)) continue;
    const last = Math.max(closedAt.get(pool) ?? -Infinity, _poolLastOpenAt.get(pool) ?? -Infinity);
    if (Number.isFinite(last) && nowMs - last < _poolGraceMs) want.add(pool);
    else _poolLastOpenAt.delete(pool);
  }
  return want;
}

/**
 * Ask for the pool subscriptions to be brought in line with the open tracked positions.
 * Synchronous, never throws, awaits nothing: it only schedules (debounced, single-flight).
 * Called from state.js when the set of open pools changes, on every socket (re)open, at
 * start-up, after deploy / close / rebalance tool calls and by the slow backstop.
 */
export function requestSocketSync(reason = "", { urgent = false } = {}) {
  try { _syncScheduler?.request(reason, { urgent: urgent === true }); } catch { /* scheduling only */ }
}

/** Test seam: the scheduler (stats, differs) of the running monitor. */
export function _socketSyncSchedulerForTests() { return _syncScheduler; }
/** Test seam: set the lbPair coder so no SDK / network is needed. */
export function _setCoderForTests(coder) { _coder = coder; }
export function _subscribedPoolsForTests() { return new Set(_subscriptions.keys()); }
/** Test seam: the wallet PositionV2 client subscription id (null when none is held). */
export function _walletSubscriptionForTests() { return _positionSubscription; }
/** Test seam: the reconnect back-off handle of the current client (ws-backoff.js). */
export function _reconnectBackoffForTests() { return _backoff; }
/** Test seam: shorten the unsubscribe grace (ms); no argument restores the constant. */
export function _setPoolGraceMsForTests(ms) { _poolGraceMs = Number.isFinite(ms) ? Math.max(0, ms) : POOL_UNSUBSCRIBE_GRACE_MS; }

function uninstallReconnectBackoff() {
  try { _backoff?.uninstall(); } catch { /* best effort */ }
  _backoff = null;
}

function detachWebSocketHealthHandlers() {
  const current = _wsHealthHandlers;
  if (!current) return;
  for (const [event, handler] of Object.entries(current.handlers)) {
    try { current.websocket.removeListener(event, handler); } catch { /* best effort */ }
  }
  _wsHealthHandlers = null;
}

function schedulePositionSubscriptionRetry() {
  if (_socketMonitorStopping || !_walletAddressForSubscription || _positionSubscriptionRetryTimer) return;
  if (_positionSubscriptionRetryAttempt >= POSITION_SUBSCRIPTION_RETRY_MAX) {
    log("socket_monitor_error", "Wallet PositionV2 subscription retries exhausted; owner-scan fallback remains active");
    return;
  }
  const attempt = ++_positionSubscriptionRetryAttempt;
  const backoff = Math.min(60_000, POSITION_SUBSCRIPTION_RETRY_BASE_MS * (2 ** (attempt - 1)));
  const jitter = Math.floor(Math.random() * 500);
  _positionSubscriptionRetryTimer = setTimeout(async () => {
    _positionSubscriptionRetryTimer = null;
    if (_socketMonitorStopping || _positionSubscription != null) return;
    try {
      await subscribeWalletPositionStream();
    } catch (err) {
      log("socket_monitor_error", `Wallet PositionV2 retry ${attempt}/${POSITION_SUBSCRIPTION_RETRY_MAX} failed: ${err.message}`);
      schedulePositionSubscriptionRetry();
    }
  }, backoff + jitter);
  log("socket_monitor", `Wallet PositionV2 subscription retry scheduled in ${Math.round((backoff + jitter) / 1000)}s (${attempt}/${POSITION_SUBSCRIPTION_RETRY_MAX})`);
}

function attachWebSocketHealthHandlers(connection) {
  const websocket = connection?._rpcWebSocket;
  if (!websocket || typeof websocket.on !== "function") {
    _wsTransportHealthy = false;
    log("socket_monitor_error", "PnL WebSocket health events unavailable; owner-scan fallback remains active");
    updatePositionDiscoveryHealth();
    return;
  }

  detachWebSocketHealthHandlers();
  uninstallReconnectBackoff();
  // The call guard (ws-call-guard.js): normally already installed by tools/rpc.js when the
  // Connection was registered; this covers a Connection created elsewhere. Idempotent.
  guardClient(websocket);
  if (_reconnectDisabledByStop) { try { websocket.reconnect = true; } catch { /* best effort */ } _reconnectDisabledByStop = false; }
  _backoff = installReconnectBackoff(websocket, {
    log: (m) => log("socket_monitor", m),
    warn: (m) => log("socket_monitor_error", `[WS_HEALTH] ${m}`),
  });
  _wsTransportHealthy = connection._rpcWebSocketConnected !== false;
  _positionSocketEverConnected = connection._rpcWebSocketConnected === true;
  const handlers = {
    open: () => {
      try { _backoff?.noteOpen(); } catch { /* never into the socket */ }
      _wsTransportHealthy = true;
      if (_positionSocketEverConnected) _positionSocketReconnects++;
      _positionSocketEverConnected = true;
      updatePositionDiscoveryHealth();
      log("socket_monitor", `[WS_HEALTH] state=connected reconnects=${_positionSocketReconnects} hints=${_positionSocketHints}`);
      // web3.js resubscribes its client subscriptions after the transport opens;
      // this delayed hint reconciles any account changes during the outage without
      // creating a duplicate program subscription.
      setTimeout(() => {
        if (!_socketMonitorStopping && _wsTransportHealthy) {
          requestPositionDiscovery("WebSocket reconnect");
        }
      }, 2_000).unref?.();
      // A pure set comparison (web3.js itself resubscribes what it holds); nothing to do when equal.
      requestSocketSync("socket open");
    },
    error: (err) => {
      _wsTransportHealthy = false;
      _positionSocketErrors++;
      updatePositionDiscoveryHealth();
      log("socket_monitor_error", `[WS_HEALTH] state=error errors=${_positionSocketErrors}: ${String(err?.message || err).slice(0, 180)}`);
    },
    close: (code) => {
      _wsTransportHealthy = false;
      updatePositionDiscoveryHealth();
      const next = (() => { try { return _backoff?.last?.(); } catch { return null; } })();
      const retry = next ? ` reconnect_attempt=${next.attempt} next_in_ms=${next.delay_ms}` : "";
      log("socket_monitor_error", `[WS_HEALTH] state=closed code=${code ?? "unknown"} uptime_ms=${_positionSocketStartedAt ? Date.now() - _positionSocketStartedAt : 0}${retry}; owner-scan fallback restored`);
    },
  };
  for (const [event, handler] of Object.entries(handlers)) websocket.on(event, handler);
  _wsHealthHandlers = { websocket, handlers };
}

async function subscribeWalletPositionStream() {
  if (_socketMonitorStopping || !_connection || !_walletAddressForSubscription || _positionSubscription != null) return;
  const gen = _lifecycleGen;
  const conn = _connection;
  const wallet = _walletAddressForSubscription;
  await loadDlmmSdk();
  // A stop (or a newer start) ran while the SDK loaded: subscribe nothing for this generation.
  if (gen !== _lifecycleGen || _socketMonitorStopping || _positionSubscription != null) return;
  if (typeof _positionV2Filter !== "function" || typeof _positionOwnerFilter !== "function") {
    throw new Error("Meteora PositionV2 account filters unavailable");
  }
  const owner = new PublicKey(wallet);
  _positionSubscription = conn.onProgramAccountChange(
    DLMM_PROGRAM_ID,
    (keyedAccountInfo) => {
      const pubkey = keyedAccountInfo?.accountId || keyedAccountInfo;
      const accountInfo = keyedAccountInfo?.accountInfo;
      handlePositionProgramAccountChange(pubkey, accountInfo);
    },
    "confirmed",
    [_positionV2Filter(), _positionOwnerFilter(owner)],
  );
  _positionSubscriptionRetryAttempt = 0;
  // The subscribe call above ran web3.js _updateSubscriptions synchronously: a socket that was in
  // its 500 ms idle-close window (a monitor restart) is reused and marked connected without a new
  // 'open' event, so read the library's live flag instead of waiting for one.
  if (conn._rpcWebSocketConnected === true && conn === _connection) _wsTransportHealthy = true;
  updatePositionDiscoveryHealth();
  log("socket_monitor", `Subscribed to wallet PositionV2 changes: ${wallet.slice(0, 8)}`);
}

async function loadDlmmSdk() {
  if (!_DLMM) {
    const mod = await import("@meteora-ag/dlmm");
    _DLMM = mod.default;
    _positionV2Filter = mod.positionV2Filter;
    _positionOwnerFilter = mod.positionOwnerFilter;
  }
  return _DLMM;
}

/**
 * Detach the running monitor SYNCHRONOUSLY: scheduler, listener, health handlers, back-off,
 * retry timer, and a snapshot of every subscription id (the maps are cleared here). Returns the
 * snapshot; the caller removes it from the connection asynchronously. Never throws.
 */
function detachMonitorNow() {
  const snapshot = { conn: _connection, wallet: null, pools: [] };
  try {
    _socketMonitorStopping = true;
    _walletAddressForSubscription = null;
    if (_positionSubscriptionRetryTimer) {
      clearTimeout(_positionSubscriptionRetryTimer);
      _positionSubscriptionRetryTimer = null;
    }
    try { _syncScheduler?.stop(); } catch { /* best effort */ }
    _syncScheduler = null;
    setOpenPoolsListener(null);
    const wsClient = _wsHealthHandlers?.websocket ?? null;
    detachWebSocketHealthHandlers();
    uninstallReconnectBackoff();
    if (wsClient) {
      // Shutdown: no further reconnect attempt and no pending reconnect timer holding the process.
      // A start on the same client re-enables it (attachWebSocketHealthHandlers).
      try {
        if (wsClient.reconnect_timer_id !== undefined) clearTimeout(wsClient.reconnect_timer_id);
        if (wsClient.reconnect === true) { wsClient.reconnect = false; _reconnectDisabledByStop = true; }
      } catch { /* best effort */ }
    }
    _wsTransportHealthy = false;
    snapshot.wallet = _positionSubscription;
    _positionSubscription = null;
    snapshot.pools = [..._subscriptions.entries()];
    _subscriptions.clear();
    _poolLastOpenAt.clear();
    signalPositionDiscoveryHealth(false);
  } catch (err) {
    try { log("socket_monitor_error", `WebSocket monitor detach failed: ${err?.message || err}`); } catch { /* logging only */ }
  }
  return snapshot;
}

/** Remove a detached snapshot's subscriptions from ITS connection; bounded wait, never throws. */
async function removeSnapshot(snapshot, waitMs = STOP_TAIL_WAIT_MS) {
  const conn = snapshot?.conn;
  if (!conn) return;
  const removals = [];
  if (snapshot.wallet != null) {
    removals.push(Promise.resolve().then(() => conn.removeProgramAccountChangeListener(snapshot.wallet)).catch((err) => {
      log("socket_monitor_error", `Failed to unsubscribe wallet position stream: ${err?.message || err}`);
    }));
  }
  for (const [pool, subId] of snapshot.pools) {
    removals.push(Promise.resolve().then(() => conn.removeAccountChangeListener(subId)).catch((err) => {
      log("socket_monitor_error", `Failed to unsubscribe from ${String(pool).slice(0, 8)}: ${err?.message || err}`);
    }));
  }
  if (!removals.length) return;
  let timer = null;
  const bound = new Promise((resolve) => { timer = setTimeout(resolve, waitMs); timer.unref?.(); });
  try { await Promise.race([Promise.allSettled(removals), bound]); } finally { clearTimeout(timer); }
}

/**
 * Initialize the WebSocket monitor with the Solana Connection instance.
 *
 * Safe after an un-awaited stopSocketMonitor() at any offset, and after a previous start without a
 * stop (that one is detached first): the stop already cleared every map synchronously, so this
 * start subscribes the wallet and every open pool afresh; a stop's tail only removes the ids in
 * its own snapshot. A stop that arrives while this start awaits the SDK makes the start do nothing.
 */
export async function startSocketMonitor(connection, { walletAddress = null } = {}) {
  if (_connection && !_socketMonitorStopping) {
    // Started twice without a stop: detach the old run first (its removals are not awaited).
    void removeSnapshot(detachMonitorNow());
  }
  const gen = ++_lifecycleGen;
  _connection = connection;
  _walletAddressForSubscription = walletAddress;
  _socketMonitorStopping = false;
  _positionSubscriptionRetryAttempt = 0;
  _positionSocketStartedAt = Date.now();
  attachWebSocketHealthHandlers(connection);
  try { _syncScheduler?.stop(); } catch { /* best effort */ }
  _syncScheduler = createSyncScheduler({
    desired: () => desiredPoolSet(),
    current: () => new Set(_subscriptions.keys()),
    run: () => applyPoolSet(desiredPoolSet()),
    log: (m) => log("socket_monitor_error", m),
  });
  _syncScheduler.startBackstop();
  setOpenPoolsListener(({ gained = false } = {}) => requestSocketSync("open pools changed", { urgent: gained }));
  // Every open pool is subscribed from scratch: no caller has to remember to ask.
  requestSocketSync("startup", { urgent: true });
  log("socket_monitor", "WebSocket monitor initialized");
  if (!walletAddress) {
    _wsTransportHealthy = false;
    signalPositionDiscoveryHealth(false);
    log("socket_monitor", "Wallet position WebSocket discovery disabled: wallet address unavailable");
    return;
  }
  try {
    await subscribeWalletPositionStream();
  } catch (err) {
    if (gen !== _lifecycleGen) return; // stopped (or restarted) meanwhile: not this run's retry
    log("socket_monitor_error", `Wallet position subscription failed: ${err.message}`);
    _positionSubscription = null;
    updatePositionDiscoveryHealth();
    schedulePositionSubscriptionRetry();
  }
}

/**
 * Stop the WebSocket monitor and unsubscribe from all active pool accounts. Everything that a
 * later start depends on happens synchronously before the first await; the returned promise only
 * covers the unsubscribe calls (bounded at STOP_TAIL_WAIT_MS) and never rejects.
 */
export async function stopSocketMonitor() {
  if (!_connection) return;
  ++_lifecycleGen;
  const snapshot = detachMonitorNow();
  log("socket_monitor", "WebSocket monitor stopped and all connections closed");
  try { await removeSnapshot(snapshot); } catch { /* never rejects */ }
}

function handlePositionProgramAccountChange(pubkey, accountInfo) {
  try {
    const rawKey = pubkey?.accountId || pubkey;
    const address = rawKey?.toBase58?.() || (typeof rawKey === "string" ? rawKey : "");
    if (!address) return;
    const tracked = getTrackedPosition(address);
    // Existing open positions are already covered by the 5s known-position PnL
    // poll. Only an unknown account (or a deletion event) should wake discovery.
    if (tracked && !tracked.closed && accountInfo) return;
    // Remember the address before the cooldown so a hint coalesced into another
    // scan is still read directly (the owner index lags a fresh account).
    if (!tracked && accountInfo?.data?.length) notePositionHint(address);
    const now = Date.now();
    if (now - _lastPositionDiscoveryHintAt < POSITION_DISCOVERY_HINT_COOLDOWN_MS) return;
    _lastPositionDiscoveryHintAt = now;
    _positionSocketHints++;
    log("socket_monitor", `[WS_HEALTH] event=position_hint address=${address.slice(0, 8)} hints=${_positionSocketHints}`);
    requestPositionDiscovery(`WebSocket PositionV2 change ${address.slice(0, 8)}`);
  } catch (err) {
    log("socket_monitor_error", `Wallet position change handler failed: ${err.message}`);
  }
}

/**
 * Bring the pool subscriptions to `desired`. Removals leave the map before their unsubscribe call
 * is sent (not awaited: nothing here depends on the server's answer); every await is followed by a
 * generation check, so a sync overtaken by a stop / restart changes nothing, and a second sync
 * running beside a timed-out one never subscribes a pool twice. While the socket is down a call
 * makes web3.js open it (one connection attempt per sync that changes the set; see socket-sync.js).
 */
async function applyPoolSet(desired) {
  const gen = _lifecycleGen;
  const conn = _connection;
  if (!conn || _socketMonitorStopping) return;
  const stale = () => gen !== _lifecycleGen || _socketMonitorStopping || conn !== _connection;
  const { toAdd, toRemove } = diffPoolSets(desired, new Set(_subscriptions.keys()));

  // 1. Unsubscribe pools that are no longer wanted (no open position, grace over).
  for (const pool of toRemove) {
    const subId = _subscriptions.get(pool);
    if (subId === undefined) continue;
    _subscriptions.delete(pool);
    _poolLastOpenAt.delete(pool);
    Promise.resolve().then(() => conn.removeAccountChangeListener(subId)).then(
      () => log("socket_monitor", `Unsubscribed from closed pool: ${pool.slice(0, 8)}`),
      (err) => log("socket_monitor_error", `Unsubscribe failed for ${pool.slice(0, 8)}: ${err?.message || err}`),
    );
  }

  // 2. Subscribe new pools.
  for (const poolAddr of toAdd) {
    if (stale()) return;
    if (_subscriptions.has(poolAddr)) continue;
    try {
      const pubkey = new PublicKey(poolAddr);
      // Lazy-load coder if not yet done
      if (!_coder) {
        const DLMM = await loadDlmmSdk();
        const dummyPool = await DLMM.create(conn, pubkey);
        if (!_coder) _coder = dummyPool.program.coder;
        if (stale()) return;
        if (_subscriptions.has(poolAddr)) continue;
      }
      const subId = conn.onAccountChange(
        pubkey,
        (accountInfo) => {
          handlePoolAccountChange(poolAddr, accountInfo);
        },
        "confirmed"
      );
      _subscriptions.set(poolAddr, subId);
      _poolLastOpenAt.set(poolAddr, Date.now());
      log("socket_monitor", `Subscribed to active pool: ${poolAddr.slice(0, 8)} (Sub ID: ${subId})`);
    } catch (err) {
      log("socket_monitor_error", `Subscription failed for ${poolAddr.slice(0, 8)}: ${err.message}`);
    }
  }
}

/**
 * Sync WebSocket subscriptions with the list of currently open positions (plus pools still in
 * their unsubscribe grace). Kept for callers and tests; the monitor itself syncs through its
 * scheduler (requestSocketSync).
 */
export async function syncSocketSubscriptions(openPositions) {
  if (!_connection || _socketMonitorStopping) return;
  const open = Array.isArray(openPositions) ? openPositions.filter((p) => p && !p.closed) : [];
  const closed = getTrackedPositions(false).filter((p) => p?.closed);
  await applyPoolSet(desiredPoolSet([...open, ...closed]));
}

function handlePoolAccountChange(poolAddress, accountInfo) {
  if (!_coder) return;
  try {
    const decoded = _coder.accounts.decode("lbPair", accountInfo.data);
    const activeId = decoded.activeId;
    if (activeId == null) return;

    // Persist this pool-level bin tick (DATA CAPTURE ONLY — ground truth for the
    // replay harness; no behavior change). Fires on every account-change event the
    // socket delivers, giving denser bin coverage than the poller. recordTick is
    // synchronous + never-throws + no-ops unless pg + capture on.
    recordTick({ pool_address: poolAddress, active_bin: activeId, source: "socket" });

    if (_binEventSink) {
      try { _binEventSink(poolAddress, activeId, Date.now()); } catch { /* sink faults never break the socket handler */ }
    }

    // Retrieve the open position associated with this pool
    const openPositions = getTrackedPositions(true);
    const position = openPositions.find(p => p.pool === poolAddress);

    if (position && !position.closed) {
      const minBin = position.bin_range?.min;
      const maxBin = position.bin_range?.max;
      if (minBin == null || maxBin == null) return;

      const isOor = activeId < minBin || activeId > maxBin;
      const currentOor = position.out_of_range_since != null;

      if (isOor && !currentOor) {
        log("socket_monitor", `Position ${position.position.slice(0, 8)} went OUT OF RANGE (Active bin: ${activeId} vs range: [${minBin}, ${maxBin}])`);
        markOutOfRange(position.position);
        
        // Trigger immediate force-sync to evaluate exit rules without waiting for the next cron tick
        triggerImmediateSync();
      } else if (!isOor && currentOor) {
        log("socket_monitor", `Position ${position.position.slice(0, 8)} returned IN RANGE (Active bin: ${activeId} vs range: [${minBin}, ${maxBin}])`);
        markInRange(position.position);
      }
    }
  } catch (err) {
    log("socket_monitor_error", `Failed to handle account change event: ${err.message}`);
  }
}

function triggerImmediateSync() {
  const forceSyncFile = repoPath(".force-sync");
  try {
    const now = Date.now();
    if (now - _lastForceSyncRequestAt < FORCE_SYNC_MIN_INTERVAL_MS) return;
    // Coalesce transitions that arrive before the PnL poller consumes the IPC
    // file. The consumer also applies a time-based cooldown for flapping state
    // that is observed across multiple poller intervals.
    if (fs.existsSync(forceSyncFile)) return;
    fs.writeFileSync(forceSyncFile, "true", "utf8");
    _lastForceSyncRequestAt = now;
  } catch (e) {
    // ignore
  }
}
