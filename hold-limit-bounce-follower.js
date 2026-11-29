/**
 * Hold-limit bounce shadow — the pool follower after a LIVE close at the fire (2026-11-29, LOG
 * ONLY; docs/experiments/hold-limit-bounce-exit.md). When the thin-pool hold limit closed the
 * position on its proof, the simulation (hold-limit-bounce-shadow.js) continues on the pool's
 * active bin read from chain about every 10 s for at most 31 min from the follower's own start
 * (none in its first 60 s — our own exit swap sells into the same pool then; the low starts from
 * the first reading after that; a start more than 3 min after the fire, or a fire inside the
 * closed range, ends `unresolved` at once), then amends the perf record
 * that the close already wrote (write-once) and logs one line.
 *
 * Hygiene: started by the close path AFTER the close completed (tools/dlmm.js, after the perf
 * record was written) with a synchronous call that only schedules a timer — nothing is awaited by
 * the close; at most 3 followers at once (a 4th is recorded `unresolved: follower limit`); every
 * read is bounded (5 s); a throwing / slow / unreadable read is retried and, with no reading for
 * 3 min, ends the simulation `unresolved`; no step throws; timers are unref'd; a shutdown stops
 * every follower (recorded `unresolved: shutdown`). A restart loses a running follower: its record
 * keeps `ended_by: null` with `live_closed: true` (the grader counts it as unresolved, Δ 0).
 *
 * Dependencies are injected (readBin, amend, log, clock, timers) so the module has no I/O import.
 */
import {
  advanceBounceShadow, expireBounceShadow, endBounceShadow, isBounceShadowOpen, isBounceShadowFinished,
  bounceShadowRecord, bounceShadowEndLine,
  BOUNCE_FOLLOWER_INTERVAL_MS, BOUNCE_FOLLOWER_FIRST_DELAY_MS, BOUNCE_FOLLOWER_MAX_MS,
  BOUNCE_FOLLOWER_MAX_CONCURRENT, BOUNCE_FOLLOWER_READ_TIMEOUT_MS, BOUNCE_FOLLOWER_SETTLE_MS, BOUNCE_FOLLOWER_LATE_START_MS,
} from "./hold-limit-bounce-shadow.js";

const _followers = new Map(); // position address → follower

export function activeBounceFollowers() { return _followers.size; }
export function _bounceFollowerOf(position) { return _followers.get(position) ?? null; }

function safeLog(log, tag, line) { try { log?.(tag, line); } catch { /* log only */ } }

function finish(f) {
  if (f.done) return;
  f.done = true;
  if (f.timer) { try { f.clearTimer(f.timer); } catch { /* ignore */ } f.timer = null; }
  _followers.delete(f.position);
  let amended = false;
  try { amended = f.amend(f.position, bounceShadowRecord(f.state)) === true; } catch (e) { safeLog(f.log, "hold_limit_bounce_warn", `[HOLD_LIMIT_BOUNCE_SHADOW] ${f.pair}: record amend failed (${e.message})`); }
  safeLog(f.log, "hold_limit_bounce", bounceShadowEndLine(f.pair, f.state) + (amended ? "" : " (perf record not amended)"));
}

function schedule(f, ms) {
  if (f.done || f.stopped) return;
  try {
    f.timer = f.setTimer(() => { f.timer = null; tick(f).catch(() => { /* tick never rejects */ }); }, ms);
    f.timer?.unref?.();
  } catch (e) {
    f.state = endBounceShadow(f.state, "unresolved", `follower timer failed: ${e.message}`, f.now());
    finish(f);
  }
}

function boundedRead(f) {
  let t = null;
  return Promise.race([
    Promise.resolve().then(() => f.readBin(f.pool)).catch((e) => ({ ok: false, reason: `read failed: ${e?.message ?? e}` })),
    new Promise((resolve) => { t = f.setTimer(() => resolve({ ok: false, reason: `read over ${Math.round(f.readTimeoutMs / 1000)} s` }), f.readTimeoutMs); t?.unref?.(); }),
  ]).finally(() => { try { if (t) f.clearTimer(t); } catch { /* ignore */ } });
}

