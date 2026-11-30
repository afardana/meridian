import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import {
  parseHeartbeat,
  readHeartbeat,
  unreadableChecksLimit,
  createHeartbeatMonitor,
  createRestarter,
  tuneConnectAttemptTimeout,
  describeRequestError,
  TELEGRAM_CONNECT_ATTEMPT_TIMEOUT_MS,
} from "../scripts/watchdog-core.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, "..");

const STALE = 300_000;
const INTERVAL = 60_000;
const DEDUP = 30 * 60_000;
const LOCKOUT = 30 * 60_000;

const FRESH = (now) => ({ status: "ok", hb: { timestamp: now - 5_000, heap_mb: 100, cycle: "pnl_poll" } });
const OLD = (now) => ({ status: "ok", hb: { timestamp: now - 400_000 } });
const UNREADABLE = { status: "unreadable", reason: "empty file", retried: true };
const MISSING = { status: "missing", code: "ENOENT" };

function clock(start = 1_800_000_000_000) {
  let t = start;
  return { now: () => t, advance: (ms) => { t += ms; } };
}

// The watchdog's own wiring: monitor decision → restarter (as in scripts/watchdog.js check()).
function harness({ restartThrows = null } = {}) {
  const c = clock();
  const logs = [];
  const alerts = [];
  let restarts = 0;
  const monitor = createHeartbeatMonitor({ staleMs: STALE, intervalMs: INTERVAL, now: c.now });
  const restarter = createRestarter({
    staleMs: STALE, dedupMs: DEDUP, lockoutMs: LOCKOUT, now: c.now,
    runRestart: () => { restarts++; if (restartThrows) throw restartThrows; },
    notify: (m) => alerts.push(m),
    log: (m) => logs.push(m),
  });
  function step(reading) {
    const r = typeof reading === "function" ? reading(c.now()) : reading;
    const d = monitor.observe(r);
    let outcome = null;
    if (d.action === "stale") {
      outcome = restarter.restart(d.unreadable ? `unreadable for ${d.count} checks` : `stale (${Math.round(d.ageMs / 1000)}s)`);
    }
    c.advance(INTERVAL);
    return { ...d, outcome };
  }
  return { c, logs, alerts, step, monitor, restarter, get restarts() { return restarts; } };
}

test("limit derives from the stale threshold and the interval", () => {
  assert.equal(unreadableChecksLimit(300_000, 60_000), 5);
  assert.equal(unreadableChecksLimit(310_000, 60_000), 6);
  assert.equal(unreadableChecksLimit(30_000, 60_000), 1);
  assert.equal(unreadableChecksLimit(NaN, 60_000), 1);
});

test("parseHeartbeat: empty, partial, non-object and missing timestamp are unreadable", () => {
  assert.deepEqual(parseHeartbeat(""), { ok: false, reason: "empty file" });
  assert.deepEqual(parseHeartbeat("  \n"), { ok: false, reason: "empty file" });
  assert.deepEqual(parseHeartbeat('{"timestamp":17'), { ok: false, reason: "invalid JSON" });
  assert.deepEqual(parseHeartbeat("null"), { ok: false, reason: "no numeric timestamp" });
  assert.deepEqual(parseHeartbeat("42"), { ok: false, reason: "no numeric timestamp" });
  assert.deepEqual(parseHeartbeat('{"cycle":"x"}'), { ok: false, reason: "no numeric timestamp" });
  assert.deepEqual(parseHeartbeat('{"timestamp":"1700000000000"}'), { ok: false, reason: "no numeric timestamp" });
  const ok = parseHeartbeat('{"timestamp":1700000000000,"cycle":"management"}');
  assert.equal(ok.ok, true);
  assert.equal(ok.hb.cycle, "management");
});

