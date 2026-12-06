// report.js publishes the dashboard-report doc every management cycle. It used to read today's
// and yesterday's logs/agent-*.log in full to fill `crash_shadow_count_48h` (always 0: the
// tag is upper-cased by the logger). 2026-12-01, efficiency review P4: no file is read and the
// field is gone; everything else in the document is unchanged.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { publishDashboardReport } from "../report.js";
import { dataPath, repoPath } from "../repo-root.js";
import { MARKET_PNL_FIELDS } from "../market-pnl.js";

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "report-doc-before-p4.json");
const FIXED_POSITIONS = [{
  pair: "AAA-SOL", pool: "poolA", position: "posA", in_range: true, minutes_out_of_range: 0, age_minutes: 12,
  lower_bin: -10, upper_bin: 10, active_bin: 0, pnl_pct: 1.5, pnl_pct_derived: 1.4, pnl_usd: 0.01,
  total_value_usd: 0.5, fee_per_tvl_24h: 3, bin_step: 100, trailing_active: false, stop_pct: -15,
}];

function publishAndRead() {
  publishDashboardReport({ positions: FIXED_POSITIONS, actions: null, nextScreenSec: 42 });
  return JSON.parse(fs.readFileSync(dataPath("dashboard-report.json"), "utf8"));
}

test("publishing reads nothing under logs/", () => {
  const logsDir = repoPath("logs");
  const real = { readFileSync: fs.readFileSync, readdirSync: fs.readdirSync, existsSync: fs.existsSync };
  const touched = [];
  const under = (p) => typeof p === "string" && path.resolve(p).startsWith(logsDir + path.sep);
  fs.readFileSync = (p, ...a) => { if (under(p)) { touched.push(p); throw new Error("logs read"); } return real.readFileSync(p, ...a); };
  fs.readdirSync = (p, ...a) => { if (under(p) || path.resolve(String(p)) === logsDir) { touched.push(p); throw new Error("logs read"); } return real.readdirSync(p, ...a); };
  fs.existsSync = (p) => { if (under(p) || path.resolve(String(p)) === logsDir) touched.push(p); return real.existsSync(p); };
  let doc;
  try { doc = publishAndRead(); } finally { Object.assign(fs, real); }
  assert.deepEqual(touched, []);
  assert.ok(doc.ts);
});

test("published document equals the pre-change one except crash_shadow_count_48h and crash_fast_path_enabled", () => {
  const before = JSON.parse(fs.readFileSync(FIXTURE, "utf8"));
  const after = publishAndRead();
  assert.equal("crash_shadow_count_48h" in after, false);
  delete before.ts; delete after.ts;
  delete before.crash_shadow_count_48h;
  // 2026-12-06: the crash / rug exit rules were removed, and with them the crash_fast_path_enabled flag.
  assert.equal("crash_fast_path_enabled" in after, false);
  delete before.crash_fast_path_enabled;
  // 2026-12-02: the display-only market-price fields (market-pnl.js) were added to every row later.
  for (const row of after.positions) for (const k of MARKET_PNL_FIELDS) { assert.equal(row[k], null, k); delete row[k]; }
  // 2026-12-06: take profit on HOLD (hold-take-profit.js) adds hold_take_profit_pct to every row (null unless held in enforce).
  for (const row of after.positions) { assert.equal(row.hold_take_profit_pct, null); delete row.hold_take_profit_pct; }
  assert.deepEqual(after, before);
});
