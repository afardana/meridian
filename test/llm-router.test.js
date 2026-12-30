// The gateway as the FIRST provider of a role (llm-router.js, 2026-12-28): the resolution table, the
// real agentLoop / singleCompletion on fake endpoints and a fake `claude`, and the unchanged paths
// against the base commit. The gateway's "real" model id is a sentinel that may appear in requests only.
import { withoutPromptText } from "./prompt-text.js";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as R from "../llm-router.js";
import { createBreaker, createFallbackGateway, gatewayRefusal, GATEWAY_REFUSAL_STREAK, GATEWAY_REFUSAL_STREAK_COOLDOWN_MS, GATEWAY_REFUSED_COOLDOWN_MS, maskGatewayText } from "../llm-fallback.js";
import { buildTranscript } from "../llm-cli.js";

// deploy_position needs a pool_address shaped like an address (tool-args.js isAddressShaped)
const POOL_A = "7YttLkHDoNj9wyDur5pM1ejNaAvT9X4eqaYcHQqtj2G5";
const POOL_B = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
const POOL_C = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const WT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DRIVER = path.join(WT, "test/llm-fallback-driver.js");
const BASE_COMMIT = "5ba4691"; // the commit before the router
// The base's LLM layer on today's other files, so a later change of a prompt or a tool is not a difference.
const LLM_LAYER = ["agent.js", "llm-cli.js", "llm-fallback.js", "llm-status.js"];
const REAL = "example-model-sentinel-77";
const LAST = "google/gemini-helium";
const OPUS = "claude-cli/claude-opus-5-6";
const SONNET = "claude-cli/claude-sonnet-5-6";
const GW = "gateway/default";
const tmpDirs = [];
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

function drive(scenario, root = WT) {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [DRIVER, root, JSON.stringify(scenario)], { maxBuffer: 1 << 26 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${err.message}\n${stderr}`)); else resolve(JSON.parse(stdout));
    });
  });
}
const answer = (message, finish_reason = "stop") => ({ body: { choices: [{ finish_reason, message: { role: "assistant", content: null, ...message } }], usage: { prompt_tokens: 100, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 40 } } } });
const say = (content, extra = {}) => answer({ content, ...extra });
const call = (name, args = {}, id = "call_0") => ({ id, type: "function", function: { name, arguments: typeof args === "string" ? args : JSON.stringify(args) } });
const calls = (...tool_calls) => answer({ tool_calls }, "tool_calls");
const err = (status, message = "x", extra = {}) => ({ status, body: { error: { message, ...extra } } });
const cliSay = (content) => JSON.stringify({ action: "respond", content });
const cliCall = (name, args = {}) => JSON.stringify({ action: "tool", name, arguments: args });

const ROLES = { screeningModel: GW, managementModel: GW, generalModel: GW };
const ON = { gateway: "on", config: { ...ROLES, gatewayModel: REAL }, last: [say("from last")] };
const SCREEN = { model: GW, role: "SCREENER", goal: "SCREENING CYCLE: deploy the best candidate or report NO DEPLOY", maxOutputTokens: 2048, tools: {} };
const to = (o, name) => o.requests.filter((r) => r.to === name);
const providers = (o) => o.logs.filter((l) => l.includes("[LLM_USAGE]")).map((l) => l.match(/provider=(\S+)/)[1]);
const usageModels = (o) => o.logs.filter((l) => l.includes("[LLM_USAGE]")).map((l) => l.match(/ model=(\S+)/)[1]);
/** Nothing the operator, a log or the dashboard sees names the real id, the host or the key. */
function noLeak(o) {
  const seen = JSON.stringify([o.alerts, o.logs, o.statusLine, o.report, o.settings ?? null, o.results, o.callbacks, o.cliInputs]);
  assert.doesNotMatch(seen, new RegExp(`${REAL}|${REAL.toUpperCase()}|gateway\\.example|gw-secret-key|127\\.0\\.0\\.1`));
}

// ── resolution ──────────────────────────────────────────────────────────────

test("resolution table: what a role id stands for", () => {
  const llm = { gatewayModel: REAL, claudeCliFallbackModel: LAST };
  const at = (model, over = {}, role = "SCREENER") => R.resolveRoute({ model, role, llm, hasEnv: true, lastResortModel: LAST, ...over });
  assert.deepEqual(at(GW), { kind: "gateway", model: GW, claudeModel: OPUS, gatewayModel: REAL, effort: "medium" });
  assert.deepEqual([at(GW, {}, "MANAGER").claudeModel, at(GW, {}, "MANAGER").effort, at(GW, {}, "GENERAL").claudeModel], [SONNET, "low", SONNET]);
  for (const m of [OPUS, "claude-cli/sonnet", "vendor/plain", "gatewayish/x"]) assert.deepEqual(at(m), { kind: "direct", model: m });
  // claudeCliFallbackModel, which a model may change, never names the primary
  assert.equal(at(GW, { llm: { gatewayModel: REAL, claudeCliFallbackModel: "evil/other-model" } }).gatewayModel, REAL);
  // unusable: the role runs on its Claude fallback, never dead
  for (const over of [{ hasEnv: false }, { llm: { claudeCliFallbackModel: REAL } }, { llm: { gatewayModel: LAST } }, { llm: { gatewayModel: GW } }, { llm: { gatewayModel: OPUS } }, { llm: {} }]) {
    const r = at(GW, over);
    assert.deepEqual([r.kind, r.model], ["direct", OPUS]);
    assert.ok(r.problem);
  }
  assert.equal(at(GW, { llm: { ...llm, screeningClaudeFallbackModel: "claude-cli/claude-haiku-5-5" } }).claudeModel, "claude-cli/claude-haiku-5-5");
  assert.equal(at(GW, { llm: { ...llm, screeningClaudeFallbackModel: "vendor/x" } }).claudeModel, OPUS, "only a claude-cli/ id can stand behind the gateway");
});

test("config: a pasted real id never stays in a role key; router keys and their defaults", async () => {
  const { normalizeLlmModel } = await import("../config.js");
  for (const v of [GW, `gateway/${REAL}`, " Gateway/x ", "gateway"]) assert.equal(normalizeLlmModel(v), GW);
  assert.equal(normalizeLlmModel("vendor/x"), "vendor/x");
  assert.deepEqual(R.routerConfig({}), {
    gatewayModel: null, gatewayTimeoutMs: 45000, gatewayClaudeFallbackTimeoutMs: 90000, gatewayNoCache: true,
    screeningClaudeFallbackModel: OPUS, managementClaudeFallbackModel: SONNET, generalClaudeFallbackModel: SONNET,
    screeningGatewayEffort: "medium", managementGatewayEffort: "low", generalGatewayEffort: "medium",
  });
  const c = R.routerConfig({ gatewayNoCache: "false", gatewayTimeoutMs: 1, screeningGatewayEffort: "none", managementGatewayEffort: "turbo", generalGatewayEffort: null });
  assert.deepEqual([c.gatewayNoCache, c.gatewayTimeoutMs, c.screeningGatewayEffort, c.managementGatewayEffort, c.generalGatewayEffort], [false, 10000, "none", null, null]);
  const read = (f) => fs.readFileSync(path.join(WT, f), "utf8");
  for (const f of ["tools/executor.js", "tools/definitions.js"]) assert.doesNotMatch(read(f), /gatewayModel\b.*\[|gatewayTimeoutMs|gatewayClaudeFallbackTimeoutMs|gatewayNoCache|GatewayEffort|ClaudeFallbackModel/, `${f}: operator only`);
});

// ── success, all three roles ────────────────────────────────────────────────

test("every role: the gateway answers first, with its own request shape; Claude and the last resort are not asked", async () => {
  for (const [role, effort, single] of [["SCREENER", "medium", true], ["MANAGER", "low", false], ["GENERAL", "medium", false]]) {
    const o = await drive({ ...ON, cli: "ok", settings: true, primary: [calls(call("get_wallet_balance")), say("NO DEPLOY: done")], runs: [{ ...SCREEN, role, goal: "status", tools: {} }] });
    assert.deepEqual(o.results, ["NO DEPLOY: done"], role);
    assert.deepEqual(o.requests.map((r) => [r.to, r.body.model]), [["primary", REAL], ["primary", REAL]]);
    const b = o.requests[0].body;
    assert.deepEqual([b.cache, b.reasoning_effort, b.max_tokens, b.parallel_tool_calls], [{ "no-cache": true }, effort, 16384, single ? false : undefined], role);
    assert.deepEqual(o.requests[1].body.cache, { "no-cache": true });
    assert.equal(/NO DEPLOY:/.test(b.messages[0].content.split("Never invent tool outputs").at(-1)), role === "SCREENER");
    assert.deepEqual(providers(o), ["gateway-primary", "gateway-primary"]);
    assert.deepEqual(usageModels(o), [GW, GW]);
    assert.match(o.logs.find((l) => l.includes("[LLM_USAGE]")), /input=60 cache_read=40 .*output=7/);
    assert.match(o.statusLine, /^🤖 Gateway model ✓ → Claude → gemini-helium · last answer just now \((under 0\.1|0\.\d) s, 2 calls\)$/);
    assert.match(o.report, /LLM: gateway model answering/);
    assert.match(o.report, /Screening: <code>Gateway model<\/code> → <code>Claude Opus 5\.6<\/code> → <code>gemini-helium<\/code>/);
    assert.deepEqual(o.alerts, []);
    noLeak(o);
  }
});

// ── failures of the gateway ─────────────────────────────────────────────────

test("a gateway failure gives the step to Claude, not to the last resort; the next step starts on the gateway again", async () => {
  const kinds = {
    refused: err(400, `model ${REAL} at https://api.gateway.example/v1 rejects this`), server: err(502), empty: say(""),
    reasoning_only: answer({ content: "", reasoning_content: "I could deploy" }, "length"), think_only: say("<think>I will deploy A"),
    malformed: answer({ tool_calls: [{ id: "a", function: {} }] }), no_choices: { body: { error: { code: 503 } } },
    cut_deploy: answer({ tool_calls: [call("deploy_position", '{"pool_address":"A","conviction":')] }, "length"),
  };
  await Promise.all(Object.entries(kinds).map(async ([kind, bad]) => {
    const o = await drive({ ...ON, cli: [cliCall("get_wallet_balance")], primary: [bad, say("NO DEPLOY: gw")], runs: [SCREEN] });
    assert.deepEqual(o.results, ["NO DEPLOY: gw"], kind);
    assert.deepEqual(providers(o), ["claude-fallback", "gateway-primary"], kind);
    assert.deepEqual(usageModels(o), [OPUS, GW], kind);
    assert.equal(to(o, "last").length, 0, kind);
    assert.deepEqual(o.waits, [], `${kind}: no retry wait`);
    assert.equal(o.logs.filter((l) => l.includes("[LLM_ROUTER] gateway model failed after")).length, 1, kind);
    assert.deepEqual(o.alerts, [], `${kind}: one failure is no state change`);
    assert.deepEqual(o.tools.filter((t) => t.name === "deploy_position"), [], kind);
    // the gateway gets a valid transcript of Claude's step
    const h = to(o, "primary")[1].body.messages;
    assert.equal(h.at(-1).role, "tool");
    assert.equal(h.at(-1).tool_call_id, h.at(-2).tool_calls[0].id);
    noLeak(o);
  }));
});