test("readHeartbeat re-reads an unreadable file once after the delay", async () => {
  const reads = ["", '{"timestamp":123}'];
  const sleeps = [];
  const r = await readHeartbeat("/x", { readFile: () => reads.shift(), sleep: async (ms) => { sleeps.push(ms); }, retryDelayMs: 300 });
  assert.equal(r.status, "ok");
  assert.equal(r.retried, true);
  assert.equal(r.hb.timestamp, 123);
  assert.deepEqual(sleeps, [300]);

  const r2 = await readHeartbeat("/x", { readFile: () => '{"timestamp":', sleep: async () => {} });
  assert.deepEqual(r2, { status: "unreadable", reason: "invalid JSON", retried: true });

  let n = 0;
  const r3 = await readHeartbeat("/x", { readFile: () => { if (n++ === 0) return ""; const e = new Error("x"); e.code = "ENOENT"; throw e; }, sleep: async () => {} });
  assert.equal(r3.status, "unreadable");
  assert.match(r3.reason, /missing on re-read/);

  let calls = 0;
  const r4 = await readHeartbeat("/x", { readFile: () => { calls++; return '{"timestamp":5}'; }, sleep: async () => { throw new Error("no sleep expected"); } });
  assert.equal(r4.status, "ok");
  assert.equal(r4.retried, false);
  assert.equal(calls, 1);

  const r5 = await readHeartbeat("/x", { readFile: () => { const e = new Error("x"); e.code = "ENOENT"; throw e; }, sleep: async () => { throw new Error("no sleep expected"); } });
  assert.deepEqual(r5, { status: "missing", code: "ENOENT", retried: false });
});

