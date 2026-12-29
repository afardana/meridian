// One candle request per harvest, one queue for the source, and Meteora as second source for facts (2026-12-30).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
process.env.OPENROUTER_API_KEY ??= "mock-key";
const G = await import("../candle-gate.js");
const T = await import("../tools/rebalance-trend.js");
const D = await import("../straddle-decision.js");
const { barsFrom5m, createAgentCandles, createCandleCache } = await import("../candle-cache.js");
const { decideHarvestStraddle } = await import("../harvest-straddle.js");
const { fetchMeteoraCandles } = await import("../tools/meteora-candles.js");
const { createDossierCandles } = await import("../candidate-dossier.js");

let START = Date.parse("2026-12-30T04:33:00Z"); // later for every world: the shared queue remembers its last request
const flush = () => new Promise((r) => { setImmediate(r); });
/** Fake clock, fake source. `answer(n, url)` → a status, or null = candles. Returns { sent: [{ s, url }], run, tick }. */
function world(t, answer = () => null, { bars = 400, retryAfter = "0" } = {}) {
  START += 3_600_000;
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: START });
  let x = 7; const rnd = () => ((x = (x * 48271) % 2147483647) / 2147483647);
  let c = 1; const all = Array.from({ length: bars }, (_, i) => { const o = c; c = o * (1 + (rnd() - 0.48) * 0.04); return [Math.floor(START / 300_000) * 300 - (bars - 1 - i) * 300, o, Math.max(o, c) * 1.01, Math.min(o, c) * 0.99, c, 10 + i]; }).reverse();
  const w = { sent: [], all };
  t.mock.method(globalThis, "fetch", async (url) => {
    w.sent.push({ s: (Date.now() - START) / 1000, url });
    const status = answer(w.sent.length, url);
    if (status) return { ok: false, status, headers: new Headers(retryAfter == null ? {} : { "retry-after": retryAfter }) };
    return { ok: true, status: 200, json: async () => ({ data: { attributes: { ohlcv_list: all.slice(0, Number(/limit=(\d+)/.exec(url)[1])) } } }) };
  });
  w.tick = async (ms) => { for (let i = 0; i < ms; i += 250) { await flush(); t.mock.timers.tick(250); } await flush(); };
  w.run = async (p) => { let done = false; p.finally(() => { done = true; }).catch(() => {}); for (let i = 0; i < 1000 && !done; i++) { await flush(); if (!done) t.mock.timers.tick(250); } return p; };
  return w;
}
const gate = () => G.createCandleGate();

test("the rule's figures from the shared list are those of its own request, for any count and short histories", async (t) => {
  for (const bars of [400, 8, 5, 3, 2]) {
    const w = world(t, undefined, { bars });
    for (let shift = 0; shift < (bars > 8 ? 25 : 1); shift++) {
      for (const candleCount of [3, 4, 6]) {
        const own = await w.run(T.isRebalanceTrendIncreasing("P", { timeframe: "5m", candleCount }));
        assert.match(w.sent.at(-1).url, new RegExp(`limit=${candleCount + 2}$`));
        const n = w.sent.length, shared = T.harvestCandles("P");
        assert.deepEqual(await w.run(T.isRebalanceTrendIncreasing("P", { timeframe: "5m", candleCount, candles: shared })), own);
        await shared(); assert.equal(w.sent.length, n + 1);
      }
      w.all.shift(); // the next newest bar
    }
    t.mock.timers.reset(); t.mock.restoreAll();
  }
});

test("another timeframe than 5m: the rule asks for its own bars, as before", async (t) => {
  const w = world(t), shared = T.harvestCandles("P");
  await w.run(T.isRebalanceTrendIncreasing("P", { timeframe: "15m", candleCount: 3, candles: shared }));
  assert.equal(w.sent.length, 1); assert.match(w.sent[0].url, /aggregate=15&limit=5$/);
});

