// Degen lane (tvl-lane.js, 2026-12-27): lane stamp, settings, admission, executor, grace helper,
// Telegram / row / record fields, briefing and grader split. The whole-tree "off = byte-identical"
// differentials are the existing *-driver.js ones (they run this tree with degenLaneMode=off
// against older trees); the admission one against the pre-lane commit is here.
process.env.OPENAI_API_KEY = "mock-key";
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";
delete process.env.TELEGRAM_BOT_TOKEN;

import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BASE = "6350976"; // origin/experimental before the lane
const SOL = "So11111111111111111111111111111111111111112";

const L = await import("../tvl-lane.js");
const { config, reloadScreeningThresholds } = await import("../config.js");
const S = await import("../state.js");
const { graceWindow, profitGraceMinutes } = await import("../grace-release-shadow.js");
const { profitGraceActive } = await import("../hold-take-profit.js");
const scr = await import("../tools/screening.js");
const ex = await import("../tools/executor.js");
const { buildPerfRecord } = await import("../perf-record.js");
const { tagPair } = await import("../owner-tag.js");
const { laneSplitLine } = await import("../briefing.js");
const { buildScreeningFunnel } = await import("../screening-funnel.js");
const { buildSystemPrompt } = await import("../prompt.js");
await S.ensureStateInitialized();

const logs = [];
const orig = { log: console.log, error: console.error };
console.log = (...a) => logs.push(a.join(" "));
console.error = (...a) => logs.push(a.join(" "));
after(() => Object.assign(console, orig));
const logged = (re) => logs.filter((l) => re.test(l));

const DEF = { minTvl: 100_000, degenLaneMode: "shadow", degenMinTvlUsd: 15_000, degenMaxPoolSharePct: 2, scoutTierEnabled: false };
beforeEach(() => {
  Object.assign(config.screening, DEF);
  config.management.degenGraceMinutes = 30;
  config.management.adoptedProfitGraceMinutes = 60;
  config.management.harvestStraddleGraceMinutes = 60;
  logs.length = 0;
});

// ── settings + lane ──────────────────────────────────────────────────────────────────────────
test("lane by entry TVL: band edges, unknown, off, inert", () => {
  const c = { minTvl: 100_000, degenLaneMode: "shadow" };
  for (const [tvl, lane] of [[9_999, null], [14_999, null], [15_000, "degen"], [99_999, "degen"], [100_000, "normal"], [5e6, "normal"], [null, null], [undefined, null], ["x", null], [NaN, null]]) {
    assert.equal(L.tvlLaneOf(tvl, c), lane, String(tvl));
    assert.equal(L.tvlLaneOf(tvl, { ...c, degenLaneMode: "off" }), null);
  }
  for (const [bad, re] of [[9_999, /rug floor/], [100_000, /not under minTvl/], ["abc", /not a number/], [null, /not a number/]]) {
    const warns = [];
    const cfg = L.degenLaneConfig({ minTvl: 100_000, degenLaneMode: "enforce", degenMinTvlUsd: bad }, { warn: (m) => warns.push(m) });
    assert.equal(cfg.mode, "off"); assert.equal(cfg.inert, true); assert.equal(cfg.configuredMode, "enforce");
    assert.match(cfg.inertReason, re); assert.equal(warns.length, 1);
    L.degenLaneConfig({ minTvl: 100_000, degenLaneMode: "enforce", degenMinTvlUsd: bad }, { warn: (m) => warns.push(m) });
    assert.equal(warns.length, 1, "one warning per cause");
    assert.equal(L.tvlLaneOf(50_000, { minTvl: 100_000, degenLaneMode: "enforce", degenMinTvlUsd: bad }), null);
  }
  assert.equal(L.degenLaneConfig({}).mode, "shadow");
  assert.equal(L.degenLaneConfig({ degenLaneMode: "ENFORCE" }).mode, "shadow", "a typo never enforces");
  assert.equal(L.degenLaneConfig({ degenMaxPoolSharePct: 50 }, { warn: null }).sharePct, 2);
  assert.equal(L.DEGEN_DEFAULT_GRACE_MIN, 5);
});

test("config: the management mirror follows the effective screening mode, copies carry it, reload reads the keys", () => {
  config.screening.degenLaneMode = "enforce";
  assert.equal(config.management.degenLaneMode, "enforce");
  assert.equal({ ...config.management }.degenLaneMode, "enforce");
  config.screening.degenMinTvlUsd = 200_000;
  assert.equal(config.management.degenLaneMode, "off", "inert reads as off");
  config.management.degenLaneMode = "shadow"; // ignored
  assert.equal(config.management.degenLaneMode, "off");
  reloadScreeningThresholds({ degenLaneMode: "off", degenMinTvlUsd: 20_000, degenMaxPoolSharePct: 3, degenGraceMinutes: 12 });
  assert.deepEqual([config.screening.degenLaneMode, config.screening.degenMinTvlUsd, config.screening.degenMaxPoolSharePct, config.management.degenGraceMinutes], ["off", 20_000, 3, 12]);
});

