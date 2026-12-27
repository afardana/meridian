/**
 * same-token-pool.js — which pool of a token is admitted when several are eligible
 * (2026-12-28, operator: "The pool selection with the same token should always opt for the one
 * with the highest percentage of fees"). Leaf (rule-mode.js only).
 *
 * Fee percentage = `fee_pct` of the discovery row, carried unchanged by condensePool: the pool's
 * BASE fee tier in percent (3 = 3 %). The volatility-driven part is another field
 * (`dynamic_fee_pct`) and is not used. A missing or unreadable tier counts as the lowest.
 *
 * screening.sameTokenPoolPreference:
 *   fee_pct (default, absent, unknown) — highest fee tier among the token's eligible pools,
 *     whatever their lane; equal tiers keep the older order (lane, then 24h-equivalent fee rate).
 *   fee_rate — the older order only (behaviour before 2026-12-28).
 */
import { modeFor } from "./rule-mode.js";

export const SAME_TOKEN_POOL_PREFERENCES = Object.freeze(["fee_pct", "fee_rate"]);

export function sameTokenPreference(screening) {
  return modeFor("sameTokenPoolPreference", screening?.sameTokenPoolPreference);
}

/** The pool's base fee tier in percent, or null. Reads condensed and raw discovery rows. */
export function feeTierPct(pool) {
  const raw = pool?.fee_pct;
  if (typeof raw !== "number" && (typeof raw !== "string" || !raw.trim())) return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/** `list` (survivors in the older order) with the highest fee tier first; stable, so ties keep it. */
export function byFeeTier(list) {
  return [...list].sort((a, b) => (feeTierPct(b.pool) ?? -1) - (feeTierPct(a.pool) ?? -1));
}

const pct = (n) => (n == null ? "?" : String(Number(n.toFixed(4))));

/** Candidate-block line, or null when the token had one eligible pool. */
export function poolChoiceLine(pool) {
  const c = pool?._poolChoice;
  if (!c) return null;
  const others = Array.isArray(c.others) ? c.others : [];
  const dropped = Array.isArray(c.dropped) ? c.dropped : [];
  if (!others.length && !dropped.length) return null;
  const chosen = others.length
    ? `${pct(feeTierPct(pool))} % fee tier chosen over ${others.length} other pool(s) of this token (fee tiers ${others.map((o) => `${pct(o.fee_pct)} %`).join(", ")})`
    : `${pct(feeTierPct(pool))} % fee tier`;
  return `pool choice: ${chosen}${dropped.map((d) => `; the ${pct(d.fee_pct)} % pool was dropped (${d.reason})`).join("")}`;
}

/**
 * Best conviction score among the chosen pool and the token's other eligible pools. The degen
 * score is a per-pool reading used as a yes / no on the TOKEN (lone candidate, opportunity
 * trigger): without this, choosing the higher tier could lose a token its other pool qualified.
 */
export function tokenBestScore(pool, scoreOf) {
  const own = scoreOf(pool);
  const others = (pool?._poolChoice?.others || []).map((o) => Number(o.degen_score)).filter(Number.isFinite);
  return Math.max(own, ...others);
}

// ── Last admission's eligible pools, for one log line at deploy time (no request) ────────────
export const ELIGIBLE_POOLS_TTL_MS = 15 * 60_000;
let _eligible = { at: 0, byMint: new Map() };

export function noteEligiblePools(pools, now = Date.now()) {
  const byMint = new Map();
  for (const p of pools || []) {
    const mint = p?.base?.mint, fee = feeTierPct(p);
    if (!mint || !p.pool || fee == null) continue;
    if (!byMint.has(mint)) byMint.set(mint, []);
    byMint.get(mint).push({ pool: p.pool, fee_pct: fee });
  }
  _eligible = { at: now, byMint };
}

/** The text of the deploy-time note when a higher-fee pool of the token was eligible, else null. */
export function higherFeePoolNote({ name, mint, pool, feePct }, now = Date.now()) {
  if (!mint || feePct == null || now - _eligible.at > ELIGIBLE_POOLS_TTL_MS) return null;
  const best = Math.max(-1, ...(_eligible.byMint.get(mint) || []).filter((o) => o.pool !== pool).map((o) => o.fee_pct));
  if (!(best > feePct)) return null;
  return `[POOL_FEE_PREF] ${name}: deploying into the ${pct(feePct)} % pool while an eligible ${pct(best)} % pool of the same token exists`;
}
