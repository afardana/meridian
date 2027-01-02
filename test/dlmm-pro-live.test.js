// DLMM Pro positions through the live code (plan 21, release B): the real read, adoption, rules, close
// and records over the in-memory chain of test/pro-harness.js.
import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import * as H from "./pro-harness.js";

const { world, POOL, SOL } = H;
const HOUR = 3_600_000;
const START = Date.now();
const bot = await H.loadProBot({
  dlmmProMode: "manage", dlmmProHoldOpenedBefore: new Date(START - 10 * HOUR).toISOString(),
  stopLossPct: -22.5, trailingTriggerPct: 2.1, trailingDropPct: 1, takeProfitPct: 45, youngStopEnabled: true, youngStopPct: -10, youngStopMaxAgeHours: 24,
  outOfRangeWaitMinutesBelow: 60, outOfRangeWaitMinutesAbove: 720, outOfRangeBinsToCloseUnfilled: 25, outOfRangeBinsToClose: 50, roundTripHarvestEnabled: true, roundTripFrozenTicks: 4,
  adoptedProfitGraceMinutes: 0, minFeePerTvl24h: 1, closeAuditEnabled: false, minClaimAmount: 5, degenLaneMode: "off", trailRereadShadowMode: "shadow",
});
const { S, I, dlmm, pnl, config, mint } = bot;
const ROWS = await import("../venues/dlmm-pro/rows.js");
const { getAllPerformance } = bot.lessons;
after(() => setTimeout(() => process.exit(process.exitCode ?? 0), 100).unref());

const X_MAX = 375435.031654; // tokens of the fixture's range once the price is under it
const SUP = 1.0001 ** (-49920 / 2), SLO = 1.0001 ** (-54784 / 2), L = 112401183767;
/** SOL value of the fixture's range at a price. */
function valueAt(price) {
  const s = Math.min(SUP, Math.max(SLO, Math.sqrt(price * 1e3)));
  return ((L * (1 / s - 1 / SUP)) / 1e6) * price + (L * (s - SLO)) / 1e9;
}
function priceFor(value) { let lo = 1e-7, hi = 1; for (let i = 0; i < 200; i++) { const m = Math.sqrt(lo * hi); if (valueAt(m) < value) lo = m; else hi = m; } return hi; }
const atPnl = (pct, deposits = 2) => H.setPrice(priceFor(deposits * (1 + pct / 100)));
const MAX_VALUE = valueAt(1);

beforeEach(() => {
  for (const t of S.getTrackedPositions(true)) S.recordClose(t.position, "test over");
  world.records.clear();
  for (const p of world.opened.splice(0)) { world.accounts.delete(p.position); world.accounts.delete(p.nft); }
  Object.assign(world, { rpcDown: false, apiDown: false, apiHangs: false, rpcDelayMs: 0, tokenUsd: null, sims: null, sendStep: null, answer: null, dlmm: null, poolRow: {}, proceeds: 1000 });
  world.sent.length = world.swaps.length = world.messages.length = world.calls.length = world.urls.length = 0;
  world.tokens.set(mint, 0);
  world.slot += 100;
  ROWS.resetProRowsForTests(); pnl.resetProReadForTests(); pnl.resetMeteoraCacheForTests();
  bot.setSolPriceUsd(world.solUsd);
  H.setPrice(5e-6);
});

const discover = async () => (await dlmm.getMyPositions({ force: true, silent: true, discovery: true, persist: false }));
const read = async () => (await dlmm.getMyPositions({ force: true, silent: true })).positions;
const rowOf = async (p) => (await read()).find((r) => r.position === p.position);
async function adopt(p, over = {}) {
  const row = (await discover()).positions.find((r) => r.position === p.position);
  assert.ok(row, "discovered");
  assert.equal(S.adoptOrphanPosition(row, { reason: "poller auto-adoption (manual deploy)" }), true);
  const t = S.getTrackedPosition(p.position);
  Object.assign(t, over);
  await tick(); await tick(); // two valid readings arm the management
  return t;
}
let wiggle = 0;
/** One poller tick: the real read and the real per-position step; the price moves a hair so that every reading is a new one. */
async function tick({ seconds = 5 } = {}) {
  world.skew += seconds * 1000;
  world.slot += 10;
  H.setPrice(world.price * (1 + (++wiggle % 2 ? 2e-4 : -2e-4)));
  const result = await dlmm.getMyPositions({ force: true, silent: true });
  for (const r of result.positions) await I.__step(r, { confirmTicks: 2, screenFirstTick: false, tickReadSlots: { slot: null, slotMax: null, endpoint: null } });
  return result.positions;
}
const closes = () => world.sent.filter((s) => s.label.startsWith("close:"));
const recordOf = (p) => getAllPerformance().find((r) => r.position === p.position);

test("adoption: open before the key = on hold in the same write, and no rule acts at -24 %", async () => {
  const p = H.openPosition({ createdMs: START - 20 * HOUR });
  atPnl(-24);
  const t = await adopt(p);
  assert.deepEqual([t.venue, t.nft_mint, t.hold_mode, t.adopted], ["dlmm_pro", p.nftMint, true, true]);
  assert.match(t.hold_reason, /already open/);
  for (let i = 0; i < 6; i++) await tick();
  assert.equal(t.closed, false);
  assert.equal(closes().length, 0);
  assert.ok(Math.abs((await rowOf(p)).pnl_pct + 24) < 0.1);
  assert.ok(t.hold_peak_pnl_pct < -20, "the held high starts at the first reading, not at 0");
  const { proAdoptionNote } = await import("../venues/dlmm-pro/texts.js");
  assert.match(proAdoptionNote(t, config.management), /ON HOLD: it was already open/);

  // the operator's release is final: also when the row is lost and adopted again
  S.setPositionHold(p.position, false);
  S.recordClose(p.position, "false close");
  S.adoptOrphanPosition((await discover()).positions.find((r) => r.position === p.position), { reason: "reconciliation" });
  assert.deepEqual([t.closed, t.hold_mode], [false, false]);
});

test("auto-hold: unknown creation time holds, a time that is not one holds, no key does not", async () => {
  const { proHoldReason } = await import("../venues/dlmm-pro/venue.js");
  const row = { venue: "dlmm_pro", venue_created_ms: START };
  const before = (v) => ({ dlmmProHoldOpenedBefore: v });
  assert.equal(proHoldReason(row, before(new Date(START - 1).toISOString())), null);
  assert.match(proHoldReason(row, before(new Date(START + 1).toISOString())), /already open/);
  assert.match(proHoldReason({ ...row, venue_created_ms: null }, before("2027-01-01T00:00:00Z")), /unknown/);
  assert.match(proHoldReason(row, before("tomorrow")), /not a valid time/);
  assert.equal(proHoldReason(row, {}), null);
  assert.equal(proHoldReason({ venue_created_ms: null }, before("2030-01-01T00:00:00Z")), null, "never a DLMM row");

  const p = H.openPosition({ createdMs: START - 20 * HOUR, record: null }); // Meteora has no row yet: its first transaction counts
  assert.equal((await discover()).positions[0].venue_created_ms, Math.floor(p.createdMs / 1000) * 1000);
  const q = H.openPosition({ record: null });
  world.sigTimes.delete(q.position);
  assert.equal((await discover()).positions.find((r) => r.position === q.position).venue_created_ms, null);
});

