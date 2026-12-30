// Top-Performer rows are read again at the screening timeframe (2026-12-29). The whole candidate fetch over random
// universes (young pools, pools in several feeds) against 3ce3f40, the code before it: without the second reading
// everything equals it; with it, everything equals that code fed a list that already carried the 1h figures.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BASE = "3ce3f40";
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "admwin-"));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));
const SOL = "So11111111111111111111111111111111111111112";
const NOW = Date.parse("2026-12-29T00:00:00Z");
let seed = 11;
const rnd = () => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed / 2 ** 31; };
const pick = (l) => l[Math.floor(rnd() * l.length)];

function universe() {
  const hour = {};
  const pools = Array.from({ length: 14 }, (_, i) => {
    const pool_address = `Pool${i}${"x".repeat(30)}`;
    const age = pick([2, 3, 12, 40, 900]); // hours; a young pool's 24h window holds only its own life
    const tvl = pick([8_000, 16_000, 40_000, 99_000, 120_000, 500_000, 1_200_000]) * (0.9 + rnd() * 0.2);
    const perHour = { swaps: Math.round(pick([4, 60, 115, 125, 900]) * (0.5 + rnd())), fee: pick([0.02, 0.3, 1.1]) * (0.5 + rnd()), vol: tvl * pick([0.05, 0.4, 3]) };
    const span = Math.min(age, 24);
    hour[pool_address] = { swap_count: Math.round(perHour.swaps * (0.3 + rnd() * 1.6)), fee_active_tvl_ratio: perHour.fee * (0.3 + rnd() * 1.6), volume: perHour.vol, volume_active_tvl_ratio: perHour.vol / (tvl * 0.9), pool_price_change_pct: rnd() * 60 - 30, volatility: 0.5 + rnd() * 4 };
    return {
      pool_address, name: `T${i}-SOL`, pool_type: "dlmm", fee_pct: pick([1, 2, 3]), tvl, active_tvl: tvl * 0.9,
      token_x: { symbol: `T${i}`, address: `Mint${rnd() < 0.3 ? 0 : i}`, market_cap: 1e6, organic_score: 70, created_at: NOW - age * 3_600_000 }, token_y: { symbol: "SOL", address: SOL },
      swap_count: perHour.swaps * span, fee_active_tvl_ratio: perHour.fee * span, volume: perHour.vol * span, volume_active_tvl_ratio: (perHour.vol * span) / (tvl * 0.9), fee: 100, unique_lps: 30, positions_created: 20, unique_traders: 200,
      pool_price_change_pct: rnd() * 200 - 60, volatility: 1 + rnd() * 5, base_token_holders: pick([300, 1500, 1500]), dlmm_params: { bin_step: pick([50, 100, 100, 125]) },
      unique_traders_change_pct: rnd() * 80 - 40, volume_change_pct: rnd() * 80 - 40,
    };
  });
  const some = (p) => pools.filter(() => rnd() < p).map((x) => x.pool_address);
  return {
    pools, hour, missing: [], reread: "ok", envelope: some(0.4), steady: some(0.3), top: some(0.5),
    screening: { timeframe: pick(["1h", "1h", "1h", "5m"]), minTvl: 100_000, maxTvl: 800_000, minTxPerMin: pick([5, 5, 1]), minVolumeTvlRatio: 0.1, degenLaneMode: pick(["enforce", "enforce", "shadow", "off"]), degenMinTvlUsd: 15_000, scoutTierEnabled: rnd() < 0.2, rankAdmitCount: 5, rankSteadyEnvelopeEnabled: true, topPerformersEnabled: true, avoidPvpSymbols: false, pumpGateMode: "off", reentryGateMode: "off", postStopCooldownMode: "off", sameTokenPoolPreference: pick(["fee_pct", "fee_rate"]), txFloorScope: "pool" }, // the token scope is newer than BASE: test/token-tx-floor.test.js
  };
}

