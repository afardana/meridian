process.env.OPENAI_API_KEY = "mock-key";
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";

// Telegram start / stop notices (2026-12-21, lifecycle-notify.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  lifecycleNotifyEnabled, startNoticeText, stopNoticeText, positionCounts, readGitShortCommit, sendLifecycleNotice,
} from "../lifecycle-notify.js";

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

test("start text: commit, open / held counts, DRY_RUN", () => {
  assert.equal(
    startNoticeText({ commit: "1c1d02f", openPositions: 3, heldPositions: 1, dryRun: false, escape: esc }),
    "🟢 <b>Meridian started</b> — <code>1c1d02f</code> · 3 open positions (1 on HOLD) · DRY_RUN off",
  );
  assert.equal(
    startNoticeText({ commit: null, openPositions: 1, heldPositions: 0, dryRun: true }),
    "🟢 <b>Meridian started</b> — 1 open position (0 on HOLD) · DRY_RUN on",
  );
  assert.equal(startNoticeText({}), "🟢 <b>Meridian started</b> — 0 open positions (0 on HOLD) · DRY_RUN off");
  // garbage in → still a sane line; held never exceeds open; the commit is escaped and bounded
  assert.equal(startNoticeText({ openPositions: "x", heldPositions: -2 }), "🟢 <b>Meridian started</b> — 0 open positions (0 on HOLD) · DRY_RUN off");
  assert.match(startNoticeText({ openPositions: 2, heldPositions: 9 }), /2 open positions \(2 on HOLD\)/);
  assert.match(startNoticeText({ commit: "<b>x</b>0123456789abcdef", escape: esc }), /<code>&lt;b&gt;x&lt;\/b&gt;0123<\/code>/);
});

test("stop text: the signal, and the wait note only with a wallet operation in flight", () => {
  assert.equal(stopNoticeText({ signal: "SIGTERM" }), "🔴 <b>Meridian stopping</b> (SIGTERM)");
  assert.equal(stopNoticeText({ signal: "SIGINT", walletOpInFlight: true }), "🔴 <b>Meridian stopping</b> (SIGINT) — wallet operation in flight, waiting");
  assert.equal(stopNoticeText({}), "🔴 <b>Meridian stopping</b>");
  assert.equal(stopNoticeText({ signal: "<stdin closed>", escape: esc }), "🔴 <b>Meridian stopping</b> (&lt;stdin closed&gt;)");
});

test("position counts come from open tracked rows", () => {
  assert.deepEqual(positionCounts([{ position: "A", hold_mode: true }, { position: "B" }, { position: "C", closed: true, hold_mode: true }, null]), { open: 2, held: 1 });
  assert.deepEqual(positionCounts(null), { open: 0, held: 0 });
  assert.deepEqual(positionCounts([]), { open: 0, held: 0 });
});

test("the key: only false / \"false\" switches the notices off", async () => {
  assert.equal(lifecycleNotifyEnabled({}), true);
  assert.equal(lifecycleNotifyEnabled(undefined), true);
  assert.equal(lifecycleNotifyEnabled({ lifecycleNotifyEnabled: true }), true);
  assert.equal(lifecycleNotifyEnabled({ lifecycleNotifyEnabled: false }), false);
  assert.equal(lifecycleNotifyEnabled({ lifecycleNotifyEnabled: "false" }), false);
  assert.equal(lifecycleNotifyEnabled({ lifecycleNotifyEnabled: 0 }), true);
  const { config, reloadScreeningThresholds } = await import("../config.js");
  const saved = config.management.lifecycleNotifyEnabled;
  try {
    assert.equal(typeof config.management.lifecycleNotifyEnabled, "boolean");
    reloadScreeningThresholds({ lifecycleNotifyEnabled: "false" });
    assert.equal(config.management.lifecycleNotifyEnabled, false);
    reloadScreeningThresholds({ lifecycleNotifyEnabled: true });
    assert.equal(config.management.lifecycleNotifyEnabled, true);
    const { executeTool } = await import("../tools/executor.js");
    const bad = await executeTool("update_config", { changes: { lifecycleNotifyEnabled: "maybe" }, reason: "test" });
    assert.deepEqual(bad.unknown, ["lifecycleNotifyEnabled"]);
    assert.equal(config.management.lifecycleNotifyEnabled, true);
    const ok = await executeTool("update_config", { changes: { lifecycleNotifyEnabled: "false" }, reason: "test" });
    assert.equal(ok.success, true);
    assert.equal(config.management.lifecycleNotifyEnabled, false);
  } finally { config.management.lifecycleNotifyEnabled = saved; }
});

test("sendLifecycleNotice never waits, never throws, never leaves an unhandled rejection", async () => {
  const errors = [];
  let unhandled = 0;
  const onUnhandled = () => { unhandled++; };
  process.on("unhandledRejection", onUnhandled);
  try {
    // a send that never settles does not block the caller
    let called = 0;
    const out = sendLifecycleNotice(() => { called++; return new Promise(() => {}); }, "x", (e) => errors.push(e));
    assert.equal(out, undefined);
    assert.equal(called, 1);
    // a rejected send and a throwing sender both end in onError
    sendLifecycleNotice(() => Promise.reject(new Error("telegram down")), "x", (e) => errors.push(e.message));
    sendLifecycleNotice(() => { throw new Error("sync boom"); }, "x", (e) => errors.push(e.message));
    // a throwing onError is swallowed too
    sendLifecycleNotice(() => Promise.reject(new Error("a")), "x", () => { throw new Error("handler"); });
    sendLifecycleNotice(() => undefined, "x");
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(errors, ["sync boom", "telegram down"]);
    assert.equal(unhandled, 0);
  } finally { process.off("unhandledRejection", onUnhandled); }
});

