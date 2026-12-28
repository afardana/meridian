import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { deferralRows, formatTable, gradePositionAgent } from "../scripts/experiments/position-agent-grade.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const NOW = Date.parse("2027-01-10T00:00:00Z");
const def = (cls, grant, end, ended_by = "expired", at = "2027-01-05T00:00:00Z") => ({ class: cls, family: cls === "stop" ? "stop_loss" : "trailing_tp", grant_pnl_pct: grant, end_pnl_pct: end, ended_by, started_at: at });
const rec = (deferrals, over = {}) => ({ position: "P", pool: "Pool", pool_name: "A-SOL", amount_sol: 2, pnl_pct: 1, recorded_at: "2027-01-05T01:00:00Z", agent: { deferrals, windows: { count: 2, timeouts: 1, total_wait_ms: 900 } }, ...over });

test("a deferral is scored against the rule; a recovered one at the end of the position, without counting twice", () => {
  const rows = deferralRows([rec([def("soft", 4, 6)]), rec([def("stop", -22.5, -26, "floor")]), rec([def("soft", 4, 5, "recovered"), def("soft", 7, 6.5)], { pnl_pct: 6.5 }), rec([def("soft", 4, 5, "recovered")], { pnl_pct: -8 })]);
  assert.deepEqual(rows.map((r) => [r.delta_pp, r.delta_sol]), [[2, 0.04], [-3.5, -0.07], [3, 0.06], [-0.5, -0.01], [-12, -0.24]]);
});

test("verdicts: soft and stop apart, too few cases are never judged, the best case may not carry the sum", () => {
  const g = gradePositionAgent({ records: [...Array.from({ length: 5 }, () => rec([def("soft", 4, 5)])), rec([def("stop", -22.5, -10)])], now: NOW });
  assert.equal(g.deferrals.soft.verdict, "keep"); assert.equal(g.deferrals.stop.verdict, "too_few"); assert.equal(g.review_due, false);
  const carried = gradePositionAgent({ records: [rec([def("soft", 4, 60)]), ...Array.from({ length: 4 }, () => rec([def("soft", 4, 3)]))], now: NOW });
  assert.equal(carried.deferrals.soft.verdict, "propose_off");
  const worse = gradePositionAgent({ records: Array.from({ length: 5 }, () => rec([def("stop", -22.5, -26, "floor")])), now: NOW });
  assert.equal(worse.deferrals.stop.verdict, "propose_off"); assert.match(worse.tripwires[0], /^1: 5 stop-class/);
  assert.equal(gradePositionAgent({ records: Array.from({ length: 20 }, () => rec([def("soft", 4, 3)])), now: NOW }).review_due, true);
  assert.equal(gradePositionAgent({ records: [rec([def("soft", 4, 3, "expired", "2026-12-20T00:00:00Z")])], now: NOW }).review_due, true);
});

test("agent closes: the pool path after the close, else the probes of the record", () => {
  const close = (over) => rec([], { exit_family: "agent", ...over });
  const t = Date.parse("2027-01-05T01:00:00Z");
  const ticks = [0, 30, 60, 180].map((m, i) => ({ pool_address: "Pool", at: new Date(t + m * 60_000).toISOString(), seen: true, active_bin: 100 + i * 10, bin_step: 100, price: 1 + i * 0.1 }));
  const g = gradePositionAgent({ records: [close({}), close({ pool: "Other", post_close: { m60: { pct: -12 } } }), close({ pool: "Third" })], ticks, now: NOW });
  assert.deepEqual(g.closes.rows.map((r) => r.verdict), ["early", "good", null]);
  assert.deepEqual(g.closes.rows[0].price_after_pct, { 30: 10, 60: 20, 180: 30 });
  assert.equal(g.closes.verdict, "too_few");
});

test("journal figures and the unusable-share tripwire cover the last days only", () => {
  const j = (outcome, daysAgo, over = {}) => ({ lane: "standard", outcome, action: outcome === "answered" ? "hold" : null, latency_ms: 4_000, asked_at: new Date(NOW - daysAgo * 86_400_000).toISOString(), mode: "on", ...over });
  const g = gradePositionAgent({ journal: [j("answered", 1), j("answered", 2, { latency_ms: 9_000 }), j("late", 1), j("not_asked", 1), j("unusable", 20)], now: NOW });
  assert.deepEqual([g.answers.questions, g.answers.bad_share, g.answers.standard.p50_ms, g.answers.standard.p95_ms, g.days_live], [3, 0.333, 4_000, 9_000, 20]);
  assert.match(g.tripwires[0], /^4: 33 %/);
});

test("nothing at all is a table without verdicts; odd records do not throw", () => {
  for (const records of [[], [null, {}, { agent: 5 }, { agent: {} }, { agent: { deferrals: [null, {}] } }, { exit_family: "agent" }]]) assert.match(formatTable(gradePositionAgent({ records, now: NOW })), /too_few/);
});

test("the command line reads an export and a journal file", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-table-"));
  fs.writeFileSync(path.join(dir, "p.json"), JSON.stringify([rec([def("soft", 4, 6)])]));
  fs.writeFileSync(path.join(dir, "j.jsonl"), `${JSON.stringify({ lane: "urgent", outcome: "answered", action: "defer", latency_ms: 3000, asked_at: new Date().toISOString(), mode: "on" })}\n{"torn`);
  const run = (...a) => spawnSync(process.execPath, [path.join(ROOT, "scripts/experiments/position-agent-table.js"), ...a], { encoding: "utf8" });
  const ok = run("--input", path.join(dir, "p.json"), "--journal", path.join(dir, "j.jsonl"));
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /\| soft \| 1\/1 \| 0\.04 /); assert.match(ok.stdout, /defer 1/);
  assert.equal(run().status, 2); assert.equal(run("--input", path.join(dir, "none")).status, 2);
});
