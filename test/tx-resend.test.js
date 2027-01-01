// Efficiency review S1 (2026-12-01): a close transaction is signed once and the SAME signed bytes
// are sent again until it is confirmed or expired. The property that matters: one signature per
// attempt, a new signature only after a PROVEN expiry, never after an unknown outcome.
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import bs58 from "bs58";
import { Keypair, SystemProgram, Transaction, VersionedTransaction, TransactionMessage, SendTransactionError, TransactionExpiredBlockheightExceededError } from "@solana/web3.js";

if (!process.env.MERIDIAN_DATA_DIR) process.env.MERIDIAN_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "meridian-test-"));

const {
  sendSignedWithResend, closeResendSettings, resendApplies, TransactionOutcomeUnknownError,
  RESEND_INTERVAL_DEFAULT_MS, RESEND_INTERVAL_MIN_MS, RESEND_INTERVAL_MAX_MS, RESEND_TIMING,
} = await import("../tx-resend.js");

const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const read = (rel) => fs.readFileSync(path.join(REPO, rel), "utf8");

const payer = Keypair.generate();
const newBlockhash = () => Keypair.generate().publicKey.toBase58();
function transferTx(lamports = 1) {
  const tx = new Transaction().add(SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: Keypair.generate().publicKey, lamports }));
  tx.feePayer = payer.publicKey;
  return tx;
}
// The caller's retry test in tools/dlmm.js sendAndConfirmWithRetryInner (pinned against the source below).
const callerWouldRetry = (e) => e.name !== "TransactionOutcomeUnknownError" && (e.name === "TransactionExpiredBlockheightExceededError"
  || !!e.message?.includes("Blockhash not found") || !!e.message?.includes("block height exceeded"));

/**
 * A scripted connection on a virtual clock. `statusAt(t, sig)` and `heightAt(t)` say what the
 * chain shows at virtual time t; `onSend(t, n, opts)` may throw or return a promise.
 */
function fakeConn({ lastValid = 1000, statusAt = () => null, heightAt = () => 0, onSend = null, statusError = null, heightError = null,
  statusSlotAt = null, epochSlotAt = null } = {}) {
  const slotOf = (t) => 5_000_000 + Math.floor(t / 200);
  const c = {
    commitment: "confirmed",
    clock: 0,
    sends: [],
    statusReads: 0,
    statusConfigs: [],
    heightReads: 0,
    blockhash: newBlockhash(),
    slotOf,
    async getLatestBlockhash(commitment) { c.blockhashCommitment = commitment; return { blockhash: c.blockhash, lastValidBlockHeight: lastValid }; },
    sendRawTransaction(raw, opts) {
      const n = c.sends.length;
      c.sends.push({ at: c.clock, raw: Buffer.from(raw), opts });
      const sig = bs58.encode(Transaction.from(raw).signature);
      const out = onSend ? onSend(c.clock, n, opts, sig) : undefined;
      return Promise.resolve(out).then(() => sig);
    },
    async getSignatureStatuses([sig], config) {
      c.statusReads++;
      c.statusConfigs.push(config);
      if (statusError && statusError(c.clock, c.statusReads)) throw new Error("status read failed: 503 https://rpc.example/?api-key=SECRET");
      return { context: { slot: statusSlotAt ? statusSlotAt(c.clock) : slotOf(c.clock) }, value: [statusAt(c.clock, sig)] };
    },
    async getEpochInfo() {
      c.heightReads++;
      if (heightError && heightError(c.clock)) throw new Error("height read failed");
      return { absoluteSlot: epochSlotAt ? epochSlotAt(c.clock) : slotOf(c.clock), blockHeight: heightAt(c.clock) };
    },
  };
  c.sleep = async (ms) => { c.clock += ms; };
  c.now = () => c.clock;
  return c;
}
const errorLogs = new WeakMap(); // the log lines of a run that threw (web3.js errors have a read-only `logs`)
const run = (conn, tx, extra = {}) => {
  const logs = [];
  return sendSignedWithResend(conn, tx, [payer], { label: "close:test", sleep: conn.sleep, now: conn.now, log: (m) => logs.push(m), ...extra })
    .then((r) => ({ ...r, logs }), (e) => { errorLogs.set(e, logs); throw e; });
};
// What web3.js throws when the NODE answers a send with an error (preflight included).
const nodeError = (message) => new SendTransactionError({ action: "simulate", signature: "", transactionMessage: message, logs: [] });
const blockhashNotFound = () => nodeError("Transaction simulation failed: Blockhash not found");
const confirmed = (slot = 77) => ({ slot, confirmations: 1, err: null, confirmationStatus: "confirmed" });

test("settings: on only by a literal true; interval default 1100 ms, clamped 250–5000", () => {
  assert.deepEqual(closeResendSettings(undefined), { enabled: false, intervalMs: 1100 });
  assert.deepEqual(closeResendSettings({}), { enabled: false, intervalMs: RESEND_INTERVAL_DEFAULT_MS });
  for (const v of ["true", 1, "on", null, undefined, {}]) assert.equal(closeResendSettings({ closeResendEnabled: v }).enabled, false, String(v));
  assert.equal(closeResendSettings({ closeResendEnabled: true }).enabled, true);
  assert.equal(closeResendSettings({ closeResendIntervalMs: 500 }).intervalMs, 500);
  assert.equal(closeResendSettings({ closeResendIntervalMs: "750" }).intervalMs, 750);
  assert.equal(closeResendSettings({ closeResendIntervalMs: 1 }).intervalMs, RESEND_INTERVAL_MIN_MS);
  assert.equal(closeResendSettings({ closeResendIntervalMs: 1e9 }).intervalMs, RESEND_INTERVAL_MAX_MS);
  for (const v of [0, -5, NaN, "x", null, Infinity]) assert.equal(closeResendSettings({ closeResendIntervalMs: v }).intervalMs, 1100, String(v));
});

test("resendApplies: exit urgency, legacy transaction, no durable nonce, and the key on", () => {
  const on = { enabled: true, intervalMs: 1100 };
  const tx = transferTx();
  assert.equal(resendApplies(tx, "exit", on), true);
  assert.equal(resendApplies(tx, "normal", on), false);
  assert.equal(resendApplies(tx, "exit", { enabled: false, intervalMs: 1100 }), false);
  assert.equal(resendApplies(tx, "exit", null), false);
  const nonce = transferTx(); nonce.nonceInfo = { nonce: newBlockhash(), nonceInstruction: {} };
  assert.equal(resendApplies(nonce, "exit", on), false);
  const v0 = new VersionedTransaction(new TransactionMessage({ payerKey: payer.publicKey, recentBlockhash: newBlockhash(), instructions: [] }).compileToV0Message());
  assert.equal(resendApplies(v0, "exit", on), false);
  assert.equal(resendApplies({}, "exit", on), false);
});

