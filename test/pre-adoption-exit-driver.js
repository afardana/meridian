// Driver for test/pre-adoption-basis.test.js (not a test file itself), from the independent review's
// probes: adopts each account from its own valuation in the tree at `cfg.root`, then reads it every
// 30 s with a flat value through the REAL valuation and the real exit path — assessValuation →
// confirmPeak → updatePnlAndCheckExits → registerExitSignal, or the hold branch
// (observeHeldPosition, take profit on HOLD in enforce) — until the exit is confirmed.
//   node test/pre-adoption-exit-driver.js <cfg.json>
//   cfg = { root, out, mode, minutes, cases: [{ name, dep, wd, v, fees?, pct?, held, v2? (value after adoption) }], stop? }
//   out = { [name]: { first (management cycle would act), fired, readings, notReady, rows, amount_sol } }
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { mock } from "node:test";

const cfg = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
process.env.OPENAI_API_KEY = "mock-key";
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";
delete process.env.TELEGRAM_BOT_TOKEN;
const imp = (f) => import(pathToFileURL(path.join(cfg.root, f)).href);
const pnl = await imp("tools/pnl.js");
const state = await imp("state.js");
const { config } = await imp("config.js");
config.screening.degenLaneMode = "off"; // degen lane (2026-12-27) postdates the base tree: off = byte-identical (proves it)
const I = await imp("index.js");
const HO = await imp("hold-observer.js");
await state.ensureStateInitialized?.();
Object.assign(config.management, {
  solMode: true, txUnindexedGuardMode: "off", redepositBasisMode: cfg.mode, stopLossPct: cfg.stop ?? -15, takeProfitPct: 45,
  trailingTakeProfit: true, trailingTriggerPct: 2.1, trailingDropPct: 1, adoptedProfitGraceMinutes: 60, profitGraceStopLossMode: "paused",
  holdTakeProfitMode: "enforce", holdTakeProfitPct: 45, holdThinPoolLimitMode: "off", maxHoldMode: "off",
});
const SOL = config.tokens.SOL, SOL_USD = 60, ACTIVE = -618;
const XMINT = "SynthMint" + "1".repeat(35), WALLET = "SynthWa11et" + "1".repeat(33);
const res = (b) => ({ ok: true, status: 200, statusText: "x", headers: new Headers(), json: async () => b, text: async () => JSON.stringify(b) });
let cur = null;
globalThis.fetch = async (url) => {
  const u = String(url);
  if (u.includes("datapi.jup.ag")) {
    const updatedAt = new Date(Date.now() - 3000).toISOString();
    return res([{ id: SOL, usdPrice: SOL_USD, updatedAt, symbol: "SOL" }, { id: XMINT, usdPrice: Math.pow(1.01, ACTIVE) * 1e-3 * SOL_USD, updatedAt, symbol: "SYN" }]);
  }
  if (u.includes("/pnl?")) {
    const tot = (v) => ({ total: { sol: String(v), usd: v * SOL_USD } });
    return res({ positions: [{ positionAddress: cur.pos, poolAddress: cur.pool, owner: WALLET, allTimeDeposits: tot(cur.dep), allTimeWithdrawals: tot(cur.wd), allTimeFees: tot(cur.fees), pnlSolPctChange: cur.pct, createdAt: 1_796_512_428, tokenX: "SYN", tokenY: "SOL", feePerTvl24h: 4, isOutOfRange: false }] });
  }
  throw new Error("no pool detail in this test");
};
async function read() {
  pnl.resetMeteoraCacheForTests();
  pnl.resetPoolDiscoveryCacheForTests();
  pnl.setLatestSigReaderForTests(() => "s");
  const y = String(Math.round(cur.y * 1e9));
  return (await pnl.buildPositionsFromMapForTests(WALLET, new Map([[cur.pool, {
    lbPair: { tokenXMint: { toString: () => XMINT }, tokenYMint: { toString: () => SOL }, activeId: ACTIVE, binStep: 100 },
    tokenX: { mint: { decimals: 6 } }, tokenY: { mint: { decimals: 9 } },
    lbPairPositionsData: [{ publicKey: { toString: () => cur.pos }, positionData: { lowerBinId: -653, upperBinId: -584, totalXAmount: "0", totalYAmount: y, feeX: "0", feeY: "0", positionBinData: [{ binId: -653, positionXAmount: "0", positionYAmount: y }] } }],
  }]]))).positions[0];
}
let T = Date.parse("2026-12-26T00:00:00Z");
mock.timers.enable({ apis: ["Date"], now: T });
const deps = { ...I._holdObserverDepsForTest(), sendHTML: async () => {} };
const out = {};
let n = 0;
for (const c of cfg.cases) {
  const k = String(++n).padStart(4, "0");
  T += 86_400_000; mock.timers.setTime(T);
  cur = { pos: `SynPos${k}${"1".repeat(34)}`, pool: `SynPoo${k}${"1".repeat(34)}`, dep: c.dep, wd: c.wd, fees: c.fees ?? 0, y: c.v, pct: null };
  state.adoptOrphanPosition(await read());
  const t = state.getTrackedPosition(cur.pos);
  if (c.held) state.setPositionHold(cur.pos, true, "driver");
  cur.pct = c.pct ?? null;
  const r = { first: null, fired: null, readings: 0, notReady: 0, rows: [], amount_sol: null };
  for (let i = 0; i < cfg.minutes * 2 && !r.fired; i++) {
    T += 30_000; mock.timers.setTime(T);
    cur.y = (c.v2 ?? c.v) + (i % 2) * 0.0002; // distinct valuations at a flat value
    const row = await read();
    r.readings++;
    if (row.pnl_management_ready !== true) r.notReady++;
    r.rows.push([row.pnl_pct, row.pnl_pct_reported, row.pnl_quality]);
    if (row.pnl_management_ready !== true) continue;
    if (c.held) {
      const e = HO.observeHeldPosition(row, t, { source: i % 6 === 0 ? "management" : "poller", confirmTicks: 2, cfg: config.management, deps });
      if (e) r.fired = { action: e.action, at_min: (i + 1) / 2, pnl_pct: row.pnl_pct };
    } else {
      const a = I._assessValuationForTest(row);
      if (a.fresh && !a.suspect) state.confirmPeak(cur.pos, row.pnl_pct, 2);
      const e = state.updatePnlAndCheckExits(cur.pos, row, config.management);
      if (e && !r.first) r.first = { action: e.action, at_min: (i + 1) / 2, pnl_pct: row.pnl_pct };
      if (state.registerExitSignal(cur.pos, e?.action ?? null, 2, null, { fresh: a.fresh })?.fire) r.fired = { action: e.action, at_min: (i + 1) / 2, pnl_pct: row.pnl_pct };
    }
  }
  r.amount_sol = t.amount_sol;
  r.not_applied = t.pre_adoption_basis?.not_applied ?? null;
  r.pre_adoption = t.pct_basis_last?.pre_adoption === true;
  t.closed = true;
  out[c.name] = r;
}
fs.writeFileSync(cfg.out, JSON.stringify(out));
process.exit(0);
