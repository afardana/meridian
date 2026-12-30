// What each model role is told (2026-12-29): the exact text for fixed inputs (test/fixtures/harness-golden/),
// and that each figure in it is the one its source holds.
// Rewrite the golden files after an intended change: UPDATE_GOLDEN=1 node --test test/harness-facts.test.js
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
Object.assign(process.env, { OPENAI_API_KEY: "x", DRY_RUN: "true", PERSIST_BACKEND: "json" });
const { config } = await import("../config.js");
const { buildSystemPrompt } = await import("../prompt.js");
const G = await import("../screener-goal.js");
const PM = await import("../pool-memory.js");
const L = await import("../lessons.js");
const SW = await import("../smart-wallets.js");
const D = await import("../decision-log.js");
const V = await import("../model-view.js");
const { tokenStory, narrativeForModel } = await import("../token-story.js");
const { chatRole, isExplanationQuestion } = await import("../chat-routing.js");
const { getToolsForRole } = await import("../role-tools.js");
const { tools } = await import("../tools/definitions.js");

const NOW = Date.parse("2026-12-29T00:00:00Z");
const ago = (min) => new Date(NOW - min * 60_000).toISOString();
const GOLDEN = fileURLToPath(new URL("./fixtures/harness-golden/", import.meta.url));
function golden(name, text) {
  const file = `${GOLDEN}${name}.txt`;
  if (process.env.UPDATE_GOLDEN) { fs.mkdirSync(GOLDEN, { recursive: true }); fs.writeFileSync(file, text); }
  assert.equal(text, fs.readFileSync(file, "utf8"), `${name}: UPDATE_GOLDEN=1 rewrites it after an intended change`);
}
Object.assign(config.screening, { timeframe: "1h", minTvl: 100_000, maxTop10Pct: 60, minTokenFeesSol: 30, minBinStep: 80, maxBinStep: 125, degenLaneMode: "enforce", degenMinTvlUsd: 15_000, degenMaxPoolSharePct: 2, lpStudyEnabled: true, runupEntryMode: "off" });
Object.assign(config.management, { solMode: true, deployAmountSol: 0.4, minClaimAmount: 5, outOfRangeWaitMinutesBelow: 60 });
Object.assign(config.strategy, { strategy: "spot", playstyle: "balanced", minBinsBelow: 60, maxBinsBelow: 69, defaultBinsBelow: 65, targetDownsidePct: null });

const POOL = "ATe287quS14THv5SjdCbXvBhNaPHepoytjdhHCJJ8Syd", POOL2 = "3Ey68w4bi12Ko3Aq71TE4B6GuxLmeTjwgUCQrcXCGaeh";
const pool = (over = {}) => ({
  pool: POOL, name: "2027-SOL", base: { symbol: "2027", mint: "M1" }, bin_step: 100, fee_pct: 2, tvl: 21_300, active_tvl: 20_100, volume_window: 84_000, fee_active_tvl_ratio: 0.7924,
  metrics_window: "1h", volatility: 2.4, volatility_timeframe: "1h", mcap: 910_000, organic_score: 78, token_age_hours: 31, price_change_pct: 4.2, _degenLane: true, tx_per_min: 4.2, ...over,
});
const ti = { global_fees_sol: 88.5, launchpad: "pump.fun", audit: { top_holders_pct: "21.40", bot_holders_pct: "33.10" }, stats_1h: { price_change: 3.1, net_buyers: 40 } };
const PLACEHOLDER = "Narrative is being generated…";
const ok = { status: "ok", at: NOW - 12_000, readings: { tvl: 21_300, minTvl: 15_000, txPerMin: 4.2, minTx: 2 }, free: 2, amountSol: 0.98, cap: "2 % of pool TVL" };
const refused = { status: "refused", at: NOW - 12_000, reason: "Pool tx/min 1.32 is below minTxPerMin 2." };

function close(i, over) {
  return { position: `P${i}`, pool_name: "OLD-SOL", pool: "OLD", entry_mcap: 900_000, entry_tvl: 20_000, volatility: 2.4, fee_tvl_ratio: 0.8, organic_score: 78, token_age_hours: 30, minutes_held: 50, range_efficiency: 90, initial_value_usd: 1, fees_earned_usd: 0.03, recorded_at: ago(600 + i), ...over };
}

