// Token-2022 ScaledUiAmount (2026-12-21): the quantity the bot sells is the RAW token amount,
// never the RPC's scaled UI figure. OPENAI-SOL 2026-12-21: mint PreweJYE… (decimals 9, multiplier
// 1.4861347) — the wallet held raw 7,789,511 = 0.007789511 tokens, the RPC's uiAmount said
// 0.011576262, and the after-close swap asked Jupiter for 11,576,262 raw: "Insufficient funds".
import { Keypair, PublicKey, TransactionMessage, VersionedTransaction, Connection } from "@solana/web3.js";
import bs58 from "bs58";

const keypair = Keypair.generate();
process.env.OPENAI_API_KEY = "mock-key";
process.env.PERSIST_BACKEND = "json";
process.env.DRY_RUN = "false";
process.env.RPC_URL = "http://127.0.0.1:1";
process.env.WALLET_PRIVATE_KEY = bs58.encode(keypair.secretKey);

import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import {
  toRawBigInt, rawToDecimalString, rawToNumber, parsedTokenQuantity, sumTokenQuantities, isScaledUiBalance,
} from "../token-amount.js";
import { waitForCloseTokens, resolveExitSwapToken, remainderUsd } from "../exit-swap-wait.js";

const wallet = await import("../tools/wallet.js");
const { swapBaseToSolWithRetry, executeTool, sanitizeSwapToolArgs, SWAP_TOOL_INTERNAL_ONLY_ARGS } = await import("../tools/executor.js");
const { config } = await import("../config.js");

// The production reading (jsonParsed tokenAmount of the wallet's token account).
const OPENAI_MINT = "PreweJYECqtQwBtpxHL171nL2K6umo692gTm7Q3rpgF";
const OPENAI_TA = { amount: "7789511", decimals: 9, uiAmount: 0.011576262, uiAmountString: "0.011576262" };
// An ordinary mint: the UI figure is raw ÷ 10^decimals.
const PLAIN_MINT = Keypair.generate().publicKey.toBase58();
const PLAIN_TA = { amount: "2755780000", decimals: 6, uiAmount: 2755.78, uiAmountString: "2755.78" };

const realFetch = globalThis.fetch;
const proto = Connection.prototype;
const realProto = {};
for (const m of ["getParsedAccountInfo", "getBalance", "getParsedTokenAccountsByOwner"]) realProto[m] = proto[m];
after(() => { globalThis.fetch = realFetch; Object.assign(proto, realProto); });

function captureLogs() {
  const lines = [];
  const orig = console.error;
  console.error = (...a) => { lines.push(a.join(" ")); };
  return { lines, restore: () => { console.error = orig; } };
}

// ─── pure ────────────────────────────────────────────────────────────────────────────────────

test("raw → quantity is exact, and for an unscaled mint it is the SAME double as Number(uiAmountString)", () => {
  assert.equal(rawToDecimalString("7789511", 9), "0.007789511");
  assert.equal(rawToDecimalString("2755780000", 6), "2755.78");
  assert.equal(rawToDecimalString("5", 0), "5");
  assert.equal(rawToDecimalString("1000000", 6), "1");
  assert.equal(rawToDecimalString(0n, 9), "0");
  assert.equal(rawToDecimalString("1", 9), "0.000000001");
  assert.equal(rawToNumber("7789511", 9), 0.007789511);
  for (const bad of [null, undefined, "", "1.5", "-1", "abc", -1, 1.5, NaN]) assert.equal(toRawBigInt(bad), null, String(bad));
  assert.equal(rawToDecimalString("1", -1), null);
  assert.equal(rawToDecimalString("1", 1.5), null);
  // what the RPC prints for an unscaled mint: the exact quotient, trailing zeros trimmed — built
  // here by integer division (independent of the module), over raws up to well past 2^53.
  const uiString = (raw, d) => {
    const base = 10n ** BigInt(d);
    const whole = raw / base;
    const frac = (raw % base).toString().padStart(d, "0").replace(/0+$/, "");
    return d === 0 || !frac ? whole.toString() : `${whole}.${frac}`;
  };
  let seed = 123456789;
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed; };
  for (let i = 0; i < 5000; i++) {
    const d = rnd() % 13;
    const digits = 1 + (rnd() % 22);
    let s = "";
    for (let k = 0; k < digits; k++) s += String(rnd() % 10);
    const raw = BigInt(s);
    const fromUi = Number(uiString(raw, d));
    assert.equal(rawToNumber(raw, d), fromUi, `raw ${raw} decimals ${d}`);
    const q = sumTokenQuantities([parsedTokenQuantity({ amount: raw.toString(), decimals: d, uiAmountString: uiString(raw, d) })]);
    assert.equal(q.balance, fromUi);
    assert.equal(q.amount_raw, raw.toString());
    assert.equal(isScaledUiBalance(q.balance, q.ui_balance), false);
  }
});

