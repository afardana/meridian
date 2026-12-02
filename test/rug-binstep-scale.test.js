process.env.OPENAI_API_KEY = "mock-key";
process.env.OPENROUTER_API_KEY = "mock-key";
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";

// The in-range rug rules count bins at the pool's bin step (2026-12-02). Operator, after
// STONK-SOL 2Nb826ni (bin step 20, ◎3.0) was closed at −3.46 % by the calm-pair in-range rule
// on "15 bins at 9.0 b/min ≥ 7.5" — a 3 % dip that then recovered: "Please scale the threshold
// then." A hit must also clear the thresholds after × min(1, binStep / 100) (rugBinStepScaling).

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const { binStepScale, resolveBinStep, binStepScalingEnabled, rugBinStepScaleFor, binStepEquivalentNote, advanceRugBinStepHeld, rugBinStepHeldLine } = await import("../bin-step-scale.js");
const { evaluateRugLatch, rugPersistConfig, inRangeRugHit, inRangeRugCheck, rugLatchReason, RUG_PERSIST_MIN_VALUATIONS } = await import("../rug-latch.js");
const { createCrashRegimeState, evaluateCrashRegime, formatCrashRegimeReason } = await import("../crash-regime.js");
const { repeatCountsAsFresh } = await import("../valuation-jump.js");

const DETECTOR = { rugBinsPerMin: 12, rugMinBinsDropped: 10, rugMaxPnlPct: -3, rugWindowSec: 300, rugMinSpanSec: 60 };
const ON = { ...DETECTOR, rugPersistMode: "enforce", rugPersistSec: 30, rugPersistRecoveryBins: 3, rugBinStepScaling: true };
const OFF = { ...ON, rugBinStepScaling: false };

// index.js assessValuation: a distinct (pnl, bin) is fresh; an unchanged one again after 30 s.
function freshTracker(reconfirmMs = 30_000) {
  let key = null, freshAt = 0;
  return (t, bin, pnl) => {
    const k = `${pnl}|${bin}`;
    if (k !== key) { key = k; freshAt = t; return true; }
    if (repeatCountsAsFresh({ lastFreshAt: freshAt, now: t, reconfirmMs })) { freshAt = t; return true; }
    return false;
  };
}

// The poller's two in-range rug paths (index.js), one reading per tick: detectInRangeRug's
// trail (push, trim rugWindowSec) → inRangeRugCheck → the latch (the UNSCALED hit, plus the
// scale gate: fires only once the scaled check has passed since arming); the calm-pair rule
// (in-range half enforce). Does not stop at a fire, so the settings compare tick by tick.
function simulate(rows, { lower, binStep, cfg, profile = {} }) {
  const trail = [];
  const fresh = freshTracker();
  const regime = createCrashRegimeState();
  const latchCfg = rugPersistConfig(cfg);
  let latch = { latch: null, last_low: null };
  const out = [];
  for (const [t, bin, pnl] of rows) {
    const isFresh = fresh(t, bin, pnl);
    trail.push({ t, bin });
    while (trail.length && trail[0].t < t - cfg.rugWindowSec * 1000) trail.shift();
    const rc = inRangeRugCheck(trail, { activeBin: bin, lowerBin: lower, pnlPct: pnl, binStep }, cfg);
    const scaleGate = rc.scale < 1 ? { applies: true, pass: !!rc.hit } : null; // as index.js
    const lr = evaluateRugLatch(latch, { bin, pnl, fresh: isFresh, suspect: false, hit: rc.rawHit, scaleGate }, latchCfg, t);
    latch = lr.state;
    const cr = evaluateCrashRegime(regime, { t, bin, pnl, lower, fresh: isFresh, binStep }, profile, cfg);
    out.push({
      t, bin, pnl,
      rugHit: !!rc.hit, rugRaw: !!rc.rawHit, rugHeld: rc.heldBack, rugReason: rc.hit?.reason ?? null,
      latch: lr.action, latchState: lr.state, latchElapsed: lr.elapsedSec, heldByScale: !!lr.heldByScale,
      calmHit: cr.where === "in-range" && cr.hit, calmHeld: cr.heldBack,
      calmFire: cr.fire && cr.where === "in-range", calmReason: cr.fire ? formatCrashRegimeReason(cr, lower, bin) : null,
      cr,
    });
  }
  return out;
}

const STONK = JSON.parse(fs.readFileSync(new URL("./fixtures/rug-binstep-stonk.json", import.meta.url), "utf8"));
const WIB = (hms) => Date.parse(`${STONK.date}T${hms}${STONK.tz}`);
const stonkRows = () => STONK.rows.map(([hms, bin, pnl]) => [WIB(hms), bin, pnl]);
const STONK_PROFILE = { entry_tvl: STONK.entry_tvl }; // volatility / token age unknown → calm-eligible
const hmsOf = (t) => new Date(t + 7 * 3600_000).toISOString().slice(11, 19);

// ── the helper ────────────────────────────────────────────────────────────────────────────
test("binStepScale: min(1, binStep / 100) for a finite number > 0, anything else 1", () => {
  for (const v of [0, -20, NaN, Infinity, -Infinity, "20", "abc", null, undefined, {}, [20]]) assert.equal(binStepScale(v), 1, String(v));
  assert.equal(binStepScale(20), 0.2);
  assert.equal(binStepScale(50), 0.5);
  assert.equal(binStepScale(100), 1);
  assert.equal(binStepScale(125), 1);
  assert.equal(binStepScale(250), 1);
  assert.equal(binStepScale(1), 0.01);
  assert.equal(binStepScale(20, { reference: 80 }), 0.25);
  assert.equal(binStepScale(20, { reference: 0 }), 0.2, "a bad reference falls back to 100");
  assert.equal(resolveBinStep(undefined, 20), 20);
  assert.equal(resolveBinStep(80, 20), 80);
  assert.equal(resolveBinStep(null, "20"), 20, "a clean numeric string reads as its number");
  assert.equal(resolveBinStep("12.5"), 12.5);
  for (const v of [" 20", "20x", "-5", "0", "", "1e2", "0x14"]) assert.equal(resolveBinStep(v), null, JSON.stringify(v));
  assert.equal(resolveBinStep(null, 0, NaN, -3), null);
  assert.equal(binStepScalingEnabled({}), true);
  assert.equal(binStepScalingEnabled({ rugBinStepScaling: false }), false);
  assert.equal(binStepScalingEnabled({ rugBinStepScaling: "false" }), false);
  assert.equal(rugBinStepScaleFor(20, { rugBinStepScaling: false }), 1);
  assert.equal(rugBinStepScaleFor(20, {}), 0.2);
  assert.equal(binStepEquivalentNote(60, 20, 0.2), " (bin step 20: = 12.0 bins at bin step 100)");
  assert.equal(binStepEquivalentNote(60, 100, 1), "");
  assert.equal(binStepEquivalentNote(60, null, undefined), "");
});

