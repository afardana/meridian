// Driver for test/hold-take-profit.test.js (not a test file itself): runs deterministic random
// tick sequences of HELD positions through the hold branch of the tree at `cfg.root` and writes
// every step to `cfg.out` as JSON. Run in its own process so a whole other tree (the base commit,
// before the take profit on HOLD existed) can be loaded with its own module instances and data dir.
//   node test/hold-take-profit-driver.js <cfg.json>
//   cfg = { root, out, mode: null | "off" | "shadow" | "enforce", seeds: [..], steps }
//
// Per tick and position, as index.js does: held → hold-observer.js observeHeldPosition with the
// real deps (index.js _holdObserverDepsForTest; Telegram captured), alternating poller / management
// source; an exit closes (recordClose + buildPerfRecord). Not held → state.updatePnlAndCheckExits
// (no close; the evaluator is not what this compares). Random operator events: HOLD set / release,
// hands-off, capital change (net_deposit_sol moves: an operator top-up / withdrawal booked by the
// reconciler on HOLD), re-range (lower / upper bin move), plus unindexed-top-up fake levels (PnL
// +40 … +150 pp at an unchanged bin for a few readings), real climbs over 45 %, crashes under
// −25 % in thin pools, not-ready / suspicious / flow-pending readings, bin step unknown.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { mock } from "node:test";

const cfg = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
process.env.OPENAI_API_KEY = "mock-key";
process.env.OPENROUTER_API_KEY = "mock-key";
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";
delete process.env.TELEGRAM_BOT_TOKEN;
globalThis.fetch = () => Promise.reject(new Error("no network in this driver"));

const NOW0 = Date.parse("2026-12-06T03:00:00Z");
mock.timers.enable({ apis: ["Date"], now: NOW0 });
const lines = [];
const origErr = console.error, origLog = console.log;
console.error = (...a) => lines.push(a.join(" "));
console.log = (...a) => lines.push(a.join(" "));
const imp = (f) => import(pathToFileURL(path.join(cfg.root, f)).href);
const state = await imp("state.js");
const { config } = await imp("config.js");
config.screening.degenLaneMode = "off"; // degen lane (2026-12-27) postdates the base tree: off = byte-identical (proves it)
const PR = await imp("perf-record.js");
const HO = await imp("hold-observer.js");
const I = await imp("index.js");
await state.ensureStateInitialized?.();

