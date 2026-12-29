// Degen lane, operator positions (2026-12-27 late, operator: "make adopted, less than 15k TVL
// positions auto tagged to degen as well"): the lane minimum bounds what the BOT may enter; a
// position the operator opened is degen at any entry TVL under minTvl.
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
const BASE = "a7ff857"; // before this change
const SOL = "So11111111111111111111111111111111111111112";

const L = await import("../tvl-lane.js");
const C = await import("../config.js");
const { config } = C;
const S = await import("../state.js");
const scr = await import("../tools/screening.js");
const ex = await import("../tools/executor.js");
const { buildPerfRecord } = await import("../perf-record.js");
const { laneSplitLine } = await import("../briefing.js");
const { thinPoolAdoptionWarning } = await import("../hold-thin-limit.js");
await S.ensureStateInitialized();

const logs = [];
const orig = { log: console.log, error: console.error };
console.log = (...a) => logs.push(a.join(" "));
console.error = (...a) => logs.push(a.join(" "));
after(() => Object.assign(console, orig));
const logged = (re) => logs.filter((l) => re.test(l));

const setup = (cfg, mode) => {
  Object.assign(cfg.screening, { minTvl: 100_000, degenLaneMode: mode, degenMinTvlUsd: 15_000, degenMaxPoolSharePct: 2, scoutTierEnabled: false });
  Object.assign(cfg.management, { degenGraceMinutes: 5, adoptedProfitGraceMinutes: 60, harvestStraddleGraceMinutes: 60 });
};
beforeEach(() => { setup(config, "enforce"); logs.length = 0; });

const ago = (m) => new Date(Date.now() - m * 60_000).toISOString();
const row = (pnl, over = {}) => ({ pnl_pct: pnl, effective_pnl_pct: pnl, in_range: true, active_bin: 90, lower_bin: 0, upper_bin: 100, pnl_quality: "valid", ...over });
const MG = (cfg = config) => ({ ...cfg.management, trailingTakeProfit: true, trailingTriggerPct: 2, trailingDropPct: 1, trailingOvershootPct: 0.5, stopLossPct: -15, twapGuardEnabled: false });
let seq = 0;
function track(entry = {}) {
  const P = `OPDEGEN_${++seq}`;
  S.trackPosition({ position: P, pool: `opool${seq}`, pool_name: `OP${seq}-SOL`, strategy: "manual", amount_sol: 1, initial_value_usd: 1, bin_range: { min: 0, max: 100 }, active_bin: 90, adopted: true, ...entry });
  return P;
}

// ── the rule ─────────────────────────────────────────────────────────────────────────────────
const OPERATOR = { adopted: true, strategy_source: "manual_adoption" };
const TABLE = [ // entry TVL, operator, bot
  [0, "degen", null], [5_000, "degen", null], [14_999, "degen", null], [15_000, "degen", "degen"], [99_999, "degen", "degen"], [100_000, "normal", "normal"],
  [null, null, null], [undefined, null, null], [NaN, null, null], [Infinity, null, null], ["", null, null], ["x", null, null], [-1, null, null],
];
test("lane by owner × entry TVL: stamp rule, tracked row and derived record agree", () => {
  const cfg = config.screening;
  const owners = [
    [OPERATOR, 1], [{ adopted: true, strategy_source: "onchain_shape" }, 1],
    [{ adopted: false, strategy_source: "bot_deploy" }, 2], [null, 2],
    [{ adopted: true, strategy_source: "bot_recovery" }, 2], [{ adopted: true, strategy_source: "bot_deploy_recovered" }, 2],
  ];
  for (const t of TABLE) for (const [owner, col] of owners) {
    const at = `${JSON.stringify(owner)} at ${t[0]}`;
    assert.equal(L.tvlLaneOf(t[0], cfg, owner), t[col], at);
    assert.equal(L.tvlLaneOf(t[0], { ...cfg, degenLaneMode: "off" }, owner), null, `off: ${at}`);
    assert.equal(L.tvlLaneOf(t[0], { ...cfg, degenMinTvlUsd: 200_000 }, owner), null, `inert: ${at}`);
    assert.deepEqual(L.laneOfRecord({ ...owner, entry_tvl: t[0] }, cfg), { lane: t[col], derived: true }, at);
    if (!owner) continue;
    const pos = S.getTrackedPosition(track({ ...owner, entry_tvl: t[0] }));
    assert.equal(pos.tvl_lane ?? null, t[col], `row: ${at}`);
    if (t[0] === null || Number.isFinite(t[0])) { // as the enricher writes it
      const late = S.getTrackedPosition(track(owner));
      S.attachEntryMetrics(late.position, { entry_tvl: t[0] });
      assert.equal(late.tvl_lane ?? null, t[col], `enricher: ${at}`);
    }
  }
  // The perf record's own `owner` decides when it is there.
  assert.equal(L.laneOfRecord({ adopted: true, owner: "bot", entry_tvl: 5_000 }, cfg).lane, null);
  assert.equal(L.laneOfRecord({ owner: "operator", entry_tvl: 5_000 }, cfg).lane, "degen");
  assert.deepEqual(L.laneOfRecord({ owner: "operator", entry_tvl: 5_000, tvl_lane: "normal" }, cfg), { lane: "normal", derived: false });
});

