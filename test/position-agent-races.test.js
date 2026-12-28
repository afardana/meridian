// Random interleavings on the integrated agent (test/agent-harness.js): agent closes, windows, deferrals, poller
// ticks, management cycles, operator closes, HOLD, hands-off, top-ups, mode switches, restarts and shutdown, with
// closes that take up to 20 s and sometimes fail. Checked after every step.
import { h, I, S, config, open, tick, advance, flush, reset, mode, settle, holdOverrideActive } from "./agent-harness.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { startDraining, _resetTxActivityForTests } from "../tx-activity.js";

const rng = (seed) => () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const SEEDS = Number(process.env.AGENT_RACE_SEEDS || 36);
const seen = { agent: 0, held: 0, limit: 0, window: 0, operator: 0, failed: 0, deferrals: 0, reread: 0, half: 0 };

for (const part of [0, 1, 2]) test(`races, part ${part + 1}: one close at most, never on hands-off, never on a changed counter, no stamp left`, async () => {
  for (let seed = part + 1; seed <= SEEDS; seed += 3) {
    const R = rng(seed * 7919);
    _resetTxActivityForTests();
    reset({ trailRereadShadowMode: "enforce", holdTakeProfitMode: R() < 0.5 ? "enforce" : "off", holdTakeProfitPct: 12, takeProfitPct: 25 });
    await mode("on");

    h.closeMs = [0, 1000, 8000, 20000][Math.floor(R() * 4)];
    const book = [open({ pnl: 3 }), open({ pnl: 8, held: true }), open({ pnl: -15 })];
    h.answer = (o, data) => {
      const after = Math.round(R() * (o.urgent ? 9000 : 15000));
      if (R() < 0.04) return { after, error: new Error("boom") };
      if (o.urgent) return { after, json: R() < 0.7 ? { action: "defer", minutes: 0.5 + R() * 40, floor_pnl_pct: Math.min(data.rule.pnl_pct_now - 0.6, data.you_may.lowest_floor_pnl_pct + R() * 2), reason: "x" } : { action: "let_rule_act", reason: "x" } };
      const may = data.you_may.actions;
      return { after, json: { action: may.includes("close") && R() < 0.7 ? "close" : R() < 0.5 ? "hold" : "note", reason: "x" } };
    };
    await settle(); // a close of the agent's own needs a quarter of an hour of explained readings
    const running = [];
    let drainedAt = Infinity;
    for (let step = 0; step < 90; step++) {
      for (const w of book) if (!w.row().closed) { const mv = Math.round((R() - 0.52) * 6); w.bin += mv; w.pnl = Math.round((w.pnl + mv * 0.8 + (R() - 0.5)) * 100) / 100; }
      const w = book[Math.floor(R() * book.length)], e = R();
      if (!w.row().closed) {
        if (e < 0.05) S.setPositionHold(w.position, w.row().hold_mode !== true, "op");
        else if (e < 0.08 && w.row().hold_mode) S.setPositionHandsOff(w.position, new Date(Date.now() + 120_000).toISOString(), Date.now());
        else if (e < 0.12) S.setPositionInstruction(w.position, `note ${step}`);
        else if (e < 0.14) { w.net = Math.round(w.net * 1.4 * 1e4) / 1e4; w.pnl = Math.round((w.pnl / 1.4) * 100) / 100; }
        else if (e < 0.155) { seen.operator++; running.push(h.tool("close_position", { position_address: w.position, reason: "manual close (/close)", operator: true })); }
        else if (e < 0.17) await mode("off");
        else if (e < 0.21) await mode("on");
        else if (e < 0.225) { I._closeRunnerForTest.stop(); for (const x of book) I._agentHooksForTest.forget(x.position); } // the memory of a restart
        else if (e < 0.24) h.closeFails = 1;
        else if (e < 0.248) { S.noteCloseProgress(w.position, { callStartedMs: Date.now(), landed: 1, total: 2, reason: "Stop loss: half-finished" }); if (w.row().close_in_progress) seen.half++; }
        else if (e < 0.251 && step > 60) { startDraining(); drainedAt = Date.now(); }
      }
      running.push(R() < 0.12 ? I.__manage(h.rows()) : tick());
      await advance(5000, 500);
      for (const x of book) {
        const row = x.row();
        const mine = h.tools.filter((t) => t.tool === "close_position" && t.args.position_address === x.position);
        assert.ok(mine.filter((t) => t.done).length <= 1, `seed ${seed}: two closes`);
        if (row.agent_deferral && !row.closed) {
          const d = row.agent_deferral;
          assert.ok(d.floor_pnl_pct >= (d.class === "stop" ? -26.5 : -22.5), `seed ${seed}: limit ${d.floor_pnl_pct}`);
          assert.equal(config.management.positionAgentMode, "on");
          assert.equal(I._agentHooksForTest.running(), true);
        }
        if (row.closed) assert.equal(row.agent_window ?? row.agent_stamp ?? null, null, `seed ${seed}: left on a closed row`);
      }
    }
    await advance(60_000, 1000);
    await Promise.all(running);
    await flush();
    for (const t of h.tools.filter((x) => x.tool === "close_position" && !x.args.operator)) {
      const agent = /^Position agent/.test(t.args.reason);
      if (t.args.hold_override === "position_agent") {
        assert.equal(t.handsOff, false, `seed ${seed}: hands-off`);
        assert.equal(t.blocked, undefined, `seed ${seed}: its own stamp did not open the guard`);
        assert.ok(t.stamp && t.stamp.seq === t.seq && t.at - Date.parse(t.stamp.at) < 60_000, `seed ${seed}: stamp`);
        seen.held++;
      }
      if (agent) assert.ok(t.at <= drainedAt, `seed ${seed}: agent close after draining began`);
      if (agent) { seen.agent++; assert.equal(t.overlap || t.alreadyClosed || t.handsOff || t.half, false, `seed ${seed}: agent close on ${JSON.stringify(t)}`); }
      if (/loss limit/.test(t.args.reason)) seen.limit++;
      if (/independent re-read/.test(t.args.reason)) seen.reread++;
      if (/in time/.test(t.args.reason)) seen.window++;
      if (!t.done) seen.failed++;
      seen.deferrals += t.record?.agent?.deferrals?.length ?? 0;
    }
    for (const x of book) { assert.equal(x.row().agent_stamp, undefined, `seed ${seed}: stamp left`); assert.equal(holdOverrideActive(x.row(), config.management, "position_agent"), false); }
    _resetTxActivityForTests();
  }
});

test("the random runs reached every path", () => {
  for (const [k, n] of Object.entries(seen)) assert.ok(n > 0, `${k}: ${JSON.stringify(seen)}`);
});
