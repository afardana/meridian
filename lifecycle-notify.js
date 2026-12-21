// lifecycle-notify.js — one Telegram line when the daemon starts and one when it begins to stop
// (2026-12-21). Leaf module: text builders, the commit reader and the fire-and-forget sender;
// index.js injects the Telegram sender and the state.
//
// Start:  🟢 Meridian started — <short commit> · <N> open positions (<M> on HOLD) · DRY_RUN on|off
// Stop:   🔴 Meridian stopping (<signal>)[ — wallet operation in flight, waiting]
//
// Both are fire-and-forget. The stop notice is NOT a shutdown step: it is neither awaited nor
// time-boxed, so it cannot delay the flushes or extend the shutdown budget — and on a fast
// (idle) shutdown the process can exit before the request is written, in which case it is
// simply not delivered (the start notice of the next process follows a second later).
// Key: management.lifecycleNotifyEnabled (default true; update_config true | false).

import fs from "fs";
import path from "path";

const plain = (s) => String(s ?? "");

/** Only an explicit false / "false" switches the notices off. */
export function lifecycleNotifyEnabled(mgmt) {
  const v = mgmt?.lifecycleNotifyEnabled;
  return v !== false && v !== "false";
}

const count = (n) => (Number.isFinite(Number(n)) && Number(n) >= 0 ? Math.floor(Number(n)) : 0);

/** Open / held counts from the tracked rows (open rows only are passed in). Pure. */
export function positionCounts(openRows) {
  const rows = Array.isArray(openRows) ? openRows.filter((r) => r && r.closed !== true) : [];
  return { open: rows.length, held: rows.filter((r) => r.hold_mode === true).length };
}

export function startNoticeText({ commit = null, openPositions = 0, heldPositions = 0, dryRun = false, escape = plain } = {}) {
  const open = count(openPositions);
  const held = Math.min(open, count(heldPositions));
  const parts = [];
  if (commit) parts.push(`<code>${escape(String(commit).slice(0, 12))}</code>`);
  parts.push(`${open} open position${open === 1 ? "" : "s"} (${held} on HOLD)`);
  parts.push(`DRY_RUN ${dryRun ? "on" : "off"}`);
  return `🟢 <b>Meridian started</b> — ${parts.join(" · ")}`;
}

export function stopNoticeText({ signal = null, walletOpInFlight = false, escape = plain } = {}) {
  const why = signal ? ` (${escape(String(signal).slice(0, 40))})` : "";
  return `🔴 <b>Meridian stopping</b>${why}${walletOpInFlight ? " — wallet operation in flight, waiting" : ""}`;
}

/**
 * Send without waiting: the returned value is always undefined, a rejected send or a throwing
 * sender ends in `onError` (never in an unhandled rejection, never in the caller).
 */
export function sendLifecycleNotice(send, text, onError = () => {}) {
  try {
    const p = send(text);
    if (p && typeof p.catch === "function") p.catch((e) => { try { onError(e); } catch { /* ignore */ } });
  } catch (e) {
    try { onError(e); } catch { /* ignore */ }
  }
}

/**
 * The checkout's commit, 7 characters, read from the .git files (no child process): HEAD →
 * the branch ref file, else packed-refs; a detached HEAD is the hash itself; a worktree's
 * `.git` file (gitdir: …) and its `commondir` are followed. Null on anything unreadable.
 */
export function readGitShortCommit(repoRoot, fsImpl = fs) {
  try {
    const read = (p) => fsImpl.readFileSync(p, "utf8");
    let gitDir = path.join(repoRoot, ".git");
    const st = fsImpl.statSync(gitDir);
    if (!st.isDirectory()) {
      const m = /^gitdir:\s*(.+)\s*$/m.exec(read(gitDir));
      if (!m) return null;
      gitDir = path.resolve(repoRoot, m[1].trim());
    }
    let commonDir = gitDir;
    try { commonDir = path.resolve(gitDir, read(path.join(gitDir, "commondir")).trim()); } catch { /* a normal checkout */ }
    const head = read(path.join(gitDir, "HEAD")).trim();
    const hex = (s) => (/^[0-9a-f]{40,64}$/i.test(s) ? s.slice(0, 7).toLowerCase() : null);
    const ref = /^ref:\s*(\S+)$/.exec(head);
    if (!ref) return hex(head);
    for (const dir of [gitDir, commonDir]) {
      try { const h = hex(read(path.join(dir, ref[1])).trim()); if (h) return h; } catch { /* next */ }
    }
    for (const line of read(path.join(commonDir, "packed-refs")).split("\n")) {
      const pm = /^([0-9a-f]{40,64})\s+(\S+)$/i.exec(line.trim());
      if (pm && pm[2] === ref[1]) return hex(pm[1]);
    }
    return null;
  } catch {
    return null;
  }
}
