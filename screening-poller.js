/**
 * The PnL poller during a screening cycle (efficiency review Q1, 2026-12-01). Imports only the
 * leaf rule-mode.js.
 *
 * Today the 5 s PnL poller returns at once while `_screeningBusy` is set, and the screening cycle
 * holds that flag from its first line to its `finally`: the forced position / balance read, the
 * candidate fetch and lookups, the whole SCREENER agentLoop (each step a `claude -p` process) and
 * the deploy. Positions go unread and unevaluated for the whole time.
 *
 * What must not overlap is a wallet operation of the poller (a close or straddle it fires itself,
 * with its exit swap) and the screener's deploy, including the deploy's safety checks (position
 * count, duplicate pool / token, balance), which must not be read while a close is changing them.
 * Nothing else in the cycle sends a transaction: the SCREENER role's only transaction-sending tool
 * is deploy_position (agent.js SCREENER_TOOLS ∩ executor.js TX_TOOLS).
 *
 * `screeningPollerMode` (pnl section, operator only — not an update_config key; read from
 * user-config.json at startup):
 *   off     (default) today's behaviour, byte for byte: the poller is refused for the whole cycle.
 *   shadow  today's behaviour; log-only measurement of what the pause costs (createScreenPollShadow).
 *   enforce the poller runs during the cycle except inside the EXCLUSIVE SECTION: from the moment a
 *           transaction-sending tool call of the screening loop is requested until it returns
 *           (createScreeningExclusive). `_screeningBusy` still spans the whole cycle for every other
 *           reader (a second screening cycle, the opportunity poll, the skimmer, the dashboard's
 *           restart guard …).
 */
import { modeFor } from "./rule-mode.js";

/** The mode, parsed like every other mode key (absent / unknown → off). */
export function screeningPollerMode(pnlCfg) {
  try { return modeFor("screeningPollerMode", pnlCfg?.screeningPollerMode); } catch { return "off"; }
}

/** How long the deploy waits for a poller tick (and the close it may be running) to finish. */
export const SCREENING_EXCLUSIVE_MAX_WAIT_MS = 60_000;
export const SCREENING_EXCLUSIVE_POLL_MS = 100;
/** How long the section then waits for a position read already in flight (the deploy check must not join it). */
export const SCREENING_EXCLUSIVE_READ_IDLE_MS = 5_000;

/**
 * The exclusive section. `run(kind, fn)`:
 *   1. synchronously marks the section active — from here on `active()` is true, so the poller
 *      (pollerSkipReason, management-tail.js) starts no new tick;
 *   2. waits for an earlier section to finish (two transaction tools in one model step run one
 *      after the other, not side by side);
 *   3. waits until no poller tick is in flight (`isPollerTickActive()`; a tick that fires a close
 *      holds it through the close and its exit swap), at most `maxWaitMs` — then refuses: `fn` is
 *      NOT run and { ran: false, refused: true, waited_ms } is returned (the deploy is refused,
 *      never forced);
 *   4. awaits `beforeRun(kind)` when given (index.js: wait ≤ SCREENING_EXCLUSIVE_READ_IDLE_MS for a
 *      position read already in flight to finish, so the deploy check's forced read cannot JOIN a
 *      read that started before the section — position-read-coordinator.js shares in-flight
 *      reads); a throw from it is ignored (the executor's own checks still run);
 *   5. runs `fn` (the whole executeTool call: safety checks, send, confirm, state write) and
 *      returns { ran: true, value, waited_ms }; a throw from `fn` propagates as before;
 *   6. releases the section in `finally`, whatever happened.
 * No deadlock: the section only ever waits for a poller tick; a poller tick never waits for the
 * section (it is refused and returns), and its own awaits (position read, close) do not depend on
 * the screening cycle. The wait is bounded in any case.
 */
