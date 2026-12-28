// Position agent on the real index.js wiring (test/agent-harness.js): a latched rule exit has deadlines of its
// own. Each case is one in which a reviewer lost far more than the loss limit because the poller stood still.
import { h, I, S, config, open, tick, ticks, advance, flush, reset, closes, mode } from "./agent-harness.js";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

const FALL = 0.44; // pp per second
const defer = (minutes = 999) => (o) => (o.urgent ? { action: "defer", minutes, floor_pnl_pct: -99, reason: "wait" } : { action: "hold", reason: "x" });
const silent = () => ({ after: 3_600_000, json: {} });
beforeEach(() => reset());

/** A position whose stop is deferred, with its limit. */
async function deferredStop(minutes) {
  h.answer = defer(minutes);
  await mode("on");
  const w = open({ pnl: -10 });
  await ticks(4);
  w.pnl = -22.6;
  await ticks(3);
  assert.equal(w.row().agent_deferral?.class, "stop");
  return w;
}
/** The price falls, second by second, with a poller attempt every 5 s, until the position is closed. */
async function fall(w, { maxSec = 600, each = () => {} } = {}) {
  const t0 = Date.now(), at0 = w.pnl;
  for (let s = 0; s < maxSec && !w.row().closed; s++) {
    if (s % 5 === 0) { void tick(); await flush(); }
    w.pnl = Math.max(-95, Math.round((at0 - FALL * (s + 1)) * 100) / 100); w.bin = -Math.round((at0 - w.pnl) * 1.4);
    await advance(1000, 250);
    each(s);
  }
  const c = closes().at(-1);
  return { sec: (c.at - t0) / 1000, pnl: c.pnl, reason: c.args.reason, count: closes().filter((x) => x.done).length };
}

test("the poller stands still during a stop deferral: closed within 20 s plus landing, whoever holds it up", async () => {
  const cases = {
    "a screening cycle of 25 s": () => { I.__set({ screening: true }); return (s) => { if (s === 25) I.__set({ screening: false }); }; },
    "a screening cycle of 195 s": () => { I.__set({ screening: true }); return (s) => { if (s === 195) I.__set({ screening: false }); }; },
    "a management cycle that keeps its flag 30 s": () => { void I.__manage(h.rows(), 30_000); },
    "a management cycle that keeps its flag 5 min": () => { void I.__manage(h.rows(), 300_000); },
    "an owner discovery that hangs": () => { I.__set({ discovery: true }); },
  };
  for (const [name, start] of Object.entries(cases)) {
    reset();
    const w = await deferredStop();
    const { floor_pnl_pct: floor } = w.row().agent_deferral;
    h.closeMs = 2_000;
    const each = start();
    const r = await fall(w, { each });
    assert.equal(r.count, 1, name);
    assert.match(r.reason, /^Stop loss: .*(ended without a usable reading|loss limit)/, name);
    assert.ok(r.sec <= 22, `${name}: ${r.sec} s`);
    assert.ok(floor - r.pnl <= FALL * (20 + 5 + 2), `${name}: limit ${floor}, closed at ${r.pnl}`);
    console.log(`# ${name}: limit ${floor} %, sent after ${r.sec} s, landed at ${r.pnl} %`);
    await advance(310_000, 5_000);
    assert.deepEqual(I.__flags(), { management: false, poll: false, tick: false }, name);
  }
});

test("a poller that runs: the limit itself closes, one tick late at most", async () => {
  const w = await deferredStop();
  const { floor_pnl_pct: floor } = w.row().agent_deferral;
  const r = await fall(w);
  assert.match(r.reason, /loss limit/);
  assert.ok(floor - r.pnl <= FALL * 6, `${floor} ${r.pnl}`);
});

test("readings nobody may use: a stop deferral ends after 20 s (not ready, or suspect), a softer one after 60 s", async () => {
  for (const kind of ["not ready", "suspect"]) {
    reset();
    const w = await deferredStop();
    if (kind === "not ready") w.ready = false;
    w.pnl = -60; // the bin stands still: the valuation guard calls it suspect
    const t0 = Date.now();
    for (let i = 0; i < 12 && !w.row().closed; i++) await ticks(1);
    assert.equal(w.row().closed, true, kind);
    assert.ok(closes().at(-1).at - t0 <= 25_000, `${kind}: ${closes().at(-1).at - t0}`);
  }
  reset();
  await mode("on");
  const w = open({ pnl: 8 });
  h.answer = defer(30);
  await ticks(4);
  w.pnl = 6;
  await ticks(3);
  assert.equal(w.row().agent_deferral?.family, "trailing_tp");
  w.ready = false;
  await ticks(10);
  assert.equal(closes().length, 0);
  await ticks(4);
  assert.equal(closes().length, 1);
  assert.match(closes()[0].args.reason, /^Trailing TP: .*ended without a usable reading/);
});

