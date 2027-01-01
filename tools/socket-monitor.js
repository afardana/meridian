import { PublicKey } from "@solana/web3.js";
import fs from "fs";
import { log } from "../logger.js";
import { repoPath } from "../repo-root.js";
import { isProPosition } from "../venues/dlmm-pro/venue.js";
import { getTrackedPosition, getTrackedPositions, markOutOfRange, markInRange, setOpenPoolsListener } from "../state.js";
import { createSyncScheduler, diffPoolSets } from "../socket-sync.js";
import { installReconnectBackoff } from "../ws-backoff.js";
import { guardClient, callGuardStats } from "../ws-call-guard.js";
import { libraryResubscribeSupport, clientSubscriptionState, socketOpen, resetForReconnect, resubscribeClientIds, inCloseGap, markServerDisposed, releaseServerDisposedMarks, disposedMarkSupport } from "../ws-resubscribe.js";
import { createLineLimiter } from "../ws-line-limiter.js";
import { CODE1000_REPAIR, newRepairState, decideCode1000, armDelay, effectiveLevel } from "../code1000-repair.js";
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

// ── Server close with code 1000 + silent-subscription detector (2026-12-01 follow-up) ─────────
// web3.js leaves every subscription `subscribed` after a close with code 1000 and reconnects
// without resubscribing (ws-resubscribe.js has the library lines): the close handler puts them
// back to pending so the library's own open path re-sends them. Independently, a pool whose
// active bin the POLLER saw move SILENT_DETECTOR.minMoves times over at least minMs while this
// monitor received no notification for it has a dead subscription, whatever the cause: that pool
// is resubscribed (escalating to everything incl. the wallet subscription when it is two pools at
// once or the same pool again within poolCooldownMs). All of it only on an event; no polling.
let _now = () => Date.now();          // detector clock (test seam _setClockForTests)
export const SILENT_DETECTOR = Object.freeze({
  minMoves: 3,                 // K: distinct active-bin changes seen by the poller
  minMs: 5 * 60_000,           // N: with no socket notification for the pool for at least this long
  poolCooldownMs: 10 * 60_000, // one single-pool resubscribe per pool per 10 min (again → escalate)
  fullCooldownMs: 30 * 60_000, // one full resubscribe per 30 min
  escalateWindowMs: 60_000,    // a second pool within this window = "two pools at once"
});
let _silentCfg = SILENT_DETECTOR;
// pool -> { since, lastBin, moves, lastNotifAt, lastResubAt, pair }: created with the pool's
// subscription, deleted with it (bounded by the subscription map).
const _poolWatch = new Map();
let _lastFullResubAt = -Infinity;
let _pendingResubReport = null;   // { held } after a code-1000 close, reported after the next open
let _resubReportTimer = null;
let _unsupportedLogged = false;
let _markUnsupportedLogged = false;
const WS_EVENT_LOG_WINDOW_MS = 10 * 60_000;
const WS_EVENT_LOG_MAX = 20;      // per window; then one summary line when the window ends (ws-line-limiter.js)
const RESUB_REPORT_DELAY_MS = 3_000;
const _socketStats = {
  code1000_closes: 0, code1000_reset_entries: 0, code1000_reestablished: 0,
  code1000_immediate_repairs: 0, code1000_deferred_scheduled: 0, code1000_deferred_done: 0, code1000_deferred_skipped: 0,
  stale_state_at_start: 0, silent_pool_resubscribes: 0, silent_full_resubscribes: 0,
  silent_suppressed: 0, silent_deferred_owner: 0, resubscribe_unsupported: 0,
  reconnect_hints: 0, reconnect_hints_coalesced: 0, health_lines_suppressed: 0, event_lines_suppressed: 0,
  dead_id_marks_added: 0, dead_id_marks_released: 0, dead_id_marks_unsupported: 0,
};

