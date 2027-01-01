import { tagPair } from "./owner-tag.js";
import { meteoraPoolUrl } from "./venues/dlmm-pro/venue.js";
import { runupEntryText } from "./runup-entry.js";
import fs from "fs";
import { log } from "./logger.js";
import { dataPath } from "./repo-root.js";
import { recordOutboundMessage, recordRollingMessageId } from "./telegram-marker.js";
import { getSolPriceUsd } from "./sol-price.js";
import { llmTookText } from "./llm-timing.js";
import { startServiceRequest, failureOf } from "./service-latency.js";
import { tuneTelegramNetwork, describeFetchError } from "./telegram-net.js";
import {
  classifyBacklogUpdate, createBacklogTally, backlogSummaryText, backlogLogLine,
  readInflightMark, writeInflightUpdateId, sendWithOneRetry, BACKLOG_MAX_BATCHES, STALE_CALLBACK_ANSWER,
} from "./telegram-backlog.js";

// Process-wide: lets a slow TCP handshake to Telegram finish instead of failing at 250 ms.
tuneTelegramNetwork();

/**
 * Render an amount in both currencies: "◎0.4100 ($33.57)".
 * `sol` is authoritative; `usd` is used when provided, otherwise derived from
 * the cached SOL price. Degrades to "◎X" when no USD value is derivable.
 */
export function fmtSolUsd(sol, usd = null, { solDec = 4, usdDec = 2 } = {}) {
  const s = Number(sol);
  if (!Number.isFinite(s)) return "?";
  let u = Number(usd);
  if (!Number.isFinite(u) || u === 0) {
    const price = getSolPriceUsd();
    u = price > 0 ? s * price : null;
  }
  const solStr = `◎${s.toFixed(solDec)}`;
  return u != null ? `${solStr} ($${u.toFixed(usdDec)})` : solStr;
}

/**
 * Signed variant (plan 18): "+◎0.0412 (+$5.81)" / "−◎0.0412 (−$5.81)" — the sign goes in front of
 * the currency symbol on both sides (fmtSolUsd on a negative printed "◎-0.0412 ($-5.81)").
 */
export function fmtSignedSolUsd(sol, usd = null, opts = {}) {
  const s = Number(sol);
  if (!Number.isFinite(s)) return "?";
  const u = Number(usd);
  const solSign = s < 0 ? "−" : "+";
  // The USD side keeps its own sign: a true-USD PnL can differ in sign when the SOL price moved.
  const usdKnown = Number.isFinite(u) && u !== 0;
  const usdSign = usdKnown ? (u < 0 ? "−" : "+") : solSign;
  const abs = fmtSolUsd(Math.abs(s), usdKnown ? Math.abs(u) : null, opts);
  return solSign + abs.replace("($", `(${usdSign}$`);
}

/** Token amount for a message: 1,234,567 / 12.35 / 0.001234 (no raw 9-digit floats). */
export function fmtTokenAmount(n) {
  const v = Number(n);
  if (n == null || n === "" || !Number.isFinite(v)) return n == null || n === "" ? "?" : escapeHTML(String(n));
  const a = Math.abs(v);
  const digits = a >= 1000 ? 0 : a >= 1 ? 2 : 6;
  return v.toLocaleString("en-US", { maximumFractionDigits: digits });
}

const USER_CONFIG_PATH = dataPath("user-config.json");
// update_id of the last update whose handler was started (telegram-backlog.js, rule 2).
const INFLIGHT_PATH = dataPath(".telegram-inflight.json");