const mgmt = config.management;
Object.assign(mgmt, { takeProfitPct: 45, stopLossPct: -15, holdThinPoolLimitMode: "enforce", adoptedProfitGraceMinutes: 60, redepositBasisMode: "off", graceBackstopStopMode: "off" }); // grace backstop (2026-12-18): off = byte-identical
if (cfg.mode == null) delete mgmt.holdTakeProfitMode; else mgmt.holdTakeProfitMode = cfg.mode;
const json = (v) => (v === undefined ? null : JSON.parse(JSON.stringify(v)));
function mulberry32(a) { return function () { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const sent = [];
const deps = { ...I._holdObserverDepsForTest(), sendHTML: (h) => { sent.push(h); return Promise.resolve(); } };
const out = [];

for (const seed of cfg.seeds) {
  const rnd = mulberry32(seed * 7919 + 11);
  const n = String(seed).padStart(4, "0");
  const pos = `HtPos${n}${"1".repeat(39 - n.length)}`;
  const pool = `HtPoo${n}${"1".repeat(39 - n.length)}`;
  const binStep = [20, 80, 100, 125][seed % 4];
  const adopted = rnd() < 0.5;
  let capital = [0.5, 1, 2.5][seed % 3];
  let lower = -100, upper = -31;
  let bin = -60;
  let now = NOW0 + seed * 7_200_000;
  mock.timers.setTime(now);
  state.trackPosition({
    position: pos, pool, pool_name: `HT${n}-SOL`, strategy: adopted ? "manual" : "spot", bin_range: { min: lower, max: upper },
    amount_sol: capital, active_bin: bin, bin_step: binStep, initial_value_usd: capital * 60, adopted,
    entry_tvl: [8_000, 45_000, 150_000][seed % 3],
  });
  if (rnd() < 0.15) { const tr = state.getTrackedPosition(pos); tr.rebalance_count = 1; }
  let held = rnd() < 0.8;
  if (held) state.setPositionHold(pos, true, "driver");
  let pnl = 2 + rnd() * 20, fake = 0, fakeLevel = 0, climb = 0, closed = false, netDep = capital;
  const steps = [];
  for (let i = 0; i < cfg.steps && !closed; i++) {
    now += rnd() < 0.9 ? Math.round(4_000 + rnd() * 12_000) : Math.round(60_000 + rnd() * 900_000);
    mock.timers.setTime(now);
    let event = null;
    const ev = rnd();
    if (ev < 0.015) { held = !held; state.setPositionHold(pos, held, "driver"); event = held ? "hold" : "unhold"; }
    else if (ev < 0.02 && held) { state.setPositionHandsOff(pos, new Date(now + (rnd() < 0.5 ? 10 : 90) * 60_000).toISOString(), now); event = "hands_off"; }
    else if (ev < 0.03) { netDep = Math.round(netDep * (rnd() < 0.7 ? 1.5 : 0.6) * 1e4) / 1e4; event = "capital"; }
    else if (ev < 0.04) { const d = Math.round((rnd() - 0.5) * 20); lower += d; upper += d; event = "rerange"; }
    else if (ev < 0.07 && !fake) { fake = 1 + Math.floor(rnd() * 15); fakeLevel = 40 + rnd() * 110; event = "fake"; }
    else if (ev < 0.10 && !climb) { climb = 10 + Math.floor(rnd() * 30); event = "climb"; }
    else if (ev < 0.115) { pnl -= 30; bin -= 25; event = "crash"; }
    if (climb > 0) { climb--; bin += 1 + Math.floor(rnd() * 3); pnl += 1 + rnd() * 3; }
    else { bin += Math.round((rnd() - 0.5) * 4); pnl += (rnd() - 0.5) * 2; }
    pnl = Math.max(-60, Math.min(90, pnl));
    let shown = Math.round(pnl * 100) / 100;
    if (fake > 0) { fake--; shown = Math.round((pnl + fakeLevel) * 100) / 100; }
    const ready = rnd() >= 0.05;
    const suspect = rnd() < 0.03;
    const row = {
      position: pos, pool, pair: `HT${n}-SOL`, pnl_pct: shown, effective_pnl_pct: shown, pnl_pct_sol: shown, pnl_basis: "sol",
      active_bin: bin, lower_bin: lower, upper_bin: upper, in_range: bin >= lower && bin <= upper,
      bin_step: rnd() < 0.03 ? null : binStep, pnl_quality: ready ? "valid" : "extreme_divergence", pnl_management_ready: ready,
      pnl_pct_suspicious: suspect || undefined, flow_pending: rnd() < 0.02 || undefined,
      pnl_pct_reported: rnd() < 0.9 ? Math.round(pnl * 100) / 100 : null, // Meteora's figure: the real level (an unindexed top-up is not in it); absent 10 % of the time
      total_value_usd: Math.round(capital * (100 + shown) * 60) / 100, net_deposit_sol: netDep, amount_sol: capital,
      pnl_sol_rule: Math.round(capital * shown) / 100,
    };
    const pre = json(state.getTrackedPosition(pos));
    const before = lines.length, sentBefore = sent.length;
    let exit = null, record = null;
    const isHeld = state.getTrackedPosition(pos)?.hold_mode === true;
    if (isHeld) {
      const source = rnd() < 0.7 ? "poller" : "management";
      exit = json(HO.observeHeldPosition({ ...row }, state.getTrackedPosition(pos), { source, confirmTicks: 2, cfg: mgmt, deps }));
      if (exit) {
        const tracked = json(state.getTrackedPosition(pos));
        state.recordClose(pos, exit.reason);
        record = json(PR.buildPerfRecord({
          source: "closed_api", tracked,
          close: { position: pos, pool, pool_name: `HT${n}-SOL`, base_mint: null, pnl_sol: capital * shown / 100, pnl_usd_true: capital * shown * 0.6, fees_sol_true: null, fees_usd_true: null, deposit_sol_true: capital, deposit_usd_true: capital * 60, close_reason: exit.reason, minutes_held: 30, minutes_in_range: 20 },
        }));
        closed = true;
      }
    } else {
      state.updatePnlAndCheckExits(pos, { ...row }, mgmt, { nowMs: now });
    }
    capital = state.getTrackedPosition(pos)?.amount_sol ?? capital;
    steps.push({ i, now, event, held: isHeld, fake: shown !== Math.round(pnl * 100) / 100, row, exit, record, pre, post: json(state.getTrackedPosition(pos)), logs: lines.slice(before), telegram: sent.slice(sentBefore) });
  }
  if (!closed) {
    const tracked = json(state.getTrackedPosition(pos));
    state.recordClose(pos, "driver end");
    steps.push({ end: true, record: json(PR.buildPerfRecord({ source: "closed_api", tracked, close: { position: pos, pool, pool_name: `HT${n}-SOL`, base_mint: null, pnl_sol: 0, pnl_usd_true: 0, fees_sol_true: null, fees_usd_true: null, deposit_sol_true: capital, deposit_usd_true: capital * 60, close_reason: "driver end", minutes_held: 30, minutes_in_range: 20 } })) });
  }
  out.push({ seed, adopted, binStep, steps });
}
console.error = origErr; console.log = origLog;
fs.writeFileSync(cfg.out, JSON.stringify(out));
process.exit(0);
