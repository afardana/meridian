import { config } from "../config.js";
import { isBlacklisted } from "../token-blacklist.js";
import { isDevBlocked } from "../dev-blocklist.js";
import { log } from "../logger.js";
import { isBaseMintOnCooldown, isPoolOnCooldown, recordRejectedCandidate } from "../pool-memory.js";
import { computeIntelScore } from "../intel-score.js";
import { rankByFeeEfficiency } from "../fee-efficiency.js";
import { annotateOrganicMomentum, getOrganicMomentumConfig } from "../organic-momentum.js";
import { recordTvlSnapshot, checkTvlDrain } from "../tvl-guard.js";
import { detectPvpRival } from "../pvp.js";
import { RUG_FLOOR_TVL_USD } from "../tvl-floor-exit.js";
import { modeFor } from "../rule-mode.js";
import { noteProPool } from "../venues/dlmm-pro/venue.js";
import { isProRow, proDeploys, proPoolReject, proRowFields, rowBinStep } from "../venues/dlmm-pro/screen.js"; // DLMM Pro pools compete in the same admission (plan 21, release C)
import { degenLaneConfig, tvlLaneOf } from "../tvl-lane.js";
import { MIN_OWN_TX_PER_MIN, byFeeTier, collectTokenTx, deployRefusalOf, feeTierPct, noteEligiblePools, noteTokenTx, passesOnToken, sameTokenPreference, tokenTxOf, tokenTxText, txFloorScope } from "../same-token-pool.js";
import { mergeTopLists, noteTopSource, tokenAgeAllowed, topListUrl, topWindows } from "../top-lists.js";
import { postStopVerdict } from "../post-stop-cooldown.js";
import { fetchWithDeadline, POOL_DETAIL_TIMEOUT_MS } from "../http-deadline.js";

// Deadlines (2026-12-01, efficiency review T1). The per-pool detail is read by the PnL poller
// (60 s cache), the management cycle (one per position) and the post-close probe — 5 s
// (POOL_DETAIL_TIMEOUT_MS, shared with the deploy check and the exit-market row); the adoption
// enricher, which holds no busy flag, uses ADOPTION_DETAIL_TIMEOUT_MS with retries. The
// universe-wide discovery requests run only in the screening cycle — 8 s. A timeout throws like
// any other failed request, into each caller's existing failure path.
export { POOL_DETAIL_TIMEOUT_MS };
export const DISCOVERY_TIMEOUT_MS = 8000;
export const ADOPTION_DETAIL_TIMEOUT_MS = 15_000;
export const ADOPTION_DETAIL_ATTEMPTS = 3;
export const ADOPTION_DETAIL_RETRY_DELAY_MS = 5_000;

/**
 * Error code of a pool-detail read whose answer says the pool is not there: HTTP 404, or a
 * successful answer with no row for that address (getPoolDetail). A timeout, a network error or
 * any other HTTP status never carries it.
 */
export const POOL_NOT_FOUND_CODE = "POOL_NOT_FOUND";
export function isPoolNotFoundError(e) {
  return !!e && e.code === POOL_NOT_FOUND_CODE;
}

// Rejected/accepted-candidate capture caps (offline replay/backtest data feed).
// Hardcoded — not config-tunable by design (see CLAUDE.md task constraints).
const REJECTED_CAPTURE_MAX_POOLS_PER_CYCLE = 15;

const POOL_DISCOVERY_BASE = "https://pool-discovery-api.datapi.meteora.ag";
const MIN_VOLATILITY_TIMEFRAME = "30m";
export const TIMEFRAME_MINUTES = {
  "5m": 5,
  "30m": 30,
  "1h": 60,
  "2h": 120,
  "4h": 240,
  "12h": 720,
  "24h": 1440,
};
// Degen Score normalizes window-dependent inputs (volume/fee/LP) to this reference
// window, so its targets stay valid regardless of the configured screening timeframe.
const DEGEN_REFERENCE_MINUTES = 30;
const PVP_SHORTLIST_LIMIT = 2;

// ── Minutes behind a windowed count ─────────────────────────────────────────
/** Shortest divisor for a rate: a few swaps of a token minutes old are not a trading pace. */
export const MIN_RATE_MINUTES = 30;
/**
 * The minutes a windowed count (swaps, fees, volume) really covers. A token younger than the window has
 * only traded for its own life: 60 swaps of a 30-minute-old token in the 1h window are 2 a minute, not 1.
 * So: the window, or the token's age when that is shorter (never under MIN_RATE_MINUTES, nor over the window; an unknown or
 * future creation time → the window). For RATES only: a total over the window (volume/TVL) needs no divisor.
 */
export function rateMinutes(windowMinutes, tokenCreatedAt, now = Date.now()) {
  const age = tokenCreatedAt == null ? NaN : (now - Number(tokenCreatedAt)) / 60_000;
  return age >= 0 && age < windowMinutes ? Math.min(windowMinutes, Math.max(MIN_RATE_MINUTES, age)) : windowMinutes;
}

// The pause state shared by the readers of the pool-discovery API (discovery-rate-gate.js); set by index.js.
let _rateGate = null;
export function setDiscoveryRateGate(gate) { _rateGate = gate || null; }

/**
 * Scales minTxPerMin according to the screening timeframe.
 * Bursts over 5m require higher velocity (e.g. 5.0 tx/min = 25 swaps),
 * while sustained 1h windows (e.g. 2.0 tx/min = 120 swaps/h) and
 * steady 24h windows (0.8 tx/min = 1,152 swaps/day) allow established
 * high-TVL pools to qualify.
 */
export function getMinTxPerMinForTimeframe(timeframe = "1h", baseThreshold = 5.0) {
  if (baseThreshold == null) return 0;
  const base = Number(baseThreshold);
  if (!Number.isFinite(base) || base <= 0) return 0;
  const tf = String(timeframe || "1h").toLowerCase();
  if (tf === "5m") return base;
  if (tf === "1h") return Math.min(base, 2.0);
  if (tf === "24h") return Math.min(base, 0.8);
  return Math.min(base, 2.0);
}

// ── "Rank, don't gate" mode — broad safety/structural envelope ──────────────
// In rank mode the server-side query keeps ONLY the safety envelope + these broad
// sanity bands (deliberately HARDCODED, not the user's gate thresholds — those
// become score inputs, not kill switches). NO organic / quote-organic constraints
// server-side (2026-07-07 backtest of 181 closes: organic_score is statistically
// FLAT vs outcomes). token-age bounds are taken live from config
// (minTokenAgeHours / maxTokenAgeHours) since those are structural, not quality.
//
// Floors set from the 2026-07-07 backtest of 181 closes: holders/volume stay as
// RUG-SAFETY floors (mcap/holders point slightly wrong-way as quality signals but
// remain valid safety floors); fee_active_tvl_ratio >= 0.30 added because the
// bottom fee_tvl quartile had only 14% success (fee_tvl_ratio was the strongest
// outcome discriminator: Spearman +0.39, Q1→Q4 success 14%→67%).
//
// ⚠️ Timeframe-relativity: the API's `volume` and `fee_active_tvl_ratio` fields are
// WINDOWED by the query's `timeframe` param, so a fixed floor silently tightens as
// the window shrinks (a $1000 floor over 5m ≈ $12k/h — this exact mismatch broke
// the broad⊇gate superset property in the first smoke test, which ran at the dev
// default 5m vs the live 1h). The `*1h` values below are expressed for a 1-HOUR
// reference window (the ~1h live screening timeframe the 0.30 backtest figure
// assumes) and are linearly scaled to the configured timeframe at query-build time
// in discoverPoolsBroad(). Levels (tvl/mcap/holders) are not windowed, not scaled.
const RANK_ENVELOPE = {
  minTvl: RUG_FLOOR_TVL_USD,   // $10k (tvl-floor-exit.js, shared with the TVL-floor exit); no max — TVL is a score input above the floor
  minMcap: 100_000,
  maxMcap: 20_000_000,
  minHolders: 500,              // rug-safety floor (2026-07-07 backtest)
  minVolume1h: 1_000,           // rug-safety floor, 1h reference window
  minFeeActiveTvlRatio1h: 0.30, // 2026-07-07 backtest: Q1 fee_tvl band = 14% success
};
const RANK_ENVELOPE_REFERENCE_MINUTES = 60;
// The TVL rug floor, for callers outside admission (the executor's re-validation of a pool
// we already hold a position in — see tvlFloorDecision in tools/executor.js).
export const RUG_FLOOR_TVL = RANK_ENVELOPE.minTvl;
// Broad-fetch tuning. The public Meteora discovery API accepts larger page sizes
// (the funnel-audit script uses 500); stay to a small request budget per cycle.
const RANK_FETCH_PAGE_SIZE = 250;
const RANK_FETCH_MAX_REQUESTS = 3;

export function scoreCandidate(pool) {
  const intel = computeIntelScore(pool);
  pool._intelScore = intel;
  return intel.total;
}

