// Efficiency review L2 (2026-12-01): the opportunity poller's slot pre-check uses the position
// cache when it is fresh, and a candidate list fetched by the poll is reused once by the
// screening cycle it triggers (candidate-share.js) with the time-sensitive gates re-checked.
process.env.OPENAI_API_KEY = "mock-key";
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const { positionCacheDecision } = await import("../position-cache-gate.js");
const { readSlotState, opportunityPositionMaxAgeMs, OPPORTUNITY_POSITION_CACHE_MAX_MS } = await import("../opportunity-poll.js");
const { createCandidateShare, CANDIDATE_SHARE_TTL_MS, occupancyOf } = await import("../candidate-share.js");

// ── (A) slot pre-check ────────────────────────────────────────────────────────────────────
// A fake getMyPositions that applies the REAL cache gate, counts its on-chain reads.
function fakeReader({ positions, cacheAt = null, now }) {
  const st = { reads: 0, cacheAt, positions };
  const fn = async ({ force = false, maxAgeMs = null } = {}) => {
    const d = positionCacheDecision({ force, maxAgeMs, hasCache: st.cacheAt != null, cacheAt: st.cacheAt ?? 0, now: now(), ttlMs: 300_000 });
    if (d === "cache") return { positions: st.positions };
    st.reads++; st.cacheAt = now();
    return { positions: st.positions };
  };
  return { fn, st };
}
const count = (list) => list.length;

test("A: fresh cache -> no forced read; stale or missing -> today's forced read; same decision", async () => {
  let t = 1_000_000;
  const maxAgeMs = opportunityPositionMaxAgeMs(45_000);
  assert.equal(maxAgeMs, OPPORTUNITY_POSITION_CACHE_MAX_MS);
  for (const [open, expectSlot] of [[[], true], [[{}, {}, {}], false]]) {
    const fresh = fakeReader({ positions: open, cacheAt: t - 4_000, now: () => t });
    const stale = fakeReader({ positions: open, cacheAt: t - 60_000, now: () => t });
    const none = fakeReader({ positions: open, cacheAt: null, now: () => t });
    const a = await readSlotState({ getPositions: fresh.fn, countTowardCap: count, maxPositions: 3, maxAgeMs });
    const b = await readSlotState({ getPositions: stale.fn, countTowardCap: count, maxPositions: 3, maxAgeMs });
    const c = await readSlotState({ getPositions: none.fn, countTowardCap: count, maxPositions: 3, maxAgeMs });
    assert.equal(fresh.st.reads, 0);
    assert.equal(stale.st.reads, 1);
    assert.equal(none.st.reads, 1);
    assert.deepEqual([a.hasSlot, b.hasSlot, c.hasSlot], [expectSlot, expectSlot, expectSlot]);
  }
});

test("A: a mutation (cache stamp zeroed) and a failed read", async () => {
  const t = 5_000_000;
  const r = fakeReader({ positions: [], cacheAt: 0, now: () => t });
  await readSlotState({ getPositions: r.fn, countTowardCap: count, maxPositions: 3, maxAgeMs: 20_000 });
  assert.equal(r.st.reads, 1, "stamp 0 (zeroed by a deploy/close/claim) is never fresh");
  const failed = await readSlotState({ getPositions: async () => { throw new Error("rpc"); }, countTowardCap: count, maxPositions: 3, maxAgeMs: 20_000 });
  assert.deepEqual(failed, { positions: null, hasSlot: false });
});

test("A: the gate keeps the old rules when no maxAgeMs is passed", () => {
  const base = { hasCache: true, now: 10_000_000, ttlMs: 300_000 };
  assert.equal(positionCacheDecision({ ...base, force: true, cacheAt: base.now - 1_000 }), "read");
  assert.equal(positionCacheDecision({ ...base, force: false, cacheAt: base.now - 1_000 }), "cache");
  assert.equal(positionCacheDecision({ ...base, force: false, cacheAt: base.now - 400_000 }), "read");
  assert.equal(positionCacheDecision({ ...base, force: true, maxAgeMs: 20_000, cacheAt: base.now - 25_000 }), "read");
  assert.equal(positionCacheDecision({ ...base, force: true, maxAgeMs: 20_000, cacheAt: base.now + 5_000 }), "read", "future stamp");
  assert.equal(positionCacheDecision({ ...base, force: true, maxAgeMs: 20_000, cacheAt: base.now - 1_000, hasCache: false }), "read");
  assert.equal(opportunityPositionMaxAgeMs(5_000), 10_000);
});

