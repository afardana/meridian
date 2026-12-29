/**
 * Flexible straddle range (2026-12-27): `bins_below` SOL bins and `bins_above` token bins around the
 * active bin, instead of the SDK's balanced builder, which always re-uses the account's own width
 * split in half. Pure: no I/O, no config import. Used by straddle-decision.js (bounds of the model's
 * answer) and tools/dlmm.js (the in-place straddle).
 *
 * What the SDK (@meteora-ag/dlmm 1.9.14, dist/index.mjs) allows:
 *  - `BalancedStrategyBuilder` (l. 15690) derives the two sides from the account's width; it takes no
 *    explicit range. But `simulateRebalancePositionWithStrategy(rebalancePosition, builder)`
 *    (l. 21806) accepts ANY object with buildRebalanceStrategyParameters(), and a deposit is just
 *    { minDeltaId, maxDeltaId, x0, y0, deltaX, deltaY } relative to the active bin. The SDK's own
 *    buildLiquidityStrategyParameters (l. 13942) computes x0 / y0 for unequal sides.
 *  - The account is resized by the same RebalanceLiquidity instruction (shrinkMode ShrinkBoth). Its
 *    size is max(width, DEFAULT_BIN_PER_POSITION = 70) bins (l. 13236), so a range of ≤ 70 bins
 *    needs no reallocation on an account of ≤ 70 bins, and a wider account shrinks to 70 and hands
 *    the difference in rent back to the wallet (shrinkRentRefundSol). Past 70 (only with
 *    harvestStraddleLlmMaxBins over 70, 2026-12-28) the account grows and the wallet pays rent for
 *    it (growthRentSol), refunded at the close; bounds and measurements in wide-range.js.
 *  - A new bin array costs ◎0.0714 that is not refunded (BIN_ARRAY_FEE); clipToBinArrays keeps the
 *    range inside the arrays that exist.
 * Verified by simulation on 2026-12-27, not by a landed transaction (30 runs of
 * scripts/research/straddle-range-probe.mjs): −34/+34 … −5/+14 and −63/+5 on two 70-bin accounts and
 * one of 122 bins; the account had exactly the chosen range afterwards; 398k–812k compute units
 * (the balanced builder on the 122-bin account: 955k).
 */

import { WIDE_RANGE } from "./wide-range.js";

/** Limits the code never exceeds, whatever a model or a config key says. */
export const STRADDLE_RANGE_HARD = Object.freeze({
  minSide: 5,          // fewer bins on a side is a one-sided ladder in practice
  minTotal: 20,        // bins incl. the active one; narrower leaves the range within minutes
  maxTotal: WIDE_RANGE.straddleMaxTotal, // only reached when the operator raises harvestStraddleLlmMaxBins; over 70 the account grows and closes in several transactions
  maxOwnWidth: WIDE_RANGE.straddleAccountMax, // of the ACCOUNT: 70 + MAX_RESIZE_LENGTH (91), the most the program resizes in one instruction
  maxBaseShare: 0.8,   // the cap the fixed ratio has always had (straddlePositionInPlace)
  minConvertSol: 0.06, // stage B refuses under ◎0.05; a little above it
});

/** Defaults of the operator keys (user-config.json only). 69 = the repo's one-account range. */
export const STRADDLE_RANGE_DEFAULTS = Object.freeze({ minSide: 5, minTotal: 20, maxTotal: 69 });

/**
 * Rent (SOL) a simulated rebalance hands back because the account shrinks, else 0. It arrives in the
 * wallet with the withdrawn SOL but was never position value: it must not be spent on the purchase.
 */
export function shrinkRentRefundSol(resp) {
  const lamports = Number(resp?.simulationResult?.rentalCostLamports?.toString?.() ?? 0);
  return lamports < 0 ? -lamports / 1e9 : 0;
}

/**
 * Rent (SOL) the wallet pays because a simulated rebalance grows the account, else 0. It is missing
 * from the wallet next to the withdrawn SOL but is not a loss of proceeds.
 */
export function growthRentSol(resp) {
  const lamports = Number(resp?.simulationResult?.rentalCostLamports?.toString?.() ?? 0);
  return lamports > 0 ? lamports / 1e9 : 0;
}

const BIN_ARRAY_SIZE = 70; // MAX_BIN_PER_ARRAY
const POSITION_MAX_LENGTH = 1400;

