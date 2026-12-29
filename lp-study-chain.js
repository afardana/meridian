/**
 * lp-study-chain.js — the key-free top-LP study (2026-12-29): who holds liquidity in one DLMM pool
 * right now, over which ranges, and how those wallets did in that pool.
 *
 * Reads (read-only, all bounded by the caller's deadline):
 *   1. ONE getProgramAccountsV2 (Helius pool of tools/rpc.js; at most SCAN_LIMIT accounts), or ONE
 *      plain getProgramAccounts when no Helius endpoint is configured: PositionV2 accounts of the
 *      pool, bytes 40..1192 only (owner + liquidity shares of the first 70 bins).
 *   2. ONE getMultipleAccounts for the TAIL_POSITIONS largest: bytes 7912.. (range, and the shares
 *      of bins beyond 70).
 *   3. dlmm.datapi.meteora.ag: the pool row (1 request) + positions/<pool>/pnl for the MAX_OWNERS
 *      largest owners (≤ 10 requests, 4 at a time). Not the pool-discovery API, so the shared
 *      discovery rate gate does not apply; this host sends its own x-ratelimit headers and the
 *      study stops early when fewer than METEORA_MIN_REMAINING requests are left for the bot.
 *
 * RPC side effects: none on the shared read pool of tools/rpc.js. The study takes the pool's
 * endpoints and READS their state (an endpoint that is rate limited, out of quota or circuit-opened
 * is not used), but sends the request itself: one attempt through fetchWithDeadline. A call through
 * callRpc would, on any returned value, clear the endpoint's 429 back-off and quota block, and on a
 * throw start one, and the PnL poller depends on both.
 *
 * Size: a bin's liquidity share is price × x + y in Q64.64, so the sum of the shares' high halves
 * is the position's liquidity in quote units with the base token at each bin's own price. Bins above
 * the active one hold only base tokens, so their share is brought to the active bin's price by
 * (1 + bin step)^(active − bin); without that a position below its range reads far too large.
 */
import bs58 from "bs58";
import { fetchWithDeadline, isHttpDeadlineError } from "./http-deadline.js";

export const DLMM_PROGRAM = "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo";
const POSITION_V2_DISCRIMINATOR = Buffer.from([117, 176, 212, 199, 245, 180, 133, 182]);
const WSOL = "So11111111111111111111111111111111111111112";
const METEORA_API = "https://dlmm.datapi.meteora.ag";

// PositionV2 account layout (SDK 1.9.14 IDL; pinned by test/lp-study.test.js against the SDK decoder).
export const HEAD_OFFSET = 40;               // owner
const BASE_BINS = 70;
export const HEAD_LENGTH = 32 + 16 * BASE_BINS; // owner + liquidity_shares[70]
export const TAIL_OFFSET = 7912;             // lower_bin_id, upper_bin_id
const ACCOUNT_BASE_SIZE = 8120;
const EXT_BIN_SIZE = 112;                    // one extra bin; its share comes first
const TAIL_MAX_LENGTH = ACCOUNT_BASE_SIZE - TAIL_OFFSET + EXT_BIN_SIZE * (1400 - BASE_BINS);

export const SCAN_LIMIT = 1000;
export const TAIL_POSITIONS = 40;
export const MAX_OWNERS = 10;
export const MIN_OWNER_SOL = 0.5;
const METEORA_CONCURRENCY = 4;
const METEORA_MIN_REMAINING = 60;
const SCAN_TIMEOUT_MS = 3500;
const TAIL_TIMEOUT_MS = 1500;
const METEORA_TIMEOUT_MS = 2500;
const PAGE_SIZE = 100;

export const TIGHT_MAX_BINS = 45;
export const BALANCED_MAX_BINS = 70;

/** A failure of one source: `why` is short and safe to show (never provider text, URL or key). */
export class StudySourceError extends Error {
  constructor(source, why, { status = null, timeout = false, budget = false } = {}) {
    super(`${source}: ${why}`);
    this.name = "StudySourceError";
    this.source = source;
    this.why = why;
    this.status = status;
    this.timeout = timeout;
    this.budget = budget; // our own time ran out: says nothing about the source
  }
}

export const budgetError = (source) => new StudySourceError(source, "the study's own time ran out", { budget: true });