test("log line names the case; the record carries the stamp; the adoption warnings are unchanged", async () => {
  const P = track(); S.attachEntryMetrics(P, { entry_tvl: 8_100 });
  assert.equal(logged(/\[DEGEN_LANE\] OP\d+-SOL: tvl_lane=degen \(pool TVL at entry \$8,100, operator position under the \$15,000 lane minimum\) — adoption grace 5 min instead of 60/).length, 1);
  const Q = track(); S.attachEntryMetrics(Q, { entry_tvl: 42_000 });
  assert.equal(logged(/\(pool TVL at entry \$42,000\) — adoption grace 5 min/).length, 1);
  const pos = S.getTrackedPosition(P);
  const rec = buildPerfRecord({ source: "closed_api", tracked: pos, close: {} });
  assert.deepEqual([rec.tvl_lane, rec.owner], ["degen", "operator"]);
  const { degenAdoptionNote } = await import("../index.js");
  assert.match(degenAdoptionNote(pos), /pool TVL at entry \$8,100 · profit grace 5 min/);
  const mgmt = { ...config.management, holdThinPoolLimitMode: "off", tvlFloorExitMode: "enforce", tvlFloorExitUsd: 10_000 };
  const { tvl_lane, ...untagged } = pos; assert.equal(tvl_lane, "degen");
  const w = thinPoolAdoptionWarning(pos, mgmt);
  assert.ok(w); assert.deepEqual(w, thinPoolAdoptionWarning(untagged, mgmt));
  assert.equal(S.updatePnlAndCheckExits(P, row(-16), MG()), null, "inside the grace");
  assert.equal(logged(/\[ADOPT_GRACE\] .* suppressed for 5m after adoption/).length, 1);
});

test("a row found to be the bot's own deploy loses a stamp it had only as an operator position", () => {
  const P = track({ entry_tvl: 8_000 }); const Q = track({ entry_tvl: 42_000 });
  S.repairPositionStrategy(P, "curve", { source: "onchain_shape" });
  assert.equal(S.getTrackedPosition(P).tvl_lane, "degen", "still the operator's");
  for (const X of [P, Q]) S.repairPositionStrategy(X, "spot");
  assert.equal("tvl_lane" in S.getTrackedPosition(P), false);
  assert.equal(S.getTrackedPosition(Q).tvl_lane, "degen", "in the band it is the bot's lane too");
});

// ── lazy stamp of positions already open ─────────────────────────────────────────────────────
const untagged = (minutes, tvl = 8_000) => { // as left by the previous version
  const pos = S.getTrackedPosition(track()); pos.entry_tvl = tvl; pos.adopted_at = ago(minutes);
  assert.equal(pos.tvl_lane, undefined);
  return pos;
};
test("open untagged position past 5 minutes: stamped by the cycle, grace ends once with the re-base", () => {
  const pos = untagged(20); const P = pos.position;
  S.confirmPeak(P, 9, 1);
  assert.equal(S.updatePnlAndCheckExits(P, row(9), MG()), null);
  assert.equal(pos.profit_grace_active, true);
  assert.equal(S.stampOpenTvlLanes(), 1);
  assert.equal(S.stampOpenTvlLanes(), 0, "once");
  assert.equal(pos.tvl_lane, "degen");
  assert.equal(S.updatePnlAndCheckExits(P, row(3), MG()), null, "no close against the in-grace peak");
  assert.equal(pos.peak_pnl_pct, 3); assert.ok(pos.profit_grace_ended_at); assert.equal(pos.profit_grace_ended_min, 5);
  const at = pos.profit_grace_ended_at;
  for (const v of [3, 3.1]) { S.updatePnlAndCheckExits(P, row(v), MG()); S.stampOpenTvlLanes(); }
  assert.equal(logged(/\[GRACE_END\]/).length, 1); assert.equal(pos.profit_grace_ended_at, at);
  assert.equal(S.updatePnlAndCheckExits(P, row(-16), MG())?.action, "STOP_LOSS");
  config.screening.degenLaneMode = "shadow";
  assert.equal(S.profitGraceRemainingMin(pos, MG()), 0, "a rollback does not reopen it");
});