test("lands on a later send: one signature, identical bytes every time, first send as today, re-sends bare, at the interval", async () => {
  const conn = fakeConn({ statusAt: (t) => (t >= 3000 ? confirmed(4242) : null) });
  const tx = transferTx();
  const r = await run(conn, tx);

  assert.equal(conn.blockhashCommitment, "confirmed");
  assert.equal(tx.recentBlockhash, conn.blockhash, "a fresh blockhash, not web3.js's cached one");
  assert.equal(tx.lastValidBlockHeight, 1000);
  assert.ok(tx.verifySignatures(), "signed with that blockhash");
  assert.equal(r.signature, bs58.encode(tx.signature));
  assert.equal(r.slot, 4242);

  // First send: preflight on, the node's own retries on (no maxRetries) — as web3.js sends today.
  assert.deepEqual(conn.sends[0].opts, { skipPreflight: false, preflightCommitment: "confirmed" });
  assert.equal(conn.sends[0].at, 0);
  // Re-sends: same bytes, no preflight, no node retries.
  assert.ok(conn.sends.length >= 3);
  for (const s of conn.sends.slice(1)) {
    assert.deepEqual(s.opts, { skipPreflight: true, maxRetries: 0 });
    assert.ok(s.raw.equals(conn.sends[0].raw), "byte-identical");
  }
  const gaps = conn.sends.slice(1).map((s, i) => s.at - conn.sends[i].at);
  assert.ok(gaps.every((g) => g >= RESEND_INTERVAL_DEFAULT_MS), `never faster than the interval: ${gaps}`);
  assert.deepEqual(conn.sends.map((s) => s.at), [0, 1200, 2400], "status every 400 ms, a send at the first read 1100 ms after the last send");
  assert.equal(r.sends, conn.sends.length);
  assert.equal(r.ms, 3200);
  assert.match(r.logs.at(-1), /^close:test: confirmed in 3200 ms after 3 send\(s\), 8 status read\(s\) \(slot 4242\)$/);
});

test("lands at once: one send, no re-send", async () => {
  const conn = fakeConn({ statusAt: () => confirmed() });
  const r = await run(conn, transferTx());
  assert.equal(conn.sends.length, 1);
  assert.equal(r.sends, 1);
  assert.equal(r.ms, RESEND_TIMING.pollIntervalMs);
  assert.equal(conn.heightReads, 0);
});

test("a custom interval is honoured; 'processed' stops re-sending but is not the end", async () => {
  const conn = fakeConn({ statusAt: (t) => (t >= 2000 ? confirmed() : t >= 1200 ? { slot: 5, err: null, confirmationStatus: "processed" } : null) });
  const r = await run(conn, transferTx(), { resendIntervalMs: 400 });
  assert.deepEqual(conn.sends.map((s) => s.at), [0, 400, 800], "no send once the node shows it in a block");
  assert.equal(r.ms, 2000);
});

test("the first send's error goes to the caller unchanged: nothing is polled, nothing is re-sent", async () => {
  const boom = new SendTransactionError({ action: "simulate", signature: "", transactionMessage: "Transaction simulation failed: custom program error: 0x17c3", logs: ["Program log: x"] });
  const conn = fakeConn({ onSend: () => { throw boom; } });
  await assert.rejects(() => run(conn, transferTx()), (e) => e === boom);
  assert.equal(conn.sends.length, 1);
  assert.equal(conn.statusReads, 0);
  assert.equal(conn.clock, 0);
  // A preflight "Blockhash not found" (the node is behind our blockhash): the SAME bytes three
  // more times with preflight, one send interval apart. If the node still refuses, the error is NOT handed to
  // the caller (who would sign again): the bytes go out without preflight and the status decides.
  const stale = fakeConn({
    statusAt: (t) => (t >= 6000 ? confirmed() : null),
    onSend: (_t, _n, opts) => { if (!opts.skipPreflight) throw blockhashNotFound(); },
  });
  const viaLoop = await run(stale, transferTx());
  assert.deepEqual(stale.sends.slice(0, 4).map((x) => x.at), [0, 1100, 2200, 3300], "never faster than the send limit");
  assert.ok(stale.sends.slice(0, 4).every((x) => x.opts.skipPreflight === false));
  assert.ok(stale.sends.length > 4 && stale.sends.slice(4).every((x) => x.opts.skipPreflight === true && x.opts.maxRetries === 0));
  assert.ok(stale.sends[4].at - stale.sends[3].at >= RESEND_INTERVAL_DEFAULT_MS);
  assert.ok(stale.sends.every((x) => x.raw.equals(stale.sends[0].raw)));
  assert.match(viaLoop.logs.join("\n"), /the node still does not know the blockhash after 4 tries — sending without preflight and reading the status/);
  // The first try's other errors are untouched, also when their text has a retry phrase (as today).
  const first = fakeConn({ onSend: () => { throw new Error("block height exceeded"); } });
  await assert.rejects(() => run(first, transferTx()), (e) => callerWouldRetry(e));
  assert.equal(first.sends.length, 1);
  // …and when the node catches up on the second try, the close goes on with the one signature.
  const catchesUp = fakeConn({ statusAt: (t) => (t >= 1500 ? confirmed() : null), onSend: (_t, n) => { if (n === 0) throw blockhashNotFound(); } });
  const r = await run(catchesUp, transferTx());
  assert.match(r.logs[0], /first send refused \(blockhash not known to the node yet\) — same bytes again, try 1\/3/);
  assert.equal(new Set(catchesUp.sends.map((x) => bs58.encode(Transaction.from(x.raw).signature))).size, 1);
});

test("landed with an error: the web3.js error, and the caller does not retry it", async () => {
  const failed = { slot: 9, err: { InstructionError: [0, { Custom: 6083 }] }, confirmationStatus: "confirmed" };
  const conn = fakeConn({ statusAt: (t) => (t >= 800 ? failed : null) });
  const tx = transferTx();
  await assert.rejects(() => run(conn, tx), (e) => {
    assert.ok(e instanceof SendTransactionError);
    assert.match(e.message, /Status: \(\{"slot":9,"err":\{"InstructionError":\[0,\{"Custom":6083\}\]\},"confirmationStatus":"confirmed"\}\)/);
    assert.equal(callerWouldRetry(e), false);
    return true;
  });
  // An error status that is only "processed" is not final.
  const soft = fakeConn({ statusAt: (t) => (t >= 1600 ? confirmed() : t >= 400 ? { slot: 9, err: { x: 1 }, confirmationStatus: "processed" } : null) });
  assert.equal((await run(soft, transferTx())).ms, 1600);
});

test("proven expiry: block height past the last valid one and still nothing on chain → the web3.js expiry error, with the signature", async () => {
  const conn = fakeConn({ lastValid: 1000, heightAt: (t) => (t >= 6000 ? 1001 : 990) });
  const tx = transferTx();
  await assert.rejects(() => run(conn, tx), (e) => {
    assert.ok(e instanceof TransactionExpiredBlockheightExceededError);
    assert.equal(e.signature, bs58.encode(tx.signature));
    assert.equal(callerWouldRetry(e), true, "the caller's loop re-signs only on this");
    assert.match(errorLogs.get(e).at(-1), /^close:test: expired after \d+ ms, \d+ send\(s\), \d+ status read\(s\) — not seen on chain$/);
    return true;
  });
  assert.ok(conn.sends.length >= 5, "it kept sending until the expiry");
  assert.ok(conn.sends.every((s) => s.raw.equals(conn.sends[0].raw)));
  // Exactly at the last valid height is NOT expired.
  const edge = fakeConn({ lastValid: 1000, heightAt: () => 1000, statusAt: (t) => (t >= 9000 ? confirmed() : null) });
  assert.equal((await run(edge, transferTx())).ms, 9200);
});

