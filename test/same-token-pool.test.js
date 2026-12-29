// Same-token pool preference (same-token-pool.js, 2026-12-28): among one token's eligible pools the
// highest base fee tier is admitted; fee_rate equals the commit before it.
import { Keypair } from "@solana/web3.js";
import bs58 from "bs58";
process.env.OPENAI_API_KEY = "mock-key";
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";
process.env.WALLET_PRIVATE_KEY = bs58.encode(Keypair.generate().secretKey);
process.env.RPC_URL = "http://127.0.0.1:9";
delete process.env.TELEGRAM_BOT_TOKEN;

import { test, after, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BASE = "a637034"; // origin/experimental before the preference
const SOL = "So11111111111111111111111111111111111111112";
const P = await import("../same-token-pool.js");
const { config, reloadScreeningThresholds } = await import("../config.js");
const scr = await import("../tools/screening.js");
const { executeTool, _setToolForTests } = await import("../tools/executor.js");
const { setSolPriceUsd } = await import("../sol-price.js");
const { buildSystemPrompt } = await import("../prompt.js");
const { createCandidateShare } = await import("../candidate-share.js");
const fixture = JSON.parse(fs.readFileSync(path.join(ROOT, "test/fixtures/fresh-lane-winston.json"), "utf8"));

const SC = { timeframe: "1h", minTvl: 100_000, minBinStep: 80, maxBinStep: 125, minVolumeTvlRatio: 0.05, minTxPerMin: 2, scoutTierEnabled: false, rankAdmitCount: 5, degenLaneMode: "enforce", degenMinTvlUsd: 15_000 };
const pool = (name, mint, fee_pct, tvl, rate, over = {}) => ({ name, pool: `${name}pool`, fee_pct, tvl, holders: 1000, mcap: 1e6, bin_step: 100, volume_tvl_ratio: 1, tx_per_min: 10, fee_active_tvl_ratio: rate, base: { mint, symbol: "T" }, quote: { mint: SOL, symbol: "SOL" }, ...over });
const admit = (pools, over = {}) => scr.admitByFeeRate(pools, { screening: { ...SC, ...over } });
const names = (r) => r.admitted.map((x) => x.name);

test("real discovery rows: fee_pct is the base tier in percent, dynamic_fee_pct is separate", () => {
  const nio = fixture.rows.filter((r) => r.name === "NIO-SOL").map(scr.condensePool);
  assert.deepEqual(nio.map((p) => p.fee_pct), [0.8, 2]);
  assert.equal(new Set(nio.map((p) => p.base.mint)).size, 1);
  assert.ok(nio[0].fee_active_tvl_ratio > nio[1].fee_active_tvl_ratio, "the lower tier has the better fee rate");
  assert.ok(nio.every((p) => p.dynamic_fee_pct !== p.fee_pct));
  const over = { timeframe: "5m", minTvl: 20_000, minTxPerMin: 0 };
  assert.deepEqual(admit(nio, over).admitted.map((a) => a.pool.fee_pct), [2]);
  assert.deepEqual(admit(nio, { ...over, sameTokenPoolPreference: "fee_rate" }).admitted.map((a) => a.pool.fee_pct), [0.8]);
});

test("the highest tier wins across lanes and the lane follows the chosen pool", () => {
  const u = [pool("N1", "M", 1, 300_000, 5), pool("D3", "M", 3, 40_000, 1), pool("N2", "M", 2, 200_000, 9), pool("Z", "Z", 1, 150_000, 0.1)];
  const r = admit(u);
  assert.deepEqual(names(r), ["Z", "D3"], "D3 is a degen pool now, ordered behind the normal token");
  assert.equal(r.admitted[1].degen, true);
  assert.deepEqual(r.admitted[1].alternates.map((a) => a.name), ["N2", "N1"]);
  assert.match(r.rejected.find((x) => x.name === "N1").reason, /same base token as a higher-fee pool \(3 % over 1 %\)/);
  assert.deepEqual(names(admit(u, { sameTokenPoolPreference: "fee_rate" })), ["N2", "Z"]);
  // shadow: the band is not eligible, so the best normal pool wins, and the line says what enforce would do
  const sh = admit(u, { degenLaneMode: "shadow" });
  assert.deepEqual(names(sh), ["N2", "Z"]);
  assert.deepEqual(sh.degenWouldAdmit.map((w) => w.name), ["D3"]);
  // a top performer and a steady-envelope row go through the same cut
  assert.deepEqual(names(admit([pool("TP", "M", 1, 300_000, 99, { top_performer: true }), pool("ST", "M", 5, 120_000, 0.01, { steady_envelope: true, fee_active_tvl_ratio_24h: 2 })])), ["ST"]);
});

test("ties keep the older order; unknown tiers are lowest; symbol is not identity", () => {
  const u = (a, b) => [pool("A", "M", a, 150_000, 1), pool("B", "M", b, 150_000, 2)];
  assert.deepEqual(names(admit(u(2, 2))), ["B"]);
  assert.deepEqual(names(admit([pool("D", "M", 2, 40_000, 9), pool("N", "M", 2, 150_000, 1)])), ["N"], "tie: normal lane first");
  for (const bad of [undefined, null, NaN, "", "x", {}, [], true, -1, Infinity]) {
    assert.equal(P.feeTierPct({ fee_pct: bad }), null, String(bad));
    assert.deepEqual(names(admit(u(0.1, bad))), ["A"]);
    assert.deepEqual(names(admit(u(bad, bad))), ["B"]);
  }
  assert.deepEqual(names(admit(u("3", 2))), ["A"]);
  assert.deepEqual(names(admit([pool("A", "M1", 1, 150_000, 1), pool("B", "M2", 3, 150_000, 2)])), ["B", "A"]);
  assert.equal(admit([pool("A", undefined, 1, 150_000, 1), pool("B", undefined, 3, 150_000, 2)]).admitted.length, 2, "no mint: never merged");
});

test("a higher tier that fails a gate does not cost the token its other pool", () => {
  for (const over of [{ tx_per_min: 0.1 }, { bin_step: 20 }, { tvl: 9_000 }, { quote: { mint: "USDC", symbol: "USDC" } }, { price_change_pct: -40 }]) {
    assert.deepEqual(names(admit([pool("HI", "M", 5, 150_000, 9, over), pool("LO", "M", 1, 150_000, 1)], { txFloorScope: over.tx_per_min ? "pool" : "token" })), ["LO"], JSON.stringify(over)); // tx/min on the token: test/token-tx-floor.test.js
  }
});

test("a pool dropped by a pool gate hands over to the next one; a token-level drop does not", async () => {
  const run = async (bad, { pvp = false, mark = false } = {}) => {
    const u = [pool("HI", "M", 5, 150_000, 9), pool("MID", "M", 3, 150_000, 1), pool("LO", "M", 1, 150_000, 4), pool("Z", "Z", 1, 150_000, 2)];
    const ranked = admit(u);
    const filteredOut = ranked.rejected.map((x) => ({ name: x.name, reason: x.reason, pool_address: x.pool }));
    const prepare = (sv) => { sv.pool._poolChoice = { others: sv.alternates.map((o) => ({ fee_pct: o.pool.fee_pct })) }; return sv.pool; };
    let admitted = ranked.admitted.map((s) => s.pool);
    const gate = async (l) => { const k = l.filter((p) => { if (!bad.includes(p.name)) return true; filteredOut.push({ name: p.name, reason: "pump gate: x", pool_address: p.pool }); return false; }); l.splice(0, l.length, ...k); };
    if (mark) Object.assign(admitted.find((p) => p.name === "HI"), { is_pvp: true, pvp_risk: "high", pvp_rival_mint: "RIVAL", pvp_rival_tvl: 9 });
    if (pvp) admitted = admitted.filter((p) => p.name !== "HI");
    const beforeGates = [...admitted];
    await gate(admitted);
    const rep = await scr.replaceDroppedPools({ admitted, beforeGates, ranked, prepare, gate, filteredOut });
    return { out: admitted.map((p) => p.name), rep, filteredOut };
  };
  assert.deepEqual((await run([])).out, ["HI", "Z"]);
  const one = await run(["HI"]);
  assert.deepEqual(one.out, ["Z", "MID"], "ordered by the pool now in use");
  assert.equal(P.poolChoiceLine(one.rep[0]), "pool choice: 3 % fee tier chosen over 1 other pool(s) of this token (fee tiers 1 %); the 5 % pool was dropped (pump gate: x)");
  assert.equal(one.filteredOut.some((f) => f.name === "MID"), false);
  assert.deepEqual((await run(["HI", "MID"])).out, ["LO", "Z"]);
  assert.deepEqual((await run(["HI", "MID", "LO"])).out, ["Z"]);
  assert.deepEqual((await run([], { pvp: true })).out, ["Z"]);
  // the PVP warning is about the token: the fallback pool keeps it
  const flagged = await run(["HI"], { mark: true });
  assert.deepEqual([flagged.rep[0].name, flagged.rep[0].is_pvp, flagged.rep[0].pvp_rival_mint, flagged.rep[0].pvp_rival_tvl], ["MID", true, "RIVAL", 9]);
  assert.equal(one.rep[0].is_pvp, undefined);
});

test("candidate line and token score", () => {
  const p = { fee_pct: 3, s: 10, _poolChoice: { others: [{ fee_pct: 1, degen_score: 60 }, { fee_pct: null, degen_score: 5 }] } };
  assert.equal(P.poolChoiceLine(p), "pool choice: 3 % fee tier chosen over 2 other pool(s) of this token (fee tiers 1 %, ? %)");
  assert.equal(P.poolChoiceLine({ fee_pct: 3 }), null);
  assert.equal(P.tokenBestScore(p, (x) => x.s), 60);
  assert.equal(P.tokenBestScore({ s: 10 }, (x) => x.s), 10);
  const idx = fs.readFileSync(path.join(ROOT, "index.js"), "utf8");
  assert.match(fs.readFileSync(path.join(ROOT, "screener-goal.js"), "utf8"), /^\s+poolChoiceLine\(pool\),$/m);
  assert.equal((idx.match(/tokenBestScore\(/g) || []).length, 2);
});

test("fee_rate equals the base commit on random universes; fee_pct admits the same tokens when nothing is cut", async (t) => {
  let tar;
  try { tar = execFileSync("git", ["archive", BASE], { cwd: ROOT, maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "ignore"] }); } catch { t.skip(`base commit ${BASE} not available`); return; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pool-pref-base-"));
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  execFileSync("tar", ["-x", "-C", dir], { input: tar });
  let nm = ROOT; while (!fs.existsSync(path.join(nm, "node_modules"))) nm = path.dirname(nm);
  fs.symlinkSync(fs.realpathSync(path.join(nm, "node_modules")), path.join(dir, "node_modules"));
  const base = await import(path.join(dir, "tools/screening.js"));
  let seed = 11; const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const pick = (a) => a[Math.floor(rnd() * a.length)];
  let changed = 0;
  for (let i = 0; i < 1500; i++) {
    const u = Array.from({ length: 1 + Math.floor(rnd() * 14) }, (_, k) => pool(`P${k}`, rnd() < 0.05 ? undefined : `m${Math.floor(rnd() * 5)}`, pick([0.8, 1, 2, 3, 5, undefined, NaN]), Math.round(5_000 + rnd() * 200_000), rnd() < 0.05 ? undefined : Math.round(rnd() * 8) / 4, {
      tx_per_min: rnd() * 8, bin_step: rnd() < 0.1 ? 20 : 100, price_change_pct: rnd() * 60 - 35, top_performer: rnd() < 0.2, steady_envelope: rnd() < 0.2, fee_active_tvl_ratio_24h: rnd() < 0.2 ? rnd() * 10 : null,
    }));
    const cfg = { ...SC, scoutTierEnabled: rnd() < 0.5, rankAdmitCount: 1 + Math.floor(rnd() * 6), degenLaneMode: pick(["off", "shadow", "enforce"]), txFloorScope: "pool" }; // the token scope (2026-12-29) postdates the base
    const b = base.admitByFeeRate(structuredClone(u), { screening: cfg });
    assert.deepEqual(scr.admitByFeeRate(structuredClone(u), { screening: { ...cfg, sameTokenPoolPreference: "fee_rate" } }), b);
    const all = { ...cfg, rankAdmitCount: 99 };
    const f = scr.admitByFeeRate(structuredClone(u), { screening: all }), b2 = base.admitByFeeRate(structuredClone(u), { screening: all });
    const tokens = (r) => r.admitted.map((a) => a.pool.base.mint ?? a.name).sort();
    assert.deepEqual(tokens(f), tokens(b2));
    assert.equal(f.admitted.length + f.rejected.length, u.length);
    for (const a of f.admitted) for (const o of a.alternates || []) assert.ok((P.feeTierPct(a.pool) ?? -1) >= (P.feeTierPct(o.pool) ?? -1));
    if (JSON.stringify(names(f)) !== JSON.stringify(names(b2))) changed++;
  }
  assert.ok(changed > 200, `the preference matters in this sample (${changed})`);
});

// ── the real fetch, the share and the deploy check ───────────────────────────────────────────
const POOLS = { hi: "ATe287quS14THv5SjdCbXvBhNaPHepoytjdhHCJJ8Syd", lo: "3Ey68w4bi12Ko3Aq71TE4B6GuxLmeTjwgUCQrcXCGaeh" };
const MINT = "XMint1111111111111111111111111111111111111";
const row = (address, fee_pct, tvl, ratio) => ({
  pool_address: address, name: "X-SOL", pool_type: "dlmm", fee_pct, token_x: { symbol: "X", address: MINT, market_cap: 1e6 }, token_y: { symbol: "SOL", address: SOL },
  tvl, active_tvl: tvl, volume: tvl * 2, fee_active_tvl_ratio: ratio, swap_count: 6000, base_token_holders: 1500, volatility: 2.1, dlmm_params: { bin_step: 100 },
});
let requests = 0;
const universe = [row(POOLS.lo, 1, 300_000, 0.9), row(POOLS.hi, 3, 150_000, 0.4)];
const realFetch = globalThis.fetch;
globalThis.fetch = async (url) => {
  const u = decodeURIComponent(String(url));
  if (!u.includes("pool-discovery-api")) throw new Error("no network in tests");
  requests++;
  const one = Object.values(POOLS).find((a) => u.includes(a));
  const data = one ? universe.filter((r) => r.pool_address === one) : universe;
  return { ok: true, status: 200, statusText: "OK", headers: new Headers(), json: async () => ({ data: structuredClone(data), total: data.length }) };
};
const logs = [];
const orig = { log: console.log, error: console.error };
console.log = (...a) => logs.push(a.join(" "));
console.error = (...a) => logs.push(a.join(" "));
const restore = _setToolForTests("deploy_position", async () => ({ success: true, dry_run: true }));
after(() => { restore?.(); globalThis.fetch = realFetch; Object.assign(console, orig); });
beforeEach(() => {
  Object.assign(config.screening, { ...SC, maxTvl: 800_000, topPerformersEnabled: false, avoidPvpSymbols: false, pumpGateMode: "off", sameTokenPoolPreference: "fee_pct" });
  Object.assign(config.management, { deployAmountSol: 0.4 });
  P._resetDeployRefusalsForTests();
  setSolPriceUsd(100); logs.length = 0;
});

test("getTopCandidates picks the 3 % pool; the share key follows the setting", async () => {
  const r = await scr.getTopCandidates({ limit: 5 });
  assert.deepEqual(r.candidates.map((c) => c.pool), [POOLS.hi]);
  assert.deepEqual(r.candidates[0]._poolChoice.others.map((o) => [o.pool, o.fee_pct]), [[POOLS.lo, 1]]);
  const share = createCandidateShare({ fetch: scr.getTopCandidates, keyOf: () => JSON.stringify(config.screening), recheck: async () => ({ ok: true }) });
  await share.fetchAndStore({ limit: 5 });
  config.screening.sameTokenPoolPreference = "fee_rate";
  const again = await share.fetchOrReuse({ limit: 5, positions: [] });
  assert.deepEqual(again.candidates.map((c) => c.pool), [POOLS.lo]);
  assert.equal("_poolChoice" in again.candidates[0], false);
  assert.equal(share.stats.reused, 0);
});

test("pump gate in enforce on the 3 % pool: the real fetch hands over to the 1 % pool", async () => {
  const { getPoolChange24h } = await import("../pump-gate.js");
  const now = Math.floor(Date.now() / 1000);
  const candles = (from, to) => Array.from({ length: 48 }, (_, i) => { const p = i < 30 ? from : to; return { timestamp: now - (47 - i) * 3600, open: p, high: p, low: p, close: p, volume: 1 }; });
  assert.ok(await getPoolChange24h(POOLS.hi, { fetchCandles: async () => candles(1, 6) }) >= 100); // fills the gate's 10-min cache
  await getPoolChange24h(POOLS.lo, { fetchCandles: async () => candles(1, 1) });
  Object.assign(config.screening, { pumpGateMode: "enforce", pumpGateMax24hPct: 100 });
  const r = await scr.getTopCandidates({ limit: 5 });
  assert.deepEqual(r.candidates.map((c) => c.pool), [POOLS.lo]);
  assert.match(P.poolChoiceLine(r.candidates[0]), /^pool choice: 1 % fee tier; the 3 % pool was dropped \(pump gate: /);
  assert.deepEqual(r.all_filtered.map((x) => x.pool_address), [POOLS.hi]);
  config.screening.sameTokenPoolPreference = "fee_rate"; // the older order never hands over
  config.screening.pumpGateMax24hPct = -50;
  assert.equal((await scr.getTopCandidates({ limit: 5 })).candidates.length, 0);
});

test("a deploy into the lower tier is allowed and logged, without a request more", async () => {
  await scr.getTopCandidates({ limit: 5 });
  const deploy = async (addr) => { logs.length = 0; requests = 0; const res = await executeTool("deploy_position", { pool_address: addr, pool_name: "X-SOL", amount_y: 0.5, bins_below: 62, bins_above: 0 }); return { res, n: requests, note: logs.filter((l) => l.includes("[POOL_FEE_PREF]")) }; };
  const lo = await deploy(POOLS.lo);
  assert.equal(lo.res.success, true, JSON.stringify(lo.res));
  assert.equal(lo.note.length, 1);
  assert.match(lo.note[0], /X-SOL: deploying into the 1 % pool while an eligible 3 % pool of the same token exists/);
  assert.equal((await deploy(POOLS.hi)).note.length, 0);
  config.screening.sameTokenPoolPreference = "fee_rate";
  const old = await deploy(POOLS.lo);
  assert.equal(old.note.length, 0); assert.equal(old.n, lo.n);
  assert.equal(P.higherFeePoolNote({ name: "X", mint: MINT, pool: POOLS.lo, feePct: 1 }, Date.now() + P.ELIGIBLE_POOLS_TTL_MS + 1), null, "stale");
});

test("a chosen pool refused on its own threshold gives way to the token's next pool for 30 min", async () => {
  const hi = universe.find((r) => r.pool_address === POOLS.hi), before = { ...hi };
  const deploy = (over = {}) => { logs.length = 0; return executeTool("deploy_position", { pool_address: POOLS.hi, pool_name: "X-SOL", amount_y: 0.5, bins_below: 62, bins_above: 0, ...over }); };
  const chosen = async () => (await scr.getTopCandidates({ limit: 5 })).candidates;
  const cases = {
    "fee floor": [{ fee_active_tvl_ratio: 0.0445 }, /minFeeActiveTvlRatio/],
    "tx/min": [{ swap_count: 6 }, /tx\/min/i, () => { config.screening.txFloorScope = "pool"; }],
    "volume/TVL": [{ volume: 10 }, /minVolumeTvlRatio/],
    "bin step": [{ dlmm_params: { bin_step: 20 } }, /bin_step/],
    "max TVL": [{ tvl: 900_000 }, /maxTvl/],
    "degen cap": [{ tvl: 20_000 }, /under the minimum deploy amount/, () => setSolPriceUsd(1500)],
  };
  config.screening.minFeeActiveTvlRatio = 0.05;
  try {
    for (const [label, [over, re, setup]] of Object.entries(cases)) {
      P._resetDeployRefusalsForTests(); setSolPriceUsd(100); Object.assign(hi, before); config.screening.txFloorScope = "token";
      assert.deepEqual((await chosen()).map((c) => c.pool), [POOLS.hi], label);
      Object.assign(hi, over); setup?.();
      const res = await deploy();
      assert.equal(res.blocked, true, label); assert.match(res.reason, re, label);
      assert.equal(logs.filter((l) => l.includes("[POOL_FEE_PREF] X-SOL: the 3 % pool was refused at deploy (") && l.includes("next eligible pool for 30 min")).length, 1, label);
      Object.assign(hi, before); // eligible again for admission, still remembered
      const next = await chosen();
      assert.deepEqual(next.map((c) => c.pool), [POOLS.lo], label);
      assert.match(P.poolChoiceLine(next[0]), /^pool choice: 1 % fee tier; the 3 % pool was dropped \(refused at deploy: /, label);
    }
    // a list fetched before the refusal is not reused; the lone pool of a token is still admitted
    P._resetDeployRefusalsForTests(); setSolPriceUsd(100);
    const list = await chosen();
    assert.equal((await scr.recheckSharedCandidates(list)).ok, true);
    P.noteDeployRefusal({ name: "X", pool: POOLS.hi, mint: MINT, feePct: 3, reason: "r" });
    assert.match((await scr.recheckSharedCandidates(list)).reason, /refused at deploy/);
    P.noteEligiblePools([{ pool: "a", base: { mint: "MM" }, fee_pct: 3 }, { pool: "b", base: { mint: "MM" }, fee_pct: 1 }, { pool: "n", base: { mint: "MM" } }]);
    assert.match(P.noteDeployRefusal({ name: "X", pool: "a", mint: "MM", feePct: null, reason: "r" }), /X: the 3 % pool was refused/, "the fee admission saw");
    assert.match(P.noteDeployRefusal({ name: "X", pool: "n", mint: "MM", feePct: null, reason: "r" }), /X: the pool was refused/, "unknown: left out");
    assert.deepEqual(names(admit([pool("only", "M", 3, 150_000, 1, { pool: POOLS.hi })])), ["only"]);
    // expiry and bound
    const t = Date.now();
    assert.ok(P.deployRefusalOf(POOLS.hi, t)); assert.equal(P.deployRefusalOf(POOLS.hi, t + P.DEPLOY_REFUSAL_TTL_MS + 1000), null);
    P.noteDeployRefusal({ pool: "first", reason: "r" });
    for (let i = 0; i < 100; i++) P.noteDeployRefusal({ pool: `p${i}`, reason: "r" });
    assert.equal(P.deployRefusalOf("first"), null); assert.ok(P.deployRefusalOf("p99"));
  } finally { Object.assign(hi, before); delete config.screening.minFeeActiveTvlRatio; }
});

test("refusals that are not about the pool do not mark it", async () => {
  const max = config.risk.maxDeployAmount, slots = config.risk.maxPositions;
  const attempt = async (args, re) => {
    const res = await executeTool("deploy_position", { pool_address: POOLS.hi, pool_name: "X-SOL", amount_y: 0.5, bins_below: 62, bins_above: 0, ...args });
    assert.equal(res.blocked, true); assert.match(res.reason, re);
    assert.equal(P.deployRefusalOf(POOLS.hi), null, res.reason);
  };
  try {
    await attempt({ bin_step: 20 }, /outside the allowed range/); // the caller's argument, not the pool
    await attempt({ amount_x: 1 }, /single-side/);
    await attempt({ amount_y: 0.01 }, /minimum deploy amount/);
    config.risk.maxDeployAmount = 0.45; await attempt({}, /maximum allowed/); config.risk.maxDeployAmount = max;
    config.risk.maxPositions = 0; await attempt({}, /max positions/i); config.risk.maxPositions = slots;
    config.screening.degenMinTvlUsd = 15_000;
    const hi = universe.find((r) => r.pool_address === POOLS.hi), tvl = hi.tvl;
    hi.tvl = 50_000; mock.timers.enable({ apis: ["Date"], now: Date.now() + 31 * 60_000 }); // the cached SOL price is stale
    try { await attempt({}, /no SOL price/); } finally { hi.tvl = tvl; mock.timers.reset(); }
    config.screening.minFeeActiveTvlRatio = 9; config.screening.sameTokenPoolPreference = "fee_rate";
    await attempt({}, /minFeeActiveTvlRatio/); // the older order remembers nothing
  } finally { config.risk.maxDeployAmount = max; config.risk.maxPositions = slots; delete config.screening.minFeeActiveTvlRatio; }
});

// The duplicate-pool / duplicate-token / balance refusals say something about the wallet, not about
// the pool. The deploy tool is the stub above, so nothing can be sent with DRY_RUN off.
test("duplicate pool, duplicate token and too little SOL do not mark the pool", async () => {
  const attempt = async (re) => {
    const res = await executeTool("deploy_position", { pool_address: POOLS.hi, pool_name: "X-SOL", amount_y: 0.5, bins_below: 62, bins_above: 0 });
    assert.equal(res.blocked, true, JSON.stringify(res)); assert.match(res.reason, re);
    assert.equal(P.deployRefusalOf(POOLS.hi), null, res.reason);
  };
  const source = config.pnl.source, slots = config.risk.maxPositions, netFetch = globalThis.fetch;
  let open = [];
  const json = (body) => ({ ok: true, status: 200, statusText: "OK", headers: new Headers(), json: async () => body, text: async () => JSON.stringify(body) });
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.includes("/portfolio/open")) return json({ pools: open });
    if (u.includes("dlmm.datapi.meteora.ag")) return json({ positions: [] });
    return netFetch(url, init);
  };
  const held = (poolAddress, tokenXMint) => ({ poolAddress, tokenXMint, tokenYMint: SOL, tokenX: "X", tokenY: "SOL", listPositions: [Keypair.generate().publicKey.toString()] });
  try {
    config.pnl.source = "meteora"; config.risk.maxPositions = 5; // the portfolio read path, one position open
    open = [held(POOLS.hi, MINT)]; await attempt(/Cannot open duplicate/);
    open = [held(POOLS.lo, MINT)]; await attempt(/Already holding base token/);
    open = []; process.env.DRY_RUN = "false"; await attempt(/Insufficient SOL/);
  } finally { process.env.DRY_RUN = "true"; config.pnl.source = source; config.risk.maxPositions = slots; globalThis.fetch = netFetch; }
});

test("opportunity log names the pool whose score qualified the token", () => {
  const own = (x) => x.s;
  const p = { fee_pct: 3, s: 12, _poolChoice: { others: [{ pool: POOLS.lo, fee_pct: 1, degen_score: 100 }] } };
  assert.equal(P.tokenScoreText(p, own), "100.0 (from the token's 1 % pool 3Ey68w4b; the chosen 3 % pool's own 12.0)");
  assert.equal(P.tokenScoreText({ ...p, s: 100 }, own), "100.0");
  const idx = fs.readFileSync(path.join(ROOT, "index.js"), "utf8");
  assert.match(idx, /\[Opportunity\] \$\{trigger\.c\.name\} degen \$\{tokenScoreText\(trigger\.c, /);
});

test("setting: default, unknown value, reload, update_config, prompts", async () => {
  assert.equal(P.sameTokenPreference({}), "fee_pct");
  assert.equal(P.sameTokenPreference({ sameTokenPoolPreference: "FEE_RATE" }), "fee_pct");
  reloadScreeningThresholds({ sameTokenPoolPreference: "fee_rate" });
  assert.equal(config.screening.sameTokenPoolPreference, "fee_rate");
  reloadScreeningThresholds({ minHolders: 500 });
  assert.equal(config.screening.sameTokenPoolPreference, "fee_rate", "an unrelated override leaves it");
  assert.equal((await executeTool("update_config", { changes: { sameTokenPoolPreference: "highest" } })).success, false);
  assert.equal((await executeTool("update_config", { changes: { sameTokenPoolPreference: "fee_pct" } })).success, true);
  assert.equal(config.screening.sameTokenPoolPreference, "fee_pct");
  for (const role of ["SCREENER", "MANAGER", "GENERAL"]) assert.ok(!buildSystemPrompt(role, {}, []).includes("sameTokenPoolPreference"));
});
