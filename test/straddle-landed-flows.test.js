// Straddle stage flows booked from the landed transaction; the stage-C leftover (2026-12-18).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import {
  tokenDeltaFromTx, reserveFlowFromTx, flowOutSol, simulatedFlowRaw, straddleStageFlow, stageCLeftover,
  mergeStraddleLeftover, straddleLeftoverRecordField, straddleLeftoverNetSol,
} from "../straddle-flow.js";
import { modelledNetComponents, modelledNetFields } from "../modelled-net.js";

const FX = JSON.parse(fs.readFileSync(new URL("./fixtures/straddle-landed-brok.json", import.meta.url), "utf8"));
const near = (a, b, eps) => Math.abs(a - b) <= eps;
const pB = Math.pow(1 + FX.bin_step / 1e4, FX.stage_b_active_bin) * Math.pow(10, FX.dec_x - 9); // stage-B active-bin price
const WALLET = FX.tx.C.meta.preTokenBalances.find((b) => b.mint === FX.mint_x && b.owner !== FX.pool).owner;
const ctx = { lbPair: FX.pool, mintX: FX.mint_x, mintY: FX.mint_y, decX: FX.dec_x, solPerBase: pB };

// A simulation of stage C that reproduces the logged booking (+◎0.9551 in): the top-up of the log,
// nothing of the position's own X, the Y the headroom bps handed back.
const yBackLamports = Math.round((FX.log.c_topup_tokens * pB - FX.log.c_booked_in_sol) * 1e9);
const respC = { simulationResult: { actualAmountXWithdrawn: 0, actualAmountXDeposited: Math.round(FX.log.c_topup_tokens * 1e6), actualAmountYWithdrawn: yBackLamports, actualAmountYDeposited: 0 } };

test("the stage-B price of the fixture reproduces the stored entry premium", () => {
  assert.ok(near(FX.swap_sol - FX.bought_x * pB, FX.record.entry_cost_sol, 1e-5));
});

test("reserve deltas of the landed stage-C transaction (BROK 495yfF79)", () => {
  const r = reserveFlowFromTx(FX.tx.C, ctx);
  assert.equal(r.ok, true);
  assert.equal(r.outXRaw, -63797904443);            // the program took 63,797.904443 BROK
  assert.equal(r.outYRaw, 23108122);                // and handed ◎0.023108122 back
  const a = reserveFlowFromTx(FX.tx.A, ctx);        // stage A: SOL out + the X fee it claimed
  assert.equal(a.ok, true);
  assert.equal(a.outYRaw, 1010475767);
  assert.equal(a.outXRaw, 1189);
});

test("landed vs simulated booking: stage C booked ◎0.030 less than the simulation (BROK replay)", () => {
  const sim = straddleStageFlow({ tx: null, resp: respC, ...ctx });
  assert.equal(sim.source, "simulation");
  assert.ok(near(-sim.out, FX.log.c_booked_in_sol, 1e-6), `simulated in ${-sim.out}`);
  const landed = straddleStageFlow({ tx: FX.tx.C, resp: respC, ...ctx });
  assert.equal(landed.source, "landed");
  assert.ok(near(-landed.out, 0.925013, 2e-5), `landed in ${-landed.out}`);
  assert.ok(near(landed.out - sim.out, 0.0301, 5e-4));
  // Net deposit after C and the offset Meteora's indexer then leaves (resolvePendingFlow keeps it).
  const before = FX.log.net_after_c_sol - FX.log.c_booked_in_sol;
  const meteoraNet = FX.log.net_after_c_sol + FX.log.meteora_settled_offset_sol;
  const newNet = before - landed.out;
  const newOffset = meteoraNet - newNet;
  assert.ok(near(newOffset - FX.log.meteora_settled_offset_sol, 0.0301, 5e-4));
  // The close adds the offset to Meteora's closed pnl: the booked pnl rises by the same ◎0.030,
  // the live PnL % on the ◎2 capital by ≈ 1.5 pp.
  assert.ok(near((newOffset - FX.log.meteora_settled_offset_sol) / 2 * 100, 1.5, 0.05));
});

