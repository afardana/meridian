// Efficiency review C1 (2026-12-01): a failed or stalled Jupiter price request must not make
// positions "missing_price" (which clears pending exit confirmations) and must not keep the price
// request pending; a remembered price may only bridge a short failure, is never a base token's
// market price, and is flagged on the rows built from it.
process.env.OPENAI_API_KEY = "mock-key";
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";

import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";

const {
  getJupiterPrices, getValuationPrices, priceFallbackInfo, markPriceFallbackRows, clampPriceTimeoutMs,
  getPriceFeedSnapshot, resetPriceFeedForTests, setPriceClockForTests, calculateAssetAwareValue,
  PRICE_FALLBACK_HARD_MAX_MS, PRICE_TIMEOUT_MIN_MS, PRICE_TIMEOUT_MAX_MS, configuredPriceFallbackMs,
} = await import("../tools/pnl.js");
const { ownValueOf } = await import("../flow-guard-cycle.js");
const { ownValueForTvl } = await import("../tvl-relative-exit.js");
const { config } = await import("../config.js");

const SOL = config.tokens.SOL;
const USDC = config.tokens.USDC;
const TOKEN = "TokenMint1111111111111111111111111111111111";
const OTHER = "OtherMint1111111111111111111111111111111111";
const tick = () => new Promise((r) => setImmediate(r));
const realFetch = globalThis.fetch;
const savedPnl = { ...config.pnl };
const savedSource = config.management.valuationPriceSource;

let calls = [];
function serve(handler) {
  calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push(String(url));
    return handler(String(url), init);
  };
}
const okBody = (prices) => ({
  ok: true,
  status: 200,
  json: async () => Object.entries(prices).map(([id, usdPrice]) => ({ id, usdPrice, symbol: id.slice(0, 4) })),
});
let clock = 1_000_000;
const advance = (ms) => { clock += ms; };

beforeEach(() => {
  resetPriceFeedForTests();
  clock = 1_000_000;
  setPriceClockForTests(() => clock);
  Object.assign(config.pnl, savedPnl);
  config.management.valuationPriceSource = savedSource;
});
after(() => {
  globalThis.fetch = realFetch;
  resetPriceFeedForTests();
  Object.assign(config.pnl, savedPnl);
  config.management.valuationPriceSource = savedSource;
});

// ── getJupiterPrices ─────────────────────────────────────────────────────────

test("no options: the old contract — one request per call, {} on failure, nothing from memory", async () => {
  serve(() => okBody({ [SOL]: 150, [TOKEN]: 0.002 }));
  assert.deepEqual(await getJupiterPrices([SOL, TOKEN]), { [SOL]: 150, [TOKEN]: 0.002 });
  assert.deepEqual(await getJupiterPrices([SOL, " " + TOKEN + " ", TOKEN, null]), { [SOL]: 150, [TOKEN]: 0.002 });
  assert.equal(calls.length, 2);
  serve(() => { throw new Error("boom"); });
  assert.deepEqual(await getJupiterPrices([SOL, TOKEN]), {});
  serve(() => ({ ok: true, status: 200, json: async () => ({ not: "an array" }) }));
  assert.deepEqual(await getJupiterPrices([SOL, TOKEN]), {});
  assert.deepEqual(await getJupiterPrices([]), {});
});

test("a healthy request is never answered from memory, whatever the options", async () => {
  serve(() => okBody({ [SOL]: 150 }));
  await getJupiterPrices([SOL], { fallbackMaxAgeMs: 60_000 });
  serve(() => okBody({ [SOL]: 151 }));
  const out = await getJupiterPrices([SOL], { fallbackMaxAgeMs: 60_000 });
  assert.equal(calls.length, 1, "it asked");
  assert.equal(out[SOL], 151);
  assert.equal(priceFallbackInfo(out), null);
});

