/**
 * tools/study.js — study_top_lpers / get_top_lpers, and the screener's `top_lpers:` line through
 * lper-signal.js. Read-only, advisory.
 *
 * Sources, in this order (2026-12-29):
 *   1. LPAgent directly, only when LPAGENT_API_KEY is set (needs a Premium or Enterprise key);
 *      ranges come from our own chain scan, because that endpoint has none.
 *   2. Our own key-free study (lp-study-chain.js): the pool's open positions from chain, and the
 *      results of the largest owners from Meteora's public API.
 *   3. The Agent Meridian relay, last: it has answered HTTP 500 since about 2026-12-20 (its own
 *      LPAgent credential is refused) and is used again if it recovers.
 *
 * Bounds: 8 s for the whole study, 2 studies at a time, one program-accounts call, ≤ 11 Meteora
 * requests. A failed source pauses for a while (not retried for every pool) and is logged once per
 * cause per 10 min. A finished study is kept 30 min (5 min when part of it is missing).
 * studyTopLPers never throws: a total failure is an answer with `error` and `sources_tried`.
 * A figure that was not measured is null, never 0.
 */
import { config } from "../config.js";
import { fetchWithDeadline } from "../http-deadline.js";
import { log } from "../logger.js";
import { proDeploys } from "../venues/dlmm-pro/screen.js";
import { isProPool } from "../venues/dlmm-pro/venue.js";
import {
  StudySourceError, toSourceError, scanPoolPositions, readRanges, runChainStudy, renderChainStudy,
  num, roundOrNull, avgOrNull, isAddress, rangeStyle, countValues, requestTime, MAX_OWNERS,
} from "../lp-study-chain.js";

export const STUDY_BUDGET_MS = 8000;
const RELAY_RESERVE_MS = 1500;     // kept back for the relay while our own study runs
const RELAY_TIMEOUT_MS = 2500;
const LPAGENT_TIMEOUT_MS = 2500;
const MAX_CONCURRENT = 2;
export const MIN_RUN_MS = 2500;       // a study is not started with less time than this
const TTL_MS = 30 * 60_000;
export const DEGRADED_TTL_MS = 5 * 60_000;
const LOG_INTERVAL_MS = 10 * 60_000;
const MAX_CACHE = 200;

const AGENT_MERIDIAN_API = config.api.url;
const AGENT_MERIDIAN_PUBLIC_KEY =
  config.api.publicApiKey || process.env.PUBLIC_API_KEY || "bWVyaWRpYW4taXMtdGhlLWJlc3QtYWdlbnRz";
const LPAGENT_API = "https://api.lpagent.io/open-api/v1";

const _cache = new Map();   // pool → { at, ttl, render }
const _running = new Map(); // pool → promise
const _pauses = new Map();  // source (or "chain scan:<pool>") → { until, error }
const _logged = new Map();  // cause → time
let _lastRun = null;          // the newest finished study: { at, ok, degraded, why }
let _chainTimeouts = 0;
let _active = 0;
const _waiting = [];

export function resetStudyForTests() {
  _cache.clear(); _running.clear(); _pauses.clear(); _logged.clear(); _chainTimeouts = 0; _lastRun = null;
}

/** How the last study of this process went (env-snapshot.js). No request. */
export function lpStudyState() {
  if (!_lastRun) return { state: "unknown", why: "not asked since the start" };
  return { state: !_lastRun.ok ? "down" : _lastRun.degraded ? "degraded" : "ok", why: _lastRun.why, at: _lastRun.at };
}

/** The operator's own key, or null; the example file's placeholder is not a key. */
export function lpAgentKey() {
  const key = String(process.env.LPAGENT_API_KEY || "").trim();
  return !key || /^your_/i.test(key) ? null : key;
}

function pauseMs(e) {
  if (e.status === 401 || e.status === 403) return 30 * 60_000;
  if (e.source === "chain scan") return 2 * 60_000;
  return e.source === "Meteora PnL" ? 5 * 60_000 : 10 * 60_000;
}

