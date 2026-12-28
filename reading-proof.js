/**
 * Is a position's PnL proven enough for a decision nobody's rule made (position agent, 2026-12-28)?
 *
 * A top-up or withdrawal Meteora has not indexed, a re-range or a wrong price can show any PnL for minutes,
 * twice in a row and on a fresh read too. So a close or claim the agent wants for itself needs, at both of
 * its looks and on the last read before the close:
 *   1. a chain of readings, each step of which the move of the active bin explains (within 5 pp, the
 *      held-reading guard's check), at least 15 min old; and from the reading 15 min ago to now a move the
 *      bins explain within 2 pp, so small unexplained steps do not add up (hold-take-profit.js's anchor);
 *   2. Meteora's own figure on our basis, within 5 pp;
 *   3. no pending flow or capital re-base, and a computable cost basis after a partial withdrawal.
 * The chain is in memory. It starts again with the process, a HOLD, capital, range or percent-basis change,
 * a gap of 10 min, an unexplained step, and any transaction the tx-unindexed guard sees on the position.
 */
import { advanceHeldReadingRef, HELD_REF_STALE_MS } from "./hold-observer.js";
import { explainedRisePp, HOLD_TP_ANCHOR_SLACK_PP, HOLD_TP_REPORTED_SLACK_PP, HOLD_TP_SETTLE_MS } from "./hold-take-profit.js";
import { maxExplainedDropPp } from "./hold-thin-limit.js";
import { avgCostBasisPnlPct, effectiveAvgCostBasis } from "./capital-rebase.js";

export const PROOF_SETTLE_MS = HOLD_TP_SETTLE_MS;
const POINT_EVERY_MS = 30_000;
const KEEP_MS = PROOF_SETTLE_MS * 2;
const num = (v) => (v == null || v === "" || typeof v === "boolean" || !Number.isFinite(Number(v)) ? null : Number(v));
/** Not-ready readings that mean "the account changed and the figures do not show it yet". */
const CHANGED = new Set(["extreme_divergence", "tx_unindexed"]);

const basisOf = (row) => JSON.stringify([
  row?.hold_mode === true, row?.hold_set_at ?? null, num(row?.amount_sol), row?.bin_range?.min ?? null, row?.bin_range?.max ?? null,
  row?.straddle_count ?? 0, row?.rebalance_count ?? 0, row?.in_place_rerange_count ?? 0, row?.redeposit_count ?? 0, row?.pct_basis_switch?.at ?? null,
]);

/** Move from `a` to `b` beyond what the bins explain, in pp (≤ 0 = explained), or null when unknown. */
export function unexplainedPp(a, b, binStep) {
  const [pa, pb, ba, bb, step] = [num(a?.pnl), num(b?.pnl), num(a?.bin), num(b?.bin), num(binStep)];
  if (pa == null || pb == null || ba == null || bb == null || !(step > 0)) return null;
  const move = pb - pa;
  return move >= 0 ? move - explainedRisePp(pa, ba, bb, step) : -move - maxExplainedDropPp(pa, ba - bb, step);
}

/**
 * The figure a decision may use: the plain percent, or after a partial withdrawal (which concentrates the
 * whole SOL result on what is left) the better of it and the cost-basis percent for a loss, the worse for a
 * gain. → { ok, pnl, plain, cost_basis } .
 */
export function judgedPnl(p, row) {
  const plain = num(p?.pnl_pct);
  if (plain == null) return { ok: false, pnl: null, plain: null, cost_basis: null };
  let cb;
  try { cb = effectiveAvgCostBasis(row, p.pnl_sol_rule); } catch { cb = { applies: true, ok: false }; }
  if (!cb?.applies) return { ok: true, pnl: plain, plain, cost_basis: null };
  const [sol, capital] = [num(p.pnl_sol_rule), num(row?.amount_sol)];
  const adj = cb.ok && sol != null && capital != null ? num(avgCostBasisPnlPct(cb.basis_sol, capital, sol)) : null;
  if (adj == null) return { ok: false, pnl: plain, plain, cost_basis: null };
  const cost = Math.round(adj * 100) / 100;
  return { ok: true, pnl: plain < 0 ? Math.max(plain, cost) : Math.min(plain, cost), plain, cost_basis: cost };
}

