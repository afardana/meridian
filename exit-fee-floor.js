// exit-fee-floor.js — floor and cache key for the exit priority fee (efficiency review S4,
// 2026-12-01). Leaf module: imports only rule-mode.js and node:crypto; no config read, no I/O
// except providerFeeEstimate(), which is given its fetch and URL by the caller.
//
// Today (tools/dlmm.js): an exit (label "close:…") is priced at p75 × exitPriorityFeeMultiplier of
// getRecentPrioritizationFees for the transaction's writable accounts, capped at
// maxExitPriorityFeeMicroLamports. Two gaps found by the review (90 closes, ten days):
//   1. an estimate of 0 adds NO compute-unit-price instruction (13 of 90 closes paid the base fee
//      only; their "Step 2 → SUCCESS" p90 was 20.9 s vs 12.7 s — 13 samples, a hint);
//   2. the 30 s fee cache is keyed on the FIRST writable account, which on these transactions is
//      the fee payer (the bot's wallet), so one entry serves every pool.
// exitPriorityFeeFloorMode (tx section): off (default, today exactly) | shadow (log what would
// change, change nothing, no extra request) | enforce (first attempt pays max(estimate, floor);
// the cache is keyed on the pool). An unknown value reads as shadow — it never enforces.
import crypto from "node:crypto";
import { modeFor } from "./rule-mode.js";

export const EXIT_FEE_FLOOR_DEFAULT = 10_000;   // µL/CU ≈ 0.000002 SOL on a 200,000-unit transaction
export const EXIT_FEE_FLOOR_MIN = 1_000;
export const EXIT_FEE_FLOOR_MAX = 100_000;
const EXIT_CAP_DEFAULT = 3_000_000;              // tools/dlmm.js's own fallback for the exit cap

/** True for a value update_config accepts as the floor (finite, 1,000 … 100,000 µL/CU). */
export function isValidExitFeeFloor(v) {
  if (v === null || v === undefined || v === "" || typeof v === "boolean") return false;
  const n = Number(v);
  return Number.isFinite(n) && n >= EXIT_FEE_FLOOR_MIN && n <= EXIT_FEE_FLOOR_MAX;
}

/**
 * The settings in force, from config.tx. mode: modeFor("exitPriorityFeeFloorMode") (absent → off,
 * unknown → shadow). floor: the configured value when valid, else 10,000; never above the exit
 * cap (min with maxExitPriorityFeeMicroLamports). Rounded to an integer.
 */
export function exitFeeFloorSettings(txCfg = {}) {
  const t = txCfg || {};
  const mode = modeFor("exitPriorityFeeFloorMode", t.exitPriorityFeeFloorMode);
  const capRaw = Number(t.maxExitPriorityFeeMicroLamports ?? EXIT_CAP_DEFAULT);
  const cap = Number.isFinite(capRaw) ? Math.max(0, capRaw) : EXIT_CAP_DEFAULT;
  const configured = isValidExitFeeFloor(t.exitPriorityFeeFloorMicroLamports)
    ? Math.round(Number(t.exitPriorityFeeFloorMicroLamports))
    : EXIT_FEE_FLOOR_DEFAULT;
  return { mode, floor: Math.min(configured, cap), cap, estimateShadow: t.exitPriorityFeeEstimateShadow === true };
}

/**
 * Pure: the first-attempt exit fee. `estimate` is what getDynamicPriorityFee returned (already
 * capped, or a stale cached value / 0 on a failed read). Returns
 *   { today, would, send, noPriceToday, changed }
 * today = the estimate as today's code uses it; would = max(estimate, floor) (floor ≤ cap, and an
 * estimate is never lowered — so would ≤ cap unless the estimate itself was above it, which
 * today's code would send too); send = would in enforce, else today.
 */
export function selectExitFee({ estimate, mode, floor }) {
  const e = Number.isFinite(Number(estimate)) ? Number(estimate) : 0;
  const f = Number.isFinite(Number(floor)) ? Math.max(0, Number(floor)) : 0;
  const would = Math.max(e, f);
  return {
    today: e,
    would,
    send: mode === "enforce" ? would : e,
    noPriceToday: e <= 0,
    changed: would !== e,
  };
}

/** Lower-hex discriminator of an Anchor instruction's data, or null. */
function discriminatorHex(data) {
  if (!data || data.length < 8) return null;
  return Buffer.from(data.subarray ? data.subarray(0, 8) : data.slice(0, 8)).toString("hex");
}

