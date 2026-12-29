// The model may name the bins of a run-up entry (runupEntryRangeMode llm, 2026-12-29). Through the real
// executor and deployPosition with test/runup-entry-driver.js; mode fixed against the commit before it.
import { loadTree, scenario, MINT, SOL, POOL } from "./runup-entry-driver.js"; // sets the env first
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { withoutBotShare } from "./removed-bot-share.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BASE = "1dff4bb";
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "rurange-"));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));
const T = await loadTree(ROOT);
const { config, state, executor } = T;
const R = await import("../runup-entry.js");
const D = await import("../runup-entry-deploy.js");
const X = await import("../tx-settle.js");
const { clampStraddleRange, straddleBaseShare } = await import("../straddle-range.js");
const { sanitizeModelToolArgs } = await import("../tool-args.js");
const { tools } = await import("../tools/definitions.js");
const S = { runupEntryMode: "enforce", runupEntryRangeMode: "llm", runupEntryMinChangePct: 20, runupEntryBinsBelow: 54, runupEntryBinsAbove: 5, runupEntryMaxImpactPct: null };
const cfg = (o = {}) => R.runupEntryConfig({ ...S, ...o }, { harvestStraddleMaxImpactPct: 2 }, { warn: null });
let CUR = null, lines = [];
executor._setRunupDepsForTests({ now: () => (CUR?.slot ?? 0) * 200, sleep: async (ms) => CUR?.advance(ms / 200), flush: async () => {}, notify: () => {} });
async function go(o = {}, args = {}, set = {}, opts = undefined) {
  for (const p of state.getTrackedPositions(true)) state.recordClose(p.position, "test");
  for (const p of state.getTrackedPositions(false)) p.closed_at = "2026-01-01T00:00:00Z";
  Object.assign(config.screening, S, set);
  D._clearUndoneForTests(); X._resetSlotsForTests(); CUR = scenario(o); lines = [];
  const real = console.error; console.error = (...a) => lines.push(a.join(" "));
  try { const r = await T.run(CUR, args, opts); return { ...r, kinds: r.log.map((x) => x[0]) }; } finally { console.error = real; }
}
const said = (re) => lines.some((l) => re.test(l));

test("range: bounds, skew kept, one missing side, unusable answers, mode fixed", () => {
  const at = (below, above, c = cfg()) => { const x = R.resolveRunupRange({ below, above }, c, 100); return [x.below, x.above, x.note?.source, x.note?.clamped ?? x.note?.why]; };
  assert.deepEqual(at(50, 8), [50, 8, "llm", undefined]);
  assert.deepEqual(at(35, 1), [35, 1, "llm", undefined]);
  assert.deepEqual(at(49, 20), [49, 20, "llm", undefined], "70 bins with the active one");
  assert.deepEqual(at(20, 40), [35, 20, "llm", "below raised to 35, above lowered to 20"]);
  assert.deepEqual(at(64, 20), [53, 16, "llm", "narrowed to 70 bins"]);
  assert.deepEqual(at(200, 0), [64, 1, "llm", "below lowered to 64, above raised to 1"]);
  for (const [b, a] of [[65, 1], [66, 3], [68, 1]]) assert.deepEqual(at(b, a), [64, a, "llm", "below lowered to 64"], "no more than the 64 the text names");
  assert.deepEqual(at(undefined, 9), [54, 9, "llm", undefined], "the side left out is the settings'");
  assert.deepEqual(at(40, undefined), [40, 5, "llm", undefined]);
  assert.deepEqual(at(undefined, undefined), [54, 5, "settings", undefined]);
  for (const bad of ["8", 7.5, true, NaN, -3, 1e9, {}]) assert.deepEqual(at(50, bad).slice(0, 3), [54, 5, "settings"], String(bad));
  assert.deepEqual(R.resolveRunupRange({ below: 40, above: 12 }, cfg({ runupEntryRangeMode: "fixed" }), 100), { below: 54, above: 5 });
  assert.deepEqual(["llm", undefined, null, "fixed", "LLM", "x", 1].map((m) => cfg({ runupEntryRangeMode: m }).rangeMode), ["llm", "llm", "llm", "fixed", "fixed", "fixed", "fixed"]);
  let seed = 5; const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return Math.floor((seed / 2 ** 31) * n); };
  for (let i = 0; i < 5000; i++) {
    const [b, a, bs] = [rnd(120), rnd(60), [80, 100, 125][rnd(3)]], x = R.resolveRunupRange({ below: b, above: a }, cfg(), bs);
    assert.ok(x.below >= 35 && x.below <= 64 && x.above >= 1 && x.above <= 20 && x.below + x.above + 1 <= 70, `${b}/${a} → ${x.below}/${x.above}`);
    if (b >= 35 && b <= 64 && a >= 1 && a <= 20 && a + b < 70) assert.deepEqual([x.below, x.above], [b, a]);
  }
});

