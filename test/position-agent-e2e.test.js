// The integrated position agent end to end (plan 20): test/agent-harness.js runs the real index.js wiring.
import { h, I, S, K, config, open, tick, ticks, advance, flush, reset, closes, mode, settle, T0, holdOverrideActive } from "./agent-harness.js";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const defer = (minutes, floor, reason = "sellers are done") => ({ action: "defer", minutes, floor_pnl_pct: floor, reason });
const isUrgent = (o) => o.urgent === true;
beforeEach(() => reset());

test("mode off: no question, no field, no timer; stops close on the second valuation", async () => {
  const w = open({ pnl: -23 });
  await tick(); await advance(5000); await tick();
  assert.equal(closes().length, 1);
  assert.equal(w.row().closed, true);
  assert.deepEqual(Object.keys(w.row()).filter((k) => k.startsWith("agent_")), []);
  assert.equal(h.asks.length, 0);
  assert.equal(h.tools.at(-1).record.agent, undefined);
});

test("mode on, model silent: a stop closes inside its 5 s window with the rule's own reason", async () => {
  assert.equal((await mode("on")).ok, true);
  const w = open({ pnl: -23 });
  h.answer = () => ({ after: 60_000, json: defer(5, -25) });
  await tick(); await advance(5000); await tick(); // confirmed here
  assert.ok(w.row().agent_window, "the close waits");
  assert.equal(closes().length, 0);
  const confirmed = Date.now();
  await advance(5250);
  assert.equal(closes().length, 1);
  assert.ok(closes()[0].at - confirmed <= 5250);
  assert.match(closes()[0].args.reason, /^Stop loss: .*no answer from the position agent in time/);
  assert.equal(h.tools.at(-1).record.agent.windows.timeouts, 1);
  await advance(60_000);
  assert.equal(closes().length, 1, "the late answer does nothing");
});

test("stop breach, 'defer 6 min, floor stop − 3 pp': held, then closed on the reading that reaches the limit", async () => {
  await mode("on");
  const w = open({ pnl: -22.9 });
  h.answer = (o) => (isUrgent(o) ? { after: 1500, json: defer(6, -25.5) } : { action: "hold", reason: "quiet" });
  await tick(); await advance(250);
  assert.equal(h.asks.filter(isUrgent).length, 1, "asked at the first breach");
  assert.deepEqual(h.asks[0].data.you_may.actions, ["let_rule_act", "defer"]);
  assert.equal(h.asks[0].data.operator_note, undefined);
  await advance(5000); await tick();
  const d = w.row().agent_deferral;
  assert.equal(d.floor_pnl_pct, -25.5);
  assert.equal(d.minutes, 6);
  await ticks(20);
  assert.equal(closes().length, 0, "100 s at the stop level without a close");
  w.bin -= 3; w.pnl = -25.6;
  await tick();
  assert.equal(closes().length, 1, "closed on that very reading");
  assert.match(closes()[0].args.reason, /^Stop loss: .*loss limit -25.5% reached/);
  const rec = closes()[0].record.agent;
  assert.ok(Math.abs(rec.deferrals[0].end_pnl_pct + 25.6) < 0.05);
  assert.deepEqual([rec.deferrals[0].family, rec.deferrals[0].ended_by, rec.deferrals[0].floor_pnl_pct], ["stop_loss", "floor", -25.5]);
  assert.ok(h.html.some((x) => /Deferred stop loss/.test(x)) && h.html.some((x) => /Deferral ended/.test(x)));
});