// ── STONK-SOL 2026-12-02 ─────────────────────────────────────────────────────────────────
test("STONK-SOL, key off: the calm-pair in-range rule fires at 05:39:17 with the live reason; the latch never hits", () => {
  const sim = simulate(stonkRows(), { lower: STONK.lower_bin, binStep: STONK.bin_step, cfg: OFF, profile: STONK_PROFILE });
  const fire = sim.find((x) => x.calmFire);
  assert.ok(fire, "fires");
  assert.equal(hmsOf(fire.t), STONK.live_fire_at);
  assert.equal(fire.pnl, -3.46);
  assert.equal(fire.calmReason, "in-range rug (calm regime) 15 bins at 9.0 b/min ≥ 7.5; pair noise p95 3 bins/60s");
  // 05:37:57 is a violent in-range hit, but 05:38:07 → 05:38:57 sit below the range (−3781 < −3780):
  // the below-range half resets the in-range streak, so the fire waits for 05:39:02 (hit) + 05:39:17 (fresh).
  assert.equal(sim.filter((x) => x.calmFire).length >= 1, true);
  assert.equal(sim.some((x) => x.rugHit || x.rugHeld), false, "the latch detector never hit (span < 60 s, or < 12 b/min)");
  assert.equal(sim.some((x) => x.latch === "arm"), false);
});

test("STONK-SOL, key on (bin step 20): no hit, no arm, no close; the held-back hits are recorded", () => {
  const sim = simulate(stonkRows(), { lower: STONK.lower_bin, binStep: STONK.bin_step, cfg: ON, profile: STONK_PROFILE });
  assert.equal(sim.some((x) => x.calmFire), false);
  assert.equal(sim.some((x) => x.calmHit), false);
  assert.equal(sim.some((x) => x.rugHit), false);
  assert.equal(sim.some((x) => x.latch !== "none"), false);
  const held = sim.filter((x) => x.calmHeld);
  assert.ok(held.length >= 2, "05:37:57 and 05:39:02 onwards are held back");
  const at = held.find((x) => hmsOf(x.t) === "05:39:17");
  assert.equal(at.calmHeld.drop, 15);
  assert.equal(at.calmHeld.scale, 0.2);
  assert.equal(at.calmHeld.binStep, 20);
  // the record helper and the line
  let rec = null;
  for (const x of held) rec = advanceRugBinStepHeld(rec, { rule: "calm_regime", bins: x.calmHeld.drop, binStep: 20, pnl: x.pnl }, x.t).rec;
  assert.equal(rec.count, held.length);
  assert.equal(rec.rule, "calm_regime");
  assert.equal(rec.bin_step, 20);
  assert.equal(rec.pnl_pct_at_first, held[0].pnl);
  assert.equal(rec.worst_pnl_pct, Math.min(...held.map((x) => x.pnl)));
  assert.equal(rugBinStepHeldLine("STONK-SOL", { bins: 15, binStep: 20, scale: 0.2, rule: "calm_regime" }),
    "[RUG_BINSTEP] STONK-SOL: 15 bins at bin step 20 = 3.0 step-100 bins — under the in-range rug thresholds, not a hit (calm-pair rule, in range) (rugBinStepScaling=true)");
});

test("STONK-SOL at bin step 100 or unknown: the key changes nothing", () => {
  for (const binStep of [100, 125, null]) {
    const on = simulate(stonkRows(), { lower: STONK.lower_bin, binStep, cfg: ON, profile: STONK_PROFILE });
    const off = simulate(stonkRows(), { lower: STONK.lower_bin, binStep, cfg: OFF, profile: STONK_PROFILE });
    assert.deepEqual(on.map((x) => [x.calmFire, x.calmReason, x.rugHit, x.latch]), off.map((x) => [x.calmFire, x.calmReason, x.rugHit, x.latch]), String(binStep));
  }
});

// ── bin step 100 fixtures fire identically with the key on ──────────────────────────────────
test("FTR-SOL fixture (bin step 100): the latch arms / cancels on the same ticks with the same reasons, key on or off", () => {
  const fx = JSON.parse(fs.readFileSync(new URL("./fixtures/rug-latch-ftr.json", import.meta.url), "utf8"));
  const t0 = Date.parse(fx.fire_at);
  const rows = fx.ticks.map(([ms, bin, pnl]) => [t0 + ms, bin, pnl]);
  const on = simulate(rows, { lower: fx.lower_bin, binStep: 100, cfg: ON });
  const off = simulate(rows, { lower: fx.lower_bin, binStep: 100, cfg: OFF });
  assert.ok(off.some((x) => x.latch === "arm"), "the fixture arms");
  assert.deepEqual(on.map((x) => [x.rugHit, x.rugReason, x.latch]), off.map((x) => [x.rugHit, x.rugReason, x.latch]));
  assert.equal(on.some((x) => /bin step/.test(x.rugReason ?? "")), false, "scale 1: reason text unchanged");
});

