import { test, mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createAgentDecisionStore, DECISION_COLS, MAX_PENDING } from "../db/agent-decision-store.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "agent-journal-")), "j.jsonl");
const row = (i, over = {}) => ({ decision_id: `d${i}`, position_address: "Pos1", asked_at: new Date(1_800_000_000_000 + i * 1000).toISOString(), lane: "standard", urgent: false, outcome: "answered", action: "hold", reason: `r${i}`, latency_ms: 1200.6, active_bin: -560, accepted: true, executed: false, pnl_pct_at_ask: 1.5, model: "gateway/default", ...over });

test("the insert names exactly the columns of the migration", () => {
  const sql = fs.readFileSync(path.join(ROOT, "db/migrations/011_agent_decisions.sql"), "utf8");
  const body = sql.slice(sql.indexOf("(", sql.indexOf("CREATE TABLE")) + 1, sql.indexOf("\n);"));
  const cols = [...body.matchAll(/^ {2}([a-z_0-9]+)\s/gm)].map((m) => m[1]).filter((c) => c !== "id");
  assert.deepEqual(cols, [...DECISION_COLS]);
  const numbers = fs.readdirSync(path.join(ROOT, "db/migrations")).map((f) => f.slice(0, 3));
  assert.equal(new Set(numbers).size, numbers.length, "two migrations share a number");
});

test("pg: rows go out in batches with a timeout on every query; insert returns at once", async () => {
  const calls = [];
  const s = createAgentDecisionStore({ backend: "pg", file: tmp(), query: async (q) => { calls.push(q); return { rows: [] }; } });
  for (let i = 0; i < 120; i++) assert.equal(s.insert(row(i, { latency_ms: "abc" })), undefined);
  assert.equal(calls.length, 0);
  await s.flush();
  assert.deepEqual(calls.map((c) => c.values.length / DECISION_COLS.length), [50, 50, 20]);
  assert.ok(calls.every((c) => c.query_timeout === 15_000 && /ON CONFLICT \(decision_id\) DO NOTHING/.test(c.text)));
  assert.equal(calls[0].values[DECISION_COLS.indexOf("latency_ms")], null);
  assert.equal(s.stats().written, 120); s.stop();
});

test("pg: table absent or a hung query → the rows are in the file, one log line per 10 min, nothing throws", async () => {
  const file = tmp(), logs = [];
  let clock = 0;
  const s = createAgentDecisionStore({ backend: "pg", file, now: () => clock, log: (_c, l) => logs.push(l), query: async () => { throw Object.assign(new Error('relation "agent_decisions" does not exist'), { code: "42P01" }); } });
  for (let k = 0; k < 3; k++) { s.insert(row(k)); await s.flush(); }
  assert.equal(logs.length, 1); assert.match(logs[0], /npm run db:migrate/);
  clock = 11 * 60_000; s.insert(row(3)); await s.flush();
  assert.equal(logs.length, 2);
  assert.equal(fs.readFileSync(file, "utf8").trim().split("\n").length, 4);
  assert.equal(await s.recent("Pos1"), null); s.stop();

  const hung = createAgentDecisionStore({ backend: "pg", file: tmp(), writeTimeoutMs: 20, query: () => new Promise(() => {}) });
  hung.insert(row(1));
  await hung.flush();
  assert.equal(hung.stats().to_file, 1); hung.stop();
});

test("pg: a dead database cannot grow the queue", () => {
  const logs = [];
  const s = createAgentDecisionStore({ backend: "pg", file: tmp(), log: (_c, l) => logs.push(l), query: () => new Promise(() => {}) });
  for (let i = 0; i < MAX_PENDING + 500; i++) s.insert(row(i));
  assert.equal(s.stats().pending, MAX_PENDING); assert.equal(s.stats().dropped, 500); assert.equal(logs.length, 1); s.stop();
});

test("the drain timer stops and does not come back after stop", async (t) => {
  mock.timers.enable({ apis: ["setInterval"] }); t.after(() => mock.timers.reset());
  let n = 0;
  const s = createAgentDecisionStore({ backend: "pg", file: tmp(), query: async () => { n++; return { rows: [] }; } });
  s.insert(row(1)); mock.timers.tick(5_000); await new Promise((r) => setImmediate(r));
  assert.equal(n, 1);
  s.stop(); s.insert(row(2)); mock.timers.tick(60_000); await new Promise((r) => setImmediate(r));
  assert.equal(n, 1);
  await s.flush(); assert.equal(n, 2); // the shutdown flush still writes it
  s.start(); s.insert(row(3)); mock.timers.tick(5_000); await new Promise((r) => setImmediate(r));
  assert.equal(n, 3); s.stop();
});

test("json: append-only file; /why gets the last answers of that position, newest first; torn lines are skipped", async () => {
  const file = tmp();
  const s = createAgentDecisionStore({ backend: "json", file });
  assert.deepEqual(await s.recent("Pos1"), []);
  for (let i = 0; i < 6; i++) s.insert(row(i, i === 5 ? { outcome: "unusable" } : i === 0 ? { position_address: "Pos2" } : {}));
  fs.appendFileSync(file, '{"decision_id":"torn');
  assert.deepEqual((await s.recent("Pos1", 2)).map((r) => r.reason), ["r4", "r3"]);
  assert.deepEqual((await s.recent("Pos2"))[0], { at: row(0).asked_at, action: "hold", family: null, reason: "r0", valid: true, executed: false, refused_why: null, pnl_shown_pct: 1.5, model: "gateway/default", latency_ms: row(0).latency_ms });
  assert.equal((await s.since(row(3).asked_at)).length, 3);
  for (const bad of [null, {}, { decision_id: "x" }, 5]) s.insert(bad);
  assert.equal((await s.since("0")).length, 6);
});

test("json: an unwritable file is a log line, not an error", () => {
  const logs = [];
  const s = createAgentDecisionStore({ backend: "json", file: "/nonexistent-dir/x.jsonl", log: (_c, l) => logs.push(l) });
  s.insert(row(1)); s.insert(row(2));
  assert.equal(logs.length, 1);
});
