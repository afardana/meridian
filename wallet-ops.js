/**
 * Wallet operations that would conflict never overlap (2026-12-29, exitRulesAlwaysOn). Leaf module.
 *
 * With the exit rules always on, an exit no longer excludes every other activity by pausing the poller, so what
 * really conflicts is named here and serialised, and nothing else is. Every transaction tool passes `run()`
 * (tools/executor.js executeTool), whoever called it: a rule, a model, the operator. Keys:
 *
 *   pos:<address>  the position itself
 *   mint:<mint>    the wallet's balance of a token: an exit swap sells the whole balance, a straddle and a claim
 *                  measure or sell it, the reclaim closes its account
 *   capital        the wallet's free SOL and the position slots: deploy, straddle, rebalance, swap_token, limit-order
 *                  close, skim. NOT a close: it only adds SOL, and a straddle reads what it withdrew from its own
 *                  transaction (feePayerSolDelta), so a stop never waits for another token's straddle or for a deploy.
 *
 * Two operations with a common key run one after the other: closes first, then in order of arrival. Every wait is
 * bounded. A close is never refused at its bound: it goes past an operation that has run for STALE_MS (which counts
 * as hung; position-op-guard.js still allows one close per position). Everything else is refused and sends nothing.
 *
 * Modes: off = run() is the bare call; shadow = never waits, logs what would have waited; enforce.
 */
const S = 1000;
/** From this age on an operation counts as hung and a close goes past it. */
export const STALE_MS = Object.freeze({ claim: 20 * S, swap: 45 * S, close: 90 * S, deploy: 90 * S, straddle: 180 * S, rebalance: 180 * S, limit_order: 60 * S });
const STALE_DEFAULT_MS = 90 * S;
/** The same for a hold outside run() (a run-up entry's reservation, a dust sale, a skim). */
export const EXTERNAL_STALE_MS = 60 * S;
export const STEP_MS = 100;
/** A soft exit (profit, range, yield …) that waited longer than this is given back: the rules judge a new reading. */
export const SOFT_EXIT_WAIT_MS = 12 * S;
/** The operator hears of an operation other than a close that hangs, not before this. */
export const HUNG_TELL_MS = 60 * S;
export const CAPITAL = "capital";
export const posKey = (addr) => `pos:${addr}`;
export const mintKey = (mint) => `mint:${mint}`;

