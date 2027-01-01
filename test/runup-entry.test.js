// Run-up entry (runup-entry.js, 2026-12-28): a new deploy into a pool whose price just rose opens on
// both sides of the price. End to end through the real executor and deployPosition with fakes for the
// chain, the wallet and Jupiter (test/runup-entry-driver.js), against the base commit in shadow / off.
import { loadTree, scenario, MINT, SOL, DEC, POOL } from "./runup-entry-driver.js"; // sets the env first
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { REMOVED } from "./removed-chase-rule.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "runup-"));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

const T = await loadTree(ROOT);
const { config, state, executor } = T;
const R = await import("../runup-entry.js");
const D = await import("../runup-entry-deploy.js");
const P = await import("../runup-pending.js");
const X = await import("../tx-settle.js");
const { straddleBaseShare } = await import("../straddle-range.js");
const read = (f) => fs.readFileSync(path.join(ROOT, f), "utf8");
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg}: ${a} vs ${b} (±${tol})`);
// Range mode fixed throughout: this file is the behaviour before the model could name the range (runup-range.test.js).
const DEFAULTS = { runupEntryMode: "enforce", runupEntryRangeMode: "fixed", runupEntryMinChangePct: 20, runupEntryBinsBelow: 54, runupEntryBinsAbove: 5, runupEntryMaxImpactPct: null };

let notices = [], sleeps = 0;
let CUR = null; // the scenario whose clock runs
const DEPS = { now: () => (CUR?.slot ?? 0) * 200, sleep: async (ms) => { sleeps++; CUR?.advance(ms / 200); }, flush: async () => {}, notify: (kind, info) => notices.push([kind, D.runupNoticeHtml(kind, info)]) };
executor._setRunupDepsForTests(DEPS);
/** One deploy in enforce → { res, row, log, builds, s, kinds, notices }. */
async function go(o = {}, args = {}, opts = undefined) {
  Object.assign(config.screening, DEFAULTS);
  notices = []; sleeps = 0; D._clearUndoneForTests(); X._resetSlotsForTests(); CUR = scenario(o);
  const r = await T.run(CUR, args, opts);
  return { ...r, kinds: r.log.map((x) => x[0]), notices, sleeps };
}
const isLadder = (r, why) => {
  assert.equal(r.res.success, true, r.res.error || r.res.reason);
  assert.deepEqual([r.builds.length, r.builds[0].min, r.builds[0].max, r.builds[0].x, r.builds[0].y], [1, r.s.active - 62, r.s.active, "0", "1000000000"], "the caller's own ladder at full size");
  assert.equal(r.row.amount_sol, 1);
  assert.equal(r.row.entry_shape, undefined);
  assert.equal(r.row.entry_cost_source, undefined);
  assert.match(r.row.runup_entry.fallback, why);
  assert.equal(r.row.runup_entry.buy_sol, 0);
  assert.equal(r.notices.length, 0);
};
const nothingTracked = (r) => { assert.equal(r.res.success, false); assert.equal(r.res.position, undefined); assert.equal(state.getTrackedPositions(true).length, 0); };
const closeAll = () => { for (const p of state.getTrackedPositions(true)) state.recordClose(p.position, "test"); for (const p of state.getTrackedPositions(false)) p.closed_at = "2026-01-01T00:00:00Z"; for (const e of P.pendingEntries()) P.pendingHandle(e).close(); P._reloadPendingForTests(); X._resetSlotsForTests(); };
const t = (name, fn) => test(name, async () => { closeAll(); await fn(); });

// ── Pure parts ───────────────────────────────────────────────────────────────
test("config: defaults, bounds, one 70-bin account, the straddle's impact cap unless its own", () => {
  const warned = [];
  const cfg = (s, m = { harvestStraddleMaxImpactPct: 2 }) => R.runupEntryConfig(s, m, { warn: (x) => warned.push(x) });
  assert.deepEqual(cfg({}), { mode: "shadow", rangeMode: "llm", minChangePct: 20, below: 54, above: 5, maxImpactPct: 2 });
  assert.equal(cfg({}, {}).maxImpactPct, 3);
  assert.equal(cfg({ runupEntryMaxImpactPct: 1.5 }).maxImpactPct, 1.5);
  for (const m of ["ENFORCE", "on", "", null, 1]) assert.equal(cfg({ runupEntryMode: m }).mode, "shadow");
  assert.equal(warned.length, 0);
  assert.deepEqual(cfg({ runupEntryBinsBelow: 64, runupEntryBinsAbove: 5 }), { mode: "shadow", rangeMode: "llm", minChangePct: 20, below: 64, above: 5, maxImpactPct: 2 });
  const wide = cfg({ runupEntryBinsBelow: 64, runupEntryBinsAbove: 6 });
  assert.deepEqual([wide.below, wide.above], [54, 5], "71 bins do not fit");
  const junk = cfg({ runupEntryMinChangePct: 0, runupEntryBinsBelow: 34, runupEntryBinsAbove: 21, runupEntryMaxImpactPct: 11 });
  assert.deepEqual([junk.minChangePct, junk.below, junk.above, junk.maxImpactPct], [20, 54, 5, 2]);
  assert.equal(warned.length, 5);
  cfg({ runupEntryBinsBelow: 34 }); assert.equal(warned.length, 5, "each cause once");
  for (const [k, ok, bad] of [["runupEntryBinsBelow", [35, 64, "54"], [34, 65, 54.5, "x", null, true]], ["runupEntryBinsAbove", [1, 20], [0, 21, 2.5]], ["runupEntryMinChangePct", [0.1, 1000], [0, -5, 1001, NaN]], ["runupEntryMaxImpactPct", [0.1, 10, null], [0, 10.1]]]) {
    for (const v of ok) assert.equal(R.isValidRunupValue(k, v), true, `${k} ${v}`);
    for (const v of bad) assert.equal(R.isValidRunupValue(k, v), false, `${k} ${v}`);
  }
});

test("plan: threshold on the window change, share from the SDK-checked formula, purchase + deposit = the size", () => {
  const cfg = R.runupEntryConfig(DEFAULTS, {});
  const plan = (o) => R.runupEntryPlan({ changePct: 31, binStep: 100, amountSol: 1, timeframe: "1h", cfg, ...o });
  assert.equal(plan({ changePct: 19.99 }), null); assert.ok(plan({ changePct: 20 }));
  for (const c of [null, undefined, NaN, "x", -40]) assert.equal(plan({ changePct: c }), null);
  assert.equal(plan({ cfg: { ...cfg, mode: "off" } }), null);
  assert.equal(plan({ binStep: null }), null);
  near(plan().base_share, 0.0811, 1e-4, "≈ 8 %");
  for (const bs of [80, 100, 125]) assert.equal(plan({ binStep: bs }).base_share, straddleBaseShare(54, 5, bs));
  assert.equal(R.buyTooSmall(plan().buy_sol), null);
  assert.match(R.buyTooSmall(plan({ amountSol: 0.4 }).buy_sol), /◎0\.0324, under the ◎0\.05 minimum/);
  assert.equal(R.buyTooSmall(plan({ amountSol: 0.62 }).buy_sol), null);
  assert.ok(R.buyTooSmall(plan({ amountSol: 0.61 }).buy_sol));
});

test("the SDK's split of that deposit: no token in the active bin, every bin the same liquidity", async () => {
  const sdk = await import("@meteora-ag/dlmm");
  const { default: BN } = await import("bn.js");
  for (const bs of [80, 100, 125]) {
    const share = straddleBaseShare(54, 5, bs), active = -420, s = 1 + bs / 1e4;
    const x = Math.floor((5e9 * share) / s ** active), y = Math.floor(5e9 * (1 - share));
    const mint = { owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", tlvData: Buffer.alloc(0) };
    const bins = sdk.toAmountsBothSideByStrategy(active, bs, active - 54, active + 5, new BN(String(x)), new BN(y), new BN(0), new BN(0), 0, mint, mint, { epoch: new BN(1) });
    assert.equal(bins.length, 60); assert.equal(Number(bins.find((b) => b.binId === active).amountX), 0);
    const L = bins.map((b) => Number(b.amountX) * s ** b.binId + Number(b.amountY));
    near(Math.min(...L) / Math.max(...L), 1, 1e-3, `bin step ${bs}`);
  }
});

test("whose range is it: the bot's in a cycle or without range arguments; a request for bins above is never taken over", () => {
  assert.equal(R.rangeIsBotsChoice({ bins_below: 60, bins_above: 0, strategy: "spot" }, true), true);
  assert.equal(R.rangeIsBotsChoice({ pool_address: "P", amount_y: 1 }), true);
  for (const a of [{ bins_below: 60 }, { bins_above: 0 }, { shape: "curve" }, { strategy: "spot" }, { downside_pct: 30 }]) assert.equal(R.rangeIsBotsChoice(a), false);
  for (const a of [{ bins_above: 5 }, { upside_pct: 5 }]) assert.equal(R.rangeIsBotsChoice(a, true), false);
});

// ── Enforce: the way through ─────────────────────────────────────────────────
t("enforce: buys the share, one deposit of both sides, the size is the total", async () => {
  const r = await go();
  assert.equal(r.res.success, true, r.res.error);
  assert.deepEqual(r.kinds, ["quote", "buy", "send"]);
  assert.deepEqual(r.log[0], ["quote", 0.081088, true]);
  assert.deepEqual(r.log[1], ["buy", 0.081088, 300]);
  const [b] = r.builds;
  assert.deepEqual([r.builds.length, b.min, b.max, b.type, b.slippage], [1, -474, -415, 0, 5]);
  assert.equal(Number(b.y) + 81088000, 1e9, "purchase + SOL side = the deploy amount");
  assert.equal(BigInt(b.x), (r.s.bought * 9900n) / 10000n, "1 % headroom kept out");
  assert.equal(r.row.amount_sol, 1);
  assert.deepEqual([r.row.bin_range.min, r.row.bin_range.max, r.row.bin_range.bins_below, r.row.bin_range.bins_above, r.row.active_bin_at_deploy], [-474, -415, 54, 5, -420]);
  assert.equal(r.row.entry_shape, "runup_two_sided");
  assert.equal(r.row.adopted, false); assert.equal(r.row.profit_grace_until, undefined, "no grace: a plain bot deploy");
  assert.equal(r.notices.length, 0); assert.equal(r.sleeps, 0);
  assert.equal(R.isMintReserved(MINT), false);
});

t("enforce: tokens already in the wallet are neither deposited nor counted; the transfer fee stays out too", async () => {
  const r = await go({ base: 7_000_000_000n, feeBps: 200 });
  assert.equal(BigInt(r.builds[0].x), (r.s.bought * 9700n) / 10000n);
  near(r.row.runup_entry.bought_tokens, Number(r.s.bought) / 10 ** DEC, 1e-6, "bought");
});

t("enforce: the sizing rules bound the total (degen cap, conviction), not the SOL side", async () => {
  Object.assign(config.screening, { degenLaneMode: "enforce", degenMinTvlUsd: 15_000, degenMaxPoolSharePct: 2 });
  config.management.degenLaneMode = "enforce";
  const { setSolPriceUsd } = await import("../sol-price.js"); setSolPriceUsd(100);
  try {
    const r = await go({ tvl: 40_000 }, { amount_y: 20 }, undefined); // 2 % of $40k = ◎8
    assert.equal(r.row.amount_sol, 8);
    near(Number(r.builds[0].y) / 1e9 + r.row.runup_entry.buy_sol, 8, 1e-9, "total");
    assert.equal(r.row.tvl_lane, "degen");
    closeAll();
    const low = await go({}, { conviction: "low" });
    assert.equal(low.row.amount_sol, 0.4); assert.match(low.row.runup_entry.fallback, /under the ◎0\.05 minimum/);
    assert.deepEqual(low.kinds, ["send"], "nothing quoted for a purchase that cannot be made");
  } finally { config.screening.degenLaneMode = "off"; config.management.degenLaneMode = "off"; }
});

t("a stale wallet read after the buy does not hide the tokens", async () => {
  // reads: 0 = before; 1 = a node behind; 2 = an old state; then current
  const seen = [];
  const r = await go({ read: (n, o) => { seen.push(o); return n === 1 ? { balance: null, behind: true } : n === 2 ? { balance: 0, behind: false, slot: 1000 } : undefined; } });
  assert.equal(r.res.success, true); assert.equal(r.res.entry_shape, "runup_two_sided"); assert.equal(r.sleeps, 0, "the transaction's own figure counts, not the wallet's"); assert.equal(seen.length, 1);
  closeAll();
  // the wallet never becomes readable: the confirmed transaction's own figure is enough
  const u = await go({ read: (n) => (n === 0 ? undefined : new Error("rpc down")) });
  assert.equal(u.res.entry_shape, "runup_two_sided");
  assert.equal(BigInt(u.builds[0].x), (u.s.bought * 9900n) / 10000n);
});

// ── Refusals: the SOL-only ladder ────────────────────────────────────────────
t("pre-check refusals deploy the caller's ladder and buy nothing", async () => {
  const cases = [
    [{ impact: 2.5 }, /buy impact 2\.50% vs cap 2%/],
    [{ quote: () => { throw new Error("429"); } }, /buy impact unknown \(429\)/],
    [{ quote: () => ({ out_amount: null }) }, /no quote/],
    [{ read: () => new Error("rpc") }, /balance could not be read/],
    [{ read: () => ({ balance: null, behind: true }) }, /balance could not be read/],
    [{ read: () => ({ balance: 5, behind: false }) }, /balance could not be read/], // no raw amount
  ];
  for (const [o, why] of cases) {
    const r = await go(o);
    isLadder(r, why);
    assert.ok(!r.kinds.includes("buy") && !r.kinds.includes("sell"));
    closeAll();
  }
  config.management.harvestStraddleMaxImpactPct = 3; // follows the straddle's cap in force
  try { assert.equal((await go({ impact: 2.5 })).res.entry_shape, "runup_two_sided"); } finally { config.management.harvestStraddleMaxImpactPct = 2; }
  closeAll();
  // the bin array above does not exist: found before the buy (the two-sided range spans −474 … −415)
  let asked = 0; // the pre-check asks first, the ladder afterwards
  const r = await go({ missingArray: () => asked++ === 0 });
  isLadder(r, /bin-array initialization/); assert.ok(!r.kinds.includes("buy"));
});

t("a purchase that provably did not happen: the ladder", async () => {
  const never = await go({ buy: () => ({ success: false, error: "Swap V2 order failed: 429 slow down" }) });
  isLadder(never, /buy failed: Swap V2 order failed: 429/); assert.equal(never.sleeps, 0);
  closeAll();
  // sent, answered negatively, not on chain: no ladder beside a purchase that may still land
  const failed = await go({ buy: (a) => { a.on_signed("LOST"); return { success: false, error: "Swap failed on-chain: code=-1000" }; } });
  nothingTracked(failed); assert.equal(failed.builds.length, 0); assert.ok((failed.s.slot - 1000) / 5 <= 61, "held at most a minute");
  assert.deepEqual(notices.map((x) => x[0]), ["unknown"]);
  assert.match((await T.run(CUR)).res.reason, /not settled yet/, "nor another deploy into the pool meanwhile");
  for (let i = 0; i < 4; i++) await pass();
  assert.deepEqual(notices.map((x) => x[0]), ["unknown", "none"], "and the end is told"); assert.match(notices[1][1], /never happened/); assert.equal(P.pendingEntries().length, 0);
  closeAll();
  const err = await go({ buy: (a) => { a.on_signed("ERRSIG"); CUR.txs.set("ERRSIG", { slot: 1001, err: "x" }); CUR.advance(5); return { success: false, error: "Swap failed on-chain: code=1" }; } });
  isLadder(err, /code=1/); assert.equal(err.sleeps, 0, "confirmed with an error: no wait");
});

t("a purchase whose answer was lost: found in the wallet → deposited; wallet unreadable → nothing opened, said so", async () => {
  const r = await go({ buy: (a) => { a.on_signed("BUYSIG"); CUR.landBuy(0.081088); return { success: false, error: "fetch failed" }; } });
  assert.equal(r.res.entry_shape, "runup_two_sided"); assert.equal(r.builds.length, 1); assert.equal(r.row.runup_entry.buy_tx, "BUYSIG"); assert.equal(P.pendingEntries().length, 0);
  closeAll();
  // another fee payer: the transaction's id would not be ours → never sent
  const other = await go({ buy: (a) => { try { a.on_signed(null); } catch (e) { return { success: false, error: e.message }; } CUR.landBuy(0.081088); return { success: true, tx: "MM" }; } });
  isLadder(other, /another fee payer/); assert.equal(other.s.base, 0n);
  closeAll();
  let up = false;
  const u = await go({ buy: (a) => { a.on_signed("X"); up = true; return { success: false, error: "fetch failed" }; }, fail: () => up });
  nothingTracked(u); assert.equal(u.builds.length, 0);
  assert.deepEqual(u.notices.map((x) => x[0]), ["unknown"]); assert.equal(P.pendingEntries().length, 1);
});

// ── The deposit fails after the buy ──────────────────────────────────────────
t("deposit refused → the bought tokens are sold back, nothing tracked, one notice", async () => {
  const errors = [new Error("Simulation failed: custom program error: 0x1774"), new Error("Simulation failed: insufficient funds"), new Error("block height exceeded")];
  for (const sendError of errors) {
    const r = await go({ sendError, base: 5n });
    nothingTracked(r);
    assert.deepEqual(r.kinds, ["quote", "buy", "send", "sell"]);
    assert.equal(r.log.at(-1)[1], String(r.s.bought), "exactly what was bought, not what was there before");
    assert.equal(r.s.base, 5n);
    assert.match(r.res.error, /sold back for ◎0\.0\d+\. Nothing was opened\./);
    assert.equal(r.res.runup_unwind.sold, true);
    assert.deepEqual(r.notices.map((x) => x[0]), ["undone"]);
    assert.match(r.notices[0][1], /Run-up entry undone.*cost ◎0\.00/s);
    assert.equal(R.isMintReserved(MINT), false);
  }
});

t("price moved past deploySlippagePct between buy and deposit → refused before the send, sold back", async () => {
  // refreshes: pre-check, then deployPosition
  const r = await go({ moves: [0, 6] });
  nothingTracked(r);
  assert.deepEqual(r.kinds, ["quote", "buy", "sell"]); assert.equal(r.builds.length, 0);
  assert.match(r.res.error, /moved 6 bins \(-420 → -414\) since the token side was bought, more than 5/);
  assert.equal(r.res.price_tolerance_refused, true);
  const ok = await go({ moves: [0, 5] });
  assert.equal(ok.res.success, true); assert.deepEqual([ok.builds[0].min, ok.builds[0].max], [-469, -410], "re-centred on the fresh bin");
});

t("selling back: retried, never twice; a failure is said aloud with the tokens left", async () => {
  let n = 0;
  const twice = await go({ sendError: new Error("boom"), sell: () => (n++ === 0 ? { success: false, error: "Swap V2 order failed: 429" } : null) });
  assert.equal(twice.kinds.filter((k) => k === "sell").length, 2); assert.equal(twice.res.runup_unwind.sold, true); assert.equal(twice.s.base, 0n);
  closeAll();
  // the first sale landed although it answered a failure: the wallet read shows it, no second sale
  const lost = await go({ sendError: new Error("boom"), sell: (a) => { a.on_signed("S1"); CUR.landSell(BigInt(a.amount_raw), "S1"); return { success: false, error: "fetch failed" }; } });
  assert.equal(lost.log.filter((x) => x[0] === "sell").length, 1); assert.equal(lost.res.runup_unwind.sold, true);
  closeAll();
  const stuck = await go({ sendError: new Error("boom"), sell: () => ({ success: false, error: "Swap V2 order failed: 500 <no route>" }) });
  nothingTracked(stuck);
  assert.equal(stuck.kinds.filter((k) => k === "sell").length, 3);
  assert.match(stuck.res.error, /could NOT be sold back yet .* tokens are left in the wallet/);
  assert.deepEqual(stuck.notices.map((x) => x[0]), ["stranded"]); assert.match(stuck.notices[0][1], /tokens left in the wallet/);
  assert.match(D.runupNoticeHtml("stranded", { pair: "A<B", buy_sol: 0.1, error: "<x>", sell_error: "<y>" }, (v) => v.replaceAll("<", "&lt;")), /A&lt;B.*&lt;x>.*&lt;y>/s);
});

t("deposit reported failed but landed: tracked as the bot's own, nothing sold", async () => {
  const r = await go({ sendError: new Error("timeout"), beforeSendError: (tx) => CUR.landDeposit(tx) });
  assert.equal(r.res.success, true); assert.equal(r.res.recovered_after_error, true); assert.ok(!r.kinds.includes("sell"));
  assert.deepEqual([r.row.adopted, r.row.entry_shape, r.row.amount_sol, r.row.entry_cost_source, r.row.runup_entry.amounts_source], [false, "runup_two_sided", 1, "runup_entry", "sent"]);
  assert.equal(r.notices.length, 0); assert.equal(P.pendingEntries().length, 0);
});

/** Another sale took the tokens: said so, nothing sold. */
t("the deposit did not land and the tokens are gone: not sold, said as it is", async () => {
  const u = await go({ sendError: new Error("boom"), beforeSendError: () => { CUR.base = 0n; CUR.slot += 5; CUR.mark(); } });
  nothingTracked(u); assert.ok(!u.kinds.includes("sell")); assert.match(u.res.error, /another sale of the same token took it/);
  assert.deepEqual(u.notices.map((x) => x[0]), ["gone"]);
});

// ── The deploy checks still hold ─────────────────────────────────────────────
t("nothing is bought when a deploy check refuses; the model cannot ask for the shape itself", async () => {
  const cases = [
    [{ positions: { positions: [], error: "rpc" } }, {}, /Position read unavailable/],
    [{ positions: { positions: [{ pool: "O", base_mint: MINT }] } }, {}, /Already holding base token/],
    [{ positions: { positions: [{ pool: POOL }] } }, {}, /Already have an open position/],
    [{ sol: 1.1 }, {}, /Insufficient SOL: have 1\.1 SOL, need 1\.2/],
    [{ tvl: 50_000 }, {}, /below configured minTvl/],
    [{}, { bins_above: 5 }, /must use bins_above=0/],
    [{}, { amount_x: 10 }, /only supports single-side SOL/],
    [{}, { upside_pct: 5, bins_below: undefined, bins_above: undefined }, /upside_pct|bins_above/],
  ];
  for (const [o, a, why] of cases) {
    const r = await go(o, a);
    assert.match(String(r.res.reason || r.res.error), why); assert.ok(!r.kinds.includes("buy"));
  }
  const inj = await go({ change: 0 }, { runup: { plan: {}, amount_x_raw: "1" }, runupStamp: { entry_shape: "x" }, runup_entry: { x: 1 }, entry_shape: "runup_two_sided" });
  assert.equal(inj.res.success, true); assert.equal(inj.row.entry_shape, undefined); assert.equal(inj.row.runup_entry, undefined);
  closeAll();
  const { startDraining, _resetTxActivityForTests } = await import("../tx-activity.js");
  startDraining();
  try { const d = await go(); assert.match(d.res.error, /shutting down/); assert.deepEqual(d.kinds, []); } finally { _resetTxActivityForTests(); }
});

t("caller-chosen ranges are left alone; a /deploy without one is not", async () => {
  const own = await go({}, {}, {}); // bins_below + strategy given, no call context
  assert.equal(own.builds[0].min, -482); assert.equal(own.row.runup_entry, undefined); assert.deepEqual(own.kinds, ["send"]);
  closeAll();
  const free = await go({}, { bins_below: undefined, bins_above: undefined, strategy: undefined }, {});
  assert.equal(free.res.entry_shape, "runup_two_sided");
  closeAll();
  // a screening cycle: the bins are the formula's, but a shape the model names is its own decision
  for (const [args, type] of [[{ shape: "bidask" }, 2], [{ shape: "curve" }, 1], [{ strategy: "bid_ask" }, 2]]) {
    const shaped = await go({}, args);
    assert.deepEqual([shaped.builds[0].type, shaped.builds[0].min, shaped.builds[0].x], [type, -482, "0"]); assert.equal(shaped.row.runup_entry, undefined);
    closeAll();
  }
  assert.equal((await go({}, { shape: "spot" })).res.entry_shape, "runup_two_sided"); closeAll();
  assert.equal(R.rangeIsBotsChoice({ strategy: "bid_ask" }, true, "bid_ask"), true, "the configured strategy, which the prompt tells the model to pass");
  assert.equal(R.rangeIsBotsChoice({ shape: "zigzag" }, true), false);
  const idx = read("index.js");
  assert.match(idx, /initial_value_usd: candidate\.tvl \?\? candidate\.active_tvl \?\? null,\n\s+\}, \{ defaultRange: true \}\);/); // /deploy <n>
  assert.equal((idx.match(/defaultRangeDeploys: true/g) || []).length, 3); // the screening cycle and the two REPL goals
});

t("the mint is reserved while the entry is being built: the dust sweeper leaves it alone", async () => {
  let during = null;
  await go({ buy: () => { during = R.isMintReserved(MINT); return null; } });
  assert.equal(during, true); assert.equal(R.isMintReserved(MINT), false);
  const src = read("tools/executor.js");
  assert.match(src.slice(src.indexOf("async function sweepWalletDustInner")), /if \(isMintReserved\(t\.mint\) \|\| hasPendingMint\(t\.mint\)\) continue;/);
  const a = R.reserveMint("M"), b = R.reserveMint("M"); a(); a(); assert.equal(R.isMintReserved("M"), true); b(); assert.equal(R.isMintReserved("M"), false);
});

// ── Books ────────────────────────────────────────────────────────────────────
t("accounting: gross − entry cost + leftover = the wallet, at any price", async () => {
  const { modelledNetComponents } = await import("../modelled-net.js");
  const { isTwoSided, straddleTimes, entryCostWork, mergeEntryCost } = await import("../net-cost.js");
  const r = await go({ landedBin: -419, untaken: 0.01, impact: 1.5 }); // landed one bin higher, 1 % of the tokens not taken
  const e = r.row.runup_entry, p = 1.01 ** -419 * 1e-3;
  near(e.deposit_price_sol, p, 1e-15, "the bin the program reported");
  assert.equal(e.amounts_source, "landed");
  near(e.deposited_tokens, Number(r.s.deposited) / 1e6, 1e-6, "deposited"); near(e.leftover_tokens, Number(r.s.base) / 1e6, 1e-6, "leftover");
  near(r.row.entry_cost_sol, e.buy_sol - e.bought_tokens * p, 1e-6, "entry cost over all bought tokens");
  assert.equal(r.row.entry_cost_source, "runup_entry"); assert.equal(isTwoSided(r.row), true);
  near(r.row.expected_net_deposit_sol, (1 - e.buy_sol) + e.deposited_tokens * p, 1e-9, "Meteora's net deposit");
  near(r.row.total_gas_sol, 0.000017, 1e-12, "deposit + swap");
  for (const end of [0.5, 1, 1.3]) { // close at end × p with the tokens still held
    const pe = p * end, W = (1 - e.buy_sol) + e.deposited_tokens * pe;             // what the close returns
    const gross = W - ((1 - e.buy_sol) + e.deposited_tokens * p);                   // Meteora's pnl
    const m = modelledNetComponents({ pnl_sol: gross, total_gas_sol: 0, entry_cost_sol: r.row.entry_cost_sol, entry_cost_source: "runup_entry", straddle_leftover: r.row.straddle_leftover, exit_swap: { ref_price_sol: pe } });
    near(m.net, W + e.leftover_tokens * pe - 1, 3e-6, `net at ${end}×`);
  }
  // not read from chain again, also after an operator re-range; a straddle later adds to it
  assert.equal(entryCostWork(r.row), null);
  assert.equal(straddleTimes(r.row).length, 1);
  assert.equal(mergeEntryCost(r.row, { kind: "measured", events: 0 }).entry_cost_source, "runup_entry");
  const s = mergeEntryCost(r.row, { kind: "straddle", cost_sol: 0.002, events: 1 });
  assert.equal(s.entry_cost_source, "straddle"); near(s.entry_cost_sol, r.row.entry_cost_sol + 0.002, 1e-6, "summed");
  closeAll();
  const u = await go({ txUnread: true });
  assert.equal(u.row.runup_entry.amounts_source, "sent"); near(u.row.runup_entry.leftover_tokens, Number(u.s.bought) / 1e8, 1e-4, "the headroom");
});

// $LEANBOY-SOL 2027-01-01: bought 8,790 tokens, the price passed the top of the range before the
// deposit landed, the pool took only SOL and every token stayed in the wallet. Read as "deposited",
// the position showed -8.1 % until Meteora had the deposit, then its capital was cut as a withdrawal.
t("the pool takes none of the bought tokens: they are the leftover, the capital is what is in the position", async () => {
  const { calculateAssetAwareValue } = await import("../tools/pnl.js");
  const r = await go({ landedBin: -414, untaken: 1 });
  const e = r.row.runup_entry, y = Number(r.builds[0].y);
  assert.deepEqual([e.amounts_source, e.deposited_tokens, e.leftover_tokens], ["landed", 0, e.bought_tokens]);
  assert.equal(r.row.amount_x, 0); near(r.row.straddle_leftover.tokens, e.bought_tokens, 1e-6, "all of it is sold later");
  near(r.row.expected_net_deposit_sol, y / 1e9, 1e-9, "only the SOL went in");
  near(r.row.amount_sol, y / 1e9, 1e-6, "capital"); assert.equal(r.res.amount_sol, r.row.amount_sol);
  const f = { xRaw: 0, yRaw: y, feeXRaw: 0, feeYRaw: 0, active: -414, binStep: 100, decX: DEC, decY: 9, tokenXMint: MINT, tokenYMint: SOL };
  near(calculateAssetAwareValue(f, { [SOL]: 100 }, 100, null, true, r.row).pctSol, 0, 1e-3, "the first reading, before Meteora has the deposit");
  state.updatePnlAndCheckExits(r.res.position, { lower_bin: -474, upper_bin: -415, active_bin: -414, in_range: false, pnl_pct: 0, pnl_quality: "valid", net_deposit_sol: y / 1e9, net_deposit_usd: y / 1e7, age_minutes: 5, fee_per_tvl_24h: 5 }, { stopLossPct: -15 });
  assert.equal(state.getTrackedPosition(r.res.position).amount_sol, r.row.amount_sol, "no made-up withdrawal"); assert.equal(state.getTrackedPosition(r.res.position).last_capital_rebase, undefined);
  closeAll();
  const half = await go({ untaken: 0.5 }), h = half.row.runup_entry;
  near(half.row.amount_sol, 1 - h.buy_sol * h.leftover_tokens / h.bought_tokens, 1e-6, "a part not taken"); assert.ok(half.row.amount_sol < 1);
  closeAll();
  assert.equal((await go({ untaken: 0.01 })).row.amount_sol, 1, "the usual headroom changes nothing");
});

t("first readings: management-ready, near zero, no outside capital — before and after Meteora has the deposit", async () => {
  const { calculateAssetAwareValue } = await import("../tools/pnl.js");
  const r = await go();
  const usd = 100, x = Number(r.s.deposited), y = Number(r.builds[0].y), p = 1.01 ** -420 * 1e-3;
  const f = { xRaw: x, yRaw: y, feeXRaw: 0, feeYRaw: 0, active: -420, binStep: 100, decX: DEC, decY: 9, tokenXMint: MINT, tokenYMint: SOL };
  const dep = y / 1e9 + (x / 1e6) * p;
  const meteora = { allTimeDeposits: { total: { sol: dep, usd: dep * usd } }, allTimeWithdrawals: { total: { sol: 0, usd: 0 } }, allTimeFees: { total: { sol: 0, usd: 0 } }, pnlSolPctChange: 0 };
  const before = calculateAssetAwareValue(f, { [SOL]: usd }, usd, null, true, r.row), after = calculateAssetAwareValue(f, { [SOL]: usd }, usd, meteora, true, r.row);
  assert.equal(before.quality, "valid"); near(before.pctSol, -0.16, 0.02, "the entry cost and the leftover, on the full capital");
  assert.equal(after.quality, "valid"); near(after.pctSol, 0, 1e-6, "Meteora's basis"); assert.equal(after.flowPending, false);
  state.updatePnlAndCheckExits(r.res.position, { lower_bin: -474, upper_bin: -415, active_bin: -420, in_range: true, pnl_pct: 0, pnl_quality: "valid", net_deposit_sol: dep, net_deposit_usd: dep * usd, age_minutes: 5, fee_per_tvl_24h: 5 }, { stopLossPct: -15 });
  assert.equal(state.getTrackedPosition(r.res.position).amount_sol, 1);
  // an operator top-up of ◎0.5 afterwards is booked as that, not as the difference to the capital
  state.updatePnlAndCheckExits(r.res.position, { lower_bin: -474, upper_bin: -415, active_bin: -420, in_range: true, pnl_pct: 0, pnl_quality: "valid", net_deposit_sol: dep + 0.5, net_deposit_usd: 1, age_minutes: 6, fee_per_tvl_24h: 5 }, { stopLossPct: -15 });
  near(state.getTrackedPosition(r.res.position).amount_sol, 1.5, 1e-4, "capital");
});

t("above the range (5 bins over the entry price) the existing rules apply as written", async () => {
  const r = await go();
  const cfg = { trailingTakeProfit: false, stopLossPct: -15, takeProfitPct: null, twapGuardEnabled: false, outOfRangeBinsToClose: 50, outOfRangeBinsToCloseUnfilled: 25, unfilledMaxPnlPct: 1, outOfRangeWaitMinutesAbove: 720, outOfRangeWaitMinutesBelow: 60, roundTripHarvestEnabled: true, roundTripMinPnlPct: 1, roundTripFrozenTicks: 6, roundTripFrozenEpsilonPct: 0.05, roundTripMinBinsAbove: 5 };
  const tick = (active_bin, pnl_pct) => state.updatePnlAndCheckExits(r.res.position, { lower_bin: -474, upper_bin: -415, active_bin, in_range: active_bin <= -415, pnl_pct, pnl_quality: "valid", fee_per_tvl_24h: 5, age_minutes: 10 }, cfg)?.action ?? null;
  assert.equal(tick(-390, 0.3), null, "25 bins over the top");
  assert.equal(tick(-389, 0.3), "UNFILLED_ABOVE", "26 over the top = 31 over the entry price, all SOL, pnl < 1 %");
  assert.equal(tick(-364, 1.5), "PUMPED_ABOVE");
  let last = null; for (let i = 0; i < 8; i++) last = tick(-409, 1.5);
  assert.equal(last, "ROUND_TRIP_HARVEST", "sold through the top at ≥ 1 %: a harvest");
});

test("close audits read the purchase, which precedes the position's first transaction", async () => {
  const { fetchCloseFlows, evaluateCloseAudit } = await import("../close-audit.js");
  const { fetchGroupFlows } = await import("../close-audit-group.js");
  const W = "WAL";
  const tx = (time, sol, pre, post) => ({ blockTime: time, slot: time, transaction: { message: { accountKeys: [{ pubkey: W, signer: true }, { pubkey: "ATA" }] } },
    meta: { err: null, fee: 0, preBalances: [10e9, 0], postBalances: [10e9 + sol * 1e9, 0], logMessages: [],
      preTokenBalances: [{ accountIndex: 1, mint: MINT, owner: W, uiTokenAmount: { amount: String(pre), decimals: 0, uiAmountString: String(pre) } }],
      postTokenBalances: [{ accountIndex: 1, mint: MINT, owner: W, uiTokenAmount: { amount: String(post), decimals: 0, uiAmountString: String(post) } }] } });
  const txs = { buy: tx(90, -0.08, 0, 100), open: tx(100, -0.92, 100, 1), close: tx(400, 0.95, 1, 80), sell: tx(410, 0.06, 80, 0) };
  const sigs = (l) => l.map((s) => ({ signature: s, blockTime: txs[s].blockTime, slot: txs[s].slot, err: null })).reverse();
  const conn = { getSignaturesForAddress: async (pk, o) => (o.before ? [] : pk.toString() === "POS" ? sigs(["open", "close"]) : sigs(["buy", "open", "close", "sell"])), getParsedTransaction: async (s) => txs[s] };
  class PK { constructor(k) { this.k = String(k); } toString() { return this.k; } toBase58() { return this.k; } toBuffer() { return Buffer.alloc(32); } static findProgramAddressSync() { return [new PK("ATA"), 255]; } }
  const rec = { position: "POS", base_mint: MINT, pnl_sol_net: 0.01, amount_sol: 1, recorded_at: new Date(400_000).toISOString(), entry_shape: "runup_two_sided", runup_entry: { buy_tx: "buy" } };
  assert.equal(R.runupBuySignature(rec), "buy"); assert.equal(R.runupBuySignature({ ...rec, entry_shape: undefined }), null);
  const flows = await fetchCloseFlows({ rpc: (fn) => fn(conn), PublicKey: PK, wallet: W, positionAddress: "POS", baseMint: MINT, buySignature: R.runupBuySignature(rec) });
  near(flows.net_sol, 0.01, 1e-9, "wallet net"); assert.equal(flows.net_tokens, 0);
  assert.equal(evaluateCloseAudit(rec, flows).status, "ok");
  const without = await fetchCloseFlows({ rpc: (fn) => fn(conn), PublicKey: PK, wallet: W, positionAddress: "POS", baseMint: MINT });
  assert.notEqual(evaluateCloseAudit(rec, without).status, "ok", "the case the signature is for");
  const g = await fetchGroupFlows({ rpc: (fn) => fn(conn), PublicKey: PK, wallet: W, group: { id: "g", mint: MINT, members: [rec] }, sleepMs: 0 });
  near(g.net_sol ?? g.wallet_sol, 0.01, 1e-9, "group net");
});

t("records: the perf record, the report row, the Telegram lines", async () => {
  const PR = await import("../perf-record.js");
  const r = await go();
  const pr = (tracked) => PR.closePositionPerfRecord({ tracked, position_address: "p", poolAddress: POOL, poolMeta: { name: "X-SOL" }, closeBaseMint: MINT, pnlSol: 0.01, pnlTrueUsd: 1, feesSolTrue: 0, feesUsdTrue: 0, depSolTrue: 1, depUsdTrue: 100, minutesHeld: 60, minutesOOR: 0, reason: "t", close_gas_sol: 0 });
  const rec = pr(state.getTrackedPosition(r.res.position));
  assert.equal(rec.entry_shape, "runup_two_sided"); assert.equal(rec.entry_cost_source, "runup_entry"); assert.ok(rec.straddle_leftover.tokens > 0);
  assert.deepEqual(Object.keys(rec.runup_entry).sort(), ["amounts_source", "base_share", "bins_above", "bins_below", "bought_tokens", "buy_impact_pct", "buy_order_impact_pct", "buy_sol", "buy_tx", "change_pct", "deposit_price_sol", "deposited_tokens", "entry_cost_sol", "fallback", "leftover_tokens", "mode", "timeframe"]);
  for (const k of ["entry_shape", "runup_entry", "runup_entry_shadow"]) assert.ok(!(k in pr({ pool: POOL, amount_sol: 1, bin_range: {} })), k);
  assert.match(read("report.js"), /\?\.entry_shape \? \{ entry_shape: /);
  assert.equal(R.runupEntryText(r.row.runup_entry), "two-sided after a run-up (pool +31.0 % in 1h): 54 bins below / 5 above, ◎0.0811 bought as the token");
  assert.equal(R.runupEntryText({ change_pct: 31, timeframe: "1h", fallback: "buy impact 4% vs cap 2%" }), "SOL-only ladder after a run-up (pool +31.0 % in 1h): buy impact 4% vs cap 2%");
  assert.equal(R.runupEntryText(null), null);
  const { formatToolFinish } = await import("../telegram.js");
  assert.match(formatToolFinish("deploy_position", r.res, true, { poolName: "X-SOL" }), /🚀 Deployed to <b>X-SOL<\/b>.* — two-sided after a run-up/);
  assert.equal(formatToolFinish("deploy_position", { success: true }, true, { poolName: "X-SOL" }), "🚀 Deployed to <b>X-SOL</b>");
});

// ── Shadow and off against the base commit ───────────────────────────────────
function baseTree(BASE_COMMIT = "a13e9c1") {
  const git = (args) => execFileSync("git", ["-C", ROOT, ...args], { maxBuffer: 1 << 30, stdio: ["ignore", "pipe", "pipe"] });
  assert.doesNotThrow(() => git(["cat-file", "-e", `${BASE_COMMIT}^{commit}`]), `commit ${BASE_COMMIT} is missing`);
  const dir = path.join(TMP, BASE_COMMIT);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir);
    execFileSync("tar", ["-x", "-C", dir], { input: git(["archive", "--format=tar", BASE_COMMIT]) });
    fs.symlinkSync(fs.realpathSync(path.join(ROOT, "node_modules")), path.join(dir, "node_modules"));
  }
  return dir;
}
function drive(root, modes) {
  const dir = fs.mkdtempSync(path.join(TMP, "data-")), out = path.join(dir, "out.json"), cfg = path.join(dir, "cfg.json");
  fs.writeFileSync(cfg, JSON.stringify({ root, out, modes }));
  execFileSync(process.execPath, [path.join(ROOT, "test/runup-entry-driver.js"), cfg], { env: { ...process.env, MERIDIAN_DATA_DIR: dir }, stdio: ["ignore", "ignore", "pipe"] });
  const norm = fs.readFileSync(out, "utf8").replace(/\d{4}-\d\d-\d\dT[\d:.]+(?:Z|[+-]\d\d:\d\d)?/g, "T").replace(/\(\d+ms\)/g, "(Nms)");
  const keys = new Map();
  return JSON.parse(norm.replace(/\b[1-9A-HJ-NP-Za-km-z]{43,44}\b/g, (k) => ([MINT, SOL, POOL].includes(k) ? k : (keys.has(k) || keys.set(k, `KEY${keys.size}`), keys.get(k)))));
}

function driveRepro(root) {
  const dir = fs.mkdtempSync(path.join(TMP, "data-")), out = path.join(dir, "out.json"), cfg = path.join(dir, "cfg.json");
  fs.writeFileSync(cfg, JSON.stringify({ root, out, repro: true }));
  execFileSync(process.execPath, [path.join(ROOT, "test/runup-entry-driver.js"), cfg], { env: { ...process.env, MERIDIAN_DATA_DIR: dir }, stdio: ["ignore", "ignore", "pipe"] });
  return JSON.parse(fs.readFileSync(out, "utf8"));
}

test("off = the base commit: results, transactions, tracked rows and logs; shadow only adds its line and stamp", () => {
  const before = drive(baseTree(), ["off"]).off;
  assert.deepEqual([before.filter((c) => c.runs[0].res.success).length, before.filter((c) => c.runs[0].res.blocked).length], [5, 6], "the cases deploy and refuse");
  // each mode in its own process: the keys are numbered in the order they appear
  assert.deepEqual(drive(ROOT, ["off"]).off, before);
  const shadow = drive(ROOT, ["shadow"]).shadow;
  let stamped = 0;
  for (const [i, c] of shadow.entries()) {
    for (const r of c.runs) if (r.row?.runup_entry_shadow) { stamped++; assert.deepEqual([r.row.runup_entry_shadow.mode, r.row.runup_entry_shadow.bins_below, r.row.runup_entry_shadow.bins_above], ["shadow", 54, 5]); delete r.row.runup_entry_shadow; }
    const lines = c.lines.filter((l) => !l.includes("[RUNUP_ENTRY_SHADOW]"));
    if (lines.length !== c.lines.length) assert.match(c.lines.find((l) => l.includes("[RUNUP_ENTRY_SHADOW]")), /would open 54 below \/ 5 above \(pool \+\d+\.0 % in 1h\) on X-SOL: ◎0\.0\d+ of ◎[\d.]+ bought as the token.*\(runupEntryMode=shadow\)/);
    c.lines = lines;
    assert.deepEqual(c, before[i], `case ${i}`);
  }
  assert.ok(stamped >= 2);
});

// ── The three failures the review of 36d233a found ───────────────────────────
const REVIEWED = "36d233a";
test("review findings: each is reproduced on 36d233a and gone here", () => {
  const run = (root) => Object.fromEntries(driveRepro(root).map((r) => [r.name, r]));
  const old = run(baseTree(REVIEWED)), now = run(ROOT);
  // 1. a node behind the purchase answers the first read of the unwind
  assert.deepEqual([old.behind.held, old.behind.sold, old.behind.notices], [old.behind.bought, "0", ["gone"]], "tokens stranded, called gone");
  assert.deepEqual([now.behind.held, now.behind.sold, now.behind.notices], ["0", now.behind.bought, ["undone"]]);
  // 2. the deposit landed, its send failed: A a wallet read behind the deposit, B no wallet read at all
  assert.equal(old.landed_behind.position, true); assert.equal(old.landed_behind.tracked, null);
  assert.ok(BigInt(old.landed_behind.held) < BigInt(old.landed_behind.pre), "sold tokens held before the entry"); assert.match(old.landed_behind.error, /Nothing was opened/);
  assert.equal(old.landed_unreadable.tracked, null); assert.match(old.landed_unreadable.error, /Nothing was opened/);
  for (const k of ["landed_behind", "landed_unreadable"]) {
    assert.deepEqual([now[k].position, now[k].tracked, now[k].sold, now[k].notices], [true, "runup_two_sided", "0", []], k);
    assert.ok(BigInt(now[k].held) >= BigInt(now[k].pre));
  }
  // 3. quoted at 1 %, the order itself 25 % under the pool price
  assert.deepEqual([old.bad_order.tracked, old.bad_order.impact], ["runup_two_sided", 1]);
  assert.equal(now.bad_order.tracked, "ladder"); assert.match(now.bad_order.fallback, /order's impact is 25\.00% against the active-bin price, over the 2% cap/); assert.ok(!now.bad_order.kinds.includes("buy"));
});

t("the recorded impact is what landed, the order's own beside it", async () => {
  const r = await go({ impact: 1, orderImpact: 1.5, fillImpact: 3.4 });
  assert.deepEqual([r.row.runup_entry.buy_order_impact_pct, r.row.runup_entry.buy_impact_pct], [1.5, 3.4]);
  closeAll();
  const none = await go({ noOut: true }); isLadder(none, /names no output amount/);
});

// ── Unsettled purchases: the record, the resolver, the shutdown ──────────────
const pass = async () => { CUR.advance(900); return executor.settlePendingRunupEntries(); }; // one management cycle later
process.env.DRY_RUN = "false";

t("killed between buy and deposit: the record is on disk before the send; the next start sells back", async () => {
  let disk = null;
  const r = await go({ buy: () => { disk = JSON.parse(fs.readFileSync(path.join(process.env.MERIDIAN_DATA_DIR ?? ROOT, "runup-pending.json"), "utf8")); return null; } });
  assert.deepEqual([disk.entries.length, disk.entries[0].purchase.signed, disk.entries[0].mint, disk.entries[0].plan.bins_below], [1, false, MINT, 54]);
  assert.equal(P.pendingEntries().length, 0, "removed when the entry is done"); assert.equal(r.res.success, true);
  closeAll();
  // the process dies while the deposit is being built
  for (const [sig, base] of [["BUYSIG", 0n], ["BUYSIG", 7_000_000_000n]]) {
    notices = []; CUR = scenario({ base }); await T.run(CUR, {}, {}).catch(() => {}); closeAll(); notices = []; // binds the fakes
    CUR = scenario({ base }); T.bind(CUR);
    const h = P.openPending({ ...disk.entries[0], pre_raw: String(base), purchase: { ...disk.entries[0].purchase, signed: true, signature: sig, order_raw: String(CUR.outFor(0.081088, 1)) } });
    CUR.landBuy(0.081088); P._reloadPendingForTests();
    assert.equal(h.rec.buy, null);
    let last; for (let i = 0; i < 4 && P.pendingEntries().length; i++) [last] = await pass();
    assert.equal(last.outcome, "sold"); assert.equal(CUR.base, base, "only what the entry bought"); assert.equal(P.pendingEntries().length, 0);
    assert.equal(notices.at(-1)[0], "undone"); assert.ok(notices.length <= 2);
  }
});

t("killed while the deposit was being sent: a landed one becomes the bot's position, another is sold back", async () => {
  let rec = null;
  const probe = await go({ sendError: new Error("x"), beforeSendError: () => { rec = structuredClone(P.pendingEntries()[0]); } });
  assert.equal(probe.res.success, false); closeAll();
  for (const [lands, reminded] of [[true], [false], [false, true]]) {
    X._resetSlotsForTests(); CUR = scenario(); T.bind(CUR); notices = [];
    CUR.landBuy(0.081088); if (lands) CUR.landDeposit({ ...probe.builds[0], position: rec.deposit.position });
    const { id: _i, ...f } = structuredClone(rec); f.deposit.position = lands ? rec.deposit.position : "11111111111111111111111111111112"; f.deposit.track.position = f.deposit.position;
    if (reminded) f.reminded_at = CUR.now?.() ?? Date.now(); // the operator was told that it is still open
    P.openPending(f); P._reloadPendingForTests();
    if (lands) { // no second position in the token while the first one may exist
      const again = await executor.executeTool("deploy_position", { pool_address: POOL, pool_name: "X-SOL", amount_y: 1, bins_below: 62, bins_above: 0, strategy: "spot", bin_step: 100, volatility: 2.1 }, {});
      assert.match(again.reason, /is not settled yet: its position may exist/);
    }
    const all = []; for (let i = 0; i < 6 && P.pendingEntries().length; i++) all.push((await pass()).at(-1).outcome);
    assert.deepEqual(all.filter((o) => o !== "open"), lands ? ["tracked"] : ["sold", "closed"]);
    assert.deepEqual(notices.map((x) => x[0]).filter((k) => k !== "unresolved"), lands ? ["tracked"] : ["undone", ...(reminded ? ["closed"] : [])], "the last message is never 'still open'");
    if (reminded) assert.match(notices.at(-1)[1], /^✅ <b>Run-up entry settled<\/b> — X-SOL: .*nothing is left to settle/);
    const row = state.getTrackedPosition(f.deposit.position);
    if (lands) assert.deepEqual([row.adopted, row.entry_shape, row.amount_sol, row.bin_range.min, row.entry_cost_source, row.pool], [false, "runup_two_sided", 1, -474, "runup_entry", POOL]);
    else assert.equal(CUR.base, 0n);
    assert.equal(P.pendingEntries().length, 0); closeAll();
  }
  // the wallet discovery was faster and adopted it as the operator's: it becomes the bot's
  const { ownerTag } = await import("../owner-tag.js");
  X._resetSlotsForTests(); CUR = scenario(); T.bind(CUR); CUR.landBuy(0.081088); CUR.landDeposit({ ...probe.builds[0], position: "SysvarC1ock11111111111111111111111111111111" });
  const f = structuredClone(rec); f.deposit.position = "SysvarC1ock11111111111111111111111111111111"; f.deposit.track.position = "SysvarC1ock11111111111111111111111111111111";
  state.adoptOrphanPosition({ position: "SysvarC1ock11111111111111111111111111111111", pool: POOL, pair: "X-SOL", base_mint: MINT, lower_bin: -474, upper_bin: -415, active_bin: -420, bin_step: 100, age_minutes: 0 }, {});
  assert.equal(ownerTag(state.getTrackedPosition("SysvarC1ock11111111111111111111111111111111")).owner, "manual");
  P.openPending(f); P._reloadPendingForTests(); await pass();
  const row = state.getTrackedPosition("SysvarC1ock11111111111111111111111111111111");
  assert.deepEqual([ownerTag(row).owner, row.entry_shape, row.amount_sol], ["bot", "runup_two_sided", 1]);
  closeAll();
  // the same, and the pool took none of the tokens: read from the transaction that was sent, on both looks
  for (const second of [false, true]) {
    const pos = second ? "SysvarRent111111111111111111111111111111111" : "SysvarC1ock11111111111111111111111111111111";
    X._resetSlotsForTests(); CUR = scenario({ untaken: 1, landedBin: -414, readable: true }); T.bind(CUR); CUR.landBuy(0.081088); CUR.landDeposit({ ...probe.builds[0], position: pos });
    const g = structuredClone(rec); g.deposit.position = pos; g.deposit.track.position = pos; g.deposit.signatures = ["DEPOSITSIG"];
    if (second) { g.deposit.not_landed = true; g.recheck_at = 1; }
    state.adoptOrphanPosition({ position: pos, pool: POOL, pair: "X-SOL", base_mint: MINT, lower_bin: -474, upper_bin: -415, active_bin: -414, bin_step: 100, age_minutes: 0 }, {});
    P.openPending(g); P._reloadPendingForTests(); await pass();
    const n = state.getTrackedPosition(pos);
    assert.deepEqual([n.runup_entry.amounts_source, n.runup_entry.deposited_tokens], ["landed", 0]);
    near(n.amount_sol, 1 - n.runup_entry.buy_sol, 1e-6, "capital"); near(n.expected_net_deposit_sol, n.amount_sol, 1e-6, "expected");
    closeAll();
  }
});

t("shutting down while the outcome is open: no 45 s wait, the record stays for the next start", async () => {
  const { startDraining, _resetTxActivityForTests } = await import("../tx-activity.js");
  try {
    const r = await go({ buy: (a) => { a.on_signed("LATE"); startDraining(); return { success: false, error: "fetch failed" }; } });
    nothingTracked(r); assert.ok(r.sleeps <= 1); assert.equal(P.pendingEntries().length, 1);
    assert.deepEqual(await executor.settlePendingRunupEntries().then((x) => x.length), 0, "nothing new is started while draining");
  } finally { _resetTxActivityForTests(); }
  for (let i = 0; i < 5 && P.pendingEntries().length; i++) await pass();
  assert.equal(P.pendingEntries().length, 0, "it never landed: nothing to undo");
});

t("tokens that cannot be sold: tried every cycle, told, reminded, given up with a last word", async () => {
  const r = await go({ sendError: new Error("boom"), sell: () => ({ success: false, error: "Swap V2 order failed: no route" }) });
  assert.deepEqual(r.notices.map((x) => x[0]), ["stranded"]);
  const { beginMintSale } = await import("../mint-reservation.js"), end = beginMintSale(MINT);
  assert.deepEqual(await pass(), [], "not beside another sale of the token"); end();
  for (let i = 0; i < D.MAX_SELL_PASSES + 2; i++) await pass();
  assert.deepEqual(notices.map((x) => x[0]), ["stranded", "reminder", "given_up"]); assert.equal(P.pendingEntries().length, 0);
  assert.match(notices[1][1], /waiting to be sold back.*no run-up entry opens in this token/);
});

t("a record that stays open is said again: after 30 minutes, then every 2 hours", async () => {
  await go({ buy: (a) => { a.on_signed("LOST"); return { success: false, error: "x" }; }, noHistory: () => true });
  const [{ id }] = P.pendingEntries(), at = []; let n = notices.length;
  for (let i = 1; i <= 200; i++) { await pass(); if (notices.length > n) { at.push(i * 3); n = notices.length; } if (i === 90) P._reloadPendingForTests(); } // 10 h, one restart
  assert.deepEqual(notices.map((x) => x[0]), ["unknown", ...Array(5).fill("reminder")]);
  assert.ok(at[0] >= 30 && at[0] <= 36, `first after ${at[0]} min`); at.slice(1).forEach((m, i) => assert.ok(m - at[i] >= 117 && m - at[i] <= 126, `then ${m - at[i]} min`));
  for (const part of ["X-SOL", POOL, MINT, "opens nothing in this pool or token", `/runup clear ${id}`]) assert.ok(notices[1][1].includes(part), part);
  assert.equal(P.pendingEntries().length, 1);
});

t("a damaged record file: told once, kept aside, no deploy at all in enforce; shadow and off deploy as always", async () => {
  const file = path.join(process.env.MERIDIAN_DATA_DIR ?? ROOT, "runup-pending.json"), dir = path.dirname(file);
  const copies = () => fs.readdirSync(dir).filter((f) => f.startsWith("runup-pending.json.corrupt-"));
  // a purchase is open, then the file is damaged and the bot restarts
  await go({ buy: (a) => { a.on_signed("BUYSIG"); CUR.landBuy(a.amount); CUR.fail = () => true; return { success: false, error: "x" }; } }); CUR.fail = () => false;
  const text = `${fs.readFileSync(file, "utf8").slice(0, -9)}`; fs.writeFileSync(file, text); P._reloadPendingForTests(); for (const f of copies()) fs.rmSync(path.join(dir, f));
  try {
    notices = [];
    for (let i = 0; i < 3; i++) assert.deepEqual(await pass(), []);
    for (const [o, a] of [[{}, {}], [{ change: 1 }, {}], [{ change: 1 }, { conviction: "low" }]]) {
      CUR = scenario(o); const r = await T.run(CUR, a);
      assert.match(r.res.reason, /^No deploys while runup-pending\.json is damaged/); assert.deepEqual([r.builds.length, r.log.filter(([k]) => k === "buy").length], [0, 0]);
    }
    assert.deepEqual(notices.map((x) => x[0]), ["damaged"]); assert.match(notices[0][1], /opens NO new position/);
    assert.equal(fs.readFileSync(file, "utf8"), text, "never overwritten"); assert.deepEqual(copies().map((f) => fs.readFileSync(path.join(dir, f), "utf8")), [text]);
    assert.throws(() => P.pendingHandle({ id: "x" }).close(), /damaged/); assert.equal(fs.readFileSync(file, "utf8"), text);
    for (const mode of ["shadow", "off"]) {
      config.screening.runupEntryMode = mode; CUR = scenario(); const r = await T.run(CUR); assert.equal(r.res.success, true, mode); assert.equal(r.builds[0].x, "0");
      for (const p of state.getTrackedPositions(true)) state.recordClose(p.position, "test");
    }
    // deleted: everything is back; damaged again: told again
    fs.rmSync(file); config.screening.runupEntryMode = "enforce"; assert.equal(P.pendingProblem(), null);
    P._reloadPendingForTests(); fs.writeFileSync(file, "{"); await pass(); assert.deepEqual(notices.map((x) => x[0]), ["damaged", "damaged"]);
  } finally { fs.rmSync(file, { force: true }); for (const f of copies()) fs.rmSync(path.join(dir, f)); P._reloadPendingForTests(); }
});

t("the sale: never more than the wallet still holds, never more than was bought", async () => {
  // 60 % of the token is sold by hand between the deposit's failure and the sale: the rest is sold, not the bought amount
  const r = await go({ sendError: new Error("Simulation failed: x"), beforeSendError: () => { CUR.slot += 1; CUR.base = (CUR.base * 4n) / 10n; CUR.mark(); CUR.left = CUR.base; } });
  assert.deepEqual(r.log.filter(([k]) => k === "sell").map((x) => x[1]), [String(CUR.left)]); assert.equal(r.res.runup_unwind.sold, true); assert.equal(CUR.base, 0n); assert.ok(CUR.left < CUR.bought);
  closeAll();
  const more = await go({ base: 7_000_000n, sendError: new Error("Simulation failed: x") });
  assert.deepEqual(more.log.filter(([k]) => k === "sell").map((x) => x[1]), [String(CUR.bought)]); assert.equal(CUR.base, 7_000_000n);
});

t("the deposit is sent once; a plain deploy keeps its usual retries", async () => {
  const r = await go(); assert.equal(r.res.entry_shape, "runup_two_sided"); assert.equal(CUR.sendRetries, 0); closeAll();
  isLadder(await go({ impact: 9 }), /impact/); assert.equal(CUR.sendRetries, undefined);
});

t("one run-up entry per pool in 30 minutes after a failed one; the ladder is not blocked", async () => {
  await go({ sendError: new Error("Simulation failed: boom") });
  CUR = scenario({ slot: CUR.slot + 100 }); const again = await T.run(CUR);
  assert.equal(again.res.success, true); assert.equal(again.builds[0].x, "0"); assert.match(again.row.runup_entry.fallback, /failed 0 min ago \(one per 30 min\)/);
});

// ── Other sales of the same token ────────────────────────────────────────────
t("a sale of the same token and an entry never overlap", async () => {
  const S = await import("../mint-reservation.js");
  // a sale is running, a deferred one waits, a position just closed → the ladder
  const end = S.beginMintSale(MINT); isLadder(await go(), /a sale of this token is running/); end(); closeAll();
  state.recordDeferredExitSwap(MINT, {}); isLadder(await go(), /deferred exit swap/); state.clearDeferredExitSwap(MINT);
  for (const p of state.getTrackedPositions(true)) state.recordClose(p.position, "test");
  isLadder(await go(), /closed less than a minute ago/); closeAll();
  // an after-close swap that starts during the entry waits for it, then sells what is there
  const order = [];
  let sale;
  const deps = { sleep: async () => { order.push("wait"); await new Promise((r) => setImmediate(r)); }, getWalletBalances: async () => { order.push(`sells, reserved=${S.isMintReserved(MINT)}`); return { tokens: [], sol_price: 100 }; } };
  await go({ buy: () => { sale = executor.swapBaseToSolWithRetry(MINT, "dust sweep", { deps }); return null; } });
  await sale;
  assert.equal(order[0], "wait"); assert.equal(order.at(-1), "sells, reserved=false"); assert.equal(S.isMintBeingSold(MINT), false);
  // the model's own swap is refused meanwhile
  const release = S.reserveMint(MINT);
  try { assert.match((await executor.executeTool("swap_token", { input_mint: MINT, output_mint: SOL, amount: 1 })).reason, /just bought for a run-up entry/); } finally { release(); }
  // and as long as a record of the token is open; not after it
  await go({ sendError: new Error("boom"), sell: () => ({ success: false, error: "no route" }) }); assert.equal(S.isMintReserved(MINT), false); assert.equal(P.pendingEntries().length, 1);
  const swap = (mint) => executor.executeTool("swap_token", { input_mint: mint, output_mint: SOL, amount: 1 });
  let n = CUR.log.length; assert.match((await swap(MINT)).reason, /just bought for a run-up entry/); assert.equal(CUR.log.length, n);
  assert.equal((await swap("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v")).reason, undefined, "another token is not concerned");
  P.clearPending(P.pendingEntries()[0].id); n = CUR.log.length; assert.equal((await swap(MINT)).reason, undefined); assert.ok(CUR.log.length > n);
});

// ── Second review (of 9f4f500) ───────────────────────────────────────────────
const settledIn = async (n) => { const out = []; for (let i = 0; i < n && P.pendingEntries().length; i++) out.push((await pass()).at(-1)?.outcome); return out; };

t("a failed history search is no proof of absence: the landed purchase is found later, no ladder beside it", async () => {
  // (a) lands, the RPC is out for 80 s, then the history search is down while the recent status works
  let down = false, history = true;
  const r = await go({ buy: (a) => { a.on_signed("BUYSIG"); CUR.landBuy(a.amount); down = true; return { success: false, error: "fetch failed" }; }, fail: () => down, noHistory: () => !history });
  nothingTracked(r); down = false; history = false;
  assert.deepEqual(await settledIn(5), Array(5).fill("open")); assert.equal(CUR.base, CUR.bought);
  history = true;
  assert.deepEqual(await settledIn(3), ["sold"]); assert.equal(CUR.base, 0n); assert.deepEqual(notices.map((x) => x[0]), ["unknown", "undone"]);
  closeAll();
  // (b) /execute answers after 300 s
  const b = await go({ buy: (a) => { a.on_signed("BUYSIG"); CUR.landBuy(a.amount); CUR.advance(1500); return { success: false, error: "fetch failed" }; }, noHistory: () => true });
  nothingTracked(b); assert.equal(b.builds.length, 0); assert.equal(P.pendingEntries().length, 1); assert.equal(b.notices.length, 1);
});

t("the operator buys the same token while a purchase is lost: never taken for the purchase", async () => {
  const r = await go({ buy: (a) => { a.on_signed("NEVER"); CUR.later.push({ slot: CUR.slot + 60, run: () => { CUR.base += 50_000_000_000n; CUR.mark(); CUR.txs.set("HAND", { slot: CUR.slot, out: 1n }); } }); return { success: false, error: "fetch failed" }; } });
  nothingTracked(r);
  assert.deepEqual((await settledIn(6)).at(-1), "none"); assert.equal(CUR.base, 50_000_000_000n); assert.ok(!CUR.log.some(([k]) => k === "sell"));
});

t("a node far behind while the purchase lands late: no ladder, sold back in the end", async () => {
  for (const lag of [140, 160, 200, 260]) {
    let t0 = null;
    const r = await go({ buy: (a) => { a.on_signed("BUYSIG"); t0 = CUR.slot; CUR.later.push({ slot: CUR.slot + 146, run: () => CUR.landBuy(a.amount) }); return { success: false, error: "fetch failed" }; }, lag: () => (t0 && CUR.slot < t0 + 90 ? lag : 0) });
    assert.ok(!r.builds.some((b) => b.x === "0"), `no ladder at lag ${lag}`);
    if (!r.res.success) await settledIn(6);
    assert.equal(P.pendingEntries().length, 0); assert.ok(r.res.entry_shape || CUR.base === 0n);
    closeAll();
  }
});

t("a deposit that expired is looked at twice: one that shows up late is tracked and said aloud", async () => {
  let pos;
  const r = await go({ sendError: new Error("block height exceeded"), beforeSendError: (tx) => { pos = tx; CUR.advance(160); } });
  assert.equal(r.res.runup_unwind.sold, true); assert.equal(P.pendingEntries().length, 1, "kept for the second look");
  assert.match((await executor.executeTool("deploy_position", { pool_address: POOL, pool_name: "X-SOL", amount_y: 1, bins_below: 62, bins_above: 0, strategy: "spot", bin_step: 100, volatility: 2.1 }, {})).reason, /not settled yet/);
  CUR.accounts.set(pos.position, CUR.slot); // both sources had been behind
  assert.deepEqual(await settledIn(3), ["late"]);
  assert.equal(state.getTrackedPosition(pos.position).entry_shape, "runup_two_sided"); assert.deepEqual(notices.map((x) => x[0]), ["undone", "late"]);
});

t("\"it never landed\" needs a second look and every other source to agree", async () => {
  const lost = { buy: (a) => { a.on_signed("BUYSIG"); return { success: false, error: "fetch failed" }; } };
  const first = async () => { for (let i = 0; i < 6; i++) { await pass(); if (P.pendingEntries()[0]?.expired_at) return; } assert.fail("never expired"); };
  // it shows up between the two looks
  await go(lost); await first(); CUR.landBuy(0.081088);
  assert.deepEqual(await settledIn(3), ["sold"]); assert.equal(CUR.base, 0n);
  closeAll();
  // the status search knows nothing, but the transaction itself / the token account's history does
  for (const how of ["transaction", "history"]) {
    await go(lost); await first();
    CUR.landBuy(0.081088); CUR.conn.getSignatureStatuses = async (l) => ({ context: { slot: CUR.slot }, value: l.map(() => null) });
    if (how === "history") CUR.txs.get("BUYSIG").err = "unreadable"; // fetchSwapTxOutcome finds nothing
    if (how === "history") CUR.conn.getSignaturesForAddress = async () => [{ signature: "BUYSIG", slot: CUR.slot }];
    assert.deepEqual(await settledIn(4), Array(4).fill("open"), how); assert.ok(!notices.some(([k]) => k === "none"));
    closeAll();
  }
});

/** A clock on which an answer that never comes costs its deadline (the reads themselves are instant; a longer deadline waits longer, so an inner one ends first). */
const hanging = async (fn) => {
  const race = async (p, ms) => { const end = CUR.slot + ms / 200, done = await Promise.race([p.then((v) => ({ v }), (e) => ({ e })), new Promise((r) => setTimeout(r, 20 + ms / 300))]); if (done) { if (done.e) throw done.e; return done.v; } CUR.advance(Math.max(0, end - CUR.slot)); throw new Error("no answer"); };
  executor._setRunupDepsForTests({ ...DEPS, race });
  try { return await fn(); } finally { executor._setRunupDepsForTests(DEPS); }
};
const NEVER = () => new Promise(() => {});
t("an entry never holds the cycle longer than a minute, whatever hangs", async () => {
  await hanging(async () => {
    const hang = (s) => { for (const k of ["getSignatureStatuses", "getAccountInfoAndContext", "getSlot", "getEpochInfo"]) s.conn[k] = NEVER; s.read = NEVER; };
    const cases = {
      "/execute and every read": { buy: (a) => { a.on_signed("BUYSIG"); hang(CUR); return NEVER(); } },
      "the order, before it is signed": { buy: NEVER },
      "every read after a lost answer": { buy: (a) => { a.on_signed("BUYSIG"); hang(CUR); return { success: false, error: "x" }; } },
      "the deposit's send": { hangSend: true },
      "every read after the deposit failed": { sendError: new Error("timeout"), beforeSendError: () => hang(CUR) },
      "the sale": { sendError: new Error("Simulation failed: x"), sell: (a) => { a.on_signed("S1"); return NEVER(); } },
    };
    for (const [name, o] of Object.entries(cases)) {
      closeAll();
      const r = await go(o), sec = (CUR.slot - 1000) / 5;
      assert.ok(sec <= D.ENTRY_MS / 1000 + 5, `${name}: ${sec} s`);
      if (name.startsWith("the order")) { isLadder(r, /no answer/); continue; }
      nothingTracked(r); assert.equal(P.pendingEntries().length, 1, name); assert.equal(r.notices.length, 1, name);
      const from = CUR.slot; await executor.settlePendingRunupEntries();
      assert.ok((CUR.slot - from) / 5 <= D.RESOLVE_MS / 1000 + 5, `${name}, one resolver call: ${(CUR.slot - from) / 5} s`);
    }
  });
});

/** A deposit that landed while its send failed and the RPC was down: the record is left open. */
const landedOpen = async () => {
  await go({ sendError: new Error("timeout"), beforeSendError: (tx) => { CUR.landDeposit(tx); CUR.fail = () => true; } });
  CUR.fail = () => false; const [e] = P.pendingEntries(); assert.ok(e.deposit.position); return e.deposit.position;
};
t("resolver: whichever read hangs, the pass returns in its time and the next one runs", async () => {
  const slow = (k) => (s) => { s.conn[k] = NEVER; };
  await hanging(async () => {
    // the deposit landed: a transaction that cannot be read does not keep it from being tracked
    const pos = await landedOpen(); CUR.conn.getTransaction = NEVER;
    const from = CUR.slot, [r] = await executor.settlePendingRunupEntries();
    assert.equal(r.outcome, "tracked"); assert.ok((CUR.slot - from) / 5 <= 10); assert.equal(state.getTrackedPosition(pos).entry_shape, "runup_two_sided");
    assert.equal(P.pendingEntries().length, 0); closeAll();
    // the same in the deploy call itself, after a send that failed and landed
    const inCall = await go({ sendError: new Error("timeout"), beforeSendError: (tx) => { CUR.landDeposit(tx); CUR.conn.getTransaction = NEVER; } });
    assert.equal(inCall.res.success, true); assert.equal(inCall.row.entry_shape, "runup_two_sided"); assert.equal(P.pendingEntries().length, 0); closeAll();
    // every other read in turn, for a landed deposit and for tokens waiting to be sold
    for (const k of ["getSignatureStatuses", "getAccountInfoAndContext", "getSlot", "getEpochInfo", "getParsedTokenAccountsByOwner", "getSignaturesForAddress"]) {
      const p = await landedOpen(); slow(k)(CUR);
      for (let i = 0; i < 2; i++) { const t0 = CUR.slot; await executor.settlePendingRunupEntries(); assert.ok((CUR.slot - t0) / 5 <= D.RESOLVE_MS / 1000 + 5, k); }
      assert.ok(state.getTrackedPosition(p) || P.pendingEntries().length === 1, `${k}: tracked or still open`); closeAll();
    }
    for (const k of ["readBalance", "swap", "buyOutcome", "historyHas"]) {
      await go({ buy: (a) => { a.on_signed("BUYSIG"); CUR.landBuy(a.amount); CUR.fail = () => true; return { success: false, error: "x" }; } }); CUR.fail = () => false;
      if (k === "historyHas") { CUR.txs.clear(); CUR.base += 1n; CUR.mark(); }
      const undo = globalThis.__RUNUP, orig = { ...undo };
      if (k === "readBalance") undo.readWalletMintBalance = NEVER; if (k === "swap") undo.swapToken = NEVER; if (k === "buyOutcome") undo.fetchSwapTxOutcome = NEVER; if (k === "historyHas") CUR.conn.getSignaturesForAddress = NEVER;
      try { for (let i = 0; i < 3; i++) { CUR.advance(900); const t0 = CUR.slot; assert.equal((await executor.settlePendingRunupEntries())[0].outcome, "open", k); assert.ok((CUR.slot - t0) / 5 <= D.RESOLVE_MS / 1000 + 5, k); } } finally { Object.assign(undo, orig); }
      assert.equal(P.pendingEntries().length, 1, k); assert.equal(CUR.sold ?? 0n, 0n); closeAll();
    }
  });
});

t("resolver: a step without any deadline is given up with the pass, and can do nothing later", async () => {
  await landedOpen();
  let answer; const bound = (p, ms) => { assert.ok(ms <= D.RESOLVE_MS); return Promise.race([p, new Promise((_, no) => setTimeout(() => no(new Error("no answer in 45 s")), 20))]); };
  const Dl = await T.imp("tools/dlmm.js");
  executor._setRunupDepsForTests({ ...DEPS, bound, trackLanded: (rec, sig, o) => Dl.trackLandedRunup(rec, sig, { ...o, bounded: () => new Promise((r) => { answer = r; }) }) });
  try {
    assert.match((await executor.settlePendingRunupEntries())[0].why, /no answer/);
    const S = await import("../mint-reservation.js"); assert.equal(S.isMintReserved(MINT), false, "the token is free again");
    answer({ fee: 1, tx: null }); await new Promise((r) => setTimeout(r, 10));
    assert.equal(state.getTrackedPositions(true).length, 0, "the late answer tracks nothing"); assert.equal(P.pendingEntries().length, 1);
  } finally { executor._setRunupDepsForTests(DEPS); }
  assert.equal((await executor.settlePendingRunupEntries())[0].outcome, "tracked", "the next pass is not blocked");
});

t("given up before it was signed: neither the purchase nor the deposit can be sent late", async () => {
  await hanging(async () => {
    let late; const r = await go({ buy: (a) => { late = a.on_signed; return NEVER(); } });
    isLadder(r, /no answer/); assert.throws(() => late("X"), /given up/); assert.equal(P.pendingEntries().length, 0);
    closeAll();
    const d = await go({ hangSend: true }); nothingTracked(d);
    assert.throws(() => CUR.signer.secretKey, /given up/); // web3.js signs with this
  });
});

t("records: a repaired file is read again; an open one can be cleared by the operator only", async () => {
  const file = path.join(process.env.MERIDIAN_DATA_DIR ?? ROOT, "runup-pending.json");
  for (const damage of ["{", "null", '{"entries":[{"id":"a1"}]}']) { fs.writeFileSync(file, damage); P._reloadPendingForTests(); assert.match(P.pendingProblem(), /damaged/); }
  assert.match(executor.runupPendingText(), /damaged.*no restart is needed/);
  fs.rmSync(file); assert.equal(P.pendingProblem(), null); assert.equal(executor.runupPendingText(), "No unsettled run-up entry.");
  await go({ buy: (a) => { a.on_signed("LOST"); return { success: false, error: "x" }; } });
  const [{ id }] = P.pendingEntries();
  assert.match(executor.runupPendingText(), new RegExp(`${id} · X-SOL .* purchase not settled · no deploys into this token`));
  assert.match(executor.runupPendingText(" clear ffff"), /No unsettled/); assert.match(executor.runupPendingText(` clear ${id}`), /^Cleared: X-SOL/); assert.equal(P.pendingEntries().length, 0);
  const idx = read("index.js"); assert.match(idx, /runupPendingText\(text\.slice/);
  assert.ok(!read("tools/definitions.js").includes("runupPendingText"));
});

t("/runup clear: refused while a pass works on the record; done between passes it is final", async () => {
  const open = () => go({ buy: (a) => { a.on_signed("BUYSIG"); CUR.landBuy(a.amount); CUR.fail = () => true; return { success: false, error: "x" }; } }).then(() => { CUR.fail = () => false; return P.pendingEntries()[0].id; });
  // during the pass: refused, and the pass sells as it would have
  let id = await open(), said; const get = CUR.conn.getSignatureStatuses;
  CUR.conn.getSignatureStatuses = async (...a) => { said ??= executor.runupPendingText(` clear ${id}`); assert.equal(P.clearPending(id), null); return get(...a); };
  assert.equal((await pass())[0].outcome, "sold"); assert.match(said, /^Not cleared: the bot is settling this entry right now/); assert.equal(CUR.sold, CUR.bought); assert.equal(P.isSettling(id), false);
  closeAll();
  // between two passes: cleared, and nothing is sold or tracked afterwards
  id = await open(); assert.match(executor.runupPendingText(` clear ${id}`), /^Cleared/);
  assert.deepEqual(await pass(), []); assert.equal(CUR.sold ?? 0n, 0n); assert.equal(CUR.base, CUR.bought);
  closeAll();
  // two records, the second cleared while the first is being settled (either order): it is left alone
  id = await open(); const first = P.pendingEntries()[0], other = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
  const h = P.openPending({ ...structuredClone(first), id: "abcdef", mint: other, purchase: { ...first.purchase, signature: "OTHER" } }); h.release();
  let cleared = null; const get2 = CUR.conn.getSignatureStatuses;
  CUR.conn.getSignatureStatuses = async (...a) => { if (!cleared) { cleared = P.isSettling("abcdef") ? id : "abcdef"; assert.match(executor.runupPendingText(` clear ${cleared}`), /^Cleared/); } return get2(...a); };
  const out = await pass(); assert.equal(out.length, 1, "only the one that was being settled"); assert.ok(!P.pendingEntries().some((e) => e.id === cleared));
  assert.throws(() => P.pendingHandle(first.id === cleared ? first : h.rec).update({ sale: {} }), /gone/);
});

t("a stale record is settled in every mode, and only what it names is sold", async () => {
  await go({ buy: (a) => { a.on_signed("BUYSIG"); CUR.landBuy(a.amount); CUR.fail = () => true; return { success: false, error: "x" }; }, base: 9_000_000_000n });
  config.screening.runupEntryMode = "off"; CUR.fail = () => false;
  assert.deepEqual(await settledIn(3), ["sold"]); assert.equal(CUR.base, 9_000_000_000n);
});

test("settleTx: what counts as proof", async () => {
  const sig = "S", ok = { slot: 5, err: null, confirmationStatus: "confirmed" }, bad = { ...ok, err: "x" };
  const run = (o, a = {}) => {
    X._resetSlotsForTests(); X.noteSlot(o.seen ?? 0);
    let reads = 0; const at = (k) => (typeof o[k] === "function" ? o[k](reads) : o[k]);
    const conn = {
      getSignatureStatuses: async (l, c) => { reads++; if (c && o.noHistory) throw new Error("h"); return { context: { slot: at("status") ?? 2000 }, value: l.map((x) => o.sigs?.[x] ?? null) }; },
      getAccountInfoAndContext: async () => ({ context: { slot: at("acct") ?? 2000 }, value: o.exists ? {} : null }),
      getSlot: async () => { if (o.noTip) throw new Error("t"); return at("tip") ?? 2000; },
      getEpochInfo: async () => ({ blockHeight: at("height") ?? 2000, absoluteSlot: at("tip") ?? 2000 }),
    };
    return X.settleTx({ conn, signatures: [sig], lastValidBlockHeight: 1000, sleep: async () => {}, rounds: 8, ...a }).then((r) => ({ ...r, reads }));
  };
  assert.deepEqual([(await run({ sigs: { S: ok } })).outcome, (await run({ exists: true }, { account: "A" })).outcome], ["landed", "landed"]);
  assert.deepEqual([(await run({ sigs: { S: bad } })).outcome, (await run({ sigs: { S: bad } })).definitive], ["failed", true]);
  assert.notEqual((await run({ sigs: { S: bad } }, { complete: false })).outcome, "failed", "another signature may be missing");
  const e = await run({}); assert.deepEqual([e.outcome, e.definitive, e.reads], ["expired", false, 3], "one height read, then two proof reads");
  for (const [name, o, a] of [
    ["the plain status read does not count", { noHistory: true }], ["the height has not passed", { height: 900 }],
    ["the proof comes from before the expiry slot", { status: (n) => (n > 1 ? 1990 : 2000) }], ["the node is behind getSlot", { status: 2000, tip: (n) => (n > 1 ? 2151 : 2000) }],
    ["both are behind a slot already seen", { seen: 2151 }], ["no second source", { noTip: true }],
    ["the account answer is from before the purchase", {}, { account: "A", minSlot: 2001 }], ["nothing to look for", {}, { signatures: [] }],
    ["it was visible and is not any more", { sigs: { get S() { return this.n = (this.n || 0) + 1, this.n === 1 ? { ...ok, confirmationStatus: "processed" } : null; } } }],
  ]) assert.equal((await run(o, a)).outcome, "unknown", name);
  // a slot from the future does not block the proof for good
  const conn = { getSignatureStatuses: async () => ({ context: { slot: 2000 }, value: [null] }), getSlot: async () => 2000, getEpochInfo: async () => ({ blockHeight: 2000, absoluteSlot: 2000 }) };
  for (const [min, outcome] of [[4, "unknown"], [6, "expired"]]) {
    X._resetSlotsForTests(); X.noteSlot(9e9, Date.now() - min * 60_000);
    assert.equal((await X.settleTx({ conn, signatures: [sig], lastValidBlockHeight: 1000, sleep: async () => {}, rounds: 8 })).outcome, outcome);
  }
  // refused in preflight: definitive, but the account is asked first
  assert.deepEqual([(await run({}, { neverSent: true, account: "A" })).definitive, (await run({ exists: true }, { neverSent: true, account: "A" })).outcome], [true, "landed"]);
  assert.equal((await run({ acct: 10 }, { neverSent: true, account: "A", minSlot: 2000 })).outcome, "unknown", "that node had not reached the purchase");
  // without its own last valid height: 300 blocks after the highest of the first reads
  assert.equal((await run({ height: (n) => 1000 + (n > 4 ? 299 : 0) }, { lastValidBlockHeight: null, rounds: 12 })).outcome, "unknown");
  assert.equal((await run({ height: (n) => 1000 + (n > 4 ? 301 : 0) }, { lastValidBlockHeight: null, rounds: 12 })).outcome, "expired");
});

t("never more than was bought is deposited or sold, whatever else the wallet holds", async () => {
  const add = () => { CUR.base += 40_000_000_000n; CUR.mark(); };
  const dep = await go({ buy: (a) => { a.on_signed("BUYSIG"); const r = CUR.landBuy(a.amount); add(); return { ...r, amount_out_landed: null, amount_out_source: "quote" }; } });
  assert.equal(BigInt(dep.builds[0].x), (CUR.bought * 9900n) / 10000n);
  closeAll();
  const sold = await go({ sendError: new Error("Simulation failed: x"), beforeSendError: add });
  assert.equal(CUR.sold, CUR.bought); assert.equal(CUR.base, 40_000_000_000n); assert.equal(sold.res.runup_unwind.sold, true);
});

// ── Fuzz ─────────────────────────────────────────────────────────────────────
for (const [variant, V] of Object.entries({ plain: {}, "history search failing": { hist: 0.3 }, "nodes up to 260 slots behind": { far: 260 }, "operator trades the token by hand": { hand: 1, other: 0.2 } }))
t(`fuzz (${variant}): lost answers, late landings, lagging and failing nodes, outages, kills`, async () => {
  const runs = Number(process.env.RUNUP_FUZZ_RUNS || 500), seen = {};
  let x = Number(process.env.RUNUP_FUZZ_SEED || 20261228);
  const rnd = () => { x = (Math.imul(x ^ (x >>> 15), 0x2c1b3c6d) + 0x9e3779b9) | 0; let y = x; y ^= y >>> 12; y = Math.imul(y, 0x297a2d39); y ^= y >>> 15; return (y >>> 0) / 2 ** 32; };
  const file = path.join(process.env.MERIDIAN_DATA_DIR ?? ROOT, "runup-pending.json");
  const quiet = console.error, quietOut = console.log; console.error = () => {}; console.log = () => {};
  const bad = [], fsync = fs.fsyncSync; fs.fsyncSync = () => {}; // thousands of record writes
  try {
    for (let i = 0; i < runs; i++) {
      const seed = x, pre = rnd() < 0.5 ? 0n : 90_000_000_000n, f = rnd() < 0.5 ? 0 : 0.35, l = rnd() < 0.5 ? 0 : 0.35, far = rnd() < 0.5 ? 40 : V.far ?? 150;
      // a provider outage: from the nth read on, for a while, nothing answers
      let reads = 0; const outAt = rnd() < 0.4 ? Math.floor(rnd() * 14) : Infinity, outLen = 10 + Math.floor(rnd() * 150);
      let calls = { buy: 0, deposit: 0 }, dead = false, disk = null, killAt = rnd() < 0.4 ? Math.floor(rnd() * 45) : -1, step = 0;
      closeAll(); D._clearUndoneForTests(); notices = []; Object.assign(config.screening, DEFAULTS);
      const die = () => { if (!dead && step++ === killAt) { dead = true; disk = fs.existsSync(file) ? fs.readFileSync(file) : null; } if (dead) throw new Error("killed"); };
      const s = CUR = scenario({ base: pre, fail: () => { die(); const n = reads++; return (n >= outAt && n < outAt + outLen) || rnd() < f; }, lag: () => (rnd() < l ? Math.floor(rnd() * far) : 0) });
      const noHist = V.hist && rnd() < V.hist; let hand = 0n;
      s.noHistory = () => (noHist && s.slot < 40_000) || rnd() < (V.hist ?? 0) / 3; // for ≈ 2 h
      if (V.hand && rnd() < 0.5) for (let q = 0; q < 3; q++) {
        const up = rnd() < 0.6, amt = BigInt(1 + Math.floor(rnd() * 9e9));
        s.later.push({ slot: s.slot + 1 + Math.floor(rnd() * 900), run: () => { const own = pre + hand, d = up ? amt : -(amt < own ? amt : own); if (s.base + d < 0n) return; hand += d; s.base += d; s.mark(); s.txs.set(`HAND${q}`, { slot: s.slot, out: 1n }); } });
      }
      // what a sent transaction does: lands now, lands later, never lands, or fails on chain; the answer may be lost
      const fate = (sig, land) => {
        const k = rnd(), later = 1 + Math.floor(rnd() * 145);
        if (k < 0.45) return { r: land(), now: true };
        if (k < 0.65) { s.later.push({ slot: s.slot + later, run: land }); return {}; }
        if (k < 0.8) { s.later.push({ slot: s.slot + later, run: () => s.txs.set(sig, { slot: s.slot, err: "x" }) }); return {}; }
        return {};
      };
      const swap = (a, name, land) => {
        die();
        if (rnd() < 0.1) return { success: false, error: "Swap V2 order failed: 429" };
        const own = rnd() >= (V.other ?? 0.02), sig = `${name}${s.txs.size}_${step}`;
        try { a.on_signed(own ? sig : null); } catch (e) { return { success: false, error: e.message }; }
        die();
        if (name === "BUY") calls.buy++;
        const t = fate(sig, () => land(sig)); die();
        if (t.now && !t.r.error && rnd() < 0.6) return rnd() < 0.7 ? t.r : { ...t.r, amount_out_landed: null, amount_out_source: "quote" };
        return { success: false, error: "fetch failed" };
      };
      s.buy = (a) => swap(a, "BUY", (sig) => s.landBuy(a.amount, { tx: sig }));
      s.sell = (a) => swap(a, "SELL", (sig) => s.landSell(BigInt(a.amount_raw), sig));
      const land = s.landDeposit;
      s.landDeposit = (tx, keep) => {
        if (BigInt(tx.x) === 0n) { die(); return land(tx, keep); } // the ladder
        calls.deposit++; die();
        const ok = () => (s.base < BigInt(tx.x) ? (s.txs.set("DEPOSITSIG", { slot: s.slot, err: "funds" }), { bad: true }) : land(tx, keep));
        if (rnd() < 0.15) throw Object.assign(new Error("Simulation failed. \nMessage: x"), { attemptSignatures: ["DEPOSITSIG"], attemptSignaturesComplete: true });
        const t = fate("DEPOSITSIG", ok); die();
        if (t.now && !t.r.bad && rnd() < 0.6) return t.r;
        const known = rnd() < 0.7;
        throw Object.assign(new Error("block height exceeded"), { attemptSignatures: known ? ["DEPOSITSIG"] : [], attemptSignaturesComplete: known });
      };
      const r = await T.run(s).catch((e) => ({ res: { success: false, error: e.message } }));
      const bought = () => s.bought ?? 0n, held = () => s.base - pre - hand;
      const check = (cond, what) => { if (!cond) bad.push([seed, i, what]); };
      const twoSided = () => [...s.accounts.keys()][0] ?? null;
      // a new process: the file as it was at the kill, nothing else
      const restart = () => { if (disk) fs.writeFileSync(file, disk); else fs.rmSync(file, { force: true }); P._reloadPendingForTests(); X._resetSlotsForTests(); notices = []; dead = false; killAt = -1; };
      if (dead) restart();
      else if (!r.res.success && held() > 0n) check(P.pendingEntries().length === 1 && notices.length > 0, "tokens left without a record and a notice");
      for (let k = 0; k < 160 && P.pendingEntries().length; k++) { s.advance(900); await executor.settlePendingRunupEntries(); if (dead) restart(); }
      s.advance(2000);
      const pos = twoSided();
      const opened = notices.some(([k]) => ["undone", "gone", "given_up", "none"].includes(k));
      check(P.pendingEntries().length === 0, "settles in the end");
      check((s.sold ?? 0n) <= bought(), "sold more than was bought");
      check(s.base >= pre + hand, "sold or deposited tokens that are not its own"); check(s.accounts.size <= 1, "one position");
      check(!["unknown", "unresolved", "stranded"].includes(notices.at(-1)?.[0]), "an open case is always closed with a word");
      check(calls.buy <= 1 && calls.deposit <= 1, "one buy, one deposit");
      if (pos && s.deposited > 0n) {
        const row = state.getTrackedPosition(pos);
        check(row && !row.closed && !row.adopted, "a landed position is tracked as the bot's");
        check(!opened, "said nothing was opened although the position exists");
        check((s.sold ?? 0n) === 0n, "sold although the deposit landed");
      } else if (held() > 0n) check(notices.some(([k]) => k === "given_up"), `tokens left silently (${held()})`);
      if (r.res.success && !r.res.entry_shape && r.res.position) check(bought() === 0n, "a ladder beside a landed purchase");
      const end = pos && s.deposited > 0n ? "position" : bought() > 0n ? (held() > 0n ? "left" : "sold back") : "no purchase"; seen[end] = (seen[end] || 0) + 1;
    }
  } finally { fs.fsyncSync = fsync; console.error = quiet; console.log = quietOut; }
  assert.deepEqual([...new Set(bad.map((b) => b[2].replace(/\d+/, "N")))].map((w) => [w, bad.find((b) => b[2].replace(/\d+/, "N") === w)]), [], `${bad.length} violations in ${runs} runs; ${JSON.stringify(seen)}`);
  assert.ok(seen.position > runs / 20 && seen["sold back"] > runs / 20 && seen["no purchase"] > runs / 20, JSON.stringify(seen));
  if (process.env.RUNUP_FUZZ_RUNS) console.error(`FUZZSTAT ${variant} ${JSON.stringify(seen)}`);
});

// ── What the model reads ─────────────────────────────────────────────────────
test("the removed sentences are gone from every mode, and nothing else changed in shadow / off", async () => {
  const { buildSystemPrompt } = await import("../prompt.js");
  const src = { "prompt.js": read("prompt.js"), "index.js": read("index.js"), "screener-goal.js": read("screener-goal.js"), "tools/definitions.js": read("tools/definitions.js") };
  for (const [f, s] of Object.entries(src)) {
    for (const gone of [...REMOVED.prompt, ...REMOVED.candidate]) assert.ok(!s.includes(gone.trim()), `${f}: ${gone.slice(0, 50)}`);
    assert.doesNotMatch(s, /ANTI-LVR|is a CHASE|chasing pumps|mid-pump|GTA6-SOL 2026-08-22/i, f);
  }
  assert.match(src["screener-goal.js"], /pool_price_change: \$\{window\}/, "the data line stays");
  const text = (mode, role = "SCREENER") => { config.screening.runupEntryMode = mode; return buildSystemPrompt(role, {}, []).replace(/Timestamp: \S+/, ""); };
  // the base commit's own builder, given this process's settings
  const base = await import(path.join(fs.realpathSync(baseTree()), "prompt.js"));
  const { config: baseConfig } = await import(path.join(fs.realpathSync(baseTree()), "config.js"));
  for (const k of ["screening", "management", "strategy"]) Object.assign(baseConfig[k], config[k]);
  const before = base.buildSystemPrompt("SCREENER", {}, []).replace(/Timestamp: \S+/, "");
  for (const gone of REMOVED.prompt) assert.ok(before.includes(gone), `was there: ${gone.slice(0, 50)}`);
  assert.equal(text("off"), text("shadow"));
  assert.doesNotMatch(text("shadow"), /RUN-UP|runup/i);
  const sentence = R.runupPromptSentence(R.runupEntryConfig(DEFAULTS, {}));
  assert.ok(text("enforce").includes(`3. ${sentence}\n`), "enforce tells the model about it");
  assert.equal(text("enforce").replace(`3. ${sentence}\n`, ""), text("shadow"), "enforce adds exactly one item");
  assert.match(sentence, /54 bins below \/ 5 above the price on its own \(you still pass bins_above=0; naming shape=curve or shape=bidask keeps your own SOL-only ladder instead\)/);
  for (const role of ["MANAGER", "GENERAL"]) { assert.equal(text("enforce", role), text("off", role)); assert.doesNotMatch(text("enforce", role), /runupEntry/); }
});

test("the candidate line: enforce only, at or over the threshold", () => {
  const cfg = R.runupEntryConfig(DEFAULTS, {});
  const line = (changePct, c = cfg) => R.runupCandidateLine({ changePct, binStep: 100, timeframe: "1h" }, c);
  assert.equal(line(31), "  runup_entry: pool +31.0 % in 1h — a deploy here opens 54 bins below / 5 above (≈ 8 % bought as the token)");
  assert.equal(line(19.9), null); assert.equal(line(null), null);
  for (const mode of ["shadow", "off"]) { assert.equal(line(31, { ...cfg, mode }), null); assert.equal(R.runupPromptSentence({ ...cfg, mode }), null); }
  assert.match(read("screener-goal.js"), /sameWindow && !isProCandidate\(pool\) \? runupCandidateLine\(\{ changePct: pool\.price_change_pct, binStep: pool\.bin_step, timeframe: s\.timeframe \}/);
});

// ── Settings ─────────────────────────────────────────────────────────────────
test("update_config, reload and the menu", async () => {
  const set = (changes) => executor.executeTool("update_config", { changes });
  Object.assign(config.screening, { ...DEFAULTS, runupEntryMode: "shadow" });
  for (const [k, v] of [["runupEntryMode", "on"], ["runupEntryMinChangePct", 0], ["runupEntryBinsBelow", 34], ["runupEntryBinsBelow", 65], ["runupEntryBinsAbove", 0], ["runupEntryBinsAbove", 16], ["runupEntryBinsAbove", "x"], ["runupEntryMaxImpactPct", 11]]) {
    assert.equal((await set({ [k]: v })).success, false, `${k} ${v}`);
  }
  assert.equal((await set({ runupEntryBinsBelow: 45, runupEntryBinsAbove: 20 })).success, true, "both together: 66 bins");
  assert.equal((await set({ runupEntryBinsBelow: 60 })).success, false, "81 bins with the 20 above");
  assert.equal((await set({ runupEntryMode: "enforce", runupEntryMinChangePct: "30", runupEntryMaxImpactPct: 1.5 })).success, true);
  assert.deepEqual([config.screening.runupEntryMode, config.screening.runupEntryMinChangePct, config.screening.runupEntryMaxImpactPct], ["enforce", 30, 1.5]);
  const M = await import("../settings-menu.js");
  assert.equal(M.settingValue("runupEntryMaxImpactPct"), 1.5);
  assert.equal((await set({ runupEntryMaxImpactPct: null })).success, true);
  assert.equal(M.settingValue("runupEntryMaxImpactPct"), 2, "shows the straddle's cap it follows"); assert.equal(M.storedSettingValue("runupEntryMaxImpactPct"), null);
  assert.deepEqual(M.parseMenuInput("runupEntryMaxImpactPct", "off"), { ok: true, value: null });
  const { reloadScreeningThresholds } = await import("../config.js");
  reloadScreeningThresholds({ runupEntryMode: "junk", runupEntryBinsAbove: 5 });
  assert.deepEqual([config.screening.runupEntryMode, config.screening.runupEntryBinsAbove], ["shadow", 5]);
});

// ── Grader ───────────────────────────────────────────────────────────────────
test("grader: two-sided entries counted, fallbacks and shadow apart, keep never decided from the records alone", async () => {
  const { EXPERIMENTS } = await import("../scripts/experiments/definitions.js");
  const { gradeExperiment } = await import("../scripts/experiments/lib.js");
  const def = EXPERIMENTS.find((e) => e.id === "runup-entry");
  assert.equal(def.autoPromote, false);
  const rec = (o) => ({ position: "P", owner: "bot", recorded_at: "2026-12-29T05:00:00Z", minutes_held: 60, amount_sol: 1, pnl_sol_net: 0.02, pnl_pct: 2, entry_tvl: 200_000, ...o });
  const two = (o) => rec({ entry_shape: "runup_two_sided", runup_entry: { change_pct: 30 }, entry_cost_sol: 0.001, ...o });
  const grade = (rows, now = "2026-12-30T00:00:00Z") => gradeExperiment(def, rows, { cfg: { runupEntryMode: "enforce" }, now: Date.parse(now) });
  const g = grade([two(), two({ pnl_sol_net: -0.12, pnl_pct: -12, entry_tvl: 40_000 }), two({ owner: "operator" }), rec({ runup_entry: { fallback: "buy impact 4.10% vs cap 2%" } }), rec({ runup_entry_shadow: { fallback: null } }), rec()]);
  const m = g.metrics;
  assert.equal(g.verdict, "already_enforced"); 
  assert.deepEqual([m.n, m.net_sol, m.disasters, m.entry_cost_sol, m.under_100k, m.sol_only.n, m.shadow.n, m.review_due, m.keep], [2, -0.1, 1, 0.002, 1, 1, 1, false, null]);
  assert.deepEqual([grade([two()], "2027-01-25T00:00:00Z").metrics.review_due, grade([two()], "2027-01-25T00:00:00Z").metrics.keep], [true, null], "positive: the modelled ladder is still needed");
  assert.equal(grade([two({ pnl_sol_net: -0.1 })], "2027-01-25T00:00:00Z").metrics.keep, false);
});