// ── (B) shared candidate fetch ────────────────────────────────────────────────────────────
// The fake fetch reports the occupancy it used (as getTopCandidatesRank does via onOccupancy).
function harness(over = {}) {
  const w = { t: 1_000_000, fetches: 0, sideEffects: 0, cfg: "c1", open: [], recheck: { ok: true }, fetchMs: 0, universe: [{ pool: "P1", name: "AAA-SOL", base: { mint: "M1" } }, { pool: "P2", name: "BBB-SOL", base: { mint: "M2" } }], logs: [], ...over };
  const fetch = async ({ onOccupancy }) => {
    w.fetches++; w.sideEffects++; /* rejected-candidate capture, funnel log … */
    onOccupancy?.(structuredClone(w.open));
    w.t += w.fetchMs;
    return { candidates: structuredClone(w.universe), stage_counts: { admitted: w.universe.length }, all_filtered: [] };
  };
  // as index.js: limit + config are captured at the producer's fetch START, read live by the consumer
  const snapshotOf = ({ limit }) => ({ limit, cfg: w.cfg });
  const keyOf = ({ limit, occupancy, snap }) => { const s = snap ?? { limit, cfg: w.cfg }; return JSON.stringify([s.limit, s.cfg, occupancy.pools, occupancy.mints]); };
  const share = createCandidateShare({ fetch, keyOf, snapshotOf, recheck: async () => w.recheck, now: () => w.t, log: (m) => w.logs.push(m) });
  return { w, share };
}

test("B: poll then cycle within the ttl -> ONE fetch, same list, side effects once", async () => {
  const { w, share } = harness();
  const polled = await share.fetchAndStore({ limit: 10 });
  w.t += 12_000;
  const used = await share.fetchOrReuse({ limit: 10, positions: [] });
  assert.equal(w.fetches, 1);
  assert.equal(w.sideEffects, 1);
  assert.deepEqual(used, polled, "equals what a fresh fetch returns for the same universe");
  used.candidates[0].annotated = true;               // the cycle annotates its copy
  assert.equal(polled.candidates[0].annotated, undefined);
  assert.ok(w.logs.some((l) => l.includes("reused")));
});

test("B: config reloaded while the poll's fetch is in flight -> the list is not reused; unchanged config -> reused", async () => {
  // the fetch admits under cfg c1; the thresholds change to c2 before it returns
  const a = harness();
  const origFetch = a.share;
  const reload = harness(); // only its world (cfg, clock, logs) is used
  const inflight = createCandidateShare({
    fetch: async ({ onOccupancy }) => { reload.w.fetches++; onOccupancy([]); reload.w.cfg = "c2"; return { candidates: structuredClone(reload.w.universe) }; },
    keyOf: ({ limit, occupancy, snap }) => { const s = snap ?? { limit, cfg: reload.w.cfg }; return JSON.stringify([s.limit, s.cfg, occupancy.pools, occupancy.mints]); },
    snapshotOf: ({ limit }) => ({ limit, cfg: reload.w.cfg }),
    recheck: async () => ({ ok: true }), now: () => reload.w.t, log: (m) => reload.w.logs.push(m),
  });
  await inflight.fetchAndStore({ limit: 10 });
  await inflight.fetchOrReuse({ limit: 10, positions: [] });   // consumer keys on the NEW config
  assert.equal(reload.w.fetches, 2, "old-config list must not be served under the new config");
  assert.ok(reload.w.logs.some((l) => l.includes("thresholds")));
  // control: no change during the fetch -> reuse still works
  await origFetch.fetchAndStore({ limit: 10 });
  await origFetch.fetchOrReuse({ limit: 10, positions: [] });
  assert.equal(a.w.fetches, 1);
});

test("B: one-shot - a second cycle fetches again", async () => {
  const { w, share } = harness();
  await share.fetchAndStore({ limit: 10 });
  await share.fetchOrReuse({ limit: 10, positions: [] });
  await share.fetchOrReuse({ limit: 10, positions: [] });
  assert.equal(w.fetches, 2);
});