/** Time for one request: its own limit, or what is left. `cut` = shorter than its own limit. */
export function requestTime(source, limitMs, remaining) {
  const left = remaining();
  if (!(left >= 50)) throw budgetError(source);
  return { timeoutMs: Math.min(limitMs, left), cut: left < limitMs };
}

/** Any thrown value → StudySourceError. Foreign messages are never copied. */
export function toSourceError(source, e, cut = false) {
  if (e instanceof StudySourceError) return e;
  if (cut && isHttpDeadlineError(e)) return budgetError(source);
  if (isHttpDeadlineError(e)) return new StudySourceError(source, `no answer within ${e.timeout_ms} ms`, { timeout: true });
  if (e instanceof SyntaxError) return new StudySourceError(source, "unreadable answer");
  return new StudySourceError(source, "request failed");
}

export const num = (v) => (v == null || v === "" || typeof v === "boolean" ? null : Number.isFinite(Number(v)) ? Number(v) : null);
export const roundOrNull = (v, digits = 2) => { const n = num(v); return n == null ? null : Number(n.toFixed(digits)); };
export const avgOrNull = (values) => { const v = values.filter((x) => x != null); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null; };
export const isAddress = (v) => typeof v === "string" && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(v);

export function rangeStyle(widthBins) {
  if (!Number.isFinite(widthBins) || widthBins <= 0) return null;
  return widthBins <= TIGHT_MAX_BINS ? "tight" : widthBins <= BALANCED_MAX_BINS ? "balanced" : "wide";
}

export function countValues(values) {
  const map = new Map();
  for (const v of values) if (v) map.set(v, (map.get(v) || 0) + 1);
  return Object.fromEntries([...map.entries()].sort((a, b) => b[1] - a[1]));
}
const mostCommon = (values) => Object.keys(countValues(values))[0] ?? null;

// ─── RPC ─────────────────────────────────────────────────────────────────────

let _turn = 0;

/** An endpoint of the bot's read pool that may be used now, or null. Reads the pool's state only. */
async function pickEndpoint(method, indexed) {
  const { discoverHeliusEndpoints, getRpcHealthReport, isHeliusRpcUrl, maskUrl } = await import("./tools/rpc.js");
  const helius = discoverHeliusEndpoints();
  const others = [process.env.RPC_URL, process.env.RPC_URL_FALLBACK_1, process.env.RPC_URL_FALLBACK_2, "https://api.mainnet-beta.solana.com"]
    .filter((u) => u && !isHeliusRpcUrl(u));
  const report = getRpcHealthReport();
  // The same key has one entry per pool; a block in either counts.
  const usable = (url) => report.filter((r) => r.url === maskUrl(url))
    .every((r) => !/Rate Limited|Quota Exceeded|Circuit Open/.test(r.status) && !r.unsupportedMethods.includes(method));
  const healthy = (url) => report.filter((r) => r.url === maskUrl(url)).every((r) => /Healthy/.test(r.status));
  // The other endpoints only when no Helius one is configured. When every key is blocked they are
  // what the PnL poller has left, so the study is skipped instead of loading them.
  for (const tier of indexed || helius.length ? [helius] : [[...new Set(others)]]) {
    const open = tier.filter(usable);
    const best = open.filter(healthy);
    const list = best.length ? best : open;
    if (list.length) return list[_turn++ % list.length];
  }
  return null;
}

/** One JSON-RPC read, one attempt, really aborted at its deadline. */
async function poolRead(method, params, { limitMs, remaining, indexed = false, cost }) {
  const source = "chain scan";
  const { timeoutMs, cut } = requestTime(source, limitMs, remaining);
  const url = await pickEndpoint(method, indexed);
  if (!url) throw new StudySourceError(source, "no RPC endpoint available");
  try {
    cost.rpc_requests++;
    const res = await fetchWithDeadline(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }, { timeoutMs, label: `LP study ${method}` });
    if (!res.ok) throw new StudySourceError(source, `${method} HTTP ${res.status}`, { status: res.status });
    const text = await res.text();
    cost.rpc_bytes += text.length;
    const body = JSON.parse(text);
    if (body?.error) throw new StudySourceError(source, `${method} RPC error ${num(body.error.code) ?? "unknown"}`, { status: num(body.error.code) });
    return body?.result ?? null;
  } catch (e) {
    throw toSourceError(source, e, cut);
  }
}

