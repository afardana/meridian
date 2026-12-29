// The 1h and 2h Top Performers lists beside the 24h one (top-lists.js, 2026-12-29). With ["24h"] everything
// equals the code before: test/admission-window.test.js runs that way against 3ce3f40, the differential
// below against the commit before.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { withoutBotShare } from "./removed-bot-share.js";
import { fileURLToPath } from "node:url";
Object.assign(process.env, { OPENAI_API_KEY: "x", PERSIST_BACKEND: "json", DRY_RUN: "true" });
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BASE = "9061a39";
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "toplists-"));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));
const { config, reloadScreeningThresholds } = await import("../config.js");
const S = await import("../tools/screening.js");
const L = await import("../top-lists.js");
const { createDiscoveryRateGate } = await import("../discovery-rate-gate.js");
const SOL = "So11111111111111111111111111111111111111112", H = 3_600_000;
const row = (a, o = {}) => ({
  pool_address: a, pool_type: "dlmm", name: `${a}-SOL`, tvl: 200_000, active_tvl: 200_000, volume: 400_000, swap_count: 600, fee_active_tvl_ratio: 1, volatility: 2, base_token_holders: 900, dlmm_params: { bin_step: 100 },
  token_x: { symbol: a, address: `M${a}`, market_cap: 1e6, created_at: Date.now() - 10 * H }, token_y: { symbol: "SOL", address: SOL }, ...o,
});
const young = (h) => ({ token_x: { symbol: "Y", address: "MY", market_cap: 1e6, created_at: h == null ? null : Date.now() - h * H } });
const made = (created_at) => ({ token_x: { symbol: "Z", address: "MZ", market_cap: 1e6, created_at } });
const reply = (data, o = {}) => ({ ok: true, status: 200, statusText: "OK", headers: new Headers(), json: async () => ({ data }), ...o });
const DEFAULTS = { timeframe: "1h", rankSteadyEnvelopeEnabled: false, topPerformersEnabled: true, topPerformersLimit: 10, topPerformersWindows: ["1h", "2h", "24h"], minTokenAgeHours: 2, maxTokenAgeHours: 720, minBinStep: 80, maxBinStep: 125, excludeHighSupplyConcentration: true, minTvl: 100_000, maxTvl: 800_000, minTxPerMin: 5, minVolumeTvlRatio: 0.05 };
/** lists = { "1h": rows | fn }, again = the re-read's rows | fn */
async function broad({ lists = {}, envelope = [], again = null, set = {}, gate = null }) {
  Object.assign(config.screening, DEFAULTS, set);
  const calls = [], lines = [], real = globalThis.fetch, err = console.error;
  const give = (x) => (typeof x === "function" ? x() : reply(x ?? []));
  globalThis.fetch = async (url) => {
    const u = decodeURIComponent(String(url)), tf = /timeframe=(\w+)/.exec(u)[1];
    if (u.includes("pool_address=[")) { calls.push(["again", tf, /\[(.*)\]/.exec(u)[1]]); return again ? give(again) : reply(Object.values(lists).flatMap((l) => (Array.isArray(l) ? l : [])).filter((p, i, a) => u.includes(p.pool_address) && a.findIndex((q) => q.pool_address === p.pool_address) === i)); }
    if (/category=top/.test(u) && (/dlmm_collect_fee_mode/.test(u) || /category=top&timeframe=24h/.test(u))) { calls.push(["list", tf, String(url)]); return give(lists[tf]); }
    return reply(envelope);
  };
  console.error = (...a) => lines.push(a.join(" "));
  S.setDiscoveryRateGate(gate);
  try { const { pools } = await S.discoverPoolsBroad(); return { by: Object.fromEntries(pools.map((p) => [p.pool, p])), calls, lines }; }
  finally { globalThis.fetch = real; console.error = err; S.setDiscoveryRateGate(null); }
}

