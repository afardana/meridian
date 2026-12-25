process.env.OPENAI_API_KEY = "mock-key";
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";

import { test, mock, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { EventEmitter } from "node:events";
import { Keypair } from "@solana/web3.js";
import { createSyncScheduler, diffPoolSets, sameSet } from "../socket-sync.js";

const state = await import("../state.js");
await state.ensureStateInitialized();
const sock = await import("../tools/socket-monitor.js");

const flush = async () => { for (let i = 0; i < 12; i++) await new Promise((r) => setImmediate(r)); };
// Advance mocked time in steps of at most 1 s, letting microtasks run between steps.
const advance = async (ms) => { while (ms > 0) { const step = Math.min(1_000, ms); mock.timers.tick(step); ms -= step; await flush(); } };
const newPool = () => Keypair.generate().publicKey.toBase58();
const newPos = () => Keypair.generate().publicKey.toBase58();

function makeConn({ connected = true } = {}) {
  const ws = new EventEmitter();
  ws.removeListener = ws.off.bind(ws);
  Object.assign(ws, { reconnect: true, reconnect_interval: 1000, current_reconnects: 0, max_reconnects: Infinity });
  const calls = { sub: [], unsub: [] };
  let id = 100;
  const conn = {
    _rpcWebSocket: ws,
    _rpcWebSocketConnected: connected,
    onAccountChange: (pk) => { const i = ++id; calls.sub.push({ pool: pk.toBase58(), id: i }); return i; },
    removeAccountChangeListener: async (i) => { calls.unsub.push(i); },
    onProgramAccountChange: () => 7,
    removeProgramAccountChangeListener: async () => {},
  };
  return { conn, ws, calls };
}

afterEach(async () => {
  mock.timers.reset();
  await sock.stopSocketMonitor();
  sock._setPoolGraceMsForTests();
});
const enableClock = () => mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: REAL_NOW });
const REAL_NOW = Date.now();

const open = (pool, extra = {}) => {
  const position = newPos();
  state.trackPosition({ position, pool, pool_name: "T-SOL", strategy: "spot", amount_sol: 1, initial_value_usd: 1, bin_range: { min: 0, max: 60 }, active_bin: 30, ...extra });
  return position;
};
const adopt = (pool) => {
  const position = newPos();
  const ok = state.adoptOrphanPosition({ position, pool, pair: "ADOPT-SOL", lower_bin: 0, upper_bin: 60, active_bin: 30, bin_step: 80, age_minutes: 1 }, { reason: "poller" });
  assert.equal(ok, true);
  return position;
};

test("adopting a position in a new pool subscribes it once within the short debounce; a second position in the same pool does not subscribe again; the last close unsubscribes only after the grace", async () => {
  enableClock();
  const { conn, calls } = makeConn();
  sock._setCoderForTests({ accounts: { decode: () => ({ activeId: 1 }) } });
  await sock.startSocketMonitor(conn, { walletAddress: null });
  const pool = newPool();
  const p1 = adopt(pool);
  assert.equal(calls.sub.length, 0, "nothing awaited: the sync is scheduled, not run");
  mock.timers.tick(249);
  await flush();
  assert.equal(calls.sub.length, 0, "inside the (gained-pool) debounce");
  mock.timers.tick(2);
  await flush();
  assert.deepEqual(calls.sub.map((c) => c.pool), [pool]);
  // a second position in the same pool: the pool set is unchanged, nothing is requested
  const before = sock._socketSyncSchedulerForTests().stats.requests;
  const p2 = open(pool);
  mock.timers.tick(5_000);
  await flush();
  assert.equal(sock._socketSyncSchedulerForTests().stats.requests, before);
  assert.equal(calls.sub.length, 1);
  // close one of the two: still one open position in the pool → no unsubscribe
  state.recordClose(p1, "test");
  mock.timers.tick(5_000);
  await flush();
  assert.equal(calls.unsub.length, 0);
  // close the last one: held for the grace, then exactly one unsubscribe with the id the subscribe returned
  state.recordClose(p2, "test");
  assert.equal(calls.unsub.length, 0, "the close itself awaits nothing");
  mock.timers.tick(2_000);
  await flush();
  assert.equal(calls.unsub.length, 0, "inside the grace: still subscribed");
  assert.deepEqual([...sock._subscribedPoolsForTests()], [pool]);
  await advance(sock.POOL_UNSUBSCRIBE_GRACE_MS - 2_000 + 60_000 + 1_600); // grace over + one backstop + debounce
  assert.deepEqual(calls.unsub, [calls.sub[0].id]);
  assert.equal(sock._subscribedPoolsForTests().size, 0);
});

