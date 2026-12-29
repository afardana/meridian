// The trades-per-minute floor judged on the token (same-token-pool.js, txFloorScope, 2026-12-29): the 5 %
// pool of 2027-SOL was dropped at 0.48 swaps a minute while the token traded 4.56 and its fees / TVL were the
// same as the 1 % pool's. Scope "pool" equals the commit before it.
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
const BASE = "1682bf6";
const SOL = "So11111111111111111111111111111111111111112";
const P = await import("../same-token-pool.js");
const { config, reloadScreeningThresholds } = await import("../config.js");
const scr = await import("../tools/screening.js");
const { executeTool, previewDeploy, txFloorDecision, _setToolForTests } = await import("../tools/executor.js");
const { deployCheckLine } = await import("../deploy-check.js");
const { setSolPriceUsd } = await import("../sol-price.js");
const { buildSystemPrompt } = await import("../prompt.js");
const { recordPoolDeploy, isPoolOnCooldown } = await import("../pool-memory.js");

const SC = {
  timeframe: "1h", minTvl: 100_000, maxTvl: 800_000, minBinStep: 80, maxBinStep: 125, minVolumeTvlRatio: 0.05, minFeeActiveTvlRatio: 0.05, minTxPerMin: 5,
  scoutTierEnabled: false, rankAdmitCount: 5, degenLaneMode: "enforce", degenMinTvlUsd: 15_000, degenMaxPoolSharePct: 2, topPerformersEnabled: false, rankSteadyEnvelopeEnabled: false,
  avoidPvpSymbols: false, pumpGateMode: "off", reentryGateMode: "off", postStopCooldownMode: "off", runupEntryMode: "off", sameTokenPoolPreference: "fee_pct", txFloorScope: "token",
};
const cand = (name, mint, fee_pct, tx, over = {}) => ({ name, pool: `${name}pool`, fee_pct, tvl: 200_000, holders: 1000, mcap: 1e6, bin_step: 100, volume_tvl_ratio: 1, tx_per_min: tx, fee_active_tvl_ratio: 1, base: { mint, symbol: "T" }, quote: { mint: SOL, symbol: "SOL" }, ...over });
const admit = (pools, over = {}, opts = {}) => scr.admitByFeeRate(pools, { screening: { ...SC, ...over }, ...opts });
const names = (r) => r.admitted.map((x) => x.name);

// ── the operator's case, through the real fetch, choice and deploy check ─────────────────────
const [P5, P2, P1, USDC_POOL] = Array.from({ length: 4 }, () => Keypair.generate().publicKey.toString());
const MINT = Keypair.generate().publicKey.toString();
const row = (address, fee_pct, tvl, txPerMin, bin_step, over = {}) => ({
  pool_address: address, name: "2027-SOL", pool_type: "dlmm", fee_pct, token_x: { symbol: "2027", address: MINT, market_cap: 1e6 }, token_y: { symbol: "SOL", address: SOL },
  tvl, active_tvl: tvl, volume: (tvl * 0.0106) / (fee_pct / 100), fee_active_tvl_ratio: 1.06, swap_count: Math.round(txPerMin * 60), base_token_holders: 1500, volatility: 2.1, dlmm_params: { bin_step }, ...over,
});
const live = () => [row(P5, 5, 17_900, 0.4834, 100), row(P2, 2, 52_000, 1.3834, 100), row(P1, 1, 17_300, 2.7, 80)];
let universe = live();
const realFetch = globalThis.fetch;
globalThis.fetch = async (url) => {
  const u = decodeURIComponent(String(url));
  if (!u.includes("pool-discovery-api")) throw new Error("no network in tests");
  const one = [P5, P2, P1, USDC_POOL].find((a) => u.includes(a));
  const data = one ? universe.filter((r) => r.pool_address === one) : universe;
  return { ok: true, status: 200, statusText: "OK", headers: new Headers(), json: async () => ({ data: structuredClone(data), total: data.length }) };
};
const logs = [];
const orig = { log: console.log, error: console.error };
console.log = console.error = (...a) => logs.push(a.join(" "));
let called = null;
const restore = _setToolForTests("deploy_position", async (a) => { called = a; return { success: true, dry_run: true }; });
after(() => { restore?.(); globalThis.fetch = realFetch; Object.assign(console, orig); });
beforeEach(() => {
  Object.assign(config.screening, SC);
  Object.assign(config.management, { deployAmountSol: 0.4 });
  config.risk.maxDeployAmount = 50; config.risk.maxPositions = 3;
  P._resetDeployRefusalsForTests(); P._resetTokenTxForTests();
  universe = live(); setSolPriceUsd(100); logs.length = 0; called = null;
});
const deploy = (pool_address) => executeTool("deploy_position", { pool_address, pool_name: "2027-SOL", amount_y: 1, bins_below: 62, bins_above: 0 });
const preview = (pool_address) => previewDeploy({ pool_address, pool_name: "2027-SOL", amountSol: 1, positions: [], balanceSol: 9, solPriceUsd: 100 });

