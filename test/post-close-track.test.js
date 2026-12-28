// Post-close pool tracker (post-close-track.js, 2026-12-06) — capture only: the followed set from
// the registry, rows from a recorded discovery answer, dedupe + heartbeat, the rate gate shared
// with the fresh lane, the draining skip, failure isolation, config, the store (table absent,
// json fallback, bound) and the reader helper (scripts/replay/post_close_path.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const T = await import("../post-close-track.js");
const C = await import("../post-close-track-config.js");
const G = await import("../discovery-rate-gate.js");
const S = await import("../db/post-close-store.js");
const L = await import("../fresh-lane.js");
const P = await import("../fresh-lane-paper.js");
const R = await import("../scripts/replay/post_close_path.js");
const FX = JSON.parse(fs.readFileSync(new URL("./fixtures/fresh-lane-winston.json", import.meta.url), "utf8"));
const NOW = Date.parse(FX.fetched_at);
const MIN = 60_000, H = 3_600_000;
const clone = (o) => JSON.parse(JSON.stringify(o));
const WINSTON = FX.rows[0];
const POOL_A = WINSTON.pool_address;
const POOL_B = FX.rows[1].pool_address;
const iso = (ms) => new Date(ms).toISOString();
const closedRow = (position, pool, closedMs, extra = {}) => ({ position, pool, pool_name: "X-SOL", closed: true, closed_at: iso(closedMs), close_reason: "Trailing TP", ...extra });

// ── followed set ────────────────────────────────────────────────────────────────────────────
test("followed set: window edges, one pool for several closes, an open sibling, rebalance legs left out", () => {
  const rows = [
    closedRow("P1", POOL_A, NOW - 6 * H),          // exactly at the end of its window → not followed
    closedRow("P2", POOL_A, NOW - 6 * H + 1),      // 1 ms inside
    closedRow("P3", POOL_A, NOW - 10 * MIN),       // same pool → same row set
    { position: "P4", pool: POOL_A, closed: false }, // open in the same pool
    closedRow("P5", POOL_B, NOW - 5 * MIN),
    { position: "P6", pool: POOL_B, closed: false, parent_position: "P5" }, // P5 was a rebalance leg
    closedRow("P7", "POOLC", NOW + 30_000),         // closed_at a little in the future: followed
    { position: "P8", pool: "POOLD", closed: false },                       // open only: not followed
    { position: "P9", pool: "POOLE", closed: true, closed_at: "not a time" }, null, "junk", { closed: true },          // unusable rows
  ];
  const s = T.deriveFollowSet(rows, { now: NOW, hours: 6 });
  assert.deepEqual(s.pools.map((p) => p.pool).sort(), [POOL_A, "POOLC"].sort());
  const a = s.pools.find((p) => p.pool === POOL_A);
  assert.deepEqual(a.positions.map((c) => c.position), ["P3", "P2"], "newest close first");
  assert.equal(a.open, true);
  assert.equal(a.until_ms, NOW - 10 * MIN + 6 * H);
  assert.equal(s.closes.length, 3);
  assert.deepEqual(rows[0], closedRow("P1", POOL_A, NOW - 6 * H), "rows are never mutated");
});

test("followed set: a late-learned external close is followed from when the registry marks it until closed_at + N h", () => {
  // the reconciliation marked it closed 2 h after the real close (and backdated closed_at)
  const row = closedRow("EXT", POOL_A, NOW - 2 * H, { external_close_source: "closed_api_reconciliation", adopted: true });
  const s = T.deriveFollowSet([row], { now: NOW, hours: 6 });
  assert.equal(s.closes.length, 1);
  assert.equal(s.closes[0].until_ms, NOW + 4 * H);
  assert.equal(s.closes[0].close_source, "closed_api_reconciliation");
  assert.equal(T.deriveFollowSet([closedRow("OLD", POOL_A, NOW - 7 * H)], { now: NOW, hours: 6 }).closes.length, 0, "learned too late: nothing left to follow");
});

test("followed set: the cap keeps the pools with the newest closes", () => {
  const rows = Array.from({ length: 45 }, (_, i) => closedRow(`P${i}`, `POOL${i}`, NOW - i * MIN));
  rows.push(closedRow("PX", "POOL3", NOW - 60 * MIN)); // a second close in an included pool
  const s = T.deriveFollowSet(rows, { now: NOW, hours: 6 });
  assert.equal(s.pools.length, T.POST_CLOSE_TRACK_MAX_POOLS);
  assert.deepEqual(s.capped, { pools: 5, positions: 5 });
  assert.ok(s.pools.every((p) => Number(p.pool.slice(4)) < 40));
  assert.equal(s.pools.find((p) => p.pool === "POOL3").positions.length, 2);
});

