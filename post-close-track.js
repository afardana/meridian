// post-close-track.js — records each closed position's pool for N hours after the close
// (2026-12-06, operator: "record pool price for 6 hours after each close").
//
// CAPTURE ONLY. Nothing here sends a transaction, calls an RPC endpoint, Jupiter or an LLM, and
// no rule, size, admission or exit reads what it writes (test-guarded). Its purpose is the data a
// looser exit rule can later be graded on: the pool's price path after a close (today that path
// is only ~10 minutes long in price_ticks; the post-close probes sample mcap three times).
//
// Per poll (own unref'd setTimeout chain, postCloseTrackPollSec, default 60 s):
//   1. The followed set is DERIVED from the position registry on every poll (stateless, so a
//      restart loses nothing): every CLOSED position whose closed_at lies within the last
//      postCloseTrackHours (default 6), any owner, any close path — a bot close, an operator close
//      the reconciliation learns of late (followed from the moment the registry marks it closed
//      until closed_at + N h). A rebalance leg (a tracked row names it as parent_position) is left
//      out: its pool's path continues in the child position. One pool = one row set, however many
//      closed positions it has; a pool that also has an OPEN position is followed too. At most
//      POST_CLOSE_TRACK_MAX_POOLS pools, newest closes first (logged once when the cap bites).
//   2. ONE batched Meteora pool-discovery request for all followed pools — the fresh lane's own
//      tracking request (laneTrackUrl: pool_address=[…], timeframe=5m), chunked by count (50) and
//      URL length — through fetchWithDeadline (15 s, the lane's deadline). Skipped while the
//      process drains for shutdown, while the discovery rate gate SHARED with the fresh lane is
//      paused (429 → 10 min, x-ratelimit-remaining ≤ 5 → until the reset; this reader's answers
//      pause the lane too), and — yielding earlier than the lane — while the last answer (from
//      either reader) left less than 50 % of x-ratelimit-limit, or ≤ 10 requests when no limit
//      header came: the same API serves money-path reads (getPoolDetail for the TVL exit / health
//      rows, the pre-deploy check, the exit-market row, screening) that do not consult the gate.
//      A failed or partial answer writes no row.
//   3. One row per followed pool (post_close_ticks): active bin derived from pool_price exactly as
//      the lane derives it, price (SOL per base; null for a pool not quoted in SOL), TVL, active
//      TVL, the 5-min bucket's volume and fee (with the bucket start), market cap, holders, the SOL
//      price, seen=false when the answer did not carry the pool. A row equal to the pool's last
//      stored row (USD-denominated TVL / market cap within 0.5 %, SOL price ignored) is not stored
//      unless 5 minutes have passed since that row (heartbeat).
//   4. One post_close_follows row per closed position when it first enters the followed set
//      (position → pool, closed_at, close reason, exit bin when the tick table has it, followed
//      from / until); upserted again only when its closed_at changes.
// Every failure stays here: logged as [POST_CLOSE_TRACK] <cause> … at most once per cause per
// 10 min; tick() never throws; the timer never sees an exception.
import { priceToBin, SOL_MINT, laneTrackUrl, TRACK_BATCH_MAX, TRACK_FEE_WINDOW_MIN, feeBucketStart, serverTimeOf } from "./fresh-lane.js";
import { createDiscoveryRateGate, API_LOW_REMAINING } from "./discovery-rate-gate.js";
import { fetchWithDeadline } from "./http-deadline.js";
import { postCloseTrackConfig } from "./post-close-track-config.js";

export { postCloseTrackConfig };
export const POST_CLOSE_TRACK_MAX_POOLS = 40;
export const POST_CLOSE_FETCH_TIMEOUT_MS = 15_000; // the fresh lane's FETCH_TIMEOUT_MS
export const POST_CLOSE_MAX_URL_CHARS = 4_000;
export const POST_CLOSE_HEARTBEAT_MS = 5 * 60_000;
export const POST_CLOSE_USD_TOLERANCE = 0.005;     // TVL / market cap: within 0.5 % counts as unchanged
export const POST_CLOSE_HEADROOM_FRACTION = 0.5;                  // skip own poll below 50 % of x-ratelimit-limit
export const POST_CLOSE_HEADROOM_RESERVE = 2 * API_LOW_REMAINING; // … or ≤ 10 left when no limit header came
export const FOLLOW_WRITES_PER_POLL = 5;
export const EXIT_BIN_READ_TIMEOUT_MS = 5_000;
export const ERROR_LOG_MS = 10 * 60_000;
export const SUMMARY_EVERY_MS = 60 * 60_000;
const H = 3_600_000;

const num = (v) => (v == null || v === "" ? null : Number.isFinite(Number(v)) ? Number(v) : null);
const errMsg = (e) => String(e?.message || e).split("\n")[0].slice(0, 200);
const toIso = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString() : null);

