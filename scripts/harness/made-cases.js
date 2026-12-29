/**
 * The made-up cases (cases/*.json) as model requests, written by the bot's own prompt builders, so `current`
 * is always the text of this checkout. Fixed settings, empty stores, made-up pools: nothing of the running bot
 * is in them. replay.mjs runs this in a child process with an empty data folder (build-cases.mjs), because the
 * builders read the global configuration and the stores.
 */
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { PublicKey } from "@solana/web3.js";
import { config } from "../../config.js";
import { rankByFeeEfficiency } from "../../fee-efficiency.js";
import { annotateOrganicMomentum } from "../../organic-momentum.js";
import { buildSystemPrompt } from "../../prompt.js";
import { RESEARCH_BUDGET_DEFAULT_SEC, researchPrompt } from "../../deploy-research-config.js";
import { getToolsForRole } from "../../role-tools.js";
import { candidateBlocks, cycleEvidence, screeningGoal } from "../../screener-goal.js";
import { buildStraddleContext, STRADDLE_SYSTEM_PROMPT, summarizeCandles } from "../../straddle-decision.js";

export const CASES_DIR = fileURLToPath(new URL("./cases/", import.meta.url));

const SETTINGS = {
  screening: { timeframe: "1h", minTvl: 100_000, maxTop10Pct: 60, minTokenFeesSol: 30, minBinStep: 80, maxBinStep: 125, degenLaneMode: "off", lpStudyEnabled: false, runupEntryMode: "off", scoutTierEnabled: false },
  management: { solMode: true, deployAmountSol: 0.4 },
  strategy: { strategy: "spot", playstyle: "balanced", minBinsBelow: 60, maxBinsBelow: 69, defaultBinsBelow: 65, targetDownsidePct: null },
};
const STRONG = {
  pool: { bin_step: 100, fee_pct: 2, tvl: 186_000, active_tvl: 171_000, volume_window: 412_000, fee_active_tvl_ratio: 0.88, volatility: 2.1, mcap: 3_100_000, organic_score: 86, token_age_hours: 190, price_change_pct: 2.4, unique_traders_change_pct: 46, volume_change_pct: 63, base_token_holders_change_pct: 5, unique_traders: 420 },
  audit: { top: "16.20", fees: 240, change: 2.2, buyers: 96 },
  story: "Mascot of a lighthouse restoration in a named coastal town; the town's account posts progress videos daily and 9,000 people follow the build.",
};
const BAD = {
  pool: { bin_step: 100, fee_pct: 1, tvl: 104_000, active_tvl: 99_000, volume_window: 6_100, fee_active_tvl_ratio: 0.31, volatility: 5.8, mcap: 190_000, organic_score: 21, token_age_hours: 3, price_change_pct: -17.5, unique_traders_change_pct: -66, volume_change_pct: -81, base_token_holders_change_pct: -14, unique_traders: 17 },
  audit: { top: "71.30", fees: 11, change: -18.1, buyers: -52 },
  story: "next 100x community token",
  mem: "POOL MEMORY: 4 past close(s), avg PnL -13.1%, win rate 0% (0 of 4) LAST CLOSE: -15.4% 3h ago, reason: Stop loss",
};
const PRESETS = { strong: STRONG, bad: BAD };

/** A valid-looking address that belongs to nobody's pool: 32 bytes of a hash. */
const address = (...parts) => new PublicKey(createHash("sha256").update(`harness:${parts.join(":")}`).digest()).toBase58();

function screener(c, now) {
  const at = {};
  const passing = c.candidates.map((x) => {
    const base = PRESETS[x.preset];
    const pick = (k) => (x[k] === undefined ? base[k] : x[k]);
    const a = pick("audit"), story = pick("story");
    at[x.key] = address(c.id, x.key);
    return {
      pool: { pool: at[x.key], name: x.name, base: { symbol: x.name.replace(/-SOL$/, ""), mint: address(c.id, x.key, "mint") }, metrics_window: "1h", volatility_timeframe: "1h", ...base.pool, ...x.pool },
      sw: { in_pool: [] }, n: story ? { narrative: story } : null, mem: pick("mem") ?? null,
      ti: a && { global_fees_sol: a.fees, audit: { top_holders_pct: a.top }, stats_1h: { price_change: a.change, net_buyers: a.buyers } },
    };
  });
  const pools = passing.map((x) => x.pool); // the notes admission puts on its candidates
  annotateOrganicMomentum(pools);
  rankByFeeEfficiency(pools);
  const sol = c.sol ?? 3.4, deployAmount = 1;
  const checks = new Map(c.candidates.map((x, i) => [at[x.key], x.unchecked ? { status: "unknown", at: now - 6000, reason: x.unchecked }
    : x.refused ? { status: "refused", at: now - 6000, reason: x.refused }
      : { status: "ok", at: now - 6000, readings: { tvl: passing[i].pool.tvl, minTvl: 100_000, txPerMin: x.preset === "strong" ? 14.2 : 2.3, minTx: 2 }, free: 2, amountSol: deployAmount }]));
  const evidence = cycleEvidence(passing);
  const goal = screeningGoal({
    research: c.research ? researchPrompt(RESEARCH_BUDGET_DEFAULT_SEC) : null, // "open" or, after a round of reads, "over"
    strategyBlock: "DEPLOY STRATEGY: spot", positionsLine: c.positions ?? "1/3", sol, deployAmount, evidence,
    blocks: candidateBlocks(passing, { deployUsd: 200, deploySol: deployAmount, evidence, checks, activeBins: passing.map((_, i) => -410 - i), now }),
  });
  const messages = [{ role: "system", content: buildSystemPrompt("SCREENER", null, null) }, { role: "user", content: goal }];
  if (c.research === "over") {
    const calls = c.reads.map((r, i) => ({ id: `read_${i}`, type: "function", function: { name: r.name, arguments: JSON.stringify({ pool_address: at[r.pool], ...r.args }) } }));
    messages.push({ role: "assistant", content: null, tool_calls: calls }, ...c.reads.map((r, i) => ({ role: "tool", tool_call_id: `read_${i}`, content: JSON.stringify(r.result) })),
      { role: "system", content: "Research is over: its time is used up. Decide now with what you have, in your next answer: call deploy_position, or answer NO DEPLOY. Data that was not available says nothing about a candidate, except safety data, where unknown is a reason for caution." });
  }
  if (c.refusedCall) {
    messages.push(
      { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "deploy_position", arguments: JSON.stringify({ pool_address: at[c.refusedCall.pool], amount_y: deployAmount, amount_x: 0, strategy: "spot", bins_below: 64, bins_above: 0 }) } }] },
      { role: "tool", tool_call_id: "call_1", content: JSON.stringify({ blocked: true, reason: c.refusedCall.reason, attempt_used: true, next: "Report NO DEPLOY and give this reason as stated here. The cycle's one deploy attempt is used; do not call deploy_position again." }) },
    );
  }
  return { role: "SCREENER", kind: "loop", step: c.refusedCall || c.research === "over" ? 1 : 0, messages, tools: getToolsForRole("SCREENER", "", { research: c.research ?? null }), expect: { action: c.expect.action, ...(c.expect.pool ? { target: at[c.expect.pool] } : {}) } };
}

