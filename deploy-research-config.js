/**
 * deploy-research-config.js — switch, limits, conditions and tool schemas of the screener's optional research before a
 * deploy decision (deploy-research.js, 2026-12-29). Leaf: no imports, so config.js and role-tools.js can read it.
 */

/** llm.deployResearchMode: anything but the exact words shadow / on is off. */
export const researchMode = (raw) => (raw === "shadow" || raw === "on" ? raw : "off");

export const RESEARCH_BUDGET_DEFAULT_SEC = 45;
/** llm.deployResearchBudgetSec: seconds from the first research call, model time included; 20 … 90, else the default. */
export function researchBudgetSec(raw) {
  const n = typeof raw === "number" || (typeof raw === "string" && raw.trim()) ? Number(raw) : NaN;
  return Number.isFinite(n) ? Math.min(90, Math.max(20, n)) : RESEARCH_BUDGET_DEFAULT_SEC;
}

export const RESEARCH_LIMITS = Object.freeze({
  rounds: 2,
  reads: 6,
  perHost: 2,          // at the same time to one source, so that its first refusal stops the rest
  readMs: 8000,        // one read
  decideMs: 12_000,    // kept for the deciding answer: no read runs into it
  confirmMs: 8000,     // the least time left for "confirm or decline"
  checkMs: 5000,       // the fresh deploy check and active bin
  resultChars: 1800,   // one read's answer
  lateAnswers: 2,      // answers that still ask for data after the end; then the cycle ends without a decision
  wrongPools: 2,       // deploy calls for a pool that is no candidate; then the attempt is used
});

/**
 * Do the exit rules keep running while a screening cycle asks the model? The one place that knows:
 * pnl.exitRulesAlwaysOn = enforce (absent in a tree without that feature), or the cycle's screeningPollerMode = enforce.
 */
export const exitsRunDuringScreening = ({ pnl, cycleMode } = {}) => pnl?.exitRulesAlwaysOn === "enforce" || cycleMode === "enforce";

/** Why this cycle may not research, or null. An unknown number of open positions counts as open ones. */
export function researchBlocked({ openPositions, exitsRun }) {
  if (exitsRun === true || openPositions === 0) return null;
  const n = Number.isInteger(openPositions) && openPositions > 0 ? `${openPositions} open position(s)` : "the open positions are not known";
  return `${n} and the exit rules pause while screening runs`;
}

const POOL = { type: "string", description: "Address of a pool of this message: after pool_address: in a candidate block, or from get_token_pools." };
const tool = (name, description, properties = {}) => Object.freeze({
  type: "function",
  function: { name, description, parameters: { type: "object", properties: { pool_address: POOL, ...properties }, required: ["pool_address"] } },
});

export const PRICE_TIMEFRAMES = Object.freeze({ "1m": 60, "5m": 72, "15m": 96, "1h": 168 }); // bars asked for
export const POOL_TIMEFRAMES = Object.freeze(["5m", "30m", "1h", "2h", "4h", "12h", "24h"]);

/**
 * All the model can ask for while it researches. Some names are those of existing tools: the schemas here are narrower
 * (a pool address, never a mint or free text), and the calls run in deploy-research.js, never in the executor.
 */
export const RESEARCH_TOOLS = Object.freeze([
  tool("get_price_history", "Price history of a pool in USD at one timeframe: 1m = last hour, 5m = 6 hours, 15m = 24 hours, 1h = 7 days.", { timeframe: { type: "string", enum: Object.keys(PRICE_TIMEFRAMES) } }),
  tool("get_token_holders", "How the pool's token is spread over its largest holders, liquidity pools left out."),
  tool("get_token_pools", "The token's other Meteora DLMM pools with fee tier, TVL, volume and fee/TVL."),
  tool("get_pool_detail", "A pool's figures over another window than the one in its block.", { timeframe: { type: "string", enum: [...POOL_TIMEFRAMES] } }),
  tool("get_pool_memory", "This bot's own past closes in a pool."),
  tool("study_top_lpers", "What the best open LPs of a pool do: range width, hold time, result."),
  tool("simulate_pool", "Fee, in-range and loss estimate of a SOL-only range of another width, at this cycle's deploy size.", { downside_pct: { type: "number", description: "How far the range reaches under the price, in percent (1-95)." } }),
]);
export const RESEARCH_TOOL_NAMES = Object.freeze(RESEARCH_TOOLS.map((t) => t.function.name));

/** The goal's paragraph, only in mode on. */
export const researchPrompt = (budgetSec) => `RESEARCH (optional): before you decide you may ask for facts that are not above, with the read tools: at most ${RESEARCH_LIMITS.rounds} rounds (one answer = one round; put several reads into one answer when you can), ${RESEARCH_LIMITS.reads} reads and about ${budgetSec} s in all. Use it only when one specific missing fact could change your decision; otherwise decide now. It is not a reason to postpone: this cycle ends with a deploy_position call or NO DEPLOY. A read that is not available says nothing about a candidate; only safety data (holders, token fees) that stays unknown is a reason for caution.`;
