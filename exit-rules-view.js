/**
 * What every exit rule means for one open position right now, for the dashboard (2026-12-31).
 * DISPLAY ONLY: report.js puts the result on the dashboard-report row as `exit_rules`; it is not on the scan
 * row, so no rule, prompt or tool result reads it. Contract: meridian-dashboard docs/plans/exit-rules-contract.md.
 *
 * The truth is updatePnlAndCheckExits (state.js) and the rules outside it: TVL exit, thin-pool hold limit, take
 * profit on HOLD, flow guard. This module asks their own config readers and predicates and decides nothing.
 * test/exit-rules-view.test.js compares it with the real evaluator on random positions: a change of a rule's
 * condition or order there must be mirrored here.
 *
 * Pure: writes nothing to its inputs, logs nothing, makes no request.
 */
import {
  evaluateYoungStop, evaluateTrailingTakeProfit, isRangeHarvestProfitExitSuppressed, lowYieldAdoptGraceMinutes,
  pendingFlowFor, profitGraceStopLossMode, readsWorthlessWithValue,
  DEFAULT_YOUNG_STOP_PCT, DEFAULT_YOUNG_STOP_MAX_AGE_HOURS, DEFAULT_SURGE_DECAY_MIN_AGE_MINUTES, DEFAULT_TOXIC_CONVERSION_MAX_AGE_MINUTES,
  DEFAULT_ROUNDTRIP_MIN_PNL_PCT, DEFAULT_ROUNDTRIP_FROZEN_TICKS, DEFAULT_ROUNDTRIP_EPSILON_PCT, DEFAULT_ROUNDTRIP_MIN_BINS_ABOVE,
} from "./state.js";
import { graceWindow } from "./grace-release-shadow.js";
import { firstEntryProbationConfig } from "./first-entry-probation.js";
import { graceBackstopConfig, effectiveGraceBackstopPct } from "./grace-backstop.js";
import { maxHoldConfig } from "./max-hold.js";
import { lowYieldGuardConfig, claimQuietMinutesAgo, LOW_YIELD_STREAK_GAP_MS } from "./low-yield-guard.js";
import { tvlFloorExitConfig, TVL_FLOOR_MAX_GAP_MS } from "./tvl-floor-exit.js";
import { tvlFloorDistressConfig } from "./tvl-floor-distress.js";
import { tvlFloorLiquidityConfig } from "./tvl-floor-liquidity.js";
import { holdThinLimitConfig, holdThinLimitReading, holdThinLimitPnl, thinPoolEntry, youngTokenExemptionInEffect, isValidYoungTokenHours } from "./hold-thin-limit.js";
import { holdTakeProfitConfig, holdTakeProfitReading } from "./hold-take-profit.js";
import { flowGuardMode, flowGuardSummary, storedFlowGuardParams } from "./flow-guard.js";
import { handsOffUntil } from "./hands-off.js";

export const EXIT_RULE_IDS = Object.freeze([
  "young_stop", "first_entry_probation", "stop_loss", "grace_backstop", "trailing", "take_profit", "harvest",
  "pumped_above", "unfilled_above", "oor_below", "oor_above", "low_yield", "max_hold", "surge_decay", "toxic_conversion",
  "tvl_exit", "hold_limit", "hold_take_profit", "flow_guard",
]);

const UNITS = { pnl_pct: "pct", minutes_out_of_range: "min", bins_above: "bins", fee_yield_24h: "pct_day", pool_tvl_usd: "usd", age_min: "min" };
/** Finite number or null: a missing value never becomes 0. */
const num = (v) => (v == null || v === "" || typeof v === "boolean" || !Number.isFinite(Number(v)) ? null : Number(v));
const msOf = (v) => (v == null ? null : num(new Date(v).getTime()));
const iso = (ms) => (ms == null || !(Math.abs(ms) <= 8.64e15) ? null : new Date(ms).toISOString());
const minutesSince = (v, nowMs) => { const t = msOf(v); return t == null ? null : (nowMs - t) / 60_000; };
const floorOf = (v) => (v == null ? null : Math.floor(v));

const OFF = ["off"];
const SHADOW = ["shadow"];
const ACTIVE = ["active"];
const COUNTING = ["counting"];
const na = (why) => ["na", why];
const waiting = (why, until = null) => ["waiting", why, until];
const paused = (why, until = null) => ["paused", why, until];

