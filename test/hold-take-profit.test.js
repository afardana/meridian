/**
 * Take profit on HOLD (hold-take-profit.js, 2026-12-06; operator: "enable the take-profit on held
 * positions"). The fixed take-profit closes a held position only on readings the held-reading guard
 * CHECKED and found explained by the price move, anchored below the level, confirmed on 2
 * valuations over 60 s. Ships off.
 *
 *   (1) the real fixture: 3 real ≥ 45 % crossings fire, 15 fake top-up levels do not (real
 *       hold-observer.js + state.js + index.js path; pre-hold readings through the real
 *       assessValuation so the guard's seed is the live one)
 *   (2) the pure pieces: config, chain, classification, proof
 *   (3) through the real path: every not-counted cause, grace, hands-off, modes, change ticks
 *   (4) the HOLD-override matrix + the executor's close guard
 *   (5) reason text, family, record, card field, operator-only config
 *   (6) whole base tree vs this tree (mode off identical; shadow changes no exit)
 */
process.env.OPENAI_API_KEY = "mock-key";
process.env.OPENROUTER_API_KEY = "mock-key";
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";
delete process.env.TELEGRAM_BOT_TOKEN; // nothing is ever sent from a test

import test, { describe, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const TP = await import("../hold-take-profit.js");
const S = await import("../state.js");
const PR = await import("../perf-record.js");
const { config } = await import("../config.js");
const HO = await import("../hold-observer.js");
const { exitFamilyFromReason } = await import("../exit-family.js");
const { holdOverrideActive, HOLD_OVERRIDE_TTL_MS, HOLD_OVERRIDE_RULES } = await import("../hold-override.js");
const I = await import("../index.js");
await S.ensureStateInitialized();

const WT = fileURLToPath(new URL("..", import.meta.url));
const SEC = 1000, MIN = 60_000;
const iso = (ms) => new Date(ms).toISOString();
const mgmt = config.management;
let seq = 0;

function withCfg(over, fn) {
  const keys = Object.keys(over);
  const saved = Object.fromEntries(keys.map((k) => [k, Object.prototype.hasOwnProperty.call(mgmt, k) ? mgmt[k] : undefined]));
  Object.assign(mgmt, over);
  try { return fn(); } finally { for (const k of keys) { if (saved[k] === undefined) delete mgmt[k]; else mgmt[k] = saved[k]; } }
}
const ENFORCE = { holdTakeProfitMode: "enforce", holdTakeProfitPct: 45, holdTakeProfitConfirmSec: 60, adoptedProfitGraceMinutes: 60, redepositBasisMode: "off" };

const addrOf = (tag) => { const s = `HTP${tag}${seq++}`.replace(/[^1-9A-HJ-NP-Za-km-z]/g, "x"); return (s + "1".repeat(44)).slice(0, 44); };
function mk({ tag = "A", binStep = 100, amount = 1, adopted = false, adoptedAt = null, hold = true, extra = {} } = {}) {
  const addr = addrOf(tag);
  S.trackPosition({
    position: addr, pool: addr.replace(/^HTP/, "PoL"), pool_name: `${tag}-SOL`, amount_sol: amount, strategy: adopted ? "manual" : "spot",
    entry_tvl: extra.entry_tvl ?? 250_000, bin_step: binStep, bin_range: { min: -700, max: -300 }, adopted,
  });
  const tr = S.getTrackedPosition(addr);
  Object.assign(tr, extra); // fields trackPosition does not take (rebalance_count, profit_grace_until, …)
  if (adopted) tr.adopted_at = adoptedAt ?? iso(Date.now());
  if (hold) S.setPositionHold(addr, true, "test");
  return addr;
}
const pos = (a) => S.getTrackedPosition(a);
const rowOf = (a, pnl, bin, over = {}) => ({
  position: a, pool: pos(a).pool, pair: pos(a).pool_name, bin_step: pos(a).bin_step, pnl_pct: pnl, effective_pnl_pct: pnl,
  pnl_basis: "sol", active_bin: bin, pnl_management_ready: true, pnl_quality: "valid", total_value_usd: 100 + pnl,
  pnl_pct_reported: pnl, // Meteora's own figure agrees unless a test says otherwise
  ...over,
});

/** Run [dtSec, pnl, bin, over?] ticks through observeHeldPosition (real deps), clock mocked. */
function runHeld(t, addr, ticks, { source = "poller", startMs = Date.now() } = {}) {
  const sent = [];
  const lines = [];
  const deps = { ...I._holdObserverDepsForTest(), sendHTML: (h) => { sent.push(h); return Promise.resolve(); } };
  t.mock.timers.setTime(startMs);
  const out = [];
  const orig = console.error;
  console.error = (...a) => lines.push(a.join(" "));
  try {
    for (const [dt, pnl, bin, over] of ticks) {
      t.mock.timers.tick(dt * SEC);
      const exit = HO.observeHeldPosition(rowOf(addr, pnl, bin, over), pos(addr), { source, confirmTicks: 2, cfg: mgmt, deps });
      out.push(exit);
      if (exit) break;
    }
  } finally { console.error = orig; }
  return { out, exit: out.find(Boolean) ?? null, firedAt: out.findIndex(Boolean), sent, lines: lines.filter((l) => l.includes("HOLD_TAKE_PROFIT")) };
}

// ── (1) the real fixture ────────────────────────────────────────────────────────────────────────
const FIX = JSON.parse(fs.readFileSync(new URL("./fixtures/hold-take-profit-cases.json", import.meta.url), "utf8"));

/**
 * Meteora's own figure for a replayed tick. "own": it equals our reading (Meteora agrees with
 * everything — the guard, the settle rule and the anchor alone decide). "modelled": the TRUE level
 * as of Meteora's last refresh (cache 300 s, refresh phase `phase` s); the true level is our reading
 * with every reading the guard cannot explain replaced by the last explained one (an unindexed
 * top-up is not in Meteora's figure — JIMMY-SOL CYCbgJBm: ours 313 %, theirs 20 %).
 */
function trueSeries(ticks, bs) {
  let ref = null;
  return ticks.map(([, bin, pnl]) => {
    if (ref) {
      const mv = pnl - ref.p;
      let ok = Math.abs(mv) <= 5;
      if (!ok && mv > 0) ok = mv <= (100 + ref.p) * (Math.pow(1 + bs / 1e4, Math.max(0, bin - ref.b)) - 1) + 5;
      if (!ok && mv < 0 && ref.b - bin > 0) ok = -mv <= (100 + ref.p) * (1 - Math.pow(1 + bs / 1e4, -(ref.b - bin))) + 5;
      if (!ok) return ref.p;
    }
    ref = { p: pnl, b: bin };
    return pnl;
  });
}
function repModelled(c, phase) {
  const tv = trueSeries(c.ticks, c.bin_step);
  return (i) => {
    const ts = c.ticks[i][0];
    const refresh = phase + 300 * Math.floor((ts - phase) / 300);
    let j = i;
    while (j > 0 && c.ticks[j][0] > refresh) j--;
    return tv[j];
  };
}

/** One case through the real path: pre-hold rows through assessValuation, held rows through observeHeldPosition. */
function replayCase(t, c, mode = "enforce", rep = null) {
  HO._resetHeldReadingRefs();
  I._resetHoldTakeProfitChains();
  const first = c.ticks[0][0] * SEC;
  t.mock.timers.setTime(first);
  const addr = mk({ tag: c.pair.replace(/-SOL$/, "").replace(/=/g, ""), binStep: c.bin_step, hold: false });
  const holdMs = Date.parse(c.hold_set_at);
  const deps = { ...I._holdObserverDepsForTest(), sendHTML: () => Promise.resolve() };
  let held = false;
  const orig = console.error;
  const lines = [];
  console.error = (...a) => lines.push(a.join(" "));
  try {
    for (let i = 0; i < c.ticks.length; i++) {
      const [ts, bin, pnl] = c.ticks[i];
      t.mock.timers.setTime(ts * SEC);
      if (!held && ts * SEC >= holdMs) { S.setPositionHold(addr, true, "fixture"); held = true; }
      const row = rowOf(addr, pnl, bin, { pnl_pct_reported: rep ? rep(i) : pnl });
      if (!held) { I._assessValuationForTest(row, ts * SEC); continue; } // the live trusted reference before the hold
      const exit = HO.observeHeldPosition(row, pos(addr), { source: "poller", confirmTicks: 2, cfg: mgmt, deps });
      if (exit) return { fired: true, index: i, ts, pnl, bin, exit, summary: pos(addr).hold_take_profit?.summary, lines, addr };
    }
  } finally { console.error = orig; }
  return { fired: false, summary: pos(addr).hold_take_profit?.summary ?? null, lines, addr };
}

// Before the review fixes (7fff75f), on the same ticks with no Meteora check: where each real crossing fired.
const FIRED_BEFORE = { "45aCNFig": "2026-11-28T08:24:39Z", "4d8rbvBQ": "2026-12-04T21:29:49Z", "69F2FsPS": "2026-10-09T09:31:43Z", "7NwR5EC3": "2026-12-05T13:28:02Z" };

describe("(1) fixture: the real crossings fire, the fake top-up levels do not", () => {
  test("enforce, no grace, Meteora agreeing with every reading (guard + settle + anchor alone), level 45", (t) => {
    t.mock.timers.enable({ apis: ["Date"] });
    withCfg(ENFORCE, () => {
      const table = [];
      for (const c of FIX.cases) {
        const r = replayCase(t, c);
        const hi = c.ticks.filter((x) => x[2] >= 45).length;
        if (c.kind === "real") {
          assert.equal(r.fired, true, `${c.name}: a real crossing must fire`);
          assert.equal(r.exit.action, "HOLD_TAKE_PROFIT");
          assert.ok(r.pnl >= 45 && r.pnl < 50, `${c.name}: fires on a real level (${r.pnl})`);
          const before = Date.parse(FIRED_BEFORE[c.position.slice(0, 8)]);
          table.push(`${c.name} REAL fires at reading ${r.index + 1}/${c.ticks.length} ${iso(r.ts * SEC).slice(5, 19)}Z pnl ${r.pnl} bin ${r.bin} (${Math.round((r.ts * SEC - before) / SEC)} s after 7fff75f)`);
        } else {
          assert.equal(r.fired, false, `${c.name}: a fake top-up level must NOT fire`);
          assert.equal(r.lines.filter((l) => l.includes(": waiting —")).length, 0, `${c.name}: a fake must not page the operator (waiting alert)`);
          const causes = r.summary?.rejected_causes ?? {};
          assert.ok(hi > 0, `${c.name}: the fixture has ≥ 45 % readings`);
          assert.ok(Object.keys(causes).length > 0, `${c.name}: its ≥ 45 % readings were rejected with a cause`);
          assert.equal(r.summary?.fired_at ?? null, null);
          table.push(`${c.name} FAKE (${hi} readings ≥ 45, max ${Math.max(...c.ticks.map((x) => x[2]))}) rejected: ${JSON.stringify(causes)}${c.study_in_grace ? " [in the adoption grace live]" : " [outside the grace]"}`);
        }
      }
      t.diagnostic("\n" + table.join("\n"));
      assert.equal(FIX.cases.filter((c) => c.kind === "real").length, 4);
      assert.equal(FIX.cases.filter((c) => c.kind === "fake").length, 15);
    });
  });

  test("Meteora's figure modelled (true level, 300 s cache, every refresh phase): fakes rejected, real crossings delayed at most by the cache", (t) => {
    t.mock.timers.enable({ apis: ["Date"] });
    withCfg(ENFORCE, () => {
      const table = [];
      for (const c of FIX.cases) {
        const delays = [];
        for (let phase = 0; phase < 300; phase += 30) {
          const r = replayCase(t, c, "enforce", repModelled(c, phase));
          if (c.kind === "fake") {
            assert.equal(r.fired, false, `${c.name} phase ${phase}: a fake must not fire`);
            assert.equal(r.lines.filter((l) => l.includes(": waiting —")).length, 0, `${c.name} phase ${phase}: no waiting alert on a fake`);
            continue;
          }
          assert.equal(r.fired, true, `${c.name} phase ${phase}: a real crossing must fire`);
          delays.push(Math.round((r.ts * SEC - Date.parse(FIRED_BEFORE[c.position.slice(0, 8)])) / SEC));
          assert.ok(r.pnl >= 45 && r.pnl < 50);
        }
        if (c.kind === "real") table.push(`${c.name} REAL fires ${Math.min(...delays)} … ${Math.max(...delays)} s after 7fff75f over 10 refresh phases`);
        if (c.kind === "real") assert.ok(Math.max(...delays) <= 330, `${c.name}: at most one cache period (+ 30 s) later`);
      }
      t.diagnostic("\n" + table.join("\n"));
    });
  });

  test("the five fakes outside the grace are in the fixture, Fortnite2 wFZJ52bo included", () => {
    const outside = FIX.cases.filter((c) => c.kind === "fake" && !c.study_in_grace).map((c) => c.position.slice(0, 8)).sort();
    assert.deepEqual(outside, ["3jyL5hyk", "EsbF2V1E", "HVJvWFrc", "goRhWhEw", "wFZJ52bo"]);
  });

  test("shadow on the same fixture: three would-closes, no exit, no stamp", (t) => {
    t.mock.timers.enable({ apis: ["Date"] });
    withCfg({ ...ENFORCE, holdTakeProfitMode: "shadow" }, () => {
      for (const c of FIX.cases) {
        const r = replayCase(t, c, "shadow");
        assert.equal(r.fired, false);
        const would = r.lines.filter((l) => l.includes("[HOLD_TAKE_PROFIT_SHADOW] would-close"));
        assert.equal(would.length, c.kind === "real" ? 1 : 0, `${c.name}: shadow lines`);
        assert.equal(pos(r.addr).hold_take_profit?.streak?.confirmed_at ?? null, null, "no stamp in shadow");
        if (c.kind === "real") assert.ok(r.summary.fired_at && r.summary.mode === "shadow");
      }
    });
  });
});

// ── (2) pure pieces ─────────────────────────────────────────────────────────────────────────────
describe("(2) pure pieces", () => {
  test("config: absent → off; level follows takeProfitPct when null; an invalid own level makes the rule inert", () => {
    assert.equal(TP.holdTakeProfitConfig({}).mode, "off");
    assert.equal(TP.holdTakeProfitConfig({ holdTakeProfitMode: "typo" }).mode, "shadow");
    assert.equal(TP.holdTakeProfitConfig({ holdTakeProfitMode: "ENFORCE" }).mode, "shadow", "case-sensitive: a typo never enforces");
    assert.equal(TP.holdTakeProfitConfig({ holdTakeProfitMode: "enforce" }).mode, "enforce");
    assert.equal(TP.holdTakeProfitConfig({ takeProfitPct: 45 }).levelPct, 45);
    assert.equal(TP.holdTakeProfitConfig({ takeProfitPct: 45, holdTakeProfitPct: null }).levelPct, 45);
    assert.equal(TP.holdTakeProfitConfig({ takeProfitPct: 45, holdTakeProfitPct: 60 }).levelPct, 60);
    assert.equal(TP.holdTakeProfitConfig({ takeProfitPct: 45, holdTakeProfitPct: "60" }).levelPct, 60);
    for (const bad of [0, -5, "abc", true, NaN, "", [], {}]) assert.equal(TP.holdTakeProfitConfig({ takeProfitPct: 45, holdTakeProfitPct: bad }).levelPct, null, `inert on ${JSON.stringify(bad)}`);
    for (const bad of [null, 0, -1, "x"]) assert.equal(TP.holdTakeProfitConfig({ takeProfitPct: bad }).levelPct, null);
    assert.equal(TP.holdTakeProfitConfig({}).confirmSec, 60);
    assert.equal(TP.holdTakeProfitConfig({ holdTakeProfitConfirmSec: 10 }).confirmSec, 60, "under the minimum → default");
    assert.equal(TP.holdTakeProfitConfig({ holdTakeProfitConfirmSec: 15 }).confirmSec, 15);
    assert.equal(TP.holdTakeProfitEnforcing({ holdTakeProfitMode: "enforce", takeProfitPct: 45 }), true);
    assert.equal(TP.holdTakeProfitEnforcing({ holdTakeProfitMode: "enforce", takeProfitPct: null }), false, "no level → not enforcing");
    assert.equal(TP.HOLD_TP_SETTLE_MS, HO.HELD_READING_PERSIST_MS, "the settle time is the guard's own persistence time");
  });

  test("chain: settles after 15 min; unanchored chains also need 15 min undisputed; persistence starts over", () => {
    const T0 = 1e12;
    let c = TP.advanceTpChain(null, { checked: false, plausible: true, chain_at: T0 }, 30, 45, T0);
    assert.deepEqual(c, { id: T0, start: T0, since: T0, anchored: false, anchor: null }, "an unchecked first reading proves nothing, even under the level");
    assert.equal(TP.chainSettled(c, T0 + 14 * MIN).ok, false);
    const d1 = TP.advanceTpChain(c, { checked: true, plausible: false, chain_at: T0 }, 46, 45, T0 + 14 * MIN);
    assert.deepEqual(d1, { id: T0, start: T0, since: T0 + 14 * MIN, anchored: false, anchor: null }, "an unexplained reading restarts an unanchored chain's undisputed clock");
    assert.equal(TP.chainSettled(d1, T0 + 16 * MIN).ok, false, "old enough, but disputed 2 min ago");
    assert.equal(TP.chainSettled(d1, T0 + 29 * MIN).ok, true);
    c = TP.advanceTpChain(c, { checked: true, plausible: true, chain_at: T0 }, 40, 45, T0 + 5000);
    assert.equal(c.anchored, true, "a checked, explained reading under the level anchors the chain");
    c = TP.advanceTpChain(c, { checked: true, plausible: false, chain_at: T0 }, 60, 45, T0 + 6000);
    assert.deepEqual([c.anchored, c.since], [true, T0], "an anchored chain is not disputed by a rejected reading");
    assert.equal(TP.chainSettled(c, T0 + 14 * MIN).ok, false, "anchored, but younger than 15 min");
    assert.equal(TP.chainSettled(c, T0 + 15 * MIN).ok, true);
    const p = TP.advanceTpChain(c, { checked: true, plausible: true, chain_at: T0, accepted_by_persistence: true }, 58, 45, T0 + 16 * MIN);
    assert.deepEqual(p, { id: T0, start: T0 + 16 * MIN, since: T0 + 16 * MIN, anchored: false, anchor: null }, "a level accepted only by persistence is a new origin (the anchor, if any, is kept)");
    const withAnchor = TP.advanceTpChain({ ...c, anchor: { pnl: 40, bin: -10, at: T0 } }, { checked: true, plausible: true, chain_at: T0, accepted_by_persistence: true }, 58, 45, T0 + 16 * MIN);
    assert.deepEqual(withAnchor.anchor, { pnl: 40, bin: -10, at: T0 }, "persistence keeps the anchor");
    const other = TP.advanceTpChain(c, { checked: true, plausible: true, chain_at: T0 + 1 }, 50, 45, T0 + 7000);
    assert.deepEqual(other, { id: T0 + 1, start: T0 + 7000, since: T0 + 7000, anchored: false, anchor: null }, "an unknown chain id (e.g. a seeded reference) starts here");
    assert.equal(TP.chainSettled(null, T0).ok, false);
  });

  test("proof: 2 distinct valuations AND 60 s; a counted reading under resets; a pause > 3 min restarts; a repeat counts after 30 s", () => {
    const cfg = TP.holdTakeProfitConfig({ holdTakeProfitMode: "enforce", takeProfitPct: 45 });
    const T0 = 2e12;
    const obs = (pnl, key = String(pnl)) => ({ status: "counted", pnl, above: pnl >= 45, key });
    let r = TP.advanceHoldTakeProfit(null, obs(46), cfg, T0);
    assert.equal(r.event, "started");
    r = TP.advanceHoldTakeProfit(r.state, obs(46.5), cfg, T0 + 30 * SEC);
    assert.equal(r.ready, false, "2 valuations but 30 s");
    r = TP.advanceHoldTakeProfit(r.state, obs(46.5), cfg, T0 + 45 * SEC);
    assert.equal(r.event, "repeat");
    r = TP.advanceHoldTakeProfit(r.state, obs(46.6), cfg, T0 + 61 * SEC);
    assert.equal(r.ready, true);
    // one counted reading under the level resets
    const below = TP.advanceHoldTakeProfit(r.state, obs(44.9), cfg, T0 + 62 * SEC);
    assert.equal(below.event, "reset");
    assert.equal(below.state.streak, null);
    // a not-counted reading neither advances nor resets
    let s = TP.advanceHoldTakeProfit(null, obs(46), cfg, T0);
    const nc = TP.advanceHoldTakeProfit(s.state, { status: "not_counted", pnl: 30, above: false, cause: "unexplained" }, cfg, T0 + 70 * SEC);
    assert.equal(nc.state.streak.count, 1);
    const nc2 = TP.advanceHoldTakeProfit(nc.state, { status: "not_counted", pnl: 60, above: true, cause: "unexplained" }, cfg, T0 + 75 * SEC);
    assert.equal(nc2.state.streak.count, 1);
    assert.equal(nc2.first_cause, "unexplained");
    assert.equal(nc2.state.summary.rejected_count, 1);
    // pause > 3 min → restart
    s = TP.advanceHoldTakeProfit(null, obs(46), cfg, T0);
    const late = TP.advanceHoldTakeProfit(s.state, obs(47), cfg, T0 + 3 * MIN + 1000);
    assert.equal(late.event, "restarted");
    assert.equal(late.state.streak.count, 1);
    // an unchanged valuation counts again after 30 s
    s = TP.advanceHoldTakeProfit(null, obs(46, "k"), cfg, T0);
    s = TP.advanceHoldTakeProfit(s.state, obs(46, "k"), cfg, T0 + 20 * SEC);
    assert.equal(s.state.streak.count, 1);
    s = TP.advanceHoldTakeProfit(s.state, obs(46, "k"), cfg, T0 + 31 * SEC);
    assert.equal(s.state.streak.count, 2);
    s = TP.advanceHoldTakeProfit(s.state, obs(46, "k"), cfg, T0 + 61 * SEC);
    assert.equal(s.ready, true, "a quiet pool: 2 valuations by reconfirmation and 60 s");
  });

  test("any later call drops the stamp; a below reading with no streak writes nothing", () => {
    const cfg = TP.holdTakeProfitConfig({ holdTakeProfitMode: "enforce", takeProfitPct: 45 });
    const st = { streak: { count: 2, first_at: iso(0), last_at: iso(60_000), counted_at: iso(60_000), last_key: "a", first_pnl_pct: 46, last_pnl_pct: 46, max_pnl_pct: 46, confirmed_at: iso(60_000) }, summary: null };
    for (const o of [{ status: "not_counted", pnl: 46, above: true, cause: "settling" }, { status: "grace", cause: "grace", above: true }, { status: "counted", pnl: 46, above: true, key: "a" }]) {
      const r = TP.advanceHoldTakeProfit(st, o, cfg, 65_000);
      assert.equal(r.state?.streak?.confirmed_at ?? null, null, `${o.status}: stamp dropped`);
    }
    assert.deepEqual(TP.advanceHoldTakeProfit(null, { status: "counted", pnl: 10, above: false, key: "x" }, cfg, 1).changed, false);
    assert.equal(TP.advanceHoldTakeProfit(null, { status: "not_counted", pnl: 10, above: false, cause: "unexplained" }, cfg, 1).state, null, "a rejected reading under the level records nothing");
  });

  test("profitGraceActive equals state.profitGraceRemainingMin > 0", (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-06T05:00:00Z") });
    const now = Date.now();
    const cases = [
      {}, { adopted: true, adopted_at: iso(now - 10 * MIN) }, { adopted: true, adopted_at: iso(now - 61 * MIN) },
      { adopted: true, adopted_at: iso(now - 10 * MIN), profit_grace_released_at: iso(now) }, { profit_grace_until: iso(now + MIN) },
      { profit_grace_until: iso(now - MIN) }, { adopted: false, adopted_at: iso(now) }, { adopted: true },
    ];
    for (const m of [{ adoptedProfitGraceMinutes: 60 }, { adoptedProfitGraceMinutes: 0 }, {}]) {
      for (const c of cases) assert.equal(TP.profitGraceActive(c, m, now), S.profitGraceRemainingMin(c, m) > 0, JSON.stringify([c, m]));
    }
  });
});

// ── (3) through the real path ───────────────────────────────────────────────────────────────────
// 15 min under the level (the guard's reference settles), then a climb with the bin.
const WARM = Array.from({ length: 181 }, (_, i) => [i ? 5 : 0, 36 + (i % 3) * 0.01, -421]);
const BODY = [[5, 38, -420], [10, 40, -418], [10, 42.5, -416], [10, 44, -414], [10, 45.4, -412], [15, 45.9, -411], [20, 46.1, -411], [30, 46.3, -410]];
const CLIMB = [...WARM, ...BODY];

describe("(3) the real hold branch", () => {
  test("enforce: a price-explained climb closes after 2 valuations and 60 s; exit, stamp, one Telegram line", (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-06T05:00:00Z") });
    withCfg(ENFORCE, () => {
      I._resetHoldTakeProfitChains(); HO._resetHeldReadingRefs();
      const a = mk({ tag: "CLIMB" });
      const r = runHeld(t, a, CLIMB);
      assert.ok(r.exit, "fires");
      assert.equal(r.firedAt, WARM.length + 7, "fires on the reading that is ≥ 60 s into the streak");
      assert.equal(r.exit.action, "HOLD_TAKE_PROFIT");
      assert.equal(r.exit.rule, "hold_take_profit");
      assert.equal(r.exit.family, "take_profit");
      assert.equal(r.exit.urgent, false);
      assert.equal(r.exit.hold_override, "take_profit");
      assert.equal(r.exit.reason, "Take profit on HOLD: PnL 46.3% at or over 45% for 65s on 4 valuations (price-explained) — closes a held position (overrides HOLD)");
      assert.ok(pos(a).hold_take_profit.streak.confirmed_at, "stamp written");
      assert.equal(holdOverrideActive(pos(a), mgmt, "take_profit"), true);
      assert.equal(r.sent.length, 1);
      assert.match(r.sent[0], /🎯 <b>Take profit — HOLD overridden<\/b>/);
      assert.equal(pos(a).hold_mode, true, "hold_mode is never toggled");
      const sum = pos(a).hold_take_profit.summary;
      assert.equal(sum.fire_pnl_pct, 46.3);
      assert.equal(sum.readings, 4);
      assert.equal(sum.mode, "enforce");
      assert.ok(r.lines.some((l) => /\[HOLD_TAKE_PROFIT\] CLIMB-SOL: PnL \+?45\.40% at or over the 45% take-profit level/.test(l)), r.lines.join("\n"));
      // a next reading under the level drops the stamp
      runHeld(t, a, [[5, 44, -414]], { startMs: Date.now() });
      assert.equal(pos(a).hold_take_profit.streak, null);
      assert.equal(holdOverrideActive(pos(a), mgmt, "take_profit"), false);
    });
  });

  test("mode off: nothing is read or written, no exit; shadow: one would-close line, no exit, no stamp", (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-06T06:00:00Z") });
    withCfg({ ...ENFORCE, holdTakeProfitMode: "off" }, () => {
      const a = mk({ tag: "OFF" });
      const r = runHeld(t, a, [...CLIMB, [30, 47, -409], [30, 47.2, -409]]);
      assert.equal(r.exit, null);
      assert.equal("hold_take_profit" in pos(a), false);
      assert.deepEqual(r.lines, []);
    });
    withCfg({ ...ENFORCE }, () => { delete mgmt.holdTakeProfitMode; const a = mk({ tag: "ABSENT" }); assert.equal(runHeld(t, a, CLIMB).exit, null); assert.equal("hold_take_profit" in pos(a), false); });
    withCfg({ ...ENFORCE, holdTakeProfitMode: "shadow" }, () => {
      I._resetHoldTakeProfitChains(); HO._resetHeldReadingRefs();
      const a = mk({ tag: "SHADOW" });
      const r = runHeld(t, a, [...CLIMB, [30, 47, -409], [30, 47.2, -409]]);
      assert.equal(r.exit, null);
      assert.equal(r.lines.filter((l) => l.includes("[HOLD_TAKE_PROFIT_SHADOW] would-close SHADOW-SOL: Take profit on HOLD:")).length, 1);
      assert.equal(pos(a).hold_take_profit.streak.confirmed_at, null);
      assert.equal(r.sent.length, 0);
      assert.equal(pos(a).hold_take_profit.summary.mode, "shadow");
    });
  });

  test("an unindexed top-up (bin unchanged) is not counted, logged once per cause", (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-06T07:00:00Z") });
    withCfg(ENFORCE, () => {
      I._resetHoldTakeProfitChains(); HO._resetHeldReadingRefs();
      const a = mk({ tag: "TOPUP" });
      const fake = Array.from({ length: 30 }, () => [5, 58.9, -471]); // 150 s at the fake level (> Fortnite2's 70 s)
      const r = runHeld(t, a, [[0, 7.2, -471], [5, 7.3, -471], ...fake, [5, 7.3, -471]]);
      assert.equal(r.exit, null);
      const held = r.lines.filter((l) => l.includes("not counted"));
      assert.equal(held.length, 1, "once per position per cause");
      assert.match(held[0], /\[HOLD_TAKE_PROFIT\] TOPUP-SOL: PnL 58\.90% ≥ 45% but PnL 7\.30% → 58\.90% while the price moved 0 bins up \(explains at most 0\.0 pp\) — not counted \(unindexed top-up\?\)/);
      assert.equal(pos(a).hold_take_profit.summary.rejected_causes.unexplained, 30);
    });
  });

  test("each not-counted cause: not ready, suspicious, other basis, flow pending, capital re-base pending, bin step unknown", (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-06T08:00:00Z") });
    withCfg(ENFORCE, () => {
      const cases = [
        ["not_ready", { pnl_management_ready: false }], ["suspicious", { pnl_pct_suspicious: true }], ["basis", { pnl_basis: "usd" }],
        ["flow_pending", { flow_pending: true }], ["no_bin_step", { bin_step: null }],
      ];
      for (const [cause, over] of cases) {
        I._resetHoldTakeProfitChains(); HO._resetHeldReadingRefs();
        const a = mk({ tag: cause, binStep: over.bin_step === null ? null : 100 });
        const ticks = [...WARM, [10, 44, -416], ...Array.from({ length: 20 }, (_, i) => [10, 46 + i * 0.1, -414 + i, over])];
        const r = runHeld(t, a, ticks);
        assert.equal(r.exit, null, cause);
        assert.ok(pos(a).hold_take_profit.summary.rejected_causes[cause] > 0, `${cause}: ${JSON.stringify(pos(a).hold_take_profit.summary.rejected_causes)}`);
        assert.equal(pos(a).hold_take_profit.streak, null, `${cause}: no streak`);
      }
      // capital re-base pending: on HOLD the hold branch settles it on the next trusted reading (and
      // the capital-change tick itself never reaches the rule — tested below), so the reading check is pure here
      assert.equal(TP.holdTakeProfitReading({ pnl_pct: 46, active_bin: -410, pnl_basis: "sol" }, { capital_rebase_pending: { from_sol: 1, to_sol: 1.5 } }).cause, "capital_rebase");
      assert.equal(TP.holdTakeProfitReading({ pnl_pct: 46, active_bin: -410, pnl_basis: "sol" }, {}).ok, true);
      // pending_flow on the tracked position
      I._resetHoldTakeProfitChains(); HO._resetHeldReadingRefs();
      const b = mk({ tag: "pflow" });
      runHeld(t, b, [...WARM, [10, 44, -416]]);
      pos(b).pending_flow = { at: iso(Date.now()) };
      assert.equal(runHeld(t, b, Array.from({ length: 12 }, (_, i) => [10, 46 + i * 0.1, -414 + i]), { startMs: Date.now() }).exit, null);
      assert.ok(pos(b).hold_take_profit.summary.rejected_causes.flow_pending > 0);
    });
  });

  test("no reference yet (first reading after a restart / hold set at the level): not counted; a new chain waits 15 min", (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-06T09:00:00Z") });
    withCfg(ENFORCE, () => {
      I._resetHoldTakeProfitChains(); HO._resetHeldReadingRefs();
      const a = mk({ tag: "RESTART" });
      // a restart while the position is already at 48 %: every reading is "explained" against the first one
      const steady = Array.from({ length: 170 }, (_, i) => [5, 48 + (i % 3) * 0.01, -400]);
      const r = runHeld(t, a, [[0, 48, -400], ...steady]);
      assert.equal(r.exit, null, "14 min: not yet");
      const causes = pos(a).hold_take_profit.summary.rejected_causes;
      assert.equal(causes.no_reference, 1);
      assert.ok(causes.settling > 100);
      const more = runHeld(t, a, Array.from({ length: 40 }, (_, i) => [5, 48 + (i % 3) * 0.01, -400]), { startMs: Date.now() });
      assert.ok(more.exit, "fires once the level has stood 15 min + the 60 s proof");
      assert.ok(more.firedAt >= 12, `not before 15 min + 60 s (${more.firedAt})`);
    });
  });

  test("Meteora's own figure: checked on every basis; a contradicting or missing figure is not counted", (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-06T10:00:00Z") });
    withCfg(ENFORCE, () => {
      I._resetHoldTakeProfitChains(); HO._resetHeldReadingRefs();
      const a = mk({ tag: "METEORA" });
      const low = { pnl_pct_reported: 20 };
      const r = runHeld(t, a, CLIMB.map(([d, p, b]) => [d, p, b, low]));
      assert.equal(r.exit, null);
      assert.ok(pos(a).hold_take_profit.summary.rejected_causes.meteora_disagrees > 0);
      // agreeing figure (≥ level − 5): fires
      I._resetHoldTakeProfitChains(); HO._resetHeldReadingRefs();
      const b = mk({ tag: "METEORAOK" });
      assert.ok(runHeld(t, b, CLIMB.map(([d, p, bb]) => [d, p, bb, { pnl_pct_reported: 41 }])).exit);
      // re-ranged (percent on the capital): the figure is already re-expressed on our basis, so it is checked too
      I._resetHoldTakeProfitChains(); HO._resetHeldReadingRefs();
      const c = mk({ tag: "RERANGED", extra: { rebalance_count: 1 } });
      assert.equal(runHeld(t, c, CLIMB.map(([d, p, bb]) => [d, p, bb, low])).exit, null, "checked on a re-ranged position too");
      assert.ok(pos(c).hold_take_profit.summary.rejected_causes.meteora_disagrees > 0);
      // fail closed: no Meteora figure at a reading over the level → not counted, logged once
      I._resetHoldTakeProfitChains(); HO._resetHeldReadingRefs();
      const m = mk({ tag: "NOMETEORA", extra: { rebalance_count: 1 } });
      const rm = runHeld(t, m, CLIMB.map(([d, p, bb]) => [d, p, bb, { pnl_pct_reported: p >= 45 ? (p > 46 ? NaN : null) : p }]));
      assert.equal(rm.exit, null);
      assert.ok(pos(m).hold_take_profit.summary.rejected_causes.meteora_unavailable >= 3);
      assert.equal(rm.lines.filter((l) => l.includes("Meteora's own figure is unavailable — not counted")).length, 1);
    });
  });

  test("profit grace and hands-off: no streak, no stamp, no exit; the thin-limit exemption flag does not matter", (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-06T11:00:00Z") });
    withCfg(ENFORCE, () => {
      I._resetHoldTakeProfitChains(); HO._resetHeldReadingRefs();
      const g = mk({ tag: "GRACE", adopted: true });
      assert.equal(runHeld(t, g, CLIMB).exit, null);
      assert.ok(pos(g).hold_take_profit.summary.rejected_causes.grace > 0);
      const g2 = mk({ tag: "GRACE2", extra: { profit_grace_until: iso(Date.now() + 30 * MIN) } });
      assert.equal(runHeld(t, g2, CLIMB).exit, null);
      // the adoption grace over: fires
      I._resetHoldTakeProfitChains(); HO._resetHeldReadingRefs();
      const g3 = mk({ tag: "GRACE3", adopted: true, adoptedAt: iso(Date.now() - 61 * MIN) });
      assert.ok(runHeld(t, g3, CLIMB).exit);
      // hands-off
      I._resetHoldTakeProfitChains(); HO._resetHeldReadingRefs();
      const h = mk({ tag: "HANDSOFF" });
      S.setPositionHandsOff(h, iso(Date.now() + 2 * 3_600_000));
      assert.equal(runHeld(t, h, CLIMB).exit, null);
      assert.ok(pos(h).hold_take_profit.summary.rejected_causes.hands_off > 0);
      // thin-limit exemption set: still fires (it is not this rule's switch)
      I._resetHoldTakeProfitChains(); HO._resetHeldReadingRefs();
      const x = mk({ tag: "EXEMPT", extra: { entry_tvl: 40_000 } });
      S.setHoldThinLimitExempt(x, true);
      assert.ok(runHeld(t, x, CLIMB).exit);
    });
  });

  test("capital-change, range-change and basis-switch ticks: not counted, streak and stamp dropped, chain restarts", (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-06T12:00:00Z") });
    withCfg(ENFORCE, () => {
      const startStreak = (tag, extraRow = {}) => {
        I._resetHoldTakeProfitChains(); HO._resetHeldReadingRefs();
        const a = mk({ tag });
        runHeld(t, a, [...WARM.map(([d, p, b]) => [d, p, b, extraRow]), [10, 44, -416, extraRow], [10, 45.4, -412, extraRow]], { startMs: Date.now() });
        assert.equal(pos(a).hold_take_profit.streak.count, 1, `${tag}: streak started`);
        pos(a).hold_take_profit.streak.confirmed_at = iso(Date.now()); // as if the proof had completed on the last reading
        return a;
      };
      // capital: Meteora's net deposit moves ◎1 → ◎1.5 (an operator top-up booked by the reconciler on HOLD)
      const c = startStreak("CAPITAL", { net_deposit_sol: 1 });
      const r = runHeld(t, c, [[5, 46, -411, { net_deposit_sol: 1.5 }], [5, 46.1, -411, { net_deposit_sol: 1.5 }]], { startMs: Date.now() });
      assert.equal(r.exit, null);
      assert.equal(pos(c).amount_sol, 1.5, "the capital change was booked");
      assert.equal(pos(c).hold_take_profit.streak, null, "streak + stamp dropped on the capital-change tick");
      assert.equal(holdOverrideActive(pos(c), mgmt, "take_profit"), false);
      // range: the operator re-ranges in the UI while held
      const g = startStreak("RANGE", { lower_bin: -700, upper_bin: -300 });
      runHeld(t, g, [[5, 46, -411, { lower_bin: -690, upper_bin: -290 }]], { startMs: Date.now() });
      assert.equal(pos(g).hold_take_profit.streak, null, "streak + stamp dropped on the range-change tick");
      // basis switch (redeposit-basis.js stamps pct_basis_switch): the hold branch skips the rule that tick
      const b = startStreak("BASIS");
      pos(b).pct_basis_switch = { at: iso(Date.now()), from_sol: 2, to_sol: 1 };
      const before = JSON.stringify(pos(b).hold_take_profit);
      runHeld(t, b, [[1, 46, -411]], { startMs: Date.now() });
      assert.equal(JSON.stringify(pos(b).hold_take_profit), before, "the switch tick does not reach the rule");
      // after any of these the next reading starts a new chain: over the level it is not counted
      const next = runHeld(t, c, [[5, 46.2, -411, { net_deposit_sol: 1.5 }], [5, 46.3, -410, { net_deposit_sol: 1.5 }]], { startMs: Date.now() });
      assert.equal(next.exit, null);
      const causes = pos(c).hold_take_profit.summary.rejected_causes;
      assert.ok(causes.no_reference >= 1 && causes.settling >= 1, JSON.stringify(causes));
    });
  });

  test("hold release, a new hold and every close path drop the streak but keep the summary; re-adoption drops all", (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-06T13:00:00Z") });
    withCfg(ENFORCE, () => {
      I._resetHoldTakeProfitChains(); HO._resetHeldReadingRefs();
      const a = mk({ tag: "RELEASE" });
      runHeld(t, a, CLIMB.slice(0, WARM.length + 6));
      assert.ok(pos(a).hold_take_profit.streak);
      S.setPositionHold(a, false);
      assert.equal(pos(a).hold_take_profit.streak, null);
      assert.ok(pos(a).hold_take_profit.summary.first_streak_at);
      const b = mk({ tag: "CLOSE" });
      I._resetHoldTakeProfitChains(); HO._resetHeldReadingRefs();
      runHeld(t, b, CLIMB.slice(0, WARM.length + 6));
      S.recordClose(b, "test");
      assert.equal(pos(b).hold_take_profit.streak, null);
      const rec = PR.buildPerfRecord({ source: "closed_api", tracked: pos(b), close: { position: b, pool: pos(b).pool, close_reason: "manual close", minutes_held: 10 } });
      assert.equal(rec.hold_take_profit.level_pct, 45);
      assert.ok(rec.hold_take_profit.first_streak_at);
      assert.deepEqual(Object.keys(rec.hold_take_profit).sort(), ["fire_pnl_pct", "fired_at", "first_streak_at", "held_sec", "level_pct", "mode", "readings", "rejected_causes", "rejected_count", "refused_alerts"].sort());
      const src = fs.readFileSync(new URL("../state.js", import.meta.url), "utf8");
      assert.match(src, /if \(existing\.hold_take_profit != null\) existing\.hold_take_profit = null;/, "a resurrected row starts over");
      assert.equal(src.match(/resetHoldTakeProfit\(pos\); \/\/ streak \+ HOLD-override stamp end with the position/g).length, 3, "the three close paths");
    });
  });
});

// ── (4) HOLD-override matrix + the executor's close guard ───────────────────────────────────────
describe("(4) hold override", () => {
  test("matrix: one rule's stamp serves only that rule; expired; mode; hands-off; grace; no level", (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-06T14:00:00Z") });
    const now = Date.now();
    const stamp = iso(now - MIN);
    const m = { ...mgmt, holdTakeProfitMode: "enforce", takeProfitPct: 45, holdTakeProfitPct: 45, adoptedProfitGraceMinutes: 60, tvlFloorExitMode: "enforce", holdThinPoolLimitMode: "enforce", flowGuardMode: "armed" };
    const base = (o = {}) => ({ position: "X", hold_mode: true, ...o });
    const tp = { hold_take_profit: { streak: { count: 2, confirmed_at: stamp }, summary: null } };
    assert.ok(Object.prototype.hasOwnProperty.call(HOLD_OVERRIDE_RULES, "take_profit"));
    assert.equal(holdOverrideActive(base(tp), m, "take_profit", now), true);
    assert.equal(holdOverrideActive(base(tp), m, "tvl_floor", now), false);
    assert.equal(holdOverrideActive(base(tp), m, "hold_limit", now), false);
    assert.equal(holdOverrideActive(base(tp), m, "flow_guard", now), false);
    assert.equal(holdOverrideActive(base({ tvl_floor_exit: { confirmed_at: stamp }, hold_thin_limit: { streak: { confirmed_at: stamp } }, flow_guard: { armed_at: stamp, confirmed_at: stamp } }), m, "take_profit", now), false, "other stamps do not serve it");
    assert.equal(holdOverrideActive(base(), m, "take_profit", now), false, "the argument alone opens nothing");
    assert.equal(holdOverrideActive(base(tp), m, "take_profit", now - MIN + HOLD_OVERRIDE_TTL_MS + SEC), false, "expired");
    assert.equal(holdOverrideActive(base(tp), m, "take_profit", now - 2 * MIN), false, "from the future");
    for (const mode of ["shadow", "off", undefined, "typo"]) assert.equal(holdOverrideActive(base(tp), { ...m, holdTakeProfitMode: mode }, "take_profit", now), false, `mode ${mode}`);
    assert.equal(holdOverrideActive(base(tp), { ...m, holdTakeProfitPct: -1 }, "take_profit", now), false, "no level → not enforcing");
    assert.equal(holdOverrideActive(base({ ...tp, hands_off_until: iso(now + 3_600_000) }), m, "take_profit", now), false, "hands-off");
    assert.equal(holdOverrideActive(base({ ...tp, adopted: true, adopted_at: iso(now - 5 * MIN) }), m, "take_profit", now), false, "inside the adoption grace");
    assert.equal(holdOverrideActive(base({ ...tp, profit_grace_until: iso(now + MIN) }), m, "take_profit", now), false, "inside a straddle grace");
    for (const bare of [undefined, null, "", "TAKE_PROFIT", "take profit", "hold_take_profit", 1]) assert.equal(holdOverrideActive(base(tp), m, bare, now), false, String(bare));
  });

  test("the close decided by the rule passes the executor's HOLD guard only with its own fresh stamp", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-06T15:00:00Z") });
    const { executeTool } = await import("../tools/executor.js");
    const saved = Object.fromEntries(Object.keys(ENFORCE).map((k) => [k, Object.prototype.hasOwnProperty.call(mgmt, k) ? mgmt[k] : undefined]));
    Object.assign(mgmt, ENFORCE);
    try {
      I._resetHoldTakeProfitChains(); HO._resetHeldReadingRefs();
      const a = mk({ tag: "EXEC" });
      const r = runHeld(t, a, CLIMB);
      assert.ok(r.exit);
      assert.equal((await executeTool("close_position", { position_address: a, reason: "test" })).blocked, true, "no override name → HOLD blocks");
      assert.equal((await executeTool("close_position", { position_address: a, reason: "test", hold_override: "hold_limit" })).blocked, true, "another rule's name");
      const passed = await executeTool("close_position", { position_address: a, reason: r.exit.reason, hold_override: "take_profit" });
      assert.notEqual(passed?.blocked, true, `take profit on HOLD passes the HOLD guards (${JSON.stringify(passed)})`);
    } finally { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete mgmt[k]; else mgmt[k] = v; } }
  });

  test("source: the same three HOLD guards and the same action path as the thin-pool limit", () => {
    const idx = fs.readFileSync(new URL("../index.js", import.meta.url), "utf8");
    const exe = fs.readFileSync(new URL("../tools/executor.js", import.meta.url), "utf8");
    const dl = fs.readFileSync(new URL("../tools/dlmm.js", import.meta.url), "utf8");
    const ho = fs.readFileSync(new URL("../hold-observer.js", import.meta.url), "utf8");
    assert.match(idx, /const holdOverride = act\.action === "CLOSE" && holdOverrideActive\(heldNow, config\.management, act\.hold_override\);/);
    assert.match(idx, /hold_override: exit\.hold_override \?\? null,/, "buildExitAction carries the rule name");
    assert.match(exe, /holdOverrideActive\(tracked, config\.management, args\?\.hold_override\)/);
    assert.match(dl, /holdOverrideActive\(tracked, config\.management, hold_override\)/);
    // the hold branch: after the thin-pool limit and its bounce shadow, an exit returns like the limit's
    assert.match(ho, /const holdLimitExit = checkHoldThinLimit\(p\);\s*if \(holdLimitExit\) return holdLimitExit;[\s\S]{0,700}const holdTpExit = deps\.checkHoldTakeProfit \? deps\.checkHoldTakeProfit\(p, guard, \{ send: deps\.sendHTML \}\) : null;\s*if \(holdTpExit\) return holdTpExit;/);
    assert.match(ho, /if \(capitalChanged\) return null;[\s\S]{0,900}deps\.checkHoldTakeProfit/, "the capital / range / basis tick returns before the rule");
    assert.match(idx, /function holdObserverDeps\(\) \{[\s\S]{0,400}\bcheckHoldTakeProfit,/);
  });
});

