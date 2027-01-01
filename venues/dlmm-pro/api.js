// DLMM Pro's data API, mapped to the camelCase names tools/pnl.js and tools/dlmm.js read from a
// DLMM /pnl record. A field the API leaves out (or sends as null) is left out here too: never 0.
import { fetchWithDeadline } from "../../http-deadline.js";

export const PRO_API_BASE = "https://dlmm-pro.datapi.meteora.ag";
export const PRO_API_TIMEOUT_MS = 4000;
const PAGE_SIZE = 100;
const MAX_PAGES = 20;

async function getJson(path, { timeoutMs = PRO_API_TIMEOUT_MS, label, fetchImpl = null }) {
  const res = await fetchWithDeadline(`${PRO_API_BASE}${path}`, {}, { timeoutMs, label, fetchImpl });
  if (!res.ok) {
    const e = new Error(`${label}: HTTP ${res.status}`);
    e.status = res.status;
    throw e;
  }
  return res.json();
}

const num = (v) => (typeof v === "number" || (typeof v === "string" && v.trim() !== "")) && Number.isFinite(Number(v)) ? Number(v) : undefined;
const bool = (v) => (typeof v === "boolean" ? v : undefined);
const str = (v) => (typeof v === "string" && v ? v : undefined);
function clean(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) if (v !== undefined && v !== null) out[k] = v;
  return Object.keys(out).length ? out : undefined;
}
const token = (t) => t && clean({ amount: num(t.amount), usd: num(t.usd), amountSol: num(t.amount_sol) });
const totals = (t) => t && clean({
  tokenX: token(t.token_x), tokenY: token(t.token_y),
  total: t.total && clean({ usd: num(t.total.usd), sol: num(t.total.sol) }),
});
const ranges = (list) => Array.isArray(list)
  ? list.map((r) => clean({ lowerTickId: num(r.lower_tick_id), upperTickId: num(r.upper_tick_id), minPrice: num(r.min_price), maxPrice: num(r.max_price) }))
  : undefined;

/** One API row → the record; null for a row without a position address. */
export function mapProPosition(row) {
  if (!str(row?.position_address)) return null;
  const u = row.unrealized_pnl;
  return clean({
    venue: "dlmm_pro",
    positionAddress: row.position_address,
    poolAddress: str(row.pool_address),
    nftMint: str(row.nft_mint),
    owner: str(row.owner),
    tokenX: str(row.token_x),
    tokenY: str(row.token_y),
    isClosed: bool(row.is_closed),
    createdAt: num(row.created_at), // unix seconds, as in a DLMM record
    closedAt: num(row.closed_at),
    updatedAt: num(row.updated_at),
    openingRanges: ranges(row.opening_ranges),
    currentRanges: ranges(row.current_ranges),
    isOutOfRange: bool(row.out_of_range),
    pnlUsd: num(row.pnl_usd),
    pnlSol: num(row.pnl_sol),
    pnlPctChange: num(row.pnl_pct_change),
    pnlUsdPctChange: num(row.pnl_pct_change),
    pnlSolPctChange: num(row.pnl_sol_pct_change),
    feePerTvl24h: num(row.fee_per_tvl_24h),
    allTimeDeposits: totals(row.all_time_deposits),
    allTimeWithdrawals: totals(row.all_time_withdrawals),
    allTimeFees: totals(row.all_time_fees),
    unrealizedPnl: u && clean({
      balances: num(u.balances), balancesSol: num(u.balances_sol),
      balanceTokenX: token(u.balance_token_x), balanceTokenY: token(u.balance_token_y),
      unclaimedFeeTokenX: token(u.unclaimed_fee_token_x), unclaimedFeeTokenY: token(u.unclaimed_fee_token_y),
    }),
    hasLockedLiquidity: bool(row.locked_liquidity?.has_locked_liquidity),
  });
}

/**
 * A wallet's positions in one pool → array of records. status: open | closed | all.
 * Throws on any failure, also of a later page: a partial list would read as "closed" for the rest.
 */
