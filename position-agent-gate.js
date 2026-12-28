/**
 * Position agent — the deferral gate (plan 20, 2026-12-28). Leaf module: no imports, no I/O, no state but
 * the off latch.
 *
 * The bot's fixed rules decide THAT a position should be closed. While `positionAgentMode` is "on" the
 * position agent may ask for a bounded delay. This module holds every rule of that delay:
 *
 *   question  the rule's first breach was sent to the agent (`agent_question`); its answer may be stored
 *             until the rule confirms
 *   window    the rule confirmed and there is no answer yet: the confirmed exit is latched
 *             (`agent_window`) and runs when the window ends, whatever the price did meanwhile
 *   deferral  a granted delay (`agent_deferral`) with an end time and a loss limit. The limit is a stop of
 *             its own: one trusted reading at or under it closes with the latched exit. So does silence:
 *             a deferral nobody can judge ends and closes (close-runner.js watches it with its own timer)
 *
 * Every function takes the tracked row and returns values; none mutates it. `patch` holds the fields to
 * assign to the row (undefined = delete). The contract with the agent core: position-agent-contract.md.
 */

export const AGENT_MODES = Object.freeze(["off", "shadow", "on"]);
export const AGENT_REASON_MAX = 200;
export const AGENT_DEFERRALS_KEPT = 8;
/** A grant needs at least this much room between the reading and its loss limit. */
export const AGENT_MIN_ROOM_PP = 0.5;
/** No window for a stop already this far past its level, or falling this fast. */
export const AGENT_FAST_PAST_PP = 3;
export const AGENT_FAST_FALL_PP_PER_SEC = 0.25;
/** A stored answer is used only when the rule confirms within this time. */
export const AGENT_ANSWER_MAX_AGE_MS = 120_000;
/** A limit reached by a drop the price move does not explain must still stand this long later. */
export const AGENT_LIMIT_RECHECK_MS = 5_000;
/** No trusted reading for this long ends a deferral and closes with its latched exit, whatever the readings say. */
export const AGENT_SILENCE_MS = Object.freeze({ stop: 20_000, soft: 60_000 });
/** The next reading decides at the end of a deferral; without one within this time the timer does. */
export const AGENT_END_GRACE_MS = 6_000;
/**
 * While the bot itself re-ranges a position (straddle, rebalance) no reading of it can be trusted: silence does
 * not count and a latched exit waits. A straddle takes 20 s to about 100 s; past this bound it counts as hung.
 */
export const AGENT_RERANGE_MAX_MS = 180_000;
/** A stop close due this long without closing the position no longer holds back screening and the model step; the operator is told, then hourly. */
export const AGENT_STUCK_MS = 5 * 60_000;
export const AGENT_STUCK_REPEAT_MS = 60 * 60_000;
const UNEXPLAINED_PP = 5;
const MIN_GRANT_MIN = 1;

const STOP = new Set(["stop_loss", "young_stop", "probation_stop", "grace_backstop", "hold_limit"]);
const SOFT = new Set(["trailing_tp", "take_profit", "oor_above", "oor_above_unfilled", "oor_below", "low_yield", "max_hold", "surge_decay", "toxic_conversion"]);
/**
 * "stop" | "soft" | null. null = never deferrable: the TVL exit, an armed flow guard, the harvest
 * (straddle-decision.js owns it), operator closes, the resume of a started close, the agent's own close,
 * and every family this list does not name.
 */
export function agentFamilyClass(family) {
  return STOP.has(family) ? "stop" : SOFT.has(family) ? "soft" : null;
}
/** Exits built by the HOLD branch: their own proof already took ≥ 60 s, so they get no window. */
const HOLD_ACTIONS = new Set(["HOLD_TAKE_PROFIT", "HOLD_THIN_LIMIT"]);

// ── Settings ────────────────────────────────────────────────────────────────
/** key → [default, min, max, whole number, value of a stored non-number (else the default)]. Operator only; never in update_config. */
export const AGENT_NUMBER_KEYS = Object.freeze({
  positionAgentStopWindowSec: [5, 0, 10, false],
  positionAgentSoftWindowSec: [12, 0, 30, false],
  positionAgentStopDeferMaxMin: [10, 0, 30, false, 0], // stored but not a number → 0: whoever wrote a word here wanted no stop deferral
  positionAgentStopDeferMaxLossPp: [4, 0.5, 10, false],
  positionAgentStopDeferMaxCount: [1, 0, 3, true],
  positionAgentStopDeferMaxOpen: [1, 1, 5, true],
  positionAgentSoftDeferMaxMin: [30, 0, 240, false],
  positionAgentSoftDeferMaxLossPp: [3, 0.5, 15, false],
  positionAgentSoftDeferMaxCount: [2, 0, 10, true],
  positionAgentDeferMaxTotalMin: [90, 0, 600, false],
  positionAgentHeartbeatMin: [10, 0, 240, false],
  positionAgentMovePp: [3, 0.5, 50, false],
  positionAgentMoveBins: [8, 1, 200, false],
  positionAgentMaxConcurrent: [4, 1, 8, true],
  positionAgentMaxClosesPerHour: [4, 0, 60, true],
  positionAgentMaxClosesPerDay: [12, 0, 200, true],
});
export const AGENT_KEYS = Object.freeze(["positionAgentMode", "positionAgentOnHold", "positionAgentStoreContext", ...Object.keys(AGENT_NUMBER_KEYS)]);

