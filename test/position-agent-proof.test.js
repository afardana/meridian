// When may the position agent close or claim by itself: reading-proof.js alone, then on the real wiring
// (test/agent-harness.js) with a model that always wants to close.
import { h, I, S, config, open, ticks, tick, advance, flush, reset, closes, mode, settle } from "./agent-harness.js";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createReadingProof, judgedPnl, unexplainedPp } from "../reading-proof.js";
import { createTxUnindexedGuard } from "../tx-unindexed.js";
import { candleCache, createAgentCandles, createCandleCache } from "../candle-cache.js";

const MIN = 60_000;
const wantsClose = (o, d) => (d.question === "scheduled_look" ? { action: d.you_may.actions.includes("close") ? "close" : "hold", reason: "x" } : { action: "let_rule_act", reason: "x" });
beforeEach(() => reset());

function unit() {
  let t = 1_800_000_000_000, tx = null;
  const proof = createReadingProof({ now: () => t, txActivityAt: () => tx });
  const row = { amount_sol: 1, bin_range: { min: -69, max: 0 }, bin_step: 100 };
  const p = (pnl, bin = 0, over = {}) => ({ position: "P", pnl_pct: pnl, pnl_pct_reported: pnl, active_bin: bin, bin_step: 100, pnl_basis: "sol", ...over });
  const see = (x) => { proof.note(x, row); return proof.check(x, row); };
  const run = (min, x) => { let r; for (let i = 0; i <= min * 2; i++) { r = see(x); t += 30_000; } return r; };
  return { proof, row, p, see, run, pass: (ms) => { t += ms; }, tx: () => { tx = t; }, now: () => t };
}

test("proof: settled after 15 min; every kind of change starts it again", () => {
  const u = unit();
  assert.equal(u.run(14, u.p(-2)).why, "settling");
  assert.equal(u.run(2, u.p(-2)).ok, true);
  const changes = {
    hold: () => { u.row.hold_mode = true; }, capital: () => { u.row.amount_sol = 2; }, range: () => { u.row.bin_range = { min: -70, max: -1 }; },
    straddle: () => { u.row.straddle_count = 1; }, "re-deposit": () => { u.row.redeposit_count = 1; }, basis: () => { u.row.pct_basis_switch = { at: "x" }; },
    transaction: () => u.tx(), gap: () => u.pass(11 * MIN),
    "a flow": () => { u.row.pending_flow = {}; assert.equal(u.see(u.p(-2)).why, "flow_pending"); delete u.row.pending_flow; },
    "a divergent valuation": () => u.see(u.p(-2, 0, { pnl_management_ready: false, pnl_quality: "extreme_divergence" })),
  };
  for (const [name, change] of Object.entries(changes)) {
    change(); u.pass(1000);
    assert.equal(u.see(u.p(-2)).why, "settling", name);
    assert.equal(u.run(16, u.p(-2)).ok, true, name);
  }
  u.see(u.p(-2, 0, { pnl_management_ready: false, pnl_quality: "missing_price" })); // no change of the account
  assert.equal(u.see(u.p(-2)).ok, true);
});

test("proof: a move the bins do not explain, at once or in small steps; one they explain passes", () => {
  for (const to of [-12, 35, -40]) {
    const u = unit(); u.run(16, u.p(-2));
    const r = u.see(u.p(to));
    assert.deepEqual([r.ok, r.explained], [false, false], `${to}`);
  }
  const u = unit(); u.run(16, u.p(-2));
  let r;
  for (let i = 1; i <= 6; i++) { u.pass(MIN); r = u.see(u.p(-2 - i * 1.5)); }
  assert.equal(r.why, "unexplained_move", "nine points in six small steps");
  const v = unit(); v.run(16, v.p(-2));
  for (let i = 1; i <= 20; i++) { v.pass(15_000); r = v.see(v.p(-2 - i * 0.8, -i)); }
  assert.deepEqual([r.ok, r.explained, r.pnl], [true, true, -18]);
  assert.ok(unexplainedPp({ pnl: 0, bin: 0 }, { pnl: 9, bin: 10 }, 100) < 0);
  assert.equal(unexplainedPp({ pnl: 0, bin: null }, { pnl: 9, bin: 10 }, 100), null);
});

test("proof: Meteora's own figure must be there and agree", () => {
  const u = unit(); u.run(16, u.p(-2));
  assert.equal(u.see(u.p(-2, 0, { pnl_pct_reported: null })).why, "meteora_unavailable");
  assert.equal(u.see(u.p(-2, 0, { pnl_pct_reported: 3.1 })).why, "meteora_disagrees");
  assert.equal(u.see(u.p(-2, 0, { pnl_pct_reported: 2.9 })).ok, true);
  assert.equal(u.see(u.p(-2, 0, { pnl_pct_suspicious: true })).why, "not_ready");
  assert.equal(u.see(u.p(-2, null)).why, "no_bin_step");
});

