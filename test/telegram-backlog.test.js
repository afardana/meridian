process.env.OPENAI_API_KEY = "mock-key";
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";
process.env.TELEGRAM_BOT_TOKEN = "123456:TESTTOKEN";
process.env.TELEGRAM_CHAT_ID = "4242";
delete process.env.TELEGRAM_ALLOWED_USER_IDS;

// Telegram: nothing sent before this process started is acted on (2026-12-21, telegram-backlog.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  classifyBacklogUpdate, createBacklogTally, backlogSummaryText, backlogLogLine, formatBacklogAge,
  readInflightUpdateId, readInflightMark, writeInflightUpdateId, inflightMarkFresh, sendWithOneRetry,
  PRE_START_GRACE_MS, INFLIGHT_MARK_MAX_AGE_MS, BACKLOG_MAX_BATCHES, STALE_CALLBACK_ANSWER,
} from "../telegram-backlog.js";

const START = 1_800_000_000_000; // process start (ms)
const textUpdate = (id, text, dateMs) => ({ update_id: id, message: { message_id: id, text, date: Math.floor(dateMs / 1000), chat: { id: 4242, type: "private" }, from: { id: 7 } } });
const cbUpdate = (id, data) => ({ update_id: id, callback_query: { id: `cb${id}`, data, from: { id: 7 }, message: { message_id: 900, date: 1, chat: { id: 4242, type: "private" } } } });

test("classification: old text ignored, recent text handled, the 30 s boundary", () => {
  assert.equal(PRE_START_GRACE_MS, 30_000);
  const c = (u, extra = {}) => classifyBacklogUpdate(u, { startMs: START, ...extra });
  assert.deepEqual(c(textUpdate(1, "/closeall", START - 31_000)), { action: "ignore", reason: "old", text: "/closeall", dateMs: START - 31_000 });
  assert.equal(c(textUpdate(1, "/closeall", START - 12 * 60_000)).action, "ignore");
  assert.equal(c(textUpdate(1, "/positions", START - 30_000)).action, "handle", "exactly 30 s before the start is still handled");
  assert.equal(c(textUpdate(1, "/positions", START - 5_000)).action, "handle");
  assert.equal(c(textUpdate(1, "/positions", START + 2_000)).action, "handle", "sent after the start, before polling began");
  // no usable date → handled (a Telegram message always carries one)
  assert.equal(c({ update_id: 1, message: { text: "hi" } }).action, "handle");
  assert.equal(c({ update_id: 1, message: { text: "hi", date: "x" } }).action, "handle");
  // non-text and empty updates are skipped, as in the steady state
  assert.equal(c({ update_id: 1, message: { photo: [] } }).action, "skip");
  assert.equal(c({ update_id: 1 }).action, "skip");
  assert.equal(c(null).action, "skip");
});

test("classification: the update that was in flight is not run again, whatever its date", () => {
  const u = textUpdate(77, "/restart", START - 3_000); // a fast restart: inside the 30 s
  assert.equal(classifyBacklogUpdate(u, { startMs: START }).action, "handle", "the date rule alone would run it again");
  assert.deepEqual(classifyBacklogUpdate(u, { startMs: START, inflightUpdateId: 77 }), { action: "ignore", reason: "in_flight", text: "/restart", dateMs: START - 3_000 });
  assert.equal(classifyBacklogUpdate(u, { startMs: START, inflightUpdateId: 76 }).action, "handle");
  assert.equal(classifyBacklogUpdate(u, { startMs: START, inflightUpdateId: null }).action, "handle");
  assert.equal(classifyBacklogUpdate(u, { startMs: START, inflightUpdateId: "77" }).action, "ignore");
});