test("request URLs: the lane's batched pool_address=[…] request, chunked by count and URL length", () => {
  const pools = Array.from({ length: 40 }, (_, i) => `${POOL_A.slice(0, 40)}${String(i).padStart(4, "0")}`);
  const one = T.trackUrls("https://disc", pools);
  assert.equal(one.length, 1, "40 pools fit one request");
  assert.equal(one[0].url, L.laneTrackUrl("https://disc", pools));
  assert.ok(one[0].url.length < T.POST_CLOSE_MAX_URL_CHARS, `${one[0].url.length}`);
  const many = T.trackUrls("https://disc", Array.from({ length: 120 }, (_, i) => `${POOL_A.slice(0, 40)}${String(i).padStart(4, "0")}`));
  assert.ok(many.every((c) => c.pools.length <= 50 && c.url.length <= T.POST_CLOSE_MAX_URL_CHARS));
  assert.equal(many.flatMap((c) => c.pools).length, 120);
  const short = T.trackUrls("https://disc", pools, { maxUrlChars: 1000 });
  assert.ok(short.length > 1 && short.every((c) => c.url.length <= 1000));
});

// ── rows ────────────────────────────────────────────────────────────────────────────────────
test("row from the recorded WINSTON answer: active bin derived exactly as the lane derives it", () => {
  const r = T.rowFromApi(POOL_A, WINSTON, { at: NOW, serverMs: NOW });
  const lane = L.tickFromRow(WINSTON, { at: NOW, serverMs: NOW });
  assert.equal(r.active_bin, lane.active_bin);
  assert.ok(Number.isInteger(r.active_bin));
  assert.equal(r.price, WINSTON.pool_price);
  assert.equal(r.bin_step, WINSTON.dlmm_params.bin_step);
  assert.equal(r.tvl, WINSTON.tvl);
  assert.equal(r.active_tvl, WINSTON.active_tvl);
  assert.equal(r.volume_usd, WINSTON.volume);
  assert.equal(r.fee_usd, WINSTON.fee);
  assert.equal(r.volume_window_min, 5);
  assert.equal(r.volume_bucket_start, lane.fee_bucket_start);
  assert.equal(r.sol_price_usd, WINSTON.token_y.price);
  assert.equal(r.seen, true);
  const usdc = clone(WINSTON); usdc.token_y.address = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
  const u = T.rowFromApi(POOL_A, usdc, { at: NOW });
  assert.equal(u.price, null, "price is SOL per base: null for a pool not quoted in SOL");
  assert.equal(u.sol_price_usd, null);
  const nobin = clone(WINSTON); delete nobin.dlmm_params;
  assert.equal(T.rowFromApi(POOL_A, nobin, { at: NOW }).active_bin, null);
  assert.deepEqual(Object.keys(T.unseenRow(POOL_A, NOW)).sort(), Object.keys(r).sort());
});

test("dedupe: an unchanged row is not stored for 5 min (heartbeat); a change, or USD drift over 0.5 %, is", () => {
  const r = T.rowFromApi(POOL_A, WINSTON, { at: NOW });
  const last = { row: r, atMs: NOW };
  assert.equal(T.shouldStore(undefined, r, NOW), true);
  assert.equal(T.shouldStore(last, { ...r, at: iso(NOW + MIN), sol_price_usd: 999 }, NOW + MIN), false, "SOL price alone is not a change");
  assert.equal(T.shouldStore(last, { ...r, tvl: r.tvl * 1.004 }, NOW + MIN), false, "TVL within 0.5 %");
  assert.equal(T.shouldStore(last, { ...r, tvl: r.tvl * 1.01 }, NOW + MIN), true);
  assert.equal(T.shouldStore(last, { ...r, active_bin: r.active_bin - 1 }, NOW + MIN), true);
  assert.equal(T.shouldStore(last, { ...r, fee_usd: (r.fee_usd ?? 0) + 1 }, NOW + MIN), true);
  assert.equal(T.shouldStore(last, r, NOW + 5 * MIN - 1), false);
  assert.equal(T.shouldStore(last, r, NOW + 5 * MIN), true, "heartbeat");
  const u = T.unseenRow(POOL_A, NOW);
  assert.equal(T.shouldStore({ row: u, atMs: NOW }, T.unseenRow(POOL_A, NOW + MIN), NOW + MIN), false);
  assert.equal(T.shouldStore({ row: u, atMs: NOW }, r, NOW + MIN), true);
});

// ── the tracker ─────────────────────────────────────────────────────────────────────────────
function res(body, { status = 200, headers = {} } = {}) {
  return { status, ok: status >= 200 && status < 300, headers: new Map(Object.entries(headers)), json: async () => body };
}
function memStore() {
  return { ticks: [], follows: [], insertTick(r) { this.ticks.push(clone(r)); }, upsertFollow(f) { this.follows.push(clone(f)); } };
}
function harness({ positions, answer, cfg = {}, draining = () => false, store = memStore(), rateGate = G.createDiscoveryRateGate(), readExitBin } = {}) {
  const clock = { t: NOW };
  const logs = [];
  const calls = { fetch: 0, urls: [] };
  let pos = positions ?? [closedRow("P1", POOL_A, NOW - 10 * MIN), closedRow("P2", POOL_A, NOW - 20 * MIN), closedRow("P3", POOL_B, NOW - 5 * MIN)];
  const tracker = T.createPostCloseTracker({
    getConfig: () => ({ postCloseTrackEnabled: true, postCloseTrackHours: 6, postCloseTrackPollSec: 60, ...cfg }),
    getPositions: () => (typeof pos === "function" ? pos() : pos),
    fetchImpl: async (url) => {
      calls.fetch++; calls.urls.push(url);
      if (answer) return answer(url, clock.t);
      return res({ data: [clone(WINSTON)] }, { headers: { date: new Date(clock.t).toUTCString() } }); // POOL_B missing
    },
    discoveryBase: "https://disc",
    rateGate,
    isDraining: draining,
    store,
    readExitBin,
    log: (cat, m) => logs.push(m),
    now: () => clock.t,
  });
  return { tracker, clock, logs, calls, store, setPositions: (p) => { pos = p; } };
}

