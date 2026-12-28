/**
 * GeckoTerminal candles already fetched (2026-12-28). Leaf module, memory only.
 *
 * tools/rebalance-trend.js puts every successful fetch in here, the harvest-straddle trend gate's included.
 * The position agent reads from it and fetches only what is missing, within its own small budget: the gate
 * uses the same public API and cashes out when it is refused, so the agent must not use up the rate limit.
 * The gate itself always fetches fresh candles; it never reads this cache.
 */
export const CANDLE_CACHE_MS = 10 * 60_000;
export const AGENT_CANDLE_REQUESTS_PER_MIN = 6;
/** After a failed fetch of anybody the agent asks for nothing this long. */
export const CANDLE_PAUSE_MS = 2 * 60_000;
const MAX_ENTRIES = 300;

export function createCandleCache({ now = Date.now } = {}) {
  const entries = new Map(); // "pool|timeframe" → { at, limit, candles }
  let failedAt = -Infinity;
  const key = (pool, timeframe) => `${pool}|${timeframe}`;
  return {
    failed() { failedAt = now(); },
    /** A successful fetch in USD, oldest first. */
    note(pool, timeframe, limit, candles) {
      if (!Array.isArray(candles) || !candles.length) return;
      const k = key(pool, timeframe);
      const old = entries.get(k);
      if (old && old.limit > limit && now() - old.at < CANDLE_CACHE_MS / 2) return; // a longer, recent list stays
      entries.delete(k);
      entries.set(k, { at: now(), limit, candles });
      if (entries.size > MAX_ENTRIES) entries.delete(entries.keys().next().value);
    },
    get(pool, timeframe, limit) {
      const e = entries.get(key(pool, timeframe));
      return e && now() - e.at < CANDLE_CACHE_MS && e.limit >= limit ? e.candles.slice(-limit) : null;
    },
    paused: () => now() - failedAt < CANDLE_PAUSE_MS,
  };
}
export const candleCache = createCandleCache();

/** The agent's reader: cache first; else one request, at most `perMin` a minute, none while a fetch has just failed. null = unknown. */
export function createAgentCandles({ fetchCandles, cache = candleCache, perMin = AGENT_CANDLE_REQUESTS_PER_MIN, now = Date.now }) {
  let sent = [];
  const pending = new Map();
  return async (pool, { timeframe, limit }) => {
    const hit = cache.get(pool, timeframe, limit);
    if (hit) return hit;
    const k = `${pool}|${timeframe}|${limit}`;
    if (pending.has(k)) return pending.get(k);
    sent = sent.filter((t) => now() - t < 60_000);
    if (cache.paused() || sent.length >= perMin) return null;
    sent.push(now());
    const p = Promise.resolve().then(() => fetchCandles(pool, { timeframe, limit })).then((c) => (c?.length ? c : null), () => null).finally(() => pending.delete(k));
    pending.set(k, p);
    return p;
  };
}
