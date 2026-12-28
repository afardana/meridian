/**
 * Third-party text inside a prompt (plan 20, F.6). Token and pool names, operator notes, close
 * reasons and anything else a stranger can influence reach a model only through these two functions:
 *
 *   untrustedText(v, max)  one line, no control / zero-width / bidi / tag characters, capped
 *   promptJson(value)      the ONE serialiser of a prompt's data part: everything textual ends up
 *                          inside a JSON string, `<` `>` and U+2028/9 escaped, so no value can close
 *                          a marker, open a tag or start a new line of the prompt
 *
 * Never build a prompt by concatenating such text. Leaf module (market-pnl.js only: the display-only
 * fields a model must never see are dropped here as well, at any depth).
 */
import { jsonForModel } from "./market-pnl.js";

// Cc control, Cf format (zero-width, bidi embeddings / overrides / isolates, tag characters),
// Co private use, Cs lone surrogates, Zl / Zp line and paragraph separators; variation selectors.
const UNSAFE = /[\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Zl}\p{Zp}\u{FE00}-\u{FE0F}\u{E0100}-\u{E01EF}]+/gu;

/** One clean line of at most `max` characters (code points), or null when nothing is left. Never throws. */
export function untrustedText(value, max = 80) {
  if (value == null || (typeof value === "object") || typeof value === "function" || typeof value === "symbol") return null;
  // Bound the work first: a megabyte-long name costs nothing.
  const s = String(value).slice(0, Math.max(0, max) * 8 + 64).replace(UNSAFE, " ").replace(/\s+/g, " ").trim();
  const out = Array.from(s).slice(0, Math.max(0, max)).join("").trim();
  return out || null;
}

const ESCAPES = { "<": "\\u003c", ">": "\\u003e", "\u2028": "\\u2028", "\u2029": "\\u2029" };

/** JSON for a prompt. Outside a string JSON has none of the escaped characters, so this is lossless. */
export function promptJson(value) {
  return jsonForModel(value).replace(/[<>\u2028\u2029]/g, (c) => ESCAPES[c]);
}
