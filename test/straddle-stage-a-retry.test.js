// Stage-A funding retry gate (2026-12-18, review of e70e873): a second stage-A send is allowed only
// when every attempt's signature is provably not landed, the refusal is a real funding error and
// the position account, read at a slot ≥ the failure, is byte-identical to before the send.
process.env.OPENAI_API_KEY = "mock-key";
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const { stageAFundingRetryAllowed, isRealFundingError } = await import("../tools/dlmm.js");

const RAW = Buffer.from("position-account-bytes");
const FAIL_ERR = { InstructionError: [2, { Custom: 1 }] };
const fundingErr = (sigs, complete = true) => Object.assign(new Error("Transaction S1 resulted in an error."), {
  attemptSignatures: sigs, attemptSignaturesComplete: complete,
  logs: ["Program log: Instruction: TransferChecked", "Program log: Error: insufficient funds"],
});

// A fake connection: per-signature statuses, an account that may be newer/older than a slot,
// and a node that refuses reads below its own slot (-32016, as web3.js re-wraps it).
function fakeConn({ statuses, nodeSlot = 1000, data = RAW, currentSlot = 1000 }) {
  const calls = { statuses: 0, account: [] };
  return {
    calls,
    async getSignatureStatuses(sigs, opts) {
      calls.statuses++;
      assert.equal(opts?.searchTransactionHistory, true, "history search required");
      return { value: sigs.map((s) => statuses[s] ?? null) };
    },
    async getSlot() { return currentSlot; },
    async getAccountInfo(_pk, cfg) {
      calls.account.push(cfg);
      if (cfg?.minContextSlot > nodeSlot) throw new Error("failed to get info about account: Minimum context slot has not been reached");
      return { data };
    },
  };
}

test("clean funding failure → exactly one retry", async () => {
  const conn = fakeConn({ statuses: { S1: { slot: 900, err: FAIL_ERR, confirmationStatus: "confirmed" } } });
  const first = await stageAFundingRetryAllowed({ attempt: 1, sendErr: fundingErr(["S1"]), conn, positionPubKey: "P", rawBefore: RAW });
  assert.equal(first.retry, true, first.reason);
  assert.equal(conn.calls.account[0].minContextSlot, 900, "read at the failed transaction's slot");
  const second = await stageAFundingRetryAllowed({ attempt: 2, sendErr: fundingErr(["S2"]), conn, positionPubKey: "P", rawBefore: RAW });
  assert.equal(second.retry, false, "never a second retry");
});

test("late-landed first attempt → no retry", async () => {
  // Attempt 1 (S0) expired-looking but landed later; attempt 2 (S1) failed for funding.
  const conn = fakeConn({ statuses: { S0: { slot: 905, err: null, confirmationStatus: "confirmed" }, S1: { slot: 900, err: FAIL_ERR, confirmationStatus: "confirmed" } } });
  const r = await stageAFundingRetryAllowed({ attempt: 1, sendErr: fundingErr(["S0", "S1"]), conn, positionPubKey: "P", rawBefore: RAW });
  assert.equal(r.retry, false);
  assert.match(r.reason, /S0.*without an error/);
  // A merely processed attempt is a doubt too.
  const conn2 = fakeConn({ statuses: { S0: { slot: 905, err: null, confirmationStatus: "processed" }, S1: { slot: 900, err: FAIL_ERR } } });
  assert.equal((await stageAFundingRetryAllowed({ attempt: 1, sendErr: fundingErr(["S0", "S1"]), conn: conn2, positionPubKey: "P", rawBefore: RAW })).retry, false);
});

test("lagging read refused → no retry; a changed account → no retry", async () => {
  const lag = fakeConn({ statuses: { S1: { slot: 1200, err: FAIL_ERR } }, nodeSlot: 1100 });
  const r = await stageAFundingRetryAllowed({ attempt: 1, sendErr: fundingErr(["S1"]), conn: lag, positionPubKey: "P", rawBefore: RAW });
  assert.equal(r.retry, false);
  assert.match(r.reason, /Minimum context slot/);
  // Nothing landed (preflight refusal): the read must be at least as new as the current slot.
  const pre = fakeConn({ statuses: {}, nodeSlot: 990, currentSlot: 1000 });
  const p = await stageAFundingRetryAllowed({ attempt: 1, sendErr: Object.assign(new Error("Simulation failed: custom program error: 0x1"), { attemptSignatures: ["S1"], attemptSignaturesComplete: true }), conn: pre, positionPubKey: "P", rawBefore: RAW });
  assert.equal(p.retry, false);
  const changed = fakeConn({ statuses: { S1: { slot: 900, err: FAIL_ERR } }, data: Buffer.from("other-bytes") });
  assert.equal((await stageAFundingRetryAllowed({ attempt: 1, sendErr: fundingErr(["S1"]), conn: changed, positionPubKey: "P", rawBefore: RAW })).retry, false);
});

test("incomplete signatures, a non-funding error or no snapshot → no retry", async () => {
  const conn = fakeConn({ statuses: { S1: { slot: 900, err: { InstructionError: [2, { Custom: 6083 }] } } } });
  assert.equal((await stageAFundingRetryAllowed({ attempt: 1, sendErr: fundingErr(["S1"], false), conn, positionPubKey: "P", rawBefore: RAW })).retry, false);
  const broad = Object.assign(new Error("Transaction S1 resulted in an error."), { attemptSignatures: ["S1"], attemptSignaturesComplete: true });
  assert.equal((await stageAFundingRetryAllowed({ attempt: 1, sendErr: broad, conn, positionPubKey: "P", rawBefore: RAW })).retry, false, "6083 is not funding");
  assert.equal((await stageAFundingRetryAllowed({ attempt: 1, sendErr: fundingErr(["S1"]), conn, positionPubKey: "P", rawBefore: null })).retry, false);
  const broken = { getSignatureStatuses: async () => { throw new Error("rpc down"); } };
  assert.equal((await stageAFundingRetryAllowed({ attempt: 1, sendErr: fundingErr(["S1"]), conn: broken, positionPubKey: "P", rawBefore: RAW })).retry, false);
  assert.ok(isRealFundingError('{"InstructionError":[2,{"Custom":1}]}'));
  assert.ok(isRealFundingError("custom program error: 0x1"));
  assert.ok(!isRealFundingError("custom program error: 0x17c3"));
  assert.ok(!isRealFundingError("Transaction X resulted in an error."));
});

test("wiring: the send records every attempt's signature; stage A uses the gate", () => {
  const dlmm = fs.readFileSync(new URL("../tools/dlmm.js", import.meta.url), "utf8");
  assert.match(dlmm, /e\.attemptSignatures = \[\.\.\.attemptSigs\]; e\.attemptSignaturesComplete = attemptSigsComplete && attemptSigs\.length > 0;/);
  assert.match(dlmm, /let rawBeforeA = await rawPositionNow\(\);/);
  assert.match(dlmm, /if \(pdRetry && rawRetry\) \{\s*rawBeforeA = rawRetry;/);
});
