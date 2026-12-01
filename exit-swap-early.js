// Efficiency review S3 (2026-12-01): the exit swap before the bookkeeping, behind
// `management.exitSwapEarly` (default false). Imports only exit-swap-wait.js (a leaf module).
//
// Measured on 90 production closes: from the close's `SUCCESS txs:` line to the after-close swap
// request, 2.9 s median, 8.1 s median on trailing take-profit exits. The swap waited for a fixed
// 2 s sleep and for the closed-PnL polling (up to 6 reads 5 s apart on a non-urgent close) and the
// performance record, none of which it reads. Its balance read is guarded by the close's slot
// (exit-swap-wait.js: `readWalletMintBalance` with `minContextSlot`) — but ONLY when the close's
// expected base tokens are known (`swapBaseToSolWithRetry`'s `useFresh`); without an expectation
// the swap reads the pooled `getWalletBalances({})`, which has no minimum slot, and a lagging node
// answers with the pre-close balance (the CLAUDIA-SOL race, 2026-10-18). So the early path is taken
// only when BOTH the close slot and the expectation are known (`earlyExitSwapDecision`). With the
// key on and both known:
//   1. the 2 s sleep before the position-account verification is skipped;
//   2. the verification reads the position account with `minContextSlot` = the close slot, so a
//      node that has not seen the close refuses (-32016) instead of answering "still open"
//      (`verifyPositionClosed`); a refusal is "not confirmed yet", retried, never "account exists";
//   3. once the account is verified closed (and recordClose has run) closePosition snapshots the
//      position's cache row for its cache fallback and invokes the executor's callback ONCE, which
//      starts the very same "after close" swap call and keeps its promise; the closed-PnL polling,
//      the performance record and the decision log run meanwhile;
//   4. the closed-PnL polling still starts no earlier than 2 s after the landing;
//   5. the executor handles the swap's outcome after closePosition has returned — after
//      recordPerformance wrote the record recordExitSwapOutcome amends; when the close then reports
//      failure the outcome is put on the failed result and one Telegram line is sent
//      (`processEarlySwapAfterFailedClose`); when the close reported success but the executor's own
//      handling threw before it took the outcome, the finally applies it to the record
//      (`createEarlyExitSwap().drain`, `closeSucceeded`).
// Key on but either unknown — or the expectation zero / dust (`shouldWaitForCloseTokens` false: the
// swap would make one slot-guarded read and fall back to the pooled one on a refusal) — the early
// path is declined (logged), the sleep is kept and the swap runs after the bookkeeping exactly as
// with the key off.
// With the key off nothing here changes the sequence: settleSleepMs gives today's 2 s / 0,
// closedPnlHoldMs gives 0, verifyPositionClosed makes today's reads, and no callback is invoked.

import { shouldWaitForCloseTokens } from "./exit-swap-wait.js";

export const POST_CLOSE_SETTLE_MS = 2000;

/** The key: only a literal true turns it on. */
export function exitSwapEarlyEnabled(mgmt) {
  return mgmt?.exitSwapEarly === true;
}

const knownSlot = (s) => typeof s === "number" && Number.isFinite(s) && s > 0;
// The same test swapBaseToSolWithRetry uses for its slot-guarded fresh read (`useFresh`).
const knownExpectation = (t) => t != null && Number.isFinite(Number(t));

export const EARLY_DUST_REASON = "expected remainder is zero or dust — nothing material to sell early";

/**
 * May the exit swap start before the bookkeeping? Only with the key, a swap to do, a known close
 * slot AND a known expectation of the close's base tokens — the two together are what make the
 * swap's balance read wait for the close (minContextSlot) instead of answering from a pooled node —
 * AND an expectation the swap actually waits for (`shouldWaitForCloseTokens(expected, refPriceSol)`,
 * exit-swap-wait.js: > 0 and, when the price is known, worth at least its dust threshold; an unknown
 * price with a positive expectation waits). For an expectation of zero or dust the swap makes ONE
 * slot-guarded read and, if that refuses or throws, reads the pooled `getWalletBalances({})` with no
 * minimum slot — a few hundred ms after the landing that can miss tokens the close did return (the
 * price moved into an all-SOL ladder after the expectation was read) — so it is declined.
 * @returns {{ early: boolean, why: string|null }} `why` names what is missing (null when early or
 *   when the key is off / the close swaps nothing).
 */
