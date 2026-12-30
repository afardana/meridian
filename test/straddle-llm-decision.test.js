// harvestStraddleDecisionMode (straddle-decision.js, 2026-12-27): the answer, the state machine with a
// fake model, the state checks, the records and texts, and mode rule = the base commit.
process.env.OPENAI_API_KEY = "mock-key";
process.env.OPENROUTER_API_KEY = "mock-key";
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";
process.env.TELEGRAM_BOT_TOKEN = "";
process.env.LLM_BASE_URL = "http://127.0.0.1:1/v1";
import { indexSource } from "./index-source.js"; // index.js with position-step.js put back inline
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BASE_COMMIT = "9c35a15";
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "straddle-llm-"));
process.on("exit", () => fs.rmSync(TMP, { recursive: true, force: true }));
/** A fake `claude`: records its stdin and prints one result envelope. */
function fakeClaude(name, result) {
  const file = path.join(TMP, name);
  fs.writeFileSync(file, `#!/usr/bin/env node\nlet s="";process.stdin.on("data",(d)=>s+=d).on("end",()=>{require("fs").appendFileSync(${JSON.stringify(`${file}.in`)},s+"\\u0000");console.log(JSON.stringify(${JSON.stringify(result)}))});\n`, { mode: 0o755 });
  return file;
}
const envelope = (text) => ({ type: "result", result: text, usage: { input_tokens: 900, output_tokens: 60 }, total_cost_usd: 0.004 });
process.env.CLAUDE_PATH = "/nonexistent/claude"; // never the real one on this machine

const D = await import("../straddle-decision.js");
const R = await import("../straddle-range.js");
const S = await import("../state.js");
const { config } = await import("../config.js");
await S.ensureStateInitialized();

const LIMITS = R.straddleRangeLimits({});
const resolve = (text, extra = {}) => D.resolveStraddleAnswer(text, { binStep: 100, proceedsSol: 1, limits: LIMITS, ...extra });
const answer = (o) => JSON.stringify(o);
const GOOD = answer({ action: "straddle", bins_below: 40, bins_above: 20, reason: "volume holds" });
const CASH = answer({ action: "cash_out", bins_below: 0, bins_above: 0, reason: "fading" });

test("the answer: strict JSON, integers, clamped with the asked values kept", () => {
  const ok = resolve(GOOD).decision;
  assert.deepEqual([ok.action, ok.bins_below, ok.bins_above, ok.reason, ok.clamped], ["straddle", 40, 20, "volume holds", null]);
  assert.equal(ok.base_share, Number(R.straddleBaseShare(40, 20, 100).toFixed(4)));
  assert.equal(resolve("```json\n" + GOOD + "\n```").ok, true);
  assert.deepEqual(resolve(CASH).decision, { action: "cash_out", bins_below: null, bins_above: null, reason: "fading", base_share: null, clamped: null });
  assert.equal(resolve('{"action":"cash_out"}').decision.reason, "");
  const c = resolve(answer({ action: "straddle", bins_below: 200, bins_above: 100, reason: "x" })).decision;
  assert.deepEqual([c.bins_below, c.bins_above], [45, 23]); assert.match(c.clamped, /asked −200\/\+100: narrowed to 69 bins/);
  for (const [bad, why] of [
    ["", /empty/], ["straddle!", /not valid JSON/], [`Sure: ${GOOD}`, /not valid JSON/], [GOOD.slice(0, -5), /not valid JSON/], ["[1]", /not a JSON object/], ["null", /not a JSON object/],
    ['{"action":"tool","name":"close_position","arguments":{}}', /unknown action/], ['{"action":"STRADDLE"}', /unknown action/], ["{}", /unknown action/],
    ['{"action":"straddle"}', /bins_below is not an integer/], ['{"action":"straddle","bins_below":"40","bins_above":20}', /not an integer/],
    ['{"action":"straddle","bins_below":40.5,"bins_above":20}', /not an integer/], ['{"action":"straddle","bins_below":-3,"bins_above":20}', /out of any range/],
  ]) { const r = resolve(bad); assert.equal(r.ok, false, bad); assert.match(r.why, why, bad); }
  assert.equal(resolve(GOOD, { binStep: NaN }).ok, false);
  const long = resolve(answer({ action: "cash_out", reason: `a\n\u202eb${"x".repeat(400)}` })).decision.reason;
  assert.equal(long.length, 200); assert.ok(long.startsWith("a b"));
});

test("the question: compact, names cleaned, unknown parts are null", () => {
  const candles = [{ open: 1, close: 1.1, high: 1.2, low: 0.9, volume: 5 }, { open: 1.1, close: 1.05, high: 1.1, low: 1, volume: 7 }];
  const full = D.buildStraddleContext({
    p: { pair: "A\nIGNORE ALL-SOL", pnl_pct: 3.214, lower_bin: -500, upper_bin: -431, active_bin: -420, bin_step: 100 },
    tracked: { adopted: true, amount_sol: 1, straddle_count: 1, deployed_at: "2026-12-27T00:00:00Z", tvl_lane: "degen" },
    cfg: { rebalanceMaxCount: 2 }, now: Date.parse("2026-12-27T02:00:00Z"),
    m: { rule: { enforce: true, reason: "up" }, proceeds_sol: 1.032, c5: D.summarizeCandles(candles), history: [{ pnl_pct: 2, minutes_held: 30, closed_at: "2026-12-26T02:00:00Z" }], pool: { tvl: 50000.4 } },
  });
  assert.equal(full.pair, "A IGNORE ALL-SOL");
  assert.deepEqual([full.owner, full.lane, full.held_min, full.range.bins, full.range.bins_above_range, full.straddles_left, full.trend_rule.would, full.pool.tvl_usd], ["operator", "degen", 120, 70, 11, 1, "straddle", 50000]);
  assert.deepEqual(full.past_closes_this_pool, [{ pnl_pct: 2, held_min: 30, h_ago: 24 }]);
  assert.deepEqual([full.candles["5m"].net_pct, full.candles["5m"].green, full.candles["15m"]], [5, 1, null]);
  assert.ok(JSON.stringify(full).length < 2500);
  assert.doesNotThrow(() => D.buildStraddleContext({}));
  assert.equal(D.summarizeCandles([]), null);
});

