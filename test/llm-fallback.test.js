import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { withoutPromptText } from "./prompt-text.js";
import {
  createBreaker, createFallbackGateway, describeGatewayError, fallbackChainModels, fallbackTimeoutFrom,
  gatewayEnv, gatewayModel, isGatewayOutage, maskGatewayText, portableMessages, tcpConnectCheck, usableMessage,
  FALLBACK_BREAKER_COOLDOWN_MS, FALLBACK_BREAKER_FAILURES,
} from "../llm-fallback.js";

const WT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DRIVER = path.join(WT, "test/llm-fallback-driver.js");
const BASE_COMMIT = "1579b65";
const GW = "gw-general";
const LAST = "google/gemini-helium";
const tmpDirs = [];
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

function drive(scenario, root = WT) {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [DRIVER, root, JSON.stringify(scenario)], { maxBuffer: 1 << 26 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${err.message}\n${stderr}`)); else resolve(JSON.parse(stdout));
    });
  });
}
const say = (content, extra = {}) => ({ body: { choices: [{ message: { role: "assistant", content, ...extra } }], usage: { prompt_tokens: 100, completion_tokens: 7 } } });
const callTool = (extra = {}) => ({
  body: { choices: [{ message: { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "get_pool_memory", arguments: '{"pool_address":"x"}' } }], ...extra } }] },
});
const ON = { gateway: "on", config: { claudeCliFallbackModel: GW } };
const path_ = (o) => o.requests.map((r) => `${r.to}:${r.body.model}`);
const all = (o) => [...o.alerts, ...o.logs, o.statusLine, o.report].join("\n");
function noLeak(o) {
  assert.doesNotMatch(all(o), /gateway\.example|gw-secret-key|127\.0\.0\.1|Bearer/i);
}
/** Whatever happened, no model id ever reached the other endpoint. */
function rightModels(o) {
  for (const r of o.requests) {
    assert.equal(r.body.model, r.to === "primary" ? GW : LAST);
    assert.equal(r.auth, r.to === "primary" ? "Bearer gw-secret-key" : "Bearer last-key");
  }
}

// ── the real agentLoop against local fake endpoints ─────────────────────────

test("chain order: Claude fails → the gateway answers; its answers and usage lines are named", async () => {
  const o = await drive({ ...ON, primary: [callTool({ provider_extra: { a: 1 } }), say("done by gateway")], last: [say("never")], runs: [{}] });
  assert.deepEqual(path_(o), [`primary:${GW}`, `primary:${GW}`]);
  assert.deepEqual(o.results, ["done by gateway"]);
  rightModels(o);
  const history = o.requests[1].body.messages;
  assert.deepEqual(history.at(-2), { role: "assistant", content: null, tool_calls: callTool().body.choices[0].message.tool_calls }, "standard fields only");
  assert.equal(history.at(-1).tool_call_id, "c1");
  assert.equal(o.requests[0].body.tool_choice, "auto");
  const usage = o.logs.filter((l) => l.includes("[LLM_USAGE]"));
  assert.match(usage[1], /role=SCREENER step=1 provider=fallback-primary model=gw-general input=100 cache_read=- cache_write=- output=7 /);
  assert.match(o.statusLine, /Claude Opus 5\.5 ✓ → gw-general → gemini-helium · last answer/);
  noLeak(o);
});

test("every kind of gateway failure ends on the last resort with its own model", async () => {
  const kinds = {
    unauthorized: { status: 401, body: { error: { message: "Received API Key = sk-abcd1234, Key Hash = 0123456789abcdef0123456789abcdef at https://x.gateway.example/v1", code: "invalid_api_key" } } },
    unknown_model: { status: 404, body: { error: { message: "no such model" } } },
    server_error: { status: 502, body: { error: { message: "bad gateway" } } },
    no_choices: { body: { error: { code: 503, message: "down" } } },
    empty: say(""),
    bad_tool_call: { body: { choices: [{ message: { role: "assistant", content: null, tool_calls: [{ id: "a", function: {} }] } }] } },
  };
  await Promise.all(Object.entries(kinds).map(async ([kind, answer]) => {
    const o = await drive({ ...ON, primary: [answer], last: [say("from last")], runs: [{}] });
    assert.deepEqual(path_(o), [`primary:${GW}`, `last:${LAST}`], kind);
    assert.deepEqual(o.results, ["from last"], kind);
    assert.ok(o.logs.some((l) => /\[LLM_USAGE\].*provider=fallback-last model=google\/gemini-helium/.test(l)), kind);
    assert.ok(o.logs.some((l) => l.includes(`[LLM_FALLBACK] ${GW} failed after`)), kind);
    assert.deepEqual(o.alerts, [], `${kind}: one failure is no state change`);
    assert.doesNotMatch(all(o), /sk-abcd1234|0123456789abcdef0123/);
    rightModels(o);
    noLeak(o);
  }));
});

test("an unreachable gateway: last resort answers, two failures open the breaker, one alert, then it is skipped", async () => {
  const o = await drive({ ...ON, gateway: "dead", last: [say("ok")], runs: [{}, {}, {}, {}] });
  assert.deepEqual(o.results, ["ok", "ok", "ok", "ok"]);
  assert.deepEqual(path_(o), Array(4).fill(`last:${LAST}`));
  assert.equal(o.logs.filter((l) => l.includes(`[LLM_FALLBACK] ${GW} failed after`)).length, FALLBACK_BREAKER_FAILURES);
  const gwAlerts = o.alerts.filter((a) => /gateway/i.test(a));
  assert.equal(gwAlerts.length, 1);
  assert.match(gwAlerts[0], /^⚠️ <b>Fallback gateway unavailable<\/b> — using <code>gemini-helium<\/code> · connection error \[ECONNREFUSED\] · skipped until <code>\d\d:\d\d WIB<\/code>$/);
  assert.match(o.statusLine, /fallback Claude ✗ → <code>gw-general<\/code> ✗ → <code>gemini-helium<\/code> ✓ — Claude CLI failing/);
  assert.match(o.report, /Fallback gateway: <code>gw-general<\/code> — unavailable since .*ECONNREFUSED.*retried at/);
  assert.match(o.report, /Last resort: <code>google\/gemini-helium<\/code>/);
  noLeak(o);
});

test("the breaker re-probes with one step after the cooldown; an answer closes it and alerts once", async () => {
  const bad = { status: 500, body: { error: { message: "x" } } };
  const o = await drive({ ...ON, primary: [bad, bad, bad, say("gw"), say("gw")], last: [say("last")],
    runs: [{}, {}, {}, { shiftMs: FALLBACK_BREAKER_COOLDOWN_MS + 1000 }, {}, { shiftMs: FALLBACK_BREAKER_COOLDOWN_MS + 1000 }, {}] });
  assert.deepEqual(o.results, ["last", "last", "last", "last", "last", "gw", "gw"]);
  assert.equal(o.requests.filter((r) => r.to === "primary").length, 5, "2 failures, 1 failed probe, 1 good probe, 1 normal");
  const gwAlerts = o.alerts.filter((a) => /gateway/i.test(a));
  assert.equal(gwAlerts.length, 2, "the failed probe does not alert again");
  assert.match(gwAlerts[1], /^✅ <b>Fallback gateway back<\/b> — <code>gw-general<\/code> reachable again/);
  rightModels(o);
  noLeak(o);
});

test("a last-resort 502 body never switches to the gateway's model", async () => {
  const e502 = { body: { error: { code: 502, message: "x" } } };
  const o = await drive({ ...ON, primary: [{ status: 500, body: {} }], last: [e502, e502, say("late")], runs: [{}] });
  rightModels(o);
  assert.equal(o.requests.filter((r) => r.to === "primary").length, 1);
});

test("a gateway model that is really the last-resort model (config default) is never sent to the gateway", async () => {
  const o = await drive({ gateway: "on", config: {}, primary: [say("wrong")], last: [say("last")], runs: [{}] });
  assert.deepEqual(path_(o), [`last:${LAST}`]);
  assert.ok(o.logs.some((l) => /\[LLM_FALLBACK\] claudeCliFallbackModel is google\/gemini-helium, not a model of the fallback gateway/.test(l)));
  assert.match(o.report, /Fallback gateway: not used/);
});

test("Claude answering, and a role on a plain model id, never touch the gateway", async () => {
  const ok = await drive({ ...ON, cli: "ok", last: [say("x")], runs: [{}] });
  assert.deepEqual(ok.requests, []);
  assert.deepEqual(ok.results, ["from claude"]);
  assert.match(ok.statusLine, /^🤖 Claude Opus 5\.5 ✓ → gw-general → gemini-helium · last answer/);
  const plain = await drive({ ...ON, primary: [say("wrong")], last: [say("direct")], runs: [{ model: "some/plain-model" }] });
  assert.deepEqual(path_(plain), ["last:some/plain-model"]);
  assert.ok(plain.logs.some((l) => /provider=openai-compatible model=some\/plain-model/.test(l)));
});

test("without the env pair everything equals the base commit (except a refused fallback model, next test): requests, waits, results, alerts, status texts", async (t) => {
  let hasGit = true;
  const git = (args) => execFileSync("git", ["-C", WT, ...args], { maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "pipe"] });
  try { git(["rev-parse", "--git-dir"]); } catch { hasGit = false; }
  if (!hasGit) { t.skip("no git checkout"); return; }
  assert.doesNotThrow(() => git(["cat-file", "-e", `${BASE_COMMIT}^{commit}`]), `commit ${BASE_COMMIT} is missing`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "llmfb-base-"));
  tmpDirs.push(dir);
  execFileSync("tar", ["-x", "-C", dir], { input: git(["archive", "--format=tar", BASE_COMMIT]) });
  fs.symlinkSync(fs.realpathSync(path.join(WT, "node_modules")), path.join(dir, "node_modules"));

  const e = (code) => ({ body: { error: { code, message: `provider ${code}` } } });
  const h = (status, message = "x") => ({ status, body: { error: { message } } });
  const scenarios = {
    answers: { last: [callTool({ reasoning_details: [1] }), say("fin")], runs: [{}] },
    custom_model: { config: { claudeCliFallbackModel: "vendor/other" }, last: [e(502), e(502), say("switched")], runs: [{}] },
    http_errors: { last: [h(503), h(503), h(503), h(429), say("ok")], runs: [{}] },
    custom_errors: { config: { claudeCliFallbackModel: "vendor/other" }, last: [h(503), h(401)], runs: [{}, {}] },
    dead: { last: [h(500)], runs: [{}, {}] },
    bad_request: { last: [h(400)], runs: [{}, {}, {}] },
    negotiation: { last: [h(400, "tool_choice required is not supported"), h(400, "Invalid message role: system"), say("a"), callTool(), say("b")], runs: [{ goal: "deploy into the best pool", role: "GENERAL" }] },
    empty: { last: [say(""), say("second")], runs: [{}] },
    plain_role: { last: [e(529), e(529), say("x")], runs: [{ model: "some/plain" }] },
    claude_ok: { cli: "ok", last: [say("x")], runs: [{}] },
    half_pair: { gateway: "half", last: [say("x")], runs: [{}] },
  };
  // Times, ages and the local ports differ between any two runs.
  const norm = (o) => JSON.parse(JSON.stringify({ ...withoutPromptText(o), walls: null, logs: withoutPromptText(o).logs.filter((l) => !l.includes("[LLM_FALLBACK] only one of")) })
    .replace(/\d{4}-\d\d-\d\dT[\d:.]+(?:Z|[+-]\d\d:\d\d)?/g, "T").replace(/\d\d:\d\d WIB/g, "HH:MM")
    .replace(/last answer just now \([^)]*\)/g, "last answer just now") // what it took: shown since 2026-12-30
    .replace(/wall_ms=\d+/g, "wall_ms=N").replace(/127\.0\.0\.1:\d+/g, "LOCAL").replace(/llmfb-[A-Za-z0-9]+/g, "DIR").replace(/\(\d+ms\)/g, "(Nms)")
    .replaceAll("gemini-3" + ".7-flash", "gemini-helium")); // the base commit's last resort, replaced on 2026-12-30
  for (const [name, sc] of Object.entries(scenarios)) {
    const [base, cur] = await Promise.all([drive(sc, dir), drive(sc)]);
    assert.deepEqual(norm(cur), norm(base), name);
    assert.ok(name === "claude_ok" ? base.requests.length === 0 : base.requests.length > 0, name);
  }
});

test("the one intended difference without the pair: a refused fallback model falls to the built-in one", async () => {
  const cfg = { config: { claudeCliFallbackModel: "gone/model" } };
  const refuse = (status, message) => ({ status, body: { error: { message } } });
  for (const [gw, r] of [["off", refuse(404, "nope")], ["half", refuse(400, "gone/model is not a valid model ID")]]) {
    const o = await drive({ ...cfg, gateway: gw, last: [r, say("a"), r, say("b")], runs: [{}, {}] });
    assert.deepEqual(path_(o), ["last:gone/model", `last:${LAST}`, "last:gone/model", `last:${LAST}`]);
    assert.deepEqual(o.results, ["a", "b"]);
    assert.deepEqual(o.waits, []);
    assert.equal(o.logs.filter((l) => l.includes("was refused")).length, 1, "logged once");
  }
  const valid = await drive({ ...cfg, last: [say("fine")], runs: [{}] });
  assert.deepEqual(path_(valid), ["last:gone/model"]);
  const both = await drive({ ...cfg, last: [refuse(404, "no model")], runs: [{}] });
  assert.deepEqual(path_(both), ["last:gone/model", `last:${LAST}`], "no loop when the built-in one is refused too");
  assert.match(both.results[0], /^THROWN 404/);
  const plain = await drive({ last: [refuse(404, "no model")], runs: [{ model: "some/plain" }] });
  assert.deepEqual(path_(plain), ["last:some/plain"], "a role's own model is not replaced");
});

test("a request the gateway refuses is not an outage: breaker stays closed, no alert", async () => {
  const bad = { status: 400, body: { error: { message: "context too long" } } };
  const o = await drive({ ...ON, primary: [bad], last: [say("last")], runs: [{}, {}, {}] });
  assert.equal(o.requests.filter((r) => r.to === "primary").length, 3, "tried on every step");
  assert.deepEqual(o.results, ["last", "last", "last"]);
  assert.equal(o.alerts.filter((a) => /gateway/i.test(a)).length, 0);
  assert.equal(o.logs.filter((l) => /\[LLM_FALLBACK\].*HTTP 400.*request refused, not an outage/.test(l)).length, 3);
  assert.match(o.report, /last attempt failed: HTTP 400/);
  noLeak(o);
});

test("alerts: one unavailable / back pair per hour, suppressed flaps are counted, a long hidden outage is announced", async () => {
  const S = await import("../llm-status.js");
  const sent = [];
  const realNow = Date.now;
  let t = realNow();
  Date.now = () => t;
  S.setLlmStatusNotifier((h) => { sent.push(h); });
  S.resetLlmStatus();
  const down = (probe = false) => S.recordGatewayDown({ model: GW, lastResortModel: LAST, reason: "timeout", retryAt: t + 600_000, probe });
  const back = () => S.recordGatewayBack({ model: GW, since: t });
  const min = (n) => { t += n * 60_000; };
  try {
    down(); back();
    for (let i = 0; i < 2; i++) { min(12); down(); back(); }
    assert.equal(sent.length, 2, "one pair");
    min(12); down(); // hidden: 36 min after the first
    min(12); down(true);
    assert.equal(sent.length, 2);
    min(13); down(true); // 61 min: the hidden outage is still on
    assert.equal(sent.length, 3);
    assert.match(sent[2], /unavailable.*\(2 more flaps suppressed\)$/);
    min(10); down(true);
    assert.equal(sent.length, 3, "announced once");
    back();
    assert.equal(sent.length, 4);
    // /llm and the breaker's times
    const chain = { primary: GW, lastResort: LAST, open: true, since: t, retryAt: t + 60_000, reason: "timeout" };
    S.setFallbackChainSource(() => chain);
    assert.match(S.formatLlmStatusReport({}), /probed on the next Claude failure/, "Claude healthy");
    S.recordClaudeFailure({ role: "MANAGER", model: "claude-cli/sonnet", error: new Error("limit"), fallbackModel: LAST, cooldown: { until: t + 9e6, reason: "rate_limit" } });
    assert.match(S.formatLlmStatusReport({}), /\(timeout\), retried at <code>/);
    min(2);
    assert.match(S.formatLlmStatusReport({}), /probed on the next Claude failure/, "never a time in the past");
  } finally {
    Date.now = realNow;
    S.setFallbackChainSource(null);
    S.setLlmStatusNotifier(null);
    S.resetLlmStatus();
  }
});

// ── the leaf module ─────────────────────────────────────────────────────────

const REQ = { model: GW, messages: [{ role: "user", content: "hi" }], tools: [], temperature: 0, maxTokens: 10, toolChoice: "auto" };
const gateway = (create, opts = {}) => createFallbackGateway({
  baseUrl: "https://ai.internal.example/v1", apiKey: "k-secret", connectCheck: async () => {},
  client: { chat: { completions: { create } } }, ...opts,
});

test("one deadline covers the whole attempt, also a stalled body, and aborts the request", async () => {
  let signal;
  const g = gateway((_p, o) => { signal = o.signal; return new Promise(() => {}); }, { timeoutMs: 40 });
  const t0 = Date.now();
  const r = await g.attempt(REQ);
  assert.deepEqual(r, { ok: false, reason: "timeout (0.04 s)", outage: true, detail: "" });
  assert.ok(Date.now() - t0 < 2000);
  assert.equal(signal.aborted, true);
});

test("a host that does not accept the connection fails before any request is made", async () => {
  let calls = 0;
  const g = gateway(async () => { calls += 1; }, { connectCheck: async () => { throw Object.assign(new Error("connect ETIMEDOUT 10.1.2.3:443"), { code: "ETIMEDOUT" }); } });
  const r = await g.attempt(REQ);
  assert.equal(r.reason, "connection error [ETIMEDOUT]");
  assert.doesNotMatch(r.detail, /10\.1\.2\.3/);
  assert.equal(calls, 0);
  // the real check: open port passes, closed port rejects
  const srv = net.createServer(() => {}).listen(0, "127.0.0.1");
  await new Promise((res) => srv.once("listening", res));
  const url = `http://127.0.0.1:${srv.address().port}/v1`;
  await tcpConnectCheck(url, 2000);
  await new Promise((res) => srv.close(res));
  await assert.rejects(tcpConnectCheck(url, 2000), { code: "ECONNREFUSED" });
});