test("readHeartbeat on a real file", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wd-core-"));
  const f = path.join(dir, ".heartbeat");
  assert.equal((await readHeartbeat(f, { sleep: async () => {} })).status, "missing");
  fs.writeFileSync(f, "");
  assert.equal((await readHeartbeat(f, { sleep: async () => {} })).status, "unreadable");
  fs.writeFileSync(f, JSON.stringify({ timestamp: Date.now(), cycle: "pnl_poll" }));
  assert.equal((await readHeartbeat(f, { sleep: async () => {} })).status, "ok");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("one unreadable check does not restart; a fresh one resets the counter", () => {
  const h = harness();
  assert.equal(h.step(FRESH).action, "fresh");
  const d = h.step(UNREADABLE);
  assert.equal(d.action, "unreadable");
  assert.equal(d.count, 1);
  assert.equal(d.limit, 5);
  for (let i = 2; i <= 4; i++) assert.equal(h.step(UNREADABLE).count, i);
  assert.equal(h.step(FRESH).action, "fresh");
  assert.equal(h.monitor.consecutiveUnreadable, 0);
  for (let i = 1; i <= 4; i++) assert.equal(h.step(UNREADABLE).action, "unreadable");
  assert.equal(h.restarts, 0);
  assert.equal(h.alerts.length, 0);
});

test("five consecutive unreadable checks restart with the 'unreadable for N checks' reason", () => {
  const h = harness();
  for (let i = 1; i <= 4; i++) assert.equal(h.step(UNREADABLE).action, "unreadable");
  const d = h.step(UNREADABLE);
  assert.equal(d.action, "stale");
  assert.equal(d.unreadable, true);
  assert.equal(d.count, 5);
  assert.equal(d.outcome, "restarted");
  assert.equal(h.restarts, 1);
  assert.ok(h.logs.includes("Heartbeat unreadable for 5 checks. Restarting meridian..."));
  assert.equal(h.alerts[0], "🐕 <b>Watchdog Alert</b>\nMeridian heartbeat unreadable for 5 checks. Restarted PM2 process successfully.");
  // Still unreadable on the next checks: post-restart grace holds for STALE_THRESHOLD_MS.
  for (let i = 0; i < 4; i++) assert.equal(h.step(UNREADABLE).outcome, "grace");
  assert.equal(h.restarts, 1);
});

test("an old readable heartbeat restarts at once, as before; it also resets the unreadable counter", () => {
  const h = harness();
  h.step(UNREADABLE);
  h.step(UNREADABLE);
  const d = h.step(OLD);
  assert.equal(d.action, "stale");
  assert.equal(d.unreadable, undefined);
  assert.equal(d.outcome, "restarted");
  assert.ok(h.logs.includes("Heartbeat stale (400s). Restarting meridian..."));
  assert.equal(h.alerts[0], "🐕 <b>Watchdog Alert</b>\nMeridian heartbeat stale (400s). Restarted PM2 process successfully.");
  assert.equal(h.monitor.consecutiveUnreadable, 0);
});

test("a missing file never restarts; warns after 10+ and resets; breaks an unreadable streak", () => {
  const h = harness();
  for (let i = 1; i <= 4; i++) h.step(UNREADABLE);
  const m = h.step(MISSING);
  assert.equal(m.action, "missing");
  assert.equal(m.count, 1);
  assert.equal(h.monitor.consecutiveUnreadable, 0);
  for (let i = 2; i <= 10; i++) {
    const d = h.step(MISSING);
    assert.equal(d.count, i);
    assert.equal(d.warn, false);
  }
  const w = h.step(MISSING);
  assert.equal(w.count, 11);
  assert.equal(w.warn, true);
  assert.equal(h.monitor.consecutiveMissing, 0);
  assert.equal(h.step(MISSING).count, 1);
  assert.equal(h.restarts, 0);
  // An unreadable (but present) file resets the missing counter, as a read did before.
  h.step(UNREADABLE);
  assert.equal(h.monitor.consecutiveMissing, 0);
});

test("restart-loop lock: 3 restarts in 30 min lock out, alert once; lock expires after 30 min", () => {
  const c = clock();
  const alerts = [];
  const logs = [];
  let restarts = 0;
  const r = createRestarter({
    staleMs: STALE, dedupMs: DEDUP, lockoutMs: LOCKOUT, now: c.now,
    runRestart: () => { restarts++; }, notify: (m) => alerts.push(m), log: (m) => logs.push(m),
  });
  assert.equal(r.restart("stale (400s)"), "restarted");
  c.advance(STALE - 1);
  assert.equal(r.restart("stale (400s)"), "grace");
  c.advance(1);
  assert.equal(r.restart("stale (400s)"), "restarted");
  c.advance(STALE);
  assert.equal(r.restart("unreadable for 5 checks"), "restarted");
  c.advance(STALE);
  assert.equal(r.restart("stale (400s)"), "lock_now");
  assert.equal(restarts, 3);
  assert.equal(alerts.filter((a) => a.includes("CRITICAL")).length, 1);
  c.advance(INTERVAL);
  assert.equal(r.restart("stale (400s)"), "locked");
  assert.equal(alerts.filter((a) => a.includes("CRITICAL")).length, 1);
  c.advance(LOCKOUT);
  assert.equal(r.restart("stale (400s)"), "restarted");
  assert.ok(logs.includes("Restart-loop lock expired after 30min — auto-restart re-armed."));
  assert.equal(restarts, 4);
});

test("a pm2 timeout counts as a restart and starts the grace; any other failure does not", () => {
  const t = Object.assign(new Error("spawnSync /bin/sh ETIMEDOUT"), { code: "ETIMEDOUT" });
  const h = harness({ restartThrows: t });
  for (let i = 0; i < 4; i++) h.step(UNREADABLE);
  assert.equal(h.step(UNREADABLE).outcome, "timeout");
  assert.equal(h.restarter.restartCount, 1);
  assert.equal(h.step(UNREADABLE).outcome, "grace");

  const f = Object.assign(new Error("boom"), { stderr: Buffer.from("[PM2] process not found") });
  const h2 = harness({ restartThrows: f });
  assert.equal(h2.step(OLD).outcome, "failed");
  assert.equal(h2.restarter.restartCount, 0);
  assert.ok(h2.logs.includes("pm2 restart failed: [PM2] process not found"));
  assert.equal(h2.step(OLD).outcome, "failed"); // no grace after a failed restart
});

test("tuneConnectAttemptTimeout only raises the limit", () => {
  const set = [];
  assert.equal(tuneConnectAttemptTimeout({ setter: (v) => set.push(v), getter: () => 250 }), TELEGRAM_CONNECT_ATTEMPT_TIMEOUT_MS);
  assert.deepEqual(set, [3000]);
  assert.equal(tuneConnectAttemptTimeout({ setter: (v) => set.push(v), getter: () => 5000 }), 5000);
  assert.deepEqual(set, [3000]);
  assert.equal(tuneConnectAttemptTimeout({ setter: null }), null);
});

test("describeRequestError names the codes of an empty-message AggregateError and never the token", () => {
  const a = (code) => Object.assign(new Error(`connect ${code}`), { code });
  const agg = new AggregateError([a("ETIMEDOUT"), a("ENETUNREACH")], "");
  agg.code = "ETIMEDOUT";
  assert.equal(describeRequestError(agg), "AggregateError [ETIMEDOUT|ENETUNREACH]");
  const plain = Object.assign(new Error("connect ECONNREFUSED 149.154.167.220:443"), { code: "ECONNREFUSED" });
  assert.equal(describeRequestError(plain), "connect ECONNREFUSED 149.154.167.220:443 [ECONNREFUSED]");
  const token = "123456:fake-test-token";
  const leaky = new Error(`request to /bot${token}/sendMessage failed`);
  const out = describeRequestError(leaky, { redact: [token] });
  assert.ok(!out.includes(token));
  assert.match(out, /<redacted>/);
  assert.equal(describeRequestError(new Error("socket hang up")), "socket hang up");
});

test("scripts/watchdog.js wires the core and keeps the restart command", () => {
  const src = fs.readFileSync(path.join(REPO, "scripts/watchdog.js"), "utf8");
  assert.match(src, /from '\.\/watchdog-core\.js'/);
  assert.ok(!/import .* from '\.\.\//.test(src), "no imports from the bot");
  assert.ok(src.includes("execSync('pm2 restart meridian', { timeout: 120_000, stdio: 'pipe' })"));
  assert.ok(!/execSync\([^)]*--update-env/.test(src), "no --update-env on the restart");
  assert.ok(src.includes("tuneConnectAttemptTimeout()"));
  assert.ok(src.includes("describeRequestError(e, { redact: [BOT_TOKEN] })"));
  assert.ok(!src.includes("parse error — treating as stale"));
  const core = fs.readFileSync(path.join(REPO, "scripts/watchdog-core.js"), "utf8");
  assert.ok(!/from ["']\.\.\//.test(core), "core imports nothing from the bot");
});

test("index.js writes the heartbeat atomically (temp file + rename in the same directory)", () => {
  const src = fs.readFileSync(path.join(REPO, "index.js"), "utf8");
  assert.ok(src.includes('const HEARTBEAT_FILE = repoPath(".heartbeat");'));
  assert.ok(src.includes('const HEARTBEAT_TMP_FILE = repoPath(".heartbeat.tmp");'));
  const start = src.indexOf("function writeHeartbeat(");
  const body = src.slice(start, src.indexOf("\n}\n", start));
  assert.ok(body.includes("fs.writeFileSync(HEARTBEAT_TMP_FILE, data);"));
  assert.ok(body.includes("fs.renameSync(HEARTBEAT_TMP_FILE, HEARTBEAT_FILE);"));
  assert.ok(body.indexOf("writeFileSync(HEARTBEAT_TMP_FILE") < body.indexOf("renameSync("));
  assert.ok(body.includes("try {") && body.includes("} catch"), "still never throws into the bot");
  assert.ok(!src.includes("writeFileSync(HEARTBEAT_FILE"), "no direct truncating write left");
  const gi = fs.readFileSync(path.join(REPO, ".gitignore"), "utf8").split("\n");
  assert.ok(gi.includes(".heartbeat") && gi.includes(".heartbeat.tmp"));
});

test("temp-write + rename never exposes an empty heartbeat to a concurrent reader", async () => {
  const { Worker } = await import("node:worker_threads");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wd-atomic-"));
  const file = path.join(dir, ".heartbeat");
  const tmp = path.join(dir, ".heartbeat.tmp");
  const writeOnce = (i) => {
    fs.writeFileSync(tmp, JSON.stringify({ timestamp: Date.now(), cycle: "pnl_poll", pid: i, heap_mb: 123, event_loop_lag_ms: 1.5 }));
    fs.renameSync(tmp, file);
  };
  writeOnce(0);
  // Writer in another thread, same pattern as index.js writeHeartbeat(), for ~400 ms.
  const worker = new Worker(`
    const fs = require("fs");
    const { workerData } = require("worker_threads");
    const end = Date.now() + 400;
    let i = 1;
    while (Date.now() < end) {
      fs.writeFileSync(workerData.tmp, JSON.stringify({ timestamp: Date.now(), cycle: "pnl_poll", pid: i++, heap_mb: 123, event_loop_lag_ms: 1.5 }));
      fs.renameSync(workerData.tmp, workerData.file);
    }
  `, { eval: true, workerData: { file, tmp } });
  const done = new Promise((resolve, reject) => { worker.on("exit", resolve); worker.on("error", reject); });
  let reads = 0;
  let bad = 0;
  let finished = false;
  done.then(() => { finished = true; });
  while (!finished) {
    for (let k = 0; k < 200; k++) {
      if (!parseHeartbeat(fs.readFileSync(file, "utf8")).ok) bad++;
      reads++;
    }
    await new Promise((r) => setImmediate(r));
  }
  await done;
  fs.rmSync(dir, { recursive: true, force: true });
  assert.ok(reads > 100, `reads ${reads}`);
  assert.equal(bad, 0, `${bad} of ${reads} reads saw an unusable heartbeat`);
});
