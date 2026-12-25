// Efficiency review P2 (2026-12-01): state.js persists only what changed under the pg backend.
// Every test drives the REAL state.js exports against an in-memory fake of the Postgres layer
// (__setStatePersistenceForTests), with a controlled clock (global Date is replaced, so every
// `new Date()` inside state.js reads the fake time and two runs of one seeded sequence produce
// byte-identical caches).
process.env.PERSIST_BACKEND = "json"; // the fake db is injected; nothing reads db/pool.js here
process.env.DRY_RUN = "true";
process.env.OPENAI_API_KEY = "mock-key";

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const S = await import("../state.js");

// ── fake clock ────────────────────────────────────────────────────────────────
const RealDate = Date;
let fakeNow = RealDate.UTC(2026, 11, 1, 0, 0, 0);
class FakeDate extends RealDate {
  constructor(...a) { if (a.length === 0) super(fakeNow); else super(...a); }
  static now() { return fakeNow; }
}
globalThis.Date = FakeDate;
const advance = (ms) => { fakeNow += ms; };

// ── fake Postgres ─────────────────────────────────────────────────────────────
function makeFakeDb(seed = null) {
  const img = { positions: new Map(), cols: new Map(), meta: new Map(), events: [] };
  if (seed) {
    for (const [k, v] of seed.positions) {
      img.positions.set(k, v);
      const c = S.positionColumns(JSON.parse(v));
      img.cols.set(k, [c.pool_address, c.base_mint, c.pair, c.lower_bin, c.upper_bin, c.strategy, c.deployed_at, c.out_of_range_at, c.gas_sol, c.note, c.closed, c.closed_at]);
    }
    for (const [k, v] of seed.meta) img.meta.set(k, v);
  }
  const fake = { img, txDone: 0, txLog: [], failNext: 0 };
  fake.db = {
    usePg: () => true,
    query: async (text, params = []) => {
      if (/^SELECT data FROM positions/.test(text)) return { rows: [...img.positions.values()].map((j) => ({ data: JSON.parse(j) })) };
      if (/FROM state_doc/.test(text)) return { rows: [] };
      if (/FROM state_meta/.test(text)) {
        return { rows: [...img.meta].filter(([k]) => params[0].includes(k)).map(([key, j]) => ({ key, value: JSON.parse(j) })) };
      }
      if (/FROM position_events/.test(text)) return { rows: [] };
      throw new Error(`unexpected query: ${text}`);
    },
    withTransaction: async (fn) => {
      const staged = { pos: new Map(), del: [], meta: new Map(), events: [] };
      const entry = { upserts: [], deletes: [], meta: [], events: 0 };
      const client = {
        query: async (text, params) => {
          if (/^\s*INSERT INTO positions/.test(text)) { staged.pos.set(params[0], params); entry.upserts.push(params[0]); return { rowCount: 1 }; }
          if (/^DELETE FROM positions/.test(text)) { staged.del.push(params[0]); entry.deletes.push(params[0]); return { rowCount: 1 }; }
          if (/^INSERT INTO position_events/.test(text)) { staged.events.push(params); entry.events++; return { rowCount: 1 }; }
          if (/^INSERT INTO state_meta/.test(text)) { staged.meta.set(params[0], params[1]); entry.meta.push(params[0]); return { rowCount: 1 }; }
          throw new Error(`unexpected tx query: ${text}`);
        },
      };
      try {
        await fn(client);
        if (fake.failNext > 0) { fake.failNext--; throw new Error("injected failure"); }
        for (const [addr, p] of staged.pos) { img.positions.set(addr, p[13]); img.cols.set(addr, p.slice(1, 13)); }
        for (const addr of staged.del) { img.positions.delete(addr); img.cols.delete(addr); }
        for (const [k, v] of staged.meta) img.meta.set(k, v);
        img.events.push(...staged.events);
        fake.txLog.push(entry);
      } finally {
        fake.txDone++;
      }
    },
  };
  return fake;
}

async function settle(fake, mods = [S]) {
  for (let i = 0; i < 200; i++) {
    await new Promise((r) => setImmediate(r));
    const queued = mods.reduce((n, m) => n + m.statePersistStats().transactions, 0);
    if (fake.txDone >= queued) break;
  }
  await new Promise((r) => setImmediate(r)); // let a failure handler run
}

/** A view of one fake database that counts every statement a process sends through it. */
function countingDb(fake) {
  const c = { calls: 0 };
  c.db = {
    usePg: () => true,
    query: (...a) => { c.calls++; return fake.db.query(...a); },
    withTransaction: (fn) => { c.calls++; return fake.db.withTransaction(fn); },
  };
  return c;
}

// ── independent reference: the parent commit's (fa66de2) persist semantics ─────
// Simplified copy of fa66de2 state.js save()/persistNormalized: on EVERY save, stringify every
// row and upsert the ones that differ from what was last persisted, delete vanished rows, and
// upsert all seven state_meta keys. Driven by the real module's saves (onSave seam), it does not
// share any code with the new persist path.
const REF_META = ["baseline", "cumulative_gas_sol", "_lastBriefingDate", "recentEvents", "lastUpdated", "_screeningStarvation", "_deferredExitSwaps"];
function makeReference() {
  const ref = { positions: new Map(), meta: new Map(), lastPersisted: new Map(), saves: 0 };
  ref.onSave = (state) => {
    ref.saves++;
    const seen = new Set();
    for (const [addr, obj] of Object.entries(state.positions)) {
      seen.add(addr);
      const j = JSON.stringify(obj);
      if (ref.lastPersisted.get(addr) !== j) { ref.lastPersisted.set(addr, j); ref.positions.set(addr, j); }
    }
    for (const a of [...ref.lastPersisted.keys()]) if (!seen.has(a)) { ref.lastPersisted.delete(a); ref.positions.delete(a); }
    const meta = {
      baseline: state.baseline ?? null,
      cumulative_gas_sol: state.cumulative_gas_sol ?? null,
      _lastBriefingDate: state._lastBriefingDate ?? null,
      recentEvents: state.recentEvents ?? [],
      lastUpdated: state.lastUpdated,
      _screeningStarvation: state._screeningStarvation ?? null,
      _deferredExitSwaps: state._deferredExitSwaps ?? null,
    };
    for (const key of REF_META) ref.meta.set(key, JSON.stringify(meta[key] ?? null));
  };
  return ref;
}

