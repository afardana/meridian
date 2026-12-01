// [WS_HEALTH] line limiter (ws-line-limiter.js): 20 lines per 10-min window, the first line after
// ≥ 60 s of quiet always, the "N suppressed" summary when the window ends (unref'd timer, armed only
// while something is counted), stop() flushes; bounded under a socket flapping every second.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createLineLimiter } from "../ws-line-limiter.js";

const S = 1_000;
const MIN = 60_000;

function make({ windowMs = 10 * MIN, max = 20, quietMs = MIN } = {}) {
  let t = 1_000_000;
  const out = [];
  const lim = createLineLimiter({ windowMs, max, quietMs, now: () => t, emit: (l) => out.push(l), summary: (n) => `SUMMARY ${n}` });
  return { lim, out, at: (ms) => { t = ms; }, adv: (ms) => { t += ms; }, now: () => t };
}

test("a used-up window still logs the first line after a minute of quiet (a new problem shows)", () => {
  const { lim, out, adv } = make();
  for (let i = 0; i < 30; i++) { lim.log(`burst ${i}`); adv(100); }
  assert.equal(out.length, 20, "20 logged, 10 counted");
  adv(30 * S);
  assert.equal(lim.log("still the same burst"), false, "30 s later: still counted");
  adv(61 * S);
  assert.equal(lim.log("NEW problem"), true, "after ≥ 60 s of quiet: logged although the window is used up");
  assert.equal(out.at(-1), "NEW problem");
  assert.equal(lim.log("its follow-up"), false, "the line right after it is counted again");
  lim.stop();
  assert.equal(out.at(-1), "SUMMARY 12", "stop emits the pending count");
});

test("a burst followed by silence: the summary comes when the window ends, from an unref'd timer", async () => {
  // real clock, short window
  const out = [];
  const lim = createLineLimiter({ windowMs: 250, max: 3, quietMs: 60_000, emit: (l) => out.push(l), summary: (n) => `SUMMARY ${n}` });
  for (let i = 0; i < 10; i++) lim.log(`l${i}`);
  assert.equal(out.length, 3);
  const st = lim.state();
  assert.equal(st.timerPending, true, "armed while something is counted");
  assert.equal(st.timerHasRef, false, "unref'd: never keeps the process alive");
  await new Promise((r) => setTimeout(r, 400));
  assert.deepEqual(out.slice(3), ["SUMMARY 7"], "emitted with no further line");
  assert.equal(lim.state().timerPending, false);
  // nothing counted → no timer at all
  lim.log("x");
  assert.equal(lim.state().timerPending, false);
  lim.stop();
  assert.equal(out.length, 5, "stop with nothing counted emits nothing");
});

test("stop clears the timer; an emit that throws never escapes", () => {
  let calls = 0;
  const lim = createLineLimiter({ max: 1, emit: () => { calls++; throw new Error("boom"); } });
  assert.doesNotThrow(() => { for (let i = 0; i < 5; i++) lim.log("x"); });
  assert.equal(lim.state().timerPending, true);
  assert.doesNotThrow(() => lim.stop());
  assert.equal(lim.state().timerPending, false);
  assert.equal(calls, 2, "one line + the summary attempt");
  const bad = createLineLimiter({ now: () => { throw new Error("clock"); }, emit: () => {} });
  assert.doesNotThrow(() => { bad.log("x"); bad.stop(); });
});

test("bounded: a socket flapping every second (open + close lines) for one hour logs ≤ 126 lines; every counted line is in a summary", () => {
  const { lim, out, adv } = make();
  let events = 0;
  for (let s = 0; s < 3600; s++) { lim.log("state=closed"); lim.log("state=connected"); events += 2; adv(S); }
  lim.stop();
  const summaries = out.filter((l) => l.startsWith("SUMMARY"));
  const counted = summaries.reduce((a, l) => a + Number(l.split(" ")[1]), 0);
  assert.ok(out.length <= 126, `${out.length} lines in one hour`);
  assert.equal(out.length - summaries.length + counted, events, "logged + counted = every event");
  assert.equal(summaries.length, 6);
});

test("bounded for any pattern: a quiet minute before every line of a burst adds ≤ 1 line per minute (≤ 207 per hour)", () => {
  const { lim, out, adv } = make();
  // adversarial: exhaust the budget, then one line after each 60 s of quiet, each followed by a burst
  for (let m = 0; m < 60; m++) {
    for (let i = 0; i < 25; i++) lim.log(`m${m} ${i}`);
    adv(MIN);
  }
  lim.stop();
  assert.ok(out.length <= 207, `${out.length} lines`);
  assert.ok(out.length > 126, "the quiet rule did let lines through");
});