test("the OPENAI reading: real quantity 0.007789511 (raw 7789511), UI figure 0.011576262 kept apart", () => {
  const q = parsedTokenQuantity(OPENAI_TA);
  assert.deepEqual(q, { raw: 7789511n, decimals: 9, ui: 0.011576262 });
  const s = sumTokenQuantities([q]);
  assert.deepEqual(s, { balance: 0.007789511, amount_raw: "7789511", decimals: 9, ui_balance: 0.011576262 });
  assert.equal(isScaledUiBalance(s.balance, s.ui_balance), true);
  // an answer without a raw amount falls back to the UI figure (old behaviour)
  assert.deepEqual(sumTokenQuantities([parsedTokenQuantity({ uiAmountString: "12.5" })]), { balance: 12.5, amount_raw: null, decimals: null, ui_balance: 12.5 });
  assert.deepEqual(sumTokenQuantities([parsedTokenQuantity({ uiAmount: 3 }), parsedTokenQuantity(PLAIN_TA)]).amount_raw, null, "mixed: no raw sum");
  // two accounts of one mint: exact raw sum
  assert.deepEqual(sumTokenQuantities([parsedTokenQuantity(OPENAI_TA), parsedTokenQuantity({ ...OPENAI_TA, amount: "1", uiAmountString: "0.000000001" })]).amount_raw, "7789512");
  assert.deepEqual(sumTokenQuantities([]), { balance: 0, amount_raw: null, decimals: null, ui_balance: 0 });
});

test("isZeroTokenAmount: the raw amount decides when present", () => {
  assert.equal(wallet.isZeroTokenAmount({ amount: "0", uiAmount: 0 }), true);
  assert.equal(wallet.isZeroTokenAmount({ amount: "0", uiAmount: 5 }), true);
  assert.equal(wallet.isZeroTokenAmount({ amount: "7", uiAmount: 0 }), false, "a multiplier of 0 does not make a funded account empty");
  assert.equal(wallet.isZeroTokenAmount({ uiAmount: 0 }), true);
  assert.equal(wallet.isZeroTokenAmount({ uiAmount: 1 }), false);
  assert.equal(wallet.isZeroTokenAmount(null), false);
});

// ─── tools/wallet.js reads ───────────────────────────────────────────────────────────────────

test("readWalletMintBalance returns the real quantity (+ raw); a plain mint reads the same number as before", async () => {
  const conn = wallet.getConnection();
  const saved = conn._rpcRequest;
  const answer = (...tas) => async () => ({ result: { context: { slot: 500 }, value: tas.map((ta) => ({ account: { data: { parsed: { info: { tokenAmount: ta } } } } })) } });
  try {
    conn._rpcRequest = answer(OPENAI_TA);
    assert.deepStrictEqual(await wallet.readWalletMintBalance(OPENAI_MINT, { minContextSlot: 400 }), {
      balance: 0.007789511, amount_raw: "7789511", decimals: 9, ui_balance: 0.011576262, behind: false, slot: 500, min_slot: 400,
    });
    conn._rpcRequest = answer(PLAIN_TA);
    const plain = await wallet.readWalletMintBalance(PLAIN_MINT);
    assert.deepStrictEqual(plain, { balance: 2755.78, amount_raw: "2755780000", decimals: 6, behind: false, slot: 500, min_slot: null });
    assert.equal(plain.balance, Number(PLAIN_TA.uiAmountString), "identical number for a plain mint");
    conn._rpcRequest = answer({ ...PLAIN_TA, amount: "0", uiAmount: 0, uiAmountString: "0" });
    assert.equal((await wallet.readWalletMintBalance(PLAIN_MINT)).balance, 0);
  } finally { conn._rpcRequest = saved; }
});