/** `txActivityAt(address)`: when the tx-unindexed guard last saw a transaction on the position (ms), or null. */
export function createReadingProof({ now = Date.now, txActivityAt = () => null } = {}) {
  const chains = new Map(); // position → { basis, start, at, ref, step, points: [{ at, pnl, bin }], jumped }

  /** Take one reading of the poller, the management cycle or a runner's own read. Never throws. */
  function note(p, row) {
    try {
      const addr = p?.position;
      if (!addr || !row) return;
      const t = now();
      if (p.pnl_management_ready === false) { if (CHANGED.has(p.pnl_quality)) chains.delete(addr); return; }
      if (p.flow_pending === true || row.pending_flow || row.capital_rebase_pending) { chains.delete(addr); return; }
      const [pnl, bin, step] = [num(p.pnl_pct), num(p.active_bin), num(p.bin_step) ?? num(row.bin_step)];
      if (pnl == null || bin == null || !(step > 0)) return;
      const basis = basisOf(row);
      const point = { at: t, pnl, bin };
      const begin = (jumped) => chains.set(addr, { basis, start: t, at: t, step, ref: { pnl_pct: pnl, bin, at: t, seen_at: t, unexplained_since: null }, points: [point], jumped });
      const c = chains.get(addr);
      if (!c || c.basis !== basis || t < c.at || t - c.at > HELD_REF_STALE_MS || (num(txActivityAt(addr)) ?? -Infinity) >= c.start) return begin(false);
      const r = advanceHeldReadingRef(c.ref, { pnl_pct: pnl, bin }, step, t);
      if (!r.plausible || r.accepted_by_persistence) return begin(true);
      c.ref = r.ref; c.at = t; c.step = step;
      if (t - c.points[c.points.length - 1].at >= POINT_EVERY_MS) {
        c.points.push(point);
        while (c.points.length > 2 && t - c.points[1].at >= KEEP_MS) c.points.shift();
      }
    } catch { chains.delete(p?.position); }
  }

  /**
   * May the agent act on this reading by itself? → { ok, why, pnl (the figure to judge by), plain, explained }.
   * `why`: not_ready | flow_pending | no_bin_step | settling | unexplained_move | meteora_unavailable |
   * meteora_disagrees | cost_basis_unknown. `explained`: true | false | null (not known yet).
   */
  function check(p, row) {
    const j = p ? judgedPnl(p, row) : { ok: false, pnl: null, plain: null };
    const t = now();
    const c = p ? chains.get(p.position) : null;
    const out = (why, explained = null) => ({ ok: why == null, why: why ?? null, pnl: j.pnl, plain: j.plain, explained });
    if (!p || !row || p.pnl_management_ready === false || p.pnl_pct_suspicious === true || j.plain == null || (p.pnl_basis != null && p.pnl_basis !== "sol")) return out("not_ready");
    if (p.flow_pending === true || row.pending_flow || row.capital_rebase_pending) return out("flow_pending");
    const step = num(p.bin_step) ?? num(row.bin_step);
    if (!(step > 0) || num(p.active_bin) == null) return out("no_bin_step");
    if (!c || c.basis !== basisOf(row) || (num(txActivityAt(p.position)) ?? -Infinity) >= c.start || t - c.at > HELD_REF_STALE_MS) return out("settling");
    const here = { pnl: j.plain, bin: num(p.active_bin) };
    const recent = unexplainedPp({ pnl: c.ref.pnl_pct, bin: c.ref.bin }, here, step);
    if (recent == null || recent > 5) return out("unexplained_move", false);
    if (t - c.start < PROOF_SETTLE_MS) return out("settling", c.jumped ? false : null);
    const anchor = c.points.findLast((x) => t - x.at >= PROOF_SETTLE_MS) ?? c.points[0];
    const total = unexplainedPp(anchor, here, step);
    if (total == null || total > HOLD_TP_ANCHOR_SLACK_PP) return out("unexplained_move", false);
    const reported = num(p.pnl_pct_reported);
    if (reported == null) return out("meteora_unavailable", true);
    if (Math.abs(reported - j.plain) > HOLD_TP_REPORTED_SLACK_PP) return out("meteora_disagrees", true);
    if (!j.ok) return out("cost_basis_unknown", true);
    return out(null, true);
  }
  return { note, check, forget: (addr) => { chains.delete(addr); } };
}
