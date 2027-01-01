import { Connection, PublicKey } from "@solana/web3.js";
import { unpackMint } from "@solana/spl-token";
import { config, binsBelowCap } from "../config.js";
import { log } from "../logger.js";
import { observeFetch } from "../service-latency.js"; // latency figures of the dashboard
import { guardClient } from "../ws-call-guard.js";
import { holdThinLimitCardFields, avgCostBasisCardFields, youngTokenCardFields } from "../hold-thin-limit.js";
import { handsOffCardFields } from "../hands-off.js";
import { holdTakeProfitCardFields } from "../hold-take-profit.js";
import { laneCardFields } from "../tvl-lane.js";
import { profitGraceMinutes } from "../grace-release-shadow.js";
import { flowGuardCardFields } from "../flow-guard.js";
import { netCostCardFields } from "../net-cost.js";
import { marketPnlFields, marketPnlDisplayEnabled, nullMarketPnlFields } from "../market-pnl.js";
import { parseFeePerTvl24h } from "../fee-per-tvl.js";
import { fetchWithDeadline } from "../http-deadline.js";
import {
  getTrackedPosition,
  getTrackedPositions,
  markOutOfRange,
  markInRange,
  minutesOutOfRange,
  pendingFlowFor,
  settlePendingFlow,
  clearPendingFlow,
  recordPositionValuationState,
  reconcileAdoptedPositionStrategy,
  syncClaimedFeesFloor,
  noteMeteoraFlowTotals,
  noteRedepositReading,
  noteTxUnindexedEpisode,
  noteProRow,
} from "../state.js";
import {
  chainStampOf,
  createTxUnindexedGuard,
  recordTotals,
  txUnindexedGuardMode,
  txUnindexedLine,
  TX_UNINDEXED_QUALITY,
  TX_UNINDEXED_REASON,
} from "../tx-unindexed.js";
import { createDivergenceRefetch, divergenceEndLine } from "../divergence-refetch.js";
import { pctBasisSol, redepositBasisMode, meteoraFlowTotals } from "../redeposit-basis.js";
import {
  callRpc,
  callRpcMethod,
  callRpcWithConnection,
  discoverHeliusEndpoints,
  isHeliusRpcUrl,
  maskUrl,
  registerRpcConnection,
  RPC_CONNECTION_OPTIONS,
} from "./rpc.js";
import { noteValuationRead, validSlot } from "../valuation-slot.js";
import { notePoolBaseFee } from "../pool-base-fee.js";
import { DLMM_PRO, isProPosition, proManaged } from "../venues/dlmm-pro/venue.js";
import { fetchProPositions, hasProTotals } from "../venues/dlmm-pro/api.js";
import {
  PRO_EXTRA_WAIT_MS, PRO_RECORD_TIMEOUT_MS, judgeProReading, proFlatItem, proReportedPct, rememberProRow, unreadableProRow,
  proSeen, proNotHeld, proEmptyProblem, proDiscoveryHint, proCreatedMs, noteProReadable, noteUntrackedUnreadable, noteProPool, discoverProPositions, readProPositions,
} from "../venues/dlmm-pro/rows.js";

// ─── Public-infra PnL engine ───────────────────────────────────
// Live position value (current liquidity + claimable fees) is read ON-CHAIN
// via the Meteora DLMM SDK on a public RPC (pump.helius). Deposit history
// (cost basis, withdrawals, claimed fees) comes ONLY from the Meteora /pnl
// API — its precomputed live pnl/balances are intentionally ignored. Token
// USD prices come from Jupiter. No LPAgent / agentmeridian dependency, so the
// poller can run aggressively on fully public resources.

const JUP_SEARCH = "https://datapi.jup.ag/v1/assets/search";
const METEORA_PNL = "https://dlmm.datapi.meteora.ag/positions";

// Lazy SDK load — mirrors tools/dlmm.js (CJS dir-imports break in ESM at import time).
let _DLMM = null;
let _DLMMModule = null;
// Test seam for the known-position read (efficiency review R1): { callRpc, dlmm, connection }.
// null in production; set only by setPositionReadDepsForTests.
let _positionReadTestDeps = null;
async function loadDlmmModule() {
  if (_positionReadTestDeps?.dlmm) return _positionReadTestDeps.dlmm;
  if (!_DLMMModule) _DLMMModule = await import("@meteora-ag/dlmm");
  return _DLMMModule;
}

const _pnlConnections = new Map();

function getPnlRpcUrls() {
  return unique([
    config.pnl.rpcUrl,
    process.env.PNL_RPC_URL_ALT,
    process.env.PNL_RPC_URL,
    process.env.PNL_RPC_URL_FALLBACK,
    ...discoverHeliusEndpoints(),
    config.rpcUrl,
  ].filter((u) => u && u !== "https://pump.helius-rpc.com"));
}

function getConnectionForUrl(url) {
  if (!_pnlConnections.has(url)) {
    const connection = new Connection(url, RPC_CONNECTION_OPTIONS);
    guardClient(connection._rpcWebSocket); // WebSocket call guard (ws-call-guard.js): the socket monitor subscribes here
    registerRpcConnection(connection, { pool: "standard", url, source: "pnl" });
    _pnlConnections.set(url, connection);
  }
  return _pnlConnections.get(url);
}

/**
 * Return the preferred PnL RPC connection without doing network I/O.
 * Call getPnlConnectionWithFailover() when the connection must be health-checked.
 */
export function getPnlConnection() {
  const [primaryUrl] = getPnlRpcUrls();
  return getConnectionForUrl(primaryUrl);
}

/**
 * Select a healthy PnL RPC endpoint for the WebSocket monitor. The PnL poller
 * itself uses the shared HTTP failover pool; this covers the separate long-lived
 * Connection used for low-latency account subscriptions.
 */
export async function getPnlConnectionWithFailover() {
  let lastError = null;
  for (const [index, url] of getPnlRpcUrls().entries()) {
    const connection = getConnectionForUrl(url);
    try {
      await connection.getSlot("confirmed");
      log("pnl_rpc", `${index === 0 ? "Primary" : `Fallback ${index}`} PnL RPC ready: ${maskUrl(url)}`);
      return connection;
    } catch (err) {
      lastError = err;
      const message = String(err?.message || err).replace(/https?:\/\/\S+/g, "[endpoint]").slice(0, 180);
      log("pnl_rpc_failover", `${maskUrl(url)}: ${message}`);
    }
  }
  throw new Error(`All PnL RPC endpoints failed. Last error: ${lastError?.message || "unknown"}`);
}

/**
 * What to do with a recorded in-place flow given the indexer's net deposit. Pure.
 *   live flow, indexer off by more than the tolerance OR younger than 15 min → still pending:
 *   value on our net.
 *   otherwise (indexer within tolerance, or the flow outlived its window) → settle: a residual
 *   up to max(◎0.02, 20 % of the expected net) is OUR basis difference and keeps being applied
 *   (settle.keep); anything larger is left to the external-capital reconciler.
 */
export const PENDING_FLOW_MIN_SETTLE_MS = 15 * 60_000;
export function resolvePendingFlow(rawFlow, liveFlow, { netIndexedSol, netIndexedUsd, now = Date.now() } = {}) {
  const none = { pending: false, settle: null, applySol: 0, applyUsd: 0 };
  const expected = Number(rawFlow?.net_sol_expected);
  if (!rawFlow || !Number.isFinite(expected) || !Number.isFinite(netIndexedSol)) return none;
  const residualSol = netIndexedSol - expected;
  const expUsd = Number(rawFlow.net_usd_expected);
  const residualUsd = rawFlow.net_usd_expected != null && Number.isFinite(expUsd) && Number.isFinite(netIndexedUsd) ? netIndexedUsd - expUsd : null;
  const tol = Math.max(0.01, Math.abs(expected) * 0.03);
  // A straddle ends near the net it started from, so a STALE indexer (nothing indexed yet)
  // also sits within the tolerance: swordcat-SOL 2026-10-04 "settled" 3 s after its deposit
  // against the pre-straddle net and kept a meaningless ◎0.016. A live flow therefore stays
  // pending (valued on our net) for at least PENDING_FLOW_MIN_SETTLE_MS, whatever the indexer says.
  const at = new Date(rawFlow.at).getTime();
  const young = Number.isFinite(at) && now - at < PENDING_FLOW_MIN_SETTLE_MS;
  if (liveFlow && (Math.abs(residualSol) > tol || young)) {
    return { pending: true, settle: null, applySol: residualSol, applyUsd: residualUsd ?? 0 };
  }
  const limit = Math.max(0.02, Math.abs(expected) * 0.2);
  if (Math.abs(residualSol) <= limit) {
    return { pending: false, settle: { keep: true, residualSol, residualUsd }, applySol: residualSol, applyUsd: residualUsd ?? 0 };
  }
  return { pending: false, settle: { keep: false, residualSol, residualUsd }, applySol: 0, applyUsd: 0 };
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
function round(value, decimals = 4) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  const f = 10 ** decimals;
  return Math.round(n * f) / f;
}
function unique(arr) {
  return [...new Set(arr.filter(Boolean))];
}

// ─── Meteora /pnl per pool (deposit history) ────────────────────
// Exported because tools/dlmm.js (getPositionPnl + the Meteora fallback path)
// also reads it.
// Deadline (2026-12-01, efficiency review T1): the request had none, and the valuation read
// awaits it inside the PnL poller and the management cycle. 4 s — a healthy answer takes well
// under a second; a timeout is handled exactly like any other failed request.
export const DLMM_PNL_TIMEOUT_MS = 4000;

/**
 * One request for the wallet's open-position records in a pool. Never throws.
 * @returns {Promise<{ ok: boolean, byAddress: Record<string, object> }>}
 */
export async function fetchDlmmPnlForPoolResult(poolAddress, walletAddress) {
  const url = `${METEORA_PNL}/${poolAddress}/pnl?user=${walletAddress}&status=open&pageSize=100&page=1`;
  try {
    const res = await fetchWithDeadline(url, {}, { timeoutMs: DLMM_PNL_TIMEOUT_MS, label: "Meteora pnl" });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      log("pnl_api", `HTTP ${res.status} for pool ${poolAddress.slice(0, 8)}: ${body.slice(0, 120)}`);
      return { ok: false, byAddress: {} };
    }
    const data = await res.json();
    const positions = data.positions || data.data || [];
    const byAddress = {};
    for (const p of positions) {
      const addr = p.positionAddress || p.address || p.position;
      if (addr) byAddress[addr] = p;
    }
    return { ok: true, byAddress };
  } catch (e) {
    log("pnl_api", `Fetch error for pool ${poolAddress.slice(0, 8)}: ${e.message}`);
    return { ok: false, byAddress: {} };
  }
}

/** Same request; `{}` on any failure (HTTP error, network error, timeout), as before. */
export async function fetchDlmmPnlForPool(poolAddress, walletAddress) {
  return (await fetchDlmmPnlForPoolResult(poolAddress, walletAddress)).byAddress;
}

// ─── Jupiter prices ─────────────────────────────────────────────
// Symbols, however, are stable — cache them so positions whose tracked
// pool_name is missing still resolve a real ticker instead of "?".
const _symbolByMint = new Map();
export function getCachedSymbol(mint) {
  return mint ? _symbolByMint.get(String(mint).trim()) ?? null : null;
}

// Price feed resilience (2026-12-01, efficiency review C1). The request used to have no
// timeout and no memory: one failed or stalled call returned {} → solUsd null → every position
// of that read "missing_price" → pnl_management_ready false → the poller cleared pending exit
// confirmations (index.js registerExitSignal(null)); a stalled call kept the price request (and
// with it the read and the poller's busy flag) pending for as long as Node's fetch allows.
//   - every call has a deadline (timeoutMs, clamped to 250 ms … 10 s). The caller stops waiting
//     there; the request is aborted at 10 s, and an answer that arrives in between still
//     refreshes the remembered prices;
//   - the last good price per mint is kept in memory, stamped with the START time of the request
//     that returned it;
//   - a caller that passes fallbackMaxAgeMs gets the remembered price when the request fails or
//     omits a mint, for at most that long (hard ceiling PRICE_FALLBACK_HARD_MAX_MS) and only for
//     the mints in fallbackMints when given. A map that contains a remembered price says so
//     through priceFallbackInfo().
// A request that answers in time with every asked price behaves exactly as before: one request
// per call, nothing served from memory.
// Callers that pass no options keep the old contract ({} on failure), plus the deadline.
export const PRICE_DEFAULT_TIMEOUT_MS = 10_000;
export const PRICE_TIMEOUT_MIN_MS = 250;
export const PRICE_TIMEOUT_MAX_MS = 10_000;
/** No remembered price is ever served past this age, whatever the caller or the config asks. */
export const PRICE_FALLBACK_HARD_MAX_MS = 120_000;
const PRICE_FAILURE_LOG_INTERVAL_MS = 30_000;
const LAST_GOOD_PRICE_MAX = 2048;
const _lastGoodPrice = new Map(); // mint -> { price, at }
const _priceFeed = { lastSuccessAt: 0, lastFailureAt: 0, consecutiveFailures: 0, fallbackServed: 0, requests: 0, lastFailureLogAt: 0, suppressedFailureLogs: 0 };
const _priceMapFallback = new WeakMap(); // returned price map -> { mints: string[], oldestAgeMs }
// Returned price map -> { [mint]: ms of the asset record's `updatedAt` } for the prices the REQUEST
// answered (never for a remembered one). Read by the display-only market-price PnL (market-pnl.js).
const _priceMapUpdatedAt = new WeakMap();
let _priceNow = () => Date.now();

/** Counters of the Jupiter price feed (used by the tests). */
export function getPriceFeedSnapshot() {
  return { ..._priceFeed, knownMints: _lastGoodPrice.size };
}

/** Test hooks: forget every remembered price and counter; replace the clock. */
export function resetPriceFeedForTests() {
  _lastGoodPrice.clear();
  _priceNow = () => Date.now();
  for (const k of Object.keys(_priceFeed)) _priceFeed[k] = 0;
}
export function setPriceClockForTests(fn) {
  _priceNow = typeof fn === "function" ? fn : () => Date.now();
}

/**
 * Which prices of a map returned by getJupiterPrices are remembered ones (the request failed or
 * omitted them): { mints, oldestAgeMs }, or null when every price came from the request.
 */
export function priceFallbackInfo(prices) {
  return (prices && typeof prices === "object" && _priceMapFallback.get(prices)) || null;
}

/** ms of Jupiter's `updatedAt` for `mint` in a map returned by getJupiterPrices, or null when unknown. */
export function priceUpdatedAtMs(prices, mint) {
  const m = prices && typeof prices === "object" ? _priceMapUpdatedAt.get(prices) : null;
  const v = m && mint != null ? m[String(mint)] : null;
  return Number.isFinite(v) ? v : null;
}

export function clampPriceTimeoutMs(value, fallback = PRICE_DEFAULT_TIMEOUT_MS) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(Math.max(n, PRICE_TIMEOUT_MIN_MS), PRICE_TIMEOUT_MAX_MS);
}

function clampFallbackAgeMs(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.min(n, PRICE_FALLBACK_HARD_MAX_MS) : 0;
}

function rememberPrice(mint, price, at) {
  if (!(price > 0)) return;
  const known = _lastGoodPrice.get(mint);
  if (known && known.at > at) return; // a slower, older request must not replace a newer price
  _lastGoodPrice.delete(mint); // re-insert: newest last, so eviction drops the oldest
  _lastGoodPrice.set(mint, { price, at });
  while (_lastGoodPrice.size > LAST_GOOD_PRICE_MAX) _lastGoodPrice.delete(_lastGoodPrice.keys().next().value);
}

function logPriceFailure(message, fallbackNote) {
  try {
    const now = _priceNow();
    // A served fallback is always worth a line; plain repeats are throttled.
    if (!fallbackNote && now - _priceFeed.lastFailureLogAt < PRICE_FAILURE_LOG_INTERVAL_MS) {
      _priceFeed.suppressedFailureLogs++;
      return;
    }
    const suppressed = _priceFeed.suppressedFailureLogs;
    _priceFeed.lastFailureLogAt = now;
    _priceFeed.suppressedFailureLogs = 0;
    log("pnl_price", `Jupiter price fetch failed: ${message}${fallbackNote}${suppressed ? ` (${suppressed} more failure(s) since the last line)` : ""}`);
  } catch { /* logging must never break a price read */ }
}

/**
 * One request with a deadline. Resolves { ok, prices, error }; never throws.
 * The caller stops waiting at `timeoutMs`, but the request itself is only aborted at
 * PRICE_TIMEOUT_MAX_MS: an answer that arrives late still refreshes the remembered prices, so a
 * feed that is merely slow (every answer later than the deadline) keeps the bridge fresh instead
 * of running it dry.
 */