test("update_config validates the four keys", async () => {
  const set = (changes) => ex.executeTool("update_config", { changes });
  for (const [k, bad] of [["degenLaneMode", "on"], ["degenLaneMode", "ENFORCE"], ["degenMinTvlUsd", 9_999], ["degenMinTvlUsd", 100_000], ["degenMinTvlUsd", "x"], ["degenMaxPoolSharePct", 0], ["degenMaxPoolSharePct", 21], ["degenGraceMinutes", 0], ["degenGraceMinutes", null]]) {
    const r = await set({ [k]: bad });
    assert.equal(r.success, false, `${k}=${bad}`);
  }
  assert.equal((await set({ degenLaneMode: "enforce", degenMinTvlUsd: "20000", degenMaxPoolSharePct: 1.5, degenGraceMinutes: 10 })).success, true);
  assert.deepEqual([config.screening.degenLaneMode, config.screening.degenMinTvlUsd, config.screening.degenMaxPoolSharePct, config.management.degenGraceMinutes], ["enforce", 20_000, 1.5, 10]);
});

// ── admission ────────────────────────────────────────────────────────────────────────────────
const SC = { timeframe: "1h", minTvl: 100_000, minBinStep: 80, maxBinStep: 125, minVolumeTvlRatio: 0.05, minTxPerMin: 2, scoutTierEnabled: false, rankAdmitCount: 5 };
const pool = (name, tvl, fee, over = {}) => ({ name, pool: `${name}pool`, tvl, holders: 1000, mcap: 1e6, bin_step: 100, volume_tvl_ratio: 1, tx_per_min: 10, fee_active_tvl_ratio: fee, base: { mint: `${name}mint` }, quote: { mint: SOL, symbol: "SOL" }, ...over });
const names = (r) => r.admitted.map((x) => x.name);

test("admission: shadow rejects as today and lists would-admits; enforce admits after normal and before scouts; off is silent", () => {
  const pools = [pool("D1", 15_000, 5), pool("D2", 99_999, 9), pool("N", 100_000, 0.1), pool("LOW", 14_999, 50), pool("RUG", 9_999, 90), pool("SLOW", 50_000, 9, { tx_per_min: 0.5 })];
  const sh = scr.admitByFeeRate(pools, { screening: { ...SC, degenLaneMode: "shadow" } });
  assert.deepEqual(names(sh), ["N"]);
  assert.match(sh.rejected.find((r) => r.name === "D1").reason, /TVL \$15000 below minTvl/);
  assert.deepEqual(sh.degenWouldAdmit.map((w) => w.name), ["D2", "D1"], "SLOW fails the velocity gate, LOW is under the band");
  const off = scr.admitByFeeRate(pools, { screening: { ...SC, degenLaneMode: "off" } });
  assert.deepEqual(names(off), ["N"]); assert.equal(off.degenWouldAdmit, undefined);
  assert.deepEqual(off.rejected, sh.rejected);
  const en = scr.admitByFeeRate(pools, { screening: { ...SC, degenLaneMode: "enforce" } });
  assert.deepEqual(names(en), ["N", "D2", "D1"]);
  assert.deepEqual(en.admitted.map((x) => x.degen === true), [false, true, true]);
  assert.match(en.rejected.find((r) => r.name === "SLOW").reason, /tx\/min/);
  assert.match(en.rejected.find((r) => r.name === "RUG").reason, /rug floor/);
  // scouts on: degen first inside its band, scouts under it
  const sc = scr.admitByFeeRate(pools, { screening: { ...SC, degenLaneMode: "enforce", scoutTierEnabled: true } });
  assert.deepEqual(names(sc), ["N", "D2", "D1", "LOW"]);
  assert.deepEqual(sc.admitted.map((x) => x.scout), [false, false, false, true]);
  // one pool per base token; free slots only
  const twin = scr.admitByFeeRate([pool("N", 200_000, 1), pool("T", 50_000, 9, { base: { mint: "Nmint" } })], { screening: { ...SC, degenLaneMode: "enforce" } });
  assert.deepEqual(names(twin), ["N"]);
  const full = scr.admitByFeeRate(pools, { screening: { ...SC, degenLaneMode: "shadow" }, limit: 1 });
  assert.equal(full.degenWouldAdmit, undefined);
});

test("admission in mode off equals the pre-lane commit on random universes", async (t) => {
  let tar;
  try { tar = execFileSync("git", ["archive", BASE], { cwd: ROOT, maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "ignore"] }); } catch { t.skip(`base commit ${BASE} not available`); return; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "degen-base-"));
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  execFileSync("tar", ["-x", "-C", dir], { input: tar });
  let nm = ROOT; while (!fs.existsSync(path.join(nm, "node_modules"))) nm = path.dirname(nm);
  fs.symlinkSync(fs.realpathSync(path.join(nm, "node_modules")), path.join(dir, "node_modules"));
  const base = await import(path.join(dir, "tools/screening.js"));
  let seed = 7; const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  for (let i = 0; i < 300; i++) {
    const u = Array.from({ length: 12 }, (_, k) => pool(`P${k}`, Math.round(5_000 + rnd() * 200_000), rnd() * 5, { tx_per_min: rnd() * 6, bin_step: rnd() < 0.1 ? 20 : 100, base: { mint: `m${Math.floor(rnd() * 8)}` } }));
    const cfg = { ...SC, scoutTierEnabled: rnd() < 0.5, rankAdmitCount: 1 + Math.floor(rnd() * 6), sameTokenPoolPreference: "fee_rate", txFloorScope: "pool" }; // fee_pct (2026-12-28) and the token scope (12-29) postdate the base
    assert.deepEqual(scr.admitByFeeRate(u, { screening: { ...cfg, degenLaneMode: "off" } }), base.admitByFeeRate(u, { screening: cfg }));
    const { degenWouldAdmit, ...shadow } = scr.admitByFeeRate(u, { screening: { ...cfg, degenLaneMode: "shadow" } }); // eslint-disable-line no-unused-vars
    assert.deepEqual(shadow, base.admitByFeeRate(u, { screening: cfg }), "shadow admits and rejects the same");
  }
});

