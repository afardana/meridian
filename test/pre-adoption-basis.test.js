// History before adoption and the PnL % basis (redeposit-basis.js preAdoptionHistory, 2026-12-26).
//
// Two operator positions were opened and rebalanced in the Meteora UI while the bot was down, then
// adopted. Meteora's gross deposits already held every earlier round trip, no counter moved, and
// the live percent (pnl_sol / gross deposits) read a half (X) and a quarter (Y) of the one on the
// capital. Figures below are the real ones with synthetic addresses.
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
const { rowPctBaseSol } = await import("../capital-rebase.js");
const { holdThinLimitPnl } = await import("../hold-thin-limit.js");
const { heldBasisSwitchedNow } = await import("../hold-observer.js");
const { buildPerfRecord } = await import("../perf-record.js");
const { rebaseCloseToAdoption, rebaseRecoveredToAdoption, toStraddleCapitalBasis } = await import("../tools/dlmm.js");
await state.ensureStateInitialized?.();

const SOL = config.tokens.SOL;
const SOL_USD = 60;
const XMINT = "SynthMint" + "1".repeat(35);
const WALLET = "SynthWa11et" + "1".repeat(33);
const LOWER = -653, UPPER = -584, ACTIVE = -618;
const r2 = (v) => Math.round(v * 100) / 100;
const json = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

// value on chain now = pnl + deposits − withdrawals − fees
const X = { dep: 11.943053, wd: 5.998727, fees: 0.04012, c0: 5.8861, pnl: -3.99, meteoraPct: -33.5 };
const Y = { dep: 9.591608, wd: 7.06603, fees: 0.478921, c0: 1.7687, amount: 2.5256, pnl: -1.349, meteoraPct: -14.0 };
const valueNow = (p) => p.pnl + p.dep - p.wd - p.fees;

const POS = new Map(); // address → { pool, y, dep, wd, fees, pct, noRecord }
const jsonRes = (body) => ({ ok: true, status: 200, statusText: "x", headers: new Headers(), json: async () => body, text: async () => JSON.stringify(body) });
globalThis.fetch = async (url) => {
  const u = String(url);
  if (u.includes("datapi.jup.ag")) {
    const updatedAt = new Date(Date.now() - 3000).toISOString();
    return jsonRes([{ id: SOL, usdPrice: SOL_USD, updatedAt, symbol: "SOL" }, { id: XMINT, usdPrice: Math.pow(1.01, ACTIVE) * 1e-3 * SOL_USD, updatedAt, symbol: "SYN" }]);
  }
  if (u.includes("/pnl?")) {
    const [pos, d] = [...POS.entries()].find(([, v]) => u.includes(v.pool));
    if (d.noRecord) return jsonRes({ positions: [] });
    const tot = (v) => ({ total: { sol: String(v), usd: v * SOL_USD } });
    return jsonRes({ positions: [{ positionAddress: pos, poolAddress: d.pool, owner: WALLET, allTimeDeposits: tot(d.dep), allTimeWithdrawals: tot(d.wd), allTimeFees: tot(d.fees), pnlSolPctChange: d.pct ?? null, createdAt: 1_796_512_428, tokenX: "SYN", tokenY: "SOL", feePerTvl24h: 4, isOutOfRange: false }] });
  }
  throw new Error("no pool detail in this test");
};
async function read(pos) {
  const d = POS.get(pos);
  pnl.resetMeteoraCacheForTests();
  pnl.resetPoolDiscoveryCacheForTests();
  pnl.resetPriceFeedForTests?.();
  pnl.setLatestSigReaderForTests(() => "sigA");
  const map = new Map([[d.pool, {
    lbPair: { tokenXMint: { toString: () => XMINT }, tokenYMint: { toString: () => SOL }, activeId: ACTIVE, binStep: 100 },
    tokenX: { mint: { decimals: 6 } }, tokenY: { mint: { decimals: 9 } },
    lbPairPositionsData: [{ publicKey: { toString: () => pos }, positionData: {
      lowerBinId: d.lower ?? LOWER, upperBinId: d.upper ?? UPPER, totalXAmount: "0", totalYAmount: String(Math.round(d.y * 1e9)), feeX: "0", feeY: "0",
      positionBinData: [{ binId: LOWER, positionXAmount: "0", positionYAmount: String(Math.round(d.y * 1e9)) }],
    } }],
  }]]);
  return (await pnl.buildPositionsFromMapForTests(WALLET, map)).positions[0];
}

