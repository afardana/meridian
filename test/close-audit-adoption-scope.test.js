process.env.OPENAI_API_KEY = "mock-key";
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

if (!process.env.MERIDIAN_DATA_DIR) process.env.MERIDIAN_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "adoption-scope-"));

// 2026-12-26 (close audit v13): an adopted position with an adoption basis is booked from the
// adoption on (pnl = lifetime − pre-adoption pnl), while the wallet's flows cover the account's
// whole life. Both audits now take the pre-adoption pnl off the wallet figure. Synthetic addresses.
const A = await import("../close-audit.js");
const G = await import("../close-audit-group.js");
const L = await import("../lessons.js");
const { closeScoringStamp } = await import("../perf-record.js");
const V = A.CLOSE_AUDIT_VERSION;

// ── the base tree's two modules (the commit this change was built on). House convention
// (valuation-slot-gate, redeposit-basis): skip only without git; with git, a missing commit or one
// that is not an ancestor of HEAD FAILS. ──
const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const BASE = "95114e1";
const git = (...args) => execFileSync("git", ["-C", ROOT, ...args], { stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1 << 28 });
function hasGit() { try { execFileSync("git", ["--version"], { stdio: "ignore" }); return true; } catch (e) { return e?.code !== "ENOENT"; } }
let base = null;
async function loadBase() {
  if (base) return base;
  assert.doesNotThrow(() => git("cat-file", "-e", `${BASE}^{commit}`), `reference commit ${BASE} is missing from this repository`);
  assert.doesNotThrow(() => git("merge-base", "--is-ancestor", BASE, "HEAD"), `reference commit ${BASE} is not an ancestor of HEAD`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "close-audit-base-"));
  process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "package.json"), '{"type":"module"}');
  for (const f of ["close-audit.js", "close-audit-group.js"]) {
    const src = git("show", `${BASE}:${f}`).toString();
    fs.writeFileSync(path.join(dir, f), src.replace(/from "\.\/([\w-]+\.js)"/g, (m, dep) => (dep === "close-audit.js" ? m : `from "${pathToFileURL(path.join(ROOT, dep)).href}"`)));
  }
  const load = (f) => import(pathToFileURL(path.join(dir, f)).href);
  return (base = { oldA: await load("close-audit.js"), oldG: await load("close-audit-group.js") });
}
/** A test that compares with the base tree. */
const testBase = (name, fn) => test(name, async (t) => {
  if (!hasGit()) { t.skip(`no git: the base modules (${BASE}) cannot be loaded`); return; }
  await fn(await loadBase());
});

const MINT = "MINT";
const T0 = Date.parse("2026-12-25T00:00:00Z") / 1000;
const iso = (sec) => new Date(sec * 1000).toISOString();
const LIFE = { pnl_sol: -1.4715, basis_pnl_sol: -5.8086 };
const rec = (position, extra = {}) => ({
  position, base_mint: MINT, pool_name: "TOK-SOL", recorded_at: iso(T0 + 1005), minutes_held: 16,
  amount_sol: 1, tx_window: { t0: T0, t1: T0 + 1000 }, chain_audit: { status: "incomplete", version: V }, ...extra,
});
/** deposit 6.0221, taken over at 5.1761 + 0.1914 fees claimed … booked −0.9004 since adoption. */
const caseRec = (extra = {}) => rec("ADOPTED1", {
  adopted: true, amount_sol: 6, pnl_sol: -0.9004, pnl_sol_net: -0.9004,
  pnl_source: "cache_fallback", adoption_pre_pnl_sol: -0.6325, adoption_lifetime: LIFE, ...extra,
});
const flowsOf = (net, extra = {}) => ({ net_sol: net, net_tokens: 0, tx_count: 6, unreadable: 0, last_position_tx_time: T0 + 1000, wallet_history_complete: true, history_complete: true, ...extra });
/** What the cycle does with a verdict: recordCloseAudit's own steps on a plain record. */
const store = (r, verdict) => { L.stampCloseAuditBackfill(r, { ...verdict, version: V }); return r; };
const near = (a, b, eps = 1.5e-6) => assert.ok(Math.abs(a - b) <= eps, `${a} vs ${b}`);

