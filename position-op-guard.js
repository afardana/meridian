/**
 * Wallet operations on one position: who waits, who is refused (2026-12-28, plan 20 phase 0). Leaf module.
 *
 * tools/dlmm.js used to refuse only a second CLOSE of a position; a claim, a rebalance or a straddle could
 * overlap anything (docs/research/2026-12-01-wallet-operation-lock-design.md, W1 / W2). Now they share one
 * slot per position:
 *
 *   arriving           a close runs or waits   a claim runs            a straddle / rebalance runs
 *   close              refused (as before)     waits ≤ 20 s, then RUNS  waits ≤ 20 s, then RUNS
 *   claim              refused                 refused                  refused
 *   straddle/rebalance refused                 waits ≤ 10 s, refused    refused
 *
 * A close is therefore never refused or lost because of another kind of operation: at the bound it runs
 * beside it, as it always did. Nobody waits without a bound and the holder never waits for a waiter, so
 * there is no deadlock. Different positions are never serialised against each other.
 */
const NAMES = { close: "close", claim: "fee claim", rebalance: "rebalance", straddle: "straddle" };
export const OP_WAIT_MS = Object.freeze({ close: 20_000, afterClaim: 10_000 });
/** A holder this old is reported once. */
export const OP_LONG_MS = 120_000;
/** How long the end of a rebalance or straddle is remembered (the position agent's silence clock starts there). */
const RERANGE_KEPT_MS = 10 * 60_000;

export function createPositionOpGuard({ onStart = null, log = () => {}, now = Date.now } = {}) {
  const others = new Map();  // position → { kind, since, done } : its claim, rebalance or straddle
  const closing = new Map(); // position → since : a close that waits or runs
  const reRanged = new Map(); // position → { kind, since, endedAt } : its last rebalance or straddle
  const short = (addr) => `${String(addr).slice(0, 8)}…`;
  const say = (text) => { try { log(text); } catch { /* log only */ } };
  const kindFor = (addr) => (closing.has(addr) ? "close" : others.get(addr)?.kind ?? null);

  /** Until the holder is done, at most `ms`. */
  function settled(holder, ms) {
    let timer;
    const late = new Promise((resolve) => { timer = setTimeout(resolve, ms); });
    return Promise.race([holder.done, late]).finally(() => clearTimeout(timer));
  }

  /** The work itself, with the one report of a holder that takes very long. */
  async function perform(addr, kind, work) {
    const since = now();
    const long = setTimeout(() => say(`[POSITION_OP] the ${NAMES[kind] ?? kind} of ${short(addr)} has been running for ${Math.round((now() - since) / 1000)} s`), OP_LONG_MS);
    long.unref?.();
    try {
      try { onStart?.(addr, kind); } catch { /* bookkeeping only */ }
      return await work();
    } finally { clearTimeout(long); }
  }

  return {
    /** Kind of the operation in flight on this position (a waiting close counts), or null. */
    kindFor,
    /** The rebalance or straddle of this position: { kind, since, endedAt } (endedAt null while it runs, also beside a close), or null. */
    reRange: (addr) => reRanged.get(addr) ?? null,
    /** Run `work` as the position's operation of `kind`, or resolve to `refuse(message, otherKind)`. */
    async run(addr, kind, work, refuse) {
      if (closing.has(addr)) {
        return refuse(kind === "close"
          ? `A close for ${short(addr)} is already in progress`
          : `A close of ${short(addr)} is in progress; ${NAMES[kind] ?? kind} refused, nothing was sent`, "close");
      }
      if (kind === "close") {
        closing.set(addr, now()); // from here on no other operation starts on this position
        try {
          const holder = others.get(addr);
          if (holder) {
            say(`[POSITION_OP] close of ${short(addr)} waits for the ${NAMES[holder.kind]} in flight (≤ ${OP_WAIT_MS.close / 1000} s)`);
            await settled(holder, OP_WAIT_MS.close);
            if (others.get(addr) === holder) say(`[POSITION_OP] close proceeds beside a ${NAMES[holder.kind]} running for ${Math.round((now() - holder.since) / 1000)} s (${short(addr)})`);
          }
          return await perform(addr, kind, work);
        } finally { closing.delete(addr); }
      }
      const holder = others.get(addr);
      if (holder?.kind === "claim" && kind !== "claim") await settled(holder, OP_WAIT_MS.afterClaim);
      const other = kindFor(addr);
      if (other) return refuse(`A ${NAMES[other] ?? other} of ${short(addr)} is in progress; ${NAMES[kind] ?? kind} refused, nothing was sent`, other);
      let release;
      others.set(addr, { kind, since: now(), done: new Promise((resolve) => { release = resolve; }) });
      const own = kind === "claim" ? null : { kind, since: now(), endedAt: null };
      if (own) {
        for (const [a, r] of reRanged) if (r.endedAt != null && now() - r.endedAt > RERANGE_KEPT_MS) reRanged.delete(a);
        reRanged.set(addr, own);
      }
      try { return await perform(addr, kind, work); } finally { others.delete(addr); if (own) own.endedAt = now(); release(); }
    },
  };
}
