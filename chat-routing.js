/**
 * chat-routing.js — which role answers a Telegram chat message (2026-12-29; moved out of index.js). Leaf.
 *
 * A deploy request goes to the SCREENER, everything else to GENERAL. A question ABOUT a deploy ("why did you
 * deploy X?") is not a request: it needs the decision log and the closed records, which only GENERAL has.
 */
const CLOSE_INTENT = /\bclose\b|\bsell\b|\bexit\b|\bwithdraw\b/i;
const DEPLOY_REQUEST = /\bdeploy\b|\bopen position\b|\blp into\b|\badd liquidity\b/i;
// "why …" anywhere in a sentence's opening, or a question about something already done.
const EXPLANATION = /^\W*(?:(?:hey|hi|ok|okay|so|and|but|please|pls|bot|claude|can you|could you|tell me|explain|explain to me)\b[\s,]*)*(?:why|how come|what made you|what was the reason|what(?:['’]s| is) the reason|for what reason)\b|\bwhy (?:did|didn['’]?t|have|haven['’]?t|do|don['’]?t|does|doesn['’]?t|was|wasn['’]?t|were|is|isn['’]?t|are|no|not|would|won['’]?t)\b|\bwhy['’]d you\b|\bwhat made you\b|\bwhat was the reason\b|\breasons? (?:for|behind|you)\b/i;

export const isExplanationQuestion = (text) => EXPLANATION.test(String(text ?? ""));

export function chatRole(text) {
  const t = String(text ?? "");
  const m = CLOSE_INTENT.test(t) ? null : DEPLOY_REQUEST.exec(t);
  // The question has to come before the deploy word: "deploy X, why not" is still a request.
  return m && !isExplanationQuestion(t.slice(0, m.index + m[0].length)) ? "SCREENER" : "GENERAL";
}
