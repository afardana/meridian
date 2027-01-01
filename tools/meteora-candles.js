import { barsFrom5m } from "../candle-cache.js";
import { fetchWithDeadline } from "../http-deadline.js";
import { log } from "../logger.js";
import { config } from "../config.js";
import { proDeploys } from "../venues/dlmm-pro/screen.js";
import { isProPool } from "../venues/dlmm-pro/venue.js"; // the DLMM API answers 200 without bars for a Pro pool

/**
 * Second source of a pool's candles, for facts shown to a model when GeckoTerminal cannot be asked (2026-12-30).
 * Meteora's DLMM Data API, documented limit 30 requests a second. NEVER for the harvest's trend rule: prices are the
 * active bin's in the QUOTE token (SOL), GeckoTerminal's are trade prices in USD with the pool fee in them. On five
 * pools the closes differed by 1.2 % in the middle and up to 5 %, and the rule decided the same only 263 of 330 times.
 * At most 96 bars a request ("time range too large" above); volume is in USD; bars without a trade are left out, as at
 * GeckoTerminal. → the shape of fetchPoolCandles, oldest first, with `source: "meteora"` on the array; [] on any failure.
 */
const SECONDS = { "5m": 300, "1h": 3600 };
const MAX_BARS = 96;
export async function fetchMeteoraCandles(poolAddress, { timeframe = "5m", limit = MAX_BARS } = {}) {
  const from15 = timeframe === "15m", step = SECONDS[from15 ? "5m" : timeframe];
  if (!poolAddress || !step) return [];
  try {
    const end = Math.floor(Date.now() / 1000), bars = Math.min(MAX_BARS, limit * (from15 ? 3 : 1));
    const res = await fetchWithDeadline(`https://${proDeploys(config.management) && isProPool(poolAddress) ? "dlmm-pro" : "dlmm"}.datapi.meteora.ag/pools/${poolAddress}/ohlcv?timeframe=${from15 ? "5m" : timeframe}&start_time=${end - bars * step}&end_time=${end}`, { headers: { Accept: "application/json" } }, { timeoutMs: 2500, label: "Meteora candles" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const list = (await res.json())?.data;
    const traded = (Array.isArray(list) ? list : []).filter((c) => c?.volume > 0 && c.close > 0 && c.open > 0)
      .map((c) => ({ timestamp: c.timestamp, open: c.open, high: c.high, low: c.low, close: c.close, volume: c.volume, isGreen: c.close >= c.open }));
    return Object.assign((from15 ? barsFrom5m(traded, 15) : traded).slice(-limit), { source: "meteora" });
  } catch (e) {
    log("candle_warn", `Meteora ${timeframe} candle fetch failed: ${e.message}`);
    return [];
  }
}