function run(root, universes, mode = "") {
  const dir = fs.mkdtempSync(path.join(TMP, "d-")), inp = path.join(dir, "in.json"), out = path.join(dir, "out.json");
  fs.writeFileSync(inp, JSON.stringify({ now: NOW, universes }));
  execFileSync(process.execPath, [path.join(ROOT, "test/admission-window-driver.js"), root, inp, out, mode], { env: { ...process.env, MERIDIAN_DATA_DIR: dir }, stdio: ["ignore", "ignore", "pipe"] });
  // A pool under the hard TVL minimum is named so since 2026-12-30, no longer a "TVL drain"; every pool of these universes that drains is.
  const { rereads, ...rest } = JSON.parse(fs.readFileSync(out, "utf8").replace(/TVL drain: -\d+% drop from peak|TVL \$\d+ below the 10000 rug floor/g, "TVL refused"));
  return { rest, rereads };
}
let _base = null;
function base() {
  if (_base) return _base;
  _base = path.join(TMP, "base");
  fs.mkdirSync(_base);
  execFileSync("tar", ["-x", "-C", _base], { input: execFileSync("git", ["-C", ROOT, "archive", "--format=tar", BASE], { maxBuffer: 1 << 30 }) });
  fs.symlinkSync(fs.realpathSync(path.join(ROOT, "node_modules")), path.join(_base, "node_modules"));
  return _base;
}
const equal = (now, before) => { now.rest.out.forEach((o, i) => assert.deepEqual(o, before.rest.out[i], `universe ${i}`)); assert.deepEqual(now.rest, before.rest); };
const only = (u, a) => u.top.slice(0, 10).includes(a) && !u.envelope.includes(a) && !u.steady.includes(a);

test("without the second reading (error, timeout, HTTP error, no rows) everything equals the old code", () => {
  const universes = Array.from({ length: 200 }, (_, i) => { const u = universe(); return { ...u, reread: ["throws", "http500", "ok"][i % 3], missing: i % 3 === 2 ? u.top : [] }; });
  equal(run(ROOT, universes), run(base(), universes));
});

test("with it, gates, order, scores and trigger are those of the 1h figures, also when a pool is missing from the answer", () => {
  const universes = Array.from({ length: 400 }, (_, i) => { const u = universe(); return { ...u, missing: i % 4 === 0 ? u.top.filter(() => rnd() < 0.4) : [] }; });
  const now = run(ROOT, universes), oracle = run(base(), universes, "oracle"), old = run(base(), universes);
  equal(now, oracle);
  // one request per fetch that has such rows, none otherwise, naming exactly those pools
  const want = universes.map((u) => u.top.filter((a) => only(u, a))).filter((l) => l.length);
  assert.equal(now.rereads.map((u) => /\[(.*)\]/.exec(u)[1].split(",").sort().join()).join("\n"), want.map((l) => [...l].sort().join()).join("\n"));
  assert.ok(now.rereads.every((u) => /timeframe=(1h|5m)$/.test(u)));
  // the sample moves, and only through those pools: no pool of another feed is judged differently on its own figures
  const ids = (r) => r.rest.out.map((o) => o.r.candidates.map((c) => c.pool).join());
  const moved = ids(now).filter((x, i) => x !== ids(old)[i]).length;
  assert.ok(moved > 50, `${moved} universes admit another set or order`);
  universes.forEach((u, i) => {
    if (u.top.some((a) => only(u, a))) return;
    assert.deepEqual(now.rest.out[i], old.rest.out[i]);
  });
});

const row = (a, swaps, over = {}) => ({ pool_address: a, pool_type: "dlmm", name: a, swap_count: swaps, fee_active_tvl_ratio: swaps / 100, token_x: {}, token_y: {}, tvl: 1, volume: 1, ...over });
async function broad({ list, reread, gate = null, timeframe = "1h", envelope = [] }) {
  Object.assign(process.env, { OPENAI_API_KEY: "x", PERSIST_BACKEND: "json", DRY_RUN: "true" });
  const { config } = await import("../config.js");
  const scr = await import("../tools/screening.js");
  Object.assign(config.screening, { timeframe, rankSteadyEnvelopeEnabled: false, topPerformersEnabled: true, topPerformersWindows: ["24h"] });
  const calls = [], real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = decodeURIComponent(String(url));
    if (u.includes("pool_address=[")) { calls.push(u); return reread(); }
    return { ok: true, status: 200, headers: new Headers(), json: async () => ({ data: /category=top&timeframe=24h/.test(u) ? list : envelope }) };
  };
  scr.setDiscoveryRateGate(gate);
  try { const { pools } = await scr.discoverPoolsBroad(); return { by: Object.fromEntries(pools.map((p) => [p.pool, p])), calls, scr, config }; }
  finally { globalThis.fetch = real; scr.setDiscoveryRateGate(null); }
}
const answer = (data, over = {}) => ({ ok: true, status: 200, headers: new Headers(), json: async () => ({ data }), ...over });