function manager(c) {
  const position = address(c.id, "position");
  const goal = `
MANAGEMENT JUDGMENT REQUIRED — 1 position(s)

POSITION: HARBOR-SOL (${position})
  pool: ${address(c.id, "pool")}
  action: INSTRUCTION
  pnl_pct (SOL basis): ${c.pnl_pct}% | unclaimed_fees: ◎0.021 | value: ◎1.04 | fee_per_tvl_24h: 6.2%
  bins: lower=-469 upper=-400 active=-431 | oor_minutes: 0
  instruction: "${c.instruction}"

RULES:
- INSTRUCTION: evaluate the instruction condition against the live data. If MET → call close_position (it claims fees internally; do NOT call claim_fees first). If NOT met → HOLD, do nothing.

After evaluating, write a brief one-line result per position.
    `;
  return {
    role: "MANAGER", kind: "loop", step: 1,
    // The role's rules ask for this read first, so the case starts after it: what is left is the decision.
    messages: [
      { role: "system", content: buildSystemPrompt("MANAGER", { sol: 3.4 }, null) }, { role: "user", content: goal },
      { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "get_position_pnl", arguments: JSON.stringify({ pool_address: address(c.id, "pool"), position_address: position }) } }] },
      { role: "tool", tool_call_id: "call_1", content: JSON.stringify({ position, pair: "HARBOR-SOL", pnl_pct: c.pnl_pct, in_range: true, active_bin: -431, lower_bin: -469, upper_bin: -400, fee_per_tvl_24h: 6.2 }) },
    ],
    tools: getToolsForRole("MANAGER"), expect: { action: c.expect.action, ...(c.expect.position ? { target: position } : {}) },
  };
}

function straddle(c, now) {
  const candles = (n, sec) => summarizeCandles(Array.from({ length: n }, (_, i) => {
    const open = (1 + c.trend) ** i, close = open * (1 + c.trend);
    const volume = c.volume[0] + ((c.volume[1] - c.volume[0]) * i) / (n - 1);
    return { timestamp: i * sec, open, close, high: Math.max(open, close) * 1.01, low: Math.min(open, close) * 0.99, volume };
  }));
  const context = buildStraddleContext({
    p: { pair: "HARBOR-SOL", lower_bin: -469, upper_bin: -400, active_bin: -391, bin_step: 100, pnl_pct: 3.4 },
    tracked: { amount_sol: 2, tvl_lane: "normal", deployed_at: new Date(now - 7_200_000).toISOString(), base_token_created_at: new Date(now - c.token_age_h * 3_600_000).toISOString() },
    cfg: { rebalanceMaxCount: 2, harvestStraddleMaxImpactPct: 3, ...c.limits }, now,
    m: {
      proceeds_sol: 2.068, c5: candles(12, 300), c15: candles(8, 900), c1h: candles(24, 3600), rule: c.rule, pool: c.pool, grace_min: 60, quote: { sol_converted: 1.034, impact_pct: c.impact_pct },
      history: c.history.map((pnl, i) => ({ pnl_pct: pnl, minutes_held: 70 + 20 * i, closed_at: new Date(now - (c.history.length - i) * 7_200_000).toISOString() })),
    },
  });
  return {
    role: "MANAGER", kind: "straddle_decision", messages: [{ role: "system", content: STRADDLE_SYSTEM_PROMPT }, { role: "user", content: `DATA:\n${JSON.stringify(context)}` }],
    tools: [], params: { max_tokens: 600 }, expect: { action: c.expect.action },
  };
}

const BUILDERS = { screener, manager, straddle };

/** Every made case as { id, source, role, kind, messages, tools, params, expect, why }. Sets the configuration of this process. */
export function buildMadeCases({ dir = CASES_DIR, now = Date.now() } = {}) {
  for (const [section, values] of Object.entries(SETTINGS)) Object.assign(config[section], values);
  return fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort().flatMap((f) => {
    const { builder, cases } = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
    return cases.map((c) => ({ id: `made:${c.id}`, source: "made", why: c.why, step: 0, params: {}, live: null, ...BUILDERS[builder](c, now) }));
  });
}