// Amplifier limits (2026-12-01): a socket that closes and reopens fast — a 1006 flap at the
// back-off's pace or a code-1000 close — must not turn into owner scans or log lines at that pace.
// The parent sent one discovery hint 2 s after EVERY open and logged every open / close / error.
export const RECONNECT_HINT = Object.freeze({ delayMs: 2_000, minIntervalMs: 60_000 });
let _hintCfg = RECONNECT_HINT;
let _lastReconnectHintAt = -Infinity;
let _reconnectHintTimer = null;
const HEALTH_LOG_WINDOW_MS = 10 * 60_000;
const HEALTH_LOG_MAX = 20;         // open / close / error lines per 10 min; then one summary line
const LOG_QUIET_MS = 60_000;       // the first line after ≥ 60 s with none is always logged
// Both limiters (ws-line-limiter.js): the first 20 lines per 10-min window, the first line after a
// minute of quiet always, and the count of the rest in one summary line when the window ends (an
// unref'd timer, armed only while something is counted; cleared — summary emitted — on stop).
const _healthLimiter = createLineLimiter({
  windowMs: HEALTH_LOG_WINDOW_MS, max: HEALTH_LOG_MAX, quietMs: LOG_QUIET_MS, now: () => _now(),
  emit: (line) => { if (typeof line === "string") log("socket_monitor_error", line); else log(line.category, line.msg); },
  summary: (n, spanMs) => `[WS_HEALTH] ${n} more open/close/error line(s) suppressed in the last ${Math.max(1, Math.ceil(spanMs / 60_000))} min`,
  onSuppressed: () => { _socketStats.health_lines_suppressed++; },
});
const _eventLimiter = createLineLimiter({
  windowMs: WS_EVENT_LOG_WINDOW_MS, max: WS_EVENT_LOG_MAX, quietMs: LOG_QUIET_MS, now: () => _now(),
  emit: (line) => log("socket_monitor_error", line),
  summary: (n, spanMs) => `[WS_HEALTH] ${n} more event line(s) suppressed in the last ${Math.max(1, Math.ceil(spanMs / 60_000))} min`,
  onSuppressed: () => { _socketStats.event_lines_suppressed++; },
});

/** A [WS_HEALTH] open / close / error line through the limiter. Never throws. */
function logHealth(category, msg) {
  try { _healthLimiter.log({ category, msg }); } catch { /* logging only */ }
}

// One hourly summary of getSocketMonitorStats() (2026-12-01 follow-up): the counters otherwise had
// no production reader. Logged only when a counter changed since the last line (and is not all
// zero); totals since the process started. The hour is kept across a stop → start (cron interval
// change, /pause, /resume): the timer is armed at start for what is left of it, cleared on stop.
export const STATS_LINE_INTERVAL_MS = 60 * 60_000;
let _statsIntervalMs = STATS_LINE_INTERVAL_MS;
let _statsTimer = null;
let _statsAnchorAt = null;   // start of the current hour (first start, or the last tick)
let _lastStatsKey = null;

/**
 * Owner-scan hint after a (re)open: the first one 2 s after the open as before; then at most one
 * per minute — opens inside the minute are served by ONE trailing hint at the minute's end.
 */
function scheduleReconnectHint() {
  try {
    if (_reconnectHintTimer) { _socketStats.reconnect_hints_coalesced++; return; }
    const since = _now() - _lastReconnectHintAt;
    const delay = since >= _hintCfg.minIntervalMs ? _hintCfg.delayMs : Math.max(_hintCfg.delayMs, _hintCfg.minIntervalMs - since);
    _reconnectHintTimer = setTimeout(() => {
      _reconnectHintTimer = null;
      if (_socketMonitorStopping || !_wsTransportHealthy) return;
      _lastReconnectHintAt = _now();
      _socketStats.reconnect_hints++;
      requestPositionDiscovery("WebSocket reconnect");
    }, delay);
    _reconnectHintTimer.unref?.();
  } catch { /* never into the socket */ }
}

// Code-1000 repair bound (code1000-repair.js): per-Connection state, one deferred timer each.
let _repairCfg = CODE1000_REPAIR;
const _repairStates = new WeakMap(); // Connection -> state (+ timer)
function repairState(conn) {
  let st = _repairStates.get(conn);
  if (!st) { st = { ...newRepairState(), timer: null, timerGen: null, deadHashes: new Set(), marks: new Set() }; _repairStates.set(conn, st); }
  return st;
}

/** Counters of the code-1000 resubscribe and the silent-subscription detector (health / tests). */
export function getSocketMonitorStats() {
  const st = _connection ? _repairStates.get(_connection) : null;
  return {
    ..._socketStats,
    code1000_level: st ? effectiveLevel(st, _now(), socketOpen(_connection), _repairCfg) : 0,
    code1000_deferred_pending: !!st?.timer,
    watched_pools: _poolWatch.size, subscribed_pools: _subscriptions.size, wallet_subscribed: _positionSubscription != null,
  };
}

function newPoolWatch(t) {
  return { since: t, lastBin: null, moves: 0, lastNotifAt: 0, lastResubAt: -Infinity, pair: null };
}

function heldClientIds() {
  const ids = [..._subscriptions.values()];
  if (_positionSubscription != null) ids.push(_positionSubscription);
  return ids;
}