test("mucron-SOL replay (bin step 100): the latch fires at the same tick with the same reason, key on or off", () => {
  const W = (hms) => Date.parse(`2026-10-18T${hms}+07:00`);
  const rows = [[W("21:06:18"), -491, 3.7], [W("21:06:23"), -494, 3.3], [W("21:06:28"), -496, 3.05], [W("21:06:33"), -497, 2.9]];
  for (let t = W("21:06:38"); t < W("21:10:38"); t += 5000) {
    const odd = ((t - W("21:06:38")) / 5000) % 2 === 1;
    rows.push([t, odd ? -499 : -498, odd ? 2.62 : 2.71]);
  }
  for (const [h, b, p] of [
    ["21:10:38", -498, 2.71], ["21:10:43", -504, 0.6], ["21:10:48", -512, -1.5], ["21:10:53", -518, -3.37],
    ["21:10:58", -519, -3.7], ["21:11:03", -519, -3.7], ["21:11:08", -518, -3.4], ["21:11:13", -523, -5.4],
    ["21:11:18", -535, -11.5], ["21:11:23", -550, -20.7], ["21:11:28", -549, -20.2], ["21:11:33", -549, -20.0],
    ["21:11:38", -549, -19.8], ["21:11:43", -550, -20.4], ["21:11:48", -549, -19.9], ["21:11:53", -549, -19.6],
    ["21:11:58", -549, -19.4], ["21:12:03", -549, -19.3], ["21:12:08", -549, -19.2], ["21:12:13", -550, -19.6],
  ]) rows.push([W(h), b, p]);
  const on = simulate(rows, { lower: -549, binStep: 100, cfg: ON });
  const off = simulate(rows, { lower: -549, binStep: 100, cfg: OFF });
  const fireOn = on.find((x) => x.latch === "fire"), fireOff = off.find((x) => x.latch === "fire");
  assert.ok(fireOff, "the replay fires");
  assert.equal(fireOn.t, fireOff.t);
  const reason = (x) => rugLatchReason(x.latchState.latch, { elapsedSec: x.latchElapsed, pnl: x.pnl, bin: x.bin });
  assert.equal(reason(fireOn), reason(fireOff));
  assert.match(reason(fireOn), /^In-range rug \(latched \d+s\): 51 bins\/60s from the window high -498/);
  assert.doesNotMatch(reason(fireOn), /bin step/);
});

// ── a real rug at a low bin step still fires ─────────────────────────────────────────────────
test("bin step 20: 80 bins in 60 s at −14 % (16 step-100 bins) still arms and fires the latch, and the calm rule fires", () => {
  const t0 = Date.parse("2026-12-02T00:00:00Z");
  const rows = [];
  for (let i = 0; i < 360; i++) rows.push([t0 + i * 5000, -1000 - (i % 3), -0.5 - (i % 3) * 0.1]); // 30 min quiet
  const tq = t0 + 360 * 5000;
  for (let k = 1; k <= 12; k++) rows.push([tq + k * 5000, -1002 - Math.round((80 * k) / 12), -0.6 - (13.4 * k) / 12]); // 80 bins / 60 s → −14 %
  for (let k = 13; k <= 24; k++) rows.push([tq + k * 5000, -1082 - (k % 2), -14 - (k % 2) * 0.2]); // holds at the low
  const sim = simulate(rows, { lower: -1150, binStep: 20, cfg: ON, profile: { entry_tvl: 400_000 } });
  const arm = sim.find((x) => x.latch === "arm");
  assert.ok(arm, "arms (on the unscaled hit, as before)");
  assert.match(arm.latchState.latch.reason, /^in-range rug \d+ bins\/\d+s from the window high -1000 .* \(bin step 20: = \d+\.\d bins at bin step 100\)$/);
  const fire = sim.find((x) => x.latch === "fire");
  assert.ok(fire && fire.t - arm.t >= 30_000, "fires after the 30 s hold");
  assert.equal(fire.latchState.latch.scaled_seen, true, "only once the scaled check passed");
  const off = simulate(rows, { lower: -1150, binStep: 20, cfg: OFF, profile: { entry_tvl: 400_000 } });
  assert.equal(off.find((x) => x.latch === "fire").t <= fire.t, true, "never earlier than without scaling");
  assert.match(rugLatchReason(fire.latchState.latch, { elapsedSec: fire.latchElapsed, pnl: fire.pnl, bin: fire.bin }), /^In-range rug \(latched \d+s\): .*\(bin step 20: = \d+\.\d bins at bin step 100\);/);
  const calm = sim.find((x) => x.calmFire);
  assert.ok(calm, "the calm-pair rule fires too");
  assert.match(calm.calmReason, /^in-range rug \(calm regime\) \d+ bins at .* \(bin step 20: = \d+\.\d bins at bin step 100\)$/);
});

