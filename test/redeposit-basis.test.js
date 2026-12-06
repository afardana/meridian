// Same-range re-deposit and the PnL % basis (redeposit-basis.js, 2026-12-06).
//
// A Meteora-UI Rebalance that keeps the bin range withdraws and re-deposits the whole position in
// one slot: Meteora's gross deposits roughly double, no re-range counter moves, and the live percent
// (pnl_sol / gross deposits) halves. EET-SOL FM34tCS1 2026-12-05: live −29.09 %, real −55.95 %.
// Covered here:
//   (1) the pure classifier, the basis-switch decision, the valuation-reference rescale;
//   (2) a WHOLE-TREE differential: the base commit's tree (git archive of BASE_COMMIT, every module
//       its own) and this tree each run in their own process (test/redeposit-driver.js) — the EET
//       fixture script plus seeded random sequences with failed /pnl refreshes ({} and basis-only
//       stale copies), failed signature reads, garbage, pending bot flows, held positions — through
//       the real valuation AND the exit evaluator (or the hold sync functions on HOLD); off must be
//       identical in rows, exits and tracked state, shadow identical minus its own fields;
//   (3) enforce against an independent reference: the count, the percent basis of every reading,
//       and every re-base (trailing, pending exits, tick ring, hold_resume_rebase, the switch stamp,
//       the held high) — sentinels show that nothing is re-based anywhere else. Set
//       REDEPOSIT_ENFORCE_COMMIT=<sha> to run this part against another commit (4eec42c fails it);
//   (4) in-process unit cases: the switch moment, a missing Meteora record, capital re-base
//       pending, interactions (top-up, partial withdrawal on HOLD, straddle, range change, re-range
//       on HOLD, adoption basis, closed-API path, perf record, restart, adoptOrphanPosition), and
//       that the key is operator-only.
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
const json = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const r2 = (v) => Math.round(v * 100) / 100;
const NEW_FIELDS = ["meteora_flow_seen", "redeposit_count", "redeposit_events", "redeposit_first_at", "pct_basis_last", "pct_basis_switch", "hold_resume_rebase_reason", "hold_peak_reseed"];
const stripNew = (t) => { if (t == null) return t; const o = json(t); for (const k of NEW_FIELDS) delete o[k]; return o; };
// The base tree's setPositionHold / close paths still null the in-range rug latch fields; this tree
// no longer has them (crash / rug exit rules removed 2026-12-06). Stripped from the BASE side only.
const RUG_LATCH_FIELDS = ["rug_latch", "rug_latch_last_low"];
const stripRug = (t) => { if (t == null) return t; const o = json(t); for (const k of RUG_LATCH_FIELDS) delete o[k]; return o; };