async function requestJupiterPrices(list, timeoutMs) {
  _priceFeed.requests++;
  const ms = clampPriceTimeoutMs(timeoutMs);
  const startedAt = _priceNow();
  const controller = new AbortController();
  let deadlineTimer = null;
  const abortTimer = setTimeout(() => controller.abort(), PRICE_TIMEOUT_MAX_MS);
  if (typeof abortTimer?.unref === "function") abortTimer.unref();
  const request = (async () => {
    const res = await observeFetch(JUP_SEARCH, fetch(`${JUP_SEARCH}?query=${list.join(",")}`, { headers: { accept: "application/json" }, signal: controller.signal }));
    if (!res.ok) throw new Error(`Jupiter ${res.status}`);
    const assets = await res.json();
    if (!Array.isArray(assets)) throw new Error("unexpected response shape");
    const prices = {};
    const updatedAt = {};
    for (const a of assets) {
      if (!a || a.id == null) continue;
      prices[a.id] = maybeNum(a.usdPrice);
      const upd = typeof a.updatedAt === "string" ? Date.parse(a.updatedAt) : NaN;
      if (Number.isFinite(upd)) updatedAt[a.id] = upd;
      if (a.symbol) _symbolByMint.set(a.id, a.symbol);
      rememberPrice(String(a.id), Number(prices[a.id]), startedAt);
    }
    _priceFeed.lastSuccessAt = _priceNow();
    _priceFeed.consecutiveFailures = 0; // also when the answer arrives after the caller's deadline
    _priceMapUpdatedAt.set(prices, updatedAt);
    return prices;
  })();
  request.catch(() => {}).finally(() => clearTimeout(abortTimer)); // also covers an answer after the deadline
  try {
    // The race bounds the wait even when the transport ignores the abort signal (a stalled TLS
    // read, a test double).
    const deadline = new Promise((_, reject) => {
      deadlineTimer = setTimeout(() => reject(new Error(`timeout after ${ms} ms`)), ms);
    });
    const prices = await Promise.race([request, deadline]);
    _priceFeed.consecutiveFailures = 0;
    return { ok: true, prices, error: null };
  } catch (e) {
    _priceFeed.lastFailureAt = _priceNow();
    _priceFeed.consecutiveFailures++;
    return { ok: false, prices: {}, error: e?.message || String(e) };
  } finally {
    if (deadlineTimer) clearTimeout(deadlineTimer);
  }
}

/**
 * USD prices for `mints` from Jupiter: one request per call. See the block comment above.
 * @param {string[]} mints
 * @param {{ timeoutMs?: number, fallbackMaxAgeMs?: number, fallbackMints?: string[]|null }} [opts]
 *   fallbackMaxAgeMs: 0 (default) = no fallback. fallbackMints: only these mints may be served
 *   from memory (default: any requested mint).
 * @returns {Promise<Record<string, number|null>>}
 */
export async function getJupiterPrices(mints, { timeoutMs = PRICE_DEFAULT_TIMEOUT_MS, fallbackMaxAgeMs = 0, fallbackMints = null } = {}) {
  const list = unique(mints.filter((m) => m != null).map((m) => String(m).trim()));
  if (!list.length) return {};
  const result = await requestJupiterPrices(list, timeoutMs);
  const out = { ...result.prices };
  const upd = _priceMapUpdatedAt.get(result.prices);
  if (upd) _priceMapUpdatedAt.set(out, upd);
  const maxAge = clampFallbackAgeMs(fallbackMaxAgeMs);
  const served = [];
  let oldestAgeMs = 0;
  if (maxAge > 0) {
    const allowed = Array.isArray(fallbackMints) ? new Set(fallbackMints.filter((m) => m != null).map((m) => String(m).trim())) : null;
    const now = _priceNow();
    for (const mint of list) {
      if (Number(out[mint]) > 0) continue;
      if (allowed && !allowed.has(mint)) continue;
      const hit = _lastGoodPrice.get(mint);
      if (!hit || now - hit.at > maxAge) continue;
      out[mint] = hit.price;
      served.push(mint);
      oldestAgeMs = Math.max(oldestAgeMs, now - hit.at);
    }
    if (served.length) {
      _priceFeed.fallbackServed++;
      _priceMapFallback.set(out, { mints: served, oldestAgeMs });
    }
  }
  if (!result.ok) {
    logPriceFailure(result.error, served.length ? ` — using the last good price for ${served.length} of ${list.length} mint(s), oldest ${Math.round(oldestAgeMs / 1000)} s` : "");
  }
  return out;
}

/** Stamp price_feed_stale_sec on rows built from a price map that holds a remembered price. */
export function markPriceFallbackRows(positions, prices) {
  const info = priceFallbackInfo(prices);
  if (!info) return positions;
  const staleSec = Math.max(1, Math.ceil(info.oldestAgeMs / 1000));
  for (const p of positions || []) if (p && typeof p === "object") p.price_feed_stale_sec = staleSec;
  return positions;
}

/** The configured bridge age in ms (0 = off); getJupiterPrices applies the hard ceiling. */
export function configuredPriceFallbackMs() {
  const sec = Number(config.pnl?.priceFallbackMaxAgeSec ?? 60);
  return Number.isFinite(sec) && sec > 0 ? sec * 1000 : 0;
}

/**
 * Prices for one valuation read: asks Jupiter, as before. When the request fails, is slower than
 * the deadline or omits them, the SOL price and the USDC price — the quote tokens; not the
 * market price of a pool's base token — are bridged from memory for at most
 * pnlPriceFallbackMaxAgeSec (default 60 s, ceiling 120 s; 0 = never, the old behaviour), so a
 * short price failure no longer makes every position "missing_price". The caller marks the rows
 * built from such a map (price_feed_stale_sec).
 */
export async function getValuationPrices(mints) {
  return getJupiterPrices(mints, {
    timeoutMs: clampPriceTimeoutMs(config.pnl?.priceTimeoutMs, 2500),
    fallbackMaxAgeMs: configuredPriceFallbackMs(),
    fallbackMints: [config.tokens.SOL, config.tokens.USDC].filter(Boolean),
  });
}

// ─── Deposit-history cache (sig-invalidated + TTL) ──────────────
// Deposits/withdrawals/claimed fees change only on a position tx; feePerTvl24h
// is a slow 24h pool stat. Cache per pool, refetch when any position's latest
// signature changes or the TTL lapses.
const _meteoraCache = new Map(); // pool -> { at, byPosition, sigByPosition }
// When fetchDlmmPnlForPool actually ran for the object a position row was built from (the
// cache entry's `at`): the low-yield exit (low-yield-guard.js) needs a low feePerTvl24h on two
// DISTINCT fetches, and a cache hit returns the same object, hence the same stamp.
const _meteoraFetchedAt = new WeakMap(); // Meteora position object -> fetch time (ms)
export function meteoraFetchedAt(meteora) {
  return meteora && typeof meteora === "object" ? (_meteoraFetchedAt.get(meteora) ?? null) : null;
}
let _pollCount = 0;
// Transaction-not-indexed guard (tx-unindexed.js, 2026-12-21): per position, whether a
// transaction on its account is not yet in the Meteora record the valuation is built on.
const _txGuard = createTxUnindexedGuard();
const _divergence = createDivergenceRefetch();
const _latestSigTxFailed = new Map(); // position -> the latest signature's transaction failed (signature fallback only)
/** The bot is sending / has sent a transaction on this position: an episode it causes is explained. */
export function noteOwnPositionTx(positionAddress) {
  try {
    if (!positionAddress || txUnindexedGuardMode(config.management) === "off") return; // off: nothing is kept
    _txGuard.noteOwnTx(String(positionAddress), Date.now());
  } catch { /* never into a send */ }
}
function emitTxUnindexedEvents(events, mode) {
  for (const ev of events || []) {
    try {
      const pair = getTrackedPosition(ev.address)?.pool_name || String(ev.address).slice(0, 8);
      const line = txUnindexedLine(ev, pair, mode);
      if (line) log("pnl_warn", line);
      if (ev.summary) noteTxUnindexedEpisode(ev.address, ev.summary, mode);
    } catch { /* logging / record only */ }
  }
}
/** When the guard last saw a transaction on the position (ms; now while it is still settling), or null. Read only (reading-proof.js). */
export function positionTxActivityAt(address) { return _txGuard.activityAt(address, Date.now()); }
export function resetTxUnindexedGuardForTests() { _txGuard.reset(); _latestSigTxFailed.clear(); }
// C3 (efficiency review, 2026-12-01): after a failed /pnl refresh the next try waits this long,
// and the last good records are served while their signatures still match, up to this age.
export const METEORA_PNL_RETRY_MS = 60_000;
export const METEORA_PNL_LAST_GOOD_MAX_MS = 30 * 60_000;

// Fields of a Meteora /pnl position record, by what they are (review M1, 2026-12-01):
//  - BASIS — totals of the position ACCOUNT that change only with a transaction on it, which the
//    signature check catches (deposits, withdrawals, claimed fees), plus identity that never
//    changes (address, pool, owner, token symbols, creation time). Still right while the
//    signatures match, whatever the record's age.
//  - LIVE — market readings that move with the price and the pool with no transaction of ours:
//    pnlSolPctChange / pnlUsdPctChange / pnl* (Meteora's own PnL — compared with ours by the
//    extreme_divergence check), feePerTvl24h (low-yield exit), isOutOfRange, dynamic_fee_pct,
//    unclaimed fees, balances, prices… Everything not listed as BASIS counts as LIVE.
// A record served from memory after a failed or timed-out refresh, older than the normal cache
// lifetime (depositCacheTtlSec, 300 s), is a COPY holding only the BASIS fields. A stale LIVE
// figure would be read as current: e.g. Meteora's PnL from before a 60 pp move makes our own,
// correct reading "extreme_divergence", which pauses every exit rule for that position.
export const METEORA_BASIS_FIELDS = Object.freeze([
  "positionAddress", "address", "position", "poolAddress", "pool", "owner",
  "allTimeDeposits", "allTimeWithdrawals", "allTimeFees",
  "createdAt", "tokenX", "tokenY",
]);
// basis-only copy -> fetch time (ms) of the record it was copied from. A copy is NOT in
// _meteoraFetchedAt: it is no new fetch for the low-yield guard (and carries no feePerTvl24h).
const _meteoraBasisCopyOf = new WeakMap();
export function meteoraBasisOnlyCopy(record, fetchedAt) {
  if (!record || typeof record !== "object") return record ?? null;
  const copy = {};
  for (const k of METEORA_BASIS_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(record, k)) copy[k] = record[k];
  }
  _meteoraBasisCopyOf.set(copy, Number(fetchedAt) || 0);
  return copy;
}
/** Fetch time (ms) behind a basis-only copy, or null for a record served whole. */
export function meteoraBasisCopyFetchedAt(meteora) {
  return meteora && typeof meteora === "object" ? (_meteoraBasisCopyOf.get(meteora) ?? null) : null;
}
function meteoraFallbackRecords(entry, sigsMatch, ttlMs) {
  if (!entry || !(entry.at > 0) || !sigsMatch) return {};
  const age = Date.now() - entry.at;
  if (age > METEORA_PNL_LAST_GOOD_MAX_MS) return {};
  const records = entry.byPosition || {};
  if (age < ttlMs) return records; // still inside the normal cache lifetime: served whole, as a cache hit
  const out = {};
  for (const [addr, rec] of Object.entries(records)) out[addr] = meteoraBasisOnlyCopy(rec, entry.at);
  return out;
}

// Poller pool-detail cache (feeds only the scan row's dynamic_fee_pct). Review S3 (2026-12-01):
// a failed refresh used to be retried on EVERY tick (5 s), each waiting up to the 5 s deadline;
// now the next try waits POOL_DISCOVERY_RETRY_MS. dynamic_fee_pct is a LIVE reading (surge-decay
// rule, peak_dynamic_fee_pct), so a detail older than the cache lifetime is not used for it: the
// row gets null, as when no detail exists.
const _poolDiscoveryCache = new Map(); // pool -> { at, detail, retryAt }
const POOL_DISCOVERY_CACHE_TTL_MS = 60_000;
export const POOL_DISCOVERY_RETRY_MS = 60_000;

/** @returns {Promise<{ detail: object|null, fresh: boolean }>} — never throws. */
async function getCachedPoolDiscoveryDetail(poolAddress) {
  if (!poolAddress) return { detail: null, fresh: false };
  const cached = _poolDiscoveryCache.get(poolAddress);
  const now = Date.now();
  if (cached && cached.at > 0 && now - cached.at < POOL_DISCOVERY_CACHE_TTL_MS) {
    return { detail: cached.detail, fresh: true };
  }
  if (cached && now < (cached.retryAt || 0)) {
    return { detail: cached.detail ?? null, fresh: false };
  }
  try {
    const { fetchPoolDiscoveryDetail } = await import("./screening.js");
    const detail = await fetchPoolDiscoveryDetail({ poolAddress, timeframe: config.screening?.timeframe || "5m" });
    _poolDiscoveryCache.set(poolAddress, { at: Date.now(), detail, retryAt: 0 });
    return { detail, fresh: true };
  } catch {
    // Keep the previous detail (if any) and its fetch time; retry after POOL_DISCOVERY_RETRY_MS.
    const keep = cached && cached.at > 0 ? cached : { at: 0, detail: null };
    _poolDiscoveryCache.set(poolAddress, { ...keep, retryAt: Date.now() + POOL_DISCOVERY_RETRY_MS });
    return { detail: keep.detail ?? null, fresh: false };
  }
}
/** Test hooks for the poller pool-detail cache (review S3). */
export const getCachedPoolDiscoveryDetailForTests = (pool) => getCachedPoolDiscoveryDetail(pool);
export function resetPoolDiscoveryCacheForTests() { _poolDiscoveryCache.clear(); }

// Mint decimals and Token-2022 transfer-fee metadata are stable/slow-moving
// inputs to processPosition. Cache the decoded metadata across fast ticks, but
// keep a bounded TTL so an authority-side metadata change is eventually seen.
const MINT_METADATA_CACHE_TTL_MS = 60 * 60_000;
const _mintMetadataCache = new Map(); // mint -> { at, metadata }
const MINT_METADATA_CACHE_MAX = 1024;

// Bin-array addresses are deterministic from a position's pool and range. The
// account contents remain live and are always fetched; only this derivation is
// cached so a changed range naturally gets a new dependency set. `pool` (the
// position's lbPair, also the first part of rangeKey) lets the next read fetch
// the pool and bin arrays in the same getMultipleAccounts as the position
// accounts (efficiency review R1); the keys actually used are still chosen by
// getBinArrayKeysForPosition from the freshly read position account.
const _binCoverageCache = new Map(); // position -> { rangeKey, keys, pool }
const BIN_COVERAGE_CACHE_MAX = 512;

// Fast PnL reads use the position addresses already known to Meridian. A full
// owner/program scan is only needed for manual-position adoption and periodic
// reconciliation; doing that scan on every fast tick was the dominant Helius
// credit consumer and caused account-index overloads.
const DLMM_PROGRAM_ID = new PublicKey("LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo");
const SYSVAR_CLOCK_PUBKEY = new PublicKey("SysvarC1ock11111111111111111111111111111111");
const RPC_ACCOUNT_BATCH_SIZE = 100;
const FULL_POSITION_DISCOVERY_INTERVAL_MS = 5 * 60_000;
const MAX_POSITION_DISCOVERY_PAGES = 100;
const _positionDiscovery = {
  initialized: false,
  addresses: new Set(),
  lastSlot: null,
  lastFullAt: 0,
  lastResult: null,
};

// The wallet PositionV2 WebSocket names a new account within a second of its
// transaction, but getProgramAccountsV2's owner index lags a fresh account by
// seconds: the scan that hint triggers came back without it, and the next
// changedSinceSlot scan starts past its slot, so a Meteora-UI position created
// in one transaction waited for the 5-minute full scan (SI-SOL 2026-09-30:
// created 11:35:03, adopted 11:40:22). A hinted address is read directly with
// getMultipleAccounts on each discovery scan until it decodes as a position
// this wallet owns, or the hint expires.
const POSITION_HINT_TTL_MS = 60_000;
const _positionHints = new Map(); // address -> expiresAt

/** Remember a position account named by the wallet PositionV2 WebSocket. */
export function notePositionHint(address) {
  if (!address || _positionDiscovery.addresses.has(address)) return;
  _positionHints.set(String(address), Date.now() + POSITION_HINT_TTL_MS);
}

/** True while a hinted account has not been confirmed by a discovery scan. */
export function hasPendingPositionHints() {
  const now = Date.now();
  for (const [address, expiresAt] of _positionHints) {
    if (expiresAt <= now) _positionHints.delete(address);
  }
  return _positionHints.size > 0;
}

// Read-only snapshot for the AUM sampler. Discovery intentionally runs slower
// than the PnL poller, but its latest complete position set is still the best
// signal that a manual deployment has landed before the adoption dwell ends.
// Returning only the timestamp and rows keeps the scheduler decoupled from the
// discovery implementation while avoiding another owner-wide RPC scan.
export function getPositionDiscoverySnapshot() {
  const result = _positionDiscovery.lastResult;
  const pro = proManaged(config.management) && _proUntracked.rows.length ? _proUntracked : null;
  if (!result) return pro ? { snapshot_at: pro.at, positions: pro.rows } : null;
  const rows = Array.isArray(result.positions) ? result.positions : [];
  return {
    // the older of the two: the reader drops a snapshot as a whole when it is stale
    snapshot_at: (pro && pro.at < result.snapshot_at ? pro.at : result.snapshot_at) || null,
    positions: pro ? [...rows, ...pro.rows] : rows,
  };
}

