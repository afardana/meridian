// Telegram settings for the PM2 watchdog (scripts/watchdog.js).
// Standalone like the watchdog itself — Node.js built-ins only, no dotenv, no envcrypt.
//
// Reads ONLY TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID from the bot's .env. Every other
// line is skipped without its value being kept: the file also holds the wallet private
// key and a multi-line PEM value. The only thing looked at on another key's line is
// whether a quoted value opens and does not close on that line, so the lines that
// continue it (which can look like KEY=value) are skipped too.
//
// Rules (chosen to read the same value the bot reads through dotenv):
//   - `KEY=value`, optional leading whitespace, optional `export `, whitespace around `=`
//     allowed; key names match exactly (TELEGRAM_BOT_TOKEN_OLD, XTELEGRAM_CHAT_ID: no).
//   - one pair of matching surrounding quotes (' " `) is stripped; a trailing \r is dropped;
//     an unquoted value is trimmed and ends at the first '#' (dotenv's comment rule).
//   - a duplicate key: the LAST line wins (dotenv's behaviour).
//   - a value right after a `# encrypted` line (envcrypt's marker) is unusable here.
//   - the .env value wins over the inherited environment (the bot loads .env with
//     override:true); the environment is the fallback per key.
// Values are never logged and never put into an error message or into process.env.

import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

export const TELEGRAM_KEYS = Object.freeze(["TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID"]);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
/** The bot's .env: repo root, next to package.json (same path repo-root.js repoPath(".env") gives). */
export const DEFAULT_ENV_PATH = path.resolve(__dirname, "../.env");