test("every way a position becomes open or closed reaches the hook (deploy, adopt B, resurrect A, close variants)", async () => {
  mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  sock._setPoolGraceMsForTests(0); // this test checks the hook, not the grace
  const { conn, calls } = makeConn();
  sock._setCoderForTests({ accounts: { decode: () => ({ activeId: 1 }) } });
  await sock.startSocketMonitor(conn, { walletAddress: null });
  const run = async () => { mock.timers.tick(1_600); await flush(); };
  const poolA = newPool();
  const a = open(poolA);                       // deploy tracked
  await run();
  assert.deepEqual([...sock._subscribedPoolsForTests()], [poolA]);
  state.markPositionClosedAfterFailedRebalance(a, "test");
  await run();
  assert.equal(sock._subscribedPoolsForTests().size, 0, "rebalance-aborted close unsubscribes");
  // resurrection (Case A): a closed row wrongly marked closed is adopted again
  assert.equal(state.adoptOrphanPosition({ position: a, pool: poolA, pair: "T-SOL", lower_bin: 0, upper_bin: 60, active_bin: 30, bin_step: 80 }, { reason: "poller" }), true);
  await run();
  assert.deepEqual([...sock._subscribedPoolsForTests()], [poolA], "resurrection subscribes");
  state.recordClose(a, "test");
  await run();
  assert.equal(sock._subscribedPoolsForTests().size, 0);
  assert.equal(calls.sub.length, 2);
  assert.equal(calls.unsub.length, 2);
});

test("a burst of requests runs one sync; a request during a sync queues exactly one more", async () => {
  mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  let runs = 0;
  let release;
  const gate = new Promise((r) => { release = r; });
  const s = createSyncScheduler({ desired: () => new Set(), current: () => new Set(), run: async () => { runs++; if (runs === 1) await gate; } });
  for (let i = 0; i < 10; i++) s.request("burst");
  mock.timers.tick(1_500);
  await flush();
  assert.equal(runs, 1);
  s.request("during");
  s.request("during");
  mock.timers.tick(10_000);
  await flush();
  assert.equal(runs, 1, "single flight");
  release();
  await flush();
  mock.timers.tick(1_500);
  await flush();
  assert.equal(runs, 2, "one queued sync, not two");
  s.stop();
});

test("a sync that throws never reaches the caller and is retried on the next request and by the retry timer", async () => {
  mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  let runs = 0;
  const errors = [];
  let fail = true;
  const s = createSyncScheduler({
    desired: () => new Set(["a"]), current: () => new Set(fail ? [] : ["a"]),
    run: async () => { runs++; if (fail) throw new Error("boom"); },
    log: (m) => errors.push(m),
  });
  assert.doesNotThrow(() => s.request("x"));
  mock.timers.tick(1_500);
  await flush();
  assert.equal(runs, 1);
  assert.equal(errors.length, 1);
  mock.timers.tick(15_000); // retry timer (15 s) → request → debounce
  mock.timers.tick(1_500);
  await flush();
  assert.equal(runs, 2, "retried without any new request");
  fail = false;
  s.request("next");
  mock.timers.tick(1_500);
  await flush();
  assert.equal(runs, 3);
  mock.timers.tick(600_000);
  await flush();
  assert.equal(runs, 3, "healthy again: nothing more is scheduled");
  s.stop();
});

