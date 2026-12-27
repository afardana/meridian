// Driver for the whole-tree differential of test/straddle-llm-decision.test.js: takes confirmed
// harvests through ONE checkout's real index.js path (buildExitAction → executeManagementActions →
// rebalance_position / close_position) and its real in-place straddle, in the decision mode given,
// and prints actions, tool calls, Telegram texts, report lines, logs, tracked rows and perf records.
//
// usage: node test/straddle-rule-driver.js <tree root> <mode | none>   (MERIDIAN_DATA_DIR = an empty dir)
process.env.OPENAI_API_KEY = "mock-key";
process.env.OPENROUTER_API_KEY = "mock-key";
process.env.PERSIST_BACKEND = "json";
process.env.DRY_RUN = "false";
process.env.TELEGRAM_BOT_TOKEN = "";
// No model is reachable: the caller may name a fake `claude`; never the real one on this machine.
process.env.CLAUDE_PATH = process.env.FAKE_CLAUDE || "/nonexistent/claude";
process.env.LLM_BASE_URL = "http://127.0.0.1:1/v1";
delete process.env.LLM_FALLBACK_BASE_URL;
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { hookTree, createSim } from "./straddle-sim-harness.js";

const root = fs.realpathSync(process.argv[2]); // module URLs carry the real path
const mode = process.argv[3];
const lines = [];
console.log = (...a) => { const l = a.join(" "); if (!/compute units for \d+ → \d+ bins, simulated; limit/.test(l)) lines.push(l); }; // the compute check's own line is new, and the only difference
console.error = console.log;
globalThis.fetch = async () => { throw new Error("offline"); };

hookTree(root, {
  "index.js": (s) => `${s}\nexport { buildExitAction as __build, executeManagementActions as __execute };\n${mode === "llm" ? "export const __runtime = (r) => { _straddleDecisionRuntime = r; };\n" : ""}`,
  "telegram.js": (s) => s.replace("export async function sendHTML(", "export async function sendHTML(...__a) { return globalThis.__html(...__a); }\nasync function __orig_sendHTML("),
  // The candles of the trend rule; everything else of index.js is the real code.
  "tools/rebalance-trend.js": (s) => s.replace("export async function fetchPoolCandles(", "export async function fetchPoolCandles(...__a) { return globalThis.__candles(...__a); }\nasync function __orig_fetchPoolCandles("),
  "tools/executor.js": (s) => s.replace("export async function executeTool(", "export async function executeTool(...__a) { return globalThis.__tool(...__a); }\nasync function __orig_executeTool("),
});
const imp = (f) => import(pathToFileURL(path.join(root, f)).href);

const candles = (moves) => { let c = 1; return moves.map((m, i) => { const open = c; c = open * (1 + m / 100); return { timestamp: i, open, close: c, high: Math.max(open, c), low: Math.min(open, c), volume: 100, isGreen: c >= open }; }); };
const UP = [1, 2, 1, 2, 3], DOWN = [-1, -2, -3, -1, -2], SPIKE = [1, 1, 9, 8, 7];
const boom = (m) => () => new Error(m);
const SCENARIOS = {
  up: { moves: UP },
  down: { moves: DOWN },
  no_candles: { moves: [] },
  spike: { moves: SPIKE },
  small: { moves: UP, sim: { sol: 0.2 } },
  held: { moves: UP, hold: true },
  chain_cap: { moves: UP, tracked: { straddle_count: 2 } },
  shadow_mode: { moves: UP, cfg: { harvestStraddleMode: "shadow" } },
  mode_off: { moves: UP, cfg: { harvestStraddleMode: "off" } },
  odd_width_two_sided: { moves: UP, sim: { lower: -480, upper: -428, sol: 1.4, base: 300, feeSol: 0.02, moveAfter: { A: 1, B: -2 } } },
  // Over 90 bins the compute check runs (wide-range.js): here it passes, so the straddle must be the base's.
  wide_account: { moves: UP, sim: { lower: -560, upper: -431, sol: 2, simulate: async () => ({ value: { err: null, unitsConsumed: 900_000 } }) } },
  new_bin_array: { moves: UP, sim: { missingArrays: [-7] } },
  pre_check: { moves: UP, sim: { impact: 0.08 } },
  a_rejected: { moves: UP, sim: { fail: { "straddle:withdraw": [boom("custom program error: 0x17c3")] } } },
  a_landed: { moves: UP, sim: { fail: { "straddle:withdraw": [({ land }) => { land(); return new Error("not confirmed"); }] } } },
  c_retry: { moves: UP, sim: { fail: { "straddle:deposit": [boom("custom program error: 0x1")] } } },
  c_failed: { moves: UP, sim: { fail: { "straddle:deposit": [boom("custom program error: 0x1"), boom("custom program error: 0x1")] } } },
  refused: { moves: UP, refuse: { blocked: true, reason: "Rebalance refused — pool no longer passes deploy validation: x" } },
  other_exit: { moves: UP, exit: { action: "OOR_ABOVE", rule: "oor_above", family: "oor_above", reason: "out of range", oor_direction: "above" } },
};

