// A bigger deploy opens a range whose bottom lies 60 to 70 % under the price (wide-for-big.js): band maths, who
// gets it, what the model is told; real executor, deployPosition and SDK instructions through
// test/wide-range-driver.js, and mode off against the commit before the feature.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as B from "../wide-for-big.js";
import { WIDE_RANGE, positionRentSol, closeTxCount, canRecentreInPlace, straddleUnitsCheck } from "../wide-range.js";
import { runupEntryConfig } from "../runup-entry.js";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const BASE = "c9b4bc3e";
const tmp = [];
after(() => { for (const d of tmp) fs.rmSync(d, { recursive: true, force: true }); });
const tmpDir = (p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); tmp.push(d); return d; };
const drive = (root, userConfig, cases) => {
  const dir = tmpDir("big-data-"), file = path.join(dir, "out.json");
  fs.writeFileSync(path.join(dir, "user-config.json"), JSON.stringify(userConfig));
  execFileSync(process.execPath, [path.join(ROOT, "test/wide-range-driver.js"), root, JSON.stringify(cases), file], { env: { ...process.env, MERIDIAN_DATA_DIR: dir }, stdio: "ignore" });
  return JSON.parse(fs.readFileSync(file, "utf8"));
};
const LIVE = {
  minBinsBelow: 45, maxBinsBelow: 69, defaultBinsBelow: 69, deployAmountSol: 1, maxDeployAmount: 6, gasReserve: 0.2, maxPositions: 3, positionSizePct: 0.5,
  runupEntryMode: "enforce", timeframe: "1h", minTvl: 100_000, maxTvl: 2_000_000, minBinStep: 80, maxBinStep: 125, minTxPerMin: 2, netCostEstimateEnabled: false,
};
const ON = { ...LIVE, wideRangeForBigMode: "enforce" };
const rule = B.wideForBig(B.wideForBigSettings({ wideRangeForBigMode: "enforce" }));
const auto = { defaultRange: true };
const big = (args = {}, o = {}) => ({ wallet: 10, opts: auto, full: true, ...o, args: { amount_y: 4, ...args } });
const width = (c) => c.bin_range && c.bin_range.bins_below;

test("band: inside the two drops for bin steps 80, 100, 125, and never over one transaction", () => {
  assert.deepEqual([80, 100, 125].map((s) => B.wideBand(rule, s)), [{ min: 115, max: 151 }, { min: 93, max: 121 }, { min: 74, max: 96 }]);
  for (const s of [80, 90, 100, 110, 125]) {
    const b = B.wideBand(rule, s);
    assert.ok(B.dropOfBins(b.min, s) >= 59.99 && B.dropOfBins(b.min - 1, s) < 60 && B.dropOfBins(b.max, s) <= 70.01 && B.dropOfBins(b.max + 1, s) > 70, String(s));
  }
  assert.deepEqual(B.wideBand(rule, 20), { min: 249, max: 249 }, "the 250-bin limit");
  assert.equal(WIDE_RANGE.deployMaxTotal, 250);
  assert.deepEqual(B.wideBand({ minDropPct: 65, maxDropPct: 65 }, 100), { min: 106, max: 106 });
  assert.deepEqual(B.wideBand(rule, 100, { pro: true }), { min: 93, max: 115 });
  for (const s of [null, 0, "x", undefined]) assert.equal(B.wideBand(rule, s), null);
  assert.equal(B.wideBand(null, 100), null);
});

test("settings: off unless exactly enforce; an unusable value reads as the default with one warning", () => {
  for (const m of [undefined, null, "", "off", "ENFORCE", "shadow", true, 1]) assert.equal(B.wideForBig(B.wideForBigSettings({ wideRangeForBigMode: m })), null, String(m));
  assert.deepEqual(rule, { minSol: 3, minDropPct: 60, maxDropPct: 70 });
  const said = [], read = (o) => { const s = B.wideForBigSettings(o, (m) => said.push(m)); return [s.wideRangeForBigMinSol, s.wideRangeForBigMinDropPct, s.wideRangeForBigMaxDropPct]; };
  assert.deepEqual(read({ wideRangeForBigMinSol: "2.5", wideRangeForBigMinDropPct: 50, wideRangeForBigMaxDropPct: 50 }), [2.5, 50, 50]);
  assert.equal(said.length, 0);
  for (const [lo, hi] of [[70, 60], [0, 50], [50, 90], ["x", 70], [-5, 70]]) { said.length = 0; const o = { wideRangeForBigMinDropPct: lo, wideRangeForBigMaxDropPct: hi }; assert.deepEqual(read(o), [3, 60, 70]); read(o); assert.equal(said.length, 1); }
  said.length = 0;
  assert.deepEqual(read({ wideRangeForBigMinSol: 0 }), [3, 60, 70]); assert.equal(said.length, 1);
});

