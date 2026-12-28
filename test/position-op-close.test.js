// A close beside a pending fee claim, through the real executor and the real closePosition / claimFees
// (test/wide-close-harness.js): it is sent and the position closes, whoever asked for it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadBot, createPosition } from "./wide-close-harness.js";

const realTimeout = globalThis.setTimeout;
const bot = await loadBot({ solMode: true, stopLossPct: -15 });
const harnessTimeout = globalThis.setTimeout; // every wait ≤ 5 ms
const { executeTool } = bot.executor;
bot.config.management.autoSwapAfterClaim = false;
const pause = (ms) => new Promise((r) => realTimeout(r, ms));

/** A position whose fee claim stays pending until release(). */
function withClaim() {
  const sim = createPosition(bot, { lower: 0, upper: 60 });
  const wc = globalThis.__WC, { sendAndConfirmWithRetry: send, getPool } = wc;
  const gate = new Promise((r) => { sim.release = r; });
  sim.order = [];
  wc.getPool = async () => Object.assign(await getPool(), { claimSwapFee: async () => [{ claim: 1 }] });
  wc.sendAndConfirmWithRetry = async (c, tx, s, label, ...rest) => {
    sim.order.push(label);
    if (label === "claim:fees") { await gate; sim.order.push("claim landed"); return { txHash: "claimtx", fee: 5000 }; }
    return send(c, tx, s, label, ...rest);
  };
  return sim;
}
const now = () => new Date().toISOString();
const CASES = [
  ["an urgent stop loss of the poller", { reason: "Stop loss: PnL -16% <= -15%", urgent: true }, undefined, null],
  ["a calm trailing close", { reason: "Trailing TP: x" }, undefined, null],
  ["an operator close", { reason: "manual close (dashboard)" }, { operatorOverride: true }, null],
  ["an operator close of a held position", { reason: "manual close (/close)" }, { operatorOverride: true }, (sim) => bot.S.setPositionHold(sim.position, true, "op")],
  ["a rule that overrides HOLD", { reason: "Flow guard: x", urgent: true, hold_override: "flow_guard" }, undefined, (sim) => {
    bot.S.setPositionHold(sim.position, true, "op");
    bot.S.getTrackedPosition(sim.position).flow_guard = { armed_at: now(), confirmed_at: now(), params: {}, streaks: {} };
  }],
];

for (const [name, args, ctx, prepare] of CASES) {
  test(`${name}: waits for the claim, then closes`, async () => {
    globalThis.setTimeout = (fn, ms, ...a) => realTimeout(fn, ms >= 20_000 ? 4_000 : Math.min(ms ?? 0, 5), ...a);
    try {
      const sim = withClaim();
      prepare?.(sim);
      const claim = executeTool("claim_fees", { position_address: sim.position });
      await pause(40);
      const close = executeTool("close_position", { position_address: sim.position, ...args }, ctx);
      await pause(120);
      assert.deepEqual(sim.order, ["claim:fees"], "nothing sent beside the claim yet");
      sim.release();
      assert.equal((await claim).success, true);
      const res = await close;
      assert.equal(res.success, true, JSON.stringify(res));
      assert.equal(sim.closed, true);
      assert.deepEqual(sim.order.slice(0, 2), ["claim:fees", "claim landed"]);
      assert.equal(bot.dlmm.positionOperationInFlight(sim.position), null);
    } finally { globalThis.setTimeout = harnessTimeout; }
  });

  test(`${name}: a claim that hangs does not block it`, async () => {
    const sim = withClaim();
    prepare?.(sim);
    const claim = executeTool("claim_fees", { position_address: sim.position });
    await pause(40);
    const res = await executeTool("close_position", { position_address: sim.position, ...args }, ctx); // the bound is 5 ms here
    assert.equal(res.success, true, JSON.stringify(res));
    assert.equal(sim.closed, true);
    assert.ok(!sim.order.includes("claim landed"));
    sim.release();
    await claim;
    assert.equal(bot.dlmm.positionOperationInFlight(sim.position), null);
  });
}