test("stop loss: closed through the Pro path, tokens sold, recorded from Meteora's closed row", async () => {
  const p = H.openPosition();
  atPnl(-10);
  const t = await adopt(p);
  assert.equal(t.hold_mode, false);
  await tick();
  assert.equal(closes().length, 0);
  atPnl(-24);
  H.setRecord(p, { deposits: 2, withdrawals: 1.5, fees: 0.02, closed: false });
  H.setRecord(p, { deposits: 2 });
  const before = world.sendStep;
  world.sendStep = (n, names) => { if (names.some((x) => /ClosePosition/.test(x))) H.setRecord(p, { deposits: 2, withdrawals: 1.5, fees: 0.02, closed: true }); };
  await tick(); await tick();
  world.sendStep = before;
  assert.equal(t.closed, true);
  assert.equal(closes().length, 1);
  assert.equal(closes()[0].label, "close:dlmmPro");
  assert.ok(closes()[0].names.some((n) => /^RemoveLiquidity/.test(n)) && closes()[0].names.some((n) => /^ClosePosition/.test(n)));
  assert.equal(world.swaps.length, 1);
  assert.deepEqual([world.swaps[0].input_mint, world.swaps[0].sold], [mint, 1000]);
  const r = recordOf(p);
  assert.match(r.close_reason, /stop loss/i);
  assert.deepEqual([r.venue, r.nft_mint, r.exit_family, r.owner, r.pnl_source], ["dlmm_pro", p.nftMint, "stop_loss", "operator", "closed_api"]);
  assert.ok(Math.abs(r.pnl_sol + 0.48) < 1e-9, `${r.pnl_sol}`);
  assert.ok(r.price_range.lower > 4e-6 && r.price_range.upper < 7e-6);
  assert.ok(r.exit_swap?.sol_received > 0);
  assert.ok(!world.urls.some((u) => u.startsWith("https://dlmm.datapi")), "no DLMM request for a Pro position");
});

test("trailing take profit, take profit and the young-token stop act", async () => {
  const d = MAX_VALUE / 1.5;
  const p = H.openPosition({ record: { deposits: d } });
  atPnl(5, d);
  const t = await adopt(p);
  await tick(); await tick();
  assert.equal(t.trailing_active, true);
  atPnl(3, d);
  await tick(); await tick();
  assert.equal(t.closed, true); assert.match(t.close_reason, /trailing/i);

  const q = H.openPosition({ record: { deposits: d } });
  atPnl(10, d); const tq = await adopt(q);
  atPnl(46, d); await tick(); await tick(); await tick();
  assert.equal(tq.closed, true); assert.match(tq.close_reason, /take profit/i);

  const y = H.openPosition();
  atPnl(-5); const ty = await adopt(y, { token_age_hours_at_deploy: 3 });
  atPnl(-12); await tick(); await tick({ seconds: 20 }); await tick();
  assert.equal(ty.closed, true); assert.match(ty.close_reason, /young/i);
});

test("out of range: below after 60 min, a harvest goes to cash, an unfilled ladder is closed, a gap closes nothing", async () => {
  const p = H.openPosition({ record: { deposits: 1.6 } });
  H.setPrice(4.17e-6); // a hair under the lower edge: the same 1 % step
  const t = await adopt(p);
  const r = await rowOf(p);
  assert.deepEqual([r.in_range, r.side, r.active_bin, r.bins_outside], [false, "below", r.lower_bin - 1, 1]);
  await tick({ seconds: 50 * 60 }); await tick();
  assert.equal(t.closed, false);
  await tick({ seconds: 11 * 60 }); await tick();
  assert.equal(t.closed, true); assert.match(t.close_reason, /below/i);

  const h = H.openPosition({ record: { deposits: MAX_VALUE / 1.03 } });
  config.management.trailingTakeProfit = false;
  H.setPrice(6.7937e-6 * 1.08);
  const th = await adopt(h);
  for (let i = 0; i < 8 && !th.closed; i++) await tick({ seconds: 35 }); // above the range the value stands still
  config.management.trailingTakeProfit = true;
  assert.equal(th.closed, true); assert.match(th.close_reason, /round-trip|harvest/i);
  assert.ok(closes().every((c) => c.label === "close:dlmmPro"), "cash, no straddle");

  const u = H.openPosition({ record: { deposits: MAX_VALUE } });
  H.setPrice(6.7937e-6 * 1.01 ** 24); const tu = await adopt(u);
  await tick(); await tick();
  assert.equal(tu.closed, false);
  H.setPrice(6.7937e-6 * 1.01 ** 28); await tick(); await tick({ seconds: 35 });
  assert.equal(tu.closed, true); assert.match(tu.close_reason, /unfilled/i);

  const g = H.openPosition({ ranges: [[-54784, -53760, L], [-51200, -49920, L]], record: { deposits: 1 } });
  H.setPrice(1.0001 ** -52500 * 1e-3); const tg = await adopt(g);
  const rg = await rowOf(g);
  assert.deepEqual([rg.in_range, rg.side, rg.range_count], [false, "gap", 2]);
  assert.ok(rg.active_bin > rg.lower_bin && rg.active_bin < rg.upper_bin);
  Object.assign(config.management, { trailingTakeProfit: false, takeProfitPct: null, stopLossPct: null });
  for (let i = 0; i < 4; i++) await tick({ seconds: 3600 });
  Object.assign(config.management, { trailingTakeProfit: true, takeProfitPct: 45, stopLossPct: -22.5 });
  assert.equal(tg.closed, false);
});

test("the harvest never asks for a straddle; rebalance, straddle and the active-bin tool refuse in plain words", async () => {
  const p = H.openPosition();
  const t = await adopt(p);
  const { evaluateHarvestStraddle } = await import("../harvest-straddle.js");
  const e = evaluateHarvestStraddle({ tracked: t, cfg: config.management, trend: { confirmed: true } });
  assert.deepEqual([e.enforce, e.eligible], [false, false]); assert.match(e.reason, /DLMM Pro/);
  world.calls.length = 0;
  for (const r of [await dlmm.rebalancePosition({ position_address: p.position }), await dlmm.straddlePositionInPlace({ position_address: p.position }), await dlmm.rebalancePosition({ position_address: p.position, straddle: true })]) {
    assert.equal(r.success, false); assert.match(r.error, /not available for DLMM Pro/); assert.equal(r.position_intact, true);
  }
  await assert.rejects(dlmm.getActiveBin({ pool_address: POOL }), /DLMM Pro/);
  assert.deepEqual(world.calls, []);
});

test("claim: the Pro transaction, the label, the ledger and the after-claim price", async () => {
  const p = H.openPosition({ pending: [500_000_000n, 30_000_000n] });
  const t = await adopt(p);
  assert.equal((await rowOf(p)).unclaimed_fees_usd > 0.03, true);
  const r = await dlmm.claimFees({ position_address: p.position });
  assert.equal(r.success, true, r.error);
  assert.deepEqual([world.sent[0].label, r.base_mint], ["claim:dlmmPro", mint]);
  assert.ok(Math.abs(r.claim_ref_price_sol - world.price) < 1e-12);
  assert.ok(Math.abs(t.total_fees_claimed_sol - (0.03 + 500 * world.price)) < 1e-4);
  const row = await rowOf(p);
  assert.equal(row.unclaimed_fees_usd, 0);
  assert.ok(row.collected_fees_usd > 0.03, "the claimed fees stay in the PnL before Meteora shows them");
  assert.match((await dlmm.claimFees({ position_address: p.position })).error, /no unclaimed fees/);
});