const accountBytes = (account) => {
  const raw = Array.isArray(account?.data) ? account.data[0] : account?.data;
  return typeof raw === "string" ? Buffer.from(raw, "base64") : null;
};

// Shares as raw quote units (high half of the Q64.64 u128).
function readShares(buf, offset, count, stride) {
  const out = [];
  for (let i = 0; i < count; i++) out.push(Number(buf.readBigUInt64LE(offset + stride * i + 8)));
  return out;
}
const sum = (xs) => xs.reduce((a, b) => a + b, 0);

/** Pure: one scanned account → { position, owner, shares, head_raw, extended } or null. */
export function decodeHead(row) {
  const buf = accountBytes(row?.account);
  if (!buf || buf.length < HEAD_LENGTH || !row?.pubkey) return null;
  const shares = readShares(buf, 32, BASE_BINS, 16);
  const space = num(row.account.space);
  return {
    position: String(row.pubkey),
    owner: bs58.encode(buf.subarray(0, 32)),
    shares,
    head_raw: sum(shares),
    // bins of the account beyond 70, known only when the node reports the account size
    extra_bins: space == null ? null : Math.max(0, Math.round((space - ACCOUNT_BASE_SIZE) / EXT_BIN_SIZE)),
    lower: null, upper: null, liquidity_raw: null,
  };
}

/** Pure: adds range and full liquidity from the tail slice. False = unreadable / closed meanwhile. */
export function applyTail(pos, account) {
  const buf = accountBytes(account);
  if (!buf || buf.length < 8) return false;
  const lower = buf.readInt32LE(0);
  const upper = buf.readInt32LE(4);
  if (upper < lower || upper - lower > 1400) return false;
  const extAt = ACCOUNT_BASE_SIZE - TAIL_OFFSET;
  const ext = Math.max(0, Math.floor((buf.length - extAt) / EXT_BIN_SIZE));
  const width = upper - lower + 1;
  pos.shares = [...pos.shares, ...(ext ? readShares(buf, extAt, ext, EXT_BIN_SIZE) : [])].slice(0, width);
  pos.lower = lower;
  pos.upper = upper;
  pos.liquidity_raw = sum(pos.shares);
  return true;
}

/**
 * Pure: a position's liquidity in raw quote units at the active bin's price. A bin above the
 * active one holds base tokens only (share ÷ its own price of them); at or under it the share is
 * the quote amount already.
 */
export function valueAtActive(pos, activeBin, binStep) {
  if (pos.lower == null || activeBin == null || !(binStep > 0)) return null;
  const step = 1 + binStep / 1e4;
  return pos.shares.reduce((total, share, i) => {
    const above = pos.lower + i - activeBin;
    return total + (above > 0 ? share * step ** -above : share);
  }, 0);
}

/** Step 1: { positions (with liquidity, ours left out), scanned, capped }. */
export async function scanPoolPositions(pool, { ownWallet = null, remaining, cost }) {
  const params = {
    encoding: "base64",
    commitment: "confirmed",
    filters: [
      { memcmp: { offset: 0, bytes: bs58.encode(POSITION_V2_DISCRIMINATOR) } },
      { memcmp: { offset: 8, bytes: pool } },
    ],
    dataSlice: { offset: HEAD_OFFSET, length: HEAD_LENGTH },
  };
  const read = { limitMs: SCAN_TIMEOUT_MS, remaining, cost };
  let rows;
  let capped = false;
  const before = cost.rpc_requests;
  try {
    const page = await poolRead("getProgramAccountsV2", [DLMM_PROGRAM, { ...params, limit: SCAN_LIMIT }], { ...read, indexed: true });
    const value = page?.value ?? page;
    rows = value?.accounts;
    // The end of the list is confirmed by an absent cursor only: a short page can be a part of it.
    capped = !!value?.paginationKey;
  } catch (e) {
    // Only when no indexed endpoint could even be asked: still one program-accounts call per study.
    if (cost.rpc_requests > before || e.budget) throw e;
    rows = await poolRead("getProgramAccounts", [DLMM_PROGRAM, params], read);
  }
  if (!Array.isArray(rows)) throw new StudySourceError("chain scan", "unreadable answer");
  const all = rows.map(decodeHead).filter(Boolean);
  if (rows.length > 0 && all.length === 0) throw new StudySourceError("chain scan", "position accounts could not be decoded");
  return {
    scanned: rows.length,
    capped,
    positions: all.filter((p) => p.owner !== ownWallet && (p.head_raw > 0 || p.extra_bins !== 0)),
  };
}

