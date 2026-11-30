#!/usr/bin/env node
// Meridian PM2 Heartbeat Watchdog
// Fully standalone — no imports from the parent project (only its sibling
// scripts/watchdog-env.js). Node.js built-ins only.

import fs from 'fs';
import path from 'path';
import https from 'https';
import { execSync } from 'child_process';
import { fileURLToPath } from 'url';
import { resolveTelegramConfig, describeTelegramConfig } from './watchdog-env.js';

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
let consecutiveMissing = 0;
const restartTimestamps = [];          // tracks restart times for loop detection
let lastRestartAt = 0; // D2: a just-restarted bot gets STALE_THRESHOLD_MS to write its first heartbeat
let restartLoopLocked = false;         // true = stop auto-restarting
let restartLoopLockedAt = 0;           // when the lock was taken (for expiry)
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
  req.on('error', (e) => log(`Telegram send failed: ${e.message}`));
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
function check() {
  // 1. Read heartbeat file
  let raw;
  try {
    raw = fs.readFileSync(HEARTBEAT_FILE, 'utf8');
    consecutiveMissing = 0;
  } catch {
    consecutiveMissing++;
    log(`Heartbeat file missing (${consecutiveMissing} consecutive)`);
    if (consecutiveMissing > 10) {
      sendTelegram('⚠️ <b>Watchdog Warning</b>\nHeartbeat file missing for 10+ consecutive checks. Bot may not be writing heartbeats.');
      consecutiveMissing = 0; // reset so we don't spam
    }
    return;
  }

  // 2. Parse JSON
  let hb;
  try {
    hb = JSON.parse(raw);
  } catch {
    log('Heartbeat file parse error — treating as stale');
    handleStale(STALE_THRESHOLD_MS);
    return;
  }

  // 3. Check staleness
  const ageMs = Date.now() - hb.timestamp;
  if (ageMs > STALE_THRESHOLD_MS) {
    handleStale(ageMs);
    return;
  }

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

function handleStale(ageMs) {
  const ageSec = Math.round(ageMs / 1000);
  const now = Date.now();

  // D2: a restart can take up to kill_timeout (90 s); the new process has not written a heartbeat
  // yet, so the old, stale file must not trigger a second restart while it boots.
  if (lastRestartAt && now - lastRestartAt < STALE_THRESHOLD_MS) return;

  // Prune restart timestamps older than 30 min
  while (restartTimestamps.length && now - restartTimestamps[0] > DEDUP_MS) restartTimestamps.shift();

  // Expire a previous lock so auto-restart re-arms instead of staying dead forever.
  if (restartLoopLocked && now - restartLoopLockedAt > LOCKOUT_MS) {
    restartLoopLocked = false;
    restartLoopLockedAt = 0;
    restartTimestamps.length = 0;
    log(`Restart-loop lock expired after ${Math.round(LOCKOUT_MS / 60000)}min — auto-restart re-armed.`);
  }

  // Restart-loop protection: 3+ restarts in 30 min → lock out
  if (restartTimestamps.length >= 3 || restartLoopLocked) {
    if (!restartLoopLocked) {
      restartLoopLocked = true;
      restartLoopLockedAt = now;
      const msg = '🚨 <b>Watchdog CRITICAL</b>\nMeridian restarted 3+ times in 30 min. Stopping auto-restart. Manual intervention required.';
      log(msg.replace(/<[^>]+>/g, ''));
      sendTelegram(msg);
    }
    return;
  }

  // Restart PM2 process
  log(`Heartbeat stale (${ageSec}s). Restarting meridian...`);
  try {
    // No --update-env: from a PM2-managed process it copies THIS app's PM2 env onto
    // meridian (the 2026-10-02 hourly-restart root cause, see CLAUDE.md Known Issues).
    // 120 s: above meridian's kill_timeout (90 s, D2), so a shutdown that waits for an operation in
    // flight is not reported as a failed restart.
    execSync('pm2 restart meridian', { timeout: 120_000, stdio: 'pipe' });
    restartTimestamps.push(now);
    lastRestartAt = Date.now();
    sendTelegram(`🐕 <b>Watchdog Alert</b>\nMeridian heartbeat stale (${ageSec}s). Restarted PM2 process successfully.`);
  } catch (e) {
    if (e.code === 'ETIMEDOUT' || e.signal === 'SIGTERM') {
      // pm2 did not answer in time; PM2 itself most likely still completes the restart. Count it,
      // so the 3-in-30-min lock is not undercounted, and say what is known.
      restartTimestamps.push(now);
      lastRestartAt = Date.now();
      log('pm2 restart did not answer within 120 s (restart requested)');
      sendTelegram(`🐕 <b>Watchdog Alert</b>\nMeridian heartbeat stale (${ageSec}s). Restart requested; pm2 did not answer within 120 s — check <code>pm2 list</code>.`);
      return;
    }
    const stderr = e.stderr ? e.stderr.toString().trim() : '';
    const errorDetail = stderr || e.message;
    log(`pm2 restart failed: ${errorDetail}`);
    sendTelegram(`❌ <b>Watchdog Error</b>\nFailed to restart Meridian:\n<code>${errorDetail}</code>`);
  }
}

// --- Startup ---
log(`Watchdog started | heartbeat=${HEARTBEAT_FILE} stale=${STALE_THRESHOLD_MS}ms interval=${CHECK_INTERVAL_MS}ms`);
for (const m of TELEGRAM.messages) log(m);
log(describeTelegramConfig(TELEGRAM));
setInterval(check, CHECK_INTERVAL_MS);