export function createScreeningExclusive({
  isPollerTickActive = () => false,
  now = Date.now,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  maxWaitMs = SCREENING_EXCLUSIVE_MAX_WAIT_MS,
  pollMs = SCREENING_EXCLUSIVE_POLL_MS,
  beforeRun = null,
  log = () => {},
} = {}) {
  let holders = 0;
  let tail = Promise.resolve();
  let current = null; // { kind, entered_at } of the section whose fn is running
  const tickActive = () => { try { return !!isPollerTickActive(); } catch { return true; } };
  const safeLog = (m) => { try { log(m); } catch { /* logging never breaks the section */ } };

  async function run(kind, fn) {
    holders++; // synchronous: no poller tick starts from this point on
    const prev = tail;
    let release;
    tail = new Promise((r) => { release = r; });
    try {
      await prev;
      const start = now();
      let waited = 0;
      while (tickActive()) {
        waited = now() - start;
        if (!(waited < maxWaitMs)) {
          safeLog(`[SCREEN_POLL] ${kind}: a PnL poller tick (and the close it may be running) was still in flight after ${Math.round(waited / 1000)} s — not starting the ${kind} (screeningPollerMode=enforce)`);
          return { ran: false, refused: true, waited_ms: waited };
        }
        await sleep(Math.max(1, Math.min(pollMs, maxWaitMs - waited)));
      }
      waited = now() - start;
      if (typeof beforeRun === "function") {
        try { await beforeRun(kind); } catch { /* the executor's own checks still run */ }
      }
      current = { kind: String(kind), entered_at: now() };
      const value = await fn();
      return { ran: true, value, waited_ms: waited };
    } finally {
      current = null;
      holders--;
      release();
    }
  }

  return {
    run,
    /** True from the synchronous start of run() until its finally (the wait included). */
    active: () => holders > 0,
    /** The section whose fn is running (not the wait), or null. */
    current: () => (current ? { ...current } : null),
  };
}

// ─── a deploy the section refused: the cycle's bookkeeping ─────────────────────

/** The decision-log reason of a deploy the exclusive section did not start. */
export const DEPLOY_DEFERRED_REASON = "poller close in flight for > 60 s";

/**
 * What runScreeningCycle records after its agentLoop (pure; index.js applies the result).
 * Without a gate refusal this is the parent's inline code, except for noToolFallback (2026-12-25):
 *   deploy succeeded → declined fingerprint cleared, verdict cache cleared;
 *   otherwise        → declined fingerprint = { fp, at: now() } (null fp → cleared), and per-pool
 *                      NO-DEPLOY verdicts only on a genuine judgment decline (no no-tool fallback,
 *                      no deploy attempt, cache enabled), one now() per entry as before;
 *   noToolFallback   → a model failure, not a judgment: neither the fingerprint nor a verdict is
 *                      written, so the next cycle shows the same candidates to a model again;
 *   decision log     → "⛔ NO DEPLOY" in the text → no_deploy "LLM chose no deploy"; else when no
 *                      deploy succeeded → no_deploy "Deploy attempt did not succeed" / "No
 *                      successful deploy in screening cycle"; a model failure (noToolFallback, no
 *                      deploy attempted) logs none (2026-12-27).
 * With `gateRefused` (screeningPollerMode=enforce, the section refused the deploy — the model
 * WANTED a pool and the system deferred it): the declined fingerprint is left as it is (not
 * written), no verdict entry is written, and the decision is `deploy_deferred` with
 * DEPLOY_DEFERRED_REASON. The starvation counter is the caller's (the cycle reached the LLM).
 * @returns {{ declined: { fp, at } | "keep", clearVerdictCache: boolean, verdictEntries: [key, value][],
 *            decision: { type, summary, reason, useContent } | null }}
 */