/** The limits in force: operator keys, never past STRADDLE_RANGE_HARD; junk → default. */
export function straddleRangeLimits(cfg = {}) {
  const H = STRADDLE_RANGE_HARD;
  const D = STRADDLE_RANGE_DEFAULTS;
  const int = (raw, lo, hi, dflt) => {
    const v = raw == null || raw === "" || typeof raw === "boolean" ? NaN : Number(raw);
    return Number.isInteger(v) ? Math.min(hi, Math.max(lo, v)) : dflt;
  };
  const maxTotal = int(cfg.harvestStraddleLlmMaxBins, H.minTotal, H.maxTotal, D.maxTotal);
  const minTotal = int(cfg.harvestStraddleLlmMinBins, H.minTotal, maxTotal, Math.min(D.minTotal, maxTotal));
  const minSide = int(cfg.harvestStraddleLlmMinSideBins, H.minSide, Math.floor((minTotal - 1) / 2), D.minSide);
  return { minSide, minTotal, maxTotal, maxBaseShare: H.maxBaseShare, minConvertSol: H.minConvertSol };
}

/**
 * Share of the proceeds to convert to base so that every bin of the range holds the same liquidity.
 *
 * A spot deposit puts y0 SOL into each of the below + 1 bins at and under the price (the active bin
 * takes SOL only, favorXInActiveBin=false) and x0 / p_i base into each bin i above it, where p_i is
 * that bin's own price (SDK getAmountInBinsAskSide). Equal liquidity is x0 = y0 = L. The base is
 * bought at the active price p, so bin i costs L·p / p_i = L·(1+s)^-i. With
 * A = Σ_{i=1..above} (1+s)^-i = (1 − (1+s)^-above) / s, the base share is A / (A + below + 1).
 * Fees and impact of the purchase are not in it: the token side ends up lighter by that percent.
 */
export function straddleBaseShare(below, above, binStep) {
  const b = Number(below), a = Number(above), s = Number(binStep) / 1e4;
  if (!(b >= 0) || !(a >= 0) || !(s > 0)) return null;
  const A = (1 - Math.pow(1 + s, -a)) / s;
  return A / (A + b + 1);
}

/**
 * The model's range brought inside the limits. Clamped, not refused: an answer slightly outside keeps
 * its direction and skew (the part that carries the judgment), while refusing would throw both away
 * for a rounding matter. Anything that is not a pair of plain non-negative integers of a plausible
 * size is not a range at all → ok:false (the caller lets the trend rule decide).
 * `limits` may carry minBelow / maxBelow / minAbove / maxAbove (runup-entry.js); without them both sides share minSide.
 * → { ok, below, above, total, share, changed: [reasons] } | { ok:false, reason }
 */
export function clampStraddleRange({ below, above, binStep, proceedsSol = null, limits = straddleRangeLimits() }) {
  for (const [k, v] of [["bins_below", below], ["bins_above", above]]) {
    if (typeof v !== "number" || !Number.isInteger(v)) return { ok: false, reason: `${k} is not an integer` };
    if (v < 0 || v > POSITION_MAX_LENGTH) return { ok: false, reason: `${k} ${v} is out of any range` };
  }
  if (!(Number(binStep) > 0)) return { ok: false, reason: "bin step unknown" };
  const { minSide, minTotal, maxTotal, maxBaseShare, minConvertSol } = limits;
  const { minBelow = minSide, maxBelow = Infinity, minAbove = minSide, maxAbove = Infinity } = limits;
  const changed = [];
  let b = below, a = above;
  if (b < minBelow) { b = minBelow; changed.push(`below raised to ${minBelow}`); }
  if (b > maxBelow) { b = maxBelow; changed.push(`below lowered to ${maxBelow}`); }
  if (a < minAbove) { a = minAbove; changed.push(`above raised to ${minAbove}`); }
  if (a > maxAbove) { a = maxAbove; changed.push(`above lowered to ${maxAbove}`); }
  const scaleTo = (total) => {
    const sides = total - 1; // the active bin is the last one
    b = Math.min(sides - minAbove, maxBelow, Math.max(minBelow, Math.round((sides * b) / (b + a))));
    a = sides - b;
  };
  if (b + a + 1 < minTotal) { scaleTo(minTotal); changed.push(`widened to ${minTotal} bins`); }
  if (b + a + 1 > maxTotal) { scaleTo(maxTotal); changed.push(`narrowed to ${maxTotal} bins`); }
  if (straddleBaseShare(b, a, binStep) > maxBaseShare) {
    while (a > minAbove && straddleBaseShare(b, a, binStep) > maxBaseShare) { a--; b++; }
    changed.push(`base share capped at ${Math.round(maxBaseShare * 100)}%`);
  }
  const proceeds = Number(proceedsSol);
  if (proceedsSol != null && Number.isFinite(proceeds)) {
    const enough = () => straddleBaseShare(b, a, binStep) * proceeds >= minConvertSol;
    if (!enough()) {
      while (b > minBelow && !enough() && straddleBaseShare(b - 1, a + 1, binStep) <= maxBaseShare) { b--; a++; }
      if (!enough()) return { ok: false, reason: `proceeds ◎${proceeds.toFixed(3)} too small to split` };
      changed.push(`above raised so that at least ◎${minConvertSol} is converted`);
    }
  }
  return { ok: true, below: b, above: a, total: b + a + 1, share: straddleBaseShare(b, a, binStep), changed };
}

