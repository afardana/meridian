/**
 * Perf-record assembly for the three close sites in tools/dlmm.js (2026-11-05).
 *
 * Leaf module: imports only state.js / first-entry-probation.js /
 * grace-lock-shadow.js / reading-guard-shadow.js / trail-reread-shadow.js / tvl-relative-exit.js / hold-limit-bounce-shadow.js
 * (no RPC, no SDK), so the record shape can be tested without a chain.
 *
 * ONE builder, buildPerfRecord(), assembles every field the three records share from the
 * tracked row (or the rebalance leg's snapshot of it) and the close figures; the three
 * per-site adapters only map their local variables onto it and add what is theirs:
 *
 *   rebalanceLegPerfRecord      — recordRebalanceLegPerformance (pnl_source rebalance_leg)
 *   externalReconcilePerfRecord — reconcileExternallyClosedPosition (external_reconcile)
 *   closePositionPerfRecord     — closePosition (closed_api | cache_fallback | none)
 *
 * Each returns the object the site passes to lessons.recordPerformance(). A field added to a
 * perf record goes into buildPerfRecord once and reaches all three sites.
 *
 * Drift fixed when the three hand-copied literals were merged (test/perf-record-builder.test.js):
 *   (a) minutes_in_range is clamped to [0, minutes_held] for every site (the main close did
 *       not clamp; it never went negative there because its minutesOOR is already capped at
 *       minutesHeld, so no stored value changes for real inputs);
 *   (b) amount_sol falls back to the close's deposit_sol_true when the tracked row has none
 *       (the main close had no fallback and wrote undefined);
 *   (c) recorded_at: the rebalance leg and the external reconcile pass the closed API's
 *       timestamp; the main close passes none and lessons.recordPerformance stamps the record
 *       time (`perf.recorded_at || new Date().toISOString()`) — not stamped twice;
 *   (d) total_gas_sol = Number(prior gas) + Number(this close's gas) at every site (the main
 *       close and the external reconcile added / passed the raw stored value; identical for
 *       numeric inputs).
 */
import { proRecordFields } from "./venues/dlmm-pro/venue.js";
import { adoptionPrePnlSol, holdRecordFields, profitShadowRecordFields, redepositRecordFields } from "./state.js";
import { firstEntryRecordFields } from "./first-entry-probation.js";
import { graceLockShadowRecordField } from "./grace-lock-shadow.js";
import { readingGuardRecordField } from "./reading-guard-shadow.js";
import { stopConfirmRecordFields } from "./stop-confirm-shadow.js";
import { trailStartRecordFields } from "./trail-start-shadow.js";
import { trailRereadRecordField } from "./trail-reread-shadow.js";
import { holdLimitBounceRecordField } from "./hold-limit-bounce-shadow.js";
import { tvlRelativeRecordFields } from "./tvl-relative-exit.js";
import { flowGuardRecordField } from "./flow-guard.js";
import { exitFamilyFromReason } from "./exit-family.js";
import { isManualOwner, ownerTag } from "./owner-tag.js";
import { straddleLeftoverRecordField } from "./straddle-flow.js";
import { runupRecordFields } from "./runup-entry.js";
import { wideRecordFields } from "./wide-for-big.js";
import { topSourceFields } from "./top-lists.js";
import { straddleDecisionRecordFields } from "./straddle-decision.js";
import { config } from "./config.js";
import { holdTakeProfitRecordField, holdTakeProfitConfig } from "./hold-take-profit.js";
import { agentRecordField } from "./position-agent-gate.js";
import { graceBackstopRecordField, graceBackstopConfig } from "./grace-backstop.js";

/** `agent` (position-agent-gate.js): an open deferral is booked as ended by this close. */
export function agentRecordFields(tracked, close = {}) {
  try {
    const pnl = close.pnl_sol != null && Number(tracked.amount_sol) > 0 ? (Number(close.pnl_sol) / Number(tracked.amount_sol)) * 100 : null; // % of capital, as at the grant
    const field = agentRecordField(tracked, Date.now(), pnl, exitFamilyFromReason(close.close_reason) === "agent");
    return field ? { agent: field } : {};
  } catch { return {}; }
}

/**
 * `hold_take_profit` (hold-take-profit.js, 2026-12-06): the take profit on HOLD summary — { level_pct,
 * first_streak_at, fired_at, fire_pnl_pct, readings, held_sec, rejected_count, rejected_causes, mode }
 * — or null when nothing happened. Absent altogether while holdTakeProfitMode=off and nothing was
 * recorded, so off records are byte-identical to before (the redeposit_basis precedent).
 */