// ── (5) text, family, record, card, operator-only config ───────────────────────────────────────
describe("(5) text, family, record, card, config", () => {
  test("reason text: family take_profit, none of the legacy scan words", () => {
    for (const [p, h, v, l] of [[46.13, 62, 3, 45], [120, 600, 12, 60], [45, 60, 2, 45.5]]) {
      const r = TP.holdTakeProfitReason({ pnlPct: p, heldSec: h, valuations: v, levelPct: l });
      assert.ok(r.startsWith("Take profit on HOLD: "));
      assert.equal(exitFamilyFromReason(r), "take_profit");
      for (const w of ["oor", "below", "floor", "above", "volume"]) assert.equal(r.toLowerCase().includes(w), false, `"${w}" in ${r}`);
    }
    assert.equal(S.EXIT_FAMILY_BY_ACTION.HOLD_TAKE_PROFIT, "take_profit");
    assert.equal(S.URGENT_EXIT_ACTIONS.has("HOLD_TAKE_PROFIT"), false);
    const e = S.finalizeExit({ action: "HOLD_TAKE_PROFIT" });
    assert.deepEqual([e.family, e.urgent], ["take_profit", false]);
    const idx = fs.readFileSync(new URL("../index.js", import.meta.url), "utf8");
    assert.match(idx, /hold_take_profit: "Take profit on HOLD"/);
  });

  test("perf record: absent in mode off with nothing recorded, null when the mode is on and nothing happened", () => {
    const tracked = { position: "R", pool: "P", amount_sol: 1 };
    const close = { position: "R", pool: "P", close_reason: "x", minutes_held: 1 };
    withCfg({ holdTakeProfitMode: "off" }, () => assert.equal("hold_take_profit" in PR.buildPerfRecord({ source: "closed_api", tracked, close }), false));
    withCfg({ holdTakeProfitMode: "shadow" }, () => assert.equal(PR.buildPerfRecord({ source: "closed_api", tracked, close }).hold_take_profit, null));
    withCfg({ holdTakeProfitMode: "off" }, () => {
      const s = { level_pct: 45, mode: "shadow", first_streak_at: "a", fired_at: null, fire_pnl_pct: null, readings: 1, held_sec: 0, rejected_count: 0, rejected_causes: {} };
      assert.deepEqual(PR.buildPerfRecord({ source: "closed_api", tracked: { ...tracked, hold_take_profit: { streak: null, summary: s } }, close }).hold_take_profit, s, "a recorded summary survives a later switch to off");
    });
  });

  test("card field: the level for a held position in enforce; absent otherwise (row shape unchanged)", () => {
    assert.deepEqual(TP.holdTakeProfitCardFields({ hold_mode: true }, { holdTakeProfitMode: "enforce", takeProfitPct: 45 }), { hold_take_profit_pct: 45 });
    assert.deepEqual(TP.holdTakeProfitCardFields({ hold_mode: false }, { holdTakeProfitMode: "enforce", takeProfitPct: 45 }), {});
    assert.deepEqual(TP.holdTakeProfitCardFields({ hold_mode: true }, { holdTakeProfitMode: "shadow", takeProfitPct: 45 }), {});
    assert.deepEqual(TP.holdTakeProfitCardFields({ hold_mode: true }, {}), {});
    const pnl = fs.readFileSync(new URL("../tools/pnl.js", import.meta.url), "utf8");
    const rep = fs.readFileSync(new URL("../report.js", import.meta.url), "utf8");
    assert.match(pnl, /\.\.\.holdTakeProfitCardFields\(tracked, config\.management\),/);
    assert.match(rep, /\.\.\.\(p\.hold_take_profit_pct != null \? \{ hold_take_profit_pct: p\.hold_take_profit_pct \} : \{\}\),/);
  });

  test("operator only: loaded at startup, not an update_config key, not hot-reloaded, assigned by no module", () => {
    assert.equal(config.management.holdTakeProfitMode, "off", "code default");
    assert.equal(config.management.holdTakeProfitPct, null);
    const exe = fs.readFileSync(new URL("../tools/executor.js", import.meta.url), "utf8");
    assert.ok(!/holdTakeProfit/.test(exe), "tools/executor.js (update_config) never names the keys");
    const defs = fs.readFileSync(new URL("../tools/definitions.js", import.meta.url), "utf8");
    assert.ok(!/holdTakeProfit/.test(defs), "no tool schema names them");
    const cfgSrc = fs.readFileSync(new URL("../config.js", import.meta.url), "utf8");
    assert.match(cfgSrc, /holdTakeProfitMode:\s+modeFor\("holdTakeProfitMode", u\.holdTakeProfitMode\),/);
    assert.ok(!/fresh\.holdTakeProfit/.test(cfgSrc), "not in the hot reload");
    const sm = fs.readFileSync(new URL("../settings-help.js", import.meta.url), "utf8");
    assert.ok(!/holdTakeProfit/.test(sm), "not in the /settings menu");
    const hits = [];
    const walk = (dir) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (["node_modules", ".git", "test", "docs"].includes(e.name)) continue;
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name.endsWith(".js") && /\.holdTakeProfit(?:Mode|Pct|ConfirmSec)\s*=(?!=)|\["holdTakeProfit(?:Mode|Pct|ConfirmSec)"\]\s*=(?!=)/.test(fs.readFileSync(p, "utf8"))) hits.push(path.relative(WT, p));
      }
    };
    walk(WT);
    assert.deepEqual(hits, [], "no module assigns the keys");
  });
});

