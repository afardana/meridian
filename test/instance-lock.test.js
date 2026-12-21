process.env.OPENAI_API_KEY = "mock-key";
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";

// Single-instance lock for the daemon (2026-12-21, instance-lock.js). Every doubt starts.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  instanceLockMode, readInstanceLock, probeInstanceHolder, decideInstanceLock, writeInstanceLock,
  releaseInstanceLock, acquireInstanceLock, instanceLockNoticeDue, instanceLockLogLine, instanceLockTelegramText,
  INSTANCE_LOCK_BASENAME, INSTANCE_LOCK_WAIT_MS,
} from "../instance-lock.js";

const SCRIPT = "/opt/meridian/index.js";
const SELF = 5000;
const OTHER = 4000;
const okLock = (pid = OTHER, script = SCRIPT) => ({ status: "ok", pid, started_at: "2026-12-21T01:00:00.000Z", script });
const tmpdir = () => fs.mkdtempSync(path.join(os.tmpdir(), "meridian-lock-"));

test("mode: off | warn | enforce; absent and unknown → warn; case-sensitive", () => {
  assert.equal(instanceLockMode(undefined), "warn");
  assert.equal(instanceLockMode(null), "warn");
  assert.equal(instanceLockMode("off"), "off");
  assert.equal(instanceLockMode("warn"), "warn");
  assert.equal(instanceLockMode("enforce"), "enforce");
  for (const v of ["ENFORCE", " enforce", "shadow", "on", true, 1, {}]) assert.equal(instanceLockMode(v), "warn", String(v));
});

test("decision: a conflict needs a live, verified, foreign Meridian daemon — every doubt starts", () => {
  const d = (over) => decideInstanceLock({ mode: "enforce", lock: okLock(), selfPid: SELF, selfScript: SCRIPT, holder: { alive: true, verified: true, how: "cmdline" }, ...over });
  // the conflict
  assert.deepEqual(d({}), { action: "wait", take: false, why: `pid ${OTHER} is a running Meridian daemon` });
  assert.deepEqual(d({ mode: "warn" }), { action: "warn", take: false, why: `pid ${OTHER} is a running Meridian daemon` });
  // off: nothing at all
  assert.deepEqual(d({ mode: "off" }), { action: "skip", take: false, why: "singleInstanceLockMode=off" });
  // fail open, in both modes
  for (const mode of ["warn", "enforce"]) {
    const start = (over, re) => {
      const r = d({ mode, ...over });
      assert.equal(r.action, "start", JSON.stringify(over));
      assert.equal(r.take, true);
      assert.match(r.why, re);
    };
    start({ lock: { status: "missing" } }, /no lock file/);
    start({ lock: null }, /no lock file/);
    start({ lock: { status: "unreadable", error: "EACCES" } }, /unreadable \(EACCES\)/);
    start({ lock: { status: "corrupt" } }, /corrupt/);
    start({ lock: okLock(SELF) }, /names this process/);                                   // self
    start({ holder: { alive: false, verified: null } }, /is not running/);                 // dead pid
    start({ holder: null }, /is not running/);
    start({ holder: { alive: null, verified: null } }, /could not tell/);                   // liveness unknown
    start({ holder: { alive: true, verified: false, how: "cmdline names something else" } }, /not verifiably a Meridian daemon \(cmdline names something else\)/); // pid reused
    start({ holder: { alive: true, verified: null, how: "cmdline unreadable" } }, /not verifiably/);
    start({ lock: okLock(OTHER, "/home/dev/meridian/index.js") }, /another script path/);  // another checkout
  }
});