export function earlyExitSwapDecision({ exitSwapEarly = false, skipSwap = false, closeSlot = null, expectedBaseTokens = null, refPriceSol = null } = {}) {
  if (exitSwapEarly !== true || skipSwap) return { early: false, why: null };
  const slot = knownSlot(closeSlot);
  const exp = knownExpectation(expectedBaseTokens);
  if (slot && exp) {
    if (!shouldWaitForCloseTokens(expectedBaseTokens, refPriceSol)) return { early: false, why: EARLY_DUST_REASON };
    return { early: true, why: null };
  }
  const missing = !slot && !exp ? "close slot and expected tokens unknown" : !slot ? "close slot unknown" : "expected tokens unknown";
  return { early: false, why: missing };
}

/** The log line when the key is on but the early path is declined. */
export function earlyDeclinedLine(label, why) {
  return `[EXIT_SWAP_EARLY] ${label}: not started early — ${why}; swapping after the bookkeeping as before`;
}

/**
 * The sleep after `SUCCESS` before the account verification. Today: 2 s on automatic closes that
 * swap (`!skipSwap && !isManual`), else none. With the key on and the early path taken
 * (`earlyExitSwapDecision`): none (otherwise the 2 s stay).
 */
export function settleSleepMs({ exitSwapEarly = false, skipSwap = false, isManual = false, closeSlot = null, expectedBaseTokens = null, refPriceSol = null } = {}) {
  if (skipSwap || isManual) return 0;
  if (earlyExitSwapDecision({ exitSwapEarly, skipSwap, closeSlot, expectedBaseTokens, refPriceSol }).early) return 0;
  return POST_CLOSE_SETTLE_MS;
}

/**
 * How long the closed-PnL polling still waits so that its first read is no earlier than it was:
 * when the settle sleep was skipped for the early swap, the rest of the 2 s since the landing
 * (`successAtMs`), else 0 (key off: always 0).
 */
export function closedPnlHoldMs({ sleptMs = 0, skipSwap = false, isManual = false, successAtMs = null, nowMs = Date.now() } = {}) {
  const would = (skipSwap || isManual) ? 0 : POST_CLOSE_SETTLE_MS;
  if (!(would > 0) || Number(sleptMs) >= would) return 0;
  if (successAtMs == null || !Number.isFinite(Number(successAtMs))) return would;
  const since = Number(nowMs) - Number(successAtMs);
  if (!Number.isFinite(since)) return would;
  return Math.max(0, Math.min(would, would - since));
}

/**
 * A node that has not reached the requested minContextSlot (JSON-RPC -32016, "Minimum context slot
 * has not been reached"). web3.js `getAccountInfo` re-wraps the RPC error in a plain Error whose
 * message carries the text (the code is lost), so the message is matched as well as the code.
 */
export function isMinContextSlotError(e) {
  if (!e) return false;
  if (Number(e.code) === -32016 || Number(e?.cause?.code) === -32016) return true;
  return /-32016|minimum context slot/i.test(String(e?.message ?? e));
}

const BEHIND = Symbol("behind");