function imageSnapshot(fake) {
  return {
    positions: new Map(fake.img.positions),
    meta: new Map(fake.img.meta),
  };
}

// Marks this module instance as the agent (the shutdown flush is honoured only there) without a live timer.
const asAgent = (M) => { M.startStatePersistVerifier({ setIntervalFn: () => ({}), clearIntervalFn: () => {} }); M.stopStatePersistVerifier(); };

const json = (v) => JSON.stringify(v);
const BASE = { total_deposited: 0, last_signature: null, deposits: [] };
/** A save that changes nothing (the baseline is set to an equal value). */
const unchangedSave = () => S.saveBaselineState(structuredClone(BASE));
const plain = (v) => JSON.parse(JSON.stringify(v));

/** The image equals the live cache: every row byte-for-byte, the promoted columns, every meta key. */
function assertImageIsCache(fake, cache, { lastUpdatedExact = true } = {}) {
  const addrs = Object.keys(cache.positions).sort();
  assert.deepEqual([...fake.img.positions.keys()].sort(), addrs, "row set");
  for (const a of addrs) {
    assert.equal(fake.img.positions.get(a), json(cache.positions[a]), `row ${a}`);
    const c = S.positionColumns(JSON.parse(fake.img.positions.get(a)));
    assert.deepEqual(fake.img.cols.get(a), [c.pool_address, c.base_mint, c.pair, c.lower_bin, c.upper_bin, c.strategy, c.deployed_at, c.out_of_range_at, c.gas_sol, c.note, c.closed, c.closed_at], `columns ${a}`);
  }
  const want = {
    baseline: cache.baseline ?? null,
    cumulative_gas_sol: cache.cumulative_gas_sol ?? null,
    _lastBriefingDate: cache._lastBriefingDate ?? null,
    recentEvents: cache.recentEvents ?? [],
    _screeningStarvation: cache._screeningStarvation ?? null,
    _deferredExitSwaps: cache._deferredExitSwaps ?? null,
  };
  for (const [k, v] of Object.entries(want)) assert.equal(fake.img.meta.get(k), json(v), `meta ${k}`);
  const lu = JSON.parse(fake.img.meta.get("lastUpdated") ?? "null");
  if (lastUpdatedExact) assert.equal(lu, cache.lastUpdated, "lastUpdated exact");
  else {
    const lag = RealDate.parse(cache.lastUpdated) - RealDate.parse(lu);
    assert.ok(lag >= 0 && lag <= S.STATE_LAST_UPDATED_PERSIST_MS, `lastUpdated lag ${lag} ms`);
  }
}

