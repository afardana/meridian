// End to end: the real core, context builder and schema; every port is a fake (fake clock, fake
// model, a small runner that follows the contract). No network, no model, no database.
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AGENT_LIMITS, AGENT_TIMING, createPositionAgent, movedSince } from "../position-agent.js";
import { deferBounds, publicProvider } from "../position-agent-ports.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const T0 = Date.parse("2026-12-28T05:00:00Z");
const flush = async () => { for (let i = 0; i < 4; i++) await new Promise((r) => setImmediate(r)); };
const config = (over = {}) => ({ mode: "on", onHold: true, stopWindowMs: 5_000, softWindowMs: 12_000, stop: { maxMin: 10, maxLossPp: 4, maxCount: 1, maxOpen: 1 }, soft: { maxMin: 30, maxLossPp: 3, maxCount: 2 }, maxTotalMin: 90, heartbeatMin: 0, movePp: 3, moveBins: 8, maxConcurrent: 4, ...over });

/** ask(o, n) returns a value, an Error, or { after: ms, text | error }. */
function harness(t, { cfg = {}, n = 1, ask = () => '{"action":"hold","reason":"quiet"}', deps = {} } = {}) {
  mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: T0 });
  const h = { cfg: config(cfg), rows: [], asks: [], submits: [], logs: [], alerts: [], draining: false, running: 0, peak: 0, positions: new Map(), first: new Map(), readingEvery: 15_000 };
  for (let i = 1; i <= n; i++) h.positions.set(`Position${i}`, { pnl: 1, bin: -550, held: false, hands_off: false, ready: true, suspect: false, seq: 1, capital: i });
  const store = { insert: (r) => h.rows.push(r), start() {}, stop() {}, flush: async () => {} };
  h.agent = createPositionAgent({
    store, random: () => 0.5, now: Date.now, config: () => h.cfg, isDraining: () => h.draining, notify: (x) => h.alerts.push(x), log: (_c, l) => h.logs.push(l),
    listOpenPositions: () => [...h.positions].map(([position, p]) => ({ position, pair: `${position}-SOL`, held: p.held, hands_off: p.hands_off, capital_sol: p.capital })),
    getView: (a) => {
      const p = h.positions.get(a);
      return p && { agent_seq: p.seq, row: { pool: `Pool${a}`, amount_sol: p.capital }, reading: { position: a, pool: `Pool${a}`, pair: `${a}-SOL`, pnl_pct: p.pnl, active_bin: p.bin, lower_bin: -588, upper_bin: -519, bin_step: 100, in_range: true, fee_x_amount_raw: 0, fee_y_amount_raw: p.fees ?? 0 },
        reading_at: Math.floor(Date.now() / h.readingEvery) * h.readingEvery, ready: p.ready, suspect: p.suspect, owner: "bot", held: p.held, hands_off: p.hands_off, grace_min_left: 0, rules: [], deferral: { levels: { stop_loss: -22.5 }, stop_loss_pct: -22.5, ...(p.deferral ?? { active: null, stop_left: 1, soft_left: {}, minutes_left: 90 }) }, pool: null,
        proof: p.proof ?? { ok: true, why: null, pnl: p.pnl, plain: p.pnl, explained: true }, claim_worth_it: (p.fees ?? 0) > 0 };
    },
    tickRing: () => [], candles: async () => [],
    ask: (o) => {
      h.asks.push({ ...o, at: Date.now(), data: JSON.parse(o.user.slice(6)) });
      h.running++; h.peak = Math.max(h.peak, h.running);
      let r; try { r = ask(o, h.asks.length, h); } catch (e) { r = e; }
      const p = new Promise((res, rej) => {
        const done = (v) => { h.running--; v instanceof Error ? rej(v) : res({ text: v, model: "gateway/default" }); };
        if (r && typeof r === "object" && "after" in r) { if (r.after !== Infinity) setTimeout(() => done(r.error ?? r.text), r.after); } else done(r);
      });
      return p;
    },
    // The runner of the contract, reduced to what the core depends on.
    submitAgentDecision: async (d) => {
      h.submits.push({ ...d, at: Date.now() });
      const p = h.positions.get(d.position);
      if (!p) return { accepted: false, why: "closed" };
      if (d.agent_seq !== p.seq) return { accepted: false, why: "agent_seq changed" };
      const first = h.first.get(d.position);
      if (d.action !== "close") { h.first.delete(d.position); return { accepted: true, effect: d.action }; }
      if (first && d.decision_id !== first.id && d.asked_at >= first.answered && d.answered_at >= first.from && d.answered_at <= first.to) { h.first.delete(d.position); h.closed = d.position; h.positions.delete(d.position); return { accepted: true, executed: true, closed: h.completes !== false }; }
      const from = d.answered_at + 45_000, to = d.answered_at + 90_000;
      h.first.set(d.position, { id: d.decision_id, answered: d.answered_at, from, to });
      return { accepted: false, why: "second_look_required", retry: { not_before: from, not_after: to } };
    },
    ...deps,
  });
  h.advance = async (ms, step = 250) => { await flush(); for (let x = 0; x < ms; x += step) { mock.timers.tick(Math.min(step, ms - x)); await flush(); } };
  h.fire = (kind, position = "Position1", over = {}) => h.agent.notifyAgentTrigger({ position, kind, urgent: false, at: Date.now(), reading: { pnl_pct: h.positions.get(position)?.pnl, active_bin: h.positions.get(position)?.bin, in_range: true }, ...over });
  h.breach = (episode = "e1", over = {}, exit = {}) => h.fire(over.kind ?? "rule_breach", over.position ?? "Position1", { urgent: true, episode, exit: { action: "STOP_LOSS", family: "stop_loss", class: "stop", threshold_pct: -22.5, ...exit }, window_until: null, ...over });
  h.agent.start();
  t.after(() => { h.agent.stop(); mock.timers.reset(); });
  return h;
}
const DEFER = '{"action":"defer","minutes":5,"floor_pnl_pct":-25,"reason":"buyers are back"}';
const CLOSE = '{"action":"close","reason":"liquidity is leaving"}';
const LET = '{"action":"let_rule_act","reason":"still falling"}';
const HOLD = '{"action":"hold","reason":"quiet"}';

