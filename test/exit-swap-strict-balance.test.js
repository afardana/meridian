process.env.OPENAI_API_KEY = "mock-key";
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";

// After-close / after-claim swap: a failed wallet snapshot or an unpriced token is not "nothing
// to swap" (2026-12-21). getWalletBalances answers { tokens: [], error } on a failed read and
// lists an unpriced token with usd: null; `!token || token.usd < 0.10` read both as dust.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import { resolveExitSwapToken, STRICT_EXIT_SWAP_LABELS, EXIT_SWAP_DUST_USD } from "../exit-swap-wait.js";

const { swapBaseToSolWithRetry, afterClaimSwapOptions } = await import("../tools/executor.js");
const { config } = await import("../config.js");

const MINT = "STRiCTMintxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx";
const SOL_PRICE = 100;
const FAILED = { wallet: "w", sol: 0, sol_price: 0, tokens: [], total_usd: 0, error: "fetch https://rpc.example/?api-key=SECRET failed" };

function captureLogs() {
  const lines = [];
  const orig = console.error;
  console.error = (...a) => { lines.push(a.join(" ")); };
  return { lines, restore: () => { console.error = orig; } };
}

// pooledSeq: one entry per getWalletBalances call (the last repeats). An entry is a balances
// object, or a function (opts) → balances.
function makeDeps({ pooledSeq, fresh = null, swapOk = true, afterSwap = 0, solPriceCache = 0, quote = null }) {
  const calls = { pooled: [], fresh: 0, swaps: [], sleeps: [], quotes: 0, telegram: [] };
  let sold = false;
  const deps = {
    now: () => 0,
    sleep: async (ms) => { calls.sleeps.push(ms); },
    getSolPriceUsd: () => solPriceCache,
    readWalletMintBalance: async (mint, opts = {}) => {
      calls.fresh++;
      if (sold || opts.afterSignature) return { balance: afterSwap, behind: false, slot: 20 };
      if (typeof fresh === "function") return fresh(calls.fresh);
      return { balance: fresh, behind: false, slot: 20 };
    },
    getWalletBalances: async (opts = {}) => {
      calls.pooled.push(opts);
      const e = pooledSeq[Math.min(calls.pooled.length - 1, pooledSeq.length - 1)];
      return typeof e === "function" ? e(opts) : e;
    },
    getSwapQuote: async () => { calls.quotes++; return quote || { out_amount: null }; },
    swapToken: async (args) => {
      calls.swaps.push(args);
      if (!swapOk) return { success: false, error: "no route" };
      sold = true;
      return { success: true, tx: "SwapSig", amount_out: 50_000_000 };
    },
    sendHTML: async (html) => { calls.telegram.push(html); },
  };
  return { deps, calls };
}
const ok = (tokens) => ({ sol_price: SOL_PRICE, tokens });

config.management.autoSwapRetryAttempts = 3;
config.management.autoSwapRetryDelayMs = 3000;
config.management.autoSwapRateLimitExtraAttempts = 2;
config.management.dustSweepMaxUsd = 25;
config.management.exitSwapGuardEnabled = true;
config.management.exitSwapMaxImpactPct = 5;
config.management.swapSlippageCapEnabled = true;
config.management.swapSlippageCapBps = 500;

// ─── pure ────────────────────────────────────────────────────────────────────────────────────

test("resolveExitSwapToken: failed snapshot without a fresh reading is unreadable, never nothing", () => {
  for (const b of [FAILED, null, undefined, { sol_price: 100 }, { tokens: null }, { tokens: [], error: new Error("x") }]) {
    const r = resolveExitSwapToken({ balances: b, baseMint: MINT });
    assert.equal(r.kind, "unreadable", JSON.stringify(b));
    assert.ok(r.reason.length > 0 && r.reason.length <= 160);
  }
  const r = resolveExitSwapToken({ balances: FAILED, baseMint: MINT });
  assert.doesNotMatch(r.reason, /SECRET|rpc\.example/);
  assert.match(r.reason, /<url>/);
  // an override for ANOTHER mint does not stand in
  assert.equal(resolveExitSwapToken({ balances: FAILED, baseMint: MINT, mintOverride: { mint: "other", balance: 5 } }).kind, "unreadable");
});