test("one poll: ONE batched request for both pools, a row per pool (seen=false for the missing one), a follow per closed position", async () => {
  const h = harness({ readExitBin: async (p) => (p === "P1" ? -412 : null) });
  await h.tracker.tick();
  assert.equal(h.calls.fetch, 1);
  const filter = decodeURIComponent(new URL(h.calls.urls[0]).searchParams.get("filter_by"));
  assert.equal(filter, `pool_address=[${POOL_B},${POOL_A}]`, "newest close first");
  assert.equal(new URL(h.calls.urls[0]).searchParams.get("timeframe"), "5m");
  assert.deepEqual(h.store.ticks.map((r) => [r.pool_address, r.seen]), [[POOL_B, false], [POOL_A, true]]);
  assert.equal(h.store.follows.length, 3);
  const f1 = h.store.follows.find((f) => f.position_address === "P1");
  assert.equal(f1.pool_address, POOL_A);
  assert.equal(f1.exit_bin, -412);
  assert.equal(f1.closed_at, iso(NOW - 10 * MIN));
  assert.equal(f1.followed_until, iso(NOW - 10 * MIN + 6 * H));
  assert.equal(f1.followed_from, iso(NOW));
  assert.equal(h.store.follows.find((f) => f.position_address === "P3").exit_bin, null);
  // next polls: nothing changed → no rows until the heartbeat, follows not rewritten
  for (let i = 0; i < 4; i++) { h.clock.t += MIN; await h.tracker.tick(); }
  assert.equal(h.calls.fetch, 5);
  assert.equal(h.store.ticks.length, 2, "deduped");
  h.clock.t += MIN; await h.tracker.tick();
  assert.equal(h.store.ticks.length, 4, "5-min heartbeat for both pools");
  assert.equal(h.store.follows.length, 3, "a follow is written once");
  // a close whose closed_at changes (reconciliation backdates it) is upserted again
  h.setPositions([closedRow("P1", POOL_A, NOW - 30 * MIN), closedRow("P2", POOL_A, NOW - 20 * MIN), closedRow("P3", POOL_B, NOW - 5 * MIN)]);
  h.clock.t += MIN; await h.tracker.tick();
  assert.equal(h.store.follows.length, 4);
  assert.equal(h.store.follows.at(-1).closed_at, iso(NOW - 30 * MIN));
});

test("nothing followed → no request; window end stops the requests; postCloseTrackEnabled=false does nothing", async () => {
  const h = harness({ positions: [{ position: "O", pool: POOL_A, closed: false }] });
  await h.tracker.tick();
  assert.equal(h.calls.fetch, 0);
  const h2 = harness({ positions: [closedRow("P1", POOL_A, NOW - 10 * MIN)], cfg: { postCloseTrackHours: 1 } });
  await h2.tracker.tick();
  h2.clock.t = NOW + 50 * MIN; await h2.tracker.tick();
  assert.equal(h2.calls.fetch, 1, "past closed_at + 1 h: no request");
  const h3 = harness({ cfg: { postCloseTrackEnabled: false } });
  await h3.tracker.tick();
  assert.equal(h3.calls.fetch + h3.store.ticks.length + h3.store.follows.length, 0);
});

test("restart: follows are not duplicated (json store), rows restart from the next poll", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pct-"));
  const mk = () => S.createPostCloseStore({ backend: "json", dir });
  const a = harness({ store: mk() });
  await a.tracker.tick();
  const b = harness({ store: mk() }); // a new process: empty memory, same files
  b.clock.t += MIN; await b.tracker.tick();
  const follows = S.readJsonFollows(path.join(dir, S.FOLLOWS_FILE));
  assert.equal(follows.length, 3);
  const lines = fs.readFileSync(path.join(dir, S.FOLLOWS_FILE), "utf8").trim().split("\n");
  assert.equal(lines.length, 3, "no duplicate follow lines after the restart");
  assert.equal(follows.find((f) => f.position_address === "P1").followed_from, iso(NOW), "the earliest followed_from");
  assert.equal(S.readJsonTicks(path.join(dir, S.TICKS_FILE)).length, 4, "2 rows per process (the second process stores its first poll)");
});