test("a failed request serves the last good price when the caller allows a fallback, and says so", async () => {
  serve(() => okBody({ [SOL]: 150, [TOKEN]: 0.002 }));
  await getJupiterPrices([SOL, TOKEN]);
  advance(5_000);
  serve(() => ({ ok: false, status: 429, json: async () => ({}) }));
  const out = await getJupiterPrices([SOL, TOKEN], { fallbackMaxAgeMs: 60_000 });
  assert.deepEqual(out, { [SOL]: 150, [TOKEN]: 0.002 });
  assert.deepEqual(priceFallbackInfo(out), { mints: [SOL, TOKEN], oldestAgeMs: 5_000 });
  assert.equal(getPriceFeedSnapshot().fallbackServed, 1);
  assert.equal(getPriceFeedSnapshot().consecutiveFailures, 1);
});

test("fallbackMints limits which mints may come from memory", async () => {
  serve(() => okBody({ [SOL]: 150, [TOKEN]: 0.002 }));
  await getJupiterPrices([SOL, TOKEN]);
  serve(() => { throw new Error("down"); });
  const out = await getJupiterPrices([SOL, TOKEN], { fallbackMaxAgeMs: 60_000, fallbackMints: [SOL] });
  assert.deepEqual(out, { [SOL]: 150 });
  assert.deepEqual(priceFallbackInfo(out).mints, [SOL]);
});

test("a remembered price older than the limit is not used, and no limit beats the hard ceiling", async () => {
  serve(() => okBody({ [SOL]: 150 }));
  await getJupiterPrices([SOL]);
  serve(() => { throw new Error("down"); });
  advance(20_001);
  assert.deepEqual(await getJupiterPrices([SOL], { fallbackMaxAgeMs: 20_000 }), {});
  assert.deepEqual(await getJupiterPrices([SOL], { fallbackMaxAgeMs: 86_400_000 }), { [SOL]: 150 });
  advance(PRICE_FALLBACK_HARD_MAX_MS);
  assert.deepEqual(await getJupiterPrices([SOL], { fallbackMaxAgeMs: 86_400_000 }), {}, "never past the hard ceiling");
});

test("bad option values switch the fallback off instead of misbehaving", async () => {
  serve(() => okBody({ [SOL]: 150 }));
  await getJupiterPrices([SOL]);
  serve(() => { throw new Error("down"); });
  for (const bad of [NaN, -5, 0, "x", null, undefined]) {
    assert.deepEqual(await getJupiterPrices([SOL], { fallbackMaxAgeMs: bad }), {}, `fallbackMaxAgeMs ${bad}`);
  }
});

test("the timeout is clamped: no instant time-out, no minute-long wait", () => {
  assert.equal(clampPriceTimeoutMs(2500), 2500);
  assert.equal(clampPriceTimeoutMs(1), PRICE_TIMEOUT_MIN_MS);
  assert.equal(clampPriceTimeoutMs(60_000), PRICE_TIMEOUT_MAX_MS);
  assert.equal(clampPriceTimeoutMs(2 ** 40), PRICE_TIMEOUT_MAX_MS);
  for (const bad of [NaN, 0, -1, "x", null, undefined]) assert.equal(clampPriceTimeoutMs(bad, 2500), 2500, String(bad));
});

test("a stalled request ends at the deadline instead of staying pending", { timeout: 5000 }, async () => {
  serve(() => okBody({ [SOL]: 150 }));
  await getJupiterPrices([SOL]);
  serve(() => new Promise(() => {})); // never settles and ignores the abort signal
  assert.deepEqual(await getJupiterPrices([SOL], { timeoutMs: 250, fallbackMaxAgeMs: 60_000 }), { [SOL]: 150 });
  assert.deepEqual(await getJupiterPrices([TOKEN], { timeoutMs: 250 }), {});
});