// ── (6) whole base tree vs this tree ────────────────────────────────────────────────────────────
const DRIVER = fileURLToPath(new URL("./hold-take-profit-driver.js", import.meta.url));
const BASE_COMMIT = "dca8831"; // the parent: no take profit on HOLD
const tmpDirs = [];
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });
const gitAt = (args) => execFileSync("git", ["-C", WT, ...args], { stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1 << 28 });
function hasGit() { try { execFileSync("git", ["--version"], { stdio: "ignore" }); return true; } catch (e) { return e?.code !== "ENOENT"; } }
function treeAt(commit) {
  assert.doesNotThrow(() => gitAt(["cat-file", "-e", `${commit}^{commit}`]), `commit ${commit} is missing`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `htptree-${commit}-`));
  tmpDirs.push(dir);
  execFileSync("tar", ["-x", "-C", dir], { input: gitAt(["archive", "--format=tar", commit]) });
  fs.symlinkSync(fs.realpathSync(path.join(WT, "node_modules")), path.join(dir, "node_modules"));
  return dir;
}
const SEEDS = Array.from({ length: 80 }, (_, i) => i + 1);
function runDriver(root, mode) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "htpdrv-"));
  tmpDirs.push(dir);
  const cfgPath = path.join(dir, "cfg.json");
  const out = path.join(dir, "out.json");
  fs.writeFileSync(cfgPath, JSON.stringify({ root, out, mode, seeds: SEEDS, steps: 220 }));
  execFileSync(process.execPath, [DRIVER, cfgPath], { env: { ...process.env, MERIDIAN_DATA_DIR: path.join(dir, "data") }, stdio: ["ignore", "ignore", "pipe"], maxBuffer: 1 << 28 });
  return JSON.parse(fs.readFileSync(out, "utf8"));
}
let _base = null;
const baseRun = () => (_base ??= runDriver(treeAt(BASE_COMMIT), null));
// Telegram wording was shortened after the base commit (plan 18, 2026-12-08 — text only). Compare
// every message in full after dropping the removed "Switch: <key>" footers; the reworded stop-level
// alert is compared by its title and every number on its first body line (PnL, level, minutes).
const STOP_TITLE = "🧊 <b>Held position at the stop level</b>";
const normMsg = (m) => {
  let t = String(m ?? "").replace(/\n<i>Switch[^<]*<\/i>$/, "").replace(/ Switch: holdDownsideAlertEnabled\.<\/i>$/, "</i>");
  if (t.startsWith(STOP_TITLE)) {
    const body = t.split("\n")[1] ?? "";
    t = `${STOP_TITLE} ${(body.match(/-?\d+(?:\.\d+)?/g) || []).join(" ")}`;
  }
  return t;
};
const normTg = (run) => run.map((seed) => ({ ...seed, steps: seed.steps.map((x) => (Array.isArray(x.telegram) ? { ...x, telegram: x.telegram.map(normMsg) } : x)) }));
const noTp = (o) => { if (o == null) return o; const c = JSON.parse(JSON.stringify(o)); delete c.hold_take_profit; return c; };

