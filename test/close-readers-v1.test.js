// 2026-11-30 (second step): the readers behind the close records read version-1 transactions.
// Jupiter signs some of the bot's swaps as version 1; refused at maxSupportedTransactionVersion 0,
// (a) fetchSwapTxOutcome fell back to the quote after 4 × 800 ms and lost the fee, (b) the close
// audit dropped the wallet's version-1 exit swap as "unrelated" (audit incomplete, modelled net
// kept), (c) the entry-cost reader counted it unreadable. Fixture: the real version-1 transaction
// (test/fixtures/baseline-v1-tx.json — a Jupiter sale of 2,546.124855 38M2…pump by the wallet).
process.env.OPENAI_API_KEY = "mock-key";
process.env.PERSIST_BACKEND = "json";
process.env.DRY_RUN = "true";
process.env.RPC_URL = "http://127.0.0.1:1";

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { Keypair, PublicKey } from "@solana/web3.js";

const FX = JSON.parse(fs.readFileSync(new URL("./fixtures/baseline-v1-tx.json", import.meta.url), "utf8"));
const W = FX.wallet;
const V1 = FX.v1_result;
const V1_SIG = FX.signature;
const MINT = "38M2z4UCfZEkUHFzD48vhKQhFhNyRGto8pZbLjNipump";
const WSOL = "So11111111111111111111111111111111111111112";
const clone = (o) => JSON.parse(JSON.stringify(o));

const { fetchCloseFlows, evaluateCloseAudit, walletDeltas, swapLandedOutput, walletTokenAccounts, CLOSE_AUDIT_VERSION } = await import("../close-audit.js");
const G = await import("../close-audit-group.js");
const { fetchEntryCostTxs } = await import("../net-cost.js");
const { fetchSwapTxOutcome } = await import("../tools/wallet.js");
const { rawParsedTxProblem } = await import("../tx-version.js");

function versionError(version = 1) {
  const e = new Error(`failed to get transaction: Transaction version (${version}) is not supported by the requesting client. Please try the request again with the following configuration parameter: "maxSupportedTransactionVersion": ${version}`);
  e.code = -32015;
  return e;
}
const V1_PARAMS = [V1_SIG, { encoding: "jsonParsed", maxSupportedTransactionVersion: 1, commitment: "confirmed" }];

// A position transaction in web3.js' shape (PublicKey keys): the close hands the wallet the tokens.
const POS = Keypair.generate().publicKey.toBase58();
function closeTx(t, slot) {
  return {
    blockTime: t, slot,
    transaction: { message: { accountKeys: [{ pubkey: new PublicKey(W), signer: true }, { pubkey: new PublicKey(POS), signer: false }] } },
    meta: {
      err: null, fee: 5000, preBalances: [1e9, 1e6], postBalances: [1.5e9, 0],
      preTokenBalances: [{ accountIndex: 2, owner: W, mint: MINT, uiTokenAmount: { amount: "0", uiAmountString: "0" } }],
      postTokenBalances: [{ accountIndex: 2, owner: W, mint: MINT, uiTokenAmount: { amount: "2546124855", uiAmountString: "2546.124855" } }],
      logMessages: ["Program log: Instruction: RemoveLiquidityByRange2", "Program log: Instruction: ClosePosition2"],
    },
  };
}
const CLOSE_T = V1.blockTime - 30, CLOSE_SLOT = V1.slot - 70;

function closeChain({ v1 = () => ({ result: clone(V1) }), v0Error = () => versionError(1) } = {}) {
  const calls = { parsed: [], raw: [] };
  const conn = {
    getSignaturesForAddress: async (pk, opts) => (pk.toBase58() === POS
      ? [{ signature: "close", blockTime: CLOSE_T, slot: CLOSE_SLOT }]
      : opts?.before ? [] // one page of wallet history
        : [{ signature: V1_SIG, blockTime: V1.blockTime, slot: V1.slot }, { signature: "close", blockTime: CLOSE_T, slot: CLOSE_SLOT }]),
    getParsedTransaction: async (sig, opts) => {
      calls.parsed.push([sig, opts]);
      if (sig === "close") return closeTx(CLOSE_T, CLOSE_SLOT);
      throw v0Error();
    },
    _rpcRequest: async (method, params) => { calls.raw.push([method, params]); return v1(); },
  };
  return { rpc: (fn) => fn(conn), calls };
}