// The deposit/PnL cache is five minutes. Signature checks are the fallback for
// external/manual mutations; normal Meridian mutations invalidate the affected
// position immediately through invalidatePositionPnlCache().
// One per venue: where its records come from and when its signatures were last checked. The
// signature maps, the record cache and the not-indexed guard below are keyed by address and shared.
const DLMM_RECORDS = { lastSignatureCheckAt: 0, active: new Set(), fetch: (pool, wallet) => fetchDlmmPnlForPoolResult(pool, wallet) };
const PRO_RECORDS = {
  lastSignatureCheckAt: 0,
  active: new Set(),
  fetch: async (pool, wallet) => {
    try {
      const list = await fetchProPositions({ wallet, pool, status: "open", timeoutMs: PRO_RECORD_TIMEOUT_MS });
      // Without its three totals a record has no basis; missing must not count as zero. Treated as a
      // failed fetch: the last good record serves on, by the rules of getMeteoraData.
      const bare = list.find((r) => !hasProTotals(r));
      if (bare) throw new Error(`the record of ${bare.positionAddress.slice(0, 8)} has no complete totals`);
      // its token names are mint addresses, where a DLMM record has symbols
      return { ok: true, byAddress: Object.fromEntries(list.map(({ tokenX: _x, tokenY: _y, ...r }) => [r.positionAddress, r])) };
    } catch (e) {
      log("pnl_api", `DLMM Pro records for ${pool.slice(0, 8)} failed: ${e.message}`);
      return { ok: false, byAddress: {} };
    }
  },
};
const _latestSignatureByPosition = new Map();
const _signatureInvalidated = new Set();
// Positions whose MOST RECENT signature read failed (getLatestSig returned undefined): the stored
// signature is then only the last one we knew, so "no transaction since" cannot be confirmed.
// Cleared by the next successful read or by a signature the bot itself confirmed.
const _signatureReadFailed = new Set();
const _directSignatureAt = new Map();

/**
 * Force the deposit-history cache to revalidate a position after an on-chain
 * mutation. The next PnL tick checks only invalidated/missing signatures; the
 * periodic fallback still catches changes made outside Meridian.
 */
export function invalidatePositionPnlCache(positionAddress, {
  poolAddress = null,
  signature = null,
  signatures = [],
} = {}) {
  if (!positionAddress) return;
  const address = String(positionAddress);
  const confirmedSignatures = [
    ...(Array.isArray(signatures) ? signatures : [signatures]),
    signature,
  ].filter((value) => typeof value === "string" && value.length > 0);
  const latestConfirmedSignature = confirmedSignatures.at(-1) || null;
  if (latestConfirmedSignature) {
    // The caller has already waited for confirmation, so the next cache refresh
    // can use this signature directly. This is the common Meridian-originated
    // mutation path and avoids a fan-out getSignaturesForAddress lookup.
    _latestSignatureByPosition.set(address, latestConfirmedSignature);
    _signatureReadFailed.delete(address);
    _signatureInvalidated.delete(address);
    _directSignatureAt.set(address, Date.now());
    noteOwnPositionTx(address); // a signature handed in is the bot's own confirmed transaction
  } else {
    _signatureInvalidated.add(address);
    _directSignatureAt.delete(address);
  }
  _binCoverageCache.delete(address);
  if (poolAddress) {
    _meteoraCache.delete(String(poolAddress));
    return;
  }
  for (const [pool, cached] of _meteoraCache.entries()) {
    if (cached?.sigByPosition && Object.prototype.hasOwnProperty.call(cached.sigByPosition, address)) {
      _meteoraCache.delete(pool);
    }
  }
}

/**
 * Remove a position from the owner-discovery snapshot after a confirmed close.
 * The incremental getProgramAccountsV2 view cannot report deletions reliably,
 * so retaining the old result can make reconciliation resurrect a closed row
 * until the next full owner scan.
 */
export function invalidatePositionDiscovery(positionAddress) {
  if (!positionAddress) return;
  const address = String(positionAddress);
  _positionDiscovery.addresses.delete(address);
  if (Array.isArray(_positionDiscovery.lastResult?.positions)) {
    const positions = _positionDiscovery.lastResult.positions
      .filter((position) => position?.position !== address);
    _positionDiscovery.lastResult = {
      ..._positionDiscovery.lastResult,
      positions,
      total_positions: positions.length,
    };
  }
}

function publicKeyMap(keys) {
  const out = new Map();
  for (const key of keys || []) {
    if (!key) continue;
    const pubkey = key instanceof PublicKey ? key : new PublicKey(key);
    out.set(pubkey.toBase58(), pubkey);
  }
  return out;
}

async function fetchMultipleAccountInfos(keys, { method = "getMultipleAccounts", slots = null } = {}) {
  const uniqueKeys = [...publicKeyMap(keys).values()];
  if (uniqueKeys.length === 0) return [];
  if (slots) return fetchMultipleAccountInfosWithSlot(uniqueKeys, method, slots);

  const infos = [];
  // Sequential chunks keep a large position book from creating another burst
  // while still using getMultipleAccounts for the normal six-position case.
  for (let i = 0; i < uniqueKeys.length; i += RPC_ACCOUNT_BATCH_SIZE) {
    const chunk = uniqueKeys.slice(i, i + RPC_ACCOUNT_BATCH_SIZE);
    const result = await (_positionReadTestDeps?.callRpc ?? callRpc)(
      (connection) => connection.getMultipleAccountsInfo(chunk, "confirmed"),
      { method, itemCount: chunk.length },
    );
    if (!Array.isArray(result) || result.length !== chunk.length) {
      throw new Error(`${method}: answer has ${Array.isArray(result) ? result.length : "no"} entries for ${chunk.length} keys requested`);
    }
    infos.push(...result);
  }
  return infos;
}

// ─── Slot of a valuation read (efficiency review C4, 2026-12-01) ─────────────────────────────
// The valuation read's position and dependency calls keep the context slot of their answer:
// web3.js getMultipleAccountsInfo(keys, "confirmed") is getMultipleAccountsInfoAndContext(keys,
// "confirmed") without the context, so calling the …AndContext method with the same arguments
// sends the SAME request (same JSON-RPC method and params, no minContextSlot) through the SAME pool
// call (callRpcWithConnection = what callRpc wraps): rotation, failover, backoff, error accounting
// and request count are the parent's. Only the answer's context.slot is kept, in `slots`.
async function fetchMultipleAccountInfosWithSlot(uniqueKeys, method, slots) {
  const infos = [];
  for (let i = 0; i < uniqueKeys.length; i += RPC_ACCOUNT_BATCH_SIZE) {
    const chunk = uniqueKeys.slice(i, i + RPC_ACCOUNT_BATCH_SIZE);
    const op = async (connection) => {
      if (typeof connection.getMultipleAccountsInfoAndContext !== "function") {
        // A connection without the …AndContext method (only the test fakes): no slot is known.
        return { context: null, value: await connection.getMultipleAccountsInfo(chunk, "confirmed") };
      }
      return connection.getMultipleAccountsInfoAndContext(chunk, "confirmed");
    };
    const meta = { method, itemCount: chunk.length };
    let answer;
    let url = null;
    if (_positionReadTestDeps?.callRpc) answer = await _positionReadTestDeps.callRpc(op, meta);
    else ({ result: answer, url } = await callRpcWithConnection(op, meta));
    const result = answer?.value;
    if (!Array.isArray(result) || result.length !== chunk.length) {
      throw new Error(`${method}: answer has ${Array.isArray(result) ? result.length : "no"} entries for ${chunk.length} keys requested`);
    }
    slots.push({ slot: validSlot(answer?.context?.slot), url });
    infos.push(...result);
  }
  return infos;
}

/**
 * A KEYLESS label for the endpoint that answered (telemetry only): `helius#k` = the k-th discovered
 * Helius key endpoint, `other#k` = the k-th non-Helius standard endpoint, in the order tools/rpc.js
 * builds its standard pool from the same sources (derived here without touching tools/rpc.js);
 * `unknown` otherwise. Never a URL, never key characters.
 */
const _endpointLabels = new Map();
function endpointLabel(url) {
  if (!url) return null;
  if (_endpointLabels.has(url)) return _endpointLabels.get(url);
  let label = "unknown";
  try {
    const helius = discoverHeliusEndpoints().indexOf(url);
    if (helius >= 0) label = `helius#${helius}`;
    else {
      const others = [process.env.RPC_URL, process.env.RPC_URL_FALLBACK_1, process.env.RPC_URL_FALLBACK_2, "https://api.mainnet-beta.solana.com"]
        .filter(Boolean).filter((u) => !isHeliusRpcUrl(u));
      const other = [...new Set(others)].indexOf(url);
      if (other >= 0) label = `other#${other}`;
    }
  } catch { /* telemetry only */ }
  if (_endpointLabels.size < 64) _endpointLabels.set(url, label);
  return label;
}

/**
 * The slot facts of a completed read: `snapshot_slot` = lowest slot its calls were answered at,
 * `snapshot_slot_max` = highest, `slot_mixed` = a later call answered at a LOWER slot than the
 * first (recorded only — the parent read does the same on many multi-call reads), `slot_endpoint`
 * = keyless label of the first call's endpoint (telemetry only). Null slots when no call carried one.
 */
function readSlotFacts(slots, { countRead = true } = {}) {
  const known = slots.filter((s) => s.slot != null).map((s) => s.slot);
  const first = slots[0]?.slot ?? null;
  const facts = {
    snapshot_slot: known.length ? Math.min(...known) : null,
    snapshot_slot_max: known.length ? Math.max(...known) : null,
    slot_mixed: first != null && known.some((s) => s < first),
    slot_endpoint: endpointLabel(slots[0]?.url),
  };
  // The trailing re-read shadow (readPositionValuationIsolated) is not a valuation read: it is
  // kept out of the [SLOT_STATS] counters (countRead false) and counted by its own module.
  if (countRead) noteValuationRead(facts);
  return facts;
}

/** The slot fields a result carries — NON-enumerable (C4). */
export const SLOT_FIELDS = Object.freeze(["snapshot_slot", "snapshot_slot_max", "slot_mixed", "slot_endpoint"]);
/**
 * Put the read's slot fields on `target` as NON-enumerable properties: the poller gate reads
 * `result.snapshot_slot`, while JSON.stringify, Object.keys, object spread and deep comparison see
 * exactly the parent's shape — nothing new reaches a model prompt, a tool result or a stored
 * document. Copies from `source` (a result or a map's readSlot); a source without a slot copies
 * nothing (the read then passes the gate like any slot-less read). Returns `target`.
 */
export function attachSlotFields(target, source) {
  if (!target || typeof target !== "object" || source?.snapshot_slot == null) return target;
  for (const key of SLOT_FIELDS) {
    Object.defineProperty(target, key, { value: source[key] ?? null, enumerable: false, configurable: true, writable: true });
  }
  return target;
}

/**
 * Confirm that a candidate position account still exists at the current RPC
 * commitment. Used immediately before orphan adoption so a discovery snapshot
 * cannot resurrect a position that was closed after the snapshot was built.
 * Returns null on an RPC failure so callers can retry rather than guessing.
 */
export async function isPositionAccountLive(positionAddress) {
  if (!positionAddress) return null;
  if (proManaged(config.management) && (proSeen(positionAddress) || isProPosition(getTrackedPosition(positionAddress)))) return isProPositionLive(positionAddress);
  try {
    const infos = await fetchMultipleAccountInfos([positionAddress]);
    return infos[0] != null;
  } catch (error) {
    log("pnl_warn", `Position liveness check failed for ${String(positionAddress).slice(0, 8)}: ${error.message}`);
    return null;
  }
}

function accountInfoMap(keys, infos) {
  const map = new Map();
  const uniqueKeys = [...publicKeyMap(keys).values()];
  for (let i = 0; i < uniqueKeys.length; i++) {
    if (infos[i]) map.set(uniqueKeys[i].toBase58(), infos[i]);
  }
  return map;
}

async function fetchMintMetadata(mintKeys) {
  const uniqueMintKeys = [...publicKeyMap(mintKeys).values()];
  const metadataByKey = new Map();
  const missingKeys = [];
  const now = Date.now();

  for (const mintKey of uniqueMintKeys) {
    const key = mintKey.toBase58();
    const cached = _mintMetadataCache.get(key);
    if (cached && now - cached.at < MINT_METADATA_CACHE_TTL_MS) {
      metadataByKey.set(key, cached.metadata);
    } else {
      missingKeys.push(mintKey);
    }
  }

  if (missingKeys.length > 0) {
    const infos = await fetchMultipleAccountInfos(missingKeys, { method: "getMultipleAccounts" });
    const infoByKey = accountInfoMap(missingKeys, infos);
    for (const mintKey of missingKeys) {
      const key = mintKey.toBase58();
      const accountInfo = infoByKey.get(key);
      if (!accountInfo) continue;
      try {
        const metadata = unpackMint(mintKey, accountInfo, accountInfo.owner);
        _mintMetadataCache.set(key, { at: Date.now(), metadata });
        while (_mintMetadataCache.size > MINT_METADATA_CACHE_MAX) {
          _mintMetadataCache.delete(_mintMetadataCache.keys().next().value);
        }
        metadataByKey.set(key, metadata);
      } catch (error) {
        log("pnl_warn", `Could not decode mint metadata for ${key.slice(0, 8)}: ${error.message}`);
        // Preserve the previous outer fallback behavior instead of silently
        // returning an empty RPC portfolio when a required mint is malformed.
        throw error;
      }
    }
  }

  return metadataByKey;
}

function getBinArrayKeysForPosition(address, wrapper, programId) {
  const key = address.toBase58();
  if (typeof wrapper.lowerBinId !== "function" || typeof wrapper.upperBinId !== "function") {
    return wrapper.getBinArrayKeysCoverage(programId);
  }
  const rangeKey = [
    wrapper.lbPair().toBase58(),
    wrapper.lowerBinId().toString(),
    wrapper.upperBinId().toString(),
    programId.toBase58(),
  ].join(":");
  const cached = _binCoverageCache.get(key);
  if (cached?.rangeKey === rangeKey) return cached.keys;

  const keys = wrapper.getBinArrayKeysCoverage(programId);
  _binCoverageCache.set(key, { rangeKey, keys, pool: wrapper.lbPair() });
  while (_binCoverageCache.size > BIN_COVERAGE_CACHE_MAX) {
    _binCoverageCache.delete(_binCoverageCache.keys().next().value);
  }
  return keys;
}

const accountChunkCount = (n) => Math.ceil(n / RPC_ACCOUNT_BATCH_SIZE);

/**
 * The pool and bin-array keys the previous read derived for these positions, or null when the
 * read must stay in two calls: any position without a remembered key set (first read after a
 * start, a new or adopted position, an invalidated one), or a union that would not save a
 * chunk — the single read is used only when ceil(union / 100) ≤ ceil(positions / 100), so with
 * any fallback (⊆ the keys the old second call would read) the total never exceeds today's.
 */
function rememberedDependencyKeys(addresses) {
  const keys = [];
  for (const address of addresses) {
    const cached = _binCoverageCache.get(address.toBase58());
    if (!cached?.pool || !Array.isArray(cached.keys)) return null;
    keys.push(cached.pool, ...cached.keys);
  }
  const union = publicKeyMap([...addresses, SYSVAR_CLOCK_PUBKEY, ...keys]);
  if (accountChunkCount(union.size) > accountChunkCount(addresses.length)) return null;
  return [SYSVAR_CLOCK_PUBKEY, ...keys];
}

/** Test hooks for the known-position read: fake RPC / SDK, and cache resets. */
export function setPositionReadDepsForTests(deps) {
  _positionReadTestDeps = deps || null;
  _DLMM = null;
}
export function resetPositionReadCachesForTests() {
  _binCoverageCache.clear();
  _mintMetadataCache.clear();
}

function extractProgramAccountsV2Page(result) {
  // withContext=true nests the page under result.value; without it the page is
  // returned directly. Accept both shapes so a provider-side compatibility
  // proxy cannot silently turn a discovery result into an empty set.
  const page = result?.value ?? result ?? {};
  return {
    accounts: Array.isArray(page.accounts) ? page.accounts : [],
    paginationKey: page.paginationKey ?? null,
    slot: result?.context?.slot ?? page.context?.slot ?? null,
  };
}