test("included in the last valid block: the read after the expiry finds it → success, no expiry error", async () => {
  const conn = fakeConn({ lastValid: 1000, heightAt: (t) => (t >= 2000 ? 1001 : 999), statusAt: (t) => (t >= 2300 ? confirmed(55) : null) });
  const r = await run(conn, transferTx());
  assert.equal(r.slot, 55);
  // …and a failure found there is the failure, not an expiry.
  const bad = fakeConn({ lastValid: 1000, heightAt: (t) => (t >= 2000 ? 1001 : 999), statusAt: (t) => (t >= 2300 ? { slot: 1, err: "AccountNotFound", confirmationStatus: "finalized" } : null) });
  await assert.rejects(() => run(bad, transferTx()), (e) => e instanceof SendTransactionError && !callerWouldRetry(e));
});

test("expiry that cannot be proven is 'outcome unknown' and is never retried with a new signature", async () => {
  // (a) the status read after the expiry fails
  const a = fakeConn({ lastValid: 1000, heightAt: (t) => (t >= 2000 ? 1001 : 999), statusError: (t) => t >= 2400 });
  const txA = transferTx();
  await assert.rejects(() => run(a, txA), (e) => {
    assert.ok(e instanceof TransactionOutcomeUnknownError);
    assert.equal(e.name, "TransactionOutcomeUnknownError");
    assert.equal(e.signature, bs58.encode(txA.signature));
    assert.equal(callerWouldRetry(e), false);
    assert.doesNotMatch(e.message, /SECRET|https?:/, "no endpoint in the message");
    return true;
  });
  // (b) the status after the expiry is "processed" — in a block, not yet confirmed
  const b = fakeConn({ lastValid: 1000, heightAt: (t) => (t >= 2000 ? 1001 : 999), statusAt: (t) => (t >= 2300 ? { slot: 3, err: null, confirmationStatus: "processed" } : null) });
  await assert.rejects(() => run(b, transferTx()), (e) => e instanceof TransactionOutcomeUnknownError && !callerWouldRetry(e));
  // (c) the block height cannot be read at all: 90 s, then unknown — it kept sending meanwhile
  const c = fakeConn({ heightError: () => true });
  await assert.rejects(() => run(c, transferTx()), (e) => {
    assert.ok(e instanceof TransactionOutcomeUnknownError);
    assert.match(e.message, /not confirmed after 60 s and its expiry could not be established/);
    assert.equal(callerWouldRetry(e), false);
    return true;
  });
  assert.ok(c.clock >= RESEND_TIMING.maxWaitMs && c.clock < RESEND_TIMING.maxWaitMs + 1000);
  assert.ok(c.sends.length > 40);
  // (d) neither status nor height readable
  const d = fakeConn({ heightError: () => true, statusError: () => true });
  await assert.rejects(() => run(d, transferTx()), (e) => e instanceof TransactionOutcomeUnknownError && /last status read: status read failed: 503 <url>/.test(e.message));
  for (const msg of ["Blockhash not found", "block height exceeded"]) {
    assert.doesNotMatch(new TransactionOutcomeUnknownError("sig", "x").message, new RegExp(msg));
    // …not even when the text of an RPC answer carries the phrase.
    const fromRpc = new TransactionOutcomeUnknownError("sig", `the last status read failed (${msg}: node says so, see wss://rpc.example/?api-key=SECRET)`);
    assert.doesNotMatch(fromRpc.message, new RegExp(msg, "i"));
    assert.doesNotMatch(fromRpc.message, /SECRET|wss:/);
    assert.equal(callerWouldRetry(fromRpc), false);
  }
});

test("refused re-sends (rate limit) are counted and do not stop the confirmation", async () => {
  const conn = fakeConn({
    statusAt: (t) => (t >= 4000 ? confirmed() : null),
    onSend: (_t, n) => { if (n > 0) throw new Error("429 Too Many Requests: https://rpc.example/?api-key=SECRET"); },
  });
  const r = await run(conn, transferTx());
  assert.equal(r.resendErrors, r.sends - 1);
  assert.ok(r.resendErrors >= 2);
  assert.match(r.logs.at(-1), /re-send\(s\) refused \(last: 429 Too Many Requests: <url>\)/);
  assert.doesNotMatch(r.logs.join("\n"), /SECRET/);
});

test("a re-send that never answers does not stop the status reads, and no second one is started meanwhile", async () => {
  const conn = fakeConn({
    statusAt: (t) => (t >= 6000 ? confirmed() : null),
    onSend: (_t, n) => (n > 0 ? new Promise(() => {}) : undefined),
  });
  const r = await run(conn, transferTx(), { timing: { callTimeoutMs: 60_000 } });
  assert.equal(conn.sends.length, 2, "the first send and one stalled re-send");
  // With a short timeout a stalled re-send is given up and another may start — but never more
  // than three unanswered ones at a time.
  const many = fakeConn({ statusAt: (t) => (t >= 30_000 ? confirmed() : null), onSend: (_t, n) => (n > 0 ? new Promise(() => {}) : undefined) });
  const realSleepy = async (ms) => { many.clock += ms; await new Promise((res) => setTimeout(res, 3)); };
  await sendSignedWithResend(many, transferTx(), [payer], { sleep: realSleepy, now: many.now, timing: { callTimeoutMs: 1 } });
  assert.equal(many.sends.length, 1 + RESEND_TIMING.maxOutstandingResends);
  assert.equal(r.ms, 6000);
  assert.equal(conn.statusReads, 15);
});

test("a status read that hangs is given up after the timeout and the loop goes on", async () => {
  let hang = true;
  const conn = fakeConn({ statusAt: () => confirmed() });
  const real = conn.getSignatureStatuses;
  conn.getSignatureStatuses = (a) => (hang ? (hang = false, new Promise(() => {})) : real(a));
  const r = await run(conn, transferTx(), { timing: { callTimeoutMs: 30 } });
  assert.equal(r.ms, 2 * RESEND_TIMING.pollIntervalMs);
});

