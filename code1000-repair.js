// Rate bound for the code-1000 resubscribe (tools/socket-monitor.js). Pure policy, no I/O, no
// timers. Leaf module.
//
// Why a bound: after a SERVER close with code 1000 web3.js reconnects at once (rpc-websockets
// schedules nothing for 1000, so the reconnect back-off never applies) and re-sends nothing. The
// monitor repairs that by putting the entries back to pending before the reopen. If the server
// closes with 1000 BECAUSE of the subscribes (a subscription cap, a credit limit), an unbounded
// repair is a reconnect + resubscribe loop at round-trip speed. The parent (no repair) reconnects
// once and stays quiet with nothing subscribed; this policy keeps that behaviour as the fallback
// and only adds a bounded, escalating repair.
//
// Rule, per Connection:
//   IMMEDIATE repair (reset in the close handler; the reopen re-sends everything) only when BOTH
//     - the subscriptions on the socket that just closed had been held ≥ minHeldMs (the time since
//       they were last sent: the open that sent them, or the last deferred / detector repair), and
//     - fewer than `budget` immediate repairs happened in the last budgetWindowMs.
//   Otherwise nothing is reset (the reopen sends nothing — the parent's quiet socket) and ONE
//   deferred repair is scheduled at delaysMs[level] (then level + 1, capped at the last delay).
//   The level returns to 0 only after subscriptions were held ≥ healthyMs on one socket.

export const CODE1000_REPAIR = Object.freeze({
  minHeldMs: 30_000,
  budget: 3,
  budgetWindowMs: 10 * 60_000,
  delaysMs: Object.freeze([15_000, 60_000, 5 * 60_000, 15 * 60_000, 30 * 60_000]),
  healthyMs: 10 * 60_000,
});

/** Fresh per-Connection state. */
export function newRepairState() {
  return {
    loadedAt: null,      // when subscriptions were last sent on the current socket (null: nothing sent)
    immediate: [],       // times of immediate repairs (pruned to budgetWindowMs)
    level: 0,            // next deferred delay index
    stale: false,        // entries web3.js calls `subscribed` are dead (a 1000 close was not repaired)
    pendingDelayMs: null,
  };
}

/** The escalation level as it stands now (a healthy socket resets it lazily). */
export function effectiveLevel(st, nowMs, socketIsOpen, cfg = CODE1000_REPAIR) {
  if (socketIsOpen && !st.stale && st.loadedAt != null && nowMs - st.loadedAt >= cfg.healthyMs) return 0;
  return st.level;
}

/**
 * Decide what to do at a code-1000 close that left stale entries. Mutates `st` (budget, level
 * reset, stale) and returns { action: "immediate", heldMs, recent } or { action: "defer", heldMs,
 * recent } — the caller arms ONE deferred timer with armDelay() unless one is already pending.
 */
export function decideCode1000(st, nowMs, cfg = CODE1000_REPAIR) {
  const heldMs = st.loadedAt == null ? 0 : nowMs - st.loadedAt;
  if (st.loadedAt != null && !st.stale && heldMs >= cfg.healthyMs) st.level = 0; // held long enough: a healthy socket
  st.immediate = st.immediate.filter((t) => nowMs - t < cfg.budgetWindowMs);
  const recent = st.immediate.length;
  if (st.loadedAt != null && !st.stale && heldMs >= cfg.minHeldMs && recent < cfg.budget) {
    st.immediate.push(nowMs);
    st.stale = false;
    return { action: "immediate", heldMs, recent: recent + 1 };
  }
  st.stale = true;
  return { action: "defer", heldMs, recent };
}

/** The delay to use when a deferred repair is (re)armed now; advances the level once per new arm. */
export function armDelay(st, { advance = true } = {}, cfg = CODE1000_REPAIR) {
  const idx = Math.min(st.level, cfg.delaysMs.length - 1);
  const delayMs = cfg.delaysMs[idx];
  if (advance) st.level = Math.min(st.level + 1, cfg.delaysMs.length);
  st.pendingDelayMs = delayMs;
  return delayMs;
}

/**
 * Worst case for a server that closes with 1000 on EVERY subscribe, nothing else happening: the
 * start's load plus one deferred repair per delay; every load is closed by the server and followed
 * by web3.js's one immediate reconnect (which sends nothing). Over `horizonMs`:
 * { loads, connections: loads + 1, subscribes: loads × nSubs }.
 */
export function worstCase(horizonMs, nSubs, cfg = CODE1000_REPAIR) {
  let t = 0;
  let level = 0;
  let loads = 1;
  for (;;) {
    t += cfg.delaysMs[Math.min(level, cfg.delaysMs.length - 1)];
    level++;
    if (t > horizonMs) break;
    loads++;
  }
  return { loads, connections: loads + 1, subscribes: loads * nSubs };
}
