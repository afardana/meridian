// straddle-flow.js — what an in-place straddle's RebalanceLiquidity really moved (2026-12-18).
// Leaf module (no imports).
//
// The in-place straddle (tools/dlmm.js straddlePositionInPlace) books each stage's capital flow
// (`noteFlow` → state.recordPendingFlow, the net deposit the live PnL is measured against until
// the position closes) from the SDK SIMULATION of the RebalanceLiquidity. The landed transaction
// can move different amounts: the price moves between the simulation and the send (BROK-SOL
// 63RxugjK 2026-12-15: stage C simulated a top-up of 65,629.52 BROK, the program took 63,797.90
// — ◎0.030 less at the stage-B price, so the net deposit was booked ◎0.030 too high and every
// PnL reading on that position read 1.5 pp low until the close).
//
// The landed amounts are read from the confirmed transaction's token balances: the two RESERVE
// accounts of the pool (token accounts owned by the lb_pair, one per mint). A reserve's change
// is exactly what the instruction deposited minus what it withdrew (liquidity AND claimed fees —
// the SDK's actualLiquidityAndFee*Withdrawn), independent of the transaction fee, bin-array or
// position rent, and the wSOL wrap/unwrap on the wallet side. A Token-2022 transfer fee lands on
// the right side too: the reserve holds what the position was credited.
//
// The stage-C LEFTOVER: stage C tops up the bought base minus `harvestStraddleHeadroomBps`
// (+ the transfer fee) and passes the same bps as withdraw bps, and whatever the program did not
// take stays in the wallet. Those tokens were paid for with SOL the position had just withdrawn
// (booked as a withdrawal) and are never deposited, so they are outside the position's books;
// they are sold later by the next after-claim auto-swap or the after-close exit swap (both sell
// the wallet's whole balance of the mint). `straddle_leftover` records them per position:
// { tokens, sol_at_b_price, straddles, first_at, last_at, source } (summed over straddles).

const num = (v) => (v == null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));
const r6 = (v) => Math.round(v * 1e6) / 1e6;
const keyStr = (k) => (k == null ? null : String(k?.toString?.() ?? k));

function rawAmount(b) {
  const a = b?.uiTokenAmount?.amount;
  if (typeof a !== "string" || !/^\d+$/.test(a)) return null;
  try { return BigInt(a); } catch { return null; }
}

function entriesFor(list, owner, mint) {
  if (!Array.isArray(list)) return null;
  return list.filter((b) => keyStr(b?.owner) === owner && keyStr(b?.mint) === mint);
}

/**
 * Raw change (post − pre) of the token accounts `owner` holds of `mint` in a confirmed
 * transaction, from its meta token balances. Pure.
 * `requireBoth`: exactly one account, present in pre and post with the same index (reserves).
 * Otherwise accounts are summed and a missing pre counts as 0 (an account created in the tx).
 * @returns {{ ok:true, delta:number }|{ ok:false, reason:string }}
 */
export function tokenDeltaFromTx(tx, { owner, mint, requireBoth = false } = {}) {
  const meta = tx?.meta;
  if (!meta) return { ok: false, reason: "transaction not read" };
  if (meta.err) return { ok: false, reason: "transaction failed on chain" };
  const pre = entriesFor(meta.preTokenBalances, owner, mint);
  const post = entriesFor(meta.postTokenBalances, owner, mint);
  if (!pre || !post) return { ok: false, reason: "no token balances in the transaction" };
  if (requireBoth) {
    if (pre.length !== 1 || post.length !== 1) return { ok: false, reason: `reserve of ${String(mint).slice(0, 4)}… not found exactly once (${pre.length}/${post.length})` };
    if (pre[0].accountIndex !== post[0].accountIndex) return { ok: false, reason: "reserve account index differs between pre and post" };
  }
  if (!post.length && !pre.length) return { ok: false, reason: `no account of ${String(mint).slice(0, 4)}…` };
  let sum = 0n;
  for (const b of post) { const a = rawAmount(b); if (a == null) return { ok: false, reason: "unreadable token amount" }; sum += a; }
  for (const b of pre) { const a = rawAmount(b); if (a == null) return { ok: false, reason: "unreadable token amount" }; sum -= a; }
  const delta = Number(sum);
  if (!Number.isFinite(delta)) return { ok: false, reason: "token amount out of range" };
  return { ok: true, delta };
}

/**
 * What a confirmed RebalanceLiquidity moved OUT of the position, in raw units, from the pool's
 * reserve accounts (out = −Δreserve; negative = into the position). Pure.
 * @returns {{ ok:true, outXRaw:number, outYRaw:number }|{ ok:false, reason:string }}
 */
export function reserveFlowFromTx(tx, { lbPair, mintX, mintY } = {}) {
  if (!lbPair || !mintX || !mintY) return { ok: false, reason: "pool or mints unknown" };
  const x = tokenDeltaFromTx(tx, { owner: String(lbPair), mint: String(mintX), requireBoth: true });
  if (!x.ok) return x;
  const y = tokenDeltaFromTx(tx, { owner: String(lbPair), mint: String(mintY), requireBoth: true });
  if (!y.ok) return y;
  return { ok: true, outXRaw: -x.delta, outYRaw: -y.delta };
}

/** Net SOL moved out of the position (negative = in), base valued at `solPerBase`. Pure. */
export function flowOutSol({ outXRaw, outYRaw, decX, decY = 9, solPerBase }) {
  const p = num(solPerBase);
  const x = Number(outXRaw) / Math.pow(10, Number(decX) || 0);
  const y = Number(outYRaw) / Math.pow(10, Number(decY) || 0);
  return y + (p != null && p > 0 ? x * p : 0);
}