export async function fetchProPositions({ wallet, pool, status = "all", timeoutMs, fetchImpl }) {
  const out = [];
  for (let page = 1; ; page++) {
    const body = await getJson(
      `/wallets/${encodeURIComponent(wallet)}/positions/pools/${encodeURIComponent(pool)}?status=${encodeURIComponent(status)}&page=${page}&page_size=${PAGE_SIZE}`,
      { timeoutMs, label: "DLMM Pro positions", fetchImpl },
    );
    if (!Array.isArray(body?.data)) throw new Error("DLMM Pro positions: malformed answer");
    const rows = body.data.map(mapProPosition);
    if (rows.includes(null)) throw new Error("DLMM Pro positions: a row without a position address");
    out.push(...rows);
    const pages = num(body.pages);
    if (pages === undefined && rows.length >= PAGE_SIZE) throw new Error("DLMM Pro positions: a full page without a page count");
    if (page >= (pages ?? 1)) return out;
    if (page >= MAX_PAGES) throw new Error(`DLMM Pro positions: more than ${MAX_PAGES} pages`);
  }
}

/** Has a record its three SOL totals? Without them it has no basis, and missing must never count as zero. */
export const hasProTotals = (r) => [r?.allTimeDeposits, r?.allTimeWithdrawals, r?.allTimeFees].every((t) => Number.isFinite(t?.total?.sol));

/** The closed record of one position, or null while the API does not list it as closed with its totals. */
export async function fetchProClosedRecord({ wallet, pool, position, timeoutMs, fetchImpl }) {
  const list = await fetchProPositions({ wallet, pool, status: "closed", timeoutMs, fetchImpl });
  return list.find((r) => r.positionAddress === position && r.isClosed === true && hasProTotals(r)) ?? null;
}

/** One pool row → the fields the bot uses, whole-token prices; USD and percent as the API gives them. */
export function mapProPool(row) {
  if (!str(row?.address)) return null;
  const side = (t) => t && clean({
    mint: str(t.address), symbol: str(t.symbol), name: str(t.name), decimals: num(t.decimals), price: num(t.price),
    holders: num(t.holders), marketCap: num(t.market_cap),
  });
  const windows = (w) => w && clean(Object.fromEntries(Object.entries(w).map(([k, v]) => [k, num(v)])));
  return clean({
    venue: "dlmm_pro",
    address: row.address,
    name: str(row.name),
    tokenX: side(row.token_x),
    tokenY: side(row.token_y),
    tvl: num(row.tvl),
    price: num(row.current_price),
    tickCurrentId: num(row.tick_current_id),
    tickSpacing: num(row.pool_config?.tick_spacing),
    baseFeePct: num(row.pool_config?.base_fee_pct),
    dynamicFeePct: num(row.dynamic_fee_pct),
    collectFeeMode: num(row.pool_config?.collect_fee_mode),
    isActivated: bool(row.pool_config?.is_activated),
    swapEnabled: bool(row.swap_enabled),
    addLiquidityEnabled: bool(row.add_liquidity_enabled),
    removeLiquidityEnabled: bool(row.remove_liquidity_enabled),
    volume: windows(row.volume),
    fees: windows(row.fees),
    feeTvlRatio: windows(row.fee_tvl_ratio),
    createdAtMs: num(row.created_at), // milliseconds here, unlike a position row
    isBlacklisted: bool(row.is_blacklisted),
    launchpad: str(row.launchpad),
  });
}

/** Pool row, or null when the API answers 404. Throws on any other failure. */
export async function fetchProPool({ pool, timeoutMs, fetchImpl }) {
  try {
    return mapProPool(await getJson(`/pools/${encodeURIComponent(pool)}`, { timeoutMs, label: "DLMM Pro pool", fetchImpl }));
  } catch (e) {
    if (e.status === 404) return null;
    throw e;
  }
}
