/**
 * Persistent agent state — stored in state.json.
 *
 * Tracks position metadata that isn't available on-chain:
 * - When a position was deployed
 * - Strategy and bin config used
 * - When it first went out of range
 * - Actions taken (claims, rebalances)
 */

import { closeProgressMarker, closeResumeFailed, closeResumeRevoked } from "./close-resume.js";
import { interrupt as interruptAgent } from "./position-agent-gate.js";
import fs from "fs";
import { config, setBeforeConfigReload } from "./config.js";
import { log } from "./logger.js";
import { dataPath } from "./repo-root.js";
import { recordError } from "./error-telemetry.js";
import { getSolPriceUsd } from "./sol-price.js";
import { usePg, query, withTransaction } from "./db/pool.js";
import { advanceTvlFloorStreak, tvlFloorExitConfig } from "./tvl-floor-exit.js";
import { advanceTvlFloorDistress, tvlFloorDistressConfig } from "./tvl-floor-distress.js";
import { advanceTvlFloorLiquidity, tvlFloorLiquidityConfig } from "./tvl-floor-liquidity.js";
import { handsOffActive, handsOffRefusal, validateHandsOffUntil, handsOffUntilLabel } from "./hands-off.js";
import { advanceHoldThinLimitDual, holdThinLimitConfig, thinPoolEntry, shouldWarnThinPoolAdoption, holdThinLimitPnl, avgCostBasisEnabled, youngTokenStatus, holdThinYoungTokenHours, advanceYoungTokenRecord, tokenCreatedFromPoolRow, validTokenCreatedMs } from "./hold-thin-limit.js";
import { mergeEntryCost } from "./net-cost.js";
import { mergeStraddleLeftover } from "./straddle-flow.js";
import { mergeStraddleDecision } from "./straddle-decision.js";
import { evaluateFirstEntryProbation, firstEntryProbationReason } from "./first-entry-probation.js";
import { evaluateMaxHold, maxHoldConfig, maxHoldShadowLine, maxHoldShadowRecord } from "./max-hold.js";
import { rescaleCapitalReferences, settleCapitalRebase, capitalRebaseLine, nextAvgCostBasisBounded, markAvgCostBasisPending, avgCostBasisPendingVerdict, avgCostBasisReadingClean, avgCostBasisNeedsPending, AVG_COST_BASIS_PENDING_MAX_MS, AVG_COST_BASIS_MAX_DIFF_FRAC, effectiveAvgCostBasis, avgCostBasisPnlPct, rowPctBaseSol } from "./capital-rebase.js";
import { advanceTrailStraddleShadow, noteTrailStraddleShadowFire as stampTrailStraddleShadowFire } from "./trail-straddle-shadow.js";
import { advanceGraceShadow, finishGraceShadow, graceShadowRecordField, resetGraceShadowForCapital } from "./grace-shadow.js";
import { advanceGraceLockShadow, finishGraceLockShadow, interruptGraceLockShadow, graceLockShadowLine, resetGraceLockShadowForCapital } from "./grace-lock-shadow.js";
import { advanceReadingGuardShadow, endReadingGuardShadow } from "./reading-guard-shadow.js";
import { advanceStopConfirmShadow, endStopConfirmShadow } from "./stop-confirm-shadow.js";
import { trailStartStamp, trailStartLine } from "./trail-start-shadow.js";
import { advanceTrailRereadShadow, applyTrailRereadToPos, trailRereadWants, hasOpenTrailReread, releaseTrailReread, markTrailRereadSaveFailed, trailRereadNeedsCloseFinalise, noteTrailRereadDroppedAfterClose, trailRereadConfig, trailRereadEnforceBlocker, markTrailRereadEnforceFire, setTrailRereadEnforceFields } from "./trail-reread-shadow.js";
import { startBounceShadow, advanceBounceShadow, endBounceShadow, isBounceShadowOpen, bounceShadowFireLine, bounceShadowEndLine, BOUNCE_SAVE_EVERY_MS } from "./hold-limit-bounce-shadow.js";
import { graceWindow } from "./grace-release-shadow.js";
import { topSourceFields } from "./top-lists.js";
import { adoptionGraceClosed, degenLaneConfig, graceMinutesFor, laneOfRecord, noteAdoptionGraceEnded, tvlLaneOf } from "./tvl-lane.js";
import { isManualOwner } from "./owner-tag.js";
import { isProPosition, proMark, proRangeFields, proTrackedFields } from "./venues/dlmm-pro/venue.js";
import { proAdoptionNote } from "./venues/dlmm-pro/texts.js";
import { ownOpenOf } from "./venues/dlmm-pro/own-opens.js";
import { modeFor } from "./rule-mode.js";
import { graceBackstopConfig, effectiveGraceBackstopPct, graceBackstopReason, graceBackstopShadowLine, noteGraceBackstopHit, noteGraceBackstopAbove } from "./grace-backstop.js";
import { classifyMeteoraFlowStep, currentPctBasis, decidePctBasisSwitch, preAdoptionLine, preAdoptionVerdict, reRangedByOtherCounters, reRangedForPctBasis, redepositBasisMode, redepositLine, redepositRecordField, REDEPOSIT_EVENTS_KEPT } from "./redeposit-basis.js";
import { graceDownsideClause, graceReleaseClause } from "./grace-rule-status.js";
import { lowYieldGuardConfig, claimQuietMinutesAgo, advanceLowYieldStreak, ownFeeAmountsFromRow, advanceOwnFeeSamples, verifyLowYield, lowYieldProofSuffix, lowYieldUnverifiedLine } from "./low-yield-guard.js";
import { resolveBinStep } from "./bin-step-scale.js";
import { WIDE_ROW_FIELDS } from "./wide-for-big.js";
import { holdTakeProfitConfig, classifyHoldTakeProfitReading, advanceHoldTakeProfit, advanceRefusedRun } from "./hold-take-profit.js";
import { newFlowGuard, advanceFlowGuard, advanceFlowGuardShadow, flowGuardCloseSummary, flowGuardRefusal, flowGuardParamsText, FLOW_GUARD_ARMING_FACTS } from "./flow-guard.js";

const STATE_FILE = dataPath("state.json");

const MAX_RECENT_EVENTS = 20;
const MAX_INSTRUCTION_LENGTH = 280;
const POSITION_STRATEGY_ALIASES = {
  spot: "spot",
  curve: "curve",
  manual: "manual",
  bidask: "bid_ask",
  "bid-ask": "bid_ask",
  bid_ask: "bid_ask",
};
/** HTML-escape dynamic text in Telegram alerts sent from this module (plan 18). */
const escTg = (v) => String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export const RANGE_HARVEST_PROFILE = "range_harvest";
const PROFIT_EXIT_ACTIONS = new Set(["TAKE_PROFIT", "TRAILING_TP"]);

function normalizePositionStrategy(value) {
  if (value == null) return null;
  const key = String(value).trim().toLowerCase().replace(/\s+/g, "_");
  return POSITION_STRATEGY_ALIASES[key] || null;
}

function configuredManagementProfile(pool) {
  return Array.isArray(config.management?.rangeHarvestPools)
    && config.management.rangeHarvestPools.includes(String(pool || ""))
    ? RANGE_HARVEST_PROFILE
    : null;
}

export function isRangeHarvestProfitExitSuppressed(profile, action) {
  return profile === RANGE_HARVEST_PROFILE && PROFIT_EXIT_ACTIONS.has(String(action || "").toUpperCase());
}

// Operator-created (adopted) positions get a grace period after adoption during which
// no PROFIT-taking rule runs (trailing TP, absolute take-profit, round-trip harvest).
// Requested by the operator 2026-09-25 after trailing closed two manual GO-SOL positions
// at +1% within 6–11 minutes of adoption (audit 01 §8). Since 2026-10-17 (operator: "The
// grace is supposed to let everything happen within the timeframe") the same window also
// pauses the stop loss, the young-token stop and the first-entry probation
// (profitGraceStopLossMode, default "paused"; "active" = the old behaviour). OOR-below, low
// yield, the TVL exit and the thin-pool hold limit keep applying.
const GRACE_PROFIT_ACTIONS = new Set(["TAKE_PROFIT", "TRAILING_TP", "ROUND_TRIP_HARVEST"]);

// ── Exit object contract (single evaluator, audit 01 §5 Q4) ────────────────
// `family` is the canonical exit_family; `urgent` lets closePosition skip the
// redundant pre-close claim (fastCloseSkipClaim); `confirm_ticks` overrides the
// poller's default distinct-valuation confirmation (null = default).
export const EXIT_FAMILY_BY_ACTION = Object.freeze({
  YOUNG_STOP: "young_stop",
  STOP_LOSS: "stop_loss",
  TRAILING_TP: "trailing_tp",
  TAKE_PROFIT: "take_profit",
  ROUND_TRIP_HARVEST: "harvest",
  PUMPED_ABOVE: "oor_above",
  UNFILLED_ABOVE: "oor_above_unfilled",
  OUT_OF_RANGE: "oor_below",
  OUT_OF_RANGE_ABOVE: "oor_above",
  LOW_YIELD: "low_yield",
  SURGE_DECAY: "surge_decay",
  TOXIC_CONVERSION: "toxic_conversion",
  FIRST_ENTRY_PROBATION: "probation_stop", // first-entry-probation.js: −8 % within 240 min of a pool's first entry
  TVL_FLOOR: "tvl_floor", // built in the management cycle (tvl-floor-exit.js), not by the evaluator: it also runs on HOLD
  HOLD_THIN_LIMIT: "hold_limit", // built in the hold branches (hold-thin-limit.js): held thin-pool positions only
  HOLD_TAKE_PROFIT: "take_profit", // built in the hold branches (hold-take-profit.js): the fixed take-profit on a held position; NOT urgent
  FLOW_GUARD: "flow_guard", // flow-guard.js: operator-armed per-position flow stop, built in the management cycle (also on HOLD / hands-off)
  MAX_HOLD: "max_hold", // max-hold.js: a bot position held maxHoldMinutes (shadow by default; not urgent)
  AGENT_CLOSE: "agent", // close-runner.js: the position agent's own close (not urgent; not a stop family)
  GRACE_BACKSTOP_STOP: "grace_backstop", // grace-backstop.js: graceBackstopStopPct (−20) inside a paused profit grace (enforce only)
});
export const URGENT_EXIT_ACTIONS = new Set(["YOUNG_STOP", "STOP_LOSS", "FIRST_ENTRY_PROBATION", "GRACE_BACKSTOP_STOP", "TOXIC_CONVERSION", "TVL_FLOOR", "HOLD_THIN_LIMIT", "FLOW_GUARD"]);
export function finalizeExit(exit) {
  if (!exit || typeof exit !== "object") return exit;
  if (!exit.family) exit.family = EXIT_FAMILY_BY_ACTION[exit.action] || "other";
  if (exit.urgent == null) exit.urgent = URGENT_EXIT_ACTIONS.has(exit.action);
  if (exit.confirm_ticks === undefined) exit.confirm_ticks = exit.bypass_confirmation ? 1 : null;
  return exit;
}

// OOR-above price stability: N consecutive evaluations at the same active bin
// before an OOR-above close may fire (never sell into an active pump). In-process
// ring per position; cleared with the position's other price history.
const _recentActiveBins = new Map();
export function isOorAbovePriceStable(positionAddress, currentActiveBin, requiredStableTicks = 2) {
  const need = Math.max(1, Number(requiredStableTicks) || 2);
  const history = _recentActiveBins.get(positionAddress) ?? [];
  history.push(currentActiveBin);
  while (history.length > need + 1) history.shift();
  _recentActiveBins.set(positionAddress, history);
  if (history.length < need + 1) return false;
  return history.slice(-need).every((bin) => bin === currentActiveBin);
}
export function clearRecentActiveBins(positionAddress) {
  _recentActiveBins.delete(positionAddress);
}
export function adoptedProfitGraceRemainingMin(pos, mgmtConfig = {}) {
  const graceMin = graceMinutesFor(pos, mgmtConfig, "adoption"); // tvl-lane.js: shorter on a degen-lane position
  if (!(graceMin > 0) || !pos?.adopted || !pos?.adopted_at) return 0;
  if (adoptionGraceClosed(pos)) return 0; // released by the operator, or ended for good (degen lane latch)
  const elapsedMin = (Date.now() - new Date(pos.adopted_at).getTime()) / 60_000;
  return Number.isFinite(elapsedMin) ? Math.max(0, graceMin - elapsedMin) : 0;
}
export function isProfitExitSuppressed(pos, action, mgmtConfig = {}) {
  const a = String(action || "").toUpperCase();
  if (isRangeHarvestProfitExitSuppressed(pos?.management_profile, a)) return true;
  if (!GRACE_PROFIT_ACTIONS.has(a)) return false;
  if (adoptedProfitGraceRemainingMin(pos, mgmtConfig) > 0) return true;
  // Explicit grace window (set by an in-place straddle so the fresh two-sided range
  // gets to earn before any profit-taking rule looks at it again).
  const until = pos?.profit_grace_until ? new Date(pos.profit_grace_until).getTime() : 0;
  return Number.isFinite(until) && until > Date.now();
}
/** The low-yield exit's own wait after an adoption (adoptGraceMinutes), apart from the profit grace. */
export const lowYieldAdoptGraceMinutes = (mgmtConfig = {}) => mgmtConfig.adoptGraceMinutes ?? 30;
export function lowYieldWaitsAfterAdoption(pos, mgmtConfig = {}) {
  const graceMin = lowYieldAdoptGraceMinutes(mgmtConfig);
  return !!pos?.adopted && pos.adopted_at != null && graceMin > 0 && (Date.now() - new Date(pos.adopted_at).getTime()) < graceMin * 60_000;
}

export function profitGraceRemainingMin(pos, mgmtConfig = {}) {
  const adopted = adoptedProfitGraceRemainingMin(pos, mgmtConfig);
  const until = pos?.profit_grace_until ? new Date(pos.profit_grace_until).getTime() : 0;
  const explicit = Number.isFinite(until) ? Math.max(0, (until - Date.now()) / 60_000) : 0;
  return Math.max(adopted, explicit);
}

// A profit grace pauses the plain stop too (2026-10-17, operator). "paused" (default; an
// unknown value reads as paused) | "active" (the stop runs inside the grace — the behaviour
// before this date, instant rollback).
export const PROFIT_GRACE_STOP_LOSS_MODES = ["paused", "active"];
export function profitGraceStopLossMode(mgmtConfig = {}) {
  return modeFor("profitGraceStopLossMode", mgmtConfig?.profitGraceStopLossMode);
}
/**
 * True while a profit grace (adoption window or `profit_grace_until`, not released — the window
 * profitGraceRemainingMin measures) holds back the stop loss, the young-token stop and the
 * first-entry probation. The TVL exit and the thin-pool hold limit never ask.
 */
export function isStopPausedByGrace(pos, mgmtConfig = {}) {
  if (profitGraceStopLossMode(mgmtConfig) !== "paused") return false;
  return profitGraceRemainingMin(pos, mgmtConfig) > 0;
}

/**
 * Bookkeeping for an in-place straddle (same position account, new range, base bought).
 * Value basis (amount_sol) is unchanged — the SOL→base swap happened at market. Meteora's
 * deposits do NOT stay unchanged (every RebalanceLiquidity re-deposit counts), so pnl %
 * is measured on amount_sol for straddled positions (pnlPctBasisSol in tools/pnl.js). Peak/trailing/harvest state is reset and a profit grace
 * (harvestStraddleGraceMinutes, default 60; degenGraceMinutes in the degen lane) is set so the new two-sided range runs.
 */
/** Keep what the straddle trend gate saw at a harvest (capture only; last 6). */
export function noteStraddleGate(position_address, gate) {
  if (!position_address || !gate) return false;
  const state = load();
  const pos = posAt(state, position_address);
  if (!pos) return false;
  pos.straddle_gate_events = [...(Array.isArray(pos.straddle_gate_events) ? pos.straddle_gate_events : []), gate].slice(-6);
  save(state);
  return true;
}

/** What the screener read before this deploy (deploy-research.js researchStamp) → perf record; record only. */
export function noteDeployResearch(position_address, stamp) {
  if (!position_address || !stamp) return false;
  const state = load();
  const pos = posAt(state, position_address);
  if (!pos) return false;
  pos.deploy_research = { ...stamp };
  save(state);
  return true;
}

/** Add or update (same `at`) one harvest straddle decision (straddle-decision.js; last 6). Closed rows too. */
export function noteStraddleDecision(position_address, entry) {
  if (!position_address || !entry?.at) return false;
  const state = load();
  const pos = posAt(state, position_address);
  if (!pos) return false;
  pos.straddle_decision = mergeStraddleDecision(pos.straddle_decision, entry);
  save(state);
  return true;
}

/**
 * Why a straddle decision taken on `asked` ({ lower, upper, pnl, amountSol }) may not be executed any
 * more, or null (straddle-decision.js, 2026-12-27). Reads only. With `row` (a fresh scan row) the
 * harvest condition itself is checked again on it; without, only what the tracked row shows.
 */
export function straddleDecisionBlocker(position_address, asked, row = null, mgmtConfig = config.management, nowMs = Date.now()) {
  const pos = peekTrackedPosition(position_address);
  if (!pos) return "position not tracked";
  if (pos.closed) return "position already closed";
  if (pos.close_in_progress) return "a close of this position is half-finished";
  if (pos.hold_mode === true) return "position is on HOLD";
  if (handsOffActive(pos, nowMs)) return "position is hands-off";
  if (mgmtConfig.roundTripHarvestEnabled !== true) return "the round-trip harvest was switched off";
  if (profitGraceRemainingMin(pos, mgmtConfig) > 0 || isProfitExitSuppressed(pos, "ROUND_TRIP_HARVEST", mgmtConfig)) return "profit exits are paused for this position";
  if (pos.capital_rebase_pending) return "a capital re-base is pending";
  if (pos.hold_resume_rebase) return "a peak re-base is pending";
  if (pendingFlowFor(pos, nowMs)) return "a bot flow is pending";
  if (Number(pos.amount_sol) !== asked.amountSol) return "the capital changed";
  if (!row) return null;
  if (Number(row.lower_bin) !== asked.lower || Number(row.upper_bin) !== asked.upper) return "the range changed";
  if (row.pnl_management_ready === false || row.pnl_pct_suspicious === true || row.flow_pending) return "the fresh reading is not usable";
  const pnl = Number(row.pnl_pct);
  const eps = Number.isFinite(mgmtConfig.roundTripFrozenEpsilonPct) ? mgmtConfig.roundTripFrozenEpsilonPct : DEFAULT_ROUNDTRIP_EPSILON_PCT;
  if (row.pnl_pct == null || !(Math.abs(pnl - asked.pnl) <= eps)) return `PnL is no longer frozen (${asked.pnl}% → ${row.pnl_pct ?? "?"}%)`;
  if (!evaluateRoundTripHarvest(pos, pnl, mgmtConfig, row.active_bin, row.upper_bin).harvest) return `the harvest condition no longer holds (active bin ${row.active_bin ?? "?"}, range top ${row.upper_bin ?? "?"})`;
  return null;
}

export function recordInPlaceStraddle(position_address, { bin_range, strategy, amount_x = 0, swapped_sol = 0, gas_sol = 0, reason = "harvest straddle", buy_premium_sol = null, leftover = null } = {}) {
  const state = load();
  const pos = posAt(state, position_address);
  if (!pos) return null;
  const graceMin = graceMinutesFor(pos, config.management, "straddle"); // tvl-lane.js: degenGraceMinutes on a degen-lane position
  pos.bin_range = { ...(pos.bin_range || {}), ...(bin_range || {}) };
  if (strategy) pos.strategy = strategy;
  pos.amount_x = (Number(pos.amount_x) || 0) + (Number(amount_x) || 0);
  pos.straddle_count = (Number(pos.straddle_count) || 0) + 1;
  touchAgent(pos, "range_change");
  pos.straddled_at = new Date().toISOString();
  pos.lane = "straddle";
  pos.total_gas_sol = (Number(pos.total_gas_sol) || 0) + (Number(gas_sol) || 0);
  pos.out_of_range_since = null;
  pos.trailing_active = false;
  pos.pnl_tick_history = [];
  pos.pending_exit_action = null; pos.pending_exit_count = 0; pos.pending_exit_started_at = null; pos.pending_exit_context = null;
  pos.pending_peak_pnl_pct = null; pos.pending_peak_confirm_count = 0;
  if (graceMin > 0) pos.profit_grace_until = new Date(Date.now() + graceMin * 60_000).toISOString();
  // Display only (net-cost.js): what stage B's purchase cost above the active-bin price.
  if (buy_premium_sol != null && Number.isFinite(Number(buy_premium_sol))) {
    Object.assign(pos, mergeEntryCost(pos, { kind: "straddle", cost_sol: Number(buy_premium_sol), events: 1, at: pos.straddled_at }));
  }
  // Base tokens stage C left in the wallet (straddle-flow.js, 2026-12-18): outside the position's
  // books, summed over straddles; record + modelled net only, no rule reads it.
  if (leftover && Number(leftover.tokens) > 0) {
    const merged = mergeStraddleLeftover(pos.straddle_leftover, { tokens: leftover.tokens, solPerBase: leftover.sol_per_base, source: leftover.source, at: pos.straddled_at });
    if (merged) pos.straddle_leftover = merged;
  }
  pos.notes = Array.isArray(pos.notes) ? pos.notes : [];
  pos.notes.push(`Straddled in place #${pos.straddle_count}: ${strategy || pos.strategy} ${pos.bin_range?.min}..${pos.bin_range?.max}, ◎${Number(swapped_sol).toFixed(4)} → ${amount_x} base (${reason})`);
  pushEvent(state, { action: "straddle", position: position_address, pool_name: pos.pool_name, strategy, bin_range: pos.bin_range, amount_x, swapped_sol, straddle_count: pos.straddle_count, reason });
  save(state);
  log("state", `Position ${position_address} straddled in place (#${pos.straddle_count}); profit-taking grace ${graceMin}m`);
  return pos;
}
/**
 * A straddle that failed after stage A has already re-ranged the account on-chain.
 * Sync the range we did ourselves, or the evaluator books it as an EXTERNAL
 * rebalance and re-bases the peak on whatever the next valuation reads.
 */
export function notePositionStraddleFailure(position_address, note, { bin_range = null } = {}) {
  const state = load();
  const pos = posAt(state, position_address);
  if (!pos) return false;
  pos.notes = Array.isArray(pos.notes) ? pos.notes : [];
  pos.notes.push(note);
  pos.pnl_tick_history = [];
  if (bin_range && Number.isFinite(Number(bin_range.min)) && Number.isFinite(Number(bin_range.max))) {
    const moved = Number(pos.bin_range?.min) !== Number(bin_range.min) || Number(pos.bin_range?.max) !== Number(bin_range.max);
    pos.bin_range = { ...(pos.bin_range || {}), min: Number(bin_range.min), max: Number(bin_range.max) };
    // Stage A re-ranged the account before the straddle stopped: Meteora now counts that
    // re-deposit, so the position must be measured on its capital (pnlPctBasisSol) like
    // any other re-ranged one (Agency-SOL 2026-10-03: real +2.37 % read +1.56 %).
    if (moved) pos.in_place_rerange_count = (Number(pos.in_place_rerange_count) || 0) + 1;
    if (moved) touchAgent(pos, "range_change");
  }
  save(state);
  return true;
}

// ─── Pending in-place capital flows ─────────────────────────────
// SOL we move into or out of a position account in place (straddle stage A/C) is
// seen on-chain at once but by Meteora's allTimeDeposits/Withdrawals only later.
// tools/pnl.js values against the net recorded here until the indexer's net matches
// (then clears it); after PENDING_FLOW_MAX_MIN the indexer is trusted again.
const PENDING_FLOW_MAX_MIN = 60;

export function recordPendingFlow(position_address, { net_sol_expected, net_usd_expected = null, reason = "in-place flow" } = {}) {
  if (!Number.isFinite(Number(net_sol_expected))) return null;
  const state = load();
  const pos = posAt(state, position_address);
  if (!pos) return null;
  // The net deposit our own in-place flows leave behind; the external-capital reconciler
  // compares Meteora against this, not against amount_sol, so a straddle's own withdrawal
  // is never booked as the operator taking capital out (Agency-SOL 2026-10-03: a stage-A
  // abort cut amount_sol 0.4 → 0.1978).
  pos.expected_net_deposit_sol = Number(net_sol_expected);
  pos.pending_flow = {
    net_sol_expected: Number(net_sol_expected),
    net_usd_expected: Number.isFinite(Number(net_usd_expected)) ? Number(net_usd_expected) : null,
    at: new Date().toISOString(),
    reason,
  };
  save(state);
  log("state", `[PENDING_FLOW] ${pos.pool_name || position_address}: net deposit now ◎${Number(net_sol_expected).toFixed(4)} (${reason}) — valued on this until Meteora's indexer agrees`);
  return pos.pending_flow;
}

/** The position's live pending flow, or null when absent / expired. Pure. */
export function pendingFlowFor(pos, now = Date.now()) {
  const flow = pos?.pending_flow;
  if (!flow || !Number.isFinite(Number(flow.net_sol_expected))) return null;
  const at = new Date(flow.at).getTime();
  if (!Number.isFinite(at) || now - at > PENDING_FLOW_MAX_MIN * 60_000) return null;
  return { ...flow, net_sol_expected: Number(flow.net_sol_expected) };
}

/**
 * End a pending flow. A small settled difference between Meteora's net deposit and the net
 * we put in (keep=true) is our own basis difference — Meteora values a straddle's base
 * deposit at the price when it lands — and is kept as flow_basis_offset_sol, which
 * tools/pnl.js and the close paths keep applying. It never changes amount_sol.
 */
export function settlePendingFlow(position_address, { keep = false, residualSol = null, residualUsd = null, why = "indexer caught up" } = {}) {
  const state = load();
  const pos = posAt(state, position_address);
  if (!pos?.pending_flow) return false;
  const expected = Number(pos.pending_flow.net_sol_expected);
  pos.pending_flow = null;
  const r = Number(residualSol);
  if (keep && Number.isFinite(r) && Math.abs(r) > 1e-6) {
    pos.flow_basis_offset_sol = Math.round(((Number(pos.flow_basis_offset_sol) || 0) + r) * 1e6) / 1e6;
    const ru = Number(residualUsd);
    const px = getSolPriceUsd();
    const addUsd = residualUsd != null && Number.isFinite(ru) ? ru : (px > 0 ? r * px : 0);
    pos.flow_basis_offset_usd = Math.round(((Number(pos.flow_basis_offset_usd) || 0) + addUsd) * 100) / 100;
    if (Number.isFinite(expected)) pos.expected_net_deposit_sol = expected;
    log("state", `[FLOW_BASIS] ${pos.pool_name || position_address}: Meteora's net deposit settled ◎${r >= 0 ? "+" : ""}${r.toFixed(4)} from the ◎${Number.isFinite(expected) ? expected.toFixed(4) : "?"} we put in — kept as our basis (offset now ◎${pos.flow_basis_offset_sol}); capital unchanged (${why})`);
  } else {
    if (Number.isFinite(r) && !keep && Math.abs(r) > 1e-6) {
      log("state", `[FLOW_BASIS] ${pos.pool_name || position_address}: net deposit differs by ◎${r.toFixed(4)} from the expected ◎${Number.isFinite(expected) ? expected.toFixed(4) : "?"} — too large for a basis difference, left to the external-capital check (${why})`);
    }
    log("state", `[PENDING_FLOW] ${pos.pool_name || position_address}: cleared (${why})`);
  }
  save(state);
  return true;
}

/**
 * Same-range re-deposit detection (redeposit-basis.js, 2026-12-06). Called by the valuation
 * (tools/pnl.js buildPosition) with Meteora's totals of this refresh BEFORE the reading's percent
 * basis is chosen — on HOLD too (both hold branches read the same valuation). Writes only when
 * the totals moved: `meteora_flow_seen` (last totals + an open split half), and on a counted
 * round trip `redeposit_count` + `redeposit_events` (last REDEPOSIT_EVENTS_KEPT). A round trip on
 * a position the older counters already re-range (straddle / UI re-range / in-place), or on a
 * reading whose range differs from the tracked one (a re-range the range sync counts), is not
 * counted. Mode off: nothing runs. Returns { action, counted } or null.
 */
export function noteMeteoraFlowTotals(position_address, totals, { mode, rangeChanged = false, nowMs = Date.now() } = {}) {
  if (mode !== "shadow" && mode !== "enforce") return null;
  const state = load();
  const peek = rawPos(state, position_address);
  if (!peek || peek.closed) return null;
  const r = classifyMeteoraFlowStep(peek.meteora_flow_seen, totals, {
    capitalSol: peek.amount_sol,
    flowPending: !!pendingFlowFor(peek, nowMs),
    nowMs,
  });
  if (!r.seen) return { action: r.action, counted: null };
  const pos = posAt(state, position_address);
  pos.meteora_flow_seen = r.seen;
  let counted = null;
  let action = r.action;
  if (r.action === "count") {
    if (rangeChanged || reRangedByOtherCounters(pos)) {
      action = "covered";
    } else {
      const at = new Date(nowMs).toISOString();
      counted = {
        at,
        d_deposits: r.counted.d_deposits,
        d_withdrawals: r.counted.d_withdrawals,
        deposits_before: r.counted.deposits_before,
        deposits_after: r.counted.deposits_after,
        capital_sol: Math.round(Number(pos.amount_sol) * 1e6) / 1e6,
        split: !!r.counted.split,
        live_pct_before: null, // filled by noteRedepositReading: this reading on Meteora's deposits
        pct_on_capital: null,
        mode,
      };
      pos.redeposit_count = (Number(pos.redeposit_count) || 0) + 1;
      if (!pos.redeposit_first_at) pos.redeposit_first_at = at;
      pos.redeposit_events = [...(Array.isArray(pos.redeposit_events) ? pos.redeposit_events : []), counted].slice(-REDEPOSIT_EVENTS_KEPT);
    }
  }
  save(state);
  return { action, counted };
}

/**
 * After the valuation (same call site): completes a counted event with this reading's percents
 * and logs it, and keeps `pct_basis_last` = { sol, kind, capital_sol, redeposit, at } — the
 * percent basis this reading was actually measured on (persisted with the row, so it survives a
 * restart). A re-base of every %-reference happens when the basis actually used moves against the
 * stored one (decidePctBasisSwitch, redeposit-basis.js: > 2 % and > ◎0.01) AND the re-deposit term
 * decides the basis now or decided it before AND the move is not a capital change the reconciler
 * already re-based (basis ratio = capital ratio, ±2 %). Never on a reading whose Meteora totals are
 * unknown (`totalsKnown` false: a failed /pnl refresh falls back to the capital and would look
 * like a switch), and deferred while a capital re-base is pending (nothing stored, nothing re-based
 * until it settles). The re-base is the hold-release move — no multiplication (references set
 * before the re-deposit were on the capital): trailing disarmed, pending-peak / exit-signal
 * streaks, stop timers and the tick ring cleared, `hold_resume_rebase` set (peak = the next trusted
 * reading), the held high reset to this reading (or reseeded from the next one) with its give-back
 * latch zeroed, `hold_thin_limit` dropped, `pct_basis_switch` = { at, from_sol, to_sol } stamped
 * (index.js rescales its valuation reference by from / to; hold-observer.js skips that held tick).
 * History before adoption (preAdoptionVerdict, 2026-12-26): the same decision and re-base; the
 * first usable reading that it would put on (shadow) or puts on (enforce) the capital logs once
 * per position and mode and stores `pre_adoption_basis` = { at, deposits_sol, capital_sol, ratio,
 * mode, not_applied? } (an account outside the bounds keeps its deposits basis and logs the reason
 * once per position). A position that reaches enforce with nothing stored but live %-references (mode off
 * before: they are on Meteora's deposits) is re-based too, with an unknown factor.
 * Mode off: runs only for a position counted earlier that carries a stored basis, or whose stored
 * basis was decided by the history before adoption (enforce → off).
 * Writes nothing in the common case.
 */
export function noteRedepositReading(position_address, { mode, counted = null, totalsKnown = false, pnlSol = null, depositsSol = null, usable = false, pctNow = null, nowMs = Date.now() } = {}) {
  const state = load();
  const peek = rawPos(state, position_address);
  if (!peek || peek.closed) return null;
  const on = mode === "shadow" || mode === "enforce";
  if (!on && !(peek.pct_basis_last && (Number(peek.redeposit_count) > 0 || peek.pct_basis_last.pre_adoption === true))) return null;
  const nowIso = new Date(nowMs).toISOString();
  const dep = Number(depositsSol);
  let pos = null;
  const touch = () => (pos ||= posAt(state, position_address));
  if (counted) {
    touch();
    const pair = pos.pool_name || position_address.slice(0, 8);
    const L = Number(pnlSol);
    const r2 = (v) => Math.round(v * 100) / 100;
    const ev = (Array.isArray(pos.redeposit_events) ? pos.redeposit_events : []).find((e) => e && e.at === counted.at) || null;
    const cap = Number(counted.capital_sol);
    const pctCap = cap > 0 && Number.isFinite(L) ? r2((L / cap) * 100) : null;
    const pctDep = dep > 0 && Number.isFinite(L) ? r2((L / dep) * 100) : null;
    if (ev) { ev.live_pct_before = pctDep; ev.pct_on_capital = pctCap; }
    log("state", redepositLine({ pair, position: position_address, event: counted, mode, capitalSol: cap, pctOnCapital: pctCap, pctOnDeposits: pctDep }));
  }
  let switched = null;
  // Unknown totals (the valuation fell back to the capital) or a capital re-base in progress: the
  // stored basis is left as it is.
  if (totalsKnown && !peek.capital_rebase_pending && Number.isFinite(dep)) {
    const cur = currentPctBasis(peek, dep, mode);
    const history = on && usable && !reRangedByOtherCounters(peek) && Number(peek.amount_sol) > 0 && dep > Number(peek.amount_sol) ? preAdoptionVerdict(peek) : null;
    const noted = peek.pre_adoption_basis;
    if (history && (history.not_applied ? !noted : noted?.mode !== mode) && pnlSol != null && Number.isFinite(Number(pnlSol))) {
      touch();
      const cap = Number(pos.amount_sol);
      pos.pre_adoption_basis = { at: nowIso, deposits_sol: history.deposits_sol, capital_sol: history.capital_sol, ratio: history.ratio, mode, ...(history.not_applied ? { not_applied: history.not_applied } : {}) };
      log("state", preAdoptionLine({ pair: pos.pool_name || position_address.slice(0, 8), position: position_address, history, mode, capitalSol: cap, pctOnCapital: (Number(pnlSol) / cap) * 100, pctOnDeposits: (Number(pnlSol) / dep) * 100 }));
    }
    const prev = peek.pct_basis_last;
    const d = decidePctBasisSwitch(prev, cur);
    // Nothing stored (mode off until now) but references exist: they were set on the deposits.
    const unstored = !(Number(prev?.sol) > 0) && cur.pre_adoption === true && hasPctReferences(peek);
    if (unstored) d.rebase = true;
    if (d.store) {
      touch();
      pos.pct_basis_last = { ...cur, at: nowIso };
      if (d.rebase) {
        rebaseReferencesForBasisSwitch(pos, { usable, pctNow, nowIso, fromSol: unstored ? null : prev.sol, toSol: cur.sol });
        switched = { from: unstored ? null : prev.sol, to: cur.sol };
        const pair = pos.pool_name || position_address.slice(0, 8);
        log("state", `[REDEPOSIT_BASIS] ${pair}: basis switched to ${cur.kind === "capital" ? `the capital ◎${cur.sol.toFixed(4)}` : `Meteora's deposits ◎${cur.sol.toFixed(4)}`} on an open position (was ${unstored ? "Meteora's deposits" : `◎${Number(prev.sol).toFixed(4)}`}${cur.pre_adoption === true ? "; history before adoption" : ""}, redepositBasisMode=${mode}) — references re-based${pos.hold_mode === true ? " (position on HOLD: held high reset)" : ""}`);
      }
    }
  }
  if (pos) save(state);
  return pos ? { counted, switched } : null;
}

/**
 * Record-only (tx-unindexed.js, 2026-12-21): a finished "transaction not yet in Meteora's record"
 * episode that the bot could not explain. `tx_unindexed` = { episodes, flagged_readings, last:
 * { started_at, ended_at, end (indexed | timeout), duration_s (to the first move), open_s (the
 * whole episode), changes, trigger, mode, moved (which of deposits / withdrawals / fees moved
 * first, null on a timeout), from, to (the three totals before → after), moves: [{ at_s, moved,
 * from, to }] (every move; more than one = indexed in steps), settled } } on the position → perf
 * record. No rule reads it. One save per episode.
 */
export function noteTxUnindexedEpisode(position_address, summary, mode = null) {
  if (!position_address || !summary || typeof summary !== "object") return false;
  const state = load();
  const pos = posAt(state, position_address);
  if (!pos || pos.closed) return false;
  const prev = pos.tx_unindexed && typeof pos.tx_unindexed === "object" ? pos.tx_unindexed : null;
  const iso = (ms) => (Number.isFinite(Number(ms)) ? new Date(Number(ms)).toISOString() : null);
  pos.tx_unindexed = {
    episodes: (Number(prev?.episodes) || 0) + 1,
    flagged_readings: (Number(prev?.flagged_readings) || 0) + (Number(summary.flagged_readings) || 0),
    last: {
      started_at: iso(summary.started_at), ended_at: iso(summary.ended_at), end: summary.end ?? null,
      duration_s: Number.isFinite(Number(summary.duration_s)) ? Number(summary.duration_s) : null,
      changes: Number(summary.changes) || 1, trigger: summary.trigger ?? null, mode,
      moved: Array.isArray(summary.moved) ? [...summary.moved] : null,
      from: summary.from && typeof summary.from === "object" ? { ...summary.from } : null,
      to: summary.to && typeof summary.to === "object" ? { ...summary.to } : null,
      // every move of the totals (a second entry = Meteora booked the transaction(s) in steps)
      moves: Array.isArray(summary.moves) ? summary.moves.slice(0, 8).map((m) => ({ at_s: m.at_s, moved: [...(m.moved || [])], from: { ...m.from }, to: { ...m.to } })) : [],
      settled: summary.settled ?? null,
      open_s: Number.isFinite(Number(summary.open_s)) ? Number(summary.open_s) : null,
    },
  };
  save(state);
  return true;
}

/**
 * Perf-record field of the same-range re-deposit tracker: `redeposit_basis` (null when nothing was
 * counted and the account had no history before adoption) — absent altogether while the mode is off and nothing was counted, so off records are
 * byte-identical to before.
 */
export function redepositRecordFields(tracked) {
  const off = redepositBasisMode(config.management) === "off";
  const field = redepositRecordField(tracked, { includePreAdoption: !off });
  if (field == null && off) return {};
  return { redeposit_basis: field };
}

/** Has any %-of-capital reference been set on this position by an earlier reading? (0 % is 0 % on any basis.) */
function hasPctReferences(pos) {
  return pos.trailing_active === true || pos.pending_exit_action != null || pos.pending_peak_pnl_pct != null
    || (Array.isArray(pos.pnl_tick_history) && pos.pnl_tick_history.length > 0)
    || (pos.hold_mode === true && Number(pos.hold_peak_pnl_pct) !== 0) || pos.hold_thin_limit != null || Number(pos.peak_pnl_pct) > 0;
}

function rebaseReferencesForBasisSwitch(pos, { usable = false, pctNow = null, nowIso = new Date().toISOString(), fromSol = null, toSol = null } = {}) {
  pos.trailing_active = false;
  pos.pending_peak_pnl_pct = null;
  pos.pending_peak_confirm_count = 0;
  pos.pending_peak_started_at = null;
  pos.pending_exit_action = null;
  pos.pending_exit_count = 0;
  pos.pending_exit_started_at = null;
  pos.pending_exit_context = null;
  pos.stop_loss_violated_since = null;
  pos.young_stop_violated_since = null;
  pos.twap_guard_deferrals = 0;
  pos.pnl_tick_history = [];
  pos.hold_thin_limit = null;
  resetHoldTakeProfit(pos); // take profit on HOLD: the streak was on the old basis
  // Peak re-based on the next trusted valuation by the evaluator (the hold-release move).
  pos.hold_resume_rebase = true;
  pos.hold_resume_rebase_reason = "redeposit_basis";
  if (pos.hold_mode === true) {
    const cur = Number(pctNow);
    if (usable && pctNow != null && Number.isFinite(cur)) {
      pos.hold_peak_pnl_pct = cur;
      pos.hold_peak_at = nowIso;
      delete pos.hold_peak_reseed;
    } else {
      pos.hold_peak_pnl_pct = null;
      pos.hold_peak_reseed = true; // advanceHoldPeak seeds from the next reading, not the frozen peak
    }
    pos.hold_peak_pending = null;
    pos.hold_giveback_alert_pp = 0;
    pos.hold_giveback_alert_at = null;
  }
  // index.js rescales its valuation reference by from / to once per stamp; hold-observer.js skips that held tick.
  touchAgent(pos, "capital_change");
  pos.pct_basis_switch = { at: nowIso, from_sol: fromSol == null ? null : Number(fromSol), to_sol: Number(toSol) };
}

export function clearPendingFlow(position_address, why = "indexer caught up") {
  const state = load();
  const pos = posAt(state, position_address);
  if (!pos?.pending_flow) return false;
  pos.pending_flow = null;
  save(state);
  log("state", `[PENDING_FLOW] ${pos.pool_name || position_address}: cleared (${why})`);
  return true;
}

/**
 * Infer a clearly-shaped DLMM distribution from normalized per-bin values.
 * Conservative by design: sparse or ambiguous shapes remain `manual` rather than
 * receiving an invented strategy label. Two-sided shapes and spot are judged first,
 * exactly as before 2026-12-18; a ONE-SIDED ladder (every funded bin holds the same
 * asset) is then judged by its trend from the active-bin end to the far end
 * (inferOneSidedShape) — before that date one-sided curve / bid-ask read as manual.
 */
export function inferPositionStrategyFromBins(bins) {
  return inferSymmetricShape(bins) ?? inferOneSidedShape(bins);
}

/**
 * One-sided curve / bid-ask (2026-12-18). The SDK's one-sided distributions (1.9.14,
 * toAmountIntoBins): a SOL ladder below the price is highest at the active bin for Curve and
 * at the far (lowest) bin for BidAsk; a token ladder above the price mirrors it. Only a
 * ladder whose funded bins all hold one asset (`s` "y" = SOL side → the active end is the
 * highest bin; "x" → the lowest; the active bin may hold both) is judged — a partly converted
 * ladder is not guessed. Bins are ordered by bin id when `b` is given. Values are the per-bin
 * value at the bin's own price (constant under conversion), normalized to the largest.
 */
function inferOneSidedShape(bins) {
  if (!Array.isArray(bins) || bins.length < 9) return null;
  const rows = bins.map((bin) => ({ b: Number(bin?.b), v: Number(bin?.v), s: bin?.s }));
  if (rows.some((r) => !Number.isFinite(r.v) || r.v < 0)) return null;
  if (rows.every((r) => Number.isFinite(r.b))) rows.sort((a, b) => a.b - b.b);
  const funded = rows.filter((r) => r.v > 0);
  const hasX = funded.some((r) => r.s === "x");
  const hasY = funded.some((r) => r.s === "y");
  if (hasX === hasY) return null; // two assets (or no side known): not a one-sided ladder
  const values = rows.map((r) => r.v);
  if (values.filter((v) => v > 0.02).length < Math.ceil(values.length * 0.7)) return null;
  const fromActive = hasY ? [...values].reverse() : values; // index 0 = the active-bin end
  const band = Math.max(2, Math.floor(fromActive.length * 0.3));
  const avg = (xs) => xs.reduce((sum, v) => sum + v, 0) / xs.length;
  const near = avg(fromActive.slice(0, band));
  const far = avg(fromActive.slice(-band));
  const dir = near >= far * 1.35 ? -1 : far >= near * 1.35 ? 1 : 0; // -1 falls away from the active end
  if (dir === 0) return null;
  // Mostly monotone in that direction (steps smaller than 0.5 % of the peak are flat).
  let along = 0;
  let steps = 0;
  for (let i = 1; i < fromActive.length; i++) {
    const d = fromActive[i] - fromActive[i - 1];
    if (Math.abs(d) < 0.005) continue;
    steps++;
    if (Math.sign(d) === dir) along++;
  }
  if (steps === 0 || along / steps < 0.75) return null;
  return dir < 0 ? "curve" : "bid_ask";
}

function inferSymmetricShape(bins) {
  if (!Array.isArray(bins) || bins.length < 9) return null;
  const values = bins
    .map((bin) => Number(bin?.v))
    .filter((value) => Number.isFinite(value) && value >= 0);
  if (values.length !== bins.length) return null;
  const nonZero = values.filter((value) => value > 0.02).length;
  if (nonZero < Math.ceil(values.length * 0.7)) return null;

  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  if (!(mean > 0)) return null;
  const variance = values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length;
  const cv = Math.sqrt(variance) / mean;
  if (cv <= 0.14) return "spot";

  const band = Math.max(2, Math.floor(values.length * 0.2));
  const edgeValues = [...values.slice(0, band), ...values.slice(-band)];
  const centreStart = Math.floor((values.length - band * 2) / 2);
  const centreValues = values.slice(centreStart, centreStart + band * 2);
  const edgeMean = edgeValues.reduce((sum, value) => sum + value, 0) / edgeValues.length;
  const centreMean = centreValues.reduce((sum, value) => sum + value, 0) / centreValues.length;
  if (centreMean >= edgeMean * 1.35) return "curve";
  if (edgeMean >= centreMean * 1.35) return "bid_ask";
  return null;
}

function normalizeAssetProfile(profile) {
  if (!profile || typeof profile !== "object") return null;
  const mint = (value) => {
    if (value == null) return null;
    const text = String(value).trim();
    return text || null;
  };
  const symbol = (value) => {
    if (value == null) return null;
    const text = String(value).trim();
    return text || null;
  };
  const decimals = (value) => {
    const n = Number(value);
    return Number.isInteger(n) && n >= 0 && n <= 18 ? n : null;
  };
  const tokenXM = mint(profile.token_x_mint ?? profile.tokenXMint);
  const tokenYM = mint(profile.token_y_mint ?? profile.tokenYMint);
  if (!tokenXM && !tokenYM) return null;
  return {
    token_x_mint: tokenXM,
    token_y_mint: tokenYM,
    token_x_symbol: symbol(profile.token_x_symbol ?? profile.tokenXSymbol),
    token_y_symbol: symbol(profile.token_y_symbol ?? profile.tokenYSymbol),
    token_x_decimals: decimals(profile.token_x_decimals ?? profile.tokenXDecimals),
    token_y_decimals: decimals(profile.token_y_decimals ?? profile.tokenYDecimals),
    source: symbol(profile.source) || "unknown",
    validated_at: profile.validated_at || profile.validatedAt || null,
  };
}

function pairNamesMatch(left, right) {
  return String(left || "").trim().replace(/\//g, "-").toUpperCase()
    === String(right || "").trim().replace(/\//g, "-").toUpperCase();
}

function comparableAssetProfile(profile) {
  if (!profile || typeof profile !== "object") return null;
  const { source: _source, validated_at: _validatedAt, ...identity } = profile;
  return identity;
}

function recentDeploymentStrategy(state, position) {
  const events = Array.isArray(state.recentEvents) ? state.recentEvents : [];
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event?.action !== "deploy" || event.position !== position) continue;
    const strategy = normalizePositionStrategy(event.strategy);
    if (strategy && strategy !== "manual") {
      return { strategy, at: event.ts || null, source: "bot_deploy_event" };
    }
  }
  return null;
}

function sanitizeStoredText(text, maxLen = MAX_INSTRUCTION_LENGTH) {
  if (text == null) return null;
  const cleaned = String(text)
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/[<>`]/g, "")
    .trim()
    .slice(0, maxLen);
  return cleaned || null;
}

const STATE_BACKUP_FILE = dataPath("state.json.bak");
const STATE_TMP_FILE = dataPath("state.json.tmp");

function parseStateFile(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function emptyState() {
  return { positions: {}, recentEvents: [], lastUpdated: null };
}

// ─── Persistence engine ────────────────────────────────────────
//
// Two backends, selected by PERSIST_BACKEND (db/pool.js usePg()):
//   • json — the legacy atomic file (default; behaviour unchanged)
//   • pg   — a single-row jsonb document in Postgres (state_doc)
//
// Both are fronted by an in-process cache so the 25 exported accessors stay
// SYNCHRONOUS (callers don't change). Mutations update the cache synchronously
// then enqueue an ordered async persist; the ordering serialises writes so
// concurrent async mutations can't clobber each other. The single live PM2
// `meridian` process is the sole writer (auxiliary writers are stopped /
// read-only), so the cache is authoritative within the process.

let _cache = null;
let _writeChain = Promise.resolve();

/** Read the full state from the JSON file, recovering from backup on corruption. */
function loadFromFile() {
  if (!fs.existsSync(STATE_FILE)) return emptyState();
  try {
    return parseStateFile(STATE_FILE);
  } catch (err) {
    log("state_error", `Failed to read state.json: ${err.message}`);
    recordError("state_corruption", `Failed to read state.json: ${err.message}`);
    if (fs.existsSync(STATE_BACKUP_FILE)) {
      try {
        const recovered = parseStateFile(STATE_BACKUP_FILE);
        log("state_error", "Recovered state from state.json.bak after corruption");
        recordError("state_recovered", "Recovered position state from backup");
        return recovered;
      } catch (bakErr) {
        recordError("state_corruption", `Backup also unreadable: ${bakErr.message}`);
      }
    }
    // Preserve the corrupt file for forensics and HALT rather than silently
    // returning empty positions — an empty load would make the agent forget
    // every live on-chain position and stop managing real capital.
    try {
      fs.renameSync(STATE_FILE, dataPath(`state.json.corrupt-${Date.now()}`));
    } catch { /* ignore */ }
    throw new Error(
      "state.json is corrupt and no usable backup exists — refusing to start with empty positions. " +
        "Inspect the saved state.json.corrupt-* file and restore manually."
    );
  }
}

/** Atomic file write: temp file + rename, with a rolling .bak. */
function persistToFile(state) {
  const json = JSON.stringify(state, null, 2);
  fs.writeFileSync(STATE_TMP_FILE, json);
  if (fs.existsSync(STATE_FILE)) {
    try { fs.copyFileSync(STATE_FILE, STATE_BACKUP_FILE); } catch { /* ignore */ }
  }
  fs.renameSync(STATE_TMP_FILE, STATE_FILE);
}

// ─── Normalized pg projection ──────────────────────────────────
//
// Under pg, state is stored as real rows:
//   • positions       — one row per position; full object in `data` jsonb plus
//                        promoted columns for querying. `data` is authoritative
//                        (lossless), columns are denormalized for queries/Phase 5.
//   • position_events  — append-only audit log of deploy/close/rebalance events.
//   • state_meta       — singletons: baseline, cumulative_gas_sol,
//                        _lastBriefingDate, recentEvents, lastUpdated.
// The legacy single-row state_doc is retained untouched as a rollback snapshot.

// ─── Write efficiency (2026-12-01, efficiency review P2) ───────────────────────
//
// Every save() used to JSON.stringify EVERY position (≈ 1,600 rows, ≈ 7 MB, all but a
// handful closed and never changing) to find the changed ones, and upserted all seven
// state_meta keys whether they changed or not — about once per open position per 5 s
// poller tick. Now:
//   • positions: an OPEN row, a row never persisted, a row whose object was replaced, a
//     row last persisted while open and a row MARKED within the last STATE_TOUCH_WATCH_MS
//     are diffed exactly as before. A closed row already persisted as closed and not
//     marked is skipped. Rows are marked by posAt() — the only way this module looks a
//     position up by address for a caller that may write (getTrackedPosition included, so
//     a live reference handed to another module marks its row too) — and by explicit
//     touchPosition() where a loop mutates a row it reached by iteration.
//     peekTrackedPosition() is the read-only lookup that does not mark (bulk readers).
//   • verification pass (the old diff of every row): at least every
//     STATE_FULL_VERIFY_INTERVAL_MS — from a save, and in the agent from an unref'd timer
//     (startStatePersistVerifier, index.js boot) so it does not depend on traffic; a row it
//     finds changed that the fast path skipped is written and logged loudly.
//   • state_meta: a save upserts a key only when its serialised value differs from the one
//     this process last persisted (or read at initState). lastUpdated rides along with any
//     other write, else at most every STATE_LAST_UPDATED_PERSIST_MS.
//   • clobber race (CLAUDE.md): the AGENT re-asserts all seven keys on every verification
//     pass (≤ 60 s) and in its shutdown flush (flushState({ agentShutdown: true })), so an
//     external write while it runs loses within 60 s or at the restart — as it lost to the
//     next save before 2026-12-01. Any other process (the CLI) writes only keys it changed
//     itself, and its flushState() only awaits the write chain: a read-only command writes
//     nothing at exit.
//   • a save with nothing to write sends no transaction.
export const STATE_FULL_VERIFY_INTERVAL_MS = 60_000;
export const STATE_LAST_UPDATED_PERSIST_MS = 30_000;
export const STATE_TOUCH_WATCH_MS = 10 * 60_000;

// Backend seam: production uses db/pool.js; tests inject a fake (__setStatePersistenceForTests).
const _defaultDb = { usePg, query, withTransaction };
let _db = _defaultDb;
let _now = () => Date.now();
let _legacyFullPersist = false; // tests only: the pre-2026-12-01 behaviour (diff every row, write every key)

const _lastPersisted = new Map();   // position_address -> JSON string last handed to the DB
const _persistedRef = new Map();    // position_address -> the object that JSON was taken from
const _persistedClosed = new Set(); // position_address whose last persisted JSON was a closed row
const _watch = new Map();           // position_address -> ms until which save() keeps diffing it
const _metaPersisted = new Map();   // state_meta key -> JSON string last handed to the DB
let _lastUpdatedPersistedAt = 0;
let _lastFullVerifyAt = 0;
let _pendingEvents = [];            // events queued by pushEvent for position_events
// The agent (index.js boot) re-asserts every state_meta key on each verification pass, so an
// external write while it runs is overwritten within STATE_FULL_VERIFY_INTERVAL_MS (clobber race).
let _reassertMetaOnVerify = false;
let _verifier = null;               // { handle, clear } of the running verification timer
let _onSaveForTests = null;         // tests only: observes the cache at every pg save (reference differential)
const _stats = newPersistStats();

function newPersistStats() {
  return {
    saves: 0, transactions: 0, empty_saves: 0, full_passes: 0, timer_passes: 0, meta_reasserts: 0,
    rows_serialised: 0, rows_skipped: 0, position_rows_written: 0, position_rows_deleted: 0,
    meta_rows_written: 0, events_written: 0, missed_marks: 0,
    last: null, // { serialised, skipped, upserts, meta_keys, full }
  };
}

/** Counters of the pg persistence path (tests, diagnostics). */
export function statePersistStats() {
  return { ..._stats, last: _stats.last ? { ..._stats.last } : null, watched: _watch.size, verifier_running: _verifier != null };
}

/** Look a position up WITHOUT marking it (iteration / read-only lineage walks only). */
function rawPos(state, address) {
  return state.positions[address];
}

/**
 * Keep save() diffing this row for the next STATE_TOUCH_WATCH_MS. Only the pg backend reads
 * the marks (the json backend writes the whole file), so nothing is recorded there.
 */
function touchPosition(address, nowMs = _now()) {
  if (address == null || !_db.usePg()) return;
  _watch.set(String(address), nowMs + STATE_TOUCH_WATCH_MS);
}

/** THE lookup of a position by address: marks the row so its changes are persisted. */
function posAt(state, address) {
  const pos = state.positions[address];
  if (pos) touchPosition(address);
  return pos;
}

function forgetPersisted(address) {
  _lastPersisted.delete(address);
  _persistedRef.delete(address);
  _persistedClosed.delete(address);
}

function notePersisted(address, obj, json) {
  _lastPersisted.set(address, json);
  _persistedRef.set(address, obj);
  if (obj?.closed === true) _persistedClosed.add(address);
  else _persistedClosed.delete(address);
}

function resetPersistBookkeeping(nowMs = _now()) {
  _lastPersisted.clear();
  _persistedRef.clear();
  _persistedClosed.clear();
  _watch.clear();
  _metaPersisted.clear();
  _pendingEvents = [];
  _lastUpdatedPersistedAt = nowMs;
  _lastFullVerifyAt = nowMs;
}

/**
 * Tests only: inject the backend ({ usePg, query, withTransaction }), a clock, the legacy
 * (pre-2026-12-01) write mode and an observer of every pg save. Resets the cache, all
 * bookkeeping, the verification timer and the agent's re-assertion mode.
 */
export function __setStatePersistenceForTests({ db = null, now = null, legacy = false, onSave = null } = {}) {
  stopStatePersistVerifier();
  _reassertMetaOnVerify = false;
  _onSaveForTests = typeof onSave === "function" ? onSave : null;
  _db = db ? { ..._defaultDb, ...db } : _defaultDb;
  _now = typeof now === "function" ? now : () => Date.now();
  _legacyFullPersist = !!legacy;
  _cache = null;
  _writeChain = Promise.resolve();
  resetPersistBookkeeping(0);
  Object.assign(_stats, newPersistStats());
}

const META_KEYS = ["baseline", "cumulative_gas_sol", "_lastBriefingDate", "recentEvents", "lastUpdated", "_screeningStarvation", "_deferredExitSwaps", "_positionAgent"];

export function positionColumns(obj) {
  return {
    pool_address: obj.pool ?? null,
    base_mint: obj.base_mint ?? obj.signal_snapshot?.base_mint ?? null,
    pair: obj.pool_name ?? null,
    lower_bin: obj.bin_range?.min ?? null,
    upper_bin: obj.bin_range?.max ?? null,
    strategy: obj.strategy ?? null,
    deployed_at: obj.deployed_at ?? null,
    out_of_range_at: obj.out_of_range_since ?? null,
    gas_sol: obj.total_gas_sol ?? obj.gas_cost_sol ?? null,
    note: obj.instruction ?? null,
    closed: !!obj.closed,
    closed_at: obj.closed_at ?? null,
  };
}

async function hydrateFromPg(metaRead = null) {
  const posRes = await _db.query("SELECT data FROM positions");
  if (posRes.rows.length === 0) {
    // One-time fallback: positions table empty but the pre-normalization
    // state_doc may still hold data. Hydrate from it so nothing is lost; the
    // next save() projects it into the normalized tables.
    const docRes = await _db.query("SELECT doc FROM state_doc WHERE id = 1");
    const doc = docRes.rows[0]?.doc;
    if (doc && doc.positions && Object.keys(doc.positions).length) {
      log("state", "Normalized tables empty — hydrating cache from legacy state_doc (one-time)");
      return { ...emptyState(), ...doc };
    }
  }
  const positions = {};
  for (const row of posRes.rows) {
    const obj = row.data;
    if (obj && obj.position) positions[obj.position] = obj;
  }
  const metaRes = await _db.query("SELECT key, value FROM state_meta WHERE key = ANY($1)", [META_KEYS]);
  const meta = {};
  for (const row of metaRes.rows) meta[row.key] = row.value;
  // What the table holds now = what was last persisted (save() writes a key only when it differs).
  if (metaRead) for (const row of metaRes.rows) metaRead.set(row.key, JSON.stringify(row.value ?? null));
  return {
    positions,
    recentEvents: Array.isArray(meta.recentEvents) ? meta.recentEvents : [],
    baseline: meta.baseline ?? undefined,
    cumulative_gas_sol: meta.cumulative_gas_sol ?? undefined,
    _lastBriefingDate: meta._lastBriefingDate ?? undefined,
    lastUpdated: meta.lastUpdated ?? null,
    _screeningStarvation: meta._screeningStarvation ?? undefined,
    // ⚠️ A state_meta singleton must be listed in THREE places or it silently
    // round-trips to null: (1) META_KEYS, (2) this initState reconstruction —
    // an explicit whitelist, so an unlisted key is read into `meta` and then
    // dropped from the cache — and (3) the `metaValues` object built in
    // enqueuePgPersist() (called by save()), which is what persistNormalized writes. Missing (2)
    // or (3) writes null on the very next save. Verified the hard way on
    // _deferredExitSwaps (2026-07-27): a value seeded with the agent stopped
    // flushed OK and read back null after start, twice.
    _deferredExitSwaps: meta._deferredExitSwaps ?? undefined,
    _positionAgent: meta._positionAgent ?? undefined, // close times, tripwire (close-runner.js)
  };
}

/**
 * Initialise the in-process cache. MUST be awaited once at process startup
 * before any state accessor is used when the pg backend is active (Postgres
 * can't be read synchronously). For the json backend this is optional — load()
 * lazily reads the file — but calling it everywhere keeps startup uniform.
 */
export async function initState() {
  if (_db.usePg()) {
    const metaRead = new Map();
    _cache = await hydrateFromPg(metaRead);
    resetPersistBookkeeping(_now());
    for (const [addr, obj] of Object.entries(_cache.positions)) {
      notePersisted(addr, obj, JSON.stringify(obj));
    }
    for (const [key, json] of metaRead) _metaPersisted.set(key, json);
  } else {
    _cache = loadFromFile();
  }
  return _cache;
}

export async function ensureStateInitialized() {
  if (!_cache) {
    await initState();
  }
}

/** Synchronous accessor used by every exported function. Returns the live cache. */
function load() {
  if (_cache) return _cache;
  if (_db.usePg()) {
    throw new Error(
      "state cache not initialised — call `await initState()` at startup before using state (pg backend)."
    );
  }
  // json backend can populate the cache lazily without async.
  _cache = loadFromFile();
  return _cache;
}

// Open-pool listener (2026-12-01): tools/socket-monitor.js registers one callback that is invoked
// (synchronously, schedule-only, never throws into save) when the SET of pools with an open tracked
// position may have changed. A callback rather than an import keeps state.js free of the monitor.
//
// Cost: O(1) on a save that changed no row's existence or `closed` flag. Every place in this module
// that creates a row (trackPosition) or writes `closed` calls markOpenPoolsDirty() (a structural
// test keeps it that way); a replaced cache object (initState, a lazy json load) is noticed by
// reference in save(). Only a save after such a mark computes the open-pool set (one pass over the
// rows, a few times a day) and calls the listener when the set changed, with { gained } = a pool
// that was not open before. A mutation that bypasses these points (none exist; a test could) is
// still caught by the monitor's 60 s backstop.
let _openPoolsListener = null;
let _openPoolsDirty = true;
let _openPoolsCacheRef = null;
let _openPoolsLast = null; // Set of open pools at the last computation (null = unknown)
const _openPoolsStats = { saves: 0, passes: 0, notified: 0 };

export function setOpenPoolsListener(fn) {
  _openPoolsListener = typeof fn === "function" ? fn : null;
  _openPoolsLast = null; // the first save after registering reports once; the listener is idempotent
  _openPoolsDirty = true;
}

/** A row was created or its `closed` flag written: the next save recomputes the open-pool set. */
function markOpenPoolsDirty() {
  _openPoolsDirty = true;
}

/** Counters of the save() hook (tests: a pnl-only save does no per-row work). */
export function openPoolsHookStats() {
  return { ..._openPoolsStats, dirty: _openPoolsDirty };
}

function noteOpenPoolsChanged(state) {
  try {
    _openPoolsStats.saves++;
    if (state !== _openPoolsCacheRef) { _openPoolsCacheRef = state; _openPoolsDirty = true; }
    if (!_openPoolsListener || !_openPoolsDirty) return;
    _openPoolsDirty = false;
    _openPoolsStats.passes++;
    const pools = new Set();
    for (const p of getTrackedPositions(true)) { // _cache is already the new state (read, no persistence mark)
      if (p && typeof p.pool === "string" && p.pool) pools.add(p.pool);
    }
    const prev = _openPoolsLast;
    _openPoolsLast = pools;
    let gained = false;
    let changed = prev == null || prev.size !== pools.size;
    for (const pool of pools) if (!prev || !prev.has(pool)) { gained = true; changed = true; }
    if (!changed) return;
    _openPoolsStats.notified++;
    _openPoolsListener({ gained });
  } catch { /* a listener fault never breaks a state write */ }
}

/** Enqueue an ordered persist of the current cache. Never overlaps a prior write. */
function save(state) {
  const nowMs = _now();
  state.lastUpdated = new Date(nowMs).toISOString();
  _cache = state;
  noteOpenPoolsChanged(state);
  if (_db.usePg()) {
    if (_onSaveForTests) _onSaveForTests(state);
    enqueuePgPersist(state, { nowMs });
  } else {
    // json backend stays fully synchronous (identical to legacy behaviour).
    try {
      persistToFile(state);
    } catch (err) {
      log("state_error", `Failed to write state.json: ${err.message}`);
      recordError("state_corruption", `Failed to write state.json: ${err.message}`);
    }
  }
}

/**
 * Diff the cache against what was last handed to Postgres and chain one transaction with the
 * difference (none when nothing changed). Synchronous up to the enqueue, so the write captures
 * this instant. See "Write efficiency" above for which rows are diffed.
 */
function enqueuePgPersist(state, { nowMs = _now(), forceFull = false, forceMeta = false, fromSave = true } = {}) {
  if (fromSave) _stats.saves++;
  const full = _legacyFullPersist || forceFull || nowMs - _lastFullVerifyAt >= STATE_FULL_VERIFY_INTERVAL_MS;
  // Every key is written: the agent's verification pass / shutdown flush, or the legacy mode.
  const reassertMeta = _legacyFullPersist || forceMeta || (full && _reassertMetaOnVerify);
  if (reassertMeta && !_legacyFullPersist) _stats.meta_reasserts++;
  for (const [addr, until] of _watch) if (until <= nowMs) _watch.delete(addr);

  const positions = state.positions;
  const upserts = [];
  const missed = [];
  let serialised = 0;
  let skipped = 0;
  for (const addr of Object.keys(positions)) {
    const obj = positions[addr];
    const fastSkip = _persistedClosed.has(addr) && obj?.closed === true
      && _persistedRef.get(addr) === obj && !_watch.has(addr);
    if (fastSkip && !full) { skipped++; continue; }
    const j = JSON.stringify(obj);
    serialised++;
    if (_lastPersisted.get(addr) !== j) {
      upserts.push({ addr, obj, j, cols: positionColumns(obj) });
      if (fastSkip) missed.push(addr);
    } else if (_persistedRef.get(addr) !== obj) {
      notePersisted(addr, obj, j); // the table already holds exactly this content
    }
  }
  const removed = [..._lastPersisted.keys()].filter((a) => !Object.prototype.hasOwnProperty.call(positions, a));
  if (full) {
    _lastFullVerifyAt = nowMs;
    _stats.full_passes++;
    if (missed.length && !_legacyFullPersist) {
      _stats.missed_marks += missed.length;
      const names = missed.slice(0, 5).map((a) => `${positions[a]?.pool_name || "?"} ${a.slice(0, 8)}`).join(", ");
      log("state_error", `[STATE_PERSIST] verification pass found ${missed.length} closed position row(s) changed without being marked (posAt / touchPosition) — written now: ${names}${missed.length > 5 ? ", …" : ""}`);
      recordError("state_persist_unmarked", `${missed.length} unmarked closed-row change(s): ${names}`);
    }
  }

  const events = _pendingEvents;
  _pendingEvents = [];
  const metaValues = {
    baseline: state.baseline ?? null,
    cumulative_gas_sol: state.cumulative_gas_sol ?? null,
    _lastBriefingDate: state._lastBriefingDate ?? null,
    recentEvents: state.recentEvents ?? [],
    lastUpdated: state.lastUpdated,
    _screeningStarvation: state._screeningStarvation ?? null,
    _positionAgent: state._positionAgent ?? null,
    _deferredExitSwaps: state._deferredExitSwaps ?? null,
  };
  const meta = {}; // key -> JSON string to upsert
  for (const key of META_KEYS) {
    if (key === "lastUpdated") continue;
    const json = JSON.stringify(metaValues[key] ?? null);
    if (reassertMeta || _metaPersisted.get(key) !== json) meta[key] = json;
  }
  const other = upserts.length + removed.length + events.length + Object.keys(meta).length;
  const lastUpdatedJson = JSON.stringify(metaValues.lastUpdated ?? null);
  if (reassertMeta || other > 0
      || (nowMs - _lastUpdatedPersistedAt >= STATE_LAST_UPDATED_PERSIST_MS
          && _metaPersisted.get("lastUpdated") !== lastUpdatedJson)) {
    meta.lastUpdated = lastUpdatedJson;
  }
  const metaKeys = Object.keys(meta);
  _stats.rows_serialised += serialised;
  _stats.rows_skipped += skipped;
  _stats.last = { serialised, skipped, upserts: upserts.length, meta_keys: metaKeys, full };
  if (!_legacyFullPersist && other === 0 && metaKeys.length === 0) {
    _stats.empty_saves++;
    return;
  }

  // Optimistically advance change-tracking; on failure, roll back so the next
  // mutation retries the affected rows and keys.
  for (const u of upserts) notePersisted(u.addr, u.obj, u.j);
  for (const a of removed) forgetPersisted(a);
  for (const key of metaKeys) _metaPersisted.set(key, meta[key]);
  const wroteLastUpdated = metaKeys.includes("lastUpdated");
  if (wroteLastUpdated) _lastUpdatedPersistedAt = nowMs;
  _stats.transactions++;
  _stats.position_rows_written += upserts.length;
  _stats.position_rows_deleted += removed.length;
  _stats.meta_rows_written += metaKeys.length;
  _stats.events_written += events.length;

  _writeChain = _writeChain
    .then(() => persistNormalized({ upserts, removed, events, meta }))
    .catch((err) => {
      for (const u of upserts) forgetPersisted(u.addr); // force retry next time
      for (const key of metaKeys) _metaPersisted.delete(key);
      if (wroteLastUpdated) _lastUpdatedPersistedAt = 0;
      log("state_error", `Failed to persist state to Postgres: ${err.message}`);
      recordError("state_corruption", `Failed to persist state to Postgres: ${err.message}`);
    });
}

async function persistNormalized({ upserts, removed, events, meta }) {
  await _db.withTransaction(async (client) => {
    for (const u of upserts) {
      const c = u.cols;
      await client.query(
        `INSERT INTO positions
           (position_address, pool_address, base_mint, pair, lower_bin, upper_bin,
            strategy, deployed_at, out_of_range_at, gas_sol, note, closed, closed_at, data, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb, now())
         ON CONFLICT (position_address) DO UPDATE SET
           pool_address=EXCLUDED.pool_address, base_mint=EXCLUDED.base_mint, pair=EXCLUDED.pair,
           lower_bin=EXCLUDED.lower_bin, upper_bin=EXCLUDED.upper_bin, strategy=EXCLUDED.strategy,
           deployed_at=EXCLUDED.deployed_at, out_of_range_at=EXCLUDED.out_of_range_at,
           gas_sol=EXCLUDED.gas_sol, note=EXCLUDED.note, closed=EXCLUDED.closed,
           closed_at=EXCLUDED.closed_at, data=EXCLUDED.data, updated_at=now()`,
        [u.addr, c.pool_address, c.base_mint, c.pair, c.lower_bin, c.upper_bin, c.strategy,
         c.deployed_at, c.out_of_range_at, c.gas_sol, c.note, c.closed, c.closed_at, u.j]
      );
    }
    for (const addr of removed) {
      await client.query("DELETE FROM positions WHERE position_address = $1", [addr]);
    }
    for (const ev of events) {
      const { ts, action, position, ...payload } = ev;
      await client.query(
        "INSERT INTO position_events (position_address, kind, payload, created_at) VALUES ($1,$2,$3::jsonb,$4)",
        [position ?? null, action ?? "event", JSON.stringify(payload), ts ?? new Date().toISOString()]
      );
    }
    for (const key of META_KEYS) {
      if (!Object.prototype.hasOwnProperty.call(meta, key)) continue; // unchanged since the last write
      await client.query(
        "INSERT INTO state_meta (key, value, updated_at) VALUES ($1,$2::jsonb,now()) " +
          "ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()",
        [key, meta[key]]
      );
    }
  });
}

/**
 * Persist the agent's wallet address as a state_meta singleton so read-only
 * consumers (e.g. the dashboard) can resolve it from the DB instead of a stale
 * file. pg-only and write-once-ish (static value); no-op under the json backend.
 */
export async function persistWalletAddress(address) {
  if (!_db.usePg() || !address) return;
  try {
    await _db.query(
      "INSERT INTO state_meta (key, value, updated_at) VALUES ('walletAddress', $1::jsonb, now()) " +
        "ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()",
      [JSON.stringify(address)]
    );
  } catch (err) {
    log("state_warn", `Failed to persist wallet address to state_meta: ${err.message}`);
  }
}

/**
 * Await all pending async persists. Call before process exit.
 *
 * Default (CLI, scripts, live callers such as the skim persist and the adopted-strategy
 * hydration): ONLY awaits the ordered write chain — what this process saved is durable once it
 * resolves, and a process that never mutated state issues no statement at all (as before
 * 2026-12-01). It never re-asserts state_meta from this process's possibly stale snapshot.
 *
 * `{ agentShutdown: true }` — from shutdown() in index.js, and honoured ONLY in the agent process
 * (the one that started the verifier; in any other process, e.g. an interrupted `cli.js manage`, it
 * behaves exactly like flushState(); json backend unchanged): first queues a full
 * verification pass (any changed row the fast path skipped) that upserts every state_meta key
 * from the cache, current lastUpdated included. That keeps the agent-side clobber race as it was
 * before 2026-12-01 (an external write made while the agent ran does not survive its restart).
 */
export async function flushState({ agentShutdown = false } = {}) {
  // Honoured only in the process that started the verifier (the agent): index.js registers its
  // SIGINT/SIGTERM handler in every process that imports it (cli.js screen / manage / start), and
  // such a process must not re-assert its start-up copy over the live agent's values. The flag
  // outlives stopStatePersistVerifier(), which shutdown() calls just before this flush.
  if (agentShutdown && _reassertMetaOnVerify && _cache && _db.usePg()) {
    enqueuePgPersist(_cache, { forceFull: true, forceMeta: true, fromSave: false });
  }
  await _writeChain;
}

/**
 * One verification pass outside save() (the timer's tick): full row diff + the agent's re-assertion
 * of every state_meta key, through the same ordered write chain. Never throws.
 */
function runStatePersistVerification() {
  try {
    if (!_cache || !_db.usePg()) return false;
    _stats.timer_passes++;
    enqueuePgPersist(_cache, { forceFull: true, fromSave: false });
    return true;
  } catch (err) {
    try { log("state_error", `[STATE_PERSIST] verification pass failed: ${err.message}`); } catch { /* never throw */ }
    return false;
  }
}

/**
 * The agent's verification timer (index.js boot, pg backend only): every
 * STATE_FULL_VERIFY_INTERVAL_MS a full pass runs whether or not anything saved — an unmarked change
 * is persisted (and logged) within the interval, and every state_meta key is re-asserted, so an
 * external write is healed within the interval. The timer is unref'd. Not started under the json
 * backend, nor by the CLI. Tests inject `setIntervalFn` / `clearIntervalFn`.
 */
export function startStatePersistVerifier({ intervalMs = STATE_FULL_VERIFY_INTERVAL_MS, setIntervalFn = setInterval, clearIntervalFn = clearInterval } = {}) {
  if (!_db.usePg()) return false;
  stopStatePersistVerifier();
  _reassertMetaOnVerify = true;
  const handle = setIntervalFn(() => { runStatePersistVerification(); }, intervalMs);
  try { handle?.unref?.(); } catch { /* fake timers */ }
  _verifier = { handle, clear: clearIntervalFn };
  return true;
}

/** Stop the verification timer (shutdown, tests). The re-assertion mode stays as it was. */
export function stopStatePersistVerifier() {
  if (!_verifier) return;
  try { _verifier.clear(_verifier.handle); } catch { /* never throw */ }
  _verifier = null;
}

// ─── Position Registry ─────────────────────────────────────────

/**
 * Base token creation time at track time (2026-11-28, young-token exemption of the thin-pool
 * hold limit): the executor-injected ISO when valid; else, for a BOT deploy that only carries
 * the screening's floored `token_age_hours`, derived as deployed_at − (age + 1) h — the upper
 * bound of a floored age, so a derived value never reads younger than the floor allows. Adopted
 * rows are never derived (the enricher / the management cycle fill them from the pool row).
 */
function initialBaseTokenCreated({ iso, source, ageHours, adopted, deployedAtIso, nowMs = Date.now() }) {
  const ms = typeof iso === "string" ? Date.parse(iso) : NaN;
  if (validTokenCreatedMs(ms, nowMs) != null) {
    return { base_token_created_at: new Date(ms).toISOString(), base_token_created_source: typeof source === "string" && source ? source : "meteora" };
  }
  if (!adopted && typeof ageHours === "number" && Number.isFinite(ageHours) && ageHours >= 0) {
    const derived = Date.parse(deployedAtIso) - (ageHours + 1) * 3_600_000;
    if (validTokenCreatedMs(derived, nowMs) != null) {
      return { base_token_created_at: new Date(derived).toISOString(), base_token_created_source: "derived_token_age_hours" };
    }
  }
  return { base_token_created_at: null, base_token_created_source: null };
}

/** The registry row of a new position. Pure: trackPosition stores it. */
function newTrackedRow({
  position,
  pool,
  pool_name,
  strategy,
  bin_range = {},
  amount_sol,
  amount_x = 0,
  active_bin,
  bin_step,
  volatility,
  fee_tvl_ratio,
  organic_score,
  initial_value_usd,
  signal_snapshot = null,
  entry_mcap = null,
  entry_tvl = null,
  entry_volume = null,
  entry_holders = null,
  fee_efficiency = null,
  organic_momentum = null,
  token_age_hours = null,
  // Base token's creation time (ISO; executor-injected from Meteora token_x.created_at) — read by
  // the thin-pool hold limit's young-token exemption (hold-thin-limit.js youngTokenStatus).
  base_token_created_at = null,
  base_token_created_source = null,
  lazy = false,
  gas_cost_sol = 0,
  // Scout tier: sub-TVL-floor history-building position (executor-derived,
  // size clamped to scoutSizeSol). Flows to the perf record on close.
  scout = false,
  // Probe tier (plan #12, retired 2026-10-10): no new deploy sets it; the field is
  // kept for positions already open and for the perf-record history.
  probe = false,
  // Lower-conviction deploy (2026-10-10, replaces the probe tier): sized at the
  // minimum deploy amount by the executor. Flows to the perf record on close.
  low_conviction = false,
  // Plan #12: pool price change over the screening timeframe at entry (executor-
  // captured; adoption enricher fills it for manual positions). Backtest input
  // for the "don't chase" rule.
  entry_price_change_pct = null,
  // 24h pump gate capture (pump-gate.js, 2026-09-29): 24h change at entry + shadow verdict.
  entry_price_change_24h_pct = null,
  pump_gate_would_skip = null,
  // Fee-versus-loss edge capture (fee-edge.js, 2026-10-04): edge at entry + shadow verdict.
  entry_fee_edge = null,
  fee_edge_gate_would_skip = null,
  // Post-win cooling gate capture (reentry-gate.js, 2026-10-02): the pool's previous close + verdict.
  prev_close_pct = null,
  prev_close_gap_min = null,
  reentry_gate_would_skip = null,
  // Post-stop cooldown (post-stop-cooldown.js, 2026-11-08): executor-stamped on a new deploy —
  // until when the pool was inside the cooldown after a bot stop-class close (ISO) + the verdict.
  post_stop_block_until = null,
  post_stop_gate_would_skip = null,
  // First-entry probation (first-entry-probation.js, 2026-10-17): executor-stamped on a new bot
  // deploy — no bot close of this pool in the prior 12 h. null (adopted rows, rebalance children)
  // = never on probation. first_entry_strict / organic_score_exact_75 are capture only.
  first_entry = null,
  first_entry_strict = null,
  organic_score_exact_75 = null,
  // Entry-range capture (pump-gate.js, 2026-10-02): price vs the pool's last ≤ 24 h low/high/first open + pool age.
  entry_pool_age_h = null,
  entry_runup_from_low_pct = null,
  entry_off_high_pct = null,
  entry_vs_first_open_pct = null,
  // Plan #12 phase 3: admission lane ("steady" = width hint applied). Analytics only.
  lane = null,
  initial_base_ratio_pct = null,
  // Asset-aware position identity. Normal bot deployments populate this on the
  // first RPC valuation tick; adopted/manual positions receive it during adoption
  // and enrichment before automatic management is armed.
  asset_profile = null,
  // ── Adoption overrides (see adoptOrphanPosition) ──────────────────────────
  // A normal deploy leaves these at their defaults; adopting an orphaned
  // on-chain position uses them to backdate deploy time, seed a note, flag the
  // row as adopted, populate the promoted base_mint column, and log the right
  // event kind — all while reusing this single record shape.
  base_mint = null,
  deployed_at = null,
  initial_note = null,
  adopted = false,
  strategy_source = null,
  management_profile = null,
  rebalance_count = 0,
  parent_position = null,
  cumulative_fees_claimed_sol = 0,
  cumulative_fees_claimed_true_usd = 0,
  total_fees_claimed_sol = 0,
  total_fees_claimed_true_usd = 0,
  // Degen lane (tvl-lane.js): a rebalance child inherits its parent's frozen lane; every other
  // row is stamped from entry_tvl here, or later (stampTvlLane) when entry_tvl arrives.
  tvl_lane = null,
  // Top Performers lists behind this entry (top-lists.js) → top_lists / top_lists_only; record only.
  top_source = null,
  // Plan #15: Meteora lifetime deposits/withdrawals/fees of the account at
  // adoption time. Close paths subtract it so an adopted operator account's
  // recorded PnL covers the bot-managed span only (see applyAdoptionBasis).
  adoption_basis = null,
  // DLMM Pro (venues/dlmm-pro/venue.js): venue, nft_mint, price_range and, for a position that
  // was already open at the release, the hold. Set at adoption only; absent on DLMM rows.
  pro_fields = null,
  // Run-up entry (runup-entry.js, 2026-12-28): entry_shape + runup_entry + its entry cost and
  // leftover, or runup_entry_shadow; absent on every other deploy.
  runup_fields = null,
}) {
  const deployedAtIso = deployed_at || new Date().toISOString();
  const storedStrategy = normalizePositionStrategy(strategy) || strategy || null;
  const storedStrategySource = strategy_source || (adopted ? "manual_adoption" : "bot_deploy");
  const tvlLane = degenLaneConfig(config.screening).mode === "off" ? null : (tvl_lane || tvlLaneOf(entry_tvl, config.screening, { adopted, strategy_source: storedStrategySource }));
  return {
    position,
    pool,
    pool_name,
    base_mint: base_mint || signal_snapshot?.base_mint || null,
    strategy: storedStrategy,
    // Keep provenance separate from the display strategy so an adopted bot
    // deployment cannot be confused with a position created in the wallet UI.
    strategy_source: storedStrategySource,
    management_profile: management_profile || configuredManagementProfile(pool),
    management_profile_source: management_profile
      ? "explicit"
      : (configuredManagementProfile(pool) ? "config_pool" : null),
    asset_profile: normalizeAssetProfile(asset_profile),
    bin_range,
    amount_sol,
    amount_x,
    active_bin_at_deploy: active_bin,
    bin_step,
    volatility,
    fee_tvl_ratio,
    initial_fee_tvl_24h: fee_tvl_ratio,
    organic_score,
    initial_value_usd,
    entry_mcap,
    entry_tvl,
    ...(tvlLane ? { tvl_lane: tvlLane } : {}),
    ...(adopted ? {} : topSourceFields(top_source)),
    entry_volume,
    entry_holders,
    entry_price_change_pct: Number.isFinite(Number(entry_price_change_pct)) && entry_price_change_pct != null
      ? Number(entry_price_change_pct) : null,
    entry_price_change_24h_pct: entry_price_change_24h_pct != null && Number.isFinite(Number(entry_price_change_24h_pct))
      ? Number(entry_price_change_24h_pct) : null,
    pump_gate_would_skip: typeof pump_gate_would_skip === "boolean" ? pump_gate_would_skip : null,
    entry_fee_edge: entry_fee_edge != null && Number.isFinite(Number(entry_fee_edge)) ? Number(entry_fee_edge) : null,
    fee_edge_gate_would_skip: typeof fee_edge_gate_would_skip === "boolean" ? fee_edge_gate_would_skip : null,
    prev_close_pct: prev_close_pct != null && Number.isFinite(Number(prev_close_pct)) ? Number(prev_close_pct) : null,
    prev_close_gap_min: prev_close_gap_min != null && Number.isFinite(Number(prev_close_gap_min)) ? Number(prev_close_gap_min) : null,
    reentry_gate_would_skip: typeof reentry_gate_would_skip === "boolean" ? reentry_gate_would_skip : null,
    post_stop_block_until: !adopted && typeof post_stop_block_until === "string" && Number.isFinite(Date.parse(post_stop_block_until)) ? post_stop_block_until : null,
    post_stop_gate_would_skip: !adopted && typeof post_stop_gate_would_skip === "boolean" ? post_stop_gate_would_skip : null,
    // An adopted row is never a first entry (operator deploy), whatever was passed.
    first_entry: !adopted && typeof first_entry === "boolean" ? first_entry : null,
    first_entry_strict: !adopted && typeof first_entry_strict === "boolean" ? first_entry_strict : null,
    organic_score_exact_75: typeof organic_score_exact_75 === "boolean" ? organic_score_exact_75 : null,
    entry_pool_age_h: entry_pool_age_h != null && Number.isFinite(Number(entry_pool_age_h)) ? Number(entry_pool_age_h) : null,
    entry_runup_from_low_pct: entry_runup_from_low_pct != null && Number.isFinite(Number(entry_runup_from_low_pct)) ? Number(entry_runup_from_low_pct) : null,
    entry_off_high_pct: entry_off_high_pct != null && Number.isFinite(Number(entry_off_high_pct)) ? Number(entry_off_high_pct) : null,
    entry_vs_first_open_pct: entry_vs_first_open_pct != null && Number.isFinite(Number(entry_vs_first_open_pct)) ? Number(entry_vs_first_open_pct) : null,
    initial_base_ratio_pct: Number.isFinite(Number(initial_base_ratio_pct)) ? Number(initial_base_ratio_pct) : null,
    fee_efficiency: fee_efficiency || null,
    organic_momentum: organic_momentum || null,
    // Base-token age (hours) at deploy — captured for the age-conditional "young
    // stop" (see updatePnlAndCheckExits). Falls back to the staged signal_snapshot
    // value when not passed explicitly. null = unknown age → treated as NOT young.
    token_age_hours_at_deploy: token_age_hours ?? signal_snapshot?.token_age_hours ?? null,
    ...initialBaseTokenCreated({
      iso: base_token_created_at, source: base_token_created_source,
      ageHours: token_age_hours ?? signal_snapshot?.token_age_hours ?? null, adopted: !!adopted, deployedAtIso: deployedAtIso,
    }),
    signal_snapshot: signal_snapshot || null,
    deployed_at: deployedAtIso,
    adopted: !!adopted,
    // Real wall-clock time we started managing this row. For an adopted orphan
    // this is NOW (distinct from the backdated `deployed_at`), and it anchors the
    // post-adoption exit grace (see updatePnlAndCheckExits / adoptGraceMinutes).
    adopted_at: adopted ? new Date().toISOString() : null,
    out_of_range_since: null,
    last_claim_at: null,
    total_fees_claimed_usd: 0,
    // Our own claim ledger, in unambiguous units (see recordClaim). The poller
    // floors Meteora's lagging allTimeFees with these so a claim can't collapse
    // live pnl_pct.
    total_fees_claimed_sol: Number(total_fees_claimed_sol) || 0,
    total_fees_claimed_true_usd: Number(total_fees_claimed_true_usd) || 0,
    rebalance_count: Number(rebalance_count) || 0,
    parent_position: parent_position || null,
    cumulative_fees_claimed_sol: Number(cumulative_fees_claimed_sol) || 0,
    cumulative_fees_claimed_true_usd: Number(cumulative_fees_claimed_true_usd) || 0,
    closed: false,
    closed_at: null,
    hold_mode: false,
    hold_set_at: null,
    hold_reason: null,
    notes: initial_note ? [initial_note] : [],
    lazy: !!lazy,
    scout: !!scout,
    probe: !!probe,
    low_conviction: !!low_conviction,
    adoption_basis: adoption_basis && typeof adoption_basis === "object" ? adoption_basis : null,
    lane: typeof lane === "string" && lane ? lane : null,
    peak_pnl_pct: 0,
    pending_peak_pnl_pct: null,
    pending_peak_confirm_count: 0,
    pending_peak_started_at: null,
    pending_exit_action: null,
    pending_exit_count: 0,
    pending_exit_started_at: null,
    pending_exit_context: null,
    trailing_active: false,
    gas_cost_sol: gas_cost_sol || 0,
    total_gas_sol: gas_cost_sol || 0,
    // TWAP wick guard: rolling pnl_pct tick history + consecutive-deferral counter
    // (bounded by twapGuardMaxDeferrals). See applyTwapWickGuard in this file.
    pnl_tick_history: [],
    twap_guard_deferrals: 0,
    // Lifetime deferral count. twap_guard_deferrals is a CONSECUTIVE streak that is
    // reset to 0 the moment a tick looks non-wicky (or the cap is hit), so it reads 0
    // at close time on essentially every position — which is why no closed-position
    // record has ever carried evidence of a deferral. This one only ever increments.
    twap_guard_deferrals_total: 0,
    // Round-trip harvest (default OFF/shadow): rate-limits the would-harvest log.
    roundtrip_shadow_last_log_at: null,
    // Age-conditional "young stop" (default OFF/shadow): confirm-tick timer (mirrors
    // stop_loss_violated_since) + rate-limited shadow-log timestamp. See
    // updatePnlAndCheckExits / evaluateYoungStop.
    young_stop_violated_since: null,
    young_stop_shadow_last_log_at: null,
    // Close-efficiency gate (default OFF/shadow): cached base-side swap-impact quote
    // (rate-limited by closeEffQuoteMinIntervalSec) + observability counters. See
    // evaluateCloseEfficiency (this file) / evaluateCloseEfficiencyGate (index.js).
    close_eff_cached_impact_pct: null,
    close_eff_last_quote_at: null,
    close_eff_defer_count: 0,
    close_eff_last_defer_at: null,
    close_eff_shadow_last_log_at: null,
    // Adopted positions remain observe-only until the valuation pipeline has
    // produced the configured number of consecutive valid samples. Normal bot
    // deployments retain the historical immediately-managed behavior.
    valuation_valid_ticks: 0,
    management_armed: !adopted,
    management_armed_at: adopted ? null : new Date().toISOString(),
    ...(runup_fields || {}),
    ...(pro_fields || {}),
  };
}

/** The only place a row enters the registry. */
function storeNewRow(state, position, row) {
  markOpenPoolsDirty(); // a new / replaced row may open a pool (socket subscriptions)
  touchPosition(position); // new or replaced row object (also detected by reference in save)
  state.positions[position] = row;
}

/**
 * Record a newly deployed position.
 */
export function trackPosition({ event_action = "deploy", ...fields }) {
  const { position, pool, pool_name, adopted = false } = fields;
  const state = load();
  const row = newTrackedRow(fields);
  storeNewRow(state, position, row);
  pushEvent(state, {
    action: event_action,
    position,
    pool_name: pool_name || pool,
    strategy: row.strategy,
    strategy_source: row.strategy_source,
  });
  save(state);
  log("state", `${adopted ? "Adopted" : "Tracked new"} position: ${position} in pool ${pool}`);
}

const RUNUP_ROW_FIELDS = ["entry_shape", "runup_entry", "runup_entry_shadow", "expected_net_deposit_sol", "straddle_leftover", ...WIDE_ROW_FIELDS];
/** Run-up entry and wide-range fields on a deploy that was recovered after its send reported a failure. */
export function stampRunupEntry(position_address, fields) {
  const state = load();
  const pos = posAt(state, position_address);
  if (!pos || !fields) return false;
  for (const k of [...RUNUP_ROW_FIELDS, ...NET_COST_FIELDS]) if (fields[k] !== undefined) pos[k] = fields[k];
  save(state);
  return true;
}
/** The same for a landed deposit the wallet discovery adopted as the operator's before it was settled. */
export function claimRunupPosition(position_address, fields, { amount_sol, strategy }) {
  const state = load();
  const pos = posAt(state, position_address);
  if (!pos) return false;
  // Owner = the bot (owner-tag.js); the adoption's basis and capital were read off a live valuation.
  pos.strategy = strategy;
  pos.strategy_source = "bot_recovery";
  pos.amount_sol = amount_sol;
  pos.adoption_basis = null;
  return stampRunupEntry(position_address, fields);
}

/**
 * Registry row for a position that was opened AND closed while the bot was down
 * (scripts/backfill_untracked_closes.js). Pure: the same row an adoption creates, already
 * closed. What only live tracking knows stays null: adopted_at (it never was adopted while
 * open), peak_pnl_pct, an unknown opening time.
 */
export function buildBackfilledClosedRow(fields, { closed_at, close_reason, backfilled_at }) {
  return {
    ...newTrackedRow({ ...fields, adopted: true, strategy: "manual", strategy_source: "manual_adoption" }),
    deployed_at: fields.deployed_at || null,
    adopted_at: null,
    peak_pnl_pct: null,
    closed: true,
    closed_at,
    close_reason,
    backfilled_at,
  };
}

/** Insert such a row. Never replaces an existing one; no event (recentEvents is in every prompt). */
export function insertBackfilledClosedRow(row) {
  if (!row?.position || row.closed !== true || !row.backfilled_at) return false;
  const state = load();
  if (rawPos(state, row.position)) return false;
  storeNewRow(state, row.position, row);
  save(state);
  return true;
}

/**
 * Transition state when a position is rebalanced into a new position account.
 * Closes the old position, tracks the new position carrying forward fee earnings,
 * increments rebalance_count, and links parent_position.
 */
/**
 * Resolves the original root deposit basis (SOL and USD) for a position.
 * Legacy positions may still store root_initial_sol / root_initial_usd (the
 * writers were removed 2026-09-25 with the lineage take-profit; stored values
 * are honoured). Otherwise walks parent_position pointers up to the root
 * ancestor and uses its amount_sol / initial_value_usd. Reader only — used by
 * the manual rebalancePosition path to size the proceeds re-deposit.
 *
 * @param {object} pos - tracked position object
 * @returns {{ sol: number | null, usd: number | null, rootPosition: string | null }}
 */
export function resolveRootInitialBasis(pos) {
  if (!pos) return { sol: null, usd: null, rootPosition: null };

  const sol = Number(pos.root_initial_sol);
  const usd = Number(pos.root_initial_usd);
  if (Number.isFinite(sol) && sol > 0) {
    return {
      sol,
      usd: Number.isFinite(usd) && usd > 0 ? usd : null,
      rootPosition: pos.root_parent_position || pos.parent_position || pos.position,
    };
  }

  // Recursive walk up parent_position pointers
  const state = load();
  const visited = new Set();
  let curr = pos;
  let root = pos;

  while (curr?.parent_position && !visited.has(curr.parent_position)) {
    visited.add(curr.parent_position);
    const parent = rawPos(state, curr.parent_position);
    if (!parent) break;
    root = parent;
    curr = parent;
    const parentSol = Number(root.root_initial_sol);
    if (Number.isFinite(parentSol) && parentSol > 0) {
      return {
        sol: parentSol,
        usd: Number.isFinite(Number(root.root_initial_usd)) ? Number(root.root_initial_usd) : null,
        rootPosition: root.position,
      };
    }
  }

  const rootSol = Number(root.root_initial_sol ?? root.amount_sol);
  const rootUsd = Number(root.root_initial_usd ?? root.initial_value_usd);
  return {
    sol: Number.isFinite(rootSol) && rootSol > 0 ? rootSol : (Number.isFinite(Number(pos.amount_sol)) ? Number(pos.amount_sol) : null),
    usd: Number.isFinite(rootUsd) && rootUsd > 0 ? rootUsd : (Number.isFinite(Number(pos.initial_value_usd)) ? Number(pos.initial_value_usd) : null),
    rootPosition: root?.position || pos?.position || null,
  };
}

export function rebalancePositionState({
  old_position_address,
  new_position_address,
  new_strategy,
  new_bin_range,
  active_bin,
  amount_sol = null,
  amount_x = null,
  reason = "rebalance",
  exit_pnl_usd = null,
  exit_pnl_true_usd = null,
  exit_pnl_pct = null,
  exit_pnl_sol = null,
  final_value_usd = null,
  lane = null,
}) {
  const state = load();
  const oldPos = posAt(state, old_position_address);
  const oldRebalanceCount = Number(oldPos?.rebalance_count ?? 0);
  const oldFeesSol = Number(oldPos?.total_fees_claimed_sol ?? 0);
  const oldFeesTrueUsd = Number(oldPos?.total_fees_claimed_true_usd ?? 0);
  const oldFeesUsd = Number(oldPos?.total_fees_claimed_usd ?? 0);

  if (oldPos) {
    oldPos.closed = true; markOpenPoolsDirty();
    clearAvgCostBasis(oldPos); // the cost basis ends with the position (summary kept for the record)
    clearHandsOff(oldPos); // the operator's hands-off ends with the position
    clearFlowGuard(oldPos); // the operator-armed flow guard ends with the position (summary kept for the record)
    clearCloseInProgress(oldPos); // half-finished close (close-resume.js): done
    oldPos.closed_at = new Date().toISOString();
    // Record / display only (the dashboard shows it when the leg has no perf record): no rule reads
    // a tracked row's close_reason. The leg's perf record carries its own "rebalance: <reason>".
    oldPos.close_reason = `rebalanced into ${new_position_address}`;
    if (exit_pnl_usd != null && Number.isFinite(Number(exit_pnl_usd))) {
      oldPos.exit_pnl_usd = Number(exit_pnl_usd);
    }
    if (exit_pnl_true_usd != null && Number.isFinite(Number(exit_pnl_true_usd))) {
      oldPos.exit_pnl_true_usd = Number(exit_pnl_true_usd);
    }
    if (exit_pnl_pct != null && Number.isFinite(Number(exit_pnl_pct))) {
      oldPos.exit_pnl_pct = Number(exit_pnl_pct);
    }
    if (exit_pnl_sol != null && Number.isFinite(Number(exit_pnl_sol))) {
      oldPos.exit_pnl_sol = Number(exit_pnl_sol);
    }
    if (final_value_usd != null && Number.isFinite(Number(final_value_usd))) {
      oldPos.final_value_usd = Number(final_value_usd);
    }
    oldPos.notes = Array.isArray(oldPos.notes) ? oldPos.notes : [];
    oldPos.notes.push(`Closed by rebalance: moved into ${new_position_address} (${reason})`);
  }

  // Preserve chain of rebalances and cumulative fees without corrupting the new
  // position account's on-chain PnL calculation against its new deposit basis.
  // Note: addToClaimLedger and syncClaimedFeesFloor already increment
  // cumulative_fees_claimed_true_usd/sol alongside total_fees_claimed_true_usd/sol.
  // Therefore, Math.max ensures we carry over the full cumulative total without
  // double-counting oldPos's own claimed fees.
  const cumulativeFeesSol = Math.max(Number(oldPos?.cumulative_fees_claimed_sol) || 0, oldFeesSol);
  const cumulativeFeesTrueUsd = Math.max(Number(oldPos?.cumulative_fees_claimed_true_usd) || 0, oldFeesTrueUsd);
  const cumulativeFeesUsd = Math.max(Number(oldPos?.cumulative_fees_claimed_usd) || 0, oldFeesUsd);

  trackPosition({
    position: new_position_address,
    pool: oldPos?.pool,
    pool_name: oldPos?.pool_name,
    base_mint: oldPos?.base_mint,
    strategy: new_strategy,
    strategy_source: oldPos?.strategy_source || "rebalance",
    management_profile: oldPos?.management_profile,
    asset_profile: oldPos?.asset_profile,
    bin_range: new_bin_range,
    amount_sol: amount_sol != null ? amount_sol : oldPos?.amount_sol,
    amount_x: amount_x != null ? amount_x : 0,
    active_bin,
    bin_step: oldPos?.bin_step,
    volatility: oldPos?.volatility,
    fee_tvl_ratio: oldPos?.fee_tvl_ratio,
    organic_score: oldPos?.organic_score,
    initial_value_usd: oldPos?.initial_value_usd,
    rebalance_count: oldRebalanceCount + 1,
    parent_position: old_position_address,
    lane: lane ?? oldPos?.lane ?? null,
    tvl_lane: oldPos?.tvl_lane ?? null,
    cumulative_fees_claimed_sol: cumulativeFeesSol,
    cumulative_fees_claimed_true_usd: cumulativeFeesTrueUsd,
    total_fees_claimed_sol: 0,
    total_fees_claimed_true_usd: 0,
    initial_note: `Rebalanced from parent position ${old_position_address} (${reason})`,
  });

  if (posAt(state, new_position_address)) {
    posAt(state, new_position_address).total_fees_claimed_usd = 0;
    posAt(state, new_position_address).cumulative_fees_claimed_usd = cumulativeFeesUsd;
  }

  save(state);
  log("state", `Rebalanced state: ${old_position_address} -> ${new_position_address} (rebalance #${oldRebalanceCount + 1})`);
  return posAt(state, new_position_address);
}

/**
 * Adopt an orphaned on-chain position into local state.
 *
 * An "orphan" is a position that exists on-chain but has no open row in state —
 * e.g. a deploy whose transaction bundle reported failure (failed simulation on
 * one instruction) yet actually landed the liquidity, so trackPosition() was
 * never called. reconcileStateWithChain() detects these; this function heals
 * them so the management cycle (and the dashboard) treat them as real positions.
 *
 * Mirrors the phantom auto-heal (reconcile section 1), in the opposite
 * direction. Reuses trackPosition's record shape so an adopted row is
 * field-identical to a normally-deployed one, minus the entry-signal context we
 * never captured (volatility/fee_tvl/mcap/etc. stay null — advisory only, they
 * degrade gracefully everywhere they're read).
 *
 * @param {object} p       one entry from getMyPositions().positions (on-chain truth)
 * @param {object} [opts]
 * @param {string} [opts.reason]  short cause string for the adoption note/log
 * @param {object} [opts.extra]   optional richer context to merge (e.g. from a
 *                                failed deploy that still knows amount_sol/strategy)
 * @returns {boolean} true if a row was created or an existing closed row reopened
 */
// One-time boot normalization for rows adopted before the "manual" default
// (2026-08-21): fresh-adopted rows (Case B below) were recorded with the old
// strategy default "spot" regardless of the position's true on-chain shape.
// Predicate is deliberately tight: adopted AND strategy "spot" AND zero
// recorded gas, with no bot provenance or deploy event. Runs in-process
// (index.js boot) so it can't clobber-race the cache the way external DB edits
// do. Idempotent; returns the number of rows rewritten.
export function normalizeAdoptedStrategies() {
  const state = load();
  let changed = 0;
  for (const pos of Object.values(state.positions || {})) {
    const eventHint = recentDeploymentStrategy(state, pos.position);
    const source = String(pos.strategy_source || "").toLowerCase();
    const hasBotProvenance = source.startsWith("bot_") || !!eventHint;
    if (pos.adopted && pos.strategy === "spot" && !(pos.gas_cost_sol > 0) && !hasBotProvenance) {
      touchPosition(pos.position); // may be a CLOSED row: mark it, the iteration does not (posAt)
      pos.strategy = "manual";
      pos.strategy_source = "manual_adoption";
      changed++;
      log("state", `Normalized adopted position ${pos.position} strategy spot → manual`);
    }
  }
  if (changed) save(state);
  return changed;
}

/**
 * Plan #15: snapshot the Meteora lifetime deposits/withdrawals/fees of an account
 * at adoption. Pure; null when the scan carries no indexer figures yet (fresh
 * account, indexer lag) — callers treat null as "no baseline".
 */
export function buildAdoptionBasis(p, at = new Date().toISOString(), capitalSol = null) {
  const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const deposits_sol = n(p?.lifetime_deposits_sol);
  if (!(deposits_sol > 0)) return null;
  const withdrawals_sol = n(p?.lifetime_withdrawals_sol);
  const fees_sol = n(p?.lifetime_fees_sol);
  const deposits_usd = n(p?.lifetime_deposits_usd);
  const withdrawals_usd = n(p?.lifetime_withdrawals_usd);
  const fees_usd = n(p?.lifetime_fees_usd);
  const r6 = (x) => Math.round(x * 1e6) / 1e6;
  return {
    at,
    deposits_sol: r6(deposits_sol),
    withdrawals_sol: r6(withdrawals_sol),
    fees_sol: r6(fees_sol),
    deposits_usd: Math.round(deposits_usd * 100) / 100,
    withdrawals_usd: Math.round(withdrawals_usd * 100) / 100,
    fees_usd: Math.round(fees_usd * 100) / 100,
    // Lifetime PnL the account had ALREADY realized/accrued before we managed it.
    // Meteora's closed-position pnl = withdrawals + fees − deposits, so the same
    // identity at adoption gives the pre-management share.
    pnl_sol: r6(withdrawals_sol + fees_sol - deposits_sol),
    pnl_usd: Math.round((withdrawals_usd + fees_usd - deposits_usd) * 100) / 100,
    // 2026-10-11: the inventory value taken over (the row's amount_sol AT adoption). Stored
    // here because amount_sol moves later (external top-up / withdrawal reconciliation) and
    // the rebase must keep charging what was taken over, not today's capital.
    ...(n(capitalSol) > 0 ? { capital_sol: r6(n(capitalSol)) } : {}),
  };
}

/**
 * Plan #15: rebase Meteora's lifetime close figures to the bot-managed span for an
 * adopted account. Pure. Returns null when there is no basis (caller keeps the
 * lifetime figures). `capitalAtAdoption` = the value the row was baselined at
 * (tracked.amount_sol); post-adoption top-ups (lifetime deposits − basis deposits)
 * are added to it so pnl_pct is against the capital actually at risk under us.
 */
/**
 * Inventory value the adopted row was baselined at (shared by the rebase and its audit stamp).
 * `basis.capital_sol` (2026-10-11 →) is that value frozen at adoption; a basis written before
 * it falls back to the live amount_sol, which is only right while no external top-up or
 * withdrawal has been reconciled into it.
 */
function capitalAtAdoptionSol(tracked) {
  const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const b = tracked?.adoption_basis || {};
  if (n(b.capital_sol) > 0) return n(b.capital_sol);
  return n(tracked?.amount_sol) > 0 ? n(tracked.amount_sol) : Math.max(0, n(b.deposits_sol) - n(b.withdrawals_sol));
}

/**
 * Lifetime PnL an adopted account already carried when we took it over, as a live
 * (mark-to-market) valuation reads it: the inventory adopted + the cash flow booked
 * before adoption (withdrawals + fees − deposits). It is exactly what
 * applyAdoptionBasis removes from a lifetime figure. null when there is no basis
 * (fresh account: lifetime == managed span).
 */
export function adoptionPrePnlSol(tracked) {
  const b = tracked?.adoption_basis;
  if (!b || !(Number(b.deposits_sol) > 0)) return null;
  const pnl = Number.isFinite(Number(b.pnl_sol)) ? Number(b.pnl_sol) : 0;
  return Math.round((capitalAtAdoptionSol(tracked) + pnl) * 1e6) / 1e6;
}

export function applyAdoptionBasis(tracked, lifetime) {
  const b = tracked?.adoption_basis;
  if (!b || !(Number(b.deposits_sol) > 0)) return null;
  const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const r6 = (x) => Math.round(x * 1e6) / 1e6;
  // A re-range after adoption (Meteora-UI rebalance, in-place straddle) re-deposits the
  // whole position, which is not new capital: count post-adoption deposits as top-ups only
  // for accounts that were never re-ranged (2026-10-03: 74 rebalanced positions carried
  // 2–5× deposits, so their pnl % was a fraction of the real one).
  // One re-ranged test with the percent basis (redeposit-basis.js): a counted same-range re-deposit
  // or a history before adoption joins it while redepositBasisMode=enforce (the live percent is on
  // amount_sol then, which already carries every reconciled top-up).
  const reRanged = reRangedForPctBasis(tracked, redepositBasisMode(config.management));
  const postDeposits = reRanged ? 0 : Math.max(0, n(lifetime.deposit_sol_true) - n(b.deposits_sol));
  const capitalAtAdoption = capitalAtAdoptionSol(tracked);
  // Identity (2026-10-11). C0 = inventory taken over, (D0, W0, F0) = basis, (D, W, F) = lifetime
  // at close, T / X = external top-ups / withdrawals after adoption (D = D0 + T, X inside W):
  //   pnl_sol = (W + F − D) − (W0 + F0 − D0) − C0 = ΔW + ΔF − T − C0      (exact, T charged once)
  // C0 must be the value AT adoption: the reconciler later moves amount_sol by T (or −X), and
  // reading the live amount_sol here charged T a second time (booked = true − T; + X on a
  // withdrawal). Never triggered in production before the fix.
  //   pnl_pct = pnl_sol / capital, capital = the capital at risk under us:
  //     never re-ranged, top-up visible in the deposits → C0 + T
  //     otherwise → the current tracked capital (amount_sol: C0 moved by whatever the
  //     reconciler booked, e.g. C0 side reduced by a partial withdrawal), or C0.
  // A basis without capital_sol (older rows) keeps the previous arithmetic: C0 := amount_sol.
  const trackedCapital = n(b.capital_sol) > 0 && n(tracked.amount_sol) > 0 ? n(tracked.amount_sol) : capitalAtAdoption;
  const capital = postDeposits > 0 ? capitalAtAdoption + postDeposits : trackedCapital;
  // (lifetime − basis) is the CASH FLOW of the managed span (withdrawals + fees −
  // deposits after adoption). The inventory we took over at adoption is paid for
  // by pre-adoption deposits but comes back to us as post-adoption withdrawals, so
  // it must be charged against the span or it is booked as pure profit — GO-SOL
  // 2026-09-25: a 0.999 SOL account closed at +1.15% was recorded as +101%.
  const spanCashFlowSol = n(lifetime.pnl_sol) - n(b.pnl_sol);
  const pnl_sol = r6(spanCashFlowSol - capitalAtAdoption);
  // USD: value the adopted inventory at the account's own average deposit price
  // when the indexer gives both units, else at the SOL price supplied by the caller.
  const usdPerSol = n(lifetime.deposit_sol_true) > 0 && n(lifetime.deposit_usd_true) > 0
    ? n(lifetime.deposit_usd_true) / n(lifetime.deposit_sol_true)
    : n(lifetime.sol_price_usd);
  const capitalAtAdoptionUsd = capitalAtAdoption * usdPerSol;
  const pnl_usd_true = Math.round((n(lifetime.pnl_usd_true) - n(b.pnl_usd) - capitalAtAdoptionUsd) * 100) / 100;
  const fees_sol_true = r6(Math.max(0, n(lifetime.fees_sol_true) - n(b.fees_sol)));
  const fees_usd_true = Math.round(Math.max(0, n(lifetime.fees_usd_true) - n(b.fees_usd)) * 100) / 100;
  const pnl_pct = capital > 0 ? Math.round((pnl_sol / capital) * 10000) / 100 : 0;
  return {
    pnl_sol,
    pnl_usd_true,
    pnl_pct,
    fees_sol_true,
    fees_usd_true,
    deposit_sol_true: r6(capital),
    // What was removed from the lifetime pnl (= adoptionPrePnlSol(tracked)).
    pre_pnl_sol: r6(capitalAtAdoption + n(b.pnl_sol)),
    // Keep the lifetime figures for audit — they are what Meteora reports.
    lifetime: {
      pnl_sol: r6(n(lifetime.pnl_sol)),
      pnl_usd_true: Math.round(n(lifetime.pnl_usd_true) * 100) / 100,
      fees_sol_true: r6(n(lifetime.fees_sol_true)),
      deposit_sol_true: r6(n(lifetime.deposit_sol_true)),
      basis_at: b.at,
      basis_pnl_sol: r6(n(b.pnl_sol)),
    },
  };
}

/**
 * Track a DLMM Pro deploy of the bot that landed without being booked, with the stamps of its deploy check.
 * `seen`: the range as read from the chain. The record itself is removed once the row is stored (tools/dlmm.js).
 */
export function trackOwnOpen(own, { lower_bin, upper_bin, active_bin, price_lower, price_upper } = {}) {
  const { row } = own;
  trackPosition({
    ...row, active_bin: active_bin ?? row.active_bin,
    bin_range: { ...row.bin_range, min: lower_bin ?? row.bin_range.min, max: upper_bin ?? row.bin_range.max },
    pro_fields: { ...row.pro_fields, price_range: { lower: price_lower ?? row.pro_fields.price_range.lower, upper: price_upper ?? row.pro_fields.price_range.upper } },
    strategy_source: "bot_recovery", deployed_at: new Date(own.at).toISOString(), initial_note: "the deploy was not confirmed but the position exists: tracked as the bot's own",
  });
}

export function adoptOrphanPosition(p, { reason = "reconciliation", extra = {} } = {}) {
  if (!p || !p.position) return false;
  // A DLMM Pro position the bot is opening, or opened by a send that reported an error: never the operator's.
  const own = ownOpenOf(p.position);
  if (own?.state === "sending") { log("state", `${p.position} is the bot's own deploy, still being booked — not adopted`); return false; }
  const state = load();
  if (own && !posAt(state, p.position)) { trackOwnOpen(own, p); return true; }
  const existing = posAt(state, p.position);
  const eventHint = recentDeploymentStrategy(state, p.position);
  const explicitStrategy = normalizePositionStrategy(extra.strategy);
  const isBotRecovery = /post-failure deploy verification/i.test(String(reason))
    || String(extra.strategy_source || "").startsWith("bot_");
  // Explicit recovery context is authoritative. For poller/reconciliation
  // adoption, only an earlier deploy event is strong enough to classify the
  // row as bot-created; otherwise it remains manual.
  const recoveredStrategy = isBotRecovery
    ? explicitStrategy
    : (eventHint?.strategy || null);
  const strategySource = isBotRecovery
    ? "bot_recovery"
    : recoveredStrategy
      ? "bot_deploy_recovered"
      : "manual_adoption";
  const noteReason = recoveredStrategy
    ? String(reason).replace(/manual deploy/gi, "recovered bot deploy")
    : reason;
  const note = `Auto-adopted during ${noteReason} (orphaned on-chain position, untracked in state)`;

  // Case A: a row exists but was wrongly marked closed → resurrect it in place,
  // preserving its history rather than clobbering the record.
  if (existing) {
    if (!existing.closed) return false; // already tracked & open — nothing to do
    existing.closed = false; markOpenPoolsDirty();
    existing.closed_at = null;
    // The cost basis (avg_cost_basis) is a fact about this account's capital: a row wrongly
    // marked closed gets it back, and the close summary goes (a later perf record must only
    // see the summary of its own close).
    if (existing.avg_cost_basis_at_close && typeof existing.avg_cost_basis_at_close === "object" && existing.avg_cost_basis == null) {
      const b = existing.avg_cost_basis_at_close;
      if (Number(b.basis_sol) > 0) existing.avg_cost_basis = { basis_sol: Number(b.basis_sol), changes: b.changes ?? 1, at: b.at ?? null, restored_at: new Date().toISOString() };
    }
    if (existing.avg_cost_basis_at_close != null) existing.avg_cost_basis_at_close = null;
    if (existing.flow_guard_at_close != null) existing.flow_guard_at_close = null; // a flow guard is never restored: the operator re-arms
    existing.flow_guard = null; existing.flow_guard_shadow = null; existing.flow_guard_shadow_state = null; // nor its shadow (a later record must carry only its own)
    existing.tvl_floor_exit = null; existing.tvl_floor_distress = null; // TVL streak + distress gate / record start over (tvl-floor-distress.js)
    existing.tvl_floor_liquidity = null; existing.tvl_floor_liquidity_ref = null; // liquidity gate: record + reference start over (tvl-floor-liquidity.js)
    existing.hold_limit_bounce_shadow = null; // hold-limit bounce shadow: a later record carries only its own simulation
    if (existing.hold_take_profit != null) existing.hold_take_profit = null; // take profit on HOLD: streak, stamp and record start over
    for (const k of Object.keys(existing)) if (k.startsWith("agent_")) delete existing[k]; // position agent: a reopened row starts without a history
    if (existing.grace_backstop != null) existing.grace_backstop = null; // grace backstop: the reopened row starts a new grace (new adopted_at), so a later record carries only its own
    // Same-range re-deposit (redeposit-basis.js): the counted re-deposits are a fact about this
    // account (kept, like rebalance_count); only an open split half is dropped, and the basis-switch
    // flag so the first reading after the reopen re-judges it.
    if (existing.meteora_flow_seen && typeof existing.meteora_flow_seen === "object" && existing.meteora_flow_seen.open_half) {
      const { open_half: _drop, ...seenRest } = existing.meteora_flow_seen;
      existing.meteora_flow_seen = seenRest;
    }
    existing.adopted = true;
    existing.adopted_at = new Date().toISOString(); // anchor the post-adoption exit grace
    delete existing.profit_grace_ended_at; // degen lane: the new adoption starts a new grace
    delete existing.profit_grace_ended_min;
    existing.valuation_valid_ticks = 0;
    existing.management_armed = false;
    existing.management_armed_at = null;
    const configuredProfile = configuredManagementProfile(existing.pool || p.pool);
    if (configuredProfile) {
      existing.management_profile = configuredProfile;
      existing.management_profile_source = "config_pool";
      existing.trailing_active = false;
    }
    const existingProfile = normalizeAssetProfile(p.asset_profile || {
      token_x_mint: p.token_x_mint,
      token_y_mint: p.token_y_mint,
      token_x_symbol: p.token_x_symbol,
      token_y_symbol: p.token_y_symbol,
      token_x_decimals: p.token_x_decimals,
      token_y_decimals: p.token_y_decimals,
      source: "onchain_adoption",
    });
    if (existingProfile) existing.asset_profile = existingProfile;
    if (existingProfile && !pairNamesMatch(existing.pool_name, `${existingProfile.token_x_symbol || existingProfile.token_x_mint?.slice(0, 4) || "?"}-${existingProfile.token_y_symbol || existingProfile.token_y_mint?.slice(0, 4) || "?"}`)) {
      const sx = existingProfile.token_x_symbol || existingProfile.token_x_mint?.slice(0, 4) || "?";
      const sy = existingProfile.token_y_symbol || existingProfile.token_y_mint?.slice(0, 4) || "?";
      existing.pool_name = `${sx}-${sy}`;
    }
    existing.notes = Array.isArray(existing.notes) ? existing.notes : [];
    existing.notes.push(note);
    if (recoveredStrategy && (existing.strategy === "manual" || existing.adopted)) {
      existing.strategy = recoveredStrategy;
      existing.strategy_source = strategySource;
    } else if (!existing.strategy_source) {
      existing.strategy_source = existing.adopted ? "manual_adoption" : "bot_deploy";
    }
    pushEvent(state, {
      action: "adopt",
      position: p.position,
      pool_name: existing.pool_name || existing.pool,
      strategy: existing.strategy,
      strategy_source: existing.strategy_source,
    });
    save(state);
    log("state", `Adopted (reopened) orphan position ${p.position} in pool ${existing.pool}`);
    return true;
  }

  // Case B: no row at all → build a fresh tracked record from on-chain truth.
  // Backdate deployed_at from the on-chain age so OOR timers / age display are
  // honest instead of resetting the clock at adoption time.
  const ageMin = Number.isFinite(p.age_minutes) ? p.age_minutes : 0;
  const deployedAt = new Date(Date.now() - ageMin * 60 * 1000).toISOString();
  const pairName = extra.pool_name
    || (typeof p.pair === "string" ? p.pair.replace(/\//g, "-") : null);

  // Capital the row is baselined at; also frozen into the adoption basis (capital_sol).
  const adoptedAmountSol = extra.amount_sol
    ?? (config.management?.solMode && Number.isFinite(Number(p.total_value_usd))
      ? Number(p.total_value_usd)
      : null);
  trackPosition({
    position: p.position,
    pool: p.pool,
    pool_name: pairName,
    base_mint: p.base_mint ?? extra.base_mint ?? null,
    // "manual" remains the safe default for a genuinely external position.
    // A bot deployment recovered from the orphan path gets its original
    // strategy from explicit recovery context or the deploy event above.
    strategy: recoveredStrategy || "manual",
    strategy_source: strategySource,
    management_profile: extra.management_profile || null,
    asset_profile: p.asset_profile || {
      token_x_mint: p.token_x_mint,
      token_y_mint: p.token_y_mint,
      token_x_symbol: p.token_x_symbol,
      token_y_symbol: p.token_y_symbol,
      token_x_decimals: p.token_x_decimals,
      token_y_decimals: p.token_y_decimals,
      source: "onchain_adoption",
      validated_at: new Date().toISOString(),
    },
    bin_range: {
      min: p.lower_bin ?? extra.min_bin ?? null,
      max: p.upper_bin ?? extra.max_bin ?? null,
      bins_below: extra.bins_below ?? null,
      bins_above: extra.bins_above ?? null,
    },
    // Baseline the deployed amount from the first-scan value when the caller has
    // no deploy context (manual/operator positions): under solMode the scan's
    // total_value_usd carries SOL (the documented unit landmine — here it is
    // exactly the SOL-denominated value we want). Adoption happens seconds-to-
    // minutes after creation, so first-scan value ≈ true deployed amount. Keeps
    // /positions sizing display, dashboards, and per-position analytics honest.
    amount_sol: adoptedAmountSol,
    amount_x: extra.amount_x ?? 0,
    active_bin: p.active_bin ?? extra.active_bin ?? null,
    bin_step: p.bin_step ?? extra.bin_step ?? null,
    volatility: extra.volatility ?? null,
    fee_tvl_ratio: extra.fee_tvl_ratio ?? null,
    organic_score: extra.organic_score ?? null,
    // Prefer the position's live real-USD value; fall back to any deploy estimate.
    initial_value_usd: p.total_value_true_usd ?? extra.initial_value_usd ?? null,
    signal_snapshot: extra.signal_snapshot ?? null,
    entry_mcap: extra.entry_mcap ?? null,
    entry_tvl: extra.entry_tvl ?? null,
    entry_volume: extra.entry_volume ?? null,
    entry_holders: extra.entry_holders ?? null,
    gas_cost_sol: extra.gas_cost_sol ?? 0,
    // Preserve the scout tag through post-failure adoption — without this a
    // clamped 0.12 SOL scout whose deploy tx "failed" but landed on-chain is
    // re-tracked untagged (FROGE-SOL 2026-08-05): its perf record loses the
    // cohort label AND it stops occupying the scout concurrency slot.
    scout: !!extra.scout,
    probe: !!extra.probe,
    low_conviction: !!extra.low_conviction,
    // Plan #15: lifetime figures of this account at adoption (from the scan's raw
    // Meteora fields). null when the indexer has nothing yet → close paths then
    // score the whole lifetime as before (and say so in [ADOPTION_BASIS]).
    adoption_basis: buildAdoptionBasis(p, undefined, adoptedAmountSol),
    pro_fields: proTrackedFields(p, config.management),
    deployed_at: deployedAt,
    initial_note: note,
    adopted: true,
    event_action: "adopt",
  });
  // Plan #12: fill the entry-market snapshot the bot's own deploys get from the
  // executor (mcap/tvl/volume/holders/fee ratio/organic/volatility/price change).
  // Without it every adopted row carries nulls and the learning engine is blind
  // to the manual cohort. Fire-and-forget; the enricher is injected from
  // index.js (state.js must not import tools/screening.js).
  if (typeof _adoptionEnricher === "function") {
    try {
      Promise.resolve(_adoptionEnricher(p.position, p.pool, p)).catch((e) =>
        log("state", `adoption enricher failed for ${p.position}: ${e?.message || e}`));
    } catch (e) {
      log("state", `adoption enricher threw for ${p.position}: ${e?.message || e}`);
    }
  }
  // A restart can leave the in-memory recent-event ring without the deploy
  // event. Under PostgreSQL, retry the durable event lookup after the adopt
  // write has flushed and repair only a still-manual row with matching bot
  // evidence. Genuine wallet-created manual positions remain untouched.
  if (!recoveredStrategy && _db.usePg()) {
    void hydrateAdoptedStrategyFromEvent(p.position);
  }
  return true;
}

/**
 * Keep pool-scoped management profiles aligned with user-config. This is run
 * after state hydration at startup and is idempotent. Config-owned profiles are
 * removed when their pool leaves the allowlist; explicitly assigned profiles
 * are never overwritten.
 */
export function syncConfiguredManagementProfiles() {
  const state = load();
  let changed = 0;
  for (const pos of Object.values(state.positions || {})) {
    if (!pos || pos.closed) continue;
    const desired = configuredManagementProfile(pos.pool);
    if (desired && pos.management_profile !== desired) {
      touchPosition(pos.position);
      pos.management_profile = desired;
      pos.management_profile_source = "config_pool";
      // A profile applied to an already-running position must immediately
      // disarm profit exits that may have armed under the global policy.
      pos.trailing_active = false;
      pos.notes = Array.isArray(pos.notes) ? pos.notes : [];
      pos.notes.push(`Management profile set to ${desired} from pool allowlist`);
      changed++;
      continue;
    }
    if (!desired && pos.management_profile_source === "config_pool" && pos.management_profile) {
      touchPosition(pos.position);
      pos.management_profile = null;
      pos.management_profile_source = null;
      pos.notes = Array.isArray(pos.notes) ? pos.notes : [];
      pos.notes.push("Pool-scoped management profile removed");
      changed++;
    }
  }
  if (changed) {
    save(state);
    log("state", `Synchronized ${changed} pool-scoped management profile(s)`);
  }
  return changed;
}

/**
 * Correct a genuinely external/adopted position's display strategy from its
 * actual on-chain liquidity shape. Bot-deployed positions retain their known
 * deployment provenance. Returns the resolved strategy or null when ambiguous.
 */
export function reconcileAdoptedPositionStrategy(positionAddress, bins) {
  // Write-once per range (2026-12-18): this runs on every scan, and the shape a ladder reads as
  // can drift (fees, a partly converted ladder whose bins now hold both assets), which flipped a
  // stored spot to curve / bid_ask and back. Once inferred for a range the label stays until the
  // range changes (a re-range: the account's lower / upper bin moved).
  const rangeKey = binsRangeKey(bins);
  const peek = peekTrackedPosition(positionAddress);
  if (peek?.adopted && peek.strategy_source === "onchain_shape" && peek.strategy && peek.strategy !== "manual"
      && rangeKey && (peek.strategy_inferred_range == null || peek.strategy_inferred_range === rangeKey)) {
    if (peek.strategy_inferred_range == null) noteStrategyInferredRange(positionAddress, rangeKey);
    return peek.strategy;
  }
  const inferred = inferPositionStrategyFromBins(bins);
  if (!inferred) return null;
  const pos = getTrackedPosition(positionAddress);
  if (!pos?.adopted) return pos?.strategy || null;
  const source = String(pos.strategy_source || "");
  if (pos.strategy !== "manual" && source !== "manual_adoption" && source !== "onchain_shape") {
    return pos.strategy;
  }
  if (pos.strategy !== inferred || source !== "onchain_shape") {
    repairPositionStrategy(positionAddress, inferred, {
      source: "onchain_shape",
      reason: rangeKey && pos.strategy_inferred_range && pos.strategy_inferred_range !== rangeKey
        ? `re-inferred after a re-range (${pos.strategy_inferred_range} → ${rangeKey})`
        : "inferred from normalized on-chain bin distribution",
    });
  }
  if (rangeKey) noteStrategyInferredRange(positionAddress, rangeKey);
  return inferred;
}

/** "lo:hi" bin ids of a normalized bin list (null without bin ids). */
function binsRangeKey(bins) {
  if (!Array.isArray(bins) || !bins.length) return null;
  const ids = bins.map((bin) => Number(bin?.b));
  if (!ids.every(Number.isFinite)) return null;
  return `${Math.min(...ids)}:${Math.max(...ids)}`;
}

function noteStrategyInferredRange(positionAddress, rangeKey) {
  const state = load();
  const pos = posAt(state, positionAddress);
  if (!pos || pos.strategy_inferred_range === rangeKey) return;
  pos.strategy_inferred_range = rangeKey;
  save(state);
}

/**
 * Look up a durable deploy event for an address. Newer deploy events carry the
 * resolved strategy; legacy events return no hint and remain conservative.
 */
export async function getPositionDeploymentHint(positionAddress) {
  if (!positionAddress) return null;
  const state = load();
  const inline = recentDeploymentStrategy(state, positionAddress);
  if (inline) return inline;
  if (!_db.usePg()) return null;
  try {
    const { rows } = await _db.query(
      "SELECT payload, created_at FROM position_events WHERE position_address = $1 AND kind = 'deploy' AND payload->>'strategy' IS NOT NULL ORDER BY created_at DESC LIMIT 1",
      [positionAddress],
    );
    const strategy = normalizePositionStrategy(rows[0]?.payload?.strategy);
    return strategy && strategy !== "manual"
      ? { strategy, at: rows[0]?.created_at || null, source: "bot_deploy_event" }
      : null;
  } catch (error) {
    log("state_warn", `Deployment strategy lookup failed for ${positionAddress}: ${error.message}`);
    return null;
  }
}

/** Correct a persisted strategy only when the caller has independent evidence. */
export function repairPositionStrategy(positionAddress, strategy, { source = "bot_deploy_recovered", reason = "deployment provenance" } = {}) {
  const nextStrategy = normalizePositionStrategy(strategy);
  if (!positionAddress || !nextStrategy || nextStrategy === "manual") return false;
  const state = load();
  const pos = posAt(state, positionAddress);
  if (!pos || (pos.strategy === nextStrategy && pos.strategy_source === source)) return false;
  const previousStrategy = pos.strategy || null;
  pos.strategy = nextStrategy;
  const wasOperator = isManualOwner(pos);
  pos.strategy_source = source;
  // Degen lane: an adopted row found to be the bot's own deploy keeps the bot rule, so a stamp it
  // got only as an operator position (entry TVL under the lane minimum) is taken back.
  if (wasOperator && !isManualOwner(pos) && !pos.closed && pos.tvl_lane === "degen" && laneOfRecord({ entry_tvl: pos.entry_tvl, owner: "bot" }, config.screening).lane === null) {
    delete pos.tvl_lane;
    log("state", `[DEGEN_LANE] ${pos.pool_name || positionAddress}: tvl_lane removed — the bot's own deploy, pool TVL at entry under the lane minimum`);
  }
  pos.notes = Array.isArray(pos.notes) ? pos.notes : [];
  pos.notes.push(`Strategy corrected ${previousStrategy || "unknown"} → ${nextStrategy}: ${reason}`);
  pushEvent(state, {
    action: "strategy_repair",
    position: positionAddress,
    pool_name: pos.pool_name || pos.pool,
    previous_strategy: previousStrategy,
    strategy: nextStrategy,
    strategy_source: source,
    reason,
  });
  save(state);
  log("state", `Corrected strategy for ${positionAddress}: ${previousStrategy || "unknown"} → ${nextStrategy} (${reason})`);
  return true;
}

async function hydrateAdoptedStrategyFromEvent(positionAddress) {
  try {
    await flushState();
    const hint = await getPositionDeploymentHint(positionAddress);
    if (!hint?.strategy) return false;
    const pos = getTrackedPosition(positionAddress);
    if (!pos || pos.strategy !== "manual") return false;
    return repairPositionStrategy(positionAddress, hint.strategy, {
      source: "bot_deploy_recovered",
      reason: "durable deploy event",
    });
  } catch (error) {
    log("state_warn", `Adopted strategy hydration failed for ${positionAddress}: ${error.message}`);
    return false;
  }
}

// ── Plan #12: adoption entry-metrics enricher (injected) ──────────────────────
let _adoptionEnricher = null;

/** index.js registers an async (positionAddress, poolAddress) → void enricher. */
export function setAdoptionEnricher(fn) {
  _adoptionEnricher = typeof fn === "function" ? fn : null;
}

/**
 * Degen lane (tvl-lane.js, 2026-12-27): stamp `tvl_lane` on an open row from its entry TVL — once,
 * never changed afterwards. Nothing without an entry TVL, for a bot position under the degen
 * minimum (an operator position has none: degen at any TVL under minTvl), or while the lane is off.
 * Mutates `pos`; returns true when it stamped (the caller saves).
 */
function stampTvlLane(pos) {
  if (!pos || pos.closed || pos.tvl_lane) return false;
  const lane = tvlLaneOf(pos.entry_tvl, config.screening, pos);
  if (!lane) return false;
  const mgmt = config.management;
  const before = graceMinutesFor(pos, mgmt, "adoption");
  pos.tvl_lane = lane;
  if (lane === "degen") {
    const after = graceMinutesFor(pos, mgmt, "adoption");
    const grace = pos.adopted && after < before && !adoptionGraceClosed(pos) ? ` — adoption grace ${after} min instead of ${before}` : "";
    const under = tvlLaneOf(pos.entry_tvl, config.screening) === null
      ? `, operator position under the $${degenLaneConfig(config.screening).minTvlUsd.toLocaleString("en-US")} lane minimum` : "";
    log("state", `[DEGEN_LANE] ${pos.pool_name || pos.position}: tvl_lane=degen (pool TVL at entry $${Math.round(Number(pos.entry_tvl)).toLocaleString("en-US")}${under})${grace}`);
  }
  return true;
}

/**
 * Management cycle, and right before a lane setting changes (update_config, config reload): latch
 * finished degen graces (enforce only; held positions never reach the evaluator, and a latch written
 * in enforce survives a rollback), then lazily stamp every open position that has an entry TVL and
 * no lane yet. Returns the number stamped.
 */
export function stampOpenTvlLanes() {
  const off = degenLaneConfig(config.screening).mode === "off";
  const state = load();
  let n = 0;
  let latched = 0;
  for (const row of getTrackedPositions(true)) {
    if (row.tvl_lane === "degen" && !row.profit_grace_ended_at && noteAdoptionGraceEnded(posAt(state, row.position), config.management)) latched++;
    if (off || row.tvl_lane || row.entry_tvl == null) continue;
    if (stampTvlLane(posAt(state, row.position))) n++;
  }
  if (n || latched) save(state);
  return n;
}

// A reload can change the grace length: latch what has ended under the settings still in force.
setBeforeConfigReload(() => { stampOpenTvlLanes(); });

/**
 * Fill entry-market fields on a tracked position that are still null. Used by the
 * adoption enricher; never overwrites a value the deploy path already captured.
 * Returns the list of fields written.
 */
export function attachEntryMetrics(positionAddress, metrics = {}) {
  if (!positionAddress) return [];
  const state = load();
  const pos = posAt(state, positionAddress);
  if (!pos) return [];
  const numeric = (v) => (v == null || !Number.isFinite(Number(v)) ? null : Number(v));
  const written = [];
  const setIfNull = (field, value) => {
    const v = numeric(value);
    if (v == null) return;
    if (pos[field] == null) { pos[field] = v; written.push(field); }
  };
  setIfNull("entry_mcap", metrics.entry_mcap);
  setIfNull("entry_tvl", metrics.entry_tvl);
  const laneStamped = stampTvlLane(pos); // degen lane: from the entry TVL just written (once)
  setIfNull("entry_volume", metrics.entry_volume);
  setIfNull("entry_holders", metrics.entry_holders);
  setIfNull("fee_tvl_ratio", metrics.fee_tvl_ratio);
  setIfNull("initial_fee_tvl_24h", metrics.fee_tvl_ratio);
  setIfNull("organic_score", metrics.organic_score);
  setIfNull("volatility", metrics.volatility);
  setIfNull("entry_price_change_pct", metrics.entry_price_change_pct);
  if (!pos.base_mint && typeof metrics.base_mint === "string" && metrics.base_mint) {
    pos.base_mint = metrics.base_mint;
    written.push("base_mint");
  }
  if (written.length || laneStamped) save(state);
  return written;
}

/**
 * Persist authoritative two-leg asset identity discovered during adoption.
 * This is deliberately repairable: a provisional display pair such as SOL-SOL
 * must not survive once pool metadata identifies the actual quote asset.
 */
export function attachAssetProfile(positionAddress, profile, { pairName = null } = {}) {
  if (!positionAddress) return false;
  const normalized = normalizeAssetProfile(profile);
  if (!normalized) return false;
  const state = load();
  const pos = posAt(state, positionAddress);
  if (!pos) return false;
  const sameIdentity = JSON.stringify(comparableAssetProfile(pos.asset_profile || null)) === JSON.stringify(comparableAssetProfile(normalized));
  let changed = !sameIdentity || pos.asset_profile?.source !== normalized.source;
  if (!sameIdentity || changed) {
    pos.asset_profile = {
      ...normalized,
      validated_at: sameIdentity ? (pos.asset_profile?.validated_at || normalized.validated_at) : normalized.validated_at,
    };
  }
  if (pos.adopted && pairName && !pairNamesMatch(pos.pool_name, pairName)) {
    if (pos.pool_name !== pairName) {
      pos.pool_name = pairName;
      changed = true;
    }
  }
  if (changed) save(state);
  return changed;
}

/**
 * Record the valuation quality of the latest on-chain sample and control when
 * an adopted position becomes eligible for automatic management.
 */
export function recordPositionValuationState(positionAddress, {
  quality = "invalid",
  asset_profile = null,
  pair_name = null,
} = {}) {
  if (!positionAddress) return { management_armed: false, valid_ticks: 0 };
  const state = load();
  const pos = posAt(state, positionAddress);
  if (!pos || pos.closed) {
    return { management_armed: false, valid_ticks: 0 };
  }

  let changed = false;
  const normalized = normalizeAssetProfile(asset_profile);
  if (normalized) {
    const sameIdentity = JSON.stringify(comparableAssetProfile(pos.asset_profile || null)) === JSON.stringify(comparableAssetProfile(normalized));
    if (!sameIdentity) {
      pos.asset_profile = {
        ...normalized,
        validated_at: normalized.validated_at || new Date().toISOString(),
      };
      changed = true;
    }
  }
  if (pos.adopted && pair_name && !pairNamesMatch(pos.pool_name, pair_name)) {
    pos.pool_name = pair_name;
    changed = true;
  }
  if (backfillTrackedPoolName(pos, pair_name)) changed = true;

  if (pos.adopted === true) {
    const required = Math.max(1, Math.floor(Number(config.management?.postAdoptionValidTicks ?? 2)));
    const priorTicks = Math.max(0, Number(pos.valuation_valid_ticks ?? 0));
    const validTicks = quality === "valid" ? Math.min(required, priorTicks + 1) : 0;
    if (pos.valuation_valid_ticks !== validTicks) {
      pos.valuation_valid_ticks = validTicks;
      changed = true;
    }
    if (validTicks >= required && pos.management_armed !== true) {
      pos.management_armed = true;
      pos.management_armed_at = new Date().toISOString();
      changed = true;
      log("state", `Position ${positionAddress} automatic management armed after ${validTicks} valid valuation ticks`);
    } else if (validTicks < required && pos.management_armed !== true) {
      if (pos.management_armed !== false) {
        pos.management_armed = false;
        changed = true;
      }
      if (pos.management_armed_at != null) {
        pos.management_armed_at = null;
        changed = true;
      }
    }
  } else if (pos.management_armed !== true) {
    // Older bot-created rows predate this field; preserve their existing
    // immediately-managed semantics.
    pos.management_armed = true;
    pos.management_armed_at ||= new Date().toISOString();
    changed = true;
  }

  if (changed) save(state);
  return {
    management_armed: pos.management_armed !== false,
    valid_ticks: Number(pos.valuation_valid_ticks ?? 0),
    quality,
    asset_profile: pos.asset_profile || null,
    pair_name: pos.pool_name || null,
  };
}

/**
 * Add gas cost to an existing position (e.g. from claims or swaps during its lifetime).
 */
export function addGasToPosition(positionAddress, gasSol) {
  const state = load();
  const pos = posAt(state, positionAddress);
  if (pos) {
    pos.total_gas_sol = (pos.total_gas_sol ?? 0) + gasSol;
  }
  state.cumulative_gas_sol = (state.cumulative_gas_sol ?? 0) + gasSol;
  save(state);
}

/**
 * Mark a position as out of range (sets timestamp on first detection).
 */
export function markOutOfRange(position_address) {
  const state = load();
  const pos = posAt(state, position_address);
  if (!pos) return;
  if (!pos.out_of_range_since) {
    pos.out_of_range_since = new Date().toISOString();
    save(state);
    log("state", `Position ${position_address} marked out of range`);
  }
}

/** Remember how long the out-of-range spell that is ending lasted (a re-range ends it before it is detected). */
function noteOorSpellEnded(pos, now = Date.now()) {
  const since = pos?.out_of_range_since ? new Date(pos.out_of_range_since).getTime() : NaN;
  if (!Number.isFinite(since)) return;
  pos.last_oor_ended_at = new Date(now).toISOString();
  pos.last_oor_minutes = Math.round(((now - since) / 60000) * 10) / 10;
  // Every finished spell adds up: the closed record's time in range used to subtract only the
  // spell still open at the close (baton-SOL: "99.8 % in range" after days below its range).
  pos.total_oor_minutes = Math.round(((Number(pos.total_oor_minutes) || 0) + Math.max(0, (now - since) / 60000)) * 10) / 10;
}

const MAX_REBALANCE_EVENTS = 12;

/**
 * Rebalance event (2026-10-03, capture only — no rule reads it): what the position looked like
 * when its range was moved on-chain by someone else (the operator's Meteora-UI Rebalance), so the
 * technique can be graded from closed records. Pure.
 *   side: where the price sat relative to the OLD range (above | below | in_range)
 *   bins_outside: how far outside; oor_minutes: how long (the spell usually ends at the re-range)
 *   new_bins_below / new_bins_above: the new range around the active bin (two_sided = both > 0)
 *   pnl_before / pnl_after: last reading before the re-range and the first after (its cost)
 */
export function buildRebalanceEvent(pos, { previousMin, previousMax, lower_bin, upper_bin, active_bin, pnl_after, suspicious = false, now = Date.now() } = {}) {
  const n = (v) => (v == null || !Number.isFinite(Number(v)) ? null : Number(v));
  const pMin = n(previousMin), pMax = n(previousMax), lo = n(lower_bin), up = n(upper_bin), act = n(active_bin);
  let side = null, binsOutside = null;
  if (act != null && pMin != null && pMax != null) {
    if (act > pMax) { side = "above"; binsOutside = act - pMax; }
    else if (act < pMin) { side = "below"; binsOutside = pMin - act; }
    else { side = "in_range"; binsOutside = 0; }
  }
  let oorMinutes = null;
  const since = pos?.out_of_range_since ? new Date(pos.out_of_range_since).getTime() : NaN;
  const ended = pos?.last_oor_ended_at ? new Date(pos.last_oor_ended_at).getTime() : NaN;
  if (Number.isFinite(since)) oorMinutes = Math.round(((now - since) / 60000) * 10) / 10;
  else if (Number.isFinite(ended) && now - ended <= 120_000 && n(pos.last_oor_minutes) != null) oorMinutes = n(pos.last_oor_minutes);
  const hist = Array.isArray(pos?.pnl_tick_history) ? pos.pnl_tick_history : [];
  const below = act != null && lo != null ? act - lo : null;
  const above = act != null && up != null ? up - act : null;
  const refTime = new Date(pos?.adopted_at || pos?.deployed_at || NaN).getTime();
  return {
    at: new Date(now).toISOString(),
    from: [pMin, pMax],
    to: [lo, up],
    active_bin: act,
    side,
    bins_outside: binsOutside,
    oor_minutes: oorMinutes,
    new_bins_below: below,
    new_bins_above: above,
    two_sided: below != null && above != null ? below > 0 && above > 0 : null,
    pnl_before: hist.length ? n(hist[hist.length - 1]) : null,
    pnl_after: suspicious ? null : n(pnl_after),
    peak_before: n(pos?.peak_pnl_pct),
    age_minutes: Number.isFinite(refTime) ? Math.round((now - refTime) / 60000) : null,
  };
}

/**
 * Mark a position as back in range (clears OOR timestamp).
 */
export function markInRange(position_address) {
  const state = load();
  const pos = posAt(state, position_address);
  if (!pos) return;
  if (pos.out_of_range_since) {
    noteOorSpellEnded(pos);
    pos.out_of_range_since = null;
    save(state);
    log("state", `Position ${position_address} back in range`);
  }
}

/**
 * Toggle or set the lazy flag on a tracked position.
 */
export function setPositionLazy(position_address, lazyValue) {
  const state = load();
  const pos = posAt(state, position_address);
  if (!pos) return null;
  pos.lazy = !!lazyValue;
  save(state);
  log("state", `Position ${position_address} lazy mode set to ${pos.lazy}`);
  return pos.lazy;
}

/**
 * How many minutes has a position been out of range?
 * Returns 0 if currently in range.
 */
export function minutesOutOfRange(position_address) {
  const state = load();
  const pos = posAt(state, position_address);
  if (!pos || !pos.out_of_range_since) return 0;
  const ms = Date.now() - new Date(pos.out_of_range_since).getTime();
  return Math.floor(ms / 60000);
}

/**
 * Accumulate into the claim ledger. `sol`/`usd` are the claim-time value of the
 * same fees, so they stay comparable with Meteora's allTimeFees.total.sol/.usd.
 * `total_fees_claimed_usd` keeps its legacy solMode unit (SOL under solMode —
 * see the unit landmine in CLAUDE.md); the _sol/_true_usd pair never does.
 */
function addToClaimLedger(pos, sol, usd) {
  const solNum = Number.isFinite(Number(sol)) ? Number(sol) : 0;
  const usdNum = Number.isFinite(Number(usd)) ? Number(usd) : 0;
  pos.total_fees_claimed_sol = (pos.total_fees_claimed_sol || 0) + solNum;
  pos.total_fees_claimed_true_usd = (pos.total_fees_claimed_true_usd || 0) + usdNum;
  pos.total_fees_claimed_usd = (pos.total_fees_claimed_usd || 0)
    + (config.management.solMode ? solNum : usdNum);
  if (pos.cumulative_fees_claimed_sol != null) {
    pos.cumulative_fees_claimed_sol = (pos.cumulative_fees_claimed_sol || 0) + solNum;
    pos.cumulative_fees_claimed_true_usd = (pos.cumulative_fees_claimed_true_usd || 0) + usdNum;
    pos.cumulative_fees_claimed_usd = (pos.cumulative_fees_claimed_usd || 0)
      + (config.management.solMode ? solNum : usdNum);
  }
  return solNum;
}

/**
 * The claim ledger as it stands now, { sol, usd }, or null when the position is not tracked. Take it
 * before the fees of a claim are read and hand it to recordClaim once the claim landed.
 */
export function claimLedgerOf(position_address) {
  const peeked = peekTrackedPosition(position_address);
  return peeked ? { sol: Number(peeked.total_fees_claimed_sol) || 0, usd: Number(peeked.total_fees_claimed_true_usd) || 0 } : null;
}

/**
 * Record a fee claim event.
 *
 * `before` (claimLedgerOf) makes the claim count once: while its transaction is being confirmed the
 * poller can read Meteora's record that already contains it and syncClaimedFeesFloor raises the
 * ledger, so the ledger then only goes up to before + this claim, never by it again (LM-SOL
 * 2027-01-02). If that raise was an older claim Meteora booked late, this one is short by the
 * smaller of the two until Meteora books it: too low for that time, never too high for good.
 * Without `before` the amount is added.
 *
 * The amount matters beyond bookkeeping: tools/pnl.js floors Meteora's lagging
 * allTimeFees with this ledger, because claimable fees are read on-chain (zero
 * the instant a claim lands) while the indexer catches up minutes later. Without
 * a recorded amount the claimed fee belongs to neither term and live pnl_pct
 * drops by the fee %, firing phantom trailing-TP / stop-loss exits.
 */
export function recordClaim(position_address, { sol = 0, usd = 0 } = {}, before = null) {
  const state = load();
  const pos = posAt(state, position_address);
  if (!pos) return;
  pos.last_claim_at = new Date().toISOString();
  // A claim ends any low-yield streak; the claim quiet period (low-yield-guard.js) starts now.
  pos.low_yield_streak = null;
  pos.own_fee_samples = null; // own-fee history starts over after the claim
  const solNum = Number.isFinite(Number(sol)) ? Number(sol) : 0;
  const usdNum = Number.isFinite(Number(usd)) ? Number(usd) : 0;
  const missing = (claimed, was, now) => (Number.isFinite(was) ? Math.min(claimed, Math.max(0, was + claimed - (Number(now) || 0))) : claimed);
  addToClaimLedger(pos, missing(solNum, before?.sol, pos.total_fees_claimed_sol), missing(usdNum, before?.usd, pos.total_fees_claimed_true_usd));
  pos.notes.push(`Claimed ~◎${solNum.toFixed(6)} fees at ${pos.last_claim_at}`);
  save(state);
}

/**
 * Synchronize position claimed fees with external indexer (Meteora allTimeFees).
 * If the indexer reports a higher claimed fee than our local ledger (e.g. from
 * pre-adoption claims or manual claims on Meteora UI), floor the local ledger up
 * to match the indexer. Never decrements the ledger (which protects against lagging indexer).
 */
export function syncClaimedFeesFloor(position_address, { sol = 0, usd = 0 } = {}) {
  const solNum = Number.isFinite(Number(sol)) ? Math.max(0, Number(sol)) : 0;
  const usdNum = Number.isFinite(Number(usd)) ? Math.max(0, Number(usd)) : 0;
  if (solNum <= 0 && usdNum <= 0) return false;

  const state = load();
  const pos = posAt(state, position_address);
  if (!pos) return false;

  const currentSol = Number(pos.total_fees_claimed_sol) || 0;
  const currentTrueUsd = Number(pos.total_fees_claimed_true_usd) || 0;

  // Only update if indexer reports higher than what we have recorded
  const deltaSol = Math.max(0, solNum - currentSol);
  const deltaUsd = Math.max(0, usdNum - currentTrueUsd);

  // Require a non-trivial delta to avoid floating point churn
  if (deltaSol <= 0.000001 && deltaUsd <= 0.01) return false;

  pos.total_fees_claimed_sol = Math.max(currentSol, solNum);
  pos.total_fees_claimed_true_usd = Math.max(currentTrueUsd, usdNum);
  pos.total_fees_claimed_usd = config.management.solMode
    ? pos.total_fees_claimed_sol
    : pos.total_fees_claimed_true_usd;

  if (pos.cumulative_fees_claimed_sol != null) {
    pos.cumulative_fees_claimed_sol = (pos.cumulative_fees_claimed_sol || 0) + deltaSol;
    pos.cumulative_fees_claimed_true_usd = (pos.cumulative_fees_claimed_true_usd || 0) + deltaUsd;
    pos.cumulative_fees_claimed_usd = config.management.solMode
      ? pos.cumulative_fees_claimed_sol
      : pos.cumulative_fees_claimed_true_usd;
  }

  save(state);
  log("state", `Position ${position_address.slice(0, 8)} claimed fees floored to indexer: sol=${pos.total_fees_claimed_sol.toFixed(6)}, usd=$${pos.total_fees_claimed_true_usd.toFixed(2)}`);
  return true;
}

/**
 * Append to the recent events log (shown in every prompt).
 */
function pushEvent(state, event) {
  if (!state.recentEvents) state.recentEvents = [];
  const stamped = { ts: new Date().toISOString(), ...event };
  state.recentEvents.push(stamped);
  if (state.recentEvents.length > MAX_RECENT_EVENTS) {
    state.recentEvents = state.recentEvents.slice(-MAX_RECENT_EVENTS);
  }
  // Queue for the append-only position_events audit table (pg backend only;
  // ignored by the json backend, which keeps everything in recentEvents).
  _pendingEvents.push(stamped);
}

/**
 * Mark a position as closed.
 */
export function recordClose(position_address, reason) {
  const state = load();
  const pos = posAt(state, position_address);
  if (!pos) return;
  pos.closed = true; markOpenPoolsDirty();
  clearAvgCostBasis(pos); // the cost basis ends with the position (summary kept for the record)
  clearHandsOff(pos); // the operator's hands-off ends with the position
  clearFlowGuard(pos); // the operator-armed flow guard ends with the position (summary kept for the record)
  clearCloseInProgress(pos); // half-finished close (close-resume.js): done
  pos.closed_at = new Date().toISOString();
  pos.close_reason = reason;
  pos.tvl_floor_exit = null; // streak / HOLD-override stamp end with the position
  pos.hold_thin_limit = null;
  if (pos.hold_thin_limit_exempt != null) clearHoldThinLimitExempt(pos);
  resetHoldTakeProfit(pos); // streak + HOLD-override stamp end with the position (summary kept for the record)
  pos.notes.push(`Closed at ${pos.closed_at}: ${reason}`);
  pushEvent(state, { action: "close", position: position_address, pool_name: pos.pool_name || pos.pool, reason });
  save(state);
  log("state", `Position ${position_address} marked closed: ${reason}`);
}

/**
 * Set a persistent instruction for a position (e.g. "hold until 5% profit").
 * Overwrites any previous instruction. Pass null to clear.
 */
export function setPositionInstruction(position_address, instruction) {
  const state = load();
  const pos = posAt(state, position_address);
  if (!pos) return false;
  pos.instruction = sanitizeStoredText(instruction);
  touchAgent(pos);
  save(state);
  log("state", `Position ${position_address} instruction set: ${pos.instruction}`);
  return true;
}

/**
 * Enable or disable an explicit operator hold for a position.
 *
 * An operator hold is stronger than free-text instructions: it suppresses every
 * automatic close/flip path (TP, SL, trailing, OOR, crash/rug and health review)
 * while leaving fee claims available. It is persisted so a restart cannot lose
 * the operator's intent. Manual /close remains an explicit operator action.
 */
/**
 * The high a HELD position's give-back is measured from (2026-10-10). The exit stack's
 * `peak_pnl_pct` is frozen while a position is on HOLD — both hold branches skip the evaluator
 * and `confirmPeak` — so the alert measured from whatever the peak was when the hold began
 * (SIB-SOL: "peak 0.15 % → −13.84 %" after a run to +14.8 % inside the hold). `hold_peak_pnl_pct`
 * is display/alert-only: no exit rule reads it and `peak_pnl_pct` is never written from it.
 * Returns NaN when there is no reference.
 */
export function holdGiveBackReferencePct(pos) {
  if (!pos) return NaN;
  if (pos.hold_mode === true && pos.hold_peak_pnl_pct != null && Number.isFinite(Number(pos.hold_peak_pnl_pct))) {
    return Number(pos.hold_peak_pnl_pct);
  }
  return Number(pos.peak_pnl_pct);
}

/** A repeat of the same reading counts as a second one only after this long (two ~15 s valuation refreshes). */
export const HOLD_PEAK_RECONFIRM_MS = 30_000;

/**
 * Advance a held position's own high. Pure apart from mutating `pos`; returns
 * { changed, seeded, raised, peak }. Held positions keep no valuation reference
 * (forgetValuationReference), so there is no jump guard here; instead a new high needs TWO
 * distinct readings above the current one and takes the LOWER of them (confirmPeak's
 * streak-minimum): one outlier never becomes the reference, and an outlier that follows a real
 * small rise only confirms the small rise. The 5 s poller repeats one valuation several times,
 * so an identical reading is a second one only when it still stands HOLD_PEAK_RECONFIRM_MS later.
 * A missing field (position already held when this shipped) seeds from `peak_pnl_pct`.
 */
export function advanceHoldPeak(pos, currentPnlPct, nowMs = Date.now()) {
  const cur = Number(currentPnlPct);
  if (!pos || pos.closed || pos.hold_mode !== true || currentPnlPct == null || !Number.isFinite(cur)) {
    return { changed: false, seeded: false, raised: false, peak: null };
  }
  let changed = false, seeded = false;
  if (pos.hold_peak_pnl_pct == null || !Number.isFinite(Number(pos.hold_peak_pnl_pct))) {
    // After a percent-basis switch (redeposit-basis.js) the frozen confirmed peak is on the old
    // basis: seed from this reading instead.
    const reseed = pos.hold_peak_reseed === true;
    if (pos.hold_peak_reseed != null) delete pos.hold_peak_reseed;
    const confirmed = !reseed && pos.peak_pnl_pct != null ? Number(pos.peak_pnl_pct) : NaN;
    pos.hold_peak_pnl_pct = Number.isFinite(confirmed) ? confirmed : cur;
    pos.hold_peak_at = new Date(nowMs).toISOString();
    pos.hold_peak_pending = null;
    changed = true; seeded = true;
  }
  const peak = Number(pos.hold_peak_pnl_pct);
  if (cur <= peak) {
    if (pos.hold_peak_pending != null) { pos.hold_peak_pending = null; changed = true; }
    return { changed, seeded, raised: false, peak };
  }
  const pend = pos.hold_peak_pending;
  if (!pend) {
    pos.hold_peak_pending = { pct: cur, count: 1, last_pct: cur, last_at: nowMs };
    return { changed: true, seeded, raised: false, peak };
  }
  const distinct = cur !== Number(pend.last_pct) || nowMs - Number(pend.last_at) >= HOLD_PEAK_RECONFIRM_MS;
  if (!distinct) return { changed, seeded, raised: false, peak };
  const level = Math.min(Number(pend.pct), cur);
  pos.hold_peak_pnl_pct = Math.max(peak, level);
  pos.hold_peak_at = new Date(nowMs).toISOString();
  pos.hold_peak_pending = null;
  return { changed: true, seeded, raised: true, peak: pos.hold_peak_pnl_pct, from: peak };
}

/**
 * Path extremes of one reading: MFE / MAE (unconfirmed, 2 dp) and the deepest excursion past
 * each range edge. RECORD-ONLY fields — no exit rule reads them (readers: the three perf-record
 * sites in tools/dlmm.js, scripts/replay, the dashboard). Shared by the evaluator
 * (updatePnlAndCheckExits) and the hold branches (noteHoldPathReading) so both move them the
 * same way. Mutates `pos`; returns true when a value changed.
 */
export function advancePathExtremes(pos, { pnl_pct, pnl_pct_suspicious, active_bin, lower_bin, upper_bin } = {}) {
  let changed = false;
  if (!pnl_pct_suspicious && pnl_pct != null && Number.isFinite(pnl_pct)) {
    const r = Math.round(pnl_pct * 100) / 100;
    if (pos.mfe_pnl_pct == null || r > pos.mfe_pnl_pct) { pos.mfe_pnl_pct = r; changed = true; }
    if (pos.mae_pnl_pct == null || r < pos.mae_pnl_pct) { pos.mae_pnl_pct = r; changed = true; }
  }
  if (active_bin != null && lower_bin != null && Number(active_bin) < Number(lower_bin)) {
    const d = Number(lower_bin) - Number(active_bin);
    if (Number.isFinite(d) && d > (pos.max_bins_below ?? 0)) { pos.max_bins_below = d; changed = true; }
  }
  if (active_bin != null && upper_bin != null && Number(active_bin) > Number(upper_bin)) {
    const d = Number(active_bin) - Number(upper_bin);
    if (Number.isFinite(d) && d > (pos.max_bins_above ?? 0)) { pos.max_bins_above = d; changed = true; }
  }
  return changed;
}

/**
 * Path tracking while a position is ON HOLD (2026-10-11). Both hold branches skip the
 * evaluator, so mfe / mae / max_bins froze at the hold start and the perf record of a
 * position closed while (or after being) held carried pre-hold figures (CRAWL-SOL 69F2FsPS:
 * recorded peak 1.23 % after a run to +66 %). Trusted readings only — the evaluator's own
 * conditions (management-ready, SOL basis) plus not suspicious, since a held position keeps
 * no valuation-jump reference. Touches nothing an exit rule reads: not `peak_pnl_pct`, not
 * `trailing_active`, not `pnl_tick_history`. Saves only when a value moved.
 */
export function noteHoldPathReading(position_address, positionData) {
  const p = positionData;
  if (!p || p.pnl_management_ready === false || p.pnl_pct_suspicious === true) return false;
  if (p.pnl_basis != null && p.pnl_basis !== "sol") return false;
  const state = load();
  const pos = posAt(state, position_address);
  if (!pos || pos.closed || pos.hold_mode !== true) return false;
  const changed = advancePathExtremes(pos, p);
  if (changed) save(state);
  return changed;
}

/** Perf-record fields that let later grading separate held positions (three sites, tools/dlmm.js). */
export function holdRecordFields(pos) {
  const held = pos?.hold_mode === true;
  const peak = held && pos.hold_peak_pnl_pct != null ? Number(pos.hold_peak_pnl_pct) : NaN;
  return {
    was_held: pos?.ever_held === true || held, // ever on hold (a hold set before `ever_held` existed counts while it lasts)
    hold_peak_pnl_pct: Number.isFinite(peak) ? peak : null, // the held high — only when closed while held
  };
}

/**
 * Grace counterfactual, LOG ONLY (grace-shadow.js): feed one trusted reading of a position in a
 * profit grace — the same stream state.confirmPeak sees (poller: fresh and not suspect with the
 * poller's confirmTicks; management cycle: not suspect, confirmTicks 1). Writes `grace_shadow`
 * only; no grace, peak or exit field. Returns the advance result.
 */
export function noteGraceShadowReading(position_address, pnlPct, { confirmTicks = 2, nowMs = Date.now() } = {}, mgmtConfig = config.management) {
  const state = load();
  const pos = posAt(state, position_address);
  if (!pos || pos.closed) return { changed: false, event: null };
  // A capital re-base is pending (capital-rebase.js): this reading may be on the old capital — the
  // simulation was reset at the change and is re-seeded from the first reading after it settles.
  if (pos.capital_rebase_pending) return { changed: false, event: null, skipped: "capital_rebase_pending" };
  const r = advanceGraceShadow(pos, { pnlPct, confirmTicks, nowMs, mgmt: mgmtConfig, evaluateTrailing: evaluateTrailingTakeProfit });
  if (r.changed) save(state); // the one [GRACE_SHADOW] line is logged when the grace ends
  return r;
}

/**
 * Grace profit lock, LOG ONLY (grace-lock-shadow.js, 2026-11-24): feed one trusted reading of a
 * position in a profit grace (the same stream as noteGraceShadowReading) with its active bin.
 * Writes `grace_lock_shadow` only; no grace, peak, stop or exit field. The first would-close
 * logs one `[GRACE_LOCK_SHADOW]` line. Returns the advance result.
 */
export function noteGraceLockShadowReading(position_address, pnlPct, { activeBin = null, nowMs = Date.now() } = {}, mgmtConfig = config.management) {
  const state = load();
  const pos = posAt(state, position_address);
  if (!pos || pos.closed) return { changed: false, event: null };
  if (pos.capital_rebase_pending) return { changed: false, event: null, skipped: "capital_rebase_pending" }; // see noteGraceShadowReading
  const r = advanceGraceLockShadow(pos, { pnlPct, activeBin, nowMs, mgmt: mgmtConfig });
  if (r.changed) save(state);
  if (r.event === "fired") log("grace_lock_shadow", graceLockShadowLine(pos.grace_lock_shadow, pos.pool_name || position_address));
  return r;
}

/**
 * Reading guard on non-held positions, LOG ONLY (reading-guard-shadow.js, 2026-11-25): feed one
 * reading AFTER the live path (assessValuation → confirmPeak → evaluator → exit signal) acted on
 * it. `before` = readingGuardSnapshot taken before confirmPeak (null = mode off). Writes the
 * capture field only, saves only when an episode opens / ends or one of its flags flips, logs one
 * `[READING_GUARD_SHADOW]` line per episode start and end. Changes no live field and no exit.
 */
export function noteReadingGuardReading(position_address, row, { before = null, suspect = false, exit = null, registration = null, source = "poller", nowMs = Date.now() } = {}, mgmtConfig = config.management) {
  const state = load();
  const pos = posAt(state, position_address);
  if (!pos || pos.closed) return { changed: false, lines: [] };
  const r = advanceReadingGuardShadow(pos, position_address, { row, before, suspect, exit, registration, source, mgmt: mgmtConfig, nowMs });
  if (r.changed) save(state);
  for (const line of r.lines) log("reading_guard", line);
  return r;
}

/**
 * Hold-limit bounce shadow, LOG ONLY (hold-limit-bounce-shadow.js, 2026-11-29): the thin-pool
 * hold limit's proof completed on this held position — start its one simulation (first proof
 * only). `fire` = { pnl_f, bin_f, bin_step, capital_sol, lower_bin, pair, mode }. Writes
 * the bounce-shadow field only; logs one [HOLD_LIMIT_BOUNCE_SHADOW] line. Returns the state or null.
 */
export function startHoldLimitBounceShadow(position_address, fire = {}, nowMs = Date.now()) {
  try {
    const state = load();
    const pos = posAt(state, position_address);
    if (!pos || pos.closed || pos.hold_limit_bounce_shadow != null) return null;
    const st = startBounceShadow({ ...fire, at: nowMs });
    if (!st) return null;
    st.sim_saved_at = nowMs;
    pos.hold_limit_bounce_shadow = st;
    save(state);
    log("hold_limit_bounce", bounceShadowFireLine(fire.pair || pos.pool_name || position_address, st, fire.mode || "shadow"));
    return st;
  } catch { return null; /* log only */ }
}

/**
 * Hold-limit bounce shadow, LOG ONLY: one usable own reading of a held position with an open
 * simulation ({ pnl_pct: the limit's figure, bin, source: "own" }). Saves on a material change
 * (low, trigger, fill, end) and otherwise at most every 60 s; logs one line at the end.
 */
export function noteHoldLimitBounceReading(position_address, reading, nowMs = Date.now()) {
  try {
    const state = load();
    const pos = posAt(state, position_address);
    if (!pos || pos.closed) return null;
    const cur = pos.hold_limit_bounce_shadow;
    if (!isBounceShadowOpen(cur)) return null;
    const r = advanceBounceShadow(cur, { ...reading, at: reading?.at ?? nowMs }, {}, nowMs);
    if (r.state === cur) return r;
    pos.hold_limit_bounce_shadow = r.state;
    if (r.changed || nowMs - (Number(cur.sim_saved_at) || 0) >= BOUNCE_SAVE_EVERY_MS) {
      r.state.sim_saved_at = nowMs;
      save(state);
    }
    if (r.finished) log("hold_limit_bounce", bounceShadowEndLine(pos.pool_name || position_address, r.state));
    return r;
  } catch { return null; /* log only */ }
}

/** End an open bounce simulation on the position object (caller saves). Returns true when ended. */
function endOpenBounceShadow(pos, position_address, endedBy, reason, nowMs = Date.now()) {
  try {
    if (!isBounceShadowOpen(pos?.hold_limit_bounce_shadow)) return false;
    pos.hold_limit_bounce_shadow = endBounceShadow(pos.hold_limit_bounce_shadow, endedBy, reason, nowMs);
    log("hold_limit_bounce", bounceShadowEndLine(pos.pool_name || position_address, pos.hold_limit_bounce_shadow));
    return true;
  } catch { return false; /* log only */ }
}

/**
 * Trailing re-read confirmation, LOG ONLY (trail-reread-shadow.js, 2026-12-01, efficiency E4): feed
 * one observation of the live path (poller / management reading, not-ready reading) AFTER it acted.
 * Writes `trail_reread_shadow` only, saves only when an episode starts or ends; logs one
 * `[TRAIL_REREAD_SHADOW]` line per start and end. Returns { launch } when a re-read must be started
 * (its in-flight slot is reserved), else null. Never throws; the cheap pre-check touches nothing.
 */
export function noteTrailRereadReading(position_address, obs, mgmtConfig = config.management, nowMs = Date.now()) {
  let r = null;
  let pos = null;
  try {
    if (!trailRereadWants(peekTrackedPosition(position_address), obs, mgmtConfig)) return null;
    const state = load();
    pos = posAt(state, position_address);
    r = advanceTrailRereadShadow(pos, position_address, obs, mgmtConfig, nowMs);
    if (r.changed) save(state);
    for (const line of r.lines) log("trail_reread_shadow", line);
    return r;
  } catch {
    if (r?.launch) {
      releaseTrailReread(); // the re-read will not be started: free its reserved slot
      // …and never leave a "pending" behind for a later successful save to persist.
      try { markTrailRereadSaveFailed(pos, r.launch.first_at); } catch { /* log only */ }
    }
    return null; /* log only */
  }
}

/**
 * Trailing re-read, LOG ONLY: the isolated re-read of the episode started at `firstAt` answered
 * (or timed out). Writes the episode's re-read fields only. Never throws.
 */
export function noteTrailRereadResult(position_address, firstAt, result) {
  try {
    const state = load();
    const peek = rawPos(state, position_address);
    if (!peek) return null;
    // A result for a position that has closed is dropped: the record already says
    // unresolved:closed_before_result, and a closed row is never written for it.
    if (peek.closed) { noteTrailRereadDroppedAfterClose(); return null; }
    const r = applyTrailRereadToPos(peek, firstAt, result, { dryRun: true });
    if (!r.changed) return r;
    const out = applyTrailRereadToPos(posAt(state, position_address), firstAt, result);
    save(state);
    return out;
  } catch { return null; /* log only */ }
}

/**
 * Trailing re-read ENFORCE (2026-12-17, trail-reread-enforce.js): the state side of a close on an
 * agreeing re-read. `consume` false: check only — null = the state allows the close, else why not
 * (trailRereadEnforceBlocker). `consume` true: the same check and, when clean, in ONE synchronous
 * step clear the live trailing streak exactly as registerExitSignal does when it fires, and mark
 * the open episode `enforced` / `fired_by_reread`; returns null then. Never throws (a throw reads
 * as a refusal).
 */
export function claimTrailRereadEnforce(position_address, { firstAt, startedAt, consume = false, mgmtConfig = config.management, nowMs = Date.now() } = {}) {
  try {
    const mode = trailRereadConfig(mgmtConfig).mode;
    const ctxFor = (pos) => (pos ? {
      firstAt, startedAt, mode,
      graceRemainingMin: profitGraceRemainingMin(pos, mgmtConfig),
      profitSuppressed: isProfitExitSuppressed(pos, "TRAILING_TP", mgmtConfig),
      handsOff: handsOffActive(pos, nowMs),
      pendingFlow: pendingFlowFor(pos, nowMs) != null,
    } : { firstAt, startedAt, mode });
    const peek = peekTrackedPosition(position_address);
    const why = trailRereadEnforceBlocker(peek, ctxFor(peek));
    if (why || !consume) return why;
    const state = load();
    const pos = posAt(state, position_address);
    const again = trailRereadEnforceBlocker(pos, ctxFor(pos));
    if (again) return again;
    pos.pending_exit_action = null;
    pos.pending_exit_count = 0;
    pos.pending_exit_started_at = null;
    pos.pending_exit_context = null;
    if (!markTrailRereadEnforceFire(pos, firstAt, nowMs)) return "the episode is no longer open (the live rule ended it)";
    save(state);
    log("state", `Position ${position_address} exit signal "TRAILING_TP" confirmed (independent re-read)`);
    return null;
  } catch (e) {
    return `state check failed: ${e?.message || e}`;
  }
}

/**
 * Trailing re-read ENFORCE bookkeeping on the episode `firstAt` (a decline reason, a failed close).
 * Never writes a closed row. Never throws.
 */
export function noteTrailRereadEnforce(position_address, firstAt, fields = {}) {
  try {
    const peek = peekTrackedPosition(position_address);
    if (!peek || peek.closed) return false;
    const state = load();
    const pos = posAt(state, position_address);
    if (!setTrailRereadEnforceFields(pos, firstAt, fields)) return false;
    save(state);
    return true;
  } catch { return false; }
}

/** Trailing re-read, LOG ONLY: an episode still open when the position closed ends `superseded`. */
export function noteTrailRereadClosed(position_address, nowMs = Date.now()) {
  try {
    const peek = peekTrackedPosition(position_address);
    if (!peek?.closed || !trailRereadNeedsCloseFinalise(peek)) return null; // the close may have failed: keep it
    const state = load();
    const pos = posAt(state, position_address);
    const r = advanceTrailRereadShadow(pos, position_address, { kind: "closed" }, config.management, nowMs);
    if (r.changed) save(state);
    for (const line of r.lines) log("trail_reread_shadow", line);
    return r;
  } catch { return null; /* log only */ }
}

/**
 * Stop confirmed on the next reading, LOG ONLY (stop-confirm-shadow.js, 2026-12-30): one reading of a non-held
 * position AFTER the live path acted on it. `obs` as advanceStopConfirmShadow's `o`, without what only this module
 * knows: the live stop levels, the mispriced-tick test and a pending capital re-base. Writes `stop_confirm_shadow`
 * only, saves only when an episode starts, ends or is complete; one log line per episode end. Never throws.
 */
export function noteStopConfirmReading(position_address, row, obs, mgmtConfig = config.management, nowMs = Date.now()) {
  try {
    const state = load();
    const pos = posAt(state, position_address);
    if (!pos || pos.closed || pos.hold_mode === true || pos.lazy) return null;
    const r = advanceStopConfirmShadow(pos, position_address, {
      ...obs,
      trusted: obs.trusted && !readsWorthlessWithValue(pos, row),
      levels: agentRuleView(pos, mgmtConfig, {}, nowMs).levels,
      stopLossPct: mgmtConfig.stopLossPct == null ? null : Number(mgmtConfig.stopLossPct),
      capitalSol: pos.amount_sol ?? null, capitalPending: !!pos.capital_rebase_pending,
    }, mgmtConfig, nowMs);
    if (r.changed) save(state);
    if (r.line) log("stop_confirm_shadow", r.line);
    return r;
  } catch (e) {
    log("state_warn", `[STOP_CONFIRM_SHADOW] ${position_address}: ${e.message}`);
    return null;
  }
}

/** The same capture, LOG ONLY: an episode still open when the position closed. */
export function noteStopConfirmClosed(position_address, nowMs = Date.now()) {
  try {
    const state = load();
    const pos = posAt(state, position_address);
    if (!pos?.closed) return null; // the close may have failed: keep it
    const r = endStopConfirmShadow(pos, position_address, "closed", nowMs);
    if (r.changed) save(state);
    if (r.line) log("stop_confirm_shadow", r.line);
    return r;
  } catch { return null; /* log only */ }
}

/** Reading guard, LOG ONLY: an episode still open when the position closed ends `closed`. */
export function noteReadingGuardClosed(position_address, nowMs = Date.now()) {
  const state = load();
  const pos = posAt(state, position_address);
  if (!pos?.closed) return { changed: false, line: null }; // the close may have failed: keep the episode
  const r = endReadingGuardShadow(pos, position_address, "closed", nowMs);
  if (r.changed) save(state);
  if (r.line) log("reading_guard", r.line);
  return r;
}

/**
 * Straddle trailing shadow, LOG ONLY (trail-straddle-shadow.js): the live trailing TP is closing
 * this position — on a straddled one stamp the verdict (`same` | `would_hold`) and log it.
 */
export function noteTrailStraddleShadowFire(position_address, pnlPct, mgmtConfig = config.management) {
  const state = load();
  const pos = posAt(state, position_address);
  if (!pos || pos.closed) return null;
  const r = stampTrailStraddleShadowFire(pos, { pnlPct, mgmt: mgmtConfig });
  if (!r) return null;
  save(state);
  log("trail_straddle_shadow", r.line);
  return r;
}

/** Higher trailing start, LOG ONLY (trail-start-shadow.js): stamps the live trailing close about to be sent. Never throws. */
export function noteTrailStartShadowFire(position_address, row, baseFeePct, mgmtConfig = config.management, nowMs = Date.now()) {
  try {
    const state = load();
    const pos = posAt(state, position_address);
    if (!pos || pos.closed) return null;
    const stamp = trailStartStamp(pos, row, {
      baseFeePct,
      stopPct: Math.max(...Object.values(agentRuleView(pos, mgmtConfig, {}, nowMs).levels)),
      pctBaseSol: rowPctBaseSol(row, pos.amount_sol, pos, redepositBasisMode(mgmtConfig)),
    }, mgmtConfig, nowMs);
    if (!stamp) return null;
    pos.trail_start_shadow = stamp;
    save(state);
    log("trail_start_shadow", trailStartLine(pos.pool_name || position_address, stamp));
    return stamp;
  } catch (e) {
    log("state_warn", `[TRAIL_START_SHADOW] ${position_address}: ${e.message}`);
    return null;
  }
}

/** Perf-record fields of the two 2026-10-19 shadows (three record sites, tools/dlmm.js). */
export function profitShadowRecordFields(pos) {
  return {
    grace_shadow: graceShadowRecordField(pos),
    trail_straddle_shadow: pos?.trail_straddle_shadow && typeof pos.trail_straddle_shadow === "object" ? { ...pos.trail_straddle_shadow } : null,
  };
}

/** Feed one trusted reading of a held position into its hold high (both hold branches). */
export function noteHoldPeakReading(position_address, currentPnlPct, nowMs = Date.now()) {
  const state = load();
  const pos = posAt(state, position_address);
  if (!pos) return { changed: false, seeded: false, raised: false, peak: null };
  const r = advanceHoldPeak(pos, currentPnlPct, nowMs);
  if (r.changed) save(state);
  if (r.raised) {
    log("state", `[HOLD_PEAK] ${pos.pool_name || position_address}: held high ${Number(r.from).toFixed(2)}% → ${Number(r.peak).toFixed(2)}% (give-back reference only; exit peak stays ${pos.peak_pnl_pct != null ? Number(pos.peak_pnl_pct).toFixed(2) : "n/a"}%)`);
  }
  return r;
}

/**
 * Hold-cohort give-back (audit 01 §4.3, 2026-09-25). Pure decision: a hold_mode position that has
 * given back >= holdGiveBackAlertPp from its confirmed peak gets ONE alert per step (10, 20, 30 … pp);
 * the step latch resets once the give-back recovers to under HALF the first step, so a second round
 * trip alerts again but a position hovering at the step line does not (SI-SOL 2026-10-03: three
 * alerts in an hour oscillating around −10 pp). Visibility only — no exit rule reads this.
 * Returns { alert, reset, drop_pp, level_pp, peak, current }.
 */
export function evaluateHoldGiveBack(pos, currentPnlPct, mgmtConfig = {}) {
  const stepPp = Number(mgmtConfig.holdGiveBackAlertPp ?? 10);
  const peak = holdGiveBackReferencePct(pos);
  const cur = Number(currentPnlPct);
  if (!pos || pos.hold_mode !== true || !(stepPp > 0) || !Number.isFinite(peak) || !Number.isFinite(cur)) {
    return { alert: false, reset: false };
  }
  const drop = peak - cur;
  const lastLevel = Number(pos.hold_giveback_alert_pp ?? 0);
  if (drop < stepPp) return { alert: false, reset: lastLevel > 0 && drop < stepPp / 2, drop_pp: drop, level_pp: 0, peak, current: cur };
  const level = Math.floor(drop / stepPp) * stepPp;
  if (level <= lastLevel) return { alert: false, reset: false, drop_pp: drop, level_pp: level, peak, current: cur };
  return { alert: true, reset: false, drop_pp: drop, level_pp: level, peak, current: cur };
}

export function noteHoldGiveBackAlert(position_address, levelPp) {
  const state = load();
  const pos = posAt(state, position_address);
  if (!pos) return false;
  pos.hold_giveback_alert_pp = Number(levelPp) || 0;
  pos.hold_giveback_alert_at = pos.hold_giveback_alert_pp > 0 ? new Date().toISOString() : null;
  save(state);
  return true;
}

/**
 * Hold that pauses profit-taking only (2026-10-04, shadow). Hold mode switches every rule
 * off, so a held position has no downside protection (DUST-SOL: held 13 h → −85 %). This
 * answers "would the stop loss have closed this held position on this valuation?" without
 * acting: the plain stop (`stopLossPct`) and, for a token young at deploy, the young-token
 * stop. Pure. `holdDownsideMode`: off | shadow (enforce is not built).
 */
export function evaluateHoldDownside(pos, currentPnlPct, mgmtConfig = {}) {
  const mode = modeFor("holdDownsideMode", mgmtConfig.holdDownsideMode);
  const cur = Number(currentPnlPct);
  if (!pos || pos.hold_mode !== true || mode === "off" || currentPnlPct == null || !Number.isFinite(cur)) {
    return { would_close: false };
  }
  const stopPct = Number(mgmtConfig.stopLossPct);
  const young = evaluateYoungStop(pos.token_age_hours_at_deploy, cur, {
    stopPct: mgmtConfig.youngStopPct, maxAgeHours: mgmtConfig.youngStopMaxAgeHours,
  });
  if (mgmtConfig.youngStopEnabled && young.wouldFire) {
    return { would_close: true, rule: "young_stop", threshold_pct: Number(mgmtConfig.youngStopPct ?? DEFAULT_YOUNG_STOP_PCT), pnl_pct: cur };
  }
  if (Number.isFinite(stopPct) && stopPct < 0 && cur <= stopPct) {
    return { would_close: true, rule: "stop_loss", threshold_pct: stopPct, pnl_pct: cur };
  }
  return { would_close: false };
}

/**
 * Record the shadow verdict on the position: the first would-close (when, at what pnl, how
 * long into the hold) and the worst / latest pnl since, so the rule can be graded against
 * what holding actually returned. Returns true on the FIRST would-close (caller logs once).
 */
export function noteHoldDownsideShadow(position_address, verdict, currentPnlPct) {
  const state = load();
  const pos = posAt(state, position_address);
  if (!pos) return false;
  const cur = Number(currentPnlPct);
  const rec = pos.hold_downside_shadow;
  if (!rec) {
    if (!verdict?.would_close) return false;
    const heldMin = pos.hold_set_at ? Math.max(0, Math.round((Date.now() - new Date(pos.hold_set_at).getTime()) / 60000)) : null;
    pos.hold_downside_shadow = {
      first_at: new Date().toISOString(), rule: verdict.rule, threshold_pct: verdict.threshold_pct,
      first_pnl_pct: cur, held_minutes_at_fire: heldMin, worst_pnl_pct: cur, last_pnl_pct: cur,
      last_at: new Date().toISOString(),
    };
    save(state);
    return true;
  }
  if (Number.isFinite(cur) && (Math.abs(cur - Number(rec.last_pnl_pct)) >= 0.5 || cur < Number(rec.worst_pnl_pct))) {
    rec.worst_pnl_pct = Math.min(Number(rec.worst_pnl_pct), cur);
    rec.last_pnl_pct = cur;
    rec.last_at = new Date().toISOString();
    save(state);
  }
  return false;
}

/**
 * Lifetime vs managed-span PnL on an adopted position (2026-10-11, LOG ONLY). An open adopted
 * position with an adoption basis is valued on Meteora's LIFETIME figures, so if the bot ever
 * adopts an old account carrying real pre-adoption PnL, every exit rule reads lifetime PnL
 * instead of the managed span's (25 bases so far, all taken within 5 minutes of account
 * creation; 2 with an offset of −1.2 / −2.1 pp, no exit decision changed). This answers "would
 * the rules decide differently on the managed figure?" and changes nothing. Pure.
 *   managed pnl SOL = lifetime pnl SOL − adoptionPrePnlSol(pos); managed % on amount_sol.
 * null without a basis, when |pre-adoption pnl| <= max(◎0.01, 1 % of amount_sol), when the
 * valuation carries no SOL pnl (`pnl_sol`, or `pnl_usd` under solMode), or when `adoptionPnlShadowMode` is off (off | shadow).
 * Rules compared: stop loss, young stop, trailing arm / fire (peak shifted by the same
 * offset — an approximation when the lifetime % sits on another deposit base) and the
 * thin-pool hold limit. Each: { lifetime, managed, diverges }.
 */
export function evaluateAdoptionPnlShadow(pos, positionData, mgmtConfig = {}) {
  if (modeFor("adoptionPnlShadowMode", mgmtConfig.adoptionPnlShadowMode) === "off") return null;
  const pre = adoptionPrePnlSol(pos);
  if (pre == null) return null;
  const capital = Number(pos?.amount_sol);
  if (!(capital > 0)) return null;
  if (Math.abs(pre) <= Math.max(0.01, 0.01 * capital)) return null;
  // The scan row carries SOL pnl as `pnl_sol` when present, else in `pnl_usd` under solMode
  // (the unit landmine; same read as closePosition's cache fallback).
  const rawSol = positionData?.pnl_sol ?? (mgmtConfig.solMode ? positionData?.pnl_usd : null);
  const lifetimeSol = rawSol == null ? NaN : Number(rawSol);
  const lifetimePct = positionData?.pnl_pct == null ? NaN : Number(positionData.pnl_pct);
  if (!Number.isFinite(lifetimeSol) || !Number.isFinite(lifetimePct)) return null;
  const r2 = (x) => Math.round(x * 100) / 100;
  const managedSol = lifetimeSol - pre;
  const managedPct = (managedSol / capital) * 100;
  const offsetPp = lifetimePct - managedPct;
  const rules = {};
  const put = (name, lifetime, managed) => { rules[name] = { lifetime, managed, diverges: lifetime !== managed }; };

  const stopPct = Number(mgmtConfig.stopLossPct);
  if (mgmtConfig.stopLossPct != null && Number.isFinite(stopPct) && stopPct < 0) {
    put("stop_loss", lifetimePct <= stopPct, managedPct <= stopPct);
  }
  if (mgmtConfig.youngStopEnabled) {
    const opts = { stopPct: mgmtConfig.youngStopPct, maxAgeHours: mgmtConfig.youngStopMaxAgeHours };
    put("young_stop",
      evaluateYoungStop(pos.token_age_hours_at_deploy, lifetimePct, opts).wouldFire,
      evaluateYoungStop(pos.token_age_hours_at_deploy, managedPct, opts).wouldFire);
  }
  if (mgmtConfig.trailingTakeProfit) {
    const trigger = Number(mgmtConfig.trailingTriggerPct ?? 3);
    const drop = Number(mgmtConfig.trailingDropPct ?? 1.5);
    const storedPeak = Number(pos.peak_pnl_pct);
    const lifePeak = Math.max(Number.isFinite(storedPeak) ? storedPeak : -Infinity, lifetimePct);
    const managedPeak = lifePeak - offsetPp;
    const lifeArm = lifePeak >= trigger, managedArm = managedPeak >= trigger;
    put("trailing_arm", lifeArm, managedArm);
    put("trailing_fire", lifeArm && lifetimePct <= lifePeak - drop, managedArm && managedPct <= managedPeak - drop);
  }
  const thinCfg = holdThinLimitConfig(mgmtConfig);
  if (pos.hold_mode === true && thinCfg.mode !== "off" && pos.hold_thin_limit_exempt !== true && !handsOffActive(pos) && thinPoolEntry(pos, thinCfg).thin) {
    put("hold_limit", lifetimePct <= thinCfg.limitPct, managedPct <= thinCfg.limitPct);
  }
  const diverging = Object.keys(rules).filter((k) => rules[k].diverges);
  return {
    pre_pnl_sol: pre,
    lifetime_sol: Math.round(lifetimeSol * 1e6) / 1e6, managed_sol: Math.round(managedSol * 1e6) / 1e6,
    lifetime_pct: r2(lifetimePct), managed_pct: r2(managedPct), offset_pp: r2(offsetPp),
    rules, diverges: diverging.length > 0, diverging_rules: diverging,
  };
}

export const ADOPTION_PNL_SHADOW_LOG_INTERVAL_MS = 10 * 60_000;

/**
 * Store the shadow verdict on the position (`adoption_pnl_shadow`: offset_pp, lifetime_pct,
 * managed_pct, first_divergence_at, rule) and say whether to log: at most once per 10 minutes
 * per position, and always on the FIRST divergence. Writes only when it logs.
 * Returns { log, first_divergence }.
 */
export function noteAdoptionPnlShadow(position_address, verdict, nowMs = Date.now()) {
  if (!verdict) return { log: false, first_divergence: false };
  const state = load();
  const pos = posAt(state, position_address);
  if (!pos || pos.closed) return { log: false, first_divergence: false };
  const rec = pos.adoption_pnl_shadow || null;
  const firstDivergence = verdict.diverges && !rec?.first_divergence_at;
  const lastMs = rec?.last_logged_at ? new Date(rec.last_logged_at).getTime() : NaN;
  const due = !Number.isFinite(lastMs) || nowMs - lastMs >= ADOPTION_PNL_SHADOW_LOG_INTERVAL_MS;
  if (!firstDivergence && !due) return { log: false, first_divergence: false };
  const at = new Date(nowMs).toISOString();
  pos.adoption_pnl_shadow = {
    offset_pp: verdict.offset_pp, lifetime_pct: verdict.lifetime_pct, managed_pct: verdict.managed_pct,
    first_divergence_at: rec?.first_divergence_at ?? (verdict.diverges ? at : null),
    rule: rec?.rule ?? (verdict.diverges ? verdict.diverging_rules[0] : null),
    last_logged_at: at,
  };
  save(state);
  return { log: true, first_divergence: firstDivergence };
}

/** One log line for the verdict (pure). */
export function adoptionPnlShadowLine(pair, verdict) {
  const sign = (x) => `${x >= 0 ? "+" : ""}${Number(x).toFixed(2)}`;
  const side = (r) => `lifetime ${r.lifetime ? "fires" : "does not"}, managed ${r.managed ? "fires" : "does not"}`;
  const names = Object.keys(verdict.rules);
  const detail = verdict.diverges
    ? verdict.diverging_rules.map((k) => `${k}: DIVERGES (${side(verdict.rules[k])})`).join("; ")
    : `${names.length ? names.join(", ") : "rules"}: same`;
  return `[ADOPTION_PNL_SHADOW] ${pair}: lifetime ${sign(verdict.lifetime_pct)}% vs managed ${sign(verdict.managed_pct)}% (offset ${sign(verdict.offset_pp)} pp) — ${detail} — log only, nothing changed`;
}

/**
 * TVL-floor exit (tvl-floor-exit.js, 2026-10-11): feed one pool-TVL reading into the
 * position's below-floor streak. The streak lives on the position (`tvl_floor_exit`), so it
 * survives a restart; a reading at/above the floor removes it, a failed reading leaves it
 * alone, and it is cleared when the position closes. Held or not makes no difference here.
 * Returns the pure verdict ({ streak, event, ready, span_min }) or null when untracked/closed.
 */
export function noteTvlFloorReading(position_address, reading, mgmtConfig = {}, nowMs = Date.now(), distress = undefined) {
  const state = load();
  const pos = posAt(state, position_address);
  if (!pos || pos.closed) return null;
  const cfg = tvlFloorExitConfig(mgmtConfig);
  if (cfg.mode === "off") {
    if (pos.tvl_floor_exit != null) { pos.tvl_floor_exit = null; save(state); }
    return { streak: null, event: "off", ready: false, span_min: 0 };
  }
  const prev = pos.tvl_floor_exit || null;
  const res = advanceTvlFloorStreak(prev, reading, cfg, nowMs);
  if (res.event === "ignored" && res.streak === prev) return res; // nothing to write
  // A new or restarted streak carries no confirmation from an earlier one.
  pos.tvl_floor_exit = res.streak
    ? (res.event === "started" || res.event === "restarted"
        ? res.streak
        : { ...res.streak, confirmed_at: null })
    : null;
  // Distress gate (tvl-floor-distress.js, 2026-11-28): its streak lives INSIDE the TVL streak, so
  // it is cleared wherever the TVL streak is (reset, disagree, gap restart, mode off, close). Fed
  // only with this cycle's usable below-minimum reading (the TVL streak's own events).
  if (distress !== undefined && pos.tvl_floor_exit && tvlFloorDistressConfig(mgmtConfig).mode !== "off") {
    try {
      const fresh = res.event === "started" || res.event === "restarted";
      pos.tvl_floor_exit.distress = advanceTvlFloorDistress(fresh ? null : (pos.tvl_floor_exit.distress ?? null), distress?.verdict ?? null, res.event, nowMs, pos.tvl_floor_exit.count);
      noteTvlFloorDistressRecordReading(pos, distress);
    } catch { /* capture / gate state only — the TVL streak above is already written */ }
  }
  save(state);
  return { ...res, streak: pos.tvl_floor_exit };
}

/** The record (tvl_floor_distress, record only — no rule reads it): reference bin + worst PnL after a hold-back. */
function noteTvlFloorDistressRecordReading(pos, distress) {
  const rec = pos.tvl_floor_distress && typeof pos.tvl_floor_distress === "object" ? pos.tvl_floor_distress : null;
  const store = distress?.ref_bin_store;
  if (store && Number.isInteger(store.bin) && !Number.isInteger(rec?.ref_bin)) {
    pos.tvl_floor_distress = { ...(rec || {}), ref_bin: store.bin, ref_bin_source: store.source || "first_seen", ref_bin_at: new Date().toISOString() };
  }
  const r = pos.tvl_floor_distress;
  const pnl = distress?.verdict?.pnl_pct;
  if (r?.first_held_back_at && typeof pnl === "number" && Number.isFinite(pnl) && (r.worst_pnl_pct == null || pnl < r.worst_pnl_pct)) {
    pos.tvl_floor_distress = { ...r, worst_pnl_pct: pnl };
  }
}

/**
 * The TVL proof is complete and the chain agrees, but the distress gate holds the close back
 * (tvlFloorExitDistressMode=enforce, tvlFloorExitMode=enforce). Drops any HOLD-override stamp
 * (a held-back position must never carry one) and marks the streak held back (hold-override.js
 * refuses it as well). Records the first hold-back of this streak on `tvl_floor_distress`.
 * Returns { first_this_streak, first_alert } or null when untracked / no streak.
 */
export function noteTvlFloorDistressHeldBack(position_address, { current = null, poolTvlUsd = null, chainTvlUsd = null, nowMs = Date.now() } = {}) {
  const state = load();
  const pos = posAt(state, position_address);
  if (!pos || pos.closed || !pos.tvl_floor_exit) return null;
  const nowIso = new Date(nowMs).toISOString();
  const streak = pos.tvl_floor_exit;
  const firstThisStreak = !streak.distress_held_back_at;
  pos.tvl_floor_exit = {
    ...streak,
    confirmed_at: null,
    chain_tvl_usd: chainTvlUsd ?? streak.chain_tvl_usd ?? null,
    distress_held_back_at: streak.distress_held_back_at || nowIso,
    distress: { ...(streak.distress || {}), held_back: true },
  };
  const rec = pos.tvl_floor_distress && typeof pos.tvl_floor_distress === "object" ? pos.tvl_floor_distress : {};
  const firstEver = !rec.first_held_back_at;
  const fin = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  const pnl = fin(current?.pnl_pct);
  const next = {
    ...rec,
    held_back_count: (Number(rec.held_back_count) || 0) + (firstThisStreak ? 1 : 0),
    last_held_back_at: nowIso,
  };
  if (firstEver) {
    Object.assign(next, {
      first_held_back_at: nowIso,
      pnl_pct_at_first: pnl, // the figure the loss leg used (cost basis when it applied)
      ...(fin(current?.raw_pnl_pct) != null && fin(current?.raw_pnl_pct) !== pnl ? { raw_pnl_pct_at_first: fin(current.raw_pnl_pct) } : {}),
      price_pct_at_first: fin(current?.price_pct),
      turnover_at_first: fin(current?.turnover),
      pool_tvl_at_first: fin(poolTvlUsd),
      worst_pnl_pct: pnl,
    });
  } else if (pnl != null && (next.worst_pnl_pct == null || pnl < next.worst_pnl_pct)) {
    next.worst_pnl_pct = pnl;
  }
  const firstAlert = !rec.alerted_at;
  if (firstAlert) next.alerted_at = nowIso;
  pos.tvl_floor_distress = next;
  save(state);
  return { first_this_streak: firstThisStreak, first_alert: firstAlert };
}

/**
 * The TVL exit closes this position (enforce): record the distress evidence of the close, and
 * — in tvlFloorExitDistressMode=shadow — whether the gate would have held it back. Clears the
 * streak's held-back mark before the caller writes the HOLD-override stamp. Record only.
 */
export function noteTvlFloorDistressFired(position_address, { current = null, wouldHoldBack = false, mode = null, nowMs = Date.now() } = {}) {
  const state = load();
  const pos = posAt(state, position_address);
  if (!pos || pos.closed) return false;
  if (pos.tvl_floor_exit?.distress?.held_back) pos.tvl_floor_exit = { ...pos.tvl_floor_exit, distress: { ...pos.tvl_floor_exit.distress, held_back: false } };
  const rec = pos.tvl_floor_distress && typeof pos.tvl_floor_distress === "object" ? pos.tvl_floor_distress : {};
  const fin = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  pos.tvl_floor_distress = {
    ...rec,
    fired_at: new Date(nowMs).toISOString(),
    fired_legs: wouldHoldBack ? [] : (Array.isArray(current?.legs) ? [...current.legs] : []),
    fired_pnl_pct: fin(current?.pnl_pct),
    ...(fin(current?.raw_pnl_pct) != null && fin(current?.raw_pnl_pct) !== fin(current?.pnl_pct) ? { fired_raw_pnl_pct: fin(current.raw_pnl_pct) } : {}),
    fired_price_pct: fin(current?.price_pct),
    fired_turnover: fin(current?.turnover),
    fired_mode: mode,
    would_hold_back: wouldHoldBack === true,
  };
  save(state);
  return true;
}

/**
 * Liquidity gate (tvl-floor-liquidity.js, 2026-11-29): store the position's liquidity reference
 * when it has none (re-takes go through noteTvlLiquidityRefReplace; cleared only when
 * adoptOrphanPosition reopens a row; kept on close for the perf record). Returns true when written.
 */
export function noteTvlLiquidityRef(position_address, ref) {
  const state = load();
  const pos = posAt(state, position_address);
  if (!pos || pos.closed || !ref || typeof ref !== "object") return false;
  if (pos.tvl_floor_liquidity_ref && typeof pos.tvl_floor_liquidity_ref === "object") return false;
  pos.tvl_floor_liquidity_ref = { ...ref };
  if (pos.tvl_floor_exit && typeof pos.tvl_floor_exit === "object" && pos.tvl_floor_exit.liquidity != null) pos.tvl_floor_exit = { ...pos.tvl_floor_exit, liquidity: null }; // any write to the reference starts the liquidity streak over
  save(state);
  return true;
}

/**
 * Liquidity gate re-take (review 2026-11-29): replace the stored reference with `next` only when the
 * stored one is still the one the re-take started from (`expectedAt` = its `at`). Returns true when written.
 */
export function noteTvlLiquidityRefReplace(position_address, expectedAt, next) {
  const state = load();
  const pos = posAt(state, position_address);
  if (!pos || pos.closed || !next || typeof next !== "object") return false;
  const cur = pos.tvl_floor_liquidity_ref;
  if (!cur || typeof cur !== "object" || (cur.at ?? null) !== expectedAt) return false;
  pos.tvl_floor_liquidity_ref = { ...next };
  // a streak counted against the old reference must not continue against this one (review round 3)
  if (pos.tvl_floor_exit && typeof pos.tvl_floor_exit === "object" && pos.tvl_floor_exit.liquidity != null) pos.tvl_floor_exit = { ...pos.tvl_floor_exit, liquidity: null };
  save(state);
  return true;
}

/**
 * Liquidity gate: feed this reading's verdict into the liquidity streak, which lives INSIDE the TVL
 * streak (`tvl_floor_exit.liquidity`), so it is cleared wherever the TVL streak is. Only for the TVL
 * streak's own usable below-minimum events. `record` (tvlFloorExitMode=enforce): after a first
 * hold-back the record's min_ratio / worst_pnl_pct follow later readings. Returns the new liquidity
 * state, or null (untracked / no streak / mode off).
 */
export function noteTvlFloorLiquidityReading(position_address, verdict, event, nowMs = Date.now(), { mgmtConfig = {}, pnlPct = null, record = false } = {}) {
  const state = load();
  const pos = posAt(state, position_address);
  if (!pos || pos.closed || !pos.tvl_floor_exit || typeof pos.tvl_floor_exit !== "object") return null;
  if (tvlFloorLiquidityConfig(mgmtConfig, { warn: null }).mode === "off") return null;
  const fresh = event === "started" || event === "restarted";
  const next = advanceTvlFloorLiquidity(fresh ? null : (pos.tvl_floor_exit.liquidity ?? null), verdict, event, nowMs, pos.tvl_floor_exit.count);
  pos.tvl_floor_exit = { ...pos.tvl_floor_exit, liquidity: next };
  const rec = pos.tvl_floor_liquidity;
  if (record && rec && typeof rec === "object" && rec.first_held_back_at) {
    const fin = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
    const ratio = fin(next?.last?.ratio), pnl = fin(pnlPct);
    const upd = { ...rec };
    if (ratio != null && (fin(upd.min_ratio) == null || ratio < upd.min_ratio)) upd.min_ratio = ratio;
    if (pnl != null && (fin(upd.worst_pnl_pct) == null || pnl < upd.worst_pnl_pct)) upd.worst_pnl_pct = pnl;
    pos.tvl_floor_liquidity = upd;
  }
  save(state);
  return next;
}

/**
 * The TVL proof (and the distress gate, as configured) stand, but the liquidity gate holds the close
 * back (tvlFloorExitLiquidityMode=enforce, tvlFloorExitMode=enforce). Drops any HOLD-override stamp
 * and marks the streak held back (hold-override.js refuses it as well). Records the first hold-back
 * of this streak on `tvl_floor_liquidity`. Returns { first_this_streak, first_alert } or null.
 */
export function noteTvlFloorLiquidityHeldBack(position_address, { current = null, pnlPct = null, poolTvlUsd = null, chainTvlUsd = null, nowMs = Date.now() } = {}) {
  const state = load();
  const pos = posAt(state, position_address);
  if (!pos || pos.closed || !pos.tvl_floor_exit) return null;
  const nowIso = new Date(nowMs).toISOString();
  const streak = pos.tvl_floor_exit;
  const firstThisStreak = !streak.liquidity_held_back_at;
  pos.tvl_floor_exit = {
    ...streak,
    confirmed_at: null,
    chain_tvl_usd: chainTvlUsd ?? streak.chain_tvl_usd ?? null,
    liquidity_held_back_at: streak.liquidity_held_back_at || nowIso,
    liquidity: { ...(streak.liquidity && typeof streak.liquidity === "object" ? streak.liquidity : {}), held_back: true },
  };
  const rec = pos.tvl_floor_liquidity && typeof pos.tvl_floor_liquidity === "object" ? pos.tvl_floor_liquidity : {};
  const fin = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  const ratio = fin(current?.ratio), pnl = fin(pnlPct);
  const next = {
    ...rec,
    held_back_count: (Number(rec.held_back_count) || 0) + (firstThisStreak ? 1 : 0),
    last_held_back_at: nowIso,
  };
  if (!rec.first_held_back_at) {
    Object.assign(next, { first_held_back_at: nowIso, ratio_at_first: ratio, pnl_pct_at_first: pnl, pool_tvl_at_first: fin(poolTvlUsd), min_ratio: ratio, worst_pnl_pct: pnl });
  } else {
    if (ratio != null && (fin(next.min_ratio) == null || ratio < next.min_ratio)) next.min_ratio = ratio;
    if (pnl != null && (fin(next.worst_pnl_pct) == null || pnl < next.worst_pnl_pct)) next.worst_pnl_pct = pnl;
  }
  const firstAlert = !rec.alerted_at;
  if (firstAlert) next.alerted_at = nowIso;
  pos.tvl_floor_liquidity = next;
  save(state);
  return { first_this_streak: firstThisStreak, first_alert: firstAlert };
}

/**
 * The TVL exit closes this position (enforce) with the liquidity gate on: record the liquidity
 * evidence of the close and — in tvlFloorExitLiquidityMode=shadow — whether the gate would have
 * held it back. Clears the streak's held-back mark before the caller writes the HOLD-override stamp.
 */
export function noteTvlFloorLiquidityFired(position_address, { current = null, wouldHoldBack = false, mode = null, nowMs = Date.now() } = {}) {
  const state = load();
  const pos = posAt(state, position_address);
  if (!pos || pos.closed) return false;
  if (pos.tvl_floor_exit?.liquidity?.held_back) pos.tvl_floor_exit = { ...pos.tvl_floor_exit, liquidity: { ...pos.tvl_floor_exit.liquidity, held_back: false } };
  const rec = pos.tvl_floor_liquidity && typeof pos.tvl_floor_liquidity === "object" ? pos.tvl_floor_liquidity : {};
  const fin = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  pos.tvl_floor_liquidity = {
    ...rec,
    fired_at: new Date(nowMs).toISOString(),
    fired_ratio: fin(current?.ratio),
    fired_mode: mode,
    would_hold_back: wouldHoldBack === true,
  };
  save(state);
  return true;
}

/**
 * Record the on-chain cross-check on the streak. `confirmed` stamps `confirmed_at` — the only
 * thing that lets a close through the HOLD guards (hold-override.js holdOverrideActive), and only for a few
 * minutes. `disagree` drops the streak (the chain says the pool is at/above the floor);
 * `unavailable` changes nothing. `patch` carries latch fields (shadow_logged_at, alerted_at).
 */
export function noteTvlFloorCrossCheck(position_address, verdict, chainTvlUsd = null, patch = {}) {
  const state = load();
  const pos = posAt(state, position_address);
  if (!pos || pos.closed || !pos.tvl_floor_exit) return false;
  if (verdict === "disagree") {
    pos.tvl_floor_exit = null;
  } else if (verdict === "confirmed") {
    Object.assign(pos.tvl_floor_exit, { chain_tvl_usd: chainTvlUsd, confirmed_at: new Date().toISOString() }, patch);
  } else {
    Object.assign(pos.tvl_floor_exit, patch);
  }
  save(state);
  return true;
}

/**
 * Relative TVL exit, SHADOW ONLY (tvl-relative-exit.js, 2026-11-27): `fn` receives the position's
 * `tvl_relative_exit`, `tvl_floor_shadow_compare` and `entry_tvl` and returns
 * { relative?, compare?, ...anything } — only those two fields are written (and only when the
 * returned object differs from the stored one); nothing else on the position. Returns fn's
 * result, or null when untracked / closed. The live TVL exit's field is never touched.
 */
export function updateTvlRelativeShadow(position_address, fn) {
  const state = load();
  const pos = posAt(state, position_address);
  if (!pos || pos.closed) return null;
  const relative = pos.tvl_relative_exit ?? null, compare = pos.tvl_floor_shadow_compare ?? null;
  const out = fn({ relative, compare, entry_tvl: pos.entry_tvl ?? null });
  if (!out || typeof out !== "object") return null;
  let changed = false;
  if ("relative" in out && out.relative !== relative) { pos.tvl_relative_exit = out.relative; changed = true; }
  if ("compare" in out && out.compare !== compare) { pos.tvl_floor_shadow_compare = out.compare; changed = true; }
  if (changed) save(state);
  return out;
}

/**
 * Thin-pool hold limit (hold-thin-limit.js, 2026-10-11): feed one reading of a HELD position
 * into its limit state (`hold_thin_limit` = { ref, streak }). The state lives on the position
 * so it survives a restart; it is dropped when the position is not held, not thin (entry TVL
 * unknown counts as not thin), the mode is off, on close and on hold set / release.
 * Returns the pure verdict plus { thin, entry_tvl_usd, streak }, or null when untracked/closed.
 */
export function noteHoldThinLimitReading(position_address, reading, mgmtConfig = {}, { binStep = null, nowMs = Date.now() } = {}) {
  const state = load();
  const pos = posAt(state, position_address);
  if (!pos || pos.closed) return null;
  const cfg = holdThinLimitConfig(mgmtConfig);
  const entry = thinPoolEntry(pos, cfg);
  if (pos.hold_mode !== true || !entry.thin || cfg.mode === "off") {
    if (pos.hold_thin_limit != null) { pos.hold_thin_limit = null; save(state); }
    return { ...entry, state: null, streak: null, event: cfg.mode === "off" ? "off" : "not_applicable", ready: false, held_sec: 0 };
  }
  // Operator hands-off on this held position (hands-off.js, setPositionHandsOff): same effect as
  // the exemption — no reference, no streak, no stamp, no exit. Logged once per hands-off.
  if (pos.hands_off_until != null && !handsOffActive(pos, nowMs)) { clearHandsOff(pos); save(state); } // expired: rules resume
  if (handsOffActive(pos, nowMs)) {
    const first = !pos.hands_off_thin_logged_at;
    if (first) pos.hands_off_thin_logged_at = new Date(nowMs).toISOString();
    if (first || pos.hold_thin_limit != null) { pos.hold_thin_limit = null; save(state); }
    return { ...entry, state: null, streak: null, event: "hands_off", first_hands_off: first, hands_off_until: pos.hands_off_until, ready: false, held_sec: 0 };
  }
  // Operator opt-out for THIS hold (setHoldThinLimitExempt): no reference, no streak, no exit.
  // `first_exempt` is true once per exemption so the caller logs it once.
  if (pos.hold_thin_limit_exempt === true) {
    const first = !pos.hold_thin_limit_exempt_logged_at;
    if (first) pos.hold_thin_limit_exempt_logged_at = new Date(nowMs).toISOString();
    if (first || pos.hold_thin_limit != null) { pos.hold_thin_limit = null; save(state); }
    return { ...entry, state: null, streak: null, event: "exempt", first_exempt: first, ready: false, held_sec: 0 };
  }
  let dirty = false;
  // Young-token exemption (hold-thin-limit.js youngTokenStatus, 2026-11-28): enforce only — in
  // shadow / off nothing changes. The machines below advance exactly as for any position; a
  // young one never carries a HOLD-override stamp (a stale one is dropped) and a completed proof
  // is only recorded (`hold_thin_limit_young`), once per streak (`young_noted_at` latch).
  const youngHours = holdThinYoungTokenHours(mgmtConfig);
  const youngCfgOn = cfg.mode === "enforce" && youngHours > 0;
  const young = youngCfgOn ? youngTokenStatus(pos, mgmtConfig) : null;
  const youngActive = young?.young === true;
  let youngOut = { young_active: false };
  // Young → not young (key set to 0 / lowered, mode no longer enforce, …): the streak built while
  // the limit was log-only must not close the position on the next reading. The whole state
  // (reference, streak, stamp, cost-basis machine) is dropped, so the limit needs a new reference
  // and a full fresh proof from this reading on. The record is history and is kept (in_effect false).
  const rec0 = pos.hold_thin_limit_young ?? null;
  const wasYoung = pos.hold_thin_limit?.young === true || (rec0 != null && rec0.in_effect !== false);
  if (!youngActive && wasYoung) {
    pos.hold_thin_limit = null;
    if (rec0) pos.hold_thin_limit_young = { ...rec0, in_effect: false, ended_at: new Date(nowMs).toISOString() };
    dirty = true;
    const st = young ?? youngTokenStatus(pos, mgmtConfig);
    youngOut.young_ended = true;
    youngOut.young_ended_reason = cfg.mode !== "enforce" ? `holdThinPoolLimitMode=${cfg.mode}`
      : !(youngHours > 0) ? "holdThinPoolYoungTokenHours 0"
        : !st.known ? st.reason
          : `token ${Number(st.token_age_h_at_entry).toFixed(1)} h old at entry, not under ${st.threshold_h} h`;
  }
  if (youngCfgOn && !young.known) {
    // Reported on every reading; index.js logs it once per position per process, and only after
    // the management cycle had its chance to backfill the creation time.
    youngOut.age_unknown = true;
    youngOut.age_unknown_reason = young.reason;
  }
  const prev = pos.hold_thin_limit || null;
  // One machine without a cost basis (exactly as before); two with one — the plain machine in
  // ref / streak, the cost-basis one in `adj`, ready only when both are (hold-thin-limit.js).
  const res = advanceHoldThinLimitDual(prev, reading, cfg, { binStep: binStep ?? pos.bin_step ?? null, nowMs });
  if (res.changed) {
    // A streak that just (re)started carries no confirmation from an earlier one; a counted
    // reading keeps the latches (alerted_at, shadow_logged_at) but not the stamp — the stamp
    // is re-issued only by the caller, on a reading that is ready now (both machines ready).
    if (res.state?.streak && res.state.streak.confirmed_at != null) res.state.streak = { ...res.state.streak, confirmed_at: null };
    pos.hold_thin_limit = res.state;
    dirty = true;
  }
  if (youngActive) {
    // Remember on the state that it was built while young (the machines return fresh objects).
    if (pos.hold_thin_limit && pos.hold_thin_limit.young !== true) { pos.hold_thin_limit = { ...pos.hold_thin_limit, young: true }; dirty = true; }
    const s = pos.hold_thin_limit?.streak ?? null;
    if (s && s.confirmed_at != null) { s.confirmed_at = null; dirty = true; }
    const completed = res.ready === true && !!s && (res.event === "counted" || res.event === "repeat") && !s.young_noted_at;
    if (completed) { s.young_noted_at = new Date(nowMs).toISOString(); dirty = true; }
    const firstApplied = !rec0 || pos.hold_thin_limit_young?.in_effect === false;
    const yr = advanceYoungTokenRecord(pos.hold_thin_limit_young ?? null, young, {
      pnlPct: reading?.ok === true ? reading.pnl_pct : null, rawPnlPct: reading?.ok === true ? reading.raw_pnl_pct : null, wouldFire: completed, nowMs,
    });
    if (yr.changed) { pos.hold_thin_limit_young = yr.rec; dirty = true; }
    youngOut = { ...youngOut, young_active: true, young, young_first_applied: firstApplied, young_would_fire: completed, young_would_fire_first: yr.first, young_record: pos.hold_thin_limit_young };
  }
  if (dirty) save(state);
  // `streak` stays the PLAIN streak: the latches (alerted_at, shadow_logged_at, plain_only_logged_at)
  // and the HOLD-override stamp live there. `count` is the streak that drives the text.
  const plainStreak = pos.hold_thin_limit?.streak ?? null;
  const adjStreak = res.dual ? (pos.hold_thin_limit?.adj?.streak ?? null) : null;
  return { ...res, ...entry, ...youngOut, streak: plainStreak, adj_streak: adjStreak, count: (res.dual ? adjStreak?.count : plainStreak?.count) ?? 0 };
}

/**
 * Base token's creation time (hold-thin-limit.js youngTokenStatus, 2026-11-28): written ONCE
 * (`base_token_created_at` ISO + `base_token_created_source`) from a pool-discovery row the
 * caller already has — the adoption enricher or the management cycle's per-position row. A wrong
 * row (other pool / other base mint) or an invalid timestamp writes nothing. Never touches
 * `token_age_hours_at_deploy` (the young-token stop reads that). Returns true when written.
 */
export function attachBaseTokenCreatedAt(position_address, row, source, nowMs = Date.now()) {
  const state = load();
  const pos = posAt(state, position_address);
  if (!pos || pos.closed || pos.base_token_created_at != null) return false;
  const iso = tokenCreatedFromPoolRow(row, { pool: pos.pool ?? null, baseMint: pos.base_mint ?? null, nowMs });
  if (!iso) return false;
  pos.base_token_created_at = iso;
  pos.base_token_created_source = typeof source === "string" && source ? source : "meteora";
  save(state);
  return true;
}

/**
 * Stamp the streak as confirmed (`confirmed_at`) — the only thing that lets a close through
 * the HOLD guards for this rule (hold-override.js), and only for a few minutes. `patch`
 * carries latch fields (alerted_at, shadow_logged_at, implausible_logged_at); with
 * `confirm=false` only the patch is written.
 */
export function noteHoldThinLimitMark(position_address, patch = {}, { confirm = false } = {}) {
  const state = load();
  const pos = posAt(state, position_address);
  if (!pos || pos.closed || pos.hold_mode !== true || !pos.hold_thin_limit) return false;
  if (confirm) {
    if (!pos.hold_thin_limit.streak) return false;
    Object.assign(pos.hold_thin_limit.streak, patch, { confirmed_at: new Date().toISOString() });
  } else if (pos.hold_thin_limit.streak) {
    Object.assign(pos.hold_thin_limit.streak, patch);
  } else {
    Object.assign(pos.hold_thin_limit, patch);
  }
  save(state);
  return true;
}

/**
 * Take profit on HOLD (hold-take-profit.js, 2026-12-06): feed one reading of a HELD position.
 * `ctx` = { guard (hold-observer.js heldReadingVerdict), chain (index.js, in memory, with the
 * anchor), binStep, nowMs }. The state lives on the position (`hold_take_profit` = { streak, summary }); with the mode
 * off nothing is read or written. Returns { cfg, obs, ...advance result } or null.
 */
const HOLD_TP_COUNTER_SAVE_MS = 60_000;
const _holdTpSavedAt = new Map(); // position → last write of hold_take_profit (memory; bounded)
export function noteHoldTakeProfitReading(position_address, p, mgmtConfig = {}, ctx = {}) {
  const cfg = holdTakeProfitConfig(mgmtConfig);
  if (cfg.mode === "off") return null;
  const nowMs = ctx.nowMs ?? Date.now();
  const state = load();
  const pos = posAt(state, position_address);
  if (!pos || pos.closed || pos.hold_mode !== true) return null;
  const handsOff = pos.hands_off_until != null && handsOffActive(pos, nowMs);
  const graceActive = profitGraceRemainingMin(pos, mgmtConfig) > 0;
  const rangeHarvest = isRangeHarvestProfitExitSuppressed(pos.management_profile, "TAKE_PROFIT");
  const obs = classifyHoldTakeProfitReading(p, pos, cfg, { guard: ctx.guard ?? null, chain: ctx.chain ?? null, binStep: ctx.binStep ?? pos.bin_step ?? null, graceActive, handsOff, rangeHarvest, nowMs });
  const res = advanceHoldTakeProfit(pos.hold_take_profit ?? null, obs, cfg, nowMs);
  // Starved take-profit (alert only): the run of refused readings at/over the level.
  let run = { alert_due: false, run_ms: 0 };
  try {
    run = advanceRefusedRun(res.changed ? res.state : (pos.hold_take_profit ?? null), obs, nowMs);
    if (run.changed) { res.state = run.state; res.changed = true; res.material = true; }
  } catch { /* alert bookkeeping only */ }
  if (res.changed) {
    pos.hold_take_profit = res.state;
    // A counters-only change (another rejected reading of a known cause) is kept in memory and
    // written at most once a minute; anything else is written at once.
    const last = _holdTpSavedAt.get(position_address) ?? 0;
    if (res.material || !(nowMs - last < HOLD_TP_COUNTER_SAVE_MS)) {
      _holdTpSavedAt.set(position_address, nowMs);
      if (_holdTpSavedAt.size > 512) _holdTpSavedAt.delete(_holdTpSavedAt.keys().next().value);
      save(state);
    }
  }
  return { ...res, cfg, obs, refused_alert_due: run.alert_due === true, refused_run_ms: run.run_ms ?? 0, streak: pos.hold_take_profit?.streak ?? null, summary: pos.hold_take_profit?.summary ?? null };
}

/**
 * Take profit on HOLD: latches on the streak / summary, and (confirm) the HOLD-override stamp
 * `hold_take_profit.streak.confirmed_at` — the only thing that lets this rule's close through the
 * HOLD guards (hold-override.js), for HOLD_OVERRIDE_TTL_MS. `summaryPatch` goes on the summary.
 */
export function noteHoldTakeProfitMark(position_address, { streakPatch = {}, summaryPatch = {}, topPatch = {}, confirm = false } = {}) {
  const state = load();
  const pos = posAt(state, position_address);
  const h = pos?.hold_take_profit;
  if (!pos || pos.closed || pos.hold_mode !== true || !h) return false;
  if (confirm && !h.streak) return false;
  const streak = h.streak ? { ...h.streak, ...streakPatch, ...(confirm ? { confirmed_at: new Date().toISOString() } : {}) } : null;
  const summary = h.summary ? { ...h.summary, ...summaryPatch } : null;
  pos.hold_take_profit = { ...h, streak, summary, ...topPatch };
  save(state);
  return true;
}

/**
 * Fill a missing tracked pool name from a scan row's pair (write-once, 2026-12-30). A pair made of a
 * mint prefix or "?" is no name yet: the next row is waited for. Returns true when it wrote. Pure on `pos`.
 */
export function backfillTrackedPoolName(pos, pair) {
  if (!pos || pos.closed || String(pos.pool_name || "").trim()) return false;
  const name = typeof pair === "string" ? pair.trim().replace(/\//g, "-") : "";
  if (!name || /[?…]/.test(name) || name.toUpperCase() === "SOL-SOL") return false;
  pos.pool_name = name;
  return true;
}

/** Fill a missing tracked bin_step from a scan row's (write-once). Returns true when it wrote. Pure on `pos`. */
export function backfillTrackedBinStep(pos, rowBinStep) {
  if (!pos || resolveBinStep(pos.bin_step) != null) return false;
  const bs = resolveBinStep(rowBinStep);
  if (bs == null) return false;
  pos.bin_step = bs;
  return true;
}

/**
 * Operator opt-out from the thin-pool hold limit for one held position ("keep holding").
 * While true, noteHoldThinLimitReading builds no streak, so no exit and no HOLD-override
 * stamp can exist (setting it drops any streak / stamp in progress). It belongs to ONE hold:
 * setPositionHold clears it on release and on a new hold, and every close path clears it.
 * The TVL exit (tvl-floor-exit.js) does not read it. No transaction is sent. Returns false
 * when the position is unknown or closed; the caller checks held / thin (thinLimitExemptRefusal).
 */
export function setHoldThinLimitExempt(position_address, exempt) {
  const state = load();
  const pos = posAt(state, position_address);
  if (!pos || pos.closed) return false;
  const on = exempt === true;
  pos.hold_thin_limit_exempt = on;
  pos.hold_thin_limit_exempt_at = on ? new Date().toISOString() : null;
  pos.hold_thin_limit_exempt_logged_at = null;
  pos.hold_thin_limit = null; // set: drop the streak and its stamp; cleared: start from a fresh reference
  save(state);
  log("hold_thin_limit", `[HOLD_THIN_LIMIT] ${pos.pool_name || position_address}: exemption ${on ? "set" : "cleared"} by the operator`);
  return true;
}

/**
 * Flow guard (flow-guard.js, 2026-11-27): arm (spec = { params, ref }) or disarm (spec null) the
 * operator's per-position flow stop. Arming replaces any earlier guard (fresh streak, fresh
 * peaks); disarming drops it with its HOLD-override stamp. No transaction is sent.
 * Returns { ok:true, flow_guard, pair } or { ok:false, status, error }.
 */
export function setFlowGuard(position_address, spec, nowMs = Date.now()) {
  const state = load();
  const pos = posAt(state, position_address);
  const disarming = spec == null;
  const refusal = flowGuardRefusal(pos, { disarming });
  if (refusal) return { ok: false, ...refusal };
  const pair = pos.pool_name || position_address;
  if (disarming) {
    const had = !!pos.flow_guard;
    pos.flow_guard = null;
    save(state);
    log("flow_guard", `[FLOW_GUARD] ${pair}: disarmed by the operator${had ? "" : " (was not armed)"}`);
    return { ok: true, flow_guard: null, pair };
  }
  const rearm = !!pos.flow_guard?.armed_at;
  pos.flow_guard = newFlowGuard(spec.params, spec.ref || {}, nowMs); // re-arming: params replaced, peaks / streaks / ring reset
  pos.flow_guard_at_close = null;
  save(state);
  log("flow_guard", `[FLOW_GUARD] ${pair}: ${rearm ? "re-armed (params replaced, peaks and streaks reset)" : "armed"} by the operator — ${flowGuardParamsText(pos.flow_guard.params)}. Note: ${FLOW_GUARD_ARMING_FACTS.join("; ")}`);
  return { ok: true, flow_guard: pos.flow_guard, pair };
}

/**
 * Feed one management-cycle input into the armed flow guard (flow-guard.js advanceFlowGuard).
 * The guard lives on the position, so it survives a restart. Returns the pure verdict, or null
 * when the position is untracked / closed / not armed.
 */
export function noteFlowGuardReading(position_address, input, nowMs = Date.now()) {
  const state = load();
  const pos = posAt(state, position_address);
  if (!pos || pos.closed || !pos.flow_guard?.armed_at) return null;
  const res = advanceFlowGuard(pos.flow_guard, input, nowMs);
  pos.flow_guard = res.guard;
  save(state);
  return res;
}

/** Latch fields on the armed guard (start_alerted_at) or its streak (fire_alerted_at, unconfirmed_logged_at). */
export function noteFlowGuardMark(position_address, patch = {}, { onStreak = false } = {}) {
  const state = load();
  const pos = posAt(state, position_address);
  if (!pos || pos.closed || !pos.flow_guard?.armed_at) return false;
  if (onStreak) {
    if (!pos.flow_guard.streak) return false;
    Object.assign(pos.flow_guard.streak, patch);
  } else {
    Object.assign(pos.flow_guard, patch);
  }
  save(state);
  return true;
}

/**
 * Flow guard shadow, LOG ONLY (flow-guard.js advanceFlowGuardShadow): the default thresholds on
 * a position that is NOT armed. Working state `flow_guard_shadow_state`, record
 * `flow_guard_shadow` (→ perf record). Nothing else is read or written.
 */
export function noteFlowGuardShadowReading(position_address, input, ctx = {}, nowMs = Date.now()) {
  const state = load();
  const pos = posAt(state, position_address);
  if (!pos || pos.closed || pos.flow_guard?.armed_at) return null;
  const res = advanceFlowGuardShadow(pos.flow_guard_shadow_state, pos.flow_guard_shadow, input, ctx, nowMs);
  pos.flow_guard_shadow_state = res.state;
  if (res.record) pos.flow_guard_shadow = res.record;
  save(state);
  return res;
}

/** Half-finished close (close-resume.js): the marker ends with the close, or with a newer HOLD / hands-off. */
function clearCloseInProgress(pos) {
  if (pos.close_in_progress != null) pos.close_in_progress = null;
}

/** What a close could take out is out and the position stays open (DLMM Pro): nothing is left to resume. */
export function endCloseProgress(position_address) {
  const state = load();
  const pos = posAt(state, position_address);
  if (!pos?.close_in_progress) return;
  clearCloseInProgress(pos);
  save(state);
}

let _closeDroppedNotifier = null;
/** index.js registers one Telegram line per half-finished close the operator stopped. */
export function setCloseDroppedNotifier(fn) { _closeDroppedNotifier = typeof fn === "function" ? fn : null; }

/** The operator stopped a half-finished close: what is left stays open, what was withdrawn stays in the wallet. */
function dropCloseInProgress(pos, position_address, why, marker = pos.close_in_progress) {
  if (!marker) return;
  clearCloseInProgress(pos);
  log("state", `[CLOSE_RESUME] ${pos.pool_name || position_address}: ${why} — the half-finished close (${marker.landed} of ${marker.total}) is dropped, the position is kept with what is left`);
  try { _closeDroppedNotifier?.({ position: position_address, pair: pos.pool_name || position_address.slice(0, 8), landed: marker.landed, total: marker.total, why }); } catch { /* message only */ }
}

/**
 * Another close takes over a half-finished one: from now on its own authority counts (null = the
 * operator's or an ordinary rule's), so disarming the flow guard no longer stops it. Never the reverse.
 */
export function takeOverCloseInProgress(position_address, authority) {
  const marker = peekTrackedPosition(position_address)?.close_in_progress;
  if (!marker || (marker.authority ?? null) === authority || authority === "flow_guard") return;
  const state = load();
  const pos = posAt(state, position_address);
  pos.close_in_progress = { ...pos.close_in_progress, authority };
  save(state);
}

/** Drops the marker when the flow guard that started the close was disarmed or switched off. → dropped? */
export function dropRevokedCloseResume(position_address, flowGuardArmed) {
  if (!closeResumeRevoked(peekTrackedPosition(position_address), flowGuardArmed)) return false;
  const state = load();
  dropCloseInProgress(posAt(state, position_address), position_address, "flow guard disarmed or off");
  save(state);
  return true;
}

/**
 * Did the operator stop this close call? HOLD or hands-off set since it began (`callStartedMs`), or the
 * marker it had (`hadMarker`) is gone. A closed or untracked position was not stopped.
 */
export function closeStoppedByOperator(position_address, { callStartedMs, hadMarker = false }) {
  const row = peekTrackedPosition(position_address);
  if (!row || row.closed) return false;
  if (hadMarker && !row.close_in_progress) return true;
  return [row.hold_mode === true && row.hold_set_at, row.hands_off_set_at].some((at) => at && Date.parse(at) >= callStartedMs);
}

/**
 * Transaction `landed` of `total` of a close landed and more are to come. Saved before the next send.
 * → true: written; false: the operator stopped the close, nothing written, and told here unless the
 * dropped marker already did; undefined: closed or untracked position.
 */
export function noteCloseProgress(position_address, { callStartedMs = NaN, hadMarker = false, ...fields }) {
  const state = load();
  const pos = posAt(state, position_address);
  if (!pos || pos.closed) return undefined;
  if (closeStoppedByOperator(position_address, { callStartedMs, hadMarker })) {
    if (!hadMarker) dropCloseInProgress(pos, position_address, "HOLD or hands-off set", fields);
    return false;
  }
  pos.close_in_progress = closeProgressMarker(pos.close_in_progress, fields);
  save(state);
  return true;
}

/**
 * Stamps the marker's way through the HOLD guards (`resume_at`). `sent`: the close is handed to the
 * executor now, which is what counts as a try. → the marker, or null
 */
export function noteCloseResumeAttempt(position_address, { sent = false, nowMs = Date.now() } = {}) {
  const state = load();
  const pos = posAt(state, position_address);
  if (!pos || pos.closed || !pos.close_in_progress) return null;
  pos.close_in_progress = { ...pos.close_in_progress, attempts: (pos.close_in_progress.attempts || 0) + (sent ? 1 : 0), resume_at: new Date(nowMs).toISOString() };
  save(state);
  return pos.close_in_progress;
}

/** A close of a half-closed position failed again: when to try next. → the marker when the operator is to be told, else null */
export function noteCloseResumeFailed(position_address, errorText = "", nowMs = Date.now()) {
  const state = load();
  const pos = posAt(state, position_address);
  if (!pos || pos.closed || !pos.close_in_progress) return null;
  const { marker, alert } = closeResumeFailed(pos.close_in_progress, errorText, nowMs);
  pos.close_in_progress = marker;
  save(state);
  return alert ? marker : null;
}

// ─── Position agent (position-agent-gate.js, close-runner.js; plan 20, 2026-12-28) ───────────────
// `agent_*` fields exist only on positions the agent has touched (agent_seq is their marker): with
// the mode never switched on nothing below writes anything.

/** The position changed under the agent: its earlier decisions are void; with `end`, whatever it has pending ends too. */
function touchAgent(pos, end = null, nowMs = Date.now()) {
  if (!Number.isInteger(pos?.agent_seq)) return;
  if (end) applyAgentPatch(pos, interruptAgent(pos, end, nowMs));
  else if (pos.agent_question) delete pos.agent_question;
  pos.agent_seq += 1;
}
function applyAgentPatch(pos, patch) {
  for (const [k, v] of Object.entries(patch || {})) {
    if (!k.startsWith("agent_")) continue;
    if (v === undefined) delete pos[k]; else pos[k] = v;
  }
}
/** On close: nothing may run any more. An open deferral stays on the row for this close's perf record. */
function clearAgentLive(pos) {
  if (!Number.isInteger(pos?.agent_seq)) return;
  applyAgentPatch(pos, { agent_window: undefined, agent_question: undefined, agent_stamp: undefined });
  pos.agent_seq += 1;
}

/** One synchronous read-modify-write of the agent's fields of an OPEN position. `fn(row)` → patch or null. */
export function updateAgentFields(position_address, fn) {
  const peek = peekTrackedPosition(position_address);
  if (!peek || peek.closed) return null;
  const patch = fn(peek);
  if (!patch || !Object.keys(patch).length) return null;
  const state = load();
  const pos = posAt(state, position_address);
  if (!Number.isInteger(pos.agent_seq)) pos.agent_seq = 1;
  applyAgentPatch(pos, patch);
  save(state);
  return pos;
}
/** The decision counter of an open position (created on first use), or null. */
export function ensureAgentSeq(position_address) {
  const seq = peekTrackedPosition(position_address)?.agent_seq;
  if (Number.isInteger(seq)) return seq;
  return updateAgentFields(position_address, () => ({ agent_seq: 1 }))?.agent_seq ?? null;
}
/** A wallet operation of ours starts on this position (tools/dlmm.js): earlier decisions are void. */
export function noteAgentOperation(position_address) {
  const pos = peekTrackedPosition(position_address);
  if (!Number.isInteger(pos?.agent_seq) || pos.closed) return;
  const seq = pos.agent_seq + 1;
  // The runner's own close passes the HOLD guards after this point: its stamp moves along.
  updateAgentFields(position_address, (row) => ({ agent_seq: seq, agent_question: undefined, ...(row.agent_stamp?.seq === row.agent_seq ? { agent_stamp: { ...row.agent_stamp, seq } } : {}) }));
}
/** Mode switched off: every window, question and deferral ends. Rows without any are not written. → addresses that had a deferral. */
export function endAllAgentWork(end = "mode_off", nowMs = Date.now()) {
  const had = [];
  for (const pos of getTrackedPositions(true)) {
    if (!pos.agent_window && !pos.agent_question && !pos.agent_deferral && !pos.agent_stamp) continue;
    if (pos.agent_deferral) had.push(pos.position);
    updateAgentFields(pos.position, (row) => ({ ...interruptAgent(row, end, nowMs), agent_seq: row.agent_seq + 1 }));
  }
  return had;
}
/**
 * The exit rules of a position as the position agent sees them: which run now, their level and the distance to
 * it. Read through the rules' own config readers. `levels` = the levels of the stop rules that are live, by family.
 */
export function agentRuleView(pos, mgmtConfig = config.management, reading = {}, nowMs = Date.now()) {
  const held = pos.hold_mode === true;
  const fin = (v) => (v == null || !Number.isFinite(Number(v)) ? null : Number(v));
  const pnl = fin(reading.pnl_pct);
  const graceMin = profitGraceRemainingMin(pos, mgmtConfig);
  const paused = held ? "on HOLD" : isStopPausedByGrace(pos, mgmtConfig) ? "paused by the profit grace" : null;
  const profitPaused = held ? "on HOLD" : graceMin > 0 ? "paused by the profit grace" : null;
  const rules = [], levels = {};
  const add = (family, cls, threshold, { off = false, pausedBy = null, note = null, value = pnl } = {}) => {
    const t = fin(threshold);
    const state = off || t == null ? "off" : pausedBy ? "paused" : "live";
    if (state === "live" && cls === "stop") levels[family] = t;
    rules.push({
      family, class: cls, state, threshold_pct: t, value_pct: value, distance_pp: t == null || value == null ? null : Math.round((value - t) * 100) / 100,
      streak: EXIT_FAMILY_BY_ACTION[pos.pending_exit_action] === family ? Number(pos.pending_exit_count) || 0 : 0, note: pausedBy || note,
    });
  };
  const age = fin(pos.token_age_hours_at_deploy);
  add("stop_loss", "stop", mgmtConfig.stopLossPct, { pausedBy: paused });
  add("young_stop", "stop", mgmtConfig.youngStopPct ?? DEFAULT_YOUNG_STOP_PCT, { off: !mgmtConfig.youngStopEnabled || age == null || !(age < Number(mgmtConfig.youngStopMaxAgeHours ?? DEFAULT_YOUNG_STOP_MAX_AGE_HOURS)), pausedBy: paused });
  const fe = evaluateFirstEntryProbation(pos, 0, mgmtConfig, nowMs);
  add("probation_stop", "stop", fe?.pct, { off: fe?.mode !== "enforce", pausedBy: paused });
  const gb = graceBackstopConfig(mgmtConfig);
  add("grace_backstop", "stop", effectiveGraceBackstopPct(gb.pct, mgmtConfig.stopLossPct), { off: gb.mode !== "enforce" || held || !paused });
  const hl = holdThinLimitConfig(mgmtConfig);
  add("hold_limit", "stop", hl.limitPct, { off: hl.mode !== "enforce" || !held || !thinPoolEntry(pos, hl).thin || youngTokenStatus(pos, mgmtConfig).young === true || pos.hold_thin_limit_exempt === true });
  const drop = fin(mgmtConfig.trailingDropPct ?? 1.5), peak = fin(pos.peak_pnl_pct);
  add("trailing_tp", "soft", pos.trailing_active && peak != null ? peak - drop : fin(mgmtConfig.trailingTriggerPct), {
    off: !mgmtConfig.trailingTakeProfit, pausedBy: profitPaused, note: pos.trailing_active ? `armed, closes at or under this level (peak ${peak}%)` : "not armed: arms when the peak reaches this level",
  });
  const tp = held ? holdTakeProfitConfig(mgmtConfig) : null;
  add("take_profit", "soft", held ? tp.levelPct : mgmtConfig.takeProfitPct, { off: held && tp.mode !== "enforce", pausedBy: !held ? profitPaused : graceMin > 0 ? "paused by the profit grace" : null, note: "closes at or over this level" });
  const minutes = (family, limit, value, note) => rules.push({ family, class: "soft", state: held ? "paused" : fin(limit) > 0 ? "live" : "off", threshold_pct: null, value_pct: null, distance_pp: null, streak: 0, note: `${note}: ${Math.round(value ?? 0)} of ${fin(limit) ?? "?"} min` });
  const oorMin = pos.out_of_range_since ? (nowMs - Date.parse(pos.out_of_range_since)) / 60_000 : 0;
  const bin = fin(reading.active_bin);
  const under = bin != null && bin < fin(pos.bin_range?.min), over = bin != null && bin > fin(pos.bin_range?.max);
  minutes("oor_below", mgmtConfig.outOfRangeWaitMinutesBelow, under ? oorMin : 0, "under the range");
  minutes("oor_above", mgmtConfig.outOfRangeWaitMinutesAbove, over ? oorMin : 0, "over the range");
  const mh = maxHoldConfig(mgmtConfig);
  if (mh.mode === "enforce") minutes("max_hold", mh.minutes, (nowMs - Date.parse(pos.deployed_at)) / 60_000, "held");
  return { rules, levels, stopLossPct: fin(mgmtConfig.stopLossPct), graceMinLeft: graceMin };
}

/** Book-wide agent state: { closes: [ms], tripwire: {…} }. */
export function getAgentBook() {
  const b = load()._positionAgent;
  return b && typeof b === "object" ? b : {};
}
export function saveAgentBook(book) {
  const state = load();
  state._positionAgent = book;
  save(state);
}

/** On close: the guard ends with the position; a summary is kept for this close's perf record. */
function clearFlowGuard(pos) {
  clearAgentLive(pos); // position agent: called at every close path, like the flow guard's own cleanup
  if (!pos) return;
  const sum = flowGuardCloseSummary(pos.flow_guard);
  if (sum) pos.flow_guard_at_close = sum;
  // No `else` clearing flow_guard_at_close: a close can pass two of these sites (sync auto-close,
  // then recordReconciledClose) and the second must not erase the first's summary.
  if (pos.flow_guard != null) pos.flow_guard = null;
  if (pos.flow_guard_shadow_state != null) pos.flow_guard_shadow_state = null;
}

/**
 * Operator hands-off on a HELD position until `untilIso` (hands-off.js): while in force no rule
 * overrides the hold (TVL exit, thin-pool hold limit, any HOLD-override stamp) and the hold's
 * auto-claim is skipped. `untilIso` null clears it. Setting needs an open position on HOLD and a
 * time in the future, at most 7 days ahead; clearing needs an open position. Setting drops any
 * thin-limit streak and both rules' HOLD-override stamps. No transaction is sent.
 * Returns { ok:true, hands_off_until, pair } or { ok:false, status, error }.
 */
export function setPositionHandsOff(position_address, untilIso, nowMs = Date.now()) {
  const state = load();
  const pos = posAt(state, position_address);
  const clearing = untilIso == null;
  const refusal = handsOffRefusal(pos, { clearing });
  if (refusal) return { ok: false, ...refusal };
  const pair = pos.pool_name || position_address;
  if (clearing) {
    const had = pos.hands_off_until != null;
    clearHandsOff(pos);
    touchAgent(pos, "operator");
    save(state);
    log("hands_off", `[HANDS_OFF] ${pair}: cleared${had ? "" : " (was not set)"}`);
    return { ok: true, hands_off_until: null, pair };
  }
  const untilMs = typeof untilIso === "string" ? Date.parse(untilIso) : NaN;
  const v = validateHandsOffUntil(Number.isFinite(untilMs) ? untilMs : NaN, nowMs);
  if (!v.ok) return { ok: false, status: v.status, error: v.error };
  const iso = new Date(v.untilMs).toISOString();
  pos.hands_off_until = iso;
  dropCloseInProgress(pos, position_address, "hands-off set");
  touchAgent(pos, "operator");
  pos.hands_off_set_at = new Date(nowMs).toISOString();
  pos.hands_off_thin_logged_at = null;
  pos.hold_thin_limit = null; // no streak, no HOLD-override stamp of the thin-pool limit
  resetHoldTakeProfit(pos); // no take-profit streak / stamp under hands-off
  if (pos.tvl_floor_exit && typeof pos.tvl_floor_exit === "object") {
    pos.tvl_floor_exit = { ...pos.tvl_floor_exit, confirmed_at: null, hands_off_logged_at: null }; // streak kept, stamp dropped
  }
  save(state);
  log("hands_off", `[HANDS_OFF] ${pair}: set until ${handsOffUntilLabel(iso)} by the operator`);
  return { ok: true, hands_off_until: iso, pair };
}

/**
 * Take profit on HOLD (hold-take-profit.js): drop the streak and its HOLD-override stamp, keep the
 * record summary. Writes nothing when the position never had the field (mode off stays byte-identical).
 * Returns true when it changed the position.
 */
function resetHoldTakeProfit(pos) {
  const h = pos?.hold_take_profit;
  if (h == null) return false;
  // The summary and the last waiting alert (its 6-h bound) survive; the refused run does not.
  const next = h.summary || h.refused_alerted_at ? { streak: null, summary: h.summary ?? null, ...(h.refused_alerted_at ? { refused_alerted_at: h.refused_alerted_at } : {}) } : null;
  if (JSON.stringify(next) === JSON.stringify(h)) return false;
  pos.hold_take_profit = next;
  return true;
}

function clearHandsOff(pos) {
  if (!pos) return;
  pos.hands_off_until = null;
  pos.hands_off_set_at = null;
  pos.hands_off_thin_logged_at = null;
}

function clearHoldThinLimitExempt(pos) {
  pos.hold_thin_limit_exempt = false;
  pos.hold_thin_limit_exempt_at = null;
  pos.hold_thin_limit_exempt_logged_at = null;
}

/**
 * Alert A latch: true exactly once per position — when an adopted operator position's entry
 * TVL is known and under the thin-pool bar (shouldWarnThinPoolAdoption). The caller sends
 * the Telegram message on true.
 */
export function noteThinPoolAdoptWarned(position_address, mgmtConfig = {}) {
  const state = load();
  const pos = posAt(state, position_address);
  if (!shouldWarnThinPoolAdoption(pos, mgmtConfig)) return false;
  pos.thin_pool_adopt_warned_at = new Date().toISOString();
  save(state);
  return true;
}

export function setPositionHold(position_address, enabled = true, reason = null) {
  const state = load();
  const pos = posAt(state, position_address);
  if (!pos) return false;

  const hold = !!enabled;
  const wasHeld = pos.hold_mode === true;
  if (hold) dropCloseInProgress(pos, position_address, "HOLD set");
  if (hold !== wasHeld) touchAgent(pos, "operator");
  pos.hold_mode = hold;
  pos.hold_set_at = hold ? new Date().toISOString() : null;
  if (hold) pos.ever_held = true; // sticky: marks the perf record (`was_held`) even after a release
  if (hold) pos.hold_downside_shadow = null; // a fresh hold is graded on its own
  // Grace profit lock, LOG ONLY (grace-lock-shadow.js): a hold inside a grace ends that grace's
  // simulation as `interrupted: "hold"` (the grader excludes it); nothing live reads it.
  if (hold) { try { interruptGraceLockShadow(pos, { mgmt: config.management }); } catch { /* log only */ } }
  // Reading guard, LOG ONLY (reading-guard-shadow.js): the non-held guard stops at a hold (the
  // held path has its own); an open episode ends `hold`, the reference is dropped.
  if (hold) {
    try {
      const rg = endReadingGuardShadow(pos, position_address, "hold");
      if (rg.line) log("reading_guard", rg.line);
    } catch { /* log only */ }
    try { // Stop confirmed on the next reading, LOG ONLY (stop-confirm-shadow.js)
      const sc = endStopConfirmShadow(pos, position_address, "HOLD set");
      if (sc.line) log("stop_confirm_shadow", sc.line);
    } catch { /* log only */ }
    // Trailing re-read, LOG ONLY (trail-reread-shadow.js): an open episode ends `superseded` (HOLD).
    try {
      if (hasOpenTrailReread(pos)) {
        const tr = advanceTrailRereadShadow(pos, position_address, { kind: "hold" }, config.management);
        for (const line of tr.lines) log("trail_reread_shadow", line);
      }
    } catch { /* log only */ }
  }
  // Thin-pool hold limit (hold-thin-limit.js): reference + streak belong to ONE hold. A
  // repeated hold on an already-held position (new reason) keeps them.
  if (!(hold && wasHeld)) {
    pos.hold_thin_limit = null;
    resetHoldTakeProfit(pos); // take profit on HOLD: the streak belongs to one hold
    // The operator's exemption from the limit belongs to one hold too: a release clears it
    // and a later hold starts un-exempt.
    if (pos.hold_thin_limit_exempt != null) clearHoldThinLimitExempt(pos);
    // Hands-off (hands-off.js) belongs to one hold as well: cleared on release and on a new hold.
    if (pos.hands_off_until != null || pos.hands_off_set_at != null) clearHandsOff(pos);
  }
  // Give-back reference of THIS hold (alert/briefing/report only — never an exit input):
  // starts at the confirmed peak, follows the held high (advanceHoldPeak), gone on release.
  // A repeated hold on an already-held position (new reason) keeps the reference it has.
  if (!(hold && wasHeld)) {
    const seedPeak = pos.peak_pnl_pct != null ? Number(pos.peak_pnl_pct) : NaN;
    pos.hold_peak_pnl_pct = hold && Number.isFinite(seedPeak) ? seedPeak : null;
    pos.hold_peak_at = hold && Number.isFinite(seedPeak) ? pos.hold_set_at : null;
    pos.hold_peak_pending = null;
    pos.hold_giveback_alert_pp = 0; // the step latch is relative to that reference
    pos.hold_giveback_alert_at = null;
    if (pos.hold_peak_reseed != null) delete pos.hold_peak_reseed; // redeposit-basis reseed belongs to the hold it was set in
  }
  pos.hold_reason = hold ? sanitizeStoredText(reason) : null;

  if (hold) {
    // A signal may have been staged by the 3s poller immediately before the
    // Telegram request arrived. Do not let that stale signal fire after hold.
    pos.pending_exit_action = null;
    pos.pending_exit_count = 0;
    pos.pending_exit_started_at = null;
    pos.pending_exit_context = null;
    pos.stop_loss_violated_since = null;
    pos.young_stop_violated_since = null;
    pos.twap_guard_deferrals = 0;
    pos.low_yield_streak = null; // the evaluator does not run on HOLD: a low-yield streak starts over
    pos.own_fee_samples = null; // nor does the own-fee sampling: its history starts over too
  } else {
    // Resuming: the peak (and an armed trailing stop) date from before or during the hold,
    // when no profit rule could act. Left as is, the first valuation after /unhold fires
    // "trailing TP" at whatever the position has lost since (SI-SOL 2026-10-03: held at
    // −9 % with trailing armed on a +2.85 % peak). Disarm now; updatePnlAndCheckExits
    // re-bases the peak on the next trusted valuation (same rule as the grace end).
    pos.trailing_active = false;
    pos.pending_peak_pnl_pct = null;
    pos.pending_peak_confirm_count = 0;
    pos.hold_resume_rebase = true;
    if (pos.hold_resume_rebase_reason != null) delete pos.hold_resume_rebase_reason; // a release re-base is the hold's own
    pos.pending_exit_action = null;
    pos.pending_exit_count = 0;
    pos.pending_exit_started_at = null;
    pos.pending_exit_context = null;
    // Hold-limit bounce shadow, LOG ONLY: a release ends an open simulation `unresolved`.
    endOpenBounceShadow(pos, position_address, "unresolved", "hold released");
  }

  pushEvent(state, {
    action: hold ? "hold" : "resume",
    position: position_address,
    pool_name: pos.pool_name || pos.pool,
    reason: pos.hold_reason || (hold ? "operator hold" : "operator resumed"),
  });
  save(state);
  log(
    "state",
    "Position " + position_address + " operator hold " + (hold ? "enabled" : "cleared") +
      (pos.hold_reason ? ": " + pos.hold_reason : "")
  );
  return true;
}

/**
 * Early-grace-release shadow (grace-release-shadow.js, log only). `noteGraceReleaseCheck`
 * stores which 10-minute mark of which grace window was evaluated (one candle fetch per mark);
 * `noteGraceReleaseShadow` stores the position's one would-release record, which the three
 * perf-record sites carry. Neither touches a grace field — nothing is released.
 */
export function noteGraceReleaseCheck(position_address, check) {
  const state = load();
  const pos = posAt(state, position_address);
  if (!pos || pos.closed || !check) return false;
  pos.grace_release_shadow_check = { start: check.start, mark: check.mark, at: check.at };
  save(state);
  return true;
}

export function noteGraceReleaseShadow(position_address, record) {
  const state = load();
  const pos = posAt(state, position_address);
  if (!pos || pos.closed || pos.grace_release_shadow || !record) return false;
  pos.grace_release_shadow = record;
  save(state);
  return true;
}

/**
 * Operator ends a position's profit grace early (dashboard badge). Clears both sources:
 * the adoption window (profit_grace_released_at makes adoptedProfitGraceRemainingMin 0,
 * which also un-pauses the above-range caps) and a straddle's explicit window. The next
 * evaluation sees the grace end and re-bases the trailing reference ([GRACE_END]); with
 * profitGraceStopLossMode "paused" the stop-class rules apply from that reading too.
 * Returns { ok, was_active, remaining_min } — ok false when the position is not tracked.
 */
export function releasePositionProfitGrace(position_address, mgmtConfig = {}) {
  const state = load();
  const pos = posAt(state, position_address);
  if (!pos) return { ok: false, was_active: false, remaining_min: 0 };
  const remaining = profitGraceRemainingMin(pos, mgmtConfig);
  if (!(remaining > 0)) return { ok: true, was_active: false, remaining_min: 0 };
  // Grace counterfactual, LOG ONLY (grace-shadow.js): close the record of THIS grace (a record
  // left from an earlier grace is not this release's) before the window is cleared.
  let graceShadowText = null;
  try {
    const w = graceWindow(pos, mgmtConfig);
    const gs = pos.grace_shadow;
    if (w && gs && !gs.ended_by && gs.kind === w.kind && gs.started_at === new Date(w.start_ms).toISOString()) {
      graceShadowText = finishGraceShadow(pos, { endedBy: "release", mgmt: mgmtConfig });
    }
  } catch (e) {
    log("state_warn", `[GRACE_SHADOW] ${position_address}: ${e.message}`);
  }
  // Grace profit lock, LOG ONLY (grace-lock-shadow.js): stamp the end of THIS grace's record.
  try {
    const w = graceWindow(pos, mgmtConfig);
    const gl = pos.grace_lock_shadow;
    if (w && gl && gl.kind === w.kind && gl.started_at === new Date(w.start_ms).toISOString()) {
      finishGraceLockShadow(pos, { endedBy: "release" });
    }
  } catch (e) {
    log("state_warn", `[GRACE_LOCK_SHADOW] ${position_address}: ${e.message}`);
  }
  pos.profit_grace_released_at = new Date().toISOString();
  touchAgent(pos, "operator");
  pos.profit_grace_until = null;
  pushEvent(state, {
    action: "grace_release",
    position: position_address,
    pool_name: pos.pool_name || pos.pool,
    reason: `operator ended the profit grace with ${Math.ceil(remaining)}m left`,
  });
  save(state);
  log("state", `[GRACE_RELEASE] ${pos.pool_name || position_address}: operator ended the profit grace with ${Math.ceil(remaining)}m left — ${graceReleaseClause(mgmtConfig, { stopPaused: profitGraceStopLossMode(mgmtConfig) === "paused" })}`);
  if (graceShadowText) log("grace_shadow", graceShadowText);
  return { ok: true, was_active: true, remaining_min: remaining };
}

/**
 * Raise the confirmed peak PnL only after `confirmTicks` consecutive polls where the
 * candidate stays above the current peak. With the 3s RPC poller this confirms a real
 * high in ~3-6s and prevents a single noisy tick from inflating the peak (which would
 * otherwise arm a false trailing-drop). Replaces the old 15s setTimeout recheck.
 * Returns true when the peak was raised this call.
 */
export function confirmPeak(position_address, candidatePnlPct, confirmTicks = 2) {
  if (candidatePnlPct == null) return false;
  const state = load();
  const pos = posAt(state, position_address);
  if (!pos || pos.closed) return false;

  // A capital change is being re-based (capital-rebase.js): the next trusted valuation sets the
  // peak in updatePnlAndCheckExits; a reading here could still be on the old capital.
  if (pos.capital_rebase_pending) return false;

  const currentPeak = pos.peak_pnl_pct ?? 0;
  // No new high — drop any pending peak candidate.
  if (candidatePnlPct <= currentPeak) {
    if (pos.pending_peak_pnl_pct != null) {
      pos.pending_peak_pnl_pct = null;
      pos.pending_peak_confirm_count = 0;
      save(state);
    }
    return false;
  }

  // Another reading above the confirmed peak → another confirming tick. The pending value
  // is the LOWEST reading of the streak: the level every reading in it reached. Taking the
  // latest one let a single outlier that followed a real small rise become the peak at once
  // (SPLICE-SOL 2026-10-04: 3.40 → 4.32 → 8.30 while the price fell 16 bins; "peak 8.30 %
  // confirmed (2 ticks)", next reading 2.59 → trailing TP fired immediately off a peak that
  // never existed).
  if (pos.pending_peak_pnl_pct != null) {
    pos.pending_peak_confirm_count = (pos.pending_peak_confirm_count ?? 1) + 1;
    pos.pending_peak_pnl_pct = Math.min(pos.pending_peak_pnl_pct, candidatePnlPct);
  } else {
    // First reading above the confirmed peak → start a confirmation streak.
    pos.pending_peak_pnl_pct = candidatePnlPct;
    pos.pending_peak_confirm_count = 1;
    pos.pending_peak_started_at = new Date().toISOString();
  }

  if (pos.pending_peak_confirm_count >= confirmTicks) {
    pos.peak_pnl_pct = Math.max(currentPeak, pos.pending_peak_pnl_pct);
    pos.pending_peak_pnl_pct = null;
    pos.pending_peak_confirm_count = 0;
    pos.pending_peak_started_at = null;
    save(state);
    log("state", `Position ${position_address} peak PnL confirmed at ${pos.peak_pnl_pct.toFixed(2)}% (${confirmTicks} ticks)`);
    return true;
  }

  save(state);
  return false;
}

/**
 * Consecutive-tick confirmation for an exit signal. The fast poller calls this every
 * tick with the exit action string detected this poll (or null when no exit). An exit
 * only fires after `confirmTicks` consecutive polls report the SAME action — so a single
 * noisy tick can't close a position. Streak resets whenever the signal clears or changes.
 * `metadata` is captured on the first tick of a signal streak and returned when
 * the signal fires, allowing the caller to report first-breach telemetry even if
 * the confirming tick has a materially different PnL.
 * Returns { fire, action, count, started_at, first_context }.
 */
export function registerExitSignal(position_address, signal, confirmTicks = 2, metadata = null, { fresh = true } = {}) {
  const state = load();
  const pos = posAt(state, position_address);
  if (!pos || pos.closed) return { fire: false, action: null, count: 0 };

  // A tick that repeats the previous valuation is not a confirming observation
  // (audit 01 §8): keep the pending streak as it is and never fire on it.
  if (signal && !fresh) {
    return {
      fire: false,
      action: pos.pending_exit_action === signal ? signal : null,
      count: pos.pending_exit_action === signal ? Number(pos.pending_exit_count ?? 0) : 0,
      first_context: pos.pending_exit_context || null,
      stale: true,
    };
  }

  if (!signal) {
    if (pos.pending_exit_action != null || pos.pending_exit_context != null) {
      pos.pending_exit_action = null;
      pos.pending_exit_count = 0;
      pos.pending_exit_started_at = null;
      pos.pending_exit_context = null;
      save(state);
    }
    return { fire: false, action: null, count: 0 };
  }

  let startedAt;
  if (pos.pending_exit_action === signal) {
    pos.pending_exit_count = (pos.pending_exit_count ?? 1) + 1;
    startedAt = pos.pending_exit_started_at;
    if (!startedAt) {
      pos.pending_exit_started_at = new Date().toISOString();
      startedAt = pos.pending_exit_started_at;
    }
    if (pos.pending_exit_context == null && metadata && typeof metadata === "object") {
      pos.pending_exit_context = { ...metadata };
    }
  } else {
    pos.pending_exit_action = signal;
    pos.pending_exit_count = 1;
    pos.pending_exit_started_at = new Date().toISOString();
    pos.pending_exit_context = metadata && typeof metadata === "object" ? { ...metadata } : null;
    startedAt = pos.pending_exit_started_at;
  }

  const count = pos.pending_exit_count;
  const fire = count >= confirmTicks;
  const firstContext = pos.pending_exit_context || null;
  if (fire) {
    pos.pending_exit_action = null;
    pos.pending_exit_count = 0;
    pos.pending_exit_started_at = null;
    pos.pending_exit_context = null;
  }
  save(state);
  if (fire) log("state", `Position ${position_address} exit signal "${signal}" confirmed (${confirmTicks} ticks)`);
  return { fire, action: signal, count, started_at: startedAt, first_context: firstContext };
}

/**
 * Get all tracked positions (optionally filter open-only).
 */
export function getTrackedPositions(openOnly = false) {
  const state = load();
  const all = Object.values(state.positions);
  return openOnly ? all.filter((p) => !p.closed) : all;
}

/**
 * Get a single tracked position.
 */
export function getTrackedPosition(position_address) {
  const state = load();
  return posAt(state, position_address) || null;
}

/**
 * Read-only lookup of a tracked position that does NOT mark the row for persistence (P2): for
 * bulk readers that look up many — mostly closed — rows (the lesson-owner resolver, the
 * closed-snapshot archive resolver, closed-flag filters). The caller must not mutate the result;
 * use getTrackedPosition() or a state.js mutator for that. test/state-persist-efficiency.test.js
 * checks every call site.
 */
export function peekTrackedPosition(position_address) {
  if (position_address == null) return null;
  return rawPos(load(), position_address) || null;
}

/**
 * Summarize state for the agent system prompt.
 */
export function getStateSummary() {
  const state = load();
  const open = Object.values(state.positions).filter((p) => !p.closed);
  const closed = Object.values(state.positions).filter((p) => p.closed);
  const totalFeesClaimed = Object.values(state.positions)
    .reduce((sum, p) => sum + (p.total_fees_claimed_usd || 0), 0);

  return {
    open_positions: open.length,
    closed_positions: closed.length,
    total_fees_claimed_usd: Math.round(totalFeesClaimed * 100) / 100,
    positions: open.map((p) => ({
      position: p.position,
      pool: p.pool,
      strategy: p.strategy,
      management_profile: p.management_profile || null,
      deployed_at: p.deployed_at,
      out_of_range_since: p.out_of_range_since,
      minutes_out_of_range: minutesOutOfRange(p.position),
      total_fees_claimed_usd: p.total_fees_claimed_usd,
      initial_fee_tvl_24h: p.initial_fee_tvl_24h,
      rebalance_count: p.rebalance_count,
      instruction: p.instruction || null,
      hold_mode: p.hold_mode === true,
      hold_set_at: p.hold_set_at || null,
      hold_reason: p.hold_reason || null,
      management_armed: p.management_armed !== false,
      asset_profile: p.asset_profile || null,
    })),
    last_updated: state.lastUpdated,
    recent_events: (state.recentEvents || []).slice(-10),
  };
}

// ─── TWAP wick guard (Charm maxTwapDeviation pattern, plan-adjacent) ──────
//
// Before a non-crash MECHANICAL close fires (stop loss / trailing TP / OOR /
// low yield — the deterministic rules in updatePnlAndCheckExits below), compare
// the current tick's pnl_pct against a short TWAP (simple mean) of our own
// recent recorded pnl_pct ticks. If the current reading deviates wildly from
// that recent average, the trigger may be a single noisy/manipulated tick
// (a "wick") rather than a real move — defer the close one tick instead of
// acting on it.
//
// Honesty note: we guard on POSITION-VALUE deviation (pnl_pct, the series the
// 3s PnL poller actually records via updatePnlAndCheckExits), not raw on-chain
// spot price. pnl_pct is derived from position value (active-bin composition +
// token price), so a wick in the underlying price shows up here as a wick in
// pnl_pct too — but this is a value-deviation guard, not a literal price-TWAP
// guard, and should be described as such.
//
// Composition with existing confirm machinery: this guard runs BEFORE the
// existing per-signal confirmation gates (confirmPeak / registerExitSignal in
// this same poller tick, both driven from index.js). It does not replace them
// — it can only ADD one extra tick of latency to a mechanical exit signal by
// suppressing this tick's result (returning null), so index.js sees "no exit
// this tick" and the existing N-consecutive-tick confirmation logic simply
// takes one tick longer to accumulate. It never fires on its own and never
// closes anything itself.
//
// Bounded deferral: at most `twapGuardMaxDeferrals` (default 2) consecutive
// deferrals per position — tracked in twap_guard_deferrals on the position
// object, alongside the pending_* fields. Once the cap is hit the close is
// let through regardless of deviation, so the guard can never indefinitely
// block a real exit.

const DEFAULT_TWAP_GUARD_TICKS = 5;
const DEFAULT_TWAP_GUARD_DEVIATION_PCT = 8;
const DEFAULT_TWAP_GUARD_MAX_DEFERRALS = 2;
const MAX_PNL_TICK_HISTORY = 20; // generous cap vs. any reasonable twapGuardTicks

/**
 * Append a pnl_pct reading to the position's rolling tick history (in place).
 * Bounded ring buffer — cheap, no persistence-format change beyond one new
 * array field on the position object (mirrors mfe/mae style bookkeeping).
 * Pure mutation helper; caller is responsible for save().
 */
function pushPnlTick(pos, pnlPct) {
  if (pnlPct == null || !Number.isFinite(pnlPct)) return false;
  if (!Array.isArray(pos.pnl_tick_history)) pos.pnl_tick_history = [];
  pos.pnl_tick_history.push(pnlPct);
  if (pos.pnl_tick_history.length > MAX_PNL_TICK_HISTORY) {
    pos.pnl_tick_history = pos.pnl_tick_history.slice(-MAX_PNL_TICK_HISTORY);
  }
  return true;
}

/**
 * Pure decision function: given a recent pnl_pct tick series (oldest→newest,
 * NOT including the current tick) and the current tick's pnl_pct, decide
 * whether a proposed mechanical close should be deferred as a suspected wick.
 *
 * @param {number[]} tickHistory - recent pnl_pct readings, oldest→newest
 * @param {number} currentPnlPct
 * @param {number} deferralsSoFar - consecutive deferrals already applied to this position
 * @param {object} opts - { ticks, deviationPct, maxDeferrals }
 * @returns {{ defer: boolean, capped: boolean, twap: number|null, deviation: number|null }}
 */
export function evaluateTwapWickGuard(tickHistory, currentPnlPct, deferralsSoFar, opts = {}) {
  const ticks = Math.max(1, Number(opts.ticks ?? DEFAULT_TWAP_GUARD_TICKS));
  const deviationPct = Number(opts.deviationPct ?? DEFAULT_TWAP_GUARD_DEVIATION_PCT);
  const maxDeferrals = Math.max(0, Number(opts.maxDeferrals ?? DEFAULT_TWAP_GUARD_MAX_DEFERRALS));

  if (currentPnlPct == null || !Number.isFinite(currentPnlPct)) {
    return { defer: false, capped: false, twap: null, deviation: null };
  }

  const history = Array.isArray(tickHistory) ? tickHistory.filter((v) => Number.isFinite(v)) : [];
  const window = history.slice(-ticks);
  // Not enough history yet to form a meaningful TWAP — nothing to compare against.
  if (window.length === 0) {
    return { defer: false, capped: false, twap: null, deviation: null };
  }

  const twap = window.reduce((sum, v) => sum + v, 0) / window.length;
  const deviation = Math.abs(currentPnlPct - twap);

  if (deviation <= deviationPct) {
    return { defer: false, capped: false, twap, deviation };
  }

  // Deviation exceeds threshold — a wick is suspected. But deferral is bounded:
  // once the cap is reached, force the close through regardless.
  if (deferralsSoFar >= maxDeferrals) {
    return { defer: false, capped: true, twap, deviation };
  }

  return { defer: true, capped: false, twap, deviation };
}

/**
 * Stateful wrapper around evaluateTwapWickGuard for a tracked position: reads
 * the position's pnl_tick_history/twap_guard_deferrals and returns the same
 * decision shape as evaluateTwapWickGuard ({ defer, capped, twap, deviation }).
 * Read-only — the caller (gateExit, in updatePnlAndCheckExits) owns mutating
 * twap_guard_deferrals and calling save().
 *
 * (It never applied to the crash / rug fast paths, which were decided in the
 * poller and were removed 2026-12-06.)
 */
function applyTwapWickGuard(pos, currentPnlPct, mgmtConfig) {
  const ticks = mgmtConfig.twapGuardTicks ?? DEFAULT_TWAP_GUARD_TICKS;
  const deviationPct = mgmtConfig.twapGuardDeviationPct ?? DEFAULT_TWAP_GUARD_DEVIATION_PCT;
  const maxDeferrals = mgmtConfig.twapGuardMaxDeferrals ?? DEFAULT_TWAP_GUARD_MAX_DEFERRALS;

  // History excludes the current tick (already pushed by the caller before this
  // runs would double-count it) — pushPnlTick is called separately in the main
  // per-tick bookkeeping block, ahead of exit evaluation, so read the array as-is
  // and exclude the just-pushed current value from the comparison window.
  const fullHistory = Array.isArray(pos.pnl_tick_history) ? pos.pnl_tick_history : [];
  const priorHistory = fullHistory.slice(0, -1); // drop the just-pushed current tick

  const deferralsSoFar = pos.twap_guard_deferrals ?? 0;
  const decision = evaluateTwapWickGuard(priorHistory, currentPnlPct, deferralsSoFar, {
    ticks, deviationPct, maxDeferrals,
  });

  return decision;
}

// ─── Age-conditional stop-loss ("young stop") (empirical: 2026-07-19, 137 paths) ──
//
// A tighter stop that applies ONLY to positions whose base token was younger than
// youngStopMaxAgeHours (default 12) at deploy. In-sample, young tokens had a ~19%
// disaster rate (vs 7.8% older); a −10% young-only stop had ZERO winner-kills (no
// young winner ever dipped ≤−10) and cut disasters ~3–7pt earlier than the global
// −15 stop. −5 was REJECTED (two best winners dipped −5.8/−6.1 mid-hold → whipsaw).
//
// Unknown age (null) → NOT young → never tightens (fail open). Firing routes
// through the same confirm-tick + gateExit TWAP wick guard as the plain stop.
export const DEFAULT_YOUNG_STOP_PCT = -10;
export const DEFAULT_YOUNG_STOP_MAX_AGE_HOURS = 12;
const YOUNG_STOP_SHADOW_LOG_INTERVAL_MS = 60 * 60 * 1000; // rate-limit shadow would-close to 1/hr per position

/**
 * Pure decision function for the age-conditional young stop. Independent of the
 * enable flag (the caller branches enabled vs shadow), so it answers only "is this
 * a young position, and would the young stop fire this tick?".
 *
 * @param {number|null} tokenAgeHoursAtDeploy - pos.token_age_hours_at_deploy (null → not young)
 * @param {number} currentPnlPct
 * @param {object} opts - { stopPct, maxAgeHours }
 * @returns {{ isYoung: boolean, wouldFire: boolean }}
 */
export function evaluateYoungStop(tokenAgeHoursAtDeploy, currentPnlPct, opts = {}) {
  const stopPct = Number(opts.stopPct ?? DEFAULT_YOUNG_STOP_PCT);
  const maxAgeHours = Number(opts.maxAgeHours ?? DEFAULT_YOUNG_STOP_MAX_AGE_HOURS);

  // Guard null/undefined BEFORE Number() — Number(null) is 0, which would wrongly
  // read as a 0h-old (very young) token. Unknown age must fail open (NOT young).
  const age = tokenAgeHoursAtDeploy == null ? NaN : Number(tokenAgeHoursAtDeploy);
  const isYoung = Number.isFinite(age) && age < maxAgeHours;

  let wouldFire = false;
  if (isYoung && Number.isFinite(currentPnlPct) && currentPnlPct <= stopPct) {
    wouldFire = true;
  }
  return { isYoung, wouldFire };
}

// ─── Toxic Inventory Conversion Guard ────────────────────────────────
export const DEFAULT_TOXIC_CONVERSION_THRESHOLD_PCT = 85;
export const DEFAULT_TOXIC_CONVERSION_MAX_AGE_MINUTES = 20;
export const DEFAULT_TOXIC_CONVERSION_MAX_FEE_YIELD_PCT = 1.5;

/**
 * Pure decision function for the Toxic Inventory Conversion Guard.
 * Triggers when a position rapidly converts into the base token (>= 85% Token X)
 * within a short deployment window (<= 20m) without sufficient fee yield (< 1.5%).
 *
 * @param {object} pos - state position object
 * @param {object} positionData - on-chain/pnl poller position data
 * @param {object} opts - { thresholdPct, maxAgeMinutes, maxFeeYieldPct }
 * @returns {{ wouldFire: boolean, tokenXRatioPct?: number, ageMin?: number, feeYieldPct?: number, reason?: string }}
 */
export function evaluateToxicConversion(pos, positionData, opts = {}) {
  const thresholdPct = Number(opts.thresholdPct ?? DEFAULT_TOXIC_CONVERSION_THRESHOLD_PCT);
  const maxAgeMinutes = Number(opts.maxAgeMinutes ?? DEFAULT_TOXIC_CONVERSION_MAX_AGE_MINUTES);
  const maxFeeYieldPct = Number(opts.maxFeeYieldPct ?? DEFAULT_TOXIC_CONVERSION_MAX_FEE_YIELD_PCT);

  const liqX = Number(positionData?.liq_x_usd || 0);
  const liqY = Number(positionData?.liq_y_usd || 0);
  const totalLiq = liqX + liqY;
  if (totalLiq <= 0) return { wouldFire: false };

  // Resolve base vs quote asset:
  // If base_mint matches token_y_mint, or token_x_mint is SOL, token Y is the risky base asset.
  const solMint = config.tokens?.SOL || "So11111111111111111111111111111111111111112";
  const isBaseY = (pos?.base_mint && positionData?.token_y_mint && pos.base_mint === positionData.token_y_mint) ||
    (positionData?.token_x_mint && positionData.token_x_mint === solMint && positionData?.token_y_mint !== solMint) ||
    (pos?.asset_profile?.token_x_mint === solMint && pos?.asset_profile?.token_y_mint !== solMint);

  const baseLiq = isBaseY ? liqY : liqX;
  const quoteLiq = isBaseY ? liqX : liqY;
  const baseRatioPct = (baseLiq / totalLiq) * 100;
  const tokenXRatioPct = baseRatioPct; // Backward compatibility with caller assertions

  const deployedAtMs = pos?.deployed_at ? new Date(pos.deployed_at).getTime() : 0;
  const ageMin = deployedAtMs ? (Date.now() - deployedAtMs) / 60000 : Number(positionData?.age_minutes ?? 0);
  const feeYieldPct = Number(positionData?.fee_yield_pct ?? 0);

  // Skip if deliberately deployed with high initial base inventory (e.g. entry base inventory >= 70%)
  const initialBaseRatio = Number(pos?.initial_base_ratio_pct ?? opts.initialBaseRatioPct);
  if (Number.isFinite(initialBaseRatio) && initialBaseRatio >= 70) {
    return {
      wouldFire: false,
      tokenXRatioPct,
      baseRatioPct,
      ageMin,
      feeYieldPct,
      reason: `Deliberate high initial base inventory (${initialBaseRatio.toFixed(1)}% >= 70%)`,
    };
  }

  if (baseRatioPct >= thresholdPct && ageMin <= maxAgeMinutes && feeYieldPct < maxFeeYieldPct) {
    const baseLabel = isBaseY ? "Token Y" : "Token X";
    return {
      wouldFire: true,
      tokenXRatioPct,
      baseRatioPct,
      ageMin,
      feeYieldPct,
      reason: `Toxic conversion: Position is ${baseRatioPct.toFixed(1)}% converted to base token (${baseLabel}) within ${Math.round(ageMin)}m (threshold: >=${thresholdPct}% in <=${maxAgeMinutes}m) with low fee yield (${feeYieldPct.toFixed(2)}% < ${maxFeeYieldPct}%)`,
    };
  }

  return { wouldFire: false, tokenXRatioPct, baseRatioPct, ageMin, feeYieldPct };
}

// ─── Dynamic Fee Surge Decay & Rotation Engine ────────────────────────
export const DEFAULT_SURGE_DECAY_THRESHOLD_PCT = 50;
export const DEFAULT_SURGE_DECAY_MIN_AGE_MINUTES = 15;
export const SURGE_SHADOW_LOG_INTERVAL_MS = 10 * 60 * 1000;

/**
 * Pure decision function for dynamic fee surge decay.
 * Detects when a position's dynamic fee or 24h fee/TVL has collapsed by >=50%
 * from its observed peak after at least 15m, while PnL is non-negative.
 *
 * @param {object} pos - state position object
 * @param {object} positionData - on-chain/pnl poller position data
 * @param {object} opts - { thresholdPct, minAgeMinutes }
 * @returns {{ wouldFire: boolean, type?: string, dropPct?: number, peak?: number, current?: number, reason?: string }}
 */
export function evaluateSurgeDecay(pos, positionData, opts = {}) {
  const thresholdPct = Number(opts.thresholdPct ?? DEFAULT_SURGE_DECAY_THRESHOLD_PCT);
  const minAgeMinutes = Number(opts.minAgeMinutes ?? DEFAULT_SURGE_DECAY_MIN_AGE_MINUTES);
  const currentPnlPct = Number(positionData?.pnl_pct ?? 0);

  const deployedAtMs = pos?.deployed_at ? new Date(pos.deployed_at).getTime() : 0;
  const ageMin = deployedAtMs ? (Date.now() - deployedAtMs) / 60000 : Number(positionData?.age_minutes ?? 0);
  if (ageMin < minAgeMinutes || currentPnlPct < 0) {
    return { wouldFire: false, ageMin, currentPnlPct };
  }

  const dynamicFee = positionData?.dynamic_fee_pct != null ? Number(positionData.dynamic_fee_pct) : null;
  const feeTvl24h = positionData?.fee_per_tvl_24h != null ? Number(positionData.fee_per_tvl_24h) : null;
  const peakDynamic = pos?.peak_dynamic_fee_pct != null ? Number(pos.peak_dynamic_fee_pct) : null;
  const peakFeeTvl = pos?.peak_fee_per_tvl_24h != null ? Number(pos.peak_fee_per_tvl_24h) : null;

  if (peakDynamic != null && peakDynamic >= 0.5 && dynamicFee != null) {
    const dropPct = ((peakDynamic - dynamicFee) / peakDynamic) * 100;
    if (dropPct >= thresholdPct) {
      return {
        wouldFire: true,
        type: "dynamic_fee",
        dropPct,
        peak: peakDynamic,
        current: dynamicFee,
        reason: `Dynamic fee collapsed ${dropPct.toFixed(1)}% (peak ${peakDynamic}% → current ${dynamicFee}%) at age ${Math.round(ageMin)}m with PnL +${currentPnlPct.toFixed(2)}%`,
      };
    }
  }

  if (peakFeeTvl != null && peakFeeTvl >= 5.0 && feeTvl24h != null) {
    const dropPct = ((peakFeeTvl - feeTvl24h) / peakFeeTvl) * 100;
    if (dropPct >= thresholdPct) {
      return {
        wouldFire: true,
        type: "fee_tvl",
        dropPct,
        peak: peakFeeTvl,
        current: feeTvl24h,
        reason: `Fee/TVL yield collapsed ${dropPct.toFixed(1)}% (peak ${peakFeeTvl}% → current ${feeTvl24h}%) at age ${Math.round(ageMin)}m with PnL +${currentPnlPct.toFixed(2)}%`,
      };
    }
  }

  return { wouldFire: false, ageMin, currentPnlPct };
}

// ─── Close-efficiency gate (RSRLP closeMinReturnPct pattern) ───────────────
//
// Trailing-TP fires on GROSS pnl_pct, but closing a position costs gas (claim +
// close + swap) plus Jupiter price impact on the base-token remainder that must
// be swapped back to SOL. At our position sizes a "+2% win" can net a loss once
// those are subtracted. This pure function turns the pre-gathered cost inputs
// (a base-side swap-impact quote + a gas estimate, both fetched by the async
// orchestration in index.js) into a net-of-cost pnl and a defer decision.
//
// Applies ONLY to the TRAILING_TP exit rule — the caller enforces that. Costs
// are expressed as a percentage OF THE POSITION VALUE so they subtract directly
// from gross pnl_pct:
//   impactCostSol = baseValueSol * quotedImpactPct/100   (the base-side remainder
//                   loses ~impact% of its own SOL value on the swap)
//   impactCostPct = impactCostSol / positionValueSol * 100
//   gasCostPct    = gasSol       / positionValueSol * 100
//   netPnlPct     = grossPnlPct - (impactCostPct + gasCostPct)
// Defer when netPnlPct < minNetPnlPct.
//
// Fail-open by construction: a non-finite gross pnl or a non-positive position
// value returns { defer:false } (the caller also fails open on any quote error).
// A null quotedImpactPct (dust base side skipped the quote) contributes zero
// impact — still a valid low-cost case, distinct from a quote FAILURE, which the
// caller intercepts before ever reaching here.
export function evaluateCloseEfficiency({
  grossPnlPct,
  positionValueSol,
  baseValueSol,
  quotedImpactPct,
  gasSol,
  minNetPnlPct = 0.5,
} = {}) {
  const gross = Number(grossPnlPct);
  const posVal = Number(positionValueSol);
  const floor = Number(minNetPnlPct);
  if (!Number.isFinite(gross) || !Number.isFinite(posVal) || posVal <= 0) {
    return { defer: false, netPnlPct: null, costPct: null, impactCostPct: null, gasCostPct: null };
  }

  const baseVal = Number.isFinite(Number(baseValueSol)) ? Math.max(0, Number(baseValueSol)) : 0;
  const impactPct = Number.isFinite(Number(quotedImpactPct)) ? Math.max(0, Number(quotedImpactPct)) : 0;
  const gas = Number.isFinite(Number(gasSol)) ? Math.max(0, Number(gasSol)) : 0;

  const impactCostSol = baseVal * (impactPct / 100);
  const impactCostPct = (impactCostSol / posVal) * 100;
  const gasCostPct = (gas / posVal) * 100;
  const costPct = impactCostPct + gasCostPct;
  const netPnlPct = gross - costPct;
  const defer = Number.isFinite(floor) ? netPnlPct < floor : false;

  return { defer, netPnlPct, costPct, impactCostPct, gasCostPct };
}

/**
 * Estimate the base-token (token X) fraction of a single-sided position's value
 * from bin geometry — the portion that must be swapped to SOL on close. In a
 * Meteora DLMM, bins below the active price hold quote (token Y = SOL), bins above
 * hold base (token X); for a ~uniform (spot) distribution the base fraction is the
 * share of the range that sits above the active bin:
 *   below range (active < lower) → 1 (all base)   above range (active > upper) → 0
 * Approximate for curve/bidask shapes; used only as an advisory cost input (the
 * feature is shadow-first + fail-open), never for money math. Returns 0 when the
 * bins are missing/degenerate (fail-open: no base assumed → no impact cost).
 */
// ── Round-trip harvest ────────────────────────────────────────────────────────
export const DEFAULT_ROUNDTRIP_MIN_PNL_PCT = 1.0;
export const DEFAULT_ROUNDTRIP_FROZEN_TICKS = 6;      // ~4.5 min at the ~45s poller cadence
export const DEFAULT_ROUNDTRIP_EPSILON_PCT = 0.05;    // pnl considered unchanged within this
export const DEFAULT_ROUNDTRIP_MIN_BINS_ABOVE = 5;
const ROUNDTRIP_SHADOW_LOG_INTERVAL_MS = 10 * 60 * 1000;

/**
 * Pure decision: has this position completed a full round trip and locked its gain?
 *
 * A single-sided SOL ladder sits in bins BELOW spot, so those bins hold SOL. When price
 * falls through the ladder that SOL converts to base token; when price rallies back out
 * the TOP, each bin sells its base token back into SOL. Once the active bin is clear of
 * the whole range the position is 100% SOL, which means three things at once: the gain
 * is already realized, there is NO further upside, and an exit pays no swap slippage
 * because there is nothing left to sell.
 *
 * Measured live on CATE-SOL (2026-07-27): pnl pinned at exactly 7.98% across 12
 * consecutive poller ticks while the active bin swung 16 -> 28 bins above the range —
 * a ~12% price move with zero pnl response.
 *
 * Nothing in the existing rule set harvests this:
 *   - trailing TP        needs pnl to DROP from peak; a frozen pnl never drops
 *   - RULE_3             needs outOfRangeBinsToClose (50) bins above
 *   - RULE_4 (OOR-above) needs a CONTINUOUS outOfRangeWaitMinutesAbove (720m), and the
 *                        clock resets on ANY wick back into range — observed resetting
 *                        every few minutes while price oscillated on the boundary
 * so the capital sits earning zero fees while still exposed to giving the gain back if
 * price falls back through the ladder.
 *
 * The frozen-pnl test is the load-bearing part. It PROVES the conversion completed
 * rather than inferring it from bin position alone, and that proof is what makes the
 * exit provably free rather than merely probably cheap.
 */
export function evaluateRoundTripHarvest(pos, currentPnlPct, mgmtConfig = {}, activeBin, upperBin) {
  const none = { harvest: false, reason: null, bins_above: null };
  if (!pos || pos.closed) return none;
  if (currentPnlPct == null || !Number.isFinite(currentPnlPct)) return none;

  const num = (v, d) => (Number.isFinite(v) ? Number(v) : d);
  const minPnl    = num(mgmtConfig.roundTripMinPnlPct, DEFAULT_ROUNDTRIP_MIN_PNL_PCT);
  const needTicks = num(mgmtConfig.roundTripFrozenTicks, DEFAULT_ROUNDTRIP_FROZEN_TICKS);
  const eps       = num(mgmtConfig.roundTripFrozenEpsilonPct, DEFAULT_ROUNDTRIP_EPSILON_PCT);
  const minAbove  = num(mgmtConfig.roundTripMinBinsAbove, DEFAULT_ROUNDTRIP_MIN_BINS_ABOVE);

  // Must be clear of the TOP of the range by a margin. A position oscillating on the
  // boundary is still crossing bins, so it is still converting and still earning fees.
  const a = activeBin != null ? Number(activeBin) : null;
  const hi = upperBin != null ? Number(upperBin) : null;
  if (a == null || hi == null || !Number.isFinite(a) || !Number.isFinite(hi)) return none;
  const binsAbove = a - hi;
  if (binsAbove < minAbove) return none;

  // Only ever harvests a WIN. A position frozen at a LOSS above range is a different
  // problem and must fall through to the stop-loss / OOR rules — never be called a
  // "harvest", which would launder a loss into a success in the outcome record.
  if (currentPnlPct < minPnl) return none;

  const hist = Array.isArray(pos.pnl_tick_history) ? pos.pnl_tick_history : [];
  if (hist.length < needTicks) return none;
  const frozen = hist
    .slice(-needTicks)
    .every((v) => Number.isFinite(v) && Math.abs(v - currentPnlPct) <= eps);
  if (!frozen) return none;

  return {
    harvest: true,
    bins_above: binsAbove,
    reason:
      `Round-trip complete: ${binsAbove} bins above range, pnl frozen at ` +
      `${currentPnlPct.toFixed(2)}% across ${needTicks} ticks (+/-${eps}pp) — position is ` +
      `all-SOL, no further upside`,
  };
}

export function estimateBaseTokenFraction(activeBin, lowerBin, upperBin) {
  // Guard null/undefined BEFORE Number() — Number(null) is 0, which would read as a
  // valid (very low) bin and manufacture a bogus fraction. Missing → fail-open (0).
  if (activeBin == null || lowerBin == null || upperBin == null) return 0;
  const a = Number(activeBin), lo = Number(lowerBin), hi = Number(upperBin);
  if (![a, lo, hi].every(Number.isFinite) || hi <= lo) return 0;
  const frac = (hi - a) / (hi - lo);
  if (!Number.isFinite(frac)) return 0;
  return Math.min(1, Math.max(0, frac));
}

/**
 * Persist close-efficiency tracking fields on a position (cached quote +
 * observability counters). Restricted to the known close_eff_* keys so an
 * internal caller can't accidentally clobber unrelated state. No-op if the
 * position isn't tracked. Mirrors the twap field bookkeeping.
 */
const CLOSE_EFF_FIELDS = new Set([
  "close_eff_cached_impact_pct",
  "close_eff_last_quote_at",
  "close_eff_defer_count",
  "close_eff_last_defer_at",
  "close_eff_shadow_last_log_at",
]);
export function recordCloseEffTracking(position_address, patch = {}) {
  const state = load();
  const pos = posAt(state, position_address);
  if (!pos) return false;
  let changed = false;
  for (const [k, v] of Object.entries(patch)) {
    if (CLOSE_EFF_FIELDS.has(k) && pos[k] !== v) { pos[k] = v; changed = true; }
  }
  if (changed) save(state);
  return changed;
}

/**
 * Persist the DISPLAY-ONLY cost-estimate fields (net-cost.js, 2026-10-12): the measured
 * entry cost of a two-sided position's base-token purchases and the cached exit-swap
 * estimate. Restricted to the known keys. No rule reads any of them.
 */
const NET_COST_FIELDS = new Set([
  "entry_cost_sol",
  "entry_cost_events",
  "entry_cost_source",
  "entry_cost_at",
  "entry_cost_log",
  "entry_cost_cursor_slot",
  "entry_cost_attempts",
  "entry_cost_rebalances_seen",
  "entry_cost_more",
  "exit_cost_est_impact_pct",
  "exit_cost_est_gas_sol",
  "exit_cost_est_base_sol",
  "exit_cost_est_at",
  "exit_cost_est_tried_at",
]);
export function recordNetCostTracking(position_address, patch = {}) {
  const state = load();
  const pos = posAt(state, position_address);
  if (!pos || pos.closed) return false;
  let changed = false;
  for (const [k, v] of Object.entries(patch)) {
    if (NET_COST_FIELDS.has(k) && pos[k] !== v) { pos[k] = v; changed = true; }
  }
  if (changed) save(state);
  return changed;
}

// Trailing TP is defined as a drop in percentage points from the confirmed peak.
// A separate absolute floor is optional, and overshoot is deliberately measured
// against the effective threshold so a large first breach can skip confirmation.
const DEFAULT_TRAILING_OVERSHOOT_PCT = 0.5;

/**
 * Pure trailing-take-profit decision. Returns null until the current PnL is at or
 * below the effective threshold. `minPnlPct` is an optional absolute profit floor;
 * `overshootPct` is the first-breach margin that bypasses consecutive confirmation.
 */
export function evaluateTrailingTakeProfit(peakPnlPct, currentPnlPct, opts = {}) {
  if (currentPnlPct == null || currentPnlPct === "") return null; // no reading is not 0 %
  const peak = Number(peakPnlPct);
  const current = Number(currentPnlPct);
  const dropPct = Number(opts.dropPct);
  if (!Number.isFinite(peak) || !Number.isFinite(current) || !Number.isFinite(dropPct) || dropPct < 0) {
    return null;
  }

  const rawFloor = opts.minPnlPct;
  const floor = rawFloor == null || rawFloor === "" ? null : Number(rawFloor);
  const hasFloor = Number.isFinite(floor);
  const peakThreshold = peak - dropPct;
  const threshold = hasFloor ? Math.max(peakThreshold, floor) : peakThreshold;
  if (current > threshold) return null;

  const dropFromPeak = peak - current;
  const overshoot = Math.max(0, threshold - current);
  const configuredOvershoot = Number(opts.overshootPct ?? DEFAULT_TRAILING_OVERSHOOT_PCT);
  const overshootThreshold = Number.isFinite(configuredOvershoot) && configuredOvershoot > 0
    ? configuredOvershoot
    : 0;
  const bypassConfirmation = overshootThreshold > 0 && overshoot >= overshootThreshold;
  const thresholdSource = hasFloor && floor > peakThreshold
    ? "profit-floor"
    : hasFloor && floor === peakThreshold
      ? "drop-from-peak+profit-floor"
      : "drop-from-peak";
  const floorText = hasFloor ? `; floor ${floor.toFixed(2)}%` : "";
  const overshootText = overshootThreshold > 0
    ? (bypassConfirmation
      ? `; overshot ${overshoot.toFixed(2)}pp >= ${overshootThreshold.toFixed(2)}pp (immediate)`
      // The reason used to print ">=" even when the overshoot test was NOT met
      // ("overshot 0.34pp >= 0.50pp"), which reads as a false statement on the close card.
      : `; overshot ${overshoot.toFixed(2)}pp < ${overshootThreshold.toFixed(2)}pp, confirmed on a second reading`)
    : "";

  return {
    action: "TRAILING_TP",
    reason:
      `Trailing TP: peak ${peak.toFixed(2)}% → current ${current.toFixed(2)}% ` +
      `(threshold ${threshold.toFixed(2)}% = peak − ${dropPct.toFixed(2)}pp${floorText}; ` +
      `dropped ${dropFromPeak.toFixed(2)}pp >= ${dropPct.toFixed(2)}pp${overshootText})`,
    needs_confirmation: !bypassConfirmation,
    bypass_confirmation: bypassConfirmation,
    peak_pnl_pct: peak,
    current_pnl_pct: current,
    threshold_pnl_pct: threshold,
    threshold_source: thresholdSource,
    drop_from_peak_pct: dropFromPeak,
    overshoot_pct: overshoot,
    overshoot_threshold_pct: overshootThreshold,
  };
}

/**
 * External capital change (operator top-up / partial withdrawal): move `amount_sol` to Meteora's
 * net deposit and rescale every %-of-capital reference (capital-rebase.js). ONE copy for the two
 * callers — the exit evaluator (updatePnlAndCheckExits) and the hold branch
 * (noteHoldCapitalReading). Until 2026-11-25 it ran only inside the evaluator, which returns
 * early on HOLD, so a top-up on a held position was never booked: JIMMY-SOL CYCbgJBm (held,
 * re-ranged, ◎0.3386) got ≈ ◎0.95 added to its bins and kept reading its PnL on ◎0.3386 —
 * every percent ≈ 3.9× too large, the thin-pool hold limit's −25 % included.
 *
 * Runs only on a trusted, valid valuation with no bot flow pending. Our own in-place flows
 * (straddle stages) move the net deposit too: while one is being indexed Meteora's net is stale,
 * and afterwards the reference is the net we expect (expected_net_deposit_sol), so only the
 * external part changes amount_sol.
 * Mutates `pos` (and pushes an event into `state`); the caller saves.
 * Returns { changed, capitalChanged, fromSol, toSol, deltaSol }.
 */
function reconcileExternalCapital(state, pos, position_address, positionData, mgmtConfig = {}, { suspect = false, nowMs = Date.now() } = {}) {
  const out = { changed: false, capitalChanged: false, fromSol: null, toSol: null, deltaSol: null };
  if (pos.close_in_progress) return out; // our own half-finished close, not the operator's withdrawal
  const onChainNetSol = positionData.net_deposit_sol;
  const onChainNetUsd = positionData.net_deposit_usd;
  const ownFlowNet = Number.isFinite(Number(pos.expected_net_deposit_sol)) ? Number(pos.expected_net_deposit_sol) : null;
  if (
    suspect ||
    positionData.pnl_quality !== "valid" ||
    pendingFlowFor(pos) ||
    onChainNetSol == null ||
    !Number.isFinite(onChainNetSol) ||
    !(onChainNetSol > 0)
  ) return out;

  const currentAmountSol = Number(pos.amount_sol || 0);
  const referenceNetSol = ownFlowNet ?? currentAmountSol;
  const deltaSol = onChainNetSol - referenceNetSol;
  // Trigger reconciliation if net deposits changed by >= 0.02 SOL and >= 5%
  const significantChange = Math.abs(deltaSol) >= 0.02 &&
    (currentAmountSol <= 0 || Math.abs(deltaSol) / currentAmountSol >= 0.05);
  // Sub-threshold drift of our own reference (fees re-deposited by a RebalanceLiquidity,
  // rounding) moves the reference, so it is not later added to a real top-up.
  if (ownFlowNet != null && !significantChange && Math.abs(deltaSol) > 1e-6) {
    pos.expected_net_deposit_sol = onChainNetSol;
    out.changed = true;
  }
  if (!significantChange) return out;

  const previousAmountSol = pos.amount_sol;
  const previousAmountUsd = pos.initial_value_usd;
  if (ownFlowNet != null) {
    // Only the external part (operator top-up / withdrawal) changes the capital.
    pos.amount_sol = Math.round((currentAmountSol + deltaSol) * 1e4) / 1e4;
    pos.expected_net_deposit_sol = onChainNetSol;
    if (currentAmountSol > 0 && Number(pos.initial_value_usd) > 0) {
      pos.initial_value_usd = Math.round(Number(pos.initial_value_usd) * (pos.amount_sol / currentAmountSol) * 100) / 100;
    }
  } else {
    pos.amount_sol = Math.round(onChainNetSol * 1e4) / 1e4;
    if (onChainNetUsd != null && onChainNetUsd > 0) {
      pos.initial_value_usd = Math.round(onChainNetUsd * 100) / 100;
    }
  }

  // Every %-of-capital reference moves to the new capital (capital-rebase.js), both for a
  // top-up and a partial withdrawal. The old code re-anchored the peak to THIS tick's
  // reading, which may still be on the old basis: FTR-SOL BG8Q1s9B 2026-10-17 — top-up
  // ◎0.3079 → ◎0.6569, peak set to 5.51 % (old basis), next reading 2.58 % on the new
  // capital, trailing TP closed it at once on a drop that never happened.
  touchAgent(pos, "capital_change", nowMs); // before the rescale: the ended deferral is booked on the old capital
  rescaleCapitalReferences(pos, {
    fromSol: currentAmountSol,
    toSol: pos.amount_sol,
    triggerPct: Number(mgmtConfig.trailingTriggerPct ?? 3),
  });
  // Average-cost basis of what is left (capital-rebase.js): computed later, on the first clean
  // reading after the change (resolveAvgCostBasisPending), never on this tick. Only when the
  // resolution can write something (a plain top-up without a basis must not pause the limit).
  if (avgCostBasisNeedsPending(pos, deltaSol)) {
    const opening = !pos.avg_cost_basis_pending;
    const before = opening ? pnlSolBeforeFlow(pos, position_address) : null;
    markAvgCostBasisPending(pos, {
      fromSol: currentAmountSol, at: new Date(nowMs).toISOString(),
      pnlSolBefore: before?.pnl_sol ?? null, pnlSolBeforeAt: before?.at ?? null,
      pnlSolChange: positionData?.pnl_sol_rule ?? null, // the booking tick's own SOL PnL (third candidate)
    });
    if (opening) _basisPendingStats.set(position_address, { min_diff: null, min_diff_sol: null, no_diff: 0, readings: 0 });
    logAvgCostBasisPendingOpened(pos, position_address, positionData, { opening });
  }
  // The two grace shadows (LOG ONLY) keep in-grace peaks of their own, which the rescale above
  // does not touch: reset them, and void a fire stamped in the pre-index window (2026-11-26,
  // Pompom-SOL 5P3jAEQo / A1BM9YU7). Record-only; no live field is read or written.
  resetGraceShadowsForCapital(pos, position_address, { fromSol: currentAmountSol, toSol: pos.amount_sol, mgmtConfig });

  pos.notes = Array.isArray(pos.notes) ? pos.notes : [];
  pos.notes.push(
    `External capital change reconciled: ◎${previousAmountSol ?? 0} ($${previousAmountUsd ?? 0}) → ◎${pos.amount_sol} ($${pos.initial_value_usd}) (delta ${deltaSol > 0 ? "+" : ""}◎${deltaSol.toFixed(4)})`
  );
  pushEvent(state, {
    action: "capital_change_external",
    position: position_address,
    pool_name: pos.pool_name || pos.pool,
    previous_amount_sol: previousAmountSol,
    new_amount_sol: pos.amount_sol,
    delta_sol: deltaSol,
  });
  log("state", `External capital change reconciled for ${position_address}: ◎${previousAmountSol} → ◎${pos.amount_sol} (delta ${deltaSol > 0 ? "+" : ""}${deltaSol.toFixed(4)} SOL)${pos.hold_mode === true ? " — position on HOLD" : ""}`);
  out.changed = true;
  out.capitalChanged = true;
  out.fromSol = currentAmountSol;
  out.toSol = pos.amount_sol;
  out.deltaSol = deltaSol;
  return out;
}

/**
 * Grace shadows on a capital change (grace-shadow.js / grace-lock-shadow.js resetXForCapital):
 * one place for both, called by reconcileExternalCapital (evaluator and hold branch). A held
 * position's grace-lock simulation is already `interrupted: "hold"`, so only a fire inside the
 * void window is touched there; grace_shadow is not fed while held and is reset all the same, so
 * a release later in the same grace starts from a peak on the new capital. Never throws.
 */
function resetGraceShadowsForCapital(pos, position_address, { fromSol, toSol, mgmtConfig = {} } = {}) {
  const pair = pos.pool_name || position_address;
  const nowMs = Date.now();
  try {
    const g = resetGraceShadowForCapital(pos, { nowMs, fromSol, toSol, mgmt: mgmtConfig, pair });
    if (g.line) log("grace_shadow", g.line);
  } catch (e) {
    log("state_warn", `[GRACE_SHADOW] ${pair}: capital reset failed: ${e.message}`);
  }
  try {
    const l = resetGraceLockShadowForCapital(pos, { nowMs, fromSol, toSol, mgmt: mgmtConfig, pair });
    if (l.line) log("grace_lock_shadow", l.line);
  } catch (e) {
    log("state_warn", `[GRACE_LOCK_SHADOW] ${pair}: capital reset failed: ${e.message}`);
  }
}

/**
 * Average-cost basis notifier (registered from index.js; Telegram, fire-and-forget). Called at
 * the RESOLUTION of a pending basis with { position_address, pair, from_sol, to_sol, flows,
 * basis_sol, limit_pnl_pct, plain_pnl_pct, limit_pct, tracked } only when the net change was a
 * withdrawal and the position is on HOLD, thin, the limit mode is not off, not exempt, the key
 * is on and the limit's figure differs from the plain percent by >= 1 pp on that reading.
 */
let _avgCostBasisNotifier = null;
export function setAvgCostBasisNotifier(fn) {
  _avgCostBasisNotifier = typeof fn === "function" ? fn : null;
}

/**
 * In memory (no per-tick save; a restart starts empty):
 *   _lastCleanBasisReading — position → { pnl_sol, at } of the last clean reading taken with no
 *     pending marker and no capital re-base pending: the SOL PnL BEFORE the next flow, which
 *     bounds the index-lag bias (capital-rebase.js nextAvgCostBasisBounded);
 *   _basisPendingStats — position → { min_diff, no_diff, readings } while a marker is open, so the
 *     expiry line shows how close the readings came to the 3 pp bound.
 */
const _lastCleanBasisReading = new Map();
const _basisPendingStats = new Map();
export function _resetAvgCostBasisMemory() { _lastCleanBasisReading.clear(); _basisPendingStats.clear(); }

/**
 * One line when a marker opens (or a further change joins it): capital from → to and, when this
 * tick's row carries its SOL PnL, the provisional cost-basis figure vs the net-capital one.
 */
function logAvgCostBasisPendingOpened(pos, position_address, row, { opening }) {
  try {
    const pend = pos.avg_cost_basis_pending;
    const pair = pos.pool_name || position_address;
    const L = row?.pnl_sol_rule != null && Number.isFinite(Number(row.pnl_sol_rule)) ? Number(row.pnl_sol_rule) : null;
    const eff = effectiveAvgCostBasis(pos, L);
    const fig = eff.ok && eff.basis_sol != null && L != null ? avgCostBasisPnlPct(eff.basis_sol, pos.amount_sol, L) : null;
    const plain = L != null && Number(pos.amount_sol) > 0 ? (L / Number(pos.amount_sol)) * 100 : null;
    const head = `[HOLD_THIN_LIMIT_BASIS] ${pair}: capital ◎${Number(pend.from_sol).toFixed(4)} → ◎${Number(pos.amount_sol).toFixed(4)}${opening ? "" : ` (change ${pend.changes} in this window)`} — cost basis pending until a clean reading (≤ ${Math.round(AVG_COST_BASIS_PENDING_MAX_MS / 60_000)} min, then the first usable one)`;
    log("state", fig != null
      ? `${head}; provisional cost-basis figure ${fmtBasisPct(fig)} vs ${fmtBasisPct(plain)} on net capital (L ◎${L.toFixed(4)}${pend.pnl_sol_before != null ? `, before the flow ◎${Number(pend.pnl_sol_before).toFixed(4)}` : ""})`
      : `${head}${eff.applies ? "" : " (no basis applies: plain percent)"}`);
  } catch (e) {
    log("state_warn", `[HOLD_THIN_LIMIT_BASIS] ${position_address}: ${e.message}`);
  }
}

/** How often the last clean reading is persisted on the position (`last_clean_pnl`). */
const LAST_CLEAN_PNL_PERSIST_MS = 60_000;

/**
 * Record a clean reading (no marker, no re-base pending) as the pre-flow SOL PnL: always in
 * memory (the freshest source), and on the position as `last_clean_pnl` = { pnl_sol, at } at most
 * once per 60 s and only when the value differs (it survives a restart). Returns true when the
 * position was modified (the caller saves).
 */
function noteCleanBasisReading(pos, position_address, row, { suspect = false, nowMs = Date.now() } = {}) {
  if (!pos || pos.avg_cost_basis_pending || pos.capital_rebase_pending) return false;
  if (!avgCostBasisReadingClean(pos, row, { suspect, flowPending: !!pendingFlowFor(pos), redepositMode: redepositBasisMode(config.management) }).clean) return false;
  const v = { pnl_sol: Number(row.pnl_sol_rule), at: new Date(nowMs).toISOString() };
  _lastCleanBasisReading.set(position_address, v);
  const prev = pos.last_clean_pnl;
  const prevAt = prev ? Date.parse(prev.at) : NaN;
  if (!prev || (Number(prev.pnl_sol) !== v.pnl_sol && !(nowMs - prevAt < LAST_CLEAN_PNL_PERSIST_MS))) {
    pos.last_clean_pnl = v;
    return true;
  }
  return false;
}

/**
 * The SOL PnL before a flow, no age cap (capital-rebase.js: it is one candidate of a larger-B
 * choice, so an older value can only enlarge the basis): the freshest of the in-memory and the
 * persisted last clean reading; else the stored basis's own L; else null.
 */
function pnlSolBeforeFlow(pos, position_address) {
  const m = _lastCleanBasisReading.get(position_address);
  const p = pos?.last_clean_pnl;
  const ok = (x) => x && typeof x.pnl_sol === "number" && Number.isFinite(x.pnl_sol);
  if (ok(m) && ok(p)) return Date.parse(p.at) > Date.parse(m.at) ? p : m;
  if (ok(m)) return m;
  if (ok(p)) return { pnl_sol: p.pnl_sol, at: p.at };
  const b = pos?.avg_cost_basis;
  if (b && typeof b.settle_pnl_sol === "number" && Number.isFinite(b.settle_pnl_sol)) return { pnl_sol: b.settle_pnl_sol, at: b.at ?? null };
  return null;
}

/** On close: the basis ends with the position; a summary is kept for this close's perf record. */
function clearAvgCostBasis(pos) {
  if (!pos) return;
  const b = pos.avg_cost_basis;
  if (b && typeof b === "object") {
    pos.avg_cost_basis_at_close = { basis_sol: b.basis_sol ?? null, changes: b.changes ?? null, at: b.at ?? null };
  }
  // No `else` clearing `avg_cost_basis_at_close`: some closes pass two of these sites (sync
  // auto-close, then recordReconciledClose) and the second must not erase the first's summary.
  // A summary from an EARLIER close is removed where a row is reopened (adoptOrphanPosition).
  if (pos.avg_cost_basis != null) pos.avg_cost_basis = null;
  if (pos.avg_cost_basis_pending != null) pos.avg_cost_basis_pending = null;
  if (pos.last_clean_pnl != null) pos.last_clean_pnl = null;
}

const fmtBasisSol = (v) => `◎${Number(v).toFixed(4)}`;
const fmtBasisPct = (v) => (v == null || !Number.isFinite(Number(v)) ? "n/a" : `${Number(v).toFixed(2)}%`);

/**
 * Resolve a pending average-cost basis (`avg_cost_basis_pending`, set by reconcileExternalCapital)
 * on this reading. Both paths call it after their capital sync, never on the tick a change lands:
 * the hold path (noteHoldCapitalReading) and the evaluator. While the marker is open the limit
 * reads a PROVISIONAL basis (capital-rebase.js effectiveAvgCostBasis), so nothing waits on this.
 * Resolves on a CLEAN reading (avgCostBasisPendingVerdict: usable + our PnL within
 * AVG_COST_BASIS_MAX_DIFF_FRAC of the larger capital, in SOL) or, once
 * AVG_COST_BASIS_PENDING_MAX_MS have passed since the last change, on the first USABLE one
 * (`resolved_by: "timeout"`): B = nextAvgCostBasisBounded with from = the capital before the first
 * change of the window, to = the tracked capital now, L_now = the row's pnl_sol_rule, L_before =
 * the marker's pre-flow L. A basis is dropped only when that computation fails on the resolving
 * reading (equity guards) — logged. `nowMs` is the caller's clock.
 * Mutates `pos`; logs `[HOLD_THIN_LIMIT_BASIS]`; the caller saves. Never throws.
 * Returns { changed, verdict }.
 */
function resolveAvgCostBasisPending(pos, position_address, positionData, mgmtConfig = {}, { suspect = false, nowMs = Date.now() } = {}) {
  const out = { changed: false, verdict: "none" };
  try {
    if (!pos?.avg_cost_basis_pending) return out;
    const pair = pos.pool_name || position_address;
    const pend = pos.avg_cost_basis_pending;
    const v = avgCostBasisPendingVerdict(pos, positionData, { nowMs, suspect, flowPending: !!pendingFlowFor(pos), redepositMode: redepositBasisMode(config.management) });
    out.verdict = v.verdict;
    if (v.verdict === "wait" && positionData) {
      const st = _basisPendingStats.get(position_address) || { min_diff: null, min_diff_sol: null, no_diff: 0, readings: 0 };
      st.readings += 1;
      if (v.diff == null) st.no_diff += 1;
      else {
        if (st.min_diff == null || Math.abs(v.diff) < st.min_diff) st.min_diff = Math.abs(v.diff);
        if (v.diff_sol != null && (st.min_diff_sol == null || v.diff_sol < st.min_diff_sol)) st.min_diff_sol = v.diff_sol;
      }
      _basisPendingStats.set(position_address, st);
    }
    if (v.verdict !== "clean" && v.verdict !== "timeout") return out;
    const stats = _basisPendingStats.get(position_address) ?? null;

    const from = pend.from_sol;
    const to = pos.amount_sol;
    const flows = Number(pend.changes) || 1;
    const lagSec = Math.max(0, Math.round((nowMs - Date.parse(pend.last_change_at)) / 1000));
    const resolvedBy = v.verdict;
    const res0 = nextAvgCostBasisBounded(pos.avg_cost_basis ?? null, {
      fromSol: from, toSol: to, pnlSolNow: Number(positionData.pnl_sol_rule), pnlSolBefore: pend.pnl_sol_before ?? null, pnlSolChange: pend.pnl_sol_change ?? null,
      changes: flows, at: new Date(nowMs).toISOString(),
    });
    const res = res0.action === "write" ? { ...res0, basis: { ...res0.basis, resolved_by: resolvedBy } } : res0;
    const diffText = v.diff != null
      ? `diff ${Number(v.diff).toFixed(2)} pp = ◎${Number(v.diff_sol ?? 0).toFixed(4)} ${resolvedBy === "clean" ? "≤" : "vs"} ◎${Number(v.bound_sol ?? 0).toFixed(4)} (${AVG_COST_BASIS_MAX_DIFF_FRAC * 100} % of the larger capital)`
      : "no reported figure";
    const how = resolvedBy === "clean"
      ? `resolved ${lagSec}s after the last change on a clean reading, ${diffText}`
      : `resolved by timeout ${lagSec}s after the last change (no clean reading within ${Math.round(AVG_COST_BASIS_PENDING_MAX_MS / 60_000)} min; smallest diff seen ${stats?.min_diff != null ? `${stats.min_diff.toFixed(2)} pp` : "none"}${stats?.min_diff_sol != null ? ` = ◎${stats.min_diff_sol.toFixed(4)}` : ""}, bound ◎${Number(v.bound_sol ?? 0).toFixed(4)}; ${stats?.no_diff ?? 0} reading${stats?.no_diff === 1 ? "" : "s"} without a reported figure; this reading ${diffText})`;
    pos.avg_cost_basis_pending = null;
    _basisPendingStats.delete(position_address);
    out.changed = true;
    const move = `${flows > 1 ? `${flows} capital changes, net ` : ""}${fmtBasisSol(from)} → ${fmtBasisSol(to)}`;
    if (res.action === "drop") {
      pos.avg_cost_basis = null;
      log("state", `[HOLD_THIN_LIMIT_BASIS] ${pair}: ${move} — cost basis dropped (${res.reason}; ${how}); the hold limit reads the plain percent`);
      return out;
    }
    if (res.action !== "write") {
      if (Number(to) < Number(from)) log("state", `[HOLD_THIN_LIMIT_BASIS] ${pair}: partial withdrawal ${move} — no cost basis recorded (${res.reason})`);
      return out;
    }
    pos.avg_cost_basis = res.basis;
    const fig = holdThinLimitPnl(positionData, pos, mgmtConfig);
    const plain = positionData?.pnl_pct != null && Number.isFinite(Number(positionData.pnl_pct)) ? Number(positionData.pnl_pct) : null;
    const reads = fig.dual && fig.adj_ok ? fig.pnl_pct : null;
    const what = flows > 1
      ? (res.kind === "withdrawal" ? "capital changes (net withdrawal)" : "capital changes (net top-up)")
      : (res.kind === "withdrawal" ? "partial withdrawal" : "top-up on an earlier cost basis");
    const lsol = (x) => (x == null ? "n/a" : `${x >= 0 ? "+" : "−"}◎${Math.abs(Number(x)).toFixed(4)}`);
    log("state", `[HOLD_THIN_LIMIT_BASIS] ${pair}: ${what} ${move} — cost basis of what is left ${fmtBasisSol(res.basis.basis_sol)}` +
      ` (${how}, resolved_by=${resolvedBy};` +
      ` L ${{ before: "before the flow", change: "on the change tick" }[res.basis.l_source] ?? "now"} ${lsol(res.basis.settle_pnl_sol)} — now ${lsol(res.basis.pnl_sol_now)}, before ${lsol(res.basis.pnl_sol_before)}, change tick ${lsol(res.basis.pnl_sol_change)}, the larger basis kept);` +
      ` the hold limit reads ${fmtBasisPct(reads)} (net-capital PnL ${fmtBasisPct(plain)}) and closes only when both are at or under the limit` +
      `${avgCostBasisEnabled(mgmtConfig) ? "" : " — holdThinPoolAvgCostBasis=false, the limit reads the plain percent"}`);
    const cfg = holdThinLimitConfig(mgmtConfig);
    if (
      _avgCostBasisNotifier && res.kind === "withdrawal" && pos.hold_mode === true && thinPoolEntry(pos, cfg).thin && cfg.mode !== "off" &&
      pos.hold_thin_limit_exempt !== true && avgCostBasisEnabled(mgmtConfig) &&
      reads != null && plain != null && Math.abs(reads - plain) >= 1
    ) {
      try {
        const r = _avgCostBasisNotifier({
          position_address, pair, from_sol: from, to_sol: to, flows,
          basis_sol: res.basis.basis_sol, limit_pnl_pct: reads, plain_pnl_pct: plain, limit_pct: cfg.limitPct, tracked: pos,
        });
        if (r && typeof r.catch === "function") r.catch(() => {});
      } catch { /* notification only */ }
    }
    return out;
  } catch (e) {
    log("state_warn", `[HOLD_THIN_LIMIT_BASIS] ${position_address}: ${e.message}`);
    return out;
  }
}

/**
 * Capital sync for a position ON HOLD (2026-11-25; both hold branches, hold-observer.js). The
 * evaluator does not run on HOLD, so this is where a held position's top-up / partial withdrawal
 * is booked and where the pending re-base settles on the next trusted reading.
 * On the tick the capital changes, the reading in hand may still be on the old capital: the
 * caller skips its PnL trackers and the thin-pool limit for that tick (`capitalChanged`). The
 * limit's own state (`hold_thin_limit`: reference reading, streak, confirmation stamp) is on the
 * old capital and is dropped; the give-back step latch is moved to the new capital.
 * No exit is decided here. Returns { capitalChanged, settled, pending }.
 */
export function noteHoldCapitalReading(position_address, positionData, mgmtConfig = {}, { nowMs = Date.now() } = {}) {
  const none = { capitalChanged: false, settled: false, pending: false };
  const p = positionData;
  if (!p || p.pnl_management_ready === false) return none;
  if (p.pnl_basis != null && p.pnl_basis !== "sol") return none;
  const state = load();
  const pos = posAt(state, position_address);
  if (!pos || pos.closed || pos.hold_mode !== true) return none;
  const suspect = p.pnl_pct_suspicious === true;
  const sync = reconcileExternalCapital(state, pos, position_address, p, mgmtConfig, { suspect, nowMs });
  let changed = sync.changed;
  let settled = false;
  if (sync.capitalChanged) {
    if (pos.hold_thin_limit != null) pos.hold_thin_limit = null;
    resetHoldTakeProfit(pos); // the streak was on the old capital
    endOpenBounceShadow(pos, position_address, "unresolved", "capital change on HOLD", nowMs); // log only
    const step = Number(mgmtConfig.holdGiveBackAlertPp ?? 10);
    const latch = Number(pos.hold_giveback_alert_pp ?? 0);
    if (latch > 0 && step > 0 && sync.fromSol > 0 && sync.toSol > 0) {
      pos.hold_giveback_alert_pp = Math.floor((latch * sync.fromSol / sync.toSol) / step) * step;
    }
  } else if (pos.capital_rebase_pending && !suspect && p.pnl_pct != null && Number.isFinite(Number(p.pnl_pct))) {
    const heldAtBefore = pos.hold_peak_at; // the settle may re-stamp it (held high set shortly before a top-up)
    const done = settleCapitalRebase(pos, Number(p.pnl_pct));
    if (done) {
      settled = true;
      changed = true;
      let heldNote = "";
      if (done.hold_peak_after != null) {
        const ageMin = heldAtBefore == null ? NaN : Math.round((new Date(done.at).getTime() - new Date(heldAtBefore).getTime()) / 60_000);
        heldNote = `; held high ${Number(done.hold_peak_before).toFixed(2)} % was set ${Number.isFinite(ageMin) ? `${ageMin} min` : "shortly"} before the top-up was booked — re-based to the first reading on the new capital`;
      }
      log("state", `${capitalRebaseLine(pos.pool_name || position_address, done)} (position on HOLD: held high now ${pos.hold_peak_pnl_pct != null ? `${Number(pos.hold_peak_pnl_pct).toFixed(2)} %` : "n/a"}${heldNote})`);
    }
  }
  if (!sync.capitalChanged) {
    if (resolveAvgCostBasisPending(pos, position_address, p, mgmtConfig, { suspect, nowMs }).changed) changed = true;
    if (noteCleanBasisReading(pos, position_address, p, { suspect, nowMs })) changed = true;
  }
  if (changed) save(state);
  return { capitalChanged: sync.capitalChanged, settled, pending: !!pos.capital_rebase_pending };
}

/**
 * On-chain range sync + external re-range bookkeeping (extracted verbatim from the exit evaluator,
 * 2026-11-25). `held: false` is the evaluator's behaviour byte for byte (peak re-base, trailing
 * disarm). `held: true` (position on HOLD, noteHoldRangeReading): the same range / event / count /
 * notes, but peak_pnl_pct and trailing_active stay frozen (the hold-release re-base handles them),
 * and when the count goes 0 -> 1 on a position with no straddle / in-place re-range the percent
 * basis switches from Meteora's deposits to the tracked capital, so hold_thin_limit (reference
 * reading + streak on the old basis) is dropped.
 * Mutates `pos` / pushes events into `state`; the caller saves. Returns { changed, rangeChanged }.
 */
function syncExternalRange(state, pos, position_address, { lower_bin, upper_bin, active_bin, currentPnlPct, suspect = false, mgmtConfig = {}, held = false }) {
  let changed = false;
  if (!pos.bin_range) {
    pos.bin_range = {};
  }
  const previousMin = pos.bin_range.min;
  const previousMax = pos.bin_range.max;
  const externalRangeChange = previousMin != null
    && previousMax != null
    && lower_bin != null
    && upper_bin != null
    && Number.isFinite(Number(previousMin))
    && Number.isFinite(Number(previousMax))
    && Number.isFinite(Number(lower_bin))
    && Number.isFinite(Number(upper_bin))
    && (Number(previousMin) !== Number(lower_bin) || Number(previousMax) !== Number(upper_bin));
  if (lower_bin != null && pos.bin_range.min !== lower_bin) {
    pos.bin_range.min = lower_bin;
    changed = true;
    log("state", `Position ${position_address} lower bin range synchronized to ${lower_bin}`);
  }
  if (upper_bin != null && pos.bin_range.max !== upper_bin) {
    pos.bin_range.max = upper_bin;
    changed = true;
    log("state", `Position ${position_address} upper bin range synchronized to ${upper_bin}`);
  }
  if (externalRangeChange) touchAgent(pos, "range_change");
  if (externalRangeChange) {
    try {
      const ev = buildRebalanceEvent(pos, { previousMin, previousMax, lower_bin, upper_bin, active_bin, pnl_after: currentPnlPct, suspicious: !!suspect });
      pos.rebalance_events = [...(Array.isArray(pos.rebalance_events) ? pos.rebalance_events : []), ev].slice(-MAX_REBALANCE_EVENTS);
      log("state", `[REBALANCE_EVENT] ${pos.pool_name || position_address}: price ${ev.side ?? "?"}${ev.bins_outside ? ` by ${ev.bins_outside} bins` : ""}${ev.oor_minutes != null ? ` for ${ev.oor_minutes}m` : ""}; new range ${ev.new_bins_below ?? "?"} below / ${ev.new_bins_above ?? "?"} above; pnl ${ev.pnl_before ?? "?"}% → ${ev.pnl_after ?? "?"}%`);
    } catch (e) {
      log("state_warn", `[REBALANCE_EVENT] ${position_address}: ${e.message}`);
    }
    const countBefore = pos.rebalance_count || 0;
    // The ONE re-ranged test of the percent basis (redeposit-basis.js): a counted same-range
    // re-deposit already put the basis on the capital while redepositBasisMode=enforce.
    const basisWasCapital = reRangedForPctBasis(pos, redepositBasisMode(config.management));
    pos.rebalance_count = countBefore + 1;
    pos.last_rebalanced_at = new Date().toISOString();
    if (!held) {
      // Never re-base on a suspect reading (tOpenAI-SOL: the peak was reset to a phantom −49.2 %),
      // nor on the tick a capital change lands (the reading may be on the old capital — the capital
      // re-base above already rescaled the peak and settles it on the next trusted valuation).
      if (!suspect && !pos.capital_rebase_pending) pos.peak_pnl_pct = Number(currentPnlPct) || 0;
      if (pos.trailing_active && (pos.peak_pnl_pct ?? 0) < mgmtConfig.trailingTriggerPct) {
        pos.trailing_active = false;
      }
    }
    pos.notes = Array.isArray(pos.notes) ? pos.notes : [];
    pos.notes.push(`External rebalance detected: bins ${previousMin}..${previousMax} → ${lower_bin}..${upper_bin}`);
    pushEvent(state, {
      action: "rebalance_external",
      position: position_address,
      pool_name: pos.pool_name || pos.pool,
      previous_min_bin: previousMin,
      previous_max_bin: previousMax,
      min_bin: lower_bin,
      max_bin: upper_bin,
    });
    changed = true;
    if (held) {
      log("state", `External rebalance detected for ${position_address}: ${previousMin}..${previousMax} → ${lower_bin}..${upper_bin} — position on HOLD (re-range count ${pos.rebalance_count})`);
      resetHoldTakeProfit(pos); // take profit on HOLD: a re-range restarts the proof
      if (countBefore === 0 && !basisWasCapital) {
        // pnlPctBasisSol (tools/pnl.js) now measures this position on the tracked capital, not on
        // Meteora's deposits: the thin-limit reference reading and streak were on the old basis.
        pos.hold_thin_limit = null;
        log("state", `[CAPITAL_BASIS] ${pos.pool_name || position_address}: re-ranged on HOLD — PnL % is measured on the tracked capital ◎${pos.amount_sol} from the next reading on`);
      }
    } else {
      log("state", `External rebalance detected for ${position_address}: ${previousMin}..${previousMax} → ${lower_bin}..${upper_bin} (peak PnL ${pos.capital_rebase_pending ? `left to the pending capital re-base, ${pos.peak_pnl_pct}%` : `reset to ${pos.peak_pnl_pct}%`})`);
    }
  }
  return { changed, rangeChanged: !!externalRangeChange };
}

/**
 * Range sync for a position ON HOLD (2026-11-25; both hold branches via hold-observer.js
 * syncHeldCapital). The evaluator returns early on HOLD, so an operator re-range done in the
 * Meteora UI while held was never recorded (JIMMY-SOL 9gH8jqU9: range stayed −588..−519 at bin
 * −411, rebalance_count 0, percent on Meteora's doubled deposits). Runs regardless of
 * pnl_management_ready (the range is a chain read); does nothing without finite lower / upper bin.
 * Returns { rangeChanged }.
 */
export function noteHoldRangeReading(position_address, positionData, mgmtConfig = {}) {
  const none = { rangeChanged: false };
  const p = positionData;
  if (!p) return none;
  const lower = p.lower_bin;
  const upper = p.upper_bin;
  if (lower == null || upper == null || !Number.isFinite(Number(lower)) || !Number.isFinite(Number(upper))) return none;
  const state = load();
  const pos = posAt(state, position_address);
  if (!pos || pos.closed || pos.hold_mode !== true) return none;
  const sync = syncExternalRange(state, pos, position_address, {
    lower_bin: lower,
    upper_bin: upper,
    active_bin: p.active_bin,
    currentPnlPct: p.pnl_pct,
    suspect: p.pnl_pct_suspicious === true,
    mgmtConfig,
    held: true,
  });
  const bounceEnded = sync.rangeChanged ? endOpenBounceShadow(pos, position_address, "unresolved", "re-range on HOLD") : false; // log only
  if (sync.changed || bounceEnded) save(state);
  return { rangeChanged: sync.rangeChanged };
}

/**
 * Range bookkeeping for a NON-held position on a reading the tx-unindexed guard marked unverified
 * (pnl_quality "tx_unindexed", 2026-12-21). The evaluator does not run on a not-ready reading, and
 * the range sync lives in it — so without this an operator re-range would be recorded only on the
 * first TRUSTED reading, i.e. after Meteora's deposits have already doubled while rebalance_count
 * is still 0: that one reading would be measured on the doubled gross deposits (−1.69 % for a true
 * −3.06 %), a figure the code never produced before the guard, and the peak re-based on it.
 * Here: the same syncExternalRange as the evaluator (range, rebalance event, rebalance_count,
 * notes), with the reading treated as SUSPECT — no peak is set from it — and nothing else: no
 * peak confirmation, no exit signal, no exit. When the range changed, the peak re-base the
 * evaluator would have done is left to the first trusted reading (hold_resume_rebase, reason
 * "tx_unindexed"; trailing cannot arm or fire before it).
 * Returns { rangeChanged }.
 */
export function noteUnverifiedRangeReading(position_address, positionData, mgmtConfig = {}) {
  const none = { rangeChanged: false };
  const p = positionData;
  if (!p || p.pnl_management_ready !== false || p.pnl_quality !== "tx_unindexed") return none;
  const lower = p.lower_bin;
  const upper = p.upper_bin;
  if (lower == null || upper == null || !Number.isFinite(Number(lower)) || !Number.isFinite(Number(upper))) return none;
  const state = load();
  const pos = posAt(state, position_address);
  if (!pos || pos.closed || pos.hold_mode === true) return none; // HOLD: noteHoldRangeReading
  const sync = syncExternalRange(state, pos, position_address, {
    lower_bin: lower,
    upper_bin: upper,
    active_bin: p.active_bin,
    currentPnlPct: p.pnl_pct,
    suspect: true,
    mgmtConfig,
    held: false,
  });
  if (sync.rangeChanged) {
    pos.trailing_active = false;
    pos.pending_peak_pnl_pct = null;
    pos.pending_peak_confirm_count = 0;
    pos.hold_resume_rebase = true;
    pos.hold_resume_rebase_reason = "tx_unindexed";
    log("state", `[TX_UNINDEXED] ${pos.pool_name || position_address}: re-range recorded on an unverified reading (re-range count ${pos.rebalance_count}) — peak not set from it; the trailing reference is re-based on the first verified reading`);
  }
  if (sync.changed) save(state);
  return { rangeChanged: sync.rangeChanged };
}

/** Price range and NFT of a DLMM Pro row kept on the tracked row (record and card; no rule reads them). */
export function noteProRow(position_address, row) {
  const seen = peekTrackedPosition(position_address);
  if (!seen || seen.closed || !isProPosition(seen)) return;
  const { price_range } = proRangeFields(row);
  const same = !price_range || (seen.price_range?.lower === price_range.lower && seen.price_range?.upper === price_range.upper);
  if (same && (seen.nft_mint || !row.nft_mint)) return;
  const state = load();
  const pos = posAt(state, position_address);
  if (!same) pos.price_range = price_range;
  pos.nft_mint ??= row.nft_mint;
  save(state);
}

/** A PnL of ≤ −90 % on a position that still holds value is a mispriced tick, not a loss. */
export function readsWorthlessWithValue(pos, positionData) {
  const pnl = positionData.pnl_pct;
  return pnl != null && !(Number(pnl) > -90) && !!pos.amount_sol && (positionData.total_value_usd ?? 0) > 0.01;
}

/**
 * Check all exit conditions for a position (trailing TP, stop loss, OOR, low yield).
 * Updates peak_pnl_pct, trailing_active, and OOR state.
 * @param {string} position_address
 * @param {object} positionData - fields from getMyPositions: pnl_pct, in_range, fee_per_tvl_24h
 * @param {object} mgmtConfig
 * Returns { action, reason } or null if no exit needed.
 */
export function updatePnlAndCheckExits(position_address, positionData, mgmtConfig, { nowMs = Date.now() } = {}) {
  const { pnl_pct: currentPnlPct, pnl_pct_suspicious: reportedPnlSuspicious, in_range, fee_per_tvl_24h, active_bin, lower_bin, upper_bin } = positionData;
  // `let`: a capital change in this tick marks the reading suspect for the rest of the evaluation.
  let pnl_pct_suspicious = !!reportedPnlSuspicious;
  const effectivePnlPct = positionData.effective_pnl_pct != null ? Number(positionData.effective_pnl_pct) : currentPnlPct;
  const state = load();
  const pos = posAt(state, position_address);
  if (!pos || pos.closed) return null;
  if (pos.close_in_progress) return null; // being closed already (close-resume.js)
  if (pos.hold_mode === true) return null;
  if (positionData.pnl_management_ready === false) return null;
  // Rule PnL must be SOL-denominated (tools/pnl.js, getMyPositions): a USD basis
  // turns a SOL/USD decline into phantom losses. Refuse any other declared basis.
  if (positionData.pnl_basis != null && positionData.pnl_basis !== "sol") {
    log("state_warn", `${pos.pool_name || position_address}: pnl_basis=${positionData.pnl_basis} — exit rules require SOL-basis PnL, skipping`);
    return null;
  }

  let changed = false;
  // Bin step backfill, write-once (2026-12-02): a position adopted from a Meteora-fallback scan
  // row is tracked with bin_step null; the readers that fall back to the tracked bin step (held-
  // reading guard, thin-limit crossing check, TVL-exit distress price leg, net-cost …) get it from
  // the first row that carries it.
  if (backfillTrackedBinStep(pos, positionData.bin_step)) changed = true;
  if (backfillTrackedPoolName(pos, positionData.pair)) changed = true; // Meteora-fallback rows
  // ── External capital change (operator top-up / partial withdrawal) — evaluated FIRST ──
  // Order (2026-10-17): before the grace-end / hold-resume re-bases and the external-rebalance
  // peak reset, because all three re-base the peak to THIS tick's reading, and on the tick the
  // capital changes that reading can still be on the old capital (tools/pnl.js pnlPctBasisSol
  // measures a re-ranged position on the tracked amount_sol, which only moves here). When the
  // capital changes, the references are rescaled (capital-rebase.js), the reading of this tick
  // is treated as suspect for every PnL rule below, and the later re-bases see the suspect flag
  // and defer; the next trusted valuation settles the capital re-base first.
  // One copy with the hold branch (reconcileExternalCapital, noteHoldCapitalReading).
  const capitalSync = reconcileExternalCapital(state, pos, position_address, positionData, mgmtConfig, { suspect: pnl_pct_suspicious, nowMs });
  const capitalChangedThisTick = capitalSync.capitalChanged;
  if (capitalSync.changed) changed = true;

  if (capitalChangedThisTick) {
    // This tick's reading may be on the old capital: no PnL rule, peak re-base or path
    // extreme acts on it (the poller's next valuation, ~5 s later, is on the new one).
    pnl_pct_suspicious = true;
  } else if (pos.capital_rebase_pending && !pnl_pct_suspicious && Number.isFinite(Number(currentPnlPct))) {
    const settled = settleCapitalRebase(pos, Number(currentPnlPct));
    if (settled) {
      if (pos.trailing_active && (pos.peak_pnl_pct ?? 0) < Number(mgmtConfig.trailingTriggerPct ?? 3)) pos.trailing_active = false;
      changed = true;
      log("state", capitalRebaseLine(pos.pool_name || position_address, settled));
    }
  }
  // Average-cost basis (hold-thin-limit.js): resolved on non-held positions too; no rule but the
  // held thin-pool limit reads it. Never on the tick a capital change lands.
  if (!capitalChangedThisTick) {
    if (resolveAvgCostBasisPending(pos, position_address, positionData, mgmtConfig, { suspect: pnl_pct_suspicious, nowMs }).changed) changed = true;
    if (noteCleanBasisReading(pos, position_address, positionData, { suspect: pnl_pct_suspicious, nowMs })) changed = true;
  }

  const rangeHarvest = pos.management_profile === RANGE_HARVEST_PROFILE;
  // Degen lane: a finished adoption grace stays finished whatever the settings become (tvl-lane.js).
  if (noteAdoptionGraceEnded(pos, mgmtConfig, nowMs)) changed = true;
  const profitGraceMin = profitGraceRemainingMin(pos, mgmtConfig);
  const profitGrace = profitGraceMin > 0;
  if (profitGrace && !pos.adopt_grace_logged) {
    pos.adopt_grace_logged = true;
    changed = true;
    // Two sources share this window: the adoption grace (operator positions) and the
    // explicit window an in-place straddle sets (profit_grace_until) on any position.
    // Text only: each rule's status read through its own mode parser (grace-rule-status.js).
    const downside = graceDownsideClause(mgmtConfig, { stopPaused: profitGraceStopLossMode(mgmtConfig) === "paused" });
    if (adoptedProfitGraceRemainingMin(pos, mgmtConfig) > 0) {
      log("state", `[ADOPT_GRACE] ${pos.pool_name || position_address}: operator position — profit-taking rules (trailing TP, take-profit, harvest) and the above-range caps suppressed for ${Math.ceil(profitGraceMin)}m after adoption; ${downside}`);
    } else {
      log("state", `[STRADDLE_GRACE] ${pos.pool_name || position_address}: straddled position — profit-taking rules (trailing TP, take-profit, harvest) suppressed for ${Math.ceil(profitGraceMin)}m after the straddle; ${downside}`);
    }
  }
  // Degen lane in shadow (tvl-lane.js): what the grace of a degen position would be — once, log only.
  if (profitGrace && pos.tvl_lane === "degen" && !pos.degen_grace_shadow_logged && mgmtConfig?.degenLaneMode === "shadow") {
    const kind = graceWindow(pos, mgmtConfig, nowMs)?.kind || "adoption";
    const now = graceMinutesFor(pos, mgmtConfig, kind);
    const would = graceMinutesFor(pos, mgmtConfig, kind, { ignoreMode: true });
    pos.degen_grace_shadow_logged = true;
    changed = true;
    if (would < now) log("state", `[DEGEN_LANE_SHADOW] ${pos.pool_name || position_address}: grace would be ${would} min instead of ${now} (${kind}, degenLaneMode=shadow)`);
  }
  if (profitGrace && !pos.profit_grace_active) {
    pos.profit_grace_active = true;
    changed = true;
  }
  // Grace just ended: a peak confirmed WHILE profit rules were suppressed is not a valid
  // trailing reference — the position may already sit far below peak − drop, and arming
  // against the stale peak fires "trailing TP" at whatever the loss is (SWARM-SOL
  // 2026-09-26: peak +2.63 % at 00:36Z inside the grace, −5.40 % at grace end 01:17Z,
  // closed at −5.02 %). Re-base the reference to the current valuation so trailing only
  // ever measures a drop from a peak it was allowed to act on.
  // Two steps since 2026-12-27. (a) The first tick after the grace closes the log-only grace records
  // with the real end time, whatever the reading is worth. (b) The re-base needs a TRUSTED reading:
  // `profit_grace_active` stays set until one arrives (it is on the row, so a restart or a HOLD in
  // between keeps it) and, while it is, trailing, take-profit and the round-trip harvest stay off
  // (graceRebasePending below). Before, a suspect reading on the grace-end tick cleared the flag
  // without a re-base and trailing armed on the in-grace peak (9 % → −8 %, closed at once).
  // The stop-class rules do not wait: they are live from the grace's end, on trusted readings.
  const mispricedTick = readsWorthlessWithValue(pos, positionData);
  const graceEndReadingTrusted = !pnl_pct_suspicious && !mispricedTick && currentPnlPct != null && Number.isFinite(Number(currentPnlPct));
  if (!profitGrace && pos.profit_grace_active && !capitalChangedThisTick) {
    if (graceEndReadingTrusted) {
      const before = pos.peak_pnl_pct;
      pos.profit_grace_active = false;
      pos.peak_pnl_pct = Number(currentPnlPct);
      pos.pending_peak_pnl_pct = null;
      pos.pending_peak_confirm_count = 0;
      pos.trailing_active = false;
      changed = true;
      log("state", `[GRACE_END] ${pos.pool_name || position_address}: profit rules live again — trailing reference re-based from ${before != null ? Number(before).toFixed(2) : "n/a"}% to the current ${Number(currentPnlPct).toFixed(2)}% (a peak seen during the grace is not actionable)`);
    }
    // Grace counterfactual, LOG ONLY (grace-shadow.js): close the record of the grace that just
    // ended (an operator release has already closed it in releasePositionProfitGrace).
    try {
      const line = finishGraceShadow(pos, {
        endedBy: "timer",
        endPct: graceEndReadingTrusted ? Number(currentPnlPct) : null,
        mgmt: mgmtConfig,
      });
      if (line) { changed = true; log("grace_shadow", line); }
    } catch (e) {
      log("state_warn", `[GRACE_SHADOW] ${position_address}: ${e.message}`);
    }
    // Grace profit lock, LOG ONLY (grace-lock-shadow.js): stamp the timer end (a release has
    // already stamped its record; an interrupted one stays as it is).
    try {
      if (finishGraceLockShadow(pos, { endedBy: "timer", endPct: graceEndReadingTrusted ? Number(currentPnlPct) : null })) changed = true;
    } catch (e) {
      log("state_warn", `[GRACE_LOCK_SHADOW] ${position_address}: ${e.message}`);
    }
  }

  const graceRebasePending = !profitGrace && pos.profit_grace_active === true;
  if (graceRebasePending && pos.trailing_active) { pos.trailing_active = false; changed = true; }

  // HOLD just released (setPositionHold): re-base the trailing reference on the first
  // trusted valuation; until then trailing stays disarmed (see the activation below).
  let basisSwitchTick = false;
  if (pos.hold_resume_rebase && Number.isFinite(Number(currentPnlPct)) && !pnl_pct_suspicious) {
    const before = pos.peak_pnl_pct;
    pos.peak_pnl_pct = Number(currentPnlPct);
    pos.pending_peak_pnl_pct = null;
    pos.pending_peak_confirm_count = 0;
    pos.trailing_active = false;
    pos.hold_resume_rebase = false;
    changed = true;
    if (pos.hold_resume_rebase_reason === "redeposit_basis") {
      delete pos.hold_resume_rebase_reason;
      // The first reading evaluated on a new percent basis sets the reference and decides nothing,
      // like the tick a capital change lands (2026-12-26): the poller needs a second valuation
      // anyway, but the management cycle acts on one.
      basisSwitchTick = true;
      log("state", `[REDEPOSIT_BASIS] ${pos.pool_name || position_address}: trailing reference re-based from ${before != null ? Number(before).toFixed(2) : "n/a"}% to the current ${Number(currentPnlPct).toFixed(2)}% on the new PnL % basis`);
    } else if (pos.hold_resume_rebase_reason === "tx_unindexed") {
      delete pos.hold_resume_rebase_reason;
      log("state", `[TX_UNINDEXED] ${pos.pool_name || position_address}: first verified reading after a re-range — trailing reference re-based from ${before != null ? Number(before).toFixed(2) : "n/a"}% to the current ${Number(currentPnlPct).toFixed(2)}%`);
    } else {
      log("state", `[HOLD_RESUME] ${pos.pool_name || position_address}: operator hold released — trailing reference re-based from ${before != null ? Number(before).toFixed(2) : "n/a"}% to the current ${Number(currentPnlPct).toFixed(2)}% (a peak from before or during the hold is not actionable)`);
    }
  }

  if (basisSwitchTick) pnl_pct_suspicious = true;

  // Update bin range if changed on-chain (aligns with actual deployed positions)
  // One copy with the hold branch (syncExternalRange, noteHoldRangeReading).
  if (syncExternalRange(state, pos, position_address, { lower_bin, upper_bin, active_bin, currentPnlPct, suspect: pnl_pct_suspicious, mgmtConfig, held: false }).changed) {
    changed = true;
  }

  // Activate trailing TP once the confirmed peak reaches the static trigger.
  const trailingParams = {
    triggerPct: Number(mgmtConfig.trailingTriggerPct ?? 3),
    dropPct: Number(mgmtConfig.trailingDropPct ?? 1.5),
  };
  if (!rangeHarvest && !profitGrace && mgmtConfig.trailingTakeProfit && !graceRebasePending && !pos.hold_resume_rebase && !pos.capital_rebase_pending && !pos.trailing_active && (pos.peak_pnl_pct ?? 0) >= trailingParams.triggerPct) {
    pos.trailing_active = true;
    changed = true;
    log("state", `Position ${position_address} trailing TP activated (confirmed peak: ${pos.peak_pnl_pct}%, trigger: ${trailingParams.triggerPct}%)`);
  }
  // Straddle trailing shadow, LOG ONLY (trail-straddle-shadow.js): the same confirmed peak and
  // the same arming conditions, with trailStraddleShadowTrigger instead of trailingTriggerPct.
  try {
    const shadowEligible = !rangeHarvest && !profitGrace && !graceRebasePending && !!mgmtConfig.trailingTakeProfit && !pos.hold_resume_rebase && !pos.capital_rebase_pending;
    if (advanceTrailStraddleShadow(pos, { eligible: shadowEligible, mgmt: mgmtConfig }).changed) changed = true;
  } catch (e) {
    log("state_warn", `[TRAIL_STRADDLE_SHADOW] ${position_address}: ${e.message}`);
  }

  // Update OOR state
  if (in_range === false && !pos.out_of_range_since) {
    pos.out_of_range_since = new Date().toISOString();
    changed = true;
    log("state", `Position ${position_address} marked out of range`);
  } else if (in_range === true && pos.out_of_range_since) {
    noteOorSpellEnded(pos);
    pos.out_of_range_since = null;
    changed = true;
    log("state", `Position ${position_address} back in range`);
  }

  // ── Path extremes (MFE/MAE + bin excursions) for post-close analytics ──
  // Raw per-tick extremes — unlike peak_pnl_pct these are unconfirmed, which is
  // fine for analytics (a 1-tick wick IS the max adverse excursion). Consumed by
  // recordPerformance at close so lessons can distinguish a steady earner from a
  // position that survived a crash. Rounded/int to limit write churn.
  if (advancePathExtremes(pos, { pnl_pct: currentPnlPct, pnl_pct_suspicious, active_bin, lower_bin, upper_bin })) changed = true;
  if (!pnl_pct_suspicious && currentPnlPct != null && Number.isFinite(currentPnlPct)) {
    // TWAP wick-guard tick history (shadow-mode default; see applyTwapWickGuard).
    // Recorded unconditionally (cheap, bounded) so the guard has a warm window
    // as soon as it's enabled — no cold-start gap.
    if (pushPnlTick(pos, Math.round(currentPnlPct * 100) / 100)) changed = true;
  }

  const curDynFee = positionData.dynamic_fee_pct != null ? Number(positionData.dynamic_fee_pct) : null;
  const curFeeTvl = positionData.fee_per_tvl_24h != null ? Number(positionData.fee_per_tvl_24h) : null;
  if (curDynFee != null && Number.isFinite(curDynFee) && curDynFee > (pos.peak_dynamic_fee_pct ?? 0)) {
    pos.peak_dynamic_fee_pct = curDynFee;
    changed = true;
  }
  if (curFeeTvl != null && Number.isFinite(curFeeTvl) && curFeeTvl > (pos.peak_fee_per_tvl_24h ?? 0)) {
    pos.peak_fee_per_tvl_24h = curFeeTvl;
    changed = true;
  }
  // Own-fee ring for the low-yield exit's verification (low-yield-guard.js): the position's
  // unclaimed fees in token units, read on chain, sampled on every pass that has them (≤ 1 per
  // 5 min, ≤ 30). A drop of either amount is a claim (ours or the operator's in the Meteora UI)
  // or a re-range: the ring starts over and the claim quiet period starts from now.
  {
    const amounts = ownFeeAmountsFromRow(positionData);
    if (amounts) {
      const adv = advanceOwnFeeSamples(pos.own_fee_samples, { ...amounts, nowMs });
      if (adv.changed) { pos.own_fee_samples = adv.ring; changed = true; }
      if (adv.decreased) {
        pos.own_fee_reset_at = new Date(nowMs).toISOString();
        pos.low_yield_streak = null;
        log("state", `Low-yield guard: unclaimed fees of ${position_address.slice(0, 8)} (${pos.pool_name || "?"}) dropped (claim or re-range) — own-fee history restarted, claim quiet period from now`);
      }
    }
  }

  // Record initial base inventory ratio on fresh deployment (age <= 1 min)
  const isFreshDeploy = pos.deployed_at
    ? (Date.now() - new Date(pos.deployed_at).getTime()) <= 60_000
    : Number(positionData?.age_minutes ?? 0) <= 1;
  if (pos.initial_base_ratio_pct == null && isFreshDeploy) {
    const lx = Number(positionData?.liq_x_usd || 0);
    const ly = Number(positionData?.liq_y_usd || 0);
    const tot = lx + ly;
    if (tot > 0) {
      const solMint = config.tokens?.SOL || "So11111111111111111111111111111111111111112";
      const isBaseY = (pos?.base_mint && positionData?.token_y_mint && pos.base_mint === positionData.token_y_mint) ||
        (positionData?.token_x_mint && positionData.token_x_mint === solMint && positionData?.token_y_mint !== solMint) ||
        (pos?.asset_profile?.token_x_mint === solMint && pos?.asset_profile?.token_y_mint !== solMint);
      const baseLiq = isBaseY ? ly : lx;
      pos.initial_base_ratio_pct = Math.round((baseLiq / tot) * 1000) / 10;
      changed = true;
    }
  }

  if (changed) save(state);

  if (pos.lazy) return null; // Lazy LP mode: bypass all exits

  // Gate a proposed mechanical exit through the TWAP wick guard (shadow-mode
  // default). Returns the exit unchanged, or null if deferred this tick.
  const gateExit = (exitResult) => {
    if (!exitResult) return exitResult;
    const decision = applyTwapWickGuard(pos, currentPnlPct, mgmtConfig);
    const enabled = !!mgmtConfig.twapGuardEnabled;

    if (!decision.defer && !decision.capped) {
      // No wick suspected this tick — clear any stale deferral streak and pass through.
      if ((pos.twap_guard_deferrals ?? 0) !== 0) {
        pos.twap_guard_deferrals = 0;
        save(state);
      }
      return finalizeExit(exitResult);
    }

    if (decision.capped) {
      log(
        "twap_guard_shadow",
        `[TWAP_GUARD_SHADOW] deferral cap reached for ${position_address} — forcing ${exitResult.action} through ` +
          `(twap=${decision.twap?.toFixed(2)}%, current=${currentPnlPct?.toFixed(2)}%, deviation=${decision.deviation?.toFixed(2)}pp)`
      );
      pos.twap_guard_deferrals = 0;
      save(state);
      return finalizeExit(exitResult); // cap reached — let the close proceed regardless
    }

    // decision.defer — wick suspected and under the cap.
    pos.twap_guard_deferrals = (pos.twap_guard_deferrals ?? 0) + 1;
    // Lifetime counter — survives the streak resets above so the closed-position
    // record can show the guard actually intervened. Counts shadow would-defers too,
    // so it measures exposure to the rule in BOTH modes.
    pos.twap_guard_deferrals_total = (pos.twap_guard_deferrals_total ?? 0) + 1;
    save(state);
    log(
      "twap_guard_shadow",
      `[TWAP_GUARD_SHADOW] would-defer ${exitResult.action} for ${position_address}: ` +
        `current ${currentPnlPct?.toFixed(2)}% vs ${decision.twap?.toFixed(2)}% TWAP(${mgmtConfig.twapGuardTicks ?? DEFAULT_TWAP_GUARD_TICKS}t) ` +
        `deviates ${decision.deviation?.toFixed(2)}pp >= ${mgmtConfig.twapGuardDeviationPct ?? DEFAULT_TWAP_GUARD_DEVIATION_PCT}pp ` +
        `(deferral ${pos.twap_guard_deferrals}/${mgmtConfig.twapGuardMaxDeferrals ?? DEFAULT_TWAP_GUARD_MAX_DEFERRALS}) ` +
        `— reason: ${exitResult.reason} (twapGuardEnabled=${enabled})`
    );

    if (!enabled) return finalizeExit(exitResult); // shadow mode: log only, change nothing
    return null; // real mode: defer this tick
  };

  // ── Single ordered exit evaluator (audit 01 §5 Q4, 2026-09-26) ──────────
  // Every mechanical exit is decided here, in this order, and returns ONE object
  // carrying action / rule / reason / family / urgent / confirm_ticks. The former
  // index.js getDeterministicCloseRule (stop backstop, take profit, pumped-above,
  // unfilled cap, OOR wait, low yield) is folded in (the crash / in-range-rug fast paths
  // that built the same shape in the poller were removed 2026-12-06).
  //   1 young stop · 1b first-entry probation · 2 stop loss · 3 trailing TP · 4 take profit · 5 round-trip
  //   harvest · 6 pumped far above · 7 unfilled ladder cap · 8 OOR below · 9 OOR
  //   above (price-stable) · 10 low yield · 10b max hold (shadow) · 11 surge decay (OFF) · 12 toxic (OFF)
  // A PnL reading is "suspect" when the valuation flagged it, or when it reads
  // ≤ −90 % while the position still holds value (a mispriced tick).
  const pnlSuspect = (() => {
    if (pnl_pct_suspicious) return true;
    if (mispricedTick) {
      log("state_warn", `Suspect PnL for ${pos.pool_name || position_address}: ${currentPnlPct}% but position still has value — skipping PnL rules`);
      return true;
    }
    return false;
  })();
  const pctFmt = (v) => (v == null || !Number.isFinite(Number(v)) ? "?" : `${Number(v) >= 0 ? "+" : ""}${Number(v).toFixed(2)}%`);
  const activeBinN = active_bin != null ? Number(active_bin) : null;
  const upperBinN = upper_bin != null ? Number(upper_bin) : null;
  const lowerBinN = lower_bin != null ? Number(lower_bin) : null;
  const minutesOutOfRangeN = positionData.minutes_out_of_range != null
    ? Number(positionData.minutes_out_of_range)
    : (pos.out_of_range_since ? Math.floor((Date.now() - new Date(pos.out_of_range_since).getTime()) / 60000) : 0);

  // A profit grace pauses the stop-class rules below (young stop, first-entry probation, stop
  // loss) while profitGraceStopLossMode is "paused" (2026-10-17, operator). The first held-back
  // reading logs once per position and is kept as `grace_stop_paused` for the perf record;
  // the worst held-back reading is tracked. Nothing special at grace end: the next reading
  // applies the stops normally.
  const stopPaused = profitGrace && profitGraceStopLossMode(mgmtConfig) === "paused";
  const noteStopPaused = (rule, label, pnl, threshold) => {
    const v = Number(pnl);
    if (!Number.isFinite(v)) return;
    const rec = pos.grace_stop_paused;
    if (!rec) {
      pos.grace_stop_paused = { first_at: new Date().toISOString(), pnl_pct: v, rule, threshold_pct: Number(threshold), worst_pnl_pct: v, grace_remaining_min: Math.ceil(profitGraceMin) };
      save(state);
      log("state", `[GRACE_STOP_PAUSED] ${pos.pool_name || position_address}: ${label} ${v.toFixed(2)}% ≤ ${threshold}% not applied — profit grace, ${Math.ceil(profitGraceMin)} min left (profitGraceStopLossMode=paused)`);
    } else if (!(Number(rec.worst_pnl_pct) <= v)) {
      rec.worst_pnl_pct = v;
      save(state);
    }
  };

  // ── 1. Young-token stop (age-conditional, fires BEFORE plain stop-loss) ──
  // Tighter stop for positions whose base token was young at deploy. Uses the SAME
  // confirm-tick timer + gateExit TWAP wrapper as the plain stop, its own
  // young_stop_violated_since field so it can't collide with the −50 stop.
  // Unknown age → not young → never fires.
  if (!pnl_pct_suspicious && currentPnlPct != null && Number.isFinite(currentPnlPct)) {
    const youngStopPct = mgmtConfig.youngStopPct ?? DEFAULT_YOUNG_STOP_PCT;
    const youngStopMaxAgeHours = mgmtConfig.youngStopMaxAgeHours ?? DEFAULT_YOUNG_STOP_MAX_AGE_HOURS;
    const youngStopEnabled = !!mgmtConfig.youngStopEnabled;
    const ageAtDeploy = pos.token_age_hours_at_deploy;
    const decision = evaluateYoungStop(ageAtDeploy, currentPnlPct, {
      stopPct: youngStopPct,
      maxAgeHours: youngStopMaxAgeHours,
    });

    if (decision.wouldFire && stopPaused && youngStopEnabled) {
      // Held back by the profit grace: no confirmation timer runs inside it.
      noteStopPaused("young_stop", "young-token stop", currentPnlPct, youngStopPct);
      if (pos.young_stop_violated_since) { pos.young_stop_violated_since = null; save(state); }
    } else if (decision.wouldFire) {
      if (!pos.young_stop_violated_since) {
        // First violating tick — start the confirmation timer (mirrors stop-loss).
        pos.young_stop_violated_since = new Date().toISOString();
        save(state);
        log(
          "state",
          `Position ${position_address} young-token stop threshold violated (${currentPnlPct.toFixed(2)}% <= ${youngStopPct}%, token ${ageAtDeploy}h old at deploy). Waiting for confirmation.`
        );
      } else {
        const violatedDurationMs = Date.now() - new Date(pos.young_stop_violated_since).getTime();
        const minConfirmationMs = 15000; // 15 seconds — same as plain stop-loss
        if (violatedDurationMs >= minConfirmationMs) {
          const reason =
            `Young-token stop: PnL ${currentPnlPct.toFixed(2)}% <= ${youngStopPct}% ` +
            `(token ${ageAtDeploy}h old at deploy, confirmed over ${Math.round(violatedDurationMs / 1000)}s)`;
          if (youngStopEnabled) {
            const exit = gateExit({ action: "YOUNG_STOP", reason, rule: "young_stop" });
            if (exit) return exit;
          } else {
            // Shadow mode: log a would-close line, rate-limited to 1/hr per position.
            const lastLog = pos.young_stop_shadow_last_log_at ? new Date(pos.young_stop_shadow_last_log_at).getTime() : 0;
            if (Date.now() - lastLog >= YOUNG_STOP_SHADOW_LOG_INTERVAL_MS) {
              pos.young_stop_shadow_last_log_at = new Date().toISOString();
              save(state);
              log(
                "young_sl_shadow",
                `[YOUNG_SL_SHADOW] would-close ${pos.pool_name || position_address}: ` +
                  `pnl ${currentPnlPct.toFixed(2)}% <= ${youngStopPct}% (token ${ageAtDeploy}h old at deploy, ` +
                  `< ${youngStopMaxAgeHours}h) (live rules: holding)`
              );
            }
          }
        }
      }
    } else if (pos.young_stop_violated_since) {
      // Recovered above the young stop (or no longer eligible) — clear the timer.
      pos.young_stop_violated_since = null;
      save(state);
    }
  }

  // ── 1b. First-entry probation (first-entry-probation.js, 2026-10-17) ──────
  // A pool's first entry (no bot close there in the prior 12 h, stamped at deploy) is closed
  // at firstEntryProbationPct (−8) within firstEntryProbationMin (240) of deployed_at. Same
  // shape as the stop loss: trusted SOL-basis reading, gateExit (TWAP guard), urgent, the
  // poller's distinct-valuation streak confirms. shadow (default): the first would-fire logs
  // once and is kept as `first_entry_probation` for the perf record; nothing closes.
  // Re-entries, adopted rows and rebalance children carry no `first_entry: true`.
  if (!pnlSuspect && currentPnlPct != null && Number.isFinite(Number(currentPnlPct))) {
    const fe = evaluateFirstEntryProbation(pos, Number(currentPnlPct), mgmtConfig);
    if (fe?.wouldFire && stopPaused) {
      if (fe.mode === "enforce") noteStopPaused("probation_stop", "first-entry probation", fe.pnlPct, fe.pct);
    } else if (fe?.wouldFire) {
      const minutes = Math.round(fe.minutesSinceDeploy);
      if (!pos.first_entry_probation) {
        pos.first_entry_probation = {
          would_fire_at: new Date().toISOString(),
          pnl_pct: Math.round(fe.pnlPct * 100) / 100,
          minutes_since_deploy: minutes,
          organic_score: pos.organic_score != null && Number.isFinite(Number(pos.organic_score)) ? Number(pos.organic_score) : null,
          mode: fe.mode,
        };
        save(state);
        if (fe.mode === "shadow") {
          log("first_entry_probation_shadow", `[FIRST_ENTRY_PROBATION_SHADOW] would-close ${pos.pool_name || position_address}: pnl ${fe.pnlPct.toFixed(2)}% ≤ ${fe.pct}% at ${minutes} min (firstEntryProbationMode=shadow)`);
        } else {
          log("state", `[FIRST_ENTRY_PROBATION] ${pos.pool_name || position_address}: pnl ${fe.pnlPct.toFixed(2)}% ≤ ${fe.pct}% at ${minutes} min — closing (firstEntryProbationMode=enforce)`);
        }
      }
      if (fe.mode === "enforce") {
        const exit = gateExit({ action: "FIRST_ENTRY_PROBATION", rule: "probation_stop", reason: firstEntryProbationReason(fe) });
        if (exit) return exit;
      }
    }
  }

  // ── 2. Stop loss (immediate; confirmation is the poller's distinct-valuation
  // streak / the management cycle's direct act — the former 15 s timer only ever
  // competed with the index.js backstop, which fired first) ──────────────────
  if (!pnlSuspect && effectivePnlPct != null && mgmtConfig.stopLossPct != null && Number.isFinite(Number(mgmtConfig.stopLossPct)) && effectivePnlPct <= Number(mgmtConfig.stopLossPct)) {
    if (pos.stop_loss_violated_since) { pos.stop_loss_violated_since = null; save(state); }
    if (stopPaused) {
      noteStopPaused("stop_loss", "stop loss", effectivePnlPct, mgmtConfig.stopLossPct);
    } else {
      const exit = gateExit({
        action: "STOP_LOSS",
        rule: "stop_loss",
        reason: `Stop loss: effective PnL ${effectivePnlPct.toFixed(2)}% <= ${mgmtConfig.stopLossPct}%`,
      });
      if (exit) return exit;
    }
  } else if (pos.stop_loss_violated_since) {
    pos.stop_loss_violated_since = null;
    save(state);
  }

  // ── 2b. Grace backstop stop (grace-backstop.js, 2026-12-18) ───────────
  // Only while the profit grace holds the stops back (stopPaused: grace active AND
  // profitGraceStopLossMode=paused). Reads the stop loss's own figure (effectivePnlPct, not
  // suspect) and, in addition, needs no pending capital re-base (a straddle's pending_flow does
  // NOT block it — the plain stop has no such condition either). At or under the threshold in
  // force (graceBackstopStopPct −20, never tighter than stopLossPct): enforce →
  // GRACE_BACKSTOP_STOP through gateExit (TWAP guard), urgent, confirm_ticks null (the poller's
  // distinct-valuation streak confirms, as for the stop loss); shadow → one would-close line per
  // grace + `grace_backstop` (one record per grace); off → nothing.
  if (stopPaused) {
    const gb = graceBackstopConfig(mgmtConfig);
    const gbPct = effectiveGraceBackstopPct(gb.pct, mgmtConfig.stopLossPct);
    const gbReady = gb.mode !== "off" && !pnlSuspect && effectivePnlPct != null && Number.isFinite(Number(effectivePnlPct)) &&
      !pos.capital_rebase_pending;
    if (gbReady && Number(effectivePnlPct) <= gbPct) {
      const v = Number(effectivePnlPct);
      const win = graceWindow(pos, mgmtConfig, nowMs);
      const graceStartedAt = win && Number.isFinite(win.start_ms) ? new Date(win.start_ms).toISOString() : null;
      const hit = noteGraceBackstopHit(pos.grace_backstop, { pnlPct: v, pct: gbPct, mode: gb.mode, graceKind: win?.kind ?? null, graceStartedAt, remainingMin: profitGraceMin, nowIso: new Date(nowMs).toISOString() });
      if (hit.first) pos.grace_backstop = hit.rec;
      if (hit.changed) save(state);
      if (gb.mode === "shadow") {
        if (hit.first) log("grace_backstop_shadow", graceBackstopShadowLine(pos.pool_name || position_address, v, gbPct, profitGraceMin));
      } else {
        const exit = gateExit({ action: "GRACE_BACKSTOP_STOP", rule: "grace_backstop", reason: graceBackstopReason(v, gbPct, profitGraceMin) });
        if (exit) {
          pos.grace_backstop.last_signal_at = new Date(nowMs).toISOString(); // the last reading the evaluator returned the exit on (confirmed or not)
          save(state);
          return exit;
        }
      }
    } else if (gbReady && noteGraceBackstopAbove(pos.grace_backstop)) {
      save(state);
    }
  }

  // ── 3. Trailing TP ────────────────────────────────────────────────────
  if (!rangeHarvest && !profitGrace && !pnl_pct_suspicious && pos.trailing_active && !graceRebasePending) {
    const trailing = evaluateTrailingTakeProfit(pos.peak_pnl_pct, currentPnlPct, {
      dropPct: trailingParams.dropPct,
      minPnlPct: mgmtConfig.trailingMinPnlPct,
      overshootPct: mgmtConfig.trailingOvershootPct,
    });
    if (trailing) {
      const exit = gateExit(trailing);
      if (exit) return exit;
    }
  }

  // ── 4. Take profit (fixed target; same profit-rule guards as trailing) ─────
  if (!rangeHarvest && !profitGrace && !pnlSuspect && effectivePnlPct != null && mgmtConfig.takeProfitPct != null && !graceRebasePending && Number.isFinite(Number(mgmtConfig.takeProfitPct)) && effectivePnlPct >= Number(mgmtConfig.takeProfitPct)) {
    const exit = gateExit({
      action: "TAKE_PROFIT",
      rule: "take_profit",
      reason: `take profit: effective pnl ${pctFmt(effectivePnlPct)} >= target ${pctFmt(mgmtConfig.takeProfitPct)}`,
    });
    if (exit) return exit;
  }

  // ── 5. Round-trip harvest (above-range, all-SOL, frozen pnl) ──────────
  // Shadow-first: default OFF logs a would-harvest line and changes nothing. Placed
  // AFTER stop-loss/trailing (downside protection always wins) and BEFORE the
  // OOR block, whose above-range half deliberately does not run here.
  if (!pnl_pct_suspicious) {
    const rt = evaluateRoundTripHarvest(pos, currentPnlPct, mgmtConfig, active_bin, upper_bin);
    if (rt.harvest && (profitGrace || graceRebasePending)) {
      // Operator grace: the harvest is provably free, but the operator asked for no
      // profit-taking in the first minutes; it re-evaluates every tick after the grace.
    } else if (rt.harvest) {
      if (mgmtConfig.roundTripHarvestEnabled) {
        const exit = gateExit({
          action: "ROUND_TRIP_HARVEST",
          rule: "round_trip",
          reason: rt.reason,
          needs_confirmation: true,
        });
        if (exit) return exit;
      } else {
        const lastLog = pos.roundtrip_shadow_last_log_at
          ? new Date(pos.roundtrip_shadow_last_log_at).getTime()
          : 0;
        if (Date.now() - lastLog >= ROUNDTRIP_SHADOW_LOG_INTERVAL_MS) {
          pos.roundtrip_shadow_last_log_at = new Date().toISOString();
          save(state);
          log(
            "roundtrip_shadow",
            `[ROUNDTRIP_SHADOW] would-harvest ${pos.pool_name || position_address}: ${rt.reason} (live rules: holding)`
          );
        }
      }
    }
  }

  // An operator ladder inside its adoption grace is left alone above its range
  // (DUST-SOL 2026-10-03: a 2 SOL operator ladder was closed at 0.00 % 2m50s after
  // adoption by the unfilled cap, 28 bins above; the operator re-opened it 20 s later
  // to rebalance it — their usual move on a breakout). Above the range the position is
  // all SOL, so waiting has no downside; these caps exist to free the BOT's capital.
  const aboveCapsPaused = adoptedProfitGraceRemainingMin(pos, mgmtConfig) > 0;
  // ── 6. Pumped far above the range (generic bin cap) ────────────────────────
  // "above" is the family keyword here; deliberately no "below" anywhere.
  if (!aboveCapsPaused && activeBinN != null && upperBinN != null && mgmtConfig.outOfRangeBinsToClose != null && activeBinN > upperBinN + Number(mgmtConfig.outOfRangeBinsToClose)) {
    const exit = gateExit({
      action: "PUMPED_ABOVE",
      rule: "pumped_above",
      reason: `pumped far above range: active bin ${activeBinN} is ${activeBinN - upperBinN} bins past upper ${upperBinN} (trigger ${mgmtConfig.outOfRangeBinsToClose})`,
      oor_direction: "above",
    });
    if (exit) return exit;
  }
  // ── 7. Unfilled-ladder cap (2026-09-25): a SOL ladder the price never entered
  // is dead capital — free it at a tighter distance while pnl is still ~0. The
  // round-trip harvest (pnl ≥ 1 %, frozen) is evaluated first, so a filled and
  // unwound ladder is never mis-labelled as unfilled here. ─────────────────────
  {
    const unfilledBins = mgmtConfig.outOfRangeBinsToCloseUnfilled;
    const maxPnl = Number(mgmtConfig.unfilledMaxPnlPct ?? 1.0);
    const pnlN = currentPnlPct != null ? Number(currentPnlPct) : null;
    if (
      !aboveCapsPaused &&
      unfilledBins != null && Number(unfilledBins) > 0 &&
      activeBinN != null && upperBinN != null &&
      activeBinN > upperBinN + Number(unfilledBins) &&
      pnlN != null && Number.isFinite(pnlN) && pnlN < maxPnl
    ) {
      const exit = gateExit({
        action: "UNFILLED_ABOVE",
        rule: "unfilled_above",
        reason: `pumped above range with an unfilled ladder: active bin ${activeBinN} is ${activeBinN - upperBinN} bins past upper ${upperBinN} (trigger ${unfilledBins}, pnl ${pnlN.toFixed(2)}% < ${maxPnl}%)`,
        oor_direction: "above",
        unfilled: true,
      });
      if (exit) return exit;
    }
  }

  // ── 8. Out of range below too long ────────────────────────────────────
  if (pos.out_of_range_since) {
    const minutesOOR = Math.floor((Date.now() - new Date(pos.out_of_range_since).getTime()) / 60000);
    const activeBin = active_bin != null ? Number(active_bin) : null;
    const lowerBin = lower_bin != null ? Number(lower_bin) : null;
    const upperBin = upper_bin != null ? Number(upper_bin) : null;

    let isBelowRange = false;
    if (activeBin != null && lowerBin != null && activeBin < lowerBin) {
      isBelowRange = true;
    }

    if (isBelowRange) {
      // null = OOR-below auto-close explicitly disabled (resolved by config.js).
      const limitBelow = mgmtConfig.outOfRangeWaitMinutesBelow;
      if (limitBelow != null && limitBelow > 0 && minutesOOR >= limitBelow) {
        const exit = gateExit({
          action: "OUT_OF_RANGE",
          reason: `Out of range below for ${minutesOOR}m (limit: ${limitBelow}m)`,
        });
        if (exit) return exit;
      }
    }
    // ── 9. OOR above too long — gated on price stability so an active pump is
    // never sold into; "not stable yet" simply lets the later rules run. ────────
    if (activeBin != null && upperBin != null && activeBin > upperBin) {
      const limitAbove = mgmtConfig.outOfRangeWaitMinutesAbove;
      if (limitAbove != null && limitAbove > 0 && minutesOutOfRangeN >= limitAbove) {
        if (isOorAbovePriceStable(position_address, activeBin, mgmtConfig.oorAboveStableTicks ?? 2)) {
          const exit = gateExit({
            action: "OUT_OF_RANGE_ABOVE",
            rule: "oor_above",
            reason: `OOR (above): ${minutesOutOfRangeN}m out of range >= limit ${limitAbove}m, ${activeBin - upperBin} bins past upper ${upperBin}`,
            oor_direction: "above",
          });
          if (exit) return exit;
        }
      }
    }
  }

  // ── 10. Low yield (only after position has had time to accumulate fees) ─
  const { age_minutes, fresh_snapshots } = positionData;
  const minAgeForYieldCheck = mgmtConfig.minAgeBeforeYieldCheck ?? 60;

  // Guard A (adoption grace): an orphan we just adopted has real on-chain age but
  // ZERO tracked fee history, so the on-chain `age_minutes` gate above is already
  // satisfied while its fee/TVL still reads 0 from missing data — that combination
  // insta-closed CRED-SOL on cycle #1 (2026-07-18). Suppress the low-yield exit for
  // adoptGraceMinutes measured from `adopted_at` (real adoption time, not the
  // backdated deploy time) so it can accumulate live data first.
  const graceMin = lowYieldAdoptGraceMinutes(mgmtConfig);
  const inAdoptGrace = lowYieldWaitsAfterAdoption(pos, mgmtConfig);

  // Guard B (history floor): a fee/TVL of ~0 with too few of THIS position's own
  // snapshots is "missing data," not measured decay — never fire low-yield on it.
  // Applies to every position (a fresh normal deploy is covered by the age gate;
  // this additionally covers adopted rows and any thin-history case). Only enforced
  // when the caller supplies a count; unset (null) leaves legacy behavior intact.
  const minSnaps = mgmtConfig.poolHealthMinSnapshots ?? 3;
  const insufficientHistory = fresh_snapshots != null && fresh_snapshots < minSnaps;

  // Guards (2026-11-27, low-yield-guard.js). Meteora's per-position feePerTvl24h, refetched
  // right after our own fee claim, has read 0.00 % for a few cycles (Snowball-SOL FYu6yYB6:
  // 22.5 % at 19:18:01 WIB, claim 19:18:08, 0.00 % from 19:18:15, closed 19:18:44 at −4.1 %).
  // C: claim quiet period — no low-yield exit within lowYieldClaimQuietMinutes of the later of
  //    last_claim_at and own_fee_reset_at. D: persistence — the low reading must stand
  //    lowYieldPersistMinutes (pos.low_yield_streak). E: verification — ≥ 2 distinct Meteora
  //    fetches (when D is on) AND the position's own on-chain fee accrual over
  //    ≥ lowYieldVerifyMinutes is under the minimum too. Fail closed. 0 = off for each.
  const yieldReading = fee_per_tvl_24h != null && Number.isFinite(Number(fee_per_tvl_24h)) ? Number(fee_per_tvl_24h) : null;
  const yieldMin = mgmtConfig.minFeePerTvl24h != null ? Number(mgmtConfig.minFeePerTvl24h) : null;
  const pairLabel = pos.pool_name || "?";
  if (yieldReading != null && yieldMin != null && yieldReading >= yieldMin && pos.low_yield_streak) {
    // A reading at or above the minimum ends the streak; a null reading neither counts nor clears.
    pos.low_yield_streak = null;
    save(state);
  }

  if (
    fee_per_tvl_24h != null &&
    mgmtConfig.minFeePerTvl24h != null &&
    fee_per_tvl_24h < mgmtConfig.minFeePerTvl24h &&
    (age_minutes == null || age_minutes >= minAgeForYieldCheck)
  ) {
    const { quietMin, persistMin, verifyMin } = lowYieldGuardConfig(mgmtConfig);
    const quietStamps = [pos.last_claim_at, pos.own_fee_reset_at];
    const claimAgoMin = claimQuietMinutesAgo(quietStamps, quietMin, nowMs);
    if (inAdoptGrace || insufficientHistory) {
      log(
        "state",
        `Low-yield exit suppressed for ${position_address.slice(0, 8)} (${fee_per_tvl_24h.toFixed(2)}% < ${mgmtConfig.minFeePerTvl24h}%): ` +
          (inAdoptGrace
            ? `adoption grace (${Math.floor((Date.now() - new Date(pos.adopted_at).getTime()) / 60000)}m/${graceMin}m)`
            : `thin history (${fresh_snapshots}/${minSnaps} snapshots)`),
      );
    } else if (claimAgoMin != null) {
      const quietKey = `${pos.last_claim_at ?? ""}|${pos.own_fee_reset_at ?? ""}`;
      if (pos.low_yield_quiet_logged_claim_at !== quietKey) {
        pos.low_yield_quiet_logged_claim_at = quietKey;
        save(state);
        log(
          "state",
          `Low-yield exit suppressed for ${position_address.slice(0, 8)} (${pairLabel}): fee/TVL ${fee_per_tvl_24h.toFixed(2)}% < ${mgmtConfig.minFeePerTvl24h}% ` +
            `read ${claimAgoMin.toFixed(1)} min after a fee claim — waiting ${quietMin} min (lowYieldClaimQuietMinutes)`,
        );
      }
    } else {
      const adv = advanceLowYieldStreak(pos.low_yield_streak, {
        reading: yieldReading, nowMs, persistMin, fetchedAt: positionData.fee_per_tvl_24h_fetched_at ?? null,
      });
      pos.low_yield_streak = adv.streak;
      save(state);
      if (adv.started && persistMin > 0) {
        log(
          "state",
          `Low-yield reading for ${position_address.slice(0, 8)} (${pairLabel}): fee/TVL ${fee_per_tvl_24h.toFixed(2)}% < ${mgmtConfig.minFeePerTvl24h}% ` +
            `— closes if it stands for ${persistMin} min (lowYieldPersistMinutes)`,
        );
      }
      if (adv.persisted) {
        const v = verifyLowYield({
          streak: adv.streak, row: positionData, ring: pos.own_fee_samples,
          minPct: Number(mgmtConfig.minFeePerTvl24h), persistMin, verifyMin, nowMs,
          capitalSol: pos.amount_sol,
          // pnl_management_ready === false already returned at the top of the evaluator.
          valuationReady: !pnl_pct_suspicious && !pos.capital_rebase_pending && !positionData.flow_pending && pendingFlowFor(pos) == null,
        });
        if (v.verified) {
          const exit = gateExit({
            action: "LOW_YIELD",
            reason: `Low yield: fee/TVL ${fee_per_tvl_24h.toFixed(2)}% < min ${mgmtConfig.minFeePerTvl24h}% (age: ${age_minutes ?? "?"}m)` +
              lowYieldProofSuffix(v, { persistMin, verifyMin }),
          });
          if (exit) return exit;
        } else {
          // Not closing; the streak is KEPT so the exit fires once verification passes.
          const nowIso = new Date(nowMs).toISOString();
          const prevU = pos.low_yield_unverified || null;
          pos.low_yield_unverified = {
            first_at: prevU?.first_at ?? nowIso,
            last_at: nowIso,
            count: (Number(prevU?.count) || 0) + 1,
            cause: v.causeKey === "own_rate" ? "own_rate" : v.cause,
            meteora_pct: yieldReading,
            own_pct: v.ownPct != null ? Math.round(v.ownPct * 100) / 100 : null,
            window_min: v.windowMin != null ? Math.floor(v.windowMin) : null,
          };
          const logged = adv.streak.unverified_causes || [];
          if (!logged.includes(v.causeKey)) {
            pos.low_yield_streak = { ...adv.streak, unverified_causes: [...logged, v.causeKey] };
            log("state", lowYieldUnverifiedLine({
              pair: pairLabel, address: position_address, reading: yieldReading,
              minPct: mgmtConfig.minFeePerTvl24h, standingMin: adv.standingMin, v,
            }));
          }
          save(state);
        }
      }
    }
  }

  // ── 10b. Max hold (max-hold.js, 2026-11-07, SHADOW by default) ──────────
  // A bot position held maxHoldMinutes (age from deployed_at) closes. Not on HOLD (the
  // evaluator does not run), inside a profit grace, above its range (all SOL), with a pending
  // flow / capital re-base or on an untrusted reading. shadow: the first would-fire logs once
  // and is kept as `max_hold_shadow` (-> perf record); nothing closes. Operator positions are
  // log-only even in enforce unless maxHoldAppliesToAdopted. Not urgent; confirmation is the
  // poller's distinct-valuation streak (confirm_ticks null).
  {
    const mh = evaluateMaxHold(pos, Date.now(), mgmtConfig, {
      pnl_pct: currentPnlPct,
      pnl_pct_suspicious: pnlSuspect,
      pnl_management_ready: positionData.pnl_management_ready,
      active_bin: activeBinN,
      upper_bin: upperBinN,
      graceRemainingMin: profitGraceMin,
      pendingFlow: pendingFlowFor(pos) != null,
    });
    if (mh) {
      if (!pos.max_hold_shadow) {
        pos.max_hold_shadow = maxHoldShadowRecord(mh);
        save(state);
        if (mh.enforce) log("state", `[MAX_HOLD] ${pos.pool_name || position_address}: ${Math.round(mh.minutesHeld)} min ≥ ${mh.capMin} cap at pnl ${pctFmt(mh.pnlPct)} — closing (maxHoldMode=enforce)`);
        else log("max_hold_shadow", maxHoldShadowLine(pos.pool_name || position_address, mh));
      }
      if (mh.enforce) {
        const exit = gateExit({ action: mh.action, rule: mh.rule, family: mh.family, urgent: false, reason: mh.reason });
        if (exit) return exit;
      }
    }
  }

  // ── 11. Dynamic fee surge decay (OFF in prod) ─────────────────────────
  // Rotates capital if dynamic fee or fee/TVL collapses >=50% from peak after >=15m with pnl >= 0
  if (!pnl_pct_suspicious) {
    const surgeDecision = evaluateSurgeDecay(pos, positionData, {
      thresholdPct: mgmtConfig.surgeDecayThresholdPct,
      minAgeMinutes: mgmtConfig.surgeDecayMinAgeMinutes,
    });
    if (surgeDecision.wouldFire) {
      if (mgmtConfig.surgeDecayExitEnabled) {
        const exit = gateExit({ action: "SURGE_DECAY", reason: surgeDecision.reason, rule: "surge_decay" });
        if (exit) return exit;
      } else {
        const lastLog = pos.surge_shadow_last_log_at ? new Date(pos.surge_shadow_last_log_at).getTime() : 0;
        if (Date.now() - lastLog >= SURGE_SHADOW_LOG_INTERVAL_MS) {
          pos.surge_shadow_last_log_at = new Date().toISOString();
          save(state);
          log(
            "surge_shadow",
            `[SURGE_SHADOW] would-rotate ${pos.pool_name || position_address}: ${surgeDecision.reason} (surgeDecayExitEnabled=false — holding)`
          );
        }
      }
    }
  }

  // ── 12. Toxic inventory conversion (OFF in prod) ──────────────────────
  // Emergency exit if position converts >=85% into Token X within <=20m with low fee yield (<1.5%)
  if (!pnl_pct_suspicious) {
    const toxicDecision = evaluateToxicConversion(pos, positionData, {
      thresholdPct: mgmtConfig.toxicConversionThresholdPct,
      maxAgeMinutes: mgmtConfig.toxicConversionMaxAgeMinutes,
      maxFeeYieldPct: mgmtConfig.toxicConversionMaxFeeYieldPct,
    });
    if (toxicDecision.wouldFire) {
      if (mgmtConfig.toxicConversionEnabled !== false) {
        const exit = gateExit({ action: "TOXIC_CONVERSION", reason: toxicDecision.reason, rule: "toxic_conversion" });
        if (exit) return exit;
      }
    }
  }

  return null;
}

// ─── Briefing Tracking ─────────────────────────────────────────

/**
 * Get the date (YYYY-MM-DD UTC) when the last briefing was sent.
 */
export function getLastBriefingDate() {
  const state = load();
  return state._lastBriefingDate || null;
}

/**
 * Record that the briefing was sent today.
 */
export function setLastBriefingDate() {
  const state = load();
  state._lastBriefingDate = new Date().toISOString().slice(0, 10); // YYYY-MM-DD UTC
  save(state);
}

/**
 * Reconcile local state with actual on-chain positions.
 * Marks any local open positions as closed if they are not in the on-chain list.
 */
const SYNC_GRACE_MS = 5 * 60_000; // don't auto-close positions deployed < 5 min ago

export function syncOpenPositions(active_addresses, { authoritative = false } = {}) {
  // Fast PnL reads are address-scoped and can be partial during RPC failover,
  // indexing lag, or a provider 429. Treating that partial list as authoritative
  // auto-closed real positions and fed them into orphan adoption, which is how
  // valid bot deployments became MANUAL. The owner-wide reconciliation path is
  // the authoritative closer; callers must opt in explicitly.
  if (!authoritative) return 0;
  const state = load();
  const activeSet = new Set(active_addresses);
  let changed = false;

  for (const posId in state.positions) {
    // Raw read: iterating every row must not mark the closed ones for persistence (posAt).
    const pos = rawPos(state, posId);
    if (pos.closed || activeSet.has(posId)) continue;
    touchPosition(posId); // an open row (always diffed); marked anyway

    // Grace period: newly deployed positions may not be indexed yet
    const deployedAt = pos.deployed_at ? new Date(pos.deployed_at).getTime() : 0;
    if (Date.now() - deployedAt < SYNC_GRACE_MS) {
      log("state", `Position ${posId} not on-chain yet — within grace period, skipping auto-close`);
      continue;
    }

    pos.closed = true; markOpenPoolsDirty();
    clearAvgCostBasis(pos); // the cost basis ends with the position (summary kept for the record)
  clearHandsOff(pos); // the operator's hands-off ends with the position
  clearFlowGuard(pos); // the operator-armed flow guard ends with the position (summary kept for the record)
  clearCloseInProgress(pos); // half-finished close (close-resume.js): done
    pos.closed_at = new Date().toISOString();
    pos.notes.push(`Auto-closed during state sync (not found on-chain)`);
    pos.external_close_pending = true;
    pos.external_close_source = "onchain_reconciliation";
    changed = true;
    log("state", `Position ${posId} auto-closed (missing from on-chain data)`);
  }

  if (changed) save(state);
  return changed;
}

/**
 * Close one state row after an owner-discovery omission has been confirmed by
 * a direct position-account liveness check. Discovery can be partial, so the
 * caller must perform that direct check before invoking this helper.
 */
/**
 * A rebalance/straddle closed the on-chain account (step 1) but the re-deploy did not
 * happen. Mark the row closed and leave it to the external-close reconciliation to
 * fetch the realized figures from Meteora's closed-position endpoint (that path also
 * writes the performance record).
 */
export function markPositionClosedAfterFailedRebalance(position_address, reason = "rebalance aborted after close") {
  if (!position_address) return false;
  const state = load();
  const pos = posAt(state, position_address);
  if (!pos || pos.closed) return false;
  pos.closed = true; markOpenPoolsDirty();
  clearAvgCostBasis(pos); // the cost basis ends with the position (summary kept for the record)
  clearHandsOff(pos); // the operator's hands-off ends with the position
  clearFlowGuard(pos); // the operator-armed flow guard ends with the position (summary kept for the record)
  clearCloseInProgress(pos); // half-finished close (close-resume.js): done
  pos.closed_at = new Date().toISOString();
  pos.tvl_floor_exit = null;
  pos.hold_thin_limit = null;
  if (pos.hold_thin_limit_exempt != null) clearHoldThinLimitExempt(pos);
  resetHoldTakeProfit(pos); // streak + HOLD-override stamp end with the position (summary kept for the record)
  pos.close_reason = reason;
  pos.notes = Array.isArray(pos.notes) ? pos.notes : [];
  pos.notes.push(reason);
  pos.external_close_pending = true;
  pos.external_close_source = "rebalance_aborted";
  save(state);
  log("state", `Position ${position_address} marked closed: ${reason}`);
  return true;
}

export function markPositionClosedByReconciliation(position_address, {
  minAgeMinutes = 5,
  note = "Auto-closed during state reconciliation (not found on-chain)",
} = {}) {
  if (!position_address) return false;
  const state = load();
  const pos = posAt(state, position_address);
  if (!pos || pos.closed) return false;
  const deployedAt = pos.deployed_at ? new Date(pos.deployed_at).getTime() : 0;
  if (Number.isFinite(deployedAt) && Date.now() - deployedAt < Math.max(0, Number(minAgeMinutes)) * 60_000) {
    return false;
  }
  pos.closed = true; markOpenPoolsDirty();
  clearAvgCostBasis(pos); // the cost basis ends with the position (summary kept for the record)
  clearHandsOff(pos); // the operator's hands-off ends with the position
  clearFlowGuard(pos); // the operator-armed flow guard ends with the position (summary kept for the record)
  clearCloseInProgress(pos); // half-finished close (close-resume.js): done
  pos.closed_at = new Date().toISOString();
  pos.tvl_floor_exit = null;
  pos.hold_thin_limit = null;
  if (pos.hold_thin_limit_exempt != null) clearHoldThinLimitExempt(pos);
  resetHoldTakeProfit(pos); // streak + HOLD-override stamp end with the position (summary kept for the record)
  pos.close_reason = note;
  pos.notes = Array.isArray(pos.notes) ? pos.notes : [];
  pos.notes.push(note);
  pos.external_close_pending = true;
  pos.external_close_source = "onchain_reconciliation";
  save(state);
  log("state", `Position ${position_address} auto-closed by confirmed reconciliation`);
  return true;
}

/**
 * Finalize a reconciliation close with realized values fetched from Meteora's
 * closed-position endpoint. This also handles rows that were already marked
 * closed by an earlier reconciliation pass but had no performance record.
 */
export function recordReconciledClose(position_address, {
  closedAt = null,
  exitPnlPct = null,
  exitPnlValue = null,
  feesValue = null,
  feesTrueUsd = null,
  feesSol = null,
  source = "closed_api_reconciliation",
  note = "Realized close PnL recovered from Meteora closed-position data",
} = {}) {
  if (!position_address) return false;
  const state = load();
  const pos = posAt(state, position_address);
  if (!pos) return false;

  const closedAtMs = closedAt ? new Date(closedAt).getTime() : NaN;
  pos.closed = true; markOpenPoolsDirty();
  clearAvgCostBasis(pos); // the cost basis ends with the position (summary kept for the record)
  clearHandsOff(pos); // the operator's hands-off ends with the position
  clearFlowGuard(pos); // the operator-armed flow guard ends with the position (summary kept for the record)
  clearCloseInProgress(pos); // half-finished close (close-resume.js): done
  if (!pos.close_reason && note) pos.close_reason = note;
  if (Number.isFinite(closedAtMs)) pos.closed_at = new Date(closedAtMs).toISOString();
  else if (!pos.closed_at) pos.closed_at = new Date().toISOString();
  if (Number.isFinite(Number(exitPnlPct))) pos.exit_pnl_pct = Number(exitPnlPct);
  if (Number.isFinite(Number(exitPnlValue))) pos.exit_pnl_usd = Number(exitPnlValue);
  if (Number.isFinite(Number(feesValue))) pos.total_fees_claimed_usd = Number(feesValue);
  if (Number.isFinite(Number(feesTrueUsd))) pos.total_fees_claimed_true_usd = Number(feesTrueUsd);
  if (Number.isFinite(Number(feesSol))) pos.total_fees_claimed_sol = Number(feesSol);
  pos.external_close_pending = false;
  pos.external_close_source = source;
  pos.notes = Array.isArray(pos.notes) ? pos.notes : [];
  if (note && !pos.notes.includes(note)) pos.notes.push(note);
  save(state);
  log("state", `Position ${position_address} reconciliation close finalized from Meteora closed PnL`);
  return true;
}

export function updateClosedPositionPnL(position_address, exit_pnl_pct, exit_pnl_usd, fees_earned_usd, exit_pnl_sol = null, exit_pnl_true_usd = null) {
  const state = load();
  const pos = posAt(state, position_address);
  if (!pos) return;
  pos.exit_pnl_pct = Number(exit_pnl_pct);
  pos.exit_pnl_usd = Number(exit_pnl_true_usd ?? exit_pnl_usd);
  if (exit_pnl_sol != null && Number.isFinite(Number(exit_pnl_sol))) {
    pos.exit_pnl_sol = Number(exit_pnl_sol);
  }
  if (exit_pnl_true_usd != null && Number.isFinite(Number(exit_pnl_true_usd))) {
    pos.exit_pnl_true_usd = Number(exit_pnl_true_usd);
  }
  if (fees_earned_usd !== undefined && fees_earned_usd !== null && !isNaN(fees_earned_usd)) {
    pos.total_fees_claimed_usd = Number(fees_earned_usd);
  }
  save(state);
  log("state", `Position ${position_address} updated PnL: pct=${exit_pnl_pct}%, usd=$${pos.exit_pnl_usd}, fees=$${fees_earned_usd}`);
}

export function getBaselineState() {
  const state = load();
  return state.baseline || { total_deposited: 0, last_signature: null, deposits: [] };
}

export function saveBaselineState(baseline) {
  const state = load();
  state.baseline = baseline;
  save(state);
}

/**
 * Screening starvation tracker — consecutive empty screening cycles (zero
 * candidates reaching the LLM) + when the cycle-based relaxer last stepped.
 * Persisted as a state_meta singleton so
 * the counter survives restarts and the cooldown is honored across processes.
 */
export function getScreeningStarvation() {
  const state = load();
  return state._screeningStarvation || {
    emptyCycles: 0,
    lastRelaxedAt: null,
  };
}

export function saveScreeningStarvation(next) {
  const state = load();
  state._screeningStarvation = next;
  save(state);
}

// ── Deferred exit swaps ───────────────────────────────────────────────────────
// When the exit-swap price-impact guard refuses a post-close sale it hands the
// balance to the dust sweeper ("re-quotes on later passes"). But the sweeper skips
// any mint belonging to an OPEN position, so if the agent re-enters that pool
// before the sweeper gets there, the remainder is stranded until the new position
// closes — observed 2026-07-27: CATE closed 19:14 leaving $11.50 guarded at 6.6%
// impact, re-deployed 19:21, remainder unsellable.
//
// This records exactly which mints the GUARD deferred, so the sweeper can make a
// narrow exception for those without broadening its skip in general. That matters:
// a wallet balance for an open-position mint is normally claimed-fee residue.
// Only guard-deferred balances get the exception.
export function getDeferredExitSwaps() {
  const state = load();
  const v = state._deferredExitSwaps;
  return v && typeof v === "object" && !Array.isArray(v) ? v : {};
}

export function recordDeferredExitSwap(mint, info = {}) {
  if (!mint) return false;
  const state = load();
  if (!state._deferredExitSwaps || typeof state._deferredExitSwaps !== "object" || Array.isArray(state._deferredExitSwaps)) {
    state._deferredExitSwaps = {};
  }
  state._deferredExitSwaps[mint] = {
    at: new Date().toISOString(),
    usd: Number.isFinite(info.usd) ? Number(info.usd) : null,
    impact_pct: Number.isFinite(info.impact_pct) ? Number(info.impact_pct) : null,
    label: typeof info.label === "string" ? info.label.slice(0, 40) : null,
  };
  save(state);
  return true;
}

export function clearDeferredExitSwap(mint) {
  if (!mint) return false;
  const state = load();
  const map = state._deferredExitSwaps;
  if (!map || typeof map !== "object" || !(mint in map)) return false;
  delete map[mint];
  save(state);
  return true;
}

/**
 * Run on-chain state reconciliation.
 * - Auto-closes phantom positions (open in state, missing on-chain)
 * - Alerts on orphaned positions (active on-chain, untracked/closed in state)
 * - Alerts on PnL discrepancies > 5.0%
 * `deps` (tests only) replaces { getMyPositions, isPositionAccountLive, sendTelegramMessage }.
 */
export async function reconcileStateWithChain({ minAgeMinutes = 5, deps = null } = {}) {
  await ensureStateInitialized();
  log("state", "Starting on-chain state reconciliation check");
  const getMyPositions = deps?.getMyPositions ?? (await import("./tools/dlmm.js")).getMyPositions;
  const isPositionAccountLive = deps?.isPositionAccountLive ?? (await import("./tools/pnl.js")).isPositionAccountLive;
  const sendTelegramMessage = deps?.sendTelegramMessage ?? (await import("./telegram.js")).sendMessage;

  // Reconciliation must use the owner-wide discovery path. The default fast
  // PnL path intentionally reads only addresses already tracked in state to
  // control RPC usage; using it here would make this orphan-healing backstop
  // blind to exactly the untracked positions it is meant to adopt.
  const liveResult = await getMyPositions({
    force: true,
    silent: true,
    discovery: true,
    persist: false,
  }).catch(() => null);
  if (!liveResult) {
    log("state_error", "Failed to fetch live positions for reconciliation");
    recordError("state_corruption", "Failed to fetch live positions for reconciliation");
    return;
  }

  const state = load();
  const onChainPositions = liveResult.positions || [];
  const onChainSet = new Set(onChainPositions.map(p => p.position));
  let changed = false;
  const now = Date.now();
  const mutated = new Set(); // rows changed below: marked again right before the save (the loops cross awaits)

  // 1. Detect Phantom Positions (open in state.json but missing on-chain)
  for (const posId in state.positions) {
    // Raw read: iterating every row must not mark the closed ones for persistence (posAt).
    const seen = rawPos(state, posId);
    if (!seen || seen.closed || onChainSet.has(posId)) continue;

    // The discovery result may be a cached/partial owner snapshot. Confirm the
    // account directly before changing a tracked row; a live account means the
    // snapshot was incomplete, while an unavailable check is not evidence of a
    // close. Both cases leave the row open for the next reconciliation.
    const stillLive = await isPositionAccountLive(posId);
    if (stillLive !== false) {
      log("state", `[RECONCILIATION] leaving ${posId} open: discovery omitted it but direct account check is ${stillLive === true ? "live" : "unavailable"}`);
      continue;
    }
    // Re-read through the store AFTER the await (2026-12-01): a normal close (or anything else)
    // may have closed this row while the liveness check ran. Such a row is left exactly as that
    // close wrote it — no second note, no external_close_pending, no new closed_at.
    const pos = rawPos(load(), posId);
    if (!pos || pos.closed) {
      log("state", `[RECONCILIATION] ${posId} was closed while its account was being checked — left as the close wrote it`);
      continue;
    }

    // Grace period check (5 minutes) to avoid race conditions during deploy
    const deployedAt = pos.deployed_at ? new Date(pos.deployed_at).getTime() : 0;
    if (now - deployedAt < 5 * 60 * 1000) {
      continue;
    }

    // Auto-heal local state
    touchPosition(posId); // at the moment of mutation
    mutated.add(posId);
    pos.closed = true; markOpenPoolsDirty();
    clearAvgCostBasis(pos); // the cost basis ends with the position (summary kept for the record)
  clearHandsOff(pos); // the operator's hands-off ends with the position
  clearFlowGuard(pos); // the operator-armed flow guard ends with the position (summary kept for the record)
  clearCloseInProgress(pos); // half-finished close (close-resume.js): done
    pos.closed_at = new Date().toISOString();
    pos.notes.push("Auto-closed during state reconciliation (not found on-chain)");
    pos.external_close_pending = true;
    pos.external_close_source = "onchain_reconciliation";
    changed = true;
    log("state", `Reconciliation: Auto-closed phantom position ${posId}`);

    await sendTelegramMessage(
      `⚠️ <b>Position gone on-chain</b>\n${escTg(pos.pool_name || pos.pool)} (<code>${escTg(String(posId).slice(0, 8))}…</code>) was open in the bot's records but is not on-chain any more — marked closed.`
    , "HTML").catch(e => log("telegram_error", `Failed to send phantom alert: ${e.message}`));
  }

  // 2. Detect + auto-adopt Orphaned Positions (active on-chain but untracked or
  //    wrongly-closed in state). Mirrors section 1's phantom auto-heal in the
  //    opposite direction: instead of only alerting and leaving the position
  //    unmanaged (and invisible to the dashboard, which renders tracked state),
  //    we reconstruct a tracked row from on-chain truth so the management cycle
  //    picks it up. Same 5-minute grace as section 1 so we never race a deploy
  //    that is mid-flight (trackPosition lands within seconds of the tx).
  for (const p of onChainPositions) {
    const posId = p.position;
    const pos = posAt(state, posId);
    if (pos && !pos.closed) continue; // already tracked & open

    // Grace window: a brand-new on-chain position may simply be a deploy whose
    // trackPosition write hasn't landed yet — don't adopt (and double-count) it.
    // Callers that KNOW the position is operator-made (/adopt) pass minAgeMinutes=0
    // — they carry their own busy-guard against a bot deploy in flight.
    if (Number.isFinite(p.age_minutes) && p.age_minutes < minAgeMinutes) {
      log("state", `Reconciliation: skipping fresh untracked position ${posId} (${p.pair}, age ${p.age_minutes}m) — within deploy grace window`);
      continue;
    }

    // Owner discovery can reuse a stale result after a close. Never reopen a
    // closed row or adopt an already-closed account without a direct liveness
    // confirmation. null means the provider failed, so retry later.
    const stillLive = await isPositionAccountLive(posId);
    if (stillLive !== true) {
      log("state", `[RECONCILIATION] ignoring stale orphan ${posId}: direct account is ${stillLive === false ? "closed" : "unavailable"}`);
      continue;
    }

    log("state_error", `Reconciliation: Orphaned position found on-chain: ${posId} (${p.pair}) — auto-adopting`);
    recordError("state_corruption", `Orphaned position found on-chain: ${posId} (${p.pair})`);

    let adopted = false;
    try {
      adopted = adoptOrphanPosition(p, { reason: "reconciliation" });
      if (adopted) changed = true;
    } catch (e) {
      log("state_error", `Failed to auto-adopt orphan ${posId}: ${e.message}`);
    }

    await sendTelegramMessage(
      adopted
        ? isProPosition(p)
          ? `🩹 <b>Position adopted</b>\n${escTg(p.pair)} ${proMark(p)} (<code>${escTg(String(posId).slice(0, 8))}…</code>) was open in the wallet but not in the bot's records.${escTg(proAdoptionNote(peekTrackedPosition(posId), config.management))}`
          : `🩹 <b>Untracked position adopted</b>\n${escTg(p.pair)} (<code>${escTg(String(posId).slice(0, 8))}…</code>) was open on-chain but not in the bot's records (likely a deploy that reported failure yet landed). Now managed normally.`
        : `🚨 <b>Untracked position — could not adopt</b>\n${escTg(p.pair)} (<code>${escTg(posId)}</code>) is open on-chain but not in the bot's records, and adopting it failed.\n<b>Action:</b> try /adopt, or manage it in the Meteora UI.`
    , "HTML").catch(e => log("telegram_error", `Failed to send orphaned alert: ${e.message}`));
  }

  // 3. Detect PnL Discrepancy > 5.0%
  for (const p of onChainPositions) {
    if (p.pnl_pct_diff != null && p.pnl_pct_diff > 5.0) {
      log("state_error", `Reconciliation: PnL discrepancy for ${p.position} (${p.pair}): diff=${p.pnl_pct_diff}% (ourPct=${p.pnl_pct}%, reported=${p.pnl_pct_reported ?? "n/a"}%)`);

      const posState = posAt(state, p.position);
      const lastAlertAt = posState?.last_pnl_drift_alert_at ? new Date(posState.last_pnl_drift_alert_at).getTime() : 0;
      if (now - lastAlertAt >= 6 * 60 * 60 * 1000) {
        if (posState) {
          posState.last_pnl_drift_alert_at = new Date().toISOString();
          mutated.add(p.position);
          changed = true;
        }
        const reportedStr = p.pnl_pct_reported != null ? `${p.pnl_pct_reported}%` : `${(p.pnl_pct - p.pnl_pct_diff).toFixed(2)}%`;
        await sendTelegramMessage(
          `⚠️ <b>PnL readings disagree</b>\n${escTg(p.pair)} (<code>${escTg(p.position.slice(0, 8))}…</code>): ours ${escTg(p.pnl_pct)}% vs Meteora ${escTg(reportedStr)} (diff ${escTg(p.pnl_pct_diff)} pp).`
        , "HTML").catch(e => log("telegram_error", `Failed to send PnL discrepancy alert: ${e.message}`));
      }
    }
  }

  if (changed) {
    for (const id of mutated) touchPosition(id); // a long reconciliation can outlast the first mark
    save(state);
  }
  log("state", "State reconciliation check complete");
}
