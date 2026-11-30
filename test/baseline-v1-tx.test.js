// 2026-11-30: the baseline deposit scan stopped for up to 6 hourly scans on a version-1
// transaction (nT18fmFT…, a Jupiter swap signed by the bot wallet): every read asked
// getTransaction with maxSupportedTransactionVersion 0, every endpoint answered -32015, the RPC
// pool failed over across all endpoints and counted it against their health, and after 6 scans
// the signature was skipped unclassified. Fixture: the real answers at version 0 and 1 (public
// chain data, test/fixtures/baseline-v1-tx.json).
import { Keypair, PublicKey } from "@solana/web3.js";
import bs58 from "bs58";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const keypair = Keypair.generate();
const W = keypair.publicKey.toBase58();
process.env.OPENAI_API_KEY = "mock-key";
process.env.PERSIST_BACKEND = "json";
process.env.DRY_RUN = "true";
process.env.RPC_URL = "http://127.0.0.1:1";
process.env.WALLET_PRIVATE_KEY = bs58.encode(keypair.secretKey);
if (!process.env.MERIDIAN_DATA_DIR) process.env.MERIDIAN_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "baseline-v1-"));

import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

// The fixture's wallet is the production wallet; the scan reads the test key's address, so the
// fixture is re-keyed to it (every occurrence: account keys, token-balance owners).
const rawFx = fs.readFileSync(new URL("./fixtures/baseline-v1-tx.json", import.meta.url), "utf8");
const prodWallet = JSON.parse(rawFx).wallet;
const FX = JSON.parse(rawFx.split(prodWallet).join(W));
const V1_SIG = FX.signature;
const V1 = FX.v1_result;
const PUMP_MINT = "38M2z4UCfZEkUHFzD48vhKQhFhNyRGto8pZbLjNipump";

const {
  unsupportedTxVersion, rawParsedTxProblem, readHigherVersionTransaction, getTransactionParams, MAX_SUPPORTED_TX_VERSION,
} = await import("../tx-version.js");
const { classifyBaselineWithdrawal, classifySwapPayment, classifyTokenSwap, classifyWithdrawal } = await import("../baseline-classify.js");
const { isPositionOperation } = await import("../close-audit.js");
const { getBaselineDeposits } = await import("../tools/wallet.js");
const { getBaselineState, saveBaselineState } = await import("../state.js");

const clone = (o) => JSON.parse(JSON.stringify(o));

// What web3.js throws for the -32015 answer (SolanaJSONRPCError: code + prefixed message).
function web3VersionError(version = 1) {
  const e = new Error(`failed to get transaction: Transaction version (${version}) is not supported by the requesting client. Please try the request again with the following configuration parameter: "maxSupportedTransactionVersion": ${version}`);
  e.code = -32015;
  return e;
}

// ─── tx-version.js ───────────────────────────────────────────────────────────

test("the real version-0 answer and web3.js' error are recognised as a version refusal", () => {
  assert.equal(FX.v0_error.code, -32015);
  const rawErr = Object.assign(new Error(`getTransaction (${FX.v0_error.code}): ${FX.v0_error.message}`), { rpcCode: FX.v0_error.code });
  assert.deepEqual(unsupportedTxVersion(rawErr), { version: 1 });
  assert.deepEqual(unsupportedTxVersion(web3VersionError(1)), { version: 1 });
  assert.deepEqual(unsupportedTxVersion(web3VersionError(2)), { version: 2 });
  // Wrapped by the old failover ("All Solana RPC endpoints … Last error: …"): the message still says it.
  assert.deepEqual(unsupportedTxVersion(new Error(`All Solana RPC endpoints in the failover pool failed. Last error: ${web3VersionError(1).message}`)), { version: 1 });
  for (const other of [null, new Error("429 Too Many Requests"), Object.assign(new Error("x"), { code: -32016 }), new Error("RPC call timed out after 15000ms")]) {
    assert.equal(unsupportedTxVersion(other), null);
  }
  assert.equal(MAX_SUPPORTED_TX_VERSION, 1);
});

