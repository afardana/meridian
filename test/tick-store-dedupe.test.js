// Efficiency review P5 (2026-12-01): poller rows of price_ticks and position_liquidity_ticks are
// deduped by runs (db/tick-dedupe.js): of each run of identical readings, the first reading,
// heartbeats (60 s) and the run's LAST TWO readings are written. These tests pin the writers (fake
// clock + fake insert, json backend, no database) and show that the readers' results are the same
// on the full series and on what the real writer stores — including poller pauses, closes,
// restarts and a failed batch.
import { test } from "node:test";
import assert from "node:assert/strict";
process.env.PERSIST_BACKEND = "json";

const D = await import("../db/tick-dedupe.js");
const TS = await import("../db/tick-store.js");
const LS = await import("../db/liquidity-tick-store.js");
const MH = await import("../max-hold.js");
const GL = await import("../scripts/replay/grace_lock_replay.js");

const HB = D.TICK_HEARTBEAT_MS;
const CAD = D.TICK_DEFAULT_CADENCE_MS; // 3 s
const GAP = D.tickGapMs(CAD); // 9 s at the code-default 3 s cadence (production polls every 5 s: gap 15 s, see the 5 s tests below)
const DRAIN_MS = 30_000;
const T0 = Date.parse("2026-12-01T00:00:00Z");

