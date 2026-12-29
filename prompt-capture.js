/**
 * prompt-capture.js — what each model request contained and what came back (2026-12-29), so prompts can be
 * replayed offline later. Local files only: <data dir>/prompt-capture/YYYY-MM-DD.jsonl (UTC day, dir 0700,
 * file 0600, gitignored), kept 60 days. No reader in the bot.
 *
 * One line per model step: the messages added since the loop's previous line (`from` = how many came before),
 * the answer, provider and model name as logged. A tool list is written once per day and named by hash.
 * Secrets, URLs and hosts are masked before anything is queued for the disk.
 *
 * Never in the way: the caller only hands over references, the work runs later on its own chain, every
 * failure ends here (one log line per 10 min). Bounded: a line, the queue and the day each have a limit; what
 * does not fit is dropped and counted. Off: `"promptCaptureEnabled": false` in user-config.json (startup and
 * hot reload; operator only, not an update_config key).
 */
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { dataPath, REPO_ROOT } from "./repo-root.js";
import { log } from "./logger.js";
import { readGitShortCommit } from "./lifecycle-notify.js";

export const CAPTURE_LIMITS = Object.freeze({
  textChars: 200_000,        // one message or answer text
  lineBytes: 1_000_000,
  queueLines: 200,
  queueChars: 20_000_000,
  dayBytes: 25_000_000,
  keepDays: 60,
});
const LOG_EVERY_MS = 10 * 60_000;

// ── Masking ──────────────────────────────────────────────────────────────────
const SECRET_NAME = /KEY|TOKEN|SECRET|PASS|MNEMONIC|PRIVATE|SEED|CREDENTIAL|AUTH/i;
const URL_NAME = /URL|HOST|ENDPOINT/i;
const PATTERNS = [
  [/\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s"'<>\\)\]}]+/gi, "<url>"],
  [/\bBearer\s+[\w.~+/=-]{8,}/gi, "Bearer <secret>"],
  [/\b(?:sk|pk|rk|mdk|ghp|gho|ghs|xox[abp]|sk-ant|sk-or)[-_][\w-]{12,}/g, "<secret>"],
  [/\b\d{8,12}:[\w-]{30,}\b/g, "<secret>"], // Telegram bot token
  [/\beyJ[\w-]{8,}\.[\w-]{8,}(?:\.[\w-]*)?/g, "<secret>"],
  [/\[\s*\d{1,3}(?:\s*,\s*\d{1,3}){31,}\s*\]/g, "<secret>"], // a key as a byte array
  [/\b[1-9A-HJ-NP-Za-km-z]{80,90}\b/g, "<sig-or-key>"], // 64 bytes in base58: a signature or a private key
  [/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, "<ip>"],
];

/** Literal values never to write: secrets of the environment, and the hosts of its URLs. */
export function secretValues(env = process.env) {
  const out = new Set();
  for (const [name, value] of Object.entries(env)) {
    if (typeof value !== "string" || value.length < 8) continue;
    if (SECRET_NAME.test(name)) out.add(value);
    if (URL_NAME.test(name)) try { const h = new URL(value).hostname; if (h.length >= 6) out.add(h); } catch { /* not a URL */ }
  }
  return [...out].sort((a, b) => b.length - a.length);
}

export function maskText(text, secrets = []) {
  let s = String(text);
  for (const v of secrets) if (s.includes(v)) s = s.split(v).join("<secret>");
  for (const [re, to] of PATTERNS) s = s.replace(re, to);
  return s;
}

const isObj = (v) => v && typeof v === "object";
function maskDeep(v, secrets) {
  if (typeof v === "string") {
    // Masked before it is cut, so no secret can survive as a half.
    const s = maskText(v.slice(0, 10 * CAPTURE_LIMITS.textChars), secrets);
    return s.length > CAPTURE_LIMITS.textChars ? `${s.slice(0, CAPTURE_LIMITS.textChars)}…[cut, ${v.length} characters]` : s;
  }
  if (Array.isArray(v)) return v.map((x) => maskDeep(x, secrets));
  if (isObj(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, maskDeep(x, secrets)]));
  return v;
}

// ── Writer ───────────────────────────────────────────────────────────────────
const charsOf = (messages) => (messages || []).reduce((n, m) => n + (typeof m?.content === "string" ? m.content.length : 0) + (m?.tool_calls || []).reduce((k, t) => k + (t?.function?.arguments?.length || 0), 0), 0);