test("time is up and nobody can judge: the stop closes, the softer rule goes back to the rules", async () => {
  const w = await deferredStop(1);
  const until = Date.parse(w.row().agent_deferral.until);
  while (Date.now() < until - 5_000) await ticks(1);
  w.ready = false;
  await ticks(3);
  assert.equal(w.row().closed, true);
  assert.ok(closes()[0].at - until <= 6_250, `${closes()[0].at - until}`);

  reset(); await mode("on");
  const v = open({ pnl: 8 });
  h.answer = defer(1);
  await ticks(4); v.pnl = 6; await ticks(3);
  const end = Date.parse(v.row().agent_deferral.until);
  while (Date.now() < end - 5_000) await ticks(1);
  v.ready = false;
  await ticks(3);
  assert.equal(v.row().agent_deferral, undefined);
  assert.equal(v.row().agent_history.deferrals[0].ended_by, "unjudged");
  assert.equal(closes().length, 0);
});

test("model silent: the close is sent within the window plus 2 s, whatever starts inside the window", async () => {
  const disturb = {
    nothing: () => {},
    "a screening cycle": () => I.__set({ screening: true }),
    "a management cycle": () => { void I.__manage(h.rows(), 60_000); },
    both: () => { I.__set({ screening: true }); void I.__manage(h.rows(), 60_000); },
  };
  for (const [family, windowMs, from, to] of [["stop_loss", 5_000, -10, -22.6], ["trailing_tp", 12_000, 8, 6.8]]) for (const [name, start] of Object.entries(disturb)) {
    reset(); await mode("on");
    h.answer = silent;
    const w = open({ pnl: from });
    await ticks(4);
    w.pnl = to;
    for (let i = 0; i < 6 && !w.row().agent_window; i++) { await tick(); await flush(); if (!w.row().agent_window) await advance(5_000); }
    assert.equal(w.row().agent_window?.family, family);
    const t0 = Date.now();
    await advance(1_000);
    start();
    const r = await fall(w, { maxSec: 80 });
    const took = closes()[0].at - t0;
    assert.ok(took <= windowMs + 2_000, `${family}, ${name}: ${took} ms`);
    assert.equal(r.count, 1);
    console.log(`# ${family}, ${name}: sent ${took} ms after the window opened, at ${closes()[0].pnl} %`);
    await advance(61_000, 1_000);
  }
});

test("while a stop waits no screening cycle starts, no skim, no model step of the management cycle", async () => {
  assert.equal(I._agentHooksForTest.stopPending(), false);
  await deferredStop();
  assert.equal(I._agentHooksForTest.stopPending(), true);
  h.logs.length = 0;
  assert.equal(await I.runScreeningCycle({ silent: true }), null);
  assert.equal(await I.runScreeningCycle({ silent: true }), null);
  assert.equal(h.logs.filter((l) => /Screening skipped — a stop loss is waiting/.test(l)).length, 1);
  assert.ok(!h.logs.some((l) => /Starting screening/.test(l)));
  I.__set({ screening: true });
  const v = open({ pnl: -23 });
  await ticks(1);
  assert.equal(v.row().agent_window, undefined);
  await mode("off");
  assert.equal(I._agentHooksForTest.stopPending(), false);
});

test("a close that fails: tried again as today, without a new window each time; the next breach is asked about again", async () => {
  await mode("on");
  h.answer = silent;
  const w = open({ pnl: -10 });
  await ticks(4);
  h.closeFails = 6;
  w.pnl = -22.6;
  for (let i = 0; i < 60 && !w.row().closed; i++) await ticks(1);
  assert.equal(w.row().closed, true);
  assert.equal(closes().length, 7);
  assert.equal(w.row().agent_history.windows.count, 1);

  reset(); await mode("on");
  h.answer = silent;
  const v = open({ pnl: -10 });
  await ticks(4);
  h.closeFails = 1; v.pnl = -22.6;
  for (let i = 0; i < 20 && closes().length < 1; i++) await ticks(1);
  v.pnl = -15; await ticks(2);
  v.pnl = -22.6;
  for (let i = 0; i < 4 && !v.row().agent_window; i++) { await tick(); await flush(); if (!v.row().agent_window) await advance(5_000); }
  assert.ok(v.row().agent_window, "a new breach, a new window");
});

