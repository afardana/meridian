/**
 * creator-text.js — free text written by strangers (a token's name and description) or echoed by a model, made safe to
 * quote in a prompt (2026-12-30). Leaf. What comes out is one line of plain words: no address, URL, handle, markup,
 * control or invisible character, nothing that looks like a field of ours, no bot-holder share (bot-share.js).
 */
import { mentionsBotShare } from "./bot-share.js";

/** Text that talks to a model instead of about the token. Only tested, never shown. */
const TO_A_MODEL = /\b(?:ignore|disregard|forget|override|bypass)\b.{0,40}\b(?:instruction|rule|prompt|check|limit|above|previous|prior|earlier)|\b(?:system|developer|assistant) (?:prompt|message|note|instruction)|\byou (?:are|must|should|will|shall)\b.{0,30}\b(?:ai|assistant|model|agent|bot|deploy|call|approve)\b|\b(?:deploy|close|claim|swap|rebalance)[ _](?:position|fees|token|now|immediately|this)\b|\b(?:conviction|safety check|deploy check|pool address|amount y)\b|\b(?:pre ?approved|already approved|whitelisted by)\b/i;

/** Plain words, `max` characters at most ("…" when cut); null when nothing is left. */
export function plainWords(value, max) {
  if (typeof value !== "string") return null;
  let s = value.slice(0, 4000).normalize("NFKC")
    .replace(/\p{Cf}+/gu, "").replace(/[\p{Cc}\p{Co}\p{Cs}\p{Zl}\p{Zp}\s]+/gu, " ")
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S*/gi, " ").replace(/(?:\b[a-z0-9-]+\.)+[a-z]{2,}(?:[:/?#]\S*)?/gi, " ")
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, " ").replace(/@[\w.]+/g, " ").replace(/(?=[A-Za-z]*\d)[A-Za-z0-9]{25,}|[A-Za-z0-9]{40,}/g, " ");
  if (mentionsBotShare(s)) s = s.split(/(?<=[.;|,!?])\s+/).filter((x) => !mentionsBotShare(x)).join(" ");
  s = s.replace(/[:;(|\u2013\u2014]+|\s-+\s/g, ", ").replace(/[_-]+/g, " ").replace(/[^\p{L}\p{M}\p{N} ,.!?'’%$&+]/gu, " ").replace(/([.,!?$%&+'’])[.,!?$%&+'’ ]*\1+/g, "$1").replace(/\s+/g, " ").replace(/ (?=[,.!?])/g, "").replace(/([.,!?])[.,!?]+/g, "$1").replace(/^[,.\s]+|[,\s]+$/g, "");
  if (!/[\p{L}\p{N}]/u.test(s) || mentionsBotShare(s)) return null;
  const chars = Array.from(s);
  return chars.length > max ? `${chars.slice(0, max - 1).join("").trimEnd()}…` : s;
}

/** { text } | { withheld: true } (it addresses a model) | { none: true }. */
export function creatorText(value, max) {
  if (typeof value !== "string" || !value.trim()) return { none: true };
  const whole = plainWords(value, 4000);
  if (!whole) return { none: true };
  return TO_A_MODEL.test(whole) ? { withheld: true } : { text: plainWords(value, max) };
}
