// 2026-12-01: the Telegram message queue drains whenever the bot becomes free, whoever held it.
// index.js cannot be imported in a test, so the harness wires the real busy flags and the real
// drainer the way index.js does; `oldWiring` drains only from the agent's finally (the previous
// behaviour) to show cases (a) and (d) fail on it. Wiring in index.js is checked at source level.
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const { createBusyFlag } = await import("../busy-flag.js");
const { createQueueDrainer } = await import("../telegram-queue-drain.js");
import { withoutAlwaysOn } from "./index-source.js";
const IDX = withoutAlwaysOn(fs.readFileSync(new URL("../index.js", import.meta.url), "utf8"));

/** Manual macrotask queue: nothing runs until flush(). */
function sched() {
  const q = [];
  return { schedule: (fn) => q.push(fn), pending: () => q.length, flush: async () => { while (q.length) { q.shift()(); await new Promise((r) => setImmediate(r)); } } };
}

function harness({ oldWiring = false, throwingScheduler = false, shutting = () => false } = {}) {
  const s = sched();
  const queue = [];
  const handled = [];
  const events = [];
  let busy = false, mgmt = false, screening = false;
  let drainer;
  const request = () => { try { drainer.request(); } catch { /* never breaks a release */ } };
  const mgmtFlag = createBusyFlag("managementBusy", { onChange: (b) => { mgmt = b; if (!oldWiring && !b) request(); } });
  const busyFlag = createBusyFlag("busy", { onChange: (b) => { busy = b; if (!oldWiring && !b) request(); } });
  const releaseScreening = () => { screening = false; if (!oldWiring) request(); };
  let handler = async (m) => { events.push(`start ${m}`); const rel = busyFlag.take("telegram_agent"); try { await Promise.resolve(); handled.push(m); } finally { rel(); events.push(`end ${m}`); request(); } };
  drainer = createQueueDrainer({
    canDrain: () => queue.length > 0 && !mgmt && !screening && !busy,
    takeNext: () => queue.shift(),
    handle: (m) => handler(m),
    schedule: throwingScheduler ? () => { throw new Error("scheduler down"); } : s.schedule,
    isShuttingDown: shutting,
  });
  return {
    s, queue, handled, events, busyFlag, mgmtFlag, releaseScreening, drainer,
    setScreening: (v) => { screening = v; }, flags: () => ({ busy, mgmt, screening }),
    setHandler: (h) => { handler = h; },
    // the index.js gate: queue while any flag is set
    receive(m) { if (busy || mgmt || screening) { queue.push(m); return "queued"; } return "run"; },
    agentFinally: request, // what the agent's finally does
  };
}

test("(a) queued behind a dashboard close's hold of busy: processed once after the release", async () => {
  const h = harness();
  const rel = h.busyFlag.take("dashboard_close");
  assert.equal(h.receive("m1"), "queued");
  await h.s.flush();
  assert.deepEqual(h.handled, []);
  rel();
  assert.deepEqual(h.handled, [], "never synchronous");
  await h.s.flush();
  assert.deepEqual(h.handled, ["m1"]);
  assert.equal(h.queue.length, 0);
});

test("(a) FAILS on the old wiring (drain only from the agent's finally): the message stays queued", async () => {
  const h = harness({ oldWiring: true });
  const rel = h.busyFlag.take("dashboard_close");
  h.receive("m1");
  rel();
  await h.s.flush();
  assert.deepEqual(h.handled, [], "old wiring: nothing drains when a dashboard close ends");
  assert.equal(h.queue.length, 1);
});

test("(b) queued behind an agy hold", async () => {
  const h = harness();
  const rel = h.busyFlag.take("agy");
  h.receive("m1");
  rel();
  await h.s.flush();
  assert.deepEqual(h.handled, ["m1"]);
});

test("(c) queued behind _managementBusy and behind _screeningBusy", async () => {
  const h = harness();
  const rel = h.mgmtFlag.take("management_cycle");
  h.receive("m1");
  rel();
  await h.s.flush();
  assert.deepEqual(h.handled, ["m1"]);
  h.setScreening(true);
  h.receive("m2");
  h.releaseScreening();
  await h.s.flush();
  assert.deepEqual(h.handled, ["m1", "m2"]);
});

