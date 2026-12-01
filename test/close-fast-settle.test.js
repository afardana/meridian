// Efficiency review S2 (2026-12-01): with closeFastSettle the close does not wait for the fee read
// of a confirmed transaction (accounting only), takes the confirmation slot from the send when it
// knows it, and runs the two reads after the landing together. The gas still reaches every record.
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import bs58 from "bs58";
import { Keypair, SystemProgram, Transaction } from "@solana/web3.js";

if (!process.env.MERIDIAN_DATA_DIR) process.env.MERIDIAN_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "meridian-test-"));

const { config } = await import("../config.js");
const { limitOrderCloseAccess, sumCloseFeesLamports } = await import("../tools/dlmm.js");
const sendAndConfirmWithRetry = limitOrderCloseAccess().send;
process.env.RPC_URL = "disabled-in-tests"; // the priority-fee read fails locally (fee 0), never reaches an endpoint

const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const read = (rel) => fs.readFileSync(path.join(REPO, rel), "utf8");
const payer = Keypair.generate();
const newBlockhash = () => Keypair.generate().publicKey.toBase58();
function transferTx() {
  const tx = new Transaction().add(SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: Keypair.generate().publicKey, lamports: 1 }));
  tx.feePayer = payer.publicKey;
  return tx;
}
/** A connection for both send paths; getTransaction answers after `feeDelayMs`, with nothing on the first `feeMisses` reads. */
function conn({ feeDelayMs = 0, feeMisses = 0, fee = 23_456, feeThrows = false } = {}) {
  const c = {
    commitment: "confirmed",
    feeReads: 0,
    async getLatestBlockhash() { return { blockhash: newBlockhash(), lastValidBlockHeight: 1000 }; },
    async sendTransaction(tx, signers) { tx.recentBlockhash = newBlockhash(); tx.lastValidBlockHeight = 1000; tx.sign(...signers); return bs58.encode(tx.signature); },
    async confirmTransaction() { return { context: { slot: 111 }, value: { err: null } }; },
    async sendRawTransaction(raw) { return bs58.encode(Transaction.from(raw).signature); },
    async getSignatureStatuses() { return { context: { slot: 500 }, value: [{ slot: 432, err: null, confirmationStatus: "confirmed" }] }; },
    async getEpochInfo() { return { absoluteSlot: 400, blockHeight: 900 }; },
    async getTransaction() {
      const n = ++c.feeReads;
      if (feeDelayMs) await new Promise((r) => setTimeout(r, feeDelayMs));
      if (feeThrows) throw new Error("not indexed");
      return n <= feeMisses ? null : { meta: { fee } };
    },
  };
  return c;
}

test("default (no option): the fee is awaited and returned, as before", async () => {
  assert.equal(config.management.closeFastSettle, false, "ships off");
  const c = conn({ feeDelayMs: 150 });
  const t0 = Date.now();
  const out = await sendAndConfirmWithRetry(c, transferTx(), [payer], "close:removeLiquidity");
  assert.ok(Date.now() - t0 >= 140, "it waited for the fee read");
  assert.equal(out.fee, 23_456);
  assert.equal(out.feePromise, undefined);
  assert.equal(out.slot, null, "the web3.js path does not know the slot");
  assert.match(out.txHash, /^[1-9A-HJ-NP-Za-km-z]{80,90}$/);
});

test("deferFee: the send returns as soon as it is confirmed; the same fee arrives through the promise", async () => {
  const c = conn({ feeDelayMs: 300 });
  const t0 = Date.now();
  const out = await sendAndConfirmWithRetry(c, transferTx(), [payer], "close:removeLiquidity", undefined, { deferFee: true });
  const returnedAfter = Date.now() - t0;
  assert.ok(returnedAfter < 250, `returned before the fee read answered (${returnedAfter} ms)`);
  assert.equal(out.fee, null);
  assert.equal(c.feeReads, 1, "the read was started at once, not later");
  assert.equal(await out.feePromise, 23_456);
  // Old versus new: the figure that reaches the gas sum is the same.
  const awaited = await sendAndConfirmWithRetry(conn(), transferTx(), [payer], "close:removeLiquidity");
  assert.equal(sumCloseFeesLamports([await out.feePromise]), sumCloseFeesLamports([awaited.fee]));
  // Only a literal true defers.
  for (const opts of [undefined, {}, { deferFee: "true" }, { deferFee: 1 }, null]) {
    const o = await sendAndConfirmWithRetry(conn(), transferTx(), [payer], "close:removeLiquidity", undefined, opts);
    assert.equal(o.fee, 23_456, JSON.stringify(opts));
  }
});