export const binArrayIndexOf = (binId) => Math.floor(Number(binId) / BIN_ARRAY_SIZE);

/** Bin-array indexes a range touches. */
export function binArraysOf(lower, upper) {
  const out = [];
  for (let i = binArrayIndexOf(lower); i <= binArrayIndexOf(upper); i++) out.push(i);
  return out;
}

/**
 * The part of [active − below, active + above] that lies in existing bin arrays, connected to the
 * active bin. `exists(index)` → boolean. → { below, above, clipped } or null when the active bin's
 * own array does not exist.
 */
export function clipToBinArrays({ activeId, below, above, exists }) {
  const active = Number(activeId);
  const home = binArrayIndexOf(active);
  if (!exists(home)) return null;
  let lo = active - below, hi = active + above;
  for (let i = home - 1; i >= binArrayIndexOf(lo); i--) {
    if (!exists(i)) { lo = (i + 1) * BIN_ARRAY_SIZE; break; }
  }
  for (let i = home + 1; i <= binArrayIndexOf(hi); i++) {
    if (!exists(i)) { hi = i * BIN_ARRAY_SIZE - 1; break; }
  }
  const out = { below: active - lo, above: hi - active };
  return { ...out, clipped: out.below !== below || out.above !== above };
}

/**
 * An SDK rebalance strategy for an explicit range: withdraw everything, re-deposit the kept part of
 * both legs (plus the top-ups) as spot over [active − below, active + above]. Mirrors
 * BalancedStrategyBuilder.buildRebalanceStrategyParameters apart from the two deltas; with the
 * balanced deltas it returns the same parameters (tested against the SDK). `sdk` = the SDK module.
 */
export function explicitRangeStrategy({ sdk, BN, activeId, binStep, positionData, below, above, topUpX, topUpY, xWithdrawBps, yWithdrawBps, strategyType }) {
  const MAX = new BN(10000);
  const cap = (v) => BN.min(MAX, BN.max(new BN(0), new BN(v)));
  const kept = (amount, fee, bps) => new BN(amount).add(new BN(fee)).mul(MAX.sub(cap(bps))).div(MAX);
  const minDeltaId = new BN(below).neg();
  const maxDeltaId = new BN(above);
  return {
    buildRebalanceStrategyParameters() {
      const p = sdk.buildLiquidityStrategyParameters(
        new BN(topUpX).add(kept(positionData.totalXAmount, positionData.feeX, xWithdrawBps)),
        new BN(topUpY).add(kept(positionData.totalYAmount, positionData.feeY, yWithdrawBps)),
        minDeltaId, maxDeltaId, new BN(binStep), false, new BN(activeId),
        sdk.getLiquidityStrategyParameterBuilder(strategyType),
      );
      return {
        shouldClaimFee: true,
        shouldClaimReward: true,
        deposits: [{ minDeltaId, maxDeltaId, x0: p.x0, y0: p.y0, deltaX: p.deltaX, deltaY: p.deltaY, favorXInActiveBin: false }],
        withdraws: [{ minBinId: new BN(positionData.lowerBinId), maxBinId: new BN(positionData.upperBinId), bps: MAX }],
      };
    },
  };
}

/**
 * simulateRebalancePositionWithBalancedStrategy for an explicit range: same response shape, so the
 * callers' send, flow booking and stage-A classification read it unchanged. Read-only.
 */
export async function simulateExplicitRange({ sdk, BN, pool, positionAddress, positionData, range, topUpX = 0, topUpY = 0, xWithdrawBps = 0, yWithdrawBps = 0, strategyType = 0 }) {
  const rebalancePosition = await sdk.RebalancePosition.create({
    program: pool.program, positionAddress, positionData, shouldClaimFee: true, shouldClaimReward: true, pairAddress: pool.pubkey,
  });
  const strategy = explicitRangeStrategy({
    sdk, BN, activeId: rebalancePosition.lbPair.activeId, binStep: rebalancePosition.lbPair.binStep, positionData,
    below: range.below, above: range.above, topUpX, topUpY, xWithdrawBps, yWithdrawBps, strategyType,
  });
  return pool.simulateRebalancePositionWithStrategy(rebalancePosition, strategy);
}

/** Which bin arrays of a simulated range exist, by index (from the SDK's quote in the response). */
export function binArrayExists({ sdk, BN, pool, resp }) {
  const known = resp?.binArrayExistence;
  return (index) => {
    if (!known) return false;
    const [key] = sdk.deriveBinArray(pool.pubkey, new BN(index), pool.program.programId);
    return known.has(key.toBase58());
  };
}
