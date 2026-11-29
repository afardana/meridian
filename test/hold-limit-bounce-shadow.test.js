/**
 * Hold-limit bounce exit — LOG ONLY (2026-11-29; docs/experiments/hold-limit-bounce-exit.md,
 * "Shadow stage (forward capture)"). At the thin-pool hold limit's proof the bot simulates
 * "close on the first 5 % bounce instead" (30 min limit, −15 pp floor, fill 10 s after the
 * trigger) and records it on the perf record. Nothing live changes.
 */
process.env.OPENAI_API_KEY = "mock-key";
process.env.OPENROUTER_API_KEY = "mock-key";
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";
delete process.env.TELEGRAM_BOT_TOKEN; // nothing is ever sent from a test

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const B = await import("../hold-limit-bounce-shadow.js");
const F = await import("../hold-limit-bounce-follower.js");
const S = await import("../state.js");
const L = await import("../lessons.js");
const PR = await import("../perf-record.js");
const { config } = await import("../config.js");
const { observeHeldPosition } = await import("../hold-observer.js");
const { exitFamilyFromReason } = await import("../exit-family.js");
await S.ensureStateInitialized();

const SEC = 1000, MIN = 60_000, H = 3_600_000;
const iso = (ms) => new Date(ms).toISOString();
let seq = 0;

