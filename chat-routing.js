/**
 * chat-routing.js — which role answers a Telegram chat message (2026-12-29; moved out of index.js). Leaf.
 *
 * A deploy request goes to the SCREENER, everything else to GENERAL. A question ABOUT a deploy ("why did you
 * deploy X?", "did you deploy today?") is not a request: it needs the decision log and the closed records, which
 * only GENERAL has. Nor is being told not to deploy.
 */
const CLOSE_INTENT = /\bclose\b|\bsell\b|\bexit\b|\bwithdraw\b/i;
const DEPLOY_REQUEST = /\bdeploy\b|\bopen position\b|\blp into\b|\badd liquidity\b/i;
// "why …" anywhere in a sentence's opening, or a question about something already done.
const EXPLANATION = /^\W*(?:(?:hey|hi|ok|okay|so|and|but|please|pls|bot|claude|can you|could you|tell me|explain|explain to me)\b[\s,]*)*(?:why|how come|what made you|what was the reason|what(?:['’]s| is) the reason|for what reason)\b|\bwhy (?:did|didn['’]?t|have|haven['’]?t|do|don['’]?t|does|doesn['’]?t|was|wasn['’]?t|were|is|isn['’]?t|are|no|not|would|won['’]?t)\b|\bwhy['’]d you\b|\bwhat made you\b|\bwhat was the reason\b|\breasons? (?:for|behind|you)\b/i;

export const isExplanationQuestion = (text) => EXPLANATION.test(String(text ?? ""));

// Asking whether something was deployed. ("Can you deploy X?" is a request.)
const PAST_QUESTION = /\b(?:did|didn['’]?t|have|haven['’]?t|has|hasn['’]?t|had) (?:you|we|i|the bot|it|meridian)\b|\bwhen (?:do|will|was|were|would)\b|\bhow (?:many|often)\b/i;
const DEPLOY_ANY_FORM = /\bdeploy(?:ed|ing|s|ments?)?\b|\bopen(?:ed)? (?:a |any |the |new )*positions?\b/i;

/** A question about past or possible deploys, for the tools it needs: the reasons, or whether and what. */
export function isDeployQuestion(text) {
  return isExplanationQuestion(text) || String(text ?? "").split(/[.!?]+(?=\s|$)|[\n;]/).some((s) => {
    const m = DEPLOY_ANY_FORM.exec(s);
    return !!m && PAST_QUESTION.test(s.slice(0, m.index));
  });
}

// Told not to: the negation belongs to the deploy word itself ("don't wait, deploy X" does not).
const NEGATED = /\b(?:do\s+not|don['’]?t|never|not|no|stop|without|avoid|shouldn['’]?t|mustn['’]?t)\s+(?:(?:want|like|need)\s+)?(?:(?:you|the bot|ever|even|just|please|to|any|anything|new|more|another|the|a)\s+)*$/i;
const IMPERATIVE = /^\W*(?:(?:and|but|just|instead|please|now|then|rather|only)\b\W*)*$/i;

/** Does one sentence ask for a deploy? A question or a "don't" covers the rest of it, except a clause that starts with the order. */
function requestsDeploy(sentence) {
  const s = sentence.replace(/\bwhy (?:wait|not)\s*[,:—–-]+/gi, "");
  let covered = false;
  for (const m of s.matchAll(new RegExp(DEPLOY_REQUEST.source, "gi"))) {
    const before = s.slice(0, m.index);
    if (/[,:—–]/.test(before) && IMPERATIVE.test(before.split(/[,:—–]/).at(-1))) return true;
    if (!covered && !isExplanationQuestion(before + m[0]) && !PAST_QUESTION.test(before) && !NEGATED.test(before)) return true;
    covered = true;
  }
  return false;
}

export function chatRole(text) {
  const t = String(text ?? "");
  if (CLOSE_INTENT.test(t)) return "GENERAL";
  // Sentence by sentence: "Why wait? Deploy X now" is a request, "deploy X, why not" too.
  return t.split(/[.!?]+(?=\s|$)|[\n;]/).some(requestsDeploy) ? "SCREENER" : "GENERAL";
}
