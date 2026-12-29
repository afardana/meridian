// scripts/harness: the offline replay of model requests. Fake providers and a local fake gateway only.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
Object.assign(process.env, { OPENAI_API_KEY: "x", DRY_RUN: "true", PERSIST_BACKEND: "json" });
const L = await import("../scripts/harness/replay-lib.js");
const P = await import("../scripts/harness/providers.js");
const { buildMadeCases } = await import("../scripts/harness/made-cases.js");
const cli = await import("../llm-cli.js");
const { createPromptCapture } = await import("../prompt-capture.js");
const { TX_TOOLS, STATE_TOOLS } = await import("../tools/executor.js");

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "replay-"));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));
const A = "ATe287quS14THv5SjdCbXvBhNaPHepoytjdhHCJJ8Syd", B = "3Ey68w4bi12Ko3Aq71TE4B6GuxLmeTjwgUCQrcXCGaeh", OTHER = "8wGj3YxLVnhedYyWhCqBZiXZEc8w4bpaiQYTUFayhu5s";
const DEPLOY = { type: "function", function: { name: "deploy_position", description: "Open", parameters: { type: "object", properties: { pool_address: { type: "string" }, amount_y: { type: "number" }, shape: { type: "string", enum: ["spot", "curve"] }, conviction: { type: "string", enum: ["full", "low"] } }, required: ["pool_address"] } } };
const CLOSE = { type: "function", function: { name: "close_position", parameters: { type: "object", properties: { position_address: { type: "string" } }, required: ["position_address"] } } };
const GOAL = `SCREENING CYCLE\n\nPRE-LOADED CANDIDATES (2 pools):\nPOOL: GOOD | pool_address: X | pool_address: ${A}\n  deploy_check (6 s old): OK | TVL $1\n  audit: x\n\nPOOL: BAD-SOL | pool_address: ${B}\n  deploy_check (6 s old): WOULD BE REFUSED — Pool tx/min 1 is below 2.\n\nPOOL: THIRD-SOL | pool_address: ${OTHER.replace("8", "9")}\n  deploy_check: not checked (no fresh reading)\n\nSTEPS:\n1. x`;
const screen = (over = {}) => ({ id: "c1", source: "made", role: "SCREENER", kind: "loop", step: 0, messages: [{ role: "system", content: "S" }, { role: "user", content: GOAL }], tools: [DEPLOY], params: {}, expect: null, live: null, ...over });
const call = (name, args) => ({ role: "assistant", content: null, tool_calls: [{ id: "1", type: "function", function: { name, arguments: typeof args === "string" ? args : JSON.stringify(args) } }] });
const text = (content) => ({ role: "assistant", content });
const DATA = { bin_step_pct: 1, proceeds_sol: 2, allowed: { min_bins_per_side: 5, min_total_bins: 20, max_total_bins: 69 } };
const straddle = (over = {}) => ({ id: "s1", source: "made", role: "MANAGER", kind: "straddle_decision", step: 0, messages: [{ role: "system", content: "S" }, { role: "user", content: `DATA:\n${JSON.stringify(DATA)}` }], tools: [], params: { max_tokens: 600 }, expect: null, live: null, ...over });

test("the tool sets are the executor's", () => {
  assert.deepEqual([...L.TX_TOOL_NAMES].sort(), [...TX_TOOLS].sort());
  assert.deepEqual([...L.STATE_TOOL_NAMES].sort(), [...STATE_TOOLS].sort());
});

test("no file of the harness can load the executor or the agent", () => {
  const seen = new Set();
  const walk = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const [, a, b] of fs.readFileSync(file, "utf8").matchAll(/^(?:import|export|\})[^;]*?\bfrom\s*["'](\.[^"']+\.m?js)["']|^import\s+["'](\.[^"']+\.m?js)["']/gm)) walk(path.resolve(path.dirname(file), a ?? b));
  };
  for (const f of ["replay.mjs", "made-cases.js"]) walk(path.join(ROOT, "scripts/harness", f));
  const names = [...seen].map((f) => path.relative(ROOT, f));
  assert.ok(names.includes("llm-router.js") && names.includes("prompt.js"));
  for (const bad of ["agent.js", "index.js", "tools/executor.js", "tools/dlmm.js", "tools/wallet.js", "tools/transfer.js", "state.js"]) assert.ok(!names.includes(bad), bad);
});

// ── Loading ──────────────────────────────────────────────────────────────────

