/**
 * token-story.js — what a model is told about a token's story (2026-12-29). Leaf.
 *
 * Jupiter's ChainInsight answers "Narrative is being generated…" for tokens it has no story for (every token
 * tried on 2026-12-29, USDC included). That text says nothing about the token and is not shown as a story.
 * Only the wording for a model lives here: the code's own filters keep reading the service's raw answer.
 */
const PLACEHOLDER = /^(?:the |a |this )?(?:token |chain ?)?(?:narrative|story|insight|summary|analysis)(?: \w+){0,4} being (?:generated|prepared|processed|created)\b|^(?:generating|pending|n\/a|none|null)\W*$/i;

// What the service gave to the last lookups of this process: story | none | error (env-snapshot.js).
const _lookups = [];
export function noteStoryLookup(kind, now = Date.now()) {
  _lookups.push({ kind, at: now });
  if (_lookups.length > 10) _lookups.shift();
}
export function storyServiceState() {
  if (!_lookups.length) return { state: "unknown", why: "not asked since the start" };
  const n = (k) => _lookups.filter((x) => x.kind === k).length;
  const at = _lookups.at(-1).at, of = `the last ${_lookups.length} lookups`;
  if (n("error") === _lookups.length) return { state: "down", why: `${of} failed`, at };
  return n("story") ? { state: n("error") ? "degraded" : "ok", why: `a story in ${n("story")} of ${of}`, at } : { state: "none", why: `0 of ${of}`, at };
}
export const resetStoryLookupsForTests = () => { _lookups.length = 0; };

/** The story text, or null when the service gave none. */
export function tokenStory(answer) {
  const text = typeof answer?.narrative === "string" ? answer.narrative.trim() : "";
  if (!text || (text.length < 200 && PLACEHOLDER.test(text))) return null;
  return text;
}

export const NO_STORY = "not available (the story service gives none; this says nothing about the token)";

/** The get_token_narrative tool's answer. */
export function narrativeForModel(answer) {
  if (!answer || typeof answer !== "object" || answer.error || tokenStory(answer)) return answer;
  return { mint: answer.mint, narrative: null, story: NO_STORY };
}
