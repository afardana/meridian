// Driver, not a test file (test/dlmm-pro-off.test.js): the real reads, adoption, rules, report, tool texts
// and prompts of ONE checkout over a random world of DLMM positions. usage: node <this> <cfg.json>
// cfg = { root, out, seed, config }
import fs from "node:fs";
import path from "node:path";
import * as web3 from "@solana/web3.js";
import { loadProBot, world, realTimeout, SOL } from "./pro-harness.js";

const cfg = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
let s = cfg.seed * 7919;
const R = () => { s = (s + 0x6d2b79f5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
// A fixed clock: both trees see the same times.
const T0 = Date.parse("2026-12-20T00:00:00Z");
let now = T0;
Date.now = () => now;
const key = (n) => web3.Keypair.fromSeed(Buffer.alloc(32, n)).publicKey;
const bot = await loadProBot({ stopLossPct: -15, adoptedProfitGraceMinutes: 0, closeAuditEnabled: false, netCostEstimateEnabled: false, ...cfg.config }, { root: cfg.root });
globalThis.Date = class extends Date { constructor(...a) { if (a.length) super(...a); else super(now); } static now() { return now; } };
const { S, I, dlmm, imp, config } = bot;
config.management.pnlExtremeDivergencePct = 1e9; // a divergent reading is asked again sooner since 2027-01-01 (test/divergence-refetch.test.js)
const out = [];

world.price = 1e-5;
const mint = bot.mint;
const book = Array.from({ length: 5 }, (_, i) => ({ id: key(10 + i), pool: key(60 + i), bin: -500 + i, lower: -560, upper: -491, sol: 1, dep: 1, wd: 0, fee: 0, known: i < 3, open: true }));
world.dlmm = {
  reads: [], addresses: [], records: [],
  map: (addrs) => new Map(book.filter((b) => b.open && addrs.includes(b.id.toBase58())).map((b) => [b.pool.toBase58(), {
    publicKey: b.pool, lbPair: { tokenXMint: mint, tokenYMint: SOL, activeId: b.bin, binStep: 100 }, tokenX: { mint: { decimals: 6 } }, tokenY: { mint: { decimals: 9 } },
    lbPairPositionsData: [{ publicKey: b.id, positionData: { lowerBinId: b.lower, upperBinId: b.upper, totalXAmount: String(Math.round(b.x ?? 0)), totalYAmount: String(Math.round(b.sol * 1e9)), feeX: 0, feeY: Math.round(b.fee * 1e9), positionBinData: [] } }],
  }])),
};
for (const b of book) {
  world.sigTimes.set(b.id.toBase58(), T0 / 1000 - 9000);
  if (b.known) S.trackPosition({ position: b.id.toBase58(), pool: b.pool.toBase58(), pool_name: "SF-SOL", strategy: "spot", bin_range: { min: b.lower, max: b.upper }, amount_sol: 1, active_bin: b.bin, bin_step: 100, base_mint: mint, entry_tvl: 200_000 });
}
for (let step = 0; step < 60; step++) {
  now += 5000 + Math.floor(R() * 60_000);
  world.slot += 10;
  for (const b of book) {
    b.bin += Math.round((R() - 0.5) * 12);
    const below = Math.max(0, Math.min(1, (b.upper - b.bin) / 69));
    b.sol = (1 - below) * b.dep; b.x = (below * b.dep * (1 + (R() - 0.55) * 0.3)) / (1.01 ** b.bin / 1e3) * 1e6 / 1e0 / 1e0;
    b.fee += R() * 0.001;
    if (R() < 0.04) { b.lower += 5; b.upper += 5; world.sigTimes.set(b.id.toBase58(), now / 1000); }
    if (R() < 0.03) { b.dep += 0.5; world.sigTimes.set(b.id.toBase58(), now / 1000); }
    if (R() < 0.01) b.open = false;
  }
  world.dlmm.records = book.filter((b) => b.open).map((b) => ({ positionAddress: b.id.toBase58(), pnlSolPctChange: (R() - 0.5) * 4, feePerTvl24h: 20 * R(), allTimeDeposits: { total: { sol: b.dep, usd: b.dep * 60 } }, allTimeWithdrawals: { total: { sol: b.wd, usd: 0 } }, allTimeFees: { total: { sol: 0, usd: 0 } } }));
  world.dlmm.addresses = book.filter((b) => b.open).map((b) => b.id.toBase58());
  world.dlmm.error = R() < 0.08 ? "RPC down" : null;
  const discovery = R() < 0.3;
  world.calls.length = world.urls.length = world.dlmm.reads.length = world.sent.length = world.messages.length = 0;
  let result = null, error = null;
  try { result = await dlmm.getMyPositions({ force: true, silent: true, ...(discovery ? { discovery: true, persist: false } : {}) }); } catch (e) { error = e.message; }
  if (discovery) for (const r of result?.positions ?? []) if (!S.getTrackedPosition(r.position)) { now += 200_000; S.adoptOrphanPosition(r, { reason: "manual" }); }
  if (!discovery) for (const r of result?.positions ?? []) await I.__step(r, { confirmTicks: 2, screenFirstTick: false, tickReadSlots: { slot: null, slotMax: null, endpoint: null } });
  const live = [];
  for (const b of book) live.push(await bot.pnl.isPositionAccountLive(b.id.toBase58()));
  out.push({ step, discovery, error, result, live, reads: [...world.dlmm.reads], calls: [...world.calls], urls: [...world.urls], sent: world.sent.map((x) => x.label), messages: [...world.messages], rows: structuredClone(S.getTrackedPositions(false)) });
  if (step % 10 === 9) {
    (await imp("report.js")).publishDashboardReport({ positions: result?.positions ?? [] });
    await S.reconcileStateWithChain({ minAgeMinutes: 0 }).catch((e) => out.push({ reconcile: e.message }));
    const { service_latency: _measured, ...report } = JSON.parse(fs.readFileSync(path.join(bot.dir, "dashboard-report.json"), "utf8"));
    out.push({ report });
  }
}
await new Promise((r) => realTimeout(r, 100));
const { tools } = await imp("tools/definitions.js");
const { buildSystemPrompt } = await imp("prompt.js");
const last = out.findLast((o) => o.result)?.result;
out.push({ tools, records: bot.lessons.getAllPerformance(), prompts: await Promise.all(["SCREENER", "MANAGER", "GENERAL"].map((role) => buildSystemPrompt(role, { sol: 1 }, last, null, null, null))) });
out.push({ card: last?.positions?.[0] ? I.__card(last.positions[0], 0) : null, list: (last?.positions ?? []).map((r, i) => I.renderPositionsListRow(r, i)), keys: Object.keys(config.management).filter((k) => !/^dlmmPro/.test(k)) });
fs.writeFileSync(cfg.out, JSON.stringify(out));
process.exit(0);
