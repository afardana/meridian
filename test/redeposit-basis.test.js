// Same-range re-deposit and the PnL % basis (redeposit-basis.js, 2026-12-06).
//
// A Meteora-UI Rebalance that keeps the bin range withdraws and re-deposits the whole position in
// one slot: Meteora's gross deposits roughly double, no re-range counter moves, and the live percent
// (pnl_sol / gross deposits) halves. EET-SOL FM34tCS1 2026-12-05: live −29.09 %, real −55.95 %.
// Covered here:
//   (1) the pure classifier (one refresh, split index in either order, what is never a round trip);
//   (2) the EET fixture through the REAL valuation (tools/pnl.js buildPosition via
//       buildPositionsFromMapForTests) and the real state functions, modes off / shadow / enforce,
//       against the PARENT commit's tools/pnl.js (loaded from git into a temp tree);
//   (3) the switch moment: the normal case does not step; a late activation (and enforce → off)
//       re-bases the references once, on a held position too;
//   (4) interactions: external top-up and partial withdrawal after a counted re-deposit, a bot
//       straddle, an adopted position with an adoption basis, the closed-API close path, the json
//       backend restart, adoptOrphanPosition;
//   (5) a seeded property test: off / shadow never change a row field vs the parent; in enforce the
//       SOL figures equal the parent's and the percent is pnl_sol / capital exactly when an
//       independent reference classification counted a round trip, else the parent's.
process.env.OPENAI_API_KEY = "mock-key";
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";