/**
 * Is the position account gone? The verification closePosition runs after its transactions landed.
 * `minContextSlot` null (key off, or the early path declined): exactly today's reads — a direct
 * `getAccountInfo(pubkey)`, then up to 4 (manual: 2) attempts `verifySleepMs` apart of a direct read
 * and a forced positions read, then the authoritative direct read whose throw propagates.
 * `minContextSlot` set (early path, the settle sleep skipped): every account read asks for that
 * slot; a node that is behind refuses — retried `behindRetries` times `behindRetryMs` apart, then
 * "not confirmed yet" (fast path / loop: no positions read on a refusal); on the authoritative read
 * a lasting refusal falls back to today's plain read (null = closed; a lagging node can only show
 * the account still there, i.e. close_unconfirmed, never a false "closed"). A refusal is never
 * "account exists" and never a throw out of the verification.
 * Any OTHER error of a slot-carrying read (a provider that words the refusal differently, or rejects
 * the parameter) makes that read today's plain read instead (review S-A): the answer of the plain
 * read decides exactly as with the key off (fast path / loop: its throw is logged as today; final
 * read: its throw propagates as today) — never a conclusion drawn from the error itself.
 */
export async function verifyPositionClosed({
  conn, pubkey, positionAddress, isManual = false, minContextSlot = null,
  getMyPositions, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = () => {},
  behindRetries = 3, behindRetryMs = 400,
} = {}) {
  const atSlot = knownSlot(minContextSlot);
  const readCfg = atSlot ? { minContextSlot, ...(conn?.commitment ? { commitment: conn.commitment } : {}) } : null;
  // Today's read (key off): one argument; its throw propagates to the caller's own handling.
  const plainRead = () => conn.getAccountInfo(pubkey);
  let loggedPlainFallback = false;
  // One account read: null / the info, or BEHIND (only with a minContextSlot). A slot-carrying read
  // that fails with anything but the known refusal becomes today's plain read (S-A).
  const read = async () => {
    if (!atSlot) return plainRead();
    for (let i = 0; ; i++) {
      try {
        return await conn.getAccountInfo(pubkey, readCfg);
      } catch (e) {
        if (!isMinContextSlotError(e)) {
          if (!loggedPlainFallback) {
            loggedPlainFallback = true;
            log("close_warn", `[EXIT_SWAP_EARLY] ${positionAddress}: account read at the close's slot ${minContextSlot} failed (${e?.message || e}) — reading without the slot`);
          }
          return plainRead();
        }
        if (i >= behindRetries) return BEHIND;
        await sleep(behindRetryMs);
      }
    }
  };
  const behindLine = (where) => `[EXIT_SWAP_EARLY] ${positionAddress}: ${where}: the node has not reached the close's slot ${minContextSlot} yet — not confirmed yet`;

  // Fast-path: Check directly on-chain first. If getAccountInfo is null, the position
  // account was closed in-transaction and rent reclaimed — authoritative on-chain confirmation!
  let closedConfirmed = false;
  try {
    const directInfo = await read();
    if (directInfo === BEHIND) {
      log("close_warn", behindLine("direct check"));
    } else if (directInfo === null) {
      closedConfirmed = true;
      log("close", `Position account ${positionAddress} confirmed closed on-chain directly`);
    }
  } catch (e) {
    log("close_warn", `Direct on-chain check error: ${e.message}`);
  }

  if (!closedConfirmed) {
    const maxVerifyAttempts = isManual ? 2 : 4;
    const verifySleepMs = isManual ? 1000 : 3000;
    for (let attempt = 0; attempt < maxVerifyAttempts; attempt++) {
      try {
        const directInfo = await read();
        if (directInfo === null) {
          closedConfirmed = true;
          break;
        }
        if (directInfo === BEHIND) {
          log("close_warn", behindLine(`verification attempt ${attempt + 1}/${maxVerifyAttempts}`));
        } else {
          const refreshed = await getMyPositions({ force: true, silent: true });
          const stillOpen = refreshed?.positions?.some((p) => p.position === positionAddress);
          if (!stillOpen) {
            closedConfirmed = true;
            break;
          }
          log("close_warn", `Position ${positionAddress} still appears open after close txs (attempt ${attempt + 1}/${maxVerifyAttempts})`);
        }
      } catch (e) {
        log("close_warn", `Close verification failed (attempt ${attempt + 1}/${maxVerifyAttempts}): ${e.message}`);
      }
      if (attempt < maxVerifyAttempts - 1) await sleep(verifySleepMs);
    }
  }

  // Authoritative on-chain confirmation: the indexer loop above (getMyPositions)
  // reads the datapi PnL API, which can report a position gone before the account
  // is actually closed (a partial remove or unconfirmed close leaves the account
  // alive). Read the account directly before recording a win — if it still exists,
  // do NOT record performance / mark closed / auto-swap; the next cycle retries.
  let onChainInfo = await read();
  if (onChainInfo === BEHIND) {
    log("close_warn", `${behindLine("final check")} — reading without the slot`);
    onChainInfo = await plainRead();
  }
  return onChainInfo === null;
}

