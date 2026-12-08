#!/usr/bin/env node
/**
 * Send ONE plain-text Telegram message from the experiment loop (promotion, revert, escalation,
 * daily verdict summary). Text comes from stdin; the bot token and chat id are read from .env here
 * and never printed. Run on the VM as angga:
 *
 *   echo "text" | node scripts/experiments/notify.js
 *   node scripts/experiments/telegram-summary.js --status <grader json> | node scripts/experiments/notify.js --html
 *
 * --html (2026-12-08, plan 18): stdin is Telegram HTML (the formatter's output, which carries its
 * own "🧪 Experiments" header); it goes through sanitizeTelegramHTML / truncateTelegramHTML and is
 * sent with parse_mode HTML. If Telegram still refuses it, it is resent once as plain text.
 * Without --html: plain text with the "🧪 Experiments" prefix, as before.
 *
 * Same pattern as scripts/db_backup.js: a standalone ping that records the message id so the
 * agent's rolling status bubble knows a message was interleaved. Exit 0 sent, 1 not sent.
 */
import path from "path";
import { fileURLToPath } from "url";
import dotenv from "dotenv";
import { recordOutboundMessage } from "../../telegram-marker.js";

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
dotenv.config({ path: path.join(repoRoot, ".env") });

const html = process.argv.includes("--html");
let text = "";
for await (const chunk of process.stdin) text += chunk;
text = text.trim();
if (!text) {
  console.error("notify.js: empty message");
  process.exit(1);
}
const token = process.env.TELEGRAM_BOT_TOKEN;
const chatId = process.env.TELEGRAM_CHAT_ID;
if (!token || !chatId) {
  console.error("notify.js: Telegram is not configured");
  process.exit(1);
}
async function send(body) {
  const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, ...body }),
  });
  return { res, json: await res.json().catch(() => null) };
}
try {
  let out;
  if (html) {
    const { sanitizeTelegramHTML, truncateTelegramHTML } = await import("../../telegram.js");
    const safe = truncateTelegramHTML(sanitizeTelegramHTML(text));
    out = await send({ text: safe, parse_mode: "HTML", disable_web_page_preview: true });
    if (!out.json?.ok && out.res.status === 400) {
      const plain = safe.replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");
      out = await send({ text: plain.slice(0, 4000) });
    }
  } else {
    out = await send({ text: `🧪 Experiments\n${text}`.slice(0, 4000) });
  }
  const { res, json } = out;
  if (!json?.ok) {
    console.error(`notify.js: Telegram refused the message (${res.status})`);
    process.exit(1);
  }
  recordOutboundMessage(json.result?.message_id ?? `experiments-${Date.now()}`);
  console.log("sent");
} catch (e) {
  console.error(`notify.js: ${e.message}`);
  process.exit(1);
}
