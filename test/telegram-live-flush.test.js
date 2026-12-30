// The live bubble's 3 s edit throttle (telegram.js createLiveMessage), on a controlled clock: the report is
// written before finalize() / fail() returns, also when the timer fires 1 ms early by Date.now(), and a progress
// line that has to wait for the throttle is sent later, not dropped.
process.env.TELEGRAM_BOT_TOKEN = "1:x";
process.env.TELEGRAM_CHAT_ID = "5";
import { test } from "node:test";
import assert from "node:assert/strict";

let calls = [], id = 0, hold = null;
globalThis.fetch = async (u, o) => {
  const b = JSON.parse(o?.body || "{}");
  const method = String(u).split("/").pop();
  calls.push([method, String(b.text || "")]);
  if (hold && method === "editMessageText") await hold;
  return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: ++id } }), text: async () => "{}" };
};
const T = await import("../telegram.js");

const turn = () => new Promise((r) => setImmediate(r));
async function advance(t, ms) {
  for (let i = 0; i < ms; i += 100) { await turn(); t.mock.timers.tick(100); }
  await turn();
}
const edits = () => calls.filter(([m]) => m === "editMessageText").map(([, x]) => x);
async function open(t) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  calls = []; hold = null;
  return T.createLiveMessage("🔄 Management", "x", false);
}

for (const [method, want] of [["finalize", /report$/], ["fail", /Cycle failed:.*report/]]) {
  test(`${method}: the report is written before it returns, also when its wait ends 1 ms early by Date.now`, async (t) => {
    const live = await open(t);
    const now = Date.now;
    let early = 0;
    t.after(() => { Date.now = now; });
    Date.now = () => now() - early;
    let written = null;
    const done = live[method]("report").then(() => { written = edits(); });
    early = 1; // the wait is set; from here the clock reads 1 ms behind the timer
    await advance(t, 3200);
    await done;
    assert.equal(written.length, 1, JSON.stringify(calls));
    assert.match(written[0], want);
  });
}

test("a progress line that has to wait for the throttle is sent, and so are the ones after it", async (t) => {
  const live = await open(t); // bubble sent at 0, so the 1.5 s flush below is inside the 3 s throttle
  await live.toolStart("close_position", { pair: "A-SOL", key: "a" });
  await advance(t, 3200);
  assert.equal(edits().length, 1, JSON.stringify(calls));
  assert.match(edits()[0], /A-SOL/);
  await live.note("second");
  await advance(t, 3200);
  assert.equal(edits().length, 2, JSON.stringify(calls));
  assert.match(edits()[1], /second/);
  const done = live.finalize("report");
  await advance(t, 3200);
  await done;
  assert.equal(edits().length, 3);
  assert.match(edits()[2], /report$/);
});

test("a slow progress edit: the report is not sent ahead of it, and nothing follows the report", async (t) => {
  const live = await open(t);
  let release;
  await advance(t, 3000);
  hold = new Promise((r) => { release = r; });
  await live.note("slow"); // edit sent at 4.5 s, unanswered
  await advance(t, 1600);
  await live.note("later"); // its flush is due while the first is still in flight
  await advance(t, 1600);
  const done = live.finalize("report");
  await advance(t, 6000);
  assert.ok(!edits().some((x) => /report$/.test(x)), JSON.stringify(edits()));
  hold = null;
  release();
  await advance(t, 6000);
  await done;
  await advance(t, 10_000);
  assert.match(edits().at(-1), /report$/);
  assert.equal(edits().filter((x) => /report$/.test(x)).length, 1);
});

test("progress edits still queued when the report comes are left out: it waits only for the one in flight", async (t) => {
  const live = await open(t);
  let release;
  await advance(t, 3000);
  hold = new Promise((r) => { release = r; });
  for (const n of ["one", "two", "three", "four"]) { await live.note(n); await advance(t, 3200); } // the first is unanswered, the others queue
  assert.equal(edits().length, 1);
  const done = live.finalize("report");
  hold = null;
  release();
  await advance(t, 6000);
  await done;
  assert.equal(edits().length, 2, JSON.stringify(edits()));
  assert.match(edits()[1], /report$/);
});
