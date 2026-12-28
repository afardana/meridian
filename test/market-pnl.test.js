// Market-price PnL — DISPLAY ONLY (2026-12-02, market-pnl.js). The same token amounts valued at
// Jupiter's market price beside the pool-priced valuation every rule reads. Guarantees tested here:
//  (a) every existing row field is identical to the PARENT commit's (tools/pnl.js of PARENT_COMMIT,
//      loaded from a temporary tree) across fixtures — solMode on/off, re-ranged capital basis,
//      straddle + flow-basis offset + claimed-fee ledger, live pending flow, adopted, non-SOL quote,
//      unknown active bin — with the display on, off, and with / without a market price;
//  (b) no rule or record module reads the new fields (source guard);
//  (c) no extra network request (every URL the valuation read fetches is the parent's);
//  (d) the tick carries five small fields that survive the first strip tier and are dropped in
//      the minimal tier;
//  (e) null in every case marketPnlNullReason lists.
process.env.OPENAI_API_KEY = "mock-key";
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";

import { test, describe, after, mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { withoutChaseRule } from "./removed-chase-rule.js";

const M = await import("../market-pnl.js");
const pnl = await import("../tools/pnl.js");
const state = await import("../state.js");
const { config } = await import("../config.js");
await state.ensureStateInitialized?.();

const src = (f) => fs.readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
const SOL = config.tokens.SOL;
const USDC = config.tokens.USDC;
const WALLET = "WaLLetMkt1111111111111111111111111111111111";
const XMINT = "TknMkt11111111111111111111111111111111111111";
const XMINT2 = "TknMkt22222222222222222222222222222222222222";
const SOL_USD = 150;

// ── (e) the pure decision ────────────────────────────────────────────────────
describe("market-pnl.js: when the fields are shown", () => {
  const okValue = { quality: "valid", pctSol: -2.6, pctUsd: -2.59, pnlSol: -0.036, pnlUsd: -2.59, balancesSol: 1.34, priceY: SOL_USD };
  const base = {
    enabled: true, solQuoted: true, poolPriceInUse: true, poolPriceUsd: 0.001, marketPriceUsd: 0.00105,
    priceBridged: false, quality: "valid", ready: true, priceAgeSec: 4, marketValue: okValue,
  };

  test("shown: the figures, rounded; the gap and SOL price derived", () => {
    assert.equal(M.marketPnlNullReason(base), null);
    const f = M.marketPnlFields(base);
    assert.deepEqual(Object.keys(f), M.MARKET_PNL_FIELDS);
    assert.equal(f.pnl_market_pct, -2.6);
    assert.equal(f.pnl_market_pct_usd, -2.59);
    assert.equal(f.pnl_market_sol, -0.036);
    assert.equal(f.pnl_market_true_usd, -2.59);
    assert.equal(f.value_market_sol, 1.34);
    assert.equal(f.market_vs_pool_pct, 5);
    assert.equal(f.market_price_sol, Number((0.00105 / SOL_USD).toPrecision(8)));
    assert.equal(f.market_price_age_sec, 4);
  });

  const cases = [
    ["disabled", { enabled: false }, /disabled/],
    ["not SOL-quoted", { solQuoted: false }, /not SOL-quoted/],
    ["pool price not in use (valuationPriceSource=market or no bin)", { poolPriceInUse: false }, /pool price not in use/],
    ["pool price unknown", { poolPriceUsd: null }, /pool price unknown/],
    ["pool price zero", { poolPriceUsd: 0 }, /pool price unknown/],
    ["market price missing", { marketPriceUsd: null }, /market price missing/],
    ["market price zero", { marketPriceUsd: 0 }, /market price missing/],
    ["market price negative", { marketPriceUsd: -1 }, /market price missing/],
    ["market price NaN", { marketPriceUsd: NaN }, /market price missing/],
    ["market price Infinity", { marketPriceUsd: Infinity }, /market price missing/],
    ["market price a boolean", { marketPriceUsd: true }, /market price missing/],
    ["bridged price (C1)", { priceBridged: true }, /bridged/],
    ["quality not valid", { quality: "missing_price" }, /not verified/],
    ["extreme divergence", { quality: "extreme_divergence" }, /not verified/],
    ["not management-ready", { ready: false }, /not verified/],
    ["ready unknown", { ready: undefined }, /not verified/],
    ["market record not refreshed for > 10 min", { priceAgeSec: M.MARKET_PRICE_MAX_AGE_SEC + 1 }, /not refreshed/],
    ["Jupiter updatedAt missing (age unknown)", { priceAgeSec: null }, /time unknown/],
    ["Jupiter updatedAt unparsable (age NaN)", { priceAgeSec: NaN }, /time unknown/],
    ["age undefined", { priceAgeSec: undefined }, /time unknown/],
    ["market more than 30 % above the pool", { marketPriceUsd: 0.001 * 1.31 }, /from the pool price/],
    ["market more than 30 % below the pool", { marketPriceUsd: 0.001 * 0.69 }, /from the pool price/],
    ["no market valuation", { marketValue: null }, /not valid/],
    ["market valuation not valid", { marketValue: { ...okValue, quality: "extreme_divergence" } }, /not valid/],
    ["market valuation non-finite", { marketValue: { ...okValue, pnlSol: NaN } }, /not finite/],
  ];
  for (const [name, patch, re] of cases) {
    test(`null: ${name}`, () => {
      const i = { ...base, ...patch };
      assert.match(M.marketPnlNullReason(i), re);
      assert.deepEqual(M.marketPnlFields(i), M.nullMarketPnlFields());
    });
  }
  test("exactly at the 30 % limit is still shown; the age limit is inclusive", () => {
    assert.equal(M.marketPnlNullReason({ ...base, marketPriceUsd: 0.0013 }), null);
    assert.equal(M.marketPnlNullReason({ ...base, priceAgeSec: M.MARKET_PRICE_MAX_AGE_SEC }), null);
  });
  test("the switch: absent / true → on; false or \"false\" → off", () => {
    assert.equal(M.marketPnlDisplayEnabled({}), true);
    assert.equal(M.marketPnlDisplayEnabled(undefined), true);
    assert.equal(M.marketPnlDisplayEnabled({ marketPnlDisplayEnabled: true }), true);
    assert.equal(M.marketPnlDisplayEnabled({ marketPnlDisplayEnabled: false }), false);
    assert.equal(M.marketPnlDisplayEnabled({ marketPnlDisplayEnabled: "false" }), false);
  });
  test("report / tick pass-through: absent or non-numeric → null; the tick carries five keys", () => {
    const row = { ...M.marketPnlFields(base), pnl_pct: 1, pnl_management_ready: true };
    assert.deepEqual(M.reportMarketPnlFields(row), M.marketPnlFields(base));
    assert.deepEqual(M.reportMarketPnlFields({}), M.nullMarketPnlFields());
    assert.deepEqual(Object.keys(M.tickMarketPnlFields(row)), M.TICK_MARKET_PNL_FIELDS);
    assert.deepEqual(M.tickMarketPnlFields({ pnl_market_pct: "x", pnl_market_sol: true }), Object.fromEntries(M.TICK_MARKET_PNL_FIELDS.map((k) => [k, null])));
    assert.ok(JSON.stringify(M.tickMarketPnlFields(row)).length < 170, "the tick stays small");
  });
  test("a reading the live path distrusts carries no market figure on the tick or the report row", () => {
    const shown = { ...M.marketPnlFields(base), pnl_management_ready: true };
    assert.notEqual(M.tickMarketPnlFields(shown).pnl_market_pct, null);
    const nullTick = Object.fromEntries(M.TICK_MARKET_PNL_FIELDS.map((k) => [k, null]));
    for (const bad of [
      { pnl_pct_suspicious: true },          // assessValuation marked the reading suspect after the scan
      { pnl_management_ready: false },
      { pnl_management_ready: undefined },
      { pnl_management_ready: "true" },
    ]) {
      assert.deepEqual(M.tickMarketPnlFields({ ...shown, ...bad }), nullTick, JSON.stringify(bad));
      assert.deepEqual(M.reportMarketPnlFields({ ...shown, ...bad }), M.nullMarketPnlFields(), JSON.stringify(bad));
    }
    assert.notEqual(M.tickMarketPnlFields({ ...shown, pnl_pct_suspicious: false }).pnl_market_pct, null);
  });
});

// ── the swapped-price valuation ──────────────────────────────────────────────
describe("calculateAssetAwareValue with basePriceUsd: the same math, only the base price swapped", () => {
  const perBase = Math.pow(1.01, -440) * 1e-3; // SOL per token at bin −440, 6 vs 9 decimals
  const poolUsd = perBase * SOL_USD;
  const f = { position: "P", tokenXMint: XMINT, tokenYMint: SOL, decX: 6, decY: 9, xRaw: 20000e6, yRaw: 0.5e9, feeXRaw: 300e6, feeYRaw: 0.004e9, active: -440, binStep: 100 };
  const meteora = {
    allTimeDeposits: { total: { sol: 2, usd: 300 } }, allTimeWithdrawals: { total: { sol: 0.9, usd: 135 } },
    allTimeFees: { total: { sol: 0.01, usd: 1.5 } }, pnlSolPctChange: -1,
  };
  const tracked = { amount_sol: 1, rebalance_count: 1, flow_basis_offset_sol: 0.003, flow_basis_offset_usd: 0.45, total_fees_claimed_sol: 0.02, total_fees_claimed_true_usd: 3 };
  const prices = { [SOL]: SOL_USD, [XMINT]: poolUsd * 1.04 };

  test("pool valuation unchanged by the option's presence; market differs only by the base tokens' revaluation", () => {
    const pool = pnl.calculateAssetAwareValue(f, prices, SOL_USD, meteora, true, tracked);
    const pool2 = pnl.calculateAssetAwareValue(f, prices, SOL_USD, meteora, true, tracked, {});
    assert.deepEqual(pool2, pool);
    const { marketValue: mkt, poolPriceX, marketPriceX } = pnl.marketPriceValuation(f, prices, SOL_USD, meteora, true, tracked);
    assert.ok(Math.abs(poolPriceX - poolUsd) < 1e-15);
    assert.equal(marketPriceX, poolUsd * 1.04);
    const tokens = 20000 + 300;
    const dSol = tokens * (marketPriceX - poolPriceX) / SOL_USD;
    assert.ok(Math.abs((mkt.pnlSol - pool.pnlSol) - dSol) < 1e-12, "pnl moves by tokens × Δprice only");
    // every basis term is shared: deposits, withdrawals (incl. the flow-basis offset), claimed fees (ledger floor), capital basis
    for (const k of ["depositsSol", "depositsUsd", "withdrawSol", "withdrawUsd", "claimedSol", "claimedUsd", "flowPending", "reportedPct"]) assert.deepEqual(mkt[k], pool[k], k);
    assert.equal(pool.claimedSol, 0.02, "the claim ledger floor applies to both");
    // capital basis (re-ranged): percent on amount_sol for both
    assert.ok(Math.abs(mkt.pctSol - (mkt.pnlSol / 1) * 100) < 1e-9);
    assert.ok(Math.abs(pool.pctSol - (pool.pnlSol / 1) * 100) < 1e-9);
  });
  test("pure: repeated calls give identical results, the tracked row is not touched", () => {
    const snap = JSON.stringify(tracked);
    const a = pnl.marketPriceValuation(f, prices, SOL_USD, meteora, true, tracked);
    const b = pnl.marketPriceValuation(f, prices, SOL_USD, meteora, true, tracked);
    assert.deepEqual(a, b);
    assert.equal(JSON.stringify(tracked), snap);
  });
  test("no market price → marketValue null; an invalid override is ignored", () => {
    assert.equal(pnl.marketPriceValuation(f, { [SOL]: SOL_USD }, SOL_USD, meteora, true, tracked).marketValue, null);
    const pool = pnl.calculateAssetAwareValue(f, prices, SOL_USD, meteora, true, tracked);
    for (const bad of [0, -1, NaN, "x", Infinity]) assert.deepEqual(pnl.calculateAssetAwareValue(f, prices, SOL_USD, meteora, true, tracked, { basePriceUsd: bad }), pool, String(bad));
  });
});

// ── (a) + (c): rows identical to the parent's, no extra request ──────────────
const PARENT_COMMIT = "cd4b511";
const gitAt = (wt, args) => execFileSync("git", ["-C", wt, ...args], { stdio: ["ignore", "pipe", "pipe"] });
function hasGit() { try { execFileSync("git", ["--version"], { stdio: "ignore" }); return true; } catch (e) { return e?.code !== "ENOENT"; } }
let parentPnl = null;
async function loadParent() {
  if (parentPnl) return parentPnl;
  const wt = fileURLToPath(new URL("..", import.meta.url));
  assert.doesNotThrow(() => gitAt(wt, ["cat-file", "-e", `${PARENT_COMMIT}^{commit}`]), `reference commit ${PARENT_COMMIT} is missing`);
  assert.doesNotThrow(() => gitAt(wt, ["merge-base", "--is-ancestor", PARENT_COMMIT, "HEAD"]), `reference commit ${PARENT_COMMIT} is not an ancestor of HEAD`);
  const parentSrc = gitAt(wt, ["show", `${PARENT_COMMIT}:tools/pnl.js`]).toString();
  assert.ok(!parentSrc.includes("market-pnl"), "the reference is the pre-change valuation");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mktparent-"));
  for (const e of fs.readdirSync(wt)) if (e !== "tools" && e !== ".git") fs.symlinkSync(path.join(wt, e), path.join(dir, e));
  fs.mkdirSync(path.join(dir, "tools"));
  for (const e of fs.readdirSync(path.join(wt, "tools"))) if (e !== "pnl.js") fs.symlinkSync(path.join(wt, "tools", e), path.join(dir, "tools", e));
  fs.writeFileSync(path.join(dir, "tools", "pnl.js"), parentSrc);
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  parentPnl = await import(path.join(dir, "tools", "pnl.js"));
  return parentPnl;
}

const jsonRes = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, statusText: "x", headers: new Headers(), json: async () => body, text: async () => JSON.stringify(body) });
const BIN_STEP = 100;
const perBaseAt = (bin, decX = 6, decY = 9) => Math.pow(1 + BIN_STEP / 1e4, bin) * 10 ** (decX - decY);

