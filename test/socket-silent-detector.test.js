// Silent-subscription detector (tools/socket-monitor.js notePollerActiveBin) with the REAL web3.js
// Connection against a local 127.0.0.1 server that can acknowledge a subscription and then drop its
// notifications. The detector clock is injected (_setClockForTests): K = 3 bin moves seen by the
// poller over ≥ N = 5 min with no socket notification → that pool is resubscribed on the server.
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";

import { indexSource } from "./index-source.js"; // index.js with position-step.js put back inline
import { test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { Connection, Keypair } from "@solana/web3.js";
import { startRpcWsServer, waitFor, sleep } from "./ws-rpc-test-server.js";

const state = await import("../state.js");
await state.ensureStateInitialized();
const sock = await import("../tools/socket-monitor.js");
sock._setCoderForTests({ accounts: { decode: () => ({ activeId: 1 }) } });

const MIN = 60_000;
let fake = 1_900_000_000_000;
const quiet = console.error;
let server;
before(async () => { console.error = () => {}; server = await startRpcWsServer({ rttMs: 3 }); sock._setClockForTests(() => fake); });
const opened = [];
afterEach(async () => {
  while (opened.length) state.recordClose(opened.pop(), "test cleanup");
  await sock.stopSocketMonitor();
  sock._setSilentDetectorForTests();
  server.setRefuse(false);
  await waitFor(() => server.openSockets() === 0, 3_000);
  await sleep(20);
});
after(async () => { sock._setClockForTests(); await server.close(); console.error = quiet; });

const newKey = () => Keypair.generate().publicKey.toBase58();
function openPool() {
  const pool = newKey();
  const position = newKey();
  state.trackPosition({ position, pool, pool_name: "SIL-SOL", strategy: "spot", amount_sol: 1, initial_value_usd: 1, bin_range: { min: 0, max: 60 }, active_bin: 30 });
  opened.push(position);
  return { pool, position };
}
async function start(nPools) {
  const list = Array.from({ length: nPools }, openPool);
  const conn = new Connection("http://127.0.0.1:9", { commitment: "confirmed", wsEndpoint: server.url });
  await sock.startSocketMonitor(conn, { walletAddress: newKey() });
  const pools = list.map((x) => x.pool);
  assert.ok(await waitFor(() => pools.every((p) => server.accountCounts().get(p) === 1) && server.programSubs() === 1 && pools.every((p) => sock._poolWatchForTests(p)), 5_000), "set up");
  await sleep(60); // the server has the subscribes; let the client receive the answers (entries `subscribed`)
  return { list, pools, conn };
}
/** The poller reports `pool` at bins b0, b0+1, … one `stepMin` apart (fake clock). */
function pollerMoves(pool, { from = 100, moves = 3, stepMin = 2 } = {}) {
  sock.notePollerActiveBin(pool, from, "SIL-SOL"); // baseline
  for (let i = 1; i <= moves; i++) { fake += stepMin * MIN; sock.notePollerActiveBin(pool, from + i, "SIL-SOL"); }
}
const stats = () => sock.getSocketMonitorStats();

test("a pool whose notifications stopped (subscription acknowledged) is resubscribed once K moves over ≥ N min are seen; notifications resume", async () => {
  const { pools: [a, b] } = await start(2);
  server.mutePool(a);
  assert.equal(server.notify(a), 0, "server drops A's notifications");
  const s0 = stats();
  const calls0 = server.stats.accountSubscribeCalls;
  const idsA0 = server.subIds(a);
  const idsB0 = server.subIds(b);
  pollerMoves(a, { moves: 3, stepMin: 1 }); // 3 moves in 3 min: under N
  assert.equal(stats().silent_pool_resubscribes, s0.silent_pool_resubscribes, "not before N minutes");
  fake += 2.5 * MIN;
  sock.notePollerActiveBin(a, 104, "SIL-SOL");  // 4th move at 5.5 min → trigger
  assert.equal(stats().silent_pool_resubscribes, s0.silent_pool_resubscribes + 1);
  assert.ok(await waitFor(() => server.stats.accountSubscribeCalls === calls0 + 1 && server.accountCounts().get(a) === 1, 3_000), "A resubscribed on the server, old one gone, no duplicate");
  const idsA1 = server.subIds(a);
  assert.equal(idsA1.length, 1, "exactly one live subscription for A on the server");
  assert.notEqual(idsA1[0], idsA0[0], "under a NEW server id (the old one was unsubscribed)");
  assert.deepEqual(server.subIds(b), idsB0, "B keeps its server subscription");
  assert.equal(server.accountCounts().get(b), 1, "B untouched");
  assert.equal(server.programSubs(), 1, "wallet untouched");
  assert.equal(server.notify(a), 1, "the new subscription is served");
  assert.ok(await waitFor(() => sock._poolWatchForTests(a).lastNotifAt === fake, 3_000), "the monitor's handler saw it");
  sock.notePollerActiveBin(a, 105, "SIL-SOL");
  assert.equal(stats().silent_pool_resubscribes, s0.silent_pool_resubscribes + 1, "one resubscribe only");
});

test("no trigger: a quiet pool, a pool that keeps getting notifications, a fresh subscription, a pool in its close grace", async () => {
  const { pools: [quietPool, live, graced], list } = await start(3);
  const s0 = stats();
  // quiet: time passes, the bin never moves (repeated readings are not moves)
  for (let i = 0; i < 10; i++) { fake += MIN; sock.notePollerActiveBin(quietPool, 7, "Q"); }
  // live: moves, but a notification arrives in between (handler timestamp resets the window)
  sock.notePollerActiveBin(live, 1);
  for (let i = 2; i <= 6; i++) {
    fake += 2 * MIN;
    server.notify(live);
    await waitFor(() => sock._poolWatchForTests(live).lastNotifAt === fake, 2_000);
    sock.notePollerActiveBin(live, i);
  }
  // grace: last position closed, the pool stays subscribed for the grace; moves → no trigger
  const g = list.find((x) => x.pool === graced);
  state.recordClose(g.position, "test");
  opened.splice(opened.indexOf(g.position), 1);
  pollerMoves(graced, { moves: 4, stepMin: 2 });
  assert.ok(sock._subscribedPoolsForTests().has(graced), "still subscribed (grace)");
  // fresh: a new pool subscribed now; 5 moves inside 4 min → no trigger
  const fresh = openPool().pool;
  assert.ok(await waitFor(() => sock._poolWatchForTests(fresh) != null, 3_000));
  pollerMoves(fresh, { moves: 5, stepMin: 0.8 });
  const s1 = stats();
  assert.equal(s1.silent_pool_resubscribes, s0.silent_pool_resubscribes);
  assert.equal(s1.silent_full_resubscribes, s0.silent_full_resubscribes);
});

test("no trigger while the socket is down (outage / back-off); windows restart when it reopens", async () => {
  const { pools: [a] } = await start(1);
  const s0 = stats();
  server.setRefuse(true);
  server.dropAll();
  assert.ok(await waitFor(() => server.openSockets() === 0, 2_000));
  pollerMoves(a, { moves: 4, stepMin: 2 });
  assert.equal(stats().silent_pool_resubscribes, s0.silent_pool_resubscribes, "outage: no trigger");
  server.setRefuse(false);
  assert.ok(await waitFor(() => server.accountCounts().get(a) === 1 && server.programSubs() === 1, 8_000), "reconnect resubscribed");
  assert.equal(sock._poolWatchForTests(a).moves, 0, "window restarted at open");
  assert.equal(stats().silent_pool_resubscribes, s0.silent_pool_resubscribes);
});

test("escalation: two pools at once → everything incl. the wallet; the same pool again within 10 min → full (rate-limited to 1 per 30 min)", async () => {
  const { pools: [p, q, r] } = await start(3);
  // real time must pass between triggers so the library's re-sent subscribes are answered
  const settle = async () => { assert.ok(await waitFor(() => server.programSubs() === 1 && [p, q, r].every((x) => server.accountCounts().get(x) === 1), 3_000)); await sleep(60); };
  const s0 = stats();
  const prog0 = server.stats.programSubscribeCalls;
  const ids0 = Object.fromEntries([p, q, r].map((x) => [x, server.subIds(x)[0]]));
  pollerMoves(p, { moves: 3, stepMin: 2 });                        // single resubscribe of P at t
  assert.equal(stats().silent_pool_resubscribes, s0.silent_pool_resubscribes + 1);
  await settle();
  assert.notEqual(server.subIds(p)[0], ids0[p], "P under a new server id");
  assert.equal(server.subIds(q)[0], ids0[q], "Q untouched by the single resubscribe");
  const ids1 = Object.fromEntries([p, q, r].map((x) => [x, server.subIds(x)[0]]));
  fake -= 6 * MIN;                                                 // Q's window: same 6 min, ends 30 s later
  sock.notePollerActiveBin(q, 200);
  for (let i = 1; i <= 3; i++) { fake += 2 * MIN; sock.notePollerActiveBin(q, 200 + i); }
  fake += 30_000; sock.notePollerActiveBin(q, 210);                // Q within 60 s of P → full
  assert.equal(stats().silent_full_resubscribes, s0.silent_full_resubscribes + 1, "two pools at once → full");
  assert.ok(await waitFor(() => server.stats.programSubscribeCalls === prog0 + 1 && server.programSubs() === 1 && [p, q, r].every((x) => server.accountCounts().get(x) === 1), 3_000), "wallet resubscribed too, nothing doubled");
  for (const x of [p, q, r]) assert.notEqual(server.subIds(x)[0], ids1[x], "every pool under a new server id after the full resubscribe");
  // P again within 10 min of its last resubscribe → full → suppressed (last full < 30 min ago)
  pollerMoves(p, { from: 300, moves: 3, stepMin: 2 });
  assert.equal(stats().silent_suppressed, s0.silent_suppressed + 1, "full suppressed by the 30-min limit");
  assert.equal(stats().silent_full_resubscribes, s0.silent_full_resubscribes + 1);
  await settle();
  // 31 min after the full: P (last resubscribed > 10 min ago) → a single resubscribe again
  fake += 31 * MIN;
  pollerMoves(p, { from: 400, moves: 3, stepMin: 2 });
  assert.equal(stats().silent_pool_resubscribes, s0.silent_pool_resubscribes + 2);
  await settle();
  // and the same pool again right away → full allowed now (> 30 min since the last)
  pollerMoves(p, { from: 500, moves: 3, stepMin: 2 });
  assert.equal(stats().silent_full_resubscribes, s0.silent_full_resubscribes + 2);
  assert.ok(await waitFor(() => server.programSubs() === 1 && [p, q, r].every((x) => server.accountCounts().get(x) === 1), 3_000), "end state exact");
});

test("the poller hook is O(1), never throws, and allocates nothing on an unchanged bin", async () => {
  const { pools: [a] } = await start(1);
  const odd = [undefined, null, 0, "", {}, [], NaN, Infinity, -1, "abc", Symbol("x"), { valueOf() { throw new Error("boom"); } }];
  for (const x of odd) for (const y of odd) assert.doesNotThrow(() => sock.notePollerActiveBin(x, y, y));
  for (const y of odd) assert.doesNotThrow(() => sock.notePollerActiveBin(a, y, y));
  sock.notePollerActiveBin(a, 42);
  const moves0 = sock._poolWatchForTests(a).moves;
  const t0 = performance.now();
  for (let i = 0; i < 200_000; i++) sock.notePollerActiveBin(a, 42, "SIL-SOL");
  const ms = performance.now() - t0;
  assert.ok(ms < 400, `200k unchanged-bin calls took ${ms.toFixed(1)} ms`);
  assert.equal(sock._poolWatchForTests(a).moves, moves0, "an unchanged bin is not a move");
  // structure: the hot path reads one Map entry; the row scan is only in onSilentPool (a trigger)
  const src = fs.readFileSync(new URL("../tools/socket-monitor.js", import.meta.url), "utf8");
  const body = src.slice(src.indexOf("export function notePollerActiveBin"), src.indexOf("\n}\n", src.indexOf("export function notePollerActiveBin")));
  assert.doesNotMatch(body, /getTrackedPositions|new (Map|Set|Array)|\[\.\.\./);
  const idx = indexSource();
  assert.match(idx, /for \(const p of result\.positions\) \{\n[^\n]*\n[^\n]*\n\s*notePollerActiveBin\(p\.pool, p\.active_bin, p\.pair\);\n\s*const heldRow/, "called for every position, before the HOLD branch");
});