test("a gateway that hangs is cut off by gatewayTimeoutMs and Claude answers", async () => {
  const o = await drive({ ...ON, config: { ...ON.config, gatewayTimeoutMs: 11000 }, cli: "ok", primary: [{ hangBody: true }], runs: [{ ...SCREEN, role: "MANAGER", goal: "judge" }] });
  assert.deepEqual(o.results, ["from claude"]);
  assert.ok(o.walls[0] >= 10900 && o.walls[0] < 17000, String(o.walls[0]));
  assert.ok(o.logs.some((l) => /gateway model failed after 1\d\.\ds: timeout \(11 s\)/.test(l)));
});

test("breaker open: steps go straight to Claude; one alert pair; recovery after 2 minutes", async () => {
  const o = await drive({ ...ON, cli: "ok", primary: [err(500), err(500), say("gw")],
    runs: [{ ...SCREEN, role: "MANAGER", goal: "judge" }, { ...SCREEN, role: "MANAGER", goal: "judge" }, { ...SCREEN, role: "MANAGER", goal: "judge" }, { ...SCREEN, role: "MANAGER", goal: "judge", shiftMs: R.PRIMARY_BREAKER_COOLDOWN_MS + 1000 }] });
  assert.deepEqual(o.results, ["from claude", "from claude", "from claude", "gw"]);
  assert.equal(to(o, "primary").length, 3, "the third step did not ask it");
  assert.equal(o.alerts.length, 2);
  assert.match(o.alerts[0], /^⚠️ <b>Gateway model unavailable<\/b> — using Claude · HTTP 500 · skipped until/);
  assert.match(o.alerts[1], /^✅ <b>Gateway model back<\/b> — first in line again · down since/);
  noLeak(o);
});

test("a refused key or a used-up budget opens the breaker at once, for 30 minutes", async () => {
  const cap = /spend cap reached/, key = /key refused/;
  for (const [status, message, want, extra] of [
    [400, "Budget has been exceeded! Current cost: 1.21, Max budget: 1.0", cap],
    [400, "context too long: 210000 tokens", null],
    [400, "thinking budget exceeds the maximum of 8192", null],
    [400, "budget_tokens must not exceed max_tokens", null],
    [500, "budget exceeded", null],
    [402, "", cap], [402, "Payment Required", cap], [402, "This request requires more credits, or fewer max_tokens.", cap],
    [401, "Invalid API key", key], [403, "not allowed for this team", key], [403, "Your credit balance is too low", cap],
    [429, "Quota exceeded for quota metric 'requests per minute' and limit 'RPM per project'", null],
    [429, "Rate limit reached on requests per min. Limit: 3. Try again in 20s. Add a payment method at https://platform.example.com/account/billing/credits-exhausted to raise it.", null],
    [429, "Too many requests", null], [429, "Resource has been exhausted (e.g. check quota).", null],
    [429, "You exceeded your current quota, please check your plan and billing details.", cap, { code: "insufficient_quota" }],
    [429, "ExceededBudget: key over budget", cap], [429, "x", cap, { type: "budget_exceeded" }], [429, "Monthly spending limit reached", cap],
    [404, "model not found", null], [422, "tools.3.function: invalid schema", null],
  ]) {
    const r = gatewayRefusal({ status, message, ...extra });
    if (want) assert.match(r?.reason ?? "", want, `${status} ${message}`); else assert.equal(r, null, `${status} ${message}`);
  }
  for (const [bad, text] of [[err(401), /HTTP 401.* key refused/], [err(400, "ExceededBudget: budget has been exceeded"), /spend cap reached/]]) {
    const m = { ...SCREEN, role: "MANAGER", goal: "judge" };
    const o = await drive({ ...ON, cli: "ok", primary: [bad], runs: [m, m, { ...m, shiftMs: GATEWAY_REFUSED_COOLDOWN_MS - 60_000 }] });
    assert.equal(to(o, "primary").length, 1);
    assert.equal(o.alerts.length, 1);
    assert.match(o.alerts[0], text);
    noLeak(o);
  }
});

