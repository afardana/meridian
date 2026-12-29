// Efficiency review C2 (2026-12-01): a fast (poller / management) position read that arrives
// while an owner-discovery read is in flight must not be handed that read's REUSED result — a
// valuation up to five minutes old that the exit evaluators would count as a fresh reading.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import { createPositionReadCoordinator, isReusedDiscoveryResult, snapshotAgeMs } from "../position-read-coordinator.js";

const tick = () => new Promise((r) => setImmediate(r));

/** A loader whose reads are released by hand; records every call. */
function manualLoader(results = {}) {
  const calls = [];
  const load = (discovery) => new Promise((resolve, reject) => {
    const n = calls.length;
    calls.push({ discovery, resolve: (v) => resolve(v ?? results[n]), reject });
  });
  return { calls, load };
}
const deliverTagged = (tag) => (result, underlyingKind, requestedDiscovery) => ({ tag, result, underlyingKind, requestedDiscovery });
const fourMinAgo = () => new Date(Date.now() - 4 * 60_000).toISOString();

test("nothing in flight: the caller starts a read of its own kind, synchronously", async () => {
  const c = createPositionReadCoordinator();
  const { calls, load } = manualLoader();
  const p = c.request({ discovery: false, load, deliver: deliverTagged("a") });
  assert.equal(calls.length, 1, "the read started before request() returned");
  assert.equal(calls[0].discovery, false);
  assert.equal(c.inflightKind(), "known");
  calls[0].resolve({ positions: [1] });
  assert.deepEqual(await p, { tag: "a", result: { positions: [1] }, underlyingKind: "known", requestedDiscovery: false });
  assert.equal(c.inflightKind(), null);

  const d = c.request({ discovery: true, load, deliver: deliverTagged("d") });
  assert.equal(calls[1].discovery, true);
  assert.equal(c.inflightKind(), "discovery");
  calls[1].resolve({ positions: [] });
  assert.equal((await d).underlyingKind, "discovery");
});

test("callers of the same kind share one read", async () => {
  const c = createPositionReadCoordinator();
  const { calls, load } = manualLoader();
  const a = c.request({ discovery: false, load, deliver: deliverTagged("a") });
  const b = c.request({ discovery: false, load, deliver: deliverTagged("b") });
  assert.equal(calls.length, 1);
  calls[0].resolve({ positions: ["x"] });
  const [ra, rb] = await Promise.all([a, b]);
  assert.equal(ra.result, rb.result);
  assert.equal(ra.tag, "a");
  assert.equal(rb.tag, "b");
});

test("a discovery caller during a known read is queued behind it, and discovery callers share the queued read", async () => {
  const c = createPositionReadCoordinator();
  const { calls, load } = manualLoader();
  const known = c.request({ discovery: false, load, deliver: deliverTagged("k") });
  const d1 = c.request({ discovery: true, load, deliver: deliverTagged("d1") });
  const d2 = c.request({ discovery: true, load, deliver: deliverTagged("d2") });
  await tick();
  assert.equal(calls.length, 1, "discovery does not run in parallel with the known read");
  calls[0].resolve({ positions: ["k"] });
  await tick();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].discovery, true);
  calls[1].resolve({ positions: ["k", "orphan"] });
  const [rk, r1, r2] = await Promise.all([known, d1, d2]);
  assert.equal(rk.underlyingKind, "known");
  assert.deepEqual(r1.result, { positions: ["k", "orphan"] });
  assert.equal(r1.underlyingKind, "discovery");
  assert.equal(r1.requestedDiscovery, true);
  assert.equal(r2.result, r1.result);
});

test("a discovery read is still queued when the known read fails", async () => {
  const c = createPositionReadCoordinator();
  const { calls, load } = manualLoader();
  const known = c.request({ discovery: false, load, deliver: deliverTagged("k") });
  const disc = c.request({ discovery: true, load, deliver: deliverTagged("d") });
  calls[0].reject(new Error("rpc down"));
  await assert.rejects(known, /rpc down/);
  await tick();
  assert.equal(calls.length, 2);
  calls[1].resolve({ positions: [] });
  assert.equal((await disc).underlyingKind, "discovery");
  assert.equal(c.inflightKind(), null);
});

test("a known caller during a discovery read that REBUILT shares its fresh result (unchanged behaviour)", async () => {
  const c = createPositionReadCoordinator();
  const { calls, load } = manualLoader();
  const disc = c.request({ discovery: true, load, deliver: deliverTagged("d") });
  const fast = c.request({ discovery: false, load, deliver: deliverTagged("fast") });
  calls[0].resolve({ positions: ["k", "orphan"], snapshot_at: new Date().toISOString() });
  const [rd, rf] = await Promise.all([disc, fast]);
  assert.equal(calls.length, 1, "no second read");
  assert.equal(rf.result, rd.result);
  assert.equal(rf.underlyingKind, "discovery");
  assert.equal(rf.requestedDiscovery, false);
});