test("which records are rebased", () => {
  assert.equal(A.preAdoptionSolOf(caseRec()), -0.6325);
  assert.equal(A.preAdoptionSolOf(caseRec({ adoption_pre_pnl_sol: 0 })), 0);
  for (const [why, r] of [
    ["bot deploy", rec("BOT")],
    ["adopted, no basis", rec("X", { adopted: true, adoption_pre_pnl_sol: null, adoption_lifetime: null })],
    ["fresh deposit", caseRec({ adoption_lifetime: null, adoption_rebase_skipped: "fresh_deposit_only" })],
    ["cache not lifetime", caseRec({ adoption_lifetime: null, adoption_rebase_skipped: "cache_not_lifetime" })],
    ["skip stamp wins", caseRec({ adoption_rebase_skipped: "fresh_deposit_only" })],
    ["basis but no rebase (no close figures)", caseRec({ adoption_lifetime: null })],
    ["rebased before the stamp existed", caseRec({ adoption_pre_pnl_sol: undefined })],
    ["null record", null],
  ]) assert.equal(A.preAdoptionSolOf(r), null, why);
  // the stamp the record builder writes is what is read here
  const tracked = { amount_sol: 5.1761, adoption_basis: { deposits_sol: 6.0221, withdrawals_sol: 0, fees_sol: 0.2135, pnl_sol: -5.8086, capital_sol: 5.1761 } };
  assert.equal(closeScoringStamp("cache_fallback", tracked).adoption_pre_pnl_sol, -0.6325);
});

testBase("the case, individual audit: a false mismatch becomes ok on the managed span", ({ oldA, oldG }) => {
  const f = flowsOf(-1.575327);
  const before = oldA.evaluateCloseAudit(caseRec(), f);
  assert.deepEqual([before.status, before.net_sol, before.diff_sol, before.tolerance_sol], ["mismatch", -1.575327, 0.674927, 0.09]);
  const r = caseRec();
  const v = A.evaluateCloseAudit(r, f);
  assert.deepEqual([v.status, v.net_sol, v.diff_sol, v.pre_adoption_sol, v.net_sol_whole_life], ["ok", -0.942827, 0.042427, -0.6325, -1.575327]);
  store(r, v);
  assert.deepEqual([r.pnl_sol_net, r.pnl_sol_net_modelled, r.pnl_sol_net_source, r.chain_audit.applied], [-0.942827, -0.9004, "wallet", true]);
  assert.equal(A.walletScopeNote(v.net_sol_whole_life, v.pre_adoption_sol), " since adoption (whole life ◎-1.575327, before adoption ◎-0.6325)");
  assert.equal(A.walletScopeNote(undefined, undefined), "");
});

testBase("a small pre-adoption pnl: the old audit wrote the whole-life figure into the record", ({ oldA, oldG }) => {
  const mk = () => caseRec({ pnl_sol: -0.1, pnl_sol_net: -0.1, adoption_pre_pnl_sol: -0.08 });
  const f = flowsOf(-0.19);                       // −0.08 before adoption, −0.11 since
  const o = mk(); store(o, oldA.evaluateCloseAudit(o, f));
  assert.deepEqual([o.chain_audit.status, o.pnl_sol_net, o.chain_audit.applied], ["ok", -0.19, true]);
  const n = mk(); store(n, A.evaluateCloseAudit(n, f));
  assert.deepEqual([n.chain_audit.status, n.pnl_sol_net, n.chain_audit.applied], ["ok", -0.11, true]);
  // a profit from before adoption goes the other way
  const g = caseRec({ pnl_sol: 0.1, pnl_sol_net: 0.1, adoption_pre_pnl_sol: 0.5 });
  assert.equal(A.evaluateCloseAudit(g, flowsOf(0.59)).net_sol, 0.09);
});