test("gateway and Claude down: the last resort answers; Claude is reported once it was needed and is broken", async () => {
  const m = { ...SCREEN, role: "MANAGER", goal: "judge" };
  const o = await drive({ ...ON, cli: "fail", gateway: "dead", runs: [m, m, m, m] });
  assert.deepEqual(o.results, Array(4).fill("from last"));
  assert.deepEqual(providers(o), Array(4).fill("fallback-last"));
  for (const r of o.requests) assert.deepEqual([r.to, r.body.model, r.body.cache, r.body.reasoning_effort], ["last", LAST, undefined, undefined]);
  assert.equal(o.alerts.filter((a) => /Gateway model unavailable/.test(a)).length, 1);
  assert.equal(o.alerts.filter((a) => /Claude fallback unavailable<\/b> — 3 errors in a row/.test(a)).length, 1);
  assert.equal(o.alerts.length, 2);
  assert.match(o.statusLine, /^🤖 ⚠️ Gateway model ✗ → Claude ✗ → gemini-helium ✓ · retry/);
  assert.match(o.report, /on the last resort/);
  noLeak(o);
  const down = await drive({ ...ON, cli: "fail", primary: [err(500), say("gw")], last: [err(401)], runs: [m, m] });
  assert.match(down.results[0], /^THROWN 401/);
  assert.equal(down.results[1], "gw");
  assert.ok(down.alerts.some((a) => /🛑 <b>LLM down/.test(a)));
  assert.match(down.alerts.at(-1), /LLM answering again<\/b> via <code>Gateway model/);
});

test("a broken Claude raises no alert while the gateway answers; a login failure when needed alerts once an hour", async () => {
  const quiet = await drive({ ...ON, cli: "fail", primary: [say("gw")], runs: Array(5).fill({ ...SCREEN, role: "MANAGER", goal: "judge" }) });
  assert.deepEqual(quiet.alerts, []);
  const S = await import("../llm-status.js");
  const sent = [];
  const realNow = Date.now;
  let t = realNow();
  Date.now = () => t;
  S.setLlmStatusNotifier((h) => { sent.push(h); });
  S.resetLlmStatus();
  const login = () => S.recordStandbyFailure({ role: "MANAGER", model: SONNET, error: new Error("OAuth session expired"), lastResortModel: LAST, cooldown: { until: t + 900_000, reason: "login" } });
  try {
    login(); login();
    assert.equal(sent.length, 1);
    assert.match(sent[0], /Claude fallback unavailable<\/b> — login rejected[\s\S]*setup-token/);
    S.recordGatewayAnswer({ role: "MANAGER" });
    assert.equal(sent.length, 1);
    t += 61 * 60_000; login();
    assert.equal(sent.length, 2);
    S.recordClaudeSuccess({ role: "MANAGER", model: SONNET, router: true });
    assert.match(sent[2], /✅ <b>Claude fallback back/);
    S.recordClaudeSuccess({ role: "MANAGER", model: SONNET, router: true });
    assert.equal(sent.length, 3);
  } finally {
    Date.now = realNow;
    S.setLlmStatusNotifier(null);
    S.resetLlmStatus();
  }
});

// ── the loop ────────────────────────────────────────────────────────────────

test("gateway → Claude → last resort → gateway in one loop: every provider gets the whole, valid history", async () => {
  // step 0 gateway (two reads, same id twice), 1 Claude, 2 last resort, which refuses the system role, 3 gateway
  const o = await drive({ ...ON,
    primary: [calls(call("get_wallet_balance"), call("get_my_positions<|channel|>x")), err(500), err(400), say("NO DEPLOY: end")],
    cli: [cliCall("get_pool_memory", { pool_address: "P" }), "{\"action\":\"respond\",\"content\":\"\"}"],
    last: [err(400, "Invalid message role: system"), calls(call("get_token_info", { query: "T" }))],
    runs: [{ ...SCREEN, maxSteps: 6, tools: { get_pool_memory: { result: { seen: "MEM" } } } }] });
  // Claude's second answer is empty: that step ends there and the gateway is asked again.
  assert.deepEqual(providers(o).slice(0, 2), ["gateway-primary", "claude-fallback"]);
  assert.equal(o.results[0], "NO DEPLOY: end");
  const ids = to(o, "primary").at(-1).body.messages.flatMap((m) => (m.tool_calls ?? []).map((tc) => tc.id));
  assert.equal(new Set(ids).size, ids.length, "tool-call ids are unique across providers");
  assert.match(o.cliInputs[0].stdin, /TOOL RESULT \(get_wallet_balance\)[\s\S]*TOOL RESULT \(get_my_positions\)/);
  noLeak(o);

  const p = await drive({ ...ON, cli: "fail", primary: [calls(call("get_wallet_balance"), call("get_my_positions<|channel|>x")), err(400), say("NO DEPLOY: end")],
    last: [err(400, "Invalid message role: system"), calls(call("get_token_info", { query: "T" }))], runs: [{ ...SCREEN, maxSteps: 6 }] });
  assert.deepEqual(providers(p), ["gateway-primary", "fallback-last", "gateway-primary"]);
  const embedded = to(p, "last")[1].body.messages;
  assert.equal(embedded.some((m) => m.role === "system"), false);
  assert.equal(embedded.filter((m) => m.role === "tool").length, 2, "tool results survive the switch to an embedded system prompt");
  const end = to(p, "primary").at(-1).body.messages;
  assert.equal(end[0].role, "system");
  assert.equal(end.filter((m) => m.role === "tool").length, 3);
  for (const [i, m] of end.entries()) {
    if (m.role !== "tool") continue;
    const caller = end.slice(0, i).findLast((x) => x.tool_calls);
    assert.ok(caller.tool_calls.some((tc) => tc.id === m.tool_call_id));
  }
});

test("a deploy from the gateway: executed once, arguments sanitised, roles enforced, argument repair refused", async () => {
  const o = await drive({ ...ON, cli: "ok", runs: [{ ...SCREEN, tools: { deploy_position: { result: { success: true } } } }],
    primary: [calls(call("deploy_position", { pool_address: POOL_A, amount_y: 0.4, _operator_override: true }), call("deploy_position", { pool_address: POOL_B }), call("close_position", { position_address: "X" })), calls(call("deploy_position", { pool_address: POOL_C })), say("done")] });
  assert.deepEqual(o.tools.map((t) => `${t.at}:${t.name}`), ["start:deploy_position", "end:deploy_position"]);
  assert.deepEqual(o.callbacks[0].args, { pool_address: POOL_A, amount_y: 0.4 });
  assert.ok(o.logs.some((l) => /\[TOOL_ROLE\] SCREENER: refused close_position/.test(l)));
  assert.deepEqual(o.results, ["done"]);
});

