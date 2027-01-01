/**
 * llm-decision-feed.js — every decision a model made about money, for the dashboard (2026-12-29).
 *
 * One kv document, "llm-decisions" (contract: feedProblems below, schema_version 1). RECORD ONLY: no rule reads
 * it, one prompt part does (decision-outcomes.js, llm.decisionOutcomesMode), and nothing here can delay, change or fail a decision: each entry point is synchronous,
 * bounded and catches everything. A cycle in which no model was asked is not an entry.
 *
 * Sources: the loops of agent.js report to a `decisionTrace` option (screening, management, chat); the harvest
 * question (straddle-decision.js) and the position agent hand over their own records. Everything textual goes
 * through one cleaner: no raw model id, URL, host, key, address or bot-holder share, and none of the operator's
 * own words. Entries over the limits move to history_archive (pg only).
 */
import { createHash, randomBytes } from "node:crypto";
import { archiveHistory } from "./db/history-archive.js";
import { makeDocStore } from "./db/doc-store.js";
import { mentionsBotShare } from "./bot-share.js";
import { config, FALLBACK_LLM_MODEL } from "./config.js";
import { log } from "./logger.js";
import { maskText, secretValues } from "./prompt-capture.js";
import { dataPath } from "./repo-root.js";
import { getTrackedPositions, peekTrackedPosition } from "./state.js";
import { isAddressShaped } from "./tool-args.js";
import { fmtWib } from "./wib-time.js";

export const FEED_LIMITS = Object.freeze({ entries: 150, bytes: 290_000, reason: 1500, candidates: 8, facts: 8, short: 160, label: 40, reads: 6, found: 120 });
const KINDS = ["deploy", "straddle", "management", "position_agent"];
const ACTIONS = ["deployed", "declined", "refused", "cash_out", "recentre", "close", "claim", "hold", "defer", "let_rule_act", "note", "no_answer"];
const MODELS = ["Gateway model", "Claude Fable", "Claude Opus", "Claude Sonnet", "Claude Haiku", "Fallback model"];
const REPEAT_WINDOW_MS = 24 * 3_600_000;
export const FEED_TOUCH_MS = 5 * 60_000;
const LOG_EVERY_MS = 10 * 60_000;

// ── Models ───────────────────────────────────────────────────────────────────

/** The one place a provider / model id becomes a name. An id nobody knows is "Fallback model"; no id is null. */
export function modelLabel({ provider = null, model = null } = {}) {
  if (provider === "gateway") return "Gateway model";
  const id = typeof model === "string" ? model.trim().toLowerCase() : "";
  if (!id) return null;
  if (/^gateway(?:\/|$)/.test(id)) return "Gateway model";
  const claude = /^(?:claude-cli\/(?:claude-)?|(?:anthropic\/)?claude-)(fable|opus|sonnet|haiku)\b/.exec(id)?.[1];
  return claude ? `Claude ${claude[0].toUpperCase()}${claude.slice(1)}` : "Fallback model";
}

/** Why a provider gave no answer: a fixed phrase, never the provider's own text. */
export function failureWhy({ why = "", ms = null, skipped = false } = {}) {
  if (skipped) return "paused after failures";
  const s = String(why ?? "").slice(0, 500);
  if (/time(?:d)?[ -]?out|too late|abort|cancelled/i.test(s)) return Number.isFinite(ms) ? `too slow (${Math.round(ms / 1000)} s)` : "too slow";
  if (/rate.?limit|\b429\b|\bresets\b/i.test(s)) return "rate limit reached";
  if (/spend|budget|credit|\b402\b/i.test(s)) return "budget used up";
  if (/log.?in|oauth|expired|refused key|key refused|unauthori[sz]ed|\b40[13]\b/i.test(s)) return "login or key refused";
  const status = /HTTP (\d{3})\b/i.exec(s)?.[1];
  if (status) return `error ${status}`;
  if (/empty|no text|no content|reasoning/i.test(s)) return "empty answer";
  if (/malformed|invalid|not valid|tool call|cut off/i.test(s)) return "unusable answer";
  if (/ECONN|ENOTFOUND|ENETUNREACH|EAI_AGAIN|fetch failed|connect|network/i.test(s)) return "not reachable";
  return "failed";
}

// ── Text ─────────────────────────────────────────────────────────────────────

