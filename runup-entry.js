// runup-entry.js — the two-sided entry of a pool whose price just rose (2026-12-28, operator).
//
// Replaces the "do not chase a pump" rule of the screener's prompt. When a NEW bot deploy targets a
// pool whose price rose >= runupEntryMinChangePct over the screening window, the position is opened
// `runupEntryBinsBelow` bins under and `runupEntryBinsAbove` bins above the active bin instead of
// as a SOL-only ladder: the token side is bought first (runup-entry-deploy.js), then both sides go
// into ONE deposit (tools/dlmm.js deployPosition).
//
// The research behind it found NO gain (docs/experiments/runup-entry.md): on 128 entries after a
// >= +20 % hour no two-sided range beat the SOL-only ladder after costs. 54 / 5 was the least harmful
// pair (−0.28 % of capital per entry, 90 % CI −0.75 … +0.09). Built on the operator's instruction.
//
// runupEntryRangeMode llm (2026-12-29, operator): the screener model may name the two sides of such an
// entry (deploy_position runup_bins_below / runup_bins_above); fixed: always the settings above.
//
// Pure: no I/O and no config import.

import { modeFor } from "./rule-mode.js";
import { clampStraddleRange, straddleBaseShare, STRADDLE_RANGE_HARD } from "./straddle-range.js";
import { canonicalShape } from "./bin-shape.js";

export const RUNUP_ENTRY_MODES = Object.freeze(["off", "shadow", "enforce"]);
export const RUNUP_RANGE_MODES = Object.freeze(["fixed", "llm"]);
export const RUNUP_DEFAULTS = Object.freeze({ minChangePct: 20, binsBelow: 54, binsAbove: 5 });
export const RUNUP_ENTRY_SHAPE = "runup_two_sided";
/** below >= the repo's 35-bin floor; with the active bin at most one 70-bin position account. */
export const RUNUP_BOUNDS = Object.freeze({
  below: [35, 64], above: [1, 20], maxTotal: 70, changePct: [0, 1000], impactPct: [0.1, 10],
});
/** A purchase under this is not made (the straddle's own minimum, straddleBuyPreCheck). */
export const RUNUP_MIN_BUY_SOL = 0.05;
export const RUNUP_NUMERIC_KEYS = Object.freeze(["runupEntryMinChangePct", "runupEntryBinsBelow", "runupEntryBinsAbove", "runupEntryMaxImpactPct"]);

const num = (v) => (typeof v === "number" ? (Number.isFinite(v) ? v : null)
  : (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : null));
const r = (v, d) => (v == null || !Number.isFinite(Number(v)) ? null : Math.round(Number(v) * 10 ** d) / 10 ** d);
const signed = (v) => `${Number(v) >= 0 ? "+" : ""}${Number(v).toFixed(1)}`;

/**
 * Is one stored / requested value usable? The two sides also have to fit one position account
 * together, so a side is checked against `other` (the value the other side has, or will have).
 */
export function isValidRunupValue(key, raw, { other = null } = {}) {
  if (key === "runupEntryMode") return RUNUP_ENTRY_MODES.includes(raw);
  if (key === "runupEntryRangeMode") return RUNUP_RANGE_MODES.includes(raw);
  if (key === "runupEntryMaxImpactPct" && raw === null) return true; // follow the straddle's cap
  const n = num(raw);
  if (n == null) return false;
  const B = RUNUP_BOUNDS;
  if (key === "runupEntryMinChangePct") return n > B.changePct[0] && n <= B.changePct[1];
  if (key === "runupEntryMaxImpactPct") return n >= B.impactPct[0] && n <= B.impactPct[1];
  const range = key === "runupEntryBinsBelow" ? B.below : key === "runupEntryBinsAbove" ? B.above : null;
  if (!range || !Number.isInteger(n) || n < range[0] || n > range[1]) return false;
  const o = num(other);
  return o == null || n + o + 1 <= B.maxTotal;
}

/** The accepted range in words (settings menu, warnings). */
export function runupRangeText(key) {
  const B = RUNUP_BOUNDS;
  if (key === "runupEntryMinChangePct") return `above 0 and up to ${B.changePct[1]}`;
  if (key === "runupEntryMaxImpactPct") return `${B.impactPct[0]} … ${B.impactPct[1]}`;
  if (key === "runupEntryBinsBelow") return `${B.below[0]} … ${B.below[1]} (at most ${B.maxTotal} bins with the other side and the active bin)`;
  if (key === "runupEntryBinsAbove") return `${B.above[0]} … ${B.above[1]} (at most ${B.maxTotal} bins with the other side and the active bin)`;
  return RUNUP_ENTRY_MODES.join(", ");
}

