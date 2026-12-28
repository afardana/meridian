/**
 * Finishing a close that stopped half-way (2026-12-28; leaf: exit-family.js only).
 *
 * The SDK closes a position over 70 bins with one transaction per 70 bins, sent one after another.
 * When transaction k of N fails after k − 1 landed, the position is still open with part of its
 * liquidity, and the withdrawn SOL and tokens sit in the wallet unsold. Left alone, Meteora's record
 * then shows a withdrawal, the capital reconciler books it as the operator's, re-bases the peak, and
 * the exit that started the close may never fire again.
 *
 * So `close_in_progress` is written on the tracked row after every landed close transaction that is
 * not the last one. While it is there no rule, claim or capital reconciliation runs on the position;
 * the poller (and the management cycle) re-issue the close with the STORED reason until the account
 * is gone. Every close path clears it; so do a HOLD or hands-off set afterwards (the operator's newer
 * instruction: the position is then kept with what is left).
 *
 * A close the operator-armed flow guard started on a held position is also dropped when that guard is
 * disarmed or switched off (closeResumeRevoked).
 *
 * { reason, urgent, authority, started_at, last_at, landed, total, attempts, resume_at, next_at,
 *   alerted_at, last_error, pre_close_row }
 */
import { exitFamilyFromReason } from "./exit-family.js";

export const CLOSE_RESUME_HOLD_OVERRIDE = "close_resume";
/** Wait after the n-th failed try, so a close that keeps failing does not take every poller tick. */
export const CLOSE_RESUME_DELAYS_MS = Object.freeze([5_000, 15_000, 30_000, 60_000, 120_000]);

/** After this many failed tries, or this long, the operator is told, then at most once per hour. */
export const CLOSE_RESUME_ALERT = Object.freeze({ attempts: 10, afterMs: 30 * 60_000, everyMs: 3_600_000 });

const iso = (ms) => new Date(ms).toISOString();
/** The scan row without its lists (per-bin data): enough for the cache fallback of the record. */
const flatRow = (row) => (row && typeof row === "object" ? Object.fromEntries(Object.entries(row).filter(([, v]) => v === null || typeof v !== "object")) : null);

/** The marker after `landed` of `total` transactions of one attempt. The first reason is kept. */
export function closeProgressMarker(prev, { reason = null, urgent = false, authority = null, landed, total, preCloseRow = null, nowMs = Date.now() }) {
  return {
    reason: prev?.reason ?? (reason || "agent decision"),
    urgent: prev ? prev.urgent === true : urgent === true,
    authority: prev ? prev.authority ?? null : authority, // the HOLD-overriding rule that started it, or null
    started_at: prev?.started_at ?? iso(nowMs),
    last_at: iso(nowMs),
    landed, total,
    attempts: prev?.attempts ?? 0,
    resume_at: prev?.resume_at ?? null,
    next_at: null,
    alerted_at: prev?.alerted_at ?? null,
    last_error: prev?.last_error ?? null,
    pre_close_row: prev ? prev.pre_close_row ?? null : flatRow(preCloseRow),
  };
}

/**
 * The first open position whose half-finished close may be tried again now, or null. `retryAt(address)`:
 * end (ms) of the close back-off after a rate-limit error — a try before it would not be sent.
 */
export function dueCloseResume(positions, { inFlight = () => false, retryAt = () => 0, nowMs = Date.now() } = {}) {
  return (positions || []).find((pos) => {
    const m = pos?.close_in_progress;
    if (!m || pos.closed || inFlight(pos.position) || nowMs < (retryAt(pos.position) || 0)) return false;
    const next = m.next_at ? Date.parse(m.next_at) : NaN;
    return !(Number.isFinite(next) && nowMs < next);
  }) ?? null;
}

export const closeResumeNextAt = (attempts, nowMs = Date.now()) =>
  iso(nowMs + CLOSE_RESUME_DELAYS_MS[Math.min(CLOSE_RESUME_DELAYS_MS.length - 1, Math.max(0, Number(attempts) || 0))]);

/** What failed, in a few words without addresses or URLs (it goes to Telegram). */
export function closeErrorClass(text) {
  const t = String(text || "");
  for (const [re, name] of [
    [/429|too many requests|rate.?limit/i, "RPC rate limit"], [/outcome is unknown|OutcomeUnknown/i, "transaction outcome unknown"],
    [/block height exceeded|has expired|blockhash not found/i, "transaction expired"], [/insufficient (funds|lamports)/i, "insufficient funds"],
    [/still exists on-chain|close_unconfirmed/i, "account still open after the close"], [/simulation failed|custom program error|InstructionError/i, "transaction rejected"],
    [/shutting down/i, "bot shutting down"], [/fetch failed|timeout|timed out|rpc|network|ECONN|ENOTFOUND/i, "RPC or network error"],
  ]) if (re.test(t)) return name;
  return "other error";
}

/** The marker after a failed try: when to try next, and whether the operator is told now. */
export function closeResumeFailed(marker, errorText = "", nowMs = Date.now()) {
  const A = CLOSE_RESUME_ALERT;
  const stuck = marker.attempts >= A.attempts || nowMs - Date.parse(marker.started_at) >= A.afterMs;
  const alert = stuck && !(nowMs - Date.parse(marker.alerted_at) < A.everyMs);
  return { alert, marker: { ...marker, last_error: closeErrorClass(errorText), next_at: closeResumeNextAt(marker.attempts, nowMs), ...(alert ? { alerted_at: iso(nowMs) } : {}) } };
}

/**
 * The flow guard started this close on a held position and no longer has the operator's authority.
 * `authority`: the marker's, or that of the close that is running now.
 */
export const closeResumeRevoked = (pos, flowGuardArmed, authority = pos?.close_in_progress?.authority) =>
  pos?.hold_mode === true && authority === "flow_guard" && !(flowGuardArmed && pos.flow_guard?.armed_at);

/** The exit object that closes the rest: the stored reason and its family, through the HOLD guards. */
export function buildCloseResumeExit(marker) {
  return {
    action: "CLOSE_RESUME", rule: "close_resume", family: exitFamilyFromReason(marker.reason),
    reason: marker.reason, urgent: marker.urgent === true, confirm_ticks: 1, hold_override: CLOSE_RESUME_HOLD_OVERRIDE,
  };
}

/**
 * Send a close: the merged transaction when there is one, else the SDK's in order.
 * A merged send that failed falls back to the SDK's in the same call, but only when `notLanded(error)`
 * proves it did not land; otherwise the error stands and nothing else is sent.
 * `onPartial(k, n)` runs after each landed transaction that is not the last. `stopped()` is asked before
 * every transaction after the first send: true = the operator stopped the close, nothing more is sent.
 */
export async function runCloseTxs({ txs, merged = null, sendOne, notLanded, onPartial, stopped = () => false, log = () => {} }) {
  if (merged) {
    try { return void (await sendOne(merged)); } catch (e) {
      const proof = await notLanded(e);
      if (!proof.proven) {
        log(`the one-transaction close failed and may still land (${proof.reason}) — nothing else sent`);
        throw e;
      }
      log(`the one-transaction close did not land (${proof.reason}) — sending the ${txs.length} separate transactions now`);
    }
  }
  for (let i = 0; i < txs.length; i++) {
    if ((i > 0 || merged) && stopped()) throw new Error("close not continued");
    await sendOne(txs[i]);
    if (i < txs.length - 1) onPartial(i + 1, txs.length);
  }
}