test("the fixture is complete for every reader (incl. the inner instructions net-cost reads)", () => {
  assert.equal(rawParsedTxProblem(V1), null);
  assert.equal(rawParsedTxProblem(V1, { innerInstructions: true }), null);
  const t = clone(V1); delete t.meta.innerInstructions;
  assert.equal(rawParsedTxProblem(t), null, "not needed by default");
  assert.equal(rawParsedTxProblem(t, { innerInstructions: true }), "no inner instructions");
  const u = clone(V1); delete u.meta.preTokenBalances[0].uiTokenAmount.uiAmountString;
  assert.match(rawParsedTxProblem(u), /without uiAmountString/);
  assert.equal(CLOSE_AUDIT_VERSION, 11);
});

test("close audit: a version-1 exit swap is read once and counted like a version-0 one", async () => {
  const { rpc, calls } = closeChain();
  const flows = await fetchCloseFlows({ rpc, PublicKey, wallet: W, positionAddress: POS, baseMint: MINT });
  // one version-0 read per transaction, ONE raw read for the version-1 one
  assert.deepEqual(calls.parsed.map(([s, o]) => [s, o]), [["close", { maxSupportedTransactionVersion: 0 }], [V1_SIG, { maxSupportedTransactionVersion: 0 }]]);
  assert.deepEqual(calls.raw, [["getTransaction", V1_PARAMS]]);
  assert.equal(flows.unreadable, 0);
  assert.equal(flows.unreadable_wallet, undefined);
  assert.equal(flows.tx_count, 2, "the close and the exit swap");
  assert.ok(Math.abs(flows.net_tokens) < 1e-9, `tokens net to zero (${flows.net_tokens})`);
  const swap = walletDeltas(V1, W, MINT);
  assert.ok(Math.abs(flows.net_sol - (0.5 + swap.dSolEq)) < 1e-9);
  assert.ok(Math.abs(swap.dSolEq - 0.026292502) < 1e-12);
  const v = evaluateCloseAudit({ amount_sol: 1, pnl_sol_net: flows.net_sol, recorded_at: new Date(CLOSE_T * 1000).toISOString() }, { ...flows, wallet_history_complete: true });
  assert.equal(v.status, "ok");
});

test("close audit: an unreadable version-1 wallet transaction that names nothing of the position is dropped as unrelated", async () => {
  // The only case a version-path failure is dropped (the old reader dropped EVERY refusal).
  const unrelated = clone(V1);
  for (const k of unrelated.transaction.message.accountKeys) if (k.pubkey !== W) k.pubkey = Keypair.generate().publicKey.toBase58();
  for (const b of [...unrelated.meta.preTokenBalances, ...unrelated.meta.postTokenBalances]) b.mint = "Other1111111111111111111111111111111111111";
  unrelated.meta.preBalances.pop(); // incomplete → not classifiable
  const { rpc } = closeChain({ v1: () => ({ result: unrelated }) });
  const flows = await fetchCloseFlows({ rpc, PublicKey, wallet: W, positionAddress: POS, baseMint: MINT });
  assert.equal(flows.unreadable_wallet, undefined, "names neither the position, the mint nor the token accounts: unrelated");
  assert.equal(flows.tx_count, 1);
});

test("close audit: a version-1 wallet transaction that cannot be read makes the audit incomplete (retry), never unrelated", async () => {
  const bad = clone(V1); bad.meta.preBalances.pop();
  for (const [label, chain] of [
    ["incomplete answer naming the mint", closeChain({ v1: () => ({ result: bad }) })],
    ["version above 1 (no answer)", closeChain({ v0Error: () => versionError(2) })],
    ["raw read failed", closeChain({ v1: () => { throw new Error("RPC call timed out after 15000ms"); } })],
  ]) {
    const flows = await fetchCloseFlows({ rpc: chain.rpc, PublicKey, wallet: W, positionAddress: POS, baseMint: MINT });
    assert.equal(flows.unreadable_wallet, 1, label);
    assert.equal(flows.tx_count, 1, label);
    assert.ok(chain.calls.raw.length <= 1, `${label}: at most one raw read`);
    assert.equal(chain.calls.parsed.filter(([s]) => s === V1_SIG).length, 1, `${label}: no version-0 retry loop`);
    const v = evaluateCloseAudit({ amount_sol: 1, pnl_sol_net: 0.5, recorded_at: new Date(CLOSE_T * 1000).toISOString() }, { ...flows, wallet_history_complete: true });
    assert.equal(v.status, "incomplete", label);
    assert.equal(v.retry, true, label);
    assert.match(v.why, /1 wallet transaction\(s\) of this token unreadable/, label);
  }
  // The wallet's own token account (Token-2022 here) is one of the addresses a raw answer is checked against.
  assert.ok(walletTokenAccounts(PublicKey, W, MINT).includes(V1.transaction.message.accountKeys[7].pubkey));
});

