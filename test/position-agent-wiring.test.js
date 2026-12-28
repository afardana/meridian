// Position agent on the real index.js wiring (test/agent-harness.js), second part: the model silent costs at most
// its window, positions it stays off, stale figures, the trailing re-read's close, and the bounds over random walks.
import { h, I, S, open, tick, ticks, advance, flush, reset, closes, mode } from "./agent-harness.js";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

const WALKS = Number(process.env.AGENT_WALKS || 24);
const isUrgent = (o) => o.urgent === true;
const rng = (seed) => () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
beforeEach(() => reset());

/** One position on a seeded walk; the close's time from the start, the tool call, and what the agent held. */
async function walk(seed, agentMode, { managed = false, over = {} } = {}) {
  reset({ takeProfitPct: 9, outOfRangeWaitMinutesBelow: 1, ...over });
  await mode(agentMode);
  const R = rng(seed * 104_729);
  const w = open({ pnl: 0 });
  w.pnl = 0; w.bin = 0;
  const start = Date.now();
  for (let i = 0; i < 240 && !w.row().closed; i++) {
    const mv = Math.round((R() - (seed % 2 ? 0.56 : 0.47)) * 7);
    w.bin += mv; w.pnl = Math.round((w.pnl + mv * 0.7) * 100) / 100;
    if (managed && i % 12 === 11) await I.__manage(h.rows()); else await tick();
    await flush();
    await advance(5000, 1000);
  }
  await advance(20_000, 1000);
  const c = closes().find((x) => x.done) ?? null;
  return c && { at: c.at - start, family: c.args.reason.split(":")[0], reason: c.args.reason, record: c.record };
}

test("model silent: over random walks the same rule closes, at most its window plus one tick later than with the mode off", async () => {
  let compared = 0;
  const families = new Set();
  for (let seed = 1; seed <= WALKS; seed++) {
    const managed = seed % 3 === 0;
    const off = await walk(seed, "off", { managed });
    h.answer = () => ({ after: 3_600_000, json: { action: "let_rule_act", reason: "x" } });
    const on = await walk(seed, "on", { managed });
    assert.equal(!!on, !!off, `seed ${seed}`);
    if (!off) continue;
    compared++;
    families.add(off.family);
    assert.equal(on.family, off.family, `seed ${seed}: ${off.reason} / ${on.reason}`);
    const late = on.at - off.at;
    assert.ok(late >= 0 && late <= (off.family === "Stop loss" ? 5_000 : 12_000) + 5_000, `seed ${seed}: ${late} ms later (${off.reason})`);
  }
  assert.ok(compared >= WALKS * 0.6 && families.size >= 2, `${compared} ${[...families]}`);
});

test("a half-finished close: no question, no window, no decision; the reading path ignores the agent", async () => {
  await mode("on");
  const w = open({ pnl: 6 });
  h.answer = () => ({ action: "close", reason: "x" });
  await ticks(2);
  S.noteCloseProgress(w.position, { callStartedMs: Date.now(), landed: 1, total: 2, reason: "Stop loss: half" });
  assert.ok(w.row().close_in_progress);
  assert.match(I.__view(w.position).blocked, /half-finished/);
  h.asks.length = 0;
  await ticks(150); // longer than the heartbeat
  assert.equal(h.asks.length, 0);
  const now = Date.now();
  const r = await I._closeRunnerForTest.submit({ decision_id: "x", position: w.position, agent_seq: S.ensureAgentSeq(w.position), action: "close", episode: null, reason: "r", asked_at: now, answered_at: now, pnl_shown_pct: 6, lane: "standard" });
  assert.match(r.why, /half-finished/);
  assert.equal(closes().filter((c) => /^Position agent/.test(c.args.reason)).length, 0);
});

test("on HOLD an unready valuation is seen as such: the last good figures are not offered to the model", async () => {
  await mode("on");
  const w = open({ pnl: 6, held: true });
  h.answer = () => ({ action: "hold", reason: "x" });
  await ticks(3);
  assert.equal(I.__view(w.position).ready, true);
  w.ready = false;
  await tick();
  assert.equal(I.__view(w.position).ready, false);
  h.asks.length = 0;
  S.setPositionInstruction(w.position, "look");
  await ticks(30);
  assert.equal(h.asks.length, 0);
  w.ready = true;
  await ticks(2);
  assert.equal(I.__view(w.position).ready, true);
  await advance(61_000, 1000); // no reading any more (the poller is paused)
  assert.equal(I.__view(w.position).ready, false, "figures older than a minute");
});