function noteFailure(e, pool) {
  if (e.budget) return; // our own time ran out: no pause, nothing to log about the source
  let key = e.source;
  if (e.source === "chain scan") {
    // A very large pool can time out by itself; two in a row are the source's problem.
    _chainTimeouts = e.timeout ? _chainTimeouts + 1 : 0;
    if (e.timeout && _chainTimeouts < 2) key = `${e.source}:${pool}`;
  }
  // One owner's odd answer is not an outage: Meteora pauses on a refusal, a timeout or a 5xx only.
  if (e.source !== "Meteora PnL" || e.status === 429 || e.status >= 500 || e.timeout) {
    if (_pauses.size > MAX_CACHE) _pauses.clear();
    _pauses.set(key, { until: Date.now() + (key === e.source ? pauseMs(e) : LOG_INTERVAL_MS), error: e });
  }
  const cause = `${e.source}: ${e.why}`;
  if (Date.now() - (_logged.get(cause) ?? -Infinity) < LOG_INTERVAL_MS) return;
  if (_logged.size > 50) _logged.clear();
  _logged.set(cause, Date.now());
  log("lp_study", `${cause} (pool ${pool.slice(0, 8)}; logged at most every 10 min per cause)`);
}

/** The pause in force for a source, as an error that says so; else null. */
function paused(source, pool) {
  const p = [_pauses.get(source), _pauses.get(`${source}:${pool}`)].find((x) => x && x.until > Date.now());
  if (!p) return null;
  const min = Math.max(1, Math.ceil((p.until - Date.now()) / 60_000));
  const e = new StudySourceError(source, `${p.error.why} (failed earlier, next try in ${min} min)`, { status: p.error.status });
  e.paused = true;
  return e;
}

async function takeSlot(remaining) {
  if (_active < MAX_CONCURRENT) { _active++; return true; }
  return new Promise((resolve) => {
    const entry = { resolve };
    entry.timer = setTimeout(() => { _waiting.splice(_waiting.indexOf(entry), 1); resolve(false); }, Math.max(1, remaining() - MIN_RUN_MS));
    _waiting.push(entry);
  });
}
function releaseSlot() {
  const next = _waiting.shift();
  if (next) { clearTimeout(next.timer); next.resolve(true); } else _active--;
}

/** Test seam: the bot's own wallet address, or null when no key is configured. */
let _ownWalletForTests;
export function setOwnWalletForTests(v) { _ownWalletForTests = v; }
async function ownWalletAddress() {
  if (_ownWalletForTests !== undefined) return _ownWalletForTests;
  try { return (await import("./wallet.js")).getWalletAddress(); } catch { return null; }
}

/** `budgetMs` (second argument, never a tool argument): the screener's share of its cycle budget. */
export async function studyTopLPers({ pool_address, limit = 4 } = {}, { budgetMs = STUDY_BUDGET_MS } = {}) {
  const pool = String(pool_address ?? "").trim();
  if (!isAddress(pool)) return { pool: pool || null, error: "LP study: pool_address is missing or not a valid address.", patterns: {}, lpers: [] };
  if (proDeploys(config.management) && isProPool(pool)) return { pool, error: "The top-LPer study is not available for DLMM Pro pools.", patterns: {}, lpers: [] };
  const n = Math.min(MAX_OWNERS, Math.max(1, Math.floor(num(limit) ?? 4)));
  const hit = _cache.get(pool);
  if (hit && Date.now() - hit.at < hit.ttl) return { ...hit.render(n), age_min: Math.round((Date.now() - hit.at) / 60_000) };
  let run = _running.get(pool);
  if (!run) {
    run = study(pool, Math.min(STUDY_BUDGET_MS, budgetMs)).finally(() => _running.delete(pool));
    _running.set(pool, run);
  }
  return (await run)(n);
}

