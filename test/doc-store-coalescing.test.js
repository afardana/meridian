// Efficiency review P1 (2026-12-01): the pg document store keeps only the latest pending write.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { makeDocStore, docStoreStats, registerDocStorePreFlush, flushAllDocStores } from "../db/doc-store.js";

const tick = () => new Promise((r) => setImmediate(r));

/** A fake kv_store: every upsert waits until released; records what was written, in order. */
function fakePg({ initial = null } = {}) {
  const writes = [];   // { key, json, release, fail }
  const reads = [];
  const query = (text, params) => {
    if (/^SELECT/i.test(text)) {
      reads.push(params[0]);
      return Promise.resolve({ rows: initial == null ? [] : [{ doc: structuredClone(initial) }] });
    }
    return new Promise((resolve, reject) => {
      writes.push({ key: params[0], json: params[1], release: () => resolve({ rowCount: 1 }), fail: (m) => reject(new Error(m)) });
    });
  };
  return { query, writes, reads };
}
const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "docstore-")), "doc.json");

test("pg: one set = one upsert of the document", async () => {
  const pg = fakePg({ initial: { a: 1 } });
  const s = makeDocStore("t-one", tmp(), () => ({}), { usePg: () => true, query: pg.query });
  assert.throws(() => s.get(), /not initialised/);
  await s.init();
  assert.deepEqual(s.get(), { a: 1 });
  const doc = s.get();
  doc.b = 2;
  s.set(doc);
  await tick();
  assert.equal(pg.writes.length, 1);
  assert.equal(pg.writes[0].key, "t-one");
  assert.deepEqual(JSON.parse(pg.writes[0].json), { a: 1, b: 2 });
  pg.writes[0].release();
  await s.flush();
  assert.deepEqual(s.stats(), { sets: 1, writes: 1, coalesced: 0, bytes: pg.writes[0].json.length, failures: 0 });
});

test("pg: a burst of sets in one turn is one upsert carrying the last state", async () => {
  const pg = fakePg();
  const s = makeDocStore("t-burst", tmp(), () => ({ n: 0 }), { usePg: () => true, query: pg.query });
  await s.init();
  const doc = s.get();
  for (let i = 1; i <= 5; i++) { doc.n = i; s.set(doc); }
  await tick();
  assert.equal(pg.writes.length, 1);
  assert.deepEqual(JSON.parse(pg.writes[0].json), { n: 5 });
  pg.writes[0].release();
  await s.flush();
  assert.equal(s.stats().sets, 5);
  assert.equal(s.stats().writes, 1);
  assert.equal(s.stats().coalesced, 4);
});

test("pg: sets that arrive while a write is in flight become ONE following write with the final state", async () => {
  const pg = fakePg();
  const s = makeDocStore("t-flight", tmp(), () => ({ items: [] }), { usePg: () => true, query: pg.query });
  await s.init();
  const doc = s.get();
  doc.items.push("p1");
  s.set(doc);
  await tick();
  assert.equal(pg.writes.length, 1, "first write in flight");
  for (const p of ["p2", "p3", "p4"]) { doc.items.push(p); s.set(doc); await tick(); }
  assert.equal(pg.writes.length, 1, "nothing else is sent while it is in flight");
  pg.writes[0].release();
  await tick(); await tick();
  assert.equal(pg.writes.length, 2, "exactly one follow-up write");
  assert.deepEqual(JSON.parse(pg.writes[0].json), { items: ["p1"] });
  assert.deepEqual(JSON.parse(pg.writes[1].json), { items: ["p1", "p2", "p3", "p4"] });
  pg.writes[1].release();
  await s.flush();
  await tick();
  assert.equal(pg.writes.length, 2);
  assert.equal(s.stats().writes, 2);
  assert.equal(s.stats().coalesced, 2);
});

test("pg: the last value set is always written, whatever the interleaving", async () => {
  const pg = fakePg();
  const s = makeDocStore("t-last", tmp(), () => ({}), { usePg: () => true, query: pg.query });
  await s.init();
  let released = 0;
  const releaseAll = async () => { while (released < pg.writes.length) { pg.writes[released++].release(); await tick(); await tick(); } };
  for (let round = 0; round < 20; round++) {
    s.set({ round, payload: "x".repeat(round) });   // a NEW object every time, as some stores do
    if (round % 3 === 0) await tick();
    if (round % 7 === 0) await releaseAll();
  }
  await releaseAll();
  await s.flush();
  assert.deepEqual(JSON.parse(pg.writes.at(-1).json), { round: 19, payload: "x".repeat(19) });
  assert.ok(pg.writes.length < 20, `fewer writes (${pg.writes.length}) than sets`);
  const rounds = pg.writes.map((w) => JSON.parse(w.json).round);
  assert.deepEqual(rounds, [...rounds].sort((a, b) => a - b), "writes never go back in time");
});

test("pg: flush waits for the queued write too", async () => {
  const pg = fakePg();
  const s = makeDocStore("t-flush", tmp(), () => ({}), { usePg: () => true, query: pg.query });
  await s.init();
  s.set({ v: 1 });
  await tick();
  s.set({ v: 2 });
  let flushed = false;
  const f = s.flush().then(() => { flushed = true; });
  pg.writes[0].release();
  await tick(); await tick();
  assert.equal(flushed, false, "the follow-up write is still pending");
  assert.equal(pg.writes.length, 2);
  pg.writes[1].release();
  await f;
  assert.equal(flushed, true);
  assert.deepEqual(JSON.parse(pg.writes[1].json), { v: 2 });
});

