// The poller's part of a half-finished close, with the real functions of index.js, over 240 ticks: a
// rate-limited close is in back-off longer than the marker waits, and must cost no tick, no counted try
// and no message until it is really sent. No network, no key, no transaction.
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { hookTree } from "./straddle-sim-harness.js";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
Object.assign(process.env, { OPENAI_API_KEY: "mock", PERSIST_BACKEND: "json", DRY_RUN: "false", TELEGRAM_BOT_TOKEN: "", LLM_BASE_URL: "http://127.0.0.1:1/v1", RPC_URL: "http://127.0.0.1:9" });
const realNow = Date.now.bind(Date);
let offset = 0;
Date.now = () => realNow() + offset;
globalThis.fetch = async () => { throw new Error("offline"); };
const html = [];
globalThis.__CR = { sendHTML: async (t) => { html.push(t); }, executeTool: (...a) => tool(...a) };
let tool = null;
const redirect = (name) => (s) => {
  const head = `export async function ${name}(`;
  if (!s.includes(head)) throw new Error(`${head} not found`);
  return s.replace(head, `export async function ${name}(...__a) { return globalThis.__CR.${name}(...__a); }\nasync function __orig_${name}(`);
};
hookTree(ROOT, {
  "index.js": (s) => `${s}\nexport { finishHalfClosed as __finish, executeManagementActions as __execute };\n`,
  "telegram.js": redirect("sendHTML"),
  "tools/executor.js": redirect("executeTool"),
});
const S = await import(pathToFileURL(path.join(ROOT, "state.js")).href);
await S.ensureStateInitialized();
const I = await import(pathToFileURL(path.join(ROOT, "index.js")).href);

const REASON = "stop loss: PnL -15.20% <= -15%";
let id = 0;
async function replay(error, { ticks = 240, landsAt = Infinity } = {}) {
  const P = `1111111111111111111111111111111${"23456789"[id++]}`;
  S.trackPosition({ position: P, pool: "pool", pool_name: "WR-SOL", strategy: "spot", bin_range: { min: 0, max: 150 }, amount_sol: 2, base_mint: "m", bin_step: 100, active_bin: 150 });
  html.length = 0;
  let sends = 0;
  tool = async () => {
    sends++;
    if (sends > landsAt) { S.recordClose(P, REASON); return { success: true }; }
    S.noteCloseProgress(P, { callStartedMs: Date.now(), reason: REASON, urgent: true, landed: 1, total: 3 });
    return { success: false, error };
  };
  await I.__execute([{ position: P, pool: "pool", pair: "WR-SOL" }], new Map([[P, { action: "CLOSE", rule: "stop_loss", family: "stop_loss", reason: REASON, urgent: true }]]), {});
  const at = [];
  let idleWork = 0;
  for (let i = 1; i <= ticks; i++) {
    offset += 5000;
    const [before, events] = [sends, S.getTrackedPosition(P).close_in_progress?.resume_at];
    await I.__finish();
    if (sends > before) at.push(i * 5);
    else if (S.getTrackedPosition(P).close_in_progress?.resume_at !== events) idleWork++; // took the close up without sending it
  }
  return { P, pos: S.getTrackedPosition(P), sends, resumed: sends - 1, idleWork, at };
}

test("rate-limited: tries = sends, no tick taken up in the back-off, first line when it is sent, one more after 30 minutes", async () => {
  const r = await replay("RPC 429 Too Many Requests", { ticks: 480 });
  assert.equal(r.idleWork, 0);
  assert.equal(r.pos.close_in_progress.attempts, r.resumed);
  assert.deepEqual(r.at.slice(0, 4), [30, 90, 210, 450], "30 s, then 60, 120, 240 …: the back-off, not the marker, sets the pace");
  assert.equal(html.length, 2);
  assert.match(html[0], /stopped half-way/); assert.match(html[1], /still not finished.*[\s\S]*Last error: RPC rate limit/);
  assert.doesNotMatch(html[1], /429/);
  S.recordClose(r.P, "test");
});

test("another error: 5, 15, 30, 60, 120 s apart; finished with the stored reason", async () => {
  const r = await replay("block height exceeded", { landsAt: 5 });
  assert.deepEqual(r.at, [5, 20, 50, 110, 230]);
  assert.equal(r.idleWork, 0);
  assert.deepEqual([r.pos.closed, r.pos.close_reason, r.sends], [true, REASON, 6]);
  assert.equal(html.length, 1);
  const again = await replay("block height exceeded", { ticks: 300 });
  assert.equal(again.pos.close_in_progress.attempts, again.resumed);
  assert.equal(html.length, 2, "after ten tries, not again within the hour");
});
