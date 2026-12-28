// The integrated position agent on the REAL index.js: its hooks, gate, runner and core, the real poller and
// management steps and the real state.js; only the model, the tools (closing, claiming) and the position read are
// fakes. Source hooks open index.js's own module scope, so nothing of the wiring is re-written here.
// Import this first in a test file (one harness per process).
process.env.OPENAI_API_KEY = "mock-key";
process.env.OPENROUTER_API_KEY = "mock-key";
process.env.PERSIST_BACKEND = "json";
process.env.DRY_RUN = "false";
process.env.TELEGRAM_BOT_TOKEN = "";
process.env.CLAUDE_PATH = "/nonexistent/claude";
process.env.LLM_BASE_URL = "http://127.0.0.1:1/v1";
for (const k of ["LLM_FALLBACK_BASE_URL", "LLM_FALLBACK_API_KEY", "WALLET_PRIVATE_KEY", "CLAUDE_CODE_OAUTH_TOKEN"]) delete process.env[k];
import path from "node:path";
import { mock } from "node:test";
import { registerHooks } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

if (!process.env.MERIDIAN_DATA_DIR) throw new Error("run through scripts/run-tests.js (MERIDIAN_DATA_DIR is not set)");
const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const url = (f) => pathToFileURL(path.join(ROOT, f)).href;
globalThis.fetch = async () => { throw new Error("offline"); };