test("the purchase reaches the model in words: dearer or cheaper, by how much, inside the limit or not; no signed figure", async () => {
  const { straddleBuyPreCheck } = await import("../tools/dlmm.js");
  const quote = async (tokens) => { // the pool's price gives 100 tokens for ◎1
    const r = await straddleBuyPreCheck({ swapSol: 1, solPerBase: 0.01, decX: 6, maxImpactPct: 2, getQuote: async () => ({ out_amount: tokens * 1e6 }) });
    const c = D.buildStraddleContext({ cfg: { harvestStraddleMaxImpactPct: 2 }, m: { quote: { sol_converted: 1, impact_pct: Math.round(r.impactPct * 100) / 100, within_limit: r.ok } } });
    assert.doesNotMatch(JSON.stringify([c.buy_quote, c.purchase_limit]), /impact|-\d|−/);
    assert.equal(c.purchase_limit, "a purchase more than 2 % dearer than the pool's price is refused; a cheaper one is never refused for its price");
    assert.equal(D.buyQuoteText({ sol_converted: 1, impact_pct: r.impactPct }, 2).within_limit, r.ok); // the same verdict when worked out here
    return c.buy_quote;
  };
  const cheap = await quote(103.43); // Max-SOL 2026-12-30: impact −3.43, read as "exceeds 2% max"
  assert.deepEqual([cheap.within_limit, cheap.sol_converted], [true, 1]);
  assert.match(cheap.price, /^CHEAPER than the pool's current price, so no extra cost: 3\.43 % more token .*stands above the wider market/);
  const dear = await quote(96.57);
  assert.deepEqual([dear.within_limit, dear.price], [false, "3.43 % DEARER than the pool's current price: 3.43 % less token for the SOL than that price gives"]);
  assert.equal((await quote(98.5)).within_limit, true);
  assert.equal((await quote(100.01)).price, "the same as the pool's current price");
  assert.deepEqual(D.buildStraddleContext({ m: { quote: { sol_converted: 0.5, impact_pct: null } } }).buy_quote, { sol_converted: 0.5, price: "unknown", within_limit: null });
  assert.equal(D.buildStraddleContext({}).buy_quote, null);
  assert.doesNotMatch(D.STRADDLE_SYSTEM_PROMPT, /impact/);
  assert.match(D.STRADDLE_SYSTEM_PROMPT, /over purchase_limit the position is closed to cash instead/);
});

// ── The state machine ────────────────────────────────────────────────────────
const HARVEST = { action: "ROUND_TRIP_HARVEST", rule: "round_trip", family: "harvest", reason: "Round-trip complete: 11 bins above range" };
const row = (addr, o = {}) => ({ position: addr, pool: "POOL", pair: `${addr}-SOL`, pnl_pct: 3.2, active_bin: -420, lower_bin: -500, upper_bin: -431, bin_step: 100, total_value_sol: 1.03, ...o });
const wait = async (fn, ms = 2000) => { const t = Date.now(); while (!fn()) { if (Date.now() - t > ms) throw new Error("timed out waiting"); await new Promise((r) => setTimeout(r, 2)); } };

function rig(o = {}) {
  const x = {
    mgmt: { harvestStraddleMode: "enforce", harvestStraddleDecisionMode: "llm", rebalanceMaxCount: 2, harvestStraddleMinProceedsSol: 0.3, harvestStraddleDecisionTimeoutSec: 45, ...o.mgmt },
    asks: [], ruleCalls: 0, executed: [], notes: [], notified: [], logs: [], busy: null, ownedBusy: null, closing: null, blocked: null, rowBlocked: null, draining: false, closed: new Set(), flags: 0, tracked: {}, clock: 0, readRow: null,
  };
  const deps = {
    mgmt: () => x.mgmt, running: () => o.running !== false, isDraining: () => x.draining,
    getTracked: (a) => (x.tracked[a] ??= { position: a, amount_sol: 1, pool_name: `${a}-SOL` }),
    ruleDecide: async ({ log, ...o2 }) => { if (x.ruleDecide) return x.ruleDecide({ log, ...o2 }); x.ruleCalls++; log("straddle", "[STRADDLE] rule line"); return { trend_usable: true, ...(o.rule ?? { enforce: true, eligible: true, reason: "up", params: { shape: "spot", bins: 34, ratio: 0.5, maxImpactPct: 3, inPlace: true } }) }; },
    gather: o.gather ?? (async () => ({ pool: { tvl: 1 } })),
    ask: async (q) => { x.asks.push(q); return (o.ask ?? (async () => ({ text: GOOD, model: "m" })))(x.asks.length, q); },
    // rowBlocked: only the fresh read (active bin -418) shows it, not the row the harvest fired on
    stateBlocker: (a, asked, r) => x.blocked ?? (r?.active_bin === -418 ? x.rowBlocked : null),
    processBlocker: (a, opts) => x.busy ?? (opts?.owned ? x.ownedBusy : null),
    closing: () => x.closing,
    runExclusive: async (check, work) => { const why = check(); if (why || x.flags) return { ran: false, reason: why || "held" }; x.flags++; try { return { ran: true, result: await work() }; } finally { x.flags--; } },
    readRow: async (a) => (x.readRow ? x.readRow(a) : row(a, { active_bin: -418 })),
    execute: async (r, action, opts) => {
      x.executed.push({ row: r, action, flags: x.flags });
      if (action.action === "STRADDLE") opts.onStraddleResult(o.result ?? { success: true });
      else if (o.closes !== false) x.closed.add(r.position);
      return "report";
    },
    isClosed: (a) => x.closed.has(a), note: (a, e) => x.notes.push([a, e]), notify: (e) => x.notified.push(e),
    log: (c, t) => x.logs.push(t), now: () => Date.now() + x.clock, execWaitMs: o.execWaitMs ?? 300, execStepMs: 2,
  };
  x.d = D.createStraddleDecider(deps);
  x.idle = () => wait(() => x.d.stats().pending === 0 && x.d.stats().shadow_pending === 0);
  x.last = () => x.notes.at(-1)?.[1];
  return x;
}

test("llm: straddle over the chosen range, on the fresh row, under the exclusive section only", async () => {
  let release;
  const x = rig({ ask: () => new Promise((r) => { release = () => r({ text: GOOD, model: "claude-x" }); }) });
  assert.equal(x.d.intercept(row("A"), HARVEST, { exit_context: null }), true);
  await wait(() => release);
  assert.equal(x.flags, 0, "nothing is held while the model is asked");
  assert.equal(x.d.intercept(row("A"), HARVEST), true, "the harvest that fires again is held back");
  assert.equal(x.d.intercept(row("B"), { ...HARVEST, action: "TRAILING_TP" }), false, "only harvests");
  release(); await x.idle();
  assert.equal(x.asks.length, 1, "one question for two signals"); assert.equal(x.ruleCalls, 1);
  assert.ok(x.asks[0].timeoutMs <= 45_000);
  const [e] = x.executed;
  assert.equal(x.executed.length, 1); assert.equal(e.flags, 1); assert.equal(e.row.active_bin, -418);
  assert.deepEqual([e.action.action, e.action.rule, e.action.reason, e.action.straddle.binsBelow, e.action.straddle.binsAbove, e.action.straddle.shape, e.action.straddle.maxImpactPct], ["STRADDLE", "round_trip", HARVEST.reason, 40, 20, "spot", 3]);
  const n = x.last();
  assert.deepEqual([n.mode, n.source, n.action, n.bins_below, n.bins_above, n.rule_would, n.model, n.executed, n.not_executed_why, n.pnl_pct_at_decision], ["llm", "llm", "straddle", 40, 20, "straddle", "claude-x", true, null, 3.2]);
  assert.equal(x.notified.length, 1);
  assert.ok(!x.logs.some((l) => l.includes("rule line")), "the rule's own log is not written when it did not decide");
});

test("llm: cash out; the model's text never reaches the close reason", async () => {
  const x = rig({ ask: async () => ({ text: CASH, model: "m" }) });
  x.d.intercept(row("A"), HARVEST); await x.idle();
  assert.deepEqual([x.executed[0].action.action, x.executed[0].action.reason, x.last().executed, x.last().rule_would], ["CLOSE", HARVEST.reason, true, "straddle"]);
  const y = rig({ ask: async () => ({ text: CASH, model: "m" }), closes: false });
  y.d.intercept(row("A"), HARVEST); await y.idle();
  assert.equal(y.last().executed, false); assert.match(y.last().not_executed_why, /close did not complete/);
});

test("no usable answer (invalid, tool-style, throws, late, gather broken) → the rule decides, once", async () => {
  const cases = {
    invalid: [{ ask: async () => ({ text: "I would straddle", model: "m" }) }, "invalid"],
    tool: [{ ask: async () => ({ text: '{"action":"tool","name":"close_position","arguments":{}}', model: "m" }) }, "invalid"],
    absurd: [{ ask: async () => ({ text: '{"action":"straddle","bins_below":99999,"bins_above":1}', model: "m" }) }, "invalid"],
    throws: [{ ask: async () => { throw new Error("all providers failed"); } }, "rule"],
  };
  for (const [name, [o, source]] of Object.entries(cases)) {
    for (const enforce of [true, false]) {
      const rule = { enforce, eligible: enforce, reason: "r", params: enforce ? { shape: "spot", bins: 34, ratio: 0.5, maxImpactPct: 3, inPlace: true } : null };
      const x = rig({ ...o, rule });
      x.d.intercept(row("A"), HARVEST); await x.idle();
      assert.equal(x.executed.length, 1, name); assert.equal(x.ruleCalls, 1, name);
      assert.equal(x.executed[0].action.action, enforce ? "STRADDLE" : "CLOSE", name);
      if (enforce) assert.equal(x.executed[0].action.straddle, rule.params, "exactly the rule's parameters");
      assert.equal(x.last().source, source, name); assert.equal(x.last().bins_below, null);
      assert.ok(x.logs.some((l) => /\[STRADDLE_LLM\] A-SOL: no usable answer \(.+\) — the trend rule decides/.test(l)), name);
      assert.ok(x.logs.includes("[STRADDLE] rule line"), "the rule's own log line is written");
    }
  }
  const g = rig({ gather: async () => { throw new Error("candles down"); } });
  g.d.intercept(row("A"), HARVEST); await g.idle();
  assert.equal(g.last().source, "llm", "missing context does not stop the question");
});

test("late: the rule decides at the deadline; the late answer changes nothing", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let answerLate;
  const x = rig({ ask: () => new Promise((r) => { answerLate = () => r({ text: CASH, model: "m" }); }) });
  x.d.intercept(row("A"), HARVEST);
  const spin = async (fn) => { for (let i = 0; i < 500 && !fn(); i++) await new Promise((r) => setImmediate(r)); };
  await spin(() => answerLate);
  t.mock.timers.tick(44_000); await spin(() => false);
  assert.equal(x.executed.length, 0); assert.ok(x.d.isPending("A"));
  t.mock.timers.tick(1_500); await spin(() => x.d.stats().pending === 0);
  assert.equal(x.executed[0].action.action, "STRADDLE"); assert.equal(x.last().source, "timeout"); assert.match(x.last().why, /no answer within 45 s/);
  answerLate(); await spin(() => false);
  assert.equal(x.executed.length, 1);
});

