// A deploy_position call whose pool_address cannot be an address (2026-12-28: a model sent the pair
// name) is answered without using the cycle's one deploy attempt, at most twice per loop. The real
// agentLoop against fake endpoints; a toolGate stands in for the executor.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isAddressShaped, MAX_DEPLOY_ADDRESS_REFUSALS } from "../tool-args.js";
import { screeningOutcomeBookkeeping } from "../screening-poller.js";

const WT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// MERIDIAN_TEST_ROOT: another checkout, to see the incident on older code
const ROOT = process.env.MERIDIAN_TEST_ROOT || WT;
const NAME = "2027-SOL";
const POOL = "2vVZbAHynWH9uKUgvXwrYnNidM7bjJ815HQMta58ThGQ";
const OTHER = "7YttLkHDoNj9wyDur5pM1ejNaAvT9X4eqaYcHQqtj2G5";

const drive = (scenario) => new Promise((resolve, reject) => {
  execFile(process.execPath, [path.join(WT, "test/llm-fallback-driver.js"), ROOT, JSON.stringify(scenario)], { maxBuffer: 1 << 26 },
    (err, stdout, stderr) => (err ? reject(new Error(`${err.message}\n${stderr}`)) : resolve(JSON.parse(stdout))));
});
const D = (pool_address) => ({ name: "deploy_position", args: { pool_address, amount_y: 0.4 } });
const READ = { name: "get_pool_memory", args: { pool_address: POOL } };
let id = 0;
// A step is a text or a list of tool calls (the Claude wrapper takes one call per answer).
const native = (step) => ({ body: { choices: [typeof step === "string"
  ? { finish_reason: "stop", message: { role: "assistant", content: step } }
  : { finish_reason: "tool_calls", message: { role: "assistant", content: null, tool_calls: step.map((c) => ({ id: `c${++id}`, type: "function", function: { name: c.name, arguments: JSON.stringify(c.args) } })) } }] } });
const cli = (step) => JSON.stringify(typeof step === "string" ? { action: "respond", content: step } : { action: "tool", name: step[0].name, arguments: step[0].args });
const never = [native("never")];
const GW = "gw-general";
const PATHS = {
  "gateway first": (steps, run) => ({ gateway: "on", config: { gatewayModel: GW }, primary: steps.map(native), last: never, runs: [{ ...run, model: "gateway/default" }] }),
  "fallback gateway": (steps, run) => ({ gateway: "on", config: { claudeCliFallbackModel: GW }, primary: steps.map(native), last: never, runs: [run] }),
  "plain model": (steps, run) => ({ last: steps.map(native), runs: [{ ...run, model: "some/plain" }] }),
  "Claude wrapper": (steps, run) => ({ cli: steps.map(cli), last: never, runs: [run] }),
};
const OK = { success: true, position: "P1" };
const RUN = { role: "SCREENER", goal: "SCREENING CYCLE: deploy the best candidate or report NO DEPLOY", maxOutputTokens: 2048, maxSteps: 8, tools: { deploy_position: { result: OK } } };
const go = (steps, over = {}, via = "plain model") => drive(PATHS[via](steps, { ...RUN, ...over }));
const ran = (o) => o.callbacks.filter((c) => c.at === "start" && c.name === "deploy_position").map((c) => c.args.pool_address);
const executed = (o) => o.tools.filter((t) => t.at === "start" && t.name === "deploy_position").length;
const replies = (o) => o.requests.at(-1).body.messages.filter((m) => m.role === "tool").map((m) => JSON.parse(m.content));
const refusals = (o) => o.logs.filter((l) => l.includes("[DEPLOY_ADDRESS]")).length;
// What the screening cycle records, with deployAttempted / deploySucceeded read from the callbacks as index.js does.
const book = (o) => screeningOutcomeBookkeeping({
  deployAttempted: o.callbacks.some((c) => c.name === "deploy_position"),
  deploySucceeded: o.callbacks.findLast((c) => c.name === "deploy_position" && c.at === "finish")?.success === true,
  noToolFallback: o.finals[0].noToolFallback, candidateFp: POOL, verdictCacheEnabled: true,
  passing: [{ pool: { pool: POOL, mcap: 1, holders: 1 } }], content: o.finals[0].content, now: () => 5,
});
const notJudged = (o, label) => {
  assert.equal(o.finals[0].noToolFallback, true, label);
  assert.deepEqual([book(o).declined, book(o).verdictEntries], ["keep", []], label);
};

