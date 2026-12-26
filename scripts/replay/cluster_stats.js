/**
 * scripts/replay/cluster_stats.js — cluster (base token / day) statistics shared by the five replays
 * registered 2026-12-25 (docs/experiments/: regime-throttle, size-tiers-by-token-age,
 * wide-range-loose-stop, shape-by-volume-trend, entry-distance-from-high). Pure.
 */
import { mulberry32, quantile } from "./bidask_flip_replay.js";

export const RESAMPLES = 5000;
export const SEED = 20261225;
export const sum = (xs) => xs.reduce((s, x) => s + x, 0);
export const mean = (xs) => (xs.length ? sum(xs) / xs.length : null);
export const share = (xs, f) => (xs.length ? xs.filter(f).length / xs.length : null);

export function groupBy(rows, keyOf) {
  const m = new Map();
  for (const r of rows) { const k = keyOf(r); if (!m.has(k)) m.set(k, []); m.get(k).push(r); }
  return m;
}

/** 90 % percentile interval of stat(rows) when whole clusters are resampled; null draws are skipped and counted. */
export function clusterCI(rows, keyOf, stat, { resamples = RESAMPLES, seed = SEED, lo = 0.05, hi = 0.95 } = {}) {
  const clusters = [...groupBy(rows, keyOf).values()];
  if (!clusters.length) return { lo: null, hi: null, clusters: 0, skipped: 0 };
  const rnd = mulberry32(seed);
  const out = [];
  let skipped = 0;
  for (let b = 0; b < resamples; b++) {
    const draw = [];
    for (let i = 0; i < clusters.length; i++) for (const r of clusters[Math.floor(rnd() * clusters.length)]) draw.push(r);
    const v = stat(draw);
    if (v == null || !Number.isFinite(v)) skipped++; else out.push(v);
  }
  return { lo: out.length ? quantile(out, lo) : null, hi: out.length ? quantile(out, hi) : null, clusters: clusters.length, skipped };
}

/** Leave one cluster out: the cluster whose removal lowers stat(rows) most ("contributes most"), and stat without it. */
export function withoutTopCluster(rows, keyOf, stat) {
  let best = null;
  for (const k of groupBy(rows, keyOf).keys()) {
    const v = stat(rows.filter((r) => keyOf(r) !== k));
    if (v != null && Number.isFinite(v) && (best == null || v < best.value)) best = { cluster: k, value: v };
  }
  return best;
}

/** Split at the median time: first half = the floor(n/2) earliest. */
export function halves(rows, timeOf) {
  const s = [...rows].sort((a, b) => timeOf(a) - timeOf(b));
  const h = Math.floor(s.length / 2);
  return [s.slice(0, h), s.slice(h)];
}

/** Record helpers shared by the record-based experiments. */
export const isBotDeploy = (r) => r.adopted !== true && r.owner !== "operator" && r.rebalance_leg !== true;
export const closeMs = (r) => Date.parse(r.recorded_at);
export const entryMs = (r) => closeMs(r) - Number(r.minutes_held) * 60_000;
export const num = (v) => (v == null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));