test("draining: no request, no write", async () => {
  const h = harness({ draining: () => true });
  await h.tracker.tick();
  assert.equal(h.calls.fetch + h.store.ticks.length + h.store.follows.length, 0);
  const h2 = harness({ draining: () => { throw new Error("x"); } });
  await h2.tracker.tick();
  assert.equal(h2.calls.fetch, 0, "an unreadable draining flag counts as draining");
});

test("rate gate shared with the fresh lane: a 429 on the tracker pauses the lane, the lane's low remaining pauses the tracker", async () => {
  const gate = G.createDiscoveryRateGate();
  let status = 429;
  const h = harness({ rateGate: gate, answer: () => res({}, { status }) });
  await h.tracker.tick();
  assert.equal(h.calls.fetch, 1);
  assert.equal(h.store.ticks.length, 0, "a failed poll writes no row");
  assert.ok(h.logs.some((m) => /^\[POST_CLOSE_TRACK\] pool fetch failed: 429/.test(m)));
  assert.equal(gate.pausedUntil(), NOW + G.API_429_BACKOFF_MS);
  // the lane with the same gate does not request inside the pause
  let laneCalls = 0;
  const lane = P.createFreshLane({
    getConfig: () => ({ freshLaneMode: "shadow" }), discoveryBase: "https://disc", rateGate: gate,
    fetchImpl: async () => { laneCalls++; return res({ data: [] }); },
    store: { async loadRecent() { return []; } }, now: () => h.clock.t, log: () => {},
  });
  await lane.tick();
  assert.equal(laneCalls, 0, "the lane is paused by the tracker's 429");
  status = 200;
  h.clock.t += 5 * MIN; await h.tracker.tick();
  assert.equal(h.calls.fetch, 1, "no tracker request inside the 10-min pause");
  h.clock.t = NOW + G.API_429_BACKOFF_MS; await h.tracker.tick();
  assert.equal(h.calls.fetch, 2);

  // the lane's answer says 3 left → both pause until the reset
  const gate2 = G.createDiscoveryRateGate();
  const clock = { t: NOW };
  const lane2 = P.createFreshLane({
    getConfig: () => ({ freshLaneMode: "shadow" }), discoveryBase: "https://disc", rateGate: gate2,
    fetchImpl: async () => res({ data: [] }, { headers: { "x-ratelimit-remaining": "3", "x-ratelimit-reset": String(Math.floor((clock.t + 30_000) / 1000)) } }),
    store: { async loadRecent() { return []; } }, now: () => clock.t, log: () => {},
  });
  await lane2.tick();
  const h2 = harness({ rateGate: gate2 });
  await h2.tracker.tick();
  assert.equal(h2.calls.fetch, 0);
});

test("headroom: the tracker (not the lane) skips its poll below 50 % of x-ratelimit-limit, or at ≤ 10 left without a limit header; the lane decides as before", async () => {
  const reset = String(Math.floor((NOW + 30_000) / 1000));
  const lanePolls = async (gate) => {
    let calls = 0;
    const lane = P.createFreshLane({
      getConfig: () => ({ freshLaneMode: "shadow" }), discoveryBase: "https://disc", rateGate: gate,
      fetchImpl: async () => { calls++; return res({ data: [] }); },
      store: { async loadRecent() { return []; } }, now: () => NOW, log: () => {},
    });
    await lane.tick();
    return calls > 0;
  };
  const trackerPolls = async (gate, t = NOW) => { const h = harness({ rateGate: gate }); h.clock.t = t; await h.tracker.tick(); return { polled: h.calls.fetch > 0, h }; };
  const gateWith = (headers) => { const g = G.createDiscoveryRateGate(); g.note(res({}, { headers }), NOW); return g; };
  // 40 of 100 left: the tracker yields, the lane (pauses only at ≤ 5) still polls
  const g40 = gateWith({ "x-ratelimit-limit": "100", "x-ratelimit-remaining": "40", "x-ratelimit-reset": reset });
  const r40 = await trackerPolls(g40);
  assert.equal(r40.polled, false);
  assert.equal(r40.h.tracker._state().hour.skippedRate, 1, "counted as skipped for the rate limit");
  assert.equal(await lanePolls(gateWith({ "x-ratelimit-limit": "100", "x-ratelimit-remaining": "40", "x-ratelimit-reset": reset })), true, "the lane is unchanged");
  // 50 of 100 is not below 50 %; after the reset the reading is stale → the tracker polls
  assert.equal((await trackerPolls(gateWith({ "x-ratelimit-limit": "100", "x-ratelimit-remaining": "50", "x-ratelimit-reset": reset }))).polled, true);
  assert.equal((await trackerPolls(g40, NOW + 31_000)).polled, true, "after the reset");
  // no limit header: the ≤ 10 absolute rule
  assert.equal((await trackerPolls(gateWith({ "x-ratelimit-remaining": "10", "x-ratelimit-reset": reset }))).polled, false);
  assert.equal((await trackerPolls(gateWith({ "x-ratelimit-remaining": "11", "x-ratelimit-reset": reset }))).polled, true);
  assert.equal(await lanePolls(gateWith({ "x-ratelimit-remaining": "8", "x-ratelimit-reset": reset })), true, "the lane still polls at 8 left");
  assert.equal(await lanePolls(gateWith({ "x-ratelimit-remaining": "5", "x-ratelimit-reset": reset })), false, "and pauses at ≤ 5, as before");
  // the lane's own decisions through its own answers: unchanged (its test file covers the rest)
  const gate = G.createDiscoveryRateGate();
  gate.note(res({}, { headers: { "x-ratelimit-limit": "100", "x-ratelimit-remaining": "6" } }), NOW);
  assert.equal(gate.isPaused(NOW), false, "6 left pauses nobody");
});