test("property: backends that disagree — one signature per call, and 'expired' is only ever thrown for a transaction that did not execute", async () => {
  // A chain on the virtual clock, read through three backends: one current, one up to 300 ms
  // behind, one up to 6 s behind. Every read is answered by a random one, at ITS view of the
  // chain (its slot, its height, the transactions it has seen). A send that arrives while the
  // blockhash is valid may be included up to 800 ms later (once per signature).
  let seed = 20261201;
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; };
  let executedThenExpiredError = 0, landed = 0, expired = 0, unknown = 0, landedButUnknown = 0;
  for (let i = 0; i < 400; i++) {
    const lastValid = 1000;
    const startHeight = 1000 - Math.floor(rnd() * 150);            // 0–30 s of validity left
    const heightAt = (t) => startHeight + Math.floor(t / 200);
    const pInclude = [0, 0.05, 0.3, 1][Math.floor(rnd() * 4)];
    const lags = [0, Math.floor(rnd() * 300), Math.floor(rnd() * 6000)];
    const view = () => lags[Math.floor(rnd() * lags.length)];
    const flakyStatus = rnd() < 0.2, flakyHeight = rnd() < 0.2, rateLimited = rnd() < 0.3;
    const executed = new Map(); // signature → time it was included
    const conn = fakeConn({
      lastValid,
      onSend: (t, n, _o, sig) => {
        if (n > 0 && rateLimited && rnd() < 0.5) throw new Error("429 Too Many Requests");
        const at = t + Math.floor(rnd() * 800);
        if (heightAt(at) <= lastValid && !executed.has(sig) && rnd() < pInclude) executed.set(sig, at);
      },
    });
    conn.getSignatureStatuses = async ([sig]) => {
      conn.statusReads++;
      if (flakyStatus && rnd() < 0.3) throw new Error("status read failed");
      const seen = conn.clock - view();
      return { context: { slot: conn.slotOf(seen) }, value: [executed.has(sig) && executed.get(sig) <= seen ? confirmed() : null] };
    };
    conn.getEpochInfo = async () => {
      if (flakyHeight && rnd() < 0.5) throw new Error("height read failed");
      const seen = conn.clock - view();
      return { absoluteSlot: conn.slotOf(seen), blockHeight: heightAt(seen) };
    };
    const tx = transferTx();
    let outcome;
    try { await run(conn, tx); outcome = "landed"; } catch (e) {
      outcome = e instanceof TransactionExpiredBlockheightExceededError ? "expired" : e instanceof TransactionOutcomeUnknownError ? "unknown" : "other";
    }
    const sig = bs58.encode(tx.signature);
    const sigs = new Set(conn.sends.map((x) => bs58.encode(Transaction.from(x.raw).signature)));
    assert.deepEqual([...sigs], [sig], `run ${i}: every send carried the one signature`);
    assert.ok(executed.size <= 1, `run ${i}: executed at most once`);
    assert.notEqual(outcome, "other", `run ${i}`);
    if (outcome === "landed") { landed++; assert.ok(executed.has(sig), `run ${i}: reported landed, so it executed`); }
    if (outcome === "expired") { expired++; if (executed.has(sig)) executedThenExpiredError++; }
    if (outcome === "unknown") { unknown++; if (executed.has(sig)) landedButUnknown++; }
  }
  assert.equal(executedThenExpiredError, 0, "never 'expired' (the retryable error) for a transaction that executed");
  assert.ok(landed > 50 && expired > 10, `both outcomes exercised: landed ${landed}, expired ${expired}, unknown ${unknown} (${landedButUnknown} of them had executed)`);
});

test("back to back on one connection: the next transaction's first send waits out the interval after the previous one's last send", async () => {
  const order = [];
  const conn = fakeConn({ statusAt: (t, sig) => { if (!order.includes(sig)) order.push(sig); return t >= (order.indexOf(sig) === 0 ? 1600 : 2700) ? confirmed() : null; } });
  await run(conn, transferTx());                       // sends at 0 and 1200, confirmed at 1600
  assert.deepEqual(conn.sends.map((x) => x.at), [0, 1200]);
  assert.equal(conn.clock, 1600);
  const second = await run(conn, transferTx());        // 400 ms after the re-send: waits 700 ms more
  assert.deepEqual(conn.sends.map((x) => x.at), [0, 1200, 2300]);
  assert.equal(conn.sends[2].opts.skipPreflight, false, "it is the second transaction's first send");
  assert.equal(second.sends, 1);
  // Another connection is not held back by this one.
  const other = fakeConn({ statusAt: () => confirmed() });
  other.clock = conn.clock;
  await run(other, transferTx());
  assert.equal(other.sends[0].at, conn.clock);
});

test("a rate-limited first send: the same bytes again after the interval; four HTTP 429 refusals (each possibly broadcast) reach the caller as an unknown outcome, which it does not retry", async () => {
  const once = fakeConn({ statusAt: (t) => (t >= 1500 ? confirmed() : null), onSend: (_t, n) => { if (n === 0) throw new Error('429 Too Many Requests: {"jsonrpc":"2.0","error":{"code":-32429}}'); } });
  const r = await run(once, transferTx());
  assert.deepEqual(once.sends.map((x) => x.at), [0, 1100]);
  assert.ok(once.sends[1].raw.equals(once.sends[0].raw));
  assert.deepEqual(once.sends[1].opts, { skipPreflight: false, preflightCommitment: "confirmed" }, "still a first send: preflight on");
  assert.match(r.logs[0], /first send refused \(rate limit\) — same bytes again, try 1\/3/);
  const always = fakeConn({ onSend: () => { throw new Error("429 Too Many Requests: slow down"); } });
  const refusedTx = transferTx();
  await assert.rejects(() => run(always, refusedTx), (e) => {
    assert.ok(e instanceof TransactionOutcomeUnknownError);
    assert.match(e.message, /429 Too Many Requests: slow down/, "the original message is embedded");
    assert.match(e.message, /refused 4 times and an earlier try may have been broadcast/);
    assert.equal(e.signature, bs58.encode(refusedTx.signature));
    assert.equal(callerWouldRetry(e), false);
    return true;
  });
  assert.equal(always.sends.length, 4);
  assert.equal(always.statusReads, 0);
  // A simulation failure that merely contains the digits is not a rate limit.
  const sim = fakeConn({ onSend: () => { throw new Error("Transaction simulation failed: custom program error: 0x429"); } });
  await assert.rejects(() => run(sim, transferTx()));
  assert.equal(sim.sends.length, 1);
});

