import { withActivity } from "../tx-activity.js"; // in-flight count for /command/health + shutdown (D2)
import { createPositionOpGuard } from "../position-op-guard.js"; // one wallet operation per position
import { walletOps, ownSolProceeds, paceSend } from "../wallet-ops.js"; // exitRulesAlwaysOn: closes run beside a straddle
import { noteAgentOperation } from "../state.js";
import { closeResendSettings, errorFromSend, resendApplies, sendSignedWithResend } from "../tx-resend.js"; // close re-broadcast (efficiency S1)
import { exitFeeFloorSettings, selectExitFee, buildLbPairIndexTable, exitFeePoolKey, exitFeeFloorShadowLine, providerFeeEstimate } from "../exit-fee-floor.js"; // exit fee floor (efficiency S4)
import { exitSwapEarlyEnabled, earlyExitSwapDecision, earlyDeclinedLine, settleSleepMs, closedPnlHoldMs, runPostLanding, verifyPositionClosed, cacheFallbackRow } from "../exit-swap-early.js"; // exit swap before the bookkeeping (efficiency S3)
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  SystemInstruction,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  VersionedTransaction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import BN from "bn.js";
import bs58 from "bs58";
import { config, computeDeployAmount, MIN_SAFE_BINS_BELOW, deployBinsBelowLimit } from "../config.js";
import { dropOfBins, wideStamp } from "../wide-for-big.js";
import { WIDE_RANGE, buildWideDeployTransaction, closeTxCount, oneTxClose, positionRentSol, straddleUnitsCheck } from "../wide-range.js";
import { runCloseTxs, closeResumeRevoked, CLOSE_RESUME_HOLD_OVERRIDE } from "../close-resume.js";
import { flowGuardMode } from "../flow-guard.js";
import { createPositionReadCoordinator } from "../position-read-coordinator.js";
import { positionCacheDecision } from "../position-cache-gate.js";
import { log } from "../logger.js";
import { observeFetch } from "../service-latency.js"; // latency figures of the dashboard
import { guardClient } from "../ws-call-guard.js";
import {
  trackPosition,
  markOutOfRange,
  markInRange,
  recordClaim,
  claimLedgerOf,
  recordClose,
  getTrackedPosition,
  getTrackedPositions,
  applyAdoptionBasis,
  addGasToPosition,
  minutesOutOfRange,
  syncOpenPositions,
  updateClosedPositionPnL,
  ensureStateInitialized,
  adoptOrphanPosition,
  trackOwnOpen,
  flushState,
  stampRunupEntry,
  claimRunupPosition,
  recordReconciledClose,
  pendingFlowFor,
  recordPendingFlow,
  noteCloseProgress,
  endCloseProgress,
  closeStoppedByOperator,
  dropRevokedCloseResume,
  takeOverCloseInProgress,
} from "../state.js";
import { recordPerformance, closeAlreadyRecorded, getAllPerformance, recordExitBaseline, amendHoldLimitBounceShadow } from "../lessons.js";
import { holdLimitBounceConfig, isBounceShadowOpen, endBounceShadow, bounceShadowEndLine } from "../hold-limit-bounce-shadow.js";
import { startBounceFollower } from "../hold-limit-bounce-follower.js";
import { exitFamilyFromReason } from "../exit-family.js";
import { exitMarketFromPoolRow, markExitBaselinePending, clearExitBaselinePending } from "../exit-baseline.js";
import { getFeeEfficiencyForPool } from "../fee-efficiency.js";
import { getOrganicMomentumForPool } from "../organic-momentum.js";
import { isBaseMintOnCooldown, isPoolOnCooldown } from "../pool-memory.js";
import { normalizeMint } from "./wallet.js";
import { appendDecision } from "../decision-log.js";
import { getAndClearStagedSignals } from "../signal-tracker.js";
import {
  attachSlotFields,
  computePositions,
  fetchDlmmPnlForPool,
  getCachedSymbol,
  getJupiterPrices,
  invalidatePositionPnlCache,
  invalidatePositionDiscovery,
  noteOwnPositionTx,
  pnlPctBasisSol,
  rescalePctToCapital,
} from "./pnl.js";
import {
  callRpc,
  callRpcMethod,
  callRpcWithConnection,
  maskUrl,
  registerRpcConnection,
  RPC_CONNECTION_OPTIONS,
} from "./rpc.js";
import { getSolPriceUsd, isSolPriceStale } from "../sol-price.js";
import { onChainTvlUsd, binPriceWhole, parsedTokenAmount } from "../tvl-floor-exit.js";
import { holdOverrideActive } from "../hold-override.js";
import {
  closeScoringStamp,
  rebalanceLegPerfRecord,
  externalReconcilePerfRecord,
  closePositionPerfRecord,
} from "../perf-record.js";
import { expectedCloseBaseTokens } from "../exit-swap-wait.js";
import { parseFeePerTvl24h } from "../fee-per-tvl.js";
import { fetchWithDeadline, POOL_DETAIL_TIMEOUT_MS } from "../http-deadline.js";
import { maskAddressesIn } from "../skim-policy.js";
import { runupCapitalSol, runupLandedAmounts, runupTrackedFields } from "../runup-entry-books.js"; // two-sided run-up entry (2026-12-28)
import { straddleStageFlow, stageCLeftover, simulatedFlowRaw } from "../straddle-flow.js"; // landed straddle flows + stage-C leftover (2026-12-18)
import { DLMM_PRO, isProPosition, isProPool, proManaged, proRefusal } from "../venues/dlmm-pro/venue.js";
import { mergeProRows, startProRead } from "./pnl.js";
import { judgeProReading, proFlatItem, proSeen, proSeenSlot, readProPositions, tellPro } from "../venues/dlmm-pro/rows.js";
import { fetchProClosedRecord } from "../venues/dlmm-pro/api.js";
import { buildProClose, buildProClaim, buildProOpen } from "../venues/dlmm-pro/tx.js";
import { readProPoolState } from "../venues/dlmm-pro/pool.js";
import { customErrorOf, runProClose, proRefusalError, expectedBaseOf } from "../venues/dlmm-pro/close.js";
// the bot opens Pro positions itself (dlmmProMode "deploy", plan 21 release C)
import { proDeploys } from "../venues/dlmm-pro/screen.js";
import { openSteps, proOpenRange, readProOpenState, runProOpen, stepsForDownside, PRICE_ERROR, PRO_ROW_FIELDS, TICK_ARRAY_RENT_SOL } from "../venues/dlmm-pro/open.js";
import { sqrtPriceToPrice, tickToPrice } from "../venues/dlmm-pro/bins.js";
import { proPositionAddress } from "../venues/dlmm-pro/read.js";
import { forgetOwnOpen, newOwnOpensProblem, noteOwnOpen, orphanOwnOpens, ownOpenOf, ownOpensProblem, ownOpenUnknown, updateOwnOpen } from "../venues/dlmm-pro/own-opens.js";
import { settleTx, withDeadline } from "../tx-settle.js";
import { isDraining } from "../tx-activity.js";
import { canonicalShape, parseShape, resolveDeployShape, strategyTypeOf } from "../bin-shape.js"; // one shape normaliser (2026-12-18)
import { deploySlippagePctFrom, slippageToleranceBins, isBinSlippageToleranceError, binSlippageRefusalText, toleranceLogLine, refreshedActiveBinId, depositWithToleranceRebuild } from "../deploy-slippage.js"; // deposit price tolerance (2026-12-21)

// HTTP deadlines (2026-12-01, efficiency review T1). Reads on the close path and the position
// read (pool name, exit market row, closed record, portfolio fallback) — 4–5 s; the LLM's pool
// search — 8 s. A timeout lands in each site's existing failure path. The exit-market row is the
// same pool-discovery read as the pool detail, so it uses the same deadline.
const POOL_META_TIMEOUT_MS = 4000;
const EXIT_MARKET_TIMEOUT_MS = POOL_DETAIL_TIMEOUT_MS;
const CLOSED_PNL_TIMEOUT_MS = 5000;
const PORTFOLIO_TIMEOUT_MS = 5000;
const POOL_SEARCH_TIMEOUT_MS = 8000;

// ─── Lazy SDK loader ───────────────────────────────────────────
// @meteora-ag/dlmm → @coral-xyz/anchor uses CJS directory imports
// that break in ESM on Node 24. Dynamic import defers loading until
// an actual on-chain call is needed (never triggered in dry-run).
let _DLMM = null;
let _StrategyType = null;
let _getBinIdFromPrice = null;
let _getPriceOfBinByBinId = null;
let _getBinArrayKeysCoverage = null;
let _getBinArrayIndexesCoverage = null;
let _deriveBinArrayBitmapExtension = null;
let _isOverflowDefaultBinArrayBitmap = null;
let _BIN_ARRAY_FEE = null;
let _BIN_ARRAY_BITMAP_FEE = null;

async function getDLMM() {
  if (!_DLMM) {
    const mod = await import("@meteora-ag/dlmm");
    _DLMM = mod.default;
    _StrategyType = mod.StrategyType;
    _getBinIdFromPrice = mod.default?.getBinIdFromPrice;
    _getPriceOfBinByBinId = mod.getPriceOfBinByBinId;
    _getBinArrayKeysCoverage = mod.getBinArrayKeysCoverage;
    _getBinArrayIndexesCoverage = mod.getBinArrayIndexesCoverage;
    _deriveBinArrayBitmapExtension = mod.deriveBinArrayBitmapExtension;
    _isOverflowDefaultBinArrayBitmap = mod.isOverflowDefaultBinArrayBitmap;
    _BIN_ARRAY_FEE = mod.BIN_ARRAY_FEE;
    _BIN_ARRAY_BITMAP_FEE = mod.BIN_ARRAY_BITMAP_FEE;
  }
  return {
    DLMM: _DLMM,
    StrategyType: _StrategyType,
    getBinIdFromPrice: _getBinIdFromPrice,
    getPriceOfBinByBinId: _getPriceOfBinByBinId,
    getBinArrayKeysCoverage: _getBinArrayKeysCoverage,
    getBinArrayIndexesCoverage: _getBinArrayIndexesCoverage,
    deriveBinArrayBitmapExtension: _deriveBinArrayBitmapExtension,
    isOverflowDefaultBinArrayBitmap: _isOverflowDefaultBinArrayBitmap,
    BIN_ARRAY_FEE: _BIN_ARRAY_FEE,
    BIN_ARRAY_BITMAP_FEE: _BIN_ARRAY_BITMAP_FEE,
  };
}

// ─── Lazy wallet/connection init ──────────────────────────────
// Avoids crashing on import when WALLET_PRIVATE_KEY is not yet set
// (e.g. during screening-only tests).
let _connection = null;
let _wallet = null;

function getConnection() {
  if (!_connection) {
    _connection = new Connection(process.env.RPC_URL, RPC_CONNECTION_OPTIONS);
    guardClient(_connection._rpcWebSocket); // WebSocket call guard (ws-call-guard.js): sendAndConfirmTransaction subscribes to the signature
    registerRpcConnection(_connection, {
      pool: "standard",
      url: process.env.RPC_URL,
      source: "dlmm",
    });
  }
  return _connection;
}

// ─── Priority Fee + Transaction Retry ──────────────────────────
//
// Urgency tiers (AutoLP-Orca pattern): "normal" pegs to the median recent
// prioritization fee (existing behavior, unchanged); "exit" pegs to the 75th
// percentile with a higher multiplier and a higher cap, because a failed
// close during a crash/rug costs far more than any tip — congestion is
// exactly when a static/median fee fails to land.
//
// Worst-case tip cost at the exit cap (maxExitPriorityFeeMicroLamports, default
// 3,000,000 µL/CU): setComputeUnitPrice's `microLamports` is a price PER
// COMPUTE UNIT, not a flat fee — total priority fee (lamports) =
// microLamports * computeUnitLimit / 1e6. The Meteora DLMM SDK sets its own
// setComputeUnitLimit on these transactions; the highest ceiling it ever uses
// (addLiquidity/swap-heavy paths, see @meteora-ag/dlmm dist) is 1,400,000 CU.
// So worst case: 3,000,000 µL * 1,400,000 CU / 1e6 = 4,200,000 lamports =
// 0.0042 SOL. Close/removeLiquidity paths (the ones actually tagged "exit")
// don't set an explicit CU limit that high in practice — typical DLMM
// instructions run 100k-400k CU — so the realistic worst-case tip is well
// under 0.001 SOL; 1,400,000 CU is the SDK's own absolute ceiling used as the
// conservative sanity bound. At positions ~1.57 SOL (~$126), a ~0.001-0.004
// SOL tip to guarantee a close lands during a crash is strictly worth it.
// Priority-fee cache, keyed by urgency + the first locked writable account (fee
// markets on Solana are PER-ACCOUNT, so a hot rugging pool and a calm pool have
// wildly different clearing fees — one global cache entry hid exactly that).
// ⚠️ On close transactions the first writable account is the fee payer (the wallet), so this key
// is in practice one entry for all pools; exitPriorityFeeFloorMode=enforce keys exits on the
// pool's lb_pair instead (efficiency review S4, exit-fee-floor.js).
const _priorityFeeCache = new Map(); // `${urgency}:${account|global}` -> { value, fetchedAt }
const PRIORITY_FEE_CACHE_MS = 30_000; // cache for 30s to avoid hammering RPC
const PRIORITY_FEE_CACHE_MAX = 16;

// Floor for exit-retry escalation: if the observed per-account fee is 0 (calm
// market), 0 × 1.5^attempt stays 0 forever — a failed close's retry must still
// bid SOMETHING to differentiate itself. ~10k µL ≈ 2,000 lamports at 200k CU.
const EXIT_RETRY_FLOOR_MICROLAMPORTS = 10_000;

/** Freshest cached fee for an urgency tier, across all account keys — used by the
 *  gas ESTIMATORS (compound/exit break-even math), which want a ballpark, not a
 *  per-account quote. 0 when nothing cached yet (the estimators' historical value). */
function cachedPriorityFeeValue(urgency = "normal") {
  let best = 0, bestAt = 0;
  for (const [k, v] of _priorityFeeCache) {
    if (!k.startsWith(`${urgency}:`)) continue;
    if (v.fetchedAt > bestAt) { bestAt = v.fetchedAt; best = v.value; }
  }
  return best;
}

/** Distinct writable account pubkeys from a legacy Transaction's instructions —
 *  what getRecentPrioritizationFees needs to price OUR contention, not global's. */
function writableAccountsFromTx(tx, max = 8) {
  const seen = new Set();
  const out = [];
  for (const ix of tx?.instructions ?? []) {
    for (const k of ix.keys ?? []) {
      if (!k?.isWritable || !k.pubkey) continue;
      const s = k.pubkey.toString();
      if (seen.has(s)) continue;
      seen.add(s);
      out.push(k.pubkey);
      if (out.length >= max) return out;
    }
  }
  return out;
}

/**
 * Pure percentile-fee calculator — no I/O, easy to unit test directly.
 * @param {Array<{prioritizationFee: number}|number>} fees - raw getRecentPrioritizationFees() entries or plain numbers
 * @param {{percentile?: number, multiplier?: number, cap?: number}} opts
 * @returns {number} microLamports, clamped to [0, cap]
 */
export function computePriorityFee(fees, { percentile = 0.5, multiplier = 1.2, cap = 1_000_000 } = {}) {
  if (!Array.isArray(fees) || fees.length === 0) return 0;
  const values = fees
    .map((f) => (typeof f === "number" ? f : f?.prioritizationFee))
    .map(Number)
    .filter((f) => Number.isFinite(f) && f > 0)
    .sort((a, b) => a - b);
  if (values.length === 0) return 0;
  const p = Math.min(1, Math.max(0, percentile));
  const idx = Math.min(values.length - 1, Math.floor(values.length * p));
  const base = values[idx];
  return Math.min(Math.round(base * multiplier), cap);
}

// The getRecentPrioritizationFees read. A seam for tests only (efficiency S4): production always
// uses the default, which is exactly the call this function made before.
const defaultPriorityFeeReader = (lockedWritableAccounts) => {
  const conn = getConnection();
  return conn.getRecentPrioritizationFees(
    lockedWritableAccounts.length ? { lockedWritableAccounts } : undefined
  );
};
let _priorityFeeReader = defaultPriorityFeeReader;
/** Tests only: replace the fee read (null restores the real one) and empty the fee cache. */
export function setPriorityFeeReaderForTests(fn) {
  _priorityFeeReader = typeof fn === "function" ? fn : defaultPriorityFeeReader;
  _priorityFeeCache.clear();
}

/**
 * `opts.cacheKeyAccount` (exit fee floor in enforce, efficiency S4) replaces the cache key's
 * account part; the accounts the fee read queries are unchanged. Absent: today's key.
 * `opts.staleAnyExit` (enforce only): when the fee read fails and the key has no cached value,
 * answer with the highest cached value of any `exit:` key, at any age — mode off's rule ("stale
 * cache on error, at any age") applied across pools, because off keys every exit on the wallet
 * and so a close in pool B during an RPC failure is priced from an earlier close in pool A.
 */
async function getDynamicPriorityFee(urgency = "normal", lockedWritableAccounts = [], opts = undefined) {
  const isExit = urgency === "exit";
  if (isExit) {
    if (!config.tx?.exitPriorityFeeEnabled) return getDynamicPriorityFee("normal", lockedWritableAccounts);
  } else if (!config.tx?.enablePriorityFees) {
    return 0;
  }

  // ⚠️ lockedWritableAccounts is load-bearing: getRecentPrioritizationFees with NO
  // accounts returns the fee to lock NOTHING — ~0 on Solana outside global congestion.
  // That made this function return 0 (and prependPriorityFee silently skip) for
  // nearly every tx from 2026-06-22 to 2026-08-19: the bot paid base fee only.
  const cacheKey = `${urgency}:${opts?.cacheKeyAccount ?? lockedWritableAccounts[0]?.toString() ?? "global"}`;
  const cached = _priorityFeeCache.get(cacheKey);
  if (cached && Date.now() - cached.fetchedAt < PRIORITY_FEE_CACHE_MS) {
    return cached.value;
  }
  try {
    const fees = await _priorityFeeReader(lockedWritableAccounts);
    const fee = isExit
      ? computePriorityFee(fees, {
          percentile: 0.75,
          multiplier: config.tx?.exitPriorityFeeMultiplier ?? 1.5,
          cap: config.tx?.maxExitPriorityFeeMicroLamports ?? 3_000_000,
        })
      : computePriorityFee(fees, {
          percentile: 0.5,
          multiplier: config.tx?.priorityFeeMultiplier ?? 1.2,
          cap: config.tx?.maxPriorityFeeMicroLamports ?? 1_000_000,
        });
    if (_priorityFeeCache.size >= PRIORITY_FEE_CACHE_MAX) {
      const oldest = [..._priorityFeeCache.entries()].sort((a, b) => a[1].fetchedAt - b[1].fetchedAt)[0];
      if (oldest) _priorityFeeCache.delete(oldest[0]);
    }
    _priorityFeeCache.set(cacheKey, { value: fee, fetchedAt: Date.now() });
    return fee;
  } catch (e) {
    log("tx_priority", `Priority fee fetch failed (${urgency}): ${e.message}`);
    if (cached) return cached.value; // stale cache on error
    if (isExit && opts?.staleAnyExit) {
      let best = 0;
      for (const [k, v] of _priorityFeeCache) {
        if (k.startsWith("exit:") && Number.isFinite(v?.value) && v.value > best) best = v.value;
      }
      return best;
    }
    return 0; // nothing cached on error
  }
}

/**
 * Set (or replace) the ComputeBudget priority-fee instruction on a legacy
 * Transaction. Replacing rather than skipping-if-present lets retry
 * escalation (sendAndConfirmWithRetry) bump the fee on each attempt.
 */
const COMPUTE_UNIT_PRICE_DISCRIMINATOR = 3; // ComputeBudgetProgram: 2=SetComputeUnitLimit, 3=SetComputeUnitPrice

// ── Exit fee floor + pool cache key (efficiency review S4, exit-fee-floor.js) ──────────────
// DLMM program ids + discriminator → lb_pair index, from the SDK's own IDL (loaded once; only in
// shadow / enforce — mode off never touches it).
let _lbPairKeyContext = null;
async function lbPairKeyContext() {
  if (_lbPairKeyContext) return _lbPairKeyContext;
  try {
    const mod = await import("@meteora-ag/dlmm");
    _lbPairKeyContext = {
      table: buildLbPairIndexTable(mod.IDL),
      programIds: Object.values(mod.LBCLMM_PROGRAM_IDS ?? {}),
    };
  } catch (e) {
    log("tx_priority", `exit fee floor: DLMM IDL unavailable (${e?.message || e}) — pool cache key falls back to the writable-set hash`);
    _lbPairKeyContext = { table: null, programIds: [] };
  }
  return _lbPairKeyContext;
}

// Log-only provider estimate (exitPriorityFeeEstimateShadow). Seam for tests only.
let _providerFeeEstimator = (accountKeys) => providerFeeEstimate({ url: process.env.RPC_URL, accountKeys });
/** Tests only: replace the provider estimate request (null restores the real one). */
export function setProviderFeeEstimatorForTests(fn) {
  _providerFeeEstimator = typeof fn === "function"
    ? fn
    : (accountKeys) => providerFeeEstimate({ url: process.env.RPC_URL, accountKeys });
}
function fireProviderEstimateShadow(accounts, ours, send) {
  // Fire-and-forget: never awaited by the send, never throws, at most one request per exit send.
  Promise.resolve()
    .then(() => _providerFeeEstimator(accounts.map((a) => a.toString())))
    .catch(() => null)
    .then((provider) => {
      log("tx_priority", `exit fee estimate (shadow): ours ${ours} µL (sent ${send} µL) vs provider ${provider == null ? "unavailable" : `${provider} µL`}`);
    })
    .catch(() => {});
}

/**
 * The fee of an exit transaction's FIRST attempt. Mode off (default): exactly today's call,
 * getDynamicPriorityFee("exit", writable accounts). shadow: the same, plus one log line saying what
 * the floor and the pool cache key would change. enforce: the cache is keyed on the pool and the
 * fee is max(estimate, floor) (floor ≤ the exit cap). With exitPriorityFeeEnabled off, exits are
 * priced as normal transactions and nothing here applies.
 */
async function exitFirstAttemptFee(tx) {
  const accounts = writableAccountsFromTx(tx);
  const s = exitFeeFloorSettings(config.tx);
  const masterOn = !!config.tx?.exitPriorityFeeEnabled;
  if (s.mode === "off" || !masterOn) {
    const fee = await getDynamicPriorityFee("exit", accounts);
    if (s.estimateShadow && masterOn) fireProviderEstimateShadow(accounts, fee, fee);
    return fee;
  }
  let poolKey;
  try {
    poolKey = exitFeePoolKey(tx, accounts, await lbPairKeyContext());
  } catch {
    poolKey = exitFeePoolKey(tx, accounts);
  }
  const estimate = await getDynamicPriorityFee("exit", accounts, s.mode === "enforce" ? { cacheKeyAccount: poolKey.key, staleAnyExit: true } : undefined);
  const sel = selectExitFee({ estimate, mode: s.mode, floor: s.floor });
  if (s.mode === "shadow") {
    log("tx_priority", exitFeeFloorShadowLine({ sel, floor: s.floor, todayKey: accounts[0]?.toString() ?? "global", poolKey }));
  }
  if (s.estimateShadow) fireProviderEstimateShadow(accounts, estimate, sel.send);
  return sel.send;
}

async function prependPriorityFee(tx, urgency = "normal", overrideMicroLamports = null) {
  if (!(tx instanceof Transaction)) return; // skip VersionedTransaction
  const microLamports = overrideMicroLamports ?? (urgency === "exit"
    ? await exitFirstAttemptFee(tx)
    : await getDynamicPriorityFee(urgency, writableAccountsFromTx(tx)));
  if (microLamports <= 0) return 0;
  // Match only an existing SetComputeUnitPrice ix (not SetComputeUnitLimit, which the
  // DLMM SDK sometimes prepends itself) — matching on programId alone would either
  // wrongly skip adding our price ix or clobber the SDK's CU limit ix.
  const existingIdx = tx.instructions?.findIndex((ix) =>
    ix.programId?.equals?.(ComputeBudgetProgram.programId) && ix.data?.[0] === COMPUTE_UNIT_PRICE_DISCRIMINATOR
  );
  const priceIx = ComputeBudgetProgram.setComputeUnitPrice({ microLamports });
  if (existingIdx != null && existingIdx >= 0) {
    tx.instructions[existingIdx] = priceIx;
  } else {
    tx.instructions.unshift(priceIx);
  }
  log("tx_priority", `Set priority fee (${urgency}): ${microLamports} µL`);
  return microLamports; // the fee actually set (0 = no instruction); the exit retry floor reads it
}

/**
 * Look up the actual fee paid for a confirmed tx (lamports), retrying because
 * getTransaction is frequently not yet queryable in the moment right after
 * confirmation. Falls back to the 5000-lamport base fee only if every attempt
 * misses (so accounting degrades to a floor rather than throwing).
 */
export async function fetchTxFeeLamports(conn, txHash, opts = {}) {
  return (await fetchTxFeeAndTx(conn, txHash, opts)).fee;
}

/**
 * The same reads as fetchTxFeeLamports, also handing back the transaction they found
 * ({ fee, tx }; tx null when every attempt missed). No extra request: the straddle reads its
 * landed amounts from it (straddle-flow.js, 2026-12-18).
 */
export async function fetchTxFeeAndTx(conn, txHash, { attempts = 4, delayMs = 800 } = {}) {
  for (let i = 0; i < attempts; i++) {
    try {
      const txMeta = await conn.getTransaction(txHash, {
        commitment: "confirmed",
        maxSupportedTransactionVersion: 0,
      });
      if (txMeta?.meta?.fee) return { fee: txMeta.meta.fee, tx: txMeta };
    } catch (_) { /* not indexed yet — retry */ }
    if (i < attempts - 1) await new Promise((r) => setTimeout(r, delayMs));
  }
  return { fee: 5000, tx: null };
}

// Label prefixes that are exit-intent (closes). Deploys and standalone fee claims
// stay "normal" — derived from the label rather than a new options param so none
// of the existing call sites need to change; the label already encodes intent
// ("close:...", "deploy:...", "claim:...").
const EXIT_URGENCY_LABEL_PREFIXES = ["close:"];

function urgencyForLabel(label) {
  return EXIT_URGENCY_LABEL_PREFIXES.some((prefix) => String(label || "").startsWith(prefix))
    ? "exit"
    : "normal";
}

// D2: every DLMM transaction counts as in flight while it is being sent and confirmed.
async function sendAndConfirmWithRetry(conn, tx, signers, label, maxRetries, opts) {
  return withActivity("dlmm_tx", () => sendAndConfirmWithRetryInner(conn, tx, signers, label, maxRetries, opts));
}

/**
 * What a confirmed send returns. The fee is accounting, not an input of any decision, and the
 * transaction is often not readable for a moment after it is confirmed (fetchTxFeeLamports
 * retries 800 ms apart). With `deferFee` (efficiency review S2, closeFastSettle) the read is
 * started and handed back as `feePromise` instead of being awaited: { txHash, fee: null,
 * feePromise, slot }. `feePromise` never rejects. Without it: { txHash, fee, slot } as before
 * (`slot` is new: the confirmation slot when the send path knows it, else null).
 */
async function settledSend(conn, txHash, label, { deferFee = false, slot = null, keepTx = false, boundRead = null } = {}) {
  if (keepTx && !deferFee) {
    // `keepTx` (straddle stages, 2026-12-18): the same fee read, also returning the transaction
    // it found (null when every attempt missed) — no extra request.
    // `boundRead` (run-up entry): the read may take only so long; the transaction is confirmed either way.
    const read = fetchTxFeeAndTx(conn, txHash);
    const { fee, tx } = boundRead ? await boundRead(read).catch(() => ({ fee: 5000, tx: null })) : await read;
    if (fee <= 5000) log("tx_gas", `${label}: fee lookup returned floor (${fee} lamports) — may be undercounted`);
    return { txHash, fee, slot, tx };
  }
  const read = fetchTxFeeLamports(conn, txHash).then((fee) => {
    if (fee <= 5000) log("tx_gas", `${label}: fee lookup returned floor (${fee} lamports) — may be undercounted`);
    return fee;
  });
  if (deferFee) return { txHash, fee: null, feePromise: read.catch(() => 5000), slot };
  return { txHash, fee: await read, slot };
}

let _retryPoolKeyWarned = false; // the retry's pool-key lookup failure is logged once per process
async function sendAndConfirmWithRetryInner(conn, tx, signers, label, maxRetries, opts = {}) {
  const retries = maxRetries ?? config.tx?.txMaxRetries ?? 2;
  const urgency = urgencyForLabel(label);
  let prevFee = await prependPriorityFee(tx, urgency) ?? 0; // fee set on the previous attempt (exit enforce: a retry never bids less)
  let lastSig = null; // signature broadcast by the most recent attempt, if the error surfaced it
  // Every attempt's signature (2026-12-18): a caller that wants to send AGAIN after a failure
  // (the straddle stage-A funding retry) must check them all — an earlier attempt can land late.
  // `attemptSignaturesComplete` is false when an attempt's signature could not be read.
  const attemptSigs = [];
  let attemptSigsComplete = true;
  let neverSent = true; // no attempt left the bot: nothing was signed, or the node refused it in preflight
  for (let attempt = 0; attempt <= retries; attempt++) {
    // Caller's per-attempt hook (ownTxSendOpts: the tx-unindexed guard's own-transaction note is
    // renewed at every attempt, so a send that takes several attempts is still the bot's own).
    try { opts?.onAttempt?.(attempt); } catch { /* never into a send */ }
    let sending = false;
    try {
      if (attempt > 0) {
        // Before resubmitting, check whether the prior attempt's tx already landed.
        // Close/claim txs are non-idempotent (a double remove/claim would double-
        // execute), so a silently-confirmed prior send must not be resubmitted just
        // because the confirmation await timed out on a stale blockhash.
        if (lastSig) {
          try {
            const { value } = await conn.getSignatureStatuses([lastSig]);
            const st = value?.[0];
            if (st && !st.err && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")) {
              log("tx_retry", `${label}: prior tx ${lastSig} already landed (${st.confirmationStatus}); not resubmitting`);
              const { fee, tx: landedTx } = await fetchTxFeeAndTx(conn, lastSig);
              return { txHash: lastSig, fee, slot: Number.isFinite(Number(st.slot)) && Number(st.slot) > 0 ? Number(st.slot) : null, ...(opts?.keepTx === true ? { tx: landedTx } : {}) };
            }
          } catch (statusErr) {
            log("tx_retry", `${label}: could not verify prior tx status (${statusErr?.message || statusErr}); resubmitting`);
          }
        }
        if (opts?.rebuild) { // DLMM Pro: a repeat is built from the chain again, never sent as it was
          const again = await opts.rebuild();
          if (!again) return { txHash: lastSig, fee: 5000, slot: null }; // the account is gone: an earlier attempt landed
          tx = again;
          await prependPriorityFee(tx, urgency);
        }
        const { blockhash } = await conn.getLatestBlockhash("confirmed");
        tx.recentBlockhash = blockhash;
        // Exit-urgency retries escalate the tip rather than resending at the same
        // price — a failed close during congestion should bid higher, not identically.
        // Safe to REPLACE (not add a second) setComputeUnitPrice ix: prependPriorityFee
        // finds the existing SetComputeUnitPrice instruction by discriminator and
        // overwrites it in place; Transaction.instructions is a plain array we own
        // (not yet compiled/signed at this point), so in-place replacement is fine.
        if (urgency === "exit" && config.tx?.exitPriorityFeeEnabled) {
          // Escalate from at least the retry floor: 0 × 1.5^attempt is still 0,
          // and a close that just failed must bid MORE than the attempt before.
          // Exit fee floor in enforce (efficiency S4): the same pool cache key as the first
          // attempt, and never under the configured floor (so a floor above 10,000 can never
          // make a retry bid less than the first attempt). off / shadow: today's lines exactly.
          const floorCfg = exitFeeFloorSettings(config.tx);
          let bumped;
          if (floorCfg.mode === "enforce") {
            const accts = writableAccountsFromTx(tx);
            let poolKey;
            try {
              poolKey = exitFeePoolKey(tx, accts, await lbPairKeyContext());
            } catch (keyErr) {
              if (!_retryPoolKeyWarned) { _retryPoolKeyWarned = true; log("tx_retry", `${label}: pool key lookup failed (${keyErr?.message || keyErr}) — using the writable-set key`); }
              poolKey = exitFeePoolKey(tx, accts);
            }
            const baseFee = Math.max(
              await getDynamicPriorityFee("exit", accts, { cacheKeyAccount: poolKey.key, staleAnyExit: true }),
              EXIT_RETRY_FLOOR_MICROLAMPORTS,
              floorCfg.floor,
            );
            // Enforce: never bid less than 1.5 × what the previous attempt of this send set.
            bumped = Math.min(
              Math.max(Math.round(baseFee * Math.pow(1.5, attempt)), Math.round(prevFee * 1.5)),
              config.tx?.maxExitPriorityFeeMicroLamports ?? 3_000_000,
            );
          } else {
            const baseFee = Math.max(
              await getDynamicPriorityFee("exit", writableAccountsFromTx(tx)),
              EXIT_RETRY_FLOOR_MICROLAMPORTS,
            );
            bumped = Math.min(
              Math.round(baseFee * Math.pow(1.5, attempt)),
              config.tx?.maxExitPriorityFeeMicroLamports ?? 3_000_000,
            );
          }
          prevFee = await prependPriorityFee(tx, urgency, bumped) ?? 0;
          log("tx_retry", `${label}: retry ${attempt}/${retries}, new blockhash, escalated fee to ${bumped} µL`);
        } else {
          log("tx_retry", `${label}: retry ${attempt}/${retries}, new blockhash`);
        }
      }
      // Efficiency review S1: with closeResendEnabled, an exit transaction is signed once
      // with a fresh blockhash and the SAME signed bytes are sent again until it is confirmed
      // or expired (tx-resend.js). Off (default): the web3.js call, as before.
      sending = true;
      const resend = closeResendSettings(config.tx);
      await paceSend(); // exitRulesAlwaysOn: one send per second across operations running side by side
      let txHash;
      let slot = null;
      if (resendApplies(tx, urgency, resend)) {
        const landed = await sendSignedWithResend(conn, tx, signers, { label, resendIntervalMs: resend.intervalMs, log: (m) => log("tx_resend", m) });
        txHash = landed.signature;
        slot = Number.isFinite(landed.slot) && landed.slot > 0 ? landed.slot : null;
      } else {
        txHash = await sendAndConfirmTransaction(conn, tx, signers);
      }
      // Look up the actual fee paid (includes priority fee), with retries.
      return await settledSend(conn, txHash, label, { deferFee: opts?.deferFee === true, slot, keepTx: opts?.keepTx === true, boundRead: opts?.boundRead });
    } catch (thrown) {
      // web3.js can reject with the chain's raw error value (no message, not an Error).
      let sentSig = null;
      try { sentSig = tx?.signature ? bs58.encode(tx.signature) : null; } catch { /* unsigned */ }
      const e = errorFromSend(thrown, sentSig);
      if (sending && sentSig && !/^Simulation failed(?![^]*already.{0,8}processed)/i.test(String(e?.message || ""))) neverSent = false;
      // Capture the broadcast signature so the next attempt's guard can check
      // whether it landed before resubmitting. Expiry/timeout errors carry it on
      // `.signature`; otherwise scrape it from the message ("Signature <sig> …").
      if (typeof e?.signature === "string" && e.signature) {
        lastSig = e.signature;
      } else {
        const sm = /signature\s+([1-9A-HJ-NP-Za-km-z]{43,88})/i.exec(String(e?.message || ""));
        if (sm) lastSig = sm[1];
      }
      {
        let sig = typeof e?.signature === "string" && e.signature ? e.signature : null;
        if (!sig) { try { sig = tx?.signature ? bs58.encode(tx.signature) : null; } catch { sig = null; } }
        if (!sig) sig = lastSig;
        if (sig) { if (!attemptSigs.includes(sig)) attemptSigs.push(sig); } else attemptSigsComplete = false;
      }
      // An unknown outcome (tx-resend.js) is never retried with a new signature, whatever its
      // message says.
      const retryable = e.name !== "TransactionOutcomeUnknownError" && (
                        e.name === "TransactionExpiredBlockheightExceededError"
                     || e.message?.includes("Blockhash not found")
                     || e.message?.includes("block height exceeded"));
      if (attempt < retries && retryable) {
        log("tx_retry", `${label}: attempt ${attempt + 1} failed (${e.message}), retrying...`);
        await new Promise(r => setTimeout(r, 1500 * (attempt + 1)));
        continue;
      }
      if (lastSig && typeof e === "object" && e && !e.confirmedSignature) {
        // Preserve the last broadcast signature for recovery paths. A timeout
        // can surface after the transaction landed; callers can seed cache
        // invalidation with this signature instead of querying history.
        e.confirmedSignature = lastSig;
      }
      if (typeof e === "object" && e) {
        try { e.attemptSignatures = [...attemptSigs]; e.attemptSignaturesComplete = attemptSigsComplete && attemptSigs.length > 0; e.attemptsNeverSent = neverSent; } catch { /* frozen error */ }
      }
      const { recordError } = await import("../error-telemetry.js");
      recordError("tx_failed", `${label} failed: ${e.message}`);
      throw e;
    }
  }
}

/**
 * A close transaction whose outcome the re-broadcast path could not establish
 * (TransactionOutcomeUnknownError, tx-resend.js; only with closeResendEnabled): the position
 * account settles it. If the account is gone the close landed — the same on-chain test the
 * close already uses further down — and the close goes on (swap, record) instead of being
 * reported failed. Otherwise the error stands. Any other error: null at once.
 * @returns {Promise<{ txHash: string|null }|null>}
 */
export async function closeLandedDespiteUnknownOutcome(error, conn, positionPubKey, label, { attempts = 3, delayMs = 1000, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  if (error?.name !== "TransactionOutcomeUnknownError") return null;
  for (let i = 0; i < attempts; i++) {
    try {
      const info = await conn.getAccountInfo(positionPubKey);
      if (info === null) {
        log("close", `${label}: the send's outcome was unknown, but the position account is closed on chain — the close landed`);
        return { txHash: typeof error.signature === "string" && error.signature ? error.signature : null };
      }
    } catch (e) {
      log("close_warn", `${label}: could not read the position account after an unknown outcome (${e?.message || e})`);
    }
    if (i < attempts - 1) await sleep(delayMs);
  }
  return null;
}

/** sendAndConfirmWithRetry for the transaction that closes the position account (see above). */
/**
 * Send options that renew the tx-unindexed guard's own-transaction note (tools/pnl.js
 * noteOwnPositionTx) at every send attempt of a transaction on `positionAddress`: a note is dropped
 * by a reading more than 120 s after it that still shows the account unchanged, and a send with
 * retries can take longer than that while the poller keeps reading. Used for the fee claim —
 * the one own transaction that is sent while the poller runs (a Telegram / dashboard claim) and
 * leaves the position open. Straddle stages are sent with the management flag held (no poller
 * read in between, so the note cannot lapse) and are noted before and after each stage; a close
 * or the first step of a rebalance removes the account, so there is nothing left to read.
 */
const ownTxSendOpts = (positionAddress, opts) => ({ ...(opts || {}), onAttempt: () => noteOwnPositionTx(positionAddress) });

// Positions whose one-transaction close was already tried in this process: whatever became of it, the
// next close call sends the SDK's own transactions, so a merged close can never keep a position open.
const _oneTxCloseTried = new Set();

/** The one-transaction close of a position over 70 bins when it simulates cleanly, else null. */
async function mergedCloseTransaction({ pool, closeTx, position_address, bins }) {
  const tag = `${position_address.slice(0, 8)}: ${bins} bins`;
  if (_oneTxCloseTried.has(position_address)) {
    log("close", `[WIDE_CLOSE] ${tag}, one transaction already tried — sending ${closeTx.length}`);
    return null;
  }
  _oneTxCloseTried.add(position_address);
  const one = await oneTxClose({
    sdk: await import("@meteora-ag/dlmm"), BN, web3: await import("@solana/web3.js"),
    pool, txs: closeTx, user: getWallet().publicKey, bins, connection: getConnection(),
  });
  log("close", one.tx
    ? `[WIDE_CLOSE] ${tag} in one transaction (${one.units} compute units simulated) instead of ${one.chunks}`
    : `[WIDE_CLOSE] ${tag} in ${closeTx.length} transactions — one transaction not used: ${one.why}`);
  return one.tx;
}

/**
 * Did a one-transaction close that failed provably not land? Only then may the SDK's transactions
 * follow in the same call. The rules of stageAFundingRetryAllowed, minus the funding test: every
 * attempt's signature is known, none is on chain without an error, a signature that is not on chain
 * was refused before broadcast or has expired, and the position account read at or after the current
 * slot is byte-identical to the read before the send. Every doubt answers no.
 */
export async function closeProvablyNotLanded(sendErr, conn, positionPubKey, rawBefore) {
  const no = (reason) => ({ proven: false, reason });
  try {
    if (sendErr?.name === "TransactionOutcomeUnknownError") return no("the send's outcome is unknown");
    if (!rawBefore) return no("no account snapshot before the send");
    const sigs = Array.isArray(sendErr?.attemptSignatures) ? sendErr.attemptSignatures : [];
    if (sendErr?.attemptSignaturesComplete !== true || sigs.length === 0) return no("not every attempt's signature is known");
    const statuses = (await conn.getSignatureStatuses(sigs, { searchTransactionHistory: true }))?.value;
    if (!Array.isArray(statuses) || statuses.length !== sigs.length) return no("signature statuses unreadable");
    if (statuses.some((st) => st && !st.err)) return no("an attempt is on chain without an error");
    // Earlier attempts were only repeated after an expiry; the last one is judged by its own error.
    const over = sendErr?.name === "TransactionExpiredBlockheightExceededError" || /block height exceeded|simulation failed|blockhash not found/i.test(String(sendErr?.message || ""));
    if (!statuses.at(-1) && !over) return no("the last attempt was sent and may still land");
    const minContextSlot = Math.max(Number(await conn.getSlot("confirmed")) || 0, ...statuses.map((st) => Number(st?.slot) || 0));
    if (!(minContextSlot > 0)) return no("current slot unreadable");
    const after = (await conn.getAccountInfo(positionPubKey, { commitment: "confirmed", minContextSlot }))?.data;
    if (!after || !Buffer.from(after).equals(Buffer.from(rawBefore))) return no(`position account changed or unreadable at slot ≥ ${minContextSlot}`);
    return { proven: true, reason: String(sendErr?.message || "failed").replace(/https?:\/\/\S+/g, "<url>").slice(0, 120) };
  } catch (e) {
    return no(`check failed: ${String(e?.message || e).replace(/https?:\/\/\S+/g, "<url>").slice(0, 120)}`);
  }
}

async function sendCloseTx(conn, tx, signers, label, positionPubKey, opts) {
  try {
    return await sendAndConfirmWithRetry(conn, tx, signers, label, undefined, opts);
  } catch (e) {
    const landed = await closeLandedDespiteUnknownOutcome(e, conn, positionPubKey, label);
    if (!landed) throw e;
    return { txHash: landed.txHash, fee: landed.txHash ? await fetchTxFeeLamports(conn, landed.txHash) : 5000, slot: null };
  }
}

/**
 * Pure: the gas of a close from its transactions' fees. `fees` holds numbers (lamports) and,
 * for a deferred read that produced nothing usable, anything else — counted as the 5,000
 * lamport base fee, the same floor fetchTxFeeLamports falls back to.
 */
export function sumCloseFeesLamports(fees) {
  return (Array.isArray(fees) ? fees : []).reduce((sum, fee) => sum + (Number.isFinite(fee) && fee > 0 ? fee : 5000), 0);
}

// ─── Gas Estimation Helpers ────────────────────────────────────



// Transactions a close sends today (2026-10-20) and the compute-unit ceiling each is
// priced on. A priority fee is billed on the REQUESTED compute-unit limit, not the units
// used: lamports = microLamportsPerCU * cuLimit / 1e6.
//  - close: removeLiquidity({shouldClaimAndClose}) — the claim is in this transaction
//    since 2026-10-05 (preCloseClaimDecision), so there is no standalone claim tx.
//    400,000 CU = the top of the 100k-400k range typical DLMM instructions run (see the
//    tip comment above; the SDK's own absolute ceiling of 1.4M is deliberately not used).
//  - swap: the Jupiter base->SOL exit swap. Jupiter builds that transaction and sets its
//    own price/limit (tools/wallet.js adds none), so this is a conservative stand-in
//    priced off our cached tier; 300,000 CU.
//  - ata: the empty token-account reclaim (closeAccount, tools/wallet.js sets no limit, so
//    the runtime default of 200,000 CU per instruction applies). Optional in practice,
//    counted here.
export const EXIT_GAS_TXS = Object.freeze([
  { label: "close", computeUnits: 400_000 },
  { label: "swap", computeUnits: 300_000 },
  { label: "ata", computeUnits: 200_000 },
]);
const BASE_FEE_LAMPORTS = 5000; // per signature

/**
 * Pure: lamports for one exit leg. `microLamportsPerCU` is a price PER COMPUTE UNIT
 * (the unit getDynamicPriorityFee / the cache hold), so each transaction pays
 * 5,000 + min(fee, cap) * computeUnits / 1e6. The cap (maxExitPriorityFeeMicroLamports,
 * the most any exit transaction is ever allowed to bid) stops a stale high cached fee
 * from inflating the estimate.
 */
export function exitGasLamports(microLamportsPerCU = 0, capMicroLamportsPerCU = Infinity, closeTxs = 1) {
  const fee = Math.max(0, Number(microLamportsPerCU) || 0);
  const cap = Number.isFinite(Number(capMicroLamportsPerCU)) ? Math.max(0, Number(capMicroLamportsPerCU)) : Infinity;
  const perCU = Math.min(fee, cap);
  let total = 0;
  for (const tx of EXIT_GAS_TXS) total += (BASE_FEE_LAMPORTS + (perCU * tx.computeUnits) / 1e6) * (tx.label === "close" ? Math.max(1, closeTxs) : 1);
  return total;
}

/**
 * Estimate the SOL gas cost of the EXIT leg only — close + exit swap + empty-ATA
 * reclaim (3 transactions; the claim rides inside the close since 2026-10-05). This is
 * the closing cost the close-efficiency gate subtracts from gross pnl and net-cost.js
 * shows as `exit_cost_est_*`, so it deliberately excludes the deploy tx. The cached
 * normal-tier fee is in micro-lamports per compute unit and is converted through each
 * transaction's compute-unit ceiling (see EXIT_GAS_TXS); capped per transaction at
 * maxExitPriorityFeeMicroLamports. Fixed 2026-10-20: the old model added the µL/CU
 * figure to 5,000 lamports as if it were lamports, for 5 transactions (DOPE-SOL showed
 * ◎0.0178 of "gas" against a real ≈ ◎0.00002–0.0003).
 * `bins` = the position's width: over 70 bins the close is one transaction per 70 bins (2026-12-28).
 */
export function estimateExitGasCost(bins = null) {
  const priorityFee = cachedPriorityFeeValue("normal");
  const cap = config.tx?.maxExitPriorityFeeMicroLamports ?? 3_000_000;
  return exitGasLamports(priorityFee, cap, closeTxCount(bins)) / 1e9; // SOL
}

function getWallet() {
  if (!_wallet) {
    if (!process.env.WALLET_PRIVATE_KEY) {
      throw new Error("WALLET_PRIVATE_KEY not set");
    }
    _wallet = Keypair.fromSecretKey(bs58.decode(process.env.WALLET_PRIVATE_KEY));
    log("init", `Wallet: ${_wallet.publicKey.toString()}`);
  }
  return _wallet;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const METEORA_INIT_BIN_ARRAY_DISCRIMINATOR = Buffer.from([35, 86, 19, 185, 78, 212, 75, 211]).toString("hex");
const METEORA_INIT_BITMAP_EXTENSION_DISCRIMINATOR = Buffer.from([47, 157, 226, 180, 12, 240, 33, 71]).toString("hex");

function getDlmmProgramId() {
  return new PublicKey("LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo");
}

function formatSolFee(value) {
  const number = Number(value ?? 0);
  return Number.isFinite(number) ? number.toFixed(8).replace(/0+$/, "").replace(/\.$/, "") : "unknown";
}

/**
 * bins_below of a deploy over 70 bins, narrowed to the bin arrays that exist below the price. Never
 * under `floor` (the standard 69 or a higher configured minimum; for a bigger deploy's wide range the
 * configured minimum, which a normal deploy into the same pool could use): with even those arrays
 * missing the check below refuses, as it always has.
 */
async function wideBinsBelowInExistingArrays(pool, activeId, below, above, floor) {
  const sdk = await import("@meteora-ag/dlmm");
  const { binArraysOf, clipToBinArrays } = await import("../straddle-range.js");
  const indexes = binArraysOf(activeId - below, activeId + above);
  const keys = indexes.map((i) => sdk.deriveBinArray(pool.pubkey, new BN(i), pool.program.programId)[0]);
  const accounts = await getConnection().getMultipleAccountsInfo(keys, "confirmed");
  const clip = clipToBinArrays({ activeId, below, above, exists: (i) => !!accounts[indexes.indexOf(i)] });
  return clip ? Math.max(Math.min(below, floor), clip.below) : below;
}

async function assertRangeDoesNotRequireBinArrayInitialization(pool, minBinId, maxBinId) {
  const {
    getBinArrayKeysCoverage,
    getBinArrayIndexesCoverage,
    deriveBinArrayBitmapExtension,
    isOverflowDefaultBinArrayBitmap,
    BIN_ARRAY_FEE,
    BIN_ARRAY_BITMAP_FEE,
  } = await getDLMM();

  if (!getBinArrayKeysCoverage || !getBinArrayIndexesCoverage) {
    throw new Error("Cannot verify Meteora bin-array initialization risk; refusing deploy.");
  }

  const programId = getDlmmProgramId();
  const poolPubkey = new PublicKey(pool.pubkey?.toString?.() || pool.lbPair?.publicKey?.toString?.() || pool.lbPair?.pubkey?.toString?.());
  const lower = new BN(Math.min(minBinId, maxBinId));
  const upper = new BN(Math.max(minBinId, maxBinId));
  const indexes = getBinArrayIndexesCoverage(lower, upper);
  const keys = getBinArrayKeysCoverage(lower, upper, poolPubkey, programId);
  const accounts = await getConnection().getMultipleAccountsInfo(keys, "confirmed");
  const missing = accounts
    .map((account, index) => account ? null : {
      index: indexes[index]?.toString?.() ?? String(index),
      address: keys[index].toString(),
    })
    .filter(Boolean);

  if (missing.length > 0) {
    const totalFee = missing.length * Number(BIN_ARRAY_FEE ?? 0.07143744);
    const sample = missing.slice(0, 3).map((entry) => `${entry.index}:${entry.address.slice(0, 8)}`).join(", ");
    throw new Error(
      `Deploy skipped: selected range requires ${missing.length} missing Meteora bin-array initialization(s) ` +
      `(~${formatSolFee(totalFee)} SOL non-refundable pool rent; ${formatSolFee(BIN_ARRAY_FEE ?? 0.07143744)} SOL each). ` +
      `Missing indexes: ${sample}${missing.length > 3 ? ", ..." : ""}. Pick an already-initialized range/pool.`,
    );
  }

  if (deriveBinArrayBitmapExtension && isOverflowDefaultBinArrayBitmap) {
    const needsBitmapExtension = indexes.some((index) => isOverflowDefaultBinArrayBitmap(index));
    if (needsBitmapExtension) {
      const [bitmapExtension] = deriveBinArrayBitmapExtension(poolPubkey, programId);
      const account = await getConnection().getAccountInfo(bitmapExtension, "confirmed");
      if (!account) {
        throw new Error(
          `Deploy skipped: selected range requires Meteora bin-array bitmap extension initialization ` +
          `(~${formatSolFee(BIN_ARRAY_BITMAP_FEE ?? 0.01180416)} SOL non-refundable pool rent). Pick a closer initialized range/pool.`,
        );
      }
    }
  }
}

function getDlmmInstructionDiscriminators(serialized) {
  const bytes = Buffer.from(serialized, "base64");
  const dlmmProgramId = getDlmmProgramId().toString();
  try {
    const versioned = VersionedTransaction.deserialize(bytes);
    return versioned.message.compiledInstructions
      .map((ix) => {
        const programId = versioned.message.staticAccountKeys[ix.programIdIndex]?.toString();
        if (programId !== dlmmProgramId) return null;
        return Buffer.from(ix.data || []).subarray(0, 8).toString("hex");
      })
      .filter(Boolean);
  } catch {
    const legacy = Transaction.from(bytes);
    return legacy.instructions
      .map((ix) => ix.programId.toString() === dlmmProgramId ? Buffer.from(ix.data || []).subarray(0, 8).toString("hex") : null)
      .filter(Boolean);
  }
}

// ─── Pool Cache ────────────────────────────────────────────────
const poolCache = new Map();
// DLMM instances retain the Connection they were created with. Keep the
// selected failover endpoint alongside each cached pool so close transactions
// use the same healthy RPC instead of falling back to the exhausted primary.
const poolConnectionCache = new Map();
const poolMetadataCache = new Map();

async function getPool(poolAddress) {
  const key = poolAddress.toString();
  if (!poolCache.has(key)) {
    const { DLMM } = await getDLMM();
    const { result: pool, url, connection } = await callRpcWithConnection(
      (rpcConnection) => DLMM.create(rpcConnection, new PublicKey(poolAddress)),
      { method: "SDK:DLMM.create" },
    );
    poolCache.set(key, pool);
    poolConnectionCache.set(key, { connection, url });
  }
  return poolCache.get(key);
}

setInterval(() => {
  poolCache.clear();
  poolConnectionCache.clear();
}, 5 * 60 * 1000).unref?.();

/**
 * Thin accessor for tools/limit-order-close.js (operator-only limit-order cancel):
 * the pool cache, the bot wallet, the primary connection and the retrying sender,
 * so that module does not build a second RPC/wallet setup. Sends go through
 * RPC_URL like every other transaction path.
 */
export function limitOrderCloseAccess() {
  return {
    getPool,
    getWallet,
    getConnection,
    send: sendAndConfirmWithRetry,
    getPoolMetadata,
    getSdk: () => import("@meteora-ag/dlmm"),
  };
}
setInterval(() => poolMetadataCache.clear(), 15 * 60 * 1000).unref?.();

export async function getPoolMetadata(poolAddress) {
  const key = String(poolAddress);
  if (poolMetadataCache.has(key)) {
    return poolMetadataCache.get(key);
  }

  try {
    const res = await fetchWithDeadline(`https://dlmm.datapi.meteora.ag/pools/${key}`, {}, { timeoutMs: POOL_META_TIMEOUT_MS, label: "Pool metadata" });
    if (!res.ok) {
      throw new Error(`Pool metadata API ${res.status}`);
    }

    const data = await res.json();
    const tokenX = data?.token_x?.symbol || null;
    const tokenY = data?.token_y?.symbol || null;
    const pair = data?.name || (tokenX && tokenY ? `${tokenX}-${tokenY}` : null);
    const meta = {
      address: data?.address || key,
      name: pair,
      token_x_symbol: tokenX,
      token_y_symbol: tokenY,
    };
    poolMetadataCache.set(key, meta);
    return meta;
  } catch (error) {
    log("pool_meta_warn", `Pool metadata lookup failed for ${key.slice(0, 8)}: ${error.message}`);
    const fallback = { address: key, name: null, token_x_symbol: null, token_y_symbol: null };
    poolMetadataCache.set(key, fallback);
    return fallback;
  }
}

// ─── Get Active Bin ────────────────────────────────────────────
export async function getActiveBin({ pool_address }) {
  pool_address = normalizeMint(pool_address);
  if (isProPool(pool_address)) {
    if (!proDeploys(config.management)) throw new Error("This is a DLMM Pro pool: it has ticks, not bins");
    const s = await readProPoolState({ rpc: callRpcMethod, pool: pool_address });
    return { binId: s.active_bin, price: s.price, pricePerLamport: null, note: "DLMM Pro pool: binId counts 1 % price steps, price is the exact pool price (SOL per token)" };
  }
  const pool = await getPool(pool_address);
  const activeBin = await pool.getActiveBin();

  return {
    binId: activeBin.binId,
    price: pool.fromPricePerLamport(Number(activeBin.price)),
    pricePerLamport: activeBin.price.toString(),
  };
}

/**
 * Pool TVL from the chain, for the TVL-floor exit's cross-check (tvl-floor-exit.js): the two
 * reserve token accounts read over RPC, the base side valued at the active-bin price — the
 * definition Meteora's `tvl` uses, from a source that shares nothing with its API. Read-only:
 * the two reserves in one getMultipleParsedAccounts read; the active bin separately (the SDK's own
 * getActiveBin read, which can answer from a different slot than the reserves). Called when the API streak is
 * complete, and — with the liquidity gate on (tvl-floor-liquidity.js) — on every usable
 * below-minimum reading and once per position for the liquidity reference. SOL-quoted pools only.
 * Also returns the reserves (x, y, whole tokens), `price` (SOL per base, whole tokens, active bin)
 * and `bin_step`. Never throws: { ok:false, reason } on anything missing, stale or unreadable.
 */
export async function getPoolOnChainTvlUsd(poolAddress) {
  try {
    if (isProPool(poolAddress)) return await proPoolOnChainTvlUsd(poolAddress);
    const pool = await getPool(normalizeMint(poolAddress));
    const quoteMint = pool.lbPair.tokenYMint.toString();
    if (quoteMint !== config.tokens.SOL) return { ok: false, reason: "quote token is not SOL" };
    const solUsd = getSolPriceUsd();
    if (!(solUsd > 0) || isSolPriceStale()) return { ok: false, reason: "SOL price missing or stale" };
    // Both reserves in ONE getMultipleAccounts call (2026-11-29, liquidity gate): one answer = one
    // slot, so a trade between two separate reads (or two endpoints at different slots) cannot
    // pair a stale X with a fresh Y. Same figures as getTokenAccountBalance (raw amount ÷ 10^decimals).
    // The active bin (price) comes from the SDK's own read and can be from another slot. The call
    // shares the "getMultipleAccounts" method label / endpoint capability state with tools/pnl.js and
    // tools/wallet.js; an endpoint that cannot return jsonParsed → "reserve balance unreadable".
    const [active, resv] = await Promise.all([
      pool.getActiveBin(), // fetches the pair account, not the 5-minute pool cache
      callRpc((c) => c.getMultipleParsedAccounts([pool.lbPair.reserveX, pool.lbPair.reserveY], { commitment: "confirmed" }), { method: "getMultipleAccounts" }),
    ]);
    const ax = parsedTokenAmount(resv?.value?.[0]), ay = parsedTokenAmount(resv?.value?.[1]);
    const xUi = ax?.ui ?? null, yUi = ay?.ui ?? null;
    const activeId = Number(active?.binId);
    const binStep = Number(pool.lbPair.binStep);
    if (xUi == null || yUi == null || !Number.isFinite(xUi) || !Number.isFinite(yUi)) return { ok: false, reason: "reserve balance unreadable" };
    const tvl = onChainTvlUsd({ xUi, yUi, activeId, binStep, decX: ax.decimals, decY: ay.decimals, solUsd });
    if (tvl == null) return { ok: false, reason: "on-chain valuation incomplete" };
    // price = quote (SOL) per base in whole tokens at the active bin — the liquidity gate's P0
    // (tvl-floor-liquidity.js); no SOL/USD price enters that measure.
    return {
      ok: true, tvl_usd: tvl, x: xUi, y: yUi, active_bin: activeId, sol_usd: solUsd,
      price: binPriceWhole(activeId, binStep, ax.decimals, ay.decimals), bin_step: binStep,
      dec_x: ax.decimals, dec_y: ay.decimals, slot: Number.isInteger(resv?.context?.slot) ? resv.context.slot : null,
    };
  } catch (e) {
    return { ok: false, reason: `on-chain read failed: ${e.message}` };
  }
}

/** getPoolOnChainTvlUsd of a DLMM Pro pool: the same figures from its vaults and exact price. Throws into its caller. */
async function proPoolOnChainTvlUsd(pool) {
  const solUsd = getSolPriceUsd();
  if (!(solUsd > 0) || isSolPriceStale()) return { ok: false, reason: "SOL price missing or stale" };
  const s = await readProPoolState({ rpc: callRpcMethod, pool });
  if (s.token_y_mint !== config.tokens.SOL) return { ok: false, reason: "quote token is not SOL" };
  return {
    ok: true, tvl_usd: (s.x * s.price + s.y) * solUsd, x: s.x, y: s.y, active_bin: s.active_bin, sol_usd: solUsd,
    price: s.price, bin_step: s.bin_step, dec_x: s.dec_x, dec_y: s.dec_y, slot: s.slot,
  };
}

/**
 * The pool's active bin read from chain now (flow guard, flow-guard.js: its on-chain price
 * ring). The pair account is read through the RPC failover wrapper (callRpc, "confirmed") and
 * decoded with the SDK coder of the cached pool instance; the whole read is bounded by
 * `timeoutMs` (default 3 s). Returns { ok:true, active_bin, bin_step, at } or { ok:false, reason }.
 */
export async function getPoolActiveBinFresh(poolAddress, { timeoutMs = 3_000 } = {}) {
  let timer = null;
  try {
    const read = (async () => {
      const addr = normalizeMint(poolAddress);
      if (isProPool(addr)) {
        const s = await readProPoolState({ rpc: callRpcMethod, pool: addr });
        return { ok: true, active_bin: s.active_bin, bin_step: s.bin_step, at: new Date().toISOString() };
      }
      const pool = await getPool(addr); // cached SDK instance: only its coder is used
      const info = await callRpc((c) => c.getAccountInfo(new PublicKey(addr), "confirmed"), { method: "getAccountInfo" });
      if (!info?.data) return { ok: false, reason: "pool account not found" };
      const lb = pool.program.coder.accounts.decode("lbPair", info.data);
      const activeId = Number(lb?.activeId);
      const binStep = Number(lb?.binStep);
      if (!Number.isFinite(activeId) || !(binStep > 0)) return { ok: false, reason: "active bin unreadable" };
      return { ok: true, active_bin: activeId, bin_step: binStep, at: new Date().toISOString() };
    })();
    const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve({ ok: false, reason: `on-chain read timed out after ${timeoutMs} ms` }), timeoutMs); });
    return await Promise.race([read.catch((e) => ({ ok: false, reason: `on-chain read failed: ${e.message}` })), timeout]);
  } catch (e) {
    return { ok: false, reason: `on-chain read failed: ${e.message}` };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Verify whether a "failed" deploy actually landed on-chain, and adopt it if so.
 *
 * The failure mode this closes: a deploy transaction bundle reports failure
 * (e.g. simulation error on one instruction — the CRED-SOL 2026-07-17 case:
 * `InvalidBinArray` on RebalanceLiquidity) while the addLiquidity instruction
 * that mints the position actually confirms. The old code returned
 * `success:false` and never tracked the position, orphaning live capital that
 * only surfaced via a manual Telegram drift alert.
 *
 * Called from deployPosition's catch blocks. Refreshes on-chain positions and
 * looks for one this deploy would have created: by exact position pubkey when
 * known (standard SDK path), else by pool + bin range (relay path, address not
 * known up-front). If found and not already tracked open, adopts it with the
 * full deploy context we still hold. Best-effort and fail-open: any error here
 * just lets the original failure stand.
 *
 * @returns {Promise<object|null>} the adopted on-chain position, or null
 */
async function recoverLandedDeploy({ positionPubkey = null, pool_address, minBinId, maxBinId, extra = {} }) {
  try {
    // Give the bundle a moment to confirm, then force a fresh on-chain read.
    await new Promise((r) => setTimeout(r, 4000));
    markPositionsMutated();
    const refreshed = await getMyPositions({ force: true, silent: true }).catch(() => null);
    const list = refreshed?.positions || [];
    if (!list.length) return null;

    const match = positionPubkey
      ? list.find((p) => p.position === positionPubkey)
      : (list.find((p) => p.pool === pool_address && p.lower_bin === minBinId && p.upper_bin === maxBinId)
         || list.find((p) => p.pool === pool_address));
    if (!match) return null;

    // If it's already tracked & open, another path (or a prior retry) handled it.
    const tracked = getTrackedPosition(match.position);
    if (tracked && !tracked.closed) return match;

    const adopted = adoptOrphanPosition(match, {
      reason: "post-failure deploy verification",
      extra: {
        min_bin: minBinId,
        max_bin: maxBinId,
        ...extra,
      },
    });
    if (adopted) {
      invalidatePositionPnlCache(match.position, {
        poolAddress: pool_address,
        signatures: extra.confirmed_signatures,
      });
      requestPositionDiscovery("recovered deploy");
      log("deploy", `Recovered orphaned deploy: ${match.position} (${match.pair}) landed despite reported failure — adopted into state`);
      return match;
    }
    return null;
  } catch (e) {
    log("deploy_error", `Post-failure deploy verification failed: ${e.message}`);
    return null;
  }
}

// ─── Deploy Position ───────────────────────────────────────────
/**
 * deployPosition's sizing fallback when neither amount_y nor amount_sol is given:
 * computeDeployAmount(free wallet SOL); 0 otherwise. getWalletBalances is imported at the point
 * of use like the file's other wallet reads (2026-12-01: it was called without any import
 * since 2f2cee4, so this path threw a ReferenceError).
 */
async function fallbackDeployAmountY({ amount_y, amount_sol }, { loadWallet = () => import("./wallet.js") } = {}) {
  if (!(amount_y == null && amount_sol == null)) return 0;
  const { getWalletBalances } = await loadWallet();
  return computeDeployAmount((await getWalletBalances()).sol);
}
export { fallbackDeployAmountY as _fallbackDeployAmountYForTest };

/**
 * Read-only checks before a run-up entry buys its token side (runup-entry-deploy.js): everything that
 * would make the two-sided deposit fail for a reason already known, plus the price to buy against.
 * → { ok:true, base_mint, active_bin, bin_step, dec_x, fee_bps, sol_per_base } | { ok:false, reason }
 */
export async function runupPreflight({ pool_address, bins_below, bins_above }) {
  pool_address = normalizeMint(pool_address);
  await ensureStateInitialized();
  if (isPoolOnCooldown(pool_address)) return { ok: false, reason: "pool on cooldown" };
  const pool = await getPool(pool_address);
  const base_mint = pool.lbPair.tokenXMint.toString();
  if (pool.lbPair.tokenYMint.toString() !== config.tokens.SOL) return { ok: false, reason: "pool is not SOL-quoted" };
  if (isBaseMintOnCooldown(base_mint)) return { ok: false, reason: "token on cooldown" };
  const active_bin = await refreshedActiveBinId(pool);
  const bin_step = Number(pool.lbPair.binStep);
  await assertRangeDoesNotRequireBinArrayInitialization(pool, active_bin - bins_below, active_bin + bins_above);
  const parsed = (await getConnection().getParsedAccountInfo(new PublicKey(base_mint))).value?.data?.parsed?.info;
  const dec_x = parsed?.decimals;
  if (!Number.isInteger(dec_x)) return { ok: false, reason: "token decimals could not be read" };
  const { transferFeeBpsFromParsedMint } = await import("../harvest-straddle.js");
  const sol_per_base = exitRefPriceSolPerBase({ activeId: active_bin, binStep: bin_step, decX: dec_x, decY: 9, quoteMint: config.tokens.SOL });
  if (!(sol_per_base > 0)) return { ok: false, reason: "no active-bin price" };
  return { ok: true, base_mint, active_bin, bin_step, dec_x, fee_bps: transferFeeBpsFromParsedMint(parsed), sol_per_base };
}

/** The position's signer, which refuses once the entry has been given up: then nothing can be sent late. */
const gatedSigner = (keypair, abandoned) => ({
  publicKey: keypair.publicKey,
  get secretKey() { if (abandoned?.()) throw new Error("run-up entry given up — not signed"); return keypair.secretKey; },
});

/**
 * Did the deposit of a run-up entry land although its send failed? The position account by its key and
 * every signature, on the primary RPC, by the proof of tx-settle.js. → { outcome: "landed" |
 * "not_landed" | "unknown", slot, signature, signatures, why }
 */
async function settleRunupDeposit({ position, error, tx, runup }) {
  const signatures = Array.isArray(error?.attemptSignatures) ? error.attemptSignatures : [];
  const complete = error?.attemptSignaturesComplete === true;
  const facts = {
    signatures, complete,
    last_valid_block_height: Number(tx?.lastValidBlockHeight) || null, // the newest attempt's
    // web3.js "simulate" error on the only attempt: the node refused it, nothing was broadcast
    never_sent: complete && signatures.length === 1 && /^Simulation failed/.test(String(error?.message || "")) && !/already.{0,8}processed/i.test(String(error?.message || "")),
  };
  try { runup.onDepositFailed?.(facts); } catch (e) { log("deploy_warn", `[RUNUP_ENTRY] pending record not updated: ${e.message}`); }
  const r = await runup.settle({
    signatures, complete, neverSent: facts.never_sent, lastValidBlockHeight: facts.last_valid_block_height,
    account: position.toString(), minSlot: runup.min_slot ?? null,
  });
  return { ...facts, outcome: r.outcome === "landed" ? "landed" : r.outcome === "unknown" ? "unknown" : "not_landed", definitive: r.definitive === true, slot: r.slot, signature: r.signature, why: r.why, height_bound: r.height_bound };
}

/** Fee and body of a landed run-up deposit, inside `bounded`; without an answer the books use the amounts sent. */
async function runupTxRead(signature, bounded) {
  const none = { fee: 5000, tx: null };
  return signature ? Promise.resolve(bounded(fetchTxFeeAndTx(getConnection(), signature))).catch(() => none) : none;
}

/**
 * Track the position of a run-up entry whose deposit turned out to have landed later (runup-pending.js
 * record). A row the wallet discovery adopted meanwhile keeps its history and becomes the bot's.
 */
export async function trackLandedRunup(rec, signature = null, { bounded = (p) => p, wanted = () => true } = {}) {
  await ensureStateInitialized();
  const { deposit, buy, plan } = rec, t = deposit.track;
  const got = await runupTxRead(signature, bounded);
  // From here to the write nothing is awaited.
  if (!wanted()) throw new Error("this pass was given up");
  const existing = getTrackedPosition(deposit.position);
  if (existing?.closed) return { position: deposit.position, already_closed: true };
  const fields = runupTrackedFields({
    runup: { plan, buy }, amountYSol: deposit.amount_y,
    landed: runupLandedAmounts({
      tx: got.tx, wallet: getWallet().publicKey.toString(), baseMint: rec.mint, position: deposit.position,
      boughtRaw: buy.raw, sentRaw: deposit.amount_x_raw, decX: rec.dec_x, binStep: rec.bin_step, buildBin: t.active_bin,
    }),
  });
  const capital = runupCapitalSol(t.amount_sol, fields);
  if (existing) claimRunupPosition(deposit.position, fields, { amount_sol: capital, strategy: t.strategy });
  else trackPosition({ ...t, amount_sol: capital, amount_x: fields.runup_entry.deposited_tokens, gas_cost_sol: got.fee / 1e9 + (buy.gas_sol || 0), deployed_at: deposit.at, runup_fields: fields });
  markPositionsMutated();
  invalidatePositionPnlCache(deposit.position, { poolAddress: rec.pool, signatures: signature ? [signature] : [] });
  requestPositionDiscovery("run-up entry settled");
  return { position: deposit.position, runup_entry: fields.runup_entry };
}

export async function deployPosition({
  pool_address,
  amount_sol, // legacy: will be used as amount_y if amount_y is not provided
  amount_x,
  amount_y,
  strategy,
  shape,
  bins_below,
  bins_above,
  downside_pct,
  upside_pct,
  // optional pool metadata for learning (passed by agent when available)
  pool_name,
  bin_step,
  base_fee,
  volatility,
  fee_tvl_ratio,
  organic_score,
  initial_value_usd,
  // entry market conditions (injected by executor safety checks)
  entry_mcap,
  entry_tvl,
  entry_volume,
  entry_holders,
  lazy = false,
  // scout tier (injected by executor safety checks): sub-TVL-floor history-
  // building position — size already clamped upstream; flows to trackPosition
  // → recordPerformance so scout outcomes stay separable in analytics.
  scout = false,
  // probe tier (plan #12, retired 2026-10-10): no longer set by the executor; kept so
  // open positions and the perf-record history keep their tag.
  probe = false,
  // lower-conviction deploy (2026-10-10, executor-injected; replaces the probe tier):
  // size already set to the minimum deploy amount upstream.
  low_conviction = false,
  // plan #12: pool price change over the screening timeframe at entry (executor-injected).
  entry_price_change_pct = null,
  // 24h pump gate capture (executor-injected, pump-gate.js): 24h change + shadow verdict.
  entry_price_change_24h_pct = null,
  pump_gate_would_skip = null,
  // Fee-versus-loss edge capture (executor-injected, fee-edge.js).
  entry_fee_edge = null,
  fee_edge_gate_would_skip = null,
  // Post-win cooling gate capture (executor-injected, reentry-gate.js): previous close + verdict.
  prev_close_pct = null,
  prev_close_gap_min = null,
  reentry_gate_would_skip = null,
  // Post-stop cooldown capture (executor-injected, post-stop-cooldown.js): block end + verdict.
  post_stop_block_until = null,
  post_stop_gate_would_skip = null,
  // First-entry probation capture (executor-injected, first-entry-probation.js): no bot close
  // of this pool in the prior 12 h (first_entry) / no close by anyone (first_entry_strict);
  // organic score exactly 75 at deploy (capture only).
  first_entry = null,
  first_entry_strict = null,
  organic_score_exact_75 = null,
  // Top Performers lists that named the pool (executor-injected, top-lists.js); record only.
  top_source = null,
  // Entry-range capture (executor-injected, pump-gate.js): position of the price in the pool's last ≤ 24 h.
  entry_pool_age_h = null,
  entry_runup_from_low_pct = null,
  entry_off_high_pct = null,
  entry_vs_first_open_pct = null,
  // Base token's creation time (executor-injected from Meteora token_x.created_at, ISO) — the
  // thin-pool hold limit's young-token exemption reads it (hold-thin-limit.js youngTokenStatus).
  base_token_created_at = null,
  base_token_created_source = null,
  // plan #12 phase 3: admission lane ("steady" when the width hint applied; executor-injected),
  // plus the lane preset's bins floor so the in-function range guard matches the executor's.
  lane = null,
  lane_min_bins = null,
  // Second argument: from the executor only, never from tool arguments (2026-12-28, runup-entry.js).
  //   runup      — the token side has been bought: { plan, buy, amount_x_raw, dec_x, ref_bin, min_slot,
  //                settle, onDeposit, onDepositFailed }
  //   runupStamp — fields to store on the position of a normal deploy (shadow / fallback)
  //   wide       — the plan of a bigger deploy (wide-for-big.js planWide): lifts the 69-bin cap for this one
}, { runup = null, runupStamp = null, wide = null } = {}) {
  await ensureStateInitialized();
  pool_address = normalizeMint(pool_address);
  if (proDeploys(config.management) && isProPool(pool_address)) return deployProPosition({ ...arguments[0], pool_address }, { runupStamp, wide });
  let activeStrategy = strategy || config.strategy.strategy;
  let activeBinsBelow = bins_below;
  let activeBinsAbove = bins_above;
  const parsedVolatility = volatility == null ? null : Number(volatility);
  const normalizedVolatility = parsedVolatility != null && Number.isFinite(parsedVolatility) ? parsedVolatility : null;

  if (volatility != null && (normalizedVolatility == null || normalizedVolatility <= 0)) {
    throw new Error(`Invalid volatility ${volatility} — refusing deploy because the volatility feed is unusable.`);
  }

  if (activeStrategy === "dynamic" || activeStrategy === "mixed") {
    const threshold = config.strategy.dynamicVolatilityThreshold ?? 1.5;
    if (normalizedVolatility != null) {
      if (normalizedVolatility >= threshold) {
        activeStrategy = "bid_ask";
        log("deploy", `Dynamic strategy: resolved to 'bid_ask' (volatility ${normalizedVolatility.toFixed(4)} >= threshold ${threshold})`);
      } else {
        activeStrategy = "spot";
        log("deploy", `Dynamic strategy: resolved to 'spot' (volatility ${normalizedVolatility.toFixed(4)} < threshold ${threshold})`);
      }
    } else {
      activeStrategy = "spot";
      log("deploy", `Dynamic strategy: volatility not available; resolved to fallback 'spot'`);
    }
  }

  if (process.env.DRY_RUN !== "true" && isPoolOnCooldown(pool_address)) {
    log("deploy", `Pool ${pool_address.slice(0, 8)} is on cooldown — skipping`);
    return { success: false, error: "Pool on cooldown — was recently closed with a cooldown reason. Try a different pool." };
  }

  const { StrategyType, getBinIdFromPrice, getPriceOfBinByBinId } = await getDLMM();
  const pool = await getPool(pool_address);
  const baseMint = pool.lbPair.tokenXMint.toString();
  // Last line of the SOL-quote rule (2026-10-11; admission and the executor check it first):
  // amount_y below is converted at 9 decimals as SOL, so token Y must be wrapped SOL.
  const quoteMint = pool.lbPair.tokenYMint.toString();
  if (quoteMint !== config.tokens.SOL) {
    log("deploy", `Refusing deploy into ${pool_name || pool_address.slice(0, 8)}: token Y is ${quoteMint.slice(0, 8)}, not SOL`);
    return { success: false, error: `Pool quote token (token Y ${quoteMint}) is not SOL — only SOL-quoted pools are supported.` };
  }
  if (process.env.DRY_RUN !== "true" && isBaseMintOnCooldown(baseMint)) {
    log("deploy", `Base mint ${baseMint.slice(0, 8)} is on cooldown — skipping deploy for pool ${pool_address.slice(0, 8)}`);
    return { success: false, error: "Token on cooldown — recently closed out-of-range too many times. Try a different token." };
  }
  // Fresh pool state (deploy-slippage.js, 2026-12-21). The SDK sends `activeId` from its cached
  // `lbPair` (this pool instance is cached ~5 min; getActiveBin() does not update it), and the
  // program refuses the deposit when the pool's active bin is more than the tolerance away from
  // that id. So the state is refreshed here and the range below is derived from the SAME active
  // bin the SDK will send.
  let freshActiveBinId;
  try {
    freshActiveBinId = await refreshedActiveBinId(pool);
  } catch (e) {
    throw new Error(`Pool state refresh failed before deploy: ${e.message}`);
  }
  const activeBin = { binId: freshActiveBinId };
  const actualBinStep = pool.lbPair.binStep;
  const activePrice = Number(getPriceOfBinByBinId(activeBin.binId, actualBinStep).toString());
  if (runup) {
    // The token side was bought for the price at `ref_bin`: the deposit's own tolerance counts from there.
    const pct = deploySlippagePctFrom(config.tx?.deploySlippagePct);
    const bins = slippageToleranceBins(pct, actualBinStep);
    const moved = Math.abs(activeBin.binId - Number(runup.ref_bin));
    if (!(moved <= bins)) {
      return { success: false, price_tolerance_refused: true, error: `Deploy refused by the price tolerance: the pool's active bin moved ${moved} bins (${runup.ref_bin} → ${activeBin.binId}) since the token side was bought, more than ${bins} (deploySlippagePct=${pct} at bin step ${actualBinStep})` };
    }
  }

  if (downside_pct != null || upside_pct != null) {
    const downsidePct = Math.max(0, Number(downside_pct ?? 0));
    const upsidePct = Math.max(0, Number(upside_pct ?? 0));

    if (!Number.isFinite(downsidePct) || !Number.isFinite(upsidePct)) {
      throw new Error("downside_pct and upside_pct must be valid numbers.");
    }
    if (downsidePct >= 100) {
      throw new Error("downside_pct must be less than 100.");
    }

    const lowerTargetPrice = activePrice * (1 - downsidePct / 100);
    const upperTargetPrice = activePrice * (1 + upsidePct / 100);
    const lowerBinId = getBinIdFromPrice(lowerTargetPrice, actualBinStep, true);
    const upperBinId = getBinIdFromPrice(upperTargetPrice, actualBinStep, false);

    activeBinsBelow = Math.max(0, activeBin.binId - lowerBinId);
    activeBinsAbove = Math.max(0, upperBinId - activeBin.binId);
  } else {
    if (activeBinsBelow == null) {
      if (config.strategy.targetDownsidePct != null) {
        const targetDownsidePct = Number(config.strategy.targetDownsidePct);
        if (targetDownsidePct < 100 && targetDownsidePct > 0) {
          const targetPrice = activePrice * (1 - targetDownsidePct / 100);
          const binsBelowCalculated = Math.ceil(
            Math.log(activePrice / targetPrice) / Math.log(1 + actualBinStep / 10000)
          );
          const configMin = config.strategy.minBinsBelow ?? 35;
          const configMax = Math.min(deployBinsBelowLimit(), config.strategy.maxBinsBelow ?? deployBinsBelowLimit());
          activeBinsBelow = Math.max(configMin, Math.min(configMax, binsBelowCalculated));
          log("deploy", `Dynamic range scaling: target downside ${targetDownsidePct}% resolves to target price ${targetPrice.toFixed(6)} and requires ${binsBelowCalculated} bins (clamped bins_below: ${activeBinsBelow}, config: [${configMin}, ${configMax}])`);
        } else {
          activeBinsBelow = config.strategy.defaultBinsBelow ?? config.strategy.minBinsBelow;
        }
      } else {
        activeBinsBelow = config.strategy.defaultBinsBelow ?? config.strategy.minBinsBelow;
      }
    }
    activeBinsAbove = activeBinsAbove ?? 0;
  }

  // Calculate amounts
  // If no explicit SOL amount is provided, fall back to the configured dynamic deploy size.
  const fallbackAmountY = await fallbackDeployAmountY({ amount_y, amount_sol });
  const finalAmountY = Number(amount_y ?? amount_sol ?? fallbackAmountY);
  const finalAmountX = Number(amount_x ?? 0);
  if (!Number.isFinite(finalAmountY) || !Number.isFinite(finalAmountX) || finalAmountY < 0 || finalAmountX < 0) {
    throw new Error("Invalid deploy amount: amount_x and amount_y must be valid non-negative numbers.");
  }
  if (finalAmountX > 0) {
    throw new Error("Unsupported deploy amount: this agent only supports single-side SOL deploys. Use amount_y/amount_sol and keep amount_x=0.");
  }
  if (finalAmountY <= 0) {
    throw new Error("Invalid deploy amount: provide a positive amount_y/amount_sol.");
  }
  const isSingleSidedSol = !runup && finalAmountX <= 0 && finalAmountY > 0;
  if (isSingleSidedSol && (Number(bins_above ?? 0) > 0 || Number(upside_pct ?? 0) > 0)) {
    throw new Error(
      "Single-side SOL deploy cannot use bins_above or upside_pct. Use amount_y with bins_below only; the upper bin is the SDK active bin.",
    );
  }
  if (isSingleSidedSol) {
    activeBinsAbove = 0;
  }
  activeBinsBelow = Number(activeBinsBelow);
  activeBinsAbove = Number(activeBinsAbove);
  if (!Number.isFinite(activeBinsBelow) || !Number.isFinite(activeBinsAbove)) {
    throw new Error("Invalid bin range: bins_below and bins_above must be valid numbers.");
  }
  if (activeBinsBelow < 0 || activeBinsAbove < 0) {
    throw new Error("Invalid bin range: bins_below and bins_above cannot be negative.");
  }
  if (!Number.isInteger(activeBinsBelow) || !Number.isInteger(activeBinsAbove)) {
    throw new Error("Invalid bin range: bins_below and bins_above must be whole-bin integers.");
  }
  const binsLimit = wide ? WIDE_RANGE.deployMaxTotal - 1 : deployBinsBelowLimit(); // 69, or a higher configured maxBinsBelow (wideRangeMaxBins)
  if (activeBinsBelow > binsLimit) {
    log("deploy", `Clamping activeBinsBelow from ${activeBinsBelow} to ${binsLimit} to preserve single position account (<= ${binsLimit + 1} total bins${binsLimit > 69 ? "" : " for Meteora UI rebalance"})`);
    activeBinsBelow = binsLimit;
  }
  // Plan #12 phase 3: a steady-lane deploy carries the lane preset's floor (executor-
  // derived lane_min_bins); the global minBinsBelow applies to everything else. The
  // 35-bin MIN_SAFE floor is never relaxed. (Without this, the executor relaxed the
  // floor but this guard re-derived 69 and rejected the lane's 60-bin deploy — STONK
  // 2026-08-22 19:05 local.)
  // A run-up entry's sides were validated against their own bounds (runup-entry.js RUNUP_BOUNDS).
  const minBinsBelow = runup ? MIN_SAFE_BINS_BELOW : lane === "steady" && Number.isFinite(Number(lane_min_bins))
    ? Math.max(MIN_SAFE_BINS_BELOW, Math.round(Number(lane_min_bins)))
    : Math.max(MIN_SAFE_BINS_BELOW, Number(config.strategy.minBinsBelow ?? MIN_SAFE_BINS_BELOW));
  let totalBins = activeBinsBelow + activeBinsAbove;
  if (totalBins > binsLimit) {
    activeBinsBelow = Math.max(0, binsLimit - activeBinsAbove);
    totalBins = activeBinsBelow + activeBinsAbove;
  }
  if (totalBins < minBinsBelow) {
    throw new Error(
      `Invalid deploy range: total bins ${totalBins} is below minimum ${minBinsBelow}. Refusing 1-bin/tiny-range deploy.`,
    );
  }

  // One shape normaliser (bin-shape.js, 2026-12-18): spot | curve | bid_ask, "bidask" accepted
  // (any case); the canonical name is what is recorded as the position's strategy.
  const legacyShape = canonicalShape(activeStrategy);
  if (!legacyShape) {
    throw new Error(`Invalid strategy: ${activeStrategy}. Use spot, curve, or bid_ask.`);
  }
  activeStrategy = legacyShape;
  let strategyType = strategyTypeOf(legacyShape, StrategyType);

  // ── Bin-distribution SHAPE override (optional, LLM-choosable) ──────────
  // `shape` selects the intra-range liquidity curve independently of the range
  // WIDTH (bins) and of the legacy `strategy` field. Omitted, the strategyType above
  // (derived from `strategy`) is used verbatim — unless config.strategy.defaultShape is an
  // explicitly configured NON-spot shape and no `strategy` was passed (resolveDeployShape):
  // the code default "spot" keeps the legacy path byte-identical (2026-12-18; before, the
  // key was read only when a shape was already given, i.e. never).
  //   spot    → Spot   (uniform, today's default)
  //   curve   → Curve  (concentrated near the active bin — max fees in-range)
  //   bid_ask → BidAsk (weighted to the range edges — dip-accumulator below)
  const shapePick = resolveDeployShape({ shape, strategy, defaultShape: config.strategy.defaultShape });
  if (!shapePick.ok) {
    throw new Error(`Invalid shape: ${shape}. Use spot, curve, or bid_ask (bidask).`);
  }
  if (shapePick.shape) {
    strategyType = strategyTypeOf(shapePick.shape, StrategyType);
    activeStrategy = shapePick.shape; // flows to trackPosition → recordPerformance for analytics
    log("deploy", `Bin-distribution shape ${shapePick.source === "defaultShape" ? "from defaultShape" : "override"}: '${shapePick.shape}' (StrategyType.${StrategyType[strategyType]})`);
  }

  if (process.env.DRY_RUN === "true") {
    return {
      dry_run: true,
      would_deploy: {
        pool_address,
        strategy: activeStrategy,
        shape: shapePick.shape,
        strategy_type: StrategyType[strategyType],
        bins_below: activeBinsBelow,
        bins_above: activeBinsAbove,
        downside_pct: downside_pct ?? null,
        upside_pct: upside_pct ?? null,
        amount_x: finalAmountX,
        amount_y: finalAmountY,
      },
      message: "DRY RUN — no transaction sent",
    };
  }

  const maxBinId = isSingleSidedSol ? activeBin.binId : activeBin.binId + activeBinsAbove;
  let rangeClipped = null;
  if (maxBinId - (activeBin.binId - activeBinsBelow) + 1 > WIDE_RANGE.accountBins) {
    // The arrays far below the price often do not exist yet; opening one costs ◎0.07 for good.
    const below = await wideBinsBelowInExistingArrays(pool, activeBin.binId, activeBinsBelow, maxBinId - activeBin.binId, wide ? minBinsBelow : Math.max(WIDE_RANGE.accountBins - 1, minBinsBelow));
    if (below < activeBinsBelow) {
      rangeClipped = `${activeBinsBelow} bins below narrowed to ${below} (no bin array beyond)`;
      log("deploy", `${pool_name || pool_address.slice(0, 8)}: ${rangeClipped}`);
      activeBinsBelow = below;
      totalBins = activeBinsBelow + activeBinsAbove;
    }
  }
  const minBinId = activeBin.binId - activeBinsBelow;

  if (minBinId > maxBinId) {
    throw new Error(`Invalid bin range: ${minBinId} -> ${maxBinId}`);
  }
  const totalBinSpan = maxBinId - minBinId + 1;
  if (totalBinSpan > binsLimit + 1) {
    throw new Error(
      `Invalid deploy range: total bins ${totalBinSpan} exceeds Meteora single-account limit of ${binsLimit + 1} bins. Refusing deploy.`
    );
  }
  if (totalBinSpan > WIDE_RANGE.accountBins && process.env.DRY_RUN !== "true") {
    // The one place that knows the final width on every path (bins, percentages, targetDownsidePct,
    // narrowing): the bigger account's rent must not come out of the gas reserve.
    const extraRent = positionRentSol(totalBinSpan) - positionRentSol(WIDE_RANGE.accountBins);
    const need = Number(amount_y ?? amount_sol ?? 0) + Number(config.management.gasReserve ?? 0) + extraRent;
    const have = (await getConnection().getBalance(getWallet().publicKey, "confirmed")) / 1e9;
    if (!(have >= need)) {
      return { success: false, error: `Insufficient SOL: have ${have} SOL, need ${need.toFixed(4)} SOL (deploy + gas reserve + ${extraRent.toFixed(4)} account rent for ${totalBinSpan} bins).` };
    }
  }
  if (isSingleSidedSol && maxBinId !== activeBin.binId) {
    throw new Error(
      `Single-side SOL deploy must end at the SDK active bin. Expected ${activeBin.binId}, got ${maxBinId}.`,
    );
  }

  await assertRangeDoesNotRequireBinArrayInitialization(pool, minBinId, maxBinId);

  const minPrice = Number(getPriceOfBinByBinId(minBinId, actualBinStep).toString());
  const maxPrice = Number(getPriceOfBinByBinId(maxBinId, actualBinStep).toString());
  const downsideCoveragePct = activePrice > 0 ? ((activePrice - minPrice) / activePrice) * 100 : null;
  const upsideCoveragePct = activePrice > 0 ? ((maxPrice - activePrice) / activePrice) * 100 : null;
  const wideFields = wide && wideStamp(wide, { dropPct: dropOfBins(activeBinsBelow, actualBinStep), used: activeBinsBelow });
  if (wideFields?.wide_short_of_band) log("deploy", `[WIDE_FOR_BIG] ${pool_name || pool_address.slice(0, 8)}: bottom only ${wideFields.range_drop_pct} % under the price, short of ${wide.rule.minDropPct} %: no bin arrays further down — deploying all the same`);
  const totalWidthPct = minPrice > 0 ? ((maxPrice - minPrice) / minPrice) * 100 : null;

  // Read base fee directly from pool — baseFactor * binStep / 10^6 gives fee in %
  const baseFactor = pool.lbPair.parameters?.baseFactor ?? 0;
  const actualBaseFee = base_fee ?? (baseFactor > 0 ? parseFloat((baseFactor * actualBinStep / 1e6 * 100).toFixed(4)) : null);

  const totalYLamports = new BN(Math.floor(finalAmountY * 1e9));
  // For X, we assume it's also 9 decimals for now, or we'd need to fetch mint decimals.
  // Most Meteora pools base tokens are 6 or 9. To be safe, we should fetch.
  let totalXLamports = new BN(0);
  if (finalAmountX > 0) {
    const mintInfo = await getConnection().getParsedAccountInfo(new PublicKey(pool.lbPair.tokenXMint));
    const decimals = mintInfo.value?.data?.parsed?.info?.decimals ?? 9;
    totalXLamports = new BN(Math.floor(finalAmountX * Math.pow(10, decimals)));
  }
  if (runup) totalXLamports = new BN(runup.amount_x_raw);
  // Capital of the position: for a run-up entry the purchase counts too.
  let capitalSol = runup ? runup.plan.total_sol : finalAmountY;

  const wallet = getWallet();
  const newPosition = Keypair.generate();

  log("deploy", `Pool: ${pool_address}`);
  log("deploy", `Strategy: ${activeStrategy}, Bins: ${minBinId} to ${maxBinId} (${totalBins} bins)`);
  log("deploy", `Amount: ${runup ? Number(runup.amount_x_raw) / 10 ** runup.dec_x : finalAmountX} X, ${finalAmountY} Y`);
  log("deploy", `Position: ${newPosition.publicKey.toString()}`);

  // Price tolerance of the deposit (percent → bins inside the SDK; deploy-slippage.js).
  const deploySlippagePct = deploySlippagePctFrom(config.tx?.deploySlippagePct);
  // The pool instance is shared: if anything refreshed it since the range was derived, the
  // `activeId` the SDK would send is no longer the bin this range ends at. Nothing is sent.
  if (Number(pool.lbPair?.activeId) !== activeBin.binId) {
    log("deploy", `Refusing deploy into ${pool_name || pool_address.slice(0, 8)}: the pool's active bin changed while the deploy was being built (${activeBin.binId} → ${pool.lbPair?.activeId})`);
    return { success: false, error: `Deploy refused — the pool's active bin changed while the deploy was being built (${activeBin.binId} → ${pool.lbPair?.activeId}); nothing was sent.` };
  }
  log("deploy", toleranceLogLine({ pct: deploySlippagePct, binStep: actualBinStep, activeBin: activeBin.binId, what: "deploy" }));

  // Run-up entry: what the deposit took, the entry cost and the leftover (runup-entry-books.js).
  const runupBooks = (tx) => runupTrackedFields({
    runup, amountYSol: finalAmountY,
    landed: runupLandedAmounts({
      tx, wallet: wallet.publicKey.toString(), baseMint, position: newPosition.publicKey.toString(),
      boughtRaw: runup.buy.raw, sentRaw: runup.amount_x_raw, decX: runup.dec_x,
      binStep: actualBinStep, buildBin: activeBin.binId,
    }),
  });
  const runupResult = (f) => ({ entry_shape: f.entry_shape, runup_entry: f.runup_entry, amount_sol: capitalSol, amount_x: f.runup_entry.deposited_tokens });

  // Everything the tracked row takes from this deploy that is known before the send. A run-up entry
  // stores it with its pending record, so a deposit found landed later is tracked the same way.
  const trackFields = {
    position: newPosition.publicKey.toString(),
    pool: pool_address,
    pool_name,
    strategy: activeStrategy,
    bin_range: { min: minBinId, max: maxBinId, bins_below: activeBinsBelow, bins_above: activeBinsAbove },
    bin_step,
    volatility: normalizedVolatility,
    fee_tvl_ratio,
    organic_score,
    amount_sol: capitalSol,
    active_bin: activeBin.binId,
    entry_mcap,
    entry_tvl,
    entry_volume,
    entry_holders,
    fee_efficiency: getFeeEfficiencyForPool(pool_address),
    organic_momentum: getOrganicMomentumForPool(pool_address),
    base_token_created_at,
    base_token_created_source,
    lazy,
    scout: scout || undefined,
    probe: probe || undefined,
    low_conviction: low_conviction || undefined,
    entry_price_change_pct,
    entry_price_change_24h_pct,
    pump_gate_would_skip,
    entry_fee_edge,
    fee_edge_gate_would_skip,
    prev_close_pct,
    prev_close_gap_min,
    reentry_gate_would_skip,
    post_stop_block_until,
    post_stop_gate_would_skip,
    first_entry,
    first_entry_strict,
    organic_score_exact_75,
    top_source,
    entry_pool_age_h,
    entry_runup_from_low_pct,
    entry_off_high_pct,
    entry_vs_first_open_pct,
    lane,
  };

  const deployTxHashes = [];
  let runupDeposit = runup ? { outcome: "not_sent" } : null; // what is known about the deposit when this fails
  try {
    const txHashes = deployTxHashes;
    let totalGasLamports = 0;

    // One position account in one transaction. Up to 70 bins (incl. the active bin) that is the
    // SDK's own method; wider, the account is created at 70 and grown in the same transaction
    // (wide-range.js), so there is never a half-built position. The multi-transaction path removed
    // 2026-09-25 (audit 01 §3) is not back.
    const wideParams = totalBinSpan > WIDE_RANGE.accountBins && {
      sdk: await import("@meteora-ag/dlmm"), BN, web3: await import("@solana/web3.js"), pool,
      position: newPosition.publicKey, user: wallet.publicKey,
      totalXAmount: totalXLamports, totalYAmount: totalYLamports, minBinId, maxBinId, strategyType, slippage: deploySlippagePct,
    };
    const tx = wideParams ? await buildWideDeployTransaction(wideParams) : await pool.initializePositionAndAddLiquidityByStrategy({
      positionPubKey: newPosition.publicKey,
      user: wallet.publicKey,
      totalXAmount: totalXLamports,
      totalYAmount: totalYLamports,
      strategy: { maxBinId, minBinId, strategyType },
      slippage: deploySlippagePct, // PERCENT of price (the SDK turns it into bins); activeId = the refreshed lbPair's
    });
    // Written down before anything can land (runup-pending.js); a record that cannot be written stops here.
    if (runup) runup.onDeposit({ position: newPosition.publicKey.toString(), amount_y: finalAmountY, base_mint: baseMint, track: trackFields });
    if (runup) runupDeposit = { outcome: "unknown", why: "the deposit was being sent" }; // until proven otherwise
    let sent;
    try {
      sent = await sendAndConfirmWithRetry(getConnection(), tx, [wallet, runup ? gatedSigner(newPosition, runup.abandoned) : newPosition], "deploy:initAndAdd", runup ? 0 : undefined, runup ? { keepTx: true, boundRead: runup.bounded } : undefined);
    } catch (sendError) {
      if (!runup) throw sendError;
      // A reported failure is not a failure: the position account and the signatures decide.
      runupDeposit = await settleRunupDeposit({ position: newPosition.publicKey, error: sendError, tx, runup });
      if (runupDeposit.outcome !== "landed") throw sendError;
      log("deploy", `[RUNUP_ENTRY] the deposit landed although its send failed (${sendError.message}) — tracked as usual`);
      const signature = runupDeposit.signature ?? runupDeposit.signatures.at(-1) ?? null;
      sent = { txHash: signature, fee: 5000, tx: null, late: true };
      sent = { ...sent, ...(await runupTxRead(signature, runup.bounded)) };
    }
    if (runup) runupDeposit = { outcome: "landed", signature: sent.txHash, position: newPosition.publicKey.toString() };
    const { txHash, fee, tx: landedTx } = sent;
    if (runup) totalGasLamports += Math.round(runup.buy.gas_sol * 1e9);
    if (txHash) txHashes.push(txHash);
    totalGasLamports += fee;

    const deploy_gas_sol = totalGasLamports / 1e9;
    log("deploy", `SUCCESS — ${txHashes.length} tx(s): ${txHashes[0]} | gas: ${deploy_gas_sol.toFixed(6)} SOL`);

    markPositionsMutated();
    invalidatePositionPnlCache(newPosition.publicKey.toString(), {
      poolAddress: pool_address,
      signatures: txHashes,
    });
    const signalSnapshot = config.darwin?.enabled
      ? getAndClearStagedSignals(pool_address, baseMint)
      : null;
    // The caller's initial_value_usd is only an LLM/heuristic ESTIMATE and is
    // routinely ~2x off (drove the dashboard "$34 of $58.80" Value bug). This
    // path knows the position address up-front (no post-deploy refresh), so
    // derive the real USD value deterministically from the SOL just deployed —
    // deploys are single-side SOL, so amount_sol × live SOL price is accurate.
    const solPriceNow = getSolPriceUsd();
    const runupFields = runup ? runupBooks(landedTx) : runupStamp;
    if (runup) {
      const inPosition = runupCapitalSol(capitalSol, runupFields);
      if (inPosition !== capitalSol) log("deploy", `[RUNUP_ENTRY] ${pool_name || pool_address.slice(0, 8)}: the price moved before the deposit landed — the pool did not take ${runupFields.runup_entry.leftover_tokens} of ${runupFields.runup_entry.bought_tokens} bought tokens; they stay in the wallet, capital ◎${capitalSol} → ◎${inPosition}`);
      capitalSol = inPosition;
    }
    const initialValueUsdFinal =
      solPriceNow > 0 ? capitalSol * solPriceNow : (initial_value_usd ?? null);
    trackPosition({
      ...trackFields,
      amount_sol: capitalSol,
      amount_x: runupFields?.runup_entry?.deposited_tokens ?? finalAmountX,
      initial_value_usd: initialValueUsdFinal,
      signal_snapshot: signalSnapshot,
      token_age_hours: signalSnapshot?.token_age_hours ?? null,
      gas_cost_sol: deploy_gas_sol,
      runup_fields: wideFields ? { ...runupFields, ...wideFields } : runupFields,
    });
    requestPositionDiscovery("local deploy");

    const intel_score = (signalSnapshot?.intel_total != null) ? {
      total: signalSnapshot.intel_total,
      safety: signalSnapshot.intel_safety,
      yield: signalSnapshot.intel_yield,
      momentum: signalSnapshot.intel_momentum,
      trust: signalSnapshot.intel_trust,
    } : null;

    appendDecision({
      type: "deploy",
      actor: "SCREENER",
      pool: pool_address,
      pool_name,
      position: newPosition.publicKey.toString(),
      intel_score,
      summary: `Deployed ${capitalSol} SOL with ${activeStrategy}${runup ? ` two-sided (−${activeBinsBelow}/+${activeBinsAbove}, ◎${runup.buy.sol} of it bought as the token)` : ""}`,
      reason: `Chosen range ${minBinId}→${maxBinId} around active bin ${activeBin.binId}`,
      risks: [
        normalizedVolatility != null ? `volatility ${normalizedVolatility}` : null,
        fee_tvl_ratio != null ? `fee/TVL ${fee_tvl_ratio}%` : null,
      ].filter(Boolean),
      metrics: {
        amount_sol: capitalSol,
        strategy: activeStrategy,
        active_bin: activeBin.binId,
        min_bin: minBinId,
        max_bin: maxBinId,
        downside_pct: downside_pct ?? null,
        upside_pct: upside_pct ?? null,
        gas_cost_sol: deploy_gas_sol,
      },
    });

    return {
      success: true,
      position: newPosition.publicKey.toString(),
      pool: pool_address,
      pool_name,
      bin_range: { min: minBinId, max: maxBinId, active: activeBin.binId },
      price_range: { min: minPrice, max: maxPrice },
      range_coverage: {
        downside_pct: downsideCoveragePct,
        upside_pct: upsideCoveragePct,
        width_pct: totalWidthPct,
        active_price: activePrice,
      },
      bin_step: actualBinStep,
      base_fee: actualBaseFee,
      strategy: activeStrategy,
      amount_x: finalAmountX,
      amount_y: finalAmountY,
      ...(runup ? runupResult(runupFields) : {}),
      ...(sent.late ? { recovered_after_error: true } : {}),
      txs: txHashes,
      gas_cost_sol: deploy_gas_sol,
      ...(rangeClipped ? { range_clipped: rangeClipped } : {}),
      ...wideFields,
    };
  } catch (error) {
    log("deploy_error", error.message);
    // Run-up entry: the outcome was proven above (the read below sees only tracked positions).
    if (runup) {
      const refused = isBinSlippageToleranceError(error);
      return {
        success: false, runup_deposit: runupDeposit, ...(refused ? { price_tolerance_refused: true } : {}),
        error: refused ? binSlippageRefusalText({ pct: deploySlippagePct, binStep: actualBinStep, what: "Deploy" }) : error.message,
      };
    }
    // The position keypair is known here, so a "failed" deploy that actually
    // minted the position (e.g. confirm timeout after landing, or a partial
    // multi-tx wide-range deploy) can be verified precisely by pubkey and
    // adopted rather than orphaned.
    const recovered = await recoverLandedDeploy({
      positionPubkey: newPosition.publicKey.toString(),
      pool_address,
      minBinId,
      maxBinId,
      extra: {
        scout: scout || undefined,
        low_conviction: low_conviction || undefined,
        pool_name,
        base_mint: baseMint,
        strategy: activeStrategy,
        bins_below: activeBinsBelow,
        bins_above: activeBinsAbove,
        bin_step,
        volatility: normalizedVolatility,
        fee_tvl_ratio,
        organic_score,
        amount_sol: capitalSol,
        amount_x: finalAmountX,
        active_bin: activeBin.binId,
        entry_mcap,
        entry_tvl,
        entry_volume,
        entry_holders,
        confirmed_signatures: [...deployTxHashes, error.confirmedSignature].filter(Boolean),
      },
    });
    if (recovered) {
      if (runupStamp || wideFields) stampRunupEntry(recovered.position, { ...runupStamp, ...wideFields });
      return {
        success: true,
        recovered_after_error: true,
        error: error.message,
        position: recovered.position,
        pool: pool_address,
        pool_name,
        bin_range: { min: minBinId, max: maxBinId, active: activeBin.binId },
        bin_step: actualBinStep,
        base_fee: actualBaseFee,
        strategy: activeStrategy,
        amount_x: finalAmountX,
        amount_y: finalAmountY,
        note: "Deploy reported failure but the position landed on-chain — adopted into state.",
        ...wideFields,
      };
    }
    // The program refused the deposit by the bin tolerance (simulation or on chain): the
    // transaction is atomic, so nothing was opened and nothing is tracked. Not retried here —
    // the same transaction would carry the same stale activeId; the next cycle decides afresh.
    if (isBinSlippageToleranceError(error)) {
      const refusal = binSlippageRefusalText({ pct: deploySlippagePct, binStep: actualBinStep, what: "Deploy" });
      log("deploy", `${pool_name || pool_address.slice(0, 8)}: ${refusal}`);
      return { success: false, price_tolerance_refused: true, error: refusal };
    }
    return { success: false, error: error.message };
  }
}

const POSITIONS_CACHE_TTL = 5 * 60_000; // 5 minutes

// ─── DLMM Pro: open (venues/dlmm-pro/open.js) ───────────────────
const PRO_SETTLE_MS = 60_000;
const PRO_RECHECK_MS = 30_000; // an "expired" that is not definitive is looked at once more (tx-settle.js)

/** Would the chain let the bot open in this Pro pool now? → readProOpenState's answer; throws when it cannot be read. */
export const proOpenCheck = (pool, timeoutMs = 3_000) => withDeadline(readProOpenState({ rpc: callRpcMethod, pool }), timeoutMs);

/** The one shape a Pro range can have is an even one. → why another was not taken, or null; throws for a word that is no shape. */
function proShapeNote({ strategy, shape, volatility }) {
  const wanted = strategy || config.strategy.strategy;
  const dynamic = wanted === "dynamic" || wanted === "mixed";
  const legacy = dynamic ? (Number(volatility) >= (config.strategy.dynamicVolatilityThreshold ?? 1.5) ? "bid_ask" : "spot") : canonicalShape(wanted);
  if (!legacy) throw new Error(`Invalid strategy: ${wanted}. Use spot, curve, or bid_ask.`);
  const pick = resolveDeployShape({ shape, strategy, defaultShape: config.strategy.defaultShape });
  if (!pick.ok) throw new Error(`Invalid shape: ${shape}. Use spot, curve, or bid_ask (bidask).`);
  const asked = pick.shape ?? legacy;
  return asked === "spot" ? null : `shape ${asked} is not possible on DLMM Pro: opened as an even (spot) range`;
}

/** Depth of the range in 1 % steps, from the arguments or the settings, inside the limits every deploy has. */
function proSteps1Pct({ bins_below, bins_above, downside_pct, upside_pct }, wide) {
  if (Number(bins_above ?? 0) > 0 || Number(upside_pct ?? 0) > 0) throw new Error("Single-side SOL deploy cannot use bins_above or upside_pct. Use amount_y with bins_below only.");
  const st = config.strategy, limit = wide ? WIDE_RANGE.deployMaxTotal - 1 : deployBinsBelowLimit(), min = Math.max(MIN_SAFE_BINS_BELOW, Number(st.minBinsBelow ?? MIN_SAFE_BINS_BELOW));
  const target = Number(st.targetDownsidePct);
  let steps;
  if (downside_pct != null) {
    if (!(Number(downside_pct) > 0 && Number(downside_pct) < 100)) throw new Error("downside_pct must be a number above 0 and under 100.");
    steps = stepsForDownside(Number(downside_pct));
  } else if (bins_below != null) steps = Number(bins_below);
  else if (st.targetDownsidePct != null && target > 0 && target < 100) steps = Math.max(min, Math.min(limit, st.maxBinsBelow ?? limit, stepsForDownside(target)));
  else steps = Number(st.defaultBinsBelow ?? st.minBinsBelow);
  if (!Number.isInteger(steps) || steps < 0) throw new Error("Invalid bin range: bins_below must be a whole number.");
  steps = Math.min(steps, limit);
  if (steps < min) throw new Error(`Invalid deploy range: total bins ${steps} is below minimum ${min}. Refusing 1-bin/tiny-range deploy.`);
  return steps;
}

/**
 * Open a DLMM Pro position for the bot: one even SOL-only range under the price. The checks, stamps and
 * bookkeeping of a DLMM deploy; the transaction is built from the chain and its NFT keypair is made once, so
 * however often it is sent there can be one position at most.
 */
async function deployProPosition(args, { runupStamp = null, wide = null } = {}) {
  const { pool_address, volatility } = args;
  const pair = args.pool_name || pool_address.slice(0, 8);
  const say = (m) => log("deploy", `[DLMM_PRO] ${pair}: ${m}`);
  const vol = volatility == null ? null : Number(volatility);
  if (vol != null && !(vol > 0 && vol < Infinity)) throw new Error(`Invalid volatility ${volatility} — refusing deploy because the volatility feed is unusable.`);
  const shapeNote = proShapeNote(args);
  const steps = proSteps1Pct(args, wide);
  const amountY = Number(args.amount_y ?? args.amount_sol ?? await fallbackDeployAmountY(args));
  if (Number(args.amount_x ?? 0) !== 0) throw new Error("Unsupported deploy amount: this agent only supports single-side SOL deploys. Use amount_y/amount_sol and keep amount_x=0.");
  if (!(amountY > 0 && amountY < Infinity)) throw new Error("Invalid deploy amount: provide a positive amount_y/amount_sol.");

  const dryRun = process.env.DRY_RUN === "true";
  if (!dryRun && ownOpensProblem()) { tellOwnOpensProblem(); return { success: false, error: `Deploy refused — ${ownOpensProblem()}; no new DLMM Pro position until it is repaired or deleted` }; }
  if (!dryRun && isPoolOnCooldown(pool_address)) return { success: false, error: "Pool on cooldown — was recently closed with a cooldown reason. Try a different pool." };
  const conn = getConnection();
  const readState = () => readProOpenState({ rpc: conn, pool: pool_address });
  const first = await readState();
  if (!first.ok) return { success: false, error: `Deploy refused — ${first.reason}` };
  const baseMint = first.base_mint;
  if (!dryRun && isBaseMintOnCooldown(baseMint)) return { success: false, error: "Token on cooldown — recently closed out-of-range too many times. Try a different token." };

  const rangeAt = (s) => proOpenRange({ tick: s.tick, tickSpacing: s.tick_spacing, binsBelow: steps });
  const priceOf = (tick) => tickToPrice(tick, first.decimals_x, first.decimals_y);
  if (dryRun) {
    const r = rangeAt(first);
    return { dry_run: true, would_deploy: { venue: DLMM_PRO, pool_address, strategy: "spot", bins_below: steps, amount_y: amountY, ...r, price_range: { min: priceOf(r.lower_tick), max: priceOf(r.upper_tick) }, ...(shapeNote ? { note: shapeNote } : {}) }, message: "DRY RUN — no transaction sent" };
  }

  const wallet = getWallet();
  const owner = wallet.publicKey.toString();
  const nft = Keypair.generate();
  const nftMint = nft.publicKey.toString();
  const position = proPositionAddress(nftMint);
  const slippagePct = deploySlippagePctFrom(config.tx?.deploySlippagePct);
  const signals = config.darwin?.enabled ? getAndClearStagedSignals(pool_address, baseMint, { keep: true }) : null;
  const solUsd = getSolPriceUsd();
  // The bottom as opened: the range is rounded down to the pool's own price step.
  const wideOf = (tick, sqrtPrice) => wide && wideStamp(wide, { dropPct: (1 - priceOf(tick) / sqrtPriceToPrice(sqrtPrice, first.decimals_x, first.decimals_y)) * 100, used: steps });
  /** Everything the tracked row takes from this deploy, for a range on a price. */
  const rowFor = ({ lower_tick, upper_tick, sqrt_price, side }) => {
    const b = openSteps({ lower_tick, upper_tick, sqrt_price, side });
    return {
      ...Object.fromEntries(PRO_ROW_FIELDS.map((k) => [k, args[k]])),
      position, pool: pool_address, base_mint: baseMint, strategy: "spot",
      bin_range: { min: b.min, max: b.max, bins_below: steps, bins_above: 0 }, bin_step: 100, active_bin: b.active,
      volatility: vol, amount_sol: amountY, amount_x: 0,
      scout: args.scout || undefined, probe: args.probe || undefined, low_conviction: args.low_conviction || undefined,
      fee_efficiency: getFeeEfficiencyForPool(pool_address), organic_momentum: getOrganicMomentumForPool(pool_address),
      pro_fields: { venue: DLMM_PRO, nft_mint: nftMint, price_range: { lower: priceOf(lower_tick), upper: priceOf(upper_tick) } },
      runup_fields: wide ? { ...runupStamp, ...wideOf(lower_tick, sqrt_price) } : runupStamp,
      initial_value_usd: solUsd > 0 ? amountY * solUsd : args.initial_value_usd ?? null, signal_snapshot: signals, token_age_hours: signals?.token_age_hours ?? null,
    };
  };

  const build = async (s) => {
    const r = rangeAt(s);
    const built = await buildProOpen({ rpc: conn, owner, pool: pool_address, ...r, amount_y_raw: BigInt(Math.floor(amountY * 1e9)), price_band_pct: slippagePct, reference_sqrt_price: s.reference_sqrt_price, nft_keypair: nft });
    if (built.ok) noteOwnOpen(position, rowFor({ ...r, sqrt_price: s.sqrt_price })); // on disk before it can land
    return built;
  };
  const positionKey = new PublicKey(position);
  const exists = async () => { try { return (await conn.getAccountInfo(positionKey, "confirmed")) != null; } catch { return null; } };
  const send = (tx, rebuild) => sendAndConfirmWithRetry(conn, tx, [wallet, nft], "deploy:dlmmPro", undefined, { rebuild });
  say(`opening a DLMM Pro range ${steps} steps of 1 % deep (tick spacing ${first.tick_spacing}) with ◎${amountY}, position ${position}${shapeNote ? `; ${shapeNote}` : ""}`);

  let sent, built, late = null;
  try {
    ({ sent, built } = await runProOpen({ state: readState, first, build, send, exists, log: say }));
  } catch (error) {
    log("deploy_error", `[DLMM_PRO] ${pair}: ${error.message}`);
    const priceMoved = error.code === "price_moved" || customErrorOf(error) === PRICE_ERROR;
    const failed = { success: false, ...(priceMoved ? { price_tolerance_refused: true } : {}), error: priceMoved ? `Deploy refused by the price tolerance: the pool's price moved too far while the deploy was being built and sent (deploySlippagePct=${slippagePct})` : error.message };
    if (error.unsent) { forgetOwnOpen(position); return failed; }
    // A reported failure is not a failure: the position account and the signatures decide.
    const until = Date.now() + PRO_SETTLE_MS, o = error.open;
    const facts = { signatures: o.signatures, complete: o.complete, last_valid_block_height: o.last_valid_block_height };
    const r = await settleTx({ conn, ...settleArgs(facts), neverSent: o.never_sent, ...(o.never_sent ? { rounds: 2 } : {}), account: positionKey, left: () => until - Date.now(), stopping: isDraining, sleep });
    // never_sent: no transaction left the bot, so nothing can show up later, whatever could be read.
    if (r.outcome !== "landed" && (o.never_sent || r.outcome === "failed" || r.definitive)) { forgetOwnOpen(position); return failed; }
    if (r.outcome === "expired") { ownOpenUnknown(position, { ...facts, blocks: false, recheck_at: Date.now() + PRO_RECHECK_MS }); return failed; }
    if (r.outcome !== "landed") {
      ownOpenUnknown(position, { ...facts, height_bound: r.height_bound, told: true });
      requestPositionDiscovery("DLMM Pro deploy with an unknown outcome");
      tellPro({ position, pair, own: true, text: `The deploy of ◎${amountY} was not confirmed, and it is not known yet whether the position was opened. The bot keeps checking, also after a restart. If it was opened, the bot tracks it as its own; until that is clear it deploys nothing into this token.` });
      return { ...failed, error: `${failed.error} — it is not known yet whether the position was opened (${r.why}); the bot keeps checking, also after a restart, and tracks it if it was` };
    }
    say(`the position exists although its send failed (${error.message}) — tracked as usual`);
    const signature = r.signature ?? o.signatures.at(-1) ?? null;
    built = o.built;
    late = error.message;
    sent = { txHash: signature, fee: signature ? await fetchTxFeeLamports(conn, signature, { attempts: 2 }) : 5000, slot: r.slot };
  }

  // What is really on chain: a repeat may have been built for another price than the one that landed.
  let item = null;
  for (let n = 0; n < 2 && !item; n++) {
    if (n) await sleep(1000);
    const read = await withDeadline(readProPositions({ rpc: conn, positions: [{ position, pool: pool_address }], owner }), 5_000).catch(() => null);
    const got = read?.get(position);
    if (got && !got.error) { item = got; judgeProReading(position, item, read.slot); }
  }
  if (!item) {
    // Reads of a node behind the deploy must not count as "gone".
    const slot = sent.slot ?? await conn.getSignatureStatuses([sent.txHash]).then((x) => x?.value?.[0]?.slot, () => null);
    if (slot > 0) judgeProReading(position, {}, slot);
  }
  const range = item ? { lower_tick: item.ranges[0].lower_tick, upper_tick: item.ranges[0].upper_tick } : built;
  const price = item?.price ?? first.price;
  const row = rowFor({ lower_tick: range.lower_tick, upper_tick: range.upper_tick, sqrt_price: item?.sqrt_price ?? first.sqrt_price, side: item?.side });
  // Rent of the position comes back on close; the rent of a tick array this deploy created does not.
  const gas = sent.fee / 1e9 + built.new_tick_arrays * TICK_ARRAY_RENT_SOL;
  log("deploy", `SUCCESS — 1 tx: ${sent.txHash} | gas: ${gas.toFixed(6)} SOL${built.new_tick_arrays ? ` (${built.new_tick_arrays} new tick array(s) included)` : ""}`);

  markPositionsMutated();
  invalidatePositionPnlCache(position, { poolAddress: pool_address, signatures: [sent.txHash].filter(Boolean) });
  if (signals) getAndClearStagedSignals(pool_address, baseMint);
  trackPosition({ ...row, gas_cost_sol: gas });
  await dropOwnOpenOnceStored(position);
  requestPositionDiscovery("local deploy");

  const [min, max] = [priceOf(range.lower_tick), priceOf(range.upper_tick)];
  const coverage = { downside_pct: (1 - min / price) * 100, upside_pct: Math.max(0, (max / price - 1) * 100), width_pct: (max / min - 1) * 100, active_price: price };
  appendDecision({
    type: "deploy", actor: "SCREENER", pool: pool_address, pool_name: args.pool_name, position,
    intel_score: signals?.intel_total != null ? { total: signals.intel_total, safety: signals.intel_safety, yield: signals.intel_yield, momentum: signals.intel_momentum, trust: signals.intel_trust } : null,
    summary: `Deployed ${amountY} SOL on DLMM Pro, one even range`,
    reason: `Range ${min.toPrecision(4)} → ${max.toPrecision(4)} SOL under a price of ${price.toPrecision(4)}${shapeNote ? `; ${shapeNote}` : ""}`,
    risks: [vol != null ? `volatility ${vol}` : null, args.fee_tvl_ratio != null ? `fee/TVL ${args.fee_tvl_ratio}%` : null].filter(Boolean),
    metrics: { amount_sol: amountY, strategy: "spot", active_bin: row.active_bin, min_bin: row.bin_range.min, max_bin: row.bin_range.max, downside_pct: args.downside_pct ?? null, upside_pct: null, gas_cost_sol: gas },
  });
  return {
    success: true, venue: DLMM_PRO, position, nft_mint: nftMint, pool: pool_address, pool_name: args.pool_name,
    bin_range: { min: row.bin_range.min, max: row.bin_range.max, active: row.active_bin }, price_range: { min, max }, range_coverage: coverage,
    bin_step: 100, tick_spacing: first.tick_spacing, base_fee: first.base_fee_pct, strategy: "spot", amount_x: 0, amount_y: amountY,
    note: `DLMM Pro: bins are 1 % price steps${shapeNote ? `; ${shapeNote}` : ""}`,
    ...(runupStamp?.runup_entry ? { runup_entry: runupStamp.runup_entry } : {}),
    ...(late ? { recovered_after_error: true, error_reported: late } : {}),
    ...wideOf(range.lower_tick, item?.sqrt_price ?? first.sqrt_price),
    txs: [sent.txHash].filter(Boolean), gas_cost_sol: gas,
  };
}

const settleArgs = (rec) => ({ signatures: rec.signatures ?? [], complete: rec.complete === true, lastValidBlockHeight: rec.last_valid_block_height ?? null, heightBound: rec.height_bound ?? null });

/** The record goes only after the row is stored: a kill in between must leave one of the two. */
async function dropOwnOpenOnceStored(position) {
  try { await withDeadline(flushState(), 5_000); } catch { return; } // settlePendingProOpens removes it
  forgetOwnOpen(position);
}

function tellOwnOpensProblem() {
  const problem = newOwnOpensProblem();
  if (problem) tellPro({ text: `${problem}. It lists the DLMM Pro deploys that are not settled, so the bot opens no new DLMM Pro position until the file in its data folder is repaired or deleted (no restart needed). DLMM deploys go on. A position such a deploy opened would be adopted as yours.` });
}

let _settlingProOpens = null;
/**
 * DLMM Pro opens an earlier send or a killed process left unsettled: at the start and at the top of every
 * management cycle (index.js). Landed → tracked as the bot's own; provably not → forgotten, deploys into the
 * token go on. → null when there is nothing to settle, else a promise that never rejects.
 */
export function settlePendingProOpens({ budgetMs = 15_000 } = {}) {
  if (!proManaged(config.management) || process.env.DRY_RUN === "true") return null;
  if (ownOpensProblem()) { tellOwnOpensProblem(); return null; }
  if (!orphanOwnOpens().length) return null;
  _settlingProOpens ??= settleProOpens(Date.now() + budgetMs).catch((e) => log("deploy_warn", `[DLMM_PRO] settling an open failed: ${e.message}`)).finally(() => { _settlingProOpens = null; });
  return _settlingProOpens;
}
async function settleProOpens(until) {
  const open = orphanOwnOpens();
  await ensureStateInitialized();
  const conn = getConnection(), owner = getWallet().publicKey.toString();
  for (const { position } of [...open].sort((a, b) => (a.looked_at ?? 0) - (b.looked_at ?? 0))) {
    if (until - Date.now() <= 0 || isDraining()) return;
    const rec = ownOpenOf(position);
    if (!rec) continue;
    if (getTrackedPosition(position)) { await dropOwnOpenOnceStored(position); continue; } // adopted from the wallet listing, or booked right before a kill
    const pair = rec.row.pool_name || rec.pool.slice(0, 8);
    const r = await settleTx({ conn, ...settleArgs(rec), account: new PublicKey(position), rounds: 4, left: () => until - Date.now(), stopping: isDraining, sleep });
    if (r.outcome === "landed") {
      const read = await withDeadline(readProPositions({ rpc: conn, positions: [{ position, pool: rec.pool }], owner }), 5_000).catch(() => null);
      const item = read?.get(position);
      const flat = item && !item.error ? proFlatItem(item) : null;
      if (!getTrackedPosition(position)) { // nothing is awaited from here to the write
        judgeProReading(position, flat ? item : {}, flat ? read.slot : r.slot);
        markPositionsMutated();
        trackOwnOpen(rec, flat ? { lower_bin: flat.lower, upper_bin: flat.upper, active_bin: flat.active, price_lower: flat.priceLower, price_upper: flat.priceUpper } : {});
        log("deploy", `[DLMM_PRO] ${pair}: the deploy of ◎${rec.row.amount_sol} landed after all — ${position} is tracked as the bot's own`);
        tellPro({ position, pair, own: true, text: `The deploy of ◎${rec.row.amount_sol} that was not confirmed did open the position. It is tracked as the bot's own.` });
      }
      await dropOwnOpenOnceStored(position);
    } else if (r.outcome === "failed" || r.definitive || (r.outcome === "expired" && Date.now() >= rec.recheck_at)) {
      forgetOwnOpen(position);
      log("deploy", `[DLMM_PRO] ${pair}: the deploy of ◎${rec.row.amount_sol} did not open a position (${position})`);
      if (rec.told) tellPro({ position, pair, own: true, text: `The deploy of ◎${rec.row.amount_sol} did not open a position. Deploys into this token are possible again.` });
    } else updateOwnOpen(position, { looked_at: Date.now(), height_bound: r.height_bound, ...(r.outcome === "expired" && !rec.recheck_at ? { recheck_at: Date.now() + PRO_RECHECK_MS } : {}) });
  }
}

let _positionsCache = null;
let _positionsCacheAt = 0;
// L2 follow-up (2026-12-01): a mutation (deploy, close, claim, rebalance, straddle stage)
// zeroes the cache stamp AND bumps this counter. A read that STARTED before a mutation but is
// delivered after it still populates the cache under a fresh stamp (unchanged: the default
// callers and the close paths that read `_positionsCache` behave exactly as before), but it is
// remembered as not current (`_positionsCacheSeq` ≠ `_positionsMutationSeq`), and only a
// `maxAgeMs` caller (the opportunity poller's slot pre-check) refuses such a cache.
let _positionsMutationSeq = 0;
let _positionsMutatedAt = 0;
let _positionsCacheSeq = -1;
// Read result → the mutation counter at the moment that read started (results are shared
// between callers; restrictPositionResultToTracked builds a new object, so look up the raw one).
const _readStartSeq = new WeakMap();

/** The last position result as it is, or null: no read, no freshness rule (its `snapshot_at` says how old). Do not mutate. */
export const peekPositionsResult = () => _positionsCache;

/** Zero the position-cache stamp after an on-chain mutation (see _positionsMutationSeq). */
function markPositionsMutated() {
  _positionsCacheAt = 0;
  _positionsMutationSeq++;
  _positionsMutatedAt = Date.now();
}
// Shared position-read broker. `known` reads are the fast-poll/management path;
// `discovery` reads include the owner scan. A discovery request arriving while a
// known read is active is queued behind it, while a known caller arriving during
// discovery receives the already-running discovery result filtered back to the
// tracked set — unless that result is a reused one (a scan that found no change answers with
// its last rebuild, up to five minutes old): then the known caller reads for itself. This
// prevents duplicate account/API reads without allowing an untracked wallet position, or a
// stale valuation, to enter the fast exit path. Rules and tests: position-read-coordinator.js.
const _positionReads = createPositionReadCoordinator();
/** Efficiency review Q1: wait ≤ maxMs until no position read is in flight ({ idle }). */
export function waitForPositionReadsIdle(maxMs = 5_000) { return _positionReads.waitIdle({ maxMs }); }

let _positionDiscoveryTrigger = null;

/** Register the scheduler hook used to scan immediately after a confirmed mutation. */
export function setPositionDiscoveryTrigger(fn) {
  _positionDiscoveryTrigger = typeof fn === "function" ? fn : null;
}

/** Request a coalesced owner discovery without coupling this module to index.js. */
export function requestPositionDiscovery(reason = "on-chain mutation") {
  try {
    _positionDiscoveryTrigger?.(reason);
  } catch (error) {
    log("positions_warn", `Immediate position discovery request failed (${reason}): ${error.message}`);
  }
}

function restrictPositionResultToTracked(result) {
  const tracked = new Set(getTrackedPositions(true).map((position) => position.position));
  const positions = (result?.positions || []).filter((position) => tracked.has(position.position));
  // C4: the read's slot fields are non-enumerable (the spread drops them): carry them over so a
  // known caller sharing a rebuilt discovery read still has its slot for the poller gate.
  return stampReadStart(attachSlotFields({
    ...result,
    total_positions: positions.length,
    positions,
  }, result), result?.read_started_at);
}
/** exitRulesAlwaysOn: when the read began, NON-enumerable like the slot fields (nothing serialised carries it). */
function stampReadStart(result, at) {
  if (at != null && result && typeof result === "object") Object.defineProperty(result, "read_started_at", { value: at, enumerable: false, configurable: true });
  return result;
}
/** Tests only (C4): the copy a known caller gets from a shared discovery read. */
export const restrictPositionResultToTrackedForTests = (result) => restrictPositionResultToTracked(result);

function persistLocalPositionResult(result, startSeq = null) {
  if (result?.error) return result;
  // Reads can overlap with exitRulesAlwaysOn: one that began earlier never replaces a newer one's rows.
  if (result?.read_started_at < _positionsCache?.read_started_at) return result;
  syncOpenPositions((result?.positions || []).map((position) => position.position));
  _positionsCache = result;
  _positionsCacheAt = Date.now();
  // A read with an unknown start, or one that started before the latest mutation, is never
  // "current" for a maxAgeMs caller. Nothing else reads this.
  _positionsCacheSeq = Number.isInteger(startSeq) ? startSeq : -1;
  return result;
}

function localPositionCacheDecision({ force = false, maxAgeMs = null } = {}) {
  return positionCacheDecision({
    force, maxAgeMs, hasCache: !!_positionsCache, cacheAt: _positionsCacheAt, now: Date.now(),
    ttlMs: POSITIONS_CACHE_TTL, cacheHasError: !!_positionsCache?.error,
    cacheCurrent: _positionsCacheSeq === _positionsMutationSeq,
  });
}

/** Test/diagnostic view of the cache bookkeeping (L2 follow-up). */
/** No transaction of the bot has changed a position since the cached read began. */
export const positionsCacheCurrent = () => !!_positionsCache && _positionsCacheSeq === _positionsMutationSeq;
export function _positionCacheStateForTesting() {
  return { cacheAt: _positionsCacheAt, mutationSeq: _positionsMutationSeq, cacheSeq: _positionsCacheSeq, hasCache: !!_positionsCache };
}
/** Test hook: the persist step a delivered read performs (no RPC). */
export function _persistPositionResultForTesting(result, startSeq) { return persistLocalPositionResult(result, startSeq); }
/** Test hook: the bookkeeping a deploy / close / claim performs. */
export function _markPositionsMutatedForTesting() { markPositionsMutated(); }
/** Test hook: the cache decision getMyPositions makes for the local wallet (no RPC). */
export function _positionCacheDecisionForTesting(opts) { return localPositionCacheDecision(opts); }
const LPAGENT_API = "https://api.lpagent.io/open-api/v1";

async function fetchLpAgentOpenPositions(walletAddress) {
  if (!process.env.LPAGENT_API_KEY) return {};

  const url = `${LPAGENT_API}/lp-positions/opening?owner=${walletAddress}`;
  try {
    const res = await fetch(url, {
      headers: {
        "x-api-key": process.env.LPAGENT_API_KEY,
      },
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      log("lpagent_api", `HTTP ${res.status} for owner ${walletAddress.slice(0, 8)}: ${body.slice(0, 160)}`);
      return {};
    }
    const data = await res.json();
    const positions = data?.data || [];
    const byAddress = {};
    for (const p of positions) {
      const addr = p.position || p.id || p.tokenId;
      if (addr) byAddress[addr] = p;
    }
    return byAddress;
  } catch (e) {
    log("lpagent_api", `Fetch error for owner ${walletAddress.slice(0, 8)}: ${e.message}`);
    return {};
  }
}

// ─── Get Position PnL (Meteora API) ─────────────────────────────
export async function getPositionPnl({ pool_address, position_address }) {
  await ensureStateInitialized();
  pool_address = normalizeMint(pool_address);
  position_address = normalizeMint(position_address);
  const walletAddress = getWallet().publicKey.toString();
  // Prefer the public-infra path (RPC + Jupiter + Meteora deposits) used by getMyPositions.
  if (config.pnl.source === "rpc") {
    try {
      const payload = await getMyPositions({ force: true, silent: true });
      const p = payload?.positions?.find((position) => position.position === position_address);
      if (p) {
        return {
          pnl_usd: p.pnl_usd,
          pnl_pct: p.pnl_pct,
          pnl_sol_rule: p.pnl_sol_rule ?? null,
          current_value_usd: p.total_value_usd,
          unclaimed_fee_usd: p.unclaimed_fees_usd,
          all_time_fees_usd: p.collected_fees_usd,
          fee_per_tvl_24h: p.fee_per_tvl_24h,
          in_range: p.in_range,
          lower_bin: p.lower_bin,
          upper_bin: p.upper_bin,
          active_bin: p.active_bin,
          age_minutes: p.age_minutes,
        };
      }
    } catch (error) {
      log("pnl_warn", `RPC PnL lookup failed; falling back to direct Meteora PnL path: ${error.message}`);
    }
  }
  if (isProPosition(getTrackedPosition(position_address))) return { error: "The DLMM Pro position cannot be read right now" };
  try {
    const byAddress = await fetchDlmmPnlForPool(pool_address, walletAddress);
    const p = byAddress[position_address];
    if (!p) return { error: "Position not found in PnL API" };

    const solMode = config.management.solMode;
    const unclaimedValue = solMode
      ? safeNum(p.unrealizedPnl?.unclaimedFeeTokenX?.amountSol) + safeNum(p.unrealizedPnl?.unclaimedFeeTokenY?.amountSol)
      : safeNum(p.unrealizedPnl?.unclaimedFeeTokenX?.usd) + safeNum(p.unrealizedPnl?.unclaimedFeeTokenY?.usd);
    const currentValue = solMode
      ? safeNum(p.unrealizedPnl?.balancesSol)
      : safeNum(p.unrealizedPnl?.balances);
    // pnl_pct is the rule basis: always SOL, whatever solMode displays — and measured
    // on the capital for a straddled position (pnlPctBasisSol in tools/pnl.js).
    const trackedPos = getTrackedPosition(position_address);
    const depSol = safeNum(p.allTimeDeposits?.total?.sol);
    const reportedPnlPct = rescalePctToCapital(maybeNum(p.pnlSolPctChange), trackedPos, depSol);
    const derivedPnlPct = rescalePctToCapital(deriveOpenPnlPct(p, true), trackedPos, depSol);
    const rulePct = roundNum(reportedPnlPct ?? derivedPnlPct ?? 0, 2);
    const ruleBaseSol = pnlPctBasisSol(trackedPos, depSol);
    return {
      pnl_usd:           roundNum(solMode ? p.pnlSol : p.pnlUsd, 4),
      pnl_pct:           rulePct,
      // SOL PnL on the same basis as pnl_pct (rulePct × the percent basis) — see tools/pnl.js.
      pnl_sol_rule:      ruleBaseSol > 0 && (reportedPnlPct ?? derivedPnlPct) != null ? roundNum((rulePct * ruleBaseSol) / 100, 6) : null,
      pnl_basis:         "sol",
      current_value_usd: roundNum(currentValue, 4),
      unclaimed_fee_usd: roundNum(unclaimedValue, 4),
      all_time_fees_usd: roundNum(solMode ? p.allTimeFees?.total?.sol : p.allTimeFees?.total?.usd, 4),
      fee_per_tvl_24h:   parseFeePerTvl24h(p.feePerTvl24h), // missing → null, never 0
      in_range:    !p.isOutOfRange,
      lower_bin:   p.lowerBinId      ?? null,
      upper_bin:   p.upperBinId      ?? null,
      active_bin:  p.poolActiveBinId ?? null,
      age_minutes: p.createdAt ? Math.floor((Date.now() - p.createdAt * 1000) / 60000) : null,
    };
  } catch (error) {
    log("pnl_error", error.message);
    return { error: error.message };
  }
}

function safeNum(value) {
  const n = parseFloat(value ?? 0);
  return Number.isFinite(n) ? n : 0;
}

function maybeNum(value) {
  if (value == null || value === "") return null;
  const n = parseFloat(value);
  return Number.isFinite(n) ? n : null;
}

function roundNum(value, decimals = 4) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  const factor = 10 ** decimals;
  return Math.round(n * factor) / factor;
}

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
];

function resolvePerformanceSignalSnapshot({ poolAddress, baseMint, tracked }) {
  const staged = config.darwin?.enabled
    ? getAndClearStagedSignals(poolAddress, baseMint)
    : null;
  const snapshot = {
    ...(staged || {}),
    ...(tracked?.signal_snapshot || {}),
  };

  if (baseMint && snapshot.base_mint == null) snapshot.base_mint = baseMint;
  for (const field of PERFORMANCE_SIGNAL_FIELDS) {
    if (snapshot[field] == null && tracked?.[field] != null) {
      snapshot[field] = tracked[field];
    }
  }

  return Object.values(snapshot).some((value) => value != null) ? snapshot : null;
}

function getClosedPnlValue(posEntry, solMode = false) {
  return solMode
    ? maybeNum(posEntry?.pnlSol) ?? maybeNum(posEntry?.pnl?.valueNative) ?? 0
    : maybeNum(posEntry?.pnlUsd) ?? maybeNum(posEntry?.pnl?.value) ?? 0;
}

function getClosedPnlPct(posEntry, solMode = false) {
  const reported = solMode
    ? maybeNum(posEntry?.pnlSolPctChange) ?? maybeNum(posEntry?.pnl?.percentNative)
    : maybeNum(posEntry?.pnlPctChange) ?? maybeNum(posEntry?.pnl?.percent);
  if (reported != null) return reported;

  const pnl = getClosedPnlValue(posEntry, solMode);
  const deposit = solMode
    ? maybeNum(posEntry?.allTimeDeposits?.total?.sol)
    : maybeNum(posEntry?.allTimeDeposits?.total?.usd);
  return deposit && deposit > 0 ? (pnl / deposit) * 100 : 0;
}

/**
 * A re-ranged (straddled or UI-rebalanced) position's closed record measured on its capital instead of Meteora's
 * gross deposits (pnlPctBasisSol): percents rescaled, deposits set to the capital and
 * withdrawals to capital + pnl − fees so final + fees − initial still equals the pnl.
 * Records of any other position are returned unchanged.
 */
/**
 * Add the position's own-flow basis offset (state.settlePendingFlow) to a closed record:
 * Meteora's closed pnl counts a straddle's base deposit at the price when it landed, our
 * cost was the SOL paid for it. Deposits (the capital) are left as they are. Pure.
 */
/**
 * Would the straddle's base-side buy clear the impact cap? Read-only (one quote), run before
 * stage A. Fail-closed: no quote or an unusable price refuses. `getQuote(amountSol)` returns
 * the swap quote ({ out_amount } raw, or { error }).
 */
export async function straddleBuyPreCheck({ swapSol, solPerBase, decX, maxImpactPct, getQuote }) {
  const amt = Number(swapSol);
  if (!(amt >= 0.05)) return { ok: false, reason: `only ◎${(Number.isFinite(amt) ? amt : 0).toFixed(4)} to split — too small` };
  if (!(Number(solPerBase) > 0)) return { ok: false, reason: "no active-bin price for the impact check" };
  const quote = await Promise.resolve().then(() => getQuote(amt)).catch((e) => ({ error: e?.message || String(e) }));
  const outBase = quote?.out_amount != null ? Number(quote.out_amount) / Math.pow(10, Number(decX) || 0) : null;
  const expectedBase = amt / Number(solPerBase);
  const impactPct = outBase != null && Number.isFinite(outBase) && expectedBase > 0 ? (1 - outBase / expectedBase) * 100 : null;
  if (impactPct == null || impactPct > Number(maxImpactPct)) return { ok: false, impactPct, reason: buyImpactAbortReason(impactPct, maxImpactPct, quote) };
  return { ok: true, impactPct };
}

/**
 * Reason for refusing the straddle's base-side buy. "(no quote)" / the quote's error only when
 * the impact could not be computed — a quoted impact over the cap used to carry "(no quote)" too
 * (HIGH-SOL 2026-11-05 19:22: "buy impact 3.63% vs cap 3% (no quote)" on a real quote).
 */
export function buyImpactAbortReason(impactPct, maxImpactPct, quote) {
  if (impactPct == null) return `buy impact unknown (${quote?.error || "no quote"})`;
  return `buy impact ${Number(impactPct).toFixed(2)}% vs cap ${maxImpactPct}%`;
}

// Has Meteora's closed record caught up with the fees? It indexes the withdrawal first and the
// fee claims seconds later, so a record read right after the close can be missing the fees.
// Expected fees = what our claim ledger holds + what was still unclaimed just before the close.
// Settled when the record shows at least 90 % of that (or there was nothing to expect).
// `minShare` is relaxed on the last attempt (0.7): our ledger values base-token fees at the
// claim-time price, which can sit a little above Meteora's, and a record must not be refused forever.
const WSOL_MINT = "So11111111111111111111111111111111111111112";
/**
 * SOL per whole base token at a pool's active bin — (1 + binStep/1e4)^activeId scaled by
 * the decimals — for a SOL-quoted pool. null when anything is missing or the quote is not SOL.
 */
export function exitRefPriceSolPerBase({ activeId, binStep, decX, decY, quoteMint } = {}) {
  if (quoteMint !== WSOL_MINT) return null;
  const id = Number(activeId), step = Number(binStep), dx = Number(decX), dy = Number(decY);
  if (![id, step, dx, dy].every(Number.isFinite) || activeId == null || binStep == null || decX == null || decY == null || !(step > 0)) return null;
  const price = Math.pow(1 + step / 1e4, id) * Math.pow(10, dx - dy);
  return Number.isFinite(price) && price > 0 ? price : null;
}

/**
 * Whether closePosition may skip its standalone pre-close fee claim (Step 2 claims the
 * same fees in-transaction). Every close skips unless fastCloseSkipClaim is explicitly
 * false; manual closes and an explicit skip_claim always skip, as does a claim < 60 s ago.
 */
export function preCloseClaimDecision({ fastCloseSkipClaim = true, isManual = false, skipClaimArg = false, recentlyClaimed = false } = {}) {
  if (recentlyClaimed) return { skip: true, why: "fees already claimed under a minute ago" };
  if (isManual || skipClaimArg) return { skip: true, why: "manual close fast path (Step 2 claims in-transaction)" };
  if (fastCloseSkipClaim !== false) return { skip: true, why: "fastCloseSkipClaim (Step 2 claims in-transaction)" };
  return { skip: false, why: "fastCloseSkipClaim=false" };
}

export function closedRecordFeesSettled(posEntry, { ledgerFeesSol = 0, unclaimedSol = 0, minShare = 0.9 } = {}) {
  const n = (v) => (v != null && Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0);
  const apiFeesSol = n(posEntry?.allTimeFees?.total?.sol);
  const expectedSol = n(ledgerFeesSol) + n(unclaimedSol);
  return { settled: expectedSol <= 0.001 || apiFeesSol >= expectedSol * minShare - 0.0005, apiFeesSol, expectedSol };
}

// Minutes out of range over the position's life: every finished spell (state.total_oor_minutes)
// plus the spell still open at the close.
export function totalOorMinutes(tracked, openSpellMinutes = 0) {
  const past = Number(tracked?.total_oor_minutes);
  const open = Number(openSpellMinutes);
  return Math.floor((Number.isFinite(past) && past > 0 ? past : 0) + (Number.isFinite(open) && open > 0 ? open : 0));
}

// A position's unclaimed swap fees in SOL (SOL-quoted pool): feeY is SOL, feeX is base.
export function unclaimedFeesSolOf(positionData, decX, solPerBase) {
  const raw = (v) => { const n = Number(v?.toString?.() ?? v ?? 0); return Number.isFinite(n) && n > 0 ? n : 0; };
  const y = raw(positionData?.feeY ?? positionData?.feeYExcludeTransferFee) / 1e9;
  const x = raw(positionData?.feeX ?? positionData?.feeXExcludeTransferFee) / Math.pow(10, Number(decX) || 0);
  return y + (Number(solPerBase) > 0 ? x * Number(solPerBase) : 0);
}

// Principal a RebalanceLiquidity moved out of the account: the SDK's net out minus the
// fees it claimed on the way (never below/above zero in the wrong direction by the fees).
export function principalOutSol(netOutSol, claimedFeesSol) {
  const out = Number(netOutSol);
  const fees = Number(claimedFeesSol);
  if (!Number.isFinite(out)) return out;
  return out - (Number.isFinite(fees) && fees > 0 ? fees : 0);
}

// Record fields for a close scored from the pre-close cache (closed API not settled yet).
// Under solMode the legacy fields (pnl / fees / initial / final "usd") must carry SOL, and the
// explicit dual fields are filled so the record reads the same as a closed-API one.
// Returns null when there is nothing to convert (not solMode, or no capital on record).
export function cacheFallbackRecordFields({ solMode, cachedPos, pnlSol, pnlTrueUsd, feesUsdTrue, initialUsdTrue, capitalSol }) {
  const cap = Number(capitalSol);
  if (!solMode || !(cap > 0)) return null;
  const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  // solMode cache fields collected_fees_usd / unclaimed_fees_usd carry SOL.
  let feesSol = n(cachedPos?.collected_fees_usd) + n(cachedPos?.unclaimed_fees_usd);
  const impliedPx = n(pnlSol) !== 0 && n(pnlTrueUsd) / n(pnlSol) > 0 ? n(pnlTrueUsd) / n(pnlSol) : 0;
  if (!(feesSol > 0) && n(feesUsdTrue) > 0 && impliedPx > 0) feesSol = n(feesUsdTrue) / impliedPx;
  return {
    pnlUsd: n(pnlSol),
    feesUsd: feesSol,
    initialUsd: cap,
    finalValueUsd: Math.max(0, cap + n(pnlSol) - feesSol),
    depSolTrue: cap,
    depUsdTrue: n(initialUsdTrue),
    feesSolTrue: feesSol,
    feesUsdTrue: n(feesUsdTrue),
  };
}

/**
 * Rebase the figures a close is booked from to the span the bot managed (plan #15), for
 * both scoring sources of closePosition. `v` holds the close's working values; the
 * lifetime deposits default to v.depSolTrue / v.depUsdTrue (closed API: Meteora's
 * allTimeDeposits) and are passed explicitly for the cache fallback, where depSolTrue
 * is already the capital. Pure; null when the position has no adoption basis.
 */
export function rebaseCloseToAdoption(tracked, v, { solMode = false, solPriceUsd = 0, lifetimeDepositsSol = null, lifetimeDepositsUsd = null } = {}) {
  const adj = applyAdoptionBasis(tracked, {
    pnl_sol: v.pnlSol, pnl_usd_true: v.pnlTrueUsd, fees_sol_true: v.feesSolTrue, fees_usd_true: v.feesUsdTrue,
    deposit_sol_true: lifetimeDepositsSol ?? v.depSolTrue, deposit_usd_true: lifetimeDepositsUsd ?? v.depUsdTrue,
    sol_price_usd: solPriceUsd,
  });
  if (!adj) return null;
  const out = {
    ...v,
    adj,
    adoptionLifetime: adj.lifetime,
    pnlSol: adj.pnl_sol,
    pnlTrueUsd: adj.pnl_usd_true,
    pnlPct: adj.pnl_pct,
    feesSolTrue: adj.fees_sol_true,
    feesUsdTrue: adj.fees_usd_true,
    // The USD deposit follows the SOL one (the dashboard's % is pnl_usd_true / deposit_usd_true).
    depUsdTrue: v.depSolTrue > 0 ? v.depUsdTrue * (adj.deposit_sol_true / v.depSolTrue) : v.depUsdTrue,
    depSolTrue: adj.deposit_sol_true,
  };
  if (solMode) {
    // Legacy solMode fields carry SOL: rebase them to the same span so
    // recordPerformance's pnl_usd = final + fees − initial agrees.
    out.pnlUsd = out.pnlSol;
    out.feesUsd = out.feesSolTrue;
    out.initialUsd = out.depSolTrue;
    out.finalValueUsd = Math.max(0, out.initialUsd + out.pnlSol - out.feesUsd);
  }
  return out;
}

/**
 * Was the pre-close cache valued on Meteora's LIFETIME figures? Both scan paths expose the
 * raw `lifetime_deposits_sol`; when it is 0 the valuation fell back to amount_sol as its
 * deposit basis (tools/pnl.js), i.e. it already covers the managed span only and removing
 * the pre-adoption pnl again would under-book the close by the whole capital.
 */
export function cacheValuationIsLifetime(cachedPos) {
  return Number(cachedPos?.lifetime_deposits_sol) > 0;
}

/**
 * Is the adoption basis nothing but the operator's initial deposit (no withdrawal and no fee
 * booked before adoption)? Such an account was created minutes before it was adopted; its
 * "pre-adoption pnl" is only the gap between the deposit and the first valuation, and the
 * lifetime figure is the wallet-true one (darwin-SOL DsLQcv 2026-10-06, basis 1 / 0 / 0,
 * capital 0.9791: lifetime +0.2914, wallet +0.254, rebased +0.3123). Pure.
 */
export function adoptionBasisIsFreshDeposit(basis) {
  if (!basis || !(Number(basis.deposits_sol) > 0)) return false;
  const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const EPS = 1e-6;
  return n(basis.withdrawals_sol) <= EPS && n(basis.fees_sol) <= EPS;
}

/**
 * Why closePosition does NOT rebase an adopted close (null = rebase it). Pure.
 *   cache_not_lifetime — cache fallback valued on the tracked capital already
 *   fresh_deposit_only — the basis is the operator's initial deposit only; since 2026-10-11 on
 *                        the closed-API source too (it was a cache-fallback rule)
 */
export function adoptionRebaseSkipReason(basis, { fromCache = false, cachedPos = null } = {}) {
  if (!basis) return null;
  if (fromCache && !cacheValuationIsLifetime(cachedPos)) return "cache_not_lifetime";
  if (adoptionBasisIsFreshDeposit(basis)) return "fresh_deposit_only";
  return null;
}

/**
 * Adoption rebase for a record recovered from the closed API (external reconciliation and
 * rebalance legs). Mutates `recovered` to the managed span and returns
 * { adoptionLifetime, rebaseSkipped, adj }. 2026-10-11: a basis that is only the operator's
 * initial deposit is not rebased on any path (see adoptionBasisIsFreshDeposit) — the record
 * keeps Meteora's lifetime figures and is stamped "fresh_deposit_only".
 */
export function rebaseRecoveredToAdoption(tracked, recovered, { solMode = false, solPriceUsd = 0 } = {}) {
  const none = { adoptionLifetime: null, rebaseSkipped: null, adj: null };
  if (!tracked?.adoption_basis || !recovered) return none;
  if (adoptionBasisIsFreshDeposit(tracked.adoption_basis)) return { ...none, rebaseSkipped: "fresh_deposit_only" };
  const adj = applyAdoptionBasis(tracked, {
    pnl_sol: recovered.pnl_sol, pnl_usd_true: recovered.pnl_usd_true,
    fees_sol_true: recovered.fees_sol_true, fees_usd_true: recovered.fees_usd_true,
    deposit_sol_true: recovered.initial_sol_true, deposit_usd_true: recovered.initial_usd_true,
    sol_price_usd: solPriceUsd,
  });
  if (!adj) return none;
  recovered.pnl_sol = adj.pnl_sol;
  recovered.pnl_usd_true = adj.pnl_usd_true;
  recovered.pnl_pct_sol = adj.pnl_pct;
  recovered.fees_sol_true = adj.fees_sol_true;
  recovered.fees_usd_true = adj.fees_usd_true;
  // The USD deposit follows the SOL one (the dashboard's % is pnl_usd_true / deposit_usd_true).
  if (recovered.initial_sol_true > 0) recovered.initial_usd_true *= adj.deposit_sol_true / recovered.initial_sol_true;
  recovered.initial_sol_true = adj.deposit_sol_true;
  if (solMode) {
    recovered.pnl_value = adj.pnl_sol;
    recovered.pnl_pct = adj.pnl_pct;
    recovered.fees_value = adj.fees_sol_true;
    recovered.initial_value = adj.deposit_sol_true;
    recovered.final_value = Math.max(0, adj.deposit_sol_true + adj.pnl_sol - adj.fees_sol_true);
  }
  return { adoptionLifetime: adj.lifetime, rebaseSkipped: null, adj };
}

// closeScoringStamp moved to perf-record.js (2026-11-05); re-exported for existing importers.
export { closeScoringStamp };

export function applyFlowBasisOffset(rec, tracked, solMode) {
  const off = Number(tracked?.flow_basis_offset_sol);
  if (!rec || !Number.isFinite(off) || off === 0) return rec;
  const offUsdRaw = Number(tracked?.flow_basis_offset_usd);
  const offUsd = Number.isFinite(offUsdRaw) ? offUsdRaw : 0;
  const out = { ...rec, flow_basis_offset_sol: off };
  out.pnl_sol = (Number(rec.pnl_sol) || 0) + off;
  out.pnl_usd_true = (Number(rec.pnl_usd_true) || 0) + offUsd;
  if (Number(rec.initial_sol_true) > 0) out.pnl_pct_sol = (Number(rec.pnl_pct_sol) || 0) + (off / rec.initial_sol_true) * 100;
  if (Number(rec.initial_usd_true) > 0) out.pnl_pct_usd = (Number(rec.pnl_pct_usd) || 0) + (offUsd / rec.initial_usd_true) * 100;
  out.final_sol_true = (Number(rec.final_sol_true) || 0) + off;
  out.final_usd_true = (Number(rec.final_usd_true) || 0) + offUsd;
  out.pnl_value = solMode ? out.pnl_sol : out.pnl_usd_true;
  out.pnl_pct = solMode ? out.pnl_pct_sol : out.pnl_pct_usd;
  out.final_value = solMode ? out.final_sol_true : out.final_usd_true;
  return out;
}

export function toStraddleCapitalBasis(rec, tracked, solMode) {
  return applyFlowBasisOffset(capitalBasisRecord(rec, tracked, solMode), tracked, solMode);
}
function capitalBasisRecord(rec, tracked, solMode) {
  const dep = Number(rec?.initial_sol_true);
  const base = pnlPctBasisSol(tracked, dep);
  if (!(base > 0) || !(dep > base)) return rec;
  const s = base / dep;
  const out = { ...rec, straddle_capital_basis: { capital_sol: base, meteora_deposits_sol: dep } };
  out.pnl_pct_sol = rec.pnl_pct_sol / s;
  out.pnl_pct_usd = rec.pnl_pct_usd / s;
  out.pnl_pct = solMode ? out.pnl_pct_sol : out.pnl_pct_usd;
  out.initial_sol_true = base;
  out.initial_usd_true = rec.initial_usd_true * s;
  out.final_sol_true = out.initial_sol_true + rec.pnl_sol - rec.fees_sol_true;
  out.final_usd_true = out.initial_usd_true + rec.pnl_usd_true - rec.fees_usd_true;
  out.initial_value = solMode ? out.initial_sol_true : out.initial_usd_true;
  out.final_value = solMode ? out.final_sol_true : out.final_usd_true;
  return out;
}

/** A Meteora timestamp (unix seconds or milliseconds) as ISO; null when missing or unreadable. */
export function meteoraTimeIso(value) {
  const n = value == null || value === "" ? NaN : Number(value);
  if (!(n > 0)) return null;
  const date = new Date(n > 1e11 ? n : n * 1000);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

/** Realized figures of one entry of Meteora's closed-positions answer, in the bot's fields. */
export function closedEntryFigures(entry, tracked) {
  const initialUsd = safeNum(entry.allTimeDeposits?.total?.usd);
  const initialSol = safeNum(entry.allTimeDeposits?.total?.sol);
  const finalUsd = safeNum(entry.allTimeWithdrawals?.total?.usd);
  const finalSol = safeNum(entry.allTimeWithdrawals?.total?.sol);
  const feesUsd = safeNum(entry.allTimeFees?.total?.usd);
  const feesSol = safeNum(entry.allTimeFees?.total?.sol);
  const solMode = !!config.management.solMode;
  const rec = {
    entry,
    pnl_usd_true: safeNum(entry.pnlUsd),
    pnl_sol: getClosedPnlValue(entry, true),
    pnl_pct_usd: getClosedPnlPct(entry, false),
    pnl_pct_sol: getClosedPnlPct(entry, true),
    initial_usd_true: initialUsd,
    initial_sol_true: initialSol,
    final_usd_true: finalUsd,
    final_sol_true: finalSol,
    fees_usd_true: feesUsd,
    fees_sol_true: feesSol,
    pnl_value: solMode ? getClosedPnlValue(entry, true) : safeNum(entry.pnlUsd),
    pnl_pct: solMode ? getClosedPnlPct(entry, true) : getClosedPnlPct(entry, false),
    initial_value: solMode ? initialSol : initialUsd,
    final_value: solMode ? finalSol : finalUsd,
    fees_value: solMode ? feesSol : feesUsd,
    closed_at: meteoraTimeIso(entry.closedAt),
  };
  return toStraddleCapitalBasis(rec, tracked, solMode);
}

/**
 * Fetch one settled closed-position record from Meteora. This is read-only and
 * intentionally separate from closePosition so reconciliation can recover a
 * close that happened in Meteora or another wallet UI without submitting a tx.
 */
export async function fetchClosedPositionPnl(position_address, {
  pool_address = null,
  wallet_address = null,
  retries = 1,
  retryDelayMs = 0,
} = {}) {
  if (!position_address) return null;
  const tracked = getTrackedPosition(position_address);
  const poolAddress = pool_address || tracked?.pool || null;
  let walletAddress = wallet_address;
  if (!walletAddress) {
    try { walletAddress = getWallet().publicKey.toString(); } catch { return null; }
  }
  if (!poolAddress || !walletAddress) return null;

  const attempts = Math.max(1, Number(retries) || 1);
  const url = `https://dlmm.datapi.meteora.ag/positions/${poolAddress}/pnl?user=${walletAddress}&status=closed&pageSize=100&page=1`;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const proEntry = isProPosition(tracked)
        ? await fetchProClosedRecord({ wallet: walletAddress, pool: poolAddress, position: position_address, timeoutMs: CLOSED_PNL_TIMEOUT_MS }) : undefined;
      if (proEntry) return closedEntryFigures(proEntry, tracked);
      const res = proEntry === null ? { ok: false } : await fetchWithDeadline(url, {}, { timeoutMs: CLOSED_PNL_TIMEOUT_MS, label: "Meteora closed pnl" });
      if (res.ok) {
        const data = await res.json();
        const entry = (data.positions || []).find((p) => p.positionAddress === position_address);
        if (entry) {
          return closedEntryFigures(entry, tracked);
        }
      }
    } catch (error) {
      if (attempt === attempts - 1) {
        log("close_warn", `Closed PnL reconciliation fetch failed for ${position_address.slice(0, 8)}: ${error.message}`);
      }
    }
    if (attempt < attempts - 1 && retryDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    }
  }
  return null;
}

/**
 * Reconcile an externally closed position into state + lessons. No transaction
 * is submitted. Returns recovered=false when Meteora has not settled the close
 * record yet, allowing the caller to retain a retryable pending marker.
 */
/**
 * Plan #15: perf record for a leg closed by rebalancePosition (the old account).
 * Same fields as an ordinary close; close_reason "rebalance: <reason>" so the
 * cooldown rules (which key on low-yield/OOR text) do not misfire, `rebalance_leg`
 * for cohort analytics. Adoption basis applies like any other close.
 */
async function recordRebalanceLegPerformance({ snapshot, position_address, pool_address, new_position_address, reason, gas_sol = 0 }) {
  if (getAllPerformance().some((p) => p.position === position_address)) return false;
  const recovered = await fetchClosedPositionPnl(position_address, { pool_address, retries: 6, retryDelayMs: 5000 });
  if (!recovered) {
    log("rebalance_warn", `[REBALANCE_LEG] closed API never settled for ${position_address.slice(0, 8)} — no perf record`);
    return false;
  }
  const { adoptionLifetime, rebaseSkipped: adoptionRebaseSkipped } = rebaseRecoveredToAdoption(snapshot, recovered, {
    solMode: !!config.management.solMode, solPriceUsd: getSolPriceUsd(),
  });
  if (adoptionRebaseSkipped) {
    log("close", `[ADOPTION_BASIS] ${position_address.slice(0, 8)} (rebalance leg): basis is the initial deposit only (◎${Number(snapshot.adoption_basis.deposits_sol).toFixed(4)}, no withdrawals or fees before adoption) — lifetime is the managed span, not rebased`);
  }
  const closedAt = recovered.closed_at || new Date().toISOString();
  const deployedAt = snapshot.deployed_at ? new Date(snapshot.deployed_at).getTime() : NaN;
  const closedAtMs = new Date(closedAt).getTime();
  const minutesHeld = Number.isFinite(deployedAt) && closedAtMs >= deployedAt ? Math.floor((closedAtMs - deployedAt) / 60000) : 0;
  const oorSince = snapshot.out_of_range_since ? new Date(snapshot.out_of_range_since).getTime() : NaN;
  const minutesOOR = Math.min(minutesHeld, totalOorMinutes(snapshot, Number.isFinite(oorSince) && closedAtMs >= oorSince ? (closedAtMs - oorSince) / 60000 : 0));
  await recordPerformance(rebalanceLegPerfRecord({
    snapshot, recovered, position_address, pool_address, new_position_address, reason, gas_sol,
    adoptionLifetime, adoptionRebaseSkipped, minutesHeld, minutesOOR, closedAt,
  }));
  log("rebalance", `[REBALANCE_LEG] perf record written for ${position_address.slice(0, 8)} → ${new_position_address.slice(0, 8)}: pnl ${Number(recovered.pnl_sol).toFixed(4)} SOL`);
  return true;
}

/**
 * The exit-market baseline the bot's own close reads before recordPerformance (same
 * pool-discovery request, same parse), read once for a reconciled external close. Never
 * throws; a failed / empty read changes nothing. Data capture only.
 */
async function captureReconcileExitBaseline(position_address, poolAddress, { fetchImpl = fetch, timeoutMs = 10_000 } = {}) {
  try {
    if (!poolAddress) return false;
    const url = `https://pool-discovery-api.datapi.meteora.ag/pools?page_size=1&filter_by=${encodeURIComponent(`pool_address=${poolAddress}`)}&timeframe=${encodeURIComponent(config.screening?.timeframe || "5m")}`;
    const body = await observeFetch(url, fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) })).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    const row = body?.data?.[0];
    const market = row && (!row.pool_address || row.pool_address === poolAddress) ? exitMarketFromPoolRow(row) : null;
    if (!market) {
      log("probe", `[EXIT_BASELINE] ${position_address.slice(0, 8)}: no pool row / mcap at reconcile — record left without a baseline`);
      return false;
    }
    const ok = recordExitBaseline(position_address, market, { source: "reconcile" });
    if (ok) log("probe", `[EXIT_BASELINE] ${position_address.slice(0, 8)}: external close baseline mcap ${market.exit_mcap} (source reconcile)`);
    return ok;
  } catch (e) {
    log("probe", `[EXIT_BASELINE] ${position_address.slice(0, 8)}: ${e.message} — record left without a baseline`);
    return false;
  } finally {
    clearExitBaselinePending(position_address);
  }
}
export { captureReconcileExitBaseline as _captureReconcileExitBaselineForTest };

export async function reconcileExternallyClosedPosition(position_address, {
  reason = "External close detected during on-chain reconciliation",
  retries = 2,
  retryDelayMs = 1500,
} = {}) {
  const tracked = getTrackedPosition(position_address);
  if (!tracked) return { recovered: false, reason: "position is not tracked" };

  const recovered = await fetchClosedPositionPnl(position_address, {
    pool_address: tracked.pool,
    retries,
    retryDelayMs,
  });
  if (!recovered) return { recovered: false, settled: false };

  // Plan #15: score adopted accounts from adoption onward (see applyAdoptionBasis).
  const lifetimePnlSol = Number(recovered.pnl_sol);
  const { adoptionLifetime, rebaseSkipped: adoptionRebaseSkipped, adj } = rebaseRecoveredToAdoption(tracked, recovered, {
    solMode: !!config.management.solMode, solPriceUsd: getSolPriceUsd(),
  });
  if (adj) {
    log("close", `[ADOPTION_BASIS] ${position_address.slice(0, 8)} (external close): lifetime pnl ${lifetimePnlSol.toFixed(4)} SOL → since-adoption ${adj.pnl_sol.toFixed(4)} SOL (${adj.pnl_pct.toFixed(2)}% of ◎${adj.deposit_sol_true.toFixed(3)})`);
  } else if (adoptionRebaseSkipped) {
    log("close", `[ADOPTION_BASIS] ${position_address.slice(0, 8)} (external close): basis is the initial deposit only (◎${Number(tracked.adoption_basis.deposits_sol).toFixed(4)}, no withdrawals or fees before adoption) — lifetime is the managed span, not rebased`);
  }

  const existing = getAllPerformance().some((p) => p.position === position_address);
  const closedAt = recovered.closed_at || new Date().toISOString();
  const deployedAt = tracked.deployed_at ? new Date(tracked.deployed_at).getTime() : NaN;
  const closedAtMs = new Date(closedAt).getTime();
  const minutesHeld = Number.isFinite(deployedAt) && Number.isFinite(closedAtMs) && closedAtMs >= deployedAt
    ? Math.floor((closedAtMs - deployedAt) / 60000)
    : 0;
  const oorSince = tracked.out_of_range_since ? new Date(tracked.out_of_range_since).getTime() : NaN;
  const minutesOOR = totalOorMinutes(tracked, Number.isFinite(oorSince) && Number.isFinite(closedAtMs) && closedAtMs >= oorSince
    ? (closedAtMs - oorSince) / 60000
    : 0);

  try {
    if (!existing) {
      // Marked before the record exists, so the post-close probe never sees it without a
      // baseline read in flight (exit-baseline.js).
      markExitBaselinePending(position_address);
      await recordPerformance(externalReconcilePerfRecord({
        tracked, recovered, position_address, reason, adoptionLifetime, adoptionRebaseSkipped,
        minutesHeld, minutesOOR, closedAt,
      }));
    }
  } catch (error) {
    clearExitBaselinePending(position_address);
    log("close_warn", `External close performance record failed for ${position_address.slice(0, 8)}: ${error.message}`);
    return { recovered: false, settled: true, performanceRecorded: false, error: error.message };
  }

  const performanceRecorded = getAllPerformance().some((p) => p.position === position_address);
  if (!performanceRecorded) {
    clearExitBaselinePending(position_address);
    return { recovered: false, settled: true, performanceRecorded: false };
  }
  // Post-close probe baseline (exit-baseline.js): one read-only pool read, fire-and-forget,
  // only for the record just written. A failure leaves the record as it is.
  if (!existing) void captureReconcileExitBaseline(position_address, tracked.pool);

  recordReconciledClose(position_address, {
    closedAt,
    exitPnlPct: recovered.pnl_pct,
    exitPnlValue: recovered.pnl_value,
    feesValue: recovered.fees_value,
    feesTrueUsd: recovered.fees_usd_true,
    feesSol: recovered.fees_sol_true,
    source: "meteora_closed_api_reconciliation",
    note: `${reason}; realized PnL recovered from Meteora closed-position data`,
  });
  return {
    recovered: true,
    settled: true,
    performanceRecorded: true,
    pnl_pct: recovered.pnl_pct,
    pnl_usd_true: recovered.pnl_usd_true,
    pnl_sol: recovered.pnl_sol,
    closed_at: closedAt,
  };
}

function deriveOpenPnlPct(binData, solMode = false) {
  if (!binData) return null;

  const deposit = solMode
    ? safeNum(binData.allTimeDeposits?.total?.sol)
    : safeNum(binData.allTimeDeposits?.total?.usd);
  if (deposit <= 0) return null;

  const balances = solMode
    ? safeNum(binData.unrealizedPnl?.balancesSol)
    : safeNum(binData.unrealizedPnl?.balances);
  const unclaimedFees = solMode
    ? safeNum(binData.unrealizedPnl?.unclaimedFeeTokenX?.amountSol) + safeNum(binData.unrealizedPnl?.unclaimedFeeTokenY?.amountSol)
    : safeNum(binData.unrealizedPnl?.unclaimedFeeTokenX?.usd) + safeNum(binData.unrealizedPnl?.unclaimedFeeTokenY?.usd);
  const withdrawals = solMode
    ? safeNum(binData.allTimeWithdrawals?.total?.sol)
    : safeNum(binData.allTimeWithdrawals?.total?.usd);
  const fees = solMode
    ? safeNum(binData.allTimeFees?.total?.sol)
    : safeNum(binData.allTimeFees?.total?.usd);

  const pnl = balances + unclaimedFees + withdrawals + fees - deposit;
  return (pnl / deposit) * 100;
}

function deriveLpAgentPnlPct(lpData, solMode = false) {
  if (!lpData) return null;
  const deposit = solMode ? safeNum(lpData.inputNative) : safeNum(lpData.inputValue);
  if (deposit <= 0) return null;

  const currentValue = solMode ? safeNum(lpData.valueNative) : safeNum(lpData.value);
  const unclaimedFees = solMode ? safeNum(lpData.unCollectedFeeNative) : safeNum(lpData.unCollectedFee);
  const pnl = currentValue + unclaimedFees - deposit;
  return (pnl / deposit) * 100;
}

// ─── Get My Positions ──────────────────────────────────────────
export async function getMyPositions({ force = false, silent = false, wallet_address = null, discovery = false, persist = true, maxAgeMs = null, independentAfterMs = null, proWaitMs = null } = {}) { // proWaitMs: how long DLMM Pro rows may hold this read back (null = as usual)
  await ensureStateInitialized();
  let walletOverride = null;
  try {
    walletOverride = wallet_address ? new PublicKey(wallet_address).toString() : null;
  } catch {
    return { wallet: wallet_address || null, total_positions: 0, positions: [], error: "Invalid wallet address" };
  }

  const useLocalWallet = !walletOverride;
  if (useLocalWallet && localPositionCacheDecision({ force, maxAgeMs }) === "cache") {
    return _positionsCache;
  }

  let walletAddress;
  try {
    walletAddress = walletOverride || getWallet().publicKey.toString();
  } catch {
    return { wallet: null, total_positions: 0, positions: [], error: "Wallet not configured" };
  }

  // The mutation counter at the read's START travels with its result (_readStartSeq), so a
  // read that straddles a mutation is not current for a maxAgeMs caller (L2 follow-up).
  const loadPositions = async (requestedDiscovery = discovery) => {
    const startSeq = _positionsMutationSeq;
    const startedAt = walletOps.enforced() ? Date.now() : null;
    const result = stampReadStart(await loadPositionsInner(requestedDiscovery), startedAt);
    if (result && typeof result === "object") _readStartSeq.set(result, startSeq);
    return result;
  };
  // DLMM Pro rows are read beside the DLMM ones and added to whichever result those give.
  const loadPositionsInner = async (requestedDiscovery = discovery) => {
    if (!useLocalWallet || !proManaged(config.management)) return loadDlmmPositions(requestedDiscovery);
    const pro = startProRead(walletAddress, { discovery: requestedDiscovery, mutatedAt: () => _positionsMutatedAt, endedAt: positionOperationEndedAt });
    const dlmm = await loadDlmmPositions(requestedDiscovery);
    return mergeProRows(dlmm, await pro.rows(proWaitMs));
  };
  const loadDlmmPositions = async (requestedDiscovery = discovery) => { try {
    // ── Primary path: public infra (on-chain RPC + Jupiter + Meteora deposits) ──
    // No LPAgent / agentmeridian dependency, so the poller runs aggressively on
    // fully public resources. Falls through to the Meteora-API path on any error.
    if (config.pnl.source === "rpc") {
      try {
        if (!silent) log("positions", `Computing PnL from RPC (${maskUrl(config.pnl.rpcUrl)})...`);
        return await computePositions(walletAddress, { discovery: requestedDiscovery });
      } catch (error) {
        log("positions_warn", `RPC PnL path failed; falling back to Meteora portfolio API: ${error.message}`);
      }
    }

    // ── Fallback path: Meteora portfolio + /pnl APIs (no LPAgent) ──
    if (!silent) log("positions", "Fetching portfolio via Meteora portfolio API...");
    const portfolioUrl = `https://dlmm.datapi.meteora.ag/portfolio/open?user=${walletAddress}`;
    const res = await fetchWithDeadline(portfolioUrl, {}, { timeoutMs: PORTFOLIO_TIMEOUT_MS, label: "Meteora portfolio" });
    if (!res.ok) throw new Error(`Portfolio API ${res.status}: ${await res.text().catch(() => "")}`);
    const portfolio = await res.json();

    const pools = portfolio.pools || [];
    log("positions", `Found ${pools.length} pool(s) with open positions`);

    // Fetch bin data (lowerBinId, upperBinId, poolActiveBinId) for all pools in parallel
    // Needed for rules 3 & 4 (active_bin vs upper_bin comparison)
    const binDataByPool = {};
    const pnlMaps = await Promise.all(pools.map(pool => fetchDlmmPnlForPool(pool.poolAddress, walletAddress)));
    pools.forEach((pool, i) => { binDataByPool[pool.poolAddress] = pnlMaps[i]; });
    const lpAgentByPosition = {}; // LPAgent removed — Meteora binData only

    const positions = [];
    for (const pool of pools) {
      for (const positionAddress of (pool.listPositions || [])) {
        const tracked = getTrackedPosition(positionAddress);
        const isOOR = pool.outOfRange || pool.positionsOutOfRange?.includes(positionAddress);
        const assetProfile = tracked?.asset_profile || {};
        const tokenXMint = pool.tokenXMint?.toString?.()
          || pool.token_x_mint
          || pool.token_x?.address
          || assetProfile.token_x_mint
          || null;
        const tokenYMint = pool.tokenYMint?.toString?.()
          || pool.token_y_mint
          || pool.token_y?.address
          || assetProfile.token_y_mint
          || null;
        const tokenXSymbol = pool.tokenX || pool.token_x?.symbol || assetProfile.token_x_symbol || null;
        const tokenYSymbol = pool.tokenY || pool.token_y?.symbol || assetProfile.token_y_symbol || null;
        const fallbackPair = `${tokenXSymbol || getCachedSymbol(tokenXMint) || (tokenXMint ? `${String(tokenXMint).slice(0, 4)}…` : "?")}/${tokenYSymbol || getCachedSymbol(tokenYMint) || (tokenYMint ? `${String(tokenYMint).slice(0, 4)}…` : "?")}`;
        const persistedPairMatchesAssets = !tracked?.adopted || !tracked?.pool_name
          || String(tracked.pool_name).replace(/\//g, "-").toUpperCase() === fallbackPair.replace(/\//g, "-").toUpperCase();

        if (isOOR) markOutOfRange(positionAddress);
        else markInRange(positionAddress);

        // Bin data: from supplemental PnL call (OOR) or tracked state (in-range)
        const binData = binDataByPool[pool.poolAddress]?.[positionAddress];
        if (!binData) {
          log("positions_warn", `PnL API missing data for ${positionAddress.slice(0, 8)} in pool ${pool.poolAddress.slice(0, 8)} — using portfolio only for open-position discovery`);
        }
        const lowerBin  = binData?.lowerBinId      ?? tracked?.bin_range?.min ?? null;
        const upperBin  = binData?.upperBinId      ?? tracked?.bin_range?.max ?? null;
        const activeBin = binData?.poolActiveBinId ?? tracked?.bin_range?.active ?? null;
        const lpData = lpAgentByPosition[positionAddress] || null;

        const ageFromState = tracked?.deployed_at
          ? Math.floor((Date.now() - new Date(tracked.deployed_at).getTime()) / 60000)
          : null;
        // Rule basis is always SOL (mirror of tools/pnl.js): a USD pnl_pct would
        // read a SOL/USD decline as a position loss and fire stops on market beta.
        const depSolForPct = safeNum(binData?.allTimeDeposits?.total?.sol);
        const reportedPnlPct = lpData
          ? parseFloat(lpData.pnl?.percentNative || 0)
          : binData
            ? rescalePctToCapital(parseFloat(binData.pnlSolPctChange || 0), tracked, depSolForPct)
            : null;
        const derivedPnlPct = lpData
          ? deriveLpAgentPnlPct(lpData, true)
          : binData
            ? rescalePctToCapital(deriveOpenPnlPct(binData, true), tracked, depSolForPct)
            : null;
        const pnlPctDiff = reportedPnlPct != null && derivedPnlPct != null
          ? Math.abs(reportedPnlPct - derivedPnlPct)
          : null;
        // Normal reported-vs-derived divergence is expected on volatile pools and
        // remains informational. Missing data, missing adopted-asset identity, or
        // an extreme gap is unsafe and pauses automatic rules.
        const missingAdoptedAssetMetadata = tracked?.adopted === true && (!tokenXMint || !tokenYMint);
        const extremeDivergence = pnlPctDiff != null && pnlPctDiff > Math.max(10, Number(config.management.pnlExtremeDivergencePct ?? 50));
        // This path has no on-chain balances to reconcile an in-place flow against
        // (tools/pnl.js does): while one is pending, the indexer's figures are stale.
        const flowPending = !!pendingFlowFor(tracked);
        const pnlPctSuspicious = (reportedPnlPct == null && derivedPnlPct == null) || missingAdoptedAssetMetadata || extremeDivergence || flowPending;
        const pnlQuality = missingAdoptedAssetMetadata
          ? "missing_asset_metadata"
          : reportedPnlPct == null && derivedPnlPct == null
            ? "missing_pnl_data"
            : extremeDivergence
              ? "extreme_divergence"
              : flowPending
                ? "flow_pending"
                : "valid";
        const pnlManagementReady = pnlQuality === "valid" && tracked?.management_armed !== false;
        if (pnlPctSuspicious) {
          log("positions_warn", `Unsafe pnl_pct for ${positionAddress.slice(0, 8)}: quality=${pnlQuality} — PnL rules paused`);
        } else if (pnlPctDiff != null && pnlPctDiff > (config.management.pnlSanityMaxDiffPct ?? 5)) {
          // Informational only — does not gate rules.
          log("positions_warn", `pnl_pct divergence for ${positionAddress.slice(0, 8)}: reported=${reportedPnlPct.toFixed(2)} derived=${derivedPnlPct.toFixed(2)} diff=${pnlPctDiff.toFixed(2)} (informational)`);
        }

        positions.push({
          position:           positionAddress,
          pool:               pool.poolAddress,
          pair:               tracked?.adopted && !persistedPairMatchesAssets ? fallbackPair : (tracked?.pool_name || fallbackPair),
          base_mint:          tokenXMint,
          token_x_mint:       tokenXMint,
          token_y_mint:       tokenYMint,
          token_x_symbol:     tokenXSymbol,
          token_y_symbol:     tokenYSymbol,
          lower_bin:          lowerBin,
          upper_bin:          upperBin,
          active_bin:         activeBin,
          in_range:           binData ? !binData.isOutOfRange : !isOOR,
          // Plan #15: raw Meteora lifetime figures (mirror of the pnl.js path) so
          // adoption can snapshot its PnL baseline whichever scan path is live.
          lifetime_deposits_sol:    safeNum(binData?.allTimeDeposits?.total?.sol),
          lifetime_deposits_usd:    safeNum(binData?.allTimeDeposits?.total?.usd),
          lifetime_withdrawals_sol: safeNum(binData?.allTimeWithdrawals?.total?.sol),
          lifetime_withdrawals_usd: safeNum(binData?.allTimeWithdrawals?.total?.usd),
          lifetime_fees_sol:        safeNum(binData?.allTimeFees?.total?.sol),
          lifetime_fees_usd:        safeNum(binData?.allTimeFees?.total?.usd),
          unclaimed_fees_usd: lpData
            ? Math.round((
                config.management.solMode
                  ? safeNum(lpData.unCollectedFeeNative)
                  : safeNum(lpData.unCollectedFee)
              ) * 10000) / 10000
            : binData
            ? Math.round((
                config.management.solMode
                  ? parseFloat(binData.unrealizedPnl?.unclaimedFeeTokenX?.amountSol || 0) + parseFloat(binData.unrealizedPnl?.unclaimedFeeTokenY?.amountSol || 0)
                  : parseFloat(binData.unrealizedPnl?.unclaimedFeeTokenX?.usd || 0) + parseFloat(binData.unrealizedPnl?.unclaimedFeeTokenY?.usd || 0)
              ) * 10000) / 10000
            : null,
          total_value_usd:    lpData
            ? Math.round((
                config.management.solMode
                  ? safeNum(lpData.valueNative)
                  : safeNum(lpData.value)
              ) * 10000) / 10000
            : binData
            ? Math.round((
                config.management.solMode
                  ? parseFloat(binData.unrealizedPnl?.balancesSol || 0)
                  : parseFloat(binData.unrealizedPnl?.balances || 0)
              ) * 10000) / 10000
            : null,
          // Always-USD fields for internal accounting and lesson recording.
          total_value_true_usd: lpData
            ? Math.round(safeNum(lpData.value) * 10000) / 10000
            : binData
            ? Math.round(parseFloat(binData.unrealizedPnl?.balances || 0) * 10000) / 10000
            : null,
          collected_fees_usd: lpData
            ? Math.round((
                config.management.solMode
                  ? safeNum(lpData.collectedFeeNative)
                  : safeNum(lpData.collectedFee)
              ) * 10000) / 10000
            : binData
            ? Math.round(parseFloat(config.management.solMode ? (binData.allTimeFees?.total?.sol || 0) : (binData.allTimeFees?.total?.usd || 0)) * 10000) / 10000
            : null,
          collected_fees_true_usd: lpData
            ? Math.round(safeNum(lpData.collectedFee) * 10000) / 10000
            : binData
            ? Math.round(parseFloat(binData.allTimeFees?.total?.usd || 0) * 10000) / 10000
            : null,
          pnl_usd:            lpData
            ? Math.round((
                config.management.solMode
                  ? safeNum(lpData.pnl?.valueNative)
                  : safeNum(lpData.pnl?.value)
              ) * 10000) / 10000
            : binData
            ? Math.round(parseFloat(config.management.solMode ? (binData.pnlSol || 0) : (binData.pnlUsd || 0)) * 10000) / 10000
            : null,
          pnl_true_usd:       lpData
            ? Math.round(safeNum(lpData.pnl?.value) * 10000) / 10000
            : binData
            ? Math.round(parseFloat(binData.pnlUsd || 0) * 10000) / 10000
            : null,
          pnl_pct:            (lpData || binData)
            ? Math.round(reportedPnlPct * 100) / 100
            : null,
          pnl_pct_sol:        (lpData || binData)
            ? Math.round(reportedPnlPct * 100) / 100
            : null,
          // SOL PnL on the same basis as pnl_pct (tools/pnl.js pnl_sol_rule). Meteora rows:
          // pnl_pct × the percent basis (pnlPctBasisSol), i.e. pnlSolPctChange × deposits.
          // LPAgent rows: null — percentNative is on LPAgent's own basis, not the tracked
          // capital, so no SOL figure consistent with pnl_pct exists.
          pnl_sol_rule:       !lpData && binData && pnlPctBasisSol(tracked, depSolForPct) > 0
            ? Math.round(((Math.round(reportedPnlPct * 100) / 100) * pnlPctBasisSol(tracked, depSolForPct) / 100) * 1e6) / 1e6
            : null,
          pnl_basis:          "sol",
          pnl_pct_usd:        binData ? Math.round(parseFloat(binData.pnlPctChange || 0) * 100) / 100 : null,
          pnl_pct_derived:    derivedPnlPct != null ? Math.round(derivedPnlPct * 100) / 100 : null,
          pnl_pct_reported:   reportedPnlPct != null ? Math.round(reportedPnlPct * 100) / 100 : null,
          pnl_pct_diff:       pnlPctDiff != null ? Math.round(pnlPctDiff * 100) / 100 : null,
          pnl_pct_suspicious: !!pnlPctSuspicious,
          pnl_quality:        pnlQuality,
          pnl_quality_reason: missingAdoptedAssetMetadata
            ? "adopted position asset metadata unavailable"
            : extremeDivergence
              ? `reported/derived PnL differs by ${pnlPctDiff.toFixed(2)}pp`
              : flowPending
                ? "in-place capital flow not yet indexed by Meteora"
                : null,
          pnl_management_ready: !!pnlManagementReady,
          unclaimed_fees_true_usd: lpData
            ? Math.round(safeNum(lpData.unCollectedFee) * 10000) / 10000
            : binData
            ? Math.round((parseFloat(binData.unrealizedPnl?.unclaimedFeeTokenX?.usd || 0) + parseFloat(binData.unrealizedPnl?.unclaimedFeeTokenY?.usd || 0)) * 10000) / 10000
            : null,
          fee_per_tvl_24h:    binData ? parseFeePerTvl24h(binData.feePerTvl24h) : null, // missing → null, never 0
          dynamic_fee_pct:    binData?.dynamic_fee_pct != null
            ? Math.round(parseFloat(binData.dynamic_fee_pct) * 10000) / 10000
            : null,
          age_minutes:        binData?.createdAt ? Math.floor((Date.now() - binData.createdAt * 1000) / 60000) : ageFromState,
          minutes_out_of_range: minutesOutOfRange(positionAddress),
          instruction:        tracked?.instruction ?? null,
          hold_mode:          tracked?.hold_mode === true,
          hold_reason:        tracked?.hold_reason ?? null,
          rebalance_count:    Number(tracked?.rebalance_count ?? 0),
          parent_position:    tracked?.parent_position ?? null,
          root_parent_position: tracked?.root_parent_position ?? null,
          cumulative_fees_claimed_sol: tracked?.cumulative_fees_claimed_sol != null ? Math.round(tracked.cumulative_fees_claimed_sol * 1e6) / 1e6 : null,
        });
      }
    }

    const result = {
      wallet: walletAddress,
      total_positions: positions.length,
      positions,
      source: "meteora",
      snapshot_at: new Date().toISOString(),
    };
    return result;
  } catch (error) {
    log("positions_error", `Portfolio fetch failed: ${error.stack || error.message}`);
    return { wallet: walletAddress, total_positions: 0, positions: [], error: error.message };
  }
  };

  const deliver = (result, underlyingKind, requestedDiscovery) => {
    // A fast caller can share an owner-discovery read, but only its already
    // tracked positions are eligible for exit evaluation. The discovery owner
    // scan remains responsible for adoption and reconciliation.
    const visible = !requestedDiscovery && underlyingKind === "discovery"
      ? restrictPositionResultToTracked(result)
      : result;
    if (useLocalWallet && persist) persistLocalPositionResult(visible, _readStartSeq.get(result));
    return visible;
  };

  if (!useLocalWallet) {
    return loadPositions(discovery);
  }

  // Sharing rules (who may join which read) live in position-read-coordinator.js. C2: a fast
  // caller no longer receives a discovery scan's reused result.
  return _positionReads.request({ discovery, load: loadPositions, deliver, independentAfterMs });
}

// ─── Get Positions for Any Wallet ─────────────────────────────
export async function getWalletPositions({ wallet_address }) {
  try {
    const DLMM_PROGRAM = new PublicKey("LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo");

    const accounts = await callRpc(
      (connection) => connection.getProgramAccounts(DLMM_PROGRAM, {
        filters: [{ memcmp: { offset: 40, bytes: new PublicKey(wallet_address).toBase58() } }],
      }),
      { method: "getProgramAccounts" },
    );

    if (accounts.length === 0) {
      return { wallet: wallet_address, total_positions: 0, positions: [] };
    }

    const raw = accounts.map((acc) => ({
      position: acc.pubkey.toBase58(),
      pool: new PublicKey(acc.account.data.slice(8, 40)).toBase58(),
    }));

    // Enrich with PnL API
    const uniquePools = [...new Set(raw.map((r) => r.pool))];
    const pnlMaps = await Promise.all(uniquePools.map((pool) => fetchDlmmPnlForPool(pool, wallet_address)));
    const pnlByPool = {};
    uniquePools.forEach((pool, i) => { pnlByPool[pool] = pnlMaps[i]; });

    const positions = raw.map((r) => {
      const p = pnlByPool[r.pool]?.[r.position] || null;
      const solMode = config.management.solMode;
      const unclaimedValue = p
        ? solMode
          ? safeNum(p.unrealizedPnl?.unclaimedFeeTokenX?.amountSol) + safeNum(p.unrealizedPnl?.unclaimedFeeTokenY?.amountSol)
          : safeNum(p.unrealizedPnl?.unclaimedFeeTokenX?.usd) + safeNum(p.unrealizedPnl?.unclaimedFeeTokenY?.usd)
        : 0;
      const currentValue = p
        ? solMode
          ? safeNum(p.unrealizedPnl?.balancesSol)
          : safeNum(p.unrealizedPnl?.balances)
        : 0;
      const reportedPnlPct = p
        ? solMode
          ? maybeNum(p.pnlSolPctChange)
          : maybeNum(p.pnlPctChange)
        : null;
      const derivedPnlPct = p ? deriveOpenPnlPct(p, solMode) : null;

      const lowerBin  = p?.lowerBinId      ?? null;
      const upperBin  = p?.upperBinId      ?? null;
      const activeBin = p?.poolActiveBinId ?? null;
      // Prefer an authoritative active-bin-vs-bounds check when all three are
      // present; fall back to the API's isOutOfRange flag only when bounds are
      // missing (and to null when there is no position data at all).
      const inRange = (activeBin != null && lowerBin != null && upperBin != null)
        ? (activeBin >= lowerBin && activeBin <= upperBin)
        : (p ? !p.isOutOfRange : null);

      return {
        position:           r.position,
        pool:               r.pool,
        lower_bin:          lowerBin,
        upper_bin:          upperBin,
        active_bin:         activeBin,
        in_range:           inRange,
        unclaimed_fees_usd: roundNum(unclaimedValue, 4),
        total_value_usd:    roundNum(currentValue, 4),
        pnl_usd:            roundNum(p ? (solMode ? p.pnlSol : p.pnlUsd) : 0, 4),
        pnl_pct:            roundNum(reportedPnlPct ?? derivedPnlPct ?? 0, 2),
        age_minutes:        p?.createdAt ? Math.floor((Date.now() - p.createdAt * 1000) / 60000) : null,
      };
    });

    return { wallet: wallet_address, total_positions: positions.length, positions };
  } catch (error) {
    log("wallet_positions_error", error.message);
    return { wallet: wallet_address, total_positions: 0, positions: [], error: error.message };
  }
}

// ─── Search Pools by Query ─────────────────────────────────────
export async function searchPools({ query, limit = 10 }) {
  const url = `https://dlmm.datapi.meteora.ag/pools?query=${encodeURIComponent(query)}`;
  const res = await fetchWithDeadline(url, {}, { timeoutMs: POOL_SEARCH_TIMEOUT_MS, label: "Pool search" });
  if (!res.ok) throw new Error(`Pool search API error: ${res.status} ${res.statusText}`);
  const data = await res.json();
  const pools = (Array.isArray(data) ? data : data.data || []).slice(0, limit);
  return {
    query,
    total: pools.length,
    pools: pools.map((p) => ({
      pool: p.address || p.pool_address,
      name: p.name,
      bin_step: p.bin_step ?? p.dlmm_params?.bin_step,
      fee_pct: p.base_fee_percentage ?? p.fee_pct,
      tvl: p.liquidity,
      volume_24h: p.trade_volume_24h,
      token_x: { symbol: p.mint_x_symbol ?? p.token_x?.symbol, mint: p.mint_x ?? p.token_x?.address },
      token_y: { symbol: p.mint_y_symbol ?? p.token_y?.symbol, mint: p.mint_y ?? p.token_y?.address },
    })),
  };
}

/**
 * Value a position's claimable fees (raw feeX/feeY from the position account,
 * read PRE-claim — claimSwapFee zeroes them) in SOL and USD at claim-time
 * prices. That is the same basis Meteora's allTimeFees eventually reports, so
 * the claim ledger this feeds (state.recordClaim) agrees with the indexer once
 * it catches up rather than fighting it.
 *
 * Never throws. On a price outage the SOL side still records (usd falls back to
 * 0), so the ledger under-credits rather than over-credits — max() in
 * tools/pnl.js then simply defers to the indexer, i.e. today's behaviour.
 */
async function valueClaimableFees(pool, processed, position_address) {
  try {
    const decX = pool.tokenX?.mint?.decimals ?? 9;
    const decY = pool.tokenY?.mint?.decimals ?? 9;
    // ?? not || — feeX/feeY are BN, and BN(0) is truthy.
    const feeX = safeNum((processed?.feeX ?? processed?.feeXExcludeTransferFee ?? 0).toString()) / 10 ** decX;
    const feeY = safeNum((processed?.feeY ?? processed?.feeYExcludeTransferFee ?? 0).toString()) / 10 ** decY;
    if (feeX <= 0 && feeY <= 0) return { sol: 0, usd: 0, sol_usd_price: 0 };

    const tokenXMint = pool.lbPair.tokenXMint.toString();
    const tokenYMint = pool.lbPair.tokenYMint.toString();
    const prices = await getJupiterPrices([config.tokens.SOL, tokenXMint, tokenYMint]);
    const solUsd = prices[config.tokens.SOL] ?? null;
    const priceX = prices[tokenXMint] ?? (tokenXMint === config.tokens.SOL ? solUsd : 0);
    const priceY = prices[tokenYMint] ?? (tokenYMint === config.tokens.SOL ? solUsd : 0);
    const feeXPriceMissing = feeX > 0 && !(priceX > 0);
    const feeYPriceMissing = feeY > 0 && !(priceY > 0);
    if (feeXPriceMissing || feeYPriceMissing || !(solUsd > 0)) {
      log("claim_warn", `Could not safely value claimable fees for ${position_address.slice(0, 8)}: ` +
        `tokenX=${tokenXMint.slice(0, 8)} price=${priceX}, tokenY=${tokenYMint.slice(0, 8)} price=${priceY}, solUsd=${solUsd ?? 0}`);
      return { sol: 0, usd: 0, sol_usd_price: solUsd ?? 0 };
    }
    const usd = feeX * priceX + feeY * priceY;
    return {
      sol: usd / solUsd,
      usd,
      sol_usd_price: solUsd ?? 0,
    };
  } catch (error) {
    log("claim_warn", `Could not value claimed fees for ${position_address} (non-fatal): ${error.message}`);
    return { sol: 0, usd: 0, sol_usd_price: 0 };
  }
}

// ─── Claim Fees ────────────────────────────────────────────────
export async function claimFees(args) {
  const addr = normalizeMint(args.position_address);
  return _positionOps.run(addr, "claim", () => claimFeesUnchecked(args), (error, kind) => ({ success: false, error, operation_in_flight: kind }));
}

async function claimFeesUnchecked({ position_address }) {
  position_address = normalizeMint(position_address);
  if (process.env.DRY_RUN === "true") {
    return { dry_run: true, would_claim: position_address, message: "DRY RUN — no transaction sent" };
  }

  const tracked = getTrackedPosition(position_address);
  if (tracked?.closed) {
    return { success: false, error: "Position already closed — fees were claimed during close" };
  }

  const proProblem = proOperationProblem(tracked, position_address);
  if (proProblem) return { success: false, error: proProblem };
  if (isProPosition(tracked)) return claimProFees(tracked);

  try {
    log("claim", `Claiming fees for position: ${position_address}`);
    const wallet = getWallet();
    const poolAddress = await lookupPoolForPosition(position_address, wallet.publicKey.toString());
    // Clear cached pool so SDK loads fresh position fee state
    poolCache.delete(poolAddress.toString());
    poolConnectionCache.delete(poolAddress.toString());
    const pool = await getPool(poolAddress);

    const ledgerBefore = claimLedgerOf(position_address); // before the send: Meteora may book the claim first
    const positionData = await pool.getPosition(new PublicKey(position_address));
    // Value the fees BEFORE claiming — claimSwapFee zeroes them out.
    const claimed = await valueClaimableFees(pool, positionData?.positionData, position_address);
    const txs = await pool.claimSwapFee({
      owner: wallet.publicKey,
      position: positionData,
    });

    if (!txs || txs.length === 0) {
      return { success: false, error: "No fees to claim — transaction is empty" };
    }

    const txHashes = [];
    let totalGasLamports = 0;
    noteOwnPositionTx(position_address); // tx-unindexed guard: this claim is the bot's own
    for (const tx of txs) {
      const { txHash, fee } = await sendAndConfirmWithRetry(getConnection(), tx, [wallet], "claim:fees", undefined, ownTxSendOpts(position_address));
      txHashes.push(txHash);
      totalGasLamports += fee;
    }
    const claim_gas_sol = totalGasLamports / 1e9;
    log("claim", `SUCCESS txs: ${txHashes.join(", ")} | gas: ${claim_gas_sol.toFixed(6)} SOL | claimed: ◎${claimed.sol.toFixed(6)}`);
    markPositionsMutated(); // invalidate cache after claim
    invalidatePositionPnlCache(position_address, {
      poolAddress,
      signatures: txHashes,
    });
    recordClaim(position_address, claimed, ledgerBefore);

    // Pool reference price of the base token (SOL per whole token at the active bin) for the
    // after-claim swap: a claimed token the price feed has no price for is then valued here and
    // the usual dust / impact-guard / slippage-cap tiers apply (2026-12-21). No extra read: the
    // pool was created fresh a moment ago (cache dropped above), so lbPair.activeId is that
    // read's. Null for a pool that is not SOL-quoted or when anything is missing.
    let claimRefPriceSol = null;
    try {
      claimRefPriceSol = exitRefPriceSolPerBase({
        activeId: pool.lbPair.activeId,
        binStep: pool.lbPair.binStep,
        decX: pool.tokenX?.mint?.decimals,
        decY: pool.tokenY?.mint?.decimals,
        quoteMint: pool.lbPair.tokenYMint.toString(),
      });
    } catch { /* the swap falls back to selling an unpriced token as urgent */ }

    return {
      success: true,
      position: position_address,
      txs: txHashes,
      base_mint: pool.lbPair.tokenXMint.toString(),
      asset_mints: [pool.lbPair.tokenXMint.toString(), pool.lbPair.tokenYMint.toString()],
      gas_cost_sol: claim_gas_sol,
      ...(claimRefPriceSol != null ? { claim_ref_price_sol: claimRefPriceSol } : {}),
    };
  } catch (error) {
    log("claim_error", error.message);
    return { success: false, error: error.message };
  }
}

// ─── DLMM Pro: claim and the chain part of a close (venues/dlmm-pro/) ──
/** Why a position operation must not start because of its venue, or null. */
function proOperationProblem(tracked, position_address) {
  if (isProPosition(tracked)) return proManaged(config.management) ? null : "This is a DLMM Pro position and dlmmProMode is off: the bot does not touch it. Use Meteora.";
  return !tracked && proSeen(position_address) ? "This DLMM Pro position is not adopted yet; try again in a minute" : null;
}

/** The parts of an SDK pool object that the shared code after a claim or close reads. */
function proPoolView(tracked, item = null) {
  const a = tracked.asset_profile || {};
  return {
    lbPair: { tokenXMint: item?.token_x_mint ?? a.token_x_mint ?? tracked.base_mint, tokenYMint: item?.token_y_mint ?? a.token_y_mint ?? config.tokens.SOL },
    tokenX: { mint: { decimals: item?.decimals_x ?? a.token_x_decimals } },
    tokenY: { mint: { decimals: item?.decimals_y ?? a.token_y_decimals } },
  };
}
const proTarget = (tracked, wallet, conn) => ({ rpc: conn, owner: wallet.publicKey.toString(), position: tracked.position, pool: tracked.pool, nft_mint: tracked.nft_mint ?? null });

const PRO_TELL_EVERY_MS = 6 * 3_600_000;
const PRO_REFUSALS_BEFORE_BACKOFF = 3;
const _proTold = new Map(); // position|reason code → when it was told
const _proRefusals = new Map(); // position → closes refused in a row
/** One message per position and reason code, again after six hours. */
function tellProOnce(tracked, code, text) {
  const key = `${tracked.position}|${code}`;
  if (Date.now() - _proTold.get(key) < PRO_TELL_EVERY_MS) return;
  _proTold.set(key, Date.now());
  tellPro({ position: tracked.position, pair: tracked.pool_name || tracked.position.slice(0, 8), text });
}

/**
 * Book what a close took out of a position that stays open: the fees as a claim, the liquidity as
 * our own flow, so the valuation counts it at once and Meteora's later figure is not taken for the
 * operator's withdrawal. Amounts are the position's own, never a wallet balance difference.
 */
async function bookProWithdrawal(tracked, done, { pool, txs, row, ledgerBefore }) {
  const { withdraws } = done.left_open;
  const item = done.expected;
  const outSol = withdraws.x * item.price + withdraws.y;
  const before = Number(tracked.expected_net_deposit_sol ?? row?.net_deposit_sol ?? tracked.amount_sol) || 0;
  const solUsd = getSolPriceUsd();
  const beforeUsd = Number(row?.net_deposit_usd ?? before * solUsd) || 0;
  if (withdraws.fees) recordClaim(tracked.position, await valueClaimableFees(pool, { feeX: item.fee_x_raw, feeY: item.fee_y_raw }, tracked.position), ledgerBefore);
  recordPendingFlow(tracked.position, { net_sol_expected: before - outSol, net_usd_expected: beforeUsd - outSol * solUsd, reason: `close left the position open: −◎${outSol.toFixed(4)}` });
  endCloseProgress(tracked.position);
  markPositionsMutated();
  invalidatePositionPnlCache(tracked.position, { poolAddress: tracked.pool, signatures: txs });
  log("close_warn", `[DLMM_PRO] ${tracked.pool_name || tracked.position.slice(0, 8)}: ◎${outSol.toFixed(4)} withdrawn, position left open — ${done.left_open.why}`);
}

async function claimProFees(tracked) {
  const position_address = tracked.position;
  try {
    log("claim", `Claiming fees for DLMM Pro position: ${position_address}`);
    const wallet = getWallet();
    const conn = getConnection();
    const ledgerBefore = claimLedgerOf(position_address);
    const built = await buildProClaim(proTarget(tracked, wallet, conn));
    if (!built.ok) throw proRefusalError(built);
    const item = built.expected;
    const pool = proPoolView(tracked, item);
    const claimed = await valueClaimableFees(pool, { feeX: item.fee_x_raw, feeY: item.fee_y_raw }, position_address);
    const txHashes = [];
    let gas = 0;
    noteOwnPositionTx(position_address);
    for (const t of built.transactions) {
      const { txHash, fee } = await sendAndConfirmWithRetry(conn, t.transaction, [wallet], "claim:dlmmPro", undefined, ownTxSendOpts(position_address));
      txHashes.push(txHash);
      gas += fee;
    }
    log("claim", `SUCCESS txs: ${txHashes.join(", ")} | gas: ${(gas / 1e9).toFixed(6)} SOL | claimed: ◎${claimed.sol.toFixed(6)}`);
    markPositionsMutated();
    invalidatePositionPnlCache(position_address, { poolAddress: tracked.pool, signatures: txHashes });
    recordClaim(position_address, claimed, ledgerBefore);
    return {
      success: true, position: position_address, txs: txHashes, base_mint: item.token_x_mint,
      asset_mints: [item.token_x_mint, item.token_y_mint], gas_cost_sol: gas / 1e9,
      ...(item.token_y_mint === WSOL_MINT ? { claim_ref_price_sol: item.price } : {}),
    };
  } catch (error) {
    log("claim_error", error.message);
    return { success: false, error: error.message };
  }
}

// ─── Close Position ────────────────────────────────────────────
function logExitTelemetry(exitContext, phase, fields = {}) {
  if (exitContext?.kind !== "TRAILING_TP") return;
  const rendered = Object.entries(fields)
    .filter(([, value]) => value != null && value !== "")
    .map(([key, value]) => {
      const renderedValue = typeof value === "number" && Number.isFinite(value)
        ? value.toFixed(3)
        : String(value);
      return `${key}=${renderedValue}`;
    })
    .join(" ");
  log("exit_telemetry", `[EXIT_TELEMETRY] phase=${phase} ${rendered}`.trim());
}

// Concurrency guard: closePosition is called from the agent LLM, the Telegram
// /close and /closeall handlers, and the dashboard command server — any two of
// those racing on the same position would double-submit relay transactions and
// double-count recordClose in the learning loop. One in-flight close per
// position address, across all callers.
// Since 2026-12-28 claims, rebalances and straddles share the slot; a close waits for them at most 20 s and
// then runs anyway (position-op-guard.js has the table).
const _positionOps = createPositionOpGuard({ onStart: (addr) => noteAgentOperation(addr), log: (text) => log("position_op", text) }); // onStart: the position agent's earlier decisions are void
/** The operation in flight on this position (close | claim | rebalance | straddle), or null. Read only. */
export function positionOperationInFlight(position_address) {
  if (position_address == null) return null;
  try { return _positionOps.kindFor(normalizeMint(position_address)); } catch { return _positionOps.kindFor(String(position_address)); }
}
/** The bot's last re-range of this position (position-op-guard.js reRange), or null. Read only. */
export function positionReRange(position_address) {
  if (position_address == null) return null;
  try { return _positionOps.reRange(normalizeMint(position_address)); } catch { return _positionOps.reRange(String(position_address)); }
}
/** The operation in flight on this position with its start ({ kind, since }), and when its last one ended. Read only (exit-watch.js). */
export const positionOperation = (position_address) => _positionOps.current(position_address);
export const positionOperationEndedAt = (position_address) => _positionOps.endedAt(position_address);
/** Is a close of this position in flight right now (any caller)? Read only (trail-reread-enforce.js). */
export function isPositionCloseInFlight(position_address) {
  return positionOperationInFlight(position_address) === "close";
}

/**
 * Hold-limit bounce shadow, LOG ONLY (hold-limit-bounce-shadow.js, 2026-11-29): the thin-pool
 * hold limit just closed a position whose bounce simulation is open (the live close at the fire)
 * → follow the pool's active bin for the rest of the simulation (hold-limit-bounce-follower.js)
 * and amend the perf record written above. Called after the record is written; only schedules a
 * timer (nothing is awaited); never throws. Mode off → nothing is read.
 */
function startHoldLimitBounceFollowerAfterClose(tracked, position_address, poolAddress, reason, followerOpts = {}) {
  try {
    const st = tracked?.hold_limit_bounce_shadow;
    if (!isBounceShadowOpen(st)) return;
    const family = exitFamilyFromReason(reason);
    if (family !== "hold_limit") {
      // Closed by something else before an end: the record carries `closed` (perf-record.js).
      log("hold_limit_bounce", bounceShadowEndLine(tracked.pool_name || position_address.slice(0, 8), endBounceShadow(st, "closed", `closed by ${family}`)));
      return;
    }
    if (holdLimitBounceConfig(config.management).mode === "off") return;
    startBounceFollower({
      position: position_address,
      pool: poolAddress,
      pair: tracked.pool_name || position_address.slice(0, 8),
      state: st,
      readBin: (pool) => getPoolActiveBinFresh(pool),
      amend: amendHoldLimitBounceShadow,
      log,
      ...followerOpts, // tests only: an injected bin reader / clock
    });
  } catch (e) {
    log("hold_limit_bounce_warn", `[HOLD_LIMIT_BOUNCE_SHADOW] ${position_address.slice(0, 8)}: follower not started (${e.message})`);
  }
}
export { startHoldLimitBounceFollowerAfterClose as _startHoldLimitBounceFollowerAfterCloseForTest };

export async function closePosition(args) {
  const addr = normalizeMint(args.position_address);
  return _positionOps.run(addr, "close", () => closePositionUnchecked(args), (error) => ({ success: false, error }), walletOps.enforced() ? { closeWaitMs: 0 } : undefined);
}

async function closePositionUnchecked({ position_address, reason, urgent = false, exit_context = null, _operator_override = false, hold_override = null, skip_claim = false, skip_swap = false, onProgress = null, on_close_landed = null }) {
  position_address = normalizeMint(position_address);
  const tracked = getTrackedPosition(position_address);
  // Closed and recorded already (a model's late answer, a straddle that ended after its close): nothing to do, no
  // second record. The base mint goes back so that tokens a stopped straddle left are still sold (executor).
  if (tracked?.closed === true && closeAlreadyRecorded(tracked)) {
    log("close", `${tracked.pool_name || position_address.slice(0, 8)}: already closed and recorded — nothing sent (${reason || "no reason"})`);
    return { success: false, already_closed: true, error: "Position is already closed and recorded", position: position_address, pool: tracked.pool ?? null, pool_name: tracked.pool_name ?? null, base_mint: tracked.base_mint ?? null };
  }
  // HOLD blocks every automatic close except a confirmed TVL exit / thin-pool hold limit (hold-override.js).
  if (tracked?.hold_mode === true && _operator_override !== true && !holdOverrideActive(tracked, config.management, hold_override)) {
    const blockReason = "Position is On Hold; automatic and LLM closes are disabled. Use explicit /close to override.";
    log("safety_block", `close_position blocked for ${position_address}: ${blockReason}`);
    return { success: false, blocked: true, reason: blockReason, position: position_address };
  }
  const proProblem = proOperationProblem(tracked, position_address);
  if (proProblem) return { success: false, error: proProblem, position: position_address };
  const pro = isProPosition(tracked);
  if (process.env.DRY_RUN === "true") {
    return { dry_run: true, would_close: position_address, message: "DRY RUN — no transaction sent" };
  }

  const closeStartedAtMs = Date.now();
  // Set when an earlier close of this position stopped half-way (close-resume.js). Its row from before
  // the first withdrawal is the cache fallback of the record: the live one already lacks what left.
  const resumedClose = tracked?.close_in_progress ?? null;
  const preCloseCachedPos = resumedClose?.pre_close_row ?? _positionsCache?.positions?.find(p => p.position === position_address);
  const isManual = _operator_override === true;
  let partial = null; // { landed, total } once a transaction that is not the last landed in this call
  let hadMarker = !!resumedClose;
  // The rule this close runs for, null = the operator or an ordinary rule. A resumed close keeps the
  // authority it was started with; any other one takes the half-finished close over.
  const authority = _operator_override === true ? null
    : hold_override === CLOSE_RESUME_HOLD_OVERRIDE ? resumedClose?.authority ?? null : hold_override ?? null;
  takeOverCloseInProgress(position_address, authority);
  let stoppedByOperator = false;

  try {
    log("close", `Closing position: ${position_address}`);
    const wallet = getWallet();
    const poolAddress = await lookupPoolForPosition(position_address, wallet.publicKey.toString());
    const poolMeta = pro ? { address: poolAddress, name: tracked.pool_name || null } : await getPoolMetadata(poolAddress);
    // Clear cached pool so SDK loads fresh position fee state
    poolCache.delete(poolAddress.toString());
    poolConnectionCache.delete(poolAddress.toString());
    const pool = pro ? proPoolView(tracked) : await getPool(poolAddress);
    const poolConnectionInfo = poolConnectionCache.get(poolAddress.toString());
    // Plan #15 item 5: SENDS go through RPC_URL (Helius, rebate-address) like every
    // other tx path; the read pool that answered getPool may be the public mainnet
    // node, which loses the backrun rebate and has no RPC_URL fallback when the
    // pooled keys are quota-blocked. closeSendsViaPrimaryRpc=false restores 6d63ec8.
    const closeConnection = config.management?.closeSendsViaPrimaryRpc !== false
      ? getConnection()
      : (poolConnectionInfo?.connection || getConnection());
    if (poolConnectionInfo?.url) {
      log("close", `Close RPC (reads): ${maskUrl(poolConnectionInfo.url)}; sends via ${config.management?.closeSendsViaPrimaryRpc !== false ? "primary RPC_URL" : "pooled endpoint"}`);
    }

    const positionPubKey = new PublicKey(position_address);
    const claimTxHashes = [];
    const closeTxHashes = [];
    let closeGasLamports = 0;
    // Efficiency review S2 (closeFastSettle, default off): the two closing transactions hand
    // their fee read back as a promise, the confirmation slot is taken from the send when it
    // knows it, and the two reads after the landing run together. Nothing here is an input of
    // a decision; the gas is awaited before the first record that carries it.
    const fastSettle = config.management?.closeFastSettle === true;
    const closeSendOpts = fastSettle ? { deferFee: true } : undefined;
    const closeFeePromises = [];
    let lastCloseSendSlot = null;

    let alreadyClosed = false;
    // Base tokens this close returns to the wallet (liquidity + unclaimed base fees, whole
    // tokens) — the after-close auto-swap waits until the wallet shows them (exit-swap-wait.js,
    // CLAUDIA-SOL 2026-10-18). Read from the position account the close itself reads below.
    let closeExpectedBase = null;
    // Shared by both venues: what happens when one of several close transactions landed, and
    // whether the operator stopped the close since.
    const onPartialClose = (landedTxs, total) => {
      partial = { landed: landedTxs, total };
      const noted = noteCloseProgress(position_address, { callStartedMs: closeStartedAtMs, hadMarker, reason, urgent, authority, landed: landedTxs, total, preCloseRow: preCloseCachedPos });
      log("close", `[CLOSE_RESUME] ${tracked?.pool_name || position_address.slice(0, 8)}: ${landedTxs} of ${total} close transactions landed`);
      if (noted === false) stoppedByOperator = true; else if (noted) hadMarker = true;
    };
    // HOLD, hands-off, or the flow guard that started this close disarmed: no further transaction.
    const closeStopped = () => {
      const guardArmed = flowGuardMode(config.management) === "armed";
      if (closeResumeRevoked(tracked, guardArmed, authority)) {
        dropRevokedCloseResume(position_address, guardArmed); // tells the operator when part of it landed
        stoppedByOperator = true;
      }
      stoppedByOperator ||= closeStoppedByOperator(position_address, { callStartedMs: closeStartedAtMs, hadMarker });
      return stoppedByOperator;
    };
    if (pro) {
      noteOwnPositionTx(position_address);
      onProgress?.("withdrawing", "Withdrawing liquidity from Meteora DLMM Pro on Solana…");
      const ledgerBefore = claimLedgerOf(position_address);
      const done = await runProClose({
        build: ({ minContextSlot = null }) => buildProClose({ ...proTarget(tracked, wallet, closeConnection), minContextSlot }),
        seenSlot: proSeenSlot(position_address),
        send: async (tx, rebuild) => {
          const { txHash, fee, feePromise, slot } = await sendCloseTx(closeConnection, tx, [wallet], "close:dlmmPro", positionPubKey, { ...closeSendOpts, rebuild });
          if (txHash) closeTxHashes.push(txHash);
          if (feePromise) closeFeePromises.push(feePromise); else closeGasLamports += fee;
          lastCloseSendSlot = slot ?? null;
          onProgress?.("confirming", `Solana confirmation received (${String(txHash || "").slice(0, 8)}…)`, { tx: txHash });
        },
        onPartial: onPartialClose, stopped: closeStopped,
        log: (m) => log("close_warn", `[DLMM_PRO] ${tracked.pool_name || position_address.slice(0, 8)}: ${m}`),
      });
      if (done.already_closed) log("close", `Position account ${position_address} does not exist on-chain. Skipping transactions.`);
      if (done.expected) Object.assign(pool, proPoolView(tracked, done.expected));
      closeExpectedBase = expectedBaseOf(done.expected);
      if (done.left_open) {
        // Only the free liquidity came out. The capital is booked, the row stays open, and the whole
        // close is tried again later (chain_blocked: the caller backs off).
        const proPool = proPoolView(tracked, done.expected);
        await bookProWithdrawal(tracked, done, { pool: proPool, txs: closeTxHashes, row: preCloseCachedPos, ledgerBefore });
        const error = `DLMM Pro: the liquidity was withdrawn but the position stays open: ${done.left_open.why}`;
        _proRefusals.delete(position_address);
        tellProOnce(tracked, "left_open", `Its free liquidity was withdrawn, but the position stays open: ${done.left_open.why}. A rule that still wants it closed tries again.`);
        return {
          success: false, chain_blocked: true, partial: "position_left_open", error, position: position_address, pool: poolAddress,
          pool_name: tracked.pool_name ?? null, txs: closeTxHashes, close_txs: closeTxHashes, base_mint: done.expected.token_x_mint,
          expected_base_tokens: done.left_open.withdraws.x + (done.left_open.withdraws.fees ? done.expected.fee_x : 0), expected_base_source: "position_account", close_slot: lastCloseSendSlot,
        };
      }
    } else try {
      const checkData = await pool.getPosition(positionPubKey);
      if (!checkData) {
        alreadyClosed = true;
        log("close", `Position account ${position_address} does not exist on-chain. Skipping transactions.`);
      }
    } catch (e) {
      const msg = String(e.message || "");
      if (msg.includes("not found") || msg.includes("does not exist") || msg.includes("owned by a different program")) {
        alreadyClosed = true;
        log("close", `Position account ${position_address} not found on-chain (${msg}). Skipping transactions.`);
      } else {
        log("close_warn", `Error checking position account existence: ${e.message}`);
      }
    }

    if (!pro && !alreadyClosed) {
      noteOwnPositionTx(position_address); // tx-unindexed guard: the close's transactions are the bot's own
      // ─── Step 1: Claim Fees (only when it cannot be skipped) ───
      // Step 2's removeLiquidity({shouldClaimAndClose:true}) claims the same fees
      // in-transaction, so a standalone claim first is redundant latency on the exit
      // path (median ~3.5 s; 15 s on Human-SOL and 36 s on HIGGS-SOL 2026-10-05, where
      // the claim expired while the price dumped ≈ 4 pp). Since 2026-10-05 every close
      // skips it (preCloseClaimDecision); fastCloseSkipClaim=false restores the claim on
      // automatic closes. A position with no liquidity left still claims before its
      // account is closed (Step 2, empty branch) — nothing is at risk there.
      const recentlyClaimed = tracked?.last_claim_at && (Date.now() - new Date(tracked.last_claim_at).getTime()) < 60_000;
      const claimDecision = preCloseClaimDecision({
        fastCloseSkipClaim: config.management.fastCloseSkipClaim,
        isManual, skipClaimArg: skip_claim === true, recentlyClaimed: !!recentlyClaimed,
      });
      const claimFeesNow = async () => {
        const positionData = await pool.getPosition(positionPubKey);
        const claimTxs = await pool.claimSwapFee({
          owner: wallet.publicKey,
          position: positionData,
        });
        if (claimTxs && claimTxs.length > 0) {
          for (const tx of claimTxs) {
            const { txHash: claimHash, fee: claimFee } = await sendAndConfirmWithRetry(closeConnection, tx, [wallet], "close:claimFees");
            claimTxHashes.push(claimHash);
            closeGasLamports += claimFee;
          }
          log("close", `Step 1 OK (claim only): ${claimTxHashes.join(", ")}`);
        }
      };
      try {
        if (claimDecision.skip) {
          log("close", `Step 1: Skipping claim — ${claimDecision.why}`);
        } else {
          log("close", `Step 1: Claiming fees for ${position_address}`);
          await claimFeesNow();
        }
      } catch (e) {
        log("close_warn", `Step 1 (Claim) failed or nothing to claim: ${e.message}`);
      }

      // ─── Step 2: Remove Liquidity & Close ──────────────────────
      let hasLiquidity = false;
      let closeFromBinId = -887272;
      let closeToBinId = 887272;
      try {
        const positionDataForClose = await pool.getPosition(positionPubKey);
        const processed = positionDataForClose?.positionData;
        if (processed) {
          closeExpectedBase = expectedCloseBaseTokens({ positionData: processed, decimals: pool.tokenX?.mint?.decimals });
          closeFromBinId = processed.lowerBinId ?? closeFromBinId;
          closeToBinId = processed.upperBinId ?? closeToBinId;
          const bins = Array.isArray(processed.positionBinData) ? processed.positionBinData : [];
          hasLiquidity = bins.some((bin) => new BN(bin.positionLiquidity || "0").gt(new BN(0)));
        }
      } catch (e) {
        log("close_warn", `Could not check liquidity state: ${e.message}`);
      }

      if (!closeExpectedBase) closeExpectedBase = expectedCloseBaseTokens({ cachedRow: preCloseCachedPos });
      if (hasLiquidity) {
        log("close", `Step 2: Removing liquidity and closing account`);
        onProgress?.("withdrawing", "Withdrawing liquidity from Meteora DLMM on Solana…");
        const closeTx = await pool.removeLiquidity({
          user: wallet.publicKey,
          position: positionPubKey,
          fromBinId: closeFromBinId,
          toBinId: closeToBinId,
          bps: new BN(10000),
          shouldClaimAndClose: true,
        });
        const closeTxs = Array.isArray(closeTx) ? closeTx : [closeTx];
        const merged = config.tx?.closeWideInOneTx === true && closeTxs.length > 1
          ? await mergedCloseTransaction({ pool, closeTx: closeTxs, position_address, bins: closeToBinId - closeFromBinId + 1 })
          : null;
        const rawBefore = merged ? (await closeConnection.getAccountInfo(positionPubKey, "confirmed").catch(() => null))?.data ?? null : null;
        const sendOne = async (tx) => {
          onProgress?.("withdrawing", "Submitting remove-liquidity transaction to Solana…");
          const { txHash, fee, feePromise, slot } = await sendCloseTx(closeConnection, tx, [wallet], "close:removeLiquidity", positionPubKey, closeSendOpts);
          if (txHash) closeTxHashes.push(txHash);
          if (feePromise) closeFeePromises.push(feePromise); else closeGasLamports += fee;
          lastCloseSendSlot = slot ?? null;
          onProgress?.("confirming", `Solana confirmation received (${String(txHash || "").slice(0, 8)}…)`, { tx: txHash });
        };
        await runCloseTxs({
          txs: closeTxs, merged, sendOne,
          notLanded: (sendErr) => closeProvablyNotLanded(sendErr, closeConnection, positionPubKey, rawBefore),
          onPartial: onPartialClose,
          stopped: closeStopped,
          log: (m) => log("close_warn", `[WIDE_CLOSE] ${position_address.slice(0, 8)}: ${m}`),
        });
      } else {
        log("close", `Step 2: No position liquidity detected, closing account`);
        if (claimDecision.skip && !recentlyClaimed) {
          // No removeLiquidity will run to claim in-transaction: claim before closing.
          try { await claimFeesNow(); } catch (e) { log("close_warn", `Claim before closing the empty account failed or nothing to claim: ${e.message}`); }
        }
        onProgress?.("withdrawing", "Closing empty position account on Solana…");
        const closeTx = await pool.closePosition({
          owner: wallet.publicKey,
          position: { publicKey: positionPubKey },
        });
        const { txHash, fee, feePromise, slot } = await sendCloseTx(closeConnection, closeTx, [wallet], "close:emptyAccount", positionPubKey, closeSendOpts);
        if (txHash) closeTxHashes.push(txHash);
        if (feePromise) closeFeePromises.push(feePromise); else closeGasLamports += fee;
        lastCloseSendSlot = slot ?? null;
        onProgress?.("confirming", `Solana confirmation received (${String(txHash || "").slice(0, 8)}…)`, { tx: txHash });
      }
    }
    const txHashes = [...claimTxHashes, ...closeTxHashes];
    // Reference for the exit-swap cost (executor → recordExitSwapOutcome): the pool's
    // active-bin price right after the close, i.e. the price the withdrawn base tokens are
    // valued at in the closed record. Non-blocking; null → the feed-based estimate is used.
    let exitRefPriceSol = null;
    const readExitRefPrice = async () => {
      try {
        if (pro) {
          if (String(pool.lbPair.tokenYMint) === WSOL_MINT) exitRefPriceSol = (await readProPoolState({ rpc: closeConnection, pool: poolAddress })).price;
          return;
        }
        const abClose = await pool.getActiveBin();
        exitRefPriceSol = exitRefPriceSolPerBase({
          activeId: abClose?.binId ?? pool.lbPair.activeId,
          binStep: pool.lbPair.binStep,
          decX: pool.tokenX?.mint?.decimals,
          decY: pool.tokenY?.mint?.decimals,
          quoteMint: pool.lbPair.tokenYMint.toString(),
        });
      } catch { /* non-blocking */ }
    };
    // Slot of the last close transaction: the after-close balance read is evaluated at or
    // after it (minContextSlot), so a node that has not seen the close refuses instead of
    // answering with the pre-close balance. Non-blocking.
    let closeSlot = null;
    const lastCloseTx = closeTxHashes[closeTxHashes.length - 1] || null;
    const readCloseSlot = async () => {
      if (!lastCloseTx) return;
      if (fastSettle && Number.isFinite(lastCloseSendSlot) && lastCloseSendSlot > 0) { closeSlot = lastCloseSendSlot; return; }
      try {
        const { value } = await closeConnection.getSignatureStatuses([lastCloseTx]);
        const slot = Number(value?.[0]?.slot);
        if (Number.isFinite(slot) && slot > 0) closeSlot = slot;
      } catch { /* non-blocking */ }
    };
    if (fastSettle) {
      await Promise.all([readExitRefPrice(), readCloseSlot()]);
    } else {
      await readExitRefPrice();
      await readCloseSlot();
    }
    const exitTokenHint = {
      expected_base_tokens: closeExpectedBase?.tokens ?? null,
      expected_base_source: closeExpectedBase?.source ?? null,
      close_slot: closeSlot,
    };
    // With deferred fee reads this is the part already known (the standalone claim, if any); the
    // rest is added below, before the first record that carries the gas.
    let close_gas_sol = closeGasLamports / 1e9;
    log("close", `Step 2 OK (close only): ${closeTxHashes.join(", ") || "none"}`);
    log("close", `SUCCESS txs: ${txHashes.join(", ")} | gas: ${closeFeePromises.length ? "read below" : `${close_gas_sol.toFixed(6)} SOL`}`);
    logExitTelemetry(exit_context, "tx_confirmed", {
      position: position_address,
      tx_confirmation_ms: Date.now() - closeStartedAtMs,
      tx_count: txHashes.length,
      route: "local",
      fast_settle: fastSettle,
    });
    // For auto-swap exits, give RPC a short moment to reflect balance; skip on manual/no-swap.
    // Efficiency review S3 (exitSwapEarly, default off): when the close's slot AND the expected base
    // tokens are known — together they make the swap's balance read wait for the close
    // (exit-swap-wait.js) — the sleep is skipped, the verification reads at the close's slot, and
    // the exit swap starts as soon as the account is verified closed, before the closed-PnL record
    // below. Either unknown: declined (logged), today's sequence.
    const successAtMs = Date.now();
    const exitSwapEarly = exitSwapEarlyEnabled(config.management);
    const earlyLabel = tracked?.pool_name || poolMeta.name || position_address.slice(0, 8);
    const earlyDecision = earlyExitSwapDecision({ exitSwapEarly, skipSwap: skip_swap, closeSlot, expectedBaseTokens: exitTokenHint.expected_base_tokens, refPriceSol: exitRefPriceSol });
    if (exitSwapEarly && !skip_swap && typeof on_close_landed === "function" && !earlyDecision.early) {
      log("close", earlyDeclinedLine(earlyLabel, earlyDecision.why));
    }
    const settleMs = settleSleepMs({ exitSwapEarly, skipSwap: skip_swap, isManual, closeSlot, expectedBaseTokens: exitTokenHint.expected_base_tokens, refPriceSol: exitRefPriceSol });
    // The exit-market baseline (exit_mcap / exit_tvl / exit_volume, read by the post-close probes'
    // exit_quality scoring). Key off / declined: read once, after the bookkeeping, as before. Early
    // path (S-C): started right before our own sale so it does not include our exit impact, and the
    // same promise is awaited at the same point below — one request per close either way. Never rejects.
    const fetchExitMarket = async () => {
      let exitMarket = {};
      try {
        const exitDetail = await fetchWithDeadline(`https://pool-discovery-api.datapi.meteora.ag/pools?page_size=1&filter_by=${encodeURIComponent(`pool_address=${poolAddress}`)}&timeframe=${encodeURIComponent(config.screening?.timeframe || "5m")}`, {}, { timeoutMs: EXIT_MARKET_TIMEOUT_MS, label: "Exit market row" }).then(r => r.json()).catch(() => null);
        const ep = exitDetail?.data?.[0];
        if (ep) {
          exitMarket = {
            exit_mcap: parseFloat(ep?.token_x?.market_cap) || null,
            exit_tvl: parseFloat(ep?.tvl ?? ep?.active_tvl) || null,
            exit_volume: parseFloat(ep?.volume) || null,
          };
        }
      } catch { /* non-blocking */ }
      return exitMarket;
    };
    const landed = await runPostLanding({
      sleepMs: settleMs,
      sleep: (ms) => new Promise(r => setTimeout(r, ms)),
      afterSleep: () => {
        markPositionsMutated();
        invalidatePositionPnlCache(position_address, {
          poolAddress,
          signatures: txHashes,
        });
      },
      // Key off / declined: today's reads (exit-swap-early.js verifyPositionClosed). Early path: at
      // the close's slot, so a node behind the close refuses instead of answering "still open".
      verifyClosed: () => verifyPositionClosed({
        conn: closeConnection,
        pubkey: positionPubKey,
        positionAddress: position_address,
        isManual,
        minContextSlot: earlyDecision.early ? closeSlot : null,
        getMyPositions,
        log,
      }),
      onUnconfirmed: () => {
        log("close_warn", `Close txs confirmed but position account ${position_address} still exists on-chain — not recording as closed`);
        return {
          success: false,
          status: "close_unconfirmed",
          error: "Close txs sent but position account still exists on-chain — verify/retry",
          position: position_address,
          pool: poolAddress,
          claim_txs: claimTxHashes,
          close_txs: closeTxHashes,
          txs: txHashes,
        };
      },
      markClosed: () => {
        recordClose(position_address, reason || "agent decision");
        _proRefusals.delete(position_address);
        invalidatePositionDiscovery(position_address);
        requestPositionDiscovery("local close");
      },
      // Early path only (runPostLanding calls it right before startExitSwap): the baseline read
      // goes out before our sale (S-C). Only for a tracked position — the only one that reads it.
      startBaseline: tracked ? fetchExitMarket : null,
      // The early swap's own wallet read refreshes the positions cache without this position:
      // keep its row for the cache fallback below (S3 review S2).
      beforeExitSwap: () => preCloseCachedPos || _positionsCache?.positions?.find(p => p.position === position_address) || null,
      // The executor's "after close" swap, with the same hint the result carries below (its
      // outcome is processed by the executor after this function returns, i.e. after the record).
      startExitSwap: (earlyDecision.early && typeof on_close_landed === "function")
        ? () => on_close_landed({
          position: position_address,
          pool: poolAddress,
          pool_name: tracked?.pool_name || poolMeta.name || null,
          base_mint: pool.lbPair.tokenXMint.toString(),
          exit_ref_price_sol: exitRefPriceSol,
          ...exitTokenHint,
        })
        : null,
      log,
      label: earlyLabel,
    });
    if (!landed.proceed) return landed.result;

    if (closeFeePromises.length) {
      // The reads started when each transaction was confirmed; by now they have had seconds.
      closeGasLamports += sumCloseFeesLamports(await Promise.all(closeFeePromises));
      close_gas_sol = closeGasLamports / 1e9;
      log("close", `Close gas: ${close_gas_sol.toFixed(6)} SOL (${closeFeePromises.length} fee read(s) taken after the landing)`);
    }

    // Record performance for learning
    if (tracked) {
      const deployedAt = new Date(tracked.deployed_at).getTime();
      const minutesHeld = Math.floor((Date.now() - deployedAt) / 60000);

      let minutesOOR = 0;
      if (tracked.out_of_range_since) {
        minutesOOR = Math.floor((Date.now() - new Date(tracked.out_of_range_since).getTime()) / 60000);
      }
      minutesOOR = Math.min(minutesHeld, totalOorMinutes(tracked, minutesOOR));

      const shouldRejectClosedPnl = (pct, closeReasonText) => {
        if (!Number.isFinite(pct)) return false;
        const reasonText = String(closeReasonText || "").toLowerCase();
        const stopLossTriggered = reasonText.includes("stop loss");
        // Meteora sometimes briefly reports absurd closed pnl while the record is settling.
        // Trust legitimate stop-loss disasters, but reject obviously unsettled outliers otherwise.
        return !stopLossTriggered && pct <= -90;
      };

      // Fetch closed PnL from API — authoritative source after withdrawal settles
      let pnlUsd = 0;
      let pnlTrueUsd = 0;
      let pnlSol = 0;
      let pnlPct = 0;
      let finalValueUsd = 0;
      let initialUsd = 0;
      let feesUsd = tracked.total_fees_claimed_usd || 0;
      let realizedPnlSource = "none";
      // Explicit dual-denominated values straight from the API (never
      // solMode-dependent) — used for honest ◎/$ display + record dual-write.
      let depSolTrue = 0, depUsdTrue = 0, feesSolTrue = 0, feesUsdTrue = 0;
      // A resumed close waits for Meteora's record: its live valuation is missing what already left.
      const maxClosedAttempts = resumedClose ? 6 : isManual ? (preCloseCachedPos ? 0 : 1) : (urgent ? 1 : 6);
      const closedSleepMs = (isManual || urgent) && !resumedClose ? 1000 : 5000;
      // S3: when the settle sleep was skipped for the early swap, the first closed-PnL read still
      // comes no earlier than 2 s after the landing (key off: 0, nothing waits here).
      const closedPnlHold = closedPnlHoldMs({ sleptMs: settleMs, skipSwap: skip_swap, isManual, successAtMs, nowMs: Date.now() });
      if (closedPnlHold > 0) await new Promise((r) => setTimeout(r, closedPnlHold));
      try {
        const closedUrl = `https://dlmm.datapi.meteora.ag/positions/${poolAddress}/pnl?user=${wallet.publicKey.toString()}&status=closed&pageSize=50&page=1`;
        const dlmmClosedEntry = async () => {
          const res = await observeFetch(closedUrl, fetch(closedUrl, { signal: AbortSignal.timeout(2500) }));
          return res.ok ? { ok: true, entry: ((await res.json()).positions || []).find(p => p.positionAddress === position_address) } : { ok: false };
        };
        const proClosedEntry = () => (async () => ({ ok: true, entry: await fetchProClosedRecord({ wallet: wallet.publicKey.toString(), pool: poolAddress, position: position_address, timeoutMs: 2500 }) }))().catch((e) => { log("close_warn", `DLMM Pro closed record failed: ${e.message}`); return { ok: false }; });
        for (let attempt = 0; attempt < maxClosedAttempts; attempt++) {
          const got = await (pro ? proClosedEntry() : dlmmClosedEntry());
          if (got.ok) {
            const posEntry = got.entry;
            if (posEntry) {
              const nextPnlUsd = safeNum(posEntry.pnlUsd);
              const nextPnlSol = getClosedPnlValue(posEntry, true);
              const nextPnlValue = config.management.solMode ? nextPnlSol : nextPnlUsd;
              const nextPnlPct = getClosedPnlPct(posEntry, config.management.solMode);
              const nextFinalValueUsd = parseFloat((config.management.solMode ? posEntry.allTimeWithdrawals?.total?.sol : posEntry.allTimeWithdrawals?.total?.usd) || 0);
              const nextInitialUsd = parseFloat((config.management.solMode ? posEntry.allTimeDeposits?.total?.sol : posEntry.allTimeDeposits?.total?.usd) || 0);
              const nextFeesUsd = parseFloat((config.management.solMode ? posEntry.allTimeFees?.total?.sol : posEntry.allTimeFees?.total?.usd) || 0) || feesUsd;

              const feeCheck = closedRecordFeesSettled(posEntry, {
                ledgerFeesSol: tracked?.total_fees_claimed_sol,
                unclaimedSol: config.management.solMode ? preCloseCachedPos?.unclaimed_fees_usd : null,
                minShare: attempt >= maxClosedAttempts - 1 ? 0.7 : 0.9,
              });
              if (shouldRejectClosedPnl(nextPnlPct, reason || tracked?.close_reason)) {
                log("close_warn", `Rejected unsettled closed PnL for ${position_address.slice(0, 8)} on attempt ${attempt + 1}/${maxClosedAttempts}: ${nextPnlPct.toFixed(2)}%`);
              } else if (!feeCheck.settled) {
                // The withdrawal is indexed before the fee claims are: accepting the record now books
                // the position without its fees (CLAUDIA-SOL 2026-10-04: −0.041 SOL at 6 s, −0.006 settled).
                log("close_warn", `Closed record for ${position_address.slice(0, 8)} not settled on attempt ${attempt + 1}/${maxClosedAttempts}: fees ◎${feeCheck.apiFeesSol.toFixed(4)} < expected ◎${feeCheck.expectedSol.toFixed(4)}`);
              } else {
                pnlTrueUsd    = nextPnlUsd;
                pnlSol        = nextPnlSol;
                pnlUsd        = nextPnlValue;
                pnlPct        = nextPnlPct;
                finalValueUsd = nextFinalValueUsd;
                initialUsd    = nextInitialUsd;
                feesUsd       = nextFeesUsd;
                depSolTrue    = parseFloat(posEntry.allTimeDeposits?.total?.sol || 0);
                depUsdTrue    = parseFloat(posEntry.allTimeDeposits?.total?.usd || 0);
                feesSolTrue   = parseFloat(posEntry.allTimeFees?.total?.sol || 0);
                feesUsdTrue   = parseFloat(posEntry.allTimeFees?.total?.usd || 0);
                realizedPnlSource = "closed_api";
                const curStr = config.management.solMode ? "SOL" : "USD";
                const prec = config.management.solMode ? 4 : 2;
                log("close", `Closed PnL from API: pnl=${pnlUsd.toFixed(prec)} ${curStr} (${pnlPct.toFixed(2)}%), withdrawn=${finalValueUsd.toFixed(prec)} ${curStr}, deposited=${initialUsd.toFixed(prec)} ${curStr}`);
                break;
              }
            } else {
              log("close_warn", `Position not found in status=closed response (attempt ${attempt + 1}/${maxClosedAttempts}) — may still be settling`);
            }
          }
          if (attempt < maxClosedAttempts - 1) await new Promise((r) => setTimeout(r, closedSleepMs));
        }
      } catch (e) {
        log("close_warn", `Closed PnL fetch failed: ${e.message}`);
      }
      // Fallback to pre-close cache snapshot if closed API had no data
      if (finalValueUsd === 0) {
        const cachedPos = cacheFallbackRow({ snapshot: landed.snapshot, preCloseCachedPos, liveRow: () => _positionsCache?.positions?.find(p => p.position === position_address) });
        if (cachedPos) {
          pnlTrueUsd    = cachedPos.pnl_true_usd ?? (config.management.solMode ? 0 : cachedPos.pnl_usd) ?? 0;
          pnlSol        = cachedPos.pnl_sol ?? (config.management.solMode ? cachedPos.pnl_usd : 0) ?? 0;
          pnlUsd        = config.management.solMode ? (cachedPos.pnl_usd ?? 0) : pnlTrueUsd;
          pnlPct        = cachedPos.pnl_pct   ?? 0;
          feesUsd       = (cachedPos.collected_fees_true_usd || 0) + (cachedPos.unclaimed_fees_true_usd || 0);
          initialUsd    = tracked.initial_value_usd || 0;
          if (initialUsd > 0) {
            // Keep fallback internally consistent using USD-only cached metrics.
            finalValueUsd = Math.max(0, initialUsd + pnlTrueUsd - feesUsd);
            if (!config.management.solMode) pnlPct = (pnlTrueUsd / initialUsd) * 100;
          } else {
            finalValueUsd = cachedPos.total_value_true_usd ?? cachedPos.total_value_usd ?? 0;
            initialUsd = Math.max(0, finalValueUsd + feesUsd - pnlTrueUsd);
          }
          // solMode: the legacy *_usd record fields carry SOL. The lines above build them from
          // real-USD figures, which booked urgent and manual closes (one closed-API attempt, so
          // they land here) with dollars in SOL fields — DUST-SOL 2026-10-03: pnl "◎-21.06"
          // for a −0.1774 SOL stop loss, and no deposit/fee dual-write.
          const fb = cacheFallbackRecordFields({
            solMode: !!config.management.solMode, cachedPos, pnlSol, pnlTrueUsd,
            feesUsdTrue: feesUsd, initialUsdTrue: initialUsd, capitalSol: tracked.amount_sol,
          });
          if (fb) {
            ({ pnlUsd, feesUsd, initialUsd, finalValueUsd, depSolTrue, depUsdTrue, feesSolTrue, feesUsdTrue } = fb);
          }
          log("close_warn", `Using cached pnl fallback because closed API has not settled yet`);
          realizedPnlSource = "cache_fallback";
        }
      }

      // Plan #15: adopted operator accounts are scored from adoption onward, not
      // over Meteora's whole account lifetime (44 such records carried +7.7 of the
      // ledger's +8.5 SOL for Aug 22–Sep 24 while the wallet lost 2.5 SOL).
      // 2026-10-07: the cache fallback is rebased too. Its pnl is the live valuation, which is
      // lifetime-based (balances + withdrawals + fees − Meteora's allTimeDeposits), and manual /
      // urgent closes nearly always land there.
      let adoptionLifetime = null;
      let adoptionRebaseSkipped = null;
      if (tracked?.adoption_basis && (realizedPnlSource === "closed_api" || realizedPnlSource === "cache_fallback")) {
        const fromCache = realizedPnlSource === "cache_fallback";
        const cachedForBasis = fromCache ? cacheFallbackRow({ snapshot: landed.snapshot, preCloseCachedPos, liveRow: () => _positionsCache?.positions?.find(p => p.position === position_address) }) : null;
        adoptionRebaseSkipped = adoptionRebaseSkipReason(tracked.adoption_basis, { fromCache, cachedPos: cachedForBasis });
        if (adoptionRebaseSkipped === "cache_not_lifetime") {
          log("close", `[ADOPTION_BASIS] ${position_address.slice(0, 8)} (cache fallback): cached valuation carries no Meteora lifetime deposits — already on the tracked capital, not rebased`);
        } else if (adoptionRebaseSkipped === "fresh_deposit_only") {
          // 2026-10-11: on every scoring source, not only the cache fallback (16 rebased
          // fresh-basis closes with a wallet figure: lifetime closer in 11, rebased in 1).
          log("close", `[ADOPTION_BASIS] ${position_address.slice(0, 8)}${fromCache ? " (cache fallback)" : ""}: basis is the initial deposit only (◎${Number(tracked.adoption_basis.deposits_sol).toFixed(4)}, no withdrawals or fees before adoption) — lifetime is the managed span, not rebased`);
        } else {
          const lifetimePnlSol = pnlSol;
          const rb = rebaseCloseToAdoption(tracked, {
            pnlSol, pnlTrueUsd, pnlUsd, pnlPct, feesUsd, initialUsd, finalValueUsd,
            depSolTrue, depUsdTrue, feesSolTrue, feesUsdTrue,
          }, {
            solMode: !!config.management.solMode,
            solPriceUsd: getSolPriceUsd(),
            lifetimeDepositsSol: fromCache ? Number(cachedForBasis.lifetime_deposits_sol) : null,
            lifetimeDepositsUsd: fromCache ? (Number(cachedForBasis.lifetime_deposits_usd) || 0) : null,
          });
          if (rb) {
            log("close", `[ADOPTION_BASIS] ${position_address.slice(0, 8)}${fromCache ? " (cache fallback)" : ""}: lifetime pnl ${lifetimePnlSol.toFixed(4)} SOL → since-adoption ${rb.pnlSol.toFixed(4)} SOL (${rb.pnlPct.toFixed(2)}% of ◎${rb.depSolTrue.toFixed(3)}; basis pnl ${rb.adoptionLifetime.basis_pnl_sol.toFixed(4)} @ ${rb.adoptionLifetime.basis_at}; pre-adoption ${rb.adj.pre_pnl_sol.toFixed(4)})`);
            adoptionLifetime = rb.adoptionLifetime;
            ({ pnlSol, pnlTrueUsd, pnlUsd, pnlPct, feesUsd, initialUsd, finalValueUsd, depSolTrue, depUsdTrue, feesSolTrue, feesUsdTrue } = rb);
          }
        }
      }

      // Re-ranged position (straddle or a Meteora-UI rebalance): Meteora's pnl % and deposits
      // sit on the re-deposit-inflated gross deposit base — score it on the capital.
      if (realizedPnlSource === "closed_api" && !adoptionLifetime && depSolTrue > 0) {
        const base = pnlPctBasisSol(tracked, depSolTrue);
        if (base > 0 && depSolTrue > base) {
          const s = base / depSolTrue;
          const meteoraPct = pnlPct;
          pnlPct = pnlPct / s;
          initialUsd = initialUsd * s;
          finalValueUsd = Math.max(0, initialUsd + pnlUsd - feesUsd);
          depSolTrue = base;
          depUsdTrue = depUsdTrue * s;
          log("close", `[CAPITAL_BASIS] ${position_address.slice(0, 8)}: pnl ${pnlSol.toFixed(4)} SOL = ${pnlPct.toFixed(2)}% of the ◎${base.toFixed(3)} capital (Meteora: ${meteoraPct.toFixed(2)}% of ◎${(base / s).toFixed(3)} gross deposits)`);
        }
      }

      // Own-flow basis offset: see applyFlowBasisOffset / state.settlePendingFlow.
      {
        const off = Number(tracked?.flow_basis_offset_sol);
        if (realizedPnlSource === "closed_api" && Number.isFinite(off) && off !== 0) {
          const offUsdRaw = Number(tracked?.flow_basis_offset_usd);
          const offUsd = Number.isFinite(offUsdRaw) ? offUsdRaw : 0;
          const before = pnlSol;
          pnlSol += off;
          pnlTrueUsd += offUsd;
          const solMode = !!config.management.solMode;
          pnlUsd += solMode ? off : offUsd;
          finalValueUsd += solMode ? off : offUsd;
          if (solMode ? depSolTrue > 0 : depUsdTrue > 0) pnlPct += solMode ? (off / depSolTrue) * 100 : (offUsd / depUsdTrue) * 100;
          log("close", `[FLOW_BASIS] ${position_address.slice(0, 8)}: Meteora pnl ${before.toFixed(4)} SOL ${off >= 0 ? "+" : "−"} ◎${Math.abs(off).toFixed(4)} own-flow basis = ${pnlSol.toFixed(4)} SOL (${pnlPct.toFixed(2)}%)`);
        }
      }

      logExitTelemetry(exit_context, "realized", {
        position: position_address,
        realized_pnl_pct: pnlPct,
        realized_pnl_sol: pnlSol,
        realized_pnl_usd: pnlTrueUsd,
        source: realizedPnlSource,
        realized_at_ms: Date.now() - closeStartedAtMs,
      });

      updateClosedPositionPnL(position_address, pnlPct, pnlUsd, feesUsd, pnlSol, pnlTrueUsd);

      const closeBaseMint = pool.lbPair.tokenXMint.toString();
      const signalSnapshot = resolvePerformanceSignalSnapshot({
        poolAddress,
        baseMint: closeBaseMint,
        tracked,
      });

      // S-C: the early path's baseline read was started before our sale; await that same promise.
      const exitMarket = landed.baseline ? await landed.baseline : await fetchExitMarket();

      if (closeAlreadyRecorded(tracked)) log("close_warn", `${tracked.pool_name || position_address.slice(0, 8)}: this close is already in the performance records — no second record`);
      else await recordPerformance(closePositionPerfRecord({
        tracked, position_address, poolAddress, poolMeta, closeBaseMint, pnlSol, pnlTrueUsd, feesSolTrue,
        feesUsdTrue, depSolTrue, depUsdTrue, adoptionLifetime, realizedPnlSource, adoptionRebaseSkipped,
        feesUsd, finalValueUsd, initialUsd, minutesHeld, minutesOOR, reason, signalSnapshot, close_gas_sol,
        exitSwapEarly: landed.exit_swap_started === true,
        exitMarket,
      }));
      startHoldLimitBounceFollowerAfterClose(tracked, position_address, poolAddress, reason); // log only; schedules a timer, never awaited

      appendDecision({
        type: "close",
        actor: "MANAGER",
        pool: poolAddress,
        pool_name: tracked.pool_name || poolMeta.name || poolAddress.slice(0, 8),
        position: position_address,
        summary: `Closed at ${pnlPct.toFixed(2)}%`,
        reason: reason || "agent decision",
        risks: [
          minutesOOR > 0 ? `out of range ${minutesOOR}m` : null,
          tracked.volatility != null ? `volatility ${tracked.volatility}` : null,
        ].filter(Boolean),
        metrics: {
          pnl_usd: pnlUsd,
          pnl_pct: pnlPct,
          fees_usd: feesUsd,
          minutes_held: minutesHeld,
          gas_cost_sol: close_gas_sol,
          total_gas_sol: (tracked.total_gas_sol ?? tracked.gas_cost_sol ?? 0) + close_gas_sol,
          net_pnl_sol: pnlSol - ((tracked.total_gas_sol ?? tracked.gas_cost_sol ?? 0) + close_gas_sol),
        },
      });

      return {
        success: true,
        position: position_address,
        pool: poolAddress,
        pool_name: tracked.pool_name || poolMeta.name || null,
        claim_txs: claimTxHashes,
        close_txs: closeTxHashes,
        txs: txHashes,
        pnl_usd: pnlUsd,
        pnl_sol: pnlSol,
        pnl_pct: pnlPct,
        deployed_usd: initialUsd,
        deployed_sol: tracked.amount_sol || 0,
        fees_usd: feesUsd,
        // Explicit dual-denominated fields (never solMode-dependent):
        pnl_usd_true: pnlTrueUsd,
        deployed_sol_true: depSolTrue || tracked.amount_sol || 0,
        deployed_usd_true: depUsdTrue || null,
        fees_sol_true: feesSolTrue || null,
        fees_usd_true: feesUsdTrue || null,
        peak_pnl_pct: tracked.peak_pnl_pct ?? null,
        hold_time: minutesHeld,
        strategy: tracked.strategy || "unknown",
        reason: reason || "agent decision",
        base_mint: closeBaseMint,
        asset_mints: [pool.lbPair.tokenXMint.toString(), pool.lbPair.tokenYMint.toString()],
        gas_cost_sol: close_gas_sol,
        total_gas_sol: (tracked.total_gas_sol ?? tracked.gas_cost_sol ?? 0) + close_gas_sol,
        exit_ref_price_sol: exitRefPriceSol,
        ...exitTokenHint,
        ...(landed.exit_swap_started === true ? { exit_swap_early: true } : {}),
      };
    }

    appendDecision({
      type: "close",
      actor: "MANAGER",
      pool: poolAddress,
      pool_name: poolMeta.name || poolAddress.slice(0, 8),
      position: position_address,
      summary: "Closed position",
      reason: reason || "agent decision",
      metrics: {},
    });

    return {
      success: true,
      position: position_address,
      pool: poolAddress,
      pool_name: poolMeta.name || null,
      claim_txs: claimTxHashes,
      close_txs: closeTxHashes,
      txs: txHashes,
      base_mint: pool.lbPair.tokenXMint.toString(),
      asset_mints: [pool.lbPair.tokenXMint.toString(), pool.lbPair.tokenYMint.toString()],
      exit_ref_price_sol: exitRefPriceSol,
      ...exitTokenHint,
      ...(landed.exit_swap_started === true ? { exit_swap_early: true } : {}),
    };
  } catch (error) {
    log("close_error", error.message);
    const refusal = !pro || tracked.closed ? null : error.code && error.words ? error
      : customErrorOf(error) != null ? { code: `program:${customErrorOf(error)}`, words: `Meteora's program refuses it (error ${customErrorOf(error)})` } : null;
    const refused = refusal ? (_proRefusals.get(position_address) ?? 0) + 1 : 0;
    if (refusal) _proRefusals.set(position_address, refused);
    if (refusal && (refusal.chain_blocked || refused >= PRO_REFUSALS_BEFORE_BACKOFF)) {
      // Trying again at once cannot help, or has not helped twice: one message per reason, and the caller backs off.
      tellProOnce(tracked, refusal.emptied ? "left_open" : refusal.code, `It cannot be closed now: ${refusal.words}. A rule that still wants it closed tries again.`);
      return { success: false, chain_blocked: true, error: error.message, position: position_address };
    }
    // Closed (only the bookkeeping failed) or untracked: neither resumed nor stopped, the plain error.
    if (!tracked || tracked.closed) return { success: false, error: error.message };
    const half = tracked.close_in_progress;
    // Also a stop while the transaction that failed was being sent.
    const operatorStopped = !half && (stoppedByOperator || (hadMarker && closeStoppedByOperator(position_address, { callStartedMs: closeStartedAtMs, hadMarker })));
    if (!half && !operatorStopped) return { success: false, error: error.message };
    const counts = half ?? partial ?? resumedClose;
    if (!counts) return { success: false, error: `${error.message} — the operator stopped the close before any of it landed` };
    const { landed, total } = counts;
    return { success: false, error: `${error.message} — ${landed} of ${total} close transactions landed; ${half ? "the bot finishes the close on its next pass" : "the operator stopped the close, the rest is kept"}` };
  }
}

/**
 * Rebalance a position into a fresh active bin range (zero-swap re-centering).
 *
 * 1. Closes the old position account (removing all liquidity, claiming fees, recovering rent).
 * 2. Reads the returned Token X and Token Y (or SOL) balances.
 * 3. Centers a new single-account bin range (<= 69 total bins) around the current active bin.
 * 4. Initializes a new position account and deposits the tokens in the target strategy (e.g. Curve or Spot).
 * 5. Updates state tracking, carrying over fee totals and incrementing rebalance_count.
 */
export async function rebalancePosition(args) {
  const venueProblem = reRangeVenueProblem(args.position_address);
  if (venueProblem) return rebalanceRefused(args, !!args.straddle, venueProblem, null);
  const inPlace = !!args.straddle && args.in_place !== false;
  return _positionOps.run(normalizeMint(args.position_address), inPlace ? "straddle" : "rebalance", () => rebalancePositionUnchecked(args), (error, kind) => rebalanceRefused(args, !!args.straddle, error, kind));
}

/** Re-ranging exists on DLMM only: why it must not start, or null. */
function reRangeVenueProblem(address) {
  const addr = normalizeMint(address);
  return isProPosition(getTrackedPosition(addr)) || proSeen(addr) ? proRefusal("Rebalance") : null;
}

/** Refused because another operation runs on the position. The shape of a straddle that sent nothing: the caller keeps the position (straddleFailureNextStep). */
function rebalanceRefused(args, straddle, error, kind) {
  log("rebalance_warn", `${normalizeMint(args.position_address).slice(0, 8)}: ${error}`);
  return {
    success: false, rebalanced: false, error, operation_in_flight: kind, position: normalizeMint(args.position_address),
    in_place: straddle, position_intact: true, closed_leg: false, changed: false, stage: "init",
  };
}

async function rebalancePositionUnchecked({
  position_address,
  target_strategy = "curve",
  bins_below = 35,
  bins_above = 34,
  reason = "autonomous rebalance",
  _operator_override = false,
  // Harvest → straddle: after the close, swap `straddle_ratio` of the leg's SOL
  // proceeds into base so the new range can be two-sided around the price.
  straddle = false,
  straddle_ratio = 0.5,
  straddle_max_impact_pct = 3,
  lane = null,
  in_place = true,
  // In-place straddle over a chosen range (straddle-decision.js, 2026-12-27): SOL bins under and
  // token bins over the active bin. Absent = the account's own width, split in half.
  straddle_bins_below = null,
  straddle_bins_above = null,
}) {
  position_address = normalizeMint(position_address);
  // One shape normaliser (bin-shape.js, 2026-12-18): an unknown word used to become curve here.
  const shapeArg = parseShape(target_strategy, { fallback: "curve", what: "target_strategy" });
  if (!shapeArg.ok) return { success: false, rebalanced: false, error: shapeArg.error, position: position_address };
  target_strategy = shapeArg.shape;
  const tracked = getTrackedPosition(position_address);
  if (straddle && in_place !== false) {
    return straddlePositionInPlaceUnchecked({ position_address, target_strategy, straddle_ratio, straddle_max_impact_pct, straddle_bins_below, straddle_bins_above, reason, _operator_override });
  }
  if (tracked?.hold_mode === true && _operator_override !== true) {
    const blockReason = "Position is On Hold; automatic rebalances are disabled. Use /unhold or /rebalance to override.";
    log("safety_block", `rebalance_position blocked for ${position_address}: ${blockReason}`);
    return { success: false, blocked: true, reason: blockReason, position: position_address };
  }

  // Ensure total bin span does not exceed single-account limit (70 bins total = 69 bins span)
  let bBelow = Math.max(0, Math.floor(Number(bins_below ?? 35)));
  let bAbove = Math.max(0, Math.floor(Number(bins_above ?? 34)));
  if (bBelow + bAbove > 69) {
    const total = bBelow + bAbove;
    const ratioBelow = bBelow / total;
    bBelow = Math.min(69, Math.floor(69 * ratioBelow));
    bAbove = Math.min(69 - bBelow, bAbove);
    if (bBelow + bAbove > 69) {
      bBelow = 69 - bAbove;
    }
  }

  // For two-sided rebalance distributions (both sides > 0), prevent extreme asymmetric bin skew (e.g. 68 below, 1 above).
  // Intentional single-sided ladders (where one side is 0, e.g. autonomous roll-ups) are preserved.
  if (bBelow > 0 && bAbove > 0 && bBelow + bAbove >= 50) {
    if (bAbove < 10 || bBelow < 10) {
      log("rebalance_warn", `Extreme asymmetric rebalance bins detected (${bBelow} below, ${bAbove} above). Normalizing to balanced [35, 34].`);
      bBelow = 35;
      bAbove = 34;
    }
  }

  if (process.env.DRY_RUN === "true") {
    return {
      dry_run: true,
      rebalanced: false,
      would_rebalance: {
        position_address,
        target_strategy,
        bins_below: bBelow,
        bins_above: bAbove,
        total_bins: bBelow + bAbove + 1,
        reason,
      },
      message: "DRY RUN — no transaction sent",
    };
  }

  // Read by the catch below, so declared outside the try (2026-12-01: declared inside it
  // since 7eff4d0, they were undefined names there and the handler threw a ReferenceError).
  let closedAtStep1 = false;
  let straddleBought = false;
  let preXForUnwind = 0;
  try {
    const { StrategyType } = await getDLMM();
    const wallet = getWallet();
    const poolAddress = await lookupPoolForPosition(position_address, wallet.publicKey.toString());
    const pool = await getPool(poolAddress);
    const positionPubKey = new PublicKey(position_address);

    // The close-and-reopen straddle buys the base side with SOL after the close; in a pool
    // not quoted in SOL that would be sized on the wrong token. Refused before anything is
    // sent (the in-place variant has the same check).
    if (straddle && pool.lbPair.tokenYMint.toString() !== config.tokens.SOL) {
      return { success: false, rebalanced: false, error: "straddle supports SOL-quoted pools only" };
    }

    const positionData = await pool.getPosition(positionPubKey);
    const processed = positionData?.positionData;
    if (!processed) {
      return { success: false, error: "Position account not found on-chain for rebalance." };
    }

    const lowerBinId = processed.lowerBinId;
    const upperBinId = processed.upperBinId;
    const bins = Array.isArray(processed.positionBinData) ? processed.positionBinData : [];
    const hasLiquidity = bins.some((bin) => new BN(bin.positionLiquidity || "0").gt(new BN(0)));

    // Capture pre-close valuation snapshot for old position before liquidity is removed
    const cachedPos = _positionsCache?.positions?.find((p) => p.position === position_address);
    let pnlTrueUsd = cachedPos?.pnl_true_usd ?? (config.management?.solMode ? 0 : cachedPos?.pnl_usd) ?? null;
    let pnlSol = cachedPos?.pnl_sol ?? (config.management?.solMode ? cachedPos?.pnl_usd : 0) ?? null;
    let pnlUsd = config.management?.solMode ? (cachedPos?.pnl_usd ?? null) : pnlTrueUsd;
    let pnlPct = cachedPos?.pnl_pct ?? null;
    let finalValueUsd = cachedPos?.total_value_true_usd ?? cachedPos?.total_value_usd ?? null;

    if (pnlTrueUsd == null) {
      try {
        const { getPoolMemory } = await import("../pool-memory.js");
        const pm = getPoolMemory(poolAddress);
        const snap = pm?.snapshots?.filter((s) => s.position === position_address)?.pop();
        if (snap) {
          pnlTrueUsd = snap.pnl_true_usd ?? snap.pnl_usd ?? null;
          pnlUsd = config.management?.solMode ? (snap.pnl_usd ?? null) : pnlTrueUsd;
          pnlSol = snap.pnl_usd != null && config.management?.solMode ? snap.pnl_usd : null;
          pnlPct = snap.pnl_pct ?? null; // SOL basis, same as cachedPos.pnl_pct above
          finalValueUsd = snap.total_value_usd ?? null;
        }
      } catch (_) {}
    }

    let rebalanceGasLamports = 0;
    const txHashes = [];
    // exitRulesAlwaysOn: what this leg returned is read from its own transactions (closes run beside a rebalance).
    const closeTxs = [];
    let straddleSpentSol = 0;
    const legSol = (measured) => (walletOps.enforced() ? ownSolProceeds({ txs: closeTxs, measured: measured + straddleSpentSol, expected: Number(preValueSol) > 0 ? Number(preValueSol) : NaN }) - straddleSpentSol : measured);

    // Plan #15 item 3: proceeds-only sizing. Snapshot the wallet BEFORE the close so
    // the re-deposit can be sized from what this leg actually returned (the old
    // code re-deposited the wallet-wide base balance + all free SOL, capped to the
    // root basis only when one resolved — with two positions open, a rebalance of
    // one could absorb the other's slot capital). Refuse before closing anything
    // when no capital basis can be established at all.
    const { getWalletBalances: getWalletBalancesPre } = await import("./wallet.js");
    const preBalances = await getWalletBalancesPre({});
    // getWalletBalances does not throw when its read fails: it answers { sol: 0, tokens: [],
    // error }. Read as a snapshot that is preX = 0, so step 2 would deposit the wallet's WHOLE
    // balance of the base mint and a failed straddle would sell all of it (2026-12-01). Refused
    // here, before step 1 sends anything.
    const preSnapshotProblem = rebalanceSnapshotProblem(preBalances);
    if (preSnapshotProblem) {
      const msg = rebalanceSnapshotRefusal(preSnapshotProblem);
      log("rebalance_warn", `${position_address.slice(0, 8)}: ${msg}`);
      return { success: false, rebalanced: false, error: msg };
    }
    const preSol = Number(preBalances?.sol || 0);
    const preBaseMint = pool.lbPair.tokenXMint.toString();
    const preX = Number(preBalances?.tokens?.find((t) => t.mint === preBaseMint)?.balance ?? 0);
    preXForUnwind = preX;
    const { resolveRootInitialBasis: resolveRootPre } = await import("../state.js");
    const rootBasisPre = resolveRootPre(tracked);
    const rootSolPre = Number(rootBasisPre?.sol || tracked?.root_initial_sol || tracked?.amount_sol || 0);
    const preValueSol = config.management?.solMode ? Number(cachedPos?.total_value_usd) : null; // solMode: this field carries SOL
    if (!(rootSolPre > 0) && !(preValueSol > 0)) {
      log("rebalance_warn", `Refusing rebalance of ${position_address.slice(0, 8)}: no capital basis (root basis and pre-close valuation both unknown) — would have re-deposited the whole wallet`);
      return { success: false, rebalanced: false, error: "Refusing rebalance: no capital basis to size the re-deposit (would re-deposit the whole wallet)." };
    }

    // Step 1: Remove liquidity & close old position account (recovers account rent)
    noteOwnPositionTx(position_address); // tx-unindexed guard: the rebalance's transactions are the bot's own
    if (hasLiquidity) {
      log("rebalance", `Rebalance step 1: removing liquidity and closing account ${position_address}`);
      const removeTx = await pool.removeLiquidity({
        user: wallet.publicKey,
        position: positionPubKey,
        fromBinId: lowerBinId ?? -887272,
        toBinId: upperBinId ?? 887272,
        bps: new BN(10000),
        shouldClaimAndClose: true,
      });
      for (const tx of Array.isArray(removeTx) ? removeTx : [removeTx]) {
        const { txHash, fee, tx: landedTx } = await sendAndConfirmWithRetry(getConnection(), tx, [wallet], "rebalance:removeLiquidity", undefined, walletOps.enforced() ? { keepTx: true } : undefined);
        closeTxs.push(landedTx);
        txHashes.push(txHash);
        rebalanceGasLamports += fee;
      }
    } else {
      log("rebalance", `Rebalance step 1: closing empty position account ${position_address}`);
      const closeTx = await pool.closePosition({
        owner: wallet.publicKey,
        position: { publicKey: positionPubKey },
      });
      for (const tx of Array.isArray(closeTx) ? closeTx : [closeTx]) {
        const { txHash, fee, tx: landedTx } = await sendAndConfirmWithRetry(getConnection(), tx, [wallet], "rebalance:closeEmpty", undefined, walletOps.enforced() ? { keepTx: true } : undefined);
        closeTxs.push(landedTx);
        txHashes.push(txHash);
        rebalanceGasLamports += fee;
      }
    }

    // Allow on-chain balances and rent to settle
    await new Promise((r) => setTimeout(r, 4000));
    markPositionsMutated();
    closedAtStep1 = true;

    // Step 1b (straddle): buy the base side with part of the proceeds so step 2 can
    // deposit a two-sided range. Proceeds-only, impact-capped against the pool's own
    // active-bin price, fail-closed (any doubt → cash out, never a naked buy).
    if (straddle) {
      const wm = await import("./wallet.js");
      const b0 = await wm.getWalletBalances({});
      const straddleBaseMint = pool.lbPair.tokenXMint.toString();
      const proceedsSol = legSol(Math.max(0, Number(b0.sol || 0) - preSol)) || Math.max(0, Number(preValueSol) || 0);
      const capSol = rootSolPre > 0 ? Math.min(rootSolPre, proceedsSol) : proceedsSol;
      const ratio = Math.min(0.8, Math.max(0.2, Number(straddle_ratio) || 0.5));
      const swapSol = Math.floor(capSol * ratio * 1e4) / 1e4;
      if (!(swapSol >= 0.05)) throw new StraddleAbort(`proceeds ◎${capSol.toFixed(4)} too small to split`);
      const quote = await wm.getSwapQuote({ input_mint: config.tokens.SOL, output_mint: straddleBaseMint, amount: swapSol }).catch((e) => ({ error: e.message }));
      const ab0 = await pool.getActiveBin();
      const solPerBase = Number(ab0?.pricePerToken ?? ab0?.price);
      const mintInfo0 = await getConnection().getParsedAccountInfo(new PublicKey(straddleBaseMint));
      const dec0 = mintInfo0.value?.data?.parsed?.info?.decimals ?? 9;
      const outBase = quote?.out_amount != null ? Number(quote.out_amount) / Math.pow(10, dec0) : null;
      const expectedBase = solPerBase > 0 ? swapSol / solPerBase : null;
      const impactPct = outBase != null && expectedBase > 0 ? (1 - outBase / expectedBase) * 100 : null;
      if (impactPct == null || impactPct > Number(straddle_max_impact_pct)) {
        throw new StraddleAbort(buyImpactAbortReason(impactPct, straddle_max_impact_pct, quote));
      }
      const sw = await wm.swapToken({ input_mint: config.tokens.SOL, output_mint: straddleBaseMint, amount: swapSol, slippage_bps: 300 });
      if (!sw || sw.error || sw.success === false) throw new StraddleAbort(`buy swap failed: ${sw?.error || "unknown"}`);
      straddleBought = true;
      straddleSpentSol = swapSol;
      log("rebalance", `[STRADDLE] ${tracked?.pool_name || position_address.slice(0, 8)}: bought ~${outBase.toFixed(4)} base with ◎${swapSol.toFixed(4)} of ◎${capSol.toFixed(4)} proceeds (quoted impact ${impactPct.toFixed(2)}%) for a two-sided ${target_strategy} range`);
      await new Promise((r) => setTimeout(r, 3000));
    }

    // Step 2: Read current available balances for pool tokens
    const baseMint = pool.lbPair.tokenXMint.toString();
    const quoteMint = pool.lbPair.tokenYMint.toString();
    const mintInfoX = await getConnection().getParsedAccountInfo(new PublicKey(baseMint));
    const decX = mintInfoX.value?.data?.parsed?.info?.decimals ?? 9;
    const mintInfoY = await getConnection().getParsedAccountInfo(new PublicKey(quoteMint));
    const decY = mintInfoY.value?.data?.parsed?.info?.decimals ?? 9;

    const { getWalletBalances } = await import("./wallet.js");
    const balances = await getWalletBalances({});
    // The close has landed: a failed read here is not "zero tokens returned" — it goes to the
    // failure handler (leg marked closed, a straddle's bought base sold back).
    const postCloseProblem = rebalanceSnapshotProblem(balances);
    if (postCloseProblem) {
      throw new Error(`Wallet balance read after the close failed (${postCloseProblem}) — the tokens the close returned could not be measured; nothing re-deposited`);
    }
    const tokenXBal = balances.tokens?.find((t) => t.mint === baseMint);
    // Proceeds-only: only the base tokens this close returned, never the wallet's
    // whole balance of the mint (guard-deferred / dust remainders stay out).
    const tokenXAmount = Math.max(0, Number(tokenXBal?.balance ?? 0) - preX);

    const isQuoteSol = quoteMint === config.tokens.SOL;
    let quoteAmount = 0;
    if (isQuoteSol) {
      const maxAvailableSol = Math.max(0, balances.sol - Number(config.management?.gasReserve ?? 0.05));
      const rootSol = rootSolPre;
      const solDelta = Math.max(0, legSol(Number(balances.sol || 0) - preSol));
      // What this leg returned in SOL (measured), falling back to the pre-close
      // valuation when the delta is unreadable (e.g. balance read lag).
      const legProceedsSol = solDelta > 0 ? solDelta : Math.max(0, Number(preValueSol) || 0);
      const capSol = rootSol > 0 ? Math.min(rootSol, legProceedsSol) : legProceedsSol;
      quoteAmount = Math.min(maxAvailableSol, capSol);
      log(
        "rebalance",
        `Rebalance sizing (proceeds-only): leg returned ◎${solDelta.toFixed(4)} SOL` +
          `${solDelta <= 0 ? ` (unreadable → pre-close value ◎${(Number(preValueSol) || 0).toFixed(4)})` : ""}` +
          `, root basis ◎${rootSol.toFixed(4)}, free ◎${maxAvailableSol.toFixed(4)} → re-deposit ◎${quoteAmount.toFixed(4)}` +
          ` + ${tokenXAmount} base (wallet held ${preX} before the close)`
      );
    } else {
      const tokenYBal = balances.tokens?.find((t) => t.mint === quoteMint);
      quoteAmount = Number(tokenYBal?.balance ?? 0);
    }

    const totalXLamports = new BN(Math.floor(tokenXAmount * Math.pow(10, decX)));
    const totalYLamports = new BN(Math.floor(quoteAmount * Math.pow(10, decY)));

    if (totalXLamports.isZero() && totalYLamports.isZero()) {
      // Thrown, not returned (2026-12-01): the old account is already closed, so this must go
      // through the failure handler (marks the leg closed, returns closed_leg: true). A plain
      // return read as "refused before the close" and the straddle router then sent
      // close_position for an account that no longer exists.
      throw new Error("Zero token balances available to re-deposit after close.");
    }

    // Step 3: Compute new active bin and bin range (centered around active bin), build and send.
    // Price tolerance (deploy-slippage.js, 2026-12-21): the pool state is refreshed inside each
    // build, so the range and the `activeId` the SDK sends are the same fresh bin. The old leg
    // is already closed here, so a refusal by the bin tolerance gets ONE rebuild around the new
    // active bin (same position keypair: had the first transaction landed after all, the second
    // would fail at initializePosition instead of depositing twice) before the failure handler.
    const strategyType = strategyTypeOf(target_strategy, StrategyType);
    const newPosition = Keypair.generate();
    const newPositionAddress = newPosition.publicKey.toString();
    const deploySlippagePct = deploySlippagePctFrom(config.tx?.deploySlippagePct);
    let redepositLanded = 0;
    // Set by each build (the last one is what was sent): the range, its active bin, the transaction.
    let activeBin, minBinId, maxBinId, deployedSides, addTx;
    const buildRedeposit = async () => {
      activeBin = { binId: await refreshedActiveBinId(pool) };
      minBinId = activeBin.binId - bBelow;
      maxBinId = activeBin.binId + bAbove;
      // Single-sided edge cases: the whole width goes to the one side that holds tokens.
      // The recorded bins_below / bins_above are what was deployed (rebalanceDeployedSides),
      // not the requested 35 / 34 (2026-12-18).
      if (totalXLamports.gt(new BN(0)) && totalYLamports.isZero()) {
        minBinId = activeBin.binId;
        maxBinId = activeBin.binId + Math.min(69, bAbove + bBelow);
      } else if (totalXLamports.isZero() && totalYLamports.gt(new BN(0))) {
        minBinId = activeBin.binId - Math.min(69, bAbove + bBelow);
        maxBinId = activeBin.binId;
      }
      deployedSides = rebalanceDeployedSides({ minBinId, maxBinId, activeBinId: activeBin.binId });
      log("rebalance", `Rebalance step 2: deploying new position account ${minBinId}..${maxBinId} (${target_strategy})`);
      log("rebalance", toleranceLogLine({ pct: deploySlippagePct, binStep: pool.lbPair.binStep, activeBin: activeBin.binId, what: "rebalance re-deposit" }));
      addTx = await pool.initializePositionAndAddLiquidityByStrategy({
        positionPubKey: newPosition.publicKey,
        user: wallet.publicKey,
        totalXAmount: totalXLamports,
        totalYAmount: totalYLamports,
        strategy: { maxBinId, minBinId, strategyType },
        slippage: deploySlippagePct, // PERCENT of price; activeId = the refreshed lbPair's
      });
    };
    try {
      await depositWithToleranceRebuild({
        build: buildRedeposit,
        send: async () => {
          for (const tx of Array.isArray(addTx) ? addTx : [addTx]) {
            const { txHash, fee } = await sendAndConfirmWithRetry(getConnection(), tx, [wallet, newPosition], "rebalance:initAndAdd");
            redepositLanded++;
            txHashes.push(txHash);
            rebalanceGasLamports += fee;
          }
        },
        landedCount: () => redepositLanded,
        log: (m) => log("rebalance_warn", `Rebalance re-deposit: ${m}`),
      });
    } catch (redepositErr) {
      if (isBinSlippageToleranceError(redepositErr)) {
        // Still refused after the rebuild: name it for the failure handler's message.
        const refusal = binSlippageRefusalText({ pct: deploySlippagePct, binStep: pool.lbPair.binStep, what: "Rebalance re-deposit" });
        const named = new Error(`${refusal} (after one rebuild)`);
        named.cause = redepositErr;
        for (const k of ["confirmedSignature", "attemptSignatures", "attemptSignaturesComplete"]) if (redepositErr?.[k] !== undefined) named[k] = redepositErr[k];
        throw named;
      }
      throw redepositErr;
    }

    const rebalance_gas_sol = rebalanceGasLamports / 1e9;

    // Step 4: State Transition & Bookkeeping
    const { rebalancePositionState } = await import("../state.js");
    // Plan #15: snapshot the closed leg BEFORE the state transition mutates the row,
    // so it can get its own perf record once Meteora's closed API settles.
    const closedLegSnapshot = tracked ? { ...tracked } : null;
    const newPosRecord = rebalancePositionState({
      old_position_address: position_address,
      new_position_address: newPositionAddress,
      new_bin_range: { min: minBinId, max: maxBinId, active: activeBin.binId, ...deployedSides },
      new_strategy: target_strategy,
      amount_sol: quoteAmount,
      amount_x: tokenXAmount,
      active_bin: activeBin.binId,
      reason,
      exit_pnl_usd: pnlUsd,
      exit_pnl_true_usd: pnlTrueUsd,
      exit_pnl_pct: pnlPct,
      exit_pnl_sol: pnlSol,
      final_value_usd: finalValueUsd,
      lane: lane ?? (straddle ? "straddle" : null),
    });

    appendDecision({
      type: "rebalance",
      actor: "MANAGER",
      pool: poolAddress,
      pool_name: tracked?.pool_name || poolAddress.slice(0, 8),
      position: newPositionAddress,
      summary: `Rebalanced ${position_address} -> ${newPositionAddress} (${minBinId}..${maxBinId})`,
      reason,
      metrics: {
        gas_cost_sol: rebalance_gas_sol,
        old_position: position_address,
        new_position: newPositionAddress,
        rebalance_count: newPosRecord?.rebalance_count ?? 1,
      },
    });

    log("rebalance", `SUCCESS rebalance ${position_address} -> ${newPositionAddress}: ${txHashes.join(", ")} | gas: ${rebalance_gas_sol.toFixed(6)} SOL`);
    requestPositionDiscovery("rebalance");

    // Plan #15: rebalance-closed legs never reached recordPerformance, so the
    // learning engine, exit-quality stats and the wallet-truth reconciliation were
    // blind to every leg of every chain (33 chains, ≈ −4 SOL net, Sep 13–24).
    // Fire-and-forget: waits for the closed API to settle, never blocks the return.
    if (closedLegSnapshot) {
      recordRebalanceLegPerformance({
        snapshot: closedLegSnapshot,
        position_address,
        pool_address: poolAddress,
        new_position_address: newPositionAddress,
        reason,
        gas_sol: rebalance_gas_sol,
      }).catch((e) => log("rebalance_warn", `leg perf record failed for ${position_address.slice(0, 8)}: ${e.message}`));
    }

    return {
      success: true,
      rebalanced: true,
      old_position: position_address,
      position: newPositionAddress,
      pool: poolAddress,
      pool_name: tracked?.pool_name || null,
      bin_range: { min: minBinId, max: maxBinId, active: activeBin.binId, ...deployedSides },
      strategy: target_strategy,
      rebalance_count: newPosRecord?.rebalance_count ?? 1,
      amount_sol: quoteAmount,
      amount_x: tokenXAmount,
      fees_claimed_sol: Number(tracked?.total_fees_claimed_sol ?? 0),
      cumulative_fees_claimed_sol: Number(newPosRecord?.cumulative_fees_claimed_sol ?? 0),
      reason,
      txs: txHashes,
      gas_cost_sol: rebalance_gas_sol,
    };
  } catch (error) {
    return handleRebalanceFailure(error, { position_address, closedAtStep1, straddleBought, preXForUnwind });
  }
}

class StraddleAbort extends Error {}
const _unitsUnavailable = new Map(); // position → harvests deferred in a row because the compute check could not run

/**
 * May a failed stage-A send be sent once more (2026-12-18, review of e70e873)? A second landing
 * would withdraw the SOL ratio twice, so every doubt answers no (the failure path, as before):
 *   - only on the first failure (`attempt` 1);
 *   - a REAL funding refusal: insufficient funds / custom 0x1 in the error, its logs or a
 *     landed status — not the broad "resulted in an error" the stage-C retry accepts;
 *   - EVERY signature the send produced (all attempts of sendAndConfirmWithRetry) is known and
 *     looked up with searchTransactionHistory; none is confirmed/finalized without an error,
 *     and none is merely processed;
 *   - the position account, read at a slot ≥ the failed transactions' (or, with none landed,
 *     the current confirmed slot), is byte-identical to the read taken before the send
 *     (`rawBefore`); a minContextSlot refusal or any read error is a no.
 * @returns {Promise<{ retry:boolean, reason:string }>}
 */
export async function stageAFundingRetryAllowed({ attempt, sendErr, conn, positionPubKey, rawBefore }) {
  const no = (reason) => ({ retry: false, reason });
  try {
    if (attempt !== 1) return no(`attempt ${attempt} — one retry only`);
    if (!rawBefore) return no("no account snapshot before the send");
    const sigs = Array.isArray(sendErr?.attemptSignatures) ? sendErr.attemptSignatures : [];
    if (sendErr?.attemptSignaturesComplete !== true || sigs.length === 0) return no("not every attempt's signature is known");
    const res = await conn.getSignatureStatuses(sigs, { searchTransactionHistory: true });
    const statuses = res?.value;
    if (!Array.isArray(statuses) || statuses.length !== sigs.length) return no("signature statuses unreadable");
    let minSlot = 0;
    const errTexts = [];
    for (let i = 0; i < sigs.length; i++) {
      const st = statuses[i];
      if (st == null) continue; // never landed (or not found): the slot read below covers a late landing
      if (!st.err) return no(`attempt signature ${sigs[i].slice(0, 8)} is ${st.confirmationStatus || "seen"} without an error`);
      errTexts.push(JSON.stringify(st.err));
      if (Number.isFinite(Number(st.slot))) minSlot = Math.max(minSlot, Number(st.slot));
    }
    const logs = sendErr?.logs ?? sendErr?.transactionLogs ?? [];
    const text = [String(sendErr?.message || ""), ...(Array.isArray(logs) ? logs : []), ...errTexts].join("\n");
    if (!isRealFundingError(text)) return no("not a funding refusal (insufficient funds / custom 0x1)");
    if (!(minSlot > 0)) {
      minSlot = Number(await conn.getSlot("confirmed"));
      if (!(minSlot > 0)) return no("current slot unreadable");
    }
    const acct = await conn.getAccountInfo(positionPubKey, { commitment: "confirmed", minContextSlot: minSlot });
    const after = acct?.data;
    if (!after || !Buffer.from(after).equals(Buffer.from(rawBefore))) return no(`position account changed or unreadable at slot ≥ ${minSlot}`);
    return { retry: true, reason: `funding refusal; ${sigs.length} signature(s) not landed; account unchanged at slot ≥ ${minSlot}` };
  } catch (e) {
    return no(`check failed: ${String(e?.message || e).slice(0, 120)}`);
  }
}

/** Insufficient funds / custom program error 0x1 (SPL token) in an error text, its logs or a status err. */
export function isRealFundingError(text) {
  return /insufficient (funds|lamports)|custom program error: 0x1\b|"Custom":\s*1\b/i.test(String(text || ""));
}

/** Bins below / above the active bin of a range as deployed. Pure (exported for tests). */
export function rebalanceDeployedSides({ minBinId, maxBinId, activeBinId }) {
  return { bins_below: Math.max(0, activeBinId - minBinId), bins_above: Math.max(0, maxBinId - activeBinId) };
}

/**
 * Is a getWalletBalances result usable as a balance snapshot? (2026-12-01.) That function does
 * not throw when its read fails — it answers { sol: 0, tokens: [], error } — so a caller that
 * subtracts a pre-close snapshot from a later read must check this first. → null when usable,
 * else a short reason.
 */
// The reason reaches the operator's Telegram chat; the error text comes from the RPC layer, so
// URLs (with their api keys) become "<url>" and wallet / mint addresses are masked first.
const safeSnapshotReason = (text) => maskAddressesIn(String(text ?? "").replace(/\b(?:https?|wss?):\/\/\S+/gi, "<url>")).replace(/\s+/g, " ").trim().slice(0, 160);
function rebalanceSnapshotProblem(balances) {
  if (!balances || typeof balances !== "object") return "no balance result";
  if (balances.error) return safeSnapshotReason(balances.error) || "read failed";
  if (!Array.isArray(balances.tokens)) return "token list missing";
  return null;
}
const rebalanceSnapshotRefusal = (problem) =>
  `Rebalance refused — the wallet balance snapshot failed (${problem}), so the tokens this rebalance returns could not be told apart from tokens already held`;
export { rebalanceSnapshotProblem as _rebalanceSnapshotProblemForTest, rebalanceSnapshotRefusal as _rebalanceSnapshotRefusalForTest };

/**
 * rebalancePosition's failure handler (moved out of its catch unchanged, 2026-12-01, so the
 * failure paths can be tested with fakes; `deps` defaults to the real modules).
 *   - closed at step 1 → mark the old position closed (the external-close reconciliation
 *     writes its record) and request a position discovery;
 *   - and a straddle buy had landed → also sell back what the wallet holds of the base mint
 *     above the pre-close balance (bought base + the base the close returned);
 *   - always → { success: false, closed_leg, aborted, error: the original message }.
 */
async function handleRebalanceFailure(error, { position_address, closedAtStep1, straddleBought, preXForUnwind }, deps = {}) {
  const {
    logFn = log,
    markClosed = async (address, why) => {
      const { markPositionClosedAfterFailedRebalance } = await import("../state.js");
      return markPositionClosedAfterFailedRebalance(address, why);
    },
    loadWallet = () => import("./wallet.js"),
    baseMintOf = async (address) => (await getPool(await lookupPoolForPosition(address, getWallet().publicKey.toString()))).lbPair.tokenXMint.toString(),
    discover = requestPositionDiscovery,
  } = deps;
  const aborted = error instanceof StraddleAbort;
  logFn(aborted ? "rebalance" : "rebalance_error", `${aborted ? "[STRADDLE] aborted" : "Rebalance failed"} for ${position_address}: ${error.message}`);
  if (closedAtStep1) {
    // The old account is already closed on-chain: the leg is cash now. Record that
    // honestly and, if the straddle had already bought base, sell it back.
    try {
      await markClosed(position_address, `${aborted ? "harvest straddle aborted after close" : "rebalance failed after close"} — cashed out (${error.message})`);
    } catch (e) { logFn("rebalance_warn", `could not mark ${position_address.slice(0, 8)} closed: ${e.message}`); }
    if (straddleBought) {
      try {
        const wm = await loadWallet();
        const bNow = await wm.getWalletBalances({});
        const readProblem = rebalanceSnapshotProblem(bNow);
        const mintX = readProblem ? null : await baseMintOf(position_address);
        const xNow = readProblem ? 0 : Number(bNow.tokens?.find((t) => t.mint === mintX)?.balance ?? 0) - preXForUnwind;
        // A failed read used to give xNow ≤ 0 and skip the sale silently; same outcome, now logged.
        if (readProblem) {
          logFn("rebalance_warn", `[STRADDLE] unwind skipped: wallet balance read failed (${readProblem}) — bought base left in wallet for the dust sweeper`);
        } else if (xNow > 0) {
          const back = await wm.swapToken({ input_mint: mintX, output_mint: config.tokens.SOL, amount: xNow });
          logFn("rebalance", `[STRADDLE] unwound the bought base (${xNow}) back to SOL: ${back?.error ? "FAILED " + back.error : "ok"}`);
        }
      } catch (e) { logFn("rebalance_warn", `[STRADDLE] unwind failed: ${e.message} — base left in wallet for the dust sweeper`); }
    }
    discover("rebalance-aborted");
  }
  return { success: false, rebalanced: false, closed_leg: closedAtStep1, aborted, error: error.message };
}
export { handleRebalanceFailure as _handleRebalanceFailureForTest, StraddleAbort as _StraddleAbortForTest };

/**
 * Harvest → straddle IN PLACE (Meteora's own "Rebalance", 2026-09-25). Keeps the same
 * position account — verified on the operator's SWARM-SOL rebalance of 2026-09-25 14:51Z,
 * whose on-chain history is InitializePosition/AddLiquidityByStrategy2 followed by
 * `RebalanceLiquidity` on the same account — instead of close + new account.
 *
 *   A. RebalanceLiquidity: withdraw all, re-deposit (1 − ratio) of the SOL centred on the
 *      active bin with the same width (the SDK resizes the account's bin range in the
 *      same instruction; rent delta is charged/refunded). The withdrawn SOL lands in
 *      the wallet (SDK unwraps wSOL).
 *   B. Jupiter: buy the base side with the withdrawn SOL, impact-capped against the
 *      pool's active-bin price (fail-closed: no quote or impact > cap → stop after A,
 *      the position is intact, narrower and one-sided; the SOL stays in the wallet).
 *   C. RebalanceLiquidity: top up the bought base and re-deposit everything centred →
 *      two-sided spot|curve range, same account, one lifecycle in our state and in
 *      Meteora's PnL.
 */
export async function straddlePositionInPlace(args) {
  const venueProblem = reRangeVenueProblem(args.position_address);
  if (venueProblem) return rebalanceRefused(args, true, venueProblem, null);
  return _positionOps.run(normalizeMint(args.position_address), "straddle", () => straddlePositionInPlaceUnchecked(args), (error, kind) => rebalanceRefused(args, true, error, kind));
}

/** SOL stage A handed to the wallet: from its own transaction, else the measured change but never more than simulated. */
export function straddleProceedsSol({ tx, resp, measured, rentBackSol = 0, rentPaidSol = 0 }) {
  const rent = rentBackSol - rentPaidSol;
  return Math.max(0, ownSolProceeds({ txs: tx ? [tx] : null, measured: measured + rent, expected: simulatedFlowRaw(resp).outYRaw / 1e9 + rent }) - rent);
}

async function straddlePositionInPlaceUnchecked({
  position_address,
  target_strategy = "spot",
  straddle_ratio = 0.5,
  straddle_max_impact_pct = 3,
  // A chosen range (straddle-range.js, 2026-12-27): both given → spot over [active − below,
  // active + above], with the SOL share derived from it (straddle_ratio is then not used).
  straddle_bins_below = null,
  straddle_bins_above = null,
  reason = "harvest straddle",
  _operator_override = false,
}) {
  position_address = normalizeMint(position_address);
  // One shape normaliser (bin-shape.js, 2026-12-18): an unknown word used to become spot here.
  const shapeArg = parseShape(target_strategy, { fallback: "spot", what: "target_strategy" });
  if (!shapeArg.ok) return { success: false, rebalanced: false, in_place: true, error: shapeArg.error, position: position_address };
  target_strategy = shapeArg.shape;
  const tracked = getTrackedPosition(position_address);
  if (tracked?.hold_mode === true && _operator_override !== true) {
    return { success: false, blocked: true, reason: "Position is On Hold; automatic straddles are disabled.", position: position_address };
  }
  let ratio = Math.min(0.8, Math.max(0.2, Number(straddle_ratio) || 0.5));
  const chosen = straddle_bins_below != null && straddle_bins_above != null;
  let range = chosen ? { below: Number(straddle_bins_below), above: Number(straddle_bins_above) } : null;
  let rangeClipped = null; // set when bin arrays that do not exist narrowed the chosen range
  if (chosen) target_strategy = "spot"; // the base share below holds for an even distribution only
  if (process.env.DRY_RUN === "true") {
    return { dry_run: true, rebalanced: false, in_place: true, would_straddle: { position_address, target_strategy, ...(chosen ? { range } : { ratio }), reason }, message: "DRY RUN — no transaction sent" };
  }
  const txHashes = [];
  let gasLamports = 0;
  let stage = "init";
  let rerangeLanded = false; // stage A landed (send confirmed, or the re-read shows it): the account is re-ranged, half the SOL is out
  let stageAOutcome = null;  // set when stage A's send failed: what the re-read account shows (classifyStageAOutcome)
  let boughtX = 0;   // base bought in stage B (entry cost)
  let straddleX = 0; // base this straddle holds in the wallet before C: bought + returned by A's X headroom
  let baseMint = null;
  let poolRef = null;
  const label = tracked?.pool_name || position_address.slice(0, 8);
  try {
    const { StrategyType } = await getDLMM();
    const wallet = getWallet();
    const poolAddress = await lookupPoolForPosition(position_address, wallet.publicKey.toString());
    const pool = await getPool(poolAddress);
    poolRef = pool;
    const posPk = new PublicKey(position_address);
    baseMint = pool.lbPair.tokenXMint.toString();
    const quoteMint = pool.lbPair.tokenYMint.toString();
    if (quoteMint !== config.tokens.SOL) return { success: false, in_place: true, error: "in-place straddle supports SOL-quoted pools only" };
    const strategyType = strategyTypeOf(target_strategy, StrategyType);
    const wm = await import("./wallet.js");
    const pre = await wm.getWalletBalances({});
    // Same blind spot as rebalancePosition's snapshot (2026-12-01): a failed read is preSol = 0 /
    // preX = 0, so stage B would buy with the wallet's whole free SOL and stage C deposit (or the
    // unwind sell) its whole balance of the base mint. Refused before stage A, nothing sent —
    // the shape of the SOL-quote refusal above (the harvest then closes to cash).
    const preProblem = rebalanceSnapshotProblem(pre);
    if (preProblem) {
      const msg = rebalanceSnapshotRefusal(preProblem);
      log("rebalance_warn", `[STRADDLE] ${label}: ${msg}`);
      return { success: false, in_place: true, error: msg };
    }
    const preSol = Number(pre.sol || 0);
    let rentPaidSol = 0; // account rent a chosen range over 70 bins costs at stage A
    const preX = Number(pre.tokens?.find((t) => t.mint === baseMint)?.balance ?? 0);
    const mintInfoX = await getConnection().getParsedAccountInfo(new PublicKey(baseMint));
    const decX = mintInfoX.value?.data?.parsed?.info?.decimals ?? 9;
    // The confirmed transaction of each stage, from the fee read (no extra request): the flow
    // is booked from what landed (straddle-flow.js, 2026-12-18), keyed by the simulation sent.
    const landedTxFor = new Map();
    const sendRebalance = async (resp, lbl) => {
      const { initBinArrayInstructions, rebalancePositionInstruction } = await pool.rebalancePosition(resp, new BN(3), wallet.publicKey, 100);
      const tx = new Transaction().add(...initBinArrayInstructions, ...rebalancePositionInstruction);
      tx.feePayer = wallet.publicKey;
      noteOwnPositionTx(position_address); // tx-unindexed guard: a straddle stage is the bot's own
      const { txHash, fee, tx: landedTx } = await sendAndConfirmWithRetry(getConnection(), tx, [wallet], lbl, undefined, walletOps.enforced() ? ownTxSendOpts(position_address, { keepTx: true }) : { keepTx: true });
      noteOwnPositionTx(position_address);
      txHashes.push(txHash);
      gasLamports += fee;
      if (landedTx) landedTxFor.set(resp, landedTx);
      return txHash;
    };

    // Net SOL a RebalanceLiquidity moves OUT of the account (negative = in), from the
    // SDK simulation's actual withdrawn/deposited amounts; base valued at the active bin.
    const n = (v) => Number(v?.toString?.() ?? 0) || 0;
    const netOutSol = (resp, solPerBase) => {
      const s = resp?.simulationResult || {};
      const y = (n(s.actualAmountYWithdrawn) - n(s.actualAmountYDeposited)) / 1e9;
      const x = (n(s.actualAmountXWithdrawn) - n(s.actualAmountXDeposited)) / Math.pow(10, decX);
      return y + (solPerBase > 0 ? x * solPerBase : 0);
    };
    // Net deposit basis the valuation used right before this straddle.
    const cachedBefore = _positionsCache?.positions?.find((p) => p.position === position_address);
    let netSol = Number(cachedBefore?.net_deposit_sol ?? tracked?.amount_sol);
    let netUsd = Number(cachedBefore?.net_deposit_usd);
    const { recordPendingFlow } = await import("../state.js");
    // The SDK's "withdrawn" amounts are liquidity AND the fees the rebalance claims
    // (actualLiquidityAndFee*Withdrawn). Fees are income — the valuation already counts them
    // once they are claimed — so only the principal may leave the net-deposit basis, or the
    // claimed fees are counted twice (CLAUDIA-SOL 2026-10-04: +◎0.0177 → recorded 19.28 %
    // for a real 16.89 %; CRAWL-SOL +◎0.0083 → 2.25 % for 0.36 %).
    let claimedFeesSol = 0;
    let ledgerBefore = null; // claim ledger when the stage's fees were read (claimLedgerOf)
    const noteClaimableFees = (positionData, solPerBase) => {
      claimedFeesSol = unclaimedFeesSolOf(positionData, decX, solPerBase);
    };
    const noteFlow = (resp, solPerBase, what) => {
      if (!Number.isFinite(netSol)) return;
      // What the confirmed transaction moved through the pool's reserves; the SDK simulation
      // only when that cannot be read (straddle-flow.js, 2026-12-18 — BROK-SOL 63RxugjK: the
      // simulation booked ◎0.030 more than stage C took, pnl read 1.5 pp low until the close).
      let flow;
      try {
        flow = straddleStageFlow({ tx: landedTxFor.get(resp), resp, lbPair: poolAddress, mintX: baseMint, mintY: quoteMint, decX, solPerBase });
      } catch (e) {
        flow = { out: netOutSol(resp, solPerBase), source: "simulation", reason: `read error: ${e?.message || e}` };
      }
      if (flow.source === "landed") {
        const d = flow.out - flow.simulated_out;
        log("rebalance", `[STRADDLE_FLOW] ${label}: ${what} booked from the landed transaction — net ${flow.out >= 0 ? "out" : "in"} ◎${Math.abs(flow.out).toFixed(4)} (simulated ◎${Math.abs(flow.simulated_out).toFixed(4)}, Δ ${d >= 0 ? "+" : "−"}◎${Math.abs(d).toFixed(4)})`);
      } else {
        log("rebalance_warn", `[STRADDLE_FLOW] ${label}: landed amounts unavailable (${flow.reason}) — booked from the simulation`);
      }
      const out = principalOutSol(flow.out, claimedFeesSol);
      // The fees the rebalance claimed go into the claim ledger at once: Meteora's indexer
      // shows them minutes later, and until then they were in neither the basis nor the
      // claimed fees — pnl read low by exactly the fees (Aiden-SOL 2026-10-04: 4.87 % →
      // 0.18 % on the first valuation after stage A, trailing TP fired; realized 5.08 %).
      if (claimedFeesSol > 0) {
        try {
          const pxNow = getSolPriceUsd();
          recordClaim(position_address, { sol: claimedFeesSol, usd: pxNow > 0 ? claimedFeesSol * pxNow : 0 }, ledgerBefore);
        } catch { /* ledger only — the indexer floor catches up */ }
      }
      claimedFeesSol = 0;
      netSol -= out;
      const px = getSolPriceUsd();
      netUsd = Number.isFinite(netUsd) && px > 0 ? netUsd - out * px : null;
      recordPendingFlow(position_address, { net_sol_expected: netSol, net_usd_expected: netUsd, reason: `straddle ${what}: ${out >= 0 ? "−" : "+"}◎${Math.abs(out).toFixed(4)}` });
    };

    // ── A: withdraw `ratio` of the SOL, re-centre the rest (same account)
    ledgerBefore = claimLedgerOf(position_address);
    let pos = await pool.getPosition(posPk);
    let pd = pos?.positionData;
    if (!pd) return { success: false, in_place: true, error: "Position account not found on-chain." };
    const widthBefore = pd.upperBinId - pd.lowerBinId + 1;
    const rangeBefore = `${pd.lowerBinId}..${pd.upperBinId}`;
    const abA = await pool.getActiveBin();
    let solPerBaseA = Number(abA?.pricePerToken ?? abA?.price);
    // Stage-A headroom on the X leg (2026-12-18): stage A re-deposited 100 % of the position's
    // own base and was sent ~7 s after its simulation, so a price move or the program's per-bin
    // rounding needed a hair more base than the withdrawal returned — and the wallet holds none
    // (TWO-SOL tqLQyCz2 / QEPE-SOL 4YMZCH7c 2026-12-10: RebalanceLiquidity → deposit →
    // TransferChecked of token X → insufficient funds 0x1). Like stage C, `harvestStraddleHeadroomBps`
    // (+ the mint's Token-2022 transfer fee) of the position's base now stays out of the
    // re-deposit, so it flows back to the wallet (stageAXWithdrawBps); a funding refusal with the
    // account unchanged re-reads, re-simulates with double the headroom and sends once more.
    // The base A returns is re-deposited at stage C (straddleBaseSplit) — it is not "bought".
    const hs = await import("../harvest-straddle.js");
    const feeBpsX = hs.transferFeeBpsFromParsedMint(mintInfoX.value?.data?.parsed?.info);
    let headroomA = Math.min(500, Math.max(0, Number(config.management.harvestStraddleHeadroomBps ?? 100)));
    // A chosen range goes through the same SDK simulation with its own two sides (straddle-range.js).
    const sr = chosen ? await import("../straddle-range.js") : null;
    const sdk = chosen ? await import("@meteora-ag/dlmm") : null;
    const simulateChosen = (o) => sr.simulateExplicitRange({ sdk, BN, pool, positionAddress: posPk, positionData: pd, range, strategyType, ...o });
    const preRefusal = (why) => {
      log("rebalance", `[STRADDLE] ${label}: refused before stage A — ${why}; position untouched`);
      return { success: false, rebalanced: false, in_place: true, position_intact: true, changed: false, pre_check: true, stage: "pre", aborted: true, error: why, txs: [] };
    };
    const simulateA = () => (chosen
      ? simulateChosen({ xWithdrawBps: hs.stageAXWithdrawBps(headroomA, feeBpsX), yWithdrawBps: Math.round(ratio * 10000) })
      : pool.simulateRebalancePositionWithBalancedStrategy(posPk, pd, strategyType, new BN(0), new BN(0), new BN(hs.stageAXWithdrawBps(headroomA, feeBpsX)), new BN(Math.round(ratio * 10000))));
    // The bounds again, on the live account (the caller applied them to its own reading).
    const fitRange = () => {
      const fit = sr.clampStraddleRange({ below: range.below, above: range.above, binStep: Number(pool.lbPair.binStep), proceedsSol: n(pd.totalYAmount) / 1e9, limits: sr.straddleRangeLimits(config.management) });
      if (fit.ok) { range = { below: fit.below, above: fit.above }; ratio = fit.share; }
      return fit.ok ? null : fit.reason;
    };
    if (chosen) {
      if (widthBefore > sr.STRADDLE_RANGE_HARD.maxOwnWidth) return preRefusal(`the account is ${widthBefore} bins wide; a chosen range is only used up to ${sr.STRADDLE_RANGE_HARD.maxOwnWidth}`);
      const unfit = fitRange();
      if (unfit) return preRefusal(`range not usable: ${unfit}`);
    }
    let respA = await simulateA();
    // Opening a bin array costs ◎0.07 that never comes back: stay inside the ones that exist.
    if (chosen && respA.binArrayCount > 0) {
      const asked = `−${range.below}/+${range.above}`;
      const clip = sr.clipToBinArrays({ activeId: respA.rebalancePosition.lbPair.activeId, ...range, exists: sr.binArrayExists({ sdk, BN, pool, resp: respA }) });
      const lim = sr.straddleRangeLimits(config.management);
      if (!clip || clip.below < lim.minSide || clip.above < lim.minSide || clip.below + clip.above + 1 < lim.minTotal) {
        return preRefusal(`the range ${asked} needs ${respA.binArrayCount} new bin array(s) (◎${Number(respA.binArrayCost).toFixed(3)}, not refunded)`);
      }
      range = { below: clip.below, above: clip.above };
      const unfit = fitRange();
      if (unfit) return preRefusal(`range not usable: ${unfit}`);
      rangeClipped = `${asked} narrowed to −${range.below}/+${range.above} (no bin array beyond)`;
      log("rebalance", `[STRADDLE] ${label}: ${rangeClipped}`);
      respA = await simulateA();
      if (respA.binArrayCount > 0) return preRefusal(`the range −${range.below}/+${range.above} still needs a new bin array`);
    }
    if (chosen) {
      rentPaidSol = sr.growthRentSol(respA);
      if (rentPaidSol > 0 && preSol < rentPaidSol + 0.02) return preRefusal(`the range −${range.below}/+${range.above} grows the account for ◎${rentPaidSol.toFixed(4)} of rent and only ◎${preSol.toFixed(4)} is free`);
    }
    // Stage C comes after the purchase: if it ran out of compute the token would have to be sold back.
    // So both stages must fit before anything is sent; the refusal cashes the harvest out.
    const units = await straddleUnitsCheck({
      web3: await import("@solana/web3.js"), BN, connection: getConnection(), pool, resp: respA, user: wallet.publicKey,
      fromBins: widthBefore, toBins: Number(respA.rebalancePosition.upperBinId) - Number(respA.rebalancePosition.lowerBinId) + 1,
    });
    if (units.unavailable) {
      // Not the pool's fault: keep the position, the harvest fires again. After three times the model decides.
      const n = (_unitsUnavailable.get(position_address) ?? 0) + 1;
      if (n <= WIDE_RANGE.straddleDeferrals) {
        _unitsUnavailable.set(position_address, n);
        const why = `compute check unavailable, harvest deferred ${n}/${WIDE_RANGE.straddleDeferrals} (${units.why})`;
        log("rebalance_warn", `[STRADDLE] ${label}: ${why}; position untouched`);
        return { success: false, rebalanced: false, in_place: true, position_intact: true, changed: false, deferred: true, stage: "pre", aborted: true, error: why, txs: [] };
      }
      log("rebalance_warn", `[STRADDLE] ${label}: compute check unavailable again after ${WIDE_RANGE.straddleDeferrals} deferrals — the model decides`);
    }
    _unitsUnavailable.delete(position_address);
    if (!units.ok) return preRefusal(`too many bins for one transaction (${units.why})`);
    if (!units.skipped) log("rebalance", `[STRADDLE] ${label}: ${units.why}`);
    log("rebalance", `[STRADDLE] ${label}: A — re-centre ${chosen ? `(chosen −${range.below}/+${range.above} bins) ` : ""}${rangeBefore} → ${respA.rebalancePosition.lowerBinId}..${respA.rebalancePosition.upperBinId} (width ${widthBefore}, active ${pool.lbPair.activeId}), withdrawing ${Math.round(ratio * 100)}% of the SOL and ${hs.stageAXWithdrawBps(headroomA, feeBpsX)} bps of the base (headroom); bin arrays to init ${respA.binArrayCount}, rent Δ ${respA.simulationResult.rentalCostLamports?.toString?.() ?? "?"} lamports`);
    // Check the buy BEFORE anything is sent. The quote used to come after stage A, so a
    // refusal left a re-centred SOL-only half ladder with the other half idle in the wallet
    // (5 of the straddle attempts on 2026-10-04: buy impact 3.1–5.5 % vs the 3 % cap).
    // The SOL stage A will hand back is known from the simulation; refuse here and the
    // caller cashes the harvest out with the position untouched.
    {
      const sA = respA?.simulationResult || {};
      const expectSol = (n(sA.actualAmountYWithdrawn) - n(sA.actualAmountYDeposited)) / 1e9;
      const pre = await straddleBuyPreCheck({
        swapSol: Math.floor(Math.max(0, expectSol) * 0.995 * 1e4) / 1e4,
        solPerBase: solPerBaseA, decX, maxImpactPct: Number(straddle_max_impact_pct),
        // skip_taker: the SOL being quoted is still inside the position (stage A hands it
        // back). With a taker Jupiter checks the wallet's balance and answers "Insufficient
        // funds" instead of a price whenever free SOL is below the amount (baton-SOL 2026-10-06).
        getQuote: (amount) => wm.getSwapQuote({ input_mint: config.tokens.SOL, output_mint: baseMint, amount, skip_taker: true }),
      });
      log("rebalance", `[STRADDLE] ${label}: pre-check buy impact ${pre.impactPct == null ? "unknown" : pre.impactPct.toFixed(2) + "%"} vs cap ${straddle_max_impact_pct}% on ◎${(Math.floor(Math.max(0, expectSol) * 0.995 * 1e4) / 1e4).toFixed(4)} — ${pre.ok ? "proceeding to stage A" : "refused"}`);
      if (!pre.ok) {
        log("rebalance", `[STRADDLE] ${label}: refused before stage A — ${pre.reason}; position untouched`);
        return { success: false, rebalanced: false, in_place: true, position_intact: true, changed: false, pre_check: true, stage: "pre", aborted: true, error: pre.reason, txs: [] };
      }
    }
    // Raw position account before the send: the funding retry needs it byte-identical afterwards.
    const rawPositionNow = async () => (await getConnection().getAccountInfo(posPk, "confirmed").catch(() => null))?.data ?? null;
    let rawBeforeA = await rawPositionNow();
    stage = "A";
    noteClaimableFees(pd, solPerBaseA);
    // Liquidity snapshot (fees apart), base valued in SOL at the active bin.
    const snapA = (d) => d ? {
      lower: d.lowerBinId, upper: d.upperBinId,
      sol: n(d.totalYAmount) / 1e9,
      baseSol: solPerBaseA > 0 ? (n(d.totalXAmount) / Math.pow(10, decX)) * solPerBaseA : 0,
      feesSol: unclaimedFeesSolOf(d, decX, solPerBaseA),
    } : null;
    let beforeA = snapA(pd);
    for (let attemptA = 1; ; attemptA++) {
    try {
      await sendRebalance(respA, "straddle:withdraw");
      rerangeLanded = true;
      break;
    } catch (sendErr) {
      // The send not resolving says nothing about the account: a timed-out send can have
      // landed, and another transaction of this wallet can have re-ranged the account first
      // (baton-SOL 2026-10-08: a Meteora-UI rebalance 4 slots ahead → ours failed with 6083,
      // the account re-centred and refilled two-sided). Re-read and decide from what is there.
      const { classifyStageAOutcome, stageATxEvidence } = await import("../harvest-straddle.js");
      // First evidence: our own signature (sendAndConfirmWithRetry leaves the last broadcast
      // one on the error). Confirmed without an error = it landed, however the account reads.
      const sigA = sendErr?.confirmedSignature || sendErr?.signature || null;
      let ourTx = stageATxEvidence({ signature: sigA, message: sendErr?.message });
      for (let i = 0; sigA && i < 3 && ourTx === "unknown"; i++) {
        if (i > 0) await sleep(1500);
        try {
          const st = (await getConnection().getSignatureStatuses([sigA], { searchTransactionHistory: true }))?.value?.[0] ?? null;
          ourTx = stageATxEvidence({ signature: sigA, status: st, message: sendErr?.message });
        } catch { /* retry */ }
      }
      let afterA = null;
      for (let i = 0; i < 3 && !afterA; i++) {
        if (i > 0) await sleep(1500);
        try { afterA = snapA((await pool.getPosition(posPk))?.positionData); } catch { /* retry */ }
      }
      // What stage A deposits back, from its own simulation (it re-deposits the fees too).
      const simA = respA?.simulationResult || {};
      const expectedA = simA.amountYDeposited != null && simA.amountXDeposited != null ? {
        sol: n(simA.amountYDeposited) / 1e9,
        baseSol: solPerBaseA > 0 ? (n(simA.amountXDeposited) / Math.pow(10, decX)) * solPerBaseA : 0,
      } : null;
      const verdict = classifyStageAOutcome({
        before: beforeA, after: afterA, ratio, expected: expectedA, ourTx,
        target: { lower: respA.rebalancePosition.lowerBinId, upper: respA.rebalancePosition.upperBinId },
      });
      if (ourTx === "landed" && sigA && !txHashes.includes(sigA)) txHashes.push(sigA);
      stageAOutcome = verdict.outcome;
      const seen = afterA ? `${afterA.lower}..${afterA.upper}, ◎${afterA.sol.toFixed(4)} + ◎${afterA.baseSol.toFixed(4)} of base (was ${rangeBefore}, ◎${beforeA.sol.toFixed(4)} + ◎${beforeA.baseSol.toFixed(4)})` : "account unreadable";
      if (verdict.outcome === "stage_a") {
        // Ours landed although the send threw: book it exactly as the successful path does.
        rerangeLanded = true;
        noteFlow(respA, solPerBaseA, "withdraw");
        log("rebalance", `[STRADDLE] ${label}: stage A's send failed but the re-range LANDED (${verdict.by === "signature" ? `signature ${sigA} confirmed; ` : ""}${seen}) — flow recorded, the caller cashes out`);
      } else if (verdict.outcome === "external") {
        // Not ours: another transaction changed the account. Whatever fees it claimed are in
        // neither the basis nor Meteora's indexer yet — put them in the claim ledger now, or
        // pnl reads low by exactly the fees until the indexer shows them.
        if (verdict.fees_claimed && claimedFeesSol > 0) {
          try {
            const pxNow = getSolPriceUsd();
            recordClaim(position_address, { sol: claimedFeesSol, usd: pxNow > 0 ? claimedFeesSol * pxNow : 0 }, ledgerBefore);
          } catch { /* ledger only — the indexer floor catches up */ }
        }
        claimedFeesSol = 0;
        log("rebalance", `[STRADDLE] ${label}: stage A did not land, but the account was changed by ANOTHER transaction (${seen}; our transaction: ${ourTx}) — not ours, position kept`);
      } else {
        log("rebalance", `[STRADDLE] ${label}: stage A did not land — account ${verdict.outcome === "unchanged" ? "unchanged" : "could not be re-read"} (${seen})`);
        // One retry on a funding refusal, only when OUR transaction provably did not execute and
        // the account is as it was (a second landing would withdraw the ratio twice).
        const gate = verdict.outcome === "unchanged" && ourTx === "failed"
          ? await stageAFundingRetryAllowed({ attempt: attemptA, sendErr, conn: getConnection(), positionPubKey: posPk, rawBefore: rawBeforeA })
          : { retry: false, reason: `outcome ${verdict.outcome}, our transaction ${ourTx}` };
        if (!gate.retry && attemptA < 2) log("rebalance", `[STRADDLE] ${label}: A not retried — ${gate.reason}`);
        if (gate.retry) {
          const ledgerRetry = claimLedgerOf(position_address);
          const pdRetry = (await pool.getPosition(posPk).catch(() => null))?.positionData;
          const rawRetry = pdRetry ? await rawPositionNow() : null;
          if (pdRetry && rawRetry) {
            rawBeforeA = rawRetry;
            headroomA = Math.min(500, headroomA * 2 || 100);
            pd = pdRetry;
            ledgerBefore = ledgerRetry;
            const abRetry = await pool.getActiveBin().catch(() => null);
            const pxRetry = Number(abRetry?.pricePerToken ?? abRetry?.price);
            if (pxRetry > 0) solPerBaseA = pxRetry;
            respA = await simulateA();
            noteClaimableFees(pd, solPerBaseA);
            beforeA = snapA(pd);
            stageAOutcome = null;
            log("rebalance", `[STRADDLE] ${label}: A funding refused (${String(sendErr?.message || "").slice(0, 120)}; ${gate.reason}) — retrying with ${hs.stageAXWithdrawBps(headroomA, feeBpsX)} bps of the base kept out (re-simulated at active bin ${abRetry?.binId ?? "?"}, target ${respA.rebalancePosition.lowerBinId}..${respA.rebalancePosition.upperBinId})`);
            // Not when the price moved a chosen range onto a bin array that does not exist.
            if (!(chosen && respA.binArrayCount > 0)) continue;
          }
        }
      }
      throw sendErr;
    }
    }
    noteFlow(respA, solPerBaseA, "withdraw");
    await sleep(3000);
    markPositionsMutated();
    const mid = await wm.getWalletBalances({});
    // Less the rent a shrinking account handed back (only a chosen range can shrink one): not
    // proceeds, so stage B does not spend it. The flows are booked from the pool's reserves and
    // never contain it.
    const rentBackSol = chosen ? sr.shrinkRentRefundSol(respA) : 0;
    let withdrawnSol = Math.max(0, Number(mid.sol || 0) - preSol - rentBackSol + rentPaidSol);
    // exitRulesAlwaysOn: a close of another position may have paid into the wallet between the two reads.
    if (walletOps.enforced()) withdrawnSol = straddleProceedsSol({ tx: landedTxFor.get(respA), resp: respA, measured: withdrawnSol, rentBackSol, rentPaidSol });
    if (rentPaidSol > 0) log("rebalance", `[STRADDLE] ${label}: the account grew from ${widthBefore} bins — ◎${rentPaidSol.toFixed(4)} of rent paid from the wallet (refunded at the close), not taken from the proceeds`);
    if (rentBackSol > 0) log("rebalance", `[STRADDLE] ${label}: the account shrank from ${widthBefore} bins — ◎${rentBackSol.toFixed(4)} of rent back in the wallet, not counted as proceeds`);
    // Base stage A handed back (its X headroom), read before the buy so it is not booked as bought.
    const midX = rebalanceSnapshotProblem(mid) ? null : Number(mid.tokens?.find((t) => t.mint === baseMint)?.balance ?? 0);

    // ── B: buy the base side with the withdrawn SOL (impact-capped, fail-closed)
    const swapSol = Math.floor(withdrawnSol * 0.995 * 1e4) / 1e4;
    if (!(swapSol >= 0.05)) throw new StraddleAbort(`withdrew only ◎${withdrawnSol.toFixed(4)} — too small to split`);
    const quote = await wm.getSwapQuote({ input_mint: config.tokens.SOL, output_mint: baseMint, amount: swapSol }).catch((e) => ({ error: e.message }));
    const ab = await pool.getActiveBin();
    const solPerBase = Number(ab?.pricePerToken ?? ab?.price);
    const outBase = quote?.out_amount != null ? Number(quote.out_amount) / Math.pow(10, decX) : null;
    const expectedBase = solPerBase > 0 ? swapSol / solPerBase : null;
    const impactPct = outBase != null && expectedBase > 0 ? (1 - outBase / expectedBase) * 100 : null;
    if (impactPct == null || impactPct > Number(straddle_max_impact_pct)) {
      throw new StraddleAbort(buyImpactAbortReason(impactPct, straddle_max_impact_pct, quote));
    }
    log("rebalance", `[STRADDLE] ${label}: stage B buy impact ${impactPct.toFixed(2)}% ≤ ${straddle_max_impact_pct}% on ◎${swapSol.toFixed(4)}`);
    stage = "B";
    const sw = await wm.swapToken({ input_mint: config.tokens.SOL, output_mint: baseMint, amount: swapSol, slippage_bps: 300 });
    if (!sw || sw.error || sw.success === false) throw new StraddleAbort(`buy swap failed: ${sw?.error || "unknown"}`);
    await sleep(3000);
    const post = await wm.getWalletBalances({});
    const split = hs.straddleBaseSplit({ preX, midX, postX: Number(post.tokens?.find((t) => t.mint === baseMint)?.balance ?? 0) });
    boughtX = split.bought;
    straddleX = split.depositable;
    if (!(boughtX > 0)) throw new StraddleAbort("swap confirmed but no base received (balance read lag?)");
    log("rebalance", `[STRADDLE] ${label}: B — bought ${boughtX} base with ◎${swapSol.toFixed(4)} (quoted impact ${impactPct.toFixed(2)}%)${split.returnedA > 0 ? `; stage A returned ${split.returnedA} base (headroom) — both re-deposited at C` : ""}${midX == null ? " (wallet read after A failed — A's returned base counted as bought)" : ""}`);

    // ── C: top up the base and re-deposit centred (same account), with headroom
    // (harvest-straddle.js): re-depositing 100 % of both legs left GO 0.03 % base short,
    // ELON 64k lamports of wSOL short and a Token-2022 fee mint (tOpenAI, 0.2 %) always
    // short. Keep `headroom` bps of the bought base (+ the mint's transfer fee) and of the
    // position's own X/Y out of the deposit (the SDK returns that share to the wallet);
    // on a funding failure re-read, double the headroom and retry once.
    const { straddleTopUpRaw, isStraddleFundingError } = hs;
    let headroomBps = Math.min(500, Math.max(0, Number(config.management.harvestStraddleHeadroomBps ?? 100)));
    stage = "C";
    let respC = null;
    for (let attempt = 1; ; attempt++) {
      ledgerBefore = claimLedgerOf(position_address);
      pos = await pool.getPosition(posPk);
      pd = pos.positionData;
      const topUpRaw = straddleTopUpRaw(straddleX, decX, headroomBps, feeBpsX);
      const simulateC = () => (chosen
        ? simulateChosen({ topUpX: topUpRaw, xWithdrawBps: headroomBps, yWithdrawBps: headroomBps })
        : pool.simulateRebalancePositionWithBalancedStrategy(posPk, pd, strategyType, new BN(topUpRaw), new BN(0), new BN(headroomBps), new BN(headroomBps)));
      respC = await simulateC();
      if (chosen && respC.binArrayCount > 0) {
        // The price moved since stage A. The base is bought, so a range that cannot be narrowed enough
        // is deposited as it is and pays for the array, as the account's own width always has.
        const clip = sr.clipToBinArrays({ activeId: respC.rebalancePosition.lbPair.activeId, ...range, exists: sr.binArrayExists({ sdk, BN, pool, resp: respC }) });
        if (clip && clip.below >= sr.STRADDLE_RANGE_HARD.minSide && clip.above >= sr.STRADDLE_RANGE_HARD.minSide) {
          rangeClipped = `${rangeClipped ? `${rangeClipped}; ` : ""}stage C −${range.below}/+${range.above} narrowed to −${clip.below}/+${clip.above} (no bin array beyond)`;
          log("rebalance", `[STRADDLE] ${label}: ${rangeClipped}`);
          range = { below: clip.below, above: clip.above };
          respC = await simulateC();
        }
      }
      try {
        noteClaimableFees(pd, solPerBase);
        await sendRebalance(respC, "straddle:deposit");
        log("rebalance", `[STRADDLE] ${label}: C — deposited ${(topUpRaw / Math.pow(10, decX)).toFixed(6)} of ${straddleX} base (headroom ${headroomBps} bps${feeBpsX ? `, transfer fee ${feeBpsX} bps` : ""}, attempt ${attempt})`);
        break;
      } catch (e) {
        if (attempt >= 2 || !isStraddleFundingError(e.message)) throw e;
        log("rebalance", `[STRADDLE] ${label}: C funding refused (${e.message.slice(0, 120)}) — retrying with ${Math.min(500, headroomBps * 2 || 100)} bps headroom`);
        headroomBps = Math.min(500, headroomBps * 2 || 100);
      }
    }
    noteFlow(respC, solPerBase, "deposit");
    await sleep(2000);
    markPositionsMutated();
    pos = await pool.getPosition(posPk);
    pd = pos.positionData;
    const activeNow = (await pool.getActiveBin())?.binId ?? pool.lbPair.activeId;
    const gas_cost_sol = gasLamports / 1e9;

    // Base tokens stage C left in the wallet (headroom, transfer fee, a price move): outside the
    // position's books, recorded for the record and the modelled net (straddle-flow.js).
    let leftover = null;
    try {
      const lo = stageCLeftover({ tx: landedTxFor.get(respC), resp: respC, wallet: wallet.publicKey.toString(), mintX: baseMint, decX, boughtX: straddleX });
      if (lo.tokens > 0 && solPerBase > 0) {
        leftover = { tokens: lo.tokens, sol_per_base: solPerBase, source: lo.source };
        log("rebalance", `[STRADDLE_FLOW] ${label}: C left ${lo.tokens.toFixed(6)} of ${straddleX} base in the wallet (≈ ◎${(lo.tokens * solPerBase).toFixed(4)} at the stage-B price, ${lo.source}${lo.reason ? `: ${lo.reason}` : ""}) — outside the position, sold with the next auto-swap of this mint`);
      }
    } catch (e) { log("rebalance_warn", `[STRADDLE_FLOW] ${label}: leftover not recorded (${e.message})`); }
    const { recordInPlaceStraddle } = await import("../state.js");
    const { straddleEntryCost } = await import("../net-cost.js");
    const rec = recordInPlaceStraddle(position_address, {
      bin_range: { min: pd.lowerBinId, max: pd.upperBinId, active: activeNow, bins_below: activeNow - pd.lowerBinId, bins_above: pd.upperBinId - activeNow },
      strategy: target_strategy,
      amount_x: boughtX,
      swapped_sol: swapSol,
      gas_sol: gas_cost_sol,
      reason,
      // display only (net-cost.js): SOL paid − tokens bought × the active-bin price at the buy
      buy_premium_sol: straddleEntryCost({ swapSol, boughtTokens: boughtX, solPerBase }),
      leftover,
    });
    appendDecision({
      type: "straddle", actor: "MANAGER", pool: poolAddress, pool_name: label, position: position_address,
      summary: `Straddled ${position_address.slice(0, 8)} in place: ${rangeBefore} → ${pd.lowerBinId}..${pd.upperBinId} (${target_strategy}), ◎${swapSol.toFixed(4)} → ${boughtX} base`,
      reason, metrics: { gas_cost_sol, straddle_count: rec?.straddle_count ?? 1, txs: txHashes.length },
    });
    log("rebalance", `[STRADDLE] ${label}: SUCCESS in place ${rangeBefore} → ${pd.lowerBinId}..${pd.upperBinId} (${target_strategy}, active ${activeNow}) | ${txHashes.join(", ")} | gas ${gas_cost_sol.toFixed(6)} SOL`);
    requestPositionDiscovery("straddle");
    return {
      success: true, rebalanced: true, in_place: true, position: position_address, old_position: position_address, pool: poolAddress, pool_name: label,
      bin_range: { min: pd.lowerBinId, max: pd.upperBinId, active: activeNow }, strategy: target_strategy,
      straddle_count: rec?.straddle_count ?? 1, amount_sol: tracked?.amount_sol ?? null, amount_x: boughtX, swapped_sol: swapSol, txs: txHashes, gas_cost_sol, reason,
      ...(chosen ? { chosen_range: range, base_share: ratio, range_clipped: rangeClipped } : {}),
    };
  } catch (error) {
    const aborted = error instanceof StraddleAbort;
    log(aborted ? "rebalance" : "rebalance_error", `[STRADDLE] ${aborted ? "aborted" : "FAILED"} for ${label} at stage ${stage}: ${error.message}`);
    // The position account always survives. After A it is narrower/one-sided with the
    // withdrawn SOL in the wallet; after B the bought base sits in the wallet — sell it
    // back (best effort) so nothing is stranded.
    if (stage === "C" && straddleX > 0 && baseMint) {
      try {
        const wm = await import("./wallet.js");
        // Bought base + what stage A's headroom returned: neither is in the position any more.
        const back = await wm.swapToken({ input_mint: baseMint, output_mint: config.tokens.SOL, amount: straddleX });
        log("rebalance", `[STRADDLE] unwound ${straddleX} base back to SOL: ${back?.error ? "FAILED " + back.error : "ok"}`);
      } catch (e) { log("rebalance_warn", `[STRADDLE] unwind failed: ${e.message} — base left for the dust sweeper`); }
    }
    if (stage !== "init") {
      try {
        // Stage A may already have re-ranged the account: sync the on-chain range so
        // the evaluator does not book our own re-range as an external rebalance.
        let bin_range = null;
        try {
          const pdNow = (await poolRef?.getPosition(new PublicKey(position_address)))?.positionData;
          if (pdNow) bin_range = { min: pdNow.lowerBinId, max: pdNow.upperBinId };
        } catch (e) { log("rebalance_warn", `[STRADDLE] could not re-read the range after the failure: ${e.message}`); }
        const { notePositionStraddleFailure } = await import("../state.js");
        notePositionStraddleFailure(position_address, `straddle ${aborted ? "aborted" : "failed"} at stage ${stage}${stageAOutcome === "external" ? " (account changed by another transaction, not ours)" : ""}: ${error.message}`, { bin_range });
      } catch {}
      markPositionsMutated();
      requestPositionDiscovery("straddle-failed");
    }
    // `changed`: stage A landed, so the account is a SOL-only half ladder — the caller
    // closes it to cash instead of leaving it (a re-centre at a local top is LVR).
    // `external_change`: the account changed, but by another transaction — it is kept.
    return { success: false, rebalanced: false, in_place: true, position_intact: true, changed: rerangeLanded, stage, aborted, error: error.message, txs: txHashes, stage_a_outcome: stageAOutcome, external_change: stageAOutcome === "external" };
  }
}

// ─── Helpers ──────────────────────────────────────────────────
async function lookupPoolForPosition(position_address, walletAddress) {
  // Check state registry first (fast path)
  const tracked = getTrackedPosition(position_address);
  if (tracked?.pool) return tracked.pool;

  // Check in-memory positions cache
  const cached = _positionsCache?.positions?.find((p) => p.position === position_address);
  if (cached?.pool) return cached.pool;

  // SDK scan (last resort)
  const { DLMM } = await getDLMM();
  const allPositions = await callRpc(
    (rpcConnection) => DLMM.getAllLbPairPositionsByUser(rpcConnection, new PublicKey(walletAddress)),
    { method: "SDK:DLMM.getAllLbPairPositionsByUser" },
  );

  const entries = allPositions instanceof Map ? allPositions.entries() : Object.entries(allPositions);
  for (const [lbPairKey, positionData] of entries) {
    for (const pos of positionData.lbPairPositionsData || []) {
      if (pos.publicKey.toString() === position_address) return lbPairKey;
    }
  }

  throw new Error(`Position ${position_address} not found in open positions`);
}
