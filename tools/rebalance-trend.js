import { log } from "../logger.js";
import { observeFetch } from "../service-latency.js"; // latency figures of the dashboard
import { candleCache, candleRefusals } from "../candle-cache.js";
import { candleGate } from "../candle-gate.js";

const REQUEST_MS = 6000;
/** Kept free after the wait before a retry: the queue's gap and the request itself. */
const RETRY_ROOM_MS = 5000;
const RETRY_MIN_WAIT_MS = 2000;
/** 5m bars of one harvest request: 25 hours when every bar traded. Not the dossier's 288, so no web cache between us and the source answers with the dossier's copy. */
export const HARVEST_BARS = 300;
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
/** Retry-After in ms (seconds or a date); 0 when absent, unreadable or past. */
const retryAfterMs = (res) => {
  const v = res.headers?.get?.("retry-after");
  const ms = v == null || v === "" ? 0 : Number.isFinite(Number(v)) ? Number(v) * 1000 : Date.parse(v) - Date.now();
  return ms > 0 ? ms : 0;
};

/**
 * Fetch OHLCV candles for a Solana pool via GeckoTerminal public API.
 * Supports "1m", "5m", "15m", "1h". Defaults to "5m".
 * Returns array of { timestamp, open, high, low, close, volume } ordered oldest to newest.
 * caller: who asks, for the refusal log. shared: false = neither the shared candle list nor its pause after a
 * failure hears of this request (the candidate dossier must not change what others get).
 * Every request waits for its turn in candle-gate.js: `maxWaitMs` at most, else [] without a request. harvest: true goes
 * first and has `timeoutMs` for everything, waiting included; retry: true = one more try inside that time after a 429.
 */
export async function fetchPoolCandles(poolAddress, opts = {}) {
  const candles = await requestPoolCandles(poolAddress, opts);
  if (poolAddress && candles.length && !opts.currency && opts.shared !== false) candleCache.note(poolAddress, opts.timeframe ?? "5m", opts.limit ?? 10, candles);
  return candles;
}

async function requestPoolCandles(poolAddress, { timeframe = "5m", limit = 10, currency = null, caller = "other", shared = true, harvest = false, timeoutMs = REQUEST_MS, retry = false, maxWaitMs = REQUEST_MS, gate = candleGate } = {}) {
  if (!poolAddress) return [];
  const end = Date.now() + timeoutMs, left = () => end - Date.now();
  const failed = () => { if (shared) candleCache.failed(); };
  try {
    let aggregate = 5;
    let type = "minute";
    if (timeframe === "1m") { aggregate = 1; type = "minute"; }
    else if (timeframe === "5m") { aggregate = 5; type = "minute"; }
    else if (timeframe === "15m") { aggregate = 15; type = "minute"; }
    else if (timeframe === "1h") { aggregate = 1; type = "hour"; }

    // currency "token" quotes prices in the pool's quote token (SOL for our pairs); default is USD.
    const url = `https://api.geckoterminal.com/api/v2/networks/solana/pools/${poolAddress}/ohlcv/${type}?aggregate=${aggregate}&limit=${limit}${currency === "token" ? "&currency=token" : ""}`;
    let res;
    for (let tries = 1; ; tries++) {
      const turn = await gate.take({ harvest, maxWaitMs: harvest ? Math.max(0, left() - 1000) : maxWaitMs });
      if (!turn.ok) {
        log(harvest ? "candle_warn" : "candle", `[CANDLE_GATE] no ${timeframe} request for ${caller}: ${turn.why}`);
        return [];
      }
      res = await observeFetch(url, fetch(url, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(harvest ? Math.min(REQUEST_MS, Math.max(1, Math.ceil(left()))) : REQUEST_MS),
      }));
      if (res.status !== 429 && res.status !== 403) break;
      const asked = retryAfterMs(res);
      gate.refused(asked);
      if (!harvest || !retry || tries > 1 || res.status !== 429) break;
      // The source says "Retry-After: 0" and then refuses for another 15 to 30 s: without a real figure, wait as long as the time allows.
      const room = left() - RETRY_ROOM_MS, wait = asked || room;
      if (wait > room || room < RETRY_MIN_WAIT_MS) break;
      log("candle_warn", `[CANDLE_REFUSED] GeckoTerminal refused ${caller} (HTTP 429); refusals in 24 h: ${candleRefusals.note(caller)}; one more try in ${Math.round(wait / 1000)} s`);
      await sleep(wait);
    }
    if (!res.ok) {
      failed();
      if (res.status === 429 || res.status === 403) log("candle_warn", `[CANDLE_REFUSED] GeckoTerminal refused ${caller} (HTTP ${res.status}); refusals in 24 h: ${candleRefusals.note(caller)}`);
      log("candle_warn", `GeckoTerminal ${timeframe} candle fetch returned HTTP ${res.status} for ${poolAddress}`);
      return [];
    }
    const data = await res.json();
    const list = data?.data?.attributes?.ohlcv_list;
    if (!Array.isArray(list) || list.length === 0) return [];

    // list is returned newest first: [timestamp, open, high, low, close, volume]
    // Reverse to chronological order (oldest -> newest)
    return list.slice(0, limit).reverse().map(([ts, open, high, low, close, volume]) => ({
      timestamp: ts,
      open: Number(open),
      high: Number(high),
      low: Number(low),
      close: Number(close),
      volume: Number(volume),
      isGreen: Number(close) >= Number(open),
    }));
  } catch (err) {
    failed();
    log("candle_error", `Failed fetching ${timeframe} candles for ${poolAddress}: ${err.message}`);
    return [];
  }
}