/** Step 2: ranges for up to 100 positions. Never throws; returns the error or null. */
export async function readRanges(positions, { remaining, cost }) {
  if (!positions.length) return null;
  try {
    const answer = await poolRead("getMultipleAccounts", [
      positions.map((p) => p.position),
      { encoding: "base64", commitment: "confirmed", dataSlice: { offset: TAIL_OFFSET, length: TAIL_MAX_LENGTH } },
    ], { limitMs: TAIL_TIMEOUT_MS, remaining, cost });
    const rows = answer?.value;
    if (!Array.isArray(rows) || rows.length !== positions.length) throw new StudySourceError("chain scan", "unreadable range answer");
    positions.forEach((p, i) => { p.gone = !applyTail(p, rows[i]); });
    return null;
  } catch (e) {
    return toSourceError("chain scan", e);
  }
}

// ─── Meteora ─────────────────────────────────────────────────────────────────

async function meteoraJson(path, { remaining, cost }) {
  const source = "Meteora PnL";
  const { timeoutMs, cut } = requestTime(source, METEORA_TIMEOUT_MS, remaining);
  cost.meteora_requests++;
  try {
    const res = await fetchWithDeadline(`${METEORA_API}${path}`, {}, { timeoutMs, label: "LP study Meteora" });
    const left = num(res.headers?.get?.("x-ratelimit-remaining"));
    if (!res.ok) throw new StudySourceError(source, `HTTP ${res.status}`, { status: res.status });
    return { body: await res.json(), low: left != null && left < METEORA_MIN_REMAINING };
  } catch (e) {
    throw toSourceError(source, e, cut);
  }
}

const cleanName = (v) => (typeof v === "string" ? v.replace(/[^\p{L}\p{N} ._$-]/gu, "").trim().slice(0, 40) || null : null);

function poolFacts(row) {
  const binStep = num(row?.pool_config?.bin_step);
  const decX = num(row?.token_x?.decimals);
  const decY = num(row?.token_y?.decimals);
  const price = num(row?.current_price);
  const active = price > 0 && binStep > 0 && decX != null && decY != null
    ? Math.round(Math.log(price * 10 ** (decY - decX)) / Math.log(1 + binStep / 1e4)) : null;
  return {
    name: cleanName(row?.name), bin_step: binStep, quote_decimals: decY,
    sol_quoted: row?.token_y?.address ? row.token_y.address === WSOL : null,
    active_bin: active,
  };
}

