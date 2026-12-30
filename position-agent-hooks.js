/**
 * Position agent: what the poller and the management cycle call (plan 20 phase 2, 2026-12-28).
 *
 * Binds the pure gate (position-agent-gate.js) to the tracked rows and turns readings into triggers for the
 * agent core. Everything here is synchronous, awaits nothing and never throws into its caller: a fault is
 * logged once per 10 minutes and reads as "the rule acts". Without an installed core, or with the mode off,
 * every call returns its input at once and nothing is read, written or logged.
 */
import {
  agentFamilyClass, askQuestion, closeErrorClass, deferralBlocked, deferralReminder, familyLabel, gateVerdict, grantDeferral, openWindow, positionAgentConfig, reRangeRuns, signed, stopDueAt, storedAnswer, AGENT_STUCK_MS,
} from "./position-agent-gate.js";
import { createReadingProof } from "./reading-proof.js";

const RING_MAX = 720; // one hour of 5 s readings
const LAST_READING_MAX_AGE_MS = 20_000;
const EDGE_BINS = 5;
const NOT_READY_MS = 2 * 60_000;
const GRACE_WARN_MIN = 5;
const LIQUIDITY_STEP = 0.15;
/** After a review nobody answered, the management model judges the position's reviews for this long, or until the agent answers again. */
const REVIEW_BACK_MS = 10 * 60_000;
const ERROR_LOG_MS = 10 * 60_000;
const num = (v) => (v == null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));

/**
 * deps: mgmt(), getRow(addr) (read-only), openRows(), updateFields(addr, fn), ensureSeq(addr), levels(row) → { levels, stopLossPct },
 *   stopTripped(), screeningPausesPoller(), graceMinLeft(row), handsOff(row),
 *   unsettled(row) (a half-finished close or an unresolved entry: text or null), bootId, now, log(cat, line),
 *   armWindow(addr, episode, until), watchDeferral(addr) (the runner's own timers), onDeferral(event),
 *   reRange(addr) → { since, endedAt } | null (the bot's own straddle / rebalance of it),
 *   urgentReady() (the model for urgent questions answers now), txActivityAt(addr) (tools/pnl.js positionTxActivityAt)
 */
