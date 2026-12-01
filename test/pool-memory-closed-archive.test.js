// Efficiency review P1 step 2 (2026-12-01): a closed position's snapshots move from the
// pool-memory document to history_archive — after the insert succeeded, never before — and every
// reader sees what it saw: open positions' series, the pool's last 12 rows, and (archive + live)
// the full history.
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";

import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// scripts/run-tests.js gives every file a fresh data directory. Run directly (node --test), the
// stores would be the repo root's files, left over from an earlier run: take a fresh one here too.
if (!process.env.MERIDIAN_DATA_DIR) process.env.MERIDIAN_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "meridian-test-"));

const pm = await import("../pool-memory.js");
const { recordPositionSnapshot, getPoolSnapshots, recallForPool, selectArchivableSnapshots, archiveClosedPositionSnapshots,
  setOpenPositionResolver, mergeSnapshotSources, closedSnapshotTail, CLOSED_SNAPSHOT_TAIL_MIN, openStateForArchive, CLOSED_SNAPSHOT_SETTLE_MS } = pm;
const { archiveHistoryStrict, readHistoryArchive, flushHistoryArchive } = await import("../db/history-archive.js");
const { analyzePositionHealth, getPoolHealthConfig } = await import("../position-alerts.js");
const { config } = await import("../config.js");

const tick = () => new Promise((r) => setImmediate(r));
let seq = 0;
const snap = (position, pnl) => ({ position, pair: "TEST-SOL", pnl_pct: pnl, in_range: pnl % 3 !== 0, active_bin: 100 + pnl, fee_per_tvl_24h: 1 + pnl / 100, pool_tvl: 50_000 + pnl, total_value_usd: 1 });
/** Record n snapshots for a position with strictly increasing timestamps. */
function recordSeries(pool, position, n) {
  for (let i = 0; i < n; i++) {
    recordPositionSnapshot(pool, snap(position, i));
    const rows = getPoolSnapshots(pool);
    rows[rows.length - 1].ts = new Date(Date.UTC(2026, 10, 1) + (seq++) * 180_000).toISOString();
  }
}
/** A fake history_archive: inserts wait until released (or resolve at once), rows are recorded. */
function fakeArchive({ auto = true } = {}) {
  const rows = [];
  const pending = [];
  const query = (text, params) => new Promise((resolve, reject) => {
    assert.match(text, /^INSERT INTO history_archive \(store, key, item_ts, item\) VALUES /);
    const batch = [];
    for (let i = 0; i < params.length; i += 4) batch.push({ store: params[i], key: params[i + 1], item_ts: params[i + 2], item: JSON.parse(params[i + 3]) });
    const done = () => { rows.push(...batch); resolve({ rowCount: batch.length }); };
    if (auto) done(); else pending.push({ done, fail: (m) => reject(new Error(m)), size: batch.length });
  });
  return { rows, pending, deps: { usePg: () => true, query } };
}
const openSet = (open, closed) => (address) => (open.includes(address) ? true : closed.includes(address) ? false : null);

beforeEach(() => {
  config.management.poolMemoryArchiveClosedSnapshots = true;
  config.management.poolHealthWindowSize = 12;
  setOpenPositionResolver(null);
});

test("selectArchivableSnapshots: open and unknown positions stay, the pool's tail stays, the rest of closed positions goes", () => {
  const rows = [
    ...Array.from({ length: 20 }, (_, i) => ({ position: "closedA", n: i })),
    { n: "legacy-no-position" },
    ...Array.from({ length: 4 }, (_, i) => ({ position: "unknownU", n: i })),
    ...Array.from({ length: 6 }, (_, i) => ({ position: "closedB", n: i })),
    ...Array.from({ length: 5 }, (_, i) => ({ position: "openO", n: i })),
  ];
  const { keep, archive } = selectArchivableSnapshots(rows, openSet(["openO"], ["closedA", "closedB"]), 8);
  assert.equal(keep.length + archive.length, rows.length);
  assert.deepEqual(keep.slice(-8), rows.slice(-8), "the last 8 rows of the flat array are untouched");
  assert.ok(keep.filter((r) => r.position === "openO").length === 5);
  assert.ok(keep.filter((r) => r.position === "unknownU").length === 4, "a position the state does not know keeps its rows");
  assert.equal(archive.filter((r) => r.position === "closedA").length, 20);
  assert.equal(archive.filter((r) => r.position == null).length, 1, "a legacy row without a position is archived");
  assert.equal(archive.filter((r) => r.position === "closedB").length, 3, "6 closedB rows, 3 of them inside the tail of 8");
  assert.deepEqual(archive.map((r) => r.n), archive.map((r) => r.n), "order preserved");
  assert.deepEqual([...keep, ...archive].sort((a, b) => rows.indexOf(a) - rows.indexOf(b)), rows);

  assert.equal(selectArchivableSnapshots(rows, () => { throw new Error("state not ready"); }, 0).archive.length, 1, "a resolver that throws means unknown: only the legacy row goes");
  assert.deepEqual(selectArchivableSnapshots(null, () => false, 12), { keep: [], archive: [], unknown: 0 });
  assert.equal(selectArchivableSnapshots(rows, () => false, 1000).archive.length, 0, "a tail longer than the array keeps everything");
  assert.equal(closedSnapshotTail(), CLOSED_SNAPSHOT_TAIL_MIN);
  config.management.poolHealthWindowSize = 20;
  assert.equal(closedSnapshotTail(), 20, "the tail follows a larger health window");
  config.management.poolHealthWindowSize = 3;
  assert.equal(closedSnapshotTail(), 12, "and never goes below 12");
});

