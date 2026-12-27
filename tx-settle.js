// tx-settle.js — did a transaction that was sent (or may have been) land? (2026-12-28, run-up entry.)
//
// The same proof as tx-resend.js, for a transaction somebody else sent (web3.js, Jupiter) or that a
// previous process sent. Read-only; leaf module, the connection is injected (the primary RPC).
//
//   landed   a signature is confirmed without an error, or the account only it could create exists
//   failed   EVERY signature that was sent is confirmed with an error
//   expired  a node reported a block height past the last block that could include it, at slot S, and
//            reads answered at a slot >= S show neither the account nor the signature
//   unknown  none of these could be shown in the time given
//
// An empty answer from a node that has not reached the slot in question proves nothing and is read again.

export const SETTLE = Object.freeze({
  pollMs: 2000, proofMs: 500, rounds: 40, proofReads: 2, callTimeoutMs: 4000,
  // A blockhash lives 150 blocks. Without its own last valid height, the bound counts from the highest
  // of the first height reads AFTER the send was over; the other 150 allow for a node that lags that
  // far behind (30 s; a node calls itself unhealthy at 128 slots).
  heightMargin: 300, heightReads: 4,
});

const settled = (st) => !!st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized"
  || (st.confirmationStatus == null && st.confirmations === null));
const slotOf = (r) => (Number.isFinite(Number(r?.context?.slot)) ? Number(r.context.slot) : null);

function bounded(promise, ms) {
  let timer;
  const p = Promise.resolve(promise);
  p.catch(() => {});
  return Promise.race([p, new Promise((_, no) => { timer = setTimeout(() => no(new Error(`no answer in ${ms} ms`)), ms); timer.unref?.(); })]).finally(() => clearTimeout(timer));
}

/**
 * @param signatures  every signature that may have been sent ([] = none is known)
 * @param complete    false when a sent signature may be missing from the list ("failed" needs all)
 * @param neverSent   a node refused it in preflight and it was not sent again
 * @param account     PublicKey of an account that exists only if it landed (null = none)
 * @param minSlot     an "account absent" answer counts only at or after this slot
 * @param heightBound the bound an earlier, unfinished call returned
 * → { outcome, slot, signature, why, height_bound }
 */
export async function settleTx({
  conn, signatures = [], complete = true, neverSent = false, lastValidBlockHeight = null, heightBound = null,
  account = null, minSlot = null, rounds = SETTLE.rounds, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), stopping = () => false,
}) {
  const sigs = [...new Set(signatures.filter((s) => typeof s === "string" && s))];
  let bound = Number(lastValidBlockHeight) > 0 ? Number(lastValidBlockHeight) : (Number(heightBound) > 0 ? Number(heightBound) : null);
  const known = bound != null;
  let heightsRead = 0, expirySlot = null, proofs = 0, seen = false, why = "no conclusive answer";
  const call = (fn) => bounded(Promise.resolve().then(fn), SETTLE.callTimeoutMs);
  const out = (outcome, o = {}) => ({ outcome, slot: null, signature: null, why: null, height_bound: bound, ...o });

  for (let i = 0; i < rounds; i++) {
    let absentAt = null, statusAt = null, pending = false;
    if (sigs.length) {
      try {
        const r = await call(() => conn.getSignatureStatuses(sigs, { searchTransactionHistory: true })).catch(() => call(() => conn.getSignatureStatuses(sigs)));
        const list = sigs.map((_, k) => r?.value?.[k] ?? null);
        const ok = list.findIndex((st) => settled(st) && !st.err);
        if (ok >= 0) return out("landed", { slot: Number(list[ok].slot) || slotOf(r), signature: sigs[ok] });
        if (complete && list.every((st) => settled(st) && st.err)) return out("failed", { slot: Math.max(...list.map((st) => Number(st.slot) || 0)) || slotOf(r), signature: sigs.at(-1) });
        pending = list.some((st) => st && !settled(st));
        seen ||= list.some((st) => st && !st.err);
        statusAt = slotOf(r);
      } catch (e) { why = `status read failed (${e?.message})`; }
    }
    if (account) {
      try {
        const r = await call(() => conn.getAccountInfoAndContext(account, { commitment: "confirmed", ...(minSlot ? { minContextSlot: minSlot } : {}) }));
        if (r?.value) return out("landed", { slot: slotOf(r) });
        const at = slotOf(r);
        if (r && at != null && at >= (minSlot ?? 0)) absentAt = at;
      } catch (e) { why = `account read failed (${e?.message})`; }
    }
    if (neverSent && (!account || absentAt != null)) return out("expired", { slot: absentAt, why: "refused before it was sent" });

    if (expirySlot != null) {
      const shown = account ? absentAt : statusAt;
      if (pending) proofs = 0;
      else if ((!account && !sigs.length) || (shown != null && shown >= expirySlot)) {
        if (seen && !account) return out("unknown", { why: "it was visible and is not any more" });
        if (++proofs >= (account || sigs.length ? SETTLE.proofReads : 1)) return out("expired", { slot: expirySlot });
      }
    } else {
      try {
        const e = await call(() => conn.getEpochInfo("confirmed"));
        const h = Number(e?.blockHeight), s = Number(e?.absoluteSlot);
        if (h > 0 && !known && heightsRead++ < SETTLE.heightReads) bound = Math.max(bound ?? 0, h + SETTLE.heightMargin);
        if (h > bound && s > 0) expirySlot = Math.max(s, minSlot ?? 0);
        else why = "it can still land";
      } catch (e) { why = `block height read failed (${e?.message})`; }
    }
    if (stopping()) return out("unknown", { why: "the bot is shutting down" });
    if (i < rounds - 1) await sleep(expirySlot != null ? SETTLE.proofMs : SETTLE.pollMs);
  }
  return out("unknown", { why });
}
