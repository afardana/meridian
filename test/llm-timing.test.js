// The model's answer time on the Telegram messages that come from a model (operator, 2026-12-30): llm-timing.js, each
// message type's text, and agentLoop / singleCompletion against local fake endpoints.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { test, after } from "node:test";
import assert from "node:assert/strict";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const REAL_ID = "secret-vendor-model-9";
if (!process.env.MERIDIAN_DATA_DIR) throw new Error("run through scripts/run-tests.js (MERIDIAN_DATA_DIR is not set)");
// Two endpoints: the gateway (first) and the last resort. The question names what they do: "[gw 200 fail] [last 100]".
const serve = (kind) => new Promise((resolve) => {
  const s = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", async () => {
      const { messages } = JSON.parse(raw);
      const all = JSON.stringify(messages);
      const m = new RegExp(`\\[${kind} (\\d+)( fail)?( tool)?\\]`).exec(all);
      await sleep(Number(m?.[1] ?? 0));
      const tool = m?.[3] && !messages.some((x) => x.role === "tool");
      const message = tool ? { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "get_wallet_balance", arguments: "{}" } }] } : { role: "assistant", content: "fine" };
      res.writeHead(m?.[2] ? 400 : 200, { "content-type": "application/json" });
      res.end(JSON.stringify(m?.[2] ? { error: { message: "no" } } : { choices: [{ message, finish_reason: tool ? "tool_calls" : "stop" }], usage: {} }));
    });
  }).listen(0, "127.0.0.1", () => resolve(s));
});
const [gw, last] = [await serve("gw"), await serve("last")];
after(() => { gw.closeAllConnections(); last.closeAllConnections(); gw.close(); last.close(); setTimeout(() => process.exit(process.exitCode ?? 0), 200).unref(); });
Object.assign(process.env, {
  LLM_BASE_URL: `http://127.0.0.1:${last.address().port}/v1`, LLM_API_KEY: "k", OPENROUTER_API_KEY: "k",
  LLM_FALLBACK_BASE_URL: `http://127.0.0.1:${gw.address().port}/v1`, LLM_FALLBACK_API_KEY: "k",
  TELEGRAM_BOT_TOKEN: "1:x", TELEGRAM_CHAT_ID: "5", PERSIST_BACKEND: "json",
});
// A fake Claude that always fails: a missing path would fall through to a real one on PATH.
const claude = path.join(process.env.MERIDIAN_DATA_DIR, "claude");
fs.writeFileSync(claude, "#!/bin/sh\necho failing >&2\nexit 1\n", { mode: 0o755 });
Object.assign(process.env, { CLAUDE_CLI_PATH: claude, PATH: "/usr/bin:/bin" });
fs.writeFileSync(path.join(process.env.MERIDIAN_DATA_DIR, "user-config.json"), JSON.stringify({ gatewayModel: REAL_ID }));

const { createLlmTiming, fmtLlmDuration, llmTookText, llmTookShort } = await import("../llm-timing.js");
const S = await import("../llm-status.js");
S.setLlmStatusNotifier(async () => {});
const V = await import("../screen-verdict-memo.js");
const D = await import("../straddle-decision.js");
const P = await import("../position-agent-text.js");
const T = await import("../telegram.js");
const { agentLoop, singleCompletion } = await import("../agent.js");
const one = { ms: 2_400, calls: 1, failed: false }, two = { ...one, calls: 2 }, none = { ms: 45_000, calls: 1, failed: true };

test("durations: seconds with one decimal, minutes from 60 s, nothing for what is no duration", () => {
  assert.deepEqual([0, 49, 50, 2_400, 59_940, 59_960, 72_000, 119_600, 600_000].map(fmtLlmDuration), ["under 0.1 s", "under 0.1 s", "0.1 s", "2.4 s", "59.9 s", "1m 0s", "1m 12s", "2m 0s", "10m 0s"]);
  for (const bad of [null, undefined, NaN, Infinity, -1, "5"]) assert.equal(fmtLlmDuration(bad), null);
  assert.deepEqual([one, two, none, null, {}].map(llmTookText), ["answered in 2.4 s", "answered in 2.4 s (2 calls)", "no usable answer in 45.0 s", "", ""]);
  assert.deepEqual([one, two, null].map(llmTookShort), ["2.4 s", "2.4 s, 2 calls", ""]);
});