// Mode llm only: a close that fails first (`closes` = the answers of close_position in order, null = it
// lands), `signals` = how often the harvest fires; `backoff_first` = a failed close before the first signal.
if (mode === "llm") Object.assign(SCENARIOS, {
  close_retry: { moves: UP, closes: [{ error: "boom" }, { error: "boom again" }, null], signals: 3 },
  close_unconfirmed: { moves: UP, closes: [{ error: "boom" }, { success: true, status: "close_unconfirmed" }], signals: 2 },
  backoff: { moves: UP, closes: [{ error: "rpc 429" }], backoff_first: true },
  few_candles: { moves: [1, 2] },
});
const out = {};
let first = true;
for (const [name, sc] of Object.entries(SCENARIOS)) {
  const sim = await createSim(root, sc.sim);
  const { config, S } = sim;
  if (first) {
    first = false;
    Object.assign(config.screening, { degenLaneMode: "off" });
  }
  const I = await imp("index.js");
  const { buildPerfRecord } = await imp("perf-record.js");
  Object.assign(config.management, { harvestStraddleMode: "enforce", harvestStraddleRatio: 0.5, harvestStraddleShape: "spot", harvestStraddleMinProceedsSol: 0.3, rebalanceMaxCount: 2, ...(mode === "none" ? {} : { harvestStraddleDecisionMode: mode }), ...(sc.cfg || {}) });
  const pos = sim.position;
  Object.assign(S.getTrackedPosition(pos), sc.tracked || {});
  if (sc.hold) S.setPositionHold(pos, true, "op");
  const calls = [], live = [];
  globalThis.__candles = async () => candles(sc.moves);
  globalThis.__tool = async (tool, args) => {
    calls.push([tool, args]);
    if (tool === "rebalance_position") return sc.refuse || sim.dlmm.rebalancePosition(args);
    const failed = tool === "close_position" ? sc.closes?.shift() : null;
    if (failed) return failed;
    if (tool === "close_position") { S.recordClose(args.position_address, args.reason); return { success: true }; }
    return { success: true };
  };
  lines.length = 0;
  const p = { position: pos, pool: S.getTrackedPosition(pos).pool, pair: "SIM-SOL", pnl_pct: 3.21, active_bin: sim.active(), lower_bin: sim.acct.lower, upper_bin: sim.acct.upper, bin_step: 100, total_value_sol: 1 };
  const exit = sc.exit || { action: "ROUND_TRIP_HARVEST", rule: "round_trip", family: "harvest", reason: "Round-trip complete: 11 bins above range, pnl frozen at 3.21%", urgent: false };
  const html = [];
  globalThis.__html = async (t) => { html.push(t); };
  if (mode === "llm") {
    // As startCronJobs registers it: one exclusive section, nothing else running.
    Object.assign(config.management, { roundTripHarvestEnabled: true });
    S.getTrackedPosition(pos).pnl_tick_history = Array(8).fill(3.21);
    globalThis.__SIM.getMyPositions = async () => ({ positions: [{ ...p, lower_bin: sim.acct.lower, upper_bin: sim.acct.upper, active_bin: sim.active(), pnl_management_ready: true }] });
    I.__runtime({ processBlocker: () => null, runExclusive: async (check, work) => { const why = check(); return why ? { ran: false, reason: why } : { ran: true, result: await work() }; } });
    if (sc.backoff_first) await I.__execute([p], new Map([[pos, { action: "CLOSE", rule: "x", family: "x", reason: "earlier close" }]]), {});
    const taken = I._straddleDeciderForTest.intercept(p, exit, { exit_context: null });
    for (let i = 0; i < 1500 && I._straddleDeciderForTest.isPending(pos); i++) await new Promise((r) => setTimeout(r, 10));
    const decided = () => { const e = S.getTrackedPosition(pos).straddle_decision?.[0]; return e && [e.executed, e.not_executed_why]; };
    const after = [decided()];
    for (let n = 1; n < (sc.signals || 1); n++) {
      const again = I._straddleDeciderForTest.intercept(p, exit, { exit_context: null });
      if (again?.action) await I.__execute([p], new Map([[pos, again]]), {});
      after.push(decided());
    }
    out[name] = { taken, after, calls, html, sent: sim.sent, tracked: S.getTrackedPosition(pos), logs: [...lines] };
    continue;
  }
  const action = await I.__build(p, exit, { exit_context: null });
  const report = await I.__execute([p], new Map([[pos, action]]), { liveMessage: { toolStart: async (...a) => live.push(["start", ...a]), toolFinish: async (...a) => live.push(["finish", ...a]) } });
  // Shadow mode: let the detached question end (no provider is reachable here).
  const decider = I._straddleDeciderForTest;
  for (let i = 0; decider && i < 400 && decider.stats().shadow_pending; i++) await new Promise((r) => setTimeout(r, 10));
  const tracked = S.getTrackedPosition(pos);
  const record = buildPerfRecord({ source: "closed_api", tracked, close: { position: pos, pool: p.pool, pool_name: "SIM-SOL", minutes_held: 5, minutes_oor: 0 } });
  out[name] = JSON.parse(JSON.stringify({ action, calls, live, report, html, sent: sim.sent, swaps: sim.swaps, wallet: sim.wallet, logs: [...lines], tracked, record }).split(pos).join("POSITION").split(pos.slice(0, 8)).join("POSITION8"));
}
process.stdout.write(JSON.stringify(out).replace(/\d{4}-\d\d-\d\dT[\d:.]+(?:Z|[+-]\d\d:\d\d)?/g, "T"), () => process.exit(0));
