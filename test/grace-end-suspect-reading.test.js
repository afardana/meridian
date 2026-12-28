// Grace end on a suspect reading (review of the degen lane, 2026-12-27): the trailing reference is
// re-based on the first TRUSTED reading after the grace, and no profit rule acts before that.
process.env.OPENAI_API_KEY = "mock-key";
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";

import { test, after, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BASE = "ae98120"; // before this change
const S = await import("../state.js");
const { config } = await import("../config.js");
await S.ensureStateInitialized();

const logs = [];
const orig = { log: console.log, error: console.error };
console.log = (...a) => logs.push(a.join(" "));
console.error = (...a) => logs.push(a.join(" "));
after(() => { Object.assign(console, orig); mock.timers.reset(); });
const logged = (re) => logs.filter((l) => re.test(l));

const T0 = Date.parse("2026-12-28T03:00:00Z");
mock.timers.enable({ apis: ["Date"], now: T0 });
let base = T0;
const at = (min) => mock.timers.setTime(base + min * 60_000); // minutes since the test's start

const setup = (cfg) => {
  Object.assign(cfg.screening, { minTvl: 100_000, degenLaneMode: "enforce", degenMinTvlUsd: 15_000 });
  Object.assign(cfg.management, { degenGraceMinutes: 5, adoptedProfitGraceMinutes: 60, harvestStraddleGraceMinutes: 60, graceShadowEnabled: true, graceLockShadowMode: "shadow" });
};
const MG = (cfg = config) => ({
  ...cfg.management, trailingTakeProfit: true, trailingTriggerPct: 2, trailingDropPct: 1, trailingOvershootPct: 0.5, trailingMinPnlPct: null, takeProfitPct: 45,
  stopLossPct: -15, twapGuardEnabled: false, profitGraceStopLossMode: "paused", graceBackstopStopMode: "shadow", roundTripHarvestEnabled: true, roundTripMinPnlPct: 1, roundTripFrozenTicks: 6, roundTripMinBinsAbove: 5,
});
beforeEach(() => { setup(config); logs.length = 0; base += 86_400_000; at(0); });

let seq = 0;
const row = (pnl, over = {}) => ({ pnl_pct: pnl, effective_pnl_pct: pnl, in_range: true, active_bin: 90, lower_bin: 0, upper_bin: 100, pnl_quality: "valid", pnl_basis: "sol", net_deposit_sol: 1, total_value_usd: 100, ...over });
const read = (P, pnl, over) => S.updatePnlAndCheckExits(P, row(pnl, over), MG());
const suspect = (P, pnl, over = {}) => read(P, pnl, { pnl_pct_suspicious: true, ...over });
function track(over = {}) {
  const P = `GES_${++seq}`;
  S.trackPosition({ position: P, pool: `gp${seq}`, pool_name: `G${seq}-SOL`, strategy: "spot", amount_sol: 1, initial_value_usd: 100, bin_range: { min: 0, max: 100 }, active_bin: 90, adopted: true, ...over });
  return P;
}
const reopen = (P) => { // a restart: the row as persisted
  const pos = S.getTrackedPosition(P);
  const saved = JSON.parse(fs.readFileSync(path.join(process.env.MERIDIAN_DATA_DIR || ROOT, "state.json"), "utf8")).positions[P];
  for (const k of Object.keys(pos)) delete pos[k];
  Object.assign(pos, saved);
};

const KINDS = {
  "adoption, 60 min": { end: 60, start: () => track({ entry_tvl: 200_000 }) },
  "adoption, degen 5 min": { end: 5, start: () => track({ entry_tvl: 42_000 }), latch: true },
  "straddle, 60 min": { end: 60, start: () => { const P = track({ adopted: false, entry_tvl: 200_000 }); S.recordInPlaceStraddle(P, { bin_range: { min: 0, max: 100 }, strategy: "spot" }); return P; } },
  "operator release": { end: 3, start: () => track({ entry_tvl: 200_000 }), release: true },
};
/** Position with an in-grace confirmed peak of 9 %, clock one tick after the end. */
function graceWithPeak(k) {
  const P = k.start();
  at(1); S.confirmPeak(P, 9, 1);
  S.noteGraceShadowReading(P, 9, { confirmTicks: 1 }, MG()); S.noteGraceLockShadowReading(P, 9, { activeBin: 90 }, MG());
  assert.equal(read(P, 9), null);
  assert.equal(S.getTrackedPosition(P).peak_pnl_pct, 9);
  if (k.release) { at(k.end); assert.equal(S.releasePositionProfitGrace(P, MG()).was_active, true); }
  at(k.end + 0.1);
  return P;
}

for (const [name, k] of Object.entries(KINDS)) for (const between of ["nothing", "restart", "hold"]) {
  test(`${name}: suspect at the end, ${between} in between → re-based on the first trusted reading, no profit exit`, () => {
    const P = graceWithPeak(k); const pos = S.getTrackedPosition(P);
    for (const v of [60, 9, -40]) assert.equal(suspect(P, v), null, "no rule on a suspect reading");
    assert.equal(pos.trailing_active, false); assert.equal(pos.peak_pnl_pct, 9); assert.equal(pos.profit_grace_active, true);
    assert.equal(logged(/\[GRACE_END\]/).length, 0, "nothing re-based yet, nothing claimed");
    // The log-only records and the latch keep the real end.
    const endIso = new Date(base + (k.end + 0.1) * 60_000).toISOString();
    assert.equal(pos.profit_grace_ended_at, k.latch ? endIso : undefined);
    for (const f of ["grace_shadow", "grace_lock_shadow"]) {
      assert.equal(pos[f].ended_by, k.release ? "release" : "timer", f);
      assert.equal(pos[f].end_pct, 9, f);
      if (!k.release) assert.equal(pos[f].ended_at, endIso, f);
    }
    const records = JSON.stringify([pos.grace_shadow, pos.grace_lock_shadow]);
    if (between === "restart") reopen(P);
    if (between === "hold") {
      S.setPositionHold(P, true, "test"); at(k.end + 1); assert.equal(read(P, 9), null);
      S.setPositionHold(P, false);
    }
    at(k.end + 2);
    const now = S.getTrackedPosition(P);
    assert.equal(read(P, -8), null, "no trailing exit against the in-grace peak");
    assert.equal(now.peak_pnl_pct, -8); assert.equal(now.profit_grace_active, false); assert.equal(now.trailing_active, false);
    const ends = logged(/\[GRACE_END\]/);
    assert.equal(ends.length, 1); assert.match(ends[0], /re-based from 9\.00% to the current -8\.00%/);
    for (const v of [-7, -7.5, 1]) assert.equal(read(P, v), null);
    assert.equal(logged(/\[GRACE_END\]/).length, 1);
    assert.equal(JSON.stringify([now.grace_shadow, now.grace_lock_shadow]), records, "written once");
    // Profit rules work normally afterwards.
    S.confirmPeak(P, 5, 1); assert.equal(read(P, 5), null); assert.equal(read(P, 3)?.action, "TRAILING_TP");
  });
}

test("stops: never on the suspect tick, live from the first trusted reading; the backstop does not fire after the end", () => {
  for (const k of Object.values(KINDS)) {
    base += 86_400_000; at(0);
    const P = graceWithPeak(k); const pos = S.getTrackedPosition(P);
    assert.equal(suspect(P, -30), null);
    assert.equal(pos.grace_backstop ?? null, null);
    assert.equal(read(P, -16)?.action, "STOP_LOSS");
    assert.equal(pos.peak_pnl_pct, -16, "the same reading re-bases");
  }
});

test("take-profit and harvest wait for the re-base, then act on that reading as at a normal grace end", () => {
  const P = graceWithPeak(KINDS["adoption, degen 5 min"]);
  assert.equal(suspect(P, 50), null);
  assert.equal(read(P, 50)?.action, "TAKE_PROFIT");
  base += 86_400_000; at(0);
  const Q = track({ entry_tvl: 42_000 }); const above = { active_bin: 120, in_range: false };
  for (let i = 0; i < 8; i++) { at(1 + i * 0.1); assert.equal(read(Q, 3, above), null); }
  at(5.1); assert.equal(suspect(Q, 3, above), null);
  assert.equal(read(Q, 3, above)?.action, "ROUND_TRIP_HARVEST");
});

test("a reading of -90 % or less on a position that still holds value, or no reading, does not re-base either", () => {
  const P = graceWithPeak(KINDS["adoption, degen 5 min"]); const pos = S.getTrackedPosition(P);
  assert.equal(read(P, -97), null); assert.equal(read(P, null), null);
  assert.equal(pos.peak_pnl_pct, 9); assert.equal(logged(/\[GRACE_END\]/).length, 0);
  assert.equal(read(P, -8), null); assert.equal(pos.peak_pnl_pct, -8);
});

test("a capital change at the grace end: settles first, one re-base on the first trusted reading of the new capital", () => {
  for (const order of ["suspect-first", "capital-first"]) {
    base += 86_400_000; at(0); logs.length = 0;
    const P = graceWithPeak(KINDS["adoption, degen 5 min"]); const pos = S.getTrackedPosition(P);
    if (order === "suspect-first") assert.equal(suspect(P, 8), null);
    assert.equal(read(P, 8, { net_deposit_sol: 2 }), null, "the capital lands: this reading decides nothing");
    assert.ok(pos.capital_rebase_pending); assert.equal(pos.profit_grace_active, true);
    assert.equal(suspect(P, 4, { net_deposit_sol: 2 }), null);
    assert.ok(pos.capital_rebase_pending); assert.equal(logged(/\[GRACE_END\]/).length, 0);
    assert.equal(read(P, -4, { net_deposit_sol: 2 }), null);
    assert.equal(pos.capital_rebase_pending, null); assert.equal(pos.peak_pnl_pct, -4);
    assert.equal(logged(/\[GRACE_END\]/).length, 1); assert.equal(pos.trailing_active, false);
  }
});

test("a straddle while the re-base is pending opens its own grace; one [GRACE_END] at its end", () => {
  const P = graceWithPeak(KINDS["adoption, degen 5 min"]);
  suspect(P, 9);
  S.recordInPlaceStraddle(P, { bin_range: { min: 0, max: 100 }, strategy: "spot" });
  assert.equal(read(P, 7), null); assert.equal(logged(/\[GRACE_END\]/).length, 0);
  at(11); assert.equal(read(P, 1), null);
  assert.equal(logged(/\[GRACE_END\]/).length, 1); assert.equal(S.getTrackedPosition(P).peak_pnl_pct, 1);
});

test("trusted grace-end reading: exits, rows and logs equal the base commit on random sequences", async (t) => {
  let tar;
  try { tar = execFileSync("git", ["archive", BASE], { cwd: ROOT, maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "ignore"] }); } catch { t.skip(`base commit ${BASE} not available`); return; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ges-base-"));
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  execFileSync("tar", ["-x", "-C", dir], { input: tar });
  let nm = ROOT; while (!fs.existsSync(path.join(nm, "node_modules"))) nm = path.dirname(nm);
  fs.symlinkSync(fs.realpathSync(path.join(nm, "node_modules")), path.join(dir, "node_modules"));
  const B = await import(path.join(dir, "state.js")); const { config: bcfg } = await import(path.join(dir, "config.js"));
  await B.ensureStateInitialized();
  const stat = { ends: 0, suspects: 0, exits: {} };
  const run = (X, cfg, count) => {
    setup(cfg); const mg = MG(cfg);
    let s = 41; const rnd = () => { s = (s * 1103515245 + 12345) % 2147483648; return s / 2147483648; };
    const out = []; let clock = T0 + 400 * 86_400_000;
    for (let k = 0; k < 60; k++) {
      const P = `GESD_${k}`; let net = 1, pnl = 0, bin = 90, held = false;
      clock += 3_600_000; mock.timers.setTime(clock); logs.length = 0;
      X.trackPosition({ position: P, pool: `d${k}`, pool_name: `D${k}-SOL`, strategy: "spot", amount_sol: 1, initial_value_usd: 100, bin_range: { min: 0, max: 100 }, active_bin: 90, adopted: k % 4 !== 0, entry_tvl: [8_000, 42_000, 200_000][k % 3], token_age_hours: k % 5 ? null : 3 });
      const pos = X.getTrackedPosition(P);
      if (k % 4 === 0) X.recordInPlaceStraddle(P, { bin_range: { min: 0, max: 100 }, strategy: "spot" });
      for (let i = 0; i < 70; i++) {
        clock += rnd() < 0.2 ? 300_000 : 20_000; mock.timers.setTime(clock);
        const ev = rnd();
        if (ev < 0.01) { X.releasePositionProfitGrace(P, mg); } else if (ev < 0.02) { held = !held; X.setPositionHold(P, held, "x"); } else if (ev < 0.03) net *= 1.5; else if (ev < 0.04) X.recordInPlaceStraddle(P, { bin_range: { min: 0, max: 100 }, strategy: "spot" });
        pnl += (rnd() - 0.5) * (rnd() < 0.1 ? 20 : 3); if (rnd() < 0.3) bin = Math.round(rnd() * 160 - 20);
        // A suspect reading anywhere except where the re-base of an ended grace is due.
        const due = pos.profit_grace_active === true && !(X.profitGraceRemainingMin(pos, mg) > 0);
        const bad = rnd() < 0.2 && !due;
        const v = bad ? pnl + 40 : Math.max(-80, pnl);
        if (count) { stat.suspects += bad; stat.ends += due && !held; }
        const r = row(v, { active_bin: bin, in_range: bin >= 0 && bin <= 100, net_deposit_sol: net, pnl_pct_suspicious: bad, fee_per_tvl_24h: 5, age_minutes: i });
        if (!held && !bad) { X.confirmPeak(P, v, 2); X.noteGraceShadowReading(P, v, { confirmTicks: 2 }, mg); X.noteGraceLockShadowReading(P, v, { activeBin: bin }, mg); }
        const e = X.updatePnlAndCheckExits(P, r, mg);
        const g = held ? null : X.registerExitSignal(P, e, {});
        if (count && e) stat.exits[e.action] = (stat.exits[e.action] || 0) + 1;
        out.push(JSON.stringify([k, i, e, g]));
      }
      out.push(JSON.stringify(pos)); out.push(logs.filter((l) => l.includes(`D${k}-SOL`) || l.includes(P)).join("\n"));
    }
    return out;
  };
  const b = run(B, bcfg, false); const n = run(S, config, true);
  for (let i = 0; i < b.length; i++) if (b[i] !== n[i]) assert.equal(n[i], b[i], `entry ${i}`);
  assert.equal(n.length, b.length);
  assert.ok(stat.ends > 40 && stat.suspects > 300, JSON.stringify(stat));
  for (const a of ["TRAILING_TP", "STOP_LOSS"]) assert.ok(stat.exits[a] > 10, JSON.stringify(stat));
  t.diagnostic(JSON.stringify(stat));
});