test("claimed fees that Meteora's row shows before the bot books them are counted once: a claim, and a close that leaves the row open", async () => {
  const send = globalThis.__PRO.sendAndConfirmWithRetry;
  /** The transaction landed; before the bot hears of it the poller reads a row that has the fees. */
  const meteoraFirst = (p, fees) => { globalThis.__PRO.sendAndConfirmWithRetry = async (...a) => { const r = await send(...a); H.setRecord(p, { fees }); pnl.resetMeteoraCacheForTests(); ROWS.resetProRowsForTests(); pnl.resetProReadForTests(); await read(); seen = S.getTrackedPosition(p.position).total_fees_claimed_sol; return r; }; };
  let seen;
  try {
    const p = H.openPosition({ pending: [0n, 30_000_000n] });
    const t = await adopt(p);
    meteoraFirst(p, 0.03);
    const c = await dlmm.claimFees({ position_address: p.position });
    assert.deepEqual([c.success, seen], [true, 0.03], c.error);
    assert.ok(Math.abs(t.total_fees_claimed_sol - 0.03) < 1e-6, `${t.total_fees_claimed_sol}`);

    const q = H.openPosition({ pending: [0n, 20_000_000n] });
    const u = await adopt(q);
    world.sims = (names) => (names.some((n) => /^ClosePosition/.test(n)) ? { err: { InstructionError: [3, { Custom: 6053 }] }, logs: [] } : null);
    meteoraFirst(q, 0.02);
    const r = await bot.executor.executeTool("close_position", { position_address: q.position, reason: "Stop loss: x", urgent: true });
    assert.equal(r.partial, "position_left_open", r.error);
    assert.equal(seen, 0.02);
    assert.ok(Math.abs(u.total_fees_claimed_sol - 0.02) < 1e-6, `${u.total_fees_claimed_sol}`);
  } finally { globalThis.__PRO.sendAndConfirmWithRetry = send; }
});

test("Meteora's API down: the amounts come from chain, the last good record serves, a record without totals never counts as zero", async () => {
  const p = H.openPosition();
  atPnl(-10); const t = await adopt(p);
  world.apiDown = true;
  world.skew += 10 * 60_000;
  let r = await rowOf(p);
  assert.ok(Math.abs(r.pnl_pct + 10) < 0.1); assert.equal(r.pnl_management_ready, true);
  world.apiDown = false; world.skew += 10 * 60_000;
  world.records.get(p.position).all_time_withdrawals = null;
  r = await rowOf(p);
  assert.ok(Math.abs(r.pnl_pct + 10) < 0.1, `${r.pnl_pct}`);
  // never read a good one: no basis, not ready
  pnl.resetMeteoraCacheForTests(); t.amount_sol = null; t.initial_value_usd = null;
  r = await rowOf(p);
  assert.equal(r.pnl_management_ready, false); assert.equal(r.pnl_quality, "missing_deposits");
});

test("chain down, slow or an unknown layout: the row stays, no rule acts, it is never closed, one message", async () => {
  const p = H.openPosition();
  atPnl(-10); const t = await adopt(p);
  atPnl(-30);
  world.rpcDown = true;
  for (let i = 0; i < 4; i++) {
    const r = (await tick()).find((x) => x.position === p.position);
    assert.deepEqual([r.pnl_management_ready, r.pnl_quality, r.active_bin], [false, "unreadable", null]);
  }
  assert.equal(await pnl.isPositionAccountLive(p.position), null);
  await S.reconcileStateWithChain({ minAgeMinutes: 0 });
  assert.equal(t.closed, false); assert.equal(closes().length, 0);
  assert.equal(world.messages.filter((m) => /DLMM Pro/.test(m)).length, 0);
  await tick({ seconds: 301 }); await tick();
  assert.equal(world.messages.filter((m) => /DLMM Pro/.test(m)).length, 1);
  world.rpcDown = false;
  atPnl(-10); await tick();
  assert.ok(world.messages.some((m) => /can be read again/.test(m)));

  world.rpcDelayMs = 400; // longer than the bound of the harness clock
  assert.equal((await rowOf(p)).pnl_quality, "valid", "the last read still serves");
  world.skew += 15_000;
  await new Promise((r) => H.realTimeout(r, 1500));
  const slow = await rowOf(p);
  assert.equal(slow.pnl_quality, "unreadable"); assert.match(slow.pnl_quality_reason, /too long/);
  world.rpcDelayMs = 0;
  await new Promise((r) => H.realTimeout(r, 1500));

  const a = world.accounts.get(p.position);
  world.messages.length = 0;
  world.accounts.set(p.position, { ...a, data: [Buffer.concat([Buffer.from(a.data[0], "base64"), Buffer.alloc(7)]).toString("base64"), "base64"] });
  const odd = await rowOf(p); await tick();
  assert.match(odd.pnl_quality_reason, /layout/);
  assert.equal(world.messages.filter((m) => /layout/.test(m)).length, 1);
  assert.equal(t.closed, false);
});

test("a lagging node never makes a position look closed", async () => {
  const p = H.openPosition();
  const t = await adopt(p);
  const seen = world.slot;
  // the node answers from before the position existed
  world.answer = (method, params) => (method === "getMultipleAccounts" ? { context: { slot: seen - 50 }, value: params[0].map((k) => (k === p.position ? null : world.accounts.get(k) ?? null)) } : undefined);
  for (let i = 0; i < 6; i++) {
    const r = await rowOf(p);
    assert.ok(r, `read ${i}: the row is there`);
    if (r.pnl_management_ready) assert.fail("an old answer must not be trusted");
    assert.notEqual(await pnl.isPositionAccountLive(p.position) === false && i < 2, true);
    if (i === 1) break;
  }
  assert.equal(t.closed, false);
  world.answer = null;
  assert.equal((await rowOf(p)).pnl_management_ready, true);
});

test("closed by the operator in Meteora's app: an external record with the right figures", async () => {
  const p = H.openPosition();
  atPnl(-10); const t = await adopt(p);
  H.removePosition(p);
  H.setRecord(p, { deposits: 2, withdrawals: 1.9, fees: 0.05, closed: true });
  assert.ok((await read()).length === 1, "one absence is not enough");
  assert.equal((await read()).length, 0);
  assert.equal(await pnl.isPositionAccountLive(p.position), false);
  const r = await dlmm.reconcileExternallyClosedPosition(p.position);
  assert.equal(r.recovered, true);
  assert.equal(t.closed, true);
  const rec = recordOf(p);
  assert.deepEqual([rec.venue, rec.pnl_source], ["dlmm_pro", "external_reconcile"]);
  assert.ok(Math.abs(rec.pnl_sol + 0.05) < 1e-9);
});

