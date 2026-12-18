process.env.OPENAI_API_KEY = "mock-key";
process.env.OPENROUTER_API_KEY = "mock-key";
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// Grace backstop stop (grace-backstop.js, 2026-12-18; docs/experiments/grace-backstop-stop.md).
// While a profit grace pauses the stops (profitGraceStopLossMode=paused), a reading at or under
// graceBackstopStopPct (−20) still counts: shadow logs / records, enforce closes through the
// stop loss's own path, off changes nothing.

const GB = await import("../grace-backstop.js");
const S = await import("../state.js");
const { buildPerfRecord } = await import("../perf-record.js");
const { exitFamilyFromReason, classifyOutcome } = await import("../lessons.js");
const PS = await import("../post-stop-cooldown.js");
const { config, reloadScreeningThresholds } = await import("../config.js");
await S.ensureStateInitialized();

const mgmt = (mode, over = {}) => ({
  trailingTakeProfit: true, trailingTriggerPct: 2, trailingDropPct: 1.5, trailingMinPnlPct: null, trailingOvershootPct: 0.5,
  stopLossPct: -15, twapGuardEnabled: false, adoptedProfitGraceMinutes: 60, harvestStraddleGraceMinutes: 60,
  graceBackstopStopMode: mode, graceBackstopStopPct: -20, ...over,
});
const data = (pnl, over = {}) => ({ pnl_pct: pnl, effective_pnl_pct: pnl, in_range: true, active_bin: 50, lower_bin: 0, upper_bin: 100, pnl_basis: "sol", pnl_management_ready: true, pnl_quality: "valid", ...over });
const minsAgo = (m) => new Date(Date.now() - m * 60_000).toISOString();
const done = (P) => { try { S.closeTrackedPosition(P, "test"); } catch {} };
function captureLogs(fn) {
  const lines = [];
  const orig = console.error;
  const origLog = console.log;
  console.error = (...a) => { lines.push(a.join(" ")); };
  console.log = (...a) => { lines.push(a.join(" ")); };
  try { fn(); } finally { console.error = orig; console.log = origLog; }
  return lines;
}
let seq = 0;
function adopted(name = "MAN-SOL") {
  const P = `GBS_${Date.now()}_${seq++}`;
  S.trackPosition({ position: P, pool: `POOL_${P}`, pool_name: name, strategy: "manual", amount_sol: 1, initial_value_usd: 1, bin_range: { min: 0, max: 100 }, active_bin: 90, adopted: true });
  return P; // adopted_at = now → 60 min of grace
}
function botPos() {
  const P = `GBB_${Date.now()}_${seq++}`;
  S.trackPosition({ position: P, pool: `POOL_${P}`, pool_name: "BOT-SOL", strategy: "spot", amount_sol: 0.5, initial_value_usd: 0.5, bin_range: { min: 0, max: 100 }, active_bin: 90 });
  return P;
}
// Poller order: confirmPeak → evaluator → registerExitSignal (the poller's confirm count is 2).
function tick(P, pnl, m, over = {}) {
  const d = data(pnl, over);
  if (!d.pnl_pct_suspicious) S.confirmPeak(P, pnl, 2);
  const exit = S.updatePnlAndCheckExits(P, d, m);
  const reg = S.registerExitSignal(P, exit?.action ?? null, exit?.confirm_ticks ?? 2, null, { fresh: true });
  return { exit, reg };
}