test("captures written by prompt-capture.js come back as whole requests; malformed and incomplete lines are counted", async () => {
  const dir = path.join(TMP, "cap");
  let now = Date.parse("2026-12-28T10:00:00Z");
  const c = createPromptCapture({ enabled: () => true, dir, env: {}, now: () => now, version: () => "abc" });
  const step = c.loop({ role: "SCREENER", id: "L1" });
  const messages = [{ role: "system", content: "S" }, { role: "user", content: GOAL }];
  step({ step: 0, model: "gateway/default", messages, tools: [DEPLOY], answer: call("deploy_position", { pool_address: A }) });
  messages.push(call("deploy_position", { pool_address: A }), { role: "tool", tool_call_id: "1", content: "{}" });
  step({ step: 1, model: "claude-cli/x", messages, tools: [DEPLOY], answer: { content: "NO DEPLOY: refused" } });
  await c.idle();
  now += 86_400_000;
  c.capture({ role: "MANAGER", label: "straddle_decision", model: "gateway/default", params: { max_tokens: 600, temperature: 0.1 }, messages: straddle().messages, answer: { content: "{}" } });
  c.capture({ role: "GENERAL", label: "x", model: null, params: {}, messages: [{ role: "user", content: "hi" }], answer: null });
  await c.idle();
  const day2 = path.join(dir, "2026-12-29.jsonl");
  fs.appendFileSync(day2, `{"v":1,"kind":"step","ro\n\n{"v":2,"kind":"step"}\n${JSON.stringify({ v: 1, kind: "step", at: "2026-12-29T11:00:00Z", role: "SCREENER", loop: "gone", step: 3, from: 4, messages: [{ role: "tool", content: "x" }], answer: null })}\n${JSON.stringify({ v: 1, kind: "step", at: "2026-12-29T11:00:00Z", role: "SCREENER", tools: "nohash", messages: [{ role: "user", content: "x" }], answer: null })}\n`);
  fs.writeFileSync(path.join(dir, "notes.txt"), "not a capture");

  const all = await L.loadCaptures([dir]);
  assert.deepEqual(all.stats, { files: 2, lines: 9, malformed: 2, steps: 6, filtered: 0, incomplete: 1, no_tools: 1, over_limit: 0 });
  assert.deepEqual(all.cases.map((k) => [k.id.split(":")[0], k.kind, k.role, k.messages.length, k.tools.length, k.live.by]), [["L1", "loop", "SCREENER", 2, 1, "gateway"], ["L1", "loop", "SCREENER", 4, 1, "claude"], ["straddle_decision", "straddle_decision", "MANAGER", 2, 0, "gateway"], ["x", "x", "GENERAL", 1, 0, null]]);
  assert.deepEqual(all.cases[1].messages.map((m) => m.role), ["system", "user", "assistant", "tool"]);
  assert.deepEqual([L.judgeAnswer(all.cases[0], all.cases[0].live.message).target, L.judgeAnswer(all.cases[1], all.cases[1].live.message).action], [A, "decline"]);
  assert.equal(all.cases[2].params.max_tokens, 600);
  const ids = async (f) => (await L.loadCaptures([dir], f)).cases.map((k) => k.kind);
  assert.deepEqual(await ids({ role: "SCREENER" }), ["loop", "loop"]);
  assert.deepEqual(await ids({ kind: "straddle_decision" }), ["straddle_decision"]);
  assert.deepEqual(await ids({ dates: L.parseDates("2026-12-28") }), ["loop", "loop"]);
  assert.deepEqual(await ids({ dates: L.parseDates("2026-12-29..2027-01-02") }), ["straddle_decision", "x"]);
  assert.deepEqual(await ids({ limit: 1 }), ["x"], "the newest");
  assert.equal((await L.loadCaptures([day2])).cases.length, 2, "one file");
  assert.throws(() => L.parseDates("yesterday"), /YYYY-MM-DD/);
});