test("a breach is asked at once and the deferral reaches the runner in the contract's shape", async (t) => {
  const h = harness(t, { ask: () => ({ after: 2_000, text: DEFER }) });
  h.positions.get("Position1").pnl = -22.8;
  h.breach();
  await h.advance(2_500, 1);
  assert.equal(h.asks.length, 1);
  assert.equal(h.asks[0].at, T0 + 1);
  assert.equal(h.asks[0].urgent, true); assert.equal(h.asks[0].effort, "none"); assert.equal(h.asks[0].noCache, true); assert.equal(h.asks[0].role, "MANAGER");
  assert.equal(h.asks[0].timeoutMs, 9_499); // stop window 5 s + earliest confirmation 5 s − 0.5 s
  assert.deepEqual(h.asks[0].data.you_may, { actions: ["let_rule_act", "defer"], max_minutes: 10, lowest_floor_pnl_pct: -26.5 });
  const { decision_id, at, ...d } = h.submits[0];
  assert.match(decision_id, /^pa-[0-9a-f-]{36}$/);
  assert.deepEqual(d, { position: "Position1", agent_seq: 1, action: "defer", family: "stop_loss", episode: "e1", minutes: 5, floor_pnl_pct: -25, reason: "buyers are back", model: "gateway/default", asked_at: T0 + 1, answered_at: T0 + 2_001, pnl_shown_pct: -22.8, lane: "urgent" });
  const r = h.rows[0];
  assert.deepEqual([r.outcome, r.action, r.accepted, r.latency_ms, r.provider, r.trigger_kind, r.family, r.context], ["answered", "defer", true, 2_000, "gateway", "rule_breach", "stop_loss", null]);
  assert.match(r.context_hash, /^[0-9a-f]{16}$/);
});

test("let_rule_act at a breach is submitted and journalled under that name; close is not an answer there", async (t) => {
  const h = harness(t, { ask: () => (h.asks.length === 1 ? LET : CLOSE) });
  h.positions.get("Position1").pnl = -22.8;
  h.breach();
  await h.advance(500);
  h.breach("e2");
  await h.advance(500);
  assert.deepEqual(h.submits.map((x) => x.action), ["let_rule_act"]);
  assert.deepEqual(h.rows.map((r) => [r.action, r.outcome]), [["let_rule_act", "answered"], [null, "unusable"]]);
});

test("one question per breach: repeats and the confirmed window of the same episode ask nothing, the window only sharpens the deadline", async (t) => {
  const h = harness(t, { ask: () => ({ after: 8_000, text: DEFER }) });
  h.positions.get("Position1").pnl = -22.8;
  for (let i = 0; i < 20; i++) h.breach();
  await h.advance(1_000);
  h.breach("e1", { kind: "window_open", window_until: Date.now() + 5_000 });
  await h.advance(4_000);
  assert.equal(h.rows.length, 0);
  await h.advance(1_000); // 0.5 s before the window ends
  assert.equal(h.rows[0].outcome, "late");
  await h.advance(5_000); // the late answer arrives: nothing happens
  assert.equal(h.asks.length, 1); assert.equal(h.submits.length, 0); assert.equal(h.rows.length, 1);
  h.breach("e1", { kind: "window_open", window_until: Date.now() + 5_000 });
  await h.advance(1_000);
  assert.equal(h.asks.length, 1);
  h.breach("e2");
  await h.advance(100);
  assert.equal(h.asks.length, 2);
});

