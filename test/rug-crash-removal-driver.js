// Driver for test/rug-crash-removed.test.js (not a test file itself): runs deterministic random
// poller-tick sequences through the decision path of the tree at `cfg.root` and writes every step
// to `cfg.out` as JSON. Run in its own process so a whole other tree (the base commit, where the
// crash / rug rules still exist) can be loaded with its own module instances and data dir.
//   node test/rug-crash-removal-driver.js <cfg.json>
//   cfg = { root, out, base: boolean, seeds: [..], steps }
//
// What it drives, per tick and per position, in the order index.js's PnL poller does:
//   held        → state.noteHoldPeakReading + noteHoldPathReading (hold-observer.js record trackers)
//   not ready   → registerExitSignal(null)                         (the poller's not-ready branch)
//   otherwise   → confirmPeak (fresh, not suspect) → updatePnlAndCheckExits → noteGraceShadowReading
//                 → [BASE ONLY] clearRugLatch(position)            (the base poller's rug block with
//                   inRangeRugEnabled=false: its only state effect; the crash fast path and the
//                   calm-regime block write no position state when off — in-memory trails and logs)
//                 → registerExitSignal(exit.action, exit.confirm_ticks ?? 2, …, { fresh })
//                 → on a fire: recordClose + buildPerfRecord (perf-record.js)
// plus random operator events: HOLD set / release (setPositionHold), dashboard grace release
// (releasePositionProfitGrace), reconciliation close (markPositionClosedByReconciliation).
// Scenarios: bot and adopted (operator) positions, adoption grace and straddle grace, bin steps
// 20 … 125, in range / below / above, fast drops of 10–60 bins, suspect and not-ready readings,
// and positions that start with leftover rug-latch fields on their stored row.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { mock } from "node:test";

const cfg = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
process.env.OPENAI_API_KEY = "mock-key";
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";
globalThis.fetch = () => Promise.reject(new Error("no network in this driver"));

const NOW0 = Date.parse("2026-12-06T03:00:00Z");
mock.timers.enable({ apis: ["Date"], now: NOW0 });
const imp = (f) => import(pathToFileURL(path.join(cfg.root, f)).href);
const state = await imp("state.js");
const { config } = await imp("config.js");
config.screening.degenLaneMode = "off"; // degen lane (2026-12-27) postdates the base tree: off = byte-identical (proves it)
const PR = await imp("perf-record.js");
await state.ensureStateInitialized?.();

const mgmt = config.management;
if (cfg.base) {
  // Production since 2026-12-06 ~10:30 WIB: the four rules switched off in user-config.json.
  Object.assign(mgmt, { crashFastPathEnabled: false, inRangeRugEnabled: false, crashRegimeMode: "off", crashRegimeBelowMode: "off" });
}
Object.assign(mgmt, { trailingTakeProfit: true, trailingTriggerPct: 2, trailingDropPct: 1.0, stopLossPct: -15, youngStopEnabled: true, firstEntryProbationMode: "enforce", adoptedProfitGraceMinutes: 60 });
// The grace backstop (grace-backstop.js, 2026-12-18) postdates both trees compared here: off = byte-identical.
mgmt.graceBackstopStopMode = "off";

