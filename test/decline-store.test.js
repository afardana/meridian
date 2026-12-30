// The screener's memory of declines across a restart (operator, 2026-12-30; decline-store.js). A "process" below runs
// the cycle's checks and bookkeeping with the real functions in index.js's order; a restart starts a new one from the file.
import fs from "node:fs";
import path from "node:path";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

if (!process.env.MERIDIAN_DATA_DIR) throw new Error("run through scripts/run-tests.js (MERIDIAN_DATA_DIR is not set)");
const D = await import("../decline-store.js");
const { screeningSkipDecision, previewSkipDecision, pruneVerdictCache, rememberRefusals } = await import("../screening-skip.js");
const { screeningOutcomeBookkeeping } = await import("../screening-poller.js");
const M = await import("../same-token-pool.js");
const V = await import("../screen-verdict-memo.js");

const MIN = 60_000, T0 = Date.parse("2026-12-30T07:36:06Z"), FILE = D.declineFile();
const CFG = { cooldownMin: 30, verdictCacheEnabled: true, verdictTtlMin: 30 };
const cand = (pool, over = {}) => ({ pool: { pool, name: `${pool}-SOL`, mcap: 1e6, holders: 2000, fee_active_tvl_ratio: 0.5, ...over } });
const REFUSED = { status: "refused", reason: "Pool tx/min 1.3 is below minTxPerMin 2." };
const writers = [];
const written = () => Promise.all(writers.map((w) => w.idle()));
beforeEach(async () => { await written(); fs.rmSync(FILE, { force: true }); M._resetDeployRefusalsForTests(); V.resetScreenVerdict(); });

/** One process. `keep`: with the copy on disk, as index.js keepDeclines wires it. */
function boot(now, { keep = true } = {}) {
  const s = { now, declined: { fp: null, at: 0 }, verdicts: new Map(), refusals: new Map(), save: () => {} };
  if (keep) {
    const k = D.readDeclines({ now, cooldownMin: CFG.cooldownMin, verdictTtlMin: CFG.verdictTtlMin });
    if (k.declined.fp) s.declined = k.declined;
    for (const [p, v] of k.verdicts) s.verdicts.set(p, v);
    for (const [p, v] of k.refusals) s.refusals.set(p, v);
    M.restoreDeployRefusals(k.marks); V.restoreScreenVerdict(k.last);
    s.save = D.createDeclineWriter(() => ({ declined: s.declined, verdicts: s.verdicts, refusals: s.refusals, marks: M.deployRefusalEntries(), last: V.lastScreenVerdict() }), { now: () => s.now });
    writers.push(s.save);
  }
  /** → "asked" or the kind of skip. */
  s.cycle = (now, passing, { checks = new Map(), deploys = false, fails = false } = {}) => {
    s.now = now;
    const d = screeningSkipDecision({ passing, lastDeclined: s.declined, verdictCache: s.verdicts, ...CFG, now });
    if (d.kind) return d.kind;
    pruneVerdictCache(s.verdicts, { ttlMs: CFG.verdictTtlMin * MIN, now });
    const pre = previewSkipDecision({ candidateFp: d.declined.fp, passing, checks, memory: s.refusals, last: s.declined, verdictCache: s.verdicts, ...CFG, now });
    if (pre.skip) { rememberRefusals({ passing, checks, memory: s.refusals, declined: false, now }); s.save(); return "preview_refused"; }
    const refusedPools = [...checks].filter(([, c]) => c.status === "refused").map(([p]) => p);
    const o = screeningOutcomeBookkeeping({ deploySucceeded: deploys, deployAttempted: deploys, noToolFallback: fails, refusedPools, candidateFp: pre.fp, verdictCacheEnabled: true, passing, content: "NO DEPLOY", now: () => now });
    if (o.declined !== "keep") s.declined = o.declined;
    rememberRefusals({ passing, checks, memory: s.refusals, declined: o.declined !== "keep" && !deploys, now });
    if (o.clearVerdictCache) s.verdicts.clear();
    for (const [k, v] of o.verdictEntries) s.verdicts.set(k, v);
    if (!fails) V.noteScreenVerdict({ at: now, text: "no volume", deployed: deploys, candidates: passing });
    s.save();
    return "asked";
  };
  return s;
}

test("the case: declined, restarted two minutes later — the same pool waits out its 30 minutes, then is asked again", async () => {
  const a = boot(T0);
  assert.equal(a.cycle(T0, [cand("AINN")]), "asked");
  await a.save.idle();
  const b = boot(T0 + 2 * MIN);
  assert.equal(b.cycle(T0 + 2 * MIN, [cand("AINN")]), "declined_set");
  assert.equal(b.cycle(T0 + 29 * MIN, [cand("AINN")]), "declined_set");
  assert.match(V.skipReportWithVerdict({ base: "Skipped.", now: T0 + 3 * MIN }), /3m ago\) · AINN: no volume/);
  assert.equal(boot(T0 + 29 * MIN).cycle(T0 + 30 * MIN + 1, [cand("AINN")]), "asked", "the wait counts from the decline, not from the start");
  assert.equal(boot(T0 + 31 * MIN).cycle(T0 + 31 * MIN, [cand("AINN")]), "asked");
});