test("a sync that leaves the sets different (a pool failed to subscribe) is retried; the backstop requests only when they differ", async () => {
  mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  let runs = 0;
  const current = new Set();
  let desired = new Set(["a"]);
  const s = createSyncScheduler({ desired: () => desired, current: () => current, run: async () => { runs++; } });
  s.startBackstop();
  // sets differ → the backstop notices within its interval, no request was ever made
  mock.timers.tick(60_000);
  mock.timers.tick(1_500);
  await flush();
  assert.equal(runs, 1);
  // the run did not fix it → retried by the retry timer
  mock.timers.tick(15_000);
  mock.timers.tick(1_600);
  await flush();
  assert.ok(runs >= 2);
  // equal sets: no request, no sync, however long we wait
  current.add("a");
  const settled = runs;
  mock.timers.tick(30_000);
  await flush();
  const after = runs;
  mock.timers.tick(10 * 60_000);
  await flush();
  assert.equal(runs, after);
  assert.ok(after - settled <= 1);
  assert.equal(s.differs(), false);
  desired = new Set(["a", "b"]);
  assert.equal(s.differs(), true);
  s.stop();
  mock.timers.tick(10 * 60_000);
  await flush();
  assert.equal(runs, after, "stopped: backstop gone");
  assert.deepEqual(diffPoolSets(new Set(["a", "b"]), new Set(["b", "c"])), { toAdd: ["a"], toRemove: ["c"] });
  assert.equal(sameSet(new Set([1]), new Set([1])), true);
});

test("no deferral: while web3.js reads the transport as down a set change still subscribes (web3.js opens the socket itself)", async () => {
  mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const { conn, ws, calls } = makeConn({ connected: false });
  sock._setCoderForTests({ accounts: { decode: () => ({ activeId: 1 }) } });
  await sock.startSocketMonitor(conn, { walletAddress: Keypair.generate().publicKey.toBase58() });
  const pool = newPool();
  adopt(pool);
  mock.timers.tick(260);
  await flush();
  assert.deepEqual(calls.sub.map((c) => c.pool), [pool], "subscribed within the short debounce, socket or not");
  ws.emit("open");
  mock.timers.tick(1_600);
  await flush();
  assert.equal(calls.sub.length, 1, "the open event only compares sets");
});

test("grace: closing the last position keeps the subscription, reopening inside the grace neither unsubscribes nor resubscribes, after the grace it is dropped", async () => {
  enableClock();
  const { conn, calls } = makeConn();
  sock._setCoderForTests({ accounts: { decode: () => ({ activeId: 1 }) } });
  await sock.startSocketMonitor(conn, { walletAddress: null });
  const pool = newPool();
  const subs = () => calls.sub.filter((c) => c.pool === pool);
  const unsubs = () => calls.unsub.filter((id) => subs().some((c) => c.id === id));
  const a = open(pool);
  await advance(300);
  assert.equal(subs().length, 1);
  // false close then resurrection 3 min later (the RPC-miss case): no gap
  state.recordClose(a, "rpc miss");
  await advance(3 * 60_000);
  assert.equal(unsubs().length, 0);
  assert.equal(state.adoptOrphanPosition({ position: a, pool, pair: "T-SOL", lower_bin: 0, upper_bin: 60, active_bin: 30, bin_step: 80 }, { reason: "poller" }), true);
  // rebalance: leg closed, child tracked in the same pool 9 min later
  await advance(60_000);
  state.recordClose(a, "rebalance leg");
  await advance(9 * 60_000);
  const child = open(pool);
  await advance(5 * 60_000);
  assert.equal(unsubs().length, 0, "no unsubscribe while a close was inside the grace");
  assert.equal(subs().length, 1, "no resubscribe");
  // final close: dropped once the grace (from closed_at) is over, at the next backstop
  state.recordClose(child, "test");
  await advance(sock.POOL_UNSUBSCRIBE_GRACE_MS - 61_000);
  assert.equal(unsubs().length, 0, "still inside the grace");
  await advance(2 * 60_000 + 2_000);
  assert.deepEqual(unsubs(), [subs()[0].id]);
  assert.ok(!sock._subscribedPoolsForTests().has(pool));
});