/** Set when "/agent off" could not be written to the settings file: a reload of the stale file must not switch the agent on again. */
let offLatched = false;
export const setAgentOffLatch = (on) => { offLatched = on === true; };
export const agentOffLatched = () => offLatched;

/** Absent or anything but the exact words → off (a typo never lets a model act). */
export function positionAgentMode(mgmt) {
  const v = mgmt?.positionAgentMode;
  return AGENT_MODES.includes(v) ? v : "off";
}

const asNumber = (raw) => (typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : NaN);

/** The one reader of the agent's settings (startup, hot reload, every use). `problems` names replaced values. */
export function positionAgentConfig(mgmt, problems = null) {
  const m = mgmt || {};
  const n = {};
  for (const [key, [def, min, max, whole, bad = null]] of Object.entries(AGENT_NUMBER_KEYS)) {
    const raw = m[key];
    if (raw === undefined || (raw === null && bad === null)) { n[key] = def; continue; }
    const v = asNumber(raw);
    if (!Number.isFinite(v)) { problems?.push(`${key} ${JSON.stringify(raw)} is not a number — using ${bad ?? def}`); n[key] = bad ?? def; continue; }
    const c = Math.min(max, Math.max(min, whole ? Math.floor(v) : v));
    if (c !== v) problems?.push(`${key} ${v} — using ${c} (allowed ${min}–${max})`);
    n[key] = c;
  }
  if (m.positionAgentMode != null && !AGENT_MODES.includes(m.positionAgentMode)) problems?.push(`positionAgentMode ${JSON.stringify(m.positionAgentMode)} is unknown — off`);
  return {
    mode: positionAgentMode(m),
    onHold: !(m.positionAgentOnHold === false || m.positionAgentOnHold === "false"),
    storeContext: m.positionAgentStoreContext === true || m.positionAgentStoreContext === "true",
    stopWindowMs: n.positionAgentStopWindowSec * 1000,
    softWindowMs: n.positionAgentSoftWindowSec * 1000,
    stop: { maxMin: n.positionAgentStopDeferMaxMin, maxLossPp: n.positionAgentStopDeferMaxLossPp, maxCount: n.positionAgentStopDeferMaxCount, maxOpen: n.positionAgentStopDeferMaxOpen },
    soft: { maxMin: n.positionAgentSoftDeferMaxMin, maxLossPp: n.positionAgentSoftDeferMaxLossPp, maxCount: n.positionAgentSoftDeferMaxCount },
    maxTotalMin: n.positionAgentDeferMaxTotalMin,
    heartbeatMin: n.positionAgentHeartbeatMin,
    movePp: n.positionAgentMovePp,
    moveBins: n.positionAgentMoveBins,
    maxConcurrent: n.positionAgentMaxConcurrent,
    closesPerHour: n.positionAgentMaxClosesPerHour,
    closesPerDay: n.positionAgentMaxClosesPerDay,
  };
}

/** The agent's keys as stored in user-config.json, for config.management (absent keys stay absent; the reader above has the defaults). */
export const agentKeysOf = (stored) => Object.fromEntries(AGENT_KEYS.filter((k) => stored?.[k] !== undefined).map((k) => [k, stored[k]]));

// ── Helpers ─────────────────────────────────────────────────────────────────
const fin = (v) => (v == null || v === "" || typeof v === "boolean" || !Number.isFinite(Number(v)) ? null : Number(v));
const ms = (v) => (typeof v === "number" ? v : v ? Date.parse(v) : NaN);
const iso = (t) => new Date(t).toISOString();
const r2 = (v) => Math.round(v * 100) / 100;
const text = (v) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, AGENT_REASON_MAX);
const usable = (reading) => reading?.trusted === true && fin(reading.pnl_pct) != null;
/** What is kept of an exit: plain values only (it is stored on the row). */
export function plainExit(exit) {
  const out = {};
  for (const [k, v] of Object.entries(exit || {})) if (v === null || ["string", "number", "boolean"].includes(typeof v)) out[k] = v;
  return out;
}