export function holdTakeProfitRecordFields(tracked) {
  let field = null;
  try { field = holdTakeProfitRecordField(tracked); } catch { field = null; }
  if (field == null && holdTakeProfitConfig(config.management).mode === "off") return {};
  return { hold_take_profit: field };
}

/**
 * `grace_backstop` (grace-backstop.js, 2026-12-18): the record, or null in shadow / enforce with
 * nothing recorded; absent while graceBackstopStopMode=off and nothing was recorded.
 */
export function graceBackstopRecordFields(tracked) {
  let field = null;
  try { field = graceBackstopRecordField(tracked); } catch { field = null; }
  if (field == null && graceBackstopConfig(config.management).mode === "off") return {};
  return { grace_backstop: field };
}

/**
 * How a close was scored (2026-10-07) — spread into every perf record.
 *   pnl_source           closed_api | cache_fallback | external_reconcile | rebalance_leg (| none)
 *   adoption_pre_pnl_sol lifetime pnl the account carried at adoption (number) when an
 *                        adoption basis existed, else null
 */
export function closeScoringStamp(source, tracked, { rebaseSkipped = null } = {}) {
  const stamp = { pnl_source: source || "none", adoption_pre_pnl_sol: adoptionPrePnlSol(tracked) };
  if (rebaseSkipped) stamp.adoption_rebase_skipped = rebaseSkipped;
  return stamp;
}

/** Was this closed record the operator's position? Older records carry no `owner` (owner-tag.js reads those). */
export const isOperatorRecord = (r) => (r?.owner ? r.owner === "operator" : isManualOwner(r));

/**
 * Record-only identity fields (2026-11-25) so analytics need not infer them: owner "bot" |
 * "operator" (ownerTag's rule — a bot deploy recovered through the adoption path is the bot's;
 * omitted when there is no tracked row), adopted_at (adopted rows only, else undefined like
 * `adopted`), capital_rebase (null, or { count, last_at, from_sol, to_sol } from the position's
 * last_capital_rebase). No rule reads any of them.
 */
export function ownerRecordFields(tracked) {
  if (!tracked) return {};
  return {
    owner: ownerTag(tracked).owner === "manual" ? "operator" : "bot",
    adopted_at: tracked.adopted ? (tracked.adopted_at ?? undefined) : undefined,
  };
}

export function capitalRebaseRecordField(tracked) {
  const l = tracked?.last_capital_rebase;
  if (!l || typeof l !== "object") return null;
  const n = Number(l.count);
  return { count: Number.isFinite(n) && n > 0 ? n : 1, last_at: l.at ?? null, from_sol: l.from_sol ?? null, to_sol: l.to_sol ?? null };
}

/**
 * Average-cost basis of what was left after a partial withdrawal (capital-rebase.js
 * nextAvgCostBasis, 2026-11-26): { basis_sol, changes, at } or null. Read from the live field,
 * else from the summary the close path keeps (state.js clearAvgCostBasis). Record only.
 */
export function avgCostBasisRecordField(tracked) {
  const b = tracked?.avg_cost_basis && typeof tracked.avg_cost_basis === "object" ? tracked.avg_cost_basis : tracked?.avg_cost_basis_at_close;
  if (!b || typeof b !== "object" || !(Number(b.basis_sol) > 0)) return null;
  return { basis_sol: Number(b.basis_sol), changes: Number(b.changes) || 1, at: b.at ?? null };
}

/** The bounce shadow's record field; a corrupt stored value can never throw into a close (→ null). */
function safeBounceRecordField(tracked, closeReason) {
  try { return holdLimitBounceRecordField(tracked, closeReason); } catch { return null; }
}

/** trail_reread_shadow for the record; a corrupt stored value must never throw into a close. */
function safeTrailRereadRecordField(tracked) {
  try { return trailRereadRecordField(tracked); } catch { return null; }
}

/** Bins in the recorded range (inclusive), null when either edge is unknown. */
export function rangeWidthBins(binRange) {
  return Number.isFinite(Number(binRange?.max)) && Number.isFinite(Number(binRange?.min))
    ? Number(binRange.max) - Number(binRange.min) + 1
    : null;
}