test("expiry seen by a node that is ahead, status answered by a node that is behind: unknown, not expired — until a node at or past the expiry slot answers", async () => {
  // The status backend is 20 s (100 slots) behind for good — longer than the 12 s the last reads
  // go on — so it never reaches the expiry slot: its "nothing" proves nothing.
  const behind = fakeConn({ lastValid: 1000, heightAt: (t) => (t >= 2000 ? 1001 : 999) });
  const slotOf = behind.slotOf;
  const lagging = fakeConn({ lastValid: 1000, heightAt: (t) => (t >= 2000 ? 1001 : 999), statusSlotAt: (t) => slotOf(t) - 100 });
  await assert.rejects(() => run(lagging, transferTx()), (e) => {
    assert.ok(e instanceof TransactionOutcomeUnknownError);
    assert.match(e.message, /its blockhash expired and no status read was answered at or after the expiry slot/);
    assert.equal(callerWouldRetry(e), false);
    return true;
  });
  const finals = lagging.statusConfigs.filter((c) => c?.searchTransactionHistory === true);
  assert.equal(finals.length, RESEND_TIMING.expiryMaxMs / RESEND_TIMING.expiryGraceMs, "last reads for 12 s, each searching the history");
  assert.ok(lagging.statusConfigs.slice(0, -finals.length).every((c) => c === undefined));
  // A backend only 4 s behind reaches the expiry slot inside the window: from then on its
  // "nothing" is proof (it has seen every block the transaction could be in).
  const slow = fakeConn({ lastValid: 1000, heightAt: (t) => (t >= 2000 ? 1001 : 999), statusSlotAt: (t) => slotOf(t) - 20 });
  await assert.rejects(() => run(slow, transferTx()), (e) => e instanceof TransactionExpiredBlockheightExceededError);
  assert.ok(slow.clock >= 6000, "not before the lagging node had reached the expiry slot");
  // The backend catches up on the third last read: now "nothing" is proof, and it is the expiry error.
  let finalReads = 0;
  const catchesUp = fakeConn({ lastValid: 1000, heightAt: (t) => (t >= 2000 ? 1001 : 999) });
  const inner = catchesUp.getSignatureStatuses;
  catchesUp.getSignatureStatuses = async (sigs, config) => {
    const res = await inner(sigs, config);
    if (config?.searchTransactionHistory && ++finalReads < 3) res.context.slot -= 50;
    return res;
  };
  await assert.rejects(() => run(catchesUp, transferTx()), (e) => e instanceof TransactionExpiredBlockheightExceededError);
  assert.equal(finalReads, 4, "two lagging answers, then the TWO answers at or past the expiry slot that the proof needs");
  // One such answer is not enough: the node falls behind again and never returns.
  let reads = 0;
  const once = fakeConn({ lastValid: 1000, heightAt: (t) => (t >= 2000 ? 1001 : 999) });
  const innerOnce = once.getSignatureStatuses;
  once.getSignatureStatuses = async (sigs, config) => {
    const res = await innerOnce(sigs, config);
    if (config?.searchTransactionHistory && ++reads > 1) res.context.slot -= 100; // 20 s behind: never back inside the window
    return res;
  };
  await assert.rejects(() => run(once, transferTx()), (e) => e instanceof TransactionOutcomeUnknownError && /only one status read confirmed it was not on chain/.test(e.message));
  // An answer without a slot, or an expiry without one, is never proof.
  const noSlot = fakeConn({ lastValid: 1000, heightAt: (t) => (t >= 2000 ? 1001 : 999), statusSlotAt: () => undefined });
  await assert.rejects(() => run(noSlot, transferTx()), (e) => e instanceof TransactionOutcomeUnknownError);
  const noEpochSlot = fakeConn({ lastValid: 1000, heightAt: (t) => (t >= 2000 ? 1001 : 999), epochSlotAt: () => undefined });
  await assert.rejects(() => run(noEpochSlot, transferTx()), (e) => e instanceof TransactionOutcomeUnknownError);
});

test("a transaction that was seen once and is gone at expiry is 'unknown', never 'expired'", async () => {
  const conn = fakeConn({
    lastValid: 1000, heightAt: (t) => (t >= 2000 ? 1001 : 999),
    statusAt: (t) => (t >= 800 && t < 1200 ? { slot: 4, err: null, confirmationStatus: "processed" } : null),
  });
  await assert.rejects(() => run(conn, transferTx()), (e) => {
    assert.ok(e instanceof TransactionOutcomeUnknownError);
    assert.match(e.message, /no longer visible, but an earlier status read had shown it/);
    return true;
  });
});

test("a status without confirmationStatus (old node) counts as landed only when it is rooted", async () => {
  const rooted = fakeConn({ statusAt: () => ({ slot: 12, confirmations: null, err: null }) });
  assert.equal((await run(rooted, transferTx())).slot, 12);
  const counting = fakeConn({ statusAt: (t) => (t >= 1200 ? confirmed() : { slot: 12, confirmations: 3, err: null }) });
  assert.equal((await run(counting, transferTx())).ms, 1200);
});

test("M1: a rate-limited first try that WAS broadcast, then 'Blockhash not found' from a lagging node — no retryable error, the status loop decides", async () => {
  // Try 0: the proxy answers 429 although the node took the transaction. Tries 1–3: a node behind
  // our blockhash refuses in preflight. The old code path would hand "Blockhash not found" to the
  // caller, who signs again while try 0 can still land. Here the transaction is simply found.
  const landsAt = 4000;
  const conn = fakeConn({
    statusAt: (t) => (t >= landsAt ? confirmed(31) : null),
    onSend: (_t, n, opts) => {
      if (n === 0) throw new Error("429 Too Many Requests: slow down");
      if (!opts.skipPreflight) throw blockhashNotFound();
    },
  });
  const tx = transferTx();
  const r = await run(conn, tx);
  assert.equal(r.slot, 31);
  assert.equal(r.signature, bs58.encode(tx.signature));
  assert.equal(new Set(conn.sends.map((x) => bs58.encode(Transaction.from(x.raw).signature))).size, 1);
  // …and if it never lands, the outcome is the PROVEN expiry (with the signature), not a bare preflight error.
  const never = fakeConn({
    lastValid: 1000, heightAt: (t) => (t >= 8000 ? 1001 : 999),
    onSend: (_t, n, opts) => {
      if (n === 0) throw new Error("429 Too Many Requests: slow down");
      if (!opts.skipPreflight) throw blockhashNotFound();
    },
  });
  const tx2 = transferTx();
  await assert.rejects(() => run(never, tx2), (e) => e instanceof TransactionExpiredBlockheightExceededError && e.signature === bs58.encode(tx2.signature));
  assert.ok(never.statusReads >= 10, "it was thrown by the status loop, after its proof");
});

test("a retried first send answered 'already processed': the earlier try was broadcast — its status is read, nothing is thrown", async () => {
  const conn = fakeConn({
    statusAt: () => confirmed(44),
    onSend: (_t, n) => {
      if (n === 0) throw new Error("429 Too Many Requests");
      throw nodeError("Transaction simulation failed: This transaction has already been processed");
    },
  });
  const r = await run(conn, transferTx());
  assert.equal(r.slot, 44);
  assert.equal(conn.sends.length, 2);
  assert.match(r.logs.join("\n"), /already processed — an earlier try was broadcast; reading its status/);
  // On the very first try the same text is just the node's answer, unchanged (as today).
  const first = fakeConn({ onSend: () => { throw new Error("This transaction has already been processed"); } });
  await assert.rejects(() => run(first, transferTx()), /already been processed/);
});

test("after a refused try, an error whose text carries a retry phrase never reaches the caller as retryable", async () => {
  // A refused try, then an error the node answered with that is neither a rate limit nor a
  // preflight blockhash refusal but still contains "block height exceeded".
  const conn = fakeConn({ onSend: (_t, n) => { throw n === 0 ? new Error("429 Too Many Requests") : nodeError("node says: block height exceeded for this request"); } });
  await assert.rejects(() => run(conn, transferTx()), (e) => e instanceof TransactionOutcomeUnknownError && !callerWouldRetry(e));
  assert.equal(conn.sends.length, 2);
  // Four rate limits whose body carries the phrase: unknown, not retryable.
  const body = fakeConn({ onSend: () => { throw new Error("429 Too Many Requests: Blockhash not found"); } });
  await assert.rejects(() => run(body, transferTx()), (e) => e instanceof TransactionOutcomeUnknownError && !callerWouldRetry(e));
  // A simulation failure after a refused try (which may have been broadcast) becomes an unknown
  // outcome carrying the simulation text and the signature, so the close's account check runs.
  const sim = fakeConn({ onSend: (_t, n) => { throw n === 0 ? new Error("429 Too Many Requests") : nodeError("Transaction simulation failed: custom program error: 0x1"); } });
  const simTx = transferTx();
  await assert.rejects(() => run(sim, simTx), (e) => {
    assert.ok(e instanceof TransactionOutcomeUnknownError);
    assert.match(e.message, /custom program error: 0x1/);
    assert.match(e.message, /a retried first send failed and an earlier try may have been broadcast/);
    assert.equal(e.signature, bs58.encode(simTx.signature));
    assert.equal(callerWouldRetry(e), false);
    return true;
  });
  assert.equal(sim.sends.length, 2);
  // On the FIRST try the same simulation failure is untouched (no signature: nothing was sent).
  const first = fakeConn({ onSend: () => { throw nodeError("Transaction simulation failed: custom program error: 0x1"); } });
  await assert.rejects(() => run(first, transferTx()), (e) => /custom program error: 0x1/.test(e.message) && !e.signature);
});