// Each fixture: one position (own pool) with its tracked-row extras and its Meteora record.
const FIXTURES = [
  { name: "bot SOL ladder holding base", pos: "PosMkt1111111111111111111111111111111111111", pool: "PooMkt1111111111111111111111111111111111111", x: XMINT, y: SOL, active: -440, lower: -470, upper: -402, xAmt: 20000, yAmt: 0.55, feeX: 120, feeY: 0.002,
    tracked: {}, meteora: { dep: 1, wd: 0, fees: 0.004, pct: 2 } },
  { name: "re-ranged (capital basis)", pos: "PosMkt2222222222222222222222222222222222222", pool: "PooMkt2222222222222222222222222222222222222", x: XMINT2, y: SOL, active: -300, lower: -334, upper: -266, xAmt: 3000, yAmt: 0.4, feeX: 10, feeY: 0.001,
    tracked: { rebalance_count: 1 }, meteora: { dep: 2, wd: 1, fees: 0.003, pct: 1 } },
  { name: "straddled + flow-basis offset + claim ledger above the indexer", pos: "PosMkt3333333333333333333333333333333333333", pool: "PooMkt3333333333333333333333333333333333333", x: XMINT, y: SOL, active: -441, lower: -475, upper: -407, xAmt: 15000, yAmt: 0.3, feeX: 50, feeY: 0.0005,
    tracked: { straddle_count: 1, flow_basis_offset_sol: 0.004, flow_basis_offset_usd: 0.6, total_fees_claimed_sol: 0.03, total_fees_claimed_true_usd: 4.5 }, meteora: { dep: 1.4, wd: 0.5, fees: 0.01, pct: 3 } },
  { name: "live pending flow (young)", pos: "PosMkt4444444444444444444444444444444444444", pool: "PooMkt4444444444444444444444444444444444444", x: XMINT2, y: SOL, active: -301, lower: -335, upper: -267, xAmt: 2500, yAmt: 0.2, feeX: 0, feeY: 0,
    tracked: { straddle_count: 1, pending_flow: { net_sol_expected: 0.7, net_usd_expected: 105, at: "NOW" } }, meteora: { dep: 1, wd: 0, fees: 0, pct: 0 } },
  { name: "adopted operator position with a basis", pos: "PosMkt5555555555555555555555555555555555555", pool: "PooMkt5555555555555555555555555555555555555", x: XMINT, y: SOL, active: -439, lower: -470, upper: -400, xAmt: 9000, yAmt: 0.8, feeX: 33, feeY: 0.003,
    tracked: { adopted: true, adopted_at: "NOW", adoption_basis: { pnl_sol: 0.01, deposits_sol: 1, withdrawals_sol: 0, fees_sol: 0 } }, meteora: { dep: 1.2, wd: 0, fees: 0.002, pct: 1 } },
  { name: "USDC-quoted pool (market fields null)", pos: "PosMkt6666666666666666666666666666666666666", pool: "PooMkt6666666666666666666666666666666666666", x: XMINT2, y: USDC, decY: 6, active: 50, lower: 20, upper: 80, xAmt: 100, yAmt: 200, feeX: 1, feeY: 0.5,
    tracked: {}, meteora: { dep: 2, wd: 0, fees: 0.01, pct: 1 } },
  { name: "active bin unknown (main valuation on the market feed; market fields null)", pos: "PosMkt7777777777777777777777777777777777777", pool: "PooMkt7777777777777777777777777777777777777", x: XMINT, y: SOL, active: null, lower: -470, upper: -402, xAmt: 1000, yAmt: 0.1, feeX: 0, feeY: 0,
    tracked: {}, meteora: { dep: 0.2, wd: 0, fees: 0, pct: 0 } },
];

