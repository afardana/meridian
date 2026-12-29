/**
 * GeckoTerminal candles already fetched (2026-12-28). Leaf module, memory only.
 *
 * tools/rebalance-trend.js puts every successful fetch in here, the harvest's own included.
 * The position agent reads from it and fetches only what is missing, within its own small budget: the gate
 * uses the same public API and cashes out when it is refused, so the agent must not use up the rate limit.
 * The gate itself always fetches fresh candles; it never reads this cache.
 */
export const CANDLE_CACHE_MS = 10 * 60_000;
export const AGENT_CANDLE_REQUESTS_PER_MIN = 6;
/** After a failed fetch of anybody the agent asks for nothing this long. */
export const CANDLE_PAUSE_MS = 2 * 60_000;
const MAX_ENTRIES = 300;

/** Bars of `minutes` from 5m candles (oldest first), on the clock like the source's own. Pure. */
export function barsFrom5m(candles, minutes) {
  const out = [];
  for (const c of candles) {
    const start = Math.floor(c.timestamp / (minutes * 60)) * minutes * 60;
    const last = out.at(-1);
    if (last?.timestamp === start) {
      last.high = Math.max(last.high, c.high); last.low = Math.min(last.low, c.low); last.close = c.close; last.volume += c.volume;
    } else out.push({ timestamp: start, open: c.open, high: c.high, low: c.low, close: c.close, volume: c.volume });
  }
  return out;
}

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
      if (!e || now() - e.at >= CANDLE_CACHE_MS || e.limit < limit) return null;
      const list = e.candles.slice(-limit);
      return e.candles.source ? Object.assign(list, { source: e.candles.source }) : list;
    },
    /** When the held list was fetched, or null. */
    at: (pool, timeframe) => entries.get(key(pool, timeframe))?.at ?? null,
    paused: () => now() - failedAt < CANDLE_PAUSE_MS,
  };
}
export const candleCache = createCandleCache();

/**
 * The agent's reader: cache first; else one request, at most `perMin` a minute, none while a fetch has just failed; then
 * `fallback` (another source; only percentages are read from these lists). null = unknown.
 */
export function createAgentCandles({ fetchCandles, fallback = null, cache = candleCache, perMin = AGENT_CANDLE_REQUESTS_PER_MIN, now = Date.now }) {
  let sent = [];
  const pending = new Map();
  return async (pool, { timeframe, limit }) => {
    const hit = cache.get(pool, timeframe, limit);
    if (hit) return hit;
    const k = `${pool}|${timeframe}|${limit}`;
    if (pending.has(k)) return pending.get(k);
    sent = sent.filter((t) => now() - t < 60_000);
    const ask = !cache.paused() && sent.length < perMin;
    if (!ask && !fallback) return null;
    if (ask) sent.push(now());
    const from = (fetch) => Promise.resolve().then(() => fetch(pool, { timeframe, limit })).then((c) => (c?.length ? c : null), () => null);
    const p = (async () => (ask ? await from(fetchCandles) : null) ?? (fallback ? await from(fallback) : null))().finally(() => pending.delete(k));
    pending.set(k, p);
    return p;
  };
}

/**
 * Refusals of the candle source (HTTP 429 / 403), by who asked. The harvest's trend gate cashes out when it is
 * refused, so a caller that can do without candles stays away for a minute, the source's own window, after anybody was.
 */
export const CANDLE_REFUSAL_MS = 60_000;
export function createRefusalLog({ now = Date.now } = {}) {
  let list = [];
  return {
    /** → "trend_gate 1, dossier 2" over the last 24 h, this one included. */
    note(caller) {
      list = [...list.filter((r) => now() - r.at < 86_400_000), { at: now(), caller }].slice(-1000);
      const by = {};
      for (const r of list) by[r.caller] = (by[r.caller] ?? 0) + 1;
      return Object.entries(by).map(([k, v]) => `${k} ${v}`).join(", ");
    },
    recent: (ms = CANDLE_REFUSAL_MS) => list.some((r) => now() - r.at < ms),
  };
}
export const candleRefusals = createRefusalLog();