test("a transaction call in an answer stopped by the token cap never runs, valid arguments or not; reads still do", async () => {
  // Closed by the gateway where the cap hit: `"conviction":"low"` never came, i.e. a full-size deploy.
  const cut = (...c) => answer({ tool_calls: c }, "length");
  const deploy = call("deploy_position", { pool_address: POOL_A, amount_y: 0.4 });
  const tools = { deploy_position: { result: { success: true } } };
  const o = await drive({ ...ON, cli: [cliCall("deploy_position", { pool_address: POOL_A, conviction: "low" }), cliSay("done")], primary: [cut(deploy), say("done")], runs: [{ ...SCREEN, tools }] });
  assert.deepEqual(o.callbacks.filter((c) => c.at === "start").map((c) => c.args), [{ pool_address: POOL_A, conviction: "low" }], "only Claude's complete call ran");
  assert.deepEqual(providers(o), ["claude-fallback", "gateway-primary"]);
  assert.ok(o.logs.some((l) => /gateway model failed .*deploy_position in an answer cut off by the output token cap/.test(l)));
  assert.deepEqual(o.alerts, []);
  // beside a read: the whole answer is dropped; a read alone is used
  const mixed = await drive({ ...ON, cli: [cliSay("NO DEPLOY: c")], primary: [cut(call("get_pool_memory", { pool_address: "A" }), deploy)], runs: [{ ...SCREEN, tools }] });
  assert.deepEqual([mixed.tools, mixed.results], [[], ["NO DEPLOY: c"]]);
  const read = await drive({ ...ON, primary: [cut(call("get_pool_memory", { pool_address: "A" })), say("NO DEPLOY: r")], runs: [SCREEN] });
  assert.deepEqual([providers(read), read.tools.filter((t) => t.at === "start").map((t) => t.name)], [["gateway-primary", "gateway-primary"], ["get_pool_memory"]]);
  // the last resort and a role on a plain model id follow the same rule
  for (const sc of [{ ...ON, cli: "fail", primary: [err(500)], runs: [{ ...SCREEN, tools }] }, { gateway: "off", runs: [{ ...SCREEN, model: "some/plain", tools }] }]) {
    const r = await drive({ ...sc, last: [cut(deploy), say("NO DEPLOY: l")] });
    assert.deepEqual(r.tools, []);
    assert.deepEqual(r.results, ["NO DEPLOY: l"]);
  }
});

test("NO DEPLOY from the gateway is final; an unclear text is asked again as a user reminder, then given up", async () => {
  const ok = await drive({ ...ON, primary: [say("<think>maybe deploy A</think>\n**⛔ NO DEPLOY** — thin pools")], runs: [SCREEN] });
  assert.deepEqual(ok.results, ["**⛔ NO DEPLOY** — thin pools"]);
  assert.equal(ok.requests.length, 1);
  const vague = await drive({ ...ON, cli: "ok", primary: [say("Nothing looks good.")], runs: [SCREEN] });
  assert.equal(vague.finals[0].noToolFallback, true);
  assert.equal(vague.requests.length, 3);
  const h = vague.requests[1].body.messages;
  assert.deepEqual(h.map((m) => m.role), ["system", "user"]);
  assert.match(h[1].content, /\[SYSTEM REMINDER\]\nYou have not used any tool yet/);
});

test("GENERAL: a tool is forced only when a text answer would be refused; a refused tool_choice is renegotiated", async () => {
  const first = async (goal) => (await drive({ ...ON, primary: [calls(call("get_my_positions")), say("ok")], runs: [{ ...SCREEN, role: "GENERAL", goal }] })).requests.map((r) => r.body.tool_choice);
  assert.deepEqual(await first("close SOL-X"), ["required", "auto"]);
  assert.deepEqual(await first("why did you close SOL-X?"), ["auto", "auto"]);
  assert.deepEqual(await first("hello"), ["auto", "auto"]);
  const no = await drive({ ...ON, primary: [err(400, "tool_choice required unsupported"), calls(call("get_my_positions")), say("ok")], runs: [{ ...SCREEN, role: "GENERAL", goal: "close SOL-X" }] });
  assert.deepEqual(no.requests.map((r) => r.body.tool_choice), ["required", "auto", "auto"]);
});

test("reads of one gateway answer run at most six at a time", async () => {
  const many = Array.from({ length: 14 }, (_, i) => call("get_pool_memory", { pool_address: `P${i}` }));
  const o = await drive({ ...ON, primary: [calls(...many), say("ok")], runs: [{ ...SCREEN, role: "SCREENER", tools: { get_pool_memory: { ms: 20 } } , goal: "x" }] });
  let now = 0; let max = 0;
  for (const e of o.tools) { now += e.at === "start" ? 1 : -1; max = Math.max(max, now); }
  assert.deepEqual([max, now, o.tools.length], [6, 0, 28]);
  assert.equal(o.requests[1].body.messages.filter((m) => m.role === "tool").length, 14);
});

test("optional fields: omitted when off, dropped and remembered when the gateway refuses them", async () => {
  const off = await drive({ ...ON, config: { ...ON.config, gatewayNoCache: false, screeningGatewayEffort: null }, primary: [say("NO DEPLOY: a")], runs: [SCREEN] });
  assert.equal("cache" in off.requests[0].body, false);
  assert.equal("reasoning_effort" in off.requests[0].body, false);
  const o = await drive({ ...ON, primary: [err(400, "Unknown field: reasoning_effort"), say("NO DEPLOY: a")], runs: [SCREEN, SCREEN] });
  assert.deepEqual(o.requests.map((r) => r.body.reasoning_effort), ["medium", undefined, undefined]);
  assert.equal(o.logs.filter((l) => /the gateway refused reasoning_effort/.test(l)).length, 1);
  assert.ok(o.requests.every((r) => r.body.cache["no-cache"] === true));
  const none = await drive({ ...ON, config: { ...ON.config, screeningGatewayEffort: "none" }, primary: [say("NO DEPLOY: a")], runs: [SCREEN] });
  assert.deepEqual([none.requests[0].body.reasoning_effort, none.requests[0].body.max_tokens], ["none", 2048]);
});

// ── the single question (harvest straddle) ──────────────────────────────────

