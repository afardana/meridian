process.env.OPENAI_API_KEY = "mock-key";
process.env.OPENROUTER_API_KEY = "mock-key";
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// Trailing re-read confirmation — ENFORCE (trail-reread-enforce.js, 2026-12-17). An agreeing usable
// re-read at a trailing TP's first breach closes the position through the poller's close path, once;
// anything not clean leaves it to the live rule. Pure helpers, the enforcer with fakes, the state
// side through the real state functions, shadow / off unchanged, the index.js wiring.

const T = await import("../trail-reread-shadow.js");
const E = await import("../trail-reread-enforce.js");
const S = await import("../state.js");
const { buildPerfRecord } = await import("../perf-record.js");
const L = await import("../scripts/experiments/lib.js");
const { experimentById } = await import("../scripts/experiments/definitions.js");
await S.ensureStateInitialized();

// ── pure helpers ────────────────────────────────────────────────────────────────────────────────
const agreeingEp = (o = {}) => ({
  first_at: "2026-12-17T01:00:00.000Z", first_pnl_pct: 1.4, threshold_pct: 1.6, peak_pct: 3.1,
  reread_status: "ok", reread_pnl_pct: 1.3, agrees: true, gap_pp: 0.1, slot_check: "slot", slot_delta: 2, live_outcome: null, ...o,
});

test("agreement for enforce: usable, agrees, ≤ threshold, within 0.5 pp, slot not behind", () => {
  assert.equal(T.trailRereadAgreesForEnforce(agreeingEp()), true);
  assert.equal(T.trailRereadAgreesForEnforce(agreeingEp({ slot_check: "time_only", slot_delta: null })), true);
  assert.equal(T.trailRereadAgreesForEnforce(agreeingEp({ agrees: false })), false);
  for (const st of ["failed", "timeout", "stale_slot", "unusable", "skipped:rate_limit", "pending"]) assert.equal(T.trailRereadAgreesForEnforce(agreeingEp({ reread_status: st })), false, st);
  assert.equal(T.trailRereadAgreesForEnforce(agreeingEp({ reread_pnl_pct: 1.7 })), false, "above the threshold");
  assert.equal(T.trailRereadAgreesForEnforce(agreeingEp({ reread_pnl_pct: 0.8 })), false, "0.6 pp from the first reading");
  assert.equal(T.trailRereadAgreesForEnforce(agreeingEp({ slot_delta: -1 })), false);
  assert.equal(T.trailRereadAgreesForEnforce(null), false);
});

test("the close reason names the re-read and adds none of oor / below / floor / above / volume", () => {
  const base = "Trailing TP: peak 3.10% → current 1.40% (threshold 1.60% = peak − 1.50pp; dropped 1.70pp >= 1.50pp; overshot 0.20pp < 0.50pp, confirmed on a second reading)";
  const r = T.trailRereadEnforceReason(base, 1.3);
  assert.equal(r, "Trailing TP: peak 3.10% → current 1.40% (threshold 1.60% = peak − 1.50pp; dropped 1.70pp >= 1.50pp; overshot 0.20pp < 0.50pp, confirmed by an independent re-read at 1.30%)");
  assert.ok(r.startsWith("Trailing TP"), "family trailing_tp from the prefix");
  // trailingOvershootPct 0: no overshoot clause — the phrase goes inside the parenthesis
  assert.equal(T.trailRereadEnforceReason("Trailing TP: peak 3.10% → current 1.40% (threshold 1.60% = peak − 1.50pp; dropped 1.70pp >= 1.50pp)", 1.3),
    "Trailing TP: peak 3.10% → current 1.40% (threshold 1.60% = peak − 1.50pp; dropped 1.70pp >= 1.50pp; confirmed by an independent re-read at 1.30%)");
  const added = T.trailRereadEnforceReason("Trailing TP: x", 1.3).slice("Trailing TP: x".length);
  for (const w of ["oor", "below", "floor", "above", "volume"]) {
    assert.ok(!added.toLowerCase().includes(w), w);
    assert.ok(!r.toLowerCase().includes(w), w);
  }
});

test("log lines", () => {
  assert.equal(T.trailRereadEnforceFireLine("TRR-SOL", agreeingEp()), "[TRAIL_REREAD] TRR-SOL: re-read agrees (pnl 1.30% ≤ threshold 1.60%, gap 0.10 pp) — closing on the re-read (trailRereadShadowMode=enforce)");
  assert.match(T.trailRereadEnforceDeclineLine("TRR-SOL", agreeingEp({ agrees: false, reread_pnl_pct: 2.2, gap_pp: 0.8 }), "the re-read disagrees with the first reading"),
    /^\[TRAIL_REREAD\] TRR-SOL: re-read disagrees at pnl 2\.20% \(threshold 1\.60%, gap 0\.80 pp\) — not closing on the re-read: the re-read disagrees with the first reading; the live rule decides \(trailRereadShadowMode=enforce\)$/);
  assert.match(T.trailRereadEnforceDeclineLine("TRR-SOL", { reread_status: "timeout" }, "x"), /re-read timeout — not closing/);
});