test("the straddle's clamp answers as before without the new limits", async () => {
  const dir = path.join(TMP, "clamp"); fs.mkdirSync(dir);
  for (const f of ["straddle-range.js", "wide-range.js"]) fs.writeFileSync(path.join(dir, f), execFileSync("git", ["-C", ROOT, "show", `${BASE}:${f}`]));
  fs.writeFileSync(path.join(dir, "package.json"), '{"type":"module"}');
  const old = await import(path.join(dir, "straddle-range.js"));
  const vals = [0, 1, 5, 7, 14, 34, 50, 63, 90, 200, 1500, 5.5, "7", null];
  for (const below of vals) for (const above of vals) for (const binStep of [20, 80, 100, 125, null]) for (const proceedsSol of [null, 0.1, 0.4, 3]) {
    const a = { below, above, binStep, proceedsSol };
    assert.deepEqual(clampStraddleRange(a), old.clampStraddleRange(a), JSON.stringify(a));
  }
});

test("deploy: the model's range is opened, bought for and recorded", async () => {
  const r = await go({}, { runup_bins_below: 45, runup_bins_above: 12 });
  assert.equal(r.res.success, true, r.res.error);
  const share = straddleBaseShare(45, 12, 100), buy = Math.floor(share * 1e6) / 1e6;
  assert.deepEqual(r.log.slice(0, 2), [["quote", buy, true], ["buy", buy, 300]]);
  assert.deepEqual([r.builds.length, r.builds[0].min, r.builds[0].max], [1, -465, -408]);
  const e = r.row.runup_entry;
  assert.deepEqual([e.bins_below, e.bins_above, e.range_source, e.range_asked, "range_clamped" in e, "range_reduced_from" in e], [45, 12, "llm", { below: 45, above: 12 }, false, false]);
  assert.equal(Number(r.builds[0].y) + Math.round(buy * 1e9), 1e9);
  assert.match(R.runupEntryText(e), /45 bins below \/ 12 above \(chosen by the model\)/);
  assert.ok(said(/−45\/\+12 bins chosen by the model/));
  const PR = await import("../perf-record.js");
  const rec = PR.closePositionPerfRecord({ tracked: state.getTrackedPosition(r.res.position), position_address: "p", poolAddress: POOL, poolMeta: { name: "X-SOL" }, closeBaseMint: MINT, pnlSol: 0.01, pnlTrueUsd: 1, feesSolTrue: 0, feesUsdTrue: 0, depSolTrue: 1, depUsdTrue: 100, minutesHeld: 60, minutesOOR: 0, reason: "t", close_gas_sol: 0 });
  assert.deepEqual([rec.runup_entry.range_source, rec.runup_entry.bins_above], ["llm", 12]);
  const c = await go({}, { runup_bins_below: 64, runup_bins_above: 30 });
  assert.deepEqual([c.row.runup_entry.bins_below, c.row.runup_entry.bins_above, c.row.runup_entry.range_clamped], [53, 16, "above lowered to 20, narrowed to 70 bins"]);
});

test("deploy: absent or unusable → 54 / 5 from the settings; mode fixed ignores the model", async () => {
  for (const [args, set, source] of [[{}, {}, "settings"], [{ runup_bins_above: "twelve" }, {}, "settings"], [{ runup_bins_below: 45, runup_bins_above: 12 }, { runupEntryRangeMode: "fixed" }, undefined]]) {
    const r = await go({}, args, set);
    assert.deepEqual([r.builds[0].min, r.builds[0].max, r.row.runup_entry.range_source], [-474, -415, source]);
  }
});

test("not a run-up entry: the fields are ignored, bins_above stays 0, and the call is the plain ladder", async () => {
  for (const [o, args, set] of [[{ change: 5 }, {}, {}], [{}, { shape: "curve" }, {}], [{}, {}, { runupEntryMode: "off" }]]) {
    const plain = await go(o, args, set);
    const r = await go(o, { ...args, runup_bins_below: 40, runup_bins_above: 15 }, set);
    assert.equal(r.res.success, true, r.res.error);
    assert.deepEqual(r.builds[0], { ...plain.builds[0] });
    assert.deepEqual([r.builds[0].x, r.builds[0].max, r.row.runup_entry], ["0", -420, undefined]);
    assert.ok(said(/runup_bins ignored/));
  }
  const refused = await go({}, { bins_above: 5, runup_bins_above: 5 });
  assert.ok(refused.res.blocked || refused.res.success === false, "bins_above itself is still refused");
});

