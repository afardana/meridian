// instance-lock.js — one Meridian daemon per data directory (2026-12-21).
// Leaf logic: the decision is pure; file, process and clock access are injected (defaults: the
// real fs / process). Used only by index.js's main block — never by cli.js, a test or a module
// that merely imports index.js.
//
// A second `node index.js` beside the PM2 daemon would manage the same wallet (two pollers, two
// exit evaluators, two screeners). The lock is a small JSON file under the data directory:
//     { pid, started_at (ISO), script (absolute path of index.js) }
//
// A CONFLICT needs all of: the file is readable JSON with a pid; that pid is not this process;
// the pid is alive (kill 0; EPERM counts as alive); and it is VERIFIABLY a Meridian daemon of
// this checkout — its command line names this index.js (Linux: /proc/<pid>/cmdline, which under
// PM2's fork container is the process title "node <script>", or a relative argument resolved
// against /proc/<pid>/cwd, or `pm_exec_path=<script>` in /proc/<pid>/environ; elsewhere
// `ps -p <pid> -o command=`). EVERYTHING else — no file, unreadable or corrupt file, dead pid,
// a live pid whose command line cannot be read or names something else, any error — FAILS OPEN:
// one log line, the lock is taken, the daemon starts. A false refusal would stop position
// management, so every doubt starts.
//
// Modes (management.singleInstanceLockMode, rule-mode.js; operator only, read at startup):
//   off      nothing read, nothing written
//   warn     (default; absent / unknown value) on a conflict: one log line + one Telegram line,
//            the daemon starts anyway and the lock file is LEFT ALONE — it keeps naming the
//            live holder, and this process neither rewrites it nor removes it at exit
//   enforce  on a conflict: wait up to 100 s for the other process to exit (a restart whose old
//            process is still draining must not turn into a crash loop), re-checking every
//            second; if it is gone the lock is taken and the daemon starts; if it is still there
//            the process exits non-zero without initialising state or running the shutdown
//            sequence.
// The file is removed on a clean shutdown only if it still names this pid; a stale file is
// harmless (dead pid → fail open).

import fs from "fs";
import path from "path";
import { execFileSync } from "child_process";
import { modeFor } from "./rule-mode.js";

export const INSTANCE_LOCK_BASENAME = ".meridian-daemon.lock";
export const INSTANCE_LOCK_WAIT_MS = 100_000;
export const INSTANCE_LOCK_POLL_MS = 1_000;

export function instanceLockMode(raw) {
  return modeFor("singleInstanceLockMode", raw);
}

const posInt = (v) => (typeof v === "number" && Number.isInteger(v) && v > 0 ? v : null);

/** → { status: "missing" | "unreadable" | "corrupt" | "ok", pid?, started_at?, script?, error? } */
export function readInstanceLock(file, fsImpl = fs) {
  let raw;
  try {
    raw = fsImpl.readFileSync(file, "utf8");
  } catch (e) {
    if (e?.code === "ENOENT") return { status: "missing" };
    return { status: "unreadable", error: String(e?.code || e?.message || e).slice(0, 80) };
  }
  try {
    const v = JSON.parse(raw);
    const pid = posInt(v?.pid);
    if (!v || typeof v !== "object" || Array.isArray(v) || pid == null) return { status: "corrupt" };
    return {
      status: "ok", pid,
      started_at: typeof v.started_at === "string" ? v.started_at : null,
      script: typeof v.script === "string" ? v.script : null,
    };
  } catch {
    return { status: "corrupt" };
  }
}

/**
 * Is `pid` alive, and is it verifiably a daemon running `selfScript`? Never throws.
 * → { alive: true | false | null, verified: true | false | null, how }
 *   alive null    = could not tell;  verified null = the command line could not be read
 */
export function probeInstanceHolder(pid, selfScript, deps = {}) {
  const {
    kill = (p, s) => process.kill(p, s),
    platform = process.platform,
    readFile = (p) => fs.readFileSync(p, "utf8"),
    readlink = (p) => fs.readlinkSync(p),
    ps = (p) => execFileSync("ps", ["-p", String(p), "-o", "command="], { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] }),
  } = deps;
  let alive = null;
  try {
    kill(pid, 0);
    alive = true;
  } catch (e) {
    alive = e?.code === "ESRCH" ? false : e?.code === "EPERM" ? true : null;
  }
  if (alive !== true) return { alive, verified: null, how: alive === false ? "no such process" : "liveness unknown" };
  const script = path.resolve(String(selfScript || ""));
  if (!selfScript) return { alive, verified: null, how: "own script path unknown" };
  try {
    if (platform === "linux") {
      let cmdline;
      try { cmdline = readFile(`/proc/${pid}/cmdline`); } catch { return { alive, verified: null, how: "cmdline unreadable" }; }
      if (!cmdline) return { alive, verified: null, how: "cmdline empty" }; // a zombie, or a kernel thread
      // PM2's fork container replaces the title with "node <script>" (one string); a plain
      // `node /abs/index.js` is NUL-separated. Both contain the absolute path.
      if (cmdline.replace(/\0/g, " ").includes(script)) return { alive, verified: true, how: "cmdline" };
      let cwd = null;
      try { cwd = readlink(`/proc/${pid}/cwd`); } catch { /* another user's process */ }
      if (cwd) {
        for (const arg of cmdline.split(/[\0 ]+/)) {
          if (arg && !path.isAbsolute(arg) && path.resolve(cwd, arg) === script) return { alive, verified: true, how: "cmdline (relative to its cwd)" };
        }
      }
      try {
        if (readFile(`/proc/${pid}/environ`).split("\0").includes(`pm_exec_path=${script}`)) return { alive, verified: true, how: "pm_exec_path" };
      } catch { /* not readable: stay with the command line's answer */ }
      return { alive, verified: false, how: "cmdline names something else" };
    }
    let out;
    try { out = ps(pid); } catch { return { alive, verified: null, how: "ps failed" }; }
    if (!out || !String(out).trim()) return { alive, verified: null, how: "ps returned nothing" };
    return String(out).includes(script) ? { alive, verified: true, how: "ps" } : { alive, verified: false, how: "ps names something else" };
  } catch {
    return { alive, verified: null, how: "probe failed" };
  }
}