test("off by default paths: flag off, json backend, no resolver → nothing is touched", async () => {
  recordSeries("PoolSkip", "closedS", 30);
  const archive = fakeArchive();
  config.management.poolMemoryArchiveClosedSnapshots = false;
  setOpenPositionResolver(openSet([], ["closedS"]));
  assert.match((await archiveClosedPositionSnapshots({ deps: archive.deps })).skipped, /is off/);
  config.management.poolMemoryArchiveClosedSnapshots = true;
  assert.match((await archiveClosedPositionSnapshots({})).skipped, /json backend/);
  setOpenPositionResolver(null);
  assert.match((await archiveClosedPositionSnapshots({ deps: archive.deps })).skipped, /no open-position resolver/);
  assert.equal(getPoolSnapshots("PoolSkip").length, 30);
  assert.equal(archive.rows.length, 0);
});

test("a closed position's snapshots move to the archive; every reader sees what it saw", async () => {
  const pool = "PoolMove";
  recordSeries(pool, "closedA", 30);
  recordSeries(pool, "openB", 5);
  const before = getPoolSnapshots(pool).map((s) => structuredClone(s));
  const recallBefore = recallForPool(pool);
  const healthCfg = { ...getPoolHealthConfig(config.management), enabled: true, minAgeMinutes: 0 };
  const livePosition = { position: "openB", age_minutes: 600, fee_per_tvl_24h: 0.2 };
  const healthBefore = analyzePositionHealth({ position: livePosition, snapshots: getPoolSnapshots(pool), config: healthCfg });
  assert.ok(JSON.stringify(healthBefore).includes("yield_decay"), "the comparison below is about a real alert, not two empty lists");

  const archive = fakeArchive();
  setOpenPositionResolver(openSet(["openB"], ["closedA"]));
  const result = await archiveClosedPositionSnapshots({ pools: [pool], deps: archive.deps });
  assert.deepEqual(result, { pools: 1, archived: 23, failed: 0, kept_unknown: 0, skipped: null });

  // 35 rows; the last 12 are 7 of closedA + 5 of openB; the other 23 closedA rows are archived.
  const after = getPoolSnapshots(pool);
  assert.equal(after.length, 12);
  assert.deepEqual(after, before.slice(-12), "the pool's last 12 rows are exactly the same rows");
  assert.deepEqual(after.filter((s) => s.position === "openB"), before.filter((s) => s.position === "openB"), "the open position's series is untouched");
  assert.equal(recallForPool(pool), recallBefore, "the recall text (last 6 rows) is unchanged");
  assert.deepEqual(analyzePositionHealth({ position: livePosition, snapshots: getPoolSnapshots(pool), config: healthCfg }), healthBefore, "the health alerts (last 12 rows) are unchanged");

  assert.equal(archive.rows.length, 23);
  assert.ok(archive.rows.every((r) => r.store === "pool-snapshots" && r.key === pool));
  assert.deepEqual(archive.rows.map((r) => r.item), before.slice(0, 23));
  assert.deepEqual(archive.rows.map((r) => r.item_ts), before.slice(0, 23).map((s) => s.ts));

  // Old versus new for history readers: archive + live gives back every position's full series.
  const merged = mergeSnapshotSources(archive.rows.map((r) => r.item), getPoolSnapshots(pool));
  assert.deepEqual(merged, before);

  // On disk too (the json document of this test run), and a second run finds nothing to do.
  const onDisk = JSON.parse(fs.readFileSync(`${process.env.MERIDIAN_DATA_DIR}/pool-memory.json`, "utf8"));
  assert.equal(onDisk[pool].snapshots.length, 12);
  assert.deepEqual(await archiveClosedPositionSnapshots({ pools: [pool], deps: archive.deps }), { pools: 0, archived: 0, failed: 0, kept_unknown: 0, skipped: null });
  assert.equal(archive.rows.length, 23);
});