// impact = 0.5 % + 20 % per SOL bought
const priced = (a, k = 20, f = 0.5) => ({ out_amount: Math.floor((a.amount / CUR.price()) * (1 - (f + k * a.amount) / 100) * 1e6) });
test("over the impact cap: once more with the most bins above that should fit, then the SOL-only ladder", async () => {
  const r = await go({ quote: (a) => priced(a, 12, 0) }, { runup_bins_below: 45, runup_bins_above: 20 }); // ◎0.28 → 3.4 %
  assert.equal(r.res.success, true, r.res.error);
  assert.deepEqual(r.kinds.slice(0, 3), ["quote", "quote", "buy"]);
  const e = r.row.runup_entry;
  assert.deepEqual([e.range_reduced_from, e.range_source, e.bins_below], [20, "llm", 45]);
  assert.ok(e.bins_above < 20 && e.bins_above >= 1 && r.builds[0].max === -420 + e.bins_above);
  const cost = (a) => 12 * straddleBaseShare(45, a, 100);
  assert.ok(cost(e.bins_above) <= 2 && cost(e.bins_above + 1) > 2, "the largest that fits");
  assert.ok(said(/buy impact 3\.\d+% vs cap 2% with 20 bins above — trying \d+/));
  // the second quote is over the cap too: one extra quote at most, then the ladder
  const l = await go({ quote: (a) => priced(a, 5, 1.9) }, { runup_bins_below: 45, runup_bins_above: 20 });
  assert.deepEqual(l.kinds, ["quote", "quote", "send"]);
  assert.deepEqual([l.builds[0].x, l.row.entry_shape], ["0", undefined]); assert.match(l.row.runup_entry.fallback, /buy impact 2\.\d+% vs cap 2%/);
  // no smaller purchase reaches ◎0.05, or the range was the settings': no second quote
  for (const args of [{ runup_bins_below: 54, runup_bins_above: 4 }, {}]) {
    const n = await go({ impact: 3.5 }, args);
    assert.deepEqual(n.kinds, ["quote", "send"], JSON.stringify(args)); assert.match(n.row.runup_entry.fallback, /3\.50% vs cap 2%/);
  }
  // no quote at all is not a reason to try fewer
  assert.deepEqual((await go({ quote: () => { throw new Error("429"); } }, { runup_bins_above: 20 })).kinds, ["quote", "send"]);
});

test("under the ◎0.05 minimum nothing is bought: 1 bin above at ◎1 stays the SOL-only ladder", async () => {
  const r = await go({}, { runup_bins_below: 54, runup_bins_above: 1 });
  assert.deepEqual(r.kinds, ["send"]); assert.match(r.row.runup_entry.fallback, /under the ◎0\.05 minimum/);
  assert.equal(r.row.runup_entry.range_source, "llm");
});

test("one-minute rule and all failure handling are the same for a chosen range", async () => {
  const f = await go({ sendError: new Error("Simulation failed: x") }, { runup_bins_below: 45, runup_bins_above: 12 });
  assert.equal(f.res.success, false); assert.equal(f.s.sold, f.s.bought, "what it bought is sold back");
  await go();
  for (const p of state.getTrackedPositions(true)) { state.recordClose(p.position, "test"); state.getTrackedPosition(p.position).closed_at = new Date().toISOString(); }
  Object.assign(config.screening, S); D._clearUndoneForTests(); CUR = scenario({});
  const m = await T.run(CUR, { runup_bins_above: 12 });
  assert.match(m.row.runup_entry.fallback, /closed less than a minute ago/);
});

test("the tool offers the two fields only while the model may choose; otherwise they are dropped", () => {
  const props = () => Object.keys(tools.find((t) => t.function.name === "deploy_position").function.parameters.properties);
  const call = { pool_address: POOL, runup_bins_below: 45, runup_bins_above: 12 };
  Object.assign(config.screening, S);
  assert.ok(props().includes("runup_bins_above")); assert.deepEqual(sanitizeModelToolArgs("deploy_position", call), { args: call, dropped: [] });
  for (const o of [{ runupEntryRangeMode: "fixed" }, { runupEntryMode: "shadow" }, { runupEntryMode: "off" }]) {
    Object.assign(config.screening, S, o);
    assert.ok(!props().some((k) => k.startsWith("runup"))); assert.deepEqual(sanitizeModelToolArgs("deploy_position", call).dropped, ["runup_bins_below", "runup_bins_above"]);
  }
  assert.ok(JSON.stringify(tools).length > 1000, "still plain JSON");
});

