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

// 2026-12-26 (close audit v13): an adopted position with an adoption basis is booked from the
// adoption on (pnl = lifetime − pre-adoption pnl), while the wallet's flows cover the account's
// whole life. Both audits now take the pre-adoption pnl off the wallet figure. Synthetic addresses.
const A = await import("../close-audit.js");
const G = await import("../close-audit-group.js");
const L = await import("../lessons.js");
const { closeScoringStamp } = await import("../perf-record.js");
const V = A.CLOSE_AUDIT_VERSION;

// ── the base tree's two modules (the commit this change was built on) ──
const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const BASE = "95114e1";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "close-audit-base-"));
process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
fs.writeFileSync(path.join(dir, "package.json"), '{"type":"module"}');
for (const f of ["close-audit.js", "close-audit-group.js"]) {
  const src = execFileSync("git", ["show", `${BASE}:${f}`], { cwd: ROOT, encoding: "utf8", maxBuffer: 1e8 });
  fs.writeFileSync(path.join(dir, f), src.replace(/from "\.\/([\w-]+\.js)"/g, (m, dep) => (dep === "close-audit.js" ? m : `from "${pathToFileURL(path.join(ROOT, dep)).href}"`)));
}
const oldA = await import(pathToFileURL(path.join(dir, "close-audit.js")).href);
const oldG = await import(pathToFileURL(path.join(dir, "close-audit-group.js")).href);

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

test("the case, individual audit: a false mismatch becomes ok on the managed span", () => {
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

test("a small pre-adoption pnl: the old audit wrote the whole-life figure into the record", () => {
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

test("records that are not rebased: verdicts byte-identical to the base tree", () => {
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

test("the case, group audit: residual −0.674942 beyond the bound → −0.042442, allocated", () => {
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

test("a member settled under the old method is not settled: the group never adds two scopes", () => {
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

test("version bump: re-queued once, the stamp moves on, no stall", () => {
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