test("a figure stored by an older audit: re-audited, or reverted when the new verdict may not be applied", () => {
  const mk = () => caseRec({ pnl_sol: -0.1, pnl_sol_net: -0.19, pnl_sol_net_modelled: -0.1, pnl_sol_net_source: "wallet", adoption_pre_pnl_sol: -0.08, chain_audit: { status: "ok", version: 12, applied: true, net_sol: -0.19 } });
  assert.equal(A.holdsWholeLifeFigure(mk()), true);
  const ok = store(mk(), A.evaluateCloseAudit(mk(), flowsOf(-0.19)));
  assert.deepEqual([ok.pnl_sol_net, ok.pnl_sol_net_source, A.holdsWholeLifeFigure(ok), ok.chain_audit.backfill.ledger_delta_sol], [-0.11, "wallet", false, 0.08]);
  // idempotent: the same audit again
  const again = structuredClone(ok);
  const verdict = A.evaluateCloseAudit(again, flowsOf(-0.19));
  assert.equal(A.isRepeatVerdict(again.chain_audit, verdict), true);
  store(again, verdict);
  assert.deepEqual([again.pnl_sol_net, again.pnl_sol_net_modelled, again.chain_audit.backfill.ledger_delta_sol], [-0.11, -0.1, 0]);
  // incomplete, or beyond the apply bound: the modelled managed-span figure comes back
  for (const f of [flowsOf(-0.19, { sibling_position_ops: 1 }), flowsOf(-1.5)]) {
    const r = store(mk(), A.evaluateCloseAudit(mk(), f));
    assert.deepEqual([r.pnl_sol_net, r.pnl_sol_net_source, r.chain_audit.applied === true], [-0.1, undefined, false]);
  }
  // a record that is not rebased keeps its older figure, as before
  const bot = rec("BOT", { pnl_sol_net: 0.02, pnl_sol_net_modelled: 0.01, pnl_sol_net_source: "wallet", chain_audit: { status: "ok", version: 12, applied: true } });
  store(bot, A.evaluateCloseAudit(bot, flowsOf(0.02, { sibling_position_ops: 1 })));
  assert.deepEqual([bot.pnl_sol_net, bot.pnl_sol_net_source], [0.02, "wallet"]);
});

testBase("records that are not rebased: verdicts byte-identical to the base tree", ({ oldA, oldG }) => {
  const same = (r, f, tag) => assert.equal(JSON.stringify(A.evaluateCloseAudit(r, f)), JSON.stringify(oldA.evaluateCloseAudit(r, f)), tag);
  const fresh = caseRec({ adoption_lifetime: null, adoption_pre_pnl_sol: -0.0209, adoption_rebase_skipped: "fresh_deposit_only" });
  const noBasis = rec("X", { adopted: true, pnl_sol_net: 0.1, adoption_pre_pnl_sol: null });
  for (const r of [fresh, noBasis, rec("BOT", { pnl_sol_net: 0.1 })]) for (const net of [0.1, -0.9, -1.6, 0]) same(r, flowsOf(net), r.position);
  const read = (f) => JSON.parse(fs.readFileSync(new URL(`./fixtures/${f}`, import.meta.url), "utf8"));
  let n = 0;
  for (const file of ["close-audit-rent-pair.json", "close-audit-route-rent.json"]) {
    const fx = read(file);
    for (const [k, p] of Object.entries(fx.positions)) {
      const f = A.summarizeFlows({ posTxs: p.posTxs, walletTxs: p.walletTxs, wallet: fx.wallet, baseMint: p.record.base_mint });
      for (const r of [p.record, { ...p.record, adopted: true }]) { same(r, f, k); n++; }
    }
  }
  assert.ok(n >= 6);
  const fx = read("close-audit-group.json");
  const strip = (v) => JSON.stringify({ ...v, audit_version: null });
  for (const [k, g] of Object.entries(fx.groups)) {
    const memberTxs = new Map(Object.entries(g.memberTxs));
    const f = G.summarizeGroupFlows({ members: g.records, memberTxs, tokenTxs: g.tokenTxs, wallet: fx.wallet, baseMint: MINT });
    const group = { id: "g", mint: MINT, members: g.records };
    assert.equal(strip(G.evaluateGroupAudit(group, f)), strip(oldG.evaluateGroupAudit(group, f)), k);
  }
});

const groupOf = (records) => G.buildCloseGroups(records)[0];

