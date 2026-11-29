/**
 * Liquidity gate on the TVL exit (2026-11-29, operator: "This is unacceptable. Please make the
 * ultimate solution to prevent this from happening again.").
 *
 * Fortnite2-SOL 3gXtmFW3 (operator, on HOLD, ◎1.79, token 2 h old, entry TVL $11,844) was closed by
 * the TVL exit at the low of a dump: the pool's USD TVL fell under $10K because the token it holds
 * fell, 1h turnover ≥ 2× is the normal state of a fresh token in an $8K pool, and the loss leg is
 * the price again — every part of the proof was one price move. A rug is liquidity being PULLED
 * (yunus: "market makers get tired of holding the floor"). So the TVL exit may close only when
 * the pool's liquidity has measurably left, by a measure a price move cannot lower.
 *
 * The measure: the pool's reserves (X base, Y quote, whole tokens) valued at a FIXED reference
 * price P0 (quote per base = the active-bin price when the reference was taken):
 *   C(t) = Y(t) + X(t) × P0
 * A DLMM bin i holds liquidity L_i = y_i + x_i × p_i at its own price p_i; trading only moves a bin
 * along that line. Valued at P0 the bin is worth L_i + x_i × (P0 − p_i), which is smallest in the
 * state the bin had when the active price WAS P0 (bins under P0 all quote, bins over P0 all base,
 * the active bin at P0 itself any mix). So trading can only RAISE C relative to C(t0) and fees only
 * add to it; C(t) < C(t0) needs tokens to leave the reserves — LP withdrawals (or fee claims, see
 * "not covered" in CLAUDE.md). The wallet's own share (liquidity + unclaimed fees of EVERY scan row
 * of this wallet in the pool — the position and its siblings) is taken out of both sides, so its
 * own top-ups / withdrawals / claims / sibling closes do not count. A reading is `unknown` when the
 * other liquidity at the reference is under 25 % of the own share's value (the wallet dominates).
 * The reference is re-taken once ≥ 60 s later and the lower L0 kept; a degenerate one is taken
 * afresh once other liquidity clears the bound.
 *
 * Reference (once per position, `tvl_floor_liquidity_ref`): reserves + own amounts + P0 + L0.
 * Verdict per usable below-minimum reading of the TVL streak: R = L(t) / L0 at P0;
 *   left   R ≤ (100 − leftPct) / 100
 *   stayed R above it
 *   unknown no reference / degenerate reference / on-chain read unavailable / own amounts unknown.
 * Streak (`tvl_floor_exit.liquidity`, inside the TVL streak): left +1 (< 60 s apart merge, a gap
 * > 30 min restarts), stayed → 0, unknown → unchanged; a corrupt stored streak counts as none.
 * Gate satisfied when the streak has ≥ 2 readings ≥ 60 s apart AND this reading is `left`.
 *
 * Leaf module (imports only rule-mode.js): pure functions, no I/O. The invalid-value warning goes
 * through a registered `warn` callback (config.js registers the logger).
 */

import { modeFor } from "./rule-mode.js";

export const TVL_LIQUIDITY_MODES = Object.freeze(["off", "shadow", "enforce"]);
export const TVL_LIQUIDITY_DEFAULTS = Object.freeze({ leftPct: 50 });
/** Readings of `left` the gate needs (the current one included), each ≥ the spacing apart. */
export const TVL_LIQUIDITY_MIN_READINGS = 2;
/** Two readings closer than this are one (same rule as the TVL and distress streaks). */
export const TVL_LIQUIDITY_MIN_SPACING_MS = 60_000;
/** A gap longer than this between two counted `left` readings starts the streak over. */
export const TVL_LIQUIDITY_MAX_GAP_MS = 30 * 60_000;
/** Other liquidity at the reference under this many quote units (SOL) = a pool that is essentially this position. */
export const TVL_LIQUIDITY_DEGENERATE_QUOTE = 0.05;
/** New references / re-takes read per management cycle (each read capped like the TVL exit's own). */
export const TVL_LIQUIDITY_REFS_PER_CYCLE = 2;
/**
 * Other-LP liquidity at the reference under this share of the wallet's own value at P0 (all its
 * positions in the pool) = the wallet dominates the pool: the own amounts (scan row) and the
 * reserves (a later read) are seconds apart, so the ratio would be noise → degenerate / unknown.
 */
