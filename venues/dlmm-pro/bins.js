// Ticks, prices and 1 % price steps ("bins") of a DLMM Pro position. Pure, no imports.
//
// Rules that count bins were written for bin step 100, so a Pro position is shown to them in 1 %
// steps. The steps blur the range's edges: whether a position is in range, and on which side it
// is out, always comes from the native prices (`side`), never from comparing bin numbers.

export const PRO_BIN_STEP = 100;
const MIN_TICK = -443636;
const MAX_TICK = 443636;
const LN_TICK = Math.log(1.0001);
// Doubles carry a power of 1.01 to about 1e-13; a price this close under a step is on it.
const EDGE = 1e-11;

const ok = (p) => Number.isFinite(p) && p > 0;

function floorLog(value, base) {
  if (!ok(value)) return null;
  let n = Math.floor(Math.log(value) / Math.log(base));
  while (Math.pow(base, n + 1) <= value * (1 + EDGE)) n++;
  while (Math.pow(base, n) > value * (1 + EDGE)) n--;
  return n;
}

/** floor(ln(price) / ln(1.01)); null for a price that is not > 0. */
export const priceBin = (price) => floorLog(price, 1.01);
export const binPrice = (bin) => Math.pow(1.01, bin);

/** Last 1 % step that holds a price under `price` (the top of a range is exclusive). */
export function topBin(price) {
  const n = priceBin(price);
  return n === null ? null : Math.pow(1.01, n) >= price * (1 - EDGE) ? n - 1 : n;
}

/** Price in whole token Y per whole token X. */
export const tickToPrice = (tick, decimalsX, decimalsY) => Math.pow(1.0001, tick) * 10 ** (decimalsX - decimalsY);
export const priceToTick = (price, decimalsX, decimalsY) => floorLog(price * 10 ** (decimalsY - decimalsX), 1.0001);
export function sqrtPriceToPrice(sqrtPrice, decimalsX, decimalsY) {
  const s = Number(BigInt(sqrtPrice)) / 2 ** 64;
  return s * s * 10 ** (decimalsX - decimalsY);
}

/**
 * in | above | below | gap, for ranges [[low, high), …] and a price of the same type (number or
 * bigint). `gap` = between two ranges: out of range, but on no side.
 */
export function sideOf(ranges, price) {
  if (!ranges.length) return null;
  if (ranges.some(([lo, hi]) => price >= lo && price < hi)) return "in";
  if (ranges.every(([lo]) => price < lo)) return "below";
  if (ranges.every(([, hi]) => price >= hi)) return "above";
  return "gap";
}

/**
 * ranges: [{ lower_price, upper_price }] (upper exclusive), price: number, both whole Y per whole X.
 * → { lower_bin, upper_bin (inclusive), active_bin, bin_step, in_range, side, bins_outside } or
 * null without a usable price or range. bins_outside is ≥ 1 above / below even when the 1 % steps
 * of price and edge coincide, and 0 in range and in a gap. `side` may be passed when the caller
 * compared exact sqrt prices.
 */
export function rangeView(ranges, price, { side = null } = {}) {
  if (!ok(price) || !ranges?.length || ranges.some((r) => !ok(r.lower_price) || !(r.upper_price > r.lower_price))) return null;
  const lower_bin = priceBin(Math.min(...ranges.map((r) => r.lower_price)));
  const upper_bin = Math.max(lower_bin, topBin(Math.max(...ranges.map((r) => r.upper_price))));
  const active_bin = priceBin(price);
  const where = side ?? sideOf(ranges.map((r) => [r.lower_price, r.upper_price]), price);
  return {
    lower_bin, upper_bin, active_bin, bin_step: PRO_BIN_STEP,
    in_range: where === "in",
    side: where,
    bins_outside: where === "above" ? Math.max(1, active_bin - upper_bin) : where === "below" ? Math.max(1, lower_bin - active_bin) : 0,
  };
}

/**
 * Native ticks of a one-range entry given in 1 % steps. Without steps above, the range ends at the
 * highest usable tick at or under the price, so it takes token Y only. At tick spacing 256 a tick
 * is 2.6 %: the widths are rounded to it, at least one spacing each.
 */
export function rangeForBins({ tick, tickSpacing, binsBelow, binsAbove = 0 }) {
  const perBin = Math.log(1.01) / LN_TICK;
  const floor = (t) => Math.floor(t / tickSpacing) * tickSpacing;
  const steps = (bins) => Math.max(1, Math.round((bins * perBin) / tickSpacing)) * tickSpacing;
  const base = floor(tick);
  const lower = base - steps(binsBelow);
  const upper = binsAbove > 0 ? base + Math.max(tickSpacing, steps(binsAbove)) : base;
  return {
    lower_tick: Math.max(lower, Math.ceil(MIN_TICK / tickSpacing) * tickSpacing),
    upper_tick: Math.min(upper, floor(MAX_TICK)),
  };
}
