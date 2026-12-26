/**
 * scripts/replay/entry_path.js — one prepared unit per bot position for the two path replays
 * registered 2026-12-25 (wide-range-loose-stop, shape-by-volume-trend): own ticks to the live close,
 * then pool ticks and 5-minute candles to deploy + 48 h, the modelled live result and what the hourly
 * candles said at the entry. Inclusion is decided here, before any arm runs.
 */
import { feeConstant, baseline, extensionPath, HORIZON_MS, MAX_ERR_PP } from "./yunus_flip_replay.js";
import { distanceFromHigh, volumeTrend } from "./entry_context.js";
import { quantile } from "./bidask_flip_replay.js";
import { loadDir, loadPoolTicks, candleStore, pathPopulation, OUTAGE } from "./entry_path_data.js";
import { IMPOSED_FAMILIES } from "./wide_range_replay.js";

/** Hourly candles plus the 5-minute candles of the entry hour. */
export function entryCandles(store, pool, entryS) {
  const hour = Math.floor(entryS / 3600) * 3600;
  return [...store.get(pool, "hour"), ...store.get(pool, "m5").filter((k) => k.t >= hour && k.t < entryS)];
}

export function prepareUnit(u, poolTicks, m5, hourly, offHigh) {
  const from = u.deployMs - 3_600_000, to = u.deployMs + HORIZON_MS + 3_600_000;
  const pt = poolTicks.filter((x) => x.t >= from && x.t <= to);
  const ks = m5.filter((k) => k.t * 1000 >= from && k.t * 1000 <= to);
  const ext = extensionPath(u, u.own, pt, ks);
  if (!ext.usable) return { reason: `no_path:${ext.why}` };
  const base = baseline(u, u.own);
  if (!(Math.abs(base.err) <= MAX_ERR_PP)) return { reason: "model_error" };
  const fc = feeConstant({ lo: u.lo, hi: u.hi, binStep: u.binStep, C: u.C, strategy: u.strategy }, u.own, u.fees);
  const path = u.own.map((x) => ({ t: x.t, a: x.a, post: false }));
  if (IMPOSED_FAMILIES.has(u.exit_family) && path[path.length - 1].t < u.closeMs) path.push({ t: u.closeMs, a: path[path.length - 1].a, post: false });
  for (const x of ext.path) path.push({ t: x.t, a: x.a, post: true });
  return { reason: null, unit: u, path, base, c: fc.c, ext, offHigh, hourly };
}

export function prepare(D) {
  const data = loadDir(D), pool = loadPoolTicks(D), store = candleStore(D);
  const { units, excluded } = pathPopulation(data);
  const out = [], named = [], cov = { pool_min: 0, candle_min: 0, mad: [], outage_in_path: 0 };
  for (const u of units) {
    const s = u.deployMs / 1000, hourly = store.get(u.pool, "hour");
    const x = prepareUnit(u, pool.get(u.pool) || [], store.get(u.pool, "m5"), hourly, distanceFromHigh(entryCandles(store, u.pool, s), s));
    if (x.reason) { excluded[x.reason] = (excluded[x.reason] || 0) + 1; named.push(`${u.pool_name} ${u.position.slice(0, 8)} ${x.reason}`); continue; }
    cov.pool_min += x.ext.minutes.pool; cov.candle_min += x.ext.minutes.candle;
    if (x.ext.cal) cov.mad.push(x.ext.cal.mad);
    if (u.closeMs < OUTAGE[1] && u.deployMs + HORIZON_MS > OUTAGE[0]) cov.outage_in_path++;
    x.trend = volumeTrend(hourly, s);
    x.trend6 = volumeTrend(hourly, s, 6);
    out.push(x);
  }
  const mad = quantile(cov.mad, 0.5);
  return { units: out, excluded, named, coverage: { included: out.length, pool_share: cov.pool_min / (cov.pool_min + cov.candle_min), mad_median: mad, outage_in_path: cov.outage_in_path } };
}