test("a failed insert removes nothing", async () => {
  const pool = "PoolFail";
  recordSeries(pool, "closedF", 40);
  const before = getPoolSnapshots(pool).map((s) => structuredClone(s));
  const archive = fakeArchive({ auto: false });
  setOpenPositionResolver(openSet([], ["closedF"]));
  const run = archiveClosedPositionSnapshots({ pools: [pool], deps: archive.deps });
  await tick(); await tick();
  assert.equal(archive.pending.length, 1);
  assert.equal(getPoolSnapshots(pool).length, 40, "nothing is removed while the insert is in flight");
  archive.pending[0].fail("connection reset");
  assert.deepEqual(await run, { pools: 0, archived: 0, failed: 1, kept_unknown: 0, skipped: null });
  assert.deepEqual(getPoolSnapshots(pool), before);
  assert.equal(archive.rows.length, 0);

  // The next run, with a working table, moves them.
  const ok = fakeArchive();
  assert.equal((await archiveClosedPositionSnapshots({ pools: [pool], deps: ok.deps })).archived, 28);
  assert.equal(getPoolSnapshots(pool).length, 12);
});

test("rows recorded while the insert is in flight stay; only the archived rows leave", async () => {
  const pool = "PoolRace";
  recordSeries(pool, "closedR", 30);
  const archive = fakeArchive({ auto: false });
  setOpenPositionResolver(openSet(["newN"], ["closedR"]));
  const run = archiveClosedPositionSnapshots({ pools: [pool], deps: archive.deps });
  await tick(); await tick();
  recordSeries(pool, "newN", 3); // a management cycle records while the insert is pending
  archive.pending[0].done();
  const result = await run;
  assert.equal(result.archived, 18);
  const after = getPoolSnapshots(pool);
  assert.equal(after.filter((s) => s.position === "newN").length, 3);
  assert.equal(after.filter((s) => s.position === "closedR").length, 12, "the 12 rows that were the tail when the move started");
  assert.equal(after.length, 15);
});

test("several pools: one run, every pool handled, a failing pool does not stop the others", async () => {
  recordSeries("PoolM1", "c1", 20);
  recordSeries("PoolM2", "c2", 25);
  recordSeries("PoolM3", "o3", 30); // open: untouched
  const rows = [];
  const deps = { usePg: () => true, query: (text, params) => {
    if (params[1] === "PoolM2") return Promise.reject(new Error("row too big"));
    for (let i = 0; i < params.length; i += 4) rows.push(params[i + 1]);
    return Promise.resolve({});
  } };
  setOpenPositionResolver(openSet(["o3", "openB", "newN"], ["c1", "c2", "closedA", "closedF", "closedR", "closedS"]));
  const result = await archiveClosedPositionSnapshots({ deps });
  assert.equal(result.failed, 1);
  assert.equal(getPoolSnapshots("PoolM1").length, 12);
  assert.equal(getPoolSnapshots("PoolM2").length, 25, "the pool whose insert failed keeps everything");
  assert.equal(getPoolSnapshots("PoolM3").length, 30);
  assert.equal(rows.filter((k) => k === "PoolM1").length, 8);
  assert.ok(result.pools >= 1);
});

test("mergeSnapshotSources: duplicates between archive and live appear once, in time order", () => {
  const a = [{ position: "P", ts: "2026-11-01T00:00:00.000Z", v: 1 }, { position: "P", ts: "2026-11-01T00:03:00.000Z", v: 2 }];
  const live = [{ position: "P", ts: "2026-11-01T00:03:00.000Z", v: 2 }, { position: "Q", ts: "2026-11-01T00:01:00.000Z", v: 9 }, { position: "P", ts: "2026-11-01T00:06:00.000Z", v: 3 }];
  assert.deepEqual(mergeSnapshotSources(a, live).map((s) => s.v), [1, 9, 2, 3]);
  assert.deepEqual(mergeSnapshotSources(null, undefined), []);
  assert.deepEqual(mergeSnapshotSources([{ v: "no ts 1" }, { v: "no ts 2" }], [null, 3]).map((s) => s.v), ["no ts 1", "no ts 2"], "rows without a timestamp are never treated as duplicates");
});