test("key: default, unknown entries ignored, empty = off, update_config refuses a typo, reload", async () => {
  const p = L.parseTopWindows;
  assert.deepEqual([undefined, null, ["24h"], ["24h", "1h", "1h"], ["5m", "2h", 3], "1h, 24h", [], "", "24", 24, [1, "2H"]].map(p), [["1h", "2h", "24h"], ["1h", "2h", "24h"], ["24h"], ["1h", "24h"], ["2h"], ["1h", "24h"], [], [], ["24h"], ["24h"], ["1h", "2h"]]);
  // nothing valid in a value that is not empty: a mistake, not a switch
  const said = []; L.setTopListsWarn((m) => said.push(m));
  for (const typo of ["x", "x", 7, ["5m", null], true, { a: 1 }]) assert.deepEqual(p(typo), ["1h", "2h", "24h"], JSON.stringify(typo));
  assert.equal(said.length, 5, "one warning per value"); assert.match(said[0], /topPerformersWindows "x" names none of 1h, 2h, 24h — using all of them/);
  L.setTopListsWarn(null);
  assert.deepEqual([L.topWindowsInput("24"), L.topWindowsInput(24), L.topWindowsInput([1, "24h"])], [["24h"], ["24h"], ["1h", "24h"]]);
  assert.deepEqual(L.topWindows({ topPerformersEnabled: false, topPerformersWindows: ["1h"] }), []);
  for (const bad of [["1h", "5m"], "1h,x", 5, null, true, [3]]) assert.equal(L.topWindowsInput(bad), null, JSON.stringify(bad));
  const { executeTool } = await import("../tools/executor.js");
  const set = (v) => executeTool("update_config", { changes: { topPerformersWindows: v } });
  assert.equal((await set("1h,3h")).success, false);
  assert.equal((await set("24h,1h")).success, true); assert.deepEqual(config.screening.topPerformersWindows, ["1h", "24h"]);
  assert.equal((await set([])).success, true); assert.deepEqual(config.screening.topPerformersWindows, []);
  reloadScreeningThresholds({ topPerformersWindows: ["2h", "zz"] }); assert.deepEqual(config.screening.topPerformersWindows, ["2h"]);
  const M = await import("../settings-menu.js"), C = await import("../settings-command.js"), { SETTINGS_HELP } = await import("../settings-help.js");
  config.screening.topPerformersWindows = ["1h", "2h"];
  assert.equal(M.settingValue("topPerformersWindows"), "1h,2h");
  const e = SETTINGS_HELP.topPerformersWindows;
  assert.equal(C.fileSettingValue(e, "topPerformersWindows", '{"topPerformersWindows":["2h","1h"]}'), "1h,2h", "the file's list and the menu's text are the same value");
  assert.equal(C.valueForKind(e, ["2h"]), undefined, "a combination the menu does not offer is withheld");
  const none = await broad({ set: { topPerformersWindows: [] }, lists: { "1h": [row("A")], "24h": [row("B")] } });
  assert.deepEqual([Object.keys(none.by), none.calls], [[], []], "no list, no request");
});

test("requests: the site's own list with every other candidate's limits, one encoded filter value; all at once", async () => {
  let open = 0, most = 0;
  const slow = (rows) => async () => { most = Math.max(most, ++open); await new Promise((r) => setTimeout(r, 15)); open--; return reply(rows); };
  const { calls } = await broad({ lists: { "1h": slow([]), "2h": slow([]), "24h": slow([]) } });
  assert.deepEqual(calls.map((c) => c.slice(0, 2)), [["list", "1h"], ["list", "2h"], ["list", "24h"]]);
  assert.equal(most, 3, "in parallel");
  const [one, , day] = calls.map((c) => c[2]);
  assert.ok(!one.split("filter_by=")[1].includes("&"), "encoded as one value");
  const f = decodeURIComponent(one.split("filter_by=")[1]).split("&&");
  for (const c of ["dlmm_collect_fee_mode=both", "active_tvl>=10000", "tvl>=10000", "base_token_holders>=500", "base_token_market_cap>=100000", "dlmm_bin_step>=80", "dlmm_bin_step<=125", "base_token_has_critical_warnings=false", "base_token_has_high_single_ownership=false", "base_token_has_high_supply_concentration=false"]) assert.ok(f.includes(c), c);
  const bound = (op) => (Date.now() - Number(f.find((c) => c.startsWith(`base_token_created_at${op}`)).split(op)[1])) / H;
  assert.ok(Math.abs(bound("<=") - 2) < 0.01 && Math.abs(bound(">=") - 720) < 0.01);
  assert.equal(day.split("?")[1], "page_size=20&category=top&timeframe=24h&filter_by=pool_type%3Ddlmm%26%26base_token_has_critical_warnings%3Dfalse%26%26quote_token_has_critical_warnings%3Dfalse%26%26base_token_has_high_single_ownership%3Dfalse");
});