import { test, describe, after, mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const RB = await import("../redeposit-basis.js");
const pnl = await import("../tools/pnl.js");
const state = await import("../state.js");
const { config } = await import("../config.js");
const { heldBasisSwitchedNow } = await import("../hold-observer.js");
const { rowPctBaseSol } = await import("../capital-rebase.js");
const { buildPerfRecord } = await import("../perf-record.js");
const { toStraddleCapitalBasis } = await import("../tools/dlmm.js");
await state.ensureStateInitialized?.();

const FX = JSON.parse(fs.readFileSync(new URL("./fixtures/redeposit-basis-eet.json", import.meta.url), "utf8"));
const SOL = config.tokens.SOL;
const SOL_USD = 59.04;
const json = (v) => JSON.parse(JSON.stringify(v));
const r2 = (v) => Math.round(v * 100) / 100;

// ── (1) the classifier ──────────────────────────────────────────────────────────────────────
describe("classifyMeteoraFlowStep", () => {
  const T0 = Date.parse("2026-12-05T23:35:00Z");
  const seen = (d, w, extra = {}) => ({ deposits_sol: d, withdrawals_sol: w, at: new Date(T0).toISOString(), ...extra });
  const step = (s, d, w, o = {}) => RB.classifyMeteoraFlowStep(s, { deposits_sol: d, withdrawals_sol: w }, { capitalSol: 3, nowMs: T0 + 60_000, ...o });

  test("first sight only seeds; unchanged writes nothing", () => {
    assert.equal(step(null, 3, 0).action, "seed");
    assert.equal(step(null, 3, 0).counted, null);
    const r = step(seen(3, 0), 3, 0);
    assert.equal(r.action, "none");
    assert.equal(r.seen, null);
  });
  test("EET: deposits ◎3 → ◎5.77 and withdrawals +◎2.773 in one refresh is a round trip", () => {
    const r = step(seen(FX.meteora_before.deposits_sol, 0), FX.meteora_after.deposits_sol, FX.meteora_after.withdrawals_sol);
    assert.equal(r.action, "count");
    assert.equal(r.counted.split, false);
    assert.equal(r.counted.deposits_before, 3);
  });
  test("a top-up, a withdrawal, a mismatch, a small change are not round trips", () => {
    assert.equal(step(seen(3, 0), 5, 0).action, "open_half"); // top-up ≥ the minimum: a half that may complete
    assert.equal(step(seen(3, 0), 3, 1).action, "open_half");
    assert.equal(step(seen(3, 0), 5, 1).action, "open_half"); // |ΔD − ΔW| = 1 > tol 0.15
    assert.equal(step(seen(3, 0), 3.3, 0).action, "track"); // 0.3 < min 0.6
    assert.equal(step(seen(3, 0), 3.5, 0.5).action, "track"); // both grew but 0.5 < min 0.6
    assert.equal(step(seen(3, 0), 3.6, 0.6).action, "count"); // exactly the minimum
    assert.equal(step(seen(3, 0), 3.6, 0.45).action, "open_half"); // diff 0.15 ≤ tol but 0.45 < min
    assert.equal(step(seen(3, 0), 5, 2 - 0.15).action, "count"); // diff exactly the tolerance
    assert.equal(step(seen(3, 0), 5, 2 - 0.1501).action, "open_half");
  });
  test("tolerance / minimum floors on a small capital", () => {
    const t = RB.redepositThresholds(0.1);
    assert.equal(t.tol, 0.02);
    assert.equal(t.min, 0.05);
    assert.equal(RB.isRoundTripStep(0.05, 0.07, 0.1), true);
    assert.equal(RB.isRoundTripStep(0.049, 0.049, 0.1), false);
  });
  test("pending bot flow, decreasing totals, unknown capital re-seed; garbage is ignored", () => {
    assert.equal(step(seen(3, 0), 5.77, 2.77, { flowPending: true }).action, "reseed");
    assert.equal(step(seen(3, 1), 5.77, 0.5).action, "reseed");
    assert.equal(step(seen(3, 0), 5.77, 2.77, { capitalSol: 0 }).action, "reseed");
    for (const bad of [NaN, null, undefined, "", "abc", -1, Infinity, true]) {
      const r = RB.classifyMeteoraFlowStep(seen(3, 0), { deposits_sol: bad, withdrawals_sol: 0 }, { capitalSol: 3 });
      assert.equal(r.action, "skip", String(bad));
      assert.equal(r.seen, null);
    }
    assert.equal(step(seen(3, 0), "5.77", "2.77").action, "count", "Meteora sends numeric strings");
  });
  test("split index: deposits first, withdrawals within 15 min → counted when the second half arrives", () => {
    const a = step(seen(3, 0), 5.77, 0);
    assert.equal(a.action, "open_half");
    const b = RB.classifyMeteoraFlowStep(a.seen, { deposits_sol: 5.77, withdrawals_sol: 2.773 }, { capitalSol: 5.77, nowMs: T0 + 10 * 60_000 });
    assert.equal(b.action, "count");
    assert.equal(b.counted.split, true);
    assert.equal(b.counted.deposits_before, 3);
    assert.ok(!b.seen.open_half);
  });
  test("split index: withdrawals first works too; outside the window it does not", () => {
    const a = step(seen(3, 0), 3, 2.77);
    assert.equal(a.action, "open_half");
    assert.equal(RB.classifyMeteoraFlowStep(a.seen, { deposits_sol: 5.77, withdrawals_sol: 2.77 }, { capitalSol: 3, nowMs: T0 + 60_000 + 14 * 60_000 }).action, "count");
    const late = RB.classifyMeteoraFlowStep(a.seen, { deposits_sol: 5.77, withdrawals_sol: 2.77 }, { capitalSol: 3, nowMs: T0 + 60_000 + 16 * 60_000 });
    assert.notEqual(late.action, "count");
  });
  test("an expired half is dropped on an unchanged reading", () => {
    const a = step(seen(3, 0), 5.77, 0);
    const r = RB.classifyMeteoraFlowStep(a.seen, { deposits_sol: 5.77, withdrawals_sol: 0 }, { capitalSol: 3, nowMs: T0 + 60 * 60_000 });
    assert.equal(r.action, "track");
    assert.ok(!r.seen.open_half);
  });
  test("mode parsing and the basis test", () => {
    assert.equal(RB.redepositBasisMode({}), "shadow");
    assert.equal(RB.redepositBasisMode({ redepositBasisMode: "bogus" }), "shadow");
    assert.equal(RB.redepositBasisMode({ redepositBasisMode: "enforce" }), "enforce");
    const t = { amount_sol: 3, redeposit_count: 1 };
    assert.equal(RB.pctBasisSol(t, 5.77, "shadow"), 5.77);
    assert.equal(RB.pctBasisSol(t, 5.77, "off"), 5.77);
    assert.equal(RB.pctBasisSol(t, 5.77, "enforce"), 3);
    assert.equal(RB.pctBasisSol({ amount_sol: 3, rebalance_count: 1 }, 5.77, "off"), 3, "the older counters are unchanged in every mode");
    assert.equal(pnl.pnlPctBasisSol(t, 5.77, "enforce"), 3);
    assert.equal(rowPctBaseSol({ deposit_sol: 5.77 }, 3, t, "enforce"), 3);
    assert.equal(rowPctBaseSol({ deposit_sol: 5.77 }, 3, t), 5.77);
  });
  test("config: the key loads as shadow when absent", () => {
    assert.equal(config.management.redepositBasisMode, "shadow");
  });
  test("update_config accepts the key and validates it to the three modes", () => {
    const src = fs.readFileSync(new URL("../tools/executor.js", import.meta.url), "utf8");
    assert.match(src, /redepositBasisMode: \["management", "redepositBasisMode"\]/);
    assert.match(src, /match\[0\] === "redepositBasisMode" && !\["off", "shadow", "enforce"\]\.includes\(val\)/);
  });
});

// ── harness: the real valuation over a decoded map ────────────────────────────────────────────
const PARENT_COMMIT = "bb4c112";
const gitAt = (wt, args) => execFileSync("git", ["-C", wt, ...args], { stdio: ["ignore", "pipe", "pipe"] });
function hasGit() { try { execFileSync("git", ["--version"], { stdio: "ignore" }); return true; } catch (e) { return e?.code !== "ENOENT"; } }
let parentPnl = null;
async function loadParent() {
  if (parentPnl) return parentPnl;
  const wt = fileURLToPath(new URL("..", import.meta.url));
  assert.doesNotThrow(() => gitAt(wt, ["cat-file", "-e", `${PARENT_COMMIT}^{commit}`]), `reference commit ${PARENT_COMMIT} is missing`);
  const parentSrc = gitAt(wt, ["show", `${PARENT_COMMIT}:tools/pnl.js`]).toString();
  assert.ok(!parentSrc.includes("redeposit"), "the reference is the pre-change valuation");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rdparent-"));
  for (const e of fs.readdirSync(wt)) if (e !== "tools" && e !== ".git") fs.symlinkSync(path.join(wt, e), path.join(dir, e));
  fs.mkdirSync(path.join(dir, "tools"));
  for (const e of fs.readdirSync(path.join(wt, "tools"))) if (e !== "pnl.js") fs.symlinkSync(path.join(wt, "tools", e), path.join(dir, "tools", e));
  fs.writeFileSync(path.join(dir, "tools", "pnl.js"), parentSrc);
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  parentPnl = await import(path.join(dir, "tools", "pnl.js"));
  return parentPnl;
}

const jsonRes = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, statusText: "x", headers: new Headers(), json: async () => body, text: async () => JSON.stringify(body) });
const WALLET = FX.wallet;
const XMINT = FX.token_x_mint;
const ON = FX.on_chain_after_zap;
const perBaseAt = (bin) => Math.pow(1 + FX.bin_step / 1e4, bin) * 1e-3;