/** One [WS_HEALTH] event line through the event limiter (20 per 10 min, see above). */
function logWsEvent(msg) {
  try { _eventLimiter.log(msg); } catch { /* logging only */ }
}

/** The stats line, or null when no counter changed since the last one (or all are zero). */
function statsLine() {
  const s = getSocketMonitorStats();
  let g = { deferred: 0 };
  try { g = callGuardStats() || g; } catch { /* counter only */ }
  const counters = [
    s.code1000_closes, s.code1000_immediate_repairs, s.code1000_deferred_done, s.code1000_deferred_skipped,
    s.silent_pool_resubscribes, s.silent_full_resubscribes, s.silent_suppressed, g.deferred ?? 0,
    s.health_lines_suppressed, s.event_lines_suppressed,
  ];
  const key = counters.join(",");
  if (counters.every((x) => !x) || key === _lastStatsKey) return null;
  _lastStatsKey = key;
  return `[WS_HEALTH] stats: code1000 closes ${s.code1000_closes} (immediate ${s.code1000_immediate_repairs}, deferred ${s.code1000_deferred_done} done / ${s.code1000_deferred_skipped} skipped), `
    + `silent resubscribes ${s.silent_pool_resubscribes} pool / ${s.silent_full_resubscribes} full (${s.silent_suppressed} suppressed), `
    + `call-guard deferrals ${g.deferred ?? 0}, health lines suppressed ${s.health_lines_suppressed} (event lines ${s.event_lines_suppressed}), `
    + `watched ${s.watched_pools} subscribed ${s.subscribed_pools}`;
}

function clearStatsTimer() {
  if (_statsTimer) { clearTimeout(_statsTimer); _statsTimer = null; }
}

/** Arm the hourly stats line for what is left of the current hour (unref'd, one per generation). */
function armStatsLine() {
  try {
    clearStatsTimer();
    const t = _now();
    if (_statsAnchorAt == null || _statsAnchorAt > t) _statsAnchorAt = t;
    const delay = Math.max(0, Math.min(_statsIntervalMs, _statsAnchorAt + _statsIntervalMs - t));
    const gen = _lifecycleGen;
    _statsTimer = setTimeout(() => {
      _statsTimer = null;
      if (gen !== _lifecycleGen || _socketMonitorStopping) return;
      try {
        _statsAnchorAt = _now();
        const line = statsLine();
        if (line) log("socket_monitor", line);
      } catch { /* logging only */ }
      armStatsLine();
    }, delay);
    _statsTimer.unref?.();
  } catch { /* never into the start */ }
}

/** Track (per Connection) the dead-id marks this module adds, and release those no longer carried. */
function markDeadIds(conn, st) {
  const why = disposedMarkSupport(conn);
  if (why) {
    _socketStats.dead_id_marks_unsupported++;
    if (!_markUnsupportedLogged) {
      _markUnsupportedLogged = true;
      log("socket_monitor_error", `[WS_HEALTH] cannot mark the dead subscription ids of a code-1000 close: web3.js internals changed (${why}); a removal during the deferral may unsubscribe a dead id`);
    }
    return 0;
  }
  const n = markServerDisposed(conn, st.marks);
  _socketStats.dead_id_marks_added += n;
  return n;
}
function releaseDeadIdMarks(conn, st) {
  try {
    if (!st?.marks?.size) return 0;
    const n = releaseServerDisposedMarks(conn, st.marks);
    _socketStats.dead_id_marks_released += n;
    return n;
  } catch { return 0; }
}

function noteResubscribeUnsupported(conn) {
  _socketStats.resubscribe_unsupported++;
  if (_unsupportedLogged) return;
  _unsupportedLogged = true;
  log("socket_monitor_error", `[WS_HEALTH] cannot re-establish subscriptions: web3.js internals changed (${libraryResubscribeSupport(conn)}); a restart resubscribes`);
}

// Connections whose rpc client carries the permanent code-1000 guard (installed once, never
// removed: a close that lands while no monitor is attached — between an un-awaited stop and the
// next start — must be repaired too, and the next start may find the new socket already open).
const _closeGuarded = new WeakSet();

