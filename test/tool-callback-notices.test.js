// The model's tool lines carry names (2026-12-28); the deploy, close and swap messages are still sent. Runs the
// callbacks of index.js as they are written there against the real telegram.js, beside the same callbacks without
// a name (as before that change), and compares every message that was sent.
process.env.TELEGRAM_BOT_TOKEN = "1:x";
process.env.TELEGRAM_CHAT_ID = "5";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

let calls = [], id = 0;
globalThis.fetch = async (u, o) => {
  const b = JSON.parse(o?.body || "{}");
  calls.push([String(u).split("/").pop(), String(b.text || "")]);
  return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: ++id } }), text: async () => "{}" };
};
const T = await import("../telegram.js");
const src = fs.readFileSync(path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), "index.js"), "utf8");
/** The two callbacks that follow `marker` in index.js, as source. */
function callbacks(marker) {
  const seg = src.slice(src.indexOf(marker));
  const m = /onToolStart: (async \([\s\S]*?\n\s+\}),\n\s+onToolFinish: (async \([\s\S]*?\n\s+\}),\n/.exec(seg);
  assert.ok(m, marker);
  return m.slice(1, 3);
}
const POS = "PosPosPosPosPosPosPosPosPosPosPosPos", POOL = "POOL1";
const SITES = {
  "a screening cycle that deploys": { marker: "defaultRangeDeploys: true", tool: "deploy_position", args: { pool_address: POOL, amount_y: 0.4 }, notify: () => T.notifyDeploy({ pair: "HEDWIG-SOL", amountSol: 0.4, position: POS, pool: POOL, tx: "tx" }), want: /^🚀/ },
  "a close by the management model": { marker: "After evaluating, write a brief one-line result per position.", tool: "close_position", args: { position_address: POS }, notify: async () => { await T.notifyClose({ pair: "HEDWIG-SOL", pnlSol: 0.01, pnlPct: 1, deployedSol: 1, position: POS, reason: "x", tx: "t" }); await T.notifySwap({ inputSymbol: "HEDWIG", outputSymbol: "SOL", amountIn: 1, amountOut: 1, tx: "s" }); }, want: /^🏁/ },
  "a deploy asked for in the chat": { marker: "const agentRole = chatRole(text);", tool: "deploy_position", args: { pool_address: POOL, pool_name: "HEDWIG-SOL", amount_y: 0.4 }, notify: () => T.notifyDeploy({ pair: "HEDWIG-SOL", amountSol: 0.4, position: POS, pool: POOL, tx: "tx" }), want: /^🚀/ },
};

/** Runs `promise` to its end on the controlled clock: the bubble's 3 s edit throttle passes at once. */
async function settle(t, promise) {
  let done = false;
  const tracked = promise.finally(() => { done = true; });
  for (let i = 0; !done && i < 100; i++) { await new Promise((r) => setImmediate(r)); t.mock.timers.tick(100); }
  assert.ok(done, "did not settle within 10 s of clock time");
  return tracked;
}

async function run(t, site, named) {
  calls = [];
  const [start, finish] = callbacks(site.marker);
  const liveMessage = await T.createLiveMessage("🔍 Cycle", "Evaluating", false);
  const scope = { liveMessage, passing: [{ pool: { pool: POOL, name: "HEDWIG-SOL" } }], actionPositions: [{ position: POS, pair: "HEDWIG-SOL" }], TX_TOOLS: new Set(["deploy_position", "close_position"]), STATE_CHANGING_TOOLS: new Set(["close_position"]), screenPollPhase() {}, markStateChanged() {}, cycle: {} };
  const make = (code) => new Function(...Object.keys(scope), `let deployAttempted, attemptedPool, deploySucceeded, deployedThisCycle, deployedPoolName; return ${code};`)(...Object.values(scope));
  const args = named ? site.args : undefined;
  await make(start)({ name: site.tool, args, step: 0 });
  await site.notify(); // inside executeTool
  await make(finish)({ name: site.tool, args, result: { success: true }, success: true });
  await settle(t, liveMessage.finalize("report"));
  return [...calls];
}

for (const [name, site] of Object.entries(SITES)) {
  test(`${name}: the same messages are sent as without a name`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
    const before = await run(t, site, false);
    const after = await run(t, site, true);
    const sent = (list) => list.filter(([m]) => m === "sendMessage");
    assert.ok(sent(before).some(([, x]) => site.want.test(x)), JSON.stringify(before));
    for (const list of [before, after]) assert.match(list.at(-1).join(" "), /^editMessageText [\s\S]*report$/, JSON.stringify(list));
    assert.deepEqual(sent(after), sent(before));
    assert.deepEqual(after.map(([m]) => m), before.map(([m]) => m));
  });
}

test("the line itself names the pool or position, and the model's words are not in it", async () => {
  assert.match(T.formatToolStart("deploy_position", { poolName: "HEDWIG-SOL", covers: false }), /to <b>HEDWIG-SOL<\/b>/);
  assert.doesNotMatch(src, /input\?\.reason, covers|detail: input/);
  assert.equal((src.match(/onTool(Start|Finish): async \(\{ name, args: input/g) || []).length, 6);
  assert.equal((src.match(/covers: false/g) || []).length, 6);
});

test("a close the bot itself shows in the bubble is still not announced twice", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  calls = [];
  const live = await T.createLiveMessage("🔄 Management", "x", false);
  await live.toolStart("close_position", { pair: "HEDWIG-SOL", key: `close:${POS}` });
  await T.notifyClose({ pair: "HEDWIG-SOL", pnlSol: 0, pnlPct: 0, position: POS });
  assert.equal(calls.filter(([, t]) => /^🏁/.test(t)).length, 0);
  await settle(t, live.finalize("done"));
});