testBase("the case, group audit: residual −0.674942 beyond the bound → −0.042442, allocated", ({ oldA, oldG }) => {
  const mk = () => [caseRec(), rec("SIBLING1", { amount_sol: 0.000001, pnl_sol: -0.08523, pnl_sol_net: -0.08523 })];
  const before = oldG.evaluateGroupAudit(groupOf(mk()), flowsOf(-1.660572));
  assert.deepEqual([before.status, before.residual_sol, before.ledger_sol, before.bound_sol], ["group_mismatch", -0.674942, -0.98563, 0.3]);
  const members = mk();
  const v = G.evaluateGroupAudit(groupOf(members), flowsOf(-1.660572));
  assert.deepEqual([v.status, v.wallet_sol, v.residual_sol, v.pre_adoption_sol, v.wallet_sol_whole_life], ["group_ok", -1.028072, -0.042442, -0.6325, -1.660572]);
  L.applyGroupVerdict(members, v, { mode: "enforce" });
  near(members[0].pnl_sol_net + members[1].pnl_sol_net, -1.028072);
  near(members[0].pnl_sol_net, -0.942842);
  assert.match(G.groupSummaryText("TOK-SOL", v, 2), /wallet ◎−1\.028072 since adoption \(whole life ◎-1\.660572, before adoption ◎-0\.6325\) vs ledger/);
  // re-allocated from the stored total: the pre-adoption pnl is taken off once, not twice
  const again = G.evaluateGroupAudit(groupOf(members), { stored: members[0].chain_audit.group });
  assert.deepEqual([again.wallet_sol, again.wallet_sol_whole_life, again.residual_sol], [v.wallet_sol, v.wallet_sol_whole_life, v.residual_sol]);
  assert.equal(L.applyGroupVerdict(members, again, { mode: "enforce" }).changed, 0);
});

test("two rebased members and a bot member; a settled managed-span figure is kept", () => {
  const settled = caseRec({ position: "ADOPTED2", amount_sol: 2, pnl_sol: 0.2, pnl_sol_net: 0.21, pnl_sol_net_modelled: 0.2, pnl_sol_net_source: "wallet", adoption_pre_pnl_sol: 0.3,
    chain_audit: { status: "ok", version: V, applied: true, net_sol: 0.21, pre_adoption_sol: 0.3, net_sol_whole_life: 0.51 } });
  const members = [caseRec(), settled, rec("BOT", { amount_sol: 2, pnl_sol: 0.05, pnl_sol_net: 0.05 })];
  // managed truth: −0.94, +0.21, +0.05 ; whole life adds −0.6325 + 0.3
  const v = G.evaluateGroupAudit(groupOf(members), flowsOf(-0.68 - 0.3325));
  assert.deepEqual([v.status, v.wallet_sol, v.pre_adoption_sol, v.settled_individually, v.residual_sol], ["group_ok", -0.68, -0.3325, ["ADOPTED2"], -0.0396]);
  assert.deepEqual(v.shares, { ADOPTED1: -0.0297, BOT: -0.0099 });
  L.applyGroupVerdict(members, v, { mode: "enforce" });
  assert.deepEqual(members.map((r) => [r.pnl_sol_net, r.pnl_sol_net_source]), [[-0.9301, "wallet_group"], [0.21, "wallet"], [0.0401, "wallet_group"]]);
});