/** → render(limit). Never rejects. */
async function study(pool, budget) {
  const startedAt = Date.now();
  const until = (reserve = 0) => () => budget - reserve - (Date.now() - startedAt);
  const cost = { rpc_requests: 0, rpc_bytes: 0, meteora_requests: 0, elapsed_ms: 0 };
  const failures = [];
  const fail = (e) => { failures.push(e); if (!e.paused) noteFailure(e, pool); };
  const finish = (render, degraded) => {
    cost.elapsed_ms = Date.now() - startedAt;
    _lastRun = { at: Date.now(), ok: true, degraded, why: degraded && failures.length ? `${failures.at(-1).source}: ${failures.at(-1).why}` : null };
    const full = (limit) => ({
      ...render(limit),
      ...(degraded ? { degraded: true } : {}),
      sources_failed: failures.map((e) => ({ source: e.source, why: e.why })),
      study_cost: { ...cost },
    });
    if (_cache.size >= MAX_CACHE) _cache.delete(_cache.keys().next().value);
    _cache.set(pool, { at: Date.now(), ttl: degraded ? DEGRADED_TTL_MS : TTL_MS, render: full });
    return full;
  };

  if (!(await takeSlot(until()))) {
    return () => ({ pool, error: "LP study not done: other studies used up its time. Try again.", out_of_time: true, patterns: {}, lpers: [] });
  }
  try {
    const ownWallet = await ownWalletAddress();
    const ownNote = ownWallet ? null : "the bot's own wallet is not configured here, so it could not be left out";
    const withOwnNote = (r) => ({ ...r, own_wallet_excluded: !!ownWallet, missing: [...(r.missing || []), ...(ownNote ? [ownNote] : [])] });
    const remaining = until(RELAY_RESERVE_MS);

    // The scan starts at once: source 2 needs it, and source 1 takes its ranges from it.
    const chainPause = paused("chain scan", pool);
    const scan = chainPause ? Promise.reject(chainPause) : scanPoolPositions(pool, { ownWallet, remaining, cost });
    scan.catch(() => {});

    const key = lpAgentKey();
    if (key) {
      const pause = paused("LPAgent", pool);
      let cut = false;
      try {
        if (pause) throw pause;
        const time = requestTime("LPAgent", LPAGENT_TIMEOUT_MS, remaining);
        cut = time.cut;
        const rows = await fetchLpAgent(pool, key, { ownWallet, timeoutMs: time.timeoutMs });
        if (rows.length) {
          const ranges = await rangesOf(rows, scan, { remaining, cost });
          return finish((limit) => withOwnNote(renderLpAgent(pool, rows, ranges, limit)), !!(ranges.error || ranges.incomplete));
        }
        failures.push(new StudySourceError("LPAgent", "no LP listed for this pool"));
      } catch (e) { fail(toSourceError("LPAgent", e, cut)); }
    }

    try {
      const a = await runChainStudy(pool, { ownWallet, remaining, cost, scan, skipMeteora: paused("Meteora PnL", pool) });
      _chainTimeouts = 0;
      if (a.meteora_error) fail(a.meteora_error);
      if (a.range_error) fail(a.range_error);
      return finish((limit) => withOwnNote(renderChainStudy(a, limit)), !!(a.meteora_error || a.range_error || a.capped));
    } catch (e) { fail(toSourceError("chain scan", e)); }

    const relayPause = paused("Agent Meridian relay", pool);
    let relayCut = false;
    try {
      if (relayPause) throw relayPause;
      const time = requestTime("Agent Meridian relay", RELAY_TIMEOUT_MS, until());
      relayCut = time.cut;
      const data = await fetchRelay(pool, { timeoutMs: time.timeoutMs });
      return finish((limit) => withOwnNote(renderRelay(pool, data, ownWallet, limit)), false);
    } catch (e) { fail(toSourceError("Agent Meridian relay", e, relayCut)); }

    if (!key) failures.unshift(new StudySourceError("LPAgent", "not asked: LPAGENT_API_KEY is not set"));
    cost.elapsed_ms = Date.now() - startedAt;
    const tried = failures.map((e) => ({ source: e.source, why: e.why }));
    const cause = failures.find((e) => e.source === "chain scan") ?? failures.at(-1);
    if (!failures.some((e) => e.budget)) _lastRun = { at: Date.now(), ok: false, degraded: true, why: `${cause.source}: ${cause.why}` };
    return () => ({
      pool,
      error: `LP study failed, there is no data on this pool's LPs: ${tried.map((t) => `${t.source}: ${t.why}`).join("; ")}. Do not guess what top LPs do here.`,
      ...(failures.some((e) => e.budget) ? { out_of_time: true } : {}),
      sources_tried: tried, study_cost: { ...cost }, patterns: {}, lpers: [],
    });
  } finally { releaseSlot(); }
}

// ─── Source 1: LPAgent ───────────────────────────────────────────────────────
// GET /pools/{poolId}/top-lpers (docs.lpagent.io, openapi.json read 2026-12-29): field names are
// documented, the unit of win_rate / roi / fee_percent (fraction or percent) is not. Those three are
// therefore computed here from the documented counts and amounts instead of being read.

