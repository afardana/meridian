// runup-entry-books.js — what a two-sided run-up entry leaves in the books (2026-12-28). Pure.
//
// Meteora's record values the deposit at the pool price when it lands: SOL side + deposited tokens ×
// price. What was PAID is the whole deploy amount. The difference is two things, both booked the way
// the harvest straddle's are (net-cost.js, straddle-flow.js, modelled-net.js):
//   entry cost  SOL spent − ALL tokens bought × price at the deposit   (source "runup_entry")
//   leftover    bought tokens the deposit did not take (headroom, rounding): sold with the next
//               auto-swap; only their later price change is added to the modelled net
// so gross − entry cost + leftover change = what the wallet gains or loses (test/runup-entry.test.js).

import { tokenDeltaFromTx } from "./straddle-flow.js";
import { binPriceSolPerToken, decodeDlmmActiveBins, mergeEntryCost, straddleEntryCost } from "./net-cost.js";
import { RUNUP_ENTRY_SHAPE, runupEntryStamp } from "./runup-entry.js";

const r6 = (v) => Math.round(v * 1e6) / 1e6;

/** A getTransaction answer (compiled instructions) in the shape decodeDlmmActiveBins reads. */
function withProgramIds(tx) {
  const msg = tx?.transaction?.message;
  const keys = [...(msg?.staticAccountKeys ?? msg?.accountKeys ?? []), ...(tx?.meta?.loadedAddresses?.writable ?? []), ...(tx?.meta?.loadedAddresses?.readonly ?? [])]
    .map((k) => String((k?.pubkey ?? k)?.toString?.() ?? k));
  return { meta: { innerInstructions: (tx?.meta?.innerInstructions || []).map((g) => ({
    instructions: (g.instructions || []).map((ix) => ({ programId: ix.programId ?? keys[ix.programIdIndex], data: ix.data })),
  })) } };
}

/**
 * The deposit as it landed: tokens left in the wallet and the active bin the program reported. Falls
 * back to what was sent and the bin it was built for (`source: "sent"`). Never throws.
 */
export function runupLandedAmounts({ tx, wallet, baseMint, position, boughtRaw, sentRaw, decX, binStep, buildBin }) {
  const scale = 10 ** decX, bought = Number(boughtRaw) / scale;
  let leftover = (Number(boughtRaw) - Number(sentRaw)) / scale, source = "sent", bin = null;
  try {
    const d = tx ? tokenDeltaFromTx(tx, { owner: wallet, mint: baseMint }) : { ok: false };
    // 0 is an answer too: with the price above the whole range the pool takes only SOL (2027-01-01).
    if (d.ok && d.delta <= 0) { leftover = bought + d.delta / scale; source = "landed"; }
    bin = decodeDlmmActiveBins(withProgramIds(tx)).filter((e) => e.position === position).at(-1)?.active_bin ?? null;
  } catch { /* the sent figures stand */ }
  leftover = Math.min(bought, Math.max(0, leftover));
  return { deposited: bought - leftover, leftover, source, sol_per_base: binPriceSolPerToken(bin ?? buildBin, binStep, decX, 9) };
}

/**
 * The capital that is IN the position. Normally the whole deploy amount (the headroom left out is
 * dust). When the pool did not take a real part of the bought tokens, what those cost is taken off:
 * they lie in the wallet, and the first readings are measured on this figure until Meteora has the
 * deposit ($LEANBOY-SOL 2027-01-01: -8 % for five minutes with nothing lost).
 */
export function runupCapitalSol(totalSol, fields) {
  const { bought_tokens: bought, leftover_tokens: left, buy_sol: paid } = fields?.runup_entry ?? {};
  if (!(bought > 0 && paid > 0 && left > bought * 0.1)) return totalSol;
  return r6(totalSol - paid * Math.min(1, left / bought));
}

/** The fields of the new position row (state.js trackPosition `runup_fields`). */
export function runupTrackedFields({ runup, landed, amountYSol, at = new Date().toISOString() }) {
  const { plan, buy } = runup;
  const p = landed.sol_per_base;
  const cost = straddleEntryCost({ swapSol: buy.sol, boughtTokens: buy.tokens, solPerBase: p });
  return {
    entry_shape: RUNUP_ENTRY_SHAPE,
    runup_entry: runupEntryStamp(plan, buy, { depositedTokens: landed.deposited, leftoverTokens: landed.leftover, entryCostSol: cost, solPerBase: p, source: landed.source }),
    // Meteora's net deposit as we expect it, so only an operator top-up reads as outside capital.
    ...(p > 0 ? { expected_net_deposit_sol: amountYSol + landed.deposited * p } : {}),
    ...(cost != null ? mergeEntryCost(null, { kind: "runup_entry", cost_sol: cost, events: 1, at }) : {}),
    ...(landed.leftover > 0 && p > 0 ? { straddle_leftover: {
      tokens: r6(landed.leftover), sol_at_b_price: r6(landed.leftover * p), straddles: 0, first_at: at, last_at: at, source: landed.source, runup_entry: true,
    } } : {}),
  };
}