// ── property: on ⊆ off; identical at bin step ≥ 100 or unknown ───────────────────────────────
function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (s + 0x6d2b79f5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
function randomCase(seed) {
  const r = rng(seed);
  const pick = r();
  const binStep = pick < 0.08 ? null : pick < 0.12 ? "abc" : pick < 0.3 ? 100 + Math.round(r() * 150) : 1 + Math.floor(r() * 99);
  const perBin = (typeof binStep === "number" ? binStep : 100) / 100 * 0.9; // pnl % per bin, roughly
  const t0 = Date.parse("2026-12-02T00:00:00Z");
  const start = -500;
  const lower = start - (20 + Math.floor(r() * 80));
  const rows = [];
  let bin = start, t = t0;
  const n = 120 + Math.floor(r() * 200);
  for (let i = 0; i < n; i++) {
    t += 3000 + Math.floor(r() * 4000);
    const u = r();
    if (u < 0.04) bin -= 5 + Math.floor(r() * 90);       // a sharp step down
    else if (u < 0.07) bin += 2 + Math.floor(r() * 8);   // a bounce
    else if (u < 0.5) bin += Math.floor(r() * 3) - 1;    // noise
    // else unchanged (repeat valuations)
    const pnl = Math.round(((bin - start) * perBin + (r() - 0.5) * 0.4) * 100) / 100;
    rows.push([t, bin, r() < 0.1 && rows.length ? rows[rows.length - 1][2] : pnl]);
  }
  const cfg = { crashRegimeNoisePrior: r() < 0.5 ? 2 : 6, crashRegimeViolentPersistSec: r() < 0.3 ? 0 : 30 };
  return { rows, lower, binStep, cfg, profile: { entry_tvl: 400_000 } };
}

test("property (2,400 seeded sequences, bin steps 1–250 and unknown): key on ⊆ key off per tick, both rules; identical at ≥ 100 or unknown", (t) => {
  let nScaled = 0, rugHeld = 0, calmHeld = 0, calmFiresOff = 0, latchFiresOff = 0, latchFiresOn = 0, heldByScale = 0;
  const strip = (st) => st?.latch ? { ...st, latch: { ...st.latch, scaled_seen: undefined, reason: undefined } } : st;
  for (let seed = 1; seed <= 2400; seed++) {
    const c = randomCase(seed);
    const on = simulate(c.rows, { lower: c.lower, binStep: c.binStep, cfg: { ...ON, ...c.cfg }, profile: c.profile });
    const off = simulate(c.rows, { lower: c.lower, binStep: c.binStep, cfg: { ...OFF, ...c.cfg }, profile: c.profile });
    const scaled = typeof c.binStep === "number" && c.binStep < 100;
    if (!scaled) {
      assert.deepEqual(on.map((x) => [x.rugHit, x.rugReason, x.latch, x.latchState, x.calmHit, x.calmFire, x.calmReason]),
        off.map((x) => [x.rugHit, x.rugReason, x.latch, x.latchState, x.calmHit, x.calmFire, x.calmReason]), `seed ${seed}`);
      assert.equal(on.some((x) => x.rugHeld || x.calmHeld), false);
      continue;
    }
    nScaled++;
    for (let i = 0; i < on.length; i++) {
      if (on[i].rugHit) assert.ok(off[i].rugHit, `seed ${seed} tick ${i}: rug hit on ⊄ off`);
      if (on[i].calmHit) assert.ok(off[i].calmHit, `seed ${seed} tick ${i}: calm hit on ⊄ off`);
      if (on[i].calmFire) assert.ok(off[i].calmFire, `seed ${seed} tick ${i}: calm fire on ⊄ off`);
      // the latch runs on the unscaled hit: same arm / cancel / expire, same state (bar the flag and
      // the reason suffix); a fire with the key on is a fire with the key off on the same tick
      assert.deepEqual(strip(on[i].latchState), strip(off[i].latchState), `seed ${seed} tick ${i}: latch state`);
      if (on[i].latch === "fire") assert.equal(off[i].latch, "fire", `seed ${seed} tick ${i}: latch fire on ⊄ off`);
      else if (on[i].latch !== off[i].latch) assert.ok(on[i].latch === "hold" && on[i].heldByScale && off[i].latch === "fire", `seed ${seed} tick ${i}`);
      assert.equal(!!on[i].rugHeld, off[i].rugHit && !on[i].rugHit, `seed ${seed} tick ${i}: rug heldBack`);
      assert.equal(!!on[i].calmHeld, off[i].calmHit && !on[i].calmHit, `seed ${seed} tick ${i}: calm heldBack`);
      if (on[i].rugHeld) rugHeld++;
      if (on[i].calmHeld) calmHeld++;
      if (on[i].heldByScale) heldByScale++;
    }
    calmFiresOff += off.filter((x) => x.calmFire).length;
    latchFiresOff += off.filter((x) => x.latch === "fire").length;
    latchFiresOn += on.filter((x) => x.latch === "fire").length;
  }
  assert.ok(nScaled > 1500, `scaled cases ${nScaled}`);
  assert.ok(rugHeld > 0 && calmHeld > 0 && heldByScale > 0, `both rules held something back (${rugHeld} / ${calmHeld} / ${heldByScale})`);
  assert.ok(calmFiresOff > 0 && latchFiresOn > 0 && latchFiresOn < latchFiresOff, "the generator exercises fires on both sides");
  t.diagnostic(`scaled ${nScaled}; held back: detector ${rugHeld}, calm ${calmHeld} ticks, latch fire moments ${heldByScale}; latch fire ticks on/off ${latchFiresOn}/${latchFiresOff}; key-off calm fires ${calmFiresOff}`);
});

test("re-arm low: a small dip arms the latch with the key on too (same re-arm low as before), so a later drop above that low stays blocked", () => {
  // Bin step 20. A 12-bin dip (2.4 step-100 bins) arms the latch in both settings (with the key on
  // it can only fire once the move reaches rug size); a 3-bin bounce cancels it (re-arm low
  // −1012). The price then runs 70 bins up and drops 66 bins in 60 s (13.2 step-100 bins) to
  // −1005 — above that low: "not re-armed — needs a new low" in both settings, nothing fires.
  const t0 = Date.parse("2026-12-02T00:00:00Z");
  const rows = [];
  for (let s = 0; s <= 60; s += 5) rows.push([t0 + s * 1000, -1000, -2.0]);
  for (let s = 65; s <= 120; s += 5) rows.push([t0 + s * 1000, -1000 - Math.round(((s - 60) * 12) / 60), -4.0 - (s - 60) / 100]);
  rows.push([t0 + 125_000, -1009, -3.6]);                                    // +3 bins: cancel
  for (let k = 1; k <= 14; k++) rows.push([t0 + 125_000 + k * 5000, -1009 + k * 5, -3.2]); // up to −939
  const tTop = t0 + 195_000;
  for (let k = 1; k <= 12; k++) rows.push([tTop + k * 5000, -939 - Math.round((66 * k) / 12), -3.5 - k * 0.01]); // −1005 at +60 s
  for (let k = 13; k <= 22; k++) rows.push([tTop + k * 5000, -1005, -3.8 - (k % 2) * 0.01]);
  const on = simulate(rows, { lower: -2000, binStep: 20, cfg: ON });
  const off = simulate(rows, { lower: -2000, binStep: 20, cfg: OFF });
  for (const sim of [on, off]) {
    assert.ok(sim.some((x) => x.latch === "arm"), "the small dip arms");
    assert.ok(sim.some((x) => x.latch === "cancel"), "and is cancelled");
    assert.equal(sim.some((x) => x.latch === "fire"), false, "the later drop is blocked by the re-arm low");
  }
  const arm = on.find((x) => x.latch === "arm");
  assert.ok(arm.rugHeld && !arm.latchState.latch.scaled_seen, "armed on a held-back hit, flag not set");
  assert.ok(on.some((x) => x.rugHit), "the later drop is a scaled hit");
  assert.deepEqual(on.map((x) => x.latch), off.map((x) => x.latch));
});

test("cancel and hit on the same tick: the hit is not used to arm (as before), so the key on never arms there first", () => {
  // The latch cancels on a 3-bin recovery while the detector still hits; the unscaled latch is
  // not re-armed on that tick, and with the key on it is the same latch — no earlier fire.
  const t0 = Date.parse("2026-12-02T00:00:00Z");
  const rows = [];
  for (let s = 0; s <= 60; s += 5) rows.push([t0 + s * 1000, -1000, -2.0]);
  for (let s = 65; s <= 120; s += 5) rows.push([t0 + s * 1000, -1000 - Math.round(((s - 60) * 70) / 60), -10 - (s - 60) / 10]); // 70 bins / 60 s
  rows.push([t0 + 125_000, -1067, -15.4]); // +3 from the low −1070: cancel; still a (scaled) hit
  for (let k = 1; k <= 12; k++) rows.push([t0 + 125_000 + k * 5000, -1072 - k, -16 - k * 0.1]);
  const on = simulate(rows, { lower: -2000, binStep: 20, cfg: ON });
  const off = simulate(rows, { lower: -2000, binStep: 20, cfg: OFF });
  const i = on.findIndex((x) => x.latch === "cancel");
  assert.ok(i > 0 && on[i].rugRaw, "cancel on a hit tick");
  assert.deepEqual(on.map((x) => x.latch), off.map((x) => x.latch));
});

// ── differential against the latch as it was (verbatim copy of b115608 rug-latch.js) ─────────
const numP = (v) => (v == null || v === "" ? NaN : Number(v));
function parentInRangeRugHit(trail, { activeBin, lowerBin, pnlPct }, cfg = {}) {
  if (!Number.isFinite(activeBin) || !Number.isFinite(lowerBin)) return null;
  if (activeBin < lowerBin) return null;                              // GATE 1: in-range only (below = crash detector's turf)
  if (!Number.isFinite(pnlPct) || pnlPct > Number(cfg.rugMaxPnlPct ?? -3)) return null; // GATE 2: already losing
  if (!Array.isArray(trail) || trail.length < 2) return null;
  const last = trail[trail.length - 1];
  let high = null;                                                    // the window high, most recent occurrence
  for (let i = trail.length - 1; i >= 0; i--) {
    const b = Number(trail[i]?.bin);
    if (Number.isFinite(b) && (high == null || b > high.bin)) high = { t: trail[i].t, bin: b };
  }
  if (!high) return null;
  const spanSec = (last.t - high.t) / 1000;
  if (spanSec < Number(cfg.rugMinSpanSec ?? 60)) return null;         // GATE 3a: min time base, from the high
  const binsDropped = high.bin - last.bin;
  if (binsDropped < Number(cfg.rugMinBinsDropped ?? 10)) return null; // GATE 3b: min depth below the high
  const binsPerMin = binsDropped / (spanSec / 60);
  if (binsPerMin < Number(cfg.rugBinsPerMin ?? 12)) return null;      // GATE 3c: velocity high-to-current
  return {
    rug: true,
    binsDropped,
    spanSec,
    binsPerMin,
    highBin: high.bin,
    reason: `in-range rug ${binsDropped} bins/${spanSec.toFixed(0)}s from the window high ${high.bin} ` +
            `(${binsPerMin.toFixed(1)} b/min ≥ ${cfg.rugBinsPerMin ?? 12}, pnl ${pnlPct.toFixed(2)}% ≤ ${cfg.rugMaxPnlPct ?? -3}%)`,
  };
}
function parentEvaluateRugLatch(state, reading, cfg, nowMs = Date.now()) {
  const c = cfg?.persistSec != null ? cfg : rugPersistConfig(cfg);
  const prev = { latch: state?.latch ?? null, last_low: Number.isFinite(numP(state?.last_low)) ? numP(state.last_low) : null };
  const bin = numP(reading?.bin);
  const pnl = numP(reading?.pnl);
  const hit = reading?.hit || null;

  if (c.mode === "off") {
    const cleared = prev.latch != null || prev.last_low != null;
    return { action: hit ? "fire" : "none", immediate: !!hit, state: { latch: null, last_low: null }, changed: cleared };
  }

  const latch = prev.latch;
  if (latch) {
    const armedMs = Date.parse(latch.armed_at);
    if (!Number.isFinite(armedMs) || nowMs - armedMs > c.windowSec * 1000) {
      const low = Number.isFinite(numP(latch.low_bin)) ? numP(latch.low_bin) : null;
      return { action: "expire", state: { latch: null, last_low: parentLowerOf(prev.last_low, low) }, changed: true };
    }
  }
  if (reading?.suspect === true || !Number.isFinite(bin)) return { action: "none", state: prev, changed: false };

  if (!latch) {
    if (!hit) return { action: "none", state: prev, changed: false };
    if (prev.last_low != null && !(bin < prev.last_low)) {
      return { action: "none", blocked: true, state: prev, changed: false };
    }
    const armed = {
      armed_at: new Date(nowMs).toISOString(),
      low_bin: bin,
      fire_pnl_pct: Number.isFinite(pnl) ? pnl : null,
      valuations: 1,
      reason: hit.reason ?? null,
    };
    return { action: "arm", state: { latch: armed, last_low: prev.last_low }, changed: true };
  }

  const low = Math.min(numP(latch.low_bin), bin);
  const recovered = bin - low;
  if (recovered >= c.recoveryBins) {
    return { action: "cancel", recovered, state: { latch: null, last_low: parentLowerOf(prev.last_low, low) }, changed: true };
  }
  const fresh = reading?.fresh === true;
  const next = { ...latch, low_bin: low, valuations: Number(latch.valuations ?? 1) + (fresh ? 1 : 0) };
  const changed = next.low_bin !== latch.low_bin || next.valuations !== latch.valuations;
  const elapsedMs = nowMs - Date.parse(latch.armed_at);
  if (fresh
      && elapsedMs >= c.persistSec * 1000
      && Number.isFinite(pnl) && pnl <= c.maxPnlPct
      && next.valuations >= RUG_PERSIST_MIN_VALUATIONS) {
    return { action: "fire", elapsedSec: elapsedMs / 1000, state: { latch: next, last_low: prev.last_low }, changed };
  }
  return { action: "hold", state: { latch: next, last_low: prev.last_low }, changed };
}
function parentLowerOf(a, b) {
  if (a == null) return b ?? null;
  if (b == null) return a;
  return Math.min(a, b);
}

// Adversarial sequence: pnl often pinned ≤ −3 %, bin steps 5–99, row / tracked bin step flipping
// per tick (incl. unknown and clean / dirty strings), the key flipping mid-latch, suspect and
// bin-less readings, repeats, recoveries, window-long gaps, the immediate mode now and then.
function adversarialCase(seed) {
  const r = rng(seed ^ 0x9e3779b9);
  const rowStep = 5 + Math.floor(r() * 95);
  const trackedStep = r() < 0.5 ? rowStep : 5 + Math.floor(r() * 95);
  const pinned = r() < 0.5;
  const cfg = { ...DETECTOR, rugPersistMode: r() < 0.08 ? "off" : "enforce", rugPersistSec: [5, 30, 60][Math.floor(r() * 3)], rugPersistRecoveryBins: 1 + Math.floor(r() * 4), rugMinSpanSec: r() < 0.2 ? 20 : 60 };
  const ticks = [];
  let t = Date.parse("2026-12-02T00:00:00Z"), bin = 0, key = r() < 0.7;
  const n = 40 + Math.floor(r() * 120);
  for (let i = 0; i < n; i++) {
    t += r() < 0.03 ? 200_000 + Math.floor(r() * 200_000) : 1000 + Math.floor(r() * 9000);
    const u = r();
    if (u < 0.12) bin -= 3 + Math.floor(r() * 60);
    else if (u < 0.22) bin += 1 + Math.floor(r() * 6);
    else if (u < 0.6) bin += Math.floor(r() * 3) - 1;
    const pnl = pinned ? -3 - r() * 30 : Math.round((bin * 0.2 + (r() - 0.6) * 6) * 100) / 100;
    if (r() < 0.05) key = !key;
    const src = r();
    const rowBs = src < 0.5 ? rowStep : src < 0.6 ? String(rowStep) : src < 0.65 ? `${rowStep}x` : null;
    ticks.push({ t, bin: r() < 0.02 ? NaN : bin, pnl, suspect: r() < 0.05, repeat: r() < 0.15, key, binStep: resolveBinStep(rowBs, r() < 0.8 ? trackedStep : null) });
  }
  return { ticks, cfg, lower: -10_000 + (r() < 0.1 ? 10_000 : 0) };
}

test("differential (50,000 adversarial sequences): every scaled-latch fire is a parent-latch fire on the same tick; state = parent's bar the flag", (t) => {
  let fires = 0, parentFires = 0, heldMoments = 0, scaledTicks = 0, ticksTotal = 0, firstLater = 0;
  for (let seed = 1; seed <= 50_000; seed++) {
    const { ticks, cfg, lower } = adversarialCase(seed);
    const latchCfg = rugPersistConfig(cfg);
    const trail = [];
    let sP = { latch: null, last_low: null }, sN = { latch: null, last_low: null };
    let gateEver = false, firstP = -1, firstN = -1;
    for (let i = 0; i < ticks.length; i++) {
      const k = ticks[i];
      if (Number.isFinite(k.bin)) { trail.push({ t: k.t, bin: k.bin }); while (trail.length && trail[0].t < k.t - cfg.rugWindowSec * 1000) trail.shift(); }
      const fresh = !k.repeat;
      const hitP = Number.isFinite(k.bin) ? parentInRangeRugHit(trail, { activeBin: k.bin, lowerBin: lower, pnlPct: k.pnl }, cfg) : null;
      const rc = Number.isFinite(k.bin) ? inRangeRugCheck(trail, { activeBin: k.bin, lowerBin: lower, pnlPct: k.pnl, binStep: k.binStep }, { ...cfg, rugBinStepScaling: k.key }) : { hit: null, rawHit: null, scale: 1 };
      assert.equal(!!rc.rawHit, !!hitP, `seed ${seed} tick ${i}: raw hit = parent hit`);
      const gate = rc.scale < 1 ? { applies: true, pass: !!rc.hit } : null;
      if (gate) { gateEver = true; scaledTicks++; }
      ticksTotal++;
      const rP = parentEvaluateRugLatch(sP, { bin: k.bin, pnl: k.pnl, fresh, suspect: k.suspect, hit: hitP }, latchCfg, k.t);
      const rN = evaluateRugLatch(sN, { bin: k.bin, pnl: k.pnl, fresh, suspect: k.suspect, hit: rc.rawHit, scaleGate: gate }, latchCfg, k.t);
      if (rN.action === "fire") { fires++; assert.equal(rP.action, "fire", `seed ${seed} tick ${i}: scaled fire without a parent fire`); if (firstN < 0) firstN = i; }
      if (rP.action === "fire") { parentFires++; if (firstP < 0) firstP = i; }
      if (rN.heldByScale) heldMoments++;
      if (rN.action !== rP.action) assert.ok(rN.heldByScale && rP.action === "fire" && (rN.action === "hold" || rN.action === "none"), `seed ${seed} tick ${i}: ${rN.action} vs ${rP.action}`);
      const strip = (st) => st.latch ? { ...st, latch: { ...st.latch, scaled_seen: undefined, reason: undefined } } : st;
      assert.deepEqual(strip(rN.state), strip(rP.state), `seed ${seed} tick ${i}: state`);
      if (!gateEver) assert.deepEqual(rN, rP, `seed ${seed} tick ${i}: identical while the gate never applied`);
      sP = rP.state; sN = rN.state;
    }
    if (firstN >= 0) assert.ok(firstP >= 0 && firstN >= firstP, `seed ${seed}: first fire never earlier`);
    if (firstN > firstP && firstP >= 0) firstLater++;
  }
  assert.ok(fires > 1000 && heldMoments > 1000 && fires < parentFires, `fires ${fires} / parent ${parentFires} / held ${heldMoments}`);
  t.diagnostic(`50,000 sequences, ${ticksTotal} ticks (${scaledTicks} scaled); latch fire ticks: scaled ${fires} ⊆ parent ${parentFires}; fire moments held by scale ${heldMoments}; sequences whose first fire came later than the parent's ${firstLater}`);
});

// ── each scaled condition alone ───────────────────────────────────────────────────────────────
test("latch scaled check: 60 bins in 90 s at bin step 20 (12 step-100 bins, 8 b/min scaled) is held back on velocity alone", () => {
  const t0 = Date.parse("2026-12-02T00:00:00Z");
  const trail = [{ t: t0, bin: 0 }, { t: t0 + 90_000, bin: -60 }];
  const rc = inRangeRugCheck(trail, { activeBin: -60, lowerBin: -200, pnlPct: -10, binStep: 20 }, ON);
  assert.ok(rc.rawHit, "unscaled hit (40 b/min)");
  assert.equal(rc.hit, null);
  assert.deepEqual([rc.heldBack.binsDropped * 0.2, rc.heldBack.binsPerMin * 0.2], [12, 8]);
  // The depth bar alone: implied by the velocity bar under the defaults (span ≥ 60 s), so pinned
  // here with rugMinSpanSec 30 — bin step 50, 18 bins in 30 s: 9 step-100 bins < 10, 18 b/min ≥ 12.
  const tr2 = [{ t: t0, bin: 0 }, { t: t0 + 30_000, bin: -18 }];
  const rc2 = inRangeRugCheck(tr2, { activeBin: -18, lowerBin: -200, pnlPct: -10, binStep: 50 }, { ...ON, rugMinSpanSec: 30 });
  assert.ok(rc2.rawHit);
  assert.equal(rc2.hit, null);
  assert.deepEqual([rc2.heldBack.binsDropped * 0.5, rc2.heldBack.binsPerMin * 0.5], [9, 18]);
});

test("calm rule scaled check: drop alone, velocity alone; the below-range half is not scaled", () => {
  const cfg = { crashRegimeNoisePrior: 2 }; // calm at once: noise 2 → V 6, D 3
  const twoTicks = (bin2, dtSec, binStep, lower = -500, pnl2 = -5) => {
    const st = createCrashRegimeState();
    evaluateCrashRegime(st, { t: 0, bin: 0, pnl: -1, lower, fresh: true, binStep }, {}, cfg);
    return evaluateCrashRegime(st, { t: dtSec * 1000, bin: bin2, pnl: pnl2, lower, fresh: true, binStep }, {}, cfg);
  };
  // drop only: bin step 50, 18 bins in 60 s → 9 step-100 bins < 10; 18 b/min × 0.5 = 9 ≥ 6
  const a = twoTicks(-18, 60, 50);
  assert.equal(twoTicks(-18, 60, 100).hit, true, "unscaled hit");
  assert.equal(a.hit, false);
  assert.deepEqual([a.heldBack.drop * 0.5 < 10, a.heldBack.vel * 0.5 >= 6], [true, true]);
  // velocity only: bin step 50, 30 bins in 270 s → 15 step-100 bins ≥ 10; 6.7 b/min × 0.5 = 3.3 < 6
  const b = twoTicks(-30, 270, 50);
  assert.equal(twoTicks(-30, 270, 100).hit, true, "unscaled hit");
  assert.equal(b.hit, false);
  assert.deepEqual([b.heldBack.drop * 0.5 >= 10, b.heldBack.vel * 0.5 < 6], [true, true]);
  // below the range at bin step 5: same verdict as at 100, never held back
  const below5 = twoTicks(-20, 30, 5, -10), below100 = twoTicks(-20, 30, 100, -10);
  assert.equal(below5.where, "below");
  assert.equal(below5.hit, true);
  assert.equal(below5.heldBack, null);
  assert.deepEqual({ ...below5, binStep: undefined, binStepScale: undefined }, { ...below100, binStep: undefined, binStepScale: undefined });
  assert.doesNotMatch(formatCrashRegimeReason(below5, -10, -20), /bin step/);
});

test("rugPersistMode=off: only a scaled hit fires at once", () => {
  const off = rugPersistConfig({ rugPersistMode: "off" });
  const hit = { rug: true, reason: "in-range rug …" };
  assert.equal(evaluateRugLatch(null, { bin: -10, pnl: -5, hit, scaleGate: { applies: true, pass: false } }, off).action, "none");
  assert.equal(evaluateRugLatch(null, { bin: -10, pnl: -5, hit, scaleGate: { applies: true, pass: true } }, off).action, "fire");
  assert.equal(evaluateRugLatch(null, { bin: -10, pnl: -5, hit }, off).action, "fire");
});

// ── tracked bin step backfill ─────────────────────────────────────────────────────────────────
test("tracked bin_step is filled once from a scan row that carries it (adopted from a fallback row)", async () => {
  const S = await import("../state.js");
  await S.ensureStateInitialized();
  const pos = { bin_step: null };
  assert.equal(S.backfillTrackedBinStep(pos, undefined), false);
  assert.equal(S.backfillTrackedBinStep(pos, "20x"), false);
  assert.equal(S.backfillTrackedBinStep(pos, "20"), true);
  assert.equal(pos.bin_step, 20);
  assert.equal(S.backfillTrackedBinStep(pos, 80), false, "write-once");
  assert.equal(pos.bin_step, 20);
  // through the evaluator (the place row facts reach the tracked position each tick)
  const P = "BINSTEP_BACKFILL_TEST";
  S.trackPosition({ position: P, pool: "POOL_BF", pool_name: "BF-SOL", strategy: "manual", amount_sol: 1, bin_range: { min: -100, max: -31 }, active_bin: -60, adopted: true });
  assert.equal(S.getTrackedPosition(P).bin_step ?? null, null);
  const row = { position: P, pnl_pct: 0.1, in_range: true, active_bin: -60, lower_bin: -100, upper_bin: -31, pnl_basis: "sol" };
  S.updatePnlAndCheckExits(P, { ...row }, {});
  assert.equal(S.getTrackedPosition(P).bin_step ?? null, null, "a row without a bin step fills nothing");
  S.updatePnlAndCheckExits(P, { ...row, bin_step: 20 }, {});
  assert.equal(S.getTrackedPosition(P).bin_step, 20);
  S.updatePnlAndCheckExits(P, { ...row, bin_step: 100 }, {});
  assert.equal(S.getTrackedPosition(P).bin_step, 20, "never overwritten");
  try { S.closeTrackedPosition(P, "test"); } catch {}
});

// ── state + perf record (the real modules) ──────────────────────────────────────────────────
test("noteRugBinStepHeld writes rug_binstep_held (count, deepest drop, worst pnl), logs once per 10 min, and the perf record carries it", async () => {
  const S = await import("../state.js");
  const { buildPerfRecord } = await import("../perf-record.js");
  await S.ensureStateInitialized();
  const P = "BINSTEP_STONK_TEST";
  S.trackPosition({ position: P, pool: "POOL_BINSTEP", pool_name: "STONK-SOL", strategy: "spot", amount_sol: 3, bin_range: { min: -3780, max: -3705 }, active_bin: -3764, bin_step: 20 });
  const lines = [];
  const orig = console.error, origLog = console.log;
  console.error = (...a) => lines.push(a.join(" "));
  console.log = (...a) => lines.push(a.join(" "));
  const T = Date.parse("2026-12-01T22:39:02Z");
  try {
    assert.equal(S.noteRugBinStepHeld(P, { rule: "calm_regime", bins: 16, binStep: 20, scale: 0.2, pnl: -3.65 }, T).first, true);
    assert.equal(S.noteRugBinStepHeld(P, { rule: "calm_regime", bins: 15, binStep: 20, scale: 0.2, pnl: -3.46 }, T + 15_000).logged, false);
    S.noteRugBinStepHeld(P, { rule: "rug_latch", bins: 19, binStep: 20, scale: 0.2, pnl: -3.84 }, T + 20_000);
    assert.equal(S.noteRugBinStepHeld(P, { rule: "calm_regime", bins: 15, binStep: 20, scale: 0.2, pnl: -3.5 }, T + 11 * 60_000).logged, true);
  } finally { console.error = orig; console.log = origLog; }
  const pos = S.getTrackedPosition(P);
  assert.deepEqual(pos.rug_binstep_held, {
    count: 4, first_at: new Date(T).toISOString(), last_at: new Date(T + 11 * 60_000).toISOString(),
    rule: "rug_latch", bins: 19, bin_step: 20, pnl_pct_at_first: -3.65, worst_pnl_pct: -3.84,
  });
  assert.equal(lines.filter((l) => l.includes("[RUG_BINSTEP]")).length, 2, lines.join("\n"));
  assert.ok(lines.some((l) => l.includes("[RUG_BINSTEP] STONK-SOL: 16 bins at bin step 20 = 3.2 step-100 bins — under the in-range rug thresholds, not a hit")));
  assert.equal(pos.rug_latch ?? null, null, "nothing armed");
  const base = { source: "closed_api", tracked: pos, close: { pnl_sol: 0.01, pnl_pct: 0.3 }, extra: {} };
  assert.deepEqual(buildPerfRecord(base).rug_binstep_held, pos.rug_binstep_held);
  assert.equal(buildPerfRecord({ ...base, tracked: { ...pos, rug_binstep_held: undefined } }).rug_binstep_held, null);
  try { S.closeTrackedPosition(P, "test"); } catch {}
  assert.equal(S.noteRugBinStepHeld("NOPE_UNTRACKED", { bins: 15 }), null);
});

// ── config + wiring guards ──────────────────────────────────────────────────────────────────
test("config: rugBinStepScaling defaults to true; update_config takes true / false only; reload follows the file", async () => {
  const { config, reloadScreeningThresholds } = await import("../config.js");
  assert.equal(config.management.rugBinStepScaling, true);
  const { executeTool } = await import("../tools/executor.js");
  const ok = await executeTool("update_config", { changes: { rugBinStepScaling: false }, reason: "test" });
  assert.equal(config.management.rugBinStepScaling, false, JSON.stringify(ok));
  const okStr = await executeTool("update_config", { changes: { rugBinStepScaling: "true" }, reason: "test" });
  assert.equal(config.management.rugBinStepScaling, true, JSON.stringify(okStr));
  const bad = await executeTool("update_config", { changes: { rugBinStepScaling: "maybe" }, reason: "test" });
  assert.equal(config.management.rugBinStepScaling, true, JSON.stringify(bad));
  assert.ok(JSON.stringify(bad).includes("rugBinStepScaling"), "rejected as unknown");
  reloadScreeningThresholds({ rugBinStepScaling: false });
  assert.equal(config.management.rugBinStepScaling, false);
  reloadScreeningThresholds({ rugBinStepScaling: true });
  assert.equal(config.management.rugBinStepScaling, true);
});

test("wiring: both in-range paths get the bin step (scan row, then tracked); the latch runs on the unscaled hit with the scale gate; records after the rule, in their own try", () => {
  const idx = fs.readFileSync(new URL("../index.js", import.meta.url), "utf8");
  assert.match(idx, /const rugCheck = detectInRangeRug\(p\.position, p, config\.management, Date\.now\(\), resolveBinStep\(p\.bin_step, heldRow\?\.bin_step\)\);/);
  assert.match(idx, /const rug = rugCheck\.hit;\n\s+const rugRaw = rugCheck\.rawHit;\n\s+const scaleGate = rugCheck\.scale < 1 \? \{ applies: true, pass: !!rug \} : null;/);
  assert.match(idx, /fresh: valuation\.fresh, suspect: valuation\.suspect, hit: rugRaw, scaleGate \};/);
  assert.match(idx, /fires only if the move reaches rug size in bin-step-100 terms/);
  // the latch record comes after the latch step (and its fire), in its own try
  const latchStep = idx.indexOf("const r = noteRugLatchReading(p.position, reading, config.management);");
  const latchRec = idx.indexOf('noteRugBinStepHeld(p.position, { rule: "rug_latch"');
  assert.ok(latchStep > 0 && latchRec > latchStep, "record after the latch");
  assert.match(idx.slice(latchRec - 200, latchRec), /try \{\n\s+const hb = rugCheck\.heldBack;\n\s+$/);
  assert.match(idx, /binStep: resolveBinStep\(p\.bin_step, tracked\?\.bin_step\)/);
  assert.match(idx, /if \(r\.heldBack && actMode === "enforce"\) \{\n\s+try \{\n\s+if \(!isRugPausedByGrace\(p\.position, config\.management\)\) \{\n\s+noteRugBinStepHeld\(p\.position, \{ rule: "calm_regime"/);
  // the crash fast path below the range is not scaled
  assert.doesNotMatch(idx.slice(idx.indexOf("function evaluateCrashGatesOnTrail"), idx.indexOf("function evaluateCrashGatesOnTrail") + 1500), /binStep|bin_step/);
});

test("source guard: no rule module reads rug_binstep_held", () => {
  const readers = [];
  for (const f of fs.readdirSync(new URL("../", import.meta.url))) {
    if (!f.endsWith(".js")) continue;
    if (fs.readFileSync(new URL(`../${f}`, import.meta.url), "utf8").includes("rug_binstep_held")) readers.push(f);
  }
  for (const f of fs.readdirSync(new URL("../tools/", import.meta.url))) {
    if (f.endsWith(".js") && fs.readFileSync(new URL(`../tools/${f}`, import.meta.url), "utf8").includes("rug_binstep_held")) readers.push(`tools/${f}`);
  }
  assert.deepEqual(readers.sort(), ["bin-step-scale.js", "perf-record.js", "state.js"]);
  const st = fs.readFileSync(new URL("../state.js", import.meta.url), "utf8");
  assert.equal((st.match(/rug_binstep_held/g) || []).length, 3, "state.js only writes it (doc comment, read-modify-write in noteRugBinStepHeld)");
});