test("state blocker: every condition", () => {
  const pos = (o = {}) => ({
    closed: false, hold_mode: false, trailing_active: true, pending_exit_action: "TRAILING_TP", pending_exit_count: 1, pending_exit_started_at: "S",
    trail_reread_shadow: { open: agreeingEp(), recent: [], counts: {}, episodes: 1 }, ...o,
  });
  const ctx = (o = {}) => ({ firstAt: agreeingEp().first_at, startedAt: "S", mode: "enforce", graceRemainingMin: 0, profitSuppressed: false, handsOff: false, pendingFlow: false, ...o });
  assert.equal(T.trailRereadEnforceBlocker(pos(), ctx()), null);
  const cases = [
    [pos(), ctx({ mode: "shadow" }), /trailRereadShadowMode=shadow/],
    [null, ctx(), /not tracked/],
    [pos({ closed: true }), ctx(), /already closed/],
    [pos({ hold_mode: true }), ctx(), /HOLD/],
    [pos(), ctx({ handsOff: true }), /hands-off/],
    [pos(), ctx({ graceRemainingMin: 12 }), /grace/],
    [pos(), ctx({ profitSuppressed: true }), /suppressed/],
    [pos({ capital_rebase_pending: { from_sol: 1 } }), ctx(), /capital re-base/],
    [pos(), ctx({ pendingFlow: true }), /flow/],
    [pos({ hold_resume_rebase: true }), ctx(), /hold-release/],
    [pos({ trailing_active: false }), ctx(), /no longer armed/],
    [pos({ trail_reread_shadow: { open: null, recent: [agreeingEp({ live_outcome: "confirmed" })] } }), ctx(), /no longer open/],
    [pos({ trail_reread_shadow: { open: agreeingEp({ first_at: "other" }) } }), ctx(), /no longer open/],
    [pos({ trail_reread_shadow: { open: agreeingEp({ enforced: true }) } }), ctx(), /already acted/],
    [pos({ trail_reread_shadow: { open: agreeingEp({ agrees: false }) } }), ctx(), /does not agree/],
    [pos({ pending_exit_action: null }), ctx(), /no longer pending/],
    [pos({ pending_exit_action: "STOP_LOSS" }), ctx(), /no longer pending/],
    [pos({ pending_exit_count: 2 }), ctx(), /past its first reading/],
    [pos({ pending_exit_started_at: "LATER" }), ctx(), /restarted/],
    [pos(), ctx({ startedAt: null }), /restarted/],
  ];
  for (const [p, c, re] of cases) assert.match(String(T.trailRereadEnforceBlocker(p, c)), re);
});

// ── the enforcer with fakes ─────────────────────────────────────────────────────────────────────
function harness(o = {}) {
  const calls = [];
  const flags = { pollBusy: false, mgmtBusy: false, closed: false, waitBusyFor: 0 };
  let waitLeft = o.waitBusyTicks ?? 0;
  const runExclusive = async (check, work) => {
    calls.push("runExclusive");
    const blocker = check();
    if (blocker || flags.mgmtBusy || flags.pollBusy) return { ran: false, reason: blocker || "flags" };
    flags.mgmtBusy = true; flags.pollBusy = true;
    try { return { ran: true, result: await work() }; } finally { flags.mgmtBusy = false; flags.pollBusy = false; }
  };
  const deps = {
    mode: () => o.mode ?? "enforce",
    waitBlocker: () => { if (waitLeft > 0) { waitLeft--; return "a poller tick is running"; } return o.alwaysBusy ? "a poller tick is running" : null; },
    processBlocker: (addr, opts) => { calls.push(`processBlocker${opts?.owned ? ":owned" : ""}`); if (o.alwaysBusy && !opts?.owned) return "the poller would not run now (poll_tick)"; return (opts?.owned ? o.ownedBlocker?.() : o.processBlocker?.()) ?? null; },
    claimState: (addr, opts) => { calls.push(`claim:${opts.consume ? "consume" : "check"}`); return (opts.consume ? o.claimConsume?.() : o.claimCheck?.()) ?? null; },
    runExclusive: o.noRuntime ? undefined : runExclusive,
    applyExitGates: async (p, exit) => { calls.push(`gates:${p.pnl_pct}`); return o.gateDefers ? null : exit; },
    buildExitAction: async (p, exit, extra) => { calls.push("build"); return { action: "CLOSE", rule: exit.rule, family: exit.family, reason: exit.reason, urgent: exit.urgent === true, ...extra }; },
    executeManagementActions: async (positions, map) => {
      calls.push("execute");
      flags.lastAction = map.get(positions[0].position);
      flags.lastRow = positions[0];
      if (o.notTried) return "X-SOL: close suppressed — On Hold";
      flags.lastAction.on_close?.before();
      if (o.putOff) { flags.lastAction.on_close?.after("put off", { success: false, deferred: true, error: "put off" }); return "X-SOL: close put off after waiting 12 s"; }
      if (o.closeThrows) throw new Error("boom");
      if (!o.closeFails) flags.closed = true;
      return o.closeFails ? "X-SOL: close FAILED — rpc" : "X-SOL: closed";
    },
    ...(o.agent ? { agentGate: (p, exit, ctx) => { calls.push(`agent:${p.pnl_pct}:${exit.family}:${ctx.startedAt}`); return o.agent; } } : {}),
    isClosed: () => flags.closed,
    clearPriceHistory: () => calls.push("clear"),
    noteEnforce: (addr, firstAt, fields) => calls.push(`note:${JSON.stringify(fields)}`),
    log: (cat, line) => calls.push(`log:${cat}:${line}`),
    sleep: async () => {},
    now: (() => { let t = Date.parse("2026-12-17T01:00:05Z"); return () => (t += 10); })(),
    waitMs: 3000,
    stepMs: 100,
  };
  const enf = E.createTrailRereadEnforcer(deps);
  const exit = { action: "TRAILING_TP", rule: "trailing_tp", family: "trailing_tp", urgent: false, reason: "Trailing TP: peak 3.10% → current 1.40% (threshold 1.60% = peak − 1.50pp; dropped 1.70pp >= 1.50pp; overshot 0.20pp < 0.50pp, confirmed on a second reading)", threshold_pnl_pct: 1.6, peak_pnl_pct: 3.1, current_pnl_pct: 1.4 };
  const breach = () => enf.noteBreach("X", agreeingEp().first_at, { p: { position: "X", pair: "X-SOL", pnl_pct: 1.4, active_bin: -503 }, exit, registration: { started_at: "2026-12-17T01:00:00.001Z", first_context: { kind: "TRAILING_TP", threshold_pnl_pct: 1.6, current_pnl_pct: 1.4, peak_pnl_pct: 3.1, threshold_source: "drop-from-peak" } } });
  return { enf, calls, flags, breach };
}