test("the question's three charts come from the 5m list, a cut list without its first partial bar", (t) => {
  const w = world(t), list = w.all.slice(0, 300).reverse().map(([timestamp, open, high, low, close, volume]) => ({ timestamp, open, high, low, close, volume }));
  const p = D.harvestCandleParts(list, 300);
  assert.deepEqual(p.c5, D.summarizeCandles(list.slice(-12)));
  assert.deepEqual(p.c15, D.summarizeCandles(barsFrom5m(list, 15).slice(-8)));
  assert.equal(p.c1h.n, 24); assert.equal(D.harvestCandleParts(list.slice(-30), 30).c1h.n, barsFrom5m(list.slice(-30), 60).length - 1);
  assert.deepEqual(D.harvestCandleParts(null), { c5: null, c15: null, c1h: null });
});

const HARVEST = { action: "ROUND_TRIP_HARVEST", rule: "round_trip", family: "harvest", reason: "done" };
function decider(mode = "llm") {
  const mgmt = { harvestStraddleMode: "enforce", harvestStraddleDecisionMode: mode, rebalanceMaxCount: 2, harvestStraddleMinProceedsSol: 0.3 }, asks = [], notes = [], executed = [];
  const rule = (o) => decideHarvestStraddle({ log: () => {}, ...o, cfg: mgmt });
  const d = D.createStraddleDecider({
    mgmt: () => mgmt, running: () => true, isDraining: () => false, getTracked: (a) => ({ position: a, amount_sol: 1 }), closing: () => null,
    ruleDecide: rule, harvestCandles: ({ p, timeoutMs }) => T.harvestCandles(p.pool, { timeoutMs, retry: true }),
    gather: async ({ candles }) => D.harvestCandleParts(await candles(), T.HARVEST_BARS),
    ask: async (q) => { asks.push(q); return { text: '{"action":"cash_out","bins_below":0,"bins_above":0,"reason":"x"}', model: "m" }; },
    stateBlocker: () => null, processBlocker: () => null, runExclusive: async (_c, work) => ({ ran: true, result: await work() }),
    readRow: async (a) => row(a), execute: async (r) => { executed.push(r.position); return "ok"; }, isClosed: (a) => executed.includes(a), note: (a, e) => notes.push([a, e]), notify: () => {}, now: Date.now,
  });
  return { d, asks, notes, executed, rule, idle: (w) => w.run((async () => { while (d.stats().pending || d.stats().shadow_pending) await new Promise((r) => { setTimeout(r, 50); }); })()) };
}
const row = (a) => ({ position: a, pool: `pool${a}`, pair: `${a}-SOL`, pnl_pct: 3, active_bin: -420, lower_bin: -500, upper_bin: -431, bin_step: 100, total_value_sol: 1 });

test("two harvests in the same second: one request each, spaced, both questions with all three charts", async (t) => {
  const w = world(t), x = decider();
  x.d.intercept(row("A"), HARVEST); x.d.intercept(row("B"), HARVEST); await x.idle(w);
  assert.equal(w.sent.length, 2); assert.ok(w.sent[1].s - w.sent[0].s >= 3);
  assert.equal(x.asks.length, 2);
  for (const q of x.asks) { const c = JSON.parse(q.user.slice(6)).candles; assert.ok(c["5m"] && c["15m"] && c["1h"]); }
  x.d.intercept(row("C"), HARVEST); await x.idle(w); assert.equal(w.sent.length, 3, "the next harvest asks for itself");
});

test("shadow: the question reads the list the rule was decided on", async (t) => {
  const w = world(t), x = decider("shadow"), candles = T.harvestCandles("poolA");
  const r = await w.run(x.rule({ p: row("A"), tracked: { amount_sol: 1 }, candles }));
  x.d.shadow(row("A"), HARVEST, r, candles); await x.idle(w);
  assert.equal(x.asks.length, 1); assert.equal(w.sent.length, 1);
});