async function discoverPositionAddresses(walletAddress) {
  const now = Date.now();
  const full = !_positionDiscovery.initialized
    || (now - _positionDiscovery.lastFullAt) >= FULL_POSITION_DISCOVERY_INTERVAL_MS;
  const { positionV2Filter, positionOwnerFilter } = await loadDlmmModule();
  const baseParams = {
    encoding: "base64",
    commitment: "confirmed",
    filters: [positionV2Filter(), positionOwnerFilter(new PublicKey(walletAddress))],
    dataSlice: { offset: 0, length: 0 },
    limit: 1000,
    withContext: true,
  };
  if (!full && _positionDiscovery.lastSlot != null) {
    baseParams.changedSinceSlot = _positionDiscovery.lastSlot;
  }

  const pageAddresses = new Set();
  let paginationKey = null;
  let latestSlot = _positionDiscovery.lastSlot;
  let pageCount = 0;
  do {
    const params = paginationKey ? { ...baseParams, paginationKey } : baseParams;
    const result = await callRpcMethod(
      "getProgramAccountsV2",
      [DLMM_PROGRAM_ID.toBase58(), params],
      { itemCount: params.limit },
    );
    const page = extractProgramAccountsV2Page(result);
    for (const account of page.accounts) {
      if (account?.pubkey) pageAddresses.add(String(account.pubkey));
    }
    if (Number.isFinite(Number(page.slot))) latestSlot = Number(page.slot);
    paginationKey = page.paginationKey;
    pageCount++;
    if (pageCount > MAX_POSITION_DISCOVERY_PAGES) {
      throw new Error(`getProgramAccountsV2 exceeded ${MAX_POSITION_DISCOVERY_PAGES} pages`);
    }
  } while (paginationKey);

  const previous = _positionDiscovery.addresses;
  const next = full ? pageAddresses : new Set([...previous, ...pageAddresses]);
  const added = [...next].filter((address) => !previous.has(address));
  const removed = full ? [...previous].filter((address) => !next.has(address)) : [];
  const hinted = [];
  for (const [address, expiresAt] of _positionHints) {
    if (next.has(address) || expiresAt <= now) _positionHints.delete(address);
    else hinted.push(address);
  }

  _positionDiscovery.initialized = true;
  _positionDiscovery.addresses = next;
  if (full) _positionDiscovery.lastFullAt = now;
  if (latestSlot != null) _positionDiscovery.lastSlot = latestSlot;

  return {
    full,
    added: [...added, ...hinted],
    removed,
    changed: full || added.length > 0 || hinted.length > 0 || pageAddresses.size > 0,
    addresses: [...next, ...hinted],
    hinted,
  };
}

/**
 * Read the given position accounts and everything a valuation needs (clock, pools, bin arrays,
 * mints) into the map buildPositionsFromMap values. `singleRead: false` is the pre-2026-12-01
 * two-call read, kept for the equivalence tests.
 */
export async function buildPositionMapFromAccounts(positionAddresses, opts = {}) {
  const addresses = [...publicKeyMap(positionAddresses).values()];
  if (addresses.length === 0) return new Map();
  const slots = [];
  const map = await readPositionMap(addresses, opts, slots);
  // The slots of the read (C4) — not an enumerable property, so the map compares as before.
  Object.defineProperty(map, "readSlot", { value: readSlotFacts(slots, { countRead: opts?.countRead !== false }), enumerable: false, configurable: true });
  return map;
}

async function readPositionMap(addresses, { requireOwner = null, requireOwnerFor = null, singleRead = true } = {}, slots) {

  const mod = await loadDlmmModule();
  if (!_DLMM) _DLMM = mod.default;
  const {
    ClockLayout,
    createProgram,
    decodeAccount,
    wrapPosition,
  } = mod;
  const decodeConnection = _positionReadTestDeps?.connection ?? getPnlConnection();
  const program = createProgram(decodeConnection);

  // 1) Read only the known position accounts. This replaces the expensive
  // owner-wide getProgramAccounts call in the fast PnL path.
  // Efficiency review R1 (2026-12-01): when every position has a remembered pool + bin-array
  // key set, those keys and the clock go into the SAME getMultipleAccounts (one slot, one
  // endpoint per chunk). Step 2 still derives the keys from the accounts just read; if the
  // remembered set did not cover them all, the whole dependency set is read again (see step 2).
  const prefetchKeys = singleRead ? rememberedDependencyKeys(addresses) : null;
  let positionInfoByAddress;
  let prefetched = null; // { requested: Set<base58>, infoByKey: Map<base58, AccountInfo> }
  if (prefetchKeys) {
    const unionKeys = [...addresses, ...prefetchKeys];
    const unionInfos = await fetchMultipleAccountInfos(unionKeys, { slots });
    const infoByKey = accountInfoMap(unionKeys, unionInfos);
    prefetched = { requested: new Set(publicKeyMap(unionKeys).keys()), infoByKey };
    positionInfoByAddress = infoByKey;
  } else {
    const positionInfos = await fetchMultipleAccountInfos(addresses, { slots });
    positionInfoByAddress = accountInfoMap(addresses, positionInfos);
  }
  const wrappers = [];
  for (const address of addresses) {
    const accountInfo = positionInfoByAddress.get(address.toBase58());
    if (!accountInfo) continue; // closed between ticks
    try {
      const wrapper = wrapPosition(program, address, accountInfo);
      if (requireOwnerFor?.has(address.toBase58()) && wrapper.owner()?.toBase58?.() !== requireOwner) {
        _positionHints.delete(address.toBase58());
        log("pnl_warn", `Ignoring hinted position ${address.toBase58().slice(0, 8)}: not owned by this wallet`);
        continue;
      }
      wrappers.push({ address, wrapper });
    } catch (error) {
      log("pnl_warn", `Skipping undecodable position ${address.toBase58().slice(0, 8)}: ${error.message}`);
    }
  }
  if (wrappers.length === 0) return new Map();

  // 2) Derive the pool and bin-array dependencies now that position wrappers
  // are decoded. Both sets are read together below (or were already read with
  // the position accounts — R1 above). Bin-array addresses depend
  // on the position range, but not on the live lbPair account contents, so
  // there is no correctness reason to put them in a separate RPC round trip.
  const poolKeys = [...publicKeyMap(wrappers.map(({ wrapper }) => wrapper.lbPair())).values()];
  const binKeysByPosition = new Map();
  const binKeys = [];
  for (const { address, wrapper } of wrappers) {
    const keys = getBinArrayKeysForPosition(address, wrapper, program.programId);
    binKeysByPosition.set(address.toBase58(), keys);
    binKeys.push(...keys);
  }
  const uniqueBinKeys = [...publicKeyMap(binKeys).values()];
  const poolAndBinReadKeys = [SYSVAR_CLOCK_PUBKEY, ...poolKeys, ...uniqueBinKeys];
  let poolAndBinInfoByKey;
  if (prefetched) {
    // Every derived dependency key (clock, pools, bin arrays) was requested by the first read
    // -> use its answer. Any key it did not request (a re-ranged or new position's bin arrays)
    // -> re-read the WHOLE dependency set in one fallback call, exactly what the old second call
    // read, so on that tick a pool's active bin and its bin arrays come from the same call (one
    // slot, one endpoint per chunk), never from a mix of two calls. A key the answer returned as
    // missing counts as read: the position account itself comes from the first call, so an array
    // created after it can only hold liquidity that account has no share in.
    const needsFallback = poolAndBinReadKeys.some((key) => !prefetched.requested.has(key.toBase58()));
    if (needsFallback) {
      poolAndBinInfoByKey = accountInfoMap(poolAndBinReadKeys, await fetchMultipleAccountInfos(poolAndBinReadKeys, { slots }));
    } else {
      poolAndBinInfoByKey = new Map();
      for (const key of publicKeyMap(poolAndBinReadKeys).keys()) {
        const info = prefetched.infoByKey.get(key);
        if (info) poolAndBinInfoByKey.set(key, info);
      }
    }
  } else {
    const poolAndBinInfos = await fetchMultipleAccountInfos(poolAndBinReadKeys, { slots });
    poolAndBinInfoByKey = accountInfoMap(poolAndBinReadKeys, poolAndBinInfos);
  }
  const clockInfo = poolAndBinInfoByKey.get(SYSVAR_CLOCK_PUBKEY.toBase58());
  if (!clockInfo) throw new Error("Clock account unavailable while reading known positions");
  const clock = ClockLayout.decode(clockInfo.data);
  const lbPairByKey = new Map();
  for (const poolKey of poolKeys) {
    const accountInfo = poolAndBinInfoByKey.get(poolKey.toBase58());
    if (accountInfo) lbPairByKey.set(poolKey.toBase58(), decodeAccount(program, "lbPair", accountInfo.data));
  }
  for (const [key, lbPair] of lbPairByKey) notePoolBaseFee(key, lbPair); // memory only (pool-base-fee.js)

  // 3) Decode the bin arrays from the same account batch as the pools.
  const binArrayMap = new Map();
  for (const binKey of uniqueBinKeys) {
    const accountInfo = poolAndBinInfoByKey.get(binKey.toBase58());
    if (accountInfo) binArrayMap.set(binKey.toBase58(), decodeAccount(program, "binArray", accountInfo.data));
  }

  // 4) Mint metadata is static for a pool, so fetch each unique mint once.
  const mintKeys = [];
  for (const lbPair of lbPairByKey.values()) {
    mintKeys.push(lbPair.tokenXMint, lbPair.tokenYMint);
    for (const reward of lbPair.rewardInfos || []) {
      if (reward?.mint && !reward.mint.equals(PublicKey.default)) mintKeys.push(reward.mint);
    }
  }
  const mintByKey = await fetchMintMetadata(mintKeys);

  const map = new Map();
  for (const { address, wrapper } of wrappers) {
    const poolKey = wrapper.lbPair();
    const poolKeyString = poolKey.toBase58();
    const lbPair = lbPairByKey.get(poolKeyString);
    if (!lbPair) continue;
    const tokenXMint = mintByKey.get(lbPair.tokenXMint.toBase58());
    const tokenYMint = mintByKey.get(lbPair.tokenYMint.toBase58());
    if (!tokenXMint || !tokenYMint) {
      log("pnl_warn", `Skipping ${address.toBase58().slice(0, 8)}: pool mint account unavailable`);
      continue;
    }
    const rewardMints = (lbPair.rewardInfos || []).map((reward) =>
      reward?.mint && !reward.mint.equals(PublicKey.default)
        ? (mintByKey.get(reward.mint.toBase58()) || null)
        : null
    );
    const positionData = await _DLMM.processPosition(
      program,
      lbPair,
      clock,
      wrapper,
      tokenXMint,
      tokenYMint,
      rewardMints[0] || null,
      rewardMints[1] || null,
      new Map((binKeysByPosition.get(address.toBase58()) || [])
        .map((key) => [key.toBase58(), binArrayMap.get(key.toBase58())])
        .filter(([, value]) => value))
    );
    if (!positionData) continue;
    if (!map.has(poolKeyString)) {
      map.set(poolKeyString, {
        publicKey: poolKey,
        lbPair,
        tokenX: { mint: tokenXMint },
        tokenY: { mint: tokenYMint },
        lbPairPositionsData: [],
      });
    }
    map.get(poolKeyString).lbPairPositionsData.push({ publicKey: address, positionData });
  }
  return map;
}

let _latestSigReaderForTests = null; // test seam: (addr) => signature | null | undefined (undefined = read failed)
export function setLatestSigReaderForTests(fn) { _latestSigReaderForTests = typeof fn === "function" ? fn : null; }
async function getLatestSig(addr) {
  if (_latestSigReaderForTests) {
    // The seam may answer { signature, err } to model a failed transaction.
    const got = await _latestSigReaderForTests(addr);
    if (got && typeof got === "object") { _latestSigTxFailed.set(addr, !!got.err); return got.signature ?? null; }
    if (got !== undefined) _latestSigTxFailed.set(addr, false);
    return got;
  }
  try {
    const sigs = await callRpc(
      (conn) => conn.getSignaturesForAddress(new PublicKey(addr), { limit: 1 }),
      { method: "getSignaturesForAddress", itemCount: 1 },
    );
    _latestSigTxFailed.set(addr, !!sigs?.[0]?.err); // same answer: no request
    return sigs?.[0]?.signature ?? null;
  } catch {
    // Preserve the previous value on a transient RPC failure. Treating an
    // unavailable lookup as a real null signature would invalidate the cache
    // and cause an unnecessary Meteora API fetch on the next tick.
    return undefined;
  }
}

async function getMeteoraData(walletAddress, flat, venue = DLMM_RECORDS) {
  const ttlMs = Math.max(0, Number(config.pnl.depositCacheTtlSec ?? 300)) * 1000;
  const positionsByPool = new Map();
  for (const f of flat) {
    if (!positionsByPool.has(f.pool)) positionsByPool.set(f.pool, []);
    positionsByPool.get(f.pool).push(f.position);
  }

  const positionAddresses = [...new Set(flat.map((f) => f.position).filter(Boolean))];
  venue.active = new Set(positionAddresses);
  const activePositions = new Set([...DLMM_RECORDS.active, ...PRO_RECORDS.active]); // what the other venue read stays
  for (const address of _signatureInvalidated) {
    if (!activePositions.has(address)) _signatureInvalidated.delete(address);
  }
  for (const address of _latestSignatureByPosition.keys()) {
    if (!activePositions.has(address)) _latestSignatureByPosition.delete(address);
  }
  for (const address of _directSignatureAt.keys()) {
    if (!activePositions.has(address)) _directSignatureAt.delete(address);
  }
  for (const address of _signatureReadFailed) {
    if (!activePositions.has(address)) _signatureReadFailed.delete(address);
  }
  for (const address of _latestSigTxFailed.keys()) {
    if (!activePositions.has(address)) _latestSigTxFailed.delete(address);
  }
  const signatureIntervalMs = Math.max(1, Number(config.pnl.signatureCheckIntervalSec ?? 300)) * 1000;
  const periodicRefreshDue = Date.now() - venue.lastSignatureCheckAt >= signatureIntervalMs;
  const periodicRefreshBaseline = venue.lastSignatureCheckAt;
  const directSignaturesFreshForPeriodicFallback = new Set(
    positionAddresses.filter((address) => (_directSignatureAt.get(address) || 0) > periodicRefreshBaseline),
  );
  const addressesNeedingRefresh = periodicRefreshDue
    ? positionAddresses.filter((address) => !directSignaturesFreshForPeriodicFallback.has(address))
    : positionAddresses.filter((address) => !_latestSignatureByPosition.has(address) || _signatureInvalidated.has(address));
  if (addressesNeedingRefresh.length > 0) {
    const signatures = await Promise.all(addressesNeedingRefresh.map(async (address) => [address, await getLatestSig(address)]));
    for (const [address, signature] of signatures) {
      if (signature === undefined) _signatureReadFailed.add(address);
      else _signatureReadFailed.delete(address);
      if (signature !== undefined || !_latestSignatureByPosition.has(address)) {
        _latestSignatureByPosition.set(address, signature ?? null);
      }
      // A failed event-triggered check is retried by the periodic fallback;
      // retaining the prior signature keeps the deposit cache valid meanwhile.
      _signatureInvalidated.delete(address);
    }
  }
  // Advance the periodic fallback clock even when direct Meridian signatures
  // satisfied this pass and no getSignaturesForAddress lookup was needed. This
  // prevents a fresh direct signature from suppressing external/manual-change
  // detection forever while still avoiding the redundant immediate lookup.
  if (periodicRefreshDue) venue.lastSignatureCheckAt = Date.now();

  // Transaction-not-indexed guard (tx-unindexed.js): judge each position's account stamp of THIS
  // read against the last one. Off: nothing below runs and the cache logic is as before.
  const txGuardMode = txUnindexedGuardMode(config.management);
  const txGuardOn = txGuardMode !== "off";
  const txEvents = [];
  // Off: the tracker holds nothing, so a later switch to shadow / enforce starts from first sight
  // instead of comparing against stamps and totals from before the switch.
  if (!txGuardOn && _txGuard.size() > 0) _txGuard.reset();
  if (txGuardOn) {
    try {
      _txGuard.prune(activePositions);
      const now = Date.now();
      for (const f of flat) {
        if (!f.position) continue;
        const tracked = getTrackedPosition(f.position);
        txEvents.push(..._txGuard.observe(f.position, {
          stamp: f.chain ?? null,
          sig: _latestSignatureByPosition.get(f.position),
          sigTxFailed: _latestSigTxFailed.get(f.position) === true,
          ownFlow: !!(tracked && pendingFlowFor(tracked)),
          now,
        }));
      }
    } catch (e) {
      log("pnl_warn", `[TX_UNINDEXED] guard error: ${e.message}`);
    }
  }

  const byPosition = {};
  await Promise.all([...positionsByPool.entries()].map(async ([pool, positionAddrs]) => {
    const cached = _meteoraCache.get(pool);
    const sigByPosition = {};
    for (const addr of positionAddrs) {
      sigByPosition[addr] = _latestSignatureByPosition.get(addr) ?? null;
    }

    const ageOk = cached && Date.now() - cached.at < ttlMs;
    const sigsMatch = cached && positionAddrs.every((a) => cached.sigByPosition?.[a] === sigByPosition[a]);
    // The signatures match only because a failed read kept the old one: unconfirmed, so a stale
    // record must not be served (the whole-record cache hit above is unchanged).
    const sigsConfirmed = !positionAddrs.some((a) => _signatureReadFailed.has(a));

    // An open not-indexed episode refetches the record every TX_UNINDEXED_RETRY_MS instead of
    // serving the cached one for the whole TTL (a failed refresh still waits out its back-off).
    const txRetryDue = txGuardOn && positionAddrs.some((a) => _txGuard.retryDue(a, Date.now()));
    const cacheHit = !!(ageOk && sigsMatch);
    // The last reading on this record was extreme_divergence: ask again after 20 s, not after the TTL.
    const divergent = cacheHit ? positionAddrs.filter((a) => _divergence.due(a, cached.at)) : [];
    for (const a of divergent) _divergence.noteTry(a);

    let data;
    if (cacheHit && !txRetryDue && !divergent.length) {
      data = cached.byPosition;
    } else if (!cacheHit && cached && Date.now() < (cached.retryAt || 0)) {
      // A failed refresh is retried after METEORA_PNL_RETRY_MS, not on every 5 s tick.
      data = meteoraFallbackRecords(cached, sigsMatch && sigsConfirmed, ttlMs);
    } else {
      const got = await venue.fetch(pool, walletAddress);
      if (got.ok) {
        data = got.byAddress;
        const at = Date.now();
        _meteoraCache.set(pool, { at, byPosition: data, sigByPosition });
        for (const obj of Object.values(data || {})) if (obj && typeof obj === "object") _meteoraFetchedAt.set(obj, at);
        if (txGuardOn) {
          try { for (const a of positionAddrs) txEvents.push(..._txGuard.noteFetch(a, recordTotals(data?.[a]), at)); } catch { /* guard only */ }
        }
      } else if (cacheHit) {
        // Only a retry (not-indexed guard, divergence) asked for this fetch; the cache entry is healthy (inside its
        // lifetime, signatures match). A failure leaves the entry exactly as it was — no
        // retryAt, so readPositionValuationIsolated / peekDepositRecordForReread still see a
        // plain cache entry — and this read is served the cache hit it would have had without
        // the retry. The next one waits out the C3 back-off.
        data = cached.byPosition;
        for (const a of positionAddrs) _divergence.noteFetchFailed(a, Date.now(), METEORA_PNL_RETRY_MS);
        try { for (const a of positionAddrs) _txGuard.noteFetchFailed(a, Date.now(), METEORA_PNL_RETRY_MS); } catch { /* guard only */ }
      } else {
        if (txGuardOn) { try { for (const a of positionAddrs) _txGuard.noteFetchFailed(a, Date.now()); } catch { /* guard only */ } }
        // C3 (2026-12-01): a failed or timed-out refresh used to be cached as an EMPTY answer for
        // the whole TTL (300 s), so the deposit basis fell back for five minutes. Now the last
        // good entry is kept (its fetch time and signatures unchanged) and served while the
        // positions' signatures still match it — no transaction since, so its deposits,
        // withdrawals and claimed fees are still right — for at most METEORA_PNL_LAST_GOOD_MAX_MS.
        // A position whose latest signature read FAILED counts as unconfirmed: no copy, {} (the
        // external top-up / flow could otherwise sit on a basis up to 30 min old).
        // Past the normal cache lifetime only the BASIS fields are served (review M1: a stale
        // Meteora PnL would make our own reading "extreme_divergence" and pause the exits; a
        // stale feePerTvl24h would feed the low-yield exit). Otherwise the read gets {} exactly
        // as before. Retried after METEORA_PNL_RETRY_MS.
        const keep = cached && cached.at > 0 ? cached : { at: 0, byPosition: {}, sigByPosition: {} };
        const entry = { ...keep, retryAt: Date.now() + METEORA_PNL_RETRY_MS };
        _meteoraCache.set(pool, entry);
        data = meteoraFallbackRecords(entry, cached && cached.at > 0 ? (sigsMatch && sigsConfirmed) : false, ttlMs);
      }
    }
    for (const addr of positionAddrs) byPosition[addr] = data[addr] || null;
    // A position with no totals held yet (first sight on a warm cache, re-seen after a read
    // without it) takes them from the record this read is served, cache hit included.
    if (txGuardOn) { try { for (const a of positionAddrs) _txGuard.seedTotals(a, recordTotals(data?.[a])); } catch { /* guard only */ } }
  }));

  if (txGuardOn) {
    // The start line only for an episode still waiting for a move after this read's fetch (one that
    // Meteora already shows gets "indexed after 0 s" from noteFetch instead).
    try { for (const address of positionAddresses) txEvents.push(..._txGuard.announce(address)); } catch { /* guard only */ }
    emitTxUnindexedEvents(txEvents, txGuardMode);
  }
  return byPosition;
}