test("the real version-1 transaction is complete for the classifiers; incomplete shapes are named", () => {
  assert.equal(V1.version, 1);
  assert.equal(rawParsedTxProblem(V1), null);
  const cases = [
    [(t) => { t.meta.preBalances.pop(); }, /preBalances cover 22 accounts but 23/],
    [(t) => { delete t.meta.logMessages; }, /no log messages/],
    [(t) => { t.meta.postTokenBalances = null; }, /postTokenBalances missing/],
    [(t) => { t.meta.preTokenBalances[0].accountIndex = 99; }, /account index outside/],
    [(t) => { delete t.meta.preTokenBalances[0].owner; }, /without a mint or owner/],
    [(t) => { t.transaction.message.accountKeys[0] = { pubkey: { x: 1 } }; }, /not jsonParsed/],
    [(t) => { t.meta.loadedAddresses = { writable: ["11111111111111111111111111111112"], readonly: [] }; }, /address-table account/],
    [(t) => { t.meta = null; }, /no status metadata/],
    [(t) => { delete t.meta.fee; }, /no fee/],
  ];
  for (const [mutate, re] of cases) {
    const t = clone(V1);
    mutate(t);
    assert.match(rawParsedTxProblem(t), re);
  }
});

test("readHigherVersionTransaction: one raw read at the reported version, deterministic answers flagged", async () => {
  const calls = [];
  const ok = await readHigherVersionTransaction(web3VersionError(1), V1_SIG, async (m, p) => { calls.push([m, p]); return clone(V1); });
  assert.equal(ok.version, 1);
  assert.equal(ok.tx.version, 1);
  assert.deepEqual(calls, [["getTransaction", getTransactionParams(V1_SIG, 1)]]);
  assert.deepEqual(calls[0][1], [V1_SIG, { encoding: "jsonParsed", maxSupportedTransactionVersion: 1, commitment: "confirmed" }]);

  // Not a version refusal → null, nothing requested.
  let n = 0;
  assert.equal(await readHigherVersionTransaction(new Error("timeout"), V1_SIG, async () => { n++; }), null);
  // Version above the maximum → deterministic, nothing requested.
  const v2 = await readHigherVersionTransaction(web3VersionError(2), V1_SIG, async () => { n++; });
  assert.equal(n, 0);
  assert.equal(v2.tx, null);
  assert.equal(v2.deterministic, true);
  assert.match(v2.reason, /transaction version 2 is newer than the scan reads \(max 1\)/);
  // Incomplete answer → deterministic.
  const bad = clone(V1); bad.meta.postBalances.pop();
  const inc = await readHigherVersionTransaction(web3VersionError(1), V1_SIG, async () => bad);
  assert.equal(inc.deterministic, true);
  assert.match(inc.reason, /version-1 transaction cannot be classified: postBalances cover/);
  // Not found (lagging node) → not deterministic.
  const nf = await readHigherVersionTransaction(web3VersionError(1), V1_SIG, async () => null);
  assert.equal(nf.deterministic, false);
  // A transient failure of the raw read is thrown to the caller.
  await assert.rejects(readHigherVersionTransaction(web3VersionError(1), V1_SIG, async () => { throw new Error("RPC call timed out after 15000ms"); }), /timed out/);
});

test("classifiers on the version-1 transaction: a sale of an untracked token, never a deposit or withdrawal", () => {
  // Signer at index 0 (fee payer), Jupiter route through pump.fun's AMM: 2,546.124855 tokens out.
  assert.equal(V1.transaction.message.accountKeys[0].pubkey, W);
  assert.equal(V1.transaction.message.accountKeys[0].signer, true);
  assert.equal(isPositionOperation(V1), false);
  assert.equal(classifyWithdrawal(V1, W).isWithdrawal, false);
  assert.equal(classifySwapPayment(V1, W).isPayment, false);
  assert.equal(classifyBaselineWithdrawal(V1, W, { signature: V1_SIG, blockTime: V1.blockTime }), null);
  assert.deepEqual(classifyTokenSwap(V1, W), { mint: PUMP_MINT, sol: 0.026292502, tokens: -2546.124855 });
});