test("resolveExitSwapToken: a failed snapshot does not discard the fresh reading", () => {
  const zero = resolveExitSwapToken({ balances: FAILED, baseMint: MINT, mintOverride: { mint: MINT, balance: 0 } });
  assert.equal(zero.kind, "nothing");
  const some = resolveExitSwapToken({ balances: FAILED, baseMint: MINT, mintOverride: { mint: MINT, balance: 1234.5 }, symbol: "TKN" });
  assert.equal(some.kind, "sell");
  assert.equal(some.valueKnown, false);
  assert.deepEqual(some.token, { mint: MINT, symbol: "TKN", balance: 1234.5, usd: null });
  assert.equal(some.snapshotFailed, true);
  // with the pool price and the display SOL price the value is known
  const priced = resolveExitSwapToken({ balances: FAILED, baseMint: MINT, mintOverride: { mint: MINT, balance: 1000 }, refPriceSol: 0.0002, solPriceFallback: 100 });
  assert.equal(priced.kind, "sell");
  assert.equal(priced.valueKnown, true);
  assert.equal(priced.valueSource, "pool_price");
  assert.equal(priced.token.usd, 20);
});

test("resolveExitSwapToken: successful snapshot — absent, zero, dust, priced, unpriced", () => {
  assert.equal(resolveExitSwapToken({ balances: ok([]), baseMint: MINT }).kind, "nothing");
  assert.equal(resolveExitSwapToken({ balances: ok([{ mint: MINT, balance: 0, usd: null }]), baseMint: MINT }).kind, "nothing");
  assert.equal(resolveExitSwapToken({ balances: ok([{ mint: MINT, balance: 5, usd: 0.09 }]), baseMint: MINT }).kind, "nothing");
  assert.equal(resolveExitSwapToken({ balances: ok([{ mint: MINT, balance: 5, usd: 0 }]), baseMint: MINT }).kind, "nothing");
  const p = resolveExitSwapToken({ balances: ok([{ mint: MINT, balance: 5, usd: EXIT_SWAP_DUST_USD }]), baseMint: MINT });
  assert.deepEqual([p.kind, p.valueKnown, p.valueSource], ["sell", true, "market"]);
  // unpriced: usd null is NOT dust
  const u = resolveExitSwapToken({ balances: ok([{ mint: MINT, symbol: "T", balance: 5, usd: null }]), baseMint: MINT });
  assert.deepEqual([u.kind, u.valueKnown, u.token.usd], ["sell", false, null]);
  // unpriced but the pool price is known: valued there; under $0.10 at the pool price is dust
  const pp = resolveExitSwapToken({ balances: ok([{ mint: MINT, balance: 5000, usd: null }]), baseMint: MINT, refPriceSol: 0.00004 });
  assert.deepEqual([pp.kind, pp.valueKnown, pp.valueSource, pp.token.usd], ["sell", true, "pool_price", 20]);
  assert.equal(resolveExitSwapToken({ balances: ok([{ mint: MINT, balance: 5, usd: null }]), baseMint: MINT, refPriceSol: 0.00004 }).kind, "nothing");
});

// ─── through swapBaseToSolWithRetry ──────────────────────────────────────────────────────────

test("after close: failed snapshot on every attempt → retried with the loop's back-off, result says unreadable", async () => {
  const { deps, calls } = makeDeps({ pooledSeq: [FAILED] });
  const cap = captureLogs();
  let out;
  try { out = await swapBaseToSolWithRetry(MINT, "after close", { deps }); } finally { cap.restore(); }
  assert.equal(calls.pooled.length, 3, "three attempts (autoSwapRetryAttempts)");
  assert.deepEqual(calls.sleeps, [3000, 3000]);
  assert.equal(calls.swaps.length, 0);
  assert.equal(out.swapped, false);
  assert.equal(out.balance_unreadable, true);
  assert.match(out.error, /wallet balance read failed/);
  assert.doesNotMatch(out.error, /SECRET/);
  const text = cap.lines.join("\n");
  assert.match(text, /Auto-swap after close attempt 1\/3 failed: wallet balance read failed/);
  assert.match(text, /Auto-swap after close failed after 3 attempts — wallet balance could not be read/);
});

