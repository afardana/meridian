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

/** Facts in the rounding of a condensed candidate row (tools/screening.js condensePool). */
export function factsOfPoolRow({ binStep, volatility, feeTvlRatio, organicScore }) {
  return { bin_step: binStep ?? null, volatility: fixed(volatility, 4), fee_tvl_ratio: fixed(feeTvlRatio, 4), organic_score: fixed(organicScore, 0) };
}

/** Facts of a candidate the model was shown. */
export function factsOfCandidate(pool) {
  return pool ? { bin_step: pool.bin_step ?? null, volatility: pool.volatility ?? null, fee_tvl_ratio: pool.fee_active_tvl_ratio ?? null, organic_score: pool.organic_score ?? null } : null;
}
