// Driver for the whole-tree differentials of the poller / management per-position step
// (test/position-step.test.js, test/position-agent-off.test.js); not a test file itself.
//
// It runs ONE checkout's real code: the text of index.js's two per-position loops is taken from that
// tree (inline body or a call of position-step.js, whatever it holds) and compiled inside index.js's own
// module scope, so every helper is the tree's own. Random books of positions go through poller ticks and
// management cycles; closes, claims and straddles are answered by a fake executor. The output is every
// log line, tool call, Telegram text, tracked row and perf record.
//
// usage: node test/position-step-driver.js <cfg.json>   (MERIDIAN_DATA_DIR = the segment's data dir)
//   cfg = { root, out, world, books: [ids], from, to, agent: null | "off" | "shadow", management: overrides }
// A second call with the same data dir and `from` = the first one's `to` is a restart.
process.env.OPENAI_API_KEY = "mock-key";
process.env.OPENROUTER_API_KEY = "mock-key";
process.env.PERSIST_BACKEND = "json";
process.env.DRY_RUN = "false"; // no wallet key: nothing can be signed; executeTool is replaced below
process.env.TELEGRAM_BOT_TOKEN = "";
process.env.CLAUDE_PATH = "/nonexistent/claude";
process.env.LLM_BASE_URL = "http://127.0.0.1:1/v1";
for (const k of ["LLM_FALLBACK_BASE_URL", "LLM_FALLBACK_API_KEY", "WALLET_PRIVATE_KEY", "CLAUDE_CODE_OAUTH_TOKEN"]) delete process.env[k];
import fs from "node:fs";
import path from "node:path";
import { mock } from "node:test";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

const cfg = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const root = fs.realpathSync(cfg.root);
const url = (f) => pathToFileURL(path.join(root, f)).href;
globalThis.fetch = async () => { throw new Error("offline"); };
globalThis.WebSocket = class { constructor() { throw new Error("offline"); } };