/** `enabled()` is asked per call; `privateNames()` = further literals to mask. `io` = fs.promises. */
export function createPromptCapture({ enabled, privateNames = () => [], dir = dataPath("prompt-capture"), io = fs.promises, env = process.env, now = Date.now, version = () => readGitShortCommit(REPO_ROOT), warn = (m) => log("prompt_capture", m), limits = CAPTURE_LIMITS }) {
  const stats = { queued: 0, written: 0, dropped: 0, failed: 0 };
  let chain = Promise.resolve();
  let pending = 0;
  let pendingChars = 0;
  let day = null; // { key, bytes, tools }
  let lastWarn = -Infinity;
  let code;

  const complain = (why) => {
    if (now() - lastWarn < LOG_EVERY_MS) return;
    lastWarn = now();
    try { warn(`[PROMPT_CAPTURE] ${why} (${stats.dropped} line(s) dropped, ${stats.failed} failed since start)`); } catch { /* nothing left to do */ }
  };

  async function openDay(key) {
    await io.mkdir(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, `${key}.jsonl`);
    const size = await io.stat(file).then((s) => s.size, () => 0);
    day = { key, file, bytes: size, tools: new Set() };
    const oldest = new Date(now() - limits.keepDays * 86_400_000).toISOString().slice(0, 10);
    for (const f of await io.readdir(dir)) {
      if (/^\d{4}-\d\d-\d\d\.jsonl$/.test(f) && f.slice(0, 10) < oldest) await io.unlink(path.join(dir, f));
    }
  }

  async function append(record) {
    const line = `${JSON.stringify(record)}\n`;
    const bytes = Buffer.byteLength(line);
    if (bytes > limits.lineBytes || day.bytes + bytes > limits.dayBytes) {
      stats.dropped++;
      complain(bytes > limits.lineBytes ? "a line over the size limit was dropped" : "the day's size limit is reached");
      return false;
    }
    await io.appendFile(day.file, line, { mode: 0o600 });
    day.bytes += bytes;
    stats.written++;
    return true;
  }

  async function write({ tools, ...record }) {
    const key = record.at.slice(0, 10);
    if (day?.key !== key) await openDay(key);
    const secrets = [...privateNames().filter((s) => typeof s === "string" && s.length >= 4), ...secretValues(env)];
    if (tools?.length) {
      const text = JSON.stringify(tools);
      const hash = createHash("sha256").update(text).digest("hex").slice(0, 12);
      record.tools = hash;
      record.tool_names = tools.map((t) => t?.function?.name);
      if (!day.tools.has(hash) && await append({ v: 1, kind: "tools", at: record.at, hash, tools: maskDeep(JSON.parse(text), secrets) })) day.tools.add(hash);
    }
    if (code === undefined) { try { code = version() ?? null; } catch { code = null; } }
    await append({ v: 1, kind: "step", code, ...maskDeep(record, secrets) });
  }

  /** Queue one record; returns at once, never throws. */
  function capture(record) {
    try {
      if (!enabled()) return;
      const chars = charsOf(record.messages);
      if (pending >= limits.queueLines || pendingChars + chars > limits.queueChars) { stats.dropped++; complain("the queue is full"); return; }
      const at = new Date(now()).toISOString();
      // Message objects can still be edited by the loop; their texts are immutable strings.
      const copy = { at, ...record, ...(record.messages ? { messages: record.messages.map((m) => ({ ...m })) } : {}) };
      pending++;
      pendingChars += chars;
      stats.queued++;
      // setImmediate: masking and writing never run inside the caller's turn.
      chain = chain.then(() => new Promise((r) => setImmediate(r))).then(() => write(copy))
        .catch((e) => { stats.failed++; day = null; complain(`not written: ${e?.code || e?.name || "error"}`); })
        .finally(() => { pending--; pendingChars -= chars; });
    } catch (e) { stats.failed++; complain(`not queued: ${e?.name || "error"}`); }
  }

  /** One agent loop: each step's line carries only the messages added since the last one. */
  function loop({ role, id = `${now().toString(36)}-${Math.random().toString(36).slice(2, 8)}` }) {
    let sent = 0;
    return ({ messages, answer, ...rest }) => {
      try {
        const list = Array.isArray(messages) ? messages : [];
        const from = list.length >= sent ? sent : 0;
        sent = list.length;
        capture({ loop: id, role, ...rest, from, messages: list.slice(from), answer: answer ? { content: answer.content ?? null, ...(answer.tool_calls ? { tool_calls: answer.tool_calls.map((t) => t.function) } : {}) } : null });
      } catch { /* capture only */ }
    };
  }

  return { capture, loop, stats, idle: () => chain };
}