test("every earlier try answered by the node (nothing broadcast): a later node-answered error is thrown as it is", async () => {
  // Try 1: the node refuses in preflight ("Blockhash not found"); try 2: a simulation failure.
  // Neither try was broadcast, so the ORIGINAL error object reaches the caller, without a signature.
  let thrown = null;
  const conn = fakeConn({
    onSend: (_t, n) => {
      if (n === 0) throw blockhashNotFound();
      thrown = nodeError("Transaction simulation failed: custom program error: 0x1");
      throw thrown;
    },
  });
  await assert.rejects(() => run(conn, transferTx()), (e) => {
    assert.equal(e, thrown, "the original error object");
    assert.ok(!(e instanceof TransactionOutcomeUnknownError));
    assert.ok(!e.signature, "no signature attached");
    return true;
  });
  assert.equal(conn.sends.length, 2);
});

test("a first send that does not answer, or transport errors after a refused try: nothing is thrown — the status loop decides", async () => {
  // (a) the first request never answers: after the timeout the same bytes go out without preflight.
  const stalled = fakeConn({ statusAt: (t) => (t >= 2000 ? confirmed(5) : null), onSend: (_t, n) => (n === 0 ? new Promise(() => {}) : undefined) });
  const r = await run(stalled, transferTx(), { timing: { firstSendTimeoutMs: 20 } });
  assert.equal(r.slot, 5);
  assert.match(r.logs[0], /the first send did not answer in 20 ms — it may have been broadcast; reading its status/);
  assert.ok(stalled.sends.slice(1).every((x) => x.opts.skipPreflight === true));
  // (b) a rate limit, then "fetch failed" three times: on to the status loop, where it is found.
  const flaky = fakeConn({ statusAt: (t) => (t >= 5000 ? confirmed(6) : null), onSend: (_t, n, opts) => { if (n === 0) throw new Error("429 Too Many Requests"); if (!opts.skipPreflight) throw new TypeError("fetch failed"); } });
  const r2 = await run(flaky, transferTx());
  assert.equal(r2.slot, 6);
  assert.match(r2.logs.join("\n"), /the first send still fails after 4 tries — sending without preflight and reading the status/);
  // (c) "fetch failed" on the very first try is thrown unchanged, as today.
  const down = fakeConn({ onSend: () => { throw new TypeError("fetch failed"); } });
  await assert.rejects(() => run(down, transferTx()), (e) => e instanceof TypeError && e.message === "fetch failed" && !e.signature);
  assert.equal(down.sends.length, 1);
  // (d) a blockhash read that stalls fails the attempt before anything is sent.
  const noHash = fakeConn();
  noHash.getLatestBlockhash = () => new Promise(() => {});
  await assert.rejects(() => run(noHash, transferTx(), { timing: { firstSendTimeoutMs: 20 } }), /getLatestBlockhash timed out after 20 ms/);
  assert.equal(noHash.sends.length, 0);
});

test("at expiry a status that is still 'processed' is read again: confirmed → success; processed to the end → unknown", async () => {
  const settles = fakeConn({
    lastValid: 1000, heightAt: (t) => (t >= 2000 ? 1001 : 999),
    statusAt: (t) => (t >= 5000 ? confirmed(71) : t >= 1800 ? { slot: 70, err: null, confirmationStatus: "processed" } : null),
  });
  assert.equal((await run(settles, transferTx())).slot, 71);
  const stuck = fakeConn({
    lastValid: 1000, heightAt: (t) => (t >= 2000 ? 1001 : 999),
    statusAt: (t) => (t >= 1800 ? { slot: 70, err: null, confirmationStatus: "processed" } : null),
  });
  await assert.rejects(() => run(stuck, transferTx()), (e) => e instanceof TransactionOutcomeUnknownError && /its status was still "processed"/.test(e.message));
});

test("a node that refuses the history search does not turn an expiry into 'unknown': the plain read is used", async () => {
  const conn = fakeConn({ lastValid: 1000, heightAt: (t) => (t >= 2000 ? 1001 : 999) });
  const inner = conn.getSignatureStatuses;
  conn.getSignatureStatuses = async (sigs, config) => {
    if (config?.searchTransactionHistory) { conn.statusReads++; throw new Error("Transaction history is not available from this node"); }
    return inner(sigs, config);
  };
  await assert.rejects(() => run(conn, transferTx()), (e) => e instanceof TransactionExpiredBlockheightExceededError);
});

test("false-expiry telemetry: a transaction reported expired that shows up later is logged loudly, and nothing else happens", async () => {
  let afterExpiry = false;
  const conn = fakeConn({ lastValid: 1000, heightAt: (t) => (t >= 2000 ? 1001 : 999), statusAt: () => (afterExpiry ? confirmed(99) : null) });
  const logs = [];
  await assert.rejects(() => sendSignedWithResend(conn, transferTx(), [payer], { label: "close:test", sleep: conn.sleep, now: conn.now, log: (m) => logs.push(m), timing: { falseExpiryCheckMs: 20 } }),
    (e) => e instanceof TransactionExpiredBlockheightExceededError);
  afterExpiry = true;
  await new Promise((r) => setTimeout(r, 80));
  assert.match(logs.at(-1), /^close:test: FALSE EXPIRY — [1-9A-HJ-NP-Za-km-z]{80,90} was reported expired but is on chain \(confirmed, slot 99\)$/);
  // Quiet when it really is gone, and off at 0.
  const quiet = fakeConn({ lastValid: 1000, heightAt: (t) => (t >= 2000 ? 1001 : 999) });
  const quietLogs = [];
  await assert.rejects(() => sendSignedWithResend(quiet, transferTx(), [payer], { sleep: quiet.sleep, now: quiet.now, log: (m) => quietLogs.push(m), timing: { falseExpiryCheckMs: 20 } }));
  await new Promise((r) => setTimeout(r, 80));
  assert.ok(!quietLogs.some((m) => /FALSE EXPIRY/.test(m)));
});

test("two attempts overlapping on one connection share the send budget", async () => {
  // Attempt B starts while A is still re-sending: every send on the connection, whoever made it,
  // is at least one interval after the previous one.
  const conn = fakeConn({ statusAt: (t) => (t >= 9000 ? confirmed() : null) });
  const a = run(conn, transferTx());
  const b = run(conn, transferTx());
  await Promise.all([a, b]);
  const times = conn.sends.map((x) => x.at).sort((x, y) => x - y);
  const gaps = times.slice(1).map((t, i) => t - times[i]);
  assert.ok(conn.sends.length >= 6);
  assert.ok(gaps.filter((g) => g < RESEND_INTERVAL_DEFAULT_MS).length <= 1, `at most the two first sends are close together: ${gaps}`);
});

