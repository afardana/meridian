// The in-place straddle over a range the model chose (2026-12-27): the share math against the real
// SDK, the limits, and the three stages with each failure path (test/straddle-sim-harness.js).
process.env.OPENAI_API_KEY = "mock-key";
process.env.DRY_RUN = "false";
process.env.PERSIST_BACKEND = "json";
process.env.TELEGRAM_BOT_TOKEN = "";
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import BN from "bn.js";
import { hookTree, createSim } from "./straddle-sim-harness.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
hookTree(ROOT);
const R = await import("../straddle-range.js");
const { straddleFailureNextStep } = await import("../harvest-straddle.js");
const sdk = await import("@meteora-ag/dlmm");

const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg}: ${a} vs ${b} (±${tol})`);

test("base share: buying it at the active price gives every bin the same liquidity in the SDK's own spot deposit", () => {
  for (const binStep of [20, 80, 100, 125]) {
    for (const [below, above] of [[34, 34], [50, 18], [10, 40], [63, 5], [5, 14]]) {
      const share = R.straddleBaseShare(below, above, binStep);
      const active = -420;
      const s = binStep / 1e4;
      const SOL = 5e9;
      // raw X per raw Y at the active bin
      const x = Math.floor((SOL * share) / Math.pow(1 + s, active));
      const y = Math.floor(SOL * (1 - share));
      const b = sdk.getLiquidityStrategyParameterBuilder(0);
      const p = sdk.buildLiquidityStrategyParameters(new BN(String(x)), new BN(y), new BN(-below), new BN(above), new BN(binStep), false, new BN(active), b);
      const bins = sdk.toAmountIntoBins(new BN(active), new BN(-below), new BN(above), p.deltaX, p.deltaY, p.x0, p.y0, new BN(binStep), false);
      assert.equal(bins.length, below + above + 1);
      const L = bins.map((q) => Number(q.amountX) * Math.pow(1 + s, Number(q.binId)) + Number(q.amountY));
      near(Math.min(...L) / Math.max(...L), 1, 1e-3, `bin step ${binStep} −${below}/+${above}`);
    }
  }
  assert.equal(R.straddleBaseShare(10, 0, 100), 0);
  assert.ok(R.straddleBaseShare(34, 34, 100) < 0.5, "the token side holds fewer SOL than half: its bins are bought under their own price");
  assert.equal(R.straddleBaseShare(10, 10, 0), null);
});

test("limits: operator keys stay inside the hard limits, junk falls back", () => {
  assert.deepEqual(R.straddleRangeLimits({}), { minSide: 5, minTotal: 20, maxTotal: 69, maxBaseShare: 0.8, minConvertSol: 0.06 });
  const wide = R.straddleRangeLimits({ harvestStraddleLlmMaxBins: 500, harvestStraddleLlmMinBins: 1, harvestStraddleLlmMinSideBins: 0 });
  assert.deepEqual([wide.minSide, wide.minTotal, wide.maxTotal], [5, 20, 120]);
  const tight = R.straddleRangeLimits({ harvestStraddleLlmMaxBins: "40", harvestStraddleLlmMinBins: 60, harvestStraddleLlmMinSideBins: 12 });
  assert.deepEqual([tight.minSide, tight.minTotal, tight.maxTotal], [12, 40, 40]);
  for (const junk of ["x", null, NaN, 30.5, true, {}]) assert.equal(R.straddleRangeLimits({ harvestStraddleLlmMaxBins: junk }).maxTotal, 69);
});

test("clamp: keeps the skew, refuses what is not a range; every result is inside the limits (seeded)", () => {
  const c = (below, above, extra = {}) => R.clampStraddleRange({ below, above, binStep: 100, ...extra });
  assert.deepEqual([c(40, 20).below, c(40, 20).above, c(40, 20).changed], [40, 20, []]);
  assert.deepEqual([c(80, 40).below, c(80, 40).above, c(80, 40).total], [45, 23, 69]);
  assert.deepEqual([c(12, 4).below, c(12, 4).above, c(12, 4).total], [13, 6, 20]);
  assert.equal(c(30, 0).above, 5);
  for (const bad of ["30", 30.5, null, undefined, NaN, Infinity, -1, 5000, true]) assert.equal(c(bad, 20).ok, false, String(bad));
  assert.equal(R.clampStraddleRange({ below: 20, above: 20, binStep: null }).ok, false);
  const small = c(60, 8, { proceedsSol: 0.3 });
  assert.ok(small.ok && small.share * 0.3 >= 0.06 && small.changed.some((t) => /converted/.test(t)));
  assert.equal(c(30, 30, { proceedsSol: 0.05 }).ok, false);

  let seed = 7;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  for (let i = 0; i < 20000; i++) {
    const limits = R.straddleRangeLimits({ harvestStraddleLlmMaxBins: 20 + rnd(160), harvestStraddleLlmMinBins: 10 + rnd(50), harvestStraddleLlmMinSideBins: rnd(20) });
    const proceedsSol = 0.1 + rnd(400) / 100;
    const r = R.clampStraddleRange({ below: rnd(200), above: rnd(200), binStep: [5, 20, 80, 100, 125, 250][rnd(6)], proceedsSol, limits });
    if (!r.ok) { assert.match(r.reason, /too small to split/); continue; }
    assert.ok(r.below >= limits.minSide && r.above >= limits.minSide && r.total >= limits.minTotal && r.total <= limits.maxTotal, JSON.stringify([r, limits]));
    assert.ok(r.share <= limits.maxBaseShare + 1e-9 && r.share * proceedsSol >= limits.minConvertSol - 1e-9, JSON.stringify([r, proceedsSol]));
  }
});

test("clip to bin arrays: the connected part around the active bin", () => {
  const has = (...ids) => (i) => ids.includes(i);
  assert.deepEqual(R.clipToBinArrays({ activeId: -420, below: 34, above: 34, exists: has(-7, -6) }), { below: 34, above: 34, clipped: false });
  assert.deepEqual(R.clipToBinArrays({ activeId: -420, below: 34, above: 34, exists: has(-6) }), { below: 0, above: 34, clipped: true });
  assert.deepEqual(R.clipToBinArrays({ activeId: -360, below: 20, above: 34, exists: has(-6, -4) }), { below: 20, above: 9, clipped: true });
  assert.equal(R.clipToBinArrays({ activeId: -420, below: 5, above: 5, exists: has(-7) }), null);
  assert.deepEqual(R.binArraysOf(-421, -350), [-7, -6, -5]);
});

test("the explicit strategy with the balanced builder's two sides gives the SDK's own parameters", async () => {
  for (const [lower, upper] of [[-500, -431], [-480, -428]]) { // 70 and 53 bins
    const sim = await createSim(ROOT, { lower, upper, sol: 1.3, base: 900, feeSol: 0.02 });
    const width = upper - lower + 1;
    const half = Math.floor(width / 2);
    const range = width % 2 ? { below: half, above: half } : { below: half + 1, above: half - 1 };
    const pd = sim.positionData();
    const theirs = await sim.pool.simulateRebalancePositionWithBalancedStrategy(sim.position, pd, 0, new BN(5000), new BN(0), new BN(120), new BN(5000));
    const ours = await R.simulateExplicitRange({ sdk, BN, pool: sim.pool, positionAddress: sim.position, positionData: pd, range, topUpX: 5000, xWithdrawBps: 120, yWithdrawBps: 5000, strategyType: 0 });
    const plain = (r) => JSON.parse(JSON.stringify({ s: r.simulationResult, lo: r.rebalancePosition.lowerBinId, hi: r.rebalancePosition.upperBinId, n: r.binArrayCount }));
    assert.deepEqual(plain(ours), plain(theirs));
  }
});

const go = (sim, below, above, extra = {}) => sim.dlmm.straddlePositionInPlace({ position_address: sim.position, straddle_bins_below: below, straddle_bins_above: above, straddle_max_impact_pct: 3, reason: "test", ...extra });

test("three stages: −40/+20 on a 70-bin account; share, ranges, even bins, state", async () => {
  const sim = await createSim(ROOT, { sol: 2, moveAfter: { A: 2 } });
  const res = await go(sim, 40, 20);
  assert.equal(res.success, true, res.error);
  assert.deepEqual(res.chosen_range, { below: 40, above: 20 });
  near(res.base_share, R.straddleBaseShare(40, 20, 100), 1e-9, "share");
  assert.deepEqual(sim.sent.map((t) => t.label), ["straddle:withdraw", "straddle:deposit"]);
  assert.deepEqual(sim.sent[0].range, [-460, -400]);
  assert.deepEqual(sim.sent[1].range, [-458, -398], "stage C re-centres on the price of its own moment");
  near(sim.swaps[0].amount, 2 * res.base_share, 0.02, "SOL converted");
  // Even within the purchase's cost and the headroom.
  const perSolBin = Number(sim.sent[1].y) / 41;
  const perBaseBin = (Number(sim.sent[1].x) * Math.pow(1.01, -418)) / ((1 - Math.pow(1.01, -20)) / 0.01);
  near(perBaseBin / perSolBin, 1, 0.05, "liquidity per bin");
  const t = sim.S.getTrackedPosition(sim.position);
  assert.deepEqual([t.bin_range.min, t.bin_range.max, t.straddle_count, t.lane, t.strategy], [-458, -398, 1, "straddle", "spot"]);
  assert.ok(Date.parse(t.profit_grace_until) > Date.now());
  near(t.pending_flow.net_sol_expected, 2, 0.05, "the net deposit stays the capital");
  assert.ok(t.entry_cost_sol > 0);
});

test("a chosen range is spot whatever harvestStraddleShape says, and the limits hold on the live account", async () => {
  const sim = await createSim(ROOT, { sol: 2 });
  const res = await go(sim, 300, 100, { target_strategy: "bid_ask" });
  assert.equal(res.success, true, res.error);
  assert.equal(res.strategy, "spot");
  assert.equal(sim.sent[0].range[1] - sim.sent[0].range[0] + 1, 69);
});

test("pre-check: impact is quoted on the SOL the share really converts; refused before anything is sent", async () => {
  const quotes = [];
  const sim = await createSim(ROOT, { sol: 2, quote: (q, { price }) => { quotes.push(q.amount); return { out_amount: String(Math.floor((q.amount / price) * 0.9 * 1e6)) }; } });
  const res = await go(sim, 40, 20);
  assert.equal(res.pre_check, true); assert.equal(res.changed, false);
  assert.equal(straddleFailureNextStep(res), "close_untouched");
  assert.equal(sim.sent.length, 0); assert.equal(sim.swaps.length, 0);
  near(quotes[0], 2 * R.straddleBaseShare(40, 20, 100), 0.02, "quoted amount");
});

test("bin arrays: a range that needs a new one is narrowed; not usable then → refused untouched", async () => {
  // active −420 is the first bin of array −6; −7 missing leaves nothing below.
  const refused = await createSim(ROOT, { sol: 2, missingArrays: [-7] });
  const a = await go(refused, 30, 30);
  assert.equal(a.pre_check, true); assert.match(a.error, /new bin array/); assert.equal(refused.sent.length, 0);
  // active −400: array −5 (−350..) missing → above is cut from 60 to 49.
  const sim = await createSim(ROOT, { sol: 2, active: -400, missingArrays: [-5] });
  const b = await go(sim, 8, 60);
  assert.equal(b.success, true, b.error);
  assert.match(b.range_clipped, /narrowed/);
  assert.equal(sim.sent[0].new_arrays, 0); assert.ok(sim.sent[0].range[1] <= -351);
  near(b.base_share, R.straddleBaseShare(b.chosen_range.below, b.chosen_range.above, 100), 1e-9, "share follows the narrowed range");
});

/** The compute check of an account or target over 90 bins passes. */
const fits = async () => ({ value: { err: null, unitsConsumed: 700_000 } });

test("a 122-bin account shrinks to the chosen range; the rent it frees is neither spent nor booked as a flow", async () => {
  for (const landed of [true, false]) {
    const straddled = async (lower) => {
      const sim = await createSim(ROOT, { sol: 2, lower, upper: -431, landed, simulate: fits });
      const res = await go(sim, 40, 20);
      assert.equal(res.success, true, res.error);
      return sim;
    };
    const wide = await straddled(-552), same = await straddled(-500);
    assert.deepEqual(wide.sent.map((t) => t.range), same.sent.map((t) => t.range));
    // 52 bins x 112 bytes of rent, in the wallet and nowhere else.
    const refund = (52 * 112 * 6960) / 1e9;
    near(wide.wallet.sol - same.wallet.sol, refund, 1e-8, "wallet");
    assert.deepEqual(wide.swaps, same.swaps, "the purchase is the same SOL");
    const flow = (s) => s.S.getTrackedPosition(s.position).pending_flow.net_sol_expected;
    near(flow(wide), flow(same), 1e-9, `net deposit (${landed ? "landed reserves" : "simulation"})`);
    assert.equal(wide.S.getTrackedPosition(wide.position).entry_cost_sol, same.S.getTrackedPosition(same.position).entry_cost_sol);
  }
  const over = await createSim(ROOT, { sol: 2, lower: -592, upper: -431 }); // 162 bins
  const res = await go(over, 30, 30);
  assert.equal(res.pre_check, true); assert.match(res.error, /162 bins wide/); assert.equal(over.sent.length, 0);
});

test("the real instruction build: a wallet without a wSOL account makes the SDK's estimate fail → full 1.4M limit, never an abort; the account is opened and closed in the same transaction", async (t) => {
  t.mock.method(console, "error", () => {});
  const { ComputeBudgetProgram, PublicKey, ComputeBudgetInstruction } = await import("@solana/web3.js");
  const build = async (estimate) => {
    const sim = await createSim(ROOT, { sol: 2, lower: -552, upper: -431 });
    const conn = {
      ...sim.pool.program.provider.connection, commitment: "confirmed",
      getAccountInfo: async (k) => (k.equals(sim.pool.program.programId) ? { data: Buffer.alloc(0) } : null), // no token account of the wallet exists
      simulateTransaction: estimate,
    };
    const program = sdk.createProgram(conn);
    const TOKEN = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
    Object.assign(sim.pool, { program, opt: {}, rewards: [] });
    for (const k of ["tokenX", "tokenY"]) Object.assign(sim.pool[k], { owner: TOKEN, transferHookAccountMetas: [] });
    Object.assign(sim.pool.lbPair, { reserveX: sim.pool.pubkey, reserveY: sim.pool.pubkey });
    const pd = sim.positionData();
    const resp = await R.simulateExplicitRange({ sdk, BN, pool: sim.pool, positionAddress: new PublicKey(sim.position), positionData: pd, range: { below: 40, above: 20 }, xWithdrawBps: 100, yWithdrawBps: 3000 });
    const { rebalancePositionInstruction: ixs } = await sdk.default.prototype.rebalancePosition.call(sim.pool, resp, new BN(3), pd.owner, 100);
    const limits = ixs.filter((ix) => ix.programId.equals(ComputeBudgetProgram.programId)).map((ix) => ComputeBudgetInstruction.decodeSetComputeUnitLimit(ix).units);
    const names = ixs.map((ix) => ix.programId.toBase58());
    const main = names.indexOf(program.programId.toBase58());
    return { limits, opened: names.slice(0, main).filter((n) => n.startsWith("AToken")).length, closes: ixs.slice(main + 1).filter((ix) => ix.programId.equals(TOKEN) && ix.data[0] === 9).length };
  };
  const failed = await build(async () => ({ value: { err: { InstructionError: [1, { Custom: 3012 }] }, logs: ["AccountNotInitialized user_token_y"] } }));
  assert.deepEqual(failed, { limits: [1_400_000], opened: 2, closes: 1 });
  const estimated = await build(async () => ({ value: { err: null, unitsConsumed: 812_000 } }));
  assert.deepEqual(estimated.limits, [812_000 + 81_200], "a usable estimate gets 10 % on top");
});

test("stage A: rejected → untouched, kept; landed behind an error → recognised by the new amounts → cash out", async () => {
  const rejected = await createSim(ROOT, { sol: 2, fail: { "straddle:withdraw": [new Error("Simulation failed: custom program error: 0x17c3")] } });
  const a = await go(rejected, 45, 10);
  assert.equal(a.stage, "A"); assert.equal(a.changed, false); assert.equal(a.stage_a_outcome, "unchanged");
  assert.equal(straddleFailureNextStep(a), "keep");
  assert.equal(rejected.S.getTrackedPosition(rejected.position).bin_range.min, -500);

  const landed = await createSim(ROOT, { sol: 2, fail: { "straddle:withdraw": [({ land }) => { land(); return new Error("Transaction was not confirmed in 30 seconds"); }] } });
  const b = await go(landed, 45, 10);
  assert.equal(b.stage_a_outcome, "stage_a"); assert.equal(b.changed, true);
  assert.equal(straddleFailureNextStep(b), "close_reranged");
  const t = landed.S.getTrackedPosition(landed.position);
  assert.deepEqual([t.bin_range.min, t.bin_range.max, t.in_place_rerange_count], [-465, -410, 1]);
  near(t.pending_flow.net_sol_expected, 2 * (1 - R.straddleBaseShare(45, 10, 100)), 0.01, "flow booked");

  const external = await createSim(ROOT, { sol: 2, fail: { "straddle:withdraw": [({ acct }) => { acct.lower = -455; acct.upper = -386; acct.y = 1e9; acct.x = 70e6; return new Error("custom program error: 0x17c3"); }] } });
  const c = await go(external, 45, 10);
  assert.equal(c.stage_a_outcome, "external"); assert.equal(straddleFailureNextStep(c), "keep");
});

test("stage B: impact over the cap after A, or a failed buy → cash out", async () => {
  let n = 0;
  const moved = await createSim(ROOT, { sol: 2, quote: (q, { price }) => ({ out_amount: String(Math.floor((q.amount / price) * (n++ ? 0.9 : 0.99) * 1e6)) }) });
  const a = await go(moved, 30, 30);
  assert.equal(a.aborted, true); assert.equal(a.changed, true); assert.equal(moved.swaps.length, 0);
  const failed = await createSim(ROOT, { sol: 2, swap: () => ({ success: false, error: "route gone" }) });
  const b = await go(failed, 30, 30);
  assert.equal(b.stage, "B"); assert.equal(straddleFailureNextStep(b), "close_reranged");
});

test("stage C: one retry with more headroom; a second refusal sells the bought base back → cash out", async () => {
  const funding = () => new Error("Simulation failed: custom program error: 0x1");
  const once = await createSim(ROOT, { sol: 2, fail: { "straddle:deposit": [funding] } });
  const a = await go(once, 25, 35);
  assert.equal(a.success, true, a.error);
  assert.equal(once.sent.filter((t) => t.label === "straddle:deposit").length, 2);
  assert.ok(Number(once.sent[2].x) < Number(once.sent[1].x), "the retry deposits less base");
  assert.deepEqual(once.sent[2].delta, [-25, 35], "over the same range");
  const twice = await createSim(ROOT, { sol: 2, fail: { "straddle:deposit": [funding, funding] } });
  const b = await go(twice, 25, 35);
  assert.equal(b.stage, "C"); assert.equal(b.changed, true);
  assert.deepEqual(twice.swaps.map((s) => s.input), ["SOL", "BASE"]);
});

test("HOLD and DRY_RUN: nothing is sent", async () => {
  const sim = await createSim(ROOT, { sol: 2 });
  process.env.DRY_RUN = "true";
  const dry = await go(sim, 30, 20);
  process.env.DRY_RUN = "false";
  assert.deepEqual(dry.would_straddle.range, { below: 30, above: 20 });
  sim.S.setPositionHold(sim.position, true, "op");
  assert.equal((await go(sim, 30, 20)).blocked, true);
  assert.equal(sim.sent.length, 0);
});

test("over 70 bins (harvestStraddleLlmMaxBins raised): the account grows, its rent is not taken from the proceeds", async () => {
  const run = async (above70, wallet = { sol: 0.5, base: 0 }) => {
    const sim = await createSim(ROOT, { sol: 2, wallet, simulate: fits });
    sim.config.management.harvestStraddleLlmMaxBins = 120;
    try { return { sim, res: await go(sim, above70 ? 60 : 35, above70 ? 59 : 34) }; } finally { sim.config.management.harvestStraddleLlmMaxBins = 69; }
  };
  const { sim, res } = await run(true);
  assert.equal(res.success, true, res.error);
  assert.deepEqual(res.chosen_range, { below: 60, above: 59 });
  assert.deepEqual(sim.sent.map((t) => t.range), [[-480, -361], [-480, -361]]);
  const share = R.straddleBaseShare(60, 59, 100);
  near(sim.swaps[0].amount / (2 * share), 0.995, 2e-3, "the whole share is converted although ◎0.04 of rent left the wallet");
  const poor = await run(true, { sol: 0.05, base: 0 });
  assert.equal(poor.res.pre_check, true); assert.match(poor.res.error, /grows the account for ◎0\.0\d+ of rent/);
  assert.equal(poor.sim.sent.length, 0);
  assert.equal((await run(false, { sol: 0.05, base: 0 })).res.success, true, "no rent, no refusal, up to 70 bins");
});

test("compute: a wide account whose stage A or C needs too much is refused before anything is sent, in both modes", async () => {
  const units = (unitsConsumed) => async () => ({ value: { err: null, unitsConsumed } });
  const own = (lower, simulate) => createSim(ROOT, { sol: 2, lower, upper: -431, simulate });
  const rule = (sim) => sim.dlmm.straddlePositionInPlace({ position_address: sim.position, straddle_ratio: 0.5 });
  // Rule mode re-centres over the account's own width; here stage A deposits SOL only.
  for (const [lower, cu, ok] of [[-550, 900_000, true], [-550, 1_210_000, false], [-580, 1_350_000, false], [-580, 900_000, true], [-512, 1_300_000, true]]) {
    const sim = await own(lower, units(cu));
    const res = await rule(sim);
    assert.equal(res.success, ok, `${-431 - lower + 1} bins at ${cu}: ${res.error}`);
    if (!ok) { assert.equal(res.pre_check, true); assert.match(res.error, /too many bins for one transaction/); assert.equal(sim.sent.length + sim.swaps.length, 0); }
  }
  // No figure (RPC down): kept and put off three times in a row, then the model lets 110 pass and refuses 120 (SOL only: stage C could need the whole 1.4M) and 150.
  const { straddleFailureNextStep } = await import("../harvest-straddle.js");
  for (const [lower, ok] of [[-540, true], [-550, false], [-580, false]]) {
    const sim = await own(lower);
    for (let i = 1; i <= 3; i++) {
      const res = await rule(sim);
      assert.deepEqual([res.success, res.deferred, straddleFailureNextStep(res)], [false, true, "keep"]);
      assert.match(res.error, new RegExp(`deferred ${i}/3`)); assert.equal(sim.sent.length + sim.swaps.length, 0);
    }
    const res = await rule(sim);
    assert.equal(res.success, ok, res.error); if (!ok) assert.equal(res.pre_check, true);
  }
  const llm = await own(-580, units(1_253_614));
  const refused = await go(llm, 40, 20);
  assert.equal(refused.pre_check, true); assert.equal(llm.sent.length, 0);
});
