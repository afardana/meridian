import { writeUserConfigAtomic } from "../user-config-io.js"; // atomic user-config.json write (update_config)
import { withActivity, isDraining } from "../tx-activity.js"; // in-flight count for /command/health + shutdown (D2)
import { exitSwapEarlyEnabled, createEarlyExitSwap, unwrapSettled, processEarlySwapAfterFailedClose, swapSolReceivedRaw } from "../exit-swap-early.js"; // exit swap before the bookkeeping (efficiency S3)
import { getPoolDetail, getTopCandidates, getTopPerformerHint, getMinTxPerMinForTimeframe, rateMinutes, RUG_FLOOR_TVL, quoteTokenRejectReason } from "./screening.js";
import {
  getActiveBin,
  deployPosition,
  getMyPositions,
  getWalletPositions,
  getPositionPnl,
  claimFees,
  closePosition,
  rebalancePosition,
  searchPools,
  runupPreflight,
  trackLandedRunup,
  straddleBuyPreCheck,
  requestPositionDiscovery,
  waitForPositionReadsIdle,
  proOpenCheck,
} from "./dlmm.js";
import { noteProPool } from "../venues/dlmm-pro/venue.js";
import { isProRow, proDeploys, proPoolReject, rowBinStep, PRO_MAX_PRICE_STEP_PCT } from "../venues/dlmm-pro/screen.js"; // DLMM Pro pools (plan 21, release C)
import { PRO_OPEN_RENT_SOL } from "../venues/dlmm-pro/open.js";
import { ownOpensProblem, unsettledOwnOpen } from "../venues/dlmm-pro/own-opens.js";
import { positionNftReason } from "../token-amount.js";
import { getWalletBalances, swapToken, getSwapQuote, readWalletMintBalance, fetchJupiterBuildQuote, getConnection, getWallet, fetchSwapTxOutcome, tokenHistoryHas } from "./wallet.js";
import { jupiterBuildShadowMode, createBuildShadowChain, settleBuildShadowSwap } from "../jupiter-build-shadow.js";
import { waitForCloseTokens, shouldWaitForCloseTokens, remainderUsd, remainderAboveCeilingMessage, fmtTokens, STRICT_EXIT_SWAP_LABELS, resolveExitSwapToken } from "../exit-swap-wait.js";
import { getSolPriceUsd, isSolPriceStale } from "../sol-price.js";
import { getCachedSymbol, getJupiterPrices } from "./pnl.js";
import { studyTopLPers } from "./study.js";
import { addLesson, clearAllLessons, clearPerformance, removeLessonsByKeyword, getPerformanceHistory, pinLesson, unpinLesson, listLessons, classifyOutcome, getAllPerformance, exitFamilyOf, amendExitSwapBuildShadow } from "../lessons.js";
import { countPositionsTowardCap, positionReadProblem } from "../position-cap.js";
import { proManaged } from "../venues/dlmm-pro/venue.js";
import { holdOverrideActive, describeHoldOverride } from "../hold-override.js";
import { tokenCreatedFromPoolRow, isValidYoungTokenHours } from "../hold-thin-limit.js";
import { isValidTvlDistressValue, TVL_DISTRESS_NUMERIC_KEYS } from "../tvl-floor-distress.js";
import { canonicalShape } from "../bin-shape.js";
import { isValidTvlLiquidityValue, TVL_LIQUIDITY_NUMERIC_KEYS } from "../tvl-floor-liquidity.js";
import { minDeployAmountSol, stripCallerDeployTags, applyLowConvictionSize } from "../deploy-sizing.js";
import { setPositionInstruction, getTrackedPosition, peekTrackedPosition, getTrackedPositions, getDeferredExitSwaps, recordDeferredExitSwap, clearDeferredExitSwap, flushState, PROFIT_GRACE_STOP_LOSS_MODES, stampOpenTvlLanes } from "../state.js";
import { simulatePnlCurve } from "../pnl-curve.js";
import { simulatePool } from "../pool-simulator.js";
import { predictRangeSurvival, binsToRangePct } from "../range-survival.js";

import { getPoolMemory, addPoolNote } from "../pool-memory.js";
import { addStrategy, listStrategies, getStrategy, setActiveStrategy, removeStrategy } from "../strategy-library.js";
import { addToBlacklist, removeFromBlacklist, listBlacklist } from "../token-blacklist.js";
import { blockDev, unblockDev, listBlockedDevs } from "../dev-blocklist.js";
import { addSmartWallet, removeSmartWallet, listSmartWallets, checkSmartWalletsOnPool } from "../smart-wallets.js";
import { getTokenInfo, getTokenHolders, getTokenNarrative } from "./token.js";
import { gatewayEnv } from "../llm-fallback.js";
import { GATEWAY_ROLE_ID, gatewayRoleConfigured, gatewayRoleProblem, isGatewayRoleModel } from "../llm-router.js";
import { config, FALLBACK_LLM_MODEL, reloadScreeningThresholds, MIN_SAFE_BINS_BELOW, binsBelowCap, deployBinsBelowLimit, PLAYSTYLE_PRESETS } from "../config.js";
import { getRecentDecisions } from "../decision-log.js";
import { decisionWithoutBotShare, mentionsBotShare } from "../bot-share.js";
import fs from "fs";
import { execSync, spawn } from "child_process";
import { REPO_ROOT, dataPath } from "../repo-root.js";

const USER_CONFIG_PATH = dataPath("user-config.json");
const GMGN_CONFIG_PATH = dataPath("gmgn-config.json");
const POOL_DISCOVERY_BASE = "https://pool-discovery-api.datapi.meteora.ag";
const MIN_VOLATILITY_TIMEFRAME = "30m";
const TIMEFRAME_MINUTES = {
  "5m": 5,
  "30m": 30,
  "1h": 60,
  "2h": 120,
  "4h": 240,
  "12h": 720,
  "24h": 1440,
};
import { log, logAction } from "../logger.js";
import { isBaseMintOnCooldown, isPoolOnCooldown } from "../pool-memory.js";
import { fillDeployFacts, factsOfPoolRow } from "../deploy-facts.js";
import { narrativeForModel } from "../token-story.js";
import { marketPnlJsonReplacer } from "../market-pnl.js";
import { normalizeReauditSince, isSolMint } from "../close-audit.js";
import { firstEntryProbationConfig, FIRST_ENTRY_PROBATION_MODES } from "../first-entry-probation.js";
import { GRACE_BACKSTOP_UPDATE_MODES } from "../grace-backstop.js";
import { STRADDLE_DECISION_MODES } from "../straddle-decision.js";
import { SAME_TOKEN_POOL_PREFERENCES, deployRefusalOf, feeTierPct, higherFeePoolNote, noteDeployRefusal, notedTokenTx, passesOnToken, sameTokenPreference, txFloorScope, MIN_OWN_TX_PER_MIN, TX_FLOOR_SCOPES } from "../same-token-pool.js";
import { topSourceOf, topWindowsInput } from "../top-lists.js";
import { RUNUP_NUMERIC_KEYS, isValidRunupValue, runupEntryConfig, runupEntryPlan, runupEntryText, runupRangeNoteText, runupFallbackStamp, runupShadowStamp, runupShapeText, buyTooSmall, rangeIsBotsChoice } from "../runup-entry.js";
import { planText, planWide, wideEntryText, wideForBig, wideReplacesRunup, wideRequest } from "../wide-for-big.js";
import { deployRunupEntry, resolvePending, runupNoticeHtml } from "../runup-entry-deploy.js";
import { clearPending, hasPendingMint, isOpenOutcome, isSettling, newPendingProblem, pendingEntries, pendingHandle, pendingProblem } from "../runup-pending.js"; // purchases not settled yet
import { beginMintClose, beginMintSale, isMintBeingSold, isMintReserved, waitForMint } from "../mint-reservation.js";
import { mintKey, toolSpec, walletOps } from "../wallet-ops.js"; // operations that conflict run one after the other (exitRulesAlwaysOn)
import { exitRulesMode } from "../exit-watch.js";
import { settleTx, withDeadline } from "../tx-settle.js";
import { PublicKey } from "@solana/web3.js";
import { degenLaneConfig, degenSizeCap, isValidDegenValue, tvlLaneOf } from "../tvl-lane.js";
import { MAX_HOLD_MODES, nearestGridMinutes } from "../max-hold.js";
import { postStopCooldownConfig, postStopVerdict, POST_STOP_COOLDOWN_MODES } from "../post-stop-cooldown.js";
import { FRESH_LANE_MODES, isValidFreshLanePollSec, isValidFreshLaneTrackHours } from "../fresh-lane.js";
import { isValidPostCloseTrackEnabled, isValidPostCloseTrackHours } from "../post-close-track-config.js";
import { isValidLowYieldMinutes, isValidLowYieldCooldownHours } from "../low-yield-guard.js";
import { isValidExitFeeFloor } from "../exit-fee-floor.js";
import { notifyDeploy, notifyClose, notifySwap, notifyRebalance, sendHTML, escapeHTML, solscanTx } from "../telegram.js";
import { modeFor } from "../rule-mode.js";
import { fetchWithDeadline, POOL_DETAIL_TIMEOUT_MS } from "../http-deadline.js";

const SENSITIVE_CONFIG_KEYS = new Set([
  "gmgnApiKey",
  "hiveMindApiKey",
  "publicApiKey",
]);

function redactConfigValue(key, value) {
  if (key === "claudeCliFallbackModel" && gatewayRoleConfigured(config.llm)) return "(not shown)"; // the gateway's real id
  if (!SENSITIVE_CONFIG_KEYS.has(key)) return value;
  return typeof value === "string" && value ? "***redacted***" : value;
}

function redactAppliedConfig(applied) {
  return Object.fromEntries(
    Object.entries(applied || {}).map(([key, value]) => [key, redactConfigValue(key, value)]),
  );
}

const usd = (n) => `$${Math.floor(n).toLocaleString("en-US")}`; // down: a TVL just under a minimum must not read as equal to it

