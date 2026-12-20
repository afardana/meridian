// Rate limit for the socket monitor's [WS_HEALTH] lines (tools/socket-monitor.js). Leaf module:
// no imports. 2026-12-01 follow-up.
//
// A window opens at the first line and lasts `windowMs`; the first `max` lines in it are logged, the
// rest are counted. Two gaps of the first version are closed:
//   - a line that follows ≥ `quietMs` with no line at all (logged or counted) is ALWAYS logged, so a
//     new problem later in a used-up window still shows its first line;
//   - the "N suppressed" summary is emitted when the window ends, by a timer that is armed only
//     while something is counted (unref'd: it never keeps the process alive), not only when a later
//     line happens to arrive — a burst followed by silence still shows its count. stop() clears the
//     timer and emits a pending summary at once.
// Every path is inside try/catch: the limiter never throws into a socket handler.
//
// Worst case per window: `max` lines + one line per `quietMs` of quiet + 1 summary. A socket that
// flaps every second never leaves `quietMs` of quiet, so with max 20 / 10 min it logs 20 + 1 lines
// per window, back to back: 126 lines per hour. Hard bound for any pattern: a window starts only
// after the previous one ended, so ≤ 7 windows touch one hour (140 in-budget lines + 7 summaries)
// and quiet passes are ≤ 1 per `quietMs` (60 per hour): ≤ 207 lines per hour.

export function createLineLimiter({
  windowMs = 10 * 60_000,
  max = 20,
  quietMs = 60_000,
  now = () => Date.now(),
  emit,
  summary = (n, spanMs) => `${n} more line(s) suppressed in the last ${Math.max(1, Math.ceil(spanMs / 60_000))} min`,
  onSuppressed = null,
} = {}) {
  const baseWindowMs = windowMs;
  let limit = max;
  let windowStart = -Infinity;
  let count = 0;
  let suppressed = 0;
  let lastEventAt = -Infinity;
  let timer = null;
  const stats = { logged: 0, suppressed: 0, quietPasses: 0, summaries: 0 };

  const clearTimer = () => { if (timer) { clearTimeout(timer); timer = null; } };

  /** Emit the summary of what was counted in this window (if anything) and close the window. */
  function closeWindow(t) {
    if (suppressed > 0) {
      const n = suppressed;
      const span = Number.isFinite(windowStart) ? Math.max(0, t - windowStart) : windowMs;
      suppressed = 0;
      stats.summaries++;
      try { emit(summary(n, Math.min(span, windowMs))); } catch { /* logging only */ }
    }
    windowStart = -Infinity;
    count = 0;
  }

  function armSummary(t) {
    if (timer) return;
    // Real-time delay to the window's end on the injected clock; bounded to [0, windowMs].
    const delay = Math.max(0, Math.min(windowMs, windowStart + windowMs - t));
    timer = setTimeout(() => {
      timer = null;
      try { closeWindow(now()); } catch { /* never throws from a timer */ }
    }, delay);
    timer.unref?.();
  }

  return {
    /** Log `msg` through `emit` or count it. Returns true when it was logged. Never throws. */
    log(msg) {
      try {
        const t = now();
        const quiet = t - lastEventAt >= quietMs;
        lastEventAt = t;
        if (t - windowStart >= windowMs) { clearTimer(); closeWindow(t); windowStart = t; }
        if (count < limit || quiet) {
          if (count >= limit) stats.quietPasses++;
          count++;
          stats.logged++;
          try { emit(msg); } catch { /* logging only */ }
          return true;
        }
        suppressed++;
        stats.suppressed++;
        try { onSuppressed?.(); } catch { /* counter only */ }
        armSummary(t);
        return false;
      } catch { return false; }
    },
    /** Clear the timer; a pending summary is emitted now. */
    stop() { try { clearTimer(); closeWindow(now()); } catch { /* never throws */ } },
    /** Forget everything (tests); optionally a new per-window maximum and window length. */
    reset({ max: m = max, windowMs: w = baseWindowMs } = {}) {
      clearTimer();
      limit = m;
      windowMs = w;
      windowStart = -Infinity; count = 0; suppressed = 0; lastEventAt = -Infinity;
    },
    /** Counters and whether a summary timer is pending (and whether it holds the process). */
    state() { return { ...stats, pending: suppressed, timerPending: !!timer, timerHasRef: timer ? timer.hasRef() : null }; },
  };
}