test("wallet snapshot: balance = raw ÷ 10^decimals with amountRaw; USD stays UI figure × price; a plain mint is unchanged", async () => {
  const PRICE = { [config.tokens.SOL]: 100, [OPENAI_MINT]: 300, [PLAIN_MINT]: 0.01 };
  proto.getBalance = async () => 2_000_000_000;
  proto.getParsedTokenAccountsByOwner = async (_o, { programId }) => ({
    value: String(programId) === "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
      ? [{ account: { lamports: 2039280, data: { parsed: { info: { mint: PLAIN_MINT, tokenAmount: PLAIN_TA } } } } }]
      : [
          { account: { lamports: 2074080, data: { parsed: { info: { mint: OPENAI_MINT, tokenAmount: OPENAI_TA } } } } },
          { account: { lamports: 2074080, data: { parsed: { info: { mint: "EmptyMint1111111111111111111111111111111111", tokenAmount: { amount: "0", decimals: 6, uiAmount: 0, uiAmountString: "0" } } } } } },
        ],
  });
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (!u.includes("datapi.jup.ag")) throw new Error(`unexpected request ${u.slice(0, 60)}`);
    const ids = new URL(u).searchParams.get("query").split(",");
    return { ok: true, status: 200, json: async () => ids.filter((id) => PRICE[id] != null).map((id) => ({ id, usdPrice: PRICE[id] })) };
  };
  try {
    const snap = await wallet.fetchRpcWalletSnapshot(keypair.publicKey.toBase58());
    const by = Object.fromEntries(snap.balances.map((b) => [b.mint, b]));
    assert.equal(Object.keys(by).length, 3, "SOL + the two funded mints (the empty account is not listed)");
    // plain mint: every number as before
    assert.equal(by[PLAIN_MINT].balance, Number(PLAIN_TA.uiAmountString));
    assert.equal(by[PLAIN_MINT].amountRaw, "2755780000");
    assert.equal(by[PLAIN_MINT].decimals, 6);
    assert.equal(by[PLAIN_MINT].uiBalance, by[PLAIN_MINT].balance);
    assert.equal(by[PLAIN_MINT].usdValue, Number(PLAIN_TA.uiAmountString) * 0.01);
    // scaled mint: real quantity, raw kept, USD as before (UI × price)
    assert.equal(by[OPENAI_MINT].balance, 0.007789511);
    assert.equal(by[OPENAI_MINT].amountRaw, "7789511");
    assert.equal(by[OPENAI_MINT].uiBalance, 0.011576262);
    assert.equal(by[OPENAI_MINT].usdValue, 0.011576262 * 300);
    // a fresh primary-RPC reading replaces the pooled figure, raw included
    const over = await wallet.fetchRpcWalletSnapshot(keypair.publicKey.toBase58(), { mintOverride: { mint: OPENAI_MINT, balance: 0.008, amount_raw: "8000000", decimals: 9, ui_balance: 0.0118890776 } });
    const o = over.balances.find((b) => b.mint === OPENAI_MINT);
    assert.deepEqual([o.balance, o.amountRaw, o.decimals, o.uiBalance], [0.008, "8000000", 9, 0.0118890776]);
    // an override without a raw amount (older callers): balance only, UI = balance
    const bare = await wallet.fetchRpcWalletSnapshot(keypair.publicKey.toBase58(), { mintOverride: { mint: PLAIN_MINT, balance: 31.55 } });
    const b = bare.balances.find((x) => x.mint === PLAIN_MINT);
    assert.deepEqual([b.balance, b.amountRaw, b.uiBalance, b.usdValue], [31.55, null, 31.55, 31.55 * 0.01]);
    const gone = await wallet.fetchRpcWalletSnapshot(keypair.publicKey.toBase58(), { mintOverride: { mint: PLAIN_MINT, balance: 0 } });
    assert.equal(gone.balances.some((x) => x.mint === PLAIN_MINT), false);
    // getWalletBalances: the token objects every caller (and the model) sees
    const cap = captureLogs();
    let wb;
    try { wb = await wallet.getWalletBalances({}); } finally { cap.restore(); }
    assert.equal(wb.error, undefined);
    const tok = Object.fromEntries(wb.tokens.map((t) => [t.mint, t]));
    assert.deepEqual(tok[OPENAI_MINT], { mint: OPENAI_MINT, symbol: OPENAI_MINT.slice(0, 8), balance: 0.007789511, amount_raw: "7789511", decimals: 9, ui_balance: 0.011576262, usd: 3.47 });
    assert.deepEqual(tok[PLAIN_MINT], { mint: PLAIN_MINT, symbol: PLAIN_MINT.slice(0, 8), balance: 2755.78, amount_raw: "2755780000", decimals: 6, usd: 27.56 });
    assert.deepEqual(tok[config.tokens.SOL], { mint: config.tokens.SOL, symbol: "SOL", balance: 2, usd: 200 });
  } finally { globalThis.fetch = realFetch; proto.getBalance = realProto.getBalance; proto.getParsedTokenAccountsByOwner = realProto.getParsedTokenAccountsByOwner; }
});