test("refused once: one more try inside the question's time; refused again: the rule cashes out, not asked", async (t) => {
  for (const [answer, retryAfter, asks, requests, at] of [[(n) => (n === 1 ? 429 : null), "0", 1, 2, 19], [() => 429, "0", 0, 2, 19], [(n) => (n === 1 ? 429 : null), "5", 1, 2, 5], [() => 429, "60", 0, 1, 0], [() => 403, null, 0, 1, 0]]) {
    const w = world(t, answer, { retryAfter }), x = decider();
    const t0 = Date.now(); x.d.intercept(row("A"), HARVEST); await x.idle(w);
    assert.equal(x.asks.length, asks); assert.equal(w.sent.length, requests); assert.ok(w.sent.at(-1).s - w.sent[0].s >= at, `${w.sent.at(-1).s}`);
    assert.ok(Date.now() - t0 < 30_000); assert.equal(x.executed.length, 1);
    if (!asks) assert.equal(x.notes.at(-1)[1].source, "no_candles");
    else assert.ok(x.asks[0].timeoutMs >= 19_000, "the model keeps its time");
    await w.tick(70_000); t.mock.timers.reset(); t.mock.restoreAll();
  }
});

test("a harvest on the rule's path never takes longer than its 6 s, however long the queue", async (t) => {
  const w = world(t); const t0 = Date.now();
  const got = await w.run(Promise.all(Array.from({ length: 5 }, (_, i) => T.harvestCandles(`P${i}`)())));
  assert.ok(Date.now() - t0 <= 6000); assert.deepEqual(got.map((l) => l.length > 0), [true, true, false, false, false]);
});

test("the queue: harvests first, gaps kept, room for four harvests a minute, a pause after a refusal for the others only", async (t) => {
  world(t); const g = gate(), order = [], t0 = Date.now(); let r;
  const take = (name, o) => g.take(o).then((x) => { order.push([name, x.ok ? (Date.now() - t0) / 1000 : x.why]); });
  const w = { tick: async (ms) => { for (let i = 0; i < ms; i += 250) { await flush(); t.mock.timers.tick(250); } await flush(); } };
  take("a", { maxWaitMs: 20_000 }); take("b", { maxWaitMs: 20_000 }); take("late", { maxWaitMs: 1000 }); take("h1", { harvest: true, maxWaitMs: 5000 }); take("h2", { harvest: true, maxWaitMs: 20_000 });
  await w.tick(12_000);
  assert.deepEqual(order, [["a", 0], ["late", "no free moment in time"], ["h1", 3], ["h2", 6], ["b", 9]]);
  await w.tick(3000); order.length = 0;
  take("c", { maxWaitMs: 20_000 }); take("d", { maxWaitMs: 20_000 }); await w.tick(3000); assert.equal(g.startedLastMinute(), 6);
  r = await g.take({ maxWaitMs: 5000 }); assert.deepEqual(r, { ok: false, why: "request limit" });
  for (let i = 0; i < 4; i++) { const p = g.take({ harvest: true, maxWaitMs: 5000 }); await w.tick(3000); assert.equal((await p).ok, true); }
  await w.tick(70_000); g.refused(0);
  assert.equal((await g.take({ maxWaitMs: 5000 })).why, "source refused a request lately"); assert.equal((await g.take({ harvest: true })).ok, true);
  await w.tick(61_000); assert.equal((await g.take({})).ok, true);
});

