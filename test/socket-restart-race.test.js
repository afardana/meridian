// Monitor restart race with the REAL web3.js Connection + rpc-websockets + ws against a local
// 127.0.0.1 server (test/ws-rpc-test-server.js): stop not awaited, start after 0–1000 ms on the
// same Connection, 0 / 1 / 7 pools, wallet PositionV2 subscription succeeding. The end state must
// be: wallet subscription held and every open pool subscribed (server side). The wallet-failing
// half is test/socket-restart-race-nowallet.test.js (split only to keep each file short).
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { Connection, Keypair } from "@solana/web3.js";
import { startRpcWsServer, runRestartCase } from "./ws-rpc-test-server.js";

const state = await import("../state.js");
await state.ensureStateInitialized();
const sock = await import("../tools/socket-monitor.js");
sock._setCoderForTests({ accounts: { decode: () => ({ activeId: 1 }) } });
const quiet = console.error;
let server;
before(async () => { console.error = () => {}; server = await startRpcWsServer({ rttMs: 5 }); });
after(async () => { await sock.stopSocketMonitor(); await server.close(); console.error = quiet; });

const OFFSETS = [0, 50, 100, 200, 300, 500, 800, 1000];
for (const nPools of [7, 1, 0]) {
  test(`restart race, wallet subscription succeeds, ${nPools} pool(s): every offset ends with all pools + the wallet subscription held`, async () => {
    const failures = [];
    for (const offsetMs of OFFSETS) {
      const r = await runRestartCase({ state, sock, server, Connection, Keypair, offsetMs, nPools, walletFails: false });
      assert.ok(r.before, `setup: subscribed before the restart (offset ${offsetMs})`);
      if (!r.ok) failures.push({ offsetMs, ...r });
    }
    assert.deepEqual(failures, [], `offsets that did not end fully subscribed: ${JSON.stringify(failures)}`);
  });
}
