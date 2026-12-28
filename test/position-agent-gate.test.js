import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as G from "../position-agent-gate.js";
import { exitFamilyFromReason } from "../exit-family.js";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const T0 = Date.parse("2026-12-28T10:00:00Z");
const on = (o = {}) => G.positionAgentConfig({ positionAgentMode: "on", ...o });
const read = (pnl, o = {}) => ({ pnl_pct: pnl, active_bin: 0, bin_step: 100, trusted: true, ...o });
const LEVELS = { stop_loss: -22.5 };
const ctx = (o = {}) => ({ bootId: "b1", levels: LEVELS, stopLossPct: -22.5, urgentAvailable: true, episode: "e1", ...o });
const EXITS = {
  stop: { action: "STOP_LOSS", rule: "stop_loss", family: "stop_loss", urgent: true, confirm_ticks: null, reason: "Stop loss: effective PnL -22.60% <= -22.5%" },
  trail: { action: "TRAILING_TP", rule: "trailing_tp", family: "trailing_tp", urgent: false, confirm_ticks: null, reason: "Trailing TP: x" },
  tp: { action: "TAKE_PROFIT", rule: "take_profit", family: "take_profit", urgent: false, reason: "take profit: 45" },
};
const row = (o = {}) => ({ position: "P", agent_seq: 1, amount_sol: 1, ...o });
const apply = (r, patch) => { const n = { ...r }; for (const [k, v] of Object.entries(patch || {})) { if (v === undefined) delete n[k]; else n[k] = v; } return n; };
const defer = (o = {}) => ({ decision_id: "d1", action: "defer", episode: "e1", reason: "bounce", model: "m", ...o });

test("leaf module; classes; what can never be deferred", () => {
  assert.doesNotMatch(fs.readFileSync(path.join(ROOT, "position-agent-gate.js"), "utf8"), /^import /m);
  for (const f of ["stop_loss", "young_stop", "probation_stop", "grace_backstop", "hold_limit"]) assert.equal(G.agentFamilyClass(f), "stop");
  for (const f of ["trailing_tp", "take_profit", "oor_above", "oor_above_unfilled", "oor_below", "low_yield", "max_hold"]) assert.equal(G.agentFamilyClass(f), "soft");
  for (const f of ["tvl_floor", "flow_guard", "harvest", "manual", "agent", "close_resume", "other", null, undefined]) {
    assert.equal(G.agentFamilyClass(f), null);
    assert.equal(G.openWindow(row(), { family: f, action: "X" }, read(-30), on(), T0, ctx()).opened, false);
    assert.equal(G.askQuestion(row(), { family: f }, "e", on(), T0, ctx()), null);
    assert.equal(G.grantDeferral(row(), { family: f, exit: {} }, defer(), read(1), on(), T0, ctx()).granted, false);
  }
});

test("settings: defaults, clamps, garbage → default with a problem line, mode fails to off", () => {
  const p = [];
  const c = G.positionAgentConfig({}, p);
  assert.deepEqual([c.mode, c.onHold, c.stopWindowMs, c.softWindowMs, c.stop, c.soft, c.maxTotalMin, c.closesPerHour, c.closesPerDay],
    ["off", true, 5000, 12000, { maxMin: 10, maxLossPp: 4, maxCount: 1, maxOpen: 1 }, { maxMin: 30, maxLossPp: 3, maxCount: 2 }, 90, 4, 12]);
  assert.equal(p.length, 0);
  for (const bad of ["ON", "enforce", "", 1, true, null, {}]) assert.equal(G.positionAgentMode({ positionAgentMode: bad }), "off");
  const q = [];
  const g = G.positionAgentConfig({ positionAgentMode: "On", positionAgentStopDeferMaxMin: 999, positionAgentSoftDeferMaxLossPp: "x", positionAgentStopWindowSec: -3, positionAgentSoftDeferMaxCount: "2.9", positionAgentMovePp: NaN }, q);
  assert.deepEqual([g.mode, g.stop.maxMin, g.soft.maxLossPp, g.stopWindowMs, g.soft.maxCount, g.movePp], ["off", 30, 3, 0, 2, 3]);
  assert.equal(q.length, 6);
});