test("high-water mark: an update the previous process already handled is not run again either", () => {
  // Batch [100 "/close 2", 101 "/restart"]: 100 ran, 101 killed the process. Both come back.
  const r = classifyBacklogUpdate({ update_id: 100, message: { text: "/close 2", date: Math.floor((START - 8_000) / 1000) } }, { startMs: START, inflightUpdateId: 101 });
  assert.notEqual(r.action, "handle");
  assert.equal(r.action, "ignore");
  assert.equal(r.reason, "handled_before");
  assert.equal(classifyBacklogUpdate(textUpdate(101, "/restart", START - 6_000), { startMs: START, inflightUpdateId: 101 }).reason, "in_flight");
  // a NEWER update (sent while the bot was restarting) is handled
  assert.equal(classifyBacklogUpdate(textUpdate(102, "/positions", START - 2_000), { startMs: START, inflightUpdateId: 101 }).action, "handle");
  // an old message is reported as old, whatever the mark says
  assert.equal(classifyBacklogUpdate(textUpdate(90, "/closeall", START - 600_000), { startMs: START, inflightUpdateId: 101 }).reason, "old");
  // the mark counts for 24 h only (Telegram can restart its ids after about a week idle)
  assert.equal(INFLIGHT_MARK_MAX_AGE_MS, 24 * 3600_000);
  const now = START + 5_000;
  const recent = { startMs: START, inflightUpdateId: 5_000_000, nowMs: now };
  const low = textUpdate(17, "/status", START - 3_000); // ids restarted far below the old mark
  assert.equal(classifyBacklogUpdate(low, { ...recent, inflightAt: now - 23 * 3600_000 }).action, "ignore");
  assert.equal(classifyBacklogUpdate(low, { ...recent, inflightAt: now - 25 * 3600_000 }).action, "handle", "a mark older than 24 h is not used");
  assert.equal(classifyBacklogUpdate(low, { ...recent, inflightAt: null }).action, "handle", "a mark without a time is not used");
  assert.equal(classifyBacklogUpdate(low, { ...recent, inflightAt: now + 3600_000 }).action, "handle", "a mark from the future is not used");
  assert.equal(inflightMarkFresh(undefined), true, "id-only callers: the mark counts");
  assert.equal(inflightMarkFresh(now - 1000, now), true);
  assert.equal(inflightMarkFresh("junk", now), false);
});

test("the summary is sent once more after 5 s when the first send fails; never throws", async () => {
  const run = async (results) => {
    const sent = [];
    const timers = [];
    let gaveUp = 0;
    const send = async (t) => { sent.push(t); const r = results[sent.length - 1]; if (r instanceof Error) throw r; return r; };
    sendWithOneRetry(send, "⏸ summary", { delayMs: 5000, setTimer: (fn, ms) => { timers.push(ms); queueMicrotask(fn); return { unref() {} }; }, onGiveUp: () => { gaveUp++; } });
    await new Promise((r) => setTimeout(r, 10));
    return { sent: sent.length, timers, gaveUp };
  };
  assert.deepEqual(await run([{ ok: true }]), { sent: 1, timers: [], gaveUp: 0 });
  assert.deepEqual(await run([null, { ok: true }]), { sent: 2, timers: [5000], gaveUp: 0 }, "postTelegram answers null on a failed send");
  assert.deepEqual(await run([new Error("fetch failed"), { ok: true }]), { sent: 2, timers: [5000], gaveUp: 0 });
  assert.deepEqual(await run([null, null]), { sent: 2, timers: [5000], gaveUp: 1 }, "one retry only");
  assert.deepEqual(await run([{ ok: false }, undefined]), { sent: 2, timers: [5000], gaveUp: 1 });
  // a sender that throws synchronously
  let n = 0;
  sendWithOneRetry(() => { n++; throw new Error("sync"); }, "x", { setTimer: (fn) => { queueMicrotask(fn); return {}; } });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(n, 2);
});

test("classification: every button tap of the backlog phase is dropped", () => {
  assert.deepEqual(classifyBacklogUpdate(cbUpdate(5, "mng:close:AbC"), { startMs: START }), { action: "drop_callback", callbackId: "cb5" });
  // a callback without data / message is not a usable tap (the steady state skips it too)
  assert.equal(classifyBacklogUpdate({ update_id: 5, callback_query: { id: "x" } }, { startMs: START }).action, "skip");
});