test("re-range and partial withdrawal by the operator are booked as on a DLMM position", async () => {
  const p = H.openPosition();
  atPnl(-5); const t = await adopt(p);
  const old = { ...t.bin_range }, oldRange = t.price_range;
  H.setRanges(p, [[-55040, -50176, null]]);
  await tick();
  assert.equal(t.rebalance_count, 1);
  assert.notDeepEqual([t.bin_range.min, t.bin_range.max], [old.min, old.max]);
  assert.notDeepEqual(t.price_range, oldRange);
  // half of it is taken out; Meteora shows it at the next refresh
  const before = t.amount_sol;
  H.setRanges(p, [[-55040, -50176, Math.round(L / 2)]]);
  H.setRecord(p, { deposits: 2, withdrawals: 0.95 });
  world.skew += 6 * 60_000;
  await tick();
  assert.ok(Math.abs(t.amount_sol - 1.05) < 1e-9 && before > 1.5, `${before} → ${t.amount_sol}`);
});

test("a close in several transactions, interrupted: finished later with the same reason, sold once it is done", async () => {
  const p = H.openPosition({ ranges: [[-54784, -53760, L], [-53760, -51200, L], [-51200, -49920, L]] });
  const t = await adopt(p, { trailing_active: false });
  let sims = 0;
  world.sims = (names) => (names.filter((n) => /^RemoveLiquidity/.test(n)).length && names.some((n) => /^ClosePosition/.test(n)) && ++sims === 1 ? { err: { InstructionError: [1, "ComputationalBudgetExceeded"] }, unitsConsumed: 1_400_000, logs: ["exceeded CUs meter"] } : null);
  world.sendStep = (n) => (n === 2 ? { fail: "socket hang up" } : null);
  const first = await bot.executor.executeTool("close_position", { position_address: p.position, reason: "Stop loss: test", urgent: true });
  assert.equal(first.success, false);
  assert.match(first.error, /1 of 2 close transactions landed/);
  assert.equal(t.close_in_progress.reason, "Stop loss: test");
  assert.equal(world.swaps.length, 0);
  assert.equal((await tick()).length, 1); // no rule runs meanwhile
  assert.equal(closes().length, 2);
  // a restart keeps the marker: it is in the stored row
  await S.flushState();
  assert.equal(JSON.parse(fs.readFileSync(path.join(bot.dir, "state.json"))).positions[p.position].close_in_progress.landed, 1);
  const R = await import("../close-resume.js");
  world.sendStep = null;
  const exit = R.buildCloseResumeExit(S.noteCloseResumeAttempt(p.position));
  const done = await bot.executor.executeTool("close_position", { position_address: p.position, reason: exit.reason, urgent: exit.urgent, hold_override: exit.hold_override });
  assert.equal(done.success, true, done.error);
  assert.deepEqual([t.closed, t.close_reason], [true, "Stop loss: test"]);
  assert.equal(world.swaps.length, 1);
});

test("the program refuses a send: built again, never the same bytes, at most three times", async () => {
  const p = H.openPosition();
  const t = await adopt(p);
  world.sendStep = (n) => (n <= 2 ? { fail: "Simulation failed. custom program error: 0x17a2" } : null);
  const sims = () => world.calls.filter((c) => c === "simulateTransaction").length;
  const ok = await bot.executor.executeTool("close_position", { position_address: p.position, reason: "Stop loss: x", urgent: true });
  assert.equal(ok.success, true, ok.error); assert.equal(t.closed, true);
  assert.equal(world.sent.length, 3); assert.equal(sims(), 3, "a fresh build before each send");

  const q = H.openPosition(); await adopt(q);
  world.sent.length = 0;
  world.sendStep = () => ({ fail: "custom program error: 0x17a2" });
  const no = await bot.executor.executeTool("close_position", { position_address: q.position, reason: "Stop loss: x" });
  assert.equal(no.success, false); assert.equal(world.sent.length, 4);
  // an expired send is repeated by the send path, from a fresh build
  world.sent.length = 0; world.calls.length = 0;
  world.sendStep = (n) => (n === 1 ? { expire: true } : null);
  const again = await bot.executor.executeTool("close_position", { position_address: q.position, reason: "Stop loss: x" });
  assert.equal(again.success, true, again.error); assert.equal(sims(), 2);
});

test("Meteora has switched something off: the free liquidity comes out and is sold, the row stays open, one message, closed later", async () => {
  const p = H.openPosition({ pending: [0n, 20_000_000n] });
  atPnl(-10);
  const t = await adopt(p);
  const value = (await rowOf(p)).total_value_usd;
  world.sims = (names) => (names.some((n) => /^ClosePosition/.test(n)) ? { err: { InstructionError: [3, { Custom: 6053 }] }, logs: [] } : null);
  const close = () => bot.executor.executeTool("close_position", { position_address: p.position, reason: "Stop loss: x", urgent: true });
  const r = await close();
  assert.deepEqual([r.success, r.partial, r.chain_blocked], [false, "position_left_open", true]);
  assert.deepEqual(closes()[0].names.filter((n) => /Close/.test(n)), []);
  assert.deepEqual([t.closed, t.close_in_progress ?? null], [false, null]);
  assert.equal(world.swaps.length, 1, "the tokens that came out are sold");
  assert.equal(recordOf(p), undefined);
  // The valuation counts what was taken out at once, before Meteora shows it: no fake total loss.
  const row = await rowOf(p);
  assert.ok(row.total_value_usd < 1e-6);
  assert.ok(Math.abs(row.pnl_pct + 9) < 0.5, `${row.pnl_pct} (10 % down, 0.02 of fees)`);
  assert.ok(Math.abs(t.pending_flow.net_sol_expected - (2 - value)) < 1e-3, JSON.stringify(t.pending_flow));
  assert.ok(Math.abs(t.total_fees_claimed_sol - 0.02) < 1e-6);
  // Again: nothing is left to take out, nothing is sent, no second message.
  const sent = world.sent.length;
  const again = await close(); await close();
  assert.deepEqual([again.success, again.chain_blocked, world.sent.length], [false, true, sent]);
  assert.equal(world.messages.filter((m) => /cannot be closed|stays open/.test(m)).length, 1);
  const told = world.messages.length; await close();
  assert.equal(world.messages.length, told);
  world.sims = null;
  world.sendStep = () => { H.setRecord(p, { deposits: 2, withdrawals: 1.8, fees: 0.02, closed: true }); };
  const done = await close();
  assert.equal(done.success, true, done.error);
  assert.ok(Math.abs(recordOf(p).pnl_sol + 0.18) < 1e-9);
});

test("locked liquidity: the free part comes out; nothing free = refused, and the back-off of the cycle holds", async () => {
  const p = H.openPosition({ ranges: [[-54784, -49920, L, L]] });
  const t = await adopt(p);
  const r = await bot.executor.executeTool("close_position", { position_address: p.position, reason: "Stop loss: x" });
  assert.equal(r.partial, "position_left_open"); assert.match(r.error, /locked/);
  const row = await rowOf(p);
  const run = () => I.__execute([row], new Map([[p.position, { action: "CLOSE", reason: "Stop loss: x", rule: "stop_loss", family: "stop_loss", urgent: true }]]), {});
  const sims = world.calls.length;
  assert.match(await run(), /close FAILED/);
  const after = world.calls.length;
  assert.ok(after > sims);
  assert.match(await run(), /backoff/);
  assert.equal(world.calls.length, after, "no request while it waits");
  assert.equal(t.closed, false);
});