test("agreeing re-read → fires once through the normal close path", async () => {
  const h = harness();
  h.breach();
  const r = await h.enf.onResult("X", agreeingEp().first_at, agreeingEp());
  assert.equal(r.fired, true, JSON.stringify(h.calls));
  assert.equal(h.calls.filter((c) => c === "execute").length, 1);
  const order = h.calls.filter((c) => !c.startsWith("log:")).join(" > ");
  assert.equal(order, "runExclusive > processBlocker > claim:check > gates:1.3 > processBlocker:owned > claim:consume > build > execute > clear");
  assert.equal(h.flags.lastRow.pnl_pct, 1.3, "the row carries the re-read's figure");
  assert.equal(h.flags.lastAction.action, "CLOSE");
  assert.equal(h.flags.lastAction.family, "trailing_tp");
  assert.match(h.flags.lastAction.reason, /confirmed by an independent re-read at 1\.30%\)$/);
  assert.equal(h.flags.lastAction.exit_context.kind, "TRAILING_TP");
  assert.equal(h.flags.lastAction.exit_context.confirmed_by, "reread");
  assert.equal(h.flags.lastAction.exit_context.confirmed_pnl_pct, 1.3);
  assert.equal(h.flags.lastAction.exit_context.first_breach_at, "2026-12-17T01:00:00.001Z");
  assert.ok(h.calls.some((c) => c === "log:trail_reread:[TRAIL_REREAD] X-SOL: re-read agrees (pnl 1.30% ≤ threshold 1.60%, gap 0.10 pp) — closing on the re-read (trailRereadShadowMode=enforce)"));
  assert.ok(h.calls.some((c) => c.startsWith("log:exit_telemetry:[EXIT_TELEMETRY] phase=confirmed") && c.includes("confirm_ticks=reread")));
  assert.equal(h.flags.mgmtBusy, false, "flags released");
  // a second answer for the same episode does nothing (breach context consumed)
  const again = await h.enf.onResult("X", agreeingEp().first_at, agreeingEp());
  assert.equal(again.fired, false);
  assert.equal(h.calls.filter((c) => c === "execute").length, 1);
});

test("position agent: an agreeing re-read passes its gate; \"wait\" leaves the close to the window, the streak untouched", async () => {
  const wait = harness({ agent: "wait" });
  wait.breach();
  assert.equal((await wait.enf.onResult("X", agreeingEp().first_at, agreeingEp())).fired, false);
  assert.ok(wait.calls.includes("agent:1.3:trailing_tp:2026-12-17T01:00:00.001Z"));
  assert.ok(!wait.calls.includes("execute") && !wait.calls.includes("claim:consume"));
  const act = harness({ agent: "act" });
  act.breach();
  assert.equal((await act.enf.onResult("X", agreeingEp().first_at, agreeingEp())).fired, true);
  const gone = harness({ agent: "wait", ownedBlocker: () => "a close of this position is already in flight" });
  gone.breach();
  assert.equal((await gone.enf.onResult("X", agreeingEp().first_at, agreeingEp())).fired, false);
  assert.ok(!gone.calls.some((c) => c.startsWith("agent:")), "not asked when the close could not run anyway");
});

test("two answers at once → one close", async () => {
  const h = harness();
  h.breach();
  const [a, b] = await Promise.all([h.enf.onResult("X", agreeingEp().first_at, agreeingEp()), h.enf.onResult("X", agreeingEp().first_at, agreeingEp())]);
  assert.equal([a, b].filter((x) => x.fired).length, 1);
  assert.equal(h.calls.filter((c) => c === "execute").length, 1);
});

test("disagree / failed / timeout / skipped / not open → no fire, declined once, the live rule decides", async () => {
  const variants = [
    agreeingEp({ agrees: false, reread_pnl_pct: 2.1, gap_pp: 0.7 }),
    agreeingEp({ reread_status: "failed", reread_pnl_pct: null, agrees: null }),
    agreeingEp({ reread_status: "timeout", reread_pnl_pct: null, agrees: null }),
    agreeingEp({ reread_status: "skipped:rate_limit", reread_pnl_pct: null, agrees: null }),
    agreeingEp({ reread_status: "stale_slot" }),
    agreeingEp({ live_outcome: "confirmed" }),
    agreeingEp({ live_outcome: "cancelled" }),
  ];
  for (const ep of variants) {
    const h = harness();
    h.breach();
    const r = await h.enf.onResult("X", ep.first_at, ep);
    assert.equal(r.fired, false, JSON.stringify(ep));
    assert.ok(!h.calls.includes("execute") && !h.calls.includes("runExclusive"));
    assert.equal(h.calls.filter((c) => c.startsWith("log:trail_reread:")).length, 1);
    assert.ok(h.calls.some((c) => c.startsWith("note:") && c.includes("enforce_declined")));
  }
  // no breach context (restart) → declined
  const h = harness();
  const r = await h.enf.onResult("X", agreeingEp().first_at, agreeingEp());
  assert.equal(r.fired, false);
  assert.match(r.reason, /not in memory/);
  // a null episode (nothing changed / position closed) → silent
  const h2 = harness();
  h2.breach();
  assert.equal((await h2.enf.onResult("X", agreeingEp().first_at, null)).fired, false);
  assert.equal(h2.calls.length, 0);
});

test("shadow and off: onResult touches nothing at all", async () => {
  for (const mode of ["shadow", "off"]) {
    const h = harness({ mode });
    h.breach();
    const r = await h.enf.onResult("X", agreeingEp().first_at, agreeingEp());
    assert.equal(r.fired, false);
    assert.deepEqual(h.calls, [], mode);
  }
});

test("held / grace / closed / superseded meanwhile (state refuses) → no fire, at the first check or after the gate", async () => {
  for (const why of ["position is on HOLD", "a profit grace is active", "position already closed", "the live trailing streak restarted since the first breach", "position is hands-off"]) {
    const h = harness({ claimCheck: () => why });
    h.breach();
    const r = await h.enf.onResult("X", agreeingEp().first_at, agreeingEp());
    assert.equal(r.fired, false);
    assert.equal(r.reason, why);
    assert.ok(!h.calls.includes("execute") && !h.calls.some((c) => c.startsWith("gates")));
    // the same arriving during the close-efficiency await
    const h2 = harness({ claimConsume: () => why });
    h2.breach();
    const r2 = await h2.enf.onResult("X", agreeingEp().first_at, agreeingEp());
    assert.equal(r2.fired, false);
    assert.ok(h2.calls.some((c) => c.startsWith("gates")) && !h2.calls.includes("execute") && !h2.calls.includes("build"));
  }
});