test("the gate records the time the answer ARRIVED, not the poll start", async () => {
  const gate = G.createDiscoveryRateGate();
  const h = harness({ rateGate: gate, answer: (url, t) => { h.clock.t = t + 12_000; return res({}, { status: 429 }); } });
  await h.tracker.tick();
  assert.equal(gate.pausedUntil(), NOW + 12_000 + G.API_429_BACKOFF_MS);
});

test("failure isolation: a throwing fetch / registry / store / exit-bin read never escapes tick(); logged once per cause per 10 min", async () => {
  const boom = () => { throw new Error("boom"); };
  const cases = {
    fetch: { answer: boom },
    registry: { positions: boom },
    store: { store: { insertTick: boom, upsertFollow: boom } },
    exitbin: { readExitBin: boom },
    hang: { readExitBin: () => new Promise(() => {}) },
  };
  for (const [k, opts] of Object.entries(cases)) {
    if (k === "hang") continue;
    const h = harness(opts);
    await assert.doesNotReject(h.tracker.tick(), k);
    h.clock.t += MIN;
    await assert.doesNotReject(h.tracker.tick(), `${k} second`);
    const lines = h.logs.filter((m) => /^\[POST_CLOSE_TRACK\] .* failed: boom/.test(m));
    assert.ok(lines.length >= 1, `${k}: ${h.logs.join(" | ")}`);
    const causes = lines.map((m) => m.split(" failed")[0]);
    assert.equal(new Set(causes).size, causes.length, `${k}: once per cause (${lines.join(" | ")})`);
  }
  // a throwing getConfig / log, a rejecting json(), a non-ok answer
  const h = harness({ answer: () => ({ status: 200, ok: true, headers: new Map(), json: async () => { throw new Error("bad json"); } }) });
  await assert.doesNotReject(h.tracker.tick());
  const h2 = harness({ answer: () => res({}, { status: 500 }) });
  await assert.doesNotReject(h2.tracker.tick());
  assert.ok(h2.logs.some((m) => /pool fetch failed: HTTP 500/.test(m)));
  const bad = T.createPostCloseTracker({ getConfig: boom, log: boom });
  await assert.doesNotReject(bad.tick());
  // the timer wrapper swallows a rejecting tick and can be stopped
  const timer = T.startPostCloseTrackTimer({ tick: async () => { throw new Error("x"); } }, () => 30);
  timer.stop();
});

test("a hung exit-bin read is bounded (5 s) and writes the follow without it", { timeout: 20_000 }, async () => {
  const h = harness({ positions: [closedRow("P1", POOL_A, NOW - 10 * MIN)], readExitBin: () => new Promise(() => {}) });
  const t0 = Date.now();
  await h.tracker.tick();
  assert.ok(Date.now() - t0 < 8_000);
  assert.equal(h.store.follows.length, 1);
  assert.equal(h.store.follows[0].exit_bin, null);
});

test("hourly summary only when something was followed", async () => {
  const h = harness();
  await h.tracker.tick();
  h.clock.t += H; await h.tracker.tick();
  const line = h.logs.find((m) => m.startsWith("[POST_CLOSE_TRACK] hourly:"));
  assert.match(line, /^\[POST_CLOSE_TRACK\] hourly: following 2 pool\(s\) for 3 closed position\(s\), 2 rows stored, 0 failed polls/);
  const quiet = harness({ positions: [] });
  await quiet.tracker.tick();
  quiet.clock.t += H + 1; await quiet.tracker.tick();
  assert.equal(quiet.logs.filter((m) => m.includes("hourly")).length, 0);
});

test("the cap is logged once while it bites", async () => {
  const positions = Array.from({ length: 42 }, (_, i) => closedRow(`P${i}`, `POOL${i}`, NOW - i * MIN));
  const h = harness({ positions, answer: () => res({ data: [] }) });
  for (let i = 0; i < 3; i++) { await h.tracker.tick(); h.clock.t += MIN; }
  assert.equal(h.logs.filter((m) => /older pool\(s\)/.test(m)).length, 1);
  assert.equal(h.store.ticks.length, 40);
});