test("an NFT sent to another wallet: its own state, one message, no exit, not closed", async () => {
  const p = H.openPosition();
  atPnl(-10); const t = await adopt(p);
  const nft = world.accounts.get(p.nft);
  world.accounts.delete(p.nft);
  assert.match(await pnl.proDiscoveryReason(H.wallet.publicKey.toBase58()), /left the wallet/);
  assert.equal(await pnl.proDiscoveryReason(H.wallet.publicKey.toBase58()), null, "asked for once, not every 30 s");
  atPnl(-40);
  const r = await rowOf(p); await tick(); await tick();
  assert.equal(r.pnl_management_ready, false); assert.match(r.pnl_quality_reason, /no longer in the wallet/); assert.equal(r.total_value_usd, 0);
  assert.equal(closes().length, 0); assert.equal(t.closed, false);
  assert.equal(world.messages.filter((m) => /no longer in the wallet/.test(m)).length, 1);
  world.accounts.set(p.nft, nft);
  await pnl.proDiscoveryReason(H.wallet.publicKey.toBase58());
  assert.equal((await rowOf(p)).pnl_management_ready, true);
});

test("the TVL exit closes a held Pro position once liquidity has left; the chain figures come from its vaults", async () => {
  const p = H.openPosition({ createdMs: START - 20 * HOUR });
  atPnl(-10);
  const t = await adopt(p);
  assert.equal(t.hold_mode, true);
  const chain = await dlmm.getPoolOnChainTvlUsd(POOL);
  assert.ok(Math.abs(chain.tvl_usd - (4e8 * world.price + 2000) * 60) < 1); assert.equal(chain.bin_step, 100);
  assert.equal(chain.active_bin, (await rowOf(p)).active_bin + 0 || chain.active_bin);
  assert.equal((await dlmm.getPoolActiveBinFresh(POOL)).active_bin, chain.active_bin);
  const reading = async (tvl) => { const r = await rowOf(p); r.tvl_floor_reading = { ok: true, tvl_usd: tvl }; r.tvl_floor_volume_usd = { ok: true, volume_usd: 100 }; return r; };
  await Promise.all(I.__liqRefs([await reading(120_000)]) ?? []);
  assert.ok(t.tvl_floor_liquidity_ref?.liquidity > 3000, JSON.stringify(t.tvl_floor_liquidity_ref));
  const { tvlFloorExitConfig } = await import("../tvl-floor-exit.js");
  // the liquidity leaves: both vaults nearly empty, the position deep under water
  const drained = (amount) => { const d = Buffer.alloc(165); d.writeBigUInt64LE(amount, 64); d[108] = 1; return { owner: "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb", data: [d.toString("base64"), "base64"], lamports: 1 }; };
  const vaults = [...world.accounts].filter(([, a]) => a?.data && Buffer.from(a.data[0], "base64").length === 165 && Buffer.from(a.data[0], "base64").readBigUInt64LE(64) > 1_000_000n);
  assert.equal(vaults.length, 2);
  for (const [k] of vaults) world.accounts.set(k, drained(10_000_000_000n));
  atPnl(-40);
  let exit = null;
  for (let i = 0; i < 6 && !exit; i++) { world.skew += 180_000; world.slot += 400; H.setPrice(world.price * 1.0001); exit = await I.checkTvlFloorExit(await reading(900), tvlFloorExitConfig(config.management), true, {}); }
  assert.equal(exit?.action, "TVL_FLOOR", JSON.stringify(t.tvl_floor_exit));
  const rep = await I.__execute([await rowOf(p)], new Map([[p.position, await I.__buildExit(await rowOf(p), exit)]]), {});
  assert.equal(t.closed, true, rep); assert.match(t.close_reason, /TVL exit/);
  for (const [k, a] of vaults) world.accounts.set(k, a);
});

test("trailing re-read: one isolated read of the Pro position, valued like the row", async () => {
  const d = MAX_VALUE / 1.5;
  const p = H.openPosition({ record: { deposits: d } });
  atPnl(5, d); const t = await adopt(p);
  const row = await rowOf(p);
  const urls = world.urls.length;
  const r = await pnl.readPositionValuationIsolated(p.position, { tracked: { ...t }, pool: POOL, deposit: pnl.peekDepositRecordForReread(POOL, p.position) });
  assert.deepEqual([r.status, r.pnl_pct, r.active_bin], ["ok", row.pnl_pct, row.active_bin], r.reason);
  assert.equal(world.urls.length, urls);
});

test("Meteora's own PnL is compared at our price: a market price 8 % away is no divergence", async () => {
  const p = H.openPosition();
  atPnl(-24); await adopt(p, { hold_mode: true });
  const theirs = world.price * 1.08;
  H.setRecord(p, { deposits: 2, x: X_MAX, xSol: X_MAX * theirs, pnlPct: ((X_MAX * theirs - 2) / 2) * 100 });
  world.skew += 6 * 60_000;
  const r = await rowOf(p);
  assert.ok(r.pnl_pct_diff < 0.05, `${r.pnl_pct} vs ${r.pnl_pct_reported}`);
  const { proReportedPct } = ROWS;
  assert.equal(proReportedPct({ pnlSolPctChange: 1, allTimeDeposits: { total: { sol: 1 } }, unrealizedPnl: { balanceTokenX: { amount: 5 } } }, 1), null, "without its price: no figure");
});

test("a DLMM and a Pro position in the same token: both in one result, the DLMM read asks for its own only, one failing leaves the other", async () => {
  const web3 = await import("@solana/web3.js");
  const dl = web3.Keypair.generate().publicKey, pool = web3.Keypair.generate().publicKey;
  world.dlmm = {
    reads: [], records: [{ positionAddress: dl.toBase58(), pnlSolPctChange: 1, allTimeDeposits: { total: { sol: 1, usd: 60 } }, allTimeWithdrawals: { total: { sol: 0, usd: 0 } }, allTimeFees: { total: { sol: 0, usd: 0 } } }],
    map: (addrs) => (addrs.includes(dl.toBase58()) ? new Map([[pool.toBase58(), {
      publicKey: pool, lbPair: { tokenXMint: mint, tokenYMint: SOL, activeId: -530, binStep: 100 }, tokenX: { mint: { decimals: 6 } }, tokenY: { mint: { decimals: 9 } },
      lbPairPositionsData: [{ publicKey: dl, positionData: { lowerBinId: -600, upperBinId: -531, totalXAmount: "0", totalYAmount: "1010000000", feeX: 0, feeY: 0, positionBinData: [] } }],
    }]]) : new Map()),
  };
  S.trackPosition({ position: dl.toBase58(), pool: pool.toBase58(), pool_name: "SF-SOL", strategy: "spot", bin_range: { min: -600, max: -531 }, amount_sol: 1, active_bin: -530, bin_step: 100, base_mint: mint });
  const p = H.openPosition(); await adopt(p);
  const rows = await read();
  assert.deepEqual(rows.map((r) => [r.venue, r.base_mint]), [[undefined, mint], ["dlmm_pro", mint]]);
  assert.ok(world.dlmm.reads.every((r) => !r.includes(p.position)));
  assert.equal(rows[0].pnl_pct, 1);
  world.rpcDown = true;
  assert.deepEqual((await read()).map((r) => r.pnl_management_ready !== false && r.pnl_quality === "valid"), [true, false], "the DLMM row does not notice");
  world.rpcDown = false;
  world.dlmm.error = "DLMM read failed";
  const left = await dlmm.getMyPositions({ force: true, silent: true });
  assert.deepEqual(left.positions.map((r) => r.position), [p.position]);
  world.dlmm = null;
  // closing the Pro one leaves the DLMM one alone
  await bot.executor.executeTool("close_position", { position_address: p.position, reason: "x" });
  assert.equal(S.getTrackedPosition(dl.toBase58()).closed, false);
});