test("loss limit: relative to the live stop, never past a deeper rule, never lower on a later grant", () => {
  const cfg = on();
  const f = (o) => G.deferralFloor({ cls: "stop", family: "stop_loss", pnl: -22.6, lossPp: 4, cfg, levels: LEVELS, stopLossPct: -22.5, ...o });
  assert.equal(f({}), -26.5, "stop −22.5 → at most 4 pp under the stop, not under the reading");
  assert.equal(f({ pnl: -24 }), -26.5);
  assert.equal(f({ lossPp: 50 }), -26.5, "a request can not widen it");
  const young = { young_stop: -12, stop_loss: -22.5 };
  assert.equal(f({ family: "young_stop", levels: young, pnl: -12.2 }), -16);
  assert.equal(f({ family: "young_stop", levels: { young_stop: -20, stop_loss: -22.5 }, pnl: -20.1 }), -22.5, "the deeper stop is the bound");
  assert.equal(f({ family: "hold_limit", levels: { hold_limit: -25 }, pnl: -25.1 }), -26.5);
  assert.equal(f({ previous: -25 }), -25);
  assert.equal(G.deferralFloor({ cls: "soft", family: "trailing_tp", pnl: 4, lossPp: 3, cfg, stopLossPct: -22.5 }), 1);
  assert.equal(G.deferralFloor({ cls: "soft", family: "oor_below", pnl: -21, lossPp: 3, cfg, stopLossPct: -22.5 }), -22.5);
});

test("window: opens, waits, then the latched exit runs even when the price recovered; ≤ 5 s stop / 12 s soft", () => {
  let r = row();
  const o = G.openWindow(r, EXITS.trail, read(3), on(), T0, ctx());
  assert.equal(o.until, T0 + 12_000);
  r = apply(r, o.patch);
  assert.equal(G.gateVerdict(r, EXITS.trail, read(3), on(), T0 + 11_999, ctx()).verdict, "wait");
  assert.equal(G.gateVerdict(r, null, read(9), on(), T0 + 5000, ctx()).verdict, "wait");
  const v = G.gateVerdict(r, null, read(9), on(), T0 + 12_000, ctx());
  assert.equal(v.verdict, "expired");
  assert.equal(v.exit.action, "TRAILING_TP");
  assert.equal(v.exit.agent_latched, true);
  r = apply(r, v.patch);
  assert.equal(r.agent_window, undefined);
  assert.deepEqual(r.agent_history.windows, { count: 1, timeouts: 1, total_wait_ms: 12000 });
  assert.equal(G.openWindow(row(), EXITS.stop, read(-22.6), on(), T0, ctx()).until, T0 + 5000);
  assert.equal(G.openWindow(row(), { ...EXITS.trail, bypass_confirmation: true }, read(2), on(), T0, ctx()).until, T0 + 5000);
});

test("no window: fast fall, far past the stop, agent unavailable, HOLD rule, budget used, tripwire, screening pause, switched off", () => {
  const no = (r, e, pnl, c, x) => { const o = G.openWindow(r, e, read(pnl), c, T0, ctx(x)); assert.equal(o.opened, false); return o.why; };
  assert.match(no(row(), EXITS.stop, -25.6, on()), /past the stop/);
  assert.match(no(row(), EXITS.stop, -22.6, on(), { fallPpPerSec: 0.25 }), /falling/);
  assert.match(no(row(), EXITS.stop, -22.6, on(), { urgentAvailable: false }), /answer/);
  assert.match(no(row(), EXITS.stop, -22.6, on(), { stopTripped: true }), /tripwire/);
  assert.match(no(row(), EXITS.stop, -22.6, on(), { stopOpenElsewhere: 1 }), /another position/);
  assert.match(no(row(), EXITS.stop, -22.6, on(), { screeningPausesPoller: true }), /screening/);
  assert.match(no(row(), EXITS.stop, -22.6, on({ positionAgentStopWindowSec: 0 })), /switched off/);
  assert.match(no(row({ agent_budget: { stop_count: 1 } }), EXITS.stop, -22.6, on()), /no deferral left/);
  assert.match(no(row({ hold_mode: true }), { ...EXITS.tp, action: "HOLD_TAKE_PROFIT" }, 46, on()), /HOLD rule/);
  assert.match(no(row({ hold_mode: true }), EXITS.tp, 46, on({ positionAgentOnHold: false })), /OnHold/);
  assert.equal(G.openWindow(row(), EXITS.trail, read(3), on(), T0, ctx({ screeningPausesPoller: true })).opened, true, "soft rules are not refused for screening");
});

