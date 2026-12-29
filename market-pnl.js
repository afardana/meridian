// Market-price PnL — DISPLAY ONLY (2026-12-02, operator: "Is it possible to update the card's
// current PnL using market price? Since that's what I see in Meteora, and can better reflect the
// volatility of the price itself.").
//
// The bot values an open position's base token at the POOL's active-bin price (tools/pnl.js
// calculateAssetAwareValue, since 2026-10-04): Jupiter's market-wide price lags and jitters
// against the pool, and valuing at it produced fake peaks and wrong exits. That does not change.
// Meteora's own position page values the same tokens at a market price, so the operator's card
// and Meteora's page disagree by however far the market sits from the pool (Warren-SOL
// 2026-12-02: our −4.65 % vs Meteora's −2.59 %; the market price was −3.4 % … +4.1 % around the
// pool's bin price within one minute while the bin moved one step).
//
// This module turns a SECOND valuation of the same token amounts — identical math, identical
// deposit / withdrawal / claimed-fee / flow-basis / capital basis, only the base token's price
// swapped for Jupiter's market price from the SAME price request the read already makes — into
// clearly named display fields on the scan row, the dashboard tick and the dashboard-report row.
// No rule, record, peak, confirmation, tick-table row or report figure reads them
// (test/market-pnl.test.js guards the source). Every field is null whenever the market figure
// cannot be trusted as a like-for-like display (see marketPnlNullReason).
//
// Leaf module: imports only the field names of bot-share.js.

import { BOT_SHARE_FIELDS } from "./bot-share.js";

/** Row / report fields, in contract order. */
export const MARKET_PNL_FIELDS = [
  "pnl_market_pct",       // SOL-basis %, same capital / percent basis as pnl_pct
  "pnl_market_pct_usd",   // USD-basis %, same basis as pnl_pct_usd
  "pnl_market_sol",       // SOL PnL, same basis as pnl_sol_rule
  "pnl_market_true_usd",  // USD PnL, same basis as pnl_true_usd
  "value_market_sol",     // liquidity value at the market price (SOL), cf. total_value_sol
  "market_price_sol",     // SOL per base token (Jupiter USD price ÷ SOL USD price)
  "market_vs_pool_pct",   // (market price / pool active-bin price − 1) × 100
  "market_price_age_sec", // seconds since Jupiter last refreshed the asset (its updatedAt)
];

// ── Never shown to a model ────────────────────────────────────────────────────
// A model must never see the market figures: an operator instruction such as "close at 5 % profit"
// read against the jumpy market number would act on a figure no rule uses. Everything a model reads
// that can carry a scan row goes through jsonForModel: the GENERAL prompt's "Open Positions" JSON
// (prompt.js) and every tool result (agent.js — get_my_positions, get_position_pnl, get_wallet_positions
// and any future tool). The action audit log's result summary (tools/executor.js summarizeResult)
// uses the same replacer, so the logged text is what it was before these fields existed.
const MARKET_PNL_KEY_SET = new Set(MARKET_PNL_FIELDS);

/** JSON.stringify replacer: drops exactly the MARKET_PNL_FIELDS keys, at any depth; nothing else. */
export function marketPnlJsonReplacer(key, value) {
  return MARKET_PNL_KEY_SET.has(key) && key !== "" ? undefined : value;
}

const BOT_SHARE_KEY_SET = new Set(BOT_SHARE_FIELDS);

/** JSON.stringify(value, <drop the market and bot-holder-share fields>, space) — the text a model may read. */
export function jsonForModel(value, space) {
  return JSON.stringify(value, (k, v) => (BOT_SHARE_KEY_SET.has(k) ? undefined : marketPnlJsonReplacer(k, v)), space);
}

/** The tick carries what the card's two PnL lines need (kept small: the NOTIFY payload is capped). */
export const TICK_MARKET_PNL_FIELDS = [
  "pnl_market_pct", "pnl_market_pct_usd", "pnl_market_sol", "pnl_market_true_usd", "market_vs_pool_pct",
];

// A market price more than this far from the pool's own active-bin price is treated as a bad
// feed reading (a stale record for a token that stopped trading on other venues, a mis-resolved
// mint, a decimals error) rather than a market view worth showing. The largest gap measured live
// was ~5 % (Warren-SOL 2026-12-02); 30 % leaves room for genuinely thin, fast pools.
export const MARKET_VS_POOL_MAX_PCT = 30;

// Jupiter's asset record carries `updatedAt` (verified 2026-11-27 for the flow guard: typically
// 0–10 s old). A record not refreshed for this long is not a current market price.
export const MARKET_PRICE_MAX_AGE_SEC = 600;

/** Default on; `false` (or the string "false") switches every field to null. */
export function marketPnlDisplayEnabled(mgmt) {
  const v = mgmt?.marketPnlDisplayEnabled;
  return v !== false && v !== "false";
}

