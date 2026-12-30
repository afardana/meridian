/**
 * Position agent: executes what the agent core decided (plan 20, C.7 / C.9 / E.1; 2026-12-28).
 *
 * `submit(decision)` believes nothing it is told: mode, draining, the row, HOLD and hands-off, the decision
 * counter, the decision's age, the limits and the two-look rule are checked here, again inside the exclusive
 * section, and a close is judged once more on a fresh read, which must also be proven (reading-proof.js).
 * Anything not clean → nothing happens and the fixed rules go on.
 *
 * It also runs the exits the rules latched: a window that ends (timer, or an answer), and a deferral that
 * reached its limit, saw no trusted reading for 20 s (stop) / 60 s (softer rule), or ran out unjudged. Its own
 * timers see to that, not the poller. Such a rule exit waits only for a poller tick or a close of the same
 * position, not for a management or screening cycle (runLatched), and goes before anything the agent wants
 * for itself. An agent close waits for every flag; an agent claim takes none (it never pauses the poller).
 * Check and take of the flags are one synchronous step (index.js). All dependencies are injected.
 */
import { dueExit, endDeferral, endWindow, familyLabel, historyOf, latchedExit, makeCloseDue, positionAgentConfig, recordDecision, reRangeHoldsUntil, reRangeRuns, stopDueAt, stuckTold, stuckToldAt, tripwireNext, AGENT_END_GRACE_MS, AGENT_REASON_MAX, AGENT_SILENCE_MS, AGENT_STUCK_MS, AGENT_STUCK_REPEAT_MS } from "./position-agent-gate.js";

export const AGENT_RUNNER = Object.freeze({
  lookMinMs: 45_000, lookMaxMs: 90_000, // second look: asked this long after the first answer
  driftPp: 2,
  ageUrgentMs: 15_000, ageMs: 60_000,
  waitUrgentMs: 3_000, waitMs: 20_000, stepMs: 100,
  claimEveryMs: 60 * 60_000,
  retryMs: 5_000, // a latched close that failed is tried again this long later
});
export const AGENT_DECISIONS = Object.freeze(["let_rule_act", "defer", "hold", "close", "claim", "note"]);
const HOUR = 3_600_000;
const num = (v) => (v == null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));
const msOf = (v) => (typeof v === "number" ? v : v ? Date.parse(v) : NaN);
const iso = (t) => new Date(t).toISOString();
const clip = (v, n) => Array.from(String(v ?? "").replace(/\s+/g, " ").trim()).slice(0, n).join("");

/**
 * deps: mgmt(), hooks (position-agent-hooks.js), getRow(addr), updateFields(addr, fn), getBook(), saveBook(b),
 *   isDraining(), handsOff(row), unsettled(row), operationInFlight(addr), busyElsewhere(addr) (a straddle decision or a close back-off),
 *   reRange(addr) → { since, endedAt } | null (the bot's own straddle / rebalance of it),
 *   waitBlocker(), processBlocker(addr, { owned }), runExclusive(check, work, addr), latchedBlocker(addr), runLatched(check, work, addr),
 *   claimWorthIt(p) (the bot's own claim minimum), bootId, readRow(addr),
 *   buildExitAction(p, exit, extra), execute(p, action) → report, clearHistory(addr), finalizeExit(exit),
 *   onEvent(event), now, sleep, setTimer, clearTimer, log
 */