test("the timer: sums its steps, a retried step is one call, null without a call, an error while it runs = no usable answer", () => {
  let t = 1000;
  const make = () => createLlmTiming({ now: () => t });
  const a = make();
  assert.equal(a.took(), null);
  a.end(); assert.equal(a.took(), null);
  a.start(); t += 500; a.start(); t += 500; // asked again after an error
  assert.deepEqual(a.took(), { ms: 1000, calls: 1, failed: false }, "a running call counts");
  a.stop(); t += 9999; a.stop();
  a.start(); t += 200; a.stop();
  a.end({ error: true }); // a tool threw, not the model
  assert.deepEqual(a.took(), { ms: 1200, calls: 2, failed: false });
  const b = make(); b.start(); t += 5; b.end({ error: true });
  assert.deepEqual(b.took(), { ms: 5, calls: 1, failed: true });
  const c = make(); c.start(); t -= 50; c.stop(); // the clock was set back
  assert.equal(c.took().ms, 0);
});

test("rolling messages: this cycle's time; without a question the last answer with its own; nothing after a restart", () => {
  S.resetLlmStatus();
  const line = (took, roleModel = "claude-cli/claude-opus-5-6") => S.formatLlmStatusLine({ roleModel, took });
  assert.match(line(null), /no LLM call since restart$/);
  assert.match(line(null, "gateway/default"), /no LLM call since restart$/);
  assert.match(line(none, "gateway/default"), /gemini-helium · no usable answer in 45\.0 s$/);
  S.recordClaudeSuccess({ role: "SCREENER", model: "claude-cli/claude-opus-5-6", took: two });
  assert.match(line(null), / · last answer just now \(2\.4 s, 2 calls\)$/);
  assert.match(line({ ms: 72_000, calls: 3, failed: false }), / · answered in 1m 12s \(3 calls\)$/);
  S.recordGatewayAnswer({ role: "GENERAL", took: one });
  assert.match(line(null, "gateway/default"), / · last answer just now \(2\.4 s\)$/);
  assert.match(line(two, "gateway/default"), / · answered in 2\.4 s \(2 calls\)$/);
  S.recordGatewayAnswer({ role: "GENERAL" });
  assert.match(line(null, "gateway/default"), / · last answer just now$/, "a time that is not known is not shown");
  S.recordProviderFailure({ role: "SCREENER", model: "x", error: new Error("dead") });
  assert.match(line(none), /LLM down.* · no usable answer in 45\.0 s$/);
  assert.match(line(null), /<code>dead<\/code>$/);
  S.resetLlmStatus();
});

test("a skipped screening cycle repeats the verdict with its time", () => {
  const at = Date.UTC(2026, 11, 30, 5);
  const show = (took) => { V.noteScreenVerdict({ at, text: "NO DEPLOY — thin", candidates: ["A-SOL"], took }); return V.skipReportWithVerdict({ base: "Skipped.", now: at + 360_000 }); };
  assert.match(show(two), /Last model verdict · 12:00 WIB \(6m ago, answered in 2\.4 s \(2 calls\)\) · A: NO DEPLOY/);
  assert.match(show(null), /\(6m ago\) · A/);
  V.resetScreenVerdict();
});

