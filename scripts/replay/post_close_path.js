/**
 * scripts/replay/post_close_path.js — reader helper for the post-close pool tracker's capture
 * (post-close-track.js → tables post_close_follows / post_close_ticks, or the json backend's
 * post-close-follows.jsonl / post-close-ticks.jsonl). Pure: no .env, no DB, no network, no
 * caller in the bot. For later exit-rule grading.
 *
 *   import { postClosePath } from "./scripts/replay/post_close_path.js";
 *   const p = postClosePath(followRow, poolTickRows, { exitBin: lastPollerBinFromPriceTicks });
 *
 * Reading rule: post_close_ticks are DEDUPED (a row equal to the pool's last stored row is not
 * stored for up to 5 minutes), so the series is a STEP FUNCTION — the value at time t is the last
 * row at or before t. A value is reported for an offset only when that row is no older than
 * `maxStaleMin` (default 10: 5-min heartbeat + polls that failed or were rate-limited) and lies
 * inside the follow window.
 *
 * Reference ("exit") point, in this order: opts.exitBin, follow.exit_bin (the position's last
 * poller bin at or before closed_at, when the tick table had it), else the first seen post-close
 * row (`ref.source` = "first_row" — up to one poll after the close). The reference price is the
 * first seen row's price moved by the bin difference ((1 + binStep/1e4)^(refBin − row bin)), or
 * opts.exitPrice when given.
 */
export const PATH_OFFSETS_MIN = Object.freeze([30, 60, 180, 360]);

const num = (v) => (v == null || v === "" ? null : Number.isFinite(Number(v)) ? Number(v) : null);
const msOf = (v) => (v instanceof Date ? v.getTime() : typeof v === "number" ? v : Date.parse(v));

/**
 * @param follow  { position_address, pool_address, closed_at, exit_bin?, followed_until? }
 * @param ticks   post_close_ticks rows of that pool (any order; other pools are ignored)
 * @returns { position, pool, closed_at, ref: { bin, price, source }, path: [{ at, minutes, bin, bin_delta, price, price_ratio }],
 *            at_offsets: { "30": { at, minutes, bin_delta, price_ratio, stale_min } | null, … },
 *            max_bins_up, max_bins_down, max_price_ratio, min_price_ratio, rows, seen_rows }
 */
export function postClosePath(follow, ticks, { exitBin = null, exitPrice = null, offsetsMin = PATH_OFFSETS_MIN, maxStaleMin = 10 } = {}) {
  const closedMs = msOf(follow?.closed_at);
  const pool = follow?.pool_address ?? null;
  const untilMs = Number.isFinite(msOf(follow?.followed_until)) ? msOf(follow.followed_until) : Infinity;
  const empty = { position: follow?.position_address ?? null, pool, closed_at: follow?.closed_at ?? null, ref: { bin: null, price: null, source: null }, path: [], at_offsets: Object.fromEntries(offsetsMin.map((m) => [String(m), null])), max_bins_up: null, max_bins_down: null, max_price_ratio: null, min_price_ratio: null, rows: 0, seen_rows: 0 };
  if (!Number.isFinite(closedMs) || !pool) return empty;

  const rows = (Array.isArray(ticks) ? ticks : [])
    .filter((r) => r && (r.pool_address == null || r.pool_address === pool))
    .map((r) => ({ ...r, ms: msOf(r.at) }))
    .filter((r) => Number.isFinite(r.ms) && r.ms >= closedMs && r.ms <= untilMs)
    .sort((a, b) => a.ms - b.ms);
  const seen = rows.filter((r) => r.seen !== false);
  const first = seen.find((r) => num(r.active_bin) != null || num(r.price) != null) || null;

  let refBin = num(exitBin) ?? num(follow?.exit_bin);
  let source = refBin != null ? (num(exitBin) != null ? "option" : "follow") : null;
  if (refBin == null && first && num(first.active_bin) != null) { refBin = num(first.active_bin); source = "first_row"; }
  let refPrice = num(exitPrice);
  if (refPrice == null && first && num(first.price) != null) {
    const step = num(first.bin_step);
    const b = num(first.active_bin);
    refPrice = refBin != null && b != null && step != null && step > 0 ? num(first.price) * Math.pow(1 + step / 1e4, refBin - b) : num(first.price);
  }

  const point = (r) => {
    const bin = num(r.active_bin);
    const price = num(r.price);
    return {
      at: new Date(r.ms).toISOString(), minutes: (r.ms - closedMs) / 60_000, bin, bin_delta: bin != null && refBin != null ? bin - refBin : null,
      price, price_ratio: price != null && refPrice != null && refPrice > 0 ? price / refPrice : null,
    };
  };
  const path = seen.map(point);

  const at_offsets = {};
  for (const m of offsetsMin) {
    const target = closedMs + m * 60_000;
    let last = null;
    if (target <= untilMs) for (const r of rows) { if (r.ms <= target) last = r; else break; }
    at_offsets[String(m)] = last && last.seen !== false && target - last.ms <= maxStaleMin * 60_000
      ? { ...point(last), stale_min: (target - last.ms) / 60_000 }
      : null;
  }
  const deltas = path.map((p) => p.bin_delta).filter((v) => v != null);
  const ratios = path.map((p) => p.price_ratio).filter((v) => v != null);
  return {
    position: follow?.position_address ?? null, pool, closed_at: new Date(closedMs).toISOString(),
    ref: { bin: refBin, price: refPrice, source },
    path, at_offsets,
    max_bins_up: deltas.length ? Math.max(...deltas) : null,
    max_bins_down: deltas.length ? Math.min(...deltas) : null,
    max_price_ratio: ratios.length ? Math.max(...ratios) : null,
    min_price_ratio: ratios.length ? Math.min(...ratios) : null,
    rows: rows.length, seen_rows: seen.length,
  };
}