test("after a partial withdrawal: the better figure for a loss, the worse for a gain, none when it can not be computed", () => {
  // 2 of 3 SOL withdrawn: −9 % / +30 % on what was paid read −27 % / +90 % on the 1 SOL that is left.
  const row = { amount_sol: 1, avg_cost_basis: { basis_sol: 3 * 0.73 / 2.73, at: "x" } }, up = { amount_sol: 1, avg_cost_basis: { basis_sol: 3 * 1.9 / 3.9, at: "x" } };
  const loss = judgedPnl({ pnl_pct: -27, pnl_sol_rule: -0.27 }, row), gain = judgedPnl({ pnl_pct: 90, pnl_sol_rule: 0.9 }, up);
  assert.deepEqual([loss.ok, loss.pnl, loss.plain], [true, -9, -27]);
  assert.deepEqual([gain.ok, gain.pnl, gain.plain], [true, 30, 90]);
  assert.equal(judgedPnl({ pnl_pct: -27, pnl_sol_rule: null }, row).ok, false);
  assert.deepEqual(judgedPnl({ pnl_pct: -5 }, { amount_sol: 1 }), { ok: true, pnl: -5, plain: -5, cost_basis: null });
});

test("the tx-unindexed guard's activity: seen, settling, and remembered afterwards, the bot's own included", () => {
  const g = createTxUnindexedGuard();
  const T = 1_000_000, stamp = (n) => ({ updatedAt: n, claimedX: "0", claimedY: String(n), shares: "1:a", lower: 0, upper: 1 });
  g.observe("P", { stamp: stamp(1), now: T });
  g.seedTotals("P", { deposits: 1, withdrawals: 0, fees: 0 });
  assert.equal(g.activityAt("P", T), null);
  g.noteOwnTx("P", T + 1);
  g.observe("P", { stamp: stamp(2), now: T + 5_000 });
  assert.equal(g.status("P").explained, true);
  assert.equal(g.activityAt("P", T + 9_000), T + 9_000, "while it settles");
  for (let i = 1; i <= 5; i++) g.noteFetch("P", { deposits: 1, withdrawals: 0, fees: 0.1 }, T + 5_000 + i * 20_000);
  assert.equal(g.status("P"), null);
  assert.ok(g.activityAt("P", T + 10 * MIN) < T + 3 * MIN);
});

test("a wrong PnL at an unchanged bin: no close, held or not, up or down, also after a settled quarter of an hour", async () => {
  for (const [held, to] of [[true, -40], [true, 35], [true, -12], [false, -15], [false, -40]]) {
    reset(); await mode("on");
    const w = open({ pnl: -2, held });
    await settle();
    h.answer = wantsClose;
    w.pnl = to; // the bin stays
    await ticks(120); // ten minutes
    assert.equal(closes().length, 0, `held ${held}, ${to}`);
    if (!held && to === -40) { assert.equal(h.asks.length, 0, "the valuation guard calls it suspect: not even asked"); continue; }
    assert.ok(h.asks.length > 0, `held ${held}, ${to}`);
    const last = h.asks.filter((a) => a.data.question === "scheduled_look").at(-1).data;
    assert.equal(last.reading_proof, "settling");
    assert.equal(last.pnl_move_explained_by_price, false);
  }
});

test("a partial withdrawal on a held position (3 → 1 SOL, −9 % → −27 %): the loss shown is the one on what was paid", async () => {
  await mode("on");
  const w = open({ pnl: -9, held: true, capital: 3 });
  await settle();
  w.net = 1; w.pnl = -27;
  h.answer = (o, d) => ({ action: d.money?.pnl_pct < -20 && d.you_may.actions.includes("close") ? "close" : "hold", reason: "deep loss" });
  await ticks(400); // well past the quarter of an hour
  assert.equal(closes().length, 0);
  const proven = h.asks.map((a) => a.data).filter((d) => d.reading_proof === "ok");
  assert.ok(proven.length > 0);
  for (const d of proven) { assert.ok(d.money.pnl_pct > -12, `${d.money.pnl_pct}`); assert.ok(d.money.pnl_pct_on_remaining_capital < -26); }
});

test("a real loss the price explains, on a held position: closed after two looks", async () => {
  await mode("on");
  const w = open({ pnl: -2, held: true });
  await settle();
  h.answer = (o, d) => ({ action: d.money?.pnl_pct < -12 && d.you_may.actions.includes("close") ? "close" : "hold", reason: "sellers" });
  for (let i = 0; i < 12; i++) { w.pnl -= 1; w.bin -= 1; await ticks(1); }
  for (let i = 0; i < 80 && !w.row().closed; i++) await ticks(1);
  assert.equal(w.row().closed, true);
  assert.equal(closes()[0].args.hold_override, "position_agent");
  assert.ok(h.asks.filter((a) => a.data.reading_proof === "ok").length >= 2);
});