let T = Date.parse("2026-12-26T00:00:00Z");
const tick = (sec = 20) => { T += sec * 1000; mock.timers.setTime(T); };
const KEYS = ["redepositBasisMode", "solMode", "marketPnlDisplayEnabled", "txUnindexedGuardMode", "stopLossPct", "adoptedProfitGraceMinutes", "holdThinPoolLimitMode"];
async function scenario(fn) {
  const saved = Object.fromEntries(KEYS.map((k) => [k, config.management[k]]));
  const sig = config.pnl.signatureCheckIntervalSec;
  config.pnl.signatureCheckIntervalSec = 1e9;
  Object.assign(config.management, { solMode: true, marketPnlDisplayEnabled: true, txUnindexedGuardMode: "off" });
  mock.timers.enable({ apis: ["Date"], now: T });
  try { await fn(); } finally {
    mock.timers.reset(); POS.clear(); Object.assign(config.management, saved); config.pnl.signatureCheckIntervalSec = sig; T += 86_400_000;
  }
}
let seq = 0;
/** Value the account while untracked, adopt it from that row (the real path), age it past the grace. */
async function adopt(p, { mode = "shadow", held = false } = {}) {
  config.management.redepositBasisMode = mode;
  const n = String(++seq).padStart(4, "0");
  const pos = `SynPos${n}${"1".repeat(34)}`;
  POS.set(pos, { pool: `SynPoo${n}${"1".repeat(34)}`, y: p.c0, dep: p.dep, wd: p.wd, fees: p.fees });
  const row = await read(pos);
  assert.equal(state.adoptOrphanPosition(row), true);
  const t = state.getTrackedPosition(pos);
  t.adopted_at = new Date(T - 3 * 3600_000).toISOString();
  if (held) state.setPositionHold(pos, true, "test");
  return { pos, t };
}
/** The state both production positions are in at the deploy: adopted, read on the deposits, now down. */
async function openInShadow(p, opts = {}) {
  const { pos, t } = await adopt(p, { mode: "shadow", ...opts });
  if (p.amount) t.amount_sol = p.amount; // the capital change already booked and settled
  Object.assign(POS.get(pos), { y: valueNow(p), pct: p.meteoraPct });
  tick(); await read(pos);
  tick(); const row = await read(pos);
  return { pos, t, row };
}
async function captureLog(fn) {
  const orig = console.error; const lines = [];
  console.error = (...a) => { lines.push(a.join(" ")); };
  try { await fn(); } finally { console.error = orig; }
  return lines;
}

