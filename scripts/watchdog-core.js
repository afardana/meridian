// Decision logic of the PM2 watchdog (scripts/watchdog.js), kept apart so it can be tested.
// Standalone like the watchdog itself — Node.js built-ins only, no imports from the bot.
//
// 2026-11-30: the bot rewrote .heartbeat with a plain writeFileSync (truncate, then write), so a
// read between the two saw an empty or partial file; the watchdog treated that one parse error as
// a stale heartbeat and restarted a healthy bot (2026-08-27, 10-20, 11-22, 11-30). The bot now
// writes atomically (temp file + rename); here an unreadable heartbeat is re-read once and only
// restarts the bot when it stays unreadable for as many checks as the stale threshold spans.

import fs from "fs";
import net from "net";

/** Pause before the single re-read of an unreadable heartbeat. */
export const UNREADABLE_RETRY_DELAY_MS = 300;

/** How many consecutive unreadable checks equal the stale threshold (5 at 300 s / 60 s). */
export function unreadableChecksLimit(staleMs, intervalMs) {
  const n = Math.ceil(Number(staleMs) / Number(intervalMs));
  return Number.isFinite(n) && n >= 1 ? n : 1;
}

/** Parse the heartbeat text → { ok: true, hb } or { ok: false, reason }. */
export function parseHeartbeat(raw) {
  if (typeof raw !== "string" || raw.trim() === "") return { ok: false, reason: "empty file" };
  let hb;
  try {
    hb = JSON.parse(raw);
  } catch {
    return { ok: false, reason: "invalid JSON" };
  }
  if (!hb || typeof hb !== "object" || typeof hb.timestamp !== "number" || !Number.isFinite(hb.timestamp)) {
    return { ok: false, reason: "no numeric timestamp" };
  }
  return { ok: true, hb };
}

function readOnce(file, readFile) {
  let raw;
  try {
    raw = readFile(file, "utf8");
  } catch (e) {
    return { status: "missing", code: e?.code || null };
  }
  const parsed = parseHeartbeat(raw);
  return parsed.ok ? { status: "ok", hb: parsed.hb } : { status: "unreadable", reason: parsed.reason };
}

/**
 * Read the heartbeat file. A file that exists but cannot be used is re-read once after
 * `retryDelayMs`. Returns { status: "ok", hb, retried } | { status: "missing", code }
 * | { status: "unreadable", reason, retried: true }.
 */
export async function readHeartbeat(file, {
  readFile = fs.readFileSync,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  retryDelayMs = UNREADABLE_RETRY_DELAY_MS,
} = {}) {
  const first = readOnce(file, readFile);
  if (first.status !== "unreadable") return { ...first, retried: false };
  await sleep(retryDelayMs);
  const second = readOnce(file, readFile);
  if (second.status === "ok") return { ...second, retried: true };
  const reason = second.status === "missing" ? `${first.reason}, then missing on re-read` : second.reason;
  return { status: "unreadable", reason, retried: true };
}

/**
 * Turns each check's reading into a decision. Counters only; restarting is the caller's job.
 *   missing      → { action: "missing", count, warn }   (warn after 10+, counter then reset — as before)
 *   unreadable   → { action: "unreadable", count, limit, reason } while count < limit,
 *                  then { action: "stale", unreadable: true, count, limit, reason } on every further one
 *   ok, old      → { action: "stale", ageMs }
 *   ok, fresh    → { action: "fresh", ageMs, hb }
 * A readable heartbeat (fresh or old) resets the unreadable counter; so does a missing file.
 */
export function createHeartbeatMonitor({ staleMs, intervalMs, now = Date.now }) {
  const limit = unreadableChecksLimit(staleMs, intervalMs);
  let consecutiveMissing = 0;
  let consecutiveUnreadable = 0;
  return {
    limit,
    get consecutiveUnreadable() { return consecutiveUnreadable; },
    get consecutiveMissing() { return consecutiveMissing; },
    observe(reading) {
      if (reading.status === "missing") {
        consecutiveUnreadable = 0;
        consecutiveMissing++;
        const count = consecutiveMissing;
        const warn = count > 10;
        if (warn) consecutiveMissing = 0; // reset so we don't spam
        return { action: "missing", count, warn };
      }
      consecutiveMissing = 0; // the file was there
      if (reading.status === "unreadable") {
        consecutiveUnreadable++;
        const count = consecutiveUnreadable;
        if (count >= limit) return { action: "stale", unreadable: true, count, limit, reason: reading.reason };
        return { action: "unreadable", count, limit, reason: reading.reason };
      }
      consecutiveUnreadable = 0;
      const ageMs = now() - reading.hb.timestamp;
      if (ageMs > staleMs) return { action: "stale", ageMs };
      return { action: "fresh", ageMs, hb: reading.hb };
    },
  };
}

