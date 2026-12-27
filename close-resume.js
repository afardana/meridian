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
 * { reason, urgent, started_at, last_at, landed, total, attempts, resume_at, next_at, pre_close_row }
 */
import { exitFamilyFromReason } from "./exit-family.js";

export const CLOSE_RESUME_HOLD_OVERRIDE = "close_resume";
/** Wait after the n-th failed try, so a close that keeps failing does not take every poller tick. */
export const CLOSE_RESUME_DELAYS_MS = Object.freeze([5_000, 15_000, 30_000, 60_000, 120_000]);

const iso = (ms) => new Date(ms).toISOString();
/** The scan row without its lists (per-bin data): enough for the cache fallback of the record. */
const flatRow = (row) => (row && typeof row === "object" ? Object.fromEntries(Object.entries(row).filter(([, v]) => v === null || typeof v !== "object")) : null);

/** The marker after `landed` of `total` transactions of one attempt. The first reason is kept. */
export function closeProgressMarker(prev, { reason = null, urgent = false, landed, total, preCloseRow = null, nowMs = Date.now() }) {
  return {
    reason: prev?.reason ?? (reason || "agent decision"),
    urgent: prev ? prev.urgent === true : urgent === true,
    started_at: prev?.started_at ?? iso(nowMs),
    last_at: iso(nowMs),
    landed, total,
    attempts: prev?.attempts ?? 0,
    resume_at: prev?.resume_at ?? null,
    next_at: null,
    pre_close_row: prev ? prev.pre_close_row ?? null : flatRow(preCloseRow),
  };
}

/** The first open position whose half-finished close may be tried again now, or null. */
export function dueCloseResume(positions, { inFlight = () => false, nowMs = Date.now() } = {}) {
  return (positions || []).find((pos) => {
    const m = pos?.close_in_progress;
    if (!m || pos.closed || inFlight(pos.position)) return false;
    const next = m.next_at ? Date.parse(m.next_at) : NaN;
    return !(Number.isFinite(next) && nowMs < next);
  }) ?? null;
}

export const closeResumeNextAt = (attempts, nowMs = Date.now()) =>
  iso(nowMs + CLOSE_RESUME_DELAYS_MS[Math.min(CLOSE_RESUME_DELAYS_MS.length - 1, Math.max(0, Number(attempts) || 0))]);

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
 * `onPartial(k, n)` runs after each landed transaction that is not the last.
 */
export async function runCloseTxs({ txs, merged = null, sendOne, notLanded, onPartial, log = () => {} }) {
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
    await sendOne(txs[i]);
    if (i < txs.length - 1) onPartial(i + 1, txs.length);
  }
}