test("harvest decision: the model's time, also when its answer was unusable; none when it was not asked", async () => {
  const esc = T.escapeHTML, e = { source: "llm", action: "straddle", bins_below: 40, bins_above: 20, reason: "vol <up>" };
  assert.equal(D.straddleDecisionHtml(e, "A", esc, one), "🧭 Straddle decision — A: re-centre −40/+20 bins (model, answered in 2.4 s: vol &lt;up&gt;)");
  assert.match(D.straddleDecisionHtml({ source: "invalid", action: "cash_out", why: "prose" }, "A", esc, two), /no usable model answer: prose, after 2\.4 s, 2 calls\)$/);
  assert.match(D.straddleDecisionHtml({ source: "ceiling", action: "cash_out", why: "up" }, "A", esc, one), /not asked: up\)$/);
  // Through the decider: the notice and the action get it, the stored entry does not.
  const run = async (ask) => {
    const got = { notes: [] };
    const row = { position: "P", pool: "Q", pair: "A-SOL", pnl_pct: 3, active_bin: -420, lower_bin: -500, upper_bin: -431, bin_step: 100, total_value_sol: 1 };
    let closed = false;
    const d = D.createStraddleDecider({
      mgmt: () => ({ harvestStraddleMode: "enforce", harvestStraddleDecisionMode: "llm", rebalanceMaxCount: 2, harvestStraddleMinProceedsSol: 0.3 }),
      running: () => true, isDraining: () => false, getTracked: () => ({ position: "P", amount_sol: 1 }), closing: () => null, stateBlocker: () => null, processBlocker: () => null,
      ruleDecide: async () => ({ trend_usable: true, enforce: false, eligible: true, reason: "flat", params: {} }), gather: async () => ({}), ask,
      runExclusive: async (check, work) => ({ ran: true, result: await work() }), readRow: async () => row, execute: async (_r, a) => { got.action = a; closed = true; return "ok"; },
      isClosed: () => closed, notify: (_e, _r, took) => { got.took = took; }, note: (_a, x) => got.notes.push(x), log() {}, sleep: async () => {},
    });
    d.intercept(row, { action: "ROUND_TRIP_HARVEST", rule: "r", family: "harvest", reason: "x" });
    for (let i = 0; i < 200 && d.stats().pending; i++) await sleep(5);
    assert.ok(got.notes.every((n) => !JSON.stringify(n).includes("took")));
    return got;
  };
  const ok = await run(async () => ({ text: '{"action":"cash_out","reason":"fading"}', model: "gateway/default", llm_took: one }));
  assert.deepEqual([ok.took, ok.action.action, ok.action.llm_took], [one, "CLOSE", one]);
  const bad = await run(async () => { throw Object.assign(new Error("no provider"), { llm_took: none }); });
  assert.deepEqual([bad.took, "llm_took" in bad.action], [none, false], "the rule decided that close");
});

test("position agent: decisions, /why; an ended deferral has none", () => {
  const esc = T.escapeHTML, html = (e) => P.agentEventHtml(e, "A", esc);
  assert.match(html({ type: "close", p: { pnl_pct: 1 }, reason: "dying <pool>", took: two }), /closes<\/b> A .*dying &lt;pool&gt; · 🤖 answered in 2\.4 s \(2 calls\)$/);
  const deferral = { family: "trailing_tp", grant_pnl_pct: 3, floor_pnl_pct: 0, until: "2026-12-30T05:00:00Z", reason: "r" };
  assert.match(html({ type: "granted", deferral, took: one }), / — r · 🤖 answered in 2\.4 s$/);
  assert.doesNotMatch(html({ type: "granted", deferral }), /🤖/);
  assert.doesNotMatch(html({ type: "ended", end: "expired", deferral, pnl: 1 }), /🤖/);
  const why = (latency_ms) => P.agentWhyHtml("A", {}, [{ at: "2026-12-30T05:00:00Z", action: "hold", reason: "calm", executed: true, latency_ms }], esc);
  assert.match(why(1200), /hold<\/b> · answered in 1\.2 s\ncalm/);
  assert.doesNotMatch(why(null), /answered/);
});

test("deploy, close, swap and rebalance notices: a line when a model decided them, else the same text as before", async () => {
  const sent = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (_u, o) => { sent.push(JSON.parse(o.body).text); return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 1 } }), text: async () => "{}" }; };
  try {
    const notices = [
      (o) => T.notifyDeploy({ pair: "A-SOL", amountSol: 1, position: "P".repeat(40), tx: "t", ...o }),
      (o) => T.notifyClose({ pair: "A-SOL", pnlSol: 0.1, pnlPct: 1, deployedSol: 1, reason: "x <= 1", tx: "t", ...o }),
      (o) => T.notifySwap({ inputSymbol: "A", outputSymbol: "SOL", amountIn: 1, amountOut: 1, tx: "t", ...o }),
      (o) => T.notifyRebalance({ pair: "A-SOL", newPosition: "P".repeat(40), txs: ["t"], ...o }),
    ];
    for (const send of notices) {
      sent.length = 0;
      await send({}); await send({ llmTook: null }); await send({ llmTook: two });
      assert.equal(sent.length, 3);
      assert.equal(sent[0], sent[1]);
      assert.equal(sent[2].replace(/\n(• )?🤖 answered in 2\.4 s \(2 calls\)/, ""), sent[0]);
      assert.notEqual(sent[2], sent[0]);
    }
  } finally { globalThis.fetch = real; }
});