// ── (1) pure parts ────────────────────────────────────────────────────────────────────────────
describe("classifyMeteoraFlowStep", () => {
  const T0 = Date.parse("2026-12-05T23:35:00Z");
  const seen = (d, w, extra = {}) => ({ deposits_sol: d, withdrawals_sol: w, at: new Date(T0).toISOString(), ...extra });
  const step = (s, d, w, o = {}) => RB.classifyMeteoraFlowStep(s, { deposits_sol: d, withdrawals_sol: w }, { capitalSol: 3, nowMs: T0 + 60_000, ...o });

  test("first sight only seeds; unchanged writes nothing", () => {
    assert.equal(step(null, 3, 0).action, "seed");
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
  test("a top-up, a withdrawal, a mismatch, a small change are not round trips; bounds are inclusive", () => {
    assert.equal(step(seen(3, 0), 5, 0).action, "open_half");
    assert.equal(step(seen(3, 0), 3, 1).action, "open_half");
    assert.equal(step(seen(3, 0), 5, 1).action, "open_half");
    assert.equal(step(seen(3, 0), 3.3, 0).action, "track");
    assert.equal(step(seen(3, 0), 3.5, 0.5).action, "track");
    assert.equal(step(seen(3, 0), 3.6, 0.6).action, "count");
    assert.equal(step(seen(3, 0), 3.6, 0.45).action, "open_half");
    assert.equal(step(seen(3, 0), 5, 2 - 0.15).action, "count");
    assert.equal(step(seen(3, 0), 5, 2 - 0.1501).action, "open_half");
    assert.equal(RB.isRoundTripStep(0.05, 0.07, 0.1), true);
    assert.equal(RB.isRoundTripStep(0.049, 0.049, 0.1), false);
  });
  test("pending bot flow, decreasing totals, unknown capital re-seed; garbage is ignored", () => {
    assert.equal(step(seen(3, 0), 5.77, 2.77, { flowPending: true }).action, "reseed");
    assert.equal(step(seen(3, 1), 5.77, 0.5).action, "reseed");
    assert.equal(step(seen(3, 0), 5.77, 2.77, { capitalSol: 0 }).action, "reseed");
    for (const bad of [NaN, null, undefined, "", "abc", -1, Infinity, true]) {
      assert.equal(RB.classifyMeteoraFlowStep(seen(3, 0), { deposits_sol: bad, withdrawals_sol: 0 }, { capitalSol: 3 }).action, "skip", String(bad));
    }
    assert.equal(step(seen(3, 0), "5.77", "2.77").action, "count", "Meteora sends numeric strings");
  });
  test("split index in either order, within 15 min; an expired half is dropped", () => {
    const a = step(seen(3, 0), 5.77, 0);
    assert.equal(a.action, "open_half");
    const b = RB.classifyMeteoraFlowStep(a.seen, { deposits_sol: 5.77, withdrawals_sol: 2.773 }, { capitalSol: 5.77, nowMs: T0 + 10 * 60_000 });
    assert.equal(b.action, "count");
    assert.equal(b.counted.split, true);
    const w = step(seen(3, 0), 3, 2.77);
    assert.equal(RB.classifyMeteoraFlowStep(w.seen, { deposits_sol: 5.77, withdrawals_sol: 2.77 }, { capitalSol: 3, nowMs: T0 + 15 * 60_000 }).action, "count");
    assert.notEqual(RB.classifyMeteoraFlowStep(w.seen, { deposits_sol: 5.77, withdrawals_sol: 2.77 }, { capitalSol: 3, nowMs: T0 + 17 * 60_000 }).action, "count");
    const x = RB.classifyMeteoraFlowStep(a.seen, { deposits_sol: 5.77, withdrawals_sol: 0 }, { capitalSol: 3, nowMs: T0 + 60 * 60_000 });
    assert.equal(x.action, "track");
    assert.ok(!x.seen.open_half);
  });
  test("meteoraFlowTotals: unknown for {}, garbage, deposits ≤ 0, negative withdrawals", () => {
    assert.deepEqual(RB.meteoraFlowTotals({ allTimeDeposits: { total: { sol: "5.77" } }, allTimeWithdrawals: { total: { sol: "2.77" } } }), { deposits_sol: 5.77, withdrawals_sol: 2.77 });
    for (const m of [{}, null, undefined, { allTimeDeposits: { total: { sol: 0 } }, allTimeWithdrawals: { total: { sol: 0 } } },
      { allTimeDeposits: { total: { sol: -1 } }, allTimeWithdrawals: { total: { sol: 0 } } },
      { allTimeDeposits: { total: { sol: 3 } }, allTimeWithdrawals: { total: { sol: -0.1 } } },
      { allTimeDeposits: { total: { sol: "abc" } }, allTimeWithdrawals: { total: { sol: 0 } } }]) {
      assert.equal(RB.meteoraFlowTotals(m), null, JSON.stringify(m));
    }
  });
  test("mode parsing and the one basis test", () => {
    assert.equal(RB.redepositBasisMode({}), "shadow");
    assert.equal(RB.redepositBasisMode({ redepositBasisMode: "bogus" }), "shadow");
    assert.equal(RB.redepositBasisMode({ redepositBasisMode: "enforce" }), "enforce");
    const t = { amount_sol: 3, redeposit_count: 1 };
    assert.equal(RB.pctBasisSol(t, 5.77, "shadow"), 5.77);
    assert.equal(RB.pctBasisSol(t, 5.77, "enforce"), 3);
    assert.equal(RB.pctBasisSol({ amount_sol: 3, rebalance_count: 1 }, 5.77, "off"), 3);
    assert.equal(pnl.pnlPctBasisSol(t, 5.77, "enforce"), 3);
    assert.equal(rowPctBaseSol({ deposit_sol: 5.77 }, 3, t, "enforce"), 3);
    assert.equal(rowPctBaseSol({ deposit_sol: 5.77 }, 3, t), 5.77);
    assert.deepEqual(RB.currentPctBasis(t, 5.77, "enforce"), { sol: 3, kind: "capital", capital_sol: 3, redeposit: true });
    assert.deepEqual(RB.currentPctBasis(t, 5.77, "shadow"), { sol: 5.77, kind: "deposits", capital_sol: 3, redeposit: false });
  });
});

describe("decidePctBasisSwitch", () => {
  const b = (sol, kind, cap, redeposit) => ({ sol, kind, capital_sol: cap, redeposit });
  test("first reading stores; an unchanged basis writes nothing", () => {
    assert.deepEqual(RB.decidePctBasisSwitch(null, b(3, "deposits", 3, false)), { store: true, rebase: false, reason: "nothing stored" });
    assert.equal(RB.decidePctBasisSwitch(b(3, "capital", 3, true), b(3, "capital", 3, true)).store, false);
  });
  test("normal case (count on the refresh that doubles the deposits): deposits ◎3 → capital ◎3 does not re-base", () => {
    assert.deepEqual(RB.decidePctBasisSwitch(b(3, "deposits", 3, false), b(3, "capital", 3, true)), { store: true, rebase: false, reason: "basis did not move" });
  });
  test("late activation and enforce → off re-base; a non-redeposit move does not", () => {
    assert.equal(RB.decidePctBasisSwitch(b(5.77, "deposits", 3, false), b(3, "capital", 3, true)).rebase, true);
    assert.equal(RB.decidePctBasisSwitch(b(3, "capital", 3, true), b(5.77, "deposits", 3, false)).rebase, true);
    assert.equal(RB.decidePctBasisSwitch(b(3, "deposits", 3, false), b(4, "deposits", 3, false)).rebase, false, "a plain top-up on a deposits basis is not ours");
    assert.equal(RB.decidePctBasisSwitch(b(3, "capital", 3, false), b(3, "capital", 3, true)).rebase, false, "a straddle taking over keeps the capital");
  });
  test("a capital change the reconciler booked is the capital path's; one that does not explain the move is ours", () => {
    assert.equal(RB.decidePctBasisSwitch(b(3, "capital", 3, true), b(4, "capital", 4, true)).rebase, false);
    assert.equal(RB.decidePctBasisSwitch(b(5.77, "deposits", 5.77, false), b(3, "capital", 3, true)).rebase, false, "split index: the capital moved back with the basis");
    assert.equal(RB.decidePctBasisSwitch(b(5.77, "deposits", 3, false), b(3.3, "capital", 3.3, true)).rebase, true, "capital moved 10 %, basis moved 43 %");
  });
  test("tolerance: > 2 % and > ◎0.01", () => {
    assert.equal(RB.decidePctBasisSwitch(b(1, "capital", 1, true), b(1.015, "deposits", 1, false)).rebase, false);
    assert.equal(RB.decidePctBasisSwitch(b(0.3, "capital", 0.3, true), b(0.309, "deposits", 0.3, false)).rebase, false);
    assert.equal(RB.decidePctBasisSwitch(b(1, "capital", 1, true), b(1.05, "deposits", 1, false)).rebase, true);
  });
});

describe("rescaleValuationRef / rememberBounded", () => {
  test("the reference is the same SOL PnL on the other base: pnl × from / to; suspect state kept", () => {
    const ref = { key: "-1.68|-618|x", pnl: -1.68, bin: -618, suspect: true, dir: "down", since: 123, freshAt: 100, trustedAt: 90 };
    const s = RB.rescaleValuationRef(ref, 5.77, 3);
    assert.ok(Math.abs(s.pnl - (-1.68 * 5.77) / 3) < 1e-12);
    assert.equal(s.key, null);
    for (const k of ["bin", "suspect", "dir", "since", "freshAt", "trustedAt"]) assert.equal(s[k], ref[k], k);
    assert.equal(RB.rescaleValuationRef(ref, NaN, 3), null);
    assert.equal(RB.rescaleValuationRef(null, 5.77, 3), null);
  });
  test("rememberBounded keeps the newest N", () => {
    const m = new Map();
    for (let i = 0; i < 600; i++) RB.rememberBounded(m, `p${i}`, i, 512);
    assert.equal(m.size, 512);
    assert.equal(m.has("p0"), false);
    assert.equal(m.get("p599"), 599);
  });
  test("index.js rescales (not drops) its reference on a switch, once per stamp, bounded", () => {
    const src = fs.readFileSync(new URL("../index.js", import.meta.url), "utf8");
    assert.match(src, /const basisSwitch = trackedForRef\?\.pct_basis_switch;\s*if \(basisSwitch\?\.at && _basisSwitchRefSeen\.get\(p\.position\) !== basisSwitch\.at\) \{\s*rememberBounded\(_basisSwitchRefSeen, p\.position, basisSwitch\.at\);\s*const ref = _lastValuation\.get\(p\.position\);\s*if \(ref\) \{\s*const scaled = rescaleValuationRef\(ref, basisSwitch\.from_sol, basisSwitch\.to_sol\);/);
  });
});

// ── harness for (2)/(3): one process per tree ─────────────────────────────────────────────────
const BASE_COMMIT = "bb4c112";
const WT = fileURLToPath(new URL("..", import.meta.url));
const DRIVER = fileURLToPath(new URL("./redeposit-driver.js", import.meta.url));
const gitAt = (args, opts = {}) => execFileSync("git", ["-C", WT, ...args], { stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1 << 28, ...opts });
function hasGit() { try { execFileSync("git", ["--version"], { stdio: "ignore" }); return true; } catch (e) { return e?.code !== "ENOENT"; } }
const tmpDirs = [];
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });
function treeAt(commit) {
  assert.doesNotThrow(() => gitAt(["cat-file", "-e", `${commit}^{commit}`]), `commit ${commit} is missing`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `rdtree-${commit}-`));
  tmpDirs.push(dir);
  const tar = gitAt(["archive", "--format=tar", commit]);
  execFileSync("tar", ["-x", "-C", dir], { input: tar });
  fs.symlinkSync(fs.realpathSync(path.join(WT, "node_modules")), path.join(dir, "node_modules"));
  return dir;
}
const SEEDS = Array.from({ length: 28 }, (_, i) => i + 1);
const STEPS = 18;
const EET_SCRIPT = {
  capital: FX.capital_sol, held: false, active: FX.on_chain_after_zap.active_bin, x: FX.on_chain_after_zap.x, y: FX.on_chain_after_zap.y,
  steps: [
    { at: FX.meteora_before.at, dep: FX.meteora_before.deposits_sol, wd: FX.meteora_before.withdrawals_sol, fees: FX.meteora_before.fees_sol },
    { at: FX.meteora_after.at, dep: String(FX.meteora_after.deposits_sol), wd: String(FX.meteora_after.withdrawals_sol), fees: FX.meteora_after.fees_sol },
    { at: "2026-12-05T23:40:19Z", dep: String(FX.meteora_after.deposits_sol), wd: String(FX.meteora_after.withdrawals_sol), fees: FX.meteora_after.fees_sol },
  ],
};
function runDriver(root, mode, { sentinels = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rddrv-"));
  tmpDirs.push(dir);
  const cfgPath = path.join(dir, "cfg.json");
  const out = path.join(dir, "out.json");
  fs.writeFileSync(cfgPath, JSON.stringify({ root, out, mode, seeds: SEEDS, steps: STEPS, sentinels, script: EET_SCRIPT }));
  execFileSync(process.execPath, [DRIVER, cfgPath], { env: { ...process.env, MERIDIAN_DATA_DIR: path.join(dir, "data") }, stdio: ["ignore", "ignore", "pipe"], maxBuffer: 1 << 28 });
  return JSON.parse(fs.readFileSync(out, "utf8"));
}

// ── (2) whole-tree differential: off identical, shadow identical minus its own fields ─────────
describe("(2) whole base tree vs this tree", () => {
  test("off: rows, exits and tracked state identical to the base tree; shadow: identical but its own fields", (t) => {
    if (!hasGit()) { t.skip("no git"); return; }
    const base = runDriver(treeAt(BASE_COMMIT), "off");
    const off = runDriver(WT, "off");
    const sh = runDriver(WT, "shadow");
    let n = 0, fails = 0, counted = 0;
    for (let s = 0; s < base.length; s++) {
      for (let i = 0; i < base[s].steps.length; i++) {
        const B = base[s].steps[i], O = off[s].steps[i], S = sh[s].steps[i];
        const label = `seed ${base[s].seed} step ${i}`;
        // hold_take_profit_pct (hold-take-profit.js, 2026-12-06) is a display field added to every row later (null here).
        const noHtp = (r) => { const c = { ...r }; assert.equal(c.hold_take_profit_pct ?? null, null); delete c.hold_take_profit_pct; return c; };
        assert.deepStrictEqual(noHtp(O.row), B.row, `off row ${label}`);
        assert.deepStrictEqual(O.exit, B.exit, `off exit ${label}`);
        for (const k of ["pre", "postVal", "post"]) assert.deepStrictEqual(O[k], stripRug(B[k]), `off ${k} ${label}`);
        for (const f of RUG_LATCH_FIELDS) assert.equal(O.post?.[f], undefined, `no ${f} ${label}`);
        for (const f of NEW_FIELDS) assert.equal(O.post[f], undefined, `off writes no ${f} ${label}`);
        assert.deepStrictEqual(noHtp(S.row), B.row, `shadow row ${label}`);
        assert.deepStrictEqual(S.exit, B.exit, `shadow exit ${label}`);
        for (const k of ["pre", "postVal", "post"]) assert.deepStrictEqual(stripNew(S[k]), stripNew(stripRug(B[k])), `shadow ${k} ${label}`);
        assert.equal(S.post.pct_basis_switch, undefined, `shadow never re-bases ${label}`);
        if (B.fail) fails++;
        n++;
      }
      counted += sh[s].steps.at(-1).post.redeposit_count ?? 0;
    }
    // EET script (seed 0): counted on the refresh that carries the re-deposit
    assert.equal(sh[0].steps[1].post.redeposit_count, 1);
    assert.equal(sh[0].steps[1].row.pnl_pct, base[0].steps[1].row.pnl_pct);
    assert.ok(n >= 500 && fails >= 40 && counted >= 10, `coverage: ${n} steps, ${fails} failed refreshes, ${counted} counted`);
  });
});

// ── (3) enforce against an independent reference ──────────────────────────────────────────────
function refNum(v) { if (v == null || v === "" || typeof v === "boolean") return null; const n = Number(v); return Number.isFinite(n) ? n : null; }
const rtRef = (a, b, c) => Math.min(a, b) >= Math.max(0.05, 0.2 * c) - 1e-9 && Math.abs(a - b) <= Math.max(0.02, 0.05 * c) + 1e-9;
// The count: same specification, written independently of the module.
function refCountStep(st, d, w, cap, pending, now) {
  if (d == null || w == null || !(d > 0) || w < 0) return st;
  if (!st.seen) return { ...st, seen: { d, w }, open: null };
  const dD = d - st.seen.d, dW = w - st.seen.w;
  const openLive = st.open && now - st.open.at <= 15 * 60_000 ? st.open : null;
  if (Math.abs(dD) <= 1e-6 && Math.abs(dW) <= 1e-6) return { ...st, open: openLive };
  if (pending || dD < -1e-6 || dW < -1e-6 || !(cap > 0)) return { ...st, seen: { d, w }, open: null };
  if (rtRef(dD, dW, cap)) return { ...st, count: st.count + 1, seen: { d, w }, open: null };
  if (openLive) {
    if (rtRef(d - openLive.d, w - openLive.w, openLive.cap)) return { ...st, count: st.count + 1, seen: { d, w }, open: null };
    return { ...st, seen: { d, w }, open: openLive };
  }
  if (Math.max(dD, dW) >= Math.max(0.05, 0.2 * cap) - 1e-9) return { ...st, seen: { d, w }, open: { d: st.seen.d, w: st.seen.w, at: now, cap } };
  return { ...st, seen: { d, w }, open: null };
}
// The re-base: stored basis vs the basis actually used, written independently.
function refRebaseStep(stored, { known, pendingCapital, dep, cap, count }) {
  if (!known || pendingCapital) return { stored, rebase: false };
  const onCap = count > 0 && cap > 0 && dep > cap;
  const cur = { sol: onCap ? cap : dep, cap, decides: onCap };
  if (!stored) return { stored: cur, rebase: false };
  const moved = Math.abs(stored.sol - cur.sol) > Math.max(0.01, 0.02 * Math.max(stored.sol, cur.sol));
  let rebase = moved && (cur.decides || stored.decides);
  if (rebase && Math.abs(stored.cap - cap) > 1e-9 && Math.abs((cur.sol / stored.sol) / (cap / stored.cap) - 1) <= 0.02) rebase = false;
  return { stored: cur, rebase };
}

describe("(3) enforce: count, percent basis and every re-base against an independent reference", () => {
  test("sentinels move only where the reference re-bases; the percent is on the reference basis", (t) => {
    if (!hasGit()) { t.skip("no git"); return; }
    const commit = process.env.REDEPOSIT_ENFORCE_COMMIT;
    const res = runDriver(commit ? treeAt(commit) : WT, "enforce", { sentinels: true });
    let rebases = 0, failSteps = 0, capSteps = 0;
    for (const s of res) {
      let ref = { count: 0, seen: null, open: null };
      let stored = null;
      for (const st of s.steps) {
        const label = `seed ${s.seed} step ${st.i}`;
        if (!st.row) continue;
        const cap = Number(st.pre.amount_sol);
        const known = Number(st.row.lifetime_deposits_sol) > 0 && Number(st.row.lifetime_withdrawals_sol) >= 0;
        const d = known ? refNum(st.row.lifetime_deposits_sol) : null;
        const w = known ? refNum(st.row.lifetime_withdrawals_sol) : null;
        ref = refCountStep(ref, d, w, cap, st.pendingLive, st.now);
        assert.equal(st.postVal.redeposit_count ?? 0, ref.count, `count ${label}`);
        const dep = Number(st.row.deposit_sol);
        const r = refRebaseStep(stored, { known, pendingCapital: !!st.pre.capital_rebase_pending, dep, cap, count: ref.count });
        stored = r.stored;
        if (!known) failSteps++;
        // percent basis
        const onCap = ref.count > 0 && cap > 0 && dep > cap;
        if (onCap) capSteps++;
        const basis = onCap ? cap : dep;
        assert.ok(Math.abs(st.row.pnl_pct - r2((st.row.pnl_sol_rule / basis) * 100)) <= 0.011 + 1e-6 / basis * 100, `pct on ${onCap ? "capital" : "deposits"} ${label}: ${st.row.pnl_pct} vs ${st.row.pnl_sol_rule}/${basis}`);
        const stampPre = st.pre.pct_basis_switch?.at ?? st.pre.pct_basis_switched_at ?? null;
        const stampVal = st.postVal.pct_basis_switch?.at ?? st.postVal.pct_basis_switched_at ?? null;
        if (r.rebase) {
          rebases++;
          assert.equal(stampVal, new Date(st.now).toISOString(), `switch stamp ${label}`);
          assert.equal(st.postVal.trailing_active, false, `trailing disarmed ${label}`);
          assert.equal(st.postVal.pending_exit_action, null, `pending exit cleared ${label}`);
          assert.deepEqual(st.postVal.pnl_tick_history, [], `ticks cleared ${label}`);
          assert.equal(st.postVal.hold_resume_rebase, true, `peak re-base armed ${label}`);
          if (st.held) {
            const usable = st.row.pnl_quality === "valid" && !st.row.pnl_pct_suspicious;
            assert.equal(st.postVal.hold_peak_pnl_pct, usable ? st.row.pnl_pct : null, `held high ${label}`);
          } else if (st.post.hold_resume_rebase === false) {
            assert.equal(st.post.peak_pnl_pct, st.row.pnl_pct, `peak re-based on this reading ${label}`);
          }
        } else {
          assert.equal(stampVal, stampPre, `no switch ${label}`);
          assert.equal(st.postVal.trailing_active, true, `sentinel trailing kept ${label}`);
          assert.equal(st.postVal.pending_exit_action, "SENTINEL", `sentinel pending exit kept ${label}`);
          assert.deepEqual(st.postVal.pnl_tick_history, [99], `sentinel ticks kept ${label}`);
          assert.equal(st.postVal.hold_resume_rebase, st.pre.hold_resume_rebase, `hold_resume_rebase untouched ${label}`);
          if (st.held) assert.equal(st.postVal.hold_peak_pnl_pct, st.pre.hold_peak_pnl_pct, `held high untouched ${label}`);
        }
      }
    }
    // EET script: on the capital from the refresh that carries the re-deposit, no step, no re-base
    const e = res[0].steps;
    assert.equal(e[1].row.pnl_pct, r2((e[1].row.pnl_sol_rule / 3) * 100));
    assert.ok(Math.abs(e[1].row.pnl_pct - e[0].row.pnl_pct) < 0.5, `continuous ${e[0].row.pnl_pct} → ${e[1].row.pnl_pct}`);
    assert.equal(e[1].postVal.pct_basis_switch, undefined);
    assert.ok(failSteps >= 40 && capSteps >= 40, `coverage: ${failSteps} readings with unknown totals, ${capSteps} on the capital, ${rebases} re-bases`);
  });
});

// ── (4) in-process cases ──────────────────────────────────────────────────────────────────────
const jsonRes = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, statusText: "x", headers: new Headers(), json: async () => body, text: async () => JSON.stringify(body) });
const WALLET = FX.wallet;
const XMINT = FX.token_x_mint;
const ON = FX.on_chain_after_zap;
const perBaseAt = (bin) => Math.pow(1 + FX.bin_step / 1e4, bin) * 1e-3;
const POS = new Map(); // address → { pool, meteora: {dep, wd, fees} | null (no record), active, x, y, lower, upper }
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
          totalXAmount: String(Math.round(d.x * 1e6)), totalYAmount: String(Math.round(d.y * 1e9)), feeX: "0", feeY: "0",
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
      return Promise.resolve(jsonRes([{ id: SOL, usdPrice: SOL_USD, updatedAt: nowIso, symbol: "SOL" }, { id: XMINT, usdPrice: perBaseAt(ON.active_bin) * SOL_USD, updatedAt: nowIso, symbol: "EET" }]));
    }
    if (u.includes("/pnl?")) {
      const [pos, d] = [...POS.entries()].find(([, x]) => u.includes(x.pool));
      const m = d.meteora;
      if (!m) return Promise.resolve(jsonRes({ positions: [] })); // no record → the valuation gets {}
      return Promise.resolve(jsonRes({ positions: [{
        positionAddress: pos, poolAddress: d.pool, owner: WALLET,
        allTimeDeposits: { total: { sol: m.dep, usd: Number(m.dep) * SOL_USD } },
        allTimeWithdrawals: { total: { sol: m.wd, usd: Number(m.wd) * SOL_USD } },
        allTimeFees: { total: { sol: m.fees ?? 0, usd: Number(m.fees ?? 0) * SOL_USD } },
        createdAt: 1_796_512_428, tokenX: "EET", tokenY: "SOL", feePerTvl24h: 4, isOutOfRange: false,
      }] }));
    }
    return Promise.reject(new Error("no pool detail in this test"));
  };
}
async function readRows() {
  pnl.resetMeteoraCacheForTests();
  pnl.resetPoolDiscoveryCacheForTests();
  pnl.resetPriceFeedForTests?.();
  pnl.setLatestSigReaderForTests(() => "sigA");
  return (await pnl.buildPositionsFromMapForTests(WALLET, decodedMap())).positions;
}
const rowOf = (rows, pos) => rows.find((r) => r.position === pos);
const NOW0 = Date.parse(FX.meteora_before.at);
const T_AFTER = Date.parse(FX.meteora_after.at);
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
  Object.assign(state.getTrackedPosition(pos), { adopted: true, adopted_at: new Date(NOW0 - 20 * 60_000).toISOString(), ...extra });
  if (held) state.setPositionHold(pos, true, "test");
  return pos;
}
const afterMeteora = () => ({ dep: FX.meteora_after.deposits_sol, wd: FX.meteora_after.withdrawals_sol, fees: FX.meteora_after.fees_sol });
async function counted(mode, { held = false } = {}) {
  config.management.redepositBasisMode = mode;
  const pos = newPosition({ held });
  await readRows();
  mock.timers.setTime(T_AFTER);
  POS.get(pos).meteora = afterMeteora();
  const row = rowOf(await readRows(), pos);
  return { pos, row, t: state.getTrackedPosition(pos) };
}
const at = (sec) => mock.timers.setTime(T_AFTER + sec * 1000);