function mulberry(seed) { let a = seed >>> 0; return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const same = (a, b) => a.pnl === b.pnl && a.bin === b.bin;

// ── the writer through the real tick-store, with a fake clock and a fake insert ───────────────
function harness({ failInsert = null } = {}) {
  const inserted = [];
  let clock = T0;
  const hooks = {
    enabled: true,
    now: () => clock,
    insert: async (batch) => {
      if (failInsert) { const f = failInsert(batch); if (f) return f; }
      inserted.push(...batch);
    },
  };
  TS.__setTickStoreTestHooks(hooks);
  return {
    inserted,
    hooks,
    at(ms) { clock = ms; },
    get now() { return clock; },
    tick(pnl, bin, pos = "POS") { TS.recordTick({ pool_address: "POOL", position_address: pos, source: "poller", pnl_pct: pnl, active_bin: bin }); },
    rows(pos = "POS") {
      return inserted.filter((r) => r.position_address === pos && r.source === "poller")
        .map((r) => ({ t: r.ts.getTime(), pnl: r.pnl_pct, bin: r.active_bin })).sort((a, b) => a.t - b.t);
    },
  };
}
const settle = async () => { await new Promise((r) => setImmediate(r)); await TS.__tickStoreSettledForTest(); };

// ── deterministic writer rules ────────────────────────────────────────────────────────────────
test("run rule: first reading, then nothing until the run ends; a change writes the old run's last TWO readings, then the change", async () => {
  const h = harness();
  try {
    for (let i = 0; i < 20; i++) { h.at(T0 + i * CAD); h.tick(1.25, -300); }
    h.at(T0 + 20 * CAD); h.tick(1.31, -300);
    h.at(T0 + 21 * CAD); h.tick(1.31, -301); // a one-reading run
    h.at(T0 + 22 * CAD); h.tick(1.40, -301);
    await TS.flushTicks();
    assert.deepEqual(h.rows().map((r) => [(r.t - T0) / CAD, r.pnl, r.bin]), [
      [0, 1.25, -300], [18, 1.25, -300], [19, 1.25, -300], // first + last two
      [20, 1.31, -300], // a run of one reading: written as its first
      [21, 1.31, -301],
      [22, 1.40, -301], // the open run at shutdown: its only reading is already written
    ]);
  } finally { TS.__setTickStoreTestHooks(null); }
});

test("run rule: a heartbeat every 60 s counted from the last WRITTEN row; a run's last two may precede an already-written heartbeat", async () => {
  const h = harness();
  try {
    const n = Math.round((2 * HB + 10_000) / CAD);
    for (let i = 0; i <= n; i++) { h.at(T0 + i * CAD); h.tick(0.5, 7); }
    h.at(T0 + (n + 1) * CAD); h.tick(0.6, 7);
    await TS.flushTicks();
    const off = h.rows().map((r) => r.t - T0);
    assert.deepEqual(off, [0, HB, 2 * HB, (n - 1) * CAD, n * CAD, (n + 1) * CAD]);
    assert.equal(HB, 60_000, "60 s: bounds what a hard kill loses and keeps every \"gap over 3 min\" reader rule valid");
  } finally { TS.__setTickStoreTestHooks(null); }
});

test("observation gap (poller pause): the run's last two are written before the first reading after the gap, which is written even when equal", async () => {
  const h = harness();
  try {
    for (let i = 0; i < 10; i++) { h.at(T0 + i * CAD); h.tick(0.5, 1); }
    h.at(T0 + 9 * CAD + GAP + 1); h.tick(0.5, 1); // same value after a 9.001 s pause
    h.at(T0 + 9 * CAD + GAP + 1 + CAD); h.tick(0.5, 1);
    await TS.__tickStorePeriodicDrainForTest(); // the run after the gap is still going: nothing pending is written
    assert.deepEqual(h.rows().map((r) => r.t - T0), [0, 8 * CAD, 9 * CAD, 9 * CAD + GAP + 1]);
    // a spacing of exactly the gap threshold is NOT a gap
    const h2 = harness();
    for (let i = 0; i < 3; i++) { h2.at(T0 + i * GAP); h2.tick(0.5, 1); }
    await TS.__tickStorePeriodicDrainForTest();
    assert.deepEqual(h2.rows().map((r) => r.t - T0), [0]);
  } finally { TS.__setTickStoreTestHooks(null); }
});

test("stale key (position closed, poller stopped): the periodic drain writes the run's last two once; a later drain, a gap and shutdown do not repeat them", async () => {
  const h = harness();
  try {
    for (let i = 0; i < 10; i++) { h.at(T0 + i * CAD); h.tick(0.5, 1); }
    h.at(T0 + 9 * CAD + GAP); await TS.__tickStorePeriodicDrainForTest(); // not stale yet (= gap, not > gap)
    assert.deepEqual(h.rows().map((r) => r.t - T0), [0]);
    h.at(T0 + 9 * CAD + GAP + 1); await TS.__tickStorePeriodicDrainForTest();
    assert.deepEqual(h.rows().map((r) => r.t - T0), [0, 8 * CAD, 9 * CAD]);
    h.at(T0 + 120_000); await TS.__tickStorePeriodicDrainForTest();
    h.tick(0.5, 1); // the position comes back (re-adopted / poller resumed): a new run
    await TS.flushTicks();
    assert.deepEqual(h.rows().map((r) => r.t - T0), [0, 8 * CAD, 9 * CAD, 120_000], "written at most once");
  } finally { TS.__setTickStoreTestHooks(null); }
});

test("periodic drain vs shutdown: the drain never ends a run that is still going; shutdown (flushTicks) does", async () => {
  const h = harness();
  try {
    for (let i = 0; i < 18; i++) { // 51 s: inside the 60 s heartbeat
      h.at(T0 + i * CAD); h.tick(0.5, 1);
      if (i % 6 === 5) await TS.__tickStorePeriodicDrainForTest(); // drains mid-run
    }
    assert.deepEqual(h.rows().map((r) => r.t - T0), [0], "only the first reading: pending readings stay pending");
    await TS.flushTicks();
    assert.deepEqual(h.rows().map((r) => r.t - T0), [0, 16 * CAD, 17 * CAD]);
    await TS.flushTicks();
    assert.equal(h.rows().length, 3, "a second shutdown flush writes nothing again");
  } finally { TS.__setTickStoreTestHooks(null); }
});

test("restart: the old process wrote its open run's end at shutdown, the new one starts a run with its first reading", async () => {
  const h = harness();
  try {
    for (let i = 0; i < 10; i++) { h.at(T0 + i * CAD); h.tick(0.5, 1); }
    await TS.flushTicks();
    const hooks = h.hooks;
    TS.__setTickStoreTestHooks(hooks); // new process: state gone
    h.at(T0 + 60_000); h.tick(0.5, 1); h.at(T0 + 60_000 + CAD); h.tick(0.5, 1);
    await TS.flushTicks();
    assert.deepEqual(h.rows().map((r) => r.t - T0), [0, 8 * CAD, 9 * CAD, 60_000, 60_000 + CAD]);
  } finally { TS.__setTickStoreTestHooks(null); }
});

test("S1: a failed batch — readings skipped while it was in flight are not lost; the next reading is written; nothing twice", async () => {
  let reject = null;
  let failOnce = true;
  const h = harness({ failInsert: () => (failOnce ? (failOnce = false, new Promise((_, rej) => { reject = rej; })) : null) });
  const realErr = console.error; const errs = []; console.error = (...a) => errs.push(a.join(" "));
  try {
    h.at(T0); h.tick(0.5, 1); // written into the batch that will fail
    TS.__tickStorePeriodicDrainForTest();
    await new Promise((r) => setImmediate(r)); // the insert is in flight
    for (let i = 1; i <= 5; i++) { h.at(T0 + i * CAD); h.tick(0.5, 1); } // skipped against the in-flight row
    reject(new Error("db down"));
    await settle();
    assert.ok(errs.some((e) => /flush failed/.test(e)));
    h.at(T0 + 6 * CAD); h.tick(0.5, 1); // equal: written anyway (a new run starts)
    h.at(T0 + 7 * CAD); h.tick(0.5, 1);
    await TS.flushTicks();
    // the row at 0 is lost with its batch (as before); the in-flight run is represented by its last two (4, 5);
    // then a new run 6 … 7 (7 written at shutdown as the open run's last reading)
    assert.deepEqual(h.rows().map((r) => (r.t - T0) / CAD), [4, 5, 6, 7]);
    const ts = h.rows().map((r) => r.t);
    assert.equal(new Set(ts).size, ts.length, "no reading written twice");
  } finally { console.error = realErr; TS.__setTickStoreTestHooks(null); }
});

test("S1 (old behaviour for comparison): without ending the runs, the in-flight readings would have been lost", () => {
  // the rule in c9f1930 cleared its memory on failure, so 1…5 (skipped while in flight) never reached the table
  // and the run read as starting at 6. Pinned here as the reason for endRuns(): the new writer keeps 4 and 5.
  const d = D.createRunDeduper();
  const out = [];
  for (let i = 0; i <= 5; i++) out.push(...d.offer("k", [1, 0.5, null], T0 + i * CAD, i));
  assert.deepEqual(out, [0]);
  assert.deepEqual(d.endRuns(["k"]), [4, 5]);
  assert.deepEqual(d.endRuns(["k"]), [], "at most once");
  assert.deepEqual(d.offer("k", [1, 0.5, null], T0 + 6 * CAD, 6), [6], "the next reading starts a new run");
});

test("socket rows keep their own rule — bin-only rows dedupe on an unchanged bin per POOL, with no heartbeat", async () => {
  const h = harness();
  try {
    const sock = (bin, extra = {}) => TS.recordTick({ pool_address: "POOL", source: "socket", active_bin: bin, ...extra });
    sock(10); h.at(h.now + 1_000); sock(10); h.at(h.now + 1_000); sock(11); h.at(h.now + 1_000); sock(11);
    h.at(h.now + 3 * HB); sock(11);
    sock(undefined);
    h.at(h.now + 1_000); sock(10);
    sock(10, { pnl_pct: 2 }); sock(10, { pnl_pct: 2 });
    await TS.flushTicks();
    assert.deepEqual(h.inserted.map((r) => [r.active_bin, r.pnl_pct]), [[10, null], [11, null], [10, null], [10, 2], [10, 2]]);
  } finally { TS.__setTickStoreTestHooks(null); }
});

test("disabled → nothing; bad input never throws; positions are independent", async () => {
  TS.__setTickStoreTestHooks({ enabled: false, now: () => 1, insert: async () => assert.fail("must not insert") });
  try { TS.recordTick({ pool_address: "P", position_address: "A", source: "poller", active_bin: 1, pnl_pct: 1 }); await TS.flushTicks(); }
  finally { TS.__setTickStoreTestHooks(null); }
  const h = harness();
  try {
    assert.doesNotThrow(() => { TS.recordTick(null); TS.recordTick({}); TS.recordTick({ pool_address: "P" }); TS.recordTick({ pool_address: "P", source: "poller", active_bin: "x", pnl_pct: {} }); });
    for (let i = 0; i < 5; i++) { h.at(T0 + i * CAD); h.tick(1, 1, "A"); h.tick(1, 1, "B"); }
    h.at(T0 + 5 * CAD); h.tick(2, 1, "A");
    await TS.flushTicks();
    assert.deepEqual(h.rows("A").map((r) => (r.t - T0) / CAD), [0, 3, 4, 5]);
    assert.deepEqual(h.rows("B").map((r) => (r.t - T0) / CAD), [0, 3, 4]);
  } finally { TS.__setTickStoreTestHooks(null); }
});

test("source: no retention, no DELETE added", async () => {
  const fs = await import("node:fs");
  const src = fs.readFileSync(new URL("../db/tick-store.js", import.meta.url), "utf8");
  assert.equal((src.match(/DELETE FROM/g) || []).length, 1, "only the pre-existing, disabled prune");
  assert.match(src, /if \(!\(RETENTION_HOURS > 0\)\) return; \/\/ keep all history/);
  const liq = fs.readFileSync(new URL("../db/liquidity-tick-store.js", import.meta.url), "utf8");
  assert.equal((liq.match(/DELETE FROM/g) || []).length, 1);
  const mh = fs.readFileSync(new URL("../max-hold.js", import.meta.url), "utf8");
  assert.doesNotMatch(mh, /steadyFill|readingsAtOrAfter/, "the max-hold reader is the plain pre-P5 reader");
});

// ── simulation: a full poller series, and what the real writer stores of it ───────────────────
/**
 * Dense readings of one position: cadence 3 s (+ jitter up to 1.5 s, and 2 % of ticks 6 s late when
 * `jitter`), the value changing with probability pChange per reading (sometimes back to the previous
 * value), poller pauses of 5 s … 12 min (`minPauseMs` up) with the value changing during the pause or
 * not, sometimes a value change on the very first reading after a pause.
 */
function denseSeries(rnd, { startMs, endMs, jitter, pChange, pauseEveryMin, minPauseMs = 5_000 }) {
  const out = [];
  let pnl = 0, bin = 100, prev = null;
  let t = startMs;
  let nextPause = startMs + (0.3 + rnd()) * pauseEveryMin * 60_000;
  let forceChangeNext = false;
  const change = () => {
    if (prev && rnd() < 0.15) { const p = { pnl, bin }; pnl = prev.pnl; bin = prev.bin; prev = p; return; } // back to the previous value
    prev = { pnl, bin };
    pnl = Math.round((pnl + (rnd() - 0.5) * 2) * 100) / 100 || 0.01;
    if (rnd() < 0.5) bin += rnd() < 0.5 ? -1 : 1;
  };
  while (t <= endMs) {
    if (forceChangeNext) { change(); forceChangeNext = false; } else if (rnd() < pChange) change();
    out.push({ t, pnl, bin });
    let step = CAD + (jitter ? Math.floor(rnd() * 1_500) + (rnd() < 0.02 ? CAD : 0) : 0);
    if (t >= nextPause) {
      step = minPauseMs + Math.floor(rnd() * (12 * 60_000 - minPauseMs));
      const kind = rnd();
      if (kind < 0.4) change(); // the value moved during the pause
      else if (kind < 0.6) forceChangeNext = true; // the first reading after the pause repeats, the second changes
      nextPause = t + step + (0.3 + rnd()) * pauseEveryMin * 60_000;
    }
    t += step;
  }
  return out;
}

/**
 * Feed `dense` to the real writer: periodic drains every 30 s, an optional graceful restart (shutdown flush,
 * downtime, fresh process) and an optional failed batch (in flight for `flightMs`). After the last reading the
 * drains go on for 2 min (the stale sweep), then shutdown. Returns the stored rows and the failure window.
 */
async function writeThrough(dense, { restartAt = null, downMs = 0, failAtDrain = null, flightMs = 0 }) {
  let reject = null;
  let failing = false;
  const h = harness({ failInsert: () => (failing ? (failing = false, new Promise((_, rej) => { reject = rej; })) : null) });
  const realErr = console.error; console.error = () => {};
  let failure = null;
  try {
    let nextDrain = dense[0].t + DRAIN_MS;
    let lastDrain = dense[0].t;
    let drains = 0;
    const readings = restartAt == null ? dense : dense.filter((r) => r.t < restartAt || r.t >= restartAt + downMs);
    let restarted = false;
    // Events in time order up to (and including) t: the failing insert's rejection, the periodic drains.
    const advanceTo = async (t) => {
      for (;;) {
        const due = reject ? failure.due : Infinity;
        if (due <= t && due <= nextDrain) {
          h.at(due); reject(new Error("db down")); reject = null; await settle(); failure.knownAt = due;
          continue;
        }
        if (nextDrain > t) return;
        const at = nextDrain; nextDrain += DRAIN_MS;
        h.at(at); drains++;
        if (failAtDrain != null && !failure && drains >= failAtDrain) {
          failing = true;
          TS.__tickStorePeriodicDrainForTest();
          await new Promise((r) => setImmediate(r));
          if (reject) failure = { from: lastDrain, drainAt: at, due: at + flightMs };
          else failing = false; // nothing was written in this window: fail the next batch instead
        } else if (!reject) {
          TS.__tickStorePeriodicDrainForTest();
          await settle();
        } else {
          TS.__tickStorePeriodicDrainForTest(); // queued behind the batch in flight
        }
        lastDrain = at;
      }
    };
    for (const r of readings) {
      await advanceTo(r.t);
      if (restartAt != null && !restarted && r.t >= restartAt) {
        h.at(restartAt); await TS.flushTicks();
        TS.__setTickStoreTestHooks(h.hooks); // a new process: run memory gone
        restarted = true;
      }
      h.at(r.t); h.tick(r.pnl, r.bin);
    }
    const end = readings[readings.length - 1].t;
    await advanceTo(end + 120_000 + (reject ? flightMs : 0));
    // What a reader sees while the process is still up (the max-hold capture runs 10 min after a close):
    // the stale sweep must already have written the last runs' ends. Shutdown must add nothing then.
    const stored = h.rows();
    await TS.flushTicks();
    assert.equal(h.rows().length, stored.length, "after the stale sweep, shutdown has nothing left to write");
    return { stored, readings, failure };
  } finally { console.error = realErr; TS.__setTickStoreTestHooks(null); }
}

const asTicks = (rows) => rows.map((r) => ({ ts: new Date(r.t), pnl_pct: r.pnl, active_bin: r.bin }));
/** ledger-truth's lookup (unrealizedAt): latest row with pnl at or before `at`, within `windowMs`. */
function latestWithin(rows, at, windowMs) { let hit = null; for (const r of rows) { if (r.t > at) break; if (r.t >= at - windowMs) hit = r; } return hit ? [hit.pnl, hit.bin] : null; }
function valueInForce(rows, t) { let lo = 0, hi = rows.length - 1, hit = null; while (lo <= hi) { const m = (lo + hi) >> 1; if (rows[m].t <= t) { hit = rows[m]; lo = m + 1; } else hi = m - 1; } return hit; }

/** The single-reading-run gap case fillSteadyGaps cannot tell from a two-reading run (stated in its doc). */
function isAmbiguousGap(readings, i) {
  const a = readings[i], b = readings[i + 1], p = readings[i - 1];
  const singleRun = !p || !same(p, a) || a.t - p.t > GAP;
  return singleRun && same(a, b) && b.t - a.t > GAP && b.t - a.t <= HB + GAP;
}

const SEEDS = 60;
const GRID = MH.MAX_HOLD_GRID;

test(`randomised equivalence (${SEEDS} seeds): max-hold cells, ledger-truth lookups and fillSteadyGaps — full series vs what the writer stores`, async (t) => {
  let fineCells = 0, denseRows = 0, storedRows = 0, cells = 0, cellsExcluded = 0, lookups = 0, ambiguous = 0, closeAfterT = 0, eqPauseAtT = 0;
  for (let seed = 1; seed <= SEEDS; seed++) {
    const rnd = mulberry(seed * 7919);
    const kind = seed % 6; // 0,1: plain; 2: restart; 3: failed batch; 4: exact cadence; 5: close 1–4 min after a grid age
    const jitter = kind !== 4;
    const T = GRID[Math.floor(rnd() * 4)];
    const held = kind === 5 ? T + 1 + rnd() * 3 : [250, 365, 490, 730, 900, 1450][Math.floor(rnd() * 6)] + rnd() * 30;
    const close = T0 + 6 * 3_600_000 + Math.floor(rnd() * 3_600_000);
    const start = close - Math.round(held * 60_000);
    const dense = denseSeries(rnd, { startMs: start, endMs: close, jitter, pChange: 0.02 + rnd() * 0.08, pauseEveryMin: 2 + rnd() * 15, minPauseMs: kind === 4 ? GAP + 1_000 : 5_000 });
    const restartAt = kind === 2 ? start + Math.floor((0.2 + rnd() * 0.6) * (close - start)) : null;
    const { stored, readings, failure } = await writeThrough(dense, {
      restartAt, downMs: 10_000 + Math.floor(rnd() * 80_000),
      failAtDrain: kind === 3 ? 5 + Math.floor(rnd() * ((close - start) / DRAIN_MS - 10)) : null, flightMs: 1_000 + Math.floor(rnd() * 19_000),
    });
    denseRows += readings.length; storedRows += stored.length;
    // every stored row is a reading of the full series, none twice
    const byT = new Map(readings.map((r) => [r.t, r]));
    for (const s of stored) assert.ok(byT.has(s.t) && same(byT.get(s.t), s), `seed ${seed}: stored row ${s.t} is a real reading`);
    assert.equal(new Set(stored.map((s) => s.t)).size, stored.length, `seed ${seed}: no reading written twice`);
    if (failure) assert.ok(failure.knownAt, `seed ${seed}: the failure happened`);

    // failure: the lost batch held the rows written in (from, drainAt]; cells / lookups near it are not comparable
    const near = (t, before, after) => failure && t >= failure.from - before && t <= failure.knownAt + after;
    const reach = 3 * (HB + GAP) + 60_000;

    // (1) max-hold counterfactual, every grid age
    const rec = { position: "R", recorded_at: new Date(close).toISOString(), minutes_held: held, pnl_pct: 1.5, amount_sol: 1, bin_range: { min: 95, max: 105 } };
    const full = MH.computeMaxHoldCf(rec, asTicks(readings), { now: close });
    const thin = MH.computeMaxHoldCf(rec, asTicks(stored), { now: close });
    for (const g of GRID) {
      const target = start + g * 60_000;
      if (near(target, reach, 60_000)) { cellsExcluded++; continue; }
      cells++;
      assert.deepEqual(thin.grid[g], full.grid[g], `seed ${seed} (kind ${kind}) T=${g}`);
      if (held > g && close - target < 5 * 60_000) closeAfterT++;
      const i = readings.findIndex((r) => r.t >= target);
      if (i > 0 && readings[i].t - readings[i - 1].t > GAP && same(readings[i], readings[i - 1])) eqPauseAtT++;
    }
    // (1b) FINE sweep: "median of the first 3 rows at/after T" through computeMaxHoldCf's `grid` option (minutes
    // after the start), for target times at every reading time −1 poll, −1 ms, 0, +1 ms, +1 poll — on random readings
    // and on the readings around every observation gap (the places where a skipped reading is closest to a row boundary).
    {
      const picks = new Set();
      for (let k = 0; k < 14; k++) picks.add(Math.floor(rnd() * readings.length));
      for (let i = 1; i < readings.length; i++) if (readings[i].t - readings[i - 1].t > GAP) for (const d of [-2, -1, 0, 1, 2]) picks.add(Math.min(readings.length - 1, Math.max(0, i + d)));
      const fine = [];
      for (const i of picks) for (const d of [-CAD, -1, 0, 1, CAD]) {
        const tt = readings[i].t + d;
        if (near(tt, reach, 60_000) || tt <= start || tt >= close) continue;
        fine.push((tt - start) / 60_000);
      }
      const fullF = MH.computeMaxHoldCf(rec, asTicks(readings), { now: close, grid: fine });
      const thinF = MH.computeMaxHoldCf(rec, asTicks(stored), { now: close, grid: fine });
      for (const g of fine) { fineCells++; assert.deepEqual(thinF.grid[String(g)], fullF.grid[String(g)], `seed ${seed} (kind ${kind}) fine T=${g} min`); }
    }
    // (2) ledger-truth lookup at random times (incl. after the close)
    for (let k = 0; k < 150; k++) {
      const at = start + Math.floor(rnd() * (close - start + 40 * 60_000));
      if (near(at, 0, 31 * 60_000)) continue;
      lookups++;
      assert.deepEqual(latestWithin(stored, at, 30 * 60_000), latestWithin(readings, at, 30 * 60_000), `seed ${seed} at=${at - start}`);
    }
    // (3) fillSteadyGaps (no lost batch)
    if (!failure) {
      const filled = D.fillSteadyGaps(stored);
      for (const r of readings) {
        const v = valueInForce(filled, r.t);
        assert.ok(v && same(v, r), `seed ${seed}: value in force at ${r.t - start} ms`);
      }
      // every inserted reading lies inside a run of the full series, or in a gap of the stated ambiguous kind
      let j = 0;
      for (const f of filled) {
        if (!f.filled) continue;
        while (j + 1 < readings.length && readings[j + 1].t <= f.t) j++;
        const inRun = readings[j + 1] && readings[j + 1].t - readings[j].t <= GAP;
        if (!inRun) { assert.ok(isAmbiguousGap(readings, j), `seed ${seed}: filled reading at ${f.t - start} invented inside a gap`); ambiguous++; }
      }
      if (kind === 4) {
        // exact cadence, every pause a real gap: the filled timestamps ARE the full series' timestamps (+ the ambiguous case)
        const ft = new Set(filled.map((f) => f.t));
        for (const r of readings) assert.ok(ft.has(r.t), `seed ${seed}: reading at ${r.t - start} not rebuilt`);
        const extra = filled.filter((f) => !byT.has(f.t)).length;
        let allowed = 0; for (let i = 0; i + 1 < readings.length; i++) if (isAmbiguousGap(readings, i)) allowed += Math.max(0, Math.ceil((readings[i + 1].t - readings[i].t - CAD / 2) / CAD) - 1);
        assert.ok(extra <= allowed, `seed ${seed}: ${extra} invented vs ${allowed} allowed`);
      }
    }
  }
  assert.ok(fineCells > 3_000, `fine-sweep cells ${fineCells}`);
  assert.ok(cells > 150 && lookups > 5_000, `cells ${cells} (+${cellsExcluded} near a lost batch), lookups ${lookups}`);
  assert.ok(closeAfterT >= 5, `closes within 5 min after a grid age: ${closeAfterT}`);
  assert.ok(eqPauseAtT >= 1, `grid ages in an equal-valued pause: ${eqPauseAtT}`);
  assert.ok(storedRows < denseRows * 0.5, `stored ${storedRows} of ${denseRows} readings (${(100 * storedRows / denseRows).toFixed(1)} %)`);
  t.diagnostic(`fine-sweep cells ${fineCells}; rows stored ${storedRows}/${denseRows} (${(100 * storedRows / denseRows).toFixed(1)} %); cells compared ${cells} (+${cellsExcluded} near a lost batch); lookups ${lookups}; equal-valued pauses at a grid age ${eqPauseAtT}; closes < 5 min after a grid age ${closeAfterT}; ambiguous fills ${ambiguous}`);
});

// ── the reviewer's two scenarios (scratchpad p5rev/cf.mjs), through the real writer and computeMaxHoldCf ─────
async function scenario(held, valueAt, observed = () => true) {
  const close = T0 + held * 60_000;
  const dense = [];
  for (let t = T0; t < close; t += 5_000) if (observed(t)) { const [p, b] = valueAt(t); dense.push({ t, pnl: p, bin: b }); }
  const { stored } = await writeThrough(dense, {});
  const rec = { recorded_at: new Date(close).toISOString(), minutes_held: held, pnl_pct: 1, amount_sol: 1, bin_range: { min: -100, max: 100 } };
  return { full: MH.computeMaxHoldCf(rec, asTicks(dense), { now: 0 }).grid["360"], thin: MH.computeMaxHoldCf(rec, asTicks(stored), { now: 0 }).grid["360"], stored, dense };
}

test("reviewer (a): steady position closed 2 min after T=360 — the stored series still has a reading at T", async () => {
  const { full, thin } = await scenario(362, () => [0.5, 0]);
  assert.equal(full.pnl_at, 0.5); assert.equal(full.affected, true);
  assert.deepEqual(thin, full);
  const o = await scenario(362, (t) => (t < T0 + 210_000 ? [0.2, 0] : [0.5, 0]));
  assert.deepEqual(o.thin, o.full);
  const o4 = await scenario(364, (t) => (t < T0 + 210_000 ? [0.2, 0] : [0.5, 0]));
  assert.deepEqual(o4.thin, o4.full);
});

test("reviewer (b): a poller pause across T with the value changing during it — the stored series does not carry the old value over the pause", async () => {
  const { full, thin } = await scenario(400, (t) => (t < T0 + 361 * 60_000 ? [0.5, 0] : [3.0, 5]), (t) => !(t > T0 + 359 * 60_000 && t < T0 + 363 * 60_000));
  assert.equal(full.pnl_at, 3);
  assert.deepEqual(thin, full);
  // and the same pause WITHOUT a change, the first reading after it repeating and the next one changing
  const e = await scenario(400, (t) => (t < T0 + 363 * 60_000 + 2_000 ? [0.5, 0] : [3.0, 5]), (t) => !(t > T0 + 359 * 60_000 && t < T0 + 363 * 60_000));
  assert.deepEqual(e.thin, e.full);
  const c = await scenario(400, (t) => (t < T0 + 360 * 60_000 + 3_000 ? [0.5, 0] : [3.0, 5]));
  assert.deepEqual(c.thin, c.full, "a change 3 s after T");
});

test("old data: the max-hold reader is the plain pre-P5 one — on a full series with real gaps it equals a direct reference", () => {
  const rnd = mulberry(4242);
  const close = T0 + 30 * 3_600_000, held = 900, start = close - held * 60_000;
  const dense = denseSeries(rnd, { startMs: start, endMs: close, jitter: true, pChange: 0.06, pauseEveryMin: 4 });
  const rec = { recorded_at: new Date(close).toISOString(), minutes_held: held, pnl_pct: 1, amount_sol: 1, bin_range: { min: 95, max: 105 } };
  const cf = MH.computeMaxHoldCf(rec, asTicks(dense), { now: close });
  for (const g of GRID) {
    if (!(held > g)) continue;
    const target = start + g * 60_000;
    const after = dense.filter((r) => r.t >= target).slice(0, 3);
    if (!after.length || after[0].t - target > 15 * 60_000) { assert.equal(cf.grid[g].pnl_at, null); continue; }
    const s = after.map((r) => r.pnl).sort((x, y) => x - y);
    assert.equal(cf.grid[g].pnl_at, Math.round((s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) * 1e4) / 1e4, `T=${g}`);
  }
  assert.equal(cf.ticks, dense.length, "ticks = rows read (rows written, for positions after the change)");
});

test("fillSteadyGaps on a full (pre-P5) series: nothing inserted at exact cadence; with jitter only inside runs; across gaps only in the stated ambiguous case", () => {
  for (let seed = 1; seed <= 20; seed++) {
    const rnd = mulberry(seed);
    const jitter = seed % 2 === 0;
    const dense = denseSeries(rnd, { startMs: T0, endMs: T0 + 240 * 60_000, jitter, pChange: 0.05, pauseEveryMin: 3, minPauseMs: jitter ? 5_000 : GAP + 1_000 });
    const filled = D.fillSteadyGaps(dense);
    let j = 0;
    for (const f of filled) {
      if (!f.filled) continue;
      while (j + 1 < dense.length && dense[j + 1].t <= f.t) j++;
      const inRun = dense[j + 1].t - dense[j].t <= GAP;
      assert.ok(isAmbiguousGap(dense, j) || (jitter && inRun), `seed ${seed}: ${f.t - T0}`);
    }
  }
  assert.deepEqual(D.fillSteadyGaps([]), []);
  // generic: every field but t / ts is a value
  const rows = [{ t: 0, a: 1, pnl: 2 }, { t: 60_000, a: 1, pnl: 2 }, { t: 63_000, a: 1, pnl: 3 }];
  assert.equal(D.fillSteadyGaps(rows).filter((r) => r.filled).length, 19);
  assert.equal(D.fillSteadyGaps(rows, { cadenceMs: 5_000 }).filter((r) => r.filled).length, 11);
});

test("replay collapse (grace_lock_replay.filterReadings): the distinct readings are the same on the full and the stored series", async () => {
  for (let seed = 1; seed <= 10; seed++) {
    const rnd = mulberry(seed * 31);
    const dense = denseSeries(rnd, { startMs: T0, endMs: T0 + 90 * 60_000, jitter: true, pChange: 0.05, pauseEveryMin: 6 });
    const { stored } = await writeThrough(dense, {});
    const asRows = (rows) => rows.map((r) => ({ t: r.t, a: r.bin, pnl: r.pnl }));
    const d = GL.filterReadings(asRows(dense)).kept.filter((r) => r.distinct).map((r) => [r.t, r.a, r.pnl]);
    const n = GL.filterReadings(asRows(stored)).kept.filter((r) => r.distinct).map((r) => [r.t, r.a, r.pnl]);
    assert.deepEqual(n, d, `seed ${seed}`);
    // a run's rows are at most a heartbeat + a gap apart: a "gap over 3 min" rule finds the same gaps
    const gaps = (rows) => rows.slice(1).map((r, i) => [rows[i].t, r.t - rows[i].t]).filter(([, g]) => g > GL.MAX_GAP_MS).map(([t]) => t);
    assert.deepEqual(gaps(stored), gaps(dense), `seed ${seed}: gaps over 3 min`);
  }
});


// ── production cadence: 5 s polls, gap 15 s ───────────────────────────────────────────────────
const CAD5 = 5_000;
const GAP5 = D.tickGapMs(CAD5);
const recFor = (close, held) => ({ position: "R", recorded_at: new Date(close).toISOString(), minutes_held: held, pnl_pct: 1.5, amount_sol: 1, bin_range: { min: 95, max: 105 } });

async function writeAt5(readings, { drainMs = DRAIN_MS } = {}) {
  const h = harness();
  try {
    TS.setTickPollerCadenceMs(CAD5);
    let nextDrain = readings[0].t + drainMs;
    for (const r of readings) {
      while (nextDrain <= r.t) { h.at(nextDrain); nextDrain += drainMs; await TS.__tickStorePeriodicDrainForTest(); }
      h.at(r.t); h.tick(r.pnl, r.bin);
    }
    const end = readings[readings.length - 1].t;
    while (nextDrain <= end + 120_000) { h.at(nextDrain); nextDrain += drainMs; await TS.__tickStorePeriodicDrainForTest(); }
    return h.rows();
  } finally { TS.__setTickStoreTestHooks(null); }
}

test("5 s cadence (gap 15 s): busy-skips of 10–15 s are not gaps; a 15.001 s spacing is; a poller pause with the same value on both sides is equivalent for every reader", async () => {
  assert.equal(GAP5, 15_000);
  const rnd = mulberry(55);
  const readings = [];
  let t = T0, v = 1;
  const push = () => readings.push({ t, pnl: v, bin: 100 });
  // 6 min steady with busy-skips: spacings 5, 10, 14, 15 s (none a gap)
  while (t < T0 + 6 * 60_000) { push(); t += [5_000, 5_000, 10_000, 14_000, 15_000][Math.floor(rnd() * 5)]; }
  push();
  // a 60 s poller pause (management cycle), value the same on both sides
  t += 60_000; push();
  // 4 more minutes steady, then a 15.001 s spacing (a gap) with the same value, then a change
  const until = t + 4 * 60_000;
  while (t < until) { t += 5_000; push(); }
  t += 15_001; push();
  t += 5_000; push();
  v = 2; t += 5_000; push();
  while (t < until + 5 * 60_000) { t += 5_000; push(); }
  const stored = await writeAt5(readings);
  const byT = new Map(readings.map((r) => [r.t, r]));
  for (const s of stored) assert.ok(byT.has(s.t) && same(byT.get(s.t), s), "stored rows are real readings");
  assert.ok(stored.length < readings.length * 0.4, `${stored.length} of ${readings.length}`);
  // the 60 s pause and the 15.001 s spacing each end a run: the reading before and the first one after are both stored
  const idx = readings.findIndex((r, i) => i > 0 && r.t - readings[i - 1].t === 60_000);
  assert.ok(stored.some((s) => s.t === readings[idx].t) && stored.some((s) => s.t === readings[idx - 1].t) && stored.some((s) => s.t === readings[idx - 2].t), "pause: last two before + first after written");
  const idx2 = readings.findIndex((r, i) => i > 0 && r.t - readings[i - 1].t === 15_001);
  assert.ok(stored.some((s) => s.t === readings[idx2].t) && stored.some((s) => s.t === readings[idx2 - 1].t), "15.001 s spacing is a gap");
  // no run's rows are further apart than heartbeat + gap
  for (let i = 1; i < stored.length; i++) {
    if (same(stored[i], stored[i - 1])) {
      const dense = readings.filter((r) => r.t >= stored[i - 1].t && r.t <= stored[i].t);
      const spans = dense.slice(1).map((r, k) => r.t - dense[k].t);
      if (spans.every((x) => x <= GAP5)) assert.ok(stored[i].t - stored[i - 1].t <= HB + GAP5, "rows of a run are at most heartbeat + gap apart");
    }
  }
  // max-hold: fine sweep around every reading near the pause and the gap, plus random ones
  const start = readings[0].t, close = readings[readings.length - 1].t + 1_000, held = (close - start) / 60_000;
  const picks = new Set([idx - 2, idx - 1, idx, idx + 1, idx + 2, idx2 - 2, idx2 - 1, idx2, idx2 + 1, idx2 + 2]);
  for (let k = 0; k < 40; k++) picks.add(Math.floor(rnd() * readings.length));
  const grid = [];
  for (const i of picks) for (const d of [-CAD5, -1, 0, 1, CAD5]) { const tt = readings[i].t + d; if (tt > start && tt < close) grid.push((tt - start) / 60_000); }
  const a = MH.computeMaxHoldCf(recFor(close, held), asTicks(readings), { now: close, grid });
  const b = MH.computeMaxHoldCf(recFor(close, held), asTicks(stored), { now: close, grid });
  for (const g of grid) assert.deepEqual(b.grid[String(g)], a.grid[String(g)], `T=${g} min`);
  // ledger-truth lookups, every second
  for (let at = start; at <= close + 35 * 60_000; at += 1_000) assert.deepEqual(latestWithin(stored, at, 30 * 60_000), latestWithin(readings, at, 30 * 60_000), `ledger at ${at - start}`);
  // the offline filler with the production cadence reproduces the value in force
  const filled = D.fillSteadyGaps(stored, { cadenceMs: CAD5 });
  for (const r of readings) { const x = valueInForce(filled, r.t); assert.ok(x && same(x, r), `value in force at ${r.t - start}`); }
});

test("sweepStale / endRuns / endAll drop the run memory (size shrinks — a missing delete would leak one entry per closed position)", () => {
  const d = D.createRunDeduper({ gapMs: GAP5 });
  for (const k of ["a", "b", "c", "e"]) { d.offer(k, [1], T0, `${k}0`); d.offer(k, [1], T0 + CAD5, `${k}1`); }
  assert.equal(d.size(), 4);
  assert.deepEqual(d.sweepStale(T0 + CAD5 + GAP5), [], "not stale at exactly the gap");
  assert.equal(d.size(), 4);
  d.offer("a", [1], T0 + 2 * CAD5, "a2"); // a is seen again
  const out = d.sweepStale(T0 + CAD5 + GAP5 + 1); // b, c, e are stale; a (seen at T0 + 10 s) is not
  assert.deepEqual(out.sort(), ["b1", "c1", "e1"].sort());
  assert.equal(d.size(), 1, "the three stale runs were removed from the map");
  assert.deepEqual(d.sweepStale(T0 + CAD5 + GAP5 + 1), [], "nothing written twice");
  assert.deepEqual(d.endRuns(["a"]).sort(), ["a1", "a2"]);
  assert.equal(d.size(), 0, "endRuns removes the run");
  d.offer("z", [1], T0, "z0"); d.offer("y", [1], T0, "y0");
  assert.equal(d.size(), 2); d.endAll(); assert.equal(d.size(), 0, "endAll empties the map");
});

test("a clock that steps backwards does not throw and loses nothing: the run ends, the earlier-stamped reading starts a new run and is written", async () => {
  const d = D.createRunDeduper({ gapMs: GAP5 });
  assert.deepEqual(d.offer("k", [1], 10_000, "r10"), ["r10"]);
  assert.deepEqual(d.offer("k", [1], 15_000, "r15"), []);
  assert.deepEqual(d.offer("k", [1], 20_000, "r20"), []);
  // t = 12 s < the last reading (20 s): writer ends the run (its last two, 15 and 20, are written) then writes the new first reading
  assert.deepEqual(d.offer("k", [1], 12_000, "r12"), ["r15", "r20", "r12"]);
  assert.deepEqual(d.offer("k", [1], 17_000, "r17"), [], "the new run continues from the earlier time");
  assert.deepEqual(d.endAll(), ["r17"]);
  // through the real store
  const h = harness();
  try {
    TS.setTickPollerCadenceMs(CAD5);
    h.at(T0 + 10_000); h.tick(0.5, 1); h.at(T0 + 15_000); h.tick(0.5, 1); h.at(T0 + 20_000); h.tick(0.5, 1);
    assert.doesNotThrow(() => { h.at(T0 + 12_000); h.tick(0.5, 1); });
    await TS.flushTicks();
    assert.deepEqual(h.rows().map((r) => r.t - T0), [10_000, 12_000, 15_000, 20_000], "all four readings are stored, none twice");
  } finally { TS.__setTickStoreTestHooks(null); }
});

test("hard kill: the new bound — steady value 1 every 5 s for 10 min, SIGKILL (no flush), restart with value 2: the max-hold counterfactual reads wrong only inside ≈ 2 heartbeats before the kill", async () => {
  const hooksHolder = harness();
  try {
    TS.setTickPollerCadenceMs(CAD5);
    const readings = []; // the full series as the old writer would have stored it
    let nextDrain = T0 + DRAIN_MS;
    const feed = async (tt, val) => { while (nextDrain <= tt) { hooksHolder.at(nextDrain); nextDrain += DRAIN_MS; await TS.__tickStorePeriodicDrainForTest(); } hooksHolder.at(tt); hooksHolder.tick(val, 7); readings.push({ t: tt, pnl: val, bin: 7 }); };
    const KILL = 600_000;
    for (let tt = 0; tt < KILL; tt += CAD5) await feed(T0 + tt, 1);
    // SIGKILL: the in-memory run state and the unflushed buffer vanish; a new process starts 20 s later
    await TS.__tickStoreSettledForTest();
    TS.__setTickStoreTestHooks(hooksHolder.hooks); TS.setTickPollerCadenceMs(CAD5);
    nextDrain = T0 + KILL + 20_000 + DRAIN_MS;
    for (let tt = KILL + 20_000; tt < KILL + 20_000 + 10 * 60_000; tt += CAD5) await feed(T0 + tt, 2);
    hooksHolder.at(T0 + KILL + 20_000 + 10 * 60_000 + 120_000); await TS.__tickStorePeriodicDrainForTest();
    const stored = hooksHolder.rows();
    // rows of value 1: first, a heartbeat every 60 s (counted from the last written row), nothing after the last heartbeat
    assert.deepEqual(stored.filter((r) => r.pnl === 1).map((r) => (r.t - T0) / 1000), [0, 60, 120, 180, 240, 300, 360, 420, 480, 540]);
    const end = T0 + KILL + 20_000 + 10 * 60_000;
    const close = end + 1_000, start = T0, held = (close - start) / 60_000;
    const secs = []; for (let s = 400.5; s < 640; s += 1) secs.push(s);
    const grid = secs.map((s) => s / 60);
    const a = MH.computeMaxHoldCf(recFor(close, held), asTicks(readings), { now: close, grid });
    const b = MH.computeMaxHoldCf(recFor(close, held), asTicks(stored), { now: close, grid });
    const wrong = secs.filter((s) => JSON.stringify(a.grid[String(s / 60)]) !== JSON.stringify(b.grid[String(s / 60)]));
    assert.ok(wrong.length > 0, "a hard kill does lose something");
    assert.deepEqual(secs.filter((s) => !wrong.includes(s) && s > wrong[0] && s < wrong[wrong.length - 1]), [], "one contiguous window");
    assert.equal(wrong[0], 480.5, "wrong from the last-but-one heartbeat (480 s) on …");
    assert.equal(wrong[wrong.length - 1], 589.5, "… until the third-last reading before the kill (the last two of the run are pending in memory)");
    assert.ok((wrong[wrong.length - 1] - wrong[0] + 1) * 1000 <= 2 * HB, `wrong window ${wrong.length} s ≤ 2 heartbeats (${2 * HB / 1000} s)`);
    // ledger-truth is not affected: the latest row within 30 min at any time inside the steady stretch is the true value
    for (let at = T0; at < T0 + KILL; at += 1_000) assert.equal(latestWithin(stored, at, 30 * 60_000)[0], 1, `ledger at ${(at - T0) / 1000}`);
    // what the lost tail costs "value held until": the table says value 1 until the last heartbeat (540 s), the true run ended at 595 s
    assert.ok(KILL - 5_000 - 540_000 <= HB, "the unknown tail is at most one heartbeat");
  } finally { TS.__setTickStoreTestHooks(null); }
});

// ── position_liquidity_ticks ──────────────────────────────────────────────────────────────────
const liqPos = (over = {}) => ({ position: "POS", pool: "POOL", pair: "X-SOL", total_value_true_usd: 100, sol_price_usd: 100, liq_x_usd: 40, liq_y_usd: 60, pnl_quality: "valid", ...over });

test("recordLiquidityTicks: the same run rule — change, gap, stale sweep, shutdown, every recorded value", async () => {
  const inserted = [];
  let clock = T0;
  LS.__setLiquidityStoreTestHooks({ enabled: true, now: () => clock, insert: async (b) => { inserted.push(...b); } });
  try {
    const rec = (over, ms, pos = "POS") => { clock = T0 + ms; LS.recordLiquidityTicks([liqPos({ position: pos, ...over })], new Date(T0 + ms)); };
    const off = (pos = "POS") => inserted.filter((r) => r.position_address === pos).map((r) => r.captured_at.getTime() - T0).sort((a, b) => a - b);
    for (let i = 0; i < 10; i++) rec({}, i * CAD);
    rec({ total_value_true_usd: 101 }, 10 * CAD); // change
    rec({ total_value_true_usd: 101, sol_price_usd: 101 }, 11 * CAD); // liquidity_sol only
    rec({ total_value_true_usd: 101, sol_price_usd: 101, liq_x_usd: 41 }, 12 * CAD);
    rec({ total_value_true_usd: 101, sol_price_usd: 101, liq_x_usd: 41, liq_y_usd: 59 }, 13 * CAD);
    rec({ total_value_true_usd: 101, sol_price_usd: 101, liq_x_usd: 41, liq_y_usd: 59, pnl_quality: "missing_price" }, 14 * CAD);
    for (let i = 15; i < 20; i++) rec({ total_value_true_usd: 101, sol_price_usd: 101, liq_x_usd: 41, liq_y_usd: 59, pnl_quality: "missing_price" }, i * CAD);
    await LS.__liquidityPeriodicDrainForTest();
    assert.deepEqual(off(), [0, 8, 9, 10, 11, 12, 13, 14].map((i) => i * CAD), "the open run (14…19) still pending");
    clock = T0 + 19 * CAD + GAP + 1; await LS.__liquidityPeriodicDrainForTest(); // stale: last two written
    assert.deepEqual(off(), [0, 8, 9, 10, 11, 12, 13, 14, 18, 19].map((i) => i * CAD));
    // gap: equal sample after a pause is written, the run before it ends
    for (let i = 0; i < 5; i++) rec({}, 600_000 + i * CAD, "G");
    rec({}, 600_000 + 4 * CAD + GAP + 1, "G");
    await LS.flushLiquidityTicks(); // shutdown: open runs ended
    assert.deepEqual(off("G"), [600_000, 600_000 + 3 * CAD, 600_000 + 4 * CAD, 600_000 + 4 * CAD + GAP + 1]);
    LS.recordLiquidityTicks([liqPos({ position: "BAD", total_value_true_usd: -1 }), { pool: "x" }], new Date(T0));
    await LS.flushLiquidityTicks();
    assert.ok(!inserted.some((r) => r.position_address === "BAD"));
  } finally { LS.__setLiquidityStoreTestHooks(null); }
});

test("recordLiquidityTicks S1: samples skipped while a batch was in flight survive its failure", async () => {
  const realErr = console.error; console.error = () => {};
  const inserted = [];
  let clock = T0, reject = null, fail = true;
  LS.__setLiquidityStoreTestHooks({ enabled: true, now: () => clock, insert: (b) => (fail ? (fail = false, new Promise((_, rej) => { reject = rej; })) : (inserted.push(...b), Promise.resolve())) });
  try {
    LS.recordLiquidityTicks([liqPos()], new Date(T0));
    LS.__liquidityPeriodicDrainForTest();
    await new Promise((r) => setImmediate(r));
    for (let i = 1; i <= 4; i++) { clock = T0 + i * CAD; LS.recordLiquidityTicks([liqPos()], new Date(clock)); }
    reject(new Error("db down"));
    await new Promise((r) => setImmediate(r)); await LS.flushLiquidityTicks();
    assert.deepEqual(inserted.map((r) => (r.captured_at.getTime() - T0) / CAD), [3, 4]);
  } finally { console.error = realErr; LS.__setLiquidityStoreTestHooks(null); }
});
