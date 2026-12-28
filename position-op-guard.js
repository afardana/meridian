/**
 * One wallet operation per position at a time (2026-12-28, plan 20 phase 0). Leaf module.
 *
 * tools/dlmm.js refused only a second CLOSE of a position; a close could overlap a straddle, a
 * rebalance or a claim of the same account (docs/research/2026-12-01-wallet-operation-lock-design.md,
 * W1 / W2). Now close, claim, rebalance and the in-place straddle share this per-position slot: a
 * second operation is refused at once with a clear result and nothing is sent. It never waits, so it
 * cannot deadlock. Different positions are never serialised against each other.
 */
const NAMES = { close: "close", claim: "fee claim", rebalance: "rebalance", straddle: "straddle" };

export function createPositionOpGuard({ onStart = null } = {}) {
  const inFlight = new Map(); // position address → kind
  const short = (addr) => `${String(addr).slice(0, 8)}…`;
  return {
    /** Kind of the operation in flight on this position, or null. */
    kindFor: (addr) => inFlight.get(addr) ?? null,
    /**
     * Run `work` as the position's operation of `kind`; while another is in flight resolve to
     * `refuse(message, otherKind)` instead. Check and take are one synchronous step.
     */
    async run(addr, kind, work, refuse) {
      const other = inFlight.get(addr);
      if (other) {
        return refuse(other === "close" && kind === "close"
          ? `A close for ${short(addr)} is already in progress`
          : `A ${NAMES[other] ?? other} of ${short(addr)} is in progress; ${NAMES[kind] ?? kind} refused, nothing was sent`, other);
      }
      inFlight.set(addr, kind);
      try {
        try { onStart?.(addr, kind); } catch { /* bookkeeping only */ }
        return await work();
      } finally {
        inFlight.delete(addr);
      }
    },
  };
}
