// Driver, not a test file (test/exit-rules-off.test.js): startCronJobs of ONE checkout for some simulated minutes on
// a fake clock — its own poller interval, cron schedules, management cycles, chat and dashboard closes — with fake
// position reads, tools, model and Telegram. Writes every log line, message, tool call, tick and row.
// usage: node test/cron-jobs-driver.js <cfg.json>   cfg = { root, out, seed, minutes }; MERIDIAN_DATA_DIR = its data dir
process.env.OPENAI_API_KEY = "mock-key";
process.env.OPENROUTER_API_KEY = "mock-key";
process.env.PERSIST_BACKEND = "json";
process.env.DRY_RUN = "false"; // no wallet key: nothing can be signed; the tools' work is replaced below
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
const url = (f) => pathToFileURL(path.join(fs.realpathSync(cfg.root), f)).href;
const T0 = Date.parse("2026-12-20T00:00:30Z");
globalThis.fetch = async () => { throw new Error("offline"); };
globalThis.WebSocket = class { constructor() { throw new Error("offline"); } };
const out = [];
const put = (...a) => out.push([Date.now() - T0, ...a]);
let s = cfg.seed * 7919;
const R = () => { s = (s + 0x6d2b79f5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const h = globalThis.__h = { put, rows: () => [], inner: null, loop: null, readMs: () => 300 };
const swap = (t, a, b) => { if (!t.includes(a)) throw new Error(`hook: ${a}`); return t.replace(a, () => b); };
const fake = (head, body) => (t) => swap(t, `export async function ${head}(`, `export async function ${head}(...a) { ${body} }\nasync function __${head}(`);
const all = (...fns) => (t) => fns.reduce((x, f) => f(x), t);
const edits = {
  [url("index.js")]: (t) => `${t}
export const __slot = (v) => { _commandCloseInFlight = v; };
export const __message = (m) => telegramHandler(m);
export { stopCronJobs as __stop };
`,
  [url("telegram.js")]: fake("sendHTML", 'globalThis.__h.put("html", a[0]);'),
  [url("agent.js")]: fake("agentLoop", "return globalThis.__h.loop(...a);"),
  [url("tools/executor.js")]: (t) => swap(t, "async function executeToolInner(", "async function executeToolInner(...a) { return globalThis.__h.inner(...a); }\nasync function __executeToolInner("),
  [url("tools/socket-monitor.js")]: fake("startSocketMonitor", ""),
  [url("tools/wallet.js")]: all(fake("getWalletBalances", 'return { error: "offline", sol: 0, tokens: [] };')),
  [url("tools/dlmm.js")]: fake("getMyPositions", 'const o = a[0] || {}; globalThis.__h.put("read", !!o.discovery); await new Promise((r) => setTimeout(r, globalThis.__h.readMs())); const p = globalThis.__h.rows(); return p ? { positions: p } : null;'),
  [url("logger.js")]: (t) => swap(t, "fs.appendFileSync(logFile, line + \"\\n\");", "").replace("console.error(line);", "globalThis.__h.put(\"log\", category, message);"),
};
registerHooks({ load(u, c, next) { const r = next(u, c); const fn = edits[u]; return fn ? { ...r, source: fn(String(r.source)) } : r; } });
mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: T0 });
Math.random = () => 0.5;
const S = await import(url("state.js"));
const I = await import(url("index.js"));

const world = {};
const addr = (i) => String.fromCharCode(65 + i).repeat(43);
for (let i = 0; i < 4; i++) {
  S.trackPosition({ position: addr(i), pool: `P${i}`, pool_name: `T${i}-SOL`, strategy: "spot", bin_range: { min: -69, max: 0 }, amount_sol: 1, active_bin: 0, bin_step: 100, initial_value_usd: 150, base_mint: `M${i}`, entry_tvl: 300_000 });
  world[addr(i)] = { pnl: 1, drift: R() - 0.5 };
}
h.readMs = () => (R() < 0.03 ? 9000 : 200 + 900 * R());
h.rows = () => (R() < 0.02 ? null : Object.keys(world).filter((a) => !S.getTrackedPosition(a).closed).map((a) => {
  const w = world[a];
  if (R() < 0.5) w.pnl += (R() - 0.5) * 3 + w.drift * 0.3;
  const t = S.getTrackedPosition(a), ready = R() > 0.03;
  return { position: a, pool: t.pool, pair: t.pool_name, instruction: t.instruction ?? null, pnl_pct: w.pnl, pnl_pct_reported: w.pnl, pnl_basis: "sol", pnl_quality: ready ? "valid" : "missing_price", pnl_management_ready: ready,
    active_bin: Math.round(-20 + w.pnl), lower_bin: -69, upper_bin: 0, bin_step: 100, in_range: true, net_deposit_sol: 1, net_deposit_usd: 150, deposit_sol: 1, total_value_sol: 1, total_value_usd: 1, total_value_true_usd: 150,
    unclaimed_fees_usd: R() < 0.3 ? 10 : 0, pnl_sol_rule: w.pnl / 100, fee_per_tvl_24h: 20, fee_per_tvl_24h_fetched_at: Date.now(), age_minutes: 180, fee_x_amount_raw: 1, fee_y_amount_raw: 1 };
}));
h.inner = async (tool, a) => {
  put("tool", tool, a);
  await wait(1000 + 30_000 * R() * R());
  if (tool !== "close_position") return { success: true };
  if (R() < 0.2) return { success: false, error: "boom" };
  S.recordClose(a.position_address, a.reason);
  return { success: true };
};
h.loop = async (goal) => { put("model", String(goal).slice(0, 60)); await wait(2000 + 40_000 * R()); return { content: "ok" }; };

const real = setImmediate;
const flush = async () => { for (let i = 0; i < 4; i++) await new Promise((r) => real(r)); };
I.startCronJobs();
for (let t = 0; t < cfg.minutes * 60_000; t += 250) {
  if (R() < 0.0012) { put("chat"); void I.__message({ text: "how are my positions doing", chat: { id: 1, type: "private" }, from: { id: 1 } }); }
  if (R() < 0.0008) { I.__slot(true); const ms = 20_000 * R(); setTimeout(() => I.__slot(false), ms); }
  if (R() < 0.0006) { const a = addr(Math.floor(R() * 4)); if (!S.getTrackedPosition(a).closed) S.setPositionInstruction(a, "close at 50%"); }
  if (R() < 0.0003) { put("pause"); I.__stop(); setTimeout(() => I.startCronJobs(), 15_000); }
  mock.timers.tick(250);
  await flush();
}
for (const a of Object.keys(world)) put("row", S.getTrackedPosition(a));
fs.writeFileSync(cfg.out, JSON.stringify(out));
process.exit(0);