// Positions in play: address → { pool, meteora: {dep, wd, fees} | garbage, active, x, y, lower, upper }
const POS = new Map();
function decodedMap() {
  const map = new Map();
  for (const [pos, d] of POS) {
    map.set(d.pool, {
      lbPair: { tokenXMint: { toString: () => XMINT }, tokenYMint: { toString: () => SOL }, activeId: d.active, binStep: FX.bin_step },
      tokenX: { mint: { decimals: 6 } }, tokenY: { mint: { decimals: 9 } },
      lbPairPositionsData: [{
        publicKey: { toString: () => pos },
        positionData: {
          lowerBinId: d.lower, upperBinId: d.upper,
          totalXAmount: String(Math.round(d.x * 1e6)), totalYAmount: String(Math.round(d.y * 1e9)),
          feeX: "0", feeY: "0",
          positionBinData: [{ binId: d.lower, positionXAmount: "0", positionYAmount: String(Math.round(d.y * 1e9)) }, { binId: d.upper, positionXAmount: String(Math.round(d.x * 1e6)), positionYAmount: "0" }],
        },
      }],
    });
  }
  return map;
}
function routeFetch() {
  globalThis.fetch = (url) => {
    const u = String(url);
    if (u.includes("datapi.jup.ag")) {
      const nowIso = new Date(Date.now() - 3000).toISOString();
      return Promise.resolve(jsonRes([
        { id: SOL, usdPrice: SOL_USD, updatedAt: nowIso, symbol: "SOL" },
        { id: XMINT, usdPrice: perBaseAt(ON.active_bin) * SOL_USD, updatedAt: nowIso, symbol: "EET" },
      ]));
    }
    if (u.includes("/pnl?")) {
      const entry = [...POS.entries()].find(([, d]) => u.includes(d.pool));
      const [pos, d] = entry;
      const m = d.meteora;
      return Promise.resolve(jsonRes({ positions: [{
        positionAddress: pos, poolAddress: d.pool, owner: WALLET,
        allTimeDeposits: { total: { sol: m.dep, usd: Number(m.dep) * SOL_USD } },
        allTimeWithdrawals: { total: { sol: m.wd, usd: Number(m.wd) * SOL_USD } },
        allTimeFees: { total: { sol: m.fees ?? 0, usd: Number(m.fees ?? 0) * SOL_USD } },
        createdAt: 1_796_512_428, tokenX: "EET", tokenY: "SOL",
        feePerTvl24h: 4, isOutOfRange: false,
      }] }));
    }
    return Promise.reject(new Error("no pool detail in this test"));
  };
}
async function readRows(P) {
  P.resetMeteoraCacheForTests();
  P.resetPoolDiscoveryCacheForTests();
  P.resetPriceFeedForTests?.();
  P.setLatestSigReaderForTests(() => "sigA");
  const r = await P.buildPositionsFromMapForTests(WALLET, decodedMap());
  return r.positions;
}
const rowOf = (rows, pos) => rows.find((r) => r.position === pos);

const NOW0 = Date.parse(FX.meteora_before.at);
let savedCfg = null;
function setup() {
  savedCfg = { mode: config.management.redepositBasisMode, sig: config.pnl.signatureCheckIntervalSec, mkt: config.management.marketPnlDisplayEnabled };
  config.pnl.signatureCheckIntervalSec = 1e9;
  config.management.marketPnlDisplayEnabled = false;
  mock.timers.enable({ apis: ["Date"], now: NOW0 });
  routeFetch();
}
function teardown() {
  mock.timers.reset();
  POS.clear();
  config.management.redepositBasisMode = savedCfg.mode;
  config.pnl.signatureCheckIntervalSec = savedCfg.sig;
  config.management.marketPnlDisplayEnabled = savedCfg.mkt;
}
let addrSeq = 0;
function newPosition({ held = false, capital = FX.capital_sol, extra = {} } = {}) {
  const n = String(++addrSeq).padStart(4, "0");
  const pos = `RdPos${n}${"1".repeat(39 - n.length)}`;
  const pool = `RdPoo${n}${"1".repeat(39 - n.length)}`;
  POS.set(pos, { pool, active: ON.active_bin, x: ON.x, y: ON.y, lower: FX.range.lower, upper: FX.range.upper, meteora: { dep: FX.meteora_before.deposits_sol, wd: 0, fees: FX.meteora_before.fees_sol } });
  state.trackPosition({ position: pos, pool, pool_name: FX.pair, strategy: "spot", bin_range: { min: FX.range.lower, max: FX.range.upper }, amount_sol: capital, active_bin: ON.active_bin, bin_step: FX.bin_step, initial_value_usd: capital * SOL_USD });
  const t = state.getTrackedPosition(pos);
  Object.assign(t, { adopted: true, adopted_at: new Date(NOW0 - 20 * 60_000).toISOString(), ...extra });
  if (held) state.setPositionHold(pos, true, "test");
  return pos;
}
const NEW_FIELDS = ["meteora_flow_seen", "redeposit_count", "redeposit_events", "redeposit_first_at", "pct_basis_redeposit", "pct_basis_switched_at", "hold_resume_rebase_reason", "hold_peak_reseed"];
const PCT_FIELDS = ["pnl_pct", "pnl_pct_sol", "effective_pnl_pct", "pnl_pct_derived", "fee_yield_pct", "il_pct", "pnl_pct_usd", "pnl_pct_reported", "pnl_pct_diff", "hold_thin_limit_pnl_pct", "pnl_net_est_pct"];
const stripNew = (t) => { const o = json(t); for (const k of NEW_FIELDS) delete o[k]; return o; };
function restore(pos, snap) {
  const row = state.getTrackedPosition(pos);
  for (const k of Object.keys(row)) delete row[k];
  Object.assign(row, json(snap));
}
const afterMeteora = () => ({ dep: FX.meteora_after.deposits_sol, wd: FX.meteora_after.withdrawals_sol, fees: FX.meteora_after.fees_sol });