test("busy / draining / close in flight → no fire; a short poller tick is waited for, never longer than the bound", async () => {
  // poller tick still running past the 3 s bound → declined, no close
  const busy = harness({ alwaysBusy: true });
  busy.breach();
  const r = await busy.enf.onResult("X", agreeingEp().first_at, agreeingEp());
  assert.equal(r.fired, false);
  assert.match(r.reason, /poll_tick/);
  assert.ok(!busy.calls.includes("execute"));
  // a tick that ends within the bound → fires
  const short = harness({ waitBusyTicks: 5 });
  short.breach();
  assert.equal((await short.enf.onResult("X", agreeingEp().first_at, agreeingEp())).fired, true);
  for (const why of ["the process is shutting down", "a close of this position is already in flight", "a dashboard close, limit-order close or skim holds the close slot", "the poller would not run now (management_cycle)"]) {
    const h = harness({ processBlocker: () => why });
    h.breach();
    const x = await h.enf.onResult("X", agreeingEp().first_at, agreeingEp());
    assert.equal(x.fired, false);
    assert.equal(x.reason, why);
    assert.ok(!h.calls.includes("execute"));
    const h2 = harness({ ownedBlocker: () => why }); // it starts while the close-efficiency gate is awaited
    h2.breach();
    assert.equal((await h2.enf.onResult("X", agreeingEp().first_at, agreeingEp())).fired, false);
    assert.ok(!h2.calls.includes("claim:consume") && !h2.calls.includes("execute"));
  }
  const stopped = harness({ noRuntime: true });
  stopped.breach();
  assert.match((await stopped.enf.onResult("X", agreeingEp().first_at, agreeingEp())).reason, /stopped/);
});

test("close-efficiency gate defers → no close and the live streak is left alone", async () => {
  const h = harness({ gateDefers: true });
  h.breach();
  const r = await h.enf.onResult("X", agreeingEp().first_at, agreeingEp());
  assert.equal(r.fired, false);
  assert.match(r.reason, /close-efficiency/);
  assert.ok(!h.calls.includes("claim:consume"));
});

test("a close that was sent but not closed at the check → still fired by the re-read, close_confirmed false; a throw is contained", async () => {
  for (const o of [{ closeFails: true }, { closeThrows: true }]) {
    const h = harness(o);
    h.breach();
    const r = await h.enf.onResult("X", agreeingEp().first_at, agreeingEp());
    assert.equal(r.fired, false);
    assert.equal(r.closeFailed, true);
    const n = h.calls.find((c) => c.startsWith("note:"));
    assert.ok(n && n.includes('"close_confirmed":false') && !n.includes("fired_by_reread"), n);
    assert.equal(h.flags.mgmtBusy, false);
  }
});

test("a close put off in the wallet-operation queue, or never tried → fired_by_reread false, not a failed close", async () => {
  for (const o of [{ putOff: true }, { notTried: true }]) {
    const h = harness(o);
    h.breach();
    const r = await h.enf.onResult("X", agreeingEp().first_at, agreeingEp());
    assert.deepEqual([r.fired, r.closeFailed], [false, false]);
    const n = h.calls.find((c) => c.startsWith("note:"));
    assert.ok(n.includes('"fired_by_reread":false') && n.includes("close not sent") && !n.includes("close_confirmed"), n);
    assert.deepEqual([h.enf.stats().fired, h.enf.stats().declined, h.enf.stats().close_failed], [0, 1, 0]);
    assert.equal(h.flags.mgmtBusy, false);
  }
});

test("after a put-off close the live rule confirms and closes on its own; the record does not credit the re-read", async () => {
  Date.now = () => clock;
  T._resetTrailRereadForTests();
  try {
    const cfg = mgmt("enforce");
    const { a, registration, launch, applied, exit, p } = await breachOn("PUTOFF", cfg);
    let sends = 0;
    const enf = E.createTrailRereadEnforcer({
      mode: () => "enforce", waitBlocker: () => null, processBlocker: () => null, now: () => clock,
      claimState: (addr, o) => S.claimTrailRereadEnforce(addr, { ...o, mgmtConfig: cfg }),
      runExclusive: async (check, work) => { const b = check(); return b ? { ran: false, reason: b } : { ran: true, result: await work() }; },
      applyExitGates: async (_p, x) => x, buildExitAction: async (_p, x, extra) => ({ action: "CLOSE", ...x, ...extra }),
      executeManagementActions: async (_ps, map) => { sends++; const { on_close: c } = map.get(a); c.before(); c.after("put off", { deferred: true }); return "close put off"; },
      isClosed: (addr) => pos(addr).closed === true, clearPriceHistory: () => {}, noteEnforce: S.noteTrailRereadEnforce,
    });
    enf.noteBreach(a, launch.first_at, { p, exit, registration });
    const r = await enf.onResult(a, launch.first_at, applied.episode);
    assert.deepEqual([sends, r.fired, pos(a).closed ?? false], [1, false, false]);
    assert.equal(T.findTrailRereadEpisode(pos(a), launch.first_at).fired_by_reread, false);
    const first = await tick(a, 25, 1.38, -503, cfg);
    assert.deepEqual([first.registration.action ?? first.exit.action, first.registration.count, first.registration.fire === true], ["TRAILING_TP", 1, false]);
    const second = await tick(a, 30, 1.36, -503, cfg);
    assert.equal(second.registration.fire, true, "the live rule fires on its second reading");
    const rec = buildPerfRecord({ source: "closed_api", tracked: pos(a), close: { position: a, pool: "y", pool_name: "TRE-SOL", minutes_held: 10, minutes_oor: 0 } });
    assert.equal(rec.trail_reread_shadow.recent.some((e) => e.fired_by_reread === true || e.live_outcome === "fired_by_reread"), false);
  } finally { Date.now = realNow; T._resetTrailRereadForTests(); }
});

test("a close that was never sent (buildExitAction throws) → fired_by_reread false", async () => {
  const calls = [];
  const e2 = E.createTrailRereadEnforcer({
    mode: () => "enforce", waitBlocker: () => null, processBlocker: () => null, claimState: () => null,
    runExclusive: async (check, work) => { const b = check(); if (b) return { ran: false, reason: b }; return { ran: true, result: await work() }; },
    applyExitGates: async (_p, x) => x, buildExitAction: async () => { throw new Error("no builder"); },
    executeManagementActions: async () => { calls.push("execute"); return "x"; }, isClosed: () => false, clearPriceHistory: () => {},
    noteEnforce: (a, f, fields) => calls.push(`note:${JSON.stringify(fields)}`), log: () => {},
  });
  e2.noteBreach("X", agreeingEp().first_at, { p: { position: "X", pair: "X-SOL", pnl_pct: 1.4 }, exit: { action: "TRAILING_TP", reason: "Trailing TP: x)" }, registration: { started_at: "S" } });
  const r = await e2.onResult("X", agreeingEp().first_at, agreeingEp());
  assert.equal(r.fired, false);
  assert.ok(!calls.includes("execute"));
  assert.ok(calls.some((c) => c.includes('"fired_by_reread":false') && c.includes("close not sent")));
});

