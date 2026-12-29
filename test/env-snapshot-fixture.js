// Fixed inputs of test/env-snapshot.test.js.
const now = Date.parse("2026-12-28T21:35:00Z");
const limits = { window: "1h", minTvl: 100_000, maxTvl: 800_000, degen: { minTvlUsd: 15_000, sharePct: 2 }, scoutSol: null, minTx: 2, minFee: 0.05, minFee24h: 1.5, minVolumeTvl: 0.1, minBinStep: 80, maxBinStep: 125, postStopHours: null, slippagePct: 5 };
const ago = (min) => now - min * 60_000;
const rows = [
  { position: "p1", pair: "2027-SOL", pnl_pct: 0.42, active_bin: 12, lower_bin: -60, upper_bin: 9, minutes_out_of_range: 12, age_minutes: 185 },
  { position: "p2", pair: "TWO-SOL", pnl_pct: -3.14, active_bin: -20, lower_bin: -60, upper_bin: 9, age_minutes: 121 },
  { position: "p3", pair: "SOLC-SOL", pnl_pct: -18.3, active_bin: -80, lower_bin: -60, upper_bin: 9, minutes_out_of_range: 3000, hold_mode: true, age_minutes: 12_960 },
];
const closes = [
  { name: "PCT-SOL", at: now - 42_000, pnl_pct: 1.31, net_sol: 0.0132, family: "harvest" },
  { name: "SOLC-SOL", manual: true, at: ago(130), pnl_pct: -4.2, net_sol: -0.08, family: "manual" },
  { name: "NIFE-SOL", at: ago(300), pnl_pct: -20.5, net_sol: -0.21, family: "young_stop" },
  { name: "BULL-SOL", at: ago(400), pnl_pct: 2.6, net_sol: 0.32, family: "trailing_tp" },
];
const rules = {
  live: ["stop -22.5%", "young-token stop -10% (token < 12h at entry)", "trailing from +2% drop 1", "take-profit +45%", "harvest above range (model: re-centre or cash)", "> 50 bins above range", "unfilled and > 25 bins above", "below range 60m", "above range 720m", "low yield < 1%/24h", "TVL exit (pool < $5000 + PnL ≤ -20% or heavy selling + ≥ 50% of liquidity gone)", "position agent (closes or defers)"],
  graceWaits: ["stop", "young-token stop", "trailing", "take-profit", "harvest"], adoptionWaits: ["far-above", "unfilled", "low yield (first 30m)"], graceOnly: [],
  onHold: ["TVL exit", "take-profit +45% (not in a grace)", "position agent"], handsOff: [],
};
const services = [{ name: "LP study", state: "down", why: "chain scan: HTTP 500", at: ago(3) }, { name: "token stories", state: "none", why: "0 of the last 6 lookups", at: now - 9000 }, { name: "prices", state: "ok", at: now - 3000 }, { name: "RPC", state: "ok", why: "4 of 4 endpoints usable" }, { name: "model", state: "ok", at: ago(6) }];

export const CONTEXT_FIXTURE = {
  now, limits,
  getters: (o = {}) => ({
    wallet: () => ({ sol: "sol" in o ? o.sol : 2.413, at: "walletAt" in o ? o.walletAt : now - 4000, gasReserveSol: 0.05, minDeploySol: 0.4, sizeSol: 1.1, slotsUsed: 2, slotsMax: 5, heldExcluded: true }),
    positions: () => ({ rows: o.rows ?? rows, at: "positionsAt" in o ? o.positionsAt : now - 4000 }),
    tracked: (a) => ({ row: a === "p9" ? null : {}, manual: a === "p3", tags: { p2: ["grace 43m left"], p3: ["hands-off"] }[a] }),
    closes: () => ({ rows: o.closes ?? closes }), limits: () => o.limits ?? limits, rules: () => rules, services: () => ({ list: o.services ?? services }),
  }),
  // 30 hours of 5m candles: a rise, then a slow fall; deterministic.
  candles: () => Array.from({ length: 360 }, (_, i) => { const p = (k) => 1 + Math.sin(k / 40) * 0.3 + Math.sin(k * 1.7) * 0.01; return { timestamp: now / 1000 - (359 - i) * 300, open: p(i), close: p(i + 1), high: Math.max(p(i), p(i + 1)) * 1.004, low: Math.min(p(i), p(i + 1)) * 0.996, volume: 1000 + (i % 7) * 350 }; }),
  flow: { s5m: { buy: 1210, sell: 930, num_buys: 14, num_sells: 9, num_traders: 12 }, s1h: { buy: 84_200, sell: 70_350, num_buys: 412, num_sells: 388, num_traders: 233 } },
  check: { status: "ok", at: now - 12_000, readings: { tvl: 21_300, minTvl: 15_000, txPerMin: 4.2, minTx: 2 }, free: 2, amountSol: 0.98, cap: "2 % of pool TVL" },
  screening: { timeframe: "1h", minTvl: 100_000, degenLaneMode: "enforce", degenMinTvlUsd: 15_000, degenMaxPoolSharePct: 2, lpStudyEnabled: true, runupEntryMode: "off" },
  strategy: { strategy: "spot", playstyle: "balanced", minBinsBelow: 60, maxBinsBelow: 69, targetDownsidePct: null },
  candidate: (name, pool) => ({
    pool: { pool, name, base: { symbol: name, mint: "M1" }, bin_step: 100, fee_pct: 2, tvl: 21_300, active_tvl: 20_100, volume_window: 84_000, fee_active_tvl_ratio: 0.7924, metrics_window: "1h", volatility: 2.4, volatility_timeframe: "1h", mcap: 910_000, holders: 1200, organic_score: 78, token_age_hours: 31, price_change_pct: 4.2, _degenLane: true },
    sw: null, n: null, mem: null, ti: { global_fees_sol: 88.5, launchpad: "pump.fun", audit: { top_holders_pct: "21.40" }, stats_1h: { price_change: 3.1, net_buyers: 40 } },
  }),
};
