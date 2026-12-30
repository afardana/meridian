// Stop confirmed on the next reading, log only (stop-confirm-shadow.js, 2026-12-30).
process.env.PERSIST_BACKEND = "json";
process.env.DRY_RUN = "true";
process.env.OPENAI_API_KEY = "mock-key";
import { test, after, mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const T0 = Date.parse("2026-12-20T00:00:00Z");
mock.timers.enable({ apis: ["Date"], now: T0 });
const S = await import("../state.js");
const C = await import("../stop-confirm-shadow.js");
const { _assessValuationForTest: assess } = await import("../index.js");
const { config } = await import("../config.js");
const { buildPerfRecord } = await import("../perf-record.js");
const { jsonForModel, MARKET_PNL_FIELDS } = await import("../market-pnl.js");
const { baseFeePctOf, notePoolBaseFee, poolBaseFeePct } = await import("../pool-base-fee.js");
const D = await import("./position-step-diff.js");
after(() => { D.cleanup(); setTimeout(() => process.exit(), 200).unref(); });

Object.assign(config.management, { stopLossPct: -22.5, trailingTakeProfit: false, youngStopEnabled: false, firstEntryProbationMode: "off", graceBackstopStopMode: "off", twapGuardEnabled: false, adoptedProfitGraceMinutes: 60, profitGraceStopLossMode: "paused", takeProfitPct: 45, stopConfirmShadowMode: "shadow", outOfRangeWaitMinutesBelow: 0, outOfRangeWaitMinutesAbove: 0 });

let n = 0;
const open = (extra = {}) => {
  const a = `TEST_STOP_CONFIRM_${n++}`;
  S.trackPosition({ position: a, pool: "POOL_SC", pool_name: "SC-SOL", amount_sol: 2, initial_value_usd: 2, strategy: "spot", bin_range: { min: -700, max: -400 }, active_bin: -500, bin_step: 100, ...extra });
  return a;
};
const pos = (a) => S.getTrackedPosition(a);
const shadow = (a) => pos(a).stop_confirm_shadow;
const at = (sec) => mock.timers.setTime(T0 + sec * 1000);
// The poller's order for one reading, as position-step.js runs it.
function tick(a, sec, pnl, bin, { market = pnl - 2, ready = true, fee = 3 } = {}) {
  at(sec);
  const p = { position: a, pair: "SC-SOL", pool: "POOL_SC", pnl_pct: pnl, in_range: true, active_bin: bin, lower_bin: -700, upper_bin: -400, bin_step: 100, pnl_basis: "sol", pnl_management_ready: ready, total_value_usd: 100 + pnl, pnl_market_pct: market };
  const obs = (o) => ({ source: "poller", ready, trusted: true, pnl, bin, binStep: 100, market, confirmTicks: 2, baseFeePct: fee, exit: null, registration: null, ...o });
  if (!ready) { S.registerExitSignal(a, null, 2); S.noteStopConfirmReading(a, p, obs({ fresh: false }), config.management); return null; }
  const v = assess(p);
  if (v.fresh && !v.suspect) S.confirmPeak(a, pnl, 2);
  const exit = S.updatePnlAndCheckExits(a, p, config.management);
  const registration = S.registerExitSignal(a, exit?.action ?? null, exit?.confirm_ticks ?? 2, null, { fresh: v.fresh });
  S.noteStopConfirmReading(a, p, obs({ fresh: v.fresh, trusted: !v.suspect && !p.pnl_pct_suspicious, exit: exit && { family: exit.family, latched: false }, registration }), config.management);
  return registration.fire ? exit.family : null;
}
const record = (a, reason, pnl) => buildPerfRecord({ source: "closed_api", tracked: pos(a), close: { position: a, pool: "POOL_SC", pool_name: "SC-SOL", minutes_held: 10, minutes_oor: 0, close_reason: reason, pnl_pct: pnl } });

test("a stop as in 2027-SOL: unchanged next reading confirms A at once, B a little earlier, the live rule 15 s later and lower", () => {
  const a = open();
  tick(a, 0, -15, -515);
  tick(a, 5, -21.2, -523); // under B's level (-21)
  assert.equal(shadow(a), undefined, "nothing written before something happens");
  tick(a, 10, -23.95, -527, { market: -27 });
  assert.equal(shadow(a).b_first.pnl_pct, -23.95, "B: second changed valuation under -21");
  assert.ok(shadow(a).open);
  tick(a, 15, -23.95, -527);
  assert.equal(shadow(a).open.a.confirmed, true);
  tick(a, 20, -23.95, -527);
  assert.equal(tick(a, 25, -28.5, -534, { market: -33 }), "stop_loss");
  const s = shadow(a), ep = s.recent[0];
  assert.equal(s.open, null);
  assert.deepEqual(s.counts, { confirmed: 1, recovered: 0, other_rule: 0, other: 0, a_confirmed: 1 });
  assert.equal(s.base_fee_pct, 3);
  assert.deepEqual(s.a_first, { at: "2026-12-20T00:00:15.000Z", pnl_pct: -23.95, level_pct: -22.5, family: "stop_loss", capital_sol: 2 });
  assert.equal(s.b_first.level_pct, -21);
  assert.deepEqual(ep.first, { at: "2026-12-20T00:00:10.000Z", pnl_pct: -23.95, active_bin: -527, trusted: true, explained: true, pnl_market_pct: -27 });
  assert.deepEqual(ep.above, { pnl_pct: -21.2, bin: -523 });
  assert.deepEqual(ep.live, { outcome: "confirmed", at: "2026-12-20T00:00:25.000Z", pnl_pct: -28.5, family: "stop_loss", after_s: 15, pnl_market_pct: -33, source: "poller" });
  const r = record(a, "Stop loss: x", -29);
  assert.deepEqual(r.stop_confirm_shadow, s);
  assert.equal(r.pnl_pct, undefined, "the booked result stays the record's own");
});

test("a false reading at an unchanged bin: A does not confirm, the episode ends as recovered and is followed for 60 min", () => {
  const a = open();
  tick(a, 0, -10, -510);
  tick(a, 5, -23, -510); // 13 pp with the bin unchanged: under the 15 pp jump guard, so the live rule registers it
  tick(a, 10, -23, -510);
  const open1 = shadow(a).open;
  assert.equal(open1.first.explained, false);
  assert.equal(open1.a.confirmed, false);
  assert.match(open1.a.why, /explains at most/);
  tick(a, 15, -10.5, -510);
  let ep = shadow(a).recent[0];
  assert.equal(ep.live.outcome, "recovered");
  assert.equal(shadow(a).a_first, null);
  tick(a, 300, -14, -514);
  tick(a, 620, -12, -512);
  tick(a, 15 + 37 * 60, -9, -509); // the 30-min mark is 7 min late: stays empty
  tick(a, 15 + 61 * 60, -5, -505);
  ep = shadow(a).recent[0];
  assert.deepEqual([ep.after.m10, ep.after.m30, ep.after.m60, ep.after.next], [-12, null, -5, 3]);
  assert.equal(ep.low_pnl_pct, -23);
});

test("a real dip that recovers: A would have closed it (false alarm), the live rule did not", () => {
  const a = open();
  tick(a, 0, -20.5, -520);
  tick(a, 5, -22.8, -524);
  tick(a, 10, -22.8, -524);
  tick(a, 15, -21.5, -522);
  const s = shadow(a);
  assert.equal(s.a_first.pnl_pct, -22.8);
  assert.equal(s.recent[0].live.outcome, "recovered");
  assert.equal(s.recent[0].live.pnl_pct, -21.5);
  assert.equal(s.b_first.pnl_pct, -21.5, "B counts -22.8 and -21.5, both under -21");
});

test("a dip that reaches only B's level leaves b_first and no episode", () => {
  const a = open();
  tick(a, 0, -18, -515); tick(a, 5, -21.3, -520); tick(a, 10, -21.6, -521); tick(a, 15, -10, -505);
  const s = shadow(a);
  assert.equal(s.episodes, 0);
  assert.equal(s.b_first.pnl_pct, -21.6);
});

test("a restart keeps the open episode; the next reading decides A against the stored reference", () => {
  const a = open();
  tick(a, 0, -20, -520);
  tick(a, 5, -23, -524);
  C._resetStopConfirmMemory();
  pos(a).stop_confirm_shadow = JSON.parse(JSON.stringify(shadow(a)));
  tick(a, 40, -23.2, -524);
  const s = shadow(a);
  assert.equal(s.recent[0].restarts, 1);
  assert.equal(s.a_first.pnl_pct, -23.2);
  assert.equal(s.recent[0].live.outcome, "confirmed", "the live streak is on the row and survived too");
  // first reading after a restart already under the level: no reference, A does not confirm
  const b = open();
  tick(b, 100, -24, -526); tick(b, 105, -24, -526);
  assert.equal(shadow(b).open.a.why, "no reading above the level to compare with");
  // a long gap ends it
  tick(b, 105 + 20 * 60, -24, -526);
  assert.match(shadow(b).recent[0].live.why, /no trusted reading for 20 min/);
});

test("another rule or a hand closes the position, HOLD, a capital change, mode off, a not-ready reading", () => {
  const dip = (t) => { const a = open(); tick(a, t, -20, -520); tick(a, t + 5, -23, -524); return a; };
  const a = dip(0);
  const r = record(a, "OOR (below) for 60m", -25);
  assert.equal(r.stop_confirm_shadow.recent[0].live.outcome, "other_rule");
  assert.equal(r.stop_confirm_shadow.recent[0].live.family, "oor_below");
  assert.ok(shadow(a).open, "the record works on a copy");
  S.noteStopConfirmClosed(a);
  assert.ok(shadow(a).open, "not closed: kept");
  S.recordClose(a, "manual close");
  S.noteStopConfirmClosed(a);
  assert.equal(shadow(a).recent[0].live.outcome, "other_rule");

  const h = dip(100);
  S.setPositionHold(h, true, "test");
  assert.equal(shadow(h).recent[0].live.why, "HOLD set");
  tick(h, 110, -24, -526);
  assert.equal(shadow(h).episodes, 1, "nothing on HOLD");

  const c = dip(200);
  pos(c).capital_rebase_pending = { from_sol: 2, to_sol: 1 };
  S.noteStopConfirmReading(c, {}, { source: "poller", ready: true, trusted: true, fresh: true, pnl: -40, bin: -524, binStep: 100, confirmTicks: 2 }, config.management);
  assert.equal(shadow(c).recent[0].live.why, "capital change");

  const o = dip(300);
  S.noteStopConfirmReading(o, {}, { source: "poller" }, { ...config.management, stopConfirmShadowMode: "off" });
  assert.equal(shadow(o).recent[0].live.why, "mode off");

  const u = dip(400);
  tick(u, 410, -23, -524, { ready: false });
  assert.equal(shadow(u).open.a.why, "reading not trusted");
});

test("a paused grace starts nothing; the management cycle closes on one reading", () => {
  const a = open({ adopted: true });
  pos(a).adopted_at = new Date(T0 + 1000_000).toISOString();
  tick(a, 1000, -10, -510); tick(a, 1005, -30, -532); tick(a, 1010, -31, -533);
  assert.equal(shadow(a), undefined);
  const m = open();
  S.noteStopConfirmReading(m, {}, { source: "management", ready: true, trusted: true, fresh: true, pnl: -25, bin: -530, binStep: 100, market: null, confirmTicks: 2, exit: { family: "stop_loss" } }, config.management);
  assert.equal(shadow(m).recent[0].live.source, "management");
  assert.equal(shadow(m).a_first, null);
});

test("bounded to 6 episodes; an error or a corrupt stored value reaches nobody; the market figure never reaches a model", () => {
  const a = open();
  for (let i = 0; i < 9; i++) { tick(a, i * 20, -20, -520); tick(a, i * 20 + 5, -23, -524); tick(a, i * 20 + 10, -20.5, -520); }
  assert.equal(shadow(a).episodes, 9);
  assert.equal(shadow(a).recent.length, 6);
  assert.ok(JSON.stringify(shadow(a)).includes("pnl_market_pct"));
  assert.ok(!MARKET_PNL_FIELDS.some((k) => jsonForModel(record(a, "x", 1)).includes(`"${k}"`)));
  pos(a).stop_confirm_shadow = { open: 7, recent: "x" };
  assert.doesNotThrow(() => tick(a, 500, -23, -524));
  assert.doesNotThrow(() => record(a, "x", 1));
  assert.equal("stop_confirm_shadow" in record(open(), "x", 1), false, "key absent when nothing was captured");
});

test("the memory is capped; positions still being read stay in it", () => {
  C._resetStopConfirmMemory();
  const read = (id, pnl, bin) => C.advanceStopConfirmShadow(rows[id] ??= {}, id, { source: "poller", ready: true, trusted: true, fresh: true, pnl, bin, binStep: 100, levels: { stop_loss: -22.5 }, confirmTicks: 2, capitalSol: 1, ...(pnl < -22.5 ? { exit: { family: "stop_loss" }, registration: { count: 1 } } : {}) }, {}, T0);
  const rows = {};
  read("live", -20, -520);
  for (let i = 0; i < 2 * C.STOP_CONFIRM_MEM_MAX; i++) { read(`gone${i}`, -1, -500); if (i % 100 === 0) read("live", -20, -520); }
  assert.equal(C._stopConfirmMemorySize(), C.STOP_CONFIRM_MEM_MAX);
  read("live", -23, -524);
  assert.deepEqual(rows.live.stop_confirm_shadow.open.above, { pnl_pct: -20, bin: -520 }, "its reference was not evicted");
});

test("saves only when an episode starts, ends or is complete", () => {
  const a = open();
  const seen = [];
  const run = (t, pnl, bin, registration, exit = { family: "stop_loss" }) => seen.push(S.noteStopConfirmReading(a, {}, { source: "poller", ready: true, trusted: true, fresh: true, pnl, bin, binStep: 100, confirmTicks: 9, exit, registration }, config.management, T0 + t * 1000).changed);
  run(0, -10, -510, null, null); run(5, -23, -526, { count: 1 }); run(10, -23, -526, { count: 1, stale: true }); run(15, -24, -527, { count: 2 }); run(20, -20, -522, null, null); run(25, -20, -522, null, null); run(20 + 3601, -20, -522, null, null);
  assert.deepEqual(seen, [false, true, false, false, true, false, true]);
});

test("the pool's base fee tier from the decoded pool account", () => {
  assert.equal(baseFeePctOf({ binStep: 100, parameters: { baseFactor: 10000, baseFeePowerFactor: 0 } }), 1);
  assert.equal(baseFeePctOf({ binStep: 100, parameters: { baseFactor: 5000, baseFeePowerFactor: 1 } }), 5);
  assert.equal(baseFeePctOf({}), null);
  notePoolBaseFee("P1", null);
  assert.equal(poolBaseFeePct("P1"), null);
});

test("no role prompt names the key", async () => {
  const { buildSystemPrompt } = await import("../prompt.js");
  for (const role of ["SCREENER", "MANAGER", "GENERAL"]) assert.ok(!buildSystemPrompt(role, { sol: 1 }, { positions: [] }).includes("stopConfirm"), role);
});

test("no rule reads the field, and both loops feed it after the live path", () => {
  const root = new URL("..", import.meta.url).pathname;
  const files = [...fs.readdirSync(root), ...fs.readdirSync(path.join(root, "tools")).map((f) => `tools/${f}`)].filter((f) => f.endsWith(".js"));
  for (const f of files) if (f !== "stop-confirm-shadow.js") assert.ok(!/\bstop_confirm_shadow\b/.test(fs.readFileSync(path.join(root, f), "utf8").replace(/^\s*(\/\/|\*|\/\*).*$/gm, "").replace(/log\("stop_confirm_shadow"/g, "").replace(/\/\/.*$/gm, "")), f);
  const idx = fs.readFileSync(path.join(root, "index.js"), "utf8");
  assert.equal(idx.match(/trailRereadAfter: afterLivePath/g).length, 2);
});

// Whole-tree differential: the real poller and management loops over random books, with a restart in the middle.
test("same ticks, mode off and shadow: identical exits, tool calls, messages, rows and records apart from the capture", async () => {
  const strip = (runs) => runs.map((r) => ({
    out: r.out.filter((o) => !(o[0] === "log" && o[1] === "stop_confirm_shadow")).map((o) => { if (o[0] === "row") delete o[1].stop_confirm_shadow; return o; }),
    records: r.records.map((x) => { delete x.stop_confirm_shadow; return x; }),
  }));
  const seen = {};
  let lines = 0, afirst = 0;
  for (const b of D.batches(24, 6)) {
    const [off, on] = await Promise.all(["off", "shadow"].map((m) => D.runTree(D.WT, b, { management: { stopConfirmShadowMode: m } })));
    assert.ok(!JSON.stringify(off).includes("stop_confirm_shadow"), "off: nothing is written or logged");
    for (const r of on) {
      lines += r.out.filter((o) => o[0] === "log" && o[1] === "stop_confirm_shadow").length;
      for (const rec of r.records) { if (rec.stop_confirm_shadow?.a_first) afirst++; for (const [k, v] of Object.entries(rec.stop_confirm_shadow?.counts ?? {})) seen[k] = (seen[k] || 0) + v; }
    }
    assert.equal(D.firstDifference(strip(off), strip(on)), null, `books ${b.join(",")}`);
  }
  assert.ok(lines > 10 && afirst > 5 && seen.confirmed > 5, JSON.stringify({ lines, afirst, seen }));
});