// ── the state side through the real state functions ─────────────────────────────────────────────
const realNow = Date.now;
let clock = realNow();
const mgmt = (mode) => ({
  trailingTakeProfit: true, trailingTriggerPct: 2, trailingDropPct: 1.5, trailingMinPnlPct: null, trailingOvershootPct: 0.5,
  stopLossPct: -15, twapGuardEnabled: false, adoptedProfitGraceMinutes: 60, harvestStraddleGraceMinutes: 60,
  graceShadowEnabled: true, graceLockShadowMode: "shadow", readingGuardMode: "shadow", trailRereadShadowMode: mode,
});
const T0 = Date.parse("2026-12-17T06:00:00+07:00");
const at = (sec) => T0 + sec * 1000;
const row = (pnl, bin) => ({ pnl_pct: pnl, effective_pnl_pct: pnl, in_range: true, active_bin: bin, lower_bin: -700, upper_bin: -400, bin_step: 100, pnl_basis: "sol", pnl_management_ready: true, pnl_quality: "valid", pair: "TRE-SOL" });
let seq = 0;
const made = [];
const mk = (tag) => {
  const a = `TEST_TRAIL_REREAD_ENF_${tag}_${realNow()}_${seq++}`;
  S.trackPosition({ position: a, pool: "POOL_TRE", pool_name: "TRE-SOL", amount_sol: 1, initial_value_usd: 1, strategy: "spot", bin_range: { min: -700, max: -400 }, active_bin: -500, bin_step: 100 });
  made.push(a);
  return a;
};
const pos = (a) => S.getTrackedPosition(a);
const answering = async (pnl, bin) => ({ status: "ok", pnl_pct: pnl - 0.1, slot: 5000 + bin + 2, slot_max: 5000 + bin + 2, endpoint: "helius#1", active_bin: bin });
async function tick(a, sec, pnl, bin, cfg, reread = answering, fresh = true) {
  clock = at(sec);
  const p = row(pnl, bin);
  if (fresh) S.confirmPeak(a, pnl, 2);
  const exit = S.updatePnlAndCheckExits(a, p, cfg);
  const registration = S.registerExitSignal(a, exit?.action ?? null, exit?.confirm_ticks ?? 2, null, { fresh });
  const r = S.noteTrailRereadReading(a, {
    kind: "reading", source: "poller", pair: p.pair, fresh, suspect: false, ready: true, pnl, activeBin: bin, readSlot: 5000 + bin, readSlotMax: 5000 + bin, readEndpoint: "helius#0",
    capitalSol: pos(a)?.amount_sol, capitalRebasePending: false, peakPct: pos(a)?.peak_pnl_pct,
    exit: exit ? { action: exit.action, threshold_pnl_pct: exit.threshold_pnl_pct ?? null, peak_pnl_pct: exit.peak_pnl_pct ?? null } : null,
    registration: { fire: registration.fire === true, count: registration.count ?? 0, action: registration.action ?? null, stale: registration.stale === true },
    gate: {},
  }, cfg, clock);
  let applied = null;
  if (r?.launch) {
    await T.runTrailReread({ read: () => reread(pnl, bin), timeoutMs: 20, onResult: (res) => { applied = S.noteTrailRereadResult(a, r.launch.first_at, res); } });
  }
  return { exit, registration, launch: r?.launch ?? null, applied, p };
}
const ARM = [[0, 1.0, -500], [5, 3.0, -495], [10, 3.2, -494], [15, 3.1, -494]];
async function breachOn(tag, cfg) {
  const a = mk(tag);
  for (const [t, v, b] of ARM) await tick(a, t, v, b, cfg);
  const b = await tick(a, 20, 1.4, -503, cfg);
  return { a, ...b };
}

test("state claim: clean → consumes the live streak in one write, marks the episode; the close ends it fired_by_reread; the perf record carries it", async () => {
  Date.now = () => clock;
  T._resetTrailRereadForTests();
  try {
    const cfg = mgmt("enforce");
    const { a, registration, launch, applied } = await breachOn("CLEAN", cfg);
    assert.ok(launch, "an episode opened");
    assert.equal(registration.count, 1);
    assert.equal(applied.episode.agrees, true);
    const claim = { firstAt: launch.first_at, startedAt: registration.started_at, mgmtConfig: cfg };
    assert.equal(S.claimTrailRereadEnforce(a, { ...claim, startedAt: "wrong" }), "the live trailing streak restarted since the first breach");
    assert.equal(S.claimTrailRereadEnforce(a, { ...claim, mgmtConfig: mgmt("shadow") }), "trailRereadShadowMode=shadow");
    assert.equal(S.claimTrailRereadEnforce(a, claim), null, "check only");
    assert.equal(pos(a).pending_exit_action, "TRAILING_TP", "check only writes nothing");
    assert.equal(S.claimTrailRereadEnforce(a, { ...claim, consume: true }), null);
    const p = pos(a);
    assert.equal(p.pending_exit_action, null);
    assert.equal(p.pending_exit_count, 0);
    assert.equal(p.pending_exit_started_at, null);
    assert.equal(p.trail_reread_shadow.open.enforced, true);
    assert.equal(p.trail_reread_shadow.open.fired_by_reread, true);
    assert.equal(S.claimTrailRereadEnforce(a, { ...claim, consume: true }), "the enforce path already acted on this episode", "never twice");
    // the perf record built at the close (episode still open) ends it fired_by_reread
    const rec = buildPerfRecord({ source: "closed_api", tracked: pos(a), close: { position: a, pool: "y", pool_name: "TRE-SOL", minutes_held: 10, minutes_oor: 0 } });
    const ep = rec.trail_reread_shadow.recent.at(-1);
    assert.equal(ep.live_outcome, "fired_by_reread");
    assert.equal(ep.enforced, true);
    assert.equal(ep.fired_by_reread, true);
    S.recordClose(a, "Trailing TP: test");
    S.noteTrailRereadClosed(a);
    assert.equal(pos(a).trail_reread_shadow.recent.at(-1).live_outcome, "fired_by_reread");
    assert.equal(pos(a).trail_reread_shadow.counts.fired_by_reread, 1);
    assert.equal(S.claimTrailRereadEnforce(a, claim), "position already closed");
  } finally { Date.now = realNow; T._resetTrailRereadForTests(); }
});