/**
 * The position's row for closePosition's cache fallback: the snapshot taken right before an early
 * exit swap started (whose own wallet read refreshes the positions cache without the closed
 * position), else the pre-close row, else the live cache row. Without a snapshot (key off, early
 * path not taken) this is today's `preCloseCachedPos || <live row>`.
 */
export function cacheFallbackRow({ snapshot = null, preCloseCachedPos = null, liveRow = () => null } = {}) {
  return snapshot || preCloseCachedPos || liveRow();
}

/**
 * The part of a close after its transactions landed, up to the bookkeeping. Steps, in order:
 * sleep (when `sleepMs` > 0) → afterSleep → verifyClosed → (not closed: onUnconfirmed, stop) →
 * markClosed → startBaseline + beforeExitSwap + startExitSwap (only when `startExitSwap` is given;
 * invoked once, never awaited, a throw is logged and does not fail the close). `startBaseline` (S-C)
 * starts the exit-market baseline read BEFORE our own sale so it does not include our exit impact;
 * its promise is returned as `baseline` (a no-op catch attached; the caller awaits it where it read
 * the baseline before). Returns { proceed: true, exit_swap_started, snapshot, baseline } or
 * { proceed: false, result }. A throw from any other step propagates (closePosition's own catch
 * reports it, as before).
 */
export async function runPostLanding({
  sleepMs = 0, sleep, afterSleep = () => {}, verifyClosed, onUnconfirmed, markClosed = () => {},
  startBaseline = null, beforeExitSwap = null, startExitSwap = null, log = () => {}, label = "",
} = {}) {
  if (sleepMs > 0) await sleep(sleepMs);
  await afterSleep();
  const closed = await verifyClosed();
  if (!closed) return { proceed: false, result: await onUnconfirmed() };
  await markClosed();
  let started = false;
  let snapshot = null;
  let baseline = null;
  if (typeof startExitSwap === "function") {
    if (typeof startBaseline === "function") {
      try {
        const p = startBaseline();
        if (p && typeof p.then === "function") {
          p.catch?.(() => {});
          baseline = p;
        }
      } catch (e) {
        log("close_warn", `[EXIT_SWAP_EARLY] ${label}: could not start the exit-market baseline read early (${e?.message || e}) — it is read after the bookkeeping as before`);
      }
    }
    try {
      if (typeof beforeExitSwap === "function") snapshot = beforeExitSwap() ?? null;
      startExitSwap();
      started = true;
      log("close", `[EXIT_SWAP_EARLY] ${label}: close landed and the account is verified closed — exit swap started before the closed-PnL record (exitSwapEarly=true)`);
    } catch (e) {
      log("close_warn", `[EXIT_SWAP_EARLY] ${label}: could not start the exit swap early (${e?.message || e}) — the executor runs it after the close as before`);
    }
  }
  return { proceed: true, exit_swap_started: started, snapshot, baseline };
}

/**
 * The executor's handle on an early exit swap. `start(hint)` runs `run(hint)` once (a second call
 * returns the first promise) and keeps a promise that never rejects: { ok: true, value } or
 * { ok: false, error } — so a failure while closePosition is still busy is never an unhandled
 * rejection. `take()` hands it to the code that processes the outcome (once); `drain(log, context,
 * { closeSucceeded, onUnprocessed })` awaits one nobody took, so the operation stays covered by the
 * tool's in-flight activity, and logs it — when the close had reported success (its record exists)
 * `onUnprocessed(settled, hint)` applies the outcome to that record.
 */