test("golden: the goal of a cycle with one good and one refused candidate, nothing from the story and LP services", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  PM.setPoolMemoryForTesting((db) => {
    db[POOL] = {
      name: "2027-SOL", total_deploys: 5, avg_pnl_pct: 1.36, win_rate: 1, last_outcome: "profit", notes: [],
      deploys: [1, 2, 3, 4, 5].map((i) => ({ pnl_pct: i === 5 ? 1.3 : 1.4, closed_at: ago(300 - i), close_reason: "Round-trip complete: pnl frozen", pnl_usd: 0.01, fees_earned_usd: 0.02 })),
      snapshots: [30, 27, 24].map((m) => ({ ts: ago(m), position: "PX", in_range: false, active_bin: -400, lower_bin: -480, upper_bin: -411, pnl_pct: 1.3 })),
    };
  });
  const passing = [
    { pool: pool(), sw: { in_pool: [] }, n: { narrative: PLACEHOLDER }, ti, mem: PM.recallForPool(POOL, NOW) },
    { pool: pool({ pool: POOL2, name: "TOP-SOL", _degenLane: false, tvl: 400_000, active_tvl: 390_000, metrics_window: "24h", fee_active_tvl_ratio: 9.4, volume_window: 2_100_000, price_change_pct: 61 }), sw: null, n: null, ti: null, mem: null },
  ];
  const evidence = G.cycleEvidence(passing, { trackedWallets: SW.trackedLpWalletCount() });
  assert.deepEqual(evidence, { story: false, flow: false, lpStudy: false, wallets: false });
  const blocks = G.candidateBlocks(passing, { deployUsd: 100, evidence, activeBins: [-410, null], checks: new Map([[POOL, ok], [POOL2, refused]]), now: NOW });
  golden("goal", G.screeningGoal({ strategyBlock: "DEPLOY STRATEGY: spot", positionsLine: "1/3", sol: 2.41, deployAmount: 1.1, blocks, evidence, hasDegen: true }));
});

test("golden: the goal when the services answer and a wallet is tracked", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const passing = [{ pool: pool({ fee_active_tvl_ratio: 0.2, fee_active_tvl_ratio_24h: 2.4, fee_tvl_24h: 2.4, steady_envelope: true }), sw: { in_pool: [{ name: "alpha-1" }] }, n: { narrative: "A real cat from a <viral> clip" }, ti, mem: null }];
  const evidence = G.cycleEvidence(passing, { trackedWallets: 2, lpStudies: {} });
  const blocks = G.candidateBlocks(passing, { evidence, activeBins: [-410], checks: new Map(), now: NOW });
  golden("goal-full", G.screeningGoal({ strategyBlock: "DEPLOY STRATEGY: spot", positionsLine: "0/3", sol: 2, deployAmount: 1, blocks, evidence }));
});

test("golden: the system prompt of each role", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  golden("system-SCREENER", buildSystemPrompt("SCREENER", null, null, null, "- lesson", null, null));
  golden("system-MANAGER", buildSystemPrompt("MANAGER", { sol: 1 }, null, null, null).replace(/Management Config: .*/, "Management Config: …"));
  const row = { position: "P1", pair: "A-SOL", unclaimed_fees_usd: 0.03, unclaimed_fees_true_usd: 5.1, pnl_usd: -0.01, pnl_true_usd: -1.7, pnl_pct: -1 };
  golden("system-GENERAL", buildSystemPrompt("GENERAL", { sol: 1 }, { positions: [row] }, { open_positions: 1, total_fees_claimed_usd: 0.4 }, null, { total_pnl_usd: 9, total_pnl_sol: 0.2, total_positions_closed: 3 }, "1. x").replace(/\nConfig: [\s\S]*?\n\}\n/, "\nConfig: …\n"));
});

test("removed for good: hand-written outcome figures, dead sections, orders the code does not back", () => {
  const defs = JSON.stringify(tools);
  const screener = buildSystemPrompt("SCREENER", null, null), general = buildSystemPrompt("GENERAL", {}, {}), manager = buildSystemPrompt("MANAGER", {}, {});
  for (const [name, text] of Object.entries({ screener, general, manager, defs })) {
    assert.doesNotMatch(text, /280 closes|disaster rate|11\.8%|worst band|fee-death|INTEL SCORE|Darwinian|full autonomy|swap_token (?:after a close )?is MANDATORY|managementIntervalMin = \d/i, name);
  }
  assert.doesNotMatch(screener, /smart.wallet/i, "no wallet is tracked");
  assert.doesNotMatch(defs, /> \$5 |> 30 minutes/);
  SW.addSmartWallet({ name: "a", address: POOL });
  try { assert.match(buildSystemPrompt("SCREENER", null, null), /Smart wallets are a CONFIDENCE BOOST/); } finally { SW.removeSmartWallet({ address: POOL }); }
});