describe("detection (pure)", () => {
  const row = (basis, extra = {}) => ({ adopted: true, amount_sol: 1, adoption_basis: basis, ...extra });
  test("X and Y carry a history before adoption", () => {
    const x = row({ deposits_sol: X.dep, withdrawals_sol: X.wd, fees_sol: X.fees, capital_sol: X.c0 }, { amount_sol: X.c0 });
    assert.deepEqual(RB.preAdoptionHistory(x), { deposits_sol: X.dep, withdrawals_sol: X.wd, capital_sol: X.c0, ratio: 2.029 });
    assert.equal(RB.pctBasisSol(x, X.dep, "enforce"), X.c0);
    assert.equal(RB.pctBasisSol(x, X.dep, "shadow"), X.dep);
    assert.equal(RB.pctBasisSol(x, X.dep, "off"), X.dep);
    const y = row({ deposits_sol: Y.dep, withdrawals_sol: Y.wd, fees_sol: Y.fees, capital_sol: Y.c0 }, { amount_sol: Y.amount });
    assert.equal(RB.pctBasisSol(y, Y.dep, "enforce"), Y.amount, "the tracked capital, not the frozen C0");
  });
  test("fresh adoptions, plain losses, profits, bot deploys and rows without a basis are untouched", () => {
    for (const [label, r] of [
      ["deposits ≈ capital", row({ deposits_sol: 1, withdrawals_sol: 0, fees_sol: 0, capital_sol: 0.995 })],
      ["one deposit, valued 2.1 % lower", row({ deposits_sol: 1, withdrawals_sol: 0, fees_sol: 0, capital_sol: 0.9791 })],
      ["one deposit, down 30 % before adoption", row({ deposits_sol: 1, withdrawals_sol: 0, fees_sol: 0.01, capital_sol: 0.7 })],
      ["withdrew a profit", row({ deposits_sol: 3, withdrawals_sol: 2, fees_sol: 0, capital_sol: 3.5 })],
      ["no basis", row(null)],
      ["garbage", row({ deposits_sol: "abc", withdrawals_sol: NaN, capital_sol: 1 })],
      ["not adopted", { amount_sol: 1, adoption_basis: { deposits_sol: 5, withdrawals_sol: 4, capital_sol: 1 } }],
      ["bot deploy", { amount_sol: 1, adopted: false }],
      ["nothing", null],
    ]) {
      assert.equal(RB.preAdoptionHistory(r), null, label);
      assert.equal(RB.pctBasisSol(r, 5, "enforce"), 5, label);
    }
  });
  const verdict = (d, w, c, f = 0) => RB.preAdoptionVerdict(row({ deposits_sol: d, withdrawals_sol: w, fees_sol: f, capital_sol: c }));
  test("deposits and withdrawals must exceed the capital / the noise by max(◎0.02, 2 %), exclusive", () => {
    const gap = (d) => verdict(d, d - 2, 1.99); // net 2, capital 1.99
    assert.equal(verdict(2.0298, 0.5, 1.99), null, "deposits not above the capital");
    assert.ok(gap(4));
    assert.equal(verdict(4, 0.0398, 1.99), null, "withdrawals within the noise");
    assert.equal(verdict(0.519, 0.5, 0.5), null);
    assert.notEqual(verdict(0.521, 0.5, 0.5), null);
  });
  test("the bounds: net deposit, profit, loss, withdrawn share — each with its reason, inclusive at the bound", () => {
    const why = (...a) => verdict(...a)?.not_applied;
    assert.match(why(10, 12, 1.2), /more was withdrawn than deposited before adoption \(net ◎-2\.0000\)/);
    assert.match(why(10, 8.01, 1.95), /the net deposit ◎1\.9900 is 19\.9 % of the deposits \(minimum 20 %\)/);
    assert.equal(why(10, 8, 1.95), null, "exactly 20 %");
    assert.match(why(6, 3, 3.0601), /a profit from before adoption/);
    assert.equal(why(6, 3, 3.06), null);
    assert.match(why(6, 3, 2.9, 0.5), /a profit from before adoption .*fees ◎0\.5000/, "claimed fees are profit too");
    assert.match(why(6, 3, 1.49, 1.4), /the capital taken over ◎1\.4900 is 49\.7 % of the net deposit ◎3\.0000 \(minimum 50 %\)/);
    assert.equal(why(6, 3, 1.5, 1.4), null);
    assert.match(why(6, 3, 2.54), /a loss from before adoption \(capital ◎2\.5400 \+ fees ◎0\.0000 is 84\.7 % of the net deposit ◎3\.0000, minimum 85 %\)/);
    assert.equal(why(6, 3, 2.55), null, "exactly 85 %");
    assert.equal(why(6, 3, 2.3, 0.25), null, "claimed fees are not a loss");
    assert.equal(why(X.dep, X.wd, X.c0, X.fees), null);
    assert.equal(why(Y.dep, Y.wd, Y.c0, Y.fees), null, "Y: 89.0 %");
    assert.match(why(10, 4, 5.1), /a partial withdrawal \(withdrawn ◎4\.0000 is 66\.7 %/);
    assert.equal(why(1.8, 0.8, 0.95), null, "exactly 80 %");
  });
  test("frozen figures only: a later capital change cannot flip the answer; a basis without capital_sol never applies", () => {
    const b = { deposits_sol: X.dep, withdrawals_sol: X.wd, fees_sol: X.fees, capital_sol: X.c0 };
    for (const amount of [0.1, 1, 5.9, 50, null]) assert.equal(RB.preAdoptionVerdict(row(b, { amount_sol: amount })).not_applied, null);
    assert.equal(RB.preAdoptionVerdict(row({ ...b, capital_sol: undefined }, { amount_sol: X.c0 })), null);
  });
  test("decidePctBasisSwitch: the term counts now or before; a counter or count taking over is no switch", () => {
    const b = (sol, kind, cap, extra = {}) => ({ sol, kind, capital_sol: cap, redeposit: false, ...extra });
    const pre = { pre_adoption: true };
    assert.equal(RB.decidePctBasisSwitch(b(X.dep, "deposits", X.c0), b(X.c0, "capital", X.c0, pre)).rebase, true);
    assert.equal(RB.decidePctBasisSwitch(b(X.c0, "capital", X.c0, pre), b(X.dep, "deposits", X.c0)).rebase, true);
    assert.deepEqual(RB.decidePctBasisSwitch(b(X.c0, "capital", X.c0, pre), b(X.c0, "capital", X.c0)), { store: true, rebase: false, reason: "basis did not move" });
    assert.equal(RB.decidePctBasisSwitch(b(Y.c0, "capital", Y.c0, pre), b(Y.amount, "capital", Y.amount, pre)).rebase, false, "capital change: the capital path's");
    assert.equal(RB.decidePctBasisSwitch(b(X.c0, "capital", X.c0, pre), b(X.c0, "capital", X.c0, pre)).store, false);
  });
});

describe("shadow", () => {
  test("rows stay on Meteora's deposits; one line per position; nothing re-based", () => scenario(async () => {
    let got;
    const lines = await captureLog(async () => { got = await openInShadow(X, { held: true }); tick(); await read(got.pos); });
    assert.equal(got.row.pnl_pct, -33.41);
    assert.equal(got.t.pct_basis_switch, undefined);
    assert.equal(got.t.pct_basis_last.kind, "deposits");
    assert.equal("pre_adoption" in got.t.pct_basis_last, false);
    const own = lines.filter((l) => l.includes("[REDEPOSIT_BASIS"));
    assert.equal(own.length, 1, own.join("\n"));
    assert.ok(own[0].includes(`[REDEPOSIT_BASIS_SHADOW] SYN-SOL ${got.pos.slice(0, 8)}: adopted with Meteora deposits ◎11.9431 against capital ◎5.8861 (history before adoption) — PnL % would be measured on the capital (`), own[0]);
    assert.match(own[0], /% instead of -?[\d.]+ %\) \(redepositBasisMode=shadow\)/);
    assert.equal(got.t.pre_adoption_basis.mode, "shadow");
  }));
});

