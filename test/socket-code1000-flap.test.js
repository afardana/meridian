// A server that closes the socket with code 1000 every 2 s for 30 s (real web3.js Connection
// against a local 127.0.0.1 server). Reconnects are web3.js's own (one per close: it calls
// connect() itself after a 1000 close; rpc-websockets schedules nothing for 1000). Closes this fast
// are not repaired at loop speed (code1000-repair.js): one escalating deferred repair instead.
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { Connection, Keypair } from "@solana/web3.js";
import { startRpcWsServer, waitFor, sleep } from "./ws-rpc-test-server.js";

const state = await import("../state.js");
await state.ensureStateInitialized();
const sock = await import("../tools/socket-monitor.js");
sock._setCoderForTests({ accounts: { decode: () => ({ activeId: 1 }) } });

const quiet = console.error;
let server;
before(async () => { console.error = () => {}; server = await startRpcWsServer({ rttMs: 5 }); });
after(async () => { await sock.stopSocketMonitor(); await server.close(); console.error = quiet; });

const newKey = () => Keypair.generate().publicKey.toBase58();

test("1000-close every 2 s for 30 s: one reconnect per close (web3.js's own, as before), resubscribes bounded (not one full set per close); repaired once the flapping stops", async () => {
  const pools = Array.from({ length: 3 }, () => {
    const pool = newKey();
    state.trackPosition({ position: newKey(), pool, pool_name: "FLAP-SOL", strategy: "spot", amount_sol: 1, initial_value_usd: 1, bin_range: { min: 0, max: 60 }, active_bin: 30 });
    return pool;
  });
  const conn = new Connection("http://127.0.0.1:9", { commitment: "confirmed", wsEndpoint: server.url });
  await sock.startSocketMonitor(conn, { walletAddress: newKey() });
  const exact = () => {
    const c = server.accountCounts();
    return pools.every((p) => c.get(p) === 1) && c.size === pools.length && server.programSubs() === 1;
  };
  assert.ok(await waitFor(exact, 5_000), "set up");
  const base = { ...server.stats };
  const CLOSES = 15;
  for (let i = 0; i < CLOSES; i++) {
    await sleep(2_000);
    server.closeAll(1000);
  }
  await sleep(300);
  const connects = server.stats.connections - base.connections;
  const subscribes = server.stats.subscribeCalls - base.subscribeCalls;
  assert.equal(connects, CLOSES, "exactly one reconnect per close (web3.js's own; the parent did the same)");
  // A close 2 s after the subscriptions were sent is a "fast" close: no repair at loop speed. In 30 s
  // at most the one deferred repair (15 s) runs: ≤ one extra full set of subscribes.
  assert.ok(subscribes <= 2 * (pools.length + 1), `subscribes ${subscribes} ≤ ${2 * (pools.length + 1)} (unbounded: ${CLOSES * (pools.length + 1)})`);
  // The flapping stops; the deferred repair (shortened for the test) holds everything exactly once.
  sock._setCode1000RepairForTests({ delaysMs: [100, 200, 400, 800, 1_600] });
  assert.ok(await waitFor(exact, 5_000), `end state exact: ${JSON.stringify([...server.accountCounts().values()])} prog=${server.programSubs()}`);
  await sleep(300);
  assert.ok(exact(), "no duplicate after settling");
  sock._setCode1000RepairForTests();
});