function withTimeout(promise, ms, what) {
  let timer = null;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms); if (typeof timer.unref === "function") timer.unref(); }),
  ]).finally(() => { if (timer) clearTimeout(timer); });
}

/**
 * The followed set from the position registry (pure). rows = every tracked position (open and
 * closed; never mutated). Returns { pools: [{ pool, pool_name, until, newest_close_ms, open,
 * positions: [close…] }], closes: [close…] (followed only), capped: { pools, positions } }.
 * close = { position, pool, pool_name, closed_at, closed_ms, until_ms, close_reason, close_source }.
 */
export function deriveFollowSet(rows, { now, hours, maxPools = POST_CLOSE_TRACK_MAX_POOLS } = {}) {
  const list = Array.isArray(rows) ? rows : [];
  const windowMs = (num(hours) ?? 6) * H;
  const parents = new Set();
  const openPools = new Set();
  for (const r of list) {
    if (!r || typeof r !== "object") continue;
    if (r.parent_position) parents.add(r.parent_position);
    if (r.closed !== true && r.pool) openPools.add(r.pool);
  }
  const closes = [];
  for (const r of list) {
    if (!r || typeof r !== "object" || r.closed !== true) continue;
    const position = typeof r.position === "string" ? r.position : null;
    const pool = typeof r.pool === "string" ? r.pool : null;
    if (!position || !pool) continue;
    if (parents.has(position)) continue; // a rebalance leg: the path continues in the child
    const closedMs = Date.parse(r.closed_at);
    if (!Number.isFinite(closedMs)) continue;
    const untilMs = closedMs + windowMs;
    if (now >= untilMs) continue;
    closes.push({
      position, pool, pool_name: r.pool_name ?? null, closed_at: toIso(closedMs), closed_ms: closedMs, until_ms: untilMs,
      close_reason: typeof r.close_reason === "string" ? r.close_reason.slice(0, 500) : null,
      close_source: r.external_close_source ?? (r.adopted === true ? "adopted" : null),
    });
  }
  closes.sort((a, b) => b.closed_ms - a.closed_ms || (a.position < b.position ? -1 : 1));
  const pools = new Map();
  let cappedPositions = 0;
  const cappedPools = new Set();
  for (const c of closes) {
    let p = pools.get(c.pool);
    if (!p) {
      if (pools.size >= maxPools) { cappedPositions++; cappedPools.add(c.pool); continue; }
      p = { pool: c.pool, pool_name: c.pool_name, until_ms: 0, newest_close_ms: c.closed_ms, open: openPools.has(c.pool), positions: [] };
      pools.set(c.pool, p);
    }
    p.positions.push(c);
    p.until_ms = Math.max(p.until_ms, c.until_ms);
  }
  const followed = [...pools.values()];
  return { pools: followed, closes: followed.flatMap((p) => p.positions), capped: { pools: cappedPools.size, positions: cappedPositions } };
}

/** Batched tracking URLs (the fresh lane's request), chunked by count (≤ 50) and URL length. */
export function trackUrls(base, pools, { maxUrlChars = POST_CLOSE_MAX_URL_CHARS, maxBatch = TRACK_BATCH_MAX } = {}) {
  const out = [];
  let chunk = [];
  for (const pool of pools) {
    const next = [...chunk, pool];
    if (chunk.length && (next.length > maxBatch || laneTrackUrl(base, next).length > maxUrlChars)) {
      out.push({ pools: chunk, url: laneTrackUrl(base, chunk) });
      chunk = [pool];
    } else chunk = next;
  }
  if (chunk.length) out.push({ pools: chunk, url: laneTrackUrl(base, chunk) });
  return out;
}

/** One post_close_ticks row from a discovery row (pure). */
export function rowFromApi(pool, row, { at, serverMs = null } = {}) {
  const binStep = num(row?.dlmm_params?.bin_step);
  const decX = num(row?.token_x?.decimals);
  const decY = num(row?.token_y?.decimals) ?? 9;
  const poolPrice = num(row?.pool_price);
  const solQuoted = row?.token_y?.address === SOL_MINT;
  const tMs = num(serverMs) ?? num(at);
  return {
    pool_address: pool,
    at: toIso(num(at)),
    seen: true,
    active_bin: priceToBin(poolPrice, binStep, decX, decY),
    bin_step: binStep,
    price: solQuoted ? poolPrice : null,
    tvl: num(row?.tvl),
    active_tvl: num(row?.active_tvl),
    volume_usd: num(row?.volume),
    fee_usd: num(row?.fee),
    volume_window_min: TRACK_FEE_WINDOW_MIN,
    volume_bucket_start: toIso(feeBucketStart(tMs)),
    market_cap: num(row?.token_x?.market_cap ?? row?.base_token_market_cap),
    holders: num(row?.base_token_holders ?? row?.token_x?.holders),
    sol_price_usd: solQuoted ? num(row?.token_y?.price) : null,
  };
}
/** A poll whose (successful) answer did not carry the pool. */
export function unseenRow(pool, at) {
  return { pool_address: pool, at: toIso(num(at)), seen: false, active_bin: null, bin_step: null, price: null, tvl: null, active_tvl: null, volume_usd: null, fee_usd: null, volume_window_min: null, volume_bucket_start: null, market_cap: null, holders: null, sol_price_usd: null };
}

