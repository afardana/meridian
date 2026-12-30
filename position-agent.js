/**
 * The position agent's core (plan 20, C.1–C.10): which open position is looked at when, one model
 * question at a time per position, and what happens with the answer. It decides nothing by itself
 * and executes nothing: the gate / runner (position-agent-gate.js, close-runner.js) checks every
 * decision again, and with no answer — slow, unusable, provider down, queue full, restart — the
 * fixed rules act exactly as without the agent.
 *
 *   notifyAgentTrigger   synchronous, never throws: notes the trigger, a zero-delay timer does the rest
 *   urgent lane          a rule was breached: at once, no queue behind standard looks; replaces a
 *                        running standard look of the same position; an answer after its deadline
 *                        (the open window minus a margin) is dropped and journalled
 *   standard lane        events (3 s debounce, triggers merged) and the heartbeat
 *   discretionary close  needs a second, separate look 45–90 s later on a fresh reading
 *
 * Mode shadow: asks and journals, submits nothing. All I/O arrives through position-agent-ports.js.
 */
import { randomUUID } from "node:crypto";
import { createAgentPorts, contextInputs, deferBounds, promptLimits, publicProvider, toDecision, toMs } from "./position-agent-ports.js";
import { buildStandardQuestion, buildUrgentQuestion } from "./position-agent-context.js";
import { parseAgentAnswer } from "./position-agent-schema.js";
import { summarizeCandles } from "./straddle-decision.js";
import { untrustedText } from "./untrusted-text.js";
import { createAgentDecisionStore } from "./db/agent-decision-store.js";

export const AGENT_TIMING = Object.freeze({
  heartbeatScanMs: 30_000,
  debounceMs: 3_000,
  standardCooldownMs: 3 * 60_000,   // between two standard looks at one position
  standardBudgetMs: 20_000,         // whole look, candles included
  gatherMs: 4_000,
  windowMarginMs: 500,              // an urgent answer must be in this long before the window ends
  confirmMinMs: 5_000,              // a rule confirms at the earliest on the next poller tick
  noWindowBudgetMs: 20_000,         // HOLD rules and ending deferrals: there is no window to meet
  minAskMs: 1_000,                  // less time than this left: not asked
  secondLookMinMs: 45_000, secondLookMaxMs: 90_000, secondLookSpreadMs: 15_000,
  providerPauseMs: 2 * 60_000,
  selfPauseMs: 10 * 60_000,
  rateWindowMs: 10 * 60_000,
});
export const AGENT_LIMITS = Object.freeze({
  questions: 30,          // standard looks stop at this many questions (all lanes) in 10 min
  questionsUrgent: 60,    // urgent ones only at this many
  urgentPerPosition: 12,  // in 10 min
  unusableInARow: 5,
  failuresInARow: 3,      // standard questions without an answer
  reservedForUrgent: 2,   // of positionAgentMaxConcurrent
});

const URGENT = new Set(["rule_breach", "window_open", "deferral_ending", "hold_rule"]);
// Standard triggers that go to the front of the queue; the first two also skip the cooldown.
const PRIORITY = { deferral_ending: 3, hold_rule: 3, tvl_count: 2, operator_change: 1, review: 1 };
const STANDARD = new Set(["tvl_count", "pnl_move", "bin_move", "range_edge", "grace_ending", "grace_end", "giveback", "flow_count", "adopted", "rerange", "capital_change", "valuation_ready", "operator_change", "review", "heartbeat"]);
const LATE = /no time left|too late|timed? ?out|deadline|aborted/i;
const DAY_MS = 86_400_000;

/** Has the position moved enough since `look`? No earlier look = yes. Pure. */
export function movedSince(look, reading, cfg) {
  if (!look) return true;
  const pnl = Number(reading?.pnl_pct), bin = Number(reading?.active_bin);
  if (reading?.pnl_pct != null && look.pnl != null && Math.abs(pnl - look.pnl) >= cfg.movePp) return true;
  // moveBins counts bins of a bin step 100 pool (about 1 % of price each).
  const scale = Number(look.binStep) > 0 ? Number(look.binStep) / 100 : 1;
  return reading?.active_bin != null && look.bin != null && Math.abs(bin - look.bin) * scale >= cfg.moveBins;
}