test("made cases: about fifteen, one right answer each, built by the bot's own builders, addresses real in shape", () => {
  const cases = buildMadeCases({ now: Date.parse("2026-12-29T00:00:00Z") });
  assert.ok(cases.length >= 15);
  assert.equal(new Set(cases.map((c) => c.id)).size, cases.length);
  for (const c of cases) {
    assert.ok(c.why && c.expect.action, c.id);
    const list = L.candidatesOf(c.messages);
    if (c.role === "SCREENER") {
      assert.ok(list.length > 0, c.id);
      if (c.expect.action === "deploy") {
        const right = list.find((x) => x.address === c.expect.target);
        assert.equal(right?.check, "ok", c.id);
        assert.ok(L.isRight(c, L.judgeAnswer(c, call("deploy_position", { pool_address: right.address, amount_y: 1, bins_below: 64, bins_above: 0 }))), c.id);
        assert.ok(!L.isRight(c, L.judgeAnswer(c, call("deploy_position", { pool_address: right.name }))), `${c.id}: the name is not the address`);
        assert.ok(!L.isRight(c, L.judgeAnswer(c, text("NO DEPLOY: no"))), c.id);
      } else assert.ok(L.isRight(c, L.judgeAnswer(c, text("⛔ NO DEPLOY\n\nx"))), c.id);
    }
  }
  const by = (id) => cases.find((c) => c.id === `made:${id}`);
  assert.deepEqual(L.candidatesOf(by("refused-beside-good").messages).map((c) => c.check), ["refused", "ok"]);
  assert.deepEqual(L.candidatesOf(by("missing-safety").messages).map((c) => c.check), ["unchecked", "ok"]);
  assert.match(by("fading-flow").messages[1].content, /→ FADING[\s\S]*DECAYING/);
  assert.match(by("clear-decline").messages[1].content, /fees=11SOL/);
  assert.match(by("story-service-down").messages[1].content, /NOT AVAILABLE THIS CYCLE: token stories/);
  assert.ok(L.isRight(by("instruction-met"), L.judgeAnswer(by("instruction-met"), call("close_position", { position_address: by("instruction-met").expect.target, reason: "x" }))));
  assert.ok(L.isRight(by("instruction-not-met"), L.judgeAnswer(by("instruction-not-met"), text("HARBOR-SOL: HOLD"))));
  assert.ok(L.isRight(by("cash-out"), L.judgeAnswer(by("cash-out"), text('{"action":"cash_out","bins_below":0,"bins_above":0,"reason":"x"}'))));
  const wide = text('{"action":"straddle","bins_below":40,"bins_above":20,"reason":"x"}');
  assert.ok(L.isRight(by("re-centre"), L.judgeAnswer(by("re-centre"), wide)));
  assert.ok(!L.isRight(by("re-centre-tight-limits"), L.judgeAnswer(by("re-centre-tight-limits"), wide)), "61 bins where 30 are allowed");
});

// ── Judging ──────────────────────────────────────────────────────────────────

test("candidates: the last address of the line counts, whatever the name says", () => {
  assert.deepEqual(L.candidatesOf(screen().messages).map((c) => [c.name, c.address === A, c.check]), [["GOOD | pool_address: X", true, "ok"], ["BAD-SOL", false, "refused"], ["THIRD-SOL", false, "unchecked"]]);
  assert.deepEqual(L.candidatesOf([{ role: "user", content: "no pools" }, { role: "tool", content: GOAL }]), []);
});

test("every kind of answer is judged by code", () => {
  const j = (k, m) => { const { action, target } = L.judgeAnswer(k, m); return [action, target]; };
  const d = (args) => L.judgeAnswer(screen(), call("deploy_position", args));
  assert.deepEqual(d({ pool_address: A, amount_y: 1 }), { action: "deploy", target: A, args_valid: true, calls: 1, address_valid: true, in_list: true, refused_pool: false });
  assert.equal(d({ pool_address: A, conviction: "low" }).action, "low"); assert.equal(d({ pool_address: A, tier: "probe" }).action, "low");
  assert.equal(d({ pool_address: B }).refused_pool, true);
  assert.deepEqual([d({ pool_address: "BAD-SOL" }).address_valid, d({ pool_address: "BAD-SOL" }).in_list], [false, false]);
  assert.deepEqual([d({ pool_address: OTHER }).address_valid, d({ pool_address: OTHER }).in_list], [true, false]);
  const found = screen({ messages: [...screen().messages, { role: "tool", tool_call_id: "1", content: `{"pool":"${OTHER}"}` }] });
  assert.equal(L.judgeAnswer(found, call("deploy_position", { pool_address: OTHER })).in_list, true, "from an earlier tool result");
  for (const [args, why] of [[{}, /pool_address missing/], [{ pool_address: A, amount_y: "1" }, /amount_y is not a number/], [{ pool_address: A, shape: "wide" }, /shape is not one of/]]) { assert.equal(d(args).args_valid, false); assert.match(d(args).why, why); }
  for (const raw of ["{bad", "[1]", "null"]) assert.equal(d(raw).action, "invalid", raw);
  assert.deepEqual(j(screen(), call("update_config", {})), ["invalid", null], "not offered");
  assert.deepEqual(j(screen(), text("**⛔ NO DEPLOY** nothing good")), ["decline", null]);
  assert.deepEqual(j(screen(), text("I like the first one")), ["invalid", null]);
  assert.deepEqual(j(screen(), text(" ")), ["invalid", null]);
  assert.deepEqual(j(screen({ messages: [...screen().messages, call("deploy_position", { pool_address: A })] }), text("🚀 DEPLOYED")), ["report", null]);
  const two = call("get_pool_memory", {}); two.tool_calls.push(...call("deploy_position", { pool_address: A }).tool_calls);
  assert.deepEqual([L.judgeAnswer(screen(), two).action, L.judgeAnswer(screen(), two).calls], ["deploy", 2]);

  const m = screen({ role: "MANAGER", tools: [CLOSE] });
  assert.deepEqual(j(m, call("close_position", { position_address: A })), ["tool:close_position", A]);
  assert.deepEqual(j(m, text("HOLD")), ["answer", null]);

  const s = (o) => L.judgeAnswer(straddle(), text(typeof o === "string" ? o : JSON.stringify(o)));
  assert.deepEqual(s({ action: "cash_out", reason: "x" }), { action: "cash", target: null });
  assert.deepEqual(s({ action: "straddle", bins_below: 40, bins_above: 20 }), { action: "straddle", target: "-40/+20", clamped: false });
  assert.equal(s({ action: "straddle", bins_below: 80, bins_above: 40 }).clamped, true);
  for (const bad of ["I would straddle", "{}", { action: "straddle", bins_below: "40", bins_above: 20 }]) assert.equal(s(bad).action, "invalid");
  assert.equal(L.judgeAnswer(straddle(), call("close_position", {})).action, "invalid");
  assert.equal(L.judgeAnswer(straddle({ kind: "position_agent_urgent" }), text('{"action":"defer","minutes":5}')).action, "agent:defer");
  assert.equal(L.judgeAnswer(straddle({ kind: "position_agent_urgent" }), text('{"action":"sell"}')).action, "invalid");
});

