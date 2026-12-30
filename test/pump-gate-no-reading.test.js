// A 24h read without candles (refused, no place in the queue) is asked again after a minute; one with candles stays 10 min.
import test from "node:test";
import assert from "node:assert/strict";
import { _resetPumpGateCache, getPoolEntryStats, peekPoolEntry } from "../pump-gate.js";

test("an empty read is kept a minute, a real one ten", async () => {
  _resetPumpGateCache();
  const t0 = Date.parse("2026-12-30T00:00:00Z");
  let calls = 0, bars = [];
  const at = (now) => getPoolEntryStats("P", { now, fetchCandles: async () => { calls++; return bars; } });
  await at(t0); await at(t0 + 59_000);
  assert.equal(calls, 1);
  assert.equal(peekPoolEntry("P", t0 + 61_000), null);
  bars = Array.from({ length: 30 }, (_, i) => ({ timestamp: t0 / 1000 - (30 - i) * 3600, open: 1, high: 2, low: 1, close: 1.5, volume: 1 }));
  await at(t0 + 61_000); await at(t0 + 61_000 + 9 * 60_000);
  assert.equal(calls, 2);
  assert.ok(peekPoolEntry("P", t0 + 62_000));
});
