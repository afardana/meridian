/**
 * bot-share.js — the share of holders flagged as bots is RECORDED ONLY (operator, 2026-12-29). Leaf.
 *
 * No filter, score, weight or setting reads it, and no model is shown it. The figure still arrives in
 * token data and is stored with each deploy (signal snapshot, fresh-lane paper capture), so this module
 * names what is left out on the way to a model: the fields, and older stored text (lessons,
 * decisions) that argues from the share or from its removed limits.
 */

/** Field names that carry the share; dropped at any depth by jsonForModel (market-pnl.js). */
export const BOT_SHARE_FIELDS = Object.freeze(["bot_holders_pct", "gmgn_bot_degen_pct", "bot_holder_pct", "bot_pct"]);

// Narrow on purpose: a missed old phrase costs little, a hidden lesson about the bot itself costs more.
// Only the plural "bots" next to a percentage counts, never "bot" (a bot stop, bot deploys, 80% bot).
const MENTION = /bot[_\s-]?holder|bot[_\s-]?degen|\bbots\b[\s=:<>≥≤~(]*(?:at |is |are |of |above |over )?\d+(?:\.\d+)?\s*%|\d\s*%\s*(?:are |of (?:the )?holders are )?bots\b/i;

/** Does this text speak about the share of bot holders (or a removed limit on it)? */
export function mentionsBotShare(text) {
  return typeof text === "string" && MENTION.test(text);
}

const withoutClauses = (text) => mentionsBotShare(text)
  ? text.split(/(?<=[.;|])\s+/).filter((part) => !mentionsBotShare(part)).join(" ") || null
  : text;

/** A stored decision as a model may read it. The stored entry is not touched. */
export function decisionWithoutBotShare(d) {
  if (!d) return d;
  const keep = (list) => (Array.isArray(list) ? list.filter((x) => !mentionsBotShare(x)) : list);
  return { ...d, summary: withoutClauses(d.summary), reason: withoutClauses(d.reason), risks: keep(d.risks), rejected: keep(d.rejected) };
}