test("merge: one row per pool with the lists it came from; figures at the screening window through one re-read", async () => {
  const { by, calls } = await broad({
    lists: { "1h": [row("A", { swap_count: 601 }), row("E")], "2h": [row("A", { swap_count: 1300 }), row("B", { swap_count: 1200 })], "24h": [row("A", { swap_count: 9000 }), row("C", { swap_count: 8000 })] },
    envelope: [row("E", { swap_count: 777 })], again: [row("B", { swap_count: 602 }), row("C", { swap_count: 603 })],
  });
  assert.deepEqual(Object.fromEntries(Object.entries(by).map(([k, p]) => [k, [p.swap_count, p.metrics_window, p.top_lists.join(), p.top_performer]])), {
    E: [777, "1h", "1h", false], A: [601, "1h", "1h,2h,24h", true], B: [602, "1h", "2h", false], C: [603, "1h", "24h", true],
  });
  assert.deepEqual(calls.filter((c) => c[0] === "again"), [["again", "1h", "B,C"]], "one request; a row of the 1h list already is at the window");
  assert.deepEqual(["A", "B", "C", "E"].map((k) => L.topSourceOf(k).only), [false, true, false, false], "only = no other feed, the 24h list included");
  // no second reading: the row keeps its own window's figures and says so
  const f = await broad({ lists: { "1h": [row("A")], "2h": [row("B", { swap_count: 1200 })], "24h": [row("C")] }, again: () => reply(null, { ok: false, status: 500 }) });
  assert.deepEqual([f.by.A.metrics_window, f.by.B.metrics_window, f.by.B.tx_per_min, f.by.C.metrics_window], ["1h", "2h", 20, "24h"]);
});

test("the 24h list's fee/TVL is carried when the row comes from the 1h list, a new-list pool has none", async () => {
  const old = { token_x: { symbol: "O", address: "MO", market_cap: 1e6, created_at: Date.now() - 40 * H } };
  const { by } = await broad({ lists: { "1h": [row("A", { ...old, fee_active_tvl_ratio: 0.5 }), row("N", old), row("Y", { fee_active_tvl_ratio: 0.5 })], "24h": [row("A", { ...old, fee_active_tvl_ratio: 9 }), row("Y", { fee_active_tvl_ratio: 9 })] } });
  assert.deepEqual(["A", "N", "Y"].map((k) => by[k].fee_active_tvl_ratio_24h), [9, null, null], "Y is 10 h old");
});

test("limits of the new lists: token age (unknown too), SOL quote, rug minimum, before the cut to ten", async () => {
  const bad = [row("Y1", young(1.9)), row("Y2", young(null)), row("OLD", young(721)), row("FUT", young(-1)), row("SEC", made(Math.floor(Date.now() / 1000) - 36_000)), row("ZERO", made(0)), row("EMPTY", made("")), row("TEXT", made(String(Date.now() - 10 * H))), row("USDC", { token_y: { symbol: "USDC", address: "EPjF" } }), row("DUST", { tvl: 9_999 }), row("NOTVL", { tvl: null })];
  const good = Array.from({ length: 16 }, (_, i) => row(`G${i}`));
  for (const w of ["1h", "2h"]) {
    const { by } = await broad({ lists: { [w]: [...bad, row("AGE2", young(2.01)), ...good] } });
    assert.deepEqual(Object.keys(by), ["AGE2", ...good.slice(0, 9).map((p) => p.pool_address)], w);
  }
  // the 24h list keeps its own behaviour: the first ten as they come, no age limit
  const { by } = await broad({ lists: { "24h": [...bad, ...good] } });
  assert.deepEqual(Object.keys(by).sort(), [...bad, ...good].slice(0, 10).map((p) => p.pool_address).sort());
  // too young on the 1h list, but the 24h list has it: stays, as the 24h list's
  const both = await broad({ lists: { "1h": [row("Y1", young(1))], "24h": [row("Y1", young(1))] } });
  assert.deepEqual(both.by.Y1.top_lists, ["24h"]);
});

