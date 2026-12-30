/**
 * The base fee tier (%) of the pools the valuation read already decodes (2026-12-30). Leaf module, memory
 * only, no request: tools/pnl.js notes every decoded lbPair, stop-confirm-shadow.js reads the figure. It is
 * deliberately not a scan-row field: rows are serialised for the dashboard and for models.
 */
const MAX = 512;
const _fees = new Map(); // pool address → %

/** baseFactor × binStep × 10 × 10^powerFactor / 1e9, in percent (SDK getBaseFee); null when unreadable. */
export function baseFeePctOf(lbPair) {
  const p = lbPair?.parameters;
  const [factor, step, power] = [Number(p?.baseFactor), Number(lbPair?.binStep), Number(p?.baseFeePowerFactor ?? 0)];
  if (!(factor > 0) || !(step > 0) || !(power >= 0)) return null;
  return Number(((factor * step * 10 ** (power + 1)) / 1e7).toFixed(4));
}

export function notePoolBaseFee(pool, lbPair) {
  try {
    const pct = baseFeePctOf(lbPair);
    if (pct == null) return;
    if (!_fees.has(pool) && _fees.size >= MAX) _fees.delete(_fees.keys().next().value);
    _fees.set(pool, pct);
  } catch { /* record only */ }
}
export const poolBaseFeePct = (pool) => _fees.get(pool) ?? null;