const _warned = new Set();
let _defaultWarn = null;
/** The warning sink used when a call passes none (config.js registers its config_warn logger). */
export function setRunupEntryWarn(fn) { _defaultWarn = typeof fn === "function" ? fn : null; }
function warnOnce(warn, msg) {
  if (typeof warn !== "function" || _warned.has(msg)) return;
  _warned.add(msg);
  try { warn(msg); } catch { /* never breaks the reader */ }
}

/**
 * The settings in force, from config.screening (or a raw user-config object). An invalid number reads
 * as its default, an invalid pair of sides as 54 / 5, each with one warning. `maxImpactPct` follows the
 * harvest straddle's cap (config.management.harvestStraddleMaxImpactPct) unless it has its own.
 */
export function runupEntryConfig(screening = {}, management = {}, { warn = _defaultWarn } = {}) {
  const pick = (key, dflt) => {
    const raw = screening?.[key];
    if (raw === undefined) return dflt;
    if (isValidRunupValue(key, raw)) return num(raw);
    warnOnce(warn, `[RUNUP_ENTRY] ${key} ${JSON.stringify(raw)} is invalid (${runupRangeText(key)} expected) — using ${dflt ?? "the straddle's cap"}`);
    return dflt;
  };
  let below = pick("runupEntryBinsBelow", RUNUP_DEFAULTS.binsBelow);
  let above = pick("runupEntryBinsAbove", RUNUP_DEFAULTS.binsAbove);
  if (below + above + 1 > RUNUP_BOUNDS.maxTotal) {
    warnOnce(warn, `[RUNUP_ENTRY] ${below} bins below + ${above} above do not fit ${RUNUP_BOUNDS.maxTotal} bins — using ${RUNUP_DEFAULTS.binsBelow} / ${RUNUP_DEFAULTS.binsAbove}`);
    below = RUNUP_DEFAULTS.binsBelow; above = RUNUP_DEFAULTS.binsAbove;
  }
  const own = pick("runupEntryMaxImpactPct", null);
  return {
    mode: modeFor("runupEntryMode", screening?.runupEntryMode),
    rangeMode: modeFor("runupEntryRangeMode", screening?.runupEntryRangeMode),
    minChangePct: pick("runupEntryMinChangePct", RUNUP_DEFAULTS.minChangePct),
    below, above,
    maxImpactPct: own ?? Math.max(0.1, Number(management?.harvestStraddleMaxImpactPct ?? 3)),
  };
}

/** Did the price rise enough? An unknown change never qualifies. */
export function runupQualifies(changePct, cfg) {
  const c = num(changePct);
  return c != null && cfg.mode !== "off" && c >= cfg.minChangePct;
}

/** The arguments with which a caller chooses its own range or shape. */
const RANGE_ARGS = ["bins_below", "bins_above", "downside_pct", "upside_pct", "shape", "strategy"];

/**
 * May the executor choose the range? Yes when the caller left it to the bot: a screening cycle or
 * /deploy <n> (`defaultRange`, from the call context: their bins come from the volatility formula), or a
 * call with no range or shape argument. A shape the caller names is its own decision: anything but spot
 * keeps the SOL-only ladder it asked for. `botStrategy` = the configured strategy, which the screener is
 * told to pass and so does not choose. A request for upside exposure is never taken over: refused as before.
 */
export function rangeIsBotsChoice(args = {}, defaultRange = false, botStrategy = null) {
  const given = (k) => args[k] != null && String(args[k]).trim() !== "";
  if (Number(args.upside_pct ?? 0) > 0 || Number(args.bins_above ?? 0) > 0) return false;
  if (given("shape") && canonicalShape(args.shape) !== "spot") return false;
  if (given("strategy") && args.strategy !== botStrategy && canonicalShape(args.strategy) !== "spot") return false;
  return defaultRange === true || !RANGE_ARGS.some(given);
}

/** May the model name the range (and is it told so)? Only while such entries are really opened. */
export const runupRangeOffered = (cfg) => cfg.mode === "enforce" && cfg.rangeMode === "llm";

/**
 * The two sides of this entry. `asked` = what the model named ({ below, above }); a side it left out is
 * the settings'. Brought inside RUNUP_BOUNDS by the straddle's own clamp, which keeps the direction and
 * the skew; anything that is not a pair of whole numbers → the settings. `note` (absent in mode fixed)
 * goes to the record: where the range came from and what was changed.
 */