/** Minutes in range = held − out of range, clamped to [0, held]; NaN when held is unknown. */
export function minutesInRange(minutesHeld, minutesOor) {
  return Math.max(0, Math.min(minutesHeld, minutesHeld - minutesOor));
}

/** Gas already booked on the position (total, else the deploy's), as a number. */
function priorGasSol(tracked) {
  return Number(tracked.total_gas_sol ?? tracked.gas_cost_sol ?? 0) || 0;
}

/**
 * The perf record for one close.
 *   source   pnl_source for closeScoringStamp
 *   tracked  the tracked position row (or the rebalance leg's snapshot of it)
 *   close    position, pool, pool_name, [base_mint], the realized figures (pnl_sol,
 *            pnl_usd_true, fees_sol_true, fees_usd_true, deposit_sol_true, deposit_usd_true,
 *            fees_earned_usd, final_value_usd, initial_value_usd), adoption_lifetime,
 *            adoption_rebase_skipped, minutes_held, minutes_oor, close_reason,
 *            [signal_snapshot], gas_sol, [recorded_at]
 *   extra    site-only fields, spread last
 * `base_mint` / `signal_snapshot` given in `close` (even as null) win over the tracked row's.
 */
export function buildPerfRecord({ source, tracked, close, extra = {} }) {
  return {
    position: close.position,
    pool: close.pool,
    pool_name: close.pool_name,
    base_mint: "base_mint" in close ? close.base_mint : (tracked.base_mint || tracked.asset_profile?.token_x_mint || null),
    asset_profile: tracked.asset_profile ?? null,
    strategy: tracked.strategy,
    management_profile: tracked.management_profile || null,
    bin_range: tracked.bin_range,
    bin_step: tracked.bin_step || null,
    volatility: tracked.volatility ?? null,
    fee_tvl_ratio: tracked.fee_tvl_ratio || null,
    fee_efficiency: tracked.fee_efficiency ?? null,
    organic_momentum: tracked.organic_momentum ?? null,
    organic_score: tracked.organic_score || null,
    amount_sol: tracked.amount_sol ?? close.deposit_sol_true,
    pnl_sol: close.pnl_sol,
    pnl_usd_true: close.pnl_usd_true,
    fees_sol_true: close.fees_sol_true,
    fees_usd_true: close.fees_usd_true,
    deposit_sol_true: close.deposit_sol_true,
    deposit_usd_true: close.deposit_usd_true,
    scout: tracked.scout || undefined,
    // Plan #12 cohort/backtest fields: manual (adopted) + probe cohorts stay
    // separable; width + entry price-change make the range-width and
    // "don't chase" rules backtestable from perf records alone.
    probe: tracked.probe || undefined,
    low_conviction: tracked.low_conviction || undefined,
    adopted: tracked.adopted || undefined,
    ...ownerRecordFields(tracked), // owner, adopted_at — record only
    capital_rebase: capitalRebaseRecordField(tracked), // external capital changes (capital-rebase.js) — record only
    avg_cost_basis: avgCostBasisRecordField(tracked), // cost basis of what is left after a partial withdrawal — record only
    range_width_bins: rangeWidthBins(tracked.bin_range),
    ...proRecordFields(tracked), // DLMM Pro: venue, nft_mint, price_range; absent on DLMM
    entry_price_change_pct: tracked.entry_price_change_pct ?? null,
    entry_price_change_24h_pct: tracked.entry_price_change_24h_pct ?? null,
    pump_gate_would_skip: tracked.pump_gate_would_skip ?? null,
    entry_fee_edge: tracked.entry_fee_edge ?? null,
    fee_edge_gate_would_skip: tracked.fee_edge_gate_would_skip ?? null,
    // display-only entry cost of the base-token purchases (net-cost.js), kept for comparison with the close audit
    entry_cost_sol: tracked.entry_cost_sol ?? null,
    entry_cost_source: tracked.entry_cost_source ?? null,
    prev_close_pct: tracked.prev_close_pct ?? null,
    prev_close_gap_min: tracked.prev_close_gap_min ?? null,
    reentry_gate_would_skip: tracked.reentry_gate_would_skip ?? null,
    post_stop_block_until: tracked.post_stop_block_until ?? null, // post-stop-cooldown.js: block end at deploy (ISO) or null
    post_stop_gate_would_skip: tracked.post_stop_gate_would_skip ?? null,
    entry_pool_age_h: tracked.entry_pool_age_h ?? null,
    entry_runup_from_low_pct: tracked.entry_runup_from_low_pct ?? null,
    entry_off_high_pct: tracked.entry_off_high_pct ?? null,
    entry_vs_first_open_pct: tracked.entry_vs_first_open_pct ?? null,
    lane: tracked.lane ?? null,
    straddle_count: tracked.straddle_count ?? 0,
    // base tokens straddle stage C left in the wallet (straddle-flow.js) — record + modelled net; absent without one
    ...(straddleLeftoverRecordField(tracked) ? { straddle_leftover: straddleLeftoverRecordField(tracked) } : {}),
    adoption_lifetime: close.adoption_lifetime,
    ...closeScoringStamp(source, tracked, { rebaseSkipped: close.adoption_rebase_skipped }),
    rebalance_count: tracked.rebalance_count ?? 0,
    rebalance_events: Array.isArray(tracked.rebalance_events) ? tracked.rebalance_events : null,
    // tx_unindexed (tx-unindexed.js): unexplained "not yet in Meteora's record" episodes; key absent without one
    ...(tracked?.tx_unindexed && typeof tracked.tx_unindexed === "object" ? { tx_unindexed: tracked.tx_unindexed } : {}),
    ...redepositRecordFields(tracked), // redeposit_basis (redeposit-basis.js): same-range re-deposits counted, null; absent in mode off with none
    ...straddleDecisionRecordFields(tracked), // straddle_decision: the model's harvest decisions (straddle-decision.js); absent without one
    straddle_gate_events: Array.isArray(tracked.straddle_gate_events) ? tracked.straddle_gate_events : null,
    parent_position: tracked.parent_position ?? null,
    // Price-path features tracked per poller tick (state.js updatePnlAndCheckExits)
    mfe_pnl_pct: tracked.mfe_pnl_pct ?? null,
    mae_pnl_pct: tracked.mae_pnl_pct ?? null,
    max_bins_below: tracked.max_bins_below ?? null,
    max_bins_above: tracked.max_bins_above ?? null,
    peak_pnl_pct: tracked.peak_pnl_pct ?? null,
    ...holdRecordFields(tracked), // was_held, hold_peak_pnl_pct (held high when closed while held)
    ...firstEntryRecordFields(tracked), // first_entry(_strict), organic_score_exact_75, first_entry_probation (would-fire)
    grace_release_shadow: tracked.grace_release_shadow ?? null,
    ...profitShadowRecordFields(tracked), // grace_shadow (no-grace counterfactual), trail_straddle_shadow (3 % trigger verdict) — log only
    grace_lock_shadow: graceLockShadowRecordField(tracked), // grace profit lock would-close (grace-lock-shadow.js) — log only
    reading_guard_shadow: readingGuardRecordField(tracked), // reading-guard-shadow.js: unexplained-PnL episodes on non-held readings — log only
    trail_reread_shadow: safeTrailRereadRecordField(tracked), // trail-reread-shadow.js: re-read at a trailing first breach vs the live confirmation — log only
    ...stopConfirmRecordFields(tracked, close.close_reason), // stop_confirm_shadow (stop-confirm-shadow.js): a stop confirmed on the next reading vs the live rule — log only; absent without one
    ...trailStartRecordFields(tracked, close.close_reason), // trail_start_shadow (trail-start-shadow.js): the trailing close a higher start is compared with — log only; absent on other closes
    hold_limit_bounce_shadow: safeBounceRecordField(tracked, close.close_reason), // hold-limit-bounce-shadow.js: close on the first bounce after the hold-limit proof — log only
    flow_guard: flowGuardRecordField(tracked), // flow-guard.js: operator-armed flow stop (params, references, fire details) or null
    flow_guard_shadow: tracked.flow_guard_shadow ?? null, // flow-guard.js shadow: first would-fire of the default thresholds — log only
    grace_stop_paused: tracked.grace_stop_paused ?? null, // a stop that a profit grace held back (profitGraceStopLossMode=paused)
    ...graceBackstopRecordFields(tracked), // grace-backstop.js: −20 % inside the paused grace (would-fire / fire); absent in mode off with none
    adoption_pnl_shadow: tracked.adoption_pnl_shadow ?? null,
    max_hold_shadow: tracked.max_hold_shadow ?? null, // max-hold.js: first would-fire at the cap (shadow), or the enforced close's
    low_yield_unverified: tracked.low_yield_unverified ?? null, // low-yield-guard.js: a persisted low reading that verification did not confirm
    ...agentRecordFields(tracked, close), // agent: decisions, windows, deferrals of the position agent; absent when it never acted
    ...holdTakeProfitRecordFields(tracked), // take profit on HOLD summary (hold-take-profit.js); absent in mode off with none
    hold_thin_limit_young: tracked.hold_thin_limit_young ?? null, // young-token exemption: the thin-pool hold limit ran log-only (hold-thin-limit.js)
    base_token_created_at: tracked.base_token_created_at ?? null, // base token creation time (ISO) the exemption read — record only
    ...tvlRelativeRecordFields(tracked, close.close_reason), // tvl_relative_exit + tvl_floor_shadow_compare (tvl-relative-exit.js) — log only
    tvl_floor_distress: tracked.tvl_floor_distress && typeof tracked.tvl_floor_distress === "object"
      ? { ...tracked.tvl_floor_distress, ...(Array.isArray(tracked.tvl_floor_distress.fired_legs) ? { fired_legs: [...tracked.tvl_floor_distress.fired_legs] } : {}) }
      : null, // distress gate on the TVL exit: hold-backs / fire evidence (tvl-floor-distress.js) — record only
    tvl_floor_liquidity: tracked.tvl_floor_liquidity && typeof tracked.tvl_floor_liquidity === "object"
      ? { ...tracked.tvl_floor_liquidity }
      : null, // liquidity gate on the TVL exit: hold-backs / fire evidence (tvl-floor-liquidity.js) — record only
    tvl_floor_liquidity_ref: tracked.tvl_floor_liquidity_ref && typeof tracked.tvl_floor_liquidity_ref === "object"
      ? { at: tracked.tvl_floor_liquidity_ref.at ?? null, price: tracked.tvl_floor_liquidity_ref.price ?? null, liquidity: tracked.tvl_floor_liquidity_ref.liquidity ?? null, pool_tvl_usd: tracked.tvl_floor_liquidity_ref.pool_tvl_usd ?? null }
      : null, // the liquidity gate's reference, trimmed (tvl-floor-liquidity.js) — record only
    // Lifetime TWAP wick-guard deferrals (shadow or enforced). Makes the guard's
    // real cost measurable per close instead of inferable only from log grepping.
    twap_guard_deferrals_total: tracked.twap_guard_deferrals_total ?? null,
    fees_earned_usd: close.fees_earned_usd,
    final_value_usd: close.final_value_usd,
    initial_value_usd: close.initial_value_usd,
    minutes_in_range: minutesInRange(close.minutes_held, close.minutes_oor),
    minutes_held: close.minutes_held,
    close_reason: close.close_reason,
    signal_snapshot: "signal_snapshot" in close ? close.signal_snapshot : (tracked.signal_snapshot ?? null),
    entry_mcap: tracked.entry_mcap ?? null,
    entry_tvl: tracked.entry_tvl ?? null,
    ...(tracked.tvl_lane ? { tvl_lane: tracked.tvl_lane } : {}), // "degen" | "normal" (tvl-lane.js); absent = never stamped
    ...topSourceFields({ lists: tracked.top_lists, only: tracked.top_lists_only }), // Top Performers lists behind the entry; absent = none
    ...(tracked.deploy_research ? { deploy_research: { ...tracked.deploy_research } } : {}), // the screener researched before this deploy (deploy-research.js); absent otherwise
    ...wideRecordFields(tracked), // wide_for_big, range_drop_pct, wide_bins (wide-for-big.js); absent on every other entry
    ...runupRecordFields(tracked), // entry_shape, runup_entry, runup_entry_shadow (runup-entry.js); absent on every other entry
    entry_volume: tracked.entry_volume ?? null,
    entry_holders: tracked.entry_holders ?? null,
    gas_cost_sol: close.gas_sol,
    total_gas_sol: priorGasSol(tracked) + (Number(close.gas_sol) || 0),
    // (c) the main close leaves the timestamp to lessons.recordPerformance
    ...(close.recorded_at !== undefined ? { recorded_at: close.recorded_at } : {}),
    ...extra,
  };
}

