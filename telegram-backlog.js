// telegram-backlog.js — do not act on Telegram input from before this process started
// (2026-12-21). Leaf module: the rules are pure; the one file it touches is read / written
// through an injected fs.
//
// What was wrong. Polling starts at offset 0 with no date check, so Telegram delivers every
// update it still holds: messages sent while the bot was down, and the update that was being
// handled when the previous process stopped (Telegram confirms an update only when a LATER
// getUpdates call is made — a `/restart`, `/update` or `/closeall` that ends the process is
// never confirmed and comes back at the next start).
//
// Rules, applied only in the BACKLOG PHASE — from the start of polling until the first
// getUpdates call that returns nothing. In that phase getUpdates is called with timeout=0 (a
// short poll: it answers at once with what Telegram already holds, so everything it returns
// was sent before or during the start); afterwards polling is the unchanged 30 s long poll and
// none of these rules apply.
//   1. A text message whose Telegram `date` is more than 30 s before the process start is not
//      handled.
//   2. HIGH-WATER MARK: every update whose update_id is at or below the last id this bot started
//      handling (written to .telegram-inflight.json before each handler runs) is not handled
//      again, whatever its date — the one that was in flight when the previous process stopped
//      (a fast restart puts a `/restart` inside the 30 s of rule 1) and every earlier one of the
//      same unconfirmed batch, which already ran ([`/close 2`, `/restart`]: re-running the
//      `/close 2` after the list changed would close another position). The mark counts only
//      while it is at most 24 h old (INFLIGHT_MARK_MAX_AGE_MS): Telegram may restart its update
//      ids after about a week without updates, and an old mark must not swallow new ones.
//   3. A callback query (button tap) has no date of its own (its `message.date` is the menu's),
//      so EVERY callback query delivered in the backlog phase is dropped and answered with
//      "Bot restarted — reopen the menu". A tap made in the second or two between the process
//      start and the end of the phase is dropped too.
//   4. Every other text message of the phase (sent within 30 s of the start, or after it) is
//      handled as usual.
// All their update ids are acknowledged (the offset advances). One summary message follows.
// The phase also ends after BACKLOG_MAX_BATCHES non-empty answers (a flood cannot keep the bot in it).

import fs from "fs";

export const PRE_START_GRACE_MS = 30_000;
/** How long the high-water mark of handled updates is trusted (Telegram can restart its ids after ~a week idle). */
export const INFLIGHT_MARK_MAX_AGE_MS = 24 * 3600_000;
export const BACKLOG_MAX_BATCHES = 20;
export const STALE_CALLBACK_ANSWER = "Bot restarted — reopen the menu";

const finiteNum = (v) => (v != null && v !== "" && Number.isFinite(Number(v)) ? Number(v) : null);

/**
 * What to do with one update delivered in the backlog phase. Pure.
 * → { action: "handle" | "ignore" | "drop_callback" | "skip", reason?, text?, dateMs? }
 *   handle         a text message from within the grace (or without a usable date)
 *   ignore         reason "old" (rule 1), "in_flight" (rule 2: the marked update itself) or
 *                  "handled_before" (rule 2: an earlier update of the same unconfirmed batch)
 *   drop_callback  rule 3
 *   skip           not a text message and not a usable callback (as the steady state skips it)
 */
export function classifyBacklogUpdate(update, {
  startMs, graceMs = PRE_START_GRACE_MS, inflightUpdateId = null,
  // when the mark was written (ms) and the clock: a mark older than markMaxAgeMs is not used.
  // `inflightAt` undefined = a caller that passes only the id (the mark counts).
  inflightAt = undefined, nowMs = Date.now(), markMaxAgeMs = INFLIGHT_MARK_MAX_AGE_MS,
} = {}) {
  const cb = update?.callback_query;
  if (cb?.data && cb?.message) return { action: "drop_callback", callbackId: cb.id ?? null };
  const msg = update?.message;
  if (!msg?.text) return { action: "skip" };
  const dateSec = finiteNum(msg.date);
  const dateMs = dateSec != null && dateSec > 0 ? dateSec * 1000 : null;
  const base = { text: String(msg.text), dateMs };
  // Rule 1 first (an old message is reported as old, whatever the mark says), then the mark.
  const start = finiteNum(startMs);
  if (dateMs != null && start != null && dateMs < start - Math.max(0, Number(graceMs) || 0)) return { action: "ignore", reason: "old", ...base };
  const mark = finiteNum(inflightUpdateId);
  const id = finiteNum(update.update_id);
  if (mark != null && id != null && id <= mark && inflightMarkFresh(inflightAt, nowMs, markMaxAgeMs)) {
    return { action: "ignore", reason: id === mark ? "in_flight" : "handled_before", ...base };
  }
  return { action: "handle", ...base };
}

/** Is the high-water mark recent enough to be used? `at` undefined → yes (id-only callers); unreadable → no. */
export function inflightMarkFresh(at, nowMs = Date.now(), maxAgeMs = INFLIGHT_MARK_MAX_AGE_MS) {
  if (at === undefined) return true;
  const t = finiteNum(at);
  const now = finiteNum(nowMs);
  if (t == null || now == null) return false;
  return now - t <= maxAgeMs && t - now <= 5 * 60_000; // not older than the bound, not from the future
}

