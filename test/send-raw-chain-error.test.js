// A landed-with-error transaction whose failure web3.js reports as a RAW value (no message):
// faucet-SOL 2026-12-31 17:22 — stage C fell short of funds, "FAILED … at stage C: undefined",
// no funding retry. Plus: a missing PnL is no trailing decision.
import test from "node:test";
import assert from "node:assert/strict";
import { Connection, Keypair, SendTransactionError, SystemProgram, Transaction } from "@solana/web3.js";
import { errorFromSend } from "../tx-resend.js";
import { isStraddleFundingError, stageATxEvidence } from "../harvest-straddle.js";
import { isBinSlippageToleranceError } from "../deploy-slippage.js";
import { evaluateTrailingTakeProfit } from "../state.js";

const FUNDS = { InstructionError: [3, { Custom: 1 }] };

test("a raw chain error gets the text web3.js uses otherwise; real errors pass untouched", () => {
  const e = errorFromSend(FUNDS, "Sig111");
  assert.ok(e instanceof SendTransactionError);
  assert.match(e.message, /Transaction Sig111 resulted in an error/);
  assert.match(e.message, /"Custom":1\b/);
  assert.equal(isStraddleFundingError(e.message), true);
  assert.equal(stageATxEvidence({ message: e.message }), "failed");
  const tol = errorFromSend({ InstructionError: [5, { Custom: 6004 }] }, "Sig111");
  assert.equal(isBinSlippageToleranceError(tol), true);
  assert.equal(isBinSlippageToleranceError(e), false);
  for (const raw of ["AccountInUse", null, undefined]) {
    assert.match(errorFromSend(raw).message, /resulted in an error/);
    assert.equal(errorFromSend(raw).signature, undefined, "no made-up signature");
  }
  const real = new Error("boom");
  assert.equal(errorFromSend(real, "x"), real);
  const plain = { message: "custom" };
  assert.equal(errorFromSend(plain, "x"), plain);
});

test("through the real send: web3.js rejects raw, the caller gets a readable error with the signature, sent once", async () => {
  const { limitOrderCloseAccess } = await import("../tools/dlmm.js");
  const send = limitOrderCloseAccess().send; // sendAndConfirmWithRetry
  const payer = Keypair.generate();
  const conn = new Connection("http://127.0.0.1:1", "confirmed");
  let sends = 0;
  let sig = null;
  conn.getLatestBlockhash = async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 1000 });
  conn._blockhashWithExpiryBlockHeight = async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 1000 });
  conn.getRecentPrioritizationFees = async () => [];
  conn.getBlockHeight = async () => 1;
  conn.sendRawTransaction = async (raw) => { sends++; sig = (await import("bs58")).default.encode(Transaction.from(raw).signature); return sig; };
  conn.sendEncodedTransaction = async (b64) => conn.sendRawTransaction(Buffer.from(b64, "base64"));
  // The subscription never fires; the status read finds the failure first → reject(value.err), raw.
  conn.onSignature = () => 1;
  conn._onSubscriptionStateChange = (_id, cb) => { cb("subscribed"); return () => {}; };
  conn.removeSignatureListener = async () => {};
  conn.getSignatureStatus = async () => ({ context: { slot: 5 }, value: { slot: 5, err: FUNDS, confirmations: 0, confirmationStatus: "confirmed" } });
  const tx = new Transaction().add(SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: payer.publicKey, lamports: 1 }));
  await assert.rejects(() => send(conn, tx, [payer], "straddle:deposit"), (e) => {
    assert.ok(e instanceof Error, "an Error, not the chain's raw value");
    assert.match(e.message, /resulted in an error/);
    assert.match(e.message, new RegExp(sig));
    assert.equal(e.confirmedSignature, sig);
    assert.equal(isStraddleFundingError(e.message), true);
    assert.deepEqual(e.attemptSignatures, [sig]);
    return true;
  });
  assert.equal(sends, 1, "a landed failure is not re-sent by the send loop");
});

test("no PnL reading is no trailing decision; 0 % still is one", () => {
  const o = { dropPct: 1, overshootPct: 0.5 };
  for (const v of [null, undefined, "", NaN]) assert.equal(evaluateTrailingTakeProfit(3, v, o), null);
  assert.ok(evaluateTrailingTakeProfit(3, 0, o));
  assert.ok(evaluateTrailingTakeProfit(3, 1.9, o));
  assert.equal(evaluateTrailingTakeProfit(3, 2.1, o), null);
});