test("limits in the texts are the live configuration's", () => {
  const text = (n) => { const f = tools.find((t) => t.function.name === n).function; return f.description; };
  const saved = { ...config.screening }, claim = config.management.minClaimAmount, wait = config.management.outOfRangeWaitMinutesBelow;
  try {
    Object.assign(config.screening, { minBinStep: 50, maxBinStep: 200 }); config.management.minClaimAmount = 7;
    assert.match(text("deploy_position"), /between 50 and 200/); assert.match(text("claim_fees"), /\$7;/);
    config.management.outOfRangeWaitMinutesBelow = 45; assert.match(buildSystemPrompt("MANAGER", {}, {}), /closes it after 45 minutes out of range below/);
    config.management.outOfRangeWaitMinutesBelow = null; assert.match(buildSystemPrompt("MANAGER", {}, {}), /No rule closes it for being out of range/);
  } finally { Object.assign(config.screening, saved); config.management.minClaimAmount = claim; config.management.outOfRangeWaitMinutesBelow = wait; }
});

test("pool memory: win rate in percent with its count, for every mix of closes; the side the price left on", () => {
  for (let n = 1; n <= 12; n++) for (let wins = 0; wins <= n; wins++) {
    PM.setPoolMemoryForTesting((db) => { db.X = { name: "X", total_deploys: n, avg_pnl_pct: 0, win_rate: wins / n, adjusted_win_rate: 50, adjusted_win_rate_sample_count: 2, notes: [], deploys: Array.from({ length: n }, (_, i) => ({ pnl_pct: i < wins ? 1 : -1, closed_at: ago(90), pnl_usd: 1 })) }; });
    const pct = Math.round((wins / n) * 100);
    assert.match(PM.recallForPool("X", NOW), new RegExp(`win rate ${pct}% \\(${wins} of ${n}\\)`));
    const m = PM.getPoolMemory({ pool_address: "X" });
    assert.deepEqual([m.win_rate_pct, m.win_rate_closes, m.adjusted_win_rate_pct, "win_rate" in m, "pnl_usd" in m.history[0]], [pct, n, 50, false, false]);
  }
  const trend = (bin, over = {}) => {
    PM.setPoolMemoryForTesting((db) => { db.Y = { name: "Y", total_deploys: 0, notes: [], snapshots: [{ ts: ago(50), position: "older", in_range: true, pnl_pct: 9 }, ...[9, 6].map((m) => ({ ts: ago(m), position: "last", in_range: false, active_bin: bin, lower_bin: -10, upper_bin: 10, pnl_pct: m, ...over }))] }; });
    return PM.recallForPool("Y", NOW);
  };
  assert.equal(trend(11), "LAST POSITION HERE: last reading 6m ago: price ABOVE its range (sold out into SOL); PnL -3.00 points over its last 2 readings (3m)");
  assert.match(trend(-11), /price BELOW its range \(holding the token\)/);
  assert.match(trend(0, { in_range: true }), /: in range;/);
  assert.match(trend(null), /side unknown/);
  PM.setPoolMemoryForTesting((db) => { for (const k of Object.keys(db)) delete db[k]; });
});

test("similar_past names how the failures ended", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  for (const r of [close(1, { pnl_pct: -15.4, close_reason: "Stop loss: PnL -15%" }), close(2, { pnl_pct: -20.5, close_reason: "Young-token stop: x" }), close(3, { pnl_pct: 3, close_reason: "Trailing TP" })]) L.getAllPerformance().push(r);
  const line = L.formatSimilarDeploysLine({ mcap: 900_000, active_tvl: 20_000, volatility: 2.4, fee_active_tvl_ratio: 0.8, organic_score: 78, token_age_hours: 30 });
  assert.match(line, /3 like this → 2 failures \((?:stop loss, young-token stop|young-token stop, stop loss)\), 1 success \+3%/);
  L.getAllPerformance().length = 0;
});

test("a lesson about time out of range says on which side", () => {
  const rule = (over) => L.derivLesson(close(1, { pnl_pct: -6, range_efficiency: 20, bin_step: 100, strategy: "spot", close_reason: "x", ...over })).rule;
  assert.match(rule({ max_bins_above: 9, max_bins_below: 0 }), /80% of the time, always ABOVE the range.*would not have changed it/);
  assert.match(rule({ max_bins_above: 0, max_bins_below: 9 }), /always BELOW the range\. Consider wider/);
  assert.match(rule({}), /80% of the time\. Consider wider/);
});

