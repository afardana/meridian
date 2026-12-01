process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";

import { test, mock, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { CommonClient } from "rpc-websockets";
import { Connection } from "@solana/web3.js";
import {
  WS_BACKOFF, WS_TODAY_RECONNECT_INTERVAL_MS, reconnectDelayMs, attemptsInOutage,
  installReconnectBackoff, detectReconnectClient,
} from "../ws-backoff.js";

afterEach(() => { mock.timers.reset(); });

// A fake socket the real rpc-websockets CommonClient drives exactly like web3.js's client:
// { autoconnect: false, max_reconnects: Infinity } and a factory that returns an EventTarget-like object.
function makeClient() {
  const sockets = [];
  let failNext = true;
  const factory = () => {
    const handlers = {};
    const sock = {
      attempt: sockets.length + 1,
      addEventListener: (ev, fn) => { (handlers[ev] ||= []).push(fn); },
      emit: (ev, arg = {}) => { for (const fn of handlers[ev] || []) fn(arg); },
      close() {},
    };
    sockets.push(sock);
    return sock;
  };
  const client = new CommonClient(factory, "ws://fake.invalid", { autoconnect: false, max_reconnects: Infinity });
  return { client, sockets, attemptCount: () => sockets.length, failNext: () => failNext };
}
const failCurrent = (c) => { const s = c.sockets.at(-1); s.emit("error", new Error("refused")); s.emit("close", { code: 1006, reason: "" }); };

test("library facts the mechanism relies on (web3.js client is built like this)", () => {
  const conn = new Connection("http://localhost:1");
  const ws = conn._rpcWebSocket;
  assert.equal(detectReconnectClient(ws), null, "the installed web3.js client passes feature detection");
  assert.equal(ws.reconnect_interval, WS_TODAY_RECONNECT_INTERVAL_MS, "today's reconnect interval is 1000 ms");
  assert.equal(ws.max_reconnects, Infinity);
  assert.equal(ws.current_reconnects, 0);
  const src = fs.readFileSync(new URL("../node_modules/rpc-websockets/dist/index.cjs", import.meta.url), "utf8");
  assert.match(src, /this\.current_reconnects\+\+;[\s\S]{0,260}this\.reconnect_interval/, "the interval is read at each scheduling, after the counter is incremented");
});

test("delays: first 5 retries are exactly today's interval, then double to a 60 s cap, jitter within bounds", () => {
  for (let n = 1; n <= 5; n++) assert.equal(reconnectDelayMs(n, () => 0), WS_TODAY_RECONNECT_INTERVAL_MS);
  for (let n = 1; n <= 5; n++) assert.equal(reconnectDelayMs(n, () => 0.999), WS_TODAY_RECONNECT_INTERVAL_MS);
  const un = (n) => reconnectDelayMs(n, () => 1);
  assert.deepEqual([6, 7, 8, 9, 10, 11, 12, 40].map(un), [2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000]);
  for (let n = 6; n < 30; n++) {
    const lo = reconnectDelayMs(n, () => 0);
    const hi = reconnectDelayMs(n, () => 1);
    assert.ok(lo >= WS_TODAY_RECONNECT_INTERVAL_MS, "never tighter than today");
    assert.ok(hi <= WS_BACKOFF.capMs, "never above the cap");
    assert.ok(lo >= Math.round(hi * 0.8) - 1 && lo <= hi);
    for (const r of [0.1, 0.5, 0.9]) { const d = reconnectDelayMs(n, () => r); assert.ok(d >= lo && d <= hi); }
  }
  assert.equal(reconnectDelayMs(NaN, () => 0.5), 1000);
});

test("24 h outage: attempts per day (documented figures)", () => {
  const day = 24 * 3600 * 1000;
  const noJitter = attemptsInOutage(day, { jitterFactor: 1 });
  const worst = attemptsInOutage(day, { jitterFactor: WS_BACKOFF.minJitterFactor });
  const today = Math.floor(day / WS_TODAY_RECONNECT_INTERVAL_MS);
  assert.equal(today, 86400);
  assert.equal(noJitter, 1448, "no jitter (the fewest)");
  assert.equal(worst, 1808, "all jitter at its minimum (the most)");
  assert.ok(worst < 2000);
});

test("real client: retries follow the schedule, a long outage is bounded, subscriptions' reopen path untouched", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const c = makeClient();
  const handle = installReconnectBackoff(c.client, { random: () => 1, now: () => Date.now() });
  assert.equal(handle.installed, true);
  c.client.on("open", () => handle.noteOpen());
  c.client.connect();
  assert.equal(c.attemptCount(), 1);
  const gaps = [];
  let t0 = Date.now();
  for (let i = 0; i < 14; i++) {
    failCurrent(c);
    const before = c.attemptCount();
    // advance 1 ms at a time would be slow; step to the exact next reconnect time
    let waited = 0;
    while (c.attemptCount() === before && waited < 70_000) { mock.timers.tick(500); waited += 500; }
    gaps.push(waited);
  }
  // 500 ms ticks: delays are multiples of 1000, so the observed waits equal the delays.
  assert.deepEqual(gaps, [1000, 1000, 1000, 1000, 1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000, 60000]);
  assert.equal(c.client.reconnect_interval > 0, true);
});