test("singleCompletion follows the management role: gateway, then Claude, then the last resort", async () => {
  const run = { role: "MANAGER", model: GW, single: { timeoutMs: 24000 } };
  const ok = await drive({ ...ON, primary: [say("{\"a\":1}")], runs: [run] });
  assert.deepEqual(ok.results, [{ text: "{\"a\":1}", model: GW }]);
  assert.deepEqual([ok.requests[0].body.cache, ok.requests[0].body.tools, ok.requests[0].body.reasoning_effort], [{ "no-cache": true }, undefined, "low"]);
  for (const bad of [err(500), say(""), calls(call("close_position"))]) {
    const c = await drive({ ...ON, cli: [cliSay("x")], primary: [bad], runs: [run] });
    assert.deepEqual(c.results, [{ text: cliSay("x"), model: SONNET }]);
    noLeak(c);
  }
  const last = await drive({ ...ON, cli: "fail", primary: [err(500)], runs: [run] });
  assert.deepEqual(last.results, [{ text: "from last", model: LAST }]);
  assert.deepEqual(providers(last), ["fallback-last"]);
  const slow = await drive({ ...ON, cli: [cliSay("x")], primary: [{ hang: true }], runs: [{ ...run, single: { timeoutMs: 8000 } }] });
  assert.deepEqual(slow.results, [{ text: cliSay("x"), model: SONNET }]);
  // Half of 8 s for the gateway: later than that = it was given more, earlier = less. (Not 6 s: the driver
  // fires a 3000 ms timer at once, which hid a gateway that got the whole budget.)
  assert.ok(slow.walls[0] >= 3900 && slow.walls[0] < 5200, `the gateway gets half of the budget (${slow.walls[0]} ms)`);
  assert.equal(slow.logs.filter((l) => /single: gateway model failed after (3\.9|4\.\d)s: too late/.test(l)).length, 1);
  assert.deepEqual(slow.alerts, []);
});

test("singleCompletion for the position agent: gateway only with its own time and effort, nobody after it, logged as AGENT", async () => {
  const urgent = { role: "MANAGER", model: GW, single: { timeoutMs: 9000, gatewayMs: 9000, gatewayOnly: true, effort: "none", usageRole: "AGENT", label: "position_agent_urgent" } };
  const ok = await drive({ ...ON, primary: [say("{\"a\":1}")], runs: [urgent] });
  assert.deepEqual(ok.results, [{ text: "{\"a\":1}", model: GW }]);
  assert.deepEqual([ok.requests[0].body.reasoning_effort, ok.requests[0].body.max_tokens, ok.requests[0].body.cache["no-cache"]], ["none", 2048, true]);
  assert.equal(ok.logs.filter((l) => /\[LLM_USAGE\] role=AGENT step=position_agent_urgent/.test(l)).length, 1);
  const bad = await drive({ ...ON, cli: [cliSay("x")], primary: [err(500)], runs: [urgent] });
  assert.equal(bad.requests.length, 1); // neither Claude nor the last resort was asked
  assert.deepEqual(providers(bad), []);
  assert.match(JSON.stringify(bad.results[0]), /gateway model failed|error/i);
  noLeak(bad);
  const claude = await drive({ ...ON, cli: [cliSay("x")], primary: [say("wrong")], runs: [{ ...urgent, model: SONNET }] });
  assert.equal(claude.requests.length, 0);
  assert.match(JSON.stringify(claude.results[0]), /not in use/);
  const late = await drive({ ...ON, cli: [cliSay("x")], primary: [{ hang: true }], runs: [{ ...urgent, single: { ...urgent.single, timeoutMs: 8000, gatewayMs: 5600, gatewayOnly: false } }] });
  assert.deepEqual(late.results, [{ text: cliSay("x"), model: SONNET }]);
  assert.ok(late.walls[0] >= 5500 && late.walls[0] < 6800, `${late.walls[0]} ms`);
});

test("the position agent's failures open only its own breaker; the roles' breaker does not see them", async () => {
  const agent = { role: "MANAGER", model: GW, single: { timeoutMs: 9000, gatewayMs: 9000, gatewayOnly: true, effort: "none", usageRole: "AGENT", label: "position_agent_urgent" } };
  const role = { role: "MANAGER", model: GW, single: { timeoutMs: 9000, label: "straddle_decision" } };
  const o = await drive({ ...ON, cli: [cliSay("x")], primary: [err(500), err(429), say("for the role")], runs: [agent, agent, agent, role] });
  assert.equal(to(o, "primary").length || o.requests.length, 3, "the third agent question is skipped, the role's is sent");
  assert.deepEqual(o.results.at(-1), { text: "for the role", model: GW });
  assert.deepEqual(o.alerts, [], "log lines only");
  noLeak(o);
});

test("a cancelled attempt stops its request; only a cancellation for lateness counts as a failure", async () => {
  const make = () => {
    const aborted = [];
    const breaker = createBreaker();
    const gw = createFallbackGateway({ baseUrl: "http://x", apiKey: "k", connectCheck: async () => {}, breaker, client: { chat: { completions: { create: (_p, { signal }) => new Promise((_, rej) => signal.addEventListener("abort", () => { aborted.push(1); rej(new Error("aborted")); })) } } } });
    const attempt = async (reason) => { const ac = new AbortController(); const p = gw.attempt({ model: "m", messages: [], signal: ac.signal }); await new Promise((r) => setTimeout(r, 5)); ac.abort(reason); return p; };
    return { aborted, breaker, attempt };
  };
  const a = make();
  for (let i = 0; i < 5; i++) assert.deepEqual(await a.attempt("superseded by an urgent question"), { ok: false, reason: "cancelled", outage: false, detail: "" });
  assert.equal(a.aborted.length, 5);
  assert.equal(a.breaker.available(), true);
  const b = make();
  await b.attempt("late"); await b.attempt("late");
  assert.equal(b.breaker.available(), false);
});

// ── not configured, settings, secrecy ───────────────────────────────────────

test("without the env pair or a usable id a gateway role is its Claude chain, with one warning", async () => {
  for (const over of [{ gateway: "off" }, { gateway: "half" }, { config: { ...ROLES } }, { config: { ...ROLES, claudeCliFallbackModel: REAL } }]) {
    const o = await drive({ ...ON, ...over, cli: "ok", settings: true, primary: [say("wrong")], runs: [SCREEN, { ...SCREEN, role: "MANAGER", goal: "judge" }].map((r) => ({ ...r, goal: "status" })) });
    assert.deepEqual(o.results, ["from claude", "from claude"]);
    assert.deepEqual(providers(o), ["claude-cli", "claude-cli"]);
    assert.deepEqual(usageModels(o), [OPUS, SONNET]);
    assert.equal(o.logs.filter((l) => l.includes("[LLM_ROUTER]")).length, 1);
    assert.match(o.statusLine, /gateway model not configured$/);
    assert.match(o.report, /LLM: gateway model not configured/);
    assert.match(o.settings[0].text, /⚠️ Gateway model not in use/);
  }
});

test("the real id is in the requests and nowhere else, also when claudeCliFallbackModel holds it or a claude-cli/ role falls back to it", async () => {
  const echo = err(404, `The model ${REAL} does not exist at https://api.gateway.example/v1`);
  const mixed = { ...ROLES, gatewayModel: REAL, claudeCliFallbackModel: REAL, generalModel: SONNET };
  const o = await drive({ ...ON, config: mixed, cli: "fail", settings: true, primary: [echo, echo, say("ok"), say("ok")],
    runs: [{ ...SCREEN, goal: "status" }, { role: "GENERAL", model: SONNET, goal: "hi" }, { role: "GENERAL", model: SONNET, goal: "hi" }, { ...SCREEN, goal: "status" }] });
  assert.ok(to(o, "primary").every((r) => r.body.model === REAL));
  assert.deepEqual(providers(o), ["fallback-last", "fallback-last", "fallback-primary", "gateway-primary"]);
  assert.deepEqual(o.settings[1].items.filter((i) => i.page === "llm").map((i) => i.value), [GW, GW, SONNET]);
  assert.match(o.settings[0].text, /Chain, screening: <code>Gateway model<\/code> → <code>claude-cli\/claude-opus-5-6<\/code>/);
  noLeak(o);
  const pasted = await drive({ ...ON, config: { ...ON.config, screeningModel: `gateway/${REAL}` }, settings: true, primary: [say("ok")], runs: [{ ...SCREEN, goal: "status", model: `gateway/${REAL}` }] });
  noLeak(pasted);
});