test("B: the ttl counts from the fetch START (a slow fetch shortens the reuse window)", async () => {
  const { w, share } = harness({ fetchMs: 20_000 });
  await share.fetchAndStore({ limit: 10 });          // fetch took 20 s
  w.t += 9_000;                                       // 29 s after the fetch started: reusable
  await share.fetchOrReuse({ limit: 10, positions: [] });
  assert.equal(w.fetches, 1);
  w.fetchMs = 20_000;
  await share.fetchAndStore({ limit: 10 });
  w.t += 10_000;                                      // 30 s after the start (10 s after storing)
  await share.fetchOrReuse({ limit: 10, positions: [] });
  assert.equal(w.fetches, 3, "not reused although stored only 10 s ago");
  assert.equal(CANDIDATE_SHARE_TTL_MS, 30_000);
});

test("B: a changed key (thresholds reload, open set, other limit) fetches again", async () => {
  for (const change of ["thresholds", "positions", "limit"]) {
    const { w, share } = harness();
    await share.fetchAndStore({ limit: 10 });
    w.t += 5_000;
    if (change === "thresholds") w.cfg = "c2";
    const positions = change === "positions" ? [{ pool: "P9", base_mint: "M9" }] : [];
    await share.fetchOrReuse({ limit: change === "limit" ? 5 : 10, positions });
    assert.equal(w.fetches, 2, change);
  }
});

test("S1(1): a position that opens WHILE the poll fetches makes the consumer's key differ", async () => {
  // The fetch excluded occupied pools using the view it read at its start (nothing open).
  // During the fetch the operator opens P1 (adopted within seconds); the old code re-read the
  // positions AFTER the fetch for the producer key, so both keys included P1 and the list that
  // still contains P1 was served. Now the producer key is the fetch's own view.
  const { w, share } = harness({ fetchMs: 8_000 });
  await share.fetchAndStore({ limit: 10 });
  w.open = [{ pool: "P1", base_mint: "M1" }];         // opened during the fetch
  w.t += 2_000;
  const used = await share.fetchOrReuse({ limit: 10, positions: w.open });
  assert.equal(w.fetches, 2, "fresh fetch, not the stale list");
  assert.ok(w.logs.some((l) => /not reused \(limit, thresholds or open positions changed\)/.test(l)));
  assert.ok(used.candidates);
});

test("S1(1): a fetch that does not report its occupancy is not stored (logged); nor is one whose key throws", async () => {
  const logs = [];
  let n = 0;
  const silent = createCandidateShare({ fetch: async () => { n++; return { candidates: [] }; }, keyOf: () => "k", recheck: async () => ({ ok: true }), log: (m) => logs.push(m) });
  await silent.fetchAndStore({ limit: 10 });
  assert.equal(silent.peek(), null);
  assert.ok(logs.some((l) => l.includes("did not report the open positions")));
  const boom = createCandidateShare({ fetch: async ({ onOccupancy }) => { onOccupancy([]); return { candidates: [] }; }, keyOf: () => { throw new Error("clone"); }, recheck: async () => ({ ok: true }), log: (m) => logs.push(m) });
  await boom.fetchAndStore({ limit: 10 });
  assert.equal(boom.peek(), null);
  assert.ok(logs.some((l) => l.includes("not stored: clone")));
});

test("B: no position read for the cycle -> nothing reused", async () => {
  const { w, share } = harness();
  await share.fetchAndStore({ limit: 10 });
  await share.fetchOrReuse({ limit: 10, positions: null });
  assert.equal(w.fetches, 2);
  assert.ok(w.logs.some((l) => l.includes("no position read for this cycle")));
});

test("B: a failed or erroring producer fetch stores nothing; invalidate() drops the entry", async () => {
  const { w, share } = harness();
  const bad = createCandidateShare({ fetch: async () => ({ _error: "x" }), keyOf: () => "k", recheck: async () => ({ ok: true }), now: () => w.t });
  await bad.fetchAndStore({ limit: 10 });
  assert.equal(bad.peek(), null);
  await share.fetchAndStore({ limit: 10 });
  share.invalidate("test");
  await share.fetchOrReuse({ limit: 10, positions: [] });
  assert.equal(w.fetches, 2);
});