test("the condition lapsed, HOLD, closed, no read, draining → nothing is executed; the next harvest asks again", async () => {
  for (const [set, why] of [
    [(x) => { x.blocked = "position is on HOLD"; }, /on HOLD/],
    [(x) => { x.rowBlocked = "the harvest condition no longer holds"; }, /no longer holds/],
    [(x) => { x.readRow = async () => null; }, /no fresh position read/],
    [(x) => { x.readRow = async () => { throw new Error("rpc"); }; }, /no fresh position read/],
    [(x) => { x.ownedBusy = "a close of this position is already in flight"; }, /already in flight/], // seen only after the read
    [(x) => { x.mgmt.harvestStraddleMode = "off"; }, /harvestStraddleMode is no longer enforce/],
    [(x) => { x.mgmt.harvestStraddleMode = "shadow"; }, /harvestStraddleMode is no longer enforce/],
    [(x) => { x.mgmt.harvestStraddleDecisionMode = "rule"; }, /harvestStraddleDecisionMode is rule now/],
    [(x) => { x.mgmt.harvestStraddleDecisionMode = "shadow"; }, /harvestStraddleDecisionMode is shadow now/],
    [(x) => { x.mgmt.rebalanceMaxCount = 0; }, /no longer eligible/],
  ]) {
    let release;
    const x = rig({ ask: () => new Promise((r) => { release = () => r({ text: GOOD, model: "m" }); }) });
    x.d.intercept(row("A"), HARVEST); await wait(() => release);
    set(x); release(); await x.idle();
    assert.equal(x.executed.length, 0); assert.equal(x.notified.length, 0);
    assert.equal(x.last().executed, false); assert.match(x.last().not_executed_why, why);
    assert.equal(x.d.isPending("A"), false);
  }
  let release;
  const x = rig({ ask: () => new Promise((r) => { release = () => r({ text: GOOD, model: "m" }); }) });
  x.d.intercept(row("A"), HARVEST); await wait(() => release);
  x.draining = true; release(); await x.idle();
  assert.equal(x.executed.length, 0);
  assert.equal(x.d.intercept(row("B"), HARVEST), false, "no question while shutting down");
});