test("a gateway role without the env pair: the id left in claudeCliFallbackModel is in no log, alert or text", async () => {
  const screen = SCREEN;
  const texts = [err(429, `Rate limit for ${REAL.toUpperCase()}`), err(429, `slow down ${REAL}`), err(401, `no access to ${REAL}`)];
  for (const gateway of ["off", "half"]) {
    for (const [name, last, model] of [
      ["answers", [say("NO DEPLOY: x")], REAL], ["refused", [err(404, `${REAL} not found`), say("NO DEPLOY: x")], REAL],
      ["down", texts, REAL], ["no choices", [{ body: { model: REAL, error: { message: `${REAL} broke` } } }], REAL],
      ["cut call", [answer({ tool_calls: [call("deploy_position", "{\"a\":")] }, "length"), say("NO DEPLOY: x")], REAL],
    ]) {
      const o = await drive({ gateway, config: { ...ROLES, claudeCliFallbackModel: model }, cli: "fail", settings: true, last,
        runs: [screen, screen, screen, { role: "MANAGER", model: GW, single: { timeoutMs: 24000 } }] });
      assert.equal(to(o, "primary").length, 0);
      assert.equal(o.requests[0].body.model, REAL, `${gateway} ${name}: it is what the operator configured for this endpoint`);
      assert.ok(o.logs.some((l) => /falling back to custom-fallback/.test(l)), name);
      const want = ["down", "no choices"].includes(name) ? /LLM down[\s\S]*custom-fallback|Claude CLI failing[\s\S]*custom-fallback/ : /Claude CLI failing[\s\S]*custom-fallback/;
      assert.ok(o.alerts.some((a) => want.test(a)), `${name} ${JSON.stringify(o.alerts)}`);
      noLeak(o);
    }
  }
  // the gateway's own id is never sent to the other endpoint
  const own = await drive({ gateway: "off", config: { ...ROLES, gatewayModel: REAL, claudeCliFallbackModel: REAL }, cli: "fail", last: [say("NO DEPLOY: x")], runs: [screen] });
  assert.deepEqual(own.requests.map((r) => r.body.model), [LAST]);
  noLeak(own);
});

test("mask: the id in any letter case or spelling, its last segment; a text that still looks like it names one is withheld", () => {
  const m = (t, modelId = "vendor/Example-Chat-9") => maskGatewayText(t, { modelId, baseUrl: "https://api.gateway.example/v1", apiKey: "k-1" });
  const W = "provider text withheld";
  assert.equal(m("example-chat-9 failed", "examplechat9"), "<model> failed", "separators the configured id does not have");
  for (const [text, want] of [
    ["VENDOR/EXAMPLE-CHAT-9 is overloaded", "<model> is overloaded"], ["example-chat-9 overloaded", "<model> overloaded"],
    ["Example_Chat_9 failed", "<model> failed"], ["ExampleChat9 failed", "<model> failed"], ["EXAMPLE CHAT 9 failed", "<model> failed"], ["vendor.example-chat.9 failed", "<model> failed"],
    ["The model `other-name` does not exist", W], ["The model `Example-Chat-9` does not exist", W], ["Received Model Group=some-name", W], ["model: abc", W], ["unknown model foo-chat", W],
    ["key not allowed. allowed: foo-chat, bar-pro", W], ["use foo-chat or bar", W], ["allowed: foo-chat", W], ["no such model, try foo and bar", W], ["models available: foo", W],
    ["the model is overloaded", "the model is overloaded"], ["model Example-Chat-9 at https://api.gateway.example/v1 rejects this", "model <model> at <url> rejects this"], ["max_tokens 16384 is too large", "max_tokens 16384 is too large"],
    ["upstream other-chat-4 failed", W], ["see org/thing-2", W],
    ["upstream foo-chat failed", "upstream foo-chat failed"], // not recognised: no digit, no list, no "model"
  ]) assert.equal(m(text), want, text);
  const t0 = Date.now();
  for (const big of ["a-", "a.", "model x, ", "Example "]) { m(big.repeat(1e5)); gatewayRefusal({ status: 400, message: big.repeat(1e5) }); }
  assert.ok(Date.now() - t0 < 2000, "a huge error body does not hold up the bot");
  assert.equal(maskGatewayText("other-chat-4 at https://api.gateway.example/x", { baseUrl: "https://api.gateway.example/v1" }), "other-chat-4 at <url>", "without a hidden id the text is as before");
});

test("no-cache refused: the same request once without it, remembered, one log line, one alert, shown by /llm — both uses of the gateway", async () => {
  const claudeFirst = { screeningModel: SONNET, managementModel: SONNET, generalModel: SONNET, claudeCliFallbackModel: REAL };
  for (const [config, run, name] of [[ON.config, SCREEN, "primary"], [claudeFirst, { ...SCREEN, model: SONNET }, "fallback"]]) {
    for (const [status, message] of [[400, "Unrecognized request argument supplied: cache"], [422, "Unknown field in the request"], [400, "'cache' is not permitted"]]) {
      const o = await drive({ ...ON, config, cli: "fail", primary: [say("NO DEPLOY: a")], primaryRefuses: { field: "cache", status, message }, runs: [run, run, run] });
      assert.deepEqual(o.results, Array(3).fill("NO DEPLOY: a"), name);
      assert.deepEqual(o.requests.map((r) => [r.to, "cache" in r.body]), [["primary", true], ["primary", false], ["primary", false], ["primary", false]], `${name} ${message}`);
      const { cache, ...rest } = o.requests[0].body;
      assert.deepEqual(rest, o.requests[1].body, "nothing else changed");
      assert.equal(o.logs.filter((l) => l.includes("[LLM_FALLBACK] gateway refused the no-cache field — sending without it; identical requests may return a stored answer")).length, 1);
      assert.equal(o.alerts.filter((a) => /refused the no-cache field/.test(a)).length, 1);
      assert.match(o.report, /The gateway refused the no-cache field/);
    }
  }
  // Another refusal does not cost the field: not named, or refused again without it.
  const other = await drive({ ...ON, cli: "ok", primary: [err(400, "Unknown field: messages"), say("NO DEPLOY: a")], runs: [SCREEN, SCREEN] });
  assert.ok(other.requests.every((r) => r.body.cache));
  const again = await drive({ ...ON, cli: [cliSay("NO DEPLOY: c")], primary: [err(400, "Unknown field"), err(400, "Unknown field"), say("NO DEPLOY: a")], runs: [SCREEN, SCREEN] });
  assert.deepEqual(again.requests.map((r) => "cache" in r.body), [true, false, true]);
  assert.equal(again.alerts.length, 0);
  assert.doesNotMatch(again.report, /no-cache/);
  // The real cause was another field: what counts is an answer to the request that lacked only `cache`.
  const general = { ...SCREEN, role: "GENERAL", goal: "close SOL-X" };
  const unnamed = err(400, "unknown parameter");
  const choice = await drive({ ...ON, cli: "ok", primary: [unnamed, unnamed, calls(call("get_my_positions")), say("ok")], runs: [general] });
  assert.deepEqual(choice.requests.map((r) => ["cache" in r.body, r.body.tool_choice]), [[true, "required"], [false, "required"], [true, "auto"], [true, "auto"]]);
  assert.deepEqual([choice.alerts, choice.results], [[], ["ok"]]);
  const effort = await drive({ ...ON, primary: [unnamed, err(400, "Unknown field: reasoning_effort"), say("NO DEPLOY: a")], runs: [SCREEN, SCREEN] });
  assert.deepEqual(effort.requests.map((r) => ["cache" in r.body, "reasoning_effort" in r.body]), [[true, true], [false, true], [true, false], [true, false]]);
  assert.deepEqual(effort.alerts, []);
  // Both refused: the cache refusal is still learned, once it was the only change.
  const both = await drive({ ...ON, primary: [unnamed, calls(call("get_my_positions")), say("ok")], primaryRefuses: { field: "cache", status: 400, message: "Unknown field: cache" }, runs: [general] });
  assert.deepEqual(both.requests.map((r) => ["cache" in r.body, r.body.tool_choice]), [[true, "required"], [false, "required"], [true, "auto"], [false, "auto"], [false, "auto"]]);
  assert.equal(both.alerts.filter((a) => /refused the no-cache field/.test(a)).length, 1);
});

