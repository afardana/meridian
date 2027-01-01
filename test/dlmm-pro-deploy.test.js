// The bot opens DLMM Pro positions itself (plan 21, release C): search, admission, deploy check, the open and the
// first seconds after it, through the real screening, executor and deploy code over the in-memory chain of
// test/pro-harness.js (real account bytes and SDK building). Off / manage: test/dlmm-pro-deploy-off.test.js.
import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import * as H from "./pro-harness.js";

const { world, POOL, SOL } = H;
const HOUR = 3_600_000;
const bot = await H.loadProBot({
  dlmmProMode: "deploy", dlmmProHoldOpenedBefore: new Date(Date.now() - 10 * HOUR).toISOString(),
  timeframe: "1h", minTvl: 100_000, maxTvl: 2_000_000, degenLaneMode: "enforce", scoutTierEnabled: false, degenMinTvlUsd: 15_000, degenMaxPoolSharePct: 2, degenGraceMinutes: 5,
  minTxPerMin: 5, minFeeActiveTvlRatio: 0.05, minVolumeTvlRatio: 0.1, minBinStep: 80, maxBinStep: 125, rankAdmitCount: 5, avoidPvpSymbols: false,
  pumpGateMode: "off", reentryGateMode: "off", postStopCooldownMode: "enforce", tvlDrainEnabled: false, runupEntryMode: "enforce", runupEntryMinChangePct: 20, rankSteadyEnvelopeEnabled: false,
  deployAmountSol: 1, gasReserve: 0.2, maxPositions: 3, maxDeployAmount: 50, minBinsBelow: 35, maxBinsBelow: 69, strategy: "bid_ask", lpStudyEnabled: true,
  stopLossPct: -22.5, youngStopEnabled: true, youngStopPct: -10, youngStopMaxAgeHours: 24, closeAuditEnabled: false, netCostEstimateEnabled: false, trailRereadShadowMode: "off",
});
const { S, I, dlmm, executor, config, mint, lessons } = bot;
const scr = await import("../tools/screening.js");
const SC = await import("../venues/dlmm-pro/screen.js");
const OP = await import("../venues/dlmm-pro/open.js");
const OWN = await import("../venues/dlmm-pro/own-opens.js");
const ACT = await import("../tx-activity.js");
const OPENS = path.join(bot.dir, "pro-opens-pending.json");
const onDisk = () => (fs.existsSync(OPENS) ? JSON.parse(fs.readFileSync(OPENS, "utf8")).entries : []);
const ROWS = await import("../venues/dlmm-pro/rows.js");
const same = await import("../same-token-pool.js");
const goal = await import("../screener-goal.js");
const { classifyReason } = await import("../screening-cycles.js");
const { getRecentDecisions } = await import("../decision-log.js");
after(() => setTimeout(() => process.exit(process.exitCode ?? 0), 100).unref());

