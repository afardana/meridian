#!/usr/bin/env node
// Meridian PM2 Heartbeat Watchdog
// Fully standalone — no imports from the parent project (only its sibling
// scripts/watchdog-env.js and scripts/watchdog-core.js). Node.js built-ins only.

import fs from 'fs';
import path from 'path';
import https from 'https';
import { execSync } from 'child_process';
import { fileURLToPath } from 'url';
import { resolveTelegramConfig, describeTelegramConfig } from './watchdog-env.js';
import {
  readHeartbeat,
  createHeartbeatMonitor,
  createRestarter,
  tuneConnectAttemptTimeout,
  describeRequestError,
} from './watchdog-core.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// --- Configuration (env vars with defaults) ---
// Telegram: TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID from the bot's .env (only those two
// lines are read), else the inherited environment. Kept in these constants only —
// never written to process.env, so `pm2 restart` below does not see them.
const TELEGRAM = resolveTelegramConfig();
const BOT_TOKEN = TELEGRAM.botToken;
const CHAT_ID = TELEGRAM.chatId;
const HEARTBEAT_FILE = process.env.HEARTBEAT_FILE || path.resolve(__dirname, '../.heartbeat');
const STALE_THRESHOLD_MS = Number(process.env.STALE_THRESHOLD_MS) || 300_000;   // 5 min
const CHECK_INTERVAL_MS = Number(process.env.CHECK_INTERVAL_MS) || 60_000;      // 60s
const HEAP_WARN_MB = Number(process.env.HEAP_WARN_MB) || 1500;
const LOOP_LAG_WARN_MS = Number(process.env.LOOP_LAG_WARN_MS) || 500;

// --- State ---
// Missing / unreadable counters: createHeartbeatMonitor. Restart timestamps, the post-restart
// grace (D2: a just-restarted bot gets STALE_THRESHOLD_MS to write its first heartbeat) and the
// restart-loop lock: createRestarter (both in watchdog-core.js).
let lastAliveLogAt = Date.now();       // last liveness line
let lastHeapWarnAt = 0;
let lastLagWarnAt = 0;
const DEDUP_MS = 30 * 60_000;         // 30 min dedup window
const LOCKOUT_MS = Number(process.env.RESTART_LOCKOUT_MS) || 30 * 60_000; // re-arm after 30 min
const ALIVE_LOG_MS = Number(process.env.ALIVE_LOG_MS) || 60 * 60_000;     // hourly liveness line