export function emptyBudget() {
  return { stop_count: 0, soft_count: {}, minutes_used: 0, floors: { stop: null, soft: null } };
}
function budgetOf(row) {
  const b = row?.agent_budget;
  const e = emptyBudget();
  if (!b || typeof b !== "object") return e;
  return {
    stop_count: fin(b.stop_count) ?? 0,
    soft_count: { ...(b.soft_count || {}) },
    minutes_used: fin(b.minutes_used) ?? 0,
    floors: { stop: fin(b.floors?.stop), soft: fin(b.floors?.soft) },
    ...(b.limit_hit === true ? { limit_hit: true } : {}),
  };
}

export function emptyHistory() {
  return { decisions: 0, closes: 0, windows: { count: 0, timeouts: 0, total_wait_ms: 0 }, deferrals: [] };
}
export function historyOf(row) {
  const h = row?.agent_history;
  const e = emptyHistory();
  if (!h || typeof h !== "object") return e;
  return { decisions: fin(h.decisions) ?? 0, closes: fin(h.closes) ?? 0, windows: { ...e.windows, ...(h.windows || {}) }, deferrals: Array.isArray(h.deferrals) ? [...h.deferrals] : [] };
}

/**
 * The loss limit of a deferral, in % of capital. A delay can only cost what this allows:
 *   stop:  max( previous limit, reading − loss, level − maxLossPp, stopLossPct − maxLossPp, next deeper stop )
 *   soft:  max( previous limit, reading − loss, stopLossPct )
 * `levels` = the thresholds of the stop rules live on this position, by family. "Previous limit" is the
 * class's own earlier limit, so a later grant never moves it down.
 */
export function deferralFloor({ cls, family, pnl, lossPp, cfg, levels = {}, stopLossPct = null, previous = null }) {
  const loss = Math.min(Math.max(0, lossPp), cfg[cls].maxLossPp);
  const parts = [pnl - loss];
  if (fin(previous) != null) parts.push(Number(previous));
  const stop = fin(stopLossPct);
  if (cls === "soft") {
    if (stop != null) parts.push(stop);
  } else {
    if (stop != null) parts.push(stop - cfg.stop.maxLossPp);
    const level = fin(levels[family]);
    if (level != null) {
      parts.push(level - cfg.stop.maxLossPp);
      const deeper = Object.values(levels).map(fin).filter((v) => v != null && v < level);
      if (deeper.length) parts.push(Math.max(...deeper));
    }
  }
  return Math.max(...parts);
}

/** Largest drop (pp) the active-bin move since the last reading accounts for. Unknown bins → 0. */
function explainedDrop(last, reading) {
  const [b0, b1, step, p0] = [fin(last?.active_bin), fin(reading?.active_bin), fin(reading?.bin_step), fin(last?.pnl_pct)];
  if (b0 == null || b1 == null || step == null || p0 == null || b1 >= b0) return 0;
  return Math.max(0, (100 + p0) * (1 - (1 + step / 1e4) ** (b1 - b0)));
}

/**
 * May a deferral of `family` be granted now? Everything except the size of the loss room.
 * Returns null or the reason. `ctx`: { stopTripped, stopOpenElsewhere, screeningPausesPoller }.
 */
export function deferralBlocked(row, family, cfg, ctx = {}) {
  const cls = agentFamilyClass(family);
  if (!cls) return "this rule can not be deferred";
  if (cfg.mode !== "on") return `mode ${cfg.mode}`;
  if (row?.hold_mode === true && !cfg.onHold) return "positionAgentOnHold=false";
  const b = budgetOf(row);
  if (b.limit_hit) return "a deferral of this position already ended at its loss limit";
  if (row?.agent_deferral?.limit_hit_at) return "the deferred close is running";
  if (!(cfg[cls].maxMin > 0)) return `${cls} deferrals are switched off`;
  if ((cls === "stop" ? b.stop_count : fin(b.soft_count[family]) ?? 0) >= cfg[cls].maxCount) return "no deferral left for this rule";
  if (cfg.maxTotalMin - b.minutes_used - runningMinutes(row, ctx.now) < MIN_GRANT_MIN) return "no deferral minutes left";
  if (cls === "stop") {
    if (ctx.stopTripped) return "stop deferrals switched themselves off (tripwire)";
    if ((ctx.stopOpenElsewhere ?? 0) >= cfg.stop.maxOpen) return "another position has a stop deferral";
    if (ctx.screeningPausesPoller) return "a screening cycle pauses the PnL poller";
  }
  return null;
}
const runningMinutes = (row, now) => (row?.agent_deferral && Number.isFinite(now) ? Math.max(0, (now - ms(row.agent_deferral.started_at)) / 60_000) : 0);

