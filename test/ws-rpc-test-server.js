// Local (127.0.0.1, port 0) JSON-RPC WebSocket server for the socket-monitor tests: it answers
// *Subscribe / *Unsubscribe like a Solana RPC node and keeps the set of LIVE server subscriptions
// (dropped on unsubscribe and when their socket closes). Not a test file itself (no .test.js).
// It captures the real setTimeout at import, so its answers keep flowing while a test mocks timers.
// Options (defaults = the behaviour every older test relies on):
//   unknownUnsubscribe: "ok" (answer success) | "error" (answer a JSON-RPC error, code -32602
//     "Invalid subscription id", like a real RPC node) for an unsubscribe of an id this CONNECTION
//     does not hold;
//   idsPerConnection: false (one global counter from 1001) | true (every connection numbers its
//     subscriptions from 0, so ids are reused across reconnects, as some providers do).
import http from "node:http";
import { WebSocketServer } from "ws";

const realSetTimeout = globalThis.setTimeout;

export async function startRpcWsServer({ rttMs = 5, unknownUnsubscribe = "ok", idsPerConnection = false } = {}) {
  // key -> { id (as sent to the client), method, arg, socket }. The key is the id itself with the
  // global counter, `${connection}:${id}` with per-connection ids (the same id can be live twice).
  const live = new Map();
  const stats = { upgrades: 0, connections: 0, refused: 0, subscribeCalls: 0, accountSubscribeCalls: 0, programSubscribeCalls: 0, unsubscribeCalls: 0, unsubscribeErrors: 0, notificationsSent: 0, notificationsDropped: 0 };
  const muted = new Set(); // live keys acknowledged but never served
  let unsubErrors = unknownUnsubscribe === "error";
  let perConn = idsPerConnection === true;
  const sockets = new Set();
  let refuse = false;
  let closeOnSubscribe = false; // a server that answers a subscribe and then closes with 1000 (a subscription cap)
  let nextId = 1000;
  const server = http.createServer((req, res) => { res.writeHead(404); res.end(); });
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    stats.upgrades++;
    if (refuse) { stats.refused++; socket.destroy(); return; }
    wss.handleUpgrade(req, socket, head, (ws) => {
      stats.connections++;
      const connNo = stats.connections;
      let connNextId = 0;
      sockets.add(ws);
      const mine = new Map(); // id on this connection -> live key
      ws.on("close", () => { sockets.delete(ws); for (const key of mine.values()) live.delete(key); });
      ws.on("error", () => {});
      ws.on("message", (raw) => {
        let m;
        try { m = JSON.parse(String(raw)); } catch { return; }
        if (m.id == null) return; // notification (web3.js ping)
        if (m.method === "test_error") { // a call the server rejects (JSON-RPC error object)
          realSetTimeout(() => { try { ws.send(JSON.stringify({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "Method not found" } })); } catch { /* closed */ } }, rttMs);
          return;
        }
        let result = true;
        if (/Unsubscribe$/.test(m.method)) {
          stats.unsubscribeCalls++;
          const id = m.params?.[0];
          if (mine.has(id)) { live.delete(mine.get(id)); mine.delete(id); }
          else if (unsubErrors) {
            stats.unsubscribeErrors++;
            realSetTimeout(() => { try { ws.send(JSON.stringify({ jsonrpc: "2.0", id: m.id, error: { code: -32602, message: "Invalid subscription id." } })); } catch { /* closed */ } }, rttMs);
            return;
          } else if (!perConn) live.delete(id); // the old behaviour: by global id
        } else if (/Subscribe$/.test(m.method)) {
          stats.subscribeCalls++;
          if (m.method === "accountSubscribe") stats.accountSubscribeCalls++;
          if (m.method === "programSubscribe") stats.programSubscribeCalls++;
          result = perConn ? connNextId++ : ++nextId;
          const key = perConn ? `${connNo}:${result}` : result;
          live.set(key, { id: result, method: m.method, arg: m.params?.[0], socket: ws });
          mine.set(result, key);
        }
        const isSubscribe = /Subscribe$/.test(m.method) && !/Unsubscribe$/.test(m.method);
        realSetTimeout(() => {
          try { ws.send(JSON.stringify({ jsonrpc: "2.0", id: m.id, result })); } catch { /* closed */ }
          if (isSubscribe && closeOnSubscribe) { try { ws.close(1000); } catch { /* gone */ } }
        }, rttMs);
      });
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  return {
    port,
    url: `ws://127.0.0.1:${port}`,
    stats,
    live,
    /** Pools with a live accountSubscribe on an open socket. */
    pools: () => new Set([...live.values()].filter((v) => v.method === "accountSubscribe").map((v) => v.arg)),
    /** Live programSubscribe (wallet PositionV2) subscriptions. */
    programSubs: () => [...live.values()].filter((v) => v.method === "programSubscribe").length,
    openSockets: () => sockets.size,
    setRefuse(v) { refuse = v === true; },
    /** Close every socket with 1000 right after answering any subscribe on it. */
    setCloseOnSubscribe(v) { closeOnSubscribe = v === true; },
    /** Answer an unsubscribe of an id the connection does not hold with an error (true) or success (false). */
    setUnknownUnsubscribeError(v) { unsubErrors = v === true; },
    /** Number subscriptions per connection from 0 (true) or with one global counter (false); for connections opened afterwards too. */
    setIdsPerConnection(v) { perConn = v === true; },
    /** Live accountSubscribe server ids of a pool. */
    subIds: (pool) => [...live.values()].filter((v) => v.method === "accountSubscribe" && v.arg === pool).map((v) => v.id),
    /** Live accountSubscribe count per pool (a value > 1 is a duplicate). */
    accountCounts: () => { const c = new Map(); for (const v of live.values()) if (v.method === "accountSubscribe") c.set(v.arg, (c.get(v.arg) || 0) + 1); return c; },
    /** Silently stop serving the pool's CURRENT subscriptions (acknowledged, notifications dropped). */
    mutePool(pool) { for (const [key, v] of live) if (v.method === "accountSubscribe" && v.arg === pool) muted.add(key); },
    /** Send an accountNotification to every live, unmuted subscription of the pool; returns how many. */
    notify(pool) {
      let n = 0;
      for (const [key, v] of live) {
        if (v.method !== "accountSubscribe" || v.arg !== pool) continue;
        if (muted.has(key)) { stats.notificationsDropped++; continue; }
        const id = v.id;
        const value = { data: [Buffer.alloc(8).toString("base64"), "base64"], executable: false, lamports: 1, owner: "11111111111111111111111111111111", rentEpoch: 0 };
        try { v.socket.send(JSON.stringify({ jsonrpc: "2.0", method: "accountNotification", params: { subscription: id, result: { context: { slot: 1 }, value } } })); n++; stats.notificationsSent++; } catch { /* closed */ }
      }
      return n;
    },
    /** Server-initiated close with `code` (e.g. 1000 normal, 1001 going away) of every open socket. */
    closeAll(code) { for (const s of sockets) { try { s.close(code); } catch { /* gone */ } } },
    /** Abnormal close (1006 on the client) of every open socket. */
    dropAll() { for (const s of sockets) { try { s.terminate(); } catch { /* gone */ } } },
    async close() {
      for (const s of sockets) { try { s.terminate(); } catch { /* gone */ } }
      wss.close();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

export const sleep = (ms) => new Promise((resolve) => realSetTimeout(resolve, ms));

/** Poll `cond` every `pollMs` (real time) until true or `timeoutMs`; returns whether it became true. */
export async function waitFor(cond, timeoutMs = 5_000, pollMs = 20) {
  const end = performance.now() + timeoutMs; // performance.now is not mocked by mock.timers
  for (;;) {
    let ok = false;
    try { ok = cond(); } catch { ok = false; }
    if (ok) return true;
    if (performance.now() >= end) return false;
    await sleep(pollMs);
  }
}

/**
 * One monitor restart exactly like index.js startCronJobs() → stopCronJobs(): stopSocketMonitor()
 * fired and NOT awaited, then after `offsetMs` (stand-in for getPnlConnectionWithFailover's getSlot
 * round trip) startSocketMonitor + requestSocketSync("startup") on the SAME Connection.
 * Returns what the server and the monitor hold afterwards. Uses only the monitor API that existed
 * before 2026-12-01 as well (so the same case can be run against the previous version).
 */
export async function runRestartCase({ state, sock, server, Connection, Keypair, offsetMs, nPools, walletFails, settleMs = 5_000 }) {
  const conn = new Connection("http://127.0.0.1:9", { commitment: "confirmed", wsEndpoint: server.url });
  if (walletFails) conn.onProgramAccountChange = () => { throw new Error("Meteora PositionV2 account filters unavailable"); };
  const wallet = Keypair.generate().publicKey.toBase58();
  const pools = Array.from({ length: nPools }, () => Keypair.generate().publicKey.toBase58());
  const positions = pools.map((pool) => {
    const position = Keypair.generate().publicKey.toBase58();
    state.trackPosition({ position, pool, pool_name: "RACE-SOL", strategy: "spot", amount_sol: 1, initial_value_usd: 1, bin_range: { min: 0, max: 60 }, active_bin: 30 });
    return position;
  });
  const wantWallet = walletFails ? 0 : 1;
  const held = () => {
    const sp = server.pools();
    return pools.every((p) => sp.has(p)) && server.programSubs() === wantWallet;
  };
  await sock.startSocketMonitor(conn, { walletAddress: wallet });
  sock.requestSocketSync("startup");
  const before = await waitFor(held, 5_000);
  const stopP = sock.stopSocketMonitor(); // NOT awaited, as stopCronJobs()
  await sleep(offsetMs);
  await sock.startSocketMonitor(conn, { walletAddress: wallet });
  sock.requestSocketSync("startup");
  await stopP;
  // The server may still show the OLD subscriptions right after the stop (web3.js keeps a hash it
  // is re-adding), so require the monitor's own map too, then look again once the start's sync
  // debounce and web3.js's 500 ms idle-close window have both passed.
  const monitorHolds = () => pools.every((p) => sock._subscribedPoolsForTests().has(p));
  const reached = await waitFor(() => held() && monitorHolds(), settleMs);
  await sleep(700);
  const result = {
    before,
    reached,
    serverPools: pools.filter((p) => server.pools().has(p)).length,
    monitorPools: pools.filter((p) => sock._subscribedPoolsForTests().has(p)).length,
    wallet: server.programSubs(),
    ok: held() && monitorHolds(),
  };
  for (const position of positions) state.recordClose(position, "test cleanup");
  await sock.stopSocketMonitor();
  await waitFor(() => server.programSubs() === 0 && pools.every((p) => !server.pools().has(p)), 3_000);
  return result;
}