// ── seeded random sequence ───────────────────────────────────────────────────
function mulberry32(a) {
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const MGMT = {
  trailingTakeProfit: true, trailingTriggerPct: 2, trailingDropPct: 1.5, trailingMinPnlPct: null, trailingOvershootPct: 0.5,
  stopLossPct: -15, takeProfitPct: 35, twapGuardEnabled: false, roundTripHarvestEnabled: false,
  outOfRangeBinsToClose: 50, outOfRangeBinsToCloseUnfilled: 25, unfilledMaxPnlPct: 1.0,
  outOfRangeWaitMinutesAbove: 720, outOfRangeWaitMinutesBelow: 60, oorAboveStableTicks: 2,
  minFeePerTvl24h: 1, minAgeBeforeYieldCheck: 60, poolHealthMinSnapshots: 0,
};
const tickData = (rng) => {
  const pnl = Math.round((rng() * 20 - 8) * 100) / 100;
  const active = Math.floor(rng() * 120) - 10;
  return {
    pnl_pct: pnl, effective_pnl_pct: pnl, pnl_basis: "sol", in_range: active >= 0 && active <= 100, active_bin: active,
    lower_bin: 0, upper_bin: 100, fee_per_tvl_24h: 5, age_minutes: 30 + Math.floor(rng() * 300), fresh_snapshots: 10, pnl_quality: "valid",
  };
};

function track(addr, extra = {}) {
  S.trackPosition({ position: addr, pool: `POOL_${addr}`, pool_name: `${addr}-SOL`, strategy: "spot", amount_sol: 1, initial_value_usd: 100, bin_range: { min: 0, max: 100 }, active_bin: 50, ...extra });
}

/** One seeded run of mixed mutations; `afterStep(i)` is awaited after every step. */
async function runSequence(seed, steps, afterStep) {
  const rng = mulberry32(seed);
  const pick = (arr) => arr[Math.floor(rng() * arr.length)];
  const all = () => S.getTrackedPositions(false).map((p) => p.position);
  const open = () => S.getTrackedPositions(true).map((p) => p.position);
  const closed = () => S.getTrackedPositions(false).filter((p) => p.closed).map((p) => p.position);
  let n = 0;
  // A backlog of closed rows (late amendments must reach them).
  for (let i = 0; i < 30; i++) { track(`B${i}`); S.recordClose(`B${i}`, "backlog"); advance(1000); }
  for (let i = 0; i < 4; i++) { track(`P${n++}`); advance(500); }
  await afterStep(-1);
  for (let i = 0; i < steps; i++) {
    const r = rng();
    const o = open(); const c = closed();
    if (r < 0.06) { track(`P${n++}`, rng() < 0.3 ? { adopted: true, strategy_source: "manual_adoption" } : {}); }
    else if (r < 0.30 && o.length) { S.updatePnlAndCheckExits(pick(o), tickData(rng), MGMT); }
    else if (r < 0.38 && o.length) { S.confirmPeak(pick(o), Math.round(rng() * 1000) / 100, 1 + Math.floor(rng() * 2)); }
    else if (r < 0.44 && o.length) { S.registerExitSignal(pick(o), pick(["STOP_LOSS", "TRAILING_TP"]), 2); }
    else if (r < 0.49) { S.setPositionInstruction(pick(all()), `note ${i} ${Math.floor(rng() * 100)}`); }
    else if (r < 0.53 && o.length) { S.setPositionHold(pick(o), rng() < 0.6, `hold ${i}`); }
    else if (r < 0.57) { S.recordClaim(pick(all()), { sol: rng() / 10, usd: rng() * 20 }); }
    else if (r < 0.60) { S.addGasToPosition(pick(all()), 0.00001 * (1 + Math.floor(rng() * 5))); }
    else if (r < 0.64 && o.length) { S.markOutOfRange(pick(o)); }
    else if (r < 0.66 && o.length) { S.markInRange(pick(o)); }
    else if (r < 0.71 && o.length > 1) { S.recordClose(pick(o), `close ${i}`); }
    else if (r < 0.74 && c.length) { const a = pick(c); S.adoptOrphanPosition({ position: a, pool: `POOL_${a}`, pair: `${a}-SOL` }); }
    else if (r < 0.78 && c.length) { S.updateClosedPositionPnL(pick(c), rng() * 10 - 5, rng(), rng(), rng() / 10, rng()); }
    else if (r < 0.81 && c.length) { S.recordReconciledClose(pick(c), { exitPnlPct: rng() * 10 - 5, exitPnlValue: rng(), feesSol: rng() / 100 }); }
    else if (r < 0.83 && c.length) { S.setPositionLazy(pick(c), rng() < 0.5); }
    else if (r < 0.86) { S.saveBaselineState({ total_deposited: Math.floor(rng() * 10), last_signature: `sig${i}`, deposits: [] }); }
    else if (r < 0.88) { S.saveScreeningStarvation({ consecutive_empty_cycles: Math.floor(rng() * 20), last_relax_at: null }); }
    else if (r < 0.91) { S.recordDeferredExitSwap(`MINT${Math.floor(rng() * 3)}`, { usd: rng() * 10, label: "x" }); }
    else if (r < 0.93) { S.clearDeferredExitSwap(`MINT${Math.floor(rng() * 3)}`); }
    else if (r < 0.95) { S.setLastBriefingDate(); }
    else if (r < 0.97) { unchangedSave(); } // an unchanged save
    else { /* clock only */ }
    advance(Math.floor(rng() * 20_000));
    await afterStep(i);
  }
}

test("OLD vs NEW: the same seeded sequence leaves the same database after every save", async () => {
  const SEED = 20261201;
  const STEPS = 700;
  const start = fakeNow;

  // OLD (legacy: diff every row, write every meta key on every save).
  const old = makeFakeDb();
  S.__setStatePersistenceForTests({ db: old.db, legacy: true });
  const oldCache = await S.initState();
  const oldImages = [];
  await runSequence(SEED, STEPS, async () => {
    await settle(old);
    assertImageIsCache(old, oldCache); // the legacy write is exactly the cache
    oldImages.push(imageSnapshot(old));
  });
  const oldStats = S.statePersistStats();

  // NEW, from the same clock, with the independent reference (parent-commit semantics) observing every save.
  fakeNow = start;
  const neu = makeFakeDb();
  const ref = makeReference();
  S.__setStatePersistenceForTests({ db: neu.db, onSave: ref.onSave });
  const newCache = await S.initState();
  let step = 0;
  await runSequence(SEED, STEPS, async () => {
    await settle(neu);
    assertImageIsCache(neu, newCache, { lastUpdatedExact: false });
    const o = oldImages[step++];
    assert.deepEqual(neu.img.positions, o.positions, `positions at step ${step}`);
    for (const [k, v] of o.meta) if (k !== "lastUpdated") assert.equal(neu.img.meta.get(k), v, `meta ${k} at step ${step}`);
    // Second, independent differential: the reference image after the same saves.
    assert.deepEqual(neu.img.positions, ref.positions, `reference positions at step ${step}`);
    for (const k of REF_META) {
      if (k === "lastUpdated") {
        const lag = RealDate.parse(JSON.parse(ref.meta.get(k))) - RealDate.parse(JSON.parse(neu.img.meta.get(k)));
        assert.ok(lag >= 0 && lag <= S.STATE_LAST_UPDATED_PERSIST_MS, `reference lastUpdated lag ${lag} ms at step ${step}`);
      } else {
        assert.equal(neu.img.meta.get(k), ref.meta.get(k), `reference meta ${k} at step ${step}`);
      }
    }
  });
  assert.ok(ref.saves > STEPS / 2, `the reference saw the saves (${ref.saves})`);
  assert.equal(step, oldImages.length);
  const newStats = S.statePersistStats();
  assert.equal(JSON.stringify(newCache), JSON.stringify(oldCache), "both runs built the same cache");
  assert.equal(newStats.missed_marks, 0, "no mutation path forgot to mark a closed row");
  // Small map + frequent late amendments + a verify pass every ~6 steps: fewer rows serialised, not a large ratio here
  // (the 1,600-row test measures the production shape).
  assert.ok(newStats.rows_serialised < oldStats.rows_serialised, `serialised ${newStats.rows_serialised} vs ${oldStats.rows_serialised}`);
  assert.ok(newStats.meta_rows_written < oldStats.meta_rows_written / 2, `meta rows ${newStats.meta_rows_written} vs ${oldStats.meta_rows_written}`);
  assert.ok(newStats.position_rows_written <= oldStats.position_rows_written);

  // The agent's shutdown flush: lastUpdated exact.
  asAgent(S);
  await S.flushState({ agentShutdown: true });
  assertImageIsCache(neu, newCache, { lastUpdatedExact: true });

  // Restart: initState() against the image reproduces the cache exactly.
  const before = plain(newCache);
  S.__setStatePersistenceForTests({ db: neu.db });
  const after = await S.initState();
  assert.deepEqual(plain(after), before);
  console.log(`[P2 equivalence] ${STEPS} steps: rows serialised old ${oldStats.rows_serialised} → new ${newStats.rows_serialised}; ` +
    `position rows written old ${oldStats.position_rows_written} → new ${newStats.position_rows_written}; ` +
    `meta rows written old ${oldStats.meta_rows_written} → new ${newStats.meta_rows_written}; transactions old ${oldStats.transactions} → new ${newStats.transactions}`);
});

async function bigImage(closedN, openN) {
  // Build one closed and one open row through the real exports, then clone them in the image.
  const f = makeFakeDb();
  S.__setStatePersistenceForTests({ db: f.db });
  await S.initState();
  track("TEMPLATE_C"); S.recordClose("TEMPLATE_C", "template");
  track("TEMPLATE_O");
  await S.flushState();
  const c = JSON.parse(f.img.positions.get("TEMPLATE_C"));
  const o = JSON.parse(f.img.positions.get("TEMPLATE_O"));
  const seed = { positions: new Map(), meta: new Map(f.img.meta) };
  for (let i = 0; i < closedN; i++) {
    const a = `C${String(i).padStart(4, "0")}`;
    seed.positions.set(a, JSON.stringify({ ...c, position: a, pool: `POOL_${a}`, pool_name: `${a}-SOL`, notes: [...c.notes, "x".repeat(2000)] }));
  }
  for (let i = 0; i < openN; i++) {
    const a = `O${i}`;
    seed.positions.set(a, JSON.stringify({ ...o, position: a, pool: `POOL_${a}`, pool_name: `${a}-SOL` }));
  }
  return seed;
}

test("1,600 closed + 3 open rows: one pnl tick writes one row; an unchanged save writes nothing", async () => {
  const seed = await bigImage(1600, 3);
  for (const legacy of [true, false]) {
    const fake = makeFakeDb(seed);
    S.__setStatePersistenceForTests({ db: fake.db, legacy });
    const cache = await S.initState();
    unchangedSave();
    await settle(fake);
    advance(5_000);
    S.updatePnlAndCheckExits("O1", { ...tickData(mulberry32(7)), pnl_pct: 1.23, effective_pnl_pct: 1.23 }, MGMT);
    await settle(fake);
    const st = S.statePersistStats();
    const tickTx = fake.txLog.at(-1);
    if (legacy) {
      assert.equal(st.last.serialised, 1603);
      assert.equal(st.last.meta_keys.length, 7);
    } else {
      assert.equal(st.last.serialised, 3, "only the open rows are serialised");
      assert.equal(st.last.skipped, 1600);
      assert.equal(st.last.upserts, 1);
      assert.deepEqual(fake.txLog.at(-1).upserts, ["O1"]);
      assert.deepEqual(fake.txLog.at(-1).meta, ["lastUpdated"], "lastUpdated rides along with a row write, nothing else");
      // An unchanged save writes nothing.
      const tx = S.statePersistStats().transactions;
      advance(1_000);
      unchangedSave();
      await settle(fake);
      assert.equal(S.statePersistStats().transactions, tx, "no transaction");
      assert.equal(S.statePersistStats().last.serialised, 3);
      // 31 s after the last lastUpdated write: an unchanged save writes lastUpdated only.
      advance(30_000);
      unchangedSave();
      await settle(fake);
      assert.deepEqual(fake.txLog.at(-1).meta, ["lastUpdated"]);
      assert.deepEqual(fake.txLog.at(-1).upserts, []);
      // The periodic full verification pass serialises every row and finds nothing to write.
      advance(S.STATE_FULL_VERIFY_INTERVAL_MS);
      const tx2 = S.statePersistStats().transactions;
      unchangedSave();
      await settle(fake);
      assert.equal(S.statePersistStats().last.full, true);
      assert.equal(S.statePersistStats().last.serialised, 1603);
      assert.equal(S.statePersistStats().last.upserts, 0);
      assert.equal(S.statePersistStats().missed_marks, 0);
      assert.ok(S.statePersistStats().transactions <= tx2 + 1);
      asAgent(S);
      await S.flushState({ agentShutdown: true });
      assertImageIsCache(fake, cache);
    }
    console.log(`[P2 1600+3] ${legacy ? "old" : "new"}: one pnl tick serialised ${st.last.serialised} rows, wrote ${tickTx.upserts.length} position row(s) + ${tickTx.meta.length} state_meta row(s)`);
  }
});

test("a late amendment to a closed row is written by the very next save", async () => {
  const seed = await bigImage(50, 1);
  const fake = makeFakeDb(seed);
  S.__setStatePersistenceForTests({ db: fake.db });
  const cache = await S.initState();
  advance(S.STATE_TOUCH_WATCH_MS + 1); // nothing is watched
  S.updateClosedPositionPnL("C0007", 3.21, 1, 0.5, 0.03, 4);
  await settle(fake);
  assert.deepEqual(fake.txLog.at(-1).upserts, ["C0007"]);
  assert.equal(S.statePersistStats().last.full, true); // first save after a long gap is also the verify pass
  advance(1000);
  S.setPositionInstruction("C0010", "late note");
  await settle(fake);
  assert.equal(S.statePersistStats().last.full, false);
  assert.deepEqual(fake.txLog.at(-1).upserts, ["C0010"]);
  advance(1000);
  S.adoptOrphanPosition({ position: "C0011", pool: "POOL_C0011", pair: "C0011-SOL" }); // resurrect
  await settle(fake);
  assert.ok(fake.txLog.at(-1).upserts.includes("C0011"));
  assert.equal(JSON.parse(fake.img.positions.get("C0011")).closed, false);
  advance(1000);
  S.recordClose("C0011", "closed again");
  await settle(fake);
  assert.equal(JSON.parse(fake.img.positions.get("C0011")).closed, true);
  assertImageIsCache(fake, cache, { lastUpdatedExact: false });
  assert.equal(S.statePersistStats().missed_marks, 0);
});

test("a mutation through an iteration (normalizeAdoptedStrategies) on a closed row is marked", async () => {
  const fake = makeFakeDb();
  S.__setStatePersistenceForTests({ db: fake.db });
  const cache = await S.initState();
  track("AD1", { adopted: true, strategy: "spot", strategy_source: "test_source" });
  S.recordClose("AD1", "x");
  await settle(fake);
  // Make it look like a pre-2026-08-21 adopted row, persisted as such (no mark left).
  cache.positions.AD1.strategy_source = null;
  cache.positions.AD1.strategy = "spot";
  cache.recentEvents = cache.recentEvents.filter((e) => e.position !== "AD1"); // no deploy-event provenance
  advance(S.STATE_FULL_VERIFY_INTERVAL_MS + 1);
  unchangedSave(); // the verify pass writes it (and logs it)
  await settle(fake);
  advance(S.STATE_TOUCH_WATCH_MS + 1);
  unchangedSave();
  await settle(fake);
  const missedBefore = S.statePersistStats().missed_marks;
  assert.equal(S.normalizeAdoptedStrategies(), 1);
  await settle(fake);
  assert.equal(S.statePersistStats().last.full, false);
  assert.equal(JSON.parse(fake.img.positions.get("AD1")).strategy, "manual");
  assert.equal(S.statePersistStats().missed_marks, missedBefore);
  assertImageIsCache(fake, cache, { lastUpdatedExact: false });
});

test("self-healing: an unmarked change to a closed row is found by the verification pass and logged", async () => {
  const seed = await bigImage(20, 1);
  const fake = makeFakeDb(seed);
  S.__setStatePersistenceForTests({ db: fake.db });
  const cache = await S.initState();
  const lines = [];
  const origErr = console.error;
  console.error = (...a) => { lines.push(a.join(" ")); };
  try {
    advance(1000);
    // A mutation that bypasses posAt (as a forgetful new mutator would).
    S.getTrackedPositions(false).find((p) => p.position === "C0003").notes.push("unmarked");
    S.updatePnlAndCheckExits("O0", { ...tickData(mulberry32(3)) }, MGMT); // an unrelated save, fast path
    await settle(fake);
    assert.ok(!fake.img.positions.get("C0003").includes("unmarked"), "the fast path skipped it");
    advance(S.STATE_FULL_VERIFY_INTERVAL_MS);
    S.updatePnlAndCheckExits("O0", { ...tickData(mulberry32(4)) }, MGMT);
    await settle(fake);
    assert.ok(fake.img.positions.get("C0003").includes("unmarked"), "the verification pass wrote it");
    assert.equal(S.statePersistStats().missed_marks, 1);
    assert.ok(lines.some((l) => /\[STATE_PERSIST\] verification pass found 1 closed position row/.test(l) && /C0003/.test(l)), "logged loudly");
    assertImageIsCache(fake, cache, { lastUpdatedExact: false });
  } finally {
    console.error = origErr;
  }
});

test("flushState(): the default only awaits the chain; the agent's shutdown flush writes an unmarked change, every meta key and lastUpdated", async () => {
  const seed = await bigImage(5, 1);
  const fake = makeFakeDb(seed);
  S.__setStatePersistenceForTests({ db: fake.db });
  const cache = await S.initState();
  unchangedSave();
  await settle(fake);
  advance(1000);
  S.updatePnlAndCheckExits("O0", { ...tickData(mulberry32(5)) }, MGMT);
  await settle(fake);
  advance(2000);
  unchangedSave(); // lastUpdated moves; throttled, not written
  await settle(fake);
  assert.notEqual(JSON.parse(fake.img.meta.get("lastUpdated")), cache.lastUpdated);
  const origErr = console.error; console.error = () => {};
  try {
    S.getTrackedPositions(false).find((p) => p.position === "C0001").notes.push("unmarked");
    fake.img.meta.set("baseline", JSON.stringify({ external: true })); // an external writer while running
    S.setPositionInstruction("O0", "x"); // a save that does not change the baseline: the external value survives it
    await settle(fake);
    assert.equal(fake.img.meta.get("baseline"), JSON.stringify({ external: true }));
    // The default flush (CLI, skim persist, live callers) sends nothing more.
    const tx = fake.txLog.length;
    await S.flushState();
    assert.equal(fake.txLog.length, tx, "default flushState only awaits the write chain");
    assert.equal(fake.img.meta.get("baseline"), JSON.stringify({ external: true }));
    asAgent(S);
    await S.flushState({ agentShutdown: true }); // the agent's shutdown flush: every key from the cache
  } finally { console.error = origErr; }
  assertImageIsCache(fake, cache, { lastUpdatedExact: true });
});

test("a failed transaction is retried by the next save (rows and meta keys)", async () => {
  const seed = await bigImage(5, 2);
  const fake = makeFakeDb(seed);
  S.__setStatePersistenceForTests({ db: fake.db });
  const cache = await S.initState();
  const origErr = console.error; console.error = () => {};
  try {
    advance(1000);
    fake.failNext = 1;
    S.setPositionInstruction("C0002", "will fail once");
    S.saveScreeningStarvation({ consecutive_empty_cycles: 9 });
    await settle(fake);
    assert.ok(!fake.img.positions.get("C0002").includes("will fail once"));
    advance(1000);
    S.updatePnlAndCheckExits("O1", { ...tickData(mulberry32(9)) }, MGMT);
    await settle(fake);
    assertImageIsCache(fake, cache, { lastUpdatedExact: false });
  } finally { console.error = origErr; }
});

test("structure: state.js looks positions up by address only through posAt / rawPos", () => {
  const src = fs.readFileSync(new URL("../state.js", import.meta.url), "utf8");
  const code = src.split("\n").filter((l) => { const t = l.trim(); return !t.startsWith("//") && !t.startsWith("*"); });
  // Every `positions[` index outside the helpers is a creation (trackPosition) or the hydration of a local map.
  const allowed = [
    "  const pos = state.positions[address];", // posAt
    "  return state.positions[address];", // rawPos
    "  state.positions[position] = row;", // storeNewRow (touchPosition right above)
    "    const obj = positions[addr];", // enqueuePgPersist: the diff itself
    "      const names = missed.slice(0, 5).map((a) => `${positions[a]?.pool_name || \"?\"} ${a.slice(0, 8)}`).join(\", \");", // the verify-pass log line
    "    if (obj && obj.position) positions[obj.position] = obj;", // hydrateFromPg local map
  ];
  const hits = src.split("\n").filter((l) => /positions\??\.?\[/.test(l));
  for (const l of hits) assert.ok(allowed.includes(l), `unexpected direct position lookup (use posAt): ${l.trim()}`);
  assert.match(src, /touchPosition\(position\);[^\n]*\n {2}state\.positions\[position\] = row;/);
  // EVERY access to a `.positions` / `["positions"]` member is reviewed: an alias of the map
  // (`const m = state.positions; m[a]`), a destructuring (`const { [a]: p } = state.positions`),
  // an iteration of `load().positions` or `state["positions"]` adds a line here and fails.
  const members = code.filter((l) => /(\.|\[\s*["'`])positions\b/.test(l)).map((l) => l.trim());
  assert.deepEqual(members, [
    "return state.positions[address];", // rawPos
    "const pos = state.positions[address];", // posAt
    "if (doc && doc.positions && Object.keys(doc.positions).length) {", // hydrateFromPg: legacy state_doc
    "for (const [addr, obj] of Object.entries(_cache.positions)) {", // initState: what the DB holds
    "const positions = state.positions;", // enqueuePgPersist: the diff itself
    "state.positions[position] = row;", // storeNewRow (trackPosition, outage backfill)
    "for (const pos of Object.values(state.positions || {})) {", // normalizeAdoptedStrategies — touchPosition on mutation
    "for (const pos of Object.values(state.positions || {})) {", // syncConfiguredManagementProfiles — open rows, touchPosition
    "const all = Object.values(state.positions);", // getTrackedPositions (read; no mark, see the verify pass)
    "const open = Object.values(state.positions).filter((p) => !p.closed);", // getStateSummary (read)
    "const closed = Object.values(state.positions).filter((p) => p.closed);", // getStateSummary (read)
    "const totalFeesClaimed = Object.values(state.positions)", // getStateSummary (read)
    "for (const posId in state.positions) {", // syncOpenPositions — rawPos + touchPosition
    "const onChainPositions = liveResult.positions || [];", // reconcileStateWithChain: the RPC result, not the map
    "for (const posId in state.positions) {", // reconcileStateWithChain — rawPos, re-read after the await, touchPosition
  ]);
  // A destructuring of the map itself (`const { positions } = state`) would bypass the member check.
  const destructured = code.filter((l) => /\{[^}]*\bpositions\b[^}]*\}\s*=[^=>]/.test(l));
  assert.deepEqual(destructured, [], `destructured positions map: ${destructured.join(" | ")}`);
});

/** Every .js file of the repo outside test/, scripts/replay/ fixtures and node_modules. */
function repoJsFiles() {
  const root = new URL("../", import.meta.url);
  const out = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name === "node_modules" || e.name === "test" || e.name.startsWith(".")) continue;
      const u = new URL(e.name + (e.isDirectory() ? "/" : ""), dir);
      if (e.isDirectory()) walk(u);
      else if (e.name.endsWith(".js") || e.name.endsWith(".mjs")) out.push(u);
    }
  };
  walk(root);
  return out;
}

const MUTATION = (v) => new RegExp(
  `(\\b${v}(\\?)?\\.[\\w$.?\\[\\]"']*\\s*(=(?!=)|\\+=|-=|\\*=|\\|\\|=|\\?\\?=|&&=|\\+\\+|--))` +
  `|(\\b${v}\\s*\\[[^\\]]+\\]\\s*=(?!=))` +
  `|(\\bdelete\\s+${v}\\b)` +
  `|(Object\\.assign\\(\\s*${v}\\b)` +
  `|(\\b${v}(\\?)?\\.[\\w$.?]*\\.(push|pop|shift|unshift|splice|sort|reverse|fill|set|delete|clear)\\()`);

/** Problems in one source text: a peekTrackedPosition() result that is assigned to or passed on to be mutated. */
function peekMisuses(text, file = "src") {
  const lines = text.split("\n");
  const bad = [];
  lines.forEach((line, i) => {
    if (!/peekTrackedPosition\(/.test(line) || /^\s*(\/\/|\*)/.test(line) || /function peekTrackedPosition\(/.test(line)) return;
    // Same statement: peekTrackedPosition(x).a = …, peekTrackedPosition(x)?.a.push(…), Object.assign(peekTrackedPosition(x), …)
    if (/peekTrackedPosition\([^)]*\)(\?)?\.[\w$.?\[\]"']*\s*(=(?!=)|\+=|-=|\+\+|--)/.test(line)
      || /peekTrackedPosition\([^)]*\)(\?)?\.[\w$.?]*\.(push|pop|shift|unshift|splice|sort|reverse|set|delete|clear)\(/.test(line)
      || /Object\.assign\(\s*peekTrackedPosition\(/.test(line)) {
      bad.push(`${file}:${i + 1}: ${line.trim()}`);
      return;
    }
    // Bound to a name: that name must not be mutated in the same or the next 25 lines.
    const m = line.match(/(?:const|let|var)\s+([\w$]+)\s*=\s*[^;]*peekTrackedPosition\(/) || line.match(/^\s*([\w$]+)\s*=\s*[^=;]*peekTrackedPosition\(/);
    if (m) {
      const rx = MUTATION(m[1]);
      const tail = line.slice(line.indexOf("peekTrackedPosition("));
      const after = tail.slice(tail.indexOf(")") + 1);
      const window = [after, ...lines.slice(i + 1, i + 26)];
      const hit = window.find((l) => rx.test(l));
      if (hit) bad.push(`${file}:${i + 1}: ${m[1]} from peekTrackedPosition() is mutated: ${hit.trim()}`);
    }
  });
  return bad;
}

test("structure: no caller mutates a peekTrackedPosition() result (and the checker catches the spellings)", () => {
  // The checker itself.
  assert.equal(peekMisuses("const t = peekTrackedPosition(a);\nif (t?.closed) x();").length, 0);
  assert.equal(peekMisuses("peekTrackedPosition(a).notes = [];").length, 1);
  assert.equal(peekMisuses("peekTrackedPosition(a)?.notes.push(1);").length, 1);
  assert.equal(peekMisuses("Object.assign(peekTrackedPosition(a), { x: 1 });").length, 1);
  assert.equal(peekMisuses("const t = peekTrackedPosition(a); t.closed = true;").length, 1);
  assert.equal(peekMisuses("const t = peekTrackedPosition(a);\nlog(t);\n  t.notes.push('x');").length, 1);
  assert.equal(peekMisuses("let row = peekTrackedPosition(a) || p;\nrow[k] = 1;").length, 1);
  assert.equal(peekMisuses("const t = peekTrackedPosition(a);\ndelete t.hold_mode;").length, 1);
  assert.equal(peekMisuses("const t = peekTrackedPosition(a);\nt.count++;").length, 1);
  assert.equal(peekMisuses("const t = peekTrackedPosition(a);\nif (t.x === 1) y();").length, 0);
  // The repository.
  const bad = [];
  const users = [];
  for (const u of repoJsFiles()) {
    const text = fs.readFileSync(u, "utf8");
    if (!text.includes("peekTrackedPosition")) continue;
    const rel = u.pathname.split("/").slice(-2).join("/");
    users.push(rel);
    bad.push(...peekMisuses(text, rel));
  }
  assert.deepEqual(bad, []);
  assert.ok(users.some((f) => f.endsWith("index.js")) && users.some((f) => f.endsWith("lessons.js")) && users.some((f) => f.endsWith("wallet.js")), users.join(", "));
  // Function references handed out: their consumers only read (lesson-owner.js reads strategy_source,
  // pool-memory.js openStateForArchive reads closed / closed_at).
  const idx = fs.readFileSync(new URL("../index.js", import.meta.url), "utf8");
  assert.match(idx, /setLessonOwnerResolver\(peekTrackedPosition\)/);
  assert.match(idx, /setOpenPositionResolver\(\(address\) => openStateForArchive\(peekTrackedPosition\(address\)\)\)/);
  const owner = fs.readFileSync(new URL("../lesson-owner.js", import.meta.url), "utf8");
  assert.ok(!MUTATION("resolveTracked\\([^)]*\\)").test(owner));
});

// ── M1: two processes on one database ─────────────────────────────────────────
async function freshInstance(tag) {
  return import(`../state.js?proc=${tag}-${Math.random().toString(36).slice(2)}`);
}

test("M1: a read-only CLI process (B) writes nothing at exit; the agent's (A) meta changes survive", async () => {
  const seed = await bigImage(8, 2);
  const fake = makeFakeDb(seed);
  const A = S;
  A.__setStatePersistenceForTests({ db: fake.db });
  const aCache = await A.initState();
  const B = await freshInstance("cli-readonly");
  const b = countingDb(fake);
  B.__setStatePersistenceForTests({ db: b.db });
  await B.initState();
  const bCallsAfterInit = b.calls;
  // B reads like `node cli.js positions / balance` would.
  B.getTrackedPositions(false); B.getBaselineState(); B.getTrackedPosition("O0"); B.peekTrackedPosition("C0001"); B.getDeferredExitSwaps();
  // Meanwhile the agent changes several state_meta keys.
  advance(2_000);
  A.saveBaselineState({ total_deposited: 7, last_signature: "agentSig", deposits: [] });
  A.recordDeferredExitSwap("MINT_AGENT", { usd: 3, label: "agent" });
  A.saveScreeningStarvation({ consecutive_empty_cycles: 4, last_relax_at: null });
  A.setLastBriefingDate();
  A.addGasToPosition("O1", 0.00002);
  A.recordClaim("O0", { sol: 0.01, usd: 2 });
  await settle(fake, [A, B]);
  const agentImage = imageSnapshot(fake);
  advance(5_000);
  await B.flushState(); // the CLI's exit
  await settle(fake, [A, B]);
  assert.equal(b.calls, bCallsAfterInit, "B issued no statement at all after initState");
  assert.equal(B.statePersistStats().transactions, 0);
  assert.deepEqual(fake.img.meta, agentImage.meta, "the agent's state_meta values stand");
  assert.deepEqual(fake.img.positions, agentImage.positions);
  assertImageIsCache(fake, aCache, { lastUpdatedExact: false });
});

test("M1: a CLI process that mutates writes only the key it changed; the agent heals it within the verification interval", async () => {
  const seed = await bigImage(4, 1);
  const fake = makeFakeDb(seed);
  const A = S;
  A.__setStatePersistenceForTests({ db: fake.db });
  const aCache = await A.initState();
  let tick = null;
  assert.equal(A.startStatePersistVerifier({ setIntervalFn: (fn) => { tick = fn; return { id: 1 }; }, clearIntervalFn: () => { tick = null; } }), true);
  const B = await freshInstance("cli-baseline");
  B.__setStatePersistenceForTests({ db: countingDb(fake).db });
  await B.initState();
  advance(1_000);
  A.recordDeferredExitSwap("MINT_A", { usd: 1, label: "a" });
  A.saveScreeningStarvation({ consecutive_empty_cycles: 2, last_relax_at: null });
  await settle(fake, [A, B]);
  advance(1_000);
  const before = fake.txLog.length;
  B.saveBaselineState({ total_deposited: 99, last_signature: "cliSig", deposits: [] }); // `node cli.js baseline`
  await B.flushState();
  await settle(fake, [A, B]);
  assert.deepEqual(fake.txLog.slice(before).flatMap((t) => t.meta).sort(), ["baseline", "lastUpdated"], "B wrote only its own key (+ lastUpdated)");
  assert.equal(fake.img.meta.get("_deferredExitSwaps"), json(aCache._deferredExitSwaps), "B did not clobber the agent's other keys");
  assert.equal(fake.img.meta.get("_screeningStarvation"), json(aCache._screeningStarvation));
  assert.equal(JSON.parse(fake.img.meta.get("baseline")).last_signature, "cliSig");
  // Documented clobber race (CLAUDE.md): the agent's next verification pass re-asserts its own value.
  advance(S.STATE_FULL_VERIFY_INTERVAL_MS);
  tick();
  await settle(fake, [A, B]);
  assertImageIsCache(fake, aCache);
  A.stopStatePersistVerifier();
  assert.equal(tick, null);
});

test("M1(b) + S1: the agent's timer heals a foreign state_meta write and persists an unmarked change with no save in between", async () => {
  const seed = await bigImage(12, 1);
  const fake = makeFakeDb(seed);
  S.__setStatePersistenceForTests({ db: fake.db });
  const cache = await S.initState();
  let tick = null; let every = null;
  S.startStatePersistVerifier({ setIntervalFn: (fn, ms) => { tick = fn; every = ms; return {}; }, clearIntervalFn: () => { tick = null; } });
  assert.equal(every, S.STATE_FULL_VERIFY_INTERVAL_MS);
  assert.equal(S.statePersistStats().verifier_running, true);
  const lines = [];
  const origErr = console.error; console.error = (...a) => { lines.push(a.join(" ")); };
  try {
    advance(1_000);
    S.saveScreeningStarvation({ consecutive_empty_cycles: 3, last_relax_at: null });
    await settle(fake);
    // Foreign writes (a stale CLI, a script) and an unmarked closed-row change, then NO save.
    fake.img.meta.set("baseline", json({ foreign: true }));
    fake.img.meta.set("_deferredExitSwaps", json({ STALE: { usd: 9 } }));
    fake.img.meta.set("recentEvents", json([]));
    S.getTrackedPositions(false).find((p) => p.position === "C0004").notes.push("unmarked, no save");
    advance(S.STATE_FULL_VERIFY_INTERVAL_MS - 1);
    // Nothing saved: still foreign.
    assert.equal(fake.img.meta.get("baseline"), json({ foreign: true }));
    tick(); // the timer fires (60 s)
    await settle(fake);
    assertImageIsCache(fake, cache, { lastUpdatedExact: true });
    assert.ok(fake.img.positions.get("C0004").includes("unmarked, no save"));
    assert.ok(lines.some((l) => /\[STATE_PERSIST\] verification pass found 1 closed position row/.test(l) && /C0004/.test(l)), "logged");
    assert.equal(fake.txLog.at(-1).meta.length, 7, "all seven keys re-asserted");
    // A pass with nothing to fix still re-asserts the seven keys (7 upserts a minute), no row.
    advance(S.STATE_FULL_VERIFY_INTERVAL_MS);
    tick();
    await settle(fake);
    assert.deepEqual(fake.txLog.at(-1).upserts, []);
    assert.equal(fake.txLog.at(-1).meta.length, 7);
    // The timer never throws, even with a broken backend.
    fake.failNext = 1;
    advance(S.STATE_FULL_VERIFY_INTERVAL_MS);
    assert.doesNotThrow(() => tick());
    await settle(fake);
  } finally { console.error = origErr; S.stopStatePersistVerifier(); }
  assert.equal(S.statePersistStats().verifier_running, false);
});

test("M1: agentShutdown is honoured only in the agent process (the one that started the verifier)", async () => {
  const seed = await bigImage(4, 1);
  const fake = makeFakeDb(seed);
  const A = S;
  A.__setStatePersistenceForTests({ db: fake.db });
  const aCache = await A.initState();
  // B: a CLI process that imports index.js (cli.js manage) and is interrupted: never starts the verifier.
  const B = await freshInstance("cli-interrupted");
  const b = countingDb(fake);
  B.__setStatePersistenceForTests({ db: b.db });
  await B.initState();
  const bCallsAfterInit = b.calls;
  let tick = null;
  assert.equal(A.startStatePersistVerifier({ setIntervalFn: (fn) => { tick = fn; return {}; }, clearIntervalFn: () => { tick = null; } }), true);
  advance(2_000);
  A.saveBaselineState({ total_deposited: 7, last_signature: "agentSig", deposits: [] });
  A.recordDeferredExitSwap("MINT_AGENT", { usd: 3, label: "agent" });
  A.saveScreeningStarvation({ consecutive_empty_cycles: 4, last_relax_at: null });
  A.setLastBriefingDate();
  await settle(fake, [A, B]);
  const agentImage = imageSnapshot(fake);
  const txBefore = fake.txLog.length;
  advance(5_000);
  await B.flushState({ agentShutdown: true }); // Ctrl-C in the CLI process
  await settle(fake, [A, B]);
  assert.equal(b.calls, bCallsAfterInit, "(a) the non-agent process issued no statement");
  assert.equal(fake.txLog.length, txBefore, "(a) and wrote no transaction");
  assert.deepEqual(fake.img.meta, agentImage.meta, "(a) the agent's state_meta values stand");

  // (b) the agent: shutdown() stops the timer, then flushes; the fact "I am the agent" survives the stop.
  A.stopStatePersistVerifier();
  assert.equal(tick, null);
  fake.img.meta.set("baseline", json({ foreign: true })); // a foreign write inside the window
  advance(5_000);
  await A.flushState({ agentShutdown: true });
  await settle(fake, [A, B]);
  assert.equal(fake.txLog.at(-1).meta.length, 7, "(b) all seven keys re-asserted by the agent's shutdown flush");
  assertImageIsCache(fake, aCache, { lastUpdatedExact: true });
});

test("the verifier does not start under the json backend, and no persistence marks are recorded there", async () => {
  S.__setStatePersistenceForTests({ db: { usePg: () => false } });
  assert.equal(S.startStatePersistVerifier({ setIntervalFn: () => { throw new Error("must not start"); } }), false);
  await S.initState(); // json file under MERIDIAN_DATA_DIR (the runner) or the repo default
  S.getTrackedPosition("anything");
  S.getTrackedPositions(false).slice(0, 5).forEach((p) => S.getTrackedPosition(p.position));
  // Writing a json row needs the runner's temp data dir (never the checkout's state.json).
  if (process.env.MERIDIAN_DATA_DIR) {
    track("J1"); S.setPositionInstruction("J1", "json note"); S.getTrackedPosition("J1");
  }
  assert.equal(S.statePersistStats().watched, 0);
  S.__setStatePersistenceForTests({ db: makeFakeDb().db });
  await S.initState();
  track("W1");
  assert.equal(S.statePersistStats().watched, 1, "pg records the mark");
});

test("S2: a close that lands during reconciliation's liveness check is left exactly as the close wrote it", async () => {
  const fake = makeFakeDb();
  S.__setStatePersistenceForTests({ db: fake.db });
  const cache = await S.initState();
  track("RX"); // closed by the bot while reconciliation awaits its account check
  track("RY"); // genuinely gone: reconciliation closes it
  advance(10 * 60_000);
  await settle(fake);
  let closedSnapshot = null;
  const telegrams = [];
  await S.reconcileStateWithChain({
    deps: {
      getMyPositions: async () => ({ positions: [] }),
      isPositionAccountLive: async (id) => {
        if (id === "RX") {
          advance(3_000);
          S.recordClose("RX", "trailing TP"); // the normal close path, mid-await
          closedSnapshot = json(S.getTrackedPosition("RX"));
        }
        advance(7 * 60_000); // a slow check
        return false;
      },
      sendTelegramMessage: async (text) => { telegrams.push(text); },
    },
  });
  await settle(fake);
  assert.ok(closedSnapshot);
  assert.equal(json(cache.positions.RX), closedSnapshot, "RX unchanged after the close");
  assert.equal(fake.img.positions.get("RX"), closedSnapshot, "and persisted as the close wrote it");
  assert.equal(cache.positions.RX.external_close_pending, undefined);
  assert.ok(!cache.positions.RX.notes.some((n) => /reconciliation/.test(n)));
  assert.equal(cache.positions.RY.closed, true);
  assert.equal(cache.positions.RY.external_close_pending, true);
  assert.equal(telegrams.length, 1);
  assert.ok(telegrams[0].includes("RY"));
  assertImageIsCache(fake, cache, { lastUpdatedExact: false });
});