test("a breach replaces a running standard look; the urgent question does not wait for its slot", async (t) => {
  const h = harness(t, { cfg: { maxConcurrent: 1 }, ask: (o) => (o.urgent ? DEFER : { after: 15_000, text: CLOSE }) });
  h.positions.get("Position1").pnl = -22.8;
  h.fire("operator_change");
  await h.advance(3_500);
  assert.equal(h.asks.length, 1);
  h.breach();
  await h.advance(300);
  assert.equal(h.asks.length, 2);
  assert.equal(h.asks[0].signal.aborted, true);
  await h.advance(20_000);
  assert.deepEqual(h.submits.map((x) => x.action), ["defer"]); // the old look's "close" never arrives
  assert.deepEqual(h.rows.map((r) => r.outcome).sort(), ["answered", "dropped"]);
});

test("nothing is asked when nothing could be granted", async (t) => {
  const h = harness(t);
  const p = h.positions.get("Position1"); p.pnl = -22.8;
  p.deferral = { active: null, stop_left: 0, soft_left: {}, minutes_left: 90 };
  h.breach("a");
  await h.advance(500);
  p.deferral = { active: null, stop_left: 1, soft_left: { trailing_tp: 0 }, minutes_left: 90 };
  h.breach("b", {}, { family: "trailing_tp", class: "soft", threshold_pct: 3 });
  await h.advance(500);
  h.breach("c", {}, { family: "tvl_floor", class: null });
  h.breach("d", {}, { class: "never" });
  p.ready = false; h.breach("e"); await h.advance(500); p.ready = true;
  p.hands_off = true; h.breach("f"); await h.advance(500); p.hands_off = false;
  p.held = true; h.cfg.onHold = false; h.breach("g"); await h.advance(500);
  assert.equal(h.asks.length, 0);
});

test("trigger storm: 1,000 triggers become one look with the merged reasons, after the debounce", async (t) => {
  const h = harness(t);
  for (let i = 0; i < 1_000; i++) h.fire(["grace_end", "flow_count", "capital_change"][i % 3]);
  await h.advance(2_500);
  assert.equal(h.asks.length, 0);
  await h.advance(1_000);
  assert.equal(h.asks.length, 1);
  assert.deepEqual(h.asks[0].data.woken_by, ["grace_end", "flow_count", "capital_change"]);
  h.fire("flow_count");
  await h.advance(100_000, 1_000);
  assert.equal(h.asks.length, 1); // ≤ 1 standard look per position in 3 min
  await h.advance(90_000, 1_000);
  assert.equal(h.asks.length, 2);
});

test("movement counts from the last look, not from the last tick", async (t) => {
  const h = harness(t);
  const p = h.positions.get("Position1");
  h.fire("adopted");
  await h.advance(4_000); await h.advance(200_000, 5_000);
  assert.equal(h.asks.length, 1);
  p.pnl = 3.9; h.fire("pnl_move"); p.bin = -543; h.fire("bin_move"); h.fire("range_edge");
  await h.advance(5_000);
  assert.equal(h.asks.length, 1);
  p.pnl = 4.1; h.fire("pnl_move");
  await h.advance(5_000);
  assert.equal(h.asks.length, 2);
  await h.advance(200_000, 5_000);
  h.fire("range_edge", "Position1", { reading: { pnl_pct: 4.1, active_bin: -543, in_range: false } }); // crossed the edge
  await h.advance(5_000);
  assert.equal(h.asks.length, 3);
  assert.equal(movedSince({ pnl: 0, bin: 0, binStep: 20 }, { pnl_pct: 0, active_bin: 39 }, h.cfg), false); // 39 bins of step 20 = 7.8
  assert.equal(movedSince({ pnl: 0, bin: 0, binStep: 20 }, { pnl_pct: 0, active_bin: 40 }, h.cfg), true);
});

for (const completes of [true, false]) test(`the decision feed hears whether a close completed (${completes})`, async (t) => {
  const heard = [];
  const h = harness(t, { ask: () => CLOSE, deps: { onDecision: (r) => heard.push([r.action, r.executed, r.closed]) } });
  h.completes = completes;
  h.fire("giveback");
  await h.advance(70_000, 1_000);
  assert.deepEqual(heard, [["close", false, false], ["close", true, completes]]);
});

