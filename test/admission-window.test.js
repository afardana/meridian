// The harness-facts change (2026-12-29) must not move admission: the whole candidate fetch against 3ce3f40
// over random universes with Top-Performer rows (24h figures), young pools and pools in several feeds.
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
    pools, hour, envelope: some(0.4), steady: some(0.3), top: some(0.5),
    screening: { timeframe: pick(["1h", "1h", "1h", "5m"]), minTvl: 100_000, maxTvl: 800_000, minTxPerMin: pick([5, 5, 1]), minVolumeTvlRatio: 0.1, degenLaneMode: pick(["enforce", "enforce", "shadow", "off"]), degenMinTvlUsd: 15_000, scoutTierEnabled: rnd() < 0.2, rankAdmitCount: 5, rankSteadyEnvelopeEnabled: true, topPerformersEnabled: true, avoidPvpSymbols: false, pumpGateMode: "off", reentryGateMode: "off", postStopCooldownMode: "off", sameTokenPoolPreference: pick(["fee_pct", "fee_rate"]) },
  };
}

function run(root, universes) {
  const dir = fs.mkdtempSync(path.join(TMP, "d-")), inp = path.join(dir, "in.json"), out = path.join(dir, "out.json");
  fs.writeFileSync(inp, JSON.stringify({ now: NOW, universes }));
  execFileSync(process.execPath, [path.join(ROOT, "test/admission-window-driver.js"), root, inp, out], { env: { ...process.env, MERIDIAN_DATA_DIR: dir }, stdio: ["ignore", "ignore", "pipe"] });
  return JSON.parse(fs.readFileSync(out, "utf8"));
}

test("admitted set, order, funnel, rejections, scores, intel, trigger and requests equal the base over 400 universes", () => {
  const base = path.join(TMP, "base");
  fs.mkdirSync(base);
  execFileSync("tar", ["-x", "-C", base], { input: execFileSync("git", ["-C", ROOT, "archive", "--format=tar", BASE], { maxBuffer: 1 << 30 }) });
  fs.symlinkSync(fs.realpathSync(path.join(ROOT, "node_modules")), path.join(base, "node_modules"));
  const universes = Array.from({ length: 400 }, universe);
  const before = run(base, universes), now = run(ROOT, universes);
  now.out.forEach((o, i) => assert.deepEqual(o, before.out[i], `universe ${i}`));
  assert.deepEqual(now, before);
  // the sample holds what the comparison is about
  const both = universes.reduce((n, u, i) => n + before.out[i].r.candidates.filter((c) => u.top.includes(c.pool) && u.envelope.includes(c.pool)).length, 0);
  const topOnly = universes.flatMap((u, i) => before.out[i].r.candidates.filter((c) => u.top.includes(c.pool) && !u.envelope.includes(c.pool) && !u.steady.includes(c.pool)));
  assert.ok(both > 50 && topOnly.length > 50 && topOnly.some((c) => c.token_age_hours <= 3), `${both} in both feeds, ${topOnly.length} only in Top Performers`);
  assert.ok(before.out.some((o) => o.r.candidates.some((c) => c._intelScore)));
  const fired = before.out.filter((o) => o.trigger).length, quiet = before.out.filter((o) => o.r.candidates.length && !o.trigger).length;
  assert.ok(fired > 30 && quiet > 30, `${fired} universes trigger, ${quiet} with candidates do not`);
});

test("a pool in the envelope and the Top-Performer feed keeps the envelope's row; only the other kind is labelled 24h", async () => {
  Object.assign(process.env, { OPENAI_API_KEY: "x", PERSIST_BACKEND: "json", DRY_RUN: "true" });
  const { config } = await import("../config.js");
  const { discoverPoolsBroad, condensePool } = await import("../tools/screening.js");
  const { toolResultForModel } = await import("../model-view.js");
  Object.assign(config.screening, { timeframe: "1h", rankSteadyEnvelopeEnabled: false, topPerformersEnabled: true });
  const row = (a, swaps, over = {}) => ({ pool_address: a, pool_type: "dlmm", name: a, swap_count: swaps, fee_active_tvl_ratio: swaps / 100, token_x: {}, token_y: {}, tvl: 1, volume: 1, ...over });
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => ({ ok: true, status: 200, headers: new Headers(), json: async () => ({ data: /filter_by=pool_type(?:=|%3D)dlmm$/.test(String(url)) ? [row("BOTH", 2400), row("TOP", 170)] : [row("BOTH", 130)] }) });
  try {
    const { pools } = await discoverPoolsBroad();
    const by = Object.fromEntries(pools.map((p) => [p.pool, p]));
    assert.deepEqual([by.BOTH.swap_count, by.BOTH.top_performer, by.BOTH.metrics_window], [130, true, "1h"]);
    assert.deepEqual([by.TOP.swap_count, by.TOP.metrics_window, by.TOP.tx_per_min], [170, "24h", 2.83], "the open issue: 170 swaps of 24 h read as one hour's");
    // the model's own candidate tool never shows the figure under the wrong window
    const seen = toolResultForModel("get_top_candidates", { candidates: [by.BOTH, by.TOP], all_filtered: [by.TOP] }, { screeningWindow: "1h" });
    assert.equal(seen.candidates[0].tx_per_min, 2.17);
    assert.ok(!("tx_per_min" in seen.candidates[1]) && seen.candidates[1].metrics_window === "24h" && !("all_filtered" in seen));
    assert.equal(by.TOP.tx_per_min, 2.83, "the code's own row is not touched");
  } finally { globalThis.fetch = real; }
  assert.equal(condensePool(row("X", 60)).metrics_window, "1h");
});
