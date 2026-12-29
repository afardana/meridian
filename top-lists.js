// top-lists.js — which of Meteora's Top Performers lists the screening reads (2026-12-29, operator: "add the
// 1-hour and 2-hour lists"). Pure: no I/O, no config import.
//
// The 24h list was the only one until then and keeps its own rules (first rows as they come, no token-age
// limit, no −20 % price-fall rule). The 1h and 2h lists are what the site shows; their pools get the limits
// every other candidate has.

import { LANE_LIST_FILTER, LANE_LIST_PAGE_SIZE } from "./fresh-lane.js";

export const TOP_WINDOWS = Object.freeze(["1h", "2h", "24h"]);

const parts = (raw) => (Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(",") : []).map((x) => (typeof x === "string" ? x.trim() : null)).filter((x) => x !== "");

/** topPerformersWindows as stored: a list or "1h,2h"; absent → all three; unknown entries are left out. */
export function parseTopWindows(raw) {
  if (raw === undefined || raw === null) return [...TOP_WINDOWS];
  const named = parts(raw);
  return TOP_WINDOWS.filter((w) => named.includes(w));
}

/** The lists in force; none while topPerformersEnabled is false. */
export const topWindows = (screening = {}) => (screening.topPerformersEnabled === false ? [] : parseTopWindows(screening.topPerformersWindows));

/** For update_config: the value to store, or null when an entry is not one of the three (a typo is refused). */
export function topWindowsInput(raw) {
  if (!Array.isArray(raw) && typeof raw !== "string") return null;
  return parts(raw).every((x) => TOP_WINDOWS.includes(x)) ? parseTopWindows(raw) : null;
}

/** "1h,2h,24h": the settings menu's form. */
export const topWindowsText = (raw) => parseTopWindows(raw).join(",");

/**
 * The site's own list request for `window` ("Top Performers · DLMM"), narrowed by the limits every other
 * candidate is fetched with (`limits`, filter clauses): so the first rows are pools the bot could take.
 * The joined filter goes as ONE encoded value; sent raw the API answers 400.
 */
export function topListUrl(base, window, limits = []) {
  return `${base}/pools?page_size=${LANE_LIST_PAGE_SIZE}&timeframe=${window}&category=top&filter_by=${encodeURIComponent([LANE_LIST_FILTER, ...limits].join("&&"))}`;
}

/**
 * Is the token's age inside [minHours, maxHours]? An unknown or future creation time is not. Checked on
 * the row as well: the server's filter alone would trust a row without the field.
 */
export function tokenAgeAllowed(createdAt, { minHours = null, maxHours = null }, now = Date.now()) {
  const h = createdAt == null ? NaN : (now - Number(createdAt)) / 3_600_000;
  return h >= Math.max(0, Number(minHours) || 0) && (maxHours == null || h <= Number(maxHours));
}

/**
 * One entry per pool over the lists: { pool_address, row, window, lists, from24h, fee24h }. `row` comes from
 * the list whose window is the screening window, else from the shortest one; fee24h = fee/TVL (%) on the 24h list.
 */
export function mergeTopLists(lists, timeframe) {
  const rank = (w) => (w === timeframe ? -1 : TOP_WINDOWS.indexOf(w));
  const byPool = new Map(), fee24h = new Map();
  for (const { window, rows } of [...lists].sort((a, b) => rank(a.window) - rank(b.window))) {
    for (const row of rows) {
      const fee = row.fee_active_tvl_ratio;
      if (window === "24h" && fee != null && Number.isFinite(Number(fee))) fee24h.set(row.pool_address, Number(fee));
      const e = byPool.get(row.pool_address);
      if (e) e.lists.push(window);
      else byPool.set(row.pool_address, { pool_address: row.pool_address, row, window, lists: [window] });
    }
  }
  return [...byPool.values()].map((e) => ({ ...e, lists: TOP_WINDOWS.filter((w) => e.lists.includes(w)), from24h: e.lists.includes("24h"), fee24h: fee24h.get(e.pool_address) ?? null }));
}

// Where a pool was last listed, for the deploy's record: pool → { lists, only, at }.
const SEEN_TTL_MS = 30 * 60_000;
const _seen = new Map();
export function noteTopSource(pool, lists, only, now = Date.now()) {
  _seen.set(pool, { lists, only, at: now });
  if (_seen.size > 300) for (const [k, v] of _seen) if (now - v.at > SEEN_TTL_MS) _seen.delete(k);
}
/** { lists, only } of a pool listed in the last 30 minutes, else null. only = no other feed had it, the 24h list included. */
export function topSourceOf(pool, now = Date.now()) {
  const v = _seen.get(pool);
  return v && now - v.at <= SEEN_TTL_MS ? { lists: [...v.lists], only: v.only } : null;
}

/** Fields on the position and the perf record; absent for a pool on no list. */
export function topSourceFields(src) {
  const lists = TOP_WINDOWS.filter((w) => Array.isArray(src?.lists) && src.lists.includes(w));
  return lists.length ? { top_lists: lists, top_lists_only: src.only === true } : {};
}

/** Candidate-block line; null without a list. */
export const topListsLine = (lists) => (lists?.length ? `  top performers: ${lists.join(", ")}` : null);
