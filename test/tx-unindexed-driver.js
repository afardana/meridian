// Driver for test/tx-unindexed-guard.test.js (not a test file itself; adapted from the review's
// differential driver, 2026-12-21). Runs deterministic random sequences — external withdrawals,
// top-ups and re-ranges that Meteora indexes 30 s … 5 min later, the bot's own claims, signatures
// that only name the account, failed /pnl fetches, failed signature reads, a position missing
// from a read — through the REAL valuation read (tools/pnl.js buildPositionsFromMapForTests) and
// the real exit evaluator of the tree at `cfg.root`, the way index.js feeds a row (evaluator on a
// management-ready row only), and writes every row, exit, /pnl request time and the tracked
// state to `cfg.out`, with the truth per step (`unindexed`: external transactions Meteora has not
// booked yet). Run in its own process so the base commit's tree can be loaded with its own
// module instances and data dir.
//   node test/tx-unindexed-driver.js <cfg.json>     cfg = { root, out, mode, seeds, steps }
//   mode "base": the key is not set (a tree from before the guard); else txUnindexedGuardMode.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { mock } from "node:test";

const cfg = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
process.env.OPENAI_API_KEY = "mock-key";
process.env.OPENROUTER_API_KEY = "mock-key";
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";

const T0 = Date.parse("2026-12-21T00:00:00Z");
mock.timers.enable({ apis: ["setTimeout", "Date"], now: T0 });
const imp = (f) => import(pathToFileURL(path.join(cfg.root, f)).href);
const pnl = await imp("tools/pnl.js");
const state = await imp("state.js");
const { config } = await imp("config.js");
config.screening.degenLaneMode = "off"; // degen lane (2026-12-27) postdates the base tree: off = byte-identical (proves it)
await state.ensureStateInitialized?.();
mock.timers.reset();

config.pnl.depositCacheTtlSec = 300;
config.pnl.signatureCheckIntervalSec = 60;
config.management.marketPnlDisplayEnabled = false;
config.management.redepositBasisMode = "off";
config.management.pnlExtremeDivergencePct = 1e9; // a divergent reading is asked again sooner since 2027-01-01 (test/divergence-refetch.test.js)
if (cfg.mode !== "base") config.management.txUnindexedGuardMode = cfg.mode;
const mgmt = { ...config.management, stopLossPct: -12, trailingTakeProfit: true, trailingTriggerPct: 2, trailingDropPct: 1 };

const jsonRes = (body) => ({ ok: true, status: 200, statusText: "x", json: async () => body, text: async () => JSON.stringify(body) });
const SOL = config.tokens.SOL;
const XMINT = "FrgX111111111111111111111111111111111111111";
const WALLET = "WaLLet11111111111111111111111111111111111111";
function rng(seed) { let s = seed >>> 0; return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; }; }
const record = (pos, pool, t) => ({
  positionAddress: pos, poolAddress: pool, owner: WALLET,
  allTimeDeposits: { total: { sol: t.d, usd: t.d * 150 } }, allTimeWithdrawals: { total: { sol: t.w, usd: t.w * 150 } },
  allTimeFees: { total: { sol: t.f, usd: t.f * 150 } }, createdAt: 1_700_000_000, tokenX: "FROGBOY", tokenY: "SOL",
  feePerTvl24h: 5, isOutOfRange: false, pnlSolPctChange: -3,
});
const positionData = (c) => ({
  lowerBinId: c.lower, upperBinId: c.lower + 69, totalXAmount: "0", totalYAmount: String(Math.round(c.val * 1e9)),
  feeX: "0", feeY: String(c.feeY), lastUpdatedAt: { toString: () => String(1766270000 + c.v * 100) },
  totalClaimedFeeXAmount: { toString: () => "500000" }, totalClaimedFeeYAmount: { toString: () => String(385149000 + c.claimed) },
  positionBinData: [{ binId: c.lower, positionLiquidity: String(8000 + c.v), positionXAmount: "0", positionYAmount: "1" }],
});
const strip = (t) => JSON.parse(JSON.stringify(t, (k, v) => (/_at$|At$|validated_at|events|notes|lastUpdated/.test(k) ? undefined : v)));