test("readGitShortCommit: branch ref file, packed-refs, detached HEAD, a worktree's .git file, nothing", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "meridian-git-"));
  const H1 = "1c1d02f" + "a".repeat(33);
  const H2 = "9abcdef" + "b".repeat(33);
  try {
    // 1) normal checkout, loose ref
    const a = path.join(tmp, "a");
    fs.mkdirSync(path.join(a, ".git", "refs", "heads"), { recursive: true });
    fs.writeFileSync(path.join(a, ".git", "HEAD"), "ref: refs/heads/experimental\n");
    fs.writeFileSync(path.join(a, ".git", "refs", "heads", "experimental"), `${H1}\n`);
    assert.equal(readGitShortCommit(a), "1c1d02f");
    // 2) packed ref only
    fs.rmSync(path.join(a, ".git", "refs", "heads", "experimental"));
    fs.writeFileSync(path.join(a, ".git", "packed-refs"), `# pack-refs with: peeled fully-peeled sorted\n${H2} refs/heads/experimental\n${H1} refs/heads/other\n`);
    assert.equal(readGitShortCommit(a), "9abcdef");
    // 3) detached HEAD
    fs.writeFileSync(path.join(a, ".git", "HEAD"), `${H1.toUpperCase()}\n`);
    assert.equal(readGitShortCommit(a), "1c1d02f");
    // 4) worktree: .git is a file, refs live in the common dir
    const wt = path.join(tmp, "wt");
    const wtGit = path.join(a, ".git", "worktrees", "wt");
    fs.mkdirSync(wt, { recursive: true });
    fs.mkdirSync(wtGit, { recursive: true });
    fs.writeFileSync(path.join(wt, ".git"), `gitdir: ${wtGit}\n`);
    fs.writeFileSync(path.join(wtGit, "HEAD"), "ref: refs/heads/experimental\n");
    fs.writeFileSync(path.join(wtGit, "commondir"), "../..\n");
    assert.equal(readGitShortCommit(wt), "9abcdef");
    // 5) nothing readable → null, never a throw
    assert.equal(readGitShortCommit(path.join(tmp, "missing")), null);
    fs.writeFileSync(path.join(a, ".git", "HEAD"), "ref: refs/heads/nope\n");
    assert.equal(readGitShortCommit(a), null);
    fs.writeFileSync(path.join(a, ".git", "HEAD"), "garbage\n");
    assert.equal(readGitShortCommit(a), null);
    assert.equal(readGitShortCommit(a, { statSync() { throw new Error("EACCES"); }, readFileSync() { throw new Error("EACCES"); } }), null);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test("wiring: start notice in the daemon branch only; the stop notice is not awaited and is not a shutdown step", () => {
  const idx = fs.readFileSync(new URL("../index.js", import.meta.url), "utf8");
  // start: inside the non-TTY main branch, after the state init of the first main block
  const init = idx.indexOf("await initState();");
  const daemon = idx.indexOf('log("startup", "Non-TTY mode — starting cron cycles immediately.");');
  const arm = idx.indexOf("_lifecycleNoticeArmed = true;");
  const startSend = idx.indexOf("sendLifecycleNotice(sendHTML, startNoticeText({");
  const cron = idx.indexOf("startCronJobs();", daemon);
  assert.ok(init > 0 && daemon > init && arm > daemon && startSend > arm && startSend < cron);
  assert.equal(idx.split("_lifecycleNoticeArmed = true;").length - 1, 1, "armed in one place");
  // stop: one un-awaited call in shutdown(), before the sequence; the helper is gated on the arm + the key
  const sd = idx.slice(idx.indexOf("async function shutdown(signal) {"), idx.indexOf('process.on("SIGINT"'));
  const stopCall = sd.indexOf("sendStopNotice(signal);");
  const seq = sd.indexOf("await runShutdownSequence({");
  assert.ok(stopCall > 0 && seq > stopCall);
  assert.equal(sd.split("sendStopNotice(").length - 1, 1);
  assert.doesNotMatch(sd, /await\s+sendStopNotice|await\s+sendLifecycleNotice|await\s+sendHTML/);
  assert.doesNotMatch(sd.slice(seq), /sendStopNotice|stopNoticeText|sendLifecycleNotice/, "not inside the shutdown sequence");
  const helperFn = idx.slice(idx.indexOf("function sendStopNotice(signal) {"), idx.indexOf("async function shutdown(signal) {"));
  assert.match(helperFn, /if \(!_lifecycleNoticeArmed \|\| !lifecycleNotifyEnabled\(config\.management\)\) return;/);
  assert.match(helperFn, /sendLifecycleNotice\(sendHTML, stopNoticeText\(\{/);
  assert.doesNotMatch(helperFn, /\bawait\b|\basync\b/, "nothing in it can be awaited");
  // the helper itself returns nothing to await
  const leaf = fs.readFileSync(new URL("../lifecycle-notify.js", import.meta.url), "utf8");
  const helper = leaf.slice(leaf.indexOf("export function sendLifecycleNotice("), leaf.indexOf("/**", leaf.indexOf("export function sendLifecycleNotice(")));
  assert.doesNotMatch(helper, /\bawait\b|\breturn\b/);
  // the shutdown sequence module knows nothing of it
  const seqSrc = fs.readFileSync(new URL("../shutdown-sequence.js", import.meta.url), "utf8");
  assert.doesNotMatch(seqSrc, /lifecycle|notice/i);
});