// ── config ──────────────────────────────────────────────────────────────────────────────────
test("config: defaults, clamps, load, hot reload and update_config validation", async () => {
  assert.deepEqual(C.postCloseTrackConfig({}), { enabled: true, hours: 6, pollSec: 60 });
  assert.deepEqual(C.postCloseTrackConfig({ postCloseTrackEnabled: "false", postCloseTrackHours: 99, postCloseTrackPollSec: 5 }), { enabled: false, hours: 24, pollSec: 30 });
  assert.deepEqual(C.postCloseTrackConfig({ postCloseTrackHours: "abc", postCloseTrackPollSec: 9999 }), { enabled: true, hours: 6, pollSec: 600 });
  assert.equal(C.postCloseTrackConfig({ postCloseTrackHours: 0.5 }).hours, 1);
  const { config, reloadScreeningThresholds } = await import("../config.js");
  assert.deepEqual([config.management.postCloseTrackEnabled, config.management.postCloseTrackHours, config.management.postCloseTrackPollSec], [true, 6, 60]);
  const before = { ...config.management };
  try {
    reloadScreeningThresholds({ postCloseTrackEnabled: false, postCloseTrackHours: 30, postCloseTrackPollSec: 120 });
    assert.deepEqual([config.management.postCloseTrackEnabled, config.management.postCloseTrackHours, config.management.postCloseTrackPollSec], [false, 24, 120]);
    const { executeTool } = await import("../tools/executor.js");
    assert.equal((await executeTool("update_config", { changes: { postCloseTrackEnabled: "true", postCloseTrackHours: 12 }, reason: "test" })).success, true);
    assert.deepEqual([config.management.postCloseTrackEnabled, config.management.postCloseTrackHours, config.management.postCloseTrackPollSec], [true, 12, 120]);
    await executeTool("update_config", { changes: { postCloseTrackHours: 48 }, reason: "test" });
    await executeTool("update_config", { changes: { postCloseTrackEnabled: "maybe" }, reason: "test" });
    await executeTool("update_config", { changes: { postCloseTrackPollSec: 30 }, reason: "test" });
    assert.deepEqual([config.management.postCloseTrackEnabled, config.management.postCloseTrackHours, config.management.postCloseTrackPollSec], [true, 12, 120], "invalid values and the operator-only poll interval are rejected");
    // the poll interval is operator-only: update_config and its tool description do not name it
    const exe = fs.readFileSync(new URL("../tools/executor.js", import.meta.url), "utf8");
    const defs = fs.readFileSync(new URL("../tools/definitions.js", import.meta.url), "utf8");
    assert.equal(/postCloseTrackPollSec/.test(exe), false);
    assert.equal(/postCloseTrackPollSec/.test(defs), false);
    assert.match(exe, /postCloseTrackEnabled: \["management", "postCloseTrackEnabled"\]/);
    assert.match(exe, /postCloseTrackHours: \["management", "postCloseTrackHours"\]/);
  } finally {
    for (const k of ["postCloseTrackEnabled", "postCloseTrackHours", "postCloseTrackPollSec"]) config.management[k] = before[k];
  }
});

// ── store ───────────────────────────────────────────────────────────────────────────────────
test("store (pg): table absent → logged once with the migrate hint, never throws; ticks batched; follows upserted; bounded", async () => {
  const logs = [];
  const missing = Object.assign(new Error('relation "post_close_ticks" does not exist'), { code: "42P01" });
  const st = S.createPostCloseStore({ backend: "pg", query: async () => { throw missing; }, log: (c, m) => logs.push(m) });
  st.insertTick(T.rowFromApi(POOL_A, WINSTON, { at: NOW }));
  st.upsertFollow({ position_address: "P1", pool_address: POOL_A, closed_at: iso(NOW), followed_from: iso(NOW), followed_until: iso(NOW + 6 * H) });
  await assert.doesNotReject(st.flush());
  st.insertTick(T.rowFromApi(POOL_A, WINSTON, { at: NOW + MIN }));
  await st.flush();
  assert.equal(logs.filter((m) => /tables absent, run npm run db:migrate/.test(m)).length, 2, "one per cause (row insert, follow upsert), muted after");
  st.stop();

  const qs = [];
  const ok = S.createPostCloseStore({ backend: "pg", query: async (q, p) => { qs.push({ q, p }); return { rows: [] }; } });
  ok.insertTick(T.rowFromApi(POOL_A, WINSTON, { at: NOW }));
  ok.insertTick(T.unseenRow(POOL_B, NOW));
  ok.upsertFollow({ position_address: "P1", pool_address: POOL_A, closed_at: iso(NOW), exit_bin: -3.6, followed_from: iso(NOW), followed_until: iso(NOW + 6 * H) });
  await ok.flush();
  assert.equal(qs.length, 2);
  assert.match(qs[0].q.text, /^INSERT INTO post_close_ticks \(pool_address,at,seen,active_bin,bin_step,price/);
  assert.equal(qs[0].q.values.length, 2 * S.TICK_COLS.length);
  assert.match(qs[1].q.text, /ON CONFLICT \(position_address\) DO UPDATE SET .*followed_from = LEAST/);
  assert.equal(qs[1].q.values[6], -4, "exit bin as an integer");
  ok.stop();

  const bounded = S.createPostCloseStore({ backend: "pg", query: () => new Promise(() => {}), maxPending: 10, writeTimeoutMs: 50, log: () => {} });
  bounded.upsertFollow({ position_address: "F", pool_address: POOL_A, closed_at: iso(NOW), followed_from: iso(NOW), followed_until: iso(NOW) });
  for (let i = 0; i < 30; i++) bounded.insertTick(T.unseenRow(POOL_A, NOW + i));
  assert.ok(bounded._pending() <= 10);
  assert.ok(bounded.stats().dropped >= 20);
  await bounded.flush(); // a hung query is abandoned after writeTimeoutMs
  bounded.stop();
  // a throwing query function or a bad argument never escapes
  const throwing = S.createPostCloseStore({ backend: "pg", query: () => { throw new Error("sync"); }, log: () => {} });
  throwing.insertTick(null); throwing.upsertFollow({});
  throwing.insertTick(T.unseenRow(POOL_A, NOW));
  await assert.doesNotReject(throwing.flush());
  throwing.stop();
});

test("store (json): jsonl files under the data dir; an unwritable dir is logged, never thrown", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pct-json-"));
  const st = S.createPostCloseStore({ backend: "json", dir });
  st.insertTick(T.rowFromApi(POOL_A, WINSTON, { at: NOW }));
  st.upsertFollow({ position_address: "P1", pool_address: POOL_A, closed_at: iso(NOW), followed_from: iso(NOW), followed_until: iso(NOW + 6 * H) });
  st.upsertFollow({ position_address: "P1", pool_address: POOL_A, closed_at: iso(NOW), followed_from: iso(NOW + MIN), followed_until: iso(NOW + 6 * H) });
  assert.equal(S.readJsonTicks(path.join(dir, S.TICKS_FILE)).length, 1);
  assert.equal(fs.readFileSync(path.join(dir, S.FOLLOWS_FILE), "utf8").trim().split("\n").length, 1, "an unchanged follow is not appended again");
  const logs = [];
  const bad = S.createPostCloseStore({ backend: "json", dir: path.join(dir, "missing", "deeper"), log: (c, m) => logs.push(m) });
  assert.doesNotThrow(() => bad.insertTick(T.unseenRow(POOL_A, NOW)));
  assert.ok(logs.some((m) => /store append post-close-ticks\.jsonl failed/.test(m)));
  const gi = fs.readFileSync(new URL("../.gitignore", import.meta.url), "utf8");
  assert.match(gi, /^post-close-ticks\.jsonl$/m);
  assert.match(gi, /^post-close-follows\.jsonl$/m);
});

