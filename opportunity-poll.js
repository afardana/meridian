/**
 * opportunity-poll.js — the opportunity poller's slot pre-check (efficiency review L2).
 * Leaf module (no imports).
 *
 * Before: every 45 s with no free slot the poller forced a full on-chain position read
 * (≈ 1,900 a day) that duplicated what the PnL poller had done seconds earlier. Now the read
 * accepts the position cache when it is younger than `maxAgeMs`; otherwise it is today's
 * forced read. The decision (slot free or not) is made on the same list either way.
 */

/** Cache age the pre-check accepts: at most two poll intervals, never more than 20 s (the PnL poller refreshes every ~5 s). */
export const OPPORTUNITY_POSITION_CACHE_MAX_MS = 20_000;

export function opportunityPositionMaxAgeMs(pollMs) {
  const two = 2 * Number(pollMs);
  return Number.isFinite(two) && two > 0 ? Math.min(two, OPPORTUNITY_POSITION_CACHE_MAX_MS) : OPPORTUNITY_POSITION_CACHE_MAX_MS;
}

/**
 * @returns {Promise<{ positions: object|null, hasSlot: boolean }>} hasSlot false on a failed read.
 */
export async function readSlotState({ getPositions, countTowardCap, maxPositions, maxAgeMs }) {
  const positions = await getPositions({ force: true, silent: true, maxAgeMs }).catch(() => null);
  // A failed read answers { positions: [], error } (it does not throw): an empty list from it is
  // not a free slot (2026-12-21).
  if (!positions || positions.error || !Array.isArray(positions.positions)) return { positions: null, hasSlot: false };
  return { positions, hasSlot: countTowardCap(positions.positions) < maxPositions };
}