export function createEarlyExitSwap(run) {
  let settled = null;
  let taken = false;
  let startHint = null;
  const start = (hint) => {
    if (settled) return settled;
    startHint = hint ?? null;
    let p;
    try { p = Promise.resolve(run(hint)); } catch (e) { p = Promise.reject(e); }
    settled = p.then((value) => ({ ok: true, value }), (error) => ({ ok: false, error }));
    return settled;
  };
  return {
    start,
    started: () => settled != null,
    hint: () => startHint,
    take: () => {
      if (!settled || taken) return null;
      taken = true;
      return settled;
    },
    async drain(log = () => {}, context = "", { closeSucceeded = false, onUnprocessed = null } = {}) {
      if (!settled || taken) return null;
      taken = true;
      const s = await settled;
      const v = s.ok ? (s.value || {}) : null;
      const what = s.ok
        ? `swapped=${v.swapped === true}${v.skipped_high_impact ? " (held by the impact guard)" : ""}${v.result?.tx ? ` tx ${v.result.tx}` : ""}`
        : null;
      if (closeSucceeded) {
        let applied = null;
        if (typeof onUnprocessed === "function") {
          try { applied = await onUnprocessed(s, startHint); } catch (e) { applied = `failed: ${e?.message || e}`; }
        }
        log("executor_warn", s.ok
          ? `[EXIT_SWAP_EARLY] ${context}: the close succeeded and its record exists, but the handling after it failed before the exit swap's outcome was processed — ${what}; outcome ${applied === true ? "applied to the record now" : applied === false ? "not applied (nothing to record)" : `not applied (${applied ?? "no handler"})`}`
          : `[EXIT_SWAP_EARLY] ${context}: the close succeeded, the handling after it failed, and its early exit swap failed: ${s.error?.message || s.error}`);
      } else if (s.ok) {
        log("executor_warn", `[EXIT_SWAP_EARLY] ${context}: the close did not report success, but its exit swap had started after the landing — ${what}; no record to amend`);
      } else {
        log("executor_warn", `[EXIT_SWAP_EARLY] ${context}: the close did not report success, and its early exit swap failed: ${s.error?.message || s.error}`);
      }
      return s;
    },
  };
}

/** The settled value back into the shape `await swapBaseToSolWithRetry(...)` had: the value, or the same throw. */
export function unwrapSettled(s) {
  if (s?.ok) return s.value;
  throw s?.error;
}

/** The SOL a swap landed (lamports), as the success path reads it: landed output first, else the quote. */
export function swapSolReceivedRaw(swapResult) {
  const landedRaw = Number(swapResult?.amount_out_landed);
  const useLanded = swapResult?.amount_out_source === "tx_meta" && Number.isFinite(landedRaw) && landedRaw > 0;
  return { outRaw: useLanded ? landedRaw : swapResult?.amount_out, source: useLanded ? "tx_meta" : "quote" };
}

/** The Telegram line when the close reported failure after its early exit swap sold the tokens. */
export function earlySwapAfterFailedCloseMessage({ pair = null, symbol = null, solReceived = null, tx = null, escape = (s) => String(s), txUrl = () => null } = {}) {
  const who = escape(pair || symbol || "position");
  const amount = Number.isFinite(solReceived) ? ` for ◎${solReceived.toFixed(4)}` : "";
  const url = tx ? txUrl(tx) : null;
  const link = url ? ` (<a href="${url}">swap tx</a>)` : "";
  return `⚠️ <b>Closed and sold, but the close's bookkeeping failed</b> ${who} — the position was closed on chain and its tokens were sold${amount}${link}, but no performance record was written.`;
}

