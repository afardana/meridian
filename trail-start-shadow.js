/**
 * Higher trailing start, by pool fee tier — LOG ONLY (2026-12-30; docs/experiments/trail-start-high-fee.md, pass
 * rule registered before any capture).
 *
 * A trailing take-profit that starts at a higher peak but keeps the live drop can only differ where the live rule
 * closed a position whose confirmed peak had not reached that higher start: from the start on both sit at the same
 * threshold, and without a live trailing close neither closed. So ONE stamp at the live trailing close is the whole
 * capture. What holding on would have given is worked out afterwards, offline, on the pool's recorded path
 * (scripts/experiments/trail_start_sim.js on post_close_ticks); the bot follows nothing itself.
 *
 * The only write is `pos.trail_start_shadow`; no rule reads it (test-guarded). Leaf module: rule-mode.js, exit-family.js.
 */
import { modeFor } from "./rule-mode.js";
import { exitFamilyFromReason } from "./exit-family.js";

export const TRAIL_STARTS = Object.freeze([3, 4, 5]); // 4 is the registered primary
const SOL_MINT = "So11111111111111111111111111111111111111112";
const MAX_BINS = 260; // the widest range the bot opens is 250

export const trailStartShadowMode = (mgmt = {}) => modeFor("trailStartShadowMode", mgmt?.trailStartShadowMode);

const fin = (v) => (v == null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));
const round = (v, d) => (fin(v) == null ? null : Number(Number(v).toFixed(d)));

/**
 * What the position held: each bin's liquidity at that bin's own price (relative, ×1000, from the lowest bin up;
 * the row's own figures) and the SOL value of all of it at `value_bin`, the active bin of that scan (a confirming
 * re-read may have moved `active_bin` since). Null when the row does not carry it.
 */
function contents(row) {
  const bins = Array.isArray(row?.bins) ? row.bins : [];
  const value = Number(row?.liq_y_amount) + Number(row?.liq_x_amount) * Number(row?.price_active);
  const valueBin = Number(row?.lower_bin) + Math.round(Math.log(row?.price_active / row?.price_lower) / Math.log(1 + row?.bin_step / 1e4));
  if (!bins.length || bins.length > MAX_BINS || !(value > 0) || !Number.isInteger(valueBin)) return null;
  if (bins.some((x, i) => x.b !== bins[0].b + i || !(x.v >= 0))) return null;
  return { from_bin: bins[0].b, weights: bins.map((x) => Math.round(x.v * 1000)), value_sol: round(value, 6), value_bin: valueBin };
}

/**
 * The stamp for a live trailing close about to be sent.
 * o: { baseFeePct, stopPct (tightest live stop level), pctBaseSol (the capital the PnL % is on) }
 */
export function trailStartStamp(pos, row, o, mgmt = {}, nowMs = Date.now()) {
  const peak = fin(pos?.peak_pnl_pct), fire = fin(row?.pnl_pct);
  if (trailStartShadowMode(mgmt) === "off" || peak == null || fire == null) return null;
  const held = TRAIL_STARTS.filter((s) => peak < s);
  return {
    at: new Date(nowMs).toISOString(),
    base_fee_pct: o.baseFeePct ?? null,
    live_start_pct: fin(mgmt.trailingTriggerPct), drop_pct: fin(mgmt.trailingDropPct),
    peak_pct: round(peak, 2), fire_pct: round(fire, 2),
    held_starts: held, // the starts that had not begun: they would have held on
    ...(held.length ? {
      stop_pct: fin(o.stopPct), take_profit_pct: fin(mgmt.takeProfitPct),
      pct_base_sol: round(o.pctBaseSol, 6), active_bin: fin(row.active_bin), bin_step: fin(row.bin_step ?? pos.bin_step),
      contents: row.token_y_mint === SOL_MINT ? contents(row) : null,
    } : {}),
  };
}

export function trailStartLine(pair, s) {
  const what = s.held_starts.length ? `a start at ${s.held_starts.join(" / ")}% would have held on` : "every compared start would have closed here too";
  return `[TRAIL_START_SHADOW] ${pair}: trailing closes at ${s.fire_pct.toFixed(2)}% after a peak of ${s.peak_pct.toFixed(2)}% (start ${s.live_start_pct}%, pool fee ${s.base_fee_pct ?? "?"}%); ${what} (trailStartShadowMode=shadow)`;
}

/** Perf-record field; the key is absent unless the trailing rule closed the position (a failed close leaves a stamp behind). */
export function trailStartRecordFields(pos, closeReason) {
  const s = pos?.trail_start_shadow;
  return s && typeof s === "object" && exitFamilyFromReason(closeReason) === "trailing_tp" ? { trail_start_shadow: s } : {};
}
