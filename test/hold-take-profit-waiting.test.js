/**
 * Take profit on HOLD — a STARVED take-profit is made visible (second review, 2026-12-06). Usable
 * readings at/over the level that the bot cannot confirm for ≥ 15 min (the anchor rule, Meteora's
 * figure unavailable or too low) send ONE Telegram line per run (≤ 1 per position per 6 h) and log
 * `[HOLD_TAKE_PROFIT] <pair>: waiting — …`. Alert only: nothing changes when the rule counts or fires.
 * Driven through the real hold branch (hold-observer.js + state.js + index.js checkHoldTakeProfit).
 */
process.env.OPENAI_API_KEY = "mock-key";
process.env.OPENROUTER_API_KEY = "mock-key";
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";
delete process.env.TELEGRAM_BOT_TOKEN;

import test, { describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const S = await import("../state.js");
const { config } = await import("../config.js");
const HO = await import("../hold-observer.js");
const I = await import("../index.js");
const TP = await import("../hold-take-profit.js");
const PR = await import("../perf-record.js");
await S.ensureStateInitialized();

const mgmt = config.management;
const ENFORCE = { takeProfitPct: 45, holdTakeProfitMode: "enforce", holdTakeProfitPct: 45, adoptedProfitGraceMinutes: 60, holdThinPoolLimitMode: "off", redepositBasisMode: "off" };
function withCfg(over, fn) {
  const saved = Object.fromEntries(Object.keys(over).map((k) => [k, Object.prototype.hasOwnProperty.call(mgmt, k) ? mgmt[k] : undefined]));
  Object.assign(mgmt, over);
  try { return fn(); } finally { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete mgmt[k]; else mgmt[k] = v; } }
}

let seq = 0;
/** Rows: { pnl, bin, dt (s), rep ("own" default; null = absent), ready, suspect } or { cmd(addr) }. */
function scenario(t, name, { rebal = 1, adopted = false, hold = true, sender = null } = {}, rows) {
  HO._resetHeldReadingRefs(); I._resetHoldTakeProfitChains();
  const addr = (`Wt${name.replace(/[^1-9A-HJ-NP-Za-km-z]/g, "x")}${seq++}${"1".repeat(44)}`).slice(0, 44);
  let now = Date.parse("2026-12-08T00:00:00Z") + seq * 86_400_000;
  t.mock.timers.setTime(now);
  S.trackPosition({ position: addr, pool: "P" + addr.slice(1), pool_name: name, amount_sol: 1, strategy: adopted ? "manual" : "spot", bin_range: { min: -700, max: -300 }, bin_step: 100, adopted, entry_tvl: 200000 });
  const tr0 = S.getTrackedPosition(addr);
  tr0.rebalance_count = rebal;
  if (adopted) tr0.adopted_at = new Date(now).toISOString();
  if (hold) S.setPositionHold(addr, true, "waiting");
  const sent = [];
  const deps = { ...I._holdObserverDepsForTest(), sendHTML: sender ?? ((h) => { sent.push(h); return Promise.resolve(); }) };
  const lines = [];
  const orig = console.error;
  console.error = (...a) => lines.push(a.join(" "));
  let fired = null;
  try {
    for (const r of rows) {
      if (r.cmd) { r.cmd(addr); continue; }
      now += (r.dt ?? 15) * 1000; t.mock.timers.setTime(now);
      const tr = S.getTrackedPosition(addr);
      const rep = r.rep === undefined || r.rep === "own" ? r.pnl : r.rep;
      const row = {
        position: addr, pool: tr.pool, pair: name, bin_step: 100, pnl_pct: r.pnl, effective_pnl_pct: r.pnl, pnl_basis: "sol", active_bin: r.bin,
        pnl_management_ready: r.ready ?? true, pnl_pct_suspicious: r.suspect || undefined, pnl_quality: "valid", total_value_usd: +(100 + r.pnl).toFixed(4),
        net_deposit_sol: tr.amount_sol, amount_sol: tr.amount_sol, pnl_sol_rule: tr.amount_sol * r.pnl / 100, ...(rep != null ? { pnl_pct_reported: rep } : {}),
      };
      const ex = HO.observeHeldPosition(row, tr, { source: "poller", confirmTicks: 2, cfg: mgmt, deps });
      if (ex) { fired = { pnl: r.pnl }; break; }
    }
  } finally { console.error = orig; }
  const waiting = lines.filter((l) => l.includes(": waiting —"));
  return { addr, sent: sent.filter((h) => h.includes("Take profit waiting")), waiting, fired, now, tracked: S.getTrackedPosition(addr) };
}
const steady = (n, pnl, bin, extra = {}) => Array.from({ length: n }, (_, k) => ({ pnl: +(pnl + (k % 2 ? 0.01 : 0)).toFixed(2), bin, dt: 15, ...extra }));
// 20 min under the level (the chain settles, the anchor is set), then a price-explained climb to 47.2 % at bin −486.
const BASE_FIX = [...steady(80, 40, -500), { pnl: 42, bin: -498 }, { pnl: 44, bin: -496 }];
const climbTo = (extra) => [{ pnl: 45.6, bin: -495, ...extra }, { pnl: 46.4, bin: -494, ...extra }, { pnl: 47.2, bin: -493, ...extra }];

