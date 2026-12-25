/**
 * scripts/replay/entry_context.js — what was knowable AT ENTRY, from candles that had already
 * closed. Pure: no .env, no DB, no network, no caller in the bot. Fixes in code, before any data is
 * cut, the bands and buckets of three registered experiments:
 *   docs/experiments/entry-distance-from-high.md   distanceFromHigh, highBand
 *   docs/experiments/shape-by-volume-trend.md      volumeTrend, shapeForTrend
 *   docs/experiments/wide-range-loose-stop.md      distanceFromHigh (width rule)
 *   docs/experiments/size-tiers-by-token-age.md    tokenTier, tierMultiplier
 * The numbers are pre-registered; do not tune them here.
 *
 * Candle: { t: epoch s of the candle's start, tf: length in s, o, h, l, c, v }. A candle counts only
 * when t + tf <= entry: the candle in progress at the entry contains the future.
 */
export const HOUR_S = 3600;
export const HIGH_LOOKBACK_H = 1000; // one GeckoTerminal hourly request (≈ 41 days)
export const NEAR_HIGH_PCT = -20;
export const PULLBACK_PCT = [-40, -55];
export const TREND_HOURS = 3;
export const TREND_DECLINING = [0.3, 0.8]; // [lo, hi)
export const PROVEN_AGE_H = 24;
export const TIER_NEW = 0.075; // midpoint of 5–10 %
export const TIER_PROVEN = 0.45; // midpoint of 30–60 %

const closedBefore = (candles, entryS) =>
  (candles || []).filter((k) => Number.isFinite(k?.t) && k.tf > 0 && k.t + k.tf <= entryS).sort((a, b) => a.t + a.tf - (b.t + b.tf));

/**
 * Entry price vs the highest high of the lookback, in % (≤ 0). Price = close of the last candle that
 * ended by the entry; pass hourly candles plus the 5-minute ones of the entry hour. null when no
 * candle ended within `maxStaleS` of the entry.
 */
export function distanceFromHigh(candles, entryS, { lookbackH = HIGH_LOOKBACK_H, maxStaleS = 2 * HOUR_S } = {}) {
  const ks = closedBefore(candles, entryS).filter((k) => k.t >= entryS - lookbackH * HOUR_S && k.h > 0 && k.c > 0);
  if (!ks.length) return null;
  const last = ks[ks.length - 1];
  if (entryS - (last.t + last.tf) > maxStaleS) return null;
  const high = Math.max(...ks.map((k) => k.h));
  return Math.min(0, (last.c / high - 1) * 100);
}

/** "near" (> −20) | "between" (−20 … −40) | "pullback" (−40 … −55) | "deep" (< −55) | null */
export function highBand(offHighPct) {
  if (offHighPct == null || !Number.isFinite(offHighPct)) return null;
  if (offHighPct > NEAR_HIGH_PCT) return "near";
  if (offHighPct > PULLBACK_PCT[0]) return "between";
  return offHighPct >= PULLBACK_PCT[1] ? "pullback" : "deep";
}

/**
 * Volume of the last 3 completed clock hours ÷ the 3 before. An hour without a candle had no trade
 * (volume 0). null when the pool's first candle is younger than the 6 hours, or the earlier volume is 0.
 */
export function volumeTrend(hourly, entryS, hours = TREND_HOURS) {
  const ks = closedBefore(hourly, entryS).filter((k) => k.tf === HOUR_S);
  if (!ks.length) return null;
  const end = Math.floor(entryS / HOUR_S) * HOUR_S;
  if (ks[0].t > end - 2 * hours * HOUR_S) return null;
  const vol = (from, to) => ks.reduce((s, k) => s + (k.t >= from && k.t < to ? Number(k.v) || 0 : 0), 0);
  const prior = vol(end - 2 * hours * HOUR_S, end - hours * HOUR_S);
  if (!(prior > 0)) return null;
  const ratio = vol(end - hours * HOUR_S, end) / prior;
  const bucket = ratio < TREND_DECLINING[0] ? "collapsed" : ratio < TREND_DECLINING[1] ? "declining" : "healthy";
  return { ratio, bucket };
}

/** Bid-ask only while volume is slowly declining; spot otherwise (unknown and collapsed included). */
export const shapeForTrend = (trend) => (trend?.bucket === "declining" ? "bid_ask" : "spot");

export function tokenTier(ageH) {
  if (ageH == null || !Number.isFinite(ageH) || ageH < 0) return null;
  return ageH > PROVEN_AGE_H ? "proven" : "new";
}
export const tierMultiplier = (tier) => (tier === "new" ? TIER_NEW / TIER_PROVEN : 1);
