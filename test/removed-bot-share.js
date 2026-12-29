// The bot-holder share's fragments of the model texts, removed on 2026-12-29 (operator). Tests that
// compare a prompt with an earlier commit take exactly these out of the OLD text; anything else that
// differs still fails. test/bot-share-removed.test.js keeps them from coming back.
import assert from "node:assert/strict";

const FRAGMENTS = [
  "- bots > 38% → already hard-filtered before you see the candidate list.\n",
  "bot %, ",
  "bots=?%, ",
  ", bot holders %",
  '    "maxBotHoldersPct": 38,\n',
];

/** `json`: the old side as JSON text. Every fragment `absent` does not name must have been there. */
export function withoutBotShare(json, { absent = [] } = {}) {
  for (const f of FRAGMENTS) {
    const escaped = JSON.stringify(f).slice(1, -1);
    assert.equal(json.includes(escaped), !absent.includes(f), `old text and ${JSON.stringify(f)}`);
    json = json.replaceAll(escaped, "");
  }
  return json;
}