test("answers: stored before the confirmation, used at it, void after a seq change or 2 minutes", () => {
  let r = row();
  r = apply(r, G.askQuestion(r, EXITS.trail, "e1", on(), T0, ctx()));
  assert.equal(G.askQuestion(r, EXITS.trail, "e1", on(), T0, ctx()), null, "one question per breach");
  const s = G.recordDecision(r, defer({ minutes: 10 }), read(3), on(), T0 + 3000, ctx());
  assert.equal(s.effect, "stored");
  r = apply(r, s.patch);
  assert.equal(G.storedAnswer(r, "e1", T0 + 9000).action, "defer");
  assert.equal(G.storedAnswer(r, "e2", T0 + 9000), null);
  assert.equal(G.storedAnswer({ ...r, agent_seq: 2 }, "e1", T0 + 9000), null);
  assert.equal(G.storedAnswer(r, "e1", T0 + 3000 + 120_001), null);
  assert.equal(G.recordDecision(r, { action: "let_rule_act", episode: "e1", decision_id: "x" }, read(3), on(), T0, ctx()).patch.agent_question.answer.action, "act");
  assert.deepEqual(G.recordDecision(row(), defer(), read(3), on(), T0, ctx()), { accepted: false, why: "no rule breached", effect: "none" });
});

test("window answered: defer grants at once, let_rule_act ends it as the rule's close, a refused grant closes", () => {
  const r = apply(row(), G.openWindow(row(), EXITS.stop, read(-22.6), on(), T0, ctx()).patch);
  const g = G.recordDecision(r, defer({ minutes: 60, floor_pnl_pct: -40 }), read(-22.8), on(), T0 + 2000, ctx());
  assert.equal(g.effect, "deferred");
  assert.equal(g.deferral.floor_pnl_pct, -26.5);
  assert.equal(g.deferral.minutes, 10);
  assert.match(g.clamped, /minutes 60 → 10, loss limit -40% → -26.5%/);
  assert.equal(G.recordDecision(r, { action: "let_rule_act", episode: "e1", decision_id: "x" }, read(-22.8), on(), T0, ctx()).effect, "act");
  for (const action of ["hold", "close", "claim", "note"]) assert.equal(G.recordDecision(r, { action, episode: "e1", decision_id: "x" }, read(-22.8), on(), T0, ctx()).accepted, false, "only two answers exist at a breach");
  const no = G.recordDecision(r, defer(), read(-26.2), on(), T0 + 2000, ctx());
  assert.equal(no.accepted, false);
  assert.equal(no.effect, "act");
  assert.match(no.why, /no room/);
  assert.equal(G.recordDecision(r, defer({ family: "trailing_tp" }), read(-22.8), on(), T0, ctx()).accepted, false);
});

const deferred = (exit, pnl, o = {}, c = on()) => {
  const g = G.grantDeferral(row(), { family: exit.family, exit }, defer(o), read(pnl), c, T0, ctx());
  assert.equal(g.granted, true, g.why);
  return apply(row(), g.patch);
};

test("deferral: hides its own rule only; a stop ends a soft one; harvest passes", () => {
  const r = deferred(EXITS.trail, 4);
  assert.equal(G.gateVerdict(r, EXITS.trail, read(3.5), on(), T0 + 1000, ctx()).verdict, "defer-active");
  assert.equal(G.gateVerdict(r, null, read(3.5), on(), T0 + 1000, ctx()).verdict, "none");
  assert.equal(G.gateVerdict(r, { family: "harvest", action: "ROUND_TRIP_HARVEST" }, read(3.5), on(), T0 + 1000, ctx()).verdict, "act");
  assert.equal(G.gateVerdict(r, { family: "low_yield", action: "LOW_YIELD" }, read(3.5), on(), T0 + 1000, ctx()).verdict, "act");
  const v = G.gateVerdict(r, EXITS.stop, read(3.5), on(), T0 + 1000, ctx());
  assert.equal(v.verdict, "act");
  assert.equal(v.ended.end, "harder_rule");
  assert.equal(apply(r, v.patch).agent_deferral, undefined);
});