describe("(4) the switch moment", () => {
  test("finding 1: a missing Meteora record ({}) between two good refreshes stores nothing and re-bases nothing", async () => {
    setup();
    try {
      const { pos, row, t } = await counted("enforce");
      assert.equal(row.pnl_pct, r2((row.pnl_sol_rule / 3) * 100));
      assert.deepEqual({ sol: t.pct_basis_last.sol, kind: t.pct_basis_last.kind, redeposit: t.pct_basis_last.redeposit }, { sol: 3, kind: "capital", redeposit: true });
      Object.assign(t, { trailing_active: true, pending_exit_action: "TRAILING_TP", pnl_tick_history: [1, 2] });
      const stored = json(t.pct_basis_last);
      POS.get(pos).meteora = null; at(5);
      const failed = rowOf(await readRows(), pos);
      assert.equal(failed.deposit_sol, 3, "the valuation fell back to the capital");
      assert.deepEqual(t.pct_basis_last, stored, "a reading with unknown totals stores nothing");
      POS.get(pos).meteora = afterMeteora(); at(10);
      await readRows();
      assert.equal(t.pct_basis_switch, undefined, "no re-base on recovery");
      assert.equal(t.trailing_active, true);
      assert.equal(t.pending_exit_action, "TRAILING_TP");
      assert.deepEqual(t.pnl_tick_history, [1, 2]);
    } finally { teardown(); }
  });

  test("shadow → enforce (restart): one re-base, the evaluator re-bases the peak, enforce → off re-bases back", async () => {
    setup();
    try {
      const { pos, t } = await counted("shadow");
      assert.equal(t.pct_basis_last.kind, "deposits");
      Object.assign(t, { peak_pnl_pct: 1.2, trailing_active: true, pnl_tick_history: [1, 1.1, 1.2], pending_exit_action: "TRAILING_TP", pending_exit_count: 1, pending_peak_pnl_pct: 1.3, pending_peak_confirm_count: 1 });
      config.management.redepositBasisMode = "enforce"; at(5);
      const row = rowOf(await readRows(), pos);
      assert.equal(row.pnl_pct, r2((row.pnl_sol_rule / 3) * 100));
      assert.deepEqual(t.pct_basis_switch, { at: new Date(T_AFTER + 5000).toISOString(), from_sol: Math.round(FX.meteora_after.deposits_sol * 1e6) / 1e6, to_sol: 3 });
      assert.equal(t.trailing_active, false);
      assert.deepEqual(t.pnl_tick_history, []);
      assert.equal(t.pending_exit_action, null);
      assert.equal(t.pending_peak_pnl_pct, null);
      assert.equal(t.hold_resume_rebase, true);
      assert.equal(t.hold_resume_rebase_reason, "redeposit_basis");
      assert.equal(t.peak_pnl_pct, 1.2, "not multiplied");
      state.updatePnlAndCheckExits(pos, { ...row, pnl_management_ready: true }, config.management);
      assert.equal(t.peak_pnl_pct, row.pnl_pct);
      assert.equal(t.hold_resume_rebase, false);
      assert.equal(t.hold_resume_rebase_reason, undefined);
      const stamp = t.pct_basis_switch.at;
      at(10); await readRows();
      assert.equal(t.pct_basis_switch.at, stamp, "once");
      config.management.redepositBasisMode = "off"; at(15);
      const rowOff = rowOf(await readRows(), pos);
      assert.equal(rowOff.pnl_pct, r2((rowOff.pnl_sol_rule / FX.meteora_after.deposits_sol) * 100));
      assert.equal(t.pct_basis_switch.to_sol, Math.round(FX.meteora_after.deposits_sol * 1e6) / 1e6);
      assert.equal(t.hold_resume_rebase, true);
    } finally { teardown(); }
  });

  test("the stored basis survives a json restart and decides the first reading after it", async () => {
    setup();
    try {
      const { pos } = await counted("shadow");
      const before = json(state.getTrackedPosition(pos));
      await state.flushState();
      await state.initState();
      assert.deepStrictEqual(json(state.getTrackedPosition(pos)), before);
      config.management.redepositBasisMode = "enforce"; at(5);
      await readRows();
      assert.ok(state.getTrackedPosition(pos).pct_basis_switch, "restart in enforce: the late switch re-bases");
    } finally { teardown(); }
  });

  test("on HOLD: held high reset to the reading, latch zeroed, thin-limit state dropped; the hold branch skips that tick once", async () => {
    setup();
    try {
      const { pos, t } = await counted("shadow", { held: true });
      Object.assign(t, { hold_peak_pnl_pct: 4.0, hold_giveback_alert_pp: 10, hold_giveback_alert_at: "x", hold_thin_limit: { ref: { pnl_pct: -1, bin: -618, at: "x" }, streak: null } });
      config.management.redepositBasisMode = "enforce"; at(5);
      const row = rowOf(await readRows(), pos);
      assert.equal(t.hold_peak_pnl_pct, row.pnl_pct);
      assert.equal(t.hold_giveback_alert_pp, 0);
      assert.equal(t.hold_thin_limit, null);
      assert.equal(heldBasisSwitchedNow(pos, t, Date.now()), true);
      assert.equal(heldBasisSwitchedNow(pos, t, Date.now()), false, "once per switch");
      assert.equal(heldBasisSwitchedNow("other", { pct_basis_switch: { at: new Date(Date.now() - 10 * 60_000).toISOString() } }, Date.now()), false, "an old stamp is not acted on");
    } finally { teardown(); }
  });

  test("on HOLD with an unusable reading: the held high is reseeded from the next reading", () => {
    const pos = newPosition({ held: true });
    const t = state.getTrackedPosition(pos);
    state.noteRedepositReading(pos, { mode: "shadow", totalsKnown: true, pnlSol: -0.1, depositsSol: 5.77 });
    Object.assign(t, { redeposit_count: 1, peak_pnl_pct: 2.5, hold_peak_pnl_pct: 4.0 });
    state.noteRedepositReading(pos, { mode: "enforce", totalsKnown: true, pnlSol: -0.1, depositsSol: 5.77, usable: false, pctNow: -3.3 });
    assert.equal(t.hold_peak_pnl_pct, null);
    assert.equal(t.hold_peak_reseed, true);
    state.noteHoldPeakReading(pos, -3.1);
    assert.equal(t.hold_peak_pnl_pct, -3.1);
    assert.equal(t.hold_peak_reseed, undefined);
  });

  test("5d: a capital re-base pending defers everything; afterwards a move the capital explains is the capital path's, one it does not is re-based", () => {
    const pos = newPosition();
    const t = state.getTrackedPosition(pos);
    state.noteRedepositReading(pos, { mode: "shadow", totalsKnown: true, depositsSol: 5.77 }); // stored: deposits 5.77 on ◎3
    t.redeposit_count = 1;
    // top-up booked by the reconciler (◎3 → ◎3.3) while the flag would flip: deferred
    Object.assign(t, { amount_sol: 3.3, capital_rebase_pending: { from_sol: 3, to_sol: 3.3 } });
    const stored = json(t.pct_basis_last);
    assert.equal(state.noteRedepositReading(pos, { mode: "enforce", totalsKnown: true, depositsSol: 6.07 }), null);
    assert.deepEqual(t.pct_basis_last, stored);
    assert.equal(t.pct_basis_switch, undefined);
    // settled: the basis moved 5.77 → 3.3 (−43 %) while the capital moved +10 % — the capital
    // re-base scaled the references by 3 / 3.3, which is the wrong scale here: re-based
    t.capital_rebase_pending = null;
    state.noteRedepositReading(pos, { mode: "enforce", totalsKnown: true, depositsSol: 6.07 });
    assert.equal(t.pct_basis_switch?.to_sol, 3.3);
    // a later top-up on the capital basis: explained by the capital — no re-base
    const stamp = t.pct_basis_switch.at;
    t.amount_sol = 4.3;
    state.noteRedepositReading(pos, { mode: "enforce", totalsKnown: true, depositsSol: 7.07 });
    assert.equal(t.pct_basis_switch.at, stamp);
    assert.equal(t.pct_basis_last.sol, 4.3);
  });
});

