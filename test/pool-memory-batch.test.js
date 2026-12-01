// Efficiency review P1 (2026-12-01): the management cycle writes pool-memory once, not once
// per open position, and the batched result is the same document.
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const { recordPositionSnapshot, getPoolSnapshots, addPoolNote, withPoolMemoryBatch, poolMemoryBatchState, POOL_MEMORY_BATCH_MAX_OPEN_MS } = await import("../pool-memory.js");

const writes = () => poolMemoryBatchState().store.writes;
const snap = (position, i) => ({ position, pair: "TEST-SOL", pnl_pct: i, in_range: true, active_bin: 100 + i, lower_bin: 50, upper_bin: 150, total_value_usd: 1 + i / 10, pool_tvl: 50_000 });
const stripTs = (rows) => rows.map(({ ts, ...rest }) => rest);

test("outside a batch every snapshot writes the document (the old behaviour)", () => {
  const before = writes();
  recordPositionSnapshot("PoolOld1", snap("PosA", 1));
  recordPositionSnapshot("PoolOld2", snap("PosB", 1));
  recordPositionSnapshot("PoolOld3", snap("PosC", 1));
  assert.equal(writes() - before, 3);
});

test("inside a batch N snapshots are ONE write, and readers see each change at once", async () => {
  const before = writes();
  const seen = [];
  const result = await withPoolMemoryBatch(async () => Promise.all(["PosA", "PosB", "PosC", "PosD"].map(async (pos, i) => {
    await new Promise((r) => setTimeout(r, 5 * (i + 1))); // the per-position pool-detail request
    recordPositionSnapshot(`PoolBatch${i}`, snap(pos, i));
    seen.push(getPoolSnapshots(`PoolBatch${i}`).length);
    assert.equal(poolMemoryBatchState().depth, 1);
    return pos;
  })));
  assert.deepEqual(result, ["PosA", "PosB", "PosC", "PosD"]);
  assert.deepEqual(seen, [1, 1, 1, 1], "each snapshot was readable right after it was recorded");
  assert.equal(writes() - before, 1, "one write for the whole batch");
  assert.deepEqual(poolMemoryBatchState().depth, 0);
  assert.equal(poolMemoryBatchState().dirty, false);
});

test("batched and unbatched recording produce the same document", async () => {
  const positions = ["P1", "P2", "P3"];
  for (let round = 0; round < 60; round++) { // past the 48-per-position cap
    for (const p of positions) recordPositionSnapshot("PoolPlain", snap(p, round));
  }
  for (let round = 0; round < 60; round++) {
    await withPoolMemoryBatch(async () => { for (const p of positions) recordPositionSnapshot("PoolBatched", snap(p, round)); });
  }
  const plain = getPoolSnapshots("PoolPlain");
  const batched = getPoolSnapshots("PoolBatched");
  assert.equal(plain.length, 3 * 48);
  assert.equal(batched.length, plain.length);
  // Per position the series is identical. (Across positions of ONE pool the flat order follows
  // `ts`; snapshots recorded in the same millisecond keep bucket order, so the interleaving of
  // two positions of the same pool is not compared.)
  for (const p of positions) {
    const a = stripTs(plain.filter((x) => x.position === p));
    const b = stripTs(batched.filter((x) => x.position === p));
    assert.equal(a.length, 48);
    assert.deepEqual(b, a, p);
    assert.deepEqual(a.map((x) => x.pnl_pct), Array.from({ length: 48 }, (_, i) => i + 12), "the last 48 of 60, in order");
  }
  const onDisk = JSON.parse(fs.readFileSync(poolMemoryFile(), "utf8"));
  const { snapshots: _a, ...plainEntry } = onDisk.PoolPlain;
  const { snapshots: _b, ...batchedEntry } = onDisk.PoolBatched;
  assert.deepEqual(batchedEntry, plainEntry, "every other field of the pool entry is the same");
  assert.equal(onDisk.PoolBatched.snapshots.length, 3 * 48, "and the batched document on disk is complete");
});

test("the batch is written to disk when it ends, and what is on disk is the whole document", async () => {
  const file = poolMemoryFile();
  await withPoolMemoryBatch(async () => {
    recordPositionSnapshot("PoolDisk", snap("PosDisk", 7));
    const onDisk = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(onDisk.PoolDisk, undefined, "not written while the batch is open");
  });
  const onDisk = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(onDisk.PoolDisk.snapshots.length, 1);
  assert.equal(onDisk.PoolDisk.snapshots[0].pnl_pct, 7);
  assert.ok(onDisk.PoolOld1 && onDisk.PoolBatch0 && onDisk.PoolPlain, "earlier pools are all there");
});