export function screeningOutcomeBookkeeping({ deploySucceeded, deployAttempted, noToolFallback, gateRefused = false, previewRefused = false, candidateFp, verdictCacheEnabled, passing = [], content = "", now = Date.now }) {
  const deferred = !deploySucceeded && !!gateRefused;
  let declined;
  let clearVerdictCache = false;
  const verdictEntries = [];
  if (deploySucceeded) {
    declined = { fp: null, at: 0 };
    clearVerdictCache = true;
  } else if (deferred || noToolFallback) {
    declined = "keep";
  } else if (previewRefused) {
    // A shown pool was marked WOULD BE REFUSED: that can pass within minutes, so the set is asked again.
    // Nothing is remembered; null, not "keep", because a decline always replaced the earlier set.
    declined = { fp: null, at: 0 };
  } else {
    declined = candidateFp ? { fp: candidateFp, at: now() } : { fp: null, at: 0 };
    if (!deployAttempted && verdictCacheEnabled !== false) {
      for (const { pool } of passing) {
        verdictEntries.push([pool.pool, {
          at: now(),
          mcap: Number(pool.mcap) || 0,
          holders: Number(pool.holders) || 0,
          fee_tvl: Number(pool.fee_active_tvl_ratio) || 0,
          name: pool.name || null,
        }]);
      }
    }
  }
  let decision = null;
  if (deferred) decision = { type: "deploy_deferred", summary: "Deploy deferred by the system (screeningPollerMode=enforce)", reason: DEPLOY_DEFERRED_REASON, useContent: false };
  else if (/⛔\s*NO DEPLOY/i.test(content)) decision = { type: "no_deploy", summary: "LLM chose no deploy", reason: null, useContent: true };
  else if (noToolFallback && !deploySucceeded && !deployAttempted) decision = null; // a model failure is not a decision
  else if (!deploySucceeded) decision = { type: "no_deploy", summary: deployAttempted ? "Deploy attempt did not succeed" : "No successful deploy in screening cycle", reason: null, useContent: true };
  return { declined, clearVerdictCache, verdictEntries, decision };
}

// ─── shadow measurement ──────────────────────────────────────────────────────

/** Exit families that count as stop-class for the pre-registered pass rule. */
export const STOP_CLASS_FAMILIES = Object.freeze(["stop_loss", "rug", "crash", "young_stop", "probation_stop"]);
export const SCREEN_POLL_SHADOW_MAX_PAUSES = 200;
export const SCREEN_POLL_SHADOW_MAX_STOP_EVENTS = 50;
const MAX_FAMILY_KEYS = 50;
/** Phases of a screening cycle: fetch (pre-checks, candidates, lookups, gates), llm (agentLoop outside a
 *  transaction tool), deploy (a transaction tool call — enforce refuses the poller here too), other. */
export const SCREEN_POLL_PHASES = Object.freeze(["fetch", "llm", "deploy", "other"]);

const emptyPhases = () => ({ fetch: 0, llm: 0, deploy: 0, other: 0 });
const r1 = (x) => Math.round(x * 10) / 10;
const fmtS = (ms) => `${Math.round(ms / 1000)} s`;
const fmtPnl = (v) => (Number.isFinite(Number(v)) && v !== null && v !== "" ? `${(Math.round(Number(v) * 10) / 10).toFixed(1)} %` : "?");

function quantile(sorted, q) {
  if (!sorted.length) return null;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return sorted[i];
}

/**
 * Log-only bookkeeping for screeningPollerMode=shadow. Changes nothing: every entry point is
 * wrapped and returns quietly on any error; memory is bounded.
 *
 * Per screening cycle: the time spent in each phase and the poller ticks refused in it (only ticks
 * with at least one tracked position are counted). A cycle with ≥ 1 tick refused outside the deploy
 * phase is "affected": its summary waits for the FIRST poller tick whose read starts after the cycle
 * ended, which reports, per evaluated position, whether an exit signal registered or fired on that
 * evaluation — a decision enforce could have reached up to `delay_s` earlier (the time from the
 * first refused non-deploy tick to that read; an upper bound). Then one line:
 *   [SCREEN_POLL_SHADOW] screening paused the poller 31 s (4 s fetch, 24 s LLM, 3 s other; 6 ticks)
 *   — first tick after: 1 exit signal (trailing_tp, pnl 2.1 %) (screeningPollerMode=shadow)
 */