test("a trailing close confirmed by the independent re-read waits for the agent like any rule's close", async () => {
  for (const [answer, held] of [[{ action: "defer", minutes: 5, floor_pnl_pct: 1.5, reason: "x" }, true], [null, false]]) {
    reset({ trailRereadShadowMode: "enforce" });
    await mode("on");
    h.rereadMs = 700;
    const w = open({ pnl: 6 });
    // The question goes out at the first breach; the re-read is back before its answer.
    h.answer = (o) => (isUrgent(o) ? (answer ? { after: 2500, json: answer } : { after: 3_600_000, json: {} }) : { action: "hold", reason: "x" });
    await ticks(4);
    w.pnl = 4.7; w.bin -= 1; // under peak − 1 pp, no overshoot of 0.5 pp
    await tick(); await flush();
    const breach = Date.now();
    await advance(1500, 100);
    assert.ok(w.row().agent_window, "the re-read confirmed, the close waits");
    assert.equal(closes().length, 0);
    await advance(2500, 100);
    if (held) { assert.equal(w.row().agent_deferral?.family, "trailing_tp"); assert.equal(closes().length, 0); } else {
      await advance(10_000, 250);
      assert.equal(closes().length, 1);
      assert.ok(closes()[0].at - breach <= 1500 + 12_500);
      assert.match(closes()[0].args.reason, /^Trailing TP/);
    }
  }
});

test("bounds hold end to end: random defer answers never outlast the limits by more than a tick, whatever restarts and top-ups do", async () => {
  const seen = { floor: 0, expired: 0, recovered: 0, capital_change: 0 };
  for (let seed = 1; seed <= WALKS; seed++) {
    reset({ takeProfitPct: 9 });
    await mode("on");
    const R = rng(seed * 15_485_863);
    h.answer = (o, data) => (isUrgent(o) ? { after: Math.round(R() * 5000), json: { action: "defer", minutes: R() < 0.6 ? 1 + R() * 2 : 1 + R() * 90, floor_pnl_pct: data.you_may.lowest_floor_pnl_pct, reason: "x" } } : { action: "hold", reason: "x" });
    const w = open({ pnl: seed % 2 ? -20 : 7 });
    let last = null;
    for (let i = 0; i < 360 && !w.row().closed; i++) {
      const mv = Math.round((R() - 0.5) * 3);
      w.bin += mv; w.pnl = Math.round((w.pnl + mv * 0.5) * 100) / 100;
      if (R() < 0.004) { w.net = Math.round(w.net * 1.5 * 1e4) / 1e4; w.pnl = Math.round((w.pnl / 1.5) * 100) / 100; }
      if (R() < 0.01) { I._closeRunnerForTest.stop(); I._agentHooksForTest.forget(w.position); }
      const d = w.row().agent_deferral;
      await tick(); await flush();
      const t = Date.now();
      if (d && !w.row().closed && w.row().agent_deferral?.id === d.id && !w.row().capital_rebase_pending) {
        assert.ok(t <= Date.parse(d.until) + 5_000, `seed ${seed}: outlived its end`);
        assert.ok(w.pnl > d.floor_pnl_pct || w.row().agent_deferral.limit_doubt_at, `seed ${seed}: open at ${w.pnl} under ${d.floor_pnl_pct}`);
      }
      last = w.row().agent_deferral ?? last;
      await advance(5000, 2500);
    }
    const a = w.row().agent_history;
    for (const x of a?.deferrals ?? []) {
      if (x.ended_by in seen) seen[x.ended_by]++;
      assert.ok(x.minutes <= (x.class === "stop" ? 10 : 30) + 0.01, JSON.stringify(x));
      assert.ok(x.floor_pnl_pct >= (x.class === "stop" ? -26.5 : -22.5), JSON.stringify(x));
      assert.ok(x.grant_pnl_pct - x.floor_pnl_pct <= (x.class === "stop" ? 4 : 3) + 0.02, JSON.stringify(x));
    }
    const b = w.row().agent_budget;
    if (b) { assert.ok(b.stop_count <= 1 && b.minutes_used <= 90.1); for (const n of Object.values(b.soft_count)) assert.ok(n <= 2); }
  }
  for (const [k, n] of Object.entries(seen)) assert.ok(n > 0, `${k}: ${JSON.stringify(seen)}`);
});