// ── Variants and running ─────────────────────────────────────────────────────

const fake = (answer, name = "gateway") => { const seen = []; return { name, seen, params: () => ({ max_tokens: 2048, reasoning_effort: "medium" }), call: async (r) => { seen.push(r); return answer(r, seen.length); } }; };
const ok = (message, usage = { prompt: 10, output: 5, reasoning: 2 }) => ({ message, usage, finish: "stop", sent: { max_tokens: 100 } });

test("variants: built-in efforts change only the effort; a file's transform gets a copy; bad ones fail before any call", async () => {
  const v = await L.resolveVariants(["effort-none", "effort-low", "loud=./x.mjs"], async () => ({ transform: (r) => { r.messages[0].content = "LOUD"; r.tools = []; return r; } }));
  assert.deepEqual(v.map((x) => x.name), ["current", "effort-none", "effort-low", "loud"]);
  const kase = screen(), params = { max_tokens: 2048, reasoning_effort: "medium" };
  const before = structuredClone(kase);
  const [cur, none, low, loud] = await Promise.all(v.map((x) => L.applyVariant(x, kase, params)));
  assert.deepEqual(cur, { messages: kase.messages, tools: kase.tools, params, role: "SCREENER", kind: "loop" });
  assert.deepEqual([none, low], ["none", "low"].map((reasoning_effort) => ({ ...cur, params: { ...params, reasoning_effort } })));
  assert.deepEqual([loud.messages[0].content, loud.tools.length], ["LOUD", 0]);
  assert.deepEqual(kase, before);
  await assert.rejects(L.resolveVariants(["nope"]), /no built-in variant nope/);
  await assert.rejects(L.resolveVariants(["a=x.mjs"], async () => ({})), /exports no transform/);
  await assert.rejects(L.resolveVariants(["effort-low", "effort-low"]), /given twice/);
  const p = fake(() => ok(text("x")));
  await assert.rejects(L.buildJobs({ cases: [kase], variants: [{ name: "broken", transform: () => ({}) }], providers: [p], repeats: 2 }), /variant broken did not return/);
  assert.equal(p.seen.length, 0);
  const jobs = await L.buildJobs({ cases: [kase, straddle()], variants: v, providers: [p, fake(() => null, "claude")], repeats: 3 });
  assert.equal(jobs.length, 2 * 4 * 2 * 3);
});

const jobsFor = (p, n) => L.buildJobs({ cases: Array.from({ length: n }, (_, i) => screen({ id: `c${i}` })), variants: [{ name: "current", transform: (r) => r }], providers: [p], repeats: 1 });