test("the story service's placeholder is no story; a real one passes; the code's own read is untouched", () => {
  for (const text of [PLACEHOLDER, "Narrative is being generated...", "The token narrative is currently being generated, check back", "", null, "null"]) assert.equal(tokenStory({ narrative: text }), null, String(text));
  for (const text of ["A cat that went viral after being filmed", "None other than Elon's dog", "The story of a bridge being built by fans"]) assert.equal(tokenStory({ narrative: text }), text);
  assert.deepEqual(narrativeForModel({ mint: "M", narrative: PLACEHOLDER }), { mint: "M", narrative: null, story: "not available (the story service gives none; this says nothing about the token)" });
  const real = { mint: "M", narrative: "A cat", status: "ok" };
  assert.equal(narrativeForModel(real), real);
});

test("a figure's window is the row's own; rows over different windows are not ranked together", () => {
  const evidence = { story: true, flow: false, lpStudy: true, wallets: false };
  const eff = { _feeEfficiency: { ratio: 0.33, rank: 1, of: 2, percentile: 100 } };
  const [a, b] = G.candidateBlocks([{ pool: pool(eff) }, { pool: pool({ ...eff, pool: POOL2, metrics_window: "24h" }) }], { evidence, now: NOW });
  assert.match(a, /fee_tvl=0\.7924% per 1h, vol_1h=\$84000.*volatility_1h=2\.4/); assert.match(b, /fee_tvl=0\.7924% per 24h, vol_24h=\$84000.*volatility_24h=2\.4/);
  assert.match(b, /pool_price_change: 24h \+4\.2%/);
  assert.doesNotMatch(a + b, /fee_efficiency/);
  assert.match(G.candidateBlocks([{ pool: pool(eff) }], { evidence, now: NOW })[0], /fee_efficiency=0\.33/);
  const apr = (text) => Number(/aprE=(\d+)%/.exec(text)[1]);
  assert.ok(Math.abs(apr(a) / apr(b) - 24) < 1 || apr(a) > apr(b) * 10, "the 24h figure is not annualised as if it were an hour's");
});

test("chat routing: requests to the SCREENER, questions about them to GENERAL with the log", () => {
  const table = {
    SCREENER: ["deploy X", "please deploy 1 SOL into X", "open position in ABC", "add liquidity to BONK", "lp into X", "deploy into the best pool", "Deploy 0.5 SOL into pool abc, it looks good", "deploy X, why not", "can you deploy into X",
      "Why wait? Deploy X now", "why wait, deploy X now", "Did you see X? Deploy it", "don't wait, deploy X", "don't hesitate to deploy X", "don't deploy X, deploy Y instead", "I have it ready, deploy X", "Nice. Now deploy 0.5 SOL into X", "should we deploy X?"],
    GENERAL: ["why did you deploy X?", "Why didn't you deploy BONK", "why didn’t you deploy anything?", "explain why you deploy so little", "what made you deploy SOLC?", "what was the reason for that deploy", "how come you deploy nothing", "why did you close X", "close X", "exit and deploy Y", "sell", "how are we doing", "why no deploy?", "", null,
      "Did you deploy today?", "did you deploy anything?", "what did you deploy yesterday?", "Have you made a deploy today", "how many times did you deploy", "when will you deploy again?", "don't deploy anything", "Don’t deploy anything today", "dont deploy", "do not deploy", "please never deploy X", "no new deploy tonight", "stop. don't deploy", "I don't want you to deploy anything", "don't deploy anything until I say deploy", "don't open position in X"],
  };
  for (const [role, list] of Object.entries(table)) for (const t of list) assert.equal(chatRole(t), role, String(t));
  const names = (t) => getToolsForRole("GENERAL", t).map((x) => x.function.name);
  for (const t of ["why did you deploy X?", "why did you close that pool?", "why didn’t you deploy anything?"]) {
    assert.ok(isExplanationQuestion(t));
    for (const n of ["get_recent_decisions", "get_performance_history"]) assert.ok(names(t).includes(n), `${t}: ${n}`);
  }
  for (const t of ["Did you deploy today?", "how many did you deploy", "when will you deploy again?"]) assert.deepEqual(names(t), names("why did you deploy X?"), t);
  for (const t of ["what have you deployed today?", "did you open any positions today"]) for (const n of ["get_recent_decisions", "get_performance_history"]) assert.ok(names(t).includes(n), `${t}: ${n}`);
  for (const t of ["Please disable cooldown", "turn off the young stop", "turn the TVL exit on", "switch off straddles", "enable trailing", "set minTvl to 5000", "change the settings"]) assert.ok(names(t).includes("update_config"), t);
  assert.ok(!names("what is my balance").includes("update_config"));
});