/** Pure: Meteora's per-owner positions → results. Unknown figures stay null. */
export function ownerResults(body, nowMs) {
  const rows = Array.isArray(body?.positions) ? body.positions : null;
  if (!rows) return null;
  const solKnown = rows.length > 0 && rows.every((p) => num(p.pnlSol) != null && num(p.allTimeDeposits?.total?.sol) != null);
  const pnlOf = (p) => num(solKnown ? p.pnlSol : p.pnlUsd);
  const depOf = (p) => num(solKnown ? p.allTimeDeposits?.total?.sol : p.allTimeDeposits?.total?.usd);
  const ratio = (list, valueOf) => {
    const used = list.map((p) => [valueOf(p), depOf(p)]).filter(([v, d]) => v != null && d > 0);
    const dep = used.reduce((a, [, d]) => a + d, 0);
    return dep > 0 ? used.reduce((a, [v]) => a + v, 0) / dep : null;
  };
  const feesOf = (p) => {
    const total = p.allTimeFees?.total;
    const claimed = num(solKnown ? total?.sol : total?.usd);
    if (claimed == null || p.isClosed) return claimed;
    const u = p.unrealizedPnl;
    const field = solKnown ? "amountSol" : "usd";
    const x = num(u?.unclaimedFeeTokenX?.[field]);
    const y = num(u?.unclaimedFeeTokenY?.[field]);
    return x == null || y == null ? null : claimed + x + y;
  };
  const total = (list, valueOf) => { const v = list.map(valueOf); return v.length && v.every((x) => x != null) ? sum(v) : null; };
  const open = rows.filter((p) => p.isClosed === false);
  const closed = rows.filter((p) => p.isClosed === true);
  const decided = closed.map(pnlOf).filter((v) => v != null);
  const positions = rows.map((p) => {
    const created = num(p.createdAt);
    const end = p.isClosed ? num(p.closedAt) : nowMs / 1000;
    const lower = num(p.lowerBinId);
    const upper = num(p.upperBinId);
    const dep = depOf(p);
    const pnl = pnlOf(p);
    return {
      address: p.positionAddress, open: p.isClosed === false, created,
      hold_hours: created > 0 && end != null && end >= created ? (end - created) / 3600 : null,
      pnl_pct: pnl != null && dep > 0 ? (pnl / dep) * 100 : null,
      pnl_usd: num(p.pnlUsd), fee_usd: usdFees(p),
      balance_usd: p.isClosed ? null : num(p.unrealizedPnl?.balances),
      balance_sol: p.isClosed ? null : num(p.unrealizedPnl?.balancesSol),
      fee_per_tvl_24h: p.isClosed ? null : num(p.feePerTvl24h),
      in_range: p.isClosed || typeof p.isOutOfRange !== "boolean" ? null : !p.isOutOfRange,
      lower, upper, width: lower != null && upper != null && upper >= lower ? upper - lower + 1 : null,
    };
  });
  return {
    positions,
    total_positions: num(body.totalCount) ?? rows.length,
    history_truncated: body.hasNext === true,
    active_bin: num(rows.find((p) => num(p.poolActiveBinId) != null)?.poolActiveBinId),
    pnl_basis: rows.length ? (solKnown ? "sol" : "usd") : null,
    pnl_per_deposit: ratio(rows, pnlOf),
    open_pnl_per_deposit: ratio(open, pnlOf),
    fees_per_deposit: ratio(rows, feesOf),
    total_pnl_usd: total(rows, (p) => num(p.pnlUsd)),
    total_pnl_sol: solKnown ? total(rows, pnlOf) : null,
    open_balance_usd: total(open, (p) => num(p.unrealizedPnl?.balances)),
    closed_count: decided.length,
    win_rate: decided.length ? decided.filter((v) => v > 0).length / decided.length : null,
    avg_hold_hours: avgOrNull(positions.map((p) => p.hold_hours)),
    avg_fee_per_tvl_24h: avgOrNull(positions.map((p) => p.fee_per_tvl_24h)),
  };
}
function usdFees(p) {
  const claimed = num(p.allTimeFees?.total?.usd);
  if (claimed == null || p.isClosed) return claimed;
  const x = num(p.unrealizedPnl?.unclaimedFeeTokenX?.usd);
  const y = num(p.unrealizedPnl?.unclaimedFeeTokenY?.usd);
  return x == null || y == null ? null : claimed + x + y;
}

// ─── The study ───────────────────────────────────────────────────────────────

/** Liquidity shape over the funded bins, by the bot's own classifier; null when it is not clear. */
async function shapeOf(pos, activeBin) {
  if (pos.lower == null) return null;
  const max = Math.max(...pos.shares);
  if (!(max > 0)) return null;
  try {
    const { inferPositionStrategyFromBins } = await import("./state.js");
    return inferPositionStrategyFromBins(pos.shares.map((v, i) => ({
      b: pos.lower + i, v: v / max,
      s: activeBin == null ? undefined : pos.lower + i <= activeBin ? "y" : "x",
    })));
  } catch { return null; }
}

function groupOwners(positions) {
  const owners = new Map();
  for (const p of positions) {
    const o = owners.get(p.owner) || { owner: p.owner, positions: [] };
    o.positions.push(p);
    owners.set(p.owner, o);
  }
  return [...owners.values()];
}

const median = (xs) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

/**
 * The whole key-free study. Throws StudySourceError when the chain scan fails; a Meteora failure
 * only leaves the results null (`meteora_error`). `skipMeteora` = that API is in its pause.
 */