/** The same figure from an SDK simulation (simulateRebalancePositionWithBalancedStrategy). Pure. */
export function simulatedFlowRaw(resp) {
  const s = resp?.simulationResult || {};
  const n = (v) => Number(v?.toString?.() ?? 0) || 0;
  return {
    outXRaw: n(s.actualAmountXWithdrawn) - n(s.actualAmountXDeposited),
    outYRaw: n(s.actualAmountYWithdrawn) - n(s.actualAmountYDeposited),
  };
}

/**
 * The flow a straddle stage books: landed when its confirmed transaction can be read, else the
 * simulation (the behaviour before 2026-12-18). Pure; never throws.
 * @returns {{ out:number, source:"landed"|"simulation", reason:string|null, landed_out:number|null, simulated_out:number }}
 */
export function straddleStageFlow({ tx, resp, lbPair, mintX, mintY, decX, solPerBase }) {
  const simRaw = simulatedFlowRaw(resp);
  const simulated_out = flowOutSol({ ...simRaw, decX, solPerBase });
  let landed = null;
  try { landed = tx ? reserveFlowFromTx(tx, { lbPair, mintX, mintY }) : { ok: false, reason: "transaction not read after the send" }; }
  catch (e) { landed = { ok: false, reason: `read error: ${e?.message || e}` }; }
  if (landed?.ok) {
    const out = flowOutSol({ outXRaw: landed.outXRaw, outYRaw: landed.outYRaw, decX, solPerBase });
    if (Number.isFinite(out)) return { out, source: "landed", reason: null, landed_out: out, simulated_out, landed_raw: { x: landed.outXRaw, y: landed.outYRaw } };
    landed = { ok: false, reason: "landed amounts not finite" };
  }
  return { out: simulated_out, source: "simulation", reason: landed?.reason || "unknown", landed_out: null, simulated_out };
}

/**
 * Base tokens stage C left in the wallet: bought in stage B, not taken by the deposit
 * (headroom, transfer fee, a price move), plus whatever the rebalance handed back to the wallet
 * (its X withdraw bps, X fees it claimed). Landed: `boughtX` + the wallet's own change of the
 * mint in the confirmed stage-C transaction; fallback: `boughtX` + the simulation's X withdrawn −
 * X deposited. Whole tokens, never below 0. Pure.
 * @returns {{ tokens:number, source:"landed"|"simulation", reason:string|null }}
 */
export function stageCLeftover({ tx, resp, wallet, mintX, decX, boughtX }) {
  const b = num(boughtX);
  if (b == null || !(b > 0)) return { tokens: 0, source: "simulation", reason: "nothing bought" };
  const scale = Math.pow(10, Number(decX) || 0);
  let d = null;
  try { d = tx && wallet ? tokenDeltaFromTx(tx, { owner: String(wallet), mint: String(mintX) }) : { ok: false, reason: "transaction not read after the send" }; }
  catch (e) { d = { ok: false, reason: `read error: ${e?.message || e}` }; }
  if (d?.ok) return { tokens: Math.max(0, b + d.delta / scale), source: "landed", reason: null };
  const sim = simulatedFlowRaw(resp);
  return { tokens: Math.max(0, b + sim.outXRaw / scale), source: "simulation", reason: d?.reason || "unknown" };
}

/**
 * Fold one straddle's leftover into the position's record. Pure: returns the new object, or the
 * previous one when nothing was left.
 */
export function mergeStraddleLeftover(prev, { tokens, solPerBase, source, at = new Date().toISOString() } = {}) {
  const t = num(tokens), p = num(solPerBase);
  if (t == null || !(t > 0) || p == null || !(p > 0)) return prev ?? null;
  const base = prev && typeof prev === "object" ? prev : null;
  const prevSources = base?.source;
  return {
    tokens: r6((num(base?.tokens) ?? 0) + t),
    sol_at_b_price: r6((num(base?.sol_at_b_price) ?? 0) + t * p),
    straddles: (num(base?.straddles) ?? 0) + 1,
    first_at: base?.first_at ?? at,
    last_at: at,
    source: prevSources && prevSources !== source ? "mixed" : source,
    ...(base?.runup_entry ? { runup_entry: true } : {}), // part of it is a run-up entry's (runup-entry-books.js)
  };
}

/** Record field (perf-record.js): the stored object, or undefined when the position has none. */
export function straddleLeftoverRecordField(tracked) {
  const l = tracked?.straddle_leftover;
  if (!l || typeof l !== "object" || !(num(l.tokens) > 0)) return undefined;
  return { ...l };
}

/**
 * The leftover's result for the modelled net (modelled-net.js): its tokens valued at the close's
 * pool reference price (`exit_swap.ref_price_sol`) minus what they were worth at the stage-B
 * price. The cost above that price is already in `entry_cost_sol` (the premium is taken on every
 * bought token), so this is only the price change. An ESTIMATE: the leftover is sold by the next
 * after-claim swap or the after-close swap, whichever comes first, at that moment's price. null
 * when the record has no leftover or no reference price (then nothing is added). Pure.
 */
export function straddleLeftoverNetSol(rec) {
  const l = rec?.straddle_leftover;
  const t = num(l?.tokens), cost = num(l?.sol_at_b_price), p = num(rec?.exit_swap?.ref_price_sol);
  if (t == null || !(t > 0) || cost == null || p == null || !(p > 0)) return null;
  return t * p - cost;
}