test("close audit: a version-1 POSITION transaction that cannot be read counts as unreadable, as before", async () => {
  const bad = clone(V1); bad.meta.preBalances.pop();
  const calls = { raw: 0 };
  const conn = {
    getSignaturesForAddress: async (pk) => (pk.toBase58() === POS ? [{ signature: V1_SIG, blockTime: V1.blockTime, slot: V1.slot }] : []),
    getParsedTransaction: async () => { throw versionError(1); },
    _rpcRequest: async () => { calls.raw++; return { result: bad }; },
  };
  const flows = await fetchCloseFlows({ rpc: (fn) => fn(conn), PublicKey, wallet: W, positionAddress: POS, baseMint: MINT });
  assert.equal(flows.unreadable, 1);
  assert.equal(calls.raw, 1);
});

// ─── group audit ───
class FakeKey {
  constructor(addr) { this.addr = String(addr); }
  toBuffer() { return Buffer.from(this.addr); }
  toBase58() { return this.addr; }
  static findProgramAddressSync(seeds) { return [new FakeKey(`ata-${seeds[1].toString().slice(0, 9)}`)]; }
}
function groupChain(v1) {
  const calls = { parsed: [], raw: [] };
  const conn = {
    getSignaturesForAddress: async (pk) => {
      if (pk.addr === "P1") return [{ signature: "close", blockTime: CLOSE_T, slot: CLOSE_SLOT, err: null }];
      if (pk.addr === "ata-TokenzQdB") return [{ signature: V1_SIG, blockTime: V1.blockTime, slot: V1.slot, err: null }, { signature: "close", blockTime: CLOSE_T, slot: CLOSE_SLOT, err: null }];
      return [];
    },
    getParsedTransaction: async (sig, opts) => { calls.parsed.push([sig, opts]); if (sig === "close") return closeTx(CLOSE_T, CLOSE_SLOT); throw versionError(1); },
    _rpcRequest: async (method, params) => { calls.raw.push([method, params]); return v1(); },
  };
  return { rpc: (fn) => fn(conn), calls };
}
const group = { id: "38M2z4UC:P1", mint: MINT, members: [{ position: "P1", recorded_at: new Date(CLOSE_T * 1000).toISOString(), amount_sol: 1, pnl_sol_net: 0.5 }] };

test("group audit: a version-1 token-account transaction is read once and counted", async () => {
  const { rpc, calls } = groupChain(() => ({ result: clone(V1) }));
  const flows = await G.fetchGroupFlows({ rpc, PublicKey: FakeKey, wallet: W, group, session: {}, sleepMs: 0 });
  assert.deepEqual(calls.raw, [["getTransaction", V1_PARAMS]]);
  assert.equal(calls.parsed.filter(([s]) => s === V1_SIG).length, 1);
  assert.equal(flows.unreadable, 0);
  assert.equal(flows.unreadable_token, undefined);
  assert.equal(flows.tx_count, 2);
  assert.ok(Math.abs(flows.net_tokens) < 1e-9);
  assert.ok(Math.abs(flows.net_sol - (0.5 + 0.026292502)) < 1e-9);
});