test("2027-SOL: the 5 % pool is admitted on the token's trades, and the deploy check agrees", async () => {
  const r = await scr.getTopCandidates({ limit: 5 });
  assert.deepEqual(r.candidates.map((c) => [c.pool, c.fee_pct]), [[P5, 5]]);
  assert.deepEqual(r.candidates[0]._tokenTx, { own: 0.48, token: 4.56, pools: 3, min: 2 });
  assert.equal(P.poolChoiceLine(r.candidates[0]), "pool choice: 5 % fee tier chosen over 2 other pool(s) of this token (fee tiers 2 %, 1 %); tx/min 0.48 here, 4.56 token ≥ 2");
  assert.equal(logs.filter((l) => l.includes("[POOL_FEE_PREF] 2027-SOL: the 5 % pool passes on the token's 4.56 tx/min (its own 0.48)")).length, 1);
  const check = await preview(P5);
  assert.match(deployCheckLine(check), /OK \| TVL \$17,900 ≥ \$15,000 \| tx\/min 0\.48 here, 4\.56 token ≥ 2 \|/);
  await deploy(P5);
  assert.equal(called?.pool_address, P5);
  await scr.getTopCandidates({ limit: 5 });
  assert.equal(logs.filter((l) => l.includes("[POOL_FEE_PREF] 2027-SOL: the 5 % pool passes")).length, 1, "the poll does not repeat it");
});