function numberOrNull(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function getVolatilityTimeframe(sourceTimeframe) {
  const source = String(sourceTimeframe || "").trim();
  const sourceMinutes = TIMEFRAME_MINUTES[source];
  const minMinutes = TIMEFRAME_MINUTES[MIN_VOLATILITY_TIMEFRAME];
  return sourceMinutes != null && sourceMinutes >= minMinutes ? source : MIN_VOLATILITY_TIMEFRAME;
}

function poolDetailTvl(pool) {
  return numberOrNull(pool?.tvl ?? pool?.active_tvl ?? pool?.liquidity);
}

function poolDetailBinStep(pool) {
  return numberOrNull(pool?.dlmm_params?.bin_step ?? pool?.pool_config?.bin_step);
}

function poolDetailFeeActiveTvlRatio(pool) {
  return numberOrNull(pool?.fee_active_tvl_ratio);
}

function poolDetailVolatility(pool) {
  return numberOrNull(pool?.volatility);
}

function poolDetailVolumeTvlRatio(pool, tvl) {
  const ratio = numberOrNull(pool?.volume_tvl_ratio);
  if (ratio != null) return ratio;
  const volume = numberOrNull(pool?.volume);
  if (tvl != null && tvl > 0 && volume != null) {
    return volume / tvl;
  }
  return null;
}

function poolDetailTxPerMin(pool, timeframe = config.screening.timeframe || "1h") {
  const direct = numberOrNull(pool?.tx_per_min);
  if (direct != null) return direct;
  const swapCount = numberOrNull(pool?.swap_count);
  // As at admission: a token younger than the window is measured over its own age.
  const tfMinutes = rateMinutes(TIMEFRAME_MINUTES[timeframe] || 60, pool?.token_x?.created_at);
  if (swapCount != null && tfMinutes > 0) {
    return swapCount / tfMinutes;
  }
  return null;
}

async function fetchFreshPoolDetail(poolAddress, timeframe = config.screening.timeframe || "5m", deadline = null) {
  const encodedTimeframe = encodeURIComponent(timeframe);
  const filter = encodeURIComponent(`pool_address=${poolAddress}`);
  const url = `${POOL_DISCOVERY_BASE}/pools?page_size=1&filter_by=${filter}&timeframe=${encodedTimeframe}`;
  // 5 s deadline (2026-12-01, efficiency review T1): also run by the straddle re-check inside the
  // management cycle; a timeout throws like any failed request (the deploy / straddle is refused).
  // `deadline` (previewDeploys): what is left of the preview's own budget, when that is less.
  const timeoutMs = deadline == null ? POOL_DETAIL_TIMEOUT_MS : Math.min(POOL_DETAIL_TIMEOUT_MS, deadline - Date.now());
  if (timeoutMs <= 0) throw new Error("no time left");
  const res = await fetchWithDeadline(url, {}, { timeoutMs, label: "Pool detail (deploy check)" });
  if (!res.ok) throw new Error(`Pool Discovery API error: ${res.status} ${res.statusText}`);
  const data = await res.json();
  return (data?.data || [])[0] ?? null;
}

// ── Entry rules (gates that apply to NEW deploys only) ──────────────────────────────────────
// Four deploy gates decide where NEW capital goes and are not applied to a position already
// held — the rebalance / straddle re-check, the only caller that passes existing_position:
//  - maxTvl (2026-10-04): the bot's own deploys do worse in deeper pools (thin fee share); a
//    deeper pool only makes a straddle's buy cheaper (Agency-SOL $970k > $800k was refused).
//  - minTvl (2026-10-11): a pool that slipped under the floor since the deploy must not cost
//    the position its straddle (PQC-SOL $87k < $100k -> refused -> harvest closed to cash).
//    The admission rug floor (RANK_ENVELOPE.minTvl, $10k) STILL applies to a held position,
//    and a held position is never turned into a scout. New deploys: scout below the floor
//    when scoutTierEnabled, else refused.
//  - minTxPerMin (2026-10-11): a quiet minute must not cost a straddle (tx/min 1.98 < 2).
//    New deploys: an unknown reading is refused.
//  - bin-step band (2026-10-18): a held position cannot change its pool's bin step (FTR-SOL,
//    bin step 50 < 80). New deploys: an unreadable bin step is NOT refused.
// entryRuleDecision is the one decision; the four named helpers below keep their historical
// return shapes for their callers (validateDeployPoolThresholds) and tests.
// test/entry-rule-decision.test.js pins every helper's output over a grid of inputs.
const ENTRY_RULES = {
  maxTvl: {
    // Violation reason, or null when the reading passes.
    violation: ({ value, bound }) => {
      const cap = Number(bound);
      return bound != null && Number.isFinite(cap) && cap > 0 && Number(value) > cap
        ? `Pool TVL $${value} is above configured maxTvl $${bound}.`
        : null;
    },
  },
  minTvl: {
    violation: ({ value, bound }) => {
      const floor = Number(bound);
      return bound != null && Number.isFinite(floor) && floor > 0 && Number(value) < floor
        ? `Pool TVL $${value} is below configured minTvl $${bound}.`
        : null;
    },
    // Applies to a held position too, checked before the entry rule.
    heldRefusal: ({ value, rugFloor }) =>
      (Number(value) < rugFloor ? `Pool TVL $${value} is below the $${rugFloor} rug floor.` : null),
    scoutAlternative: true,
  },
  minTxPerMin: {
    violation: ({ value, bound }) => {
      const floor = Number(bound);
      const below = floor > 0 && (value == null || !(Number(value) >= floor));
      return below
        ? `Pool tx/min ${value != null ? Number(value).toFixed(2) : "unknown"} is below minTxPerMin ${bound}.`
        : null;
    },
  },
  binStep: {
    violation: ({ value, min, max }) => {
      const num = (v) => (v == null ? null : numberOrNull(v));
      const step = num(value);
      const lo = num(min);
      const hi = num(max);
      if (step != null && lo != null && step < lo) return `Pool bin_step ${step} is below configured minBinStep ${lo}.`;
      if (step != null && hi != null && step > hi) return `Pool bin_step ${step} is above configured maxBinStep ${hi}.`;
      return null;
    },
  },
};

/**
 * One decision for the entry-rule-only gates.
 *   rule: "maxTvl" | "minTvl" | "minTxPerMin" | "binStep"
 *   value: the pool's reading; bound: the configured limit (min/max for "binStep")
 *   existingPosition: truthy = the rebalance / straddle re-check of a position already held
 *   scoutTierEnabled, rugFloor: "minTvl" only
 * → { refuse, reason (string | null), entryRuleOnly (violated, passed because held),
 *     scoutTier: true (only present when a new deploy under minTvl becomes a scout),
 *     degenLane: true (only present when a new deploy under minTvl is a degen-lane deploy:
 *     the caller passes degenLane when the TVL is in the band and the lane is in enforce — it
 *     takes precedence over the scout tier) }
 */
export function entryRuleDecision({ rule, value, bound, min, max, existingPosition = false, scoutTierEnabled = false, rugFloor = RUG_FLOOR_TVL, degenLane = false } = {}) {
  const spec = ENTRY_RULES[rule];
  if (!spec) throw new Error(`entryRuleDecision: unknown rule ${rule}`);
  const held = !!existingPosition;
  const hard = held && spec.heldRefusal ? spec.heldRefusal({ value, rugFloor }) : null;
  if (hard) return { refuse: true, reason: hard, entryRuleOnly: false };
  const violation = spec.violation({ value, bound, min, max });
  if (violation == null) return { refuse: false, reason: null, entryRuleOnly: false };
  if (held) return { refuse: false, reason: null, entryRuleOnly: true };
  if (spec.scoutAlternative && degenLane === true) return { refuse: false, reason: null, entryRuleOnly: false, degenLane: true };
  if (spec.scoutAlternative && scoutTierEnabled) return { refuse: false, reason: null, entryRuleOnly: false, scoutTier: true };
  return { refuse: true, reason: violation, entryRuleOnly: false };
}

// → true when a NEW deploy is above maxTvl (the caller builds the refusal).
export function tvlAboveCap(tvl, maxTvl, { existingPosition = false } = {}) {
  return entryRuleDecision({ rule: "maxTvl", value: tvl, bound: maxTvl, existingPosition }).refuse;
}

// → { pass, scout, exempt, reason?, degen? }; exempt = under minTvl but held (rug floor passed);
// degen: true only for a new deploy admitted by the degen lane (tvl-lane.js).
export function tvlFloorDecision(tvl, minTvl, { existingPosition = false, scoutTierEnabled = false, rugFloor = RUG_FLOOR_TVL, degenLane = false } = {}) {
  const d = entryRuleDecision({ rule: "minTvl", value: tvl, bound: minTvl, existingPosition, scoutTierEnabled, rugFloor, degenLane });
  if (d.refuse) return { pass: false, scout: false, exempt: false, reason: d.reason };
  return { pass: true, scout: d.scoutTier === true, exempt: d.entryRuleOnly, ...(d.degenLane === true ? { degen: true } : {}) };
}

// → { pass, exempt, reason?, viaToken? }; exempt = under the bar (or unknown) but held; viaToken = under
// the bar alone, passed on the token's pools together (tokenTx, same-token-pool.js notedTokenTx).
export function txFloorDecision(txPerMin, effectiveMinTx, { existingPosition = false, tokenTx = null } = {}) {
  const d = entryRuleDecision({ rule: "minTxPerMin", value: txPerMin, bound: effectiveMinTx, existingPosition });
  if (d.refuse && tokenTx) {
    if (passesOnToken(tokenTx, effectiveMinTx)) return { pass: true, exempt: false, viaToken: true };
    if (tokenTx.token >= effectiveMinTx) return { pass: false, exempt: false, reason: `Pool tx/min ${Number(txPerMin).toFixed(2)} is below minTxPerMin ${effectiveMinTx}, and under the ${MIN_OWN_TX_PER_MIN} a pool needs itself before the token's ${tokenTx.token.toFixed(2)} counts.` };
    return { pass: false, exempt: false, reason: `Pool tx/min ${Number(txPerMin).toFixed(2)}, ${tokenTx.token.toFixed(2)} over the token's ${tokenTx.pools} pools, is below minTxPerMin ${effectiveMinTx}.` };
  }
  if (d.refuse) return { pass: false, exempt: false, reason: d.reason };
  return { pass: true, exempt: d.entryRuleOnly };
}

/**
 * "No duplicate base token" (one open position per token). Pure; exported for tests.
 * Mints checked: the pool's own token X mint (authoritative, from the fresh pool detail) when
 * known, plus the caller's `base_mint` argument when present — so a wrong or missing argument
 * can never remove a refusal: every deploy refused before this change is still refused, and the
 * only new refusals are deploys whose pool's real base token is already held. Neither known →
 * no check (as before) and `unresolved: true` for the log.
 * @returns {{ refuse: boolean, reason?: string, mints: string[], unresolved: boolean, mismatch: {arg:string,pool:string}|null }}
 */
export function duplicateBaseTokenDecision({ positions = [], poolBaseMint = null, argBaseMint = null } = {}) {
  const pool = poolBaseMint ? String(poolBaseMint) : null;
  const arg = argBaseMint ? String(argBaseMint) : null;
  const mints = [...new Set([pool, arg].filter(Boolean))];
  const mismatch = pool && arg && pool !== arg ? { arg, pool } : null;
  if (mints.length === 0) return { refuse: false, mints, unresolved: true, mismatch };
  for (const mint of mints) {
    if ((positions || []).some((p) => p?.base_mint != null && String(p.base_mint) === mint)) {
      return {
        refuse: true,
        reason: `Already holding base token ${mint} in another pool. One position per token only.`,
        mints, unresolved: false, mismatch,
      };
    }
  }
  return { refuse: false, mints, unresolved: false, mismatch };
}

// → { refuse, reason, entryRuleOnly } (the entryRuleDecision shape; no scout alternative).
export function binStepDecision({ binStep, minBinStep, maxBinStep, existingPosition = false } = {}) {
  return entryRuleDecision({ rule: "binStep", value: binStep, min: minBinStep, max: maxBinStep, existingPosition });
}

/** Cap a degen-lane deploy's SOL amount in `args` (tvl-lane.js degenSizeCap) and log it; { ok, reason }. */
export function applyDegenSize(args, { tvlUsd, sharePct }, { solPriceUsd, minDeploySol }) {
  const requested = Number(args.amount_y ?? args.amount_sol ?? 0);
  const cap = degenSizeCap({ requestedSol: requested, tvlUsd, sharePct, solPriceUsd, minDeploySol });
  const label = args.pool_name || String(args.pool_address).slice(0, 8);
  if (!cap.ok) {
    log("executor", `[DEGEN_LANE] refusing ${label}: ${cap.reason}`);
    return cap;
  }
  log("executor", `[DEGEN_LANE] ${label}: size ◎${requested} → ◎${cap.amount} (${sharePct} % of pool TVL $${Math.round(tvlUsd)} = ◎${cap.capSol})`);
  if (cap.capped) {
    if (args.amount_y != null || args.amount_sol == null) args.amount_y = cap.amount;
    if (args.amount_sol != null) args.amount_sol = cap.amount;
  }
  return cap;
}

/** The per-token choice skips this pool for 30 min while the token has another (fee_pct only). */
function rememberPoolRefusal(args, { mint, feePct }, reason) {
  if (sameTokenPreference(config.screening) !== "fee_pct") return;
  const note = noteDeployRefusal({ name: args.pool_name || String(args.pool_address).slice(0, 8), pool: args.pool_address, mint, feePct, reason });
  if (note) log("executor", note);
}

/** The fee floor over 24 h that replaces the window's when that is not met. */
function feeFloor24hPct() {
  return numberOrNull(config.screening?.rankSteadyMinFeeTvl24h) ?? numberOrNull(config.management?.minFeePerTvl24h) ?? 1.0;
}

/**
 * The pool half of the deploy check. `preview` (previewDeploy, the candidate block's deploy_check line):
 * the same reads and decisions, no log line, stopped before the captures; `unverified` marks a refusal that
 * only says a read failed.
 */
async function validateDeployPoolThresholds(args, { preview = false, deadline = null } = {}) {
  const say = preview ? () => {} : log;
  let detail;
  try {
    detail = await fetchFreshPoolDetail(args.pool_address, undefined, deadline);
    if (!detail) throw new Error(`Pool ${args.pool_address} not found`);
  } catch (error) {
    return {
      pass: false,
      unverified: true,
      reason: `Could not verify pool screening thresholds before deploy: ${error.message}`,
    };
  }

  // SOL-quote rule (2026-10-11): amount_y is sized in SOL and the deployer converts it at 9
  // decimals, so token Y must be wrapped SOL (CLAUDIA-USDC: "0.4 Y" was USDC and only failed
  // because the wallet held none). Applies to every caller — screener, manual /deploy, REPL —
  // and to the autonomous rebalance / straddle of an existing position, which buys the base
  // side with SOL. Fails closed when the pool row carries no token Y mint.
  const quoteReject = quoteTokenRejectReason(detail);
  if (quoteReject) {
    return {
      pass: false,
      reason: `Pool ${args.pool_name || args.pool_address} ${quoteReject} — only SOL-quoted pools (token Y = SOL) are supported.`,
    };
  }

  // Post-stop cooldown (post-stop-cooldown.js, 2026-11-08): no new bot deploy into a pool within
  // postStopCooldownHours of a bot stop-class close there. Mirrors the admission check in
  // tools/screening.js (applyRankSafetyGates) so a manual /deploy or a stale candidate cannot
  // slip past it. New deploys only — the rebalance / straddle re-check (existing_position)
  // never reads it. Decided from the perf records at check time (no persisted cooldown).
  // Every new deploy is tagged with the verdict whatever the mode, so the shadow is gradeable.
  let postStop = null;
  if (args?.existing_position !== true) {
    try {
      postStop = postStopVerdict(getAllPerformance(), args.pool_address, Date.now(), config.screening, { familyOf: exitFamilyOf });
    } catch { postStop = null; /* capture only — fail open */ }
    if (postStop?.wouldSkip) {
      const label = args.pool_name || detail?.name || args.pool_address.slice(0, 8);
      if (postStop.mode === "enforce") {
        say("executor", `[POST_STOP_COOLDOWN] refusing ${label}: ${postStop.reason}`);
        return { pass: false, reason: postStop.reason };
      }
      if (postStop.mode === "shadow") {
        say("executor", `[POST_STOP_COOLDOWN_SHADOW] deploying ${label} inside the cooldown — tagged post_stop_gate_would_skip: ${postStop.reason} (postStopCooldownMode=shadow)`);
      }
    }
  }

  // Marks a refusal on a threshold of THIS pool: the token's other pools may still pass
  // (same-token-pool.js noteDeployRefusal; read by the deploy block only).
  const poolRefusal = { mint: detail?.token_x?.address ?? null, feePct: feeTierPct(detail) };
  const tvl = poolDetailTvl(detail);
  const minTvl = numberOrNull(config.screening.minTvl);
  const maxTvl = numberOrNull(config.screening.maxTvl);
  if (tvl == null) {
    return {
      pass: false,
      reason: "Could not verify pool TVL before deploy.",
    };
  }
  const existingPosition = args?.existing_position === true;
  // Degen lane (tvl-lane.js): in enforce a new deploy into the band is allowed; its size is capped
  // against this TVL in the deploy safety block. off / shadow: the floor applies as before.
  const degenCfg = degenLaneConfig(config.screening);
  const inDegenBand = degenCfg.mode === "enforce" && tvlLaneOf(tvl, config.screening) === "degen";
  const tvlFloor = tvlFloorDecision(tvl, minTvl, { existingPosition, degenLane: inDegenBand, scoutTierEnabled: !!config.screening.scoutTierEnabled });
  if (!tvlFloor.pass) {
    // Name the minimum that applied: with the degen lane in force a new deploy may go down to its floor.
    const reason = !existingPosition && degenCfg.mode === "enforce" && minTvl != null && tvl < minTvl
      ? `Pool TVL ${usd(tvl)} is below the ${usd(degenCfg.minTvlUsd)} minimum of the degen lane (the normal lane starts at minTvl ${usd(minTvl)}).`
      : tvlFloor.reason;
    return { pass: false, reason };
  }
  // One rule (audit 01 §5 Q3, 2026-09-26): full size at/above minTvl, scout size below.
  // No clean-history exemption, no Top-Performer branch — the executor is the size and
  // concurrency guard (scoutSizeSol / scoutMaxPositions in the deploy safety block).
  const scoutTier = tvlFloor.scout;
  if (scoutTier) {
    say("executor", `[SCOUT] deploy below minTvl $${minTvl} (TVL $${tvl}) treated as scout — size will be capped at ${config.screening.scoutSizeSol ?? 0.15} SOL`);
  } else if (tvlFloor.exempt) {
    say("executor", `[TVL_FLOOR] ${args.pool_name || args.pool_address.slice(0, 8)}: TVL $${tvl} is below minTvl $${minTvl} — entry rule only, not applied to a position already held (rug floor $${RUG_FLOOR_TVL} passed)`);
  }
  if (tvlAboveCap(tvl, maxTvl, { existingPosition })) {
    return {
      pass: false,
      poolRefusal,
      reason: `Pool TVL $${tvl} is above configured maxTvl $${maxTvl}.`,
    };
  }

  const feeActiveTvlRatio = poolDetailFeeActiveTvlRatio(detail);
  const minFeeActiveTvlRatio = numberOrNull(config.screening.minFeeActiveTvlRatio);
  if (
    minFeeActiveTvlRatio != null &&
    minFeeActiveTvlRatio > 0 &&
    (feeActiveTvlRatio == null || feeActiveTvlRatio < minFeeActiveTvlRatio)
  ) {
    // The floor is a 1h-window reading (0.05 %/h ≈ 1.2 %/day). Admission ranks on the
    // 24h-equivalent fee rate, so a pool between bursts may read under the window floor
    // while paying well over it per day: satisfy the floor on the 24h window against
    // rankSteadyMinFeeTvl24h instead. One extra read-only GET; any failure keeps the block.
    let dailyOk = false;
    try {
      const d24 = await fetchFreshPoolDetail(args.pool_address, "24h", deadline);
      const fee24 = poolDetailFeeActiveTvlRatio(d24);
      const floor24 = feeFloor24hPct();
      if (fee24 != null && fee24 >= floor24) {
        dailyOk = true;
        say("executor", `fee floor satisfied on the 24h window for ${args.pool_name || args.pool_address.slice(0, 8)}: ${fee24.toFixed(2)}%/24h >= ${floor24}% (window reading ${feeActiveTvlRatio ?? "?"}% < ${minFeeActiveTvlRatio}%)`);
      }
    } catch (e) {
      if (preview) return { pass: false, unverified: true, reason: `24h fee read failed: ${e.message}` };
      say("executor_warn", `24h fee check failed (keeping block): ${e.message}`);
    }
    if (!dailyOk) {
      return {
        pass: false,
        poolRefusal,
        reason: `Pool fee/active-TVL ${feeActiveTvlRatio ?? "unknown"}% is below configured minFeeActiveTvlRatio ${minFeeActiveTvlRatio}%.`,
      };
    }
  }

  // Velocity gates apply to every deploy (the steady-lane waiver went with the lane, 2026-09-26).
  const volTvl = poolDetailVolumeTvlRatio(detail, tvl);
  const minVolumeTvlRatio = numberOrNull(config.screening.minVolumeTvlRatio);
  if (minVolumeTvlRatio != null && minVolumeTvlRatio > 0 && (volTvl == null || volTvl < minVolumeTvlRatio)) {
    return {
      pass: false,
      poolRefusal,
      reason: `Pool volume/TVL ratio ${volTvl != null ? volTvl.toFixed(4) : "unknown"} is below configured minVolumeTvlRatio ${minVolumeTvlRatio}.`,
    };
  }

  // Token X mint of THIS pool — used by the deploy block's duplicate-token check and the token's
  // tx/min. A row that names another pool (filter ignored upstream) gives no mint, so it can never
  // cause a refusal.
  const detailPool = detail?.pool_address ?? null;
  const baseMint = detailPool && String(detailPool) !== String(args.pool_address)
    ? null
    : (detail?.token_x?.address || detail?.base_token_address || null);

  const effectiveMinTx = getMinTxPerMinForTimeframe(config.screening.timeframe || "1h", config.screening.minTxPerMin);
  const txPerMin = poolDetailTxPerMin(detail, config.screening.timeframe || "1h");
  // As at admission (txFloorScope): this pool's trades plus those of the token's other pools in the last
  // admission. Nothing noted (restart, a token the search did not see) or no reading of its own → this pool alone.
  const hasOwnTx = (detail?.tx_per_min ?? detail?.swap_count) != null;
  const byToken = !existingPosition && txFloorScope(config.screening) === "token";
  const noted = byToken ? notedTokenTx({ mint: baseMint, pool: args.pool_address, own: hasOwnTx ? txPerMin : null, screening: config.screening }) : null;
  const tokenTx = noted?.figure ?? null;
  const txFloor = txFloorDecision(txPerMin, effectiveMinTx, { existingPosition, tokenTx });
  if (!txFloor.pass) {
    const configuredTx = numberOrNull(config.screening.minTxPerMin);
    const window = config.screening.timeframe || "1h";
    const note = configuredTx != null && configuredTx !== effectiveMinTx ? ` (${effectiveMinTx} is the minimum over the ${window} window; the configured ${configuredTx} applies to 5m)` : "";
    // Give way to the token's other pools (poolRefusal) only when the refusal is this pool's own: not when the
    // token as a whole is under the floor, nor when nothing is known about the token's other pools.
    const poolsOwn = !byToken || (noted.known && !(tokenTx && tokenTx.token < effectiveMinTx));
    return { pass: false, reason: `${txFloor.reason}${note}`, ...(poolsOwn ? { poolRefusal } : {}) };
  }
  if (txFloor.viaToken) say("executor", `[TX_FLOOR] ${args.pool_name || args.pool_address.slice(0, 8)}: passes on the token's ${tokenTx.token.toFixed(2)} tx/min (its own ${txPerMin.toFixed(2)})`);
  if (txFloor.exempt) {
    say("executor", `[TX_FLOOR] ${args.pool_name || args.pool_address.slice(0, 8)}: tx/min ${txPerMin != null ? txPerMin.toFixed(2) : "unknown"} is below minTxPerMin ${effectiveMinTx} — entry rule only, not applied to a position already held`);
  }


  const volatilityTimeframe = getVolatilityTimeframe(config.screening.timeframe || "5m");
  let volatilityDetail = detail;
  if ((config.screening.timeframe || "5m") !== volatilityTimeframe) {
    try {
      volatilityDetail = await fetchFreshPoolDetail(args.pool_address, volatilityTimeframe, deadline);
    } catch (error) {
      return {
        pass: false,
        unverified: true,
        reason: `Could not verify pool ${volatilityTimeframe} volatility before deploy: ${error.message}`,
      };
    }
  }

  const volatility = poolDetailVolatility(volatilityDetail);
  if (volatility == null || volatility <= 0) {
    return {
      pass: false,
      reason: `Pool ${volatilityTimeframe} volatility ${volatility ?? "unknown"} is unusable. Refusing deploy.`,
    };
  }

  // A DLMM Pro pool has no bin step; its own rules take the band's place, first on the row, then on chain.
  const pro = proDeploys(config.management) && isProRow(detail);
  if (pro && !existingPosition) {
    noteProPool(args.pool_address);
    const proReject = proPoolReject(detail);
    if (proReject) return { pass: false, poolRefusal, reason: `${proReject}.` };
    if (ownOpensProblem()) return { pass: false, reason: `${ownOpensProblem()}: no new DLMM Pro position until it is repaired or deleted.` };
    try {
      const chain = await proOpenCheck(args.pool_address, deadline == null ? 5_000 : Math.max(0, deadline - Date.now()));
      if (!chain.ok) return { pass: false, ...(chain.unreadable ? { unverified: true } : { poolRefusal }), reason: `${chain.reason}.` };
    } catch (error) {
      return { pass: false, unverified: true, reason: `Could not read the DLMM Pro pool before deploy: ${error.message}` };
    }
  }
  const actualBinStep = pro ? rowBinStep(detail) : poolDetailBinStep(detail);
  const minStep = numberOrNull(config.screening.minBinStep);
  const maxStep = numberOrNull(config.screening.maxBinStep);
  const binStepCheck = pro ? { refuse: false } : binStepDecision({ binStep: actualBinStep, minBinStep: minStep, maxBinStep: maxStep, existingPosition });
  if (binStepCheck.refuse) return { pass: false, reason: binStepCheck.reason, poolRefusal };
  if (binStepCheck.entryRuleOnly) {
    say("executor", `[BIN_STEP] ${args.pool_name || args.pool_address.slice(0, 8)}: bin_step ${actualBinStep} is outside the ${minStep}–${maxStep} band — entry rule only, not applied to a position already held`);
  }

  if (preview) {
    return {
      pass: true, baseMint, scoutTier, binStep: actualBinStep, ...(pro ? { pro } : {}),
      readings: { tvl, minTvl: inDegenBand ? degenCfg.minTvlUsd : minTvl, txPerMin, minTx: effectiveMinTx, ...(txFloor.viaToken ? { tokenTxPerMin: tokenTx.token } : {}) },
      ...(tvlFloor.degen === true ? { degenLane: { tvlUsd: tvl, sharePct: degenCfg.sharePct } } : {}),
    };
  }
  const baseTokenCreatedAt = tokenCreatedFromPoolRow(detail, { pool: args.pool_address });
  const entryMarketData = {
    entry_mcap: numberOrNull(detail?.token_x?.market_cap ?? detail?.base_token_market_cap),
    entry_tvl: tvl,
    entry_volume: numberOrNull(detail?.volume),
    entry_holders: numberOrNull(detail?.base_token_holders ?? detail?.token_x?.holders),
    // Plan #12: pool price change over the screening timeframe at entry — the input
    // the "don't chase a pump" rule needs to be backtested (never captured before).
    entry_price_change_pct: numberOrNull(detail?.pool_price_change_pct),
    // Base token's creation time (Meteora token_x.created_at, ms → ISO; validated) for the
    // thin-pool hold limit's young-token exemption. Always written here (null when unknown or
    // invalid), so a caller-supplied value can never survive the Object.assign into the deploy args.
    base_token_created_at: baseTokenCreatedAt,
    base_token_created_source: baseTokenCreatedAt ? "meteora_deploy" : null,
    // First-entry probation capture (first-entry-probation.js): always written here so a
    // caller-supplied value can never survive the Object.assign into the deploy args.
    first_entry: null,
    first_entry_strict: null,
    organic_score_exact_75: null,
    // Post-stop cooldown capture (post-stop-cooldown.js): always written here, so a caller value
    // never survives the Object.assign into the deploy args. null on the rebalance re-check.
    post_stop_block_until: postStop ? postStop.blockUntil : null,
    post_stop_gate_would_skip: postStop ? postStop.wouldSkip : null,
  };
  // Top Performers lists that named this pool lately (top-lists.js): record only.
  const topSource = args?.existing_position === true ? null : topSourceOf(args.pool_address);
  if (topSource) entryMarketData.top_source = topSource;
  // 24h pump gate capture (pump-gate.js): the 24h change at entry + the shadow verdict,
  // so the gate can be graded from perf records. Usually a cache hit from screening;
  // fail-open (null) and never blocks the deploy here.
  // Not for a held position (straddle re-check): the capture is unused there and would wait for the candle queue.
  if (args?.existing_position !== true && modeFor("pumpGateMode", config.screening.pumpGateMode) !== "off") {
    try {
      const { getPoolChange24h, evaluatePumpGate } = await import("../pump-gate.js");
      const v = evaluatePumpGate(await getPoolChange24h(args.pool_address), config.screening);
      entryMarketData.entry_price_change_24h_pct = v.change24hPct;
      entryMarketData.pump_gate_would_skip = v.wouldSkip;
    } catch { /* capture only */ }
  }
  // Fee-versus-loss edge capture (fee-edge.js, 2026-10-04): the simulator's edge ratio at
  // entry + the shadow verdict on every deploy, graded from perf records. Never blocks.
  if (modeFor("feeEdgeGateMode", config.screening.feeEdgeGateMode) !== "off") {
    try {
      const { computeFeeEdge, evaluateFeeEdgeGate } = await import("../fee-edge.js");
      const v = evaluateFeeEdgeGate(computeFeeEdge({
        tvl, fee_active_tvl_ratio: detail?.fee_active_tvl_ratio, volatility, bin_step: actualBinStep,
      }, config.screening.timeframe || "1h"), config.screening);
      entryMarketData.entry_fee_edge = v.edge;
      entryMarketData.fee_edge_gate_would_skip = v.wouldSkip;
      if (v.wouldSkip === true) log("screening", `[FEE_EDGE_SHADOW] would-skip ${detail?.name || args.pool_address}: fee edge ${v.edge}x < ${v.min}x (feeEdgeGateMode=${v.mode})`);
    } catch { /* capture only */ }
  }
  // Entry-range capture (pump-gate.js, 2026-10-02): where the price sits in the pool's last
  // ≤ 24 h — the only description available for pools too young for a 24h change. No rule
  // reads it; it exists so "fading young pool" can be graded on live closes.
  if (args?.existing_position !== true) try {
    const { getPoolEntryStats } = await import("../pump-gate.js");
    const st = await getPoolEntryStats(args.pool_address);
    entryMarketData.entry_pool_age_h = st.poolAgeHours;
    entryMarketData.entry_runup_from_low_pct = st.runupFromLowPct;
    entryMarketData.entry_off_high_pct = st.offHighPct;
    entryMarketData.entry_vs_first_open_pct = st.vsFirstOpenPct;
  } catch { /* capture only */ }
  // Post-win cooling gate capture (reentry-gate.js): the pool's previous close (pnl, minutes
  // ago) + the shadow verdict on every deploy, so the gate can be graded from perf records.
  if (modeFor("reentryGateMode", config.screening.reentryGateMode) !== "off") {
    try {
      const { getReentryVerdict } = await import("../reentry-gate.js");
      const v = await getReentryVerdict(args.pool_address, config.screening);
      entryMarketData.prev_close_pct = v.prevClosePct;
      entryMarketData.prev_close_gap_min = v.prevCloseGapMin;
      entryMarketData.reentry_gate_would_skip = v.wouldSkip;
    } catch { /* capture only */ }
  }
  // First-entry probation (first-entry-probation.js, 2026-10-17): is this the pool's first
  // entry — no BOT close of this pool in the prior 12 h (the replay's cohort)? Stamped on every
  // new deploy whatever firstEntryProbationMode is, so the cohort can be graded from perf
  // records; `first_entry_strict` also counts operator closes. Not on the rebalance check
  // (existing_position): an in-place straddle keeps its row, a reopened child is never stamped.
  // organic_score_exact_75: capture only (7 of 13 first-entry disasters sat at exactly 75).
  if (!existingPosition) {
    try {
      const { firstEntryFromPerformance, organicScoreExact75 } = await import("../first-entry-probation.js");
      const fe = firstEntryFromPerformance(getAllPerformance(), args.pool_address);
      entryMarketData.first_entry = fe.firstEntry;
      entryMarketData.first_entry_strict = fe.firstEntryStrict;
      const rawOrganic = args?.organic_score ?? detail?.token_x?.organic_score ?? detail?.organic_score ?? null;
      entryMarketData.organic_score_exact_75 = organicScoreExact75(rawOrganic);
    } catch { /* capture only — null = unknown, never a first entry */ }
  }

  // baseMint is returned so downstream safety gates don't have to trust the
  // OPTIONAL args.base_mint the LLM may or may not pass. Derived here from the
  // fresh pool detail we already fetched, so it costs nothing extra. Read by the
  // deploy block's duplicate-token check (duplicateBaseTokenDecision) since 2026-12-01;
  // before that it was returned but never used.
  const poolFacts = factsOfPoolRow({ binStep: actualBinStep, feeTvlRatio: feeActiveTvlRatio, organicScore: numberOrNull(detail?.token_x?.organic_score) });
  return { pass: true, poolName: detail?.name, entryMarketData, poolFacts, baseMint, scoutTier, binStep: actualBinStep, ...(pro ? { pro } : {}), feePct: feeTierPct(detail), ...(tvlFloor.degen === true ? { degenLane: { tvlUsd: tvl, sharePct: degenCfg.sharePct } } : {}) };
}

/**
 * Tool handler: simulate_pnl_curve
 * Builds a price-vs-PnL curve for an open position by pulling its live value/bins
 * (getMyPositions) + tracked deposit/bin_step, then running the CL simulator.
 */
async function simulatePositionPnlCurve({ position_address, pool_address, points } = {}) {
  if (!position_address) return { error: "position_address required" };
  const payload = await getMyPositions({ force: true, silent: true }).catch((e) => ({ _error: e.message }));
  if (payload?._error) return { error: `failed to load positions: ${payload._error}` };
  const p = (payload?.positions || []).find(
    (pos) => pos.position === position_address && (!pool_address || pos.pool === pool_address)
  );
  if (!p) return { error: "open position not found for this wallet" };

  const tracked = getTrackedPosition(position_address) || {};
  const binStep = tracked.bin_step ?? null;
  if (binStep == null) {
    return { error: "bin_step unavailable for this position (not tracked) — cannot simulate" };
  }
  const fees = (Number(p.unclaimed_fees_usd) || 0) + (Number(p.collected_fees_usd) || 0);

  const result = simulatePnlCurve({
    lower_bin: p.lower_bin,
    upper_bin: p.upper_bin,
    active_bin: p.active_bin,
    bin_step: binStep,
    current_value_usd: p.total_value_true_usd ?? p.total_value_usd,
    initial_value_usd: tracked.initial_value_usd ?? null,
    fees_usd: fees,
    points: points ?? 21,
  });

  return {
    position: position_address,
    pool: p.pool,
    pair: p.pair,
    in_range: p.in_range,
    ...result,
  };
}

/**
 * Tool handler: simulate_pool
 * Pre-deploy what-if. Pulls live pool window metrics via getPoolDetail, then runs
 * the pool simulator for a proposed range + deposit. Deposit can be given in USD
 * directly, or in SOL with a sol_price_usd.
 */
async function simulatePoolDeployment({
  pool_address,
  deposit_usd,
  deposit_sol,
  sol_price_usd,
  downside_pct,
  upside_pct,
  timeframe,
} = {}) {
  if (!pool_address) return { error: "pool_address required" };

  let depositUsd = Number(deposit_usd) || 0;
  if (!depositUsd && deposit_sol != null) {
    const price = Number(sol_price_usd);
    if (!Number.isFinite(price) || price <= 0) {
      return { error: "provide deposit_usd, or deposit_sol together with sol_price_usd" };
    }
    depositUsd = Number(deposit_sol) * price;
  }
  if (!depositUsd || depositUsd <= 0) return { error: "deposit_usd (or deposit_sol + sol_price_usd) required" };

  const tf = timeframe || config.screening.timeframe || "5m";
  const detail = await getPoolDetail({ pool_address, timeframe: tf }).catch((e) => ({ _error: e.message }));
  if (!detail || detail._error) return { error: `failed to load pool detail: ${detail?._error || "not found"}` };

  const result = simulatePool({
    deposit_usd: depositUsd,
    active_tvl: Number(detail.active_tvl ?? detail.tvl),
    fee_active_tvl_ratio: Number(detail.fee_active_tvl_ratio),
    volatility: Number(detail.volatility),
    timeframe: tf,
    downside_pct,
    upside_pct,
    bin_step: proDeploys(config.management) ? rowBinStep(detail) : detail.dlmm_params?.bin_step ?? null,
  });

  return {
    pool: pool_address,
    name: detail.name ?? null,
    ...result,
  };
}

/**
 * Tool handler: predict_range_survival
 * Forecasts the probability an open position's range stays in range over several
 * horizons (1h/6h/24h), from the pool's live volatility and the position's range
 * edges. A "weather forecast" for the range.
 */
async function predictPositionRangeSurvival({ position_address, pool_address } = {}) {
  if (!position_address) return { error: "position_address required" };
  const payload = await getMyPositions({ force: true, silent: true }).catch((e) => ({ _error: e.message }));
  if (payload?._error) return { error: `failed to load positions: ${payload._error}` };
  const p = (payload?.positions || []).find(
    (pos) => pos.position === position_address && (!pool_address || pos.pool === pool_address)
  );
  if (!p) return { error: "open position not found for this wallet" };

  const tracked = getTrackedPosition(position_address) || {};
  const binStep = tracked.bin_step ?? null;
  const edges = binsToRangePct({
    lower_bin: p.lower_bin,
    upper_bin: p.upper_bin,
    active_bin: p.active_bin,
    bin_step: binStep,
  });
  if (!edges) return { error: "cannot derive range edges (missing bins or bin_step)" };

  const tf = config.screening.timeframe || "5m";
  const detail = await getPoolDetail({ pool_address: p.pool, timeframe: tf }).catch(() => null);
  const volatility = Number(detail?.volatility);
  if (!Number.isFinite(volatility) || volatility <= 0) {
    return { error: "pool volatility unavailable — cannot forecast" };
  }

  const result = predictRangeSurvival({
    downside_pct: edges.downside_pct,
    upside_pct: edges.upside_pct,
    volatility,
    timeframe: tf,
  });

  return {
    position: position_address,
    pool: p.pool,
    pair: p.pair,
    in_range: p.in_range,
    ...result,
  };
}

// Registered by index.js so update_config can restart cron jobs when intervals change
let _cronRestarter = null;
/** How often update_config has saved each key since the start (the dashboard write path reads it). */
export const configKeySaves = new Map();
export function registerCronRestarter(fn) { _cronRestarter = fn; }

// Map tool names to implementations
const toolMap = {
  get_top_candidates: getTopCandidates,
  get_pool_detail: getPoolDetail,
  get_position_pnl: getPositionPnl,
  simulate_pnl_curve: simulatePositionPnlCurve,
  simulate_pool: simulatePoolDeployment,
  predict_range_survival: predictPositionRangeSurvival,
  get_active_bin: getActiveBin,
  deploy_position: deployPosition,
  get_my_positions: getMyPositions,
  get_wallet_positions: getWalletPositions,
  search_pools: searchPools,
  get_token_info: getTokenInfo,
  get_token_holders: getTokenHolders,
  get_token_narrative: async (args) => narrativeForModel(await getTokenNarrative(args)),
  add_smart_wallet: addSmartWallet,
  remove_smart_wallet: removeSmartWallet,
  list_smart_wallets: listSmartWallets,
  check_smart_wallets_on_pool: checkSmartWalletsOnPool,
  claim_fees: claimFees,
  close_position: closePosition,
  rebalance_position: rebalancePosition,
  get_wallet_balance: getWalletBalances,
  // The model-facing tool: internal-only options are removed first (sanitizeSwapToolArgs).
  swap_token: (args) => swapToken(sanitizeSwapToolArgs(args)),
  get_top_lpers: studyTopLPers,
  study_top_lpers: studyTopLPers,
  set_position_note: ({ position_address, instruction }) => {
    const ok = setPositionInstruction(position_address, instruction || null);
    if (!ok) return { error: `Position ${position_address} not found in state` };
    return { saved: true, position: position_address, instruction: instruction || null };
  },
  self_update: async () => {
    if (isDraining()) return { success: false, error: "The bot is already shutting down." }; // D2
    try {
      const result = execSync("git pull", { cwd: REPO_ROOT, encoding: "utf8" }).trim();
      if (result.includes("Already up to date")) {
        return { success: true, updated: false, message: "Already up to date — no restart needed." };
      }
      // Delay restart so this tool response (and Telegram message) gets sent first
      setTimeout(() => {
        if (!process.env.pm_id) {
          const child = spawn(process.execPath, process.argv.slice(1), {
            detached: true,
            stdio: "inherit",
            cwd: REPO_ROOT,
          });
          child.unref();
          process.exit(0);
        }
        // D2: under PM2, go through the normal shutdown (waits for operations in flight, flushes
        // state) instead of exiting at once; PM2 restarts the process when it exits. Backstop:
        // exit anyway after 120 s (every step of shutdown() is time-boxed, this is only a guard).
        process.kill(process.pid, "SIGTERM");
        setTimeout(() => process.exit(0), 120_000).unref();
      }, 3000);
      const restartMode = process.env.pm_id
        ? "PM2 detected — shutting down in 3s (finishing any operation in flight first, up to ~90s) so PM2 can restart the managed process."
        : "Restarting in 3s...";
      return { success: true, updated: true, message: `Updated! ${restartMode}\n${result}` };
    } catch (e) {
      return { success: false, error: e.message };
    }
  },
  get_performance_history: getPerformanceHistory,
  get_recent_decisions: ({ limit } = {}) => ({ decisions: getRecentDecisions(limit || 6).map(decisionWithoutBotShare) }),
  add_strategy:        addStrategy,
  list_strategies:     listStrategies,
  get_strategy:        getStrategy,
  set_active_strategy: setActiveStrategy,
  remove_strategy:     removeStrategy,
  get_pool_memory: getPoolMemory,
  add_pool_note: addPoolNote,
  add_to_blacklist: addToBlacklist,
  remove_from_blacklist: removeFromBlacklist,
  list_blacklist: listBlacklist,
  block_deployer: blockDev,
  unblock_deployer: unblockDev,
  list_blocked_deployers: listBlockedDevs,
  add_lesson: ({ rule, tags, pinned, role }) => {
    addLesson(rule, tags || [], { pinned: !!pinned, role: role || null });
    return { saved: true, rule, pinned: !!pinned, role: role || "all" };
  },
  pin_lesson:   ({ id }) => pinLesson(id),
  unpin_lesson: ({ id }) => unpinLesson(id),
  list_lessons: ({ role, pinned, tag, limit } = {}) => {
    const listed = listLessons({ role, pinned, tag, limit });
    return { ...listed, lessons: listed.lessons.filter((l) => !mentionsBotShare(l.rule)) };
  },
  clear_lessons: ({ mode, keyword }) => {
    if (mode === "all") {
      const n = clearAllLessons();
      log("lessons", `Cleared all ${n} lessons`);
      return { cleared: n, mode: "all" };
    }
    if (mode === "performance") {
      const n = clearPerformance();
      log("lessons", `Cleared ${n} performance records`);
      return { cleared: n, mode: "performance" };
    }
    if (mode === "keyword") {
      if (!keyword) return { error: "keyword required for mode=keyword" };
      const n = removeLessonsByKeyword(keyword);
      log("lessons", `Cleared ${n} lessons matching "${keyword}"`);
      return { cleared: n, mode: "keyword", keyword };
    }
    return { error: "invalid mode" };
  },
  update_config: ({ changes, reason = "" }) => {
    // Flat key → config section mapping (covers everything in config.js)
    const CONFIG_MAP = {
      // screening
      minFeeActiveTvlRatio: ["screening", "minFeeActiveTvlRatio"],
      excludeHighSupplyConcentration: ["screening", "excludeHighSupplyConcentration"],
      minTvl: ["screening", "minTvl"],
      maxTvl: ["screening", "maxTvl"],
      minHolders: ["screening", "minHolders"],
      minMcap: ["screening", "minMcap"],
      maxMcap: ["screening", "maxMcap"],
      minBinStep: ["screening", "minBinStep"],
      maxBinStep: ["screening", "maxBinStep"],
      timeframe: ["screening", "timeframe"],
      category: ["screening", "category"],
      minTokenFeesSol: ["screening", "minTokenFeesSol"],
      avoidPvpSymbols: ["screening", "avoidPvpSymbols"],
      blockPvpSymbols: ["screening", "blockPvpSymbols"],
      maxTop10Pct: ["screening", "maxTop10Pct"],
      // practitioner rug heuristics (rug-signals.js); detector always on, gate off by default
      rugFilterMode: ["screening", "rugFilterMode"],
      rugMaxInsiderPct: ["screening", "rugMaxInsiderPct"],
      rugMaxTop10Pct: ["screening", "rugMaxTop10Pct"],
      rugMaxDevMints: ["screening", "rugMaxDevMints"],
      criFilterMode: ["screening", "criFilterMode"],
      criRejectThreshold: ["screening", "criRejectThreshold"],
      smartExodusAlertEnabled: ["screening", "smartExodusAlertEnabled"],
      allowedLaunchpads: ["screening", "allowedLaunchpads"],
      blockedLaunchpads: ["screening", "blockedLaunchpads"],
      minTokenAgeHours: ["screening", "minTokenAgeHours"],
      maxTokenAgeHours: ["screening", "maxTokenAgeHours"],
      // cycle-based starvation relaxer (deadlock breaker)
      starvationRelaxEnabled: ["screening", "starvationRelaxEnabled"],
      starvationRelaxAfterEmptyCycles: ["screening", "starvationRelaxAfterEmptyCycles"],
      starvationRelaxCooldownHours: ["screening", "starvationRelaxCooldownHours"],
      // candidate admission: fee-rate ranking behind safety floors (admitByFeeRate in tools/screening.js).
      rankAdmitCount: ["screening", "rankAdmitCount"],
      rankMinIntelScore: ["screening", "rankMinIntelScore"],
      // organic-momentum filter (crowd growing/decaying classification)
      organicMomentumEnabled: ["screening", "organicMomentumEnabled"],
      organicMomentumDecayTraderPct: ["screening", "organicMomentumDecayTraderPct"],
      organicMomentumDecayVolumePct: ["screening", "organicMomentumDecayVolumePct"],
      organicMomentumGrowTraderPct: ["screening", "organicMomentumGrowTraderPct"],
      organicMomentumMinUniqueTraders: ["screening", "organicMomentumMinUniqueTraders"],
      organicMomentumHardFilter: ["screening", "organicMomentumHardFilter"],
      minFeePerTvl24h: ["management", "minFeePerTvl24h"],
      loneCandidateMinDegen: ["screening", "loneCandidateMinDegen"],
      // LPAgent winning-LPer signal
      lpStudyEnabled: ["screening", "lpStudyEnabled"],
      lpStudyMaxPools: ["screening", "lpStudyMaxPools"],
      // deploy-timing gate (plan #1 Phase 2)
      timingGateEnabled: ["timing", "gateEnabled"],
      timingMinBucketN: ["timing", "minBucketN"],
      timingDeadHourSuccessFloor: ["timing", "deadHourSuccessFloor"],
      timingDeadHourAction: ["timing", "deadHourAction"],
      timingSizeDownPct: ["timing", "sizeDownPct"],
      // management
      minClaimAmount: ["management", "minClaimAmount"],
      autoSwapAfterClaim: ["management", "autoSwapAfterClaim"],
      autoSwapRetryAttempts: ["management", "autoSwapRetryAttempts"],
      autoSwapRetryDelayMs: ["management", "autoSwapRetryDelayMs"],
      autoSwapRateLimitExtraAttempts: ["management", "autoSwapRateLimitExtraAttempts"],
      holdGiveBackAlertPp: ["management", "holdGiveBackAlertPp"],
      valuationPriceSource: ["management", "valuationPriceSource"],
      closeAuditEnabled: ["management", "closeAuditEnabled"],
      // Net-of-cost estimate on open positions (net-cost.js) — display only.
      netCostEstimateEnabled: ["management", "netCostEstimateEnabled"],
      netCostQuoteMinIntervalSec: ["management", "netCostQuoteMinIntervalSec"],
      // Market-price PnL on open positions (market-pnl.js) — display only.
      marketPnlDisplayEnabled: ["management", "marketPnlDisplayEnabled"],
      closeAuditReauditSince: ["management", "closeAuditReauditSince"], // ISO timestamp | null (one-off wider re-audit window)
      closeAuditGroupMode: ["management", "closeAuditGroupMode"], // off | shadow | enforce (group audit of overlapping positions)
      closeAuditGroupSince: ["management", "closeAuditGroupSince"], // ISO timestamp | null (groups whose last close is at/after it)
      adoptionPnlShadowMode: ["management", "adoptionPnlShadowMode"], // off | shadow (log only)
      holdDownsideMode: ["management", "holdDownsideMode"],
      graceEarlyReleaseMode: ["management", "graceEarlyReleaseMode"], // off | shadow (log only)
      graceShadowEnabled: ["management", "graceShadowEnabled"], // grace counterfactual (log only)
      trailStraddleShadowTrigger: ["management", "trailStraddleShadowTrigger"], // % trigger, 0 = off (log only)
      graceLockShadowMode: ["management", "graceLockShadowMode"], // off | shadow — grace profit lock (log only)
      graceLockShadowArmPct: ["management", "graceLockShadowArmPct"], // % confirmed in-grace peak that arms it (> 0)
      graceLockShadowDropPct: ["management", "graceLockShadowDropPct"], // pp under that peak that fires it (> 0)
      readingGuardMode: ["management", "readingGuardMode"], // off | shadow — reading guard on non-held positions (log only)
      stopConfirmShadowMode: ["management", "stopConfirmShadowMode"], // off | shadow — stop confirmed on the next reading (log only)
      trailStartShadowMode: ["management", "trailStartShadowMode"], // off | shadow — higher trailing start by pool fee tier (log only)
      txUnindexedGuardMode: ["management", "txUnindexedGuardMode"], // off | shadow — transaction not yet in Meteora's record (enforce: operator only, user-config.json)
      flowGuardShadowMode: ["management", "flowGuardShadowMode"], // off | shadow — flow guard shadow on non-armed positions (log only)
      holdDownsideAlertEnabled: ["management", "holdDownsideAlertEnabled"],
      lifecycleNotifyEnabled: ["management", "lifecycleNotifyEnabled"], // true | false — Telegram start / stop notices
      // Thin-pool hold limit (hold-thin-limit.js) — closes a HELD thin-pool position at the limit. off | shadow | enforce.
      holdThinPoolLimitMode: ["management", "holdThinPoolLimitMode"],
      holdThinPoolLimitPct: ["management", "holdThinPoolLimitPct"],
      holdThinPoolTvlUsd: ["management", "holdThinPoolTvlUsd"],
      holdThinPoolLimitConfirmSec: ["management", "holdThinPoolLimitConfirmSec"],
      holdThinPoolAvgCostBasis: ["management", "holdThinPoolAvgCostBasis"], // limit reads the cost basis of what is left after a partial withdrawal
      holdThinPoolYoungTokenHours: ["management", "holdThinPoolYoungTokenHours"], // young-token exemption: token under N h old at entry → limit log-only (0 = off)
      adoptThinPoolWarnEnabled: ["management", "adoptThinPoolWarnEnabled"],
      // TVL-floor exit (tvl-floor-exit.js) — overrides HOLD. off | shadow | enforce.
      tvlFloorExitMode: ["management", "tvlFloorExitMode"],
      tvlFloorExitUsd: ["management", "tvlFloorExitUsd"],
      tvlFloorExitMinReadings: ["management", "tvlFloorExitMinReadings"],
      tvlFloorExitMinMinutes: ["management", "tvlFloorExitMinMinutes"],
      // Distress gate on the TVL exit (tvl-floor-distress.js, 2026-11-28): off | shadow | enforce + four thresholds.
      tvlFloorExitDistressMode: ["management", "tvlFloorExitDistressMode"],
      tvlFloorExitLossPct: ["management", "tvlFloorExitLossPct"], // −95 … −1
      tvlFloorExitPriceDropPct: ["management", "tvlFloorExitPriceDropPct"], // −99 … −5
      tvlFloorExitDumpTurnover: ["management", "tvlFloorExitDumpTurnover"], // 0.25 … 100 (1h volume ÷ pool TVL)
      tvlFloorExitDumpPricePct: ["management", "tvlFloorExitDumpPricePct"], // −99 … −1
      // Liquidity gate on the TVL exit (tvl-floor-liquidity.js, 2026-11-29): off | shadow | enforce + the withdrawn share.
      tvlFloorExitLiquidityMode: ["management", "tvlFloorExitLiquidityMode"],
      tvlFloorExitLiquidityLeftPct: ["management", "tvlFloorExitLiquidityLeftPct"], // 10 … 90 (% of the reference liquidity withdrawn)
      // Relative TVL exit (tvl-relative-exit.js) — LOG ONLY. off | shadow (no enforce).
      tvlRelativeExitMode: ["management", "tvlRelativeExitMode"],
      tvlRelativeExitPct: ["management", "tvlRelativeExitPct"], // 10–90 (% of the position's TVL reference)
      tvlRelativeExitMinReadings: ["management", "tvlRelativeExitMinReadings"], // integer >= 2
      tvlRelativeExitMinMinutes: ["management", "tvlRelativeExitMinMinutes"], // >= 5
      // Hold-limit bounce exit (hold-limit-bounce-shadow.js) — LOG ONLY. off | shadow (no enforce).
      holdLimitBounceMode: ["management", "holdLimitBounceMode"],
      // Trailing re-read confirmation (trail-reread-shadow.js) — LOG ONLY. off | shadow (no enforce).
      trailRereadShadowMode: ["management", "trailRereadShadowMode"],
      burnMaxUsd: ["management", "burnMaxUsd"],
      pumpGateMode: ["screening", "pumpGateMode"],
      feeEdgeGateMode: ["screening", "feeEdgeGateMode"],
      feeEdgeGateMin: ["screening", "feeEdgeGateMin"],
      pumpGateMax24hPct: ["screening", "pumpGateMax24hPct"],
      reentryGateMode: ["screening", "reentryGateMode"],
      reentryGateMinWinPct: ["screening", "reentryGateMinWinPct"],
      reentryGateMinGapMin: ["screening", "reentryGateMinGapMin"],
      reentryGateMaxGapMin: ["screening", "reentryGateMaxGapMin"],
      postStopCooldownMode: ["screening", "postStopCooldownMode"],
      postStopCooldownHours: ["screening", "postStopCooldownHours"],
      postStopCooldownCountsOperator: ["screening", "postStopCooldownCountsOperator"], // true | false
      freshLaneMode: ["screening", "freshLaneMode"], // off | shadow — fresh top-performer lane paper capture (no transactions)
      freshLanePollSec: ["screening", "freshLanePollSec"],
      freshLaneTrackHours: ["screening", "freshLaneTrackHours"],
      outOfRangeBinsToClose: ["management", "outOfRangeBinsToClose"],
      pnlJumpSuspectPp: ["management", "pnlJumpSuspectPp"],
      valuationReconfirmSec: ["management", "valuationReconfirmSec"],
      pnlRiseOnFallPp: ["management", "pnlRiseOnFallPp"],
      pnlRiseOnFallBins: ["management", "pnlRiseOnFallBins"],
      adoptedProfitGraceMinutes: ["management", "adoptedProfitGraceMinutes"],
      // A profit grace pauses the stop loss / young stop / first-entry probation too. paused | active.
      profitGraceStopLossMode: ["management", "profitGraceStopLossMode"],
      // Grace backstop stop (grace-backstop.js) — off | shadow only here (enforce is operator-only,
      // user-config.json). graceBackstopStopPct is operator-only too: not an update_config key.
      graceBackstopStopMode: ["management", "graceBackstopStopMode"],
      // First-entry probation (first-entry-probation.js) — off | shadow | enforce; pct < 0; minutes (min 10).
      firstEntryProbationMode: ["management", "firstEntryProbationMode"],
      firstEntryProbationPct: ["management", "firstEntryProbationPct"],
      firstEntryProbationMin: ["management", "firstEntryProbationMin"],
      // Max hold (max-hold.js) — off | shadow | enforce; minutes snapped to the grid 240/360/480/720/1440.
      maxHoldMode: ["management", "maxHoldMode"],
      maxHoldMinutes: ["management", "maxHoldMinutes"],
      maxHoldEvolveMode: ["management", "maxHoldEvolveMode"],
      maxHoldAppliesToAdopted: ["management", "maxHoldAppliesToAdopted"],
      harvestStraddleMode: ["management", "harvestStraddleMode"],
      harvestStraddleDecisionMode: ["management", "harvestStraddleDecisionMode"],
      harvestStraddleShape: ["management", "harvestStraddleShape"],
      harvestStraddleBins: ["management", "harvestStraddleBins"],
      harvestStraddleRatio: ["management", "harvestStraddleRatio"],
      harvestStraddleTrendCandles: ["management", "harvestStraddleTrendCandles"],
      harvestStraddleTrendTimeframe: ["management", "harvestStraddleTrendTimeframe"],
      harvestStraddleTrendCeilingMode: ["management", "harvestStraddleTrendCeilingMode"],
      harvestStraddleMaxTrendNetPct: ["management", "harvestStraddleMaxTrendNetPct"],
      harvestStraddleMinProceedsSol: ["management", "harvestStraddleMinProceedsSol"],
      harvestStraddleHeadroomBps: ["management", "harvestStraddleHeadroomBps"],
      harvestStraddleMaxImpactPct: ["management", "harvestStraddleMaxImpactPct"],
      harvestStraddleInPlace: ["management", "harvestStraddleInPlace"],
      harvestStraddleGraceMinutes: ["management", "harvestStraddleGraceMinutes"],
      outOfRangeBinsToCloseUnfilled: ["management", "outOfRangeBinsToCloseUnfilled"],
      unfilledMaxPnlPct: ["management", "unfilledMaxPnlPct"],
      outOfRangeWaitMinutes: ["management", "outOfRangeWaitMinutes"],
      outOfRangeWaitMinutesAbove: ["management", "outOfRangeWaitMinutesAbove"],
      outOfRangeWaitMinutesBelow: ["management", "outOfRangeWaitMinutesBelow"],
      postCloseProbeEnabled: ["management", "postCloseProbeEnabled"],
      // Post-close pool tracker (post-close-track.js) — capture only, like the probe above. Its poll
      // interval is operator-only (user-config.json), so no model can raise the request rate.
      postCloseTrackEnabled: ["management", "postCloseTrackEnabled"],
      postCloseTrackHours: ["management", "postCloseTrackHours"],
      dustSweepEnabled: ["management", "dustSweepEnabled"],
      dustSweepMinUsd: ["management", "dustSweepMinUsd"],
      dustSweepMaxUsd: ["management", "dustSweepMaxUsd"],
      // exit-swap price-impact guard (skip auto-swaps into >cap quoted slippage)
      exitSwapGuardEnabled: ["management", "exitSwapGuardEnabled"],
      exitSwapMaxImpactPct: ["management", "exitSwapMaxImpactPct"],
      // open-position health alerts (fee dilution, yield decay, volume death, fee-ratio collapse)
      poolHealthAlertsEnabled: ["management", "poolHealthAlertsEnabled"],
      poolHealthAutoReview: ["management", "poolHealthAutoReview"],
      poolHealthMinSnapshots: ["management", "poolHealthMinSnapshots"],
      poolHealthMinAgeMinutes: ["management", "poolHealthMinAgeMinutes"],
      poolHealthWindowSize: ["management", "poolHealthWindowSize"],
      poolHealthYieldDecayPct: ["management", "poolHealthYieldDecayPct"],
      poolHealthTvlDilutionRisePct: ["management", "poolHealthTvlDilutionRisePct"],
      poolHealthVolumeDeathPct: ["management", "poolHealthVolumeDeathPct"],
      poolHealthFeeRatioCollapsePct: ["management", "poolHealthFeeRatioCollapsePct"],
      // TWAP wick guard (Charm maxTwapDeviation pattern) — default OFF, shadow mode.
      // See state.js applyTwapWickGuard()/evaluateTwapWickGuard().
      twapGuardEnabled: ["management", "twapGuardEnabled"],
      twapGuardTicks: ["management", "twapGuardTicks"],
      twapGuardDeviationPct: ["management", "twapGuardDeviationPct"],
      twapGuardMaxDeferrals: ["management", "twapGuardMaxDeferrals"],
      // Close-efficiency gate (net-of-cost check on trailing-TP closes) — default OFF, shadow mode.
      // See evaluateCloseEfficiency() in state.js + evaluateCloseEfficiencyGate() in index.js.
      closeEffGateEnabled: ["management", "closeEffGateEnabled"],
      closeEffMinNetPnlPct: ["management", "closeEffMinNetPnlPct"],
      closeEffQuoteMinIntervalSec: ["management", "closeEffQuoteMinIntervalSec"],
      // Fast close: skip the redundant pre-close claim on urgent exits — default OFF, shadow mode.
      // See closePosition Step 1 in tools/dlmm.js.
      fastCloseSkipClaim: ["management", "fastCloseSkipClaim"],
      closeFastSettle: ["management", "closeFastSettle"],
      // Auto-swap slippage cap (fixed slippageBps on sweeper-retryable remainders) — default OFF, shadow.
      // See swapBaseToSolWithRetry above.
      swapSlippageCapEnabled: ["management", "swapSlippageCapEnabled"],
      swapSlippageCapBps: ["management", "swapSlippageCapBps"],
      // Per-pool NO-DEPLOY verdict cache — ships ON. See runScreeningCycle in index.js.
      verdictCacheEnabled: ["screening", "verdictCacheEnabled"],
      verdictCacheTtlMin: ["screening", "verdictCacheTtlMin"],
      // Scout tier — sub-TVL-floor history-building deploys, size hard-capped. Code default ON (config.js); prod runs it off.
      scoutTierEnabled: ["screening", "scoutTierEnabled"],
      scoutSizeSol: ["screening", "scoutSizeSol"],
      scoutMaxPositions: ["screening", "scoutMaxPositions"],
      // Degen lane (tvl-lane.js): second entry path under minTvl. off | shadow | enforce.
      degenLaneMode: ["screening", "degenLaneMode"],
      degenMinTvlUsd: ["screening", "degenMinTvlUsd"],
      degenMaxPoolSharePct: ["screening", "degenMaxPoolSharePct"],
      degenGraceMinutes: ["management", "degenGraceMinutes"],
      sameTokenPoolPreference: ["screening", "sameTokenPoolPreference"],
      txFloorScope: ["screening", "txFloorScope"],
      // Run-up entry (runup-entry.js): two-sided entry after a price rise. off | shadow | enforce.
      runupEntryMode: ["screening", "runupEntryMode"],
      runupEntryMinChangePct: ["screening", "runupEntryMinChangePct"],
      runupEntryBinsBelow: ["screening", "runupEntryBinsBelow"],
      runupEntryBinsAbove: ["screening", "runupEntryBinsAbove"],
      runupEntryMaxImpactPct: ["screening", "runupEntryMaxImpactPct"],
      runupEntryRangeMode: ["screening", "runupEntryRangeMode"],
      // Plan #12 (2026-08-22): steady-pool envelope. (The probe tier keys were removed
      // 2026-10-10 — lower-conviction deploys use deployAmountSol.)
      rankSteadyEnvelopeEnabled: ["screening", "rankSteadyEnvelopeEnabled"],
      intelYieldWindowMode: ["screening", "intelYieldWindowMode"],
      // Plan #15: evolution master switch (see lessons.recordPerformance).
      evolutionEnabled: ["screening", "evolutionEnabled"],
      closeSendsViaPrimaryRpc: ["management", "closeSendsViaPrimaryRpc"],
      rankSteadyMinFeeTvl24h: ["screening", "rankSteadyMinFeeTvl24h"],
      rankSteadyMinTvl: ["screening", "rankSteadyMinTvl"],
      rankSteadyMaxExtra: ["screening", "rankSteadyMaxExtra"],
      // Meteora Top Performers
      topPerformersEnabled: ["screening", "topPerformersEnabled"],
      topPerformersLimit: ["screening", "topPerformersLimit"],
      topPerformersWindows: ["screening", "topPerformersWindows"],
      topPerformersMinTvl: ["screening", "topPerformersMinTvl"],
      topPerformersRequireTrend: ["screening", "topPerformersRequireTrend"],
      topPerformerTrendTimeframe: ["screening", "topPerformerTrendTimeframe"],
      topPerformerTrendCandles: ["screening", "topPerformerTrendCandles"],
      minTxPerMin: ["screening", "minTxPerMin"],
      minVolumeTvlRatio: ["screening", "minVolumeTvlRatio"],
      // postCloseProbeMinutes intentionally NOT in update_config (array value); edit user-config.json.
      oorCooldownTriggerCount: ["management", "oorCooldownTriggerCount"],
      oorCooldownHours: ["management", "oorCooldownHours"],
      minVolumeToRebalance: ["management", "minVolumeToRebalance"],
      // Manual /rebalance path (rebalance_position tool): chain cap + default bins.
      rebalanceMaxCount: ["management", "rebalanceMaxCount"],
      rebalanceBinsBelow: ["management", "rebalanceBinsBelow"],
      rebalanceBinsAbove: ["management", "rebalanceBinsAbove"],
      // Toxic Inventory Conversion Guard
      toxicConversionEnabled: ["management", "toxicConversionEnabled"],
      toxicConversionThresholdPct: ["management", "toxicConversionThresholdPct"],
      toxicConversionMaxAgeMinutes: ["management", "toxicConversionMaxAgeMinutes"],
      toxicConversionMaxFeeYieldPct: ["management", "toxicConversionMaxFeeYieldPct"],
      // Dynamic Fee Surge Decay & Rotation Engine
      surgeDecayExitEnabled: ["management", "surgeDecayExitEnabled"],
      surgeDecayThresholdPct: ["management", "surgeDecayThresholdPct"],
      surgeDecayMinAgeMinutes: ["management", "surgeDecayMinAgeMinutes"],
      stopLossPct: ["management", "stopLossPct"],
      takeProfitPct: ["management", "takeProfitPct"],
      takeProfitFeePct: ["management", "takeProfitPct", ["takeProfitPct"]], // alias; persisted under the name config.js reads back
      trailingTakeProfit: ["management", "trailingTakeProfit"],
      trailingTriggerPct: ["management", "trailingTriggerPct"],
      trailingDropPct: ["management", "trailingDropPct"],
      trailingMinPnlPct: ["management", "trailingMinPnlPct"],
      trailingOvershootPct: ["management", "trailingOvershootPct"],
      roundTripHarvestEnabled: ["management", "roundTripHarvestEnabled"],
      roundTripMinPnlPct: ["management", "roundTripMinPnlPct"],
      roundTripFrozenTicks: ["management", "roundTripFrozenTicks"],
      roundTripFrozenEpsilonPct: ["management", "roundTripFrozenEpsilonPct"],
      roundTripMinBinsAbove: ["management", "roundTripMinBinsAbove"],
      // Age-conditional stop-loss ("young stop") — default OFF, shadow mode. See state.js updatePnlAndCheckExits().
      youngStopEnabled: ["management", "youngStopEnabled"],
      youngStopPct: ["management", "youngStopPct"],
      youngStopMaxAgeHours: ["management", "youngStopMaxAgeHours"],
      pnlSanityMaxDiffPct: ["management", "pnlSanityMaxDiffPct"],
      pnlExtremeDivergencePct: ["management", "pnlExtremeDivergencePct"],
      postAdoptionValidTicks: ["management", "postAdoptionValidTicks"],
      // pnl poller
      pnlConfirmTicks: ["pnl", "confirmTicks"],
      pnlDiscoveryIntervalSec: ["pnl", "discoveryIntervalSec"],
      pnlSignatureCheckIntervalSec: ["pnl", "signatureCheckIntervalSec"],
      // opportunity poller (interval/enabled changes apply on next restart)
      opportunityPollEnabled: ["opportunity", "enabled"],
      opportunityPollIntervalSec: ["opportunity", "pollIntervalSec"],
      opportunityPollLimit: ["opportunity", "limit"],
      opportunityMinScore: ["opportunity", "minScore"],
      opportunitySmartWalletBonus: ["opportunity", "smartWalletScoreBonus"],
      opportunityRetriggerCooldownMin: ["opportunity", "retriggerCooldownMin"],
      degenTargetVolRatio: ["opportunity", "targetVolRatio"],
      degenTargetLpCount: ["opportunity", "targetLpCount"],
      degenTargetFeeRatio: ["opportunity", "targetFeeRatio"],
      degenTargetLiquidity: ["opportunity", "targetLiquidity"],
      solMode: ["management", "solMode"],
      deployAmountSol: ["management", "deployAmountSol"],
      gasReserve: ["management", "gasReserve"],
      positionSizePct: ["management", "positionSizePct"],
      minAgeBeforeYieldCheck: ["management", "minAgeBeforeYieldCheck"],
      lowYieldClaimQuietMinutes: ["management", "lowYieldClaimQuietMinutes"],
      lowYieldPersistMinutes: ["management", "lowYieldPersistMinutes"],
      lowYieldVerifyMinutes: ["management", "lowYieldVerifyMinutes"],
      lowYieldCooldownHours: ["management", "lowYieldCooldownHours"],
      // risk
      maxPositions: ["risk", "maxPositions"],
      maxPositionsExcludeHold: ["risk", "maxPositionsExcludeHold"],
      maxDeployAmount: ["risk", "maxDeployAmount"],
      // schedule
      managementIntervalMin: ["schedule", "managementIntervalMin"],
      screeningIntervalMin: ["schedule", "screeningIntervalMin"],
      healthCheckIntervalMin: ["schedule", "healthCheckIntervalMin"],
      // models
      managementModel: ["llm", "managementModel"],
      screeningModel: ["llm", "screeningModel"],
      generalModel: ["llm", "generalModel"],
      claudeCliTimeoutMs: ["llm", "claudeCliTimeoutMs"],
      claudeCliFallbackModel: ["llm", "claudeCliFallbackModel"],
      temperature: ["llm", "temperature"],
      maxTokens: ["llm", "maxTokens"],
      maxSteps: ["llm", "maxSteps"],
      // strategy
      strategy:     ["strategy", "strategy"],
      playstyle:    ["strategy", "playstyle"],
      binsBelow:    ["strategy", "maxBinsBelow", ["maxBinsBelow"]],
      minBinsBelow: ["strategy", "minBinsBelow"],
      maxBinsBelow: ["strategy", "maxBinsBelow"],
      defaultBinsBelow: ["strategy", "defaultBinsBelow"],
      dynamicVolatilityThreshold: ["strategy", "dynamicVolatilityThreshold"],
      targetDownsidePct: ["strategy", "targetDownsidePct"],
      defaultShape:  ["strategy", "defaultShape"],
      // hivemind
      agentId: ["hiveMind", "agentId"],
      hiveMindPullMode: ["hiveMind", "pullMode"],
      // meridian api / relay
      publicApiKey: ["api", "publicApiKey"],
      agentMeridianApiUrl: ["api", "url"],
      // pnl fetcher / poller
      pnlSource: ["pnl", "source"],
      pnlRpcUrl: ["pnl", "rpcUrl"],
      pnlPollIntervalSec: ["pnl", "pollIntervalSec"],
      pnlDepositCacheTtlSec: ["pnl", "depositCacheTtlSec"],
      pnlDiscoveryIntervalSec: ["pnl", "discoveryIntervalSec"],
      pnlSignatureCheckIntervalSec: ["pnl", "signatureCheckIntervalSec"],
      // transaction priority fees (exit-urgency tier, AutoLP-Orca pattern)
      enablePriorityFees: ["tx", "enablePriorityFees"],
      priorityFeeMultiplier: ["tx", "priorityFeeMultiplier"],
      maxPriorityFeeMicroLamports: ["tx", "maxPriorityFeeMicroLamports"],
      txMaxRetries: ["tx", "txMaxRetries"],
      exitPriorityFeeEnabled: ["tx", "exitPriorityFeeEnabled"],
      exitPriorityFeeMultiplier: ["tx", "exitPriorityFeeMultiplier"],
      maxExitPriorityFeeMicroLamports: ["tx", "maxExitPriorityFeeMicroLamports"],
      // exit priority-fee floor (efficiency review S4): bounded by the exit cap, same class as the
      // keys above. exitPriorityFeeEstimateShadow is deliberately NOT here (spends RPC credits).
      exitPriorityFeeFloorMode: ["tx", "exitPriorityFeeFloorMode"],
      exitPriorityFeeFloorMicroLamports: ["tx", "exitPriorityFeeFloorMicroLamports"],
      // GMGN token-info client (the GMGN discovery source was removed 2026-09-25)
      gmgnFeeSource: ["gmgn", "feeSource"],
      gmgnApiKey: ["gmgn", "apiKey"],
      gmgnBaseUrl: ["gmgn", "baseUrl"],
      gmgnRequestDelayMs: ["gmgn", "requestDelayMs"],
      gmgnMaxRetries: ["gmgn", "maxRetries"],
      // profit skimmer: NO keys here (2026-11-25). Its settings are operator-only —
      // Telegram /skim on|off|set, handled in index.js without the LLM or this tool —
      // and the destination / confirmation requirement / ceilings are .env-only.
    };

    // A gateway/… role model (llm-router.js): only the placeholder, and only while the gateway can
    // answer (env pair and the operator's gatewayModel). Refused before anything is logged, because what was typed may be the gateway's real id.
    for (const [key, val] of Object.entries(changes)) {
      if (!/^(screening|management|general)Model$/i.test(key) || !isGatewayRoleModel(val)) continue;
      const problem = val !== GATEWAY_ROLE_ID ? `a gateway role model is written exactly ${GATEWAY_ROLE_ID}`
        : gatewayRoleProblem({ llm: config.llm, hasEnv: !!gatewayEnv(), lastResortModel: FALLBACK_LLM_MODEL });
      if (problem) return { success: false, error: `${key} not changed: ${problem}`, reason };
    }

    const applied = {};
    const unknown = [];

    // Build case-insensitive lookup
    const CONFIG_MAP_LOWER = Object.fromEntries(
      Object.entries(CONFIG_MAP).map(([k, v]) => [k.toLowerCase(), [k, v]])
    );
    const STRATEGY_BIN_KEYS = new Set(["binsBelow", "minBinsBelow", "maxBinsBelow", "defaultBinsBelow"]);
    // Minutes-valued keys where literal null = "disabled" (OOR auto-close waits).
    // A quoted "null" string is rejected, not silently coerced.
    const NUMERIC_OR_NULL_KEYS = new Set([
      "outOfRangeWaitMinutes",
      "outOfRangeWaitMinutesAbove",
      "outOfRangeWaitMinutesBelow",
    ]);

    for (const [key, val] of Object.entries(changes)) {
      const match = CONFIG_MAP[key] ? [key, CONFIG_MAP[key]] : CONFIG_MAP_LOWER[key.toLowerCase()];
      if (!match) { unknown.push(key); continue; }
      let normalizedVal = val;
      if (STRATEGY_BIN_KEYS.has(match[0])) {
        const numericVal = Number(val);
        if (!Number.isFinite(numericVal)) {
          unknown.push(key);
          continue;
        }
        normalizedVal = Math.min(binsBelowCap(), Math.max(MIN_SAFE_BINS_BELOW, Math.round(numericVal)));
      }
      if (match[0] === "rebalanceBinsBelow" || match[0] === "rebalanceBinsAbove") {
        const numericVal = Number(val);
        if (!Number.isFinite(numericVal)) {
          unknown.push(key);
          continue;
        }
        normalizedVal = Math.min(69, Math.max(1, Math.round(numericVal)));
      }
      if (NUMERIC_OR_NULL_KEYS.has(match[0])) {
        if (val === null) {
          normalizedVal = null; // explicit disable — must survive, not fall through `??`
        } else {
          const numericVal = Number(val);
          if (!Number.isFinite(numericVal) || numericVal < 0) {
            unknown.push(key);
            continue;
          }
          normalizedVal = numericVal;
        }
      }
      if (match[0] === "closeAuditGroupMode" && !["off", "shadow", "enforce"].includes(val)) { unknown.push(key); continue; }
      if (match[0] === "exitPriorityFeeFloorMode" && !["off", "shadow", "enforce"].includes(val)) { unknown.push(key); continue; }
      if (match[0] === "exitPriorityFeeFloorMicroLamports") {
        // µL/CU, finite, 1,000 … 100,000; capped at maxExitPriorityFeeMicroLamports where it is used.
        if (!isValidExitFeeFloor(val)) { unknown.push(key); continue; }
        normalizedVal = Math.round(Number(val));
      }
      // Bin-distribution shapes through the shared normaliser (bin-shape.js, 2026-12-18): an unknown
      // word is refused, an alias (bidask, any case) is stored canonical (spot | curve | bid_ask).
      if (match[0] === "defaultShape" || match[0] === "harvestStraddleShape") {
        const shape = canonicalShape(val);
        if (!shape) { unknown.push(key); continue; }
        normalizedVal = shape;
      }
      if (match[0] === "harvestStraddleDecisionMode" && !STRADDLE_DECISION_MODES.includes(val)) { unknown.push(key); continue; }
      if (match[0] === "sameTokenPoolPreference" && !SAME_TOKEN_POOL_PREFERENCES.includes(val)) { unknown.push(key); continue; }
      if (match[0] === "txFloorScope" && !TX_FLOOR_SCOPES.includes(val)) { unknown.push(key); continue; }
      if ((match[0] === "runupEntryMode" || match[0] === "runupEntryRangeMode") && !isValidRunupValue(match[0], val)) { unknown.push(key); continue; }
      if (RUNUP_NUMERIC_KEYS.includes(match[0])) {
        // The two sides must fit one position account together, also when both change in this call.
        const otherKey = { runupEntryBinsBelow: "runupEntryBinsAbove", runupEntryBinsAbove: "runupEntryBinsBelow" }[match[0]];
        const other = otherKey && (isValidRunupValue(otherKey, changes[otherKey]) ? changes[otherKey] : config.screening[otherKey]);
        if (!isValidRunupValue(match[0], val, { other })) { unknown.push(key); continue; }
        normalizedVal = val === null ? null : Number(val);
      }
      if (match[0] === "topPerformersWindows") {
        normalizedVal = topWindowsInput(val); // a list or "1h,2h"; an unknown entry is refused
        if (!normalizedVal) { unknown.push(key); continue; }
      }
      if (match[0] === "degenLaneMode" && !isValidDegenValue(match[0], val)) { unknown.push(key); continue; }
      if (match[0] === "degenMinTvlUsd" || match[0] === "degenMaxPoolSharePct" || match[0] === "degenGraceMinutes") {
        // Ranges: degenRangeText (tvl-lane.js); the band must stay under the normal minimum.
        if (!isValidDegenValue(match[0], val, { minTvl: changes.minTvl ?? config.screening.minTvl })) { unknown.push(key); continue; }
        normalizedVal = Number(val);
      }
      if (match[0] === "profitGraceStopLossMode" && !PROFIT_GRACE_STOP_LOSS_MODES.includes(val)) { unknown.push(key); continue; }
      // off | shadow only: enforce (a close inside the profit grace, 2026-12-18) is set by the operator in
      // user-config.json, never by a model — like trailRereadShadowMode.
      if (match[0] === "graceBackstopStopMode" && !GRACE_BACKSTOP_UPDATE_MODES.includes(val)) { unknown.push(key); continue; }
      if (match[0] === "graceLockShadowMode" && !["off", "shadow"].includes(val)) { unknown.push(key); continue; } // log only: no enforce
      if (match[0] === "readingGuardMode" && !["off", "shadow"].includes(val)) { unknown.push(key); continue; } // log only: no enforce
      if (match[0] === "stopConfirmShadowMode" && !["off", "shadow"].includes(val)) { unknown.push(key); continue; } // log only: no enforce
      if (match[0] === "trailStartShadowMode" && !["off", "shadow"].includes(val)) { unknown.push(key); continue; } // log only: no enforce
      // off | shadow only: enforce makes readings not management-ready (pauses exits) and is set by the
      // operator in user-config.json (read at startup and on hot reload), never by a model.
      if (match[0] === "txUnindexedGuardMode" && !["off", "shadow"].includes(val)) { unknown.push(key); continue; }
      if (match[0] === "tvlRelativeExitMode" && !["off", "shadow"].includes(val)) { unknown.push(key); continue; } // log only: no enforce
      if (match[0] === "holdLimitBounceMode" && !["off", "shadow"].includes(val)) { unknown.push(key); continue; } // log only: no enforce
      // off | shadow only: enforce (an exit-timing rule, 2026-12-17) is set by the operator in user-config.json
      // (read at startup and on hot reload), never by a model — like the other operator-only exit keys.
      if (match[0] === "trailRereadShadowMode" && !["off", "shadow"].includes(val)) { unknown.push(key); continue; }
      if (match[0] === "tvlFloorExitDistressMode" && !isValidTvlDistressValue(match[0], val)) { unknown.push(key); continue; }
      if (TVL_DISTRESS_NUMERIC_KEYS.includes(match[0])) {
        if (!isValidTvlDistressValue(match[0], val)) { unknown.push(key); continue; }
        normalizedVal = Number(val);
      }
      if (match[0] === "tvlFloorExitLiquidityMode" && !isValidTvlLiquidityValue(match[0], val)) { unknown.push(key); continue; }
      if (TVL_LIQUIDITY_NUMERIC_KEYS.includes(match[0])) {
        if (!isValidTvlLiquidityValue(match[0], val)) { unknown.push(key); continue; }
        normalizedVal = Number(val);
      }
      if (match[0] === "tvlRelativeExitPct") {
        if (!(Number.isFinite(Number(val)) && Number(val) >= 10 && Number(val) <= 90)) { unknown.push(key); continue; }
        normalizedVal = Number(val);
      }
      if (match[0] === "tvlRelativeExitMinReadings") {
        if (!(Number.isInteger(Number(val)) && Number(val) >= 2)) { unknown.push(key); continue; }
        normalizedVal = Number(val);
      }
      if (match[0] === "tvlRelativeExitMinMinutes") {
        if (!(Number.isFinite(Number(val)) && Number(val) >= 5)) { unknown.push(key); continue; }
        normalizedVal = Number(val);
      }
      if (match[0] === "flowGuardShadowMode" && !["off", "shadow"].includes(val)) { unknown.push(key); continue; } // log only: no enforce
      if (match[0] === "graceLockShadowArmPct" || match[0] === "graceLockShadowDropPct") {
        if (!(Number.isFinite(Number(val)) && Number(val) > 0)) { unknown.push(key); continue; }
        normalizedVal = Number(val);
      }
      if (match[0] === "firstEntryProbationMode" && !FIRST_ENTRY_PROBATION_MODES.includes(val)) { unknown.push(key); continue; }
      if (match[0] === "firstEntryProbationPct") {
        // Must be a loss threshold: 0 or above would close every first entry at once.
        if (!(Number.isFinite(Number(val)) && Number(val) < 0)) { unknown.push(key); continue; }
        normalizedVal = Number(val);
      }
      if (match[0] === "firstEntryProbationMin") {
        if (!Number.isFinite(Number(val))) { unknown.push(key); continue; }
        normalizedVal = firstEntryProbationConfig({ firstEntryProbationMin: Number(val) }).min; // floored at 10
      }
      if (match[0] === "lowYieldClaimQuietMinutes" || match[0] === "lowYieldPersistMinutes" || match[0] === "lowYieldVerifyMinutes") {
        // Minutes, finite, 0 … 240 (0 = guard off, the old behaviour).
        if (!isValidLowYieldMinutes(val)) { unknown.push(key); continue; }
        normalizedVal = Number(val);
      }
      if (match[0] === "lowYieldCooldownHours") {
        // Hours, finite, 0 … 72 (0 = no pool cooldown after a low-yield close).
        if (!isValidLowYieldCooldownHours(val)) { unknown.push(key); continue; }
        normalizedVal = Number(val);
      }
      if (match[0] === "postStopCooldownMode" && !POST_STOP_COOLDOWN_MODES.includes(val)) { unknown.push(key); continue; }
      if (match[0] === "freshLaneMode" && !FRESH_LANE_MODES.includes(val)) { unknown.push(key); continue; } // capture only: no enforce
      if (match[0] === "freshLanePollSec") {
        if (!isValidFreshLanePollSec(val)) { unknown.push(key); continue; } // ≥ 30 s
        normalizedVal = Number(val);
      }
      if (match[0] === "postCloseTrackEnabled") {
        if (!isValidPostCloseTrackEnabled(val)) { unknown.push(key); continue; } // true / false
        normalizedVal = val === true || val === "true";
      }
      if (match[0] === "postCloseTrackHours") {
        if (!isValidPostCloseTrackHours(val)) { unknown.push(key); continue; } // 1–24 h
        normalizedVal = Number(val);
      }
      if (match[0] === "freshLaneTrackHours") {
        if (!isValidFreshLaneTrackHours(val)) { unknown.push(key); continue; } // 1–24 h
        normalizedVal = Number(val);
      }
      if (match[0] === "postStopCooldownCountsOperator") {
        if (!(val === true || val === false || val === "true" || val === "false")) { unknown.push(key); continue; }
        normalizedVal = val === true || val === "true";
      }
      if (match[0] === "postStopCooldownHours") {
        if (!Number.isFinite(Number(val))) { unknown.push(key); continue; }
        normalizedVal = postStopCooldownConfig({ postStopCooldownHours: Number(val) }).hours; // clamped to 1–72
      }
      if ((match[0] === "maxHoldMode" || match[0] === "maxHoldEvolveMode") && !MAX_HOLD_MODES.includes(val)) { unknown.push(key); continue; }
      if (match[0] === "maxHoldMinutes") {
        if (!Number.isFinite(Number(val))) { unknown.push(key); continue; }
        normalizedVal = nearestGridMinutes(val); // one of 240 / 360 / 480 / 720 / 1440
      }
      if (match[0] === "holdThinPoolYoungTokenHours") {
        // Hours, finite, 0 … 720 (0 = off: the limit applies to young tokens too).
        if (!isValidYoungTokenHours(val)) { unknown.push(key); continue; }
        normalizedVal = Number(val);
      }
      if (match[0] === "holdThinPoolAvgCostBasis") {
        if (![true, false, "true", "false"].includes(val)) { unknown.push(key); continue; }
        normalizedVal = val === true || val === "true";
      }
      if (match[0] === "marketPnlDisplayEnabled") {
        if (![true, false, "true", "false"].includes(val)) { unknown.push(key); continue; }
        normalizedVal = val === true || val === "true";
      }
      if (match[0] === "lifecycleNotifyEnabled") {
        if (![true, false, "true", "false"].includes(val)) { unknown.push(key); continue; }
        normalizedVal = val === true || val === "true";
      }
      if (match[0] === "maxHoldAppliesToAdopted") {
        if (![true, false, "true", "false"].includes(val)) { unknown.push(key); continue; }
        normalizedVal = val === true || val === "true";
      }
      if (match[0] === "closeAuditGroupSince") {
        normalizedVal = normalizeReauditSince(val);
        if (normalizedVal == null && val !== null && val !== "") { unknown.push(key); continue; }
      }
      if (match[0] === "closeAuditReauditSince") {
        // ISO timestamp, or null to clear; anything unparseable is rejected.
        normalizedVal = normalizeReauditSince(val);
        if (normalizedVal == null && val !== null && val !== "") { unknown.push(key); continue; }
      }
      applied[match[0]] = normalizedVal;
    }

    // Playstyle preset → resolve to a bins range (plan #2). Explicit bins in the same call win;
    // otherwise inject the preset's min/max/default so the existing bins apply+persist machinery
    // handles the rest. An invalid style is rejected (dropped to `unknown`).
    if (applied.playstyle != null) {
      const styleKey = String(applied.playstyle).toLowerCase();
      const preset = PLAYSTYLE_PRESETS[styleKey];
      if (!preset) {
        delete applied.playstyle;
        unknown.push(`playstyle (must be ${Object.keys(PLAYSTYLE_PRESETS).join("|")})`);
      } else {
        applied.playstyle = styleKey;
        if (applied.minBinsBelow == null) applied.minBinsBelow = preset.min;
        if (applied.maxBinsBelow == null) applied.maxBinsBelow = preset.max;
        if (applied.defaultBinsBelow == null) applied.defaultBinsBelow = preset.max;
      }
    }

    if (Object.keys(applied).length === 0) {
      log("config", `update_config failed — unknown keys: ${JSON.stringify(unknown)}, raw changes: ${JSON.stringify(changes)}`);
      return { success: false, unknown, reason };
    }

    let userConfig = {};
    if (fs.existsSync(USER_CONFIG_PATH)) {
      try {
        userConfig = JSON.parse(fs.readFileSync(USER_CONFIG_PATH, "utf8"));
      } catch (error) {
        return { success: false, error: `Invalid user-config.json: ${error.message}`, reason };
      }
    }

    // Degen lane: latch the graces that ended under the settings still in force (tvl-lane.js).
    if (["degenLaneMode", "degenGraceMinutes", "degenMinTvlUsd", "minTvl"].some((k) => k in applied)) {
      try { stampOpenTvlLanes(); } catch (e) { log("config_warn", `[DEGEN_LANE] grace latch before the change failed: ${e.message}`); }
    }

    // Apply to live config immediately
    for (const [key, val] of Object.entries(applied)) {
      if (key.startsWith("_")) continue;
      const [section, field, third] = CONFIG_MAP[key];
      const isNestedField = typeof third === "string";
      if (isNestedField) {
        if (!config[section][field] || typeof config[section][field] !== "object") config[section][field] = {};
        const before = config[section][field][third];
        config[section][field][third] = val;
        log("config", `update_config: config.${section}.${field}.${third} ${redactConfigValue(key, before)} → ${redactConfigValue(key, val)}`);
      } else {
        const before = config[section][field];
        config[section][field] = val;
        log("config", `update_config: config.${section}.${field} ${redactConfigValue(key, before)} → ${redactConfigValue(key, val)} (verify: ${redactConfigValue(key, config[section][field])})`);
      }
    }
    if (
      applied.binsBelow != null ||
      applied.minBinsBelow != null ||
      applied.maxBinsBelow != null ||
      applied.defaultBinsBelow != null
    ) {
      config.strategy.minBinsBelow = Math.min(binsBelowCap(), Math.max(MIN_SAFE_BINS_BELOW, Math.round(Number(config.strategy.minBinsBelow ?? MIN_SAFE_BINS_BELOW))));
      config.strategy.maxBinsBelow = Math.min(binsBelowCap(), Math.max(config.strategy.minBinsBelow, Math.round(Number(config.strategy.maxBinsBelow ?? config.strategy.minBinsBelow))));
      config.strategy.defaultBinsBelow = Math.max(
        config.strategy.minBinsBelow,
        Math.min(
          config.strategy.maxBinsBelow,
          Math.round(Number(config.strategy.defaultBinsBelow ?? config.strategy.maxBinsBelow)),
        ),
      );
    }

    // Persist GMGN tuning to gmgn-config.json, and everything else to user-config.json.
    let gmgnConfig = {};
    if (fs.existsSync(GMGN_CONFIG_PATH)) {
      try { gmgnConfig = JSON.parse(fs.readFileSync(GMGN_CONFIG_PATH, "utf8")); } catch { /**/ }
    }
    let wroteUserConfig = false;
    let wroteGmgnConfig = false;
    for (const [key, val] of Object.entries(applied)) {
      if (key.startsWith("_")) continue;
      const [section, field, third] = CONFIG_MAP[key] || [];
      const persistPath = Array.isArray(third) ? third : null;
      const nestedField = typeof third === "string" ? third : null;
      if (section === "gmgn") {
        if (nestedField) {
          if (!gmgnConfig[field] || typeof gmgnConfig[field] !== "object") gmgnConfig[field] = {};
          gmgnConfig[field][nestedField] = val;
        } else {
          gmgnConfig[field] = val;
        }
        wroteGmgnConfig = true;
        continue;
      }
      if (Array.isArray(persistPath) && persistPath.length > 0) {
        let target = userConfig;
        for (const part of persistPath.slice(0, -1)) {
          if (!target[part] || typeof target[part] !== "object" || Array.isArray(target[part])) {
            target[part] = {};
          }
          target = target[part];
        }
        target[persistPath[persistPath.length - 1]] = val;
      } else {
        userConfig[key] = val;
      }
      wroteUserConfig = true;
    }
    const tunedAt = new Date().toISOString();
    if (wroteUserConfig) {
      userConfig._lastAgentTune = tunedAt;
      writeUserConfigAtomic(USER_CONFIG_PATH, userConfig); // temp + fsync + rename (D10, 2026-11-30): never a torn file
      for (const key of Object.keys(applied)) configKeySaves.set(key, (configKeySaves.get(key) ?? 0) + 1);
    }
    if (wroteGmgnConfig) {
      gmgnConfig._lastAgentTune = tunedAt;
      fs.writeFileSync(GMGN_CONFIG_PATH, JSON.stringify(gmgnConfig, null, 2));
    }

    // Restart cron jobs if intervals changed
    const intervalChanged = applied.managementIntervalMin != null
      || applied.screeningIntervalMin != null
      || applied.healthCheckIntervalMin != null
      || applied.pnlPollIntervalSec != null
      || applied.pnlDiscoveryIntervalSec != null;
    if (intervalChanged && _cronRestarter) {
      _cronRestarter();
      log("config", `Cron restarted — management: ${config.schedule.managementIntervalMin}m, screening: ${config.schedule.screeningIntervalMin}m, health: ${config.schedule.healthCheckIntervalMin}m`);
    }

    // Save as a lesson — but skip ephemeral per-deploy interval changes
    // (managementIntervalMin / screeningIntervalMin change every deploy based on volatility;
    //  the rule is already in the system prompt, storing it 75+ times is pure noise)
    const lessonsKeys = Object.keys(applied).filter(
      k => !k.startsWith("_") && k !== "managementIntervalMin" && k !== "screeningIntervalMin"
    );
    if (lessonsKeys.length > 0) {
      const summary = lessonsKeys.map(k => `${k}=${redactConfigValue(k, applied[k])}`).join(", ");
      addLesson(`[SELF-TUNED] Changed ${summary} — ${reason}`, ["self_tune", "config_change"]);
    }

    log("config", `Agent self-tuned: ${JSON.stringify(redactAppliedConfig(applied))} — ${reason}`);
    return { success: true, applied: redactAppliedConfig(applied), unknown, reason };
  },
};

/**
 * swap_token arguments as a tool caller (the model, Telegram, the CLI) may pass them: the
 * internal-only options of swapToken are removed — `amount_raw` (a raw sell amount is for the
 * bot's own sell-all paths, which call swapToken directly) and `after_execute` (a log-only hook).
 * Everything else is passed on unchanged. Pure.
 */
export const SWAP_TOOL_INTERNAL_ONLY_ARGS = Object.freeze(["amount_raw", "after_execute"]);
export function sanitizeSwapToolArgs(args) {
  if (!args || typeof args !== "object") return args;
  const out = { ...args };
  for (const k of SWAP_TOOL_INTERNAL_ONLY_ARGS) delete out[k];
  return out;
}

// Tools that modify on-chain state (need extra safety checks)
const WRITE_TOOLS = new Set([
  "deploy_position",
  "claim_fees",
  "close_position",
  "rebalance_position",
  "swap_token",
]);
const PROTECTED_TOOLS = new Set([
  ...WRITE_TOOLS,
  "self_update",
]);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Swap a base token back to SOL with retry. Jupiter can transiently fail (no route,
 * quote error) and a single attempt silently leaves the token unsold — this retries
 * with a delay, re-fetching the balance each attempt (amounts can shift on partial
 * fills). Treats both a throw AND result.success===false / missing tx as failure.
 * Returns { swapped, result, token, balances } — swapped=false if nothing to do or all
 * attempts failed. `balances`/`token` are surfaced so callers can capture exit-swap cost.
 *
 * After a close (2026-10-18, exit-swap-wait.js): `expectedTokens` = base tokens the close
 * returned (null = unknown → the old behaviour, no wait, pooled read only). With it, the
 * balance of the mint is read on the primary RPC at or after `minContextSlot` (the close's
 * slot) until it reaches 90 % of the expectation (≤ 6 reads, 2 s apart), and that reading
 * replaces the pooled read's figure for the mint on every attempt. A reading at or after the
 * close's slot is final even under the 90 % (price moved while the close landed, 2026-10-21).
 * `checkRemainder` reads the
 * wallet once more after the swap and warns (log + one Telegram line) when what is left is
 * worth more than dustSweepMaxUsd — the sweeper never sells that. `deps` is for tests.
 *
 * Strict labels (2026-12-21, STRICT_EXIT_SWAP_LABELS: "after close", "after claim"): a FAILED
 * wallet snapshot ({ tokens: [], error }) is a failed attempt — retried by this loop, and after
 * the last one the result carries `balance_unreadable: true` (never "nothing to swap") — unless
 * the fresh primary-RPC reading of the mint exists, which is then sold; a token WITHOUT a market
 * price is valued at the pool reference price when known, else sold as an urgent remainder of
 * unknown value (no impact hold, no slippage cap: the dust sweeper never sells an unpriced
 * token). Every other label (the dust sweeper) keeps the old `!token || token.usd < 0.10` test.
 */
export async function swapBaseToSolWithRetry(baseMint, label, {
  urgent = false, expectedTokens = null, expectedSource = null, minContextSlot = null, refPriceSol = null,
  checkRemainder = false, pair = null, symbol = null, deps = null,
  // { position } — the AFTER-CLOSE exit swap of a position's base token only (efficiency review
  // J1, jupiter-build-shadow.js, LOG ONLY): with jupiterBuildShadowMode=shadow the attempt whose
  // /execute accepted the swap starts one read-only /build quote. null (every other caller) = nothing.
  buildShadow = null,
} = {}) {
  // A run-up entry may be holding bought tokens of this mint: they are its deposit, not a remainder
  // (mint-reservation.js). Wait for it, then sell what is there. No wait and no await otherwise.
  if (isMintReserved(baseMint)) {
    const waited = await waitForMint(baseMint, { sleep: deps?.sleep || sleep });
    log("executor", `[EXIT_SWAP] ${pair || label}: waited ${Math.round(waited / 1000)} s for a run-up entry in the same token${isMintReserved(baseMint) ? " — still running, selling anyway" : ""}`);
  }
  const endSale = beginMintSale(baseMint);
  try {
    return await sellBaseToSol(baseMint, label, { urgent, expectedTokens, expectedSource, minContextSlot, refPriceSol, checkRemainder, pair, symbol, deps, buildShadow });
  } finally { endSale(); }
}

async function sellBaseToSol(baseMint, label, { urgent, expectedTokens, expectedSource, minContextSlot, refPriceSol, checkRemainder, pair, symbol, deps, buildShadow }) {
  // The mint to sell IS SOL (2026-11-26): an operator position in a pool whose token X is SOL
  // (SOL-HYPE Hm6oyHv3 2026-11-25) has base_mint = wSOL, and the "after close" call tried to swap
  // the wallet's whole free SOL balance (◎2.5756) SOL → SOL three times — it failed only because
  // Jupiter refuses a same-token swap. Nothing to sell: no wait, no quote, no retry, no
  // remainder check, no Telegram. (The non-SOL leg is sold by the asset_mints call.)
  if (isSolMint(baseMint) || (config.tokens?.SOL && baseMint === config.tokens.SOL)) {
    log("executor", `[EXIT_SWAP] ${pair || label}: base token is SOL — nothing to swap`);
    return { swapped: false, result: null, token: null, base_is_sol: true };
  }
  const d = {
    getWalletBalances, swapToken, getSwapQuote, readWalletMintBalance, sleep, sendHTML, getSolPriceUsd,
    now: () => Date.now(), ...(deps || {}),
  };
  const strict = STRICT_EXIT_SWAP_LABELS.has(label);
  const sym0 = symbol || getCachedSymbol(baseMint) || String(baseMint).slice(0, 8);
  // One shadow chain per call (= per swap attempt chain): its hook fires for the attempt that sold.
  let shadowChain = null;
  if (buildShadow?.position && jupiterBuildShadowMode(config.management) === "shadow") {
    shadowChain = createBuildShadowChain({
      position: buildShadow.position,
      pair: pair || sym0,
      deps: { log, fetchBuild: fetchJupiterBuildQuote, amend: amendExitSwapBuildShadow, ...(deps?.buildShadow || {}) },
    });
  }
  const useFresh = expectedTokens != null && Number.isFinite(Number(expectedTokens));
  let waitResult = null;
  if (useFresh && shouldWaitForCloseTokens(expectedTokens, refPriceSol)) {
    waitResult = await waitForCloseTokens({
      mint: baseMint, symbol: sym0, expectedTokens: Number(expectedTokens), minContextSlot, expectedSource,
      readBalance: d.readWalletMintBalance, sleep: d.sleep, log, now: d.now,
    });
  }
  let lastToken = null;
  let lastSolPrice = null;
  const out = await (async () => {
    const attempts = Math.max(1, Number(config.management.autoSwapRetryAttempts ?? 3));
    const delayMs = Math.max(0, Number(config.management.autoSwapRetryDelayMs ?? 3000));
    // Jupiter's API gateway answers 429 in bursts (103 auto-swap hits in the 30 days to
    // 2026-09-25; one close left its remainder unsold after three attempts 3 s apart). A
    // rate-limited attempt gets a longer wait (8 s × streak) and up to
    // autoSwapRateLimitExtraAttempts additional tries; other failures keep the old policy.
    const extra429 = Math.max(0, Number(config.management.autoSwapRateLimitExtraAttempts ?? 2));
    const isRateLimited = (err) => /\b429\b|too many requests/i.test(String(err ?? ""));
    let lastErr = null;
    let rateLimitStreak = 0;
    let maxAttempts = attempts;
    let swapSent = false;        // strict labels: a swap was actually attempted by this call
    let balanceUnreadable = null; // strict labels: why the LAST attempt could not read the balance
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        // The fresh primary-RPC reading of the mint (at or after the close's slot) replaces the
        // pooled read's figure: attempt 1 reuses the wait's last reading, later attempts read again.
        let mintOverride = null;
        if (useFresh) {
          let fresh = null;
          let freshReading = null; // carries the reading's raw amount (amount_raw / decimals / ui_balance)
          if (attempt === 1 && waitResult) {
            fresh = waitResult.balance;
            freshReading = waitResult;
          } else {
            try {
              const r = await d.readWalletMintBalance(baseMint, { minContextSlot });
              fresh = r?.balance ?? null;
              freshReading = r;
            } catch (e) {
              log("executor_warn", `[EXIT_SWAP] fresh balance read failed (using the pooled read): ${e.message}`);
            }
          }
          if (fresh != null && Number.isFinite(Number(fresh))) {
            mintOverride = {
              mint: baseMint, balance: Number(fresh),
              ...(freshReading?.amount_raw != null ? { amount_raw: freshReading.amount_raw, decimals: freshReading.decimals } : {}),
              ...(freshReading?.ui_balance != null ? { ui_balance: freshReading.ui_balance } : {}),
            };
          }
        }
        // Selling does not wait for a slow DLMM Pro read (only the wallet total uses the positions).
        const balances = await d.getWalletBalances({ ...(mintOverride ? { mintOverride } : {}), ...(proManaged(config.management) ? { proWaitMs: 0 } : {}) });
        let token = balances.tokens?.find((t) => t.mint === baseMint);
        // Strict labels: an unknown value is sold like an urgent exit (no hold, no cap) — see the header.
        let valueUnknown = false;
        if (strict) {
          let solFallback = 0;
          try { solFallback = Number(d.getSolPriceUsd?.()) || 0; } catch { /* display cache only */ }
          const r = resolveExitSwapToken({ balances, baseMint, mintOverride, symbol: sym0, refPriceSol, solPriceFallback: solFallback });
          if (r.solPrice > 0) lastSolPrice = r.solPrice;
          if (r.kind === "unreadable") {
            balanceUnreadable = r.reason;
            throw new Error(`wallet balance read failed (${r.reason})`);
          }
          balanceUnreadable = null;
          if (r.kind === "nothing") {
            // A successful reading: nothing left (already sold, or a known value under $0.10).
            return { swapped: swapSent, result: null, token: null };
          }
          token = r.token;
          valueUnknown = !r.valueKnown;
          if (r.snapshotFailed) {
            log("executor_warn", `[EXIT_SWAP] ${token.symbol || sym0}: wallet snapshot failed (${balances?.error ? "read error" : "no token list"}) — selling the fresh reading of ${fmtTokens(token.balance)} tokens`);
          }
          if (valueUnknown) {
            log("executor_warn", `[EXIT_SWAP] ${token.symbol || sym0}: ${fmtTokens(token.balance)} tokens with no market or pool price — value unknown, selling as an urgent remainder (no impact hold, no slippage cap)`);
          } else if (r.valueSource === "pool_price") {
            log("executor", `[EXIT_SWAP] ${token.symbol || sym0}: no market price — valued at the pool price ($${token.usd.toFixed(2)})`);
          }
        }
        // Before every sell path (dust sweep, after close, after claim), priced or not.
        const nft = token ? positionNftReason(token) : null;
        if (nft) {
          log("executor_warn", `[EXIT_SWAP] ${token.symbol || sym0}: not sold — ${nft}`);
          return { swapped: swapSent, result: null, token: null };
        }
        if (token) lastToken = token;
        if (Number(balances?.sol_price) > 0) lastSolPrice = Number(balances.sol_price);
        if (!strict && (!token || token.usd < 0.10)) {
          // Nothing left to swap (already sold or dust) — treat as done.
          return { swapped: attempt > 1, result: null, token: null };
        }
        // Sell-all amount in the mint's smallest units (token-amount.js, 2026-12-21): the wallet
        // balance's raw amount goes to /order exactly; `token.balance` (whole tokens) is the
        // fallback when the reading carried none.
        const sellRaw = typeof token.amount_raw === "string" && /^\d+$/.test(token.amount_raw) && token.amount_raw !== "0" ? token.amount_raw : null;
        // A Token-2022 ScaledUiAmount mint: the RPC's UI figure differs from the real quantity, and
        // `token.usd` is UI figure × price with the price's unit unverified — so the USD-based
        // impact hold and slippage cap are not applied to it (it is sold like an urgent remainder).
        const scaledMint = token.ui_balance != null && Number(token.ui_balance) !== Number(token.balance);
        if (scaledMint && attempt === 1) {
          log("executor", `[EXIT_SWAP] ${token.symbol || sym0}: scaled-UI mint (RPC UI figure ${fmtTokens(token.ui_balance)} vs ${fmtTokens(token.balance)} tokens held${sellRaw ? `, raw ${sellRaw}` : ""}) — selling the real quantity; impact hold and slippage cap not applied (USD basis unverified)`);
        }
        const urgentNow = urgent || valueUnknown || scaledMint;
        // Exit-swap price-impact guard: quote first, compare against market value
        // (the same metric recordExitSwapOutcome measures post-hoc).
        // Checked on attempt 1 only (impact won't recover within the retry delay).
        // Fail-open: any quote error proceeds to the normal swap.
        if (attempt === 1) {
          try {
            const maxImpact = Number(config.management.exitSwapMaxImpactPct ?? 5);
            const solPrice = Number(balances?.sol_price) || 0;
            // Only guard remainders the dust sweeper can retry later (<= dustSweepMaxUsd);
            // larger balances are urgent-exit inventory (e.g. a stop close mid-dump,
            // brain-SOL $40.39 @ 11% impact 2026-07-14) — holding those to dodge slippage
            // strands a collapsing token with no auto-sell path. Pay the impact and exit.
            const sweeperCeiling = Number(config.management.dustSweepMaxUsd ?? 25);
            // Urgent exits (stop / crash / rug) never hold: the token is collapsing and the sweeper
            // would re-quote a falling price (P(DOOM)-SOL 2026-09-26: a $24.25 stop-loss remainder
            // was held at 6.7% impact while the token kept dumping).
            if (!urgentNow && maxImpact > 0 && solPrice > 0 && token.usd > 0 && token.usd <= sweeperCeiling) {
              const quote = await d.getSwapQuote({ input_mint: baseMint, output_mint: "SOL", amount: token.balance, ...(sellRaw ? { amount_raw: sellRaw } : {}) });
              if (quote?.out_amount != null) {
                const quotedUsd = (quote.out_amount / 1e9) * solPrice;
                const impactPct = ((token.usd - quotedUsd) / token.usd) * 100;
                if (impactPct > maxImpact) {
                  const sym = token.symbol || baseMint.slice(0, 8);
                  if (config.management.exitSwapGuardEnabled) {
                    log("executor", `[EXIT_SWAP_GUARD] skipping ${label} swap of ${sym} ($${token.usd.toFixed(2)}): quoted impact ${impactPct.toFixed(1)}% > ${maxImpact}% cap — holding; dust sweeper re-quotes on later passes`);
                    // Mark the mint as guard-deferred so the dust sweeper can still reach
                    // it even if a NEW position is later opened on the same mint. Without
                    // this the sweeper's open-position skip strands the balance (CATE,
                    // 2026-07-27). Non-fatal: a persistence failure must not block the
                    // close path, it just leaves the balance to the old behaviour.
                    try {
                      recordDeferredExitSwap(baseMint, { usd: token.usd, impact_pct: impactPct, label });
                    } catch (e) {
                      log("executor_warn", `recordDeferredExitSwap failed (non-fatal): ${e.message}`);
                    }
                    return { swapped: false, skipped_high_impact: true, impact_pct: impactPct, result: null, token, balances };
                  }
                  log("executor", `[EXIT_SWAP_GUARD_SHADOW] would skip ${label} swap of ${sym} ($${token.usd.toFixed(2)}): quoted impact ${impactPct.toFixed(1)}% > ${maxImpact}% cap (exitSwapGuardEnabled=false)`);
                }
              }
            }
          } catch (e) {
            log("executor_warn", `[EXIT_SWAP_GUARD] quote check failed (fail-open): ${e.message}`);
          }
        }
        // Slippage cap (Charon audit C1 pattern — our /order historically sent no
        // slippageBps, so Jupiter's RTSE chose the tolerance on every auto-swap).
        // Tier by the same boundary the exit-swap guard uses: remainders the dust
        // sweeper can retry later (<= dustSweepMaxUsd) get a fixed cap — a
        // slippage-exceeded fill failure just falls to the retry/sweeper machinery.
        // Larger balances are urgent-exit inventory that MUST fill (a capped swap
        // failing mid-dump strands a collapsing token) — those keep RTSE.
        let capBps = null;
        {
          const cap = Number(config.management.swapSlippageCapBps ?? 500);
          const sweepCeil = Number(config.management.dustSweepMaxUsd ?? 25);
          if (!urgentNow && cap > 0 && token.usd <= sweepCeil) {
            if (config.management.swapSlippageCapEnabled) {
              capBps = cap;
            } else if (attempt === 1) {
              log("executor", `[SLIPPAGE_CAP_SHADOW] would cap ${label} swap of ${token.symbol || baseMint.slice(0, 8)} ($${token.usd.toFixed(2)}) at ${cap} bps — RTSE currently decides (swapSlippageCapEnabled=false)`);
            }
          }
        }
        log("executor", `Auto-swapping ${label} ${token.symbol || baseMint.slice(0, 8)} (${valueUnknown ? "value unknown" : `$${token.usd.toFixed(2)}`}) back to SOL (attempt ${attempt}/${attempts})${capBps ? ` [slippage cap ${capBps} bps]` : ""}`);
        swapSent = true;
        const swapArgs = { input_mint: baseMint, output_mint: "SOL", amount: token.balance, ...(sellRaw ? { amount_raw: sellRaw } : {}), slippage_bps: capBps };
        // called by swapToken only when /execute accepted the swap; `attempt` = this attempt (1-based)
        if (shadowChain) swapArgs.after_execute = (ctx) => shadowChain.afterExecute({ ...ctx, attempt });
        const swapResult = await d.swapToken(swapArgs);
        const ok = swapResult && swapResult.success !== false && !swapResult.error && (swapResult.tx || swapResult.amount_out);
        if (ok) {
          // Sold — drop any guard-deferral marker so the sweeper's open-position
          // exception doesn't linger for this mint. Non-fatal.
          try { clearDeferredExitSwap(baseMint); } catch { /* ignore */ }
          return { swapped: true, result: swapResult, token, balances };
        }
        lastErr = swapResult?.error || swapResult?.reason || "swap returned no tx";
      } catch (e) {
        lastErr = e.message;
      }
      if (isRateLimited(lastErr)) {
        rateLimitStreak++;
        maxAttempts = Math.min(attempts + extra429, Math.max(maxAttempts, attempt + 1));
      } else {
        rateLimitStreak = 0;
      }
      log("executor_warn", `Auto-swap ${label} attempt ${attempt}/${maxAttempts} failed: ${lastErr}`);
      if (attempt < maxAttempts) {
        const wait = rateLimitStreak > 0 ? Math.max(delayMs, 8000 * rateLimitStreak) : delayMs;
        if (rateLimitStreak > 0) log("executor", `[SWAP_RATE_LIMIT] Jupiter 429 on ${label} swap (${rateLimitStreak} in a row) — waiting ${Math.round(wait / 1000)} s before attempt ${attempt + 1}/${maxAttempts}`);
        await d.sleep(wait);
      }
    }
    if (strict && balanceUnreadable) {
      // Not "nothing to swap": the wallet could not be read. The caller reports it as not sold;
      // checkRemainder below (after close) still reads the mint on the primary RPC and warns.
      log("executor_warn", `Auto-swap ${label} failed after ${maxAttempts} attempts — wallet balance could not be read (${balanceUnreadable}); base token may be left unsold (${baseMint.slice(0, 8)})`);
      return { swapped: false, result: null, token: null, balance_unreadable: true, error: `wallet balance read failed (${balanceUnreadable})` };
    }
    log("executor_warn", `Auto-swap ${label} failed after ${maxAttempts} attempts — base token left unsold (${baseMint.slice(0, 8)})`);
    return { swapped: false, result: null, token: null };
  })();
  if (checkRemainder && !out.skipped_high_impact) {
    const rem = await checkExitRemainder({
      baseMint, label, pair, symbol: lastToken?.symbol || sym0, minContextSlot, refPriceSol,
      swapTx: out.result?.tx || null, swappedToken: out.token || lastToken, solPriceUsd: lastSolPrice ?? (strict ? strictSolPriceFallback(d) : null), d,
    });
    if (rem) out.remainder_above_ceiling = rem;
  }
  return out;
}