testBase("a member settled under the old method is not settled: the group never adds two scopes", ({ oldA, oldG }) => {
  const stale = () => caseRec({ position: "OLD1", amount_sol: 2, pnl_sol: -0.1, pnl_sol_net: -0.19, pnl_sol_net_modelled: -0.1, pnl_sol_net_source: "wallet", adoption_pre_pnl_sol: -0.08, chain_audit: { status: "ok", version: 12, applied: true, net_sol: -0.19 } });
  const bot = () => rec("BOT", { amount_sol: 2, pnl_sol: 0.05, pnl_sol_net: 0.05, pnl_sol_net_modelled: 0.05, pnl_sol_net_source: "wallet", chain_audit: { status: "ok", version: V, applied: true, net_sol: 0.05 } });
  const members = [stale(), bot()];
  assert.equal(oldG.classifyGroup(groupOf(members), { now: (T0 + 7200) * 1000 }).state, "all_settled");
  assert.equal(G.classifyGroup(groupOf(members), { now: (T0 + 90000) * 1000 }).state, "audit");
  const v = G.evaluateGroupAudit(groupOf(members), flowsOf(-0.14));
  assert.deepEqual([v.settled_individually, v.ledger_sol, v.wallet_sol, v.residual_sol], [["BOT"], -0.05, -0.06, -0.01]);
  L.applyGroupVerdict(members, v, { mode: "enforce" });
  assert.deepEqual(members.map((r) => r.pnl_sol_net), [-0.11, 0.05]);
  assert.equal(L.applyGroupVerdict(members, G.evaluateGroupAudit(groupOf(members), { stored: members[0].chain_audit.group }), { mode: "enforce" }).changed, 0);
  // no verdict for the group: enforce puts the managed-span figure back, shadow writes no net
  for (const [mode, net] of [["enforce", -0.1], ["shadow", -0.19]]) {
    const m = [stale(), bot()];
    L.applyGroupVerdict(m, G.evaluateGroupAudit(groupOf(m), flowsOf(-0.14, { sibling_position_ops: 1 })), { mode });
    assert.deepEqual(m.map((r) => r.pnl_sol_net), [net, 0.05], mode);
  }
});

testBase("version bump: re-queued once, the stamp moves on, no stall", ({ oldA, oldG }) => {
  assert.equal(V, 13);
  const members = [caseRec(), rec("SIBLING1", { amount_sol: 1, pnl_sol: -0.08523, pnl_sol_net: -0.08523 })];
  // stored by v12: the mismatch of the case
  const old = oldG.evaluateGroupAudit(groupOf(members), flowsOf(-1.660572));
  L.applyGroupVerdict(members, old, { mode: "enforce" });
  const now = (T0 + 90000) * 1000;
  assert.equal(G.classifyGroup(groupOf(members), { now }).state, "audit", "re-read under v13");
  const res = L.applyGroupVerdict(members, G.evaluateGroupAudit(groupOf(members), flowsOf(-1.660572)), { mode: "enforce" });
  assert.deepEqual([res.applied, res.changed], [2, 2]);
  assert.equal(G.classifyGroup(groupOf(members), { now }).state, "cached", "not read again");
  // a rebased group whose verdict does not change is only re-stamped
  for (const r of members) r.chain_audit.group.audit_version = 12;
  const nets = members.map((r) => r.pnl_sol_net);
  const re = L.applyGroupVerdict(members, G.evaluateGroupAudit(groupOf(members), flowsOf(-1.660572)), { mode: "enforce" });
  assert.deepEqual([re.restamped, re.changed, re.ledger_delta_sol], [2, 2, 0]);
  assert.deepEqual(members.map((r) => r.pnl_sol_net), nets);
  assert.equal(G.classifyGroup(groupOf(members), { now }).state, "cached");
  // the backfill takes an older record with a v12 verdict; the 24 h queue owns the younger ones
  const r = caseRec({ chain_audit: { status: "mismatch", version: 12 } });
  assert.deepEqual(L.selectCloseAuditBackfill([r], { since: iso(T0), version: V, now: (T0 + 3 * 86400) * 1000 }).map((x) => x.position), ["ADOPTED1"]);
});

test("the log line of a group names both scopes", async () => {
  const members = [caseRec(), rec("SIBLING1", { amount_sol: 1, pnl_sol: -0.08523, pnl_sol_net: -0.08523 })];
  L.applyGroupVerdict(members, G.evaluateGroupAudit(groupOf(members), flowsOf(-1.660572)), { mode: "shadow" });
  const lines = [];
  const out = await G.runGroupAuditCycle({
    mode: "enforce", since: iso(T0), now: (T0 + 90000) * 1000, getRecords: () => members, chain: async () => null, log: (l) => lines.push(l), sleepMs: 0,
    store: { recordGroup: (v, o) => L.applyGroupVerdict(members, v, o), notePending: () => 0, noteWindows: () => 0, clearGroup: () => false },
  });
  assert.equal(out.applied, 2);
  assert.match(lines[0], /applied TOK-SOL .*wallet ◎-1\.028072 since adoption \(whole life ◎-1\.660572, before adoption ◎-0\.6325\) vs ledger ◎-0\.985630/);
  const src = fs.readFileSync(path.join(ROOT, "index.js"), "utf8");
  assert.equal((src.match(/wallet ◎\$\{verdict\.net_sol\}\$\{scope\}/g) || []).length, 3);
});