// ── config reader ───────────────────────────────────────────────────────────────────────────────
test("config reader: modes, pct range, one warning per invalid value", () => {
  assert.deepEqual(GB.graceBackstopConfig({}), { mode: "shadow", pct: -20 });
  for (const [m, want] of [["off", "off"], ["shadow", "shadow"], ["enforce", "enforce"], ["ENFORCE", "shadow"], [" enforce", "shadow"], ["bogus", "shadow"], [null, "shadow"], [1, "shadow"]]) {
    assert.equal(GB.graceBackstopConfig({ graceBackstopStopMode: m }).mode, want, String(m));
  }
  const warns = [];
  const warn = (s) => warns.push(s);
  for (const [v, want] of [[-25, -25], ["-30", -30], [-60, -60], [-5, -5], [-20.5, -20.5]]) {
    assert.equal(GB.graceBackstopConfig({ graceBackstopStopPct: v }, { warn }).pct, want, String(v));
  }
  assert.equal(warns.length, 0);
  for (const v of [-61, -4.9, 0, 10, NaN, Infinity, "abc", "", null, true, [-20], { x: 1 }]) {
    assert.equal(GB.graceBackstopConfig({ graceBackstopStopPct: v }, { warn }).pct, -20, String(v));
  }
  const before = warns.length;
  assert.ok(before >= 11, `one warning per invalid value (${before})`);
  GB.graceBackstopConfig({ graceBackstopStopPct: -61 }, { warn });
  assert.equal(warns.length, before, "the same value warns once");
  assert.match(warns[0], /^\[GRACE_BACKSTOP\] graceBackstopStopPct -61 is invalid \(a number from -60 to -5 expected\) — using the default -20$/);
  for (const v of [-60, -5, "-20", -33.3]) assert.equal(GB.isValidGraceBackstopPct(v), true, String(v));
  for (const v of [-60.01, -4.99, 0, null, undefined, "", "x", NaN]) assert.equal(GB.isValidGraceBackstopPct(v), false, String(v));
});

test("update_config takes the mode off | shadow only and never the pct; load and hot reload use the reader", async () => {
  const { executeTool } = await import("../tools/executor.js");
  const before = { mode: config.management.graceBackstopStopMode, pct: config.management.graceBackstopStopPct };
  assert.equal(before.mode, "shadow", "default without user-config: shadow");
  assert.equal(before.pct, -20);
  try {
    assert.equal((await executeTool("update_config", { changes: { graceBackstopStopMode: "off" }, reason: "test" })).success, true);
    assert.equal(config.management.graceBackstopStopMode, "off");
    await executeTool("update_config", { changes: { graceBackstopStopMode: "enforce" }, reason: "test" });
    assert.equal(config.management.graceBackstopStopMode, "off", "enforce is rejected by update_config (operator only)");
    assert.equal((await executeTool("update_config", { changes: { graceBackstopStopMode: "shadow" }, reason: "test" })).success, true);
    assert.equal(config.management.graceBackstopStopMode, "shadow");
    const r = await executeTool("update_config", { changes: { graceBackstopStopPct: -25 }, reason: "test" });
    assert.notEqual(r.success, true, "the pct is operator-only: not an update_config key");
    assert.equal(config.management.graceBackstopStopPct, -20);
    reloadScreeningThresholds({ graceBackstopStopMode: "enforce", graceBackstopStopPct: -30 });
    assert.deepEqual([config.management.graceBackstopStopMode, config.management.graceBackstopStopPct], ["enforce", -30], "hot reload from user-config.json takes both");
    reloadScreeningThresholds({ graceBackstopStopMode: "ENFORCE", graceBackstopStopPct: 3 });
    assert.deepEqual([config.management.graceBackstopStopMode, config.management.graceBackstopStopPct], ["shadow", -20], "unknown → shadow, invalid → -20");
  } finally {
    config.management.graceBackstopStopMode = before.mode;
    config.management.graceBackstopStopPct = before.pct;
  }
  const defs = fs.readFileSync(new URL("../tools/definitions.js", import.meta.url), "utf8");
  assert.match(defs, /graceBackstopStopMode \(off\|shadow — [^)]*enforce and its threshold are operator-only in user-config\.json\)/);
  assert.doesNotMatch(defs, /graceBackstopStopPct/);
  const ex = fs.readFileSync(new URL("../tools/executor.js", import.meta.url), "utf8");
  assert.doesNotMatch(ex, /graceBackstopStopPct: \[/, "not in CONFIG_MAP");
});

