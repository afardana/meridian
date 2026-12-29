/**
 * lper-signal.js — what the top LPs of a candidate pool are doing (advisory, plan #3).
 *
 * Range style, width, hold time and results of the pool's top LPs for the SCREENER candidate
 * blocks, from tools/study.js: LPAgent when the operator has a key, else our own study from chain
 * and Meteora public data, else the relay. Deterministic enrichment (like fee-efficiency /
 * organic-momentum), so no extra LLM tool-call. See docs/plans/03-lpagent-screener-signal.md.
 */

import { studyTopLPers, DEGRADED_TTL_MS, STUDY_BUDGET_MS, MIN_RUN_MS } from "./tools/study.js";
import { log } from "./logger.js";

const _cache = new Map(); // pool_address -> { ts, ttl, data }
const TTL_MS = 30 * 60 * 1000; // matches LPAgent's ~30m server-side aggregate cache

/**
 * Fetch (cached) the study for a pool. Never throws; a failure is null, so the caller simply
 * omits the line. Kept TTL_MS; a failure or a study with a failed part DEGRADED_TTL_MS (5 min).
 * The failure itself is logged by tools/study.js, once per cause per 10 min.
 */
export async function getCachedLpStudy(poolAddress, { budgetMs = STUDY_BUDGET_MS } = {}) {
  if (!poolAddress) return null;
  const cached = _cache.get(poolAddress);
  if (cached && Date.now() - cached.ts < cached.ttl) return cached.data;
  let data = null;
  try {
    const study = await studyTopLPers({ pool_address: poolAddress, limit: 4 }, { budgetMs });
    if (study?.out_of_time) return null; // nothing learned about the pool: not kept
    if (!study?.error) data = study;
  } catch (e) {
    log("screening", `LP study skipped for ${poolAddress.slice(0, 8)}: ${e.message}`);
  }
  _cache.set(poolAddress, { ts: Date.now(), ttl: !data || data.degraded ? DEGRADED_TTL_MS : TTL_MS, data });
  return data;
}

export const CYCLE_BUDGET_MS = 8000;
const CYCLE_PARALLEL = 2;

/**
 * The studies of ONE screening cycle: { [pool]: study | null }. All of them share budgetMs (the PnL
 * poller can be paused meanwhile), two at a time. A pool there is no time left for gets no line;
 * that is not a failure of the pool or of a source, so nothing is cached or paused. Never throws.
 */
export async function getLpStudiesForCycle(poolAddresses, { budgetMs = CYCLE_BUDGET_MS } = {}) {
  const startedAt = Date.now();
  const left = () => budgetMs - (Date.now() - startedAt);
  const out = Object.fromEntries(poolAddresses.map((p) => [p, null]));
  const queue = [];
  for (const p of new Set(poolAddresses)) {
    const cached = peekCachedLpStudy(p);
    if (cached.hit) out[p] = cached.data; else queue.push(p);
  }
  if (!queue.length) return out;
  let timer;
  const deadline = new Promise((resolve) => { timer = setTimeout(resolve, budgetMs); });
  const workers = Array.from({ length: CYCLE_PARALLEL }, async () => {
    while (queue.length && left() >= MIN_RUN_MS) {
      const p = queue.shift();
      const study = await getCachedLpStudy(p, { budgetMs: left() });
      if (left() > 0) out[p] = study;
    }
  });
  // A study another caller started has its own, later deadline: do not wait for it past ours.
  await Promise.race([Promise.all(workers), deadline]);
  clearTimeout(timer);
  return { ...out };
}

/**
 * What getCachedLpStudy would answer WITHOUT a request: `{ hit: true, data }` while the
 * pool's entry is fresh, else `{ hit: false }`. Never fetches, never writes the cache. Used by
 * a screening cycle that skips the model before its LP study (efficiency review L1), so the
 * Darwinian signal capture still carries the study when it is cached.
 */
export function peekCachedLpStudy(poolAddress) {
  if (!poolAddress) return { hit: true, data: null };
  const cached = _cache.get(poolAddress);
  if (cached && Date.now() - cached.ts < cached.ttl) return { hit: true, data: cached.data };
  return { hit: false };
}

const sanitizeStyle = (s) => String(s == null ? "" : s).replace(/[^a-z0-9_-]/gi, "").slice(0, 20);

/**
 * suggested_style from LPAgent may be a plain string OR an object
 * ({ strategy, rangeStyle }). Coerce to a sanitized range-style label, or null.
 */