describe("enforce on an open position (the first reading after the switch)", () => {
  for (const [name, P, before, on] of [["X", X, -33.41, -67.79], ["Y", Y, -14.06, -53.41]]) {
    test(`${name} on HOLD: percent, divergence check, hold-limit figure, held high and give-back latch`, () => scenario(async () => {
      const { pos, t, row } = await openInShadow(P, { held: true });
      assert.equal(row.pnl_pct, before);
      Object.assign(t, { trailing_active: true, pending_exit_action: "TRAILING_TP", pending_exit_count: 1, pnl_tick_history: [1], hold_peak_pnl_pct: 3, hold_giveback_alert_pp: 30, hold_thin_limit: { ref: { pnl_pct: 1 }, streak: null } });
      config.management.redepositBasisMode = "enforce"; tick();
      const lines = await captureLog(async () => { t.__row = await read(pos); });
      const now = t.__row; delete t.__row;
      assert.equal(now.pnl_pct, on);
      assert.equal(now.effective_pnl_pct, on);
      assert.equal(now.pnl_sol_rule, P.pnl, "the SOL figure does not change");
      const cap = P.amount ?? P.c0;
      assert.equal(now.pnl_pct_reported, r2((P.meteoraPct * P.dep) / cap), "Meteora's percent re-expressed on the same capital");
      assert.ok(now.pnl_pct_diff < 0.5, `divergence ${now.pnl_pct_diff} pp`);
      assert.equal(now.pnl_quality, "valid");
      assert.equal(now.pnl_management_ready, true);
      assert.equal(now.pnl_market_pct, on, "the market-price figure is on the same basis");
      assert.equal(rowPctBaseSol(now, t.amount_sol, t, "enforce"), cap);
      const lim = holdThinLimitPnl(now, t, config.management);
      assert.equal(lim.pnl_pct, on, "hold-limit figure (no cost basis recorded)");
      assert.deepEqual(t.pct_basis_switch, { at: new Date(T).toISOString(), from_sol: P.dep, to_sol: cap });
      assert.deepEqual({ ...t.pct_basis_last, at: 0 }, { sol: cap, kind: "capital", capital_sol: cap, redeposit: false, pre_adoption: true, at: 0 });
      assert.equal(t.trailing_active, false);
      assert.equal(t.pending_exit_action, null);
      assert.deepEqual(t.pnl_tick_history, []);
      assert.equal(t.hold_thin_limit, null);
      assert.equal(t.hold_peak_pnl_pct, on);
      assert.equal(t.hold_giveback_alert_pp, 0);
      assert.equal(t.hold_mode, true, "HOLD is not touched");
      assert.equal(heldBasisSwitchedNow(pos, t, T), true, "the hold branch skips this tick");
      const ref = RB.rescaleValuationRef({ pnl: before, bin: ACTIVE }, t.pct_basis_switch.from_sol, t.pct_basis_switch.to_sol);
      assert.ok(Math.abs(ref.pnl - on) < 0.05, "the valuation reference lands on the new figure: no jump");
      const own = lines.filter((l) => l.includes("[REDEPOSIT_BASIS]"));
      assert.equal(own.length, 2, own.join("\n"));
      assert.match(own[0], /history before adoption\) — PnL % is measured on the capital/);
      assert.match(own[1], /basis switched to the capital .* history before adoption, redepositBasisMode=enforce\) — references re-based \(position on HOLD/);
      const stamp = t.pct_basis_switch.at;
      tick(); await read(pos);
      assert.equal(t.pct_basis_switch.at, stamp, "once");
    }));
  }

  test("X not on HOLD: the stop reads the real percent (−22.5 % stop, −20 % on the deposits)", () => scenario(async () => {
    const P = { ...X, pnl: -0.2 * X.dep };
    const { pos, t, row } = await openInShadow(P);
    Object.assign(config.management, { stopLossPct: -22.5 });
    assert.equal(row.pnl_pct, -20);
    assert.equal(state.updatePnlAndCheckExits(pos, row, config.management)?.action ?? null, null, "before: no exit");
    config.management.redepositBasisMode = "enforce"; tick();
    const now = await read(pos);
    assert.equal(now.pnl_pct, r2((P.pnl / X.c0) * 100));
    // The switch reading sets the references and decides nothing: the management cycle acts on one.
    assert.equal(state.updatePnlAndCheckExits(pos, now, config.management), null);
    assert.equal(t.peak_pnl_pct, now.pnl_pct, "the trailing reference is on the new basis");
    assert.deepEqual(t.pnl_tick_history, []);
    tick();
    assert.equal(state.updatePnlAndCheckExits(pos, await read(pos), config.management)?.action, "STOP_LOSS", "the next reading decides");
  }));

  test("enforce → off re-bases back once", () => scenario(async () => {
    const { pos, t } = await openInShadow(X);
    config.management.redepositBasisMode = "enforce"; tick(); await read(pos);
    config.management.redepositBasisMode = "off"; tick();
    const row = await read(pos);
    assert.equal(row.pnl_pct, -33.41);
    assert.deepEqual({ from: t.pct_basis_switch.from_sol, to: t.pct_basis_switch.to_sol }, { from: X.c0, to: X.dep });
    const stamp = t.pct_basis_switch.at, stored = json(t.pct_basis_last);
    tick(); await read(pos);
    assert.equal(t.pct_basis_switch.at, stamp);
    assert.deepEqual(t.pct_basis_last, stored);
  }));

  test("off → enforce with nothing stored: references set on the deposits are re-based with an unknown factor", () => scenario(async () => {
    const { pos, t } = await adopt(X, { mode: "off" });
    Object.assign(POS.get(pos), { y: valueNow(X) });
    tick(); await read(pos);
    assert.equal(t.pct_basis_last, undefined);
    Object.assign(t, { pnl_tick_history: [-33.4], trailing_active: true });
    config.management.redepositBasisMode = "enforce"; tick(); await read(pos);
    assert.deepEqual(t.pct_basis_switch, { at: new Date(T).toISOString(), from_sol: null, to_sol: X.c0 });
    assert.equal(t.trailing_active, false);
    assert.equal(RB.rescaleValuationRef({ pnl: -33 }, null, X.c0), null, "unknown factor: a new valuation reference");
  }));

  test("a reading without Meteora totals neither switches nor stores", () => scenario(async () => {
    const { pos, t } = await openInShadow(X);
    config.management.redepositBasisMode = "enforce";
    POS.get(pos).noRecord = true; tick();
    const stored = json(t.pct_basis_last);
    await read(pos);
    assert.deepEqual(t.pct_basis_last, stored);
    assert.equal(t.pct_basis_switch, undefined);
  }));
});

