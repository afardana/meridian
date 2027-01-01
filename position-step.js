/**
 * The per-position step of the PnL poller and of the management cycle's exit loop, moved out of index.js
 * unchanged (2026-12-28, plan 20 phase 2) so that both can be run by a test. index.js wires the real
 * functions; nothing is imported here. The caller owns the loop: order, "one action per tick" and
 * every busy flag except the ones a close takes for itself.
 */

/** → step(p, tick): "stop" after an action (one action per tick), else undefined. */
export function createPollerPositionStep(deps) {
  const {
    config, log, getTrackedPosition, notePollerActiveBin, observeHeldPosition, holdObserverDeps, registerExitSignal, trailRereadAfter,
    noteUnverifiedRangeReading, recordTick, assessValuation, readingGuardBefore, readingGuardAfter, confirmPeak, getPoolSnapshots,
    applyExitGates, updatePnlAndCheckExits, feedGraceShadow, buildExitAction, executeManagementActions, clearPriceHistory,
    _managementFlag, _straddleDecider, _screenPollShadow, _lastSmartMoneyExodusCheck, checkGmgnSmartExodus, sendHTML, tagPair, escapeHTML, ownerOf, fmtPct,
    _agentHooks, _closeRunner, // position agent (position-agent-hooks.js): returns its input at once while the mode is off
  } = deps;
  // `dispatch(p, exit, run)` and `onEvaluated(p, exit, registration)`: only with exitRulesAlwaysOn (exit-watch.js).
  return async function pollerPositionStep(p, { confirmTicks, screenFirstTick, tickReadSlots, dispatch = null, onEvaluated = null }) {
    // Silent-subscription detector (socket-monitor.js): the poller's active bin for this pool.
    // O(1), never throws, no allocation unless the bin moved; HOLD positions included.
    notePollerActiveBin(p.pool, p.active_bin, p.pair);
    const heldRow = getTrackedPosition(p.position);
    if (heldRow?.close_in_progress) return; // half-finished close: waiting for its next try
    const operatorHold = heldRow?.hold_mode === true;
    if (operatorHold) {
      // Hold branch (hold-observer.js): record-only trackers + the thin-pool hold limit.
      let holdLimitExit = observeHeldPosition(p, heldRow, { source: "poller", confirmTicks, deps: holdObserverDeps() });
      holdLimitExit = _agentHooks.onReading(p, holdLimitExit, { held: true });
      if (holdLimitExit && _agentHooks.onConfirmed(p, holdLimitExit, { held: true }) === "wait") holdLimitExit = null;
      holdLimitExit?.announce?.(); // the rule's "closing" alert, held back while the agent could still defer
      if (screenFirstTick) _screenPollShadow.noteEvaluation({ family: holdLimitExit?.family ?? null, pnl_pct: p.pnl_pct, registered: !!holdLimitExit, fired: !!holdLimitExit });
      onEvaluated?.(p, holdLimitExit, { fire: !!holdLimitExit, count: 1 });
      if (dispatch && holdLimitExit) return dispatch(p, holdLimitExit, { held: true });
      if (holdLimitExit) {
        const actionSpec = await buildExitAction(p, holdLimitExit);
        log("state", `[PnL poll] ${holdLimitExit.action} confirmed: ${p.pair} — ${holdLimitExit.reason} — closing directly`);
        const releaseManagementFlag = _managementFlag.take("poller_hold_limit_close");
        try {
          const run = (spec) => executeManagementActions([p], new Map([[p.position, spec]]), {});
          const rpt = holdLimitExit.agent_latched && !holdLimitExit.hold_override ? await _closeRunner.withStamp(p.position, actionSpec, "deferral", run) : await run(actionSpec);
          if (getTrackedPosition(p.position)?.closed) clearPriceHistory(p.position);
          log("state", `[PnL poll] ${p.pair}: ${rpt || "closed"}`);
        } catch (e) {
          log("cron_error", `Poll-triggered hold-limit close failed: ${e.message}`);
        } finally {
          releaseManagementFlag(); // only this close's hold: a management cycle started mid-tick keeps the flag
        }
        return "stop"; // one action per tick
      }
      return;
    }
    if (p.reading_missed) return; // no new reading (DLMM Pro, ≤ 30 s): a counting exit signal neither advances nor restarts
    if (p.pnl_management_ready === false) {
      registerExitSignal(p.position, null, confirmTicks);
      _agentHooks.onUnready(p);
      trailRereadAfter(p, { source: "poller", notReady: true }); // log only: the live streak was just cleared
      // tx-unindexed guard: the range bookkeeping the evaluator would do, without peak or exit (state.js)
      try { noteUnverifiedRangeReading(p.position, p, config.management); } catch (e) { log("state_warn", `[TX_UNINDEXED] ${p.pair}: ${e.message}`); }
      if (p.pnl_quality !== "unreadable") recordTick({ pool_address: p.pool, position_address: p.position, active_bin: p.active_bin, pnl_pct: p.pnl_pct, source: "poller" });
      return;
    }
    const valuation = assessValuation(p);
    const rgBefore = readingGuardBefore(p); // reading guard, log only (reading-guard-shadow.js)
    if (valuation.fresh && !valuation.suspect) confirmPeak(p.position, p.pnl_pct, confirmTicks);

    // Persist this tick's already-computed price/bin data (DATA CAPTURE ONLY —
    // no new RPC calls, no behavior change; ground truth for the replay harness).
    // recordTick is synchronous + never-throws + no-ops unless pg + capture on.
    if (p.pnl_quality !== "unreadable") recordTick({ pool_address: p.pool, position_address: p.position, active_bin: p.active_bin, pnl_pct: p.pnl_pct, source: "poller" });

    // Detect an exit signal this tick (rule-based exits, then deterministic close rules).
    // Supply this position's own snapshot count so the low-yield exit's history
    // floor + adoption grace apply here too (the poller can fire low-yield).
    p.fresh_snapshots = getPoolSnapshots(p.pool).filter((s) => s.position === p.position).length;
    // Single ordered evaluator (state.js) + the close-efficiency gate (a deferred
    // trailing exit is dropped for this tick).
    let exit = await applyExitGates(p, updatePnlAndCheckExits(p.position, p, config.management));
    // Grace counterfactual + profit lock, log only — after the evaluator, so a capital change
    // it reconciled on this tick is pending and the shadows skip the reading (2026-11-26).
    if (valuation.fresh && !valuation.suspect) feedGraceShadow(p, confirmTicks);
    // Position agent: its loss limit, an open window or an active deferral come before the rule's own path.
    exit = _agentHooks.onReading(p, exit, { suspect: valuation.suspect });

    // ── Event-Driven Smart Money Exodus Watcher ──
    if (config.screening?.smartExodusAlertEnabled) {
      try {
        const distBelow = (p.lower_bin != null && p.active_bin != null) ? (p.lower_bin - p.active_bin) : 0;
        const sharpDrop = (p.pnl_pct != null && p.pnl_pct <= -4) || distBelow >= 8;
        const now = Date.now();
        const lastCheck = _lastSmartMoneyExodusCheck.get(p.position) || 0;
        if (sharpDrop && (now - lastCheck) >= 15 * 60 * 1000) {
          _lastSmartMoneyExodusCheck.set(p.position, now);
          const tracked = getTrackedPosition(p.position);
          const mint = tracked?.base_mint || tracked?.token_x || p.base_mint;
          if (mint) {
            checkGmgnSmartExodus(mint).then((exodus) => {
              if (exodus && (exodus.smart_exiting > 2 || (exodus.smart_accumulating === 0 && exodus.smart_exiting >= 1))) {
                log("smart_money", `[EXODUS] ${p.pair}: ${exodus.smart_exiting} smart wallets exiting (acc: ${exodus.smart_accumulating})`);
                sendHTML([
                  `⚠️ <b>Smart Money Exodus Alert:</b> ${tagPair(`<code>${escapeHTML(p.pair)}</code>`, tracked || ownerOf(p))}`,
                  `• Smart wallets dumping: <code>${exodus.smart_exiting}</code> exiting (<code>${exodus.smart_accumulating}</code> accumulating)`,
                  `• Current PnL: <code>${fmtPct(p.pnl_pct)}</code> (dist below: <code>${distBelow}</code> bins)`,
                  `• <i>Trailing stop ratchet armed. Consider reviewing position with /positions.</i>`,
                ].join("\n")).catch(() => {});
              }
            }).catch((err) => {
              log("cron_warn", `smart exodus async check failed (ignored): ${err.message}`);
            });
          }
        }
      } catch (e) {
        log("cron_warn", `smart exodus detector error (ignored): ${e.message}`);
      }
    }
    // Per-rule confirmation rides on the object (trailing overshoot: 1); everything else
    // uses the poller default.
    const effectiveConfirm = exit?.confirm_ticks ?? confirmTicks;
    const signalContext = exit?.action === "TRAILING_TP"
      ? {
          kind: "TRAILING_TP",
          threshold_pnl_pct: exit.threshold_pnl_pct ?? null,
          threshold_source: exit.threshold_source ?? "drop-from-peak",
          peak_pnl_pct: exit.peak_pnl_pct ?? null,
          current_pnl_pct: exit.current_pnl_pct ?? null,
          overshoot_pct: exit.overshoot_pct ?? null,
          overshoot_threshold_pct: exit.overshoot_threshold_pct ?? null,
          immediate: !!exit.bypass_confirmation,
        }
      : null;

    // Require N consecutive confirming ticks before acting, except for a
    // materially overshot trailing breach, which is safe to act on now.
    const registration = exit?.agent_latched
      ? { ...registerExitSignal(p.position, null, effectiveConfirm), fire: true } // confirmed before it was deferred
      : registerExitSignal(p.position, exit?.action ?? null, effectiveConfirm, signalContext, { fresh: valuation.fresh });
    _agentHooks.onSignal(p, exit, registration);
    readingGuardAfter(p, rgBefore, valuation, { exit, registration, source: "poller" });
    if (screenFirstTick) _screenPollShadow.noteEvaluation({ family: exit?.family ?? null, pnl_pct: p.pnl_pct, registered: !!exit?.action && Number(registration?.count) >= 1, fired: !!(exit?.action && registration?.fire) });
    trailRereadAfter(p, { exit, registration, valuation, source: "poller", readSlots: tickReadSlots }); // log only (trail-reread-shadow.js)
    onEvaluated?.(p, exit, registration);
    const firstContext = registration.first_context || signalContext;
    if (exit?.action === "TRAILING_TP" && registration.count === 1) {
      log(
        "exit_telemetry",
        `[EXIT_TELEMETRY] phase=first_breach position=${p.position} pair=${p.pair} ` +
          `peak_pnl_pct=${Number(firstContext?.peak_pnl_pct ?? p.peak_pnl_pct ?? 0).toFixed(2)} ` +
          `first_breach_pnl_pct=${Number(firstContext?.current_pnl_pct ?? p.pnl_pct ?? 0).toFixed(2)} ` +
          `threshold_pnl_pct=${Number(firstContext?.threshold_pnl_pct ?? 0).toFixed(2)} ` +
          `threshold_source=${firstContext?.threshold_source || "drop-from-peak"} ` +
          `overshoot_pct=${Number(firstContext?.overshoot_pct ?? 0).toFixed(2)} ` +
          `overshoot_threshold_pct=${Number(firstContext?.overshoot_threshold_pct ?? 0).toFixed(2)} ` +
          `confirmation_required=${effectiveConfirm} first_breach_at=${registration.started_at || new Date().toISOString()}`
      );
    }
    if (!exit || !registration.fire) return;

    if (exit.action === "TRAILING_TP" && !exit.agent_latched) {
      const confirmedAt = new Date().toISOString();
      const firstBreachAtMs = registration.started_at ? new Date(registration.started_at).getTime() : NaN;
      const confirmationDelayMs = Number.isFinite(firstBreachAtMs) ? Math.max(0, Date.now() - firstBreachAtMs) : null;
      log(
        "exit_telemetry",
        `[EXIT_TELEMETRY] phase=confirmed position=${p.position} pair=${p.pair} ` +
          `peak_pnl_pct=${Number(firstContext?.peak_pnl_pct ?? p.peak_pnl_pct ?? 0).toFixed(2)} ` +
          `first_breach_pnl_pct=${Number(firstContext?.current_pnl_pct ?? p.pnl_pct ?? 0).toFixed(2)} ` +
          `confirmed_pnl_pct=${Number(p.pnl_pct ?? 0).toFixed(2)} ` +
          `threshold_pnl_pct=${Number(firstContext?.threshold_pnl_pct ?? 0).toFixed(2)} ` +
          `overshoot_pct=${Number(firstContext?.overshoot_pct ?? 0).toFixed(2)} ` +
          `confirm_ticks=${effectiveConfirm} confirmation_delay_ms=${confirmationDelayMs ?? "unknown"} ` +
          `first_breach_at=${registration.started_at || "unknown"} confirmed_at=${confirmedAt}`
      );
    }

    const exitContext = exit.agent_latched ? exit.agent_exit_context : exit.action === "TRAILING_TP"
      ? {
          kind: "TRAILING_TP",
          first_breach_at: registration.started_at || null,
          confirmed_at: new Date().toISOString(),
          confirmation_ticks: effectiveConfirm,
          confirmation_delay_ms: registration.started_at
            ? Math.max(0, Date.now() - new Date(registration.started_at).getTime())
            : null,
          threshold_pnl_pct: firstContext?.threshold_pnl_pct ?? null,
          threshold_source: firstContext?.threshold_source ?? "drop-from-peak",
          first_breach_pnl_pct: firstContext?.current_pnl_pct ?? null,
          confirmed_pnl_pct: p.pnl_pct ?? null,
          peak_pnl_pct: firstContext?.peak_pnl_pct ?? p.peak_pnl_pct ?? null,
          overshoot_pct: firstContext?.overshoot_pct ?? null,
          overshoot_threshold_pct: firstContext?.overshoot_threshold_pct ?? null,
        }
      : null;
    if (_agentHooks.onConfirmed(p, exit, { startedAt: registration.started_at ?? null, exitContext }) === "wait") return;
    // harvestStraddleDecisionMode=llm: the model is asked detached and the decision is executed
    // later (straddle-decision.js); this tick goes on with the other positions.
    const taken = _straddleDecider.intercept(p, exit, { exit_context: exitContext });
    if (taken === true) return;
    if (dispatch) return dispatch(p, exit, { exitContext, taken, confirmTicks: effectiveConfirm });
    const actionSpec = taken || await buildExitAction(p, exit, { exit_context: exitContext }); // taken: a cash-out already decided, its close retried
    log("state", `[PnL poll] ${exit.action} confirmed (${effectiveConfirm} ticks${exit.bypass_confirmation ? "; overshoot-immediate" : ""}): ${p.pair} — ${exit.reason} — ${actionSpec.action === "STRADDLE" ? "straddling" : "closing directly"}`);
    // Hold the management lock so the cron cycle can't double-act on this position.
    const releaseManagementFlag = _managementFlag.take("poller_exit_close");
    try {
      const actMap = new Map([[p.position, actionSpec]]);
      const rpt = await executeManagementActions([p], actMap, {});
      clearPriceHistory(p.position); // drop _recentActiveBins + the valuation reference for the closed position
      log("state", `[PnL poll] ${p.pair}: ${rpt || "closed"}`);
    } catch (e) {
      log("cron_error", `Poll-triggered close failed: ${e.message}`);
    } finally {
      releaseManagementFlag(); // only this close's hold: a management cycle started mid-tick keeps the flag
    }
    return "stop"; // one action per tick
  };
}