async function fetchLpAgent(pool, key, { ownWallet, timeoutMs }) {
  const source = "LPAgent";
  const res = await fetchWithDeadline(
    `${LPAGENT_API}/pools/${encodeURIComponent(pool)}/top-lpers?chain=SOL&platform=meteora&order_by=total_pnl_native&sort_order=desc&page=1&limit=${MAX_OWNERS + 1}`,
    { headers: { "x-api-key": key } }, { timeoutMs, label: "LP study LPAgent" },
  );
  if (!res.ok) {
    const why = res.status === 401 ? "HTTP 401 (key refused, or not a Premium / Enterprise key)" : `HTTP ${res.status}`;
    throw new StudySourceError(source, why, { status: res.status });
  }
  const body = await res.json();
  if (!Array.isArray(body?.data)) throw new StudySourceError(source, "unreadable answer");
  const rows = body.data.filter((row) => isAddress(row?.owner) && row.owner !== ownWallet);
  if (body.data.length && !rows.length && body.data.some((row) => row?.owner !== ownWallet)) throw new StudySourceError(source, "unreadable answer");
  return rows.slice(0, MAX_OWNERS);
}

async function rangesOf(rows, scan, ctx) {
  try {
    const { positions, capped } = await scan;
    const wanted = new Set(rows.map((row) => row.owner));
    const mine = positions.filter((p) => wanted.has(p.owner)).slice(0, 100);
    const error = await readRanges(mine, ctx);
    return { byOwner: Map.groupBy(mine.filter((p) => p.lower != null && p.liquidity_raw > 0), (p) => p.owner), error, incomplete: capped };
  } catch (e) { return { byOwner: new Map(), error: toSourceError("chain scan", e) }; }
}

function renderLpAgent(pool, rows, ranges, limit) {
  const part = (a, b) => { const x = num(a); const y = num(b); return x != null && y > 0 ? x / y : null; };
  const list = rows.slice(0, limit).map((row) => {
    const open = ranges.byOwner.get(row.owner) || [];
    const widths = open.map((p) => p.upper - p.lower + 1);
    const style = Object.keys(countValues(widths.map(rangeStyle)))[0] ?? null;
    return {
      pnl: num(row.total_pnl_native) ?? num(row.total_pnl),
      roi: part(row.total_pnl_native, row.total_inflow_native) ?? part(row.total_pnl, row.total_inflow),
      lper: {
        owner: row.owner, owner_short: `${row.owner.slice(0, 8)}...`,
        signal_tags: style ? [`range:${style}`] : [],
        summary: {
          total_positions: num(row.total_lp),
          open_positions: ranges.error ? null : open.length,
          avg_hold_hours: roundOrNull(row.avg_age_hour),
          avg_open_pnl_pct: null,
          avg_fee_per_tvl_24h_pct: null,
          total_pnl_usd: roundOrNull(row.total_pnl),
          total_pnl_sol: roundOrNull(row.total_pnl_native, 4),
          total_inflow_usd: roundOrNull(row.total_inflow),
          total_balance_usd: null,
          avg_range_width_pct: null,
          avg_range_width_bins: roundOrNull(avgOrNull(widths), 0),
          avg_distance_to_active_pct: null,
          win_rate: roundOrNull(part(row.win_lp_native, row.total_lp) ?? part(row.win_lp, row.total_lp)),
          roi: roundOrNull(part(row.total_pnl_native, row.total_inflow_native) ?? part(row.total_pnl, row.total_inflow), 4),
          fee_pct_of_capital: roundOrNull((part(row.total_fee_native, row.total_inflow_native) ?? part(row.total_fee, row.total_inflow) ?? NaN) * 100),
          preferred_strategy: "unknown",
          preferred_range_style: style || "unknown",
        },
        positions: open.slice(0, 5).map((p) => ({
          pool, pair: null, status: "open", hold_hours: null, pnl_usd: null, pnl_pct: null, fee_usd: null, in_range_pct: null,
          strategy: null, closed_reason: null, balance_usd: null, fee_per_tvl_24h_pct: null,
          range_width_pct: p.upper - p.lower + 1, distance_to_active_pct: null, lower_bin_id: p.lower, upper_bin_id: p.upper,
        })),
      },
    };
  });
  const lpers = list.map((x) => x.lper);
  const holds = lpers.map((l) => l.summary.avg_hold_hours).filter((h) => h != null);
  const definition = "highest total PnL in SOL in this pool over all of a wallet's positions here, as LPAgent counts it";
  return {
    pool, pool_name: null, source: "lpagent", definition,
    sample: { owners_listed: rows.length, shown: lpers.length },
    missing: [
      "PnL of open positions alone, liquidity shape and pool-wide counts are not in this source",
      ranges.error ? `ranges not read (${ranges.error.why})` : "ranges are those of positions open now; a wallet with none has no range here",
      ...(ranges.incomplete ? ["the position list is not confirmed complete, so ranges can be missing"] : []),
    ],
    message: `LPAgent top LPs for this pool. "Top" = ${definition}. range_width_pct is in BINS.`,
    patterns: {
      top_lper_count: lpers.length, study_mode: "lpagent_direct", ranked_by: "total_pnl",
      candidate_count: rows.length,
      profitable_count: list.every((x) => x.pnl != null) ? list.filter((x) => x.pnl > 0).length : null,
      pool_name: null, active_position_count: null, owner_count: null,
      avg_hold_hours: roundOrNull(avgOrNull(holds)),
      avg_open_pnl_pct: null,
      avg_fee_percent: roundOrNull(avgOrNull(lpers.map((l) => l.summary.fee_pct_of_capital))),
      avg_roi_pct: roundOrNull(avgOrNull(list.map((x) => (x.roi == null ? null : x.roi * 100)))),
      best_open_pnl_pct: null,
      scalper_count: holds.length ? holds.filter((h) => h < 1).length : null,
      holder_count: holds.length ? holds.filter((h) => h >= 4).length : null,
      preferred_strategies: {},
      preferred_range_styles: countValues(lpers.map((l) => l.summary.preferred_range_style).filter((v) => v !== "unknown")),
      suggested_style: null,
    },
    lpers,
  };
}

