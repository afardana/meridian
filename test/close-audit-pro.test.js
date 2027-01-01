// Close audit on DLMM Pro: real transactions of Meteora's app (version 1, test/fixtures/dlmm-pro-txs.json).
process.env.OPENAI_API_KEY = "mock-key";
process.env.PERSIST_BACKEND = "json";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const A = await import("../close-audit.js");
const FX = JSON.parse(fs.readFileSync(new URL("./fixtures/dlmm-pro-txs.json", import.meta.url), "utf8"));
const { open, close, reopen } = Object.fromEntries(Object.entries(FX.txs).map(([k, v]) => [k, v.tx]));
const MINT = "Dw6jWCK37paFMkwtN6A3sw8vLHRB3aL6ZCmXMXUg8eSS";
const SOL_PX = 4.9e-6;
const flowsOf = (walletTxs) => A.summarizeFlows({ posTxs: [open, close], walletTxs, wallet: FX.wallet, baseMint: MINT });
/** A wallet transaction that moves `tokens` of the mint and `sol`, built from the real reopen. */
function walletTx({ after, tokens, sol, logs }) {
  const tx = structuredClone(reopen);
  tx.blockTime = close.blockTime + after; tx.slot = close.slot + after * 5;
  tx.meta.fee = 0; tx.meta.logMessages = logs;
  const keys = tx.transaction.message.accountKeys.map((k) => String(k.pubkey ?? k));
  const i = keys.indexOf(FX.wallet);
  tx.meta.postBalances = [...tx.meta.preBalances]; tx.meta.postBalances[i] += Math.round(sol * 1e9);
  const held = tx.meta.preTokenBalances.find((b) => b.mint === MINT && b.owner === FX.wallet);
  const with_ = (n) => ({ ...held, uiTokenAmount: { ...held.uiTokenAmount, amount: String(Math.round(n * 1e6)), uiAmount: n, uiAmountString: String(n) } });
  tx.meta.preTokenBalances = [with_(1000)]; tx.meta.postTokenBalances = [with_(1000 + tokens)];
  return tx;
}
const SWAP = ["Program JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4 invoke [1]", "Program log: Instruction: Route"];
const PRO = "dPro1D5wiqnGMH8vMDG23jh35btTHoWdyqXjqkqxe8n";
const proLog = (name) => [`Program ${PRO} invoke [1]`, `Program log: Instruction: ${name}`, `Program ${PRO} success`];
const REMAINDER = 231.160585;

test("open and close are position operations; the SOL, the tokens and the sale make the wallet figure; the NFT is not the token", () => {
  for (const tx of [open, close, reopen]) assert.deepEqual([tx.version, A.isPositionOperation(tx), A.isLimitOrderOperation(tx)], [1, true, false]);
  const f = flowsOf([walletTx({ after: 5, tokens: -REMAINDER, sol: REMAINDER * SOL_PX, logs: SWAP }), reopen]);
  assert.ok(Math.abs(f.net_tokens) < 1e-6, "the next position, opened 20 s later with SOL only, is not counted");
  const wallet = f.net_sol + f.open_account_rent_sol;
  const v = A.evaluateCloseAudit({ pnl_sol_net: wallet, amount_sol: 2 }, f);
  assert.equal(v.status, "ok");
  assert.ok(Math.abs(v.net_sol - wallet) < 2e-6 && Math.abs(wallet - 0.0022296) < 1e-5, `${wallet}`);
});

test("a remainder put into a Pro limit order is not a sale for nothing", () => {
  const order = (name) => walletTx({ after: 30, tokens: -REMAINDER, sol: -0.002, logs: proLog(name) });
  for (const name of ["OpenLimitOrder", "CancelLimitOrder", "CloseLimitOrder"]) assert.equal(A.isLimitOrderOperation(order(name)), true, name);
  const f = flowsOf([order("OpenLimitOrder")]);
  assert.deepEqual([f.tail_cutoff_kind, Math.round(f.net_tokens)], ["limit_order", 231]);
  const v = A.evaluateCloseAudit({ pnl_sol_net: 0.002, amount_sol: 2 }, f);
  assert.notEqual(v.status, "mismatch");
  // the same names under another program say nothing
  assert.equal(A.isLimitOrderOperation(walletTx({ after: 30, tokens: 0, sol: 0, logs: proLog("OpenLimitOrder").map((l) => l.replace(PRO, "9".repeat(43))) })), false);
});

test("a second Pro position that moves the token while this one is open makes it unattributable", () => {
  const sibling = walletTx({ after: -60, tokens: -500, sol: 0, logs: proLog("AddLiquidityImbalance") });
  assert.equal(flowsOf([sibling]).sibling_position_ops, 1);
  assert.equal(A.evaluateCloseAudit({ pnl_sol_net: 0.002, amount_sol: 2 }, flowsOf([sibling])).status, "incomplete");
});