/**
 * The candles of ONE harvest: () → Promise of the 5m list, asked for on the first call and shared by everybody who judges
 * that harvest (trend rule and question). Always a request of its own: never served from a list fetched before it.
 */
export function harvestCandles(poolAddress, { timeoutMs = REQUEST_MS, retry = false } = {}) {
  let list = null;
  return () => (list ??= fetchPoolCandles(poolAddress, { timeframe: "5m", limit: HARVEST_BARS, caller: "harvest", harvest: true, timeoutMs, retry }));
}

/** Legacy / backwards-compatible alias for 15m candles */
export async function fetch15mCandles(poolAddress, limit = 6) {
  return fetchPoolCandles(poolAddress, { timeframe: "15m", limit });
}

/**
 * Check if recent candles are trending increasing.
 * Evaluates momentum, price structure (higher lows / higher closes), and candle color ratio.
 * Default: 6x 5m candles (30-minute lookback).
 *
 * @param {string} poolAddress
 * @param {object} [options]
 * @param {string} [options.timeframe] "5m" | "15m" (default "5m")
 * @param {number} [options.candleCount] number of candles (default 6)
 * @param {Function} [options.candles] the harvest's one 5m read (harvestCandles); without it, or for another timeframe, one request of its own
 * @returns {Promise<{ confirmed: boolean, reason: string, candles: Array, netGainPct: number }>}
 */
export async function isRebalanceTrendIncreasing(poolAddress, options = {}) {
  const timeframe = options.timeframe || "5m";
  const count = Math.max(3, Number(options.candleCount || 6));

  const candles = timeframe === "5m" && options.candles
    ? (await options.candles()).slice(-(count + 2)) // the same newest bars a request for count + 2 returns
    : await fetchPoolCandles(poolAddress, { timeframe, limit: count + 2, caller: "trend_gate", harvest: true });
  if (candles.length < count) {
    return {
      confirmed: false,
      reason: `Insufficient ${timeframe} candle history (found ${candles.length}/${count} candles)`,
      candles,
      netGainPct: 0,
    };
  }

  // Take the last `count` chronological candles: oldest -> newest
  const slice = candles.slice(-count);
  const cOldest = slice[0];
  const cLatest = slice[slice.length - 1];
  const cPrev = slice[slice.length - 2];

  const basePrice = cOldest.open > 0 ? cOldest.open : cOldest.close;
  const netGainPct = basePrice > 0 ? ((cLatest.close - basePrice) / basePrice) * 100 : 0;

  // Advancing check: latest close is higher than or equal to previous, or within tiny -0.5% boundary
  const latestAdvancing = cLatest.close >= cPrev.close || (cPrev.close > 0 && (cLatest.close - cPrev.close) / cPrev.close >= -0.005);

  const greenCount = slice.filter((c) => c.isGreen).length;
  const minGreens = Math.ceil(count * 0.6); // e.g. 4 of 6 (66%), or 3 of 4 (75%)

  // Higher lows check: compare average low of second half vs first half
  const mid = Math.floor(count / 2);
  const avgLowFirst = slice.slice(0, mid).reduce((s, c) => s + c.low, 0) / mid;
  const avgLowSecond = slice.slice(mid).reduce((s, c) => s + c.low, 0) / (count - mid);
  const higherLows = avgLowSecond >= avgLowFirst;

  // Higher closes check: latest two closes advancing
  const higherCloses = cLatest.close >= cPrev.close && cPrev.close >= slice[slice.length - 3].close;

  const hasUpwardStructure = higherCloses || higherLows || greenCount >= minGreens;
  const isTrendingUp = netGainPct > 0 && latestAdvancing && hasUpwardStructure;

  if (isTrendingUp) {
    return {
      confirmed: true,
      reason: `Past ${count} ${timeframe} candles trending increasing: net +${netGainPct.toFixed(2)}%, ${greenCount}/${count} green, latest close ${cLatest.close} vs prev ${cPrev.close}`,
      candles: slice,
      netGainPct,
      greenCount,
    };
  }

  return {
    confirmed: false,
    reason: `${count} ${timeframe} candles not trending increasing: net ${netGainPct >= 0 ? "+" : ""}${netGainPct.toFixed(2)}%, ${greenCount}/${count} green (c0=${basePrice.toFixed(6)} -> c${count - 1}=${cLatest.close.toFixed(6)})`,
    candles: slice,
    netGainPct,
    greenCount,
  };
}