test("a connection up >= 30 s resets the schedule; one up for 5 s does not", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const c = makeClient();
  const handle = installReconnectBackoff(c.client, { random: () => 1, now: () => Date.now() });
  c.client.on("open", () => handle.noteOpen());
  c.client.connect();
  const step = () => { const b = c.attemptCount(); let w = 0; while (c.attemptCount() === b && w < 70_000) { mock.timers.tick(250); w += 250; } return w; };
  // 8 failures in a row → back-off is at attempt 9
  for (let i = 0; i < 8; i++) { failCurrent(c); step(); }
  // the 9th attempt connects, stays up 5 s, drops
  c.sockets.at(-1).emit("open");
  mock.timers.tick(5_000);
  c.sockets.at(-1).emit("close", { code: 1006, reason: "" });
  assert.equal(step(), 16000, "short-lived connection: the streak continues (attempt 9 → 16 s)");
  // attempt 10 connects and stays up 31 s
  c.sockets.at(-1).emit("open");
  mock.timers.tick(31_000);
  c.sockets.at(-1).emit("close", { code: 1006, reason: "" });
  assert.equal(step(), 1000, "a connection that stayed up >= 30 s starts over at today's interval");
  failCurrent(c);
  assert.equal(step(), 1000);
});

test("a first-ever connection that fails then opens counts its failures", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const c = makeClient();
  const handle = installReconnectBackoff(c.client, { random: () => 1, now: () => Date.now() });
  c.client.on("open", () => handle.noteOpen());
  c.client.connect();
  const step = () => { const b = c.attemptCount(); let w = 0; while (c.attemptCount() === b && w < 70_000) { mock.timers.tick(250); w += 250; } return w; };
  for (let i = 0; i < 6; i++) { failCurrent(c); step(); } // 6 failures
  c.sockets.at(-1).emit("open");
  mock.timers.tick(2_000);
  c.sockets.at(-1).emit("close", { code: 1006, reason: "" }); // 7th failure of the streak
  assert.equal(step(), 4000, "6 earlier failures + this drop = failure 7 → 4 s");
});

test("log lines: one per scheduling up to attempt 10, then at most one per minute", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const c = makeClient();
  const lines = [];
  const handle = installReconnectBackoff(c.client, { random: () => 1, now: () => Date.now(), log: (m) => lines.push(m) });
  c.client.on("open", () => handle.noteOpen());
  c.client.connect();
  const step = () => { const b = c.attemptCount(); let w = 0; while (c.attemptCount() === b && w < 70_000) { mock.timers.tick(500); w += 500; } };
  for (let i = 0; i < 10; i++) { failCurrent(c); step(); }
  assert.equal(lines.length, 10);
  assert.match(lines[0], /^\[WS_HEALTH\] state=reconnecting attempt=1 next_in_ms=1000$/);
  assert.match(lines[9], /attempt=10 next_in_ms=32000/);
  const before = lines.length;
  for (let i = 0; i < 20; i++) { failCurrent(c); step(); } // 20 attempts at the 60 s cap = 20 minutes
  const added = lines.length - before;
  assert.ok(added <= 21 && added >= 19, `about one per minute at the cap, got ${added}`);
});

test("feature detection: a missing / different client keeps today's behaviour with ONE warning", () => {
  const warnings = [];
  const warn = (m) => warnings.push(m);
  for (const bad of [null, {}, { on() {} }, { on() {}, reconnect_interval: 1000 }, { on() {}, reconnect_interval: 1000, current_reconnects: 0, reconnect: false }]) {
    const h = installReconnectBackoff(bad, { warn });
    assert.equal(h.installed, false);
    h.noteOpen(); h.uninstall(); // inert, no throw
  }
  assert.equal(warnings.length, 5);
  assert.ok(warnings.every((w) => /keeps its fixed 1000 ms retry/.test(w)));
  // a frozen property cannot be redefined: warning, no throw, client unchanged
  const frozen = Object.freeze({ on() {}, reconnect_interval: 1000, current_reconnects: 0, reconnect: true });
  const h = installReconnectBackoff(frozen, { warn });
  assert.equal(h.installed, false);
  assert.equal(frozen.reconnect_interval, 1000);
});

test("uninstall restores a plain data property; the accessor never throws into the library", () => {
  const c = makeClient();
  const h = installReconnectBackoff(c.client, {});
  assert.ok(Object.getOwnPropertyDescriptor(c.client, "reconnect_interval").get);
  c.client.setReconnectInterval(5);
  assert.equal(c.client.reconnect_interval, 1000, "later setReconnectInterval is ignored while installed");
  h.uninstall();
  const d = Object.getOwnPropertyDescriptor(c.client, "reconnect_interval");
  assert.equal(d.value, 1000);
  assert.equal("get" in d && d.get !== undefined, false);
  // no prototype was touched
  assert.equal(Object.getOwnPropertyDescriptor(CommonClient.prototype, "reconnect_interval"), undefined);
});

test("the monitor wires it: installed with the health handlers, noteOpen on open, cleared on stop, no timer of its own", () => {
  const src = fs.readFileSync(new URL("../tools/socket-monitor.js", import.meta.url), "utf8");
  assert.match(src, /installReconnectBackoff\(websocket,/);
  assert.match(src, /open: \(\) => \{\s*try \{ _backoff\?\.noteOpen\(\); \}/);
  assert.match(src, /clearTimeout\(wsClient\.reconnect_timer_id\)/);
  const mod = fs.readFileSync(new URL("../ws-backoff.js", import.meta.url), "utf8").replace(/\/\/.*$/gm, "");
  assert.doesNotMatch(mod, /setTimeout|setInterval/, "the module schedules nothing itself; the library's own reconnect timer is the only one");
});
