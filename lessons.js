/**
 * Agent learning system.
 *
 * After each position closes, performance is analyzed and lessons are
 * derived. These lessons are injected into the system prompt so the
 * agent avoids repeating mistakes and doubles down on what works.
 */

import fs from "fs";
import { mergeStraddleDecision } from "./straddle-decision.js";
import { log } from "./logger.js";
import { getSharedLessonsForPrompt, pushHiveLesson, pushHivePerformanceEvent } from "./hivemind.js";
import { dataPath } from "./repo-root.js";
import { makeDocStore } from "./db/doc-store.js";
import { archiveHistory } from "./db/history-archive.js";
import { analyzeFeeEfficiencyOutcomes } from "./fee-efficiency.js";
import { analyzeOrganicMomentumOutcomes } from "./organic-momentum.js";
import { recordOwner, lessonSourceFields, lessonDedupKey, operatorDerivedLessonIds } from "./lesson-owner.js";
import { applyExitBaseline } from "./exit-baseline.js";
import { exitFamilyFromReason, exitFamilyOf } from "./exit-family.js";
import { modelledNetFields } from "./modelled-net.js";
import { needsNonSolQuotedRestamp, holdsWholeLifeFigure } from "./close-audit.js";
import { chronologicalIndex } from "./chronological-index.js";
import { mentionsBotShare } from "./bot-share.js";

const USER_CONFIG_PATH = dataPath("user-config.json");

const LESSONS_FILE = dataPath("lessons.json");
const _store = makeDocStore("lessons", LESSONS_FILE, () => ({ lessons: [], performance: [] }));
const MIN_EVOLVE_POSITIONS = 5;   // don't evolve until we have real data
const MAX_CHANGE_PER_STEP  = 0.20; // never shift a threshold more than 20% at once
const RECENCY_WINDOW       = 40;  // evolve from the most recent N closes (adapts to current strategy) — P5
const MIN_GROUP_SAMPLE     = 3;   // need >=3 successes AND >=3 failures before adjusting — P3
const EFFECT_SIZE_MIN      = 0.35; // standardized success/failure gap required to act — P3
const REGRESSION_MARGIN    = 0.08; // success-rate drop that triggers auto-revert of a prior change — P3
const EVOLUTION_HISTORY_MAX = 50; // keep last N evolution events (dashboard) — P3/nice-to-have
const MAX_AUTO_LESSONS     = 60;  // cap stored performance-derived lessons — P6 hygiene
const STARVATION_CLOSES_PER_DAY = 1.5; // below this throughput, relax the tightest floor — P4
// Baseline defaults + hard bounds for the evolved floors — caps prevent runaway ratcheting (P4).
// minIntelScore baseline/floor pinned at 52: the 2026-07-07 backtest knee (181 closes — <52
// admits mostly failures; blocks 68% of failures, keeps 71% of winners). The starvation relaxer
// may never walk it below the knee. Raise to ~58-62 if a safety-score enrichment ever ships as an enforced gate.
// minOrganic dropped 2026-09-25 with gate-mode admission (audit 01 §3): the key had no
// admission consumer left (rank mode never read it; organic_score was flat vs outcomes).
const EVOLVE_BASELINES = { minFeeActiveTvlRatio: 0.05, minIntelScore: 52 };
const EVOLVE_BOUNDS = {
  minFeeActiveTvlRatio: { min: 0.05, max: 0.60 },
  minIntelScore:        { min: 52,   max: 70 },
};
const PERFORMANCE_SIGNAL_FIELDS = [
  "organic_score",
  "fee_tvl_ratio",
  "volume",
  "mcap",
  "holder_count",
  "smart_wallets_present",
  "narrative_quality",
  "study_win_rate",
  "hive_consensus",
  "volatility",
  "entry_mcap",
  "entry_tvl",
  "entry_volume",
];
const MAX_MANUAL_LESSON_LENGTH = 400;