const PARAMS = { tick_spacing: 256, collect_fee_mode: "output_token", pool_type: "static", dynamic_fee_initialized: true, base_fee_mode: "fixed", has_fee_scheduler: false, is_fee_scheduler_active: false, swap_gated: false, add_liquidity_gated: false, remove_liquidity_gated: false };
const row = (o = {}) => ({
  pool_address: POOL, name: "SF-SOL", pool_type: "dlmm_pro", dlmm_params: null, dlmm_pro_params: PARAMS, fee_pct: 2, tvl: 90_000, active_tvl: 88_000, volume: 60_000, fee: 1200, fee_active_tvl_ratio: 1.36, swap_count: 300,
  volatility: 2, pool_price_change_pct: 3, base_token_holders: 2000, unique_traders: 90, unique_lps: 30, positions_created: 20,
  token_x: { address: mint, symbol: "SF", market_cap: 2e6, organic_score: 70, created_at: Date.now() - 5 * HOUR }, token_y: { address: SOL, symbol: "SOL" }, ...o,
});
const dlmmRow = (o = {}) => row({ pool_address: "DLmmPoo1".padEnd(43, "x"), pool_type: "dlmm", dlmm_params: { bin_step: 100 }, dlmm_pro_params: null, fee_pct: 1, ...o });
let feed; // what the discovery API has
beforeEach(async () => {
  for (const t of S.getTrackedPositions(true)) S.recordClose(t.position, "test over");
  for (const p of world.opened.splice(0)) { world.accounts.delete(p.position); world.accounts.delete(p.nft); }
  fs.rmSync(OPENS, { force: true }); OWN._reloadOwnOpensForTests();
  world.records.clear();
  feed = { pro: [row()], dlmm: [], top: [], proAnswer: null, mainAnswer: null };
  Object.assign(world, { rpcDown: false, accountReadsFail: false, apiDown: false, rpcDelayMs: 0, tokenUsd: null, sims: null, sendStep: null, answer: null, dlmm: null, walletSol: 20, proceeds: 1000, fetch: answer });
  world.sent.length = world.swaps.length = world.messages.length = world.calls.length = world.urls.length = 0;
  world.slot += 100;
  ROWS.resetProRowsForTests(); bot.pnl.resetProReadForTests(); bot.pnl.resetMeteoraCacheForTests(); same._resetDeployRefusalsForTests(); same._resetTokenTxForTests();
  scr.setDiscoveryRateGate(null);
  bot.setSolPriceUsd(world.solUsd);
  H.setPrice(5e-6); H.editPool({ poolStatus: 0 });
  world.slot += 1;
  await dlmm.getMyPositions({ force: true, silent: true });
  world.sent.length = world.calls.length = world.urls.length = 0;
});
function answer(u) {
  if (!u.includes("pool-discovery-api")) return /geckoterminal/.test(u) ? 404 : undefined;
  const f = new URL(u).searchParams.get("filter_by") ?? "";
  const all = [...feed.pro, ...feed.dlmm, ...feed.top];
  const one = /^pool_address=\[?([^\]]*)\]?$/.exec(f)?.[1];
  if (one) return { data: all.filter((p) => one.split(",").includes(p.pool_address)) };
  if (f.includes("pool_type=[dlmm,dlmm_pro]")) return { data: feed.top };
  if (f.includes("pool_type=dlmm_pro")) return feed.proAnswer ?? { data: feed.pro };
  if (u.includes("timeframe=2h") || f.includes("dlmm_collect_fee_mode")) return { data: [] };
  return feed.mainAnswer ?? { data: feed.dlmm };
}
const discoveryUrls = () => world.urls.filter((u) => u.includes("pool-discovery-api")).map(decodeURIComponent);
const deploy = (over = {}, opts = { defaultRange: true }) => executor.executeTool("deploy_position", { pool_address: POOL, amount_y: 2, bins_below: 69, ...over }, opts);
const tracked = (r) => S.getTrackedPosition(r.position);
const sends = () => world.sent.filter((s) => s.label === "deploy:dlmmPro");

test("range: never narrower than asked, at most one tick spacing wider, top at or under the price", () => {
  for (const tickSpacing of [1, 8, 64, 100, 128, 200, 256]) for (let tick = -60_003; tick < -40_000; tick += 997) for (const binsBelow of [35, 50, 69, 149]) {
    const r = OP.proOpenRange({ tick, tickSpacing, binsBelow });
    const width = Math.log(1.0001 ** (r.upper_tick - r.lower_tick)) / Math.log(1.01), step = (tickSpacing * Math.log(1.0001)) / Math.log(1.01);
    assert.ok(r.upper_tick <= tick && tick - r.upper_tick < tickSpacing);
    assert.ok(r.upper_tick % tickSpacing === 0 && r.lower_tick % tickSpacing === 0);
    assert.ok(width >= binsBelow - 1e-9 && width < binsBelow + step + 1e-9, `${tickSpacing} ${binsBelow}: ${width}`);
  }
  assert.equal(OP.stepsForDownside(50), 70);
  assert.ok(1.01 ** -OP.stepsForDownside(29.4) <= 0.706);
  // the SOL of an even range per 1 % of price goes with the square root of the price: about 1.4 times over 69 steps
  const sol = (hi) => Math.sqrt(hi) - Math.sqrt(hi / 1.01);
  assert.ok(Math.abs(sol(1) / sol(1.01 ** -68) - 1.4) < 0.01);
});

test("which Pro pools are refused, and every text is known to the dashboard's cycle document", () => {
  const reject = (o, r = {}) => SC.proPoolReject(row({ dlmm_pro_params: { ...PARAMS, ...o }, ...r }));
  for (const s of [1, 64, 128, 256, 295]) assert.equal(reject({ tick_spacing: s }), null, `${s}`);
  const cases = [
    [reject({ tick_spacing: 512 }), /price step 5\.25 % > 3 %/, "bin_step"], [reject({ base_fee_mode: "time_scheduler_linear", has_fee_scheduler: true }), /schedule/, "other"],
    [reject({ is_fee_scheduler_active: true }), /schedule/, "other"], [reject({ swap_gated: true }), /swaps are not open/, "other"],
    [reject({ add_liquidity_gated: true }), /deposits are not open/, "other"], [reject({ remove_liquidity_gated: true }), /withdrawals are not open/, "other"],
    [reject({ remove_liquidity_gated: undefined }), /not stated/, "other"], [SC.proPoolReject(row({ dlmm_pro_params: null })), /not known/, "other"],
  ];
  for (const [text, re, code] of cases) { assert.match(text, re); assert.equal(classifyReason(text).code, code); assert.equal(classifyReason(text).stage, "entry"); }
  assert.deepEqual([classifyReason(cases[0][0]).value, classifyReason(cases[0][0]).limit], [5.25, 3]);
});