export function createAgentHooks(deps) {
  const { now = Date.now, log = () => {} } = deps;
  const proof = createReadingProof({ now, txActivityAt: deps.txActivityAt });
  let core = null;
  const mem = new Map(); // position → what the last readings showed (memory only)
  let lastError = 0;

  const guard = (fallback, fn) => {
    try { return fn(); } catch (e) {
      const t = now();
      if (t - lastError > ERROR_LOG_MS) { lastError = t; log("position_agent_warn", `[AGENT] hook failed (${e?.message || e}) — the rules act as usual`); }
      return fallback;
    }
  };
  const cfg = () => positionAgentConfig(deps.mgmt());
  /** Parsed settings while the agent runs, else null. */
  const running = () => { if (!core) return null; const c = cfg(); return c.mode === "off" ? null : c; };
  const memOf = (addr) => { let m = mem.get(addr); if (!m) mem.set(addr, m = { ring: [] }); return m; };
  const urgentAvailable = () => { try { return core.urgentAvailable?.() !== false && deps.urgentReady?.() !== false; } catch { return false; } };
  const mayActOn = (row, c) => !!row && !row.closed && !deps.handsOff(row) && !deps.unsettled?.(row) && (row.hold_mode !== true || c.onHold);

  /** The row's decision counter. Mode shadow writes nothing to a row: a position without one reads 0. */
  const seqOf = (addr) => (cfg().mode === "on" ? deps.ensureSeq(addr) : deps.getRow(addr)?.agent_seq ?? 0);

  const readingOf = (p, trusted) => ({ at: now(), pnl_pct: num(p.pnl_pct), active_bin: num(p.active_bin), bin_step: num(p.bin_step), trusted });
  function context(p, row, extra = {}) {
    const m = memOf(p.position);
    const { levels, stopLossPct } = deps.levels(row);
    const [a, b] = [m.prev, m.last];
    const fall = a && b && b.at > a.at ? (a.pnl_pct - b.pnl_pct) / ((b.at - a.at) / 1000) : 0;
    return {
      bootId: deps.bootId, levels, stopLossPct, urgentAvailable: urgentAvailable(), stopTripped: deps.stopTripped(),
      stopOpenElsewhere: deps.openRows().filter((r) => r.position !== p.position && r.agent_deferral?.class === "stop").length,
      screeningPausesPoller: deps.screeningPausesPoller(), reRanging: reRangeRuns(deps.reRange?.(p.position), now()), lastReading: m.last ?? null, fallPpPerSec: fall, ...extra,
    };
  }

  function trigger(p, kind, extra = {}) {
    const row = deps.getRow(p.position);
    if (!row || row.closed || deps.handsOff(row) || deps.unsettled?.(row)) return;
    const seq = seqOf(p.position);
    const m = memOf(p.position);
    core.notifyAgentTrigger({
      position: p.position, pair: p.pair, pool: p.pool, kind, urgent: false, at: now(), agent_seq: seq, episode: null, exit: null,
      window_until: row.agent_window ? Date.parse(row.agent_window.until) : null,
      reading: m.reading ?? null, detail: null, ...extra,
    });
  }
  const exitInfo = (exit, levels) => ({ action: exit.action, family: exit.family, class: agentFamilyClass(exit.family), rule: exit.rule ?? null, reason: exit.reason, threshold_pct: num(exit.threshold_pnl_pct) ?? num(levels?.[exit.family]) });

  /** Remember a usable reading; the one before it stays available as "the last one". */
  function remember(p, m) {
    const r = { at: now(), pnl_pct: Number(p.pnl_pct), active_bin: num(p.active_bin) };
    if (m.last && m.last.pnl_pct === r.pnl_pct && m.last.active_bin === r.active_bin) return;
    m.prev = m.last ?? null;
    m.last = r;
    m.ring.push(r);
    if (m.ring.length > RING_MAX) m.ring.shift();
  }

  /** Movement and state triggers on one reading. */
  function observe(p, row, c, { ready, suspect }) {
    const m = memOf(p.position);
    const t = now();
    const usable = ready && !suspect && num(p.pnl_pct) != null;
    m.row = p;
    m.rowAt = t;
    m.reading = { at: t, pnl_pct: num(p.pnl_pct), active_bin: num(p.active_bin), lower_bin: num(p.lower_bin), upper_bin: num(p.upper_bin), in_range: p.in_range ?? null, ready, suspect };
    if (!mayActOn(row, c)) { m.seen = null; m.ref = null; return; }
    const fire = (kind, detail = null) => trigger(p, kind, { detail });

    // Facts on the row, compared with the last look at them.
    const seen = {
      op: JSON.stringify([row.instruction ?? null, row.hold_mode === true]), capital: num(row.amount_sol), range: `${row.bin_range?.min}:${row.bin_range?.max}`,
      grace: deps.graceMinLeft(row), tvl: num(row.tvl_floor_exit?.count) ?? 0, liquidity: num(row.tvl_floor_exit?.liquidity?.last_ratio),
      giveback: num(row.hold_giveback_alert_pp) ?? 0,
      flow: [row.flow_guard, row.flow_guard_shadow_state].some((g) => Object.values(g?.streaks || {}).some((s) => (num(s?.count) ?? 0) > 0)),
    };
    const was = m.seen;
    m.seen = seen;
    if (!was) {
      if (row.adopted && t - Date.parse(row.adopted_at) < 10 * 60_000) fire("adopted");
    } else {
      if (seen.op !== was.op) fire("operator_change");
      if (seen.capital !== was.capital) fire("capital_change", { from_sol: was.capital, to_sol: seen.capital });
      if (seen.range !== was.range) fire("rerange");
      if (was.grace > GRACE_WARN_MIN && seen.grace > 0 && seen.grace <= GRACE_WARN_MIN) fire("grace_ending");
      if (was.grace > 0 && !(seen.grace > 0)) fire("grace_end");
      if (seen.tvl > 0 && was.tvl === 0) { m.liqRef = seen.liquidity; fire("tvl_count"); }
      else if (seen.liquidity != null) {
        if (m.liqRef == null) m.liqRef = seen.liquidity;
        else if (m.liqRef - seen.liquidity >= LIQUIDITY_STEP) { m.liqRef = seen.liquidity; fire("tvl_count", { liquidity_left_pct: Math.round(seen.liquidity * 100) }); }
      }
      if (seen.giveback > was.giveback) fire("giveback", { step_pp: seen.giveback });
      if (seen.flow && !was.flow) fire("flow_count");
    }

    if (!usable) { m.notReadySince ??= t; return; }
    const unread = m.notReadySince != null ? t - m.notReadySince : 0;
    m.notReadySince = null;
    if (unread > NOT_READY_MS) fire("valuation_ready", { minutes: Math.round(unread / 60_000) });

    const [bin, lo, hi, step] = [num(p.active_bin), num(p.lower_bin), num(p.upper_bin), num(p.bin_step) ?? 100];
    if (bin != null && lo != null && hi != null) {
      const zone = bin < lo ? "under" : bin > hi ? "over" : Math.min(bin - lo, hi - bin) <= EDGE_BINS ? "edge" : "inside";
      if (m.zone && zone !== m.zone && !(m.zone === "edge" && zone === "inside")) fire("range_edge", { zone });
      m.zone = zone;
    }
    const pnl = Number(p.pnl_pct);
    if (!m.ref) m.ref = { pnl, bin };
    else if (Math.abs(pnl - m.ref.pnl) >= c.movePp) { const d = pnl - m.ref.pnl; m.ref = { pnl, bin }; fire("pnl_move", { move_pp: Math.round(d * 100) / 100 }); }
    else if (bin != null && m.ref.bin != null && (Math.abs(bin - m.ref.bin) * Math.min(1, step / 100)) >= c.moveBins) { const d = bin - m.ref.bin; m.ref = { pnl, bin }; fire("bin_move", { move_bins: d }); }
  }

  /** Applies a gate result's patch and reports an ended deferral. */
  function settle(p, res) {
    if (res.patch) deps.updateFields(p.position, () => res.patch);
    if (res.ended) memOf(p.position).deferral = null;
    if (res.ended) deps.onDeferral({ type: "ended", p, end: res.ended.end, deferral: res.ended.deferral, pnl: res.ended.pnl });
    if (res.ended && res.verdict === "floor-hit") deps.watchDeferral?.(p.position); // due now: the runner sees to it as well
    return res;
  }

  /** A deferral that state.js ended between two readings (HOLD, hands-off, note, capital, range): tell the operator once. */
  function endedElsewhere(p, row, m) {
    const d = m.deferral;
    if (!d || row?.agent_deferral?.id === d.id) return;
    m.deferral = null;
    const end = (row?.agent_history?.deferrals || []).find((x) => x.id === d.id)?.ended_by;
    if (end && end !== "replaced" && end !== "mode_off") deps.onDeferral({ type: "ended", p, end, deferral: d, pnl: null });
  }

  /**
   * One reading of a position, with the exit the rules returned for it (or null). Returns the exit the
   * caller goes on with. A returned exit with `agent_latched: true` was confirmed before: close now.
   */
  function onReading(p, exit, { suspect = false, held = false } = {}) {
    const c = running();
    if (!c) return exit;
    if (held && p.pnl_management_ready === false) { onUnready(p); return exit; } // on HOLD no caller sorts these out
    return guard(exit, () => {
      const row = deps.getRow(p.position);
      const m = memOf(p.position);
      const trusted = p.pnl_management_ready !== false && !suspect && p.pnl_pct_suspicious !== true && !row?.capital_rebase_pending && num(p.pnl_pct) != null;
      let out = exit;
      if (trusted) { m.trustedAt = now(); if (m.failed && exit?.family !== m.failed) m.failed = null; }
      proof.note(p, row);
      endedElsewhere(p, row, m);
      const pending = row && c.mode === "on" ? row.agent_window || row.agent_deferral : null;
      // The bot is re-ranging the position: what is latched waits for the runner, which has the bound. Only an exit
      // that breaks the wait anyway passes (a rule nobody can defer, a stop during a softer wait).
      const reRanging = pending != null && reRangeRuns(deps.reRange?.(p.position), now());
      const cls = agentFamilyClass(exit?.family);
      const breaks = exit != null && ((cls === null && exit.family !== "harvest") || (cls === "stop" && pending?.class === "soft"));
      if (reRanging && (row.agent_window ? now() >= Date.parse(row.agent_window.until) : !trusted || row.agent_deferral.limit_hit_at != null)) out = breaks ? exit : null;
      else if (pending) {
        const res = settle(p, gateVerdict(row, exit, readingOf(p, trusted), c, now(), context(p, row)));
        if (res.verdict === "wait" || res.verdict === "defer-active") out = null;
        else if (res.verdict === "expired" || res.verdict === "floor-hit") {
          if (reRanging && res.verdict === "floor-hit") out = breaks ? exit : null; // due from now on: settle() handed it to the runner
          else { out = res.exit; log("position_agent", `[AGENT_DEFER] ${p.pair}: closing — ${res.exit.reason}`); }
        }
        else out = res.exit ?? null;
      }
      observe(p, deps.getRow(p.position), c, { ready: p.pnl_management_ready !== false, suspect: !trusted && p.pnl_management_ready !== false });
      if (trusted) remember(p, m);
      m.deferral = deps.getRow(p.position)?.agent_deferral ?? null;
      if (c.mode === "on" && !out?.agent_latched) remind(p, c);
      if (held) holdRule(p, c);
      return out;
    });
  }

  /** A reading no rule may use. */
  function onUnready(p) {
    const c = running();
    if (c) guard(null, () => { proof.note(p, deps.getRow(p.position)); observe(p, deps.getRow(p.position), c, { ready: false, suspect: false }); });
  }

  function remind(p, c) {
    const row = deps.getRow(p.position);
    const due = row?.agent_deferral ? deferralReminder(row, readingOf(p, true), now()) : null;
    if (!due) return;
    deps.updateFields(p.position, () => due.patch);
    const d = row.agent_deferral;
    const again = deferralBlocked(row, d.family, c, { ...context(p, row), now: now() }) == null;
    trigger(p, "deferral_ending", { urgent: true, detail: { due: due.kind }, ...(again ? { episode: `defer:${d.id}`, exit: exitInfo(d.exit, deps.levels(row).levels) } : {}) });
  }

  /** A HOLD rule's own proof started: ask now, the answer is used when the proof completes. */
  function holdRule(p, c) {
    const row = deps.getRow(p.position);
    if (!mayActOn(row, c)) return;
    const m = memOf(p.position);
    const st = [["take_profit", "HOLD_TAKE_PROFIT", row.hold_take_profit?.streak], ["hold_limit", "HOLD_THIN_LIMIT", row.hold_thin_limit?.streak]].find(([, , s]) => s?.first_at && (num(s.count) ?? 1) > 0);
    if (!st) { m.holdEpisode = null; return; }
    const [family, action, streak] = st;
    const episode = `hold:${family}:${streak.first_at}`;
    m.holdEpisode = episode;
    ask(p, { action, family, rule: family, reason: `${familyLabel(family)} on HOLD is being confirmed` }, episode, c, "hold_rule");
  }

  function ask(p, exit, episode, c, kind = "rule_breach") {
    const row = deps.getRow(p.position);
    if (!mayActOn(row, c) || !urgentAvailable() || mem.get(p.position)?.failed === exit.family) return false;
    seqOf(p.position);
    const live = deps.getRow(p.position);
    const ctx = context(p, live);
    const patch = askQuestion(live, exit, episode, c, now(), ctx);
    const m = memOf(p.position);
    if (!patch || m.askedEpisode === episode) return false;
    m.askedEpisode = episode;
    if (c.mode === "on") deps.updateFields(p.position, () => patch);
    trigger(p, kind, { urgent: true, episode, exit: exitInfo(exit, ctx.levels) });
    return true;
  }

  const episodeOf = (exit, startedAt) => `${exit.family}:${startedAt}`;
  /** The poller registered a rule's signal: ask at the first breach. */
  function onSignal(p, exit, registration) {
    const c = running();
    if (!c || !exit || exit.agent_latched || registration?.count !== 1 || registration.stale || !registration.started_at) return;
    guard(null, () => ask(p, exit, episodeOf(exit, registration.started_at), c));
  }

  /**
   * A rule's exit is confirmed and about to close. "wait" = not now (a window opened or a deferral was
   * granted); "act" = close as usual. `window: false` = only an answer that is already there counts.
   */
  function onConfirmed(p, exit, { startedAt = null, exitContext = null, window = true, held = false } = {}) {
    const c = running();
    if (!c || c.mode !== "on" || !exit || exit.agent_latched || !agentFamilyClass(exit.family)) return "act";
    return guard("act", () => {
      let row = deps.getRow(p.position);
      if (!mayActOn(row, c) || mem.get(p.position)?.failed === exit.family) return "act"; // a close that failed is tried again without a new wait
      const t = now();
      const q = row.agent_question;
      const episode = held ? memOf(p.position).holdEpisode : startedAt ? episodeOf(exit, startedAt) : q?.family === exit.family && t - Date.parse(q.asked_at) < 180_000 ? q.episode : `${exit.family}:cycle:${t}`;
      if (!episode) return "act";
      const reading = readingOf(p, p.pnl_management_ready !== false && p.pnl_pct_suspicious !== true);
      const ctx = context(p, row, { episode, exitContext });
      const answer = storedAnswer(row, episode, t);
      if (answer?.action === "act") { deps.updateFields(p.position, () => ({ agent_question: undefined })); return "act"; }
      if (answer) {
        const g = grantDeferral(row, { family: exit.family, exit, exitContext }, answer, reading, c, t, ctx);
        deps.updateFields(p.position, () => (g.granted ? g.patch : { agent_question: undefined }));
        if (!g.granted) { log("position_agent", `[AGENT_DEFER] ${p.pair}: ${familyLabel(exit.family)} not deferred — ${g.why}`); return "act"; }
        memOf(p.position).deferral = g.deferral;
        deps.watchDeferral?.(p.position);
        const { waited } = memOf(p.position);
        deps.onDeferral({ type: "granted", p, deferral: g.deferral, clamped: g.clamped, ...(waited?.id === g.deferral.decision_id ? { took: { ms: waited.ms, calls: 1 } } : {}) });
        return "wait";
      }
      if (!window || held) return "act";
      const w = openWindow(row, exit, reading, c, t, ctx);
      if (!w.opened) return "act";
      deps.ensureSeq(p.position);
      deps.updateFields(p.position, () => w.patch);
      row = deps.getRow(p.position);
      deps.armWindow(p.position, episode, w.until);
      log("position_agent", `[AGENT_DEFER] ${p.pair}: ${familyLabel(exit.family)} confirmed at ${signed(p.pnl_pct)}% — waiting ≤ ${Math.round((w.until - t) / 1000)} s for the position agent`);
      if (!ask(p, exit, episode, c)) trigger(p, "window_open", { urgent: true, episode, window_until: w.until, exit: exitInfo(exit, ctx.levels) });
      return "wait";
    });
  }

  return {
    install(c) { core = c && typeof c.notifyAgentTrigger === "function" ? c : null; },
    installed: () => core != null,
    core: () => core,
    running: () => running() != null,
    /** Mode "on" with a core: a rule's exit may still be deferred. */
    gates: () => running()?.mode === "on",
    onReading, onUnready, onSignal, onConfirmed,
    /**
     * True when the review was handed to the agent and the cycle must not ask its own model: one model per review
     * and cycle. Mode "on" only, and only while the core takes questions. A review the agent did not answer by the
     * next one (error, late, unusable, dropped, still waiting) goes to the management model, and so do the ones
     * after it until the agent has given a valid answer about this position again, or for REVIEW_BACK_MS.
     */
    takesReview(p, detail) {
      const c = running();
      if (!c || c.mode !== "on") return false;
      return guard(false, () => {
        if (!mayActOn(deps.getRow(p.position), c)) return false;
        const m = memOf(p.position), t = now(), last = core.lastAnswer?.(p.position) ?? null;
        const r = m.review;
        if (r?.handedAt != null && !(last?.lookAskedAt >= r.handedAt)) m.review = { failedAt: t };
        const failed = m.review?.failedAt;
        const waits = failed != null && !(last?.at > failed) && t - failed < REVIEW_BACK_MS;
        if (waits || core.urgentAvailable?.() === false) { core.withdrawReview?.(p.position); return false; }
        m.review = { handedAt: t };
        trigger(p, "review", { detail });
        return true;
      });
    },
    /** Latest usable reading for a grant, else null. */
    freshReading(addr) {
      const m = mem.get(addr);
      if (!m?.last || now() - m.rowAt > LAST_READING_MAX_AGE_MS || !m.reading?.ready || m.reading.suspect) return null;
      return { ...m.last, bin_step: num(m.row?.bin_step), trusted: true, at: m.rowAt };
    },
    lastRow: (addr) => (mem.get(addr)?.row ? { row: mem.get(addr).row, at: mem.get(addr).rowAt, reading: mem.get(addr).reading } : null),
    ring: (addr, n = 60) => (mem.get(addr)?.ring ?? []).slice(-Math.max(1, n)).map((r) => ({ ...r })),
    context: (addr, row) => context({ position: addr }, row),
    /** Time of the last trusted reading, or null. */
    trustedAt: (addr) => mem.get(addr)?.trustedAt ?? null,
    /** reading-proof.js on a reading (default: the last one seen). `note` first when it is a read of the runner's own. */
    proof(addr, p = null, { note = false } = {}) {
      const row = deps.getRow(addr);
      if (note) proof.note(p, row);
      return proof.check(p ?? mem.get(addr)?.row ?? null, row);
    },
    /** A rule's close was sent and did not close the position: no further question or wait for that rule until it lets go. */
    closeFailed(addr, family, error = "") {
      if (running()?.mode !== "on" || !agentFamilyClass(family)) return;
      Object.assign(memOf(addr), { failed: family, closeError: closeErrorClass(error) });
    },
    /** The kind of the last error of a rule's close on this position, or null. */
    closeError: (addr) => mem.get(addr)?.closeError ?? null,
    /**
     * A stop waits for the agent (a window or a deferral) on some position. Mode "on" only. A close that was due
     * AGENT_STUCK_MS ago and still did not complete counts only with `stuck` (skims): it is tried on, but must
     * not hold back the bot.
     */
    stopPending: ({ stuck = false } = {}) => guard(false, () => running()?.mode === "on" && deps.openRows().some((r) => (r.agent_window?.class === "stop" || r.agent_deferral?.class === "stop")
      && (stuck || !(now() - (stopDueAt(r, now()) ?? now()) >= AGENT_STUCK_MS)))),
    /** The agent looked at the position: movement counts from here. */
    looked(addr) { const m = mem.get(addr); if (m?.last) m.ref = { pnl: m.last.pnl_pct, bin: m.last.active_bin }; },
    /** The runner granted a deferral between two readings. */
    /** What the model took for an answer that is stored until the rule confirms: for the message only, lost on a restart. */
    noteWait(addr, id, ms) { memOf(addr).waited = { id: String(id), ms }; },
    noteDeferral(addr, deferral) { memOf(addr).deferral = deferral; },
    forget: (addr) => { mem.delete(addr); proof.forget(addr); },
  };
}