function sanitizeLessonText(text, maxLen = MAX_MANUAL_LESSON_LENGTH) {
  if (text == null) return null;
  const cleaned = String(text)
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/[<>`]/g, "")
    .trim()
    .slice(0, maxLen);
  return cleaned || null;
}

function load() { return _store.get(); }
function save(data) { _store.set(data); }

function buildSignalSnapshot(perf) {
  const snapshot = { ...(perf.signal_snapshot || {}) };
  if (perf.base_mint && snapshot.base_mint == null) snapshot.base_mint = perf.base_mint;
  for (const field of PERFORMANCE_SIGNAL_FIELDS) {
    if (snapshot[field] == null && perf[field] != null) {
      snapshot[field] = perf[field];
    }
  }
  return Object.values(snapshot).some((value) => value != null) ? snapshot : null;
}

// ─── Record Position Performance ──────────────────────────────

/**
 * The stored record for `perf` (derived percent, net result, family, unit era), or null when the
 * figures look unit-mixed / absurd (logged). Writes nothing.
 */
function performanceEntry(perf) {
  // Guard against unit-mixed records where a SOL-sized final value is
  // accidentally written into a USD field (e.g. final_value_usd = 2 for a 2 SOL close).
  const suspiciousUnitMix =
    Number.isFinite(perf.initial_value_usd) &&
    Number.isFinite(perf.final_value_usd) &&
    Number.isFinite(perf.amount_sol) &&
    perf.initial_value_usd >= 20 &&
    perf.amount_sol >= 0.25 &&
    perf.final_value_usd > 0 &&
    perf.final_value_usd <= perf.amount_sol * 2;

  if (suspiciousUnitMix) {
    log("lessons_warn", `Skipped suspicious performance record for ${perf.pool_name || perf.pool}: initial=${perf.initial_value_usd}, final=${perf.final_value_usd}, amount_sol=${perf.amount_sol}`);
    return null;
  }

  const pnl_usd = (perf.final_value_usd + perf.fees_earned_usd) - perf.initial_value_usd;
  const pnl_pct = perf.initial_value_usd > 0
    ? (pnl_usd / perf.initial_value_usd) * 100
    : 0;
  const range_efficiency = perf.minutes_held > 0
    ? (perf.minutes_in_range / perf.minutes_held) * 100
    : 0;

  const closeReasonText = String(perf.close_reason || "").toLowerCase();
  const suspiciousAbsurdClosedPnl =
    Number.isFinite(pnl_pct) &&
    perf.initial_value_usd >= 20 &&
    pnl_pct <= -90 &&
    !closeReasonText.includes("stop loss");

  if (suspiciousAbsurdClosedPnl) {
    log("lessons_warn", `Skipped absurd closed PnL record for ${perf.pool_name || perf.pool}: pnl_pct=${pnl_pct.toFixed(2)} reason=${perf.close_reason}`);
    return null;
  }

  const signalSnapshot = buildSignalSnapshot(perf);
  // Plan #15: an all-in SOL figure next to the market-priced pnl_sol. Gas is known
  // here; exit-swap slippage lands later via recordExitSwapOutcome, which amends
  // this field. `unit_era` stamps the field semantics of this record so readers
  // stop guessing units per era: v3 = pnl_sol/pnl_sol_net in SOL, *_true in USD,
  // legacy *_usd carry SOL under solMode.
  // Since 2026-11-25 (modelled-net.js) the measured entry premium of a two-sided position is
  // taken out here too; the exit swap's gas and slippage follow in recordExitSwapOutcome.
  const netFields = modelledNetFields(perf);
  return {
    ...perf,
    exit_family: perf.exit_family || exitFamilyFromReason(perf.close_reason),
    signal_snapshot: signalSnapshot,
    pnl_usd: Math.round(pnl_usd * 100) / 100,
    pnl_pct: Math.round(pnl_pct * 100) / 100,
    pnl_sol_net: netFields?.pnl_sol_net ?? null,
    ...(netFields ? { pnl_sol_net_components: netFields.pnl_sol_net_components } : {}),
    unit_era: "v3",
    range_efficiency: Math.round(range_efficiency * 10) / 10,
    // External on-chain close reconciliation can provide the actual Meteora
    // close timestamp; ordinary bot closes continue to use record time.
    recorded_at: perf.recorded_at || new Date().toISOString(),
  };
}

/** The pool-memory deploy entry of a stored record. */
function poolDeployOf(perf, entry) {
  return {
    pool_name: perf.pool_name,
    base_mint: perf.base_mint,
    deployed_at: perf.deployed_at,
    closed_at: entry.recorded_at,
    pnl_pct: entry.pnl_pct,
    pnl_usd: entry.pnl_usd,
    range_efficiency: entry.range_efficiency,
    minutes_held: perf.minutes_held,
    fees_earned_usd: perf.fees_earned_usd,
    fees_earned_sol: perf.fees_earned_sol,
    fee_earned_pct: perf.initial_value_usd > 0 ? ((perf.fees_earned_usd || 0) / perf.initial_value_usd) * 100 : null,
    close_reason: perf.close_reason,
    exit_family: perf.exit_family || exitFamilyFromReason(perf.close_reason),
    strategy: perf.strategy,
    volatility: perf.volatility,
    fee_efficiency: perf.fee_efficiency ?? null,
    organic_momentum: perf.organic_momentum ?? null,
    entry_mcap: perf.entry_mcap,
    entry_tvl: perf.entry_tvl,
    entry_volume: perf.entry_volume,
    exit_mcap: perf.exit_mcap,
    exit_tvl: perf.exit_tvl,
    exit_volume: perf.exit_volume,
    gas_cost_sol: perf.gas_cost_sol ?? null,
    total_gas_sol: perf.total_gas_sol ?? null,
    gas_adjusted_pnl_sol: perf.total_gas_sol != null && perf.pnl_sol != null
      ? perf.pnl_sol - perf.total_gas_sol
      : null,
  };
}

/**
 * Call this when a position closes. Captures performance data and
 * derives a lesson if the outcome was notably good or bad.
 *
 * @param {Object} perf
 * @param {string} perf.position       - Position address
 * @param {string} perf.pool           - Pool address
 * @param {string} perf.pool_name      - Pool name (e.g. "Mustard-SOL")
 * @param {string} perf.strategy       - "spot" | "curve" | "bid_ask"
 * @param {number} perf.bin_range      - Bin range used
 * @param {number} perf.bin_step       - Pool bin step
 * @param {number} perf.volatility     - Pool volatility at deploy time
 * @param {number} perf.fee_tvl_ratio  - fee/TVL ratio at deploy time
 * @param {number} perf.organic_score  - Token organic score at deploy time
 * @param {number} perf.amount_sol     - Amount deployed
 * @param {number} perf.fees_earned_usd - Total fees earned
 * @param {number} perf.final_value_usd - Value when closed
 * @param {number} perf.initial_value_usd - Value when opened
 * @param {number} perf.minutes_in_range  - Total minutes position was in range
 * @param {number} perf.minutes_held      - Total minutes position was held
 * @param {string} perf.close_reason   - Why it was closed
 */
export async function recordPerformance(perf) {
  // Resolved before the store is touched, so push → lesson → save below stays synchronous.
  // No await (not even a microtask) once index.js has registered the resolver or the record
  // is not adopted — the function then starts with load() exactly as before.
  const ownerResolver = _trackedResolver || (perf?.adopted === true ? await lessonOwnerResolver(perf) : null);
  const data = load();
  const entry = performanceEntry(perf);
  if (!entry) return;

  data.performance.push(entry);

  // Derive and store a lesson — from the bot's own positions only (lesson-owner.js,
  // 2026-11-24): the screener never chose an operator position's pool and its exit was the
  // operator's, so a lesson from it would teach the screener the operator's trades. The
  // record above is stored exactly as before; everything below (pool memory, evolution,
  // hive performance push) still sees every record.
  const owner = recordOwner(entry, ownerResolver);
  const lesson = owner === "manual" ? null : derivLesson(entry);
  if (owner === "manual") {
    log("lessons", `[LESSONS] no lesson from operator position ${entry.pool_name || entry.pool || "?"} (${String(entry.position || "").slice(0, 8)})`);
  }
  if (lesson) {
    Object.assign(lesson, lessonSourceFields(entry, owner));
    pushPerformanceLesson(data, lesson); // P6: dedup + cap stored auto-lessons
    log("lessons", `New lesson: ${lesson.rule}`);
  }

  save(data);
  try { _performanceObserver?.(entry); } catch (e) { log("lessons_warn", `performance observer failed (ignored): ${e.message}`); }
  if (lesson) {
    void pushHiveLesson(lesson);
  }

  // Update pool-level memory
  if (perf.pool) {
    const { recordPoolDeploy } = await import("./pool-memory.js");
    recordPoolDeploy(perf.pool, poolDeployOf(perf, entry));
  }

  // Evolve thresholds every 5 closed positions
  if (data.performance.length % MIN_EVOLVE_POSITIONS === 0) {
    const { config, reloadScreeningThresholds } = await import("./config.js");
    // The switch gates ONLY evolveThresholds. An early `return` here (2026-09-24 →
    // 09-25) also skipped the Darwin recalc and the hive performance push on every
    // 5th close.
    if (config.screening?.evolutionEnabled === false) {
      log("evolve", `[EVOLVE] skipped — evolutionEnabled=false (ledger under reconciliation, see [LEDGER_TRUTH])`);
    } else {
      const result = evolveThresholds(data.performance, config);
      if (result?.changes && Object.keys(result.changes).length > 0) {
        reloadScreeningThresholds();
        log("evolve", `Auto-evolved thresholds: ${JSON.stringify(result.changes)}`);
      }
    }

    // Max-hold evolver (max-hold.js): its own mode (maxHoldEvolveMode), independent of
    // evolutionEnabled; shadow logs the verdict only. Never throws into the close path.
    try {
      await runMaxHoldEvolution(data.performance, config);
    } catch (e) {
      log("evolve", `[MAX_HOLD_EVOLVE] failed (non-fatal): ${e.message}`);
    }

    // Darwinian signal weight recalculation
    if (config.darwin?.enabled) {
      const { recalculateWeights } = await import("./signal-weights.js");
      const wResult = recalculateWeights(data.performance, config);
      if (wResult.changes.length > 0) {
        log("evolve", `Darwin: adjusted ${wResult.changes.length} signal weight(s)`);
      }
    }
  }

  void pushHivePerformanceEvent({
    ...entry,
    base_mint: perf.base_mint || null,
    fees_earned_sol: perf.fees_earned_sol || 0,
    eventId: `close:${perf.position}:${entry.recorded_at}`,
  });
}

/**
 * Insert records of closes the bot never saw (scripts/backfill_untracked_closes.js), agent
 * stopped. Same stored shape as recordPerformance and the same pool-memory deploy entry, but none
 * of its live reactions: no lesson, evolution, signal weights, hive push, cooldown or message.
 * Each record goes to its CHRONOLOGICAL place, not to the end: the close-audit queue and the
 * post-close probes walk the array from the end and stop at the first record that is too old, and
 * other readers take the last N. A position that already has a record is skipped.
 * Returns { inserted: [entries], skipped: [{ position, why }] }.
 */
export async function insertBackfilledPerformance(perfs) {
  const { recordPoolDeploy } = await import("./pool-memory.js");
  const data = load();
  const inserted = [];
  const skipped = [];
  for (const perf of perfs) {
    if (findPerfByPosition(data, perf.position)) { skipped.push({ position: perf.position, why: "already recorded" }); continue; }
    const entry = performanceEntry(perf);
    if (!entry) { skipped.push({ position: perf.position, why: "refused by the record sanity checks" }); continue; }
    if (perf.minutes_in_range == null) entry.range_efficiency = null; // never observed, not 0 %
    if (perf.pool) recordPoolDeploy(perf.pool, poolDeployOf(perf, entry), { backfill: true });
    data.performance.splice(chronologicalIndex(data.performance, entry.recorded_at, (r) => r.recorded_at), 0, entry);
    inserted.push(entry);
  }
  if (inserted.length) save(data);
  return { inserted, skipped };
}

/**
 * Amend the most recent closed-performance record for a position with the
 * realized base→SOL exit-swap outcome.
 *
 * recordPerformance() runs *inside* closePosition with a market-priced
 * `final_value_usd`, BEFORE the executor's auto base→SOL swap fires — so the
 * canonical PnL omits the exit-swap cost (price impact / Jupiter route fees /
 * swap gas), which for illiquid meme exits can exceed the tx fees. This records
 * that cost.
 *
 * Deliberately ADDITIVE: the canonical `pnl_pct`/`pnl_usd` are left untouched
 * (they were already consumed by derivLesson/evolveThresholds/hive at record
 * time; rewriting them would double-count). The realized cost lands in an
 * `exit_swap` sub-object plus a derived `pnl_usd_net_exit_swap` for later
 * reconciliation/analysis.
 *
 * @param {string} position
 * @param {Object} swap
 * @param {number} [swap.sol_received]      - SOL actually received from the swap
 * @param {number} [swap.gas_sol]           - swap transaction gas (SOL)
 * @param {number} [swap.market_usd]        - base token's market value pre-swap (the mark)
 * @param {number} [swap.value_usd]         - USD value of the SOL actually received
 * @returns {boolean} true if a record was found and amended
 */
/**
 * Cost of the exit swap in SOL, measured against the POOL price the closed record valued
 * the withdrawn tokens at: tokens × refPrice − SOL received. null when the reference is
 * missing or the result is implausible (> 50 % of the reference value either way — a wrong
 * decimal or a balance that is not this position's), so the caller falls back to the feed.
 * (2026-10-05: the market-feed reference read 3 % low on BACKERS-SOL and booked a ◎0.006
 * "gain" on a swap that cost ◎0.004; on 27 audited closes the pool reference tracked the
 * wallet — knightcat 0.029 vs 0.032, Agency 0.055 vs 0.051 — where the feed said 0.005 / 0.008.)
 */
export function exitSwapSlippageSol({ tokens_swapped, ref_price_sol, sol_received } = {}) {
  const t = Number(tokens_swapped), p = Number(ref_price_sol), r = Number(sol_received);
  if (tokens_swapped == null || ref_price_sol == null || sol_received == null) return null;
  if (!(t > 0) || !(p > 0) || !(r > 0)) return null;
  const refValue = t * p;
  const slip = refValue - r;
  if (Math.abs(slip) > 0.5 * refValue) return null;
  return slip;
}

export function recordExitSwapOutcome(position, { sol_received = null, sol_received_source = null, sol_received_quoted = null, gas_sol = null, market_usd = null, market_usd_source = null, value_usd = null, tokens_swapped = null, ref_price_sol = null, fee_bps = null, router = null } = {}) {
  if (!position) return false;
  const data = load();
  let rec = null;
  for (let i = data.performance.length - 1; i >= 0; i--) {
    if (data.performance[i].position === position) { rec = data.performance[i]; break; }
  }
  if (!rec) return false; // recordPerformance may have skipped (suspicious record) — nothing to amend
  applyExitSwapOutcome(rec, { sol_received, sol_received_source, sol_received_quoted, gas_sol, market_usd, market_usd_source, value_usd, tokens_swapped, ref_price_sol, fee_bps, router });
  save(data);
  return true;
}

/**
 * Jupiter build-path shadow, LOG ONLY (jupiter-build-shadow.js, efficiency review J1): the
 * `/build` quote settles after the exit swap, so its result is amended onto the record's
 * `exit_swap.build_shadow` later — write-once: only when the record has an `exit_swap` object and
 * no `build_shadow` yet. Record-only; no rule reads it. Never throws. Returns true when written.
 */
export function amendExitSwapBuildShadow(position, field) {
  try {
    if (!position || !field || typeof field !== "object" || Array.isArray(field)) return false;
    const data = load();
    const rec = findPerfByPosition(data, position);
    const es = rec?.exit_swap;
    if (!es || typeof es !== "object" || es.build_shadow != null) return false;
    es.build_shadow = { ...field };
    save(data);
    return true;
  } catch { return false; /* log only: never throws into the swap path */ }
}

/**
 * The amend itself (mutates `rec`). Pure apart from that; exported for the tests.
 * `sol_received` is what landed in the wallet when the swap transaction could be read
 * (`sol_received_source` "tx_meta", 2026-11-25), else Jupiter's reported output ("quote") —
 * which is 0.1 % above what lands on a SOL output; `sol_received_quoted` keeps Jupiter's figure.
 * The modelled net is recomposed by modelled-net.js (gas, the exit swap's own gas, slippage,
 * entry premium). A record whose net is already the audited wallet figure keeps it: only its
 * `pnl_sol_net_modelled` moves (the close audit runs ≥ 10 min after the close, so this is a
 * guard, not a path seen in production).
 */
export function applyExitSwapOutcome(rec, { sol_received = null, sol_received_source = null, sol_received_quoted = null, gas_sol = null, market_usd = null, market_usd_source = null, value_usd = null, tokens_swapped = null, ref_price_sol = null, fee_bps = null, router = null } = {}) {
  const slippage_usd = (market_usd != null && value_usd != null)
    ? Math.round((market_usd - value_usd) * 100) / 100
    : null;

  rec.exit_swap = {
    sol_received: sol_received != null ? Math.round(sol_received * 1e6) / 1e6 : null,
    ...(sol_received_source ? { sol_received_source } : {}),
    ...(sol_received_source === "tx_meta" && sol_received_quoted != null && Number.isFinite(Number(sol_received_quoted))
      ? { sol_received_quoted: Math.round(Number(sol_received_quoted) * 1e6) / 1e6 } : {}),
    gas_sol: gas_sol,
    market_usd: market_usd != null ? Math.round(market_usd * 100) / 100 : null,
    // Present only when the mark is NOT the market feed's: "pool_price" = the token had no market
    // price and was valued at the pool's active-bin price (exit-swap-wait.js, 2026-12-21).
    ...(market_usd != null && typeof market_usd_source === "string" && market_usd_source ? { market_usd_source: market_usd_source.slice(0, 20) } : {}),
    value_usd: value_usd != null ? Math.round(value_usd * 100) / 100 : null,
    slippage_usd,
    // Jupiter's applied fee and the router that won the /order (2026-12-01, efficiency review J1);
    // present when the swap result carried them.
    ...(fee_bps != null && Number.isFinite(Number(fee_bps)) ? { fee_bps: Number(fee_bps) } : {}),
    ...(typeof router === "string" && router ? { router: router.slice(0, 20) } : {}),
    // The close's pool reference price, kept only where the modelled net needs it: a straddle's
    // leftover base tokens are valued at it (straddle-flow.js, 2026-12-18).
    ...(rec.straddle_leftover && Number(ref_price_sol) > 0 ? { ref_price_sol: Number(ref_price_sol) } : {}),
  };
  if (slippage_usd != null && Number.isFinite(rec.pnl_usd)) {
    rec.pnl_usd_net_exit_swap = Math.round((rec.pnl_usd - slippage_usd) * 100) / 100;
  }
  // Plan #15: fold the slippage into the all-in SOL figure. The swap's own
  // implied price (value_usd / sol_received) converts it without a spot lookup.
  if ((slippage_usd != null || exitSwapSlippageSol({ tokens_swapped, ref_price_sol, sol_received }) != null) && Number.isFinite(Number(rec.pnl_sol))) {
    const implied = (sol_received > 0 && value_usd > 0) ? value_usd / sol_received : null;
    const poolSlip = exitSwapSlippageSol({ tokens_swapped, ref_price_sol, sol_received });
    const slippageSol = poolSlip != null ? poolSlip : (implied ? slippage_usd / implied : null);
    rec.exit_swap.slippage_basis = poolSlip != null ? "pool" : "feed";
    if (slippageSol != null && Number.isFinite(slippageSol)) {
      rec.exit_slippage_sol = Math.round(slippageSol * 1e6) / 1e6;
    }
  }
  // The modelled net: gas + the exit swap's own gas + slippage + entry premium (modelled-net.js).
  const netFields = modelledNetFields(rec);
  if (netFields) {
    rec.pnl_sol_net_components = netFields.pnl_sol_net_components;
    if (rec.pnl_sol_net_source === "wallet" || rec.pnl_sol_net_source === "wallet_group") rec.pnl_sol_net_modelled = netFields.pnl_sol_net;
    else rec.pnl_sol_net = netFields.pnl_sol_net;
  }
  return rec;
}

// ─── Post-close outcome probe (plan #05) ─────────────────────────
// Samples the pool's mcap (∝ price) at ~30/60/180 min after close and scores exit
// quality — the ground truth for exit-timing knobs. Amend pattern mirrors
// recordExitSwapOutcome (find-by-position + load()/save()); canonical pnl_* fields
// are never rewritten. See docs/plans/05-post-close-probe.md.

const PROBE_FLAT_PCT = 3;  // |move| below this = mean noise, verdict "flat"
const PROBE_GOOD_PCT = 8;  // saved_pct at/above this = "good_exit"
const PROBE_MISS_PCT = 8;  // missed_pct at/above this = "early_exit"

function findPerfByPosition(data, position) {
  for (let i = data.performance.length - 1; i >= 0; i--) {
    if (data.performance[i].position === position) return data.performance[i];
  }
  return null;
}

/**
 * Does the present lifetime of this tracked row already have its performance record? A row wrongly marked closed
 * and reopened (adoptOrphanPosition) starts a new lifetime at its new `adopted_at`. Unreadable times = no.
 */
export function closeAlreadyRecorded(tracked) {
  const since = Date.parse(tracked?.adopted_at ?? tracked?.deployed_at ?? "");
  const rec = tracked?.position && Number.isFinite(since) ? findPerfByPosition(load(), tracked.position) : null;
  return rec != null && Date.parse(rec.recorded_at) >= since;
}

/**
 * Efficiency review Q2 (2026-12-01): the post-close maintenance (close audits, group audit, probes,
 * max-hold counterfactual) now runs while the PnL poller can close a position, so between a pass's
 * reads and its write a NEW record of the same position address can be pushed (a false close
 * followed by a resurrected row and a second close). The writers below look the record up by
 * position (the LAST one) at write time; a caller that passes the `recorded_at` of the record it
 * evaluated gets the write only when the record found is that one. Otherwise nothing is written and
 * PERF_RECORD_CHANGED (or false / a skipped member, per writer) comes back, so the caller treats the
 * work as not done; the next pass takes it again. Without `recordedAt` (legacy call sites, tests)
 * behaviour is exactly as before.
 */
export const PERF_RECORD_CHANGED = Object.freeze({ record_changed: true });
function perfForWrite(data, position, recordedAt) {
  const rec = findPerfByPosition(data, position);
  if (!rec) return { rec: null, changed: false };
  if (recordedAt != null && rec.recorded_at !== recordedAt) return { rec: null, changed: true };
  return { rec, changed: false };
}
/** recorded_at of each record, keyed by position — the identity map the group writers take. */
export function recordedAtByPosition(records) {
  const out = {};
  for (const r of records || []) if (r?.position && r.recorded_at != null) out[r.position] = r.recorded_at;
  return out;
}

/**
 * The audited wallet figure becomes the record's net result (2026-10-04, operator). The
 * modelled `pnl_sol_net` (pnl − gas − a slippage estimate) was off by ◎0.03–0.04 on stop-loss
 * closes and on straddled positions; the wallet's on-chain net is what was actually gained.
 * Applied only for a COMPLETE audit (ok / mismatch) and only when the wallet figure is within
 * max(◎0.05, 5 % of the capital) of the booked one — a larger gap is more likely a wrong audit
 * (or a wrong record that needs a look) than a figure to copy silently. The modelled value is
 * kept in `pnl_sol_net_modelled`. Returns true when the net was replaced.
 */
export function applyWalletNet(rec, audit) {
  if (!rec || !audit) return false;
  if (audit.status !== "ok" && audit.status !== "mismatch") return false;
  const wallet = Number(audit.net_sol);
  if (audit.net_sol == null || !Number.isFinite(wallet)) return false;
  const modelled = rec.pnl_sol_net_modelled != null ? Number(rec.pnl_sol_net_modelled)
    : (rec.pnl_sol_net != null ? Number(rec.pnl_sol_net) : Number(rec.pnl_sol));
  if (!Number.isFinite(modelled)) return false;
  const capital = Number(rec.deposit_sol_true) || Number(rec.amount_sol) || 0;
  const bound = Math.max(0.05, 0.05 * capital);
  if (Math.abs(wallet - modelled) > bound) { rec.chain_audit.applied = false; return false; }
  if (rec.pnl_sol_net_modelled == null) rec.pnl_sol_net_modelled = Math.round(modelled * 1e6) / 1e6;
  rec.pnl_sol_net = Math.round(wallet * 1e6) / 1e6;
  rec.pnl_sol_net_source = "wallet";
  rec.chain_audit.applied = true;
  return true;
}

/**
 * A rebased record whose net result is still the whole-life wallet figure of an audit before v13
 * goes back to its modelled (managed-span) figure; the caller then applies the new verdict, if it
 * may. Without this a new verdict that is not applied would leave the wrong-scope figure in place.
 */
function dropWholeLifeFigure(rec) {
  if (!holdsWholeLifeFigure(rec) || rec.pnl_sol_net_modelled == null || !Number.isFinite(Number(rec.pnl_sol_net_modelled))) return false;
  putBackModelledNet(rec);
  return true;
}

/**
 * The record's net result goes back to the modelled figure. `chain_audit.applied` says "the net
 * result is this audit's wallet figure", so it goes too — left true, the group audit counted the
 * member as settled at its modelled figure and gave it no share.
 */
function putBackModelledNet(rec) {
  rec.pnl_sol_net = Number(rec.pnl_sol_net_modelled);
  delete rec.pnl_sol_net_source;
  if (rec.chain_audit?.applied === true) rec.chain_audit.applied = false;
}

/**
 * Close audit (close-audit.js): records the on-chain verdict on the perf record. Idempotent
 * per position unless `force`. Returns the stored audit, or null when the record is missing.
 */
export function recordCloseAudit(position, audit, { force = false, txWindow = null, recordedAt = null } = {}) {
  if (!position || !audit) return null;
  const data = load();
  const { rec, changed } = perfForWrite(data, position, recordedAt);
  if (changed) return PERF_RECORD_CHANGED;
  if (!rec) return null;
  if (rec.chain_audit && !force && rec.chain_audit.status != null && rec.chain_audit.status !== "pending") return rec.chain_audit;
  const group = rec.chain_audit?.group;
  dropWholeLifeFigure(rec); // read before chain_audit is replaced
  rec.chain_audit = { at: new Date().toISOString(), ...audit };
  // The group verdict (close-audit-group.js) is not the individual audit's to drop.
  if (group) rec.chain_audit.group = group;
  setTxWindow(rec, txWindow);
  applyWalletNet(rec, audit);
  save(data);
  return rec.chain_audit;
}

/** The position's first / last transaction time (unix s), as read from the chain. */
function setTxWindow(rec, w) {
  const t0 = Number(w?.t0), t1 = Number(w?.t1);
  if (!rec || !Number.isFinite(t0) || !Number.isFinite(t1) || t0 <= 0 || t1 < t0) return false;
  if (rec.tx_window?.t0 === t0 && rec.tx_window?.t1 === t1) return false;
  rec.tx_window = { t0, t1 };
  return true;
}

/** Store exact on-chain windows ({ position: { t0, t1 } }) read by the group audit. */
export function noteCloseAuditTxWindows(windows, { recordedAt = null } = {}) {
  const data = load();
  let changed = 0;
  for (const [position, w] of Object.entries(windows || {})) {
    // a window read for an older record of this address is not noted on a newer one (skipped)
    const { rec } = perfForWrite(data, position, recordedAt?.[position]);
    if (rec && setTxWindow(rec, w)) changed++;
  }
  if (changed) save(data);
  return changed;
}

// ─── Group audit (close-audit-group.js, 2026-10-12) ─────────────────────────

const GROUP_STAMP_SUBSTANCE = ["id", "status", "share_sol", "wallet_sol", "ledger_sol", "why", "retry", "attempts"];
const sameGroupSubstance = (a, b) => !!a && !!b
  && GROUP_STAMP_SUBSTANCE.every((k) => (a[k] ?? null) === (b[k] ?? null))
  && JSON.stringify(a.members) === JSON.stringify(b.members)
  && JSON.stringify(a.settled_individually) === JSON.stringify(b.settled_individually);
/** Same group method version and close-audit version (what currentGroupStamp requires). */
const sameGroupVersion = (a, b) => (a?.version ?? null) === (b?.version ?? null) && (a?.audit_version ?? null) === (b?.audit_version ?? null);

/**
 * Put a group verdict on its members (mutates `members`, the perf records). Pure otherwise.
 *
 * Every member gets `chain_audit.group` (its own `chain_audit.status` is left as it was). In
 * `enforce`, a `group_ok` verdict also moves each UNSETTLED member's net result:
 * pnl_sol_net = modelled + share, `pnl_sol_net_modelled` kept, `pnl_sol_net_source` =
 * "wallet_group". Members that carry their own wallet figure are never touched.
 *
 * Idempotent: a verdict equal in substance to the stored stamp writes nothing. The allocation
 * always starts from `pnl_sol_net_modelled`, so a group that is re-opened (a late member, a
 * member that got its own wallet figure since) is simply allocated again; a member whose group
 * no longer applies gets its modelled figure back. In `shadow` no pnl_sol_net is ever written —
 * not even to undo an allocation made earlier in enforce (`kept_applied`).
 */
export function applyGroupVerdict(members, verdict, { mode = "shadow", at = new Date().toISOString() } = {}) {
  const out = { changed: 0, applied: 0, reverted: 0, kept_applied: 0, restamped: 0, ledger_delta_sol: 0 };
  if (!verdict || !Array.isArray(members)) return out;
  const settled = new Set(verdict.settled_individually || []);
  const { shares = {}, ...rest } = verdict;
  for (const rec of members) {
    const isSettled = settled.has(rec.position);
    const share = isSettled ? 0 : (shares[rec.position] ?? null);
    const apply = mode === "enforce" && verdict.status === "group_ok" && !isSettled && share != null;
    const stamp = { at, ...rest, share_sol: share, applied: apply, mode };
    const prev = rec.chain_audit?.group;
    const hasAllocation = rec.pnl_sol_net_source === "wallet_group";
    if (mode !== "enforce" && hasAllocation) {
      // Shadow never undoes an earlier enforce allocation. When the re-read says the same thing
      // under a newer method version, the stamp's version fields still move on, or the group
      // stays "audit" and is re-read every cycle (the same stall as below, in shadow).
      if (prev && sameGroupSubstance(prev, stamp) && !sameGroupVersion(prev, stamp)) {
        rec.chain_audit = { ...(rec.chain_audit || {}), group: { ...prev, version: stamp.version, audit_version: stamp.audit_version } };
        out.restamped++;
        out.changed++;
      } else if (!sameGroupSubstance(prev, stamp)) {
        // Another verdict: the stamp is replaced (or the group is re-read every cycle), the figure
        // stays. `applied` is false — the allocation on the record is not this verdict's — so a
        // switch back to enforce allocates it again.
        rec.chain_audit = { ...(rec.chain_audit || {}), group: stamp };
        out.changed++;
      }
      out.kept_applied++;
      continue;
    }
    if (sameGroupSubstance(prev, stamp) && prev.applied === apply && hasAllocation === apply) {
      if (sameGroupVersion(prev, stamp)) continue;
      // The same verdict re-read under a newer method (CLOSE_AUDIT_VERSION / group version bump):
      // only the stamp is refreshed — no net result moves. Without this the stamp kept the old
      // version, classifyGroup kept calling the group "audit", and the cycle re-read the SAME
      // (oldest) group every cycle without a log line — no other group was ever read again
      // (2026-11-25 → 2026-12-07, after the v10 / v11 bumps).
      rec.chain_audit = { ...(rec.chain_audit || {}), group: stamp };
      out.restamped++;
      out.changed++;
      continue;
    }
    const before = ledgerValueOf(rec);
    if (apply) {
      const modelled = rec.pnl_sol_net_modelled != null ? Number(rec.pnl_sol_net_modelled) : ledgerValueOf(rec);
      if (!Number.isFinite(modelled)) continue;
      if (rec.pnl_sol_net_modelled == null) rec.pnl_sol_net_modelled = Math.round(modelled * 1e6) / 1e6;
      rec.pnl_sol_net = Math.round((modelled + share) * 1e6) / 1e6;
      rec.pnl_sol_net_source = "wallet_group";
      out.applied++;
    } else if (hasAllocation) {
      // enforce, and this member's allocation no longer stands: back to the modelled figure
      putBackModelledNet(rec);
      out.reverted++;
    } else if (mode === "enforce" && dropWholeLifeFigure(rec)) {
      out.reverted++; // not settled any more and no share for it: the managed-span figure
    }
    rec.chain_audit = { ...(rec.chain_audit || {}), group: stamp };
    const after = ledgerValueOf(rec);
    if (before != null && after != null) out.ledger_delta_sol += after - before;
    out.changed++;
  }
  out.ledger_delta_sol = Math.round(out.ledger_delta_sol * 1e6) / 1e6;
  return out;
}

export function recordCloseAuditGroup(verdict, opts = {}) {
  if (!verdict?.members?.length) return null;
  const data = load();
  // opts.recordedAt ({ position: recorded_at } of the members the verdict was computed from): one
  // member whose last record is another one → the whole verdict is not written (it is redone).
  const found = verdict.members.map((p) => perfForWrite(data, p, opts.recordedAt?.[p]));
  if (found.some((f) => f.changed)) return { ...PERF_RECORD_CHANGED, changed: false, applied: 0 };
  const members = found.map((f) => f.rec).filter(Boolean);
  if (members.length !== verdict.members.length) return null;
  const res = applyGroupVerdict(members, verdict, opts);
  if (res.changed) save(data);
  return res;
}

/**
 * A group that waits for an OPEN position in its token. Written once per (members, open set) —
 * the wait itself is decided from the position registry and costs nothing. A member that
 * already carries a group allocation is left alone.
 */
export function noteCloseAuditGroupPending(group, open, { version, auditVersion, at = new Date().toISOString() } = {}) {
  const data = load();
  const members = group.members.map((r) => r.position).sort();
  let changed = 0;
  const expected = recordedAtByPosition(group.members);
  for (const position of members) {
    const { rec } = perfForWrite(data, position, expected[position]); // another record of the address: skipped
    if (!rec || rec.pnl_sol_net_source === "wallet_group") continue;
    const prev = rec.chain_audit?.group;
    if (prev?.status === "group_pending" && prev.id === group.id && JSON.stringify(prev.members) === JSON.stringify(members) && JSON.stringify(prev.open) === JSON.stringify(open)) continue;
    rec.chain_audit = { ...(rec.chain_audit || {}), group: { at, id: group.id, status: "group_pending", members, open, version, audit_version: auditVersion, applied: false } };
    changed++;
  }
  if (changed) save(data);
  return changed;
}

/** A record that is no longer part of any multi-member group: drop its stamp (and allocation). */
export function clearCloseAuditGroup(position, { recordedAt = null } = {}) {
  const data = load();
  const { rec } = perfForWrite(data, position, recordedAt); // another record of the address: nothing cleared
  if (!rec?.chain_audit?.group) return false;
  if (rec.pnl_sol_net_source === "wallet_group") putBackModelledNet(rec);
  delete rec.chain_audit.group;
  save(data);
  return true;
}

/** Closed records still waiting for their audit: closed ≥ minAgeMin and ≤ maxAgeHours ago. */
export function getCloseAuditQueue({ minAgeMin = 10, maxAgeHours = 24, limit = 2, now = Date.now(), version = null } = {}) {
  const data = load();
  const out = [];
  // Q2: an older record of a position address that has a newer record cannot be written by
  // address (the writers' recorded_at guard refuses it), so it is not handed out.
  const seen = new Set();
  for (let i = data.performance.length - 1; i >= 0 && out.length < limit; i--) {
    const r = data.performance[i];
    const t = new Date(r.recorded_at || 0).getTime();
    if (!Number.isFinite(t) || now - t > maxAgeHours * 3600_000) break;
    const olderDuplicate = r.position != null && seen.has(r.position);
    if (r.position != null) seen.add(r.position);
    if (olderDuplicate) continue;
    if (now - t < minAgeMin * 60_000) continue;
    // A non-SOL-quoted record still carrying an older verdict is restamped (no chain read).
    const restamp = needsNonSolQuotedRestamp(r);
    const current = r.chain_audit && (version == null || r.chain_audit.version === version);
    if (!restamp && current && (r.chain_audit.attempts ?? 0) >= 3) continue;
    if (!restamp && current && r.chain_audit.status !== "pending" && r.chain_audit.retry !== true) continue;
    if (!r.position || !r.base_mint || r.rebalance_leg) continue;
    out.push(r);
  }
  return out;
}

/** What ledger-truth sums for a record: pnl_sol_net, else pnl_sol − gas. */
function ledgerValueOf(r) {
  if (r?.pnl_sol_net != null && Number.isFinite(Number(r.pnl_sol_net))) return Number(r.pnl_sol_net);
  return Number.isFinite(Number(r?.pnl_sol)) ? Number(r.pnl_sol) - (Number(r.total_gas_sol) || 0) : null;
}

const backfillEligible = (r, { sinceMs, version, now, minAgeMin, ownedByQueueHours }) => {
  const t = new Date(r.recorded_at || 0).getTime();
  if (!Number.isFinite(t) || t < sinceMs) return false;
  if (now - t < minAgeMin * 60_000) return false;
  // Closes of the last 24 h belong to the normal queue (a version bump re-queues them there).
  if (now - t <= ownedByQueueHours * 3600_000) return false;
  if (!r.position || !r.base_mint || r.rebalance_leg) return false;
  const a = r.chain_audit;
  if (!a || a.status == null) return false;               // re-audit only: never-audited records are not taken (a group stamp alone is not an audit)
  if (needsNonSolQuotedRestamp(r)) return true;           // non-SOL-quoted, older verdict: restamped without a chain read
  if ((Number(a.version) || 0) >= version) return false;  // already on the current method
  if (a.backfill_checked === version) return false;       // looked at, could not be read: verdict kept
  return true;
};

/**
 * One-off wider re-audit window (2026-10-11, `closeAuditReauditSince`): of `records`, those
 * closed at or after `since` whose stored chain_audit.version is older than `version`
 * (ok / mismatch included), OLDEST first. A version bump alone only re-audits the last 24 h
 * (getCloseAuditQueue); those stay there. `exclude` = positions already picked this cycle. Pure.
 */
export function selectCloseAuditBackfill(records, { since, version, limit = 2, now = Date.now(), minAgeMin = 10, ownedByQueueHours = 24, exclude = [] } = {}) {
  const sinceMs = new Date(since || NaN).getTime();
  if (!Number.isFinite(sinceMs) || !Number.isFinite(Number(version)) || !(limit > 0)) return [];
  const skip = new Set(exclude);
  // Q2: only the last record of a position address can be written by address (recorded_at guard).
  const last = new Map();
  for (const r of records || []) if (r?.position != null) last.set(r.position, r);
  return (records || [])
    .filter((r) => !skip.has(r.position) && (r?.position == null || last.get(r.position) === r) && backfillEligible(r, { sinceMs, version, now, minAgeMin, ownedByQueueHours }))
    .sort((a, b) => new Date(a.recorded_at).getTime() - new Date(b.recorded_at).getTime())
    .slice(0, limit);
}

export function getCloseAuditBackfillQueue(opts = {}) {
  return selectCloseAuditBackfill(load().performance, opts);
}

/**
 * Put a backfill re-audit on a record (mutates it). Same as recordCloseAudit(force) plus a
 * `backfill` stamp — { from_version, from_status, changed, ledger_delta_sol } — which is how a
 * backfill verdict is told from a normal one, and what the completion summary is built from
 * (so it survives a restart). `changed` = the status or the record's ledger value moved.
 */
export function stampCloseAuditBackfill(rec, audit, at = new Date().toISOString()) {
  const prev = rec.chain_audit || {};
  const before = ledgerValueOf(rec);
  dropWholeLifeFigure(rec); // read before chain_audit is replaced
  rec.chain_audit = { at, ...audit };
  if (prev.group) rec.chain_audit.group = prev.group;
  applyWalletNet(rec, audit);
  const after = ledgerValueOf(rec);
  const delta = before != null && after != null ? Math.round((after - before) * 1e6) / 1e6 : 0;
  rec.chain_audit.backfill = {
    from_version: prev.version ?? null, from_status: prev.status ?? null,
    changed: prev.status !== audit.status || Math.abs(delta) > 5e-7,
    ledger_delta_sol: delta,
  };
  return rec.chain_audit;
}

export function recordCloseAuditBackfill(position, audit, { txWindow = null, recordedAt = null } = {}) {
  if (!position || !audit) return null;
  const data = load();
  const { rec, changed } = perfForWrite(data, position, recordedAt);
  if (changed) return PERF_RECORD_CHANGED;
  if (!rec) return null;
  const stored = stampCloseAuditBackfill(rec, audit);
  setTxWindow(rec, txWindow);
  save(data);
  return stored;
}

/** Backfill: the record could not be read back — keep its verdict, do not look again at this version. */
export function markCloseAuditBackfillChecked(position, version, { recordedAt = null } = {}) {
  const data = load();
  const { rec, changed } = perfForWrite(data, position, recordedAt);
  if (changed) return PERF_RECORD_CHANGED;
  if (!rec?.chain_audit) return false;
  rec.chain_audit.backfill_checked = version;
  save(data);
  return true;
}

/** Totals of a backfill, read from the stored stamps. Pure. */
export function summarizeCloseAuditBackfill(records, { since, version } = {}) {
  const sinceMs = new Date(since || NaN).getTime();
  const out = { reaudited: 0, changed: 0, ledger_delta_sol: 0, kept: 0 };
  if (!Number.isFinite(sinceMs)) return out;
  for (const r of records || []) {
    const t = new Date(r.recorded_at || 0).getTime();
    const a = r.chain_audit;
    if (!a || !Number.isFinite(t) || t < sinceMs) continue;
    if (a.backfill_checked === version && (Number(a.version) || 0) < version) { out.kept++; continue; }
    if (!a.backfill || a.version !== version) continue;
    out.reaudited++;
    if (a.backfill.changed) out.changed++;
    out.ledger_delta_sol += Number(a.backfill.ledger_delta_sol) || 0;
  }
  out.ledger_delta_sol = Math.round(out.ledger_delta_sol * 1e6) / 1e6;
  return out;
}

export function getCloseAuditBackfillSummary(opts = {}) {
  return summarizeCloseAuditBackfill(load().performance, opts);
}

/**
 * Score exit quality from the completed probe slots (pure). Anchor = m60 if
 * valid, else m180, else m30. Price fell after close → saved_pct (good exit);
 * price rose → missed_pct (early exit / sold the bottom).
 */
export function scoreExitQuality(perf) {
  const pc = perf?.post_close || {};
  const anchor = ["m60", "m180", "m30"].find((k) => pc[k]?.pct != null) || null;
  if (!anchor) {
    const anyDelisted = ["m30", "m60", "m180"].some((k) => pc[k]?.status === "delisted");
    return { verdict: anyDelisted ? "delisted" : "no_data" };
  }
  const p = pc[anchor].pct;
  const downsideExit = /stop loss|probation|oor|out of range|below|crash|volume|yield/i
    .test(String(perf.close_reason || ""));
  const saved_pct = p < 0 ? Math.round(-p * 10) / 10 : null;
  const missed_pct = p > 0 ? Math.round(p * 10) / 10 : null;
  const verdict = Math.abs(p) < PROBE_FLAT_PCT ? "flat"
    : (saved_pct ?? 0) >= PROBE_GOOD_PCT ? "good_exit"
    : (missed_pct ?? 0) >= PROBE_MISS_PCT ? "early_exit"
    : "marginal";
  return { anchor, move_pct: p, saved_pct, missed_pct, downside_exit: downsideExit, verdict };
}

/**
 * Select the first notification-grade review sample. Long-horizon probes are
 * still retained for /exits and later analysis, but they must not delay the
 * Telegram review. The one-hour sample is the primary review horizon; m180 is
 * the fallback only when m60 was stale/unavailable. m30 is used only when the
 * configured probe set has no longer horizon.
 */
export function getExitReviewQuality(perf, minutes = [30, 60, 180]) {
  const pc = perf?.post_close || {};
  const configured = new Set((Array.isArray(minutes) ? minutes : []).map(Number));
  const hasLongHorizon = configured.has(60) || configured.has(180);
  const candidates = hasLongHorizon
    ? ["m60", "m180"].filter((key) => configured.has(Number(key.slice(1))))
    : ["m30"].filter((key) => configured.has(Number(key.slice(1))));

  for (const key of candidates) {
    if (pc[key]?.status === "delisted") return { verdict: "delisted", anchor: key };
    if (pc[key]?.pct != null) return scoreExitQuality(perf);
  }
  return null;
}

/**
 * A review is emitted only on the probe write that produced its anchor. This
 * prevents a late m720/m1440 completion from replaying an old m60 result.
 */
export function isExitReviewNotificationDue(perf, probeKey, minutes = [30, 60, 180]) {
  if (!probeKey || perf?.post_close?.exit_review_notified_at) return false;
  const q = getExitReviewQuality(perf, minutes);
  return Boolean(q && q.anchor === probeKey && ["good_exit", "early_exit", "delisted"].includes(q.verdict));
}

/**
 * Record one probe slot (idempotent — a filled slot is never overwritten).
 * `minutes` is the configured slot list (passed in by the caller so this module
 * keeps its import shape). Flips `complete` + computes exit_quality once every
 * slot is resolved (a value OR a stale/delisted status).
 */
export function recordPostCloseProbe(position, minute, { mcap = null, status = null, minutes = [30, 60, 180], recordedAt = null } = {}) {
  if (!position || !minute) return false;
  const data = load();
  const { rec } = perfForWrite(data, position, recordedAt); // another record of the address: not written
  if (!rec) return false;
  rec.post_close ||= { exit_mcap: rec.exit_mcap ?? null };
  const key = `m${minute}`;
  if (rec.post_close[key] != null) return false; // idempotent
  const base = rec.post_close.exit_mcap;
  if (status) {
    rec.post_close[key] = { mcap: null, pct: null, status };
  } else {
    const pct = mcap != null && base > 0 ? Math.round((mcap / base - 1) * 1000) / 10 : null;
    rec.post_close[key] = pct != null
      ? { mcap, pct, at: new Date().toISOString() }
      : { mcap: null, pct: null, status: "delisted" }; // present-but-0/null mcap = dead pool
  }
  let reviewToNotify = null;
  if (isExitReviewNotificationDue(rec, key, minutes)) {
    reviewToNotify = getExitReviewQuality(rec, minutes);
    rec.post_close.exit_review_notified_at = new Date().toISOString();
    rec.post_close.exit_review_anchor = reviewToNotify.anchor;
  }
  if (minutes.every((m) => rec.post_close[`m${m}`] != null)) {
    rec.post_close.complete = true;
    rec.post_close.exit_quality = scoreExitQuality(rec);
    log("lessons", `Exit quality for ${rec.pool_name || position.slice(0, 8)}: ${rec.post_close.exit_quality.verdict}` +
      (rec.post_close.exit_quality.move_pct != null ? ` (${rec.post_close.exit_quality.move_pct > 0 ? "+" : ""}${rec.post_close.exit_quality.move_pct}% after close)` : ""));
  }
  save(data);
  if (reviewToNotify) notifyExitReview(rec, reviewToNotify).catch(() => {});
  return true;
}

/**
 * Telegram follow-up once a close's probes complete (~3h later) — closes the
 * loop the close notification opened. Only decisive verdicts notify
 * (good_exit / early_exit / delisted); flat/marginal stay log-only to keep
 * the channel high-signal. Failures are swallowed — this is decoration.
 */
async function notifyExitReview(rec, reviewQuality = null) {
  const q = reviewQuality || rec.post_close?.exit_quality;
  if (!q || !["good_exit", "early_exit", "delisted"].includes(q.verdict)) return;
  const { sendHTML, escapeHTML } = await import("./telegram.js");
  const horizon = q.anchor ? q.anchor.replace("m", "") + "m" : "";
  let line;
  if (q.verdict === "delisted") {
    line = `💀 pool delisted after close — exit was correct`;
  } else if (q.verdict === "good_exit") {
    line = `✅ good exit — token ${q.move_pct}% in the ${horizon} after close (saved ${q.saved_pct}%)`;
  } else {
    line = `⚠️ sold early — token +${q.missed_pct}% in the ${horizon} after close`;
  }
  await sendHTML(
    `🔬 <b>Exit review</b> — ${escapeHTML(rec.pool_name || "?")}\n${line}\n` +
    `<i>${escapeHTML(String(rec.close_reason || "").slice(0, 80))}</i>`
  );
}

/**
 * Reconcile-time probe baseline for an external close (exit-baseline.js): sets exit_mcap /
 * exit_tvl / exit_volume + exit_baseline_source / _at / _lag_sec on a record that has none and
 * whose probes are not settled. Data capture only; returns true when the record changed.
 */
export function recordExitBaseline(position, market, opts = {}) {
  if (!position) return false;
  const data = load();
  const rec = findPerfByPosition(data, position);
  if (!rec || !applyExitBaseline(rec, market, opts)) return false;
  save(data);
  return true;
}

/**
 * Hold-limit bounce shadow, LOG ONLY (hold-limit-bounce-follower.js, 2026-11-29): the pool
 * follower's final simulation after a live close at the fire replaces the record's pending field
 * — write-once: only when the record carries the same fire (`fired_at`) and that field is not
 * final yet (no fill, not closed / unresolved). Returns true when the record changed.
 */
export function amendHoldLimitBounceShadow(position, field) {
  try {
    if (!position || !field || typeof field !== "object" || field.fired_at == null) return false;
    const data = load();
    const rec = findPerfByPosition(data, position);
    const cur = rec?.hold_limit_bounce_shadow;
    if (!cur || typeof cur !== "object" || cur.fired_at !== field.fired_at) return false;
    if (cur.pnl_fill != null || cur.ended_by === "closed" || cur.ended_by === "unresolved") return false;
    rec.hold_limit_bounce_shadow = { ...field };
    save(data);
    return true;
  } catch { return false; /* log only: never throws into the follower */ }
}

/** Straddle decision (straddle-decision.js) that finished after the close: added to the written record. */
export function amendStraddleDecision(position, entry) {
  try {
    const data = load();
    const rec = findPerfByPosition(data, position);
    if (!rec || !entry?.at) return false;
    rec.straddle_decision = mergeStraddleDecision(rec.straddle_decision, entry);
    save(data);
    return true;
  } catch { return false; /* record only */ }
}

/** No exit_mcap baseline → mark done immediately so the scan never re-visits it. */
export function markPostCloseUnprobeable(position, { recordedAt = null } = {}) {
  const data = load();
  const { rec } = perfForWrite(data, position, recordedAt); // another record of the address: not written
  if (!rec || rec.post_close?.complete) return false;
  rec.post_close = {
    exit_mcap: rec.exit_mcap ?? null,
    complete: true,
    exit_quality: { verdict: "unprobeable" },
  };
  save(data);
  return true;
}

/** Close-reason → family bucket for exit-quality rollups: exit-family.js (leaf module, re-exported). */
export { exitFamilyFromReason, exitFamilyOf };
function reasonFamily(reason) {
  return exitFamilyFromReason(reason);
}

/**
 * Rollup of recent probed closes grouped by close-reason family — shared by the
 * /exits Telegram command and the daily briefing. `selling_bottoms` fires when
 * early exits outnumber good exits with a meaningful sample (n≥6): the exact
 * fingerprint of a too-tight wait-minutes knob.
 */
export function getExitQualitySummary({ limit = 30 } = {}) {
  const probed = load().performance
    .filter((p) => p.post_close?.exit_quality?.verdict)
    .slice(-limit);
  const byFamily = new Map();
  for (const p of probed) {
    const fam = exitFamilyOf(p);
    if (!byFamily.has(fam)) {
      byFamily.set(fam, { family: fam, n: 0, good: 0, early: 0, flat: 0, marginal: 0, delisted: 0, other: 0, saved: [], missed: [] });
    }
    const g = byFamily.get(fam);
    g.n++;
    const q = p.post_close.exit_quality;
    if (q.verdict === "good_exit") g.good++;
    else if (q.verdict === "early_exit") g.early++;
    else if (q.verdict === "flat") g.flat++;
    else if (q.verdict === "marginal") g.marginal++;
    else if (q.verdict === "delisted") g.delisted++;
    else g.other++;
    if (q.saved_pct != null) g.saved.push(q.saved_pct);
    if (q.missed_pct != null) g.missed.push(q.missed_pct);
  }
  const families = [...byFamily.values()]
    .map((g) => ({
      family: g.family,
      n: g.n,
      good: g.good,
      early: g.early,
      flat: g.flat,
      marginal: g.marginal,
      delisted: g.delisted,
      avg_saved_pct: g.saved.length ? Math.round((g.saved.reduce((a, b) => a + b, 0) / g.saved.length) * 10) / 10 : null,
      avg_missed_pct: g.missed.length ? Math.round((g.missed.reduce((a, b) => a + b, 0) / g.missed.length) * 10) / 10 : null,
      selling_bottoms: g.n >= 6 && g.early > g.good,
    }))
    .sort((a, b) => b.n - a.n);
  return { total_probed: probed.length, families };
}

/** Out of range ABOVE is a sold-out ladder, BELOW is a held token: a wider range below only helps the second. */
function oorSideAdvice(perf) {
  const above = Number(perf.max_bins_above) || 0;
  const below = Number(perf.max_bins_below) || 0;
  if (above > 0 && below === 0) return ", always ABOVE the range (all SOL, no fees there; a wider range below would not have changed it).";
  if (below > 0 && above === 0) return ", always BELOW the range. Consider wider bin_range or bid_ask strategy.";
  return ". Consider wider bin_range or bid_ask strategy.";
}

/**
 * Derive a lesson from a closed position's performance.
 * Only generates a lesson if the outcome was clearly good or bad.
 */
export function derivLesson(perf) {
  const tags = [];
  const signedPct = (n) => `${Number(n) >= 0 ? "+" : ""}${n}`;
  const feeYieldPct = perf.initial_value_usd > 0
    ? ((perf.fees_earned_usd || 0) / perf.initial_value_usd) * 100
    : 0;

  // P6: categorize by the corrected objective, NOT pnl-sign — a fee-death can
  // never become a "good"/PREFER lesson even if it closed marginally positive.
  const cls = classifyOutcome(perf);
  if (cls === "neutral") return null;          // tiny break-even round-trips — nothing to learn
  const outcome = cls === "success" ? "good" : "bad";

  // Build context description with entry/exit market conditions
  const fmtNum = (n) => n == null ? "?" : n >= 1_000_000 ? `${(n/1_000_000).toFixed(1)}M` : n >= 1_000 ? `${(n/1_000).toFixed(0)}K` : String(Math.round(n));
  const contextParts = [
    `${perf.pool_name}`,
    `strategy=${perf.strategy}`,
    `bin_step=${perf.bin_step}`,
    `volatility=${perf.volatility}`,
    `fee_tvl_ratio=${perf.fee_tvl_ratio}`,
    `organic=${perf.organic_score}`,
    `bin_range=${typeof perf.bin_range === 'object' ? JSON.stringify(perf.bin_range) : perf.bin_range}`,
  ];
  if (perf.entry_mcap != null || perf.entry_tvl != null || perf.entry_volume != null) {
    contextParts.push(`entry(mcap=${fmtNum(perf.entry_mcap)}, tvl=${fmtNum(perf.entry_tvl)}, vol=${fmtNum(perf.entry_volume)})`);
  }
  if (perf.exit_mcap != null || perf.exit_tvl != null || perf.exit_volume != null) {
    contextParts.push(`exit(mcap=${fmtNum(perf.exit_mcap)}, tvl=${fmtNum(perf.exit_tvl)}, vol=${fmtNum(perf.exit_volume)})`);
  }
  const context = contextParts.join(", ");

  let rule = "";

  if (outcome === "good" || outcome === "bad") {
    if (perf.range_efficiency < 30 && outcome === "bad") {
      rule = `AVOID: ${perf.pool_name}-type pools (volatility=${perf.volatility}, bin_step=${perf.bin_step}) with strategy="${perf.strategy}" — went OOR ${100 - perf.range_efficiency}% of the time${oorSideAdvice(perf)}`;
      tags.push("oor", perf.strategy, `volatility_${Math.round(perf.volatility)}`);
    } else if (perf.range_efficiency > 80 && outcome === "good") {
      const entryNote = perf.entry_mcap != null ? ` Entry: mcap=${fmtNum(perf.entry_mcap)}, tvl=${fmtNum(perf.entry_tvl)}, vol=${fmtNum(perf.entry_volume)}.` : "";
      rule = `PREFER: ${perf.pool_name}-type pools (volatility=${perf.volatility}, bin_step=${perf.bin_step}) with strategy="${perf.strategy}" — ${perf.range_efficiency}% in-range efficiency, PnL ${signedPct(perf.pnl_pct)}%.${entryNote}`;
      tags.push("efficient", perf.strategy);
    } else if (outcome === "bad" && perf.close_reason?.includes("volume")) {
      rule = `AVOID: Pools with fee_tvl_ratio=${perf.fee_tvl_ratio} that showed volume collapse — fees evaporated quickly. Minimum sustained volume check needed before deploying.`;
      tags.push("volume_collapse");
    } else if (outcome === "good") {
      rule = `WORKED: ${context} → PnL ${signedPct(perf.pnl_pct)}%, range efficiency ${perf.range_efficiency}%.`;
      tags.push("worked");
    } else {
      rule = `FAILED: ${context} → PnL ${perf.pnl_pct}%, range efficiency ${perf.range_efficiency}%. Reason: ${perf.close_reason}.`;
      tags.push("failed");
    }
  }

  if (!rule) return null;

  const closeReasonText = String(perf.close_reason || "").toLowerCase();
  const positiveEvidence =
    feeYieldPct >= 1 ||
    (perf.fees_earned_usd || 0) >= 3 ||
    perf.pnl_pct >= 3;
  const negativeEvidence =
    perf.pnl_pct <= -5 ||
    perf.range_efficiency <= 30 ||
    closeReasonText.includes("out of range") ||
    closeReasonText.includes("oor") ||
    closeReasonText.includes("low yield") ||
    closeReasonText.includes("volume");

  let confidence = 0.35;
  if (outcome === "good") {
    confidence = positiveEvidence ? 0.82 : 0.22;
  } else if (outcome === "bad") {
    confidence = negativeEvidence ? 0.88 : 0.45;
  } else if (outcome === "poor") {
    confidence = negativeEvidence ? 0.68 : 0.32;
  }

  return {
    id: Date.now(),
    rule,
    tags,
    outcome,
    sourceType: "performance",
    confidence: Math.round(confidence * 100) / 100,
    context,
    pnl_pct: perf.pnl_pct,
    fees_earned_usd: perf.fees_earned_usd,
    initial_value_usd: perf.initial_value_usd,
    range_efficiency: perf.range_efficiency,
    close_reason: perf.close_reason,
    pool: perf.pool,
    entry_mcap: perf.entry_mcap ?? null,
    entry_tvl: perf.entry_tvl ?? null,
    entry_volume: perf.entry_volume ?? null,
    exit_mcap: perf.exit_mcap ?? null,
    exit_tvl: perf.exit_tvl ?? null,
    exit_volume: perf.exit_volume ?? null,
    created_at: new Date().toISOString(),
  };
}

// ─── Adaptive Threshold Evolution ──────────────────────────────

/**
 * Analyze closed position performance and evolve screening thresholds.
 * Writes changes to user-config.json and returns a summary.
 *
 * @param {Array}  perfData - Array of performance records (from lessons.json)
 * @param {Object} config   - Live config object (mutated in place)
 * @returns {{ changes: Object, rationale: Object } | null}
 */
export function evolveThresholds(perfData, config) {
  if (!perfData || perfData.length < MIN_EVOLVE_POSITIONS) return null;

  // P5: learn from the most recent window, not the entire history.
  const window = perfData.slice(-RECENCY_WINDOW);
  // P1: classify by meaningful outcome, NOT pnl-sign (fee-deaths are not wins).
  const { successes, failures } = outcomeGroups(window);
  const curRate = successRate(window);

  const changes   = {};
  const rationale = {};
  const detail    = {}; // key -> { from, to } (for revert + dashboard)

  const data = load();
  data.evolutions = data.evolutions || [];
  const s = config.screening;

  // ── P3: self-measurement — did the last adjustment help? If the success rate
  //        regressed since then, REVERT it instead of tightening further. ──────
  const lastAdjust = [...data.evolutions].reverse().find((e) => e.type === "adjust" && !e._superseded);
  if (lastAdjust && lastAdjust.metric_before != null && curRate != null &&
      curRate < lastAdjust.metric_before - REGRESSION_MARGIN) {
    for (const [key, d] of Object.entries(lastAdjust.changes || {})) {
      if (d?.from == null) continue;
      changes[key] = d.from;
      detail[key]  = { from: d.to, to: d.from };
      rationale[key] = `Auto-revert: success-rate ${(lastAdjust.metric_before * 100).toFixed(0)}%→${(curRate * 100).toFixed(0)}% after ${key}=${d.to}; restored ${d.from}`;
    }
    if (Object.keys(changes).length > 0) {
      lastAdjust._superseded = true;
      return persistEvolution({ config, data, changes, rationale, detail, window, perfData, curRate, type: "revert" });
    }
  }

  // ── P1/P5: floor adjustments on the corrected objective, only on clear,
  //          direction-correct separation (success values ABOVE failure values). ──
  if (successes.length >= MIN_GROUP_SAMPLE && failures.length >= MIN_GROUP_SAMPLE) {
    const floors = [
      { key: "minFeeActiveTvlRatio", val: (p) => p.fee_tvl_ratio },
      { key: "minIntelScore",        val: (p) => p.signal_snapshot?.intel_total },
    ];
    for (const f of floors) {
      const sv = successes.map(f.val).filter(isFiniteNum);
      const fv = failures.map(f.val).filter(isFiniteNum);
      const cur = s[f.key] ?? EVOLVE_BASELINES[f.key];
      const adj = adjustFloor(f.key, cur, sv, fv, EVOLVE_BOUNDS[f.key]);
      if (adj) {
        changes[f.key]   = adj.value;
        detail[f.key]    = { from: cur, to: adj.value };
        rationale[f.key] = `Successes ${f.key}≈${adj.sMean.toFixed(2)} vs failures ${adj.fMean.toFixed(2)} (d=${adj.d.toFixed(2)}) — raised ${cur} → ${adj.value}`;
      }
    }
  }

  // ── P2: organic-momentum filter, gated on ITS OWN validation loop. ─────────
  const omv = analyzeOrganicMomentumOutcomes(window);
  if (omv && omv.ready && /signal works/i.test(omv.verdict || "")) {
    const curT = s.organicMomentumDecayTraderPct ?? -22;
    const nv = Math.round(clamp(nudge(curT, -15, MAX_CHANGE_PER_STEP), -40, -10));
    if (nv > curT && changes.organicMomentumDecayTraderPct == null) {
      changes.organicMomentumDecayTraderPct = nv;
      detail.organicMomentumDecayTraderPct  = { from: curT, to: nv };
      rationale.organicMomentumDecayTraderPct = `Organic-momentum validated (${omv.verdict}) — widened decay-trader cutoff ${curT} → ${nv}`;
    }
    if (omv.count >= 12 && s.organicMomentumHardFilter !== true) {
      changes.organicMomentumHardFilter = true;
      detail.organicMomentumHardFilter  = { from: false, to: true };
      rationale.organicMomentumHardFilter = `Organic-momentum validated on ${omv.count} closes — enabled decay hard-filter`;
    }
  }

  // ── P4: starvation relaxer — if nothing tightened and throughput is low,
  //        relax the floor furthest above baseline (prevents over-restriction). ──
  if (Object.keys(changes).length === 0) {
    const rate = closesPerDay(window);
    if (rate != null && rate < STARVATION_CLOSES_PER_DAY) {
      const step = computeStarvationStep(s, (key, cur, rounded) =>
        `Low throughput (${rate.toFixed(1)} closes/day) — relaxed ${key} ${cur} → ${rounded} toward baseline`);
      if (step) {
        changes[step.key]   = step.value;
        detail[step.key]    = { from: step.from, to: step.value };
        rationale[step.key] = step.rationale;
      }
    }
  }

  if (Object.keys(changes).length === 0) return { changes: {}, rationale: {} };

  return persistEvolution({ config, data, changes, rationale, detail, window, perfData, curRate, type: "adjust" });
}

/**
 * Raise a floor toward the boundary between failures and successes — but ONLY
 * when successes clearly sit above failures on this metric (direction-correct)
 * and the separation is statistically meaningful. Inverted/weak signal → no-op
 * (this is what prevents the old fee-floor ratchet toward fee-death spikes).
 */
function adjustFloor(key, current, successVals, failureVals, bounds) {
  if (successVals.length < MIN_GROUP_SAMPLE || failureVals.length < MIN_GROUP_SAMPLE) return null;
  const sMean = avg(successVals), fMean = avg(failureVals);
  const d = effectSize(successVals, failureVals);
  if (sMean - fMean <= 0 || d < EFFECT_SIZE_MIN) return null;
  const target = Math.max(percentile(failureVals, 50), percentile(successVals, 25) * 0.95);
  const moved = clamp(nudge(current, target, MAX_CHANGE_PER_STEP), bounds.min, bounds.max);
  const rounded = roundFor(key, moved);
  if (rounded <= current) return null; // this path only raises; lowering = starvation relaxer
  return { value: rounded, sMean, fMean, d };
}

/** Atomic temp-file + rename write of user-config.json (P7). */
function writeUserConfigAtomic(obj) {
  const tmp = `${USER_CONFIG_PATH}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  fs.renameSync(tmp, USER_CONFIG_PATH);
}

/** Persist evolved keys (file + live config), record the event, log a lesson. */
function persistEvolution({ config, data, changes, rationale, detail, window, perfData, curRate, type }) {
  let userConfig = {};
  if (fs.existsSync(USER_CONFIG_PATH)) {
    try { userConfig = JSON.parse(fs.readFileSync(USER_CONFIG_PATH, "utf8")); } catch { /* ignore */ }
  }
  Object.assign(userConfig, changes); // flat root keys
  userConfig._lastEvolved = new Date().toISOString();
  userConfig._positionsAtEvolution = perfData.length;
  writeUserConfigAtomic(userConfig);

  // Apply live — every evolved key lives under config.screening.
  for (const [k, v] of Object.entries(changes)) config.screening[k] = v;

  data.evolutions = data.evolutions || [];
  data.evolutions.push({
    ts: new Date().toISOString(),
    type,                       // 'adjust' | 'revert'
    positions: perfData.length,
    window: window.length,
    metric_before: curRate,     // success-rate at decision time → checked next cycle
    changes: detail,            // key -> { from, to }
    rationale,
  });
  if (data.evolutions.length > EVOLUTION_HISTORY_MAX) {
    archiveHistory("lessons-evolutions", data.evolutions.slice(0, data.evolutions.length - EVOLUTION_HISTORY_MAX), { tsField: "ts" });
    data.evolutions = data.evolutions.slice(-EVOLUTION_HISTORY_MAX);
  }

  data.lessons.push({
    id: Date.now(),
    rule: `[${type === "revert" ? "AUTO-REVERT" : "AUTO-EVOLVED"} @ ${perfData.length} closes] ${Object.entries(changes).map(([k, v]) => `${k}=${v}`).join(", ")} — ${Object.values(rationale).join("; ")}`,
    tags: ["evolution", "config_change", type],
    outcome: "manual",
    created_at: new Date().toISOString(),
  });
  save(data);

  return { changes, rationale };
}

/**
 * One relaxation step for the starvation relaxer: pick the evolution-owned floor
 * furthest above its baseline and nudge it back toward baseline by one bounded
 * step (clamped to EVOLVE_BOUNDS). Shared by both the throughput-gated P4 branch
 * inside evolveThresholds and the cycle-based applyStarvationRelaxation entry
 * point so the math stays identical. Returns null when nothing can be relaxed
 * (all floors already at/near baseline, or the step would not move the value).
 * @param {object} s - config.screening
 * @param {(key:string, from:number, to:number) => string} buildRationale
 * @returns {{ key:string, from:number, value:number, rationale:string } | null}
 */
function computeStarvationStep(s, buildRationale) {
  const cand = ["minFeeActiveTvlRatio", "minIntelScore"]
    .map((key) => ({ key, over: (s[key] ?? EVOLVE_BASELINES[key]) / EVOLVE_BASELINES[key] }))
    .filter((x) => x.over > 1.01)
    .sort((a, b) => b.over - a.over)[0];
  if (!cand) return null;
  const cur = s[cand.key];
  const moved = clamp(nudge(cur, EVOLVE_BASELINES[cand.key], MAX_CHANGE_PER_STEP),
    EVOLVE_BOUNDS[cand.key].min, EVOLVE_BOUNDS[cand.key].max);
  const rounded = roundFor(cand.key, moved);
  if (rounded >= cur) return null; // this path only lowers
  return { key: cand.key, from: cur, value: rounded, rationale: buildRationale(cand.key, cur, rounded) };
}

/**
 * Cycle-based starvation relaxer — the deadlock breaker.
 *
 * The throughput-gated P4 branch in evolveThresholds only runs on a close (its
 * sole call site is recordPerformance), so a screener that returns zero
 * candidates can never relax its own floors: no candidates → no deploys → no
 * closes → the relaxer never fires. This entry point lets the screening cycle
 * itself drive one relaxation step when it has been starved for a while, using
 * the SAME step math, atomic write path and evolution-history mechanism.
 *
 * Only ever lowers the three evolution-owned floors within EVOLVE_BOUNDS; the
 * closed-loop evolution re-tightens once closes resume. Safe to ship ON.
 *
 * @param {{ trigger?: string }} opts - trigger string woven into the rationale
 * @returns {Promise<{ changed: boolean, changes: object }>}
 */
export async function applyStarvationRelaxation({ trigger = "cycle-based" } = {}) {
  const { config } = await import("./config.js");
  const s = config.screening;
  const step = computeStarvationStep(s, (key, cur, rounded) =>
    `Starvation relaxer (${trigger}) — relaxed ${key} ${cur} → ${rounded} toward baseline`);
  if (!step) return { changed: false, changes: {} };

  const data = load();
  data.evolutions = data.evolutions || [];
  const changes   = { [step.key]: step.value };
  const detail    = { [step.key]: { from: step.from, to: step.value } };
  const rationale = { [step.key]: step.rationale };

  // Reuse the exact evolveThresholds persist path (atomic user-config.json write,
  // live config apply, evolution history + lesson row).
  const result = persistEvolution({
    config, data, changes, rationale, detail,
    window: [], perfData: data.performance || [], curRate: successRate(data.performance || []),
    type: "adjust",
  });
  return { changed: true, changes: result.changes };
}

// ─── Max hold (max-hold.js) ───────────────────────────────────────

/**
 * Store a close's max-hold counterfactual (`max_hold_cf`). Idempotent: a record that already
 * carries one is left alone. Returns true when written.
 */
export function recordMaxHoldCf(position, cf, { recordedAt = null } = {}) {
  if (!position || !cf) return false;
  const data = load();
  const { rec } = perfForWrite(data, position, recordedAt); // another record of the address: not written
  if (!rec || rec.max_hold_cf != null) return false;
  rec.max_hold_cf = cf;
  save(data);
  return true;
}

/** The max-hold evolver's persisted state ({ last_step_at, step }) — lessons doc, key max_hold_evolve. */
export function getMaxHoldEvolveState() {
  return load().max_hold_evolve || {};
}

/**
 * One evaluation of the max-hold evolver (every 5th close, from recordPerformance).
 *   maxHoldEvolveMode off     → nothing
 *   maxHoldEvolveMode shadow  → logs `[MAX_HOLD_EVOLVE_SHADOW] would-step … / no step (…)`, changes nothing
 *   maxHoldEvolveMode enforce → a step / revert is written to user-config.json (atomic) and the
 *     live config, recorded in the evolution history (type max_hold / max_hold_revert) with the
 *     lessons doc's `max_hold_evolve` state, and announced on Telegram. Only maxHoldMinutes ever
 *     moves — never maxHoldMode.
 * `writeConfig` / `notify` are injectable for tests.
 */
export async function runMaxHoldEvolution(perfData, config, { now = Date.now(), writeConfig = null, notify = null } = {}) {
  const { maxHoldConfig, evolveMaxHold, maxHoldEvolveLine } = await import("./max-hold.js");
  const cfg = maxHoldConfig(config?.management || {});
  if (cfg.evolveMode === "off") return null;
  const data = load();
  const st = data.max_hold_evolve || {};
  const v = evolveMaxHold(perfData || data.performance || [], { currentMinutes: cfg.minutes, state: st, now });
  log("evolve", maxHoldEvolveLine(v, cfg.evolveMode));
  if (cfg.evolveMode !== "enforce" || v.action === "none") return v;

  const at = new Date(now).toISOString();
  if (v.action === "confirm") {
    data.max_hold_evolve = { ...st, step: { ...st.step, status: "confirmed", confirmed_at: at, check_sum: v.check_sum } };
    save(data);
    return v;
  }
  // step / revert: move maxHoldMinutes (never the mode)
  const write = writeConfig || ((key, value) => {
    let userConfig = {};
    if (fs.existsSync(USER_CONFIG_PATH)) {
      try { userConfig = JSON.parse(fs.readFileSync(USER_CONFIG_PATH, "utf8")); } catch { /* ignore */ }
    }
    userConfig[key] = value;
    userConfig._lastMaxHoldEvolved = at;
    writeUserConfigAtomic(userConfig);
  });
  write("maxHoldMinutes", v.to);
  config.management.maxHoldMinutes = v.to;
  const type = v.action === "revert" ? "max_hold_revert" : "max_hold";
  const rationale = { maxHoldMinutes: `${v.action === "revert" ? "Auto-revert" : "Max-hold evolver"}: ${v.reason}` };
  data.evolutions = data.evolutions || [];
  data.evolutions.push({
    ts: at, type, positions: (perfData || []).length, window: v.row?.n ?? null,
    metric_before: v.action === "step" ? (v.row?.sum ?? null) : (v.check_sum ?? null),
    changes: { maxHoldMinutes: { from: v.from, to: v.to } }, rationale,
  });
  if (data.evolutions.length > EVOLUTION_HISTORY_MAX) {
    archiveHistory("lessons-evolutions", data.evolutions.slice(0, data.evolutions.length - EVOLUTION_HISTORY_MAX), { tsField: "ts" });
    data.evolutions = data.evolutions.slice(-EVOLUTION_HISTORY_MAX);
  }
  data.max_hold_evolve = v.action === "step"
    ? { last_step_at: at, step: { at, from: v.from, to: v.to, metric_before: v.row?.sum ?? null, n: v.row?.n ?? null, status: "pending" } }
    : { last_step_at: at, step: { ...st.step, status: "reverted", reverted_at: at, check_sum: v.check_sum } };
  save(data);
  const escR = String(v.reason ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const text = `⏱️ <b>Max hold ${v.action === "revert" ? "reverted" : "changed"}</b>: ${v.from} → ${v.to} min\n<i>${escR}</i>`;
  try {
    if (notify) await notify(text);
    else {
      const { sendHTML } = await import("./telegram.js");
      await sendHTML(text);
    }
  } catch { /* a notification never breaks the evolution */ }
  return v;
}

/**
 * Evolution history for the dashboard / CLI — most recent first.
 * @returns {Array<{ts,type,positions,metric_before,changes,rationale}>}
 */
export function getEvolutionHistory({ limit = 20 } = {}) {
  const evs = load().evolutions || [];
  return evs.slice(-limit).reverse();
}

// ─── Helpers ───────────────────────────────────────────────────

function isFiniteNum(n) {
  return typeof n === "number" && isFinite(n);
}

function avg(arr) {
  return arr.reduce((s, x) => s + x, 0) / arr.length;
}

function percentile(arr, p) {
  const sorted = [...arr].sort((a, b) => a - b);
  const idx = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

/** Move current toward target by at most maxChange fraction. */
function nudge(current, target, maxChange) {
  const delta = target - current;
  const maxDelta = Math.abs(current) * maxChange;
  if (Math.abs(delta) <= maxDelta) return target;
  return current + Math.sign(delta) * maxDelta;
}

function stddev(arr) {
  if (arr.length < 2) return 0;
  const m = avg(arr);
  return Math.sqrt(arr.reduce((s, x) => s + (x - m) ** 2, 0) / (arr.length - 1));
}

/** Standardized mean difference (Cohen's-d-ish) between two samples. */
function effectSize(a, b) {
  if (a.length < 2 || b.length < 2) return 0;
  const pooled = Math.sqrt((stddev(a) ** 2 + stddev(b) ** 2) / 2);
  if (pooled === 0) return 0;
  return (avg(a) - avg(b)) / pooled;
}

/**
 * Classify a closed position into a learnable outcome — the objective the
 * evolution + lessons machinery should optimize. Critically NOT pnl-sign: a
 * break-even fee-death (our dominant failure) must NOT count as success.
 *
 * @returns {"success"|"failure"|"neutral"}
 */
export function classifyOutcome(perf) {
  const pnl = isFiniteNum(perf?.pnl_pct) ? perf.pnl_pct : null;
  if (pnl == null) return "neutral";
  const feeYield = perf.initial_value_usd > 0
    ? ((perf.fees_earned_usd || 0) / perf.initial_value_usd) * 100
    : 0;
  const fam = exitFamilyOf(perf);
  const isFeeDeath = fam === "low_yield";
  const isStopLoss = fam === "stop_loss" || fam === "young_stop" || fam === "hold_limit" || fam === "probation_stop" || fam === "grace_backstop"; // hold_limit = the -25 % limit on a held thin-pool position; probation_stop = the first-entry probation
  const isOorCollapse = (fam === "oor_below" || fam === "oor_other" || fam === "crash" || fam === "rug") && pnl < 0;
  // TVL-floor exit: the pool died under the position. A loss there is a failure; a close at or
  // above zero is noise — never a success / PREFER lesson for a pool that drained below $10k.
  // Flow guard (operator-armed flow stop, flow-guard.js) reads the same way: a downside exit the
  // operator asked for — a loss is a failure, a close at or above zero is noise, never a PREFER.
  const isTvlFloor = fam === "tvl_floor" || fam === "flow_guard";
  const rangeEff = isFiniteNum(perf.range_efficiency) ? perf.range_efficiency : 100;

  // Failure: bad exit or material loss.
  if (isStopLoss || pnl <= -5 || (isFeeDeath && feeYield < 1) || isOorCollapse || (isTvlFloor && pnl < 0) || (rangeEff < 30 && pnl < 0)) {
    return "failure";
  }
  if (isTvlFloor) return "neutral";
  // Success: real economic value AND not a fee-death exit. A close that settled at or
  // below zero is never a success, whatever it earned in fees on the way (2026-10-09:
  // QI-SOL trailing TP, fees >= 2% of capital, settled -0.42% -> "PREFER" lesson).
  if (pnl > 0 && !isFeeDeath && (pnl >= 2 || feeYield >= 2)) return "success";
  // Tiny break-even round-trips / marginal fee-deaths = noise (excluded from learning).
  return "neutral";
}

/** Partition perf records into success/failure/neutral buckets. */
function outcomeGroups(perfData) {
  const successes = [], failures = [], neutrals = [];
  for (const p of perfData) {
    const c = classifyOutcome(p);
    (c === "success" ? successes : c === "failure" ? failures : neutrals).push(p);
  }
  return { successes, failures, neutrals };
}

/** Rolling success-rate (success / decisive) over a window — the evolution's own KPI. */
function successRate(perfData) {
  const { successes, failures } = outcomeGroups(perfData);
  const decisive = successes.length + failures.length;
  return decisive > 0 ? successes.length / decisive : null;
}

/** Closes per day across a window's recorded_at timestamps (throughput proxy). */
function closesPerDay(perfData) {
  const ts = perfData.map((p) => Date.parse(p.recorded_at)).filter(Number.isFinite).sort((a, b) => a - b);
  if (ts.length < 2) return null;
  const days = (ts[ts.length - 1] - ts[0]) / 86_400_000;
  return days > 0 ? ts.length / days : null;
}

function roundFor(key, val) {
  if (key === "minFeeActiveTvlRatio") return Number(val.toFixed(2));
  return Math.round(val);
}

/** P6: push a performance-derived lesson with dedup (collapse near-identical
 *  rules) and a cap (drop oldest, never pinned/manual/evolution lessons). */
function pushPerformanceLesson(data, lesson) {
  const key = (l) => lessonDedupKey(l.rule);
  const k = key(lesson);
  const ex = data.lessons.find((l) => l.sourceType === "performance" && key(l) === k);
  if (ex) {
    ex.created_at = lesson.created_at;
    ex.seen_count = (ex.seen_count || 1) + 1;
    if (isFiniteNum(lesson.confidence)) ex.confidence = Math.max(ex.confidence || 0, lesson.confidence);
    return;
  }
  data.lessons.push(lesson);
  const perfLessons = data.lessons.filter((l) => l.sourceType === "performance" && !l.pinned);
  if (perfLessons.length > MAX_AUTO_LESSONS) {
    const toDrop = new Set(
      [...perfLessons]
        .sort((a, b) => new Date(a.created_at) - new Date(b.created_at))
        .slice(0, perfLessons.length - MAX_AUTO_LESSONS)
    );
    archiveHistory("lessons-auto", [...toDrop], { tsField: "created_at" });
    data.lessons = data.lessons.filter((l) => !toDrop.has(l));
  }
}

// ─── Manual Lessons ────────────────────────────────────────────

/**
 * Add a manual lesson (e.g. from operator observation).
 *
 * @param {string}   rule
 * @param {string[]} tags
 * @param {Object}   opts
 * @param {boolean}  opts.pinned - Always inject regardless of cap
 * @param {string}   opts.role   - "SCREENER" | "MANAGER" | "GENERAL" | null (all roles)
 */
export function addLesson(rule, tags = [], { pinned = false, role = null } = {}) {
  const safeRule = sanitizeLessonText(rule);
  if (!safeRule) return;
  const data = load();
  const lesson = {
    id: Date.now(),
    rule: safeRule,
    tags,
    outcome: "manual",
    sourceType: tags.includes("self_tune") || tags.includes("config_change") ? "config_change" : "manual",
    pinned: !!pinned,
    role: role || null,
    created_at: new Date().toISOString(),
  };
  data.lessons.push(lesson);
  save(data);
  log("lessons", `Manual lesson added${pinned ? " [PINNED]" : ""}${role ? ` [${role}]` : ""}: ${safeRule}`);
  void pushHiveLesson(lesson);
}

/**
 * Pin a lesson by ID — pinned lessons are always injected regardless of cap.
 */
export function pinLesson(id) {
  const data = load();
  const lesson = data.lessons.find((l) => l.id === id);
  if (!lesson) return { found: false };
  lesson.pinned = true;
  save(data);
  log("lessons", `Pinned lesson ${id}: ${lesson.rule.slice(0, 60)}`);
  return { found: true, pinned: true, id, rule: lesson.rule };
}

/**
 * Unpin a lesson by ID.
 */
export function unpinLesson(id) {
  const data = load();
  const lesson = data.lessons.find((l) => l.id === id);
  if (!lesson) return { found: false };
  lesson.pinned = false;
  save(data);
  return { found: true, pinned: false, id, rule: lesson.rule };
}

/**
 * List lessons with optional filters — for agent browsing via Telegram.
 */
export function listLessons({ role = null, pinned = null, tag = null, limit = 30, full = false } = {}) {
  const data = load();
  let lessons = [...data.lessons];
  const operatorIds = operatorLessonIds(data);

  if (pinned !== null) lessons = lessons.filter((l) => !!l.pinned === pinned);
  if (role)            lessons = lessons.filter((l) => !l.role || l.role === role);
  if (tag)             lessons = lessons.filter((l) => l.tags?.includes(tag));

  return {
    total: lessons.length,
    lessons: lessons.slice(-limit).map((l) => ({
      id: l.id,
      rule: full ? l.rule : l.rule.slice(0, 120),
      tags: l.tags,
      outcome: l.outcome,
      pinned: !!l.pinned,
      role: l.role || "all",
      created_at: full ? l.created_at : l.created_at?.slice(0, 10),
      // derived from an operator position: kept in the store, left out of every prompt
      ...(operatorIds.has(l.id) && l.sourceType === "performance" && !l.pinned ? { operator_derived: true } : {}),
    })),
  };
}

/**
 * Remove lessons matching a keyword in their rule text (case-insensitive).
 */
export function removeLessonsByKeyword(keyword) {
  const data = load();
  const before = data.lessons.length;
  const kw = keyword.toLowerCase();
  data.lessons = data.lessons.filter((l) => !l.rule.toLowerCase().includes(kw));
  save(data);
  return before - data.lessons.length;
}

/**
 * Clear ALL lessons (keeps performance data).
 */
export function clearAllLessons() {
  const data = load();
  const count = data.lessons.length;
  data.lessons = [];
  save(data);
  return count;
}

/**
 * Clear ALL performance records.
 */
export function clearPerformance() {
  const data = load();
  const count = data.performance.length;
  data.performance = [];
  save(data);
  return count;
}

// ─── Lesson Retrieval ──────────────────────────────────────────

// Tags that map to each agent role — used for role-aware lesson injection
const ROLE_TAGS = {
  SCREENER: ["screening", "narrative", "strategy", "deployment", "token", "volume", "entry", "bundler", "holders", "organic"],
  MANAGER:  ["management", "risk", "oor", "fees", "position", "hold", "close", "pnl", "rebalance", "claim"],
  GENERAL:  [], // all lessons
};

// ── Operator-derived lessons (lesson-owner.js) ──────────────────────────────────────
// The perf record has `adopted` but not `strategy_source`, so telling a recovered bot deploy
// from an operator position needs the position registry. index.js registers its accessor at
// boot (setLessonOwnerResolver); recordPerformance falls back to a lazy import of state.js.
let _trackedResolver = null;
let _performanceObserver = null;
/** index.js: one call with every new performance record, after it was stored (position agent tripwire). */
export function setPerformanceObserver(fn) { _performanceObserver = typeof fn === "function" ? fn : null; }

export function setLessonOwnerResolver(fn) {
  _trackedResolver = typeof fn === "function" ? fn : null;
}
async function lessonOwnerResolver(rec) {
  if (_trackedResolver || rec?.adopted !== true) return _trackedResolver;
  try {
    const S = await import("./state.js");
    // Read-only lookup: called for every adopted perf record, it must not mark closed rows for persistence (P2).
    if (typeof S.peekTrackedPosition === "function") _trackedResolver = S.peekTrackedPosition;
    else if (typeof S.getTrackedPosition === "function") _trackedResolver = S.getTrackedPosition;
  } catch { /* no registry → the record alone decides */ }
  return _trackedResolver;
}

let _operatorLessonCache = { key: null, ids: new Set() };
/** Ids of stored lessons derived from operator records only (cached per store shape). */
function operatorLessonIds(data) {
  const lessons = data.lessons || [];
  const perf = data.performance || [];
  const seen = lessons.reduce((n, l) => n + (l?.sourceType === "performance" && !l.pinned ? (Number(l.seen_count) || 1) : 0), 0);
  const key = `${perf.length}|${lessons.length}|${seen}|${perf[perf.length - 1]?.position ?? ""}|${_trackedResolver ? 1 : 0}`;
  if (_operatorLessonCache.key === key) return _operatorLessonCache.ids;
  let ids = new Set();
  try {
    ids = operatorDerivedLessonIds(lessons, perf, {
      deriveRule: (rec) => derivLesson(rec)?.rule ?? null,
      resolveTracked: _trackedResolver,
    });
  } catch (e) {
    log("lessons_warn", `[LESSONS] operator-lesson filter failed (nothing hidden): ${e.message}`);
  }
  _operatorLessonCache = { key, ids };
  return ids;
}

/** Ids of the stored lessons getLessonsForPrompt leaves out (operator-derived). Read-only. */
export function getOperatorDerivedLessonIds() {
  return new Set(operatorLessonIds(load()));
}

/**
 * Get lessons formatted for injection into the system prompt.
 * Structured injection with three tiers:
 *   1. Pinned        — always injected, up to PINNED_CAP
 *   2. Role-matched  — lessons tagged for this agentType, up to ROLE_CAP
 *   3. Recent        — fill remaining slots up to RECENT_CAP
 *
 * @param {Object} opts
 * @param {string} [opts.agentType]  - "SCREENER" | "MANAGER" | "GENERAL"
 * @param {number} [opts.maxLessons] - Override total cap (default 35)
 */
export function getLessonsForPrompt(opts = {}) {
  // Support legacy call signature: getLessonsForPrompt(20)
  if (typeof opts === "number") opts = { maxLessons: opts };

  const { agentType = "GENERAL", maxLessons } = opts;

  const stored = load();
  if (stored.lessons.length === 0) return null;
  // Lessons derived from operator positions stay in the store but never reach a prompt.
  const hidden = operatorLessonIds(stored);
  // Pinned / manual ones are never filtered for that reason, but any lesson that argues from the
  // bot-holder share or its removed limits is (operator, 2026-12-29; bot-share.js).
  const isHidden = (l) => (hidden.has(l.id) && l.sourceType === "performance" && !l.pinned) || mentionsBotShare(l.rule);
  const data = { ...stored, lessons: stored.lessons.filter((l) => !isHidden(l)) };

  // Smaller caps for automated cycles — they don't need the full lesson history
  const isAutoCycle = agentType === "SCREENER" || agentType === "MANAGER";
  const PINNED_CAP  = isAutoCycle ? 5  : 10;
  const ROLE_CAP    = isAutoCycle ? 6  : 15;
  const RECENT_CAP  = maxLessons ?? (isAutoCycle ? 10 : 35);

  const outcomePriority = { bad: 0, poor: 1, failed: 1, good: 2, worked: 2, manual: 1, neutral: 3, evolution: 2 };
  const byPriority = (a, b) => (outcomePriority[a.outcome] ?? 3) - (outcomePriority[b.outcome] ?? 3);

  // ── Tier 1: Pinned ──────────────────────────────────────────────
  // Respect role even for pinned lessons — a pinned SCREENER lesson shouldn't pollute MANAGER
  const pinned = data.lessons
    .filter((l) => l.pinned && (!l.role || l.role === agentType || agentType === "GENERAL"))
    .sort(byPriority)
    .slice(0, PINNED_CAP);

  const usedIds = new Set(pinned.map((l) => l.id));

  // ── Tier 2: Role-matched ────────────────────────────────────────
  const roleTags = ROLE_TAGS[agentType] || [];
  const roleMatched = data.lessons
    .filter((l) => {
      if (usedIds.has(l.id)) return false;
      // Include if: lesson has no role restriction OR matches this role
      const roleOk = !l.role || l.role === agentType || agentType === "GENERAL";
      // Include if: lesson has role-relevant tags OR no tags (general)
      const tagOk  = roleTags.length === 0 || !l.tags?.length || l.tags.some((t) => roleTags.includes(t));
      return roleOk && tagOk;
    })
    .sort(byPriority)
    .slice(0, ROLE_CAP);

  roleMatched.forEach((l) => usedIds.add(l.id));

  // ── Tier 3: Recent fill ─────────────────────────────────────────
  const remainingBudget = RECENT_CAP - pinned.length - roleMatched.length;
  const recent = remainingBudget > 0
    ? data.lessons
        .filter((l) => !usedIds.has(l.id))
        .sort((a, b) => (b.created_at || "").localeCompare(a.created_at || ""))
        .slice(0, remainingBudget)
    : [];

  const selected = [...pinned, ...roleMatched, ...recent];
  const shared = getSharedLessonsForPrompt({
    agentType,
    maxLessons: isAutoCycle ? 4 : 6,
  })?.split("\n").filter((line) => !mentionsBotShare(line)).join("\n");
  if (selected.length === 0 && !shared) return null;

  const sections = [];
  if (pinned.length)      sections.push(`── PINNED (${pinned.length}) ──\n` + fmt(pinned));
  if (roleMatched.length) sections.push(`── ${agentType} (${roleMatched.length}) ──\n` + fmt(roleMatched));
  if (recent.length)      sections.push(`── RECENT (${recent.length}) ──\n` + fmt(recent));
  if (shared)             sections.push(`── HIVEMIND ──\n${shared}`);

  return sections.join("\n\n");
}

function fmt(lessons) {
  return lessons.map((l) => {
    const date = l.created_at ? l.created_at.slice(0, 16).replace("T", " ") : "unknown";
    const pin  = l.pinned ? "📌 " : "";
    return `${pin}[${l.outcome.toUpperCase()}] [${date}] ${l.rule}`;
  }).join("\n");
}

/**
 * Get individual performance records filtered by time window.
 * Tool handler: get_performance_history
 *
 * @param {Object} opts
 * @param {number} [opts.hours=24]   - How many hours back to look
 * @param {number} [opts.limit=50]   - Max records to return
 */
/** Full raw performance array (used by threshold evolution). */
export function getAllPerformance() {
  return load().performance || [];
}

// ─── Episodic Deploy Retrieval (FinMem-style, plan handoff) ───────────
//
// Generic distilled "lessons" tell the screener rules ("AVOID pools with
// volatility=X"). This instead retrieves the K most SIMILAR past deploys by
// pool profile and shows their REAL outcomes — closer to how FinMem-style
// agents use episodic memory: "you've seen this shape before, here's what
// happened" rather than a distilled rule. Complements, doesn't replace,
// getLessonsForPrompt.

const SIMILARITY_FEATURES = [
  // [key on perf record, transform, weight]
  { key: "entry_mcap",     log: true,  weight: 1.0 },
  { key: "entry_tvl",      log: true,  weight: 1.0 },
  { key: "volatility",     log: false, weight: 1.0 },
  { key: "fee_tvl_ratio",  log: false, weight: 1.0 },
  { key: "organic_score",  log: false, weight: 0.8 },
  { key: "token_age_hours", log: true, weight: 0.6 },
];

// Rough population scales used only to bring raw feature values onto a
// comparable footing before distance is computed (min-max-ish via log +
// divisor, not a fitted model — same "transparent classifier" spirit as
// organic-momentum.js). Missing values are handled by dimension-dropping +
// reweighting, not imputation, so a bad divisor here only softens the
// dimension's contribution rather than corrupting it.
const FEATURE_SCALE = {
  entry_mcap: 16,       // ln($) typically spans ~9 (10k) .. 18 (65M) => /16 compresses to ~0.5-1.1
  entry_tvl: 12,        // ln($) typically spans ~7 (1k) .. 13 (450k)
  volatility: 5,        // volatility already ~0-5+ scale (see bins_below formula)
  fee_tvl_ratio: 0.5,   // typically 0-1+ range
  organic_score: 100,   // 0-100 scale
  token_age_hours: 6,   // ln(hours) typically spans 0 (1h) .. 9 (8000h)
};

function toFeatureValue(raw, log) {
  if (raw == null) return null;
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  if (!log) return n;
  return Math.log(Math.max(n, 1e-6) + 1); // log1p-ish, stable for n<=0
}

/**
 * Normalized distance (0 = identical, larger = more different) between a
 * candidate feature snapshot and a past performance record. Missing
 * dimensions on either side are skipped and the remaining weights
 * renormalized (no imputation — never fabricate a feature value).
 * @returns {{dist:number, usedWeight:number} | null} null if <2 usable dims
 */
function featureDistance(candidateFeatures, perf) {
  let sumSq = 0;
  let usedWeight = 0;
  let usableDims = 0;
  for (const f of SIMILARITY_FEATURES) {
    const cRaw = candidateFeatures[f.key];
    const pRaw = perf[f.key];
    const c = toFeatureValue(cRaw, f.log);
    const p = toFeatureValue(pRaw, f.log);
    if (c == null || p == null) continue; // skip dimension — reweight below
    const scale = FEATURE_SCALE[f.key] || 1;
    const diff = (c - p) / scale;
    sumSq += f.weight * diff * diff;
    usedWeight += f.weight;
    usableDims++;
  }
  if (usableDims < 2) return null; // too few comparable dimensions to trust
  return { dist: Math.sqrt(sumSq / usedWeight), usableDims };
}

/** Human "Nd ago" / "Nh ago" render from an ISO timestamp. */
function formatWhenAgo(iso) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "unknown";
  const ms = Date.now() - t;
  if (ms < 0) return "just now";
  const hours = ms / 3_600_000;
  if (hours < 1) return `${Math.max(1, Math.round(ms / 60_000))}m ago`;
  if (hours < 48) return `${Math.round(hours)}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

/** Trim + tidy a close_reason for compact display. */
function trimCloseReason(reason, maxLen = 40) {
  if (!reason) return null;
  const s = String(reason).trim();
  return s.length > maxLen ? `${s.slice(0, maxLen - 1)}…` : s;
}

/**
 * Retrieve the K most similar past deploys to a candidate pool, by pool
 * profile (entry_mcap, entry_tvl, volatility, fee_tvl_ratio, organic_score,
 * token age), recency-weighted on ties. Pure function over getAllPerformance().
 *
 * @param {Object} candidate - condensed pool object (mcap, active_tvl/tvl,
 *        volatility, fee_active_tvl_ratio, organic_score, token_age_hours)
 * @param {Object} [opts]
 * @param {number} [opts.k=3]
 * @returns {Array<{pool_name, when, outcome, pnl_pct, minutes_held, close_reason, similarity}>}
 */
export function getSimilarDeploys(candidate, { k = 3 } = {}) {
  if (!candidate) return [];
  const perf = getAllPerformance();
  if (!perf.length) return [];

  const candidateFeatures = {
    entry_mcap: candidate.mcap ?? candidate.entry_mcap ?? null,
    entry_tvl: candidate.active_tvl ?? candidate.tvl ?? candidate.entry_tvl ?? null,
    volatility: candidate.volatility ?? null,
    fee_tvl_ratio: candidate.fee_active_tvl_ratio ?? candidate.fee_tvl_ratio ?? null,
    organic_score: candidate.organic_score ?? null,
    token_age_hours: candidate.token_age_hours ?? null,
  };

  const now = Date.now();
  const scored = [];
  for (const rec of perf) {
    if (!Number.isFinite(rec.pnl_pct)) continue; // need a real outcome to show
    const d = featureDistance(candidateFeatures, rec);
    if (!d) continue;
    // Recency weight breaks near-ties toward the current strategy era —
    // small, monotonic nudge, not a hard override (half-life ~30 days).
    const ageMs = now - (Date.parse(rec.recorded_at) || now);
    const ageDays = Math.max(0, ageMs / 86_400_000);
    const recencyPenalty = Math.log(1 + ageDays) * 0.015;
    scored.push({ rec, dist: d.dist + recencyPenalty, rawDist: d.dist });
  }
  if (scored.length < 2) return []; // n<2 usable — don't fabricate signal

  scored.sort((a, b) => a.dist - b.dist);
  const top = scored.slice(0, Math.max(1, k));

  // Similarity in [0,1]: 1 = identical, decaying smoothly with distance.
  return top.map(({ rec, rawDist }) => ({
    pool_name: rec.pool_name || rec.pool || "?",
    when: formatWhenAgo(rec.recorded_at),
    outcome: classifyOutcome(rec),
    pnl_pct: Number.isFinite(rec.pnl_pct) ? Math.round(rec.pnl_pct * 10) / 10 : null,
    minutes_held: Number.isFinite(rec.minutes_held) ? Math.round(rec.minutes_held) : null,
    close_reason: trimCloseReason(rec.close_reason),
    exit_family: exitFamilyOf(rec),
    similarity: Math.round((1 / (1 + rawDist)) * 100) / 100,
  }));
}

const EXIT_FAMILY_WORDS = {
  young_stop: "young-token stop", low_yield: "low yield", oor_below: "out of range below", oor_above: "out of range above",
  oor_above_unfilled: "never filled, price above", oor_other: "out of range", tvl_floor: "pool TVL exit", hold_limit: "hold limit",
  probation_stop: "first-entry stop", manual: "closed by the operator", external: "closed outside the bot", llm: "closed by the model", other: "other reason",
};

/**
 * Compact 1-2 line render for the candidate block — the FinMem-style episodic
 * summary: "you've deployed into pools like this N times; here's what
 * happened". Returns null when <2 usable similar records (don't fabricate
 * signal from n=1, matches getSimilarDeploys' own floor).
 *
 * @param {Object} candidate - condensed pool object (see getSimilarDeploys)
 * @param {Object} [opts]
 * @param {number} [opts.k=3]
 * @returns {string|null}
 */
export function formatSimilarDeploysLine(candidate, { k = 3 } = {}) {
  const similar = getSimilarDeploys(candidate, { k });
  if (similar.length < 2) return null;

  const counts = { success: 0, failure: 0, neutral: 0 };
  for (const s of similar) counts[s.outcome] = (counts[s.outcome] || 0) + 1;

  const parts = [];
  if (counts.failure) {
    // How they ended, by exit family. Every failure used to be called "fee-death", stop losses included.
    const how = new Map();
    for (const s of similar) if (s.outcome === "failure") how.set(s.exit_family, (how.get(s.exit_family) || 0) + 1);
    parts.push(`${counts.failure} failure${counts.failure > 1 ? "s" : ""} (${[...how].map(([f, n]) => `${n > 1 ? `${n}x ` : ""}${EXIT_FAMILY_WORDS[f] || String(f).replace(/_/g, " ")}`).join(", ")})`);
  }
  if (counts.success) {
    const successPnls = similar.filter((s) => s.outcome === "success").map((s) => s.pnl_pct).filter((n) => Number.isFinite(n));
    const avgSuccessPnl = successPnls.length ? Math.round(avg(successPnls) * 10) / 10 : null;
    parts.push(`${counts.success} success${avgSuccessPnl != null ? ` +${avgSuccessPnl}%` : ""}`);
  }
  if (counts.neutral) parts.push(`${counts.neutral} neutral`);

  const nearest = similar[0];
  const nearestPnl = nearest.pnl_pct != null ? `${nearest.pnl_pct >= 0 ? "+" : ""}${nearest.pnl_pct}%` : "?";
  const nearestReason = nearest.close_reason ? ` ${nearest.close_reason}` : "";

  return `similar_past: ${similar.length} like this → ${parts.join(", ")} | nearest: ${nearest.pool_name} ${nearest.when} ${nearestPnl}${nearestReason}`;
}

export function getPerformanceHistory({ hours = 24, limit = 50 } = {}) {
  const data = load();
  const p = data.performance;

  if (p.length === 0) return { positions: [], count: 0, hours };

  const cutoff = new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();

  const filtered = p
    .filter((r) => r.recorded_at >= cutoff)
    .slice(-limit)
    .map((r) => ({
      pool_name: r.pool_name,
      pool: r.pool,
      strategy: r.strategy,
      adopted: r.adopted === true, // true = the operator opened it (owner-tag.js)
      pnl_usd: r.pnl_usd,
      pnl_pct: r.pnl_pct,
      // Explicit-unit fields (v3 records): SOL and real USD, never solMode-dependent.
      pnl_sol: r.pnl_sol ?? null,
      pnl_usd_true: r.pnl_usd_true ?? null,
      fees_sol_true: r.fees_sol_true ?? null,
      fees_usd_true: r.fees_usd_true ?? null,
      fees_earned_usd: r.fees_earned_usd,
      range_efficiency: r.range_efficiency,
      minutes_held: r.minutes_held,
      close_reason: r.close_reason,
      closed_at: r.recorded_at,
    }));

  const totalPnl = filtered.reduce((s, r) => s + (r.pnl_usd ?? 0), 0);
  const wins = filtered.filter(isWinningRecord).length;

  return {
    hours,
    count: filtered.length,
    total_pnl_usd: Math.round(totalPnl * 100) / 100,
    win_rate_pct: filtered.length > 0 ? Math.round((wins / filtered.length) * 100) : null,
    positions: filtered,
  };
}

function isFeeDeathReason(reason) {
  return /yield/.test(String(reason || "").toLowerCase());
}

// A win is a positive result in the record's most precise unit. The legacy pnl_usd is
// rounded to 2 decimals, which under solMode is hundredths of a SOL: a +0.0046 SOL close
// read as 0.00 and was counted as "not a win" (24h win rate 53% for 27 winners in 30).
export function isWinningRecord(r) {
  const sol = r?.pnl_sol;
  if (sol != null && Number.isFinite(Number(sol))) return Number(sol) > 0;
  return Number(r?.pnl_usd) > 0;
}

/**
 * Get performance stats summary.
 */
export function getPerformanceSummary() {
  const data = load();
  const p = data.performance;

  if (p.length === 0) return null;

  const totalPnl = p.reduce((s, x) => s + x.pnl_usd, 0);
  const avgPnlPct = p.reduce((s, x) => s + x.pnl_pct, 0) / p.length;
  const avgRangeEfficiency = p.reduce((s, x) => s + x.range_efficiency, 0) / p.length;
  const wins = p.filter(isWinningRecord).length;

  // P1/dashboard: outcome breakdown by the corrected objective (not pnl-sign).
  const { successes, failures, neutrals } = outcomeGroups(p);
  const feeDeaths = p.filter((x) => String(x.close_reason || "").toLowerCase().includes("yield")).length;
  const decisive = successes.length + failures.length;
  const recentRate = successRate(p.slice(-RECENCY_WINDOW));

  return {
    total_positions_closed: p.length,
    total_pnl_usd: Math.round(totalPnl * 100) / 100,
    // Records that state their SOL result (pnl_usd holds SOL or USD depending on the record's age).
    total_pnl_sol: Math.round(p.reduce((s, x) => s + (isFiniteNum(x.pnl_sol) ? x.pnl_sol : 0), 0) * 1e4) / 1e4,
    total_pnl_sol_records: p.filter((x) => isFiniteNum(x.pnl_sol)).length,
    avg_pnl_pct: Math.round(avgPnlPct * 100) / 100,
    avg_range_efficiency_pct: Math.round(avgRangeEfficiency * 10) / 10,
    win_rate_pct: Math.round((wins / p.length) * 100), // legacy pnl-sign rate
    outcome_breakdown: {
      success: successes.length,
      failure: failures.length,
      neutral: neutrals.length,
      success_rate_pct: decisive > 0 ? Math.round((successes.length / decisive) * 100) : null,
      fee_death_rate_pct: Math.round((feeDeaths / p.length) * 100),
      recent_success_rate_pct: recentRate != null ? Math.round(recentRate * 100) : null,
    },
    threshold_drift: getThresholdDrift(),
    evolution_recent: getEvolutionHistory({ limit: 5 }),
    total_lessons: data.lessons.length,
    fee_efficiency_validation: analyzeFeeEfficiencyOutcomes(p),
    organic_momentum_validation: analyzeOrganicMomentumOutcomes(p),
  };
}

/**
 * Current evolved screening floors vs their baselines — a "how far has the
 * agent drifted, and is it self-correcting?" view for the dashboard.
 */
export function getThresholdDrift() {
  let uc = {};
  try { if (fs.existsSync(USER_CONFIG_PATH)) uc = JSON.parse(fs.readFileSync(USER_CONFIG_PATH, "utf8")); } catch { /* ignore */ }
  const drift = {};
  for (const [key, baseline] of Object.entries(EVOLVE_BASELINES)) {
    const current = uc[key] ?? baseline;
    drift[key] = {
      baseline,
      current,
      bounds: EVOLVE_BOUNDS[key],
      x_baseline: baseline ? Math.round((current / baseline) * 100) / 100 : null,
    };
  }
  return { ...drift, last_evolved: uc._lastEvolved ?? null, positions_at_evolution: uc._positionsAtEvolution ?? null };
}
