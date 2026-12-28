// The crash / rug exit rules were removed (2026-12-06, operator: "please remove rug and crash rules
// for good"): the crash fast path below the range, the in-range rug detector and its latch, the
// pair-adaptive calm-regime rule (both halves), the socket crash twin, the rug rules' grace pause
// and their bin-step scaling. They had been switched off in production an hour earlier.
//
//   (1) no runtime file names a removed key or symbol (source guard; the poller's decision path in
//       index.js is checked by name too, since index.js cannot be driven with fakes);
//   (2) update_config rejects the removed keys as unknown; config.js does not read a leftover key
//       from user-config.json, at startup or on a hot reload;
//   (3) a stored position row still carrying the old rug-latch fields is harmless;
//   (4) WHOLE-TREE differential: the base commit (rules present, switched OFF as in production)
//       and this tree each run the same random poller-tick sequences in their own process
//       (test/rug-crash-removal-driver.js) — identical exits, signal registrations, rows, tracked
//       state and perf records, apart from the removed fields' own bookkeeping.
process.env.OPENAI_API_KEY = "mock-key";
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";
import { indexSource } from "./index-source.js"; // index.js with position-step.js put back inline
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";

// Own data dir: this file writes user-config.json for (2).
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), "rugcrash-data-"));
process.env.MERIDIAN_DATA_DIR = DATA;
const tmpDirs = [DATA];
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

const WT = fileURLToPath(new URL("..", import.meta.url));
const BASE_COMMIT = "4e9193d"; // the parent: rules present (switched off by config in production)

// ── the removed keys and symbols ──────────────────────────────────────────────────────────────
const REMOVED_KEYS = [
  "crashFastPathEnabled", "crashBinsPerMin", "crashMinBinDistance", "crashConfirmTicks", "crashWindowSec", "crashMinSpanSec",
  "crashSocketMode", "crashSocketConfirmSpanSec",
  "crashRegimeMode", "crashRegimeBelowMode", "crashRegimeNoiseGate", "crashRegimeNoisePrior", "crashRegimeK", "crashRegimeVMin",
  "crashRegimeVMax", "crashRegimeDMin", "crashRegimeConfirm", "crashRegimeViolentPersistSec", "crashRegimeMaxVolatility",
  "crashRegimeMinTvl", "crashRegimeMinTokenAgeHours",
  "inRangeRugEnabled", "rugBinsPerMin", "rugMinBinsDropped", "rugMaxPnlPct", "rugWindowSec", "rugMinSpanSec",
  "rugPersistMode", "rugPersistSec", "rugPersistRecoveryBins", "rugBinStepScaling", "profitGraceRugMode",
];
const REMOVED_SYMBOLS = [
  "CRASH_FASTPATH", "RUG_FASTPATH", "crash_shadow", "CRASH_SOCKET_SHADOW", "crash_socket_shadow", "RUG_SHADOW", "RUG_PERSIST",
  "RUG_BINSTEP", "CRASH_REGIME_SHADOW", "GRACE_RUG_PAUSED", "crash_fast_path_enabled",
  "detectPriceCrash", "detectInRangeRug", "evaluateCrashGatesOnTrail", "handleSocketBinEvent", "inRangeRugHit", "inRangeRugCheck",
  "evaluateRugLatch", "rugLatchReason", "rugLatchRecordFields", "advanceRugLatchSummary", "noteRugLatchReading", "clearRugLatch",
  "isRugPausedByGrace", "noteGraceRugPaused", "noteRugBinStepHeld", "graceRugPauseApplies", "advanceGraceRugPaused",
  "binStepScalingEnabled", "rugBinStepScaleFor", "binStepEquivalentNote", "advanceRugBinStepHeld", "rugBinStepHeldLine",
  "createCrashRegimeState", "evaluateCrashRegime", "formatCrashRegimeReason",
  "_crashFired", "_rugTrail", "_binTrail", "_socketBinTrail", "_socketCrashEpisode", "_crashRegime", "_rugLatchBlockedLogged",
  "rug_latch", "grace_rug_paused", "rug_binstep_held",
  "rug-latch.js", "crash-regime.js", "grace-rug-pause.js",
];
const ALL = [...REMOVED_KEYS, ...REMOVED_SYMBOLS];
const hitRe = new RegExp(`(?<![A-Za-z0-9_])(${ALL.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`);