/** `op` = { since, endedAt } of the position's last re-range, or null. True while it runs, at most AGENT_RERANGE_MAX_MS. */
export const reRangeRuns = (op, now) => !!op && op.endedAt == null && now - op.since < AGENT_RERANGE_MAX_MS;
/** Silence and an unjudged end count from here at the earliest: `ms` after the re-range, or its bound while it runs. */
export const reRangeHoldsUntil = (op, ms) => (!op ? 0 : op.endedAt == null ? op.since + AGENT_RERANGE_MAX_MS : op.endedAt + ms);

/** When the stop close that waits on this position was due (ms), or null: nothing due, or no stop. */
export function stopDueAt(row, now) {
  const [w, d] = [row?.agent_window, row?.agent_deferral];
  const at = d?.class === "stop" && d.limit_hit_at != null ? ms(d.limit_hit_at) : w?.class === "stop" ? ms(w.until) : NaN;
  return at <= now ? at : null;
}
/** Patch that notes the operator was told now. */
export const stuckTold = (row, now) => {
  const key = row.agent_deferral?.limit_hit_at != null ? "agent_deferral" : "agent_window";
  return { [key]: { ...row[key], stuck_told_at: iso(now) } };
};
export const stuckToldAt = (row) => { const t = ms((row?.agent_deferral ?? row?.agent_window)?.stuck_told_at); return Number.isFinite(t) ? t : null; };
/** The kind of a close's error, in words of ours: the text itself may carry addresses or a provider's URL. */
export function closeErrorClass(text) {
  const t = String(text ?? "");
  return /on hold|hands-off/i.test(t) ? "refused: HOLD or hands-off"
    : /\b429\b|too many requests|rate.?limit/i.test(t) ? "rate limit"
      : /insufficient/i.test(t) ? "insufficient funds"
        : /block ?height|blockhash|expired/i.test(t) ? "transaction expired"
          : /simulation|custom program error|InstructionError/i.test(t) ? "transaction refused by the chain"
            : /already in progress/i.test(t) ? "another close is in progress"
              : /timed? ?out|deadline|abort/i.test(t) ? "timeout"
                : /rpc|fetch failed|ECONN|ENOTFOUND|network|socket/i.test(t) ? "RPC not reachable" : "other error (see the log)";
}

// ── Ending things ───────────────────────────────────────────────────────────
/** Patch that ends the active deferral and books it. `end`: expired | recovered | floor | no_reading | unjudged | harder_rule | replaced | capital_change | operator | range_change | mode_off | agent_close | closed. */
export function endDeferral(row, end, now, endPnl = null) {
  const d = row?.agent_deferral;
  if (!d) return {};
  if (d.limit_hit_at != null) return { agent_deferral: undefined }; // booked when its close became due
  const minutes = Math.max(0, (Math.min(now, Math.max(ms(d.until), ms(d.started_at))) - ms(d.started_at)) / 60_000) || 0;
  const b = budgetOf(row);
  b.minutes_used = r2(b.minutes_used + minutes);
  if (end === "floor") b.limit_hit = true;
  const h = historyOf(row);
  h.deferrals = [...h.deferrals, {
    id: d.id, family: d.family, class: d.class, started_at: d.started_at, minutes: r2(minutes), floor_pnl_pct: d.floor_pnl_pct,
    grant_pnl_pct: d.grant_pnl_pct, ended_by: end, end_pnl_pct: fin(endPnl) == null ? null : r2(Number(endPnl)), ended_at: iso(now),
  }].slice(-AGENT_DEFERRALS_KEPT);
  return { agent_deferral: undefined, agent_budget: b, agent_history: h };
}

/**
 * Patch that ends the deferral and makes its latched close due (`end`: floor | no_reading | unjudged). The
 * mark stays on the row until the position is closed: every later reading, and the runner's timer, closes.
 */
export function makeCloseDue(row, end, now, pnl = null) {
  const d = row?.agent_deferral;
  if (!d || d.limit_hit_at != null) return {};
  return { ...endDeferral(row, end, now, pnl), agent_deferral: { ...d, limit_hit_at: iso(now), due_why: end } };
}
const DUE_NOTE = {
  floor: (d, pnl) => `deferred by the position agent, loss limit ${d.floor_pnl_pct}% reached${pnl == null ? "" : ` at ${r2(pnl)}%`}`,
  no_reading: () => "deferred by the position agent, ended without a usable reading",
  unjudged: () => "deferred by the position agent, time is up without a usable reading",
};
/** The exit of a deferral whose close is due. */
export const dueExit = (d, pnl = null) => latchedExit(d, (DUE_NOTE[d.due_why] ?? DUE_NOTE.floor)(d, pnl));