describe("(4) interactions", () => {
  test("external top-up after a counted re-deposit: the reconciler moves the capital, no re-base, nothing counted twice", async () => {
    setup();
    try {
      const { pos, t } = await counted("enforce");
      POS.get(pos).meteora = { ...afterMeteora(), dep: FX.meteora_after.deposits_sol + 1.0 };
      POS.get(pos).y += 1.0;
      at(60);
      const row = rowOf(await readRows(), pos);
      state.updatePnlAndCheckExits(pos, { ...row, pnl_management_ready: true }, config.management);
      assert.ok(Math.abs(t.amount_sol - 4.0) < 0.01, `amount_sol ${t.amount_sol}`);
      assert.equal(t.redeposit_count, 1);
      at(65);
      const row2 = rowOf(await readRows(), pos);
      assert.equal(row2.pnl_pct, r2((row2.pnl_sol_rule / t.amount_sol) * 100));
      t.capital_rebase_pending = null; at(70);
      await readRows();
      assert.equal(t.pct_basis_switch, undefined, "a capital change is the capital path's");
    } finally { teardown(); }
  });

  test("partial withdrawal on HOLD after a counted re-deposit: capital sync and the cost-basis marker still work", async () => {
    setup();
    try {
      const { pos, t } = await counted("enforce", { held: true });
      POS.get(pos).meteora = { ...afterMeteora(), wd: FX.meteora_after.withdrawals_sol + 1.5 };
      POS.get(pos).y = Math.max(0, POS.get(pos).y - 1.36);
      at(60);
      const row = rowOf(await readRows(), pos);
      assert.equal(t.redeposit_count, 1);
      const r = state.noteHoldCapitalReading(pos, { ...row, pnl_management_ready: true }, config.management);
      assert.equal(r.capitalChanged, true);
      assert.ok(t.amount_sol < 2);
      assert.ok(t.avg_cost_basis_pending);
      assert.equal(rowPctBaseSol({ deposit_sol: 5.77 }, t.amount_sol, t, "enforce"), t.amount_sol);
    } finally { teardown(); }
  });

  test("5a: a re-range on HOLD of a counted position keeps the thin-limit state in enforce (basis unchanged), drops it in shadow", async () => {
    setup();
    try {
      for (const [mode, kept] of [["enforce", true], ["shadow", false]]) {
        const { pos, t } = await counted(mode, { held: true });
        t.hold_thin_limit = { ref: { pnl_pct: -1, bin: -618, at: "x" }, streak: null };
        state.noteHoldRangeReading(pos, { lower_bin: FX.range.lower - 5, upper_bin: FX.range.upper - 5, active_bin: -620, pnl_pct: -3 }, config.management);
        assert.equal(t.rebalance_count, 1);
        assert.equal(t.hold_thin_limit != null, kept, mode);
        mock.timers.setTime(NOW0);
      }
    } finally { teardown(); }
  });

  test("a bot straddle on a counted position: still on the capital, no re-base, later round trips are the straddle's", async () => {
    setup();
    try {
      const { pos, t } = await counted("enforce");
      t.straddle_count = 1;
      at(60);
      const row = rowOf(await readRows(), pos);
      assert.equal(row.pnl_pct, r2((row.pnl_sol_rule / 3) * 100));
      assert.equal(t.pct_basis_last.redeposit, false);
      assert.equal(t.pct_basis_switch, undefined);
      POS.get(pos).meteora = { ...afterMeteora(), dep: FX.meteora_after.deposits_sol + 2.7, wd: FX.meteora_after.withdrawals_sol + 2.7 };
      at(120); await readRows();
      assert.equal(t.redeposit_count, 1);
    } finally { teardown(); }
  });

  test("a round trip read with a changed range is the range sync's (not counted)", async () => {
    setup();
    try {
      config.management.redepositBasisMode = "enforce";
      const pos = newPosition();
      await readRows();
      POS.get(pos).lower -= 5; POS.get(pos).upper -= 5;
      POS.get(pos).meteora = afterMeteora();
      mock.timers.setTime(T_AFTER);
      await readRows();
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
      assert.equal(sh.pnl_sol, en.pnl_sol);
      assert.equal(sh.deposit_sol_true, 5.77);
      assert.equal(en.deposit_sol_true, 3);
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

  test("5b: perf record — absent in mode off with nothing counted, null in shadow / enforce, the summary when counted", () => {
    const saved = config.management.redepositBasisMode;
    try {
      config.management.redepositBasisMode = "off";
      assert.equal("redeposit_basis" in buildPerfRecord({ source: "closed_api", tracked: { amount_sol: 3 }, close: {} }), false);
      config.management.redepositBasisMode = "shadow";
      assert.equal(buildPerfRecord({ source: "closed_api", tracked: { amount_sol: 3 }, close: {} }).redeposit_basis, null);
      for (const mode of ["off", "shadow", "enforce"]) {
        config.management.redepositBasisMode = mode;
        const rec = buildPerfRecord({ source: "closed_api", tracked: { amount_sol: 3, redeposit_count: 1, redeposit_first_at: "a", redeposit_events: [{ at: "a", deposits_after: 5.77, capital_sol: 3, mode: "shadow" }] }, close: {} });
        assert.deepEqual(rec.redeposit_basis, { count: 1, first_at: "a", last_at: "a", deposits_ratio: 1.923, mode: "shadow" }, mode);
      }
    } finally { config.management.redepositBasisMode = saved; }
  });

  test("adoptOrphanPosition reopening a row keeps the counted re-deposits, drops an open half", () => {
    const pos = newPosition();
    const t = state.getTrackedPosition(pos);
    Object.assign(t, { redeposit_count: 2, meteora_flow_seen: { deposits_sol: 5, withdrawals_sol: 0, at: "x", open_half: { base: { deposits_sol: 3, withdrawals_sol: 0 }, at: "x" } }, closed: true });
    assert.equal(state.adoptOrphanPosition({ position: pos, pool: POS.get(pos).pool }), true);
    POS.clear();
    assert.equal(t.redeposit_count, 2);
    assert.equal(t.meteora_flow_seen.open_half, undefined);
  });
});

describe("(4) operator-only key", () => {
  test("loads as shadow when absent; not an update_config key; not hot-reloaded; no code path but config.js writes it", () => {
    assert.equal(config.management.redepositBasisMode, "shadow");
    const exe = fs.readFileSync(new URL("../tools/executor.js", import.meta.url), "utf8");
    assert.ok(!/redepositBasisMode/.test(exe), "tools/executor.js (update_config) never names it");
    const cfgSrc = fs.readFileSync(new URL("../config.js", import.meta.url), "utf8");
    assert.match(cfgSrc, /redepositBasisMode: modeFor\("redepositBasisMode", u\.redepositBasisMode\)/, "config.js: one startup read");
    assert.ok(!/fresh\.redepositBasisMode/.test(cfgSrc));
    const hits = [];
    const walk = (dir) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (["node_modules", ".git", "test", "docs"].includes(e.name)) continue;
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name.endsWith(".js") && /\.redepositBasisMode\s*=(?!=)|\["redepositBasisMode"\]\s*=(?!=)/.test(fs.readFileSync(p, "utf8"))) hits.push(path.relative(WT, p));
      }
    };
    walk(WT);
    assert.deepEqual(hits, [], "no module assigns the key");
  });
});
