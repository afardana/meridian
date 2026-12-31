// Re-broadcast of a close transaction (efficiency review S1, 2026-12-01). Leaf module: no
// project imports, no config read, no connection of its own.
//
// What web3.js `sendAndConfirmTransaction` does today: it replaces the transaction's blockhash
// with one it caches for up to 30 s (a blockhash now LIVES 30 s, so the send can start with a few
// seconds of validity), signs, sends ONCE, then waits on a WebSocket subscription and a block
// height poll. Nothing is sent again while it waits. Measured on 72 closes (M9): median 1.9 s
// from the send to the block, 90th percentile 11.2 s, 10 closes over 10 s.
//
// What this does instead, for the SAME transaction:
//   1. fetch a fresh blockhash and sign once;
//   2. send the signed bytes as today (preflight on, the node's own retries on);
//   3. until the transaction is confirmed or its blockhash has expired: read its status every
//      400 ms and send the SAME signed bytes again every `resendIntervalMs`.
// Every send carries the same signature, so the transaction can execute at most once however
// often it is sent. A new signature is only ever made by the caller's existing retry loop, after
// this function has thrown the same expiry error web3.js throws. It throws that error only when
// ALL of this holds: a node reported a block height past the blockhash's last valid height at
// slot S; TWO later status reads, each answered at a slot >= S (so by a node that has seen every
// block the transaction could be in), show nothing; and no earlier read ever showed the
// transaction. Anything short of that is an "outcome unknown" error the caller does NOT retry.
// (web3.js throws its expiry error on the block height alone, with no status read at all.)
//
// No error that the caller would answer with a new signature leaves this function once a send
// has been attempted and refused: from then on the status loop decides, by the proof above.
//
// The caller passes the connection: every request here goes to that connection and nowhere
// else (tools/dlmm.js passes the RPC_URL connection, inside withActivity).
import bs58 from "bs58";
import { SendTransactionError, Transaction, TransactionExpiredBlockheightExceededError } from "@solana/web3.js";

export const RESEND_INTERVAL_DEFAULT_MS = 1100; // Helius' free plan allows one sendTransaction per second per key
export const RESEND_INTERVAL_MIN_MS = 250;
export const RESEND_INTERVAL_MAX_MS = 5000;
export const RESEND_TIMING = Object.freeze({
  pollIntervalMs: 400,       // status reads
  heightIntervalMs: 2000,    // block-height reads (expiry)
  callTimeoutMs: 4000,       // one status / height read or re-send; web3.js requests have no timeout of their own
  maxWaitMs: 60_000,         // two blockhash lifetimes: past this without a proven expiry the outcome is unknown
  expiryGraceMs: 500,        // between "block height passed" and each of the last status reads
  expiryProofReads: 2,       // "nothing" answers at or after the expiry slot needed to call it expired
  expiryMaxMs: 12_000,       // how long the last status reads may go on (refused, lagging or "processed" answers)
  firstSendRetries: 3,       // the first send again (same bytes, preflight on) after a refusal
  firstSendTimeoutMs: 8000,  // the blockhash read and one first-send request
  maxOutstandingResends: 3,  // re-send requests that have not answered yet
  falseExpiryCheckMs: 30_000, // after an expiry error: one read to log a transaction that landed after all (0 = off)
});

/** Read the two config keys (config.tx). Enabled only by a literal true. */
export function closeResendSettings(txConfig) {
  const raw = Number(txConfig?.closeResendIntervalMs);
  const intervalMs = Number.isFinite(raw) && raw > 0
    ? Math.min(RESEND_INTERVAL_MAX_MS, Math.max(RESEND_INTERVAL_MIN_MS, Math.round(raw)))
    : RESEND_INTERVAL_DEFAULT_MS;
  return { enabled: txConfig?.closeResendEnabled === true, intervalMs };
}

/** Only exit-urgency legacy transactions without a durable nonce take this path. */
export function resendApplies(tx, urgency, settings) {
  return !!settings?.enabled && urgency === "exit" && tx instanceof Transaction && !tx.nonceInfo;
}