test("a refused tool_choice is renegotiated on the gateway and remembered", async () => {
  const seen = [];
  const g = gateway(async (p) => {
    seen.push(p.tool_choice);
    if (p.tool_choice === "required") throw Object.assign(new Error("unsupported value"), { status: 400 });
    return say("ok").body;
  });
  for (let i = 0; i < 2; i++) assert.equal((await g.attempt({ ...REQ, toolChoice: "required" })).ok, true);
  assert.deepEqual(seen, ["required", "auto", "auto"]);
  const g2 = gateway(async (p) => {
    if (p.tool_choice) throw Object.assign(new Error("Thinking mode does not support this tool_choice"), { status: 400 });
    return say("ok").body;
  });
  assert.equal((await g2.attempt({ ...REQ, toolChoice: "required" })).ok, true);
  const g3 = gateway(async () => { throw Object.assign(new Error("context too long"), { status: 400 }); });
  assert.equal((await g3.attempt(REQ)).reason, "HTTP 400");
});

test("breaker: opens at N in a row, one probe at a time, late failures of older steps are ignored", () => {
  let now = 0;
  const events = [];
  const b = createBreaker({ now: () => now, wall: () => now, onDown: (e) => events.push(e.probe ? "probe" : "down"), onBack: () => events.push("back") });
  b.failure(b.acquire(), "x");
  b.success(b.acquire());
  const late = b.acquire();
  b.failure(b.acquire(), "x");
  assert.equal(b.state().open, false, "a success in between resets the count");
  b.failure(b.acquire(), "x");
  assert.equal(b.state().open, true);
  assert.equal(b.acquire(), null);
  now = 5;
  b.failure(late, "y");
  assert.equal(b.state().retryAt, FALLBACK_BREAKER_COOLDOWN_MS, "a late failure does not extend the wait");
  now = FALLBACK_BREAKER_COOLDOWN_MS;
  const probe = b.acquire();
  assert.ok(probe);
  assert.equal(b.acquire(), null, "only one step probes");
  b.failure(probe, "z");
  assert.equal(b.acquire(), null);
  now *= 2;
  b.success(b.acquire());
  assert.equal(b.state().open, false);
  assert.deepEqual(events, ["down", "probe", "back"]);
  const throwing = createBreaker({ failures: 1, onDown: () => { throw new Error("alert"); } });
  assert.doesNotThrow(() => throwing.failure(throwing.acquire(), "x"));
});