test("a feed that is merely slow keeps the bridge fresh: a late answer still refreshes the remembered price", { timeout: 5000 }, async () => {
  serve(() => okBody({ [SOL]: 150 }));
  await getJupiterPrices([SOL]);
  advance(10_000);
  let release;
  serve(() => new Promise((resolve) => { release = () => resolve(okBody({ [SOL]: 155 })); }));
  // The caller gives up at its deadline and is bridged with the old price …
  const first = await getJupiterPrices([SOL], { timeoutMs: 250, fallbackMaxAgeMs: 60_000 });
  assert.equal(first[SOL], 150);
  assert.equal(priceFallbackInfo(first).oldestAgeMs, 10_000);
  // … the answer arrives afterwards and is remembered with the time its request STARTED.
  advance(3_000);
  release();
  await tick(); await tick(); await tick();
  advance(2_000);
  serve(() => new Promise(() => {}));
  const second = await getJupiterPrices([SOL], { timeoutMs: 250, fallbackMaxAgeMs: 60_000 });
  assert.equal(second[SOL], 155, "the late answer replaced the remembered price");
  assert.equal(priceFallbackInfo(second).oldestAgeMs, 5_000, "aged from the start of the late request");
});

test("the hard abort signal is wired to the request", async () => {
  let signal = null;
  serve((_url, init) => { signal = init?.signal ?? null; return okBody({ [SOL]: 150 }); });
  await getJupiterPrices([SOL]);
  assert.ok(signal && typeof signal.aborted === "boolean" && signal.aborted === false);
});

test("a response that omits one mint falls back for that mint only", async () => {
  serve(() => okBody({ [SOL]: 150, [TOKEN]: 0.002 }));
  await getJupiterPrices([SOL, TOKEN]);
  advance(3_000);
  serve(() => okBody({ [TOKEN]: 0.003, [OTHER]: null }));
  const out = await getJupiterPrices([SOL, TOKEN, OTHER], { fallbackMaxAgeMs: 60_000 });
  assert.equal(out[SOL], 150);
  assert.equal(out[TOKEN], 0.003);
  assert.equal(out[OTHER], null);
  assert.deepEqual(priceFallbackInfo(out), { mints: [SOL], oldestAgeMs: 3_000 });
});

test("a slower, older request does not replace a newer remembered price", async () => {
  let releaseOld;
  serve(() => new Promise((resolve) => { releaseOld = () => resolve(okBody({ [SOL]: 140 })); }));
  const old = getJupiterPrices([SOL]);            // starts at t0, answers late
  await tick();
  advance(1_000);
  const slowFetch = globalThis.fetch;
  serve(() => okBody({ [SOL]: 150 }));
  await getJupiterPrices([SOL]);                   // starts at t0 + 1 s, answers first
  globalThis.fetch = slowFetch;
  releaseOld();
  await old;
  serve(() => { throw new Error("down"); });
  assert.equal((await getJupiterPrices([SOL], { fallbackMaxAgeMs: 60_000 }))[SOL], 150);
});

// ── the valuation read ───────────────────────────────────────────────────────

// A 1e-6 SOL token: price = 1.01^active × 10^(decX − decY) with active −694, decimals 6/9.
// 500,000 tokens ≈ 0.50 SOL + 0.40 SOL on a 1 SOL deposit ≈ −10 %: both sides carry weight.
const f = { position: "P1", tokenXMint: TOKEN, tokenYMint: SOL, decX: 6, decY: 9, xRaw: "500000000000", yRaw: "400000000", feeXRaw: "20000000000", feeYRaw: "10000000", active: -694, binStep: 100 };
const tracked = { amount_sol: 1, total_fees_claimed_sol: 0.01, total_fees_claimed_true_usd: 1.5 };
const meteora = { allTimeDeposits: { total: { usd: 150, sol: 1 } }, allTimeWithdrawals: { total: { usd: 0, sol: 0 } }, allTimeFees: { total: { usd: 1.5, sol: 0.01 } } };