/** Realized figures of a settled Meteora closed record (fetchClosedPositionPnl, after any rebase). */
function recoveredFigures(recovered) {
  return {
    pnl_sol: recovered.pnl_sol,
    pnl_usd_true: recovered.pnl_usd_true,
    fees_sol_true: recovered.fees_sol_true,
    fees_usd_true: recovered.fees_usd_true,
    deposit_sol_true: recovered.initial_sol_true,
    deposit_usd_true: recovered.initial_usd_true,
    fees_earned_usd: recovered.fees_value,
    final_value_usd: recovered.final_value,
    initial_value_usd: recovered.initial_value,
  };
}

/** Plan #15: the old account of a rebalance (close_reason "rebalance: <reason>", rebalance_leg). */
export function rebalanceLegPerfRecord({ snapshot, recovered, position_address, pool_address, new_position_address, reason, gas_sol, adoptionLifetime, adoptionRebaseSkipped, minutesHeld, minutesOOR, closedAt }) {
  return buildPerfRecord({
    source: "rebalance_leg",
    tracked: snapshot,
    close: {
      position: position_address,
      pool: pool_address,
      pool_name: snapshot.pool_name || pool_address.slice(0, 8),
      ...recoveredFigures(recovered),
      adoption_lifetime: adoptionLifetime,
      adoption_rebase_skipped: adoptionRebaseSkipped,
      minutes_held: minutesHeld,
      minutes_oor: minutesOOR,
      close_reason: `rebalance: ${reason}`,
      gas_sol,
      recorded_at: closedAt,
    },
    extra: { rebalance_leg: true, rebalanced_into: new_position_address },
  });
}

