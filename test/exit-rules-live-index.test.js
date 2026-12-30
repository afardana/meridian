// The REAL index.js with exitRulesAlwaysOn = enforce: startCronJobs' own poller, the real management cycle, chat
// handler, rules (state.js) and executeTool → wallet-ops.js. Fakes: the position read, the tools' inner work, the
// model and Telegram. Real time, with a poll interval of one second.
process.env.OPENAI_API_KEY = "mock-key";
process.env.OPENROUTER_API_KEY = "mock-key";
process.env.PERSIST_BACKEND = "json";
process.env.DRY_RUN = "false";
process.env.TELEGRAM_BOT_TOKEN = "";
process.env.CLAUDE_PATH = "/nonexistent/claude";
process.env.LLM_BASE_URL = "http://127.0.0.1:1/v1";
for (const k of ["LLM_FALLBACK_BASE_URL", "LLM_FALLBACK_API_KEY", "WALLET_PRIVATE_KEY", "CLAUDE_CODE_OAUTH_TOKEN"]) delete process.env[k];
import fs from "node:fs";
import path from "node:path";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

if (!process.env.MERIDIAN_DATA_DIR) throw new Error("run through scripts/run-tests.js (MERIDIAN_DATA_DIR is not set)");
fs.writeFileSync(path.join(process.env.MERIDIAN_DATA_DIR, "user-config.json"), JSON.stringify({
  exitRulesAlwaysOn: "enforce", pnlPollIntervalSec: 1, stopLossPct: -15, opportunityEnabled: false, dustSweepEnabled: false, closeAuditEnabled: false, postCloseProbeEnabled: false,
}));
const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const url = (f) => pathToFileURL(path.join(ROOT, f)).href;
globalThis.fetch = async () => { throw new Error("offline"); };
const h = globalThis.__h = { logs: [], html: [], tools: [], rows: () => [], inner: async () => ({ success: true }), loop: async () => ({ content: "ok" }) };
const swap = (s, a, b) => { if (!s.includes(a)) throw new Error(`hook: ${a}`); return s.replace(a, () => b); };
const edits = {
  [url("index.js")]: (s) => `${s}
export const __set = (o) => { if ("screening" in o) _screeningBusy = o.screening; if ("slot" in o) _commandCloseInFlight = o.slot; };
export const __state = () => ({ management: _managementBusy, chat: busy, alwaysOn: _alwaysOn != null, queued: _telegramQueue.length, poll: _pnlPollBusy_() });
const _pnlPollBusy_ = () => _alwaysOn?.reading() ?? null;
export { handleTelegramMessage as __message, stopCronJobs as __stop, screeningToolGate as __gate, skimInFlightReasons as __skim, _judging as __judging, _closeContext as __context, recordBalanceHistory as __sample, _closeRunner as __runner };
`,
  [url("telegram.js")]: (s) => swap(s, "export async function sendHTML(", "export async function sendHTML(...a) { globalThis.__h.html.push(a[0]); }\nasync function __sendHTML(")
    .replace("export async function sendMessage(", () => "export async function sendMessage(...a) { globalThis.__h.html.push(a[0]); }\nasync function __sendMessage(")
    .replace("export function isEnabled() {", () => "export function isEnabled() { return true; }\nfunction __isEnabled() {"),
  [url("agent.js")]: (s) => swap(s, "export async function agentLoop(", "export async function agentLoop(...a) { return globalThis.__h.loop(...a); }\nasync function __agentLoop("),
  [url("tools/executor.js")]: (s) => swap(s, "async function executeToolInner(", "async function executeToolInner(...a) { return globalThis.__h.inner(...a); }\nasync function __executeToolInner("),
  [url("tools/wallet.js")]: (s) => swap(s, "export async function getWalletBalances(", "export async function getWalletBalances() { await new Promise((r) => setTimeout(r, 50)); return { error: 'offline', sol: 0, tokens: [] }; }\nasync function __getWalletBalances("),
  [url("tools/socket-monitor.js")]: (s) => swap(s, "export async function startSocketMonitor(", "export async function startSocketMonitor() {}\nasync function __startSocketMonitor("),
  [url("tools/dlmm.js")]: (s) => swap(s, "export async function getMyPositions(", "export async function getMyPositions() { const at = Date.now(); await new Promise((r) => setTimeout(r, 60)); const r = { positions: globalThis.__h.rows() }; Object.defineProperty(r, 'read_started_at', { value: at }); return r; }\nasync function __getMyPositions("),
  [url("logger.js")]: (s) => swap(s, "fs.appendFileSync(logFile, line + \"\\n\");", "").replace("console.error(line);", "globalThis.__h.logs.push(category + \" \" + message);"),
};
registerHooks({ load(u, c, next) { const r = next(u, c); const fn = edits[u]; return fn ? { ...r, source: fn(String(r.source)) } : r; } });