/** Patch that ends the window. `timeout` = nobody answered. */
export function endWindow(row, now, { timeout = false } = {}) {
  const w = row?.agent_window;
  if (!w) return {};
  const h = historyOf(row);
  h.windows = {
    count: h.windows.count + 1, timeouts: h.windows.timeouts + (timeout ? 1 : 0),
    total_wait_ms: h.windows.total_wait_ms + Math.max(0, Math.round(now - ms(w.opened_at)) || 0),
  };
  return { agent_window: undefined, agent_question: undefined, agent_history: h };
}

/** Everything pending ends (operator action, capital / range change, mode off). Counts stay used. */
export function interrupt(row, end, now) {
  let r = row;
  const patch = {};
  const add = (p) => { Object.assign(patch, p); r = { ...r, ...p }; };
  if (row?.agent_window) add(endWindow(r, now));
  if (row?.agent_question) add({ agent_question: undefined });
  if (row?.agent_deferral) add(endDeferral(r, end, now));
  if (row?.agent_stamp) add({ agent_stamp: undefined });
  return patch;
}

// ── Granting ────────────────────────────────────────────────────────────────
/** → { granted, why?, patch?, deferral?, clamped? }. `req`: { decision_id, minutes, floor_pnl_pct, reason, model }. */
export function grantDeferral(row, { family, exit, exitContext = null }, req, reading, cfg, now, ctx = {}) {
  const why = deferralBlocked(row, family, cfg, { ...ctx, now });
  if (why) return { granted: false, why };
  if (!usable(reading)) return { granted: false, why: "no usable reading" };
  const cls = agentFamilyClass(family);
  const pnl = Number(reading.pnl_pct);
  let r = row;
  let patch = {};
  if (row.agent_window) { patch = endWindow(r, now); r = { ...r, ...patch }; }
  if (row.agent_deferral) { const p = endDeferral(r, "replaced", now, pnl); patch = { ...patch, ...p }; r = { ...r, ...p }; }
  const b = budgetOf(r);
  const left = cfg.maxTotalMin - b.minutes_used;
  const wantMin = fin(req.minutes);
  const minutes = Math.min(wantMin != null && wantMin > 0 ? wantMin : cfg[cls].maxMin, cfg[cls].maxMin, left);
  if (minutes < MIN_GRANT_MIN) return { granted: false, why: "less than a minute" };
  const wantFloor = fin(req.floor_pnl_pct);
  let floor = deferralFloor({ cls, family, pnl, lossPp: cfg[cls].maxLossPp, cfg, levels: ctx.levels, stopLossPct: ctx.stopLossPct, previous: b.floors[cls] });
  const widest = floor;
  if (wantFloor != null) floor = Math.max(floor, wantFloor);
  if (pnl - floor < AGENT_MIN_ROOM_PP) return { granted: false, why: `no room: PnL ${r2(pnl)}% against the loss limit ${r2(floor)}%` };
  // Rounded towards break-even, so the stored limit is never looser than the formula.
  floor = Math.ceil(floor * 100 - 1e-9) / 100;
  if (cls === "stop") b.stop_count += 1;
  else b.soft_count[family] = (fin(b.soft_count[family]) ?? 0) + 1;
  b.floors[cls] = floor;
  const deferral = {
    id: String(req.decision_id), decision_id: String(req.decision_id), class: cls, family, action: exit.action,
    started_at: iso(now), until: iso(now + minutes * 60_000), minutes: r2(minutes),
    grant_pnl_pct: r2(pnl), floor_pnl_pct: floor,
    count: cls === "stop" ? b.stop_count : b.soft_count[family], total_min: r2(b.minutes_used + minutes),
    reason: text(req.reason), model: req.model ? text(req.model).slice(0, 60) : null, held: row.hold_mode === true,
    exit: { ...plainExit(exit), exit_context: exitContext ?? null },
  };
  const clamped = [];
  if (wantMin != null && wantMin > minutes) clamped.push(`minutes ${r2(wantMin)} → ${r2(minutes)}`);
  if (wantFloor != null && wantFloor < widest) clamped.push(`loss limit ${r2(wantFloor)}% → ${floor}%`);
  return { granted: true, deferral, clamped: clamped.length ? clamped.join(", ") : null, patch: { ...patch, agent_question: undefined, agent_deferral: deferral, agent_budget: b } };
}

// ── The three calls the hooks make ──────────────────────────────────────────
/** First breach of a deferrable rule → the question's patch, or null when it is pointless to ask. */
export function askQuestion(row, exit, episode, cfg, now, ctx = {}) {
  const cls = agentFamilyClass(exit?.family);
  if (!cls || !episode) return null;
  if (row.agent_question?.episode === episode) return null; // one question per breach
  if (cfg.mode === "on" && deferralBlocked(row, exit.family, cfg, { ...ctx, now })) return null;
  return { agent_question: { episode, family: exit.family, action: exit.action, class: cls, asked_at: iso(now), seq: row.agent_seq ?? null, answer: null } };
}