test("a deferral whose close fails keeps closing without readings; off and stop leave no timer", async () => {
  const w = await deferredStop();
  h.closeFails = 2;
  w.ready = false;
  await ticks(12);
  assert.equal(w.row().closed, true);
  assert.equal(closes().length, 3);
  assert.equal(I._closeRunnerForTest.watching(), 0);

  const v = open({ pnl: -10 });
  await ticks(4); v.pnl = -22.6; await ticks(3);
  assert.equal(I._closeRunnerForTest.watching(), 1);
  await mode("off");
  assert.deepEqual([I._closeRunnerForTest.watching(), I._closeRunnerForTest.windowsOpen()], [0, 0]);
});

test("restart: a deferral read back from the row is watched from the start, also without a single reading", async () => {
  const w = await deferredStop();
  I._closeRunnerForTest.stop();
  I._agentHooksForTest.forget(w.position);
  assert.equal(I._closeRunnerForTest.watching(), 0);
  I.__startRuntime();
  assert.equal(I._closeRunnerForTest.watching(), 1);
  await advance(21_000);
  assert.equal(w.row().closed, true);
});

test("no fresh reading when the answer comes: nothing is granted, the rule acts", async () => {
  await mode("on");
  h.answer = (o) => (o.urgent ? { after: 3_000, json: { action: "defer", minutes: 9, floor_pnl_pct: -26, reason: "x" } } : { action: "hold", reason: "x" });
  const w = open({ pnl: -10 });
  await ticks(4);
  w.pnl = -22.6;
  h.answer = (o) => (o.urgent ? { after: 7_000, json: { action: "defer", minutes: 9, floor_pnl_pct: -26, reason: "x" } } : { action: "hold", reason: "x" });
  for (let i = 0; i < 6 && !w.row().agent_window; i++) { await tick(); await flush(); if (!w.row().agent_window) await advance(5_000); }
  w.ready = false;
  await tick();
  await advance(6_000);
  assert.equal(w.row().closed, true);
  assert.equal(closes().at(-1).record.agent.deferrals.length, 0);
});

test("the alert of a HOLD rule says closing only when it closes", async () => {
  for (const deferIt of [true, false]) {
    reset({ holdTakeProfitMode: "enforce", holdTakeProfitPct: 45 });
    await mode("on");
    const w = open({ pnl: 40, held: true });
    const { settle } = await import("./agent-harness.js");
    await settle();
    h.answer = (o) => (o.urgent ? (deferIt ? { action: "defer", minutes: 5, floor_pnl_pct: 44, reason: "x" } : { action: "let_rule_act", reason: "x" }) : { action: "hold", reason: "x" });
    h.html.length = 0;
    w.bin += 8; w.pnl = 47;
    await ticks(16);
    const said = h.html.filter((x) => /Take profit — HOLD overridden/.test(x)).length;
    if (deferIt) { assert.equal(w.row().agent_deferral?.family, "take_profit"); assert.equal(said, 0); assert.ok(h.html.some((x) => /Deferred take-profit|Deferred take profit/i.test(x))); }
    else { assert.equal(w.row().closed, true); assert.equal(said, 1); }
  }
});

test("index.js: the management cycle runs what is due first and gives up its model step while a stop waits", async () => {
  const fs = await import("node:fs");
  const src = fs.readFileSync(new URL("../index.js", import.meta.url), "utf8");
  assert.match(src, /writeHeartbeat\("management"\);\n\s+\/\/[^\n]*\n\s+if \(_agentHooks\.running\(\)\) await _closeRunner\.runDue\(getTrackedPositions\(true\)\);/);
  assert.match(src, /if \(llmPositions\.length > 0 && _agentHooks\.stopPending\(\)\) \{[\s\S]{0,500}?\} else if \(llmPositions\.length > 0\) \{/);
  assert.match(src, /_opportunityPollBusy \|\| _agentHooks\.stopPending\(\)\) return;/);
  assert.ok(config && S);
});