test("B: a recheck failure or throw fetches fresh instead of patching the list", async () => {
  const { w, share } = harness();
  await share.fetchAndStore({ limit: 10 });
  w.recheck = { ok: false, reason: "AAA-SOL: pool cooldown" };
  await share.fetchOrReuse({ limit: 10, positions: [] });
  assert.equal(w.fetches, 2);
  assert.ok(w.logs.some((l) => l.includes("pool cooldown")));
  const boom = createCandidateShare({ fetch: async ({ onOccupancy }) => { w.fetches++; onOccupancy([]); return { candidates: [] }; }, keyOf: () => "k", recheck: async () => { throw new Error("db"); }, now: () => w.t });
  await boom.fetchAndStore({ limit: 10 });
  await boom.fetchOrReuse({ limit: 10, positions: [] });
  assert.equal(w.fetches, 4);
});

test("B: the recheck receives the consumer's occupancy", async () => {
  let seen = null;
  const share = createCandidateShare({
    fetch: async ({ onOccupancy }) => { onOccupancy([{ pool: "P1", base_mint: "M1" }]); return { candidates: [] }; },
    keyOf: () => "same", recheck: async (_c, ctx) => { seen = ctx; return { ok: true }; },
  });
  await share.fetchAndStore({ limit: 10 });
  await share.fetchOrReuse({ limit: 10, positions: [{ pool: "P1", base_mint: "M1" }, { pool: "P1", base_mint: "M1" }] });
  assert.deepEqual(seen, { occupancy: { pools: ["P1"], mints: ["M1"] } });
});

// ── re-applied time-sensitive checks (real recheck over real stores) ──────────────────────
const screening = await import("../tools/screening.js");
const { setPoolMemoryForTesting } = await import("../pool-memory.js");
const { addToBlacklist } = await import("../token-blacklist.js");
const { config } = await import("../config.js");
const cand = (pool, mint) => ({ pool, name: `${pool}-SOL`, base: { mint }, quote: { mint: config.tokens.SOL } });

test("recheck: clean list passes; each time-sensitive gate that starts after the poll rejects", async () => {
  const list = [cand("PoolA", "MintA"), cand("PoolB", "MintB")];
  assert.deepEqual(await screening.recheckSharedCandidates(list), { ok: true });

  setPoolMemoryForTesting((db) => { db.PoolA = { cooldown_until: new Date(Date.now() + 3_600_000).toISOString() }; });
  assert.match((await screening.recheckSharedCandidates(list)).reason, /PoolA.*pool cooldown/);
  setPoolMemoryForTesting((db) => { delete db.PoolA; });

  setPoolMemoryForTesting((db) => { db.PoolX = { base_mint: "MintB", base_mint_cooldown_until: new Date(Date.now() + 3_600_000).toISOString() }; });
  assert.match((await screening.recheckSharedCandidates(list)).reason, /token cooldown/);
  setPoolMemoryForTesting((db) => { delete db.PoolX; });

  addToBlacklist({ mint: "MintB", symbol: "BBB", reason: "test" });
  assert.match((await screening.recheckSharedCandidates(list)).reason, /blacklisted/);

  assert.match((await screening.recheckSharedCandidates([{ ...cand("PoolC", "MintC"), quote: { mint: "NotSol" } }])).reason, /quote token/);
});

test("S1(2) recheck: an open pool or a held base token in the consumer's forced read discards the list", async () => {
  const list = [cand("PoolE", "MintE"), cand("PoolF", "MintF")];
  assert.deepEqual(await screening.recheckSharedCandidates(list, { occupancy: { pools: ["PoolZ"], mints: ["MintZ"] } }), { ok: true });
  assert.match((await screening.recheckSharedCandidates(list, { occupancy: { pools: ["PoolF"], mints: [] } })).reason, /PoolF.*open position in this pool/);
  // another pool of the same token (operator opened MintE elsewhere)
  assert.match((await screening.recheckSharedCandidates(list, { occupancy: occupancyOf([{ pool: "PoolOther", base_mint: "MintE" }]) })).reason, /PoolE.*base token already held/);
});

