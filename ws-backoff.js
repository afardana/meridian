// Bounded exponential back-off for the PnL WebSocket's reconnects (efficiency review, 2026-12-01).
//
// How the library reconnects (web3.js 1.98.x + rpc-websockets 9.3.x, read from source):
//   web3.js builds the client with { autoconnect: false, max_reconnects: Infinity } and the
//   rpc-websockets default reconnect_interval of 1000 ms. On every non-1000 socket close the
//   client runs   this.current_reconnects++;
//                  this.reconnect_timer_id = setTimeout(() => this._connect(...), this.reconnect_interval)
//   i.e. it READS this.reconnect_interval at each scheduling, and resets current_reconnects to 0
//   on every 'open'. So a fixed 1 s retry forever (86,400 connection attempts in a 24 h outage;
//   a connection attempt costs a provider credit).
//
// Mechanism: an own accessor property `reconnect_interval` on THIS client instance (never a
// prototype) whose getter answers delayFor(current_reconnects). The library reads it exactly once
// per scheduling, after incrementing current_reconnects, so the n-th consecutive failure gets
// delay(n). Feature-detected: when the client does not look like rpc-websockets' (a library
// upgrade), nothing is installed, one warning is logged and today's behaviour stays.
//
// Schedule: failures 1..5 retry after 1000 ms (exactly today's interval, no jitter), then
// 2 s, 4 s, 8 s, 16 s, 32 s, then 60 s (cap), each of the post-fast delays multiplied by a
// jitter factor in [0.8, 1.0] (never longer than the cap, never shorter than today's 1 s).
// A connection that stayed up >= 30 s resets the schedule; a shorter one does not (a flapping
// link keeps backing off).

export const WS_TODAY_RECONNECT_INTERVAL_MS = 1000;

export const WS_BACKOFF = Object.freeze({
  fastAttempts: 5,
  baseMs: WS_TODAY_RECONNECT_INTERVAL_MS,
  capMs: 60_000,
  minJitterFactor: 0.8,
  resetAfterUpMs: 30_000,
  logAllUpTo: 10, // log every scheduling up to this attempt, then at most one line per logEveryMs
  logEveryMs: 60_000,
});

const clamp01 = (x) => (Number.isFinite(x) ? Math.min(1, Math.max(0, x)) : 0);

/** Delay before retry number n (n = consecutive failures so far, 1-based). */
export function reconnectDelayMs(n, random = Math.random, cfg = WS_BACKOFF) {
  const k = Math.max(1, Math.floor(Number(n)) || 1);
  if (k <= cfg.fastAttempts) return cfg.baseMs;
  const raw = Math.min(cfg.capMs, cfg.baseMs * 2 ** (k - cfg.fastAttempts));
  const factor = cfg.minJitterFactor + (1 - cfg.minJitterFactor) * clamp01(random());
  return Math.round(raw * factor);
}

/**
 * Number of connection attempts made during an outage of `totalMs` (the first retry follows the
 * drop), with every delay at `factor` of its un-jittered value for the jittered ones (1 = no
 * jitter = the fewest attempts, minJitterFactor = the most).
 */
export function attemptsInOutage(totalMs, { jitterFactor = 1, cfg = WS_BACKOFF } = {}) {
  let t = 0;
  let attempts = 0;
  for (let n = 1; ; n++) {
    const raw = n <= cfg.fastAttempts ? cfg.baseMs : Math.min(cfg.capMs, cfg.baseMs * 2 ** (n - cfg.fastAttempts));
    t += n <= cfg.fastAttempts ? raw : Math.round(raw * jitterFactor);
    if (t > totalMs) return attempts;
    attempts++;
  }
}