test("state claim refuses: HOLD, profit grace, the live rule moved on, a capital re-base", async () => {
  Date.now = () => clock;
  T._resetTrailRereadForTests();
  try {
    const cfg = mgmt("enforce");
    const h = await breachOn("HOLD", cfg);
    S.setPositionHold(h.a, true, "test");
    assert.equal(S.claimTrailRereadEnforce(h.a, { firstAt: h.launch.first_at, startedAt: h.registration.started_at, mgmtConfig: cfg, consume: true }), "position is on HOLD");

    T._resetTrailRereadForTests();
    const g = await breachOn("GRACE", cfg);
    pos(g.a).profit_grace_until = new Date(clock + 30 * 60_000).toISOString();
    assert.equal(S.claimTrailRereadEnforce(g.a, { firstAt: g.launch.first_at, startedAt: g.registration.started_at, mgmtConfig: cfg }), "a profit grace is active");

    T._resetTrailRereadForTests();
    const c = await breachOn("CAPITAL", cfg);
    pos(c.a).capital_rebase_pending = { from_sol: 1, to_sol: 2 };
    assert.equal(S.claimTrailRereadEnforce(c.a, { firstAt: c.launch.first_at, startedAt: c.registration.started_at, mgmtConfig: cfg }), "a capital re-base is pending");
    pos(c.a).capital_rebase_pending = null;

    T._resetTrailRereadForTests();
    const m = await breachOn("MOVED", cfg);
    // the next reading went back above the threshold: the live streak cleared, the episode cancelled
    await tick(m.a, 25, 1.9, -500, cfg);
    assert.match(S.claimTrailRereadEnforce(m.a, { firstAt: m.launch.first_at, startedAt: m.registration.started_at, mgmtConfig: cfg }), /no longer open|no longer pending|no longer armed/);

    T._resetTrailRereadForTests();
    const f = await breachOn("FIRED", cfg);
    // the live rule confirmed first (second distinct reading under the threshold)
    const second = await tick(f.a, 25, 1.35, -503, cfg);
    assert.equal(second.registration.fire, true);
    assert.match(S.claimTrailRereadEnforce(f.a, { firstAt: f.launch.first_at, startedAt: f.registration.started_at, mgmtConfig: cfg, consume: true }), /no longer open|no longer pending/);
  } finally { Date.now = realNow; T._resetTrailRereadForTests(); }
});

test("enforcer + real state: one close, then the live rule cannot fire it again", async () => {
  Date.now = () => clock;
  T._resetTrailRereadForTests();
  try {
    const cfg = mgmt("enforce");
    const { a, registration, launch, applied, exit, p } = await breachOn("E2E", cfg);
    const executed = [];
    const enf = E.createTrailRereadEnforcer({
      mode: () => "enforce", waitBlocker: () => null, processBlocker: () => null,
      claimState: (addr, o) => S.claimTrailRereadEnforce(addr, { ...o, mgmtConfig: cfg }),
      runExclusive: async (check, work) => { const b = check(); if (b) return { ran: false, reason: b }; return { ran: true, result: await work() }; },
      applyExitGates: async (_p, x) => x,
      buildExitAction: async (_p, x, extra) => ({ action: "CLOSE", reason: x.reason, family: x.family, ...extra }),
      executeManagementActions: async (positions, map) => { executed.push(map.get(positions[0].position)); S.recordClose(positions[0].position, map.get(positions[0].position).reason); return "closed"; },
      isClosed: (addr) => pos(addr)?.closed === true,
      clearPriceHistory: (addr) => S.noteTrailRereadClosed(addr),
      noteEnforce: (addr, fa, fields) => S.noteTrailRereadEnforce(addr, fa, fields),
      log: () => {},
    });
    enf.noteBreach(a, launch.first_at, { p, exit, registration });
    const r = await enf.onResult(a, launch.first_at, applied.episode);
    assert.equal(r.fired, true, JSON.stringify(r));
    assert.equal(executed.length, 1);
    assert.equal(pos(a).closed, true);
    const ep = pos(a).trail_reread_shadow.recent.at(-1);
    assert.equal(ep.live_outcome, "fired_by_reread");
    assert.equal(ep.fired_by_reread, true);
    // the poller's next reading on the closed row: registerExitSignal never fires again
    const after = S.registerExitSignal(a, "TRAILING_TP", 2, null, { fresh: true });
    assert.equal(after.fire, false);
    assert.equal((await enf.onResult(a, launch.first_at, applied.episode)).fired, false);
  } finally { Date.now = realNow; T._resetTrailRereadForTests(); }
});

// ── shadow / off: unchanged ─────────────────────────────────────────────────────────────────────
test("shadow episodes carry no enforce field; shadow and off give the same exits as before", async () => {
  Date.now = () => clock;
  T._resetTrailRereadForTests();
  try {
    const sh = await breachOn("SHADOW", mgmt("shadow"));
    const ep = pos(sh.a).trail_reread_shadow.open;
    for (const k of ["enforced", "fired_by_reread", "enforce_declined", "enforce_fired_at", "enforce_close_failed"]) assert.ok(!(k in ep), k);
    assert.deepEqual(Object.keys(pos(sh.a).trail_reread_shadow.counts).sort(), ["agrees", "cancelled", "confirmed", "contradicted", "disagrees", "dropped", "reread_not_ok", "reread_ok", "superseded", "unresolved"]);
    // the shadow claim always refuses: no state write in shadow
    assert.equal(S.claimTrailRereadEnforce(sh.a, { firstAt: sh.launch.first_at, startedAt: sh.registration.started_at, mgmtConfig: mgmt("shadow"), consume: true }), "trailRereadShadowMode=shadow");
    assert.equal(pos(sh.a).pending_exit_action, "TRAILING_TP");
    // live rule unchanged in shadow and in enforce-without-a-close: confirmed on the next distinct reading
    for (const mode of ["shadow", "off", "enforce"]) {
      T._resetTrailRereadForTests();
      const b = await breachOn(`LIVE_${mode}`, mgmt(mode));
      const t2 = await tick(b.a, 25, 1.35, -503, mgmt(mode));
      assert.equal(t2.registration.fire, true, mode);
      assert.equal(t2.exit.action, "TRAILING_TP");
    }
  } finally { Date.now = realNow; T._resetTrailRereadForTests(); }
});

