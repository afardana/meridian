// An operator's note is judged by exactly one model per cycle and never goes two cycles unjudged (2026-12-28):
// the agent while it answers, else the MANAGER model. On the real hooks and core (test/agent-harness.js).
import { h, I, S, config, open, ticks, reset, mode } from "./agent-harness.js";
import { test } from "node:test";
import assert from "node:assert/strict";

const VALID = { action: "hold", reason: "fine" };
const AGENTS = {
  "provider error": () => ({ error: new Error("no provider") }),
  "late answer": () => ({ after: 25_000, json: VALID }),
  "unusable answer": () => ({ action: "nonsense" }),
  working: () => VALID,
};
const CYCLES = 20;

/** `CYCLES` management cycles of 3 min, a note on every position. */
async function run(answer, positions, { cycleSec = 180, each = () => {} } = {}) {
  reset();
  config.management.positionAgentHeartbeatMin = 10;
  await mode("on");
  h.answer = answer;
  const book = Array.from({ length: positions }, () => open({ pnl: 3 }));
  await ticks(2);
  const out = { agent: 0, manager: 0, judged: 0, longest: 0, both: 0 }, gap = new Map();
  for (let i = 0; i < CYCLES; i++) {
    const took = new Map(h.rows().map((p) => [p.pair, I._agentHooksForTest.takesReview(p, { source: "instruction", text: "close at 5 %" })]));
    h.logs.length = 0;
    await each(i, book);
    await ticks(cycleSec / 5);
    for (const [pair, agent] of took) {
      const answered = h.logs.some((l) => l.includes(`${pair}: standard look (`) && /look \([^)]*review[^)]*\) →/.test(l));
      agent ? out.agent++ : out.manager++;
      if (!agent && answered) out.both++;
      if (answered) out.judged++;
      const g = !agent || answered ? 0 : (gap.get(pair) ?? 0) + 1;
      gap.set(pair, g); out.longest = Math.max(out.longest, g);
    }
  }
  assert.ok(book.every((w) => S.peekTrackedPosition(w.position).closed !== true));
  return out;
}

test("the table: who gets a note over 20 cycles, and how long one goes unjudged", async () => {
  for (const [name, answer] of Object.entries(AGENTS)) for (const n of [1, 3]) {
    const r = await run(answer, n);
    console.log(`# ${name}, ${n} position(s): ${r.agent} to the agent (${r.judged} judged), ${r.manager} to MANAGER, longest run unjudged ${r.longest}, both ${r.both}`);
    if (process.env.AGENT_REVIEW_TABLE_ONLY) continue;
    assert.equal(r.both, 0, name);
    assert.ok(r.longest <= 1, `${name}, ${n}: ${r.longest} cycles unjudged`);
    if (name === "working") assert.equal(r.manager, 0);
    else assert.ok(r.manager >= CYCLES * n * 0.6, `${name}: ${r.manager}`);
  }
});

test("a cycle of 10 min or more: every second note at the latest is judged", async () => {
  const r = await run(AGENTS["provider error"], 1, { cycleSec: 660 });
  assert.equal(r.longest, 1); assert.equal(r.both, 0);
});

test("the agent gets the notes back at its next valid answer; a look that still waits or runs is given up", async () => {
  reset(); await mode("on");
  config.management.positionAgentHeartbeatMin = 0;
  const w = open({ pnl: 3 }), H = I._agentHooksForTest;
  await ticks(2);
  const review = () => H.takesReview(h.rows()[0], { source: "instruction", text: "x" });
  h.answer = () => ({ after: 12_000, json: VALID });
  assert.equal(review(), true);
  await ticks(2); // asked, not answered yet
  assert.equal(h.asks.length, 1);
  assert.equal(review(), false, "the next cycle comes while it runs");
  assert.equal(h.asks[0].signal.aborted, true);
  await ticks(4);
  assert.ok(h.logs.some((l) => /standard look \(review\) dropped.*judged by the management model/.test(l)));
  assert.equal(review(), false, "nothing answered since");
  h.answer = () => VALID;
  w.pnl = 8; // a look of its own, for a move
  await ticks(40);
  assert.equal(h.asks.length, 2);
  assert.equal(review(), true);
  assert.equal(review(), false, "queued, not asked yet: withdrawn");
  await ticks(40);
  assert.equal(h.asks.length, 2);
  H.core().withdrawReview("unknown position");
});