export const TVL_LIQUIDITY_DOMINANCE_FRAC = 0.25;
/** A reference is re-taken once, at least this long after it was taken (review 2026-11-29). */
export const TVL_LIQUIDITY_RETAKE_MIN_MS = 60_000;

// key → [config field, validator, description for the warning, reader (literal property name:
// scripts/lint_config_keys.js finds the user-config key config.js reads through it)].
const NUM_KEYS = Object.freeze({
  tvlFloorExitLiquidityLeftPct: ["leftPct", (v) => v >= 10 && v <= 90, "10 … 90", (m) => m?.tvlFloorExitLiquidityLeftPct],
});
export const TVL_LIQUIDITY_NUMERIC_KEYS = Object.freeze(Object.keys(NUM_KEYS));

const fin = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
function strictNumber(raw) {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
  if (typeof raw === "string" && raw.trim() !== "") { const n = Number(raw); return Number.isFinite(n) ? n : null; }
  return null;
}

/** The accepted range of a numeric liquidity key as the validator states it ("10 … 90"), or null. */
export function tvlLiquidityRangeText(key) {
  return NUM_KEYS[key]?.[2] ?? null;
}

/** Is `raw` a valid stored value for `key`? (update_config validation uses this.) */
export function isValidTvlLiquidityValue(key, raw) {
  if (key === "tvlFloorExitLiquidityMode") return TVL_LIQUIDITY_MODES.includes(raw);
  const k = NUM_KEYS[key];
  if (!k) return false;
  const n = strictNumber(raw);
  return n != null && k[1](n);
}

const _warned = new Set();
let _defaultWarn = null;
/** The warning sink used when a call passes none (config.js registers the logger once). */
export function setTvlLiquidityWarn(fn) { _defaultWarn = typeof fn === "function" ? fn : null; }
/**
 * The gate's settings from config.management (or a raw user-config object — config.js load and hot
 * reload both go through here). Mode: absent → enforce; any value outside off|shadow|enforce →
 * enforce (rule-mode.js spec: the gate only removes closes). leftPct: absent → 50; present and in
 * 10 … 90 → that value; anything else → 50 with one `warn(message)` per process per value.
 */
export function tvlFloorLiquidityConfig(mgmt = {}, { warn = _defaultWarn } = {}) {
  const out = { mode: modeFor("tvlFloorExitLiquidityMode", mgmt?.tvlFloorExitLiquidityMode), ...TVL_LIQUIDITY_DEFAULTS };
  for (const [key, [field, ok, desc, read]] of Object.entries(NUM_KEYS)) {
    const raw = read(mgmt);
    if (raw === undefined) continue;
    const n = strictNumber(raw);
    if (n != null && ok(n)) { out[field] = n; continue; }
    if (typeof warn === "function") {
      let shown;
      try { shown = JSON.stringify(raw); } catch { shown = String(raw); }
      if (shown === undefined) shown = String(raw);
      const id = `${key}=${shown}`;
      if (!_warned.has(id)) {
        _warned.add(id);
        try { warn(`[TVL_FLOOR_EXIT] ${key} ${shown} is invalid (${desc} expected) — using the default ${TVL_LIQUIDITY_DEFAULTS[field]}`); } catch { /* never breaks the reader */ }
      }
    }
  }
  return out;
}

/** The ratio R at or under which a reading is `left`. */
export const leftRatioOf = (cfg = TVL_LIQUIDITY_DEFAULTS) => (100 - ({ ...TVL_LIQUIDITY_DEFAULTS, ...(cfg || {}) }).leftPct) / 100;

/**
 * The position's own amounts in the pool's reserves, from the scan row: liquidity + unclaimed fees
 * (whole tokens). Fees sit in the reserves until claimed, so a claim would otherwise read as
 * liquidity leaving. Both liquidity and fee amounts must be present (RPC valuation rows carry them;
 * Meteora-API fallback rows do not) — never guessed, never silently 0.
 */
