// One claim, counted once in the claim ledger (claimLedgerOf / recordClaim, 2027-01-02): while a slow
// claim waits for its confirmation the poller can read Meteora's record that already contains it.
// Real claimFees, straddlePositionInPlace, valuation read and state functions; fakes for chain and HTTP.
process.env.OPENAI_API_KEY = "mock-key";
process.env.OPENROUTER_API_KEY = "mock-key";
process.env.PERSIST_BACKEND = "json";
process.env.DRY_RUN = "false";

import { test, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { hookTree, createSim, MINT } from "./straddle-sim-harness.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
hookTree(ROOT);
const pnl = await import("../tools/pnl.js");
const S = await import("../state.js");
const { config } = await import("../config.js");
const SOL = config.tokens.SOL;
const SOL_USD = 150;
const near = (a, b, eps, msg) => assert.ok(Math.abs(a - b) <= eps, `${msg ?? ""} ${a} vs ${b}`);

const realFetch = globalThis.fetch;
const saved = { sig: config.pnl.signatureCheckIntervalSec, mkt: config.management.marketPnlDisplayEnabled, solMode: config.management.solMode };
after(() => { globalThis.fetch = realFetch; setTimeout(() => process.exit(process.exitCode ?? 0), 50).unref(); });
beforeEach(() => { pnl.resetMeteoraCacheForTests(); pnl.resetPoolDiscoveryCacheForTests(); config.pnl.signatureCheckIntervalSec = 1e9; config.management.marketPnlDisplayEnabled = false; });
afterEach(() => { config.pnl.signatureCheckIntervalSec = saved.sig; config.management.marketPnlDisplayEnabled = saved.mkt; config.management.solMode = saved.solMode; });

/** A position with unclaimed SOL fees and what Meteora's record shows of it. `chainClaimed` = the account's own counter. */
async function bot({ sol = 3, feeSol = 0.089, booked = 0.112, fail } = {}) {
  const sim = await createSim(ROOT, { sol, feeSol, active: -400, landed: true, ...(fail ? { fail } : {}) });
  const w = { sim, meteoraFees: booked, chainClaimed: booked, fetches: 0, midSend: null, sendError: null };
  const pool = S.getTrackedPosition(sim.position).pool;
  const tot = (v) => ({ total: { sol: v, usd: v * SOL_USD } });
  globalThis.fetch = async (url) => {
    const u = String(url);
    const json = (b) => ({ ok: true, status: 200, json: async () => b, text: async () => JSON.stringify(b), headers: new Map() });
    if (u.includes("datapi.jup.ag")) return json([{ id: SOL, usdPrice: SOL_USD }, { id: MINT, usdPrice: 0.001 }]);
    if (u.includes("/pnl?")) { w.fetches++; return json({ positions: [{ positionAddress: sim.position, poolAddress: pool, allTimeDeposits: tot(sol), allTimeWithdrawals: tot(0), allTimeFees: tot(w.meteoraFees), createdAt: 1_700_000_000, tokenX: "SIM", tokenY: "SOL", feePerTvl24h: 5, isOutOfRange: false }] }); }
    if (u.includes("pool-discovery-api")) return json({ data: [{ pool_address: pool }] });
    throw new Error(`offline: ${new URL(u).host}`);
  };
  /** One poller reading: the real valuation of the account as it is on chain now. */
  w.read = async () => {
    const a = sim.acct;
    const positionData = {
      lowerBinId: a.lower, upperBinId: a.upper, totalXAmount: String(a.x), totalYAmount: String(a.y), feeX: String(a.feeX), feeY: String(a.feeY),
      lastUpdatedAt: { toString: () => String(Math.round(1e9 + w.chainClaimed * 1e6)) },
      totalClaimedFeeXAmount: { toString: () => "0" }, totalClaimedFeeYAmount: { toString: () => String(Math.round(w.chainClaimed * 1e9)) },
      positionBinData: [{ binId: a.lower, positionLiquidity: "1", positionXAmount: "0", positionYAmount: String(a.y) }],
    };
    const map = new Map([[pool, { lbPair: { tokenXMint: { toString: () => MINT }, tokenYMint: { toString: () => SOL }, activeId: -400, binStep: 100 }, tokenX: { mint: { decimals: 6 } }, tokenY: { mint: { decimals: 9 } }, lbPairPositionsData: [{ publicKey: { toString: () => sim.position }, positionData }] }]]);
    return (await pnl.buildPositionsFromMapForTests("WaLLet11111111111111111111111111111111111111", map)).positions[0];
  };
  w.row = () => S.getTrackedPosition(sim.position);
  sim.pool.claimSwapFee = async () => (sim.acct.feeY > 0 ? [{}] : []);
  const send = globalThis.__SIM.sendAndConfirmWithRetry;
  globalThis.__SIM.sendAndConfirmWithRetry = async (...a) => {
    const fees = sim.acct.feeY / 1e9;
    let r;
    if (a[3] === "claim:fees") {
      if (w.sendError === "refused") throw new Error("simulation failed");
      sim.acct.feeY = 0;
      r = { txHash: `claim-${Math.random()}`, fee: 5000 };
    } else r = await send(...a);
    w.chainClaimed += fees;
    await w.midSend?.(fees, a[3]); // landed, not confirmed to the bot yet: the poller goes on
    if (w.sendError) throw new Error(w.sendError);
    return r;
  };
  w.claim = () => sim.dlmm.claimFees({ position_address: sim.position });
  return w;
}

test("LM-SOL: a slow claim that Meteora books before the bot does is counted once", async () => {
  const w = await bot();
  const before = await w.read();
  near(before.pnl_pct, ((0.089 + 0.112) / 3) * 100, 0.01);
  w.midSend = async (fees) => {
    w.meteoraFees += fees;
    await w.read();
    near(w.row().total_fees_claimed_sol, 0.201, 1e-9, "the floor took Meteora's figure while the claim was open");
  };
  assert.equal((await w.claim()).success, true);
  const t = w.row();
  near(t.total_fees_claimed_sol, 0.201, 1e-9);
  near(t.total_fees_claimed_true_usd, 0.201 * SOL_USD, 1e-6);
  near(t.cumulative_fees_claimed_sol, 0.201, 1e-9);
  near(t.cumulative_fees_claimed_true_usd, 0.201 * SOL_USD, 1e-6);
  near((await w.read()).pnl_pct, before.pnl_pct, 0.011, "no step at an unchanged bin");
  assert.ok(Date.parse(t.last_claim_at) > 0);
  assert.equal(t.own_fee_samples, null);
  assert.match(t.notes.at(-1), /Claimed ~◎0\.089000 fees/, "the note names the claim, not the booked rest");
});

test("the same amounts without the snapshot: the old step of one claim", async () => {
  const w = await bot();
  const before = await w.read();
  w.sim.acct.feeY = 0; w.chainClaimed += 0.089; w.meteoraFees += 0.089;
  await w.read();
  S.recordClaim(w.sim.position, { sol: 0.089, usd: 0.089 * SOL_USD });
  near((await w.read()).pnl_pct - before.pnl_pct, 2.97, 0.02, "LM-SOL −6.04 → −3.08");
});

test("fast claims, several in a row, Meteora far behind: the ledger covers the lag and nothing is counted twice when it catches up", async () => {
  const w = await bot();
  const before = await w.read();
  for (const [i, fee] of [0.089, 0.03, 0.05].entries()) {
    w.sim.acct.feeY = Math.round(fee * 1e9);
    if (i) w.sim.acct.y -= Math.round(fee * 1e9); // earned out of the same total, so PnL stays
    w.midSend = async () => { await w.read(); }; // the record does not have it yet
    assert.equal((await w.claim()).success, true);
    near((await w.read()).pnl_pct, before.pnl_pct, 0.011, `claim ${i + 1}: no drop while Meteora lags`);
  }
  near(w.row().total_fees_claimed_sol, 0.112 + 0.169, 1e-9);
  w.meteoraFees += 0.169;
  pnl.resetMeteoraCacheForTests();
  near((await w.read()).pnl_pct, before.pnl_pct, 0.011);
  near(w.row().total_fees_claimed_sol, 0.281, 1e-9);
});

test("Meteora values the claim a little differently: the higher of the two, never both", async () => {
  for (const factor of [0.97, 1.03]) {
    const w = await bot();
    await w.read();
    w.midSend = async (fees) => { w.meteoraFees += fees * factor; await w.read(); };
    await w.claim();
    near(w.row().total_fees_claimed_sol, 0.112 + 0.089 * Math.max(1, factor), 1e-9, `factor ${factor}`);
  }
});

test("an older operator claim is booked during ours: short by the smaller one until Meteora has ours, then exact", async () => {
  const w = await bot();
  await w.read();
  w.midSend = async () => { w.meteoraFees += 0.02; await w.read(); };
  await w.claim();
  near(w.row().total_fees_claimed_sol, 0.112 + 0.089, 1e-9);
  w.meteoraFees += 0.089;
  pnl.resetMeteoraCacheForTests();
  await w.read();
  near(w.row().total_fees_claimed_sol, 0.112 + 0.02 + 0.089, 1e-9);
});

test("a refused claim books nothing; one that timed out but landed is booked once, by Meteora's record, and the next claim on top", async () => {
  const w = await bot();
  await w.read();
  w.sendError = "refused";
  assert.equal((await w.claim()).success, false);
  near(w.row().total_fees_claimed_sol, 0.112, 1e-9);
  assert.equal(w.row().last_claim_at, null);
  w.sendError = "block height exceeded";
  w.midSend = async (fees) => { w.meteoraFees += fees; await w.read(); };
  assert.equal((await w.claim()).success, false);
  near(w.row().total_fees_claimed_sol, 0.201, 1e-9);
  w.sendError = null;
  w.sim.acct.feeY = 4e7;
  assert.equal((await w.claim()).success, true);
  near(w.row().total_fees_claimed_sol, 0.241, 1e-9);
});

test("units: the legacy field follows solMode, each unit is judged on its own, no snapshot = added", () => {
  let n = 0;
  const open = () => { const p = `CLAIM_ONCE_UNITS_${n++}`; S.trackPosition({ position: p, pool: "POOL_CO", pool_name: "CO-SOL", amount_sol: 1, strategy: "spot" }); return p; };
  for (const solMode of [true, false]) {
    config.management.solMode = solMode;
    const p = open();
    S.recordClaim(p, { sol: 0.1, usd: 15 }, S.claimLedgerOf(p));
    const before = S.claimLedgerOf(p);
    assert.deepEqual(before, { sol: 0.1, usd: 15 });
    S.syncClaimedFeesFloor(p, { sol: 0.14, usd: 20 }); // part of the SOL, all of the USD and more
    S.recordClaim(p, { sol: 0.05, usd: 4 }, before);
    const t = S.getTrackedPosition(p);
    near(t.total_fees_claimed_sol, 0.15, 1e-12); near(t.total_fees_claimed_true_usd, 20, 1e-12);
    near(t.total_fees_claimed_usd, solMode ? 0.15 : 20, 1e-12);
    near(t.cumulative_fees_claimed_sol, 0.15, 1e-12); near(t.cumulative_fees_claimed_true_usd, 20, 1e-12);
    for (const none of [null, undefined, {}, { sol: NaN, usd: NaN }]) S.recordClaim(p, { sol: 0.01, usd: 1 }, none);
    near(t.total_fees_claimed_sol, 0.19, 1e-12); near(t.total_fees_claimed_true_usd, 24, 1e-12);
    S.recordClaim(p, { sol: 0, usd: 0 }, S.claimLedgerOf(p)); // unpriced fees: nothing booked, the stamps are
    near(t.total_fees_claimed_sol, 0.19, 1e-12);
  }
  assert.equal(S.claimLedgerOf("nobody"), null);
});

test("straddle: the fees of stage A and of stage C are counted once each, booked early or late by Meteora", async () => {
  for (const early of [true, false]) {
    const w = await bot({ sol: 2, feeSol: 0.04, booked: 0.01 });
    await w.read();
    const stages = [];
    w.midSend = async (fees, label) => {
      stages.push([label, fees]);
      if (early) w.meteoraFees += fees;
      await w.read();
      if (label === "straddle:withdraw") w.sim.acct.feeY = 2e7; // earned before stage C
    };
    const r = await w.sim.dlmm.straddlePositionInPlace({ position_address: w.sim.position, straddle_max_impact_pct: 5 });
    assert.equal(r.success, true, r.error);
    assert.deepEqual(stages, [["straddle:withdraw", 0.04], ["straddle:deposit", 0.02]]);
    near(w.row().total_fees_claimed_sol, 0.07, 1e-9, early ? "early" : "late");
  }
});

test("straddle: stage A lost to another transaction that claimed the fees, Meteora first", async () => {
  const w = await bot({ sol: 2, feeSol: 0.04, booked: 0.01, fail: { "straddle:withdraw": [] } });
  await w.read();
  globalThis.__SIM.sendAndConfirmWithRetry = async () => {
    Object.assign(w.sim.acct, { feeY: 0, lower: w.sim.acct.lower + 9, upper: w.sim.acct.upper + 9, x: 5e7 });
    w.chainClaimed += 0.04; w.meteoraFees += 0.04;
    await w.read();
    throw new Error("Transaction simulation failed: custom program error: 0x17c3");
  };
  const r = await w.sim.dlmm.straddlePositionInPlace({ position_address: w.sim.position, straddle_max_impact_pct: 5 });
  assert.equal(r.external_change, true, JSON.stringify(r));
  near(w.row().total_fees_claimed_sol, 0.05, 1e-9);
  assert.ok(w.row().last_claim_at);
});
