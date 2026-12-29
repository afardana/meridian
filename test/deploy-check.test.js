// The deploy_check line (2026-12-29): it says what deploy_position's own check says, for random pools and
// books; and the figures a model no longer copies reach the deploy unchanged (against 3ce3f40).
import { Keypair } from "@solana/web3.js";
import bs58 from "bs58";
Object.assign(process.env, { OPENAI_API_KEY: "x", DRY_RUN: "true", PERSIST_BACKEND: "json", WALLET_PRIVATE_KEY: bs58.encode(Keypair.generate().secretKey), RPC_URL: "http://127.0.0.1:9" });
delete process.env.TELEGRAM_BOT_TOKEN;
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { config } = await import("../config.js");
const { executeTool, previewDeploy, previewDeploys, previewRefusedPools, markPreviewRefusals, DEPLOY_PREVIEW_BUDGET_MS, _setToolForTests } = await import("../tools/executor.js");
const { setSolPriceUsd } = await import("../sol-price.js");
const { deployCheckLine } = await import("../deploy-check.js");
const { deployRefusalOf, _resetDeployRefusalsForTests } = await import("../same-token-pool.js");
const { screeningOutcomeBookkeeping } = await import("../screening-poller.js");
const { condensePool } = await import("../tools/screening.js");
const { fillDeployFacts, factsOfCandidate } = await import("../deploy-facts.js");

const SOL = "So11111111111111111111111111111111111111112";
const POOL = "ATe287quS14THv5SjdCbXvBhNaPHepoytjdhHCJJ8Syd";
const MINT = "XMint1111111111111111111111111111111111111";
const row = (over = {}) => ({
  pool_address: POOL, name: "X-SOL", pool_type: "dlmm", fee_pct: 2, token_x: { symbol: "X", address: MINT, market_cap: 1e6, organic_score: 81.4 }, token_y: { symbol: "SOL", address: SOL },
  tvl: 150_000, active_tvl: 150_000, volume: 300_000, fee_active_tvl_ratio: 0.4, swap_count: 600, base_token_holders: 1500, volatility: 2.123456, dlmm_params: { bin_step: 100 }, ...over,
});
let current = row(), day = null, fail = false, requests = 0;
const realFetch = globalThis.fetch;
globalThis.fetch = async (url) => {
  if (!String(url).includes("pool-discovery-api")) throw new Error("no network in tests");
  requests++;
  if (fail) throw new Error("fetch failed");
  const r = String(url).includes("timeframe=24h") ? day ?? current : current;
  return { ok: true, status: 200, statusText: "OK", headers: new Headers(), json: async () => ({ data: r ? [r] : [] }) };
};
let called = null;
const restore = _setToolForTests("deploy_position", async (a) => { called = { ...a }; return { success: true, dry_run: true }; });
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "deploycheck-"));
after(() => { restore?.(); globalThis.fetch = realFetch; fs.rmSync(TMP, { recursive: true, force: true }); });

const S = { timeframe: "1h", minTvl: 100_000, maxTvl: 800_000, minFeeActiveTvlRatio: 0.05, minVolumeTvlRatio: 0.1, minTxPerMin: 5, minBinStep: 80, maxBinStep: 125, scoutTierEnabled: false, scoutSizeSol: 0.15, degenLaneMode: "enforce", degenMinTvlUsd: 15_000, degenMaxPoolSharePct: 2, postStopCooldownMode: "off", runupEntryMode: "off", pumpGateMode: "off", reentryGateMode: "off" };
Object.assign(config.screening, S);
Object.assign(config.management, { deployAmountSol: 0.4 });
config.risk.maxDeployAmount = 50; config.risk.maxPositions = 3;

let seed = 7;
const rnd = () => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed / 2 ** 31; };
const pick = (list) => list[Math.floor(rnd() * list.length)];

