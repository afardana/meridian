import { dataPath } from "./repo-root.js";
import { makeDocStore } from "./db/doc-store.js";
import { archiveHistory } from "./db/history-archive.js";
import { fmtWib } from "./wib-time.js";
import { decisionWithoutBotShare } from "./bot-share.js";

const DECISION_LOG_FILE = dataPath("decision-log.json");
const MAX_DECISIONS = 100;
const _store = makeDocStore("decision-log", DECISION_LOG_FILE, () => ({ decisions: [] }));

function load() { return _store.get(); }
function save(data) { _store.set(data); }

function sanitize(value, maxLen = 280) {
  if (value == null) return null;
  return String(value).replace(/\s+/g, " ").trim().slice(0, maxLen) || null;
}

/** Same cause, whatever the figures ("Insufficient SOL (0.412 < 0.5)"). */
const skipKey = (d) => `${d.actor}|${d.summary}|${String(d.reason ?? "").replace(/[\d.,]+/g, "#")}`;

/**
 * A screening cycle that could not start is one entry with a count, not one entry per cycle (2026-12-29:
 * 61 of the 100 entries were "Screening skipped", so the log covered 8 hours). Only within the skips at the
 * top of the log: once anything else happened, a new entry starts. `ts` and `reason` are the latest,
 * `first_ts` the first.
 */
function collapseSkip(data, decision) {
  for (const [i, d] of data.decisions.entries()) {
    if (d.type !== "skip") return null;
    if (skipKey(d) !== skipKey(decision)) continue;
    data.decisions.splice(i, 1);
    const merged = { ...d, ts: decision.ts, reason: decision.reason, first_ts: d.first_ts ?? d.ts, count: (d.count ?? 1) + 1 };
    data.decisions.unshift(merged);
    return merged;
  }
  return null;
}

export function appendDecision(entry) {
  const data = load();
  const decision = {
    id: `dec_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    ts: new Date().toISOString(),
    type: entry.type || "note",
    actor: entry.actor || "GENERAL",
    pool: entry.pool || null,
    pool_name: sanitize(entry.pool_name || entry.pool, 120),
    position: entry.position || null,
    summary: sanitize(entry.summary),
    reason: sanitize(entry.reason, 500),
    risks: Array.isArray(entry.risks) ? entry.risks.map((r) => sanitize(r, 140)).filter(Boolean).slice(0, 6) : [],
    metrics: entry.metrics || {},
    rejected: Array.isArray(entry.rejected) ? entry.rejected.map((r) => sanitize(r, 180)).filter(Boolean).slice(0, 8) : [],
    intel_score: entry.intel_score ? {
      total: entry.intel_score.total,
      safety: entry.intel_score.safety,
      yield: entry.intel_score.yield,
      momentum: entry.intel_score.momentum,
      trust: entry.intel_score.trust,
    } : null,
  };
  const merged = decision.type === "skip" ? collapseSkip(data, decision) : null;
  if (merged) {
    save(data);
    return merged;
  }
  data.decisions.unshift(decision);
  if (data.decisions.length > MAX_DECISIONS) archiveHistory("decision-log", data.decisions.slice(MAX_DECISIONS), { tsField: "ts" });
  data.decisions = data.decisions.slice(0, MAX_DECISIONS);
  save(data);
  return decision;
}

export function getRecentDecisions(limit = 10) {
  const data = load();
  return (data.decisions || []).slice(0, limit);
}

export function getDecisionSummary(limit = 6) {
  const decisions = getRecentDecisions(limit).map(decisionWithoutBotShare); // this text is for a model
  if (!decisions.length) return "No recent structured decisions yet.";
  return decisions.map((d, i) => {
    const bits = [
      `${i + 1}. ${fmtWib(d.ts, "datetime") ?? ""} [${d.actor}] ${d.type.toUpperCase()}${d.pool_name || d.pool ? ` ${d.pool_name || d.pool}` : ""}`,
      d.count > 1 ? `${d.count} times since ${fmtWib(d.first_ts, "datetime")}` : null,
      d.summary ? `summary: ${d.summary}` : null,
      d.reason ? `reason: ${d.reason}` : null,
      d.risks?.length ? `risks: ${d.risks.join(", ")}` : null,
      d.rejected?.length ? `rejected: ${d.rejected.join(" | ")}` : null,
    ].filter(Boolean);
    return bits.join(" | ");
  }).join("\n");
}