test("the keys come from the file, at start and on hot reload; a removed key is off again", () => {
  const dir = tmpDir("big-cfg-"), file = path.join(dir, "user-config.json");
  fs.writeFileSync(file, JSON.stringify({ wideRangeForBigMode: "enforce", wideRangeForBigMinSol: 2 }));
  const code = `import fs from "node:fs"; import { config, reloadScreeningThresholds as r, deployBinsBelowLimit as l } from "./config.js";
    const out = [], see = () => { const s = config.strategy; out.push([s.wideRangeForBigMode, s.wideRangeForBigMinSol, s.wideRangeForBigMinDropPct, s.wideRangeForBigMaxDropPct, l()]); };
    see(); r({ minTvl: 5 }); see(); r({ wideRangeForBigMaxDropPct: 75 }); see();
    fs.writeFileSync(${JSON.stringify(file)}, '{"wideRangeForBigMode":"enforce","wideRangeForBigMinDropPct":50}'); r(); see();
    fs.writeFileSync(${JSON.stringify(file)}, "{}"); r(); see();
    fs.writeFileSync(${JSON.stringify(path.join(dir, "o"))}, JSON.stringify(out)); process.exit(0);`;
  execFileSync(process.execPath, ["--input-type=module", "-e", code], { cwd: ROOT, env: { ...process.env, MERIDIAN_DATA_DIR: dir }, stdio: "ignore" });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "o"), "utf8")), [["enforce", 2, 60, 70, 69], ["enforce", 2, 60, 70, 69], ["enforce", 2, 60, 75, 69], ["enforce", 3, 50, 70, 69], ["off", 3, 60, 70, 69]]);
});

test("mode off = the base commit: deploys, rows, logs, prompts, goals, tool schemas, settings", () => {
  const base = tmpDir("big-base-");
  execFileSync("tar", ["-x", "-C", base], { input: execFileSync("git", ["archive", BASE], { cwd: ROOT, maxBuffer: 1 << 28 }) });
  fs.symlinkSync(fs.realpathSync(path.join(ROOT, "node_modules")), path.join(base, "node_modules"));
  const cases = [
    ...[undefined, 30, 57, 69, 100, 200, 60.5].flatMap((bins_below) => [big({ bins_below }), big({ bins_below }, { opts: undefined })]),
    big({ amount_y: 1, bins_below: 57 }), big({ downside_pct: 65 }), big({ bins_below: 57, conviction: "low" }), big({ bins_below: 57 }, { change: 31 }), big({ bins_below: 57 }, { step: 80 }),
    big({ bins_below: 57 }, { missing: [-7] }), big({ bins_below: 57 }, { fail: "timeout" }), big({ bins_below: 57 }, { fail: "timeout", landed: true }),
  ];
  const later = { wideRangeForBigMinSol: 1, wideRangeForBigMinDropPct: 50 }; // without the mode they do nothing
  for (const [cfg, extra] of [[LIVE, {}], [{ ...LIVE, runupEntryMode: "shadow", targetDownsidePct: 40 }, later], [{ ...LIVE, wideRangeMaxBins: 120, maxBinsBelow: 110 }, { wideRangeForBigMode: "on" }]]) {
    const a = drive(base, cfg, cases), b = drive(ROOT, { ...cfg, ...extra }, cases);
    for (const o of [a, b]) for (const k of ["strategy", "updated"]) for (const f of Object.keys(o[k])) if (f.startsWith("wideRangeForBig")) delete o[k][f];
    assert.ok(a.cases.filter((c) => c.sent.length).length > 12, "the cases reach the send");
    assert.deepEqual(b, a);
  }
});