test("probe: dead / alive / EPERM; Linux cmdline (plain, PM2 title, relative), environ, other names; ps elsewhere", () => {
  const esrch = () => { const e = new Error("no"); e.code = "ESRCH"; throw e; };
  const eperm = () => { const e = new Error("no"); e.code = "EPERM"; throw e; };
  assert.deepEqual(probeInstanceHolder(OTHER, SCRIPT, { kill: esrch }), { alive: false, verified: null, how: "no such process" });
  assert.equal(probeInstanceHolder(OTHER, SCRIPT, { kill: () => { throw new Error("weird"); } }).alive, null);
  const linux = (files, extra = {}) => probeInstanceHolder(OTHER, SCRIPT, {
    kill: () => true, platform: "linux",
    readFile: (p) => { if (p in files) return files[p]; const e = new Error("ENOENT"); e.code = "ENOENT"; throw e; },
    readlink: (p) => { if (p in files) return files[p]; throw new Error("EACCES"); },
    ...extra,
  });
  const P = `/proc/${OTHER}`;
  assert.deepEqual(linux({ [`${P}/cmdline`]: `node\0${SCRIPT}\0` }), { alive: true, verified: true, how: "cmdline" });
  assert.equal(linux({ [`${P}/cmdline`]: `node ${SCRIPT}` }).verified, true, "PM2 fork container: the title is one string");
  assert.equal(linux({ [`${P}/cmdline`]: `node ${SCRIPT}` }, { kill: eperm }).verified, true, "EPERM = alive (another user's process)");
  assert.deepEqual(linux({ [`${P}/cmdline`]: "node\0index.js\0", [`${P}/cwd`]: "/opt/meridian" }), { alive: true, verified: true, how: "cmdline (relative to its cwd)" });
  assert.equal(linux({ [`${P}/cmdline`]: "node\0index.js\0", [`${P}/cwd`]: "/home/dev/other" }).verified, false);
  assert.equal(linux({ [`${P}/cmdline`]: "node\0index.js\0" }).verified, false, "relative path, cwd unreadable: not verified");
  assert.deepEqual(linux({ [`${P}/cmdline`]: "node\0/usr/lib/node_modules/pm2/lib/ProcessContainerFork.js\0", [`${P}/environ`]: `HOME=/home/angga\0pm_exec_path=${SCRIPT}\0pm_id=0\0` }), { alive: true, verified: true, how: "pm_exec_path" });
  assert.equal(linux({ [`${P}/cmdline`]: "node\0/opt/meridian/cli.js\0positions\0" }).verified, false);
  assert.equal(linux({ [`${P}/cmdline`]: "postgres: meridian meridian 127.0.0.1(5432) idle" }).verified, false, "a reused pid");
  assert.deepEqual(linux({}), { alive: true, verified: null, how: "cmdline unreadable" });
  assert.deepEqual(linux({ [`${P}/cmdline`]: "" }), { alive: true, verified: null, how: "cmdline empty" });
  // other platforms: ps, best effort
  const mac = (ps) => probeInstanceHolder(OTHER, SCRIPT, { kill: () => true, platform: "darwin", ps });
  assert.deepEqual(mac(() => `node ${SCRIPT}\n`), { alive: true, verified: true, how: "ps" });
  assert.equal(mac(() => "node /somewhere/else.js\n").verified, false);
  assert.equal(mac(() => { throw new Error("ps missing"); }).verified, null);
  assert.equal(mac(() => "").verified, null);
  // this very process, on the real platform: alive; never a throw
  const real = probeInstanceHolder(process.pid, SCRIPT);
  assert.equal(real.alive, true);
});

