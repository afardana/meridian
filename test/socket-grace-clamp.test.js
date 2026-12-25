// Unsubscribe grace bookkeeping (tools/socket-monitor.js desiredPoolSet) and the structure that
// keeps state.js's save() hook exact: a closed_at in the future is clamped to now, last-seen-open
// entries of pools neither subscribed nor open are pruned, and every way state.js can change a
// row's `closed` flag marks the open-pool set.
process.env.OPENAI_API_KEY = "mock-key";
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";

import { test, mock, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { EventEmitter } from "node:events";
import { Keypair } from "@solana/web3.js";
import { mergeEntryCost } from "../net-cost.js";

const state = await import("../state.js");
await state.ensureStateInitialized();
const sock = await import("../tools/socket-monitor.js");
sock._setCoderForTests({ accounts: { decode: () => ({ activeId: 1 }) } });

const flush = async () => { for (let i = 0; i < 12; i++) await new Promise((r) => setImmediate(r)); };
const advance = async (ms) => { while (ms > 0) { const step = Math.min(1_000, ms); mock.timers.tick(step); ms -= step; await flush(); } };
const REAL_NOW = Date.now();
const newKey = () => Keypair.generate().publicKey.toBase58();

function makeConn({ failFor = null } = {}) {
  const ws = new EventEmitter();
  ws.removeListener = ws.off.bind(ws);
  Object.assign(ws, { reconnect: true, reconnect_interval: 1000, current_reconnects: 0, max_reconnects: Infinity });
  const calls = { sub: [], unsub: [] };
  let id = 100;
  const conn = {
    _rpcWebSocket: ws,
    _rpcWebSocketConnected: true,
    onAccountChange: (pk) => {
      if (failFor && pk.toBase58() === failFor) throw new Error("subscribe refused (test)");
      const i = ++id; calls.sub.push({ pool: pk.toBase58(), id: i }); return i;
    },
    removeAccountChangeListener: async (i) => { calls.unsub.push(i); },
    onProgramAccountChange: () => 7,
    removeProgramAccountChangeListener: async () => {},
  };
  return { conn, calls };
}
const open = (pool) => {
  const position = newKey();
  state.trackPosition({ position, pool, pool_name: "GR-SOL", strategy: "spot", amount_sol: 1, initial_value_usd: 1, bin_range: { min: 0, max: 60 }, active_bin: 30 });
  return position;
};
afterEach(async () => { mock.timers.reset(); await sock.stopSocketMonitor(); });

test("a closed_at in the future does not stretch the grace past now + grace (it is ignored; last seen open bounds it)", async () => {
  mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: REAL_NOW });
  const { conn, calls } = makeConn();
  await sock.startSocketMonitor(conn, { walletAddress: null });
  const pool = newKey();
  const position = open(pool);
  await advance(300);
  assert.ok(sock._subscribedPoolsForTests().has(pool));
  state.recordClose(position, "test");
  state.getTrackedPosition(position).closed_at = new Date(Date.now() + 24 * 3600_000).toISOString(); // a bad clock / import
  await advance(sock.POOL_UNSUBSCRIBE_GRACE_MS - 5_000);
  assert.ok(sock._subscribedPoolsForTests().has(pool), "inside the grace");
  await advance(5_000 + 60_000 + 2_000);
  assert.ok(!sock._subscribedPoolsForTests().has(pool), "dropped at grace + one backstop, not a day later");
  assert.ok(calls.unsub.length >= 1);
});

test("last-seen-open entries of pools neither subscribed nor open are pruned (not only on stop)", async () => {
  mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: REAL_NOW });
  const never = newKey();
  const { conn } = makeConn({ failFor: never });
  await sock.startSocketMonitor(conn, { walletAddress: null });
  const position = open(never);
  await advance(300);
  assert.ok(!sock._subscribedPoolsForTests().has(never), "its subscribe failed");
  const withIt = sock._poolLastOpenAtSizeForTests();
  assert.ok(withIt >= 1, "seen open");
  state.recordClose(position, "test");
  await advance(62_000); // a sync / backstop computes the desired set again
  assert.equal(sock._poolLastOpenAtSizeForTests(), withIt - 1, "pruned once neither subscribed nor open");
});

test("structure: every way state.js can change a row's closed flag marks the open-pool set", () => {
  const src = fs.readFileSync(new URL("../state.js", import.meta.url), "utf8");
  const code = src.split("\n").filter((l) => { const t = l.trim(); return !t.startsWith("//") && !t.startsWith("*"); });
  // 1. direct writes
  const writes = code.filter((l) => /\.closed\s*=[^=]/.test(l));
  assert.ok(writes.length >= 8);
  for (const l of writes) assert.match(l, /markOpenPoolsDirty\(\);/, `unmarked: ${l.trim()}`);
  // 2. `closed` as an object key (literal / spread / Object.assign source): only these two
  const keys = code.filter((l) => /(^|[{,])\s*["']?closed["']?\s*:/.test(l)).map((l) => l.trim());
  assert.deepEqual(keys, [
    "closed: !!obj.closed,",  // positionColumns: the DB column object of a row, not a cache row
    "closed: false,",          // newTrackedRow's literal (stored by storeNewRow, which marks)
    "closed: true,",           // buildBackfilledClosedRow's literal (stored by storeNewRow, which marks)
  ]);
  // 3. computed / bracket access or deletion of the flag: none
  assert.deepEqual(code.filter((l) => /\[\s*["'`]closed["'`]\s*\]|delete\s+[\w.]+\.closed\b/.test(l)), []);
  // 4. Object.assign into a position row: only the entry-cost patch, whose keys never include `closed`
  const rowAssigns = code.filter((l) => /Object\.assign\(\s*(pos|existing|oldPos|row|p|position|tracked)\s*,/.test(l)).map((l) => l.trim());
  assert.equal(rowAssigns.length, 1, rowAssigns.join(" | "));
  assert.match(rowAssigns[0], /^Object\.assign\(pos, mergeEntryCost\(/);
  for (const events of [0, 1]) assert.ok(!("closed" in mergeEntryCost({ closed: true, entry_cost_log: [] }, { kind: "straddle", cost_sol: 1, events })));
  // 5. no other module writes the flag (they get live row references from getTrackedPosition)
  const root = new URL("../", import.meta.url);
  const offenders = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (["node_modules", ".git", "test", "scripts", "docs", "logs"].includes(e.name)) continue;
      const u = new URL(e.name + (e.isDirectory() ? "/" : ""), dir);
      if (e.isDirectory()) walk(u);
      else if (e.name.endsWith(".js") && e.name !== "state.js") {
        const text = fs.readFileSync(u, "utf8");
        // SQL text (ledger-truth.js: "… (p.closed = false or …") is not a JS write
        const hits = text.split("\n").filter((l) => /\.closed\s*=[^=]/.test(l) && !/\b(where|select|and|or)\b.*\.closed\s*=/i.test(l));
        if (hits.length) offenders.push(`${e.name}: ${hits[0].trim()}`);
      }
    }
  };
  walk(root);
  assert.deepEqual(offenders, []);
});