function runtimeFiles() {
  const out = [];
  const skipDir = new Set(["node_modules", ".git", "test", "docs", ".claude", ".agents", "logs", ".experiments"]);
  // scripts/replay: offline counterfactual research on historical closes; scripts/experiments:
  // the experiment registry (its crash-regime-below definition is for the maintainer to close).
  const skipPath = new Set(["scripts/replay", "scripts/experiments"]);
  (function walk(rel) {
    for (const e of fs.readdirSync(path.join(WT, rel), { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) { if (!skipDir.has(e.name) && !skipPath.has(r)) walk(r); continue; }
      if (/\.(m?js|cjs)$/.test(e.name)) out.push(r);
    }
  })("");
  return out;
}

describe("(1) source guard", () => {
  test("no runtime file names a removed key or symbol", () => {
    // ecosystem.config.cjs keeps one history comment about the retired agy monitor (it once
    // enabled crashFastPathEnabled by itself); that line names the key as history, nothing reads it.
    const ALLOWED = { "ecosystem.config.cjs": 1 };
    const files = runtimeFiles();
    assert.ok(files.includes("index.js") && files.includes("state.js") && files.includes("tools/executor.js") && files.includes("prompt.js"));
    const hits = [];
    for (const f of files) {
      const lines = fs.readFileSync(path.join(WT, f), "utf8").split("\n").filter((l) => hitRe.test(l));
      if (lines.length > (ALLOWED[f] ?? 0)) hits.push(`${f}: ${lines.map((l) => l.trim()).join(" | ")}`);
    }
    assert.deepEqual(hits, []);
    for (const f of ["rug-latch.js", "crash-regime.js", "grace-rug-pause.js"]) assert.equal(fs.existsSync(path.join(WT, f)), false, f);
  });

  test("the poller's decision path: the evaluator + close-efficiency gate is the only source of an exit", () => {
    const idx = indexSource();
    // the 5 s PnL poller: from its valuation check to the signal registration
    const b = idx.indexOf("const registration = registerExitSignal(p.position, exit?.action ?? null, effectiveConfirm");
    const a = idx.lastIndexOf("const valuation = assessValuation(p);", b);
    assert.ok(idx.lastIndexOf('source: "poller"', a) > idx.lastIndexOf("async function runManagementCycle", a), "the window is the poller's");
    assert.ok(a > 0 && b > a, "poller window found");
    const win = idx.slice(a, b);
    assert.equal((win.match(/\bexit = /g) || []).length, 1, "exit assigned once");
    assert.match(win, /let exit = await applyExitGates\(p, updatePnlAndCheckExits\(p\.position, p, config\.management\)\);/);
    assert.doesNotMatch(win, /finalizeExit|crash|Crash|rugCheck|\brug\b/);
    // no socket sink is registered any more (tools/socket-monitor.js keeps the hook for its tests)
    assert.doesNotMatch(idx, /setBinEventSink/);
  });

  test("exit maps: the removed actions are gone; the families stay readable for old records", async () => {
    const S = await import("../state.js");
    assert.equal("CRASH_FASTPATH" in S.EXIT_FAMILY_BY_ACTION, false);
    assert.equal("RUG_FASTPATH" in S.EXIT_FAMILY_BY_ACTION, false);
    assert.equal(S.URGENT_EXIT_ACTIONS.has("CRASH_FASTPATH") || S.URGENT_EXIT_ACTIONS.has("RUG_FASTPATH"), false);
    const { exitFamilyFromReason, classifyOutcome } = await import("../lessons.js");
    assert.equal(exitFamilyFromReason("In-range rug (latched 30s): 51 bins/60s from the window high -498"), "rug");
    assert.equal(exitFamilyFromReason("crash-below 30 bins/45s (40.0 b/min ≥ 12, dist 9)"), "crash");
    assert.equal(classifyOutcome({ exit_family: "rug", pnl_pct: -9, close_reason: "in-range rug …" }), "failure");
    const { POST_STOP_FAMILIES } = await import("../post-stop-cooldown.js");
    assert.ok(POST_STOP_FAMILIES.has ? POST_STOP_FAMILIES.has("rug") && POST_STOP_FAMILIES.has("crash") : POST_STOP_FAMILIES.includes("rug") && POST_STOP_FAMILIES.includes("crash"));
  });
});

describe("(2) config", () => {
  test("update_config rejects every removed key as unknown and writes nothing", async () => {
    const { executeTool } = await import("../tools/executor.js");
    const { config } = await import("../config.js");
    for (const k of REMOVED_KEYS) {
      const val = /Mode$/.test(k) ? "enforce" : /Enabled$|Scaling$/.test(k) ? true : 5;
      const r = await executeTool("update_config", { changes: { [k]: val }, reason: "test" });
      assert.equal(r.success, false, k);
      assert.deepEqual(r.unknown, [k], k);
      assert.equal(k in config.management, false, k);
    }
  });

  test("a leftover key in user-config.json is not read, at startup or on a hot reload", async () => {
    const leftover = { crashFastPathEnabled: true, inRangeRugEnabled: true, crashRegimeMode: "enforce", crashRegimeBelowMode: "enforce", rugPersistMode: "enforce", rugBinStepScaling: true, profitGraceRugMode: "all", crashSocketMode: "shadow" };
    const ucPath = path.join(DATA, "user-config.json");
    fs.writeFileSync(ucPath, JSON.stringify({ ...leftover, stopLossPct: -15 }));
    // fresh module instance of config.js reading this file at load
    const fresh = await import(`../config.js?leftover=${Date.now()}`);
    for (const k of Object.keys(leftover)) {
      assert.equal(k in fresh.config.management, false, `startup ${k}`);
      for (const sec of Object.keys(fresh.config)) assert.equal(k in (fresh.config[sec] ?? {}), false, `startup ${sec}.${k}`);
    }
    fresh.reloadScreeningThresholds({ ...leftover });
    for (const k of Object.keys(leftover)) assert.equal(k in fresh.config.management, false, `reload ${k}`);
  });
});

describe("(3) a stored row with the old rug-latch fields", () => {
  test("is never read: a fast in-range drop closes nothing new, the fields stay as stored, the perf record omits them", async () => {
    const S = await import("../state.js");
    const PR = await import("../perf-record.js");
    await S.ensureStateInitialized();
    const P = `RUGLEFT_${Date.now()}`;
    S.trackPosition({ position: P, pool: `POOL_${P}`, pool_name: "LEFT-SOL", strategy: "spot", bin_range: { min: -100, max: -31 }, amount_sol: 1, active_bin: -40, bin_step: 100, initial_value_usd: 60 });
    const tr = S.getTrackedPosition(P);
    const stale = { armed_at: "2026-12-06T02:00:00.000Z", low_bin: -55, fire_pnl_pct: -6, valuations: 1, reason: "in-range rug 12 bins/60s" };
    Object.assign(tr, { rug_latch: stale, rug_latch_last_low: -60, rug_latch_summary: { armed: 1 }, grace_rug_paused: { hits: 1 }, rug_binstep_held: { count: 1 }, pending_exit_action: "RUG_FASTPATH", pending_exit_count: 1 });
    const mgmt = { trailingTakeProfit: true, trailingTriggerPct: 2, trailingDropPct: 1, stopLossPct: -15 };
    let t = Date.parse("2026-12-06T03:00:00Z");
    for (const [bin, pnl] of [[-40, -1], [-55, -6], [-70, -9], [-85, -12]]) {
      t += 15_000;
      const exit = S.updatePnlAndCheckExits(P, { position: P, pnl_pct: pnl, effective_pnl_pct: pnl, pnl_basis: "sol", active_bin: bin, lower_bin: -100, upper_bin: -31, in_range: true, bin_step: 100, pnl_quality: "valid" }, mgmt, { nowMs: t });
      assert.equal(exit, null, `bin ${bin}`);
      const reg = S.registerExitSignal(P, null, 2);
      assert.equal(reg.fire, false);
    }
    const after = S.getTrackedPosition(P);
    assert.deepEqual(after.rug_latch, stale);
    assert.equal(after.rug_latch_last_low, -60);
    S.setPositionHold(P, true, "t");
    assert.deepEqual(S.getTrackedPosition(P).rug_latch, stale, "a hold no longer touches it");
    const rec = PR.buildPerfRecord({ source: "closed_api", tracked: S.getTrackedPosition(P), close: { position: P, pool: `POOL_${P}`, pool_name: "LEFT-SOL", pnl_sol: -0.12 } });
    for (const k of ["rug_latch", "grace_rug_paused", "rug_binstep_held"]) assert.equal(k in rec, false, k);
    S.recordClose(P, "test");
  });
});

// ── (4) whole base tree vs this tree ───────────────────────────────────────────────────────────
const DRIVER = fileURLToPath(new URL("./rug-crash-removal-driver.js", import.meta.url));
const gitAt = (args, opts = {}) => execFileSync("git", ["-C", WT, ...args], { stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1 << 28, ...opts });
function hasGit() { try { execFileSync("git", ["--version"], { stdio: "ignore" }); return true; } catch (e) { return e?.code !== "ENOENT"; } }
function treeAt(commit) {
  assert.doesNotThrow(() => gitAt(["cat-file", "-e", `${commit}^{commit}`]), `commit ${commit} is missing`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `rctree-${commit}-`));
  tmpDirs.push(dir);
  execFileSync("tar", ["-x", "-C", dir], { input: gitAt(["archive", "--format=tar", commit]) });
  fs.symlinkSync(fs.realpathSync(path.join(WT, "node_modules")), path.join(dir, "node_modules"));
  return dir;
}
const SEEDS = Array.from({ length: 120 }, (_, i) => i + 1);
const STEPS = 140;
function runDriver(root, base) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rcdrv-"));
  tmpDirs.push(dir);
  const cfgPath = path.join(dir, "cfg.json");
  const out = path.join(dir, "out.json");
  fs.writeFileSync(cfgPath, JSON.stringify({ root, out, base, seeds: SEEDS, steps: STEPS }));
  execFileSync(process.execPath, [DRIVER, cfgPath], { env: { ...process.env, MERIDIAN_DATA_DIR: path.join(dir, "data") }, stdio: ["ignore", "ignore", "pipe"], maxBuffer: 1 << 28 });
  return JSON.parse(fs.readFileSync(out, "utf8"));
}
// The removed fields' bookkeeping — the only differences allowed:
//   tracked row: the base's setPositionHold / close paths / poller rug block (inRangeRugEnabled=false →
//     clearRugLatch) null `rug_latch` / `rug_latch_last_low`; this tree leaves a stored value alone.
//   perf record: the base writes `rug_latch` (from rug_latch_summary), `grace_rug_paused`,
//     `rug_binstep_held`; this tree does not write them.
const ROW_FIELDS = ["rug_latch", "rug_latch_last_low"];
const RECORD_FIELDS = ["rug_latch", "grace_rug_paused", "rug_binstep_held"];
const strip = (o, ks) => { if (o == null) return o; const c = JSON.parse(JSON.stringify(o)); for (const k of ks) delete c[k]; return c; };