function decodedMap() {
  const map = new Map();
  for (const fx of FIXTURES) {
    const decY = fx.decY ?? 9;
    map.set(fx.pool, {
      lbPair: { tokenXMint: { toString: () => fx.x }, tokenYMint: { toString: () => fx.y }, activeId: fx.active, binStep: BIN_STEP },
      tokenX: { mint: { decimals: 6 } }, tokenY: { mint: { decimals: decY } },
      lbPairPositionsData: [{
        publicKey: { toString: () => fx.pos },
        positionData: {
          lowerBinId: fx.lower, upperBinId: fx.upper,
          totalXAmount: String(Math.round(fx.xAmt * 1e6)), totalYAmount: String(Math.round(fx.yAmt * 10 ** decY)),
          feeX: String(Math.round(fx.feeX * 1e6)), feeY: String(Math.round(fx.feeY * 10 ** decY)),
          positionBinData: [{ binId: fx.lower, positionXAmount: "0", positionYAmount: String(Math.round(fx.yAmt * 10 ** decY)) }, { binId: fx.upper, positionXAmount: String(Math.round(fx.xAmt * 1e6)), positionYAmount: "0" }],
        },
      }],
    });
  }
  return map;
}

// Market prices: SOL $150; XMINT +4 % over its pool bin, XMINT2 −3 % (the Warren-SOL range).
let marketMode = "present"; // present | absent | bridged-sol
let jupFail = false;
let requests = [];
function routeFetch() {
  globalThis.fetch = (url) => {
    const u = String(url);
    requests.push(u.replace(/[?&]_=\d+/, ""));
    if (u.includes("datapi.jup.ag")) {
      if (jupFail) return Promise.reject(new TypeError("fetch failed"));
      const nowIso = new Date(Date.now() - 3000).toISOString();
      const assets = [{ id: SOL, usdPrice: SOL_USD, updatedAt: nowIso, symbol: "SOL" }, { id: USDC, usdPrice: 1, updatedAt: nowIso, symbol: "USDC" }];
      if (marketMode === "present") {
        assets.push({ id: XMINT, usdPrice: perBaseAt(-440) * SOL_USD * 1.04, updatedAt: nowIso, symbol: "TKA" });
        assets.push({ id: XMINT2, usdPrice: perBaseAt(-300) * SOL_USD * 0.97, updatedAt: nowIso, symbol: "TKB" });
      }
      return Promise.resolve(jsonRes(assets));
    }
    if (u.includes("/pnl?")) {
      const fx = FIXTURES.find((f) => u.includes(f.pool));
      const m = fx.meteora;
      return Promise.resolve(jsonRes({ positions: [{
        positionAddress: fx.pos, poolAddress: fx.pool, owner: WALLET,
        allTimeDeposits: { total: { sol: m.dep, usd: m.dep * SOL_USD } },
        allTimeWithdrawals: { total: { sol: m.wd, usd: m.wd * SOL_USD } },
        allTimeFees: { total: { sol: m.fees, usd: m.fees * SOL_USD } },
        createdAt: 1_999_000, tokenX: "TK", tokenY: fx.y === SOL ? "SOL" : "USDC",
        pnlSolPctChange: m.pct, pnlUsdPctChange: m.pct, feePerTvl24h: 4, isOutOfRange: false,
      }] }));
    }
    return Promise.reject(new Error("no pool detail in this test"));
  };
}

