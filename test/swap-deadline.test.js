// Efficiency review T1 (2026-12-01), the swap endpoints. /order (quote + unsigned transaction) gets
// an 8 s deadline: nothing is signed or sent before it answers, so a timeout is an ordinary failed
// request. /execute (the SIGNED transaction) gets none: Jupiter may still land a swap whose request
// the bot gave up on, and a "failed" there would make the retry loop ask for a second order.
import { Keypair, PublicKey, TransactionMessage, VersionedTransaction, Connection } from "@solana/web3.js";
import bs58 from "bs58";

const keypair = Keypair.generate();
process.env.OPENAI_API_KEY = "mock-key";
process.env.PERSIST_BACKEND = "json";
process.env.DRY_RUN = "false";
process.env.RPC_URL = "http://127.0.0.1:1";
process.env.WALLET_PRIVATE_KEY = bs58.encode(keypair.secretKey);

import { test, after, mock } from "node:test";
import assert from "node:assert/strict";

const wallet = await import("../tools/wallet.js");
const { swapBaseToSolWithRetry } = await import("../tools/executor.js");
const { isHttpDeadlineError } = await import("../http-deadline.js");
const { config } = await import("../config.js");

const realFetch = globalThis.fetch;
const realGetParsed = Connection.prototype.getParsedAccountInfo;
// Decimals lookup for a non-SOL input: answered locally, no RPC.
Connection.prototype.getParsedAccountInfo = async () => ({ value: { data: { parsed: { info: { decimals: 6 } } } } });
after(() => {
  globalThis.fetch = realFetch;
  Connection.prototype.getParsedAccountInfo = realGetParsed;
});

const flush = async (n = 40) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
const MINT = Keypair.generate().publicKey.toBase58();

function unsignedTxBase64() {
  const msg = new TransactionMessage({
    payerKey: keypair.publicKey,
    recentBlockhash: bs58.encode(Buffer.alloc(32, 7)),
    instructions: [],
  }).compileToV0Message();
  return Buffer.from(new VersionedTransaction(msg).serialize()).toString("base64");
}
const orderBody = () => ({ transaction: unsignedTxBase64(), requestId: "req-1", inAmount: "1000000", outAmount: "5000", feeBps: 10 });
const res = (body, status = 200) => ({ ok: status === 200, status, json: async () => body, text: async () => JSON.stringify(body) });

/** Route /order and /execute to per-test handlers; records every call. */
function jupiter({ order, execute }) {
  const calls = { order: 0, execute: 0, other: 0 };
  globalThis.fetch = (url, init) => {
    const u = String(url);
    if (u.includes("/swap/v2/order")) { calls.order++; return order(calls.order, init); }
    if (u.includes("/swap/v2/execute")) { calls.execute++; return execute(calls.execute, init); }
    calls.other++;
    return Promise.reject(new Error(`unexpected request ${new URL(u).host}`));
  };
  return calls;
}
const never = () => new Promise(() => {});

test("getSwapQuote: a stalled /order throws HTTP_DEADLINE at 8 s (callers fail open)", async () => {
  assert.equal(wallet.JUPITER_ORDER_TIMEOUT_MS, 8000);
  const calls = jupiter({ order: never, execute: never });
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  try {
    let out = null;
    wallet.getSwapQuote({ input_mint: "SOL", output_mint: MINT, amount: 0.1, skip_taker: true })
      .then((v) => { out = { v }; }, (e) => { out = { e }; });
    await flush();
    mock.timers.tick(7999); await flush();
    assert.equal(out, null);
    mock.timers.tick(1); await flush();
    assert.ok(isHttpDeadlineError(out?.e), String(out?.e));
    assert.ok(!/x-api-key|\?/.test(out.e.message), "no query string or header in the message");
    assert.equal(calls.order, 1);
  } finally {
    mock.timers.reset();
  }
});

test("swapToken: a stalled /order ends in the failure result at 8 s; nothing is signed or executed", async () => {
  const calls = jupiter({ order: never, execute: never });
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  try {
    let out = null;
    wallet.swapToken({ input_mint: "SOL", output_mint: MINT, amount: 0.1 }).then((v) => { out = v; });
    await flush();
    mock.timers.tick(7999); await flush();
    assert.equal(out, null);
    mock.timers.tick(1); await flush();
    assert.equal(out?.success, false);
    assert.match(out.error, /Jupiter order: no answer from api\.jup\.ag within 8000 ms/);
    assert.equal(calls.execute, 0);
  } finally {
    mock.timers.reset();
  }
});