export function createWalletOps({ now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), setTimer = setTimeout, clearTimer = clearTimeout, log = () => {} } = {}) {
  let onHung = () => {};
  let mode = "off";
  const externals = []; // key → who holds it outside run(), or null
  let say = log;
  let nextId = 0;
  const holders = new Map(); // id → op
  const waiters = new Map();
  const stats = { runs: 0, waited: 0, refused: 0, overtakes: 0, max_exit_wait_ms: 0 };
  const line = (text) => { try { say(text); } catch { /* log only */ } };
  const share = (a, b) => a.keys.find((k) => b.keys.includes(k)) ?? null;
  const staleAt = (h) => h.since + (STALE_MS[h.kind] ?? STALE_DEFAULT_MS);

  /** What `op` must wait for now: { by, key } or null. */
  function blocker(op, t) {
    for (const h of holders.values()) {
      const key = share(op, h);
      if (key && !(op.exit && t >= staleAt(h))) return { by: h.label, key };
    }
    for (const w of waiters.values()) {
      if (w === op || !(w.exit === op.exit ? w.id < op.id : w.exit)) continue;
      const key = share(op, w);
      if (key) return { by: `${w.label} (waiting)`, key };
    }
    if (op.exit && t - op.arrived >= EXTERNAL_STALE_MS) return null;
    for (const key of op.keys) for (const ask of externals) {
      let by = null;
      try { by = ask(key); } catch { /* unreadable = not held */ }
      if (by) return { by, key };
    }
    return null;
  }

  /**
   * spec: { kind, label, keys, exit (a close), maxWaitMs (not for an exit), refuse(text) → the caller's own refusal,
   * gone() → a result that ends the wait (shutdown, position closed meanwhile) or null }.
   */
  async function run(spec, work) {
    if (mode === "off") return work();
    const op = { id: ++nextId, kind: spec.kind, label: spec.label || spec.kind, keys: [...new Set(spec.keys || [])], exit: spec.exit === true, arrived: now(), since: 0 };
    stats.runs++;
    if (mode === "shadow") {
      const b = blocker(op, now());
      if (b) line(`[WALLET_OPS_SHADOW] ${op.label} would wait for ${b.by} (${b.key.split(":")[0]}) (exitRulesAlwaysOn=shadow)`);
      return hold(op, work);
    }
    waiters.set(op.id, op);
    try {
      for (let told = false; ;) {
        const t = now(), waited = t - op.arrived;
        const gone = spec.gone?.(waited);
        if (gone) return gone;
        const b = blocker(op, t);
        if (!b) {
          if (waited > 0) { stats.waited++; line(`[WALLET_OPS] ${op.label} starts after waiting ${(waited / S).toFixed(1)} s`); }
          if (op.exit) stats.max_exit_wait_ms = Math.max(stats.max_exit_wait_ms, waited);
          for (const h of holders.values()) if (share(op, h)) { stats.overtakes++; line(`[WALLET_OPS] ${op.label} goes past ${h.label}, running for ${Math.round((t - h.since) / S)} s`); }
          break;
        }
        if (!told) { told = true; line(`[WALLET_OPS] ${op.label} waits for ${b.by} (${b.key.split(":")[0]})`); }
        if (!op.exit && waited >= (spec.maxWaitMs ?? 0)) {
          stats.refused++;
          line(`[WALLET_OPS] ${op.label} not started: ${b.by} still running after ${Math.round(waited / S)} s`);
          return spec.refuse(`${b.by} is still running after ${Math.round(waited / S)} s`);
        }
        await sleep(STEP_MS);
      }
      // No await between the last check and here: nobody else can have taken a key meanwhile.
      waiters.delete(op.id);
      return await hold(op, work);
    } finally { waiters.delete(op.id); }
  }

  async function hold(op, work) {
    op.since = now();
    holders.set(op.id, op);
    let timer = null;
    if (mode === "enforce" && !op.exit) {
      const stale = STALE_MS[op.kind] ?? STALE_DEFAULT_MS;
      const arm = (fn, ms) => { timer = setTimer(fn, ms); timer?.unref?.(); };
      arm(() => {
        line(`[WALLET_OPS] ${op.label} has been running for ${Math.round((now() - op.since) / S)} s and counts as hung: a close no longer waits for it`);
        arm(() => { try { onHung({ kind: op.kind, label: op.label, ms: now() - op.since }); } catch { /* message only */ } }, Math.max(0, HUNG_TELL_MS - stale));
      }, stale);
    }
    try { return await work(); } finally { clearTimer(timer); holders.delete(op.id); }
  }

  return {
    run,
    setMode(m) { mode = m === "enforce" || m === "shadow" ? m : "off"; },
    logTo(fn) { say = fn; },
    addExternal(fn) { externals.push(fn); },
    /** fn({ kind, label, ms }): an operation other than a close hangs (once per operation). */
    onHung(fn) { onHung = fn; },
    mode: () => mode,
    enforced: () => mode === "enforce",
    /** Is an operation with this key running (waiting ones do not count)? */
    holds: (key) => [...holders.values()].some((h) => h.keys.includes(key)),
    /** A close of this position runs or waits. */
    closing: (addr) => [...holders.values(), ...waiters.values()].some((o) => o.kind === "close" && o.keys.includes(posKey(addr))),
    busy: () => holders.size + waiters.size > 0,
    running: () => [...holders.values()].map((h) => ({ kind: h.kind, label: h.label, since: h.since })),
    stats: () => ({ ...stats, running: holders.size, waiting: waiters.size }),
  };
}

/** The process's one coordinator. tools/executor.js sets its mode at import; off until then. */
export const walletOps = createWalletOps();