const NOW = 2_000_000_000_000;
function seedState() {
  for (const fx of FIXTURES) {
    state.trackPosition({ position: fx.pos, pool: fx.pool, pool_name: fx.y === SOL ? "TK-SOL" : "TK-USDC", strategy: "spot", bin_range: { min: fx.lower, max: fx.upper }, amount_sol: 1, active_bin: fx.active, bin_step: BIN_STEP, initial_value_usd: SOL_USD });
  }
}
function resetTracked(snapshots) {
  for (const fx of FIXTURES) {
    const row = state.getTrackedPosition(fx.pos);
    for (const k of Object.keys(row)) delete row[k];
    Object.assign(row, JSON.parse(JSON.stringify(snapshots[fx.pos])));
  }
}
function fixtureSnapshots() {
  const out = {};
  for (const fx of FIXTURES) {
    const row = state.getTrackedPosition(fx.pos);
    const extra = JSON.parse(JSON.stringify(fx.tracked).replaceAll('"NOW"', JSON.stringify(new Date(NOW - 60_000).toISOString())));
    out[fx.pos] = { ...JSON.parse(JSON.stringify(row)), ...extra };
  }
  return out;
}

async function runImpl(P, snapshots) {
  resetTracked(snapshots);
  P.resetMeteoraCacheForTests();
  P.resetPoolDiscoveryCacheForTests();
  P.resetPriceFeedForTests?.();
  P.setLatestSigReaderForTests(() => "sigA");
  requests = [];
  const r = await P.buildPositionsFromMapForTests(WALLET, decodedMap());
  return { rows: r.positions, requests: [...requests].sort() };
}
const minus = (row) => { const o = { ...row }; for (const k of M.MARKET_PNL_FIELDS) delete o[k]; return o; };
const json = (v) => JSON.parse(JSON.stringify(v));