test("the threshold in force is never tighter than the live stop loss", () => {
  assert.equal(GB.effectiveGraceBackstopPct(-5, -15), -15);
  assert.equal(GB.effectiveGraceBackstopPct(-20, -15), -20);
  assert.equal(GB.effectiveGraceBackstopPct(-20, -25), -25);
  assert.equal(GB.effectiveGraceBackstopPct(-20, null), -20);
  assert.equal(GB.effectiveGraceBackstopPct(-20, undefined), -20);
  assert.equal(GB.effectiveGraceBackstopPct(-20, 5), -20, "a non-negative stop is ignored");
  assert.equal(GB.effectiveGraceBackstopPct(-20, NaN), -20);
  assert.equal(GB.effectiveGraceBackstopPct(-20, "-30"), -30);
  // in the evaluator: pct −5 with stopLossPct −15 → −15 in force
  const P = adopted();
  const m = mgmt("shadow", { graceBackstopStopPct: -5 });
  try {
    assert.equal(tick(P, -10, m).exit, null);
    assert.equal(S.getTrackedPosition(P).grace_backstop, undefined, "-10 is above the −15 in force");
    const lines = captureLogs(() => assert.equal(tick(P, -15.2, m).exit, null));
    assert.ok(lines.some((l) => l.includes("[GRACE_BACKSTOP_SHADOW] would-close MAN-SOL: PnL -15.20% ≤ -15%")));
    assert.equal(S.getTrackedPosition(P).grace_backstop.threshold_pct, -15);
  } finally { done(P); }
});

// ── the reason, the family, the exit object ────────────────────────────────────────────────────
test("reason: prefix, family grace_backstop, no out-of-range / volume words", () => {
  const r = GB.graceBackstopReason(-21.3, -20, 40.2);
  assert.equal(r, "Grace backstop stop: PnL -21.30% <= -20% inside the profit grace (stop loss paused; 41 min left)");
  for (const w of ["oor", "below", "floor", "above", "volume"]) assert.ok(!r.toLowerCase().includes(w), w);
  assert.equal(exitFamilyFromReason(r), "grace_backstop", "matched before 'stop loss'");
  assert.equal(S.EXIT_FAMILY_BY_ACTION.GRACE_BACKSTOP_STOP, "grace_backstop");
  assert.ok(S.URGENT_EXIT_ACTIONS.has("GRACE_BACKSTOP_STOP"));
  assert.equal(classifyOutcome({ pnl_pct: -21.3, exit_family: "grace_backstop", initial_value_usd: 1, fees_earned_usd: 0 }), "failure");
  assert.equal(classifyOutcome({ pnl_pct: -21.3, close_reason: r, initial_value_usd: 1, fees_earned_usd: 0 }), "failure");
  assert.ok(PS.POST_STOP_FAMILIES.includes("grace_backstop"));
  assert.equal(GB.graceBackstopShadowLine("MAN-SOL", -21.3, -20, 40.2), "[GRACE_BACKSTOP_SHADOW] would-close MAN-SOL: PnL -21.30% ≤ -20% inside the profit grace, 41 min left (graceBackstopStopMode=shadow)");
  const idx = fs.readFileSync(new URL("../index.js", import.meta.url), "utf8");
  assert.match(idx, /grace_backstop: "Grace backstop stop"/, "Telegram label");
});