test("a pool in both feeds keeps the envelope's row; the others are read again, and one left out is marked 24h", async () => {
  const { toolResultForModel } = await import("../model-view.js");
  const { by, calls } = await broad({ list: [row("BOTH", 2400), row("TOP", 170), row("GONE", 900)], envelope: [row("BOTH", 130)], reread: () => answer([row("TOP", 12), row("OTHER", 5)]) });
  assert.equal(calls.length, 1);
  assert.match(calls[0], /pool_address=\[TOP,GONE\]&timeframe=1h$/);
  assert.deepEqual(Object.keys(by).sort(), ["BOTH", "GONE", "TOP"], "a row nobody asked for is not added");
  assert.deepEqual([by.BOTH.swap_count, by.BOTH.top_performer, by.BOTH.metrics_window], [130, true, "1h"]);
  assert.deepEqual([by.TOP.swap_count, by.TOP.tx_per_min, by.TOP.top_performer, by.TOP.metrics_window], [12, 0.2, true, "1h"]);
  assert.deepEqual([by.GONE.swap_count, by.GONE.tx_per_min, by.GONE.metrics_window], [900, 15, "24h"]);
  // a model never sees the marked figure under the wrong window
  const seen = toolResultForModel("get_top_candidates", { candidates: [by.TOP, by.GONE], all_filtered: [by.TOP] }, { screeningWindow: "1h" });
  assert.equal(seen.candidates[0].tx_per_min, 0.2);
  assert.ok(!("tx_per_min" in seen.candidates[1]) && seen.candidates[1].metrics_window === "24h" && !("all_filtered" in seen));
});

test("the shared rate gate: paused → no request and the 24h rows; a 429 on the re-read pauses it", async () => {
  const { createDiscoveryRateGate } = await import("../discovery-rate-gate.js");
  const gate = createDiscoveryRateGate();
  const limited = await broad({ list: [row("TOP", 170)], gate, reread: () => answer(null, { ok: false, status: 429, statusText: "Too Many Requests" }) });
  assert.deepEqual([limited.calls.length, limited.by.TOP.metrics_window, limited.by.TOP.tx_per_min], [1, "24h", 2.83]);
  assert.ok(gate.isPaused(Date.now()));
  const paused = await broad({ list: [row("TOP", 170)], gate, reread: () => answer([row("TOP", 12)]) });
  assert.deepEqual([paused.calls.length, paused.by.TOP.metrics_window], [0, "24h"]);
});

test("a stalled re-read ends at its deadline and keeps the 24h row", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const p = broad({ list: [row("TOP", 170)], reread: () => new Promise(() => {}) });
  let out = null;
  p.then((r) => { out = r; });
  for (let i = 0; i < 400 && !out; i++) { await new Promise((r) => setImmediate(r)); if (i > 200) t.mock.timers.tick(100); }
  assert.equal(out?.by.TOP.metrics_window, "24h");
});

test("no second request when nothing is new or the screening timeframe is 24h", async () => {
  const same = await broad({ list: [row("BOTH", 2400)], envelope: [row("BOTH", 130)], reread: () => assert.fail("not asked") });
  assert.equal(same.calls.length, 0);
  const day = await broad({ list: [row("TOP", 1440)], timeframe: "24h", reread: () => assert.fail("not asked") });
  assert.deepEqual([day.by.TOP.metrics_window, day.by.TOP.tx_per_min], ["24h", 1]);
});