test("no exemption for the new lists: the price-fall rule applies, and no 69-bin hint", async () => {
  const fell = { pool_price_change_pct: -30 };
  const { by } = await broad({ lists: { "1h": [row("NEW", fell)], "24h": [row("DAY", fell)] }, again: [row("DAY", fell)] });
  const r = S.admitByFeeRate(Object.values(by), { screening: config.screening, limit: 5 });
  assert.deepEqual(r.admitted.map((x) => x.address), ["DAY"]); assert.match(r.rejected[0].reason, /window dump/);
});

test("a failed or stalled list is left out, the others are used, within the one bound", async (t) => {
  const down = await broad({ lists: { "1h": () => { throw new Error("reset"); }, "2h": [row("B")], "24h": () => reply(null, { ok: false, status: 503, statusText: "Unavailable" }) } });
  assert.deepEqual(Object.keys(down.by), ["B"]);
  assert.ok(down.lines.some((l) => /list\(s\) not read \(the others are used\): 1h: .*reset; 24h: 503 Unavailable/.test(l)));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let out = null, ticked = 0;
  broad({ lists: { "1h": () => new Promise(() => {}), "2h": () => new Promise(() => {}), "24h": [row("C")] }, again: () => new Promise(() => {}) }).then((r) => { out = r; });
  for (let i = 0; i < 2000 && !out; i++) { await new Promise((r) => setImmediate(r)); if (i > 50) { t.mock.timers.tick(100); ticked += 100; } }
  assert.deepEqual([Object.keys(out.by), out.by.C.metrics_window], [["C"], "24h"]);
  assert.ok(ticked <= 10_500, `lists 5 s, then the re-read 5 s: ${ticked} ms`);
});

test("rate gate: paused → only the 24h list, as before the others existed; a 429 on a new list pauses the readers", async () => {
  const gate = createDiscoveryRateGate();
  const r = await broad({ gate, lists: { "1h": () => reply(null, { ok: false, status: 429, statusText: "Too Many Requests" }), "2h": [row("B")], "24h": [row("C")] } });
  assert.deepEqual([r.by.B.metrics_window, r.by.C.metrics_window, r.calls.filter((c) => c[0] === "again").length], ["2h", "24h", 0]);
  assert.ok(gate.isPaused(Date.now()));
  const lists = { "1h": [row("A")], "24h": [row("C"), row("E")] }, envelope = [row("E")];
  const p = await broad({ gate, lists, envelope });
  assert.deepEqual([Object.keys(p.by).sort(), p.calls.map((c) => c.slice(0, 2))], [["C", "E"], [["list", "24h"]]]);
  assert.ok(p.lines.some((l) => /not read \(the others are used\): 1h, 2h: discovery API paused/.test(l)));
  const only = await broad({ gate, lists, envelope, set: { topPerformersWindows: ["24h"] } });
  const plain = (x) => Object.fromEntries(Object.entries(x.by).map(([k, { top_lists: _l, ...v }]) => [k, v]));
  assert.deepEqual(plain(p), plain(only), "the same rows as with the 24h list alone");
  // the 24h list's own 429 does not pause anybody, as before
  const g2 = createDiscoveryRateGate();
  await broad({ gate: g2, lists: { "24h": () => reply(null, { ok: false, status: 429, statusText: "Too Many Requests" }) } });
  assert.equal(g2.isPaused(Date.now()), false);
});