test("NIT recheck: the re-entry gate is re-checked in enforce mode only", async () => {
  const list = [cand("PoolR", "MintR")];
  const closedAt = new Date(Date.now() - 90 * 60_000).toISOString(); // a +3 % win 90 min ago
  setPoolMemoryForTesting((db) => { db.PoolR = { deploys: [{ closed_at: closedAt, pnl_pct: 3, close_reason: "Trailing TP" }] }; });
  const saved = config.screening.reentryGateMode;
  try {
    config.screening.reentryGateMode = "shadow";
    assert.deepEqual(await screening.recheckSharedCandidates(list), { ok: true });
    config.screening.reentryGateMode = "enforce";
    assert.match((await screening.recheckSharedCandidates(list)).reason, /PoolR.*re-entry gate/);
  } finally {
    config.screening.reentryGateMode = saved;
    setPoolMemoryForTesting((db) => { delete db.PoolR; });
  }
});

test("end to end: a cooldown that starts between poll and cycle removes the reused list (fresh fetch)", async () => {
  let fetches = 0;
  const share = createCandidateShare({
    fetch: async ({ onOccupancy }) => { fetches++; onOccupancy([]); return { candidates: [cand("PoolD", "MintD")] }; },
    keyOf: () => "k", recheck: (c, ctx) => screening.recheckSharedCandidates(c, ctx),
  });
  await share.fetchAndStore({ limit: 10 });
  setPoolMemoryForTesting((db) => { db.PoolD = { cooldown_until: new Date(Date.now() + 3_600_000).toISOString() }; });
  await share.fetchOrReuse({ limit: 10, positions: [] });
  assert.equal(fetches, 2);
  setPoolMemoryForTesting((db) => { delete db.PoolD; });
});

test("effectiveAdmitLimit follows min(rankAdmitCount, limit)", () => {
  const admit = Math.max(1, Number(config.screening.rankAdmitCount ?? 8));
  assert.equal(screening.effectiveAdmitLimit(10), Math.min(admit, 10));
  assert.equal(screening.effectiveAdmitLimit(1), 1);
});

