// venues/dlmm-pro/screen.js — DLMM Pro pools in screening and in the deploy check (plan 21, release C;
// only while dlmmProMode is "deploy"). Leaf, pure: rows of Meteora's pool-discovery API, raw or condensed.
//
// A Pro pool has ticks, not bins. To everything that counts bins it is shown in 1 % price steps
// (bin_step 100), as an open Pro position is (rows.js): `bins_below` N = N steps of 1 %.
import { PRO_BIN_STEP } from "./bins.js";
import { DLMM_PRO, dlmmProMode } from "./venue.js";

/** Does the bot open Pro positions itself? */
export const proDeploys = (mgmt) => dlmmProMode(mgmt) === "deploy";
export const isProRow = (row) => row?.pool_type === DLMM_PRO;
/** A condensed candidate of a Pro pool (screening gives it a venue only while the bot opens Pro positions). */
export const isProCandidate = (pool) => pool?.venue === DLMM_PRO;
/** Bin step of a raw discovery row; the 1 % steps for a Pro pool. */
export const rowBinStep = (row) => (isProRow(row) ? PRO_BIN_STEP : row?.dlmm_params?.bin_step ?? null);

/**
 * Widest price step between two usable ticks, in percent. A SOL-only range can only begin at a usable
 * tick at or under the price, so up to one step at its top earns nothing until the price comes down to it,
 * and its lower end is rounded by up to one step. At 3 % both stay small against the narrowest range (35
 * steps of 1 %, 29 % down), and a fresh range still begins inside the deploy's 5 % price tolerance.
 * Allows every spacing Meteora's app offers up to 256 (2.6 %). There is no lower limit: a fine step costs nothing.
 */
export const PRO_MAX_PRICE_STEP_PCT = 3;
export const priceStepPct = (tickSpacing) => (tickSpacing > 0 ? (1.0001 ** tickSpacing - 1) * 100 : null);

const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** Why the bot does not open in this Pro pool, from its discovery row (raw or condensed), or null. Missing facts refuse. */
export function proPoolReject(row) {
  const p = row?.dlmm_pro_params ?? row?.pro_params;
  const spacing = num(p?.tick_spacing);
  if (!spacing) return "DLMM Pro: the pool's settings are not known";
  const step = priceStepPct(spacing);
  if (step > PRO_MAX_PRICE_STEP_PCT) return `DLMM Pro: price step ${step.toFixed(2)} % > ${PRO_MAX_PRICE_STEP_PCT} %`;
  // A schedule starts at up to 50 % and falls with time or market cap: fee tier and fee history then say
  // nothing about what the pool will earn.
  if (p.base_fee_mode !== "fixed" || p.has_fee_scheduler === true || p.is_fee_scheduler_active === true) return "DLMM Pro: the base fee follows a schedule";
  for (const [key, what] of [["swap_gated", "swaps"], ["add_liquidity_gated", "deposits"], ["remove_liquidity_gated", "withdrawals"]]) {
    if (p[key] !== false) return `DLMM Pro: ${what} are not open to everyone${p[key] === true ? "" : " (not stated)"}`;
  }
  return null;
}

/** What a condensed candidate row carries beside the usual fields; nothing for a DLMM pool. */
export function proRowFields(row) {
  if (!isProRow(row)) return {};
  const p = row.dlmm_pro_params ?? {};
  return {
    venue: DLMM_PRO,
    price_step_pct: num(p.tick_spacing) ? Number(priceStepPct(p.tick_spacing).toFixed(2)) : null,
    bin_step_note: "DLMM Pro pool without bins: bin figures count 1 % price steps",
    pro_params: p,
  };
}

/** The candidate block's line: what differs from a DLMM pool. */
export function proCandidateLine(pool) {
  if (!isProCandidate(pool)) return null;
  return `venue: DLMM Pro, a pool with ticks instead of bins. A deploy here is ONE even SOL-only range that begins at the tick at or just under the price; bins_below counts 1 % price steps, rounded to the pool's own ${pool.price_step_pct ?? "?"} % step. Only shape spot; no two-sided entry; the position is never re-centred; no top-LPer study.`;
}

/** Added to deploy_position's description while the bot opens Pro positions. */
export const PRO_TOOL_NOTE = "- DLMM Pro pools (the candidate block says so): one even SOL-only range. bins_below counts 1 % price steps; the bin-step rule and the shapes curve and bidask do not apply there.";