// The caller's loop retries (with a NEW signature) on these phrases in an error message. Text
// that came from an RPC answer must never put them into an error of ours.
const RETRY_PHRASES = /blockhash not found|block height exceeded/gi;
const clean = (text) => String(text ?? "")
  .replace(/\b(?:https?|wss?):\/\/\S+/gi, "<url>")
  .replace(RETRY_PHRASES, "<retry phrase removed>")
  .slice(0, 200);

export class TransactionOutcomeUnknownError extends Error {
  constructor(signature, detail) {
    super(`Transaction ${signature} was sent but its outcome is unknown: ${clean(detail)}`);
    this.name = "TransactionOutcomeUnknownError"; // tools/dlmm.js never retries this name
    this.signature = signature;
  }
}

// confirmed / finalized; an answer without the field (old nodes) is rooted when `confirmations` is null.
const isSettled = (st) => !!st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized"
  || (st.confirmationStatus == null && st.confirmations === null));
// web3.js surfaces an HTTP 429 as "429 Too Many Requests: …" (disableRetryOnRateLimit is on).
const isRateLimit = (e) => /^\s*429\b|too many requests|rate limit/i.test(String(e?.message || ""));
const isBlockhashNotFound = (e) => /blockhash not found/i.test(String(e?.message || ""));
const isAlreadyProcessed = (e) => /already\s*(been\s*)?processed/i.test(String(e?.message || ""));
const hasRetryPhrase = (e) => /blockhash not found|block height exceeded/i.test(String(e?.message || ""));
const realSleep = (ms) => new Promise((r) => setTimeout(r, ms));

// When this module last asked a connection to send (first sends and re-sends). The provider's
// limit is per key, so the next transaction's first send must not follow a re-send of the
// previous one inside the same interval (a close can be two transactions back to back).
const _lastSendAt = new WeakMap();

function withTimeout(promise, ms, what) {
  let timer;
  const guarded = Promise.resolve(promise);
  guarded.catch(() => {}); // a late rejection after the timeout must not be unhandled
  return Promise.race([
    guarded,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error(`${what} timed out after ${ms} ms`), { code: "RESEND_TIMEOUT" })), ms);
      timer.unref?.(); // the status loop's own timers keep the process alive; this one must not
    }),
  ]).finally(() => clearTimeout(timer));
}

function failedOnChain(signature, status) {
  // The error web3.js sendAndConfirmTransaction throws for a transaction that landed with an error.
  return new SendTransactionError({ action: "send", signature, transactionMessage: `Status: (${JSON.stringify(status)})` });
}

/**
 * An error every caller can read. web3.js `sendAndConfirmTransaction` normally throws a
 * SendTransactionError for a transaction that landed with an error, but when its first
 * status read already shows the failure it rejects with the chain's RAW error
 * value (`{"InstructionError":[3,{"Custom":1}]}` or a string): no message, not an Error. The
 * straddle's funding retry reads the message, so faucet-SOL (2026-12-31 17:22) was unwound
 * and closed with "undefined" instead of retried. Such a value becomes the error web3.js
 * throws otherwise; a real Error (or anything with a message) is returned untouched.
 */
export function errorFromSend(e, signature = null) {
  if (e instanceof Error || (typeof e === "object" && e !== null && typeof e.message === "string" && e.message)) return e;
  if (!signature) return new Error(`Transaction resulted in an error. Status: (${JSON.stringify({ err: e ?? null })})`);
  return failedOnChain(signature, { err: e ?? null });
}

/**
 * Sign `tx` once with a fresh blockhash, send it, and keep sending the same bytes until it is
 * confirmed or expired.
 *
 * Resolves { signature, slot, sends, resendErrors, polls, ms }.
 * Throws, like the web3.js call it replaces:
 *   - whatever the FIRST try of the first send throws, unchanged, unless it is a rate limit or a
 *     preflight "Blockhash not found": those are tried again with the same bytes (below);
 *   - SendTransactionError when the transaction landed with an error;
 *   - TransactionExpiredBlockheightExceededError (with .signature) when it provably expired;
 * and, new: TransactionOutcomeUnknownError (with .signature) when expiry could not be proven, or
 * when a retried first send fails after an earlier try that may have been broadcast.
 *
 * @param {import("@solana/web3.js").Connection} conn
 * @param {Transaction} tx      legacy transaction, fee payer set; blockhash and signatures are replaced
 * @param {Array} signers
 * @param {{ label?: string, resendIntervalMs?: number, commitment?: string, log?: (m: string) => void,
 *           sleep?: (ms: number) => Promise<void>, now?: () => number, timing?: object }} [opts]
 */