// Strict labels only: the shared display SOL price, when the swap's own snapshots gave none.
function strictSolPriceFallback(d) {
  try {
    const p = Number(d.getSolPriceUsd?.());
    return Number.isFinite(p) && p > 0 ? p : null;
  } catch { return null; }
}

// Tests only (efficiency S3): the swap function behind afterCloseSwapCall, and a tool of toolMap.
// Each setter returns its restore function. They refuse unless MERIDIAN_DATA_DIR is set — the test
// runner always sets it (scripts/run-tests.js), production never does — so no production code path
// can rewrite the tool map through them.
function assertTestHookAllowed(name) {
  if (!process.env.MERIDIAN_DATA_DIR) throw new Error(`${name} is a test hook: refused (MERIDIAN_DATA_DIR is not set)`);
}
let _afterCloseSwapForTests = null;
export function _setAfterCloseSwapForTests(fn) {
  assertTestHookAllowed("_setAfterCloseSwapForTests");
  _afterCloseSwapForTests = typeof fn === "function" ? fn : null;
  return () => { _afterCloseSwapForTests = null; };
}
export function _setToolForTests(name, fn) {
  assertTestHookAllowed("_setToolForTests");
  const prev = toolMap[name];
  toolMap[name] = fn;
  return () => { toolMap[name] = prev; };
}