export function ownAmountsFromRow(row) {
  const lx = fin(row?.liq_x_amount), ly = fin(row?.liq_y_amount);
  const fx = fin(row?.fee_x_amount_raw) ?? fin(row?.fee_x_amount);
  const fy = fin(row?.fee_y_amount_raw) ?? fin(row?.fee_y_amount);
  if (lx == null || ly == null) return { ok: false, reason: "the position's token amounts are not in the scan row" };
  if (fx == null || fy == null) return { ok: false, reason: "the position's fee amounts are not in the scan row" };
  if (lx < 0 || ly < 0 || fx < 0 || fy < 0) return { ok: false, reason: "a negative position amount" };
  return { ok: true, x: lx + fx, y: ly + fy };
}

/**
 * The wallet's own share of the reserves: the sum of ownAmountsFromRow over EVERY scan row of this
 * wallet in the pool (the position and its same-pool siblings). One row without usable amounts →
 * not ok (a sibling's liquidity would otherwise count as other LPs, and its close as LPs leaving).
 */
export function ownAmountsFromRows(rows) {
  const list = dedupeRows(Array.isArray(rows) ? rows : [rows]);
  if (!list.length) return { ok: false, reason: "no scan row for this position" };
  let x = 0, y = 0;
  for (const r of list) {
    const o = ownAmountsFromRow(r);
    if (!o.ok) return { ok: false, reason: list.length > 1 ? `${o.reason} (position ${String(r?.position ?? "?").slice(0, 8)})` : o.reason };
    x += o.x; y += o.y;
  }
  return { ok: true, x, y, positions: list.length };
}
/** ownAmountsFromRows with a row listed twice (same `position`) counted once. */
function dedupeRows(list) {
  const seen = new Set();
  return list.filter((r) => { const k = r?.position; if (k == null) return true; if (seen.has(k)) return false; seen.add(k); return true; });
}

/** own (precomputed, { ok, x, y }) > rows > row. */
function ownFrom({ own = null, rows = null, row = null }) {
  if (own && typeof own === "object") return own.ok === true && fin(own.x) != null && fin(own.y) != null ? own : { ok: false, reason: own.reason || "own amounts unavailable" };
  return ownAmountsFromRows(rows ?? row);
}

/** The own share's value at `price` in quote units, or null. */
const ownValueAt = (price, own) => (fin(price) != null && own ? own.y + own.x * price : null);

/** Reserves from the on-chain read (getPoolOnChainTvlUsd): { ok, x, y, price, active_bin, bin_step }. */
export function chainReserves(chain) {
  if (!chain || chain.ok !== true) return { ok: false, reason: `on-chain read unavailable (${chain?.reason || "no answer"})` };
  const x = fin(chain.x), y = fin(chain.y);
  if (x == null || y == null || x < 0 || y < 0) return { ok: false, reason: "on-chain reserve balances missing" };
  return { ok: true, x, y, price: fin(chain.price), active_bin: Number.isInteger(chain.active_bin) ? chain.active_bin : null, bin_step: fin(chain.bin_step) };
}

/** Other LPs' liquidity in quote units at price `price`: (Y − ownY) + (X − ownX) × price, never below 0. */
export function otherLiquidityAt(price, reserves, own) {
  const p = fin(price);
  if (p == null || !(p > 0) || !reserves || !own) return null;
  const v = (reserves.y - own.y) + (reserves.x - own.x) * p;
  return Number.isFinite(v) ? Math.max(0, v) : null;
}

/** Degenerate: other liquidity under ◎0.05, or under 25 % of the wallet's own value at P0. */
const isDegenerate = (L0, ownValue) => L0 < TVL_LIQUIDITY_DEGENERATE_QUOTE || (fin(ownValue) != null && L0 < TVL_LIQUIDITY_DOMINANCE_FRAC * ownValue);

/**
 * Build the reference from one on-chain read and the same cycle's scan rows (own = the wallet's
 * positions in the pool: `own`, or summed from `rows`, or the single `row`).
 * @returns {{ ok: true, ref: object } | { ok: false, reason: string }}
 */