describe("adopted while already in enforce", () => {
  test("on the capital from the first tracked reading, no re-base", () => scenario(async () => {
    const { pos, t } = await adopt(X, { mode: "enforce" });
    tick();
    const row = await read(pos);
    assert.equal(row.pnl_pct, r2((row.pnl_sol_rule / X.c0) * 100));
    assert.equal(t.pct_basis_switch, undefined);
    assert.equal(t.pct_basis_last.pre_adoption, true);
  }));

  for (const held of [false, true]) {
    test(`Y${held ? " on HOLD" : ""}: the capital change after adoption (1.7687 → 2.5256) belongs to the capital re-base alone`, () => scenario(async () => {
      const { pos, t } = await adopt(Y, { mode: "enforce", held });
      const evaluate = (row) => (held ? state.noteHoldCapitalReading(pos, row, config.management) : state.updatePnlAndCheckExits(pos, row, config.management));
      tick(); await read(pos);
      tick(); const r1 = await read(pos);
      assert.equal(r1.pnl_management_ready, true);
      evaluate(r1);
      assert.equal(t.amount_sol, Y.amount);
      assert.equal(t.adoption_basis.capital_sol, Y.c0, "the frozen capital does not move");
      assert.ok(t.capital_rebase_pending);
      const stored = json(t.pct_basis_last);
      tick(); const r2nd = await read(pos);
      assert.deepEqual(t.pct_basis_last, stored, "deferred while the capital re-base is pending");
      if (held) state.noteHoldPeakReading(pos, r2nd.pnl_pct); else evaluate(r2nd);
      t.capital_rebase_pending = null;
      tick(); const r3 = await read(pos);
      assert.equal(t.pct_basis_switch, undefined, "no second re-base");
      assert.equal(t.pct_basis_last.sol, Y.amount);
      assert.equal(r3.pnl_pct, r2((r3.pnl_sol_rule / Y.amount) * 100));
    }));
  }
});