/** Test hooks for the deposit-history cache (efficiency review C3). */
export const getMeteoraDataForTests = (walletAddress, flat) => getMeteoraData(walletAddress, flat);
export function resetMeteoraCacheForTests() { _meteoraCache.clear(); _signatureReadFailed.clear(); _txGuard.reset(); _latestSigTxFailed.clear(); _divergence.reset(); }
export const divergenceRunsForTests = () => _divergence.size();
export const buildPositionsFromMapForTests = (walletAddress, map) => buildPositionsFromMap(walletAddress, map);

function mapEntries(map) {
  return map instanceof Map ? [...map.entries()] : Object.entries(map || {});
}

// ─── Asset-aware position valuation ────────────────────────────
// The bot's normal deployment is token-X/meme + token-Y/SOL, but adopted/manual
// positions can use any pair orientation. Keep this calculation pure so the
// exact incident can be replayed without an RPC or state mutation.
/**
 * Capital a position's PnL % is measured on (2026-10-03). Any re-range of a position
 * account — the bot's in-place straddle (two RebalanceLiquidity calls) or a Rebalance in
 * Meteora's UI (detected as "External rebalance", rebalance_count) — withdraws everything
 * and re-deposits it, and Meteora counts every re-deposit in allTimeDeposits: one UI
 * rebalance doubles the deposits, several push them to 3–5× (74 positions since 09-01;
 * SAPLING-SOL's 0.4 SOL showed 1.03 SOL, so a real −10.4 % read −4.03 % and the −15 %
 * stop would only have fired at a real −38 %). Deposits and withdrawals inflate together,
 * so the SOL pnl is right; only the denominator is wrong. For a re-ranged position it is
 * the capital (amount_sol — kept on net deposits by the capital-change reconciler, which
 * a rebalance does not move); everything else keeps Meteora's deposits.
 */
//
// 2026-12-06 (redeposit-basis.js): a Meteora-UI Rebalance that keeps the SAME bin range doubles the
// deposits too but moves no re-range counter; it is counted as `redeposit_count`, which joins the
// re-ranged test only while redepositBasisMode=enforce (`mode`, default the live config). So does
// (2026-12-26) an adopted position whose account was re-deposited BEFORE the bot adopted it
// (preAdoptionHistory: the adoption basis carries deposits and withdrawals above the capital).
export function pnlPctBasisSol(tracked, depositsSol, mode = redepositBasisMode(config.management)) {
  return pctBasisSol(tracked, depositsSol, mode);
}

/** Re-express a percent measured on Meteora's deposits as a percent of the capital. */
export function rescalePctToCapital(pct, tracked, depositsSol, mode = redepositBasisMode(config.management)) {
  if (pct == null || !Number.isFinite(Number(pct))) return pct;
  const dep = Number(depositsSol);
  const base = pnlPctBasisSol(tracked, dep, mode);
  return base > 0 && dep > 0 && base !== dep ? (Number(pct) * dep) / base : Number(pct);
}

/**
 * USD price of the base token implied by the pool's active bin:
 *   price(bin) = (1 + binStep/1e4)^bin × 10^(decX − decY)  [quote per base]  × quote USD price.
 * null when the active bin, the bin step or the quote price is unknown (caller falls back to
 * the market feed).
 */
export function poolPriceUsdOfBase(f, { decX, decY, priceY } = {}) {
  if (f?.price > 0) return Number(priceY) > 0 ? f.price * Number(priceY) : null; // the venue gives the exact price
  const active = f?.active, binStep = f?.binStep;
  if (active == null || binStep == null || !Number.isFinite(Number(active)) || !(Number(binStep) > 0)) return null;
  if (!(Number(priceY) > 0)) return null;
  const perBase = Math.pow(1 + Number(binStep) / 1e4, Number(active)) * Math.pow(10, Number(decX) - Number(decY));
  return Number.isFinite(perBase) && perBase > 0 ? perBase * Number(priceY) : null;
}

/**
 * Mints, decimals and the two candidate USD prices of the base token for one valuation: the
 * market feed's (`marketPriceX`, 0 when unknown) and the pool's active-bin price (`poolPriceX`,
 * null when unknown). Pure; the head of calculateAssetAwareValue, shared with the display-only
 * market-price valuation (marketPriceValuation).
 */
export function resolveBasePrices(f, prices = {}, solUsd, tracked = null) {
  const profile = tracked?.asset_profile || {};
  const tokenXMint = f.tokenXMint || f.baseMint || profile.token_x_mint || null;
  const tokenYMint = f.tokenYMint || profile.token_y_mint || null;
  const marketPriceX = tokenXMint ? (prices[tokenXMint] ?? 0) : 0;
  const priceY = tokenYMint
    ? (prices[tokenYMint] ?? (tokenYMint === config.tokens.SOL ? (solUsd ?? 0) : 0))
    : 0;

  const decX = Number.isFinite(Number(f.decX)) ? Number(f.decX) : (profile.token_x_decimals ?? 9);
  const decY = Number.isFinite(Number(f.decY)) ? Number(f.decY) : (profile.token_y_decimals ?? 9);
  const poolPriceX = poolPriceUsdOfBase(f, { decX, decY, priceY, tokenYMint });
  return { tokenXMint, tokenYMint, marketPriceX, priceY, decX, decY, poolPriceX };
}

/**
 * `opts.basePriceUsd` (display only, market-pnl.js): value the base token at this USD price
 * instead of the pool / market choice below. Everything else — amounts, deposits, withdrawals,
 * claimed-fee floor, pending-flow and flow-basis offset, capital basis — is the same math.
 */
export function calculateAssetAwareValue(f, prices = {}, solUsd, meteora = null, solMode = false, tracked = null, opts = {}) {
  const { tokenXMint, tokenYMint, marketPriceX, priceY, decX, decY, poolPriceX } = resolveBasePrices(f, prices, solUsd, tracked);
  // The base token is valued at the POOL's active-bin price, read in the same RPC scan as the
  // position's token amounts — not at Jupiter's market-wide USD price. That feed lags and
  // jitters against the pool (measured 2026-10-04: swordcat −4.7 % → +1.9 % in 12 s, JEANPHIL
  // ±1.2 %, a thin pool −12 %), which produced (a) PnL reading HIGH for 10–15 s while the
  // price dumped (new token amounts × the old price: knightcat +5 % then −5.8 %, SPLICE) and
  // (b) ±1.5 pp noise at an unchanged bin — CLAUDIA-SOL trailing fired at "0.49 %" and
  // settled at 1.91 %. Meteora's own figures use the pool price, so live and settled now agree.
  const usePool = String(config.management?.valuationPriceSource ?? "pool") !== "market" && poolPriceX != null;
  const override = Number(opts?.basePriceUsd);
  const priceX = opts?.basePriceUsd != null && Number.isFinite(override) && override > 0
    ? override
    : (usePool ? poolPriceX : marketPriceX);
  const xHuman = safeNum(f.xRaw) / 10 ** decX;
  const yHuman = safeNum(f.yRaw) / 10 ** decY;
  const balancesUsd = xHuman * priceX + yHuman * priceY;
  const balancesSol = solUsd > 0 ? balancesUsd / solUsd : 0;

  const feeXHuman = safeNum(f.feeXRaw) / 10 ** decX;
  const feeYHuman = safeNum(f.feeYRaw) / 10 ** decY;
  const claimableUsd = feeXHuman * priceX + feeYHuman * priceY;
  const claimableSol = solUsd > 0 ? claimableUsd / solUsd : 0;

  let depositsUsd = safeNum(meteora?.allTimeDeposits?.total?.usd);
  let depositsSol = safeNum(meteora?.allTimeDeposits?.total?.sol);
  let withdrawUsd = safeNum(meteora?.allTimeWithdrawals?.total?.usd);
  let withdrawSol = safeNum(meteora?.allTimeWithdrawals?.total?.sol);

  // Fallback deposit basis for adopted/manual positions when Meteora indexer is unindexed
  if (depositsSol <= 0 && safeNum(tracked?.amount_sol) > 0) {
    depositsSol = safeNum(tracked.amount_sol);
    if (depositsUsd <= 0 && solUsd > 0) {
      depositsUsd = depositsSol * solUsd;
    }
  } else if (depositsUsd <= 0 && safeNum(tracked?.initial_value_usd) > 0) {
    depositsUsd = safeNum(tracked.initial_value_usd);
    if (depositsSol <= 0 && solUsd > 0) {
      depositsSol = depositsUsd / solUsd;
    }
  }

  // In-place capital flows the indexer has not seen yet (state.recordPendingFlow).
  // An in-place straddle withdraws SOL from the SAME account; the on-chain balance
  // drops at once while allTimeWithdrawals lags, so pnl read the withdrawn half as a
  // loss (tOpenAI-SOL 2026-09-29: +1.61% → −49.20% in one valuation → stop loss).
  // Until the indexer's net (deposits − withdrawals) matches the net we recorded,
  // value against ours. Compared on the net because Meteora may book a rebalance
  // gross (withdraw all + re-deposit) or net.
  // Own-flow basis offset (2026-10-04): Meteora books a straddle's base deposit at the pool
  // price when it LANDS, not at what we paid for it. swordcat-SOL: the price ran 10 bins
  // between the buy and the deposit, so Meteora's net deposit settled ◎0.096 above the SOL we
  // actually put in; when the pending flow expired the valuation switched to Meteora's net,
  // pnl stepped +16 % → +7 % at an unchanged bin and the difference was booked as outside
  // capital. The settled difference is kept (state.settlePendingFlow) and applied from then on.
  const basisOffsetSol = Number(tracked?.flow_basis_offset_sol);
  if (Number.isFinite(basisOffsetSol) && basisOffsetSol !== 0) {
    withdrawSol += basisOffsetSol;
    const offUsd = Number(tracked?.flow_basis_offset_usd);
    withdrawUsd += Number.isFinite(offUsd) ? offUsd : basisOffsetSol * solUsd;
  }
  const flowState = resolvePendingFlow(tracked?.pending_flow, pendingFlowFor(tracked), {
    netIndexedSol: depositsSol - withdrawSol, netIndexedUsd: depositsUsd - withdrawUsd,
  });
  const flowPending = flowState.pending;
  const flowSettle = flowState.settle;
  if (flowState.applySol) {
    withdrawSol += flowState.applySol;
    withdrawUsd += flowState.applyUsd;
  }

  // Claimed fees: floor the indexer's cumulative total with our own claim ledger
  // (state.recordClaim). Claimable fees above are read ON-CHAIN and zero out the
  // instant a claim lands, but allTimeFees comes from the Meteora indexer, which
  // lags — and the sig-invalidated cache below then pins that stale value for up
  // to depositCacheTtlSec. In that window the fee is in NEITHER term and pnl_pct
  // collapses by the fee %, firing phantom TRAILING_TP / STOP_LOSS
  // exits on a position that never moved.
  const trackedClaimedTrueUsd = safeNum(tracked?.total_fees_claimed_true_usd);
  const trackedClaimedSol = safeNum(tracked?.total_fees_claimed_sol);
  const trackedClaimedLegacy = safeNum(tracked?.total_fees_claimed_usd);

  // Each ledger floor stays in its own unit. Converting the other unit at TODAY's SOL
  // price mixed timeframes (deposits/withdrawals are valued when they happened) and,
  // through max(), only ever inflated PnL: baton-SOL 2026-09-29 showed −$24.27 vs
  // Meteora's −$37.55 because 0.7037 claimed SOL was re-priced at $119.56 instead of
  // the ~$101 it was worth when claimed; the SOL side does the mirror when SOL falls.
  // The cross-unit conversion is only a fallback when the ledger has nothing in the unit.
  const ledgerUsdSameUnit = Math.max(trackedClaimedTrueUsd, !solMode ? trackedClaimedLegacy : 0);
  const ledgerSolSameUnit = Math.max(trackedClaimedSol, solMode ? trackedClaimedLegacy : 0);
  const ledgerUsd = ledgerUsdSameUnit > 0
    ? ledgerUsdSameUnit
    : (ledgerSolSameUnit > 0 && solUsd > 0 ? ledgerSolSameUnit * solUsd : 0);
  const ledgerSol = ledgerSolSameUnit > 0
    ? ledgerSolSameUnit
    : (ledgerUsdSameUnit > 0 && solUsd > 0 ? ledgerUsdSameUnit / solUsd : 0);
  const claimedUsd = Math.max(safeNum(meteora?.allTimeFees?.total?.usd), ledgerUsd);
  const claimedSol = Math.max(safeNum(meteora?.allTimeFees?.total?.sol), ledgerSol);

  const pnlUsd = balancesUsd + withdrawUsd + claimableUsd + claimedUsd - depositsUsd;
  const pnlSol = balancesSol + withdrawSol + claimableSol + claimedSol - depositsSol;
  // Percent basis: the capital, not Meteora's gross deposits, for a straddled position.
  const pctBaseSol = pnlPctBasisSol(tracked, depositsSol);
  const pctBaseUsd = depositsSol > 0 ? depositsUsd * (pctBaseSol / depositsSol) : depositsUsd;
  const pctUsd = pctBaseUsd > 0 ? (pnlUsd / pctBaseUsd) * 100 : 0;
  const pctSol = pctBaseSol > 0 ? (pnlSol / pctBaseSol) * 100 : 0;

  // Rule basis is ALWAYS SOL, independent of the solMode display toggle. Every
  // exit rule (stop, trailing, take-profit, harvest, fast paths) reads pnl_pct /
  // effective_pnl_pct, and the capital we manage is SOL: a USD basis would read a
  // SOL/USD decline as a position loss (−10% SOL/USD ≈ −10% "PnL" on a SOL-heavy
  // ladder that has not lost a lamport) and fire stops on market beta. USD PnL
  // stays available as pctUsd / pnl_pct_usd for display only.
  const ourPct = pctSol;

  // Fee yield & IL decomposition (net effective yield) — same SOL basis.
  const basis = pctBaseSol;
  const totalFees = claimedSol + claimableSol;
  const totalHoldings = balancesSol + withdrawSol;
  const feeYieldPct = basis > 0 ? (totalFees / basis) * 100 : 0;
  const ilPct = basis > 0 ? ((totalHoldings - depositsSol) / basis) * 100 : 0;
  const effectivePnlPct = ourPct;

  const meteoraPct = f.venue === DLMM_PRO ? proReportedPct(meteora, solUsd > 0 ? priceX / solUsd : null) : maybeNum(meteora?.pnlSolPctChange);
  const reportedPct = rescalePctToCapital(meteoraPct, tracked, depositsSol);
  const pnlPctDiff = reportedPct != null ? Math.abs(ourPct - reportedPct) : null;
  const holdsTokenX = xHuman > 0 || feeXHuman > 0;
  const holdsTokenY = yHuman > 0 || feeYHuman > 0;
  const metadataMissing = !tokenXMint || !tokenYMint;
  const priceMissing = !(solUsd > 0)
    || (holdsTokenX && !(priceX > 0))
    || (holdsTokenY && !(priceY > 0));
  const depositsMissing = depositsSol <= 0;
  const extremeLimit = Math.max(10, Number(config.management?.pnlExtremeDivergencePct ?? 50));
  // Meteora's reported pct lags the same way while a flow is pending — not evidence.
  const extremeDivergence = !flowPending && pnlPctDiff != null && pnlPctDiff > extremeLimit;
  const emptyReason = f.venue === DLMM_PRO ? proEmptyProblem(f, { withdrawSol, pnlSol, depositsSol, tracked }) : null;
  const quality = metadataMissing
    ? "missing_asset_metadata"
    : priceMissing
      ? "missing_price"
      : depositsMissing
        ? "missing_deposits"
        : emptyReason
          ? "withdrawal_unindexed"
        : extremeDivergence
          ? "extreme_divergence"
          : "valid";
  const qualityReason = metadataMissing
    ? "token mints unavailable"
    : priceMissing
      ? "one or more held assets are unpriced"
      : depositsMissing
        ? "Meteora deposit basis unavailable"
        : emptyReason
          ? emptyReason
        : extremeDivergence
          ? `reported/derived PnL differs by ${pnlPctDiff.toFixed(2)}pp`
          : null;

  return {
    tokenXMint,
    tokenYMint,
    decX,
    decY,
    priceX,
    priceY,
    xHuman,
    yHuman,
    feeXHuman,
    feeYHuman,
    balancesUsd,
    balancesSol,
    claimableUsd,
    claimableSol,
    depositsUsd,
    depositsSol,
    withdrawUsd,
    withdrawSol,
    claimedUsd,
    claimedSol,
    pnlUsd,
    pnlSol,
    pctUsd,
    pctSol,
    ourPct,
    effectivePnlPct,
    feeYieldPct,
    ilPct,
    reportedPct,
    pnlPctDiff,
    quality,
    qualityReason,
    pnlPctSuspicious: quality !== "valid",
    flowPending,
    flowSettle,
    liqXUsd: xHuman * priceX,
    liqYUsd: yHuman * priceY,
    feeXUsd: feeXHuman * priceX,
    feeYUsd: feeYHuman * priceY,
  };
}