// ── whole base tree vs this tree: modes shadow and off are byte-identical ───────────────────────
const BASE_COMMIT = "32c57b0"; // experimental before the enforce mode (2026-12-17)
const WT = fileURLToPath(new URL("..", import.meta.url));
const DRIVER = fileURLToPath(new URL("./trail-reread-enforce-driver.js", import.meta.url));
const tmpDirs = [];
const gitAt = (args, opts = {}) => execFileSync("git", ["-C", WT, ...args], { stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1 << 28, ...opts });
function hasGit() { try { execFileSync("git", ["--version"], { stdio: "ignore" }); return fs.existsSync(path.join(WT, ".git")); } catch (e) { return false; } }
function runDriver(root) {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "trdrv-"));
  tmpDirs.push(data);
  return execFileSync(process.execPath, [DRIVER, root], { env: { ...process.env, MERIDIAN_DATA_DIR: data }, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1 << 28 }).toString();
}
test("modes shadow and off: every registration, tracked row and perf record equals the base commit's", (t) => {
  if (!hasGit()) { t.skip("no git checkout"); return; }
  assert.doesNotThrow(() => gitAt(["cat-file", "-e", `${BASE_COMMIT}^{commit}`]), `commit ${BASE_COMMIT} is missing`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `trtree-${BASE_COMMIT}-`));
  tmpDirs.push(dir);
  execFileSync("tar", ["-x", "-C", dir], { input: gitAt(["archive", "--format=tar", BASE_COMMIT]) });
  fs.symlinkSync(fs.realpathSync(path.join(WT, "node_modules")), path.join(dir, "node_modules"));
  const base = JSON.parse(runDriver(dir));
  const cur = JSON.parse(runDriver(WT));
  assert.deepEqual(Object.keys(cur).sort(), Object.keys(base).sort());
  for (const k of Object.keys(base)) assert.deepEqual(cur[k], base[k], k);
  // coverage: the sequences confirmed a trailing close and opened episodes with each re-read kind
  assert.ok(base.shadow_agreeing.regs.some((r) => r[1] === "TRAILING_TP" && r[3] === true));
  assert.equal(base.shadow_agreeing.record.trail_reread_shadow.episodes, 2);
  assert.equal(base.off_agreeing.record.trail_reread_shadow, null);
});

// ── the grader: promote, the revert check ───────────────────────────────────────────────────────
const DEF = experimentById("trailing-reread-confirm");
const NOW = Date.parse("2026-12-30T00:00:00Z");
let recSeq = 0;
function rec({ outcome = "confirmed", fired = false, unconfirmed = false, threshold = 1.5, final = 1.1, quality = null, at = null } = {}) {
  const i = recSeq++;
  const fa = at || new Date(Date.parse("2026-12-02T00:00:00Z") + i * 3_600_000).toISOString();
  return {
    position: `R${i}`, pool_name: `R${i}-SOL`, recorded_at: fa, pnl_pct: final, amount_sol: 1, exit_family: "trailing_tp",
    ...(quality ? { post_close: { exit_quality: { verdict: quality } } } : {}),
    trail_reread_shadow: { episodes: 1, recent: [{ first_at: fa, first_pnl_pct: 1.3, threshold_pct: threshold, capital_sol: 1, reread_status: "ok", reread_pnl_pct: 1.3, agrees: true, gap_pp: 0.1, live_outcome: unconfirmed ? "unresolved" : fired ? "fired_by_reread" : outcome, live_signal_pnl_pct: outcome === "confirmed" ? 1.2 : null, ...(fired || unconfirmed ? { enforced: true, fired_by_reread: true } : {}), ...(unconfirmed ? { close_confirmed: false } : {}) }], open: null, counts: {} },
  };
}

test("grader: enforce built but never automatic → met gives escalate (the operator decides); enforced episodes are not summed", () => {
  assert.equal(DEF.enforceBuilt, true);
  assert.equal(DEF.autoPromote, false);
  assert.equal(DEF.revertCloses, "trail_reread_fired");
  const g = L.gradeExperiment(DEF, Array.from({ length: 30 }, () => rec()), { now: NOW });
  assert.equal(g.verdict, "met");
  assert.equal(g.robust.all_pass, true);
  assert.equal(L.actionFor(g), "escalate");
  const withFired = L.gradeExperiment(DEF, [...Array.from({ length: 30 }, () => rec()), rec({ fired: true, final: 9 })], { now: NOW });
  assert.equal(withFired.metrics.episodes.sum_delta_sol, g.metrics.episodes.sum_delta_sol);
  assert.equal(L.gradeExperiment(DEF, [], { now: NOW, cfg: { trailRereadShadowMode: "enforce" } }).verdict, "already_enforced");
  // other experiments keep promote (no autoPromote field)
  assert.equal(L.actionFor({ verdict: "met", enforceBuilt: true, mode: "shadow", robust: { all_pass: true } }), "promote");
  const sched = JSON.parse(fs.readFileSync(new URL("../scripts/experiments/schedule.json", import.meta.url), "utf8"));
  assert.equal(sched.experiments["trailing-reread-confirm"].on_met_kind, "proposal");
});