test("search: one more request with the same limits, and the top list names both types in its own", async () => {
  feed.dlmm = [dlmmRow({ tvl: 300_000 })];
  const r = await scr.getTopCandidates({ limit: 10 });
  const urls = discoveryUrls();
  const pro = urls.filter((u) => /pool_type=dlmm_pro/.test(u));
  assert.equal(pro.length, 1);
  const main = urls.find((u) => /pool_type=dlmm&&/.test(u) && /timeframe=1h/.test(u) && !/collect_fee_mode/.test(u));
  const clauses = (u) => /filter_by=([^]*?)&timeframe/.exec(u)[1].split("&&").map((c) => c.replace(/created_at([<>]=)\d+/, "created_at$1"));
  assert.deepEqual(clauses(pro[0]), clauses(main).filter((c) => !c.startsWith("dlmm_bin_step")).map((c) => (c === "pool_type=dlmm" ? "pool_type=dlmm_pro" : c)));
  assert.equal(urls.filter((u) => /pool_type=\[dlmm,dlmm_pro\]/.test(u)).length, 1);
  // same token, two venues: the highest fee tier wins, whatever its lane
  assert.deepEqual(r.candidates.map((c) => [c.pool, c.venue ?? "dlmm", c._degenLane === true]), [[POOL, "dlmm_pro", true]]);
  assert.match(r.all_filtered.find((f) => f.pool_address === feed.dlmm[0].pool_address).reason, /higher-fee pool \(2 % over 1 %\)/);
});

test("search: the lower tier loses, and trades of both venues count for the token", async () => {
  feed.dlmm = [dlmmRow({ fee_pct: 5, swap_count: 30 })];
  feed.pro = [row({ swap_count: 100 })]; // 0.5 and 1.67 a minute: only together over 2
  const r = await scr.getTopCandidates({ limit: 10 });
  assert.deepEqual(r.candidates.map((c) => c.pool), [feed.dlmm[0].pool_address]);
  assert.ok(Math.abs(r.candidates[0]._tokenTx.token - 130 / 60) < 0.01);
});

test("search: gates apply as to a DLMM pool; Pro settings have their own", async () => {
  const gone = async (o) => { feed.pro = [row(o)]; const r = await scr.getTopCandidates({ limit: 10 }); assert.equal(r.candidates.length, 0); return r.all_filtered[0].reason; };
  assert.match(await gone({ tvl: 12_000 }), /below minTvl/);
  assert.match(await gone({ swap_count: 50 }), /tx\/min/);
  assert.match(await gone({ token_y: { address: "USDC" } }), /quote token is not SOL/);
  assert.match(await gone({ base_token_holders: 100 }), /holders/);
  assert.match(await gone({ dlmm_pro_params: { ...PARAMS, tick_spacing: 400 } }), /DLMM Pro: price step/);
});

test("search: a failed Pro request fails nothing; Pro pools never stand for the main search", async () => {
  feed.dlmm = [dlmmRow({ tvl: 300_000 })]; feed.proAnswer = 500;
  let r = await scr.getTopCandidates({ limit: 10 });
  assert.deepEqual([r.candidates.length, r.search_error], [1, undefined]);
  feed.proAnswer = null; feed.mainAnswer = 503;
  r = await scr.getTopCandidates({ limit: 10 });
  assert.match(r.search_error, /pool search failed: 503/);
  assert.equal(r.candidates[0].pool, POOL);
  feed.pro = [];
  await assert.rejects(scr.getTopCandidates({ limit: 10 }), /pool search failed/);
  // a paused API is not asked, and a refusal is noted for the others
  const noted = [];
  scr.setDiscoveryRateGate({ isPaused: () => true, note: () => {} });
  world.urls.length = 0; feed.mainAnswer = null; feed.pro = [row()];
  await scr.getTopCandidates({ limit: 10 });
  assert.equal(discoveryUrls().filter((u) => /pool_type=dlmm_pro/.test(u)).length, 0);
  scr.setDiscoveryRateGate({ isPaused: () => false, note: (res) => noted.push(res.status) });
  feed.proAnswer = 429;
  await scr.getTopCandidates({ limit: 10 });
  assert.ok(noted.includes(429));
});