test("lazy stamp: still inside 5 minutes keeps the rest; released stays released; over 60 minutes no second grace end; unknown TVL untouched", () => {
  const fresh = untagged(2);
  const released = untagged(2);
  S.releasePositionProfitGrace(released.position, MG());
  const stamp = released.profit_grace_released_at; assert.ok(stamp);
  const old = untagged(59); S.updatePnlAndCheckExits(old.position, row(1), MG());
  old.adopted_at = ago(90); S.updatePnlAndCheckExits(old.position, row(1), MG());
  const unknown = untagged(20, null);
  logs.length = 0;
  assert.equal(S.stampOpenTvlLanes(), 3);
  assert.equal(Math.round(S.profitGraceRemainingMin(fresh, MG())), 3);
  assert.equal(S.updatePnlAndCheckExits(released.position, row(-16), MG())?.action, "STOP_LOSS");
  assert.equal(released.profit_grace_released_at, stamp); assert.equal(released.profit_grace_ended_at, undefined);
  assert.equal(S.updatePnlAndCheckExits(old.position, row(1), MG()), null);
  assert.equal(logged(/\[GRACE_END\] .*re-based/).filter((l) => l.includes(old.pool_name)).length, 0);
  assert.equal(unknown.tvl_lane, undefined); assert.ok(S.profitGraceRemainingMin(unknown, MG()) > 39);
});

// ── shadow changes no exit; the bot's own path is untouched ─────────────────────────────────
const baseDir = (() => {
  let tar;
  try { tar = execFileSync("git", ["archive", BASE], { cwd: ROOT, maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "ignore"] }); } catch { return null; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "degen-op-base-"));
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  execFileSync("tar", ["-x", "-C", dir], { input: tar });
  let nm = ROOT; while (!fs.existsSync(path.join(nm, "node_modules"))) nm = path.dirname(nm);
  fs.symlinkSync(fs.realpathSync(path.join(nm, "node_modules")), path.join(dir, "node_modules"));
  return dir;
})();