test("pg: a failed write is logged, counted, and the next set writes again", async () => {
  const pg = fakePg();
  const s = makeDocStore("t-fail", tmp(), () => ({}), { usePg: () => true, query: pg.query });
  await s.init();
  const realError = console.error;
  const logged = [];
  console.error = (...a) => logged.push(a.join(" "));
  try {
    s.set({ v: 1 });
    await tick();
    pg.writes[0].fail("connection reset");
    await s.flush();
    assert.equal(s.stats().failures, 1);
    assert.match(logged[0], /failed to persist kv_store "t-fail".*connection reset/);
    s.set({ v: 2 });
    await tick();
    assert.equal(pg.writes.length, 2);
    pg.writes[1].release();
    await s.flush();
    assert.deepEqual(JSON.parse(pg.writes[1].json), { v: 2 });

    // A document that cannot be serialised is reported the same way and does not wedge the store.
    const circular = {}; circular.self = circular;
    s.set(circular);
    await s.flush();
    assert.equal(s.stats().failures, 2);
    s.set({ v: 3 });
    await tick();
    pg.writes.at(-1).release();
    await s.flush();
    assert.deepEqual(JSON.parse(pg.writes.at(-1).json), { v: 3 });
  } finally {
    console.error = realError;
  }
});

test("stage() replaces the cached document without writing; the next set writes it", async () => {
  const pg = fakePg();
  const s = makeDocStore("t-stage", tmp(), () => ({}), { usePg: () => true, query: pg.query });
  await s.init();
  s.stage({ staged: true });
  await tick();
  assert.equal(pg.writes.length, 0);
  assert.deepEqual(s.get(), { staged: true });
  s.set(s.get());
  await tick();
  assert.deepEqual(JSON.parse(pg.writes[0].json), { staged: true });
  pg.writes[0].release();
  await s.flush();
});

test("json backend: unchanged — every set writes the file at once, pretty-printed", () => {
  const file = tmp();
  const s = makeDocStore("t-json", file, () => ({ fresh: true }), { usePg: () => false });
  assert.deepEqual(s.get(), { fresh: true }, "lazy load with the empty value");
  s.set({ a: 1 });
  assert.equal(fs.readFileSync(file, "utf8"), JSON.stringify({ a: 1 }, null, 2));
  s.set({ a: 2 });
  assert.equal(fs.readFileSync(file, "utf8"), JSON.stringify({ a: 2 }, null, 2));
  assert.equal(s.stats().writes, 2);
  assert.equal(s.stats().coalesced, 0);
  assert.ok(!fs.existsSync(`${file}.tmp`));
  s.stage({ a: 3 });
  assert.equal(fs.readFileSync(file, "utf8"), JSON.stringify({ a: 2 }, null, 2), "stage does not write");
  const again = makeDocStore("t-json-2", file, () => ({}), { usePg: () => false });
  assert.deepEqual(again.get(), { a: 2 });
  assert.ok(docStoreStats()["t-json"].sets >= 2);
});

test("pg: a write that fails while a follow-up is queued does not cause a third write", async () => {
  const pg = fakePg();
  const s = makeDocStore("t-fail-queued", tmp(), () => ({}), { usePg: () => true, query: pg.query });
  await s.init();
  const realError = console.error;
  console.error = () => {};
  try {
    s.set({ v: 1 });
    await tick();
    s.set({ v: 2 });               // queued behind the in-flight write
    pg.writes[0].fail("deadlock");
    await tick(); await tick();
    assert.equal(pg.writes.length, 2, "the follow-up started");
    s.set({ v: 3 });               // arrives while the follow-up is in flight: one more write, as always
    pg.writes[1].release();
    await tick(); await tick();
    assert.equal(pg.writes.length, 3);
    pg.writes[2].release();
    await s.flush();
    assert.deepEqual(pg.writes.map((w) => JSON.parse(w.json).v), [1, 2, 3]);
    assert.equal(s.stats().failures, 1);

    // The failure itself: a set() between the failure and the queued write's start is absorbed.
    const t = makeDocStore("t-fail-absorb", tmp(), () => ({}), { usePg: () => true, query: pg.query });
    await t.init();
    const base = pg.writes.length;
    t.set({ v: 1 });
    await tick();
    t.set({ v: 2 });
    t.set({ v: 3 });
    pg.writes[base].fail("deadlock");
    await tick(); await tick();
    assert.equal(pg.writes.length, base + 2);
    assert.equal(JSON.parse(pg.writes[base + 1].json).v, 3);
    pg.writes[base + 1].release();
    await t.flush();
    await tick();
    assert.equal(pg.writes.length, base + 2, "no redundant third write");
  } finally {
    console.error = realError;
  }
});

test("flushAllDocStores runs the registered pre-flush hooks first, and survives a hook that throws", async () => {
  const pg = fakePg();
  const s = makeDocStore("t-preflush", tmp(), () => ({}), { usePg: () => true, query: pg.query });
  await s.init();
  let held = { late: true };
  registerDocStorePreFlush(() => { throw new Error("broken hook"); });
  registerDocStorePreFlush(() => { if (held) { s.set(held); held = null; } });
  const done = flushAllDocStores();
  await tick();
  const mine = pg.writes.filter((w) => w.key === "t-preflush");
  assert.equal(mine.length, 1, "the hook handed its held change to the store before the flush waited");
  for (const w of pg.writes) w.release();
  await done;
  assert.deepEqual(JSON.parse(mine[0].json), { late: true });
});