test("an abandoned probe expires as failed; times come from the monotonic clock", () => {
  let now = 0;
  let wall = 1_000_000;
  const b = createBreaker({ failures: 1, cooldownMs: 100, probeMaxMs: 50, now: () => now, wall: () => wall });
  b.failure(b.acquire(), "x");
  assert.equal(b.state().retryAt, 1_000_100);
  wall -= 500_000; // a wall-clock step changes nothing
  assert.equal(b.available(), false);
  now = 100;
  assert.equal(b.available(), true);
  const lost = b.acquire();
  now = 150;
  assert.equal(b.acquire(), null);
  now = 151;
  assert.equal(b.acquire(), null, "expired: failed, a new wait starts");
  assert.equal(b.state().reason, "probe never finished");
  now = 251;
  assert.ok(b.acquire());
  b.failure(lost, "late");
  assert.equal(b.state().reason, "probe never finished", "the lost probe's late failure is ignored");
});

test("which failures count as an outage", async () => {
  for (const status of [401, 403, 408, 429, 500, 502, 503, 529]) assert.equal(isGatewayOutage({ status }), true, String(status));
  for (const status of [400, 404, 413, 422]) assert.equal(isGatewayOutage({ status }), false, String(status));
  assert.equal(isGatewayOutage({ cause: { code: "ECONNRESET" } }), true);
  const verdict = async (body) => { const g = gateway(async () => body); const r = await g.attempt(REQ); return [r.outage, g.state().consecutive]; };
  assert.deepEqual(await verdict({ error: { code: 503 } }), [true, 1]);
  assert.deepEqual(await verdict(say("").body), [false, 0]);
  // a throw before the request (here: unusable messages) still settles the ticket
  const g = gateway(async () => say("x").body);
  assert.equal((await g.attempt({ ...REQ, messages: null })).ok, false);
  assert.equal(g.state().consecutive, 1);
});