export async function runChainStudy(pool, { ownWallet, remaining, cost, scan, skipMeteora = null, now = Date.now }) {
  const head = await scan;
  // Provisional order: accounts with more than 70 bins are scaled up by their width until step 2
  // has read the rest.
  const byGuess = [...head.positions].sort((a, b) => guess(b) - guess(a));
  const sample = byGuess.slice(0, TAIL_POSITIONS);
  const metaP = skipMeteora ? Promise.resolve({ error: skipMeteora })
    : meteoraJson(`/pools/${pool}`, { remaining, cost }).then((r) => ({ facts: poolFacts(r.body), low: r.low }), (error) => ({ error }));
  const [rangeError, meta] = await Promise.all([readRanges(sample, { remaining, cost }), metaP]);
  const facts = meta.facts || { name: null, bin_step: null, quote_decimals: null, sol_quoted: null, active_bin: null };
  const live = sample.filter((p) => !p.gone && p.liquidity_raw !== 0);
  const toQuote = (raw) => (raw == null || facts.quote_decimals == null ? null : raw / 10 ** facts.quote_decimals);

  const owners = groupOwners(live).map((o) => {
    const values = o.positions.map((p) => valueAtActive(p, facts.active_bin, facts.bin_step));
    return {
      ...o,
      order: sum(o.positions.map((p, i) => values[i] ?? p.liquidity_raw ?? guess(p))),
      liquidity: values.every((v) => v != null) ? toQuote(sum(values)) : null,
    };
  }).sort((a, b) => b.order - a.order);
  const eligible = owners.filter((o) => !(facts.sol_quoted && o.liquidity != null && o.liquidity < MIN_OWNER_SOL));
  const chosen = eligible.slice(0, MAX_OWNERS);

  // Per-owner results, a few at a time; a refusal or low headroom ends the reading.
  let meteoraError = meta.error || null;
  let stop = !!skipMeteora || meta.error?.status === 429 || meta.low === true;
  if (meta.low) meteoraError = new StudySourceError("Meteora PnL", "stopped: few requests left in the shared rate window");
  const queue = [...chosen];
  await Promise.all(Array.from({ length: METEORA_CONCURRENCY }, async () => {
    while (!stop && queue.length) {
      const o = queue.shift();
      try {
        const r = await meteoraJson(`/positions/${pool}/pnl?user=${o.owner}&status=all&page_size=${PAGE_SIZE}&page=1`, { remaining, cost });
        o.results = ownerResults(r.body, now());
        if (r.low) { stop = true; meteoraError ??= new StudySourceError("Meteora PnL", "stopped: few requests left in the shared rate window"); }
      } catch (e) {
        meteoraError = e;
        if (e.status === 429 || e.timeout || e.budget) stop = true;
      }
    }
  }));

  const activeBin = chosen.map((o) => o.results?.active_bin).find((v) => v != null) ?? facts.active_bin;
  for (const o of chosen) for (const p of o.positions) p.shape = await shapeOf(p, activeBin);
  const ranked = chosen.filter((o) => o.results?.pnl_per_deposit != null)
    .sort((a, b) => b.results.pnl_per_deposit - a.results.pnl_per_deposit);
  const widths = live.filter((p) => p.lower != null).map((p) => p.upper - p.lower + 1);
  const inRange = activeBin == null ? null : live.filter((p) => p.lower != null && p.lower <= activeBin && activeBin <= p.upper).length;
  return {
    pool, facts, active_bin: activeBin, scanned: head.scanned, capped: head.capped,
    positions_with_liquidity: head.positions.length,
    owner_count: new Set(head.positions.map((p) => p.owner)).size,
    ranges_read: widths.length, median_width: median(widths),
    in_range_pct: inRange == null || !widths.length ? null : Math.round((inRange / widths.length) * 100),
    chosen, ranked, ranked_by_pnl: ranked.length > 0,
    range_error: rangeError, meteora_error: meteoraError,
  };
}
const guess = (p) => p.head_raw * (1 + (p.extra_bins ?? 0) / BASE_BINS);