function extractSuggestedStyle(raw) {
  if (!raw || raw === "unknown") return null;
  if (typeof raw === "string") return sanitizeStyle(raw) || null;
  if (typeof raw === "object") {
    const v = raw.rangeStyle || raw.range_style || raw.style || raw.strategy;
    return v ? (sanitizeStyle(v) || null) : null;
  }
  return null;
}

/** Consensus range-style across the studied winners → { name, count, total } or null. */
export function lperConsensusStyle(study) {
  const styles = study?.patterns?.preferred_range_styles || {};
  const entries = Object.entries(styles).filter(([k]) => k && k !== "unknown");
  if (!entries.length) return null;
  const total = entries.reduce((s, [, c]) => s + c, 0);
  const [name, count] = entries.sort((a, b) => b[1] - a[1])[0];
  return { name: sanitizeStyle(name), count, total };
}

const SOURCE_NOTE = {
  "chain+meteora": "chain + Meteora, open LPs only",
  lpagent: "LPAgent",
  relay: "LPAgent via relay",
};

/** Who the line is about: "winners" only when a positive PnL of every one of them is known. */
function whoLabel(study, count) {
  const p = study.patterns || {};
  if (study.source === "lpagent") return p.profitable_count === count ? `${count} winners` : `${count} best by PnL`;
  if (study.source !== "chain+meteora") return `${count} winners`; // the relay's shape, as before
  const found = p.scan_incomplete ? " found, list incomplete" : "";
  if (p.ranked_by === "open_liquidity") return `${count} largest open LPs${found} (PnL unknown)`;
  // The best few of a sample are nearly always in profit; the whole sample says more.
  return `${count} best of ${p.candidate_count} largest open LPs${found} (${p.candidates_in_profit}/${p.candidate_count} in profit)`;
}

/**
 * One advisory candidate-block line on what the top LPers on this pool are doing.
 * Returns null when there's no usable study data (so `.filter(Boolean)` drops it).
 * All interpolated fields are numeric or sanitized-enum — safe to put in the prompt.
 */
export function formatTopLperStyle(study) {
  if (!study || !Array.isArray(study.lpers) || study.lpers.length === 0) return null;
  const p = study.patterns || {};
  const lpers = study.lpers;
  const count = p.top_lper_count || lpers.length;

  const consensus = lperConsensusStyle(study);
  const widths = lpers.flatMap((l) => (l.positions || []).map((pos) => pos.range_width_pct))
    .filter((w) => Number.isFinite(w) && w > 0);
  const avgBins = widths.length ? Math.round(widths.reduce((s, w) => s + w, 0) / widths.length) : null;
  const wins = lpers.map((l) => l.summary?.win_rate).filter((w) => Number.isFinite(w));
  const avgWin = wins.length ? Math.round((wins.reduce((s, w) => s + w, 0) / wins.length) * 100) : null;
  const hold = Number.isFinite(p.avg_hold_hours) ? p.avg_hold_hours : null;
  const openPnl = Number.isFinite(p.avg_open_pnl_pct) ? p.avg_open_pnl_pct : null;
  const suggested = extractSuggestedStyle(p.suggested_style);

  // In our own and the LPAgent study a missing figure is null, so a 0 there is a measured 0.
  const measured = study.source === "chain+meteora" || study.source === "lpagent";
  const roi = measured && Number.isFinite(p.avg_roi_pct) ? p.avg_roi_pct : null;

  const parts = [
    whoLabel(study, count),
    consensus ? `style=${consensus.name} (${consensus.count}/${consensus.total})` : null,
    avgBins != null ? `~${avgBins} bins` : null,
    // hold/win come back as 0 when the relay hasn't populated them — omit rather than mislead.
    hold != null && (hold > 0 || measured) ? `hold ${hold}h` : null,
    avgWin != null && (avgWin > 0 || measured) ? `win ${avgWin}%` : null,
    openPnl != null ? `open_pnl ${openPnl >= 0 ? "+" : ""}${openPnl}%` : null,
    roi != null ? `pnl/deposits ${roi >= 0 ? "+" : ""}${roi}%` : null,
  ].filter(Boolean);
  let line = `top_lpers: ${parts.join(", ")}`;
  if (suggested) line += ` [suggested: ${suggested}]`;
  if (SOURCE_NOTE[study.source]) line += ` [source: ${SOURCE_NOTE[study.source]}]`;
  return line;
}