/**
 * The fields recordExitSwapOutcome gets from an exit swap — the same as the success path below
 * builds inline (kept inline there so the key-off path is untouched; a test compares the two), or
 * null when the swap landed no figure. Used only for an early swap's untaken outcome (S4).
 */
function exitSwapOutcomeFields({ swapResult, token, balances, refPriceSol }) {
  const { outRaw, source } = swapSolReceivedRaw(swapResult);
  if (!outRaw) return null;
  const solReceived = Number(outRaw) / 1e9; // SOL output is lamports (9 dp)
  const solPrice = Number(balances?.sol_price) || 0;
  return {
    sol_received: solReceived,
    sol_received_source: source,
    sol_received_quoted: swapResult.amount_out != null && Number.isFinite(Number(swapResult.amount_out)) ? Number(swapResult.amount_out) / 1e9 : null,
    gas_sol: swapResult.gas_cost_sol ?? null,
    market_usd: token?.usd ?? null,
    market_usd_source: token?.usd_source ?? null, // "pool_price" when the feed had no price
    value_usd: solPrice > 0 ? solReceived * solPrice : null,
    tokens_swapped: token?.balance ?? null,
    ref_price_sol: refPriceSol ?? null,
    // free on the /order answer (efficiency review J1), as on the success path
    fee_bps: swapResult.fee_bps_applied ?? null,
    router: swapResult.router ?? null,
  };
}