describe("the three causes: one line at 15 min", () => {
  test("Meteora's figure unavailable for 20 min at a real 47.2 %", (t) => {
    t.mock.timers.enable({ apis: ["Date"] });
    withCfg(ENFORCE, () => {
      const r = scenario(t, "meteora_unavailable", {}, [...BASE_FIX, ...climbTo({ rep: null }), ...steady(80, 47.2, -493, { rep: null })]);
      assert.equal(r.fired, null);
      assert.equal(r.sent.length, 1);
      assert.match(r.sent[0], /^🎯 <b>Take profit waiting<\/b> — 🤖 meteora_unavailable: PnL 47\.2% has been at or over 45% for 15 min but the bot cannot confirm it \(Meteora's own figure is unavailable\)\. Nothing was closed; close it yourself if the level is real\.$/);
      assert.equal(r.waiting.length, 1);
      assert.match(r.waiting[0], /\[HOLD_TAKE_PROFIT\] meteora_unavailable: waiting — PnL \+?47\.2\d?% has been at or over 45% for 15 min/);
      assert.equal(r.tracked.hold_take_profit.summary.refused_alerts, 1);
    });
  });

  test("Meteora's own figure reads 38.1 %", (t) => {
    t.mock.timers.enable({ apis: ["Date"] });
    withCfg(ENFORCE, () => {
      const r = scenario(t, "meteora_low", {}, [...BASE_FIX, ...climbTo({ rep: 38.1 }), ...steady(80, 47.2, -493, { rep: 38.1 })]);
      assert.equal(r.fired, null);
      assert.equal(r.sent.length, 1);
      assert.match(r.sent[0], /cannot confirm it \(Meteora's own figure reads 38\.1%\)\./);
    });
  });

  test("the rise is larger than the price move explains (anchor rule), 41 → 45.5 % at one bin standing 20 min", (t) => {
    t.mock.timers.enable({ apis: ["Date"] });
    withCfg(ENFORCE, () => {
      const r = scenario(t, "anchor", {}, [...steady(80, 41, -500), ...steady(80, 45.5, -500)]);
      assert.equal(r.fired, null);
      assert.equal(r.sent.length, 1);
      assert.match(r.sent[0], /PnL 45\.5% has been at or over 45% for 15 min but the bot cannot confirm it \(the rise is larger than the price move explains\)/);
    });
  });
});

describe("no line", () => {
  test("the settle wait alone (restart at a real 50 %): the rule fires after 15 min, no waiting line", (t) => {
    t.mock.timers.enable({ apis: ["Date"] });
    withCfg(ENFORCE, () => {
      const r = scenario(t, "settle", {}, steady(80, 50, -500));
      assert.ok(r.fired);
      assert.equal(r.sent.length, 0);
      assert.equal(r.waiting.length, 0);
    });
  });

  test("not-ready or suspicious readings at the level (an unindexed top-up's signature): no line", (t) => {
    t.mock.timers.enable({ apis: ["Date"] });
    withCfg(ENFORCE, () => {
      for (const flag of [{ ready: false }, { suspect: true }]) {
        const r = scenario(t, "unusable", {}, [...BASE_FIX, ...steady(100, 58.9, -496, { ...flag, rep: null })]);
        assert.equal(r.sent.length + r.waiting.length, 0, JSON.stringify(flag));
      }
    });
  });

  test("in a profit grace, under hands-off, mode off: no line; shadow: the log line only", (t) => {
    t.mock.timers.enable({ apis: ["Date"] });
    withCfg(ENFORCE, () => {
      const g = scenario(t, "grace", { adopted: true }, [...BASE_FIX, ...climbTo({ rep: null }), ...steady(80, 47.2, -493, { rep: null })]);
      assert.equal(g.sent.length + g.waiting.length, 0, "grace (60 min from adoption)");
      const h = scenario(t, "handsoff", {}, [{ cmd: (a) => S.setPositionHandsOff(a, new Date(Date.now() + 6 * 3_600_000).toISOString()) }, ...BASE_FIX, ...climbTo({ rep: null }), ...steady(80, 47.2, -493, { rep: null })]);
      assert.equal(h.sent.length + h.waiting.length, 0, "hands-off");
    });
    withCfg({ ...ENFORCE, holdTakeProfitMode: "off" }, () => {
      const o = scenario(t, "off", {}, [...BASE_FIX, ...climbTo({ rep: null }), ...steady(80, 47.2, -493, { rep: null })]);
      assert.equal(o.sent.length + o.waiting.length, 0);
      assert.equal("hold_take_profit" in o.tracked, false);
    });
    withCfg({ ...ENFORCE, holdTakeProfitMode: "shadow" }, () => {
      const s = scenario(t, "shadow", {}, [...BASE_FIX, ...climbTo({ rep: null }), ...steady(80, 47.2, -493, { rep: null })]);
      assert.equal(s.sent.length, 0, "no Telegram in shadow");
      assert.equal(s.waiting.length, 1);
      assert.match(s.waiting[0], /holdTakeProfitMode=shadow/);
    });
  });
});

describe("latch, 6-h bound, a throwing sender, the record", () => {
  test("one line per run; a new run within 6 h stays silent; after 6 h a new 15-min run alerts again", (t) => {
    t.mock.timers.enable({ apis: ["Date"] });
    withCfg(ENFORCE, () => {
      const run = (n) => [...climbTo({ rep: null }), ...steady(n, 47.2, -493, { rep: null })];
      const back = [{ pnl: 44, bin: -496 }, { pnl: 43.9, bin: -496 }]; // a usable reading under the level ends the run
      const r = scenario(t, "latch", {}, [
        ...BASE_FIX, ...run(240), // 60 min refused: one line
        ...back, ...run(80), // a new run within 6 h: silent
        ...back, ...steady(1440, 44, -496), // 6 h under the level
        ...run(80), // a new run after 6 h: a second line
      ]);
      assert.equal(r.fired, null);
      assert.equal(r.sent.length, 2, r.waiting.join("\n"));
      assert.equal(r.waiting.length, 2);
      assert.equal(r.tracked.hold_take_profit.summary.refused_alerts, 2);
    });
  });

  test("a throwing sender (sync or async) does not reach the hold branch", (t) => {
    t.mock.timers.enable({ apis: ["Date"] });
    withCfg(ENFORCE, () => {
      for (const sender of [() => { throw new Error("telegram down"); }, () => Promise.reject(new Error("telegram down"))]) {
        let r;
        assert.doesNotThrow(() => { r = scenario(t, "throws", { sender }, [...BASE_FIX, ...climbTo({ rep: null }), ...steady(80, 47.2, -493, { rep: null })]); });
        assert.equal(r.waiting.length, 1, "the line was still logged");
        assert.equal(r.tracked.hold_take_profit.summary.refused_alerts, 1);
      }
    });
  });

  test("the run is dropped with the streak (hold release) and refused_alerts reaches the perf record", (t) => {
    t.mock.timers.enable({ apis: ["Date"] });
    withCfg(ENFORCE, () => {
      const r = scenario(t, "record", {}, [...BASE_FIX, ...climbTo({ rep: null }), ...steady(80, 47.2, -493, { rep: null })]);
      assert.ok(r.tracked.hold_take_profit.refused_since);
      S.setPositionHold(r.addr, false);
      const h = S.getTrackedPosition(r.addr).hold_take_profit;
      assert.equal(h.refused_since ?? null, null);
      assert.ok(h.refused_alerted_at, "the last alert is kept (the 6-h bound)");
      const rec = PR.buildPerfRecord({ source: "closed_api", tracked: S.getTrackedPosition(r.addr), close: { position: r.addr, pool: "P", close_reason: "manual close", minutes_held: 30 } });
      assert.equal(rec.hold_take_profit.refused_alerts, 1);
    });
  });
});

describe("pure", () => {
  test("advanceRefusedRun: starts only on the three causes, clears on counted / under the level / another chain", () => {
    const T0 = 3e12;
    const ob = (o) => ({ status: "not_counted", above: true, usable: true, chain_id: 1, cause: "meteora_unavailable", ...o });
    let r = TP.advanceRefusedRun(null, ob({ cause: "settling" }), T0);
    assert.equal(r.changed, false, "the settle wait does not start a run");
    for (const cause of ["unexplained", "no_reference", "no_bin_step", "not_ready", "suspicious", "flow_pending", "capital_rebase", "cost_basis"]) {
      assert.equal(TP.advanceRefusedRun(null, ob({ cause }), T0).changed, false, cause);
    }
    assert.equal(TP.advanceRefusedRun(null, ob({ usable: false }), T0).changed, false);
    r = TP.advanceRefusedRun(null, ob(), T0);
    assert.equal(r.state.refused_since, new Date(T0).toISOString());
    const mid = TP.advanceRefusedRun(r.state, ob({ cause: "settling" }), T0 + 16 * 60_000);
    assert.equal(mid.state.refused_since, r.state.refused_since, "an ineligible refusal neither clears nor alerts");
    assert.equal(mid.alert_due, false);
    assert.equal(TP.advanceRefusedRun(r.state, ob(), T0 + 15 * 60_000).alert_due, true);
    assert.equal(TP.advanceRefusedRun(r.state, ob(), T0 + 14 * 60_000).alert_due, false);
    for (const o of [{ status: "counted" }, { usable: true, above: false, status: "not_counted", cause: "unexplained" }, { status: "grace" }, { status: "hands_off" }, { chain_id: 2 }]) {
      assert.equal(TP.advanceRefusedRun(r.state, ob(o), T0 + 60_000).state.refused_since, null, JSON.stringify(o));
    }
  });
});

test("source: the alert is fire-and-forget through the injected sanitised sender, inside try/catch", () => {
  const idx = fs.readFileSync(new URL("../index.js", import.meta.url), "utf8");
  assert.match(idx, /if \(res\.refused_alert_due\) \{\s*try \{[\s\S]{0,1400}try \{ Promise\.resolve\(send\(text\)\)\.catch\(\(\) => \{\}\); \} catch \{[^\n]*\n\s*\}\s*\} catch \{/);
  assert.match(idx, /export function checkHoldTakeProfit\(p, guard = null, \{ send = sendHTML \} = \{\}\)/);
  const ho = fs.readFileSync(new URL("../hold-observer.js", import.meta.url), "utf8");
  assert.match(ho, /deps\.checkHoldTakeProfit\(p, guard, \{ send: deps\.sendHTML \}\)/);
});