test("the same case in scope pool: the 1 % pool, and the 5 % one is refused at deploy", async () => {
  config.screening.txFloorScope = "pool";
  const r = await scr.getTopCandidates({ limit: 5 });
  assert.deepEqual(r.candidates.map((c) => c.pool), [P1]);
  assert.equal("_tokenTx" in r.candidates[0], false);
  assert.deepEqual(r.all_filtered.map((f) => f.reason).sort(), ["tx/min 0.48 < 2", "tx/min 1.38 < 2"]);
  assert.match((await deploy(P5)).reason, /^Pool tx\/min 0\.48 is below minTxPerMin 2\. \(2 is/);
  assert.ok(P.deployRefusalOf(P5), "marked as before");
});

test("deploy check without a fresh note keeps the floor per pool", async () => {
  assert.match((await deploy(P5)).reason, /Pool tx\/min 0\.48 is below minTxPerMin 2/, "restart, nothing noted");
  assert.equal(P.deployRefusalOf(P5), null, "nothing known of the token's other pools: no mark that would favour them");
  await scr.getTopCandidates({ limit: 5 });
  assert.equal((await preview(P5)).status, "ok");
  mock.timers.enable({ apis: ["Date"], now: Date.now() + P.TOKEN_TX_TTL_MS + 1000 });
  try { assert.match((await preview(P5)).reason, /Pool tx\/min 0\.48 is below/, "too old"); } finally { mock.timers.reset(); }
  config.screening.timeframe = "30m";
  assert.equal(P.notedTokenTx({ mint: MINT, pool: P5, own: 0.48, screening: config.screening }).known, false, "another window");
});

test("the check adds the pool's own fresh reading; a token gone quiet is refused without marking a pool", async () => {
  await scr.getTopCandidates({ limit: 5 });
  universe[2].swap_count = 6; // the 1 % pool stops: its own share of the noted figure must not vouch for it
  const c = await preview(P1);
  assert.equal(c.status, "refused");
  assert.match(c.reason, /^Pool tx\/min 0\.10, 1\.96 over the token's 3 pools, is below minTxPerMin 2\./);
  assert.equal(c.mark, undefined);
  assert.equal((await deploy(P1)).reason, c.reason);
  assert.equal(P.deployRefusalOf(P1), null);
  universe[0].swap_count = null;
  assert.match((await preview(P5)).reason, /^Pool tx\/min (unknown|0\.00) is below minTxPerMin 2\./, "no reading of its own is never vouched for");
});

test("a pool needs 0.2 a minute of its own before its siblings count", async () => {
  universe[0].swap_count = 1; // the review's case: $17.9k TVL, one swap an hour
  const r = await scr.getTopCandidates({ limit: 5 });
  assert.deepEqual(r.candidates.map((c) => c.pool), [P2]);
  assert.ok(r.all_filtered.some((f) => f.reason === "tx/min 0.02 here, 4.1 token: under the 0.2 a pool needs itself"), JSON.stringify(r.all_filtered.map((f) => f.reason)));
  const c = await preview(P5);
  assert.match(c.reason, /^Pool tx\/min 0\.02 is below minTxPerMin 2, and under the 0\.2 a pool needs itself before the token's 4\.10 counts\./);
  assert.ok(c.mark, "its own fault: the token's other pools go first");
  // 11 and 12 swaps an hour, 5 and 6 of a token half an hour old: admission and check agree
  for (const [swaps, ageMin, ok] of [[0, null, false], [11, null, false], [12, null, true], [5, 30, false], [6, 30, true], [8, 41, true], [7, 41, false]]) {
    universe = live().map((p) => ({ ...p, token_x: { ...p.token_x, ...(ageMin ? { created_at: Date.now() - ageMin * 60_000 } : {}) } }));
    universe[0].swap_count = swaps;
    const chosen = (await scr.getTopCandidates({ limit: 5 })).candidates[0].pool;
    assert.equal(chosen, ok ? P5 : P2, `${swaps} swaps, ${ageMin} min`);
    assert.equal((await preview(P5)).status, ok ? "ok" : "refused", `${swaps} swaps, ${ageMin} min`);
  }
  // a wash-traded sibling does not carry a dead pool, whatever its figure
  for (const own of [0, 0.017, 0.19]) assert.deepEqual(names(admit([cand("dead", "M", 5, own), cand("wash", "M", 1, 500)])), ["wash"]);
});

test("a failed search page between admission and deploy keeps the noted readings; they last 15 minutes", async () => {
  const at = Date.now(), all = live();
  await scr.getTopCandidates({ limit: 5 });
  mock.timers.enable({ apis: ["Date"], now: at + 5 * 60_000 });
  try {
    universe = []; await scr.getTopCandidates({ limit: 5 }); // every page failed
    universe = [all[0]]; await scr.getTopCandidates({ limit: 5 }); // only the page with the 5 % pool answered
    universe = all;
    assert.equal((await preview(P5)).readings.tokenTxPerMin.toFixed(2), "4.56");
    mock.timers.setTime(at + 11 * 60_000);
    await deploy(P5);
    assert.equal(called?.pool_address, P5, "T+11 min");
    mock.timers.setTime(at + 15 * 60_000 + 1000); // the siblings' readings have run out, the pool's own has not
    const gone = await preview(P5);
    assert.match(gone.reason, /^Pool tx\/min 0\.48 is below minTxPerMin 2\./);
    assert.equal(gone.mark, undefined, "only its own reading is known: no mark either");
  } finally { mock.timers.reset(); }
  assert.ok(P.TOKEN_TX_TTL_MS >= P.ELIGIBLE_POOLS_TTL_MS);
  P._resetTokenTxForTests();
  const notes = (min, tx) => P.noteTokenTx(new Map([["M", new Map([["a", tx]])]]), "1h", min * 60_000), read = (min) => P.notedTokenTx({ mint: "M", pool: "b", own: 1, screening: SC }, min * 60_000).figure?.token;
  notes(0, 3); notes(10, 5); P.noteTokenTx(new Map(), "1h", 11 * 60_000); P.noteTokenTx(null, "1h", 11 * 60_000);
  assert.deepEqual([read(11), read(25), read(26)], [6, 6, undefined], "the newer reading, with its own age");
});

test("pool cooldown and a deploy refusal act as before: the token goes to its next pool", async () => {
  P.noteDeployRefusal({ name: "2027-SOL", pool: P5, mint: MINT, feePct: 5, reason: "r" });
  assert.deepEqual((await scr.getTopCandidates({ limit: 5 })).candidates.map((c) => c.pool), [P2]);
  P._resetDeployRefusalsForTests();
  recordPoolDeploy(P5, { pool_name: "2027-SOL", base_mint: null, pnl_pct: 0.1, close_reason: "Low yield: test", exit_family: "low_yield", closed_at: new Date().toISOString() });
  assert.equal(isPoolOnCooldown(P5), true);
  const r = await scr.getTopCandidates({ limit: 5 });
  assert.deepEqual(r.candidates.map((c) => c.pool), [P2]);
  assert.equal(r.candidates[0]._tokenTx.token, 4.56, "the cooling pool still counts as trading");
});

// ── the pure part ────────────────────────────────────────────────────────────────────────────
test("every other gate stays per pool", () => {
  const two = (over) => names(admit([cand("hi", "M", 5, 0.5, over), cand("lo", "M", 1, 3)]))[0];
  assert.equal(two({}), "hi");
  for (const over of [{ volume_tvl_ratio: 0.01 }, { tvl: 14_000 }, { tvl: 9_000 }, { bin_step: 50 }, { critical_warnings: true }, { holders: 10 }, { price_change_pct: -25 }]) assert.equal(two(over), "lo", JSON.stringify(over));
});

test("what counts: same mint (not symbol), SOL quote, over the rug floor, same window, each pool once", () => {
  const lone = (other) => names(admit([cand("hi", "M", 5, 0.5), other])).includes("hi");
  assert.equal(lone(cand("lo", "M", 1, 3)), true);
  assert.equal(lone(cand("lo", "OTHER", 1, 3)), false, "same symbol, another mint");
  assert.equal(lone(cand("lo", "M", 1, 3, { quote: { mint: "USDC", symbol: "USDC" } })), false);
  assert.equal(lone(cand("lo", "M", 1, 300, { tvl: 480 })), false);
  assert.equal(lone(cand("lo", "M", 1, 300, { metrics_window: "24h" })), false);
  assert.equal(lone(cand("hi", "M", 5, 1.9)), false, "a second row of the same pool");
  assert.equal(lone(cand("lo", "M", 1, null, { swap_count: 60, rate_minutes: 30 })), true, "a young token over its own age: 2 a minute");
  assert.equal(lone(cand("lo", "M", 1, null, { swap_count: 60 })), false, "1 a minute over the hour");
  assert.equal(names(admit([cand("hi", "M", 5, 0.5, { metrics_window: "24h" }), cand("lo", "M", 1, 3)]))[0], "lo", "a 24h row is not vouched for");
  // a pool the safety gates removed still counts when the caller hands over the universe
  const hi = cand("hi", "M", 5, 0.5), held = cand("held", "M", 1, 3);
  assert.deepEqual(names(admit([hi], {}, { tokenTx: scr.tokenTxReadings([hi, held], SC) })), ["hi"]);
  assert.deepEqual(names(admit([hi])), []);
});

test("missing, zero, NaN and negative readings; the sum exactly at the floor", () => {
  for (const tx of [null, undefined, NaN, "x"]) {
    const r = admit([cand("hi", "M", 5, tx), cand("lo", "M", 1, 3)]);
    assert.deepEqual(names(r), ["lo"], String(tx)); assert.match(r.rejected[0].reason, /tx\/min unknown < 2/);
    assert.deepEqual(names(admit([cand("hi", "M", 5, 1.9), cand("lo", "M", 1, tx)])), [], `${tx} adds nothing`);
  }
  assert.equal(names(admit([cand("hi", "M", 5, 0), cand("lo", "M", 1, 3)]))[0], "lo", "nobody trades in it");
  assert.deepEqual(names(admit([cand("hi", "M", 5, 1.9), cand("lo", "M", 1, -5), cand("lo2", "M", 1, 0.05)])), []);
  assert.equal(names(admit([cand("a", "M", 5, 0.66), cand("b", "M", 2, 0.67), cand("c", "M", 1, 0.67)]))[0], "a");
  const under = admit([cand("a", "M", 5, 0.5), cand("b", "M", 1, 1)]);
  assert.deepEqual(under.rejected.map((x) => x.reason), ["tx/min 0.5 here, 1.5 token < 2", "tx/min 1 here, 1.5 token < 2"]);
  assert.equal(P.poolChoiceLine({ fee_pct: 5, _tokenTx: { own: 0.5, token: 3, pools: 2, min: 2 } }), "pool choice: 5 % fee tier; tx/min 0.5 here, 3 token ≥ 2");
});

test("txFloorDecision: a held position and a caller without a token figure are as before", () => {
  const t = { own: 0.5, token: 3, pools: 2 };
  assert.deepEqual(txFloorDecision(0.5, 2, { tokenTx: t }), { pass: true, exempt: false, viaToken: true });
  assert.deepEqual(txFloorDecision(2.5, 2, { tokenTx: t }), { pass: true, exempt: false });
  assert.deepEqual(txFloorDecision(0.5, 2, { existingPosition: true, tokenTx: t }), { pass: true, exempt: true });
  assert.equal(txFloorDecision(0.5, 2).pass, false);
});

test("scope pool equals the base commit on random universes; one pool per token is the same in both", async (t) => {
  let tar;
  try { tar = execFileSync("git", ["archive", BASE], { cwd: ROOT, maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "ignore"] }); } catch { t.skip(`base commit ${BASE} not available`); return; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "token-tx-base-"));
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  execFileSync("tar", ["-x", "-C", dir], { input: tar });
  let nm = ROOT; while (!fs.existsSync(path.join(nm, "node_modules"))) nm = path.dirname(nm);
  fs.symlinkSync(fs.realpathSync(path.join(nm, "node_modules")), path.join(dir, "node_modules"));
  const base = await import(path.join(dir, "tools/screening.js"));
  let seed = 23; const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const pick = (a) => a[Math.floor(rnd() * a.length)];
  let changed = 0;
  for (let i = 0; i < 1500; i++) {
    const single = i % 3 === 0;
    const u = Array.from({ length: 1 + Math.floor(rnd() * 12) }, (_, k) => cand(`P${k}`, single ? `m${k}` : rnd() < 0.05 ? undefined : `m${Math.floor(rnd() * 5)}`, pick([1, 2, 5, undefined]), pick([null, NaN, 0, rnd() * 3, rnd() * 3, rnd() * 3, rnd() * 9]), {
      tvl: Math.round(5_000 + rnd() * 200_000), swap_count: pick([null, 30, 90, 400]), rate_minutes: rnd() < 0.1 ? 30 : undefined, metrics_window: pick([undefined, "1h", "24h"]),
      quote: rnd() < 0.1 ? { mint: "USDC", symbol: "USDC" } : { mint: SOL, symbol: "SOL" }, fee_active_tvl_ratio: rnd() * 2,
    }));
    const cfg = { ...SC, scoutTierEnabled: rnd() < 0.5, rankAdmitCount: 1 + Math.floor(rnd() * 6), degenLaneMode: pick(["off", "shadow", "enforce"]), sameTokenPoolPreference: pick(["fee_pct", "fee_rate"]) };
    const b = base.admitByFeeRate(structuredClone(u), { screening: cfg });
    assert.deepEqual(scr.admitByFeeRate(structuredClone(u), { screening: { ...cfg, txFloorScope: "pool" } }), b);
    const tok = scr.admitByFeeRate(structuredClone(u), { screening: cfg });
    if (single) assert.deepEqual(tok, b);
    else if (JSON.stringify(names(tok)) !== JSON.stringify(names(b))) changed++;
    // whatever passes alone still passes: a token admitted before is not lost before the cut
    const all = { ...cfg, rankAdmitCount: 99 }, mints = (r) => new Set(r.admitted.map((a) => a.pool.base.mint ?? a.name));
    const now = mints(scr.admitByFeeRate(structuredClone(u), { screening: all }));
    for (const m of mints(base.admitByFeeRate(structuredClone(u), { screening: all }))) assert.ok(now.has(m));
  }
  assert.ok(changed > 100, `the scope matters in this sample (${changed})`);
});

test("setting: default, unknown value, reload, update_config, prompts", async () => {
  assert.equal(P.txFloorScope({}), "token");
  assert.equal(P.txFloorScope({ txFloorScope: "POOL" }), "token");
  reloadScreeningThresholds({ txFloorScope: "pool" });
  assert.equal(config.screening.txFloorScope, "pool");
  reloadScreeningThresholds({ minHolders: 500 });
  assert.equal(config.screening.txFloorScope, "pool", "an unrelated override leaves it");
  assert.equal((await executeTool("update_config", { changes: { txFloorScope: "all" } })).success, false);
  assert.equal((await executeTool("update_config", { changes: { txFloorScope: "token" } })).success, true);
  assert.equal(config.screening.txFloorScope, "token");
  for (const role of ["SCREENER", "MANAGER", "GENERAL"]) assert.ok(!buildSystemPrompt(role, {}, []).includes("txFloorScope"));
});