test("the server refuses the 24h list's safety clauses: skipped and logged, never read without them", async () => {
  const no = () => reply(null, { ok: false, status: 400, statusText: "Bad Request" });
  for (const windows of [["1h", "2h", "24h"], ["24h"]]) {
    const r = await broad({ lists: { "1h": [row("A")], "24h": no }, set: { topPerformersWindows: windows } });
    assert.equal(r.calls.filter((c) => c[1] === "24h").length, 1, "one request, no second one without the clauses");
    assert.deepEqual(Object.keys(r.by), windows.length > 1 ? ["A"] : []);
    assert.ok(r.lines.some((l) => /400 Bad Request/.test(l)));
  }
});

test("candidate block: one neutral line; record: position and perf record, absent without a list", async () => {
  const G = await import("../screener-goal.js"), state = await import("../state.js"), PR = await import("../perf-record.js");
  const { by } = await broad({ lists: { "1h": [row("A")], "2h": [row("A")] } });
  const block = (pool) => G.candidateBlock({ pool, sw: null, n: null, ti: null, mem: null }, { evidence: {} });
  assert.ok(block(by.A).split("\n").includes("  top performers: 1h, 2h"));
  assert.doesNotMatch(block({ ...by.A, top_lists: undefined }), /top performers/);
  const track = (position, o) => { state.trackPosition({ position, pool: position, pool_name: "A-SOL", strategy: "spot", amount_sol: 1, bin_range: { min: 0, max: 60 }, active_bin: 60, initial_value_usd: 100, ...o }); return state.getTrackedPosition(position); };
  const rec = (tracked) => PR.closePositionPerfRecord({ tracked, position_address: "p", poolAddress: "A", poolMeta: { name: "A-SOL" }, closeBaseMint: "MA", pnlSol: 0.01, pnlTrueUsd: 1, feesSolTrue: 0, feesUsdTrue: 0, depSolTrue: 1, depUsdTrue: 100, minutesHeld: 60, minutesOOR: 0, reason: "t", close_gas_sol: 0 });
  const t = track("TL1", { top_source: L.topSourceOf("A") });
  assert.deepEqual([t.top_lists, t.top_lists_only, rec(t).top_lists, rec(t).top_lists_only], [["1h", "2h"], true, ["1h", "2h"], true]);
  const plain = track("TL2", {});
  assert.ok(!("top_lists" in plain) && !("top_lists" in rec(plain)));
  assert.ok(!("top_lists" in track("TL3", { adopted: true, top_source: L.topSourceOf("A") })), "never on an operator position");
  assert.equal(L.topSourceOf("A", Date.now() + 31 * 60_000), null, "a listing older than 30 minutes is not a source");
  const ex = fs.readFileSync(path.join(ROOT, "tools/executor.js"), "utf8"), dl = fs.readFileSync(path.join(ROOT, "tools/dlmm.js"), "utf8");
  assert.match(ex, /if \(topSource\) entryMarketData\.top_source = topSource;/); assert.match(ex, /delete args\.top_source;/);
  assert.equal((dl.match(/^ {2,4}top_source(,| = null,)$/gm) || []).length, 2, "deployPosition takes it and hands it to trackPosition");
});

test("review: only entries no other feed had are counted; keep needs both sums", async () => {
  const { EXPERIMENTS } = await import("../scripts/experiments/definitions.js");
  const { gradeExperiment } = await import("../scripts/experiments/lib.js");
  const def = EXPERIMENTS.find((e) => e.id === "top-lists");
  const rec = (i, net, o = {}) => ({ position: `P${i}`, owner: "bot", recorded_at: "2026-12-30T05:00:00Z", minutes_held: 60, amount_sol: 1, pnl_sol_net: net, pnl_pct: net * 100, top_lists: ["1h"], top_lists_only: true, ...o });
  const get = (rows, day = "2026-12-31") => JSON.stringify(gradeExperiment(def, rows, { cfg: {}, now: Date.parse(`${day}T06:00:00Z`) }));
  assert.match(get([rec(1, 0.1), rec(2, 5, { top_lists_only: false }), rec(3, 5, { owner: "operator", adopted: true })]), /"n":1,"days":1\.\d+,"net_sol":0\.1,.*"also_in_other_feeds":\{"n":1,"net_sol":5\},"review_due":false.*"keep":null/);
  const many = Array.from({ length: 20 }, (_, i) => rec(i, i === 0 ? 1 : -0.02));
  assert.match(get(many), /"review_due":true,"net_positive":true,"net_positive_without_best":false,"keep":false/);
  assert.match(get(many.map((r) => ({ ...r, pnl_sol_net: 0.01 }))), /"keep":true/);
  assert.match(get([rec(1, 0.1), rec(2, 0.1)], "2027-01-21"), /"review_due":true/);
});