test("top list: a Pro pool ranked among the first is taken, the DLMM rows stay the same ten", async () => {
  const t = (i) => dlmmRow({ pool_address: `Top${i}`.padEnd(43, "x"), name: `T${i}-SOL`, tvl: 300_000, token_x: { ...row().token_x, address: `Mint${i}` } });
  feed.pro = []; feed.top = [t(0), row({ fee_active_tvl_ratio: 9 }), ...Array.from({ length: 12 }, (_, i) => t(i + 1)), row({ pool_address: "LatePro".padEnd(43, "x"), token_x: { ...row().token_x, address: "MintL" } })];
  const { pools } = await scr.discoverPoolsBroad();
  assert.equal(pools.filter((p) => p.pool_type === "dlmm").length, 10);
  assert.deepEqual(pools.filter((p) => p.pool_type === "dlmm_pro").map((p) => [p.pool, p.top_performer]), [[POOL, true]]);
});

test("held tokens and pools are left out on both venues", async () => {
  H.openPosition();
  const d = await dlmm.getMyPositions({ force: true, silent: true, discovery: true, persist: false });
  S.adoptOrphanPosition(d.positions[0], { reason: "manual" });
  await dlmm.getMyPositions({ force: true, silent: true });
  feed.pro = []; feed.dlmm = [dlmmRow({ tvl: 300_000 })];
  const r = await scr.getTopCandidates({ limit: 10 });
  assert.match(r.all_filtered[0].reason, /already holding this base token/);
  feed.pro = [row()];
  const again = await deploy();
  assert.equal(again.blocked, true);
  assert.match(again.reason, /Already have an open position in pool/);
});

test("the candidate block says what a Pro pool is, and promises nothing it cannot do", async () => {
  feed.pro = [row({ pool_price_change_pct: 45 })];
  const { candidates: [pool] } = await scr.getTopCandidates({ limit: 10 });
  assert.deepEqual([pool.bin_step, pool.price_step_pct, pool.venue], [100, 2.59, "dlmm_pro"]);
  const { binId } = await dlmm.getActiveBin({ pool_address: POOL });
  const ev = goal.cycleEvidence([{ pool }], { lpStudies: {} });
  assert.equal(ev.lpStudy, true);
  const block = goal.candidateBlock({ pool }, { evidence: ev, activeBin: binId, deploySol: 2 });
  assert.match(block, /venue: DLMM Pro.*ONE even SOL-only range.*2\.59 % step.*no two-sided entry/);
  assert.match(block, /price_step=2\.59%/);
  assert.match(block, /sim: /);
  assert.doesNotMatch(block, /bin_step=|runup_entry|runup_range/);
  assert.ok(Number.isInteger(binId) && binId < 0);
  const { tools } = await import("../tools/definitions.js");
  assert.match(tools.find((t) => t.function.name === "deploy_position").function.description, /DLMM Pro pools/);
});

test("the LP study and the candles know a Pro pool", async () => {
  await scr.getTopCandidates({ limit: 10 });
  const { studyTopLPers } = await import("../tools/study.js");
  world.urls.length = world.calls.length = 0;
  assert.match((await studyTopLPers({ pool_address: POOL })).error, /not available for DLMM Pro/);
  assert.equal(world.urls.length + world.calls.length, 0);
  const { fetchMeteoraCandles } = await import("../tools/meteora-candles.js");
  world.fetch = (u) => (u.includes("/ohlcv") ? { data: [{ timestamp: Math.floor(Date.now() / 1000), open: 1, high: 2, low: 1, close: 2, volume: 5 }] } : undefined);
  assert.equal((await fetchMeteoraCandles(POOL, { timeframe: "5m" })).length, 1);
  assert.match(world.urls.at(-1), /^https:\/\/dlmm-pro\.datapi\.meteora\.ag\/pools\/.*\/ohlcv\?timeframe=5m/);
  await fetchMeteoraCandles("DLmmPoo1".padEnd(43, "x"), { timeframe: "5m" });
  assert.match(world.urls.at(-1), /^https:\/\/dlmm\.datapi/);
});

test("deploy check: OK with the degen size cap; refused by the chain although the API says open", async () => {
  const common = { amountSol: 40, positions: [], balanceSol: 60, solPriceUsd: 60 };
  const ok = (await executor.previewDeploys([{ pool: POOL, name: "SF-SOL" }], common)).get(POOL);
  assert.deepEqual([ok.status, ok.amountSol, ok.cap], ["ok", 30, "2 % of pool TVL"]); // 2 % of $90k at $60
  const tight = (await executor.previewDeploys([{ pool: POOL }], { ...common, amountSol: 1, balanceSol: 1.205 })).get(POOL);
  assert.match(tight.reason, /0\.01 account rent/);
  H.editPool({ poolStatus: 2 }); // deposits switched off
  const no = (await executor.previewDeploys([{ pool: POOL }], common)).get(POOL);
  assert.deepEqual([no.status, !!no.mark], ["refused", true]);
  assert.match(no.reason, /deposits switched off/);
  H.editPool({ poolStatus: 1 });
  assert.match((await deploy()).reason, /swaps switched off/);
  H.editPool({ poolStatus: 0 });
  world.rpcDown = true;
  assert.equal((await executor.previewDeploys([{ pool: POOL }], common)).get(POOL).status, "unknown");
  assert.equal(sends().length, 0);
});