// --- Telegram alert (HTTPS POST, fire-and-forget) ---
function sendTelegram(text) {
  if (!BOT_TOKEN || !CHAT_ID) return;
  const payload = JSON.stringify({ chat_id: CHAT_ID, text, parse_mode: 'HTML' });
  const req = https.request({
    hostname: 'api.telegram.org',
    path: `/bot${BOT_TOKEN}/sendMessage`,
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
  }, () => {});
  // Never log the URL or path: the path carries the bot token.
  req.on('error', (e) => log(`Telegram send failed: ${describeRequestError(e, { redact: [BOT_TOKEN] })}`));
  req.end(payload);
  // Touch the shared marker (sentinel) so the agent's rolling status bubble knows
  // a message was interleaved and starts a fresh one. Standalone — no imports.
  try {
    const dataDir = process.env.MERIDIAN_DATA_DIR ? path.resolve(process.env.MERIDIAN_DATA_DIR) : path.resolve(__dirname, '..');
    const markerPath = path.join(dataDir, '.telegram-marker.json');
    const tmp = `${markerPath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ id: `watchdog-${Date.now()}`, ts: Date.now() }));
    fs.renameSync(tmp, markerPath);
  } catch { /* best-effort */ }
}

function log(msg) {
  console.log(`[${new Date().toISOString()}] [watchdog] ${msg}`);
}

// --- Main check loop ---
const monitor = createHeartbeatMonitor({ staleMs: STALE_THRESHOLD_MS, intervalMs: CHECK_INTERVAL_MS });
const restarter = createRestarter({
  staleMs: STALE_THRESHOLD_MS,
  dedupMs: DEDUP_MS,
  lockoutMs: LOCKOUT_MS,
  // No --update-env: from a PM2-managed process it copies THIS app's PM2 env onto
  // meridian (the 2026-10-02 hourly-restart root cause, see CLAUDE.md Known Issues).
  // 120 s: above meridian's kill_timeout (90 s, D2), so a shutdown that waits for an operation in
  // flight is not reported as a failed restart.
  runRestart: () => execSync('pm2 restart meridian', { timeout: 120_000, stdio: 'pipe' }),
  notify: sendTelegram,
  log,
});

async function check() {
  // 1. Read heartbeat file (an unreadable one is re-read once after a short pause)
  const reading = await readHeartbeat(HEARTBEAT_FILE);
  const d = monitor.observe(reading);

  if (d.action === 'missing') {
    log(`Heartbeat file missing (${d.count} consecutive)`);
    if (d.warn) {
      sendTelegram('⚠️ <b>Watchdog Warning</b>\nHeartbeat file missing for 10+ consecutive checks. Bot may not be writing heartbeats.');
    }
    return;
  }

  // 2. Unreadable (empty, partial JSON, no numeric timestamp): restart only once it stays so
  //    for as many checks as the stale threshold spans.
  if (d.action === 'unreadable') {
    log(`Heartbeat file unreadable (${d.reason}) after a re-read — ${d.count}/${d.limit} consecutive checks, not restarting yet`);
    return;
  }
  if (d.action === 'stale' && d.unreadable) {
    log(`Heartbeat file unreadable (${d.reason}) for ${d.count} consecutive checks — treating as stale`);
    restarter.restart(`unreadable for ${d.count} checks`);
    return;
  }

  // 3. Check staleness
  const ageMs = d.ageMs;
  if (d.action === 'stale') {
    restarter.restart(`stale (${Math.round(ageMs / 1000)}s)`);
    return;
  }
  const hb = d.hb;

  // 3b. Periodic liveness line — proves the watchdog is actually running.
  if (Date.now() - lastAliveLogAt > ALIVE_LOG_MS) {
    lastAliveLogAt = Date.now();
    log(`alive | heartbeat age ${Math.round(ageMs / 1000)}s | heap ${hb.heap_mb}MB | cycle ${hb.cycle}`);
  }

  // 4. Heap warning (deduped)
  if (hb.heap_mb > HEAP_WARN_MB && Date.now() - lastHeapWarnAt > DEDUP_MS) {
    lastHeapWarnAt = Date.now();
    const msg = `⚠️ <b>Watchdog Warning</b>\nMeridian heap usage: ${hb.heap_mb}MB (threshold: ${HEAP_WARN_MB}MB)`;
    log(msg.replace(/<[^>]+>/g, ''));
    sendTelegram(msg);
  }

  // 5. Event loop lag warning (deduped)
  if (hb.event_loop_lag_ms > LOOP_LAG_WARN_MS && Date.now() - lastLagWarnAt > DEDUP_MS) {
    lastLagWarnAt = Date.now();
    const msg = `⚠️ <b>Watchdog Warning</b>\nMeridian event loop lag: ${hb.event_loop_lag_ms}ms (threshold: ${LOOP_LAG_WARN_MS}ms)`;
    log(msg.replace(/<[^>]+>/g, ''));
    sendTelegram(msg);
  }
}

// --- Startup ---
log(`Watchdog started | heartbeat=${HEARTBEAT_FILE} stale=${STALE_THRESHOLD_MS}ms interval=${CHECK_INTERVAL_MS}ms`);
for (const m of TELEGRAM.messages) log(m);
log(describeTelegramConfig(TELEGRAM));
// Dual-stack connects: 250 ms per address by default; the VM has no IPv6 route (see watchdog-core.js).
tuneConnectAttemptTimeout();
setInterval(() => {
  check().catch((e) => log(`check failed: ${e?.message || e}`));
}, CHECK_INTERVAL_MS);