/**
 * The close reported failure after its early exit swap had started (closePosition's own catch: a
 * throw in the adoption rebase, recordPerformance or appendDecision). Waits for the swap, then puts
 * on the FAILED result what the success path puts on a successful one — `auto_swapped`,
 * `auto_swap_note`, `sol_received`, `exit_remainder_unsold` — plus `exit_swap_early: true`, so the
 * model sees that the position is closed and whether its tokens are already sold (a swap that sold
 * nothing gets a note too: account verified closed, remainder not sold — do not close again), and
 * sends one Telegram line when tokens were sold. Never
 * calls recordExitSwapOutcome (there is no record). Takes the handle's outcome (once); returns the
 * settled outcome or null when the swap never started. Never throws.
 */
export async function processEarlySwapAfterFailedClose({ handle, result, log = () => {}, notify = null, context = "", maxImpactPct = 5, escape, txUrl } = {}) {
  try {
    const p = handle?.take?.();
    if (!p) return null;
    const s = await p;
    const hint = handle.hint?.() || {};
    const r = (result && typeof result === "object") ? result : null;
    if (!s.ok) {
      log("executor_warn", `[EXIT_SWAP_EARLY] ${context}: the close did not report success, and its early exit swap failed: ${s.error?.message || s.error}`);
      if (r) {
        r.exit_swap_early = true;
        r.auto_swapped = false;
        r.auto_swap_note = `The position account was verified closed on chain before this failure, but the early exit swap of its base token failed (${s.error?.message || s.error}); the base token may still be in the wallet. Do NOT call close_position for it again.`;
      }
      return s;
    }
    const v = s.value || {};
    const { outRaw } = swapSolReceivedRaw(v.result);
    log("executor_warn", `[EXIT_SWAP_EARLY] ${context}: the close did not report success, but its exit swap had started after the landing — swapped=${v.swapped === true}${v.skipped_high_impact ? " (held by the impact guard)" : ""}${v.result?.tx ? ` tx ${v.result.tx}` : ""}; no record to amend`);
    if (r) {
      r.exit_swap_early = true;
      if (v.remainder_above_ceiling) r.exit_remainder_unsold = v.remainder_above_ceiling;
      if (!v.swapped && !v.skipped_high_impact) {
        r.auto_swapped = false;
        r.auto_swap_note = "The position account was verified closed on chain before the close reported this failure, but its base token was NOT sold (the exit swap found nothing to sell or every attempt failed); any remainder stays in the wallet for the dust sweeper. Do NOT call close_position for it again.";
      }
      if (v.skipped_high_impact) {
        r.auto_swapped = false;
        r.auto_swap_note = `Auto-swap intentionally SKIPPED: quoted price impact ${Number(v.impact_pct).toFixed(1)}% exceeds the ${maxImpactPct}% cap. The base token is held for a better exit (dust sweeper re-quotes later). Do NOT call swap_token now. The position account was verified closed on chain before the close reported this failure — do NOT call close_position for it again.`;
      }
      if (v.swapped) {
        r.auto_swapped = true;
        r.auto_swap_note = `The position was closed on chain and its base token already auto-swapped back to SOL (${v.token?.symbol || hint.base_mint?.slice?.(0, 8) || "base"} → SOL) although the close's bookkeeping failed (no performance record). Do NOT call close_position or swap_token for it again.`;
        if (outRaw) r.sol_received = outRaw;
      }
    }
    if (v.swapped && typeof notify === "function") {
      const solReceived = outRaw ? Number(outRaw) / 1e9 : null;
      try {
        await notify(earlySwapAfterFailedCloseMessage({
          pair: hint.pool_name, symbol: v.token?.symbol, solReceived, tx: v.result?.tx, escape, txUrl,
        }));
      } catch (e) {
        log("telegram_error", `[EXIT_SWAP_EARLY] notice failed: ${e?.message || e}`);
      }
    }
    return s;
  } catch (e) {
    log("executor_warn", `[EXIT_SWAP_EARLY] ${context}: processing the early exit swap after a failed close failed: ${e?.message || e}`);
    return null;
  }
}