// ── shadow ──────────────────────────────────────────────────────────────────────────────────────
test("shadow: no exit, one would-close line per position, the record follows the readings", () => {
  const P = adopted();
  const m = mgmt("shadow");
  try {
    let lines = captureLogs(() => {
      assert.equal(tick(P, -16, m).exit, null);
      assert.equal(S.getTrackedPosition(P).grace_backstop, undefined, "-16: the backstop is not reached");
      assert.equal(tick(P, -21, m).exit, null);
      assert.equal(tick(P, -22.5, m).exit, null);
    });
    const hit = lines.filter((l) => l.includes("[GRACE_BACKSTOP_SHADOW]"));
    assert.equal(hit.length, 1);
    assert.match(hit[0], /\[GRACE_BACKSTOP_SHADOW\] would-close MAN-SOL: PnL -21\.00% ≤ -20% inside the profit grace, 60 min left \(graceBackstopStopMode=shadow\)/);
    assert.ok(lines.some((l) => l.includes("[GRACE_STOP_PAUSED]")), "the grace's own capture still works");
    lines = captureLogs(() => {
      assert.equal(tick(P, -12, m).exit, null);
      assert.equal(tick(P, -25, m).exit, null);
    });
    assert.ok(!lines.some((l) => l.includes("[GRACE_BACKSTOP_SHADOW]")), "once per position");
    const pos = S.getTrackedPosition(P);
    const r = pos.grace_backstop;
    assert.deepEqual([r.mode, r.threshold_pct, r.pnl_pct, r.worst_pnl_pct, r.would_fire_count, r.last_signal_at, r.grace_kind, r.grace_remaining_min],
      ["shadow", -20, -21, -25, 2, null, "adoption", 60]);
    assert.equal(r.grace_started_at, pos.adopted_at, "the adoption grace starts at adopted_at");
    assert.equal(typeof r.first_at, "string");
    assert.equal(pos.grace_stop_paused.worst_pnl_pct, -25, "grace_stop_paused unchanged in behaviour");
    const rec = buildPerfRecord({ source: "closed_api", tracked: pos, close: { position: P, pool: pos.pool, pool_name: "MAN-SOL", minutes_held: 3, minutes_oor: 0 } });
    assert.deepEqual(Object.keys(rec.grace_backstop).sort(), ["first_at", "grace_kind", "grace_remaining_min", "grace_started_at", "last_signal_at", "mode", "pnl_pct", "threshold_pct", "worst_pnl_pct", "would_fire_count"]);
    assert.equal("below" in rec.grace_backstop, false, "the working flag is not in the record");
  } finally { done(P); }
});

// ── enforce ─────────────────────────────────────────────────────────────────────────────────────
test("enforce: fires on the poller only after two distinct valuations, urgent, through the stop's own path", () => {
  const P = adopted();
  const m = mgmt("enforce");
  try {
    assert.equal(tick(P, -19.9, m).exit, null, "above the line: nothing");
    const t1 = tick(P, -21.3, m);
    assert.equal(t1.exit?.action, "GRACE_BACKSTOP_STOP");
    assert.deepEqual([t1.exit.rule, t1.exit.family, t1.exit.urgent, t1.exit.confirm_ticks], ["grace_backstop", "grace_backstop", true, null]);
    assert.match(t1.exit.reason, /^Grace backstop stop: PnL -21\.30% <= -20% inside the profit grace \(stop loss paused; 60 min left\)$/);
    assert.deepEqual([t1.reg.fire, t1.reg.count], [false, 1], "the first valuation does not fire");
    const t2 = tick(P, -21.6, m);
    assert.equal(t2.exit?.action, "GRACE_BACKSTOP_STOP");
    assert.equal(t2.reg.fire, true, "the second distinct valuation fires");
    const pos = S.getTrackedPosition(P);
    assert.equal(pos.grace_backstop.mode, "enforce");
    assert.equal(typeof pos.grace_backstop.last_signal_at, "string");
    const rec = buildPerfRecord({ source: "closed_api", tracked: pos, close: { position: P, pool: pos.pool, pool_name: "MAN-SOL", minutes_held: 3, minutes_oor: 0, close_reason: t2.exit.reason } });
    assert.equal(rec.grace_backstop.last_signal_at, pos.grace_backstop.last_signal_at);
    // a repeated valuation does not fire
    const Q = adopted();
    try {
      tick(Q, -22, m);
      const exit = S.updatePnlAndCheckExits(Q, data(-22), m);
      assert.equal(S.registerExitSignal(Q, exit.action, exit.confirm_ticks ?? 2, null, { fresh: false }).fire, false);
    } finally { done(Q); }
  } finally { done(P); }
});