test("enforce: the final size decides, the width lands in the band, and nothing leaks to smaller deploys", () => {
  const o = drive(ROOT, ON, [
    big({ bins_below: 110 }), big({ bins_below: 57 }), big({ bins_below: 200 }), big({}), big({ bins_below: 60.5 }), big({ bins_below: 20 }), big({ downside_pct: 65 }),
    big({ amount_y: 3, bins_below: 100 }), big({ amount_y: 2.99, bins_below: 57 }), big({ amount_y: 2.99, bins_below: 110 }), big({ amount_y: 2.99, bins_below: 20 }),
    big({ bins_below: 110, conviction: "low" }), big({ bins_below: 110, shape: "bidask" }),
    big({ bins_below: 57 }, { step: 80 }), big({ bins_below: 140 }, { step: 80 }), big({}, { step: 125 }),
  ]);
  const c = o.cases;
  assert.deepEqual(c.slice(0, 7).map(width), [110, 93, 121, 107, 93, 93, 106]);
  assert.deepEqual(c.slice(7, 11).map(width), [100, 57, 69, null]);
  assert.match(c[10].result.reason, /bins_below|total bins is below minimum 45/);
  assert.deepEqual([width(c[11]), c[11].row.amount_sol, c[11].row.wide_for_big], [69, 1, undefined], "minimum size = normal range");
  assert.deepEqual([width(c[12]), c[12].row.strategy], [110, "bid_ask"]);
  assert.deepEqual(c.slice(13).map(width), [115, 140, 85]);
  assert.deepEqual([c[0].row.wide_for_big, c[0].row.range_drop_pct, "wide_bins" in c[0].row, c[0].result.range_drop_pct], [true, 66.53, false, 66.53]);
  assert.deepEqual(c[1].row.wide_bins, { asked: 57, used: 93, why: "set to the nearest end of the band" });
  assert.deepEqual(c[3].row.wide_bins, { asked: null, used: 107, why: "no width named: the middle of the band" });
  for (const x of c.filter((y) => y.row && !y.row.wide_for_big)) assert.ok(!("range_drop_pct" in x.row) && x.bin_range.bins_below <= 69);
  for (const x of c.filter((y) => y.row?.wide_for_big)) {
    assert.equal(x.sent.length, 1, "one transaction");
    assert.equal(x.all.filter((l) => l.includes("[WIDE_FOR_BIG]")).length, 1, "logged once");
    assert.ok(!x.all.some((l) => l.includes("Clamping")));
    assert.ok(Math.abs(x.result.range_coverage.downside_pct - x.row.range_drop_pct) < 0.01);
  }
  assert.ok(c[9].all.some((l) => l.includes("Clamping args.bins_below from 110 to 69")), "the usual cap, said as before");
  // The settings' own bounds are untouched, and update_config knows none of the keys.
  assert.deepEqual([o.strategy.minBinsBelow, o.strategy.maxBinsBelow, o.strategy.wideRangeMaxBins, o.updated.maxBinsBelow], [45, 69, 70, 69]);
  assert.deepEqual(o.reloaded.at(-1).slice(0, 3), [70, o.reloaded.at(-1)[1], 69]);
});

test("a limit that cuts the size afterwards also takes the wide range away", () => {
  const [lane, scout] = drive(ROOT, ON, [
    big({ bins_below: 110 }, { tvl: 50_000, set: { screening: { degenLaneMode: "enforce", degenMinTvlUsd: 15_000, degenMaxPoolSharePct: 2 } } }),
    big({ bins_below: 110 }, { tvl: 12_000, set: { screening: { degenLaneMode: "off", scoutTierEnabled: true, scoutSizeSol: 0.12 } } }),
  ]).cases;
  // no SOL price offline: the lane refuses; the scout is clamped
  assert.match(lane.result.reason ?? "", /SOL price/);
  assert.deepEqual([width(scout), scout.row.amount_sol, scout.row.wide_for_big], [69, 0.12, undefined]);
  const plan = (amountSol) => B.planWide({ rule, request: B.wideRequest({ bins_below: 110 }, auto), amountSol, binStep: 100 });
  assert.equal(plan(2.999), null); assert.equal(plan(3).bins, 110); assert.equal(plan(NaN), null);
});