// ── (2) EET through the real valuation, against the parent ─────────────────────────────────────
describe("EET-SOL FM34tCS1 through the real valuation", () => {
  test("off / shadow rows equal the parent's; enforce measures the reading after the re-deposit on the capital, with no step", async (t) => {
    if (!hasGit()) { t.skip("no git"); return; }
    const parent = await loadParent();
    setup();
    try {
      const out = {};
      for (const mode of ["off", "shadow", "enforce"]) {
        config.management.redepositBasisMode = mode;
        const pos = newPosition();
        // A: 23:35:13, Meteora still on the pre-rebalance totals
        const snapA = json(state.getTrackedPosition(pos));
        const pA = rowOf(await readRows(parent), pos);
        restore(pos, snapA);
        const nA = rowOf(await readRows(pnl), pos);
        // B: 23:35:19, the refresh that carries the re-deposit
        mock.timers.setTime(Date.parse(FX.meteora_after.at));
        POS.get(pos).meteora = afterMeteora();
        const snapB = json(state.getTrackedPosition(pos));
        const pB = rowOf(await readRows(parent), pos);
        const trackedParent = json(state.getTrackedPosition(pos));
        restore(pos, snapB);
        const nB = rowOf(await readRows(pnl), pos);
        const tracked = json(state.getTrackedPosition(pos));
        out[mode] = { pA, nA, pB, nB, tracked, trackedParent };
        mock.timers.setTime(NOW0);
      }
      // A: before the refresh every mode reads the parent's figure (deposits = capital).
      for (const mode of ["off", "shadow", "enforce"]) assert.deepStrictEqual(json(out[mode].nA), json(out[mode].pA), `${mode} A`);
      // off / shadow: B equal to the parent's row
      assert.deepStrictEqual(json(out.off.nB), json(out.off.pB), "off B");
      assert.deepStrictEqual(json(out.shadow.nB), json(out.shadow.pB), "shadow B");
      // off writes nothing new; shadow only its own fields
      assert.deepStrictEqual(json(out.off.tracked), json(out.off.trackedParent), "off: tracked row as the parent leaves it");
      for (const k of NEW_FIELDS) assert.equal(out.off.tracked[k], undefined, `off writes no ${k}`);
      assert.deepStrictEqual(stripNew(out.shadow.tracked), stripNew(out.shadow.trackedParent), "shadow: only the new fields differ");
      assert.equal(out.shadow.tracked.redeposit_count, 1);
      const ev = out.shadow.tracked.redeposit_events[0];
      assert.equal(ev.mode, "shadow");
      assert.equal(ev.deposits_before, 3);
      assert.equal(ev.capital_sol, 3);
      assert.equal(ev.split, false);
      // the percents are the ones the log line prints
      const L = out.shadow.pB.pnl_sol_rule;
      assert.equal(ev.live_pct_before, r2((L / FX.meteora_after.deposits_sol) * 100));
      assert.equal(ev.pct_on_capital, r2((L / 3) * 100));
      assert.equal(ev.live_pct_before, out.shadow.pB.pnl_pct, "the live (diluted) figure is the parent's");
      // enforce: SOL figures equal, percent on ◎3.0, no step against A, no re-base
      const e = out.enforce;
      assert.equal(e.nB.pnl_sol_rule, e.pB.pnl_sol_rule);
      assert.equal(e.nB.deposit_sol, e.pB.deposit_sol);
      assert.equal(e.nB.withdraw_sol, e.pB.withdraw_sol);
      assert.equal(e.nB.pnl_true_usd, e.pB.pnl_true_usd);
      assert.equal(e.nB.pnl_pct, r2((e.pB.pnl_sol_rule / 3) * 100));
      assert.ok(Math.abs(e.nB.pnl_pct - e.nA.pnl_pct) < 0.5, `continuous: A ${e.nA.pnl_pct}% → B ${e.nB.pnl_pct}%`);
      assert.ok(Math.abs(e.pB.pnl_pct - e.pA.pnl_pct) > 1.4, `the parent steps: A ${e.pA.pnl_pct}% → B ${e.pB.pnl_pct}%`);
      assert.equal(e.tracked.pct_basis_redeposit, true);
      assert.equal(e.tracked.pct_basis_switched_at, undefined, "no re-base in the normal case");
      assert.equal(e.tracked.hold_resume_rebase, undefined);
      // the closed record's figures (Meteora's): on the capital the booked percent is −55.95 %
      assert.equal(r2((FX.final.pnl_sol / FX.capital_sol) * 100), FX.final.booked_pct);
      assert.equal(r2((FX.final.pnl_sol / FX.meteora_after.deposits_sol) * 100), r2(FX.final.pnl_pct_meteora));
    } finally { teardown(); }
  });

  test("the same refresh on HOLD: counted by the valuation both hold branches read", async () => {
    setup();
    try {
      config.management.redepositBasisMode = "enforce";
      const pos = newPosition({ held: true });
      await readRows(pnl);
      mock.timers.setTime(Date.parse(FX.meteora_after.at));
      POS.get(pos).meteora = afterMeteora();
      const row = rowOf(await readRows(pnl), pos);
      const t = state.getTrackedPosition(pos);
      assert.equal(t.hold_mode, true);
      assert.equal(t.redeposit_count, 1);
      assert.equal(row.pnl_pct, r2((row.pnl_sol_rule / 3) * 100));
      assert.equal(t.pct_basis_switched_at, undefined);
    } finally { teardown(); }
  });
});

