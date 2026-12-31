// llm-decision-feed.js: each source, the contract, the limits, what must never reach the document, and that
// a broken feed changes nothing.
process.env.OPENAI_API_KEY = "mock-key";
process.env.OPENROUTER_API_KEY = "mock-openrouter-value-123456";
process.env.WALLET_PRIVATE_KEY = "mock-wallet-secret-value-98765";
process.env.LLM_FALLBACK_BASE_URL = "";
process.env.LLM_FALLBACK_API_KEY = "";
process.env.PERSIST_BACKEND = "json";
process.env.DRY_RUN = "true";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@solana/web3.js";

// A provider that answers what the test queued; nothing leaves this machine.
let replies = [];
const server = http.createServer((req, res) => {
  req.resume().on("end", () => {
    const r = replies.shift() ?? { status: 400, body: { error: { message: "nothing queued" } } };
    res.writeHead(r.status ?? 200, { "content-type": "application/json" }).end(JSON.stringify(r.body));
  });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
after(() => server.close());
process.env.LLM_BASE_URL = `http://127.0.0.1:${server.address().port}/v1`;

const F = await import("../llm-decision-feed.js");
const D = await import("../straddle-decision.js");
const { config } = await import("../config.js");
const { agentLoop } = await import("../agent.js");

const addr = () => Keypair.generate().publicKey.toBase58();
const POOL = addr(), POOL2 = addr(), POS = addr(), POS2 = addr(), WALLET = addr();
const rows = { [POS]: { pool_name: "ALFA-SOL", pool: POOL, amount_sol: 1.5, instruction: "sell everything when the moon is full" }, [POS2]: { pool_name: "BETA-SOL", pool: POOL2, amount_sol: 2 } };

function rig(o = {}) {
  const x = { doc: { schema_version: 1, updated_at: null, entries: [] }, sets: 0, archived: [], warned: [], clock: Date.parse("2026-12-29T03:00:00Z") };
  x.store = { get: () => { if (o.broken) throw new Error("store down"); return x.doc; }, set: (d) => { x.sets++; x.doc = d; } };
  x.feed = F.createDecisionFeed({ store: x.store, archive: (n, items, opts) => x.archived.push([n, items, opts]), now: () => x.clock, warn: (t) => x.warned.push(t), getRow: (a) => rows[a] ?? null });
  x.top = () => { assert.deepEqual(F.feedProblems(x.doc), []); return x.doc.entries[0]; };
  return x;
}
/** Plays one loop. `tools` = [name, args, result]. */
function play(x, trace, { by = { model: "gateway/default" }, failed = [], tools = [], content = "", noToolFallback = false, error = false } = {}) {
  trace.step();
  for (const f of failed) trace.failed(f);
  x.clock += 9_400;
  trace.answered(by);
  for (const [name, args, result] of tools) trace.tool({ name, args, result });
  if (error) trace.error(); else trace.done({ content, noToolFallback });
}
const candidate = (name, pool, o = {}) => ({ pool: { name, pool, tvl: 142_300, fee_active_tvl_ratio: 0.7924, volume_window: 88_400, mcap: 2_140_000, token_age_hours: 31, price_change_pct: 12.4, fee_pct: 2, metrics_window: "1h", ...o }, ti: { audit: { top_holders_pct: 18.4, bot_holders_pct: 41 } } });
const passing = [candidate("ALFA-SOL", POOL), candidate("BETA-SOL", POOL2)];
const checks = new Map([[POOL, { status: "ok" }], [POOL2, { status: "refused", reason: "Pool tx/min 1.2 is below minTxPerMin 2" }]]);
const WON = "🚀 DEPLOYED\n\nALFA-SOL\n\n   WHY THIS WON\n   Fees are steady.\n   Risk: thin book.";
const DECLINE = "⛔ NO DEPLOY\n\nCycle finished with no valid entry.\n\nBEST LOOKING CANDIDATE\nBETA\n\nWHY SKIPPED\nVolume is **fading**.\nNothing else qualified.\n\nREJECTED\nALFA: weak";

test("model names: one place, known labels only", () => {
  const L = (model, provider) => F.modelLabel({ model, provider });
  assert.equal(L("gateway/default"), "Gateway model");
  assert.equal(L("vendor/some-private-id", "gateway"), "Gateway model");
  assert.equal(L("claude-cli/claude-opus-5-6"), "Claude Opus"); assert.equal(L("claude-cli/sonnet"), "Claude Sonnet");
  assert.equal(L("claude-cli/claude-haiku-5-5"), "Claude Haiku"); assert.equal(L("anthropic/claude-fable-5.2"), "Claude Fable");
  for (const id of ["custom-fallback", "last-resort", "google/gemini-helium", "vendor/x", "claude-cli/claude-next-9"]) assert.equal(L(id), "Fallback model", id);
  assert.equal(L(null), null);
  assert.equal(F.failureWhy({ why: "timeout (45 s)", ms: 22_100 }), "too slow (22 s)");
  assert.equal(F.failureWhy({ why: "HTTP 500 from https://secret.host", ms: 3 }), "error 500");
  assert.equal(F.failureWhy({ why: "model secret-chat-9 exploded" }), "failed");
  assert.equal(F.failureWhy({ skipped: true }), "paused after failures");
});

test("screening: a deploy with the real result, the fallback and the reason part", () => {
  const x = rig();
  play(x, x.feed.screeningTrace({ passing, checks }), {
    failed: [{ provider: "gateway", why: "timeout (45 s)", ms: 22_000 }], by: { model: "claude-cli/claude-opus-5-6" }, content: WON,
    tools: [["deploy_position", { pool_address: POOL, amount_y: 1.5, low_conviction: true }, { success: true, position: POS, pool_name: "ALFA-SOL", bin_range: { min: -560, max: -500, active: -505 }, amount_y: 1.4, amount_sol: 1.5 }]],
  });
  const e = x.top();
  assert.deepEqual([e.kind, e.action, e.pair, e.pool, e.position, e.decided_by, e.model, e.fallback_from, e.fallback_why, e.latency_s, e.conviction, e.size_sol, e.bins_below, e.bins_above, e.executed],
    ["deploy", "deployed", "ALFA-SOL", POOL, POS, "model", "Claude Opus", "Gateway model", "too slow (22 s)", 9.4, "low", 1.5, 55, 5, true]);
  assert.equal(e.reason, "Fees are steady.\nRisk: thin book.");
  assert.deepEqual(e.candidates, [{ pair: "ALFA-SOL", pool: POOL, chosen: true, check: "ok", check_why: null }, { pair: "BETA-SOL", pool: POOL2, chosen: false, check: "refused", check_why: "Pool tx/min 1.2 is below minTxPerMin 2" }]);
  assert.deepEqual(e.facts.slice(0, 3), [{ label: "TVL", value: "$142K" }, { label: "Fee/TVL 1h", value: "0.79 %" }, { label: "Volume 1h", value: "$88K" }]);
  assert.ok(!/bot|41/i.test(JSON.stringify(e.facts)));
});

test("screening: decline, refusal, dry run, no usable answer", () => {
  const x = rig();
  play(x, x.feed.screeningTrace({ passing, checks }), { content: DECLINE });
  let e = x.top();
  assert.deepEqual([e.action, e.pair, e.pool, e.reason, e.executed, e.conviction, e.model], ["declined", "BETA-SOL", POOL2, "Volume is fading.\nNothing else qualified.", null, null, "Gateway model"]);
  for (const name of ["**BETA-SOL**", "beta — thin", "`BETA` (2 %)"]) {
    play(x, x.feed.screeningTrace({ passing, checks }), { content: DECLINE.replace("BEST LOOKING CANDIDATE\nBETA", `**BEST LOOKING CANDIDATE**\n${name}`) });
    assert.deepEqual([x.top().pair, x.top().pool], ["BETA-SOL", POOL2], name);
  }
  play(x, x.feed.screeningTrace({ passing, checks }), { content: "NO DEPLOY: none of these is good." });
  assert.equal(x.top().reason, "NO DEPLOY: none of these is good."); assert.equal(x.top().pair, null);
  play(x, x.feed.screeningTrace({ passing, checks }), { content: DECLINE, tools: [["deploy_position", { pool_address: POOL, amount_y: 1 }, { blocked: true, reason: `Already have an open position in pool ${POOL}.` }]] });
  e = x.top();
  assert.deepEqual([e.action, e.executed, e.position, e.conviction, e.not_executed_why], ["refused", false, null, "full", "Already have an open position in pool <address>."]);
  play(x, x.feed.screeningTrace({ passing, checks }), { tools: [["deploy_position", { pool_address: POOL }, { dry_run: true }]] });
  assert.deepEqual([x.top().action, x.top().executed, x.top().not_executed_why, x.top().reason], ["deployed", false, "dry run", null]);
  play(x, x.feed.screeningTrace({ passing, checks }), { error: true });
  play(x, x.feed.screeningTrace({ passing, checks }), { content: "No action this cycle — the model returned no tool call.", noToolFallback: true });
  play(x, x.feed.screeningTrace({ passing, checks }), { content: "Max steps reached. Review logs for partial progress." });
  e = x.top();
  assert.deepEqual([e.action, e.decided_by, e.model, e.reason], ["no_answer", "rule", null, null]);
  assert.equal(x.doc.entries.length, 8, "an outage is one entry");
  assert.deepEqual(e.facts[0], { label: "Repeated", value: "3 times since 29 Dec 10:01 WIB" });
});

test("management: one entry per position asked, its own lines, the note never", () => {
  const x = rig();
  const positions = [
    { position: POS, pair: "ALFA-SOL", pool: POOL, pnl_pct: 4.217, in_range: false, minutes_out_of_range: 12, fee_per_tvl_24h: 3.1, total_value_sol: 1.6, instruction: rows[POS].instruction },
    { position: POS2, pair: "BETA-SOL", pool: POOL2, pnl_pct: -1.2, in_range: true },
  ];
  const actions = new Map([[POS, { action: "INSTRUCTION" }], [POS2, { action: "REVIEW", reason: "yield_decay" }]]);
  const content = 'ALFA: closed, the condition "sell everything when the moon is full" is met.\nBETA: hold, volume is fine.';
  play(x, x.feed.managementTrace({ positions, actions }), { content, tools: [["close_position", { position_address: POS }, { success: true }]] });
  const [a, b] = [POS, POS2].map((p) => x.doc.entries.find((e) => e.position === p));
  assert.deepEqual([a.kind, a.action, a.executed, a.pnl_pct, a.size_sol, a.facts[0].value], ["management", "close", true, 4.22, 1.5, "note on the position"]);
  assert.equal(a.reason, 'ALFA: closed, the condition "[operator text]" is met.');
  assert.deepEqual([b.action, b.executed, b.reason, b.facts[0].value], ["hold", null, "BETA: hold, volume is fine.", "health alert: yield_decay"]);
  assert.ok(!JSON.stringify(x.doc).includes("moon"));
  // the same look again and again is one entry
  for (let i = 0; i < 3; i++) { x.clock += 180_000; play(x, x.feed.managementTrace({ positions: [positions[1]], actions }), { content: "BETA: hold." }); }
  assert.equal(x.doc.entries.length, 2);
  assert.deepEqual([x.top().id, x.top().facts[0].value.slice(0, 7)], [b.id, "4 times"]);
  play(x, x.feed.managementTrace({ positions: [positions[1]], actions }), { content: "BETA: closing", tools: [["close_position", { position_address: POS2 }, { blocked: true, reason: "Position is On Hold" }]] });
  assert.deepEqual([x.top().action, x.top().executed, x.top().not_executed_why], ["close", false, "Position is On Hold"]);
});

test("chat: deploys and closes the model called, without the operator's words", () => {
  const x = rig();
  const text = "please deploy one sol into that funny frog pool";
  play(x, x.feed.chatTrace({ text, role: "GENERAL" }), { content: "The balance is 3 SOL." });
  assert.equal(x.sets, 0, "a chat without a money decision is no entry");
  play(x, x.feed.chatTrace({ text, role: "GENERAL" }), { content: "Deployed one sol into that funny frog pool as asked.", tools: [["deploy_position", { pool_address: POOL, pool_name: "FROG-SOL", amount_y: 1 }, { success: true, position: POS, amount_y: 1 }]] });
  assert.deepEqual([x.top().kind, x.top().action, x.top().pair, x.top().reason], ["deploy", "deployed", "FROG-SOL", "Deployed [operator text] as asked."]);
  play(x, x.feed.chatTrace({ text: "close it" }), { content: "Closed.", tools: [["close_position", { position_address: POS }, { success: true }], ["close_position", { position_address: WALLET }, { error: "x" }]] });
  assert.deepEqual([x.top().kind, x.top().action, x.top().position], ["management", "close", POS]);
  play(x, x.feed.chatTrace({ text, role: "SCREENER" }), { content: "NO DEPLOY: too thin." });
  assert.equal(x.top().action, "declined");
  play(x, x.feed.chatTrace({ text }), { content: "no", tools: [["deploy_position", { pool_address: WALLET, amount_y: 1 }, { blocked: true, reason: `not a pool: ${WALLET}` }]] });
  assert.equal(x.top().action, "refused");
  assert.ok(!JSON.stringify(x.doc).includes(WALLET));
  // a second close in one run is blocked: its own entry, unless that position was just closed
  const n = x.doc.entries.length, blocked = { blocked: true, reason: "only one close per run: not attempted" };
  play(x, x.feed.chatTrace({ text: "close both" }), { content: "One closed.", tools: [["close_position", { position_address: POS }, { success: true }], ["close_position", { position_address: POS2 }, blocked], ["close_position", { position_address: POS2 }, blocked], ["close_position", { position_address: POS }, blocked]] });
  assert.equal(x.doc.entries.length, n + 2);
  assert.deepEqual(x.doc.entries.slice(0, 2).map((e) => [e.position, e.executed]).sort(), [[POS, true], [POS2, false]].sort());
});

test("straddle: same entry from the decision to its outcome; not asked is no entry", () => {
  const x = rig();
  const base = { at: "2026-12-29T02:00:00.000Z", mode: "llm", source: "llm", action: "straddle", bins_below: 40, bins_above: 20, base_share: 0.33, reason: "volume holds", rule_would: "cash_out", model: "claude-cli/claude-sonnet-5-6", latency_ms: 8210, pnl_pct_at_decision: 3.2, executed: true, not_executed_why: null, fallback: { from: "Gateway model", why: "too slow (22 s)" } };
  x.feed.noteStraddle(POS, base);
  const e = x.top();
  assert.deepEqual([e.kind, e.action, e.pair, e.model, e.fallback_from, e.latency_s, e.rule_would, e.executed, e.size_sol, e.pnl_pct], ["straddle", "recentre", "ALFA-SOL", "Claude Sonnet", "Gateway model", 8.2, "cash_out", true, 1.5, 3.2]);
  x.clock += 1; x.feed.noteStraddle(POS, { ...base, executed: false, not_executed_why: "straddle failed at stage A" });
  assert.equal(x.doc.entries.length, 1);
  assert.deepEqual([x.top().id, x.top().executed, x.top().not_executed_why], [e.id, false, "straddle failed at stage A"]);
  for (const source of ["ceiling", "no_candles"]) x.feed.noteStraddle(POS, { ...base, at: "2026-12-29T02:10:00.000Z", source });
  assert.equal(x.doc.entries.length, 1);
  x.feed.noteStraddle(POS2, { ...base, at: "2026-12-29T02:20:00.000Z", source: "timeout", action: "cash_out", reason: null, model: null, bins_below: null, bins_above: null });
  assert.deepEqual([x.top().action, x.top().decided_by, x.top().model, x.top().facts[0].value], ["cash_out", "rule", null, "none in time"]);
});

test("position agent rows", () => {
  const x = rig();
  const row = { decision_id: "pa-1", position_address: POS, pool_address: POOL, pair: "ALFA-SOL", mode: "on", trigger_kind: "rule_breach", asked_at: "2026-12-29T02:00:00.000Z", latency_ms: 2100, provider: "gateway", model: "gateway/default", outcome: "answered", action: "defer", family: "trailing_tp", minutes: 12, floor_pnl_pct: -2.5, reason: "a wick", accepted: true, executed: false, why_not: null, pnl_pct_at_ask: 2.31, context: "never stored" };
  x.feed.noteAgent(row, "sell everything");
  assert.deepEqual([x.top().id, x.top().action, x.top().executed, x.top().model, x.top().latency_s, x.top().pnl_pct], ["pa-1", "defer", true, "Gateway model", 2.1, 2.31]);
  for (const outcome of ["not_asked", "dropped"]) x.feed.noteAgent({ ...row, decision_id: outcome, outcome });
  assert.equal(x.doc.entries.length, 1);
  x.feed.noteAgent({ ...row, decision_id: "pa-2", asked_at: "2026-12-29T02:01:00.000Z", outcome: "late", action: null, provider: null, model: null, accepted: false, why_not: "late" });
  assert.deepEqual([x.top().action, x.top().decided_by, x.top().not_executed_why], ["no_answer", "rule", "late"]);
  x.feed.noteAgent({ ...row, decision_id: "pa-3", asked_at: "2026-12-29T02:02:00.000Z", action: "close", accepted: false, why_not: "second_look_required" });
  assert.deepEqual([x.top().action, x.top().executed], ["close", false]);
  assert.ok(!JSON.stringify(x.doc).includes("never stored"));
});

test("nothing private reaches the document, whatever the texts hold", () => {
  const saved = { ...config.llm };
  Object.assign(config.llm, { gatewayModel: "acme/secret-chat-9", claudeCliFallbackModel: "acme/secret-chat-9" });
  try {
    const x = rig();
    const bad = [
      "acme/secret-chat-9", "Secret Chat 9", "claude-cli/claude-opus-5-6", "claude-sonnet-5-6", "google/gemini-helium", "gateway/default", "https://inner.example.net/v1?k=1", "inner.example.net:8443", "10.1.2.3",
      process.env.WALLET_PRIVATE_KEY, process.env.OPENROUTER_API_KEY, WALLET, "sk-abcdefghijklmnopqrstuv",
    ];
    const hostile = `<think>hidden plan</think>${bad.join(" | ")}\nBots 41%, TVL is fine. bot_holders_pct=41; good\u202e\u0000\u200b end\n45% of holders are bots`;
    const hostilePool = candidate(`${WALLET} bots 41%`, POOL, { metrics_window: hostile });
    play(x, x.feed.screeningTrace({ passing: [hostilePool], checks: new Map([[POOL, { status: "refused", reason: hostile }]]) }), {
      by: { model: "acme/secret-chat-9" }, failed: [{ model: "acme/secret-chat-9", why: hostile }], content: hostile,
      tools: [["deploy_position", { pool_address: POOL, conviction: hostile }, { error: hostile, pool_name: hostile }]],
    });
    play(x, x.feed.managementTrace({ positions: [{ position: POS, pair: hostile, pool: hostile, pnl_pct: hostile }], actions: new Map([[POS, { action: "REVIEW", reason: hostile }]]) }), { content: hostile });
    x.feed.noteStraddle(POS, { at: "2026-12-29T02:00:00.000Z", source: "llm", action: "cash_out", reason: hostile, model: hostile, clamped: hostile, not_executed_why: hostile, rule_would: hostile, fallback: { from: hostile, why: hostile } });
    x.feed.noteAgent({ decision_id: hostile, asked_at: "2026-12-29T02:00:00.000Z", outcome: "answered", action: "hold", pair: hostile, position_address: hostile, reason: hostile, model: hostile, trigger_kind: hostile, family: hostile, why_not: hostile });
    assert.deepEqual(F.feedProblems(x.doc), []);
    assert.equal(x.doc.entries.length, 4); assert.deepEqual(x.warned, []);
    const all = JSON.stringify(x.doc);
    for (const b of [...bad, "acme", "secret-chat", "inner.example", "hidden plan", "\u202e", "\u200b"]) assert.ok(!all.toLowerCase().includes(b.toLowerCase()), b);
    assert.ok(!/bots?\b|bot_|41/i.test(all.replace(/"(?:id|at|updated_at|pool|position)":"[^"]*"/g, "")), "bot-holder share");
    assert.ok(x.doc.entries.some((e) => /TVL is fine/.test(e.reason)), "the rest of the line stays");
  } finally { Object.assign(config.llm, saved); }
});

test("a position-agent close counts as executed only when the position is closed", () => {
  const x = rig();
  const row = { position_address: POS, asked_at: "2026-12-29T02:00:00.000Z", outcome: "answered", action: "close", reason: "r", provider: "gateway", accepted: true, executed: true };
  const got = (o) => { x.feed.noteAgent({ ...row, decision_id: `c${x.sets}`, ...o }); const e = x.doc.entries.find((v) => v.id === `c${x.sets - 1}`); return [e.executed, e.not_executed_why]; };
  assert.deepEqual(got({ closed: true }), [true, null]);
  assert.deepEqual(got({ closed: false }), [false, "the close did not complete"]);
  assert.deepEqual(got({ closed: false, accepted: false, executed: false, why_not: "second_look_required" }), [false, "second_look_required"]);
});

test("the operator's earlier messages and the notes on open positions stay out of a chat entry", () => {
  const x = rig();
  const feed = F.createDecisionFeed({ store: x.store, getRow: (a) => rows[a], getNotes: () => [rows[POS].instruction, null], archive() {} });
  const history = [{ role: "user", content: "my cousin says frogs always win" }, { role: "assistant", content: "Noted." }];
  play(x, feed.chatTrace({ text: "ok do it", history }), { content: "Closed: my cousin says frogs always win, and sell everything when the moon is full. Noted.", tools: [["close_position", { position_address: POS2 }, { success: true }]] });
  assert.equal(x.top().reason, "Closed: [operator text], and [operator text]. Noted.");
});

test("hosts and model ids no setting names are masked; token names, pairs and figures are not", () => {
  const before = process.env.LLM_FALLBACK_BASE_URL;
  try {
    for (const [url, text, want] of [
      ["http://llm01/v1", "asked llm01, LLM01: fine; llm012 stays", "asked <host>, <host>: fine; llm012 stays"],
      ["https://ai-gw7.corp.example/v1", "ai-gw7 and ai-gw7.corp.example", "<host> and <secret>"],
      ["", "getaddrinfo ENOTFOUND box9 (EAI_AGAIN box9), connect ECONNREFUSED box9:44", "getaddrinfo ENOTFOUND <host> (EAI_AGAIN <host>), connect ECONNREFUSED <host>"],
    ]) { process.env.LLM_FALLBACK_BASE_URL = url; assert.equal(F.cleanText(text, 300), want); }
  } finally { process.env.LLM_FALLBACK_BASE_URL = before; }
  for (const id of ["gpt-5.2", "gpt-4o-mini", "qwen3-max", "vendor/foo-chat", "vendor/foo-chat-9", "deepseek-chat", "deepseek/deepseek-r2:free", "llama-3.3-70b-instruct", "grok-4", "Qwen3-Max", "openai/gpt-oss-120b", "o3-mini", "glm-5.3-flash", "mistral-large"]) assert.equal(F.cleanText(`I am ${id}.`, 200), "I am <model>.", id);
  for (const t of ["GROK4 and GROK-SOL, GPT-SOL, GPT5-SOL, LLAMA-SOL, qwen3-SOL", "fee/TVL 0.79 %, volume/tvl 1.2, 1h/24h, and/or", "SOL/USDC at $1.5K, 2-4 bins, −40/+20 bins, top-10 share 18.4 %", "low-yield close, in/out-of-range, win/loss-ratio, all-time-high", "META-SOL, GEMINI-SOL, PHI-SOL"]) assert.equal(F.cleanText(t, 300), t);
});

test("limits: 150 entries, 300 KB, overflow archived, reason and lists cut", () => {
  const x = rig();
  const many = Array.from({ length: 12 }, (_, i) => candidate(`T${i}-SOL`, addr()));
  for (let i = 0; i < 160; i++) play(x, x.feed.screeningTrace({ passing: i ? [] : many }), { content: `NO DEPLOY ${i}` });
  assert.equal(x.doc.entries.length, 150); assert.equal(x.archived.length, 10);
  assert.deepEqual([x.archived[0][0], x.archived[0][1][0].reason, x.archived[0][2]], ["llm-decisions", "NO DEPLOY 0", { tsField: "at" }]);
  assert.equal(x.archived[0][1][0].candidates.length, 8);
  for (let i = 0; i < 150; i++) play(x, x.feed.screeningTrace({ passing: many }), { content: `NO DEPLOY ${i} ${"界 ".repeat(2000)}` });
  assert.deepEqual(F.feedProblems(x.doc), []);
  assert.ok(x.doc.entries.length < 150 && x.doc.entries.length > 30);
  assert.equal(Array.from(x.top().reason).length, 1500);
  const t0 = performance.now(); play(x, x.feed.screeningTrace({ passing: many }), { content: "NO DEPLOY" });
  assert.ok(performance.now() - t0 < 200);
});

test("first fill: once, from kept harvest decisions", () => {
  const x = rig();
  const d = (at) => ({ at, source: "llm", action: "cash_out", reason: "fading", model: "gateway/default", executed: true });
  const rec = { position: POS2, pool: POOL2, pool_name: "BETA-SOL", amount_sol: 2, straddle_decision: [d("2026-12-28T02:00:00.000Z"), { ...d("2026-12-28T03:00:00.000Z"), source: "no_candles" }] };
  x.feed.seed([{ position: POS, pool: POOL, pool_name: "ALFA-SOL", straddle_decision: [d("2026-12-29T01:00:00.000Z")] }, rec], [rec]);
  assert.deepEqual(x.doc.entries.map((e) => e.pair), ["ALFA-SOL", "BETA-SOL"]); x.top();
  x.feed.seed([rec], []); assert.equal(x.sets, 1);
  const y = rig(); y.feed.seed([], []); assert.deepEqual(F.feedProblems(y.doc), []); y.feed.seed([rec], []); assert.equal(y.sets, 1);
});

test("the refresh: at most every 5 min, entries untouched, not after a newer write", () => {
  const x = rig();
  x.feed.touch(); assert.equal(x.sets, 1); assert.deepEqual(F.feedProblems(x.doc), []);
  x.feed.touch(); x.clock += 299_000; x.feed.touch(); assert.equal(x.sets, 1);
  play(x, x.feed.screeningTrace({ passing, checks }), { content: DECLINE });
  const { entries } = x.doc; x.clock += 200_000; x.feed.touch(); assert.equal(x.sets, 2);
  x.clock += 100_000; x.feed.touch(); assert.equal(x.sets, 3);
  assert.deepEqual(x.doc.entries, entries); assert.equal(x.doc.updated_at, new Date(x.clock).toISOString());
  rig({ broken: true }).feed.touch();
});

test("the validator refuses a document outside the contract", () => {
  const x = rig(); play(x, x.feed.screeningTrace({ passing, checks }), { content: DECLINE });
  const bad = (fn) => { const d = structuredClone(x.doc); fn(d, d.entries[0]); return F.feedProblems(d).length > 0; };
  for (const fn of [(d) => { d.schema_version = 2; }, (d, e) => { e.kind = "x"; }, (d, e) => { e.extra = 1; }, (d, e) => { delete e.model; }, (d, e) => { e.model = "raw-id"; }, (d, e) => { e.executed = "yes"; }, (d, e) => { e.reason = "x".repeat(1501); }, (d, e) => { e.pool = "nope"; }, (d, e) => { d.entries.push(e); }]) assert.ok(bad(fn), String(fn));
  assert.ok(F.feedProblems(null).length);
});

test("a store that throws: no source notices, one log line", () => {
  const x = rig({ broken: true });
  play(x, x.feed.screeningTrace({ passing, checks }), { content: DECLINE });
  play(x, x.feed.managementTrace({ positions: [{ position: POS }] }), { content: "hold" });
  play(x, x.feed.chatTrace({ role: "SCREENER" }), { content: "NO DEPLOY" });
  x.feed.noteStraddle(POS, { at: "2026-12-29T02:00:00.000Z", source: "llm", action: "cash_out" }); x.feed.noteAgent({ outcome: "answered", action: "hold", asked_at: 0 }); x.feed.noteAgent(null); x.feed.seed(null, null);
  const t = x.feed.screeningTrace({ passing: [null, 5], checks: null }); t.tool({}); t.done(null); t.done(null); t.error();
  assert.equal(x.warned.length, 1); assert.equal(x.sets, 0);
});

test("the straddle decider acts the same with the feed on, broken and absent", async () => {
  const wait = async (fn) => { for (let i = 0; !fn(); i++) { assert.ok(i < 2000); await new Promise((r) => setTimeout(r, 2)); } };
  const run = async (feed, ask) => {
    const out = { executed: [], notes: [], logs: [], notified: [] };
    const closed = new Set();
    const row = { position: POS, pool: POOL, pair: "ALFA-SOL", pnl_pct: 3.2, active_bin: -420, lower_bin: -500, upper_bin: -431, bin_step: 100, total_value_sol: 1.03 };
    const d = D.createStraddleDecider({
      mgmt: () => ({ harvestStraddleMode: "enforce", harvestStraddleDecisionMode: "llm", rebalanceMaxCount: 2, harvestStraddleMinProceedsSol: 0.3 }),
      running: () => true, isDraining: () => false, getTracked: () => ({ position: POS, amount_sol: 1 }), closing: () => null,
      ruleDecide: async () => ({ trend_usable: true, enforce: true, eligible: true, reason: "up", params: { shape: "spot", bins: 34, ratio: 0.5, inPlace: true } }),
      gather: async () => ({}), ask: () => F.withFallbackLabels(ask), stateBlocker: () => null, processBlocker: () => null,
      runExclusive: async (check, work) => ({ ran: true, result: await work() }), readRow: async () => row,
      execute: async (r, action, opts) => { out.executed.push(action); if (action.action === "STRADDLE") opts.onStraddleResult({ success: false, stage: "A", error: "x" }); else closed.add(POS); return "report"; },
      isClosed: (a) => closed.has(a), notify: (e) => out.notified.push(e.action), log: (c, t) => out.logs.push(t), now: () => 1_800_000_000_000, sleep: async () => {},
      note: (a, e) => { out.notes.push(e); feed?.noteStraddle(a, e); },
    });
    assert.equal(d.intercept(row, { action: "ROUND_TRIP_HARVEST", rule: "r", family: "harvest", reason: "x" }), true);
    await wait(() => d.stats().pending === 0);
    return out;
  };
  const asks = [
    async (onFailed) => { onFailed({ provider: "gateway", why: "timeout (22 s)", ms: 22_000 }); return { text: '{"action":"straddle","bins_below":40,"bins_above":20,"reason":"holds"}', model: "claude-cli/claude-sonnet-5-6" }; },
    async () => ({ text: '{"action":"cash_out","reason":"fading"}', model: "gateway/default" }),
    async () => ({ text: "hm", model: "gateway/default" }), async () => { throw new Error("no provider"); },
  ];
  for (const ask of asks) {
    const on = rig(), broken = rig({ broken: true });
    const base = await run(null, ask);
    assert.deepEqual(await run(on.feed, ask), base); assert.deepEqual(await run(broken.feed, ask), base);
    assert.equal(on.doc.entries.length, 1); assert.equal(on.top().executed, base.notes.at(-1).executed);
    if (ask === asks[0]) assert.deepEqual([on.top().fallback_from, on.top().fallback_why], ["Gateway model", "too slow (22 s)"]);
  }
});

test("agentLoop: same result with and without a trace, also when the feed is broken; an outage is recorded", async () => {
  const say = (content) => ({ body: { choices: [{ message: { role: "assistant", content } }], usage: {} } });
  const loop = (feed) => agentLoop("deploy the best candidate", 3, [], "SCREENER", "vendor/plain-model", 200, feed ? { decisionTrace: feed.screeningTrace({ passing, checks }) } : {});
  const x = rig(), y = rig({ broken: true });
  replies = [say(DECLINE), say(DECLINE), say(DECLINE)];
  const plain = await loop(null);
  assert.deepEqual(await loop(x.feed), plain); assert.deepEqual(await loop(y.feed), plain);
  assert.deepEqual([x.top().action, x.top().model, x.top().pair], ["declined", "Fallback model", "BETA-SOL"]);
  replies = [];
  const text = async (f) => { try { await loop(f); } catch (e) { return e.message; } return "no error"; };
  const err = await text(null);
  assert.match(err, /nothing queued/); assert.equal(await text(x.feed), err); assert.equal(await text(y.feed), err);
  assert.equal(x.top().action, "no_answer");
});

test("agentLoop: a second close in one run reaches the trace as blocked, a second deploy does not", async () => {
  const call = (name, args, id) => ({ id, type: "function", function: { name, arguments: JSON.stringify(args) } });
  const calls = (...tool_calls) => ({ body: { choices: [{ message: { role: "assistant", content: null, tool_calls } }] } });
  const seen = [];
  const decisionTrace = { step() {}, failed() {}, answered() {}, done() {}, error() {}, tool: (t) => seen.push([t.name, t.args.position_address ?? t.args.pool_address, t.result.blocked === true, t.result.reason]) };
  const run = (role, ...answers) => { seen.length = 0; replies = [...answers, { body: { choices: [{ message: { role: "assistant", content: "done" } }] } }]; return agentLoop("go", 4, [], role, "vendor/plain-model", 200, { decisionTrace, toolGate: async () => ({ success: true }) }); };
  await run("MANAGER", calls(call("close_position", { position_address: POS }, "a"), call("close_position", { position_address: POS2 }, "b")), calls(call("close_position", { position_address: POS2 }, "c")));
  const no = "only one close per run: not attempted";
  assert.deepEqual(seen, [["close_position", POS, false, undefined], ["close_position", POS2, true, no], ["close_position", POS2, true, no]]);
  await run("SCREENER", calls(call("deploy_position", { pool_address: POOL }, "a"), call("deploy_position", { pool_address: POOL2 }, "b")));
  assert.deepEqual(seen.map((s) => s[1]), [POOL]);
});

test("a close that was handed back, refused or came too late ends as not executed, with the reason", async () => {
  // management: agent.js reports what the toolGate answered (index.js createJudgmentGate, wallet-ops.js)
  const call = (name, args) => ({ body: { choices: [{ message: { role: "assistant", content: null, tool_calls: [{ id: "a", type: "function", function: { name, arguments: JSON.stringify(args) } }] } }] } });
  for (const [result, why] of [
    [{ success: false, blocked: true, error: "the position has changed since the question. Nothing was executed; it is judged again next cycle." }, /has changed since the question/],
    [{ success: false, already_closed: true, error: "Position is already closed and recorded" }, /already closed/],
    [{ success: false, deferred: true, error: "put off after waiting 13 s; the exit rules judge the position again" }, /put off after waiting 13 s/],
  ]) {
    const x = rig();
    let got;
    replies = [call("close_position", { position_address: POS }), { body: { choices: [{ message: { role: "assistant", content: "ALFA-SOL: closed, volume is gone" } }] } }];
    await agentLoop("judge", 4, [], "MANAGER", "vendor/plain-model", 200, {
      decisionTrace: x.feed.managementTrace({ positions: [{ position: POS, pair: "ALFA-SOL", pool: POOL }], actions: new Map([[POS, { action: "REVIEW", reason: "volume" }]]) }),
      toolGate: async (name, run, args) => { got = [name, typeof run, args.position_address]; return result; },
    });
    assert.deepEqual(got, ["close_position", "function", POS]);
    const e = x.top();
    assert.deepEqual([e.action, e.executed], ["close", false]);
    assert.match(e.not_executed_why, why);
  }
  // a harvest cashed out by the model: its close was put off, or another close was first
  for (const [other, why] of [[false, /put off after waiting 13 s/], [true, /already closed/]]) {
    const x = rig();
    let closed = false;
    const row = { position: POS, pool: POOL, pair: "ALFA-SOL", pnl_pct: 3.2, active_bin: -420, lower_bin: -500, upper_bin: -431, bin_step: 100, total_value_sol: 1.03 };
    const d = D.createStraddleDecider({
      mgmt: () => ({ harvestStraddleMode: "enforce", harvestStraddleDecisionMode: "llm", rebalanceMaxCount: 2, harvestStraddleMinProceedsSol: 0.3 }),
      running: () => true, isDraining: () => false, getTracked: () => ({ position: POS, amount_sol: 1 }), closing: () => null,
      ruleDecide: async () => ({ trend_usable: true, enforce: true, eligible: true, reason: "up", params: { shape: "spot", bins: 34, ratio: 0.5, inPlace: true } }),
      gather: async () => ({}), ask: async () => ({ text: '{"action":"cash_out","reason":"fading"}', model: "gateway/default" }), stateBlocker: () => null, processBlocker: () => null,
      runExclusive: async (check, work) => ({ ran: true, result: await work() }), readRow: async () => row,
      execute: async (r, action, opts) => { if (!other) return "ALFA-SOL: close put off after waiting 13 s"; closed = true; opts.onAlreadyClosed(); return "ALFA-SOL: already closed"; },
      isClosed: () => closed, notify() {}, log() {}, sleep: async () => {}, note: x.feed.noteStraddle,
    });
    const harvest = { action: "ROUND_TRIP_HARVEST", rule: "r", family: "harvest", reason: "x" };
    d.intercept(row, harvest);
    for (let i = 0; d.stats().pending; i++) { assert.ok(i < 2000); await new Promise((r) => setTimeout(r, 2)); }
    assert.deepEqual([x.top().action, x.top().executed], ["cash_out", false]);
    assert.match(x.top().not_executed_why, why);
    if (!other) { // the decided cash-out is tried again by the next signal, and another close is first
      const again = d.intercept(row, harvest);
      again.on_close.before();
      closed = true;
      again.on_close.after("Position is already closed and recorded", { already_closed: true });
      assert.deepEqual([x.top().executed, x.top().not_executed_why], [false, "the position was already closed"]);
    }
  }
  // the position agent's claim that did not run
  const x = rig();
  x.feed.noteAgent({ decision_id: "a1", asked_at: "2026-12-29T03:00:00Z", outcome: "answered", action: "claim", position_address: POS, pool_address: POOL, pair: "ALFA-SOL", accepted: true, executed: false, why_not: "a close is running" });
  assert.deepEqual([x.top().executed, x.top().not_executed_why], [false, "a close is running"]);
});

test("the texts agent.js returns in the model's place are known; no rule reads the document, and one prompt part does", () => {
  const root = path.resolve(import.meta.dirname, "..");
  const agent = fs.readFileSync(path.join(root, "agent.js"), "utf8");
  for (const [, t] of agent.matchAll(/content: "([^"]{20,})"/g)) assert.equal(F.reportReason(t), null, t);
  const users = ["", "tools", "db"].flatMap((d) => fs.readdirSync(path.join(root, d)).filter((f) => f.endsWith(".js")).map((f) => path.join(d, f)))
    .filter((f) => f !== "llm-decision-feed.js" && /llm-decisions|from "[^"]*llm-decision-feed|import\("[^"]*llm-decision-feed/.test(fs.readFileSync(path.join(root, f), "utf8")));
  assert.deepEqual(users.sort(), ["cli.js", "decision-outcomes.js", "index.js", "screening-cycles.js"]); // the second: only through index.js, for the deploy question
  assert.match(fs.readFileSync(path.join(root, "screening-cycles.js"), "utf8"), /import \{ cleanText, reportReason \} from "\.\/llm-decision-feed\.js";/); // the cleaner only
  assert.doesNotMatch(fs.readFileSync(path.join(root, "decision-outcomes.js"), "utf8"), /import .*llm-decision-feed/);
  const index = fs.readFileSync(path.join(root, "index.js"), "utf8");
  assert.doesNotMatch(index, /decisionFeed\.(?!seed|touch|noteStraddle|noteAgent|screeningTrace|managementTrace|chatTrace)/);
});