/** A close made outside the bot, recovered from Meteora's closed API (no transaction of ours). */
export function externalReconcilePerfRecord({ tracked, recovered, position_address, reason, adoptionLifetime, adoptionRebaseSkipped, minutesHeld, minutesOOR, closedAt }) {
  return buildPerfRecord({
    source: "external_reconcile",
    tracked,
    close: {
      position: position_address,
      pool: tracked.pool,
      pool_name: tracked.pool_name || tracked.pool, // full address, not the 8-char prefix the other sites use
      ...recoveredFigures(recovered),
      adoption_lifetime: adoptionLifetime,
      adoption_rebase_skipped: adoptionRebaseSkipped,
      minutes_held: minutesHeld,
      minutes_oor: minutesOOR,
      close_reason: reason,
      gas_sol: 0,
      recorded_at: closedAt,
    },
    extra: {
      strategy: tracked.strategy || "manual",
      external_close: true,
      external_close_source: "meteora_closed_api_reconciliation",
    },
  });
}

/** The bot's own close (closePosition). Zero realized fees / deposits are stored as null here. */
export function closePositionPerfRecord({ tracked, position_address, poolAddress, poolMeta, closeBaseMint, pnlSol, pnlTrueUsd, feesSolTrue, feesUsdTrue, depSolTrue, depUsdTrue, adoptionLifetime, realizedPnlSource, adoptionRebaseSkipped, feesUsd, finalValueUsd, initialUsd, minutesHeld, minutesOOR, reason, signalSnapshot, close_gas_sol, exitMarket, exitSwapEarly = false }) {
  return buildPerfRecord({
    source: realizedPnlSource,
    tracked,
    close: {
      position: position_address,
      pool: poolAddress,
      pool_name: tracked.pool_name || poolMeta.name || poolAddress.slice(0, 8),
      base_mint: closeBaseMint,
      pnl_sol: pnlSol,
      pnl_usd_true: pnlTrueUsd,
      fees_sol_true: feesSolTrue || null,
      fees_usd_true: feesUsdTrue || null,
      deposit_sol_true: depSolTrue || null,
      deposit_usd_true: depUsdTrue || null,
      fees_earned_usd: feesUsd,
      final_value_usd: finalValueUsd,
      initial_value_usd: initialUsd,
      adoption_lifetime: adoptionLifetime,
      adoption_rebase_skipped: adoptionRebaseSkipped,
      minutes_held: minutesHeld,
      minutes_oor: minutesOOR,
      close_reason: reason || "agent decision",
      signal_snapshot: signalSnapshot,
      gas_sol: close_gas_sol,
    },
    // exit_mcap / exit_tvl / exit_volume when the pool read succeeded; exit_swap_early only when the
    // exit swap was started before the bookkeeping (efficiency S3; absent otherwise).
    extra: { ...exitMarket, ...(exitSwapEarly === true ? { exit_swap_early: true } : {}) },
  });
}
