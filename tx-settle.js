// tx-settle.js — did a transaction that was sent (or may have been) land? (2026-12-28, run-up entry.)
//
// For a transaction somebody else sent (web3.js, Jupiter) or that a previous process sent. Read-only;
// leaf module, the connection is injected (the primary RPC).
//
//   landed   a signature is confirmed without an error, or the account only it could create exists
//   failed   EVERY signature that was sent is confirmed with an error                     (definitive)
//   expired  refused by the node before it was sent                                       (definitive)
//            — or: a block height past the last block that could include it was read at slot S, and
//            TWO later rounds, answered at slots >= S, show nothing: the account does not exist and the
//            HISTORY search knows none of the signatures. The plain status read forgets a transaction
//            after ≈ 300 slots, so its "unknown" is never taken as absence.
//   unknown  none of these could be shown in the time given
//
// An answer counts for "expired" only from a node that is not behind: its slot is compared with
// getSlot and with the highest slot this process has seen anywhere (noteSlot). Two sources can still
// lag together, so the caller repeats an "expired" that is not definitive >= 30 s later before it
// forgets the transaction (as tx-resend.js does).

export const SETTLE = Object.freeze({
  pollMs: 2000, proofMs: 500, rounds: 40, proofReads: 2, callTimeoutMs: 4000,
  maxLagSlots: 150, // a node further behind than this proves nothing (it calls itself unhealthy at 128)
  // A blockhash lives 150 blocks. Without its own last valid height, the bound counts from the highest
  // of the first height reads AFTER the send was over; the other 150 are the lag allowed above.
  heightMargin: 300, heightReads: 4,
});

const settled = (st) => !!st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized"
  || (st.confirmationStatus == null && st.confirmations === null));
const slotOf = (r) => (Number(r?.context?.slot) > 0 ? Number(r.context.slot) : null);

let _maxSlot = 0, _maxSlotAt = 0;
const SEEN_MS = 5 * 60_000;
/**
 * Any slot an RPC answer carried; the newest one is the second opinion on a node's age. One that no
 * answer has reached again for 5 minutes was wrong (a node reporting a slot from the future) and goes.
 */
export function noteSlot(slot, now = Date.now()) {
  const s = Number(slot);
  if (s > 0 && (s >= _maxSlot || now - _maxSlotAt > SEEN_MS)) { _maxSlot = s; _maxSlotAt = now; }
  return slot;
}
export function _resetSlotsForTests() { _maxSlot = _maxSlotAt = 0; }

/** `promise`, or a rejection after `ms` (the promise itself goes on, its late rejection is swallowed). */
export function withDeadline(promise, ms) {
  let timer;
  const p = Promise.resolve(promise);
  p.catch(() => {});
  return Promise.race([p, new Promise((_, no) => {
    timer = setTimeout(() => no(Object.assign(new Error(`no answer in ${Math.round(ms / 1000)} s`), { timedOut: true })), Math.max(0, ms)); timer.unref?.();
  })]).finally(() => clearTimeout(timer));
}

/**
 * @param signatures  every signature that may have been sent ([] = none is known)
 * @param complete    false when a sent signature may be missing from the list ("failed" needs all)
 * @param neverSent   a node refused it in preflight and it was not sent again
 * @param account     PublicKey of an account that exists only if it landed (null = none)
 * @param minSlot     an "account absent" answer counts only at or after this slot
 * @param heightBound the bound an earlier, unfinished call returned
 * @param left        () => ms this call may still take
 * → { outcome, definitive, slot, signature, why, height_bound }
 */