test("group audit: a version-1 token-account transaction that cannot be read → group_incomplete with retry", async () => {
  const bad = clone(V1); bad.meta.postBalances.pop();
  const { rpc, calls } = groupChain(() => ({ result: bad }));
  const flows = await G.fetchGroupFlows({ rpc, PublicKey: FakeKey, wallet: W, group, session: {}, sleepMs: 0 });
  assert.equal(calls.raw.length, 1);
  assert.equal(flows.unreadable_token, 1);
  assert.equal(flows.tx_count, 1);
  const v = G.evaluateGroupAudit({ ...group, members: [...group.members, { position: "P2", recorded_at: group.members[0].recorded_at, amount_sol: 1, pnl_sol_net: 0 }] }, { ...flows, history_complete: true });
  assert.equal(v.status, "group_incomplete");
  assert.equal(v.retry, true);
  assert.match(v.why, /1 token-account transaction\(s\) unreadable \(version-1 transaction cannot be classified: postBalances/);
});

// ─── entry cost ───
test("entry cost: a version-1 position transaction is read once with its inner instructions required", async () => {
  for (const [label, answer, unreadable] of [["complete", clone(V1), 0], ["no inner instructions", (() => { const t = clone(V1); delete t.meta.innerInstructions; return t; })(), 1]]) {
    const calls = { parsed: 0, raw: [] };
    const conn = {
      getSignaturesForAddress: async () => [{ signature: V1_SIG, blockTime: V1.blockTime, slot: V1.slot }],
      getParsedTransaction: async () => { calls.parsed++; throw versionError(1); },
      _rpcRequest: async (m, p) => { calls.raw.push([m, p]); return { result: answer }; },
    };
    const out = await fetchEntryCostTxs({ rpc: (fn) => fn(conn), PublicKey, wallet: W, positionAddress: POS, baseMint: MINT });
    assert.equal(calls.parsed, 1, label);
    assert.deepEqual(calls.raw, [["getTransaction", V1_PARAMS]], label);
    assert.equal(out.unreadable, unreadable, label);
    assert.equal(out.posTxs.length, 1 - unreadable, label);
  }
});

// ─── swap outcome ───
test("swap outcome: a version-1 swap gives the landed output and fee from one raw read, no 4 × 800 ms loop", async () => {
  const calls = { parsed: 0, raw: [] };
  const conn = {
    getParsedTransaction: async () => { calls.parsed++; throw versionError(1); },
    _rpcRequest: async (m, p) => { calls.raw.push([m, p]); return { result: clone(V1) }; },
  };
  const t0 = Date.now();
  const got = await fetchSwapTxOutcome(conn, V1_SIG, { wallet: W, outputMint: WSOL });
  assert.ok(Date.now() - t0 < 500, "no retry delay");
  assert.equal(calls.parsed, 1);
  assert.deepEqual(calls.raw, [["getTransaction", V1_PARAMS]]);
  assert.equal(got.fee_lamports, 24994);
  assert.deepEqual(got.landed, swapLandedOutput(V1, W, WSOL));
  // native +26,292,502 lamports, plus the fee the wallet paid; no wSOL or route rent
  assert.deepEqual(got.landed, { amount_raw: 26292502 + 24994, fee_lamports: 24994, fee_paid_by_wallet: true, route_rent_lamports: 0 });
});

test("swap outcome: an unreadable version-1 swap falls back to the quote at once; version-0 path unchanged", async () => {
  const bad = clone(V1); bad.meta.preBalances.pop();
  let parsed = 0;
  const conn = { getParsedTransaction: async () => { parsed++; throw versionError(1); }, _rpcRequest: async () => ({ result: bad }) };
  const t0 = Date.now();
  assert.deepEqual(await fetchSwapTxOutcome(conn, V1_SIG, { wallet: W, outputMint: WSOL }), { fee_lamports: null, landed: null });
  assert.equal(parsed, 1);
  assert.ok(Date.now() - t0 < 500);
  // Version 0: a "not indexed yet" null then the transaction — same requests and result as before.
  const legacy = closeTx(CLOSE_T, CLOSE_SLOT);
  const seen = [];
  let n = 0;
  const c0 = { getParsedTransaction: async (s, o) => { seen.push([s, o]); return n++ === 0 ? null : legacy; }, _rpcRequest: async () => { throw new Error("must not be called"); } };
  const got = await fetchSwapTxOutcome(c0, "sig0", { wallet: W, outputMint: MINT, delayMs: 1 });
  assert.deepEqual(seen, [["sig0", { commitment: "confirmed", maxSupportedTransactionVersion: 0 }], ["sig0", { commitment: "confirmed", maxSupportedTransactionVersion: 0 }]]);
  assert.deepEqual(got, { fee_lamports: 5000, landed: swapLandedOutput(legacy, W, MINT) });
});