test("a token younger than the window is measured over its own age, 30 minutes at least, in admission, fee rate and degen score", async () => {
  const aged = (min) => ({ token_x: { symbol: "Y", address: `M${min}`, created_at: Date.now() - min * 60_000, market_cap: 1e6 }, token_y: { address: SOL }, tvl: 200_000, active_tvl: 200_000, volume: 400_000, volume_active_tvl_ratio: 2, unique_lps: 10, positions_created: 10, base_token_holders: 900, dlmm_params: { bin_step: 100 } });
  const ages = [6, 20, 30, 45, 120], id = (m) => `P${m}`;
  const at = async (swaps) => broad({ list: ages.map((m) => row(id(m), swaps)), reread: () => answer(ages.map((m) => row(id(m), swaps, aged(m)))) });
  const { by, scr, config } = await at(90);
  assert.deepEqual(ages.map((m) => [by[id(m)].tx_per_min, by[id(m)].rate_minutes]), [[3, 30], [3, 30], [3, 30], [2, 45], [1.5, undefined]]);
  const screening = { ...config.screening, timeframe: "1h", minTxPerMin: 5, minVolumeTvlRatio: 0.05, minTvl: 100_000, maxTvl: 800_000, minBinStep: 80, maxBinStep: 125 };
  const admit = (rows) => scr.admitByFeeRate(ages.map((m) => rows[id(m)]), { screening, limit: 9 });
  const r = admit(by);
  assert.deepEqual(r.admitted.map((x) => x.address).sort(), ["P20", "P30", "P45", "P6"]);
  assert.match(r.rejected[0].reason, /tx\/min 1\.50 < 2/);
  const rate = Object.fromEntries(r.admitted.map((x) => [x.address, x.feeRate]));
  assert.ok(Math.abs(rate.P6 - 0.9 * 48) < 0.5 && rate.P6 === rate.P30 && Math.abs(rate.P45 - 0.9 * 32) < 0.5, "a 6-minute-old token does not outrank a 30-minute-old one");
  const degen = ages.map((m) => scr.degenScore(by[id(m)]));
  assert.ok(degen[0] === degen[2] && degen[2] > degen[3] && degen[3] > degen[4]);
  // the review's case: 13 swaps of a 6-minute-old token are 0.43 a minute, not 2.17
  const few = await at(13);
  assert.equal(few.by.P6.tx_per_min, 0.43); assert.deepEqual(admit(few.by).admitted, []);
});

test("the list's own 24h fee/TVL stays on a re-read row, as on a steady one, unless the token is younger than a day", async () => {
  const born = (h) => ({ token_x: { created_at: h == null ? null : Date.now() - h * 3_600_000 } });
  const list = [["D30", 30], ["D24", 24.01], ["D23", 23.9], ["UNK", null], ["GONE", 30]].map(([a, h]) => row(a, 2400, { fee_active_tvl_ratio: 12.5, ...born(h) }));
  const { by, scr } = await broad({ list, reread: () => answer(list.slice(0, 4).map((p) => ({ ...p, fee_active_tvl_ratio: 0.1 }))) });
  assert.deepEqual(["D30", "D24", "D23", "UNK", "GONE"].map((k) => [by[k].fee_active_tvl_ratio, by[k].fee_active_tvl_ratio_24h, by[k].fee_tvl_24h]), [[0.1, 12.5, 12.5], [0.1, 12.5, 12.5], [0.1, null, null], [0.1, null, null], [12.5, null, null]]);
  assert.deepEqual([scr.feeRate24hEq(by.D30, 60), Math.round(scr.feeRate24hEq(by.D23, 60) * 10) / 10], [12.5, 2.4]);
});

test("rateMinutes: the window unless the token is younger; unknown or future creation times change nothing", async () => {
  const { rateMinutes, condensePool } = await import("../tools/screening.js");
  const at = (min) => NOW - min * 60_000;
  assert.deepEqual([[60, at(61)], [60, at(60)], [60, at(20)], [60, at(0)], [60, null], [60, undefined], [60, NOW + 9e5], [60, "x"], [5, at(3)], [1440, at(120)]].map(([w, c]) => rateMinutes(w, c, NOW)), [60, 60, 30, 30, 60, 60, 60, 60, 5, 120]);
  // a row kept on its 24h figures is divided as before
  assert.equal(condensePool({ ...row("X", 60), _windowTimeframe: "24h", token_x: { created_at: Date.now() - 20 * 60_000 } }).tx_per_min, condensePool(row("X", 60)).tx_per_min);
});