test("a deferral that runs out closes when the rule still applies, keeps the position when it does not; a stop is deferred once", async () => {
  await mode("on");
  const a = open({ pnl: -22.9 });
  h.answer = (o) => (isUrgent(o) ? defer(2, -26) : { action: "hold", reason: "quiet" });
  await ticks(2);
  assert.ok(a.row().agent_deferral);
  a.pnl = -18; a.bin += 5;
  await ticks(26);
  assert.equal(a.row().closed, undefined === a.row().closed ? undefined : false);
  assert.equal(a.row().agent_history.deferrals[0].ended_by, "recovered");
  a.pnl = -22.9; a.bin -= 5;
  const asked = h.asks.filter(isUrgent).length;
  await ticks(2);
  assert.equal(h.asks.filter(isUrgent).length, asked, "no second question: the one deferral is used");
  assert.equal(closes().length, 1);

  reset(); await mode("on");
  const b = open({ pnl: -22.9 });
  h.answer = (o) => (isUrgent(o) ? defer(2, -26) : { action: "hold", reason: "quiet" });
  await ticks(2);
  const until = Date.parse(b.row().agent_deferral.until);
  await ticks(26);
  assert.equal(closes().length, 1);
  assert.ok(closes()[0].at - until <= 5000, "within one tick of its end");
  assert.match(closes()[0].args.reason, /deferred 2 min/);
});

test("discretionary close of a HELD position: two agreeing looks, one close, through the position_agent stamp", async () => {
  await mode("on");
  const w = open({ pnl: 6, held: true });
  await settle();
  h.answer = () => ({ action: "close", reason: "volume is gone, stop loss likely" });
  S.setPositionInstruction(w.position, "watch it"); // wakes a look
  await ticks(4);
  assert.equal(h.asks.length, 1);
  assert.equal(closes().length, 0, "one look never closes");
  await ticks(16);
  assert.equal(h.asks.length, 2);
  assert.ok(h.asks[1].at - h.asks[0].at >= 45_000);
  assert.equal(closes().length, 1);
  const c = closes()[0];
  assert.equal(c.args.hold_override, "position_agent");
  assert.equal(c.stamp.seq, c.seq);
  assert.equal(c.done, true);
  assert.equal(w.row().hold_mode, true, "HOLD itself is not touched");
  assert.equal(w.row().agent_stamp, undefined);
  assert.match(c.args.reason, /^Position agent: closed at \+/);
  assert.doesNotMatch(c.args.reason, /stop loss/, "the model's words stay out of the reason");
  assert.equal(c.record.agent.closed_by_agent, true);
  assert.ok(h.html.some((x) => /Position agent closes/.test(x)));
  assert.equal(holdOverrideActive(w.row(), config.management, "position_agent"), false);
});

test("the decision feed tells what became of the agent's close: done, handed back, refused at its turn, or closed by another one", async () => {
  const tool = h.tool;
  const feed = () => JSON.parse(fs.readFileSync(path.join(process.env.MERIDIAN_DATA_DIR, "llm-decisions.json"), "utf8")).entries;
  try {
    for (const [result, why] of [
      [null, null],
      [{ success: false, deferred: true, error: "put off after waiting 13 s; the exit rules judge the position again" }, /put off after waiting 13 s/],
      [{ success: false, blocked: true, error: "the position changed while its close waited", reason: "the position changed while its close waited" }, /changed while its close waited/],
      [{ success: false, already_closed: true, error: "Position is already closed and recorded" }, /already closed/],
      [{ success: false, landed: true, error: "disk full" }, null], // closed on chain, only its record failed
    ]) {
      reset();
      await mode("on");
      const w = open({ pnl: 6 });
      await settle();
      h.tool = async (name, args) => {
        if (!result || name !== "close_position") return tool.call(h, name, args);
        if (result.already_closed || result.landed) S.recordClose(args.position_address, "stop loss");
        return result;
      };
      h.answer = () => ({ action: "close", reason: "volume is gone" });
      S.setPositionInstruction(w.position, "watch it");
      await ticks(22);
      const e = feed().find((x) => x.position === w.position && x.action === "close" && !/second_look/.test(x.not_executed_why ?? ""));
      assert.equal(e?.executed, why == null, JSON.stringify(e));
      if (why) assert.match(e.not_executed_why, why); else assert.equal(e.not_executed_why, null);
    }
  } finally { h.tool = tool; }
});