/** The statements of the loop `head` (first one whose next line contains `mark`). */
function loopBody(src, head, close, marks) {
  const lines = src.split("\n");
  for (let i = lines.indexOf(head); i >= 0; i = lines.indexOf(head, i + 1)) {
    if (!marks.some((m) => lines.slice(i + 1, i + 16).some((l) => l.includes(m)))) continue;
    return lines.slice(i + 1, lines.indexOf(close, i)).join("\n");
  }
  throw new Error(`loop not found: ${head}`);
}
const replaced = (s, from, to) => { if (!s.includes(from)) throw new Error(`hook: ${from}`); return s.replace(from, to); };
// Trees that have the position agent, run with cfg.agent: its core is started and a fake model answers at once.
const AGENT_HOOK = `
export function __startAgent() { _agentRuntime = { waitBlocker: () => null, processBlocker: () => null, runExclusive: async (check, work) => (check() ? { ran: false } : { ran: true, result: await work() }) }; syncAgentMode({ boot: true }); }
`;
const withAgent = (s) => (cfg.agent ? replaced(replaced(s, "function agentCompletion(", "function agentCompletion(...a) { return globalThis.__ask(...a); }\nfunction __agentCompletion("), "const _agentHooks = ", "globalThis.__gatewayUp = () => true;\nconst _agentHooks = ").replace(/gatewayAnswersFor\(/g, "globalThis.__gatewayUp(") : s);
const edits = {
  [url("index.js")]: (s) => `${withAgent(s)}
export async function __poll(result, { confirmTicks, screenFirstTick, tickReadSlots }) {
  for (const p of result.positions) {
${loopBody(s, "      for (const p of result.positions) {", "      }", ["notePollerActiveBin(", "pollerPositionStep("])}
  }
}
export async function __cycle(positionData, { tvlFloorCfg, tvlLiqReads, flowInputs }) {
  const exitMap = new Map();
  for (const p of positionData) {
${loopBody(s, "    for (const p of positionData) {", "    }", ["checkTvlFloorExit(p", "managementExitStep(p"])}
  }
  return exitMap;
}
export { buildExitAction as __build, executeManagementActions as __execute };
export const __intercept = (p, exit, extra) => _straddleDecider.intercept(p, exit, extra);
${cfg.agent ? AGENT_HOOK : ""}`,
  [url("telegram.js")]: (s) => replaced(s, "export async function sendHTML(", "export async function sendHTML(...a) { globalThis.__out.push([\"html\", a[0]]); }\nasync function __sendHTML("),
  [url("tools/executor.js")]: (s) => replaced(s, "export async function executeTool(", "export async function executeTool(...a) { return globalThis.__tool(...a); }\nasync function __executeTool("),
  // Candle lines are left out: requests wait for their turn now (candle-gate.js, 2026-12-30), and there is no source here.
  [url("logger.js")]: (s) => replaced(s, "fs.appendFileSync(logFile, line + \"\\n\");", "").replace("console.error(line);", "if (!category.startsWith(\"candle\")) globalThis.__out.push([\"log\", category, message]);"),
};
registerHooks({ load(u, c, next) { const r = next(u, c); const fn = edits[u]; return fn ? { ...r, source: fn(String(r.source)) } : r; } });

const T0 = Date.parse("2026-12-20T00:00:00Z");
const TICK = 5000;
globalThis.__out = [];
mock.timers.enable({ apis: ["Date"], now: T0 + cfg.from * TICK });
const I = await import(url("index.js"));
const S = await import(url("state.js"));
const { config } = await import(url("config.js"));
const { buildPerfRecord } = await import(url("perf-record.js"));
await S.initState?.();

Object.assign(config.management, {
  stopLossPct: -22.5, trailingTakeProfit: true, trailingTriggerPct: 2.1, trailingDropPct: 1, trailingOvershootPct: 0.5, takeProfitPct: 45,
  youngStopEnabled: true, youngStopPct: -15, youngStopMaxAgeHours: 24, firstEntryProbationMode: "enforce", graceBackstopStopMode: "enforce",
  holdTakeProfitMode: "enforce", holdTakeProfitPct: 20, holdThinPoolLimitMode: "enforce", roundTripHarvestEnabled: true, harvestStraddleMode: "off",
  outOfRangeWaitMinutesBelow: 20, outOfRangeWaitMinutesAbove: 25, outOfRangeBinsToClose: 50, outOfRangeBinsToCloseUnfilled: 25,
  minFeePerTvl24h: 1, minAgeBeforeYieldCheck: 10, lowYieldPersistMinutes: 0, lowYieldClaimQuietMinutes: 0, lowYieldVerifyMinutes: 0, adoptGraceMinutes: 0,
  maxHoldMode: "enforce", maxHoldMinutes: 240, tvlFloorExitMode: "off", closeEffGateEnabled: false, adoptedProfitGraceMinutes: 20, harvestStraddleGraceMinutes: 15,
  trailRereadShadowMode: "off", stopConfirmShadowMode: "off", trailStartShadowMode: "off", roundTripFrozenTicks: 4,
});
Object.assign(config.management, cfg.management);
config.screening.smartExodusAlertEnabled = false;
if (cfg.agent) config.management.positionAgentMode = cfg.agent;

let asked = 0;
globalThis.__ask = async (o) => { asked++; return { text: JSON.stringify(o.urgent ? { action: "defer", minutes: 9, floor_pnl_pct: -26.5, reason: "x" } : { action: JSON.parse(o.user.slice(o.user.indexOf("\n") + 1)).you_may.actions.includes("close") ? "close" : "hold", reason: "x" }), model: "gateway/default" }; };
if (cfg.agent) I.__startAgent();

const rng = (seed) => () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const world = cfg.from === 0 ? {} : JSON.parse(fs.readFileSync(cfg.world, "utf8"));
const pad = (n, w) => String(n).padStart(w, "0").replace(/0/g, "o").replace(/l/g, "L");
const ALPHA = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const addr = (tag, n) => { const R = rng(n * 7919 + tag); return Array.from({ length: 43 }, () => ALPHA[Math.floor(R() * ALPHA.length)]).join(""); };
void pad;

let R; // the step's random stream
const records = [];
globalThis.__tool = async (tool, args) => {
  __out.push(["tool", tool, args]);
  const pos = args.position_address;
  const k = R();
  if (tool === "close_position") {
    const t = S.getTrackedPosition(pos);
    if (k < 0.08) return { success: false, error: "boom" };
    if (k < 0.12) return { success: false, error: "rpc 429" };
    if (t.hold_mode && !args.hold_override) return { success: false, blocked: true, reason: "hold" };
    const w = Object.values(world).flatMap((b) => b.positions).find((x) => x.position === pos);
    records.push(buildPerfRecord({ source: "closed_api", tracked: t, close: { position: pos, pool: t.pool, pool_name: t.pool_name, minutes_held: 5, minutes_oor: 0, close_reason: args.reason, pnl_pct: w?.pnl ?? null } }));
    S.recordClose(pos, args.reason);
    if (w) w.closed = true;
    return { success: true };
  }
  if (tool === "claim_fees") { S.recordClaim(pos, 0.01); return { success: true }; }
  return { success: false, error: "not in this driver" };
};

const openPosition = (book, slot, step) => {
  const n = book * 1000 + slot;
  const adopted = R() < 0.35;
  const w = { position: addr(1, n), pool: addr(2, n), pair: `T${n}-SOL`, bin: 0, lower: -69 + (R() < 0.3 ? 20 : 0), pnl: 0, cap: 1, net: 1, fees: 0, drift: R() - 0.5, opened: step, closed: false, notReady: 0 };
  w.upper = w.lower + 69;
  S.trackPosition({
    position: w.position, pool: w.pool, pool_name: w.pair, strategy: "spot", bin_range: { min: w.lower, max: w.upper }, amount_sol: 1, active_bin: 0, bin_step: 100, initial_value_usd: 150,
    base_mint: addr(3, n), entry_tvl: R() < 0.5 ? 60_000 : 300_000, token_age_hours: R() < 0.3 ? 5 : 500, first_entry: !adopted && R() < 0.3,
    ...(adopted ? { adopted: true, deployed_at: new Date(Date.now()).toISOString() } : {}),
  });
  const t = S.getTrackedPosition(w.position);
  if (adopted) t.adopted_at = new Date(Date.now()).toISOString();
  return w;
};

function rowOf(w, step) {
  const inRange = w.bin >= w.lower && w.bin <= w.upper;
  const notReady = w.notReady > 0;
  return {
    position: w.position, pool: w.pool, pair: w.pair, pnl_pct: Math.round(w.pnl * 100) / 100, pnl_basis: "sol", pnl_quality: notReady ? "missing_price" : "valid", pnl_management_ready: !notReady,
    ...(w.suspect ? { pnl_pct_suspicious: true } : {}), pnl_pct_reported: Math.round(w.pnl * 100) / 100,
    active_bin: w.bin, lower_bin: w.lower, upper_bin: w.upper, bin_step: 100, in_range: inRange, net_deposit_sol: w.net, net_deposit_usd: w.net * 150, deposit_sol: w.net,
    total_value_sol: w.cap * (1 + w.pnl / 100), total_value_usd: w.cap * (1 + w.pnl / 100), total_value_true_usd: 150 * w.cap, unclaimed_fees_usd: w.fees,
    pnl_sol_rule: (w.cap * w.pnl) / 100, fee_per_tvl_24h: w.dead ? 0.2 : 20, fee_per_tvl_24h_fetched_at: Date.now(), age_minutes: ((step - w.opened) * TICK) / 60_000,
  };
}

for (const book of cfg.books) {
  world[book] ??= { positions: [], slot: 0 };
  const b = world[book];
  for (let step = cfg.from; step < cfg.to; step++) {
    // Books follow one another on the clock, so timestamps never go back inside one book.
    const now = T0 + (book % 100000) * 86_400_000 + step * TICK * 3;
    mock.timers.setTime(now);
    R = rng(book * 100_003 + step);
    __out.push(["step", book, step]);
    while (b.positions.filter((w) => !w.closed).length < 3 && b.slot < 9) b.positions.push(openPosition(book, b.slot++, step));
    const live = b.positions.filter((w) => !w.closed);
    for (const w of live) {
      if (R() < 0.75) { // a new valuation
        const jump = R() < 0.02 ? Math.round((R() - 0.6) * 30) : 0;
        const mv = Math.round((R() - 0.5) * 9 + w.drift * 2.5) + jump;
        w.bin += mv;
        w.pnl += w.bin < w.lower ? mv : w.bin > w.upper ? 0 : mv * 0.45 + R() * 0.05;
        w.pnl = Math.max(-95, w.pnl);
      }
      if (R() < 0.02) w.drift = (R() - 0.5) * 2;
      w.suspect = R() < 0.03;
      w.notReady = w.notReady > 0 ? w.notReady - 1 : R() < 0.02 ? 3 : 0;
      if (R() < 0.01) w.dead = !w.dead;
      const e = R();
      const t = S.getTrackedPosition(w.position);
      if (e < (t.hold_mode ? 0.03 : 0.006)) S.setPositionHold(w.position, t.hold_mode !== true, "driver");
      else if (e < 0.05 && t.hold_mode) S.setPositionHandsOff(w.position, new Date(now + 600_000).toISOString(), now);
      else if (e < 0.022) S.setPositionInstruction(w.position, "close at 5%");
      else if (e < 0.03) { const f = 0.5 + R(); w.net = Math.round(w.cap * f * 1e4) / 1e4; w.pnl = (w.pnl * w.cap) / w.net; w.cap = w.net; } // top-up / withdrawal
      else if (e < 0.034) { w.lower = w.bin - 34; w.upper = w.bin + 35; } // external re-range
      else if (e < 0.038) { w.lower = w.bin - 34; w.upper = w.bin + 34; S.recordInPlaceStraddle(w.position, { bin_range: { min: w.lower, max: w.upper }, strategy: "spot", amount_x: 1, swapped_sol: 0.5 }); }
      else if (e < 0.042) S.releasePositionProfitGrace(w.position);
      else if (e < 0.043) S.noteCloseProgress(w.position, { callStartedMs: now, landed: 1, total: 2, reason: "Stop loss: driver" }); // half-finished close
    }
    const rows = live.map((w) => rowOf(w, step));
    if (step % 12 === 11) {
      const exits = await I.__cycle(rows, { tvlFloorCfg: { mode: "off" }, tvlLiqReads: null, flowInputs: null });
      __out.push(["exits", [...exits]]);
      const actions = new Map();
      for (const p of rows) {
        if (exits.has(p.position)) actions.set(p.position, I.__intercept(p, exits.get(p.position)) || await I.__build(p, exits.get(p.position)));
        else actions.set(p.position, { action: p.unclaimed_fees_usd > 0.05 ? "CLAIM" : "STAY" });
      }
      __out.push(["report", await I.__execute(rows, actions)]);
    } else {
      await I.__poll({ positions: rows }, { confirmTicks: 2, screenFirstTick: false, tickReadSlots: { slot: step, slotMax: step, endpoint: "x" } });
    }
    if (cfg.agent) await new Promise((r) => setTimeout(r, 1)); // questions run between two ticks
    for (const w of live) __out.push(["row", structuredClone(S.getTrackedPosition(w.position))]);
  }
}
fs.writeFileSync(cfg.world, JSON.stringify(world));
fs.writeFileSync(cfg.out, JSON.stringify({ out: __out, records, asked }));
process.exit(0);
