/**
 * model-view.js — tool results and prompt data in the units a model can read (2026-12-29). Leaf.
 *
 * With management.solMode on (production) a set of older `*_usd` fields carry SOL. Read as dollars, ◎0.03 of
 * fees looks like three cents. Before such data reaches a model these fields are renamed to `*_sol`; the
 * real-dollar fields (`*_true_usd`, `*_usd_true`) are not touched. Nothing the bot itself reads goes
 * through here: the callers, records, dashboard and audit log keep the old names.
 */

// Fields that hold SOL under solMode, on live position rows and on claim / close results.
const SOL_UNDER_SOLMODE = [
  "unclaimed_fees_usd", "unclaimed_fee_usd", "total_value_usd", "current_value_usd", "collected_fees_usd", "all_time_fees_usd",
  "pnl_usd", "fees_usd", "deployed_usd", "total_fees_claimed_usd", "fees_earned_usd",
];
const RENAMED = new Map(SOL_UNDER_SOLMODE.map((k) => [k, k.replace(/_usd$/, "_sol")]));

/** A copy with the SOL-carrying `*_usd` fields named `*_sol`; an explicit SOL field of that name wins. */
export function solNamed(value, solMode) {
  if (!solMode || !value || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((v) => solNamed(v, solMode));
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    const name = RENAMED.get(k);
    if (!name) out[k] = solNamed(v, solMode);
    else if (value[name] == null) out[name] = v;
  }
  return out;
}

// Tools whose results are such rows. Others (wallet balances, simulations, pool data) hold real dollars.
const SOL_TOOLS = new Set(["get_my_positions", "get_wallet_positions", "get_position_pnl", "claim_fees", "close_position", "rebalance_position"]);

/** Closed records: the SOL figure is stated; `pnl_usd` holds SOL or dollars depending on the record's age. */
function performanceHistory(result) {
  if (!Array.isArray(result?.positions)) return result;
  const { total_pnl_usd: _t, ...rest } = result;
  const withSol = result.positions.filter((r) => Number.isFinite(r.pnl_sol));
  return {
    ...rest,
    total_pnl_sol: Math.round(withSol.reduce((s, r) => s + r.pnl_sol, 0) * 1e4) / 1e4,
    ...(withSol.length < result.positions.length ? { closes_without_sol_figure: result.positions.length - withSol.length } : {}),
    positions: result.positions.map(({ pnl_usd: _p, fees_earned_usd: _f, ...r }) => r),
  };
}

/** What a model gets for a tool's result. Never throws. */
export function toolResultForModel(tool, result, { solMode = false } = {}) {
  try {
    if (tool === "get_performance_history") return performanceHistory(result);
    return SOL_TOOLS.has(tool) ? solNamed(result, solMode) : result;
  } catch { return result; }
}

/** The all-time summary in the chat prompt, without the sum that mixes SOL and dollars. */
export function performanceSummaryForModel(summary) {
  if (!summary || typeof summary !== "object") return summary;
  const { total_pnl_usd: _t, ...rest } = summary;
  return rest;
}