test("what the model reads: neutral facts, the finding as it was, no push", async () => {
  const pool = { pool: POOL, price_change_pct: 41.2, bin_step: 100, price: 9, max_price: 10, volume_change_pct: -30.4, volatility: 3.14, fee_pct: 3 };
  const facts = (o = {}, c = cfg()) => R.runupRangeFacts({ pool: { ...pool, ...o.pool }, timeframe: "1h", amountSol: 1, change24hPct: 120.4, stats: { offHighPct: -22.3 }, ...o.ctx }, c);
  assert.equal(facts(), [
    "  runup_range: runup_bins_below 35-64, runup_bins_above 1-20, at most 70 bins with the active one; one bin = 1 % of price. Bought as the token: 1 above ≈ 2 %, 3 above ≈ 5 %, 5 above ≈ 8 %, 10 above ≈ 15 %, 20 above ≈ 27 %. The purchase pays the swap fee plus its price impact and is refused over 2 % in all. At ◎1 fewer than 3 above stays a SOL-only ladder (purchase under ◎0.05).",
    "  runup_facts: price +41 % in 1h, +120 % in 24h, 10 % under the 1h high, 22 % under the 24h high, volume -30 % against the 1h before, volatility 3.1, pool fee 3 %",
  ].join("\n"));
  assert.equal(facts({ pool: { price: null, volume_change_pct: null, volatility: null, fee_pct: null }, ctx: { change24hPct: null, stats: null } }).split("\n")[1], "  runup_facts: price +41 % in 1h", "missing figures are left out");
  assert.match(facts({ ctx: { amountSol: 0.1 } }), /no choice reaches the ◎0\.05 minimum/);
  assert.equal(facts({ pool: { price_change_pct: 19 } }), null); assert.equal(facts({}, cfg({ runupEntryRangeMode: "fixed" })), null); assert.equal(facts({}, cfg({ runupEntryMode: "shadow" })), null);
  const s = R.runupPromptSentence(cfg());
  assert.match(s, /no range did better than the SOL-only ladder, and more bins above did worse on average/);
  assert.match(s, /lose if it falls/); assert.match(s, /left out, it is 54 below \/ 5 above/);
  // through the real block builder: the lines sit under the candidate, and only a run-up candidate has them
  const { candidateBlock } = await import("../screener-goal.js");
  Object.assign(config.screening, S);
  const block = (change) => candidateBlock({ pool: { ...pool, name: "X-SOL", price_change_pct: change, metrics_window: "1h", tvl: 2e5, active_tvl: 2e5 }, sw: null, n: null, ti: null, mem: null }, { deploySol: 1, evidence: {} });
  assert.match(block(41), /runup_entry: pool \+41\.0 % in 1h — a deploy here opens on both sides of the price; without a range from you: 54 bins below \/ 5 above \(≈ 8 % bought as the token\)\n  runup_range: .*\n  runup_facts: /);
  assert.doesNotMatch(block(5), /runup_/);
});