/**
 * S3 review S4: an early exit swap whose outcome the success block never took (it threw before),
 * on a close that reported success — so its record exists. Applies the swap's outcome to that
 * record (recordExitSwapOutcome, once). true = applied, false = nothing to apply / no record.
 */
async function applyUntakenEarlySwapOutcome(s, hint) {
  if (!s?.ok || !hint?.position) return false;
  const { swapped, result: swapResult, token, balances } = s.value || {};
  if (!swapped) return false;
  const fields = exitSwapOutcomeFields({ swapResult, token, balances, refPriceSol: hint.exit_ref_price_sol });
  if (!fields) return false;
  const { recordExitSwapOutcome } = await import("../lessons.js");
  const recorded = recordExitSwapOutcome(hint.position, fields) === true;
  // J1: the log-only /build quote (if one was started) is logged and amended now that the outcome
  // is on the record (no-op without one).
  settleBuildShadowSwap(hint.position, { recorded, landed_out_raw: fields.sol_received_source === "tx_meta" ? swapResult.amount_out_landed : null });
  return recorded;
}

/**
 * The "after close" exit swap of a close's base token: ONE place builds its arguments, from the
 * close's hint — the close result (exitSwapEarly off) or the identical hint closePosition hands
 * over once the account is verified closed (exitSwapEarly on, efficiency review S3). `swapFn` is
 * for tests.
 */