// ─── getBaselineDeposits end to end (fake primary connection, the skimmer's path) ──────────

const SYSTEM = "11111111111111111111111111111111";
function legacyDeposit(sig, from, lamports) {
  // The shape web3.js' getParsedTransaction returns: PublicKey objects.
  return {
    slot: 1, blockTime: 1796040000, version: "legacy",
    transaction: { signatures: [sig], message: {
      accountKeys: [{ pubkey: new PublicKey(from), signer: true, writable: true }, { pubkey: new PublicKey(W), signer: false, writable: true }, { pubkey: new PublicKey(SYSTEM), signer: false, writable: false }],
      instructions: [{ program: "system", programId: new PublicKey(SYSTEM), parsed: { type: "transfer", info: { source: from, destination: W, lamports } } }],
    } },
    meta: { err: null, fee: 5000, preBalances: [5e9, 1e9, 1], postBalances: [5e9 - lamports - 5000, 1e9 + lamports, 1], preTokenBalances: [], postTokenBalances: [], logMessages: [] },
  };
}

const OTHER = Keypair.generate().publicKey.toBase58();
const DEP_SIG = "4".repeat(87);
const DEP2_SIG = "5".repeat(87);

function fakeChain({ sigs, txs, raw = null }) {
  const calls = { sigs: 0, parsed: [], raw: [] };
  const conn = {
    async getSignaturesForAddress(_addr, opts) {
      calls.sigs++;
      const newestFirst = [...sigs].reverse();
      const out = [];
      for (const s of newestFirst) { if (opts?.until && s.signature === opts.until) break; out.push(s); }
      return out;
    },
    async getParsedTransaction(sig, opts) {
      calls.parsed.push([sig, opts]);
      const t = txs[sig];
      if (t instanceof Error) throw t;
      return t ? clone2(t) : null;
    },
    async _rpcRequest(method, params) {
      calls.raw.push([method, params]);
      return raw ? raw(method, params) : { error: { code: -32601, message: "unexpected" } };
    },
  };
  return { conn, calls };
}
// structuredClone keeps PublicKey objects usable? It does not keep methods — copy shallowly instead.
const clone2 = (t) => ({ ...t, meta: { ...t.meta } });

function captureLogs() {
  const lines = [];
  const orig = console.error;
  console.error = (...a) => { lines.push(a.join(" ")); };
  return { lines, restore: () => { console.error = orig; } };
}

beforeEach(() => { saveBaselineState({ total_deposited: 0, last_signature: null, deposits: [], withdrawals: [], total_withdrawn: 0, token_swaps: [] }); });

test("version-0 path: ordinary transactions make exactly the requests they made before", async () => {
  const sigs = [{ signature: DEP_SIG, blockTime: 1796040000 }, { signature: DEP2_SIG, blockTime: 1796040010 }];
  const { conn, calls } = fakeChain({ sigs, txs: { [DEP_SIG]: legacyDeposit(DEP_SIG, OTHER, 5e8), [DEP2_SIG]: legacyDeposit(DEP2_SIG, OTHER, 2e8) } });
  const r = await getBaselineDeposits({ conn, minContextSlot: 1 });
  assert.equal(r.error, undefined);
  assert.equal(calls.sigs, 1);
  assert.deepEqual(calls.parsed, [
    [DEP_SIG, { maxSupportedTransactionVersion: 0, commitment: "confirmed" }],
    [DEP2_SIG, { maxSupportedTransactionVersion: 0, commitment: "confirmed" }],
  ]);
  assert.equal(calls.raw.length, 0);
  const b = getBaselineState();
  assert.deepEqual(b.deposits.map((d) => [d.signature, d.amount]), [[DEP_SIG, 0.5], [DEP2_SIG, 0.2]]);
  assert.equal(b.last_signature, DEP2_SIG);
  assert.equal(b.stuck_signature, null);
});