describe("(4) whole base tree (rules OFF) vs this tree", () => {
  test("identical exits, registrations, rows, tracked state and perf records, apart from the removed fields", (t) => {
    if (!hasGit()) { t.skip("no git"); return; }
    const base = runDriver(treeAt(BASE_COMMIT), true);
    const cur = runDriver(WT, false);
    assert.equal(cur.length, base.length);
    const cov = { steps: 0, held: 0, notReady: 0, suspect: 0, below: 0, fastDrop: 0, grace: 0, exits: 0, fires: 0, records: 0, leftoverSeeds: 0, adoptedSeeds: 0, holdEvents: 0, rugFamily: 0 };
    for (let s = 0; s < base.length; s++) {
      const B = base[s], C = cur[s];
      assert.equal(C.steps.length, B.steps.length, `seed ${B.seed} length`);
      if (B.leftover) cov.leftoverSeeds++;
      if (B.adopted) cov.adoptedSeeds++;
      let prevBin = null;
      for (let i = 0; i < B.steps.length; i++) {
        const b = B.steps[i], c = C.steps[i];
        const label = `seed ${B.seed} step ${i}`;
        assert.deepStrictEqual(c.row, b.row, `row ${label}`);
        assert.deepStrictEqual(c.exit, b.exit, `exit ${label}`);
        assert.deepStrictEqual(c.registration, b.registration, `registration ${label}`);
        assert.deepStrictEqual(strip(c.pre, ROW_FIELDS), strip(b.pre, ROW_FIELDS), `pre ${label}`);
        assert.deepStrictEqual(strip(c.post, ROW_FIELDS), strip(b.post, ROW_FIELDS), `post ${label}`);
        // this tree never writes the latch fields: a value is only ever the stored leftover
        if (!B.leftover) for (const f of ROW_FIELDS) assert.equal(c.post?.[f], undefined, `${f} ${label}`);
        assert.deepStrictEqual(strip(c.record, RECORD_FIELDS), strip(b.record, RECORD_FIELDS), `record ${label}`);
        if (c.record) for (const f of RECORD_FIELDS) assert.equal(f in c.record, false, `record ${f} ${label}`);
        // coverage
        cov.steps++;
        if (b.held) cov.held++;
        if (!b.ready) cov.notReady++;
        if (b.suspect) cov.suspect++;
        if (b.row.active_bin < b.row.lower_bin) cov.below++;
        if (prevBin != null && prevBin - b.row.active_bin >= 8) cov.fastDrop++;
        prevBin = b.row.active_bin;
        if (b.post?.profit_grace_until && Date.parse(b.post.profit_grace_until) > b.now) cov.grace++;
        else if (B.adopted && b.post?.adopted_at && b.now - Date.parse(b.post.adopted_at) < 60 * 60_000 && !b.post?.profit_grace_released_at) cov.grace++;
        if (b.exit) cov.exits++;
        if (b.registration?.fire) cov.fires++;
        if (b.record) cov.records++;
        if (b.event === "hold" || b.event === "unhold") cov.holdEvents++;
        if (b.exit && (b.exit.family === "rug" || b.exit.family === "crash")) cov.rugFamily++;
      }
    }
    t.diagnostic(JSON.stringify(cov));
    assert.equal(cov.rugFamily, 0, "no rug / crash exit in either tree (base: switched off)");
    assert.ok(cov.steps >= 6000 && cov.held >= 200 && cov.notReady >= 200 && cov.below >= 800 && cov.fastDrop >= 300 && cov.grace >= 800, JSON.stringify(cov));
    assert.ok(cov.exits >= 60 && cov.records >= 30 && cov.leftoverSeeds >= 25 && cov.adoptedSeeds >= 30 && cov.holdEvents >= 40, JSON.stringify(cov));
  });
});