const UNSAFE = /(?!\n)[\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Zl}\p{Zp}]+/gu;
const ADDRESS = /(?<![1-9A-HJ-NP-Za-km-z])[1-9A-HJ-NP-Za-km-z]{32,}(?![1-9A-HJ-NP-Za-km-z])/g;
const MODEL_ID = /\b(?:claude-cli\/[\w.-]+|(?:anthropic\/)?claude-(?:fable|opus|sonnet|haiku)[\w.-]*\d[\w.-]*|gateway\/[\w.-]+)/gi;
// Model ids no setting names, by shape: a known family with a version or a variant, a known vendor's path, or any
// path that ends like a model. A pair (…-SOL) and an all-capitals ticker without a separator (GROK4) stay.
const VARIANT = "chat|instruct|mini|nano|flash|turbo|coder|reasoner|preview|vision|thinking|\\d+b|v\\d+(?:\\.\\d+)*";
const FAMILY = "gpt|chatgpt|qwen|qwq|llama|codellama|gemini|gemma|mistral|mixtral|ministral|codestral|magistral|deepseek|glm|grok|phi|kimi|minimax|ernie|doubao|hermes|nemotron";
const VENDOR = "openai|google|meta|meta-llama|mistralai|qwen|alibaba|deepseek|deepseek-ai|x-ai|xai|z-ai|zhipuai|moonshotai|nvidia|cohere|microsoft|amazon|minimax|nousresearch|openrouter|baidu|bytedance";
const TAIL = "(?:[-_:.][a-z0-9]+)*";
const FOREIGN_ID = new RegExp([
  `(?<![\\w/.-])(?:${VENDOR})/[a-z][a-z0-9]*${TAIL}`,
  `(?<![\\w/.-])[a-z][\\w-]*/[a-z][a-z0-9]*(?:[-_:.][a-z0-9]+)*?[-_:](?:${VARIANT})(?![a-z0-9])${TAIL}`,
  `(?<![\\w/.-])(?:${FAMILY})(?:[-_]?v?\\d[a-z0-9]*|[-_](?:${VARIANT}|max|plus|pro|large|small|medium|latest))(?![a-z0-9])${TAIL}`,
  `(?<![\\w/.-])o[1-9]-(?:mini|pro|preview)(?![a-z0-9])${TAIL}`,
  `(?<![\\w/.-])[a-z][a-z0-9]*${TAIL}-instruct(?![a-z0-9])${TAIL}`,
].join("|"), "gi");
const maskForeignId = (m) => (/-(?:SOL|USDC|USDT)$/i.test(m) || (/^[A-Z0-9]+$/.test(m)) ? m : "<model>");
const DNS_ERROR = /\b(ENOTFOUND|EAI_AGAIN|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT|ECONNRESET)([\s:]+)[^\s,;)\]"']+/g;
const WORD = /[\p{L}\p{N}%]+(?:[.,']\p{N}+%?)*/gu;
const OPERATOR = "[operator text]";
/** Texts agent.js returns in the model's place. */
const NOT_THE_MODEL = /^(?:No action this cycle — the model|Max steps reached\. Review logs|The model returned no final answer|The model kept asking for data)/;

let _names = null; // kept for one put(), so an entry reads the environment once
/** The internal gateway's hostname, and its first label when that is no ordinary word (it has a digit or a hyphen). */
function gatewayHosts(url = process.env.LLM_FALLBACK_BASE_URL) {
  let host = "";
  try { host = new URL(url).hostname; } catch { return []; }
  const first = host.split(".")[0];
  return [host, ...(first !== host && first.length >= 3 && /[a-z]/i.test(first) && /[\d-]/.test(first) ? [first] : [])].filter(Boolean);
}
const wholeWord = (v) => new RegExp(`(?<![\\w-])${v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`, "gi");

function privateNames() {
  if (_names?.found) return _names.found;
  const l = config.llm ?? {};
  const ids = [l.gatewayModel, l.claudeCliFallbackModel, FALLBACK_LLM_MODEL, l.screeningModel, l.managementModel, l.generalModel]
    .filter((s) => typeof s === "string" && s.length >= 4 && !/^(?:claude-cli|gateway)\b/i.test(s));
  const keys = [config.gmgn?.apiKey, config.hiveMind?.apiKey, config.api?.publicApiKey, config.jupiter?.apiKey].filter((s) => typeof s === "string" && s.length >= 6);
  const found = { ids, hosts: gatewayHosts().map(wholeWord), secrets: [...keys, ...secretValues()] };
  if (_names) _names.found = found;
  return found;
}

/** `text` without the operator's words: a run of 4 (or the whole text of 3) consecutive words of `own`. */
export function withoutOperatorText(text, own) {
  const wordsOf = (s) => [...String(s).slice(0, 8000).matchAll(WORD)].map((m) => ({ w: m[0].toLowerCase(), at: m.index, end: m.index + m[0].length }));
  let out = text;
  for (const o of [own].flat().filter((s) => typeof s === "string" && s.trim())) {
    const mine = wordsOf(o).map((x) => x.w);
    if (mine.length < 3) continue;
    const n = Math.min(4, mine.length);
    const runs = new Set(mine.slice(0, mine.length - n + 1).map((_, i) => mine.slice(i, i + n).join(" ")));
    const words = wordsOf(out);
    const hit = new Array(words.length).fill(false);
    for (let i = 0; i + n <= words.length; i++) if (runs.has(words.slice(i, i + n).map((x) => x.w).join(" "))) hit.fill(true, i, i + n);
    let built = "", from = 0;
    for (let i = 0; i < words.length; i++) {
      if (!hit[i]) continue;
      let j = i;
      while (hit[j + 1]) j++;
      built += out.slice(from, words[i].at) + OPERATOR;
      from = words[j].end;
      i = j;
    }
    out = built + out.slice(from);
  }
  return out;
}

/** Any text on its way into the document. `lines`: keep line breaks. → string or null. */
export function cleanText(value, max, { lines = false, own = [] } = {}) {
  if (typeof value !== "string" && typeof value !== "number") return null;
  let s = String(value).slice(0, max * 8 + 2000).replace(/<think>[\s\S]*?(?:<\/think>|$)/gi, " ").replace(/\r\n?|[\u2028\u2029]/g, "\n").replace(/\t/g, " ").replace(UNSAFE, "");
  s = withoutOperatorText(s, own);
  const { ids, secrets, hosts } = privateNames();
  s = s.replace(MODEL_ID, "<model>").replace(DNS_ERROR, "$1$2<host>");
  s = maskText(s, secrets, ids);
  for (const re of hosts) s = s.replace(re, "<host>");
  s = s.replace(FOREIGN_ID, maskForeignId).replace(ADDRESS, "<address>");
  // The bot-holder share: its clause goes, then the line if the mention only shows across clauses.
  s = s.split("\n").map((l) => (mentionsBotShare(l) ? l.split(/(?<=[.;|,])\s+/).filter((c) => !mentionsBotShare(c)).join(" ") : l)).filter((l) => !mentionsBotShare(l)).join("\n");
  s = s.replace(/\*\*|__|`+/g, "").replace(/^\s{0,3}#{1,6}\s+/gm, "").replace(/[^\S\n]+/g, " ").replace(/ ?\n ?/g, "\n").replace(/\n{3,}/g, "\n\n");
  if (!lines) s = s.replace(/\s+/g, " ");
  s = s.trim();
  if (mentionsBotShare(s)) return null;
  const chars = Array.from(s);
  return (chars.length > max ? `${chars.slice(0, max - 1).join("").trimEnd()}…` : s) || null;
}

const ownWords = (text) => (typeof text === "string" && !NOT_THE_MODEL.test(text.trim()) ? text : null);

/** The part of a screening report that says why; the whole text when it has no such part. */
export function reportReason(text) {
  const s = ownWords(text);
  if (!s) return null;
  const m = /^[^\p{L}\n]*WHY (?:THIS WON|SKIPPED)\b[^\p{L}\p{N}\n]*/imu.exec(s);
  if (!m) return s;
  const part = s.slice(m.index + m[0].length).split(/^[^\p{L}\n]*(?:REJECTED|BEST LOOKING CANDIDATE|WHY (?:THIS WON|SKIPPED))\b/imu)[0].trim();
  return part || s;
}

/** The lines of a management answer about one position; the whole answer when none names it or it is the only one. */
function linesAbout(text, p, all) {
  const s = ownWords(text);
  if (!s || all.length < 2) return s;
  const symbol = (x) => String(x.pair ?? "").replace(/-SOL$/i, "").toLowerCase();
  const names = (l, x) => {
    const low = l.toLowerCase(), sym = symbol(x);
    if (l.includes(String(x.position).slice(0, 8))) return true;
    const i = sym ? low.indexOf(sym) : -1;
    return i >= 0 && !/[\p{L}\p{N}]/u.test(low[i - 1] ?? " ") && !/[\p{L}\p{N}]/u.test(low[i + sym.length] ?? " ");
  };
  return s.split("\n").filter((l) => names(l, p)).join("\n") || s;
}

// ── Figures ──────────────────────────────────────────────────────────────────

const num = (v, d = 2) => (v == null || v === "" || typeof v === "boolean" || !Number.isFinite(Number(v)) ? null : Number(Number(v).toFixed(d)));
const usd = (v) => {
  const n = num(v, 0);
  if (n == null) return null;
  return n >= 1e6 ? `$${(n / 1e6).toFixed(2)}M` : n >= 1e4 ? `$${Math.round(n / 1e3)}K` : `$${n.toLocaleString("en-US")}`;
};
const pct = (v, d = 2) => (num(v, d) == null ? null : `${num(v, d)} %`);
const facts = (list) => list.filter(([, v]) => v != null && v !== "").map(([label, value]) => ({ label, value: String(value) }));

function candidateFacts(c) {
  const p = c?.pool;
  if (!p) return [];
  const window = cleanText(p.metrics_window ?? config.screening?.timeframe, 5) ?? "window";
  return facts([
    ["TVL", usd(p.tvl ?? p.active_tvl)], [`Fee/TVL ${window}`, pct(p.fee_active_tvl_ratio)], [`Volume ${window}`, usd(p.volume_window)], ["Market cap", usd(p.mcap)],
    ["Token age", num(p.token_age_hours, 0) == null ? null : `${num(p.token_age_hours, 0)} h`], ["Top-10 share", pct(c.ti?.audit?.top_holders_pct, 1)], [`Price ${window}`, pct(p.price_change_pct, 1)], ["Pool fee", pct(p.fee_pct)],
  ]);
}

// ── The document ─────────────────────────────────────────────────────────────

const emptyDoc = () => ({ schema_version: 1, updated_at: null, entries: [] });
const isoOf = (v) => { const d = new Date(v); return Number.isFinite(d.getTime()) ? d.toISOString() : null; };
const oneOf = (list, v) => (list.includes(v) ? v : null);
const address = (v) => (isAddressShaped(v) ? v : null);
const newId = () => `d_${Date.now().toString(36)}_${randomBytes(4).toString("hex")}`;

/** What ended the research: the model's own decision (or failure), its time, its rounds / reads; `refused` whenever the
 * system refused the deploy after it (a gate, a price not readable or run off, no candidate named), or only refused calls were made. */
const RESEARCH_ENDS = ["model", "time", "rounds", "refused"];
/** What the screener read before it decided (deploy-research.js), or null. `found`: null for a read that failed. */
function researchOf(r, line) {
  if (!r || !(num(r.rounds, 0) > 0)) return null;
  return {
    rounds: num(r.rounds, 0),
    reads: (Array.isArray(r.reads) ? r.reads : []).slice(0, FEED_LIMITS.reads).map((x) => ({ what: line(x?.what, FEED_LIMITS.label), pair: line(x?.pair, FEED_LIMITS.label), ok: x?.ok === true, ms: num(x?.ms, 0), found: line(x?.found, FEED_LIMITS.found) })).filter((x) => x.what),
    seconds: num(r.seconds, 1), changed_after_check: r.changed_after_check === true, ended_by: oneOf(RESEARCH_ENDS, r.ended_by) ?? "model",
  };
}

/** Exactly the contract's fields, each cleaned; null when it is no entry. `own` = operator texts to leave out. */
export function buildEntry(e, own = []) {
  const at = isoOf(e.at ?? Date.now());
  const kind = oneOf(KINDS, e.kind), action = oneOf(ACTIONS, e.action);
  if (!at || !kind || !action) return null;
  const line = (v, max = FEED_LIMITS.short) => cleanText(v, max, { own });
  return {
    id: /^[\w-]{1,64}$/.test(e.id ?? "") ? e.id : newId(), at, kind, action,
    pair: line(e.pair, FEED_LIMITS.label), pool: address(e.pool), position: address(e.position),
    reason: cleanText(e.reason, FEED_LIMITS.reason, { lines: true, own }),
    decided_by: e.decided_by === "rule" ? "rule" : "model",
    model: oneOf(MODELS, e.model), fallback_from: oneOf(MODELS, e.fallback_from), fallback_why: line(e.fallback_why, 60), latency_s: num(e.latency_s, 1),
    conviction: oneOf(["full", "low"], e.conviction), size_sol: num(e.size_sol, 4), bins_below: num(e.bins_below, 0), bins_above: num(e.bins_above, 0),
    pnl_pct: num(e.pnl_pct), rule_would: line(e.rule_would, 60), executed: typeof e.executed === "boolean" ? e.executed : null, not_executed_why: line(e.not_executed_why, 240),
    candidates: (e.candidates ?? []).slice(0, FEED_LIMITS.candidates).map((c) => ({
      pair: line(c.pair, FEED_LIMITS.label), pool: address(c.pool), chosen: c.chosen === true, check: oneOf(["ok", "refused", "unknown"], c.check) ?? "unknown", check_why: line(c.check_why),
    })),
    facts: (e.facts ?? []).map((f) => ({ label: line(f.label, FEED_LIMITS.label), value: line(f.value, 80) })).filter((f) => f.label && f.value).slice(0, FEED_LIMITS.facts),
    research: researchOf(e.research, line), context: null,
  };
}

const ENTRY_KEYS = Object.keys(buildEntry({ kind: "deploy", action: "declined", at: 0 }));
/** The contract, for tests and readers: what is wrong with `doc`, [] when nothing is. */
export function feedProblems(doc) {
  const out = [];
  const is = (ok, what) => { if (!ok) out.push(what); };
  const text = (v, max) => v === null || (typeof v === "string" && v.length > 0 && Array.from(v).length <= max);
  const number = (v) => v === null || Number.isFinite(v);
  const iso = (v) => typeof v === "string" && isoOf(v) === v;
  is(doc?.schema_version === 1, "schema_version");
  is(iso(doc?.updated_at), "updated_at");
  if (!Array.isArray(doc?.entries)) return [...out, "entries"];
  is(doc.entries.length <= FEED_LIMITS.entries, "too many entries");
  is(new Set(doc.entries.map((e) => e.id)).size === doc.entries.length, "ids repeat");
  is(doc.entries.every((e, i) => !i || e.at <= doc.entries[i - 1].at), "not newest first");
  is(Buffer.byteLength(JSON.stringify(doc)) <= 300_000, "too large");
  doc.entries.forEach((e, i) => {
    const at = (ok, field) => is(ok, `entries[${i}].${field}`);
    at(JSON.stringify(Object.keys(e)) === JSON.stringify(ENTRY_KEYS), "keys");
    at(typeof e.id === "string" && !!e.id, "id"); at(iso(e.at), "at"); at(KINDS.includes(e.kind), "kind"); at(ACTIONS.includes(e.action), "action");
    at(["model", "rule"].includes(e.decided_by), "decided_by");
    for (const k of ["model", "fallback_from"]) at(e[k] === null || MODELS.includes(e[k]), k);
    for (const k of ["pool", "position"]) at(e[k] === null || isAddressShaped(e[k]), k);
    at(text(e.reason, FEED_LIMITS.reason), "reason");
    for (const k of ["pair", "fallback_why", "rule_would", "not_executed_why"]) at(text(e[k], 240), k);
    for (const k of ["latency_s", "size_sol", "bins_below", "bins_above", "pnl_pct"]) at(number(e[k]), k);
    at([null, "full", "low"].includes(e.conviction), "conviction"); at([null, true, false].includes(e.executed), "executed");
    at(Array.isArray(e.candidates) && e.candidates.length <= FEED_LIMITS.candidates && e.candidates.every((c) => text(c.pair, FEED_LIMITS.label) && (c.pool === null || isAddressShaped(c.pool)) && typeof c.chosen === "boolean" && ["ok", "refused", "unknown"].includes(c.check) && text(c.check_why, FEED_LIMITS.short)), "candidates");
    at(Array.isArray(e.facts) && e.facts.length <= FEED_LIMITS.facts && e.facts.every((f) => f.label && f.value && text(f.label, FEED_LIMITS.label) && text(f.value, 80)), "facts");
    const r = e.research;
    at(r === null || (JSON.stringify(Object.keys(r)) === '["rounds","reads","seconds","changed_after_check","ended_by"]' && RESEARCH_ENDS.includes(r.ended_by) && Number.isInteger(r.rounds) && r.rounds > 0 && number(r.seconds) && typeof r.changed_after_check === "boolean" && Array.isArray(r.reads) && r.reads.length <= FEED_LIMITS.reads
      && r.reads.every((x) => JSON.stringify(Object.keys(x)) === '["what","pair","ok","ms","found"]' && text(x.found, FEED_LIMITS.found) && !!x.what && text(x.what, FEED_LIMITS.label) && text(x.pair, FEED_LIMITS.label) && typeof x.ok === "boolean" && number(x.ms))), "research");
    at(e.context === null, "context");
  });
  return out;
}

const REPEATED = "Repeated";
/** The same look with the same outcome, cycle after cycle, is one entry with a count (a note is judged every ~3 min). */
function mergeRepeat(entries, e) {
  const looks = e.kind === "management" || e.kind === "position_agent";
  if (!(looks && e.action === "hold") && !((looks || e.kind === "deploy") && e.action === "no_answer")) return null;
  const last = entries.find((x) => x.kind === e.kind && (!looks || x.position === e.position));
  if (!last || last.action !== e.action || Math.abs(Date.parse(e.at) - Date.parse(last.at)) > REPEAT_WINDOW_MS) return null;
  const seen = /^(\d+) times since (.+)$/.exec(last.facts.find((f) => f.label === REPEATED)?.value ?? "");
  const value = `${Number(seen?.[1] ?? 1) + 1} times since ${seen?.[2] ?? fmtWib(last.at, "datetime")}`;
  return { ...e, id: last.id, facts: [{ label: REPEATED, value }, ...e.facts].slice(0, FEED_LIMITS.facts) };
}

/** deps: { store (get / set), archive(name, items, opts), now, warn, getRow(position), getNotes() = the notes on open positions }. Every method returns at once and never throws. */
export function createDecisionFeed({ store, archive = archiveHistory, now = Date.now, warn = (t) => log("llm_decisions", t), getRow = () => null, getNotes = () => [] }) {
  let lastWarn = -Infinity;
  const sizes = new WeakMap();
  const sizeOf = (e) => { let n = sizes.get(e); if (n == null) sizes.set(e, n = Buffer.byteLength(JSON.stringify(e)) + 1); return n; };

  function safely(what, fn) {
    try { return fn(); } catch (e) {
      try {
        if (now() - lastWarn >= LOG_EVERY_MS) { lastWarn = now(); warn(`[LLM_DECISIONS] ${what} not recorded: ${String(e?.name || "error")} (decisions are not affected)`); }
      } catch { /* nothing left to do */ }
      return null;
    }
  }

  function put(raws, own = []) {
    const doc = store.get();
    let entries = Array.isArray(doc?.entries) ? doc.entries : [];
    const before = entries;
    _names = {};
    let built;
    try { built = raws.map((raw) => buildEntry({ ...raw, at: raw.at ?? now() }, own)).filter(Boolean); } finally { _names = null; }
    for (let e of built) {
      e = (entries.some((x) => x.id === e.id) ? null : mergeRepeat(entries, e)) ?? e;
      entries = entries.filter((x) => x.id !== e.id);
      const i = entries.findIndex((x) => x.at <= e.at);
      entries.splice(i < 0 ? entries.length : i, 0, e);
    }
    if (entries === before) return false;
    let keep = 0, bytes = 200;
    while (keep < entries.length && keep < FEED_LIMITS.entries && (bytes += sizeOf(entries[keep])) <= FEED_LIMITS.bytes) keep++;
    const over = entries.slice(keep);
    store.set({ schema_version: 1, updated_at: isoOf(now()), entries: entries.slice(0, keep) });
    if (over.length) archive("llm-decisions", over, { tsField: "at" });
    return true;
  }

  // ── agent.js loops ──

  /** What a loop tells: its steps, the providers that failed, transaction tools and the end. `finish` writes the entries. */
  function trace(finish) {
    let step = null, answered = null, ended = false;
    const tools = [];
    const by = (s) => {
      if (!s) return {};
      const from = s.failed[0];
      return { model: s.label, latency_s: (s.end - s.start) / 1000, ...(from && from.label !== s.label ? { fallback_from: from.label, fallback_why: from.why } : {}) };
    };
    const end = (r) => { if (ended) return; ended = true; safely("a decision", () => finish({ ...r, tools, by: by(answered) })); };
    return {
      step: () => { step = { start: now(), failed: [] }; },
      failed: (f) => { safely("a provider failure", () => step?.failed.push({ label: modelLabel(f), why: failureWhy(f) })); },
      answered: (who) => { safely("a provider", () => { if (step) answered = { ...step, label: modelLabel(who), end: now() }; }); },
      tool: ({ name, args, result }) => { safely("a tool call", () => { tools.push({ name, args: { ...args }, result, by: by(answered) }); }); },
      done: (r) => end({ content: r?.content ?? null, failed: r?.noToolFallback === true }),
      error: () => end({ content: null, failed: true }),
    };
  }

  const failedWhy = (r) => r?.reason ?? r?.error ?? r?.message ?? "the call did not succeed";
  const worked = (r) => r != null && r.success !== false && !r.error && !r.blocked && !r.dry_run;

  function deployEntry({ args, result, by }, content) {
    const range = result?.bin_range ?? {};
    const bins = (a, b, fallback) => (num(a) != null && num(b) != null ? Math.max(0, num(a) - num(b)) : fallback ?? null); // a DLMM Pro range ends under the price
    const dry = result?.dry_run === true, ok = worked(result);
    return {
      kind: "deploy", action: ok || dry ? "deployed" : "refused", ...by, reason: reportReason(content),
      pair: result?.pool_name ?? args.pool_name, pool: ok ? args.pool_address : null, position: ok ? result.position : null,
      conviction: args.low_conviction === true || String(args.conviction ?? "").toLowerCase() === "low" || String(args.tier ?? "").toLowerCase() === "probe" ? "low" : "full",
      size_sol: result?.amount_sol ?? result?.amount_y ?? args.amount_y ?? args.amount_sol,
      bins_below: bins(range.active, range.min, args.bins_below), bins_above: bins(range.max, range.active, args.bins_above),
      executed: ok, not_executed_why: dry ? "dry run" : ok ? null : failedWhy(result),
    };
  }

  /** A screening cycle that asked the model: one entry. `research()`: what it read before deciding, or null. */
  function screeningTrace({ passing = [], checks = new Map(), research = null } = {}) {
    return trace(({ content, failed, tools, by }) => {
      const call = tools.find((t) => t.name === "deploy_position");
      const bare = (s) => String(s ?? "").replace(/[*_`]/g, "").replace(/\s+[(—–:-].*$/, "").replace(/^[^\p{L}\p{N}]+/u, "").replace(/[\s.,:;]+$/, "").replace(/-SOL$/i, "").toLowerCase();
      let e, chosen = null;
      if (call) {
        e = deployEntry(call, content);
        chosen = passing.find((c) => c.pool?.pool === call.args.pool_address) ?? null;
        if (chosen) e = { ...e, pair: chosen.pool.name, pool: chosen.pool.pool };
      } else if (failed || !ownWords(content)) {
        e = { kind: "deploy", action: "no_answer", decided_by: "rule", not_executed_why: "no usable answer from any model" };
      } else {
        e = { kind: "deploy", action: "declined", ...by, reason: reportReason(content) };
      }
      const best = bare(/BEST LOOKING CANDIDATE[^\p{L}\p{N}]*([^\n]+)/iu.exec(content ?? "")?.[1]);
      const about = chosen ?? (passing.length === 1 ? passing[0] : e.action === "declined" ? passing.find((c) => best && bare(c.pool?.name) === best) : null);
      put([{
        ...e, ...(about && !chosen ? { pair: about.pool?.name, pool: about.pool?.pool } : {}), facts: candidateFacts(about), research: research?.() ?? null,
        candidates: passing.map((c) => { const k = checks.get(c.pool?.pool); return { pair: c.pool?.name, pool: c.pool?.pool, chosen: c === chosen, check: k?.status, check_why: k?.status === "ok" ? null : k?.reason }; }),
      }]);
    });
  }

  function positionCall({ name, args, result, by }, reason) {
    const row = getRow(args.position_address);
    const action = { close_position: "close", claim_fees: "claim", rebalance_position: "recentre" }[name];
    if (!action || !row) return null; // an address nobody tracks is not stored
    const ok = worked(result);
    return { kind: "management", action, ...by, reason, pair: row.pool_name, pool: row.pool, position: args.position_address, size_sol: row.amount_sol, executed: ok, not_executed_why: result?.dry_run ? "dry run" : ok ? null : failedWhy(result) };
  }

  /** MANAGER questions (a position's note or health alert): one entry per position asked about. `actions`: Map position → { action, reason }. */
  function managementTrace({ positions = [], actions = new Map() } = {}) {
    return trace(({ content, failed, tools, by }) => {
      const own = positions.flatMap((p) => [p.instruction, getRow(p.position)?.instruction]);
      put(positions.map((p) => {
        const row = getRow(p.position), noted = actions.get(p.position)?.action === "INSTRUCTION";
        const reason = linesAbout(content, p, positions);
        const mine = tools.filter((t) => t.args.position_address === p.position).map((t) => positionCall(t, reason)).filter(Boolean);
        const e = mine.find((x) => x.action === "close") ?? mine.at(-1)
          ?? (failed || !reason ? { action: "no_answer", decided_by: "rule", not_executed_why: "no usable answer from any model" } : { action: "hold", ...by, reason });
        return {
          ...e, kind: "management", pair: p.pair, pool: p.pool, position: p.position, pnl_pct: p.pnl_pct, size_sol: row?.amount_sol,
          facts: facts([
            ["Asked because", noted ? "note on the position" : `health alert${actions.get(p.position)?.reason ? `: ${actions.get(p.position).reason}` : ""}`],
            ["Range", p.in_range === true ? "in range" : num(p.minutes_out_of_range, 0) > 0 ? `out for ${num(p.minutes_out_of_range, 0)} min` : null],
            ["Fee/TVL 24h", pct(p.fee_per_tvl_24h)], ["Value", num(p.total_value_sol, 3) == null ? null : `◎${num(p.total_value_sol, 3)}`],
          ]),
        };
      }), own);
    });
  }

  /** The operator's chat: an entry per deploy / close / claim / re-range the model called, or a screener's NO DEPLOY. */
  function chatTrace({ text = "", role = "GENERAL", history = [] } = {}) {
    // The model also sees the earlier messages and the notes on open positions.
    const said = [text, ...history.filter((m) => m?.role === "user").map((m) => m.content)];
    return trace(({ content, tools, by }) => {
      const reason = ownWords(content);
      const closed = new Set(tools.filter((t) => t.name === "close_position" && worked(t.result)).map((t) => t.args.position_address));
      const again = (t) => t.name === "close_position" && t.result?.blocked && (closed.has(t.args.position_address) || !closed.add(t.args.position_address)); // the first blocked call counts
      const list = tools.filter((t) => !again(t)).map((t) => (t.name === "deploy_position" ? deployEntry(t, content) : positionCall(t, reason))).filter(Boolean);
      if (!list.length && role === "SCREENER" && /^\W*NO DEPLOY\b/i.test(reason ?? "")) list.push({ kind: "deploy", action: "declined", ...by, reason: reportReason(content) });
      if (list.length) put(list.map((e) => ({ ...e, facts: facts([["Asked by", "operator chat"]]) })), [...said, ...getNotes()]);
    });
  }

  // ── Their own records ──

  function straddleEntry(addr, e, row) {
    if (!e?.at || e.source === "ceiling" || e.source === "no_candles") return null; // the model was not asked
    const usable = e.source === "llm";
    return {
      id: `st_${createHash("sha256").update(`${addr}|${e.at}`).digest("hex").slice(0, 20)}`, at: e.at, kind: "straddle",
      action: e.action === "straddle" ? "recentre" : e.action === "cash_out" ? "cash_out" : "no_answer",
      pair: row?.pool_name, pool: row?.pool, position: addr, decided_by: usable ? "model" : "rule",
      reason: usable ? e.reason : null, model: usable ? modelLabel({ model: e.model }) : null, fallback_from: e.fallback?.from, fallback_why: e.fallback?.why,
      latency_s: num(e.latency_ms) == null ? null : e.latency_ms / 1000, size_sol: row?.amount_sol, bins_below: e.bins_below, bins_above: e.bins_above, pnl_pct: e.pnl_pct_at_decision,
      rule_would: e.rule_would === "straddle" ? "recentre" : e.rule_would, executed: e.executed, not_executed_why: e.not_executed_why,
      facts: facts([
        ["Model answer", usable ? null : e.source === "timeout" ? "none in time" : e.source === "rule" ? "none" : "unusable"],
        ["SOL turned into the token", e.base_share == null ? null : pct(e.base_share * 100, 0)], ["Range adjusted", e.clamped],
      ]),
    };
  }

  /** A harvest decision, first noted or updated (same position and `at` = same entry). */
  const noteStraddle = (addr, entry) => safely("a straddle decision", () => { const e = straddleEntry(addr, entry, getRow(addr)); return e ? put([e]) : false; });

  /** One journal row of the position agent (position-agent.js). */
  const noteAgent = (r, note = null) => safely("a position-agent decision", () => {
    const answered = r.outcome === "answered";
    if (!answered && !["late", "failed", "unusable"].includes(r.outcome)) return false; // not asked, or withdrawn
    const acts = { close: 1, claim: 1, defer: 1 }[r.action] === 1;
    const model = answered ? modelLabel(r) : null, first = modelLabel({ model: config.llm?.managementModel });
    return put([{
      id: r.decision_id, at: r.asked_at, kind: "position_agent", action: answered ? r.action : "no_answer", decided_by: answered ? "model" : "rule",
      pair: r.pair, pool: r.pool_address, position: r.position_address, reason: answered ? r.reason : null, model, fallback_from: model && first !== model ? first : null,
      latency_s: num(r.latency_ms) == null ? null : r.latency_ms / 1000, size_sol: getRow(r.position_address)?.amount_sol, pnl_pct: r.pnl_pct_at_ask,
      executed: !answered || !acts ? null : r.action === "close" ? r.closed === true : r.executed === true || (r.action === "defer" && r.accepted === true) ? true : r.accepted === true && !r.why_not ? null : false,
      not_executed_why: answered && !acts ? null : r.why_not ?? (answered && r.action === "close" && r.closed !== true ? "the close did not complete" : null),
      facts: facts([
        ["Asked because", r.trigger_kind?.replace(/_/g, " ")], ["Rule", r.family?.replace(/_/g, " ")], ["Deferred", r.minutes == null ? null : `${r.minutes} min`], ["Loss limit", pct(r.floor_pnl_pct, 1)], ["Mode", r.mode === "shadow" ? "shadow (log only)" : null],
      ]),
    }], note);
  });

  /** Once, while the document was never written: the harvest decisions kept on positions and records. */
  const seed = (rows, records) => safely("the first fill", () => {
    if (store.get()?.updated_at) return false;
    const seen = new Set(), list = [];
    for (const r of [...(rows ?? []), ...(records ?? [])]) {
      for (const d of Array.isArray(r?.straddle_decision) ? r.straddle_decision : []) {
        const e = straddleEntry(r.position, d, r);
        if (e && !seen.has(e.id)) { seen.add(e.id); list.push(e); }
      }
    }
    if (!list.length) store.set({ ...emptyDoc(), updated_at: isoOf(now()) });
    return list.length ? put(list) : false;
  });

  /** Writes the document again when its last write is 5 min old: `updated_at` says the bot is running, not that it decided. */
  const touch = () => safely("the refresh", () => {
    const doc = store.get();
    if (now() - Date.parse(doc?.updated_at) < FEED_TOUCH_MS) return false;
    store.set({ schema_version: 1, updated_at: isoOf(now()), entries: Array.isArray(doc?.entries) ? doc.entries : [] });
    return true;
  });

  return { touch, screeningTrace, managementTrace, chatTrace, noteStraddle, noteAgent, seed, put: (raw, own) => safely("an entry", () => put([raw], own)) };
}

/** ask(onFailed) = singleCompletion; its result gets the first failed provider as labels (`fallback`), for straddle-decision.js. */
export async function withFallbackLabels(ask) {
  let failed = null;
  const r = await ask((f) => { failed ??= f; });
  const from = failed ? modelLabel(failed) : null;
  return from && from !== modelLabel(r) ? { ...r, fallback: { from, why: failureWhy(failed) } } : r;
}

const _store = makeDocStore("llm-decisions", dataPath("llm-decisions.json"), emptyDoc);
/** The kept entries, newest first, read only. */
export const recentLlmDecisions = () => _store.get()?.entries ?? [];
export const decisionFeed = createDecisionFeed({ store: _store, getRow: (a) => peekTrackedPosition(a), getNotes: () => getTrackedPositions(true).map((r) => r.instruction) });