test("a version-1 transaction is read with the retry, classified, and the walk goes on past it", async () => {
  const sigs = [{ signature: DEP_SIG, blockTime: 1796040000 }, { signature: V1_SIG, blockTime: V1.blockTime }, { signature: DEP2_SIG, blockTime: 1796040200 }];
  const { conn, calls } = fakeChain({
    sigs,
    txs: { [DEP_SIG]: legacyDeposit(DEP_SIG, OTHER, 5e8), [V1_SIG]: web3VersionError(1), [DEP2_SIG]: legacyDeposit(DEP2_SIG, OTHER, 2e8) },
    raw: (method, params) => (method === "getTransaction" && params[1].maxSupportedTransactionVersion === 1 ? { result: clone(V1) } : { error: { code: -32015, message: FX.v0_error.message } }),
  });
  // A stuck counter from the earlier scans must clear once the signature is read.
  saveBaselineState({ ...getBaselineState(), stuck_signature: V1_SIG, stuck_scans: 3 });
  const logs = captureLogs();
  let r;
  try { r = await getBaselineDeposits({ conn, minContextSlot: 1 }); } finally { logs.restore(); }
  assert.equal(r.error, undefined);
  // One version-0 read per signature, ONE raw read at version 1 for the version-1 one.
  assert.deepEqual(calls.parsed.map(([s]) => s), [DEP_SIG, V1_SIG, DEP2_SIG]);
  assert.deepEqual(calls.raw, [["getTransaction", [V1_SIG, { encoding: "jsonParsed", maxSupportedTransactionVersion: 1, commitment: "confirmed" }]]]);
  const b = getBaselineState();
  assert.equal(b.last_signature, DEP2_SIG);
  assert.equal(b.stuck_signature, null);
  assert.equal(b.stuck_scans, 0);
  assert.equal(b.deposits.length, 2, "the version-1 swap is not a deposit");
  assert.equal(b.withdrawals.length, 0, "nor a withdrawal");
  assert.deepEqual(b.token_swaps.map((s) => [s.signature, s.mint, s.sol, s.tokens]), [[V1_SIG, PUMP_MINT, 0.026292502, -2546.124855]]);
  assert.ok(logs.lines.some((l) => l.includes(`[BASELINE] ${V1_SIG.slice(0, 8)} is a version-1 transaction — read with maxSupportedTransactionVersion 1`)));
  assert.ok(!logs.lines.some((l) => l.includes("could not fetch")));
});

test("a version-1 deposit (non-signer) is booked from the raw answer", async () => {
  // Same transaction with the wallet as a plain receiver: move the signer flag and the SOL gain to
  // an account that is not a signer, so the deposit branch reads the raw string keys and balances.
  const t = clone(V1);
  const keys = t.transaction.message.accountKeys;
  const recvIdx = 2; // a writable non-signer account
  keys[0].pubkey = OTHER;
  keys[recvIdx].pubkey = W;
  t.meta.preBalances[recvIdx] = 1e9; t.meta.postBalances[recvIdx] = 1e9 + 3e8;
  assert.equal(rawParsedTxProblem(t), null);
  const { conn } = fakeChain({ sigs: [{ signature: V1_SIG, blockTime: V1.blockTime }], txs: { [V1_SIG]: web3VersionError(1) }, raw: () => ({ result: t }) });
  await getBaselineDeposits({ conn, minContextSlot: 1 });
  const b = getBaselineState();
  assert.deepEqual(b.deposits.map((d) => [d.signature, d.amount]), [[V1_SIG, 0.3]]);
  assert.equal(b.last_signature, V1_SIG);
});