// ── wiring ────────────────────────────────────────────────────────────────────────────────
test("wiring: poller pre-check, producer and consumer; deploy-path checks unchanged", () => {
  const read = (rel) => fs.readFileSync(new URL(rel, import.meta.url), "utf8");
  const idx = read("../index.js");
  assert.match(idx, /readSlotState\(\{[\s\S]*?getPositions: getMyPositions[\s\S]*?maxAgeMs: opportunityPositionMaxAgeMs\(oppMs\)/);
  assert.match(idx, /snapshotOf: \(\{ limit \}\) => \(\{ limit: effectiveAdmitLimit\(limit\), cfg: JSON\.stringify\(config\.screening\) \}\)/);
  assert.match(idx, /JSON\.stringify\(\[s\.limit, s\.cfg, occupancy\.pools, occupancy\.mints\]\)/);
  assert.match(idx, /fetch: \(\{ limit, onOccupancy \}\) => getTopCandidates\(\{ limit, onOccupancy \}\)/);
  assert.match(idx, /recheck: \(candidates, \{ occupancy \}\) => recheckSharedCandidates\(candidates, \{ occupancy \}\)/);
  assert.match(idx, /candidateShare\.fetchAndStore\(\{ limit: config\.opportunity\.limit \}\)/);
  assert.match(idx, /candidateShare\.fetchOrReuse\(\{ limit: 10, positions: prePositions\?\.error \? null : prePositions\?\.positions \}\)/);
  // the key reads no positions of its own (S3): no getMyPositions inside the share's wiring
  const shareBlock = idx.slice(idx.indexOf("const candidateShare = createCandidateShare("), idx.indexOf("export async function runScreeningCycle"));
  assert.doesNotMatch(shareBlock, /getMyPositions/);
  // getTopCandidatesRank reports the exact view it excluded occupied pools with
  const scr = read("../tools/screening.js");
  assert.match(scr, /const \{ positions \} = await getMyPositions\(\);[\s\S]{0,800}onOccupancy\(positions\)/);
  assert.doesNotMatch(idx, /await getTopCandidates\(\{ limit: config\.opportunity\.limit \}\)/);
  // the cycle's own position read and the executor deploy check stay forced
  assert.match(idx, /\[prePositions, preBalance\] = await Promise\.all\(\[getMyPositions\(\{ force: true \}\)/);
  assert.match(read("../tools/executor.js"), /const positions = await getMyPositions\(\{ force: true \}\);/);
  // the model's tool always fetches
  assert.match(read("../tools/executor.js"), /get_top_candidates: getTopCandidates,/);
  assert.match(read("../tools/dlmm.js"), /positionCacheDecision\(\{/);
});

// ── S2: a read in flight across a mutation is not "fresh" for a maxAgeMs caller ─────────────
const dlmm = await import("../tools/dlmm.js");

test("S2: a read that started before a deploy/close is not served to maxAgeMs; default callers unchanged", () => {
  const result = () => ({ wallet: "W", total_positions: 0, positions: [], snapshot_at: new Date().toISOString() });
  // A read that started and finished with no mutation in between: current.
  let seq = dlmm._positionCacheStateForTesting().mutationSeq;
  dlmm._persistPositionResultForTesting(result(), seq);
  assert.equal(dlmm._positionCacheDecisionForTesting({ force: true, maxAgeMs: 20_000 }), "cache");
  // A read starts (seq captured), a mutation lands (stamp zeroed, counter bumped), the read is
  // delivered afterwards and persisted under a fresh stamp — exactly as before L2.
  seq = dlmm._positionCacheStateForTesting().mutationSeq;
  dlmm._markPositionsMutatedForTesting();
  assert.equal(dlmm._positionCacheStateForTesting().cacheAt, 0);
  dlmm._persistPositionResultForTesting(result(), seq);
  const st = dlmm._positionCacheStateForTesting();
  assert.ok(st.cacheAt > 0, "still persisted with a fresh stamp (default behaviour unchanged)");
  assert.notEqual(st.cacheSeq, st.mutationSeq);
  assert.equal(dlmm._positionCacheDecisionForTesting({ force: true, maxAgeMs: 20_000 }), "read", "the slot pre-check reads instead");
  assert.equal(dlmm._positionCacheDecisionForTesting({ force: false }), "cache", "non-forced default caller: as before");
  assert.equal(dlmm._positionCacheDecisionForTesting({ force: true }), "read", "forced default caller: as before");
  // The next read that starts after the mutation is current again.
  dlmm._persistPositionResultForTesting(result(), dlmm._positionCacheStateForTesting().mutationSeq);
  assert.equal(dlmm._positionCacheDecisionForTesting({ force: true, maxAgeMs: 20_000 }), "cache");
  // A persist without a known start is never current.
  dlmm._persistPositionResultForTesting(result(), undefined);
  assert.equal(dlmm._positionCacheDecisionForTesting({ force: true, maxAgeMs: 20_000 }), "read");
});

test("S2: gate - cacheCurrent only affects the maxAgeMs path", () => {
  const base = { hasCache: true, now: 10_000_000, ttlMs: 300_000, cacheAt: 10_000_000 - 1_000 };
  assert.equal(positionCacheDecision({ ...base, force: true, maxAgeMs: 20_000, cacheCurrent: false }), "read");
  assert.equal(positionCacheDecision({ ...base, force: false, maxAgeMs: 20_000, cacheCurrent: false }), "cache", "non-forced falls back to the ttl rule");
  assert.equal(positionCacheDecision({ ...base, force: false, cacheCurrent: false }), "cache");
  assert.equal(positionCacheDecision({ ...base, force: true, cacheCurrent: false }), "read");
});

test("S2 wiring: every cache zeroing goes through markPositionsMutated; reads carry their start", () => {
  const src = fs.readFileSync(new URL("../tools/dlmm.js", import.meta.url), "utf8");
  const zeroings = src.match(/_positionsCacheAt = 0;/g) || [];
  assert.equal(zeroings.length, 2, "only the declaration and markPositionsMutated itself");
  assert.match(src, /function markPositionsMutated\(\) \{\n  _positionsCacheAt = 0;\n  _positionsMutationSeq\+\+;/);
  assert.ok((src.match(/markPositionsMutated\(\);/g) || []).length >= 8);
  assert.match(src, /const startSeq = _positionsMutationSeq;\n    const startedAt = [^\n]+\n    const result = stampReadStart\(await loadPositionsInner\(requestedDiscovery\), startedAt\);/);
  assert.match(src, /persistLocalPositionResult\(visible, _readStartSeq\.get\(result\)\)/);
  assert.match(src, /cacheCurrent: _positionsCacheSeq === _positionsMutationSeq/);
});

// ── S1(3): executor duplicate-token rule uses the pool's own base mint ─────────────────────
const { duplicateBaseTokenDecision } = await import("../tools/executor.js");

test("S1(3): duplicate base token - case table", () => {
  const open = [{ pool: "PoolHeld", base_mint: "MintHeld" }];
  const msg = /^Already holding base token MintHeld in another pool\. One position per token only\.$/;
  // base_mint given and right
  assert.match(duplicateBaseTokenDecision({ positions: open, poolBaseMint: "MintHeld", argBaseMint: "MintHeld" }).reason, msg);
  assert.equal(duplicateBaseTokenDecision({ positions: open, poolBaseMint: "MintNew", argBaseMint: "MintNew" }).refuse, false);
  // base_mint omitted: the pool's own mint decides (refused before only if the arg was passed)
  assert.match(duplicateBaseTokenDecision({ positions: open, poolBaseMint: "MintHeld", argBaseMint: undefined }).reason, msg);
  assert.equal(duplicateBaseTokenDecision({ positions: open, poolBaseMint: "MintNew" }).refuse, false, "different token -> allowed as today");
  // base_mint given and wrong: both checked — a wrong argument cannot hide the pool's token,
  // and a refusal that the argument caused before is kept
  const wrongHidesReal = duplicateBaseTokenDecision({ positions: open, poolBaseMint: "MintHeld", argBaseMint: "MintOther" });
  assert.match(wrongHidesReal.reason, msg);
  assert.deepEqual(wrongHidesReal.mismatch, { arg: "MintOther", pool: "MintHeld" });
  assert.equal(duplicateBaseTokenDecision({ positions: open, poolBaseMint: "MintNew", argBaseMint: "MintHeld" }).refuse, true, "refused before, still refused");
  // unresolvable pool mint: today's behaviour (argument only; neither -> no check, flagged)
  assert.match(duplicateBaseTokenDecision({ positions: open, poolBaseMint: null, argBaseMint: "MintHeld" }).reason, msg);
  assert.equal(duplicateBaseTokenDecision({ positions: open, poolBaseMint: null, argBaseMint: "MintNew" }).refuse, false);
  const none = duplicateBaseTokenDecision({ positions: open, poolBaseMint: null, argBaseMint: null });
  assert.equal(none.refuse, false);
  assert.equal(none.unresolved, true);
  // positions without a base_mint never match
  assert.equal(duplicateBaseTokenDecision({ positions: [{ pool: "X" }], poolBaseMint: "MintNew" }).refuse, false);
});

test("S1(3): property - never allows a deploy the old rule refused; new refusals only for a held pool token", () => {
  const mints = [null, undefined, "A", "B", "C"];
  const opens = [[], [{ base_mint: "A" }], [{ base_mint: "B" }], [{ base_mint: "A" }, { base_mint: "C" }], [{ base_mint: null }]];
  const oldRule = ({ positions, argBaseMint }) => !!argBaseMint && positions.some((p) => p.base_mint === argBaseMint);
  for (const positions of opens) for (const poolBaseMint of mints) for (const argBaseMint of mints) {
    const before = oldRule({ positions, argBaseMint });
    const now = duplicateBaseTokenDecision({ positions, poolBaseMint, argBaseMint }).refuse;
    if (before) assert.equal(now, true, JSON.stringify({ positions, poolBaseMint, argBaseMint }));
    if (now && !before) assert.ok(poolBaseMint && positions.some((p) => p.base_mint === poolBaseMint));
  }
});

test("S1(3) wiring: the deploy block passes the pool-validated mint; a row of another pool yields none", () => {
  const src = fs.readFileSync(new URL("../tools/executor.js", import.meta.url), "utf8");
  const block = src.slice(src.indexOf('case "deploy_position": {'), src.indexOf("// ── Scout tier: hard size clamp"));
  assert.match(block, /duplicateBaseTokenDecision\(\{\s*positions: positions\.positions,\s*poolBaseMint: poolThresholds\.baseMint,\s*argBaseMint: args\.base_mint,/);
  assert.match(block, /if \(dupToken\.refuse\) return \{ pass: false, reason: dupToken\.reason \};/);
  assert.doesNotMatch(block, /if \(args\.base_mint\) \{/);
  assert.match(src, /const baseMint = detailPool && String\(detailPool\) !== String\(args\.pool_address\)\n    \? null/);
});