// ─── swapToken / getSwapQuote ────────────────────────────────────────────────────────────────

function unsignedTxBase64() {
  const msg = new TransactionMessage({ payerKey: keypair.publicKey, recentBlockhash: bs58.encode(Buffer.alloc(32, 7)), instructions: [] }).compileToV0Message();
  return Buffer.from(new VersionedTransaction(msg).serialize()).toString("base64");
}
function jupiter() {
  const calls = { orders: [], executes: 0, decimalsLookups: 0 };
  proto.getParsedAccountInfo = async () => { calls.decimalsLookups++; return { value: { data: { parsed: { info: { decimals: 6 } } } } }; };
  const res = (body) => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) });
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("/swap/v2/order")) {
      calls.orders.push(Object.fromEntries(new URL(u).searchParams));
      return res({ transaction: unsignedTxBase64(), requestId: "r1", inAmount: "1", outAmount: "5000", feeBps: 10 });
    }
    if (u.includes("/swap/v2/execute")) { calls.executes++; return res({ status: "Failed", error: "test stops here", code: 1 }); }
    throw new Error(`unexpected request ${u.slice(0, 60)}`);
  };
  return calls;
}

test("swapToken: amount_raw goes to /order exactly, with no decimals lookup; a token amount is converted as before", async () => {
  const cap = captureLogs();
  try {
    let calls = jupiter();
    await wallet.swapToken({ input_mint: OPENAI_MINT, output_mint: "SOL", amount: 0.007789511, amount_raw: "7789511" });
    assert.equal(calls.orders.length, 1);
    assert.equal(calls.orders[0].amount, "7789511", "the raw the wallet holds — not 11576262");
    assert.equal(calls.orders[0].inputMint, OPENAI_MINT);
    assert.equal(calls.decimalsLookups, 0, "no RPC call for the decimals");
    // plain mint, sell-all: the same /order amount string as the old amount × 10^decimals path
    calls = jupiter();
    await wallet.swapToken({ input_mint: PLAIN_MINT, output_mint: "SOL", amount: 2755.78, amount_raw: "2755780000" });
    const viaRaw = calls.orders[0].amount;
    calls = jupiter();
    await wallet.swapToken({ input_mint: PLAIN_MINT, output_mint: "SOL", amount: 2755.78 });
    assert.equal(calls.decimalsLookups, 1, "the token-amount path still looks the decimals up");
    assert.equal(calls.orders[0].amount, viaRaw);
    assert.equal(viaRaw, "2755780000");
    // a bigint is accepted; junk is refused before any request
    calls = jupiter();
    await wallet.swapToken({ input_mint: PLAIN_MINT, output_mint: "SOL", amount: 1, amount_raw: 123456789012345678901234567890n });
    assert.equal(calls.orders[0].amount, "123456789012345678901234567890");
    for (const bad of ["12.5", "-3", "abc", "0", 12.5]) {
      calls = jupiter();
      const out = await wallet.swapToken({ input_mint: PLAIN_MINT, output_mint: "SOL", amount: 1, amount_raw: bad });
      assert.equal(out.success, false, String(bad));
      assert.match(out.error, /Invalid amount_raw/);
      assert.equal(calls.orders.length, 0);
    }
  } finally { cap.restore(); globalThis.fetch = realFetch; proto.getParsedAccountInfo = realProto.getParsedAccountInfo; }
});

