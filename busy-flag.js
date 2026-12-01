/**
 * Ownership-safe busy flags (2026-12-01). Leaf module: no imports.
 *
 * index.js keeps module-level booleans (`_managementBusy`, `busy`) that make the bot's activities
 * exclude one another. They used to be set and cleared by plain assignment, so a holder that
 * finished cleared the flag even while another holder that had taken it was still running:
 *   - the PnL poller's own close (`_managementBusy = true … finally false`) cleared the flag of a
 *     management cycle that had started during the tick;
 *   - the dashboard close (`busy = true … finally false`) cleared `busy` under a running Telegram
 *     agent / REPL command.
 *
 * Here each take() hands back its own release function (a token); the flag is busy while at least
 * one token is outstanding. Restoring the previous value instead would be wrong when holders end
 * out of order: A takes (prev false), B takes (prev true), A ends and restores false while B runs.
 *
 * The boolean the readers see is kept by `onChange(isBusy)` after every take and release, so the
 * readers in index.js are unchanged. A release is idempotent (a second call does nothing), so a
 * `finally` after an explicit release can never release someone else's hold.
 *
 * checkLongHolds() is diagnostics only: one log line per hold that has lasted longer than
 * `longHoldMs`. It never releases anything.
 */

/** A hold longer than this is reported once (diagnostics only). */
export const BUSY_FLAG_LONG_HOLD_MS = 30 * 60_000;

export function createBusyFlag(name, { onChange = () => {}, now = Date.now, log = () => {}, longHoldMs = BUSY_FLAG_LONG_HOLD_MS } = {}) {
  const flagName = String(name || "flag");
  const holds = new Map(); // token → { holder, since, reported }
  let nextToken = 0;

  const isBusy = () => holds.size > 0;
  const publish = () => { onChange(isBusy()); };

  /** Take the flag for `holder`; returns the idempotent release for THIS hold only. */
  function take(holder) {
    const token = ++nextToken;
    holds.set(token, { holder: String(holder || "unnamed"), since: now(), reported: false });
    publish();
    let released = false;
    return function release() {
      if (released) return false;
      released = true;
      holds.delete(token);
      publish();
      return true;
    };
  }

  /** Current holders, oldest first: [{ holder, since, held_ms }]. */
  function holders() {
    const t = now();
    return [...holds.values()].map((h) => ({ holder: h.holder, since: h.since, held_ms: Math.max(0, t - h.since) }));
  }

  /** Log ONE line per hold older than longHoldMs (never releases). Returns the lines logged. */
  function checkLongHolds() {
    const t = now();
    const lines = [];
    for (const h of holds.values()) {
      if (h.reported || t - h.since < longHoldMs) continue;
      h.reported = true;
      const line = `[BUSY_FLAG] ${flagName} held for ${Math.round((t - h.since) / 60_000)} min by ${h.holder}`;
      lines.push(line);
      try { log(line); } catch { /* diagnostics only */ }
    }
    return lines;
  }

  return { take, isBusy, holders, checkLongHolds, name: flagName };
}

/**
 * Ties a hold to a child process with a time bound. `release` (idempotent) runs on the child's
 * 'exit', 'error' or 'close' — whichever comes first; 'close' alone is not enough because it waits
 * for every stdio pipe, which a process the child started can keep open — and at the latest when
 * `timeoutMs` passes: then `onTimeout()` runs (e.g. SIGKILL) and the hold is released even if it
 * threw. `cancelTimeout()` stops the timer (the caller's 'error' / 'close' handlers, as before).
 * The listeners are attached at the call, so they run before listeners the caller adds later.
 */
export function bindChildHold(child, release, { timeoutMs, onTimeout = () => {}, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  if (typeof release !== "function") throw new TypeError("bindChildHold: release must be a function");
  if (!(Number.isFinite(timeoutMs) && timeoutMs > 0)) throw new TypeError("bindChildHold: timeoutMs must be a positive number");
  const timer = setTimer(() => {
    try { onTimeout(); } finally { release(); }
  }, timeoutMs);
  for (const ev of ["exit", "error", "close"]) child.on(ev, () => { release(); });
  return { cancelTimeout: () => clearTimer(timer) };
}