test("hands-off and positionAgentOnHold=false keep the agent away; a stamp of its own would not open the guard", async () => {
  await mode("on");
  const w = open({ pnl: 6, held: true });
  assert.equal(S.setPositionHandsOff(w.position, new Date(Date.now() + 3_600_000).toISOString(), Date.now()).ok, true);
  h.answer = () => ({ action: "close", reason: "x" });
  await ticks(40);
  assert.equal(h.asks.length, 0);
  assert.equal(closes().length, 0);
  const seq = S.ensureAgentSeq(w.position);
  const now = Date.now();
  const r = await I._closeRunnerForTest.submit({ decision_id: "x", position: w.position, agent_seq: seq, action: "close", family: null, episode: null, reason: "r", asked_at: now, answered_at: now, pnl_shown_pct: 6, lane: "standard" });
  assert.deepEqual([r.accepted, r.why], [false, "hands-off"]);
  S.updateAgentFields(w.position, (row) => ({ agent_stamp: { decision_id: "x", action: "close", seq: row.agent_seq, at: new Date().toISOString() } }));
  assert.equal(holdOverrideActive(w.row(), config.management, "position_agent"), false);
});

test("kill switch during a deferral: it ends at once and the rule closes from the next readings", async () => {
  await mode("on");
  const w = open({ pnl: -22.9 });
  h.answer = (o) => (isUrgent(o) ? defer(10, -26) : { action: "hold", reason: "quiet" });
  await ticks(3);
  assert.ok(w.row().agent_deferral);
  assert.equal((await mode("off")).ok, true);
  assert.equal(w.row().agent_deferral, undefined);
  await tick(); await advance(5000); await tick();
  assert.equal(closes().length, 1);
  assert.doesNotMatch(closes()[0].args.reason, /position agent/);
  const asked = h.asks.length;
  await ticks(130);
  assert.equal(h.asks.length, asked, "nothing is asked any more");
});

test("the off switch works when the settings file can not be written, and a reload does not undo it", async () => {
  await mode("on");
  const dir = path.join(process.env.MERIDIAN_DATA_DIR, "no-such-dir");
  const r = K.applyPositionAgentMode("off", { userConfigPath: path.join(dir, "user-config.json") });
  assert.deepEqual([r.applied, r.persisted], [true, false]);
  const file = path.join(process.env.MERIDIAN_DATA_DIR, "user-config.json");
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).positionAgentMode, "on");
  const { reloadScreeningThresholds } = await import("../config.js");
  reloadScreeningThresholds();
  assert.equal(config.management.positionAgentMode, "off");
  assert.equal(K.applyPositionAgentMode("off").persisted, true);
  assert.equal(K.applyPositionAgentMode("enforce").applied, false);
});

test("restart during a deferral: it is read back from the row with the same end and limit; an open window is dropped", async () => {
  await mode("on");
  const w = open({ pnl: -22.9 });
  h.answer = (o) => (isUrgent(o) ? defer(6, -25.5) : { action: "hold", reason: "quiet" });
  await ticks(3);
  const stored = JSON.parse(fs.readFileSync(path.join(process.env.MERIDIAN_DATA_DIR, "state.json"), "utf8")).positions[w.position];
  assert.deepEqual(stored.agent_deferral, w.row().agent_deferral);
  I._agentHooksForTest.forget(w.position); // the new process remembers nothing
  await ticks(3);
  assert.equal(closes().length, 0);
  w.bin -= 3; w.pnl = -25.7;
  await tick(); await advance(5000); await tick();
  assert.equal(closes().length, 1);

  const v = open({ pnl: -22.9 });
  h.answer = () => ({ after: 60_000, json: { action: "let_rule_act", reason: "x" } });
  await tick(); await advance(5000); await tick();
  assert.ok(v.row().agent_window);
  I._closeRunnerForTest.stop(); // no timer survives a restart
  S.updateAgentFields(v.position, (row) => ({ agent_window: { ...row.agent_window, boot_id: "earlier" } }));
  const before = closes().length;
  await tick(); await advance(5000);
  assert.ok(!v.row().agent_window || v.row().agent_window.boot_id !== "earlier", "dropped, the rule confirms again");
  await ticks(4);
  assert.equal(closes().length, before + 1);
});