/**
 * The rule confirmed. → { opened: true, patch, until } (the exit is latched and waits) or
 * { opened: false, why } (the rule acts now). Handles only the case without a stored answer.
 */
export function openWindow(row, exit, reading, cfg, now, ctx = {}) {
  const no = (why) => ({ opened: false, why });
  const cls = agentFamilyClass(exit?.family);
  if (!cls) return no("this rule can not be deferred");
  if (HOLD_ACTIONS.has(exit.action)) return no("a HOLD rule gets no window");
  if (row.agent_window) return no("a window is already open");
  if (ctx.reRanging) return no("the bot is re-ranging the position"); // the latched exit would wait for that as well
  if (ctx.urgentAvailable === false) return no("the agent can not answer now");
  const blocked = deferralBlocked(row, exit.family, cfg, { ...ctx, now });
  if (blocked) return no(blocked);
  const waitMs = cls === "stop" || exit.bypass_confirmation === true ? cfg.stopWindowMs : cfg.softWindowMs;
  if (!(waitMs > 0)) return no("windows are switched off");
  const pnl = fin(reading?.pnl_pct);
  if (cls === "stop") {
    const level = fin(ctx.levels?.[exit.family]);
    if (pnl != null && level != null && level - pnl > AGENT_FAST_PAST_PP) return no(`already ${r2(level - pnl)} pp past the stop`);
    if ((fin(ctx.fallPpPerSec) ?? 0) >= AGENT_FAST_FALL_PP_PER_SEC) return no("falling too fast to wait");
  }
  const until = now + waitMs;
  return {
    opened: true, until,
    patch: { agent_window: {
      episode: ctx.episode, family: exit.family, class: cls, action: exit.action, exit: plainExit(exit), exit_context: ctx.exitContext ?? null,
      opened_at: iso(now), until: iso(until), pnl_pct: pnl == null ? null : r2(pnl), boot_id: ctx.bootId ?? null,
    } },
  };
}

/** The usable answer to this breach, or null. */
export function storedAnswer(row, episode, now) {
  const q = row?.agent_question;
  if (!q?.answer || q.episode !== episode || (q.seq ?? null) !== (row.agent_seq ?? null)) return null;
  return now - ms(q.answer.at) <= AGENT_ANSWER_MAX_AGE_MS ? q.answer : null;
}

/**
 * An answer of the agent for a breached rule. → { accepted, why?, effect, patch?, clamped?, deferral? }
 * effect: "stored" (used when the rule confirms) · "deferred" · "act" (close now, the window's exit) · "none".
 */
export function recordDecision(row, decision, reading, cfg, now, ctx = {}) {
  const act = decision?.action;
  const ep = decision?.episode ?? null;
  const w = ep != null && row.agent_window?.episode === ep ? row.agent_window : null;
  const q = ep != null && row.agent_question?.episode === ep ? row.agent_question : null;
  const d = row.agent_deferral && ep === `defer:${row.agent_deferral.id}` ? row.agent_deferral : null;
  if (act === "defer") {
    const target = w || q || d;
    if (!target) return { accepted: false, why: "no rule breached", effect: "none" };
    if (decision.family != null && decision.family !== target.family) return { accepted: false, why: "answers another rule", effect: "none" };
    if (w || d) {
      const g = grantDeferral(row, w ? { family: w.family, exit: w.exit, exitContext: w.exit_context } : { family: d.family, exit: d.exit, exitContext: d.exit?.exit_context ?? null }, decision, reading, cfg, now, ctx);
      if (g.granted) return { accepted: true, effect: "deferred", patch: g.patch, clamped: g.clamped, deferral: g.deferral };
      return { accepted: false, why: g.why, effect: w ? "act" : "none" };
    }
    const blocked = deferralBlocked(row, q.family, cfg, { ...ctx, now });
    if (blocked) return { accepted: false, why: blocked, effect: "none" };
    return { accepted: true, effect: "stored", patch: { agent_question: { ...q, answer: {
      decision_id: String(decision.decision_id), action: "defer", minutes: fin(decision.minutes), floor_pnl_pct: fin(decision.floor_pnl_pct),
      reason: text(decision.reason), model: decision.model ?? null, at: iso(now),
    } } } };
  }
  if (act === "let_rule_act") {
    if (w) return { accepted: true, effect: "act" };
    if (q) return { accepted: true, effect: "stored", patch: { agent_question: { ...q, answer: { decision_id: String(decision.decision_id), action: "act", reason: text(decision.reason), at: iso(now) } } } };
    return d ? { accepted: true, effect: "none" } : { accepted: false, why: "no rule breached", effect: "none" };
  }
  return { accepted: false, why: "not an answer to a rule breach", effect: "none" };
}