for (const via of Object.keys(PATHS)) {
  test(`${via}: the pair name, then the address: the second call is executed, once`, async () => {
    const o = await go([[D(NAME)], [D(POOL)], "🚀 DEPLOYED"], {}, via);
    assert.deepEqual(ran(o), [POOL], "no callback for the refused call");
    assert.equal(executed(o), 1);
    assert.deepEqual(o.callbacks.map((c) => [c.at, c.success]), [["start", undefined], ["finish", true]]);
    assert.equal(refusals(o), 1);
    assert.ok(o.logs.some((l) => l.includes(`pool_address "${NAME}" is not an address`)));
    const seen = o.cliInputs.length ? o.cliInputs[1].stdin : JSON.stringify(o.requests[1].body.messages);
    assert.match(seen, /pool_address must be the pool's address/);
    assert.deepEqual(o.results, ["🚀 DEPLOYED"]);
    assert.equal("noToolFallback" in o.finals[0], false);
    assert.equal(book(o).clearVerdictCache, true);
  });
}

test("a valid first call is as before, and uses the attempt whatever comes back", async () => {
  const o = await go([[D(POOL)], [D(NAME)], [D(OTHER)], "done"]);
  assert.deepEqual(ran(o), [POOL]);
  assert.equal(refusals(o), 0, "once the attempt is used, a bad address gets the duplicate answer, not an invitation to call again");
  assert.ok(replies(o).slice(1).every((r) => /already attempted/.test(r.reason)));
  // a well-formed address of no pool
  const unknown = await go([[D(OTHER)], [D(POOL)], "done"], { tools: { deploy_position: { result: { blocked: true, reason: `Pool ${OTHER} not found` } } } });
  assert.deepEqual(ran(unknown), [OTHER]);
  assert.equal(executed(unknown), 1);
  assert.equal("noToolFallback" in unknown.finals[0], false);
  assert.deepEqual(book(unknown).declined, { fp: POOL, at: 5 }, "as before");
});

test("two refusals, then the attempt: a good third call runs, a bad third one uses it up as before", async () => {
  assert.equal(MAX_DEPLOY_ADDRESS_REFUSALS, 2);
  const good = await go([[D(NAME)], [D("2027")], [D(POOL)], "done"]);
  assert.deepEqual([ran(good), executed(good), refusals(good)], [[POOL], 1, 2]);
  const bad = await go([[D(NAME)], [D(NAME)], [D(NAME)], [D(POOL)], "done"], { tools: { deploy_position: { result: { blocked: true, reason: "not found" } } } });
  assert.deepEqual([ran(bad), executed(bad), refusals(bad)], [[NAME], 1, 2]);
  assert.match(replies(bad).at(-1).reason, /already attempted/);
  assert.equal("noToolFallback" in bad.finals[0], false);
});

test("several calls in one answer: a bad one does not stop the good one, and only one deploy runs", async () => {
  for (const [label, answer, expected] of [
    ["bad, good", [D(NAME), D(POOL)], [/must be the pool's address/, null]],
    ["good, bad", [D(POOL), D(NAME)], [null, /already attempted/]],
    ["bad, good, good", [D(NAME), D(POOL), D(OTHER)], [/must be the pool's address/, null, /already attempted/]],
  ]) {
    const o = await go([answer, "done"]);
    assert.deepEqual([ran(o), executed(o)], [[POOL], 1], label);
    assert.equal(o.callbacks.at(-1).success, true, label);
    replies(o).forEach((r, i) => (expected[i] ? assert.match(r.reason, expected[i], label) : assert.equal(r.success, true, label)));
  }
});

test("what counts as an address", async () => {
  for (const ok of [POOL, OTHER, "11111111111111111111111111111111"]) assert.equal(isAddressShaped(ok), true, ok);
  for (const bad of [undefined, null, "", NAME, "2027", 5, [POOL], { a: POOL }, Array(32).fill(1), ` ${POOL}`, `${POOL}\n`, `${POOL}1`, POOL.slice(0, -4), POOL.replace("2", "0"), `POOL: ${POOL}`]) {
    assert.equal(isAddressShaped(bad), false, JSON.stringify(bad));
  }
  for (const bad of [undefined, null, 5, [POOL], ` ${POOL} `]) {
    const o = await go([[D(bad)], [D(POOL)], "done"]);
    assert.deepEqual([ran(o), executed(o), refusals(o)], [[POOL], 1, 1], JSON.stringify(bad));
  }
});

test("a cycle that ends with only such refusals is a model failure: nothing is recorded as judged", async () => {
  for (const [label, steps, over] of [
    ["claims a deploy", [[D(NAME)], "🚀 DEPLOYED"]],
    ["declines", [[D(NAME)], "⛔ NO DEPLOY\nCould not find the pool."]],
    ["declines after a read", [[READ], [D(NAME)], "⛔ NO DEPLOY\nCould not find the pool."]],
    ["empty answers", [[D(NAME)], ""]],
    ["out of steps", [[D(NAME)], [D(NAME)]], { maxSteps: 2 }],
    ["out of steps after a read", [[READ], [D(NAME)]], { maxSteps: 2 }],
  ]) {
    const o = await go(steps, over);
    assert.deepEqual([ran(o), executed(o)], [[], 0], label);
    notJudged(o, label);
    assert.ok(!o.finals[0].content.includes("DEPLOYED"), `${label}: an invented deploy is not accepted`);
  }
  // without such a call a decline stays a judgment
  const o = await go([[READ], "⛔ NO DEPLOY\nThin."]);
  assert.equal("noToolFallback" in o.finals[0], false);
  assert.equal(book(o).verdictEntries.length, 1);
});

test("GENERAL: same refusal; asking the operator for the address is accepted as an answer", async () => {
  const run = { role: "GENERAL", goal: "deploy 0.4 SOL into 2027-SOL" };
  const asks = await go([[D(NAME)], "Which pool address?"], run);
  assert.deepEqual(asks.finals, [{ content: "Which pool address?", userMessage: run.goal }]);
  assert.equal(executed(asks), 0);
  const fixed = await go([[D(NAME)], [D(POOL)], "done"], run);
  assert.deepEqual([ran(fixed), executed(fixed)], [[POOL], 1]);
  // other transaction tools are not looked at
  const close = await go([[{ name: "close_position", args: { position_address: "x" } }], "ok"], { role: "MANAGER", goal: "close or HOLD", tools: { close_position: { result: { success: true } } } });
  assert.deepEqual([close.tools.length, refusals(close)], [2, 0]);
  const denied = await go([[D(NAME)], "ok"], { role: "MANAGER", goal: "review" });
  assert.deepEqual([refusals(denied), executed(denied)], [0, 0], "a role without the tool gets the role refusal");
});

test("a refused second deploy call does not undo a deploy that landed in the same cycle", () => {
  const src = readFileSync(new URL("../index.js", import.meta.url), "utf8");
  const at = src.indexOf("const landed = Boolean(success && result?.success !== false");
  assert.ok(at > 0);
  const body = src.slice(at, src.indexOf("deployedThisCycle = true;", at)) + "}";
  const run = new Function("calls", `let deploySucceeded = false; const cycle = {}, input = {};
    for (const { success, result } of calls) { ${body} } return { deploySucceeded, ok: cycle.deploy.ok };`);
  const ok = { success: true, result: { success: true } }, refused = { success: false, result: { blocked: true } };
  assert.deepEqual(run([ok, refused]), { deploySucceeded: true, ok: true });
  assert.deepEqual(run([refused, refused]), { deploySucceeded: false, ok: false });
  assert.deepEqual(run([refused, ok]), { deploySucceeded: true, ok: false });
});