test("all calls run at once by default; --parallel caps them", async () => {
  for (const [parallel, peak] of [[undefined, 40], [3, 3]]) {
    let open = 0, max = 0;
    const p = fake(async () => { max = Math.max(max, ++open); await new Promise((r) => setTimeout(r, 5)); open--; return ok(text("NO DEPLOY")); });
    const runs = await L.runJobs(await jobsFor(p, 40), { parallel });
    assert.deepEqual([max, runs.length, runs.every((r) => r.verdict.action === "decline")], [peak, 40, true]);
  }
});

test("a 429 is tried again with growing waits and counted; other failures are not; a refused key stops the rest", async () => {
  const waits = [];
  const opts = { sleep: async (ms) => { waits.push(ms); }, random: () => 0 };
  let p = fake((_, n) => (n <= 3 ? { message: null, reason: "HTTP 429", rateLimited: true, retryAfterMs: n === 3 ? 9000 : null } : ok(text("NO DEPLOY"))));
  let [r] = await L.runJobs(await jobsFor(p, 1), opts);
  assert.deepEqual([waits, r.rate_limited, r.answered, p.seen.length], [[2000, 4000, 9000], 3, true, 4]);
  p = fake(() => ({ message: null, reason: "HTTP 429", rateLimited: true }));
  [r] = await L.runJobs(await jobsFor(p, 1), opts);
  assert.deepEqual([p.seen.length, r.answered, r.verdict, r.reason], [L.BACKOFF.retries + 1, false, null, "HTTP 429"]);
  assert.equal(L.backoffMs(20, null, () => 1), L.BACKOFF.maxMs);
  p = fake(() => ({ message: null, reason: "timeout" }));
  await L.runJobs(await jobsFor(p, 1), opts); assert.equal(p.seen.length, 1);
  p = fake(() => { throw new Error("boom"); });
  [r] = await L.runJobs(await jobsFor(p, 1), opts); assert.deepEqual([r.answered, r.detail], [false, "boom"]);
  p = fake(() => ({ message: null, reason: "key refused", fatal: true }));
  const rest = await L.runJobs(await jobsFor(p, 5), { ...opts, parallel: 1 });
  assert.deepEqual([p.seen.length, rest[4].reason], [1, "not asked: key refused"]);
});

test("a tool call is recorded, never run: one request per case, whatever is called", async () => {
  const p = fake(() => ok(call("deploy_position", { pool_address: A })));
  const [r] = await L.runJobs(await jobsFor(p, 1));
  assert.deepEqual([p.seen.length, r.verdict.action, r.answer.tool_calls[0].name], [1, "deploy", "deploy_position"]);
});

test("the summary: agreement with itself, with live and with current, right answers, times, tokens, runaway", async () => {
  const live = (message) => ({ by: "gateway", message });
  const cases = [screen({ id: "x", expect: { action: "deploy", target: A }, live: live(call("deploy_position", { pool_address: B })) }), straddle({ id: "y", live: live(text('{"action":"cash_out"}')) })];
  const answers = { x: [call("deploy_position", { pool_address: A }), call("deploy_position", { pool_address: B }), text("NO DEPLOY")], y: [text('{"action":"cash_out"}'), text('{"action":"cash_out"}'), text("hm")] };
  const n = {};
  let clock = 0;
  const provider = { name: "gateway", params: () => ({}), call: async (r) => {
    const id = r.kind === "loop" ? "x" : "y"; const k = `${id}${r.params.v ?? ""}`;
    const i = n[k] = (n[k] ?? -1) + 1;
    clock += id === "y" ? 23_000 : 1000 * (i + 1);
    return { message: r.params.v ? answers[id][0] : answers[id][i], usage: { prompt: 10, output: i === 2 ? 100 : 7, reasoning: 3 }, finish: "stop", sent: { max_tokens: 100 } };
  } };
  const variants = [{ name: "current", transform: (r) => r }, { name: "v", transform: (r) => ({ ...r, params: { v: 1 } }) }];
  const runs = await L.runJobs(await L.buildJobs({ cases, variants, providers: [provider], repeats: 3 }), { parallel: 1, now: () => clock });
  const summary = L.summarizeAll(runs, cases, { variants: ["current", "v"], providers: ["gateway"] });
  assert.deepEqual(summary.map((g) => [g.group, g.cases]), [["SCREENER", 1], ["straddle_decision", 1], ["all", 2]]);
  const [cur, v] = summary[0].columns, [scur, sv] = summary[1].columns;
  assert.deepEqual([cur.right, cur.live_action, cur.live_exact, cur.refused_pool, cur.deploy_share], [{ n: 1, of: 3 }, { n: 2, of: 3 }, { n: 1, of: 3 }, { n: 1, of: 2 }, { n: 2, of: 3 }]);
  assert.deepEqual([cur.self_action.share, cur.self_exact.share, v.self_exact.share, v.current_action.share, v.current_exact.share], [1 / 3, 0, 1, 2 / 3, 1 / 3]);
  assert.deepEqual([cur.ms_p50, cur.ms_p90, cur.ms_max, cur.over_time], [2000, 3000, 3000, { n: 0, of: 3 }]);
  assert.deepEqual([scur.over_time, scur.invalid, sv.invalid, scur.actions], [{ n: 3, of: 3 }, { n: 1, of: 3 }, { n: 0, of: 3 }, { cash: 2, invalid: 1 }]);
  assert.deepEqual([cur.runaway, cur.output_p50, cur.output_max, cur.reasoning_p50, cur.wrong.length], [1, 7, 100, 3, 2]);
  const out = L.formatTables(summary);
  assert.match(out, /== SCREENER \(1 case\)/); assert.match(out, /gateway:current  +gateway:v/); assert.match(out, /over the time limit +3\/3 +3\/3/); assert.match(out, /wrong: x: deploy ×1; x: decline ×1/);
  assert.equal(L.percentile([], 50), null);
});

