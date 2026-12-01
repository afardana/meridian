// Rate bound of the code-1000 repair (code1000-repair.js, tools/socket-monitor.js) with the REAL
// web3.js Connection against a local 127.0.0.1 server that can answer a subscribe and then close the
// socket with 1000 (a provider enforcing a subscription cap). Unbounded, that is a reconnect +
// resubscribe loop at round-trip speed; bounded, it must look like the parent (one reconnect,
// quiet socket) plus one escalating deferred repair. Also: the amplifier limiters, stop/restart with
// a pending deferred repair, and the pure policy (budget, escalation, level reset).
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";

import { test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { Connection, Keypair } from "@solana/web3.js";
import { startRpcWsServer, waitFor, sleep } from "./ws-rpc-test-server.js";
import { CODE1000_REPAIR, newRepairState, decideCode1000, armDelay, effectiveLevel, worstCase } from "../code1000-repair.js";
import { setPositionDiscoveryTrigger } from "../tools/dlmm.js";

const state = await import("../state.js");
await state.ensureStateInitialized();
const sock = await import("../tools/socket-monitor.js");
sock._setCoderForTests({ accounts: { decode: () => ({ activeId: 1 }) } });

let clockOffset = 0;
const quiet = console.error;
let server;
const opened = [];
before(async () => { console.error = () => {}; server = await startRpcWsServer({ rttMs: 5 }); sock._setClockForTests?.(() => Date.now() + clockOffset); });
afterEach(async () => {
  server.setCloseOnSubscribe(false);
  server.setRefuse(false);
  sock._setCode1000RepairForTests?.();
  sock._setReconnectHintForTests?.();
  sock._resetHealthLogForTests?.();
  setPositionDiscoveryTrigger(null);
  while (opened.length) state.recordClose(opened.pop(), "test cleanup");
  await Promise.race([sock.stopSocketMonitor(), sleep(3_000)]);
  server.dropAll();
  await waitFor(() => server.openSockets() === 0, 3_000);
  await sleep(30);
});
after(async () => { sock._setClockForTests?.(); await server.close(); console.error = quiet; });

const newKey = () => Keypair.generate().publicKey.toBase58();
function openPositions(n) {
  return Array.from({ length: n }, () => {
    const pool = newKey();
    const position = newKey();
    state.trackPosition({ position, pool, pool_name: "CAP-SOL", strategy: "spot", amount_sol: 1, initial_value_usd: 1, bin_range: { min: 0, max: 60 }, active_bin: 30 });
    opened.push(position);
    return pool;
  });
}
const exact = (pools) => { const c = server.accountCounts(); return pools.every((p) => c.get(p) === 1) && server.programSubs() === 1; };
async function startMonitor(nPools = 3) {
  const pools = openPositions(nPools);
  const conn = new Connection("http://127.0.0.1:9", { commitment: "confirmed", wsEndpoint: server.url });
  await sock.startSocketMonitor(conn, { walletAddress: newKey() });
  return { conn, pools };
}
const stats = () => sock.getSocketMonitorStats?.() ?? {};

test("a server that closes 1000 on every subscribe: parent-like (≤ 4 connections, ≤ 2×(pools+1) subscribes in 10 s, event loop alive); once healthy, the deferred repair holds everything exactly once", async () => {
  server.setCloseOnSubscribe(true);
  const base = { ...server.stats };
  const { pools } = await startMonitor(3);
  let beats = 0;
  const hb = setInterval(() => { beats++; }, 100);
  await sleep(10_000);
  clearInterval(hb);
  const connections = server.stats.connections - base.connections;
  const subscribes = server.stats.subscribeCalls - base.subscribeCalls;
  assert.ok(connections <= 4, `connections ${connections} (parent: 3)`);
  assert.ok(subscribes <= 2 * (pools.length + 1), `subscribes ${subscribes}`);
  assert.ok(beats >= 80, `event loop alive: ${beats} heartbeats in 10 s`);
  assert.ok(stats().code1000_deferred_scheduled >= 1 && stats().code1000_deferred_pending === true, JSON.stringify(stats()));
  // the server recovers; the pending deferred repair (shortened for the test) re-sends everything once
  server.setCloseOnSubscribe(false);
  sock._setCode1000RepairForTests({ delaysMs: [100, 200, 400, 800, 1_600] });
  assert.ok(await waitFor(() => exact(pools), 5_000), `held after the deferred repair: ${JSON.stringify([...server.accountCounts().values()])} prog=${server.programSubs()}`);
  await sleep(300);
  assert.ok(exact(pools), "exactly once");
  assert.ok(stats().code1000_deferred_done >= 1);
});

test("the normal case is unchanged: subscriptions held ≥ 30 s, a 1000 close is repaired at once (held within 3 s, exactly once)", async () => {
  const { pools } = await startMonitor(3);
  assert.ok(await waitFor(() => exact(pools), 5_000), "set up");
  await sleep(30);
  const s0 = stats();
  clockOffset += 31_000;
  server.closeAll(1000);
  assert.ok(await waitFor(() => exact(pools), 3_000), "held again within 3 s");
  await sleep(200);
  assert.ok(exact(pools));
  assert.equal(stats().code1000_immediate_repairs, s0.code1000_immediate_repairs + 1);
  assert.equal(stats().code1000_deferred_scheduled, s0.code1000_deferred_scheduled);
});

test("budget, against the server: 3 immediate repairs in 10 min, the 4th close is deferred", async () => {
  const { pools } = await startMonitor(2);
  assert.ok(await waitFor(() => exact(pools), 5_000));
  const s0 = stats();
  for (let i = 1; i <= 3; i++) {
    await sleep(30);
    clockOffset += 31_000;
    server.closeAll(1000);
    assert.ok(await waitFor(() => exact(pools), 3_000), `immediate repair ${i}`);
  }
  await sleep(30);
  clockOffset += 31_000; // 124 s in total: inside the 10-min window
  server.closeAll(1000);
  assert.ok(await waitFor(() => stats().code1000_deferred_scheduled === s0.code1000_deferred_scheduled + 1, 3_000), "4th deferred");
  assert.equal(stats().code1000_immediate_repairs, s0.code1000_immediate_repairs + 3);
  assert.equal(sock._code1000StateForTests().pendingDelayMs, CODE1000_REPAIR.delaysMs[0]);
});

test("pure policy: budget, escalation 15 s → 60 s → 5 min → 15 min → 30 min (cap), level reset after a 10-min healthy socket", () => {
  const cfg = CODE1000_REPAIR;
  let t = 1_000_000;
  const st = newRepairState();
  st.loadedAt = t;
  for (let i = 0; i < 3; i++) { t += 31_000; assert.equal(decideCode1000(st, t, cfg).action, "immediate"); st.loadedAt = t; }
  t += 31_000;
  const d = decideCode1000(st, t, cfg);
  assert.equal(d.action, "defer", "4th inside 10 min");
  assert.equal(st.stale, true);
  const seq = [];
  for (let i = 0; i < 7; i++) seq.push(armDelay(st, { advance: true }, cfg));
  assert.deepEqual(seq, [15_000, 60_000, 300_000, 900_000, 1_800_000, 1_800_000, 1_800_000]);
  assert.equal(armDelay(st, { advance: false }, cfg), 1_800_000, "re-arm at the same level");
  // a fast close (subscriptions held < 30 s) is deferred even with budget left
  const fast = newRepairState();
  fast.loadedAt = t;
  assert.equal(decideCode1000(fast, t + 5_000, cfg).action, "defer");
  // nothing sent on the socket (quiet reopen): deferred
  const quietSt = newRepairState();
  assert.equal(decideCode1000(quietSt, t, cfg).action, "defer");
  // level reset: a deferred repair re-sent everything and it then held ≥ 10 min
  st.stale = false;
  st.loadedAt = t;
  assert.equal(effectiveLevel(st, t + 9 * 60_000, true, cfg), st.level, "not yet");
  assert.equal(effectiveLevel(st, t + 10 * 60_000, true, cfg), 0, "healthy 10 min");
  const after = decideCode1000(st, t + 10 * 60_000 + 1, cfg);
  assert.equal(after.action, "immediate", "and the budget window has passed too");
  assert.equal(st.level, 0);
  // the budget window frees up after 10 min
  const b = newRepairState();
  b.immediate = [t, t + 1, t + 2];
  b.loadedAt = t;
  assert.equal(decideCode1000(b, t + 60_000, cfg).action, "defer");
  b.stale = false; b.loadedAt = t;
  assert.equal(decideCode1000(b, t + 10 * 60_000 + 3, cfg).action, "immediate");
  // worst case (8 pools + wallet = 9 subscriptions) against a server closing on every subscribe
  assert.deepEqual(worstCase(3_600_000, 9), { loads: 6, connections: 7, subscribes: 54 });
  assert.deepEqual(worstCase(86_400_000, 9), { loads: 52, connections: 53, subscribes: 468 });
});

test("stop with a deferred repair pending: the timer is unref'd and cleared, nothing is re-sent after the stop; the restarted generation repairs", async () => {
  server.setCloseOnSubscribe(true);
  const { conn, pools } = await startMonitor(2);
  assert.ok(await waitFor(() => sock._code1000StateForTests()?.timerPending === true, 5_000), "deferred repair pending");
  assert.equal(sock._code1000StateForTests().timerHasRef, false, "unref'd: never keeps the process alive");
  await sock.stopSocketMonitor();
  assert.equal(sock._code1000StateForTests().timerPending, false, "cleared by the stop");
  server.setCloseOnSubscribe(false);
  sock._setCode1000RepairForTests({ delaysMs: [100, 200, 400, 800, 1_600] });
  const subs = server.stats.subscribeCalls;
  await sleep(600);
  assert.equal(server.stats.subscribeCalls, subs, "no resubscribe after the stop");
  // a new generation on the same Connection re-arms it and repairs
  await sock.startSocketMonitor(conn, { walletAddress: newKey() });
  assert.ok(await waitFor(() => pools.every((p) => server.accountCounts().get(p) === 1) && server.programSubs() >= 1, 5_000), "restarted generation holds the pools");
});

test("amplifiers: reconnect discovery hints ≤ 1 per interval (first one prompt, one trailing); open/close lines limited with a counted remainder", async () => {
  sock._setReconnectHintForTests({ delayMs: 20, minIntervalMs: 1_500 });
  sock._resetHealthLogForTests({ max: 6 }); // the production maximum is 20 per 10 min
  const hints = [];
  setPositionDiscoveryTrigger((reason) => { if (reason === "WebSocket reconnect") hints.push(performance.now()); });
  const { pools } = await startMonitor(1);
  assert.ok(await waitFor(() => hints.length === 1, 3_000), "the first open: one hint, promptly");
  const s0 = stats();
  const t0 = performance.now();
  for (let i = 0; i < 6; i++) { // 6 abnormal drops in quick succession (each reconnects after the back-off)
    const c = server.stats.connections;
    server.dropAll();
    assert.ok(await waitFor(() => server.stats.connections > c && server.openSockets() === 1, 70_000, 5), `reconnect ${i + 1}`);
    await sleep(20);
  }
  const elapsed = performance.now() - t0;
  await sleep(1_800);
  const allowed = 1 + Math.ceil((performance.now() - t0) / 1_500) + 1;
  assert.ok(hints.length <= allowed, `${hints.length} hints for 6 reconnects in ${Math.round(elapsed)} ms (≤ ${allowed})`);
  assert.ok(stats().reconnect_hints_coalesced > s0.reconnect_hints_coalesced, "reconnects coalesced into the trailing hint");
  assert.ok(exact(pools), "subscriptions held after the flaps");
  // health lines: 6 drops = 12+ open/close lines → beyond 6 in the window are counted, not logged
  assert.ok(stats().health_lines_suppressed > 0, `suppressed ${stats().health_lines_suppressed}`);
});