export function resolveRunupRange(asked, cfg, binStep) {
  const settings = { below: cfg.below, above: cfg.above };
  if (cfg.rangeMode !== "llm") return settings;
  const want = { below: asked?.below ?? null, above: asked?.above ?? null };
  if (want.below == null && want.above == null) return { ...settings, note: { source: "settings" } };
  const B = RUNUP_BOUNDS;
  const c = clampStraddleRange({
    below: want.below ?? cfg.below, above: want.above ?? cfg.above, binStep,
    limits: { minSide: B.above[0], minBelow: B.below[0], maxBelow: B.below[1], minAbove: B.above[0], maxAbove: B.above[1], minTotal: B.below[0] + B.above[0] + 1, maxTotal: B.maxTotal, maxBaseShare: STRADDLE_RANGE_HARD.maxBaseShare },
  });
  // Model-written: only short scalars reach the record.
  const said = Object.fromEntries(Object.entries(want).map(([k, v]) => [k, typeof v === "number" ? v : v == null ? null : String(v).slice(0, 20)]));
  if (!c.ok) return { ...settings, note: { source: "settings", asked: said, why: c.reason } };
  return { below: c.below, above: c.above, note: { source: "llm", asked: said, ...(c.changed.length ? { clamped: c.changed.join(", ") } : {}) } };
}

/** `−54/+8 bins chosen by the model (asked −60/+12: narrowed to 70 bins)`; null when there is nothing to say. */
export function runupRangeNoteText(plan) {
  const n = plan?.range;
  if (!n?.asked) return null;
  const said = `asked −${n.asked.below ?? "?"}/+${n.asked.above ?? "?"}`;
  const got = `−${plan.bins_below}/+${plan.bins_above} bins`;
  return n.source === "llm" ? `${got} chosen by the model${n.clamped ? ` (${said}: ${n.clamped})` : ""}` : `${got} from the settings, the model's range is not usable (${said}: ${n.why})`;
}

/**
 * The entry this deploy would get, or null when it does not qualify. `amountSol` = the final deploy
 * size: purchase and deposit together never exceed it. `asked` = the range the model named, if any.
 */
export function runupEntryPlan({ changePct, binStep, amountSol, timeframe = null, cfg, asked = null }) {
  if (!runupQualifies(changePct, cfg)) return null;
  const total = num(amountSol);
  const { below, above, note } = resolveRunupRange(asked, cfg, binStep);
  const share = straddleBaseShare(below, above, binStep);
  if (!(total > 0) || share == null) return null;
  return {
    mode: cfg.mode, change_pct: r(changePct, 2), timeframe,
    bins_below: below, bins_above: above, base_share: share,
    total_sol: total, buy_sol: buySolOf(total, share), max_impact_pct: cfg.maxImpactPct,
    ...(note ? { range: note } : {}),
  };
}
const buySolOf = (total, share) => Math.floor(total * share * 1e6) / 1e6;

/**
 * A range the model chose whose purchase was quoted over the impact cap: the same entry with the most
 * bins above whose purchase should fit, or null when none does (or the range is the settings').
 * Estimate: impact proportional to the amount bought. A pool fee inside the impact makes the real one
 * higher, and then the second quote refuses it; the cap itself is never relaxed.
 */
export function runupFewerBinsAbove(plan, impactPct, binStep) {
  if (plan?.range?.source !== "llm" || !(impactPct > plan.max_impact_pct)) return null;
  const fits = plan.buy_sol * (plan.max_impact_pct / impactPct);
  for (let above = plan.bins_above - 1; above >= RUNUP_BOUNDS.above[0]; above--) {
    const share = straddleBaseShare(plan.bins_below, above, binStep);
    const buy_sol = buySolOf(plan.total_sol, share);
    if (buyTooSmall(buy_sol)) return null;
    if (buy_sol <= fits) return { ...plan, bins_above: above, base_share: share, buy_sol, range: { ...plan.range, reduced_from: plan.range.reduced_from ?? plan.bins_above } };
  }
  return null;
}

/** Why the purchase is too small to make, or null. */
export function buyTooSmall(buySol) {
  return Number(buySol) >= RUNUP_MIN_BUY_SOL ? null : `the token side is only ◎${Number(buySol || 0).toFixed(4)}, under the ◎${RUNUP_MIN_BUY_SOL} minimum`;
}

/** `54 below / 5 above (pool +31.0 % in 1h)` */
export function runupShapeText(plan) {
  return `${plan.bins_below} below / ${plan.bins_above} above (pool ${signed(plan.change_pct)} % in ${plan.timeframe || "the window"})`;
}