export async function sendSignedWithResend(conn, tx, signers, opts = {}) {
  const {
    label = "tx",
    commitment = conn.commitment || "confirmed",
    log = () => {},
    sleep = realSleep,
    now = Date.now,
  } = opts;
  const timing = { ...RESEND_TIMING, ...(opts.timing || {}) };
  const resendIntervalMs = closeResendSettings({ closeResendIntervalMs: opts.resendIntervalMs }).intervalMs;

  // Keep the provider's send limit across transactions: wait out what is left of the interval
  // since this module's last send on this connection.
  const sinceLast = now() - (_lastSendAt.get(conn) ?? -Infinity);
  if (sinceLast >= 0 && sinceLast < resendIntervalMs) await sleep(resendIntervalMs - sinceLast);

  // Nothing has been sent yet: a blockhash read that stalls simply fails the attempt.
  const { blockhash, lastValidBlockHeight } = await withTimeout(conn.getLatestBlockhash(commitment), timing.firstSendTimeoutMs, "getLatestBlockhash");
  tx.recentBlockhash = blockhash;
  tx.lastValidBlockHeight = lastValidBlockHeight;
  tx.sign(...signers);
  if (!tx.signature) throw new Error("!signature"); // as web3.js
  const signature = bs58.encode(tx.signature);
  const raw = tx.serialize();

  // First send: as today — preflight on, the RPC node's own retry loop on.
  //
  // The FIRST try's error means what it means today and goes to the caller unchanged, with three
  // exceptions: a rate limit and a preflight "Blockhash not found" (the answering node is a few
  // slots behind our fresh blockhash) are tried again with the same bytes after the interval;
  // a request that does not answer in 8 s goes straight to the status loop.
  //
  // In particular a TRANSPORT error on the very first try (e.g. TypeError "fetch failed", a
  // connection reset after the request was written) is still handed to the caller unchanged,
  // exactly as the web3.js path does today: it fails fast when the endpoint is unreachable, the
  // caller does not retry it (so no second signature follows), and if the request did reach the
  // node, the next cycle finds the position closed. Only from the second try on, or on a timeout,
  // does the status loop take over after a try without the node's answer.
  //
  // Every other try that ended WITHOUT the node's own answer (an HTTP 429 on any try, a timeout,
  // a transport error from the second try on) is treated as possibly broadcast: a proxy can refuse
  // a request the node took. An error the node itself answered with (web3.js SendTransactionError)
  // means that try was not broadcast. From the second try on:
  //   - "already processed"                 → an earlier try was broadcast: status loop;
  //   - blockhash still unknown, or transport errors, after the last try → status loop
  //     (re-sends go out without preflight; the proof of expiry there covers every case);
  //   - still rate-limited after the last try, or any other error the node answered with (a
  //     simulation failure) → when an earlier try may have been broadcast, an unknown outcome
  //     (TransactionOutcomeUnknownError with the signature, embedding the original message: the
  //     caller does not retry it; for a transaction that closes the position account, closePosition
  //     settles it by reading that account);
  //     otherwise that error, unchanged (failing fast beats holding an exit for 30 s under a limit).
  // And no error leaves this phase after the first try with a retry phrase in its text: that
  // becomes an unknown outcome.
  const started = now();
  const maxTries = 1 + (Number.isInteger(timing.firstSendRetries) && timing.firstSendRetries >= 0 ? Math.min(timing.firstSendRetries, 10) : RESEND_TIMING.firstSendRetries);
  let tries = 0;
  let firstSendAnswered = false;
  let maybeBroadcast = false;
  for (;;) {
    tries++;
    _lastSendAt.set(conn, now());
    try {
      const returned = await withTimeout(conn.sendRawTransaction(raw, { skipPreflight: false, preflightCommitment: commitment }), timing.firstSendTimeoutMs, "sendRawTransaction");
      if (returned && returned !== signature) log(`${label}: the node answered with another signature than the one signed — using the signed one`);
      firstSendAnswered = true;
      break;
    } catch (e) {
      const nodeAnswered = e instanceof SendTransactionError;
      const timedOut = e?.code === "RESEND_TIMEOUT";
      const limited = !timedOut && isRateLimit(e);
      const unknownBlockhash = nodeAnswered && !limited && isBlockhashNotFound(e);
      if (tries === 1 && !limited && !unknownBlockhash && !timedOut) throw e; // as today
      if (!nodeAnswered) maybeBroadcast = true;
      if (timedOut) {
        log(`${label}: the first send did not answer in ${timing.firstSendTimeoutMs} ms — it may have been broadcast; reading its status`);
        break;
      }
      if (nodeAnswered && isAlreadyProcessed(e)) {
        log(`${label}: the node says the transaction is already processed — an earlier try was broadcast; reading its status`);
        break;
      }
      const again = limited || unknownBlockhash || !nodeAnswered;
      if (!again) {
        if (maybeBroadcast) throw new TransactionOutcomeUnknownError(signature, `a retried first send failed and an earlier try may have been broadcast (${e?.message})`);
        if (hasRetryPhrase(e)) throw new TransactionOutcomeUnknownError(signature, `a retried first send failed (${e?.message})`);
        throw e;
      }
      if (tries >= maxTries) {
        if (limited) {
          if (maybeBroadcast) throw new TransactionOutcomeUnknownError(signature, `the first send was refused ${tries} times and an earlier try may have been broadcast (${e?.message})`);
          if (hasRetryPhrase(e)) throw new TransactionOutcomeUnknownError(signature, `the first send was refused ${tries} times (${e?.message})`);
          throw e;
        }
        log(`${label}: ${unknownBlockhash ? "the node still does not know the blockhash" : "the first send still fails"} after ${tries} tries — sending without preflight and reading the status`);
        break;
      }
      log(`${label}: first send refused (${limited ? "rate limit" : unknownBlockhash ? "blockhash not known to the node yet" : "no answer from the node"}) — same bytes again, try ${tries}/${maxTries - 1}`);
      await sleep(resendIntervalMs); // never faster than the provider's send limit
    }
  }

  let sends = tries;
  let resendErrors = 0;
  let lastResendError = null;
  let resendInFlight = false;
  let outstanding = 0;
  let polls = 0;
  // No first send was accepted: the first re-send (without preflight) goes out one interval after the last refused try.
  let lastSendAt = firstSendAnswered ? now() : -Infinity;
  let lastHeightAt = now();
  let lastStatusError = null;
  let everSeen = false;

  /** { st, slot }: the transaction's status and the slot the answering node was at. */
  const readStatus = async (config) => {
    const res = await withTimeout(conn.getSignatureStatuses([signature], config), timing.callTimeoutMs, "getSignatureStatuses");
    polls++;
    const st = res?.value?.[0] ?? null;
    if (st) everSeen = true;
    return { st, slot: Number.isFinite(res?.context?.slot) ? res.context.slot : null };
  };
  const done = (st) => {
    const ms = now() - started;
    const extra = resendErrors ? `, ${resendErrors} re-send(s) refused (last: ${clean(lastResendError)})` : "";
    log(`${label}: confirmed in ${ms} ms after ${sends} send(s), ${polls} status read(s)${extra} (slot ${st.slot ?? "?"})`);
    return { signature, slot: st.slot ?? null, sends, resendErrors, polls, ms };
  };

  // Telemetry for the one assumption the expiry proof rests on (a node at slot >= S shows every
  // transaction up to S): some time after an expiry error, look once more. Never awaited, never
  // throws, changes nothing — a hit is a loud log line.
  const scheduleFalseExpiryCheck = () => {
    if (!(timing.falseExpiryCheckMs > 0)) return;
    const read = (config) => withTimeout(conn.getSignatureStatuses([signature], config), timing.callTimeoutMs, "getSignatureStatuses");
    const timer = setTimeout(() => {
      Promise.resolve()
        .then(() => read({ searchTransactionHistory: true }))
        .catch(() => read())
        .then((res) => { if (res?.value?.[0]) log(`${label}: FALSE EXPIRY — ${signature} was reported expired but is on chain (${res.value[0].confirmationStatus ?? "rooted"}, slot ${res.value[0].slot ?? "?"})`); })
        .catch((e) => log(`${label}: the check after the expiry could not read the status (${clean(e?.message)})`));
    }, timing.falseExpiryCheckMs);
    timer.unref?.();
  };

  for (;;) {
    await sleep(timing.pollIntervalMs);

    let st = null;
    try { ({ st } = await readStatus()); lastStatusError = null; } catch (e) { lastStatusError = e; }
    if (isSettled(st)) {
      if (st.err) throw failedOnChain(signature, st);
      return done(st);
    }

    if (now() - lastHeightAt >= timing.heightIntervalMs) {
      lastHeightAt = now();
      let info = null;
      try { info = await withTimeout(conn.getEpochInfo(commitment), timing.callTimeoutMs, "getEpochInfo"); } catch { info = null; }
      if (Number.isFinite(info?.blockHeight) && info.blockHeight > lastValidBlockHeight) {
        // The blockhash is dead: no later inclusion is possible. What is left to learn is
        // whether an earlier send made it into a block at or before the last valid height —
        // from a node that is at least at the slot where the expiry was seen.
        const expirySlot = Number.isFinite(info.absoluteSlot) ? info.absoluteSlot : null;
        const expiryStarted = now();
        // The blockhash is dead, so waiting here can no longer lead to a second execution: a
        // status that is still "processed" and reads that fail are simply read again.
        let proofs = 0;
        let lastReadProblem = "no status read was answered at or after the expiry slot";
        while (now() - expiryStarted < timing.expiryMaxMs) {
          await sleep(timing.expiryGraceMs);
          let last;
          try {
            last = await readStatus({ searchTransactionHistory: true });
          } catch (historyError) {
            // A node that does not serve history must not turn every expiry into "unknown".
            try { last = await readStatus(); } catch (e) { lastReadProblem = `the last status read failed (${e?.message})`; continue; }
          }
          if (isSettled(last.st)) {
            if (last.st.err) throw failedOnChain(signature, last.st);
            return done(last.st);
          }
          if (last.st) { lastReadProblem = `its status was still "${last.st.confirmationStatus}"`; proofs = 0; continue; }
          if (expirySlot == null || last.slot == null || last.slot < expirySlot) continue; // that node is behind: its "nothing" proves nothing
          if (everSeen) throw new TransactionOutcomeUnknownError(signature, "its blockhash expired and it is no longer visible, but an earlier status read had shown it");
          if (++proofs < timing.expiryProofReads) continue;
          log(`${label}: expired after ${now() - started} ms, ${sends} send(s), ${polls} status read(s) — not seen on chain`);
          scheduleFalseExpiryCheck();
          throw new TransactionExpiredBlockheightExceededError(signature);
        }
        throw new TransactionOutcomeUnknownError(signature, `its blockhash expired and ${proofs > 0 ? "only one status read confirmed it was not on chain" : lastReadProblem}`);
      }
    }

    if (now() - started >= timing.maxWaitMs) {
      throw new TransactionOutcomeUnknownError(signature,
        `not confirmed after ${Math.round((now() - started) / 1000)} s and its expiry could not be established`
        + (lastStatusError ? ` (last status read: ${lastStatusError.message})` : ""));
    }

    // Same bytes again. Not while the node already shows the transaction in a block, never two
    // started at once, never awaited (a stalled request must not stop the status reads), and
    // not while several earlier ones have still not answered.
    // The interval is kept against this connection's last send by ANY call of this module, so two
    // attempts that overlap on one connection share the provider's budget.
    const lastOnConnection = Math.max(lastSendAt, _lastSendAt.get(conn) ?? -Infinity);
    if (!st && !resendInFlight && outstanding < timing.maxOutstandingResends && now() - lastOnConnection >= resendIntervalMs) {
      lastSendAt = now();
      _lastSendAt.set(conn, lastSendAt);
      resendInFlight = true;
      outstanding++;
      sends++;
      let request;
      try { request = Promise.resolve(conn.sendRawTransaction(raw, { skipPreflight: true, maxRetries: 0 })); } catch (e) { request = Promise.reject(e); }
      request.then(() => {}, () => {}).finally(() => { outstanding--; });
      withTimeout(request, timing.callTimeoutMs, "sendRawTransaction")
        .catch((e) => { resendErrors++; lastResendError = e?.message || String(e); })
        .finally(() => { resendInFlight = false; });
    }
  }
}