// The reproduction from docs/research/2026-12-01-efficiency-review.md §1.1 (C2).
test("C2: a known caller during a discovery read that REUSED its last result reads for itself", async () => {
  const c = createPositionReadCoordinator();
  const { calls, load } = manualLoader();
  const stale = { positions: [{ position: "P", pnl_pct: 5 }], snapshot_at: fourMinAgo(), discovery_reused: true };
  const disc = c.request({ discovery: true, load, deliver: deliverTagged("recon") });
  const poller = c.request({ discovery: false, load, deliver: deliverTagged("poller") });
  const mgmt = c.request({ discovery: false, load, deliver: deliverTagged("mgmt") });
  await tick();
  assert.equal(calls.length, 1, "the fast callers wait for the discovery read; nothing runs in parallel");

  calls[0].resolve(stale);
  const rd = await disc;
  assert.equal(rd.result, stale, "the discovery caller itself still gets the reused result");
  await tick();
  assert.equal(calls.length, 2, "one known read for both fast callers");
  assert.equal(calls[1].discovery, false);
  assert.equal(c.inflightKind(), "known");

  const fresh = { positions: [{ position: "P", pnl_pct: -10 }], snapshot_at: new Date().toISOString() };
  calls[1].resolve(fresh);
  const [rp, rm] = await Promise.all([poller, mgmt]);
  assert.equal(rp.result, fresh);
  assert.equal(rp.result.positions[0].pnl_pct, -10, "the poller evaluates the current reading, not the 4-minute-old one");
  assert.equal(rp.underlyingKind, "known");
  assert.equal(rm.result, fresh);
  assert.ok(snapshotAgeMs(rp.result) < 5_000);
});

test("C2: back-to-back reused discovery reads cannot starve a known caller", async () => {
  const c = createPositionReadCoordinator({ maxReusedRetries: 2 });
  const { calls, load } = manualLoader();
  const stale = () => ({ positions: [], snapshot_at: fourMinAgo(), discovery_reused: true });
  // A discovery caller that asks for the next discovery read the moment its own is delivered —
  // its continuation was registered first, so it runs before the fast caller's and the fast
  // caller meets a discovery read in flight every time it asks again.
  let chained = 0;
  const greedyDeliver = (result) => {
    if (chained++ < 5) c.request({ discovery: true, load, deliver: greedyDeliver });
    return result;
  };
  c.request({ discovery: true, load, deliver: greedyDeliver });
  let fastDone = null;
  const fast = c.request({ discovery: false, load, deliver: deliverTagged("fast") }).then((r) => { fastDone = r; return r; });

  for (let i = 0; i < 3; i++) {
    assert.equal(calls.length, i + 1);
    assert.equal(calls[i].discovery, true, `read ${i + 1} is a discovery read`);
    assert.equal(fastDone, null, `the fast caller has not been handed reused result ${i}`);
    calls[i].resolve(stale());
    await tick(); await tick();
  }
  // Three reused results met (the first plus maxReusedRetries = 2): now it reads for itself,
  // although yet another discovery read is in flight.
  assert.equal(c.inflightKind(), "discovery");
  const own = calls.find((call) => call.discovery === false);
  assert.ok(own, "the fast caller started its own known read");
  own.resolve({ positions: ["fresh"], snapshot_at: new Date().toISOString() });
  const r = await fast;
  assert.deepEqual(r.result.positions, ["fresh"]);
  assert.equal(r.underlyingKind, "known");
  assert.equal(isReusedDiscoveryResult(r.result), false);
  for (const call of calls) call.resolve(stale()); // let the chained discovery reads finish
});

test("a failed read rejects every caller that shared it and clears the slot", async () => {
  const c = createPositionReadCoordinator();
  const { calls, load } = manualLoader();
  const a = c.request({ discovery: false, load, deliver: deliverTagged("a") });
  const b = c.request({ discovery: false, load, deliver: deliverTagged("b") });
  calls[0].reject(new Error("boom"));
  await assert.rejects(a, /boom/);
  await assert.rejects(b, /boom/);
  assert.equal(c.inflightKind(), null);
  const again = c.request({ discovery: false, load, deliver: deliverTagged("c") });
  calls[1].resolve({ positions: [] });
  assert.equal((await again).tag, "c");

  const throwing = c.request({ discovery: false, load: () => { throw new Error("sync throw"); }, deliver: deliverTagged("t") });
  await assert.rejects(throwing, /sync throw/);
  assert.equal(c.inflightKind(), null);
});