test("save() hook: a save that changes no row's existence or closed flag does no per-row work; a gained pool is reported as gained", async () => {
  const seen = [];
  state.setOpenPoolsListener((info) => seen.push(info));
  try {
    const pool = newPool();
    const p = open(pool);                      // creation: pass + gained
    assert.deepEqual(seen.at(-1), { gained: true });
    const base = state.openPoolsHookStats();
    for (let i = 0; i < 200; i++) { state.markOutOfRange(p); state.markInRange(p); } // pnl/range-only saves
    const after = state.openPoolsHookStats();
    assert.ok(after.saves - base.saves >= 200, "the saves happened");
    assert.equal(after.passes, base.passes, "no pass over the rows on a save that did not mark the set");
    const n = seen.length;
    const q = open(pool);                      // same pool: one pass, no notification
    assert.equal(state.openPoolsHookStats().passes, after.passes + 1);
    assert.equal(seen.length, n, "unchanged set: listener not called");
    state.recordClose(p, "t");
    assert.equal(seen.length, n, "still open through q");
    state.recordClose(q, "t");
    assert.deepEqual(seen.at(-1), { gained: false });
    // a throwing listener never reaches save()
    state.setOpenPoolsListener(() => { throw new Error("boom"); });
    assert.doesNotThrow(() => open(newPool()));
  } finally {
    state.setOpenPoolsListener(null);
  }
});

test("structure: every write of a row's closed flag and every row creation in state.js marks the open-pool set", () => {
  const src = fs.readFileSync(new URL("../state.js", import.meta.url), "utf8");
  const closedWrites = src.split("\n").filter((l) => /\.closed\s*=[^=]/.test(l) && !l.trim().startsWith("//") && !l.trim().startsWith("*"));
  assert.ok(closedWrites.length >= 8, "found the close / resurrect sites");
  for (const l of closedWrites) assert.match(l, /markOpenPoolsDirty\(\);/, `unmarked closed write: ${l.trim()}`);
  assert.match(src, /markOpenPoolsDirty\(\);[^\n]*\n {2}touchPosition\(position\);[^\n]*\n {2}state\.positions\[position\] = row;/);
});

test("stop clears the scheduler, the listener and the timers", async () => {
  mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const { conn, calls } = makeConn();
  sock._setCoderForTests({ accounts: { decode: () => ({ activeId: 1 }) } });
  await sock.startSocketMonitor(conn, { walletAddress: null });
  open(newPool());
  await sock.stopSocketMonitor();
  mock.timers.tick(10 * 60_000);
  await flush();
  assert.equal(calls.sub.length, 0);
  assert.doesNotThrow(() => sock.requestSocketSync("after stop"));
});

test("no call path awaits the sync; state.js reports through a registered callback, not an import", () => {
  const read = (p) => fs.readFileSync(new URL(p, import.meta.url), "utf8");
  const exec = read("../tools/executor.js");
  assert.match(exec, /requestSocketSync\(name, \{ urgent: name !== "close_position" \}\);/);
  assert.doesNotMatch(exec, /await\s+syncSocketSubscriptions/);
  const idx = read("../index.js");
  assert.match(idx, /\n\s*requestSocketSync\("startup", \{ urgent: true \}\);/);
  assert.doesNotMatch(idx, /await\s+(?:sock\w*\.)?(?:requestSocketSync|syncSocketSubscriptions)/);
  const st = read("../state.js");
  assert.doesNotMatch(st, /from ["'][^"']*socket-monitor/, "no import cycle");
  assert.match(st, /_cache = state;\n  noteOpenPoolsChanged\(state\);/);
  const mon = read("../tools/socket-monitor.js");
  assert.match(mon, /export function requestSocketSync\(reason = "", \{ urgent = false \} = \{\}\) \{\n  try \{ _syncScheduler\?\.request\(reason, \{ urgent: urgent === true \}\); \} catch/);
  assert.equal(sock.requestSocketSync("x"), undefined);
});