// ── executor ─────────────────────────────────────────────────────────────────────────────────
test("tvlFloorDecision: the degen flag, its precedence over scouts, held positions unchanged", () => {
  assert.deepEqual(ex.tvlFloorDecision(50_000, 100_000, { degenLane: true, scoutTierEnabled: true }), { pass: true, scout: false, exempt: false, degen: true });
  assert.deepEqual(ex.tvlFloorDecision(200_000, 100_000, { degenLane: true }), { pass: true, scout: false, exempt: false });
  assert.deepEqual(ex.tvlFloorDecision(50_000, 100_000, { existingPosition: true, degenLane: true }), { pass: true, scout: false, exempt: true });
});

test("deploy_position: the floor holds in off / shadow, the band passes it in enforce", async () => {
  const real = globalThis.fetch;
  const POOL = "ATe287quS14THv5SjdCbXvBhNaPHepoytjdhHCJJ8Syd";
  let tvl = 0;
  globalThis.fetch = async (url) => {
    if (!String(url).includes("pool-discovery-api")) throw new Error("no network in tests");
    // bin step 1: the later band check refuses, i.e. the TVL floor let the pool through.
    return { ok: true, status: 200, json: async () => ({ data: [{ pool_address: POOL, name: "X-SOL", token_x: { symbol: "X", address: "XMint" }, token_y: { symbol: "SOL", address: SOL }, tvl, volume: 4e5, fee_active_tvl_ratio: 0.9, swap_count: 6000, volatility: 2.1, dlmm_params: { bin_step: 1 } }] }) };
  };
  try {
    const run = async (mode, v) => { config.screening.degenLaneMode = mode; tvl = v; return (await ex.executeTool("deploy_position", { pool_address: POOL, pool_name: "X-SOL", amount_y: 0.4, bins_below: 62, bins_above: 0 })).reason; };
    for (const mode of ["off", "shadow"]) assert.match(await run(mode, 50_000), /below configured minTvl/);
    assert.match(await run("enforce", 15_000), /bin_step 1/);
    assert.match(await run("enforce", 99_999), /bin_step 1/);
    assert.match(await run("enforce", 14_999), /\$14,999 is below the \$15,000 minimum of the degen lane/);
    assert.match(await run("enforce", 100_000), /bin_step 1/);
  } finally { globalThis.fetch = real; }
});