test("a version-1 answer that cannot be classified stays stuck with the reason, and is skipped after 6 scans", async () => {
  const bad = clone(V1); bad.meta.preBalances.pop(); // a key with no balance: cannot be indexed safely
  const sigs = [{ signature: DEP_SIG, blockTime: 1796040000 }, { signature: V1_SIG, blockTime: V1.blockTime }];
  const { conn, calls } = fakeChain({ sigs, txs: { [DEP_SIG]: legacyDeposit(DEP_SIG, OTHER, 5e8), [V1_SIG]: web3VersionError(1) }, raw: () => ({ result: clone(bad) }) });
  const logs = captureLogs();
  try {
    for (let scan = 1; scan <= 5; scan++) {
      await getBaselineDeposits({ conn, minContextSlot: 1 });
      const b = getBaselineState();
      assert.equal(b.stuck_signature, V1_SIG);
      assert.equal(b.stuck_scans, scan);
      assert.equal(b.last_signature, DEP_SIG, "checkpoint = newest handled, before the stuck one");
      assert.ok(logs.lines.some((l) => l.includes(`[BASELINE] could not fetch ${V1_SIG} (scan ${scan}/6): version-1 transaction cannot be classified: preBalances cover 22 accounts but 23 account keys are listed`)));
    }
    // A deterministic answer is not re-asked within a scan: one v0 and one raw read per scan.
    assert.equal(calls.parsed.filter(([s]) => s === V1_SIG).length, 5);
    assert.equal(calls.raw.length, 5);
    await getBaselineDeposits({ conn, minContextSlot: 1 });
  } finally { logs.restore(); }
  const b = getBaselineState();
  assert.equal(b.last_signature, V1_SIG, "skipped after 6 scans, as before");
  assert.equal(b.stuck_signature, null);
  assert.equal(b.deposits.length, 1);
  assert.equal(b.withdrawals.length, 0, "nothing booked from the partial answer");
  assert.equal(b.token_swaps.length, 0);
  assert.ok(logs.lines.some((l) => l.includes(`[BASELINE] ${V1_SIG} unfetchable for 6 scans (version-1 transaction cannot be classified: preBalances cover`) && l.includes("skipping it; check it by hand")));
});

test("a version above 1 is not requested at all and stays stuck with the reason", async () => {
  const { conn, calls } = fakeChain({ sigs: [{ signature: V1_SIG, blockTime: V1.blockTime }], txs: { [V1_SIG]: web3VersionError(2) } });
  const logs = captureLogs();
  try { await getBaselineDeposits({ conn, minContextSlot: 1 }); } finally { logs.restore(); }
  assert.equal(calls.raw.length, 0);
  assert.equal(calls.parsed.length, 1);
  assert.equal(getBaselineState().stuck_signature, V1_SIG);
  assert.ok(logs.lines.some((l) => l.includes(`could not fetch ${V1_SIG} (scan 1/6): transaction version 2 is newer than the scan reads (max 1)`)));
});

test("a transient failure of the version-1 read is retried within the scan's 3 attempts", async () => {
  let n = 0;
  const { conn, calls } = fakeChain({
    sigs: [{ signature: V1_SIG, blockTime: V1.blockTime }],
    txs: { [V1_SIG]: web3VersionError(1) },
    raw: () => { n++; if (n < 3) throw new Error("RPC call timed out after 15000ms"); return { result: clone(V1) }; },
  });
  await getBaselineDeposits({ conn, minContextSlot: 1 });
  assert.equal(calls.parsed.length, 1, "the version is known after the first refusal");
  assert.equal(calls.raw.length, 3);
  assert.equal(getBaselineState().last_signature, V1_SIG);
  assert.equal(getBaselineState().stuck_signature, null);
});
