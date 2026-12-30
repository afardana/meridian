/**
 * deploy-facts.js — the pool figures a deploy is recorded with (2026-12-29). Leaf.
 *
 * deploy_position used to ask the model for bin step, volatility, fee/TVL and organic score: numbers the
 * code had put into the prompt itself, copied back (and `base_mint`, wrong in half the calls). They are no
 * longer in the tool's schema. For a model's call the executor fills them: first from the candidate row the
 * model was shown, so the record is what a faithful copy gave, then from the deploy check's own pool read.
 * A value the caller passed always stays; the bot's own callers (/deploy, cli.js, REPL) are not touched.
 */
export const DEPLOY_FACT_KEYS = Object.freeze(["bin_step", "volatility", "fee_tvl_ratio", "organic_score"]);

export function fillDeployFacts(args, facts) {
  for (const key of DEPLOY_FACT_KEYS) if (args[key] == null && facts?.[key] != null) args[key] = facts[key];
  return args;
}

const fixed = (n, digits) => (n == null || !Number.isFinite(Number(n)) ? null : Number(Number(n).toFixed(digits)));

/**
 * Facts of the deploy check's own read, in the rounding of a condensed candidate row (condensePool). Without
 * volatility: the strategy "dynamic" resolves on it, so a chat deploy that states none (no candidate shown)
 * keeps resolving to spot, as it always did.
 */
export function factsOfPoolRow({ binStep, feeTvlRatio, organicScore }) {
  return { bin_step: binStep ?? null, fee_tvl_ratio: fixed(feeTvlRatio, 4), organic_score: fixed(organicScore, 0) };
}

/** Facts of a candidate the model was shown. */
export function factsOfCandidate(pool) {
  return pool ? { pool_name: pool.name ?? null, bin_step: pool.bin_step ?? null, volatility: pool.volatility ?? null, fee_tvl_ratio: pool.fee_active_tvl_ratio ?? null, organic_score: pool.organic_score ?? null } : null;
}