test("deploy: one range, the stamps of a DLMM deploy, the bot's own, never on hold; message and decision", async () => {
  const r = await deploy({ conviction: "full" });
  assert.equal(r.success, true, JSON.stringify(r));
  assert.deepEqual(sends().map((s) => s.names), [["OpenPosition", "AddLiquidityImbalance"]]);
  const p = world.opened[0], t = tracked(r);
  assert.equal(p.position, r.position);
  assert.equal(p.lamports, 2_000_000_000n);
  assert.deepEqual([t.venue, t.nft_mint, t.adopted, t.hold_mode, t.strategy, t.amount_sol, t.base_mint, t.bin_step, t.tvl_lane], ["dlmm_pro", p.nftMint, false, false, "spot", 2, mint, 100, "degen"]);
  assert.deepEqual([t.entry_tvl, t.entry_mcap, t.entry_holders, t.first_entry, t.base_token_created_source, t.management_armed], [90_000, 2e6, 2000, true, "meteora_deploy", true]);
  assert.equal(typeof t.entry_fee_edge, "number");
  assert.ok(Date.parse(t.base_token_created_at) > 0);
  assert.ok(Math.abs(t.price_range.upper - r.price_range.max) < 1e-15);
  assert.match(r.note, /shape bid_ask is not possible on DLMM Pro/); // the configured strategy
  assert.equal(r.base_fee, 2);
  // the next read shows the same range, so nothing is taken for a re-range
  const [live] = (await dlmm.getMyPositions({ force: true, silent: true })).positions;
  assert.deepEqual([live.position, live.lower_bin, live.upper_bin, live.pnl_management_ready], [r.position, t.bin_range.min, t.bin_range.max, true]);
  assert.ok(Math.abs(live.pnl_pct) < 0.01, `${live.pnl_pct}`);
  await new Promise((x) => H.realTimeout(x, 20));
  const msg = world.messages.find((m) => m.includes("Deployed"));
  assert.match(msg, /🤖 .*SF-SOL.* PRO/); assert.match(msg, /app\.meteora\.ag\/dlmm-pro\//); assert.doesNotMatch(msg, /bins|step/);
  assert.match(getRecentDecisions(1)[0]?.summary ?? getRecentDecisions(1).decisions?.[0]?.summary, /DLMM Pro/);
});

test("the young-token stop works from the first reading, before Meteora knows the position", async () => {
  const r = await deploy();
  const t = tracked(r);
  S.getTrackedPosition(r.position).token_age_hours_at_deploy = 5; // as the staged signals of a screening cycle give it
  const low = t.price_range.lower;
  let closed = false;
  for (let i = 0; i < 12 && !closed; i++) {
    world.skew += 6 * 60_000 / 2; world.slot += 10;
    H.setPrice(low * 1.3 * (1 + i * 1e-4));
    for (const x of (await dlmm.getMyPositions({ force: true, silent: true })).positions) await I.__step(x, { confirmTicks: 2, screenFirstTick: false, tickReadSlots: { slot: null, slotMax: null, endpoint: null } });
    closed = S.getTrackedPosition(r.position).closed === true;
  }
  assert.ok(closed, "closed");
  assert.match(lessons.getAllPerformance().find((x) => x.position === r.position).close_reason, /oung/);
  world.skew = 0;
});

test("the wallet's NFT listing does not take the bot's own open for the operator's", async () => {
  let seen = null;
  const original = world.answer;
  world.answer = (method) => {
    // while the deploy is being booked (its first read after landing), a discovery scan runs
    if (method === "getMultipleAccounts" && world.opened.length && !seen) {
      const p = world.opened[0];
      seen = S.adoptOrphanPosition({ position: p.position, pool: POOL, venue: "dlmm_pro", nft_mint: p.nftMint, pair: "SF-SOL", lower_bin: 1, upper_bin: 2 }, { reason: "poller auto-adoption (manual deploy)" });
      assert.equal(S.getTrackedPosition(p.position), null);
    }
    return original?.(method);
  };
  const r = await deploy();
  assert.equal(seen, false);
  assert.deepEqual([tracked(r).adopted, tracked(r).strategy_source], [false, "bot_deploy"]);
});

test("price falls into the range while building: the range follows it, inside the tolerance", async () => {
  let n = 0;
  const before = [];
  world.sims = () => { n++; before.push(world.price); if (n === 1) { H.setPrice(world.price * 0.98); return { err: { InstructionError: [4, { Custom: 6019 }] } }; } return {}; };
  const r = await deploy();
  assert.equal(r.success, true, JSON.stringify(r));
  const price = world.price;
  assert.ok(r.price_range.max <= price && r.price_range.max > price * 0.97);
  // a fall of more than deploySlippagePct is refused, nothing is sent
  S.recordClose(r.position, "x"); H.removePosition(world.opened[0]); world.sent.length = 0;
  n = 0; world.sims = () => { n++; H.setPrice(world.price * 0.9); return { err: { InstructionError: [4, { Custom: 6019 }] } }; };
  const no = await deploy();
  assert.deepEqual([no.success, no.price_tolerance_refused, sends().length], [false, true, 0]);
  assert.match(no.error, /price tolerance/);
  assert.equal(OWN.unsettledOwnOpen({ pool: POOL, mint }), null);
});

test("a send the program refuses is built again with the same NFT; an expired one too", async () => {
  world.sendStep = (k) => (k === 1 ? { fail: "Simulation failed. custom program error: 0x1783" } : k === 2 ? { expire: true } : undefined);
  const r = await deploy();
  assert.equal(r.success, true, JSON.stringify(r));
  assert.equal(sends().length, 3);
  assert.equal(world.opened.length, 1);
  assert.equal(S.getTrackedPositions(true).length, 1);
});

test("a send that reports an error although it landed is tracked as the bot's deploy", async () => {
  const real = world.opened.push;
  // the answer is lost after the block took it
  world.opened.push = function (...a) { const n = real.apply(this, a); world.opened.push = real; throw new Error("socket hang up"); };
  const r = await deploy();
  world.opened.push = real;
  assert.equal(r.success, true, JSON.stringify(r));
  assert.equal(r.recovered_after_error, true);
  assert.deepEqual([tracked(r).adopted, tracked(r).hold_mode, tracked(r).first_entry], [false, false, true]);
});

// A deploy whose transaction lands while its answer is lost and nothing on chain can be read.
async function lostAnswer() {
  const real = world.opened.push;
  world.opened.push = function (...a) { real.apply(this, a); world.opened.push = real; world.accountReadsFail = true; throw new Error("socket hang up"); };
  const r = await deploy();
  world.opened.push = real;
  return r;
}
/** What a new process has: the files, nothing in memory. */
function restart() {
  ACT._resetTxActivityForTests();
  OWN._reloadOwnOpensForTests();
  ROWS.resetProRowsForTests(); bot.pnl.resetProReadForTests();
  world.accountReadsFail = false;
}
const botsOwn = (position) => { const t = S.getTrackedPosition(position); return t && [t.adopted, t.hold_mode, t.venue, t.amount_sol, t.entry_tvl, t.strategy_source, t.token_age_hours_at_deploy, t.adopted_at ?? null]; };
const OWN_ROW = [false, false, "dlmm_pro", 2, 90_000, "bot_recovery", 5, null];

test("outcome unknown: told, no second deploy into the token, and the position becomes the bot's when it shows up", async () => {
  const r = await lostAnswer();
  assert.equal(r.success, false);
  assert.match(r.error, /not known yet whether the position was opened/);
  assert.ok(world.messages.some((m) => /not known yet whether.*keeps checking, also after a restart/s.test(m)));
  assert.match((await deploy()).reason, /not settled/);
  world.accountReadsFail = false;
  const d = await dlmm.getMyPositions({ force: true, silent: true, discovery: true, persist: false });
  assert.equal(S.adoptOrphanPosition(d.positions[0], { reason: "poller auto-adoption (manual deploy)" }), true);
  const t = S.getTrackedPosition(world.opened[0].position);
  assert.deepEqual([t.adopted, t.hold_mode, t.venue, t.amount_sol, t.entry_tvl, t.strategy_source], [false, false, "dlmm_pro", 2, 90_000, "bot_recovery"]);
  await dlmm.settlePendingProOpens();
  assert.deepEqual(onDisk(), []);
});

for (const how of ["the answer is lost while the bot shuts down", "the bot is killed between send and answer"]) for (const first of ["settling", "wallet listing"]) test(`${how}: after the restart (${first} first) it is the bot's own, with its stop and no operator grace`, async () => {
  const { stageSignals } = await import("../signal-tracker.js");
  config.darwin = { ...config.darwin, enabled: true };
  stageSignals(POOL, { base_mint: mint, token_age_hours: 5 });
  let onDiskAtSend = null;
  world.sendStep = () => { onDiskAtSend = onDisk(); return undefined; };
  if (how.startsWith("the answer")) {
    const real = world.opened.push;
    world.opened.push = function (...a) { real.apply(this, a); world.opened.push = real; world.accountReadsFail = true; ACT.startDraining(); throw new Error("socket hang up"); };
    const r = await deploy();
    world.opened.push = real;
    assert.equal(r.success, false);
    assert.match(world.messages.at(-1), /keeps checking, also after a restart/);
  } else {
    // the process stops here: the send never returns
    world.hang = true;
    void deploy();
    for (let i = 0; i < 400 && !world.opened.length; i++) await new Promise((ok) => H.realTimeout(ok, 5));
    world.hang = false;
  }
  assert.equal(onDiskAtSend.length, 1, "on disk before the send");
  const { position } = world.opened[0];
  assert.equal(S.getTrackedPosition(position), null);
  restart();
  assert.equal(OWN.ownOpenOf(position).state, "unknown");
  if (first === "settling") await dlmm.settlePendingProOpens();
  const d = await dlmm.getMyPositions({ force: true, silent: true, discovery: true, persist: false });
  for (const p of d.positions) if (!S.getTrackedPosition(p.position)) S.adoptOrphanPosition(p, { reason: "poller auto-adoption (manual deploy)" });
  assert.deepEqual(botsOwn(position), OWN_ROW);
  await dlmm.settlePendingProOpens();
  assert.deepEqual(onDisk(), []);
  // the young-token stop acts at once
  const t = S.getTrackedPosition(position);
  let closed = false;
  for (let i = 0; i < 12 && !closed; i++) {
    world.skew += 3 * 60_000; world.slot += 10;
    H.setPrice(t.price_range.lower * 1.3 * (1 + i * 1e-4));
    for (const x of (await dlmm.getMyPositions({ force: true, silent: true })).positions) await I.__step(x, { confirmTicks: 2, screenFirstTick: false, tickReadSlots: { slot: null, slotMax: null, endpoint: null } });
    closed = S.getTrackedPosition(position).closed === true;
  }
  world.skew = 0;
  assert.ok(closed, "closed by the young-token stop");
});

test("killed before the transaction left: proven absent twice, then forgotten and the token is free", async () => {
  OWN.noteOwnOpen("11111111111111111111111111111112", { position: "11111111111111111111111111111112", pool: POOL, base_mint: mint, pool_name: "SF-SOL", amount_sol: 2, pro_fields: { nft_mint: "n" } });
  restart();
  assert.match((await deploy()).reason, /not settled/);
  await dlmm.settlePendingProOpens(); // only learns how far the chain must go
  assert.equal(onDisk().length, 1);
  world.height += 1000; world.slot += 1000;
  await dlmm.settlePendingProOpens();
  assert.equal(onDisk().length, 1, "looked at once more later");
  await dlmm.settlePendingProOpens();
  assert.equal(onDisk().length, 1, "not before 30 s");
  world.skew += 31_000;
  await dlmm.settlePendingProOpens();
  world.skew = 0;
  assert.deepEqual(onDisk(), []);
  assert.equal((await deploy()).success, true);
});

test("a damaged file: told once, never overwritten, no new Pro open until repaired; DLMM pools and adoption go on", async () => {
  fs.writeFileSync(OPENS, '{"entries":[{"position":'); OWN._reloadOwnOpensForTests();
  await dlmm.settlePendingProOpens(); await dlmm.settlePendingProOpens();
  assert.match((await deploy()).reason, /is damaged/);
  assert.equal(world.messages.filter((m) => /pro-opens-pending\.json is damaged/.test(m)).length, 1);
  assert.equal(sends().length, 0);
  assert.equal(fs.readFileSync(OPENS, "utf8"), '{"entries":[{"position":');
  feed.dlmm = [dlmmRow({ tvl: 300_000 })];
  const pool = feed.dlmm[0].pool_address;
  assert.equal((await executor.previewDeploys([{ pool }], { amountSol: 1, positions: [], balanceSol: 60, solPriceUsd: 60 })).get(pool).status, "ok");
  fs.rmSync(OPENS); // no restart
  assert.equal((await deploy()).success, true);
});

for (const [what, step] of [["refused in preflight every time", () => ({ fail: "Simulation failed. \nMessage: Transaction simulation failed: Error processing Instruction 4: custom program error: 0x1. \n" })], ["never signed: no blockhash", null]]) test(`${what}: nothing left the bot, so no alert, no block, no long wait`, async () => {
  const blockhash = H.conn.getLatestBlockhash;
  if (step) world.sendStep = step; else H.conn.getLatestBlockhash = async () => { throw new Error("fetch failed"); };
  const before = Date.now();
  const r = await deploy();
  H.conn.getLatestBlockhash = blockhash;
  assert.equal(r.success, false);
  assert.doesNotMatch(r.error, /not known/);
  assert.equal(world.messages.length, 0);
  assert.deepEqual(onDisk(), []);
  assert.ok(Date.now() - before < 2_000);
  world.sendStep = null;
  assert.equal((await deploy()).success, true);
});

test("every send expired: a plain failure, the token stays free, and a late landing is still the bot's", async () => {
  world.sendStep = () => ({ expire: true });
  const r = await deploy();
  assert.equal(r.success, false);
  assert.doesNotMatch(r.error, /not known/);
  assert.equal(OWN.unsettledOwnOpen({ pool: POOL, mint }), null);
  const [{ position }] = OWN.orphanOwnOpens();
  assert.equal(S.adoptOrphanPosition({ position, pool: POOL, venue: "dlmm_pro" }, { reason: "poller auto-adoption (manual deploy)" }), true);
  assert.deepEqual([S.getTrackedPosition(position).adopted, S.getTrackedPosition(position).hold_mode], [false, false]);
  S.recordClose(position, "test");
  world.sendStep = null;
  const again = await deploy();
  assert.equal(again.success, true, JSON.stringify(again));
  assert.equal(S.getTrackedPositions(true).length, 1);
});

test("a plain failure leaves nothing behind", async () => {
  world.sims = () => ({ err: { InstructionError: [4, { Custom: 1 }] } });
  const r = await deploy();
  assert.equal(r.success, false);
  assert.equal(sends().length, 0);
  assert.equal(S.getTrackedPositions(true).length, 0);
});

test("run-up: a SOL-only range with the reason on the record; bins above are refused", async () => {
  feed.pro = [row({ pool_price_change_pct: 40 })];
  const r = await deploy({ runup_bins_below: 50, runup_bins_above: 10 });
  assert.equal(r.success, true, JSON.stringify(r));
  assert.equal(world.swaps.length, 0);
  const t = tracked(r);
  assert.match(t.runup_entry.fallback, /SOL-only range/);
  assert.equal(t.entry_shape, undefined);
  await new Promise((x) => H.realTimeout(x, 20));
  assert.ok(world.messages.some((m) => /SOL-only ladder after a run-up/.test(m)));
  S.recordClose(r.position, "x"); H.removePosition(world.opened[0]);
  assert.match((await deploy({ bins_above: 5 })).reason, /bins_above=0/);
});

test("DRY_RUN sends nothing; a width under the minimum and an unknown shape are refused as on DLMM", async () => {
  process.env.DRY_RUN = "true";
  const r = await deploy();
  process.env.DRY_RUN = "false";
  assert.equal(r.dry_run, true);
  assert.equal(r.would_deploy.venue, "dlmm_pro");
  assert.match((await deploy({ bins_below: 10 })).reason, /below minimum/);
  assert.match((await deploy({ shape: "wave" })).error, /Invalid shape/);
  assert.equal(sends().length, 0);
});

test("the close of a bot Pro position writes a record the lanes and ledgers can read", async () => {
  const r = await deploy();
  H.setRecord(world.opened[0], { deposits: 2, withdrawals: 2.02, closed: true });
  const c = await executor.executeTool("close_position", { position_address: r.position, reason: "test" }, { operatorOverride: true });
  assert.equal(c.success, true, JSON.stringify(c));
  const rec = lessons.getAllPerformance().find((x) => x.position === r.position);
  assert.deepEqual([rec.venue, rec.adopted ?? false, rec.amount_sol, rec.first_entry, rec.owner], ["dlmm_pro", false, 2, true, "bot"]);
});

test("a bigger deploy (wideRangeForBigMode enforce): the same 60 to 70 % band in 1 % steps, as opened on chain", async () => {
  const was = { ...config.strategy };
  Object.assign(config.strategy, { wideRangeForBigMode: "enforce", wideRangeForBigMinSol: 3 });
  feed.pro = [row({ tvl: 1_000_000, active_tvl: 1_000_000, volume: 700_000, pool_price_change_pct: 31 })];
  try {
    for (const [bins_below, steps] of [[69, 93], [100, 100], [200, 115]]) {
      const r = await deploy({ amount_y: 4, bins_below }), t = tracked(r);
      assert.equal(r.success, true, r.error ?? r.reason);
      assert.equal(t.bin_range.bins_below, steps);
      assert.ok(t.wide_for_big && t.range_drop_pct >= 60 && t.range_drop_pct <= 70.05, String(t.range_drop_pct));
      assert.ok(Math.abs(t.range_drop_pct - r.range_coverage.downside_pct) < 0.01);
      assert.match(t.runup_entry.fallback, /wide SOL-only range/);
      S.recordClose(t.position, "test");
      for (const p of world.opened.splice(0)) { world.accounts.delete(p.position); world.accounts.delete(p.nft); }
      S.getTrackedPosition(t.position).closed_at = "2026-01-01T00:00:00Z";
    }
    const small = await deploy({ amount_y: 2.9 });
    assert.deepEqual([tracked(small).bin_range.bins_below, tracked(small).wide_for_big], [69, undefined]);
  } finally { Object.assign(config.strategy, was); }
});