const EXACT_FIELDS = ["seen", "active_bin", "price", "volume_usd", "fee_usd", "holders"];
const USD_FIELDS = ["tvl", "active_tvl", "market_cap"];
/** True when `row` carries nothing new against the pool's last STORED row (see the header). */
export function sameAsStored(prev, row) {
  if (!prev || !row) return false;
  for (const k of EXACT_FIELDS) if ((prev[k] ?? null) !== (row[k] ?? null)) return false;
  for (const k of USD_FIELDS) {
    const a = prev[k] ?? null, b = row[k] ?? null;
    if (a === null || b === null) { if (a !== b) return false; continue; }
    const base = Math.max(Math.abs(a), Math.abs(b));
    if (base > 0 && Math.abs(a - b) / base > POST_CLOSE_USD_TOLERANCE) return false;
  }
  return true;
}
/** Store this row? (dedupe with a 5-min heartbeat). lastStored = { row, atMs } | undefined. */
export function shouldStore(lastStored, row, atMs, heartbeatMs = POST_CLOSE_HEARTBEAT_MS) {
  if (!lastStored) return true;
  if (atMs - lastStored.atMs >= heartbeatMs) return true;
  return !sameAsStored(lastStored.row, row);
}

/**
 * deps: { getConfig() → config.management, getPositions() → every tracked position (read only),
 *   fetchImpl, discoveryBase, rateGate (shared with the fresh lane), isDraining() → bool,
 *   store (db/post-close-store.js), readExitBin(position, closedAtMs, { timeoutMs }) → bin | null
 *   (optional; the store's readExitBin bounds its query with query_timeout),
 *   log(category, message), now() → ms }
 */