/**
 * The decision. Pure.
 * → { action: "skip" | "start" | "warn" | "wait", take: boolean, why }
 *   skip   mode off: no lock at all
 *   start  no conflict (or not provable): take the lock and start
 *   warn   conflict, mode warn: start WITHOUT taking the lock (the live holder keeps it); the
 *          caller logs + notifies
 *   wait   conflict, mode enforce: the caller waits for the holder to exit, then refuses
 */
export function decideInstanceLock({ mode, lock, selfPid, selfScript, holder = null } = {}) {
  if (mode === "off") return { action: "skip", take: false, why: "singleInstanceLockMode=off" };
  const start = (why) => ({ action: "start", take: true, why });
  if (!lock || lock.status === "missing") return start("no lock file");
  if (lock.status === "unreadable") return start(`lock file unreadable (${lock.error || "error"})`);
  if (lock.status !== "ok") return start("lock file corrupt");
  if (lock.pid === selfPid) return start("lock file names this process");
  if (!holder || holder.alive === false) return start(`pid ${lock.pid} in the lock file is not running`);
  if (holder.alive !== true) return start(`pid ${lock.pid}: could not tell whether it is running`);
  if (lock.script && selfScript && path.resolve(lock.script) !== path.resolve(selfScript)) return start(`pid ${lock.pid} was started from another script path`);
  if (holder.verified !== true) return start(`pid ${lock.pid} is running but is not verifiably a Meridian daemon (${holder.how || "unverified"})`);
  return mode === "enforce"
    ? { action: "wait", take: false, why: `pid ${lock.pid} is a running Meridian daemon` }
    : { action: "warn", take: false, why: `pid ${lock.pid} is a running Meridian daemon` };
}

/**
 * Write the lock. `exclusive` (the no-file case) creates it with "wx", so of two processes
 * starting at the same moment one gets EEXIST → { ok: false, exists: true }. Never throws.
 */
export function writeInstanceLock(file, { pid, startedAt, script }, fsImpl = fs, { exclusive = false } = {}) {
  const body = JSON.stringify({ pid, started_at: startedAt, script });
  try {
    if (exclusive) {
      fsImpl.writeFileSync(file, body, { flag: "wx" });
    } else {
      const tmp = `${file}.${pid}.tmp`;
      fsImpl.writeFileSync(tmp, body);
      fsImpl.renameSync(tmp, file);
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, exists: e?.code === "EEXIST", error: String(e?.code || e?.message || e).slice(0, 80) };
  }
}

/** Remove the lock on a clean shutdown — only if it still names this pid. Never throws. */
export function releaseInstanceLock(file, selfPid, fsImpl = fs) {
  try {
    const lock = readInstanceLock(file, fsImpl);
    if (lock.status !== "ok" || lock.pid !== selfPid) return false;
    fsImpl.unlinkSync(file);
    return true;
  } catch {
    return false;
  }
}

/**
 * Take the lock at daemon start. Never throws.
 * → { proceed, held, outcome, conflict, waited_ms, notes }
 *   outcome: "off" | "taken" | "warned" (started beside a live holder; held false, file untouched) |
 *            "waited" (a holder exited during the enforce wait) |
 *            "refused" (enforce, the holder is still running: proceed false) |
 *            "not_taken" (the file could not be written: started without the lock)
 *   conflict: { pid, started_at } of the other daemon for warned / waited / refused, else null
 *   notes:    plain log lines, in order
 */