export function afterCloseSwapCall(hint, args, swapFn = _afterCloseSwapForTests || swapBaseToSolWithRetry) {
  if (!isSolMint(hint.base_mint)) args.onProgress?.("swapping", `Auto-swapping ${hint.base_mint.slice(0, 8)} back to SOL via Jupiter…`);
  return swapFn(hint.base_mint, "after close", {
    urgent: args.urgent === true,
    // wait for the close's own tokens before selling (exit-swap-wait.js, CLAUDIA-SOL 2026-10-18)
    expectedTokens: hint.expected_base_tokens ?? null,
    expectedSource: hint.expected_base_source ?? null,
    minContextSlot: hint.close_slot ?? null,
    refPriceSol: hint.exit_ref_price_sol ?? null,
    checkRemainder: true,
    pair: hint.pool_name || null,
    // log-only /build quote beside this swap, late or early (efficiency review J1,
    // jupiterBuildShadowMode); the key is absent from the options in mode off
    ...(hint.position && jupiterBuildShadowMode(config.management) === "shadow" ? { buildShadow: { position: hint.position } } : {}),
  });
}

/**
 * Options of an after-claim swap: the pool's active-bin reference price for the BASE mint (the
 * claim result's claim_ref_price_sol, SOL per whole base token), so a claimed token without a
 * market price is valued at the pool price and the usual tiers apply — as after a close. Any
 * other mint (the non-SOL Y leg), or a claim result without the price → no options (an unpriced
 * token is then sold as urgent). Pure.
 */
export function afterClaimSwapOptions(mint, claimResult) {
  const px = Number(claimResult?.claim_ref_price_sol);
  return mint === claimResult?.base_mint && Number.isFinite(px) && px > 0 ? { refPriceSol: px } : {};
}

/**
 * After an exit swap: what is left of the mint in the wallet, and is it above the dust-sweeper
 * ceiling (which never sells it)? Warns once (log + one Telegram line) and returns
 * { usd, tokens } then; null otherwise or when the reading / price is unavailable.
 */
async function checkExitRemainder({ baseMint, label, pair, symbol, minContextSlot, refPriceSol, swapTx, swappedToken, solPriceUsd, d }) {
  const ceiling = Number(config.management.dustSweepMaxUsd ?? 25);
  if (!(ceiling > 0)) return null;
  let tokens = null;
  for (let i = 0; i < 2 && tokens == null; i++) {
    try {
      const r = await d.readWalletMintBalance(baseMint, { minContextSlot, afterSignature: swapTx });
      if (r?.balance != null) tokens = Number(r.balance);
    } catch (e) {
      log("executor_warn", `[EXIT_SWAP] remainder check read failed: ${e.message}`);
      return null;
    }
    if (tokens == null && i === 0) await d.sleep(2000);
  }
  if (tokens == null || !(tokens > 0)) return null;
  const usd = remainderUsd({ remainderTokens: tokens, swappedToken, refPriceSol, solPriceUsd });
  if (usd == null || !(usd > ceiling)) return null;
  log("executor_warn", `[EXIT_SWAP] remainder $${usd.toFixed(2)} left unsold above the sweeper ceiling ($${ceiling}): ${fmtTokens(tokens)} ${symbol}${pair ? ` (${pair})` : ""} after the ${label} swap — the dust sweeper will not sell it`);
  try {
    await d.sendHTML(remainderAboveCeilingMessage({ symbol, pair, usd, tokens, ceilingUsd: ceiling, escape: escapeHTML }));
  } catch (e) {
    log("telegram_error", `notify exit remainder failed: ${e.message}`);
  }
  return { usd: Math.round(usd * 100) / 100, tokens };
}

/**
 * Sweep leftover non-SOL wallet tokens back to SOL (net-positive dust only).
 * Catches residue from failed auto-swaps, bypassed close paths, and partial
 * fills. Rules:
 *   - skip SOL/USDC and any mint with an OPEN tracked position
 *   - skip below dustSweepMinUsd (swap gas + Jupiter route minimums make tiny
 *     dust net-negative; its ATA rent stays counted in AUM as recoverable)
 *   - skip above dustSweepMaxUsd (deliberate holdings, e.g. skip_swap closes —
 *     never auto-sold)
 * Each successful sweep also reclaims the ~0.002 SOL ATA rent, so anything
 * above the floor is net-positive. Never throws.
 */
// D2: the dust sweeper (deferred exit swaps included) counts as in flight while it runs.
export async function sweepWalletDust(...args) {
  if (isDraining()) return { swept: [], skipped_large: [], reclaimed_atas: 0 }; // D2: no new sweep during shutdown
  return withActivity("dust_sweep", () => sweepWalletDustInner(...args));
}

// skipMint(mint): left for the next sweep. The position agent's latched closes can run beside this sweep: between
// a close and its own swap the returned tokens look like dust, and the close would find nothing left to sell.
async function sweepWalletDustInner({ skipMint = () => false } = {}) {
  const out = { swept: [], skipped_large: [], reclaimed_atas: 0 };
  try {
    if (!config.management.dustSweepEnabled) return out;
    const SOL_MINT = "So11111111111111111111111111111111111111112";
    const minUsd = Number(config.management.dustSweepMinUsd ?? 0.25);
    const maxUsd = Number(config.management.dustSweepMaxUsd ?? 25);
    const balances = await getWalletBalances({});
    if (!Array.isArray(balances?.tokens)) return out;
    const openMints = new Set(getTrackedPositions(true).map((p) => p.base_mint).filter(Boolean));
    // Mints the exit-swap guard deferred to this sweeper (see the skip below).
    let deferredMints = new Set();
    try {
      deferredMints = new Set(Object.keys(getDeferredExitSwaps()));
    } catch (e) {
      log("executor_warn", `getDeferredExitSwaps failed (treating as none): ${e.message}`);
    }

    for (const t of balances.tokens) {
      if (!t.mint || t.mint === SOL_MINT || t.symbol === "SOL") continue;
      if (t.mint === config.tokens?.USDC) continue;
      if (skipMint(t.mint)) continue;
      if (isMintReserved(t.mint) || hasPendingMint(t.mint)) continue; // bought for a run-up entry that is being deposited right now
      // Skip mints belonging to an OPEN position — a wallet balance there is normally
      // claimed-fee residue. EXCEPTION: balances the exit-swap guard explicitly
      // deferred. Those are remainders from an ALREADY-CLOSED position that the guard
      // handed to this sweeper; a later re-entry into the same pool must not strand
      // them (CATE, 2026-07-27 — closed 19:14 leaving $11.50 at 6.6% impact,
      // re-deployed 19:21, unsellable thereafter). A DLMM position's live inventory
      // lives in its position/bin accounts, never the wallet ATA, so sweeping a
      // guard-deferred wallet balance cannot touch the open position's liquidity.
      if (openMints.has(t.mint) && !deferredMints.has(t.mint)) continue;
      const usd = Number(t.usd) || 0;
      if (usd < minUsd) continue;
      if (usd > maxUsd) { out.skipped_large.push({ symbol: t.symbol, usd }); continue; }

      const { swapped, result: swapResult } = await swapBaseToSolWithRetry(t.mint, "dust sweep");
      if (!swapped) continue;
      const solOut = swapResult?.amount_out ? Number(swapResult.amount_out) / 1e9 : null;
      out.swept.push({ symbol: t.symbol || t.mint.slice(0, 8), usd, sol: solOut });
      // Reclaim the now-empty ATA's rent (same pattern as the close path).
      try {
        await sleep(2000);
        const { closeEmptyTokenAccount } = await import("./wallet.js");
        if (!skipMint(t.mint)) await closeEmptyTokenAccount(t.mint); // a close of this token may have begun meanwhile
      } catch (e) {
        log("executor_warn", `Dust sweep: ATA rent reclaim failed for ${t.symbol}: ${e.message}`);
      }
    }

    if (out.swept.length) {
      const lines = out.swept
        .map((s) => `${escapeHTML(s.symbol)} $${s.usd.toFixed(2)}${s.sol ? ` → ◎${s.sol.toFixed(5)}` : ""}`)
        .join(" · ");
      log("executor", `Dust sweep: ${out.swept.length} token(s) swept — ${lines}`);
      sendHTML(`🧹 <b>Dust swept</b> ${lines} <i>(+◎0.002 rent each)</i>`)
        .catch((e) => log("telegram_error", `notify dust-sweep failed: ${e.message}`));
    }

    // Janitor pass: reclaim rent from empty ATAs left stranded by prior swaps,
    // failed closes, or skip_swap decisions the loop above never touched
    // (this is also where Token-2022 mints — most pump.fun tokens — get
    // caught now that closeEmptyTokenAccount is program-aware). Capped to
    // bound RPC/tx spend per pass; never allowed to break the sweep.
    try {
      const { listEmptyTokenAccounts, closeEmptyTokenAccount } = await import("./wallet.js");
      const empties = await listEmptyTokenAccounts();
      const candidates = empties.filter(
        (e) => e.mint && !skipMint(e.mint) && !isMintReserved(e.mint) && !hasPendingMint(e.mint) && e.mint !== SOL_MINT && e.mint !== config.tokens?.USDC && !openMints.has(e.mint)
      );
      const batch = candidates.slice(0, 5);
      let reclaimedLamports = 0;
      for (const e of batch) {
        if (skipMint(e.mint)) continue; // asked again: the closes before it took time
        const res = await closeEmptyTokenAccount(e.mint);
        if (res?.success) {
          out.reclaimed_atas++;
          reclaimedLamports += e.lamports;
        }
      }
      if (out.reclaimed_atas > 0) {
        log("executor", `[DUST] reclaimed ${out.reclaimed_atas} empty ATA(s), ~${(reclaimedLamports / 1e9).toFixed(5)} SOL rent`);
      }
    } catch (e) {
      log("executor_warn", `Dust sweep: ATA janitor pass failed (non-fatal): ${e.message}`);
    }
  } catch (e) {
    log("executor_warn", `Dust sweep failed (non-fatal): ${e.message}`);
  }
  return out;
}

/**
 * Execute a tool call with safety checks and logging.
 */
// D2: the tools that send transactions. A call counts as in flight for its whole run — a close
// includes its after-close swap — and none is started once shutdown has begun.
export const TX_TOOLS = new Set(["deploy_position", "claim_fees", "close_position", "rebalance_position", "swap_token"]);
/**
 * The other tools a model can call that change something: settings, notes, lessons, lists, the code. A model
 * answer cut off by the output cap runs none of them (llm-fallback.js toolCallProblem). A tool in neither set is a
 * read; test/llm-fallback-tools.test.js fails when a new tool is in none of the three lists.
 */
export const STATE_TOOLS = new Set([
  "update_config", "self_update", "set_position_note", "add_pool_note", "add_smart_wallet", "remove_smart_wallet",
  "add_lesson", "pin_lesson", "unpin_lesson", "clear_lessons", "add_strategy", "set_active_strategy", "remove_strategy",
  "add_to_blacklist", "remove_from_blacklist", "block_deployer", "unblock_deployer",
]);

export async function executeTool(name, args = {}, opts = {}) {
  const tool = String(name || "").replace(/<.*$/, "").trim();
  if (!TX_TOOLS.has(tool)) return executeToolInner(name, args, opts);
  if (isDraining()) {
    try { log("executor_warn", `${tool} refused: the bot is shutting down (no new transaction is started)`); } catch { /* logging must not throw here */ }
    return { error: "The bot is shutting down: no new transaction is started", tool };
  }
  const mint = tool === "close_position" ? peekTrackedPosition(args?.position_address)?.base_mint : null;
  if (walletOps.mode() !== "off") return executeWalletTool(tool, mint, () => executeToolInner(name, args, opts), args, opts);
  if (!mint) return withActivity(`tool:${tool}`, () => executeToolInner(name, args, opts));
  const closed = beginMintClose(mint); // mint-reservation.js: the after-close swap is part of the call
  try { return await withActivity(`tool:${tool}`, () => executeToolInner(name, args, opts)); } finally { closed(); }
}

walletOps.setMode(exitRulesMode(config.pnl));
walletOps.logTo((line) => log("wallet_ops", line));
walletOps.addExternal((key) => {
  if (!key.startsWith("mint:")) return null;
  const mint = key.slice(5);
  return isMintReserved(mint) ? "a run-up entry in this token" : isMintBeingSold(mint) ? "a sale of this token" : null;
});
/** exitRulesAlwaysOn shadow | enforce: the same call through wallet-ops.js. Waiting is not yet a wallet operation in flight. */
async function executeWalletTool(tool, mint, work, args, opts) {
  const addr = args?.position_address;
  const enforced = walletOps.enforced();
  if (enforced && tool === "close_position" && walletOps.closing(addr)) return { success: false, error: `A close for ${String(addr).slice(0, 8)}… is already in progress` };
  const closed = mint ? beginMintClose(mint) : () => {}; // from here on, waiting included, the dust sweep leaves the token alone
  try {
    const rowNow = () => peekTrackedPosition(addr);
    return await walletOps.run(toolSpec(tool, args, { row: rowNow(), rowNow, isDraining, operator: opts.operatorOverride === true, soft: opts.softExit === true }), async () => {
      // The deploy check must not join a position read that began before this deploy's turn.
      // In flight from here on: a shutdown waits for it, and one that began during the wait stops it.
      return withActivity(`tool:${tool}`, async () => {
        if (enforced && tool === "deploy_position") {
          await waitForPositionReadsIdle(5_000);
          if (isDraining()) return { error: "The bot is shutting down: no new transaction is started", tool };
        }
        const changed = enforced ? opts.atTurn?.() : null; // the caller's decision may be out of date by now
        if (changed) { log("safety_block", `${tool} not run: ${changed}`); return { success: false, blocked: true, error: changed, reason: changed }; }
        return work();
      });
    });
  } finally { closed(); }
}