test("wiring: a close schedules the move, startup registers the resolver, the key defaults to off", () => {
  const read = (rel) => fs.readFileSync(new URL(rel, import.meta.url), "utf8");
  const src = read("../pool-memory.js");
  const deploy = src.slice(src.indexOf("export function recordPoolDeploy("), src.indexOf("// ─── Closed positions' snapshots"));
  assert.match(deploy, /save\(db\);[\s\S]*scheduleClosedSnapshotArchive\(poolAddress\);/);
  assert.match(read("../index.js"), /setOpenPositionResolver\(\(address\) => openStateForArchive\(peekTrackedPosition\(address\)\)\);/); // read-only lookup (P2: no persistence mark)
  assert.match(read("../config.js"), /poolMemoryArchiveClosedSnapshots: u\.poolMemoryArchiveClosedSnapshots \?\? false,/);
  assert.match(read("../scripts/replay/extract.js"), /mergeSnapshotSources\(archivedByPool\.get\(pool\) \|\| \[\], getPoolSnapshots\(pool\) \|\| \[\]\)/);
});

test("openStateForArchive: a position closed less than 30 min ago is unknown (it may be resurrected), so its rows stay", async () => {
  const now = Date.parse("2026-12-01T10:00:00Z");
  const iso = (msAgo) => new Date(now - msAgo).toISOString();
  assert.equal(CLOSED_SNAPSHOT_SETTLE_MS, 30 * 60_000);
  assert.equal(openStateForArchive(null, now), null);
  assert.equal(openStateForArchive({ closed: false }, now), true);
  assert.equal(openStateForArchive({}, now), true);
  assert.equal(openStateForArchive({ closed: true, closed_at: iso(60_000) }, now), null);
  assert.equal(openStateForArchive({ closed: true, closed_at: iso(CLOSED_SNAPSHOT_SETTLE_MS - 1) }, now), null);
  assert.equal(openStateForArchive({ closed: true, closed_at: iso(CLOSED_SNAPSHOT_SETTLE_MS) }, now), false);
  assert.equal(openStateForArchive({ closed: true, closed_at: null }, now), null, "no readable close time: unknown");
  assert.equal(openStateForArchive({ closed: true, closed_at: "garbage" }, now), null);
  assert.equal(openStateForArchive({ closed: true, closed_at: iso(-3_600_000) }, now), null, "a close time in the future: unknown");

  // A wrongly closed position (closed a minute ago) keeps every row; once resurrected it is open.
  const pool = "PoolResurrect";
  recordSeries(pool, "flaky", 30);
  recordSeries(pool, "other", 14);
  const archive = fakeArchive();
  const tracked = { flaky: { closed: true, closed_at: new Date(Date.now() - 60_000).toISOString() }, other: { closed: false } };
  setOpenPositionResolver((a) => openStateForArchive(tracked[a]));
  const r = await archiveClosedPositionSnapshots({ pools: [pool], deps: archive.deps });
  assert.deepEqual(r, { pools: 0, archived: 0, failed: 0, kept_unknown: 30, skipped: null });
  assert.equal(getPoolSnapshots(pool).filter((s) => s.position === "flaky").length, 30);
  assert.equal(archive.rows.length, 0);
});

test("selectArchivableSnapshots: a tail that is not a number >= 0 keeps everything", () => {
  const rows = Array.from({ length: 20 }, (_, i) => ({ position: "closedA", n: i }));
  for (const tail of [NaN, "x", -1, Infinity, {}]) {
    const { keep, archive } = selectArchivableSnapshots(rows, () => false, tail);
    assert.equal(archive.length, 0, `tail ${String(tail)}`);
    assert.deepEqual(keep, rows);
  }
  assert.equal(selectArchivableSnapshots(rows, () => false, 0).archive.length, 20, "an explicit 0 keeps no tail");
});