/**
 * Install, once per Connection, the rpc-client listeners of the code-1000 repair (never removed:
 * a close that lands while no monitor is attached — between an un-awaited stop and the next start
 * — must be handled too).
 *   'open'  (after web3.js's own `_wsOnOpen`, which has just sent every pending entry): records
 *           whether subscriptions were sent on this socket (`loadedAt`) or nothing was (`null`).
 *   'close' with code 1000 (after web3.js's own listener, which has already called connect() and
 *           left every entry as it was; the new socket is not open yet): when entries are stale and
 *           the monitor is attached, the rate bound (code1000-repair.js) decides between an
 *           IMMEDIATE repair (resetForReconnect: the reopen re-sends everything) and a DEFERRED one
 *           (nothing reset now — the parent's behaviour — and one timer, escalating 15 s … 30 min).
 *           Not attached (stopped / restarting): the old reset (entries without a callback are then
 *           deleted locally, nothing is sent for them; the next start's own subscribes go out once).
 *   'close' with any other code: web3.js's implicit-close branch already set every entry pending
 *           and the reopen re-sends them — the deferred repair, if any, is no longer needed.
 *   web3.js's own idle close (code 1000) happens only when NO entry is left: nothing to do.
 */
function installNormalClosureGuard(connection) {
  try {
    const ws = connection?._rpcWebSocket;
    if (!ws || typeof ws.on !== "function" || _closeGuarded.has(connection)) return;
    _closeGuarded.add(connection);
    const st = repairState(connection);
    if (socketOpen(connection)) st.loadedAt = _now(); // attached to an open socket: count from now
    ws.on("open", () => {
      try {
        const subs = connection._subscriptionsByHash;
        let sending = 0;
        if (subs && typeof subs === "object") for (const k in subs) { const x = subs[k]?.state; if (x === "subscribing" || x === "pending") sending++; }
        st.loadedAt = sending > 0 ? _now() : null;
      } catch { /* never into the socket */ }
    });
    ws.on("close", (code) => {
      try {
        // Any other code: web3.js's implicit-close branch has just put every entry back to pending
        // (it re-sends them on reopen), so no entry is stale any more and the dead-id marks go too.
        if (code !== 1000) { st.stale = false; st.deadHashes.clear(); clearDeferredRepair(st); releaseDeadIdMarks(connection, st); return; }
        if (libraryResubscribeSupport(connection)) {
          if (connection === _connection && heldClientIds().length) noteResubscribeUnsupported(connection);
          return;
        }
        const attached = connection === _connection && !_socketMonitorStopping;
        const held = attached ? heldClientIds().length : 0;
        if (!held) {
          const reset = resetForReconnect(connection);
          if (reset) releaseDeadIdMarks(connection, st);
          if (reset) {
            _socketStats.code1000_reset_entries += reset;
            logWsEvent(`[WS_HEALTH] state=closed code=1000 while the monitor was stopped/restarting — ${reset} web3.js subscription entr${reset === 1 ? "y" : "ies"} reset to pending`);
          }
          return;
        }
        if (!hasStaleEntries(connection)) return; // nothing web3.js still calls live
        _socketStats.code1000_closes++;
        const t = _now();
        const d = decideCode1000(st, t, _repairCfg);
        if (d.action === "immediate") {
          const reset = resetForReconnect(connection);
          releaseDeadIdMarks(connection, st);
          _socketStats.code1000_reset_entries += reset;
          _socketStats.code1000_immediate_repairs++;
          st.deadHashes.clear();
          clearDeferredRepair(st);
          _pendingResubReport = { held };
          logWsEvent(`[WS_HEALTH] state=closed code=1000 with ${held} subscription(s) held — server-initiated close, resubscribing`);
          return;
        }
        // The server dropped every subscription with the connection: a later removal of a stale entry
        // must not unsubscribe its dead id (web3.js retries an error answer forever). The dead id is
        // replaced by a mark no server id can equal (ws-resubscribe.js markServerDisposed).
        markDeadIds(connection, st);
        // Subscribes in flight at this close are never answered: their entries stay `subscribing`.
        try {
          for (const k in connection._subscriptionsByHash) if (connection._subscriptionsByHash[k]?.state === "subscribing") st.deadHashes.add(k);
        } catch { /* best effort */ }
        if (st.timer) return; // one deferred repair per connection is already pending
        const delayMs = armDelay(st, { advance: true }, _repairCfg);
        scheduleDeferredRepair(connection, st, delayMs);
        _socketStats.code1000_deferred_scheduled++;
        logWsEvent(`[WS_HEALTH] code-1000 close ${Math.round(d.heldMs / 1000)} s after open (${d.recent} in ${_repairCfg.budgetWindowMs / 60_000} min) — resubscribe deferred ${Math.round(delayMs / 1000)} s`);
      } catch { /* never into the socket */ }
    });
  } catch { /* best effort */ }
}

function hasStaleEntries(conn) {
  try {
    for (const k in conn._subscriptionsByHash) { const x = conn._subscriptionsByHash[k]?.state; if (x && x !== "pending") return true; }
  } catch { /* fall through */ }
  return false;
}