test("(d) agent turn ends while a dashboard close still holds busy: drained when that holder releases; old wiring never", async () => {
  for (const oldWiring of [false, true]) {
    const h = harness({ oldWiring });
    const relAgent = h.busyFlag.take("telegram_agent");
    const relClose = h.busyFlag.take("dashboard_close");
    h.receive("m1");
    relAgent(); h.agentFinally();
    await h.s.flush();
    assert.deepEqual(h.handled, [], "busy still held by the close");
    relClose();
    await h.s.flush();
    assert.deepEqual(h.handled, oldWiring ? [] : ["m1"], oldWiring ? "old wiring leaves it queued" : "new wiring drains it");
  }
});

test("(2) the handler is never invoked inside the release call", async () => {
  const h = harness();
  const rel = h.busyFlag.take("x");
  h.receive("m1");
  rel();
  assert.deepEqual(h.events, []);
  assert.equal(h.s.pending(), 1, "a drain is scheduled, not run");
  await h.s.flush();
  assert.deepEqual(h.events, ["start m1", "end m1"]);
});

test("(3) single-flight: 10 rapid requests schedule one loop; messages run one after the other", async () => {
  const h = harness();
  h.queue.push("a", "b");
  for (let i = 0; i < 10; i++) h.drainer.request();
  assert.equal(h.s.pending(), 1);
  let active = 0, maxActive = 0;
  h.setHandler(async (m) => { h.events.push(`start ${m}`); active++; maxActive = Math.max(maxActive, active); await new Promise((r) => setImmediate(r)); active--; h.handled.push(m); h.events.push(`end ${m}`); });
  await h.s.flush();
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(h.events, ["start a", "end a", "start b", "end b"]);
  assert.equal(maxActive, 1);
  assert.equal(h.drainer.running(), false);
});

test("(3) a request/release while a loop is mid-message does not start a second loop", async () => {
  const h = harness();
  h.queue.push("a", "b");
  let active = 0, maxActive = 0;
  h.setHandler(async (m) => {
    active++; maxActive = Math.max(maxActive, active);
    h.events.push(`start ${m}`);
    const rel = h.busyFlag.take("t"); rel();    // a release mid-message requests a drain
    h.drainer.request();
    await h.s.flush();                           // the coalesced tick runs while we are mid-message
    await new Promise((r) => setImmediate(r));
    active--; h.events.push(`end ${m}`);
  });
  h.drainer.request();
  await h.s.flush();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(maxActive, 1);
  assert.deepEqual(h.events, ["start a", "end a", "start b", "end b"]);
});

test("(4) a throwing handler does not stop later messages nor stick the guard", async () => {
  const errors = [];
  const s = sched(); const q = ["bad", "ok"]; const done = [];
  const d = createQueueDrainer({ canDrain: () => q.length > 0, takeNext: () => q.shift(), handle: async (m) => { if (m === "bad") throw new Error("boom"); done.push(m); }, schedule: s.schedule, onError: (e) => errors.push(e.message) });
  d.request(); await s.flush(); await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(done, ["ok"]);
  assert.deepEqual(errors, ["boom"]);
  assert.equal(d.running(), false);
  q.push("again"); d.request(); await s.flush(); await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(done, ["ok", "again"]);
});

test("(5) nothing drains while a flag is still set, nor while shutting down", async () => {
  const h = harness();
  const r1 = h.busyFlag.take("a"); const r2 = h.mgmtFlag.take("m");
  h.receive("m1");
  h.drainer.request(); await h.s.flush();
  assert.deepEqual(h.handled, []);
  r1(); await h.s.flush();
  assert.deepEqual(h.handled, [], "management still busy");
  r2(); await h.s.flush();
  assert.deepEqual(h.handled, ["m1"]);
  let down = true;
  const g = harness({ shutting: () => down });
  g.queue.push("x"); g.drainer.request(); await g.s.flush();
  assert.deepEqual(g.handled, []);
  assert.equal(g.s.pending(), 0);
  down = false; g.drainer.request(); await g.s.flush();
  assert.deepEqual(g.handled, ["x"]);
});