test("two looks: the second is separate, on a fresh reading, inside the runner's window, and only then the close runs", async (t) => {
  const h = harness(t, { ask: () => CLOSE });
  h.fire("giveback");
  await h.advance(4_000);
  assert.equal(h.submits.length, 1); assert.equal(h.closed, undefined);
  await h.advance(43_000, 1_000);
  assert.equal(h.asks.length, 1);
  await h.advance(20_000, 1_000);
  assert.equal(h.asks.length, 2);
  assert.ok(h.asks[1].at - h.submits[0].answered_at >= 45_000 && h.asks[1].at - h.submits[0].answered_at <= 90_000);
  assert.equal(h.closed, "Position1");
  assert.notEqual(h.submits[0].decision_id, h.submits[1].decision_id);
  assert.equal(h.submits[1].confirmations, 2);
  assert.deepEqual(h.asks[1].data.your_last_looks, []); // the first answer is not mentioned
  assert.doesNotMatch(h.asks[1].user, /liquidity is leaving|second look/);
  assert.deepEqual(h.rows.map((r) => [r.look, r.executed]), [[1, false], [2, true]]);
});

test("two looks: a disagreement holds, and close is not offered again until the position has moved", async (t) => {
  const h = harness(t, { cfg: { heartbeatMin: 10 }, ask: (o, n) => (n === 1 ? CLOSE : HOLD) });
  h.fire("giveback");
  await h.advance(70_000, 1_000);
  assert.deepEqual(h.submits.map((s) => s.action), ["close", "hold"]);
  await h.advance(11 * 60_000, 5_000);
  assert.equal(h.asks.length, 3);
  assert.deepEqual(h.asks[2].data.you_may.actions, ["hold", "note"]);
  h.positions.get("Position1").pnl = -4;
  await h.advance(11 * 60_000, 5_000);
  assert.deepEqual(h.asks[3].data.you_may.actions, ["hold", "close", "note"]);
});

test("two looks: without a fresh reading in time there is no close", async (t) => {
  const h = harness(t, { ask: () => CLOSE });
  h.readingEvery = 10 ** 12;
  h.fire("giveback");
  await h.advance(120_000, 1_000);
  assert.equal(h.asks.length, 1); assert.equal(h.closed, undefined);
  assert.ok(h.logs.some((l) => /second look was not possible/.test(l)));
});

test("a breach cancels a pending second look", async (t) => {
  const h = harness(t, { ask: (o) => (o.urgent ? DEFER : CLOSE) });
  h.fire("giveback");
  await h.advance(4_000);
  h.positions.get("Position1").pnl = -22.8;
  h.breach();
  await h.advance(100_000, 1_000);
  assert.deepEqual(h.submits.map((s) => s.action), ["close", "defer"]);
});

test("limits: at most 4 calls at once, 2 of them standard; 30 questions in 10 min, urgent ones still pass", async (t) => {
  const h = harness(t, { n: 40, ask: (o) => ({ after: 1_000, text: o.urgent ? CLOSE : HOLD }) });
  for (const a of h.positions.keys()) h.fire("adopted", a);
  await h.advance(3_500);
  assert.equal(h.running, 2);
  assert.deepEqual(h.asks.map((a) => a.data.position.capital_sol), [40, 39]); // the most capital first
  for (const a of ["Position1", "Position2", "Position3"]) { h.positions.get(a).pnl = -22.8; h.breach("e", { position: a }); }
  await h.advance(250);
  assert.equal(h.running, 4);
  await h.advance(60_000, 500);
  assert.equal(h.peak, 4);
  assert.equal(h.asks.length, AGENT_LIMITS.questions);
  h.positions.get("Position9").pnl = -22.8; h.breach("e", { position: "Position9" });
  await h.advance(500);
  assert.equal(h.asks.length, AGENT_LIMITS.questions + 1);
  await h.advance(10 * 60_000, 2_000);
  assert.equal(h.asks.filter((a) => !a.urgent).length, 40); // the rest is asked once the window has room
});

test("limits: a flapping breach is asked at most 12 times in 10 min per position", async (t) => {
  const h = harness(t, { ask: () => LET });
  h.positions.get("Position1").pnl = -22.8;
  for (let i = 0; i < 40; i++) { h.breach(`e${i}`); await h.advance(1_000); }
  assert.equal(h.asks.length, AGENT_LIMITS.urgentPerPosition);
  assert.equal(h.rows.filter((r) => r.outcome === "not_asked" && r.why_not === "question limit").length, 28);
});

test("a call that never ends gives its slot back at its deadline", async (t) => {
  const h = harness(t, { n: 6, ask: () => ({ after: Infinity }) });
  for (const a of ["Position1", "Position2"]) h.fire("adopted", a);
  await h.advance(3_500);
  assert.equal(h.agent.status().in_flight, 2);
  await h.advance(21_000, 1_000);
  assert.equal(h.agent.status().in_flight, 0);
  assert.deepEqual(h.rows.map((r) => r.outcome), ["late", "late"]);
});