export async function acquireInstanceLock({
  mode, file, selfPid = process.pid, selfScript, startedAt = new Date().toISOString(),
  fsImpl = fs, probe = probeInstanceHolder, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = () => Date.now(),
  waitMs = INSTANCE_LOCK_WAIT_MS, pollMs = INSTANCE_LOCK_POLL_MS, onWaitStart = () => {},
} = {}) {
  const notes = [];
  const result = (proceed, held, outcome, conflict = null, waited = 0) => ({ proceed, held, outcome, conflict, waited_ms: waited, notes });
  try {
    if (mode === "off") return result(true, false, "off");
    const t0 = now();
    let conflict = null;
    let waitedFor = null;
    let exclusiveRetries = 0;
    for (;;) {
      const lock = readInstanceLock(file, fsImpl);
      let holder = null;
      if (lock.status === "ok" && lock.pid !== selfPid) {
        try { holder = probe(lock.pid, selfScript); } catch { holder = { alive: null, verified: null, how: "probe failed" }; }
      }
      const d = decideInstanceLock({ mode, lock, selfPid, selfScript, holder });
      if (d.action === "wait") {
        conflict = { pid: lock.pid, started_at: lock.started_at };
        if (!waitedFor) { waitedFor = conflict; try { onWaitStart(conflict); } catch { /* log only */ } }
        if (now() - t0 >= waitMs) return result(false, false, "refused", conflict, now() - t0);
        await sleep(pollMs);
        continue;
      }
      if (d.action === "warn") {
        // The live, verified holder keeps its lock: nothing is written, nothing is held, and the
        // exit step removes nothing (it only ever removes a file naming this pid).
        return result(true, false, "warned", { pid: lock.pid, started_at: lock.started_at }, now() - t0);
      }
      if (lock.status !== "missing" || waitedFor) notes.push(`instance lock: ${d.why} — taking the lock`);
      const w = writeInstanceLock(file, { pid: selfPid, startedAt, script: selfScript }, fsImpl, { exclusive: lock.status === "missing" });
      if (!w.ok && w.exists && exclusiveRetries < 2) { exclusiveRetries++; continue; } // another start created it first: decide again
      if (!w.ok) {
        notes.push(`instance lock: could not write ${path.basename(file)} (${w.error}) — starting without it`);
        return result(true, false, "not_taken", conflict, now() - t0);
      }
      return result(true, true, waitedFor ? "waited" : "taken", waitedFor, now() - t0);
    }
  } catch (e) {
    notes.push(`instance lock: check failed (${String(e?.message || e).slice(0, 120)}) — starting without it`);
    return result(true, false, "not_taken");
  }
}

/**
 * Rate limit of the conflict Telegram line (a refused start under PM2 is restarted and refused
 * again every ~105 s): true when none was sent in the last `minGapMs`, and stamps the marker
 * file. Any error → true (the line is sent).
 */
export function instanceLockNoticeDue(file, { now = Date.now(), minGapMs = 30 * 60_000, fsImpl = fs } = {}) {
  const marker = `${file}.notified`;
  try {
    const last = Number(fsImpl.statSync(marker).mtimeMs);
    if (Number.isFinite(last) && now - last >= 0 && now - last < minGapMs) return false;
  } catch { /* no marker yet */ }
  try { fsImpl.writeFileSync(marker, String(now)); } catch { /* best effort */ }
  return true;
}

// ─── texts ──────────────────────────────────────────────────────────────────────────────────
const who = (c, fmtTime) => `pid ${c?.pid ?? "?"}${c?.started_at ? `, started ${fmtTime(c.started_at)}` : ""}`;

/** The [STARTUP] log line for a conflict outcome ("warned" | "waiting" | "waited" | "refused"). */
export function instanceLockLogLine(outcome, conflict, { mode, waitedMs = 0, waitMs = INSTANCE_LOCK_WAIT_MS, fmtTime = (t) => t } = {}) {
  const head = `another Meridian daemon is running (${who(conflict, fmtTime)})`;
  if (outcome === "refused") return `${head} — exiting (still running after ${Math.round(waitedMs / 1000)} s; singleInstanceLockMode=${mode})`;
  if (outcome === "waiting") return `${head} — waiting up to ${Math.round(waitMs / 1000)} s for it to exit (singleInstanceLockMode=${mode})`;
  if (outcome === "waited") return `the other Meridian daemon (${who(conflict, fmtTime)}) exited after ${Math.round(waitedMs / 1000)} s — starting (singleInstanceLockMode=${mode})`;
  return `${head} — starting anyway (singleInstanceLockMode=${mode})`;
}

/** The one Telegram line (HTML) for "warned" / "refused"; null for anything else. */
export function instanceLockTelegramText(outcome, conflict, { mode, selfPid, fmtTime = (t) => t, escape = (s) => String(s) } = {}) {
  const other = escape(who(conflict, fmtTime));
  if (outcome === "refused") return `🛑 <b>Meridian start refused</b>: another daemon is running (${other}) — this process (pid ${escape(selfPid)}) is exiting (singleInstanceLockMode=${escape(mode)}).`;
  if (outcome === "warned") return `⚠️ <b>Second Meridian daemon</b>: another daemon is running (${other}) — this one (pid ${escape(selfPid)}) is starting anyway (singleInstanceLockMode=${escape(mode)}).`;
  return null;
}