test("a range the operator named stays; only one already in the band is taken over", () => {
  const named = (args, o) => big(args, { opts: {}, ...o });
  const c = drive(ROOT, ON, [named({ bins_below: 57 }), named({ bins_below: 200 }), named({ bins_below: 110 }), named({ shape: "curve" }), named({}), named({ downside_pct: 40 }), named({ downside_pct: 65 }), named({ bins_below: 20 }), named({ amount_y: 2, bins_below: 110 })]).cases;
  assert.deepEqual(c.map(width), [57, 69, 110, 69, 107, 52, 106, null, 69]);
  assert.deepEqual(c.map((x) => !!x.row?.wide_for_big), [false, false, true, false, true, false, true, false, false]);
  assert.equal(B.wideRequest({ upside_pct: 5 }, auto), null);
  assert.equal(B.wideRequest({ bins_above: 3 }, auto), null);
});

test("run-up: the wide ladder replaces the two-sided entry from the threshold on, and the record says why", () => {
  const [wide, small] = drive(ROOT, ON, [big({ bins_below: 110 }, { change: 31 }), big({ amount_y: 1, bins_below: 57 }, { change: 31 })]).cases;
  assert.deepEqual([width(wide), wide.bin_range.bins_above, wide.sent.length, wide.row.runup_entry.fallback, wide.row.entry_shape], [110, 0, 1, "a deploy of ◎3 or more opens the wide SOL-only range instead", undefined]);
  assert.equal(wide.all.filter((l) => l.includes("[RUNUP_ENTRY]")).length, 1);
  assert.ok(small.row.runup_entry && !/wide/.test(small.row.runup_entry.fallback), "the smaller one still takes the run-up path (its purchase has no quote offline)");
  const [shadow] = drive(ROOT, { ...ON, runupEntryMode: "shadow" }, [big({ bins_below: 110 }, { change: 31 })]).cases;
  assert.match(shadow.row.runup_entry_shadow.fallback, /wide SOL-only range/);
});

test("missing bin arrays: narrowed and deployed, said and recorded; a send that failed but landed keeps the fields", () => {
  // arrays are 70 bins; −420 is in array −6, −490 begins −7, −560 begins −8
  const [clip, none, landed] = drive(ROOT, ON, [big({ bins_below: 110 }, { missing: [-8] }), big({ bins_below: 110 }, { missing: [-7, -8] }), big({ bins_below: 110 }, { fail: "timeout", landed: true })]).cases;
  assert.deepEqual([width(clip), clip.row.range_drop_pct, clip.row.wide_short_of_band, clip.row.wide_bins], [70, 50.17, true, { asked: 110, used: 70, why: "narrowed from 110 to 70: no bin array beyond" }]);
  assert.ok(clip.all.some((l) => /\[WIDE_FOR_BIG\].*bottom only 50.17 % under the price, short of 60 %/.test(l)));
  assert.match(none.result.error, /missing Meteora bin-array/, "not even the normal width has its arrays: refused as before");
  assert.equal(landed.result.recovered_after_error, true);
  // Arrays for 60 bins only (−360 … −420): a normal deploy opens there, so the bigger one does too.
  const [few, tooFew] = drive(ROOT, ON, [big({ bins_below: 110 }, { active: -360, missing: [-7, -8] }), big({ bins_below: 110 }, { active: -380, missing: [-7, -8] })]).cases;
  assert.deepEqual([width(few), few.row.wide_short_of_band, few.row.wide_bins.used], [60, true, 60]);
  assert.match(tooFew.result.error, /missing Meteora bin-array/, "40 bins is under the configured minimum of 45");
  assert.deepEqual([landed.row.wide_for_big, landed.row.range_drop_pct], [true, 66.53]);
});

test("the wallet: at half of the free SOL the bigger account's rent always fits", async () => {
  const most = Math.max(...[80, 100, 125].map((s) => B.wideBand(rule, s).max)) + 1;
  const rent = positionRentSol(most) - positionRentSol(WIDE_RANGE.accountBins);
  assert.ok(rent < 0.024, String(rent));
  for (let sol = 6.2; sol < 40; sol += 0.37) { const size = Math.min(6, (sol - 0.2) * 0.5); if (size >= 3) assert.ok(sol >= size + 0.2 + rent); }
  const [ok, short] = drive(ROOT, ON, [big({ amount_y: 3, bins_below: 121 }, { wallet: 6.2 }), big({ amount_y: 6, bins_below: 121 }, { wallet: 6.21 })]).cases;
  assert.equal(width(ok), 121);
  assert.match(short.result.error, /account rent for 122 bins/, "only an order for the whole wallet can meet it");
});