export function buildTvlLiquidityRef({ chain, row = null, rows = null, own: ownIn = null, poolTvlUsd = null, nowMs = Date.now() } = {}) {
  const r = chainReserves(chain);
  if (!r.ok) return { ok: false, reason: r.reason };
  if (r.price == null || !(r.price > 0)) return { ok: false, reason: "no reference price in the on-chain read" };
  const own = ownFrom({ own: ownIn, rows, row });
  if (!own.ok) return { ok: false, reason: own.reason };
  const L0 = otherLiquidityAt(r.price, r, own);
  if (L0 == null) return { ok: false, reason: "reference liquidity not computable" };
  return {
    ok: true,
    ref: {
      at: new Date(nowMs).toISOString(), active_bin: r.active_bin, bin_step: r.bin_step, price: r.price,
      reserve_x: r.x, reserve_y: r.y, own_x: own.x, own_y: own.y, liquidity: L0,
      pool_tvl_usd: fin(poolTvlUsd), source: "first_cycle", degenerate: isDegenerate(L0, ownValueAt(r.price, own)),
      confirmed: false, retakes: 0,
    },
  };
}

/**
 * Does a stored reference want a re-take? "degenerate" (a degenerate reference is taken afresh until
 * other liquidity clears the bound), "confirm" (taken once, not yet re-taken, ≥ 60 s old), or null.
 */
export function refRetakeKind(ref, nowMs = Date.now()) {
  if (!ref || typeof ref !== "object") return null;
  if (ref.degenerate === true) return "degenerate";
  if (ref.confirmed === true) return null;
  const at = Date.parse(ref.at ?? "");
  return Number.isFinite(at) && nowMs - at >= TVL_LIQUIDITY_RETAKE_MIN_MS ? "confirm" : null;
}

/**
 * One re-take (review 2026-11-29). "confirm": L at the FIRST P0 from this read and the own share now;
 * the lower of the two L0 is kept (a top-up landing between the first scan row and its reserve read
 * inflated the first) — `confirmed: true`, `retakes` + 1, P0 unchanged. "degenerate": a fresh
 * reference (new P0) replaces it only once it is no longer degenerate.
 * @returns {{ ok: true, ref: object, kind: string, lowered?: boolean, replaced?: boolean } | { ok: false, reason: string }}
 */
export function retakeTvlLiquidityRef(ref, { chain, row = null, rows = null, own: ownIn = null, poolTvlUsd = null, nowMs = Date.now() } = {}) {
  const kind = refRetakeKind(ref, nowMs);
  if (!kind) return { ok: false, reason: "no re-take due" };
  if (kind === "degenerate") {
    const b = buildTvlLiquidityRef({ chain, row, rows, own: ownIn, poolTvlUsd, nowMs });
    if (!b.ok) return b;
    if (b.ref.degenerate) return { ok: false, reason: "still degenerate" };
    return { ok: true, kind, replaced: true, ref: { ...b.ref, replaced_degenerate_at: b.ref.at, replaced_from: { at: ref.at ?? null, liquidity: fin(ref.liquidity), price: fin(ref.price) } } };
  }
  const r0 = usableRef(ref);
  if (!r0) return { ok: false, reason: "liquidity reference unreadable" };
  const res = chainReserves(chain);
  if (!res.ok) return { ok: false, reason: res.reason };
  const own = ownFrom({ own: ownIn, rows, row });
  if (!own.ok) return { ok: false, reason: own.reason };
  const L2 = otherLiquidityAt(r0.price, res, own);
  if (L2 == null) return { ok: false, reason: "liquidity not computable" };
  const L0 = Math.min(r0.liquidity, L2);
  return {
    ok: true, kind, lowered: L2 < r0.liquidity,
    ref: {
      ...r0, liquidity: L0, first_liquidity: r0.liquidity, retake_liquidity: L2, retake_at: new Date(nowMs).toISOString(),
      confirmed: true, retakes: (Number(r0.retakes) || 0) + 1, degenerate: isDegenerate(L0, ownValueAt(r0.price, own)),
    },
  };
}

/**
 * The identity of a reference (review round 3): a liquidity streak counts only readings taken against
 * the reference it was built on — a replaced or re-taken reference starts the streak over.
 */
export function refIdentity(ref) {
  if (!ref || typeof ref !== "object") return null;
  return `${ref.at ?? "?"}|${Number(ref.retakes) || 0}|${fin(ref.price) ?? "?"}|${fin(ref.liquidity) ?? "?"}`;
}