// Call context, never arguments. defaultRange: the caller left a deploy's range to the bot. modelCall
// ({ poolFacts }): the call came from a model, whose schema has no pool figures (agent.js). llmTook: what the bot
// waited for the model that decided the call (llm-timing.js), for the notice only.
async function executeToolInner(name, args = {}, { operatorOverride = false, defaultRange = false, modelCall = null, llmTook = null } = {}) {
  const startTime = Date.now();

  // Strip model artifacts like "<|channel|>commentary" appended to tool names
  name = name.replace(/<.*$/, "").trim();

  // ─── Validate tool exists ─────────────────
  let fn = toolMap[name];
  if (!fn) {
    const error = `Unknown tool: ${name}`;
    log("error", error);
    return { error };
  }

  // Operator rights come only from the call context ({ operatorOverride: true }), never from the
  // arguments: an `_operator_override` found there is dropped, whoever sent it (2026-12-27).
  if (args && Object.hasOwn(args, "_operator_override")) {
    const { _operator_override: _dropped, ...rest } = args;
    args = rest;
    log("executor_warn", `[TOOL_ARGS] ${name}: _operator_override in the arguments ignored — operator rights come from the call context`);
  }

  // HOLD is a runtime safety boundary, not merely a prompt instruction. The
  // scheduled management cycle and fast poller already guard their action maps,
  // but direct LLM calls (including health checks) enter here without either
  // context. Only explicit operator commands pass operatorOverride=true.
  if (name === "close_position" && !operatorOverride) {
    const tracked = getTrackedPosition(args?.position_address);
    // The exceptions (hold-override.js): the TVL exit and the thin-pool hold limit, and only
    // while the position carries that rule's fresh confirmation stamp, written by the rule
    // itself in enforce mode (the arg alone opens nothing).
    if (tracked?.hold_mode === true && !holdOverrideActive(tracked, config.management, args?.hold_override)) {
      const reason = "Position is On Hold; automatic and LLM closes are disabled. Use explicit /close to override.";
      log("safety_block", `close_position blocked for ${args.position_address}: ${reason}`);
      return { blocked: true, reason };
    }
    if (tracked?.hold_mode === true) {
      log("executor", `[HOLD_OVERRIDE] close_position on held ${args.position_address}: HOLD overridden (${describeHoldOverride(tracked, args?.hold_override)})`);
    }
  }

  if (name === "rebalance_position" && !operatorOverride) {
    const tracked = getTrackedPosition(args?.position_address);
    if (tracked?.hold_mode === true) {
      const reason = "Position is On Hold; automatic and LLM rebalances are disabled. Use explicit /rebalance to override.";
      log("safety_block", `rebalance_position blocked for ${args.position_address}: ${reason}`);
      return { blocked: true, reason };
    }
  }

  // ─── Pre-execution safety checks ──────────
  if (PROTECTED_TOOLS.has(name)) {
    // Operator provenance is visible to the safety cases (rebalance_position uses it).
    const safetyCheck = await runSafetyChecks(name, args, { operatorOverride, defaultRange, modelCall });
    if (!safetyCheck.pass) {
      log("safety_block", `${name} blocked: ${safetyCheck.reason}`);
      return {
        blocked: true,
        reason: safetyCheck.reason,
      };
    }
    if (safetyCheck.runup) { // the pool just ran up (runup-entry.js)
      const deploy = fn;
      fn = (a) => deployWithRunup(deploy, a, safetyCheck.runup);
    }
    if (safetyCheck.wide) { // a bigger deploy (wide-for-big.js)
      const deploy = fn;
      fn = (a) => deploy(a, safetyCheck.wide);
    }
  }

  // ─── Execute ──────────────────────────────
  // Efficiency review S3 (exitSwapEarly, default off): closePosition starts the after-close swap
  // through this handle once the account is verified closed; its outcome is processed below, after
  // closePosition has returned (so after the record it amends exists). Off: no handle, no callback.
  const earlyExitSwap = (name === "close_position" && exitSwapEarlyEnabled(config.management) && !args.skip_swap)
    ? createEarlyExitSwap((hint) => afterCloseSwapCall(hint, args))
    : null;
  // S3 review S4: the close reported success (its record exists) — the finally applies an early
  // swap's outcome nobody took. Only set with an early-swap handle.
  let closeReportedSuccess = false;
  try {
    const callArgs = operatorOverride ? { ...args, _operator_override: true } : args;
    const result = await fn(earlyExitSwap ? { ...callArgs, on_close_landed: earlyExitSwap.start } : callArgs);
    const duration = Date.now() - startTime;
    const success = result?.success !== false && !result?.error;
    if (earlyExitSwap) {
      closeReportedSuccess = success;
      // S3 review S3: the close failed after its early swap had started (e.g. the record write
      // threw) — the sale goes on the failed result and to Telegram before the result is returned.
      if (!success && earlyExitSwap.started()) {
        await processEarlySwapAfterFailedClose({
          handle: earlyExitSwap, result, log,
          context: `close_position ${String(args?.position_address || "").slice(0, 8)}`,
          maxImpactPct: config.management.exitSwapMaxImpactPct,
          notify: (html) => sendHTML(html).catch((e) => log("telegram_error", `[EXIT_SWAP_EARLY] notice failed: ${e.message}`)),
          escape: escapeHTML, txUrl: solscanTx,
        });
        // J1: no record to amend — a pending /build quote is logged only and dropped (no-op without one).
        const shadowPos = earlyExitSwap.hint()?.position;
        if (shadowPos) settleBuildShadowSwap(shadowPos, { recorded: false });
      }
    }

    // Closed and recorded before: only what is left of its token in the wallet is sold (a straddle that stopped late).
    // So are the tokens of a DLMM Pro close that could only withdraw and left the position open.
    if ((result?.already_closed || result?.partial === "position_left_open") && result.base_mint && !args.skip_swap) {
      const left = await afterCloseSwapCall({ base_mint: result.base_mint, pool_name: result.pool_name, ...(result.partial ? { expected_base_tokens: result.expected_base_tokens, close_slot: result.close_slot } : {}) }, args).catch((e) => { log("executor_warn", `Leftover of a closed position not sold: ${e.message}`); return null; });
      if (left?.swapped && left.result) { // no result = a retry found nothing left, nothing known to be sold
        result.leftover_sold = true;
        const r = left.result, landed = Number(r?.amount_out_landed);
        const sol = (r?.amount_out_source === "tx_meta" && landed > 0 ? landed : Number(r?.amount_out)) / 1e9;
        notifySwap({
          inputSymbol: left.token?.symbol || result.base_mint.slice(0, 8), outputSymbol: "SOL", amountIn: left.token?.balance,
          amountOut: Number.isFinite(sol) ? sol.toFixed(6) : null, tx: r?.tx, valueSol: Number.isFinite(sol) ? sol : null, owner: getTrackedPosition(args.position_address) || null,
        }).catch((e) => log("telegram_error", `notifySwap (leftover) failed: ${e.message}`));
      }
    }

    logAction({
      tool: name,
      args,
      result: summarizeResult(result),
      duration_ms: duration,
      success,
    });

    if (success) {
      if (name === "swap_token" && result.tx) {
        const SOL_MINT = "So11111111111111111111111111111111111111112";
        const symFor = (mint) => (mint === SOL_MINT || mint === "SOL")
          ? "SOL"
          : (getCachedSymbol(mint) || mint?.slice(0, 8) || "?");
        notifySwap({ inputSymbol: symFor(args.input_mint), outputSymbol: symFor(args.output_mint), amountIn: result.amount_in, amountOut: result.amount_out, tx: result.tx, llmTook })
          .catch((e) => log("telegram_error", `notifySwap failed: ${e.message}`));
      } else if (name === "deploy_position") {
        // Enrich with the entry snapshot trackPosition just recorded (mcap,
        // fee yield, volatility, crowd momentum) — the "why we entered" context.
        const trackedNew = result.position ? getTrackedPosition(result.position) : null;
        notifyDeploy({
          pair: result.pool_name || args.pool_name || args.pool_address?.slice(0, 8),
          amountSol: args.amount_y ?? args.amount_sol ?? 0,
          position: result.position,
          tx: result.txs?.[0] ?? result.tx,
          pool: result.pool || args.pool_address,
          priceRange: result.price_range,
          rangeCoverage: result.range_coverage,
          binStep: result.venue ? null : result.bin_step,
          baseFee: result.base_fee,
          lazy: !!args.lazy,
          strategy: result.venue ? "one even range" : args.strategy || trackedNew?.strategy,
          binCount: result.venue ? null : result.wide_for_big ? result.bin_range.max - result.bin_range.min + 1 : result.runup_entry && !result.runup_entry.fallback
            ? result.runup_entry.bins_below + result.runup_entry.bins_above + 1
            : (Number(args.bins_below) || 0) + (Number(args.bins_above) || 0) + 1 || null,
          entryShape: wideEntryText(result) ?? runupEntryText(result.runup_entry),
          llmTook,
          entryMcap: trackedNew?.entry_mcap ?? null,
          feeTvl24h: trackedNew?.fee_tvl_ratio ?? null,
          volatility: trackedNew?.volatility ?? null,
          momentum: trackedNew?.organic_momentum?.classification ?? null,
          owner: { adopted: false, tvl_lane: trackedNew?.tvl_lane ?? null, ...(result.venue ? { venue: result.venue } : {}) }, // 🤖 + the PRO and lane marks
        }).catch((e) => log("telegram_error", `notifyDeploy failed: ${e.message}`));
      } else if (name === "close_position") {
        // Resolve currencies explicitly before notifying: under solMode the
        // legacy *_usd result fields carry SOL, so only the *_true fields (or
        // non-solMode legacy values) may be presented as dollars.
        const solMode = !!config.management.solMode;
        // Outcome classification (fee-death ≠ win) drives the emoji. Ratios
        // cancel units, so solMode SOL values classify identically.
        let closeOutcome = null;
        try {
          closeOutcome = classifyOutcome({
            pnl_pct: result.pnl_pct,
            fees_earned_usd: result.fees_usd ?? 0,
            initial_value_usd: result.deployed_usd ?? 0,
            close_reason: result.reason,
          });
        } catch { /* emoji falls back to pnl sign */ }
        notifyClose({
          position: args.position_address || null,
          // who opened it (🤖 bot / 🧑 manual): the tracked row outlives the close
          owner: getTrackedPosition(args.position_address) || { adopted: false },
          pair: result.pool_name || args.position_address?.slice(0, 8),
          pnlSol: result.pnl_sol ?? (solMode ? result.pnl_usd : null) ?? 0,
          pnlUsd: result.pnl_usd_true ?? (solMode ? null : result.pnl_usd),
          pnlPct: result.pnl_pct ?? 0,
          deployedSol: result.deployed_sol_true ?? result.deployed_sol ?? 0,
          deployedUsd: result.deployed_usd_true ?? (solMode ? null : result.deployed_usd),
          feesSol: result.fees_sol_true ?? (solMode ? result.fees_usd : null) ?? 0,
          feesUsd: result.fees_usd_true ?? (solMode ? null : result.fees_usd),
          holdTime: result.hold_time,
          strategy: result.strategy,
          reason: result.reason,
          pool: result.pool,
          tx: result.close_txs?.[0] ?? result.txs?.[0],
          outcome: closeOutcome,
          gasSol: result.total_gas_sol ?? result.gas_cost_sol ?? null,
          peakPnlPct: result.peak_pnl_pct ?? null,
          llmTook,
        }).catch((e) => log("telegram_error", `notifyClose failed: ${e.message}`));
        // Note low-yield closes in pool memory so screener avoids redeploying. With an early-swap
        // handle a non-string reason cannot throw here before the swap's outcome is taken (S4).
        const lowYieldReason = earlyExitSwap ? (typeof args.reason === "string" ? args.reason : "") : args.reason;
        if (lowYieldReason && lowYieldReason.toLowerCase().includes("yield")) {
          const poolAddr = result.pool || args.pool_address;
          if (poolAddr) addPoolNote({ pool_address: poolAddr, note: `Closed: low yield (fee/TVL below threshold) at ${new Date().toISOString().slice(0,10)}` }).catch?.(() => {});
        }
        // Auto-swap base token back to SOL unless user said to hold (retried).
        if (!args.skip_swap && result.base_mint) {
          // An early swap (started by closePosition after the landing) is the same call; its
          // outcome — or its throw — lands here exactly where the late one's does.
          const earlySwap = earlyExitSwap?.take() ?? null;
          const { swapped, result: swapResult, token, balances, skipped_high_impact, impact_pct, remainder_above_ceiling, balance_unreadable, error: swapReadError } = earlySwap
            ? unwrapSettled(await earlySwap)
            : await afterCloseSwapCall(result, args);
          let exitSwapRecorded = false;
          let exitSwapLandedRaw = null;
          if (remainder_above_ceiling) result.exit_remainder_unsold = remainder_above_ceiling;
          if (skipped_high_impact) {
            // Guard held the token — steer the LLM away from re-selling it manually
            // at the same bad quote (mechanical closes never read this; agent closes do).
            result.auto_swapped = false;
            result.auto_swap_note = `Auto-swap intentionally SKIPPED: quoted price impact ${impact_pct.toFixed(1)}% exceeds the ${config.management.exitSwapMaxImpactPct}% cap. The base token is held for a better exit (dust sweeper re-quotes later). Do NOT call swap_token now.`;
          }
          if (balance_unreadable && !swapped) {
            // The wallet could not be read on any attempt: not sold, and not "nothing to sell".
            result.auto_swapped = false;
            result.auto_swap_note = `Auto-swap did NOT run: ${swapReadError || "the wallet balance could not be read"}. The position is closed; its base token may still be in the wallet (the dust sweeper sells a priced remainder up to $${config.management.dustSweepMaxUsd ?? 25} on a later pass). Do NOT call close_position again.`;
          }
          if (swapped) {
            // Tell the model the swap already happened so it doesn't call swap_token again
            result.auto_swapped = true;
            result.auto_swap_note = `Base token already auto-swapped back to SOL (${token?.symbol || result.base_mint.slice(0, 8)} → SOL). Do NOT call swap_token again.`;
            // What landed in the wallet (the swap transaction's own balances); Jupiter's reported
            // output is 0.1 % higher on a SOL output (its fee comes off after it) and is only the
            // fallback when the transaction could not be read (2026-11-25).
            const landedRaw = Number(swapResult?.amount_out_landed);
            const useLanded = swapResult?.amount_out_source === "tx_meta" && Number.isFinite(landedRaw) && landedRaw > 0;
            const outRaw = useLanded ? landedRaw : swapResult?.amount_out;
            const solReceivedSource = useLanded ? "tx_meta" : "quote";
            if (outRaw) result.sol_received = outRaw;
            if (useLanded) exitSwapLandedRaw = swapResult.amount_out_landed;

            // Thread the realized exit-swap cost back into the closed-performance
            // record. recordPerformance already ran inside closePosition with a
            // market-priced final value (before this swap), so its PnL omits the
            // exit slippage + swap gas. Advisory/additive — see recordExitSwapOutcome.
            if (outRaw && result.position) {
              try {
                const solReceived = Number(outRaw) / 1e9; // SOL output is lamports (9 dp)
                const solPrice = Number(balances?.sol_price) || 0;
                const valueUsd = solPrice > 0 ? solReceived * solPrice : null;
                const { recordExitSwapOutcome, exitSwapSlippageSol } = await import("../lessons.js");
                exitSwapRecorded = recordExitSwapOutcome(result.position, {
                  sol_received: solReceived,
                  sol_received_source: solReceivedSource,
                  sol_received_quoted: swapResult.amount_out != null && Number.isFinite(Number(swapResult.amount_out)) ? Number(swapResult.amount_out) / 1e9 : null,
                  gas_sol: swapResult.gas_cost_sol ?? null,
                  market_usd: token?.usd ?? null,
                  market_usd_source: token?.usd_source ?? null, // "pool_price" when the feed had no price
                  value_usd: valueUsd,
                  tokens_swapped: token?.balance ?? null,
                  ref_price_sol: result.exit_ref_price_sol ?? null,
                  // free on the /order answer (efficiency review J1): Jupiter's applied fee + winning router
                  fee_bps: swapResult.fee_bps_applied ?? null,
                  router: swapResult.router ?? null,
                }) === true;
                // Slippage against the pool price the close was valued at; the market feed
                // (token.usd) is only the fallback when the pool reference is unavailable.
                const poolSlipSol = exitSwapSlippageSol({ tokens_swapped: token?.balance, ref_price_sol: result.exit_ref_price_sol, sol_received: solReceived });
                // Surface the exit swap in Telegram with value + slippage-vs-quote
                // (auto-swaps bypass executeTool's swap_token notify path).
                const slippageUsd = (poolSlipSol != null && solPrice > 0)
                  ? Math.round(poolSlipSol * solPrice * 100) / 100
                  : (token?.usd != null && valueUsd != null)
                    ? Math.round((token.usd - valueUsd) * 100) / 100
                    : null;
                const slippagePct = poolSlipSol != null
                  ? (poolSlipSol / (poolSlipSol + solReceived)) * 100
                  : (slippageUsd != null && token?.usd > 0)
                    ? (slippageUsd / token.usd) * 100
                    : null;
                notifySwap({
                  inputSymbol: token?.symbol || result.base_mint.slice(0, 8),
                  outputSymbol: "SOL",
                  amountIn: token?.balance,
                  amountOut: solReceived.toFixed(6),
                  tx: swapResult.tx,
                  valueSol: solReceived,
                  valueUsd,
                  slippageUsd,
                  slippagePct,
                  owner: getTrackedPosition(result.position) || null,
                }).catch((e) => log("telegram_error", `notifySwap (exit swap) failed: ${e.message}`));

              } catch (err) {
                log("executor_warn", `Failed to record exit-swap outcome: ${err.message}`);
              }
            }

            // Reclaim rent from empty ATA
            try {
              log("executor", `Reclaiming rent from empty ATA for mint ${result.base_mint}`);
              await new Promise(r => setTimeout(r, 2000)); // wait for swap to settle
              const { closeEmptyTokenAccount } = await import("./wallet.js");
              const closeResult = await closeEmptyTokenAccount(result.base_mint);
              if (closeResult.success) {
                result.rent_reclaimed_sol = 0.002;
                log("executor", `Rent reclaimed successfully: 0.002 SOL`);
              }
            } catch (err) {
              log("executor_warn", `Failed to reclaim rent: ${err.message}`);
            }
          }
          // The exit swap chain is over: the log-only /build quote (if one was started) can now be
          // logged and amended onto exit_swap (no-op without one).
          if (result.position) settleBuildShadowSwap(result.position, { recorded: exitSwapRecorded, landed_out_raw: exitSwapLandedRaw });
          args.onProgress?.("cleaning_ata", "Finalizing on-chain settlement & PnL accounting…");
        }
        if (!args.skip_swap && Array.isArray(result.asset_mints)) {
          const solMint = config.tokens.SOL;
          const extraMints = [...new Set(result.asset_mints)]
            .filter((mint) => mint && mint !== solMint && mint !== "SOL" && mint !== result.base_mint);
          for (const mint of extraMints) {
            await swapBaseToSolWithRetry(mint, "after close", { urgent: args.urgent === true });
          }
        }
      } else if (name === "claim_fees" && config.management.autoSwapAfterClaim && result.base_mint) {
        // Claims can contain fees in either pool leg. The historical path only
        // swept token X, which silently left a non-SOL token-Y fee behind for
        // manually created multi-asset positions. Preserve the old behavior for
        // normal meme/SOL positions while sweeping every non-SOL leg when the
        // claim result identifies it.
        const solMint = config.tokens.SOL;
        const claimMints = [...new Set(result.asset_mints || [result.base_mint])]
          .filter((mint) => mint && mint !== solMint && mint !== "SOL");
        for (const mint of claimMints) {
          await swapBaseToSolWithRetry(mint, "after claim", afterClaimSwapOptions(mint, result));
        }
      } else if (name === "rebalance_position" && result.success && result.rebalanced && !result.dry_run) {
        notifyRebalance({
          pair: result.pool_name || args.pool_name || result.pool?.slice(0, 8) || "SOL pair",
          pool: result.pool,
          oldPosition: result.old_position,
          newPosition: result.position,
          rebalanceCount: result.rebalance_count,
          strategy: result.strategy,
          binRange: result.bin_range,
          amountSol: result.amount_sol,
          amountX: result.amount_x,
          feesClaimedSol: result.fees_claimed_sol,
          cumulativeFeesSol: result.cumulative_fees_claimed_sol,
          gasSol: result.gas_cost_sol,
          reason: result.reason || args.reason,
          txs: result.txs,
          llmTook,
          owner: getTrackedPosition(result.old_position) || getTrackedPosition(result.position) || null,
        }).catch((e) => log("telegram_error", `notifyRebalance failed: ${e.message}`));
      }

      if (name === "deploy_position" || name === "close_position" || name === "rebalance_position") {
        try {
          // Schedule only (debounced, single-flight): the tool result never waits for the sync.
          const { requestSocketSync } = await import("./socket-monitor.js");
          requestSocketSync(name, { urgent: name !== "close_position" });
        } catch (e) {
          log("executor_warn", `Failed to sync WebSocket subscriptions after ${name}: ${e.message}`);
        }
      }
    }

    return result;
  } catch (error) {
    const duration = Date.now() - startTime;

    logAction({
      tool: name,
      args,
      error: error.message,
      duration_ms: duration,
      success: false,
    });

    // Return error to LLM so it can decide what to do
    return {
      error: error.message,
      tool: name,
    };
  } finally {
    // An early exit swap nobody processed: wait for it, so the tool's in-flight activity covers it,
    // and log its outcome. The close reported success but the handling above threw before it took
    // the outcome (S4): the record exists — apply the outcome to it now (once). Never throws.
    if (earlyExitSwap) {
      await earlyExitSwap.drain(log, `close_position ${String(args?.position_address || "").slice(0, 8)}`, {
        closeSucceeded: closeReportedSuccess,
        onUnprocessed: (s, hint) => applyUntakenEarlySwapOutcome(s, hint),
      });
    }
  }
}

/**
 * A deploy whose pool just ran up (runup-entry.js; every deploy check has passed). shadow: the usual
 * deploy, logged and stamped. enforce: buy the token side, then deposit both (runup-entry-deploy.js).
 */
async function deployWithRunup(deploy, args, plan) {
  const pair = args.pool_name || String(args.pool_address).slice(0, 8);
  if (plan.pro) {
    // A two-sided DLMM Pro entry is not built: the SOL-only range, with the reason on the record.
    const why = "a DLMM Pro pool takes a SOL-only range";
    log("deploy", `[RUNUP_ENTRY] ${pair}: ${why} (pool +${plan.change_pct} % in ${plan.timeframe || "the window"})`);
    return deploy(args, { runupStamp: plan.mode === "enforce" ? { runup_entry: runupFallbackStamp(plan, why) } : { runup_entry_shadow: { ...runupShadowStamp(plan), fallback: why } } });
  }
  const rangeNote = runupRangeNoteText(plan);
  if (rangeNote) log("deploy", `[RUNUP_ENTRY] ${pair}: ${rangeNote}`);
  if (plan.mode !== "enforce") {
    const small = buyTooSmall(plan.buy_sol);
    log("deploy", `[RUNUP_ENTRY_SHADOW] would open ${runupShapeText(plan)} on ${pair}: ◎${plan.buy_sol} of ◎${plan.total_sol} bought as the token${small ? ` — but SOL-only: ${small}` : ""} (runupEntryMode=shadow)`);
    return deploy(args, { runupStamp: { runup_entry_shadow: runupShadowStamp(plan) } });
  }
  if (process.env.DRY_RUN === "true") {
    log("deploy", `[RUNUP_ENTRY] ${pair}: DRY RUN — would open ${runupShapeText(plan)}, buying ◎${plan.buy_sol} of the token`);
    return deploy(args);
  }
  return deployRunupEntry({ args, plan, d: runupDeps(deploy) });
}
/** Everything the run-up entry does to the outside (runup-entry-deploy.js), for the entry and the resolver. */
function runupDeps(deploy = null) {
  const deps = {
    deploy, log, sleep, now: Date.now, race: withDeadline, stopping: isDraining,
    solMint: config.tokens.SOL,
    headroomBps: Math.min(500, Math.max(0, Number(config.management.harvestStraddleHeadroomBps ?? 100))),
    preflight: runupPreflight,
    preCheck: straddleBuyPreCheck,
    // skip_taker: a price question only — the wallet's balance was checked above.
    quote: (sol, mint) => getSwapQuote({ input_mint: config.tokens.SOL, output_mint: mint, amount: sol, skip_taker: true }),
    swap: swapToken,
    readBalance: readWalletMintBalance,
    // The primary RPC, where the bot's own transactions are sent.
    settle: ({ account, ...o }) => settleTx({ conn: getConnection(), ...o, account: account ? new PublicKey(account) : null, sleep: deps.sleep, stopping: deps.stopping, race: deps.race }),
    buyOutcome: (signature, mint) => fetchSwapTxOutcome(getConnection(), signature, { wallet: getWallet().publicKey.toString(), outputMint: mint, attempts: 1 }),
    historyHas: tokenHistoryHas,
    mintBusy: runupMintBusy,
    isTracked: (position) => !!getTrackedPosition(position),
    trackLanded: trackLandedRunup,
    discover: requestPositionDiscovery,
    // The tracked row must be stored before its pending record goes; bounded, never throws.
    flush: () => Promise.race([Promise.resolve().then(flushState).catch(() => {}), new Promise((r) => { setTimeout(r, 3000).unref?.(); })]),
    notify: (kind, info) => { sendHTML(runupNoticeHtml(kind, info, escapeHTML)).catch((e) => log("telegram_error", `run-up entry notice failed: ${e.message}`)); },
    ..._runupDepsForTests,
  };
  return deps;
}
/** Why the wallet's balance of a mint is not free for a run-up entry, or null. */
function runupMintBusy(mint, pool) {
  if (pendingProblem()) return `unsettled purchases cannot be read: ${pendingProblem()}`;
  if (isMintReserved(mint)) return "another entry in this token is running";
  if (isMintBeingSold(mint)) return "a sale of this token is running";
  if (getDeferredExitSwaps()[mint]) return "a deferred exit swap of this token is waiting";
  // A close that just landed: its own exit swap may not have started yet.
  const recent = getTrackedPositions(false).some((p) => p.closed && (p.pool === pool || (p.base_mint ?? p.asset_profile?.token_x_mint) === mint) && Date.now() - Date.parse(p.closed_at) < 60_000);
  return recent ? "a position in this token closed less than a minute ago" : null;
}
/** One Telegram line when the record file is found damaged (again only after it was readable in between). */
function tellPendingProblem() {
  const problem = newPendingProblem();
  if (problem) runupDeps().notify("damaged", { problem, blocks: runupEntryConfig(config.screening, config.management).mode === "enforce" });
}
/**
 * Settle run-up purchases an earlier entry (or a killed process) left open: at start-up and at the top
 * of every management cycle (index.js). Nothing is read when there is none. Never throws.
 */
export async function settlePendingRunupEntries() {
  try {
    if (pendingProblem()) { log("executor_warn", `[RUNUP_ENTRY] ${pendingProblem()} — purchases left open cannot be settled; no new run-up entry starts`); tellPendingProblem(); return []; }
    const open = pendingEntries({ orphans: true });
    if (!open.length || process.env.DRY_RUN === "true") return [];
    return await withActivity("runup_settle", () => resolvePending({ handles: open.map(pendingHandle), d: runupDeps() }));
  } catch (e) { log("executor_warn", `[RUNUP_ENTRY] settling failed: ${e.message}`); return []; }
}
/** Telegram /runup: the unsettled records in words; `clear <id>` forgets one. The operator's only (index.js). */
export function runupPendingText(input = "") {
  const id = /^\s*clear\s+([0-9a-f]+)\s*$/i.exec(input)?.[1];
  if (id) {
    if (isSettling(id.toLowerCase())) return "Not cleared: the bot is settling this entry right now and may be selling its tokens or tracking its position. Try again in a minute.";
    const rec = clearPending(id.toLowerCase());
    if (!rec) return "No unsettled run-up entry with that id (one that is running right now cannot be cleared).";
    log("executor", `[RUNUP_ENTRY] ${rec.pair}: record ${rec.id} cleared by the operator`);
    return `Cleared: ${rec.pair} (${rec.at}). The bot forgets this entry: it sells nothing and tracks nothing for it. Check the wallet for the token, and Meteora for a position${rec.deposit?.position ? ` ${rec.deposit.position}` : ""}.`;
  }
  if (pendingProblem()) return `${pendingProblem()} — unsettled run-up entries cannot be read. Delete or repair runup-pending.json in the bot's data folder; no restart is needed.`;
  const list = pendingEntries();
  if (!list.length) return "No unsettled run-up entry.";
  return [...list.map((e) => {
    const state = !e.buy ? "purchase not settled" : e.deposit && !e.deposit.not_landed ? "deposit not settled" : e.recheck_at ? "sold back or being sold; the deposit is checked once more" : `tokens to be sold back (${e.sell_passes ?? 0} tries)`;
    return `${e.id} · ${e.pair} · ${e.at} · ◎${e.purchase?.sol} · ${state}${isOpenOutcome(e) ? " · no deploys into this token" : ""}`;
  }), "", "The bot retries every management cycle. To forget one by hand: /runup clear <id>"].join("\n");
}
let _runupDepsForTests = null;
export function _setRunupDepsForTests(deps) {
  assertTestHookAllowed("_setRunupDepsForTests");
  _runupDepsForTests = deps;
  return () => { _runupDepsForTests = null; };
}

// ── Decisions of the deploy check that need no request ──────────────────────────────────────
// Shared by deploy_position's safety check and previewDeploy, so the line a model reads and the refusal it
// would get come from one place.

/** Free slot and "not twice in this pool": { reason | null, counted, max }. */
function deploySlotDecision(positions, poolAddress) {
  const excludeHold = config.risk.maxPositionsExcludeHold === true;
  const counted = countPositionsTowardCap(positions, { excludeHold, isHeld: (addr) => getTrackedPosition(addr)?.hold_mode === true });
  const max = config.risk.maxPositions;
  const reason = counted >= max
    ? `Max positions (${counted}/${max}${excludeHold ? " managed, held positions excluded" : ""}) reached. Close a position first.`
    : positions.some((p) => p.pool === poolAddress)
      ? `Already have an open position in pool ${poolAddress}. Cannot open duplicate.`
      : null;
  return { reason, counted, max };
}

const scoutSizeSol = () => Math.max(0.05, Number(config.screening.scoutSizeSol ?? 0.12));
/** Scout tier: concurrency cap and size clamp. */
function scoutDecision(requested) {
  const scoutSize = scoutSizeSol();
  const scoutMax = Math.max(1, Number(config.screening.scoutMaxPositions ?? 1));
  const openScouts = getTrackedPositions(true).filter((t) => t.scout).length;
  if (openScouts >= scoutMax) return { reason: `Scout limit reached (${openScouts}/${scoutMax} open). One history-building position at a time.`, scoutSize, amount: null };
  return { reason: null, scoutSize, amount: Math.min(requested > 0 ? requested : scoutSize, scoutSize) };
}

/** Size limits; scouts deploy deliberately below the normal floor, theirs is the 0.05 clamp minimum. */
function deployAmountRefusal(amountY, { scoutTier, minDeploySol }) {
  const minDeploy = scoutTier ? 0.05 : minDeploySol;
  if (amountY < minDeploy) return `Amount ${amountY} SOL is below the minimum deploy amount (${minDeploy} SOL). Use at least ${minDeploy} SOL.`;
  if (amountY > config.risk.maxDeployAmount) return `SOL amount ${amountY} exceeds maximum allowed per position (${config.risk.maxDeployAmount}).`;
  return null;
}

function deployBalanceRefusal(amountY, sol, { pro = false } = {}) {
  const gasReserve = config.management.gasReserve;
  const minRequired = amountY + gasReserve + (pro ? PRO_OPEN_RENT_SOL : 0);
  return sol < minRequired ? `Insufficient SOL: have ${sol} SOL, need ${minRequired} SOL (${amountY} deploy + ${gasReserve} gas reserve${pro ? ` + ${PRO_OPEN_RENT_SOL} account rent` : ""}).` : null;
}
/** A DLMM Pro deploy into this pool or token whose send ended without proof: it may still show up. */
function ownOpenRefusal(pool, mint) {
  const open = proManaged(config.management) ? unsettledOwnOpen({ pool, mint }) : null;
  return open ? "An earlier DLMM Pro deploy into this token is not settled: the bot is still checking whether the position was opened." : null;
}

/** An earlier run-up entry that is not settled, or records that cannot be read (enforce writes them). */
function openRunupRefusal(poolAddress, baseMint) {
  if (runupEntryConfig(config.screening, config.management).mode === "enforce" && pendingProblem()) {
    return { damaged: true, reason: `No deploys while ${pendingProblem()}: an unsettled run-up entry may be in it. Repair or delete runup-pending.json in the bot's data folder (no restart needed), or set runupEntryMode to shadow.` };
  }
  const open = pendingEntries().find((e) => isOpenOutcome(e) && (e.pool === poolAddress || e.mint === baseMint));
  return open ? { reason: `An earlier run-up entry in this token (${open.at}) is not settled yet: its position may exist. The bot settles it in the next management cycles (/runup shows it).` } : null;
}

/** The limits the deploy check applies to a NEW deploy now, through the readers it uses (env-snapshot.js shows them). */
export function entryLimitsInForce() {
  const s = config.screening;
  const degen = degenLaneConfig(s), cool = postStopCooldownConfig(s);
  return {
    window: s.timeframe || "1h", minTvl: numberOrNull(s.minTvl), maxTvl: numberOrNull(s.maxTvl),
    degen: degen.mode === "enforce" ? { minTvlUsd: degen.minTvlUsd, sharePct: degen.sharePct } : null,
    scoutSol: s.scoutTierEnabled ? scoutSizeSol() : null,
    minTx: getMinTxPerMinForTimeframe(s.timeframe || "1h", s.minTxPerMin),
    minFee: numberOrNull(s.minFeeActiveTvlRatio), minFee24h: feeFloor24hPct(), minVolumeTvl: numberOrNull(s.minVolumeTvlRatio),
    minBinStep: numberOrNull(s.minBinStep), maxBinStep: numberOrNull(s.maxBinStep),
    ...(proDeploys(config.management) ? { proMaxStepPct: PRO_MAX_PRICE_STEP_PCT } : {}),
    postStopHours: cool.mode === "enforce" ? cool.hours : null,
  };
}

const NO_FRESH_READING = "no fresh reading";
/** All candidates' previews together: the PnL poller can be paused while screening runs. */
export const DEPLOY_PREVIEW_BUDGET_MS = 4000;