export function nullMarketPnlFields() {
  const out = {};
  for (const k of MARKET_PNL_FIELDS) out[k] = null;
  return out;
}

const fin = (v) => (v != null && v !== "" && typeof v !== "boolean" && Number.isFinite(Number(v)) ? Number(v) : null);
const round = (v, d) => { const f = 10 ** d; return Math.round(v * f) / f; };

/**
 * Why the market fields are null for this reading, or null when they may be shown.
 * @param {object} i
 *   enabled          marketPnlDisplayEnabled(config.management)
 *   solQuoted        token Y is SOL
 *   poolPriceInUse   the main valuation used the pool price (valuationPriceSource "pool" and a known bin)
 *   poolPriceUsd     USD price of the base token at the active bin
 *   marketPriceUsd   Jupiter USD price of the base token from this read's request
 *   priceBridged     the read's price map holds a remembered price (C1 bridge → price_feed_stale_sec)
 *   quality          the main valuation's pnl_quality
 *   ready            the main row's pnl_management_ready
 *   priceAgeSec      seconds since Jupiter's updatedAt for the base token, or null when unknown
 *   marketValue      calculateAssetAwareValue(…) with the market price, or null
 */
export function marketPnlNullReason(i = {}) {
  if (!i.enabled) return "disabled (marketPnlDisplayEnabled=false)";
  if (!i.solQuoted) return "pool is not SOL-quoted";
  if (!i.poolPriceInUse) return "pool price not in use for this reading";
  const pool = fin(i.poolPriceUsd);
  if (pool == null || pool <= 0) return "pool price unknown";
  const mkt = fin(i.marketPriceUsd);
  if (mkt == null || mkt <= 0) return "market price missing";
  if (i.priceBridged) return "price request failed — a remembered price was bridged";
  if (i.quality !== "valid" || i.ready !== true) return "valuation not verified";
  const age = fin(i.priceAgeSec);
  if (age == null) return "market price time unknown (no usable updatedAt)";
  if (age > MARKET_PRICE_MAX_AGE_SEC) return `market price not refreshed for ${Math.round(age)} s`;
  const gap = (mkt / pool - 1) * 100;
  if (!Number.isFinite(gap) || Math.abs(gap) > MARKET_VS_POOL_MAX_PCT) return `market price ${gap.toFixed(1)} % from the pool price (limit ±${MARKET_VS_POOL_MAX_PCT} %)`;
  const v = i.marketValue;
  if (!v || v.quality !== "valid") return "market valuation not valid";
  for (const k of ["pctSol", "pctUsd", "pnlSol", "pnlUsd", "balancesSol", "priceY"]) {
    if (fin(v[k]) == null) return `market valuation ${k} not finite`;
  }
  return null;
}

/** The row fields: all null unless marketPnlNullReason says they may be shown. */
export function marketPnlFields(i = {}) {
  if (marketPnlNullReason(i) != null) return nullMarketPnlFields();
  const v = i.marketValue;
  const pool = Number(i.poolPriceUsd);
  const mkt = Number(i.marketPriceUsd);
  const priceY = Number(v.priceY);
  const age = fin(i.priceAgeSec);
  return {
    pnl_market_pct: round(v.pctSol, 2),
    pnl_market_pct_usd: round(v.pctUsd, 2),
    pnl_market_sol: round(v.pnlSol, 6),
    pnl_market_true_usd: round(v.pnlUsd, 2),
    value_market_sol: round(v.balancesSol, 6),
    market_price_sol: priceY > 0 ? Number((mkt / priceY).toPrecision(8)) : null,
    market_vs_pool_pct: round((mkt / pool - 1) * 100, 2),
    market_price_age_sec: Math.max(0, Math.round(age)),
  };
}

/**
 * Whether the live path still trusts this row's reading at the time it is published: the valuation
 * marked it management-ready, and index.js did not mark it suspect afterwards (assessValuation sets
 * pnl_pct_suspicious on the row for a jump / rise-on-fall). A distrusted reading shows no market figure.
 */
function readingTrusted(p) {
  return p?.pnl_management_ready === true && p?.pnl_pct_suspicious !== true;
}

/** Pass-through into the dashboard-report doc row (absent, or a distrusted reading → null). */
export function reportMarketPnlFields(p) {
  const out = {};
  const ok = readingTrusted(p);
  for (const k of MARKET_PNL_FIELDS) out[k] = ok ? fin(p?.[k]) : null;
  return out;
}

/** Pass-through into the dashboard tick (always present, null when unknown, so a reading that has
 *  no market figure clears the previous one on the card). Dropped with everything else in the
 *  tick's minimal strip tier. */
export function tickMarketPnlFields(p) {
  const out = {};
  const ok = readingTrusted(p);
  for (const k of TICK_MARKET_PNL_FIELDS) out[k] = ok ? fin(p?.[k]) : null;
  return out;
}
