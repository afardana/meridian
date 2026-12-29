// tools/executor.js with exitRulesAlwaysOn = enforce: what happens between a tool's wait and its work.
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

Object.assign(process.env, { PERSIST_BACKEND: "json", DRY_RUN: "false", RPC_URL: "http://127.0.0.1:9", TELEGRAM_BOT_TOKEN: "", OPENAI_API_KEY: "x" });
delete process.env.WALLET_PRIVATE_KEY;
if (!process.env.MERIDIAN_DATA_DIR) throw new Error("run through scripts/run-tests.js");
fs.writeFileSync(path.join(process.env.MERIDIAN_DATA_DIR, "user-config.json"), JSON.stringify({ exitRulesAlwaysOn: "enforce", positionAgentMode: "on" }));
globalThis.fetch = async () => { throw new Error("offline"); };
const url = (f) => new URL(`../${f}`, import.meta.url).href;
const h = globalThis.__h = { ran: [], work: async () => ({ success: true }), idle: async () => {} };
const swap = (s, a, b) => { if (!s.includes(a)) throw new Error(`hook: ${a}`); return s.replace(a, () => b); };
const edits = {
  [url("tools/executor.js")]: (s) => swap(s, "async function executeToolInner(", "async function executeToolInner(tool, a) { globalThis.__h.ran.push([tool, a.position_address ?? a.pool_address]); return globalThis.__h.work(tool, a); }\nasync function __inner("),
  [url("tools/dlmm.js")]: (s) => swap(s, "export function waitForPositionReadsIdle(", "export async function waitForPositionReadsIdle() { return globalThis.__h.idle(); }\nfunction __wait("),
};
registerHooks({ load(u, c, n) { const r = n(u, c); return edits[u] ? { ...r, source: edits[u](String(r.source)) } : r; } });
const { executeTool } = await import(url("tools/executor.js"));
const T = await import(url("tx-activity.js"));
const S = await import(url("state.js"));
const { createCloseRunner } = await import(url("close-runner.js"));
const { holdOverrideActive } = await import(url("hold-override.js"));
const { config } = await import(url("config.js"));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
for (const [position, mint] of [["P1", "M"], ["P2", "M"]]) S.trackPosition({ position, pool: `pool${position}`, pool_name: `${position}-SOL`, strategy: "spot", bin_range: { min: 0, max: 9 }, amount_sol: 1, base_mint: mint });

test("what the caller asks when the turn has come: a changed position is not closed, an unchanged one is", async () => {
  let release, now = null;
  h.work = (tool, a) => (a.position_address === "P1" ? new Promise((r) => { release = () => r({ success: true }); }) : Promise.resolve({ success: true }));
  const first = executeTool("close_position", { position_address: "P1" });
  const second = executeTool("close_position", { position_address: "P2" }, { atTurn: () => now });
  await wait(250);
  assert.deepEqual(h.ran, [["close_position", "P1"]]);
  now = "the position has changed since the question";
  release();
  await first;
  const r = await second;
  assert.deepEqual([r.success, r.blocked, r.error], [false, true, now]);
  assert.equal(h.ran.length, 1);
  assert.equal((await executeTool("close_position", { position_address: "P2" }, { atTurn: () => null })).success, true);
});

test("the agent's HOLD stamp: 100 s in the queue do not void it, a change of the position does", async () => {
  const row = S.getTrackedPosition("P2");
  Object.assign(row, { hold_mode: true, agent_seq: 4 });
  let skew = 0;
  const now = () => Date.now() + skew;
  const runner = createCloseRunner({
    now, mgmt: () => config.management, hooks: {}, getRow: S.getTrackedPosition, updateFields: (a, fn) => { const p = fn(S.getTrackedPosition(a)); for (const [k, v] of Object.entries(p)) if (v === undefined) delete S.getTrackedPosition(a)[k]; else S.getTrackedPosition(a)[k] = v; },
  });
  const open = () => holdOverrideActive(row, config.management, "position_agent", now());
  await runner.withStamp("P2", {}, "d1", async (exit) => {
    assert.equal(exit.hold_override, "position_agent");
    assert.equal(open(), true);
    skew += 100_000;
    assert.equal(open(), false, "the old stamp has run out");
    assert.equal(runner.restamp("P2"), null);
    assert.equal(open(), true);
    row.agent_seq += 1; // a note, a straddle, HOLD …
    assert.match(runner.restamp("P2"), /changed/);
    assert.equal(open(), false);
  });
  assert.equal(row.agent_stamp, undefined);
  assert.match(runner.restamp("P2"), /changed/, "no stamp, no close");
});

test("a deploy counts as in flight while it waits for the position read, and does not start once the shutdown has begun", async () => {
  h.ran.length = 0;
  let idle;
  h.idle = () => new Promise((r) => { idle = r; });
  const p = executeTool("deploy_position", { pool_address: "pool" });
  await wait(50);
  assert.equal(T.txInFlight(), true, "the shutdown waits for it");
  T.startDraining();
  idle();
  assert.match((await p).error, /shutting down/);
  assert.deepEqual(h.ran, []);
  assert.equal(T.txInFlight(), false);
  setTimeout(() => process.exit(process.exitCode ?? 0), 100).unref();
});