function drive(root, rangeMode) {
  const dir = fs.mkdtempSync(path.join(TMP, "d-")), out = path.join(dir, "out.json"), c = path.join(dir, "cfg.json");
  fs.writeFileSync(c, JSON.stringify({ root, out, modes: ["enforce"], rangeMode }));
  execFileSync(process.execPath, [path.join(ROOT, "test/runup-entry-driver.js"), c], { env: { ...process.env, MERIDIAN_DATA_DIR: dir }, stdio: ["ignore", "ignore", "pipe"] });
  const keys = new Map();
  return JSON.parse(fs.readFileSync(out, "utf8").replace(/\d{4}-\d\d-\d\dT[\d:.]+(?:Z|[+-]\d\d:\d\d)?/g, "T").replace(/\(\d+ms\)/g, "(Nms)")
    .replace(/\b[1-9A-HJ-NP-Za-km-z]{43,44}\b/g, (k) => ([MINT, SOL, POOL].includes(k) ? k : (keys.has(k) || keys.set(k, `KEY${keys.size}`), keys.get(k))))
    .replace(/"id":"[^"]*"|\brecord [\w-]+/g, "ID"));
}
test("fixed = the commit before: deploys, rows, logs, and everything the screener reads", async () => {
  const base = path.join(TMP, "base"); fs.mkdirSync(base);
  execFileSync("tar", ["-x", "-C", base], { input: execFileSync("git", ["-C", ROOT, "archive", "--format=tar", BASE], { maxBuffer: 1 << 30 }) });
  fs.symlinkSync(fs.realpathSync(path.join(ROOT, "node_modules")), path.join(base, "node_modules"));
  const now = drive(ROOT, "fixed"), before = drive(base, "fixed");
  assert.ok(before.enforce.some((c) => c.runs.some((r) => r.row?.entry_shape === "runup_two_sided")));
  assert.deepEqual(now, before);
  const script = `process.env.OPENAI_API_KEY="x";process.env.PERSIST_BACKEND="json";const u=(f)=>import(process.argv[1]+"/"+f);const {config}=await u("config.js");
    const known="runupEntryRangeMode" in config.screening;Object.assign(config.screening,${JSON.stringify({ ...S, runupEntryRangeMode: "fixed", timeframe: "1h" })});if(!known)delete config.screening.runupEntryRangeMode;
    const P=await u("prompt.js"),G=await u("screener-goal.js"),{tools}=await u("tools/definitions.js"),A=await u("tool-args.js"),R=await u("role-tools.js");
    const pool={pool:"${POOL}",name:"X-SOL",price_change_pct:41,metrics_window:"1h",bin_step:100,fee_pct:2,tvl:2e5,active_tvl:2e5,volatility:2,price:9,max_price:10};
    const block=G.candidateBlock({pool,sw:null,n:null,ti:null,mem:null},{deployUsd:100,deploySol:1,evidence:{},now:0});
    process.stdout.write("@@"+JSON.stringify({prompts:["SCREENER","MANAGER","GENERAL"].map((r)=>P.buildSystemPrompt(r,{},[]).replace(/Timestamp: \\S+/,"")),block,screener:R.getToolsForRole("SCREENER"),deploy:tools.find((t)=>t.function.name==="deploy_position"),args:A.sanitizeModelToolArgs("deploy_position",{pool_address:"p",runup_bins_above:3,tier:"probe",x:1})}));process.exit(0)`;
  const read = (root) => execFileSync(process.execPath, ["--input-type=module", "-e", script, root], { env: { ...process.env, MERIDIAN_DATA_DIR: TMP }, stdio: ["ignore", "pipe", "ignore"] }).toString().split("@@")[1];
  const [mine, theirs] = [read(ROOT), withoutBotShare(read(base))]; // that removal is a later, intended change
  let i = 0; while (i < mine.length && mine[i] === theirs[i]) i++;
  assert.ok(mine === theirs, `differs at ${i}: ${mine.slice(i - 60, i + 120)} | ${theirs.slice(i - 60, i + 120)}`);
});

test("settings: update_config takes fixed and llm only, reload falls back as at start", async () => {
  Object.assign(config.screening, S);
  const set = (v) => executor.executeTool("update_config", { changes: { runupEntryRangeMode: v } });
  assert.equal((await set("auto")).success, false); assert.equal((await set("fixed")).success, true); assert.equal(config.screening.runupEntryRangeMode, "fixed");
  const { reloadScreeningThresholds } = await import("../config.js");
  reloadScreeningThresholds({ runupEntryRangeMode: "junk" }); assert.equal(config.screening.runupEntryRangeMode, "fixed");
  reloadScreeningThresholds({ runupEntryRangeMode: "llm" }); assert.equal(config.screening.runupEntryRangeMode, "llm");
});

test("review split: who named the range and how many bins above", async () => {
  const { EXPERIMENTS } = await import("../scripts/experiments/definitions.js");
  const { gradeExperiment } = await import("../scripts/experiments/lib.js");
  const rec = (net, runup_entry) => ({ position: `P${net}`, owner: "bot", recorded_at: "2026-12-30T05:00:00Z", minutes_held: 60, amount_sol: 1, pnl_sol_net: net, pnl_pct: net * 100, entry_tvl: 2e5, entry_shape: "runup_two_sided", entry_cost_sol: 0.001, runup_entry });
  const g = gradeExperiment(EXPERIMENTS.find((e) => e.id === "runup-entry"), [rec(0.1, { bins_above: 12, range_source: "llm" }), rec(-0.2, { bins_above: 3, range_source: "llm" }), rec(0.05, { bins_above: 5, range_source: "settings" }), rec(0.01, { bins_above: 5 })], { cfg: { runupEntryMode: "enforce" }, now: Date.parse("2026-12-31T00:00:00Z") });
  const found = JSON.stringify(g);
  assert.match(found, /"by_range":\{"llm":\{"n":2,"net_sol":-0\.1,"disasters":1,"entry_cost_sol":0\.002\},"settings":\{"n":1,[^}]*\},"fixed":\{"n":1/);
  assert.match(found, /"by_bins_above":\{"10-20":\{"n":1,[^}]*\},"1-4":\{"n":1,[^}]*\},"5-9":\{"n":2/);
});