test("the line agrees with the executor over 1,500 random pools and settings", async () => {
  const seen = { ok: 0, refused: new Set() };
  for (let i = 0; i < 1500; i++) {
    const tvl = pick([9_000, 14_708, 15_000, 40_000, 99_999, 100_000, 300_000, 900_000]) * (0.98 + rnd() * 0.04);
    current = row({
      tvl, volume: tvl * pick([0.05, 0.5, 2]), fee_active_tvl_ratio: pick([0.01, 0.4, 0.4]), swap_count: pick([7, 79, 119, 120, 600, 600, null]),
      volatility: pick([0, null, 1.5, 2.2, 2.2, 2.2]), dlmm_params: { bin_step: pick([50, 80, 100, 100, 125, 200]) },
      token_y: rnd() < 0.05 ? { symbol: "USDC", address: "USDC" } : { symbol: "SOL", address: SOL },
    });
    day = row({ fee_active_tvl_ratio: pick([0.2, 5]) });
    Object.assign(config.screening, { degenLaneMode: pick(["enforce", "shadow", "off"]), scoutTierEnabled: rnd() < 0.3, minTxPerMin: pick([5, 1, 0]) });
    const price = pick([90, 150, 1200]);
    setSolPriceUsd(price);
    const amount = pick([0.2, 0.4, 1, 5, 60]);
    const check = await previewDeploy({ pool_address: POOL, pool_name: "X-SOL", amountSol: amount, positions: [], balanceSol: 100, solPriceUsd: price });
    called = null;
    const res = await executeTool("deploy_position", { pool_address: POOL, pool_name: "X-SOL", amount_y: amount, bins_below: 62, bins_above: 0 });
    const label = `#${i} ${JSON.stringify([current, config.screening.degenLaneMode, amount, price])}`;
    assert.equal(check.status, called ? "ok" : "refused", `${label} ${JSON.stringify([check, res])}`);
    if (called) { assert.equal(check.amountSol, called.amount_y, label); seen.ok++; } else { assert.equal(check.reason, res.reason, label); seen.refused.add(res.reason.replace(/[\d.,]+/g, "#")); }
  }
  assert.ok(seen.ok > 60, `${seen.ok} passed`);
  assert.ok(seen.refused.size >= 10, [...seen.refused].join("\n"));
  Object.assign(config.screening, S);
});