// ── fake scheduler for the follower ──────────────────────────────────────────────────────────
function fakeClock(start) {
  let t = start, id = 0;
  const timers = new Map();
  return {
    now: () => t,
    setTimer: (fn, ms) => { const h = { id: ++id, at: t + ms, fn }; timers.set(h.id, h); return h; },
    clearTimer: (h) => { if (h) timers.delete(h.id); },
    pending: () => timers.size,
    async advance(ms) {
      const end = t + ms;
      for (;;) {
        const due = [...timers.values()].filter((h) => h.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        t = due.at;
        timers.delete(due.id);
        due.fn();
        for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
      }
      t = end;
    },
  };
}

// ── the state machine ────────────────────────────────────────────────────────────────────────
const T0 = Date.parse("2026-11-29T03:00:00Z");
const start = (o = {}) => B.startBounceShadow({ at: T0, pnl_f: -26.3, bin_f: -599, bin_step: 100, capital_sol: 1, lower_bin: -560, ...o });
const feedAll = (st, rows, params = {}) => {
  for (const [dtSec, pnl, bin, source = "own"] of rows) st = B.advanceBounceShadow(st, { pnl_pct: pnl, bin, at: T0 + dtSec * SEC, source }, params, T0 + dtSec * SEC).state;
  return st;
};

test("bounce bins: ceil(5 / (bin step / 100)) — every count is ≥ 5 % above the low", () => {
  assert.equal(B.bounceBinsFor(100), 5);
  assert.equal(B.bounceBinsFor(80), 7);
  assert.equal(B.bounceBinsFor(125), 4);
  assert.equal(B.bounceBinsFor(50), 10);
  assert.equal(B.bounceBinsFor(250), 2);
  assert.equal(B.bounceBinsFor(0), null);
  assert.equal(B.bounceBinsFor(null), null);
  for (const bs of [1, 10, 20, 25, 50, 80, 100, 125, 150, 200, 250, 400]) {
    const n = B.bounceBinsFor(bs);
    assert.ok(Math.pow(1 + bs / 1e4, n) - 1 >= 0.05 - 1e-12, `bin step ${bs}: ${n} bins`);
  }
  assert.equal(start({ bin_step: 80 }).bounce_bins, 7);
});

test("bounce: the low follows the price down; the first reading 5 % above it triggers; the fill is the first reading ≥ 10 s later", () => {
  let st = start();
  st = feedAll(st, [[5, -27, -600], [10, -28, -602], [15, -27.5, -601], [20, -26, -598]]);
  assert.equal(st.low_bin, -602);
  assert.equal(st.ended_by, null, "−598 is 4 bins above the low");
  st = feedAll(st, [[25, -24.5, -597]]);
  assert.equal(st.ended_by, "bounce");
  assert.equal(st.pnl_trigger, -24.5);
  assert.equal(st.wait_s, 25);
  assert.equal(st.pnl_fill, null);
  assert.equal(B.isBounceShadowOpen(st), true, "waiting for the fill");
  st = feedAll(st, [[30, -25, -598]]); // 5 s later: too early
  assert.equal(st.pnl_fill, null);
  st = feedAll(st, [[35, -25.6, -599]]); // 10 s after the trigger: the fill (the bounce reversed)
  assert.equal(st.pnl_fill, -25.6);
  assert.equal(st.fill_late, false);
  assert.equal(st.fill_at, iso(T0 + 35 * SEC));
  assert.equal(B.isBounceShadowOpen(st), false);
  assert.equal(st.readings, 8);
  // a finished simulation takes nothing more
  assert.equal(B.advanceBounceShadow(st, { pnl_pct: -10, bin: -500, at: T0 + 99 * SEC }, {}, T0 + 99 * SEC).state, st);
  assert.ok(Math.abs(B.bounceShadowDeltaSol(st) - (-25.6 + 26.3) / 100) < 1e-12);
});

test("fill latency: no reading within 60 s after the trigger → the trigger's figure, fill_late", () => {
  let st = feedAll(start(), [[5, -20, -594]]); // straight to a bounce
  assert.equal(st.ended_by, "bounce");
  const ex = B.expireBounceShadow(st, T0 + 66 * SEC);
  assert.equal(ex.finished, true);
  assert.equal(ex.state.pnl_fill, -20);
  assert.equal(ex.state.fill_late, true);
  assert.equal(B.expireBounceShadow(st, T0 + 64 * SEC).finished, false, "inside the 60 s window");
  // a reading that arrives later than 60 s does not count as the fill
  const late = B.advanceBounceShadow(st, { pnl_pct: -30, bin: -600, at: T0 + 70 * SEC }, {}, T0 + 70 * SEC).state;
  assert.equal(late.pnl_fill, -20);
  assert.equal(late.fill_late, true);
  // a reading inside 1 s of the last one is the same tick (the limit and the feed see one reading)
  assert.equal(B.advanceBounceShadow(start(), { pnl_pct: -26.3, bin: -599, at: T0 + 500 }, {}, T0 + 500).event, "duplicate");
});

test("time limit and hard floor", () => {
  // flat for 30 min: the first reading at/after t_f + 30 min triggers `time`
  let st = start();
  for (let s = 5; s < 1800; s += 60) st = feedAll(st, [[s, -27, -600]]);
  assert.equal(st.ended_by, null);
  st = feedAll(st, [[1800, -27.2, -600]]);
  assert.equal(st.ended_by, "time");
  st = feedAll(st, [[1810, -27.4, -600]]);
  assert.equal(st.pnl_fill, -27.4);
  // floor: PnL ≤ PnL_f − 15 pp closes at once (even when the bin also bounced)
  let fl = feedAll(start(), [[5, -35, -615], [10, -41.3, -620]]);
  assert.equal(fl.ended_by, "floor");
  assert.equal(fl.pnl_trigger, -41.3);
  assert.equal(feedAll(start(), [[5, -41.29, -612]]).ended_by, null, "just above the floor");
});

test("pool readings: valued from the bin, capped at the range's lower edge; a reading at or in the range ends `in_range`", () => {
  const st0 = { ...start({ pnl_f: -29.52, bin_f: -543, lower_bin: -530 }), source: "pool" };
  assert.ok(Math.abs(B.poolReadingPnl(st0, -534) - (70.48 * Math.pow(1.01, 9) - 100)) < 1e-3);
  assert.equal(B.poolReadingPnl(st0, -520), B.poolReadingPnl(st0, -530), "capped at the lower edge");
  const st = feedAll(st0, [[5, null, -544, "pool"], [15, null, -540, "pool"], [25, null, -530, "pool"]]);
  assert.equal(st.ended_by, "in_range");
  assert.equal(st.pnl_fill, st.pnl_trigger);
  assert.equal(st.pnl_fill, B.poolReadingPnl(st0, -530));
  assert.equal(st.source, "pool");
  assert.equal(st.low_bin, -544);
});

test("unresolved: no reading for 3 min; external ends; one simulation per position", () => {
  let st = start();
  assert.equal(B.expireBounceShadow(st, T0 + 179 * SEC).finished, false);
  const g = B.expireBounceShadow(st, T0 + 181 * SEC, "rpc down");
  assert.equal(g.state.ended_by, "unresolved");
  assert.match(g.state.end_reason, /no reading for 3 min \(rpc down\)/);
  // a reading after a 3-min gap ends it too, before being used
  const late = B.advanceBounceShadow(st, { pnl_pct: -20, bin: -590, at: T0 + 200 * SEC }, {}, T0 + 200 * SEC);
  assert.equal(late.state.ended_by, "unresolved");
  assert.equal(late.state.pnl_fill, null);
  // closed by something else
  const cl = B.endBounceShadow(st, "closed", "closed by tvl_floor", T0 + 30 * SEC);
  assert.equal(cl.ended_by, "closed");
  assert.equal(B.bounceShadowDeltaSol(cl), 0);
  // a forced end while a trigger waits for its fill takes NO figure: closed / unresolved, Δ 0
  const tr = feedAll(start(), [[5, -21, -594]]);
  const trc = B.endBounceShadow(tr, "closed", "closed by tvl_floor");
  assert.equal(trc.ended_by, "closed");
  assert.equal(trc.pnl_fill, null);
  assert.equal(trc.fill_late, false);
  assert.equal(trc.pnl_trigger, -21, "the trigger is kept for the record");
  assert.match(trc.end_reason, /closed by tvl_floor \(a bounce trigger was waiting for its fill\)/);
  assert.equal(B.bounceShadowDeltaSol(trc), 0);
  for (const why of ["hold released", "shutdown", "follower limit (3 at once)"]) {
    const u = B.endBounceShadow(tr, "unresolved", why);
    assert.equal(u.ended_by, "unresolved");
    assert.equal(u.pnl_fill, null);
  }
  // the fire needs a bin and a bin step
  assert.equal(B.startBounceShadow({ at: T0, pnl_f: -26, bin_f: null, bin_step: 100 }), null);
  assert.equal(B.startBounceShadow({ at: T0, pnl_f: -26, bin_f: -5, bin_step: 0 }), null);
});

test("record field at close: null without a fire; live hold-limit close → live_closed + pending; other close → closed", () => {
  assert.equal(B.holdLimitBounceRecordField({}, "x"), null);
  const st = start();
  const holdReason = "Thin-pool hold limit: PnL -26.30% at or under -25% for 60s on a held position (pool TVL at entry $42,623, under $100,000) — hard exit (overrides HOLD)";
  assert.equal(exitFamilyFromReason(holdReason), "hold_limit");
  const live = B.holdLimitBounceRecordField({ hold_limit_bounce_shadow: st }, holdReason);
  assert.equal(live.live_closed, true);
  assert.equal(live.source, "pool");
  assert.equal(live.ended_by, null);
  const other = B.holdLimitBounceRecordField({ hold_limit_bounce_shadow: st }, "TVL exit: pool TVL $8,000 …");
  assert.equal(other.ended_by, "closed");
  assert.equal(other.live_closed, false);
  assert.deepEqual(Object.keys(live).sort(), ["bin_f", "capital_sol", "end_reason", "ended_by", "fill_at", "fill_late", "fired_at", "live_closed", "low_bin", "pnl_f", "pnl_fill", "pnl_trigger", "readings", "source", "trigger_at", "wait_s"].sort());
  assert.equal(st.ended_by, null, "the helper does not mutate the position's state");
});

test("config: off | shadow; a stored enforce reads as shadow (flagged so it is logged once); update_config takes off | shadow only", async () => {
  assert.equal(config.management.holdLimitBounceMode, "shadow");
  assert.deepEqual(B.holdLimitBounceConfig({}), { mode: "shadow", enforceRequested: false });
  assert.deepEqual(B.holdLimitBounceConfig({ holdLimitBounceMode: "enforce" }), { mode: "shadow", enforceRequested: true });
  assert.equal(B.holdLimitBounceConfig({ holdLimitBounceMode: "off" }).mode, "off");
  assert.equal(B.holdLimitBounceConfig({ holdLimitBounceMode: "bogus" }).mode, "shadow");
  const { executeTool } = await import("../tools/executor.js");
  const before = config.management.holdLimitBounceMode;
  try {
    assert.equal((await executeTool("update_config", { changes: { holdLimitBounceMode: "off" }, reason: "test" })).success, true);
    assert.equal(config.management.holdLimitBounceMode, "off");
    await executeTool("update_config", { changes: { holdLimitBounceMode: "enforce" }, reason: "test" });
    assert.equal(config.management.holdLimitBounceMode, "off", "enforce is rejected");
    assert.equal((await executeTool("update_config", { changes: { holdLimitBounceMode: "shadow" }, reason: "test" })).success, true);
    assert.equal(config.management.holdLimitBounceMode, "shadow");
  } finally { config.management.holdLimitBounceMode = before; }
});

// ── through the real state.js + hold-observer.js + index.js checkHoldThinLimit ────────────────
const I = await import("../index.js");
const D = await import("../tools/dlmm.js");

const mk = (tag, { createdAgoH = 200, lower = -560, upper = -491, amount = 1, extra = {} } = {}) => {
  const addr = `TEST_BOUNCE_${tag}_${seq++}_${Date.now()}`;
  const now = Date.now();
  S.trackPosition({
    position: addr, pool: "POOL_BOUNCE_" + tag, pool_name: tag + "-SOL", amount_sol: amount, strategy: "spot",
    entry_tvl: 42622.68, bin_step: 100, bin_range: { min: lower, max: upper },
    base_token_created_at: iso(now - createdAgoH * H), base_token_created_source: "test",
    ...extra,
  });
  S.setPositionHold(addr, true);
  return addr;
};
const pos = (a) => S.getTrackedPosition(a);
const rowOf = (a, pnl, bin) => ({ position: a, pair: pos(a).pool_name, pool: pos(a).pool, bin_step: 100, pnl_pct: pnl, active_bin: bin, pnl_basis: "sol", pnl_management_ready: true, total_value_usd: 100 + pnl });

/**
 * Run ticks [[dtSec, pnl, bin], …] (dt from the previous tick) through observeHeldPosition with the
 * real deps on a mocked clock. Returns per tick { exit, fields (the position minus the shadow and
 * the address), telegram } plus the log lines (shadow lines and the address removed).
 */
function runHeld(t, addr, ticks, { source = "poller", startMs = Date.parse("2026-11-29T05:00:00Z") } = {}) {
  const lines = [];
  const orig = console.error;
  const sent = [];
  const deps = { ...I._holdObserverDepsForTest(), sendHTML: (h) => { sent.push(h); return Promise.resolve(); } };
  const realFetch = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = (...a) => { fetches++; return Promise.reject(new Error("no network in tests")); };
  t.mock.timers.setTime(startMs);
  const out = [];
  console.error = (...a) => lines.push(a.join(" "));
  try {
    for (const [dt, pnl, bin] of ticks) {
      t.mock.timers.tick(dt * SEC);
      const exit = observeHeldPosition(rowOf(addr, pnl, bin), pos(addr), { source, confirmTicks: 2, cfg: config.management, deps });
      const { hold_limit_bounce_shadow: _sh, position: _p, ...fields } = JSON.parse(JSON.stringify(pos(addr)));
      out.push({ exit: exit ? { action: exit.action, reason: exit.reason, rule: exit.rule } : null, fields, telegram: sent.length });
    }
  } finally {
    console.error = orig;
    globalThis.fetch = realFetch;
  }
  return { out, fetches, lines: lines.filter((l) => !l.includes("[HOLD_LIMIT_BOUNCE_SHADOW]")).map((l) => l.split(addr).join("<addr>")), shadowLines: lines.filter((l) => l.includes("[HOLD_LIMIT_BOUNCE_SHADOW]")) };
}

// Fortnite2-SOL 3gXtmFW3 (young token, the limit log-only): proof −26.30 % at bin −599, the low
// stays −599, two minutes later −592 at −21.75 %.
const FORTNITE = [
  [0, -20, -590], [5, -25.4, -596], [30, -25.9, -598], [30, -26.3, -599], // proof at the 4th reading (60 s, 3 valuations)
  ...Array.from({ length: 23 }, () => [5, -26.3, -599]),                    // 2 min at the low (bounce at +120 s)
  [5, -21.75, -592], [5, -21.8, -592], [5, -21.9, -592],                    // bounce, then the fill 10 s later
];
// MoonBoy-SOL EbcXot25 (not young, enforce): live close at −29.52 % at bin −543.
const MOONBOY = [[0, -24, -536], [5, -27, -539], [30, -28.5, -541], [30, -29.52, -543]];
// DUST-type: the price keeps falling after the proof → hard floor (limit in shadow: nothing closes).
const DUST = [[0, -24, -400], [5, -26, -403], [30, -28, -405], [30, -31.58, -410],
  ...Array.from({ length: 30 }, (_, i) => [5, -31.58 - 0.6 * (i + 1), -410 - (i + 1)])];

test("Fortnite2 replay (young-token would-close): bounce at −592 two minutes after the proof; fill 10 s later", (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  t.mock.timers.setTime(Date.parse("2026-11-29T04:00:00Z"));
  const before = { ...config.management };
  try {
    config.management.holdThinPoolLimitMode = "enforce";
    config.management.holdThinPoolYoungTokenHours = 72;
    const a = mk("FORTNITE2", { createdAgoH: 10, lower: -560 });
    const r = runHeld(t, a, FORTNITE);
    assert.ok(r.out.every((x) => x.exit === null), "young token: the limit never closes");
    assert.equal(pos(a).hold_thin_limit_young.would_fire_count, 1);
    const st = pos(a).hold_limit_bounce_shadow;
    assert.equal(st.pnl_f, -26.3);
    assert.equal(st.bin_f, -599);
    assert.equal(st.low_bin, -599);
    assert.equal(st.ended_by, "bounce");
    assert.equal(st.pnl_trigger, -21.75);
    assert.equal(st.wait_s, 120);
    assert.equal(st.pnl_fill, -21.9);
    assert.equal(st.fill_late, false);
    assert.equal(st.source, "own");
    assert.equal(st.capital_sol, 1);
    assert.equal(st.readings, 27, "fire + 26 later readings");
    assert.equal(r.shadowLines.length, 2);
    assert.match(r.shadowLines[0], /\[HOLD_LIMIT_BOUNCE_SHADOW\] FORTNITE2-SOL: hold-limit proof at pnl -26\.30% \(bin -599\) — simulating a close on the first 5% bounce \(≤ 30 min, floor -41\.30%\) \(holdLimitBounceMode=shadow\)/);
    assert.match(r.shadowLines[1], /would have closed on bounce after 120s at pnl -21\.75% \(fill -21\.90% 10 s later\) vs -26\.30% at the proof — Δ ◎\+0\.0440/);
    // perf record at a later operator close: carried as finished
    const rec = PR.buildPerfRecord({ source: "closed_api", tracked: pos(a), close: { position: a, pool: pos(a).pool, pool_name: "X", close_reason: "manual close" } });
    assert.equal(rec.hold_limit_bounce_shadow.ended_by, "bounce");
    assert.equal(rec.hold_limit_bounce_shadow.pnl_fill, -21.9);
  } finally { Object.assign(config.management, before); }
});

test("DUST-type replay (limit in shadow): the price keeps falling → hard floor", (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  t.mock.timers.setTime(Date.parse("2026-11-29T04:00:00Z"));
  const before = { ...config.management };
  try {
    config.management.holdThinPoolLimitMode = "shadow";
    const a = mk("DUST");
    const r = runHeld(t, a, DUST);
    assert.ok(r.out.every((x) => x.exit === null));
    const st = pos(a).hold_limit_bounce_shadow;
    assert.equal(st.pnl_f, -31.58);
    assert.equal(st.ended_by, "floor");
    assert.ok(st.pnl_trigger <= -46.58);
    assert.ok(st.pnl_fill < st.pnl_trigger, "filled 10 s later, lower still");
    assert.equal(st.low_bin, st.trigger_bin - 0, "the floor fired at the low");
    assert.ok(B.bounceShadowDeltaSol(st) < 0);
    assert.ok(r.lines.some((l) => l.includes("[HOLD_THIN_LIMIT_SHADOW] would-close DUST-SOL")), "the limit's own shadow line as before");
  } finally { Object.assign(config.management, before); }
});

test("MoonBoy replay (enforce): live close at the fire → the follower reads the pool, the record is amended once", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  t.mock.timers.setTime(Date.parse("2026-11-29T04:00:00Z"));
  const before = { ...config.management };
  try {
    config.management.holdThinPoolLimitMode = "enforce";
    const a = mk("MOONBOY", { createdAgoH: 200, lower: -530, upper: -461, amount: 1.395 });
    const r = runHeld(t, a, MOONBOY);
    const exit = r.out[3].exit;
    assert.equal(exit?.action, "HOLD_THIN_LIMIT");
    const st = pos(a).hold_limit_bounce_shadow;
    assert.equal(st.pnl_f, -29.52);
    assert.equal(st.bin_f, -543);
    const fireMs = Date.parse(st.fired_at);
    // the close: the position closed by the hold limit, the record written (closePosition's order)
    const tracked = JSON.parse(JSON.stringify(pos(a)));
    S.recordClose(a, exit.reason);
    await L.recordPerformance(PR.closePositionPerfRecord({
      tracked, position_address: a, poolAddress: tracked.pool, poolMeta: { name: "MOONBOY-SOL" }, closeBaseMint: null,
      pnlSol: -0.41, pnlTrueUsd: -50, feesSolTrue: 0, feesUsdTrue: 0, depSolTrue: 1.395, depUsdTrue: 170,
      adoptionLifetime: undefined, realizedPnlSource: "cache_fallback", adoptionRebaseSkipped: undefined,
      feesUsd: 0, finalValueUsd: 0.985, initialUsd: 1.395, minutesHeld: 60, minutesOOR: 10, reason: exit.reason, signalSnapshot: null, close_gas_sol: 0, exitMarket: {},
    }));
    const recOf = () => L.getAllPerformance().find((x) => x.position === a);
    assert.equal(recOf().hold_limit_bounce_shadow.live_closed, true);
    assert.equal(recOf().hold_limit_bounce_shadow.ended_by, null, "pending the follower");
    // the follower: pool bins after the close — low −544, then −534 at +2.7 min
    const clock = fakeClock(fireMs + 3 * SEC);
    const reads = [];
    const readBin = async () => {
      const el = clock.now() - fireMs;
      reads.push(el);
      return { ok: true, active_bin: el < 60 * SEC ? -543 : el < 162 * SEC ? -544 : -534, bin_step: 100 };
    };
    D._startHoldLimitBounceFollowerAfterCloseForTest(tracked, a, tracked.pool, exit.reason, { readBin, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
    assert.equal(reads.length, 0, "started without reading: the close path returns before the first follower read");
    assert.equal(F.activeBounceFollowers(), 1);
    await clock.advance(10 * MIN);
    assert.equal(F.activeBounceFollowers(), 0, "stopped on the end");
    assert.equal(clock.pending(), 0, "no timer left");
    const g = recOf().hold_limit_bounce_shadow;
    assert.equal(g.ended_by, "bounce");
    assert.equal(g.low_bin, -544);
    assert.equal(g.source, "pool");
    assert.equal(g.live_closed, true);
    assert.ok(Math.abs(g.pnl_trigger - (70.48 * Math.pow(1.01, 9) - 100)) < 1e-3, `trigger ${g.pnl_trigger}`);
    assert.equal(g.pnl_fill, g.pnl_trigger, "the next read 10 s later is still −534");
    assert.ok(Date.parse(g.fill_at) - Date.parse(g.trigger_at) >= 10 * SEC);
    assert.ok(Math.abs(B.bounceShadowDeltaSol(g) - 0.0921) < 0.0005, `Δ ${B.bounceShadowDeltaSol(g)}`);
    const n = reads.length;
    await clock.advance(30 * MIN);
    assert.equal(reads.length, n, "no read after the end");
    // write-once
    assert.equal(L.amendHoldLimitBounceShadow(a, { ...g, pnl_fill: 99 }), false);
    assert.equal(recOf().hold_limit_bounce_shadow.pnl_fill, g.pnl_fill);
  } finally { Object.assign(config.management, before); }
});

test("no behaviour change: the same ticks with holdLimitBounceMode off and shadow — identical exits, reasons, stamps, Telegram, logs and every other field", (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  t.mock.timers.setTime(Date.parse("2026-11-29T04:00:00Z"));
  const before = { ...config.management };
  try {
    for (const [name, ticks, limitMode, young] of [["FORTNITE", FORTNITE, "enforce", true], ["MOONBOY", MOONBOY, "enforce", false], ["DUST", DUST, "shadow", false], ["MOONBOYSH", MOONBOY, "shadow", false]]) {
      for (const source of ["poller", "management"]) {
        const run = (mode) => {
          t.mock.timers.setTime(Date.parse("2026-11-29T04:00:00Z")); // same clock for both twins (deployed_at, hold_set_at, …)
          config.management.holdThinPoolLimitMode = limitMode;
          config.management.holdLimitBounceMode = mode;
          const a = mk(`TWIN_${name}`, { createdAgoH: young ? 10 : 200, lower: -530, upper: -461 });
          const r = runHeld(t, a, ticks, { source });
          return { a, r };
        };
        const off = run("off");
        const sh = run("shadow");
        assert.equal(pos(off.a).hold_limit_bounce_shadow, undefined, `${name}/${source}: mode off → nothing tracked`);
        assert.ok(pos(sh.a).hold_limit_bounce_shadow?.fired_at, `${name}/${source}: shadow captured`);
        // pool / created-at differ only by the twin's own tag: normalise the addresses
        const norm = (x, a) => JSON.parse(JSON.stringify(x).split(a).join("<addr>"));
        assert.deepEqual(norm(sh.r.out, sh.a), norm(off.r.out, off.a), `${name}/${source}: exits, fields, stamps, Telegram`);
        assert.deepEqual(sh.r.lines, off.r.lines, `${name}/${source}: every log line apart from the shadow's`);
        assert.equal(sh.r.fetches, 0);
        assert.equal(off.r.fetches, 0);
        assert.equal(off.r.shadowLines.length, 0);
        if (name.startsWith("MOONBOY") && limitMode === "enforce") {
          assert.equal(sh.r.out[3].exit.action, "HOLD_THIN_LIMIT");
          assert.ok(sh.r.out[3].fields.hold_thin_limit.streak.confirmed_at, "the HOLD-override stamp as before");
        }
      }
    }
  } finally { Object.assign(config.management, before); }
});

test("mode off: the close path starts no follower and reads no bin", async () => {
  const before = config.management.holdLimitBounceMode;
  try {
    config.management.holdLimitBounceMode = "off";
    const reads = [];
    const st = start();
    const reason = "Thin-pool hold limit: PnL -26.30% at or under -25% for 60s on a held position — hard exit (overrides HOLD)";
    const clock = fakeClock(T0);
    D._startHoldLimitBounceFollowerAfterCloseForTest({ hold_limit_bounce_shadow: st, pool_name: "OFF-SOL" }, "TEST_BOUNCE_OFF", "POOL_OFF", reason, { readBin: async () => { reads.push(1); return { ok: true, active_bin: -590 }; }, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
    await clock.advance(5 * MIN);
    assert.equal(reads.length, 0);
    assert.equal(F.activeBounceFollowers(), 0);
    // shadow, but closed by another rule: no follower either
    config.management.holdLimitBounceMode = "shadow";
    D._startHoldLimitBounceFollowerAfterCloseForTest({ hold_limit_bounce_shadow: st, pool_name: "OTHER-SOL" }, "TEST_BOUNCE_OTHER", "POOL_OFF", "TVL exit: …", { readBin: async () => { reads.push(1); return { ok: true, active_bin: -590 }; }, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
    await clock.advance(5 * MIN);
    assert.equal(reads.length, 0);
  } finally { config.management.holdLimitBounceMode = before; }
});

test("hold release, capital change, re-range end an open simulation `unresolved`; a second proof starts nothing", (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  t.mock.timers.setTime(T0);
  const a = mk("RELEASE");
  const st = S.startHoldLimitBounceShadow(a, { pnl_f: -26, bin_f: -600, bin_step: 100, capital_sol: 1, lower_bin: -560, pair: "RELEASE-SOL" });
  assert.ok(st);
  assert.equal(S.startHoldLimitBounceShadow(a, { pnl_f: -30, bin_f: -610, bin_step: 100 }), null, "one simulation per position");
  S.setPositionHold(a, false);
  assert.equal(pos(a).hold_limit_bounce_shadow.ended_by, "unresolved");
  assert.equal(pos(a).hold_limit_bounce_shadow.end_reason, "hold released");
  const b = mk("RERANGE");
  S.startHoldLimitBounceShadow(b, { pnl_f: -26, bin_f: -600, bin_step: 100, capital_sol: 1, lower_bin: -560 });
  S.noteHoldRangeReading(b, { lower_bin: -620, upper_bin: -551, active_bin: -600, pnl_pct: -26 }, config.management);
  assert.equal(pos(b).hold_limit_bounce_shadow.ended_by, "unresolved");
  assert.equal(pos(b).hold_limit_bounce_shadow.end_reason, "re-range on HOLD");
});

test("own readings are saved on a material change and otherwise at most once a minute", (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  t.mock.timers.setTime(T0);
  const a = mk("SAVE");
  S.startHoldLimitBounceShadow(a, { pnl_f: -26, bin_f: -600, bin_step: 100, capital_sol: 1, lower_bin: -560 });
  const saved0 = pos(a).hold_limit_bounce_shadow.sim_saved_at;
  S.noteHoldLimitBounceReading(a, { pnl_pct: -26, bin: -600, source: "own" }, T0 + 5 * SEC);
  assert.equal(pos(a).hold_limit_bounce_shadow.sim_saved_at, saved0, "counter-only change: not saved");
  assert.equal(pos(a).hold_limit_bounce_shadow.readings, 2);
  S.noteHoldLimitBounceReading(a, { pnl_pct: -27, bin: -601, source: "own" }, T0 + 10 * SEC);
  assert.equal(pos(a).hold_limit_bounce_shadow.sim_saved_at, T0 + 10 * SEC, "new low: saved");
  S.noteHoldLimitBounceReading(a, { pnl_pct: -27, bin: -601, source: "own" }, T0 + 75 * SEC);
  assert.equal(pos(a).hold_limit_bounce_shadow.sim_saved_at, T0 + 75 * SEC, "a minute later: saved");
});

// ── follower hygiene ─────────────────────────────────────────────────────────────────────────
const openState = (o = {}) => ({ ...start({ lower_bin: -560, ...o }), live_closed: true, source: "pool" });

test("follower: never more than 3 at once (a 4th is recorded unresolved); shutdown stops them all", async () => {
  const clock = fakeClock(T0 + 3 * SEC);
  const amended = [];
  const amend = (p, f) => { amended.push([p, f]); return true; };
  const reads = [];
  const readBin = async () => { reads.push(1); return { ok: true, active_bin: -600 }; };
  const opts = { readBin, amend, log: () => {}, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer };
  const r = [1, 2, 3, 4].map((i) => F.startBounceFollower({ position: `FOLLOW_${i}`, pool: "P", state: openState(), ...opts }));
  assert.deepEqual(r.map((x) => x.started), [true, true, true, false]);
  assert.equal(r[3].reason, "follower limit");
  assert.equal(F.activeBounceFollowers(), 3);
  assert.equal(amended.length, 1);
  assert.equal(amended[0][1].ended_by, "unresolved");
  assert.match(amended[0][1].end_reason, /follower limit/);
  assert.equal(F.startBounceFollower({ position: "FOLLOW_1", pool: "P", state: openState(), ...opts }).reason, "already followed");
  await clock.advance(29 * SEC);
  assert.equal(reads.length, 0, "nothing read in the 60 s settle window");
  await clock.advance(51 * SEC);
  assert.ok(reads.length >= 6);
  F.stopAllBounceFollowers("shutdown");
  assert.equal(F.activeBounceFollowers(), 0);
  assert.equal(amended.length, 4);
  assert.ok(amended.slice(1).every(([, f]) => f.ended_by === "unresolved" && f.end_reason === "shutdown"));
  const n = reads.length;
  await clock.advance(5 * MIN);
  assert.equal(reads.length, n, "no read after the shutdown");
  assert.equal(clock.pending(), 0);
});

test("follower: a throwing, a slow and a NaN bin read end the simulation unresolved after 3 min, without an unhandled rejection", async () => {
  let unhandled = 0;
  const onUnhandled = () => { unhandled++; };
  process.on("unhandledRejection", onUnhandled);
  try {
    for (const [name, readBin] of [
      ["throw", async () => { throw new Error("rpc boom"); }],
      ["sync-throw", () => { throw new Error("sync boom"); }],
      ["slow", () => new Promise(() => {})],
      ["nan", async () => ({ ok: true, active_bin: NaN })],
      ["not-ok", async () => ({ ok: false, reason: "pool account not found" })],
    ]) {
      const clock = fakeClock(T0 + 3 * SEC);
      let field = null;
      const res = F.startBounceFollower({ position: `BAD_${name}`, pool: "P", state: openState(), readBin, amend: (p, f) => { field = f; return true; }, log: () => {}, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
      assert.equal(res.started, true, name);
      await clock.advance(2 * MIN);
      assert.equal(field, null, `${name}: still retrying inside 3 min`);
      await clock.advance(2 * MIN);
      assert.equal(field?.ended_by, "unresolved", name);
      assert.match(field.end_reason, /no reading for 3 min/, name);
      assert.equal(F.activeBounceFollowers(), 0, name);
      assert.equal(clock.pending(), 0, `${name}: no timer left`);
    }
    await new Promise((r) => setImmediate(r));
    assert.equal(unhandled, 0);
  } finally { process.off("unhandledRejection", onUnhandled); }
});

test("follower: time limit at 30 min, then the fill; at most 31 min of reads", async () => {
  const clock = fakeClock(T0 + 3 * SEC);
  let field = null;
  const reads = [];
  F.startBounceFollower({ position: "FLAT", pool: "P", state: openState(), readBin: async () => { reads.push(clock.now()); return { ok: true, active_bin: -600 }; }, amend: (p, f) => { field = f; return true; }, log: () => {}, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  await clock.advance(40 * MIN);
  assert.equal(field.ended_by, "time");
  assert.ok(Date.parse(field.trigger_at) - T0 >= 30 * MIN);
  assert.equal(field.fill_late, false);
  assert.ok(Math.max(...reads) - T0 <= 31 * MIN);
});

// ── guards ───────────────────────────────────────────────────────────────────────────────────
test("no rule module reads hold_limit_bounce_shadow; the live hooks only start / feed / end the shadow", () => {
  const root = new URL("..", import.meta.url).pathname;
  const files = [
    ...fs.readdirSync(root).filter((f) => f.endsWith(".js")),
    ...fs.readdirSync(path.join(root, "tools")).filter((f) => f.endsWith(".js")).map((f) => path.join("tools", f)),
  ];
  // Modules that may name the field: the capture itself, the perf record, the record amend, and the
  // three hosts below — in each host only inside the capture's own functions.
  const owned = new Set(["hold-limit-bounce-shadow.js", "hold-limit-bounce-follower.js", "perf-record.js", "lessons.js"]);
  const hosts = {
    "state.js": ["export function startHoldLimitBounceShadow(", "export function noteHoldLimitBounceReading(", "function endOpenBounceShadow("],
    // and one clearing line in adoptOrphanPosition (a resurrected row starts without the old simulation)
    "index.js": ["function noteHoldLimitBounceProof(", "function feedHoldLimitBounceShadow("],
    [path.join("tools", "dlmm.js")]: ["function startHoldLimitBounceFollowerAfterClose("],
  };
  const fnText = (src, head) => {
    const i = src.indexOf(head);
    assert.ok(i >= 0, head);
    const j = src.indexOf("\n}\n", i);
    return src.slice(i, j + 3);
  };
  for (const f of files) {
    if (owned.has(f)) continue;
    let src = fs.readFileSync(path.join(root, f), "utf8");
    if (hosts[f]) for (const h of hosts[f]) src = src.replace(fnText(src, h), "");
    if (f === "state.js") src = src.replace("existing.hold_limit_bounce_shadow = null;", "");
    assert.ok(!src.includes("hold_limit_bounce_shadow"), `${f} must not read hold_limit_bounce_shadow`);
  }
  // lessons.js names it only in the write-once amend
  const les = fs.readFileSync(path.join(root, "lessons.js"), "utf8");
  assert.ok(!les.replace(fnText(les, "export function amendHoldLimitBounceShadow("), "").includes("hold_limit_bounce_shadow"));
  // the proof hook sits after the readiness return and before the young / shadow / enforce branches
  const idx = fs.readFileSync(path.join(root, "index.js"), "utf8");
  assert.match(idx, /if \(!res\.ready \|\| !s \|\| \(res\.event !== "counted" && res\.event !== "repeat"\)\) return null;\n\s*noteHoldLimitBounceProof\(p, tracked, reading\);[^\n]*\n\s*\/\/ Young token/);
  // the close path calls the follower after the record and does not await it
  const dlmm = fs.readFileSync(path.join(root, "tools", "dlmm.js"), "utf8");
  assert.match(dlmm, /exitMarket,\n\s*\}\)\);\n\s*startHoldLimitBounceFollowerAfterClose\(tracked, position_address, poolAddress, reason\);/);
  assert.doesNotMatch(dlmm, /await startHoldLimitBounceFollowerAfterClose/);
  // the observer feeds it after the limit's own check, never before an exit returns
  const ho = fs.readFileSync(path.join(root, "hold-observer.js"), "utf8");
  assert.match(ho, /const holdLimitExit = checkHoldThinLimit\(p\);\s*if \(holdLimitExit\) return holdLimitExit;\s*\/\/[^\n]*\n\s*try \{ deps\.noteHoldLimitBounceReading\?\.\(p\); \} catch/);
});

// ── review fixes (2026-11-29) ────────────────────────────────────────────────────────────────
const followerRun = (state, readBin, { startMs = T0 + 3 * SEC, position = `REV_${seq++}` } = {}) => {
  const clock = fakeClock(startMs);
  const out = { field: null, reads: [] };
  const res = F.startBounceFollower({
    position, pool: "P", state,
    readBin: async () => { out.reads.push(clock.now()); return readBin(clock.now()); },
    amend: (p, f) => { out.field = f; return true; }, log: () => {},
    now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
  });
  return { clock, out, res };
};

test("follower settle window: our own exit swap's 6-bin dip at +11 s, restored by +21 s, is no bounce", async () => {
  // fired at T0, follower started at T0 + 1 s; the pool: −600, −606 from +11 s, −600 again from +21 s
  const { clock, out } = followerRun(openState({ bin_f: -600, pnl_f: -26 }), (t) => ({ ok: true, active_bin: t - T0 >= 11 * SEC && t - T0 < 21 * SEC ? -606 : -600 }), { startMs: T0 + SEC });
  await clock.advance(25 * SEC);
  assert.equal(out.reads.length, 0, "no pool reading in the first 60 s after the start");
  await clock.advance(40 * MIN);
  assert.equal(out.field.ended_by, "time", "flat after the settle window: the time limit, not a bounce");
  assert.equal(out.field.low_bin, -600, "the low starts from the first reading after the window");
  assert.ok(out.reads[0] - (T0 + SEC) >= B.BOUNCE_FOLLOWER_SETTLE_MS);
  assert.equal(B.BOUNCE_FOLLOWER_SETTLE_MS, 60_000);
});

test("follower: in range at the fire, late start, unreadable fire time → unresolved at once; cap from its own start", async () => {
  const a = followerRun(openState({ bin_f: -560, lower_bin: -560 }), () => ({ ok: true, active_bin: -560 }));
  assert.equal(a.res.started, false);
  assert.equal(a.out.field.ended_by, "unresolved");
  assert.equal(a.out.field.end_reason, "in range at the fire");
  assert.equal(a.out.field.pnl_fill, null);
  const late = followerRun(openState(), () => ({ ok: true, active_bin: -600 }), { startMs: T0 + 4 * MIN });
  assert.equal(late.res.started, true);
  await late.clock.advance(5 * SEC);
  assert.equal(late.out.field.ended_by, "unresolved");
  assert.match(late.out.field.end_reason, /^late start \(240 s after the fire\)/);
  assert.equal(late.out.reads.length, 0);
  const bad = followerRun({ ...openState(), fired_at: "garbage" }, () => ({ ok: true, active_bin: -600 }));
  await bad.clock.advance(5 * SEC);
  assert.equal(bad.out.field.ended_by, "unresolved");
  assert.match(bad.out.field.end_reason, /late start \(fire time unreadable\)/);
  assert.equal(F.activeBounceFollowers(), 0);
  // the 31-min cap counts from the follower's own start (a fire time 20 min before a 2-min-late start still gets its reads)
  const ok = followerRun(openState(), () => ({ ok: true, active_bin: -600 }), { startMs: T0 + 2 * MIN });
  await ok.clock.advance(60 * MIN);
  assert.equal(ok.out.field.ended_by, "time");
  assert.ok(Math.max(...ok.out.reads) - (T0 + 2 * MIN) <= 31 * MIN);
});

test("forced ends through the live hooks while a trigger waits for its fill: unresolved, no figure", (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  t.mock.timers.setTime(T0);
  const a = mk("FORCED");
  S.startHoldLimitBounceShadow(a, { pnl_f: -26, bin_f: -600, bin_step: 100, capital_sol: 1, lower_bin: -560 });
  S.noteHoldLimitBounceReading(a, { pnl_pct: -21, bin: -595, source: "own" }, T0 + 5 * SEC);
  assert.equal(pos(a).hold_limit_bounce_shadow.ended_by, "bounce");
  S.setPositionHold(a, false);
  const g = pos(a).hold_limit_bounce_shadow;
  assert.equal(g.ended_by, "unresolved");
  assert.equal(g.pnl_fill, null);
  assert.equal(g.fill_late, false);
  assert.match(g.end_reason, /^hold released/);
});

test("capital_sol is the cost basis when the limit's figure is the cost-basis one", (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  t.mock.timers.setTime(Date.parse("2026-11-29T04:00:00Z"));
  const before = { ...config.management };
  try {
    config.management.holdThinPoolLimitMode = "shadow";
    const a = mk("COSTBASIS", { amount: 1, extra: {} });
    pos(a).avg_cost_basis = { basis_sol: 0.8, changes: 1, at: iso(Date.now() - H) }; // after a partial withdrawal
    // raw = L / capital; cost-basis figure = (1 + L − 0.8) / 0.8 — higher than raw, both under −25 %
    const r = (L, bin) => ({ ...rowOf(a, L * 100, bin), pnl_sol_rule: L });
    const deps = I._holdObserverDepsForTest();
    t.mock.timers.setTime(Date.parse("2026-11-29T05:00:00Z"));
    for (const [dt, L, bin] of [[0, -0.1, -500], [5, -0.45, -550], [30, -0.46, -551], [30, -0.47, -552]]) {
      t.mock.timers.tick(dt * SEC);
      observeHeldPosition(r(L, bin), pos(a), { source: "poller", confirmTicks: 2, cfg: config.management, deps });
    }
    const st = pos(a).hold_limit_bounce_shadow;
    assert.ok(st, "the proof completed");
    assert.equal(st.capital_sol, 0.8);
    assert.equal(st.pnl_f, -33.75, "the limit's cost-basis figure");
  } finally { Object.assign(config.management, before); }
});

test("resurrection clears the field; the grader counts one proof per (position, fired_at)", async () => {
  const src = fs.readFileSync(new URL("../state.js", import.meta.url), "utf8");
  const body = src.slice(src.indexOf("export function adoptOrphanPosition("), src.indexOf("\n}\n", src.indexOf("export function adoptOrphanPosition(")));
  assert.match(body, /existing\.hold_limit_bounce_shadow = null;/);
  const lib = await import("../scripts/experiments/lib.js");
  const { experimentById } = await import("../scripts/experiments/definitions.js");
  const g = { fired_at: "2026-12-01T00:00:00Z", pnl_f: -28, capital_sol: 1, ended_by: "bounce", pnl_fill: -24 };
  const recs = [
    { position: "X", recorded_at: "2026-12-01T01:00:00Z", hold_limit_bounce_shadow: g },
    { position: "X", recorded_at: "2026-12-02T01:00:00Z", hold_limit_bounce_shadow: { ...g } },
    { position: "Y", recorded_at: "2026-12-02T02:00:00Z", amount_sol: 5, hold_limit_bounce_shadow: { ...g, capital_sol: null } },
  ];
  const r = lib.gradeExperiment(experimentById("hold-limit-bounce-exit"), recs, { now: Date.parse("2027-01-01T00:00:00Z") });
  assert.equal(r.sample.n_tagged, 2);
  assert.equal(lib.bounceExitDelta(recs[2]), 0, "no fallback to the record's amount_sol");
  assert.equal(r.metrics.without_figures.length, 1);
  assert.equal(r.metrics.without_figures[0].position, "Y");
});

test("hot reload and startup parse the mode the same way (garbage → shadow)", async () => {
  const { reloadScreeningThresholds } = await import("../config.js");
  const before = config.management.holdLimitBounceMode;
  try {
    for (const [raw, want] of [["garbage", "shadow"], [42, "shadow"], [["off"], "shadow"], ["off", "off"], ["enforce", "enforce"], ["shadow", "shadow"]]) {
      config.management.holdLimitBounceMode = "off";
      reloadScreeningThresholds({ holdLimitBounceMode: raw });
      assert.equal(config.management.holdLimitBounceMode, want, String(raw));
      assert.equal(B.holdLimitBounceConfig({ holdLimitBounceMode: config.management.holdLimitBounceMode }).mode, want === "enforce" ? "shadow" : want);
    }
    const cfgSrc = fs.readFileSync(new URL("../config.js", import.meta.url), "utf8");
    assert.match(cfgSrc, /holdLimitBounceMode: {8}HOLD_LIMIT_BOUNCE_STORED_MODES\.includes\(u\.holdLimitBounceMode\) \? u\.holdLimitBounceMode : "shadow",/);
  } finally { config.management.holdLimitBounceMode = before; }
});

// Garbage a stored field can hold (JSON-representable, plus NaN / huge numbers set in memory).
const GARBAGE = [
  "str", 42, true, [], [1, 2], {}, { fired_at: "garbage" }, { fired_at: NaN }, { fired_at: 1e300 },
  { fired_at: "2026-11-29T03:00:00Z", trigger_at: "bad", pnl_fill: null },
  { fired_at: "2026-11-29T03:00:00Z", sim_last_at: "x", low_bin: "y", pnl_f: 1e308, bin_step: 1e300, lower_bin: [], bin_f: {}, bounce_bins: NaN },
  { fired_at: "2026-11-29T03:00:00Z", ended_by: 5, pnl_fill: NaN, trigger_at: -1e300, wait_s: "z", readings: {} },
  { fired_at: { a: 1 }, trigger_at: [1], pnl_trigger: "q", capital_sol: -1e308 },
];

test("fuzz: no value of the stored field throws through any hook or through buildPerfRecord", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  t.mock.timers.setTime(Date.parse("2026-11-29T04:00:00Z"));
  const before = { ...config.management };
  const holdReason = "Thin-pool hold limit: PnL -26.30% at or under -25% for 60s on a held position — hard exit (overrides HOLD)";
  try {
    config.management.holdThinPoolLimitMode = "enforce";
    for (const [i, g] of GARBAGE.entries()) {
      const a = mk(`FUZZ${i}`);
      pos(a).hold_limit_bounce_shadow = g;
      const deps = I._holdObserverDepsForTest();
      // checkHoldThinLimit + observeHeldPosition (both sources), through a full proof
      for (const [dt, pnl, bin] of MOONBOY) {
        t.mock.timers.tick(dt * SEC);
        assert.doesNotThrow(() => I.checkHoldThinLimit(rowOf(a, pnl, bin)), `checkHoldThinLimit ${i}`);
        for (const source of ["poller", "management"]) {
          assert.doesNotThrow(() => observeHeldPosition(rowOf(a, pnl, bin), pos(a), { source, confirmTicks: 2, cfg: config.management, deps }), `observe ${source} ${i}`);
        }
      }
      // the state hooks
      assert.doesNotThrow(() => S.noteHoldLimitBounceReading(a, { pnl_pct: -20, bin: -500, source: "own" }), `reading ${i}`);
      assert.doesNotThrow(() => S.noteHoldCapitalReading(a, rowOf(a, -26, -540), config.management), `capital ${i}`);
      assert.doesNotThrow(() => S.noteHoldRangeReading(a, { lower_bin: -700, upper_bin: -631, active_bin: -540, pnl_pct: -26 }, config.management), `range ${i}`);
      pos(a).hold_limit_bounce_shadow = g;
      assert.doesNotThrow(() => S.setPositionHold(a, false), `release ${i}`);
      // the perf record (every site), the close path's follower start, the amend
      pos(a).hold_limit_bounce_shadow = g;
      for (const reason of [holdReason, "TVL exit: …", null]) {
        let rec;
        assert.doesNotThrow(() => { rec = PR.buildPerfRecord({ source: "closed_api", tracked: pos(a), close: { position: a, pool: "P", pool_name: "X", close_reason: reason } }); }, `buildPerfRecord ${i}`);
        assert.ok("hold_limit_bounce_shadow" in rec);
      }
      const clock = fakeClock(Date.now());
      assert.doesNotThrow(() => D._startHoldLimitBounceFollowerAfterCloseForTest(pos(a), a, "P", holdReason, { readBin: async () => ({ ok: true, active_bin: -540 }), now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer }), `follower start ${i}`);
      await clock.advance(40 * MIN);
      assert.doesNotThrow(() => L.amendHoldLimitBounceShadow(a, g), `amend ${i}`);
      assert.doesNotThrow(() => L.amendHoldLimitBounceShadow(a, { fired_at: "x", pnl_fill: NaN }), `amend ${i}`);
      // the pure functions themselves
      for (const fn of [() => B.endBounceShadow(g, "closed", "x"), () => B.expireBounceShadow(g, Date.now()), () => B.advanceBounceShadow(g, { bin: -540, pnl_pct: -20 }), () => B.bounceShadowRecord(g), () => B.holdLimitBounceRecordField({ hold_limit_bounce_shadow: g }, holdReason), () => B.bounceShadowEndLine("P", { ...(typeof g === "object" ? g : {}) })]) {
        assert.doesNotThrow(fn, `pure ${i}`);
      }
    }
    assert.equal(F.activeBounceFollowers(), 0);
  } finally { Object.assign(config.management, before); }
});

test.after(() => {
  F.stopAllBounceFollowers("test end");
});