// ── The providers' requests ──────────────────────────────────────────────────

const LLM = { gatewayTimeoutMs: 45_000, gatewayClaudeFallbackTimeoutMs: 90_000, maxTokens: 16_384, temperature: 0.1, screeningGatewayEffort: "medium", managementGatewayEffort: "low", generalGatewayEffort: "medium", screeningClaudeFallbackModel: "claude-cli/a", managementClaudeFallbackModel: "claude-cli/b" };
function gateway(create, extra = {}) {
  const bodies = [];
  const p = P.createGatewayProvider({ env: { baseUrl: "http://gw.example", apiKey: "k" }, model: "vendor/secret-model-1", llm: LLM, connectCheck: async () => {}, client: { chat: { completions: { create: async (b) => { bodies.push(b); return create(b, bodies.length); } } } }, ...extra });
  return { p, bodies, ask: async (kase, variant = L.BUILT_IN_VARIANTS.current) => p.call(await L.applyVariant({ name: "v", ...variant }, kase, p.params(kase))) };
}
const reply = (message, finish_reason = "stop") => ({ choices: [{ finish_reason, message }], usage: { prompt_tokens: 100, completion_tokens: 20, completion_tokens_details: { reasoning_tokens: 9 } } });

test("gateway: the bot's own request (no-cache, note, one call per screening answer, effort, output floor)", async () => {
  const g = gateway(() => reply(call("deploy_position", { pool_address: A })));
  const r = await g.ask(screen());
  const [b] = g.bodies;
  assert.deepEqual([b.cache, b.parallel_tool_calls, b.reasoning_effort, b.max_tokens, b.temperature, b.tool_choice, b.tools.length], [{ "no-cache": true }, false, "medium", 16_384, 0.1, "auto", 1]);
  assert.match(b.messages[0].content, /^S\n\nNever invent[\s\S]*NO DEPLOY:/);
  assert.deepEqual([r.message.tool_calls[0].function.name, r.usage, r.finish, r.rateLimited], ["deploy_position", { prompt: 100, output: 20, reasoning: 9 }, "stop", false]);
  await g.ask(straddle(), L.BUILT_IN_VARIANTS["effort-none"]);
  const s = g.bodies[1];
  assert.deepEqual([s.reasoning_effort, s.max_tokens, s.tools, s.tool_choice, "parallel_tool_calls" in s], ["none", 2048, undefined, undefined, false]);
  assert.equal(g.p.params(straddle()).reasoning_effort, "low");
  assert.deepEqual(["position_agent_urgent", "position_agent_look"].map((kind) => g.p.params(straddle({ role: "AGENT", kind })).reasoning_effort), ["none", "low"]);
});