const json = (v) => (v === undefined ? null : JSON.parse(JSON.stringify(v)));
function mulberry32(a) { return function () { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const CONFIRM = 2;
const out = [];

for (const seed of cfg.seeds) {
  const rnd = mulberry32(seed * 104729 + 7);
  const n = String(seed).padStart(4, "0");
  const pos = `RcPos${n}${"1".repeat(39 - n.length)}`;
  const pool = `RcPoo${n}${"1".repeat(39 - n.length)}`;
  const binStep = [20, 50, 80, 100, 125][seed % 5];
  const adopted = rnd() < 0.45;
  const capital = [0.4, 1, 3][seed % 3];
  const lower = -100, upper = -31;
  let bin = adopted ? -65 : -33;
  let now = NOW0 + seed * 3_600_000;
  mock.timers.setTime(now);
  state.trackPosition({
    position: pos, pool, pool_name: `RC${n}-SOL`, strategy: adopted ? "manual" : "spot", bin_range: { min: lower, max: upper },
    amount_sol: capital, active_bin: bin, bin_step: binStep, initial_value_usd: capital * 60, adopted,
    entry_tvl: [8_000, 45_000, 150_000][seed % 3], token_age_hours: rnd() < 0.3 ? 2 : 60,
  });
  const tr0 = state.getTrackedPosition(pos);
  tr0.first_entry = !adopted && rnd() < 0.5;
  if (!adopted && rnd() < 0.3) { // straddle grace
    tr0.straddle_count = 1;
    tr0.straddled_at = new Date(now).toISOString();
    tr0.profit_grace_until = new Date(now + 60 * 60_000).toISOString();
  }
  const leftover = rnd() < 0.35;
  if (leftover) { // a row written by the old code: an armed latch + its summary
    tr0.rug_latch = { armed_at: new Date(now - 20_000).toISOString(), low_bin: bin - 12, fire_pnl_pct: -6.1, valuations: 1, reason: "in-range rug 12 bins/60s" };
    tr0.rug_latch_last_low = bin - 20;
    tr0.rug_latch_summary = { armed: 1, cancelled: 0, expired: 0, fired_at: null, last_armed_at: tr0.rug_latch.armed_at, fire_pnl_pct: -6.1 };
    tr0.grace_rug_paused = { first_at: tr0.rug_latch.armed_at, rule: "rug_latch", pnl_pct: -6.1, hits: 1 };
    tr0.rug_binstep_held = { count: 2, rule: "rug_latch", bins: 14, bin_step: binStep };
  }
  let lastKey = null, closed = false, held = false, drop = 0;
  const steps = [];
  for (let i = 0; i < cfg.steps && !closed; i++) {
    now += rnd() < 0.85 ? Math.round(3_000 + rnd() * 12_000) : Math.round(60_000 + rnd() * 600_000);
    mock.timers.setTime(now);
    // price path: random walk, occasional fast drops and recoveries (in range and below it)
    if (drop > 0) { const d = Math.min(drop, 3 + Math.floor(rnd() * 12)); bin -= d; drop -= d; }
    else if (rnd() < 0.06) drop = 10 + Math.floor(rnd() * 50);
    else bin += Math.round((rnd() - 0.45) * 4);
    const inRange = bin >= lower && bin <= upper;
    const depth = Math.max(0, upper - bin);
    const pct = binStep / 100;
    let pnl = bin > upper ? 1 + (bin - upper) * 0.05 * pct : -depth * 0.35 * pct + (rnd() - 0.5) * 0.6;
    if (adopted) pnl += 1.5;
    pnl = Math.round(pnl * 100) / 100;
    const suspectRoll = rnd() < 0.04;
    const ready = rnd() >= 0.05;
    // operator events
    const ev = rnd();
    let event = null;
    if (ev < 0.03) { held = !held; state.setPositionHold(pos, held, "driver"); event = held ? "hold" : "unhold"; }
    else if (ev < 0.05) { state.releasePositionProfitGrace(pos, mgmt); event = "grace_release"; }
    // Never suspect while an ended grace's trailing re-base is due: this tree waits for a trusted
    // reading there (2026-12-27, test/grace-end-suspect-reading.test.js), the base did not.
    const tr = state.getTrackedPosition(pos);
    const suspect = suspectRoll && !(tr?.profit_grace_active === true && !(state.profitGraceRemainingMin(tr, mgmt) > 0));
    const row = {
      position: pos, pool, pair: `RC${n}-SOL`, pnl_pct: pnl, effective_pnl_pct: pnl, pnl_pct_sol: pnl, pnl_basis: "sol",
      active_bin: bin, lower_bin: lower, upper_bin: upper, in_range: inRange, bin_step: binStep,
      pnl_quality: "valid", pnl_management_ready: ready, pnl_pct_suspicious: suspect || undefined,
      total_value_sol: capital * (1 + pnl / 100), amount_sol: capital, fee_per_tvl_24h: 3,
    };
    const pre = json(state.getTrackedPosition(pos));
    let exit = null, registration = null, record = null, fresh = null;
    if (held) {
      state.noteHoldPeakReading(pos, pnl, now);
      state.noteHoldPathReading(pos, row);
      registration = json(state.registerExitSignal(pos, null, CONFIRM));
    } else if (!ready) {
      registration = json(state.registerExitSignal(pos, null, CONFIRM));
    } else {
      const key = `${pnl}|${bin}`;
      fresh = key !== lastKey;
      lastKey = key;
      if (fresh && !suspect) state.confirmPeak(pos, pnl, CONFIRM);
      exit = state.updatePnlAndCheckExits(pos, { ...row }, mgmt, { nowMs: now });
      if (fresh && !suspect) state.noteGraceShadowReading(pos, pnl, { confirmTicks: CONFIRM, nowMs: now }, mgmt);
      if (cfg.base) state.clearRugLatch(pos); // base poller, rug block with inRangeRugEnabled=false
      registration = json(state.registerExitSignal(pos, exit?.action ?? null, exit?.confirm_ticks ?? CONFIRM, null, { fresh }));
      exit = json(exit);
      if (exit && registration?.fire) {
        const tracked = json(state.getTrackedPosition(pos));
        state.recordClose(pos, exit.reason);
        record = json(PR.buildPerfRecord({
          source: "closed_api", tracked,
          close: { position: pos, pool, pool_name: `RC${n}-SOL`, base_mint: null, pnl_sol: capital * pnl / 100, pnl_usd_true: capital * pnl * 0.6, fees_sol_true: null, fees_usd_true: null, deposit_sol_true: capital, deposit_usd_true: capital * 60, close_reason: exit.reason, minutes_held: 30, minutes_in_range: 20 },
        }));
        closed = true;
      }
    }
    if (!closed && rnd() < 0.004) { state.markPositionClosedByReconciliation(pos, { minAgeMinutes: 0 }); closed = true; event = "reconcile_close"; }
    steps.push({ i, now, held, ready, suspect, fresh, event, row, exit, registration, record, pre, post: json(state.getTrackedPosition(pos)) });
  }
  out.push({ seed, adopted, leftover, binStep, steps });
}
fs.writeFileSync(cfg.out, JSON.stringify(out));
process.exit(0);