/**
 * DISPLAY ONLY (market-pnl.js): the same position valued with the base token at Jupiter's market
 * USD price taken from THIS read's price map (getValuationPrices already asks for every position's
 * token X and token Y on every read — no extra request). Pure: calculateAssetAwareValue with
 * `basePriceUsd`, nothing else swapped. `marketValue` is null without a market price.
 */
export function marketPriceValuation(f, prices = {}, solUsd, meteora = null, solMode = false, tracked = null) {
  const base = resolveBasePrices(f, prices, solUsd, tracked);
  const poolPriceInUse = String(config.management?.valuationPriceSource ?? "pool") !== "market" && base.poolPriceX != null;
  const mkt = Number(base.marketPriceX);
  const marketValue = Number.isFinite(mkt) && mkt > 0
    ? calculateAssetAwareValue(f, prices, solUsd, meteora, solMode, tracked, { basePriceUsd: mkt })
    : null;
  return { ...base, poolPriceInUse, marketValue };
}

/**
 * The scan row's market-price display fields (market-pnl.js marketPnlFields). Never throws: any
 * problem gives the all-null set, so the display can never break a valuation read.
 */
export function marketPnlRowFields(m, { prices, quality, ready, nowMs = Date.now() } = {}) {
  try {
    if (!m) return nullMarketPnlFields();
    const updMs = priceUpdatedAtMs(prices, m.tokenXMint);
    return marketPnlFields({
      enabled: marketPnlDisplayEnabled(config.management),
      solQuoted: !!m.tokenYMint && m.tokenYMint === config.tokens.SOL,
      poolPriceInUse: m.poolPriceInUse,
      poolPriceUsd: m.poolPriceX,
      marketPriceUsd: m.marketPriceX,
      priceBridged: priceFallbackInfo(prices) != null,
      quality,
      ready,
      priceAgeSec: updMs != null ? Math.max(0, (nowMs - updMs) / 1000) : null,
      marketValue: m.marketValue,
    });
  } catch {
    return nullMarketPnlFields();
  }
}

function normalizedPositionBins(f, priceOfBin) {
  if (!Array.isArray(f.binData) || f.binData.length === 0) return [];
  const withValue = f.binData.map(({ b, x, y }) => ({
    b,
    v: x * (priceOfBin(b) ?? 0) + y,
    s: x > 0 && y > 0 ? "xy" : x > 0 ? "x" : "y",
  }));
  const maxValue = withValue.reduce((max, bin) => Math.max(max, bin.v), 0);
  return withValue.map(({ b, v, s }) => ({ b, v: round(maxValue > 0 ? v / maxValue : 0, 3), s }));
}

/** Tells divergence-refetch.js how this valuation compared, and logs the end of a run it ended. */
function noteDivergence(position, value, meteora, tracked) {
  try {
    const divergent = value.quality === "extreme_divergence";
    if (!divergent && value.quality !== "valid") return; // not comparable (no price, no basis …)
    const end = _divergence.note(position, {
      divergent, diffPp: value.pnlPctDiff, reportedPct: value.flowPending ? null : value.reportedPct,
      fetchedAt: meteoraFetchedAt(meteora), totals: recordTotals(meteora),
    });
    if (end) log("pnl_warn", divergenceEndLine(end, tracked?.pool_name || position.slice(0, 8)));
  } catch { /* never into a valuation */ }
}

// ─── Build the shaped position object (matches getMyPositions output) ──
function buildPosition(f, prices, solUsd, meteora, solMode, poolDetail = null) {
  const meteoraUsd = safeNum(meteora?.allTimeFees?.total?.usd);
  const meteoraSol = safeNum(meteora?.allTimeFees?.total?.sol);
  if (meteoraUsd > 0 || meteoraSol > 0) {
    syncClaimedFeesFloor(f.position, { sol: meteoraSol, usd: meteoraUsd });
  }
  const tracked = getTrackedPosition(f.position);
  // Same-range re-deposit (redeposit-basis.js): judged on Meteora's totals BEFORE the basis of
  // this valuation is chosen, so a re-deposit counted on this refresh (enforce) is measured on the
  // capital from this very reading — the percent never steps. Off: nothing runs.
  const rdMode = redepositBasisMode(config.management);
  let rdNote = null;
  const rdTotals = meteoraFlowTotals(meteora); // null: no usable record (failed /pnl, `{}`, garbage)
  if (tracked && !tracked.closed) {
    try {
      const totals = rdMode !== "off" ? rdTotals : null;
      const rangeChanged = f.lower != null && f.upper != null && tracked.bin_range
        && tracked.bin_range.min != null && tracked.bin_range.max != null
        && (Number(tracked.bin_range.min) !== Number(f.lower) || Number(tracked.bin_range.max) !== Number(f.upper));
      if (totals) rdNote = noteMeteoraFlowTotals(f.position, totals, { mode: rdMode, rangeChanged: !!rangeChanged });
    } catch (e) {
      log("pnl_warn", `[REDEPOSIT_BASIS] ${f.position.slice(0, 8)}: ${e.message}`);
    }
  }
  const value = calculateAssetAwareValue(f, prices, solUsd, meteora, solMode, tracked);
  noteDivergence(f.position, value, meteora, tracked);
  // A transaction on the position that Meteora's record does not show yet, and that the bot did
  // not send (tx-unindexed.js): the on-chain half moved, the deposit basis did not, so the
  // reading is off by what the transaction moved. enforce: not management-ready, through the
  // same path as extreme_divergence / missing_price. shadow: counted, reading unchanged.
  const txGuardMode = txUnindexedGuardMode(config.management);
  if (txGuardMode !== "off") {
    try {
      if (_txGuard.status(f.position)?.flag) {
        _txGuard.noteFlaggedReading(f.position);
        if (txGuardMode === "enforce" && value.quality === "valid") {
          value.quality = TX_UNINDEXED_QUALITY;
          value.qualityReason = TX_UNINDEXED_REASON;
          value.pnlPctSuspicious = true;
        }
      }
    } catch { /* never into a valuation */ }
  }
  if (tracked && !tracked.closed) {
    try {
      noteRedepositReading(f.position, {
        mode: rdMode, counted: rdNote?.counted ?? null, totalsKnown: rdTotals != null,
        pnlSol: value.pnlSol, depositsSol: value.depositsSol,
        usable: value.quality === "valid" && !value.pnlPctSuspicious,
        pctNow: round(value.ourPct, 2), // the row's pnl_pct (the held high takes row values)
      });
    } catch (e) {
      log("pnl_warn", `[REDEPOSIT_BASIS] ${f.position.slice(0, 8)}: ${e.message}`);
    }
  }
  // Display only (market-pnl.js): the same amounts at Jupiter's market price, computed here —
  // before settlePendingFlow below can touch the tracked row — so both valuations share one basis.
  let marketInputs = null;
  if (marketPnlDisplayEnabled(config.management)) {
    try { marketInputs = marketPriceValuation(f, prices, solUsd, meteora, solMode, tracked); } catch { marketInputs = null; }
  }
  const {
    tokenXMint, tokenYMint, decX, decY, priceX, priceY,
    xHuman, yHuman, feeXHuman, feeYHuman,
    balancesUsd, balancesSol, claimableUsd, claimableSol,
    depositsUsd, depositsSol, withdrawUsd, withdrawSol,
    claimedUsd, claimedSol, pnlUsd, pnlSol, pctUsd, pctSol, ourPct,
    effectivePnlPct, feeYieldPct, ilPct, reportedPct,
    pnlPctDiff, quality, qualityReason, pnlPctSuspicious,
    liqXUsd, liqYUsd, feeXUsd, feeYUsd,
  } = value;

  // The indexer caught up with (or outlived) a recorded in-place flow: drop it so a
  // later operator deposit/withdrawal is valued from Meteora again.
  if (tracked?.pending_flow && !value.flowPending) {
    settlePendingFlow(f.position, { ...(value.flowSettle || {}), why: pendingFlowFor(tracked) ? "indexer caught up" : "expired" });
  }

  if (pnlPctSuspicious && quality !== TX_UNINDEXED_QUALITY) { // the guard logs its own episode start / end
    log("pnl_warn", `${f.position.slice(0, 8)} unsafe valuation — quality=${quality} reason=${qualityReason || "unknown"} ` +
      `(solUsd=${solUsd ?? 0}, priceX=${priceX}, priceY=${priceY}, pnlPctDiff=${pnlPctDiff ?? "n/a"})`);
  }

  // Human price (token Y per token X, e.g. SOL/MEME) derived from bin geometry.
  // Validated against Meteora's reported current_price: price(binId) =
  // (1 + binStep/1e4)^binId * 10^(decX - decY).
  const priceFactor = 10 ** (decX - decY);
  const priceOfBin = (binId) =>
    binId == null || f.binStep == null
      ? null
      : Math.pow(1 + f.binStep / 1e4, binId) * priceFactor;

  const inRange = f.inRange != null ? f.inRange : f.active != null && f.lower != null && f.upper != null
    ? f.active >= f.lower && f.active <= f.upper
    : (meteora ? !meteora.isOutOfRange : true);

  if (inRange) markInRange(f.position);
  else markOutOfRange(f.position);

  // Token symbols, resolved through a robust fallback chain so a position with
  // no tracked pool_name never renders as "?/SOL":
  //   tracked pool_name → Meteora API symbol → Jupiter symbol (by mint) → mint prefix.
  // Split on the LAST separator, not every one: a base symbol may itself contain
  // a hyphen ("K-HOME-SOL" is K-HOME over SOL), whereas the quote token is always
  // a single symbol (SOL/USDC). Splitting on all separators and taking the first
  // two fields rendered that pool as "K/HOME" — and because both fields came out
  // truthy, the Meteora/Jupiter fallbacks below never got a chance to correct it.
  // No separator at all → treat the whole name as the base, as before.
  const rawPoolName = tracked?.pool_name ? String(tracked.pool_name).trim() : "";
  const trackedProfile = tracked?.asset_profile || {};
  const profileMatchesOnChain = trackedProfile.token_x_mint === tokenXMint
    && trackedProfile.token_y_mint === tokenYMint;
  const provisionalTrackedPair = !rawPoolName
    || rawPoolName.toUpperCase() === "SOL-SOL"
    || rawPoolName.toUpperCase() === "SOL/SOL"
    || rawPoolName.includes("?");
  // A provisional adopted display pair must never outrank the current pool
  // mints. This repairs legacy rows that were persisted as SOL-SOL before the
  // quote asset was known (the original SOL/USDC incident).
  const useTrackedNames = !tracked?.adopted || (profileMatchesOnChain && !provisionalTrackedPair);
  const sepIdx = Math.max(rawPoolName.lastIndexOf("/"), rawPoolName.lastIndexOf("-"));
  const nameX = useTrackedNames
    ? (sepIdx > 0 ? rawPoolName.slice(0, sepIdx).trim() : rawPoolName)
    : "";
  const nameY = useTrackedNames && sepIdx > 0 ? rawPoolName.slice(sepIdx + 1).trim() : "";
  const symX = nameX || meteora?.tokenX || getCachedSymbol(tokenXMint)
    || (tokenXMint ? `${String(tokenXMint).slice(0, 4)}…` : "?");
  const symY = nameY || meteora?.tokenY || getCachedSymbol(tokenYMint)
    || (tokenYMint ? `${String(tokenYMint).slice(0, 4)}…` : "?");
  const canonicalPair = `${symX}-${symY}`;
  const valuationState = recordPositionValuationState(f.position, {
    quality,
    pair_name: canonicalPair,
    asset_profile: {
      token_x_mint: tokenXMint,
      token_y_mint: tokenYMint,
      token_x_symbol: symX,
      token_y_symbol: symY,
      token_x_decimals: decX,
      token_y_decimals: decY,
      source: "onchain_rpc",
      validated_at: new Date().toISOString(),
    },
  });
  const pair = valuationState.pair_name || tracked?.pool_name || canonicalPair;
  const pnlManagementReady = quality === "valid" && valuationState.management_armed;

  const ageFromState = tracked?.deployed_at
    ? Math.floor((Date.now() - new Date(tracked.deployed_at).getTime()) / 60000)
    : null;
  const ageMinutes = meteora?.createdAt ? Math.floor((Date.now() - meteora.createdAt * 1000) / 60000) : ageFromState;
  const bins = normalizedPositionBins(f, priceOfBin);
  const inferredStrategy = reconcileAdoptedPositionStrategy(f.position, bins);
  const resolvedTracked = getTrackedPosition(f.position) || tracked;
  const rangeHarvest = resolvedTracked?.management_profile === "range_harvest";

  return {
    position:           f.position,
    pool:               f.pool,
    pair:               pair,
    base_mint:          tokenXMint,
    lower_bin:          f.lower ?? tracked?.bin_range?.min ?? null,
    upper_bin:          f.upper ?? tracked?.bin_range?.max ?? null,
    active_bin:         f.active ?? tracked?.bin_range?.active ?? null,
    in_range:           inRange,
    unclaimed_fees_usd: round(solMode ? claimableSol : claimableUsd),
    unclaimed_fees_true_usd: round(claimableUsd),
    total_value_usd:    round(solMode ? balancesSol : balancesUsd),
    total_value_true_usd: round(balancesUsd),
    // Always SOL, whatever solMode displays (total_value_usd is SOL only under solMode).
    // Read by the low-yield exit's own-fee verification (low-yield-guard.js).
    total_value_sol:    round(balancesSol, 9),
    collected_fees_usd: round(solMode ? claimedSol : claimedUsd),
    collected_fees_true_usd: round(claimedUsd),
    pnl_usd:            round(solMode ? pnlSol : pnlUsd),
    pnl_true_usd:       round(pnlUsd),
    // pnl_pct / effective_pnl_pct are the RULE basis and always SOL-denominated
    // (see calculateAssetAwareValue); pnl_pct_usd is display-only.
    pnl_pct:            round(ourPct, 2),
    pnl_pct_sol:        round(pctSol, 2),
    // SOL PnL on the SAME basis as pnl_pct: pnl_pct = pnl_sol_rule / pnlPctBasisSol × 100
    // (on a re-ranged position pnl_sol_rule = pnl_pct × amount_sol / 100). Always SOL, unlike
    // pnl_usd (SOL only under solMode). Read by the thin-pool hold limit's cost-basis figure.
    pnl_sol_rule:       round(pnlSol, 6),
    pnl_basis:          "sol",
    effective_pnl_pct:  round(effectivePnlPct ?? ourPct, 2),
    fee_yield_pct:      round(feeYieldPct, 2),
    il_pct:             round(ilPct, 2),
    pnl_pct_usd:        round(pctUsd, 2),
    pnl_pct_derived:    round(ourPct, 2),
    pnl_pct_reported:   reportedPct != null ? round(reportedPct, 2) : null,
    pnl_pct_diff:       pnlPctDiff != null ? round(pnlPctDiff, 2) : null,
    pnl_pct_suspicious: !!pnlPctSuspicious,
    flow_pending:       !!value.flowPending,
    pnl_quality:        quality,
    pnl_quality_reason: qualityReason,
    pnl_management_ready: !!pnlManagementReady,
    // Plan #15: raw Meteora lifetime figures for this position ACCOUNT (no fallback
    // substitution). Adoption snapshots them as the PnL baseline so an adopted
    // operator account is scored from adoption onward, not over its whole life.
    lifetime_deposits_sol:    round(safeNum(meteora?.allTimeDeposits?.total?.sol), 6),
    lifetime_deposits_usd:    round(safeNum(meteora?.allTimeDeposits?.total?.usd), 2),
    lifetime_withdrawals_sol: round(safeNum(meteora?.allTimeWithdrawals?.total?.sol), 6),
    lifetime_withdrawals_usd: round(safeNum(meteora?.allTimeWithdrawals?.total?.usd), 2),
    lifetime_fees_sol:        round(safeNum(meteora?.allTimeFees?.total?.sol), 6),
    lifetime_fees_usd:        round(safeNum(meteora?.allTimeFees?.total?.usd), 2),
    deposit_sol:        depositsSol > 0 ? round(depositsSol, 6) : null,
    deposit_usd:        depositsUsd > 0 ? round(depositsUsd, 2) : null,
    withdraw_sol:       withdrawSol > 0 ? round(withdrawSol, 6) : null,
    withdraw_usd:       withdrawUsd > 0 ? round(withdrawUsd, 2) : null,
    net_deposit_sol:    depositsSol > 0 ? round(Math.max(0, depositsSol - (withdrawSol || 0)), 6) : null,
    net_deposit_usd:    depositsUsd > 0 ? round(Math.max(0, depositsUsd - (withdrawUsd || 0)), 2) : null,
    fee_per_tvl_24h:    meteora ? parseFeePerTvl24h(meteora.feePerTvl24h) : null, // missing → null, never 0
    fee_per_tvl_24h_fetched_at: meteora ? meteoraFetchedAt(meteora) : null, // ms of the Meteora fetch behind it
    // Seconds since the Meteora record behind the basis was fetched, when only its BASIS fields
    // were served after a failed refresh (review M1); null for a record served whole. Display only.
    meteora_basis_stale_sec: (() => {
      const at = meteoraBasisCopyFetchedAt(meteora);
      return at ? Math.max(0, Math.round((Date.now() - at) / 1000)) : null;
    })(),
    dynamic_fee_pct:    poolDetail?.dynamic_fee_pct != null
      ? round(Number(poolDetail.dynamic_fee_pct), 4)
      : (meteora?.dynamic_fee_pct != null ? round(Number(meteora.dynamic_fee_pct), 4) : null),
    age_minutes:        ageMinutes,
    minutes_out_of_range: minutesOutOfRange(f.position),
    instruction:        tracked?.instruction ?? null,
    hold_mode:          tracked?.hold_mode === true,
    hold_reason:        tracked?.hold_reason ?? null,
    strategy:           inferredStrategy || resolvedTracked?.strategy || null,
    management_profile: resolvedTracked?.management_profile || null,
    rebalance_count:    Number(tracked?.rebalance_count ?? 0),
    parent_position:    tracked?.parent_position ?? null,
    root_parent_position: tracked?.root_parent_position ?? null,
    cumulative_fees_claimed_sol: tracked?.cumulative_fees_claimed_sol != null ? round(tracked.cumulative_fees_claimed_sol, 6) : null,

    // ── Exit-stack state for the dashboard card (sparkline + protection chip) ──
    // pnl_tick_history is the TWAP guard's per-poll ring (~45s cadence, cap 20)
    // of SOL-basis pnl_pct values; the effective stop/floor levels are resolved
    // against config HERE so the dashboard never has to know the bot's knobs.
    pnl_ticks: Array.isArray(tracked?.pnl_tick_history)
      ? tracked.pnl_tick_history.slice(-20).map((v) => round(v, 2))
      : [],
    peak_pnl_pct:    tracked?.peak_pnl_pct ?? null,
    // Held high (give-back reference while on HOLD; peak_pnl_pct is frozen then). Display only.
    hold_peak_pnl_pct: tracked?.hold_mode === true ? (tracked?.hold_peak_pnl_pct ?? null) : null,
    // Thin-pool hold limit card fields: thin_pool, entry_tvl_usd, hold_thin_limit_exempt,
    // hold_thin_limit_pct, hold_thin_limit_mode (hold-thin-limit.js). Display only.
    ...holdThinLimitCardFields(tracked, config.management),
    // hold_thin_limit_young, base_token_age_h_at_entry, hold_thin_limit_young_hours (young-token
    // exemption of the thin-pool hold limit, 2026-11-28; hold-thin-limit.js). Display only.
    ...youngTokenCardFields(tracked, config.management),
    // hands_off_until (ISO while the operator's hands-off is in force, else null; hands-off.js). Display only.
    ...handsOffCardFields(tracked),
    // flow_guard summary (armed, params, streak count, last reading; flow-guard.js) or null. Display only.
    ...flowGuardCardFields(tracked),
    // hold_take_profit_pct: the take-profit level in force for a HELD position while holdTakeProfitMode=enforce, else null (hold-take-profit.js). Display only.
    ...holdTakeProfitCardFields(tracked, config.management),
    // tvl_lane ("degen" | "normal" | null) + profit_grace_minutes (planned grace length; tvl-lane.js). Display only; absent while the lane is off.
    ...laneCardFields(tracked, config.management, profitGraceMinutes(tracked, config.management)),
    // hold_thin_limit_pnl_pct (the figure the limit reads now) + avg_cost_basis_sol. Display only.
    ...avgCostBasisCardFields(resolvedTracked, { pnl_pct: round(ourPct, 2), pnl_sol_rule: round(pnlSol, 6) }, config.management),
    // Net-of-cost estimate (net-cost.js): two_sided, entry_cost_sol / _pct / _source,
    // exit_cost_est_sol / _pct / _at, net_cost_est_pct, net_cost_partial, pnl_net_est_pct.
    // DISPLAY ONLY — every rule keeps reading the gross pnl_pct above.
    ...netCostCardFields(resolvedTracked, {
      pnl_pct: round(ourPct, 2),
      liq_x_amount: xHuman, fee_x_amount: feeXHuman,
      price_active: f.price ?? priceOfBin(f.active), token_y_mint: tokenYMint,
    }, config.management),
    // Market-price PnL (market-pnl.js): pnl_market_pct / _pct_usd / _sol / _true_usd,
    // value_market_sol, market_price_sol, market_vs_pool_pct, market_price_age_sec.
    // DISPLAY ONLY — every rule keeps reading the pool-priced pnl_pct above.
    ...marketPnlRowFields(marketInputs, { prices, quality, ready: !!pnlManagementReady }),
    trailing_active: !rangeHarvest && !!resolvedTracked?.trailing_active,
    stop_pct: config.management?.stopLossPct ?? null,
    trailing_floor_pct: (!rangeHarvest && resolvedTracked?.trailing_active && resolvedTracked?.peak_pnl_pct != null
        && config.management?.trailingDropPct != null)
      ? round(resolvedTracked.peak_pnl_pct - config.management.trailingDropPct, 2)
      : null,

    // ── Per-token breakdown + prices for the dashboard position card ──
    token_x_symbol: symX,
    token_y_symbol: symY,
    token_x_mint:   tokenXMint,
    token_y_mint:   tokenYMint,
    token_x_decimals: decX,
    token_y_decimals: decY,
    asset_profile: valuationState.asset_profile,
    bin_step:       f.binStep ?? null,
    liq_x_amount:   round(xHuman, 6),
    liq_x_usd:      round(liqXUsd, 2),
    liq_y_amount:   round(yHuman, 6),
    liq_y_usd:      round(liqYUsd, 2),
    fee_x_amount:   round(feeXHuman, 6),
    fee_x_usd:      round(feeXUsd, 2),
    fee_y_amount:   round(feeYHuman, 6),
    // Unrounded companions (whole tokens): 6 dp is too coarse for a high-priced base token on a
    // small position. Read by the low-yield exit's own-fee verification (low-yield-guard.js).
    fee_x_amount_raw: Number.isFinite(feeXHuman) ? feeXHuman : null,
    fee_y_amount_raw: Number.isFinite(feeYHuman) ? feeYHuman : null,
    fee_y_usd:      round(feeYUsd, 2),
    price_lower:    f.priceLower ?? priceOfBin(f.lower),
    price_upper:    f.priceUpper ?? priceOfBin(f.upper),
    price_active:   f.price ?? priceOfBin(f.active),

    // Per-bin liquidity histogram for the dashboard's Meteora-style bar chart.
    // v is each bin's LIQUIDITY valued at the BIN's own price (x·P_bin + y, in
    // token-Y units — the DLMM constant-sum invariant), normalized so the
    // tallest bin = 1. Not mark-to-market: valuing converted (X-side) bins at
    // the current market price shrank them by P_now/P_bin and bent a linearly
    // deposited ladder into a curve at the purple end (BULLSHIT 2026-08-22);
    // bin-price valuation shows the deposited shape, which is what Meteora's
    // bin chart draws. Zero-liquidity bins are KEPT (v: 0) so they render as
    // dim stubs instead of vanishing.
    bins,
    ...(f.rowFields || {}), // another venue's own fields (venue, nft_mint, side …); none on DLMM
  };
}