// ── review round, same day ──
/** The review's pair: whole life −0.17 = −0.08 before adoption, −0.09 since; modelled −0.10 + 0.05. */
const stale = (extra = {}) => caseRec({ position: "OLD1", amount_sol: 2, pnl_sol: -0.1, pnl_sol_net: -0.19, pnl_sol_net_modelled: -0.1, pnl_sol_net_source: "wallet", adoption_pre_pnl_sol: -0.08, chain_audit: { status: "ok", version: 12, applied: true, net_sol: -0.19 }, ...extra });
const bot2 = (extra = {}) => rec("BOT", { amount_sol: 2, pnl_sol: 0.05, pnl_sol_net: 0.05, ...extra });
const nets = (m) => m.map((r) => r.pnl_sol_net);
const allocate = (m, flows, mode = "enforce") => { const v = G.evaluateGroupAudit(groupOf(m), flows); return { v, res: L.applyGroupVerdict(m, v, { mode }) }; };

test("a figure put back is no longer 'applied': incomplete then ok gives the same shares as ok at once", () => {
  const direct = [stale(), bot2()];
  allocate(direct, flowsOf(-0.17));
  assert.deepEqual(nets(direct), [-0.12, 0.03]);
  const m = [stale(), bot2()];
  allocate(m, flowsOf(-0.17, { unreadable: 1 }));
  assert.deepEqual([m[0].pnl_sol_net, m[0].chain_audit.applied, G.isIndividuallySettled(m[0])], [-0.1, false, false]);
  const { v } = allocate(m, flowsOf(-0.17));
  assert.deepEqual([v.settled_individually, v.shares], [[], { OLD1: -0.02, BOT: -0.02 }]);
  assert.deepEqual(nets(m), nets(direct));
  // ok → a late member makes it incomplete → ok: the share comes back
  const late = [...m, rec("LATE", { amount_sol: 2, pnl_sol: 0, pnl_sol_net: 0 })];
  allocate(late, flowsOf(-0.17, { unreadable: 1 }));
  assert.deepEqual(nets(late), [-0.1, 0.05, 0]);
  const again = allocate(late, flowsOf(-0.17));
  assert.deepEqual([again.v.settled_individually, again.v.shares.OLD1], [[], -0.013334]);
});

test("clearCloseAuditGroup and the normal 24 h path (recordCloseAudit), on the real store", () => {
  const add = (r) => {
    L.recordPerformance({ position: r.position, pool: "POOL", pool_name: "TOK-SOL", strategy: "spot", bin_range: 69, bin_step: 100, volatility: 2, fee_tvl_ratio: 0.1, organic_score: 80, amount_sol: 2, fees_earned_usd: 0.01, final_value_usd: 1.9, initial_value_usd: 2, minutes_in_range: 10, minutes_held: 16, close_reason: "manual", base_mint: MINT });
    const live = L.getAllPerformance().findLast((x) => x.position === r.position);
    assert.ok(live, "record stored");
    return Object.assign(live, r, { recorded_at: live.recorded_at });
  };
  const get = (p) => L.getAllPerformance().findLast((x) => x.position === p);
  // normal path, verdict that may not be applied: the whole-life figure does not stay
  add(stale({ position: "REC1" }));
  L.recordCloseAudit("REC1", { ...A.evaluateCloseAudit(get("REC1"), flowsOf(-0.19, { sibling_position_ops: 1, last_position_tx_time: Date.now() / 1000 })), attempts: 1, version: V }, { force: true });
  assert.deepEqual([get("REC1").pnl_sol_net, get("REC1").pnl_sol_net_source, get("REC1").chain_audit.status], [-0.1, undefined, "incomplete"]);
  // …and one that is applied
  add(stale({ position: "REC2" }));
  L.recordCloseAudit("REC2", { ...A.evaluateCloseAudit(get("REC2"), flowsOf(-0.19, { last_position_tx_time: Date.now() / 1000 })), attempts: 1, version: V }, { force: true });
  assert.deepEqual([get("REC2").pnl_sol_net, get("REC2").pnl_sol_net_source, get("REC2").chain_audit.applied], [-0.11, "wallet", true]);
  // a group allocation undone by clearCloseAuditGroup
  add(stale({ position: "REC3", pnl_sol_net: -0.12, pnl_sol_net_source: "wallet_group", chain_audit: { status: "ok", version: 12, applied: true, group: { status: "group_ok" } } }));
  assert.equal(L.clearCloseAuditGroup("REC3"), true);
  assert.deepEqual([get("REC3").pnl_sol_net, get("REC3").chain_audit.applied, G.isIndividuallySettled(get("REC3"))], [-0.1, false, false]);
});