test("helpers: isReusedDiscoveryResult and snapshotAgeMs", () => {
  assert.equal(isReusedDiscoveryResult({ discovery_reused: true }), true);
  for (const v of [null, undefined, {}, { discovery_reused: "true" }, { discovery_reused: 1 }, "x", 3]) assert.equal(isReusedDiscoveryResult(v), false);
  const now = Date.parse("2026-12-01T00:10:00.000Z");
  assert.equal(snapshotAgeMs({ snapshot_at: "2026-12-01T00:06:00.000Z" }, now), 240_000);
  assert.equal(snapshotAgeMs({ snapshot_at: "2026-12-01T00:10:05.000Z" }, now), 0, "a clock step back never gives a negative age");
  for (const v of [null, {}, { snapshot_at: "not a date" }, { snapshot_at: null }]) assert.equal(snapshotAgeMs(v, now), null);
});

// ── wiring (source contract): the three places that connect the rule to production code ──
test("wiring: getMyPositions uses the coordinator, the no-change discovery branch marks its result, the poller checks the age", () => {
  const read = (rel) => fs.readFileSync(new URL(rel, import.meta.url), "utf8");
  const dlmm = read("../tools/dlmm.js");
  assert.match(dlmm, /const _positionReads = createPositionReadCoordinator\(\);/);
  assert.match(dlmm, /return _positionReads\.request\(\{ discovery, load: loadPositions, deliver, independentAfterMs \}\);/);
  assert.doesNotMatch(dlmm, /_positionsInflight/, "the inline sharing code is gone");

  const pnl = read("../tools/pnl.js");
  const branch = pnl.slice(pnl.indexOf("if (!shouldRebuild && _positionDiscovery.lastResult) {"), pnl.indexOf("const hinted = new Set(scan.hinted || []);"));
  assert.ok(branch.length > 100);
  assert.match(branch, /\.\.\._positionDiscovery\.lastResult,\s+discovery_reused: true,/);
  const rebuilt = pnl.slice(pnl.indexOf("const hinted = new Set(scan.hinted || []);"), pnl.indexOf("const tracked = getTrackedPositions(true)"));
  assert.doesNotMatch(rebuilt, /discovery_reused/, "a rebuilt discovery result is fresh and is not marked");

  const index = read("../index.js");
  const poller = index.slice(index.indexOf("const pnlPollInterval = setInterval(async () => {"), index.indexOf("for (const p of result.positions) {", index.indexOf("const pnlPollInterval = setInterval(async () => {")));
  assert.ok(poller.length > 500);
  assert.match(poller, /const snapshotAge = snapshotAgeMs\(result\);/);
  assert.match(poller, /\[STALE_SNAPSHOT\]/);
});

// Efficiency review C4: a known caller meeting a REUSED discovery result never gets its (old)
// slot — it reads for itself and evaluates its own read's slot; a REBUILT discovery result is a
// fresh read and keeps its own slot for the poller's slot gate.
test("C4: a known caller is handed only a fresh read's slot, never a reused discovery result's", async () => {
  const c = createPositionReadCoordinator();
  const { calls, load } = manualLoader();
  const disc = c.request({ discovery: true, load, deliver: deliverTagged("d") });
  const known = c.request({ discovery: false, load, deliver: deliverTagged("k") });
  calls[0].resolve({ positions: [], discovery_reused: true, snapshot_at: fourMinAgo(), snapshot_slot: 1000, snapshot_slot_max: 1000 });
  await tick();
  assert.equal(calls.length, 2, "the known caller read for itself");
  calls[1].resolve({ positions: [], snapshot_at: new Date().toISOString(), snapshot_slot: 2500, snapshot_slot_max: 2501 });
  const [rd, rk] = await Promise.all([disc, known]);
  assert.equal(rd.result.snapshot_slot, 1000);
  assert.equal(rk.result.snapshot_slot, 2500);
  assert.equal(rk.result.snapshot_slot_max, 2501);

  const disc2 = c.request({ discovery: true, load, deliver: deliverTagged("d2") });
  const known2 = c.request({ discovery: false, load, deliver: deliverTagged("k2") });
  calls[2].resolve({ positions: [], snapshot_at: new Date().toISOString(), snapshot_slot: 2600, snapshot_slot_max: 2600 });
  const [, rk2] = await Promise.all([disc2, known2]);
  assert.equal(calls.length, 3, "a rebuilt discovery read is shared");
  assert.equal(rk2.result.snapshot_slot, 2600);
});