test("size cap: cut to the share, both amount fields, refusals", () => {
  const lane = { tvlUsd: 15_000, sharePct: 2 }; // $300
  const a = { pool_name: "X-SOL", amount_y: 5, amount_sol: 5 };
  assert.equal(ex.applyDegenSize(a, lane, { solPriceUsd: 150, minDeploySol: 0.4 }).ok, true);
  assert.deepEqual([a.amount_y, a.amount_sol], [2, 2]);
  assert.ok(logged(/\[DEGEN_LANE\] X-SOL: size ◎5 → ◎2 \(2 % of pool TVL \$15000/).length);
  const b = { pool_name: "X-SOL", amount_y: 0.4 };
  ex.applyDegenSize(b, lane, { solPriceUsd: 150, minDeploySol: 0.4 });
  assert.deepEqual(b, { pool_name: "X-SOL", amount_y: 0.4 }, "never raised");
  const c = { pool_name: "X-SOL", amount_y: 1 };
  const r = ex.applyDegenSize(c, lane, { solPriceUsd: 1000, minDeploySol: 0.4 });
  assert.equal(r.ok, false); assert.match(r.reason, /0\.3 SOL, under the minimum deploy amount \(0\.4 SOL\)/); assert.equal(c.amount_y, 1);
  assert.match(ex.applyDegenSize({ pool_name: "X", amount_y: 1 }, lane, { solPriceUsd: 0, minDeploySol: 0.4 }).reason, /no SOL price/);
});

// ── grace ────────────────────────────────────────────────────────────────────────────────────
const ago = (m) => new Date(Date.now() - m * 60_000).toISOString();
const row = (pnl, over = {}) => ({ pnl_pct: pnl, effective_pnl_pct: pnl, in_range: true, active_bin: 90, lower_bin: 0, upper_bin: 100, pnl_quality: "valid", ...over });
let seq = 0;
function adopted(entry = {}) {
  const P = `DEGEN_${++seq}`;
  S.trackPosition({ position: P, pool: `pool${seq}`, pool_name: `T${seq}-SOL`, strategy: "manual", amount_sol: 1, initial_value_usd: 1, bin_range: { min: 0, max: 100 }, active_bin: 90, adopted: true, ...entry });
  return P;
}
const MG = (over = {}) => ({ ...config.management, trailingTakeProfit: true, trailingTriggerPct: 2, trailingDropPct: 1, trailingOvershootPct: 0.5, stopLossPct: -15, twapGuardEnabled: false, ...over });

test("graceMinutesFor: lane, mode, bounds; every reader agrees", () => {
  const m = { adoptedProfitGraceMinutes: 60, harvestStraddleGraceMinutes: 45, degenGraceMinutes: 30, degenLaneMode: "enforce" };
  const d = { tvl_lane: "degen" };
  assert.equal(L.graceMinutesFor(d, m, "adoption"), 30); assert.equal(L.graceMinutesFor(d, m, "straddle"), 30);
  assert.equal(L.graceMinutesFor({ tvl_lane: "normal" }, m), 60); assert.equal(L.graceMinutesFor({}, m), 60);
  assert.equal(L.graceMinutesFor(d, { ...m, degenLaneMode: "shadow" }), 60); assert.equal(L.graceMinutesFor(d, { ...m, degenLaneMode: undefined }), 60);
  for (const bad of [0, -5, 60, 90, "x", null]) assert.equal(L.graceMinutesFor(d, { ...m, degenGraceMinutes: bad }), 60, String(bad));
  assert.equal(L.graceMinutesFor(d, { ...m, adoptedProfitGraceMinutes: 0 }), 0, "a grace that is off stays off");
  for (const lane of ["degen", "normal", undefined]) for (const min of [5, 29, 31, 59, 61]) for (const mode of ["off", "shadow", "enforce"]) {
    const pos = { adopted: true, adopted_at: ago(min), tvl_lane: lane }, mm = { ...m, degenLaneMode: mode };
    const want = min < L.graceMinutesFor(pos, mm);
    assert.equal(S.adoptedProfitGraceRemainingMin(pos, mm) > 0, want);
    assert.equal(S.profitGraceRemainingMin(pos, mm) > 0, want);
    assert.equal(S.isProfitExitSuppressed(pos, "TRAILING_TP", mm), want);
    assert.equal(S.isStopPausedByGrace(pos, mm), want);
    assert.equal(graceWindow(pos, mm) != null, want);
    assert.equal(profitGraceActive(pos, mm), want);
    assert.equal(profitGraceMinutes(pos, mm), L.graceMinutesFor(pos, mm), "planned length, also after it ran out");
  }
  assert.equal(profitGraceMinutes({ tvl_lane: "degen" }, m), null, "a bot position without a straddle has no grace");
  assert.equal(profitGraceMinutes({ straddled_at: ago(10), profit_grace_until: new Date(Date.now() + 35 * 60_000).toISOString() }, m), 45);
});

test("no reader keeps its own copy of the grace length", () => {
  for (const f of fs.readdirSync(ROOT).filter((x) => x.endsWith(".js")).concat(["tools/pnl.js", "tools/dlmm.js"])) {
    if (["tvl-lane.js", "config.js"].includes(f)) continue;
    const code = fs.readFileSync(path.join(ROOT, f), "utf8").split("\n").filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join("\n");
    assert.doesNotMatch(code, /\.(adoptedProfitGraceMinutes|harvestStraddleGraceMinutes)\b/, f);
  }
});

test("adoption: normal grace until the stamp, then the degen length from adopted_at; grace end fires once", () => {
  config.screening.degenLaneMode = "enforce";
  const P = adopted();
  const pos = S.getTrackedPosition(P);
  pos.adopted_at = ago(20);
  assert.ok(S.profitGraceRemainingMin(pos, MG()) > 39);
  S.confirmPeak(P, 5, 1);
  assert.equal(S.updatePnlAndCheckExits(P, row(5), MG()), null);
  const written = S.attachEntryMetrics(P, { entry_tvl: 42_000 });
  assert.deepEqual(written, ["entry_tvl"]);
  assert.equal(pos.tvl_lane, "degen"); assert.equal(pos.lane ?? null, null, "the older lane field is untouched");
  assert.ok(logged(/tvl_lane=degen .*adoption grace 30 min instead of 60/).length);
  const left = S.profitGraceRemainingMin(pos, MG());
  assert.ok(left > 9 && left <= 10.01, String(left));
  pos.adopted_at = ago(31);
  assert.equal(S.updatePnlAndCheckExits(P, row(3), MG()), null, "peak re-based on the current reading, no close against the in-grace peak");
  assert.equal(pos.peak_pnl_pct, 3);
  for (const v of [3, 3.1]) S.updatePnlAndCheckExits(P, row(v), MG());
  assert.equal(logged(/\[GRACE_END\]/).length, 1);
  const stop = S.updatePnlAndCheckExits(P, row(-16), MG());
  assert.equal(stop?.action, "STOP_LOSS", "stops are live after the short grace");
});

test("already past the degen length when first stamped: ends on the next evaluation, once", () => {
  config.screening.degenLaneMode = "enforce";
  const P = adopted(); const pos = S.getTrackedPosition(P);
  pos.adopted_at = ago(45); pos.entry_tvl = 60_000;
  assert.equal(S.updatePnlAndCheckExits(P, row(1), MG()), null);
  assert.equal(pos.profit_grace_active, true);
  assert.ok(S.stampOpenTvlLanes() >= 1);
  assert.equal(S.stampOpenTvlLanes(), 0, "once");
  assert.equal(S.profitGraceRemainingMin(pos, MG()), 0, "never negative");
  S.updatePnlAndCheckExits(P, row(1), MG()); S.updatePnlAndCheckExits(P, row(1.2), MG());
  assert.equal(logged(/\[GRACE_END\]/).length, 1);
});

test("the stamp is frozen, inherited by a rebalance child, and absent while off", () => {
  const P = adopted({ entry_tvl: 50_000 });
  assert.equal(S.getTrackedPosition(P).tvl_lane, "degen");
  config.screening.minTvl = 40_000;
  S.stampOpenTvlLanes(); S.attachEntryMetrics(P, { entry_tvl: 500_000 });
  assert.equal(S.getTrackedPosition(P).tvl_lane, "degen");
  const child = S.rebalancePositionState({ old_position_address: P, new_position_address: `${P}_c`, new_strategy: "spot", new_bin_range: { min: 0, max: 10 }, active_bin: 5 });
  assert.equal(child.tvl_lane, "degen");
  Object.assign(config.screening, DEF, { degenLaneMode: "off" });
  const Q = adopted({ entry_tvl: 50_000 });
  assert.equal("tvl_lane" in S.getTrackedPosition(Q), false);
  assert.equal(S.stampOpenTvlLanes(), 0);
});

test("straddle: profit_grace_until uses the degen length in enforce only; release still works", () => {
  for (const [mode, min] of [["shadow", 60], ["enforce", 30]]) {
    config.screening.degenLaneMode = mode;
    const P = adopted({ adopted: false, strategy: "spot", entry_tvl: 50_000 });
    S.recordInPlaceStraddle(P, { bin_range: { min: 0, max: 100 }, strategy: "spot" });
    const pos = S.getTrackedPosition(P);
    assert.equal(pos.lane, "straddle"); assert.equal(pos.tvl_lane, "degen");
    assert.equal(Math.round(S.profitGraceRemainingMin(pos, MG())), min);
    assert.equal(profitGraceMinutes(pos, MG()), min);
    const r = S.releasePositionProfitGrace(P, MG());
    assert.equal(r.was_active, true);
    assert.equal(S.profitGraceRemainingMin(pos, MG()), 0);
    const rec = buildPerfRecord({ source: "closed_api", tracked: pos, close: {} });
    assert.equal(rec.tvl_lane, "degen"); assert.equal(rec.lane, "straddle", "tvl_lane never overwrites lane");
  }
});

test("shadow leaves every exit and every other field identical to off", () => {
  const run = (mode) => {
    config.screening.degenLaneMode = mode;
    let s = 11; const rnd = () => { s = (s * 1103515245 + 12345) % 2147483648; return s / 2147483648; };
    const out = [];
    for (let k = 0; k < 40; k++) {
      const P = `DIFF_${k}`;
      S.trackPosition({ position: P, pool: `p${k}`, pool_name: `D${k}-SOL`, strategy: "manual", amount_sol: 1, initial_value_usd: 1, bin_range: { min: 0, max: 100 }, active_bin: 90, adopted: k % 3 !== 0, entry_tvl: 20_000 + 4_000 * k });
      const pos = S.getTrackedPosition(P);
      if (k % 3 === 0) pos.profit_grace_until = new Date(Date.now() + 40 * 60_000).toISOString();
      let pnl = 0;
      for (let i = 0; i < 30; i++) {
        if (i === 10) { pos.adopted_at = pos.adopted ? ago(35) : null; }
        if (i === 20) { pos.adopted_at = pos.adopted ? ago(65) : null; if (pos.profit_grace_until) pos.profit_grace_until = ago(1); }
        pnl += (rnd() - 0.52) * 6;
        S.confirmPeak(P, pnl, 2);
        const e = S.updatePnlAndCheckExits(P, row(pnl, { active_bin: Math.round(rnd() * 130) }), MG());
        const g = S.registerExitSignal(P, e, {});
        out.push([k, i, e?.action ?? null, e?.reason?.replace(/\d+ min left/, "") ?? null, g?.fire ?? null, pos.peak_pnl_pct, pos.trailing_active, pos.profit_grace_active ?? null, "grace_backstop" in pos]);
      }
      const { tvl_lane, degen_grace_shadow_logged, profit_grace_ended_at, profit_grace_ended_min, ...rest } = pos; // eslint-disable-line no-unused-vars
      out.push(Object.keys(rest).sort());
    }
    return out;
  };
  const off = run("off"); const shadow = run("shadow");
  assert.deepEqual(shadow, off);
  assert.ok(off.some((x) => x[2]), "the sequences do produce exits");
  const lines = logged(/\[DEGEN_LANE_SHADOW\] D\d+-SOL: grace would be 30 min instead of 60/);
  assert.ok(lines.length > 5);
  assert.equal(new Set(lines.map((l) => /D\d+-SOL/.exec(l)[0])).size, lines.length, "once per position");
});

// ── a finished degen grace never reopens (review M1) ─────────────────────────────────────────
const ROLLBACKS = [
  ["degenLaneMode=shadow", () => { config.screening.degenLaneMode = "shadow"; }],
  ["degenLaneMode=off", () => { config.screening.degenLaneMode = "off"; }],
  ["minTvl=15000 (inert)", () => { config.screening.minTvl = 15_000; }],
  ["degenGraceMinutes=20", () => { config.management.degenGraceMinutes = 20; }],
];
for (const [name, change] of ROLLBACKS) for (const restart of [false, true]) {
  test(`ended grace stays ended after ${name}${restart ? " and a restart in between" : ""}`, () => {
    config.screening.degenLaneMode = "enforce"; config.management.degenGraceMinutes = 5;
    const P = adopted({ entry_tvl: 42_000 });
    let pos = S.getTrackedPosition(P);
    pos.adopted_at = ago(4);
    assert.equal(S.updatePnlAndCheckExits(P, row(-16), MG()), null, "inside the grace");
    pos.adopted_at = ago(10);
    assert.equal(S.updatePnlAndCheckExits(P, row(-16), MG())?.action, "STOP_LOSS");
    if (restart) {
      // What a restart reads back: the row as persisted.
      const saved = JSON.parse(fs.readFileSync(path.join(process.env.MERIDIAN_DATA_DIR || ROOT, "state.json"), "utf8")).positions[P];
      assert.ok(saved.profit_grace_ended_at, "the latch is persisted");
      for (const k of Object.keys(pos)) delete pos[k];
      Object.assign(pos, saved);
    }
    change();
    pos = S.getTrackedPosition(P);
    assert.equal(S.profitGraceRemainingMin(pos, MG()), 0);
    assert.equal(graceWindow(pos, MG()), null); assert.equal(profitGraceActive(pos, MG()), false);
    assert.equal(profitGraceMinutes(pos, MG()), 5, "the card keeps the length it had");
    assert.equal(S.updatePnlAndCheckExits(P, row(-16), MG())?.action, "STOP_LOSS");
    assert.equal(logged(/\[GRACE_END\]/).length, 1);
    config.management.adoptedProfitGraceMinutes = 180;
    assert.equal(S.profitGraceRemainingMin(pos, MG()), 0);
  });
}

test("shadow / off write no latch: raising adoptedProfitGraceMinutes reopens an ended grace exactly as base", () => {
  for (const mode of ["shadow", "off"]) {
    config.screening.degenLaneMode = "shadow"; config.management.adoptedProfitGraceMinutes = 60;
    const P = adopted({ entry_tvl: 42_000 }); const pos = S.getTrackedPosition(P);
    config.screening.degenLaneMode = mode;
    pos.adopted_at = ago(30);
    S.updatePnlAndCheckExits(P, row(1), MG());
    pos.adopted_at = ago(70);
    S.updatePnlAndCheckExits(P, row(1), MG()); S.stampOpenTvlLanes();
    assert.equal("profit_grace_ended_at" in pos, false, mode);
    config.management.adoptedProfitGraceMinutes = 120;
    assert.equal(Math.round(S.profitGraceRemainingMin(pos, MG())), 50);
    assert.equal(S.updatePnlAndCheckExits(P, row(-16), MG()), null, "the reopened grace pauses the stop, as before the lane");
  }
});

test("a lane setting change latches first: update_config and a config reload", async () => {
  const ended = () => {
    config.screening.degenLaneMode = "enforce"; config.management.degenGraceMinutes = 5; config.screening.minTvl = 100_000; config.screening.degenMinTvlUsd = 15_000;
    const pos = S.getTrackedPosition(adopted({ entry_tvl: 42_000 }));
    pos.adopted_at = ago(10); // ended, no evaluation or cycle has seen it yet
    return pos;
  };
  for (const changes of [{ degenLaneMode: "shadow" }, { degenGraceMinutes: 20 }, { degenMinTvlUsd: 20_000 }, { minTvl: 15_000 }]) {
    const pos = ended();
    assert.equal((await ex.executeTool("update_config", { changes })).success, true);
    assert.equal(pos.profit_grace_ended_min, 5, JSON.stringify(changes));
    assert.equal(S.profitGraceRemainingMin(pos, MG()), 0);
  }
  const pos = ended();
  reloadScreeningThresholds({ degenLaneMode: "off" });
  assert.equal(config.screening.degenLaneMode, "off");
  assert.equal(pos.profit_grace_ended_min, 5);
  assert.equal(S.profitGraceRemainingMin(pos, MG()), 0);
});

test("latch: a held position through the management sweep, a new straddle and a re-adoption open a new grace, normal lane as before", () => {
  config.screening.degenLaneMode = "enforce"; config.management.degenGraceMinutes = 5;
  const P = adopted({ entry_tvl: 42_000 }); const pos = S.getTrackedPosition(P);
  pos.adopted_at = ago(10); pos.hold_mode = true;
  S.stampOpenTvlLanes();
  assert.ok(pos.profit_grace_ended_at); assert.equal(pos.profit_grace_ended_min, 5);
  config.screening.degenLaneMode = "shadow";
  assert.equal(S.profitGraceRemainingMin(pos, MG()), 0);
  S.recordInPlaceStraddle(P, { bin_range: { min: 0, max: 100 }, strategy: "spot" });
  assert.equal(Math.round(S.profitGraceRemainingMin(pos, MG())), 60, "the straddle's own window counts");
  pos.profit_grace_until = ago(1);
  assert.equal(S.profitGraceRemainingMin(pos, MG()), 0, "and its end does not reopen the adoption window");
  pos.closed = true;
  S.adoptOrphanPosition({ position: P, pool: pos.pool, pair: "T-SOL", lower_bin: 0, upper_bin: 100, active_bin: 50 });
  assert.equal(pos.closed, false); assert.equal(pos.profit_grace_ended_at, undefined);
  assert.ok(S.profitGraceRemainingMin(pos, MG()) > 59);
  // Never stamped degen: base behaviour — a longer adoptedProfitGraceMinutes reopens the grace.
  const N = adopted({ entry_tvl: 200_000 }); const n = S.getTrackedPosition(N);
  n.adopted_at = ago(70);
  S.updatePnlAndCheckExits(N, row(1), MG()); S.stampOpenTvlLanes();
  assert.equal(n.profit_grace_ended_at, undefined);
  assert.ok(S.profitGraceRemainingMin(n, MG({ adoptedProfitGraceMinutes: 120 })) > 49);
});

// ── visibility ───────────────────────────────────────────────────────────────────────────────
test("Telegram mark, card fields, adoption note, funnel names, prompt sentence", async () => {
  const I = await import("../index.js");
  assert.equal(tagPair("X-SOL", { adopted: true, tvl_lane: "degen" }), "🧑 X-SOL 🎲 degen");
  assert.equal(tagPair("X-SOL", { adopted: false, tvl_lane: "normal" }), "🤖 X-SOL");
  assert.equal(tagPair("X-SOL", null), "X-SOL");
  const live = { position: "z", pair: "X-SOL", pool: "p", in_range: true, total_value_usd: 1, pnl_usd: 0, pnl_pct: 0, unclaimed_fees_usd: 0, age_minutes: 1 };
  assert.match(I.renderPositionsListRow(live, 0, { owner: { adopted: true, tvl_lane: "degen" } }), /🎲 degen/);
  assert.match(I.renderPositionActionCard({ ...live, adopted: true, tvl_lane: "degen" }, 0).text ?? JSON.stringify(I.renderPositionActionCard({ ...live, adopted: true, tvl_lane: "degen" }, 0)), /🎲 degen/);
  assert.equal(I.degenAdoptionNote({ tvl_lane: "normal" }), "");
  assert.match(I.degenAdoptionNote({ tvl_lane: "degen", entry_tvl: 42_000 }, { adoptedProfitGraceMinutes: 60, degenGraceMinutes: 5, degenLaneMode: "enforce" }), /pool TVL at entry \$42,000 · profit grace 5 min/);
  assert.deepEqual(L.laneCardFields({ tvl_lane: "degen" }, { degenLaneMode: "shadow" }, 60), { tvl_lane: "degen", profit_grace_minutes: 60 });
  assert.deepEqual(L.laneCardFields({}, { degenLaneMode: "enforce" }, null), { tvl_lane: null, profit_grace_minutes: null });
  assert.deepEqual(L.laneCardFields({ tvl_lane: "degen" }, { degenLaneMode: "off" }, 60), {});
  assert.deepEqual(buildScreeningFunnel({ candidates: [{ name: "A-SOL", _degenLane: true }, { name: "B-SOL" }], passing: [{ pool: { name: "A-SOL", _degenLane: true } }] }).candidate_names, ["A 🎲", "B"]);
  assert.equal(L.degenCandidateLine(42_000, 2), "  tvl_lane: degen — TVL $42,000, size capped at 2 % of pool TVL");
  const prompt = () => buildSystemPrompt("SCREENER", {}, [], null).replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "T");
  config.screening.degenLaneMode = "off"; const off = prompt();
  config.screening.degenLaneMode = "shadow"; assert.equal(prompt(), off);
  config.screening.degenLaneMode = "enforce"; const en = prompt();
  assert.match(en, /DEGEN LANE: a candidate/);
  assert.match(off, /THE CASE THAT MATTERS: a candidate BELOW the floor reaches you only as a scout/);
  assert.doesNotMatch(en, /BELOW the floor reaches you only as a scout|THE CASE THAT MATTERS|like any other candidate/);
  assert.match(en, /SCOUTS \(only candidates with a scout_tier: line in their block; nothing here applies to a tvl_lane: degen candidate\)/);
  assert.match(en, /apply the usual conviction bar, not the scout rule/);
});

