process.env.OPENAI_API_KEY = "mock-key";
process.env.OPENROUTER_API_KEY = "mock-key";
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";
process.env.TELEGRAM_BOT_TOKEN = "test-token";
process.env.TELEGRAM_CHAT_ID = "1";

import { test } from "node:test";
import assert from "node:assert/strict";

// Plan 18 (2026-12-08): shorter, consistent Telegram texts — pinned here.
const sent = [];
globalThis.fetch = async (_url, init) => {
  sent.push(JSON.parse(init.body));
  return { ok: true, status: 200, json: async () => ({ ok: true, result: {} }), text: async () => "" };
};
const T = await import("../telegram.js");
const { setSolPriceUsd } = await import("../sol-price.js");
const { formatPvpAlert } = await import("../pvp.js");
const { formatHealthAlertLines } = await import("../position-alerts.js");
const last = () => sent.at(-1)?.text;

test("signed SOL/USD and token amounts", () => {
  setSolPriceUsd(140);
  assert.equal(T.fmtSignedSolUsd(-0.0412, -5.81), "−◎0.0412 (−$5.81)");
  assert.equal(T.fmtSignedSolUsd(0.0412, 5.81), "+◎0.0412 (+$5.81)");
  assert.equal(T.fmtSignedSolUsd(-0.01), "−◎0.0100 (−$1.40)", "USD derived from the SOL price");
  assert.equal(T.fmtSignedSolUsd(0.04, -5.81), "+◎0.0400 (−$5.81)", "true-USD PnL keeps its own sign");
  assert.equal(T.fmtTokenAmount(1234567.891), "1,234,568");
  assert.equal(T.fmtTokenAmount(12.3456), "12.35");
  assert.equal(T.fmtTokenAmount(0.00123456), "0.001235");
  assert.equal(T.fmtTokenAmount("0.1"), "0.1");
  assert.equal(T.fmtTokenAmount(null), "?");
  assert.equal(T.fmtTokenAmount("a<b"), "a&lt;b");
});

test("close notice: result under the title, 4–5 lines, sign before the symbol", async () => {
  setSolPriceUsd(140);
  await T.notifyClose({ pair: "QI-SOL", pnlSol: -0.0412, pnlUsd: -5.81, pnlPct: -10.05, deployedSol: 0.41, feesSol: 0.0031, holdTime: 200, reason: "stop loss: pnl -10.05% <= -10%", outcome: "failure", peakPnlPct: 4.1, owner: { adopted: false }, pool: "Pool111", tx: "Tx111" });
  assert.equal(last(),
    "🏁 <b>Closed Position</b> · 🤖 <code>QI-SOL</code>\n" +
    "🔴 <b>−◎0.0412 (−$5.81)</b> (-10.05%) · ⏱️ 3h 20m · peak +4.10%\n" +
    "• ◎0.4100 → ◎0.3688 · fees ◎0.0031 ($0.43)\n" +
    "• <i>stop loss: pnl -10.05% ≤ -10%</i>\n" +
    "🔗 <a href=\"https://app.meteora.ag/dlmm/Pool111\">pool</a> · <a href=\"https://solscan.io/tx/Tx111\">tx</a>");
  assert.equal(sent.at(-1).parse_mode, "HTML");
});

test("swap notice: two lines, readable amounts, slippage worded", async () => {
  await T.notifySwap({ inputSymbol: "PEPE", outputSymbol: "SOL", amountIn: 1234567.12345, amountOut: 0.3688, valueSol: 0.3688, valueUsd: 52, slippageUsd: 0.31, slippagePct: 0.6, owner: { adopted: true } });
  assert.equal(last(), "🔄 <b>Swapped</b> 🧑 <code>PEPE → SOL</code>\n• 1,234,567 PEPE → 0.3688 SOL · ◎0.3688 ($52.00)\n• slippage cost $0.31 (0.60%)");
  await T.notifySwap({ inputSymbol: "X", outputSymbol: "SOL", amountIn: 5, amountOut: 1, slippageUsd: -0.05 });
  assert.match(last(), /\n• better than market by \$0\.05$/);
});

test("PVP and health lines escape their dynamic text", () => {
  assert.equal(formatPvpAlert({ rival_name: "P<E>PE", rival_mint: "3xk2abcdefgh", rival_tvl: 18000.4, rival_holders: 412, rival_fees: 3.123 }),
    "⚔️ <b>PVP</b> rival <b>P&lt;E&gt;PE</b> (3xk2abcd…) · TVL $18,000 · 412 holders · fees ◎3.12");
  assert.deepEqual(formatHealthAlertLines([{ severity: "warn", message: "fee/TVL 4 -> 2 < 3" }]), ["   └ 🟠 <i>fee/TVL 4 -&gt; 2 &lt; 3</i>"]);
});