function clearDeferredRepair(st) {
  if (st.timer) { clearTimeout(st.timer); st.timer = null; }
  st.pendingDelayMs = null;
}

function scheduleDeferredRepair(conn, st, delayMs) {
  clearDeferredRepair(st);
  st.pendingDelayMs = delayMs;
  st.timerGen = _lifecycleGen;
  st.timer = setTimeout(() => runDeferredRepair(conn, st), delayMs);
  st.timer.unref?.();
}

/**
 * The deferred code-1000 repair: only in the same monitor generation, on an OPEN socket outside the
 * close gap, and only while the entries are still stale; through the same path as the detector's
 * full resubscribe (resubscribeClientIds), sharing its rate-limit clock. Socket not open: the
 * library's reconnect owns it — re-armed at the same level.
 */
function runDeferredRepair(conn, st) {
  st.timer = null;
  try {
    if (st.timerGen !== _lifecycleGen || _socketMonitorStopping || conn !== _connection) { st.pendingDelayMs = null; _socketStats.code1000_deferred_skipped++; return; }
    if (!st.stale) { st.pendingDelayMs = null; _socketStats.code1000_deferred_skipped++; return; }
    if (!socketOpen(conn) || inCloseGap(conn) || conn._rpcWebSocketConnected !== true) {
      scheduleDeferredRepair(conn, st, st.pendingDelayMs ?? armDelay(st, { advance: false }, _repairCfg)); // same level
      return;
    }
    const ids = heldClientIds();
    if (!ids.length || libraryResubscribeSupport(conn)) { st.stale = false; st.pendingDelayMs = null; releaseDeadIdMarks(conn, st); _socketStats.code1000_deferred_skipped++; return; }
    const t = _now();
    const r = resubscribeClientIds(conn, ids, { deadHashes: st.deadHashes });
    releaseDeadIdMarks(conn, st); // an entry this monitor does not hold keeps its mark while still stale
    st.deadHashes.clear();
    st.stale = false;
    st.loadedAt = t;
    st.pendingDelayMs = null;
    _lastFullResubAt = t; // shared with the detector's full resubscribe: they never stack
    for (const w of _poolWatch.values()) { w.lastResubAt = t; w.since = t; w.moves = 0; }
    _socketStats.code1000_deferred_done++;
    logWsEvent(`[WS_HEALTH] deferred code-1000 resubscribe: ${r.reset}/${ids.length} subscription(s) re-sent`);
  } catch { /* never throws from a timer */ }
}

function scheduleResubscribeReport() {
  if (!_pendingResubReport) return;
  const rep = _pendingResubReport;
  _pendingResubReport = null;
  if (_resubReportTimer) clearTimeout(_resubReportTimer);
  const gen = _lifecycleGen;
  _resubReportTimer = setTimeout(() => {
    _resubReportTimer = null;
    try {
      if (gen !== _lifecycleGen || _socketMonitorStopping || !_connection) return;
      const ids = heldClientIds();
      const ok = ids.filter((id) => clientSubscriptionState(_connection, id) === "subscribed").length;
      _socketStats.code1000_reestablished += ok;
      logWsEvent(`[WS_HEALTH] re-established ${ok}/${ids.length} subscription(s) on the server after the code-1000 close (${rep.held} held at the close)`);
    } catch { /* logging only */ }
  }, RESUB_REPORT_DELAY_MS);
  _resubReportTimer.unref?.();
}

function poolHasOpenPosition(pool) {
  for (const p of getTrackedPositions(true)) if (p?.pool === pool) return true;
  return false;
}

/** Resubscribe every held subscription (wallet included) on the open socket; ≤ 1 per fullCooldownMs. */
function fullResubscribe(reason) {
  const t = _now();
  if (t - _lastFullResubAt < _silentCfg.fullCooldownMs) {
    _socketStats.silent_suppressed++;
    logWsEvent(`[WS_HEALTH] full resubscribe suppressed (${reason}): the last one was ${((t - _lastFullResubAt) / 60_000).toFixed(1)} min ago (limit 1 per ${_silentCfg.fullCooldownMs / 60_000} min)`);
    return;
  }
  const conn = _connection;
  if (libraryResubscribeSupport(conn)) { noteResubscribeUnsupported(conn); return; }
  _lastFullResubAt = t;
  const ids = heldClientIds();
  const r = resubscribeClientIds(conn, ids);
  const st = repairState(conn);
  st.loadedAt = t; // subscriptions just (re)sent on this socket
  for (const w of _poolWatch.values()) { w.lastResubAt = t; w.since = t; w.moves = 0; }
  _socketStats.silent_full_resubscribes++;
  logWsEvent(`[WS_HEALTH] silent subscriptions (${reason}) — transport suspect: resubscribing everything incl. the wallet subscription (${r.reset}/${ids.length} re-sent)`);
}