test("wiring: row, report and index.js use the lane pieces", () => {
  const src = (f) => fs.readFileSync(path.join(ROOT, f), "utf8");
  assert.match(src("tools/pnl.js"), /^\s+\.\.\.laneCardFields\(tracked, config\.management, profitGraceMinutes\(tracked, config\.management\)\),$/m);
  assert.match(src("report.js"), /^\s+\.\.\.\(p\.tvl_lane !== undefined \? \{ tvl_lane: p\.tvl_lane \?\? null, profit_grace_minutes: p\.profit_grace_minutes \?\? null \} : \{\}\),$/m);
  const idx = src("index.js");
  assert.match(src("screener-goal.js"), /pool\._degenLane \? degenCandidateLine\(/);
  assert.match(src("screener-goal.js"), /const degen = hasDegen \? degenPromptSentence\(s\) : null;/);
  assert.match(idx, /hasDegen: passing\.some\(\(c\) => c\.pool\?\._degenLane\)/);
  const cycle = idx.slice(idx.indexOf("export async function runManagementCycle"));
  const at = cycle.indexOf("try { stampOpenTvlLanes(); }");
  assert.ok(at > 0 && at < cycle.indexOf("const livePositions = await getMyPositions({ force: true })"), "stamped before the cycle reads the positions");
  assert.match(idx, /async function waitForEntryTvl\([^\n]*\n\s+if \(degenLaneConfig\(config\.screening\)\.mode === "off"\) return;/);
  assert.match(idx, /await waitForEntryTvl\(p\.position\);/);
});

test("briefing line: only with a degen close; derived lanes; other", () => {
  const recs = [{ tvl_lane: "degen", pnl_sol: 0.05 }, { entry_tvl: 50_000, pnl_sol: -0.02 }, { entry_tvl: 200_000, pnl_sol: 0.1 }, { pnl_sol: 0.01 }];
  assert.match(laneSplitLine(recs), /^🎲 Degen: 2 closed · \+◎0\.0300 · \d+% win {2}\| {2}Normal: 1 closed .* \| {2}Other: 1 closed/);
  assert.equal(laneSplitLine([{ entry_tvl: 200_000, pnl_sol: 1 }]), null);
  config.screening.degenLaneMode = "off";
  assert.equal(laneSplitLine(recs), null);
});

// ── grader ───────────────────────────────────────────────────────────────────────────────────
test("grader: lanes block, count spec, review rule", async () => {
  const G = await import("../scripts/experiments/lib.js");
  const { EXPERIMENTS } = await import("../scripts/experiments/definitions.js");
  const now = Date.parse("2027-01-10T00:00:00Z");
  const at = (d) => new Date(now - d * 86_400_000).toISOString();
  const rec = (d, over) => ({ position: `r${d}${Math.random()}`, recorded_at: at(d), minutes_held: 60, amount_sol: 1, pnl_pct: 1, pnl_sol_net: 0.01, ...(over.tvl_lane ? { entry_tvl: over.tvl_lane === "degen" ? 50_000 : 200_000 } : {}), ...over });
  const recs = [
    rec(1, { tvl_lane: "degen" }), rec(2, { tvl_lane: "degen", pnl_pct: -12, pnl_sol_net: -0.12 }),
    rec(3, { tvl_lane: "degen", adopted: true }), rec(3, { tvl_lane: "degen", scout: true }),
    rec(1, { entry_tvl: 50_000 }), rec(1, { tvl_lane: "normal" }), rec(20, { entry_tvl: 300_000, adopted: true }), rec(1, {}),
    rec(1, { tvl_lane: "degen", rebalance_leg: true }),
  ];
  const s = G.laneSplit(recs, { now });
  assert.deepEqual(s.windows.map((w) => [w.key, w.days, w.label]), [["d7", 7, "Last 7 days"], ["d30", 30, "Last 30 days"], ["live", null, "Since the lane went live"]]);
  assert.equal(s.live_since, new Date(now - 2 * 86_400_000 - 3_600_000).toISOString());
  const d7 = s.windows[0].rows;
  assert.deepEqual(Object.keys(d7[0]), ["lane", "owner", "window", "closes", "net_sol", "mean_pnl_pct", "disaster_share", "derived"]);
  const bot = d7.find((x) => x.lane === "degen" && x.owner === "bot");
  assert.deepEqual([bot.closes, bot.net_sol, bot.disaster_share, bot.derived], [4, -0.09, 0.25, 1]);
  assert.equal(d7.find((x) => x.lane === "unknown" && x.owner === "bot").closes, 1);
  assert.equal(s.windows[1].rows.find((x) => x.lane === "normal" && x.owner === "operator").derived, 1);
  assert.deepEqual(G.laneSplit([rec(1, { entry_tvl: 50_000 })], { now }).windows[2].rows.map((x) => x.closes), [0, 0, 0, 0]);
  assert.equal(G.countRecords({ population: "bot", tvl_lane: "degen" }, recs, now), 2);
  // A bot deploy recovered through the adoption path is the bot's in the count AND in the review.
  const recovered = [...recs, rec(1, { tvl_lane: "degen", adopted: true, owner: "bot" })];
  assert.equal(G.countRecords({ population: "bot", tvl_lane: "degen" }, recovered, now), 3);
  assert.equal(G.gradeAll([EXPERIMENTS.find((e) => e.id === "degen-lane")], recovered, { cfg: {}, now }).experiments[0].metrics.n, 3);
  assert.equal(G.countRecords({ population: "bot_and_operator", tvl_lane: "degen" }, recs, now), 3);
  // The child of a /rebalance: owner bot, the parent's stamp, no entry TVL — an operator position's
  // child must neither be counted nor start the lane's clock.
  const child = rec(6, { tvl_lane: "degen", entry_tvl: null });
  const withChild = [...recs, child];
  assert.equal(G.countRecords({ population: "bot", tvl_lane: "degen" }, withChild, now), 2);
  assert.equal(G.laneLiveSince(withChild), G.laneLiveSince(recs));
  assert.equal(G.laneLiveSince([child]), null);
  assert.equal(G.gradeAll([EXPERIMENTS.find((e) => e.id === "degen-lane")], withChild, { cfg: {}, now }).experiments[0].metrics.n, 2);
  assert.match(G.countSpecError({ population: "bot", tvl_lane: "x" }), /tvl_lane/);
  const def = EXPERIMENTS.find((e) => e.id === "degen-lane");
  const g = (r, cfg = { degenLaneMode: "enforce" }) => G.gradeAll([def], r, { cfg, now });
  assert.equal(g(recs).experiments[0].metrics.keep, null, "not due at 2 closes / 2 days");
  assert.equal(g(recs).action_list[0].action, "none");
  assert.match(G.formatHuman(g(recs)), /TVL lanes \(lane × owner\)/);
  const many = [...Array.from({ length: 20 }, (_, i) => rec(1 + i / 10, { tvl_lane: "degen" })), ...Array.from({ length: 10 }, () => rec(1, { tvl_lane: "normal" }))];
  assert.equal(g(many).experiments[0].metrics.keep, true);
  assert.equal(g([...many, rec(1, { tvl_lane: "degen", pnl_pct: -11 })]).experiments[0].metrics.keep, false, "a disaster against a clean normal lane");
  const oneBig = many.map((r, i) => (i === 0 ? { ...r, pnl_sol_net: 5 } : r.tvl_lane === "degen" ? { ...r, pnl_sol_net: -0.01 } : r));
  assert.equal(g(oneBig).experiments[0].metrics.net_positive_without_best, false);
});