/** Range source for the review's split: absent in mode fixed. */
const rangeRecord = (n) => (n ? {
  range_source: n.source,
  ...(n.asked ? { range_asked: { ...n.asked } } : {}),
  ...(n.clamped ? { range_clamped: n.clamped } : {}),
  ...(n.why ? { range_unusable: n.why } : {}),
  ...(n.reduced_from != null ? { range_reduced_from: n.reduced_from } : {}),
} : {});
const base = (plan) => ({
  mode: plan.mode, change_pct: plan.change_pct, timeframe: plan.timeframe,
  bins_below: plan.bins_below, bins_above: plan.bins_above, base_share: r(plan.base_share, 4),
  ...rangeRecord(plan.range),
});

/** `runup_entry_shadow` on the position: what enforce would have opened (before any quote). */
export function runupShadowStamp(plan) {
  return { ...base(plan), buy_sol: plan.buy_sol, fallback: buyTooSmall(plan.buy_sol) };
}

/** `runup_entry` on a position that qualified in enforce but was opened as the SOL-only ladder. */
export function runupFallbackStamp(plan, why, { impactPct = null } = {}) {
  return { ...base(plan), bought_tokens: 0, buy_sol: 0, buy_impact_pct: r(impactPct, 3), entry_cost_sol: null, fallback: String(why).slice(0, 200) };
}

/** `runup_entry` on a position opened two-sided. */
export function runupEntryStamp(plan, buy, { depositedTokens, leftoverTokens, entryCostSol, solPerBase, source }) {
  return {
    ...base(plan),
    // impact: what landed against the active-bin price; the order's own figure beside it
    bought_tokens: buy.tokens, buy_sol: buy.sol, buy_impact_pct: r(buy.impact_pct, 3), buy_order_impact_pct: r(buy.order_impact_pct, 3),
    buy_tx: buy.tx ?? null,
    deposited_tokens: depositedTokens, leftover_tokens: leftoverTokens, deposit_price_sol: solPerBase, amounts_source: source,
    entry_cost_sol: r(entryCostSol, 6), fallback: null,
  };
}

/** How a qualifying deploy was opened, for Telegram; null without a `runup_entry`. */
export function runupEntryText(e) {
  if (!e) return null;
  const rise = `pool ${signed(e.change_pct)} % in ${e.timeframe || "the window"}`;
  return e.fallback
    ? `SOL-only ladder after a run-up (${rise}): ${e.fallback}`
    : `two-sided after a run-up (${rise}): ${e.bins_below} bins below / ${e.bins_above} above${e.range_source === "llm" ? " (chosen by the model)" : ""}, ◎${Number(e.buy_sol).toFixed(4)} bought as the token`;
}

/** Perf-record fields: only what the position carries (`entry_shape` absent on every other entry). */
export function runupRecordFields(tracked) {
  const obj = (v) => (v && typeof v === "object" ? { ...v } : null);
  const entry = obj(tracked?.runup_entry), shadow = obj(tracked?.runup_entry_shadow);
  return {
    ...(tracked?.entry_shape ? { entry_shape: tracked.entry_shape } : {}),
    ...(entry ? { runup_entry: entry } : {}),
    ...(shadow ? { runup_entry_shadow: shadow } : {}),
  };
}

/** Was the token side of this record's entry bought by the bot itself before the deposit? */
export function isRunupEntry(rec) { return rec?.entry_shape === RUNUP_ENTRY_SHAPE; }

/** The purchase's signature: it precedes the position's first transaction (close audits). */
export function runupBuySignature(rec) {
  const sig = rec?.runup_entry?.buy_tx;
  return isRunupEntry(rec) && typeof sig === "string" && sig ? sig : null;
}

// ─── What the screener reads (enforce only) ──────────────────────────────────

/** Candidate-block line of a qualifying pool; null in shadow / off or under the threshold. */
export function runupCandidateLine({ changePct, binStep, timeframe }, cfg) {
  if (cfg.mode !== "enforce" || !runupQualifies(changePct, cfg)) return null;
  const share = straddleBaseShare(cfg.below, cfg.above, binStep);
  if (share == null) return null;
  const dflt = `${cfg.below} bins below / ${cfg.above} above (≈ ${Math.round(share * 100)} % bought as the token)`;
  if (!runupRangeOffered(cfg)) return `  runup_entry: pool ${signed(changePct)} % in ${timeframe} — a deploy here opens ${dflt}`;
  return `  runup_entry: pool ${signed(changePct)} % in ${timeframe} — a deploy here opens on both sides of the price; without a range from you: ${dflt}`;
}

