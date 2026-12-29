/**
 * Trailing re-read confirmation — ENFORCE (2026-12-17, operator approval after the shadow stage
 * met its pass rule: docs/experiments/trailing-reread-confirm.md, 37 usable episodes, 0
 * disagreements). Mode key `trailRereadShadowMode` = enforce.
 *
 * When the poller's FIRST trailing-TP registration opened an episode (trail-reread-shadow.js) and
 * the detached isolated re-read comes back usable and AGREEING (reread_status ok, pnl ≤ the
 * threshold in force at the breach, within 0.5 pp of the first reading, slot not behind), the
 * trailing exit is closed right then — as if the second distinct valuation had confirmed it —
 * through the poller's own close path: the breach tick's exit object (already through the single
 * evaluator and its TWAP guard), applyExitGates (close-efficiency gate) again on the re-read's
 * figure, buildExitAction, executeManagementActions under the management flag, clearPriceHistory.
 *
 * Never a second close and never a race with the poller or the management cycle:
 *  - a bounded wait (≤ TRAIL_REREAD_ENFORCE_WAIT_MS) only while a poller tick or an owner-discovery
 *    read is running (the re-read is started from inside a poller tick);
 *  - then index.js `runExclusive`: ONE synchronous step checks every condition (process flags via
 *    `processBlocker`, the position state via `claimState`) and takes the management flag + the
 *    poller's tick flags, so no poller tick, management cycle or discovery read starts meanwhile;
 *  - after the close-efficiency await, the process flags and the state are checked again and the
 *    live streak is CONSUMED in one synchronous state write (claimState consume) — exactly what
 *    registerExitSignal does when the second reading fires — so the live rule cannot fire it too;
 *  - anything not clean → nothing happens: the live rule decides, as in shadow.
 * Disagreement, failure, timeout, skip → the live rule decides (logged once).
 *
 * Every dependency is injected (index.js wires the real ones); this module imports only
 * trail-reread-shadow.js (pure). Never throws out of `onResult`.
 */
import {
  TRAIL_REREAD_ENFORCE_WAIT_MS,
  TRAIL_REREAD_ENFORCE_WAIT_STEP_MS,
  trailRereadAgreesForEnforce,
  trailRereadEnforceReason,
  trailRereadEnforceFireLine,
  trailRereadEnforceDeclineLine,
} from "./trail-reread-shadow.js";

const BREACH_CAP = 64;
const BREACH_MAX_AGE_MS = 15 * 60_000;
const r2 = (v) => (v == null || !Number.isFinite(Number(v)) ? null : Math.round(Number(v) * 100) / 100);
const isoOf = (ms) => { const d = new Date(ms); return Number.isFinite(d.getTime()) ? d.toISOString() : null; };

/** Why the re-read does not let the enforce path close (or null when it agrees). Pure. */
export function rereadDeclineWhy(ep) {
  if (!ep) return "no re-read result";
  if (ep.reread_status !== "ok") return `the re-read is not usable (${ep.reread_status})`;
  if (ep.agrees !== true) return "the re-read disagrees with the first reading";
  if (!trailRereadAgreesForEnforce(ep)) return "the re-read is not within the agreement bounds";
  return null;
}