// ── The real caller: tools/dlmm.js sendAndConfirmWithRetry (reached through limitOrderCloseAccess().send) ──

const { config } = await import("../config.js");
const { limitOrderCloseAccess, closeLandedDespiteUnknownOutcome } = await import("../tools/dlmm.js");
const sendAndConfirmWithRetry = limitOrderCloseAccess().send;
// The priority-fee read inside the real caller must not reach a real endpoint from a checkout
// that has one configured: an invalid URL makes that read fail locally (fee 0, as with none).
process.env.RPC_URL = "disabled-in-tests";

/** A connection for the real caller on the real clock: web3.js's own path and the re-send path both recorded. */
function liveConn({ landAfterMs = 0, expireAfterMs = null, lateLanding = false, statusFailsAfterExpiry = false } = {}) {
  const t0 = Date.now();
  const c = {
    commitment: "confirmed",
    web3Sends: 0, rawSends: [], blockhashes: [], confirmCalls: 0, statusReads: [],
    landed: new Set(),
    async getLatestBlockhash() { const b = { blockhash: newBlockhash(), lastValidBlockHeight: 1000 }; c.blockhashes.push(b.blockhash); return b; },
    // web3.js sendAndConfirmTransaction → conn.sendTransaction + conn.confirmTransaction
    async sendTransaction(tx, signers) { c.web3Sends++; tx.recentBlockhash = newBlockhash(); tx.lastValidBlockHeight = 1000; tx.sign(...signers); return bs58.encode(tx.signature); },
    async confirmTransaction() { c.confirmCalls++; return { value: { err: null } }; },
    async sendRawTransaction(raw, opts) { const sig = bs58.encode(Transaction.from(raw).signature); c.rawSends.push({ sig, opts, at: Date.now() - t0 }); return sig; },
    slot: () => 7_000_000 + Math.floor((Date.now() - t0) / 200),
    async getSignatureStatuses([sig]) {
      c.statusReads.push(sig);
      const firstSig = c.rawSends[0]?.sig;
      const attemptStart = c.rawSends.find((s) => s.sig === sig)?.at ?? 0;
      const age = Date.now() - t0 - attemptStart;
      if (statusFailsAfterExpiry && expireAfterMs != null && age >= expireAfterMs) throw new Error("status read failed");
      if (expireAfterMs != null && sig === firstSig) {
        // The first attempt never shows up while it is being confirmed; with lateLanding it shows
        // up afterwards (the caller's "did the earlier attempt land" guard must find it).
        if (lateLanding && age >= expireAfterMs + 2500) return { context: { slot: c.slot() }, value: [confirmed(8)] };
        return { context: { slot: c.slot() }, value: [null] };
      }
      return { context: { slot: c.slot() }, value: [age >= landAfterMs ? confirmed(9) : null] };
    },
    async getEpochInfo() {
      const first = c.rawSends[0];
      const onFirst = c.rawSends.every((s) => s.sig === first?.sig);
      const expired = expireAfterMs != null && onFirst && Date.now() - t0 >= expireAfterMs;
      return { absoluteSlot: c.slot(), blockHeight: expired ? 1001 : 900 };
    },
    async getTransaction() { return { meta: { fee: 12_345 } }; },
  };
  return c;
}

test("real caller, key off (default): the web3.js call, no raw send — whatever the label", async () => {
  assert.equal(config.tx.closeResendEnabled, false, "ships off");
  assert.equal(config.tx.closeResendIntervalMs, 1100);
  for (const label of ["close:removeLiquidity", "deploy:initAndAdd"]) {
    const conn = liveConn();
    const out = await sendAndConfirmWithRetry(conn, transferTx(), [payer], label);
    assert.equal(conn.web3Sends, 1, label);
    assert.equal(conn.confirmCalls, 1, label);
    assert.equal(conn.rawSends.length, 0, label);
    assert.equal(out.fee, 12_345);
    assert.match(out.txHash, /^[1-9A-HJ-NP-Za-km-z]{80,90}$/);
  }
});

test("real caller, key on: only close transactions take the re-send path", async (t) => {
  config.tx.closeResendEnabled = true;
  t.after(() => { config.tx.closeResendEnabled = false; });
  const close = liveConn();
  const out = await sendAndConfirmWithRetry(close, transferTx(), [payer], "close:removeLiquidity");
  assert.equal(close.web3Sends, 0);
  assert.equal(close.rawSends.length, 1);
  assert.equal(out.txHash, close.rawSends[0].sig);
  assert.equal(out.fee, 12_345);
  for (const label of ["deploy:initAndAdd", "claim:fees", "rebalance:removeLiquidity"]) {
    const conn = liveConn();
    await sendAndConfirmWithRetry(conn, transferTx(), [payer], label);
    assert.equal(conn.rawSends.length, 0, label);
    assert.equal(conn.web3Sends, 1, label);
  }
});

test("real caller, key on: a proven expiry is re-signed once by the existing loop, after its 'did it land' check", async (t) => {
  config.tx.closeResendEnabled = true;
  t.after(() => { config.tx.closeResendEnabled = false; });
  const conn = liveConn({ expireAfterMs: 1500 });
  const out = await sendAndConfirmWithRetry(conn, transferTx(), [payer], "close:removeLiquidity", 2);
  const sigs = [...new Set(conn.rawSends.map((s) => s.sig))];
  assert.equal(sigs.length, 2, "two attempts, two signatures");
  assert.equal(out.txHash, sigs[1]);
  const firstAttempt = conn.rawSends.filter((s) => s.sig === sigs[0]);
  assert.ok(firstAttempt.length >= 2, "the first attempt was sent more than once with ONE signature");
  // Between the attempts the caller asked for the first signature's status (its guard) before signing again.
  const firstSecondSend = conn.rawSends.findIndex((s) => s.sig === sigs[1]);
  assert.ok(firstSecondSend > 0);
  assert.ok(conn.statusReads.lastIndexOf(sigs[0]) < conn.statusReads.indexOf(sigs[1]));
  assert.ok(conn.blockhashes.length >= 2);
});

test("real caller, key on: an attempt that 'expired' but landed is found by the guard — no second signature", async (t) => {
  config.tx.closeResendEnabled = true;
  t.after(() => { config.tx.closeResendEnabled = false; });
  const conn = liveConn({ expireAfterMs: 1500, lateLanding: true });
  const out = await sendAndConfirmWithRetry(conn, transferTx(), [payer], "close:removeLiquidity", 2);
  const sigs = [...new Set(conn.rawSends.map((s) => s.sig))];
  assert.equal(sigs.length, 1, "nothing was signed again");
  assert.equal(out.txHash, sigs[0]);
});