test("five unusable answers in a row: 10 min pause, one alert, no window offered, then it goes on", async (t) => {
  const h = harness(t, { n: 9, ask: (o, n) => (n <= 5 ? "I would hold." : HOLD) });
  for (let i = 1; i <= 5; i++) h.fire("adopted", `Position${i}`);
  await h.advance(5_000);
  assert.equal(h.asks.length, 5); assert.equal(h.submits.length, 0);
  assert.equal(h.alerts.length, 1); assert.match(h.alerts[0], /paused for 10 min/);
  assert.equal(h.agent.urgentAvailable(), false);
  h.positions.get("Position6").pnl = -22.8; h.breach("e", { position: "Position6" }); h.fire("adopted", "Position7");
  await h.advance(9 * 60_000, 5_000);
  assert.equal(h.asks.length, 5);
  await h.advance(61_000, 1_000);
  assert.equal(h.agent.urgentAvailable(), true);
  h.fire("adopted", "Position7");
  await h.advance(4_000);
  assert.equal(h.submits.length, 1); assert.equal(h.alerts.length, 1);
});

test("no provider: 2 min without questions; a missed urgent deadline is not an outage", async (t) => {
  const h = harness(t, { n: 3, ask: (o, n) => (n === 1 ? new Error("401 credentials") : { after: 60_000, text: HOLD }) });
  h.fire("adopted");
  await h.advance(4_000);
  assert.equal(h.rows[0].outcome, "failed"); assert.equal(h.agent.urgentAvailable(), false);
  await h.advance(120_000, 1_000);
  assert.equal(h.agent.urgentAvailable(), true);
  h.positions.get("Position1").pnl = -22.8;
  for (let i = 0; i < 5; i++) { h.breach(`e${i}`); await h.advance(10_000); }
  assert.equal(h.agent.urgentAvailable(), true);
  assert.equal(h.rows.filter((r) => r.outcome === "late").length, 5);
});

test("three standard looks in a row without an answer in time pause for 2 min", async (t) => {
  const h = harness(t, { n: 3, ask: () => new Error("no time left") });
  for (const a of h.positions.keys()) h.fire("adopted", a);
  await h.advance(5_000);
  assert.equal(h.agent.status().pause_reason, "3 questions in a row without an answer in time");
  assert.equal(h.alerts.length, 0);
});

test("shadow asks and journals both looks but submits nothing", async (t) => {
  const h = harness(t, { cfg: { mode: "shadow" }, ask: (o) => (o.urgent ? DEFER : CLOSE) });
  h.fire("giveback");
  await h.advance(70_000, 1_000);
  h.positions.get("Position1").pnl = -22.8; h.breach();
  await h.advance(1_000);
  assert.equal(h.submits.length, 0);
  assert.deepEqual(h.rows.map((r) => [r.action, r.look, r.mode, r.accepted, r.why_not]), [["close", 1, "shadow", false, "shadow"], ["close", 2, "shadow", false, "shadow"], ["defer", null, "shadow", false, "shadow"]]);
});

for (const [name, change] of [["off", (h) => { h.cfg.mode = "off"; h.agent.onModeChange("off"); }], ["shadow", (h) => { h.cfg.mode = "shadow"; h.agent.onModeChange("shadow"); }], ["draining", (h) => { h.draining = true; }], ["stopped", (h) => h.agent.stop()]]) {
  test(`mode changes while a question runs (${name}): the answer is dropped`, async (t) => {
    const h = harness(t, { ask: () => ({ after: 2_000, text: DEFER }) });
    h.positions.get("Position1").pnl = -22.8;
    h.breach();
    await h.advance(1_000);
    change(h);
    await h.advance(5_000);
    assert.equal(h.asks.length, 1); assert.equal(h.submits.length, 0);
    assert.equal(h.rows[0].outcome, "dropped");
    h.breach("later"); h.fire("adopted");
    await h.advance(5_000);
    assert.equal(h.asks.length, name === "shadow" ? 3 : 1);
    assert.equal(h.submits.length, 0);
  });
}

test("off: triggers and the heartbeat do nothing at all", async (t) => {
  const h = harness(t, { n: 5, cfg: { mode: "off", heartbeatMin: 1 } });
  h.breach(); h.fire("adopted");
  await h.advance(10 * 60_000, 10_000);
  assert.deepEqual([h.asks.length, h.rows.length, h.logs.length, h.agent.status().queued], [0, 0, 0, 0]);
  assert.equal(h.agent.dailySummary(), null);
});