export function createTrailRereadEnforcer(deps = {}) {
  const {
    mode, waitBlocker, processBlocker, claimState, runExclusive,
    applyExitGates, buildExitAction, executeManagementActions, isClosed, agentGate = null, clearPriceHistory, noteEnforce,
    log = () => {},
    sleep = (ms) => new Promise((resolve) => { const t = setTimeout(resolve, ms); if (typeof t?.unref === "function") t.unref(); }),
    now = Date.now,
    waitMs = TRAIL_REREAD_ENFORCE_WAIT_MS,
    stepMs = TRAIL_REREAD_ENFORCE_WAIT_STEP_MS,
  } = deps;
  const breaches = new Map(); // position → { firstAt, startedAt, p, exit, firstContext, at }
  const inFlight = new Set();
  const stats = { fired: 0, declined: 0, close_failed: 0 };
  const safeLog = (cat, line) => { try { log(cat, line); } catch { /* log only */ } };
  const note = (addr, firstAt, fields) => { try { noteEnforce?.(addr, firstAt, fields); } catch { /* log only */ } };

  function prune(t) {
    for (const [k, v] of breaches) if (t - v.at > BREACH_MAX_AGE_MS) breaches.delete(k);
    while (breaches.size > BREACH_CAP) breaches.delete(breaches.keys().next().value);
  }

  /** The breach tick's row, exit and live streak start, remembered for the episode `firstAt`. Memory only. */
  function noteBreach(addr, firstAt, { p, exit, registration } = {}) {
    try {
      const t = now();
      prune(t);
      if (!addr || !firstAt || !p || !exit) return;
      breaches.set(addr, {
        firstAt,
        startedAt: registration?.started_at ?? null,
        firstContext: registration?.first_context ? { ...registration.first_context } : null,
        p: { ...p },
        exit: { ...exit },
        at: t,
      });
    } catch { /* memory only */ }
  }

  function forget(addr) { breaches.delete(addr); }

  function decline(addr, firstAt, pair, ep, why) {
    stats.declined++;
    safeLog("trail_reread", trailRereadEnforceDeclineLine(pair, ep, why));
    note(addr, firstAt, { enforce_declined: String(why).slice(0, 200) });
    return { fired: false, reason: why };
  }

  /**
   * The re-read of episode `firstAt` was applied (`ep` = the episode after it, or null when nothing
   * changed). Mode other than enforce → nothing at all (shadow and off unchanged).
   */
  async function onResult(addr, firstAt, ep) {
    try {
      if (mode?.() !== "enforce") return { fired: false, reason: "mode" };
      if (!ep) return { fired: false, reason: "no change" };
      const ctx = breaches.get(addr);
      const pair = ctx?.p?.pair || addr;
      const bad = rereadDeclineWhy(ep);
      if (bad) { breaches.delete(addr); return decline(addr, firstAt, pair, ep, bad); }
      if (ep.live_outcome != null) { breaches.delete(addr); return decline(addr, firstAt, pair, ep, `the live rule already ended the episode (${ep.live_outcome})`); }
      if (!ctx || ctx.firstAt !== firstAt) return decline(addr, firstAt, pair, ep, "the breach tick is not in memory (restart or a newer breach)");
      if (inFlight.has(addr)) return { fired: false, reason: "in flight" };
      inFlight.add(addr);
      try {
        return await attempt(addr, firstAt, ep, ctx, pair);
      } finally {
        inFlight.delete(addr);
        if (breaches.get(addr) === ctx) breaches.delete(addr);
      }
    } catch (e) {
      safeLog("cron_warn", `[TRAIL_REREAD] ${addr}: enforce failed (${e?.message || e}) — the live rule decides`);
      return { fired: false, reason: "error" };
    }
  }

  async function attempt(addr, firstAt, ep, ctx, pair) {
    // A poller tick (it started this re-read) or an owner-discovery read may still be running: a
    // bounded wait, never longer than waitMs. Anything else busy → the live rule decides.
    const t0 = now();
    while (waitBlocker?.() && now() - t0 < waitMs) await sleep(stepMs);
    const claim = { firstAt, startedAt: ctx.startedAt };
    if (typeof runExclusive !== "function") return decline(addr, firstAt, pair, ep, "the PnL poller is stopped");
    const res = await runExclusive(
      () => processBlocker(addr) || claimState(addr, { ...claim, consume: false }),
      async () => {
        const reread = Number(ep.reread_pnl_pct);
        const pFire = { ...ctx.p, position: addr, pnl_pct: reread, effective_pnl_pct: reread, active_bin: ep.reread_active_bin ?? ctx.p.active_bin };
        const exit0 = { ...ctx.exit, current_pnl_pct: reread, reason: trailRereadEnforceReason(ctx.exit.reason, reread), confirmed_by: "reread" };
        const gated = await applyExitGates(pFire, exit0);
        if (!gated) return { declined: "the close-efficiency gate deferred the close" };
        // Position agent: a confirmed trailing close may wait for its answer (the poller goes on from there).
        if (agentGate) {
          const still = processBlocker(addr, { owned: true }) || claimState(addr, { ...claim, consume: false });
          if (still) return { declined: still };
        }
        if (agentGate?.(pFire, gated, ctx) === "wait") return { declined: "the position agent was asked (or deferred it)" };
        // Again after the await, then the live streak is consumed in ONE synchronous state write.
        const why = processBlocker(addr, { owned: true }) || claimState(addr, { ...claim, consume: true });
        if (why) return { declined: why };
        stats.fired++;
        safeLog("trail_reread", trailRereadEnforceFireLine(pair, ep));
        const t = now();
        const fc = ctx.firstContext || {};
        const startedMs = Date.parse(ctx.startedAt);
        const delay = Number.isFinite(startedMs) ? Math.max(0, t - startedMs) : null;
        const exitContext = {
          kind: "TRAILING_TP",
          first_breach_at: ctx.startedAt || null,
          confirmed_at: isoOf(t),
          confirmation_ticks: 1,
          confirmed_by: "reread",
          confirmation_delay_ms: delay,
          threshold_pnl_pct: fc.threshold_pnl_pct ?? ep.threshold_pct ?? null,
          threshold_source: fc.threshold_source ?? "drop-from-peak",
          first_breach_pnl_pct: fc.current_pnl_pct ?? ep.first_pnl_pct ?? null,
          confirmed_pnl_pct: reread,
          peak_pnl_pct: fc.peak_pnl_pct ?? ep.peak_pct ?? null,
          overshoot_pct: fc.overshoot_pct ?? null,
          overshoot_threshold_pct: fc.overshoot_threshold_pct ?? null,
        };
        safeLog("exit_telemetry",
          `[EXIT_TELEMETRY] phase=confirmed position=${addr} pair=${pair} ` +
          `peak_pnl_pct=${Number(exitContext.peak_pnl_pct ?? 0).toFixed(2)} ` +
          `first_breach_pnl_pct=${Number(exitContext.first_breach_pnl_pct ?? 0).toFixed(2)} ` +
          `confirmed_pnl_pct=${reread.toFixed(2)} ` +
          `threshold_pnl_pct=${Number(exitContext.threshold_pnl_pct ?? 0).toFixed(2)} ` +
          `overshoot_pct=${Number(exitContext.overshoot_pct ?? 0).toFixed(2)} ` +
          `confirm_ticks=reread confirmation_delay_ms=${delay ?? "unknown"} ` +
          `first_breach_at=${ctx.startedAt || "unknown"} confirmed_at=${exitContext.confirmed_at}`);
        let actionSpec;
        try {
          actionSpec = await buildExitAction(pFire, gated, { exit_context: exitContext });
        } catch (e) {
          // Nothing was sent: the episode is not a re-read close.
          note(addr, firstAt, { fired_by_reread: false, enforce_close_failed: `close not sent: ${String(e?.message || e).slice(0, 160)}` });
          throw e;
        }
        // Did this close go out? Not when it was never tried (HOLD, back-off) or was put off in the queue (wallet-ops.js).
        let sent = false;
        actionSpec.on_close = { before: () => { sent = true; }, after: (_text, res) => { if (res?.deferred) sent = false; } };
        safeLog("state", `[PnL poll] ${gated.action} confirmed (independent re-read): ${pair} — ${gated.reason} — closing directly`);
        let rpt = null;
        try {
          rpt = await executeManagementActions([pFire], new Map([[addr, actionSpec]]));
        } catch (e) {
          safeLog("cron_error", `Re-read-triggered close failed: ${e?.message || e}`);
          rpt = `close failed: ${e?.message || e}`;
        }
        try { clearPriceHistory(addr); } catch { /* as the poller: drop the closed position's history */ }
        if (isClosed(addr)) {
          safeLog("state", `[PnL poll] ${pair}: ${rpt || "closed"}`);
          return { fired: true };
        }
        if (!sent) {
          stats.fired--;
          stats.declined++;
          note(addr, firstAt, { fired_by_reread: false, enforce_close_failed: `close not sent: ${String(rpt || "not tried").slice(0, 160)}` });
          safeLog("trail_reread", `[TRAIL_REREAD] ${pair}: the close on the re-read was not sent (${String(rpt || "not tried").slice(0, 160)}) — the live rule decides from the next reading (trailRereadShadowMode=enforce)`);
          return { fired: false, notSent: true };
        }
        stats.close_failed++;
        // The close was SENT: it may still have landed (the row not yet marked closed at this check).
        // The episode keeps fired_by_reread: true so the revert check counts it; close_confirmed: false.
        note(addr, firstAt, { close_confirmed: false, enforce_close_failed: String(rpt || "not closed").slice(0, 200) });
        safeLog("trail_reread", `[TRAIL_REREAD] ${pair}: the close on the re-read did not complete (${String(rpt || "not closed").slice(0, 160)}) — the live rule decides from the next reading (trailRereadShadowMode=enforce)`);
        return { fired: false, closeFailed: true };
      },
      addr,
    );
    if (!res?.ran) return decline(addr, firstAt, pair, ep, res?.reason || "the poller or management flag is held");
    if (res.result?.declined) return decline(addr, firstAt, pair, ep, res.result.declined);
    return { fired: res.result?.fired === true, closeFailed: res.result?.closeFailed === true, reread_pnl_pct: r2(ep.reread_pnl_pct) };
  }

  return {
    noteBreach,
    forget,
    onResult,
    stats: () => ({ ...stats, breaches: breaches.size, in_flight: inFlight.size }),
    _breachFor: (addr) => breaches.get(addr) || null,
  };
}