test("loss limit: closes on the very reading, stays closed-worthy until the position is gone, never on an untrusted one", () => {
  const r = deferred(EXITS.tp, 46);
  assert.equal(r.agent_deferral.floor_pnl_pct, 43);
  assert.equal(G.gateVerdict(r, null, read(20, { trusted: false }), on(), T0 + 1000, ctx()).verdict, "none");
  const v = G.gateVerdict(r, null, read(42.9), on(), T0 + 1000, ctx({ lastReading: { pnl_pct: 44, active_bin: 0 } }));
  assert.equal(v.verdict, "floor-hit");
  assert.equal(v.exit.action, "TAKE_PROFIT");
  const r2 = apply(r, v.patch);
  assert.equal(r2.agent_budget.limit_hit, true);
  const again = G.gateVerdict(r2, null, read(60), on(), T0 + 9000, ctx());
  assert.equal(again.verdict, "floor-hit", "a failed close is tried again");
  assert.equal(again.ended, undefined, "booked once");
  assert.match(G.deferralBlocked(r2, "stop_loss", on(), ctx()), /loss limit/);
});

test("loss limit: a drop the bins do not explain needs a second reading 5 s later", () => {
  const r = deferred(EXITS.trail, 4);
  const last = { pnl_pct: 4, active_bin: 0 };
  const v = G.gateVerdict(r, null, read(-9), on(), T0 + 1000, ctx({ lastReading: last }));
  assert.equal(v.verdict, "none");
  const r1 = apply(r, v.patch);
  assert.equal(G.gateVerdict(r1, null, read(-9), on(), T0 + 3000, ctx({ lastReading: last })).verdict, "none");
  assert.equal(G.gateVerdict(r1, null, read(-9), on(), T0 + 6000, ctx({ lastReading: last })).verdict, "floor-hit");
  const back = G.gateVerdict(r1, null, read(3), on(), T0 + 4000, ctx({ lastReading: last }));
  assert.equal(apply(r1, back.patch).agent_deferral.limit_doubt_at, undefined);
  assert.equal(G.gateVerdict(r, null, read(-9, { active_bin: -14 }), on(), T0 + 1000, ctx({ lastReading: last })).verdict, "floor-hit", "14 bins explain it");
});

test("expiry: rule still there → closes; gone → recovered; nobody can tell → a stop closes, a softer rule decides on its next reading", () => {
  const r = deferred(EXITS.trail, 4, { minutes: 5 });
  const t = T0 + 5 * 60_000;
  const v = G.gateVerdict(r, EXITS.trail, read(3), on(), t, ctx());
  assert.equal(v.verdict, "expired");
  assert.equal(v.ended.end, "expired");
  const g = G.gateVerdict(r, null, read(5), on(), t, ctx());
  assert.equal(g.verdict, "none");
  assert.equal(g.ended.end, "recovered");
  assert.equal(apply(r, g.patch).agent_budget.minutes_used, 5);
  const u = G.gateVerdict(r, null, read(5, { trusted: false }), on(), t, ctx());
  assert.deepEqual([u.verdict, u.ended.end, apply(r, u.patch).agent_deferral], ["none", "unjudged", undefined]);
  const s = deferred(EXITS.stop, -22.6, { minutes: 5 });
  const c = G.gateVerdict(s, null, read(-9, { trusted: false }), on(), t, ctx());
  assert.deepEqual([c.verdict, c.ended.end, c.exit.family], ["floor-hit", "unjudged", "stop_loss"]);
  const s2 = apply(s, c.patch);
  assert.equal(G.gateVerdict(s2, null, read(-1, { trusted: false }), on(), t + 5000, ctx()).verdict, "floor-hit", "until it is closed");
  assert.equal(s2.agent_history.deferrals.length, 1);
  assert.equal(apply(s2, G.interrupt(s2, "operator", t + 6000)).agent_history.deferrals.length, 1, "booked once");
});

test("a deferral that ends in silence: booked, its close due from then on, no second deferral", () => {
  const s = deferred(EXITS.stop, -22.6, { minutes: 5 });
  const x = apply(s, G.makeCloseDue(s, "no_reading", T0 + 20_000));
  assert.equal(x.agent_history.deferrals[0].ended_by, "no_reading");
  assert.match(G.dueExit(x.agent_deferral).reason, /^Stop loss.*ended without a usable reading\)$/);
  assert.deepEqual(G.makeCloseDue(x, "no_reading", T0 + 21_000), {});
  assert.match(G.deferralBlocked(x, "trailing_tp", on(), ctx()), /is running/);
});