// ── (3) the switch moment ─────────────────────────────────────────────────────────────────────
describe("late activation re-bases the references once", () => {
  async function countedInShadow({ held = false } = {}) {
    config.management.redepositBasisMode = "shadow";
    const pos = newPosition({ held });
    await readRows(pnl);
    mock.timers.setTime(Date.parse(FX.meteora_after.at));
    POS.get(pos).meteora = afterMeteora();
    await readRows(pnl);
    return pos;
  }

  test("shadow → enforce on an open position: one re-base, then the evaluator re-bases the peak", async () => {
    setup();
    try {
      const pos = await countedInShadow();
      const t = state.getTrackedPosition(pos);
      Object.assign(t, { peak_pnl_pct: 1.2, trailing_active: true, pnl_tick_history: [1, 1.1, 1.2], pending_exit_action: "TRAILING_TP", pending_exit_count: 1, pending_peak_pnl_pct: 1.3, pending_peak_confirm_count: 1 });
      const peakBefore = t.peak_pnl_pct;
      config.management.redepositBasisMode = "enforce";
      mock.timers.setTime(Date.parse(FX.meteora_after.at) + 5000);
      const row = rowOf(await readRows(pnl), pos);
      assert.equal(row.pnl_pct, r2((row.pnl_sol_rule / 3) * 100));
      assert.equal(t.pct_basis_redeposit, true);
      assert.ok(t.pct_basis_switched_at);
      assert.equal(t.trailing_active, false);
      assert.deepEqual(t.pnl_tick_history, []);
      assert.equal(t.pending_exit_action, null);
      assert.equal(t.pending_peak_pnl_pct, null);
      assert.equal(t.hold_resume_rebase, true);
      assert.equal(t.hold_resume_rebase_reason, "redeposit_basis");
      assert.equal(t.peak_pnl_pct, peakBefore, "not multiplied: the peak is re-based by the next trusted reading");
      // the evaluator (same tick) re-bases the peak on this trusted reading on the new basis
      state.updatePnlAndCheckExits(pos, { ...row, pnl_management_ready: true }, config.management);
      assert.equal(t.peak_pnl_pct, row.pnl_pct);
      assert.equal(t.hold_resume_rebase, false);
      assert.equal(t.hold_resume_rebase_reason, undefined);
      // a further enforce reading does not re-base again
      const stamp = t.pct_basis_switched_at;
      mock.timers.setTime(Date.parse(FX.meteora_after.at) + 10_000);
      await readRows(pnl);
      assert.equal(t.pct_basis_switched_at, stamp);
      // enforce → off steps back to Meteora's deposits: re-based once more
      config.management.redepositBasisMode = "off";
      mock.timers.setTime(Date.parse(FX.meteora_after.at) + 15_000);
      const rowOff = rowOf(await readRows(pnl), pos);
      assert.equal(rowOff.pnl_pct, r2((rowOff.pnl_sol_rule / FX.meteora_after.deposits_sol) * 100));
      assert.equal(t.pct_basis_redeposit, false);
      assert.notEqual(t.pct_basis_switched_at, stamp);
      assert.equal(t.hold_resume_rebase, true);
    } finally { teardown(); }
  });

  test("on HOLD: the held high is reset to the reading, the latch zeroed, the thin-limit state dropped; the hold branch skips that tick once", async () => {
    setup();
    try {
      const pos = await countedInShadow({ held: true });
      const t = state.getTrackedPosition(pos);
      Object.assign(t, { hold_peak_pnl_pct: 4.0, hold_giveback_alert_pp: 10, hold_giveback_alert_at: "x", hold_thin_limit: { ref: { pnl_pct: -1, bin: -618, at: "x" }, streak: null } });
      config.management.redepositBasisMode = "enforce";
      mock.timers.setTime(Date.parse(FX.meteora_after.at) + 5000);
      const row = rowOf(await readRows(pnl), pos);
      assert.equal(t.hold_peak_pnl_pct, row.pnl_pct);
      assert.equal(t.hold_giveback_alert_pp, 0);
      assert.equal(t.hold_giveback_alert_at, null);
      assert.equal(t.hold_thin_limit, null);
      assert.equal(heldBasisSwitchedNow(pos, t, Date.now()), true);
      assert.equal(heldBasisSwitchedNow(pos, t, Date.now()), false, "once per switch");
      assert.equal(heldBasisSwitchedNow("other", { pct_basis_switched_at: new Date(Date.now() - 10 * 60_000).toISOString() }, Date.now()), false, "an old stamp is not acted on");
    } finally { teardown(); }
  });

  test("on HOLD with an unusable reading: the held high is reseeded from the next reading, not the frozen peak", () => {
    const pos = newPosition({ held: true });
    const t = state.getTrackedPosition(pos);
    Object.assign(t, { redeposit_count: 1, peak_pnl_pct: 2.5, hold_peak_pnl_pct: 4.0 });
    state.noteRedepositReading(pos, { mode: "enforce", pnlSol: -0.1, depositsSol: 5.77, usable: false, pctNow: -3.3 });
    assert.equal(t.hold_peak_pnl_pct, null);
    assert.equal(t.hold_peak_reseed, true);
    state.noteHoldPeakReading(pos, -3.1);
    assert.equal(t.hold_peak_pnl_pct, -3.1);
    assert.equal(t.hold_peak_reseed, undefined);
  });

  test("normal case: a switch with no change of the basis value does not re-base", () => {
    const pos = newPosition();
    const t = state.getTrackedPosition(pos);
    t.redeposit_count = 1;
    // deposits not above the capital: the flag stays off, nothing is written
    assert.equal(state.noteRedepositReading(pos, { mode: "enforce", pnlSol: -0.1, depositsSol: 3.0 }), null);
    assert.equal(t.pct_basis_redeposit, undefined);
  });

  test("a capital re-base pending owns the references: the flag flips, no second re-base", () => {
    const pos = newPosition();
    const t = state.getTrackedPosition(pos);
    Object.assign(t, { redeposit_count: 1, capital_rebase_pending: { from_sol: 5.77, to_sol: 3 } });
    state.noteRedepositReading(pos, { mode: "enforce", pnlSol: -0.1, depositsSol: 5.77 });
    assert.equal(t.pct_basis_redeposit, true);
    assert.equal(t.pct_basis_switched_at, undefined);
  });
});