/** A stored reference the verdict may use, or null. */
export function usableRef(ref) {
  if (!ref || typeof ref !== "object") return null;
  const p = fin(ref.price), L0 = fin(ref.liquidity);
  if (p == null || !(p > 0) || L0 == null || L0 < 0) return null;
  return ref;
}

/**
 * One reading → { verdict: "left"|"stayed"|"unknown", ratio, liquidity, ref_liquidity, withdrawn_pct, reason }.
 * `ratio` and `withdrawn_pct` are null when unknown.
 */
export function evaluateTvlFloorLiquidity({ ref = null, chain = null, row = null, rows = null, own: ownIn = null } = {}, cfg = TVL_LIQUIDITY_DEFAULTS) {
  const ref_id = refIdentity(ref);
  const unknown = (reason) => ({ verdict: "unknown", ratio: null, liquidity: null, ref_liquidity: fin(ref?.liquidity), withdrawn_pct: null, reason, ref_id });
  if (!ref) return unknown("no liquidity reference yet");
  const r0 = usableRef(ref);
  if (!r0) return unknown("liquidity reference unreadable");
  if (r0.degenerate === true || r0.liquidity < TVL_LIQUIDITY_DEGENERATE_QUOTE) return unknown("the pool's liquidity at the reference was essentially this wallet's positions");
  const res = chainReserves(chain);
  if (!res.ok) return unknown(res.reason);
  const own = ownFrom({ own: ownIn, rows, row });
  if (!own.ok) return unknown(own.reason);
  // the wallet's positions dominate the pool now: own amounts and reserves are seconds apart → noise
  const ov = ownValueAt(r0.price, own);
  if (ov != null && r0.liquidity < TVL_LIQUIDITY_DOMINANCE_FRAC * ov) return unknown(`this wallet's positions dominate the pool (other liquidity at the reference under ${Math.round(TVL_LIQUIDITY_DOMINANCE_FRAC * 100)}% of their value)`);
  const L = otherLiquidityAt(r0.price, res, own);
  if (L == null) return unknown("liquidity not computable");
  const ratio = L / r0.liquidity;
  if (!Number.isFinite(ratio)) return unknown("liquidity ratio not computable");
  return {
    verdict: ratio <= leftRatioOf(cfg) ? "left" : "stayed",
    ratio, liquidity: L, ref_liquidity: r0.liquidity, withdrawn_pct: (1 - ratio) * 100, reason: null, ref_id,
  };
}

/**
 * A stored liquidity streak, or null when it is missing or corrupt: count a positive integer no
 * larger than the TVL streak's own count (when given), first_at / last_at parseable and in order,
 * and — when `refId` is given — built on that reference (refIdentity).
 */
export function sanitizeLiquidityState(state, tvlCount = null, refId = undefined) {
  if (!state || typeof state !== "object" || Array.isArray(state)) return null;
  if (refId !== undefined && state.ref_id !== refId) return null;
  const n = state.count;
  if (!Number.isInteger(n) || n <= 0) return null;
  if (tvlCount != null && !(Number.isInteger(tvlCount) && n <= tvlCount)) return null;
  const a = typeof state.first_at === "string" ? Date.parse(state.first_at) : NaN;
  const b = typeof state.last_at === "string" ? Date.parse(state.last_at) : NaN;
  if (!Number.isFinite(a) || !Number.isFinite(b) || b < a) return null;
  return state;
}

const r4 = (v) => (fin(v) == null ? null : Math.round(v * 1e4) / 1e4);

/**
 * Advance the liquidity streak with one reading. Pure.
 * @param {object|null} prev    stored state { count, first_at, last_at, last_ratio, min_ratio, last } or null
 * @param {object} verdict      from evaluateTvlFloorLiquidity
 * @param {string} event        the TVL streak's event for this reading
 * @param {number|null} tvlCount the TVL streak's count AFTER this reading (bounds a corrupt prev)
 */