test("summary: one line, max 3 quoted heads of 40 chars, ages, button taps, masking", () => {
  assert.equal(formatBacklogAge(45_000), "45s");
  assert.equal(formatBacklogAge(12 * 60_000 + 5_000), "12m");
  assert.equal(formatBacklogAge(3 * 3600_000 + 5 * 60_000), "3h 5m");
  assert.equal(formatBacklogAge(2 * 86400_000), "2d");
  const now = START + 4_000;
  const t = createBacklogTally();
  assert.equal(t.empty(), true);
  assert.equal(backlogSummaryText(t.get(), { nowMs: now }), null);
  t.note({ action: "ignore", reason: "old", text: "/closeall", dateMs: START - 12 * 60_000 });
  t.note({ action: "ignore", reason: "old", text: "/positions", dateMs: START - 60_000 });
  assert.equal(
    backlogSummaryText(t.get(), { nowMs: now }),
    '⏸ Ignored 2 message(s) sent before the restart (oldest 12m ago): "/closeall", "/positions" — send again if still wanted',
  );
  t.note({ action: "ignore", reason: "old", text: "deploy 0.5 SOL into the pool with the highest fee rate right now please", dateMs: START - 90_000 });
  t.note({ action: "ignore", reason: "old", text: "/status", dateMs: START - 80_000 });
  t.note({ action: "ignore", reason: "in_flight", text: "/restart", dateMs: START - 3_000 });
  t.note({ action: "drop_callback" });
  t.note({ action: "drop_callback" });
  t.note({ action: "handle", text: "x" }); // not counted
  const s = backlogSummaryText(t.get(), { nowMs: now });
  assert.equal(
    s,
    '⏸ Ignored 4 message(s) sent before the restart (oldest 12m ago): "/closeall", "/positions", "deploy 0.5 SOL into the pool with the hi", +1 more — send again if still wanted'
    + ' · not run again: "/restart" (already handled, or being handled, when the bot stopped)'
    + ' · 2 button tap(s) from before the restart dropped — reopen the menu',
  );
  assert.equal(backlogLogLine(t.get(), { nowMs: now }), `[TELEGRAM_BACKLOG] ${s.slice(2)}`);
  // only an in-flight update / only button taps
  const a = createBacklogTally(); a.note({ action: "ignore", reason: "in_flight", text: "/update", dateMs: START });
  assert.equal(backlogSummaryText(a.get()), '⏸ Not run again: "/update" (already handled, or being handled, when the bot stopped)');
  a.note({ action: "ignore", reason: "handled_before", text: "/close 2", dateMs: START });
  assert.equal(backlogSummaryText(a.get()), '⏸ Not run again: "/update", "/close 2" (already handled, or being handled, when the bot stopped)');
  const b = createBacklogTally(); b.note({ action: "drop_callback" });
  assert.equal(backlogSummaryText(b.get()), "⏸ Ignored 1 button tap(s) from before the restart — reopen the menu");
  // the sanitiser is applied to every quoted text
  const c = createBacklogTally(); c.note({ action: "ignore", reason: "old", text: "/skim address 7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU", dateMs: START - 60_000 });
  const masked = backlogSummaryText(c.get(), { nowMs: now, sanitize: (x) => x.replace(/[1-9A-HJ-NP-Za-km-z]{32,44}/g, (m) => `${m.slice(0, 4)}…${m.slice(-4)}`) });
  assert.match(masked, /"\/skim address 7xKX…gAsU"/);
  assert.doesNotMatch(masked, /7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU/);
});