test("a pool from another set, and drift after the restart: market cap, holders, fee flow", async () => {
  const a = boot(T0);
  a.cycle(T0, [cand("A"), cand("B")]);
  await a.save.idle();
  const at = T0 + 5 * MIN, first = (over) => boot(at, {}).cycle(at, [cand("A", over)]);
  assert.equal(first({}), "verdict_cache");
  const kept = fs.readFileSync(FILE);
  for (const over of [{ mcap: 1.3e6 }, { mcap: 0.7e6 }, { holders: 2700 }, { fee_active_tvl_ratio: 0.9 }, { mcap: null }]) {
    await written();
    fs.writeFileSync(FILE, kept);
    assert.equal(first(over), "asked", JSON.stringify(over));
  }
});

test("refusals the model was shown, and pools refused at deploy, are restored with their own times", async () => {
  const a = boot(T0), checks = new Map([["R", REFUSED]]);
  M.noteDeployRefusal({ name: "R", pool: "R", mint: "m", reason: "tx/min" }, T0);
  assert.equal(a.cycle(T0, [cand("R")], { checks }), "asked");
  await a.save.idle();
  M._resetDeployRefusalsForTests();
  const b = boot(T0 + 10 * MIN);
  assert.equal(b.cycle(T0 + 10 * MIN, [cand("R")], { checks }), "preview_refused");
  assert.deepEqual(M.deployRefusalOf("R", T0 + 29 * MIN), { at: T0, reason: "tx/min" });
  assert.equal(M.deployRefusalOf("R", T0 + 30 * MIN), null);
  M._resetDeployRefusalsForTests();
  await b.save.idle();
  assert.deepEqual(D.readDeclines({ now: T0 + 31 * MIN }).marks, [], "nothing older than its life");
  assert.deepEqual(D.readDeclines({ now: T0 + 25 * 60 * MIN }).refusals, []);
});

test("a deploy clears, a model failure stores nothing: the same after a restart", async () => {
  const a = boot(T0);
  a.cycle(T0, [cand("A")]);
  a.cycle(T0 + MIN, [cand("A"), cand("C")], { deploys: true });
  await a.save.idle();
  const k = D.readDeclines({ now: T0 + 2 * MIN });
  assert.deepEqual([k.declined.fp, k.verdicts], [null, []]);
  assert.equal(boot(T0 + 2 * MIN).cycle(T0 + 2 * MIN, [cand("A")], { fails: true }), "asked");
  await written();
  assert.equal(boot(T0 + 3 * MIN).cycle(T0 + 3 * MIN, [cand("A")]), "asked");
});

test("a missing, damaged or future-dated file reads as empty; a bad entry goes alone", async () => {
  const empty = { declined: { fp: null, at: 0 }, verdicts: [], refusals: [], marks: [], last: null };
  assert.deepEqual(D.readDeclines({ now: T0 }), empty);
  const good = { saved_at: T0, declined: { fp: "A", at: T0 }, verdicts: [["A", { at: T0, mcap: 1, holders: 1, fee_tvl: 1, name: "A" }]], refusals: [["A", [["k", T0]]]], marks: [["A", { at: T0, reason: "r" }]], last: { at: T0, reason: "r", names: ["A"], deployed: false, took: null } };
  const read = (v, now = T0 + MIN) => { fs.writeFileSync(FILE, typeof v === "string" ? v : JSON.stringify(v)); return D.readDeclines({ now }); };
  const all = read(good);
  assert.deepEqual([all.declined.fp, all.verdicts.length, all.refusals.length, all.marks.length, all.last.reason], ["A", 1, 1, 1, "r"]);
  for (const bad of ["", "{", "null", "[]", "5", '"x"', JSON.stringify(good).slice(0, 80), { ...good, saved_at: T0 + 5 * MIN }, { ...good, saved_at: null }]) {
    assert.deepEqual(read(bad), empty, JSON.stringify(bad));
  }
  const junk = [null, 5, "x", {}, [], [[]], [["A"]], [["A", null]], [["A", { at: "x" }]], [["A", { at: T0 + 9 * MIN, mcap: 1, holders: 1, fee_tvl: 1, reason: "r" }]], [[5, {}]]];
  for (const j of junk) assert.deepEqual(read({ saved_at: T0, declined: j, verdicts: j, refusals: j, marks: j, last: j }), empty, JSON.stringify(j));
  assert.equal(read({ ...good, verdicts: [["B", { at: T0 }], ...good.verdicts] }).verdicts.length, 1);
  assert.deepEqual(read(good, T0 - 1), empty, "the clock went back");
  fs.rmSync(FILE); fs.mkdirSync(FILE);
  assert.deepEqual(D.readDeclines({ now: T0 }), empty);
  fs.rmdirSync(FILE);
});