test("after claim: a snapshot that fails once then succeeds → the token is sold on the second attempt", async () => {
  const { deps, calls } = makeDeps({ pooledSeq: [FAILED, ok([{ mint: MINT, symbol: "T", balance: 40, usd: 3 }])] });
  const cap = captureLogs();
  let out;
  try { out = await swapBaseToSolWithRetry(MINT, "after claim", { deps }); } finally { cap.restore(); }
  assert.equal(out.swapped, true);
  assert.equal(out.balance_unreadable, undefined);
  assert.equal(calls.swaps.length, 1);
  assert.equal(calls.swaps[0].amount, 40);
  assert.deepEqual(calls.sleeps, [3000]);
});

test("after close: failed snapshot, then a successful one with no token → nothing to swap, swapped false", async () => {
  const { deps, calls } = makeDeps({ pooledSeq: [FAILED, ok([])] });
  const cap = captureLogs();
  let out;
  try { out = await swapBaseToSolWithRetry(MINT, "after close", { deps }); } finally { cap.restore(); }
  assert.deepEqual(out, { swapped: false, result: null, token: null });
  assert.equal(calls.swaps.length, 0);
});

test("after close: unpriced token (usd null) is sold as an urgent remainder — no quote hold, no slippage cap", async () => {
  const { deps, calls } = makeDeps({ pooledSeq: [ok([{ mint: MINT, symbol: "NEW", balance: 9000, usd: null }])] });
  const cap = captureLogs();
  let out;
  try { out = await swapBaseToSolWithRetry(MINT, "after close", { deps }); } finally { cap.restore(); }
  assert.equal(out.swapped, true);
  assert.equal(calls.swaps.length, 1);
  assert.equal(calls.swaps[0].amount, 9000);
  assert.equal(calls.swaps[0].slippage_bps, null, "RTSE, not the fixed cap");
  assert.equal(calls.quotes, 0, "the impact guard cannot evaluate an unknown value and does not run");
  assert.equal(out.token.usd, null);
  const text = cap.lines.join("\n");
  assert.match(text, /\[EXIT_SWAP\] NEW: 9,000 tokens with no market or pool price — value unknown, selling as an urgent remainder/);
  assert.match(text, /Auto-swapping after close NEW \(value unknown\) back to SOL \(attempt 1\/3\)/);
});

test("after close: unpriced token with a pool reference price is valued there and tiered as usual", async () => {
  // $20 at the pool price (≤ the $25 ceiling): the impact guard and the slippage cap apply.
  const tok = [{ mint: MINT, symbol: "NEW", balance: 5000, usd: null }];
  const a = makeDeps({ pooledSeq: [ok(tok)], quote: { out_amount: 0.19 * 1e9 } }); // $19 quoted on $20 → 5 % → not over the cap
  let cap = captureLogs();
  let out;
  try { out = await swapBaseToSolWithRetry(MINT, "after close", { refPriceSol: 0.00004, deps: a.deps }); } finally { cap.restore(); }
  assert.equal(out.swapped, true);
  assert.equal(a.calls.quotes, 1);
  assert.equal(a.calls.swaps[0].slippage_bps, 500);
  assert.equal(out.token.usd, 20);
  assert.match(cap.lines.join("\n"), /\[EXIT_SWAP\] NEW: no market price — valued at the pool price \(\$20\.00\)/);
  // quoted impact 50 % → held by the guard, exactly like a market-priced remainder
  const b = makeDeps({ pooledSeq: [ok(tok)], quote: { out_amount: 0.10 * 1e9 } });
  cap = captureLogs();
  try { out = await swapBaseToSolWithRetry(MINT, "after close", { refPriceSol: 0.00004, deps: b.deps }); } finally { cap.restore(); }
  assert.equal(out.skipped_high_impact, true);
  assert.equal(b.calls.swaps.length, 0);
  // dust at the pool price → nothing to swap
  const c = makeDeps({ pooledSeq: [ok([{ mint: MINT, symbol: "NEW", balance: 5, usd: null }])] });
  cap = captureLogs();
  try { out = await swapBaseToSolWithRetry(MINT, "after close", { refPriceSol: 0.00004, deps: c.deps }); } finally { cap.restore(); }
  assert.deepEqual(out, { swapped: false, result: null, token: null });
  assert.equal(c.calls.swaps.length, 0);
});

