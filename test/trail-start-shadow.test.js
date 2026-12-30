// Higher trailing start, log only (trail-start-shadow.js, 2026-12-30).
process.env.PERSIST_BACKEND = "json";
process.env.DRY_RUN = "true";
process.env.OPENAI_API_KEY = "mock-key";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
const S = await import("../state.js");
const T = await import("../trail-start-shadow.js");
const { config } = await import("../config.js");
const { buildPerfRecord } = await import("../perf-record.js");
const D = await import("./position-step-diff.js");
after(() => { D.cleanup(); setTimeout(() => process.exit(), 200).unref(); });

const SOL = "So11111111111111111111111111111111111111112";
const mgmt = { ...config.management, stopLossPct: -22.5, youngStopEnabled: false, firstEntryProbationMode: "off", trailingTriggerPct: 2.2, trailingDropPct: 1, takeProfitPct: 45, trailStartShadowMode: "shadow" };
let n = 0;
const open = (peak) => {
  const a = `TEST_TRAIL_START_${n++}`;
  S.trackPosition({ position: a, pool: "POOL_TS", pool_name: "TS-SOL", amount_sol: 2, strategy: "spot", bin_range: { min: 10, max: 12 }, active_bin: 11, bin_step: 100 });
  S.getTrackedPosition(a).peak_pnl_pct = peak;
  return a;
};
// three bins of equal liquidity (0.5 SOL at their own price), the active one is the middle: 0.5 + 0.25 SOL, the rest tokens
const px = (b) => 1.01 ** b;
const row = (over = {}) => ({ pnl_pct: 1.4, active_bin: 11, bin_step: 100, lower_bin: 10, upper_bin: 12, price_active: px(11), price_lower: px(10), token_y_mint: SOL, deposit_sol: 2,
  liq_y_amount: 0.75, liq_x_amount: 0.25 / px(11) + 0.5 / px(12), bins: [10, 11, 12].map((b) => ({ b, v: 1, s: "y" })), ...over });
const record = (a, reason) => buildPerfRecord({ source: "closed_api", tracked: S.getTrackedPosition(a), close: { position: a, pool: "POOL_TS", pool_name: "TS-SOL", minutes_held: 10, minutes_oor: 0, close_reason: reason, pnl_pct: 1.3 } });

test("a live trailing close is stamped with the starts that would have held on, and with the position's bins", () => {
  const a = open(3.2);
  const s = S.noteTrailStartShadowFire(a, row(), 5, mgmt, Date.parse("2027-01-05T00:00:00Z"));
  assert.deepEqual(s, {
    at: "2027-01-05T00:00:00.000Z", base_fee_pct: 5, live_start_pct: 2.2, drop_pct: 1, peak_pct: 3.2, fire_pct: 1.4, held_starts: [4, 5],
    stop_pct: -22.5, take_profit_pct: 45, pct_base_sol: 2, active_bin: 11, bin_step: 100,
    contents: { from_bin: 10, weights: [1000, 1000, 1000], value_sol: Number((1 + 0.5 / 1.01).toFixed(6)), value_bin: 11 },
  });
  assert.deepEqual(record(a, "Trailing TP: peak 3.20% → 1.40%").trail_start_shadow, s);
  assert.equal("trail_start_shadow" in record(a, "Stop loss: PnL -23%"), false, "a stamp left by a failed close");
  assert.equal(T.trailStartLine("TS-SOL", s), "[TRAIL_START_SHADOW] TS-SOL: trailing closes at 1.40% after a peak of 3.20% (start 2.2%, pool fee 5%); a start at 4 / 5% would have held on (trailStartShadowMode=shadow)");
});

test("a confirming re-read moved the active bin: the value keeps the bin of its own scan", () => {
  const s = S.noteTrailStartShadowFire(open(3.2), row({ active_bin: 9 }), 5, mgmt);
  assert.equal(s.active_bin, 9);
  assert.equal(s.contents.value_bin, 11);
});

test("peak over every start, missing data, mode off, a corrupt row", () => {
  const all = S.noteTrailStartShadowFire(open(6), row(), 5, mgmt);
  assert.deepEqual(all.held_starts, []);
  assert.equal("contents" in all, false);
  for (const bad of [{ bins: undefined }, { bins: [] }, { liq_x_amount: null, liq_y_amount: null }, { price_active: null }, { price_lower: null }, { token_y_mint: "USDC" }, { bins: [{ b: 10, v: 1 }, { b: 12, v: 1 }] }]) {
    const s = S.noteTrailStartShadowFire(open(3), row(bad), null, mgmt);
    assert.equal(s.contents, null, JSON.stringify(bad));
    assert.equal(s.base_fee_pct, null);
  }
  const off = open(3);
  assert.equal(S.noteTrailStartShadowFire(off, row(), 5, { ...mgmt, trailStartShadowMode: "off" }), null);
  assert.equal("trail_start_shadow" in S.getTrackedPosition(off), false);
  assert.equal(S.noteTrailStartShadowFire(open(null), row(), 5, mgmt), null);
  assert.doesNotThrow(() => S.noteTrailStartShadowFire(open(3), null, 5, mgmt));
});

test("no rule reads the field and no prompt names the key", async () => {
  const root = new URL("..", import.meta.url).pathname;
  const files = [...fs.readdirSync(root), ...fs.readdirSync(path.join(root, "tools")).map((f) => `tools/${f}`)].filter((f) => f.endsWith(".js"));
  const users = files.filter((f) => /\btrail_start_shadow\b/.test(fs.readFileSync(path.join(root, f), "utf8").replace(/\/\/.*$/gm, "").replace(/log\("trail_start_shadow"/g, "")));
  assert.deepEqual(users, ["state.js", "trail-start-shadow.js"]);
  assert.equal(fs.readFileSync(path.join(root, "state.js"), "utf8").match(/pos\.trail_start_shadow/g).length, 1, "state.js only writes it");
  const { buildSystemPrompt } = await import("../prompt.js");
  for (const role of ["SCREENER", "MANAGER", "GENERAL"]) assert.ok(!buildSystemPrompt(role, { sol: 1 }, { positions: [] }).includes("trailStart"), role);
});

// Whole-tree differential: the real poller and management loops over random books, with a restart in the middle.
test("same ticks, mode off and shadow: identical exits, tool calls, messages, rows and records apart from the stamp", async () => {
  const strip = (runs) => runs.map((r) => ({
    out: r.out.filter((o) => !(o[0] === "log" && o[1] === "trail_start_shadow")).map((o) => { if (o[0] === "row") delete o[1].trail_start_shadow; return o; }),
    records: r.records.map((x) => { delete x.trail_start_shadow; return x; }),
  }));
  let stamped = 0, held = 0;
  for (const b of D.batches(24, 6)) {
    const [off, on] = await Promise.all(["off", "shadow"].map((m) => D.runTree(D.WT, b, { management: { trailStartShadowMode: m } })));
    assert.ok(!JSON.stringify(off).includes("trail_start_shadow"), "off: nothing is written or logged");
    for (const r of on) for (const rec of r.records) if (rec.trail_start_shadow) { stamped++; if (rec.trail_start_shadow.held_starts.length) held++; }
    assert.equal(D.firstDifference(strip(off), strip(on)), null, `books ${b.join(",")}`);
  }
  assert.ok(stamped > 5 && held > 2, JSON.stringify({ stamped, held }));
});