test("five refused requests in a row: one alert, two minutes on Claude, back when the probe is answered", async () => {
  const m = { ...SCREEN, role: "MANAGER", goal: "judge" };
  const n = GATEWAY_REFUSAL_STREAK;
  const bad = Array.from({ length: n + 1 }, (_, i) => err([400, 404, 422][i % 3], "no"));
  const later = { ...m, shiftMs: GATEWAY_REFUSAL_STREAK_COOLDOWN_MS + 1000 };
  const o = await drive({ ...ON, cli: "ok", primary: [...bad, say("gw")], runs: [...Array(n + 1).fill(m), later, m, later] });
  assert.deepEqual(o.results, [...Array(n + 3).fill("from claude"), "gw"]);
  assert.equal(to(o, "primary").length, n + 2, "skipped while open; one probe refused, the next answered");
  assert.equal(o.alerts.length, 2);
  assert.match(o.alerts[0], /^⚠️ <b>Gateway model keeps refusing requests<\/b> \(HTTP 404\) — using Claude · skipped until/);
  assert.match(o.alerts[1], /^✅ <b>Gateway model back/);
  const mixed = await drive({ ...ON, cli: "ok", primary: [err(400), err(400), err(400), err(400), say("gw"), err(400)], runs: Array(9).fill(m) });
  assert.deepEqual(mixed.alerts, [], "an answer in between starts the count again");
  assert.equal(to(mixed, "primary").length, 9);
});

test("one step has an end: Claude behind the gateway is cut off at 90 s, the last resort gets one attempt of 60 s; a claude-cli/ role keeps its own limit", async () => {
  const m = { ...SCREEN, role: "MANAGER", goal: "judge" };
  const cut = await drive({ ...ON, cli: "hang", primary: [err(500)], timers: { 90000: 200 }, runs: [m] });
  assert.deepEqual(cut.results, ["from last"]);
  assert.ok(cut.logs.some((l) => /falling back to google\/gemini-helium: Claude CLI timed out after 90s/.test(l)));
  const own = await drive({ ...ON, config: { ...ON.config, claudeCliTimeoutMs: 70000 }, cli: "hang", primary: [err(500)], timers: { 70000: 200 }, runs: [m] });
  assert.deepEqual(own.results, ["from last"], "never more than claudeCliTimeoutMs");
  const direct = await drive({ ...ON, config: { screeningModel: SONNET }, cli: "hang", gateway: "off", timers: { 240000: 200 }, runs: [{ ...m, model: SONNET }] });
  assert.ok(direct.logs.some((l) => /timed out after 240s/.test(l)));
  for (const last of [[{ hang: true }], [{ hangBody: true }]]) {
    const o = await drive({ ...ON, cli: "fail", primary: [err(500)], last, timers: { 60000: 400, 59999: 400, 59998: 400, 59997: 400, 59996: 400, 59995: 400 }, runs: [m] });
    assert.deepEqual(o.results, ["THROWN timeout (60 s)"]);
    assert.ok(o.alerts.some((a) => /LLM down[\s\S]*timeout \(60 s\)/.test(a)));
  }
  for (const last of [err(503), err(429), { body: { error: { code: 502, message: "x" } } }]) {
    const o = await drive({ ...ON, cli: "fail", primary: [err(500)], last: [last, say("late")], runs: [m] });
    assert.match(o.results[0], /^THROWN/);
    assert.equal(to(o, "last").length, 1, "one attempt");
    assert.deepEqual(o.waits, []);
    assert.ok(o.alerts.some((a) => /LLM down/.test(a)));
  }
});

test("settings: gateway/default is served and may be set only while the gateway can answer; another gateway/ id never", async () => {
  const { servedValueForEntry } = await import("../settings-command.js");
  const { SETTINGS_HELP } = await import("../settings-help.js");
  assert.equal(servedValueForEntry(SETTINGS_HELP.screeningModel, GW), GW);
  assert.equal(servedValueForEntry(SETTINGS_HELP.screeningModel, `gateway/${REAL}`), undefined);
  const script = `
    const lines = []; console.log = (...a) => lines.push(a.join(" ")); console.error = console.log;
    const { executeTool } = await import(${JSON.stringify(path.join(WT, "tools/executor.js"))});
    const { config } = await import(${JSON.stringify(path.join(WT, "config.js"))});
    const set = async (v, k = "screeningModel") => { const r = await executeTool("update_config", { changes: { [k]: v } }); return [r.success === true, config.llm[k]]; };
    const env = process.env, out = [];
    out.push(await set("${GW}"));
    env.LLM_FALLBACK_BASE_URL = "http://x.invalid/v1"; env.LLM_FALLBACK_API_KEY = "k";
    out.push(await set("${GW}"));
    config.llm.claudeCliFallbackModel = "${REAL}"; // a model can set this one: it does not make the gateway usable
    const refused = await executeTool("update_config", { changes: { screeningModel: "${GW}" } });
    out.push([refused.success === true, /gatewayModel is not set/.test(refused.error)]);
    config.llm.gatewayModel = "${REAL}";
    out.push(await set("gateway/${REAL}"), await set("${GW}"), await set("${SONNET}"));
    process.stdout.write(JSON.stringify({ out, lines }), () => process.exit(0));`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "router-cfg-")); tmpDirs.push(dir);
  const env = { ...process.env, MERIDIAN_DATA_DIR: dir, PERSIST_BACKEND: "json", DRY_RUN: "true" };
  delete env.LLM_FALLBACK_BASE_URL; delete env.LLM_FALLBACK_API_KEY;
  const { out, lines } = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", script], { env, stdio: ["ignore", "pipe", "ignore"] }));
  const before = out[0][1];
  assert.deepEqual(out, [[false, before], [false, before], [false, true], [false, before], [true, GW], [true, SONNET]]);
  assert.doesNotMatch(lines.join("\n"), new RegExp(REAL));
});

// ── helpers ─────────────────────────────────────────────────────────────────