// ── (4) interactions ──────────────────────────────────────────────────────────────────────────
describe("interactions", () => {
  async function counted(mode = "enforce", { held = false } = {}) {
    config.management.redepositBasisMode = mode;
    const pos = newPosition({ held });
    await readRows(pnl);
    mock.timers.setTime(Date.parse(FX.meteora_after.at));
    POS.get(pos).meteora = afterMeteora();
    const row = rowOf(await readRows(pnl), pos);
    return { pos, row };
  }

  test("external top-up after a counted re-deposit: the reconciler moves the capital, the percent follows it, nothing is counted twice", async () => {
    setup();
    try {
      const { pos } = await counted();
      const t = state.getTrackedPosition(pos);
      POS.get(pos).meteora = { ...afterMeteora(), dep: FX.meteora_after.deposits_sol + 1.0 };
      POS.get(pos).y += 1.0;
      mock.timers.setTime(Date.parse(FX.meteora_after.at) + 60_000);
      const row = rowOf(await readRows(pnl), pos);
      state.updatePnlAndCheckExits(pos, { ...row, pnl_management_ready: true }, config.management);
      assert.ok(Math.abs(t.amount_sol - 4.0) < 0.01, `reconciler booked the top-up (amount_sol ${t.amount_sol})`);
      assert.equal(t.redeposit_count, 1, "a top-up is not a round trip");
      mock.timers.setTime(Date.parse(FX.meteora_after.at) + 65_000);
      const row2 = rowOf(await readRows(pnl), pos);
      assert.equal(row2.pnl_pct, r2((row2.pnl_sol_rule / t.amount_sol) * 100));
    } finally { teardown(); }
  });

  test("partial withdrawal on HOLD after a counted re-deposit: the capital sync and the cost-basis marker still work", async () => {
    setup();
    try {
      const { pos } = await counted("enforce", { held: true });
      const t = state.getTrackedPosition(pos);
      POS.get(pos).meteora = { ...afterMeteora(), wd: FX.meteora_after.withdrawals_sol + 1.5 };
      POS.get(pos).y = Math.max(0, POS.get(pos).y - 1.36);
      mock.timers.setTime(Date.parse(FX.meteora_after.at) + 60_000);
      const row = rowOf(await readRows(pnl), pos);
      assert.equal(t.redeposit_count, 1, "a withdrawal alone is not counted");
      const r = state.noteHoldCapitalReading(pos, { ...row, pnl_management_ready: true }, config.management);
      assert.equal(r.capitalChanged, true);
      assert.ok(t.amount_sol < 2, `capital reduced (${t.amount_sol})`);
      assert.ok(t.avg_cost_basis_pending, "cost-basis marker opened");
      assert.equal(rowPctBaseSol({ deposit_sol: 5.77 }, t.amount_sol, t, "enforce"), t.amount_sol, "the clean-reading base mirrors the live basis");
    } finally { teardown(); }
  });

  test("a bot straddle on a counted position: still on the capital, the basis does not step, later round trips are covered", async () => {
    setup();
    try {
      const { pos } = await counted();
      const t = state.getTrackedPosition(pos);
      assert.equal(t.pct_basis_redeposit, true);
      t.straddle_count = 1;
      mock.timers.setTime(Date.parse(FX.meteora_after.at) + 60_000);
      const row = rowOf(await readRows(pnl), pos);
      assert.equal(row.pnl_pct, r2((row.pnl_sol_rule / 3) * 100));
      assert.equal(t.pct_basis_redeposit, false, "the straddle counter owns the basis now");
      assert.equal(t.pct_basis_switched_at, undefined, "same basis value: no re-base");
      POS.get(pos).meteora = { ...afterMeteora(), dep: FX.meteora_after.deposits_sol + 2.7, wd: FX.meteora_after.withdrawals_sol + 2.7 };
      mock.timers.setTime(Date.parse(FX.meteora_after.at) + 120_000);
      await readRows(pnl);
      assert.equal(t.redeposit_count, 1, "a round trip on a straddled position is the straddle's");
    } finally { teardown(); }
  });

  test("a round trip read with a changed range is the range sync's (not counted)", async () => {
    setup();
    try {
      config.management.redepositBasisMode = "enforce";
      const pos = newPosition();
      await readRows(pnl);
      POS.get(pos).lower -= 5; POS.get(pos).upper -= 5;
      POS.get(pos).meteora = afterMeteora();
      mock.timers.setTime(Date.parse(FX.meteora_after.at));
      await readRows(pnl);
      assert.equal(state.getTrackedPosition(pos).redeposit_count, undefined);
    } finally { teardown(); }
  });

  test("adopted position with an adoption basis: a counted re-deposit is not a top-up in enforce", () => {
    const tracked = { amount_sol: 3, redeposit_count: 1, adoption_basis: { deposits_sol: 3, withdrawals_sol: 0, fees_sol: 0, pnl_sol: -3, pnl_usd: -177, capital_sol: 3, at: "x" } };
    const lifetime = { pnl_sol: -3.1, pnl_usd_true: -183, deposit_sol_true: 5.77, deposit_usd_true: 340, fees_sol_true: 0.13, fees_usd_true: 7.6 };
    const saved = config.management.redepositBasisMode;
    try {
      config.management.redepositBasisMode = "shadow";
      const sh = state.applyAdoptionBasis(tracked, lifetime);
      config.management.redepositBasisMode = "enforce";
      const en = state.applyAdoptionBasis(tracked, lifetime);
      assert.equal(sh.pnl_sol, en.pnl_sol, "SOL unchanged");
      assert.equal(sh.deposit_sol_true, 5.77, "shadow: the re-deposit reads as a top-up (as before)");
      assert.equal(en.deposit_sol_true, 3, "enforce: on the capital");
    } finally { config.management.redepositBasisMode = saved; }
  });

  test("closed-API close path: the booked percent is on the capital in enforce only", () => {
    const rec = { pnl_sol: FX.final.pnl_sol, pnl_pct_sol: FX.final.pnl_pct_meteora, pnl_pct_usd: -28.86, pnl_pct: FX.final.pnl_pct_meteora, initial_sol_true: FX.meteora_after.deposits_sol, initial_usd_true: 324.2, fees_sol_true: 0.44, fees_usd_true: 24.9, pnl_usd_true: -93.58 };
    const tracked = { amount_sol: 3, redeposit_count: 1 };
    const saved = config.management.redepositBasisMode;
    try {
      config.management.redepositBasisMode = "shadow";
      assert.equal(toStraddleCapitalBasis(rec, tracked, true).pnl_pct, FX.final.pnl_pct_meteora);
      config.management.redepositBasisMode = "enforce";
      const out = toStraddleCapitalBasis(rec, tracked, true);
      assert.equal(r2(out.pnl_pct), FX.final.booked_pct);
      assert.equal(out.pnl_sol, FX.final.pnl_sol);
    } finally { config.management.redepositBasisMode = saved; }
  });

  test("perf record: redeposit_basis summary, null without a count", () => {
    assert.equal(buildPerfRecord({ source: "closed_api", tracked: { amount_sol: 3 }, close: {} }).redeposit_basis, null);
    const rec = buildPerfRecord({ source: "closed_api", tracked: { amount_sol: 3, redeposit_count: 1, redeposit_first_at: "a", redeposit_events: [{ at: "a", deposits_after: 5.77, capital_sol: 3, mode: "shadow" }] }, close: {} });
    assert.deepEqual(rec.redeposit_basis, { count: 1, first_at: "a", last_at: "a", deposits_ratio: 1.923, mode: "shadow" });
  });

  test("json backend restart: the new fields round-trip in the position row (no META_KEYS change)", async () => {
    setup();
    try {
      config.management.redepositBasisMode = "shadow";
      const pos = newPosition();
      await readRows(pnl);
      POS.get(pos).meteora = { ...afterMeteora(), wd: 0 }; // an open half
      mock.timers.setTime(Date.parse(FX.meteora_after.at));
      await readRows(pnl);
      const before = json(state.getTrackedPosition(pos));
      assert.ok(before.meteora_flow_seen.open_half);
      await state.flushState();
      await state.initState();
      assert.deepStrictEqual(json(state.getTrackedPosition(pos)), before);
      // the half completes after the restart
      POS.get(pos).meteora = afterMeteora();
      mock.timers.setTime(Date.parse(FX.meteora_after.at) + 5 * 60_000);
      await readRows(pnl);
      assert.equal(state.getTrackedPosition(pos).redeposit_count, 1);
      assert.equal(state.getTrackedPosition(pos).redeposit_events[0].split, true);
    } finally { teardown(); }
  });

  test("adoptOrphanPosition reopening a row keeps the counted re-deposits, drops an open half", () => {
    const pos = newPosition();
    const t = state.getTrackedPosition(pos);
    Object.assign(t, { redeposit_count: 2, meteora_flow_seen: { deposits_sol: 5, withdrawals_sol: 0, at: "x", open_half: { base: { deposits_sol: 3, withdrawals_sol: 0 }, at: "x" } }, closed: true });
    assert.equal(state.adoptOrphanPosition({ position: pos, pool: POS.get(pos).pool }), true);
    assert.equal(t.redeposit_count, 2);
    assert.equal(t.meteora_flow_seen.open_half, undefined);
    assert.equal(t.meteora_flow_seen.deposits_sol, 5);
  });
});

