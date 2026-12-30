// Last screening verdict of the model, kept in memory (and in decline-store.js for a restart) so that a "screening skipped" report
// (declined-set fingerprint / verdict cache) does not erase what the model decided and why.
// Display only: nothing here feeds a screening decision. Leaf module.
import { fmtWib } from "./wib-time.js";
import { llmTookText } from "./llm-timing.js";

export const VERDICT_MAX_AGE_MS = 6 * 60 * 60 * 1000;
const REASON_MAX_CHARS = 280;
const MAX_NAMES = 6;

let _last = null;

/** Short reason from the model's text: no think tags / markdown noise, one line, cut at a boundary. */
export function extractVerdictReason(text, maxChars = REASON_MAX_CHARS) {
  const s = String(text ?? "")
    .replace(/<think>[\s\S]*?<\/think>/gi, " ")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/[*_`#>~|]+/g, "")
    .replace(/[─━—-]{3,}/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (s.length <= maxChars) return s;
  const cut = s.slice(0, maxChars);
  const sentence = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("! "), cut.lastIndexOf("? "));
  if (sentence >= maxChars * 0.5) return `${cut.slice(0, sentence + 1)}…`;
  const sp = cut.lastIndexOf(" ");
  return `${(sp >= maxChars * 0.5 ? cut.slice(0, sp) : cut).replace(/[\s,;:.\-]+$/, "")}…`;
}

function pairNames(candidates) {
  const names = [];
  for (const c of candidates || []) {
    const raw = typeof c === "string" ? c : c?.pool?.name ?? c?.name;
    if (typeof raw !== "string" || !raw.trim()) continue;
    names.push(raw.trim().replace(/-SOL$/i, ""));
    if (names.length >= MAX_NAMES) break;
  }
  return names;
}

/** Remember the model's answer and what it took (llm-timing.js). Call only on the path where the model actually answered. */
export function noteScreenVerdict({ at, text, deployed = false, candidates = [], took = null } = {}) {
  try {
    const reason = extractVerdictReason(text);
    if (!reason || !Number.isFinite(at)) return false;
    _last = { at, reason, deployed: !!deployed, names: pairNames(candidates), took };
    return true;
  } catch {
    return false;
  }
}

export const lastScreenVerdict = () => _last;
export function restoreScreenVerdict(v) { if (v) _last = v; }

export function resetScreenVerdict() {
  _last = null;
}

/** `base` (plus the cooldown note) unchanged when there is no verdict or it is older than the age limit. */
export function skipReportWithVerdict({ base, now = Date.now(), cooldownMinLeft = null, maxAgeMs = VERDICT_MAX_AGE_MS } = {}) {
  let out = base;
  if (Number.isFinite(cooldownMinLeft) && cooldownMinLeft > 0) {
    out = `${base.replace(/\.$/, "")} (re-ask in ${Math.round(cooldownMinLeft)}m).`;
  }
  try {
    const v = _last;
    if (!v) return out;
    const ageMs = now - v.at;
    if (!(ageMs >= 0) || ageMs > maxAgeMs) return out;
    const ageMin = Math.round(ageMs / 60000);
    const names = v.names.length ? `${v.names.join(", ")}: ` : "";
    const took = llmTookText(v.took);
    const label = v.deployed ? "DEPLOYED — " : "";
    return `${out}\n\nLast model verdict · ${fmtWib(v.at, "time")} (${ageMin}m ago${took ? `, ${took}` : ""}) · ${names}${label}${v.reason}`;
  } catch {
    return out;
  }
}