test("writing: never waited for, never throws, one at a time, the newest state last, never a torn file", async () => {
  const errors = [];
  let open = 0, most = 0, n = 0;
  const io = { ...fs.promises, open: async (...a) => { most = Math.max(most, ++open); await new Promise((r) => setTimeout(r, 5)); return fs.promises.open(...a); }, rename: async (...a) => { open--; return fs.promises.rename(...a); } };
  const state = () => ({ declined: { fp: `f${n}`, at: T0 }, verdicts: new Map(), refusals: new Map(), marks: [], last: null });
  const save = D.createDeclineWriter(state, { io, now: () => T0 });
  for (n = 1; n <= 20; n++) { assert.equal(save(), undefined); if (n % 5 === 0) await new Promise((r) => setTimeout(r, 3)); }
  n = 99; save();
  await save.idle();
  assert.equal(most, 1);
  assert.equal(D.readDeclines({ now: T0 }).declined.fp, "f99");
  const before = fs.readFileSync(FILE, "utf8");
  for (const broken of [{ io: { ...io, rename: async () => { throw new Error("killed"); } } }, { io: { ...io, open: async () => { throw new Error("full"); } } }]) {
    const s = D.createDeclineWriter(state, { ...broken, onError: (e) => { errors.push(e.message); throw e; } });
    s(); await s.idle(); s(); await s.idle();
  }
  const s = D.createDeclineWriter(() => { throw new Error("state"); }, { onError: (e) => errors.push(e.message) });
  s(); await s.idle();
  assert.deepEqual(errors, ["killed", "killed", "full", "full", "state"]);
  assert.equal(fs.readFileSync(FILE, "utf8"), before);
});

test("random cycles: keeping the copy changes nothing, and with restarts every answer is the one of a process that never stopped", async () => {
  let seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  let restarts = 0;
  const kinds = {};
  for (let round = 0; round < 60; round++) {
    fs.rmSync(FILE, { force: true });
    const plain = boot(T0, { keep: false }), kept = boot(T0);
    let moved = boot(T0);
    // the three share the module-level marks and memo, so their files agree; only `moved` is read back
    kept.save = () => {};
    for (let now = T0, i = 0; i < 40; i++) {
      now += Math.round((0.5 + rnd() * 9) * MIN);
      if (rnd() < 0.3) { await moved.save.idle(); moved = boot(now); restarts++; }
      const passing = ["A", "B", "C"].filter(() => rnd() < 0.6).map((p) => cand(p, { mcap: 1e6 * (rnd() < 0.2 ? 1.5 : 1), fee_active_tvl_ratio: rnd() < 0.1 ? 1 : 0.5 }));
      if (!passing.length) continue;
      const opts = { checks: new Map(passing.map((c) => [c.pool.pool, rnd() < 0.25 ? REFUSED : { status: rnd() < 0.2 ? "unknown" : "ok" }])), deploys: rnd() < 0.08, fails: rnd() < 0.1 };
      const want = plain.cycle(now, passing, opts);
      kinds[want] = (kinds[want] ?? 0) + 1;
      assert.equal(kept.cycle(now, passing, opts), want);
      assert.equal(moved.cycle(now, passing, opts), want, `round ${round}, step ${i}`);
    }
    await moved.save.idle();
  }
  assert.ok(restarts > 300 && Object.keys(kinds).length === 4, JSON.stringify([restarts, kinds]));
});

test("wiring: only the agent process keeps the file; the cycle never waits for it", () => {
  const src = fs.readFileSync(new URL("../index.js", import.meta.url), "utf8");
  assert.match(src, /^if \(isMain\) keepDeclines\(\);$/m);
  assert.equal(src.match(/keepDeclines\(\)/g).length, 2);
  assert.doesNotMatch(src, /await saveDeclines/);
  const cycle = src.slice(src.indexOf("const outcome = screeningOutcomeBookkeeping("));
  assert.ok(cycle.indexOf("_verdictCache.set(") < cycle.indexOf("saveDeclines();") && cycle.indexOf("noteScreenVerdict(") < cycle.indexOf("saveDeclines();"));
  assert.match(fs.readFileSync(new URL("../.gitignore", import.meta.url), "utf8"), /^screening-declines\.json$/m);
  assert.equal(path.dirname(FILE), process.env.MERIDIAN_DATA_DIR);
});