export function createScreenPollShadow({ now = Date.now, log = () => {}, maxPauses = SCREEN_POLL_SHADOW_MAX_PAUSES, maxStopEvents = SCREEN_POLL_SHADOW_MAX_STOP_EVENTS } = {}) {
  let cycle = null;      // { phase, phaseAt, dur, ticks, firstRefusedAt }
  let pending = null;    // affected cycle awaiting its first tick
  let collecting = null; // { readAt, evaluations, signals: [], fires: [] }
  const counters = {
    cycles: 0,
    cycles_affected: 0,
    ticks_refused: emptyPhases(),
    paused_ms: emptyPhases(),
    pauses_s: [],          // non-deploy pause per affected cycle, newest last
    first_ticks: 0,
    first_tick_evaluations: 0,
    signals_by_family: Object.create(null),
    fires_by_family: Object.create(null),
    stop_class: [],        // { at, family, pnl_pct, fired, delay_s }
  };

  const safe = (fn) => (...a) => { try { return fn(...a); } catch { return undefined; } };
  const t = () => { const v = Number(now()); return Number.isFinite(v) ? v : null; };

  function accumulate(at) {
    if (!cycle || at == null || cycle.phaseAt == null) return;
    const d = Math.max(0, at - cycle.phaseAt);
    cycle.dur[cycle.phase] += d;
    cycle.phaseAt = at;
  }
  const bump = (map, key) => {
    const k = String(key ?? "other");
    if (!(k in map) && Object.keys(map).length >= MAX_FAMILY_KEYS) return;
    map[k] = (map[k] || 0) + 1;
  };

  function summaryLine(p, first) {
    const pause = p.dur.fetch + p.dur.llm + p.dur.other;
    const ticks = p.ticks.fetch + p.ticks.llm + p.ticks.other;
    let head = `[SCREEN_POLL_SHADOW] screening paused the poller ${fmtS(pause)} (${fmtS(p.dur.fetch)} fetch, ${fmtS(p.dur.llm)} LLM, ${fmtS(p.dur.other)} other; ${ticks} tick${ticks === 1 ? "" : "s"})`;
    if (p.dur.deploy > 0 || p.ticks.deploy > 0) head += ` + ${fmtS(p.dur.deploy)} deploy section (${p.ticks.deploy} tick${p.ticks.deploy === 1 ? "" : "s"}, refused in enforce too)`;
    let tail;
    if (!first) tail = "no poller tick read positions before the next screening cycle";
    else {
      const parts = [];
      if (first.signals.length) parts.push(`${first.signals.length} exit signal${first.signals.length === 1 ? "" : "s"} (${first.signals.map((s) => `${s.family}, pnl ${fmtPnl(s.pnl_pct)}`).join("; ")})`);
      if (first.fires.length) parts.push(`${first.fires.length} exit${first.fires.length === 1 ? "" : "s"} fired (${first.fires.map((s) => `${s.family}, pnl ${fmtPnl(s.pnl_pct)}`).join("; ")})`);
      tail = parts.length ? parts.join(", ") : `no exit signal (${first.evaluations} position${first.evaluations === 1 ? "" : "s"} evaluated)`;
      if (parts.length && first.delay_s != null) tail += `, up to ${Math.round(first.delay_s)} s earlier in enforce`;
    }
    return `${head} — first tick after: ${tail} (screeningPollerMode=shadow)`;
  }

  function flush(first) {
    const p = pending;
    pending = null;
    if (!p) return;
    const pauseS = (p.dur.fetch + p.dur.llm + p.dur.other) / 1000;
    counters.pauses_s.push(r1(pauseS));
    if (counters.pauses_s.length > maxPauses) counters.pauses_s.splice(0, counters.pauses_s.length - maxPauses);
    if (first) {
      counters.first_ticks++;
      counters.first_tick_evaluations += first.evaluations;
      for (const s of first.signals) bump(counters.signals_by_family, s.family);
      for (const s of first.fires) bump(counters.fires_by_family, s.family);
      const stops = [...first.signals.map((s) => ({ ...s, fired: false })), ...first.fires.map((s) => ({ ...s, fired: true }))]
        .filter((s) => STOP_CLASS_FAMILIES.includes(s.family));
      for (const s of stops) {
        counters.stop_class.push({ at: first.readAt, family: s.family, pnl_pct: Number.isFinite(Number(s.pnl_pct)) ? Number(s.pnl_pct) : null, fired: s.fired, delay_s: first.delay_s });
      }
      if (counters.stop_class.length > maxStopEvents) counters.stop_class.splice(0, counters.stop_class.length - maxStopEvents);
    }
    try { log(summaryLine(p, first)); } catch { /* logging never breaks the poller */ }
  }

  /** `_screeningBusy` was just set. An earlier affected cycle with no first tick yet is reported as such. */
  const beginCycle = safe(() => {
    if (collecting) collecting = null;
    if (pending) flush(null);
    const at = t();
    cycle = { phase: "fetch", phaseAt: at, dur: emptyPhases(), ticks: emptyPhases(), firstRefusedAt: null };
    counters.cycles++;
  });

  /** The cycle moved to another phase (unknown names are ignored). */
  const setPhase = safe((phase) => {
    if (!cycle || !SCREEN_POLL_PHASES.includes(phase)) return;
    accumulate(t());
    cycle.phase = phase;
  });

  /** A poller tick with ≥ 1 tracked position was refused by the screening flag. */
  const noteRefusedTick = safe(() => {
    if (!cycle) return;
    cycle.ticks[cycle.phase]++;
    if (cycle.phase !== "deploy" && cycle.firstRefusedAt == null) cycle.firstRefusedAt = t();
  });

  /** `_screeningBusy` was just cleared. */
  const endCycle = safe(() => {
    if (!cycle) return;
    const at = t();
    accumulate(at);
    const c = cycle;
    cycle = null;
    for (const ph of SCREEN_POLL_PHASES) { counters.ticks_refused[ph] += c.ticks[ph]; counters.paused_ms[ph] += c.dur[ph]; }
    if (c.ticks.fetch + c.ticks.llm + c.ticks.other > 0) {
      counters.cycles_affected++;
      pending = { ...c, endedAt: at };
    }
  });

  /** A poller read that returned positions started at `readStartedAt`. True when it is the first after an affected cycle. */
  const beginFirstTick = safe((readStartedAt) => {
    if (!pending || collecting || cycle) return false;
    const at = Number(readStartedAt);
    if (!Number.isFinite(at) || pending.endedAt == null || at < pending.endedAt) return false;
    const delay = pending.firstRefusedAt != null ? Math.max(0, at - pending.firstRefusedAt) / 1000 : null;
    collecting = { readAt: at, evaluations: 0, signals: [], fires: [], delay_s: delay != null ? r1(delay) : null };
    return true;
  });

  /** One position evaluated on that tick: `registered` = an exit signal counted, `fired` = it fired. */
  const noteEvaluation = safe(({ family = null, pnl_pct = null, registered = false, fired = false } = {}) => {
    if (!collecting) return;
    collecting.evaluations++;
    const fam = typeof family === "string" && family ? family.slice(0, 40) : "other";
    if (fired) collecting.fires.push({ family: fam, pnl_pct });
    else if (registered) collecting.signals.push({ family: fam, pnl_pct });
  });

  /** The first tick ended (its finally): the summary line is written. */
  const finishFirstTick = safe(() => {
    if (!collecting) return;
    const first = collecting;
    collecting = null;
    flush(first);
  });

  const stats = safe(() => {
    const sorted = [...counters.pauses_s].sort((a, b) => a - b);
    const phases = (m) => Object.fromEntries(SCREEN_POLL_PHASES.map((k) => [k, r1(m[k] / 1000)]));
    return {
      cycles: counters.cycles,
      cycles_affected: counters.cycles_affected,
      ticks_refused: { ...counters.ticks_refused },
      paused_s: phases(counters.paused_ms),
      recent_pauses_s: [...counters.pauses_s],
      pause_p50_s: quantile(sorted, 0.5),
      pause_p90_s: quantile(sorted, 0.9),
      pause_max_s: sorted.length ? sorted[sorted.length - 1] : null,
      first_ticks: counters.first_ticks,
      first_tick_evaluations: counters.first_tick_evaluations,
      signals_by_family: { ...counters.signals_by_family },
      fires_by_family: { ...counters.fires_by_family },
      stop_class: counters.stop_class.map((s) => ({ ...s })),
      pending: !!pending,
    };
  });

  return {
    beginCycle, setPhase, noteRefusedTick, endCycle,
    beginFirstTick, noteEvaluation, finishFirstTick,
    hasPending: () => !!pending,
    stats,
  };
}
