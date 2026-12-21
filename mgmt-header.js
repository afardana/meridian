// Header of the rolling "🔄 Management Cycle" Telegram message (2026-12-08, plan 18).
//
// Operator: "Above it's shown the amount of SOLs, but the value does not include idle SOLs."
// The header used to show only the sum of the open positions' values. It now shows the
// WALLET total (the same AUM the dashboard and the balance chart use) with the parts
// split out, built only from figures the cycle already has — no extra RPC call:
//   - positions value + unclaimed fees: this cycle's fresh getMyPositions rows;
//   - idle SOL, position rent and held tokens: the last balance sample (`_lastSampledAum`,
//     the piggyback sample at the end of the previous cycle or the 5-min cron — ≤ one
//     cycle old);
//   - open limit orders: the same sample's order read, shown BESIDE the total, never in
//     it (AUM excludes order escrow by contract).
// The sample's idle figure belongs to a different wallet state, and adding it would double-count or
// drop SOL, when (a) it saw a different number of positions than this cycle (a deploy / close landed
// in between, or a just-discovered position is not adopted yet), or (b) the unclaimed fees fell since
// the sample by more than FEE_DROP_TOL_SOL (a claim moved fees into idle). The header then shows
// positions only and says the idle figure is pending. Not detectable here: an operator withdrawal or
// a limit-order fill between the sample and the cycle (the total is then off for one cycle).
//
// Leaf module: pure, no imports, SOL amounts only. Every figure here is SOL; real USD is
// only ever total × the cached SOL price (never a `*_usd` field — unit landmine).

const isNum = (v) => typeof v === "number" && Number.isFinite(v);
export const FEE_DROP_TOL_SOL = 0.0005;
const sol = (v, dec = 4) => `◎${Number(v || 0).toFixed(dec)}`;

/**
 * @param {object} o
 * @param {number} o.positionsSol      Σ position value (SOL), fresh this cycle, fees excluded
 * @param {number} o.unclaimedSol      Σ unclaimed fees (SOL), fresh this cycle
 * @param {number} o.positionCount     open positions this cycle
 * @param {object|null} o.aum          last balance sample's `aum` (tools/wallet.js), or null
 * @param {object|null} [o.orders]     last sample's open-limit-order read { sol, count }, or null
 * @param {number} [o.solPriceUsd]     cached SOL/USD price (0 = unknown → no $ shown)
 * @param {string} [o.nextScreenText]  "4m 10s" | "Immediate"
 * @returns {string} Telegram HTML (2–3 lines)
 */
export function formatMgmtWalletHeader({
  positionsSol = 0,
  unclaimedSol = 0,
  positionCount = 0,
  aum = null,
  orders = null,
  solPriceUsd = 0,
  nextScreenText = null,
} = {}) {
  const usd = (s) => (solPriceUsd > 0 && isNum(s) ? ` ($${(s * solPriceUsd).toFixed(2)})` : "");
  const next = nextScreenText ? ` · ⏱️ next screen <code>${String(nextScreenText).replace(/[<>&]/g, "")}</code>` : "";

  const countOk = aum && isNum(aum.idle_sol) && isNum(aum.position_count) && aum.position_count === positionCount;
  const feesOk = !aum || !isNum(aum.unclaimed_sol) || aum.unclaimed_sol - unclaimedSol <= FEE_DROP_TOL_SOL;
  const sampleUsable = countOk && feesOk;

  if (!sampleUsable) {
    const why = aum ? "idle pending (the wallet changed since the last read)" : "idle pending (no wallet read yet)";
    return `💼 <b>${sol(positionsSol)}</b> in positions${usd(positionsSol)} · 💵 fees ${sol(unclaimedSol)}${next}\n` +
      `   ${why}`;
  }

  const idle = aum.idle_sol;
  const rent = (aum.rent_sol || 0) + (aum.recoverable_rent_sol || 0);
  const tokens = aum.tokens_sol || 0;
  const total = positionsSol + unclaimedSol + idle + rent + tokens;

  const parts = [
    `${sol(positionsSol)} in positions`,
    `${sol(idle)} idle`,
    `${sol(unclaimedSol)} fees`,
  ];
  if (rent >= 0.0001) parts.push(`${sol(rent)} rent`);
  if (tokens >= 0.0001) parts.push(`${sol(tokens)} tokens`);

  let out = `💼 <b>${sol(total)}</b> wallet${usd(total)}${next}\n   ${parts.join(" · ")}`;
  if (orders && isNum(orders.sol) && orders.count > 0) {
    out += `\n   📋 ${sol(orders.sol)} in ${orders.count} limit order${orders.count === 1 ? "" : "s"} (not in the total)`;
  }
  return out;
}