export function createPostCloseTracker(deps = {}) {
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const logRaw = typeof deps.log === "function" ? deps.log : () => {};
  const log = (msg) => { try { logRaw("post_close_track", msg); } catch { /* never throw */ } };
  const gate = deps.rateGate || createDiscoveryRateGate();
  const lastStored = new Map();      // pool → { row, atMs }
  const followsWritten = new Map();  // position → `${closed_at}|${pool}`
  const errAt = new Map();
  let busy = false;
  let capActive = false;
  let lastSummaryAt = now();
  let hour = freshHour();
  function freshHour() { return { pools: new Set(), positions: new Set(), polls: 0, rows: 0, deduped: 0, failed: 0, skippedRate: 0, skippedDraining: 0 }; }

  function noteError(cause, e) {
    const t = now();
    if (errAt.has(cause) && t - errAt.get(cause) < ERROR_LOG_MS) return;
    errAt.set(cause, t);
    log(`[POST_CLOSE_TRACK] ${cause} failed: ${errMsg(e)} (further ${cause} errors muted 10 min)`);
  }

  async function fetchChunk(url) {
    const res = await fetchWithDeadline(url, {}, { timeoutMs: POST_CLOSE_FETCH_TIMEOUT_MS, label: "Post-close track", fetchImpl: deps.fetchImpl || null });
    const { limited } = gate.note(res, now()); // the time the answer arrived (not the poll start)
    if (limited) throw new Error("429 rate limited — discovery readers paused 10 min");
    if (!res?.ok) throw new Error(`HTTP ${res?.status}`);
    const body = await res.json();
    return { rows: Array.isArray(body?.data) ? body.data : [], serverMs: serverTimeOf(res?.headers) };
  }

  async function writeFollows(set, t) {
    let budget = FOLLOW_WRITES_PER_POLL;
    for (const c of set.closes) {
      const key = `${c.closed_at}|${c.pool}`;
      if (followsWritten.get(c.position) === key) continue;
      if (budget-- <= 0) break; // the rest next poll
      let exitBin = null;
      if (typeof deps.readExitBin === "function") {
        try { exitBin = num(await withTimeout(Promise.resolve(deps.readExitBin(c.position, c.closed_ms, { timeoutMs: EXIT_BIN_READ_TIMEOUT_MS })), EXIT_BIN_READ_TIMEOUT_MS + 500, "exit bin read")); }
        catch (e) { noteError("exit bin read", e); }
      }
      try {
        deps.store?.upsertFollow?.({
          position_address: c.position, pool_address: c.pool, pool_name: c.pool_name, closed_at: c.closed_at,
          close_reason: c.close_reason, close_source: c.close_source, exit_bin: exitBin == null ? null : Math.round(exitBin),
          followed_from: toIso(t), followed_until: toIso(c.until_ms),
        });
      } catch (e) { noteError("follow write", e); }
      followsWritten.set(c.position, key);
    }
    if (followsWritten.size > 2_000) {
      const keep = new Set(set.closes.map((c) => c.position));
      for (const k of followsWritten.keys()) if (!keep.has(k)) followsWritten.delete(k);
    }
  }

  function maybeSummary(t) {
    if (t - lastSummaryAt < SUMMARY_EVERY_MS) return;
    lastSummaryAt = t;
    const h = hour; hour = freshHour();
    if (!h.pools.size) return;
    log(`[POST_CLOSE_TRACK] hourly: following ${h.pools.size} pool(s) for ${h.positions.size} closed position(s), ${h.rows} rows stored, ${h.failed} failed polls (${h.polls} polls, ${h.deduped} rows unchanged and not stored, ${h.skippedRate} polls skipped for the rate limit, ${h.skippedDraining} while draining)`);
  }

  /** One poll. Never throws. */
  async function tick() {
    if (busy) return;
    busy = true;
    try {
      const cfg = postCloseTrackConfig(deps.getConfig?.() || {});
      if (!cfg.enabled) return;
      const t = now();
      maybeSummary(t);
      let draining = false;
      try { draining = !!deps.isDraining?.(); } catch { draining = true; }
      if (draining) { hour.skippedDraining++; return; }

      let set;
      try { set = deriveFollowSet(deps.getPositions?.() || [], { now: t, hours: cfg.hours }); }
      catch (e) { noteError("registry read", e); return; }
      if (set.capped.pools > 0 && !capActive) {
        capActive = true;
        log(`[POST_CLOSE_TRACK] following the ${POST_CLOSE_TRACK_MAX_POOLS} pools with the newest closes; ${set.capped.pools} older pool(s) (${set.capped.positions} closed position(s)) not followed while the cap holds`);
      } else if (set.capped.pools === 0) capActive = false;
      for (const k of lastStored.keys()) if (!set.pools.some((p) => p.pool === k)) lastStored.delete(k);
      if (!set.pools.length) return; // nothing followed → no request
      for (const p of set.pools) hour.pools.add(p.pool);
      for (const c of set.closes) hour.positions.add(c.position);

      if (gate.isPaused(t) || gate.headroomBelow(t, { fraction: POST_CLOSE_HEADROOM_FRACTION, absolute: POST_CLOSE_HEADROOM_RESERVE })) { hour.skippedRate++; }
      else {
        hour.polls++;
        const byAddr = new Map();
        let serverMs = null;
        let ok = true;
        for (const { url } of trackUrls(deps.discoveryBase, set.pools.map((p) => p.pool))) {
          try {
            const r = await fetchChunk(url);
            if (serverMs == null) serverMs = r.serverMs;
            for (const x of r.rows) if (x?.pool_address) byAddr.set(x.pool_address, x);
          } catch (e) { ok = false; hour.failed++; noteError("pool fetch", e); break; }
        }
        if (ok) {
          for (const p of set.pools) {
            const api = byAddr.get(p.pool);
            const row = api ? rowFromApi(p.pool, api, { at: t, serverMs }) : unseenRow(p.pool, t);
            if (!shouldStore(lastStored.get(p.pool), row, t)) { hour.deduped++; continue; }
            try { deps.store?.insertTick?.(row); } catch (e) { noteError("row write", e); continue; }
            lastStored.set(p.pool, { row, atMs: t });
            hour.rows++;
          }
        }
      }
      try { await writeFollows(set, t); } catch (e) { noteError("follow write", e); }
    } catch (e) {
      noteError("poll", e);
    } finally {
      busy = false;
    }
  }

  return { tick, _state: () => ({ lastStored, followsWritten, hour: { ...hour, pools: hour.pools.size, positions: hour.positions.size } }) };
}

/** Own timer (setTimeout chain, unref'd; a slow poll never overlaps the next). Returns { stop }. */
export function startPostCloseTrackTimer(tracker, getPollSec) {
  let timer = null;
  let stopped = false;
  const schedule = () => {
    if (stopped) return;
    let sec = 60;
    try { sec = postCloseTrackConfig({ postCloseTrackPollSec: getPollSec() }).pollSec; } catch { sec = 60; }
    timer = setTimeout(run, sec * 1000);
    if (typeof timer.unref === "function") timer.unref();
  };
  const run = () => { Promise.resolve().then(() => tracker.tick()).catch(() => {}).finally(schedule); };
  schedule();
  return { stop() { stopped = true; if (timer) clearTimeout(timer); timer = null; } };
}
