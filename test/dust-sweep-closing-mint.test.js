// S4 (2026-12-28): a dashboard or Telegram close, or a latched exit of the position agent, can overlap a management
// cycle's dust sweep. Driven on the real executor, closePosition and sweeper (test/wide-close-harness.js).
import { loadBot, createPosition, MINT } from "./wide-close-harness.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const bot = await loadBot({ solMode: true, stopLossPct: -15, dustSweepEnabled: true });
const { executeTool, sweepWalletDust } = bot.executor;
const { isMintClosing } = await import("../mint-reservation.js");
const { getAllPerformance } = bot.lessons;
const until = async (ok) => { for (let i = 0; i < 2_000 && !ok(); i++) await new Promise((r) => setImmediate(r)); assert.ok(ok()); };

/** The sweep starts when the close has landed and is booked, before its own swap (the closed-PnL read hangs there). */
async function overlap(sweepArgs, reason = "Stop loss: PnL -16% <= -15%", ctx = undefined) {
  const sim = createPosition(bot, { lower: 0, upper: 9 }); // $10 of base tokens come back
  let release;
  const gate = new Promise((r) => { release = r; });
  const offline = globalThis.fetch;
  globalThis.fetch = async () => { if (sim.closed) await gate; throw new Error("offline"); };
  try {
    const close = executeTool("close_position", { position_address: sim.position, reason, urgent: !ctx }, ctx);
    await until(() => bot.S.getTrackedPosition(sim.position).closed === true);
    assert.equal(isMintClosing(MINT), true);
    const swept = await sweepWalletDust(...sweepArgs);
    const bySweeper = sim.swaps.length;
    release();
    const res = await close;
    assert.equal(res.success, true);
    assert.equal(isMintClosing(MINT), false);
    return { swept: swept.swept.length, bySweeper, swaps: sim.swaps.length, record: getAllPerformance().filter((r) => r.position === sim.position).at(-1), result: res };
  } finally { globalThis.fetch = offline; }
}

test("without the check the sweeper takes the remainder and the record has no exit swap; with it the close sells it", async () => {
  const bad = await overlap([]);
  assert.deepEqual([bad.swept, bad.bySweeper, bad.swaps], [1, 1, 1]);
  assert.equal(bad.record.exit_swap ?? null, null);
  const good = await overlap([{ skipMint: isMintClosing }]);
  assert.deepEqual([good.swept, good.bySweeper, good.swaps], [0, 0, 1]);
  assert.ok(good.record.exit_swap);
  const dashboard = await overlap([{ skipMint: isMintClosing }], "manual close (dashboard)", { operatorOverride: true });
  assert.deepEqual([dashboard.swept, dashboard.bySweeper, dashboard.swaps, !!dashboard.record.exit_swap], [0, 0, 1, true]);
});

test("the next sweep sells what a finished close left; a close that throws leaves no mark", async () => {
  const sim = createPosition(bot, { lower: 0, upper: 9 });
  await executeTool("close_position", { position_address: sim.position, reason: "x", skip_swap: true });
  assert.equal(sim.base, 10);
  assert.equal((await sweepWalletDust({ skipMint: isMintClosing })).swept.length, 1);
  const bad = createPosition(bot, { lower: 0, upper: 9, send: Array(9).fill(new Error("boom")) });
  await executeTool("close_position", { position_address: bad.position, reason: "x" });
  assert.equal(isMintClosing(MINT), false);
});

test("the check is asked again right before the token account is closed", async () => {
  const sim = createPosition(bot, { lower: 0, upper: 9 });
  await executeTool("close_position", { position_address: sim.position, reason: "x", skip_swap: true });
  for (const r of bot.S.getTrackedPositions(true)) bot.S.recordClose(r.position, "test"); // a token of an open position is never dust
  const asked = [];
  const swept = await sweepWalletDust({ skipMint: (m) => { asked.push(sim.base); return sim.base === 0; } }); // a close of the token begins during the sale
  assert.equal(swept.swept.length, 1);
  assert.ok(asked.includes(10) && asked.includes(0), JSON.stringify(asked));
  const src = fs.readFileSync(new URL("../tools/executor.js", import.meta.url), "utf8");
  assert.match(src, /if \(!skipMint\(t\.mint\)\) await closeEmptyTokenAccount\(t\.mint\);/);
  assert.match(src, /for \(const e of batch\) \{\n\s+if \(skipMint\(e\.mint\)\) continue;[^\n]*\n\s+const res = await closeEmptyTokenAccount\(e\.mint\);/);
});

test("index.js: every sweep has the check, whatever the agent's mode", () => {
  assert.equal(bot.config.management.positionAgentMode ?? "off", "off", "the cases above ran with the agent off");
  const src = fs.readFileSync(new URL("../index.js", import.meta.url), "utf8");
  assert.deepEqual(src.match(/sweepWalletDust\([^\n]*?\);/g), ["sweepWalletDust({ skipMint: isMintClosing });"]);
});
