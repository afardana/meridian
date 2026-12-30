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
 *
 * screening.txFloorScope (2026-12-29): whether the trades-per-minute floor is judged on the token's pools
 * together (token, default) or on each pool alone (pool, behaviour before).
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

// ── Trades per minute: judged on the token (2026-12-29, operator) ────────────────────────────
// A high fee tier earns the same fees with fewer swaps, so a floor per pool removed the very pools the
// preference above asks for (2027-SOL: 0.48 a minute in the 5 % pool, 2.7 in the 1 % one, fees / TVL equal).
// The floor asks whether the token trades: exits and exit swaps route through its whole market.
export const TX_FLOOR_SCOPES = Object.freeze(["token", "pool"]);
export const txFloorScope = (screening) => modeFor("txFloorScope", screening?.txFloorScope);

/**
 * Swaps a minute a pool must have itself before the token's other pools count for it (12 an hour; a rate over
 * rateMinutes, like the floor). Without it a pool nobody trades in would win on its fee tier alone.
 */
export const MIN_OWN_TX_PER_MIN = 0.2;

/** Map mint → Map pool address → tx/min. `readOf(row)` → { mint, pool, tx } or null (row not counted). */
export function collectTokenTx(rows, readOf) {
  const byMint = new Map();
  for (const row of rows || []) {
    const r = readOf(row);
    if (!r?.mint || !r.pool || typeof r.tx !== "number" || !(r.tx >= 0 && r.tx < Infinity)) continue;
    if (!byMint.has(r.mint)) byMint.set(r.mint, new Map());
    const pools = byMint.get(r.mint);
    if (!pools.has(r.pool)) pools.set(r.pool, r.tx);
  }
  return byMint;
}

/**
 * The token's figure for one of its pools: that pool's own reading plus those of the token's OTHER pools.
 * → { own, token, pools, thin? } or null: no other pool counted, or no reading of its own (never vouched for).
 * thin: under MIN_OWN_TX_PER_MIN (compared at two decimals, the rounding of a candidate row).
 */
export function tokenTxOf(byMint, { mint, pool, own }) {
  if (typeof own !== "number" || !(own >= 0 && own < Infinity)) return null;
  const others = [...(byMint?.get(mint) ?? [])].filter(([address]) => address !== pool);
  if (!others.length) return null;
  const sum = others.reduce((s, [, tx]) => s + tx, own);
  return { own, token: Math.round(sum * 1e6) / 1e6, pools: others.length + 1, ...(Math.round(own * 100) / 100 < MIN_OWN_TX_PER_MIN ? { thin: true } : {}) };
}

/** Whether that figure carries the pool over the floor: the token trades enough and the pool takes part. */
export const passesOnToken = (t, floor) => !!t && !t.thin && t.token >= floor;

/**
 * What the last admissions counted, for the deploy check (in memory). Each reading has its own time and is
 * replaced only by a newer one of the same pool: a search with a failed page must not erase the others. Kept as
 * long as the eligible pools below, so the two never disagree about what is known.
 */
export const TOKEN_TX_TTL_MS = 15 * 60_000;
let _noted = { timeframe: null, byMint: new Map() }; // mint → pool → { tx, at }
const freshAt = (at, now) => now - at >= 0 && now - at <= TOKEN_TX_TTL_MS;

export function noteTokenTx(byMint, timeframe, now = Date.now()) {
  if (!byMint?.size) return;
  if (_noted.timeframe !== timeframe) _noted = { timeframe, byMint: new Map() };
  for (const [mint, pools] of byMint) {
    if (!_noted.byMint.has(mint)) _noted.byMint.set(mint, new Map());
    for (const [pool, tx] of pools) _noted.byMint.get(mint).set(pool, { tx, at: now });
  }
  for (const [mint, pools] of _noted.byMint) {
    for (const [pool, r] of pools) if (!freshAt(r.at, now)) pools.delete(pool);
    if (!pools.size) _noted.byMint.delete(mint);
  }
}

/**
 * For the deploy check: { known, figure }. known = another pool of the token has a noted reading;
 * figure = tokenTxOf with the pool's own part being the caller's fresh reading, or null.
 */
export function notedTokenTx({ mint, pool, own, screening }, now = Date.now()) {
  const noted = _noted.timeframe === screening?.timeframe ? _noted.byMint.get(mint) : null;
  const pools = new Map([...(noted ?? [])].filter(([, r]) => freshAt(r.at, now)).map(([address, r]) => [address, r.tx]));
  return { known: [...pools.keys()].some((address) => address !== pool), figure: tokenTxOf(new Map([[mint, pools]]), { mint, pool, own }) };
}

export function _resetTokenTxForTests() { _noted = { timeframe: null, byMint: new Map() }; }

const two = (n) => String(Number(Number(n).toFixed(2)));
/** "tx/min 0.48 here, 4.56 token" */
export const tokenTxText = (own, token) => `tx/min ${two(own)} here, ${two(token)} token`;

/** Candidate-block line, or null when the token had one eligible pool and passed on its own trades. */
export function poolChoiceLine(pool) {
  const c = pool?._poolChoice ?? {}, tx = pool?._tokenTx;
  const others = Array.isArray(c.others) ? c.others : [];
  const dropped = Array.isArray(c.dropped) ? c.dropped : [];
  if (!others.length && !dropped.length && !tx) return null;
  const chosen = others.length
    ? `${pct(feeTierPct(pool))} % fee tier chosen over ${others.length} other pool(s) of this token (fee tiers ${others.map((o) => `${pct(o.fee_pct)} %`).join(", ")})`
    : `${pct(feeTierPct(pool))} % fee tier`;
  return `pool choice: ${chosen}${dropped.map((d) => `; the ${pct(d.fee_pct)} % pool was dropped (${d.reason})`).join("")}${tx ? `; ${tokenTxText(tx.own, tx.token)} ≥ ${tx.min}` : ""}`;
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

// ── Pools the deploy check refused on a threshold of their own (in memory; decline-store.js keeps a copy for a restart) ──
export const DEPLOY_REFUSAL_TTL_MS = 30 * 60_000;
const DEPLOY_REFUSAL_MAX = 100;
const _refused = new Map(); // pool → { at, reason }
let _onRefusal = null;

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
  _onRefusal?.();
  if (now - _eligible.at > ELIGIBLE_POOLS_TTL_MS) return null;
  const pools = _eligible.byMint.get(mint) || [];
  if (!pools.some((o) => o.pool !== pool && !deployRefusalOf(o.pool, now))) return null;
  const fee = feePct ?? pools.find((o) => o.pool === pool)?.fee_pct;
  return `[POOL_FEE_PREF] ${name}: the ${fee == null ? "" : `${pct(fee)} % `}pool was refused at deploy (${reason}) — using the token's next eligible pool for 30 min`;
}

/** For decline-store.js: the marks as [pool, { at, reason }], put back after a restart, and told of each new one. */
export const deployRefusalEntries = () => [..._refused];
export function restoreDeployRefusals(entries) { for (const [pool, e] of entries) _refused.set(pool, e); }
export function onDeployRefusal(fn) { _onRefusal = fn; }

export function _resetDeployRefusalsForTests() { _refused.clear(); _onRefusal = null; }