const cycle = (members, o = {}) => {
  const lines = [], sent = [];
  const run = () => G.runGroupAuditCycle({
    mode: "enforce", since: iso(T0), now: (T0 + 90000) * 1000, getRecords: () => members, chain: async () => null, log: (l) => lines.push(l), send: (h) => sent.push(h), sleepMs: 0,
    store: { recordGroup: (v, x) => L.applyGroupVerdict(members, v, x), notePending: () => 0, noteWindows: () => 0, clearGroup: () => false }, ...o,
  });
  return { run, lines, sent };
};
// a chain whose one wallet-side change is `net` SOL, for the cycle's own read
class Key { constructor(a) { this.a = a; } toBuffer() { return Buffer.from(String(this.a)); } toBase58() { return this.a; } toString() { return this.a; } static findProgramAddressSync(s) { return [new Key(`ata-${s[1].toString().slice(0, 9)}`)]; } }
const chainOf = (members, net) => {
  const conn = {
    getSignaturesForAddress: async (k, { before } = {}) => (before ? [] : members.some((r) => r.position === k.a) ? [1000, 0].map((t) => ({ signature: `${k.a}-${t}`, slot: T0 + t, blockTime: T0 + t, err: null })) : []),
    getParsedTransaction: async (sig) => {
      const at = Number(sig.split("-").at(-1)), d = sig === `${members[0].position}-1000` ? net : 0;
      return { slot: T0 + at, blockTime: T0 + at, transaction: { message: { accountKeys: ["WALLET", sig.split("-")[0]] } }, meta: { err: null, fee: 0, preBalances: [10e9, 0], postBalances: [10e9 + Math.round(d * 1e9), 0], preTokenBalances: [], postTokenBalances: [], logMessages: [] } };
    },
  };
  return async () => ({ rpc: (fn) => fn(conn), PublicKey: Key, wallet: "WALLET" });
};

test("a mismatch alerts once: the next cycle does not rewrite the same verdict", async () => {
  const members = [stale(), bot2()];
  const c = cycle(members, { chain: chainOf(members, -0.9) });
  assert.equal((await c.run()).read.status, "group_mismatch");
  assert.equal(c.sent.length, 1);
  assert.doesNotMatch(c.sent[0], /Re-read/);
  for (let i = 0; i < 3; i++) await c.run();
  assert.deepEqual([c.sent.length, c.lines.length], [1, 1]);
});