test("read failure → simulation fallback, never a throw", () => {
  const cases = [
    null,
    { meta: null },
    FX.tx.C_failed,                                                                      // failed on chain
    { meta: { err: null, preTokenBalances: [], postTokenBalances: [] } },                // no reserves
    { meta: { err: null, preTokenBalances: FX.tx.C.meta.preTokenBalances, postTokenBalances: FX.tx.C.meta.postTokenBalances.filter((b) => !(b.owner === FX.pool && b.mint === FX.mint_y)) } }, // reserve missing in post
    { meta: { err: null, preTokenBalances: [...FX.tx.C.meta.preTokenBalances, FX.tx.C.meta.preTokenBalances[1]], postTokenBalances: FX.tx.C.meta.postTokenBalances } }, // ambiguous
    { meta: { err: null, preTokenBalances: [{ owner: FX.pool, mint: FX.mint_x, accountIndex: 4, uiTokenAmount: { amount: "x" } }], postTokenBalances: [] } },
    { get meta() { throw new Error("boom"); } },
  ];
  for (const tx of cases) {
    const f = straddleStageFlow({ tx, resp: respC, ...ctx });
    assert.equal(f.source, "simulation");
    assert.ok(typeof f.reason === "string" && f.reason.length > 0);
    assert.ok(near(-f.out, FX.log.c_booked_in_sol, 1e-6));
  }
  assert.equal(reserveFlowFromTx(FX.tx.C, { ...ctx, lbPair: null }).ok, false);
  assert.equal(tokenDeltaFromTx(FX.tx.C_failed, { owner: FX.pool, mint: FX.mint_x }).reason, "transaction failed on chain");
});

test("stage-C leftover: landed from the wallet's own token balance, simulation as fallback", () => {
  const lo = stageCLeftover({ tx: FX.tx.C, resp: respC, wallet: WALLET, mintX: FX.mint_x, decX: FX.dec_x, boughtX: FX.bought_x });
  assert.equal(lo.source, "landed");
  assert.ok(near(lo.tokens, 3170.994695, 1e-6));
  const sim = stageCLeftover({ tx: null, resp: respC, wallet: WALLET, mintX: FX.mint_x, decX: FX.dec_x, boughtX: FX.bought_x });
  assert.equal(sim.source, "simulation");
  assert.ok(near(sim.tokens, FX.bought_x - FX.log.c_topup_tokens, 1e-6)); // the headroom alone
  assert.equal(stageCLeftover({ tx: FX.tx.C, resp: respC, wallet: WALLET, mintX: FX.mint_x, decX: FX.dec_x, boughtX: 0 }).tokens, 0);
});

test("leftover merges over straddles and is carried to the perf record", async () => {
  let l = mergeStraddleLeftover(null, { tokens: 3170.994695, solPerBase: pB, source: "landed", at: "2026-12-15T01:04:00.000Z" });
  assert.deepEqual(Object.keys(l), ["tokens", "sol_at_b_price", "straddles", "first_at", "last_at", "source"]);
  assert.ok(near(l.sol_at_b_price, 3170.994695 * pB, 1e-6));
  l = mergeStraddleLeftover(l, { tokens: 100, solPerBase: 2e-5, source: "simulation", at: "2026-12-15T06:00:00.000Z" });
  assert.equal(l.straddles, 2);
  assert.equal(l.source, "mixed");
  assert.equal(l.first_at, "2026-12-15T01:04:00.000Z");
  assert.ok(near(l.tokens, 3270.994695, 1e-6));
  assert.equal(mergeStraddleLeftover(l, { tokens: 0, solPerBase: 1 }), l);
  assert.equal(straddleLeftoverRecordField({}), undefined);
  assert.deepEqual(straddleLeftoverRecordField({ straddle_leftover: l }), l);

  const { buildPerfRecord } = await import("../perf-record.js");
  const tracked = { position: FX.position, pool: FX.pool, pool_name: "BROK-SOL", amount_sol: 2, straddle_count: 1, deployed_at: "2026-12-14T23:10:00.000Z", straddle_leftover: l };
  const rec = buildPerfRecord({ source: "closed_api", tracked, close: { pnl_sol: 0.1, pnl_pct: 5 }, extra: {} });
  assert.deepEqual(rec.straddle_leftover, l);
  const recNone = buildPerfRecord({ source: "closed_api", tracked: { ...tracked, straddle_leftover: undefined }, close: { pnl_sol: 0.1, pnl_pct: 5 }, extra: {} });
  assert.equal("straddle_leftover" in recNone, false);
});