test("slots, duplicates and the texts of the line", async () => {
  current = row(); day = null;
  const at = (over = {}) => previewDeploy({ pool_address: POOL, pool_name: "X-SOL", amountSol: 1, positions: [], balanceSol: 9, solPriceUsd: 100, ...over });
  const full = Array.from({ length: 3 }, (_, i) => ({ position: `p${i}`, pool: `q${i}`, base_mint: `m${i}` }));
  assert.match((await at({ positions: full })).reason, /^Max positions \(3\/3/);
  assert.match((await at({ positions: [{ position: "p", pool: POOL, base_mint: "z" }] })).reason, /Already have an open position in pool/);
  assert.match((await at({ positions: [{ position: "p", pool: "q", base_mint: MINT }] })).reason, /Already holding base token/);
  const ok = await at({ positions: full.slice(0, 1) });
  assert.equal(deployCheckLine(ok, ok.at + 12_400), "deploy_check (12 s old): OK | TVL $150,000 ≥ $100,000 | tx/min 10 ≥ 2 | free slots 2 | size ◎1");
  current = row({ tvl: 21_300, active_tvl: 21_300 });
  const degen = await at({ amountSol: 5 });
  assert.equal(deployCheckLine(degen, degen.at), "deploy_check (0 s old): OK | TVL $21,300 ≥ $15,000 | tx/min 10 ≥ 2 | free slots 3 | size ◎4.26 (2 % of pool TVL)");
  current = row({ swap_count: 79 });
  const slow = await at();
  assert.equal(deployCheckLine(slow, slow.at), "deploy_check (0 s old): WOULD BE REFUSED — Pool tx/min 1.32 is below minTxPerMin 2. (2 is the minimum over the 1h window; the configured 5 applies to 5m)");
  // the same 79 swaps of a token that is 30 minutes old: 2.63 a minute over its own life (rateMinutes)
  current = row({ swap_count: 79 });
  current.token_x = { ...current.token_x, created_at: Date.now() - 30 * 60_000 };
  assert.equal((await at()).reason ?? null, null);
  // the same rule as at admission for every age: 30 minutes at least
  for (const [min, swaps, tx] of [[6, 13, "0.43"], [6, 59, "1.97"], [6, 61, null], [20, 59, "1.97"], [20, 61, null], [30, 61, null], [45, 79, "1.76"], [45, 91, null], [120, 79, "1.32"]]) {
    current = row({ swap_count: swaps }); current.token_x = { ...current.token_x, created_at: Date.now() - min * 60_000 };
    const reason = (await at()).reason ?? null;
    if (tx) assert.match(String(reason), new RegExp(`tx/min ${tx.replace(".", "\\.")} is below`), `${min} min, ${swaps} swaps`); else assert.equal(reason, null, `${min} min, ${swaps} swaps`);
  }
  current = row({ tvl: 14_708 });
  assert.equal((await at()).reason, "Pool TVL $14,708 is below the $15,000 minimum of the degen lane (the normal lane starts at minTvl $100,000).");
});

test("a failed read is 'not checked', never a refusal; the check itself costs one read and logs nothing", async () => {
  fail = true;
  const c = await previewDeploy({ pool_address: POOL, amountSol: 1 });
  fail = false;
  assert.equal(c.status, "unknown");
  assert.equal(deployCheckLine(c), "deploy_check: not checked (no fresh reading)");
  assert.match(deployCheckLine(null), /not checked/);
  current = row(); requests = 0;
  const lines = [], orig = [console.log, console.error];
  console.log = console.error = (...a) => lines.push(a.join(" "));
  try { await previewDeploy({ pool_address: POOL, amountSol: 1, solPriceUsd: 100 }); } finally { [console.log, console.error] = orig; }
  assert.equal(requests, 1); assert.deepEqual(lines, []);
  assert.equal((await previewDeploy({ pool_address: POOL, amountSol: 1, positions: null })).status, "unknown", "never throws");
});

test("all candidates share 4 s: parallel, both reads inside it, late or failed = no fresh reading", async () => {
  const list = Array.from({ length: 5 }, (_, i) => ({ pool: `${POOL.slice(0, -1)}${i + 2}`, name: `C${i}` }));
  const slow = globalThis.fetch;
  const at = async (ms, budgetMs) => {
    globalThis.fetch = async (url, init) => { await new Promise((r, no) => { const t = setTimeout(r, ms); init?.signal?.addEventListener("abort", () => { clearTimeout(t); no(new Error("aborted")); }); }); return slow(url); };
    const t0 = performance.now();
    const m = await previewDeploys(list, { amountSol: 1, positions: [], balanceSol: 9, solPriceUsd: 100 }, { budgetMs });
    return { m, took: performance.now() - t0 };
  };
  try {
    current = row(); day = null;
    const fine = await at(100, 1000);
    assert.ok(fine.took < 350, `parallel: ${fine.took}`); assert.ok([...fine.m.values()].every((c) => c.status === "ok"));
    current = row({ fee_active_tvl_ratio: 0.01 }); // under the floor: a second, 24h read — which does not fit
    for (const [ms, budget] of [[5000, 300], [200, 300]]) {
      const late = await at(ms, budget);
      assert.ok(late.took < 450, `${late.took}`);
      assert.deepEqual([...late.m.values()].map((c) => deployCheckLine(c)), list.map(() => "deploy_check: not checked (no fresh reading)"));
      const before = JSON.stringify([...late.m]);
      await new Promise((r) => setTimeout(r, 250));
      assert.equal(JSON.stringify([...late.m]), before, "a late answer changes nothing");
    }
    globalThis.fetch = () => new Promise(() => {}); // never answers, ignores the abort
    const t0 = performance.now(); await previewDeploys(list, { amountSol: 1 }, { budgetMs: 200 }); assert.ok(performance.now() - t0 < 350);
  } finally { globalThis.fetch = slow; current = row(); }
  assert.equal(DEPLOY_PREVIEW_BUDGET_MS, 4000);
});

test("a preview refusal is remembered for the same reasons, and only those, as a refused call; its decline is not", async () => {
  Object.assign(config.screening, S); setSolPriceUsd(100);
  const cases = { // row → is it a refusal the executor remembers?
    ok: [row(), null], tx: [row({ swap_count: 79 }), false], txPoolScope: [row({ swap_count: 79 }), true], /* token scope, no other pool noted: no mark (test/token-tx-floor.test.js) */ volume: [row({ volume: 100 }), true], fee: [row({ fee_active_tvl_ratio: 0.01 }), true], maxTvl: [row({ tvl: 900_000 }), true], binStep: [row({ dlmm_params: { bin_step: 50 } }), true],
    minTvl: [row({ tvl: 14_000 }), false], quote: [row({ token_y: { symbol: "USDC", address: "USDC" } }), false], volatility: [row({ volatility: null }), false], degenCap: [row({ tvl: 16_000, active_tvl: 16_000 }), true],
  };
  const shown = [{ pool: POOL, name: "X-SOL", mcap: 1, holders: 1 }];
  for (const [name, [r, marked]] of Object.entries(cases)) {
    current = r; day = row({ fee_active_tvl_ratio: 0.2 }); config.screening.txFloorScope = name === "txPoolScope" ? "pool" : "token";
    const price = name === "degenCap" ? 5000 : 100; setSolPriceUsd(price); // 2 % of $16,000 is under the minimum size
    _resetDeployRefusalsForTests();
    called = null; const res = await executeTool("deploy_position", { pool_address: POOL, pool_name: "X-SOL", amount_y: 1, bins_below: 62, bins_above: 0 });
    const byCall = deployRefusalOf(POOL)?.reason ?? null;
    _resetDeployRefusalsForTests();
    const checks = await previewDeploys(shown, { amountSol: 1, positions: [], balanceSol: 9, solPriceUsd: price });
    assert.equal(deployRefusalOf(POOL), null, "the preview itself marks nothing");
    markPreviewRefusals(shown, checks);
    assert.equal(deployRefusalOf(POOL)?.reason ?? null, byCall, name);
    assert.equal(byCall != null, marked === true, `${name}: ${res.reason}`);
    assert.deepEqual(previewRefusedPools(checks), marked != null ? [POOL] : [], name);
  }
  config.screening.sameTokenPoolPreference = "fee_rate"; markPreviewRefusals(shown, new Map([[POOL, { status: "refused", mark: {}, reason: "x" }]]));
  delete config.screening.sameTokenPoolPreference; _resetDeployRefusalsForTests(); current = row(); day = null;
  const decline = (over) => screeningOutcomeBookkeeping({ candidateFp: "F", passing: shown.map((pool) => ({ pool })), content: "⛔ NO DEPLOY", now: () => 5, ...over });
  assert.deepEqual([decline({}).declined, decline({}).verdictEntries.length], [{ fp: "F", at: 5 }, 1]);
  const d = decline({ refusedPools: [POOL], candidateFp: "F|x" });
  assert.deepEqual([d.declined, d.verdictEntries, d.decision.type], [{ fp: "F|x", at: 5 }, [], "no_deploy"], "no verdict on a pool the model did not judge");
  assert.equal(decline({ refusedPools: [POOL], noToolFallback: true }).declined, "keep");
  // a skipped cycle renews a mark only once it has run out
  current = row({ volume: 100 });
  const checks = await previewDeploys(shown, { amountSol: 1, positions: [], balanceSol: 9, solPriceUsd: 100 });
  markPreviewRefusals(shown, checks); const at = deployRefusalOf(POOL).at;
  await new Promise((r) => setTimeout(r, 5));
  markPreviewRefusals(shown, checks, { onlyExpired: true }); assert.equal(deployRefusalOf(POOL).at, at);
  markPreviewRefusals(shown, checks); assert.ok(deployRefusalOf(POOL).at > at);
  _resetDeployRefusalsForTests(); current = row();
  const src = fs.readFileSync(path.join(ROOT, "index.js"), "utf8");
  assert.match(src, /if \(!deployAttempted && !noToolFallback\) markPreviewRefusals\(passing\.map\(\(c\) => c\.pool\), checks\);/);
});

test("a chat deploy without a shown candidate states no volatility, so strategy dynamic resolves as before", async () => {
  Object.assign(config.screening, S); current = row({ volatility: 9 }); setSolPriceUsd(100);
  const run = async (poolFacts) => { called = null; await executeTool("deploy_position", { pool_address: POOL, amount_y: 1, bins_below: 62, bins_above: 0, strategy: "dynamic" }, { modelCall: { poolFacts } }); return called; };
  const chat = await run(null);
  assert.equal(chat.volatility, undefined); assert.deepEqual([chat.bin_step, chat.fee_tvl_ratio, chat.organic_score], [100, 0.4, 81]);
  assert.equal((await run(factsOfCandidate({ volatility: 2.4 }))).volatility, 2.4);
  current = row();
});

test("facts: the caller's value stays, then the shown candidate's, then the pool read's", () => {
  assert.deepEqual(fillDeployFacts({ volatility: 9 }, { volatility: 2, bin_step: 100, organic_score: null }), { volatility: 9, bin_step: 100 });
  assert.equal(factsOfCandidate(undefined), null);
});

test("deploys against 3ce3f40: the same arguments and refusals, with and without a model's copies", () => {
  const BASE = "3ce3f40";
  const git = (args) => execFileSync("git", ["-C", ROOT, ...args], { maxBuffer: 1 << 30, stdio: ["ignore", "pipe", "pipe"] });
  const base = path.join(TMP, "base");
  fs.mkdirSync(base);
  execFileSync("tar", ["-x", "-C", base], { input: git(["archive", "--format=tar", BASE]) });
  fs.symlinkSync(fs.realpathSync(path.join(ROOT, "node_modules")), path.join(base, "node_modules"));
  const cases = Array.from({ length: 600 }, () => {
    const tvl = pick([9_000, 14_000, 40_000, 100_000, 300_000, 900_000]);
    const r = row({ tvl, active_tvl: tvl, volume: tvl, swap_count: pick([30, 600, 600]), fee_active_tvl_ratio: 0.4, volatility: pick([0.7, 2.123456, 4.9]), pool_price_change_pct: pick([-5, 3, 40]), dlmm_params: { bin_step: pick([80, 100, 125, 200]) } });
    const c = condensePool(r);
    return {
      row: r, solPrice: pick([100, 1000]), facts: factsOfCandidate(c),
      screening: { ...S, degenLaneMode: pick(["enforce", "off"]), scoutTierEnabled: rnd() < 0.2 },
      args: { pool_address: POOL, pool_name: "X-SOL", amount_y: pick([0.4, 1, 5]), strategy: pick([undefined, "spot", "dynamic"]), bins_below: 60, bins_above: 0, ...(rnd() < 0.3 ? { conviction: "low" } : {}) },
    };
  });
  const run = (root, viaModel, name) => {
    const dir = fs.mkdtempSync(path.join(TMP, "data-")), inp = path.join(dir, "in.json"), out = path.join(dir, "out.json");
    fs.writeFileSync(inp, JSON.stringify({ cases, viaModel }));
    execFileSync(process.execPath, [path.join(ROOT, "test/deploy-facts-driver.js"), root, inp, out], { env: { ...process.env, MERIDIAN_DATA_DIR: dir }, stdio: ["ignore", "ignore", "pipe"] });
    assert.ok(fs.existsSync(out), name);
    return JSON.parse(fs.readFileSync(out, "utf8"));
  };
  const before = run(base, false, "base"), direct = run(ROOT, false, "direct"), model = run(ROOT, true, "model");
  // Two refusals name the limit in force now; everything else is equal to the character.
  const text = (o) => (o.reason ? { ...o, reason: o.reason.replace(/^Pool TVL \$([\d,]+) is below the \$15,000 minimum of the degen lane.*$/, (_, n) => `Pool TVL $${n.replace(/,/g, "")} is below configured minTvl $100000.`).replace(/ \(2 is the minimum over the 1h window.*$/, "") } : o);
  assert.deepEqual(direct.map(text), before, "a caller that passes the figures itself");
  assert.deepEqual(model.map(text), before, "a model that cannot pass them");
  assert.ok(before.filter((o) => o.args).length > 60 && before.filter((o) => o.reason).length > 60);
});