test("(6) a throwing scheduler cannot prevent the flag from being written or released", () => {
  const h = harness({ throwingScheduler: true });
  const rel = h.busyFlag.take("x");
  assert.equal(h.flags().busy, true);
  assert.doesNotThrow(() => rel());
  assert.equal(h.flags().busy, false);
  assert.equal(h.busyFlag.isBusy(), false);
  assert.equal(h.drainer.scheduled(), false);
});

test("(7) index.js wiring: request() after the variable write, three trigger points, one entry", () => {
  assert.match(IDX, /onChange: \(isBusy\) => \{ _managementBusy = isBusy; if \(!isBusy\) requestTelegramQueueDrain\(\);/);
  assert.match(IDX, /onChange: \(isBusy\) => \{ busy = isBusy; if \(!isBusy\) requestTelegramQueueDrain\(\);/);
  assert.match(IDX, /function releaseScreeningBusy\(\) \{\n  _screeningBusy = false;\n  requestTelegramQueueDrain\(\);/);
  // the helper wraps the drainer in a try/catch; nothing else calls request() or the old loop
  assert.match(IDX, /function requestTelegramQueueDrain\(\) \{\n  try \{ _telegramQueueDrainer\.request\(\); \} catch/);
  assert.equal(IDX.split("_telegramQueueDrainer.request(").length, 2, "one request() call site (inside the helper)");
  assert.ok(!/drainTelegramQueue/.test(IDX), "the old drain entry point is gone");
  assert.match(IDX, /\n    refreshPrompt\(\);\n    requestTelegramQueueDrain\(\);\n/, "the agent's finally still asks for a drain");
  assert.match(IDX, /isShuttingDown: \(\) => _shuttingDown \|\| isDraining\(\)/);
  assert.match(IDX, /canDrain: \(\) => _telegramQueue\.length > 0 && !_managementBusy && !_screeningBusy && !busy/);
});

// ─── 2026-12-01 follow-ups: FIFO gate, default schedule, queued-run notice ────
const { queuedRunNoticeText, queuedExpiredNoticeText, formatQueueAge, QUEUED_MESSAGE_MAX_AGE_MS } = await import("../telegram-queue-drain.js");

/** A model of telegramHandler's gate exactly as index.js has it (entries are { msg, queuedAt }). */
function gateHarness({ now = () => 0, sendThrows = false } = {}) {
  const s = sched();
  const queue = []; const handled = []; const sent = []; const calls = [];
  let busy = false;
  let drainer;
  const request = () => drainer.request();
  async function telegramHandler(msg, { drained = false, queuedAt = null } = {}) {
    calls.push(msg.text);
    if (msg.pre) { handled.push(msg.text); return; } // a command handled BEFORE the gate
    if (busy || (!drained && queue.length > 0)) {
      if (drained && queuedAt != null) { queue.unshift({ msg, queuedAt }); return; }
      if (queue.length < 5) { queue.push({ msg, queuedAt: now() }); sent.push(`queued ${queue.length}`); request(); }
      else sent.push("queue full");
      return;
    }
    handled.push(msg.text);
  }
  drainer = createQueueDrainer({
    canDrain: () => queue.length > 0 && !busy,
    takeNext: () => queue.shift(),
    beforeHandle: (e) => { sent.push(queuedRunNoticeText({ text: e.msg.text, queuedAt: e.queuedAt, now: now() })); if (sendThrows) throw new Error("telegram down"); },
    onExpired: (e) => { sent.push(queuedExpiredNoticeText({ text: e.msg.text, queuedAt: e.queuedAt, now: now() })); if (sendThrows) throw new Error("telegram down"); },
    maxAgeMs: QUEUED_MESSAGE_MAX_AGE_MS, now,
    handle: (e) => (turn ? turn(e) : telegramHandler(e.msg, { drained: true, queuedAt: e.queuedAt })),
    schedule: s.schedule,
  });
  let turn = null;
  return { setTurn: (f) => { turn = f; }, s, queue, handled, sent, calls, handler: telegramHandler, drainer, setBusy: (v) => { busy = v; } };
}

test("FIFO: a new message arriving before the drain timer fires is queued behind A, B", async () => {
  const g = gateHarness();
  g.setBusy(true);
  await g.handler({ text: "A" }); await g.handler({ text: "B" });
  g.setBusy(false); g.drainer.request();               // flags free, timer not yet fired
  await g.handler({ text: "C" });                      // fresh message sees every flag free
  assert.deepEqual(g.handled, []);
  assert.deepEqual(g.queue.map((e) => e.msg.text), ["A", "B", "C"]);
  await g.s.flush(); await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(g.handled, ["A", "B", "C"]);
});

test("a drained message with others queued behind it passes the gate (no spin)", async () => {
  const g = gateHarness();
  g.queue.push({ msg: { text: "A" }, queuedAt: 0 }, { msg: { text: "B" }, queuedAt: 0 }, { msg: { text: "C" }, queuedAt: 0 });
  g.drainer.request();
  await g.s.flush(); await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(g.handled, ["A", "B", "C"]);
  assert.equal(g.calls.length, 3, "one handler call per message");
});

test("a pre-gate command is handled at once while the queue is non-empty", async () => {
  const g = gateHarness();
  g.queue.push({ msg: { text: "A" }, queuedAt: 0 });
  await g.handler({ text: "/skim status", pre: true });
  assert.deepEqual(g.handled, ["/skim status"]);
  assert.equal(g.queue.length, 1);
});

test("the cap holds: a 6th message gets the existing queue-full reply", async () => {
  const g = gateHarness();
  g.setBusy(true);
  for (const t of ["1", "2", "3", "4", "5", "6"]) await g.handler({ text: t });
  assert.equal(g.queue.length, 5);
  assert.equal(g.sent.at(-1), "queue full");
});

test("queued-run notice: once per drained message, before the handler, age from the injected clock; a throwing sender does not stop the drain", async () => {
  let t = 0;
  const g = gateHarness({ now: () => t, sendThrows: true });
  g.setBusy(true);
  await g.handler({ text: "close X" }); t = 30_000; await g.handler({ text: "second" });
  t = 190_000; g.setBusy(false);
  g.sent.length = 0;
  g.drainer.request(); await g.s.flush(); await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(g.sent, [
    '▶️ Running queued message (queued 3m ago): "close X"',
    '▶️ Running queued message (queued 2m ago): "second"',
  ]);
  assert.deepEqual(g.handled, ["close X", "second"]);
  assert.equal(formatQueueAge(45_000), "45s");
  assert.equal(queuedRunNoticeText({ text: "x".repeat(100), queuedAt: 0, now: 5000 }).length, '▶️ Running queued message (queued 5s ago): ""'.length + 60);
});

test("default schedule is asynchronous: request() returns before handle runs", async () => {
  const q = ["a"]; const seen = [];
  const d = createQueueDrainer({ canDrain: () => q.length > 0, takeNext: () => q.shift(), handle: async (m) => { seen.push(m); } });
  d.request();
  assert.deepEqual(seen, []);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(seen, ["a"]);
});

test("index.js: the drainer keeps the default schedule; the gate, notice and queue entry wiring", () => {
  const call = IDX.match(/createQueueDrainer\(\{[\s\S]*?\n\}\);/)[0];
  assert.ok(!/\bschedule\s*:/.test(call), "createQueueDrainer in index.js must not pass schedule (a synchronous drain inside a release)");
  assert.match(call, /handle: \(entry\) => telegramHandler\(entry\.msg, \{ drained: true, queuedAt: entry\.queuedAt \}\)/);
  assert.match(call, /maxAgeMs: QUEUED_MESSAGE_MAX_AGE_MS/);
  assert.match(call, /beforeHandle: \(entry\) => \{ sendMessage\(queuedRunNoticeText\([^\n]*\.catch\(\(\) => \{\}\); \},/);
  assert.ok(!/queuedRunNoticeText/.test(IDX.slice(IDX.indexOf("async function telegramHandler("))), "no second notice inside the handler");
  assert.match(IDX, /if \(drained && Number\.isFinite\(queuedAt\)\) \{\n      \/\/[^\n]*\n[^\n]*\n      _telegramQueue\.unshift\(\{ msg, queuedAt \}\);\n      return;/);
  assert.match(IDX, /async function telegramHandler\(msg, \{ drained = false, queuedAt = null \} = \{\}\)/);
  assert.match(IDX, /if \(_managementBusy \|\| _screeningBusy \|\| busy \|\| \(!drained && _telegramQueue\.length > 0\)\) \{\n    if \(drained && [^\n]*\n(?:[^\n]*\n){4}    \}\n    if \(_telegramQueue\.length < 5\) \{\n      _telegramQueue\.push\(\{ msg, queuedAt: Date\.now\(\) \}\);/);
  assert.ok(!/msg\.drained|\.drained\s*=/.test(IDX), "the mark is an argument, never a message property");
});

// ─── expiry: a queued message older than QUEUED_MESSAGE_MAX_AGE_MS is not run ─
const MIN = 60_000;
const seedQueue = (g, items) => { for (const [text, queuedAt] of items) g.queue.push({ msg: { text }, queuedAt }); };
const settle = async (g) => { g.drainer.request(); await g.s.flush(); await new Promise((r) => setTimeout(r, 20)); };

test("expiry: a fresh message gets the running notice and is handled", async () => {
  const g = gateHarness({ now: () => 3 * MIN });
  seedQueue(g, [["fresh", 0]]);
  await settle(g);
  assert.deepEqual(g.sent, ['▶️ Running queued message (queued 3m ago): "fresh"']);
  assert.deepEqual(g.handled, ["fresh"]);
});

test("expiry: queued 10 min + 1 ms ago -> not handled, one 'not run' line, removed, busy never taken", async () => {
  const g = gateHarness({ now: () => 10 * MIN + 1 });
  let turns = 0; g.setTurn(() => { turns++; });
  seedQueue(g, [["close X", 0]]);
  await settle(g);
  assert.equal(turns, 0); assert.deepEqual(g.handled, []); assert.equal(g.queue.length, 0);
  assert.deepEqual(g.sent, ['⏸ Not run: queued 10m ago while the bot was busy — send it again if you still want it: "close X"']);
});

test("expiry: exactly 10 min counts as expired", async () => {
  const g = gateHarness({ now: () => QUEUED_MESSAGE_MAX_AGE_MS });
  seedQueue(g, [["x", 0]]);
  await settle(g);
  assert.deepEqual(g.handled, []);
  assert.match(g.sent[0], /^⏸ Not run: queued 10m ago/);
});

test("expiry: mix [old, fresh] -> old notice, fresh runs, order preserved; several expired -> one notice each", async () => {
  const g = gateHarness({ now: () => 15 * MIN });
  seedQueue(g, [["old1", 0], ["old2", 1000], ["fresh", 12 * MIN]]);
  await settle(g);
  assert.deepEqual(g.sent, [
    '⏸ Not run: queued 15m ago while the bot was busy — send it again if you still want it: "old1"',
    '⏸ Not run: queued 14m ago while the bot was busy — send it again if you still want it: "old2"',
    '▶️ Running queued message (queued 3m ago): "fresh"',
  ]);
  assert.deepEqual(g.handled, ["fresh"]);
});

test("expiry: judged when its turn comes - a fresh message that waits behind a long turn expires", async () => {
  let t = 0;
  const g = gateHarness({ now: () => t });
  seedQueue(g, [["first", 0], ["second", 0]]);
  g.setTurn(async (e) => { g.handled.push(e.msg.text); t += 11 * MIN; });
  await settle(g);
  assert.deepEqual(g.handled, ["first"]);
  assert.match(g.sent.at(-1), /^⏸ Not run: queued 11m ago .*"second"$/);
});

test("expiry: a re-queued drained message keeps its ORIGINAL queuedAt", async () => {
  const g = gateHarness({ now: () => 5 * MIN });
  g.setBusy(true);                                   // a flag taken in the window: the drained message re-queues
  seedQueue(g, [["A", MIN]]);
  const e = g.queue.shift();
  await g.handler(e.msg, { drained: true, queuedAt: e.queuedAt });
  assert.equal(g.queue.length, 1);
  assert.equal(g.queue[0].queuedAt, MIN, "age not reset");
});

test("expiry: a throwing notice sender does not stop the loop (expired message still dropped)", async () => {
  const g = gateHarness({ now: () => 20 * MIN, sendThrows: true });
  seedQueue(g, [["old", 0], ["old2", 0]]);
  await settle(g);
  assert.equal(g.queue.length, 0);
  assert.equal(g.sent.length, 2);
  assert.equal(g.drainer.running(), false);
});

test("re-queue: a drained message that meets a busy flag goes back to the FRONT, keeps its age, ignores the cap, no second Queued notice", async () => {
  const g = gateHarness({ now: () => 5 * MIN });
  seedQueue(g, [["M", MIN], ["B", MIN], ["C", MIN]]);
  const m = g.queue.shift();
  g.setBusy(true);                                   // a flag is taken in the window before the gate
  await g.handler(m.msg, { drained: true, queuedAt: m.queuedAt });
  assert.deepEqual(g.queue.map((e) => e.msg.text), ["M", "B", "C"]);
  assert.equal(g.queue[0].queuedAt, MIN, "still expires on time");
  assert.deepEqual(g.sent, [], "no 'Running' (gate not passed) and no 'Queued' notice");
  // a full queue does not drop it
  seedQueue(g, [["D", MIN], ["E", MIN]]);
  const m2 = g.queue.shift();
  await g.handler(m2.msg, { drained: true, queuedAt: m2.queuedAt });
  assert.equal(g.queue.length, 5);
  assert.deepEqual(g.queue.map((e) => e.msg.text), ["M", "B", "C", "D", "E"]);
  assert.equal(g.queue[0].msg.text, "M");
  // free again: handled M, B, C, D, E in order, each announced once, when it really runs
  g.setBusy(false); g.sent.length = 0;
  await settle(g);
  assert.deepEqual(g.handled, ["M", "B", "C", "D", "E"]);
  assert.equal(g.sent.filter((x) => x.startsWith("▶️")).length, 5);
  assert.ok(!g.sent.some((x) => x.startsWith("queued")));
});

test("re-queue: a NEW (non-drained) arrival still goes to the back with the notice and the cap", async () => {
  const g = gateHarness();
  g.setBusy(true);
  for (const t of ["1", "2", "3", "4", "5", "6"]) await g.handler({ text: t });
  assert.deepEqual(g.queue.map((e) => e.msg.text), ["1", "2", "3", "4", "5"]);
  assert.equal(g.sent.filter((x) => x.startsWith("queued")).length, 5);
  assert.equal(g.sent.at(-1), "queue full");
});

test("running notice covers every branch: a post-gate command that returns before any agent turn gets exactly one notice before it is handled", async () => {
  const sent = []; const order = []; const s = sched();
  const q = [{ msg: { text: "/close 2" }, queuedAt: 0 }, { msg: { text: "free text" }, queuedAt: 0 }];
  const d = createQueueDrainer({
    canDrain: () => q.length > 0, takeNext: () => q.shift(),
    beforeHandle: (e) => { sent.push(queuedRunNoticeText({ text: e.msg.text, queuedAt: e.queuedAt, now: 180_000 })); order.push(`notice ${e.msg.text}`); },
    handle: async (e) => { order.push(`handle ${e.msg.text}`); /* /close returns here without an agent turn */ },
    schedule: s.schedule, maxAgeMs: QUEUED_MESSAGE_MAX_AGE_MS, now: () => 180_000,
  });
  d.request(); await s.flush(); await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(order, ["notice /close 2", "handle /close 2", "notice free text", "handle free text"]);
  assert.equal(sent.length, 2);
  assert.equal(sent[0], '▶️ Running queued message (queued 3m ago): "/close 2"');
});

test("running notice: a bounced-then-run message is announced when it finally runs (a rare second line); an expired one only gets 'Not run'", async () => {
  const g = gateHarness({ now: () => 5 * MIN });
  seedQueue(g, [["M", MIN]]);
  g.setBusy(true);                         // bounce: flag taken in the window
  g.drainer.request(); g.setBusy(false);   // (canDrain was true at take time in the real race; model it directly)
  const m = g.queue.shift();
  g.setBusy(true);
  await g.handler(m.msg, { drained: true, queuedAt: m.queuedAt });
  assert.equal(g.queue.length, 1);
  g.setBusy(false); g.sent.length = 0;
  await settle(g);
  assert.deepEqual(g.sent, ['▶️ Running queued message (queued 4m ago): "M"']);
  assert.deepEqual(g.handled, ["M"]);
  const e = gateHarness({ now: () => 11 * MIN });
  seedQueue(e, [["old", 0]]);
  await settle(e);
  assert.equal(e.sent.length, 1);
  assert.match(e.sent[0], /^⏸ Not run/);
});