test("error text: no URL, host, address or key", () => {
  const env = { baseUrl: "https://llm.corp.example/v1", apiKey: "gw-key-1" };
  const s = maskGatewayText("POST https://llm.corp.example/v1/chat failed: getaddrinfo ENOTFOUND llm.corp.example, sso.corp.example:8443, 10.0.0.7:443, Authorization: Bearer abc.def key gw-key-1 sk-zz99 hash 0123456789abcdef0123456789abcdef", env);
  assert.doesNotMatch(s, /corp\.example|10\.0\.0\.7|abc\.def|gw-key-1|sk-zz99|0123456789abcdef/);
  assert.match(s, /ENOTFOUND <host>/);
  assert.equal(describeGatewayError({ status: 401, code: "sk-secret", type: "auth_error" }), "HTTP 401 (auth_error)");
  assert.equal(describeGatewayError({ cause: { errors: [{ code: "ETIMEDOUT" }] } }), "connection error [ETIMEDOUT]");
  assert.equal(describeGatewayError(new Error("https://llm.corp.example boom")), "request failed");
});

test("env pair, model rule, timeout clamp, message helpers", () => {
  assert.equal(gatewayEnv({ LLM_FALLBACK_BASE_URL: "https://x" }), null);
  assert.equal(gatewayEnv({ LLM_FALLBACK_BASE_URL: " ", LLM_FALLBACK_API_KEY: "k" }), null);
  assert.deepEqual(gatewayEnv({ LLM_FALLBACK_BASE_URL: " https://x ", LLM_FALLBACK_API_KEY: "k" }), { baseUrl: "https://x", apiKey: "k" });
  for (const m of [null, "", LAST, "claude-cli/sonnet"]) assert.equal(gatewayModel(m, LAST), null);
  assert.equal(gatewayModel(GW, LAST), GW);
  const env = { LLM_FALLBACK_BASE_URL: "https://x", LLM_FALLBACK_API_KEY: "k" };
  assert.equal(fallbackChainModels({ configuredModel: GW, lastResortModel: LAST, env: {} }), null);
  assert.deepEqual(fallbackChainModels({ configuredModel: GW, lastResortModel: LAST, env }), { primary: GW, lastResort: LAST });
  for (const [v, want] of [[undefined, 45000], [null, 45000], ["", 45000], ["x", 45000], [-1, 45000], [true, 45000], [1, 10000], ["20000", 20000], [9e9, 300000]]) {
    assert.equal(fallbackTimeoutFrom(v), want, String(v));
  }
  assert.throws(() => usableMessage({ choices: [] }), /no choices/);
  assert.throws(() => usableMessage({ choices: [{ message: { reasoning_content: "r" } }] }), /empty answer/);
  assert.match(usableMessage({ choices: [{ message: { tool_calls: [{ function: { name: "f" } }] } }] }).tool_calls[0].id, /^call_fallback_/);
  assert.deepEqual(portableMessages([{ role: "assistant", content: "a", reasoning_details: [1], refusal: null }]), [{ role: "assistant", content: "a" }]);
});