test("swap_token tool: a model cannot pass amount_raw (or any internal-only option) — only internal callers can", async () => {
  assert.deepEqual([...SWAP_TOOL_INTERNAL_ONLY_ARGS], ["amount_raw", "after_execute"]);
  assert.deepEqual(sanitizeSwapToolArgs({ input_mint: "A", output_mint: "B", amount: 1.5, amount_raw: "999999999999", after_execute: () => {}, slippage_bps: 50 }), { input_mint: "A", output_mint: "B", amount: 1.5, slippage_bps: 50 });
  assert.deepEqual(sanitizeSwapToolArgs({ input_mint: "A", output_mint: "B", amount: 1 }), { input_mint: "A", output_mint: "B", amount: 1 });
  assert.equal(sanitizeSwapToolArgs(null), null);
  const args = { input_mint: "A", amount_raw: "5" };
  sanitizeSwapToolArgs(args);
  assert.equal(args.amount_raw, "5", "the caller's object is not mutated");
  // through the real tool dispatch: the /order amount is the token amount × 10^decimals, not the supplied raw
  const cap = captureLogs();
  try {
    const calls = jupiter();
    await executeTool("swap_token", { input_mint: PLAIN_MINT, output_mint: "SOL", amount: 2.5, amount_raw: "999999999999" });
    assert.equal(calls.orders.length, 1);
    assert.equal(calls.orders[0].amount, "2500000", "2.5 tokens at 6 decimals — the model-supplied amount_raw was dropped");
    assert.equal(calls.decimalsLookups, 1);
  } finally { cap.restore(); globalThis.fetch = realFetch; proto.getParsedAccountInfo = realProto.getParsedAccountInfo; }
  const src = fs.readFileSync(new URL("../tools/executor.js", import.meta.url), "utf8");
  assert.match(src, /swap_token: \(args\) => swapToken\(sanitizeSwapToolArgs\(args\)\),/);
});

test("getSwapQuote: a raw digit string is sent exactly; a numeric amount_raw is floored as before", async () => {
  try {
    let calls = jupiter();
    await wallet.getSwapQuote({ input_mint: OPENAI_MINT, output_mint: "SOL", amount: 0.007789511, amount_raw: "7789511" });
    assert.equal(calls.orders[0].amount, "7789511");
    assert.equal(calls.decimalsLookups, 0);
    calls = jupiter();
    await wallet.getSwapQuote({ input_mint: OPENAI_MINT, output_mint: "SOL", amount_raw: 12345.9, skip_taker: true });
    assert.equal(calls.orders[0].amount, "12345");
    calls = jupiter();
    await wallet.getSwapQuote({ input_mint: PLAIN_MINT, output_mint: "SOL", amount: 2755.78 });
    assert.equal(calls.orders[0].amount, "2755780000");
  } finally { globalThis.fetch = realFetch; proto.getParsedAccountInfo = realProto.getParsedAccountInfo; }
});