/**
 * previewDeploy for every candidate, in parallel, inside one budget. → Map pool address → result; what is
 * not known when the budget ends is "unknown", whatever arrives later. Never throws.
 */
export async function previewDeploys(pools, common, { budgetMs = DEPLOY_PREVIEW_BUDGET_MS } = {}) {
  const deadline = Date.now() + budgetMs;
  const out = new Map(pools.map((p) => [p.pool, { status: "unknown", reason: NO_FRESH_READING, at: Date.now() }]));
  let open = true;
  let timer;
  const over = new Promise((resolve) => { timer = setTimeout(resolve, budgetMs); });
  const all = Promise.all(pools.map(async (p) => {
    const check = await previewDeploy({ ...common, pool_address: p.pool, pool_name: p.name, deadline });
    if (open) out.set(p.pool, check);
  }));
  await Promise.race([all, over]);
  open = false;
  clearTimeout(timer);
  return out;
}

/** The pools marked WOULD BE REFUSED: a decline is no judgment on them (screening-poller.js). */
export const previewRefusedPools = (checks) => [...checks].filter(([, c]) => c.status === "refused").map(([pool]) => pool);

/**
 * After a decline: remember the shown pools the preview refused on a threshold of their own, exactly as the
 * executor does when a call is refused, so that the next cycle offers the token's next eligible pool. Before
 * the preview the model called, was refused, and the mark came from there. A cycle skipped because the refusal
 * still stands renews only a mark that has run out, or the refused pool would keep its sibling away for good.
 */
export function markPreviewRefusals(pools, checks, { onlyExpired = false } = {}) {
  for (const p of pools) {
    const c = checks.get(p.pool);
    if (onlyExpired && deployRefusalOf(p.pool)) continue;
    if (c?.status === "refused" && c.mark) rememberPoolRefusal({ pool_address: p.pool, pool_name: p.name }, c.mark, c.reason);
  }
}

/**
 * What the deploy check would say about this pool NOW, for the candidate block (deploy-check.js): one fresh
 * pool read (two when the window's fee is under its floor), then the decisions above in the check's own
 * order. Changes nothing, logs nothing, never throws. Not covered: the call's own arguments, and what only
 * the deposit can meet (price tolerance, bin arrays, a failed send).
 *   positions / balanceSol / solPriceUsd: the caller's own recent reads (the check reads them again)
 * → { status: "ok" | "refused" | "unknown", reason?, at, readings?, free?, amountSol?, cap? }
 */
export async function previewDeploy({ pool_address, pool_name = null, amountSol, positions = [], balanceSol = null, solPriceUsd = 0, deadline = null }) {
  try {
    const t = await validateDeployPoolThresholds({ pool_address, pool_name, existing_position: false }, { preview: true, deadline });
    const at = Date.now();
    // mark: the refusal is on a threshold of this pool, the ones the executor remembers (markPreviewRefusals).
    const refused = (reason, mark = null) => ({ status: "refused", reason, at, ...(mark ? { mark } : {}) });
    // source_refused: the pool API refused the read; it is not asked a second time (candidate-dossier.js).
    if (!t.pass) return t.unverified ? { status: "unknown", reason: NO_FRESH_READING, at, ...(/\b(?:429|403)\b/.test(t.reason) ? { source_refused: true } : {}) } : refused(t.reason, t.poolRefusal);
    const slots = deploySlotDecision(positions, pool_address);
    if (slots.reason) return refused(slots.reason);
    const dup = duplicateBaseTokenDecision({ positions, poolBaseMint: t.baseMint });
    if (dup.refuse) return refused(dup.reason);
    const minDeploySol = minDeployAmountSol(config.management.deployAmountSol);
    let amount = Number(amountSol);
    let cap = null;
    if (t.scoutTier) {
      const scout = scoutDecision(amount);
      if (scout.reason) return refused(scout.reason);
      if (scout.amount < amount) cap = "scout size";
      amount = scout.amount;
    }
    if (t.degenLane) {
      const c = degenSizeCap({ requestedSol: amount, ...t.degenLane, solPriceUsd, minDeploySol });
      if (!c.ok) return c.capSol == null ? { status: "unknown", reason: "no SOL price to size it", at } : refused(c.reason, { mint: t.baseMint, feePct: t.feePct });
      if (c.capped) cap = `${t.degenLane.sharePct} % of pool TVL`;
      amount = c.amount;
    }
    const amountProblem = deployAmountRefusal(amount, { scoutTier: t.scoutTier, minDeploySol });
    if (amountProblem) return refused(amountProblem);
    const live = process.env.DRY_RUN !== "true";
    const balanceProblem = live && balanceSol != null ? deployBalanceRefusal(amount, balanceSol, { pro: t.pro }) : null;
    if (balanceProblem) return refused(balanceProblem);
    const runup = openRunupRefusal(pool_address, t.baseMint);
    if (runup) return refused(runup.reason);
    const ownOpen = ownOpenRefusal(pool_address, t.baseMint);
    if (ownOpen) return refused(ownOpen);
    if (live && isPoolOnCooldown(pool_address)) return refused("Pool on cooldown.");
    if (live && isBaseMintOnCooldown(t.baseMint)) return refused("Token on cooldown.");
    return { status: "ok", at, readings: t.readings, free: slots.max - slots.counted, amountSol: amount, cap };
  } catch (e) {
    return { status: "unknown", reason: `check failed: ${e?.message || e}`, at: Date.now() };
  }
}

/**
 * A deploy's pool name: the fresh pool row's, else the candidate row the model was shown; the caller's
 * (pool_name is optional) only when neither has one.
 */
function nameDeploy(args, rowName, shownName) {
  const real = [rowName, shownName].find((n) => typeof n === "string" && n.trim())?.trim();
  if (!real) return;
  if (args.pool_name && args.pool_name !== real) {
    log("executor_warn", `[POOL_NAME] ${String(args.pool_address).slice(0, 8)}: pool_name ${JSON.stringify(String(args.pool_name).slice(0, 40))} passed, the pool is ${real} — using the pool's`);
  }
  args.pool_name = real;
}

/**
 * Run safety checks before executing write operations.
 */
async function runSafetyChecks(name, args, { operatorOverride = false, defaultRange = false, modelCall = null } = {}) {
  switch (name) {
    case "deploy_position": {
      // Before anything below fills in defaults (runup-entry.js).
      // The model's range for a run-up entry (runup_bins_*): read here, never an argument of the deploy itself.
      const askedRunup = { below: args.runup_bins_below, above: args.runup_bins_above };
      delete args.runup_bins_below; delete args.runup_bins_above;
      delete args.top_source; // the executor's own (top-lists.js), never a caller's
      const botsRange = rangeIsBotsChoice(args, defaultRange, config.strategy.strategy);
      // A bigger deploy opens a wide range (wide-for-big.js). Whether this one is big is known only once its
      // size is final; until then a width the usual rule would refuse is held back (`rangeRefusal`).
      const wideRule = wideForBig(config.strategy);
      const wideAsked = wideRule && wideRequest(args, { defaultRange, botStrategy: config.strategy.strategy });
      if (modelCall) fillDeployFacts(args, modelCall.poolFacts);
      // existing_position is set only by the rebalance check below — never taken from tool args.
      const poolThresholds = await validateDeployPoolThresholds({ ...args, existing_position: false });
      if (!poolThresholds.pass) {
        if (poolThresholds.poolRefusal) rememberPoolRefusal(args, poolThresholds.poolRefusal, poolThresholds.reason);
        return poolThresholds;
      }
      // The pool's name is the code's to know (2026-12-30): every log, record and row below uses it.
      nameDeploy(args, poolThresholds.poolName, modelCall?.poolFacts?.pool_name);
      if (poolThresholds.entryMarketData) Object.assign(args, poolThresholds.entryMarketData);
      // A model's call: the pool's figures are the code's to know, not the model's to copy (2026-12-29).
      if (modelCall) fillDeployFacts(args, poolThresholds.poolFacts); // no volatility: see factsOfPoolRow
      // scout/probe/low_conviction are executor-derived only — never trust them from
      // the caller (an LLM passing scout:true on a normal pool would falsely tag the
      // position). The LLM's only sizing input is the `conviction` param, applied below.
      stripCallerDeployTags(args);

      // Reject pools with bin_step out of configured range
      if (poolThresholds.pro) args.bin_step = poolThresholds.binStep; // 1 % price steps, whatever the caller passed
      const minStep = config.screening.minBinStep;
      const maxStep = config.screening.maxBinStep;
      if (!poolThresholds.pro && args.bin_step != null && (args.bin_step < minStep || args.bin_step > maxStep)) {
        return {
          pass: false,
          reason: `bin_step ${args.bin_step} is outside the allowed range of [${minStep}-${maxStep}].`,
        };
      }

      const deployAmountY = Number(args.amount_y ?? args.amount_sol ?? 0);
      const deployAmountX = Number(args.amount_x ?? 0);
      if (Number.isFinite(deployAmountX) && deployAmountX > 0) {
        return {
          pass: false,
          reason: "This agent only supports single-side SOL deploys. Use amount_y/amount_sol and keep amount_x=0.",
        };
      }
      // `lane` is executor-derived only (never trusted from the caller) and flows to the
      // perf record; the steady-lane width hint was retired 2026-09-26 (audit 01 §5 Q10).
      delete args.lane;
      delete args.lane_min_bins;
      const topHint = getTopPerformerHint(args.pool_address);
      if (topHint) {
        if (args.bins_below == null && args.downside_pct == null) args.bins_below = Math.max(topHint.bins_below ?? 69, Number(config.strategy.minBinsBelow) || 0);
        if (args.bins_above == null && args.upside_pct == null) args.bins_above = topHint.bins_above ?? 0;
        // An explicit strategy is the caller's shape choice (shape beats strategy in deployPosition),
        // so the hint's shape is not added on top of it (2026-12-18).
        if (args.shape == null && (args.strategy == null || String(args.strategy).trim() === "")) args.shape = topHint.shape ?? "spot";
        args.lane = "top_performer";
        log("executor", `[TOP_PERFORMER] deploy width for ${args.pool_name || args.pool_address.slice(0, 8)}: bins_below=${args.bins_below} bins_above=${args.bins_above} ${args.shape != null ? `shape=${args.shape}` : `strategy=${args.strategy} kept (no hint shape)`}`);
      }
      const binsLimit = deployBinsBelowLimit(); // 69, or a higher maxBinsBelow (wideRangeMaxBins)
      const mayBeWide = !!wideAsked && Math.max(deployAmountY, minDeployAmountSol(config.management.deployAmountSol)) >= wideRule.minSol;
      let rangeRefusal = null, clampLog = null;
      if (args.bins_below != null && Number(args.bins_below) > binsLimit) {
        if (mayBeWide) clampLog = `Clamping args.bins_below from ${args.bins_below} to ${binsLimit} to preserve single position account (<= ${binsLimit + 1} total bins)`;
        else log("executor", `Clamping args.bins_below from ${args.bins_below} to ${binsLimit} to preserve single position account (<= ${binsLimit + 1} total bins)`);
        args.bins_below = binsLimit;
      }
      const requestedBinsBelow = Math.min(
        binsLimit,
        Number(args.bins_below ?? config.strategy.defaultBinsBelow ?? config.strategy.minBinsBelow),
      );
      const requestedBinsAbove = Number(args.bins_above ?? 0);
      const minBinsBelow = Math.max(MIN_SAFE_BINS_BELOW, Number(config.strategy.minBinsBelow ?? MIN_SAFE_BINS_BELOW));
      const isSingleSidedSol = deployAmountY > 0 && deployAmountX <= 0;
      const requestedTotalBins = requestedBinsBelow + requestedBinsAbove;
      const requestedVolatility = args.volatility == null ? null : Number(args.volatility);
      if (args.volatility != null && (!Number.isFinite(requestedVolatility) || requestedVolatility <= 0)) {
        return {
          pass: false,
          reason: `volatility ${args.volatility} is invalid. Refusing deploy because the volatility feed is unusable.`,
        };
      }
      if (
        args.downside_pct == null &&
        args.upside_pct == null &&
        (
          !Number.isFinite(requestedBinsBelow) ||
          !Number.isFinite(requestedBinsAbove) ||
          !Number.isInteger(requestedBinsBelow) ||
          !Number.isInteger(requestedBinsAbove) ||
          requestedBinsBelow < 0 ||
          requestedBinsAbove < 0 ||
          requestedTotalBins < minBinsBelow
        )
      ) {
        rangeRefusal = {
          pass: false,
          reason: `deploy range ${requestedTotalBins} total bins is below minimum ${minBinsBelow}. Refusing 1-bin/tiny-range deploy.`,
        };
        if (!mayBeWide) return rangeRefusal;
      }
      if (
        isSingleSidedSol &&
        args.downside_pct == null &&
        (!Number.isFinite(requestedBinsBelow) || !Number.isInteger(requestedBinsBelow) || requestedBinsBelow < minBinsBelow)
      ) {
        rangeRefusal ??= {
          pass: false,
          reason: `bins_below ${args.bins_below ?? "missing"} is below minimum ${minBinsBelow}. Refusing 1-bin/tiny-range deploy.`,
        };
        if (!mayBeWide) return rangeRefusal;
      }
      if (
        isSingleSidedSol &&
        args.upside_pct == null &&
        (!Number.isFinite(requestedBinsAbove) || !Number.isInteger(requestedBinsAbove) || requestedBinsAbove !== 0)
      ) {
        return {
          pass: false,
          reason: "Single-side SOL deploy must use bins_above=0.",
        };
      }

      // Check position count limit + duplicate pool guard — force fresh scan to avoid stale cache
      const positions = await getMyPositions({ force: true });
      // A FAILED read answers { positions: [], error }: the slot count and both duplicate checks
      // below would pass on the empty list (2026-12-21). Fail closed — the next cycle reads again.
      const positionsProblem = positionReadProblem(positions);
      if (positionsProblem) {
        log("executor_warn", `[DEPLOY_GUARD] ${args.pool_name || args.pool_address}: position read unavailable (${positionsProblem}) — deploy refused`);
        return {
          pass: false,
          reason: `Position read unavailable (${positionsProblem}) — deploy refused`,
        };
      }
      const slots = deploySlotDecision(positions.positions, args.pool_address);
      if (slots.reason) return { pass: false, reason: slots.reason };

      // Block same base token across different pools. The pool's own token X mint (from the
      // fresh pool detail validateDeployPoolThresholds read) is checked whether or not the caller
      // passed base_mint — the argument is optional for the model and the CLI never sends it,
      // so this check used to be skipped for them (L2 follow-up, 2026-12-01).
      const dupToken = duplicateBaseTokenDecision({
        positions: positions.positions,
        poolBaseMint: poolThresholds.baseMint,
        argBaseMint: args.base_mint,
      });
      if (dupToken.mismatch) {
        log("executor_warn", `[DUP_TOKEN] ${args.pool_name || args.pool_address}: base_mint argument ${dupToken.mismatch.arg} differs from the pool's token X ${dupToken.mismatch.pool} — both checked`);
      }
      if (dupToken.unresolved) {
        log("executor_warn", `[DUP_TOKEN] ${args.pool_name || args.pool_address}: base mint unknown (pool detail has no token X mint, no base_mint argument) — duplicate-token check skipped`);
      }
      if (dupToken.refuse) return { pass: false, reason: dupToken.reason };
      // Its last position is being closed or sold right now: the token's account and balance are in use.
      if (walletOps.enforced() && poolThresholds.baseMint && walletOps.holds(mintKey(poolThresholds.baseMint))) {
        return { pass: false, reason: "Another operation in this token is running right now; try again on the next cycle." };
      }

      // Same-token pool preference (same-token-pool.js): a caller may name any pool, so this only
      // logs, from the last admission's eligible pools (in memory, ≤ 15 min old; no request).
      if (sameTokenPreference(config.screening) === "fee_pct") {
        const note = higherFeePoolNote({ name: args.pool_name || String(args.pool_address).slice(0, 8), mint: poolThresholds.baseMint, pool: args.pool_address, feePct: poolThresholds.feePct });
        if (note) log("executor", note);
      }

      // ── Scout tier: hard size clamp + concurrency cap ──────────────────
      // validateDeployPoolThresholds marked this deploy as a scout (sub-TVL-floor,
      // unproven pool, scoutTierEnabled). The clamp is unconditional — whatever
      // size the LLM (or a manual /deploy) requested, a scout never exceeds
      // scoutSizeSol. Purpose is building pool history toward the TVL exemption
      // (>=3 closes, avg >= +1%), not yield; bounded worst case ≈ scoutSizeSol ×
      // worst-band loss. Scouts still consume a maxPositions slot (conservative).
      if (poolThresholds.scoutTier) {
        const requested = Number(args.amount_y ?? args.amount_sol ?? 0);
        const { reason, scoutSize, amount: clamped } = scoutDecision(requested);
        if (reason) return { pass: false, reason };
        if (requested > scoutSize) {
          log("executor", `[SCOUT] clamping deploy size ${requested} SOL → ${scoutSize} SOL (scout tier cap)`);
        }
        if (args.amount_y != null || args.amount_sol == null) args.amount_y = clamped;
        if (args.amount_sol != null) args.amount_sol = clamped;
        args.scout = true;
      }

      // ── Lower-conviction size (2026-10-10, replaces the probe tier): a safety-clean
      // candidate the screener is less sure about deploys at the MINIMUM deploy amount,
      // whatever amount was passed. No slot cap and no switch; the retired tier="probe"
      // is read as conviction="low" so an old-habit call is corrected, not refused.
      // Scouts (sub-floor) keep their own, smaller clamp.
      const minDeploySol = minDeployAmountSol(config.management.deployAmountSol);
      const lowConviction = applyLowConvictionSize(args, minDeploySol, { skip: !!poolThresholds.scoutTier });
      if (lowConviction.applied) {
        log("executor", `[MIN_SIZE] ${args.pool_name || args.pool_address}: lower-conviction deploy sized ${lowConviction.from} → ${lowConviction.to} SOL`);
      }

      // ── Degen lane (tvl-lane.js, 2026-12-27): size = the requested / normal size capped at a
      // share of the pool's TVL. Refused without a SOL price or when the cap is under the minimum
      // deploy size — never raised to it. Manual /deploy follows the same rule.
      if (poolThresholds.degenLane) {
        // Fresh price first; the shared cache only while it is not stale. Not getWalletBalances():
        // on a failed price request it answers with that same cache and re-stamps it as fresh.
        let solPriceUsd = Number((await getJupiterPrices([config.tokens.SOL], { timeoutMs: 2500 }))[config.tokens.SOL]) || 0;
        if (!(solPriceUsd > 0) && !isSolPriceStale()) solPriceUsd = getSolPriceUsd();
        const cap = applyDegenSize(args, poolThresholds.degenLane, { solPriceUsd, minDeploySol });
        if (!cap.ok) {
          // capSol null = no SOL price, which says nothing about the pool.
          if (cap.capSol != null) rememberPoolRefusal(args, { mint: poolThresholds.baseMint, feePct: poolThresholds.feePct }, cap.reason);
          return { pass: false, reason: cap.reason };
        }
      }

      // Check amount limits
      const amountY = args.amount_y ?? args.amount_sol ?? 0;
      if (amountY <= 0) {
        return {
          pass: false,
          reason: `Must provide a positive SOL amount (amount_y).`,
        };
      }

      const amountProblem = deployAmountRefusal(amountY, { scoutTier: poolThresholds.scoutTier, minDeploySol });
      if (amountProblem) return { pass: false, reason: amountProblem };

      // Check SOL balance
      if (process.env.DRY_RUN !== "true") {
        const balance = await getWalletBalances();
        const balanceProblem = deployBalanceRefusal(amountY, balance.sol, { pro: poolThresholds.pro });
        if (balanceProblem) return { pass: false, reason: balanceProblem };
      }

      const runupProblem = openRunupRefusal(args.pool_address, poolThresholds.baseMint);
      if (runupProblem?.damaged) tellPendingProblem();
      if (runupProblem) return { pass: false, reason: runupProblem.reason };
      const ownOpen = ownOpenRefusal(args.pool_address, poolThresholds.baseMint);
      if (ownOpen) return { pass: false, reason: ownOpen };

      // Wide range of a bigger deploy (wide-for-big.js): on the final size.
      const wide = mayBeWide ? planWide({ rule: wideRule, request: wideAsked, amountSol: amountY, binStep: poolThresholds.binStep, pro: !!poolThresholds.pro }) : null;
      const pair = args.pool_name || String(args.pool_address).slice(0, 8);
      if (wide) {
        args.bins_below = wide.bins;
        delete args.downside_pct;
        log("executor", `[WIDE_FOR_BIG] ${pair}: ◎${amountY} ≥ ◎${wideRule.minSol}: ${planText(wide, poolThresholds.binStep)}`);
      } else if (rangeRefusal) return rangeRefusal;
      else if (clampLog) log("executor", clampLog);

      // Run-up entry (runup-entry.js): decided last, on the final size. The range is the executor's
      // own; a caller asking for bins above the price was refused earlier.
      const runup = botsRange
        ? runupEntryPlan({
          changePct: poolThresholds.entryMarketData?.entry_price_change_pct, binStep: poolThresholds.binStep, amountSol: amountY,
          timeframe: config.screening.timeframe || "1h", cfg: runupEntryConfig(config.screening, config.management), asked: askedRunup,
        })
        : null;
      if (!runup && (askedRunup.below != null || askedRunup.above != null)) log("executor", `[RUNUP_ENTRY] ${args.pool_name || String(args.pool_address).slice(0, 8)}: runup_bins ignored, this deploy is not a run-up entry`);
      if (wide) {
        const why = runup && wideReplacesRunup(wideRule);
        if (why) log("executor", `[RUNUP_ENTRY] ${pair}: no two-sided entry (pool +${runup.change_pct} % in ${runup.timeframe}): ${why}`);
        const runupStamp = !why ? null : runup.mode === "enforce" ? { runup_entry: runupFallbackStamp(runup, why) } : { runup_entry_shadow: { ...runupShadowStamp(runup), fallback: why } };
        return { pass: true, wide: { wide, runupStamp } };
      }
      return { pass: true, ...(runup ? { runup: poolThresholds.pro ? { ...runup, pro: true } : runup } : {}) };
    }

    case "rebalance_position": {
      // Plan #15 item 3: a rebalance is a close + a fresh deploy in the same pool.
      // Until now it bypassed every deploy gate (no TVL/fee/volatility/bin-step
      // re-validation, no chain cap). Re-validate the pool exactly as a deploy
      // would, and hard-cap the chain depth (rebalance_count 3–4 existed in prod
      // against rebalanceMaxCount 2). Operator override (/rebalance) skips both:
      // the pool re-validation and the depth cap.
      if (operatorOverride === true) {
        // Explicit operator /rebalance: same trust as a manual /deploy — the
        // autonomous gates below are for the engine, not the operator.
        log("executor", `[REBALANCE_GATE] operator override for ${args?.position_address} — autonomous pool re-validation and depth cap skipped`);
        return { pass: true };
      }
      const tracked = getTrackedPosition(args?.position_address);
      if (!tracked) return { pass: false, reason: `rebalance_position: ${args?.position_address} is not a tracked position.` };
      if (tracked.closed) return { pass: false, reason: `rebalance_position: ${args?.position_address} is already closed.` };
      const maxCount = Math.max(0, Number(config.management.rebalanceMaxCount ?? 2));
      const count = Number(tracked.rebalance_count ?? 0) + Number(tracked.straddle_count ?? 0);
      if (count >= maxCount) {
        return { pass: false, reason: `Rebalance chain depth ${count} has reached rebalanceMaxCount ${maxCount} for ${tracked.pool_name || tracked.pool}. Close to cash instead.` };
      }
      const poolCheck = await validateDeployPoolThresholds({ pool_address: tracked.pool, pool_name: tracked.pool_name, existing_position: true });
      if (!poolCheck.pass) {
        return { pass: false, reason: `Rebalance refused — pool no longer passes deploy validation: ${poolCheck.reason}` };
      }
      return { pass: true };
    }

    case "swap_token": {
      // Also while a record is open: a sale of the wallet's balance would sell that entry's tokens.
      if (isMintReserved(args.input_mint) || hasPendingMint(args.input_mint)) return { pass: false, reason: "These tokens were just bought for a run-up entry that is not finished. Try again in a minute; /runup in Telegram shows an entry that stays open." };
      // Basic check — prevent swapping when DRY_RUN is true
      // (handled inside swapToken itself, but belt-and-suspenders)
      return { pass: true };
    }

    case "self_update": {
      if (process.env.ALLOW_SELF_UPDATE !== "true") {
        return {
          pass: false,
          reason: "self_update is disabled by default. Set ALLOW_SELF_UPDATE=true locally if you really want to enable it.",
        };
      }
      if (!process.stdin.isTTY) {
        return {
          pass: false,
          reason: "self_update is only allowed from a local interactive TTY session, not from Telegram or background automation.",
        };
      }
      return { pass: true };
    }

    default:
      return { pass: true };
  }
}

/**
 * Summarize a result for logging (truncate large responses).
 */
// The display-only market-price fields (market-pnl.js) are left out of the audit summary, so the
// logged text is what it was before they existed (the text a model may later read in the logs too).
function summarizeResult(result) {
  const str = JSON.stringify(result, marketPnlJsonReplacer);
  if (str.length > 1000) {
    return str.slice(0, 1000) + "...(truncated)";
  }
  return str === JSON.stringify(result) ? result : JSON.parse(str);
}
export const summarizeResultForTests = (result) => summarizeResult(result);