test("transcript and answer helpers", () => {
  const msgs = [{ role: "system", content: "S" }, { role: "user", content: "U" }, { role: "assistant", content: null, tool_calls: [call("f")] }, { role: "tool", tool_call_id: "call_0", content: "R" }, { role: "system", content: "again" }];
  const before = JSON.stringify(msgs);
  const g = R.gatewayMessages(msgs, "MANAGER");
  assert.deepEqual(g.map((m) => m.role), ["system", "user", "assistant", "tool", "user"]);
  assert.equal(R.gatewayMessages([{ role: "user", content: "x" }], "GENERAL")[0].role, "system");
  assert.deepEqual(R.withoutSystemRole(msgs).map((m) => m.role), ["user", "assistant", "tool", "user"]);
  assert.equal(JSON.stringify(msgs), before, "the loop's own transcript is not touched");
  for (const [text, want] of [["<think>a</think> b", "b"], ["a</think>b", "b"], ["<think>a", ""], ["plain", "plain"], ["say <think> literally </think>", "say <think> literally </think>"], [null, null]]) assert.equal(R.stripThinking(text), want);
  assert.match(buildTranscript(msgs), /TOOL RESULT \(f\)/);
});

test("a second answer stays valid when the breaker closes on a probe that was refused again", () => {
  let now = 0;
  const b = createBreaker({ cooldownMs: 100, now: () => now, wall: () => now });
  b.failure(b.acquire(), "HTTP 401", { immediate: true, waitMs: 1000 });
  now = 100; assert.equal(b.acquire(), null);
  now = 1000; b.failure(b.acquire(), "HTTP 401", { immediate: true, waitMs: 1000 });
  now = 1100; assert.equal(b.acquire(), null, "a refused probe waits the long time again");
  now = 2000; b.success(b.acquire());
  assert.equal(b.state().open, false);
  assert.equal(typeof createFallbackGateway, "function");
});

// ── the unchanged paths against the base commit ─────────────────────────────

test("claude-cli/ and plain roles equal the base commit: requests, waits, results, logs, alerts, texts (the gateway request gains only the no-cache field)", async (t) => {
  const git = (args) => execFileSync("git", ["-C", WT, ...args], { maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "pipe"] });
  try { git(["rev-parse", "--git-dir"]); } catch { t.skip("no git checkout"); return; }
  assert.doesNotThrow(() => git(["cat-file", "-e", `${BASE_COMMIT}^{commit}`]), `commit ${BASE_COMMIT} is missing`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "llmrt-base-"));
  tmpDirs.push(dir);
  for (const f of git(["ls-files", "-co", "--exclude-standard"]).toString().split("\n")) {
    if (!/\.(js|json|sql|cjs|mjs)$/.test(f) || /^(test|docs|scripts)\//.test(f) || !fs.existsSync(path.join(WT, f))) continue;
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.copyFileSync(path.join(WT, f), path.join(dir, f));
  }
  for (const f of LLM_LAYER) fs.writeFileSync(path.join(dir, f), git(["show", `${BASE_COMMIT}:${f}`]));
  fs.symlinkSync(fs.realpathSync(path.join(WT, "node_modules")), path.join(dir, "node_modules"));
  const fb = { gateway: "on", config: { claudeCliFallbackModel: "gw-general" }, last: [say("from last")] };
  const screen = { goal: SCREEN.goal, maxOutputTokens: 2048, tools: { deploy_position: { result: { success: true } } } };
  const e502 = { body: { error: { code: 502, message: "x" } } };
  const many = calls(...Array.from({ length: 9 }, (_, i) => call("get_pool_memory", { pool_address: `P${i}` }, `c${i}`)));
  const scenarios = {
    claude_ok: { ...fb, cli: "ok", runs: [{}, { role: "GENERAL", goal: "close it" }] },
    claude_tools: { ...fb, cli: [cliCall("get_wallet_balance"), cliSay("NO DEPLOY: x")], runs: [screen] },
    gateway_answers: { ...fb, primary: [many, calls(call("deploy_position", { pool_address: POOL_A })), say("done")], runs: [screen] },
    gateway_errors: { ...fb, primary: [err(401), err(400), say(""), err(500)], runs: [{}, {}, {}, {}, {}] },
    gateway_dead: { ...fb, gateway: "dead", runs: [{}, {}, {}] },
    forced_choice: { ...fb, primary: [err(400, "tool_choice"), calls(call("get_my_positions")), say("x")], runs: [{ role: "GENERAL", goal: "why did you close X" }] },
    no_pair: { last: [calls(call("get_pool_memory")), say("fin")], runs: [{}] },
    no_pair_errors: { last: [err(503), err(503), err(429), e502, e502, say("ok")], runs: [{}, {}] },
    system_role: { last: [err(400, "tool_choice required is not supported"), err(400, "Invalid message role: system"), say("a"), calls(call("get_my_positions")), say("b")], runs: [{ goal: "deploy into the best pool", role: "GENERAL" }] },
    plain: { ...fb, last: [say(""), many, say("x")], runs: [{ model: "some/plain" }] },
    plain_down: { ...fb, last: [err(401)], runs: [{ model: "some/plain" }, { model: "some/plain" }] },
    single_cli: { ...fb, cli: [cliSay("x")], runs: [{ role: "MANAGER", model: SONNET, single: { timeoutMs: 9000 } }] },
    single_gateway: { ...fb, primary: [say("x"), err(500)], runs: [{ role: "MANAGER", model: SONNET, single: { timeoutMs: 9000 } }, { role: "MANAGER", model: SONNET, single: { timeoutMs: 9000 } }] },
  };
  const norm = (o) => JSON.parse(JSON.stringify({ ...withoutPromptText(o), walls: null })
    .replace(/last answer just now \([^)]*\)/g, "last answer just now") // what it took: shown since 2026-12-30
    .replace(/,"get_performance_history"(?=\])/g, "") // offered with a "why did you" question since 2026-12-29
    .replace(/\d{4}-\d\d-\d\dT[\d:.]+(?:Z|[+-]\d\d:\d\d)?/g, "T").replace(/\d\d:\d\d WIB/g, "HH:MM").replace(/(wall_ms=)\d+/g, "$1N").replace(/after \d+\.\ds/g, "after Ns")
    .replace(/127\.0\.0\.1:\d+/g, "LOCAL").replace(/llmfb-[A-Za-z0-9]+/g, "DIR").replace(/\(\d+ms\)/g, "(Nms)").replace(/gateway\.example:\d+/g, "GW"));
  let gatewayRequests = 0;
  for (const [name, sc] of Object.entries(scenarios)) {
    const plainCfg = { ...sc, config: { ...(sc.config ?? {}), gatewayNoCache: false } };
    const [base, cur, off] = await Promise.all([drive(sc, dir), drive(sc), drive(plainCfg)]);
    assert.deepEqual(norm(off), norm(base), `${name}: gatewayNoCache=false is byte-identical`);
    for (const r of cur.requests) {
      assert.deepEqual(r.body.cache, r.to === "primary" ? { "no-cache": true } : undefined, name);
      if (r.to === "primary") gatewayRequests++;
      delete r.body.cache;
    }
    assert.deepEqual(norm(cur), norm(base), name);
  }
  assert.ok(gatewayRequests > 5);
});