function onSilentPool(pool, w) {
  const t = _now();
  const restart = () => { w.since = t; w.moves = 0; };
  const conn = _connection;
  // No trigger while the socket is not open (outage / back-off): the reconnect resubscribes.
  if (!conn || _socketMonitorStopping || !_wsTransportHealthy || conn._rpcWebSocketConnected !== true || !socketOpen(conn)) { restart(); return; }
  // A code-1000 repair is pending (stale entries, a deferred timer): it owns the resubscribe and its
  // escalation is the rate bound; the detector does not add subscribes on top.
  const rst = _repairStates.get(conn);
  if (rst && (rst.stale || rst.timer)) { _socketStats.silent_deferred_owner++; restart(); return; }
  const clientId = _subscriptions.get(pool);
  if (clientId === undefined) { _poolWatch.delete(pool); return; }
  if (clientSubscriptionState(conn, clientId) !== "subscribed") { restart(); return; } // the library is on it
  if (!poolHasOpenPosition(pool)) { restart(); return; } // grace-held pool: nothing to watch
  if (libraryResubscribeSupport(conn)) { noteResubscribeUnsupported(conn); restart(); return; }
  const name = w.pair || pool.slice(0, 8);
  logWsEvent(`[WS_HEALTH] pool ${name}: poller saw ${w.moves} bin moves in ${((t - w.since) / 60_000).toFixed(1)} min with no socket notification — resubscribing (silent subscription)`);
  const again = t - w.lastResubAt < _silentCfg.poolCooldownMs;
  let others = 0;
  for (const [p, o] of _poolWatch) if (p !== pool && t - o.lastResubAt < _silentCfg.escalateWindowMs) others++;
  if (again || others > 0) {
    fullResubscribe(again ? `again for ${name} within ${_silentCfg.poolCooldownMs / 60_000} min` : `${others + 1} pools at once`);
    restart();
    return;
  }
  const r = resubscribeClientIds(conn, [clientId]);
  w.lastResubAt = t;
  restart();
  if (r.reset) _socketStats.silent_pool_resubscribes++;
}

/**
 * The PnL poller read this pool's active bin (index.js, every position, every tick, HOLD included).
 * Synchronous, O(1), never throws, allocates nothing unless the bin changed on a subscribed pool.
 */
export function notePollerActiveBin(pool, activeBin, pair) {
  try {
    const w = typeof pool === "string" ? _poolWatch.get(pool) : undefined;
    if (w === undefined) return;
    const bin = typeof activeBin === "number" ? activeBin : Number(activeBin);
    if (!Number.isFinite(bin) || w.lastBin === bin) return;
    const first = w.lastBin === null;
    w.lastBin = bin;
    if (first) return; // the first reading is a baseline, not a move
    w.moves++;
    if (typeof pair === "string" && pair) w.pair = pair;
    if (w.moves >= _silentCfg.minMoves && _now() - w.since >= _silentCfg.minMs) onSilentPool(pool, w);
  } catch { /* never into the poller */ }
}