// ─── Shape a position result from decoded on-chain accounts ────
/**
 * One flat valuation item per position in a buildPositionMapFromAccounts map (amounts, fees, bin
 * data, active bin, mints, decimals). Pure: no cache, no state. Shared by the live read
 * (buildPositionsFromMap) and the trailing re-read shadow (readPositionValuationIsolated).
 */
export function flattenPositionMap(map) {
  const flat = [];
  for (const [lbPairKey, info] of mapEntries(map)) {
    const decX = info?.tokenX?.mint?.decimals ?? 9;
    const decY = info?.tokenY?.mint?.decimals ?? 9;
    const tokenXMint = info?.lbPair?.tokenXMint?.toString?.()
      ?? info?.tokenX?.mint?.address?.toString?.()
      ?? null;
    const tokenYMint = info?.lbPair?.tokenYMint?.toString?.()
      ?? info?.tokenY?.mint?.address?.toString?.()
      ?? null;
    const baseMint = tokenXMint;
    const active = info?.lbPair?.activeId ?? null;
    const binStep = info?.lbPair?.binStep ?? null;
    for (const p of info?.lbPairPositionsData || []) {
      const d = p.positionData || {};
      flat.push({
        position: p.publicKey.toString(),
        pool: lbPairKey,
        baseMint,
        tokenXMint,
        tokenYMint,
        decX,
        decY,
        binStep,
        active,
        lower: d.lowerBinId ?? null,
        upper: d.upperBinId ?? null,
        xRaw: d.totalXAmount,
        yRaw: d.totalYAmount,
        feeXRaw: d.feeX?.toString?.() ?? d.feeX ?? 0,
        feeYRaw: d.feeY?.toString?.() ?? d.feeY ?? 0,
        // What a transaction on the position changes in its account (tx-unindexed.js); read by
        // getMeteoraData only, never copied to a row.
        chain: chainStampOf(d),
        // Per-bin liquidity breakdown (raw-unit strings from the SDK), capped at
        // 160 bins, or the widest deploy wideRangeMaxBins allows, so the flat item
        // stays bounded regardless of how wide a position gets deployed.
        binData: Array.isArray(d.positionBinData)
          ? d.positionBinData.slice(0, Math.max(160, binsBelowCap() + 1)).map((bd) => ({
              b: bd.binId,
              x: (Number(bd.positionXAmount) / 10 ** decX) || 0,
              y: (Number(bd.positionYAmount) / 10 ** decY) || 0,
            }))
          : [],
      });
    }
  }
  return flat;
}

async function buildPositionsFromMap(walletAddress, map, { countTick = false } = {}) {
  const solMode = !!config.management?.solMode;
  const SOL_MINT = config.tokens.SOL;
  if (countTick) {
    _pollCount++;
    const n = [...mapEntries(map)].reduce((s, [, i]) => s + (i?.lbPairPositionsData?.length ?? 0), 0);
    if (_pollCount % 20 === 1) log("pnl_tick", `poller alive — ${n} position(s) tracked (tick #${_pollCount})`);
  }

  // C4: the slot the account data came from, attached NON-enumerably below (attachSlotFields).
  const slotFacts = map?.readSlot ?? null;
  const flat = flattenPositionMap(map);

  if (flat.length === 0) {
    return attachSlotFields({
      wallet: walletAddress,
      total_positions: 0,
      positions: [],
      source: "rpc",
      snapshot_at: new Date().toISOString(),
    }, slotFacts);
  }

  const uniquePools = [...new Set(flat.map((f) => f.pool).filter(Boolean))];
  const [prices, meteoraByPosition, poolDetailsByPool] = await Promise.all([
    getValuationPrices([SOL_MINT, ...flat.flatMap((f) => [f.tokenXMint, f.tokenYMint])]),
    getMeteoraData(walletAddress, flat),
    // Only a FRESH pool detail feeds the row's dynamic_fee_pct (a LIVE reading, review S3).
    Promise.all(uniquePools.map(async (pool) => {
      const got = await getCachedPoolDiscoveryDetail(pool);
      return [pool, got.fresh ? got.detail : null];
    })).then(Object.fromEntries),
  ]);
  const solUsd = prices[SOL_MINT] ?? null;

  const positions = flat.map((f) => buildPosition(f, prices, solUsd, meteoraByPosition[f.position], solMode, poolDetailsByPool[f.pool]));
  // A remembered SOL / stablecoin price bridged a failed request (C1): say so on every row.
  // SOL-basis figures of a SOL-quoted position do not depend on it; USD figures do, and the
  // guards that subtract a position's own USD value from a fresh pool reading refuse such a row
  // (flow-guard-cycle.js ownValueOf, tvl-relative-exit.js ownValueForTvl).
  markPriceFallbackRows(positions, prices);

  return attachSlotFields({
    wallet: walletAddress,
    total_positions: positions.length,
    positions,
    source: "rpc",
    snapshot_at: new Date().toISOString(),
  }, slotFacts);
}

// ─── Main entry: compute positions from public infra ────────────
// Fast ticks read known position accounts only. Discovery/adoption calls the
// paginated Helius V2 method on its own slower cadence.
export async function computePositions(walletAddress, { discovery = false } = {}) {
  if (discovery) {
    const scan = await discoverPositionAddresses(walletAddress);
    const shouldRebuild = scan.full
      || scan.added.length > 0
      || scan.removed.length > 0
      || !_positionDiscovery.lastResult;

    if (!shouldRebuild && _positionDiscovery.lastResult) {
      // Nothing changed: no position account is read. The result is the LAST REBUILD's, up to
      // FULL_POSITION_DISCOVERY_INTERVAL_MS old — fine for the owner scan's callers (address
      // set, adoption), never a valuation for the fast path: `discovery_reused` tells the read
      // coordinator not to hand it to a known caller (efficiency review C2).
      return {
        ..._positionDiscovery.lastResult,
        discovery_reused: true,
        discovery_changed: scan.changed,
        discovery_added: scan.added,
        discovery_removed: scan.removed,
      };
    }

    const hinted = new Set(scan.hinted || []);
    const map = await buildPositionMapFromAccounts(scan.addresses, {
      requireOwner: walletAddress,
      requireOwnerFor: hinted,
    });
    if (hinted.size > 0) {
      for (const pool of map.values()) {
        for (const { publicKey } of pool.lbPairPositionsData) {
          const address = publicKey.toBase58();
          if (!hinted.has(address)) continue;
          // Confirmed live and owned: keep it in the scan set so a later
          // incremental rebuild cannot drop it before the index catches up.
          _positionHints.delete(address);
          _positionDiscovery.addresses.add(address);
          log("pnl", `[PNL_DISCOVERY] hinted position ${address.slice(0, 8)} read directly (owner index not caught up)`);
        }
      }
    }
    const result = await buildPositionsFromMap(walletAddress, map);
    _positionDiscovery.lastResult = result;
    return attachSlotFields({
      ...result,
      discovery_changed: scan.changed,
      discovery_added: scan.added,
      discovery_removed: scan.removed,
    }, result);
  }

  const tracked = getTrackedPositions(true)
    .filter((position) => position?.position && !isProPosition(position))
    .map((position) => position.position);
  if (tracked.length === 0) {
    return {
      wallet: walletAddress,
      total_positions: 0,
      positions: [],
      source: "rpc",
      snapshot_at: new Date().toISOString(),
    };
  }

  const map = await buildPositionMapFromAccounts(tracked);
  return buildPositionsFromMap(walletAddress, map, { countTick: true });
}