testBase("still a mismatch after the bump: one more alert, and it says it is a re-read", async ({ oldG }) => {
  const members = [caseRec({ adoption_pre_pnl_sol: -0.2 }), rec("SIBLING1", { amount_sol: 1, pnl_sol: -0.08523, pnl_sol_net: -0.08523 })];
  L.applyGroupVerdict(members, oldG.evaluateGroupAudit(groupOf(members), flowsOf(-1.8)), { mode: "enforce" });
  const c = cycle(members, { chain: chainOf(members, -1.8) });
  await c.run(); await c.run();
  assert.equal(c.sent.length, 1);
  assert.match(c.sent[0], /\nRe-read with audit method v13 — this mismatch was already reported \(v12\); its figures changed with the method\.$/);
  // the individual alert uses the same line
  assert.match(A.reReadNote("mismatch", 12, "mismatch", 13), /already reported/);
  for (const a of [["ok", 12, "mismatch", 13], ["mismatch", 13, "mismatch", 13], [undefined, undefined, "mismatch", 13], ["ok", 12, "ok", 13]]) assert.equal(A.reReadNote(...a), "");
  assert.match(fs.readFileSync(path.join(ROOT, "index.js"), "utf8"), /worth a look\."\}\$\{reRead\}`\)/);
});

test("rebased before the fresh-deposit guard: left exactly as v12 had it", () => {
  const sam = (extra = {}) => rec("SAM1", { adopted: true, recorded_at: "2026-10-08T00:00:00Z", pnl_sol: 0.0076, pnl_sol_net: 0.0039, pnl_sol_net_modelled: 0.0076, pnl_sol_net_source: "wallet", adoption_pre_pnl_sol: -0.0032, adoption_lifetime: { pnl_sol: 0.0044, deposit_sol_true: 1, basis_pnl_sol: -1 }, chain_audit: { status: "ok", version: 12, applied: true, net_sol: 0.0039 }, ...extra });
  assert.deepEqual([A.preAdoptionSolOf(sam()), A.holdsWholeLifeFigure(sam()), G.isIndividuallySettled(sam())], [null, false, true]);
  const f = flowsOf(0.0039, { last_position_tx_time: Date.parse("2026-10-08T00:00:00Z") / 1000 });
  const r = store(sam(), A.evaluateCloseAudit(sam(), f));
  assert.deepEqual([r.pnl_sol_net, r.chain_audit.pre_adoption_sol], [0.0039, undefined]);
  // a later re-range hides the equality: the date alone decides
  assert.equal(A.preAdoptionSolOf(sam({ adoption_lifetime: { deposit_sol_true: 2.9, basis_pnl_sol: -1 } })), null);
  // closed after the cut-off: the equality still recognises it; a real pre-adoption history is adjusted
  const late = { recorded_at: "2026-10-11T02:00:00Z" };
  assert.equal(A.preAdoptionSolOf(sam(late)), null);
  assert.equal(A.preAdoptionSolOf(sam({ ...late, adoption_lifetime: { deposit_sol_true: 1, basis_pnl_sol: -0.98 } })), -0.0032);
});

test("a v13 figure survives later incomplete audits", () => {
  const r = store(caseRec({ pnl_sol: -0.1, pnl_sol_net: -0.1, adoption_pre_pnl_sol: -0.08 }), A.evaluateCloseAudit(caseRec({ pnl_sol_net: -0.1, adoption_pre_pnl_sol: -0.08 }), flowsOf(-0.19)));
  assert.equal(r.pnl_sol_net, -0.11);
  for (const version of [14, 15]) {
    L.stampCloseAuditBackfill(r, { ...A.evaluateCloseAudit(r, flowsOf(-0.19, { sibling_position_ops: 1 })), version });
    assert.deepEqual([r.pnl_sol_net, r.pnl_sol_net_source, A.holdsWholeLifeFigure(r)], [-0.11, "wallet", false], `v${version}`);
  }
});

test("shadow after enforce: a CHANGED verdict is stamped too, no figure moves, enforce re-allocates", async () => {
  const members = [rec("P1", { pnl_sol: 0, pnl_sol_net: 0 }), rec("P2", { pnl_sol: 0.05, pnl_sol_net: 0.05 })];
  allocate(members, flowsOf(0.03));
  assert.deepEqual(nets(members), [-0.01, 0.04]);
  for (const r of members) r.chain_audit.group.audit_version = V - 1;
  const c = cycle(members, { mode: "shadow", chain: chainOf(members, 0.01) });
  assert.equal((await c.run()).read.status, "group_ok");
  assert.match(c.lines[0], /would-apply .*2 earlier allocation\(s\) left as they are \(shadow\)/);
  assert.deepEqual([nets(members), members[0].chain_audit.group.applied], [[-0.01, 0.04], false]);
  for (let i = 0; i < 2; i++) assert.equal((await c.run()).read, null, "not read again: newer groups get their turn");
  assert.equal(c.lines.length, 1);
  const e = cycle(members);
  assert.equal((await e.run()).applied, 2);
  assert.deepEqual(nets(members), [-0.02, 0.03]);
});