/** → { v, at, rules } or null for a position the bot does not track (or no longer has open): no rule runs there. */
export function exitRulesView(p, tracked, mgmt = {}, nowMs = Date.now()) {
  if (!p || !tracked || tracked.closed) return null;
  const pos = tracked;
  const rules = [];
  // The first state that applies; `active` when none does.
  const add = (id, metric, dir, now, trigger, states, extra = {}) => {
    const [state, why = null, until = null] = states.find(Boolean) ?? ACTIVE;
    rules.push({ id, state, metric, dir, now: num(now), trigger: num(trigger), unit: metric ? UNITS[metric] : null, why, until, extra });
  };

  // ── What the rules read ────────────────────────────────────────────────
  const pnl = num(p.pnl_pct);
  const effPnl = p.effective_pnl_pct != null ? num(p.effective_pnl_pct) : pnl; // stop loss, backstop, take profit
  const active = num(p.active_bin), lower = num(p.lower_bin), upper = num(p.upper_bin);
  const isAbove = active != null && upper != null ? active > upper : null;
  const isBelow = active != null && lower != null ? active < lower : null;
  const binsAbove = isAbove == null ? null : Math.max(0, active - upper);
  const sinceDeploy = minutesSince(pos.deployed_at, nowMs);
  const rowAge = num(p.age_minutes);

  // ── What holds the evaluator back ──────────────────────────────────────
  const closing = pos.close_in_progress ? paused("close_in_progress") : null;
  const held = pos.hold_mode === true;
  const unready = p.pnl_management_ready === false || (p.pnl_basis != null && p.pnl_basis !== "sol");
  // Every evaluator rule: not at all on a lazy position, on HOLD, or without a usable valuation.
  const exempt = pos.lazy ? na("exempt") : null;
  const block = closing ?? (held ? paused("hold") : null) ?? (unready ? paused("valuation_unverified") : null);
  const suspicious = p.pnl_pct_suspicious === true;
  const flagged = suspicious || pnl == null ? paused("valuation_unverified") : null;
  // ≤ −90 % while the position still holds value: some rules treat that reading as suspect too.
  const suspect = flagged ?? (effPnl == null || readsWorthlessWithValue(pos, p) ? paused("valuation_unverified") : null);

  const graceOf = (row) => { const w = graceWindow(row, mgmt, nowMs); return w ? paused("grace", iso(nowMs + w.remaining_min * 60_000)) : null; };
  const grace = graceOf(pos);
  const adoptionGrace = graceOf({ ...pos, profit_grace_until: null }); // the above-range caps ask for this one only
  const stopsPaused = profitGraceStopLossMode(mgmt) === "paused";
  const stopGrace = stopsPaused ? grace : null;

  // 1 ── Young-token stop
  {
    const pct = num(mgmt.youngStopPct ?? DEFAULT_YOUNG_STOP_PCT);
    const { isYoung } = evaluateYoungStop(pos.token_age_hours_at_deploy, pnl, { stopPct: pct, maxAgeHours: mgmt.youngStopMaxAgeHours ?? DEFAULT_YOUNG_STOP_MAX_AGE_HOURS });
    add("young_stop", "pnl_pct", "down", pnl, pct, [
      !mgmt.youngStopEnabled && OFF, exempt, !isYoung && na("token_not_young"), block, flagged, stopGrace,
      pnl != null && pct != null && pnl <= pct && pos.young_stop_violated_since && COUNTING,
    ]);
  }
  // 1b ── First-entry probation
  {
    const cfg = firstEntryProbationConfig(mgmt);
    add("first_entry_probation", "pnl_pct", "down", pnl, cfg.pct, [
      cfg.mode === "off" && OFF, exempt, pos.first_entry !== true && na("not_first_entry"),
      !(sinceDeploy >= 0 && sinceDeploy <= cfg.min) && na("superseded"), // window over: the stop loss alone
      cfg.mode !== "enforce" && SHADOW, block, suspect, stopGrace,
    ]);
  }
  // 2 ── Stop loss
  const stopPct = num(mgmt.stopLossPct);
  add("stop_loss", "pnl_pct", "down", effPnl, stopPct, [stopPct == null && OFF, exempt, block, suspect, stopGrace]);
  // 2b ── Backstop inside a grace that pauses the stops
  {
    const cfg = graceBackstopConfig(mgmt, { warn: null });
    add("grace_backstop", "pnl_pct", "down", effPnl, effectiveGraceBackstopPct(cfg.pct, mgmt.stopLossPct), [
      cfg.mode === "off" && OFF, exempt, !grace && na("no_grace"), !stopsPaused && na("superseded"),
      cfg.mode !== "enforce" && SHADOW, block, suspect,
    ]);
  }
  // 3 ── Trailing take profit
  const rangeHarvest = isRangeHarvestProfitExitSuppressed(pos.management_profile, "TRAILING_TP") ? na("exempt") : null;
  {
    const startPct = num(mgmt.trailingTriggerPct ?? 3), dropPct = num(mgmt.trailingDropPct ?? 1.5);
    // The next trusted reading replaces the peak (grace over, HOLD released, capital changed): nothing to trail yet.
    const rebase = pos.profit_grace_active === true || !!pos.hold_resume_rebase || !!pos.capital_rebase_pending;
    const peak = num(pos.peak_pnl_pct);
    const usable = !grace && !held && !rebase && !rangeHarvest && peak != null;
    // Armed already, or armed by the next evaluation before it tests the floor.
    const armed = usable && (!!pos.trailing_active || (!!mgmt.trailingTakeProfit && startPct != null && peak >= startPct));
    const floor = armed ? evaluateTrailingTakeProfit(peak, -1e9, { dropPct, minPnlPct: mgmt.trailingMinPnlPct })?.threshold_pnl_pct : null;
    add("trailing", "pnl_pct", armed ? "down" : "up", pnl, armed ? floor : startPct, [
      !mgmt.trailingTakeProfit && !armed && OFF, exempt, rangeHarvest, block, flagged, grace,
    ], { armed, start_pct: startPct, drop_pct: dropPct, peak_pct: rebase && !grace ? null : peak, floor_pct: num(floor) });
  }
  // 4 ── Take profit
  const tpPct = num(mgmt.takeProfitPct);
  add("take_profit", "pnl_pct", "up", effPnl, tpPct, [tpPct == null && OFF, exempt, rangeHarvest, block, suspect, grace]);
  // 5 ── Round-trip harvest (cash out or re-centre)
  {
    const own = (v, d) => (Number.isFinite(v) ? v : d); // as evaluateRoundTripHarvest reads them
    const minPnl = own(mgmt.roundTripMinPnlPct, DEFAULT_ROUNDTRIP_MIN_PNL_PCT);
    const needed = own(mgmt.roundTripFrozenTicks, DEFAULT_ROUNDTRIP_FROZEN_TICKS);
    const eps = own(mgmt.roundTripFrozenEpsilonPct, DEFAULT_ROUNDTRIP_EPSILON_PCT);
    const minBins = own(mgmt.roundTripMinBinsAbove, DEFAULT_ROUNDTRIP_MIN_BINS_ABOVE);
    let frozen = null;
    if (pnl != null && Array.isArray(pos.pnl_tick_history)) {
      const ring = pos.pnl_tick_history;
      frozen = 0;
      while (frozen < needed && frozen < ring.length) {
        const v = ring[ring.length - 1 - frozen];
        if (!Number.isFinite(v) || Math.abs(v - pnl) > eps) break;
        frozen++;
      }
    }
    add("harvest", "bins_above", "up", binsAbove, minBins, [
      !mgmt.roundTripHarvestEnabled && OFF, exempt, block, flagged, grace,
      binsAbove != null && binsAbove >= minBins && pnl != null && pnl >= minPnl && COUNTING,
    ], { min_pnl_pct: minPnl, frozen_ticks: frozen, frozen_needed: needed });
  }
  // 6, 7 ── Above-range caps. They fire on MORE than N bins, so the first bin count that closes is N + 1.
  const firstBinOver = (n) => (n == null ? null : Math.floor(n) + 1);
  const farBins = num(mgmt.outOfRangeBinsToClose);
  add("pumped_above", "bins_above", "up", binsAbove, firstBinOver(farBins), [farBins == null && OFF, exempt, block, adoptionGrace]);
  {
    const bins = num(mgmt.outOfRangeBinsToCloseUnfilled), maxPnl = num(mgmt.unfilledMaxPnlPct ?? 1.0);
    add("unfilled_above", "bins_above", "up", binsAbove, firstBinOver(bins), [
      (!(bins > 0) || maxPnl == null) && OFF, exempt, farBins != null && farBins <= bins && na("superseded"),
      pnl != null && pnl >= maxPnl && na("ladder_filled"), block,
      pnl == null && paused("valuation_unverified"), adoptionGrace, // a flagged reading does not hold this one back
    ], { max_pnl_pct: maxPnl });
  }
  // 8, 9 ── Out of range too long (never held back by a grace or a flagged reading)
  const clock = floorOf(minutesSince(pos.out_of_range_since, nowMs));
  const limit = (v) => { const n = num(v); return n > 0 ? n : null; }; // null = switched off by the operator, as is 0
  {
    const max = limit(mgmt.outOfRangeWaitMinutesBelow);
    const now = isBelow == null ? null : isBelow ? clock ?? num(p.minutes_out_of_range) : 0;
    add("oor_below", "minutes_out_of_range", "up", now, max, [max == null && OFF, exempt, block, isBelow && COUNTING]);
  }
  {
    const max = limit(mgmt.outOfRangeWaitMinutesAbove);
    const now = isAbove == null ? null : isAbove ? num(p.minutes_out_of_range) ?? clock : 0;
    add("oor_above", "minutes_out_of_range", "up", now, max, [max == null && OFF, exempt, block, isAbove && COUNTING]);
  }
  // 10 ── Low yield
  {
    const min = num(mgmt.minFeePerTvl24h), yieldNow = num(p.fee_per_tvl_24h);
    const minAge = num(mgmt.minAgeBeforeYieldCheck ?? 60);
    const { quietMin, persistMin, verifyMin } = lowYieldGuardConfig(mgmt);
    const adoptUntil = pos.adopted && msOf(pos.adopted_at) != null ? msOf(pos.adopted_at) + lowYieldAdoptGraceMinutes(mgmt) * 60_000 : null;
    const quietAgo = claimQuietMinutesAgo([pos.last_claim_at, pos.own_fee_reset_at], quietMin, nowMs);
    const minSnaps = mgmt.poolHealthMinSnapshots ?? 3;
    const s = pos.low_yield_streak, last = msOf(s?.last_at), since = msOf(s?.since);
    const streakMin = last != null && since != null && nowMs - last <= LOW_YIELD_STREAK_GAP_MS ? Math.floor((nowMs - since) / 60_000) : 0;
    const cannotVerify = (verifyMin > 0 || persistMin > 0) && (suspicious || !!p.flow_pending || pendingFlowFor(pos, nowMs) != null);
    add("low_yield", "fee_yield_24h", "down", yieldNow, min, [
      !(min > 0) && OFF, exempt, block,
      rowAge != null && rowAge < minAge && waiting("too_young", iso(nowMs + (minAge - rowAge) * 60_000)),
      adoptUntil != null && nowMs < adoptUntil && waiting("adoption_grace", iso(adoptUntil)),
      p.fresh_snapshots != null && p.fresh_snapshots < minSnaps && waiting("thin_history"),
      quietAgo != null && waiting("claim_quiet", iso(nowMs + (quietMin - quietAgo) * 60_000)),
      cannotVerify && paused("valuation_unverified"),
      yieldNow != null && yieldNow < min && COUNTING,
    ], { min_age_min: minAge, age_min: floorOf(rowAge), streak_min: streakMin, persist_min: persistMin });
  }
  // 10b ── Max hold
  {
    const cfg = maxHoldConfig(mgmt);
    add("max_hold", "age_min", "up", floorOf(sinceDeploy), cfg.minutes, [
      cfg.mode === "off" && OFF, exempt, (cfg.mode !== "enforce" || (pos.adopted === true && !cfg.appliesToAdopted)) && SHADOW,
      isAbove && na("superseded"), // all SOL above the range: the above-range rules own it
      block, suspect, grace, pendingFlowFor(pos, nowMs) != null && paused("valuation_unverified"),
    ]);
  }
  // 11, 12 ── No single figure to show
  {
    const minAge = num(mgmt.surgeDecayMinAgeMinutes ?? DEFAULT_SURGE_DECAY_MIN_AGE_MINUTES), age = sinceDeploy ?? rowAge;
    add("surge_decay", null, null, null, null, [
      !mgmt.surgeDecayExitEnabled && OFF, exempt, block, suspicious && paused("valuation_unverified"),
      age != null && age < minAge && waiting("too_young", iso(nowMs + (minAge - age) * 60_000)),
    ]);
    const maxAge = num(mgmt.toxicConversionMaxAgeMinutes ?? DEFAULT_TOXIC_CONVERSION_MAX_AGE_MINUTES);
    add("toxic_conversion", null, null, null, null, [
      mgmt.toxicConversionEnabled === false && OFF, exempt, num(pos.initial_base_ratio_pct) >= 70 && na("exempt"),
      age != null && age > maxAge && na("superseded"), // only in the first minutes
      block, suspicious && paused("valuation_unverified"),
    ]);
  }

  // ── Rules outside the evaluator ────────────────────────────────────────
  const handsOff = handsOffUntil(pos, nowMs);
  const handsOffPause = handsOff ? paused("hands_off", handsOff) : null;
  // TVL exit: also on HOLD, in a grace, on a lazy position and on any valuation. Low TVL alone does not close: the
  // distress gate (loss_pct is one of its signs) and the liquidity gate must agree; null = that gate is not enforced.
  {
    const cfg = tvlFloorExitConfig(mgmt);
    const distress = tvlFloorDistressConfig(mgmt, { warn: null }), liquidity = tvlFloorLiquidityConfig(mgmt, { warn: null });
    const s = pos.tvl_floor_exit, last = msOf(s?.last_at);
    const readings = last != null && nowMs - last <= TVL_FLOOR_MAX_GAP_MS ? num(s.count) ?? 0 : 0;
    add("tvl_exit", "pool_tvl_usd", "down", p.tvl_floor_reading?.ok === true ? p.tvl_floor_reading.tvl_usd : null, cfg.floorUsd, [
      cfg.mode === "off" && OFF, cfg.mode !== "enforce" && SHADOW, closing, handsOffPause, readings > 0 && COUNTING,
    ], {
      loss_pct: distress.mode === "enforce" ? distress.lossPct : null,
      liquidity_left_pct: liquidity.mode === "enforce" ? liquidity.leftPct : null,
      readings, readings_needed: cfg.minReadings,
    });
  }
  // Thin-pool hold limit
  {
    const cfg = holdThinLimitConfig(mgmt);
    // The reader logs an invalid value (and reads it as 0): hand it the 0.
    const quiet = mgmt.holdThinPoolYoungTokenHours === undefined || isValidYoungTokenHours(mgmt.holdThinPoolYoungTokenHours) ? mgmt : { ...mgmt, holdThinPoolYoungTokenHours: 0 };
    const reading = holdThinLimitReading(p, pos, mgmt);
    const now = num(holdThinLimitPnl(p, pos, mgmt).pnl_pct);
    add("hold_limit", "pnl_pct", "down", now, cfg.limitPct, [
      cfg.mode === "off" && OFF, !held && na("not_on_hold"), !thinPoolEntry(pos, cfg).thin && na("not_thin_pool"),
      (pos.hold_thin_limit_exempt === true || youngTokenExemptionInEffect(pos, quiet)) && na("exempt"),
      cfg.mode !== "enforce" && SHADOW, closing, handsOffPause,
      (!reading.ok || (reading.dual && !reading.adj_ok)) && paused("valuation_unverified"),
      now != null && now <= cfg.limitPct && pos.hold_thin_limit?.streak && COUNTING,
    ]);
  }
  // Take profit on HOLD
  {
    const cfg = holdTakeProfitConfig(mgmt);
    const reading = holdTakeProfitReading(p, pos);
    const now = num(reading.pnl);
    add("hold_take_profit", "pnl_pct", "up", now, cfg.levelPct, [
      (cfg.mode === "off" || cfg.levelPct == null) && OFF, !held && na("not_on_hold"), rangeHarvest,
      cfg.mode !== "enforce" && SHADOW, closing, handsOffPause, grace,
      !reading.ok && paused("valuation_unverified"),
      now != null && now >= cfg.levelPct && pos.hold_take_profit?.streak && COUNTING,
    ]);
  }
  // Flow guard: the operator's own, also on HOLD and hands-off
  {
    const guard = flowGuardSummary(pos.flow_guard);
    add("flow_guard", null, null, null, null, [
      flowGuardMode(mgmt) === "off" && OFF, (!guard || !storedFlowGuardParams(pos.flow_guard)) && na("not_armed"),
      closing, guard?.streak_count > 0 && COUNTING,
    ]);
  }

  return { v: 1, at: new Date(nowMs).toISOString(), rules };
}