const RANGE_EXAMPLES = [1, 3, 5, 10, 20];
/**
 * What the choice costs and the figures at hand, for a candidate with a runup_entry line; null unless the
 * model may choose. `pool` = its candidate row, `stats` = pump-gate.js entry stats already in the cache.
 */
export function runupRangeFacts({ pool, timeframe, amountSol = null, change24hPct = null, stats = null }, cfg) {
  if (!runupRangeOffered(cfg) || !runupQualifies(pool?.price_change_pct, cfg)) return null;
  const step = Number(pool.bin_step), B = RUNUP_BOUNDS;
  if (!(step > 0)) return null;
  const share = (a) => straddleBaseShare(Math.min(cfg.below, B.maxTotal - 1 - a), a, step);
  const total = num(amountSol);
  const least = total > 0 ? Array.from({ length: B.above[1] }, (_, i) => i + 1).find((a) => !buyTooSmall(buySolOf(total, share(a)))) : null;
  const pct = (v, d = 0) => { const n = num(v); return n == null ? null : `${n >= 0 ? "+" : ""}${n.toFixed(d)} %`; };
  const toHigh = num(pool.price) > 0 && num(pool.max_price) > 0 ? (pool.price / pool.max_price - 1) * 100 : null;
  const facts = [
    `price ${pct(pool.price_change_pct)} in ${timeframe}`,
    pct(change24hPct) ? `${pct(change24hPct)} in 24h` : null,
    toHigh != null && toHigh <= 0 ? `${Math.abs(toHigh).toFixed(0)} % under the ${timeframe} high` : null,
    num(stats?.offHighPct) != null ? `${Math.abs(stats.offHighPct).toFixed(0)} % under the 24h high` : null,
    pct(pool.volume_change_pct) ? `volume ${pct(pool.volume_change_pct)} against the ${timeframe} before` : null,
    num(pool.volatility) != null ? `volatility ${num(pool.volatility).toFixed(1)}` : null,
    num(pool.fee_pct) != null ? `pool fee ${num(pool.fee_pct)} %` : null,
  ].filter(Boolean);
  return [
    `  runup_range: runup_bins_below ${B.below[0]}-${B.below[1]}, runup_bins_above ${B.above[0]}-${B.above[1]}, at most ${B.maxTotal} bins with the active one; one bin = ${step / 100} % of price. Bought as the token: ${RANGE_EXAMPLES.map((a) => `${a} above ≈ ${Math.round(share(a) * 100)} %`).join(", ")}.` +
      ` The purchase pays the swap fee plus its price impact and is refused over ${cfg.maxImpactPct} % in all.` +
      (least == null && total > 0 ? ` At ◎${total} no choice reaches the ◎${RUNUP_MIN_BUY_SOL} minimum purchase: the deploy stays a SOL-only ladder.` : least > 1 ? ` At ◎${total} fewer than ${least} above stays a SOL-only ladder (purchase under ◎${RUNUP_MIN_BUY_SOL}).` : ""),
    `  runup_facts: ${facts.join(", ")}`,
  ].join("\n");
}

/** The sentence that replaced the anti-chase rule; null in shadow / off. */
export function runupPromptSentence(cfg) {
  if (cfg.mode !== "enforce") return null;
  if (runupRangeOffered(cfg)) {
    return `RUN-UP ENTRY: a candidate with a "runup_entry:" line just rose ${cfg.minChangePct} % or more; the executor opens it on both sides of the price on its own (you still pass bins_above=0; naming shape=curve or shape=bidask keeps your own SOL-only ladder instead), so judge it on the same conviction bar as any other candidate. Its range is yours to name with runup_bins_below and runup_bins_above; left out, it is ${cfg.below} below / ${cfg.above} above. Bins above the price need a purchase of the token, earn while the price rises through them and lose if it falls; bins below hold SOL only. Tested on past run-ups, no range did better than the SOL-only ladder, and more bins above did worse on average.`;
  }
  return `RUN-UP ENTRY: a candidate with a "runup_entry:" line just rose ${cfg.minChangePct} % or more; the executor opens it ${cfg.below} bins below / ${cfg.above} above the price on its own (you still pass bins_above=0; naming shape=curve or shape=bidask keeps your own SOL-only ladder instead), so judge it on the same conviction bar as any other candidate.`;
}

// Mints being bought right now (mint-reservation.js).
export { reserveMint, isMintReserved } from "./mint-reservation.js";