describe("(6) base tree vs this tree", () => {
  test("mode off (key absent): every hold-branch output, log, Telegram, position state and record identical", (t) => {
    if (!hasGit()) { t.skip("no git"); return; }
    const base = normTg(baseRun());
    const cur = normTg(runDriver(WT, null));
    const off = normTg(runDriver(WT, "off"));
    let steps = 0, held = 0, hi = 0, fake = 0, exits = 0, logs = 0, capital = 0, rerange = 0, handsOff = 0, holds = 0;
    for (let s = 0; s < base.length; s++) {
      assert.deepStrictEqual(cur[s], base[s], `seed ${base[s].seed}: absent`);
      assert.deepStrictEqual(off[s], base[s], `seed ${base[s].seed}: off`);
      for (const x of base[s].steps) {
        if (x.end) continue;
        steps++; if (x.held) held++; if (x.held && x.row.pnl_pct >= 45) hi++; if (x.held && x.fake) fake++; if (x.exit) exits++; logs += x.logs.length;
        if (x.event === "capital") capital++; if (x.event === "rerange") rerange++; if (x.event === "hands_off") handsOff++; if (x.event === "hold" || x.event === "unhold") holds++;
      }
    }
    t.diagnostic(JSON.stringify({ steps, held, hi, fake, exits, logs, capital, rerange, handsOff, holds }));
    assert.ok(steps >= 12_000 && held >= 6_000 && hi >= 2_000 && fake >= 400 && capital >= 80 && rerange >= 80 && handsOff >= 30 && holds >= 100, "coverage");
  });

  test("shadow: the same exits as the base; state / logs differ only by the rule's own field and lines. enforce: never fires on a fake reading", (t) => {
    if (!hasGit()) { t.skip("no git"); return; }
    const base = baseRun();
    const sh = runDriver(WT, "shadow");
    const en = runDriver(WT, "enforce");
    let would = 0, fires = 0, fakeHi = 0;
    for (let s = 0; s < base.length; s++) {
      assert.equal(sh[s].steps.length, base[s].steps.length);
      for (let i = 0; i < base[s].steps.length; i++) {
        const b = base[s].steps[i], c = sh[s].steps[i];
        if (b.end) { assert.deepStrictEqual(noTp(c.record), noTp(b.record)); continue; }
        assert.deepStrictEqual(c.exit, b.exit, `seed ${b.seed} step ${i} exit`);
        assert.deepStrictEqual(noTp(c.post), noTp(b.post), `state ${s}/${i}`);
        assert.deepStrictEqual(c.logs.filter((l) => !l.includes("HOLD_TAKE_PROFIT")), b.logs, `logs ${s}/${i}`);
        assert.deepStrictEqual(c.telegram.map(normMsg), b.telegram.map(normMsg));
        assert.deepStrictEqual(noTp(c.record), noTp(b.record));
        would += c.logs.filter((l) => l.includes("[HOLD_TAKE_PROFIT_SHADOW] would-close")).length;
      }
      for (const x of en[s].steps) {
        if (x.end) continue;
        if (x.held && x.fake && x.row.pnl_pct >= 45) fakeHi++;
        if (x.exit?.action === "HOLD_TAKE_PROFIT") {
          fires++;
          assert.equal(x.fake, false, `seed ${en[s].seed} step ${x.i}: fired on a fake reading`);
          assert.equal(x.record.hold_take_profit.fired_at != null, true);
          assert.equal(x.record.exit_family ?? exitFamilyFromReason(x.record.close_reason), "take_profit");
        }
      }
    }
    t.diagnostic(JSON.stringify({ would, fires, fakeHi }));
    // The driver's synthetic climbs add 1–4 pp per tick for 1–3 bins, often more than the bin move
    // explains at bin steps 20 / 80 — the anchor rule (+2 pp) rejects those, so fires are rarer than
    // the climbs; what matters here is that none lands on a fake reading.
    assert.ok(would >= 5 && fires >= 5 && fakeHi >= 300, JSON.stringify({ would, fires, fakeHi }));
  });
});