const KEY_LINE = /^\s*(?:export\s+)?(TELEGRAM_BOT_TOKEN|TELEGRAM_CHAT_ID)\s*=(.*)$/;
const OTHER_KEY_LINE = /^\s*(?:export\s+)?[A-Za-z_][A-Za-z0-9_.-]*\s*=\s*(['"`])/;
const QUOTES = new Set(["'", '"', "`"]);

const FORMAT = {
  TELEGRAM_BOT_TOKEN: /^\d+:[A-Za-z0-9_-]+$/,
  TELEGRAM_CHAT_ID: /^(?:-?\d+|@[A-Za-z0-9_]{5,})$/,
};

/** Index of the first `quote` not preceded by a backslash, from `from`; -1 when none. */
function unescapedQuoteIndex(s, quote, from = 0) {
  for (let i = from; i < s.length; i++) {
    if (s[i] === "\\") { i++; continue; }
    if (s[i] === quote) return i;
  }
  return -1;
}

function hasUnescapedQuote(s, quote) {
  return unescapedQuoteIndex(s, quote) >= 0;
}

/** For a value starting with `quote` at index 0: index of its closing quote, or -1. */
function closingQuoteIndex(v, quote) {
  return unescapedQuoteIndex(v, quote, 1);
}

function isEncryptedMarker(trimmed) {
  return trimmed.toLowerCase() === "# encrypted";
}

/** Returns the usable value, or { issue } when the raw text cannot be used. */
function cleanValue(raw) {
  const v = raw.replace(/\r$/, "").trim();
  if (v === "") return { value: "" };
  const q = v[0];
  if (QUOTES.has(q)) {
    const close = closingQuoteIndex(v, q);
    if (close < 0) return { issue: "quoted value is not closed on its line", openQuote: q };
    const rest = v.slice(close + 1).trim();
    if (rest !== "" && !rest.startsWith("#")) return { issue: "unexpected text after the closing quote" };
    return { value: v.slice(1, close) };
  }
  return { value: v.split("#")[0].trim() }; // dotenv: an unquoted value ends at '#'
}

/**
 * Pure parser. Returns { values: { TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID } (string or
 * null, exactly these two keys), issues: [{ key, reason }] } — no other content of the
 * file is ever stored.
 */
export function parseTelegramEnvText(text) {
  const values = { TELEGRAM_BOT_TOKEN: null, TELEGRAM_CHAT_ID: null };
  const found = { TELEGRAM_BOT_TOKEN: null, TELEGRAM_CHAT_ID: null };
  const lines = String(text ?? "").split("\n");
  let encryptedNext = false;
  let openQuote = null; // inside another key's multi-line quoted value

  for (const rawLine of lines) {
    const line = rawLine.replace(/\r$/, "");
    if (openQuote) {
      if (hasUnescapedQuote(line, openQuote)) openQuote = null;
      continue;
    }
    const trimmed = line.trim();
    if (!trimmed) { encryptedNext = false; continue; }
    if (isEncryptedMarker(trimmed)) { encryptedNext = true; continue; }

    const m = line.match(KEY_LINE);
    if (m) {
      const key = m[1];
      const cleaned = cleanValue(m[2]);
      found[key] = encryptedNext ? { issue: "value is marked # encrypted" } : cleaned;
      // A quote left open here continues on the next lines; skip them like any other.
      if (cleaned.openQuote) openQuote = cleaned.openQuote;
      encryptedNext = false;
      continue;
    }
    encryptedNext = false;
    const other = line.match(OTHER_KEY_LINE);
    if (other) {
      const quote = other[1];
      const afterOpen = line.slice(other.index + other[0].length);
      if (!hasUnescapedQuote(afterOpen, quote)) openQuote = quote;
    }
  }

  const issues = [];
  for (const key of TELEGRAM_KEYS) {
    const f = found[key];
    if (!f) continue;
    if (f.issue) { issues.push({ key, reason: f.issue }); continue; }
    if (f.value === "") continue; // empty = not set
    if (!FORMAT[key].test(f.value)) { issues.push({ key, reason: "value does not look like a Telegram setting" }); continue; }
    values[key] = f.value;
  }
  return { values, issues };
}

/**
 * Resolves the two settings: .env first, then the inherited environment per key.
 * Never throws. `messages` are log lines that name keys and the path only.
 */
export function resolveTelegramConfig({ envPath = DEFAULT_ENV_PATH, env = process.env, readFile = fs.readFileSync } = {}) {
  const messages = [];
  let fileValues = { TELEGRAM_BOT_TOKEN: null, TELEGRAM_CHAT_ID: null };
  try {
    const text = readFile(envPath, "utf8");
    const parsed = parseTelegramEnvText(text);
    fileValues = parsed.values;
    for (const { key, reason } of parsed.issues) {
      messages.push(`${key} in ${envPath} is not usable (${reason}) — using the environment value if there is one`);
    }
  } catch (e) {
    const code = (e && typeof e === "object" && e.code) ? e.code : "read error";
    messages.push(`could not read ${envPath} (${code}) — Telegram settings from the environment`);
  }

  const out = {};
  const sources = {};
  for (const key of TELEGRAM_KEYS) {
    if (fileValues[key]) { out[key] = fileValues[key]; sources[key] = "env_file"; continue; }
    const envVal = typeof env?.[key] === "string" ? env[key].trim() : "";
    if (envVal && FORMAT[key].test(envVal)) { out[key] = envVal; sources[key] = "environment"; continue; }
    if (envVal) messages.push(`${key} in the environment is not usable (value does not look like a Telegram setting)`);
    out[key] = null;
    sources[key] = null;
  }
  return {
    botToken: out.TELEGRAM_BOT_TOKEN,
    chatId: out.TELEGRAM_CHAT_ID,
    sources,
    messages,
  };
}

/** The one startup line about Telegram — never a value. */
export function describeTelegramConfig(cfg) {
  if (!cfg?.botToken || !cfg?.chatId) return "Telegram: not configured";
  const s = new Set(Object.values(cfg.sources || {}));
  if (s.size === 1 && s.has("env_file")) return "Telegram: configured (from .env)";
  if (s.size === 1 && s.has("environment")) return "Telegram: configured (from environment)";
  return "Telegram: configured (from .env and environment)";
}