// Optional bin-event sink: called with (pool, activeBin, now) on every decoded lbPair
// notification. No production code registers one since the socket crash twin was removed
// (2026-12-06); the socket tests use it to observe which pools' notifications are delivered.
// The sink must never break the socket handler.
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
export function desiredPoolSet(positions = getTrackedPositions(false), nowMs = Date.now()) {
  const want = new Set();
  const closedAt = new Map(); // subscribed pool -> latest closed_at among its rows
  for (const p of positions) {
    if (!p || typeof p.pool !== "string" || !p.pool || isProPosition(p)) continue; // a Pro pool is not an lbPair: polled only
    if (!p.closed) { if (isPoolAddress(p.pool)) want.add(p.pool); continue; } // a malformed address would retry forever
    if (!_subscriptions.has(p.pool)) continue;
    // A closed_at in the future (bad clock / imported row) is ignored rather than clamped to now
    // (clamping at every evaluation would renew the grace forever): the pool then keeps it only
    // through _poolLastOpenAt, which is never later than now, so the grace ends by now + grace.
    const t = Date.parse(p.closed_at ?? "");
    if (Number.isFinite(t) && t <= nowMs && t > (closedAt.get(p.pool) ?? -Infinity)) closedAt.set(p.pool, t);
  }
  for (const pool of want) _poolLastOpenAt.set(pool, nowMs);
  for (const pool of _subscriptions.keys()) {
    if (want.has(pool)) continue;
    const last = Math.max(closedAt.get(pool) ?? -Infinity, _poolLastOpenAt.get(pool) ?? -Infinity);
    if (Number.isFinite(last) && nowMs - last < _poolGraceMs) want.add(pool);
    else _poolLastOpenAt.delete(pool);
  }
  // Prune: a pool neither subscribed nor open needs no last-seen time (e.g. one that closed
  // before its subscription was ever made); keeps the map bounded by subscriptions + open pools.
  for (const pool of _poolLastOpenAt.keys()) if (!want.has(pool) && !_subscriptions.has(pool)) _poolLastOpenAt.delete(pool);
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
/** Test seam: the detector / grace clock; no argument restores Date.now. */
export function _setClockForTests(fn) { _now = typeof fn === "function" ? fn : () => Date.now(); }
/** Test seam: override detector settings (merged over SILENT_DETECTOR); no argument restores them; also resets the global limit. */
export function _setSilentDetectorForTests(cfg) { _silentCfg = cfg ? { ...SILENT_DETECTOR, ...cfg } : SILENT_DETECTOR; _lastFullResubAt = -Infinity; _eventLimiter.reset(); }
/** Test seam: the detector's watch entry of a pool (a copy) or null. */
export function _poolWatchForTests(pool) { const w = _poolWatch.get(pool); return w ? { ...w } : null; }
/** Test seam: override the code-1000 repair bound (merged over CODE1000_REPAIR); a pending deferred repair is re-armed with the new delay of its level. No argument restores it. */
export function _setCode1000RepairForTests(cfg) {
  _repairCfg = cfg ? { ...CODE1000_REPAIR, ...cfg } : CODE1000_REPAIR;
  const st = _connection ? _repairStates.get(_connection) : null;
  if (st?.timer) { const idx = Math.max(0, Math.min(st.level - 1, _repairCfg.delaysMs.length - 1)); scheduleDeferredRepair(_connection, st, _repairCfg.delaysMs[idx]); }
}
/** Test seam: the monitor Connection's code-1000 repair state (a copy) incl. whether its timer is ref'd. */
export function _code1000StateForTests() {
  const st = _connection ? _repairStates.get(_connection) : null;
  if (!st) return null;
  return { loadedAt: st.loadedAt, immediate: [...st.immediate], level: st.level, stale: st.stale, pendingDelayMs: st.pendingDelayMs, timerPending: !!st.timer, timerHasRef: st.timer ? st.timer.hasRef() : null };
}
/** Test seam: override the reconnect-hint limiter ({ delayMs, minIntervalMs }); no argument restores it and resets its clock. */
export function _setReconnectHintForTests(cfg) { _hintCfg = cfg ? { ...RECONNECT_HINT, ...cfg } : RECONNECT_HINT; _lastReconnectHintAt = -Infinity; if (_reconnectHintTimer) { clearTimeout(_reconnectHintTimer); _reconnectHintTimer = null; } }
/** Test seam: reset the open/close/error line limiter (optionally with a lower per-window maximum). */
export function _resetHealthLogForTests({ max = HEALTH_LOG_MAX, windowMs = HEALTH_LOG_WINDOW_MS } = {}) { _healthLimiter.reset({ max, windowMs }); }
/** Test seam: the open/close/error limiter's counters and timer state. */
export function _healthLimiterStateForTests() { return _healthLimiter.state(); }
/** Test seam: the dead-id marks this module holds on the monitor Connection (a copy). */
export function _deadIdMarksForTests(conn = _connection) { const st = conn ? _repairStates.get(conn) : null; return st ? new Set(st.marks) : new Set(); }
/** Test seam: the stats line interval (ms; no argument restores the hour) — re-arms a running timer and restarts the hour. */
export function _setStatsLineForTests({ intervalMs } = {}) { _statsIntervalMs = Number.isFinite(intervalMs) ? Math.max(1, intervalMs) : STATS_LINE_INTERVAL_MS; _statsAnchorAt = null; _lastStatsKey = null; if (_statsTimer) armStatsLine(); }
/** Test seam: whether the stats timer is pending and whether it holds the process. */
export function _statsTimerForTests() { return { pending: !!_statsTimer, hasRef: _statsTimer ? _statsTimer.hasRef() : null }; }
/** Test seam: the last-seen-open map size (grace bookkeeping). */
export function _poolLastOpenAtSizeForTests() { return _poolLastOpenAt.size; }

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
  // The call guard (ws-call-guard.js): normally already installed by the Connection factory that
  // created this Connection (tools/pnl.js getConnectionForUrl; tools/dlmm.js and tools/wallet.js
  // getConnection install it on theirs); this covers a Connection created elsewhere. Idempotent.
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
      // Detector windows start again at every open (notifications could not arrive while down).
      try { const t = _now(); for (const w of _poolWatch.values()) { w.since = t; w.moves = 0; } } catch { /* never into the socket */ }
      scheduleResubscribeReport();
      if (_positionSocketEverConnected) _positionSocketReconnects++;
      _positionSocketEverConnected = true;
      updatePositionDiscoveryHealth();
      logHealth("socket_monitor", `[WS_HEALTH] state=connected reconnects=${_positionSocketReconnects} hints=${_positionSocketHints}`);
      // web3.js resubscribes its client subscriptions after the transport opens; this delayed
      // hint reconciles any account changes during the outage (≤ 1 per minute, see above).
      scheduleReconnectHint();
      // A pure set comparison (web3.js itself resubscribes what it holds); nothing to do when equal.
      requestSocketSync("socket open");
    },
    error: (err) => {
      _wsTransportHealthy = false;
      _positionSocketErrors++;
      updatePositionDiscoveryHealth();
      logHealth("socket_monitor_error", `[WS_HEALTH] state=error errors=${_positionSocketErrors}: ${String(err?.message || err).slice(0, 180)}`);
    },
    close: (code) => {
      _wsTransportHealthy = false;
      updatePositionDiscoveryHealth();
      const next = (() => { try { return _backoff?.last?.(); } catch { return null; } })();
      const retry = next ? ` reconnect_attempt=${next.attempt} next_in_ms=${next.delay_ms}` : "";
      logHealth("socket_monitor_error", `[WS_HEALTH] state=closed code=${code ?? "unknown"} uptime_ms=${_positionSocketStartedAt ? Date.now() - _positionSocketStartedAt : 0}${retry}; owner-scan fallback restored`);
      // A code-1000 close is repaired by the connection-level guard (installNormalClosureGuard).
    },
  };
  for (const [event, handler] of Object.entries(handlers)) websocket.on(event, handler);
  _wsHealthHandlers = { websocket, handlers };
  installNormalClosureGuard(connection);
  // A restart on a Connection whose last code-1000 close was deferred: the stop cleared the timer
  // (a timer never acts across generations); this generation re-arms it at the same level.
  try {
    const rst = _repairStates.get(connection);
    if (rst?.stale && !rst.timer) scheduleDeferredRepair(connection, rst, rst.pendingDelayMs ?? armDelay(rst, { advance: false }, _repairCfg));
  } catch { /* never into the start */ }
  // Defensive: entries `subscribed` on a socket that is not open can only be left by a code-1000
  // close the guard did not see (a client created before this code): the same repair.
  try {
    if (!libraryResubscribeSupport(connection) && !socketOpen(connection)) {
      const stale = resetForReconnect(connection);
      if (stale) releaseDeadIdMarks(connection, repairState(connection));
      if (stale) {
        _socketStats.stale_state_at_start += stale;
        logWsEvent(`[WS_HEALTH] ${stale} subscription(s) marked live by web3.js on a closed socket at start — resubscribing on open`);
      }
    }
  } catch { /* never into the start */ }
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
    _poolWatch.clear();
    if (snapshot.conn) {
      const rst = _repairStates.get(snapshot.conn);
      // Marks still carried by a stale entry stay (the snapshot removal below must stay local).
      if (rst) { clearDeferredRepair(rst); releaseDeadIdMarks(snapshot.conn, rst); }
    }
    clearStatsTimer();
    _healthLimiter.stop();
    _eventLimiter.stop();
    if (_reconnectHintTimer) { clearTimeout(_reconnectHintTimer); _reconnectHintTimer = null; }
    _pendingResubReport = null;
    if (_resubReportTimer) { clearTimeout(_resubReportTimer); _resubReportTimer = null; }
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
  if (snapshot.wallet == null && !snapshot.pools.length) return;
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
  armStatsLine();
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
    _poolWatch.delete(pool);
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
      _poolWatch.set(poolAddr, newPoolWatch(_now()));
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
  // Detector: every notification counts as "the socket is alive for this pool", whether or not
  // it moved the bin (set before anything that could return or throw).
  const w = _poolWatch.get(poolAddress);
  if (w !== undefined) { const t = _now(); w.lastNotifAt = t; w.since = t; w.moves = 0; }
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