const SOL_MINTS = new Set(["SOL", "So11111111111111111111111111111111111111112"]);
/** Every token of the position whose wallet balance its close, claim or straddle touches (never SOL). */
export function mintsOfRow(row) {
  const a = row?.asset_profile || {};
  return [...new Set([row?.base_mint, a.token_x_mint, a.token_y_mint])].filter((m) => m && !SOL_MINTS.has(m));
}
/** The run() spec of one transaction tool. `row` = the tracked position (or null), `isDraining`, `rowNow` = read live. */
export function toolSpec(tool, args, { row = null, rowNow = () => row, isDraining = () => false, operator = false, soft = false } = {}) {
  const addr = args?.position_address;
  const pair = row?.pool_name || args?.pool_name || String(addr ?? args?.pool_address ?? args?.input_mint ?? "?").slice(0, 8);
  const draining = () => (isDraining() ? { error: "The bot is shutting down: no new transaction is started", tool } : null);
  const own = [posKey(addr), ...mintsOfRow(row).map(mintKey)];
  const failed = (error) => ({ success: false, error });
  const closedMeanwhile = (shape) => () => draining() ?? (rowNow()?.closed ? shape("Position was closed while this waited") : null);
  switch (tool) {
    case "close_position":
      return { kind: "close", label: `close of ${pair}`, keys: own, exit: true, refuse: failed,
        // A position closed meanwhile is tools/dlmm.js's business (it refuses, and a straddle's leftover is still sold).
        gone: (waited) => draining() ?? (soft && waited > SOFT_EXIT_WAIT_MS ? { success: false, deferred: true, error: `put off after waiting ${Math.round(waited / S)} s; the exit rules judge the position again` } : null) };
    case "claim_fees":
      return { kind: "claim", label: `fee claim of ${pair}`, keys: own, maxWaitMs: 20 * S, refuse: failed, gone: closedMeanwhile(failed) };
    case "rebalance_position": {
      // The shape of a straddle that sent nothing (tools/dlmm.js rebalanceRefused): the caller keeps the position
      // and the harvest fires again if it still holds. A rule's straddle waits only shortly: it was decided on a price.
      const kept = (error) => ({ success: false, rebalanced: false, deferred: true, error, position: addr, in_place: !!args.straddle, position_intact: true, closed_leg: false, changed: false, stage: "init" });
      return { kind: args.straddle ? "straddle" : "rebalance", label: `${args.straddle ? "straddle" : "rebalance"} of ${pair}`, keys: [...own, CAPITAL], maxWaitMs: (operator ? 60 : 10) * S, refuse: kept, gone: closedMeanwhile(kept) };
    }
    case "deploy_position":
      return {
        kind: "deploy", label: `deploy into ${pair}`, keys: [CAPITAL], maxWaitMs: 60 * S, gone: draining,
        refuse: (why) => ({ blocked: true, deferred: true, reason: `DEFERRED by the system: deploy_position was not started because ${why}. This is not a judgment on the pool — the next screening cycle will evaluate it again. The deploy attempt for this cycle is used; state in your report that the deploy was deferred by the system.` }),
      };
    default:
      return { kind: "swap", label: `swap ${pair}`, keys: [CAPITAL, ...[args?.input_mint, args?.output_mint].filter((m) => m && !SOL_MINTS.has(m)).map(mintKey)], maxWaitMs: 30 * S, refuse: failed, gone: draining };
  }
}

/** SOL the fee payer (the bot wallet) gained or lost in one confirmed transaction, fee and rent included; null = unreadable. */
export function feePayerSolDelta(tx) {
  const pre = Number(tx?.meta?.preBalances?.[0]), post = Number(tx?.meta?.postBalances?.[0]);
  return tx?.meta && !tx.meta.err && Number.isFinite(pre) && Number.isFinite(post) ? (post - pre) / 1e9 : null;
}
/**
 * What an operation's own transactions brought into the wallet, when another one (a close elsewhere) may have moved
 * SOL between its two balance reads. From the transactions when all could be read; else the measured change, capped
 * at what was expected, so somebody else's SOL is never spent as this position's.
 */
export function ownSolProceeds({ txs, measured, expected }) {
  const own = txs?.length ? txs.map(feePayerSolDelta) : [null];
  if (own.every((d) => d != null)) return Math.max(0, own.reduce((a, b) => a + b, 0));
  return Math.max(0, Number.isFinite(expected) ? Math.min(measured, expected) : measured);
}

// ── Send pacing: the RPC plan takes one sendTransaction per second and key, and closes can now run side by side. ──
export const SEND_GAP_MS = 1_100;
let _nextSendAt = 0;
/** Waits for this transaction's turn (first come, first served). Nothing unless enforced. */
export async function paceSend({ now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  if (!walletOps.enforced()) return 0;
  const t = now(), at = Math.max(t, _nextSendAt);
  _nextSendAt = at + SEND_GAP_MS;
  if (at > t) await sleep(at - t);
  return at - t;
}