export function advanceTvlFloorLiquidity(prev, verdict, event, nowMs = Date.now(), tvlCount = null) {
  if (!["started", "restarted", "counted", "merged"].includes(event)) return prev ?? null;
  const fresh = event === "started" || event === "restarted";
  // the reference this reading was evaluated against: a streak built on another one counts as none
  const refId = verdict && typeof verdict === "object" && "ref_id" in verdict ? verdict.ref_id : undefined;
  const base = fresh ? null : sanitizeLiquidityState(prev, tvlCount, refId);
  const nowIso = new Date(nowMs).toISOString();
  const v = ["left", "stayed"].includes(verdict?.verdict) && fin(verdict?.ratio) != null ? verdict.verdict : "unknown";
  const ratio = v === "unknown" ? null : r4(verdict.ratio);
  const last = {
    at: nowIso, verdict: v, ratio,
    withdrawn_pct: v === "unknown" ? null : r4(fin(verdict?.withdrawn_pct)),
    reason: v === "unknown" ? String(verdict?.reason || "unknown") : null,
  };
  // min / last ratio across this TVL streak (record and log only; a corrupt prev keeps neither)
  const prevMin = !fresh && prev && typeof prev === "object" ? fin(prev.min_ratio) : null;
  const prevLast = !fresh && prev && typeof prev === "object" ? fin(prev.last_ratio) : null;
  const min_ratio = ratio == null ? prevMin : (prevMin == null ? ratio : Math.min(prevMin, ratio));
  const last_ratio = ratio == null ? prevLast : ratio;
  const count = base ? base.count : 0;
  const keep = { last_ratio, min_ratio, last, ...(refId !== undefined ? { ref_id: refId } : {}) };
  if (v === "stayed") return { count: 0, first_at: null, last_at: null, ...keep };
  if (v !== "left") return { count, first_at: count > 0 ? base.first_at : null, last_at: count > 0 ? base.last_at : null, ...keep };
  const lastMs = count > 0 ? Date.parse(base.last_at) : NaN;
  if (count === 0 || !Number.isFinite(lastMs) || nowMs - lastMs > TVL_LIQUIDITY_MAX_GAP_MS || nowMs < lastMs) {
    return { count: 1, first_at: nowIso, last_at: nowIso, ...keep };
  }
  if (nowMs - lastMs < TVL_LIQUIDITY_MIN_SPACING_MS) return { count, first_at: base.first_at, last_at: base.last_at, ...keep };
  return { count: count + 1, first_at: base.first_at, last_at: nowIso, ...keep };
}

/**
 * Is the gate satisfied on this reading? `readingAtMs` = this reading's time (the last evaluated
 * reading must be it, and `left`); `tvlCount` = the TVL streak's count (a liquidity count above it
 * is corrupt and counts as none). Needs ≥ 2 counted `left` readings spanning ≥ 60 s.
 */
export function tvlFloorLiquidityGate(state, readingAtMs = null, tvlCount = null, refId = undefined) {
  const clean = sanitizeLiquidityState(state, tvlCount, refId);
  const n = clean ? clean.count : 0;
  const spanMs = n > 0 ? Math.max(0, Date.parse(clean.last_at) - Date.parse(clean.first_at)) : 0;
  const lastAt = typeof state?.last?.at === "string" ? Date.parse(state.last.at) : NaN;
  const currentIsLeft = state?.last?.verdict === "left" && fin(state?.last?.ratio) != null
    && (readingAtMs == null || lastAt === readingAtMs);
  const ok = !!clean && currentIsLeft && n >= TVL_LIQUIDITY_MIN_READINGS && spanMs >= TVL_LIQUIDITY_MIN_SPACING_MS;
  return { ok, count: n, span_ms: spanMs, current: state?.last ?? null, current_is_left: currentIsLeft };
}

// ── Text ─────────────────────────────────────────────────────────────────────────────
// Never "oor" / "below" / "floor" / "above" / "volume" in anything that can reach a close reason
// (legacy scans read those substrings in close reasons).

const pct0 = (v) => `${Math.round(Number(v))}%`;
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** "since entry" when the reference was taken at entry, else the caller's label (e.g. "since 29 Nov 07:12 WIB"). */
export function liquiditySinceText(refLabel = null) {
  return refLabel ? `since ${refLabel}` : "since entry";
}

/** "62% of the pool's liquidity withdrawn since entry" — the clause the close reason and alert carry. */
export function liquidityWithdrawnText(current, refLabel = null) {
  const w = fin(current?.withdrawn_pct);
  if (w == null) return "";
  return `${pct0(w)} of the pool's liquidity withdrawn ${liquiditySinceText(refLabel)}`;
}