test("switched off after the release: the row stays open and is not read, closes and claims are refused in plain words, an outside close is still booked", async () => {
  const p = H.openPosition();
  const t = await adopt(p);
  config.management.dlmmProMode = "off";
  try {
    world.calls.length = world.urls.length = 0;
    assert.equal((await read()).length, 0);
    for (const r of [await dlmm.closePosition({ position_address: p.position, _operator_override: true }), await dlmm.claimFees({ position_address: p.position })]) {
      assert.equal(r.success, false); assert.match(r.error, /dlmmProMode is off/);
    }
    assert.deepEqual([world.calls.length, world.urls.length, world.sent.length, t.closed], [0, 0, 0, false]);
    assert.equal(await pnl.isPositionAccountLive(p.position), true);
    H.removePosition(p); H.setRecord(p, { deposits: 2, withdrawals: 2.1, closed: true });
    assert.equal(await pnl.isPositionAccountLive(p.position), false);
    assert.equal((await dlmm.reconcileExternallyClosedPosition(p.position)).recovered, true);
    assert.ok(Math.abs(recordOf(p).pnl_sol - 0.1) < 1e-9);
  } finally { config.management.dlmmProMode = "manage"; }
});

test("texts and report: PRO mark, Pro link, price range, no rebalance button", async () => {
  const p = H.openPosition(); const t = await adopt(p);
  const row = await rowOf(p);
  const { tagPair } = await import("../owner-tag.js");
  assert.match(tagPair("SF-SOL", t), /SF-SOL PRO$/);
  assert.equal(tagPair("SF-SOL", { adopted: true }), "🧑 SF-SOL");
  assert.match(I.renderPositionsListRow(row, 0), /app\.meteora\.ag\/dlmm-pro\//);
  const card = I.__card(row, 0);
  assert.match(card.text, /Range:/); assert.doesNotMatch(card.text, /Range Bins/);
  assert.equal(JSON.stringify(card.keyboard).includes("Rebalance"), false);
  const { publishDashboardReport } = await import("../report.js");
  const { stores } = { stores: null };
  void stores;
  publishDashboardReport({ positions: [row] });
  const doc = JSON.parse(fs.readFileSync(path.join(bot.dir, "dashboard-report.json"), "utf8"));
  const out = doc.positions[0];
  assert.deepEqual([out.venue, out.nft_mint, out.side, out.range_count, out.bin_step], ["dlmm_pro", p.nftMint, "in", 1, 100]);
  assert.ok(out.price_lower < out.price_active && out.price_active < out.price_upper);
  assert.ok(Array.isArray(out.exit_rules?.rules ?? out.exit_rules));
});

test("the whole management cycle over a Pro position: read, TVL row, message, report, no DLMM request, no error", async () => {
  const p = H.openPosition(); const t = await adopt(p);
  world.urls.length = 0;
  const text = String(await I.runManagementCycle({ silent: true }));
  assert.match(text, /SF-SOL.* PRO/); assert.match(text, /dlmm-pro/);
  assert.equal(t.closed, false);
  assert.ok(!world.urls.some((u) => /dlmm\.datapi/.test(u)));
  const doc = JSON.parse(fs.readFileSync(path.join(bot.dir, "dashboard-report.json"), "utf8"));
  assert.equal(doc.positions[0].venue, "dlmm_pro");
  atPnl(-24); // and its exits go through the same close
  await I.runManagementCycle({ silent: true });
  for (let i = 0; i < 3 && !t.closed; i++) await tick();
  assert.equal(t.closed, true); assert.match(t.close_reason, /stop loss/i);
});

test("the socket never subscribes the pool of a Pro position", async () => {
  const p = H.openPosition(); await adopt(p);
  const M = await import("../tools/socket-monitor.js");
  const rows = S.getTrackedPositions(true);
  assert.ok(rows.some((r) => r.pool === POOL));
  const { desiredPoolSet } = M;
  assert.equal(desiredPoolSet(rows).has(POOL), false);
  assert.equal(desiredPoolSet(rows.map((r) => ({ ...r, venue: undefined }))).has(POOL), true, "a DLMM row of that pool would be");
});

test("a Pro position takes a slot and blocks a second deploy of its token, as a DLMM one", async () => {
  const p = H.openPosition(); await adopt(p);
  const X = bot.executor;
  const { countPositionsTowardCap } = await import("../position-cap.js");
  const rows = await read();
  assert.equal(countPositionsTowardCap(rows, config.risk), 1);
  assert.match(X.duplicateBaseTokenDecision({ positions: rows, poolBaseMint: mint, argBaseMint: null })?.reason ?? JSON.stringify(X.duplicateBaseTokenDecision({ positions: rows, poolBaseMint: mint, argBaseMint: null })), /[Aa]lready holding/);
});

test("low yield: closed once Meteora's figure and the position's own fees agree, kept while it earns", async () => {
  const run = async (earning) => {
    const p = H.openPosition({ createdMs: Date.now() - 5 * HOUR, record: { feePerTvl: 0.1 } });
    H.setPrice(6e-6); H.setRecord(p, { deposits: valueAt(6e-6), feePerTvl: 0.1 });
    const t = await adopt(p, { adopted_at: new Date(Date.now() - 4 * HOUR).toISOString(), deployed_at: new Date(Date.now() - 4 * HOUR).toISOString() });
    const { recordPositionSnapshot } = await import("../pool-memory.js");
    for (let i = 0; i < 20 && !t.closed; i++) {
      recordPositionSnapshot(POOL, { position: p.position, pair: "SF-SOL", pnl_pct: 0 }); // the cycle's history
      if (earning) H.addFees(p, 2_000_000n);
      await tick({ seconds: 301 });
    }
    return t;
  };
  const dead = await run(false);
  assert.equal(dead.closed, true, String(JSON.stringify(dead.low_yield_unverified))); assert.match(dead.close_reason, /Low yield.*verified: own fees 0\.00%/);
  const alive = await run(true);
  assert.equal(alive.closed, false); assert.ok(alive.low_yield_unverified?.own_pct > 1, JSON.stringify(alive.low_yield_unverified));
});

test("the adoption message names exactly what can still close a held position under the modes in force", async () => {
  const { proAdoptionNote } = await import("../venues/dlmm-pro/texts.js");
  const held = { venue: "dlmm_pro", hold_mode: true, hold_reason: "DLMM Pro: it was already open" };
  const off = { tvlFloorExitMode: "off", holdTakeProfitMode: "off", holdThinPoolLimitMode: "off" };
  assert.equal(proAdoptionNote(held, off), " It is ON HOLD: it was already open. No rule closes it until you release it. Fees are still claimed.");
  const prod = { ...off, tvlFloorExitMode: "enforce", tvlFloorExitUsd: 5000, holdTakeProfitMode: "enforce", holdTakeProfitPct: 45 };
  assert.match(proAdoptionNote(held, prod), /only these can close it: the TVL exit \(pool under \$5,000\), the take-profit at 45 %\. Fees are still claimed\.$/);
  const all = proAdoptionNote({ ...held, flow_guard: { armed_at: "x" } }, { ...prod, holdThinPoolLimitMode: "enforce", positionAgentMode: "on" });
  assert.match(all, /-25 % limit/); assert.match(all, /flow guard you armed/); assert.match(all, /position agent/);
  assert.doesNotMatch(proAdoptionNote(held, { ...prod, holdTakeProfitMode: "shadow" }), /take-profit/);
  assert.match(proAdoptionNote({ venue: "dlmm_pro" }, prod), /exit rules act on it/);
  assert.equal(proAdoptionNote({ hold_mode: true }, prod), "");
});

const stopSpec = (p) => new Map([[p.position, { action: "CLOSE", reason: "Stop loss: x", rule: "stop_loss", family: "stop_loss", urgent: true }]]);
test("a close the chain keeps refusing: retried at once twice, then backed off, one message per reason; two reasons in turn do not spam", async () => {
  const p = H.openPosition(); const t = await adopt(p);
  const row = await rowOf(p);
  let custom = 6019;
  world.sims = () => ({ err: { InstructionError: [2, { Custom: custom }] }, logs: [] });
  let attempts = 0;
  const run = async (ticks, between = () => {}) => { for (let i = 0; i < ticks; i++) { world.skew += 5000; between(i); if (!/backoff/.test(await I.__execute([row], stopSpec(p), {}))) attempts++; } };
  const told = () => world.messages.filter((m) => /cannot be closed/.test(m));
  await run(2);
  assert.deepEqual([attempts, told().length], [2, 0]);
  await run(58);
  assert.ok(attempts <= 7, `${attempts} tries in 60 ticks`);
  assert.equal(told().length, 1); assert.match(told()[0], /Meteora's program refuses it \(ExceededSlippage\)/);
  await run(600, (i) => { custom = Math.floor(i / 40) % 2 ? 6019 : 6050; });
  assert.equal(told().length, 2);
  world.sims = null; world.skew += 10 * 60_000;
  await I.__execute([row], stopSpec(p), {});
  assert.equal(t.closed, true);
});

test("a withdrawal that landed without being confirmed is booked and its tokens are sold", async () => {
  const p = H.openPosition();
  atPnl(-10); const t = await adopt(p);
  world.sims = (names) => (names.some((n) => /^ClosePosition/.test(n)) ? { err: { InstructionError: [3, { Custom: 6053 }] }, logs: [] } : null);
  world.sendStep = () => ({ expire: true, lands: true });
  const r = await bot.executor.executeTool("close_position", { position_address: p.position, reason: "Stop loss: x", urgent: true });
  assert.equal(r.partial, "position_left_open", r.error);
  assert.equal(world.swaps.length, 1);
  assert.ok(Math.abs(t.pending_flow.net_sol_expected - 0.2) < 1e-3);
  const row = await rowOf(p);
  assert.ok(row.pnl_management_ready && Math.abs(row.pnl_pct + 10) < 0.2, `${row.pnl_pct}`);

  // the send itself ends with an unknown outcome
  const { runProClose } = await import("../venues/dlmm-pro/close.js");
  const expected = { amount_x: 10, amount_y: 1, fee_x: 0, price: 1 };
  const partial = { ok: true, remaining: 1, expected, partial: "position_left_open", why: "w", withdraws: { x: 10, y: 1, fees: true }, transactions: [{ transaction: {} }] };
  const builds = [partial, { ok: false, code: "blocked", reason: "r", emptied: true }];
  const done = await runProClose({ build: async () => builds.shift(), send: async () => { throw new Error("outcome unknown"); } });
  assert.deepEqual(done.left_open, { why: "w", withdraws: { x: 10, y: 1, fees: true } });
  // still there: the failure stays a failure
  await assert.rejects(runProClose({ build: async () => partial, send: async () => { throw new Error("outcome unknown"); } }), /outcome unknown/);
});

test("an empty account that still exists is never a valid total loss before Meteora shows the withdrawal", async () => {
  const p = H.openPosition();
  atPnl(-10); const t = await adopt(p);
  H.setRanges(p, [[-54784, -49920, 0]]);
  for (let i = 0; i < 4; i++) {
    const r = (await tick()).find((x) => x.position === p.position);
    assert.deepEqual([r.pnl_management_ready, r.pnl_quality], [false, "withdrawal_unindexed"]);
  }
  assert.equal(t.closed, false); assert.equal(closes().length, 0);
  // an older, smaller withdrawal does not explain it
  H.setRecord(p, { deposits: 2, withdrawals: 0.3 }); world.skew += 6 * 60_000;
  assert.equal((await rowOf(p)).pnl_quality, "withdrawal_unindexed");
  H.setRecord(p, { deposits: 2, withdrawals: 1.8 }); world.skew += 6 * 60_000;
  const r = await rowOf(p);
  assert.deepEqual([r.pnl_quality, r.pnl_pct], ["valid", -10]);
});

test("a wrong PnL figure of Meteora's pauses the rules until it is asked again 20 s later, as on DLMM", async () => {
  const p = H.openPosition();
  atPnl(-5); await adopt(p);
  H.setRecord(p, { deposits: 2, pnlPct: 1395 }); world.skew += 6 * 60_000;
  assert.equal((await rowOf(p)).pnl_quality, "extreme_divergence");
  H.setRecord(p, { deposits: 2, pnlPct: -5 });
  world.skew += 10_000;
  assert.equal((await rowOf(p)).pnl_quality, "extreme_divergence");
  world.skew += 11_000;
  const r = await rowOf(p);
  assert.deepEqual([r.pnl_quality, r.pnl_management_ready], ["valid", true]);
});

test("a missed reading keeps a counting exit signal, for 30 seconds at most", async () => {
  const once = async (skewMs) => {
    const p = H.openPosition();
    atPnl(-10); const t = await adopt(p); await tick();
    atPnl(-24); await tick();
    assert.equal(t.closed, false); assert.equal(t.pending_exit_count, 1);
    const good = world.slot;
    world.answer = (method, params) => (method === "getMultipleAccounts" ? { context: { slot: good - 50 }, value: params[0].map((k) => world.accounts.get(k) ?? null) } : undefined);
    await tick({ seconds: 5 });
    assert.equal(t.pending_exit_count, 1, "neither advanced nor cleared");
    if (skewMs) { world.rpcDown = true; await tick({ seconds: skewMs / 1000 }); world.rpcDown = false; }
    world.answer = null;
    return { t };
  };
  const a = await once(0);
  atPnl(-24.5); await tick();
  assert.equal(a.t.closed, true, "the next reading confirms");
  const b = await once(40_000);
  assert.ok(!b.t.pending_exit_count, "a longer silence starts over");
});

test("Meteora's API hangs: the tick waits at most 1.5 s for it, once a minute, and goes on with the last good basis", async () => {
  assert.ok(ROWS.PRO_RECORD_TIMEOUT_MS <= 1500);
  const p = H.openPosition();
  atPnl(-10); await adopt(p);
  world.apiHangs = true; world.skew += 6 * 60_000;
  world.urls.length = 0;
  for (let i = 0; i < 5; i++) {
    const r = (await tick()).find((x) => x.position === p.position);
    assert.ok(r.pnl_management_ready && Math.abs(r.pnl_pct + 10) < 0.2, `${r.pnl_quality} ${r.pnl_pct}`);
  }
  assert.equal(world.urls.filter((u) => /dlmm-pro\.datapi/.test(u)).length, 1);
});

test("never read since the start: unknown, not zero or null; the range names the pool's own quote token", async () => {
  const p = H.openPosition(); const t = await adopt(p);
  const good = I.__card(await rowOf(p), 0).text;
  assert.match(good, /Range:.*SOL/);
  assert.match(I.__card({ ...(await rowOf(p)), token_y_symbol: "USDC" }, 0).text, /<\/code> USDC \(now/);
  ROWS.resetProRowsForTests(); world.rpcDown = true;
  const row = await rowOf(p);
  for (const text of [I.renderPositionsListRow(row, 0), I.__card(row, 0).text]) {
    assert.match(text, /unknown/); assert.doesNotMatch(text, /null|undefined|◎/);
  }
  const cycle = String(await I.runManagementCycle({ silent: true }));
  assert.match(cycle, /💰<code>unknown<\/code>/);
  assert.equal(t.closed, false);
});

test("a slow chain: the last complete read serves the next ticks, a stop still fires, and nobody keeps waiting", async () => {
  const p = H.openPosition();
  atPnl(-10); const t = await adopt(p);
  world.messages.length = 0;
  Object.assign(world, { realTime: true, rpcDelayMs: 2700 });
  const waits = [];
  try {
    atPnl(-24);
    for (let i = 0; i < 7 && !t.pending_exit_count; i++) {
      atPnl(-24 - i / 10);
      const from = performance.now();
      world.slot += 10;
      const rows = (await dlmm.getMyPositions({ force: true, silent: true })).positions;
      waits.push(performance.now() - from);
      for (const r of rows) await I.__step(r, { confirmTicks: 2, screenFirstTick: false, tickReadSlots: {} });
      await new Promise((r) => H.realTimeout(r, 2800)); // the poll interval
      world.skew += 2200;
    }
  } finally { Object.assign(world, { realTime: false, rpcDelayMs: 0 }); }
  assert.ok(waits.length <= 4 && waits.at(-1) < 500, waits.map(Math.round).join());
  assert.equal(t.pending_exit_count, 1, "the stop counts on a reading that came late");
  atPnl(-25); await tick();
  assert.equal(t.closed, true);
});

test("a read that began before a claim ended is neither used nor joined after it", async () => {
  const p = H.openPosition({ pending: [0n, 100_000_000n] });
  atPnl(-10); const t = await adopt(p);
  const truth = (await rowOf(p)).pnl_pct;
  let release = null;
  world.answer = (method, params) => {
    if (method !== "getMultipleAccounts" || release) return undefined;
    const old = { context: { slot: world.slot }, value: params[0].map((k) => world.accounts.get(k) ?? null) };
    return new Promise((r) => { release = () => r(old); });
  };
  const during = dlmm.getMyPositions({ force: true, silent: true });
  while (!release) await new Promise((r) => H.realTimeout(r, 1));
  const claim = await dlmm.claimFees({ position_address: p.position });
  assert.equal(claim.success, true, claim.error);
  await new Promise((r) => H.realTimeout(r, 3)); world.claimed = Date.now();
  const after = pnl.startProRead(H.wallet.publicKey.toBase58(), { mutatedAt: () => world.claimed, endedAt: dlmm.positionOperationEndedAt });
  release();
  const old = (await during).positions.find((r) => r.position === p.position);
  assert.ok(old.pnl_management_ready === false, `ready at ${old.pnl_pct} % for a true ${truth} %`);
  const [row] = await after.rows();
  assert.ok(row.pnl_management_ready && Math.abs(row.pnl_pct - truth) < 0.1, `${row.pnl_pct} for ${truth}`);
  assert.equal(t.closed, false);
});

test("every Pro row says when its read began, and the always-on rules go by that time", async () => {
  const p = H.openPosition(); await adopt(p);
  const from = Date.now(); const row = await rowOf(p);
  assert.ok(row.read_started_at >= from && row.read_started_at <= Date.now());
  const { createExitWatch } = await import("../exit-watch.js");
  let ended = null;
  const w = createExitWatch({ opEndedAt: () => ended });
  w.begin({ position: "A", read_started_at: 100 }, 200)();
  assert.equal(w.begin({ position: "A", read_started_at: 100 }, 300), null, "the same reading again");
  ended = 400;
  assert.equal(w.begin({ position: "A", read_started_at: 350 }, 500), null, "older than the operation");
  assert.ok(w.begin({ position: "A", read_started_at: 450 }, 500));
  assert.ok(w.begin({ position: "B" }, 500), "a DLMM row goes by the result's time");
});

test("the balance sample is skipped while a Pro position has no current value, also right after it vanished", async () => {
  const p = H.openPosition(); await adopt(p);
  const aum = async () => { world.realBalances = true; try { return (await bot.imp("tools/wallet.js").then((m) => m.getWalletBalances({}))).aum; } finally { world.realBalances = false; } };
  assert.equal((await aum()).pro_unread, undefined);
  const file = path.join(bot.dir, "balance-history.json");
  const samples = () => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")).length : 0);
  const sample = async () => { world.realBalances = true; world.skew += 10 * 60_000; const n = samples(); await I.__sample(); world.realBalances = false; return samples() - n; };
  assert.equal(await sample(), 1);
  ROWS.resetProRowsForTests(); world.rpcDown = true;
  const never = await rowOf(p);
  assert.equal(never.pro_unread, true);
  world.rpcDown = false;
  await read();
  H.removePosition(p);
  assert.equal(await sample(), 0, "the value it had may be in the wallet already");
});

test("selling after a close does not wait for a slow Pro read", async () => {
  const p = H.openPosition(); await adopt(p);
  world.balanceArgs.length = 0;
  await bot.executor.executeTool("close_position", { position_address: p.position, reason: "x" });
  assert.ok(world.balanceArgs.some((a) => a?.proWaitMs === 0));
});

test("switched off with a Pro position open: said once at the start, and not missed by the exit-rule watch", async () => {
  const p = H.openPosition(); await adopt(p);
  assert.ok(I.__watched().some((r) => r.position === p.position));
  I.noteUnmanagedPro(); assert.equal(world.messages.length, 0);
  config.management.dlmmProMode = "off";
  try {
    assert.ok(!I.__watched().some((r) => r.position === p.position));
    I.noteUnmanagedPro();
    assert.equal(world.messages.length, 1); assert.match(world.messages[0], /1 open DLMM Pro position is not read/);
  } finally { config.management.dlmmProMode = "manage"; }
});