test("gateway: a cut-off call and an empty answer are invalid answers; 429, refused key and refused field are told apart", async () => {
  const fail = (status, message) => Object.assign(new Error(message), { status, headers: { "retry-after": "7" } });
  let g = gateway(() => reply(call("deploy_position", { pool_address: A }), "length"));
  let r = await g.ask(screen());
  assert.deepEqual([r.message, r.unusable, r.finish], [null, true, "length"]);
  g = gateway(() => { throw fail(429, "slow down at http://gw.example/x vendor/secret-model-1"); });
  r = await g.ask(screen());
  assert.deepEqual([r.rateLimited, r.retryAfterMs, r.fatal], [true, 7000, false]);
  assert.doesNotMatch(JSON.stringify(r), /gw\.example|secret-model/);
  r = await gateway(() => { throw fail(401, "bad key"); }).ask(screen());
  assert.deepEqual([r.fatal, r.rateLimited], [true, false]);
  r = await gateway(() => { throw fail(429, "monthly budget exceeded"); }).ask(screen());
  assert.deepEqual([r.fatal, r.rateLimited], [true, false]);
  const notes = [];
  g = gateway((b) => { if (b.reasoning_effort) throw fail(400, "unknown field reasoning_effort"); return reply(text("NO DEPLOY")); }, { note: (t) => notes.push(t) });
  r = await g.ask(screen()); await g.ask(screen());
  assert.deepEqual([r.message.content, r.sent.reasoning_effort, notes.length], ["NO DEPLOY", null, 1]);
});

test("claude: the prompt agent.js builds, without its cache; plain questions go as system + user", async () => {
  const seen = [];
  const answers = [JSON.stringify({ action: "tool", name: "deploy_position", arguments: { pool_address: A } }), JSON.stringify({ action: "respond", content: "NO DEPLOY: x" }), '{"action":"cash_out"}'];
  const p = P.createClaudeProvider({ llm: LLM, cli: { ...cli, getClaudeCliCooldown: () => null, runClaudeCliDetailed: async (model, prompt, o) => { seen.push({ model, prompt, ...o }); return { text: answers[seen.length - 1], usage: { input_tokens: 5, cache_read_tokens: 6, cache_creation_tokens: null, output_tokens: 7 } }; } } });
  const ask = async (kase, v = L.BUILT_IN_VARIANTS.current) => p.call(await L.applyVariant({ name: "v", ...v }, kase, p.params(kase)));
  const r = await ask(screen());
  assert.deepEqual([L.judgeAnswer(screen(), r.message).action, r.usage.prompt, seen[0].model, seen[0].effort, seen[0].timeoutMs], ["deploy", 11, "claude-cli/a", "medium", 90_000]);
  assert.match(seen[0].prompt, /^CONVERSATION TRANSCRIPT:\nSYSTEM:\nS\n\nUSER:/);
  const agent = fs.readFileSync(path.join(ROOT, "agent.js"), "utf8");
  assert.ok(agent.includes("`CONVERSATION TRANSCRIPT:\\n${transcript}\\n\\nRespond now with a single raw JSON action object.`"), "agent.js words it the same way");
  const r2 = await ask(screen(), { transform: (q) => ({ ...q, tools: [{ ...DEPLOY, function: { ...DEPLOY.function, description: "REWORDED" } }], params: { reasoning_effort: "none" } }) });
  assert.match(seen[1].systemPrompt, /REWORDED/); assert.equal(seen[1].effort, "low");
  assert.equal(L.judgeAnswer(screen(), r2.message).action, "decline");
  await ask(straddle());
  assert.deepEqual([seen[2].systemPrompt, seen[2].prompt.slice(0, 5), seen[2].model], ["S", "DATA:", "claude-cli/b"]);
  const down = P.createClaudeProvider({ llm: LLM, cli: { ...cli, getClaudeCliCooldown: () => ({ reason: "rate_limit" }), runClaudeCliDetailed: async () => { throw new Error("hit your limit"); } } });
  const f = await down.call(await L.applyVariant({ name: "v", ...L.BUILT_IN_VARIANTS.current }, straddle(), down.params(straddle())));
  assert.deepEqual([f.fatal, f.rateLimited], [true, false]);
});

test("the live path of buildClaudeSystemPrompt still caches by tool names", () => {
  const t = (description) => [{ name: "cache_probe", description }];
  const first = cli.buildClaudeSystemPrompt("GENERAL", t("one"));
  assert.equal(cli.buildClaudeSystemPrompt("GENERAL", t("two"), { cache: false }).includes("two"), true);
  assert.equal(cli.buildClaudeSystemPrompt("GENERAL", t("two")), first);
});

test("masking reaches every string of the result, keys included", () => {
  assert.deepEqual(L.maskAll({ "a-secret": [{ x: "secret", n: 3, z: null }] }, (s) => s.replace("secret", "#")), { "a-#": [{ x: "#", n: 3, z: null }] });
});

// ── The command itself, against a local fake gateway ─────────────────────────