test("random callers: never closer than the gap, never more than six a minute for the others, everybody answered in time", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: START });
  const g = gate(), starts = [], late = []; let x = 11, open = 0; const rnd = (n) => (x = (x * 48271) % 2147483647) % n;
  for (let i = 0; i < 4000; i++) {
    if (rnd(5) === 0) { const harvest = rnd(4) === 0, maxWaitMs = rnd(8000), at = Date.now(); open++; g.take({ harvest, maxWaitMs }).then((r) => { open--; if (r.ok) starts.push({ at: Date.now(), harvest }); if (Date.now() - at > maxWaitMs + 100) late.push(r); }); }
    if (rnd(300) === 0) g.refused(0);
    t.mock.timers.tick(100); await flush();
  }
  for (let i = 0; i < 100; i++) { t.mock.timers.tick(100); await flush(); } assert.equal(open, 0); assert.equal(late.length, 0); assert.ok(starts.length > 50);
  starts.forEach((s, i) => { if (i) assert.ok(s.at - starts[i - 1].at >= G.CANDLE_GAP_MS - 100); if (!s.harvest) assert.ok(starts.filter((o) => o.at <= s.at && s.at - o.at < 59_900).length <= G.PER_MINUTE - G.HARVEST_RESERVE); });
});

test("Meteora: quote-token bars in the usual shape, no bar without a trade, 8 hours at most, failure = []", async (t) => {
  const urls = []; let body = { data: [{ timestamp: 300, open: 1, high: 3, low: 1, close: 2, volume: 5 }, { timestamp: 600, open: 2, high: 2, low: 2, close: 2, volume: 0 }, { timestamp: 900, open: 2, high: 2, low: 1, close: 1, volume: 7 }] }, ok = true;
  t.mock.method(globalThis, "fetch", async (url) => { urls.push(String(url)); return { ok, status: ok ? 200 : 400, json: async () => body }; });
  const got = await fetchMeteoraCandles("P", { timeframe: "5m", limit: 288 });
  assert.equal(got.source, "meteora"); assert.deepEqual(got.map((c) => [c.timestamp, c.close, c.isGreen]), [[300, 2, true], [900, 1, false]]);
  const span = (u) => { const q = new URL(u).searchParams; return [q.get("timeframe"), q.get("end_time") - q.get("start_time")]; };
  await fetchMeteoraCandles("P", { timeframe: "1h", limit: 24 }); const m15 = await fetchMeteoraCandles("P", { timeframe: "15m", limit: 8 });
  assert.deepEqual(urls.map(span), [["5m", 28_800], ["1h", 86_400], ["5m", 7200]]); assert.deepEqual(m15.map((c) => [c.timestamp, c.volume]), [[0, 5], [900, 7]]);
  assert.deepEqual([...await fetchMeteoraCandles("P", { timeframe: "1m" })], []); assert.equal(urls.length, 3);
  ok = false; assert.deepEqual([...await fetchMeteoraCandles("P")], []); ok = true; body = null; assert.deepEqual([...await fetchMeteoraCandles("P")], []);
});

test("who falls back: dossier and agent when the source cannot be asked; the harvest never", async (t) => {
  const second = async () => Object.assign([{ timestamp: Math.floor(Date.now() / 1000) - 300, open: 1, high: 2, low: 1, close: 2, volume: 3 }], { source: "meteora" });
  const cache = createCandleCache(); cache.failed(); let n = 0;
  const agent = createAgentCandles({ cache, fetchCandles: async () => { n++; return []; }, fallback: second });
  assert.equal((await agent("P", { timeframe: "5m", limit: 12 })).source, "meteora"); assert.equal(n, 0, "not asked right after a failure");
  const d = await createDossierCandles({ fetchCandles: async () => [], fallback: second })("P"); assert.ok(d.ok); assert.equal(d.data.source, "meteora");
  const w = world(t, () => 429);
  assert.deepEqual(await w.run(T.harvestCandles("P")()), []); assert.ok(w.sent.every((r) => r.url.includes("geckoterminal")));
  for (const f of ["tools/rebalance-trend.js", "harvest-straddle.js", "straddle-decision.js", "exit-watch.js", "wallet-ops.js"]) assert.doesNotMatch(fs.readFileSync(new URL(`../${f}`, import.meta.url), "utf8"), /meteora-candles/, f);
});