describe("(a)(c) every existing row field and every request is the parent's", () => {
  const saved = {};
  test("fixtures × solMode × display on/off × market price present/absent", async (t) => {
    if (!hasGit()) { t.skip("no git"); return; }
    const parent = await loadParent();
    Object.assign(saved, { solMode: config.management.solMode, ttl: config.pnl.depositCacheTtlSec, sig: config.pnl.signatureCheckIntervalSec, en: config.management.marketPnlDisplayEnabled, rd: config.management.redepositBasisMode });
    config.pnl.signatureCheckIntervalSec = 1e9;
    // The same-range re-deposit tracker (redeposit-basis.js, 2026-12-06) writes its own state in
    // shadow; it is tested against the parent in test/redeposit-basis.test.js. Off here, so the
    // tracked rows end exactly as the parent leaves them.
    config.management.redepositBasisMode = "off";
    config.screening.degenLaneMode = "off"; // degen lane (2026-12-27) postdates the parent: its row fields are absent while off
    mock.timers.enable({ apis: ["Date"], now: NOW });
    routeFetch();
    try {
      seedState();
      const snaps = fixtureSnapshots();
      let comparisons = 0;
      for (const solMode of [true, false]) {
        config.management.solMode = solMode;
        for (const mode of ["present", "absent"]) {
          marketMode = mode;
          config.management.marketPnlDisplayEnabled = true; // the parent ignores the key
          const p = await runImpl(parent, snaps);
          const nOn = await runImpl(pnl, snaps);
          config.management.marketPnlDisplayEnabled = false;
          const nOff = await runImpl(pnl, snaps);
          assert.deepEqual(nOn.requests, p.requests, `requests (on) ${solMode}/${mode}`);
          assert.deepEqual(nOff.requests, p.requests, `requests (off) ${solMode}/${mode}`);
          assert.equal(p.requests.filter((u) => u.includes("datapi.jup.ag")).length, 1, "one price request per read");
          assert.equal(nOn.rows.length, FIXTURES.length);
          for (let k = 0; k < p.rows.length; k++) {
            const label = `${FIXTURES[k].name} solMode=${solMode} market=${mode}`;
            assert.deepStrictEqual(json(minus(nOn.rows[k])), json(p.rows[k]), `on: ${label}`);
            assert.deepStrictEqual(json(minus(nOff.rows[k])), json(p.rows[k]), `off: ${label}`);
            assert.deepEqual(Object.keys(minus(nOn.rows[k])), Object.keys(p.rows[k]), `key order: ${label}`);
            for (const kk of M.MARKET_PNL_FIELDS) assert.equal(nOff.rows[k][kk], null, `off → null: ${label} ${kk}`);
            comparisons++;
          }
          // the tracked rows end the same way after both implementations' side effects
          const after = json(FIXTURES.map((fx) => state.getTrackedPosition(fx.pos)));
          await runImpl(parent, snaps);
          assert.deepEqual(json(FIXTURES.map((fx) => state.getTrackedPosition(fx.pos))), after, `tracked rows after the read ${solMode}/${mode}`);
        }
      }
      assert.equal(comparisons, 2 * 2 * FIXTURES.length);
    } finally {
      mock.timers.reset();
      config.management.solMode = saved.solMode;
      config.pnl.signatureCheckIntervalSec = saved.sig;
      config.management.marketPnlDisplayEnabled = saved.en;
      config.management.redepositBasisMode = saved.rd;
    }
  });

  test("the market figures themselves, per fixture", async () => {
    const savedSol = config.management.solMode;
    config.pnl.signatureCheckIntervalSec = 1e9;
    mock.timers.enable({ apis: ["Date"], now: NOW });
    routeFetch();
    try {
      seedState();
      const snaps = fixtureSnapshots();
      config.management.solMode = true;
      config.management.marketPnlDisplayEnabled = true;
      marketMode = "present";
      const { rows } = await runImpl(pnl, snaps);
      const by = Object.fromEntries(rows.map((r) => [r.position, r]));
      // bot ladder: +4 % market over the pool bin → PnL rises by (base + base fees) × 4 % of the bin price
      const r1 = by[FIXTURES[0].pos];
      assert.equal(r1.pnl_management_ready, true);
      assert.equal(r1.market_vs_pool_pct, 4);
      const d1 = (20000 + 120) * perBaseAt(-440) * 0.04;
      assert.ok(Math.abs((r1.pnl_market_sol - r1.pnl_sol_rule) - d1) < 2e-6, "Δ pnl = tokens × Δprice");
      assert.ok(Math.abs(r1.pnl_market_pct - (r1.pnl_market_sol / 1) * 100) < 0.01, "same capital basis (1 SOL deposited)");
      assert.ok(Math.abs(r1.value_market_sol - (20000 * perBaseAt(-440) * 1.04 + 0.55)) < 2e-6);
      assert.equal(r1.market_price_sol, Number((perBaseAt(-440) * 1.04).toPrecision(8)));
      assert.equal(r1.market_price_age_sec, 3);
      // re-ranged: percent on amount_sol (1) for both figures, not Meteora's 2 SOL of deposits
      const r2 = by[FIXTURES[1].pos];
      assert.equal(r2.market_vs_pool_pct, -3);
      assert.ok(Math.abs(r2.pnl_market_pct - r2.pnl_market_sol * 100) < 0.01);
      assert.ok(Math.abs(r2.pnl_pct - r2.pnl_sol_rule * 100) < 0.01);
      assert.ok(r2.pnl_market_sol < r2.pnl_sol_rule);
      // straddled + ledger + offset: the same basis terms in both → the difference is only the base revaluation
      const r3 = by[FIXTURES[2].pos];
      const d3 = (15000 + 50) * perBaseAt(-441) * (perBaseAt(-440) * 1.04 / perBaseAt(-441) - 1);
      assert.ok(Math.abs((r3.pnl_market_sol - r3.pnl_sol_rule) - d3) < 2e-6);
      // the young pending flow: whatever the readiness says, market follows it
      const r4 = by[FIXTURES[3].pos];
      if (r4.pnl_management_ready) assert.notEqual(r4.pnl_market_pct, null); else assert.equal(r4.pnl_market_pct, null);
      // USDC-quoted and unknown-bin rows: null
      for (const k of M.MARKET_PNL_FIELDS) {
        assert.equal(by[FIXTURES[5].pos][k], null, `USDC ${k}`);
        assert.equal(by[FIXTURES[6].pos][k], null, `no bin ${k}`);
      }
      // the market price absent from the answer → null, everything else unchanged
      marketMode = "absent";
      const { rows: rowsAbsent } = await runImpl(pnl, snaps);
      for (const r of rowsAbsent) for (const k of M.MARKET_PNL_FIELDS) assert.equal(r[k], null, `absent ${r.position} ${k}`);
      // a failed price request bridged from memory (C1) → price_feed_stale_sec set → null
      marketMode = "present";
      config.pnl.priceFallbackMaxAgeSec = 60;
      await runImpl(pnl, snaps); // seeds the remembered prices
      jupFail = true;
      resetTracked(snaps);
      pnl.resetMeteoraCacheForTests();
      const bridged = (await pnl.buildPositionsFromMapForTests(WALLET, decodedMap())).positions;
      assert.ok(bridged.every((r) => r.price_feed_stale_sec >= 1), "the bridge is marked");
      for (const r of bridged) for (const k of M.MARKET_PNL_FIELDS) assert.equal(r[k], null, `bridged ${r.position} ${k}`);
    } finally {
      jupFail = false;
      mock.timers.reset();
      config.management.solMode = savedSol;
    }
  });
});

