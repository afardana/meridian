// Driver for test/divergence-refetch.test.js (not a test file itself). Runs scripted sequences of
// 5 s poller reads through the real valuation read of the tree at argv[2] and writes, per sequence,
// every row, every /pnl request time and the log lines to argv[3].
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { mock } from "node:test";

const [root, outFile] = process.argv.slice(2);
Object.assign(process.env, { OPENAI_API_KEY: "mock-key", DRY_RUN: "true", PERSIST_BACKEND: "json" });
const T0 = Date.parse("2027-01-01T15:00:00Z");
mock.timers.enable({ apis: ["setTimeout", "Date"], now: T0 });
const imp = (f) => import(pathToFileURL(path.join(root, f)).href);
const pnl = await imp("tools/pnl.js");
const state = await imp("state.js");
const { config } = await imp("config.js");
await state.ensureStateInitialized?.();
mock.timers.reset();
config.pnl.depositCacheTtlSec = 300;
config.pnl.signatureCheckIntervalSec = 1e9; // no signature reads (no RPC)
config.management.pnlExtremeDivergencePct = 50;

const SOL = config.tokens.SOL;
const XMINT = "MaxX111111111111111111111111111111111111111";
const WALLET = "WaLLet11111111111111111111111111111111111111";
const json = (body) => Promise.resolve({ ok: true, status: 200, statusText: "x", json: async () => body, text: async () => JSON.stringify(body) });

// answer(t): what Meteora says at second t: null = the request fails, else { pos: { pct, dep, wd } }
// value(t, i): SOL in position i (deposit 1)
const GOOD = { pct: 0.56, dep: 1, wd: 0 };
const BAD = { pct: 1395.11, dep: 1, wd: 0 };
const both = (a, b) => ({ 0: a, 1: b });
const flat = () => 1.0056;
const SEQUENCES = {
  // the record of t=0 is good; the refresh at 300 s is bad once
  production: { secs: 700, n: 1, value: flat, answer: (t, k) => both(k === 1 ? BAD : GOOD) },
  // a top-up Meteora does not show for `n` seconds
  lasting: { secs: 1500, n: 1, value: () => 2.0056, answer: () => both({ pct: 0.56, dep: 1, wd: 0 }) },
  topUpIndexed: { secs: 400, n: 1, value: () => 2.0056, answer: (t) => both(t < 90 ? GOOD : { pct: 0.28, dep: 2, wd: 0 }) },
  // after the bad answer Meteora is down for 100 s
  failing: { secs: 700, n: 1, value: flat, answer: (t, k) => (k === 1 ? both(BAD) : t > 300 && t < 400 ? null : both(GOOD)) },
  twoOneBad: { secs: 700, n: 2, value: flat, answer: (t, k) => both(k === 1 ? BAD : GOOD, GOOD) },
  twoLasting: { secs: 1200, n: 2, value: (t, i) => 2.0056 + i, answer: () => both(GOOD, GOOD) },
  flapping: { secs: 3600, n: 1, value: flat, answer: (t, k) => both(k % 2 ? GOOD : BAD) },
  // the bad answer's deposits are wrong, its own figure is right
  badDeposits: { secs: 700, n: 1, value: flat, answer: (t, k) => both(k === 1 ? { pct: 0.56, dep: 10, wd: 0 } : GOOD) },
  // wrong deposits and a figure that agrees with them: nothing to compare against
  badConsistent: { secs: 700, n: 1, value: flat, answer: (t, k) => both(k === 1 ? { pct: 0.28, dep: 2, wd: 1 } : GOOD) },
  // never more than 50 pp apart: prices move, Meteora fails now and then
  calm: { secs: 3600, n: 2, value: (t, i) => 1 + 0.2 * Math.sin(t / 90 + i), answer: (t, k) => (k % 4 === 3 ? null : both({ pct: 20 * Math.sin(t / 90), dep: 1, wd: 0 }, { pct: -30, dep: 1, wd: 0 })) },
};

const results = {};
let seq = 0;
for (const [name, s] of Object.entries(SEQUENCES)) {
  seq++;
  const pool = `DivPool${seq}${"1".repeat(36)}`.slice(0, 43);
  const P = [0, 1].slice(0, s.n).map((i) => `DivPos${seq}${i}${"1".repeat(40)}`.slice(0, 43));
  pnl.resetMeteoraCacheForTests(); pnl.resetPoolDiscoveryCacheForTests();
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: T0 });
  const lines = [];
  const realError = console.error;
  console.error = (l) => { lines.push(String(l).replace(/^\[[^\]]*\] /, "")); };
  const calls = [];
  globalThis.fetch = (url) => {
    const u = String(url);
    if (u.includes("datapi.jup.ag")) return json([{ id: SOL, usdPrice: 150 }, { id: XMINT, usdPrice: 0.0001 }]);
    if (u.includes("pool-discovery-api")) return json({ data: [] });
    if (!u.includes("/pnl?")) return Promise.reject(new Error("unexpected"));
    const t = (Date.now() - T0) / 1000;
    const a = s.answer(t, calls.length);
    calls.push(t);
    if (!a) return Promise.reject(new TypeError("fetch failed"));
    return json({ positions: P.map((p, i) => ({
      positionAddress: p, poolAddress: pool, owner: WALLET, createdAt: 1_700_000_000, tokenX: "MAX", tokenY: "SOL",
      allTimeDeposits: { total: { sol: a[i].dep, usd: a[i].dep * 150 } }, allTimeWithdrawals: { total: { sol: a[i].wd, usd: a[i].wd * 150 } },
      allTimeFees: { total: { sol: 0, usd: 0 } }, feePerTvl24h: 5, isOutOfRange: false, pnlSolPctChange: a[i].pct,
    })) });
  };
  const ticks = [];
  try {
    for (const p of P) {
      state.trackPosition({ position: p, pool, pool_name: "Max-SOL", strategy: "spot", bin_range: { min: 50, max: 118 }, amount_sol: 1, active_bin: 100, bin_step: 100, initial_value_usd: 150 });
      pnl.invalidatePositionPnlCache(p, { signature: "s0" });
    }
    for (let t = 0; t <= s.secs; t += 5) {
      const map = new Map([[pool, {
        lbPair: { tokenXMint: { toString: () => XMINT }, tokenYMint: { toString: () => SOL }, activeId: 100, binStep: 100 },
        tokenX: { mint: { decimals: 6 } }, tokenY: { mint: { decimals: 9 } },
        lbPairPositionsData: P.map((p, i) => ({ publicKey: { toString: () => p }, positionData: { lowerBinId: 50, upperBinId: 118, totalXAmount: "0", totalYAmount: String(Math.round(s.value(t, i) * 1e9)), feeX: "0", feeY: "0", positionBinData: [] } })),
      }]]);
      ticks.push({ t, rows: (await pnl.buildPositionsFromMapForTests(WALLET, map)).positions });
      mock.timers.tick(5000);
    }
  } finally { mock.timers.reset(); console.error = realError; }
  results[name] = { calls, ticks, lines, runs: pnl.divergenceRunsForTests?.() ?? null };
}
fs.writeFileSync(outFile, JSON.stringify(results));
await state.flushState?.();
process.exit(0);
