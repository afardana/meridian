// A half-finished close with exitRulesAlwaysOn = enforce, behind the straddle of a sibling position in the same
// token: the real index.js actions, executeTool and wallet-ops.js. Only the tools' inner work is a fake; the clock is
// moved by hand (170 s of straddle in a few real seconds).
import fs from "node:fs";
import path from "node:path";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath, pathToFileURL } from "node:url";
import { hookTree } from "./straddle-sim-harness.js";

if (!process.env.MERIDIAN_DATA_DIR) throw new Error("run through scripts/run-tests.js");
const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
Object.assign(process.env, { OPENAI_API_KEY: "mock", PERSIST_BACKEND: "json", DRY_RUN: "false", TELEGRAM_BOT_TOKEN: "", LLM_BASE_URL: "http://127.0.0.1:1/v1", RPC_URL: "http://127.0.0.1:9" });
fs.writeFileSync(path.join(process.env.MERIDIAN_DATA_DIR, "user-config.json"), JSON.stringify({ exitRulesAlwaysOn: "enforce" }));
const realNow = Date.now.bind(Date);
let offset = 0;
Date.now = () => realNow() + offset;
globalThis.fetch = async () => { throw new Error("offline"); };
const h = globalThis.__Q = { html: [], ran: [], inner: null };
const swap = (a, b) => (s) => { if (!s.includes(a)) throw new Error(`hook: ${a}`); return s.replace(a, () => b); };
hookTree(ROOT, {
  "index.js": (s) => `${s}\nexport { finishHalfClosed as __finish, takeCloseResume as __take };\n`,
  "telegram.js": swap("export async function sendHTML(", "export async function sendHTML(t) { globalThis.__Q.html.push(t); }\nasync function __sendHTML("),
  "tools/executor.js": swap("async function executeToolInner(", "async function executeToolInner(tool, a) { globalThis.__Q.ran.push(tool); return globalThis.__Q.inner(tool, a); }\nasync function __inner("),
});
const url = (f) => pathToFileURL(path.join(ROOT, f)).href;
const S = await import(url("state.js"));
await S.ensureStateInitialized();
const I = await import(url("index.js"));
const { executeTool } = await import(url("tools/executor.js"));
const { walletOps } = await import(url("wallet-ops.js"));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
after(() => setTimeout(() => process.exit(process.exitCode ?? 0), 100).unref());

let n = 0;
function setup() {
  const [P, Q] = ["P", "Q"].map((k) => `${k}${++n}`);
  for (const position of [P, Q]) S.trackPosition({ position, pool: `pool${position}`, pool_name: `${position}-SOL`, strategy: "spot", bin_range: { min: 0, max: 150 }, amount_sol: 2, base_mint: `mint${n}`, bin_step: 100, active_bin: 150 });
  S.noteCloseProgress(P, { callStartedMs: Date.now(), reason: "Trailing TP: peak 5.00% → current 3.00%", urgent: false, landed: 1, total: 3 });
  offset += 60_000;
  Object.assign(h, { html: [], ran: [] });
  let end;
  const straddle = new Promise((r) => { end = () => r({ success: true }); });
  h.inner = async (tool, a) => {
    if (tool === "rebalance_position") return straddle;
    S.recordClose(a.position_address, a.reason);
    return { success: true };
  };
  const running = executeTool("rebalance_position", { position_address: Q, straddle: true });
  return { P, Q, end, running, marker: () => S.getTrackedPosition(P).close_in_progress };
}

test("it waits for its turn behind a 170 s straddle, is sent once, and the try counts only then", async () => {
  assert.equal(walletOps.enforced(), true);
  const { P, end, running, marker } = setup();
  await wait(50);
  let done = false;
  const resume = I.__finish().then(() => { done = true; });
  for (let i = 0; i < 17; i++) {
    await wait(110);
    offset += 10_000;
    assert.equal(done, false, `handed back after ${i * 10} s`);
    assert.equal(marker().attempts, 0);
  }
  assert.deepEqual([h.ran, h.html.length], [["rebalance_position"], 0], "nothing sent, nothing announced");
  let atSend = null;
  const inner = h.inner;
  h.inner = async (tool, a) => { atSend = marker().attempts; return inner(tool, a); };
  end();
  await running; await resume;
  assert.equal(atSend, 1);
  assert.deepEqual(h.ran, ["rebalance_position", "close_position"]);
  assert.equal(h.html.filter((t) => /stopped half-way/.test(t)).length, 1);
  assert.deepEqual([S.getTrackedPosition(P).closed, /^Trailing TP/.test(S.getTrackedPosition(P).close_reason)], [true, true]);
});

test("a HOLD set while it waits stops it, also when the HOLD was released again before its turn", async () => {
  const { P, end, running, marker } = setup();
  await wait(50);
  const resume = I.__finish();
  await wait(150);
  S.setPositionHold(P, true);
  S.setPositionHold(P, false);
  assert.equal(marker() ?? null, null);
  end();
  await running; await resume;
  assert.deepEqual([h.ran, S.getTrackedPosition(P).closed === true, h.html.length], [["rebalance_position"], false, 0]);
});

test("a resume that is not sent because the position is held for another close is not counted", async () => {
  const { P, end, running, marker } = setup();
  await wait(50);
  const other = executeTool("close_position", { position_address: P, reason: "operator" }, { operatorOverride: true });
  await I.__finish();
  assert.equal(marker().attempts, 0);
  end();
  await running; await other;
  assert.deepEqual(h.ran, ["rebalance_position", "close_position"]);
});