const TOKEN = process.env.TELEGRAM_BOT_TOKEN || null;
const BASE  = TOKEN ? `https://api.telegram.org/bot${TOKEN}` : null;
const ALLOWED_USER_IDS = new Set(
  String(process.env.TELEGRAM_ALLOWED_USER_IDS || "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean)
);

let chatId = null;
let _offset  = 0;
let _polling = false;
let _liveMessageDepth = 0;
let _warnedMissingChatId = false;
let _warnedMissingAllowedUsers = false;

// ─── HTML safety at the send layer (2026-10-03) ──────────────────
// Telegram rejects an HTML message with any "<", ">" or "&" that is not part of a
// supported tag or entity ("can't parse entities: Unsupported start tag"), and a
// blind 4096-char slice can cut a tag in half. Raw reason strings ("pnl 0.00% < 1%")
// and LLM text reached the rolling messages unescaped; the plain-text fallback then
// stripped all formatting. Every HTML payload is now sanitized and truncated safely.
const TELEGRAM_HTML_TAGS = new Set(["b", "strong", "i", "em", "u", "ins", "s", "strike", "del", "a", "code", "pre", "tg-spoiler", "span", "blockquote", "tg-emoji"]);
const TELEGRAM_TEXT_LIMIT = 4096;

/** Escape every "<", ">" and "&" that is not part of a Telegram-supported tag or an entity. */
export function sanitizeTelegramHTML(input) {
  const s = String(input ?? "");
  let out = "";
  for (let i = 0; i < s.length;) {
    const ch = s[i];
    if (ch === "<") {
      const m = /^<(\/?)([a-zA-Z][a-zA-Z0-9-]*)((?:\s[^<>]*)?)>/.exec(s.slice(i, i + 400));
      if (m && TELEGRAM_HTML_TAGS.has(m[2].toLowerCase())) { out += m[0]; i += m[0].length; continue; }
      out += "&lt;"; i += 1; continue;
    }
    if (ch === ">") { out += "&gt;"; i += 1; continue; }
    if (ch === "&") {
      const m = /^&(?:#\d{1,7}|#x[0-9a-fA-F]{1,6}|[a-zA-Z]{2,8});/.exec(s.slice(i, i + 12));
      if (m) { out += m[0]; i += m[0].length; continue; }
      out += "&amp;"; i += 1; continue;
    }
    out += ch; i += 1;
  }
  return out;
}

/** Fit sanitized HTML into Telegram's limit without cutting a tag or entity, closing open tags. */
export function truncateTelegramHTML(html, max = TELEGRAM_TEXT_LIMIT) {
  const s = String(html ?? "");
  if (s.length <= max) return s;
  let cut = s.slice(0, Math.max(0, max - 80));
  const lt = cut.lastIndexOf("<");
  if (lt > cut.lastIndexOf(">")) cut = cut.slice(0, lt);
  const amp = cut.lastIndexOf("&");
  if (amp > cut.lastIndexOf(";") && cut.length - amp < 12) cut = cut.slice(0, amp);
  const open = [];
  for (const m of cut.matchAll(/<(\/?)([a-zA-Z][a-zA-Z0-9-]*)[^>]*>/g)) {
    const tag = m[2].toLowerCase();
    if (m[1]) { const idx = open.lastIndexOf(tag); if (idx >= 0) open.splice(idx, 1); }
    else open.push(tag);
  }
  return `${cut}…${open.reverse().map((t) => `</${t}>`).join("")}`;
}

function prepareText(text, parseMode) {
  return parseMode === "HTML"
    ? truncateTelegramHTML(sanitizeTelegramHTML(text))
    : String(text ?? "").slice(0, TELEGRAM_TEXT_LIMIT);
}

export function escapeHTML(str) {
  if (str == null) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/<=/g, "≤")
    .replace(/>=/g, "≥")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function nonEmptyChatId(value) {
  if (value == null) return null;
  const trimmed = String(value).trim();
  return trimmed || null;
}

// ─── chatId persistence ──────────────────────────────────────────
function resolveChatId() {
  const fromEnv = nonEmptyChatId(process.env.TELEGRAM_CHAT_ID);
  let fromConfig = null;
  try {
    if (fs.existsSync(USER_CONFIG_PATH)) {
      const cfg = JSON.parse(fs.readFileSync(USER_CONFIG_PATH, "utf8"));
      fromConfig = nonEmptyChatId(cfg.telegramChatId);
    }
  } catch (error) {
    log("telegram_warn", `Invalid user-config.json; chatId not loaded: ${error.message}`);
  }
  // user-config wins when set; otherwise fall back to .env
  const resolved = fromConfig || fromEnv || null;
  return resolved != null ? String(resolved) : null;
}

function loadChatId() {
  chatId = resolveChatId();
}

function saveChatId(id) {
  try {
    let cfg = fs.existsSync(USER_CONFIG_PATH)
      ? JSON.parse(fs.readFileSync(USER_CONFIG_PATH, "utf8"))
      : {};
    cfg.telegramChatId = id;
    fs.writeFileSync(USER_CONFIG_PATH, JSON.stringify(cfg, null, 2));
  } catch (e) {
    log("telegram_error", `Failed to persist chatId: ${e.message}`);
  }
}

loadChatId();

function isAuthorizedIncomingMessage(msg) {
  const incomingChatId = String(msg.chat?.id || "");
  const senderUserId = msg.from?.id != null ? String(msg.from.id) : null;
  const chatType = msg.chat?.type || "unknown";

  if (!chatId) {
    if (!_warnedMissingChatId) {
      log("telegram_warn", "Ignoring inbound Telegram messages because TELEGRAM_CHAT_ID / user-config.telegramChatId is not configured. Auto-registration is disabled for safety.");
      _warnedMissingChatId = true;
    }
    return false;
  }

  if (incomingChatId !== String(chatId)) return false;

  if (chatType !== "private" && ALLOWED_USER_IDS.size === 0) {
    if (!_warnedMissingAllowedUsers) {
      log("telegram_warn", "Ignoring group Telegram messages because TELEGRAM_ALLOWED_USER_IDS is not configured. Set explicit allowed user IDs for command/control.");
      _warnedMissingAllowedUsers = true;
    }
    return false;
  }

  if (ALLOWED_USER_IDS.size > 0) {
    if (!senderUserId || !ALLOWED_USER_IDS.has(senderUserId)) return false;
  }

  return true;
}

// ─── Core send ───────────────────────────────────────────────────
export function isEnabled() {
  return !!TOKEN;
}

async function postTelegram(method, body, attempt = 0, options = {}) {
  const captureErrors = options.captureErrors === true;
  const includeChatId = options.includeChatId !== false;
  if (!TOKEN) return null;
  if (includeChatId && !chatId) return null;
  // Every attempt of a send or an edit is one request in the dashboard's latency figures; retries wait outside it.
  const served = startServiceRequest(/^(send|edit)/.test(method) && method !== "sendChatAction" ? "telegram" : null);
  try {
    const payload = includeChatId ? { chat_id: chatId, ...body } : body;
    const res = await fetch(`${BASE}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    served(res.ok ? "answer" : "error");
    if (!res.ok) {
      const err = await res.text();
      if (err.includes("message is not modified")) served("answer"); // nothing to change is no failure
      
      // Handle 429 Rate Limits (except for sendChatAction)
      if (res.status === 429 && method !== "sendChatAction" && attempt < 3) {
        let retryAfter = 5;
        try {
          const json = JSON.parse(err);
          if (json?.parameters?.retry_after) {
            retryAfter = json.parameters.retry_after;
          }
        } catch (_) {}
        log("telegram_warn", `${method} 429 Too Many Requests (attempt ${attempt + 1}). Retrying in ${retryAfter}s...`);
        await new Promise(r => setTimeout(r, (retryAfter + 1) * 1000));
        return postTelegram(method, body, attempt + 1, options);
      }

      if (res.status === 401) {
        log("telegram_error", `${method} 401 Unauthorized — check TELEGRAM_BOT_TOKEN in .env (invalid, revoked, or encrypted without .envrypt key)`);
      } else {
        log("telegram_error", `${method} ${res.status}: ${err.slice(0, 200)}`);
        
        // HTML entity parse error fallback
        if (err.includes("can't parse entities") && body && body.parse_mode === "HTML" && body.text) {
          log("telegram_warn", `${method} HTML parsing failed. Retrying with raw plain text fallback.`);
          const plainText = body.text
            .replace(/<[^>]*>/g, "")
            .replace(/&lt;/g, "<")
            .replace(/&gt;/g, ">")
            .replace(/&amp;/g, "&");
          const fallbackBody = { ...body };
          delete fallbackBody.parse_mode;
          fallbackBody.text = plainText;
          return postTelegram(method, fallbackBody, attempt, options);
        }
      }
      return captureErrors
        ? { ok: false, error_code: res.status, description: err.slice(0, 500) }
        : null;
    }
    const json = await res.json();
    // Track the most-recent chat message so the management cycle knows whether its
    // rolling bubble is still last. Only NEW messages count — edits keep their id.
    if (method === "sendMessage" && json?.result?.message_id != null) {
      recordOutboundMessage(json.result.message_id);
    }
    return json;
  } catch (e) {
    served(failureOf(e));
    // Network-level failure ("fetch failed", ECONNRESET, DNS blip) — transient far
    // more often than not; without a retry a one-off blip silently drops the message
    // (2026-08-21: the morning briefing send died on exactly this). sendChatAction
    // is cosmetic — not worth retrying.
    if (method !== "sendChatAction" && attempt < 3) {
      const backoffMs = 2000 * Math.pow(2, attempt);
      log("telegram_warn", `${method} network failure (${describeFetchError(e)}), retry ${attempt + 1}/3 in ${backoffMs / 1000}s`);
      await new Promise((r) => setTimeout(r, backoffMs));
      return postTelegram(method, body, attempt + 1, options);
    }
    log("telegram_error", `${method} failed: ${describeFetchError(e)}`);
    return captureErrors
      ? { ok: false, error_code: 0, description: e.message }
      : null;
  }
}

export async function sendMessage(text, parseMode = null) {
  if (!TOKEN || !chatId) return;
  const payload = { 
    text: prepareText(text, parseMode),
    link_preview_options: { is_disabled: true }
  };
  if (parseMode) payload.parse_mode = parseMode;
  return postTelegram("sendMessage", payload);
}

export async function sendMessageWithButtons(text, inlineKeyboard, parseMode = null) {
  if (!TOKEN || !chatId) return;
  const payload = {
    text: prepareText(text, parseMode),
    reply_markup: { inline_keyboard: inlineKeyboard },
    link_preview_options: { is_disabled: true }
  };
  if (parseMode) payload.parse_mode = parseMode;
  return postTelegram("sendMessage", payload);
}

export async function sendHTMLWithButtons(html, inlineKeyboard) {
  return sendMessageWithButtons(html, inlineKeyboard, "HTML");
}

export async function sendHTML(html) {
  return sendMessage(html, "HTML");
}

export async function editMessage(text, messageId, parseMode = null) {
  if (!TOKEN || !chatId || !messageId) return null;
  const payload = {
    message_id: messageId,
    text: prepareText(text, parseMode),
    link_preview_options: { is_disabled: true }
  };
  if (parseMode) payload.parse_mode = parseMode;
  // Keep the Telegram error details for live-message recovery. Other callers
  // continue to receive the normal Telegram response on success.
  return postTelegram("editMessageText", payload, 0, { captureErrors: true });
}

export async function editMessageWithButtons(text, messageId, inlineKeyboard, parseMode = null) {
  if (!TOKEN || !chatId || !messageId) return null;
  const payload = {
    message_id: messageId,
    text: prepareText(text, parseMode),
    reply_markup: { inline_keyboard: inlineKeyboard },
    link_preview_options: { is_disabled: true }
  };
  if (parseMode) payload.parse_mode = parseMode;
  return postTelegram("editMessageText", payload);
}

export async function editHTMLWithButtons(html, messageId, inlineKeyboard) {
  return editMessageWithButtons(html, messageId, inlineKeyboard, "HTML");
}

export async function deleteMessage(messageId) {
  if (!TOKEN || !chatId || !messageId) return null;
  return postTelegram("deleteMessage", { message_id: messageId }, 0, { captureErrors: true });
}

export async function answerCallbackQuery(callbackQueryId, text = "") {
  if (!TOKEN || !callbackQueryId) return null;
  return postTelegram("answerCallbackQuery", {
    callback_query_id: callbackQueryId,
    ...(text ? { text: String(text).slice(0, 200) } : {}),
  }, 0, { includeChatId: false });
}

export function hasActiveLiveMessage() {
  return _liveMessageDepth > 0;
}

// What open live messages are actually showing. A notification is only skipped when
// the same event is already rendered in an open bubble; before 2026-10-03 every
// deploy/close/swap/OOR notification was dropped whenever ANY bubble was open, so a
// close fired by the PnL poller during an unrelated management or screening bubble
// was never announced.
const _liveCoverage = new Map(); // "tool|id" -> expiresAt
const LIVE_COVERAGE_TTL_MS = 15 * 60_000;
function noteLiveCoverage(name, context) {
  const ctx = typeof context === "string" ? { pair: context } : (context || {});
  // A model's tool line names the position but announces nothing: the deploy / close / swap message is still sent.
  if (ctx.covers === false) return;
  const keySuffix = typeof ctx.key === "string" && ctx.key.includes(":") ? ctx.key.split(":").slice(1).join(":") : null;
  for (const id of [ctx.pair, ctx.poolName, ctx.position, keySuffix]) {
    if (id) _liveCoverage.set(`${name}|${String(id).toLowerCase()}`, Date.now() + LIVE_COVERAGE_TTL_MS);
  }
}
/** True when an open live message already shows `name` for one of these ids. */
export function isCoveredByLiveMessage(name, ...ids) {
  if (_liveMessageDepth <= 0) return false;
  const now = Date.now();
  for (const [k, exp] of _liveCoverage) if (exp <= now) _liveCoverage.delete(k);
  return ids.some((id) => id && _liveCoverage.has(`${name}|${String(id).toLowerCase()}`));
}
function isSwapCoveredByLiveMessage(symbol) {
  if (_liveMessageDepth <= 0 || !symbol) return false;
  const sym = String(symbol).toLowerCase();
  if (isCoveredByLiveMessage("swap_token", sym)) return true;
  for (const k of _liveCoverage.keys()) if (k.startsWith(`close_position|${sym}-`)) return true;
  return false;
}

function isMissingEditedMessage(result) {
  if (!result || result.ok !== false || result.error_code !== 400) return false;
  const description = String(result.description || "").toLowerCase();
  return description.includes("message to edit not found")
    || description.includes("message can't be edited")
    || description.includes("message is too old");
}

export function createTypingIndicator() {
  if (!TOKEN || !chatId) {
    return { stop() {} };
  }

  let stopped = false;
  let timer = null;

  async function tick() {
    if (stopped) return;
    try {
      await postTelegram("sendChatAction", { action: "typing" });
    } catch (_) {}
    if (stopped) return; // check again after async await
    timer = setTimeout(() => {
      tick().catch(() => null);
    }, 4000);
  }

  tick().catch(() => null);

  return {
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}

function toolLabel(name) {
  const labels = {
    get_token_info: "get token info",
    get_token_narrative: "get token narrative",
    get_token_holders: "get token holders",
    get_top_candidates: "get top candidates",
    get_pool_detail: "get pool detail",
    get_active_bin: "get active bin",
    deploy_position: "deploy position",
    close_position: "close position",
    claim_fees: "claim fees",
    swap_token: "swap token",
    update_config: "update config",
    get_my_positions: "get positions",
    get_wallet_balance: "get wallet balance",
    check_smart_wallets_on_pool: "check smart wallets",
    study_top_lpers: "study top LPers",
    get_top_lpers: "get top LPers",
    search_pools: "search pools",
  };
  return labels[name] || name.replace(/_/g, " ");
}

function summarizeToolResult(name, result) {
  if (!result) return "";
  if (result.error) return result.error;
  if (result.reason && result.blocked) return result.reason;
  switch (name) {
    case "deploy_position":
      return result.position ? `position ${String(result.position).slice(0, 8)}...` : "submitted";
    case "close_position":
      return result.success ? "closed" : (result.reason || "failed");
    case "claim_fees":
      return result.claimed_amount != null ? `claimed ${result.claimed_amount}` : "done";
    case "update_config":
      return Object.keys(result.applied || {}).join(", ") || "updated";
    case "get_top_candidates":
      return `${result.candidates?.length ?? 0} candidates`;
    case "get_my_positions":
      return `${result.total_positions ?? result.positions?.length ?? 0} positions`;
    case "get_wallet_balance":
      return `${result.sol ?? "?"} SOL`;
    case "study_top_lpers":
    case "get_top_lpers":
      return `${result.lpers?.length ?? 0} LPers`;
    default:
      return result.success === false ? "failed" : "done";
  }
}

export function formatToolStart(name, context = null) {
  const ctx = typeof context === "string" ? { pair: context } : (context || {});
  const pairDirect = ctx.pair ? ` <b>${escapeHTML(ctx.pair)}</b>` : "";
  const pairOn = ctx.pair ? ` on <b>${escapeHTML(ctx.pair)}</b>` : "";
  const detail = ctx.detail ? ` (${escapeHTML(ctx.detail)})` : "";
  switch (name) {
    case "claim_fees":
      return `ℹ️ Claiming fees${pairOn}${detail}...`;
    case "close_position": {
      const reason = ctx.reason ? ` (${escapeHTML(ctx.reason)})` : "";
      return `ℹ️ Closing${pairDirect || " position"}${reason}...`;
    }
    case "rebalance_position": {
      const reason = ctx.reason ? ` (${escapeHTML(ctx.reason)})` : "";
      return `ℹ️ Rebalancing${pairDirect || " position"}${reason}...`;
    }
    case "deploy_position": {
      const pool = ctx.poolName ? ` to <b>${escapeHTML(ctx.poolName)}</b>` : "";
      const amt = ctx.amountSol != null ? ` (${ctx.amountSol} SOL)` : "";
      return `ℹ️ Deploying${pool || " position"}${amt}...`;
    }
    default: {
      const label = toolLabel(name);
      return `ℹ️ ${label}${pairOn}${detail}...`;
    }
  }
}

export function formatToolFinish(name, result, success, context = null) {
  const ctx = typeof context === "string" ? { pair: context } : (context || {});
  const pairDirect = ctx.pair ? ` <b>${escapeHTML(ctx.pair)}</b>` : "";
  const pairOn = ctx.pair ? ` on <b>${escapeHTML(ctx.pair)}</b>` : "";
  const poolTo = ctx.poolName ? ` to <b>${escapeHTML(ctx.poolName)}</b>` : "";
  const ok = Boolean(success && result?.success !== false && !result?.error && !result?.blocked);

  if (!ok) {
    const err = result?.error || result?.reason || "failed";
    switch (name) {
      case "claim_fees":
        return `❌ Failed to claim fees${pairOn}: ${escapeHTML(err)}`;
      case "close_position":
        return `❌ Failed to close${pairDirect || " position"}: ${escapeHTML(err)}`;
      case "rebalance_position":
        return `❌ Failed to rebalance${pairDirect || " position"}: ${escapeHTML(err)}`;
      case "deploy_position":
        return `❌ Deploy failed${poolTo || pairDirect}: ${escapeHTML(err)}`;
      default:
        return `❌ ${toolLabel(name)}${pairOn}: ${escapeHTML(err)}`;
    }
  }

  switch (name) {
    case "claim_fees": {
      let amtStr = "";
      if (result?.claimed_sol != null) amtStr = `+◎${Number(result.claimed_sol).toFixed(4)}`;
      else if (result?.claimed_amount != null) amtStr = `+${result.claimed_amount}`;
      else if (ctx.detail) amtStr = `+${ctx.detail}`;
      return `✅ Claimed fees${pairOn}${amtStr ? ` (${amtStr})` : ""}`;
    }
    case "close_position": {
      const pnl = result?.pnl_pct != null ? ` (${result.pnl_pct >= 0 ? "+" : ""}${result.pnl_pct.toFixed(2)}% PnL)` : (ctx.reason ? ` (${escapeHTML(ctx.reason)})` : "");
      return `✅ Closed${pairDirect || " position"}${pnl}`;
    }
    case "rebalance_position": {
      const range = result?.bin_range ? ` (bins ${result.bin_range.min}..${result.bin_range.max})` : "";
      const pos = result?.position ? ` → ${result.position.slice(0, 8)}...` : "";
      return `✅ Rebalanced${pairDirect || " position"}${pos}${range}`;
    }
    case "deploy_position": {
      const pos = result?.position ? ` (pos ${result.position.slice(0, 8)}...)` : "";
      const shape = runupEntryText(result?.runup_entry);
      return `🚀 Deployed${poolTo || pairDirect}${pos}${shape ? ` — ${escapeHTML(shape)}` : ""}`;
    }
    default: {
      const summary = summarizeToolResult(name, result);
      return `✅ ${toolLabel(name)}${pairOn}${summary ? ` — ${escapeHTML(summary)}` : ""}`;
    }
  }
}

export async function createLiveMessage(title, intro = "Starting...", opts = {}) {
  if (!TOKEN || !chatId) return null;
  // Back-compat: a boolean 3rd arg used to mean showTyping.
  const { showTyping = false, reuseMessageId = null, role = null } =
    typeof opts === "boolean" ? { showTyping: opts } : opts;
  const typing = showTyping ? createTypingIndicator() : { stop() {} };

  const state = {
    title,
    intro,
    toolLines: new Map(),
    footer: "",
    // When reusing, adopt the existing bubble's id so the first flush EDITS it
    // (and we skip the initial flush below to avoid flickering the old content).
    messageId: reuseMessageId ?? null,
    flushTimer: null,
    flushPromise: null,
    ending: false, // finalize()/fail() has started: it writes the last edit itself
  };

  function render() {
    const sections = [];
    if (state.title) {
      const trimmed = state.title.trim();
      const match = trimmed.match(/^(\p{Extended_Pictographic}|\p{Emoji_Presentation}|\S+)\s*(.*)$/u);
      if (match && match[2]) {
        sections.push(`${match[1]} <b>${escapeHTML(match[2])}</b>`);
      } else {
        sections.push(`<b>${escapeHTML(trimmed)}</b>`);
      }
    }
    // While in-progress (footer not yet set), display live intro and tool progress
    if (!state.footer) {
      if (state.intro) {
        sections.push(state.intro.startsWith("<") ? state.intro : escapeHTML(state.intro));
      }
      const toolLinesList = Array.from(state.toolLines.values());
      if (toolLinesList.length > 0) {
        sections.push(toolLinesList.join("\n"));
      }
    } else {
      // Finalized state: footer contains the complete structured report
      sections.push(state.footer);
    }
    return sections.join("\n\n").slice(0, 4096);
  }

  let lastEditTime = 0;
  // `final` skips the throttle: finalize()/fail() have already waited it out, and their timer may fire 1 ms
  // early by Date.now(), which would put the report on a later timer and return without it.
  async function flushNow({ final = false } = {}) {
    if (state.ending && !final) return; // queued behind a slow edit: the report replaces it anyway
    const elapsed = Date.now() - lastEditTime;
    if (!final && state.messageId && elapsed < 3000) {
      scheduleFlush(3000 - elapsed);
      return;
    }
    lastEditTime = Date.now();
    const htmlText = render();
    if (!state.messageId) {
      const sent = await sendHTML(htmlText);
      state.messageId = sent?.result?.message_id ?? null;
      if (role && state.messageId) recordRollingMessageId(role, state.messageId);
      return;
    }
    const edited = await editMessage(htmlText, state.messageId, "HTML");
    if (isMissingEditedMessage(edited)) {
      log("telegram_warn", "Live-message edit target is unavailable; posting a replacement bubble.");
      state.messageId = null;
      const replacement = await sendHTML(htmlText);
      state.messageId = replacement?.result?.message_id ?? null;
      if (role && state.messageId) recordRollingMessageId(role, state.messageId);
    }
  }

  function scheduleFlush(delay = 1500) {
    if (state.flushTimer || state.ending) return;
    state.flushTimer = setTimeout(() => {
      // Cleared first, so a flush that is still throttled can arm the next timer.
      state.flushTimer = null;
      // One flush at a time, so finalize() waits for every edit that is under way.
      state.flushPromise = Promise.resolve(state.flushPromise).then(() => flushNow()).catch(() => null);
    }, delay);
  }

  async function upsertToolLine(key, line) {
    state.toolLines.set(key, line);
    scheduleFlush();
  }

  _liveMessageDepth += 1;
  // New bubble → send the intro now. Reused bubble → leave the existing content
  // untouched until the first real update/finalize (no "Evaluating…" flicker).
  if (!reuseMessageId) await flushNow();

  return {
    getMessageId() { return state.messageId; },
    async toolStart(name, context = null) {
      noteLiveCoverage(name, context);
      const key = (typeof context === "object" && context?.key)
        ? context.key
        : `${name}:${(typeof context === "object" ? context?.pair || context?.poolName || context?.position : context) || ""}`;
      const line = formatToolStart(name, context);
      await upsertToolLine(key, line);
    },
    async toolFinish(name, result, success, context = null) {
      noteLiveCoverage(name, context);
      const key = (typeof context === "object" && context?.key)
        ? context.key
        : `${name}:${(typeof context === "object" ? context?.pair || context?.poolName || context?.position : context) || ""}`;
      const line = formatToolFinish(name, result, success, context);
      await upsertToolLine(key, line);
    },
    async note(text) {
      state.intro = text;
      scheduleFlush();
    },
    /**
     * Write the cycle's outcome into the bubble.
     *
     * Default (asNewMessage=false) EDITS the bubble in place — silent, no push
     * notification, which is what we want for no-op/STAY ticks so consecutive
     * ticks update one bubble instead of spamming the chat.
     *
     * asNewMessage=true posts the outcome as a BRAND-NEW message, which pushes a
     * notification. To prevent abandoned in-progress bubbles from lingering in
     * the chat, any existing bubble is cleaned up before posting fresh.
     */
    async finalize(finalText, { asNewMessage = false } = {}) {
      state.ending = true;
      if (state.flushTimer) {
        clearTimeout(state.flushTimer);
        state.flushTimer = null;
      }
      if (state.flushPromise) await state.flushPromise;
      state.footer = finalText;
      if (asNewMessage) {
        if (state.messageId) {
          const oldMessageId = state.messageId;
          state.messageId = null;
          const delRes = await deleteMessage(oldMessageId).catch(() => null);
          if (!delRes || delRes.ok === false) {
            await editMessage(
              `🔄 <b>${escapeHTML(state.title?.replace(/^🔄\s*/, "") || "Management Cycle")}</b>\n\n✅ <i>Cycle completed · Action executed. See below ↓</i>`,
              oldMessageId,
              "HTML"
            ).catch(() => null);
          }
        }
      } else {
        const elapsed = Date.now() - lastEditTime;
        if (state.messageId && elapsed < 3000) {
          await new Promise((resolve) => setTimeout(resolve, 3000 - elapsed));
        }
      }
      await flushNow({ final: true });
      _liveMessageDepth = Math.max(0, _liveMessageDepth - 1);
      typing.stop();
    },
    async fail(errorText) {
      state.ending = true;
      if (state.flushTimer) {
        clearTimeout(state.flushTimer);
        state.flushTimer = null;
      }
      if (state.flushPromise) await state.flushPromise;
      state.footer = `🚨 <b>Cycle failed:</b> <code>${escapeHTML(errorText)}</code>`;
      const elapsed = Date.now() - lastEditTime;
      if (state.messageId && elapsed < 3000) {
        await new Promise((resolve) => setTimeout(resolve, 3000 - elapsed));
      }
      await flushNow({ final: true });
      _liveMessageDepth = Math.max(0, _liveMessageDepth - 1);
      typing.stop();
    },
  };
}


/**
 * A reply with the line "🤖 answered in 2.4 s" under it; unchanged when no model was asked. A text that would push the
 * line past Telegram's limit is cut for it, tags closed.
 */
export function withLlmTook(text, took) {
  const line = llmTookText(took);
  if (!line) return text;
  const suffix = `\n\n🤖 ${line}`;
  const room = TELEGRAM_TEXT_LIMIT - suffix.length - 60; // 60: the bubble's title
  const html = sanitizeTelegramHTML(text);
  return `${html.length <= room ? text : truncateTelegramHTML(html, room)}${suffix}`;
}

// ─── Long polling ────────────────────────────────────────────────
/** The message object a button press is handled as: the chat it was pressed in, who pressed it. */
export function buildCallbackMessage(callback) {
  return {
    chat: callback.message.chat,
    from: callback.from,
    text: callback.data,
    isCallback: true,
    callbackQueryId: callback.id,
    callbackData: callback.data,
    messageId: callback.message.message_id,
  };
}

async function poll(onMessage, { sanitize = (t) => t } = {}) {
  // Backlog phase (telegram-backlog.js, 2026-12-21): until the first EMPTY getUpdates answer the
  // calls are short polls (timeout=0 → only what Telegram already holds); old text messages and
  // every update at or below the high-water mark of the previous process (the one in flight when
  // it stopped, and those it had already handled) are not handled, and every button tap is
  // dropped. After it: the unchanged 30 s long poll, none of these rules.
  const processStartMs = Date.now() - Math.round(process.uptime() * 1000);
  const inflightMark = readInflightMark(INFLIGHT_PATH); // high-water mark: { update_id, at }
  const backlog = createBacklogTally();
  let backlogPhase = true;
  const endBacklogPhase = (why) => {
    backlogPhase = false;
    try {
      const line = backlogLogLine(backlog.get(), { sanitize });
      if (line) log("telegram", `${line}${why ? ` (${why})` : ""}`);
      const summary = backlogSummaryText(backlog.get(), { sanitize });
      // one message, fire-and-forget; one retry 5 s later if the send fails
      if (summary) sendWithOneRetry(sendMessage, summary, { onGiveUp: () => log("telegram_warn", "[TELEGRAM_BACKLOG] summary could not be sent (two attempts) — see the line above") });
    } catch (e) {
      log("telegram_warn", `backlog summary failed: ${e?.message || e}`);
    }
  };
  while (_polling) {
    try {
      const res = await fetch(
        `${BASE}/getUpdates?offset=${_offset}&timeout=${backlogPhase ? 0 : 30}`,
        { signal: AbortSignal.timeout(35_000) }
      );
      if (!res.ok) { await sleep(5000); continue; }
      const data = await res.json();
      const updates = data.result || [];
      if (backlogPhase && updates.length === 0) { endBacklogPhase(); continue; }
      for (const update of updates) {
        _offset = update.update_id + 1;
        if (backlogPhase) {
          const verdict = classifyBacklogUpdate(update, { startMs: processStartMs, inflightUpdateId: inflightMark?.update_id ?? null, inflightAt: inflightMark ? inflightMark.at : undefined });
          if (verdict.action === "drop_callback") {
            if (!isAuthorizedIncomingMessage(buildCallbackMessage(update.callback_query))) continue;
            backlog.note(verdict);
            answerCallbackQuery(update.callback_query.id, STALE_CALLBACK_ANSWER).catch(() => {});
            continue;
          }
          if (verdict.action === "ignore") {
            if (isAuthorizedIncomingMessage(update.message)) backlog.note(verdict);
            continue;
          }
        }
        const callback = update.callback_query;
        if (callback?.data && callback?.message) {
          const callbackMsg = buildCallbackMessage(callback);
          if (!isAuthorizedIncomingMessage(callbackMsg)) continue;
          writeInflightUpdateId(INFLIGHT_PATH, update.update_id);
          await onMessage(callbackMsg);
          continue;
        }
        const msg = update.message;
        if (!msg?.text) continue;
        if (!isAuthorizedIncomingMessage(msg)) continue;
        writeInflightUpdateId(INFLIGHT_PATH, update.update_id);
        await onMessage(msg);
      }
      if (backlogPhase && backlog.batch() >= BACKLOG_MAX_BATCHES) endBacklogPhase(`phase ended after ${BACKLOG_MAX_BATCHES} batches`);
    } catch (e) {
      if (!e.message?.includes("aborted")) {
        log("telegram_error", `Poll error: ${describeFetchError(e)}`);
      }
      await sleep(5000);
    }
  }
}

export const BOT_COMMANDS = [
  { command: "manage",     description: "Interactive position control (Hold / Close / Rebalance)" },
  { command: "burn",       description: "Burn a leftover dust token and reclaim its rent (menu)" },
  { command: "orders",     description: "Meteora limit orders: cancel / withdraw (menu)" },
  { command: "positions",  description: "List open positions & status" },
  { command: "status",     description: "Wallet & portfolio snapshot" },
  { command: "screen",     description: "Run live candidate screener" },
  { command: "candidates", description: "Show latest cached candidates" },
  { command: "settings",   description: "Interactive settings menu" },
  { command: "config",     description: "Show runtime configuration" },
  { command: "briefing",   description: "Morning portfolio briefing" },
  { command: "health",     description: "System health check & telemetry" },
  { command: "llm",        description: "LLM status (Claude / fallback)" },
  { command: "help",       description: "Show full command guide" },
  { command: "restart",    description: "Restart PM2 meridian daemon" },
];

async function registerCommands() {
  if (!BASE) return;
  try {
    await postTelegram("setMyCommands", { commands: BOT_COMMANDS }, 0, { includeChatId: false });
    log("telegram", "Bot commands registered");
  } catch (e) {
    log("telegram_warn", `Failed to register bot commands: ${e.message}`);
  }
}

export function startPolling(onMessage, options = {}) {
  if (!TOKEN) return;
  loadChatId();
  if (!chatId) {
    log("telegram_warn", "TELEGRAM_CHAT_ID not set in .env or user-config.telegramChatId — outbound notifications and inbound control disabled until configured.");
  }
  _polling = true;
  poll(onMessage, options); // fire-and-forget
  registerCommands();
  log("telegram", "Bot polling started");
}

export function stopPolling() {
  _polling = false;
}

// ─── Notification helpers ────────────────────────────────────────
/**
 * Deploy notification. Mirrors the close-v2 style: amount in ◎/$, one compact
 * range line, one pool-context line (entry mcap / fee yield / volatility /
 * crowd momentum — the "why we entered" snapshot for later reconciliation
 * against the close + exit-review messages).
 */
export async function notifyDeploy({ pair, amountSol, position, tx, pool, priceRange, rangeCoverage, binStep, baseFee, lazy, strategy, binCount, entryMcap, feeTvl24h, volatility, momentum, entryShape = null, llmTook = null, owner = { adopted: false } }) {
  if (isCoveredByLiveMessage("deploy_position", pair, position, pool)) return;
  const solPrice = getSolPriceUsd();
  const entryPriceStr = solPrice > 0 ? ` · SOL @ $${solPrice.toFixed(2)}` : "";
  const rangeBits = [
    rangeCoverage ? `${fmtPct(rangeCoverage.downside_pct)} ↓ · ${fmtPct(rangeCoverage.upside_pct)} ↑` : null,
    binCount ? `${binCount} bins` : null,
    strategy && strategy !== "unknown" ? escapeHTML(strategy) : null,
    binStep ? `step ${binStep}` : null,
    baseFee != null ? `fee ${baseFee}%` : null,
  ].filter(Boolean).join(" · ");
  const fmtMcap = (m) => m >= 1e6 ? `$${(m / 1e6).toFixed(1)}M` : m >= 1e3 ? `$${(m / 1e3).toFixed(0)}k` : `$${Math.round(m)}`;
  const poolBits = [
    feeTvl24h != null ? `fee/TVL ${Number(feeTvl24h).toFixed(2)}%/24h` : null,
    volatility != null ? `vol ${Number(volatility).toFixed(1)}` : null,
    entryMcap > 0 ? `mcap ${fmtMcap(entryMcap)}` : null,
    momentum ? `crowd: ${escapeHTML(momentum)}` : null,
  ].filter(Boolean).join(" · ");
  const links = [
    pool ? `<a href="${meteoraPool(pool)}">pool</a>` : null,
    position ? `<a href="${solscanAcct(position)}">position</a>` : null,
    tx ? `<a href="${solscanTx(tx)}">tx</a>` : null,
  ].filter(Boolean).join(" · ");
  await sendHTML(
    `🚀 <b>Deployed${lazy ? " (Lazy LP)" : ""}</b> ${tagPair(`<code>${escapeHTML(pair)}</code>`, owner)}\n` +
    `• <b>Size:</b> <code>${fmtSolUsd(amountSol)}</code>${entryPriceStr}\n` +
    (rangeBits ? `• <b>Range:</b> <code>${rangeBits}</code>\n` : "") +
    (entryShape ? `• <b>Entry:</b> ${escapeHTML(entryShape)}\n` : "") +
    (poolBits ? `• <b>Pool:</b> <code>${poolBits}</code>\n` : "") +
    (llmTookText(llmTook) ? `• 🤖 ${llmTookText(llmTook)}\n` : "") +
    (links ? `🔗 ${links}` : (position ? `Position: <code>${position.slice(0, 8)}...</code>` : ""))
  );
}

/**
 * Close notification. All money fields are EXPLICIT per currency:
 * `pnlSol`/`deployedSol`/`feesSol` are SOL; `pnlUsd`/`deployedUsd`/`feesUsd`
 * are TRUE USD (never solMode-dependent — the caller resolves units).
 * Missing USD sides are derived from the cached SOL price by fmtSolUsd.
 * `outcome` ("success"|"failure"|"neutral", from lessons.classifyOutcome)
 * drives the emoji so a break-even fee-death shows ⚪, not green.
 * "Received" = deployed + pnl (Meteora's closed pnl already includes fees).
 */
export async function notifyClose({ pair, pnlUsd, pnlSol, pnlPct, deployedUsd, deployedSol, feesUsd, feesSol, holdTime, strategy, reason, pool, tx, outcome, gasSol, peakPnlPct, position = null, llmTook = null, owner = null }) {
  if (isCoveredByLiveMessage("close_position", pair, position)) return;
  const pctSign = (pnlPct ?? 0) >= 0 ? "+" : "";
  const outcomeEmoji = outcome === "success" ? "🟢"
    : outcome === "failure" ? "🔴"
    : outcome === "neutral" ? "⚪"
    : (pnlSol ?? 0) >= 0 ? "🟢" : "🔴"; // fallback: sign-based
  const receivedSol = (deployedSol ?? 0) + (pnlSol ?? 0);
  // Peak-vs-exit only when there was a meaningful peak above the exit — how much of the run we kept.
  const peakStr = peakPnlPct != null && pnlPct != null && peakPnlPct > Math.max(pnlPct + 0.25, 0.5)
    ? ` · peak +${peakPnlPct.toFixed(2)}%`
    : "";
  const links = [
    pool ? `<a href="${meteoraPool(pool)}">pool</a>` : null,
    tx ? `<a href="${solscanTx(tx)}">tx</a>` : null,
  ].filter(Boolean).join(" · ");
  // Plan 18 (2026-12-08): 4–5 lines instead of 6 — the result right under the title, capital and
  // fees on one line, reason last. Gas and the strategy name dropped (they are on the dashboard).
  await sendHTML(
    `🏁 <b>Closed Position</b> · ${tagPair(`<code>${escapeHTML(pair)}</code>`, owner)}\n` +
    `${outcomeEmoji} <b>${fmtSignedSolUsd(pnlSol ?? 0, pnlUsd)}</b> (${pctSign}${(pnlPct ?? 0).toFixed(2)}%) · ⏱️ ${fmtDuration(holdTime)}${peakStr}\n` +
    `• ◎${(deployedSol ?? 0).toFixed(4)} → ◎${receivedSol.toFixed(4)} · fees ${fmtSolUsd(feesSol ?? 0, feesUsd)}\n` +
    `• <i>${escapeHTML(reason || "agent decision")}</i>` +
    (llmTookText(llmTook) ? `\n• 🤖 ${llmTookText(llmTook)}` : "") +
    (links ? `\n🔗 ${links}` : "")
  );
}

/**
 * Swap notification. `valueSol`/`valueUsd` add value context (what the output
 * is worth); `slippageUsd`/`slippagePct` surface exit-swap cost vs the
 * pre-swap market quote when the caller has it (auto-swap after close does).
 * `slippageUsd` >= 0 is a cost (worse than market).
 */
export async function notifySwap({ inputSymbol, outputSymbol, amountIn, amountOut, tx, valueSol, valueUsd, slippageUsd, slippagePct, llmTook = null, owner = null }) {
  if (isSwapCoveredByLiveMessage(inputSymbol)) return;
  const value = valueSol != null || valueUsd != null ? ` · ${fmtSolUsd(valueSol ?? 0, valueUsd)}` : "";
  const slip = slippageUsd != null
    ? `\n• ${slippageUsd >= 0 ? "slippage cost" : "better than market by"} $${Math.abs(slippageUsd).toFixed(2)}${slippagePct != null ? ` (${Math.abs(slippagePct).toFixed(2)}%)` : ""}`
    : "";
  await sendHTML(
    `🔄 <b>Swapped</b> ${tagPair(`<code>${escapeHTML(inputSymbol)} → ${escapeHTML(outputSymbol)}</code>`, owner)}\n` +
    `• ${fmtTokenAmount(amountIn)} ${escapeHTML(inputSymbol)} → ${fmtTokenAmount(amountOut)} ${escapeHTML(outputSymbol)}${value}` +
    slip +
    (llmTookText(llmTook) ? `\n• 🤖 ${llmTookText(llmTook)}` : "") +
    (tx ? `\n🔗 <a href="${solscanTx(tx)}">tx</a>` : "")
  );
}

/**
 * Rebalance notification. Standalone push alert triggered on every successful
 * position rebalance (autonomous trend confirmation, round-trip harvest roll-up,
 * or operator /rebalance).
 * NOTE: Does NOT check hasActiveLiveMessage() so autonomous rebalances during
 * routine management cycles still deliver an instant alert to the operator's phone.
 */
export function formatRebalanceMessage({
  pair,
  pool,
  oldPosition,
  newPosition,
  rebalanceCount = 1,
  strategy,
  binRange,
  amountSol,
  amountX,
  feesClaimedSol,
  cumulativeFeesSol,
  gasSol,
  reason,
  txs,
  llmTook = null, // the wait for the model that decided it (llm-timing.js), on every notice above too
  owner = null,
}) {
  const oldShort = oldPosition ? `<code>${oldPosition.slice(0, 8)}...</code>` : null;
  const newShort = newPosition ? `<code>${newPosition.slice(0, 8)}...</code>` : null;
  const posLine = oldShort && newShort
    ? `Old: ${oldShort} → New: ${newShort}`
    : (newShort ? `New: ${newShort}` : null);

  let rangeBits = null;
  if (binRange) {
    const rangeDesc = (binRange.min != null && binRange.max != null) ? `${binRange.min} → ${binRange.max}` : null;
    const activeDesc = binRange.active != null ? `active: ${binRange.active}` : null;
    const binCount = (binRange.max != null && binRange.min != null) ? (binRange.max - binRange.min + 1) : null;
    const stratDesc = strategy && strategy !== "unknown" ? escapeHTML(strategy) : null;
    rangeBits = [
      rangeDesc ? `Range: ${rangeDesc}` : null,
      activeDesc ? `(${activeDesc})` : null,
      binCount ? `${binCount} bins` : null,
      stratDesc,
    ].filter(Boolean).join(" · ");
  }

  const redeployedParts = [];
  if (amountSol != null) {
    redeployedParts.push(`Redeployed: ${fmtSolUsd(amountSol)}`);
  }
  if (amountX != null && amountX > 0) {
    redeployedParts.push(`${amountX.toLocaleString(undefined, { maximumFractionDigits: 4 })} base tokens`);
  }
  const redeployedLine = redeployedParts.length > 0 ? redeployedParts.join(" · ") : null;

  const feeParts = [];
  if (feesClaimedSol != null) {
    feeParts.push(`Fees harvested: ${fmtSolUsd(feesClaimedSol)}`);
  }
  if (cumulativeFeesSol != null && cumulativeFeesSol > 0) {
    feeParts.push(`Lineage: ${fmtSolUsd(cumulativeFeesSol)}`);
  }
  if (gasSol != null && gasSol > 0) {
    feeParts.push(`⛽ ◎${Number(gasSol).toFixed(5)}`);
  }
  const feeLine = feeParts.length > 0 ? feeParts.join(" · ") : null;

  const txList = Array.isArray(txs) ? txs : (txs ? [txs] : []);
  const txLinks = txList.filter(Boolean).map((tx, idx) => `<a href="${solscanTx(tx)}">tx${txList.length > 1 ? idx + 1 : ""}</a>`);

  const links = [
    pool ? `<a href="${meteoraPool(pool)}">pool</a>` : null,
    newPosition ? `<a href="${solscanAcct(newPosition)}">new pos</a>` : null,
    oldPosition ? `<a href="${solscanAcct(oldPosition)}">old pos</a>` : null,
    ...txLinks,
  ].filter(Boolean).join(" · ");

  const lines = [
    `🔄 <b>Rebalanced</b> ${tagPair(escapeHTML(pair || "Position"), owner)}${rebalanceCount ? ` (Rebalance #${rebalanceCount})` : ""}`,
    posLine,
    rangeBits,
    redeployedLine,
    feeLine,
    reason ? `Reason: ${escapeHTML(reason)}` : null,
    llmTookText(llmTook) ? `🤖 ${llmTookText(llmTook)}` : null,
    links ? `🔗 ${links}` : null,
  ].filter(Boolean);

  return lines.join("\n");
}

export async function notifyRebalance(params) {
  const html = formatRebalanceMessage(params);
  await sendHTML(html);
}

/**
 * OOR alert. `pnlPct`/`valueSol`/`valueUsd` (optional) let the reader judge
 * severity at a glance — a -1% OOR-above drift and a -12% OOR-below break
 * read very differently. Direction emoji: 📉 below (risk) / 📈 above (profit ran).
 */
export async function notifyOutOfRange({ pair, minutesOOR, direction, binDistance, limitMinutes, pool, pnlPct, valueSol, valueUsd, holdMode = false, owner = null }) {
  // Never rendered inside a live message, so it is never covered by one.
  const dirEmoji = direction === "Below" ? "📉" : direction === "Above" ? "📈" : "⚠️";
  const dirStr = direction ? ` (${direction}${binDistance != null ? `, ${binDistance} bins` : ""})` : "";
  const autoClose = holdMode
    ? " · 🛡️ <i>Auto-close disabled (On Hold)</i>"
    : limitMinutes ? ` · Auto-close at <code>${fmtDuration(minutesOOR)}/${fmtDuration(limitMinutes)}</code>` : "";
  const posLine = pnlPct != null || valueSol != null
    ? `\n• <b>Status:</b> ${pnlPct != null ? `PnL <code>${pnlPct >= 0 ? "+" : ""}${Number(pnlPct).toFixed(2)}%</code>` : ""}${pnlPct != null && valueSol != null ? " · " : ""}${valueSol != null ? `Value <code>${fmtSolUsd(valueSol, valueUsd)}</code>` : ""}`
    : "";
  const link = pool ? `\n🔗 <a href="${meteoraPool(pool)}">pool</a>` : "";
  await sendHTML(
    `${dirEmoji} <b>Out of Range Alert</b> · ${tagPair(`<code>${escapeHTML(pair)}</code>`, owner)}${dirStr}\n` +
    `• <b>Duration:</b> <code>${fmtDuration(minutesOOR)}</code>${autoClose}` + posLine + link
  );
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export function fmtPct(value) {
  const n = Number(value);
  return Number.isFinite(n) ? `${n.toFixed(2)}%` : "?";
}

// Human-readable duration from minutes: 47 → "47m", 407 → "6h 47m", 1500 → "1d 1h".
export function fmtDuration(minutes) {
  const m = Math.max(0, Math.round(Number(minutes) || 0));
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60), rm = m % 60;
  if (h < 24) return rm ? `${h}h ${rm}m` : `${h}h`;
  const d = Math.floor(h / 24), rh = h % 24;
  return rh ? `${d}d ${rh}h` : `${d}d`;
}

// Deep-link helpers (Telegram renders inline <a href> links).
export const solscanTx = (tx) => (tx ? `https://solscan.io/tx/${tx}` : null);
export const solscanAcct = (addr) => (addr ? `https://solscan.io/account/${addr}` : null);
export const meteoraPool = meteoraPoolUrl; // dlmm or dlmm-pro

// Helper to balance tags
function balanceTags(html) {
  // Telegram requires strictly nested tags — crossed tags like
  // <b>...<i>...</b>...</i> cause parse errors.
  // This function fixes both unclosed AND crossed tags.
  const tagRegex = /<\/?([a-zA-Z0-9\-]+)(?:\s+[^>]*)?>/g;
  const selfClosing = new Set(["br", "hr", "img"]);
  const tokens = [];
  let lastIndex = 0;
  let match;

  while ((match = tagRegex.exec(html)) !== null) {
    if (match.index > lastIndex) {
      tokens.push({ type: "text", value: html.slice(lastIndex, match.index) });
    }
    const tagName = match[1].toLowerCase();
    if (!selfClosing.has(tagName)) {
      tokens.push({
        type: match[0].startsWith("</") ? "close" : "open",
        tag: tagName,
        value: match[0],
      });
    } else {
      tokens.push({ type: "text", value: match[0] });
    }
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < html.length) {
    tokens.push({ type: "text", value: html.slice(lastIndex) });
  }

  // Rebuild with proper nesting
  const stack = []; // currently open tags
  let result = "";
  for (const token of tokens) {
    if (token.type === "text") {
      result += token.value;
    } else if (token.type === "open") {
      stack.push(token.tag);
      result += `<${token.tag}>`;
    } else {
      // Close tag — find it in the stack
      const idx = stack.lastIndexOf(token.tag);
      if (idx === -1) {
        // Orphan close tag — skip it
        continue;
      }
      // Close any tags opened after this one (crossed tags)
      const toReopen = [];
      while (stack.length > idx + 1) {
        const inner = stack.pop();
        result += `</${inner}>`;
        toReopen.push(inner);
      }
      stack.pop(); // remove the target tag
      result += `</${token.tag}>`;
      // Reopen the crossed tags
      for (const tag of toReopen) {
        stack.push(tag);
        result += `<${tag}>`;
      }
    }
  }
  // Close any remaining unclosed tags
  while (stack.length > 0) {
    result += `</${stack.pop()}>`;
  }
  return result;
}

export function markdownToTelegramHTML(markdown) {
  if (!markdown) return "";

  const placeholderMap = new Map();
  let placeholderCounter = 0;

  // 1. Extract block code blocks (```lang ... ```)
  let processed = markdown.replace(/```(\w*)\s*\r?\n([\s\S]*?)```/g, (match, lang, code) => {
    const key = `HTMLCODEBLOCKPLACEHOLDER${placeholderCounter++}`;
    const escapedCode = escapeHTML(code.trimEnd());
    const langAttr = lang ? ` class="language-${lang}"` : "";
    placeholderMap.set(key, `<pre><code${langAttr}>${escapedCode}</code></pre>`);
    return key;
  });

  // 2. Extract inline code blocks (`code`)
  processed = processed.replace(/`([^`\n]+)`/g, (match, code) => {
    const key = `HTMLINLINECODEPLACEHOLDER${placeholderCounter++}`;
    placeholderMap.set(key, `<code>${escapeHTML(code)}</code>`);
    return key;
  });

  // Now escape the rest of the text
  processed = escapeHTML(processed);

  // 3. Process blockquotes (lines starting with &gt;)
  function formatBlockquoteGroup(lines) {
    if (lines.length === 0) return "";
    const firstLine = lines[0].trim();
    const alertMatch = firstLine.match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]/i);
    if (alertMatch) {
      const type = alertMatch[1].toUpperCase();
      const content = lines.slice(1).join("\n").trim();
      const emojiMap = {
        NOTE: "ℹ️",
        TIP: "💡",
        IMPORTANT: "📢",
        WARNING: "⚠️",
        CAUTION: "🔥"
      };
      const emoji = emojiMap[type] || "ℹ️";
      const isExpandable = content.split("\n").length > 3 || content.length > 200;
      const attr = isExpandable ? " expandable" : "";
      return `<blockquote${attr}><b>${emoji} ${type}</b><br/>${content}</blockquote>`;
    } else {
      const content = lines.join("\n").trim();
      const isExpandable = content.split("\n").length > 4 || content.length > 250;
      const attr = isExpandable ? " expandable" : "";
      return `<blockquote${attr}>${content}</blockquote>`;
    }
  }

  const lines = processed.split("\n");
  const parsedLines = [];
  let inBlockquote = false;
  let blockquoteLines = [];

  for (let line of lines) {
    const match = line.match(/^\s*&gt;\s?(.*)$/);
    if (match) {
      inBlockquote = true;
      blockquoteLines.push(match[1]);
    } else {
      if (inBlockquote) {
        parsedLines.push(formatBlockquoteGroup(blockquoteLines));
        blockquoteLines = [];
        inBlockquote = false;
      }
      parsedLines.push(line);
    }
  }
  if (inBlockquote) {
    parsedLines.push(formatBlockquoteGroup(blockquoteLines));
  }
  processed = parsedLines.join("\n");

  // 4. Process list items (starts of lines)
  processed = processed.replace(/^\s*[-*+]\s+(.+)/gm, "• $1");

  // 5. Process links: [text](url)
  processed = processed.replace(/\[([^\]]+)\]\(((?:https?:\/\/|tg:\/\/)[^\s)]+)\)/g, (match, text, url) => {
    return `<a href="${url}">${text}</a>`;
  });

  // 6. Bold: **text** or __text__
  processed = processed.replace(/\*\*(.+?)\*\*/g, "<b>$1</b>");
  processed = processed.replace(/__(.+?)__/g, "<b>$1</b>");

  // 7. Italic: *text* or _text_
  // Avoid matching across lines or bold markers; require word boundaries for
  // underscore to prevent identifiers like fee_tvl becoming italic.
  processed = processed.replace(/(?<!\*)\*(?!\*)([^*\n]+?)\*(?!\*)/g, "<i>$1</i>");
  processed = processed.replace(/(?<![a-zA-Z0-9])_([^_\n]+?)_(?![a-zA-Z0-9])/g, "<i>$1</i>");

  // 8. Strikethrough: ~~text~~
  processed = processed.replace(/~~([\s\S]+?)~~/g, "<s>$1</s>");

  // 9. Spoilers: ||text||
  processed = processed.replace(/\|\|([\s\S]+?)\|\|/g, "<tg-spoiler>$1</tg-spoiler>");

  // 10. Headers: # Heading -> bold
  processed = processed.replace(/^#{1,6}\s+(.+)/gm, "<b>$1</b>");

  // 11. Restore the code blocks
  for (const [key, value] of placeholderMap.entries()) {
    processed = processed.replace(key, value);
  }

  // 12. Process checklist checkboxes
  processed = processed.replace(/\[x\]/ig, "✅");
  processed = processed.replace(/\[ \]/g, "⬜");
  processed = processed.replace(/\[\/\]/g, "🔄");

  // Balance HTML tags to prevent parsing errors
  processed = balanceTags(processed);

  return processed;
}