// ─── the sell-all path ───────────────────────────────────────────────────────────────────────

function sellDeps({ tokens, fresh = null, pooledError = false }) {
  const calls = { swaps: [], quotes: [], pooled: [], sleeps: [] };
  let sold = false;
  return {
    calls,
    deps: {
      now: () => 0,
      sleep: async (ms) => { calls.sleeps.push(ms); },
      getSolPriceUsd: () => 100,
      readWalletMintBalance: async () => (sold ? { balance: 0, behind: false, slot: 9 } : { ...fresh, behind: false, slot: 9 }),
      getWalletBalances: async (opts = {}) => {
        calls.pooled.push(opts);
        return pooledError ? { sol: 0, sol_price: 0, tokens: [], error: "rpc down" } : { sol_price: 100, tokens };
      },
      getSwapQuote: async (a) => { calls.quotes.push(a); return { out_amount: null }; },
      swapToken: async (a) => { calls.swaps.push(a); sold = true; return { success: true, tx: "Sig", amount_out: 20_000_000 }; },
      sendHTML: async () => {},
    },
  };
}
const OPENAI_TOKEN = { mint: OPENAI_MINT, symbol: "OPENAI", balance: 0.007789511, amount_raw: "7789511", decimals: 9, ui_balance: 0.011576262, usd: 3.47 };
const PLAIN_TOKEN = { mint: PLAIN_MINT, symbol: "PLAIN", balance: 2755.78, amount_raw: "2755780000", decimals: 6, usd: 22.25 };

test("sell-all (after close, after claim, dust sweep): the raw amount is what is sold", async () => {
  config.management.exitSwapGuardEnabled = true;
  config.management.swapSlippageCapEnabled = true;
  config.management.swapSlippageCapBps = 500;
  config.management.dustSweepMaxUsd = 25;
  for (const label of ["after close", "after claim", "dust sweep"]) {
    // the production case
    let s = sellDeps({ tokens: [OPENAI_TOKEN] });
    let cap = captureLogs();
    let out;
    try { out = await swapBaseToSolWithRetry(OPENAI_MINT, label, { deps: s.deps }); } finally { cap.restore(); }
    assert.equal(out.swapped, true, label);
    assert.deepEqual(s.calls.swaps, [{ input_mint: OPENAI_MINT, output_mint: "SOL", amount: 0.007789511, amount_raw: "7789511", slippage_bps: null }], label);
    assert.equal(s.calls.quotes.length, 0, "USD basis unverified for a scaled mint: no impact hold");
    assert.match(cap.lines.join("\n"), /\[EXIT_SWAP\] OPENAI: scaled-UI mint \(RPC UI figure 0\.0116 vs 0\.00779 tokens held, raw 7789511\) — selling the real quantity/);
    // a plain mint: guard quote and slippage cap as before, now with the exact raw
    s = sellDeps({ tokens: [PLAIN_TOKEN] });
    cap = captureLogs();
    try { out = await swapBaseToSolWithRetry(PLAIN_MINT, label, { deps: s.deps }); } finally { cap.restore(); }
    assert.deepEqual(s.calls.swaps, [{ input_mint: PLAIN_MINT, output_mint: "SOL", amount: 2755.78, amount_raw: "2755780000", slippage_bps: 500 }], label);
    assert.deepEqual(s.calls.quotes, [{ input_mint: PLAIN_MINT, output_mint: "SOL", amount: 2755.78, amount_raw: "2755780000" }], label);
    assert.doesNotMatch(cap.lines.join("\n"), /scaled-UI mint/);
    // a snapshot without raw amounts (older shape): the call is exactly the old one
    s = sellDeps({ tokens: [{ mint: PLAIN_MINT, symbol: "PLAIN", balance: 2755.78, usd: 22.25 }] });
    cap = captureLogs();
    try { out = await swapBaseToSolWithRetry(PLAIN_MINT, label, { deps: s.deps }); } finally { cap.restore(); }
    assert.deepEqual(s.calls.swaps, [{ input_mint: PLAIN_MINT, output_mint: "SOL", amount: 2755.78, slippage_bps: 500 }], label);
    assert.deepEqual(s.calls.quotes, [{ input_mint: PLAIN_MINT, output_mint: "SOL", amount: 2755.78 }], label);
  }
});

