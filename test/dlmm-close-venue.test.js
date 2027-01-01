// The DLMM close beside the DLMM Pro dispatch (plan 21): what the two venues share in closePosition must
// still do its work for a DLMM position. test/dlmm-pro-off.test.js compares reads, rules and texts with the
// commit before, but sends no close; the callbacks of a close in several transactions are also in
// test/wide-range-close.test.js.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { loadBot, createPosition, MINT } from "./wide-close-harness.js";

const bot = await loadBot({ solMode: true, stopLossPct: -15, adoptedProfitGraceMinutes: 0, dlmmProMode: process.env.PRO_MODE || "manage" });
const { S } = bot;
after(() => setTimeout(() => process.exit(process.exitCode ?? 0), 50).unref());
const close = (sim, args = {}) => bot.executor.executeTool("close_position", { position_address: sim.position, reason: "Stop loss: x", urgent: true, ...args });
const urls = [];
const totals = (sol) => ({ total: { sol: String(sol), usd: String(sol * 100) } });
/** Meteora's closed list: `row` for the position, after `misses` answers without it. */
function meteora(position, row, misses = 0) {
  urls.length = 0;
  globalThis.fetch = async (url) => {
    const u = String(url); urls.push(u);
    if (!/dlmm\.datapi\.meteora\.ag\/positions\/.*status=closed/.test(u)) throw new Error("offline");
    return new Response(JSON.stringify({ positions: misses-- > 0 ? [] : [{ positionAddress: position, ...row }] }));
  };
}

test("a DLMM close is booked from DLMM's closed record, never from the Pro API", async () => {
  for (const misses of [0, 2]) {
    const sim = createPosition(bot, { lower: 0, upper: 60 });
    meteora(sim.position, { pnlSol: "-0.3", pnlUsd: "-30", pnlSolPctChange: "-15", pnlPctChange: "-15", allTimeDeposits: totals(2), allTimeWithdrawals: totals(1.68), allTimeFees: totals(0.02) }, misses);
    const r = await close(sim, { urgent: false });
    assert.equal(r.success, true, r.error);
    const rec = bot.lessons.getAllPerformance().find((p) => p.position === sim.position);
    assert.equal(rec.pnl_source, "closed_api");
    assert.ok(Math.abs(rec.pnl_sol + 0.3) < 1e-9, `${rec.pnl_sol}`);
    assert.equal(rec.venue, undefined);
    assert.ok(!urls.some((u) => /dlmm-pro/.test(u)));
    assert.deepEqual(sim.sent.map((s) => s.label), ["close:removeLiquidity"]);
    assert.equal(sim.swaps[0].input_mint, MINT);
  }
});

test("several transactions: each landed one is noted, and HOLD set in between stops the rest", async () => {
  const sim = createPosition(bot, { lower: 0, upper: 249 });
  meteora(sim.position, {});
  const real = globalThis.__WC.sendAndConfirmWithRetry;
  const noted = [];
  globalThis.__WC.sendAndConfirmWithRetry = async (...a) => {
    noted.push(S.getTrackedPosition(sim.position).close_in_progress?.landed ?? 0);
    const out = await real(...a);
    if (noted.length === 2) S.setPositionHold(sim.position, true, "operator");
    return out;
  };
  const r = await close(sim);
  assert.equal(r.success, false);
  assert.deepEqual(noted, [0, 1], "the first was noted before the second was sent; no third");
  assert.equal(S.getTrackedPosition(sim.position).closed, false);
});