test("after claim: the claim's pool reference price values an unpriced base token, so the usual tiers apply", async () => {
  // the option builder: base mint only, and only with a usable price
  assert.deepEqual(afterClaimSwapOptions(MINT, { base_mint: MINT, claim_ref_price_sol: 0.00004 }), { refPriceSol: 0.00004 });
  assert.deepEqual(afterClaimSwapOptions("OtherMint", { base_mint: MINT, claim_ref_price_sol: 0.00004 }), {});
  for (const r of [{ base_mint: MINT }, { base_mint: MINT, claim_ref_price_sol: null }, { base_mint: MINT, claim_ref_price_sol: 0 }, { base_mint: MINT, claim_ref_price_sol: "x" }, null, undefined]) {
    assert.deepEqual(afterClaimSwapOptions(MINT, r), {});
  }
  // $20 at the pool price: guard quote made, slippage cap applied (not sold as urgent)
  const tok = [{ mint: MINT, symbol: "NEW", balance: 5000, usd: null }];
  const a = makeDeps({ pooledSeq: [ok(tok)], quote: { out_amount: 0.19 * 1e9 } });
  let cap = captureLogs();
  let out;
  try { out = await swapBaseToSolWithRetry(MINT, "after claim", { ...afterClaimSwapOptions(MINT, { base_mint: MINT, claim_ref_price_sol: 0.00004 }), deps: a.deps }); } finally { cap.restore(); }
  assert.equal(out.swapped, true);
  assert.equal(a.calls.quotes, 1);
  assert.equal(a.calls.swaps[0].slippage_bps, 500);
  assert.equal(out.token.usd, 20);
  assert.equal(out.token.usd_source, "pool_price");
  // no reference price obtainable (not SOL-quoted, the Y leg): the urgent fallback stays
  const b = makeDeps({ pooledSeq: [ok(tok)] });
  cap = captureLogs();
  try { out = await swapBaseToSolWithRetry(MINT, "after claim", { ...afterClaimSwapOptions(MINT, { base_mint: MINT }), deps: b.deps }); } finally { cap.restore(); }
  assert.equal(out.swapped, true);
  assert.equal(b.calls.quotes, 0);
  assert.equal(b.calls.swaps[0].slippage_bps, null);
  // wiring: claimFees takes the price from the pool it just created — no extra read
  const dlmm = fs.readFileSync(new URL("../tools/dlmm.js", import.meta.url), "utf8");
  const fn = dlmm.slice(dlmm.indexOf("export async function claimFees("), dlmm.indexOf("// ─── Close Position"));
  assert.match(fn, /claimRefPriceSol = exitRefPriceSolPerBase\(\{\s*activeId: pool\.lbPair\.activeId,/);
  assert.match(fn, /\.\.\.\(claimRefPriceSol != null \? \{ claim_ref_price_sol: claimRefPriceSol \} : \{\}\),/);
  assert.doesNotMatch(fn.slice(fn.indexOf("recordClaim(position_address, claimed);")), /getActiveBin\(|refetchStates\(|callRpc\(/, "no read after the claim for the price");
});

test("after close: the fresh primary-RPC reading survives a failed pooled snapshot", async () => {
  const { deps, calls } = makeDeps({ pooledSeq: [FAILED], fresh: 2755.78 });
  const cap = captureLogs();
  let out;
  try {
    out = await swapBaseToSolWithRetry(MINT, "after close", { expectedTokens: 2724.4, minContextSlot: 10, symbol: "CLAUDIA", deps });
  } finally { cap.restore(); }
  assert.equal(out.swapped, true);
  assert.equal(calls.swaps.length, 1);
  assert.equal(calls.swaps[0].amount, 2755.78);
  assert.equal(calls.swaps[0].slippage_bps, null);
  assert.deepEqual(calls.pooled[0], { mintOverride: { mint: MINT, balance: 2755.78 } });
  assert.match(cap.lines.join("\n"), /\[EXIT_SWAP\] CLAUDIA: wallet snapshot failed \(read error\) — selling the fresh reading of 2,756 tokens/);
});

test("after close: a fresh reading of 0 with a failed pooled snapshot is nothing to swap", async () => {
  const { deps, calls } = makeDeps({ pooledSeq: [FAILED], fresh: 0 });
  const cap = captureLogs();
  let out;
  try {
    // the wait's first read (slot 20 ≥ the close's 10) is final at 0 tokens: the close returned none
    out = await swapBaseToSolWithRetry(MINT, "after close", { expectedTokens: 100, minContextSlot: 10, deps });
  } finally { cap.restore(); }
  assert.deepEqual(out, { swapped: false, result: null, token: null });
  assert.equal(calls.swaps.length, 0);
});

test("after close: unreadable balance with checkRemainder → the remainder check still warns, priced with the display SOL price", async () => {
  const { deps, calls } = makeDeps({ pooledSeq: [FAILED], afterSwap: 0, solPriceCache: 100 });
  // the remainder check reads the mint on the primary RPC: 400,000 tokens × 0.000001 SOL × $100 = $40 > $25
  deps.readWalletMintBalance = async () => ({ balance: 400_000, behind: false, slot: 30 });
  const cap = captureLogs();
  let out;
  try { out = await swapBaseToSolWithRetry(MINT, "after close", { checkRemainder: true, refPriceSol: 0.000001, pair: "T-SOL", symbol: "T", deps }); } finally { cap.restore(); }
  assert.equal(out.balance_unreadable, true);
  assert.deepEqual(out.remainder_above_ceiling, { usd: 40, tokens: 400_000 });
  assert.equal(calls.telegram.length, 1);
  assert.match(calls.telegram[0], /Exit remainder left unsold/);
});

test("dust sweep (and any other label): unchanged — failed snapshot and unpriced token both read as nothing", async () => {
  assert.equal(STRICT_EXIT_SWAP_LABELS.has("dust sweep"), false);
  const a = makeDeps({ pooledSeq: [FAILED] });
  let cap = captureLogs();
  let out;
  try { out = await swapBaseToSolWithRetry(MINT, "dust sweep", { deps: a.deps }); } finally { cap.restore(); }
  assert.deepEqual(out, { swapped: false, result: null, token: null });
  assert.equal(a.calls.pooled.length, 1, "no retry");
  const b = makeDeps({ pooledSeq: [ok([{ mint: MINT, symbol: "NEW", balance: 9000, usd: null }])] });
  cap = captureLogs();
  try { out = await swapBaseToSolWithRetry(MINT, "dust sweep", { deps: b.deps }); } finally { cap.restore(); }
  assert.deepEqual(out, { swapped: false, result: null, token: null });
  assert.equal(b.calls.swaps.length, 0);
});

test("wiring: the three after-close / after-claim call sites use the strict labels; the sweeper does not", () => {
  const src = fs.readFileSync(new URL("../tools/executor.js", import.meta.url), "utf8");
  assert.deepEqual([...STRICT_EXIT_SWAP_LABELS].sort(), ["after claim", "after close"]);
  assert.match(src, /return swapFn\(hint\.base_mint, "after close", \{/);
  assert.match(src, /await swapBaseToSolWithRetry\(mint, "after close", \{ urgent: args\.urgent === true \}\);/);
  assert.match(src, /await swapBaseToSolWithRetry\(mint, "after claim", afterClaimSwapOptions\(mint, result\)\);/);
  assert.match(src, /await swapBaseToSolWithRetry\(t\.mint, "dust sweep"\);/);
  // the old test is kept for non-strict labels only
  assert.match(src, /if \(!strict && \(!token \|\| token\.usd < 0\.10\)\) \{/);
  // the close result says so when the wallet could not be read
  assert.match(src, /if \(balance_unreadable && !swapped\) \{\s*\/\/[^\n]*\n\s*result\.auto_swapped = false;/);
});

test("a position / order NFT is never sold: unpriced or priced, by no sell path", async () => {
  for (const label of ["after close", "after claim", "dust sweep"]) {
    for (const usd of [null, 3]) {
      const { deps, calls } = makeDeps({ pooledSeq: [ok([{ mint: MINT, symbol: "POS", balance: 1, amount_raw: "1", decimals: 0, usd }])] });
      const r = await swapBaseToSolWithRetry(MINT, label, { deps });
      assert.equal(r.swapped, false, `${label} ${usd}`);
      assert.deepEqual(calls.swaps, [], `${label} ${usd}`);
      assert.equal(calls.quotes, 0);
    }
  }
});