/**
 * What to do with the exit the rules returned on this reading (or null). Verdicts:
 *   none          nothing to do
 *   act           pass the rule's exit on, unchanged
 *   wait          a window is open: no exit now
 *   defer-active  this rule is deferred: no exit now
 *   expired       close now with the returned exit (a window ran out, or a deferral ended and its rule still signals)
 *   floor-hit     close now with the returned exit (the deferral's loss limit, or its end without a usable
 *                 reading); repeats until the position is closed
 * `ended` = { end, deferral } when a deferral ended on this call.
 */
export function gateVerdict(row, exit, reading, cfg, now, ctx = {}) {
  const none = exit ? { verdict: "act", exit } : { verdict: "none" };
  const patch = {};
  let r = row;
  const add = (p) => { Object.assign(patch, p); r = { ...r, ...p }; };
  const out = (v, extra = {}) => ({ ...v, ...extra, ...(Object.keys(patch).length ? { patch } : {}) });
  if (cfg.mode !== "on") return none;

  // A window of an earlier process: dropped, the rule confirms again from live readings.
  if (r.agent_window && r.agent_window.boot_id !== (ctx.bootId ?? null)) add(endWindow(r, now));

  const d = r.agent_deferral;
  const pnl = usable(reading) ? Number(reading.pnl_pct) : null;

  // 1. The loss limit, before anything else. Sticky: once hit, every later call closes too.
  if (d) {
    let hit = d.limit_hit_at != null;
    if (!hit && pnl != null) {
      if (pnl <= d.floor_pnl_pct) {
        const last = ctx.lastReading;
        const unexplained = fin(last?.pnl_pct) != null && Number(last.pnl_pct) - pnl > explainedDrop(last, reading) + UNEXPLAINED_PP;
        if (!unexplained || (d.limit_doubt_at != null && now - ms(d.limit_doubt_at) >= AGENT_LIMIT_RECHECK_MS)) hit = true;
        else if (d.limit_doubt_at == null) add({ agent_deferral: { ...d, limit_doubt_at: iso(now) } });
      } else if (d.limit_doubt_at != null) {
        const { limit_doubt_at: _doubt, ...rest } = d; // eslint-disable-line no-unused-vars
        add({ agent_deferral: rest });
      }
    }
    if (hit) {
      const first = d.limit_hit_at == null;
      if (first) add(makeCloseDue(r, "floor", now, pnl));
      return out({ verdict: "floor-hit", exit: dueExit(r.agent_deferral, pnl) }, first ? { ended: { end: "floor", deferral: d, pnl } } : {});
    }
  }

  // 2. An open window: the confirmed exit runs when it ends. A stop breaks a softer rule's window.
  const w = r.agent_window;
  if (w) {
    if (w.class === "soft" && agentFamilyClass(exit?.family) !== "soft" && exit) {
      if (exit.family !== "harvest") { add(endWindow(r, now)); return out({ verdict: "act", exit }); }
    }
    if (now >= ms(w.until)) {
      add(endWindow(r, now, { timeout: true }));
      return out({ verdict: "expired", exit: latchedExit(w, "no answer from the position agent in time"), window: w });
    }
    return out({ verdict: "wait" });
  }

  // 3. An active deferral.
  if (d) {
    const exitCls = agentFamilyClass(exit?.family);
    const same = exit != null && exit.family === d.family;
    if (exit && exitCls === "stop" && !same) {
      add(endDeferral(r, "harder_rule", now, pnl));
      return out({ verdict: "act", exit }, { ended: { end: "harder_rule", deferral: d, pnl } });
    }
    if (now >= ms(d.until)) {
      if (!usable(reading) && !same) {
        // Nobody can say whether the rule still applies: a stop closes, a softer rule decides on its next reading.
        if (d.class === "stop") {
          add(makeCloseDue(r, "unjudged", now));
          return out({ verdict: "floor-hit", exit: dueExit(r.agent_deferral) }, { ended: { end: "unjudged", deferral: d, pnl: null } });
        }
        add(endDeferral(r, "unjudged", now));
        return out(none, { ended: { end: "unjudged", deferral: d, pnl: null } });
      }
      const end = same ? "expired" : "recovered";
      add(endDeferral(r, end, now, pnl));
      const ended = { ended: { end, deferral: d, pnl } };
      if (!same) return out(none, ended);
      return out({ verdict: "expired", exit: { ...exit, reason: `${exit.reason} (deferred ${Math.round(d.minutes)} min by the position agent)`, confirm_ticks: 1, agent_latched: true, agent_exit_context: d.exit?.exit_context ?? null } }, ended);
    }
    if (same) return out({ verdict: "defer-active" });
  }
  return out(none);
}

