/**
 * Telegram queue drain (2026-12-01). Leaf module: no imports.
 *
 * A text message that arrives while the bot is busy (`busy`, `_managementBusy` or `_screeningBusy`)
 * is queued by index.js. It used to be drained from exactly one place — the end of a Telegram agent
 * turn — so a message queued behind a dashboard close, an agy command or a management / screening
 * cycle waited until some LATER message's agent turn ended (indefinitely when the operator sent
 * nothing else), and one queued during an agent turn that ended while a dashboard close still held
 * `busy` was never drained.
 *
 * The drainer is asked (`request()`) whenever one of the three flags becomes free, whoever held it:
 *   - never synchronous: the loop starts on a later macrotask (`schedule`), so the releasing code
 *     path (a `finally`) completes and the flag state is settled first;
 *   - single-flight: at most one loop at a time; a request while one is scheduled or running is
 *     coalesced (the running loop re-checks `canDrain()` before every message anyway);
 *   - the loop only processes while `canDrain()` holds, so a spurious request is harmless;
 *   - a handler that throws does not stop later messages and cannot leave the guard stuck;
 *   - nothing is processed while `isShuttingDown()`;
 *   - a message queued >= QUEUED_MESSAGE_MAX_AGE_MS ago is dropped with a notice, not handled;
 *   - `request()` never throws (it is called from release paths).
 */
export function createQueueDrainer({ canDrain, takeNext, handle, schedule = (fn) => { const t = setTimeout(fn, 0); t.unref?.(); }, isShuttingDown = () => false, onError = () => {}, beforeHandle = null, onExpired = null, maxAgeMs = null, now = Date.now } = {}) {
  if (typeof canDrain !== "function" || typeof takeNext !== "function" || typeof handle !== "function") {
    throw new TypeError("createQueueDrainer: canDrain, takeNext and handle are required");
  }
  let scheduled = false;
  let running = false;

  const safe = (fn, fallback) => { try { return fn(); } catch (e) { try { onError(e); } catch { /* never throws */ } return fallback; } };

  async function loop() {
    if (running) return;
    running = true;
    try {
      while (!safe(isShuttingDown, true) && safe(canDrain, false)) {
        const item = safe(takeNext, undefined);
        if (item === undefined) break;
        // Judged at the moment it would be handled: an old message is dropped, never run (items carry `queuedAt`).
        if (maxAgeMs != null) {
          const age = safe(now, 0) - item.queuedAt;
          if (age >= maxAgeMs) {
            if (onExpired) { try { onExpired(item, age); } catch (e) { try { onError(e); } catch { /* the notice never blocks the drain */ } } }
            continue;
          }
        }
        if (beforeHandle) { try { beforeHandle(item); } catch (e) { try { onError(e); } catch { /* the notice never blocks the message */ } } }
        try { await handle(item); } catch (e) { try { onError(e); } catch { /* a failed message must not stop the next */ } }
      }
    } finally {
      running = false;
    }
  }

  /** Ask for a drain attempt on a later macrotask. Coalesced; never throws. */
  function request() {
    try {
      if (scheduled || safe(isShuttingDown, true)) return false;
      scheduled = true;
      try {
        schedule(() => { scheduled = false; loop().catch(() => {}); });
      } catch (e) {
        scheduled = false;
        try { onError(e); } catch { /* ignore */ }
        return false;
      }
      return true;
    } catch {
      scheduled = false;
      return false;
    }
  }

  return { request, running: () => running, scheduled: () => scheduled };
}

/** A queued message older than this is not run by itself (the operator may have typed it for a state that no longer holds). */
export const QUEUED_MESSAGE_MAX_AGE_MS = 10 * 60_000;

/** Age for the "queued … ago" notice: seconds under a minute, else whole minutes. */
export function formatQueueAge(ms) {
  const s = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m`;
}

/** The one line sent before a queued message is handed to the handler. `sanitize` = skimSafeLogText in index.js. */
export function queuedRunNoticeText({ text, queuedAt, now = Date.now(), sanitize = (t) => t }) {
  return `▶️ Running queued message (queued ${formatQueueAge(now - queuedAt)} ago): "${String(sanitize(text)).slice(0, 60)}"`;
}

/** The one line sent instead of running an expired queued message. */
export function queuedExpiredNoticeText({ text, queuedAt, now = Date.now(), sanitize = (t) => t }) {
  return `⏸ Not run: queued ${formatQueueAge(now - queuedAt)} ago while the bot was busy — send it again if you still want it: "${String(sanitize(text)).slice(0, 60)}"`;
}