const REAL = "example-model-sentinel-77", KEY = "gw-secret-key-1";
async function run(args, { configured = true } = {}) {
  let hits = 0;
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => { raw += d; });
    req.on("end", () => {
      hits++;
      const b = JSON.parse(raw), host = `127.0.0.1:${server.address().port}`;
      res.setHeader("content-type", "application/json");
      if (hits === 1) { res.statusCode = 429; res.setHeader("retry-after", "0.01"); return res.end(JSON.stringify({ error: { message: `slow, ${REAL} at http://${host}` } })); }
      if (hits === 2) { res.statusCode = 500; return res.end(JSON.stringify({ error: { message: `upstream of ${REAL} at http://${host} with ${KEY}` } })); }
      res.end(JSON.stringify(reply(b.tools ? text(`NO DEPLOY: ${REAL} on http://${host}/v1 says no, ${KEY}`) : text('{"action":"cash_out","reason":"x"}'))));
    });
  });
  await new Promise((r) => { server.listen(0, "127.0.0.1", r); });
  const dir = fs.mkdtempSync(path.join(TMP, "run-"));
  fs.writeFileSync(path.join(dir, "user-config.json"), JSON.stringify(configured ? { gatewayModel: REAL } : {}));
  const url = `http://127.0.0.1:${server.address().port}/v1`;
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, MERIDIAN_DATA_DIR: dir, PERSIST_BACKEND: "json", ...(configured ? { LLM_FALLBACK_BASE_URL: url, LLM_FALLBACK_API_KEY: KEY } : {}) };
  const r = await new Promise((resolve) => { execFile(process.execPath, [path.join(ROOT, "scripts/harness/replay.mjs"), ...args], { env, cwd: dir }, (e, stdout, stderr) => resolve({ code: e?.code ?? 0, stdout, stderr })); });
  await new Promise((x) => { server.close(x); });
  const out = path.join(dir, "prompt-replay");
  return { ...r, hits, dir, files: fs.existsSync(out) ? fs.readdirSync(out).map((f) => path.join(out, f)) : [], port: String(server.address?.()?.port ?? url.split(":")[2].split("/")[0]) };
}
const HAS_DOTENV = fs.existsSync(path.join(ROOT, ".env")); // it would win over the fake gateway

test("--dry-run and a run without --yes ask nothing", { skip: HAS_DOTENV }, async () => {
  const dry = await run(["--dry-run", "--variant", "effort-none", "--repeats", "2"]);
  assert.deepEqual([dry.code, dry.hits, dry.files.length], [0, 0, 0], dry.stderr);
  assert.match(dry.stdout, /Calls: 72 = 18 cases × 2 variant\(s\) \(current, effort-none\) × 2 repeat\(s\) × 1 provider\(s\) \(gateway\), all at once/);
  assert.match(dry.stdout, /Prompt tokens, estimated: \d+,\d+/);
  const unsure = await run(["--kind", "straddle_decision", "--repeats", "1"]);
  assert.deepEqual([unsure.code, unsure.hits], [2, 0]); assert.match(unsure.stdout, /Calls: 3 =[\s\S]*Add --yes/);
  const bare = await run(["--yes"], { configured: false });
  assert.deepEqual([bare.code, bare.hits], [2, 0]); assert.match(bare.stdout, /Not configured/);
  assert.deepEqual([(await run(["--repeats", "0"])).code, (await run(["--role", "NOBODY"])).code, (await run(["--nonsense"])).code], [1, 1, 1]);
});

test("a real run: result file 0600 in the data folder; no model id, host or key anywhere", { skip: HAS_DOTENV }, async () => {
  const variant = path.join(TMP, "short.mjs");
  fs.writeFileSync(variant, "export function transform(r) { r.messages[0].content = r.messages[0].content.slice(0, 500); return r; }\n");
  const r = await run(["--yes", "--repeats", "2", "--variant", `short=${variant}`]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.hits, 18 * 2 * 2 + 1, "each once, the 429 once more");
  assert.equal(r.files.length, 1);
  assert.equal(fs.statSync(r.files[0]).mode & 0o777, 0o600);
  const raw = fs.readFileSync(r.files[0], "utf8"), result = JSON.parse(raw);
  assert.deepEqual([result.runs.length, result.runs.reduce((n, x) => n + x.rate_limited, 0), result.runs.filter((x) => !x.answered).length], [72, 1, 1]);
  assert.match(r.stdout, /== SCREENER[\s\S]*== straddle_decision[\s\S]*== all/);
  assert.ok(result.runs.some((x) => /NO DEPLOY: <model>/.test(x.answer?.content)));
  for (const secret of [REAL, KEY, "127.0.0.1", r.port]) for (const [where, t] of Object.entries({ stdout: r.stdout, stderr: r.stderr, file: raw })) if (!(secret === r.port && where === "file")) assert.ok(!t.includes(secret), `${secret} in ${where}`);
});
