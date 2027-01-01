// Driver, not a test file (test/dlmm-pro-deploy-off.test.js): search, admission, candidate text, deploy check, tool
// texts, prompts and deploy calls of ONE checkout over random universes that hold DLMM Pro rows too.
// usage: node <this> <cfg.json>, cfg = { root, out, seed, config }
import fs from "node:fs";
import path from "node:path";
import { loadProBot, world, SOL, POOL } from "./pro-harness.js";

const cfg = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
let s = cfg.seed * 7919;
const R = () => { s = (s * 1103515245 + 12345) % 2 ** 31; return s / 2 ** 31; };
const pick = (l) => l[Math.floor(R() * l.length)];
const now = Date.parse("2026-12-20T00:00:00Z");
Date.now = () => now;
const logs = [];
const bot = await loadProBot({ timeframe: "1h", minTvl: 100_000, degenLaneMode: "enforce", scoutTierEnabled: false, avoidPvpSymbols: false, pumpGateMode: "off", reentryGateMode: "off", rankSteadyEnvelopeEnabled: true, lpStudyEnabled: false, deployAmountSol: 0.4, runupEntryMode: "shadow", ...cfg.config }, { root: cfg.root });
console.log = console.error = (...a) => logs.push(a.join(" ").replace(/^\[[^\]]+\] /, ""));
const { imp, executor, dlmm } = bot;
const scr = await imp("tools/screening.js"), goal = await imp("screener-goal.js"), cycles = await imp("screening-cycles.js"), venue = await imp("venues/dlmm-pro/venue.js");
const { studyTopLPers } = await imp("tools/study.js"), { fetchMeteoraCandles } = await imp("tools/meteora-candles.js");
venue.noteProPool(POOL); // as the management of an open Pro position does
let pools = [];
world.walletSol = 30;
world.fetch = (u) => {
  if (!u.includes("pool-discovery-api")) return u.includes("/ohlcv") ? { data: [] } : 404;
  const f = new URL(u).searchParams.get("filter_by") ?? "";
  const one = /^pool_address=\[?([^\]]*)\]?$/.exec(f)?.[1];
  if (one) return { data: pools.filter((p) => one.split(",").includes(p.pool_address)) };
  if (R() < 0.05) return 503;
  return { data: pools.filter(() => R() < 0.6) }; // now and then a Pro row where only DLMM was asked for
};
const out = [];
for (let round = 0; round < 25; round++) {
  pools = Array.from({ length: 12 }, (_, i) => {
    const pro = R() < 0.35, tvl = pick([12_000, 30_000, 90_000, 200_000, 500_000]);
    return {
      pool_address: pro && i === 0 ? POOL : `Pool${i}`.padEnd(43, "x"), name: `T${i}-SOL`, pool_type: pro ? "dlmm_pro" : "dlmm", dlmm_params: pro ? null : { bin_step: pick([50, 100, 125]) }, dlmm_pro_params: pro ? { tick_spacing: 128, base_fee_mode: "fixed", swap_gated: false, add_liquidity_gated: false, remove_liquidity_gated: false } : null,
      fee_pct: pick([1, 2, 5]), tvl, active_tvl: tvl * 0.9, volume: tvl * R(), fee: 200, fee_active_tvl_ratio: R() * 2, swap_count: pick([20, 150, 400]), volatility: 1 + R() * 4, pool_price_change_pct: R() * 80 - 25,
      base_token_holders: pick([300, 2000]), unique_traders: 90, unique_lps: 20, positions_created: 9, token_x: { address: `Mint${i % 9}`, symbol: `T${i}`, market_cap: 2e6, organic_score: 70, created_at: now - pick([3, 30]) * 3_600_000 }, token_y: { address: SOL, symbol: "SOL" },
    };
  });
  world.urls.length = world.calls.length = world.messages.length = 0;
  const e = { round };
  try { e.r = await scr.getTopCandidates({ limit: 10 }); } catch (x) { e.error = x.message; }
  const passing = (e.r?.candidates ?? []).map((pool) => ({ pool }));
  e.reasons = (e.r?.all_filtered ?? []).map((f) => cycles.classifyReason(f.reason));
  const evidence = goal.cycleEvidence(passing, { lpStudies: {} });
  e.blocks = passing.map((c) => goal.candidateBlock(c, { evidence, activeBin: -500, deploySol: 1 }));
  const probe = [...pools].slice(0, 4);
  e.checks = [...(await executor.previewDeploys(probe.map((p) => ({ pool: p.pool_address, name: p.name })), { amountSol: 1, positions: [], balanceSol: 1.3, solPriceUsd: 60 }))];
  e.deploys = [];
  for (const p of probe) e.deploys.push(await executor.executeTool("deploy_position", { pool_address: p.pool_address, pool_name: p.name, amount_y: 1, bins_below: 50 }, { defaultRange: true }));
  e.bins = await Promise.all(probe.map((p) => dlmm.getActiveBin({ pool_address: p.pool_address }).catch((x) => x.message)));
  e.study = await studyTopLPers({ pool_address: POOL }).then(({ study_cost: _ms, ...x }) => x);
  e.candles = await fetchMeteoraCandles(POOL, { timeframe: "5m" });
  e.urls = [...world.urls]; e.calls = [...world.calls]; e.messages = [...world.messages]; e.sent = world.sent.length;
  out.push(e);
}
const { tools } = await imp("tools/definitions.js"), { buildSystemPrompt } = await imp("prompt.js");
out.push({ tools, limits: executor.entryLimitsInForce(), prompts: await Promise.all(["SCREENER", "MANAGER", "GENERAL"].map((r) => buildSystemPrompt(r, { sol: 1 }, { positions: [] }, null, null, null))) });
out.push({ logs: logs.filter((l) => !/ms\)|memory/i.test(l)) });
fs.writeFileSync(cfg.out, JSON.stringify(out));
process.exit(0);