/**
 * The restart gate and restart, moved unchanged from watchdog.js handleStale(): post-restart
 * grace (a restarted bot gets staleMs to write its first heartbeat), 3 restarts in dedupMs →
 * lock out, lock expires after lockoutMs. `runRestart()` runs `pm2 restart meridian` (throws
 * like execSync). `what` describes the cause for the log and the alert, e.g. "stale (312s)".
 * Returns "grace" | "locked" | "lock_now" | "restarted" | "timeout" | "failed".
 */
export function createRestarter({ staleMs, dedupMs, lockoutMs, runRestart, notify, log, now = Date.now }) {
  const restartTimestamps = [];
  let lastRestartAt = 0;
  let restartLoopLocked = false;
  let restartLoopLockedAt = 0;

  function restart(what) {
    const t = now();

    if (lastRestartAt && t - lastRestartAt < staleMs) return "grace";

    while (restartTimestamps.length && t - restartTimestamps[0] > dedupMs) restartTimestamps.shift();

    if (restartLoopLocked && t - restartLoopLockedAt > lockoutMs) {
      restartLoopLocked = false;
      restartLoopLockedAt = 0;
      restartTimestamps.length = 0;
      log(`Restart-loop lock expired after ${Math.round(lockoutMs / 60000)}min — auto-restart re-armed.`);
    }

    if (restartTimestamps.length >= 3 || restartLoopLocked) {
      if (!restartLoopLocked) {
        restartLoopLocked = true;
        restartLoopLockedAt = t;
        const msg = '🚨 <b>Watchdog CRITICAL</b>\nMeridian restarted 3+ times in 30 min. Stopping auto-restart. Manual intervention required.';
        log(msg.replace(/<[^>]+>/g, ''));
        notify(msg);
        return "lock_now";
      }
      return "locked";
    }

    log(`Heartbeat ${what}. Restarting meridian...`);
    try {
      runRestart();
      restartTimestamps.push(t);
      lastRestartAt = now();
      notify(`🐕 <b>Watchdog Alert</b>\nMeridian heartbeat ${what}. Restarted PM2 process successfully.`);
      return "restarted";
    } catch (e) {
      if (e.code === 'ETIMEDOUT' || e.signal === 'SIGTERM') {
        // pm2 did not answer in time; PM2 itself most likely still completes the restart. Count it,
        // so the 3-in-30-min lock is not undercounted, and say what is known.
        restartTimestamps.push(t);
        lastRestartAt = now();
        log('pm2 restart did not answer within 120 s (restart requested)');
        notify(`🐕 <b>Watchdog Alert</b>\nMeridian heartbeat ${what}. Restart requested; pm2 did not answer within 120 s — check <code>pm2 list</code>.`);
        return "timeout";
      }
      const stderr = e.stderr ? e.stderr.toString().trim() : '';
      const errorDetail = stderr || e.message;
      log(`pm2 restart failed: ${errorDetail}`);
      notify(`❌ <b>Watchdog Error</b>\nFailed to restart Meridian:\n<code>${errorDetail}</code>`);
      return "failed";
    }
  }

  return {
    restart,
    get restartCount() { return restartTimestamps.length; },
    get locked() { return restartLoopLocked; },
  };
}

// --- Telegram connect tuning (mirrors the bot's telegram-net.js, without importing it) ---
// Node's dual-stack connect gives each address 250 ms by default; the VM has no IPv6 route, so a
// TCP handshake to api.telegram.org slower than that fails as an AggregateError with an EMPTY
// message. Only ever raises the process-wide limit.
export const TELEGRAM_CONNECT_ATTEMPT_TIMEOUT_MS = 3000;

export function tuneConnectAttemptTimeout({
  timeoutMs = TELEGRAM_CONNECT_ATTEMPT_TIMEOUT_MS,
  setter = net.setDefaultAutoSelectFamilyAttemptTimeout,
  getter = net.getDefaultAutoSelectFamilyAttemptTimeout,
} = {}) {
  if (typeof setter !== "function") return null; // older Node: nothing to tune
  const current = typeof getter === "function" ? getter() : null;
  if (Number.isFinite(current) && current >= timeoutMs) return current;
  setter(timeoutMs);
  return timeoutMs;
}

/**
 * A request error for the log: message (or the error's name when the message is empty) plus the
 * error codes, e.g. "AggregateError [ETIMEDOUT|ENETUNREACH]". Never a URL or path; any string in
 * `redact` (the bot token) is replaced as a second guard.
 */
export function describeRequestError(e, { redact = [] } = {}) {
  const message = (e && typeof e.message === "string" && e.message.trim()) || e?.name || String(e);
  const codes = [];
  if (e?.code) codes.push(String(e.code));
  if (Array.isArray(e?.errors)) {
    for (const x of e.errors) {
      const c = x?.code || x?.message;
      if (c) codes.push(String(c));
    }
  }
  const unique = [...new Set(codes)];
  let out = unique.length ? `${message} [${unique.join("|")}]` : message;
  for (const s of redact) {
    if (typeof s === "string" && s.length >= 6) out = out.split(s).join("<redacted>");
  }
  return out;
}