test("shadow: questions are asked and journalled, exits and rows are those of off", async () => {
  await mode("shadow");
  const w = open({ pnl: -23 });
  h.answer = (o) => (isUrgent(o) ? defer(6, -26) : { action: "hold", reason: "quiet" });
  await tick(); await advance(5000); await tick();
  assert.equal(closes().length, 1, "closed as without the agent");
  assert.equal(h.asks.length, 1);
  assert.deepEqual(Object.keys(w.row()).filter((k) => k.startsWith("agent_")), []);
  assert.doesNotMatch(closes()[0].args.reason, /position agent/);
  const why = await I._agentHooksForTest.core().recentDecisions(w.position, 1);
  assert.equal(why[0].action, "defer");
  assert.equal(why[0].executed, false);
});

test("a deferral on a trailing exit ends when the operator tops up, and the rules decide on the new capital", async () => {
  await mode("on");
  const w = open({ pnl: 6 });
  h.answer = (o) => (isUrgent(o) ? defer(20, 1) : { action: "hold", reason: "quiet" });
  await ticks(4);
  w.pnl = 4.5;
  await ticks(2);
  assert.equal(w.row().agent_deferral?.family, "trailing_tp");
  w.net = 1.6; w.pnl = 2.8;
  await ticks(2);
  assert.equal(w.row().agent_deferral, undefined);
  assert.equal(w.row().agent_history.deferrals.at(-1).ended_by, "capital_change");
  assert.ok(h.html.some((x) => /the capital changed/.test(x)));
});

test("limits: closes per hour across the book; tripwire after five stops that ended worse than the rule", async () => {
  await mode("on");
  const w = open({ pnl: 6 });
  await settle();
  S.saveAgentBook({ closes: [1, 2, 3, 4].map((i) => Date.now() - i * 60_000) });
  h.answer = () => ({ action: "close", reason: "x" });
  await ticks(2);
  const seq = S.ensureAgentSeq(w.position), now = Date.now();
  const r = await I._closeRunnerForTest.submit({ decision_id: "l", position: w.position, agent_seq: seq, action: "close", episode: null, reason: "r", asked_at: now, answered_at: now, pnl_shown_pct: 6, lane: "standard" });
  assert.match(r.why, /4 closes per hour/);
  for (let i = 0; i < 5; i++) I._closeRunnerForTest.notePerformance({ pnl_sol: -0.25, amount_sol: 1, agent: { deferrals: [{ id: `t${i}`, class: "stop", grant_pnl_pct: -22.6, ended_by: "floor" }] } });
  assert.equal(I._closeRunnerForTest.stopTripped(), true);
  assert.equal(h.html.filter((x) => /switched themselves off/.test(x)).length, 1);
  const v = open({ pnl: -23 });
  h.asks.length = 0;
  await tick(); await advance(5000); await tick();
  assert.equal(v.row().closed, true, "the stop closes at once again");
  I._closeRunnerForTest.resetTripwire();
  assert.equal(I._closeRunnerForTest.stopTripped(), false);
});

test("/agent and /why: status for all, changes only in the private chat, off always", async () => {
  const priv = { chat: { id: 1, type: "private" }, from: { id: 1, is_bot: false } };
  const group = { chat: { id: 2, type: "group" }, from: { id: 1 } };
  assert.equal(await I.__text("/agents", priv), false);
  assert.equal(await I.__text("/agent on", group), true);
  assert.equal(config.management.positionAgentMode, "off");
  h.up = false;
  await I.__text("/agent on", priv);
  assert.equal(config.management.positionAgentMode, "off");
  assert.match(h.html.at(-1), /Not changed/);
  h.up = true;
  await I.__text("/agent on", priv);
  assert.equal(config.management.positionAgentMode, "on");
  await I.__text("/agent off", group);
  assert.equal(config.management.positionAgentMode, "off");
  open({ pnl: 1 });
  await I.__text("/why 1", priv);
  assert.match(h.html.at(-1), /No decision yet/);
  await flush();
  assert.ok(T0 > 0);
});