test("decision log: repeated skips are one entry with a count; anything else starts a new one", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const skip = (reason) => D.appendDecision({ type: "skip", actor: "SCREENER", summary: "Screening skipped", reason });
  const count = D.getRecentDecisions(100).length;
  D.appendDecision({ type: "deploy", actor: "SCREENER", pool_name: "A-SOL", summary: "deployed" });
  for (let i = 0; i < 61; i++) { t.mock.timers.tick(180_000); skip(`Insufficient SOL (0.4${i} < 0.5)`); if (i % 9 === 0) skip("Max positions reached (3/3)"); }
  const list = D.getRecentDecisions(100);
  assert.equal(list.length - count, 3);
  assert.deepEqual([list[0].count, list[0].reason, list[0].first_ts], [61, "Insufficient SOL (0.460 < 0.5)", new Date(NOW + 180_000).toISOString()]);
  assert.equal(list[1].count, 7);
  assert.match(D.getDecisionSummary(3), /1\. 29 Dec 10:03 WIB \[SCREENER\] SKIP \| 61 times since 29 Dec 07:03 WIB \| summary: Screening skipped \| reason: Insufficient SOL/);
  D.appendDecision({ type: "no_deploy", actor: "SCREENER", summary: "x" });
  assert.equal(skip("Insufficient SOL (0.1 < 0.5)").count, undefined);
});

test("a cost under zero reaches a model under a name that says so; positive costs and the caller's object are untouched", () => {
  const rows = { positions: [{ entry_cost_sol: -0.004, entry_cost_pct: -0.4, net_cost_est_pct: -0.1, exit_cost_est_pct: 0.3, pnl_pct: -2 }] }, before = structuredClone(rows);
  const want = { positions: [{ entry_bought_under_pool_price_sol: 0.004, entry_bought_under_pool_price_pct: 0.4, net_saving_est_pct: 0.1, exit_cost_est_pct: 0.3, pnl_pct: -2 }] };
  for (const solMode of [true, false]) assert.deepEqual(V.toolResultForModel("get_my_positions", rows, { solMode }), want);
  assert.deepEqual(rows, before);
  assert.deepEqual(V.toolResultForModel("deploy_position", { runup_entry: { buy_impact_pct: -1.2, buy_order_impact_pct: 0.3 } }), { runup_entry: { buy_cheaper_than_pool_price_pct: 1.2, buy_order_impact_pct: 0.3 } });
  const paid = { entry_cost_pct: 0.4, a: [{ entry_cost_sol: 0 }] };
  assert.equal(V.costsNamed(paid), paid);
});

test("units: SOL-carrying *_usd fields reach a model as *_sol, real dollars and other tools' data untouched", () => {
  const row = { unclaimed_fees_usd: 0.03, unclaimed_fees_true_usd: 5, pnl_usd: 1, pnl_sol: 2, liq_x_usd: 9, sub: [{ total_value_usd: 3 }] };
  const before = structuredClone(row);
  assert.deepEqual(V.toolResultForModel("get_my_positions", row, { solMode: true }), { unclaimed_fees_sol: 0.03, unclaimed_fees_true_usd: 5, pnl_sol: 2, liq_x_usd: 9, sub: [{ total_value_sol: 3 }] });
  assert.deepEqual(row, before);
  assert.equal(V.toolResultForModel("get_my_positions", row, { solMode: false }), row);
  assert.equal(V.toolResultForModel("get_wallet_balance", row, { solMode: true }), row);
  const h = V.toolResultForModel("get_performance_history", { count: 2, total_pnl_usd: 7, positions: [{ pnl_usd: 7, pnl_sol: 0.1 }, { pnl_usd: 3, pnl_sol: null }] });
  assert.deepEqual(h, { count: 2, total_pnl_sol: 0.1, closes_without_sol_figure: 1, positions: [{ pnl_sol: 0.1 }, { pnl_sol: null }] });
});