describe("no double effect with the other counters", () => {
  test("a later same-range re-deposit or UI re-range keeps the capital and re-bases nothing", () => scenario(async () => {
    const { pos, t } = await adopt(X, { mode: "enforce", held: true });
    tick(); const a = await read(pos);
    Object.assign(POS.get(pos), { dep: X.dep + 5.8, wd: X.wd + 5.8 });
    tick(); const b = await read(pos);
    assert.equal(t.redeposit_count, 1);
    assert.equal(b.pnl_pct, a.pnl_pct);
    assert.equal(t.pct_basis_last.redeposit, true);
    assert.equal("pre_adoption" in t.pct_basis_last, false);
    t.hold_thin_limit = { ref: { pnl_pct: -1, bin: ACTIVE, at: "x" }, streak: null };
    Object.assign(POS.get(pos), { lower: LOWER - 5, upper: UPPER - 5 });
    tick(); const c = await read(pos);
    state.noteHoldRangeReading(pos, c, config.management);
    assert.equal(t.rebalance_count, 1);
    assert.ok(t.hold_thin_limit, "the basis was the capital already: the re-range on HOLD drops nothing");
    tick(); const d = await read(pos);
    assert.equal(d.pnl_pct, a.pnl_pct);
    assert.equal(t.pct_basis_switch, undefined);
  }));
  test("outside the bounds: on the deposits in enforce, the reason logged once per position across modes", () => scenario(async () => {
    const P = { dep: 10, wd: 12, fees: 0, c0: 1.2 };
    let got;
    const lines = await captureLog(async () => {
      got = await adopt(P, { mode: "shadow", held: true });
      tick(); await read(got.pos);
      config.management.redepositBasisMode = "enforce";
      for (let i = 0; i < 3; i++) { tick(); got.row = await read(got.pos); }
    });
    assert.equal(got.row.pnl_pct, 32);
    assert.equal(got.t.pct_basis_switch, undefined);
    const own = lines.filter((l) => l.includes("[REDEPOSIT_BASIS"));
    assert.equal(own.length, 1, own.join("\n"));
    assert.match(own[0], /\(history before adoption\) — PnL % stays on Meteora's deposits, not applied: more was withdrawn than deposited .* \(redepositBasisMode=shadow\)$/);
    assert.match(got.t.pre_adoption_basis.not_applied, /more was withdrawn/);
    assert.equal(buildPerfRecord({ source: "closed_api", tracked: got.t, close: {} }).redeposit_basis, null);
  }));
  test("a position re-ranged by another counter never logs the term", () => scenario(async () => {
    const { pos, t } = await adopt(X, { mode: "shadow" });
    t.rebalance_count = 1;
    tick(); await read(pos);
    assert.equal(t.pre_adoption_basis, undefined);
  }));
});

describe("live percent against the booked close", () => {
  const trackedOf = (p) => ({ adopted: true, amount_sol: p.amount ?? p.c0, adoption_basis: { at: "x", deposits_sol: p.dep, withdrawals_sol: p.wd, fees_sol: p.fees, pnl_sol: Math.round((p.wd + p.fees - p.dep) * 1e6) / 1e6, pnl_usd: 0, capital_sol: p.c0 } });
  const booked = (p) => {
    const t = trackedOf(p);
    const v = { pnlSol: p.pnl, pnlTrueUsd: p.pnl * SOL_USD, pnlPct: (p.pnl / p.dep) * 100, feesSolTrue: p.fees, feesUsdTrue: p.fees * SOL_USD, depSolTrue: p.dep, depUsdTrue: p.dep * SOL_USD };
    const rb = rebaseCloseToAdoption(t, v, { solMode: true, solPriceUsd: SOL_USD });
    return { t, rb, pre: state.adoptionPrePnlSol(t), live: (p.pnl / t.amount_sol) * 100 };
  };
  const inMode = (mode, fn) => { const s = config.management.redepositBasisMode; config.management.redepositBasisMode = mode; try { return fn(); } finally { config.management.redepositBasisMode = s; } };

  test("X: same basis; the residual is the ◎0.018 of PnL before adoption (0.31 pp)", () => inMode("enforce", () => {
    const { rb, pre, live } = booked(X);
    assert.equal(rb.depSolTrue, X.c0);
    assert.equal(pre, -0.018106);
    assert.equal(rb.pnlPct, -67.48);
    assert.ok(Math.abs((live - rb.pnlPct) - (pre / X.c0) * 100) < 0.01);
  }));
  test("Y: same basis, but ◎0.278 of the lifetime loss predates adoption, so the close books a smaller loss", () => inMode("enforce", () => {
    const { rb, pre, live } = booked(Y);
    assert.equal(rb.depSolTrue, Y.amount);
    assert.equal(pre, -0.277957);
    assert.equal(rb.pnlPct, -42.41);
    assert.ok(Math.abs((live - rb.pnlPct) - (pre / Y.amount) * 100) < 0.01, "the whole gap is the PnL before adoption");
  }));
  test("a top-up after adoption: the booked basis is the tracked capital, as the live one", () => {
    const t = { ...trackedOf(X), amount_sol: 6.8861 };
    const life = { pnl_sol: -4, pnl_usd_true: -240, fees_sol_true: 0.05, fees_usd_true: 3, deposit_sol_true: X.dep + 1, deposit_usd_true: (X.dep + 1) * SOL_USD };
    const en = inMode("enforce", () => state.applyAdoptionBasis(t, life));
    const sh = inMode("shadow", () => state.applyAdoptionBasis(t, life));
    assert.equal(en.deposit_sol_true, 6.8861);
    assert.equal(sh.deposit_sol_true, 6.8861);
    assert.equal(en.pnl_sol, sh.pnl_sol);
  });
  test("external reconcile: capital basis then adoption rebase gives the same booked figures", () => inMode("enforce", () => {
    const t = trackedOf(X);
    const rec = { pnl_sol: X.pnl, pnl_usd_true: X.pnl * SOL_USD, pnl_pct_sol: -33.41, pnl_pct_usd: -33.41, pnl_pct: -33.41, initial_sol_true: X.dep, initial_usd_true: X.dep * SOL_USD, fees_sol_true: X.fees, fees_usd_true: X.fees * SOL_USD };
    const out = toStraddleCapitalBasis(rec, t, true);
    assert.equal(r2(out.pnl_pct), -67.79);
    rebaseRecoveredToAdoption(t, out, { solMode: true, solPriceUsd: SOL_USD });
    assert.equal(out.pnl_pct, -67.48);
    assert.equal(out.initial_sol_true, X.c0);
  }));

  test("perf record: redeposit_basis.pre_adoption; absent in off unless a reading noted it", () => {
    const rec = (mode, tracked) => inMode(mode, () => buildPerfRecord({ source: "closed_api", tracked, close: {} }));
    const t = trackedOf(X);
    const pre = { deposits_sol: X.dep, capital_sol: X.c0, ratio: 2.029, mode: null };
    assert.deepEqual(rec("enforce", t).redeposit_basis, { count: 0, first_at: null, last_at: null, deposits_ratio: null, mode: null, pre_adoption: pre });
    assert.equal("redeposit_basis" in rec("off", t), false);
    assert.equal(rec("off", { ...t, pre_adoption_basis: { mode: "enforce" } }).redeposit_basis.pre_adoption.mode, "enforce");
    assert.equal(rec("enforce", { amount_sol: 1 }).redeposit_basis, null);
  });
});

// ── whole-tree differential (test/redeposit-driver.js) ────────────────────────────────────────
const BASE_COMMIT = "4ff1ac0"; // the commit before this change
const WT = fileURLToPath(new URL("..", import.meta.url));
const tmpDirs = [];
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });
const tmp = (p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); tmpDirs.push(d); return d; };
function baseTree() {
  const dir = tmp("pretree-");
  const tar = execFileSync("git", ["-C", WT, "archive", "--format=tar", BASE_COMMIT], { maxBuffer: 1 << 28 });
  execFileSync("tar", ["-x", "-C", dir], { input: tar });
  fs.symlinkSync(fs.realpathSync(path.join(WT, "node_modules")), path.join(dir, "node_modules"));
  return dir;
}
const line = (p, later) => [{ min: 0, y: p.c0, dep: p.dep, wd: p.wd, fees: p.fees }, ...later.map((s, i) => ({ min: 61 + i * 2, y: p.c0, dep: p.dep, wd: p.wd, fees: p.fees, ...s }))];
const FRESH = { c0: 1, dep: 1.001, wd: 0, fees: 0 };
const GAP = { c0: 0.9, dep: 1, wd: 0, fees: 0.01 };
const pathOf = (p) => line(p, [1, 0.97, 1.02, 0.8, 0.5, 0.33, 0.34].map((k) => ({ y: p.c0 * k })));
const topUp = (p) => line(p, [{}, {}, { y: p.c0 + 1, dep: p.dep + 1 }, { y: p.c0 + 1, dep: p.dep + 1 }, { y: p.c0 + 0.8, dep: p.dep + 1 }]);
const ADOPTED = [];
for (const held of [false, true]) {
  for (const [name, p] of [["X", X], ["Y", Y], ["fresh", FRESH], ["gap", GAP]]) {
    ADOPTED.push({ name: `${name}${held ? "-held" : ""}`, held, steps: pathOf(p) }, { name: `${name}-topup${held ? "-held" : ""}`, held, steps: topUp(p) });
  }
}
function runDriver(root, mode) {
  const dir = tmp("predrv-");
  const cfgPath = path.join(dir, "cfg.json"), out = path.join(dir, "out.json");
  fs.writeFileSync(cfgPath, JSON.stringify({ root, out, mode, seeds: [1, 2, 3, 4, 5, 6, 7, 8], steps: 14, sentinels: false, adopted: ADOPTED }));
  execFileSync(process.execPath, [fileURLToPath(new URL("./redeposit-driver.js", import.meta.url)), cfgPath], { env: { ...process.env, MERIDIAN_DATA_DIR: path.join(dir, "data") }, stdio: ["ignore", "ignore", "pipe"], maxBuffer: 1 << 28 });
  return JSON.parse(fs.readFileSync(out, "utf8"));
}
describe("whole base tree vs this tree", () => {
  test("off identical; shadow identical but for pre_adoption_basis; enforce identical unless there is a history", () => {
    const base = baseTree();
    const strip = (t) => { const o = json(t); if (o) delete o.pre_adoption_basis; return o; };
    let adoptedSteps = 0, moved = 0, switchTicks = 0;
    for (const mode of ["off", "shadow", "enforce"]) {
      const B = runDriver(base, mode), N = runDriver(WT, mode);
      assert.equal(B.length, N.length);
      for (let s = 0; s < B.length; s++) {
        const name = String(B[s].seed);
        const history = /^[XY]/.test(name);
        if (mode === "enforce" && history) {
          for (let i = 0; i < N[s].steps.length; i++) {
            const n = N[s].steps[i], b = B[s].steps[i];
            assert.equal(n.row.pnl_sol_rule, b.row.pnl_sol_rule, `${name} ${i}: the SOL PnL is the same`);
            assert.equal(n.row.pnl_pct, r2((n.row.pnl_sol_rule / n.pre.amount_sol) * 100), `${name} ${i}: on the tracked capital`);
            assert.equal(n.row.pnl_quality, "valid");
            if (n.row.pnl_pct !== b.row.pnl_pct) moved++;
          }
          continue;
        }
        for (let i = 0; i < B[s].steps.length; i++) {
          const n = N[s].steps[i], b = B[s].steps[i], label = `${mode} ${name} step ${i}`;
          assert.deepStrictEqual(n.row, b.row, `row ${label}`);
          // 2026-12-26: the reading that settles a basis switch (counted re-deposits included) decides no PnL exit.
          if (mode === "enforce" && n.postVal.hold_resume_rebase === true && n.postVal.hold_resume_rebase_reason === "redeposit_basis" && !n.held) {
            assert.equal(n.exit, null, `switch tick ${label}`);
            switchTicks++;
            break; // the evaluator's own trackers differ from here on (one reading not fed)
          }
          assert.deepStrictEqual(n.exit, b.exit, `exit ${label}`);
          for (const k of ["pre", "postVal", "post"]) {
            assert.deepStrictEqual(mode === "shadow" && history ? strip(n[k]) : n[k], b[k], `${k} ${label}`);
          }
          if (mode === "shadow" && history) assert.equal(n.post.pre_adoption_basis != null, true, label);
          if (/\D/.test(name)) adoptedSteps++;
        }
      }
    }
    assert.ok(adoptedSteps >= 200 && moved >= 20 && switchTicks >= 1, `coverage: ${adoptedSteps} adopted steps, ${moved} moved in enforce`);
  });
});

