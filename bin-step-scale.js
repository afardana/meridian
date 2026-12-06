// bin-step-scale.js — reads a pool's bin step from the first usable candidate.
//
// Until 2026-12-06 this module also scaled the in-range rug thresholds to bin step 100
// (2026-12-02). The rug and crash exit rules were removed on the operator's
// instruction ("please remove rug and crash rules for good", 2026-12-06); what is left is the
// reader state.js backfillTrackedBinStep uses to fill a tracked position's missing bin_step from
// a scan row (the held-reading guard, the thin-limit crossing check, the bounce / reading-guard
// shadows, the TVL-exit distress price leg, net-cost and the simulate tools read pos.bin_step).
//
// Leaf module: no project imports. Pure.

/**
 * First candidate that is a finite number > 0 (scan row's bin_step, then the tracked one), else
 * null. A clean numeric string ("20", "12.5") reads as its number; any other string is unknown.
 */
export function resolveBinStep(...candidates) {
  for (const c of candidates) {
    const n = typeof c === "number" ? c : typeof c === "string" && /^[0-9]+(\.[0-9]+)?$/.test(c) ? Number(c) : NaN;
    if (Number.isFinite(n) && n > 0) return n;
  }
  return null;
}