test("shadow: exits, signals and every other field equal the base commit for operator positions under $15k", async (t) => {
  if (!baseDir) { t.skip(`base commit ${BASE} not available`); return; }
  const B = await import(path.join(baseDir, "state.js")); const { config: bcfg } = await import(path.join(baseDir, "config.js"));
  await B.ensureStateInitialized();
  const run = (X, cfg) => {
    setup(cfg, "shadow");
    let s = 23; const rnd = () => { s = (s * 1103515245 + 12345) % 2147483648; return s / 2147483648; };
    const out = []; const lanes = [];
    for (let k = 0; k < 40; k++) {
      const P = `OPDIFF_${k}`;
      X.trackPosition({ position: P, pool: `p${k}`, pool_name: `D${k}-SOL`, strategy: "manual", amount_sol: 1, initial_value_usd: 1, bin_range: { min: 0, max: 100 }, active_bin: 90, adopted: true, entry_tvl: k * 384 });
      const pos = X.getTrackedPosition(P); let pnl = 0;
      for (let i = 0; i < 30; i++) {
        if (i === 10) pos.adopted_at = ago(35);
        if (i === 20) pos.adopted_at = ago(65);
        pnl += (rnd() - 0.52) * 6;
        X.stampOpenTvlLanes(); X.confirmPeak(P, pnl, 2);
        const e = X.updatePnlAndCheckExits(P, row(pnl, { active_bin: Math.round(rnd() * 130) }), MG(cfg));
        const g = X.registerExitSignal(P, e, {});
        out.push([k, i, e?.action ?? null, e?.reason?.replace(/\d+ min left/, "") ?? null, g?.fire ?? null, pos.peak_pnl_pct, pos.trailing_active, pos.profit_grace_active ?? null]);
      }
      const { tvl_lane, degen_grace_shadow_logged, ...rest } = pos; // eslint-disable-line no-unused-vars
      out.push(Object.keys(rest).sort()); lanes.push(tvl_lane ?? null);
    }
    return { out, lanes };
  };
  const base = run(B, bcfg); logs.length = 0; const now = run(S, config);
  assert.deepEqual(now.out, base.out);
  assert.ok(now.out.some((x) => x[2]), "the sequences do produce exits");
  assert.ok(base.lanes.every((l) => l === null) && now.lanes.every((l) => l === "degen"));
  assert.equal(logged(/\[DEGEN_LANE_SHADOW\] D\d+-SOL: grace would be 5 min instead of 60 \(adoption/).length, 40);
});

test("bot admission under the lane minimum: identical to the base commit in every mode, never degen", async (t) => {
  const pools = [5_000, 9_999, 10_000, 14_999, 15_000, 99_999, 100_000].map((tvl, i) => ({ name: `P${i}`, pool: `P${i}pool`, tvl, holders: 1000, mcap: 1e6, bin_step: 100, volume_tvl_ratio: 1, tx_per_min: 10, fee_active_tvl_ratio: 9 - i, base: { mint: `m${i}` }, quote: { mint: SOL, symbol: "SOL" } }));
  const base = baseDir ? await import(path.join(baseDir, "tools/screening.js")) : null;
  for (const degenLaneMode of ["off", "shadow", "enforce"]) for (const scoutTierEnabled of [false, true]) {
    const cfg = { screening: { ...config.screening, timeframe: "1h", minBinStep: 80, maxBinStep: 125, minVolumeTvlRatio: 0.05, minTxPerMin: 2, rankAdmitCount: 9, sameTokenPoolPreference: "fee_rate", degenLaneMode, scoutTierEnabled } };
    const r = scr.admitByFeeRate(pools, cfg);
    assert.ok(r.admitted.filter((x) => x.degen).every((x) => ["P4", "P5"].includes(x.name)));
    assert.equal(r.admitted.some((x) => ["P2", "P3"].includes(x.name)), scoutTierEnabled, "scouts as before");
    if (base) assert.deepEqual(r, base.admitByFeeRate(pools, cfg));
  }
  if (!base) t.diagnostic(`base commit ${BASE} not available`);
});

test("deploy_position under the lane minimum is refused, whatever the args claim", async () => {
  const real = globalThis.fetch;
  const POOL = "ATe287quS14THv5SjdCbXvBhNaPHepoytjdhHCJJ8Syd"; let tvl = 0;
  globalThis.fetch = async (url) => {
    if (!String(url).includes("pool-discovery-api")) throw new Error("no network in tests");
    return { ok: true, status: 200, json: async () => ({ data: [{ pool_address: POOL, name: "X-SOL", token_x: { symbol: "X", address: "XMint" }, token_y: { symbol: "SOL", address: SOL }, tvl, volume: 4e5, fee_active_tvl_ratio: 0.9, swap_count: 6000, volatility: 2.1, dlmm_params: { bin_step: 1 } }] }) };
  };
  try {
    for (tvl of [5_000, 14_999]) assert.match((await ex.executeTool("deploy_position", { pool_address: POOL, pool_name: "X-SOL", amount_y: 0.4, bins_below: 62, bins_above: 0, adopted: true, owner: "operator" })).reason, /is below the \$15,000 minimum of the degen lane/);
  } finally { globalThis.fetch = real; }
});

// ── derived lanes ────────────────────────────────────────────────────────────────────────────
test("briefing and grader split: an unstamped operator record under the minimum is degen, the bot's is not; the review counts bot closes only", async () => {
  const recs = [{ adopted: true, owner: "operator", entry_tvl: 6_000, pnl_sol: 0.02 }, { owner: "bot", entry_tvl: 6_000, pnl_sol: 0.01 }, { adopted: true, owner: "bot", entry_tvl: 6_000, pnl_sol: 0.01 }];
  assert.match(laneSplitLine(recs), /^🎲 Degen: 1 closed .*Other: 2 closed/);
  assert.equal(laneSplitLine(recs.slice(1)), null);
  const G = await import("../scripts/experiments/lib.js");
  const { EXPERIMENTS } = await import("../scripts/experiments/definitions.js");
  const now = Date.parse("2027-01-10T00:00:00Z");
  const full = recs.map((r, i) => ({ position: `g${i}`, recorded_at: new Date(now - 86_400_000).toISOString(), minutes_held: 60, amount_sol: 1, pnl_pct: 1, pnl_sol_net: 0.01, ...r }));
  const rows = G.laneSplit(full, { cfg: config.screening, now }).windows[0].rows;
  const n = (lane, owner) => rows.find((x) => x.lane === lane && x.owner === owner)?.closes ?? 0;
  assert.deepEqual([n("degen", "operator"), n("degen", "bot"), n("unknown", "bot"), n("unknown", "operator")], [1, 0, 2, 0]);
  const stamped = [...full, { ...full[0], position: "s", tvl_lane: "degen" }];
  const g = G.gradeAll([EXPERIMENTS.find((e) => e.id === "degen-lane")], stamped, { cfg: { degenLaneMode: "enforce" }, now });
  assert.equal(g.experiments[0].metrics.n, 0); assert.equal(g.experiments[0].metrics.live_since, null);
});