const S = await import(url("state.js"));
const I = await import(url("index.js"));
const { walletOps } = await import(url("wallet-ops.js"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, ms = 8000, what = "condition") => { const t = Date.now(); while (!f()) { if (Date.now() - t > ms) assert.fail(`${what}: not within ${ms} ms\n${h.logs.slice(-15).join("\n")}`); await sleep(25); } return Date.now() - t; };

const pnl = {}, reads = [];
let wobble = 0;
const all = [];
const A = "A".repeat(43), B = "B".repeat(43), C = "C".repeat(43), D = "D".repeat(43);
for (const [i, a] of [A, B, C, D].entries()) {
  all.push(a);
  S.trackPosition({ position: a, pool: `P${i}`, pool_name: `T${i}-SOL`, strategy: "spot", bin_range: { min: -69, max: 0 }, amount_sol: 1, active_bin: 0, bin_step: 100, initial_value_usd: 150, base_mint: `M${i}`, entry_tvl: 300_000 });
  S.getTrackedPosition(a).deployed_at = new Date(Date.now() - 3 * 3600_000).toISOString();
  pnl[a] = 1;
}
h.rows = () => {
  reads.push(Date.now());
  wobble = (wobble + 1) % 7;
  return all.filter((a) => !S.getTrackedPosition(a).closed).map((a, i) => ({
    position: a, pool: S.getTrackedPosition(a).pool, pair: S.getTrackedPosition(a).pool_name, pnl_pct: pnl[a] + wobble / 100, pnl_basis: "sol", pnl_quality: "valid", pnl_management_ready: true, pnl_pct_reported: pnl[a],
    active_bin: -5 - (pnl[a] < 0 ? 30 : 0), lower_bin: -69, upper_bin: 0, bin_step: 100, in_range: true, net_deposit_sol: 1, net_deposit_usd: 150, deposit_sol: 1, total_value_sol: 1, total_value_usd: 1, total_value_true_usd: 150,
    unclaimed_fees_usd: 0, pnl_sol_rule: pnl[a] / 100, fee_per_tvl_24h: 20, fee_per_tvl_24h_fetched_at: Date.now(), age_minutes: 180, fee_x_amount_raw: 1, fee_y_amount_raw: 1, instruction: S.getTrackedPosition(a).instruction ?? null, i,
  }));
};
const slow = {};
h.inner = async (tool, a) => {
  const t = { tool, position: a.position_address, at: Date.now(), reason: a.reason };
  h.tools.push(t);
  if (slow[a.position_address]) await slow[a.position_address];
  if (tool === "close_position") S.recordClose(a.position_address, a.reason);
  t.end = Date.now();
  return { success: true };
};
const closes = (a) => h.tools.filter((t) => t.tool === "close_position" && t.position === a);
after(() => { I.__stop(); setTimeout(() => process.exit(process.exitCode ?? 0), 200).unref(); });

test("the poller keeps judging, a stop closes, cycles and chat run: beside a hung close, a cycle's model, screening and a dashboard close", async () => {
  let openClose, openModel, openChat;
  slow[B] = new Promise((r) => { openClose = r; });
  h.loop = (goal) => (/MANAGEMENT JUDGMENT/.test(goal) ? new Promise((r) => { openModel = () => r({ content: "T3-SOL: hold" }); }) : new Promise((r) => { openChat = () => r({ content: "hello" }); }));
  I.startCronJobs();
  assert.equal(I.__state().alwaysOn, true);
  await until(() => reads.length > 2);

  pnl[B] = -20; // its close hangs
  await until(() => closes(B).length === 1, 8000, "stop on B");
  I.__set({ screening: true, slot: true }); // a screening cycle thinks, a dashboard close holds its slot
  S.setPositionInstruction(D, "close at 50%");
  const cycle = await I.runManagementCycle({ silent: true }); // returns although its model has not answered
  assert.match(cycle, /T3-SOL: with the model/);
  assert.equal(I.__judging.has(D), true);
  assert.equal(I.__state().management, false);

  const chat = I.__message({ text: "how are my positions doing today", chat: { id: 1, type: "private" }, from: { id: 1 } });
  await chat; // the loop goes on, the turn does not
  assert.equal(I.__state().chat, true);
  assert.equal(I.__state().queued, 0);

  const at = Date.now();
  pnl[A] = -16;
  await until(() => S.getTrackedPosition(A).closed, 5000, "stop on A");
  assert.ok(closes(A)[0].at - at < 4000, `${closes(A)[0].at - at} ms`);
  assert.match(closes(A)[0].reason, /stop loss/i);
  assert.equal(S.getTrackedPosition(B).closed, false);

  const n = reads.length;
  await sleep(4000);
  assert.ok(reads.length - n >= 3, "reads go on");
  const st = I.getExitRulesStats();
  assert.equal(st.active, true);
  assert.ok(st.watch.max_gap_ms < 3000, `${st.watch.max_gap_ms}`);
  assert.equal(closes(B).length, 1, "B's exit is sent once");
  assert.equal((await I.runManagementCycle({ silent: true })) != null, true, "a second cycle runs while the first one's model still thinks");
  assert.ok(I.__skim().length > 0, "a skim waits for the running close");

  openClose(); openModel(); openChat();
  await until(() => S.getTrackedPosition(B).closed && !I.__judging.size && !I.__state().chat, 5000, "everything ends");
  I.__set({ screening: false, slot: false });
  assert.equal(walletOps.busy(), false);
});

test("the cycle's own exits go through the slot; a deploy waits for a straddle and is handed back as deferred", async () => {
  // a straddle of C holds the free SOL
  let end;
  slow[C] = new Promise((r) => { end = r; });
  const { executeTool } = await import(url("tools/executor.js"));
  const st = executeTool("rebalance_position", { position_address: C, straddle: true });
  await sleep(50);
  let refused = null;
  const gate = I.__gate("deploy_position", () => executeTool("deploy_position", { pool_address: "P9", pool_name: "X-SOL" }), (r) => { refused = r; });
  await sleep(1500);
  assert.equal(h.tools.some((t) => t.tool === "deploy_position"), false);
  end(); await st;
  assert.equal((await gate).success, true);
  assert.equal(refused, null);
  assert.equal(await I.__gate("deploy_position", async () => ({ blocked: true, deferred: true }), (r) => { refused = r; }).then((r) => r.deferred), true);
  assert.equal(refused.tool, "deploy_position");
  // A close twice at once: one is sent.
  slow[C] = sleep(400);
  const [x, y] = await Promise.all([executeTool("close_position", { position_address: C, reason: "dashboard" }, { operatorOverride: true }), executeTool("close_position", { position_address: C, reason: "chat" }, { operatorOverride: true })]);
  assert.deepEqual([x.success, y.success], [true, false]);
  assert.match(y.error, /already in progress/);
});

test("the management model answers late: its close runs on the position it was asked about and on no other", async () => {
  let options, answer;
  h.loop = (...a) => { options = a.at(-1); return new Promise((r) => { answer = () => r({ content: "done" }); }); };
  const ask = async () => { S.setPositionInstruction(D, "close at 50%"); await I.runManagementCycle({ silent: true }); await until(() => I.__judging.has(D), 2000, "question"); };
  const { executeTool } = await import(url("tools/executor.js"));
  const call = (name, position) => options.toolGate(name, (more) => executeTool(name, { position_address: position }, more), { position_address: position });
  const changes = [
    () => S.recordInPlaceStraddle(D, { bin_range: { min: -40, max: 29 }, strategy: "spot", amount_x: 1, swapped_sol: 0.5 }),
    () => { S.getTrackedPosition(D).amount_sol = 2.5; },
    () => S.setPositionInstruction(D, "keep it"),
    () => S.setPositionHold(D, true, "test"),
  ];
  for (const change of changes) {
    await ask();
    change();
    const n = h.tools.length;
    const r = await call("close_position", D);
    assert.equal(r.blocked, true);
    assert.match(r.error, /has changed since the question/);
    assert.equal((await call("claim_fees", D)).blocked, true);
    assert.equal(h.tools.length, n);
    answer();
    await until(() => !I.__judging.size, 2000, "answer");
    S.setPositionHold(D, false, "test");
  }
  await ask();
  assert.match((await call("close_position", B)).error, /was not open/);
  assert.equal((await call("claim_fees", D)).success, true, "unchanged: it runs");
  answer();
  await until(() => !I.__judging.size, 2000, "answer");
  S.setPositionInstruction(D, null);
});

test("what the model took is on the message it was asked for, not on another one's", async () => {
  const S_ = await import(url("llm-status.js"));
  const wait = (ms) => async (...a) => { const t = a.at(-1).llmTiming; t.start(); await sleep(ms); t.stop(); return t; };
  const { executeTool } = await import(url("tools/executor.js"));
  const inner = h.inner, seen = [];
  h.inner = async (tool, a, o) => { seen.push([tool, o?.llmTook ?? null]); return inner(tool, a, o); };
  let acts = false;
  h.loop = async (goal, ...a) => {
    if (!/MANAGEMENT JUDGMENT/.test(goal)) { await wait(150)(...a); return { content: "hello" }; }
    const t = await wait(700)(...a);
    if (acts) await a.at(-1).toolGate("claim_fees", (more) => executeTool("claim_fees", { position_address: D }, { ...more, llmTook: t.took() }), { position_address: D });
    if (acts) await a.at(-1).onToolFinish({ name: "claim_fees", args: { position_address: D }, result: { success: true }, success: true });
    return { content: "T3-SOL: judged" };
  };
  const review = async () => {
    S.setPositionInstruction(D, "close at 50%");
    const n = h.html.length;
    await I.runManagementCycle({ silent: true });
    await until(() => I.__judging.has(D), 2000, "question");
    await I.__message({ text: "how are my positions doing today", chat: { id: 1, type: "private" }, from: { id: 1 } });
    await until(() => !I.__judging.size && !I.__state().chat, 5000, "answers");
    S.setPositionInstruction(D, null);
    return h.html.slice(n);
  };
  const chatLine = (list) => list.find((x) => /^hello/.test(x));
  assert.match(chatLine(await review()), /^hello\n\n🤖 answered in 0\.[1-4] s$/);
  // Nothing was done: the review is shown in the next cycle's report, with its own time.
  S_.recordGatewayAnswer({ role: "GENERAL", took: { ms: 2_400, calls: 1, failed: false } });
  const report = await I.runManagementCycle({ silent: true });
  assert.match(report, /Last review \(\d\d:\d\d WIB · answered in (0\.[7-9]|1\.\d) s\):/);
  assert.match(report, /last answer just now \(2\.4 s\)/, "this cycle asked nothing: the last answer with its own time");
  acts = true;
  const sent = await review();
  assert.match(sent.find((x) => /Management review/.test(x)), /T3-SOL: judged[\s\S]*\n\n🤖 answered in (0\.[7-9]|1\.\d) s$/);
  assert.match(chatLine(sent), /answered in 0\.[1-4] s$/);
  assert.equal(seen.find(([t]) => t === "claim_fees")[1].calls, 1);
  // An action a model decided carries the time to the tool; a rule's close carries none.
  const took = { ms: 900, calls: 2 };
  assert.deepEqual([I.__context(D, { family: "agent", llm_took: took })[0].llmTook, "llmTook" in I.__context(D, { family: "stop_loss" })[0]], [took, false]);
  h.inner = inner;
});

test("no balance sample while a wallet operation runs, nor one it ran in, nor on positions read before it", async () => {
  const { executeTool } = await import(url("tools/executor.js"));
  const last = async (o) => { const n = h.logs.length; await I.__sample(o); return h.logs.slice(n).filter((l) => /Balance History|wallet balance/.test(l)).join("|"); };
  slow[D] = sleep(300);
  const claim = executeTool("claim_fees", { position_address: D });
  assert.match(await last({}), /Skipping sample: a wallet operation is running/);
  await claim;
  const during = last({});
  await sleep(20);
  void executeTool("claim_fees", { position_address: D });
  assert.match(await during, /Skipping sample: a wallet operation ran during it/);
  await until(() => !walletOps.busy(), 2000, "claim");
  assert.match(await last({}), /Failed to get wallet balance/, "settled: the sample is taken");
  assert.match(await last({ freshPositions: false }), /Skipping sample/, "no current position read");
});

test("which exits may be given back after a long wait, and what is asked again before they run", () => {
  const ctx = (o, cashNow) => I.__context(D, o, cashNow)[0];
  for (const family of ["trailing_tp", "take_profit", "oor_above", "oor_below", "low_yield", "harvest", "agent"]) assert.equal(ctx({ family }).softExit, true, family);
  for (const family of ["stop_loss", "young_stop", "probation_stop", "grace_backstop", "hold_limit", "tvl_floor", "flow_guard", "close_resume", undefined]) assert.equal(ctx({ family }).softExit, false, String(family));
  assert.equal(ctx({ family: "harvest" }, true).softExit, false, "a straddle that stopped half-way");
  for (const family of ["trailing_tp", "harvest", "agent"]) assert.equal(ctx({ rule: "close_resume", family }).softExit, false, `resume of ${family}`);
  assert.equal(typeof ctx({ family: "stop_loss", hold_override: "position_agent" }).atTurn, "function");
  assert.equal(ctx({ family: "stop_loss" }).atTurn, undefined);
});

test("/pause and /resume at any moment of a running cycle: it goes on in the mode it began in", async () => {
  const inner = h.inner;
  h.inner = async (tool, a) => { h.tools.push({ tool, position: a.position_address }); await sleep(20); return { success: false, error: "boom" }; };
  const E = "E".repeat(43); // a fresh row
  S.trackPosition({ position: E, pool: "P4", pool_name: "T4-SOL", strategy: "spot", bin_range: { min: -69, max: 0 }, amount_sol: 1, active_bin: 0, bin_step: 100, initial_value_usd: 150, base_mint: "M4", entry_tvl: 300_000 });
  S.getTrackedPosition(E).deployed_at = new Date(Date.now() - 3 * 3600_000).toISOString();
  all.push(E); pnl[E] = -16;
  let sent = 0;
  for (const flip of ["pause", "resume"]) for (let ms = 0; ms <= 120; ms += 8) {
    if (flip === "resume") I.__stop(); else if (!I.__state().alwaysOn) I.startCronJobs();
    await until(() => !I.__state().management, 3000, "the last cycle");
    const n = h.tools.length;
    const cycle = I.runManagementCycle({ silent: true });
    await sleep(ms);
    if (flip === "resume") I.startCronJobs(); else I.__stop();
    assert.doesNotMatch((await cycle) ?? "", /cycle failed/, `${flip} after ${ms} ms`);
    sent += h.tools.length > n ? 1 : 0;
  }
  assert.ok(sent > 10, `${sent} cycles acted`);
  h.inner = inner; pnl[E] = 1;
  await until(() => !I.getExitRulesStats().watch.jobs.length, 3000, "slots free");
  if (!I.__state().alwaysOn) I.startCronJobs();
});

test("stopping the jobs switches the always-on paths off: the CLI and /pause behave as before", async () => {
  I.__stop();
  assert.equal(I.__state().alwaysOn, false);
  const n = reads.length;
  await sleep(1500);
  assert.ok(reads.length - n <= 1);
});