test("real caller, key on: an unknown outcome is thrown, not retried, and carries the signature for recovery", async (t) => {
  config.tx.closeResendEnabled = true;
  t.after(() => { config.tx.closeResendEnabled = false; });
  const conn = liveConn({ expireAfterMs: 1500, statusFailsAfterExpiry: true });
  await assert.rejects(() => sendAndConfirmWithRetry(conn, transferTx(), [payer], "close:removeLiquidity", 3), (e) => {
    assert.equal(e.name, "TransactionOutcomeUnknownError");
    assert.equal(e.confirmedSignature, conn.rawSends[0].sig);
    return true;
  });
  assert.equal(new Set(conn.rawSends.map((s) => s.sig)).size, 1, "one signature only");
});

test("unknown outcome of the closing transaction: the position account decides — gone means the close landed", async () => {
  const position = Keypair.generate().publicKey;
  const unknown = new TransactionOutcomeUnknownError("SigOfTheClose", "its blockhash expired and the last status read failed (x)");
  const noSleep = { sleep: async () => {} };
  // Gone at the first read.
  let reads = 0;
  const gone = { getAccountInfo: async (key) => { reads++; assert.equal(key, position); return null; } };
  assert.deepEqual(await closeLandedDespiteUnknownOutcome(unknown, gone, position, "close:removeLiquidity", noSleep), { txHash: "SigOfTheClose" });
  assert.equal(reads, 1);
  // Still there on every read: the error stands.
  reads = 0;
  const alive = { getAccountInfo: async () => { reads++; return { lamports: 1 }; } };
  assert.equal(await closeLandedDespiteUnknownOutcome(unknown, alive, position, "close:removeLiquidity", noSleep), null);
  assert.equal(reads, 3);
  // A failing read is not "gone"; a later read that shows it gone is.
  reads = 0;
  const flaky = { getAccountInfo: async () => { if (++reads < 3) throw new Error("fetch failed"); return null; } };
  assert.deepEqual(await closeLandedDespiteUnknownOutcome(unknown, flaky, position, "close:removeLiquidity", noSleep), { txHash: "SigOfTheClose" });
  const dead = { getAccountInfo: async () => { throw new Error("fetch failed"); } };
  assert.equal(await closeLandedDespiteUnknownOutcome(unknown, dead, position, "close:removeLiquidity", noSleep), null);
  // Any other error is none of its business: no read at all.
  const never = { getAccountInfo: async () => { throw new Error("must not be called"); } };
  for (const e of [new Error("Transaction simulation failed"), new TransactionExpiredBlockheightExceededError("sig"), null, undefined]) {
    assert.equal(await closeLandedDespiteUnknownOutcome(e, never, position, "close:removeLiquidity", noSleep), null);
  }
});

test("a first send refused after a possibly-broadcast try reaches the position-account check", async () => {
  // Four HTTP 429s: the error this module throws is an unknown outcome, so closePosition's
  // account read runs — and an account that is gone means the close landed.
  const always = fakeConn({ onSend: () => { throw new Error("429 Too Many Requests: slow down"); } });
  const tx = transferTx();
  let caught = null;
  await assert.rejects(() => run(always, tx), (e) => { caught = e; return e instanceof TransactionOutcomeUnknownError; });
  const signature = bs58.encode(tx.signature);
  assert.equal(caught.signature, signature);
  const position = Keypair.generate().publicKey;
  assert.deepEqual(
    await closeLandedDespiteUnknownOutcome(caught, { getAccountInfo: async () => null }, position, "close:removeLiquidity", { sleep: async () => {} }),
    { txHash: signature },
  );
});

test("wiring: one caller, inside the activity-tracked send loop; the caller's retry test is the one this file assumes", () => {
  const dlmm = read("tools/dlmm.js");
  const inner = dlmm.slice(dlmm.indexOf("async function sendAndConfirmWithRetryInner("), dlmm.indexOf("// ─── Gas Estimation Helpers"));
  assert.match(inner, /const resend = closeResendSettings\(config\.tx\);\n\s+await paceSend\(\);[^\n]*\n\s+let txHash;\n\s+let slot = null;\n\s+if \(resendApplies\(tx, urgency, resend\)\) \{\n\s+const landed = await sendSignedWithResend\(conn, tx, signers, \{ label, resendIntervalMs: resend\.intervalMs, log: \(m\) => log\("tx_resend", m\) \}\);\n\s+txHash = landed\.signature;\n\s+slot = [^\n]*\n\s+\} else \{\n\s+txHash = await sendAndConfirmTransaction\(conn, tx, signers\);\n\s+\}/);
  assert.match(dlmm, /async function sendAndConfirmWithRetry\(conn, tx, signers, label, maxRetries, opts\) \{\n  return withActivity\("dlmm_tx", \(\) => sendAndConfirmWithRetryInner\(conn, tx, signers, label, maxRetries, opts\)\);/);
  assert.match(inner, /const retryable = e\.name !== "TransactionOutcomeUnknownError" && \(\n\s+e\.name === "TransactionExpiredBlockheightExceededError"\n\s+\|\| e\.message\?\.includes\("Blockhash not found"\)\n\s+\|\| e\.message\?\.includes\("block height exceeded"\)\);/);
  // Operator only: not an update_config key.
  assert.doesNotMatch(read("tools/executor.js"), /closeResend/);
  assert.match(inner, /if \(typeof e\?\.signature === "string" && e\.signature\) \{\n\s+lastSig = e\.signature;/);
  // Only the two transactions that close the position account go through the "account decides" wrapper.
  assert.equal((dlmm.match(/await sendCloseTx\(closeConnection, /g) || []).length, 3);
  assert.match(dlmm, /await sendCloseTx\(closeConnection, tx, \[wallet\], "close:dlmmPro", positionPubKey, \{ \.\.\.closeSendOpts, rebuild \}\);/);
  assert.match(dlmm, /await sendCloseTx\(closeConnection, tx, \[wallet\], "close:removeLiquidity", positionPubKey, closeSendOpts\);/);
  assert.match(dlmm, /await sendCloseTx\(closeConnection, closeTx, \[wallet\], "close:emptyAccount", positionPubKey, closeSendOpts\);/);
  assert.match(dlmm, /const landed = await closeLandedDespiteUnknownOutcome\(e, conn, positionPubKey, label\);\n\s+if \(!landed\) throw e;/);
  // No other file calls it.
  const tracked = execFileSync("git", ["ls-files", "*.js", "*.mjs", "*.cjs"], { cwd: REPO, encoding: "utf8" }).split("\n").filter((f) => f && !f.startsWith("test/"));
  const callers = tracked.filter((f) => f !== "tx-resend.js" && /sendSignedWithResend\(/.test(read(f)));
  assert.deepEqual(callers, ["tools/dlmm.js"]);
  assert.equal((dlmm.match(/sendSignedWithResend\(/g) || []).length, 1);
  // Leaf module: nothing of the project, no connection of its own, no environment.
  const mod = read("tx-resend.js");
  assert.deepEqual([...mod.matchAll(/^import .* from "([^"]+)";$/gm)].map((m) => m[1]), ["bs58", "@solana/web3.js"]);
  assert.doesNotMatch(mod, /process\.env|new Connection\(/);
  assert.match(read("config.js"), /closeResendEnabled:\s+u\.closeResendEnabled\s+\?\? false,/);
});