/** → step(p, cycle): puts this position's exit, if any, into `cycle.exitMap`. */
export function createManagementExitStep(deps) {
  const {
    config, log, getTrackedPosition, checkTvlFloorExit, checkTvlRelativeShadow, checkFlowGuard, flowGuardDeps, observeHeldPosition, holdObserverDeps, takeCloseResume,
    registerExitSignal, trailRereadAfter, noteUnverifiedRangeReading, assessValuation, readingGuardBefore, readingGuardAfter, confirmPeak,
    applyExitGates, updatePnlAndCheckExits, feedGraceShadow, runGraceReleaseShadow, fetchPoolCandles, noteGraceReleaseCheck, noteGraceReleaseShadow,
    _agentHooks,
  } = deps;
  // `watch` (exitRulesAlwaysOn): this cycle's view of exit-watch.js, see runManagementCycle.
  return async function managementExitStep(p, { exitMap, tvlFloorCfg, tvlLiqReads, positionData, flowInputs, watch = null }) {
    if (watch) p = watch.newest(p);
    const heldRow = getTrackedPosition(p.position);
    if (heldRow?.close_in_progress) {
      // Half-finished close (close-resume.js): no rule judges what is left, the close is re-issued.
      const resume = takeCloseResume([heldRow]);
      if (resume) exitMap.set(p.position, resume.exit);
      return;
    }
    const operatorHold = heldRow?.hold_mode === true;
    const valuationUnsafe = p.pnl_management_ready === false;
    // TVL-floor exit — the one rule that also runs on HOLD (and on an unsafe valuation: it
    // reads pool TVL, not PnL). Evaluated before, and independent of, the hold skip below.
    const tvlFloorExit = await checkTvlFloorExit(p, tvlFloorCfg, operatorHold, { prefetched: tvlLiqReads, cycleRows: positionData });
    if (tvlFloorExit) {
      exitMap.set(p.position, tvlFloorExit);
      log("state", `Exit alert for ${p.pair}: ${tvlFloorExit.reason}`);
    }
    // Relative TVL exit, LOG ONLY (tvl-relative-exit.js): after the fixed rule's decision is made and
    // recorded; detached, so its on-chain read (capped at 5 s) never delays the cycle or a close.
    void checkTvlRelativeShadow(p, operatorHold);
    if (tvlFloorExit) return;
    // Flow guard — operator-armed on this position; runs on HOLD, on hands-off and on an unsafe
    // valuation (it reads market flow, not PnL). Independent of every other rule.
    const flowGuardExit = flowInputs ? checkFlowGuard(p, flowInputs, flowGuardDeps()) : null;
    if (flowGuardExit) {
      exitMap.set(p.position, flowGuardExit);
      log("state", `Exit alert for ${p.pair}: ${flowGuardExit.reason}`);
      return;
    }
    if (watch) { // after the awaits above
      p = watch.newest(p);
      const by = watch.taken(p, operatorHold); // "exit": being closed by now; "poller": its PnL rules are the poller's
      if (by === "poller") void runGraceReleaseShadow({ p, tracked: getTrackedPosition(p.position), mgmt: config.management, fetchCandles: fetchPoolCandles, noteCheck: noteGraceReleaseCheck, noteShadow: noteGraceReleaseShadow, log });
      if (by) return;
    } // end of watch
    if (operatorHold) {
      // Hold branch (hold-observer.js): record-only trackers, the thin-pool hold limit (its second
      // caller; the 5 s poller is the first), the give-back alert and the downside shadow.
      let holdLimitExit = observeHeldPosition(p, heldRow, { source: "management", cfg: config.management, deps: holdObserverDeps() });
      holdLimitExit = _agentHooks.onReading(p, holdLimitExit, { held: true });
      if (holdLimitExit?.agent_latched && !holdLimitExit.hold_override) holdLimitExit = null; // the poller closes it within seconds, with the agent's own HOLD stamp
      if (holdLimitExit && _agentHooks.onConfirmed(p, holdLimitExit, { held: true }) === "wait") holdLimitExit = null;
      holdLimitExit?.announce?.();
      if (holdLimitExit) {
        exitMap.set(p.position, holdLimitExit);
        log("state", `Exit alert for ${p.pair}: ${holdLimitExit.reason}`);
        return;
      }
    }
    if (valuationUnsafe && !operatorHold && !p.reading_missed) { // missed: as in the poller step
      registerExitSignal(p.position, null, 1);
      _agentHooks.onUnready(p);
      trailRereadAfter(p, { source: "management", notReady: true }); // log only: the live streak was just cleared
      // tx-unindexed guard: the range bookkeeping the evaluator would do, without peak or exit (state.js)
      try { noteUnverifiedRangeReading(p.position, p, config.management); } catch (e) { log("state_warn", `[TX_UNINDEXED] ${p.pair}: ${e.message}`); }
      log("pnl_safety", `Automatic exits suppressed for ${p.pair}: valuation is not management-ready (${p.pnl_quality || "unknown"}${p.pnl_quality_reason ? `; ${p.pnl_quality_reason}` : ""})`);
    }
    if (!operatorHold && !valuationUnsafe) {
      const valuation = assessValuation(p);
      const rgBefore = readingGuardBefore(p);
      if (!valuation.suspect) confirmPeak(p.position, p.pnl_pct, 1);
      // Single ordered evaluator (state.js) + the close-efficiency gate.
      let exit = await applyExitGates(p, updatePnlAndCheckExits(p.position, p, config.management));
      readingGuardAfter(p, rgBefore, valuation, { exit, source: "management" });
      if (!valuation.suspect) feedGraceShadow(p, 1); // grace shadows, log only: after the evaluator
      // Position agent: a deferral or window holds here too. This path acts on one reading: a stop without
      // an answer closes at once, as before; only a soft rule may wait for one.
      exit = _agentHooks.onReading(p, exit, { suspect: valuation.suspect });
      if (exit && _agentHooks.onConfirmed(p, exit, { window: !exit.urgent }) === "wait") exit = null;
      if (exit) {
        exitMap.set(p.position, exit); // the full exit object — urgency/family/rule travel with it
        log("state", `Exit alert for ${p.pair}: ${exit.reason}`);
      } else {
        // Early grace release, LOG ONLY (grace-release-shadow.js): at each 10-minute mark of a
        // profit grace, would the "last 3 5m candles up" rule have released it? Detached —
        // the candle fetch never delays the cycle; it writes one record, releases nothing.
        void runGraceReleaseShadow({
          p, tracked: getTrackedPosition(p.position), mgmt: config.management,
          fetchCandles: fetchPoolCandles, noteCheck: noteGraceReleaseCheck, noteShadow: noteGraceReleaseShadow, log,
        });
      }
      // Trailing re-read, log only (trail-reread-shadow.js): a management-cycle trailing exit
      // confirms an open episode, another rule's exit supersedes it; no episode starts here.
      trailRereadAfter(p, { exit, valuation, source: "management" });
    }
  };
}