/** Pure: a finished study → the tool's answer for `limit` owners. */
export function renderChainStudy(a, limit) {
  const list = (a.ranked_by_pnl ? a.ranked : a.chosen).slice(0, limit);
  const quoteSol = a.facts.sol_quoted === true;
  const distance = (lower, upper) => (a.active_bin == null || lower == null || upper == null ? null
    : a.active_bin > upper ? a.active_bin - upper : a.active_bin < lower ? lower - a.active_bin : 0);
  const lpers = list.map((o) => {
    const r = o.results;
    const shapes = new Map(o.positions.map((p) => [p.position, p.shape]));
    const rows = r?.positions?.length ? r.positions : o.positions.map((p) => ({
      open: true, hold_hours: null, pnl_pct: null, pnl_usd: null, fee_usd: null, balance_usd: null, fee_per_tvl_24h: null, address: p.position,
      in_range: distance(p.lower, p.upper) == null ? null : distance(p.lower, p.upper) === 0,
      lower: p.lower, upper: p.upper, width: p.lower == null ? null : p.upper - p.lower + 1,
    }));
    const widths = rows.map((p) => p.width).filter((w) => w != null);
    const openDistances = rows.filter((p) => p.open).map((p) => distance(p.lower, p.upper)).filter((d) => d != null);
    const shown = [...rows].sort((x, y) => Number(y.open) - Number(x.open) || (y.created ?? 0) - (x.created ?? 0)).slice(0, 5);
    const strategy = mostCommon(o.positions.map((p) => p.shape));
    const style = mostCommon(widths.map(rangeStyle));
    return {
      owner: o.owner,
      owner_short: `${o.owner.slice(0, 8)}...`,
      signal_tags: [strategy ? `strategy:${strategy}` : null, style ? `range:${style}` : null].filter(Boolean),
      summary: {
        total_positions: r?.total_positions ?? null,
        open_positions: o.positions.length,
        open_liquidity_sol: quoteSol ? roundOrNull(o.liquidity, 3) : null,
        avg_hold_hours: roundOrNull(r?.avg_hold_hours),
        avg_open_pnl_pct: roundOrNull(r?.open_pnl_per_deposit == null ? null : r.open_pnl_per_deposit * 100),
        avg_fee_per_tvl_24h_pct: roundOrNull(r?.avg_fee_per_tvl_24h),
        total_pnl_usd: roundOrNull(r?.total_pnl_usd),
        total_pnl_sol: roundOrNull(r?.total_pnl_sol, 4),
        total_balance_usd: roundOrNull(r?.open_balance_usd),
        avg_range_width_pct: null,
        avg_range_width_bins: roundOrNull(avgOrNull(widths), 0),
        avg_distance_to_active_pct: null,
        avg_distance_to_active_bins: roundOrNull(avgOrNull(openDistances), 1),
        win_rate: roundOrNull(r?.win_rate),
        closed_positions: r?.closed_count ?? null,
        roi: roundOrNull(r?.pnl_per_deposit, 4),
        fee_pct_of_capital: roundOrNull(r?.fees_per_deposit == null ? null : r.fees_per_deposit * 100),
        preferred_strategy: strategy || "unknown",
        preferred_range_style: style || "unknown",
        history_truncated: r?.history_truncated ?? null,
      },
      positions: shown.map((p) => ({
        pool: a.pool,
        pair: a.facts.name,
        status: p.open ? "open" : "closed",
        hold_hours: roundOrNull(p.hold_hours),
        pnl_usd: roundOrNull(p.pnl_usd),
        pnl_pct: p.pnl_pct == null ? null : `${p.pnl_pct >= 0 ? "+" : ""}${roundOrNull(p.pnl_pct)}%`,
        fee_usd: roundOrNull(p.fee_usd),
        in_range_pct: p.in_range == null ? null : p.in_range ? 100 : 0,
        strategy: shapes.get(p.address) ?? null,
        closed_reason: null,
        balance_usd: roundOrNull(p.balance_usd),
        fee_per_tvl_24h_pct: roundOrNull(p.fee_per_tvl_24h),
        range_width_pct: p.width ?? null, // bins, as this field always was
        distance_to_active_pct: null,
        distance_to_active_bins: p.open ? distance(p.lower, p.upper) : null,
        lower_bin_id: p.lower ?? null,
        upper_bin_id: p.upper ?? null,
      })),
    };
  });
  const s = (k) => lpers.map((l) => l.summary[k]);
  const floor = quoteSol ? ` with ≥ ◎${MIN_OWNER_SOL} open` : "";
  const definition = a.ranked_by_pnl
    ? `best PnL per amount deposited in this pool (their open + closed positions here, latest ${PAGE_SIZE}), among the ${a.ranked.length} largest current LPs${floor} whose results could be read`
    : `the largest current LPs${floor} by open liquidity; their PnL is NOT known, so this is not a list of winners`;
  const missing = [
    "wallets that have closed everything in this pool are not in the sample (survivorship: open LPs only)",
    a.capped ? `the position list is not confirmed complete: ${a.scanned} positions were read and the provider had more to page through, so a larger LP can be missing` : null,
    a.range_error ? `ranges and full size not read (${a.range_error.why}); order of size is an estimate` : null,
    a.meteora_error ? `Meteora results incomplete: ${a.meteora_error.why}` : null,
    a.facts.quote_decimals == null ? "pool details not read, so sizes are unknown" : a.facts.sol_quoted === false ? "the pool is not quoted in SOL, so no SOL sizes and no minimum size" : null,
    lpers.some((l) => l.summary.history_truncated) ? `older positions beyond the latest ${PAGE_SIZE} per wallet are not counted` : null,
    "re-ranging inside one position counts its re-deposits again, which lowers its PnL per deposit",
  ].filter(Boolean);
  const consensusStyles = countValues(s("preferred_range_style").filter((v) => v !== "unknown"));
  return {
    pool: a.pool,
    pool_name: a.facts.name,
    source: "chain+meteora",
    definition,
    sample: {
      positions_scanned: a.scanned, positions_with_liquidity: a.positions_with_liquidity, owners: a.owner_count,
      largest_positions_read: a.ranges_read, owners_studied: a.chosen.length, owners_with_pnl: a.ranked.length, shown: lpers.length,
    },
    missing,
    message: lpers.length
      ? `Own study from chain + Meteora public data. "Top" = ${definition}. range_width_pct is in BINS; styles: tight ≤ ${TIGHT_MAX_BINS}, balanced ≤ ${BALANCED_MAX_BINS}, wide above.`
      : `No open LP${floor} other than this bot's own wallet was found in this pool.`,
    patterns: lpers.length ? {
      top_lper_count: lpers.length,
      study_mode: "chain_open_positions",
      ranked_by: a.ranked_by_pnl ? "pnl_per_deposit" : "open_liquidity",
      scan_incomplete: a.capped,
      candidate_count: a.ranked_by_pnl ? a.ranked.length : a.chosen.length,
      profitable_count: a.ranked_by_pnl ? list.filter((o) => o.results.pnl_per_deposit > 0).length : null,
      candidates_in_profit: a.ranked_by_pnl ? a.ranked.filter((o) => o.results.pnl_per_deposit > 0).length : null,
      candidates_avg_roi_pct: roundOrNull(avgOrNull(a.ranked.map((o) => o.results.pnl_per_deposit * 100))),
      pool_name: a.facts.name,
      active_position_count: a.positions_with_liquidity,
      owner_count: a.owner_count,
      avg_hold_hours: roundOrNull(avgOrNull(s("avg_hold_hours"))),
      avg_open_pnl_pct: roundOrNull(avgOrNull(s("avg_open_pnl_pct"))),
      avg_fee_percent: roundOrNull(avgOrNull(s("fee_pct_of_capital"))),
      avg_roi_pct: roundOrNull(avgOrNull(list.map((o) => (o.results?.pnl_per_deposit == null ? null : o.results.pnl_per_deposit * 100)))),
      best_open_pnl_pct: null,
      scalper_count: s("avg_hold_hours").some((h) => h != null) ? s("avg_hold_hours").filter((h) => h != null && h < 1).length : null,
      holder_count: s("avg_hold_hours").some((h) => h != null) ? s("avg_hold_hours").filter((h) => h != null && h >= 4).length : null,
      preferred_strategies: countValues(s("preferred_strategy").filter((v) => v !== "unknown")),
      preferred_range_styles: consensusStyles,
      largest_positions_median_width_bins: a.median_width,
      largest_positions_in_range_pct: a.in_range_pct,
      suggested_style: null,
    } : {},
    lpers,
  };
}