async function tick(f) {
  if (f.done || f.stopped) return;
  try {
    if (!f.checkedStart) {
      f.checkedStart = true;
      const firedMs = Date.parse(f.state.fired_at);
      if (!Number.isFinite(firedMs) || f.startedAt - firedMs > f.lateStartMs) {
        f.state = endBounceShadow(f.state, "unresolved", Number.isFinite(firedMs) ? `late start (${Math.round((f.startedAt - firedMs) / 1000)} s after the fire)` : "late start (fire time unreadable)", f.now());
        return finish(f);
      }
    }
    if (f.now() - f.startedAt >= f.maxMs) {
      const ex = expireBounceShadow(f.state, f.now());
      f.state = ex.finished ? ex.state : endBounceShadow(f.state, "unresolved", `follower stopped after ${Math.round(f.maxMs / 60_000)} min without an end`, f.now());
      return finish(f);
    }
    if (f.now() - f.startedAt < f.settleMs) return schedule(f, f.settleMs - (f.now() - f.startedAt)); // no reading yet
    const r = await boundedRead(f);
    if (f.done || f.stopped) return;
    const bin = r && r.ok === true ? Number(r.active_bin) : NaN;
    if (Number.isFinite(bin)) {
      const a = advanceBounceShadow(f.state, { bin, at: f.now(), source: "pool" }, {}, f.now());
      f.state = a.state;
      f.lastError = null;
    } else {
      f.lastError = r?.reason || "active bin unreadable";
    }
    if (!isBounceShadowFinished(f.state)) f.state = expireBounceShadow(f.state, f.now(), f.lastError).state;
    if (isBounceShadowFinished(f.state)) return finish(f);
    schedule(f, f.intervalMs);
  } catch (e) {
    f.state = endBounceShadow(f.state, "unresolved", `follower error: ${e?.message ?? e}`, f.now());
    finish(f);
  }
}

/**
 * Start following one closed position. Synchronous; never throws. `state` = the position's open
 * simulation at the close. Returns { started, reason }.
 */
export function startBounceFollower({
  position, pool, pair = null, state, readBin, amend, log,
  now = () => Date.now(), setTimer = setTimeout, clearTimer = clearTimeout,
  intervalMs = BOUNCE_FOLLOWER_INTERVAL_MS, firstDelayMs = BOUNCE_FOLLOWER_FIRST_DELAY_MS,
  maxMs = BOUNCE_FOLLOWER_MAX_MS, maxConcurrent = BOUNCE_FOLLOWER_MAX_CONCURRENT, readTimeoutMs = BOUNCE_FOLLOWER_READ_TIMEOUT_MS,
  settleMs = BOUNCE_FOLLOWER_SETTLE_MS, lateStartMs = BOUNCE_FOLLOWER_LATE_START_MS,
} = {}) {
  try {
    if (!position || !isBounceShadowOpen(state)) return { started: false, reason: "no open simulation" };
    if (_followers.has(position)) return { started: false, reason: "already followed" };
    const startedAt = now();
    const waiting = state.trigger_at != null && state.pnl_fill == null;
    const f = {
      position, pool, pair: pair || String(position).slice(0, 8),
      // The low starts afresh from the first pool reading after the settle window (unless a
      // trigger is already waiting for its fill); "no reading for 3 min" counts from this start.
      state: { ...state, live_closed: true, source: "pool", ...(waiting ? {} : { low_bin: null }), sim_last_at: Math.max(Number(state.sim_last_at) || 0, startedAt) },
      readBin, amend: typeof amend === "function" ? amend : () => false, log, now, setTimer, clearTimer,
      intervalMs, maxMs, readTimeoutMs, settleMs, lateStartMs, startedAt, checkedStart: false,
      timer: null, done: false, stopped: false, lastError: null,
    };
    if (!pool || typeof readBin !== "function") {
      f.state = endBounceShadow(f.state, "unresolved", "pool or bin reader unknown", now());
      finish(f);
      return { started: false, reason: "no pool" };
    }
    if (f.state.lower_bin == null || !Number.isFinite(Number(f.state.lower_bin))) {
      f.state = endBounceShadow(f.state, "unresolved", "lower range bin unknown — pool readings cannot be valued", now());
      finish(f);
      return { started: false, reason: "no lower bin" };
    }
    if (!(Number(f.state.bin_f) < Number(f.state.lower_bin))) {
      f.state = endBounceShadow(f.state, "unresolved", "in range at the fire", now());
      finish(f);
      return { started: false, reason: "in range at the fire" };
    }
    if (_followers.size >= maxConcurrent) {
      f.state = endBounceShadow(f.state, "unresolved", `follower limit (${maxConcurrent} at once)`, now());
      finish(f);
      return { started: false, reason: "follower limit" };
    }
    _followers.set(position, f);
    schedule(f, firstDelayMs);
    return { started: true, reason: null };
  } catch (e) {
    safeLog(log, "hold_limit_bounce_warn", `[HOLD_LIMIT_BOUNCE_SHADOW] ${pair || position}: follower not started (${e.message})`);
    return { started: false, reason: e.message };
  }
}

/** Stop every follower (shutdown): each ends `unresolved` with the reason and amends its record. */
export function stopAllBounceFollowers(reason = "shutdown") {
  for (const f of [..._followers.values()]) {
    try {
      f.stopped = true;
      f.state = endBounceShadow(f.state, "unresolved", reason, f.now());
      finish(f);
    } catch { /* never throws */ }
  }
}