test("after close with the fresh primary-RPC reading: its raw amount reaches the snapshot override and survives a failed snapshot", async () => {
  const fresh = { balance: 0.007789511, amount_raw: "7789511", decimals: 9, ui_balance: 0.011576262 };
  // snapshot ok: the override carries the raw amount
  let s = sellDeps({ tokens: [OPENAI_TOKEN], fresh });
  let cap = captureLogs();
  try { await swapBaseToSolWithRetry(OPENAI_MINT, "after close", { expectedTokens: 0.0078, minContextSlot: 5, deps: s.deps }); } finally { cap.restore(); }
  assert.deepEqual(s.calls.pooled[0], { mintOverride: { mint: OPENAI_MINT, balance: 0.007789511, amount_raw: "7789511", decimals: 9, ui_balance: 0.011576262 } });
  assert.equal(s.calls.swaps[0].amount_raw, "7789511");
  // snapshot failed: the fresh reading is sold, raw amount included
  s = sellDeps({ tokens: [], fresh, pooledError: true });
  cap = captureLogs();
  let out;
  try { out = await swapBaseToSolWithRetry(OPENAI_MINT, "after close", { expectedTokens: 0.0078, minContextSlot: 5, deps: s.deps }); } finally { cap.restore(); }
  assert.equal(out.swapped, true);
  assert.deepEqual(s.calls.swaps, [{ input_mint: OPENAI_MINT, output_mint: "SOL", amount: 0.007789511, amount_raw: "7789511", slippage_bps: null }]);
});

test("the wait compares the REAL quantity with the close's expectation and hands the raw amount on", async () => {
  // The scaled UI figure (0.0116) would have met a 0.0105-token expectation; the real 0.00779 does not.
  const reads = [];
  const r = await waitForCloseTokens({
    mint: OPENAI_MINT, symbol: "OPENAI", expectedTokens: 0.0105, minContextSlot: 5,
    readBalance: async () => { reads.push(1); return { balance: 0.007789511, amount_raw: "7789511", decimals: 9, ui_balance: 0.011576262, behind: false, slot: 9 }; },
    sleep: async () => {}, now: () => 0,
  });
  assert.deepEqual(r, { balance: 0.007789511, amount_raw: "7789511", decimals: 9, ui_balance: 0.011576262, caught_up: false, final_at_slot: true, tries: 1, waited_ms: 0, waited: false });
  // a reading without raw fields gives exactly the old result shape
  const old = await waitForCloseTokens({ mint: PLAIN_MINT, expectedTokens: 100, readBalance: async () => ({ balance: 100, behind: false }), sleep: async () => {}, now: () => 0 });
  assert.deepEqual(old, { balance: 100, caught_up: true, final_at_slot: false, tries: 1, waited_ms: 0, waited: false });
  // the strict resolver keeps the raw amount of a fresh reading when the snapshot failed
  const t = resolveExitSwapToken({ balances: { tokens: [], error: "x" }, baseMint: OPENAI_MINT, mintOverride: { mint: OPENAI_MINT, balance: 0.007789511, amount_raw: "7789511", decimals: 9, ui_balance: 0.011576262 } });
  assert.deepEqual(t.token, { mint: OPENAI_MINT, symbol: OPENAI_MINT.slice(0, 8), balance: 0.007789511, amount_raw: "7789511", decimals: 9, ui_balance: 0.011576262, usd: null });
});