test("revert check (amended 2026-12-17): fired closes only; 2 spurious agreements; early exits against the live-confirmed control", () => {
  const promoted = "2026-12-18T00:00:00Z";
  const late = (o) => rec({ ...o, at: new Date(Date.parse("2026-12-19T00:00:00Z") + (recSeq++) * 60_000).toISOString() });
  const n = (k, o) => Array.from({ length: k }, () => late(o));
  // live trailing closes (not fired by the re-read) never count as the rule's
  const live = n(10, { quality: "early_exit" });
  assert.equal(L.revertCheck(DEF, live, promoted).n_closes, 0);
  assert.equal(L.revertCheck(DEF, live, promoted).verdict, "insufficient");
  // spurious agreement: one close 1.2 pp above the threshold is not enough; two are
  const one = L.revertCheck(DEF, [late({ fired: true, threshold: 1.5, final: 2.7, quality: "good_exit" })], promoted);
  assert.equal(one.verdict, "insufficient");
  assert.equal(one.above_threshold.length, 1);
  const two = L.revertCheck(DEF, [late({ fired: true, threshold: 1.5, final: 2.7 }), late({ fired: true, threshold: 1.5, final: 3.0 })], promoted);
  assert.equal(two.verdict, "revert");
  assert.match(two.reason, /above the threshold/);
  // 1.0 pp above is not more than 1 pp
  assert.equal(L.revertCheck(DEF, [late({ fired: true, threshold: 1.5, final: 2.5 }), late({ fired: true, threshold: 1.5, final: 2.5 })], promoted).verdict, "insufficient");
  // a close sent but unconfirmed at the check counts as the rule's
  const unc = L.revertCheck(DEF, [late({ unconfirmed: true, final: 2.7 }), late({ fired: true, final: 2.9 })], promoted);
  assert.equal(unc.n_closes, 2);
  assert.equal(unc.unconfirmed_closes, 1);
  assert.equal(unc.verdict, "revert");
  // 8 scored, early 5 > good 3 (62.5 %); control 4 scored with 1 early (25 %) → +37.5 pp → revert
  const fired = [...n(5, { fired: true, quality: "early_exit" }), ...n(3, { fired: true, quality: "good_exit" })];
  const ctrlLow = [...n(1, { quality: "early_exit" }), ...n(3, { quality: "good_exit" })];
  const rv = L.revertCheck(DEF, [...fired, ...ctrlLow], promoted);
  assert.equal(rv.verdict, "revert", rv.reason);
  assert.equal(rv.control.n_scored, 4);
  // the same fired closes, control at 50 % → +12.5 pp < 20 → keep
  const ctrlHigh = [...n(2, { quality: "early_exit" }), ...n(2, { quality: "good_exit" })];
  assert.equal(L.revertCheck(DEF, [...fired, ...ctrlHigh], promoted).verdict, "keep");
  // no scored control close → insufficient, not revert
  assert.equal(L.revertCheck(DEF, fired, promoted).verdict, "insufficient");
  // early ≤ good → keep whatever the control
  const ok = [...n(4, { fired: true, quality: "early_exit" }), ...n(4, { fired: true, quality: "good_exit" })];
  assert.equal(L.revertCheck(DEF, [...ok, ...n(4, { quality: "good_exit" })], promoted).verdict, "keep");
  // before promotion: not counted
  assert.equal(L.revertCheck(DEF, Array.from({ length: 9 }, () => rec({ fired: true, quality: "early_exit" })), promoted).n_closes, 0);
});

test("update_config refuses trailRereadShadowMode=enforce (operator-only, user-config.json); load and hot reload keep it", async () => {
  const { executeTool } = await import("../tools/executor.js");
  const { config, reloadScreeningThresholds } = await import("../config.js");
  const before = config.management.trailRereadShadowMode;
  try {
    assert.equal((await executeTool("update_config", { changes: { trailRereadShadowMode: "off" }, reason: "test" })).success, true);
    assert.equal(config.management.trailRereadShadowMode, "off");
    await executeTool("update_config", { changes: { trailRereadShadowMode: "enforce" }, reason: "test" });
    assert.equal(config.management.trailRereadShadowMode, "off", "enforce is rejected by update_config");
    assert.equal((await executeTool("update_config", { changes: { trailRereadShadowMode: "shadow" }, reason: "test" })).success, true);
    assert.equal(config.management.trailRereadShadowMode, "shadow");
    if (typeof reloadScreeningThresholds === "function") {
      reloadScreeningThresholds({ trailRereadShadowMode: "enforce" });
      assert.equal(config.management.trailRereadShadowMode, "enforce", "hot reload from user-config.json takes enforce");
    }
  } finally { config.management.trailRereadShadowMode = before; }
});

// ── wiring (index.js cannot be driven with fakes) ───────────────────────────────────────────────
test("wiring: the exclusive runner, the hook on the re-read result, the stop step, the process blockers", () => {
  const idx = fs.readFileSync(new URL("../index.js", import.meta.url), "utf8");
  assert.match(idx, /const runTrailRereadExclusive = async \(check, work\) => \{\n\s*const blocker = check\(\);\n\s*if \(blocker \|\| _managementBusy \|\| _pnlPollBusy \|\| _pnlPollTickActive\) \{\n[^\n]*\n\s*\}\n\s*const releaseManagementFlag = _managementFlag\.take\("trail_reread_close"\);\n\s*try \{\n\s*_pnlPollBusy = true;\n\s*_pnlPollTickActive = true;\n\s*return \{ ran: true, result: await work\(\) \};\n\s*\} finally \{\n\s*releaseManagementFlag\(\);[^\n]*\n\s*_pnlPollBusy = false;\n\s*_pnlPollTickActive = false;/);
  assert.match(idx, /const applied = noteTrailRereadResult\(positionAddress, launch\.first_at, result\);\n[^\n]*\n\s*void _trailRereadEnforcer\.onResult\(positionAddress, launch\.first_at, applied\?\.changed \? applied\.episode : null\)\.catch\(\(\) => \{\}\);/);
  assert.match(idx, /if \(r\?\.launch\) \{\n\s*_trailRereadEnforcer\.noteBreach\(p\.position, r\.launch\.first_at, \{ p, exit, registration \}\);[^\n]*\n\s*launchTrailReread\(p\.position, p\.pool, r\.launch\);/);
  assert.match(idx, /\["trail re-read close runner", \(\) => \{ _trailRereadRuntime = null; \}\]/);
  const pb = idx.slice(idx.indexOf("const trailRereadProcessBlocker"), idx.indexOf("const runTrailRereadExclusive"));
  for (const needle of ["isDraining()", "_commandCloseInFlight", "isPositionCloseInFlight(addr)", "pollerSkipReason(", "_screeningExclusive.active()", "_skimSendInFlight", "_pnlDiscoveryBusy"]) assert.ok(pb.includes(needle), needle);
  assert.ok(!/trailRereadShadowMode=enforce is not built/.test(idx), "the old 'not built' warning is gone");
  const dl = fs.readFileSync(new URL("../tools/dlmm.js", import.meta.url), "utf8");
  assert.match(dl, /export function isPositionCloseInFlight\(position_address\)/);
});

test.after(() => {
  Date.now = realNow;
  for (const d of tmpDirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} }
  for (const a of made) { try { if (!S.getTrackedPosition(a)?.closed) S.recordClose(a, "test"); } catch {} }
});