test("what the model reads: one rule, the band per bin step and size, no sentence against it", () => {
  const o = drive(ROOT, ON, []), off = drive(ROOT, LIVE, []);
  const [small, large] = o.goals;
  const pick = (s, re) => s.split("\n").filter((l) => re.test(l)).map((l) => l.trim());
  assert.equal(small, off.goals[0], "a cycle under the threshold reads what it did");
  const lines = pick(large, /^\s*wide_range:/);
  assert.equal(lines.length, 2);
  assert.match(lines[0], /at ◎4 a deploy here takes bins_below 93-121, a bottom 60-70 % under the price; with conviction="low" \(◎1\) the normal range applies\. The pool is up 31\.0 % in 1h: at ◎4 it still gets this SOL-only range/);
  assert.match(lines[1], /bins_below 115-151/);
  assert.equal(pick(large, /^\s*runup_(entry|range|facts):/).length, 0, "no run-up promise at this size, nor for a degen candidate whose size is unknown");
  assert.equal(pick(small, /^\s*runup_entry:/).length, pick(off.goals[1], /^\s*runup_entry:/).length);
  assert.ok(large.indexOf("WIDE RANGE FROM ◎3") < large.indexOf("Normal range (every deploy under ◎3)") && large.indexOf("Normal range") < large.indexOf("bins_below = round(45"));
  assert.ok(!/wide_range/.test(off.goals[1]));
  const [scr, mgr, gen] = o.prompt;
  assert.match(scr, /WIDE RANGE FROM ◎3[^\n]*\n- NORMAL RANGE \(every deploy under ◎3\):\n- playstyle[^\n]*\n- bins_below = round/);
  assert.match(scr, /Maximum 70 total bins \(bins_below <= 69\) for the normal range: every deploy under ◎3 must fit/);
  assert.deepEqual([mgr, gen], off.prompt.slice(1), "the other roles are unchanged");
  const tool = JSON.parse(o.tools).find((t) => t.function.name === "deploy_position").function;
  const band = "bins_below 115-151 at bin step 80, 93-121 at bin step 100, 74-96 at bin step 125";
  assert.ok(tool.description.includes(band) && tool.parameters.properties.bins_below.description.includes(band));
  assert.match(tool.parameters.properties.bins_below.description, /maximum 69 [^)]*for a deploy under ◎3/);
  assert.equal(tool.parameters.properties.bins_below.maximum, undefined, "no schema limit in the way");
  // A minimum size at or over the threshold: nothing is said about a smaller range for it.
  assert.ok(!/conviction/.test(B.widePromptSentence(rule, { minDeploySol: 3 })));
  const cfg = runupEntryConfig({ runupEntryMode: "enforce" }, {}, { warn: null });
  assert.equal(B.wideCandidateLine({ amountSol: 2.9, binStep: 100, minDeploySol: 1, runup: cfg }, rule), null);
});

test("records and the consequences of the width", async () => {
  const { buildPerfRecord } = await import("../perf-record.js");
  const stamp = B.wideStamp(B.planWide({ rule, request: B.wideRequest({ bins_below: 57 }, auto), amountSol: 4, binStep: 100 }), { dropPct: 60.4, used: 93 });
  const rec = (t) => buildPerfRecord({ source: "closed_api", tracked: { deployed_at: "2027-01-01T00:00:00Z", ...t }, close: {}, extra: {} });
  assert.deepEqual(B.wideRecordFields(rec(stamp)), stamp);
  assert.deepEqual(B.WIDE_ROW_FIELDS.filter((k) => k in rec({})), []);
  // Widest account of the band (step 80): still re-centred in place, two or three SDK close transactions.
  assert.ok(canRecentreInPlace(152));
  assert.deepEqual([94, 122, 152].map(closeTxCount), [2, 2, 3]);
  const dead = { getLatestBlockhash: async () => { throw new Error("down"); } };
  const units = (fromBins, toBins) => straddleUnitsCheck({ web3: {}, connection: dead, pool: {}, resp: {}, fromBins, toBins, timeouts: [5] });
  for (const from of [94, 122, 152]) assert.equal((await units(from, 70)).ok, true, `${from} → 70 by the model`);
  assert.equal((await units(94, 94)).ok, true);
  for (const w of [122, 152]) assert.equal((await units(w, w)).ok, false, "over its own width it cashes out unless the simulation shows less");
});