const swap = (s, a, b) => { if (!s.includes(a)) throw new Error(`hook: ${a}`); return s.replace(a, b); };
const edits = {
  [url("index.js")]: (s) => `${swap(swap(s, "read: () => readPositionValuationIsolated(", "read: () => globalThis.__h.reread("), "function agentCompletion(", "function agentCompletion(...a) { return globalThis.__h.ask(...a); }\nfunction __agentCompletion(")}
export function __startRuntime() {
  _agentRuntime = {
    waitBlocker: () => (_pnlPollTickActive ? "a poller tick is running" : null),
    processBlocker: (addr, { owned = false } = {}) => (isDraining() ? "the process is shutting down" : globalThis.__h.inFlight.has(addr) ? "in flight" : !owned && _managementBusy ? "management" : null),
    runExclusive: async (check, work) => {
      const blocker = check();
      if (blocker || _managementBusy || _pnlPollTickActive) return { ran: false, reason: blocker || "held" };
      const release = _managementFlag.take("agent_close");
      try { _pnlPollTickActive = true; return { ran: true, result: await work() }; } finally { release(); _pnlPollTickActive = false; }
    },
  };
  _trailRereadRuntime = _agentRuntime; // the re-read's close takes the same flags
  syncAgentMode({ boot: true });
}
export async function __tick(rows) {
  if (_pnlPollTickActive || _managementBusy) return "skipped";
  syncAgentMode();
  _pnlPollTickActive = true;
  try { for (const p of rows) if (await pollerPositionStep(p, { confirmTicks: 2, screenFirstTick: false, tickReadSlots: { slot: 1, slotMax: 1, endpoint: "x" } }) === "stop") break; } finally { _pnlPollTickActive = false; }
}
export async function __manage(rows) {
  if (_managementBusy) return "skipped";
  const release = _managementFlag.take("management_cycle");
  try {
    const exitMap = new Map();
    for (const p of rows) await managementExitStep(p, { exitMap, tvlFloorCfg: { mode: "off" }, tvlLiqReads: null, positionData: rows, flowInputs: null });
    const map = new Map();
    for (const p of rows) map.set(p.position, exitMap.has(p.position) ? await buildExitAction(p, exitMap.get(p.position)) : { action: "STAY" });
    await executeManagementActions(rows, map);
  } finally { release(); }
}
export { setAgentMode as __setAgentMode, agentStatus as __agentStatus, handleAgentTextCommand as __text, agentView as __view, syncAgentMode as __sync };
`.replace(/gatewayAnswersFor\(/g, "globalThis.__h.gatewayUp("),
  [url("telegram.js")]: (s) => swap(s, "export async function sendHTML(", "export async function sendHTML(...a) { globalThis.__h.html.push(a[0]); }\nasync function __sendHTML("),
  [url("tools/executor.js")]: (s) => swap(s, "export async function executeTool(", "export async function executeTool(...a) { return globalThis.__h.tool(...a); }\nasync function __executeTool("),
  [url("tools/dlmm.js")]: (s) => swap(swap(s, "export async function getMyPositions(", "export async function getMyPositions() { return { positions: globalThis.__h.rows() }; }\nasync function __getMyPositions("),
    "export function positionOperationInFlight(", "export function positionOperationInFlight(a) { return globalThis.__h.inFlight.get(a) ?? null; }\nfunction __positionOperationInFlight("),
  [url("logger.js")]: (s) => swap(s, "fs.appendFileSync(logFile, line + \"\\n\");", "").replace("console.error(line);", "globalThis.__h.logs.push(category + \" \" + message);"),
};
registerHooks({ load(u, c, next) { const r = next(u, c); const fn = edits[u]; return fn ? { ...r, source: fn(String(r.source)) } : r; } });

export const T0 = Date.parse("2026-12-28T10:00:00Z");
export const h = globalThis.__h = {
  logs: [], html: [], asks: [], tools: [], inFlight: new Map(), closeMs: 0, closeFails: 0, up: true,
  answer: () => ({ error: new Error("no provider") }),
  gatewayUp: () => h.up,
  /** The trailing re-read (trailRereadShadowMode): the current figure after `rereadMs`. */
  rereadMs: 1500,
  async reread(addr) {
    const w = h.world.get(addr);
    await new Promise((r) => setTimeout(r, h.rereadMs));
    return { status: "ok", reason: null, pnl_pct: w.pnl, quality: "valid", active_bin: w.bin, slot: 2, slot_max: 2, endpoint: "y" };
  },
  world: new Map(),
  rows: () => [...h.world.values()].filter((w) => !S.peekTrackedPosition(w.position)?.closed).map((w) => rowOf(w)),
  async ask(o) {
    const data = JSON.parse(o.user.slice(o.user.indexOf("\n") + 1));
    h.asks.push({ ...o, data, at: Date.now() });
    const a = await h.answer(o, data, h.asks.length);
    if (a?.after) await new Promise((r) => setTimeout(r, a.after));
    if (a?.error) throw a.error;
    return { text: JSON.stringify(a.json ?? a), model: "gateway/default" };
  },
  async tool(tool, args) {
    const pos = args.position_address;
    const t = S.getTrackedPosition(pos);
    const at = Date.now();
    const rec = { tool, args, at, held: t.hold_mode === true, seq: t.agent_seq ?? null, stamp: t.agent_stamp ? { ...t.agent_stamp } : null, overlap: h.inFlight.has(pos), alreadyClosed: t.closed === true, handsOff: handsOffActive(t), half: !!t.close_in_progress };
    h.tools.push(rec);
    if (tool !== "close_position") return { success: true };
    // The executor's HOLD guard, with the real authorisation.
    if (t.hold_mode === true && args.operator !== true && !holdOverrideActive(t, config.management, args.hold_override)) { rec.blocked = true; return { success: false, blocked: true, reason: "On Hold" }; }
    if (rec.overlap || t.closed) return { success: false, error: "already in progress" };
    h.inFlight.set(pos, "close");
    S.noteAgentOperation(pos);
    try {
      if (h.closeMs) await new Promise((r) => setTimeout(r, h.closeMs));
      if (h.closeFails > 0) { h.closeFails--; return { success: false, error: "boom" }; }
      const w = h.world.get(pos);
      rec.pnl = w?.pnl;
      rec.record = buildPerfRecord({ source: "closed_api", tracked: t, close: { position: pos, pool: t.pool, pool_name: t.pool_name, minutes_held: 5, minutes_oor: 0, close_reason: args.reason, pnl_sol: ((w?.pnl ?? 0) / 100) * t.amount_sol } });
      S.recordClose(pos, args.reason);
      rec.done = true;
      return { success: true };
    } finally { h.inFlight.delete(pos); }
  },
};

mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: T0 });
export const I = await import(url("index.js"));
export const S = await import(url("state.js"));
export const { config } = await import(url("config.js"));
const { buildPerfRecord } = await import(url("perf-record.js"));
export const { holdOverrideActive } = await import(url("hold-override.js"));
const { handsOffActive } = await import(url("hands-off.js"));
export const K = await import(url("position-agent-config.js"));