test("a batch that throws still writes what was recorded and closes", async () => {
  const before = writes();
  await assert.rejects(withPoolMemoryBatch(async () => {
    recordPositionSnapshot("PoolThrow", snap("PosT", 1));
    throw new Error("pool detail failed");
  }), /pool detail failed/);
  assert.equal(writes() - before, 1);
  assert.equal(poolMemoryBatchState().depth, 0);
  assert.equal(getPoolSnapshots("PoolThrow").length, 1);
  recordPositionSnapshot("PoolThrow", snap("PosT", 2));
  assert.equal(writes() - before, 2, "after the batch, saves are immediate again");
});

test("nested batches write once, when the outermost ends; an empty batch writes nothing", async () => {
  const before = writes();
  await withPoolMemoryBatch(async () => {
    recordPositionSnapshot("PoolNest", snap("PosN", 1));
    await withPoolMemoryBatch(async () => {
      recordPositionSnapshot("PoolNest", snap("PosN", 2));
      assert.equal(poolMemoryBatchState().depth, 2);
    });
    assert.equal(writes() - before, 0, "the inner batch did not write");
    recordPositionSnapshot("PoolNest", snap("PosN", 3));
  });
  assert.equal(writes() - before, 1);
  await withPoolMemoryBatch(async () => { getPoolSnapshots("PoolNest"); });
  assert.equal(writes() - before, 1, "nothing changed, nothing written");
});

test("other writers that run while a batch is open are held with it and written at its end", async () => {
  const before = writes();
  await withPoolMemoryBatch(async () => {
    recordPositionSnapshot("PoolOther", snap("PosO", 1));
    addPoolNote({ pool_address: "PoolOther", note: "written from another code path during the batch" });
    assert.equal(writes() - before, 0);
  });
  assert.equal(writes() - before, 1);
  const onDisk = JSON.parse(fs.readFileSync(poolMemoryFile(), "utf8"));
  assert.equal(onDisk.PoolOther.notes.length, 1);
});

test("a batch that stays open is written anyway after the limit", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const before = writes();
  let release;
  const stalled = withPoolMemoryBatch(() => new Promise((r) => { release = r; }));
  recordPositionSnapshot("PoolStall", snap("PosS", 1));
  assert.equal(writes() - before, 0);
  t.mock.timers.tick(POOL_MEMORY_BATCH_MAX_OPEN_MS - 1);
  assert.equal(writes() - before, 0);
  t.mock.timers.tick(1);
  assert.equal(writes() - before, 1, "written although the batch is still open");
  assert.equal(poolMemoryBatchState().depth, 1);
  recordPositionSnapshot("PoolStall", snap("PosS", 2));
  t.mock.timers.tick(POOL_MEMORY_BATCH_MAX_OPEN_MS);
  assert.equal(writes() - before, 2);
  release();
  await stalled;
  assert.equal(writes() - before, 2, "nothing new at the end, so no third write");
  assert.equal(poolMemoryBatchState().depth, 0);
});

test("a shutdown flush writes the changes of a batch that is still open", async () => {
  const { flushAllDocStores } = await import("../db/doc-store.js");
  const before = writes();
  let release;
  const open = withPoolMemoryBatch(() => new Promise((r) => { release = r; }));
  recordPositionSnapshot("PoolShutdown", snap("PosX", 1));
  assert.equal(writes() - before, 0);
  await flushAllDocStores();           // what SIGTERM does
  assert.equal(writes() - before, 1, "written by the flush, although the batch has not ended");
  const onDisk = JSON.parse(fs.readFileSync(poolMemoryFile(), "utf8"));
  assert.equal(onDisk.PoolShutdown.snapshots.length, 1);
  release();
  await open;
  assert.equal(writes() - before, 1, "nothing left to write at the end");
});

test("wiring: the management cycle records its snapshots inside the batch", () => {
  const index = fs.readFileSync(new URL("../index.js", import.meta.url), "utf8");
  const cycle = index.slice(index.indexOf("export async function runManagementCycle("), index.indexOf("// PVP rival check for open positions"));
  assert.ok(cycle.length > 1000);
  const open = cycle.indexOf("await withPoolMemoryBatch(() => Promise.all(positions.map(async (p) => {");
  const record = cycle.indexOf("recordPositionSnapshot(p.pool, enriched);");
  const close = cycle.indexOf("})));");
  assert.ok(open > 0 && record > open && close > record, "recordPositionSnapshot sits inside withPoolMemoryBatch");
});

function poolMemoryFile() {
  const dir = process.env.MERIDIAN_DATA_DIR;
  assert.ok(dir, "the test runner gives every test file its own data directory");
  return `${dir}/pool-memory.json`;
}
