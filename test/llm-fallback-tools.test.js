// What a FALLBACK model's answer may do (plan 19, phase 0a, 2026-12-25): the real agentLoop
// against fake endpoints that behave like a reasoning model — reasoning in its own field, output
// tokens spent on it, several native tool calls in one answer.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { withoutPromptText } from "./prompt-text.js";
import { screeningOutcomeBookkeeping } from "../screening-poller.js";
import * as CLI from "../llm-cli.js";

// deploy_position needs a pool_address shaped like an address (tool-args.js isAddressShaped)
const POOL_A = "7YttLkHDoNj9wyDur5pM1ejNaAvT9X4eqaYcHQqtj2G5";
const POOL_B = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
const WT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DRIVER = path.join(WT, "test/llm-fallback-driver.js");
const BASE_COMMIT = "da57ebf"; // the commit before the phase 0a fixes
const GW = "gw-general";
const tmpDirs = [];
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

function drive(scenario, root = WT) {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [DRIVER, root, JSON.stringify(scenario)], { maxBuffer: 1 << 26 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${err.message}\n${stderr}`)); else resolve(JSON.parse(stdout));
    });
  });
}
const ON = { gateway: "on", config: { claudeCliFallbackModel: GW } };
const SCREEN = { goal: "SCREENING CYCLE: deploy the best candidate or report NO DEPLOY", maxOutputTokens: 2048 };
const answer = (message, finish_reason = "stop") => ({ body: { choices: [{ finish_reason, message: { role: "assistant", content: null, ...message } }], usage: { prompt_tokens: 100, completion_tokens: 7 } } });
const say = (content, finish) => answer({ content }, finish);
const call = (name, args = {}, id = `${name}_${JSON.stringify(args)}`) => ({ id, type: "function", function: { name, arguments: typeof args === "string" ? args : JSON.stringify(args) } });
const calls = (...tool_calls) => answer({ tool_calls }, "tool_calls");
const starts = (o) => o.tools.filter((e) => e.at === "start").map((e) => e.name);
const primary = (o) => o.requests.filter((r) => r.to === "primary");
const THOUGHT = "Let me think: I could deploy into pool A because";

// ── D2: transaction tools of one answer ─────────────────────────────────────

const DEPLOY_OK = { deploy_position: { ms: 60, result: { success: true, position: "P1" } } };

for (const [name, sc] of Object.entries({
  "the gateway": (answers) => ({ ...ON, primary: answers, last: [say("never")], runs: [{ ...SCREEN, tools: DEPLOY_OK }] }),
  "the last resort": (answers) => ({ last: answers, runs: [{ ...SCREEN, tools: DEPLOY_OK }] }),
  "a role on a plain model id": (answers) => ({ last: answers, runs: [{ ...SCREEN, model: "some/plain", tools: DEPLOY_OK }] }),
})) {
  test(`two deploys in one answer: only the first runs (${name})`, async () => {
    const o = await drive(sc([calls(call("deploy_position", { pool_address: POOL_A }), call("deploy_position", { pool_address: POOL_B })), say("done")]));
    assert.deepEqual(starts(o), ["deploy_position"]);
    assert.deepEqual(o.results, ["done"]);
    const results = o.requests.at(-1).body.messages.filter((m) => m.role === "tool");
    assert.equal(results.length, 2, "every call gets a result, in order");
    assert.equal(results[0].tool_call_id, call("deploy_position", { pool_address: POOL_A }).id);
    assert.equal(JSON.parse(results[0].content).success, true);
    assert.equal(JSON.parse(results[1].content).blocked, true);
    assert.match(JSON.parse(results[1].content).reason, /already attempted/);
    // The screening cycle reads the outcome from the last deploy_position callback: a refusal
    // after a successful deploy must not turn it into a failure.
    assert.deepEqual(o.callbacks.map((c) => [c.at, c.name, c.success]), [["start", "deploy_position", undefined], ["finish", "deploy_position", true]]);
  });
}

test("a first deploy that is blocked still uses the cycle's one attempt", async () => {
  const o = await drive({ ...ON, primary: [calls(call("deploy_position", { pool_address: POOL_A }), call("deploy_position", { pool_address: POOL_B })), say("x")], last: [say("never")],
    runs: [{ ...SCREEN, tools: { deploy_position: { result: { blocked: true, reason: "Max positions" } } } }] });
  assert.deepEqual(starts(o), ["deploy_position"]);
});

test("transaction tools of one answer run one at a time in order; read-only tools stay parallel", async () => {
  const slow = { ms: 40, result: { success: false, error: "x" } };
  const o = await drive({ ...ON, last: [say("never")], primary: [calls(
    call("claim_fees", { position_address: "1" }), call("get_wallet_balance"), call("claim_fees", { position_address: "2" }),
    call("get_my_positions"), call("close_position", { position_address: "1" }), call("swap_token", { input_mint: "m" }), call("rebalance_position", { position_address: "3" })), say("ok")],
  runs: [{ role: "GENERAL", tools: { claim_fees: slow, close_position: slow, swap_token: slow, rebalance_position: slow, get_wallet_balance: { ms: 100 }, get_my_positions: { ms: 100 } } }] });
  const tx = o.tools.filter((e) => !e.name.startsWith("get_"));
  assert.deepEqual(tx.map((e) => `${e.at}:${e.name}`), ["claim_fees", "claim_fees", "close_position", "swap_token", "rebalance_position"].flatMap((n) => [`start:${n}`, `end:${n}`]));
  assert.deepEqual(starts(o).slice(0, 3).sort(), ["claim_fees", "get_my_positions", "get_wallet_balance"], "reads do not wait for the transactions");
  assert.deepEqual(o.requests.at(-1).body.messages.filter((m) => m.role === "tool").map((m) => m.tool_call_id.split("_{")[0]),
    ["claim_fees", "get_wallet_balance", "claim_fees", "get_my_positions", "close_position", "swap_token", "rebalance_position"], "results in the order of the calls");
});

test("close / swap in one answer follow the rule across steps: a second one only after a failed first", async () => {
  const two = calls(call("close_position", { position_address: "1" }), call("close_position", { position_address: "2" }));
  const run = async (result) => starts(await drive({ ...ON, last: [say("never")], primary: [two, say("ok")], runs: [{ role: "MANAGER", tools: { close_position: { result } } }] }));
  assert.equal((await run({ success: true })).length, 1);
  assert.equal((await run({ success: false, error: "x" })).length, 2);
});

// ── D1 / D4: output spent on reasoning ──────────────────────────────────────

test("a gateway step gets room for reasoning; Claude's and a plain role's own cap are untouched", async () => {
  const o = await drive({ ...ON, primary: [{ status: 400, body: { error: { message: "x" } } }], last: [say("NO DEPLOY: a")], runs: [SCREEN, { ...SCREEN, maxOutputTokens: 16384 }, { ...SCREEN, model: "some/plain" }] });
  assert.deepEqual(o.requests.map((r) => [r.to, r.body.max_tokens]), [["primary", 10240], ["last", 10240], ["primary", 16384], ["last", 16384], ["last", 2048]]);
});

for (const [name, spent] of Object.entries({
  "reasoning field only": answer({ content: "", reasoning_content: THOUGHT }, "length"),
  "null content, `reasoning` field": answer({ reasoning: THOUGHT }, "length"),
  "blank content": say("  \n", "length"),
  "a tool call cut off by the cap": answer({ tool_calls: [call("deploy_position", '{"pool_address":"A","amount_y":0')] }, "length"),
})) {
  test(`an answer without a usable part goes to the next provider and is no outage (${name})`, async () => {
    const o = await drive({ ...ON, primary: [spent], last: [say("NO DEPLOY: from last")], runs: [{ ...SCREEN, tools: {} }, { ...SCREEN, tools: {} }, { ...SCREEN, tools: {} }] });
    assert.deepEqual(o.results, Array(3).fill("NO DEPLOY: from last"));
    assert.equal(primary(o).length, 3, "the breaker stays closed: tried on every step");
    assert.deepEqual(o.tools, []);
    assert.equal(o.alerts.filter((a) => /gateway/i.test(a)).length, 0);
    const lines = o.logs.filter((l) => l.includes(`[LLM_FALLBACK] ${GW} failed after`));
    assert.equal(lines.length, 3, "one line per step");
    assert.match(lines[0], /output token cap/);
    assert.doesNotMatch(JSON.stringify([o.logs, o.results, o.alerts]), /Let me think/);
  });
}

test("the last resort returning only reasoning: never the answer, bounded, and not a judgment", async () => {
  const o = await drive({ last: [answer({ content: "", reasoning_content: THOUGHT }, "length")], runs: [{ ...SCREEN, maxSteps: 20 }] });
  assert.equal(o.requests.length, 3);
  assert.equal(o.finals[0].noToolFallback, true);
  assert.doesNotMatch(JSON.stringify([o.logs, o.results, o.requests[2].body.messages]), /Let me think/);
  // after a tool ran it is reported as a missing report, not as "no tool call"
  const p = await drive({ last: [calls(call("deploy_position", { pool_address: POOL_A })), answer({ reasoning_content: THOUGHT }, "length")], runs: [{ ...SCREEN, maxSteps: 20, tools: DEPLOY_OK }] });
  assert.equal(p.requests.length, 4);
  assert.equal(p.finals[0].noToolFallback, undefined);
  assert.match(p.results[0], /no final answer/i);
});

test("a cut-off tool call from the last resort is not executed", async () => {
  const cut = answer({ tool_calls: [call("deploy_position", '{"pool_address":"A","amount_y":0')] }, "length");
  const o = await drive({ last: [cut, say("NO DEPLOY: a")], runs: [{ ...SCREEN, tools: DEPLOY_OK }] });
  assert.deepEqual(o.tools, []);
  assert.deepEqual(o.results, ["NO DEPLOY: a"]);
});

// The reviewer's case: cut at `"conviction":`, a repair makes it null, i.e. a full-size deploy.
const CUT_CONVICTION = '{"pool_address":"A","amount_y":0.4,"conviction":';
for (const [name, args] of Object.entries({ "cut arguments": CUT_CONVICTION, "single quotes": "{'pool_address':'A'}", "empty arguments": "", "not an object": "null" })) {
  test(`a transaction tool never runs on repaired arguments, whatever finish_reason says (${name})`, async () => {
    const bad = calls(call("get_pool_memory", { pool_address: "A" }), call("deploy_position", args, "d1"));
    const gw = await drive({ ...ON, primary: [bad], last: [say("NO DEPLOY: a")], runs: [{ ...SCREEN, tools: DEPLOY_OK }] });
    assert.deepEqual(gw.tools, [], "the whole answer is dropped");
    assert.deepEqual(gw.results, ["NO DEPLOY: a"]);
    assert.ok(gw.logs.some((l) => /\[LLM_FALLBACK\] gw-general failed after .*invalid arguments for deploy_position.*not an outage/.test(l)));
    const last = await drive({ last: [bad, say("NO DEPLOY: b")], runs: [{ ...SCREEN, tools: DEPLOY_OK }] });
    assert.deepEqual(last.tools, []);
    assert.deepEqual(last.results, ["NO DEPLOY: b"]);
    const plain = await drive({ last: [bad, say("NO DEPLOY: c")], runs: [{ ...SCREEN, model: "some/plain", tools: DEPLOY_OK }] });
    assert.deepEqual(plain.tools, []);
  });
}

// A provider can close the object at the cut: valid JSON with the last fields missing.
const READS = ["get_top_candidates", "get_pool_detail", "get_active_bin", "get_position_pnl", "simulate_pool", "predict_range_survival", "simulate_pnl_curve", "get_my_positions", "get_wallet_positions", "get_wallet_balance",
  "get_recent_decisions", "list_smart_wallets", "check_smart_wallets_on_pool", "get_token_info", "get_token_holders", "get_token_narrative", "search_pools", "get_top_lpers", "study_top_lpers", "list_strategies", "get_strategy",
  "list_lessons", "get_performance_history", "get_pool_memory", "list_blacklist", "list_blocked_deployers"];
test("an answer cut off by the output cap changes nothing, whichever tool it names and whoever answered; reads run", async () => {
  const { STATE_TOOLS, TX_TOOLS } = await import("../tools/executor.js");
  const { tools } = await import("../tools/definitions.js");
  assert.deepEqual([...TX_TOOLS, ...STATE_TOOLS, ...READS].sort(), tools.map((x) => x.function.name).sort(), "every tool is in exactly one list");
  const run = (name, args, finish, over) => drive({ ...over(answer({ tool_calls: [call(name, args)] }, finish)), runs: [{ role: "GENERAL", goal: "please do it", ...(over.model ? { model: over.model } : {}), tools: { [name]: { result: { success: true } } } }] });
  const gateway = (a) => ({ ...ON, primary: [a, say("done")], last: [say("done")] });
  const last = (a) => ({ last: [a, say("done")] });
  const plain = Object.assign((a) => ({ last: [a, say("done")] }), { model: "some/plain" });
  for (const name of [...TX_TOOLS, ...STATE_TOOLS]) {
    const outs = await Promise.all([gateway, last, plain].map((over) => run(name, { a: 1 }, "length", over)));
    for (const o of outs) { assert.deepEqual(o.tools, [], name); assert.ok(o.logs.some((l) => l.includes(`${name} in an answer cut off by the output token cap`)), name); }
  }
  assert.deepEqual(starts(await run("update_config", { changes: { a: 1 } }, "tool_calls", gateway)), ["update_config"], "a whole answer runs");
  for (const over of [gateway, last]) assert.deepEqual(starts(await run("get_pool_memory", { pool_address: "A" }, "length", over)), ["get_pool_memory"]);
  const mixed = answer({ tool_calls: [call("get_pool_memory", { pool_address: "A" }), call("update_config", { changes: {} })] }, "length");
  assert.deepEqual((await drive({ ...ON, primary: [mixed], last: [say("done")], runs: [{ role: "GENERAL", goal: "please do it", tools: {} }] })).tools, [], "beside a read: the whole answer is dropped");
});

test("read-only tools keep the argument repair", async () => {
  const o = await drive({ ...ON, primary: [calls(call("get_pool_memory", "{'pool_address':'A'}", "r1")), say("NO DEPLOY: a")], last: [say("never")], runs: [{ ...SCREEN, tools: {} }] });
  assert.deepEqual(starts(o), ["get_pool_memory"]);
  assert.deepEqual(o.callbacks[0].args, { pool_address: "A" });
});

test("Claude's tool arguments are always valid JSON: its wrapper builds them, a cut reply is no tool call", () => {
  const msg = (raw) => CLI.actionToMessage(CLI.parseClaudeAction(raw), 1);
  for (const args of ['{"pool_address":"A"}', "null", '"x"', "[1]"]) {
    const m = msg(`{"action":"tool","name":"deploy_position","arguments":${args}}`);
    assert.equal(typeof JSON.parse(m.tool_calls[0].function.arguments), "object");
  }
  assert.equal(msg(`{"action":"tool","name":"deploy_position","arguments":${CUT_CONVICTION}`).tool_calls, undefined);
});

test("empty answers after read-only lookups are a model failure, not a verdict", async () => {
  const o = await drive({ last: [calls(call("get_token_info", { query: "x" })), say("")], runs: [{ ...SCREEN, maxSteps: 20, tools: {} }] });
  assert.deepEqual(starts(o), ["get_token_info"]);
  assert.equal(o.requests.length, 4);
  assert.equal(o.finals[0].noToolFallback, true);
});

test("the count of empty answers starts again after a tool call", async () => {
  const read = calls(call("get_token_info", { query: "x" }));
  const o = await drive({ last: [say(""), say(""), read, say(""), say(""), say("NO DEPLOY: done")], runs: [{ ...SCREEN, maxSteps: 20, tools: {} }] });
  assert.equal(o.requests.length, 6);
  assert.deepEqual(o.results, ["NO DEPLOY: done"]);
});

// ── D3 / D5: declining ──────────────────────────────────────────────────────

test("the autonomous roles are never forced into a tool call; an operator's GENERAL request still is", async () => {
  const choice = async (role, goal) => (await drive({ ...ON, primary: [say("NO DEPLOY: x")], last: [say("x")], runs: [{ role, goal, maxSteps: 1 }] })).requests[0].body.tool_choice;
  assert.equal(await choice("SCREENER", SCREEN.goal), "auto");
  assert.equal(await choice("MANAGER", "close_position or HOLD, close only if the pool is dying"), "auto");
  assert.equal(await choice("GENERAL", "close position 1"), "required");
});

const NO_DEPLOY = "⛔ NO DEPLOY\nCycle finished with no valid entry.\nWHY SKIPPED\nThin flow.";
for (const [name, sc] of Object.entries({
  gateway: { ...ON, primary: [say(NO_DEPLOY)], last: [say("never")] },
  "last resort": { last: [say(NO_DEPLOY)] },
  "Claude": { cli: [JSON.stringify({ action: "respond", content: NO_DEPLOY })], last: [say("never")] },
})) {
  test(`a textual NO DEPLOY is final and recorded as a judgment (${name})`, async () => {
    const o = await drive({ ...sc, runs: [{ ...SCREEN, tools: {} }] });
    assert.ok(o.requests.length <= 1);
    assert.deepEqual(o.finals, [{ content: NO_DEPLOY, userMessage: SCREEN.goal }], "the same result object as from Claude");
    const { content, noToolFallback } = o.finals[0];
    const book = screeningOutcomeBookkeeping({ deploySucceeded: false, deployAttempted: false, noToolFallback, candidateFp: "A", verdictCacheEnabled: true, passing: [{ pool: { pool: "A", mcap: 1 } }], content, now: () => 5 });
    assert.deepEqual(book.declined, { fp: "A", at: 5 });
    assert.equal(book.verdictEntries.length, 1);
    assert.equal(book.decision.summary, "LLM chose no deploy");
  });
}

test("which texts are a NO DEPLOY decision", () => {
  const yes = [
    "NO DEPLOY", "⛔ NO DEPLOY", "⛔NO DEPLOY", "**NO DEPLOY**", "⛔ **NO DEPLOY**", "**NO DEPLOY**: The only candidate, ETCHY-SOL, is skipped.",
    "NO DEPLOY — weak.", "NO DEPLOY: thin flow", "no deploy", "NO DEPLOY this cycle: both pools are fading.", NO_DEPLOY,
    "**⛔ NO DEPLOY**", "\n  ⛔ NO DEPLOY\nx", "⛔\uFE0F NO DEPLOY",
    // legitimate reasons that mention deploying
    "NO DEPLOY: A-SOL is fading, deploying now would catch a falling knife.",
    "NO DEPLOY: nothing is worth deploying now.", "NO DEPLOY: I will not deploy into a dump.",
    "NO DEPLOY: thin. I will deploy when flow accelerates.", "NO DEPLOY: if volume returns, I'll deploy next cycle.",
    "NO DEPLOY: A-SOL was deployed and closed an hour ago.",
  ];
  const no = [
    "No deployment restrictions apply. I will deploy A.", "No deployment restrictions apply… I will deploy", "NO DEPLOY restriction found, deploying A now", "NO DEPLOY restrictions found.",
    "NO DEPLOY blockers: none. I'll deploy A-SOL.", "NO DEPLOY for B. I am deploying A-SOL.", "NO DEPLOY: B is weak.\nCalling deploy_position for A.",
    "⛔ NO DEPLOY\n🚀 DEPLOYED\nA-SOL", "After review: NO DEPLOY", "I would say no deploy", "", null,
  ];
  for (const t of yes) assert.equal(CLI.isNoDeployAnswer(t), true, t);
  for (const t of no) assert.equal(CLI.isNoDeployAnswer(t), false, String(t));
});

test("an answer that opens with NO DEPLOY but announces a deploy is not taken as a decline", async () => {
  const o = await drive({ ...ON, primary: [say("NO DEPLOY restriction found, deploying A now"), calls(call("deploy_position", { pool_address: POOL_A })), say("done")], last: [say("never")], runs: [{ ...SCREEN, maxSteps: 6, tools: DEPLOY_OK }] });
  assert.deepEqual(starts(o), ["deploy_position"]);
});

test("other text without a tool call is still refused, and NO DEPLOY only counts for the SCREENER", async () => {
  const o = await drive({ ...ON, primary: [say("🚀 DEPLOYED\nA-SOL")], last: [say("never")], runs: [{ ...SCREEN, maxSteps: 6 }] });
  assert.equal(o.requests.length, 3);
  assert.equal(o.finals[0].noToolFallback, true);
  const g = await drive({ ...ON, primary: [say(NO_DEPLOY)], last: [say("never")], runs: [{ role: "GENERAL", goal: "deploy into the best pool", maxSteps: 6 }] });
  assert.equal(g.finals[0].noToolFallback, true);
});

// ── Claude answering: nothing changed ───────────────────────────────────────

test("with Claude answering, everything equals the base commit: CLI input, tools, results, logs", async (t) => {
  const git = (args) => execFileSync("git", ["-C", WT, ...args], { maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "pipe"] });
  try { git(["rev-parse", "--git-dir"]); } catch { t.skip("no git checkout"); return; }
  assert.doesNotThrow(() => git(["cat-file", "-e", `${BASE_COMMIT}^{commit}`]), `commit ${BASE_COMMIT} is missing`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "llmfb-base-"));
  tmpDirs.push(dir);
  execFileSync("tar", ["-x", "-C", dir], { input: git(["archive", "--format=tar", BASE_COMMIT]) });
  fs.symlinkSync(fs.realpathSync(path.join(WT, "node_modules")), path.join(dir, "node_modules"));

  const tool = (name, args = {}) => JSON.stringify({ action: "tool", name, arguments: args });
  const respond = (content) => JSON.stringify({ action: "respond", content });
  const gated = { ...DEPLOY_OK, close_position: { ms: 10, result: { success: true } }, swap_token: { result: { success: false, error: "x" } } };
  const scenarios = {
    deploy: { cli: [tool("get_pool_memory", { pool_address: "A" }), tool("deploy_position", { pool_address: POOL_A }), respond("🚀 DEPLOYED")], runs: [{ ...SCREEN, tools: gated }] },
    deploy_twice: { cli: [tool("deploy_position", { pool_address: POOL_A }), tool("deploy_position", { pool_address: POOL_B }), respond("done")], runs: [{ ...SCREEN, tools: gated }] },
    no_deploy: { cli: [respond("NO DEPLOY: thin")], runs: [SCREEN] },
    no_tool_text: { cli: [respond("I would wait")], runs: [{ ...SCREEN, maxSteps: 6 }] },
    empty: { cli: [respond("")], runs: [{ ...SCREEN, maxSteps: 6 }] },
    not_json: { cli: ["plain words"], runs: [{ ...SCREEN, maxSteps: 6 }] },
    manager: { cli: [tool("close_position", { position_address: "1" }), tool("close_position", { position_address: "2" }), tool("swap_token"), tool("swap_token"), respond("ok")], runs: [{ role: "MANAGER", goal: "close or HOLD", maxSteps: 8, maxOutputTokens: 2048, tools: gated }] },
    real_executor: { cli: [tool("get_pool_memory", { pool_address: "x" }), tool("swap_token", { input_mint: "m", output_mint: "SOL", amount: 1 }), respond("done")], runs: [{ ...SCREEN, role: "GENERAL" }] },
  };
  const norm = (o) => JSON.parse(JSON.stringify({ ...withoutPromptText(o), walls: null })
    .replaceAll("gemini-3" + ".7-flash", "gemini-helium") // the base commit's last resort, replaced on 2026-12-30
    .replace(/last answer just now \([^)]*\)/g, "last answer just now") // what it took: shown since 2026-12-30
    .replace(/\d{4}-\d\d-\d\dT[\d:.]+(?:Z|[+-]\d\d:\d\d)?/g, "T").replace(/\d\d:\d\d WIB/g, "HH:MM")
    .replace(/(api|wall)_ms=\d+/g, "$1_ms=N").replace(/127\.0\.0\.1:\d+/g, "LOCAL").replace(/llmfb-[A-Za-z0-9]+/g, "DIR").replace(/\(\d+ms\)/g, "(Nms)"));
  for (const [name, sc] of Object.entries(scenarios)) {
    const full = { ...ON, primary: [say("never")], last: [say("never")], ...sc };
    const [base, cur] = await Promise.all([drive(full, dir), drive(full)]);
    if (name === "empty") {
      // The one intended difference (2026-12-27): a SCREENER that reaches max steps without a tool
      // call is flagged as a model failure, from Claude too.
      assert.equal(cur.finals[0].noToolFallback, true);
      assert.equal("noToolFallback" in base.finals[0], false);
      delete cur.finals[0].noToolFallback;
    }
    assert.deepEqual(norm(cur), norm(base), name);
    assert.ok(base.cliInputs.length > 0, name);
    assert.deepEqual(base.requests, [], name);
  }
});
