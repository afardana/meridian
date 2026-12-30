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

// Signed costs: under zero the purchase was cheaper than the pool's price. A model reads "cost -0.4" as a cost.
const SAVED = new Map([
  ["entry_cost_sol", "entry_bought_under_pool_price_sol"], ["entry_cost_pct", "entry_bought_under_pool_price_pct"], ["net_cost_est_pct", "net_saving_est_pct"],
  ["buy_impact_pct", "buy_cheaper_than_pool_price_pct"], ["buy_order_impact_pct", "buy_order_cheaper_than_pool_price_pct"],
]);
/** A negative cost under a name that says so, as a positive figure; the same object when there is none. */
export function costsNamed(value) {
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) { const out = value.map(costsNamed); return out.some((v, i) => v !== value[i]) ? out : value; }
  let changed = false;
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    const saved = typeof v === "number" && v < 0 && SAVED.has(k), next = saved ? -v : costsNamed(v);
    out[saved ? SAVED.get(k) : k] = next;
    changed ||= next !== v;
  }
  return changed ? out : value;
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

/**
 * Candidate rows whose figures cover another window than the screening one (metrics_window, 24h on a row
 * from the Top Performers list): what the code derived by reading them as the screening window's is left out
 * (tx/min, the per-day fee rate, scores and ranks), and the volatility gets its real window.
 */
function candidates(result, window) {
  if (!window || !Array.isArray(result?.candidates)) return result;
  const honest = (p) => {
    if (!p?.metrics_window || p.metrics_window === window) return p;
    const { tx_per_min: _t, _feeRate24hEq: _r, _intelScore: _i, _feeEfficiency: _e, ...rest } = p;
    return { ...rest, volatility_timeframe: p.volatility_timeframe === window ? p.metrics_window : p.volatility_timeframe };
  };
  const mixed = result.candidates.some((p) => honest(p) !== p);
  const rows = result.candidates.map(honest).map((p) => {
    if (!mixed || !p) return p;
    const { _feeEfficiency: _e, ...rest } = p; // a rank over different windows
    return rest._poolChoice ? { ...rest, _poolChoice: { ...rest._poolChoice, others: rest._poolChoice.others?.map(({ degen_score: _d, ...o }) => o) } } : rest;
  });
  // The rejected pools' full rows (all_filtered) are for the funnel; a model gets names and reasons.
  const { all_filtered: _all, filtered_examples: examples, ...rest } = result;
  return { ...rest, candidates: rows, ...(examples ? { filtered_examples: examples.map(({ name, reason }) => ({ name, reason })) } : {}) };
}

/** What a model gets for a tool's result. Never throws. */
export function toolResultForModel(tool, result, { solMode = false, screeningWindow = null } = {}) {
  try {
    if (tool === "get_top_candidates") return candidates(result, screeningWindow);
    if (tool === "get_performance_history") return performanceHistory(result);
    if (tool === "deploy_position") return costsNamed(result);
    return SOL_TOOLS.has(tool) ? costsNamed(solNamed(result, solMode)) : result;
  } catch { return result; }
}

/** The all-time summary in the chat prompt, without the sum that mixes SOL and dollars. */
export function performanceSummaryForModel(summary) {
  if (!summary || typeof summary !== "object") return summary;
  const { total_pnl_usd: _t, ...rest } = summary;
  return rest;
}