// ─── DLMM Pro rows (venues/dlmm-pro/) ───────────────────────────
// Read beside the DLMM rows and merged into the same result (tools/dlmm.js getMyPositions). The
// chain read, the records and the prices are this venue's own requests, so a DLMM read sends what
// it always sent. Everything after the flat item is the DLMM code above.

const proRequest = (method, params) => callRpcMethod(method, params);
const PRO_JOIN_MAX_MS = 10_000;
const PRO_PRICE_TTL_MS = 15_000; // a SOL-quoted row's SOL figures do not depend on these prices
const PRO_KEPT_MAX_MS = 12_000; // a complete read may serve for the next ones this long
const PRO_LATE_MAX = 2;
let _proLoad = null; // { key, discovery, at, promise }: the read in flight
let _proDone = null; // { key, at, got }: the last complete one
let _proLate = 0; // reads in a row that were not back in time
let _proPrices = null; // { key, at, prices }
let _proUntracked = { at: null, rows: [] }; // open in the wallet, not adopted yet (AUM)

async function proPrices(mints) {
  const key = [...new Set(mints)].sort().join();
  if (_proPrices?.key === key && Date.now() - _proPrices.at < PRO_PRICE_TTL_MS) return _proPrices.prices;
  const prices = await getValuationPrices(mints);
  if (!priceFallbackInfo(prices) && prices[config.tokens.SOL] > 0) _proPrices = { key, at: Date.now(), prices };
  return prices;
}

/** The network half: never throws. → { flats, problems: Map, prices, records, created: Map } */
async function loadProReads(walletAddress, targets, discovery) {
  const known = new Set(targets.map((t) => t.position));
  const all = [...targets];
  if (discovery) {
    try {
      for (const p of await discoverProPositions({ rpc: proRequest, owner: walletAddress })) {
        if (known.has(p.position)) continue;
        if (p.error) { noteUntrackedUnreadable(p.position); noteProReadable(p.position, "a position not tracked yet", { problem: p.error }); }
        else all.push({ position: p.position, pool: p.pool });
      }
    } catch (e) {
      log("pnl_warn", `[DLMM_PRO] position listing failed: ${e.message}`);
    }
  }
  const out = { flats: [], problems: new Map(), prices: {}, records: {}, created: new Map() };
  if (!all.length) return out;
  const read = await readProPositions({ rpc: proRequest, positions: all, owner: walletAddress });
  for (const { position } of all) {
    const item = read.get(position);
    let verdict = judgeProReading(position, item, read.slot);
    if (verdict === "gone") continue;
    if (verdict === "ok" && known.has(position) && proNotHeld(position)) verdict = { problem: "not_held" };
    const flat = verdict === "ok" ? proFlatItem(item) : null;
    if (verdict === "ok" && !flat) verdict = { problem: "unreadable", detail: "no usable price or range" };
    if (flat) { noteProPool(flat.pool); out.flats.push(flat); }
    else out.problems.set(position, verdict);
  }
  for (const [position, problem] of out.problems) {
    if (known.has(position)) continue;
    noteUntrackedUnreadable(position);
    noteProReadable(position, "a position not tracked yet", problem);
  }
  if (!out.flats.length) return out;
  [out.prices, out.records] = await Promise.all([
    proPrices([config.tokens.SOL, ...out.flats.flatMap((f) => [f.tokenXMint, f.tokenYMint])]),
    getMeteoraData(walletAddress, out.flats, PRO_RECORDS),
  ]);
  await Promise.all(out.flats.filter((f) => !known.has(f.position)).map(async (f) => {
    out.created.set(f.position, await proCreatedMs({ rpc: proRequest, position: f.position, record: out.records[f.position] }));
  }));
  return out;
}

/**
 * Start reading the wallet's Pro positions. → { rows(extraMs) }: the rows, waiting at most
 * `extraMs` from that call. A tracked position is missing from them only when its account is gone;
 * one that could not be read comes as a row no rule acts on.
 *
 * When this read is late, the last complete one serves while it is under twelve seconds old; after two
 * late reads in a row nobody waits any more until one is in time again. No load that began before
 * `mutatedAt()` (the bot's last transaction on any position) is joined or reused, and no row is
 * built for a position whose own operation ended after the load began (`endedAt(position)`): its
 * amounts and the claim ledger would be of different moments. Every row carries when its load began
 * (`read_started_at`), for the always-on exit rules.
 */
export function startProRead(walletAddress, { discovery = false, mutatedAt = () => 0, endedAt = () => null } = {}) {
  const tracked = getTrackedPositions(true).filter((t) => t?.position && isProPosition(t));
  const targets = tracked.map(({ position, pool }) => ({ position, pool }));
  for (const t of targets) noteProPool(t.pool);
  const key = `${walletAddress}|${targets.map((t) => t.position).sort()}`;
  const current = (l, maxMs = PRO_JOIN_MAX_MS) => l?.key === key && Date.now() - l.at < maxMs && l.at >= mutatedAt();
  if (!(current(_proLoad) && _proLoad.discovery === discovery)) {
    const entry = { key, discovery, at: Date.now() };
    entry.promise = (targets.length || discovery ? loadProReads(walletAddress, targets, discovery) : Promise.resolve(null))
      .then((got) => {
        if (got && !(_proDone?.at > entry.at)) _proDone = { key, at: entry.at, got };
        if (got && Date.now() - entry.at <= PRO_EXTRA_WAIT_MS) _proLate = 0;
        return got;
      }, (e) => ({ failed: e }))
      .finally(() => { if (_proLoad === entry) _proLoad = null; });
    _proLoad = entry;
  }
  const own = _proLoad;
  return {
    async rows(extraMs = null) {
      const wait = extraMs ?? (_proLate >= PRO_LATE_MAX ? 0 : PRO_EXTRA_WAIT_MS);
      let timer = null;
      let got = await Promise.race([own.promise, new Promise((r) => { timer = setTimeout(() => r({ slow: true }), wait); })]);
      clearTimeout(timer);
      if (!got) return [];
      let at = own.at, kept = false;
      if (got.slow) {
        if (extraMs == null) _proLate++;
        if (current(_proDone, PRO_KEPT_MAX_MS)) { ({ at, got } = _proDone); kept = true; }
      }
      const solMode = !!config.management?.solMode;
      const isTracked = new Set(targets.map((t) => t.position));
      const overtaken = (position) => endedAt(position) > at;
      const rows = [], untracked = [];
      for (const t of tracked) {
        const problem = got.slow ? { problem: "slow" } : got.failed ? { problem: "unreadable", detail: got.failed.message }
          : got.problems.get(t.position) ?? (overtaken(t.position) ? { problem: "overtaken" } : null);
        if (!problem) continue;
        noteProReadable(t.position, t.pool_name || t.position.slice(0, 8), problem, { quiet: extraMs === 0 || problem.problem === "overtaken" });
        rows.push(unreadableProRow(t, problem, { operationEndedAt: endedAt(t.position) }));
      }
      for (const f of got.flats || []) {
        if (overtaken(f.position) || (kept && !isTracked.has(f.position))) continue;
        try {
          const row = buildPosition(f, got.prices, got.prices[config.tokens.SOL] ?? null, got.records[f.position], solMode, null);
          row.read_started_at = at;
          if (isTracked.has(f.position)) { rememberProRow(row); noteProRow(f.position, row); noteProReadable(f.position, row.pair, null); rows.push(row); }
          else untracked.push({ ...row, venue_created_ms: got.created.get(f.position) ?? null });
        } catch (e) {
          log("pnl_warn", `[DLMM_PRO] ${f.position.slice(0, 8)}: valuation failed: ${e.message}`);
          const t = tracked.find((x) => x.position === f.position);
          if (t) rows.push(unreadableProRow(t, { problem: "unreadable", detail: e.message }));
        }
      }
      if (got.prices) markPriceFallbackRows([...rows, ...untracked], got.prices);
      if (discovery && !kept && !got.slow && !got.failed) _proUntracked = { at: new Date().toISOString(), rows: untracked };
      return [...rows, ...untracked];
    },
  };
}

/** The DLMM result with the Pro rows added; the very same object when there are none. */
export function mergeProRows(result, rows) {
  if (!result || !rows.length) return result;
  const positions = [...(result.positions || []), ...rows];
  return attachSlotFields({ ...result, total_positions: positions.length, positions }, result);
}

async function isProPositionLive(position) {
  const read = await readProPositions({ rpc: proRequest, positions: [{ position, pool: getTrackedPosition(position)?.pool }] });
  const verdict = judgeProReading(position, read.get(position), read.slot);
  if (verdict === "ok") return true;
  if (verdict === "gone") return false;
  log("pnl_warn", `Position liveness check failed for ${String(position).slice(0, 8)}: ${verdict.problem}${verdict.detail ? ` (${verdict.detail})` : ""}`);
  return null;
}

/** Is there a Pro position to adopt, or a tracked one gone from the wallet? A reason for a discovery scan, or null. */
export async function proDiscoveryReason(walletAddress) {
  const open = getTrackedPositions(true).filter(isProPosition).map((t) => t.position);
  const hint = await proDiscoveryHint({ rpc: proRequest, owner: walletAddress, trackedOpen: open });
  return hint?.added.length ? "a DLMM Pro position that is not tracked" : hint?.gone.length ? "a DLMM Pro position left the wallet" : null;
}
export function resetProReadForTests() { _proLoad = _proDone = null; _proLate = 0; _proPrices = null; _proUntracked = { at: null, rows: [] }; PRO_RECORDS.lastSignatureCheckAt = 0; PRO_RECORDS.active = new Set(); }

// ─── Trailing re-read shadow: an isolated valuation read (efficiency E4, 2026-12-01) ────────────
// trail-reread-shadow.js / docs/experiments/trailing-reread-confirm.md. LOG ONLY.
//
// One valuation of ONE position, built from the low-level pieces so its result reaches nothing
// but the caller. It is a PLAIN read: buildPositionMapFromAccounts' own account call(s) through
// the pool (no minContextSlot, no endpoint steering, no retry of its own beyond the pool's) — one
// getMultipleAccounts when the position's dependency keys are remembered (always, right after the
// poller read it). Not called: getMyPositions (so no read coordinator, no `_positionsCache`, nothing
// a poller tick could share), buildPosition (it writes state: claimed-fee floor, pending-flow
// settle, in/out-of-range marks, the valuation-state / management-armed counters), Jupiter (the
// remembered SOL price is PEEKED, never refreshed), getMeteoraData (the deposit record is PEEKED
// from the cache, synchronously at the first breach — see peekDepositRecordForReread: only when the
// poller was served that very record; after a failed refresh the poller is served a fallback, and
// the re-read is then skipped — its signature checks, cache and clocks are untouched), the pool
// discovery fetch, attachSlotFields, and valuation-slot.js's counters (countRead: false) or gate.
// What the read CAN touch (shared with any read, none of it a valuation the rules see):
//   - tools/rpc.js failover pool: the round-robin counter, per-endpoint call / latency counters,
//     and — only if the call FAILS for a real reason — an endpoint error / rate-limit / circuit-
//     breaker step, plus the RPC telemetry counters (one pooled call per re-read);
//   - `_binCoverageCache` (the position's derived bin-array keys — the same keys the next poller
//     read derives) and `_mintMetadataCache` (static mint data, only on a miss);
//   - C4's `_endpointLabels` memo (a URL → keyless label map, ≤ 64 entries);
//   - `_DLMM` / the PnL connection map (lazy module load / connection object, no network).

/**
 * The deposit record the poller's valuation of `position` was served, read-only (no fetch, no
 * signature read, no cache write). Right after a poller read, the cache entry of the pool tells:
 *   - no `retryAt` on the entry → the last refresh succeeded (or the entry was a cache hit), and the
 *     poller was served `byPosition[position]` WHOLE → { status: "ok", record } (null = no record);
 *   - `retryAt` set → the last refresh FAILED and the poller was served meteoraFallbackRecords(…)
 *     (the record whole within the cache lifetime, a BASIS-only copy past it, or {} when a
 *     signature read failed / the record is too old) → { status: "fallback" }: the re-read does not
 *     reproduce that selection and is skipped (`skipped:deposit_record_fallback`);
 *   - no entry, or the position absent from it → { status: "none" }.
 */
export function peekDepositRecordForReread(pool, position) {
  const entry = pool ? _meteoraCache.get(pool) : null;
  if (!entry) return { status: "none" };
  if (Number(entry.retryAt) > 0) return { status: "fallback" };
  if (!entry.byPosition || !Object.prototype.hasOwnProperty.call(entry.byPosition, position)) return { status: "none" };
  return { status: "ok", record: entry.byPosition[position] ?? null };
}

/** Test seam: put a deposit record / SOL price where the live read leaves them. Never called in production. */
export function seedValuationCachesForTests({ pool = null, byPosition = null, solPrice = null, at = Date.now() } = {}) {
  if (pool && byPosition) _meteoraCache.set(pool, { at, byPosition, sigByPosition: {} });
  if (solPrice != null) rememberPrice(config.tokens.SOL, solPrice, at);
}

/** The remembered last good Jupiter price of `mint` ({ price, at }) or null. Read-only (no request). */
export function peekLastGoodPrice(mint) {
  const known = _lastGoodPrice.get(mint);
  return known && known.price > 0 ? { price: known.price, at: known.at } : null;
}

/**
 * Pure: the SOL-basis valuation of one flat item, exactly as buildPosition computes pnl_pct
 * (calculateAssetAwareValue, rounded to 2 decimals), with the given deposit record and SOL price.
 * For a SOL-quoted pool valued at the pool price the SOL price cancels out of the SOL figures.
 */
export function isolatedValuation(flat, { meteora, solUsd, tracked, solMode = !!config.management?.solMode }) {
  const SOL_MINT = config.tokens.SOL;
  const prices = { [SOL_MINT]: solUsd };
  const value = calculateAssetAwareValue(flat, prices, solUsd, meteora, solMode, tracked);
  return {
    pnl_pct: round(value.ourPct, 2),
    quality: value.quality,
    quality_reason: value.qualityReason ?? null,
    active_bin: flat.active ?? null,
    value_sol: round(value.balancesSol, 6),
  };
}

/**
 * Re-read ONE position's valuation (a plain pooled read). `tracked` = a COPY of the tracked row
 * (read only). Never throws: { status: "ok" | "failed" | "unusable" | "skipped", reason, pnl_pct,
 * quality, active_bin, slot (lowest slot of the read's calls), slot_max, endpoint (C4's keyless
 * label of the first call's endpoint, or null) }.
 */
export async function readPositionValuationIsolated(positionAddress, { tracked = null, pool = null, deposit = null } = {}) {
  const out = (status, reason, extra = {}) => ({ status, reason, pnl_pct: null, quality: null, active_bin: null, slot: null, slot_max: null, endpoint: null, ...extra });
  try {
    if (String(config.management?.valuationPriceSource ?? "pool") === "market") return out("skipped", "valuationPriceSource is market");
    // `deposit` = peekDepositRecordForReread taken synchronously at the first breach (index.js), so
    // it is the state the first reading was valued on; a fallback is skipped BEFORE any request.
    if (deposit?.status === "fallback") return out("skipped", "deposit_record_fallback");
    let meta, flat;
    if (isProPosition(tracked)) {
      const read = await readProPositions({ rpc: proRequest, positions: [{ position: positionAddress, pool }] });
      const item = read.get(positionAddress);
      meta = { slot: read.slot, slot_max: read.slot_max, endpoint: null };
      if (item?.error) return out("failed", `position ${item.error}`, meta);
      flat = item ? proFlatItem(item) : null;
    } else {
      const map = await buildPositionMapFromAccounts([positionAddress], { countRead: false });
      const facts = map?.readSlot ?? null;
      meta = { slot: facts?.snapshot_slot ?? null, slot_max: facts?.snapshot_slot_max ?? null, endpoint: facts?.slot_endpoint ?? null };
      flat = flattenPositionMap(map).find((f) => f.position === String(positionAddress));
    }
    if (!flat) return out("failed", "position account not read back", meta);
    if (flat.tokenYMint !== config.tokens.SOL) return out("skipped", "pool is not SOL-quoted", meta);
    if (pool && flat.pool !== pool) return out("skipped", "pool changed", meta);
    const dep = deposit ?? peekDepositRecordForReread(flat.pool, flat.position);
    if (dep.status === "fallback") return out("skipped", "deposit_record_fallback", meta);
    if (dep.status !== "ok") return out("skipped", "no cached deposit record", meta);
    const meteora = dep.record;
    const sol = peekLastGoodPrice(config.tokens.SOL);
    if (!sol) return out("skipped", "no remembered SOL price", meta);
    const v = isolatedValuation(flat, { meteora, solUsd: sol.price, tracked });
    if (v.quality !== "valid") return out("unusable", `valuation ${v.quality}`, { ...meta, ...v });
    return { status: "ok", reason: null, ...meta, ...v };
  } catch (error) {
    // Stored on the position and logged: never a URL (a URL can carry an RPC key).
    return out("failed", String(error?.message || error).replace(/https?:\/\/\S+/g, "<url>").slice(0, 160));
  }
}