test('["24h"] = the commit before but for the safety clauses in its request: universe, requests, log lines, candidate text', () => {
  const base = path.join(TMP, "base"); fs.mkdirSync(base);
  execFileSync("tar", ["-x", "-C", base], { input: execFileSync("git", ["-C", ROOT, "archive", "--format=tar", BASE], { maxBuffer: 1 << 30 }) });
  fs.symlinkSync(fs.realpathSync(path.join(ROOT, "node_modules")), path.join(base, "node_modules"));
  const rows = [row("A"), row("Y", young(1)), row("USDC", { token_y: { symbol: "USDC", address: "E" } }), row("GONE"), row("B")].map((p) => ({ ...p, token_x: { ...p.token_x, created_at: p.token_x.created_at && Math.floor(p.token_x.created_at / H) * H } }));
  const script = `const u=(f)=>import(process.argv[1]+"/"+f);const {config}=await u("config.js");const had="topPerformersWindows" in config.screening;Object.assign(config.screening,${JSON.stringify({ ...DEFAULTS, topPerformersWindows: ["24h"] })});if(!had)delete config.screening.topPerformersWindows;
    const NOW=${Date.now()};Date.now=()=>NOW;const rows=${JSON.stringify(rows)},reqs=[],lines=[];console.error=(...a)=>lines.push(a.join(" ").replace(/^\\[[^\\]]+\\] /,""));
    const S=await u("tools/screening.js"),G=await u("screener-goal.js"),R=await u("prompt.js");const out=[];
    for(const mode of ["ok","fail"]){globalThis.fetch=async(url)=>{const x=decodeURIComponent(String(url));reqs.push(x.replace(/(category=top&timeframe=24h&filter_by=pool_type=dlmm)&&.*/,"$1"));if(x.includes("pool_address=["))return mode==="fail"?{ok:false,status:500,statusText:"x",headers:new Headers()}:{ok:true,status:200,headers:new Headers(),json:async()=>({data:rows.filter((p)=>p.pool_address!=="GONE").map((p)=>({...p,swap_count:130}))})};
      return{ok:true,status:200,headers:new Headers(),json:async()=>({data:/category=top&timeframe=24h/.test(x)?structuredClone(rows):[structuredClone(rows[4])]})}};
      const r=await S.discoverPoolsBroad();out.push(r,r.pools.map((pool)=>G.candidateBlock({pool,sw:null,n:null,ti:null,mem:null},{evidence:{},now:NOW})))}
    process.stdout.write("@@"+JSON.stringify({out,reqs,lines,prompts:["SCREENER","GENERAL"].map((k)=>R.buildSystemPrompt(k,{},[]).replace(/Timestamp: \\S+/,""))}));process.exit(0)`;
  const read = (root) => execFileSync(process.execPath, ["--input-type=module", "-e", script, root], { env: { ...process.env, MERIDIAN_DATA_DIR: TMP }, stdio: ["ignore", "pipe", "ignore"] }).toString().split("@@")[1];
  const [now, before] = [read(ROOT), withoutBotShare(read(base), { absent: [", bot holders %"] })]; // that removal is a later, intended change; tool texts are not in this comparison
  assert.ok(before.length > 5000);
  let i = 0; while (i < now.length && now[i] === before[i]) i++;
  assert.ok(now === before, `differs at ${i}: ${now.slice(i - 80, i + 120)} | ${before.slice(i - 80, i + 120)}`);
});