test("swapToken / getSwapQuote: a 429 whose body read runs past the deadline still reports 429 (the retry loop's rate-limit back-off keys on it)", async () => {
  const stalled429 = () => Promise.resolve({ ok: false, status: 429, statusText: "Too Many Requests", text: () => new Promise(() => {}), json: () => new Promise(() => {}) });
  const calls = jupiter({ order: stalled429, execute: never });
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  try {
    let out = null;
    wallet.swapToken({ input_mint: "SOL", output_mint: MINT, amount: 0.1 }).then((v) => { out = v; });
    await flush();
    mock.timers.tick(8000); await flush();
    assert.equal(out?.success, false);
    assert.match(out.error, /Swap V2 order failed: 429 \(body not read: deadline\)/);
    assert.ok(/\b429\b/.test(out.error), "isRateLimited (executor.js) matches it");
    let q = null;
    wallet.getSwapQuote({ input_mint: "SOL", output_mint: MINT, amount: 0.1, skip_taker: true }).then((v) => { q = { v }; }, (e) => { q = { e }; });
    await flush();
    mock.timers.tick(8000); await flush();
    assert.match(String(q?.e?.message), /Swap V2 quote failed: 429 \(body not read: deadline\)/);
    assert.equal(calls.execute, 0);
  } finally {
    mock.timers.reset();
  }
});

test("swapToken: a stalled /execute is never turned into a failure, so nothing asks for a second order", async () => {
  let releaseExecute;
  const calls = jupiter({
    order: () => Promise.resolve(res(orderBody())),
    execute: () => new Promise((resolve) => { releaseExecute = resolve; }),
  });
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  try {
    let out = null;
    wallet.swapToken({ input_mint: "SOL", output_mint: MINT, amount: 0.1 }).then((v) => { out = v; });
    await flush();
    assert.equal(calls.order, 1);
    assert.equal(calls.execute, 1);
    for (let i = 0; i < 10; i++) { mock.timers.tick(60_000); await flush(); }
    assert.equal(out, null, "still waiting for Jupiter's answer after 10 min (no deadline on /execute)");
    assert.equal(calls.order, 1);
    // Jupiter finally answers with a refusal: only now is it a failed swap.
    releaseExecute(res({ error: "x" }, 500));
    await flush();
    assert.equal(out?.success, false);
    assert.equal(calls.order, 1);
  } finally {
    mock.timers.reset();
  }
});

test("swapBaseToSolWithRetry: while /execute is stalled the retry loop never requests a second order", async () => {
  let releaseExecute;
  const calls = jupiter({
    order: () => Promise.resolve(res(orderBody())),
    execute: (n) => n === 1 ? new Promise((resolve) => { releaseExecute = resolve; }) : Promise.resolve(res({ error: "x" }, 500)),
  });
  const saved = { ...config.management };
  config.management.autoSwapRetryAttempts = 3;
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  try {
    let out = null;
    swapBaseToSolWithRetry(MINT, "after close", {
      urgent: true,
      deps: {
        getWalletBalances: async () => ({ tokens: [{ mint: MINT, balance: 1000, usd: 50, symbol: "TKN" }], sol_price: 100 }),
        getSwapQuote: async () => ({ out_amount: null }),
        sleep: async () => {},
      },
    }).then((v) => { out = v; });
    await flush();
    assert.equal(calls.order, 1);
    assert.equal(calls.execute, 1);
    for (let i = 0; i < 20; i++) { mock.timers.tick(30_000); await flush(); }
    assert.equal(out, null, "the first attempt is still waiting on /execute");
    assert.equal(calls.order, 1, "no second order while the signed swap may still land");
    releaseExecute(res({ error: "x" }, 500));
    await flush(200);
    // An explicit refusal from Jupiter is a failed swap (the existing retry policy then applies).
    assert.ok(out, "settles once Jupiter answers");
    assert.equal(calls.order, 3);
  } finally {
    mock.timers.reset();
    Object.assign(config.management, saved);
  }
});

test("swapBaseToSolWithRetry: a stalled /order fails the attempt at 8 s and the retry asks again (nothing was signed)", async () => {
  const calls = jupiter({ order: (n) => n === 1 ? never() : Promise.resolve(res({ errorMessage: "no route" })), execute: never });
  const saved = { ...config.management };
  config.management.autoSwapRetryAttempts = 2;
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  try {
    let out = null;
    swapBaseToSolWithRetry(MINT, "after close", {
      urgent: true,
      deps: {
        getWalletBalances: async () => ({ tokens: [{ mint: MINT, balance: 1000, usd: 50, symbol: "TKN" }], sol_price: 100 }),
        getSwapQuote: async () => ({ out_amount: null }),
        sleep: async () => {},
      },
    }).then((v) => { out = v; });
    await flush();
    assert.equal(calls.order, 1);
    mock.timers.tick(8000);
    await flush(200);
    assert.equal(calls.execute, 0);
    assert.equal(calls.order, 2);
    assert.deepEqual(out, { swapped: false, result: null, token: null });
  } finally {
    mock.timers.reset();
    Object.assign(config.management, saved);
  }
});

test("source check: /execute is a plain fetch with no signal or deadline", async () => {
  const fs = await import("node:fs");
  const src = fs.readFileSync(new URL("../tools/wallet.js", import.meta.url), "utf8");
  const exec = src.slice(src.indexOf("const execRes = await"), src.indexOf("if (!execRes.ok)"));
  assert.match(exec, /await observeFetch\(JUPITER_SWAP_V2_API, fetch\(`\$\{JUPITER_SWAP_V2_API\}\/execute`/);
  assert.ok(!/signal|Deadline|timeout/i.test(exec), exec);
  assert.equal((src.match(/fetchWithDeadline\([^)]*\/order|fetchWithDeadline\(orderUrl/g) || []).length, 2);
});