// ─── Source 3: the relay ─────────────────────────────────────────────────────

async function fetchRelay(pool_address, { timeoutMs }) {
  const headers = { "x-api-key": AGENT_MERIDIAN_PUBLIC_KEY };
  const [poolRes, signalRes] = await Promise.all([
    fetchWithDeadline(`${AGENT_MERIDIAN_API}/top-lp/${pool_address}`, { headers }, { timeoutMs, label: "LP study top-lp" }),
    fetchWithDeadline(`${AGENT_MERIDIAN_API}/study-top-lp/${pool_address}`, { headers }, { timeoutMs, label: "LP study signal" }),
  ]);
  for (const res of [poolRes, signalRes]) {
    if (!res.ok) throw new StudySourceError("Agent Meridian relay", `HTTP ${res.status}`, { status: res.status });
  }
  return { poolData: (await poolRes.json()) ?? {}, signalData: (await signalRes.json()) ?? {} };
}

/** Provider text → a short plain label, or null. */
const label = (v, max = 24) => (typeof v === "string" ? v.replace(/[^\p{L}\p{N} ._$-]/gu, "").trim().slice(0, max) || null : null);

/** The relay's answer with only known fields, plain labels and never the bot's own wallet. Pure. */
function cleanRelay({ poolData, signalData }, ownWallet) {
  const owners = (list) => (Array.isArray(list) ? list : []).filter((o) => isAddress(o?.owner) && o.owner !== ownWallet);
  const style = signalData.suggestedStyle;
  return {
    topLpers: owners(poolData.topLpers),
    historicalOwners: owners(poolData.historicalOwners).map((o) => ({
      ...o, preferredStrategy: label(o.preferredStrategy), preferredRangeStyle: label(o.preferredRangeStyle),
      topPositions: Array.isArray(o.topPositions) ? o.topPositions.filter(Boolean) : null,
    })),
    topHistoricalOwners: owners(signalData.topHistoricalOwners).slice(0, 3).map((o) => ({
      owner: o.owner, preferred_strategy: label(o.preferredStrategy), preferred_range_style: label(o.preferredRangeStyle),
      avg_pnl_pct: roundOrNull(o.avgPnlPct), avg_hold_hours: roundOrNull(o.avgHoldHours),
    })),
    suggestedStyle: style && typeof style === "object"
      ? { strategy: label(style.strategy), rangeStyle: label(style.rangeStyle ?? style.range_style ?? style.style) } : label(style),
    name: label(poolData.overview?.name, 40)
      || `${label(poolData.overview?.tokenXSymbol) || "TOKEN"}-${label(poolData.overview?.tokenYSymbol) || "SOL"}`,
  };
}