test("enforce: a straddle's profit_grace_until counts as a grace; the TWAP guard still gates the exit", () => {
  const P = botPos();
  const m = mgmt("enforce", { twapGuardEnabled: true, twapGuardTicks: 5, twapGuardDeviationPct: 8, twapGuardMaxDeferrals: 2 });
  try {
    const pos = S.getTrackedPosition(P);
    pos.deployed_at = minsAgo(30);
    pos.profit_grace_until = new Date(Date.now() + 40 * 60_000).toISOString();
    for (const v of [-2, -2.1, -2, -2.2, -2.1]) S.updatePnlAndCheckExits(P, data(v), m);
    assert.equal(S.updatePnlAndCheckExits(P, data(-21), m), null, "a wild single tick is deferred by the TWAP guard");
    assert.equal(S.getTrackedPosition(P).grace_backstop.last_signal_at, null);
    assert.equal(S.getTrackedPosition(P).grace_backstop.grace_kind, "straddle");
  } finally { done(P); }
});

test("never: outside a grace, with profitGraceStopLossMode=active, on HOLD, on an untrusted reading; mode off", () => {
  const e = mgmt("enforce");
  // no grace: the plain stop loss applies, not the backstop
  let P = botPos();
  try { assert.equal(S.updatePnlAndCheckExits(P, data(-21), e)?.action, "STOP_LOSS"); assert.equal(S.getTrackedPosition(P).grace_backstop, undefined); } finally { done(P); }
  // mode active: the normal stop fires inside the grace
  P = adopted();
  try { assert.equal(S.updatePnlAndCheckExits(P, data(-21), mgmt("enforce", { profitGraceStopLossMode: "active" }))?.action, "STOP_LOSS"); assert.equal(S.getTrackedPosition(P).grace_backstop, undefined); } finally { done(P); }
  // HOLD: the evaluator does not run
  P = adopted();
  try { S.getTrackedPosition(P).hold_mode = true; assert.equal(S.updatePnlAndCheckExits(P, data(-30), e), null); assert.equal(S.getTrackedPosition(P).grace_backstop, undefined); } finally { done(P); }
  // suspect / not ready / other basis / flow pending / pending_flow
  for (const [label, over, setup] of [
    ["suspect", { pnl_pct_suspicious: true }],
    ["not management-ready", { pnl_management_ready: false }],
    ["usd basis", { pnl_basis: "usd" }],
    ["mispriced tick", { pnl_pct: -95, effective_pnl_pct: -95, total_value_usd: 50 }],
  ]) {
    P = adopted();
    try {
      if (setup) setup(S.getTrackedPosition(P));
      const lines = captureLogs(() => assert.equal(S.updatePnlAndCheckExits(P, data(-30, over), e), null, label));
      assert.equal(S.getTrackedPosition(P).grace_backstop, undefined, label);
      assert.ok(!lines.some((l) => l.includes("GRACE_BACKSTOP")), label);
    } finally { done(P); }
  }
  // mode off: nothing tracked, nothing logged, and no record field
  P = adopted();
  const before = config.management.graceBackstopStopMode;
  try {
    const lines = captureLogs(() => assert.equal(S.updatePnlAndCheckExits(P, data(-30), mgmt("off")), null));
    assert.ok(!lines.some((l) => l.includes("GRACE_BACKSTOP")));
    const pos = S.getTrackedPosition(P);
    assert.equal("grace_backstop" in pos, false);
    config.management.graceBackstopStopMode = "off";
    const rec = buildPerfRecord({ source: "closed_api", tracked: pos, close: { position: P, pool: pos.pool, pool_name: "MAN-SOL", minutes_held: 3, minutes_oor: 0 } });
    assert.equal("grace_backstop" in rec, false, "absent in mode off with nothing recorded");
    config.management.graceBackstopStopMode = "shadow";
    assert.equal(buildPerfRecord({ source: "closed_api", tracked: pos, close: { position: P, pool: pos.pool, pool_name: "MAN-SOL", minutes_held: 3, minutes_oor: 0 } }).grace_backstop, null);
  } finally { config.management.graceBackstopStopMode = before; done(P); }
  // source guard: the backstop also refuses a pending capital re-base (defensive — a trusted reading settles it first)
  const st = fs.readFileSync(new URL("../state.js", import.meta.url), "utf8");
  const block = st.slice(st.indexOf("// ── 2b. Grace backstop stop"), st.indexOf("// ── 3. Trailing TP"));
  assert.match(block, /if \(stopPaused\) \{/);
  assert.match(block, /!pnlSuspect && effectivePnlPct != null/);
  assert.match(block, /!pos\.capital_rebase_pending;/);
  assert.doesNotMatch(block, /pendingFlowFor|flow_pending/, "a straddle's pending flow does not blind the backstop");
});

test("a straddled position with a live pending_flow inside its grace: shadow records, enforce fires after confirmation", () => {
  const mk = () => {
    const P = botPos();
    const pos = S.getTrackedPosition(P);
    pos.deployed_at = minsAgo(30);
    pos.straddled_at = minsAgo(5);
    pos.profit_grace_until = new Date(Date.now() + 55 * 60_000).toISOString();
    pos.pending_flow = { net_sol_expected: 0.5, at: minsAgo(5) };
    return P;
  };
  let P = mk();
  try {
    assert.equal(S.pendingFlowFor(S.getTrackedPosition(P)) != null, true, "the flow is live");
    const lines = captureLogs(() => assert.equal(tick(P, -21, mgmt("shadow"), { flow_pending: true }).exit, null));
    assert.ok(lines.some((l) => l.includes("[GRACE_BACKSTOP_SHADOW] would-close BOT-SOL")));
    const r = S.getTrackedPosition(P).grace_backstop;
    assert.equal(r.grace_kind, "straddle");
    assert.equal(r.grace_started_at, S.getTrackedPosition(P).straddled_at, "the straddle grace starts at straddled_at");
  } finally { done(P); }
  P = mk();
  try {
    const t1 = tick(P, -21, mgmt("enforce"), { flow_pending: true });
    assert.deepEqual([t1.exit?.action, t1.reg.fire], ["GRACE_BACKSTOP_STOP", false]);
    const t2 = tick(P, -21.4, mgmt("enforce"), { flow_pending: true });
    assert.deepEqual([t2.exit?.action, t2.reg.fire], ["GRACE_BACKSTOP_STOP", true]);
  } finally { done(P); }
});

test("one record per grace: a reading in a new grace starts a fresh record and logs again", () => {
  const P = botPos();
  const m = mgmt("shadow");
  try {
    const pos = S.getTrackedPosition(P);
    pos.deployed_at = minsAgo(120);
    pos.straddled_at = minsAgo(10);
    pos.profit_grace_until = new Date(Date.now() + 50 * 60_000).toISOString();
    let lines = captureLogs(() => { tick(P, -21, m); tick(P, -23, m); });
    assert.equal(lines.filter((l) => l.includes("[GRACE_BACKSTOP_SHADOW]")).length, 1);
    const first = { ...S.getTrackedPosition(P).grace_backstop };
    assert.equal(first.worst_pnl_pct, -23);
    // a second straddle: a new grace window
    const p2 = S.getTrackedPosition(P);
    p2.straddled_at = minsAgo(1);
    p2.profit_grace_until = new Date(Date.now() + 59 * 60_000).toISOString();
    lines = captureLogs(() => tick(P, -20.5, m));
    assert.equal(lines.filter((l) => l.includes("[GRACE_BACKSTOP_SHADOW]")).length, 1, "the new grace logs again");
    const r = S.getTrackedPosition(P).grace_backstop;
    assert.deepEqual([r.pnl_pct, r.worst_pnl_pct, r.would_fire_count, r.grace_started_at], [-20.5, -20.5, 1, p2.straddled_at]);
    assert.notEqual(r.grace_started_at, first.grace_started_at);
    // adoptOrphanPosition clears it (a reopened row starts a new grace)
    const st = fs.readFileSync(new URL("../state.js", import.meta.url), "utf8");
    const ao = st.slice(st.indexOf("export function adoptOrphanPosition"), st.indexOf("export function adoptOrphanPosition") + 6000);
    assert.match(ao, /if \(existing\.grace_backstop != null\) existing\.grace_backstop = null;/);
  } finally { done(P); }
});

// ── whole base tree vs this tree: mode off is byte-identical; shadow changes no exit ─────────────
const BASE_COMMIT = "4c7f12a"; // experimental before the grace backstop (2026-12-18)
const WT = fileURLToPath(new URL("..", import.meta.url));
const DRIVER = fileURLToPath(new URL("./grace-backstop-driver.js", import.meta.url));
const tmpDirs = [];
const gitAt = (args, opts = {}) => execFileSync("git", ["-C", WT, ...args], { stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1 << 28, ...opts });
function hasGit() { try { execFileSync("git", ["--version"], { stdio: "ignore" }); return fs.existsSync(path.join(WT, ".git")); } catch (e) { return false; } }
function runDriver(root) {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "gbdrv-"));
  tmpDirs.push(data);
  return execFileSync(process.execPath, [DRIVER, root], { env: { ...process.env, MERIDIAN_DATA_DIR: data }, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1 << 28 }).toString();
}
test("mode off: every registration, tracked row and perf record equals the base commit's; shadow: the same apart from grace_backstop", (t) => {
  if (!hasGit()) { t.skip("no git checkout"); return; }
  try {
    assert.doesNotThrow(() => gitAt(["cat-file", "-e", `${BASE_COMMIT}^{commit}`]), `commit ${BASE_COMMIT} is missing`);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `gbtree-${BASE_COMMIT}-`));
    tmpDirs.push(dir);
    execFileSync("tar", ["-x", "-C", dir], { input: gitAt(["archive", "--format=tar", BASE_COMMIT]) });
    fs.symlinkSync(fs.realpathSync(path.join(WT, "node_modules")), path.join(dir, "node_modules"));
    const base = JSON.parse(runDriver(dir));
    const cur = JSON.parse(runDriver(WT));
    assert.deepEqual(Object.keys(cur).sort(), Object.keys(base).sort());
    for (const k of Object.keys(base).filter((k) => k.startsWith("off_"))) assert.deepEqual(cur[k], base[k], k);
    const strip = (o) => { const c = JSON.parse(JSON.stringify(o)); delete c.tracked.grace_backstop; delete c.record.grace_backstop; return c; };
    for (const k of Object.keys(base).filter((k) => k.startsWith("shadow_"))) assert.deepEqual(strip(cur[k]), strip(base[k]), k);
    // coverage: the shadow run recorded would-fires; the sequences confirmed stop-loss closes after the grace / without one
    assert.equal(cur.shadow_adoption.record.grace_backstop.would_fire_count, 2);
    assert.equal(cur.shadow_straddle.tracked.grace_backstop.worst_pnl_pct, -27);
    assert.equal("grace_backstop" in cur.off_adoption.record, false);
    assert.ok(base.off_adoption.regs.some((r) => r[1] === "STOP_LOSS" && r[6] === true));
    assert.ok(base.off_noGrace.regs.some((r) => r[1] === "STOP_LOSS" && r[6] === true));
  } finally {
    for (const d of tmpDirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} }
  }
});
