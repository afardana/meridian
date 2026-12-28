/**
 * The position agent's answer (plan 20, C.6): one bare JSON object, parsed strictly and clamped to
 * the bounds the caller hands in. Clamping only ever narrows; whatever cannot be read exactly is
 * "unusable", and an unusable answer means the fixed rule acts. Pure (untrusted-text.js only).
 *
 * bounds (position-agent-context.js offers them to the model in the same words):
 *   allowed         the actions of this question, at a rule breach ["let_rule_act","defer"], else of hold / close / claim / note
 *   family          the breached rule's family (defer only)
 *   maxMinutes      longest deferral that may be granted now
 *   minFloorPnlPct  lowest floor that may be granted now
 *   pnlPct          the reading the question shows; a floor must lie under it
 */
import { untrustedText } from "./untrusted-text.js";

export const AGENT_ACTIONS = Object.freeze(["let_rule_act", "defer", "hold", "close", "claim", "note"]);
export const REASON_MAX = 300;
const ANSWER_MAX_CHARS = 4_000;
const KEYS = new Set(["action", "family", "minutes", "floor_pnl_pct", "reason", "confidence"]);

const bad = (why) => ({ ok: false, why });
const isNum = (v) => typeof v === "number" && Number.isFinite(v);

/** → { ok: true, answer } | { ok: false, why }. Never throws. */
export function parseAgentAnswer(text, bounds = {}) {
  if (typeof text !== "string") return bad("no text");
  const raw = text.trim();
  if (!raw) return bad("empty answer");
  if (raw.length > ANSWER_MAX_CHARS) return bad("answer too long");
  if (raw[0] !== "{" || raw[raw.length - 1] !== "}") return bad("not a bare JSON object");
  let o;
  try { o = JSON.parse(raw); } catch { return bad("not valid JSON"); }
  if (!o || typeof o !== "object" || Array.isArray(o)) return bad("not a JSON object");
  const extra = Object.keys(o).find((k) => !KEYS.has(k));
  if (extra !== undefined) return bad(`unexpected key ${untrustedText(extra, 30) ?? "?"}`);

  const allowed = Array.isArray(bounds.allowed) ? bounds.allowed : [];
  if (typeof o.action !== "string" || !AGENT_ACTIONS.includes(o.action)) return bad("unknown action");
  if (!allowed.includes(o.action)) return bad(`action ${o.action} is not offered here`);
  if (typeof o.reason !== "string") return bad("reason missing");
  const reason = untrustedText(o.reason, REASON_MAX);
  if (!reason) return bad("reason empty");
  if (o.confidence != null && !(isNum(o.confidence) && o.confidence >= 0 && o.confidence <= 1)) return bad("confidence is not a number from 0 to 1");
  // Numbers a model left in for another action are harmless, non-numbers are not a readable answer.
  for (const k of ["minutes", "floor_pnl_pct"]) if (o[k] != null && !isNum(o[k])) return bad(`${k} is not a number`);
  if (o.family != null && typeof o.family !== "string") return bad("family is not text");

  const answer = { action: o.action, family: null, minutes: null, floor_pnl_pct: null, reason, confidence: o.confidence ?? null, clamped: null };
  if (o.action !== "defer") return { ok: true, answer };

  if (!bounds.family) return bad("no rule is breached");
  if (o.family != null && o.family !== bounds.family) return bad("family is not the breached rule");
  if (!(isNum(bounds.maxMinutes) && bounds.maxMinutes > 0) || !isNum(bounds.minFloorPnlPct)) return bad("no deferral may be granted");
  if (!(isNum(o.minutes) && o.minutes > 0)) return bad("minutes missing");
  if (!isNum(o.floor_pnl_pct)) return bad("floor_pnl_pct missing");
  const minutes = Math.min(o.minutes, bounds.maxMinutes);
  const floor = Math.max(o.floor_pnl_pct, bounds.minFloorPnlPct);
  if (isNum(bounds.pnlPct) && floor >= bounds.pnlPct) return bad("the floor is not under the current PnL");
  const clamped = [
    minutes !== o.minutes ? `minutes ${o.minutes} → ${minutes}` : null,
    floor !== o.floor_pnl_pct ? `floor ${o.floor_pnl_pct} → ${floor}` : null,
  ].filter(Boolean).join(", ") || null;
  return { ok: true, answer: { ...answer, family: bounds.family, minutes, floor_pnl_pct: floor, clamped } };
}
