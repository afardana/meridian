/**
 * What past re-centres did, for the harvest question (straddle-decision.js, key `past_recentres`).
 * Pure leaf: reads the performance records it is given; no request, no model call.
 *
 * A re-centre here = a record with straddle_count 1 (only the bot's in-place straddle counts one)
 * and no rebalance_count, so one record is one re-centre.
 * gain_pct = what it added against cashing out at that harvest, in percent of those proceeds:
 *   (100 × pnl_sol_net / amount_sol − before) / (1 + before / 100)
 * lowest_pnl_pct is the record's mae_pnl_pct: the low of the WHOLE position, before and after.
 */
export const RECENTRE_WINDOW_DAYS = 90;
export const RECENTRE_SAME_POOL_MAX = 3;
export const RECENTRE_SAME_POOL_NOTE = "Same-pool results did not predict the next one (36 pairs); weigh `all` first.";

const fin = (v) => (v == null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));
const round = (v, d = 1) => (v == null ? null : Math.round(v * 10 ** d) / 10 ** d);
const list = (v) => (Array.isArray(v) ? v : []);

/** One record as a past re-centre, or null when it is not one or its figures are incomplete. */
export function recentreOf(rec) {
  if (Number(rec?.straddle_count) !== 1 || Number(rec.rebalance_count || 0) !== 0) return null;
  // The decision that was carried out, else the last harvest at which the trend rule could straddle.
  const decision = list(rec.straddle_decision).findLast((e) => e?.executed === true && e.action === "straddle" && fin(e.pnl_pct_at_decision) != null);
  const gate = decision ? null : list(rec.straddle_gate_events).findLast((e) => e?.eligible === true && e.enforce !== false && fin(e.harvest_pnl_pct) != null);
  const before = fin(decision ? decision.pnl_pct_at_decision : gate?.harvest_pnl_pct);
  const at = Date.parse((decision ?? gate)?.at ?? "");
  const closed = Date.parse(rec.recorded_at ?? "");
  const net = fin(rec.pnl_sol_net), amount = fin(rec.amount_sol);
  if (before == null || !(before > -100) || net == null || !(amount > 0) || !Number.isFinite(at) || !Number.isFinite(closed)) return null;
  return {
    pool: rec.pool, closed,
    below: fin(rec.bin_range?.bins_below) ?? fin(decision?.bins_below),
    above: fin(rec.bin_range?.bins_above) ?? fin(decision?.bins_above),
    before,
    gain: ((100 * net) / amount - before) / (1 + before / 100),
    min: Math.max(0, Math.round((closed - at) / 60_000)),
    lowest: fin(rec.mae_pnl_pct),
    held: rec.was_held === true,
  };
}

/**
 * `records` = the performance records, or a function returning them. → { all, same_pool_n,
 * same_pool, note } ( only `all` when this pool has none ), or null = not available. Never throws.
 */
export function pastRecentres(records, { pool = null, now = Date.now() } = {}) {
  try {
    const since = now - RECENTRE_WINDOW_DAYS * 86_400_000;
    const rows = list(typeof records === "function" ? records() : records)
      .map(recentreOf).filter((r) => r && r.closed >= since);
    if (!rows.length) return null;
    const gains = rows.map((r) => r.gain).sort((a, b) => a - b);
    const mid = gains.length >> 1;
    const all = {
      n: rows.length,
      gained: gains.filter((g) => g > 0).length,
      median_pct: round(gains.length % 2 ? gains[mid] : (gains[mid - 1] + gains[mid]) / 2),
      mean_pct: round(gains.reduce((s, g) => s + g, 0) / gains.length),
      lost_10_or_more: gains.filter((g) => g <= -10).length,
      held_included: rows.filter((r) => r.held).length,
    };
    const same = pool ? rows.filter((r) => r.pool === pool).sort((a, b) => b.closed - a.closed) : [];
    if (!same.length) return { all };
    return {
      all,
      same_pool_n: same.length,
      same_pool: same.slice(0, RECENTRE_SAME_POOL_MAX).map((r) => ({
        h_ago: Math.max(0, Math.round((now - r.closed) / 3_600_000)), below: r.below, above: r.above,
        pnl_before: round(r.before), gain_pct: round(r.gain), min: r.min, lowest_pnl_pct: round(r.lowest), held: r.held,
      })),
      note: RECENTRE_SAME_POOL_NOTE,
    };
  } catch {
    return null;
  }
}