test("volume: 5 quiet positions with a 10 min heartbeat are 30 questions an hour; every nonce is different", async (t) => {
  const h = harness(t, { n: 5, cfg: { heartbeatMin: 10 } });
  h.positions.get("Position5").hands_off = true;
  await h.advance(3_600_000, 10_000);
  const quiet = h.asks.length;
  assert.ok(quiet >= 4 * 5 && quiet <= 4 * 6, String(quiet));
  h.positions.get("Position5").hands_off = false;
  await h.advance(3_600_000, 10_000);
  assert.ok(h.asks.length - quiet >= 5 * 5 && h.asks.length - quiet <= 5 * 6 + 1, String(h.asks.length - quiet));
  assert.equal(new Set(h.asks.map((a) => a.data.nonce)).size, h.asks.length);
  assert.ok(h.asks.every((a) => (a.system.length + a.user.length) / 3 < 14_000));
  const d = h.agent.dailySummary();
  assert.equal(d.decisions, h.asks.length); assert.equal(d.hold, h.asks.length); assert.equal(d.invalid, 0);
});

test("hostile or broken inputs never throw into the caller; broken ports read as nothing", async (t) => {
  const h = harness(t);
  for (const x of [undefined, null, 5, "x", {}, { position: 7, kind: "adopted" }, { position: "Position1", kind: "nope" }, { position: "Position1", kind: "rule_breach" }, { position: "Position1", kind: "rule_breach", exit: null, episode: {} }]) h.agent.notifyAgentTrigger(x);
  await h.advance(5_000);
  assert.equal(h.asks.length, 0);
  h.agent.stop(); // before the mock clock is replaced: its timers belong to this one
  const boom = () => { throw new Error("broken"); };
  for (const key of ["getView", "tickRing", "candles", "log", "notify", "isDraining", "listOpenPositions", "submitAgentDecision", "ask", "config"]) {
    mock.timers.reset();
    const g = harness(t, { deps: { [key]: boom } });
    g.breach(); g.fire("adopted");
    await g.advance(8_000);
    assert.equal(g.closed, undefined, key);
    g.agent.stop();
  }
});

test("a trigger costs no model, view or context work in the caller", async (t) => {
  let views = 0;
  const h = harness(t, { deps: { getView: () => { views++; return null; } } });
  h.breach(); h.fire("adopted");
  assert.equal(views, 0); assert.equal(h.asks.length, 0);
  await h.advance(5_000);
  assert.equal(h.asks.length, 0); // closed meanwhile
});

test("the clock jumps forward while a later look is scheduled: an urgent question still goes out at once", async (t) => {
  let jump = 0;
  const h = harness(t, { ask: () => ({ after: 100, text: LET }), deps: { now: () => Date.now() + jump } });
  h.fire("operator_change"); // debounced: its timer is due in 3 s
  await h.advance(100, 10);
  jump = 60_000;
  h.breach();
  await h.advance(20, 1);
  assert.equal(h.asks.filter((a) => a.urgent).length, 1);
});

test("stop leaves no timer behind and start works again", async (t) => {
  const h = harness(t, { n: 2, ask: () => ({ after: Infinity }) });
  h.fire("adopted"); await h.advance(3_500);
  h.agent.stop(); h.agent.stop();
  const before = h.asks.length;
  await h.advance(60_000, 5_000);
  assert.equal(h.asks.length, before); assert.equal(h.agent.status().in_flight, 0);
  h.agent.start(); h.agent.start();
  h.fire("adopted", "Position2"); await h.advance(3_500);
  assert.equal(h.asks.length, before + 1);
});

test("why rows come from the journal, else from memory", async (t) => {
  const h = harness(t);
  h.fire("adopted"); await h.advance(4_000);
  const [r] = await h.agent.recentDecisions("Position1", 3);
  assert.deepEqual(r, { at: h.asks[0].at, action: "hold", family: null, reason: "quiet", valid: true, executed: false, refused_why: null, pnl_shown_pct: 1, model: "gateway/default", latency_ms: 0 });
  assert.deepEqual(await h.agent.recentDecisions("unknown"), []);
});