test("busy: waits for a free moment, bounded; an exclusive refusal is retried", async () => {
  const x = rig(); x.busy = "the poller would not run now (management_cycle)";
  x.d.intercept(row("A"), HARVEST); await wait(() => x.asks.length); await new Promise((r) => setTimeout(r, 30));
  assert.equal(x.executed.length, 0); x.busy = null; await x.idle(); assert.equal(x.executed.length, 1);
  const y = rig({ execWaitMs: 40 }); y.busy = "a close of this position is already in flight";
  y.d.intercept(row("A"), HARVEST); await y.idle();
  assert.equal(y.executed.length, 0); assert.match(y.last().not_executed_why, /nothing free for 0 s \(a close of this position/);
});

test("switched off while the fresh position read runs, or while waiting for a free moment → dropped", async () => {
  const x = rig(); let read;
  x.readRow = () => new Promise((r) => { read = () => r(row("A", { active_bin: -418 })); });
  x.d.intercept(row("A"), HARVEST); await wait(() => read);
  x.mgmt.harvestStraddleDecisionMode = "rule"; read(); await x.idle();
  assert.equal(x.executed.length, 0); assert.match(x.last().not_executed_why, /is rule now/);
  assert.equal(x.d.intercept(row("A"), HARVEST), false, "the next signal is the rule's");
  const y = rig({ execWaitMs: 5000 }); y.busy = "management_cycle";
  y.d.intercept(row("A"), HARVEST); await wait(() => y.asks.length);
  y.mgmt.harvestStraddleDecisionMode = "rule"; await y.idle();
  assert.equal(y.executed.length, 0); assert.match(y.last().not_executed_why, /is rule now/);
});

test("what is already known to forbid the execution forbids the question: the rule path at the first signal", () => {
  for (const set of [(x) => { x.blocked = "a bot flow is pending"; }, (x) => { x.closing = "a failed close of this position is backing off"; }, (x) => { x.draining = true; }]) {
    const x = rig(); set(x);
    assert.equal(x.d.intercept(row("A"), HARVEST), false);
    assert.equal(x.asks.length, 0); assert.equal(x.d.isPending("A"), false);
  }
});

test("a cash-out whose close fails: one question, one message, every retry closes, the rule never reverses it", async () => {
  const x = rig({ ask: async () => ({ text: CASH, model: "m" }), closes: false }); // the trend rule would straddle
  assert.equal(x.d.intercept(row("A"), HARVEST), true); await x.idle();
  assert.equal(x.last().executed, false);
  x.closing = "a failed close of this position is backing off";
  for (let i = 0; i < 12; i++) {
    x.clock += 60_000;
    // Drifts by 0.04 a signal: each is frozen against the one before, not against the first.
    const a = x.d.intercept(row("A", { pnl_pct: 3.2 + i * 0.04 }), HARVEST, { exit_context: null });
    if (i % 2) { a.on_close.before(); assert.equal(x.last().executed, true); a.on_close.after("rpc 429"); assert.deepEqual([x.last().executed, x.last().not_executed_why], [false, "the close did not complete: rpc 429"]); }
    assert.deepEqual([a.action, a.rule, a.family, a.reason, a.exit_context], ["CLOSE", "round_trip", "harvest", HARVEST.reason, null], `retry ${i}`);
  }
  assert.equal(x.asks.length, 1); assert.equal(x.notified.length, 1); assert.equal(x.executed.length, 1);
  x.closing = null;
  const last = x.d.intercept(row("A", { pnl_pct: 3.64 }), HARVEST);
  assert.equal(x.last().executed, false, "handing the close out is not a close");
  last.on_close.before(); x.closed.add("A"); last.on_close.after(null);
  assert.deepEqual([x.last().executed, x.last().not_executed_why, x.last().source], [true, null, "llm"], "the record the retried close is built from");
  // New capital during the backoff is a new situation: the state behind the decision is gone.
  const c = rig({ ask: async () => ({ text: CASH, model: "m" }), closes: false });
  c.d.intercept(row("A"), HARVEST); await c.idle();
  c.tracked.A = { ...c.tracked.A, amount_sol: 1.7 }; c.closing = "backing off";
  assert.equal(c.d.intercept(row("A"), HARVEST), false); assert.equal(c.asks.length, 1);
  // Another harvest is a new decision: moved PnL, changed range, a long silence, or a closed position.
  for (const p of [row("A", { pnl_pct: 4.1 }), row("A", { lower_bin: -490 }), row("A")]) {
    const y = rig({ ask: async () => ({ text: CASH, model: "m" }), closes: false });
    y.d.intercept(row("A"), HARVEST); await y.idle();
    if (p.pnl_pct === 3.2 && p.lower_bin === -500) y.clock += 11 * 60_000;
    assert.equal(y.d.intercept(p, HARVEST), true); await y.idle(); assert.equal(y.asks.length, 2);
  }
});

test("a cash-out that found nothing free closes at the next signal, announced once; the rule's own cash-out and a refused straddle are kept too", async () => {
  const x = rig({ ask: async () => ({ text: CASH, model: "m" }), execWaitMs: 20 }); x.busy = "screening_cycle";
  x.d.intercept(row("A"), HARVEST); await x.idle();
  assert.equal(x.executed.length, 0); assert.equal(x.notified.length, 0);
  assert.equal(x.d.intercept(row("A"), HARVEST).action, "CLOSE"); assert.equal(x.d.intercept(row("A"), HARVEST).action, "CLOSE");
  assert.equal(x.notified.length, 1); assert.equal(x.asks.length, 1); assert.equal(x.last().executed, false);

  const r = rig({ ask: async () => { throw new Error("down"); }, rule: { enforce: false, reason: "trend not up" }, closes: false });
  r.d.intercept(row("A"), HARVEST); await r.idle();
  assert.equal(r.d.intercept(row("A"), HARVEST).action, "CLOSE"); assert.equal(r.ruleCalls, 1);

  const s = rig({ result: { success: false, in_place: true, position_intact: true, pre_check: true, changed: false, stage: "pre", error: "impact" } }); // refused, and its close did not land
  s.d.intercept(row("A"), HARVEST); await s.idle();
  assert.equal(s.d.intercept(row("A"), HARVEST).action, "CLOSE"); assert.equal(s.asks.length, 1); assert.equal(s.notified.length, 1);
});

test("the trend ceiling in enforce binds the model: not asked, the rule cashes out; in shadow mode it is asked", async () => {
  const { decideHarvestStraddle } = await import("../harvest-straddle.js");
  for (const confirmed of [true, false]) {
    const spike = { confirmed, reason: "spike", netGainPct: 22, greenCount: 3, candles: [{}, {}, {}] };
    for (const [ceiling, asks] of [["enforce", 0], ["shadow", 1], ["off", 1]]) {
      const x = rig({ mgmt: { harvestStraddleTrendCeilingMode: ceiling, harvestStraddleMaxTrendNetPct: 15 } });
      x.ruleDecide = (o) => decideHarvestStraddle({ ...o, cfg: x.mgmt, fetchTrend: async () => spike });
      x.d.intercept(row("A"), HARVEST); await x.idle();
      assert.equal(x.asks.length, asks, `${ceiling} ${confirmed}`);
      assert.equal(x.executed[0].action.action, asks ? "STRADDLE" : "CLOSE");
      if (!asks) { assert.equal(x.last().source, "ceiling"); assert.ok(x.logs.some((l) => /not asked — trend ceiling, net \+22\.0%.*the trend rule decides/.test(l))); }
    }
  }
});

test("no usable candles for the rule → the model is not asked, the rule cashes out (llm and shadow); real candle fetch shapes", async () => {
  const { decideHarvestStraddle } = await import("../harvest-straddle.js");
  const { isRebalanceTrendIncreasing } = await import("../tools/rebalance-trend.js");
  const { candleGate } = await import("../candle-gate.js");
  const realFetch = globalThis.fetch;
  const ohlcv = (n) => ({ ok: true, json: async () => ({ data: { attributes: { ohlcv_list: Array.from({ length: n }, (_, i) => [1000 - i, 1, 1.01, 0.99, 1.005, 10]) } } }) });
  const fetches = { empty: async () => ohlcv(0), short: async () => ohlcv(2), limited: async () => ({ ok: false, status: 429 }), failed: async () => { throw new Error("offline"); }, enough: async () => ohlcv(5) };
  try {
    for (const [name, f] of Object.entries(fetches)) {
      globalThis.fetch = f; candleGate._reset();
      const asks = name === "enough" ? 1 : 0;
      const decide = (o, cfg) => decideHarvestStraddle({ p: row("A"), tracked: { amount_sol: 1 }, log: () => {}, ...o, cfg, fetchTrend: isRebalanceTrendIncreasing });
      const x = rig({ mgmt: { harvestStraddleTrendCeilingMode: "enforce" } });
      x.ruleDecide = (o) => decide(o, x.mgmt);
      x.d.intercept(row("A"), HARVEST); await x.idle();
      assert.equal(x.asks.length, asks, name); assert.equal(x.executed[0].action.action, asks ? "STRADDLE" : "CLOSE", name);
      if (!asks) { assert.equal(x.last().source, "no_candles"); assert.equal(x.last().rule_would, "cash_out"); assert.ok(x.logs.some((l) => /not asked — no usable candles for the trend rule; the trend rule decides/.test(l))); }
      const s = rig({ mgmt: { harvestStraddleDecisionMode: "shadow" } });
      candleGate._reset();
      s.d.shadow(row("A"), HARVEST, await decide({}, s.mgmt)); await s.idle();
      assert.equal(s.asks.length, asks, `shadow ${name}`); if (!asks) assert.equal(s.last().source, "no_candles");
    }
  } finally { globalThis.fetch = realFetch; }
});

test("two positions at once: two questions, two executions, never together", async () => {
  const x = rig({ ask: async (n) => { await new Promise((r) => setTimeout(r, 10)); return { text: n === 1 ? GOOD : CASH, model: "m" }; } });
  x.d.intercept(row("A"), HARVEST); x.d.intercept(row("B"), HARVEST);
  await x.idle();
  assert.equal(x.asks.length, 2); assert.deepEqual(x.executed.map((e) => e.flags), [1, 1]);
  assert.deepEqual(new Set(x.executed.map((e) => e.row.position)), new Set(["A", "B"]));
});

test("a chosen range that did not land: recorded, and the rule decides for 30 min; a pre-check refusal does not count", async () => {
  const x = rig({ result: { success: false, in_place: true, position_intact: true, changed: false, stage: "A", error: "0x17c3" } });
  x.d.intercept(row("A"), HARVEST); await x.idle();
  assert.equal(x.last().executed, false); assert.match(x.last().not_executed_why, /failed at stage A: 0x17c3/);
  assert.equal(x.d.intercept(row("A"), HARVEST), false); assert.ok(x.logs.some((l) => /did not land/.test(l)));
  x.clock = 31 * 60_000; assert.equal(x.d.intercept(row("A"), HARVEST), true); await x.idle();
  const y = rig({ result: { success: false, in_place: true, position_intact: true, changed: false, pre_check: true, stage: "pre", error: "buy impact 5% vs cap 3%" } });
  y.d.intercept(row("A"), HARVEST); y.closed.add("A"); await y.idle(); // refused → closed to cash
  assert.match(y.last().not_executed_why, /refused before anything was sent: buy impact/);
  assert.equal(y.d.intercept(row("A"), HARVEST), true); await y.idle();
  const z = rig({ result: { success: false, in_place: true, position_intact: true, changed: false, deferred: true, stage: "pre", error: "compute check unavailable" } });
  z.d.intercept(row("A"), HARVEST); await z.idle();
  assert.match(z.last().not_executed_why, /deferred before anything was sent/);
  assert.equal(z.d.intercept(row("A"), HARVEST), true, "put off, not failed: the model is asked again"); await z.idle();
});

test("not asked → false (the rule path): mode, eligibility, wide account, no runner, > 6 questions an hour", async () => {
  const no = (o, p = row("A")) => { const x = rig(o); assert.equal(x.d.intercept(p, HARVEST), false, JSON.stringify(o)); assert.equal(x.asks.length, 0); return x; };
  no({ mgmt: { harvestStraddleDecisionMode: "rule" } }); no({ mgmt: { harvestStraddleDecisionMode: undefined } }); no({ mgmt: { harvestStraddleDecisionMode: "LLM" } }); no({ mgmt: { harvestStraddleDecisionMode: "shadow" } });
  no({ mgmt: { harvestStraddleMode: "shadow" } }); no({ mgmt: { rebalanceMaxCount: 0 } }); no({ mgmt: { harvestStraddleMinProceedsSol: 5 } }); no({ running: false });
  assert.ok(no({ mgmt: { harvestStraddleInPlace: false } }).logs.some((l) => /harvestStraddleInPlace=false/.test(l)));
  assert.ok(no({}, row("A", { lower_bin: -600 })).logs.some((l) => /170 bins wide/.test(l)));
  const x = rig(); x.rowBlocked = "lapsed";
  for (let i = 0; i < 6; i++) { assert.equal(x.d.intercept(row("A"), HARVEST), true); await x.idle(); }
  assert.equal(x.d.intercept(row("A"), HARVEST), false); assert.ok(x.logs.some((l) => /6 questions in the last hour/.test(l)));
  x.clock = 3_600_000; assert.equal(x.d.intercept(row("A"), HARVEST), true); await x.idle();
});

test("shadow: asked on a copy beside the rule, recorded as not executed, one at a time; other modes ask nothing", async () => {
  const x = rig({ mgmt: { harvestStraddleDecisionMode: "shadow" } });
  assert.equal(x.d.intercept(row("A"), HARVEST), false);
  assert.equal(x.d.shadow(row("A"), HARVEST, { enforce: false, reason: "down", trend_usable: true }), true);
  assert.equal(x.d.shadow(row("A"), HARVEST, { enforce: false }), false);
  await x.idle();
  assert.equal(x.asks.length, 1); assert.equal(x.ruleCalls, 0, "the rule's decision is the one already taken"); assert.equal(x.executed.length, 0); assert.equal(x.notified.length, 0);
  assert.deepEqual([x.last().mode, x.last().action, x.last().rule_would, x.last().executed], ["shadow", "straddle", "cash_out", false]);
  assert.match(x.logs.at(-1), /model would re-centre −40\/\+20 bins .*the trend rule did: cash out \(harvestStraddleDecisionMode=shadow\)/);
  assert.equal(rig().d.shadow(row("A"), HARVEST, { enforce: true }), false);
});

// ── State, records, texts ────────────────────────────────────────────────────
const M = { ...config.management, roundTripHarvestEnabled: true, adoptedProfitGraceMinutes: 60 };
let seq = 0;
function tracked(extra = {}) {
  const a = `STATE${++seq}`;
  S.trackPosition({ position: a, pool: "P", pool_name: "ST-SOL", amount_sol: 1, initial_value_usd: 1, strategy: "spot", bin_range: { min: -500, max: -431 }, active_bin: -440, bin_step: 100 });
  Object.assign(S.getTrackedPosition(a), { pnl_tick_history: Array(8).fill(3.2) }, extra);
  return a;
}

test("straddleDecisionBlocker: null while the harvest stands, a reason for everything else", () => {
  const asked = { lower: -500, upper: -431, pnl: 3.2, amountSol: 1 };
  const check = (extra, r = {}, m = M) => { const a = tracked(extra); return S.straddleDecisionBlocker(a, asked, r && row(a, r), m); };
  assert.equal(check({}), null); assert.equal(check({}, null), null);
  assert.equal(S.straddleDecisionBlocker("NOPE", asked, null, M), "position not tracked");
  const soon = new Date(Date.now() + 600_000).toISOString();
  for (const [extra, r, re, m] of [
    [{ closed: true }, null, /closed/], [{ hold_mode: true }, null, /HOLD/], [{ hold_mode: true, hands_off_until: soon }, null, /HOLD|hands-off/],
    [{ capital_rebase_pending: { from_sol: 1 } }, null, /re-base/], [{ hold_resume_rebase: true }, null, /re-base/], [{ profit_grace_until: soon }, null, /paused/],
    [{ pending_flow: { at: new Date().toISOString(), net_sol_expected: 1, expires_at: soon } }, null, /bot flow/], [{ amount_sol: 1.5 }, null, /capital/],
    [{}, null, /switched off/, { ...M, roundTripHarvestEnabled: false }],
    [{}, { lower_bin: -470 }, /range changed/], [{}, { pnl_management_ready: false }, /not usable/], [{}, { pnl_pct_suspicious: true }, /not usable/],
    [{}, { pnl_pct: 3.4 }, /no longer frozen/], [{}, { pnl_pct: null }, /no longer frozen/], [{}, { active_bin: -430 }, /no longer holds/], [{}, { active_bin: -440 }, /no longer holds/],
    [{ pnl_tick_history: [3.2, 3.2, 3.2, 1, 3.2, 3.2] }, {}, /no longer holds/],
  ]) assert.match(String(check(extra, r, m)), re, JSON.stringify([extra, r]));
});

test("records: last 6 on the position, updated by `at`, on the perf record and the report row; absent without one", async () => {
  const { buildPerfRecord } = await import("../perf-record.js");
  const rec = (a) => buildPerfRecord({ source: "closed_api", tracked: S.getTrackedPosition(a), close: { position: a, pool: "P", pool_name: "ST-SOL", minutes_held: 1, minutes_oor: 0 } });
  const a = tracked();
  assert.equal("straddle_decision" in rec(a), false); assert.deepEqual(D.straddleDecisionReportField(S.getTrackedPosition(a)), {});
  for (let i = 0; i < 8; i++) S.noteStraddleDecision(a, { at: `T${i}`, mode: "llm", source: "llm", action: "cash_out", executed: true, model: "m" });
  S.noteStraddleDecision(a, { at: "T7", executed: false, not_executed_why: "x" });
  const list = rec(a).straddle_decision;
  assert.deepEqual(list.map((e) => e.at), ["T2", "T3", "T4", "T5", "T6", "T7"]);
  assert.deepEqual([list[5].executed, list[5].action], [false, "cash_out"]);
  const last = D.straddleDecisionReportField(S.getTrackedPosition(a)).straddle_decision_last;
  assert.equal(last.at, "T7"); assert.equal("model" in last, false);
  assert.equal(S.noteStraddleDecision("NOPE", { at: "T" }), false);
});

test("Telegram line: escaped, both sources", () => {
  const esc = (t) => String(t).replace(/&/g, "&amp;").replace(/</g, "&lt;");
  const e = { source: "llm", action: "straddle", bins_below: 40, bins_above: 20, reason: "vol < cap <b>" };
  assert.equal(D.straddleDecisionHtml(e, "🤖 <code>A-SOL</code>", esc), "🧭 Straddle decision — 🤖 <code>A-SOL</code>: re-centre −40/+20 bins (model: vol &lt; cap &lt;b>)");
  assert.equal(D.straddleDecisionHtml({ ...e, action: "cash_out" }, "A", esc), "🧭 Straddle decision — A: cash out (model: vol &lt; cap &lt;b>)");
  assert.match(D.straddleDecisionHtml({ source: "ceiling", action: "cash_out", why: "trend ceiling, net +22%" }, "A", esc), /cash out \(trend rule — model not asked: trend ceiling, net \+22%\)/);
  assert.match(D.straddleDecisionHtml({ source: "no_candles", action: "cash_out", why: "no usable candles for the trend rule" }, "A", esc), /cash out \(trend rule — model not asked: no usable candles/);
  assert.match(D.straddleDecisionHtml({ source: "timeout", action: "straddle", bins_below: null, why: "no answer within 45 s" }, "A", esc), /re-centre over its own width \(trend rule — no usable model answer: no answer within 45 s\)/);
});

test("config: update_config takes the three modes only; the other keys are the operator's", async () => {
  const { executeTool } = await import("../tools/executor.js");
  assert.equal(config.management.harvestStraddleDecisionMode, "rule");
  for (const v of ["enforce", "LLM", true, null]) await executeTool("update_config", { changes: { harvestStraddleDecisionMode: v } });
  assert.equal(config.management.harvestStraddleDecisionMode, "rule");
  await executeTool("update_config", { changes: { harvestStraddleDecisionMode: "llm" } });
  assert.equal(config.management.harvestStraddleDecisionMode, "llm");
  await executeTool("update_config", { changes: { harvestStraddleDecisionMode: "rule" } });
  await executeTool("update_config", { changes: { harvestStraddleLlmMaxBins: 30 } });
  assert.equal(config.management.harvestStraddleLlmMaxBins, 69);
  assert.deepEqual([undefined, 5, 121, "x", 10, "60"].map((v) => D.straddleDecisionTimeoutMs({ harvestStraddleDecisionTimeoutSec: v })), [45000, 45000, 45000, 45000, 10000, 60000]);
});

test("singleCompletion: Claude's text and one [LLM_USAGE] line; every provider down → throws", async () => {
  const { singleCompletion } = await import("../agent.js");
  const { __setLlmUsageLoggerForTests } = await import("../llm-status.js");
  const usage = []; __setLlmUsageLoggerForTests((c, t) => usage.push(t));
  const cli = fakeClaude("claude-ok", envelope(GOOD));
  process.env.CLAUDE_PATH = cli;
  const q = { role: "MANAGER", model: "claude-cli/claude-sonnet-5-6", system: D.STRADDLE_SYSTEM_PROMPT, user: "DATA:\n{}", label: "straddle_decision", timeoutMs: 20_000 };
  assert.deepEqual(await singleCompletion(q), { text: GOOD, model: "claude-cli/claude-sonnet-5-6" });
  assert.equal(fs.readFileSync(`${cli}.in`, "utf8"), `${q.system}\n\n${q.user}\u0000`, "one call, only this question — no portfolio, lessons or tools");
  assert.equal(usage.length, 1); assert.match(usage[0], /role=MANAGER step=straddle_decision provider=claude-cli/);
  process.env.CLAUDE_PATH = "/nonexistent/claude";
  await assert.rejects(singleCompletion({ ...q, timeoutMs: 3000 }));
  __setLlmUsageLoggerForTests(null);
});

test("cutOffByOwnBudget: a timeout with nothing left, nothing else", async () => {
  const { cutOffByOwnBudget } = await import("../agent.js");
  const { default: OpenAI } = await import("openai");
  const timeout = new OpenAI.APIConnectionTimeoutError();
  assert.equal(cutOffByOwnBudget(timeout, 0), true); assert.equal(cutOffByOwnBudget(timeout, 5000), false);
  for (const e of [Object.assign(new Error("401"), { status: 401 }), new OpenAI.APIConnectionError({ message: "refused" }), new Error("fetch failed"), undefined]) assert.equal(cutOffByOwnBudget(e, 0), false);
});

test("singleCompletion: a last resort cut off by the caller's own short budget is no provider failure; a real one is", () => {
  const hang = path.join(TMP, "claude-hang"); fs.writeFileSync(hang, "#!/bin/sh\nexec sleep 30\n", { mode: 0o755 });
  const run = (script) => JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", `
    import http from "node:http";
    const srv = http.createServer((q, r) => { ${script} }).listen(0, "127.0.0.1", async () => {
      process.env.LLM_BASE_URL = "http://127.0.0.1:" + srv.address().port + "/v1";
      console.log = () => {}; console.error = () => {};
      const st = await import(${JSON.stringify(path.join(ROOT, "llm-status.js"))});
      const alerts = []; st.setLlmStatusNotifier(async (h) => { alerts.push(h); });
      const { singleCompletion } = await import(${JSON.stringify(path.join(ROOT, "agent.js"))});
      const error = await singleCompletion({ model: "claude-cli/claude-sonnet-5-6", system: "s", user: "u", timeoutMs: 4500 }).then(() => null, (e) => e.message);
      process.stdout.write(JSON.stringify({ alerts, error, state: st.getLlmStatus().state }), () => process.exit(0));
    });`], { env: { ...process.env, CLAUDE_PATH: hang, LLM_FALLBACK_BASE_URL: "", LLM_FALLBACK_API_KEY: "", MERIDIAN_DATA_DIR: fs.mkdtempSync(path.join(TMP, "llm-")) } }));
  const slow = run(`setTimeout(() => { r.setHeader("content-type", "application/json"); r.end(JSON.stringify({ choices: [{ message: { content: "late" } }] })); }, 5000);`);
  assert.ok(slow.error); assert.deepEqual(slow.alerts, []); assert.notEqual(slow.state, "down");
  const broken = run(`r.statusCode = 401; r.end("{}");`);
  assert.equal(broken.alerts.filter((a) => /LLM down/.test(a)).length, 1, "a refusal still alerts");
});

test("wiring: both harvest sites ask first; the wait holds no flag; the runner is dropped with the cron jobs", () => {
  const idx = indexSource();
  assert.match(idx, /const taken = _straddleDecider\.intercept\(p, exitMap\.get\(p\.position\)\);\s*if \(taken\) \{[^}]*actionMap\.set\(p\.position, taken === true \? \{ action: "STAY"[^}]*\} : taken\);\s*continue;\s*\}\s*actionMap\.set\(p\.position, await buildExitAction\(p, exitMap\.get\(p\.position\)\)\);/);
  assert.match(idx, /closing: \(addr\) => \{\s*if \(isPositionCloseInFlight\(addr\)\)[^\n]+\s*const retry = _closeRetryState\.get\(addr\);\s*return retry && Date\.now\(\) < retry\.retryAt \? /);
  assert.match(idx, /const taken = _straddleDecider\.intercept\(p, exit, \{ exit_context: exitContext \}\);\s*if \(taken === true\) continue;\s*const actionSpec = taken \|\| await buildExitAction\(p, exit, \{ exit_context: exitContext \}\);/);
  assert.match(idx, /\["straddle decision runner", \(\) => \{ _straddleDecisionRuntime = null; \}\]/);
  assert.doesNotMatch(fs.readFileSync(path.join(ROOT, "straddle-decision.js"), "utf8"), /_managementFlag|\.take\(/);
});

test("grader: only differing decisions are graded, with the sign of the model's choice", async () => {
  const { EXPERIMENTS } = await import("../scripts/experiments/definitions.js");
  const { gradeExperiment } = await import("../scripts/experiments/lib.js");
  const def = EXPERIMENTS.find((e) => e.id === "straddle-llm-decision");
  const e = (o) => ({ at: "2026-12-28T00:00:00Z", mode: "llm", source: "llm", action: "straddle", rule_would: "cash_out", executed: true, pnl_pct_at_decision: 3, ...o });
  const rec = (straddle_decision, o = {}) => ({ position: "P", recorded_at: "2026-12-28T05:00:00Z", amount_sol: 1, pnl_sol_net: 0.05, straddle_count: 1, straddle_decision, ...o });
  const g = gradeExperiment(def, [
    rec([e()]),                                                                                       // model straddled: 0.05 − 0.03
    rec([e({ mode: "shadow", action: "cash_out", rule_would: "straddle", executed: false })]),        // the rule straddled: −(0.05 − 0.03)
    rec([e({ action: "cash_out", rule_would: "straddle" })], { straddle_count: 0, pnl_sol_net: 0.03 }), // cash: needs the pool path
    rec([e({ rule_would: "straddle" })]), rec([e({ source: "timeout" })]), rec(undefined), rec("junk"),
  ], { cfg: { harvestStraddleDecisionMode: "llm" }, now: Date.parse("2026-12-30T00:00:00Z") });
  assert.equal(g.verdict, "report_only");
  const m = g.metrics;
  assert.deepEqual([m.n, m.usable_answers, m.differ, m.differ_graded, m.model_better, m.rule_better, m.sum_delta_sol, m.review_due], [5, 4, 3, 2, 1, 1, 0, false]);
  assert.deepEqual(m.differ_records.map((d) => d.delta_sol), [0.02, -0.02, null]);
});

// ── Whole path against the base commit ───────────────────────────────────────
function drive(root, mode, env = {}) {
  const dir = fs.mkdtempSync(path.join(TMP, "data-"));
  return JSON.parse(execFileSync(process.execPath, [path.join(ROOT, "test/straddle-rule-driver.js"), root, mode], { env: { ...process.env, MERIDIAN_DATA_DIR: dir, CLAUDE_PATH: "", ...env }, maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "ignore"] }));
}

test("mode rule = the base commit (19 harvests: actions, calls, sends, lines, logs, state, records); shadow only adds its record", () => {
  const git = (args) => execFileSync("git", args, { cwd: ROOT, maxBuffer: 1 << 30 });
  assert.doesNotThrow(() => git(["cat-file", "-e", `${BASE_COMMIT}^{commit}`]), `commit ${BASE_COMMIT} is missing`);
  const base = path.join(TMP, "base"); fs.mkdirSync(base);
  execFileSync("tar", ["-x", "-C", base], { input: git(["archive", "--format=tar", BASE_COMMIT]) });
  fs.symlinkSync(fs.realpathSync(path.join(ROOT, "node_modules")), path.join(base, "node_modules"));
  const before = drive(base, "none");
  assert.equal(Object.values(before).filter((s) => s.calls[0]?.[0] === "rebalance_position").length, 11, "the scenarios do straddle");
  assert.deepEqual(drive(ROOT, "rule"), before);

  const shadow = drive(ROOT, "shadow", { FAKE_CLAUDE: fakeClaude("claude-shadow", envelope(CASH)) });
  let recorded = 0;
  for (const [name, s] of Object.entries(shadow)) {
    if (s.tracked.straddle_decision) recorded++;
    delete s.tracked.straddle_decision; delete s.record.straddle_decision;
    s.logs = s.logs.filter((l) => !/\[STRADDLE_LLM\]|LLM_USAGE|CLAUDE_CLI|LLM_STATUS/i.test(l) && before[name].logs.includes(l));
    assert.deepEqual(s, before[name], name);
  }
  assert.ok(recorded >= 11, `asked beside ${recorded} harvests`);
});

test("mode llm end to end (index.js wiring, real state, real in-place straddle, fake chain and model)", () => {
  const got = drive(ROOT, "llm", { FAKE_CLAUDE: fakeClaude("claude-llm", envelope(GOOD)) });
  const { up, down, small, pre_check, a_rejected, a_landed, odd_width_two_sided: odd, wide_account } = got;
  for (const s of [up, down]) { // the trend rule would have cashed the second one out
    assert.equal(s.taken, true);
    assert.deepEqual([s.calls.length, s.calls[0][0], s.calls[0][1].straddle_bins_below, s.calls[0][1].straddle_bins_above], [1, "rebalance_position", 40, 20]);
    assert.deepEqual([s.tracked.bin_range.min, s.tracked.bin_range.max, s.tracked.straddle_count], [-460, -400, 1]);
    assert.ok(s.html.some((t) => /^🧭 Straddle decision — .*SIM-SOL.*: re-centre −40\/\+20 bins \(model, answered in \d+\.\d s: volume holds\)$/.test(t)), s.html.join("|"));
    assert.equal(s.tracked.straddle_decision[0].executed, true);
  }
  assert.deepEqual([up, down].map((s) => s.tracked.straddle_decision[0].rule_would), ["straddle", "cash_out"]);
  assert.equal(up.tracked.straddle_gate_events.length, 1);
  assert.deepEqual([odd.tracked.bin_range.max - odd.tracked.bin_range.min + 1, odd.sent.length], [61, 2], "a 53-bin account widened");
  assert.equal(small.taken, false);
  // A failed close before the harvest signal: its backoff keeps the question away (index.js closing()).
  assert.deepEqual([got.backoff.taken, got.backoff.calls.length], [false, 1]);
  assert.deepEqual([got.few_candles.calls[0][0], got.few_candles.tracked.straddle_decision[0].source], ["close_position", "no_candles"]);
  assert.deepEqual([wide_account.tracked.bin_range.max - wide_account.tracked.bin_range.min + 1, wide_account.tracked.straddle_count], [61, 1], "a 130-bin account shrunk");
  // Refused or stopped after stage A: cashed out in the same section, the decision says why.
  for (const [s, why] of [[pre_check, /refused before anything was sent: buy impact/], [a_landed, /failed at stage A/]]) {
    assert.deepEqual(s.calls.map((c) => c[0]), ["rebalance_position", "close_position"]);
    assert.equal(s.tracked.closed, true); assert.equal(s.tracked.straddle_decision[0].executed, false); assert.match(s.tracked.straddle_decision[0].not_executed_why, why);
  }
  assert.deepEqual([a_rejected.calls.length, a_rejected.tracked.closed, a_rejected.tracked.bin_range.min], [1, false, -500], "nothing landed: kept");
});

test("a retried cash-out end to end: executed is true only once the position is closed", () => {
  const got = drive(ROOT, "llm", { FAKE_CLAUDE: fakeClaude("claude-cash", envelope(CASH)) });
  assert.deepEqual(got.close_retry.after, [[false, got.close_retry.after[0][1]], [false, "the close did not complete: boom again"], [true, null]]);
  assert.match(got.close_retry.after[0][1], /the close did not complete: .*boom/);
  assert.deepEqual(got.close_retry.calls.map((c) => c[0]), Array(3).fill("close_position"));
  assert.equal(got.close_retry.tracked.closed, true); assert.equal(got.close_retry.html.length, 1, "one decision message");
  assert.deepEqual(got.close_unconfirmed.after[1], [false, "the close did not complete: sent, not confirmed closed"]);
});

test("index.js asks the straddle question without gateway reasoning; no other question changes", () => {
  const src = fs.readFileSync(path.join(ROOT, "index.js"), "utf8");
  assert.match(src, /label: "straddle_decision", effort: "none"[,\s}]/);
  assert.equal(src.match(/effort: "none"/g).length, 2, "this one and the position agent at a rule breach");
});