test("surfaces: fallbackTimeoutMs is operator-only; the settings page prints the chain; agy gets no gateway env", async () => {
  const read = (f) => fs.readFileSync(path.join(WT, f), "utf8");
  assert.doesNotMatch(read("tools/executor.js"), /fallbackTimeoutMs/);
  assert.doesNotMatch(read("tools/definitions.js"), /fallbackTimeoutMs/);
  assert.match(read("tools/executor.js"), /claudeCliFallbackModel: \["llm", "claudeCliFallbackModel"\]/);
  assert.match(read("index.js"), /delete cleanEnv\.LLM_FALLBACK_API_KEY;/);
  assert.match(read("config.js"), /fallbackTimeoutMs:\s+fallbackTimeoutFrom\(u\.fallbackTimeoutMs\)/);
  const { renderSettingsMenu } = await import("../settings-menu.js");
  const { config } = await import("../config.js");
  const saved = { model: config.llm.claudeCliFallbackModel, url: process.env.LLM_FALLBACK_BASE_URL, key: process.env.LLM_FALLBACK_API_KEY };
  try {
    delete process.env.LLM_FALLBACK_BASE_URL; delete process.env.LLM_FALLBACK_API_KEY;
    config.llm.claudeCliFallbackModel = LAST;
    assert.match(renderSettingsMenu("llm").text, /rate-limited: <code>google\/gemini-helium<\/code> \(not changed here\)/);
    process.env.LLM_FALLBACK_BASE_URL = "https://ai.internal.example/v1"; process.env.LLM_FALLBACK_API_KEY = "k";
    assert.match(renderSettingsMenu("llm").text, /<code>google\/gemini-helium<\/code> — the fallback gateway has no model/);
    config.llm.claudeCliFallbackModel = GW;
    const text = renderSettingsMenu("llm").text;
    assert.match(text, /<code>gw-general<\/code>, then <code>google\/gemini-helium<\/code> \(not changed here\)/);
    assert.doesNotMatch(text, /internal\.example/);
  } finally {
    config.llm.claudeCliFallbackModel = saved.model;
    for (const [k, v] of [["LLM_FALLBACK_BASE_URL", saved.url], ["LLM_FALLBACK_API_KEY", saved.key]]) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
});