// ── (b) no rule or record reads the fields ───────────────────────────────────
// The grep below covers code that NAMES the fields. Generic serialisation of whole rows (a prompt's
// positions JSON, a tool result, the audit summary) names nothing — that is covered by the
// "(f) the model never sees the fields" tests below, which drive the real prompt builder, the real
// get_my_positions executor path (test/valuation-slot-gate.test.js) and the audit summary.
test("(b) only display code names the market fields", () => {
  const FIELD = /pnl_market|value_market_sol|market_price_sol|market_vs_pool|market_price_age|MarketPnl|marketPnl|marketPriceValuation|MARKET_PNL/;
  const ALLOWED = new Set(["market-pnl.js", "tools/pnl.js", "index.js", "report.js", "config.js", "tools/executor.js", "agent.js", "prompt.js"]);
  const root = fileURLToPath(new URL("..", import.meta.url));
  const files = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (["node_modules", ".git", "test", "docs", ".claude", ".agents"].includes(e.name)) continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p); else if (e.name.endsWith(".js") || e.name.endsWith(".cjs")) files.push(path.relative(root, p));
    }
  };
  walk(root);
  const hits = files.filter((f) => FIELD.test(fs.readFileSync(path.join(root, f), "utf8")));
  for (const f of hits) assert.ok(ALLOWED.has(f), `unexpected reference to the market fields in ${f}`);
  // index.js: the import and the tick spread only
  const idxLines = src("index.js").split("\n").filter((l) => FIELD.test(l) && !/^\s*(\/\/|\*)/.test(l));
  assert.deepEqual(idxLines.map((l) => l.trim()), ['import { tickMarketPnlFields } from "./market-pnl.js";', "...tickMarketPnlFields(p),"]);
  // report.js: the import and the row spread only
  const repLines = src("report.js").split("\n").filter((l) => FIELD.test(l) && !/^\s*(\/\/|\*)/.test(l));
  assert.deepEqual(repLines.map((l) => l.trim()), ['import { reportMarketPnlFields } from "./market-pnl.js";', "...reportMarketPnlFields(p),"]);
  // config / executor: the key only
  for (const f of ["config.js", "tools/executor.js"]) {
    for (const l of src(f).split("\n").filter((x) => FIELD.test(x) && !/^\s*(\/\/|\*)/.test(x))) assert.match(l, /marketPnlDisplayEnabled|marketPnlJsonReplacer/, `${f}: ${l.trim()}`);
  }
  // agent.js / prompt.js: only the jsonForModel import (they name no field)
  for (const f of ["agent.js", "prompt.js"]) {
    const lines = src(f).split("\n").filter((x) => FIELD.test(x) && !/^\s*(\/\/|\*)/.test(x));
    assert.deepEqual(lines, [], `${f} names no market field`);
  }
  // tools/pnl.js: inside the valuation, the fields are only produced (spread into the row) — no
  // comparison, no rule. The single exit evaluator and the poller's rule section never see them.
  const state = src("state.js");
  assert.ok(!FIELD.test(state), "state.js");
  const idx = src("index.js");
  const p0 = idx.indexOf("const pnlPollInterval = setInterval(async () => {");
  const p1 = idx.indexOf("// Lightweight real-time tick for the dashboard", p0);
  assert.ok(p0 > 0 && p1 > p0);
  assert.ok(!FIELD.test(idx.slice(p0, p1)), "the PnL poller's rule section");
});