test("valuation read: asks on every read; bridges SOL and USDC only, for the configured age", async () => {
  config.pnl.priceFallbackMaxAgeSec = 60;
  config.pnl.priceTimeoutMs = 2500;
  serve(() => okBody({ [SOL]: 150, [TOKEN]: 0.00015, [USDC]: 1 }));
  await getValuationPrices([SOL, TOKEN, USDC]);
  await getValuationPrices([SOL, TOKEN, USDC]);
  assert.equal(calls.length, 2, "one request per read, as before");

  serve(() => { throw new Error("ECONNRESET"); });
  advance(59_000);
  const bridged = await getValuationPrices([SOL, TOKEN, USDC]);
  assert.deepEqual(bridged, { [SOL]: 150, [USDC]: 1 }, "the base token's market price is not bridged");
  assert.equal(priceFallbackInfo(bridged).oldestAgeMs, 59_000);
  advance(2_000);
  assert.deepEqual(await getValuationPrices([SOL, TOKEN, USDC]), {}, "past the age the read is 'missing_price' again");

  config.pnl.priceFallbackMaxAgeSec = 86_400;
  serve(() => okBody({ [SOL]: 150 }));
  await getValuationPrices([SOL]);
  serve(() => { throw new Error("down"); });
  advance(PRICE_FALLBACK_HARD_MAX_MS + 1_000);
  assert.deepEqual(await getValuationPrices([SOL]), {}, "a configured day is clamped to the hard ceiling");

  for (const off of [0, -1, NaN]) {
    config.pnl.priceFallbackMaxAgeSec = off;
    serve(() => okBody({ [SOL]: 150 }));
    await getValuationPrices([SOL]);
    serve(() => { throw new Error("down"); });
    assert.deepEqual(await getValuationPrices([SOL]), {}, `priceFallbackMaxAgeSec ${off} = the old behaviour`);
  }
});

test("configuredPriceFallbackMs: seconds to ms, off for unusable values", () => {
  for (const [sec, ms] of [[60, 60_000], [10, 10_000], [0, 0], [-3, 0], [NaN, 0], ["x", 0], [Infinity, 0]]) {
    config.pnl.priceFallbackMaxAgeSec = sec;
    assert.equal(configuredPriceFallbackMs(), ms, String(sec));
  }
});

test("rows built on a bridged price are flagged, and the USD-subtracting guards refuse them", async () => {
  serve(() => okBody({ [SOL]: 150 }));
  await getValuationPrices([SOL]);
  const fresh = await getValuationPrices([SOL]);
  const rows = [{ position: "P1", total_value_true_usd: 135, pnl_quality: "valid" }];
  markPriceFallbackRows(rows, fresh);
  assert.equal(rows[0].price_feed_stale_sec, undefined, "a healthy read leaves the row untouched");
  assert.deepEqual(ownValueOf(rows[0], {}), { usd: 135, trusted: true });
  assert.deepEqual(ownValueForTvl(rows[0]), { usd: 135, subtracted: true });

  advance(12_300);
  serve(() => { throw new Error("down"); });
  const bridged = await getValuationPrices([SOL]);
  markPriceFallbackRows(rows, bridged);
  assert.equal(rows[0].price_feed_stale_sec, 13);
  assert.deepEqual(ownValueOf(rows[0], {}), { usd: null, trusted: false });
  assert.deepEqual(ownValueForTvl(rows[0]), { usd: 0, subtracted: false });
  assert.doesNotThrow(() => markPriceFallbackRows(null, bridged));
  assert.doesNotThrow(() => markPriceFallbackRows([null, 3], bridged));
});

// ── the reproduction from docs/research/2026-12-01-efficiency-review.md §1.1 (C1) ──

test("without any price the valuation is 'missing_price' (what the bridge prevents)", () => {
  assert.equal(calculateAssetAwareValue(f, {}, null, meteora, true, tracked).quality, "missing_price");
});

test("the fixture is balanced: the token side and the SOL side both carry weight", () => {
  const v = calculateAssetAwareValue(f, { [SOL]: 150 }, 150, meteora, true, tracked);
  assert.equal(v.quality, "valid");
  assert.ok(v.balancesSol > 0.85 && v.balancesSol < 0.95, `balancesSol ${v.balancesSol}`);
  assert.ok(v.xHuman * v.priceX / 150 > 0.4, "the token side is worth about half a SOL at the pool price");
  assert.ok(v.claimableSol > 0.02, `claimable ${v.claimableSol}`);
  assert.ok(v.ourPct < -5 && v.ourPct > -15, `pnl ${v.ourPct}`);
});