/** A window's or deferral's stored exit as an exit object that closes at once; the rule and family stay. */
export function latchedExit(from, note) {
  const { exit_context: context, ...e } = from.exit || {};
  return { ...e, family: from.family, reason: `${e.reason || from.family} (${note})`, confirm_ticks: 1, hold_override: null, agent_latched: true, agent_exit_context: from.exit_context ?? context ?? null };
}

/** Sub-minute housekeeping of an active deferral: which reminder is due (once each), with its patch. */
export function deferralReminder(row, reading, now) {
  const d = row?.agent_deferral;
  if (!d || d.limit_hit_at != null) return null;
  const left = ms(d.until) - now;
  if (d.minutes > 1.5 && left > 0 && left <= 60_000 && !d.reminded_time) return { kind: "time", patch: { agent_deferral: { ...d, reminded_time: true } } };
  if (usable(reading) && !d.reminded_loss && Number(reading.pnl_pct) <= (d.grant_pnl_pct + d.floor_pnl_pct) / 2) return { kind: "loss", patch: { agent_deferral: { ...d, reminded_loss: true } } };
  return null;
}

/** " · 🤖 deferring stop loss 6m (limit −26.5%)" for the rolling message; "" without a deferral. */
export function deferralSuffix(row, now) {
  const d = row?.agent_deferral;
  if (!d) return "";
  const left = Math.max(0, Math.ceil((ms(d.until) - now) / 60_000));
  return ` · 🤖 deferring ${familyLabel(d.family)} ${left}m (limit ${signed(d.floor_pnl_pct)}%)`;
}
export const familyLabel = (family) => String(family || "").replace(/_/g, " ").replace(/\btp\b/, "take-profit").replace(/\boor\b/, "out of range");
export const signed = (v) => (fin(v) == null ? "?" : `${Number(v) < 0 ? "−" : "+"}${Math.abs(Number(v)).toFixed(1)}`);

/** The report row's / scan's `agent` object, or null when the agent never touched the position. */
export function agentRowField(row, mode) {
  if (!row || row.agent_seq == null) return null;
  const d = row.agent_deferral;
  return {
    mode,
    last_look_at: row.agent_last?.at ?? null, last_action: row.agent_last?.action ?? null, last_reason: row.agent_last?.reason ?? null,
    deferral: d ? { family: d.family, until: d.until, floor_pnl_pct: d.floor_pnl_pct } : null,
    window_until: row.agent_window?.until ?? null,
  };
}

/** Perf-record field `agent`, or undefined when nothing happened. An open deferral ends with the close. */
export function agentRecordField(row, now, closePnl = null, closedByAgent = false) {
  if (!row || row.agent_seq == null) return undefined;
  const r = row.agent_deferral && row.agent_deferral.limit_hit_at == null ? { ...row, ...endDeferral(row, closedByAgent ? "agent_close" : "closed", now, closePnl) } : row;
  const h = historyOf(r);
  if (!h.decisions && !h.closes && !h.deferrals.length && !h.windows.count) return undefined;
  return { decisions: h.decisions, closes: h.closes, windows: h.windows, deferrals: h.deferrals, last: row.agent_last ?? null, closed_by_agent: closedByAgent };
}

// ── Tripwire 1 ──────────────────────────────────────────────────────────────
export const AGENT_TRIPWIRE_WORSE = 5;
/**
 * Stop deferrals of one closed position against what the rule would have booked (its PnL at the grant).
 * → next book { worse, scored, seen: [ids], tripped_at }. Deferrals cut by a capital change are not comparable.
 */
export function tripwireNext(book, field, closePnl, now) {
  const b = { worse: fin(book?.worse) ?? 0, scored: fin(book?.scored) ?? 0, seen: Array.isArray(book?.seen) ? [...book.seen] : [], tripped_at: book?.tripped_at ?? null };
  const pnl = fin(closePnl);
  const all = field?.deferrals || [];
  if (pnl == null) return b;
  const cut = all.map((d) => d.ended_by).lastIndexOf("capital_change");
  all.forEach((d, i) => {
    if (d.class !== "stop" || i <= cut || b.seen.includes(d.id) || fin(d.grant_pnl_pct) == null) return;
    b.scored += 1;
    if (pnl < Number(d.grant_pnl_pct)) b.worse += 1;
    b.seen = [...b.seen, d.id].slice(-50);
  });
  if (b.worse >= AGENT_TRIPWIRE_WORSE && !b.tripped_at) b.tripped_at = iso(now);
  return b;
}
