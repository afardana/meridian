// bin-shape.js — one normaliser for the DLMM bin-distribution shape (2026-12-18). Leaf module.
//
// Deploy (`shape` / `strategy`), rebalance (`target_strategy`), the in-place straddle,
// `harvestStraddleShape`, `defaultShape` and the operator's `/rebalance <n> <shape>` all name a
// shape. Before this each parsed it on its own: the rebalance mapped any unknown word to curve,
// the straddle and `harvestStraddleShape` to spot, and the deploy recorded "bidask" as given.
// Accepted (case-insensitive, trimmed): spot, curve, bid_ask, bidask, bid-ask; "spot_balanced"
// (an old rebalance alias) reads as spot. Canonical: spot | curve | bid_ask — the value recorded
// as the position's strategy. SDK StrategyType (@meteora-ag/dlmm 1.9.14): Spot 0, Curve 1, BidAsk 2.

export const CANONICAL_SHAPES = Object.freeze(["spot", "curve", "bid_ask"]);

const ALIASES = Object.freeze({
  spot: "spot",
  spot_balanced: "spot",
  curve: "curve",
  bid_ask: "bid_ask",
  bidask: "bid_ask",
  "bid-ask": "bid_ask",
});

/** Canonical shape, or null when the value is missing or not a shape. Pure. */
export function canonicalShape(value) {
  if (value == null) return null;
  const key = String(value).trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(ALIASES, key) ? ALIASES[key] : null;
}

/**
 * Parse a shape the caller asked for. Missing → `fallback` (null = none requested).
 * @returns {{ ok:true, shape:string|null } | { ok:false, error:string }}
 */
export function parseShape(value, { fallback = null, what = "shape" } = {}) {
  if (value == null || (typeof value === "string" && value.trim() === "")) return { ok: true, shape: fallback };
  const shape = canonicalShape(value);
  if (shape) return { ok: true, shape };
  return { ok: false, error: `Unknown ${what} '${String(value).slice(0, 40)}'. Use spot, curve or bid_ask (bidask also accepted).` };
}

/** SDK StrategyType number of a canonical shape (null for anything else). Pure. */
export function strategyTypeOf(shape, StrategyType) {
  const s = canonicalShape(shape);
  if (s === "spot") return StrategyType.Spot;
  if (s === "curve") return StrategyType.Curve;
  if (s === "bid_ask") return StrategyType.BidAsk;
  return null;
}

/**
 * The shape a deploy uses, beside the legacy `strategy` resolution (deployPosition). Pure.
 *   - an explicit `shape` wins (an unknown word is an error);
 *   - else `defaultShape` applies only when it is a NON-spot shape and the caller passed no
 *     `strategy` — the code default "spot" (and an unset key) keeps the legacy strategy →
 *     StrategyType path byte-identical (an explicit spot would override `config.strategy.strategy`,
 *     e.g. a configured bid_ask or dynamic, which the legacy path honours);
 *   - an unrecognised `defaultShape` is ignored here (config load warns).
 * @returns {{ ok:true, shape:string|null, source:"shape"|"defaultShape"|null } | { ok:false, error:string }}
 */
export function resolveDeployShape({ shape = null, strategy = null, defaultShape = null } = {}) {
  const asked = parseShape(shape);
  if (!asked.ok) return asked;
  if (asked.shape) return { ok: true, shape: asked.shape, source: "shape" };
  const strategyGiven = strategy != null && String(strategy).trim() !== "";
  const def = canonicalShape(defaultShape);
  if (!strategyGiven && def && def !== "spot") return { ok: true, shape: def, source: "defaultShape" };
  return { ok: true, shape: null, source: null };
}