// ── (d) the tick ─────────────────────────────────────────────────────────────
test("(d) the tick: the fields ride the full and the bins-stripped tier, not the minimal one", () => {
  const idx = src("index.js");
  const a = idx.indexOf("const positions = liveTickPositions.map((p) => ({");
  const b = idx.indexOf('pgNotify("meridian_tick", json);', a);
  assert.ok(a > 0 && b > a);
  const block = idx.slice(a, b);
  const mapEnd = block.indexOf("}));");
  assert.ok(block.indexOf("...tickMarketPnlFields(p),") > 0 && block.indexOf("...tickMarketPnlFields(p),") < mapEnd, "spread inside the per-position object");
  assert.ok(block.indexOf("...tickMarketPnlFields(p),") > block.indexOf("...tickNetCostFields(p),"));
  // tier 1 strips only `bins`; tier 2 is an explicit four-key object
  assert.match(block, /positions\.map\(\(\{ bins: _b, \.\.\.rest \}\) => rest\)/);
  assert.match(block, /positions\.map\(\(p\) => \(\{ position: p\.position, pnl_pct: p\.pnl_pct, active_bin: p\.active_bin, pnl_management_ready: p\.pnl_management_ready \}\)\)/);
  // size: a full set of market fields adds ≤ 170 bytes per position
  const shown = M.tickMarketPnlFields({ pnl_market_pct: -12.34, pnl_market_pct_usd: -12.29, pnl_market_sol: -0.123456, pnl_market_true_usd: -18.52, market_vs_pool_pct: -29.99 });
  assert.ok(Buffer.byteLength(JSON.stringify(shown).slice(1, -1)) + 1 <= 170);
});