/** Collects what the phase ignored, for the one summary. */
export function createBacklogTally() {
  const t = { old: [], inFlight: [], callbacks: 0, batches: 0 };
  return {
    note(verdict) {
      if (verdict?.action === "drop_callback") t.callbacks++;
      else if (verdict?.action === "ignore" && (verdict.reason === "in_flight" || verdict.reason === "handled_before")) t.inFlight.push({ text: verdict.text, dateMs: verdict.dateMs });
      else if (verdict?.action === "ignore") t.old.push({ text: verdict.text, dateMs: verdict.dateMs });
    },
    batch() { t.batches++; return t.batches; },
    get: () => t,
    empty: () => t.old.length === 0 && t.inFlight.length === 0 && t.callbacks === 0,
  };
}

/** "45s", "12m", "3h 5m", "2d 4h". */
export function formatBacklogAge(ms) {
  const s = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d}d ${h % 24}h` : `${d}d`;
}

const quoteHeads = (items, sanitize, max = 3) => {
  const heads = items.slice(0, max).map((i) => `"${String(sanitize(String(i.text ?? "")) ?? "").replace(/\s+/g, " ").trim().slice(0, 40)}"`);
  return heads.join(", ") + (items.length > max ? `, +${items.length - max} more` : "");
};

/**
 * The one summary line (plain text), or null when nothing was ignored. `sanitize` masks what must
 * not be echoed (index.js passes skimSafeLogText: a `/skim …` text has its addresses shortened).
 */
export function backlogSummaryText(tally, { nowMs = Date.now(), sanitize = (t) => t } = {}) {
  const t = tally || {};
  const old = Array.isArray(t.old) ? t.old : [];
  const inFlight = Array.isArray(t.inFlight) ? t.inFlight : [];
  const callbacks = Number(t.callbacks) || 0;
  const parts = [];
  if (old.length) {
    const dates = old.map((i) => i.dateMs).filter((d) => Number.isFinite(d));
    const oldest = dates.length ? ` (oldest ${formatBacklogAge(nowMs - Math.min(...dates))} ago)` : "";
    parts.push(`Ignored ${old.length} message(s) sent before the restart${oldest}: ${quoteHeads(old, sanitize)} — send again if still wanted`);
  }
  if (inFlight.length) {
    parts.push(`${old.length ? "not" : "Not"} run again: ${quoteHeads(inFlight, sanitize)} (already handled, or being handled, when the bot stopped)`);
  }
  if (callbacks > 0) {
    parts.push(`${parts.length ? "" : "Ignored "}${callbacks} button tap(s) from before the restart${parts.length ? " dropped" : ""} — reopen the menu`);
  }
  return parts.length ? `⏸ ${parts.join(" · ")}` : null;
}

/** One log line for the same facts (texts masked by `sanitize`). */
export function backlogLogLine(tally, { nowMs = Date.now(), sanitize = (t) => t } = {}) {
  const s = backlogSummaryText(tally, { nowMs, sanitize });
  return s ? `[TELEGRAM_BACKLOG] ${s.replace(/^⏸\s*/, "")}` : null;
}

// ─── The high-water mark (rule 2) ───────────────────────────────────────────────────────────
// { update_id, at } of the last update whose handler was started. Written before the handler
// runs, so it covers that update and — ids ascend — every one handled before it; never cleared
// (updates that were confirmed are not delivered again). Best effort both ways: an unreadable
// mark is "none".

/** → { update_id, at } (at null when the file carries none), or null. */
export function readInflightMark(filePath, fsImpl = fs) {
  try {
    const v = JSON.parse(fsImpl.readFileSync(filePath, "utf8"));
    const id = finiteNum(v?.update_id);
    if (id == null || !Number.isInteger(id)) return null;
    return { update_id: id, at: finiteNum(v?.at) };
  } catch {
    return null;
  }
}

export function readInflightUpdateId(filePath, fsImpl = fs) {
  return readInflightMark(filePath, fsImpl)?.update_id ?? null;
}

/**
 * Send `text` and, if that fails, once more after `delayMs` (the summary of what the backlog
 * phase ignored must not exist only in the log). Fire-and-forget: returns nothing, never throws,
 * leaves no unhandled rejection. `send` resolves to a truthy value on success (the Telegram
 * answer) and to null / a rejection on failure.
 */
export function sendWithOneRetry(send, text, { delayMs = 5000, setTimer = setTimeout, onGiveUp = () => {} } = {}) {
  const attempt = () => {
    try { return Promise.resolve(send(text)).then((r) => !!r && r.ok !== false, () => false); } catch { return Promise.resolve(false); }
  };
  attempt().then((ok) => {
    if (ok) return;
    const t = setTimer(() => {
      attempt().then((ok2) => { if (!ok2) { try { onGiveUp(); } catch { /* log only */ } } });
    }, delayMs);
    if (typeof t?.unref === "function") t.unref();
  });
}

export function writeInflightUpdateId(filePath, updateId, fsImpl = fs, now = Date.now()) {
  try {
    const id = finiteNum(updateId);
    if (id == null) return false;
    const tmp = `${filePath}.${process.pid}.tmp`;
    fsImpl.writeFileSync(tmp, JSON.stringify({ update_id: id, at: now }));
    fsImpl.renameSync(tmp, filePath);
    return true;
  } catch {
    return false;
  }
}