export const flush = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); await new Promise((r) => setImmediate(r)); };
/** Time passes in steps of `step` ms. */
export async function advance(ms, step = 250) { for (let t = 0; t < ms; t += step) { mock.timers.tick(Math.min(step, ms - t)); await flush(); } }

const ALPHA = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
let made = 0;
const address = () => { made++; let s = "Ag"; let x = made * 7919 + 13; while (s.length < 43) { x = (x * 48271) % 2147483647; s += ALPHA[x % ALPHA.length]; } return s; };
export function open({ pnl = 0, held = false, capital = 1 } = {}) {
  const w = { position: address(), pool: address(), pnl, bin: 0, net: capital, tick: 0 };
  S.trackPosition({ position: w.position, pool: w.pool, pool_name: `P${made}-SOL`, strategy: "spot", bin_range: { min: -69, max: 0 }, amount_sol: capital, active_bin: 0, bin_step: 100, initial_value_usd: 150, base_mint: address(), entry_tvl: 300_000, token_age_hours: 500 });
  if (held) S.setPositionHold(w.position, true, "operator");
  h.world.set(w.position, w);
  w.row = () => S.peekTrackedPosition(w.position);
  return w;
}
function rowOf(w) {
  return {
    position: w.position, pool: w.pool, pair: S.peekTrackedPosition(w.position).pool_name, pnl_pct: w.pnl, pnl_basis: "sol", pnl_quality: "valid", pnl_management_ready: w.ready !== false, pnl_pct_reported: w.pnl,
    active_bin: w.bin, lower_bin: -69, upper_bin: 0, bin_step: 100, in_range: true, net_deposit_sol: w.net, net_deposit_usd: w.net * 150, deposit_sol: w.net, total_value_sol: w.net * (1 + w.pnl / 100) + (w.tick % 2) * 1e-9,
    total_value_usd: w.net, total_value_true_usd: 150, unclaimed_fees_usd: 0, fee_per_tvl_24h: 20, fee_y_amount_raw: 0, fee_x_amount_raw: 0, pnl_sol_rule: (w.net * w.pnl) / 100, age_minutes: 60,
  };
}
/** One poller tick over every open position; each reading is a new valuation (the PnL moves by a hair). */
export async function tick() { for (const w of h.world.values()) { w.tick++; w.pnl = Math.round((Math.round(w.pnl * 100) + (w.tick % 2 ? 1 : -1)) ) / 100; } return I.__tick(h.rows()); }
/** `n` ticks, 5 s apart, timers running in between. */
export async function ticks(n) { for (let i = 0; i < n; i++) { await tick(); await flush(); await advance(5_000); } }

export function reset(over = {}) {
  for (const w of h.world.values()) if (!w.row().closed) S.recordClose(w.position, "test over");
  h.world.clear();
  Object.assign(h, { closeMs: 0, closeFails: 0, up: true, answer: () => ({ error: new Error("no provider") }) });
  h.inFlight.clear();
  for (const k of ["logs", "html", "asks", "tools"]) h[k].length = 0;
  S.saveAgentBook({});
  Object.assign(config.management, {
    stopLossPct: -22.5, trailingTakeProfit: true, trailingTriggerPct: 2.1, trailingDropPct: 1, takeProfitPct: 45, holdTakeProfitMode: "off", holdThinPoolLimitMode: "off", outOfRangeWaitMinutesBelow: 60,
    youngStopEnabled: false, firstEntryProbationMode: "off", maxHoldMode: "off", trailRereadShadowMode: "off", closeEffGateEnabled: false, roundTripHarvestEnabled: false, minFeePerTvl24h: 0, tvlFloorExitMode: "off", ...over,
  });
  config.screening.smartExodusAlertEnabled = false;
  config.management.positionAgentMode = "off";
  I.__startRuntime();
}
export const closes = () => h.tools.filter((x) => x.tool === "close_position");
export const mode = async (m) => { const r = I.__setAgentMode(m); await flush(); return r; };