test("modelled net: leftover adds only its price change; no double count with the entry premium", () => {
  const base = { pnl_sol: 0.1, total_gas_sol: 0.0002, exit_slippage_sol: 0.001, entry_cost_sol: 0.004, entry_cost_source: "straddle", exit_swap: { gas_sol: 0.00001 } };
  const plain = modelledNetComponents(base);
  assert.deepEqual(Object.keys(plain), ["gross", "gas", "exit_swap_gas", "exit_slippage", "entry_premium", "net"]);
  // Leftover recorded, close reference price = the stage-B price → the component is 0: the
  // premium (paid on every bought token) is not counted twice and the leftover's book value is
  // not added as a gain.
  const flat = modelledNetComponents({ ...base, straddle_leftover: { tokens: 1000, sol_at_b_price: 1000 * pB }, exit_swap: { gas_sol: 0.00001, ref_price_sol: pB } });
  assert.equal(flat.straddle_leftover, 0);
  assert.equal(flat.net, plain.net);
  // No reference price (no exit swap yet / reconcile close): component 0, key present.
  const noRef = modelledNetComponents({ ...base, straddle_leftover: { tokens: 1000, sol_at_b_price: 1000 * pB } });
  assert.equal(noRef.straddle_leftover, 0);
  assert.equal(noRef.net, plain.net);
  const up = modelledNetComponents({ ...base, straddle_leftover: { tokens: 1000, sol_at_b_price: 1000 * pB }, exit_swap: { gas_sol: 0.00001, ref_price_sol: pB * 1.1 } });
  assert.ok(near(up.straddle_leftover, 1000 * pB * 0.1, 1e-6));
  assert.ok(near(up.net - plain.net, 1000 * pB * 0.1, 2e-6));
  assert.equal(straddleLeftoverNetSol({ straddle_leftover: { tokens: 1, sol_at_b_price: 1 } }), null);
});

test("BROK replay: landed booking + leftover close the wallet gap (◎−0.039 → within ◎0.001)", async () => {
  const R = FX.record;
  const ref = (R.exit_swap.sol_received + R.exit_slippage_sol) / R.exit_tokens_swapped;
  // As booked: the modelled net the record kept.
  const old = modelledNetComponents({ pnl_sol: R.pnl_sol, total_gas_sol: R.total_gas_sol, exit_slippage_sol: R.exit_slippage_sol, entry_cost_sol: R.entry_cost_sol, entry_cost_source: R.entry_cost_source, exit_swap: R.exit_swap });
  assert.ok(near(old.net, R.pnl_sol_net_modelled_booked, 2e-6));
  assert.ok(near(old.net - R.wallet_net_sol, -0.0392, 5e-4));
  // With the fix: the stage-C flow booked from the transaction raises the closed pnl by the
  // offset change, and the leftover's price change joins the modelled net through the exit swap.
  const landed = straddleStageFlow({ tx: FX.tx.C, resp: respC, ...ctx });
  const sim = straddleStageFlow({ tx: null, resp: respC, ...ctx });
  const lo = stageCLeftover({ tx: FX.tx.C, resp: respC, wallet: WALLET, mintX: FX.mint_x, decX: FX.dec_x, boughtX: FX.bought_x });
  const rec = {
    pnl_sol: R.pnl_sol + (landed.out - sim.out), total_gas_sol: R.total_gas_sol, exit_slippage_sol: R.exit_slippage_sol,
    entry_cost_sol: R.entry_cost_sol, entry_cost_source: R.entry_cost_source,
    straddle_leftover: mergeStraddleLeftover(null, { tokens: lo.tokens, solPerBase: pB, source: lo.source }),
  };
  const { applyExitSwapOutcome } = await import("../lessons.js");
  applyExitSwapOutcome(rec, { sol_received: R.exit_swap.sol_received, gas_sol: R.exit_swap.gas_sol, tokens_swapped: R.exit_tokens_swapped, ref_price_sol: ref });
  assert.ok(near(rec.exit_swap.ref_price_sol, ref, 1e-12));
  assert.ok(near(rec.exit_slippage_sol, R.exit_slippage_sol, 2e-6));
  assert.ok(rec.pnl_sol_net_components.straddle_leftover > 0.008 && rec.pnl_sol_net_components.straddle_leftover < 0.0095);
  assert.ok(Math.abs(rec.pnl_sol_net - R.wallet_net_sol) < 0.001, `new modelled ${rec.pnl_sol_net} vs wallet ${R.wallet_net_sol}`);
  // A record without a leftover keeps exit_swap and the components as before.
  const plain = { pnl_sol: R.pnl_sol, total_gas_sol: R.total_gas_sol };
  applyExitSwapOutcome(plain, { sol_received: R.exit_swap.sol_received, gas_sol: R.exit_swap.gas_sol, tokens_swapped: R.exit_tokens_swapped, ref_price_sol: ref });
  assert.equal("ref_price_sol" in plain.exit_swap, false);
  assert.equal("straddle_leftover" in plain.pnl_sol_net_components, false);
  assert.ok(modelledNetFields(plain));
});