export async function settleTx({
  conn, signatures = [], complete = true, neverSent = false, lastValidBlockHeight = null, heightBound = null,
  account = null, minSlot = null, rounds = SETTLE.rounds, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), stopping = () => false,
  left = () => Infinity, race = withDeadline,
}) {
  const sigs = [...new Set(signatures.filter((s) => typeof s === "string" && s))];
  let bound = Number(lastValidBlockHeight) > 0 ? Number(lastValidBlockHeight) : (Number(heightBound) > 0 ? Number(heightBound) : null);
  const known = bound != null;
  let heightsRead = 0, expirySlot = null, proofs = 0, seen = false, why = "no conclusive answer";
  const call = (fn) => race(Promise.resolve().then(fn), Math.min(SETTLE.callTimeoutMs, left()));
  const out = (outcome, o = {}) => ({ outcome, definitive: false, slot: null, signature: null, why: null, height_bound: bound, ...o });

  for (let i = 0; i < rounds && left() > 0; i++) {
    let absentAt = null, searchedAt = null, pending = false;
    if (sigs.length) {
      try {
        let searched = true;
        const r = await call(() => conn.getSignatureStatuses(sigs, { searchTransactionHistory: true }))
          .catch((e) => { searched = false; why = `the history search failed (${e?.message})`; return call(() => conn.getSignatureStatuses(sigs)); });
        const list = sigs.map((_, k) => r?.value?.[k] ?? null);
        noteSlot(slotOf(r));
        const ok = list.findIndex((st) => settled(st) && !st.err);
        if (ok >= 0) return out("landed", { slot: Number(list[ok].slot) || slotOf(r), signature: sigs[ok] });
        if (complete && list.every((st) => settled(st) && st.err)) return out("failed", { definitive: true, slot: Math.max(...list.map((st) => Number(st.slot) || 0)) || slotOf(r), signature: sigs.at(-1) });
        pending = list.some((st) => st && !settled(st));
        seen ||= list.some((st) => st && !st.err);
        if (searched) searchedAt = slotOf(r);
      } catch (e) { why = `status read failed (${e?.message})`; }
    }
    if (account) {
      try {
        const r = await call(() => conn.getAccountInfoAndContext(account, { commitment: "confirmed", ...(minSlot ? { minContextSlot: minSlot } : {}) }));
        if (r?.value) return out("landed", { slot: slotOf(r) });
        const at = noteSlot(slotOf(r));
        if (at != null && at >= (minSlot ?? 0)) absentAt = at;
      } catch (e) { why = `account read failed (${e?.message})`; }
    }
    if (neverSent && (!account || absentAt != null)) return out("expired", { definitive: true, slot: absentAt, why: "refused before it was sent" });

    // How far along the chain is, from a second read: nothing below counts from a node that is behind it.
    let tip = null;
    try { noteSlot(Number(await call(() => conn.getSlot("confirmed")))); tip = _maxSlot; } catch (e) { why = `slot read failed (${e?.message})`; }
    const current = (at) => tip != null && at != null && at >= tip - SETTLE.maxLagSlots;
    if (expirySlot != null) {
      const from = [...(account ? [absentAt] : []), ...(sigs.length ? [searchedAt] : [])];
      if (pending) proofs = 0;
      else if (from.length && from.every((at) => current(at) && at >= expirySlot)) {
        if (seen) return out("unknown", { why: "it was visible and is not any more" });
        if (++proofs >= SETTLE.proofReads) return out("expired", { slot: expirySlot });
      }
    } else {
      try {
        const e = await call(() => conn.getEpochInfo("confirmed"));
        const h = Number(e?.blockHeight), s = Number(e?.absoluteSlot);
        noteSlot(s);
        if (!(h > 0) || !current(s) || s < _maxSlot - SETTLE.maxLagSlots) why = "the node is behind";
        else {
          if (!known && heightsRead++ < SETTLE.heightReads) bound = Math.max(bound ?? 0, h + SETTLE.heightMargin);
          if (h > bound) expirySlot = Math.max(s, minSlot ?? 0); else why = "it can still land";
        }
      } catch (e) { why = `block height read failed (${e?.message})`; }
    }
    if (stopping()) return out("unknown", { why: "the bot is shutting down" });
    if (i < rounds - 1) await sleep(Math.max(0, Math.min(left(), expirySlot != null ? SETTLE.proofMs : SETTLE.pollMs)));
  }
  return out("unknown", { why });
}