test("another process's window is dropped; mode off or shadow never touches an exit", () => {
  const r = apply(row(), G.openWindow(row(), EXITS.trail, read(3), on(), T0, ctx()).patch);
  const v = G.gateVerdict(r, EXITS.trail, read(3), on(), T0 + 60_000, ctx({ bootId: "b2" }));
  assert.equal(v.verdict, "act");
  assert.equal(apply(r, v.patch).agent_window, undefined);
  for (const mode of ["off", "shadow"]) {
    const c = G.positionAgentConfig({ positionAgentMode: mode });
    assert.deepEqual(G.gateVerdict(deferred(EXITS.trail, 4), EXITS.trail, read(0), c, T0, ctx()), { verdict: "act", exit: EXITS.trail });
    assert.equal(G.openWindow(row(), EXITS.trail, read(3), c, T0, ctx()).opened, false);
  }
});

test("a closing reason keeps the rule's family and none of the words legacy scans misread", () => {
  const w = apply(row(), G.openWindow(row(), EXITS.stop, read(-22.6), on(), T0, ctx()).patch);
  const reasons = [
    G.gateVerdict(w, null, read(-22), on(), T0 + 9000, ctx()).exit.reason,
    G.gateVerdict(deferred(EXITS.stop, -22.6), null, read(-27), on(), T0 + 9000, ctx()).exit.reason,
    G.gateVerdict(deferred(EXITS.stop, -22.6), EXITS.stop, read(-24), on(), T0 + 700_000, ctx()).exit.reason,
  ];
  for (const s of reasons) {
    assert.equal(exitFamilyFromReason(s), "stop_loss");
    assert.doesNotMatch(s.toLowerCase(), /oor|below|above|volume|yield/);
  }
});

test("tripwire: five stop deferrals that closed worse than the rule trip it once; capital changes are not scored", () => {
  const f = (id, rule, end = "expired") => ({ deferrals: [{ id, class: "stop", grant_pnl_pct: rule, ended_by: end }] });
  let b = null;
  for (let i = 0; i < 4; i++) b = G.tripwireNext(b, f(`a${i}`, -22), -25, T0);
  b = G.tripwireNext(b, f("a3", -22), -25, T0);
  b = G.tripwireNext(b, f("good", -22), -10, T0);
  b = G.tripwireNext(b, f("cap", -22, "capital_change"), -40, T0);
  b = G.tripwireNext(b, { deferrals: [{ id: "soft", class: "soft", grant_pnl_pct: 5 }] }, 1, T0);
  assert.deepEqual([b.worse, b.scored, b.tripped_at], [4, 5, null]);
  b = G.tripwireNext(b, f("a5", -22), -23, T0);
  assert.equal(b.tripped_at, new Date(T0).toISOString());
  assert.equal(G.tripwireNext(b, f("a6", -22), -23, T0 + 1).tripped_at, b.tripped_at);
});

// Seeded walks: one position, random prices, breaches and answers.
const rng = (seed) => () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };

test("properties over random walks: bounds, monotone limits, no hidden stop, bounded lifetime", () => {
  for (let seed = 1; seed <= 400; seed++) {
    const R = rng(seed);
    const cfg = on({ positionAgentSoftDeferMaxCount: 1 + Math.floor(R() * 3), positionAgentStopDeferMaxCount: 1 + Math.floor(R() * 2) });
    let r = row(), now = T0, pnl = 5 * R(), bin = 0, total = 0, lastRead = null;
    const floors = { stop: -Infinity, soft: -Infinity };
    for (let i = 0; i < 400; i++) {
      now += 5000;
      const mv = Math.round((R() - 0.52) * 4);
      bin += mv; pnl += mv + (R() - 0.5);
      const trusted = R() > 0.1;
      const reading = read(pnl, { active_bin: bin, trusted });
      const rules = [];
      if (trusted && pnl <= -22.5) rules.push(EXITS.stop);
      if (trusted && R() < 0.4) rules.push(EXITS.trail);
      if (R() < 0.2) rules.push({ action: "LOW_YIELD", family: "low_yield", rule: "low_yield", reason: "Low yield: x" });
      const exit = rules[0] || null;
      const before = r;
      const v = G.gateVerdict(r, exit, reading, cfg, now, ctx({ lastReading: lastRead }));
      r = apply(r, v.patch);
      if (trusted) lastRead = reading;
      if (exit?.family === "stop_loss" && ["wait", "defer-active"].includes(v.verdict)) {
        const holder = before.agent_window || before.agent_deferral;
        assert.equal(holder.class, "stop", "only a stop-class window or deferral may hide a stop");
      }
      if (before.agent_deferral) {
        const d = before.agent_deferral;
        if (trusted && now > Date.parse(d.until) + 5000 && r.agent_deferral === before.agent_deferral) assert.fail("outlived its end by more than one tick");
        if (["none", "defer-active"].includes(v.verdict) && trusted && pnl <= d.floor_pnl_pct) assert.ok(r.agent_deferral?.limit_doubt_at, "a limit reached is acted on or doubted once");
      }
      if (v.verdict === "expired" || v.verdict === "floor-hit") { if (v.verdict === "floor-hit") break; r = apply(r, { agent_question: undefined }); continue; }
      if (v.verdict === "act" && R() < 0.5) { // confirmed
        const e = `e${i}`;
        const o = R() < 0.5 ? G.openWindow(r, exit, reading, cfg, now, ctx({ episode: e })) : { opened: false };
        if (o.opened) {
          assert.ok(o.until - now <= 12_000);
          r = apply(r, o.patch);
          if (R() < 0.6) {
            const g = G.recordDecision(r, defer({ decision_id: e, episode: e, minutes: R() * 80, floor_pnl_pct: R() < 0.5 ? -60 * R() : null }), reading, cfg, now + 2000, ctx());
            if (g.patch) r = apply(r, g.patch);
          }
        }
        const d = r.agent_deferral;
        if (d && d.id === e) {
          assert.ok(d.floor_pnl_pct >= floors[d.class] - 1e-9, "the limit never moves down");
          floors[d.class] = d.floor_pnl_pct;
          assert.ok(d.floor_pnl_pct >= d.grant_pnl_pct - cfg[d.class].maxLossPp - 0.02);
          assert.ok(d.floor_pnl_pct >= (d.class === "stop" ? -26.5 : -22.5));
          assert.ok(d.minutes <= cfg[d.class].maxMin);
          assert.ok(d.total_min <= cfg.maxTotalMin + 0.05);
        }
      }
      const b = r.agent_budget;
      if (b) {
        assert.ok(b.stop_count <= cfg.stop.maxCount);
        for (const n of Object.values(b.soft_count)) assert.ok(n <= cfg.soft.maxCount);
        total = b.minutes_used;
        assert.ok(total <= cfg.maxTotalMin + 0.1);
      }
    }
  }
});

test("positionAgentStopDeferMaxMin: only a missing key means 10; whatever is stored and is no number means 0, told once", () => {
  const read = (m) => { const p = []; return [G.positionAgentConfig({ positionAgentMode: "on", ...m }, p).stop.maxMin, p.length]; };
  assert.deepEqual(read({}), [10, 0]);
  for (const v of [0, "0", -5]) assert.equal(read({ positionAgentStopDeferMaxMin: v })[0], 0);
  assert.deepEqual(read({ positionAgentStopDeferMaxMin: 0 }), [0, 0]);
  assert.deepEqual(read({ positionAgentStopDeferMaxMin: "7" }), [7, 0]);
  for (const v of ["off", "none", "", " ", null, false, true, [], [5], {}, NaN]) assert.deepEqual(read({ positionAgentStopDeferMaxMin: v }), [0, 1], JSON.stringify(v));
  const cfg = on({ positionAgentStopDeferMaxMin: "off" });
  assert.match(G.deferralBlocked({}, "stop_loss", cfg), /stop deferrals are switched off/);
  assert.equal(G.deferralBlocked({}, "trailing_tp", cfg), null, "softer rules are untouched");
  assert.equal(on({ positionAgentSoftDeferMaxMin: "off" }).soft.maxMin, 30, "other keys keep their default");
});