test("deferFee: a transaction that is not readable at first is retried in the background; a read that never works gives the base-fee floor, never a rejection", async () => {
  const late = conn({ feeMisses: 1 });
  const out = await sendAndConfirmWithRetry(late, transferTx(), [payer], "close:removeLiquidity", undefined, { deferFee: true });
  assert.equal(await out.feePromise, 23_456);
  assert.equal(late.feeReads, 2);
  const never = conn({ feeThrows: true });
  const out2 = await sendAndConfirmWithRetry(never, transferTx(), [payer], "close:removeLiquidity", undefined, { deferFee: true });
  assert.equal(await out2.feePromise, 5000);
});

test("the re-send path hands back the confirmation slot, so the close need not ask for it again", async (t) => {
  config.tx.closeResendEnabled = true;
  t.after(() => { config.tx.closeResendEnabled = false; });
  const out = await sendAndConfirmWithRetry(conn(), transferTx(), [payer], "close:removeLiquidity", undefined, { deferFee: true });
  assert.equal(out.slot, 432);
  assert.equal(await out.feePromise, 23_456);
  const awaited = await sendAndConfirmWithRetry(conn(), transferTx(), [payer], "close:removeLiquidity");
  assert.equal(awaited.slot, 432);
  assert.equal(awaited.fee, 23_456);
});

test("sumCloseFeesLamports: numbers add up; anything unusable counts as the 5,000 lamport base fee", () => {
  assert.equal(sumCloseFeesLamports([12_000, 30_500]), 42_500);
  assert.equal(sumCloseFeesLamports([]), 0);
  assert.equal(sumCloseFeesLamports(null), 0);
  assert.equal(sumCloseFeesLamports([12_000, null, undefined, NaN, 0, -3, "x"]), 12_000 + 6 * 5000);
});

test("wiring in closePosition: only with the key, only the two closing transactions, and the gas is complete before any record carries it", () => {
  const dlmm = read("tools/dlmm.js");
  const close = dlmm.slice(dlmm.indexOf("const fastSettle = config.management?.closeFastSettle === true;"), dlmm.indexOf("await recordPerformance(closePositionPerfRecord("));
  assert.ok(close.length > 1000, "the close body was found");
  assert.match(close, /const closeSendOpts = fastSettle \? \{ deferFee: true \} : undefined;/);
  assert.equal((close.match(/, closeSendOpts\);/g) || []).length, 2, "removeLiquidity and emptyAccount");
  assert.equal((close.match(/if \(feePromise\) closeFeePromises\.push\(feePromise\); else closeGasLamports \+= fee;/g) || []).length, 2);
  // The standalone claim inside a close keeps the awaited fee.
  assert.match(close, /await sendAndConfirmWithRetry\(closeConnection, tx, \[wallet\], "close:claimFees"\);/);
  // Key off: the two reads after the landing stay one after the other, and the slot is asked for.
  assert.match(close, /if \(fastSettle\) \{\n\s+await Promise\.all\(\[readExitRefPrice\(\), readCloseSlot\(\)\]\);\n\s+\} else \{\n\s+await readExitRefPrice\(\);\n\s+await readCloseSlot\(\);\n\s+\}/);
  assert.match(close, /if \(fastSettle && Number\.isFinite\(lastCloseSendSlot\) && lastCloseSendSlot > 0\) \{ closeSlot = lastCloseSendSlot; return; \}/);
  // The confirmation telemetry says which mode produced its tx_confirmation_ms.
  assert.match(close, /logExitTelemetry\(exit_context, "tx_confirmed", \{[^}]*fast_settle: fastSettle,/);
  // Order: SUCCESS line → fees awaited → (after this slice) the performance record.
  const success = close.indexOf("SUCCESS txs:");
  const awaited = close.indexOf("closeGasLamports += sumCloseFeesLamports(await Promise.all(closeFeePromises));");
  assert.ok(success > 0 && awaited > success, "the fees are awaited after the SUCCESS line and before the record");
  assert.match(close.slice(awaited), /close_gas_sol = closeGasLamports \/ 1e9;/);
  // Nothing between the SUCCESS line and that point reads the gas figure.
  assert.doesNotMatch(close.slice(success + 200, awaited), /close_gas_sol|closeGasLamports/);
  assert.match(read("config.js"), /closeFastSettle:\s+u\.closeFastSettle\s+\?\? false,/);
  assert.match(read("tools/executor.js"), /closeFastSettle: \["management", "closeFastSettle"\],/);
});