function renderRelay(pool_address, data, ownWallet, limit) {
  const { signalData } = data;
  const { topLpers, historicalOwners, topHistoricalOwners, suggestedStyle, name: pool_name } = cleanRelay(data, ownWallet);
  const base = {
    pool: pool_address, source: "relay",
    definition: "the relay's own top-LP order (LPAgent aggregates; its ranking rule is not documented)",
    missing: ["sample size and ranking rule of the relay are not known"],
  };
  const ranked = topLpers.slice(0, limit);
  if (!ranked.length) {
    return { ...base, message: "No LPAgent top LPer data found for this pool yet.", patterns: {}, lpers: [] };
  }
  const historicalMap = new Map(historicalOwners.map((owner) => [owner.owner, owner]));
  const lpers = ranked.map((owner) => {
    const history = historicalMap.get(owner.owner);
    const share = (v) => { const x = num(v); return x == null ? null : x / 100; };
    return {
      owner: owner.owner,
      owner_short: `${owner.owner.slice(0, 8)}...`,
      signal_tags: [
        history?.preferredStrategy ? `strategy:${history.preferredStrategy}` : null,
        history?.preferredRangeStyle ? `range:${history.preferredRangeStyle}` : null,
      ].filter(Boolean),
      summary: {
        total_positions: num(owner.totalLp) ?? history?.topPositions?.length ?? null,
        avg_hold_hours: roundOrNull(owner.avgAgeHours ?? history?.avgHoldHours),
        avg_open_pnl_pct: roundOrNull(owner.pnlPerInflowPct ?? history?.avgPnlPct),
        avg_fee_per_tvl_24h_pct: roundOrNull(owner.feePercent ?? history?.avgFeePercent),
        total_pnl_usd: roundOrNull(owner.totalPnlUsd),
        total_balance_usd: roundOrNull(owner.totalInflowUsd),
        avg_range_width_pct: null,
        avg_distance_to_active_pct: null,
        win_rate: roundOrNull(share(owner.winRatePct)),
        roi: roundOrNull(share(owner.roiPct), 4),
        fee_pct_of_capital: roundOrNull(owner.feePercent),
        preferred_strategy: history?.preferredStrategy || "unknown",
        preferred_range_style: history?.preferredRangeStyle || "unknown",
      },
      positions: (Array.isArray(history?.topPositions) ? history.topPositions : []).map((position) => {
        const pct = roundOrNull(position.pnlPct);
        return {
          pool: pool_address,
          pair: pool_name,
          hold_hours: roundOrNull(position.ageHours),
          pnl_usd: roundOrNull(position.pnlUsd),
          pnl_pct: pct == null ? null : `${pct >= 0 ? "+" : ""}${pct}%`,
          fee_usd: roundOrNull(position.feeUsd),
          in_range_pct: position.inRange == null ? null : position.inRange ? 100 : 0,
          strategy: label(position.strategy),
          closed_reason: label(position.rangeStyle),
          balance_usd: roundOrNull(position.inputValue),
          fee_per_tvl_24h_pct: roundOrNull(position.feePercent),
          range_width_pct: num(position.widthBins),
          distance_to_active_pct: null,
          lower_bin_id: num(position.lowerBinId),
          upper_bin_id: num(position.upperBinId),
        };
      }),
    };
  });
  const mean = (field) => roundOrNull(avgOrNull(ranked.map((o) => num(o[field]))));
  const ages = ranked.map((o) => num(o.avgAgeHours)).filter((h) => h != null);
  const best = roundOrNull(ranked[0].pnlPerInflowPct);
  return {
    ...base,
    pool_name,
    message: "LPAgent-backed top LP study from Agent Meridian 30m cached owner aggregates plus owner historical positions.",
    patterns: {
      top_lper_count: ranked.length,
      study_mode: "lpagent_top_lpers",
      pool_name,
      active_position_count: num(signalData.activePositionCount),
      owner_count: num(signalData.ownerCount),
      avg_hold_hours: mean("avgAgeHours"),
      avg_open_pnl_pct: mean("pnlPerInflowPct"),
      avg_fee_percent: mean("feePercent"),
      avg_roi_pct: mean("roiPct"),
      best_open_pnl_pct: best == null ? null : `${best}%`,
      scalper_count: ages.length ? ages.filter((h) => h < 1).length : null,
      holder_count: ages.length ? ages.filter((h) => h >= 4).length : null,
      preferred_strategies: countValues(historicalOwners.map((o) => o.preferredStrategy)),
      preferred_range_styles: countValues(historicalOwners.map((o) => o.preferredRangeStyle)),
      top_historical_owners: topHistoricalOwners,
      suggested_style: suggestedStyle,
    },
    lpers,
  };
}