/**
 * The close reason's evidence clause with the liquidity part added: distress evidence
 * ("with heavy selling (…)") + " and 62% of the pool's liquidity withdrawn since entry", or
 * "with 62% …" when the distress gate added nothing. Empty liquidity text → the distress text as is.
 */
export function combineTvlExitEvidence(distressEvidence = "", liquidityText = "") {
  if (!liquidityText) return distressEvidence || "";
  return distressEvidence ? `${distressEvidence} and ${liquidityText}` : `with ${liquidityText}`;
}

/** What else closes a position under the minimum — one sentence fragment for alerts. */
export function liquidityTriggerText(cfg = TVL_LIQUIDITY_DEFAULTS) {
  const c = { ...TVL_LIQUIDITY_DEFAULTS, ...(cfg || {}) };
  return `at least ${c.leftPct}% of the pool's liquidity at entry has been withdrawn by its LPs (valued at the entry price, so a price fall alone never counts)`;
}

/** The held-back log line's explanation. */
export function liquidityHeldBackText(gate, cfg = TVL_LIQUIDITY_DEFAULTS) {
  const c = { ...TVL_LIQUIDITY_DEFAULTS, ...(cfg || {}) };
  const cur = gate?.current || {};
  const closes = `closes when ≤ ${100 - c.leftPct}% on ${TVL_LIQUIDITY_MIN_READINGS} readings`;
  if (cur.verdict !== "left" && cur.verdict !== "stayed") return `liquidity reading unavailable (${cur.reason || "unknown"}) (${closes})`;
  const still = `${pct0((fin(cur.ratio) ?? 0) * 100)} of the entry liquidity still there at the entry price`;
  if (gate?.current_is_left) return `a withdrawal of at least ${c.leftPct}% of the entry liquidity shown on ${gate.count}/${TVL_LIQUIDITY_MIN_READINGS} readings so far (${still}) (${closes})`;
  return `less than ${c.leftPct}% of the entry liquidity is shown to have been withdrawn (${still}) (${closes})`;
}

/**
 * Telegram text, once per position, when the liquidity gate holds a TVL exit back. `pairHtml` is the
 * escaped, owner-tagged pair. HTML (<b>, <i> only); the caller sends it through the sanitised sender.
 */
export function liquidityHeldBackAlertText({ pairHtml, poolTvlUsd, chainTvlUsd, floorUsd, gate, distressShown = false, cfg = TVL_LIQUIDITY_DEFAULTS }) {
  const c = { ...TVL_LIQUIDITY_DEFAULTS, ...(cfg || {}) };
  const usd = (v) => (fin(v) == null ? "n/a" : `$${Math.round(v).toLocaleString("en-US")}`);
  const cur = gate?.current || {};
  const head = `${pairHtml}: pool TVL ${usd(poolTvlUsd)} (on-chain ${usd(chainTvlUsd)}) is under the ${usd(floorUsd)} minimum${distressShown ? " and the pool shows distress" : ""}`;
  let why;
  if (cur.verdict === "left" || cur.verdict === "stayed") {
    why = gate?.current_is_left
      ? `, and ${pct0((1 - cur.ratio) * 100)} of its liquidity at entry has been withdrawn — on ${gate.count} of the ${TVL_LIQUIDITY_MIN_READINGS} readings it needs.`
      : `, but less than ${c.leftPct}% of its liquidity at entry is shown to have been withdrawn (${pct0(cur.ratio * 100)} still there, valued at the entry price).`;
  } else {
    why = `, but the pool's liquidity could not be read (${esc(cur.reason || "unknown")}) — not closing until it can.`;
  }
  const title = gate?.current_is_left
    ? "ℹ️ <b>Pool under the TVL minimum — not closing yet: liquidity withdrawal not yet confirmed</b>"
    : "ℹ️ <b>Pool under the TVL minimum — not closing: no liquidity withdrawal shown</b>";
  return `${title}\n${head}${why}\n` +
    `It closes once ${liquidityTriggerText(c)}, on ${TVL_LIQUIDITY_MIN_READINGS} readings at least 1 min apart, with the other TVL-exit conditions still met.` +
    "\n<i>tvlFloorExitLiquidityMode=off restores the rule without this check.</i>";
}