test("simulatedFlowRaw / flowOutSol agree with the old inline netOutSol", () => {
  const r = { simulationResult: { actualAmountXWithdrawn: "5000000", actualAmountXDeposited: { toString: () => "2000000" }, actualAmountYWithdrawn: 3e9, actualAmountYDeposited: 1e9 } };
  const raw = simulatedFlowRaw(r);
  assert.deepEqual(raw, { outXRaw: 3000000, outYRaw: 2e9 });
  assert.ok(near(flowOutSol({ ...raw, decX: 6, solPerBase: 0.01 }), 2 + 3 * 0.01, 1e-12));
  assert.equal(flowOutSol({ ...raw, decX: 6, solPerBase: 0 }), 2);
});

test("wiring in tools/dlmm.js, state.js and perf-record.js", () => {
  const dlmm = fs.readFileSync(new URL("../tools/dlmm.js", import.meta.url), "utf8");
  const body = dlmm.slice(dlmm.indexOf("export async function straddlePositionInPlace"), dlmm.indexOf("// ─── Helpers ───"));
  assert.match(body, /sendAndConfirmWithRetry\(getConnection\(\), tx, \[wallet\], lbl, undefined, walletOps\.enforced\(\) \? ownTxSendOpts\(position_address, \{ keepTx: true \}\) : \{ keepTx: true \}\)/);
  assert.match(body, /if \(landedTx\) landedTxFor\.set\(resp, landedTx\);/);
  assert.match(body, /flow = straddleStageFlow\(\{ tx: landedTxFor\.get\(resp\), resp, lbPair: poolAddress, mintX: baseMint, mintY: quoteMint, decX, solPerBase \}\);/);
  assert.match(body, /const out = principalOutSol\(flow\.out, claimedFeesSol\);/);
  assert.match(body, /landed amounts unavailable \(\$\{flow\.reason\}\) — booked from the simulation/);
  assert.match(body, /stageCLeftover\(\{ tx: landedTxFor\.get\(respC\)/);
  assert.match(body, /buy_premium_sol: straddleEntryCost\(\{ swapSol, boughtTokens: boughtX, solPerBase \}\),\s*leftover,/);
  // Stage C tops up the bought base plus what stage A's X headroom returned (2026-12-18,
  // straddleBaseSplit); the entry cost above still uses the bought base only.
  assert.match(body, /const topUpRaw = straddleTopUpRaw\(straddleX, decX, headroomBps, feeBpsX\);/);
  assert.match(dlmm, /return await settledSend\(conn, txHash, label, \{ deferFee: opts\?\.deferFee === true, slot, keepTx: opts\?\.keepTx === true, boundRead: opts\?\.boundRead \}\);/);
  const state = fs.readFileSync(new URL("../state.js", import.meta.url), "utf8");
  assert.match(state, /pos\.straddle_leftover = merged;/);
});

test("fetchTxFeeAndTx hands back the transaction of the fee read; fetchTxFeeLamports unchanged", async () => {
  const { fetchTxFeeAndTx, fetchTxFeeLamports } = await import("../tools/dlmm.js");
  let calls = 0;
  const conn = { getTransaction: async () => { calls++; return calls < 2 ? null : { meta: { fee: 8094, preTokenBalances: [] } }; } };
  const r = await fetchTxFeeAndTx(conn, "sig", { attempts: 3, delayMs: 1 });
  assert.equal(r.fee, 8094);
  assert.equal(r.tx.meta.fee, 8094);
  assert.equal(calls, 2);
  const miss = await fetchTxFeeAndTx({ getTransaction: async () => { throw new Error("nope"); } }, "sig", { attempts: 2, delayMs: 1 });
  assert.deepEqual(miss, { fee: 5000, tx: null });
  assert.equal(await fetchTxFeeLamports({ getTransaction: async () => ({ meta: { fee: 7000 } }) }, "sig"), 7000);
});