// ── (5) property: random Meteora totals, the parent's valuation vs this one ────────────────────
function mulberry32(a) { return function () { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

// Reference classification, written independently from the module (same specification).
function refNum(v) {
  if (v == null || v === "" || typeof v === "boolean") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
function refStep(st, dep, wd, cap, pending, now) {
  const d = refNum(dep), w = refNum(wd);
  if (d == null || w == null || d < 0 || w < 0) return st;
  if (!st.seen) return { ...st, seen: { d, w }, open: null };
  const dD = d - st.seen.d, dW = w - st.seen.w;
  const openLive = st.open && now - st.open.at <= 15 * 60_000 ? st.open : null;
  if (Math.abs(dD) <= 1e-6 && Math.abs(dW) <= 1e-6) return { ...st, open: openLive };
  if (pending || dD < -1e-6 || dW < -1e-6 || !(cap > 0)) return { ...st, seen: { d, w }, open: null };
  const tol = Math.max(0.02, 0.05 * cap), min = Math.max(0.05, 0.2 * cap);
  const rt = (a, b, c) => Math.min(a, b) >= Math.max(0.05, 0.2 * c) - 1e-9 && Math.abs(a - b) <= Math.max(0.02, 0.05 * c) + 1e-9;
  if (rt(dD, dW, cap)) return { count: st.count + 1, seen: { d, w }, open: null };
  if (openLive) {
    if (rt(d - openLive.d, w - openLive.w, openLive.cap)) return { count: st.count + 1, seen: { d, w }, open: null };
    return { ...st, seen: { d, w }, open: openLive };
  }
  if (Math.max(dD, dW) >= min - 1e-9) return { ...st, seen: { d, w }, open: { d: st.seen.d, w: st.seen.w, at: now, cap } };
  void tol;
  return { ...st, seen: { d, w }, open: null };
}
const pf = (v) => { const n = parseFloat(v ?? 0); return Number.isFinite(n) ? n : 0; };

describe("(5) seeded property: random Meteora totals vs the parent", () => {
  test("off / shadow never change a row field; enforce changes only the percent, exactly where a round trip was counted", async (t) => {
    if (!hasGit()) { t.skip("no git"); return; }
    const parent = await loadParent();
    setup();
    let steps = 0, countedSteps = 0, capitalSteps = 0;
    try {
      for (let seed = 1; seed <= 36; seed++) {
        const rnd = mulberry32(seed * 7919);
        const mode = ["off", "shadow", "enforce"][seed % 3];
        config.management.redepositBasisMode = mode;
        const cap = [0.4, 1, 3, 7.5][seed % 4];
        const pos = newPosition({ capital: cap, held: rnd() < 0.25 });
        const d0 = POS.get(pos);
        d0.y = cap * 0.4; d0.x = (cap * 0.55) / perBaseAt(ON.active_bin);
        let D = cap, W = 0, fees = 0;
        d0.meteora = { dep: D, wd: W, fees };
        let now = NOW0;
        let ref = { count: 0, seen: null, open: null };
        let pendingHalf = null;
        for (let i = 0; i < 16; i++) {
          now += Math.round((0.1 + rnd() * 8) * 60_000);
          mock.timers.setTime(now);
          const k = rnd();
          let depOut = D, wdOut = W;
          if (pendingHalf != null && rnd() < 0.6) { W += pendingHalf; pendingHalf = null; }
          else if (k < 0.15) { const a = cap * (0.25 + rnd()); D += a; W += a * (1 + (rnd() - 0.5) * 0.12); }
          else if (k < 0.25) { const a = cap * (0.3 + rnd()); D += a; pendingHalf = a * (1 + (rnd() - 0.5) * 0.06); }
          else if (k < 0.33) { D += cap * (0.1 + rnd() * 0.8); }
          else if (k < 0.41) { W += cap * (0.1 + rnd() * 0.6); }
          else if (k < 0.48) { fees += 0.001 + rnd() * 0.05; }
          else if (k < 0.52) { D = Math.max(0, D - cap * 0.3); }
          else if (k < 0.56) { D += 0.000001; }
          depOut = D; wdOut = W;
          // garbage on some readings (Meteora strings, holes)
          const g = rnd();
          if (g < 0.06) depOut = [NaN, null, "", "abc", -1][Math.floor(rnd() * 5)];
          else if (g < 0.1) wdOut = [NaN, null, "x"][Math.floor(rnd() * 3)];
          else if (g < 0.3) { depOut = String(D); wdOut = String(W); }
          d0.meteora = { dep: depOut, wd: wdOut, fees };
          // a bot flow pending on some readings (straddle stages)
          const tr = state.getTrackedPosition(pos);
          tr.pending_flow = rnd() < 0.08 ? { net_sol_expected: pf(depOut) - pf(wdOut) + 5, net_usd_expected: 0, at: new Date(now - 60_000).toISOString() } : null;
          const pending = !!state.pendingFlowFor(tr, now);
          const snap = json(tr);
          const P = rowOf(await readRows(parent), pos);
          const trackedParent = json(state.getTrackedPosition(pos));
          restore(pos, snap);
          const N = rowOf(await readRows(pnl), pos);
          const trackedNew = json(state.getTrackedPosition(pos));
          if (mode !== "off") ref = refStep(ref, depOut, wdOut, cap, pending, now);
          const label = `seed ${seed} step ${i} mode ${mode}`;
          steps++;
          if (mode === "off") {
            assert.deepStrictEqual(json(N), json(P), `row ${label}`);
            assert.deepStrictEqual(trackedNew, trackedParent, `tracked ${label}`);
          } else if (mode === "shadow") {
            assert.deepStrictEqual(json(N), json(P), `row ${label}`);
            assert.deepStrictEqual(stripNew(trackedNew), stripNew(trackedParent), `tracked ${label}`);
            assert.equal(trackedNew.redeposit_count ?? 0, ref.count, `count ${label}`);
          } else {
            assert.equal(trackedNew.redeposit_count ?? 0, ref.count, `count ${label}`);
            const depEff = pf(depOut) > 0 ? pf(depOut) : cap;
            const onCap = ref.count > 0 && depEff > cap;
            if (ref.count > 0) countedSteps++;
            for (const f of ["pnl_sol_rule", "pnl_true_usd", "pnl_usd", "deposit_sol", "withdraw_sol", "net_deposit_sol", "total_value_sol", "collected_fees_usd"]) {
              assert.deepStrictEqual(N[f], P[f], `${f} ${label}`);
            }
            if (onCap) {
              capitalSteps++;
              assert.ok(Math.abs(N.pnl_pct - r2((P.pnl_sol_rule / cap) * 100)) <= 0.011, `pct on capital ${label}: ${N.pnl_pct} vs ${P.pnl_sol_rule}/${cap}`);
            } else {
              for (const f of PCT_FIELDS) assert.deepStrictEqual(N[f], P[f], `${f} ${label}`);
              const strip = (r) => { const o = json(r); for (const f of [...PCT_FIELDS, "peak_pnl_pct", "pnl_ticks", "trailing_active", "trailing_floor_pct", "hold_peak_pnl_pct"]) delete o[f]; return o; };
              assert.deepStrictEqual(strip(N), strip(P), `row ${label}`);
            }
          }
        }
        POS.delete(pos);
      }
    } finally { teardown(); }
    assert.ok(steps >= 500, `steps ${steps}`);
    assert.ok(countedSteps > 20 && capitalSteps > 10, `enforce coverage: ${countedSteps} counted, ${capitalSteps} on the capital`);
  });
});