test("price outage after a good read: a SOL-quoted position stays valid and its SOL-basis figures are exactly what a fresh price gives", async () => {
  config.pnl.priceFallbackMaxAgeSec = 60;
  config.pnl.priceTimeoutMs = 250;
  serve(() => okBody({ [SOL]: 150, [TOKEN]: 0.00015 }));
  await getValuationPrices([SOL, TOKEN]);

  advance(45_000);
  serve(() => { throw new Error("ECONNRESET"); });
  const during = await getValuationPrices([SOL, TOKEN]);
  const v = calculateAssetAwareValue(f, during, during[SOL] ?? null, meteora, true, tracked);
  assert.equal(v.quality, "valid");
  // The true SOL price moved 14 % in those 45 s and the token's market price doubled; a
  // SOL-quoted position valued at the pool price must read the same in SOL either way.
  const truth = calculateAssetAwareValue(f, { [SOL]: 171, [TOKEN]: 0.0003 }, 171, meteora, true, tracked);
  for (const key of ["balancesSol", "claimableSol", "depositsSol", "withdrawSol", "claimedSol", "pnlSol", "pctSol", "ourPct", "effectivePnlPct"]) {
    assert.ok(Number.isFinite(v[key]), key);
    assert.ok(Math.abs(v[key] - truth[key]) < 1e-9, `${key}: ${v[key]} vs ${truth[key]}`);
  }
  assert.ok(Math.abs(v.balancesUsd - truth.balancesUsd) > 1, "USD figures do differ — hence price_feed_stale_sec");

  // With the bridge switched off the old failure is back: every position "missing_price".
  config.pnl.priceFallbackMaxAgeSec = 0;
  const off = await getValuationPrices([SOL, TOKEN]);
  assert.equal(calculateAssetAwareValue(f, off, off[SOL] ?? null, meteora, true, tracked).quality, "missing_price");
});

test("market-price valuation is not bridged: without a fresh token price the position is 'missing_price' as before", async () => {
  config.management.valuationPriceSource = "market";
  config.pnl.priceFallbackMaxAgeSec = 60;
  serve(() => okBody({ [SOL]: 150, [TOKEN]: 0.00015 }));
  const good = await getValuationPrices([SOL, TOKEN]);
  assert.equal(calculateAssetAwareValue(f, good, good[SOL], meteora, true, tracked).quality, "valid");
  serve(() => { throw new Error("down"); });
  const during = await getValuationPrices([SOL, TOKEN]);
  assert.equal(during[TOKEN], undefined);
  assert.equal(calculateAssetAwareValue(f, during, during[SOL] ?? null, meteora, true, tracked).quality, "missing_price");
});

// ── wiring (source contract) ─────────────────────────────────────────────────
// buildPositionsFromMap and the wallet snapshot need RPC and are not unit-testable here; these
// checks only pin the three lines that connect them to the behaviour tested above.
test("wiring: the valuation read and the wallet snapshot use the bridged price functions", async () => {
  const fs = await import("node:fs");
  const pnlSrc = fs.readFileSync(new URL("../tools/pnl.js", import.meta.url), "utf8");
  const body = pnlSrc.slice(pnlSrc.indexOf("async function buildPositionsFromMap("), pnlSrc.indexOf("export async function computePositions("));
  assert.ok(body.length > 500);
  assert.match(body, /getValuationPrices\(\[SOL_MINT, \.\.\.flat\.flatMap/);
  assert.doesNotMatch(body, /getJupiterPrices\(/, "the valuation read must not call the raw request");
  assert.match(body, /markPriceFallbackRows\(positions, prices\)/);
  const walletSrc = fs.readFileSync(new URL("../tools/wallet.js", import.meta.url), "utf8");
  assert.match(walletSrc, /getJupiterPrices\(pricedMints, \{[^}]*fallbackMaxAgeMs: configuredPriceFallbackMs\(\)/s);
});