// Intel Safety-input enrichment (safetyEnrichMode), computeAdmissionScore and the
// GMGN dev fetch were removed 2026-09-26 (audit 01 §5 Q2): admission is one fee-rate
// sort behind the safety floors (admitByFeeRate, end of file); intel is informational.
function numeric(value) {
  if (value == null) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function isUsableVolatility(value) {
  const n = numeric(value);
  return n != null && n > 0;
}

function includesCaseInsensitive(values, value) {
  if (!Array.isArray(values) || values.length === 0 || !value) return false;
  const needle = String(value).toLowerCase();
  return values.some((entry) => String(entry).toLowerCase() === needle);
}

function getPoolLaunchpad(pool) {
  const base = pool?.token_x || {};
  return base?.launchpad ||
    base?.launchpad_platform ||
    pool?.base_token_launchpad ||
    pool?.launchpad ||
    pool?.launchpad_platform ||
    null;
}

function getVolatilityTimeframe(sourceTimeframe) {
  const source = String(sourceTimeframe || "").trim();
  const sourceMinutes = TIMEFRAME_MINUTES[source];
  const minMinutes = TIMEFRAME_MINUTES[MIN_VOLATILITY_TIMEFRAME];
  return sourceMinutes != null && sourceMinutes >= minMinutes ? source : MIN_VOLATILITY_TIMEFRAME;
}

export async function fetchPoolDiscoveryDetail({ poolAddress, timeframe, timeoutMs = POOL_DETAIL_TIMEOUT_MS, label = "Pool detail" }) {
  const url = `${POOL_DISCOVERY_BASE}/pools?` +
    `page_size=1` +
    `&filter_by=${encodeURIComponent(`pool_address=${poolAddress}`)}` +
    `&timeframe=${timeframe}`;

  const res = await fetchWithDeadline(url, {}, { timeoutMs, label });

  if (!res.ok) {
    const err = new Error(`Pool detail API error: ${res.status} ${res.statusText}`);
    err.status = res.status;
    if (res.status === 404) err.code = POOL_NOT_FOUND_CODE;
    throw err;
  }

  const data = await res.json();
  return (data.data || [])[0] ?? null;
}

async function applyVolatilityTimeframe(rawPools, sourceTimeframe) {
  if (!Array.isArray(rawPools) || rawPools.length === 0) return rawPools;
  const volatilityTimeframe = getVolatilityTimeframe(sourceTimeframe);

  // Tag primary-timeframe values on every pool before any overwrite
  for (const pool of rawPools) {
    if (!pool) continue;
    pool[`volume_${sourceTimeframe}`] = pool.volume ?? null;
    pool[`volatility_${sourceTimeframe}`] = pool.volatility ?? null;
    pool.volatility_timeframe = volatilityTimeframe;
  }

  if (sourceTimeframe === volatilityTimeframe) return rawPools;

  const uniquePoolAddresses = [...new Set(rawPools.map((pool) => pool?.pool_address).filter(Boolean))];
  const longResults = await Promise.allSettled(
    uniquePoolAddresses.map((poolAddress) =>
      fetchPoolDiscoveryDetail({ poolAddress, timeframe: volatilityTimeframe })
        .then((pool) => ({
          poolAddress,
          volatility: numeric(pool?.volatility),
          volume: numeric(pool?.volume),
        }))
    )
  );

  const metricsByPool = new Map();
  for (const result of longResults) {
    if (result.status !== "fulfilled") continue;
    metricsByPool.set(result.value.poolAddress, result.value);
  }

  for (const pool of rawPools) {
    if (!pool?.pool_address) continue;
    const metrics = metricsByPool.get(pool.pool_address);
    if (!metrics) continue;

    pool[`volume_${volatilityTimeframe}`] = metrics.volume;
    pool[`volatility_${volatilityTimeframe}`] = metrics.volatility;

    // Use longer-timeframe values as the canonical ones for filtering
    if (metrics.volatility != null) pool.volatility = metrics.volatility;
    if (metrics.volume != null) pool.volume = metrics.volume;
  }

  return rawPools;
}

async function enrichPvpRisk(pools) {
  const shortlist = [...pools]
    .sort((a, b) => scoreCandidate(b) - scoreCandidate(a))
    .slice(0, PVP_SHORTLIST_LIMIT);

  if (shortlist.length === 0) return;

  await Promise.all(shortlist.map(async (pool) => {
    const ownMint = pool.base?.mint;
    if (!ownMint) return;

    const rival = await detectPvpRival(pool.base?.symbol, ownMint).catch(() => null);
    if (!rival) return;

    pool.is_pvp = true;
    pool.pvp_risk = "high";
    pool.pvp_symbol = pool.base?.symbol || null;
    pool.pvp_rival_name = rival.rival_name;
    pool.pvp_rival_mint = rival.rival_mint;
    pool.pvp_rival_pool = rival.rival_pool;
    pool.pvp_rival_tvl = rival.rival_tvl;
    pool.pvp_rival_holders = rival.rival_holders;
    pool.pvp_rival_fees = rival.rival_fees;
    log("screening", `PVP guard: ${pool.name} has active rival ${pool.pvp_rival_name} (${rival.rival_mint.slice(0, 8)})`);
  }));
}



/**
 * Broad universe fetch for "rank, don't gate" mode.
 *
 * Server-side query keeps ONLY the safety/structural envelope — pool_type=dlmm,
 * critical-warnings + supply-concentration + single-ownership exclusion, bin_step
 * within [minBinStep, maxBinStep], plus the hardcoded RANK_ENVELOPE sanity bands
 * (tvl floor / mcap band / holders / volume / fee_tvl floor — the windowed
 * volume + fee_tvl floors are timeframe-scaled from their 1h-reference values,
 * see RANK_ENVELOPE) and the configured token-age bounds. Deliberately NO
 * organic / quote-organic constraints — those become admission-score inputs,
 * not kill switches (2026-07-07 backtest: organic flat vs outcomes).
 *
 * Fetches the configured category plus one volume-ranked alternate ("top"),
 * dedupes by pool address, paging with after_key, bounded to
 * RANK_FETCH_MAX_REQUESTS requests total. Returns condensed pools (condensePool
 * shape) plus the raw universe count. A page error stops that category's paging;
 * one category that answered is enough. When none did, the search failed: with no
 * pool from the other feeds either this throws, else `searchError` says why, so an
 * outage never reads as an empty market.
 *
 * @returns {Promise<{ pools: object[], universe: number, requests: number, searchError?: string }>}
 */
export async function discoverPoolsBroad() {
  const s = config.screening;
  // Scale the WINDOWED envelope floors (volume, fee/active-TVL ratio) from their
  // 1h-reference values to the configured timeframe — the API windows those fields
  // by the `timeframe` param, so a fixed floor would silently tighten on shorter
  // windows and break the broad⊇gate superset property (see RANK_ENVELOPE note).
  const tfMinutes = TIMEFRAME_MINUTES[s.timeframe] || RANK_ENVELOPE_REFERENCE_MINUTES;
  const tfScale = tfMinutes / RANK_ENVELOPE_REFERENCE_MINUTES;
  const minVolumeScaled = Math.max(1, Math.round(RANK_ENVELOPE.minVolume1h * tfScale));
  const minFeeRatioScaled = Number((RANK_ENVELOPE.minFeeActiveTvlRatio1h * tfScale).toFixed(6));

  const envelopeFilters = [
    "base_token_has_critical_warnings=false",
    "quote_token_has_critical_warnings=false",
    s.excludeHighSupplyConcentration ? "base_token_has_high_supply_concentration=false" : null,
    "base_token_has_high_single_ownership=false",
    "pool_type=dlmm",
    `base_token_market_cap>=${RANK_ENVELOPE.minMcap}`,
    `base_token_market_cap<=${RANK_ENVELOPE.maxMcap}`,
    `base_token_holders>=${RANK_ENVELOPE.minHolders}`,
    `volume>=${minVolumeScaled}`,
    `tvl>=${RANK_ENVELOPE.minTvl}`,
    `fee_active_tvl_ratio>=${minFeeRatioScaled}`,
    `dlmm_bin_step>=${s.minBinStep}`,
    `dlmm_bin_step<=${s.maxBinStep}`,
    s.minTokenAgeHours != null ? `base_token_created_at<=${Date.now() - s.minTokenAgeHours * 3_600_000}` : null,
    s.maxTokenAgeHours != null ? `base_token_created_at>=${Date.now() - s.maxTokenAgeHours * 3_600_000}` : null,
  ].filter(Boolean).join("&&");

  // DLMM Pro: one request beside the others, with the same limits. It never counts as an answer of the
  // main search, and its failure is only logged.
  const proSearch = proDeploys(config.management) ? discoverProPools(s, envelopeFilters) : null;

  // Configured category first, then one volume-ranked alternate ("top").
  const categories = [s.category];
  if (!categories.includes("top")) categories.push("top");

  const byAddr = new Map();
  let requests = 0, answered = false, lastError = null;
  const maxPagesPerCat = Math.max(1, Math.floor(RANK_FETCH_MAX_REQUESTS / categories.length));

  for (const category of categories) {
    if (requests >= RANK_FETCH_MAX_REQUESTS) break;
    let afterKey = null;
    let pages = 0;
    while (pages < maxPagesPerCat && requests < RANK_FETCH_MAX_REQUESTS) {
      let data;
      try {
        const url = `${POOL_DISCOVERY_BASE}/pools?` +
          `page_size=${RANK_FETCH_PAGE_SIZE}` +
          `&filter_by=${encodeURIComponent(envelopeFilters)}` +
          `&timeframe=${s.timeframe}` +
          `&category=${category}` +
          (afterKey ? `&after_key=${encodeURIComponent(afterKey)}` : "");
        const res = await fetchWithDeadline(url, {}, { timeoutMs: DISCOVERY_TIMEOUT_MS, label: "Pool discovery" });
        if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
        data = await res.json();
        if (!Array.isArray(data?.data)) throw new Error("the answer has no pool list");
      } catch (err) {
        lastError = err.message;
        log("screening", `rank broad-fetch category=${category} page ${pages + 1} error: ${err.message}`);
        break;
      }
      requests++;
      pages++;
      answered = true;
      const rows = data.data;
      for (const p of rows) {
        if (p?.pool_address && !byAddr.has(p.pool_address)) byAddr.set(p.pool_address, p);
      }
      afterKey = data.after_key;
      if (!data.has_more || !afterKey || rows.length === 0) break;
    }
  }

  // ── Steady-pool envelope (plan #12). The 1h fee floor above only surfaces pools
  // mid-burst; pools paying 2–3%/24h on >$100k TVL read 0.05–0.15%/h between bursts
  // and never get fetched. One extra request at the 24h timeframe; extras are
  // re-fetched at the screening timeframe so every windowed field downstream
  // (fee_active_tvl_ratio, volume, the flow: line) stays 1h-consistent.
  const steadyExtra = await discoverSteadyEnvelope(s, byAddr);
  requests += steadyExtra.requests;

  const topExtra = await discoverTopPerformers(s, byAddr);
  requests += topExtra.requests;

  if (proSearch) {
    const pro = await proSearch;
    requests += pro.requests;
    for (const p of pro.rows) if (!byAddr.has(p.pool_address)) byAddr.set(p.pool_address, p);
    for (const p of byAddr.values()) if (isProRow(p)) noteProPool(p.pool_address); // links, price and candles go by pool
  }

  const searchError = answered ? null : `pool search failed: ${lastError}`;
  if (searchError && byAddr.size === 0) throw new Error(searchError);

  const rawPools = await applyVolatilityTimeframe([...byAddr.values()], s.timeframe);
  return { pools: rawPools.map(condensePool), universe: byAddr.size, requests, ...(searchError ? { searchError } : {}) };
}

/**
 * DLMM Pro pools inside the envelope: the DLMM query's own clauses with the pool type exchanged and the bin-step
 * band left out (a Pro pool has none; the API drops every Pro pool for such a clause). One page: there are
 * about ten of them over $10k. Respects and feeds the shared rate gate. Never throws. → { rows, requests }
 */
async function discoverProPools(s, envelopeFilters) {
  if (_rateGate?.isPaused(Date.now())) { log("screening", "[DLMM_PRO] pools not searched: discovery API paused after a rate limit"); return { rows: [], requests: 0 }; }
  try {
    const filters = envelopeFilters.split("&&").filter((f) => !f.startsWith("dlmm_bin_step")).map((f) => (f === "pool_type=dlmm" ? "pool_type=dlmm_pro" : f)).join("&&");
    const url = `${POOL_DISCOVERY_BASE}/pools?page_size=${RANK_FETCH_PAGE_SIZE}&filter_by=${encodeURIComponent(filters)}&timeframe=${s.timeframe}&category=top`;
    const res = await fetchWithDeadline(url, {}, { timeoutMs: DISCOVERY_TIMEOUT_MS, label: "Pool discovery (DLMM Pro)" });
    _rateGate?.note(res, Date.now());
    if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
    const rows = (await res.json())?.data;
    if (!Array.isArray(rows)) throw new Error("the answer has no pool list");
    return { rows: rows.filter((p) => p?.pool_address && isProRow(p)), requests: 1 };
  } catch (err) {
    log("screening", `[DLMM_PRO] pool search failed (DLMM pools are not affected): ${err.message}`);
    return { rows: [], requests: 1 };
  }
}

// Steady-lane width hints removed 2026-09-26 (audit 01 §5 Q10): the lane has no special width or waivers.

// ── Top Performers hints ──────────────────────────────────────────────────
// pool address → { bins_below, bins_above, shape, at }. Recorded when a top-
// performer pool is admitted; read by the executor's deploy_position safety block.
const _topPerformerHints = new Map();
const TOP_PERFORMER_HINT_TTL_MS = 3 * 60 * 60 * 1000;

/** Executor-side lookup (fresh within TTL) — null when the pool is not a top-performer admission. */
export function getTopPerformerHint(poolAddress) {
  if (!poolAddress) return null;
  const h = _topPerformerHints.get(poolAddress);
  if (!h) return null;
  if (Date.now() - h.at > TOP_PERFORMER_HINT_TTL_MS) { _topPerformerHints.delete(poolAddress); return null; }
  return h;
}

/**
 * Plan #12 steady-pool pass. Mutates `byAddr` (adds extras, tagged `_steadyEnvelope`)
 * when rankSteadyEnvelopeEnabled; otherwise logs [STEADY_ENVELOPE_SHADOW] would-add.
 * Never throws — any failure degrades to "no extras".
 */
async function discoverSteadyEnvelope(s, byAddr) {
  const enabled = !!s.rankSteadyEnvelopeEnabled;
  const minTvl = Math.max(0, Number(s.rankSteadyMinTvl ?? 100_000));
  const minFee24h = Math.max(0, Number(s.rankSteadyMinFeeTvl24h ?? 1.5));
  const maxExtra = Math.max(0, Number(s.rankSteadyMaxExtra ?? 10));
  let requests = 0;
  try {
    const filters = [
      "base_token_has_critical_warnings=false",
      "quote_token_has_critical_warnings=false",
      s.excludeHighSupplyConcentration ? "base_token_has_high_supply_concentration=false" : null,
      "base_token_has_high_single_ownership=false",
      "pool_type=dlmm",
      `base_token_market_cap>=${RANK_ENVELOPE.minMcap}`,
      `base_token_market_cap<=${RANK_ENVELOPE.maxMcap}`,
      `base_token_holders>=${RANK_ENVELOPE.minHolders}`,
      `tvl>=${minTvl}`,
      `fee_active_tvl_ratio>=${minFee24h}`,
      `dlmm_bin_step>=${s.minBinStep}`,
      `dlmm_bin_step<=${s.maxBinStep}`,
      s.minTokenAgeHours != null ? `base_token_created_at<=${Date.now() - s.minTokenAgeHours * 3_600_000}` : null,
      s.maxTokenAgeHours != null ? `base_token_created_at>=${Date.now() - s.maxTokenAgeHours * 3_600_000}` : null,
    ].filter(Boolean).join("&&");
    const url = `${POOL_DISCOVERY_BASE}/pools?` +
      `page_size=${RANK_FETCH_PAGE_SIZE}` +
      `&filter_by=${encodeURIComponent(filters)}` +
      `&timeframe=24h` +
      `&category=${s.category}`;
    const res = await fetchWithDeadline(url, {}, { timeoutMs: DISCOVERY_TIMEOUT_MS, label: "Steady envelope" });
    requests++;
    if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
    const data = await res.json();
    const rows = Array.isArray(data.data) ? data.data : [];
    const candidates = rows.filter((p) => p?.pool_address && !byAddr.has(p.pool_address));
    if (candidates.length === 0) return { requests, added: 0 };

    const describe = (p) =>
      `${p.name || p.pool_address.slice(0, 8)} (tvl $${Math.round(p.tvl || 0)}, fee24h ${Number(p.fee_active_tvl_ratio || 0).toFixed(2)}%)`;

    if (!enabled) {
      log("screening",
        `[STEADY_ENVELOPE_SHADOW] would-add ${candidates.length} pool(s) outside the ${s.timeframe} burst envelope: ` +
        candidates.slice(0, 12).map(describe).join(", ") +
        (candidates.length > 12 ? `, +${candidates.length - 12} more` : "") +
        " (rankSteadyEnvelopeEnabled=false)");
      return { requests, added: 0 };
    }

    // Highest 24h fee velocity first; cap the per-cycle re-fetch budget.
    candidates.sort((a, b) => Number(b.fee_active_tvl_ratio || 0) - Number(a.fee_active_tvl_ratio || 0));
    const slice = candidates.slice(0, maxExtra);
    const refetched = await Promise.allSettled(
      slice.map((p) => fetchPoolDiscoveryDetail({ poolAddress: p.pool_address, timeframe: s.timeframe }))
    );
    requests += slice.length;
    let added = 0;
    const names = [];
    refetched.forEach((r, i) => {
      const pool = r.status === "fulfilled" ? r.value : null;
      if (!pool?.pool_address || byAddr.has(pool.pool_address)) return;
      pool._steadyEnvelope = true;
      pool.fee_active_tvl_ratio_24h = Number(slice[i].fee_active_tvl_ratio ?? null);
      byAddr.set(pool.pool_address, pool);
      added++;
      names.push(describe(slice[i]));
    });
    if (added > 0) {
      log("screening",
        `[STEADY_ENVELOPE] added ${added}/${candidates.length} steady pool(s) to the universe: ${names.join(", ")}` +
        (candidates.length > maxExtra ? ` (capped at rankSteadyMaxExtra=${maxExtra})` : ""));
    }
    return { requests, added };
  } catch (err) {
    log("screening", `[STEADY_ENVELOPE] pass failed (ignored): ${err.message}`);
    return { requests, added: 0 };
  }
}

const TOP_PERFORMERS_TIMEFRAME = "24h";
// The envelope's safety clauses. The API's rows carry no such flags, so the client-side checks (critical_warnings,
// single_ownership) never fire: only the server can keep a flagged pool out. If it ever refused a clause the
// list would be skipped and logged, never read without them.
const SAFETY_CLAUSES = ["base_token_has_critical_warnings=false", "quote_token_has_critical_warnings=false", "base_token_has_high_single_ownership=false"];
/** A DLMM Pro pool, while the bot opens positions there. */
const proRow = (p) => proDeploys(config.management) && isProRow(p);
const topPerformersUrl = (types, pageSize) => `${POOL_DISCOVERY_BASE}/pools?page_size=${pageSize}&category=top&timeframe=${TOP_PERFORMERS_TIMEFRAME}&filter_by=${encodeURIComponent([`pool_type=${types}`, ...SAFETY_CLAUSES].join("&&"))}`;
const TOP_PERFORMERS_URL = topPerformersUrl("dlmm", 20);
// While the bot opens Pro positions the same request names both pool types (the 1h and 2h lists and the steady
// pass filter on DLMM's own fields, so Pro pools would cost a request each there and are left out).
const TOP_PERFORMERS_URL_WITH_PRO = topPerformersUrl("[dlmm,dlmm_pro]", 40);
const top24hUrl = () => (proDeploys(config.management) ? TOP_PERFORMERS_URL_WITH_PRO : TOP_PERFORMERS_URL);
/** The first `limit` DLMM pools as ever, and the Pro pools the list ranks before the last of them. */
function top24hRows(data, limit) {
  const out = [];
  let dlmm = 0;
  for (const p of Array.isArray(data) ? data : []) {
    if (dlmm >= limit) break;
    if (!p?.pool_address || !(p.pool_type === "dlmm" || proRow(p))) continue;
    if (p.pool_type === "dlmm") dlmm++;
    out.push(p);
  }
  return out;
}
/**
 * Top Performers discovery: Ingest top DLMM pools directly from Meteora Top Performers tab.
 * Endpoint: category=top&timeframe=24h&filter_by=pool_type=dlmm + SAFETY_CLAUSES
 */
export async function fetchMeteoraTopPerformers({ limit = 10 } = {}) {
  const res = await fetchWithDeadline(top24hUrl(), {}, { timeoutMs: DISCOVERY_TIMEOUT_MS, label: "Top performers" });
  if (!res.ok) throw new Error(`Top performers API error: ${res.status} ${res.statusText}`);
  const data = await res.json();
  return top24hRows(data?.data, limit);
}

/**
 * Several pools' rows at one timeframe, in ONE request bounded at POOL_DETAIL_TIMEOUT_MS. Not sent while
 * the shared rate gate is paused; its answer (a 429 too) is noted there. Throws on any failure.
 */
export async function fetchPoolsAtTimeframe(addresses, timeframe) {
  if (_rateGate?.isPaused(Date.now())) throw new Error("discovery API paused after a rate limit");
  const url = `${POOL_DISCOVERY_BASE}/pools?page_size=${addresses.length}` +
    `&filter_by=${encodeURIComponent(`pool_address=[${addresses.join(",")}]`)}` +
    `&timeframe=${timeframe}`;
  const res = await fetchWithDeadline(url, {}, { timeoutMs: POOL_DETAIL_TIMEOUT_MS, label: "Top performers re-read" });
  _rateGate?.note(res, Date.now());
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  const rows = (await res.json())?.data;
  const asked = new Set(addresses);
  return (Array.isArray(rows) ? rows : []).filter((p) => asked.has(p?.pool_address));
}

/** The limits the envelope is fetched with, as filter clauses for a 1h / 2h list; the fee and volume minimums are the lists' own. */
function topListLimits(s, now) {
  return [
    ...SAFETY_CLAUSES,
    s.excludeHighSupplyConcentration ? "base_token_has_high_supply_concentration=false" : null,
    `base_token_market_cap>=${RANK_ENVELOPE.minMcap}`,
    `base_token_market_cap<=${RANK_ENVELOPE.maxMcap}`,
    `base_token_holders>=${RANK_ENVELOPE.minHolders}`,
    `tvl>=${RANK_ENVELOPE.minTvl}`,
    `dlmm_bin_step>=${s.minBinStep}`,
    `dlmm_bin_step<=${s.maxBinStep}`,
    s.minTokenAgeHours != null ? `base_token_created_at<=${now - s.minTokenAgeHours * 3_600_000}` : null,
    s.maxTokenAgeHours != null ? `base_token_created_at>=${now - s.maxTokenAgeHours * 3_600_000}` : null,
  ].filter(Boolean);
}

/**
 * The lists of `windows`, all at once inside one POOL_DETAIL_TIMEOUT_MS, up to `limit` pools each. A list
 * that fails is left out. While the shared rate gate is paused the 1h and 2h lists are not asked for; the
 * 24h list neither reads nor feeds the gate, as before the other two existed.
 * → { lists: [{ window, rows }], requests, failed: [text] }
 */
async function fetchTopLists(windows, limit, s) {
  const now = Date.now();
  const paused = _rateGate?.isPaused(now) ? windows.filter((w) => w !== TOP_PERFORMERS_TIMEFRAME) : [];
  const asked = windows.filter((w) => !paused.includes(w));
  const age = { minHours: s.minTokenAgeHours, maxHours: s.maxTokenAgeHours };
  const read = async (window) => {
    const own = window === TOP_PERFORMERS_TIMEFRAME;
    const url = own ? top24hUrl() : topListUrl(POOL_DISCOVERY_BASE, window, topListLimits(s, now));
    const res = await fetchWithDeadline(url, {}, { timeoutMs: POOL_DETAIL_TIMEOUT_MS, label: "Top performers" });
    if (!own) _rateGate?.note(res, Date.now());
    if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
    const data = (await res.json())?.data;
    if (own) return top24hRows(data, limit); // as before: the first rows, whatever they are
    const rows = (Array.isArray(data) ? data : []).filter((p) => p?.pool_address && p.pool_type === "dlmm");
    return rows.filter((p) => quoteTokenRejectReason(p) == null && Number(p.tvl) >= RANK_ENVELOPE.minTvl && tokenAgeAllowed(p.token_x?.created_at, age, now)).slice(0, limit);
  };
  const done = await Promise.allSettled(asked.map(read));
  const lists = [], failed = paused.length ? [`${paused.join(", ")}: discovery API paused after a rate limit`] : [];
  done.forEach((r, i) => (r.status === "fulfilled" ? lists.push({ window: asked[i], rows: r.value }) : failed.push(`${asked[i]}: ${r.reason?.message || r.reason}`)));
  return { lists, requests: asked.length, failed };
}

/**
 * Adds the pools of the Top Performers lists (topPerformersWindows) that no other feed returned. A row not
 * read over the screening window is read again at it, in one request: gates, ranking, degen score and the
 * model then see one window. Without that second reading it keeps its own window's figures, marked
 * `_windowTimeframe` (metrics_window), judged against the screening window's limits.
 *
 * A pool of the 24h list is a "top performer" as it always was (no token-age limit, no −20 % price-fall
 * rule, 69-bin hint); the 1h and 2h lists give no such exemption. Which lists named a pool is recorded.
 */
async function discoverTopPerformers(s, byAddr) {
  const windows = topWindows(s);
  if (!windows.length) return { requests: 0, added: 0 };
  const only24h = windows.length === 1 && windows[0] === TOP_PERFORMERS_TIMEFRAME; // exactly the behaviour before the other lists
  let requests = 0;
  const extra = [];
  try {
    const limit = Math.max(1, Number(s.topPerformersLimit ?? 10));
    let lists, failed = [];
    if (only24h) {
      lists = [{ window: TOP_PERFORMERS_TIMEFRAME, rows: await fetchMeteoraTopPerformers({ limit }) }];
      requests++;
    } else {
      const got = await fetchTopLists(windows, limit, s);
      ({ lists, failed } = got);
      requests += got.requests;
    }
    for (const t of mergeTopLists(lists, s.timeframe)) {
      const known = byAddr.get(t.pool_address);
      if (known && t.from24h) known._isTopPerformer = true;
      if (known && !only24h) known._topLists = t.lists;
      if (!only24h) noteTopSource(t.pool_address, t.lists, !known && !t.from24h);
      if (!known) extra.push(t);
    }
    if (failed.length) log("screening", `[TOP_PERFORMERS] list(s) not read (the others are used): ${failed.join("; ")}`);
    if (extra.length === 0) return { requests, added: 0 };

    const reread = new Map();
    let why = "not in the answer";
    const again = extra.filter((t) => t.window !== s.timeframe).map((t) => t.pool_address);
    if (again.length) {
      try {
        requests++;
        for (const p of await fetchPoolsAtTimeframe(again, s.timeframe)) reread.set(p.pool_address, p);
      } catch (err) { why = err.message; }
    }
    const kept = [], now = Date.now();
    for (const t of extra) {
      const row = reread.get(t.pool_address) ?? t.row;
      // The 24h list's own fee/TVL, under the field a steady row has it in (ranking takes the better of the
      // two rates; the flow line compares them). Not for a token under 24 h old: its figure covers only its
      // life, reads too low as a day's, and would make any current pace look like an acceleration.
      if (t.fee24h != null && (row !== t.row || t.window === s.timeframe) && tokenAgeAllowed(row.token_x?.created_at ?? t.row.token_x?.created_at, { minHours: 24 }, now)) row.fee_active_tvl_ratio_24h = t.fee24h;
      if (t.from24h) row._isTopPerformer = true;
      if (!only24h) row._topLists = t.lists;
      if (row === t.row && t.window !== s.timeframe) {
        row._windowTimeframe = t.window;
        kept.push((row.name || row.pool_address.slice(0, 8)) + (only24h ? "" : ` (${t.window})`));
      }
      byAddr.set(row.pool_address, row);
    }
    log("screening", (only24h
      ? `[TOP_PERFORMERS] Added ${extra.length} top performer pool(s) from Meteora Top Performers tab`
      : `[TOP_PERFORMERS] Added ${extra.length} pool(s) from the Top Performers lists (${windows.map((w) => `${w} ${extra.filter((t) => t.lists.includes(w)).length}`).join(", ")}; ${extra.filter((t) => !t.from24h).length} not on the 24h list)`) +
      (kept.length ? ` — ${kept.length} without a ${s.timeframe} reading, judged on ${only24h ? "24h" : "their list's"} figures (${why}): ${kept.join(", ")}` : ""));
  } catch (err) {
    log("screening", `Top performers discovery failed (non-fatal): ${err.message}`);
  }
  return { requests, added: extra.length };
}

/**
 * SOL-quote rule (2026-10-11). Every deploy is a single-sided ladder funded with `amount_y`
 * sized in SOL (the deployer converts it at 9 decimals), and valuation, exit rules, capital
 * accounting and the exit swap all assume token Y is wrapped SOL. A pool whose token Y is
 * anything else (X-USDC), or that carries SOL as token X (SOL-USDC: the ladder would deposit
 * the other token), is never a candidate. Reads the row's own mints — condensed
 * (`quote.mint`) or raw discovery (`token_y.address`) — and fails CLOSED when the mint is
 * missing. Returns the reject reason, or null for a SOL-quoted pool. Pure.
 */
export function quoteTokenRejectReason(pool, solMint = config.tokens.SOL) {
  const quoteMint = pool?.quote?.mint ?? pool?.token_y?.address ?? null;
  if (!quoteMint) return "quote token mint unknown (cannot confirm a SOL-quoted pool)";
  if (quoteMint === solMint) return null;
  const symbol = pool?.quote?.symbol ?? pool?.token_y?.symbol ?? `${String(quoteMint).slice(0, 4)}…`;
  const baseMint = pool?.base?.mint ?? pool?.token_x?.address ?? null;
  return baseMint === solMint
    ? `quote token is not SOL (${symbol}; SOL is the base token)`
    : `quote token is not SOL (${symbol})`;
}

/**
 * SAFETY-only hard gates. Quality metric floors (minHolders/minMcap/maxMcap/
 * minFeeActiveTvlRatio) are deliberately NOT applied here — they are score inputs;
 * minTvl is enforced at admission (getTopCandidatesRank), maxTvl below.
 * Mutates `filteredOut` (for rejected-candidate capture) and returns survivors.
 *
 * @param {object[]} pools - condensed candidates
 * @param {object} sctx - { occupiedPools, occupiedMints, filteredOut }
 * @returns {object[]}
 */
export function applyRankSafetyGates(pools, { occupiedPools, occupiedMints, filteredOut, postStopFor = null }) { // exported for tests
  return pools.filter((p) => {
    // SOL-quote rule: first, so the reject names the real reason in the funnel.
    const quoteReject = quoteTokenRejectReason(p);
    if (quoteReject) {
      pushFilteredReason(filteredOut, p, quoteReject);
      return false;
    }
    if (isBlacklisted(p.base?.mint)) {
      pushFilteredReason(filteredOut, p, "blacklisted token");
      return false;
    }
    if (p.dev && isDevBlocked(p.dev)) {
      pushFilteredReason(filteredOut, p, "blocked deployer");
      return false;
    }
    if (occupiedPools.has(p.pool)) {
      pushFilteredReason(filteredOut, p, "already have an open position in this pool");
      return false;
    }
    if (occupiedMints.has(p.base?.mint)) {
      pushFilteredReason(filteredOut, p, "already holding this base token in another pool");
      return false;
    }
    if (isPoolOnCooldown(p.pool)) {
      pushFilteredReason(filteredOut, p, "pool cooldown active");
      return false;
    }
    if (isBaseMintOnCooldown(p.base?.mint)) {
      pushFilteredReason(filteredOut, p, "token cooldown active");
      return false;
    }
    // Post-stop cooldown (post-stop-cooldown.js, 2026-11-08): a bot stop-class close of this
    // pool within postStopCooldownHours. Enforce rejects here, beside the other cooldowns, so the
    // pool does not take an admission slot; shadow only marks it (logged after admission).
    // Mirrored in the executor (validateDeployPoolThresholds).
    const postStop = postStopFor ? postStopFor(p.pool) : null;
    if (postStop?.wouldSkip) {
      if (postStop.mode === "enforce") {
        pushFilteredReason(filteredOut, p, postStop.reason);
        return false;
      }
      if (postStop.mode === "shadow") p._postStopCooldown = postStop;
    }
    if (!isUsableVolatility(p.volatility)) {
      pushFilteredReason(filteredOut, p, `volatility ${p.volatility ?? "unknown"} unusable`);
      return false;
    }
    // TVL-drain guard (safety, not a quality floor)
    const tvl = Number(p.tvl ?? p.active_tvl ?? 0);
    if (config.screening.tvlDrainEnabled && tvl > 0) {
      recordTvlSnapshot(p.pool, tvl);
      const drain = checkTvlDrain(p.pool, tvl, config.screening.tvlDrainThresholdPct);
      if (drain.draining) {
        // Under the hard TVL minimum (admitByFeeRate) a pool is refused either way: name that, not a "drain" of a few hundred dollars.
        pushFilteredReason(filteredOut, p, tvl < RUG_FLOOR_TVL ? `TVL $${Math.round(tvl)} below the ${RUG_FLOOR_TVL} rug floor` : `TVL drain: ${drain.changePct.toFixed(0)}% drop from peak`);
        return false;
      }
    }
    // Launchpad block-list (safety/policy)
    if (includesCaseInsensitive(config.screening.blockedLaunchpads, p.launchpad)) {
      pushFilteredReason(filteredOut, p, `blocked launchpad (${p.launchpad})`);
      return false;
    }
    // maxTvl (audit 01 §2): previously applied only by the executor in rank mode, so a
    // pool above the ceiling could be judged by the LLM and then SAFETY_BLOCKed.
    const maxTvl = Number(config.screening.maxTvl);
    if (Number.isFinite(maxTvl) && maxTvl > 0 && tvl > maxTvl) {
      pushFilteredReason(filteredOut, p, `tvl above maxTvl`);
      return false;
    }
    return true;
  });
}

/**
 * Returns eligible pools for the agent to evaluate and pick from. Rank admission
 * is the only pipeline (gate-mode admission + [RANK_SHADOW] removed 2026-09-25,
 * audit 01 §3): broad safety-envelope fetch → safety gates → admission-score
 * ranking → enrichment on the top slice → admit the top rankAdmitCount.
 */
export async function getTopCandidates({ limit = 10, onOccupancy = null } = {}) {
  return getTopCandidatesRank({ limit, onOccupancy });
}

/** The admit count a call with `limit` actually uses (getTopCandidatesRank: min(rankAdmitCount, limit)). */
export function effectiveAdmitLimit(limit = 10) {
  const admitCount = Math.max(1, Number(config.screening.rankAdmitCount ?? 8));
  return Math.max(1, Number(Math.min(admitCount, limit || admitCount)));
}

/**
 * Re-check of the time-sensitive safety gates on a candidate list that is being REUSED
 * (candidate-share.js). Local state only — no request. Mirrors the per-pool predicates of
 * applyRankSafetyGates that depend on the moment: SOL-quote rule, token blacklist, blocked
 * deployer, open pool / held base token (against `occupancy` = the consuming cycle's own forced
 * position read, L2 follow-up — the reuse key covers it too, this is the belt to its braces),
 * pool / token cooldown, enforce-mode post-stop cooldown, and the enforce-mode re-entry gate.
 * Returns the first problem found; the caller then fetches fresh instead of patching the list.
 * Not re-checked (they need a request or are not admission gates): pump gate, PVP lookup,
 * TVL drain.
 */
export async function recheckSharedCandidates(candidates, { occupancy = null } = {}) {
  const openPools = new Set(occupancy?.pools || []);
  const heldMints = new Set(occupancy?.mints || []);
  const reentryEnforce = modeFor("reentryGateMode", config.screening.reentryGateMode) === "enforce";
  const getReentryVerdict = reentryEnforce ? (await import("../reentry-gate.js")).getReentryVerdict : null;
  let postStopFor = null;
  try {
    const { getAllPerformance, exitFamilyOf } = await import("../lessons.js");
    const records = getAllPerformance();
    const now = Date.now();
    postStopFor = (pool) => postStopVerdict(records, pool, now, config.screening, { familyOf: exitFamilyOf });
  } catch { /* same fail-open as the fetch */ }
  for (const p of candidates || []) {
    const name = p?.name || p?.pool || "?";
    if (quoteTokenRejectReason(p)) return { ok: false, reason: `${name}: quote token` };
    if (isBlacklisted(p.base?.mint)) return { ok: false, reason: `${name}: blacklisted token` };
    if (p.dev && isDevBlocked(p.dev)) return { ok: false, reason: `${name}: blocked deployer` };
    if (openPools.has(p.pool)) return { ok: false, reason: `${name}: open position in this pool` };
    if (p.base?.mint && heldMints.has(p.base.mint)) return { ok: false, reason: `${name}: base token already held` };
    // Refused at deploy since the list was fetched, and the token has another pool: choose again.
    if (deployRefusalOf(p.pool) && p._poolChoice?.others?.some((o) => !deployRefusalOf(o.pool))) return { ok: false, reason: `${name}: refused at deploy` };
    if (isPoolOnCooldown(p.pool)) return { ok: false, reason: `${name}: pool cooldown` };
    if (isBaseMintOnCooldown(p.base?.mint)) return { ok: false, reason: `${name}: token cooldown` };
    const ps = postStopFor ? postStopFor(p.pool) : null;
    if (ps?.wouldSkip && ps.mode === "enforce") return { ok: false, reason: `${name}: post-stop cooldown` };
    if (getReentryVerdict && (await getReentryVerdict(p.pool, config.screening)).wouldSkip) return { ok: false, reason: `${name}: re-entry gate` };
  }
  return { ok: true };
}


/**
 * Degen Score — a pool's efficiency relative to its liquidity, on a 0..100 scale.
 * Geometric mean of four liquidity-relative sub-scores so a HIGH score requires balance
 * across all four (a pool spiking one metric can't dominate):
 *   1. Recent trading activity   → volume / active_tvl   (volume_active_tvl_ratio)
 *   2. Recent LP activity        → unique_lps + positions_created
 *   3. Fees paid to LPs          → fee / active_tvl       (fee_active_tvl_ratio)
 *   4. Liquidity                 → active_tvl (log floor — dust pools can't win on ratios)
 * Efficiency only (no momentum/change_pct), per design. Targets are configurable so the
 * score can be calibrated; each sub-score saturates at its target.
 *
 * The volume/fee/LP inputs are measured over `config.screening.timeframe`, so they are
 * normalized to a fixed 30m reference window before scoring — the targets are expressed
 * in 30m terms and stay valid even if the timeframe changes (5m, 1h, 24h, …). Liquidity
 * is a level, not a rate, so it is not scaled. A token younger than the timeframe is normalized over its
 * own age (`rate_minutes`, see rateMinutes).
 */
export function degenScore(pool, targets = {}) {
  const {
    targetVolRatio = 20,    // (30m) volume/active_tvl that earns a full trading sub-score
    targetLpCount = 40,     // (30m) unique_lps + positions_created for a full LP sub-score
    targetFeeRatio = 0.20,  // (30m) fee/active_tvl for a full fee sub-score
    targetLiquidity = 20000, // active_tvl ($) floor for full liquidity sub-score (not timeframe-scaled)
  } = targets;

  const La = Number(pool.active_tvl ?? pool.tvl ?? 0);
  if (!Number.isFinite(La) || La <= 0) return 0;

  const clamp01 = (x) => (Number.isFinite(x) ? Math.min(1, Math.max(0, x)) : 0);

  // Normalize window-dependent inputs to the 30m reference (rate × scale).
  const tfMinutes = pool.rate_minutes ?? (TIMEFRAME_MINUTES[config.screening.timeframe] || DEGEN_REFERENCE_MINUTES);
  const tfScale = DEGEN_REFERENCE_MINUTES / tfMinutes;

  const volRatio = Number(pool.volume_active_tvl_ratio);
  const tradingRatio = (Number.isFinite(volRatio) ? volRatio : Number(pool.volume_window || 0) / La) * tfScale;
  const feeRatio = (Number.isFinite(Number(pool.fee_active_tvl_ratio))
    ? Number(pool.fee_active_tvl_ratio)
    : Number(pool.fee_window || 0) / La) * tfScale;
  const lpActivity = (Number(pool.unique_lps || 0) + Number(pool.positions_created || 0)) * tfScale;

  const sTrading = clamp01(tradingRatio / targetVolRatio);
  const sLp      = clamp01(lpActivity / targetLpCount);
  const sFees    = clamp01(feeRatio / targetFeeRatio);
  const sLiq     = clamp01(Math.log10(La) / Math.log10(targetLiquidity));

  // Geometric mean (×100). Any zero sub-score → 0, enforcing balance across all four.
  return (sTrading * sLp * sFees * sLiq) ** 0.25 * 100;
}

// [POST_STOP_COOLDOWN_SHADOW] de-duplication: pool → last log time (in-memory).
const POST_STOP_SHADOW_LOG_MS = 15 * 60_000;
const _postStopShadowLogged = new Map();
// [DEGEN_LANE] / [DEGEN_LANE_SHADOW] de-duplication: once per pool per 15 min (the opportunity poll
// re-runs admission every 45 s).
function oncePerPool() {
  const logged = new Map();
  return (poolAddress, now = Date.now()) => {
    if (now - (logged.get(poolAddress) || 0) < POST_STOP_SHADOW_LOG_MS) return false;
    logged.set(poolAddress, now);
    if (logged.size > 200) for (const [k, ts] of logged) if (now - ts > POST_STOP_SHADOW_LOG_MS) logged.delete(k);
    return true;
  };
}
const degenLogDue = oncePerPool();
const tokenTxLogDue = oncePerPool(); // the [POOL_FEE_PREF] "passes on the token's tx/min" line

/** The two per-pool gates behind admission; removes what an enforce mode drops from `admitted`. */
async function applyPoolGates(admitted, s, filteredOut) {
  // 24h pump gate (pump-gate.js, 2026-09-29): log-only by default. Candidates that
  // already ran ≥ pumpGateMax24hPct in 24 h carried most of the backtest's disasters.
  // Not shown to the LLM (it must not change decisions while in shadow).
  const pumpMode = modeFor("pumpGateMode", s.pumpGateMode);
  if (pumpMode !== "off" && admitted.length > 0) {
    try {
      const { getPoolChange24h, evaluatePumpGate } = await import("../pump-gate.js");
      const verdicts = await Promise.all(admitted.map(async (p) => evaluatePumpGate(await getPoolChange24h(p.pool), s)));
      const kept = [];
      admitted.forEach((p, i) => {
        const v = verdicts[i];
        p._pumpGate = v;
        if (!v.wouldSkip) { kept.push(p); return; }
        if (pumpMode === "enforce") {
          pushFilteredReason(filteredOut, p, `pump gate: ${v.reason}`);
          log("screening", `[PUMP_GATE] skipping ${p.name}: ${v.reason}`);
        } else {
          kept.push(p);
          log("screening", `[PUMP_GATE_SHADOW] would-skip ${p.name}: ${v.reason} (pumpGateMode=shadow)`);
        }
      });
      admitted.splice(0, admitted.length, ...kept);
    } catch (e) {
      log("screening_warn", `pump gate error (ignored): ${e.message}`);
    }
  }

  // Post-win cooling gate (reentry-gate.js, 2026-10-02): log-only by default. Re-entering a
  // pool 60–240 min after a winning close there was the worst entry bucket in the history.
  // Not shown to the LLM while in shadow.
  const reentryMode = modeFor("reentryGateMode", s.reentryGateMode);
  if (reentryMode !== "off" && admitted.length > 0) {
    try {
      const { getReentryVerdict } = await import("../reentry-gate.js");
      const verdicts = await Promise.all(admitted.map((p) => getReentryVerdict(p.pool, s)));
      const kept = [];
      admitted.forEach((p, i) => {
        const v = verdicts[i];
        p._reentryGate = v;
        if (!v.wouldSkip) { kept.push(p); return; }
        if (reentryMode === "enforce") {
          pushFilteredReason(filteredOut, p, `re-entry gate: ${v.reason}`);
          log("screening", `[REENTRY_GATE] skipping ${p.name}: ${v.reason}`);
        } else {
          kept.push(p);
          log("screening", `[REENTRY_GATE_SHADOW] would-skip ${p.name}: ${v.reason} (reentryGateMode=shadow)`);
        }
      });
      admitted.splice(0, admitted.length, ...kept);
    } catch (e) {
      log("screening_warn", `re-entry gate error (ignored): ${e.message}`);
    }
  }
}

const PVP_FIELDS = ["is_pvp", "pvp_risk", "pvp_symbol", "pvp_rival_name", "pvp_rival_mint", "pvp_rival_pool", "pvp_rival_tvl", "pvp_rival_holders", "pvp_rival_fees"];

/**
 * A pool the per-pool gates dropped hands its slot to the token's next eligible pool. Mutates
 * `admitted` (kept in the order the pools' own metrics give) and returns the pools put in.
 * No-op without `alternates`, i.e. always in mode fee_rate. Exported for tests.
 */
export async function replaceDroppedPools({ admitted, beforeGates, ranked, prepare, gate, filteredOut = [] }) {
  const kept = new Set(admitted);
  const replacedBy = new Map();
  for (const sv of ranked.admitted) {
    // Not in beforeGates = removed by a token-level filter (PVP): its other pools share the reason.
    if (!sv.alternates?.length || kept.has(sv.pool) || !beforeGates.includes(sv.pool)) continue;
    const lost = [];
    let current = sv.pool;
    for (let i = 0; i < sv.alternates.length; i++) {
      const why = filteredOut.findLast((f) => f.pool_address === current.pool)?.reason || "a pool gate";
      lost.push({ fee_pct: feeTierPct(current), reason: why });
      const next = { ...sv.alternates[i], alternates: sv.alternates.slice(i + 1) };
      const p = prepare(next);
      for (const k of PVP_FIELDS) if (sv.pool[k] !== undefined) p[k] = sv.pool[k]; // token-level
      const list = [p];
      await gate(list);
      if (list.length) {
        p._poolChoice = { others: p._poolChoice?.others || [], dropped: [...lost, ...(p._poolChoice?.dropped || [])] };
        log("screening", `[POOL_FEE_PREF] ${sv.name}: the ${lost[0].fee_pct ?? "?"} % pool was dropped (${lost[0].reason}) — using the token's ${feeTierPct(p) ?? "?"} % pool`);
        replacedBy.set(sv.pool, next);
        break;
      }
      current = p;
    }
  }
  if (!replacedBy.size) return [];
  const rows = ranked.admitted.map((sv) => (kept.has(sv.pool) ? sv : replacedBy.get(sv.pool))).filter(Boolean).sort(compareSurvivors);
  admitted.splice(0, admitted.length, ...rows.map((sv) => sv.pool));
  // The pool now in use is no longer a rejected one.
  const inUse = new Set(rows.map((sv) => sv.address));
  for (let i = filteredOut.length - 1; i >= 0; i--) if (inUse.has(filteredOut[i].pool_address)) filteredOut.splice(i, 1);
  return [...replacedBy.values()].map((sv) => sv.pool);
}

/**
 * "Rank, don't gate" admission pipeline (meteora source). Fetch a broad
 * safety-envelope universe → SAFETY hard gates only → payload-only pre-score →
 * expensive enrichment/gates on just the top ~2×rankAdmitCount → admit the final
 * top rankAdmitCount by admission score. Return shape: candidates /
 * total_screened / source / filtered_examples / stage_counts / all_filtered.
 */
async function getTopCandidatesRank({ limit = 10, onOccupancy = null } = {}) {
  const s = config.screening;
  const admitCount = Math.max(1, Number(s.rankAdmitCount ?? 8));
  const momentumCfg = getOrganicMomentumConfig(s);
  const filteredOut = [];

  // 1) Broad universe fetch (safety/structural envelope only).
  const { pools: universe, universe: universeCount, searchError } = await discoverPoolsBroad();

  // Occupied pools/mints (fresh scan).
  const { getMyPositions } = await import("./dlmm.js");
  const { positions } = await getMyPositions();
  const occupiedPools = new Set(positions.map((p) => p.pool));
  const occupiedMints = new Set(positions.map((p) => p.base_mint).filter(Boolean));
  // L2 follow-up: the candidate share (candidate-share.js) keys a stored list on exactly the
  // position view that excluded occupied pools here — never on a read taken after the fetch.
  // Only an in-process caller can pass a function (tool args are JSON).
  if (typeof onOccupancy === "function") {
    try { onOccupancy(positions); } catch { /* sharing is an optimisation */ }
  }

  // Post-stop cooldown verdicts come from the closed-position records (lessons.js), read once
  // per call. Fail-open: no records → no verdict.
  let postStopFor = null;
  try {
    const { getAllPerformance, exitFamilyOf } = await import("../lessons.js");
    const records = getAllPerformance();
    const now = Date.now();
    postStopFor = (poolAddress) => postStopVerdict(records, poolAddress, now, s, { familyOf: exitFamilyOf });
  } catch (e) {
    log("screening_warn", `post-stop cooldown: records unavailable (ignored): ${e.message}`);
  }

  // 2) SAFETY hard gates only (no quality metric floors).
  const safe = applyRankSafetyGates(universe, { occupiedPools, occupiedMints, filteredOut, postStopFor });

  // 3) Admission (audit 01 §5 Q2/Q3/Q10, live since 2026-09-26): safety floors, the
  //    dump rule, sub-floor = scout, velocity gates for every pool, then ONE sort on the
  //    24h-equivalent fee rate. No intel bar, no GMGN/GeckoTerminal call, no lane waivers.
  //    The tx/min floor is judged on the token (txFloorScope): counted over the whole universe, before the
  //    safety gates, and kept for the deploy check.
  const tokenTx = tokenTxReadings(universe, s);
  noteTokenTx(tokenTx, s.timeframe);
  const ranked = admitByFeeRate(safe, { screening: s, limit: Math.min(admitCount, limit || admitCount), tokenTx });
  const byAddress = new Map(safe.map((p) => [p.pool ?? p.pool_address, p]));
  for (const r of ranked.rejected) {
    const cand = r.pool ? byAddress.get(r.pool) : null;
    if (cand) pushFilteredReason(filteredOut, cand, r.reason);
  }
  const admitted = [];
  const prepare = (sv) => {
    const p = sv.pool;
    p._feeRate24hEq = sv.feeRate === -Infinity ? null : sv.feeRate;
    if (sv.scout) {
      p._scoutTier = true;
      log("screening", `[SCOUT] admitting ${sv.name} as scout: TVL $${Math.round(sv.tvl)} < minTvl $${s.minTvl} — size capped at ${s.scoutSizeSol ?? 0.15} SOL by the executor`);
    }
    if (sv.degen) {
      p._degenLane = true;
      if (degenLogDue(sv.address)) log("screening", `[DEGEN_LANE] admitting ${sv.name}: TVL $${Math.round(sv.tvl)} in the degen band — size capped at ${degenLaneConfig(s).sharePct} % of pool TVL by the executor`);
    }
    if (sv.tokenTx) {
      p._tokenTx = sv.tokenTx;
      if (tokenTxLogDue(sv.address)) log("screening", `[POOL_FEE_PREF] ${sv.name}: the ${feeTierPct(p) ?? "?"} % pool passes on the token's ${sv.tokenTx.token.toFixed(2)} tx/min (its own ${sv.tokenTx.own.toFixed(2)})`);
    }
    scoreCandidate(p); // informational intel (signal snapshot, decision records) — not a gate
    if (p.top_performer || p._isTopPerformer) {
      _topPerformerHints.set(p.pool, { bins_below: 69, bins_above: 0, shape: "spot", at: Date.now() });
    }
    // Same-token pool choice (same-token-pool.js): what the other eligible pools of the token were.
    if (sv.alternates?.length) {
      const refused = (o) => deployRefusalOf(o.address);
      const dropped = sv.alternates.filter(refused).map((o) => ({ fee_pct: feeTierPct(o.pool), reason: `refused at deploy: ${refused(o)?.reason}` }));
      p._poolChoice = {
        ...(dropped.length ? { dropped } : {}),
        others: sv.alternates.filter((o) => !refused(o)).map((o) => ({ pool: o.address, fee_pct: feeTierPct(o.pool), tvl: o.tvl, degen_score: degenScore(o.pool, config.opportunity) })),
      };
    }
    return p;
  };
  for (const sv of ranked.admitted) admitted.push(prepare(sv));
  const survivors = ranked.survivors;
  for (const w of ranked.degenWouldAdmit || []) {
    if (degenLogDue(w.pool)) log("screening", `[DEGEN_LANE_SHADOW] would-admit ${w.name}: TVL $${Math.round(w.tvl)} in the degen band (degenLaneMode=shadow)`);
  }

  // Fee-efficiency + organic-momentum candidate-block annotations (advisory
  // lines the LLM sees).
  rankByFeeEfficiency(admitted);
  if (momentumCfg.enabled) annotateOrganicMomentum(admitted, momentumCfg);

  // PVP enrichment / optional hard filter.
  if (s.avoidPvpSymbols && admitted.length > 0) {
    await enrichPvpRisk(admitted);
    if (s.blockPvpSymbols) {
      const kept = admitted.filter((p) => {
        if (p.is_pvp) { pushFilteredReason(filteredOut, p, "PVP hard filter"); return false; }
        return true;
      });
      admitted.splice(0, admitted.length, ...kept);
    }
  }

  // Pool-specific gates (pump, re-entry). In enforce they can drop the chosen pool: the token then
  // goes to its next eligible pool (fee_pct only), which passes the same gates first.
  const beforeGates = [...admitted];
  await applyPoolGates(admitted, s, filteredOut);
  const replaced = await replaceDroppedPools({ admitted, beforeGates, ranked, prepare, gate: (l) => applyPoolGates(l, s, filteredOut), filteredOut });
  if (replaced.length) {
    if (momentumCfg.enabled) annotateOrganicMomentum(replaced, momentumCfg);
    rankByFeeEfficiency(admitted);
  }
  if (ranked.eligible) {
    const dropped = new Set(filteredOut.filter((f) => /^(pump gate|re-entry gate|PVP hard filter)/.test(f.reason)).map((f) => f.pool_address));
    noteEligiblePools(ranked.eligible.filter((p) => !dropped.has(p.pool)));
  }

  // Post-stop cooldown, shadow: the pool was admitted; say once (per pool, at most every
  // POST_STOP_SHADOW_LOG_MS — the opportunity poll re-runs admission every 45 s) that enforce
  // would have rejected it. Not shown to the LLM; the deploy itself is tagged by the executor.
  for (const p of admitted) {
    const v = p._postStopCooldown;
    if (!v?.wouldSkip) continue;
    const last = _postStopShadowLogged.get(p.pool) || 0;
    if (Date.now() - last < POST_STOP_SHADOW_LOG_MS) continue;
    _postStopShadowLogged.set(p.pool, Date.now());
    log("screening", `[POST_STOP_COOLDOWN_SHADOW] would-skip ${p.name}: ${v.family} close ${v.gapHours.toFixed(1)}h ago (postStopCooldownMode=shadow)`);
  }
  if (_postStopShadowLogged.size > 200) {
    for (const [k, ts] of _postStopShadowLogged) if (Date.now() - ts > POST_STOP_SHADOW_LOG_MS) _postStopShadowLogged.delete(k);
  }

  // Funnel telemetry (rank variant).
  const degenAdmitted = admitted.filter((p) => p._degenLane).length;
  try {
    log("screening",
      `funnel[rank]: universe=${universeCount} → safety=${safe.length}` +
      ` → gates=${survivors} → admitted=${admitted.length}${degenAdmitted ? ` (degen ${degenAdmitted})` : ""}`);
  } catch { /* telemetry only */ }

  // Rejected-candidate capture (unchanged store; must still run).
  try {
    captureScreeningSnapshots(admitted, filteredOut);
  } catch (err) {
    log("screening", `Rejected-candidate capture failed (non-fatal): ${err.message}`);
  }

  return {
    candidates: admitted,
    total_screened: universeCount,
    source: "meteora",
    filtered_examples: filteredOut.slice(0, 3),
    stage_counts: {
      source: "meteora",
      mode: "rank",
      universe: universeCount,
      safety: safe.length,
      gates: survivors,
      admitted: admitted.length,
      ...(degenAdmitted ? { admitted_degen: degenAdmitted } : {}),
    },
    all_filtered: filteredOut,
    ...(searchError ? { search_error: searchError } : {}), // these pools came from the other feeds only
  };
}

/**
 * Record compact snapshots of this cycle's rejected + accepted-but-not-
 * deployed candidates into the dedicated rejected-candidates store, for
 * offline replay ("would we have wanted this pool?"). Hard-capped and
 * try/catch-wrapped by the caller — never allowed to affect screening.
 *
 * Rejected entries only carry a resolvable pool_address once they've been
 * condensed (i.e. filtered inside this function, not the pre-condense
 * discovery.filtered_examples seed) — those are naturally skipped since
 * there's nothing to key the store on.
 *
 * @param {object[]} eligible - final candidate list returned to the LLM
 *   (accepted, not-yet-deployed)
 * @param {object[]} filteredOut - accumulated { name, reason, pool_address,
 *   _candidate } entries from this cycle's funnel
 */
function captureScreeningSnapshots(eligible, filteredOut) {
  // De-dupe rejected entries by pool address, keeping the LAST (furthest-
  // through-the-funnel) reason/candidate snapshot for each pool.
  const rejectedByPool = new Map();
  for (const entry of filteredOut) {
    if (!entry?.pool_address) continue; // pre-condense seed entries — no address, skip
    rejectedByPool.set(entry.pool_address, entry);
  }

  // Funnel order in filteredOut already means later entries got further
  // (survived more filters before failing); Map insertion-order iteration
  // preserves that, so slicing the tail favors "furthest through" when we
  // need to cap. Fall back to the first N if that distinction is moot.
  const rejectedEntries = [...rejectedByPool.values()];
  const cappedRejected = rejectedEntries.length > REJECTED_CAPTURE_MAX_POOLS_PER_CYCLE
    ? rejectedEntries.slice(-REJECTED_CAPTURE_MAX_POOLS_PER_CYCLE)
    : rejectedEntries;

  for (const entry of cappedRejected) {
    recordRejectedCandidate(entry.pool_address, {
      ...entry._candidate,
      name: entry.name,
      reason: entry.reason,
      accepted: false,
    });
  }

  // Accepted candidates that were returned to the LLM but not (yet)
  // deployed — cheaply distinguishable here since `eligible` at this point
  // IS exactly "returned to the LLM, not deployed" (deploy happens later,
  // in a separate tool call). Same per-cycle cap applies.
  const cappedAccepted = eligible.slice(0, REJECTED_CAPTURE_MAX_POOLS_PER_CYCLE);
  for (const p of cappedAccepted) {
    if (!p?.pool) continue;
    recordRejectedCandidate(p.pool, {
      ...p,
      name: p.name,
      accepted: true,
    });
  }
}

/**
 * Get full raw details for a specific pool.
 * Fetches top 50 pools from discovery API and finds the matching address.
 * Returns the full unfiltered API object (all fields, not condensed).
 */
export async function getPoolDetail({ pool_address, timeframe = "5m" }) {
  const pool = await fetchPoolDiscoveryDetail({ poolAddress: pool_address, timeframe });

  if (!pool) {
    const err = new Error(`Pool ${pool_address} not found`);
    err.code = POOL_NOT_FOUND_CODE;
    throw err;
  }

  return pool;
}

/**
 * The adoption enricher's pool-detail read (review S2, 2026-12-01). It runs fire-and-forget and
 * holds no busy flag, so it does not need a tight deadline — but a failed read left entry_tvl
 * null for the position's whole life (and with it the thin-pool hold limit and the adoption
 * warning). So: ADOPTION_DETAIL_TIMEOUT_MS (15 s) per attempt, up to ADOPTION_DETAIL_ATTEMPTS (3)
 * attempts ADOPTION_DETAIL_RETRY_DELAY_MS (5 s) apart, stopping at the first answer. An answer
 * with no row (null) is an answer — not retried. Never throws.
 * @returns {Promise<{ detail: object|null, ok: boolean, attempts: number, error: string|null }>}
 */
export async function fetchAdoptionPoolDetail({
  poolAddress, timeframe,
  attempts = ADOPTION_DETAIL_ATTEMPTS,
  delayMs = ADOPTION_DETAIL_RETRY_DELAY_MS,
  timeoutMs = ADOPTION_DETAIL_TIMEOUT_MS,
  fetchDetail = fetchPoolDiscoveryDetail,
  sleep = (ms) => new Promise((r) => { const t = setTimeout(r, ms); if (typeof t?.unref === "function") t.unref(); }),
} = {}) {
  let lastError = null;
  const n = Math.max(1, Math.floor(Number(attempts) || 1));
  for (let i = 1; i <= n; i++) {
    try {
      const detail = await fetchDetail({ poolAddress, timeframe, timeoutMs, label: "Pool detail (adoption)" });
      return { detail: detail ?? null, ok: true, attempts: i, error: null };
    } catch (e) {
      lastError = e?.message || String(e);
      if (i < n) {
        try { await sleep(delayMs); } catch { /* never throws */ }
      }
    }
  }
  return { detail: null, ok: false, attempts: n, error: lastError };
}

/**
 * Condense a pool object for LLM consumption.
 * Raw API returns ~100+ fields per pool. The LLM only needs ~20.
 */
export function condensePool(p) {
  const windowMinutes = TIMEFRAME_MINUTES[config.screening.timeframe] || 5;
  // A row kept on its 24h figures (no re-read) is divided as before.
  const tfMinutes = p._windowTimeframe ? windowMinutes : rateMinutes(windowMinutes, p.token_x?.created_at);
  const txPerMin = p.tx_per_min != null
    ? fix(p.tx_per_min, 2)
    : (p.swap_count != null && tfMinutes > 0 ? fix(p.swap_count / tfMinutes, 2) : null);
  const volTvl = p.volume_tvl_ratio != null
    ? fix(p.volume_tvl_ratio, 4)
    : (p.tvl > 0 && p.volume != null ? fix(p.volume / p.tvl, 4) : null);

  return {
    pool: p.pool_address,
    name: p.name,
    base: {
      symbol: p.token_x?.symbol,
      mint: p.token_x?.address,
      organic: Math.round(p.token_x?.organic_score || 0),
      warnings: p.token_x?.warnings?.length || 0,
    },
    quote: {
      symbol: p.token_y?.symbol,
      mint: p.token_y?.address,
    },
    pool_type: p.pool_type,
    bin_step: (proRow(p) ? rowBinStep(p) : p.dlmm_params?.bin_step) || null,
    ...(proRow(p) ? proRowFields(p) : {}), // DLMM Pro only: venue, price_step_pct, pro_params …
    fee_pct: p.fee_pct,
    dynamic_fee_pct: p.dynamic_fee_pct != null ? fix(p.dynamic_fee_pct, 4) : null,
    // Plan #12: surfaced by the steady-pool (24h) envelope pass, not the 1h burst envelope.
    steady_envelope: !!p._steadyEnvelope,
    top_performer: !!p._isTopPerformer,
    // Top Performers lists that named the pool (absent on none, and while only the 24h list is read).
    ...(p._topLists?.length ? { top_lists: [...p._topLists] } : {}),
    // What the windowed figures cover: 24h (or 2h) on a Top-Performer row that could not be read again at
    // the screening timeframe. Label only: no gate reads it.
    metrics_window: p._windowTimeframe ?? config.screening.timeframe,
    // Present only for a token younger than the window: the minutes its rates are measured over.
    ...(tfMinutes < windowMinutes ? { rate_minutes: fix(tfMinutes, 1) } : {}),
    fee_active_tvl_ratio_24h: p.fee_active_tvl_ratio_24h != null ? fix(p.fee_active_tvl_ratio_24h, 4) : null,
    // 24h fee/TVL under the name the `flow:` candidate line reads (audit 01 §2 — the line
    // previously read a field nothing produced). Only steady-envelope extras carry it.
    fee_tvl_24h: p.fee_active_tvl_ratio_24h != null ? fix(p.fee_active_tvl_ratio_24h, 4) : null,

    // Core metrics (the numbers that matter)
    tvl: round(p.tvl),
    active_tvl: round(p.active_tvl),
    fee_window: round(p.fee),
    volume_window: round(p.volume),
    fee_active_tvl_ratio: p.fee_active_tvl_ratio != null ? fix(p.fee_active_tvl_ratio, 4) : null,
    volatility: fix(p.volatility, 4),
    volatility_timeframe: p.volatility_timeframe || getVolatilityTimeframe(config.screening.timeframe),

    // Per-timeframe breakdown (populated when sourceTimeframe !== volatilityTimeframe)
    ...(p.volatility_timeframe && p.volatility_timeframe !== config.screening.timeframe ? {
      [`volume_${config.screening.timeframe}`]: round(p[`volume_${config.screening.timeframe}`] ?? null),
      [`volume_${p.volatility_timeframe}`]: round(p[`volume_${p.volatility_timeframe}`] ?? null),
      [`volatility_${config.screening.timeframe}`]: fix(p[`volatility_${config.screening.timeframe}`] ?? null, 4),
      [`volatility_${p.volatility_timeframe}`]: fix(p[`volatility_${p.volatility_timeframe}`] ?? null, 4),
    } : {}),


    // Raw safety flags (the envelope fetches already filter these server-side; the
    // Top-Performer feed does not, so the proposed admission checks them client-side).
    critical_warnings: p.base_token_has_critical_warnings === true || p.quote_token_has_critical_warnings === true ? true
      : (p.base_token_has_critical_warnings === false ? false : null),
    single_ownership: p.base_token_has_high_single_ownership === true ? true
      : (p.base_token_has_high_single_ownership === false ? false : null),

    // Token health
    holders: p.base_token_holders,
    mcap: round(p.token_x?.market_cap),
    organic_score: Math.round(p.token_x?.organic_score || 0),
    token_age_hours: p.token_x?.created_at
      ? Math.floor((Date.now() - p.token_x.created_at) / 3_600_000)
      : null,
    dev: p.token_x?.dev || null,
    launchpad: getPoolLaunchpad(p),

    // Position health
    active_positions: p.active_positions,
    active_pct: fix(p.active_positions_pct, 1),
    open_positions: p.open_positions,
    total_lps: p.total_lps || 0,

    // Price action
    price: p.pool_price,
    price_change_pct: fix(p.pool_price_change_pct, 1),
    price_trend: p.price_trend,
    min_price: p.min_price,
    max_price: p.max_price,

    // Activity trends
    volume_change_pct: fix(p.volume_change_pct, 1),
    fee_change_pct: fix(p.fee_change_pct, 1),
    swap_count: p.swap_count,
    tx_per_min: txPerMin,
    unique_traders: p.unique_traders,
    // Organic-momentum trends (crowd growing vs leaving) — used by organic-momentum.js
    unique_traders_change_pct: fix(p.unique_traders_change_pct, 1),
    swap_count_change_pct: fix(p.swap_count_change_pct, 1),
    base_token_holders_change_pct: fix(p.base_token_holders_change_pct, 1),
    fee_active_tvl_ratio_change_pct: fix(p.fee_active_tvl_ratio_change_pct, 1),
    net_deposits_change_pct: fix(p.net_deposits_change_pct, 1),

    // Liquidity-relative + LP-activity metrics (Degen Score inputs)
    volume_tvl_ratio: volTvl,
    volume_active_tvl_ratio: p.volume_active_tvl_ratio != null ? fix(p.volume_active_tvl_ratio, 4) : null,
    unique_lps: p.unique_lps,
    unique_lps_change_pct: fix(p.unique_lps_change_pct, 1),
    positions_created: p.positions_created,
  };
}

function round(n) {
  return n != null ? Math.round(n) : null;
}

function fix(n, decimals) {
  const value = numeric(n);
  return value != null ? Number(value.toFixed(decimals)) : null;
}

function pushFilteredReason(list, pool, reason) {
  if (!list || !pool) return;
  list.push({
    name: pool.name || `${pool.base?.symbol || "?"}-${pool.quote?.symbol || "?"}`,
    reason,
    // Kept only for same-cycle rejected-candidate capture (see end of
    // getTopCandidates); pool_address is undefined for pre-condense
    // (discovery.filtered_examples) entries, which is fine — those are
    // skipped by the capture step since there's no address to key on.
    pool_address: pool.pool || pool.pool_address || null,
    _candidate: pool,
  });
}

// ── Proposed admission (audit 01 §5 Q2 / Q3 / Q10) — pure, shadow-first ──────
// Safety floors stay hard gates; quality is ONE sort on the 24h-equivalent fee rate
// (max of the windowed fee/TVL scaled to a day and the pool's own 24h figure — the
// same number the log-mode Yield score uses); intel is not an admission bar; a pool
// under minTvl is admitted at scout size (or rejected when the scout tier is off);
// no steady-lane velocity waivers; the dump guard is the rule it already is under the
// GMGN ban: window move ≤ −20 % rejects unless the pool is a Top Performer.
export function feeRate24hEq(p, tfMinutes) {
  const toDay = 1440 / (Number(tfMinutes) > 0 ? Number(tfMinutes) : 60);
  const windowed = numeric(p.fee_active_tvl_ratio);
  const daily = numeric(p.fee_active_tvl_ratio_24h);
  const candidates = [];
  if (windowed != null) candidates.push(windowed * toDay);
  if (daily != null) candidates.push(daily);
  return candidates.length ? Math.max(...candidates) : null;
}

// Order of the pools that passed every gate: full size, degen lane, scouts; then fee rate.
const survivorTier = (x) => (x.scout ? 2 : x.degen ? 1 : 0);
const compareSurvivors = (a, b) => survivorTier(a) - survivorTier(b) || b.feeRate - a.feeRate;

/** One pool per base token, the first in the order above (sameTokenPoolPreference=fee_rate). */
function onePoolPerToken(survivors, rejected) {
  const seenMint = new Set();
  const ranked = [];
  for (const sv of survivors) {
    const mint = sv.pool.base?.mint || null;
    if (mint && seenMint.has(mint)) { rejected.push({ name: sv.name, pool: sv.address, reason: `same base token as a better-ranked pool` }); continue; }
    if (mint) seenMint.add(mint);
    ranked.push(sv);
  }
  return ranked;
}

/**
 * One pool per base token (by mint), the one with the highest base fee tier whatever its lane;
 * equal tiers keep the order above. The tokens are then ordered by their chosen pool. The chosen
 * entry carries the token's other pools, best first, as `alternates` (absent when it had none).
 */
function onePoolPerTokenByFeeTier(survivors, rejected = []) {
  const groups = new Map();
  for (const sv of survivors) {
    const key = sv.pool.base?.mint || sv; // no mint: never grouped
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(sv);
  }
  const ranked = [];
  for (const group of groups.values()) {
    const [chosen, ...alternates] = byFeeTier(group);
    ranked.push(alternates.length ? { ...chosen, alternates } : chosen);
    const top = feeTierPct(chosen.pool);
    for (const o of alternates) {
      const own = feeTierPct(o.pool);
      rejected.push({ name: o.name, pool: o.address, reason: deployRefusalOf(o.address) ? "same base token as another pool, and refused at deploy in the last 30 min" : top === own ? "same base token as a better-ranked pool" : `same base token as a higher-fee pool (${top} % over ${own ?? "?"} %)` });
    }
  }
  return ranked.sort(compareSurvivors);
}

/** A row's swaps per minute, or null. */
function rowTxPerMin(p, tfMinutes) {
  if (p.tx_per_min != null) return numeric(p.tx_per_min);
  const swaps = numeric(p.swap_count);
  return swaps != null && tfMinutes > 0 ? swaps / (p.rate_minutes ?? tfMinutes) : null;
}
// A Top-Performer row kept on its 24h figures says nothing about the screening window.
const overScreeningWindow = (p, cfg) => p.metrics_window == null || cfg.timeframe == null || p.metrics_window === cfg.timeframe;

/**
 * tx/min per token (base mint) and pool, for the floor in scope "token"; null in scope "pool". Counted: every
 * SOL-quoted row with a reading over the screening window, also a pool no deploy may go into (cooldown,
 * held, post-stop, TVL cap, drain, bin step …): its swaps are real trades of the same token. Not counted: a
 * pool under the TVL rug floor, where dust-sized bot swaps would switch the floor off without a market to
 * exit through.
 */
export function tokenTxReadings(rows, screening = config.screening) {
  if (txFloorScope(screening) !== "token") return null;
  const tfMinutes = TIMEFRAME_MINUTES[screening.timeframe] || 5;
  return collectTokenTx(rows, (p) => (quoteTokenRejectReason(p) || !overScreeningWindow(p, screening) || !((numeric(p.tvl ?? p.active_tvl) ?? 0) >= RANK_ENVELOPE.minTvl)
    ? null
    : { mint: p.base?.mint, pool: p.pool ?? p.pool_address, tx: rowTxPerMin(p, tfMinutes) }));
}

//
// Degen lane (tvl-lane.js, 2026-12-27): a pool with TVL in [degenMinTvlUsd, minTvl) is, in enforce,
// admitted as a degen candidate (survivor `degen: true`, ranked after the normal pools and before
// scouts, every other gate unchanged). In shadow it is treated as before and the pools enforce
// would have admitted into the free slots are listed in `degenWouldAdmit` (absent when none).
//
// tokenTx: tokenTxReadings of the whole universe (default: of `pools`). A survivor that is under the
// tx/min floor alone and passed on its token's trades carries `tokenTx` { own, token, pools, min }.
export function admitByFeeRate(pools, { screening: s, limit, tokenTx = tokenTxReadings(pools, s || config.screening) } = {}) {
  const cfg = s || config.screening;
  const tfMinutes = TIMEFRAME_MINUTES[cfg.timeframe] || 5;
  const minTvl = Number(cfg.minTvl ?? 0);
  const minBinStep = Number(cfg.minBinStep ?? 0), maxBinStep = Number(cfg.maxBinStep ?? Infinity);
  const minVolTvl = Number(cfg.minVolumeTvlRatio ?? 0);
  const effectiveMinTx = getMinTxPerMinForTimeframe(cfg.timeframe, cfg.minTxPerMin);
  const degenCfg = degenLaneConfig(cfg);
  const rejected = [];
  const survivors = [];
  const degenShadow = [];
  for (const p of pools || []) {
    const name = p.name || String(p.pool || "").slice(0, 8);
    const reject = (reason) => rejected.push({ name, pool: p.pool ?? p.pool_address ?? null, reason });
    const holders = numeric(p.holders);
    const mcap = numeric(p.mcap);
    const binStep = numeric(p.bin_step);
    const tvl = numeric(p.tvl ?? p.active_tvl) ?? 0;
    // SOL-quote rule (2026-10-11): also enforced in applyRankSafetyGates; kept here so the
    // pure admission cannot admit a non-SOL-quoted pool whatever feeds it.
    const quoteReject = quoteTokenRejectReason(p);
    if (quoteReject) { reject(quoteReject); continue; }
    // The envelope fetches apply RANK_ENVELOPE.minTvl (10k) server-side; the Top-Performer
    // feed does not — first shadow line admitted $480 and $3.5k pools as "scouts" with
    // fee rates in the tens of thousands of %/day. Rug floor, client-side, for every row.
    if (tvl < RANK_ENVELOPE.minTvl) { reject(`TVL $${Math.round(tvl)} below the ${RANK_ENVELOPE.minTvl} rug floor`); continue; }
    if (p.critical_warnings === true) { reject("critical token warnings"); continue; }
    if (p.single_ownership === true) { reject("high single ownership"); continue; }
    if (holders != null && holders < RANK_ENVELOPE.minHolders) { reject(`holders ${holders} < ${RANK_ENVELOPE.minHolders}`); continue; }
    if (mcap != null && (mcap < RANK_ENVELOPE.minMcap || mcap > RANK_ENVELOPE.maxMcap)) { reject(`mcap $${Math.round(mcap)} outside ${RANK_ENVELOPE.minMcap}–${RANK_ENVELOPE.maxMcap}`); continue; }
    const proReject = proRow(p) ? proPoolReject(p) : null; // a Pro pool has no bin step: its own rules instead
    if (proReject) { reject(proReject); continue; }
    if (!proRow(p) && binStep != null && (binStep < minBinStep || binStep > maxBinStep)) { reject(`bin step ${binStep} outside ${minBinStep}–${maxBinStep}`); continue; }
    const isTop = !!(p.top_performer || p._isTopPerformer);
    const change = numeric(p.price_change_pct);
    if (change != null && change <= -20 && !isTop) { reject(`window dump ${change.toFixed(1)}% ≤ −20%`); continue; }
    let viaToken = null;
    const velocityReject = () => {
      const volTvl = numeric(p.volume_tvl_ratio) ?? (tvl > 0 && p.volume_window != null ? numeric(p.volume_window) / tvl : null);
      if (minVolTvl > 0 && (volTvl == null || volTvl < minVolTvl)) return `volume/TVL ${volTvl != null ? volTvl.toFixed(4) : "unknown"} < ${minVolTvl}`;
      const txPerMin = rowTxPerMin(p, tfMinutes);
      if (effectiveMinTx > 0 && (txPerMin == null || txPerMin < effectiveMinTx)) {
        const t = tokenTx && overScreeningWindow(p, cfg) ? tokenTxOf(tokenTx, { mint: p.base?.mint, pool: p.pool ?? p.pool_address, own: txPerMin }) : null;
        if (passesOnToken(t, effectiveMinTx)) { viaToken = { ...t, min: effectiveMinTx }; return null; }
        if (t?.token >= effectiveMinTx) return `${tokenTxText(t.own, t.token)}: under the ${MIN_OWN_TX_PER_MIN} a pool needs itself`;
        if (t) return `${tokenTxText(t.own, t.token)} < ${effectiveMinTx}`;
        return `tx/min ${txPerMin != null ? txPerMin.toFixed(2) : "unknown"} < ${effectiveMinTx}`;
      }
      return null;
    };
    const survivor = () => ({ pool: p, name, address: p.pool ?? p.pool_address ?? null, feeRate: feeRate24hEq(p, p.rate_minutes ?? tfMinutes) ?? -Infinity, scout: false, tvl });
    let scout = false;
    let degen = false;
    if (Number.isFinite(minTvl) && minTvl > 0 && tvl > 0 && tvl < minTvl) {
      const inBand = degenCfg.mode !== "off" && tvlLaneOf(tvl, cfg) === "degen";
      degen = inBand && degenCfg.mode === "enforce";
      if (inBand && !degen && velocityReject() == null) degenShadow.push(survivor());
      if (!degen) {
        if (!cfg.scoutTierEnabled) { reject(`TVL $${Math.round(tvl)} below minTvl $${minTvl}`); continue; }
        scout = true;
      }
    }
    const slow = velocityReject();
    if (slow) { reject(slow); continue; }
    survivors.push({ ...survivor(), scout, ...(degen ? { degen: true } : {}), ...(viaToken ? { tokenTx: viaToken } : {}) });
  }
  // Full-size candidates first, then degen-lane pools, then scouts; each group by fee rate
  // (desc). One pool per base token (the executor refuses a second position on the same base
  // mint anyway): which one is sameTokenPoolPreference (same-token-pool.js).
  survivors.sort(compareSurvivors);
  const preferFeeTier = sameTokenPreference(cfg) === "fee_pct";
  const ranked = preferFeeTier ? onePoolPerTokenByFeeTier(survivors, rejected) : onePoolPerToken(survivors, rejected);
  const n = Math.max(1, Number(limit ?? cfg.rankAdmitCount ?? 5));
  const admitted = ranked.slice(0, n);
  for (const sv of ranked.slice(n)) rejected.push({ name: sv.name, pool: sv.address, reason: `ranked #${ranked.indexOf(sv) + 1} by fee rate (${sv.feeRate === -Infinity ? "?" : sv.feeRate.toFixed(2)}%/d), top ${n} admitted` });
  // Shadow: what enforce would have put into the slots the normal pools leave free.
  const degenWouldAdmit = [];
  if (degenShadow.length && preferFeeTier) {
    // The same selection with the band's pools in: a token's higher-fee band pool would replace
    // its normal one, and the lane would follow.
    const inBand = new Set(degenShadow.map((sv) => sv.pool));
    const all = [...survivors.filter((sv) => !inBand.has(sv.pool)), ...degenShadow.map((sv) => ({ ...sv, degen: true }))].sort(compareSurvivors);
    for (const sv of onePoolPerTokenByFeeTier(all).slice(0, n)) {
      if (sv.degen) degenWouldAdmit.push({ name: sv.name, pool: sv.address, tvl: sv.tvl });
    }
  } else if (degenShadow.length) {
    const normal = admitted.filter((sv) => !sv.scout);
    const taken = new Set(ranked.filter((sv) => !sv.scout).map((sv) => sv.pool.base?.mint).filter(Boolean));
    for (const sv of degenShadow.sort((a, b) => b.feeRate - a.feeRate)) {
      if (normal.length + degenWouldAdmit.length >= n) break;
      const mint = sv.pool.base?.mint || null;
      if (mint && taken.has(mint)) continue;
      if (mint) taken.add(mint);
      degenWouldAdmit.push({ name: sv.name, pool: sv.address, tvl: sv.tvl });
    }
  }
  return {
    admitted, rejected, survivors: ranked.length,
    ...(degenWouldAdmit.length ? { degenWouldAdmit } : {}),
    ...(preferFeeTier ? { eligible: survivors.map((sv) => sv.pool) } : {}),
  };
}