test("remainder alert figure: a scaled-UI mint is valued at the pool price, not at UI-based USD ÷ real balance", async () => {
  // plain mint: the swap's own reading, exactly as before (with or without a pool price)
  const plain = { balance: 2000, usd: 20 };
  assert.equal(remainderUsd({ remainderTokens: 500, swappedToken: plain }), 5);
  assert.equal(remainderUsd({ remainderTokens: 500, swappedToken: plain, refPriceSol: 0.0002, solPriceUsd: 100 }), 5);
  assert.equal(remainderUsd({ remainderTokens: 500, swappedToken: { ...plain, ui_balance: 2000 }, refPriceSol: 0.0002, solPriceUsd: 100 }), 5, "ui_balance equal to balance is not a scaled mint");
  // the OPENAI token: usd 3.47 is 0.011576262 (UI) × $300; half of the REAL balance remains
  const scaled = { balance: 0.007789511, ui_balance: 0.011576262, usd: 3.47 };
  const rem = 0.007789511 / 2;
  const pool = remainderUsd({ remainderTokens: rem, swappedToken: scaled, refPriceSol: 3, solPriceUsd: 100 });
  assert.ok(Math.abs(pool - rem * 3 * 100) < 1e-12, "pool price × SOL price per real token");
  // no pool price: the swap's own reading is all there is (consistent with token.usd, UI multiplier included)
  assert.ok(Math.abs(remainderUsd({ remainderTokens: rem, swappedToken: scaled }) - 3.47 / 2) < 1e-12);
  assert.equal(remainderUsd({ remainderTokens: 0, swappedToken: scaled, refPriceSol: 3, solPriceUsd: 100 }), 0);
  assert.equal(remainderUsd({ remainderTokens: null, swappedToken: scaled }), null);
  // an unpriced token valued at the pool price is labelled on the record; a market-priced one is not
  const L = await import("../lessons.js");
  const rec = (extra) => L.applyExitSwapOutcome({ pnl_sol: 0.01, pnl_usd: 1 }, { sol_received: 0.19, sol_received_source: "quote", market_usd: 20, value_usd: 19, tokens_swapped: 5000, ref_price_sol: 0.00004, ...extra }).exit_swap;
  assert.equal(rec({ market_usd_source: "pool_price" }).market_usd_source, "pool_price");
  assert.equal("market_usd_source" in rec({}), false);
  assert.equal("market_usd_source" in rec({ market_usd_source: null }), false);
  assert.equal("market_usd_source" in rec({ market_usd: null, market_usd_source: "pool_price" }), false, "no mark, no label");
  const src = fs.readFileSync(new URL("../tools/executor.js", import.meta.url), "utf8");
  assert.equal(src.split("market_usd_source: token?.usd_source ?? null,").length - 1, 2, "both record sites pass it");
});

test("wiring: no sell or balance path reads uiAmount as the quantity any more", () => {
  const w = fs.readFileSync(new URL("../tools/wallet.js", import.meta.url), "utf8");
  const code = w.split("\n").filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join("\n");
  // the only uiAmount readers left in tools/wallet.js: the burn log fallback and the zero check without a raw amount
  const uses = code.split("\n").filter((l) => /uiAmount/.test(l)).map((l) => l.trim());
  assert.deepEqual(uses, [
    "const uiAmount = rawToNumber(amountRaw, decimals) ?? balanceInfo.value.uiAmount ?? 0;",
    "log(\"wallet\", `Burning ${uiAmount} (${amountRaw.toString()}) tokens of mint ${mintStr} in ${ata.toString()}`);",
    "burnedAmount: uiAmount,",
    "return amt?.uiAmount === 0;",
  ]);
  const ex = fs.readFileSync(new URL("../tools/executor.js", import.meta.url), "utf8");
  assert.match(ex, /const swapArgs = \{ input_mint: baseMint, output_mint: "SOL", amount: token\.balance, \.\.\.\(sellRaw \? \{ amount_raw: sellRaw \} : \{\}\), slippage_bps: capBps \};/);
});