export function createCloseRunner(deps) {
  const { now = Date.now, log = () => {}, hooks, onEvent = () => {}, setTimer = setTimeout, clearTimer = clearTimeout } = deps;
  const sleep = deps.sleep || ((ms) => new Promise((r) => { const t = setTimeout(r, ms); t.unref?.(); }));
  const looks = new Map();  // position → the first "close" answer waiting for its second look
  const timers = new Map(); // position → { episode, timer } : open windows
  const watches = new Map(); // position → { id, since, next, timer } : deferrals
  const stuck = new Map();  // position → timer : a stop close that is due and may not complete
  const due = new Map();    // position → promise of the latched exit being run
  let generation = 0;       // stop() ends every loop of the generation before it
  const busy = new Set();   // positions with an execution under way here
  const cfg = () => positionAgentConfig(deps.mgmt());
  const line = (text) => { try { log("position_agent", `[AGENT] ${text}`); } catch { /* log only */ } };
  const event = (e) => { try { onEvent(e); } catch { /* message only */ } };
  const pairOf = (addr) => deps.getRow(addr)?.pool_name || String(addr).slice(0, 8);

  // ── Checks ────────────────────────────────────────────────────────────────
  /** Why a decision made on `seq` may not act on this position now, or null. Reads only. */
  function stateBlocker(addr, seq) {
    if (cfg().mode !== "on") return `mode ${cfg().mode}`;
    if (!hooks.installed()) return "no agent core";
    if (deps.isDraining()) return "shutting down";
    const row = deps.getRow(addr);
    if (!row) return "position not tracked";
    if (row.closed) return "position closed";
    if (deps.handsOff(row)) return "hands-off";
    if (row.hold_mode === true && !cfg().onHold) return "on HOLD (positionAgentOnHold=false)";
    const unsettled = deps.unsettled?.(row);
    if (unsettled) return unsettled;
    if (seq != null && row.agent_seq !== seq) return "the position changed since the question";
    return null;
  }
  const actionBlocker = (addr, seq) => stateBlocker(addr, seq)
    || (deps.operationInFlight(addr) ? `a ${deps.operationInFlight(addr)} is in flight` : null)
    || deps.busyElsewhere?.(addr) || null;

  function closesLeft(t) {
    const c = cfg();
    const at = (deps.getBook().closes || []).filter((x) => t - x < 24 * HOUR);
    if (at.filter((x) => t - x < HOUR).length >= c.closesPerHour) return `limit of ${c.closesPerHour} closes per hour`;
    if (at.length >= c.closesPerDay) return `limit of ${c.closesPerDay} closes per day`;
    return null;
  }

  /** agent_last + the decision count. Never bumps the counter. */
  function noteDecision(d, action, extra = {}) {
    deps.updateFields(d.position, (row) => {
      const h = historyOf(row);
      h.decisions += 1;
      return { agent_last: { at: iso(now()), action, reason: clip(d.reason, AGENT_REASON_MAX), decision_id: d.decision_id, model: d.model ? clip(d.model, 60) : null, ...extra }, agent_history: h };
    });
    hooks.looked(d.position);
  }

  // ── The HOLD stamp ────────────────────────────────────────────────────────
  const stamp = (addr, id) => deps.updateFields(addr, (row) => ({ agent_seq: row.agent_seq + 1, agent_stamp: { decision_id: id, action: "close", seq: row.agent_seq + 1, at: iso(now()) } }));
  const unstamp = (addr) => { if (deps.getRow(addr)?.agent_stamp) deps.updateFields(addr, () => ({ agent_stamp: undefined })); };

  /**
   * The close has waited (wallet-ops.js) and is about to be sent: the stamp's 60 s start now, if the position is
   * still the one it was written for. → why not, or null.
   */
  function restamp(addr) {
    const row = deps.getRow(addr);
    if (!row?.agent_stamp || row.agent_stamp.seq !== row.agent_seq) return "the position changed while its close waited";
    deps.updateFields(addr, (r) => ({ agent_stamp: { ...r.agent_stamp, at: iso(now()) } }));
    return null;
  }

  /**
   * Runs `work(exit)` for a close of ours; on a held position with the position agent's HOLD override
   * (stamp right before, cleared after). The poller uses it for a latched exit it closes itself.
   */
  async function withStamp(addr, exit, id, work) {
    const held = deps.getRow(addr)?.hold_mode === true;
    if (held && exit.hold_override == null) exit = { ...exit, hold_override: "position_agent" };
    if (exit.hold_override !== "position_agent") return work(exit);
    stamp(addr, id);
    try { return await work(exit); } finally { unstamp(addr); }
  }

  /** Waits (bounded) for a free moment, then runs `work` with every flag taken. → { ran, reason?, result? } */
  async function exclusively(addr, check, work, waitMs) {
    const t0 = now();
    for (;;) {
      const gone = check();
      if (gone) return { ran: false, reason: gone };
      const wait = (due.size ? "a rule's exit goes first" : null) || deps.waitBlocker() || deps.processBlocker(addr);
      if (!wait) {
        const res = await deps.runExclusive(() => (due.size ? "a rule's exit goes first" : null) || deps.processBlocker(addr) || check(), work, addr);
        if (res?.ran) return res;
      }
      if (now() - t0 >= waitMs) return { ran: false, reason: wait || "the flags were taken", busy: true };
      await sleep(AGENT_RUNNER.stepMs);
    }
  }

  async function runClose(p, exit, id, extra) {
    return withStamp(p.position, exit, id, async (e) => {
      const action = await deps.buildExitAction(p, e, extra);
      // What became of this close itself: handed back, refused at its turn, not tried, or done by another one before.
      let tried = false, why = null, notOurs = false;
      action.on_close = { before: () => { tried = true; }, after: (text, res) => {
        if (text != null) why = res?.already_closed ? "the position was already closed" : text;
        notOurs = !!(res?.already_closed || res?.deferred || res?.blocked);
      } };
      const report = await deps.execute(p, action);
      deps.clearHistory(p.position);
      const closed = deps.getRow(p.position)?.closed === true;
      if (!tried) { why = clip(report, 160) || "not tried"; notOurs = true; }
      else if (closed && !notOurs) why = null; // our close landed; only its record or log failed
      return { closed: closed && why == null, report, why };
    });
  }

  // ── Exits the rules latched ───────────────────────────────────────────────
  /**
   * Runs a latched exit as soon as no poller tick and no close of this position runs, however long that takes;
   * ends without it only when `claim()` finds nothing left to run. One at a time per position.
   */
  function runDueExit(addr, claim) {
    const running = due.get(addr);
    if (running) return running;
    const mine = generation;
    const check = () => (mine !== generation ? "stopped" : deps.isDraining() ? "shutting down" : cfg().mode !== "on" ? "mode changed" : null);
    const loop = async () => {
      for (;;) {
        const gone = check() || (claim({ peek: true }) ? null : "nothing left to run");
        if (gone) return { ran: false, reason: gone };
        if (!deps.latchedBlocker(addr)) {
          const res = await deps.runLatched(() => check() || deps.latchedBlocker(addr) || (claim({ peek: true }) ? null : "nothing left to run"), async () => {
            const { exit, id } = claim({ peek: false }); // in this synchronous step: the poller finds nothing to run any more
            const last = hooks.lastRow(addr)?.row;
            const p = last ? { ...last } : { position: addr, pool: deps.getRow(addr).pool, pair: pairOf(addr) };
            log("position_agent", `[AGENT_DEFER] ${p.pair}: closing — ${exit.reason}`);
            return runClose(p, exit, id, { exit_context: exit.agent_exit_context });
          }, addr);
          if (res?.ran) return res;
        }
        await sleep(AGENT_RUNNER.stepMs);
      }
    };
    const done = loop()
      .catch((e) => { line(`${pairOf(addr)}: closing for the rule failed (${e?.message || e})`); hooks.closeFailed(addr, deps.getRow(addr)?.agent_deferral?.family, e?.message || e); return { ran: false, reason: "error" }; })
      .finally(() => { if (due.get(addr) === done) due.delete(addr); });
    due.set(addr, done);
    return done;
  }

  /** A stop close that is due: if it has not closed the position after 5 min, tell the operator, then hourly. The close itself is tried on meanwhile. */
  function watchStuck(addr) {
    if (stuck.has(addr)) return;
    const arm = (at) => {
      const timer = setTimer(() => {
        stuck.delete(addr);
        try {
          const t = now(), row = deps.getRow(addr);
          const since = row && !row.closed && cfg().mode === "on" && !deps.isDraining() ? stopDueAt(row, t) : null;
          if (since == null) return;
          const next = Math.max(since + AGENT_STUCK_MS, (stuckToldAt(row) ?? -Infinity) + AGENT_STUCK_REPEAT_MS);
          if (t < next) return arm(next);
          if (row.close_in_progress) return arm(t + AGENT_STUCK_MS); // close-resume.js has its own message
          const error = hooks.closeError(addr);
          deps.updateFields(addr, (r) => stuckTold(r, t));
          line(`${pairOf(addr)}: the stop close due since ${iso(since)} has not completed (last error: ${error ?? "none reported"}) — still tried, screening and the model step go on`);
          event({ type: "stuck", p: { position: addr, pair: pairOf(addr) }, family: (row.agent_deferral ?? row.agent_window).family, minutes: Math.round((t - since) / 60_000), error });
          arm(t + AGENT_STUCK_REPEAT_MS);
        } catch (e) { line(`${pairOf(addr)}: watching the due close failed (${e?.message || e})`); }
      }, Math.max(0, at - now()));
      timer?.unref?.();
      stuck.set(addr, timer);
    };
    arm(now() + AGENT_STUCK_MS);
  }
  function unstick(addr) { const t = stuck.get(addr); if (t) { clearTimer(t); stuck.delete(addr); } }

  function disarm(addr) { const t = timers.get(addr); if (t) { clearTimer(t.timer); timers.delete(addr); } }
  function armWindow(addr, episode, until) {
    disarm(addr);
    const timer = setTimer(() => { timers.delete(addr); void finishWindow(addr, episode, { timeout: true }); }, Math.max(0, until - now()));
    timer?.unref?.();
    timers.set(addr, { episode, timer });
    if (deps.getRow(addr)?.agent_window?.class === "stop") watchStuck(addr);
  }

  /** The window ends: the rule's latched exit runs now. */
  function finishWindow(addr, episode, { timeout = false } = {}) {
    return runDueExit(addr, ({ peek }) => {
      const w = deps.getRow(addr)?.agent_window;
      if (w?.episode !== episode) return null;
      if (peek) return true;
      deps.updateFields(addr, (row) => endWindow(row, now(), { timeout }));
      disarm(addr);
      return { id: episode, exit: latchedExit(w, timeout ? "no answer from the position agent in time" : "the position agent let the rule act") };
    });
  }

  function unwatch(addr) { const w = watches.get(addr); if (w) { clearTimer(w.timer); watches.delete(addr); } }
  /** Start (or move) the timer of this position's deferral. */
  function watchDeferral(addr) {
    const d = deps.getRow(addr)?.agent_deferral;
    const old = watches.get(addr);
    unwatch(addr);
    if (!d) return;
    if (stopDueAt(deps.getRow(addr), now()) != null) watchStuck(addr);
    const w = old?.id === d.id ? old : { id: d.id, since: now(), next: 0 };
    if (d.limit_hit_at != null) w.next = Math.max(w.next, msOf(d.limit_hit_at) + 1_000); // the tick that saw it closes by itself
    let at = d.limit_hit_at != null ? w.next : Math.min(silentAt(addr, w, d), unjudgedAt(addr, d));
    if (d.limit_hit_at == null && reRanging(addr)) at = Math.min(at, now() + 1_000); // its end moves the time
    w.timer = setTimer(() => { watches.delete(addr); void onWatch(addr, w); }, Math.max(0, at - now()));
    w.timer?.unref?.();
    watches.set(addr, w);
  }
  // The bot's own straddle or rebalance is not silence: both times count from its end (or its bound).
  const reRangeOf = (addr) => deps.reRange?.(addr) ?? null;
  const reRanging = (addr) => reRangeRuns(reRangeOf(addr), now());
  const silentAt = (addr, w, d) => Math.max(Math.max(w.since, hooks.trustedAt(addr) ?? 0) + AGENT_SILENCE_MS[d.class], reRangeHoldsUntil(reRangeOf(addr), AGENT_SILENCE_MS[d.class]));
  const unjudgedAt = (addr, d) => Math.max(msOf(d.until) + AGENT_END_GRACE_MS, reRangeHoldsUntil(reRangeOf(addr), AGENT_SILENCE_MS[d.class]));
  async function onWatch(addr, w) {
    try {
      const row = deps.getRow(addr);
      let d = row?.agent_deferral;
      if (!d || d.id !== w.id || row.closed || row.close_in_progress /* close-resume.js finishes it */ || cfg().mode !== "on" || deps.isDraining()) return;
      if (d.limit_hit_at == null) {
        const silent = now() >= silentAt(addr, w, d);
        if (!silent && now() < unjudgedAt(addr, d)) { watches.set(addr, w); return watchDeferral(addr); }
        const end = silent ? "no_reading" : "unjudged";
        const closes = silent || d.class === "stop";
        deps.updateFields(addr, (r) => (closes ? makeCloseDue(r, end, now()) : endDeferral(r, end, now())));
        event({ type: "ended", p: { position: addr, pair: pairOf(addr) }, end, deferral: d, pnl: null });
        if (!closes) { hooks.noteDeferral(addr, null); return; }
        d = deps.getRow(addr).agent_deferral;
        if (d.class === "stop") watchStuck(addr);
      }
      await runDueExit(addr, ({ peek }) => {
        const x = deps.getRow(addr)?.agent_deferral;
        if (x?.id !== w.id || x.limit_hit_at == null || deps.getRow(addr).closed) return null;
        return peek ? true : { id: x.id, exit: dueExit(x) };
      });
      const left = deps.getRow(addr);
      if (left && !left.closed && left.agent_deferral?.id === w.id) { w.next = now() + AGENT_RUNNER.retryMs; watches.set(addr, w); watchDeferral(addr); }
    } catch (e) { line(`${pairOf(addr)}: watching the deferral failed (${e?.message || e})`); }
  }

  // ── Decisions ─────────────────────────────────────────────────────────────
  /** How long the model took for this answer, for the messages. */
  const waited = (d) => msOf(d.answered_at) - msOf(d.asked_at);

  function shapeProblem(d) {
    if (!d || typeof d !== "object") return "no decision";
    if (typeof d.position !== "string" || !d.position) return "no position";
    if (typeof d.decision_id !== "string" || !d.decision_id || d.decision_id.length > 64) return "no decision id";
    if (!AGENT_DECISIONS.includes(d.action)) return "unknown action";
    if (!Number.isInteger(d.agent_seq)) return "no position counter";
    if (!Number.isFinite(msOf(d.answered_at)) || !Number.isFinite(msOf(d.asked_at)) || msOf(d.asked_at) > msOf(d.answered_at)) return "no times";
    const atBreach = d.action === "defer" || d.action === "let_rule_act";
    if (atBreach !== (d.episode != null)) return atBreach ? "no rule breach named" : "not an answer to a rule breach";
    return null;
  }

  async function decide(d) {
    const no = (why, extra = {}) => ({ accepted: false, executed: false, why, ...extra });
    const bad = shapeProblem(d);
    if (bad) return no(bad);
    if (cfg().mode === "shadow") return no("shadow", { would: d.action });
    const blocked = stateBlocker(d.position, d.agent_seq);
    if (blocked) return no(blocked);
    const age = now() - msOf(d.answered_at);
    if (age < -5_000 || age > (d.lane === "urgent" ? AGENT_RUNNER.ageUrgentMs : AGENT_RUNNER.ageMs)) return no("answer too old");

    if (d.action === "defer" || d.action === "let_rule_act") return answerBreach(d, no);
    if (d.action !== "close") looks.delete(d.position); // any other answer between two looks starts over
    if (d.action === "hold" || d.action === "note") { noteDecision(d, d.action); return { accepted: true, executed: false }; }
    return d.action === "claim" ? claim(d, no) : close(d, no);
  }

  async function answerBreach(d, no) {
    const row = deps.getRow(d.position);
    const w = row.agent_window;
    const reading = hooks.freshReading(d.position); // null: nothing is granted on a figure nobody has just seen
    const res = recordDecision(row, d, reading, cfg(), now(), hooks.context(d.position, row));
    if (res.patch) deps.updateFields(d.position, () => res.patch);
    if (res.accepted) noteDecision(d, d.action);
    if (res.effect === "stored") hooks.noteWait?.(d.position, d.decision_id, waited(d));
    if (res.effect === "deferred") {
      disarm(d.position);
      hooks.noteDeferral(d.position, res.deferral);
      watchDeferral(d.position);
      event({ type: "granted", p: { position: d.position, pair: pairOf(d.position) }, deferral: res.deferral, clamped: res.clamped, took: { ms: waited(d), calls: 1 } });
      return { accepted: true, executed: true, clamped: res.clamped ?? null };
    }
    if (res.effect === "act") {
      if (!res.accepted) line(`${pairOf(d.position)}: ${familyLabel(w.family)} not deferred — ${res.why}`);
      const done = await finishWindow(d.position, d.episode);
      return res.accepted ? { accepted: true, executed: done.ran === true } : no(res.why, { executed: done.ran === true });
    }
    return res.accepted ? { accepted: true, executed: false, clamped: res.clamped ?? null } : no(res.why);
  }

  /** Why the agent may not claim this position's fees now, or null. */
  function claimBlocker(addr, seq) {
    const row = deps.getRow(addr);
    const seen = hooks.lastRow(addr);
    if (row?.agent_window || row?.agent_deferral || (Number(row?.pending_exit_count) > 0 && row.pending_exit_action)) return "a rule is about to close this position";
    if (!seen || now() - seen.at > AGENT_RUNNER.waitMs) return "no fresh reading";
    if (!deps.claimWorthIt(seen.row)) return "the unclaimed fees are under the bot's own claim minimum";
    const proof = hooks.proof(addr);
    return actionBlocker(addr, seq) || (proof.ok ? null : `the reading is not proven (${proof.why})`);
  }
  /**
   * Holds no flag: the poller goes on with every position while the claim is sent, and a close of this one
   * waits for it at most 20 s (position-op-guard.js).
   */
  async function claim(d, no) {
    const addr = d.position;
    if (now() - (msOf(deps.getRow(addr).agent_claimed_at) || 0) < AGENT_RUNNER.claimEveryMs) return no("claimed less than an hour ago");
    if (busy.has(addr)) return no("already acting on this position");
    const blocked = (due.size ? "a rule's exit goes first" : null) || deps.processBlocker(addr) || claimBlocker(addr, d.agent_seq);
    if (blocked) return no(blocked);
    busy.add(addr);
    try {
      noteDecision(d, "claim");
      deps.updateFields(addr, (r) => ({ agent_claimed_at: iso(now()), agent_seq: r.agent_seq + 1 }));
      let failed = null;
      await deps.execute({ ...hooks.lastRow(addr).row }, { action: "CLAIM", on_claim: (why) => { failed = why; } });
      return failed == null ? { accepted: true, executed: true } : { accepted: true, executed: false, not_done_why: clip(failed, 160) };
    } finally { busy.delete(addr); }
  }

  async function close(d, no) {
    const addr = d.position;
    const shown = num(d.pnl_shown_pct);
    if (shown == null) return no("no PnL shown");
    const row = deps.getRow(addr);
    if (row.agent_window || row.agent_deferral?.limit_hit_at) return no("a rule is closing this position");
    const t = now();
    const proven = hooks.proof(addr);
    if (!proven.ok) { looks.delete(addr); return no(`the reading is not proven (${proven.why})`); }
    const limit = closesLeft(t);
    if (limit) { event({ type: "limit", p: { position: addr, pair: pairOf(addr) }, why: limit, took: { ms: waited(d), calls: 1 } }); return no(limit); }

    // Two looks: the first "close" only opens the time for an independent second one.
    const first = looks.get(addr);
    const since = first ? msOf(d.asked_at) - first.answered : NaN;
    const second = first && first.id !== d.decision_id && first.seq === d.agent_seq && since >= AGENT_RUNNER.lookMinMs && since <= AGENT_RUNNER.lookMaxMs;
    if (!second) {
      if (first && first.seq === d.agent_seq && since < AGENT_RUNNER.lookMinMs) return no("second look too early", { retry: { not_before: first.answered + AGENT_RUNNER.lookMinMs, not_after: first.answered + AGENT_RUNNER.lookMaxMs } });
      const answered = msOf(d.answered_at);
      looks.set(addr, { id: d.decision_id, answered, ms: waited(d), seq: d.agent_seq });
      return no("second_look_required", { retry: { not_before: answered + AGENT_RUNNER.lookMinMs, not_after: answered + AGENT_RUNNER.lookMaxMs } });
    }
    looks.delete(addr);
    if (busy.has(addr)) return no("already acting on this position");
    busy.add(addr);
    try {
      let refused = null;
      const res = await exclusively(addr, () => actionBlocker(addr, d.agent_seq) || (now() - msOf(d.answered_at) > AGENT_RUNNER.ageMs ? "answer too old" : null), async () => {
        const p = await deps.readRow(addr).catch(() => null);
        const proof = hooks.proof(addr, p, { note: true });
        const pnl = proof.pnl; // the figure the model was shown: plain, or on the cost basis after a partial withdrawal
        // After the await, before anything is written: every check again, on the fresh reading.
        refused = actionBlocker(addr, d.agent_seq) || deps.processBlocker(addr, { owned: true }) || closesLeft(now())
          || (!p || pnl == null || p.pnl_management_ready === false || p.pnl_pct_suspicious === true || p.flow_pending || deps.getRow(addr).capital_rebase_pending ? "the fresh reading is not usable" : null)
          || (proof.ok ? null : `the fresh reading is not proven (${proof.why})`)
          || (Math.abs(pnl - shown) > AGENT_RUNNER.driftPp ? `PnL moved from ${shown.toFixed(2)}% to ${pnl.toFixed(2)}% since the question` : null);
        if (refused) return null;
        const book = deps.getBook();
        deps.saveBook({ ...book, closes: [...(book.closes || []).filter((x) => now() - x < 24 * HOUR), now()] });
        noteDecision(d, "close", { pnl_pct: pnl });
        deps.updateFields(addr, (r) => ({ agent_seq: r.agent_seq + 1, agent_history: { ...historyOf(r), closes: historyOf(r).closes + 1 } }));
        // The model's words never enter the close reason: bookkeeping reads reasons (they are in agent_last and Telegram).
        const { plain } = proof;
        const exit = deps.finalizeExit({ action: "AGENT_CLOSE", rule: "agent", confirm_ticks: 1, reason: `Position agent: closed at ${plain >= 0 ? "+" : ""}${plain.toFixed(2)}%` });
        line(`${p.pair}: closing at ${pnl.toFixed(2)}% on two agreeing looks — ${clip(d.reason, AGENT_REASON_MAX)} (positionAgentMode=on)`);
        const took = { ms: first.ms + waited(d), calls: 2 }; // both looks decided it
        event({ type: "close", p, held: deps.getRow(addr).hold_mode === true, reason: clip(d.reason, AGENT_REASON_MAX), took });
        return runClose(p, exit, d.decision_id, { llm_took: took });
      }, d.lane === "urgent" ? AGENT_RUNNER.waitUrgentMs : AGENT_RUNNER.waitMs);
      if (!res.ran || refused) return no(refused || res.reason);
      return { accepted: true, executed: true, closed: res.result?.closed === true, ...(res.result?.why ? { not_done_why: clip(res.result.why, 160) } : {}) };
    } finally { busy.delete(addr); }
  }

  /** Never throws, never rejects. */
  async function submit(decision) {
    let res;
    try { res = await decide(decision); } catch (e) { res = { accepted: false, executed: false, why: `runner error: ${clip(e?.message || e, 120)}` }; }
    if (!res.accepted && !["shadow", "second_look_required"].includes(res.why)) line(`${pairOf(decision?.position)}: ${decision?.action ?? "?"} not carried out — ${res.why}`);
    return res;
  }

  return {
    submit, armWindow, finishWindow, withStamp, restamp, watchDeferral,
    /** After a start: the timers of what the rows still carry. */
    resume(rows) {
      for (const row of rows) {
        const w = row.agent_window;
        if (w && w.boot_id !== deps.bootId) deps.updateFields(row.position, (r) => endWindow(r, now())); // an earlier process: the rule confirms again
        else if (w) armWindow(row.position, w.episode, msOf(w.until));
        if (row.agent_deferral) watchDeferral(row.position);
      }
    },
    /** Latched exits that are due or running, to the end (the management cycle calls it before anything else). */
    async runDue(rows) {
      for (const row of rows) {
        if (row.agent_window && now() >= msOf(row.agent_window.until)) void finishWindow(row.position, row.agent_window.episode, { timeout: true });
        else if (row.agent_deferral?.limit_hit_at != null && !due.has(row.position)) { const w = watches.get(row.position) ?? { id: row.agent_deferral.id, since: now(), next: 0 }; unwatch(row.position); void onWatch(row.position, w); }
      }
      // An exit that waits for a re-range of its position needs none of the cycle's flags: not waited for.
      await Promise.all([...due].filter(([addr]) => !reRanging(addr)).map(([, done]) => done));
    },
    /** A closed position's record: tripwire 1. */
    notePerformance(entry) {
      if (!entry?.agent?.deferrals?.length) return;
      const pnl = num(entry.pnl_sol) != null && Number(entry.amount_sol) > 0 ? (Number(entry.pnl_sol) / Number(entry.amount_sol)) * 100 : num(entry.pnl_pct);
      const book = deps.getBook();
      const next = tripwireNext(book.tripwire, entry.agent, pnl, now());
      if (JSON.stringify(next) === JSON.stringify(book.tripwire ?? null)) return;
      deps.saveBook({ ...book, tripwire: next });
      if (next.tripped_at && !book.tripwire?.tripped_at) { line(`stop deferrals switched off: ${next.worse} of ${next.scored} closed worse than the rule would have`); event({ type: "tripwire", book: next }); }
    },
    stopTripped: () => !!deps.getBook().tripwire?.tripped_at,
    resetTripwire() { const { tripwire: _old, ...rest } = deps.getBook(); deps.saveBook(rest); }, // eslint-disable-line no-unused-vars
    closesToday: () => (deps.getBook().closes || []).filter((x) => now() - x < 24 * HOUR).length,
    windowsOpen: () => timers.size,
    watching: () => watches.size,
    /** Scheduler stop: no timer fires any more; what is in the rows is judged by the next poller tick or start. */
    stop() { generation++; for (const addr of [...timers.keys()]) disarm(addr); for (const addr of [...watches.keys()]) unwatch(addr); for (const addr of [...stuck.keys()]) unstick(addr); looks.clear(); },
    forget(addr) { looks.delete(addr); disarm(addr); unwatch(addr); unstick(addr); },
  };
}