test("in-flight marker: written, read back, unreadable / corrupt reads as none", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "meridian-tg-"));
  const f = path.join(dir, ".telegram-inflight.json");
  try {
    assert.equal(readInflightUpdateId(f), null);
    assert.equal(writeInflightUpdateId(f, 12345), true);
    assert.equal(readInflightUpdateId(f), 12345);
    assert.equal(writeInflightUpdateId(f, 12346), true);
    assert.equal(readInflightUpdateId(f), 12346);
    const mark = readInflightMark(f);
    assert.equal(mark.update_id, 12346);
    assert.ok(Number.isFinite(mark.at) && Date.now() - mark.at < 60_000, "the mark carries its time");
    assert.equal(writeInflightUpdateId(f, 7, fs, 1234), true);
    assert.deepEqual(readInflightMark(f), { update_id: 7, at: 1234 });
    assert.equal(writeInflightUpdateId(f, 12346), true);
    assert.deepEqual(fs.readdirSync(dir), [".telegram-inflight.json"], "no temp file left");
    assert.equal(writeInflightUpdateId(f, "abc"), false);
    fs.writeFileSync(f, "{not json");
    assert.equal(readInflightUpdateId(f), null);
    fs.writeFileSync(f, JSON.stringify({ update_id: "x" }));
    assert.equal(readInflightUpdateId(f), null);
    assert.equal(writeInflightUpdateId(path.join(dir, "nope", "x.json"), 1), false, "a failing write never throws");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ─── through the real poll loop ──────────────────────────────────────────────────────────────

test("poll loop: backlog phase short-polls, ignores old / in-flight / taps, acknowledges them, sends one summary, then long-polls unchanged", async () => {
  const { startPolling, stopPolling } = await import("../telegram.js");
  const { dataPath } = await import("../repo-root.js");
  const startMs = Date.now() - Math.round(process.uptime() * 1000);
  // the previous process died while handling update 103
  writeInflightUpdateId(dataPath(".telegram-inflight.json"), 103);

  const batches = [
    [
      textUpdate(100, "/closeall", startMs - 10 * 60_000),      // old → ignored
      cbUpdate(101, "mng:close:PoS1"),                           // tap → dropped + answered
      textUpdate(102, "/close 2", startMs - 5_000),              // within 30 s, but the previous process already ran it (id ≤ mark) → not run again
      textUpdate(103, "/restart", startMs - 3_000),              // in flight when the bot stopped → not run again
      { update_id: 104, message: { text: "/closeall", date: Math.floor((startMs - 10 * 60_000) / 1000), chat: { id: 999, type: "private" }, from: { id: 1 } } }, // another chat: silently skipped, not counted
    ],
    [textUpdate(105, "/positions", startMs - 2_000), textUpdate(106, "/status", startMs + 1_000)], // newer than the mark: within 30 s / after the start → handled
    [],                                                          // empty → the phase ends
    [cbUpdate(107, "mng:hold:PoS1"), textUpdate(108, "old but live phase", startMs - 3600_000)], // steady state: no rule applies
  ];
  const requests = [];
  const sent = [];
  const answered = [];
  let resolveDone;
  const done = new Promise((r) => { resolveDone = r; });
  const realFetch = globalThis.fetch;
  const json = (body) => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) });
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.includes("/getUpdates")) {
      const q = new URL(u).searchParams;
      requests.push({ offset: Number(q.get("offset")), timeout: Number(q.get("timeout")) });
      const batch = batches.shift();
      if (batch === undefined) { stopPolling(); resolveDone(); return json({ ok: true, result: [] }); }
      return json({ ok: true, result: batch });
    }
    const body = init.body ? JSON.parse(init.body) : {};
    if (u.includes("/sendMessage")) { sent.push(body); return json({ ok: true, result: { message_id: 1 } }); }
    if (u.includes("/answerCallbackQuery")) { answered.push(body); return json({ ok: true, result: true }); }
    return json({ ok: true, result: true }); // setMyCommands
  };
  const handled = [];
  try {
    startPolling(async (msg) => { handled.push(msg.isCallback ? `cb:${msg.callbackData}` : msg.text); }, { sanitize: (t) => t });
    await done;
    await new Promise((r) => setTimeout(r, 20));
  } finally {
    stopPolling();
    globalThis.fetch = realFetch;
  }
  // handled: the two texts newer than the mark in the phase, then everything in the steady state
  assert.deepEqual(handled, ["/positions", "/status", "cb:mng:hold:PoS1", "old but live phase"]);
  // short polls until the first empty answer, then the 30 s long poll; every id acknowledged
  assert.deepEqual(requests, [
    { offset: 0, timeout: 0 },
    { offset: 105, timeout: 0 },
    { offset: 107, timeout: 0 },
    { offset: 107, timeout: 30 },
    { offset: 109, timeout: 30 },
  ]);
  // the dropped tap was answered; the steady-state tap was not answered by the poll loop
  assert.deepEqual(answered, [{ callback_query_id: "cb101", text: STALE_CALLBACK_ANSWER }]);
  // exactly one summary, plain text, to the configured chat
  const summaries = sent.filter((m) => String(m.text).startsWith("⏸"));
  assert.equal(summaries.length, 1);
  assert.equal(summaries[0].chat_id, "4242");
  assert.equal(summaries[0].parse_mode, undefined);
  assert.match(summaries[0].text, /^⏸ Ignored 1 message\(s\) sent before the restart \(oldest 10m ago\): "\/closeall" — send again if still wanted · not run again: "\/close 2", "\/restart" \(already handled, or being handled, when the bot stopped\) · 1 button tap\(s\) from before the restart dropped — reopen the menu$/);
  // the marker now names the last update whose handler started
  assert.equal(readInflightUpdateId(dataPath(".telegram-inflight.json")), 108);
});

test("wiring: both startPolling call sites pass the /skim sanitiser; the phase cap is bounded", () => {
  const idx = fs.readFileSync(new URL("../index.js", import.meta.url), "utf8");
  assert.equal(idx.split("startPolling(handleTelegramMessage, { sanitize: skimSafeLogText });").length - 1, 2);
  assert.doesNotMatch(idx, /startPolling\((?:telegramHandler|handleTelegramMessage)\);/);
  assert.ok(BACKLOG_MAX_BATCHES >= 1 && BACKLOG_MAX_BATCHES <= 100);
  const tg = fs.readFileSync(new URL("../telegram.js", import.meta.url), "utf8");
  // the steady-state request is the old one
  assert.match(tg, /getUpdates\?offset=\$\{_offset\}&timeout=\$\{backlogPhase \? 0 : 30\}/);
  const gi = fs.readFileSync(new URL("../.gitignore", import.meta.url), "utf8");
  assert.match(gi, /^\.telegram-inflight\.json$/m);
});