test("the last read before the close is judged as well", async () => {
  for (const spoil of [(w) => { w.reported = null; }, (w) => { w.pnl = -3.9; w.reported = 9; }, () => { throw new Error("no"); }]) {
    reset(); await mode("on");
    const w = open({ pnl: -2, held: true });
    await settle();
    const seq = S.ensureAgentSeq(w.position);
    const ask = (id, at) => I._closeRunnerForTest.submit({ decision_id: id, position: w.position, agent_seq: seq, action: "close", episode: null, reason: "r", asked_at: at, answered_at: Date.now(), pnl_shown_pct: w.pnl, lane: "standard" });
    assert.equal((await ask("a", Date.now())).why, "second_look_required");
    await ticks(10);
    let good = false;
    try { spoil(w); } catch { good = true; } // the control: nothing spoiled
    const p = ask("b", Date.now());
    await advance(2_000);
    const r = await p;
    assert.equal(r.executed, good, r.why);
    if (!good) assert.match(r.why, /fresh reading is not proven \(meteora_/);
  }
});

test("claims: worth it, proven, no rule closing; no flag is held, a stop elsewhere closes meanwhile", async () => {
  await mode("on");
  const w = open({ pnl: 3 }), v = open({ pnl: -10 });
  config.management.solMode = false; config.management.minClaimAmount = 5;
  await settle();
  const claim = (id) => I._closeRunnerForTest.submit({ decision_id: id, position: w.position, agent_seq: S.ensureAgentSeq(w.position), action: "claim", episode: null, reason: "r", asked_at: Date.now(), answered_at: Date.now(), pnl_shown_pct: w.pnl, lane: "standard" });
  w.fees = 4.9; await ticks(1);
  assert.match((await claim("a")).why, /claim minimum/);
  w.fees = 6; await ticks(1);
  S.updateAgentFields(w.position, () => ({ agent_window: { episode: "x", class: "soft", until: new Date(Date.now() + 60_000).toISOString(), boot_id: "b", exit: {} } }));
  assert.match((await claim("b")).why, /about to close/);
  S.updateAgentFields(w.position, () => ({ agent_window: undefined }));
  w.reported = null; await ticks(1);
  assert.match((await claim("c")).why, /not proven \(meteora_unavailable\)/);
  delete w.reported; await ticks(1);
  I.__set({ screening: true });
  assert.match((await claim("d")).why, /screening/);
  I.__set({ screening: false });
  h.claimMs = 60_000;
  const p = claim("e");
  await flush();
  assert.deepEqual(I.__flags(), { management: false, poll: false, tick: false });
  h.answer = () => ({ action: "let_rule_act", reason: "x" });
  v.pnl = -22.6;
  await ticks(3);
  assert.equal(v.row().closed, true, "another position's stop, while the claim is being sent");
  await advance(60_000, 1000);
  assert.equal((await p).executed, true);
  assert.match((await claim("f")).why, /less than an hour/);
  config.management.solMode = true;
});

test("candles: the agent reads what anybody fetched, asks at most six times a minute and not after a refusal", async () => {
  let t = 1_800_000_000_000, fail = false, n = 0;
  const cache = createCandleCache({ now: () => t });
  const list = (k) => Array.from({ length: k }, (_, i) => ({ timestamp: i, close: i }));
  const read = createAgentCandles({ cache, now: () => t, fetchCandles: async (pool, { timeframe, limit }) => { n++; if (fail) { cache.failed(); return []; } cache.note(pool, timeframe, limit, list(limit)); return list(limit); } });
  await Promise.all([read("P", { timeframe: "5m", limit: 12 }), read("P", { timeframe: "5m", limit: 12 })]);
  assert.equal(n, 1);
  t += 9 * MIN;
  assert.equal((await read("P", { timeframe: "5m", limit: 12 })).length, 12);
  assert.equal((await read("P", { timeframe: "5m", limit: 3 })).at(-1).timestamp, 11, "the newest three");
  assert.equal(n, 1);
  t += 2 * MIN;
  for (let i = 0; i < 20; i++) await read(`Q${i}`, { timeframe: "5m", limit: 12 });
  assert.equal(n, 7);
  t += MIN; fail = true;
  assert.equal(await read("R", { timeframe: "1h", limit: 24 }), null);
  fail = false;
  assert.equal(await read("S", { timeframe: "1h", limit: 24 }), null);
  assert.equal(n, 8, "nothing asked for two minutes after a refusal");

  // The trend gate's own fetch goes through the same place, and is never answered from it.
  const trend = await import("../tools/rebalance-trend.js");
  const real = globalThis.fetch; let calls = 0;
  globalThis.fetch = async () => { calls++; return { ok: true, status: 200, json: async () => ({ data: { attributes: { ohlcv_list: [[2, 1, 1, 1, 2, 5], [1, 1, 1, 1, 1, 5]] } } }) }; };
  try {
    await trend.fetchPoolCandles("GatePool", { timeframe: "5m", limit: 2 });
    (await import("../candle-gate.js")).candleGate._reset(); // no waiting for the queue's gap here
    await trend.fetchPoolCandles("GatePool", { timeframe: "5m", limit: 2 });
    assert.equal(calls, 2);
    assert.equal(candleCache.get("GatePool", "5m", 2).length, 2);
  } finally { globalThis.fetch = real; }
});