/**
 * From an Anchor IDL (the DLMM SDK's `IDL`): discriminator hex → index of the `lb_pair` account,
 * for every instruction that has one (60 of 76 in SDK 1.9.14: remove_liquidity*, claim_fee*,
 * close_position (v1), cancel_limit_order, rebalance_liquidity, …). close_position2 /
 * close_position_if_empty / close_limit_order_if_empty carry no lb_pair.
 */
export function buildLbPairIndexTable(idl) {
  const table = new Map();
  for (const ix of idl?.instructions ?? []) {
    const disc = Array.isArray(ix?.discriminator) ? Buffer.from(ix.discriminator).toString("hex") : null;
    if (!disc || disc.length !== 16) continue;
    const idx = (ix.accounts ?? []).findIndex((a) => a?.name === "lb_pair" || a?.name === "lbPair");
    if (idx >= 0) table.set(disc, idx);
  }
  return table;
}

/**
 * The pool cache key of a legacy Transaction: the lb_pair account of the first instruction of
 * the DLMM program whose discriminator is in `table` → { key: "pool:<lbPair>", source: "lb_pair",
 * account }. None (a transaction that only closes an empty position account, or the table could
 * not be built): a stable hash of the sorted writable accounts the fee read queries (`accounts`,
 * the same set the cached value answers for) → { key: "ws:<16 hex>", source: "writable_hash" }.
 */
export function exitFeePoolKey(tx, accounts, { programIds = [], table = null } = {}) {
  const programs = new Set((programIds || []).map(String));
  if (table && table.size && programs.size) {
    for (const ix of tx?.instructions ?? []) {
      if (!programs.has(String(ix?.programId))) continue;
      const idx = table.get(discriminatorHex(ix.data));
      if (idx == null) continue;
      const acct = ix.keys?.[idx]?.pubkey;
      if (acct) return { key: `pool:${acct.toString()}`, source: "lb_pair", account: acct.toString() };
    }
  }
  const sorted = (accounts || []).map((a) => a.toString()).sort();
  const hash = crypto.createHash("sha256").update(sorted.join(",")).digest("hex").slice(0, 16);
  return { key: `ws:${hash}`, source: "writable_hash", account: null };
}

const short = (s) => String(s ?? "").replace(/^(pool|ws):/, "").slice(0, 8);

/** The shadow log line (one per exit send). No secrets: account prefixes and numbers only. */
export function exitFeeFloorShadowLine({ sel, floor, todayKey, poolKey }) {
  return `exit fee floor (shadow): estimate ${sel.today} µL, floor ${floor} µL → would send max = ${sel.would} µL ` +
    `(today: ${sel.today} µL${sel.noPriceToday ? ", no price instruction" : ""}); ` +
    `cache key today=${short(todayKey)}, pool=${short(poolKey?.key)}${poolKey?.source === "writable_hash" ? " (writable-set hash)" : ""}`;
}

/** Pure: the provider's figure from a JSON-RPC answer, or null for anything unexpected. */
export function parseProviderEstimate(body) {
  const r = body?.result;
  const v = typeof r === "number" ? r : r?.priorityFeeEstimate;
  const n = Number(v);
  return v != null && Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
}

/**
 * Optional log-only comparison (exitPriorityFeeEstimateShadow): ONE JSON-RPC request to the
 * provider's `getPriorityFeeEstimate` (Helius). Request shape verified against the provider's
 * documentation page on 2026-12-01 (`params` = [{ accountKeys, options: { priorityLevel } }];
 * answer `result.priorityFeeEstimate`, µL/CU, possibly fractional → rounded). The page states no
 * credit cost or rate limit; the request goes by a direct fetch to RPC_URL, outside the
 * registered connection's telemetry, at the moment of the send — keep the key off unless
 * grading the estimate. Time-boxed, never throws. Resolves to a number (µL/CU) or null. The caller never awaits it before a send.
 */
export async function providerFeeEstimate({ url, accountKeys, fetchFn = globalThis.fetch, timeoutMs = 2000 } = {}) {
  if (!url || typeof fetchFn !== "function") return null;
  const ctrl = typeof AbortController === "function" ? new AbortController() : null;
  const timer = setTimeout(() => ctrl?.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetchFn(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0", id: "exit-fee-shadow", method: "getPriorityFeeEstimate",
        params: [{ accountKeys: (accountKeys || []).map(String), options: { priorityLevel: "High" } }],
      }),
      signal: ctrl?.signal,
    });
    if (!res || res.ok === false) return null;
    return parseProviderEstimate(await res.json());
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