test("lock file: read states, exclusive create, replace, release only when it names this pid", () => {
  const dir = tmpdir();
  const f = path.join(dir, INSTANCE_LOCK_BASENAME);
  try {
    assert.deepEqual(readInstanceLock(f), { status: "missing" });
    assert.deepEqual(writeInstanceLock(f, { pid: OTHER, startedAt: "T0", script: SCRIPT }, fs, { exclusive: true }), { ok: true });
    assert.deepEqual(readInstanceLock(f), { status: "ok", pid: OTHER, started_at: "T0", script: SCRIPT });
    const again = writeInstanceLock(f, { pid: SELF, startedAt: "T1", script: SCRIPT }, fs, { exclusive: true });
    assert.equal(again.ok, false);
    assert.equal(again.exists, true, "two simultaneous starts: the second create fails");
    assert.equal(releaseInstanceLock(f, SELF), false, "not ours: left alone");
    assert.equal(readInstanceLock(f).pid, OTHER);
    assert.deepEqual(writeInstanceLock(f, { pid: SELF, startedAt: "T1", script: SCRIPT }), { ok: true });
    assert.equal(readInstanceLock(f).pid, SELF);
    assert.deepEqual(fs.readdirSync(dir), [INSTANCE_LOCK_BASENAME], "no temp file left");
    assert.equal(releaseInstanceLock(f, SELF), true);
    assert.deepEqual(readInstanceLock(f), { status: "missing" });
    assert.equal(releaseInstanceLock(f, SELF), false);
    for (const bad of ["", "{", "[]", "null", '{"pid":"x"}', '{"pid":-1}', '{"pid":1.5}']) {
      fs.writeFileSync(f, bad);
      assert.equal(readInstanceLock(f).status, "corrupt", bad);
      assert.equal(releaseInstanceLock(f, SELF), false);
    }
    assert.equal(readInstanceLock(dir).status, "unreadable", "a directory in its place");
    assert.equal(writeInstanceLock(path.join(dir, "nope", "x"), { pid: 1, startedAt: "T", script: SCRIPT }).ok, false, "a failing write never throws");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// acquire with a controllable holder
function setup({ lock = null } = {}) {
  const dir = tmpdir();
  const file = path.join(dir, INSTANCE_LOCK_BASENAME);
  if (lock != null) fs.writeFileSync(file, typeof lock === "string" ? lock : JSON.stringify(lock));
  let clock = 0;
  const sleeps = [];
  const base = {
    file, selfPid: SELF, selfScript: SCRIPT, startedAt: "2026-12-21T02:00:00.000Z",
    now: () => clock, sleep: async (ms) => { sleeps.push(ms); clock += ms; },
  };
  return { dir, file, base, sleeps, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
const heldBy = { pid: OTHER, started_at: "2026-12-21T01:00:00.000Z", script: SCRIPT };
const liveDaemon = () => ({ alive: true, verified: true, how: "cmdline" });

test("acquire: no file → taken; off → nothing touched; self / dead / foreign / corrupt → taken with one note", async () => {
  let s = setup();
  try {
    const r = await acquireInstanceLock({ ...s.base, mode: "enforce", probe: () => { throw new Error("must not probe"); } });
    assert.deepEqual([r.proceed, r.held, r.outcome, r.conflict, r.notes.length], [true, true, "taken", null, 0]);
    assert.deepEqual(readInstanceLock(s.file), { status: "ok", pid: SELF, started_at: "2026-12-21T02:00:00.000Z", script: SCRIPT });
  } finally { s.cleanup(); }

  s = setup({ lock: heldBy });
  try {
    const r = await acquireInstanceLock({ ...s.base, mode: "off", probe: liveDaemon });
    assert.deepEqual([r.proceed, r.held, r.outcome], [true, false, "off"]);
    assert.equal(readInstanceLock(s.file).pid, OTHER, "off: the file is not touched");
  } finally { s.cleanup(); }

  const cases = [
    [{ ...heldBy, pid: SELF }, liveDaemon, /names this process/],
    [heldBy, () => ({ alive: false, verified: null }), /is not running/],
    [heldBy, () => ({ alive: true, verified: false, how: "cmdline names something else" }), /not verifiably a Meridian daemon/],
    [heldBy, () => ({ alive: true, verified: null, how: "cmdline unreadable" }), /not verifiably/],
    [heldBy, () => { throw new Error("probe exploded"); }, /could not tell/],
    ["{corrupt", liveDaemon, /corrupt/],
    [{ ...heldBy, script: "/elsewhere/index.js" }, liveDaemon, /another script path/],
  ];
  for (const mode of ["warn", "enforce"]) {
    for (const [lock, probe, re] of cases) {
      s = setup({ lock });
      try {
        const r = await acquireInstanceLock({ ...s.base, mode, probe });
        assert.deepEqual([r.proceed, r.held, r.outcome, r.conflict], [true, true, "taken", null], `${mode} ${re}`);
        assert.equal(r.notes.length, 1);
        assert.match(r.notes[0], re);
        assert.match(r.notes[0], /— taking the lock$/);
        assert.equal(readInstanceLock(s.file).pid, SELF);
        assert.equal(s.sleeps.length, 0, "no wait in an uncertain case");
      } finally { s.cleanup(); }
    }
  }
});

test("acquire, warn: a live verified daemon → starts anyway, conflict reported, and the holder's lock is left alone", async () => {
  const s = setup({ lock: heldBy });
  try {
    const before = fs.readFileSync(s.file, "utf8");
    const r = await acquireInstanceLock({ ...s.base, mode: "warn", probe: liveDaemon });
    assert.deepEqual([r.proceed, r.held, r.outcome], [true, false, "warned"]);
    assert.deepEqual(r.conflict, { pid: OTHER, started_at: heldBy.started_at });
    assert.equal(fs.readFileSync(s.file, "utf8"), before, "the file is not rewritten: it still names the live holder");
    assert.equal(s.sleeps.length, 0);
    // the warned instance's clean exit removes nothing (held is false; and the file names another pid)
    assert.equal(releaseInstanceLock(s.file, SELF), false);
    assert.equal(readInstanceLock(s.file).pid, OTHER);
    // the holder's own clean exit still removes it
    assert.equal(releaseInstanceLock(s.file, OTHER), true);
  } finally { s.cleanup(); }
});

test("acquire, enforce: still running after the wait → refused, file untouched; PM2 overlap (it exits) → waited, then started", async () => {
  // genuine second daemon
  let s = setup({ lock: heldBy });
  try {
    const waits = [];
    const r = await acquireInstanceLock({ ...s.base, mode: "enforce", probe: liveDaemon, onWaitStart: (c) => waits.push(c) });
    assert.deepEqual([r.proceed, r.held, r.outcome], [false, false, "refused"]);
    assert.deepEqual(r.conflict, { pid: OTHER, started_at: heldBy.started_at });
    assert.equal(r.waited_ms, INSTANCE_LOCK_WAIT_MS);
    assert.equal(s.sleeps.length, 100, "polled every second for 100 s");
    assert.equal(waits.length, 1, "the wait is announced once");
    assert.equal(readInstanceLock(s.file).pid, OTHER, "the other daemon's lock is not touched");
  } finally { s.cleanup(); }

  // the old process is still draining and exits 7 s in (its pid dies; it may also have removed its lock)
  for (const removesLock of [false, true]) {
    s = setup({ lock: heldBy });
    try {
      let polls = 0;
      const file = s.file;
      const r = await acquireInstanceLock({
        ...s.base, mode: "enforce",
        probe: () => { polls++; if (polls > 7) { if (removesLock) fs.rmSync(file, { force: true }); return { alive: false, verified: null }; } return liveDaemon(); },
      });
      assert.deepEqual([r.proceed, r.held, r.outcome], [true, true, "waited"], `removesLock=${removesLock}`);
      assert.deepEqual(r.conflict, { pid: OTHER, started_at: heldBy.started_at });
      assert.equal(r.waited_ms, 7000);
      assert.equal(readInstanceLock(s.file).pid, SELF);
    } finally { s.cleanup(); }
  }
});

test("acquire: two simultaneous starts — the loser of the exclusive create decides again; an unwritable file starts without the lock", async () => {
  // Another start creates the file between our read and our write.
  let s = setup();
  try {
    let first = true;
    const fsRace = {
      ...fs,
      readFileSync: (...a) => fs.readFileSync(...a),
      writeFileSync: (p, body, opts) => {
        if (first && opts?.flag === "wx") { first = false; fs.writeFileSync(p, JSON.stringify(heldBy)); }
        return fs.writeFileSync(p, body, opts);
      },
    };
    const r = await acquireInstanceLock({ ...s.base, mode: "warn", fsImpl: fsRace, probe: liveDaemon });
    assert.deepEqual([r.proceed, r.held, r.outcome], [true, false, "warned"]);
    assert.deepEqual(r.conflict, { pid: OTHER, started_at: heldBy.started_at });
    assert.equal(readInstanceLock(s.file).pid, OTHER, "the winner of the exclusive create keeps the file");
  } finally { s.cleanup(); }
  // The data directory cannot be written: fail open.
  s = setup();
  try {
    const fsRo = { ...fs, readFileSync: (...a) => fs.readFileSync(...a), writeFileSync: () => { const e = new Error("read-only"); e.code = "EROFS"; throw e; }, renameSync: () => { throw new Error("no"); } };
    const r = await acquireInstanceLock({ ...s.base, mode: "enforce", fsImpl: fsRo, probe: liveDaemon });
    assert.deepEqual([r.proceed, r.held, r.outcome], [true, false, "not_taken"]);
    assert.match(r.notes.at(-1), /could not write .* \(EROFS\) — starting without it/);
  } finally { s.cleanup(); }
  // Anything thrown inside → start
  const r = await acquireInstanceLock({ mode: "enforce", file: "/x", selfPid: SELF, selfScript: SCRIPT, fsImpl: { readFileSync() { throw Object.assign(new Error("boom"), { code: "EIO" }); }, writeFileSync() { throw new Error("boom"); }, renameSync() {} }, now: () => { throw new Error("clock"); } });
  assert.equal(r.proceed, true);
  assert.equal(r.held, false);
});

test("texts and the notice rate limit", () => {
  const c = { pid: OTHER, started_at: "2026-12-21T01:00:00.000Z" };
  const fmtTime = () => "21 Dec 08:00 WIB";
  assert.equal(instanceLockLogLine("refused", c, { mode: "enforce", waitedMs: 100_000, fmtTime }), "another Meridian daemon is running (pid 4000, started 21 Dec 08:00 WIB) — exiting (still running after 100 s; singleInstanceLockMode=enforce)");
  assert.equal(instanceLockLogLine("waiting", c, { mode: "enforce", fmtTime }), "another Meridian daemon is running (pid 4000, started 21 Dec 08:00 WIB) — waiting up to 100 s for it to exit (singleInstanceLockMode=enforce)");
  assert.equal(instanceLockLogLine("waited", c, { mode: "enforce", waitedMs: 7000, fmtTime }), "the other Meridian daemon (pid 4000, started 21 Dec 08:00 WIB) exited after 7 s — starting (singleInstanceLockMode=enforce)");
  assert.equal(instanceLockLogLine("warned", c, { mode: "warn", fmtTime }), "another Meridian daemon is running (pid 4000, started 21 Dec 08:00 WIB) — starting anyway (singleInstanceLockMode=warn)");
  assert.match(instanceLockTelegramText("refused", c, { mode: "enforce", selfPid: SELF, fmtTime }), /^🛑 <b>Meridian start refused<\/b>: another daemon is running \(pid 4000, started 21 Dec 08:00 WIB\) — this process \(pid 5000\) is exiting \(singleInstanceLockMode=enforce\)\.$/);
  assert.match(instanceLockTelegramText("warned", c, { mode: "warn", selfPid: SELF, fmtTime }), /^⚠️ <b>Second Meridian daemon<\/b>: .* this one \(pid 5000\) is starting anyway \(singleInstanceLockMode=warn\)\.$/);
  assert.equal(instanceLockTelegramText("waited", c, { mode: "enforce", selfPid: SELF }), null);
  assert.equal(instanceLockTelegramText("taken", null, { mode: "warn", selfPid: SELF }), null);
  const dir = tmpdir();
  try {
    const f = path.join(dir, INSTANCE_LOCK_BASENAME);
    const t0 = Date.now();
    assert.equal(instanceLockNoticeDue(f, { now: t0 }), true);
    assert.equal(instanceLockNoticeDue(f, { now: t0 + 105_000 }), false, "a refused start restarted by PM2 105 s later stays quiet");
    assert.equal(instanceLockNoticeDue(f, { now: t0 + 31 * 60_000 }), true);
    assert.equal(instanceLockNoticeDue(path.join(dir, "nope", "x"), { now: t0 }), true, "any error → the line is sent");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("wiring: taken only in the main block, before state init; refusal exits without the shutdown sequence; released in the exit step; not an update_config key", async () => {
  const idx = fs.readFileSync(new URL("../index.js", import.meta.url), "utf8");
  const main = idx.indexOf("if (isMain) {");
  const acquire = idx.indexOf("await acquireInstanceLock({");
  const init = idx.indexOf("await initState();");
  assert.ok(main > 0 && acquire > main && init > acquire, "the lock is decided before any state is initialised");
  assert.equal(idx.split("acquireInstanceLock({").length - 1, 1, "one call site");
  const block = idx.slice(acquire, init);
  assert.match(block, /if \(!lock\.proceed\) \{\s*\/\/[^\n]*\n\s*process\.exit\(1\);/);
  assert.doesNotMatch(block, /shutdown\(|runShutdownSequence/);
  assert.match(block, /selfScript: indexPath/);
  // released on the clean-shutdown exit step, only when this process took it
  const sd = idx.slice(idx.indexOf("async function shutdown(signal) {"), idx.indexOf('process.on("SIGINT"'));
  assert.match(sd, /exit: \(code\) => \{\s*\/\/[^\n]*\n\s*if \(_instanceLockHeld\) releaseInstanceLock\(INSTANCE_LOCK_FILE, process\.pid\);\s*process\.exit\(code\);/);
  assert.match(block, /_instanceLockHeld = lock\.held;/, "held only when this process wrote the file (never in a warned start)");
  // cli.js never takes it
  const cli = fs.readFileSync(new URL("../cli.js", import.meta.url), "utf8");
  assert.doesNotMatch(cli, /instance-lock|acquireInstanceLock/);
  // operator only
  const { config } = await import("../config.js");
  assert.ok(["off", "warn", "enforce"].includes(config.management.singleInstanceLockMode));
  const { executeTool } = await import("../tools/executor.js");
  const before = config.management.singleInstanceLockMode;
  const r = await executeTool("update_config", { changes: { singleInstanceLockMode: "off" }, reason: "test" });
  assert.equal(r.success, false);
  assert.deepEqual(r.unknown, ["singleInstanceLockMode"]);
  assert.equal(config.management.singleInstanceLockMode, before);
  const gi = fs.readFileSync(new URL("../.gitignore", import.meta.url), "utf8");
  assert.match(gi, /^\.meridian-daemon\.lock$/m);
});