// ── the review's cases, through the real exit path, base tree vs this tree ────────────────────
describe("accounts outside the bounds keep the exits of the base tree", () => {
  const CASES = [
    { name: "D10 W12 v1.2 held", dep: 10, wd: 12, v: 1.2, held: true, pct: 32, why: /more was withdrawn/ },
    { name: "D10 W12 v1.2", dep: 10, wd: 12, v: 1.2, pct: 32, why: /more was withdrawn/ },
    { name: "D6 W4.5 v2.4", dep: 6, wd: 4.5, v: 2.4, pct: 15, why: /a profit from before adoption/ },
    { name: "D10 W9 v0.8", dep: 10, wd: 9, v: 0.8, pct: -2, why: /is 10 % of the deposits/ },
    { name: "D10 W4 v5.1", dep: 10, wd: 4, v: 5.1, pct: -9, why: /a partial withdrawal/ },
    { name: "D10 W9.9 v1.0", dep: 10, wd: 9.9, v: 1.0, pct: 9.6, why: /is 1 % of the deposits/ },
    { name: "fees banked D10 W8 F1.5 v1.9", dep: 10, wd: 8, fees: 1.5, v: 1.9, pct: 14, why: /a profit from before adoption/ },
  ].flatMap((c) => (c.held ? [c] : [c, { ...c, name: `${c.name} (held)`, held: true }]));
  const APPLY = [
    { name: "X", dep: X.dep, wd: X.wd, fees: X.fees, v: X.c0, held: true, pct: -0.15 },
    { name: "Y", dep: Y.dep, wd: Y.wd, fees: Y.fees, v: Y.c0, held: true, pct: -2.9 },
  ];
  const run = (root, cases, mode = "enforce", stop = -15) => {
    const dir = tmp("preexit-");
    const cfgPath = path.join(dir, "cfg.json"), out = path.join(dir, "out.json");
    fs.writeFileSync(cfgPath, JSON.stringify({ root, out, mode, minutes: 75, cases, stop }));
    execFileSync(process.execPath, [fileURLToPath(new URL("./pre-adoption-exit-driver.js", import.meta.url)), cfgPath], { env: { ...process.env, MERIDIAN_DATA_DIR: path.join(dir, "data") }, stdio: ["ignore", "ignore", "pipe"], maxBuffer: 1 << 28 });
    return JSON.parse(fs.readFileSync(out, "utf8"));
  };
  test("percent, readiness, capital and exits identical over 75 min; the reason is recorded", () => {
    const base = run(baseTree(), [...CASES, ...APPLY]), now = run(WT, [...CASES, ...APPLY]);
    for (const c of CASES) {
      const { not_applied, pre_adoption, ...n } = now[c.name];
      const { not_applied: _a, pre_adoption: _b, ...b } = base[c.name];
      assert.deepStrictEqual(n, b, c.name);
      assert.equal(n.fired, null, `${c.name}: no exit at a flat value`);
      assert.equal(n.first, null, c.name);
      assert.ok(n.notReady <= 2, `${c.name}: ${n.notReady} readings not ready`);
      assert.match(not_applied, c.why, c.name);
      assert.equal(pre_adoption, false, c.name);
    }
    for (const c of APPLY) {
      assert.equal(now[c.name].not_applied, null, c.name);
      assert.equal(now[c.name].pre_adoption, true, c.name);
      assert.notDeepEqual(now[c.name].rows.at(-1), base[c.name].rows.at(-1), c.name);
    }
  });
  test("a loss from before adoption: under 85 % of the net deposit nothing changes; from 85 % a flat price stays over the stop", () => {
    // D 6, W 3 (net 3), value flat at the share of the net deposit, not held, stop −22.5, grace 60 min
    const at = (k) => ({ name: `C0/N ${k}`, dep: 6, wd: 3, v: Math.round(3 * k * 1e6) / 1e6, pct: Math.round(((3 * k - 3) / 6) * 1e4) / 100 });
    const refused = [0.5, 0.6, 0.7, 0.75, 0.8, 0.84].map(at);
    // the worst case found: a +43 % move since adoption was stopped at −25.9 %
    const worst = { name: "worst", dep: 10.82, wd: 5.13, v: 2.94, v2: 4.2163, pct: -13.6 };
    const applied = [0.85, 0.9, 1].map(at);
    const cases = [...refused, worst, ...applied];
    const base = run(baseTree(), cases, "enforce", -22.5), now = run(WT, cases, "enforce", -22.5);
    for (const c of [...refused, worst]) {
      const { not_applied, pre_adoption, ...n } = now[c.name];
      const { not_applied: _a, pre_adoption: _b, ...b } = base[c.name];
      assert.deepStrictEqual(n, b, c.name);
      assert.equal(pre_adoption, false, c.name);
      assert.match(not_applied, /a loss from before adoption/, c.name);
      assert.equal(n.fired?.action ?? null, c.name === "C0/N 0.5" ? "STOP_LOSS" : null, `${c.name}: base stops only the −25 % row`);
    }
    for (const c of applied) {
      const n = now[c.name];
      assert.equal(n.pre_adoption, true, c.name);
      assert.equal(n.fired, null, c.name);
      assert.ok(n.rows.at(-1)[0] >= -15, `${c.name}: ${n.rows.at(-1)[0]}`);
    }
  });
});
