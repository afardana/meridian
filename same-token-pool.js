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

/**
 * `list` (survivors in the older order) with the highest fee tier first; stable, so ties keep it.
 * A pool the deploy check refused in the last 30 min goes behind the token's other pools (it is
 * still taken when it is the only one, so no token is lost).
 */
export function byFeeTier(list, now = Date.now()) {
  const late = (sv) => (deployRefusalOf(sv.pool?.pool, now) ? 1 : 0);
  return [...list].sort((a, b) => late(a) - late(b) || (feeTierPct(b.pool) ?? -1) - (feeTierPct(a.pool) ?? -1));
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
  return bestScoreOf(pool, scoreOf).score;
}

function bestScoreOf(pool, scoreOf) {
  let best = { score: scoreOf(pool), from: null };
  for (const o of pool?._poolChoice?.others || []) {
    const score = Number(o.degen_score);
    if (Number.isFinite(score) && score > best.score) best = { score, from: o };
  }
  return best;
}

/** "12.0", or, when another pool of the token gave the score: whose it is, and the chosen pool's own. */
export function tokenScoreText(pool, scoreOf) {
  const { score, from } = bestScoreOf(pool, scoreOf);
  if (!from) return score.toFixed(1);
  return `${score.toFixed(1)} (from the token's ${pct(from.fee_pct)} % pool ${String(from.pool).slice(0, 8)}; the chosen ${pct(feeTierPct(pool))} % pool's own ${scoreOf(pool).toFixed(1)})`;
}

// ── Last admission's eligible pools, for one log line at deploy time (no request) ────────────
export const ELIGIBLE_POOLS_TTL_MS = 15 * 60_000;
let _eligible = { at: 0, byMint: new Map() };

export function noteEligiblePools(pools, now = Date.now()) {
  const byMint = new Map();
  for (const p of pools || []) {
    const mint = p?.base?.mint, fee = feeTierPct(p);
    if (!mint || !p.pool) continue;
    if (!byMint.has(mint)) byMint.set(mint, []);
    byMint.get(mint).push({ pool: p.pool, fee_pct: fee });
  }
  _eligible = { at: now, byMint };
}

/** The text of the deploy-time note when a higher-fee pool of the token was eligible, else null. */
export function higherFeePoolNote({ name, mint, pool, feePct }, now = Date.now()) {
  if (!mint || feePct == null || now - _eligible.at > ELIGIBLE_POOLS_TTL_MS) return null;
  const best = Math.max(-1, ...(_eligible.byMint.get(mint) || []).filter((o) => o.pool !== pool && !deployRefusalOf(o.pool, now)).map((o) => o.fee_pct ?? -1));
  if (!(best > feePct)) return null;
  return `[POOL_FEE_PREF] ${name}: deploying into the ${pct(feePct)} % pool while an eligible ${pct(best)} % pool of the same token exists`;
}

// ── Pools the deploy check refused on a threshold of their own (in memory, lost on restart) ──
export const DEPLOY_REFUSAL_TTL_MS = 30 * 60_000;
const DEPLOY_REFUSAL_MAX = 100;
const _refused = new Map(); // pool → { at, reason }

/** The live refusal of a pool, { at, reason }, or null. */
export function deployRefusalOf(pool, now = Date.now()) {
  const r = pool ? _refused.get(pool) : null;
  if (!r) return null;
  if (now - r.at < DEPLOY_REFUSAL_TTL_MS) return r;
  _refused.delete(pool);
  return null;
}

/**
 * Remember a pool-specific refusal. Returns the log line when the last admission had another
 * eligible, not refused pool of the token, else null (nothing to switch to).
 */
export function noteDeployRefusal({ name, pool, mint, feePct, reason }, now = Date.now()) {
  if (!pool) return null;
  _refused.delete(pool); // re-insert: oldest first
  _refused.set(pool, { at: now, reason: String(reason) });
  if (_refused.size > DEPLOY_REFUSAL_MAX) _refused.delete(_refused.keys().next().value);
  if (now - _eligible.at > ELIGIBLE_POOLS_TTL_MS) return null;
  const pools = _eligible.byMint.get(mint) || [];
  if (!pools.some((o) => o.pool !== pool && !deployRefusalOf(o.pool, now))) return null;
  const fee = feePct ?? pools.find((o) => o.pool === pool)?.fee_pct;
  return `[POOL_FEE_PREF] ${name}: the ${fee == null ? "" : `${pct(fee)} % `}pool was refused at deploy (${reason}) — using the token's next eligible pool for 30 min`;
}

export function _resetDeployRefusalsForTests() { _refused.clear(); }