// ── (f) the model never sees the fields ──────────────────────────────────────
describe("(f) the model never sees the market fields", () => {
  const shownRow = (o = {}) => ({
    position: "PosF", pair: "W-SOL", pnl_pct: -4.65, pnl_pct_usd: -4.4, pnl_true_usd: -4.4, instruction: "close at 5% profit",
    bins: [{ b: 1, v: 1, s: "y" }], nested: { pnl_market_pct: 9, keep: { market: 1, pnl_market_pct_x: 2 } },
    pnl_market_pct: -2.84, pnl_market_pct_usd: -2.59, pnl_market_sol: -0.0394, pnl_market_true_usd: -2.59,
    value_market_sol: 1.3, market_price_sol: 1e-6, market_vs_pool_pct: 5.12, market_price_age_sec: 4, ...o,
  });
  const strip = (v) => {
    if (Array.isArray(v)) return v.map(strip);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).filter(([k]) => !M.MARKET_PNL_FIELDS.includes(k)).map(([k, x]) => [k, strip(x)]));
    return v;
  };
  const values = [
    { wallet: "W", total_positions: 2, positions: [shownRow(), shownRow({ pnl_market_pct: null })], source: "rpc" },
    [shownRow()],
    shownRow(),
    { success: true, positions: { positions: [shownRow()] } },
    { success: true, tx: "abc", amount_out: 1.2 },                         // a non-position result
    { error: "x", market: "kept", pnl_market: "kept (not a field name)" },  // look-alike keys are kept
    null, 0, "string", [1, 2, { a: [null, true] }],
  ];
  test("jsonForModel = JSON.stringify of the same data without the fields, byte for byte, at any depth", () => {
    for (const v of values) {
      for (const space of [undefined, 2]) {
        assert.equal(M.jsonForModel(v, space), JSON.stringify(strip(v), null, space), JSON.stringify(v));
        // data that never had the fields: identical to plain JSON.stringify (the parent's text)
        assert.equal(M.jsonForModel(strip(v), space), JSON.stringify(strip(v), null, space));
      }
    }
    const out = M.jsonForModel(values[0]);
    for (const k of M.MARKET_PNL_FIELDS) assert.ok(!out.includes(`"${k}"`), k);
    assert.ok(out.includes('"pnl_market_pct_x":2') && out.includes('"market":1'), "only the exact names are dropped");
  });
  test("the action-log summary equals the parent's text for the same row without the fields", async () => {
    const { summarizeResultForTests } = await import("../tools/executor.js");
    // tools/executor.js summarizeResult at cd4b511, verbatim
    const parentSummarize = (result) => { const str = JSON.stringify(result); if (str.length > 1000) return str.slice(0, 1000) + "...(truncated)"; return result; };
    const big = { wallet: "W", positions: Array.from({ length: 6 }, () => shownRow()) };
    for (const v of [big, shownRow(), { success: true, tx: "abc" }, { positions: [] }]) {
      assert.equal(JSON.stringify(summarizeResultForTests(v)), JSON.stringify(parentSummarize(strip(v))));
    }
    const plain = { success: true, tx: "abc" };
    assert.equal(summarizeResultForTests(plain), plain, "no fields → the same object, as before");
  });
  test("agent.js sends every tool result through jsonForModel; prompt.js writes the positions JSON through it", () => {
    const agent = src("agent.js");
    assert.match(agent, /content: jsonForModel\(result\),/);
    assert.doesNotMatch(agent, /content: JSON\.stringify\(result\)/);
    assert.match(src("prompt.js"), /Open Positions: \$\{jsonForModel\(positions, 2\)\}/);
    assert.doesNotMatch(src("prompt.js"), /JSON\.stringify\(positions/);
  });
  test("the real prompt builder: every role's prompt equals the parent's for the same rows without the fields", async (t) => {
    if (!hasGit()) { t.skip("no git"); return; }
    const wt = fileURLToPath(new URL("..", import.meta.url));
    const parentSrc = gitAt(wt, ["show", `${PARENT_COMMIT}:prompt.js`]).toString();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mktprompt-"));
    for (const e of fs.readdirSync(wt)) if (e !== "prompt.js" && e !== ".git") fs.symlinkSync(path.join(wt, e), path.join(dir, e));
    fs.writeFileSync(path.join(dir, "prompt.js"), parentSrc);
    after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const parent = await import(path.join(dir, "prompt.js"));
    const cur = await import("../prompt.js");
    mock.timers.enable({ apis: ["Date"], now: NOW });
    try {
      const portfolio = { wallet: "W", sol: 1.2, tokens: [] };
      const positions = values[0];
      for (const role of ["GENERAL", "MANAGER", "SCREENER", undefined]) {
        const a = cur.buildSystemPrompt(role, portfolio, positions, { open: 2 }, "lesson", null);
        // 2026-12-06: the hold-override line no longer lists "crash" among the automatic actions
        // (the crash / rug exit rules were removed); that is the only other text change since the parent.
        const b0 = parent.buildSystemPrompt(role, portfolio, strip(positions), { open: 2 }, "lesson", null);
        // 2026-12-28: the "do not chase a pump" sentences were removed from the screener's text.
        const b = withoutChaseRule(b0).replace("TP/SL/trailing/OOR/crash/health", "TP/SL/trailing/OOR/health")
          // The parent serialises today's config: the five degen-lane entries and the five of the harvest straddle decision (2026-12-27) are left out of the prompt now.
          .replace(/\s*"(?:degenLaneMode|degenMinTvlUsd|degenMaxPoolSharePct|degenMaxBotHoldersPct|sameTokenPoolPreference|runupEntry(?:Mode|MinChangePct|BinsBelow|BinsAbove|MaxImpactPct)|degenGraceMinutes|harvestStraddleDecisionMode|harvestStraddleDecisionTimeoutSec|harvestStraddleLlmM(?:inSide|in|ax)Bins)":\s*(?:"[a-z_]+"|[\d.]+|null),(?=\s*")/g, "").replace(/,\s*"degenLaneMode":\s*"[a-z]+"(?=\s*\})/g, "");
        assert.equal(a, b, String(role));
        for (const k of M.MARKET_PNL_FIELDS) assert.ok(!a.includes(`"${k}"`), `${role} ${k}`);
      }
    } finally {
      mock.timers.reset();
    }
  });
});