test("a reply keeps its text and gets the line; a long one stays inside the limit with the line and closed tags", () => {
  assert.equal(T.withLlmTook("a < b", one), "a < b\n\n🤖 answered in 2.4 s");
  assert.equal(T.withLlmTook("x", null), "x");
  const long = T.withLlmTook(`<b>${"y & ".repeat(3000)}</b>`, two);
  assert.ok(long.length <= 4096 - 40, String(long.length));
  assert.match(long, /<\/b>\n\n🤖 answered in 2\.4 s \(2 calls\)$/);
});

const chat = (goal, over = {}) => { const llmTiming = createLlmTiming(); return agentLoop(goal, 4, [], "MANAGER", "gateway/default", 200, { llmTiming, context: false, ...over }).then((r) => ({ r, took: llmTiming.took() }), (error) => ({ error, took: llmTiming.took() })); };
const near = (took, ms, calls, failed = false) => { assert.deepEqual([took.calls, took.failed], [calls, failed]); assert.ok(took.ms >= ms - 5 && took.ms < ms + 3000, `${took.ms} vs ${ms}`); };

test("agentLoop: loops beside each other keep their own times; tools are not counted; what the tool is told is the time so far", async () => {
  let told = null;
  const slowTool = async () => { await sleep(3500); return { success: true }; };
  const [a, b, c] = await Promise.all([
    chat("hold? [gw 1200]"), chat("hold? [gw 100]"),
    chat("hold? [gw 200 tool]", { toolGate: async (_n, run) => { told = String(run); return slowTool(); } }),
  ]);
  near(a.took, 1200, 1); near(b.took, 100, 1); near(c.took, 400, 2);
  assert.ok(b.took.ms < a.took.ms);
  assert.match(told, /llmTook: llmTiming\.took\(\)/);
  assert.match(S.formatLlmStatusLine({ roleModel: "gateway/default" }), /last answer just now \(\d\.\d s, 2 calls\)$/, "the last to answer, with its own time");
  assert.ok(!S.formatLlmStatusLine({ roleModel: "gateway/default" }).includes(REAL_ID));
});

test("agentLoop: a failed gateway and Claude count into the step the last resort answered; no provider = no usable answer", async () => {
  const ok = await chat("hold? [gw 300 fail] [last 300]");
  assert.equal(ok.r.content, "fine");
  near(ok.took, 600, 1);
  const dead = await chat("hold? [gw 100 fail] [last 100 fail]");
  assert.ok(dead.error);
  near(dead.took, 200, 1, true);
  assert.deepEqual(Object.keys(ok.r).sort(), ["content", "userMessage"], "the loop's result is as before");
});

test("singleCompletion: the caller's timer, fallback included; its result is as before", async () => {
  const ask = async (user) => { const llmTiming = createLlmTiming(); const r = await singleCompletion({ role: "MANAGER", model: "gateway/default", system: "s", user, timeoutMs: 8000, llmTiming }).catch((e) => e); return [r, llmTiming.took()]; };
  const [[a, ta], [b, tb]] = await Promise.all([ask("[gw 100]"), ask("[gw 300 fail] [last 300]")]);
  assert.deepEqual(a, { text: "fine", model: "gateway/default" });
  near(ta, 100, 1); near(tb, 600, 1);
  assert.equal(b.text, "fine");
  const [e, te] = await ask("[gw 50 fail] [last 50 fail]");
  assert.ok(e instanceof Error); near(te, 100, 1, true);
});

test("wiring: the screening cycle and the notices take their own time, never a shared one", () => {
  const src = fs.readFileSync(new URL("../index.js", import.meta.url), "utf8");
  const cycle = src.slice(src.indexOf("export async function runScreeningCycle"), src.indexOf("async function maybeRelaxOnStarvation"));
  assert.equal(cycle.match(/createLlmTiming\(\)/g).length, 1);
  assert.match(cycle, /"SCREENER", config\.llm\.screeningModel, 2048, \{\n\s+llmTiming,/);
  assert.match(cycle, /noteScreenVerdict\(\{[^\n]+took: llmTiming\.took\(\) \}\)/);
  const ex = fs.readFileSync(new URL("../tools/executor.js", import.meta.url), "utf8");
  assert.equal(ex.match(/^\s+llmTook,$|, llmTook \}\)/gm).length, 4);
  assert.doesNotMatch(fs.readFileSync(new URL("../llm-timing.js", import.meta.url), "utf8"), /^(let|import) /m);
});