const out = [];
for (let seed = 1; seed <= cfg.seeds; seed++) {
  const R = rng(seed);
  const pool = `TxuPool${String(seed).padStart(3, "0")}111111111111111111111111111111111`;
  const P = [0, 1].map((i) => `TxuPos${String(seed).padStart(3, "0")}${i}11111111111111111111111111111111`);
  pnl.resetMeteoraCacheForTests(); pnl.resetPoolDiscoveryCacheForTests();
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: T0 });
  const chain = P.map(() => ({ v: 0, lower: -640, val: 2.5, feeY: 1000, claimed: 0, sig: "s0" }));
  const met = P.map(() => ({ d: 5.9996, w: 2.998, f: 0.385149 }));
  let pendingIdx = []; // { at, apply }: what Meteora's indexer has not booked yet
  let failUntil = 0;
  const calls = [];
  globalThis.fetch = (url) => {
    const u = String(url);
    if (u.includes("datapi.jup.ag")) return Promise.resolve(jsonRes([{ id: SOL, usdPrice: 150 }, { id: XMINT, usdPrice: 0.0001 }]));
    if (u.includes("/pnl?")) {
      calls.push(Date.now() - T0);
      if (Date.now() < failUntil) return Promise.reject(new TypeError("fetch failed"));
      pendingIdx = pendingIdx.filter((x) => { if (x.at <= Date.now()) { x.apply(); return false; } return true; });
      return Promise.resolve(jsonRes({ positions: P.map((p, i) => record(p, pool, met[i])) }));
    }
    if (u.includes("pool-discovery-api")) return Promise.resolve(jsonRes({ data: [] }));
    return Promise.reject(new Error("unexpected"));
  };
  pnl.setLatestSigReaderForTests(async (addr) => (R() < 0.05 ? undefined : chain[P.indexOf(addr)].sig));
  try {
    P.forEach((p) => {
      state.trackPosition({ position: p, pool, pool_name: "FROGBOY-SOL", strategy: "spot", bin_range: { min: -640, max: -571 }, amount_sol: 2.998, active_bin: -589, bin_step: 100, initial_value_usd: 450 });
      if (R() < 0.5) state.getTrackedPosition(p).rebalance_count = 1;
      pnl.invalidatePositionPnlCache(p, { signature: "s0" });
    });
    for (let step = 0; step < cfg.steps; step++) {
      mock.timers.tick(5000);
      const r = R(); const i = R() < 0.5 ? 0 : 1; const c = chain[i];
      if (r < 0.04) { // external withdrawal
        const amt = 0.05 + R() * 0.3; c.v++; c.val -= amt; c.sig = `e${seed}-${step}`;
        pendingIdx.push({ i, ext: true, at: Date.now() + 30_000 + R() * 300_000, apply: () => { met[i].w += amt; } });
      } else if (r < 0.08) { // external top-up
        const amt = 0.05 + R() * 0.5; c.v++; c.val += amt; c.sig = `t${seed}-${step}`;
        pendingIdx.push({ i, ext: true, at: Date.now() + 30_000 + R() * 300_000, apply: () => { met[i].d += amt; } });
      } else if (r < 0.11) { // own claim: the bot invalidates with the confirmed signature
        const fee = c.feeY; c.v++; c.claimed += fee; c.feeY = 0; c.sig = `o${seed}-${step}`;
        pnl.invalidatePositionPnlCache(P[i], { poolAddress: pool, signature: c.sig });
        pendingIdx.push({ i, ext: false, at: Date.now() + 30_000 + R() * 200_000, apply: () => { met[i].f += fee / 1e9; } });
      } else if (r < 0.13) { // external re-range, same value
        c.v++; c.lower += 17; c.sig = `r${seed}-${step}`;
      } else if (r < 0.15) { failUntil = Date.now() + R() * 120_000; } // Meteora down for a while
      else if (r < 0.17) { c.sig = `x${seed}-${step}`; }                 // a signature that only names the account
      c.feeY += Math.floor(R() * 5000);
      c.val += (R() - 0.5) * 0.01;
      const present = R() < 0.03 ? [0] : [0, 1];
      const map = new Map([[pool, {
        lbPair: { tokenXMint: { toString: () => XMINT }, tokenYMint: { toString: () => SOL }, activeId: -589, binStep: 100 },
        tokenX: { mint: { decimals: 6 } }, tokenY: { mint: { decimals: 9 } },
        lbPairPositionsData: present.map((k) => ({ publicKey: { toString: () => P[k] }, positionData: positionData(chain[k]) })),
      }]]);
      const res = await pnl.buildPositionsFromMapForTests(WALLET, map);
      const exits = res.positions.map((row) => {
        if (row.pnl_management_ready === false) { state.noteUnverifiedRangeReading?.(row.position, { ...row }, mgmt); return null; }
        const exit = state.updatePnlAndCheckExits(row.position, { ...row }, mgmt);
        return exit ? { action: exit.action, reason: exit.reason } : null;
      });
      // truth: external transactions of each position that Meteora's record does not show yet (by its
      // own clock; the bot's cached record can be older still)
      const unindexed = P.map((_, k) => pendingIdx.filter((x) => x.ext && x.i === k).length);
      out.push({ seed, step, unindexed, P, rows: res.positions.map((row) => { const { snapshot_at, ...rest } = row; return rest; }), exits });
    }
    out.push({ seed, calls: [...calls], tracked: P.map((p) => strip(state.getTrackedPosition(p))) });
  } finally { mock.timers.reset(); pnl.setLatestSigReaderForTests(null); }
}
fs.writeFileSync(cfg.out, JSON.stringify(out));
await state.flushState?.();
process.exit(0);