test("defer bounds: what the gate grants on that reading, refused without room", () => {
  const c = config();
  const view = (pnl, deferral = {}) => ({ reading: { pnl_pct: pnl }, deferral: { levels: { stop_loss: -22.5 }, stop_loss_pct: -22.5, ...deferral } });
  const stop = { family: "stop_loss", class: "stop", threshold_pct: -22.5 };
  assert.equal(deferBounds(view(-22.6), stop, c).minFloorPnlPct, -26.5); // threshold − 4, not reading − 4
  assert.equal(deferBounds(view(-26.2), stop, c), null); // 0.3 pp of room
  assert.equal(deferBounds(view(3), { family: "trailing_tp", class: "soft", threshold_pct: 3.1 }, c).minFloorPnlPct, 0);
  assert.equal(deferBounds(view(3, { minutes_left: 4 }), { family: "trailing_tp", class: "soft" }, c).maxMinutes, 4);
  assert.equal(deferBounds(view(-20.5), { family: "trailing_tp", class: "soft" }, c).minFloorPnlPct, -22.5); // never under the stop
  assert.equal(deferBounds(view(-19, { levels: { young_stop: -18, stop_loss: -20 }, stop_loss_pct: -20 }), { family: "young_stop", class: "stop" }, c).minFloorPnlPct, -20); // the next deeper stop
  assert.equal(deferBounds(view(4, { floors: { soft: 2.5, stop: null } }), { family: "trailing_tp", class: "soft" }, c).minFloorPnlPct, 2.5); // an earlier limit stays
  for (const x of [deferBounds(view(null), stop, c), deferBounds(view(-22.6, { minutes_left: 0 }), stop, c), deferBounds(view(-22.6), { ...stop, class: "x" }, c), deferBounds(view(-22.6), stop, config({ stop: { maxMin: 0, maxLossPp: 4, maxCount: 1 } }))]) assert.equal(x, null);
});

test("the bounds offered are exactly what the gate grants, over random rows and settings", async () => {
  const G = await import("../position-agent-gate.js");
  let seed = 7; const R = () => { seed = (seed * 48271) % 2147483647; return seed / 2147483647; };
  let granted = 0, refused = 0;
  for (let i = 0; i < 4000; i++) {
    const cfg = G.positionAgentConfig({ positionAgentMode: "on", positionAgentStopDeferMaxLossPp: 0.5 + R() * 6, positionAgentSoftDeferMaxLossPp: 0.5 + R() * 6 });
    const stopLossPct = R() < 0.1 ? null : -10 - R() * 20;
    const levels = { ...(stopLossPct != null ? { stop_loss: stopLossPct } : {}), ...(R() < 0.4 ? { young_stop: -5 - R() * 25 } : {}), ...(R() < 0.3 ? { hold_limit: -20 - R() * 15 } : {}) };
    const [family, cls] = R() < 0.5 ? [Object.keys(levels)[Math.floor(R() * Object.keys(levels).length)] ?? "stop_loss", "stop"] : ["trailing_tp", "soft"];
    const pnl = Math.round((cls === "stop" ? (levels[family] ?? -20) - R() * 5 : R() * 30 - 25) * 100) / 100;
    const now = 1_800_000_000_000, started = now - R() * 20 * 60_000;
    const floors = { stop: null, soft: R() < 0.3 ? pnl - R() * 4 : null };
    const running = R() < 0.3 && cls === "soft" ? { id: "d", family, class: cls, started_at: new Date(started).toISOString(), until: new Date(now + 60_000).toISOString(), floor_pnl_pct: pnl - 1, grant_pnl_pct: pnl, exit: {} } : undefined;
    const row = { agent_seq: 1, agent_deferral: running, agent_budget: { stop_count: 0, soft_count: {}, minutes_used: R() * 95, floors } };
    const left = cfg.maxTotalMin - row.agent_budget.minutes_used - (running ? (now - started) / 60_000 : 0);
    const b = deferBounds({ reading: { pnl_pct: pnl }, deferral: { levels, stop_loss_pct: stopLossPct, floors, stop_left: 1, soft_left: { trailing_tp: 1 }, minutes_left: Math.max(0, left) } }, { family, class: cls }, cfg);
    const g = G.grantDeferral(row, { family, exit: { action: "X", family } }, { decision_id: "x", minutes: 999, floor_pnl_pct: -99 }, { pnl_pct: pnl, trusted: true }, cfg, now, { levels, stopLossPct });
    if (left >= 1) assert.equal(!!b, g.granted, JSON.stringify({ i, b, why: g.why }));
    if (!g.granted) { refused++; continue; }
    granted++;
    assert.equal(b.minFloorPnlPct, g.deferral.floor_pnl_pct, `${i}`);
    assert.ok(Math.abs(b.maxMinutes - g.deferral.minutes) <= 0.011, `${i}: ${b.maxMinutes} ${g.deferral.minutes}`);
  }
  assert.ok(granted > 1000 && refused > 200, `${granted} ${refused}`);
});