/** Pure schedule state; the accessor only forwards to delayFor(). */
export function createReconnectBackoff({ now = Date.now, random = Math.random, cfg = WS_BACKOFF, onSchedule = null } = {}) {
  let carry = 0;        // failures of earlier, short-lived connections in the same streak
  let openedAt = null;  // when the current connection opened (until the first drop reads it)
  let gen = 0;          // open counter (a key never repeats across connections)
  let lastKey = null;
  let lastDelay = cfg.baseMs;
  let lastAttempt = 0;
  let lastWasAfterOpen = false;
  let lastUpMs = null;

  return {
    /** Call from the client's 'open' event (before the library resets current_reconnects). */
    noteOpen(currentReconnects) {
      gen++;
      if (openedAt !== null) carry = 0; // the previous connection ended by an explicit close: no failure streak
      const cr = Number.isFinite(Number(currentReconnects)) ? Math.max(0, Math.floor(Number(currentReconnects))) : 0;
      carry += cr;
      openedAt = now();
      lastKey = null;
    },
    /** Delay for the scheduling the library is making now (currentReconnects already incremented). */
    delayFor(currentReconnects) {
      const cr = Math.floor(Number(currentReconnects));
      if (!Number.isFinite(cr) || cr < 1) return cfg.baseMs; // a read made by connect(), not a scheduling
      const key = `${gen}:${cr}`;
      if (key === lastKey) return lastDelay;
      let afterOpen = false;
      if (openedAt !== null) { // the first scheduling after a connection that was open
        afterOpen = true;
        lastUpMs = now() - openedAt;
        openedAt = null;
        if (lastUpMs >= cfg.resetAfterUpMs) carry = 0;
      }
      const n = carry + cr;
      const delay = reconnectDelayMs(n, random, cfg);
      lastKey = key;
      lastDelay = delay;
      lastAttempt = n;
      lastWasAfterOpen = afterOpen;
      if (onSchedule) { try { onSchedule({ attempt: n, delay_ms: delay, after_open: afterOpen, up_ms: afterOpen ? lastUpMs : null }); } catch { /* never into the library */ } }
      return delay;
    },
    /** The scheduling decided most recently: { attempt, delay_ms } (null before the first). */
    last() { return lastKey === null ? null : { attempt: lastAttempt, delay_ms: lastDelay, after_open: lastWasAfterOpen }; },
  };
}

/** Why the client cannot take the accessor, or null when it can. */
export function detectReconnectClient(ws) {
  if (!ws || typeof ws !== "object") return "no WebSocket client";
  if (typeof ws.on !== "function") return "client has no event interface";
  const d = Object.getOwnPropertyDescriptor(ws, "reconnect_interval");
  if (!d || !("value" in d) || !Number.isFinite(d.value)) return "reconnect_interval is not an own numeric property";
  if (d.configurable === false) return "reconnect_interval is not configurable";
  if (typeof ws.current_reconnects !== "number") return "current_reconnects is not a number";
  if (ws.reconnect !== true) return "automatic reconnect is not enabled on the client";
  return null;
}

/**
 * Install the back-off on one client instance. Never throws. Returns
 * { installed, reason, noteOpen(), uninstall(), last() }.
 */
export function installReconnectBackoff(ws, { log = null, warn = null, now = Date.now, random = Math.random, cfg = WS_BACKOFF } = {}) {
  const inert = (reason) => ({ installed: false, reason, noteOpen() {}, uninstall() {}, last: () => null });
  let problem = null;
  try { problem = detectReconnectClient(ws); } catch (err) { problem = `feature detection failed: ${err?.message || err}`; }
  if (problem) {
    try { warn?.(`WebSocket reconnect back-off not installed (${problem}); the client keeps its fixed ${WS_TODAY_RECONNECT_INTERVAL_MS} ms retry`); } catch { /* logging only */ }
    return inert(problem);
  }
  const original = ws.reconnect_interval;
  let lastLogAt = 0;
  const backoff = createReconnectBackoff({
    now, random, cfg,
    onSchedule: (info) => {
      // The first scheduling after an established connection is reported by the 'close' line.
      if (info.after_open) return;
      const t = now();
      if (info.attempt > cfg.logAllUpTo && t - lastLogAt < cfg.logEveryMs) return;
      lastLogAt = t;
      try { log?.(`[WS_HEALTH] state=reconnecting attempt=${info.attempt} next_in_ms=${info.delay_ms}`); } catch { /* logging only */ }
    },
  });
  try {
    Object.defineProperty(ws, "reconnect_interval", {
      configurable: true,
      enumerable: true,
      get() {
        try { return backoff.delayFor(ws.current_reconnects); } catch { return original; }
      },
      // setReconnectInterval() is not used by web3.js; a later value is ignored on purpose.
      set() {},
    });
  } catch (err) {
    try { warn?.(`WebSocket reconnect back-off not installed (${err?.message || err}); the client keeps its fixed ${WS_TODAY_RECONNECT_INTERVAL_MS} ms retry`); } catch { /* logging only */ }
    return inert(String(err?.message || err));
  }
  return {
    installed: true,
    reason: null,
    noteOpen() { try { backoff.noteOpen(ws.current_reconnects); } catch { /* never into the library */ } },
    uninstall() {
      try { Object.defineProperty(ws, "reconnect_interval", { value: original, writable: true, configurable: true, enumerable: true }); } catch { /* best effort */ }
    },
    last: () => backoff.last(),
  };
}