test("store (pg): every query is ONE query config object with query_timeout (15 s writes, 5 s exit-bin read)", async () => {
  const seen = [];
  const fake = async (cfg, params) => {
    seen.push({ cfg, params });
    if (/FROM price_ticks/.test(cfg?.text)) return { rows: [{ active_bin: -412 }] };
    return { rows: [] };
  };
  const st = S.createPostCloseStore({ backend: "pg", query: fake });
  st.insertTick(T.rowFromApi(POOL_A, WINSTON, { at: NOW }));
  st.upsertFollow({ position_address: "P1", pool_address: POOL_A, closed_at: iso(NOW), followed_from: iso(NOW), followed_until: iso(NOW + 6 * H) });
  await st.flush();
  assert.equal(await st.readExitBin("P1", NOW), -412);
  assert.equal(seen.length, 3);
  for (const { cfg, params } of seen) {
    assert.equal(typeof cfg, "object", "a query config object, not a text + params pair");
    assert.equal(params, undefined);
    assert.equal(typeof cfg.text, "string");
    assert.ok(Array.isArray(cfg.values));
    assert.ok(Number.isFinite(cfg.query_timeout) && cfg.query_timeout > 0, cfg.text);
  }
  assert.deepEqual(seen.map((x) => x.cfg.query_timeout), [S.WRITE_TIMEOUT_MS, S.WRITE_TIMEOUT_MS, S.EXIT_BIN_QUERY_TIMEOUT_MS]);
  assert.equal(S.WRITE_TIMEOUT_MS, 15_000);
  assert.equal(S.EXIT_BIN_QUERY_TIMEOUT_MS, 5_000);
  assert.match(seen[2].cfg.text, /ORDER BY ts DESC LIMIT 1/);
  assert.deepEqual(seen[2].cfg.values, ["P1", iso(NOW - 15 * MIN), iso(NOW + MIN)]);
  // a failing exit-bin read is null, never a throw; the json backend never queries
  const bad = S.createPostCloseStore({ backend: "pg", query: async () => { throw new Error("Query read timeout"); }, log: () => {} });
  assert.equal(await bad.readExitBin("P1", NOW), null);
  assert.equal(await S.createPostCloseStore({ backend: "json", dir: os.tmpdir() }).readExitBin("P1", NOW), null);
  st.stop(); bad.stop();
  // the bot's real query path (db/pool.js) passes the config object through to node-postgres unchanged
  const poolSrc = fs.readFileSync(new URL("../db/pool.js", import.meta.url), "utf8");
  assert.match(poolSrc, /export function query\(text, params\) \{\n  return getPool\(\)\.query\(text, params\);/);
});

// ── reader helper ───────────────────────────────────────────────────────────────────────────
test("reader: bin path relative to the exit bin and the price ratio at +30 / +60 / +180 / +360 min (step function)", () => {
  const closed = NOW;
  const follow = { position_address: "P1", pool_address: POOL_A, closed_at: iso(closed), exit_bin: -100, followed_until: iso(closed + 6 * H) };
  const step = 100; // 1 % per bin
  const row = (min, bin, seen = true) => ({ pool_address: POOL_A, at: iso(closed + min * MIN), seen, active_bin: seen ? bin : null, bin_step: step, price: seen ? 0.001 * Math.pow(1.01, bin + 100) : null });
  const ticks = [
    row(1, -100), row(25, -95), row(50, -90), row(55, -92),
    row(170, -110), row(178, -110), row(300, -80, false), { ...row(60, -50), pool_address: "OTHER" },
    row(-5, -150), // before the close: ignored
  ];
  const p = R.postClosePath(follow, ticks);
  assert.deepEqual(p.ref, { bin: -100, price: 0.001, source: "follow" });
  assert.equal(p.at_offsets["30"].bin_delta, 5);
  assert.ok(Math.abs(p.at_offsets["30"].price_ratio - Math.pow(1.01, 5)) < 1e-12);
  assert.equal(p.at_offsets["60"].bin_delta, 8, "the last row at or before +60 (the 55-min row)");
  assert.equal(p.at_offsets["180"].bin_delta, -10);
  assert.equal(p.at_offsets["360"], null, "the last row before +360 is an unseen one");
  assert.equal(p.max_bins_up, 10);
  assert.equal(p.max_bins_down, -10);
  assert.equal(p.rows, 7);
  assert.equal(p.seen_rows, 6);
  // no exit bin → the first seen row is the reference
  const q = R.postClosePath({ ...follow, exit_bin: null }, ticks);
  assert.equal(q.ref.source, "first_row");
  assert.equal(q.at_offsets["30"].bin_delta, 5);
  // option overrides; a stale gap (> 10 min) gives null
  assert.equal(R.postClosePath(follow, ticks, { exitBin: -90 }).at_offsets["30"].bin_delta, -5);
  const gap = R.postClosePath(follow, [row(1, -100), row(10, -99)]);
  assert.equal(gap.at_offsets["30"], null);
  assert.equal(R.postClosePath({ closed_at: "x" }, ticks).path.length, 0);
});

// ── isolation: nothing on the trading paths imports the tracker or its store ───────────────────
test("source guard: only index.js imports the tracker / store; the tracker imports no state, executor, RPC or swap module", () => {
  const root = new URL("..", import.meta.url).pathname;
  const files = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (["node_modules", ".git", "test", "scripts", "docs", ".experiments", ".claude"].includes(e.name)) continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p); else if (/\.(m?js|cjs)$/.test(e.name)) files.push(p);
    }
  };
  walk(root);
  const importers = files.filter((f) => /from\s+["'][./]+(db\/)?post-close-(track|store)(\.js)?["']/.test(fs.readFileSync(f, "utf8"))).map((f) => path.relative(root, f)).sort();
  assert.deepEqual(importers, ["index.js"]);
  const cfgImporters = files.filter((f) => /from\s+"[./]+post-close-track-config\.js"/.test(fs.readFileSync(f, "utf8"))).map((f) => path.relative(root, f)).sort();
  assert.deepEqual(cfgImporters, ["config.js", "post-close-track.js", "tools/executor.js"]);
  const src = fs.readFileSync(path.join(root, "post-close-track.js"), "utf8");
  const imports = [...src.matchAll(/^import .* from "([^"]+)";$/gm)].map((m) => m[1]).sort();
  assert.deepEqual(imports, ["./discovery-rate-gate.js", "./fresh-lane.js", "./http-deadline.js", "./post-close-track-config.js"]);
  const store = fs.readFileSync(path.join(root, "db/post-close-store.js"), "utf8");
  assert.deepEqual([...store.matchAll(/^import .* from "([^"]+)";$/gm)].map((m) => m[1]).sort(), ["../repo-root.js", "./pool.js", "node:fs"]);
  // the index.js wiring: own timer started in startCronJobs, stopped with the schedulers, flushed in the capture step
  const idx = fs.readFileSync(path.join(root, "index.js"), "utf8");
  assert.match(idx, /_postCloseTrackTimer = startPostCloseTrackTimer\(postCloseTracker\(\), \(\) => config\.management\.postCloseTrackPollSec\)/);
  assert.match(idx, /\["post-close track timer", \(\) => \{ if \(_postCloseTrackTimer\)/);
  assert.match(idx, /\["capture stores", \(\) => Promise\.all\(\[_freshLaneStore\?\.flush\(\), _postCloseStore\?\.flush\(\), _agentHooks\.core\(\)\?\.flush\?\.\(\)\]\), 3000\]/);
  assert.match(idx, /rateGate: _discoveryRateGate,\n[\s\S]*rateGate: _discoveryRateGate,/);
  assert.match(idx, /readExitBin: \(position, closedAtMs, opts\) => _postCloseStore\?\.readExitBin\(position, closedAtMs, opts\)/);
});