test("a look at a reading that is not proven: told so, close and claim not offered; the judged figure after a withdrawal", async (t) => {
  const h = harness(t, { ask: () => HOLD });
  const p = h.positions.get("Position1");
  p.fees = 0.5;
  for (const [proof, want] of [[{ ok: false, why: "settling", pnl: 1, plain: 1, explained: null }, ["hold", "note"]], [{ ok: true, why: null, pnl: -9, plain: -27, explained: true }, ["hold", "close", "claim", "note"]]]) {
    p.proof = proof; p.pnl = proof.plain;
    h.asks.length = 0;
    h.fire("operator_change");
    await h.advance(200_000, 1000);
    const { data } = h.asks[0];
    assert.deepEqual(data.you_may.actions, want);
    assert.equal(data.reading_proof, proof.ok ? "ok" : "settling");
    assert.equal(data.pnl_move_explained_by_price, proof.explained);
    assert.equal(data.money.pnl_pct, proof.pnl);
    assert.equal(data.money.pnl_pct_on_remaining_capital, proof.pnl === proof.plain ? undefined : proof.plain);
    assert.equal(h.submits.at(-1).pnl_shown_pct, proof.pnl);
  }
});

test("provider names: whatever follows gateway is never stored or shown", () => {
  assert.deepEqual(publicProvider("gateway/some-real-id"), { provider: "gateway", model: "gateway/default" });
  assert.equal(publicProvider("claude-cli/claude-sonnet-5-6").provider, "claude");
  assert.deepEqual(publicProvider("some-real-id"), { provider: "last-resort", model: "last-resort" });
  assert.deepEqual(publicProvider(null), { provider: null, model: null });
});

// ── Source guards ──
const FILES = { "untrusted-text.js": ["./market-pnl.js"], "position-agent-schema.js": ["./untrusted-text.js"], "position-agent-context.js": ["node:crypto", "./untrusted-text.js"], "position-agent-ports.js": ["./position-agent-gate.js"], "position-agent.js": ["node:crypto", "./position-agent-ports.js", "./position-agent-context.js", "./position-agent-schema.js", "./straddle-decision.js", "./untrusted-text.js", "./db/agent-decision-store.js"], "db/agent-decision-store.js": ["node:fs", "./pool.js", "../repo-root.js"] };
const src = (f) => fs.readFileSync(path.join(ROOT, f), "utf8");

test("guard: the modules import only what they are meant to (nothing that can act, no config, no state)", () => {
  for (const [f, allowed] of Object.entries(FILES)) {
    const got = [...src(f).matchAll(/^import[^;]*?from "([^"]+)";/gms)].map((m) => m[1]);
    assert.deepEqual(got.sort(), [...allowed].sort(), f);
    assert.doesNotMatch(src(f), /import\(|require\(|process\.env|\bfetch\(/, f);
  }
});

test("guard: every timer goes through the tracked helper or has a stop", () => {
  const s = src("position-agent.js");
  assert.equal(s.match(/setTimeout\(/g).length, 1); // inside later()
  assert.equal(s.match(/setInterval\(/g).length, 1);
  assert.match(s, /clearInterval\(heartbeatTimer\)/);
  assert.match(s, /for \(const t of \[\.\.\.timers\]\) cancelTimer\(t\)/);
  assert.equal(src("db/agent-decision-store.js").match(/setInterval\(/g).length, 1);
  assert.match(src("db/agent-decision-store.js"), /clearInterval\(timer\)/);
  for (const f of ["position-agent-context.js", "position-agent-schema.js", "position-agent-ports.js", "untrusted-text.js"]) assert.doesNotMatch(src(f), /set(Timeout|Interval|Immediate)/, f);
});

test("guard: no private name in these files (patterns from an untracked local list, when there is one)", (t) => {
  const list = process.env.MERIDIAN_PRIVATE_NAMES_FILE || path.join(ROOT, ".private-names");
  const files = [...Object.keys(FILES), "db/migrations/011_agent_decisions.sql", "docs/experiments/position-agent.md", "scripts/experiments/position-agent-table.js"];
  for (const f of files) assert.doesNotMatch(src(f), /https?:\/\/|gateway\/(?!default|<|\*)[a-z0-9]/i, f);
  if (!fs.existsSync(list)) return t.diagnostic("no local list of private names: only the generic patterns were checked");
  const names = fs.readFileSync(list, "utf8").split("\n").map((x) => x.trim().toLowerCase()).filter(Boolean);
  for (const f of files) for (const n of names) assert.ok(!src(f).toLowerCase().includes(n), `${f} names something private`);
});

test("the timing constants agree with the contract", () => {
  assert.ok(AGENT_TIMING.secondLookMinMs >= 45_000 && AGENT_TIMING.secondLookMaxMs <= 90_000);
  assert.ok(AGENT_TIMING.standardBudgetMs <= 20_000);
  assert.ok(AGENT_TIMING.standardCooldownMs === 180_000);
});