test("archiveHistoryStrict: batches of 200 with placeholders restarting per batch; a failed batch rejects and the chain goes on", async () => {
  const calls = [];
  let failOn = null;
  const query = async (text, params) => {
    calls.push({ text, params });
    if (failOn === calls.length) throw new Error("connection reset");
    return { rowCount: params.length / 4 };
  };
  const deps = { usePg: () => true, query };
  const items = Array.from({ length: 450 }, (_, i) => ({ position: "p", ts: new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString(), n: i }));

  assert.equal(await archiveHistoryStrict("pool-snapshots", items, { key: "PoolX", tsField: "ts" }, deps), 450);
  assert.deepEqual(calls.map((c) => c.params.length), [800, 800, 200]);
  for (const c of calls) {
    const n = c.params.length / 4;
    const marks = [...c.text.matchAll(/\$(\d+)/g)].map((m) => Number(m[1]));
    assert.deepEqual(marks, Array.from({ length: n * 4 }, (_, i) => i + 1), "placeholders run $1..$4n in order");
    assert.equal((c.text.match(/::jsonb\)/g) || []).length, n);
    for (let i = 0; i < c.params.length; i += 4) assert.deepEqual([c.params[i], c.params[i + 1]], ["pool-snapshots", "PoolX"]);
  }
  assert.deepEqual(calls.flatMap((c) => c.params.filter((_, i) => i % 4 === 3).map((j) => JSON.parse(j).n)), items.map((x) => x.n), "every item once, in order");
  assert.equal(calls[0].params[2], items[0].ts);

  // The second batch fails: the caller is told, the first batch is already in the table.
  calls.length = 0; failOn = 2;
  await assert.rejects(() => archiveHistoryStrict("pool-snapshots", items, { key: "PoolX" }, deps), /connection reset/);
  assert.equal(calls.length, 2, "nothing after the failed batch");
  // The shared chain did not stay rejected: the next call runs, in order after the failed one.
  calls.length = 0; failOn = null;
  assert.equal(await archiveHistoryStrict("pool-snapshots", items.slice(0, 3), { key: "PoolY" }, deps), 3);
  assert.equal(calls.length, 1);
  await flushHistoryArchive();

  // No table, nothing to insert.
  calls.length = 0;
  assert.equal(await archiveHistoryStrict("pool-snapshots", items, { key: "PoolX" }, { usePg: () => false, query }), 0);
  assert.equal(await archiveHistoryStrict("pool-snapshots", [], { key: "PoolX" }, deps), 0);
  assert.equal(await archiveHistoryStrict("pool-snapshots", [null, undefined], { key: "PoolX" }, deps), 0);
  assert.equal(calls.length, 0);
});

test("a partly failed insert keeps every row; the retry archives all of them again and readers still see each row once", async () => {
  const pool = "PoolPartial";
  for (let i = 0; i < 6; i++) recordSeries(pool, `closed${i}`, 48); // 288 rows: two insert batches
  const before = getPoolSnapshots(pool).map((s) => structuredClone(s));
  const table = [];
  let call = 0;
  const query = async (_text, params) => {
    call++;
    const batch = [];
    for (let i = 0; i < params.length; i += 4) batch.push(JSON.parse(params[i + 3]));
    if (call === 2) throw new Error("statement timeout");
    table.push(...batch);
    return { rowCount: batch.length };
  };
  setOpenPositionResolver(() => false);
  const first = await archiveClosedPositionSnapshots({ pools: [pool], deps: { usePg: () => true, query } });
  assert.equal(first.failed, 1);
  assert.equal(first.archived, 0);
  assert.equal(getPoolSnapshots(pool).length, 288, "nothing left the document");
  assert.equal(table.length, 200, "the first batch is in the table");

  const second = await archiveClosedPositionSnapshots({ pools: [pool], deps: { usePg: () => true, query } });
  assert.equal(second.archived, 276);
  assert.equal(getPoolSnapshots(pool).length, 12);
  assert.equal(table.length, 476, "200 rows are in the table twice");
  assert.deepEqual(mergeSnapshotSources(table, getPoolSnapshots(pool)), before, "merged history has every row once");
});

test("readHistoryArchive: one key, a list of keys, the whole store; json reads nothing", async () => {
  const calls = [];
  const query = async (text, params) => { calls.push({ text, params }); return { rows: [{ key: "A", item_ts: null, item: { n: 1 } }] }; };
  const deps = { usePg: () => true, query };
  assert.equal((await readHistoryArchive("pool-snapshots", {}, deps)).length, 1);
  assert.deepEqual(calls.pop().params, ["pool-snapshots"]);
  await readHistoryArchive("pool-snapshots", { key: "A" }, deps);
  assert.deepEqual(calls.pop().params, ["pool-snapshots", "A"]);
  await readHistoryArchive("pool-snapshots", { keys: ["A", "B", "A", "", null] }, deps);
  const last = calls.pop();
  assert.match(last.text, /key = ANY\(\$2::text\[\]\)/);
  assert.deepEqual(last.params, ["pool-snapshots", ["A", "B"]]);
  assert.deepEqual(await readHistoryArchive("pool-snapshots", { keys: [] }, deps), [], "an empty list reads nothing, not the whole store");
  assert.equal(calls.length, 0);
  assert.deepEqual(await readHistoryArchive("pool-snapshots", {}, { usePg: () => false, query }), []);
});