export function createPositionAgent(deps = {}) {
  const ports = createAgentPorts(deps);
  const store = deps.store ?? createAgentDecisionStore({ log: (c, t) => ports.log(t) });
  const random = deps.random ?? Math.random;
  const T = { ...AGENT_TIMING, ...(deps.timing ?? {}) };
  const { now } = ports;

  let running = false;
  let pausedUntil = 0, pauseWhy = null;
  let unusable = 0, failures = 0;
  let outstanding = 0, outstandingStandard = 0, generation = 0; // a call that outlives stop() frees no slot of the next run
  let heartbeatTimer = null, wakeTimer = null, wakeAt = Infinity;
  let asked = [];                    // times of all questions, rate window
  let day = [];                      // { at, lane, ms, outcome, action, accepted }, 24 h
  const states = new Map();          // position → state
  const timers = new Set();          // every one-shot timer, so stop() leaves none

  // ── Small tools ──
  const later = (ms, fn) => {
    const t = setTimeout(() => { timers.delete(t); fn(); }, Math.max(0, ms));
    t.unref?.();
    timers.add(t);
    return t;
  };
  const cancelTimer = (t) => { if (t) { clearTimeout(t); timers.delete(t); } };
  const stateOf = (addr) => {
    let s = states.get(addr);
    if (!s) states.set(addr, s = { addr, seenAt: now(), urgent: null, standard: null, second: null, inflight: null, look: null, lastStandardAt: null, noCloseUntilMove: null, episodes: [], urgentTimes: [], recent: [] });
    return s;
  };
  const isPaused = () => now() < pausedUntil;
  const active = (cfg = ports.config()) => running && (cfg.mode === "on" || cfg.mode === "shadow") && !ports.isDraining();
  const nameOf = (s, view) => untrustedText(view?.reading?.pair ?? view?.row?.pool_name ?? s.pair, 24) ?? s.addr.slice(0, 8);

  function pause(ms, why, alert = null) {
    pausedUntil = Math.max(pausedUntil, now() + ms); pauseWhy = why;
    for (const s of states.values()) { s.urgent = s.standard = s.second = null; }
    ports.log(`[AGENT] no questions for ${Math.round(ms / 60_000)} min (${why}) — the fixed rules act as usual`);
    if (alert) ports.notify(alert);
  }

  function dropAll() {
    for (const s of states.values()) { s.urgent = s.standard = s.second = null; s.inflight?.cancel("stopped"); }
  }

  /** One timer for the next thing that is due. */
  function wake(at) {
    if (!running) return;
    if (at >= wakeAt) {
      if (wakeAt > now()) return;
      at = wakeAt; // overdue (the clock was moved forward): set again, for now
    }
    cancelTimer(wakeTimer);
    wakeAt = at;
    wakeTimer = later(at - now(), () => { wakeTimer = null; wakeAt = Infinity; try { pump(); } catch (e) { ports.log(`[AGENT] scheduler: ${untrustedText(e?.message, 120)}`); } });
  }

  // ── Triggers ──
  function queueStandard(s, kind) {
    const t = now();
    const prio = PRIORITY[kind] ?? 0;
    const cooled = prio >= 3 || s.lastStandardAt == null ? t : s.lastStandardAt + T.standardCooldownMs;
    const due = Math.max(cooled, kind === "heartbeat" || prio >= 3 ? t : t + T.debounceMs);
    const q = s.standard ??= { kinds: new Set(), prio: 0, due: Infinity };
    q.kinds.add(kind); q.prio = Math.max(q.prio, prio); q.due = Math.min(q.due, due);
    wake(q.due);
  }

  function queueUrgent(s, trigger, cfg) {
    const t = now();
    const { kind, episode } = trigger;
    const until = toMs(trigger.window_until);
    const windowMs = trigger.exit.class === "stop" ? cfg.stopWindowMs : cfg.softWindowMs;
    const deadline = until != null ? until - T.windowMarginMs
      : t + (kind === "rule_breach" ? T.confirmMinMs + (Number(windowMs) || 0) - T.windowMarginMs : T.noWindowBudgetMs);
    const key = `${kind === "window_open" ? "rule_breach" : kind}:${episode}`;
    // The rule confirmed while its question is queued or running: only the deadline gets sharper.
    if (s.urgent?.key === key) { s.urgent.deadline = Math.min(s.urgent.deadline, deadline); return; }
    if (s.inflight?.key === key) { if (until != null) s.inflight.shorten(deadline); return; }
    if (s.episodes.includes(key)) return; // one question per breach
    s.urgent = { key, trigger, deadline, at: t };
    s.second = null; // a breach replaces a pending second look
    if (s.inflight) s.inflight.cancel("superseded by an urgent question");
    wake(t);
  }

  function notifyAgentTrigger(trigger) {
    try {
      const { position: addr, kind } = trigger ?? {};
      if (typeof addr !== "string" || !addr || !(URGENT.has(kind) || STANDARD.has(kind))) return;
      const cfg = ports.config();
      if (!active(cfg) || isPaused()) return;
      const s = stateOf(addr);
      if (trigger.pair) s.pair = trigger.pair;
      if (URGENT.has(kind)) {
        if (trigger.exit?.family && trigger.exit?.class && trigger.episode != null) return queueUrgent(s, trigger, cfg);
        if (kind === "rule_breach" || kind === "window_open") return; // not a deferrable breach
        return queueStandard(s, kind);
      }
      if (kind === "pnl_move" || kind === "bin_move" || kind === "range_edge") {
        const crossed = kind === "range_edge" && s.look?.inRange != null && trigger.reading?.in_range != null && trigger.reading.in_range !== s.look.inRange;
        if (!crossed && !movedSince(s.look, trigger.reading, cfg)) return;
      }
      queueStandard(s, kind);
    } catch (e) { ports.log(`[AGENT] trigger ignored: ${untrustedText(e?.message, 120)}`); }
  }

  function heartbeat() {
    try {
      const cfg = ports.config();
      const list = ports.positions();
      if (!list) return;
      const open = new Set(list.map((p) => p.position));
      for (const [addr, s] of states) if (!open.has(addr) && !s.inflight) states.delete(addr);
      if (!active(cfg) || isPaused()) return;
      for (const p of list) {
        const s = stateOf(p.position);
        s.pair = p.pair ?? s.pair; s.capital = Number(p.capital_sol) || 0;
        if (!(cfg.heartbeatMin > 0)) continue;
        if (p.hands_off || p.blocked || (p.held && cfg.onHold === false) || s.standard || s.inflight || s.second) continue;
        if (now() - (s.look?.at ?? s.seenAt) >= cfg.heartbeatMin * 60_000) queueStandard(s, "heartbeat");
      }
    } catch (e) { ports.log(`[AGENT] heartbeat: ${untrustedText(e?.message, 120)}`); }
  }

  // ── The queue ──
  function pump() {
    const cfg = ports.config();
    if (!active(cfg)) { dropAll(); return; }
    if (isPaused()) return;
    const t = now();
    asked = asked.filter((x) => t - x < T.rateWindowMs);
    const max = Math.max(1, Number(cfg.maxConcurrent) || 1);
    const maxStandard = Math.max(1, max - AGENT_LIMITS.reservedForUrgent);

    for (const s of [...states.values()].filter((x) => x.urgent).sort((a, b) => a.urgent.deadline - b.urgent.deadline)) {
      const u = s.urgent;
      s.urgentTimes = s.urgentTimes.filter((x) => t - x < T.rateWindowMs);
      const refused = u.deadline - t < T.minAskMs ? "no time left before it was asked"
        : asked.length >= AGENT_LIMITS.questionsUrgent || s.urgentTimes.length >= AGENT_LIMITS.urgentPerPosition ? "question limit" : null;
      if (refused) { s.urgent = null; note(s, { lane: "urgent", kinds: [u.trigger.kind], family: u.trigger.exit.family, episode: u.trigger.episode, askedAt: null, why: refused, outcome: "not_asked" }); continue; }
      if (outstanding >= Math.max(2, max)) { wake(u.deadline); continue; } // retried when a call ends
      s.urgent = null;
      s.urgentTimes.push(t);
      s.episodes = [...s.episodes, u.key].slice(-20);
      start(s, "urgent", cfg, (q) => askUrgent(s, q, u, cfg), { key: u.key, deadline: u.deadline });
    }

    const ready = [];
    for (const s of states.values()) {
      if (s.urgent || s.inflight) continue;
      if (s.second) {
        if (t > s.second.notAfter - T.minAskMs) { s.second = null; ports.log(`[AGENT] ${nameOf(s)}: the second look was not possible in time — no close`); }
        else if (t >= s.second.due) ready.push(s);
        else { wake(s.second.due); continue; }
      }
      if (!s.second && s.standard) { if (t >= s.standard.due) ready.push(s); else wake(s.standard.due); }
    }
    ready.sort((a, b) => (b.second ? 9 : b.standard.prio) - (a.second ? 9 : a.standard.prio) || (b.capital || 0) - (a.capital || 0));
    for (const s of ready) {
      if (outstanding >= max || outstandingStandard >= maxStandard) break; // pumped again when a call ends
      if (asked.length >= AGENT_LIMITS.questions) { wake(asked[0] + T.rateWindowMs); break; }
      const second = s.second, std = s.standard;
      if (second) s.second = null; else s.standard = null;
      start(s, "standard", cfg, (q) => askStandard(s, q, second ? ["scheduled"] : [...std.kinds], second, cfg), { kinds: second ? [] : [...std.kinds], deadline: Math.min(t + T.standardBudgetMs, second ? second.notAfter - T.windowMarginMs : Infinity) });
    }
  }

  /**
   * One running question: a cancel switch, a deadline that can only move closer, and its slot. The
   * slot is taken here, before anything is awaited, and held until the model call really ends — at
   * most until the question's own deadline.
   */
  function start(s, lane, cfg, work, { key = null, kinds = [], deadline }) {
    let end, timer, held = true;
    const mine = generation, startedAt = now();
    const q = { lane, key, kinds, mode: cfg.mode, stopped: null, deadline, sent: false, abort: new AbortController() };
    const ended = new Promise((resolve) => { end = resolve; });
    const arm = () => { cancelTimer(timer); timer = later(q.deadline - now(), () => { q.cancel("late"); q.release(); }); };
    outstanding++; if (lane === "standard") outstandingStandard++;
    asked.push(startedAt);
    q.release = () => {
      if (!held || mine !== generation) return;
      held = false;
      cancelTimer(timer);
      outstanding--; if (lane === "standard") outstandingStandard--;
      if (!q.sent) { const i = asked.indexOf(startedAt); if (i >= 0) asked.splice(i, 1); } // never became a question
      wake(now());
    };
    q.cancel = (why) => { if (q.stopped) return; q.stopped = why; q.abort.abort(why); if (s.inflight === q) s.inflight = null; end({ stopped: why }); };
    q.shorten = (at) => { if (!q.stopped && at < q.deadline) { q.deadline = at; arm(); } };
    q.race = (p) => Promise.race([Promise.resolve(p).then((value) => ({ value }), (error) => ({ error })), ended]);
    s.inflight = q;
    arm();
    Promise.resolve().then(() => work(q))
      .catch((e) => ports.log(`[AGENT] ${nameOf(s)}: question failed (${untrustedText(e?.message, 120)})`))
      .finally(() => { q.stopped ??= "done"; if (s.inflight === q) s.inflight = null; if (!q.sent) q.release(); wake(now()); });
  }

  function send(q, question) {
    q.sent = true;
    const timeoutMs = Math.max(1, q.deadline - now());
    const call = ports.ask({
      system: question.system, user: question.user, role: "MANAGER", label: `position_agent_${q.lane}`, timeoutMs, budgetMs: timeoutMs,
      maxTokens: q.lane === "urgent" ? 300 : 500, effort: q.lane === "urgent" ? "none" : "low", urgent: q.lane === "urgent", noCache: true, signal: q.abort.signal,
    });
    call.then(q.release, q.release);
    return q.race(call);
  }

  // ── The two questions ──
  /** Why this position is not to be looked at at all, or null. */
  function notNow(view, cfg) {
    if (!view) return "closed";
    if (view.hands_off) return "hands-off";
    if (view.blocked) return view.blocked; // half-finished close, unresolved entry
    if (view.held && cfg.onHold === false) return "on HOLD (positionAgentOnHold=false)";
    if (view.ready !== true || view.suspect === true || view.reading?.pnl_pct == null) return "no usable reading";
    return null;
  }

  async function askUrgent(s, q, u, cfg) {
    const { trigger } = u;
    const view = ports.view(s.addr);
    if (notNow(view, cfg)) return;
    const bounds = deferBounds(view, trigger.exit, cfg);
    if (!bounds) return; // nothing could be granted: the rule acts
    const c = contextInputs(view);
    const askedAt = now();
    const question = buildUrgentQuestion({
      p: c.p, tracked: c.tracked, flow: c.flow, deferral: trigger.kind === "deferral_ending" ? c.deferral ?? {} : null,
      breach: { family: trigger.exit.family, class: trigger.exit.class, threshold: trigger.exit.threshold_pct }, bounds,
      readings: ports.readings(s.addr, 120), limits: promptLimits(cfg), answerWithinMs: q.deadline - askedAt, nonce: randomUUID(), now: askedAt,
    });
    const base = { lane: "urgent", kinds: [trigger.kind], family: trigger.exit.family, episode: trigger.episode, askedAt, view, question, cfg };
    const got = await answerOf(s, q, question, bounds, base);
    if (got) await submit(s, q, { ...base, ...got, trigger });
  }

  async function gather(view) {
    const pool = view.reading?.pool ?? view.row?.pool;
    if (!pool) return {};
    const one = async (timeframe, limit) => {
      let timer;
      const late = new Promise((resolve) => { timer = later(T.gatherMs, () => resolve(null)); });
      try { return await Promise.race([ports.candles(pool, { timeframe, limit }).catch(() => null), late]); } finally { cancelTimer(timer); }
    };
    const [a, b, c] = await Promise.all([one("5m", 12), one("15m", 8), one("1h", 24)]);
    return { candles: { "5m": a, "15m": b, "1h": c } };
  }

  async function askStandard(s, q, kinds, second, cfg) {
    // A second look waits (inside its time) for a usable reading the first look did not have.
    const waitForReading = () => { if (second) s.second = { ...second, due: now() + 5_000 }; };
    if (notNow(ports.view(s.addr), cfg)) return waitForReading();
    const parts = await q.race(gather(ports.view(s.addr)));
    if (parts.stopped) return;
    const view = ports.view(s.addr); // the figures shown and the sequence number belong to one moment
    if (notNow(view, cfg) || (second && !(toMs(view.reading_at) > second.readingAt))) return waitForReading();
    const c = contextInputs(view);
    const blocked = s.noCloseUntilMove && !movedSince(s.noCloseUntilMove, view.reading, cfg);
    if (!blocked) s.noCloseUntilMove = null;
    // Without a proven reading (reading-proof.js) the runner refuses both: they are not offered either.
    const proven = view.proof?.ok === true;
    const allowed = ["hold", ...(proven && !blocked ? ["close"] : []), ...(proven && view.claim_worth_it === true ? ["claim"] : []), "note"];
    const askedAt = now();
    const question = buildStandardQuestion({
      p: c.p, tracked: c.tracked, triggers: kinds, allowed, readings: ports.readings(s.addr, 400), limits: promptLimits(cfg), nonce: randomUUID(), now: askedAt,
      ctx: { proof: c.proof, rules: c.rules, graceMinLeft: c.graceMinLeft, pool: c.pool, closes: c.closes, flow: c.flow, deferral: c.deferral, candles: summarize(parts.value?.candles), decisions: second ? [] : s.recent },
    });
    s.lastStandardAt = askedAt;
    const base = { lane: "standard", kinds, family: null, episode: null, askedAt, view, question, cfg, look: second ? 2 : 1 };
    const got = await answerOf(s, q, question, { allowed }, base);
    if (!got) return;
    const { reading } = view;
    s.look = { at: askedAt, pnl: Number(reading.pnl_pct), bin: reading.active_bin ?? null, binStep: reading.bin_step ?? view.row?.bin_step ?? null, inRange: reading.in_range ?? null };
    const res = await submit(s, q, { ...base, ...got });
    if (!res) return;
    if (second) {
      if (got.answer.action !== "close") {
        s.noCloseUntilMove = s.look; // a heartbeat must not ask until it hears "close"
        ports.log(`[AGENT] ${nameOf(s, view)}: the second look did not confirm the close — held until the position moves`);
      }
    } else if (got.answer.action === "close" && (res.why === "second_look_required" || cfg.mode === "shadow")) {
      const from = toMs(res.retry?.not_before) ?? got.answeredAt + T.secondLookMinMs;
      const to = toMs(res.retry?.not_after) ?? got.answeredAt + T.secondLookMaxMs;
      s.second = { due: from + Math.round(random() * Math.min(T.secondLookSpreadMs, Math.max(0, (to - from) / 3))), notAfter: to, readingAt: toMs(view.reading_at) ?? askedAt };
      wake(s.second.due);
    }
  }

  // ── Answers ──
  /** Ask and read the answer. → { answer, answeredAt, model, provider } or null (journalled here). */
  async function answerOf(s, q, question, bounds, base) {
    const r = await send(q, question);
    const answeredAt = now();
    if (r.stopped || r.error) {
      const late = r.stopped === "late" || (r.error && LATE.test(String(r.error?.message)));
      const why = r.stopped ? (late ? "late" : r.stopped) : late ? "late" : "no provider answered";
      note(s, { ...base, answeredAt, why, outcome: late ? "late" : r.stopped ? "dropped" : "failed" });
      if (r.error && !late) { failures = 0; pause(T.providerPauseMs, "no model provider answered"); }
      else if (late && q.lane === "standard" && ++failures >= AGENT_LIMITS.failuresInARow) { failures = 0; pause(T.providerPauseMs, `${AGENT_LIMITS.failuresInARow} questions in a row without an answer in time`); }
      return null;
    }
    failures = 0;
    const who = publicProvider(r.value?.model);
    const parsed = parseAgentAnswer(r.value?.text, bounds);
    if (!parsed.ok) {
      note(s, { ...base, answeredAt, ...who, why: parsed.why, outcome: "unusable" });
      if (++unusable >= AGENT_LIMITS.unusableInARow) {
        unusable = 0;
        pause(T.selfPauseMs, `${AGENT_LIMITS.unusableInARow} unusable answers in a row`, `Position agent paused for ${Math.round(T.selfPauseMs / 60_000)} min: ${AGENT_LIMITS.unusableInARow} unusable answers in a row (last: ${parsed.why}). The fixed rules act as usual.`);
      }
      return null;
    }
    unusable = 0;
    return { answer: parsed.answer, answeredAt, ...who };
  }

  /** Hand the decision over (mode on) and journal it. → the runner's result, or null when it was dropped. */
  async function submit(s, q, d) {
    const cfg = ports.config();
    const dropped = q.stopped ? q.stopped : !active(cfg) ? "agent off or shutting down" : cfg.mode !== q.mode ? "mode changed" : null;
    if (dropped) { note(s, { ...d, why: dropped, outcome: "dropped" }); return null; }
    s.answered = { at: now(), lookAskedAt: d.lane === "standard" ? d.askedAt : s.answered?.lookAskedAt ?? null };
    const id = `pa-${randomUUID()}`;
    const res = cfg.mode === "shadow" ? { accepted: false, why: "shadow" }
      : await ports.submit(toDecision({ id, position: s.addr, view: d.view, answer: d.answer, lane: d.lane, trigger: d.trigger, model: d.model, askedAt: d.askedAt, answeredAt: d.answeredAt, look: d.look }));
    note(s, { ...d, id, accepted: res.accepted === true, executed: res.executed === true, closed: res.closed === true, clamped: res.clamped ?? d.answer.clamped, why: res.accepted ? res.not_done_why ?? null : res.why ?? "refused", outcome: "answered" });
    return res;
  }

  /** Journal one question, the 24 h figures and the log line. Never throws. */
  function note(s, d) {
    try {
      const at = d.askedAt ?? now();
      const { view, question, answer = null } = d;
      const reading = view?.reading ?? {};
      const usable = d.outcome === "answered";
      const latency = d.askedAt != null && d.answeredAt != null ? d.answeredAt - d.askedAt : null;
      const row = {
        decision_id: d.id ?? `pa-${randomUUID()}`, position_address: s.addr, pool_address: reading.pool ?? view?.row?.pool ?? null, pair: untrustedText(reading.pair ?? view?.row?.pool_name ?? s.pair, 40),
        mode: d.cfg?.mode ?? ports.config().mode, lane: d.lane, urgent: d.lane === "urgent", trigger_kind: d.kinds.join(","), episode: d.episode == null ? null : untrustedText(d.episode, 80), look: d.look ?? null,
        asked_at: new Date(at).toISOString(), answered_at: d.answeredAt == null ? null : new Date(d.answeredAt).toISOString(), latency_ms: latency,
        provider: d.provider ?? null, model: d.model ?? null, outcome: d.outcome, action: answer?.action ?? null, family: d.family ?? null,
        minutes: answer?.minutes ?? null, floor_pnl_pct: answer?.floor_pnl_pct ?? null, clamped: d.clamped == null ? null : untrustedText(typeof d.clamped === "string" ? d.clamped : JSON.stringify(d.clamped), 200), reason: answer?.reason ?? null, confidence: answer?.confidence ?? null,
        accepted: d.accepted === true, executed: d.executed === true, why_not: d.why == null ? null : untrustedText(d.why, 160),
        pnl_pct_at_ask: reading.pnl_pct ?? null, active_bin: reading.active_bin ?? null, agent_seq: view?.agent_seq ?? null,
        context_hash: question?.hash ?? null, context_chars: question?.chars ?? null, context: d.cfg?.storeContext === true && question ? question.user : null,
      };
      store.insert(row);
      try { deps.onDecision?.({ ...row, closed: d.closed === true }, view?.row?.instruction ?? null); } catch { /* record only (llm-decision-feed.js) */ }
      day.push({ at, lane: d.lane, ms: latency, outcome: d.outcome, action: answer?.action ?? null, accepted: d.accepted === true });
      day = day.filter((x) => at - x.at < DAY_MS).slice(-5_000);
      if (usable) s.recent = [...s.recent, { at, action: answer.action, family: d.family ?? null, reason: answer.reason, valid: true, executed: d.executed === true, refused_why: d.why ?? null, pnl_pct: reading.pnl_pct ?? null, model: d.model ?? null, latency_ms: latency }].slice(-10);
      const secs = latency == null ? "" : ` in ${(latency / 1000).toFixed(1)} s`;
      ports.log(`[AGENT] ${nameOf(s, view)}: ${d.lane} look (${d.kinds.join(", ")}${d.family ? ` ${d.family}` : ""}) ${usable ? `→ ${answer.action}${answer.action === "defer" ? ` ${answer.minutes} min, floor ${answer.floor_pnl_pct}%` : ""}${secs}: ${answer.reason}${d.why ? ` [${untrustedText(d.why, 120)}]` : ""}` : `${d.outcome}${secs}: ${untrustedText(d.why, 120)}`} (positionAgentMode=${d.cfg?.mode ?? ports.config().mode})`);
    } catch (e) { ports.log(`[AGENT] journal: ${untrustedText(e?.message, 120)}`); }
  }

  const whyRow = (r) => ({ at: r.at, action: r.action, family: r.family ?? null, reason: r.reason, valid: r.valid, executed: r.executed, refused_why: r.refused_why ?? null, pnl_shown_pct: r.pnl_pct, model: r.model, latency_ms: r.latency_ms ?? null });

  function dailySummary() {
    const t = now();
    const rows = day.filter((x) => t - x.at < DAY_MS);
    if (!rows.length) return null;
    const ms = rows.filter((x) => x.outcome === "answered" && x.ms != null).map((x) => x.ms).sort((a, b) => a - b);
    const pct = (p) => (ms.length ? ms[Math.min(ms.length - 1, Math.ceil(p * ms.length) - 1)] : null);
    const n = (f) => rows.filter(f).length;
    const by = (a) => n((x) => x.outcome === "answered" && x.action === a);
    return {
      questions: n((x) => x.outcome !== "not_asked"), decisions: n((x) => x.outcome === "answered"), urgent: n((x) => x.lane === "urgent" && x.outcome !== "not_asked"),
      invalid: n((x) => x.outcome === "unusable"), late: n((x) => x.outcome === "late"), failed: n((x) => x.outcome === "failed"),
      let_rule_act: by("let_rule_act"), hold: by("hold"), defer: by("defer"), close: by("close"), claim: by("claim"), note: by("note"), accepted: n((x) => x.accepted), p50_ms: pct(0.5), p95_ms: pct(0.95),
    };
  }

  return {
    notifyAgentTrigger,
    /** Valid answers about this position: { at: the last one, lookAskedAt: when the last answered look (it shows the note) was asked } or null. */
    lastAnswer: (addr) => states.get(addr)?.answered ?? null,
    /** The management model judges this position's note or alert now: a look for it that waits or runs is given up. */
    withdrawReview(addr) {
      const s = states.get(addr);
      if (!s) return;
      if (s.standard?.kinds.delete("review") && !s.standard.kinds.size) s.standard = null;
      if (s.inflight?.kinds.includes("review")) s.inflight.cancel("judged by the management model");
    },
    /** false → the gate opens no window: nothing would answer in it. */
    urgentAvailable: () => active() && !isPaused(),
    start() {
      if (running) return;
      running = true;
      store.start?.();
      heartbeatTimer = setInterval(heartbeat, T.heartbeatScanMs);
      heartbeatTimer.unref?.();
      heartbeat(); // first sight of the open positions starts their heartbeat clocks
    },
    stop() {
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      heartbeatTimer = null;
      running = false;
      dropAll();
      for (const t of [...timers]) cancelTimer(t);
      wakeTimer = null; wakeAt = Infinity;
      outstanding = outstandingStandard = 0; generation++;
      states.clear();
      store.stop?.();
    },
    onModeChange(mode) {
      if (mode !== "on" && mode !== "shadow") dropAll();
      pausedUntil = 0; pauseWhy = null; unusable = failures = 0; // a switch by the operator starts clean
    },
    flush: () => store.flush?.() ?? Promise.resolve(),
    status() {
      const cfg = ports.config();
      const st = [...states.values()];
      return {
        mode: cfg.mode, running, available: active(cfg) && !isPaused(), paused_until: isPaused() ? new Date(pausedUntil).toISOString() : null, pause_reason: isPaused() ? pauseWhy : null,
        in_flight: outstanding, queued: st.filter((s) => s.urgent || s.standard || s.second).length, questions_10m: asked.filter((x) => now() - x < T.rateWindowMs).length, day: dailySummary(),
      };
    },
    async recentDecisions(position, n = 3) {
      const want = Math.min(50, Math.max(1, Math.floor(Number(n)) || 3));
      const rows = await Promise.resolve(store.recent?.(position, want)).catch(() => null);
      if (Array.isArray(rows) && rows.length) return rows;
      return (states.get(position)?.recent ?? []).slice(-want).reverse().map(whyRow);
    },
    dailySummary,
  };
}

const summarize = (candles) => (candles ? Object.fromEntries(Object.entries(candles).map(([k, list]) => [k, summarizeCandles(list)])) : {});
