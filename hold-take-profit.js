/**
 * Take profit on HOLD (2026-12-06, operator: "enable the take-profit on held positions").
 *
 * The FIXED take-profit (`takeProfitPct`, 45 % in prod — not the trailing take-profit) also runs
 * on a position on HOLD. It is the third rule (after the TVL exit and the thin-pool hold limit;
 * the operator-armed flow guard is the fourth) that closes a held position, so a wrong reading
 * must never fire it. Ships OFF (`holdTakeProfitMode` absent → off).
 *
 * THE HAZARD (docs/research/2026-12-06-exit-rule-review/TP-held.md): when the operator tops up a
 * held position in the Meteora UI, our PnL reads a large fake gain until Meteora indexes the
 * deposit (minutes). 15 held positions showed two consecutive raw readings ≥ 45 % in ten weeks;
 * ALL were such fakes (the active bin did not move); in one (Fortnite2-SOL wFZJ52bo) the fake
 * level stood ≈ 70 s. The three real crossings (WLFI-SOL 45aCNFig, Jesus-SOL 4d8rbvBQ, CRAWL-SOL
 * 69F2FsPS) climbed step by step with the bin.
 *
 * A reading COUNTS toward a take-profit streak only when all of these hold (index.js
 * checkHoldTakeProfit + state.noteHoldTakeProfitReading feed it; hold-observer.js calls it):
 *   1. usable: management-ready, not suspicious, SOL basis, a finite PnL (the evaluator's
 *      take-profit figure: `effective_pnl_pct` ?? `pnl_pct`), no capital flow pending
 *      (`flow_pending` / `pending_flow`), no capital re-base pending, and not the tick on which
 *      the hold branch booked a capital change, a range change or a percent-basis switch (the
 *      hold branch returns before this rule on that tick — hold-observer.js);
 *   2. CHECKED and ACCEPTED by the held-reading guard (hold-observer.js advanceHeldReadingRef —
 *      its own verdict, not re-implemented): the PnL move since the last accepted reading is
 *      explained by the active-bin move within its 5 pp slack. A reading the guard could not
 *      check (no reference yet — first reading after a restart, a hold set or a capital / range
 *      change — or no bin step) does NOT count (fail closed);
 *   3. SETTLED: the guard's chain of accepted readings (one reference carried from reading to
 *      reading since it was last (re)started — restart, hold set, capital / range change, a gap
 *      over 10 min) is at least SETTLE_MS (15 min, the guard's own persistence time) old. The
 *      guard can only catch a fake that starts AFTER its reference: a chain that starts during an
 *      unindexed top-up compares fake readings with a fake reference, and they all look
 *      "explained" (STONK-SOL 7PuruLVb: the non-held path had accepted the fake as trusted after
 *      60 s and it seeded the guard; the guard alone would have closed it 70 s after the hold).
 *      15 min is how long the guard itself makes an unexplained level wait. In addition, a chain
 *      that has never been under the level on a checked, explained reading ("unanchored") needs
 *      15 min with no reading the guard could not explain (each one restarts that clock). A level
 *      the guard accepted only by persistence starts a new chain (so ≥ 30 min in all);
 *   4. Meteora agrees (only where its figure is on the same basis as ours — the position is not
 *      re-ranged / straddled / re-deposited, i.e. its percent is measured on Meteora's deposits —
 *      and the row carries `pnl_pct_reported`): reported ≥ level − 5 pp. Meteora does not count
 *      an unindexed deposit as profit in its own figure (JIMMY-SOL CYCbgJBm: ours 313 %, theirs
 *      20 %). Skipped when the bases differ or the figure is absent.
 * Proof: every counted reading at/over the level; ≥ 2 distinct valuations (an unchanged one counts
 * again after 30 s) AND ≥ confirmSec (60) since the streak began; one counted reading under the
 * level resets; a pause > 3 min restarts; readings that do not count neither advance nor reset.
 * Not while: a profit grace is active (adoption window or a straddle's `profit_grace_until`, as
 * for the normal take-profit), hands-off is in force, the range-harvest profile suppresses
 * profit exits, or the mode is off. The thin-pool limit's operator exemption does not matter.
 *
 * Leaf module (imports only rule-mode.js). Pure decision pieces; the in-memory chain lives in
 * index.js, the streak on the position (`hold_take_profit`, state.js).
 */

import { modeFor } from "./rule-mode.js";

export const HOLD_TAKE_PROFIT_HOLD_OVERRIDE = "take_profit";
export const HOLD_TP_DEFAULT_CONFIRM_SEC = 60;
export const HOLD_TP_MIN_CONFIRM_SEC = 15;
export const HOLD_TP_MIN_VALUATIONS = 2;
/** An unchanged valuation counts as a second one only after this long (as the thin-pool limit). */
export const HOLD_TP_RECONFIRM_MS = 30_000;
/** No counted reading for longer than this starts the streak over. */
export const HOLD_TP_MAX_GAP_MS = 3 * 60_000;
/** Meteora's own figure may sit this far under the level (rounding, fee timing) and still agree. */
export const HOLD_TP_REPORTED_SLACK_PP = 5;
/** A chain counts only once it is this old (and, unanchored, undisputed this long) — the guard's HELD_READING_PERSIST_MS. */
export const HOLD_TP_SETTLE_MS = 15 * 60_000;

const fin = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const finAny = (v) => (v == null || v === "" || typeof v === "boolean" ? null : Number.isFinite(Number(v)) ? Number(v) : null);

/**
 * The level in force: `holdTakeProfitPct` when it is a finite number > 0; absent / null → follow
 * `takeProfitPct` (when that is a finite number > 0); anything else → no level (the rule is inert).
 */
export function holdTakeProfitLevel(mgmt = {}) {
  const own = mgmt?.holdTakeProfitPct;
  if (own !== undefined && own !== null) {
    const n = finAny(own);
    return n != null && n > 0 ? { pct: n, source: "holdTakeProfitPct" } : { pct: null, source: null, reason: `holdTakeProfitPct ${JSON.stringify(own)} is not a number > 0` };
  }
  const tp = finAny(mgmt?.takeProfitPct);
  return tp != null && tp > 0 ? { pct: tp, source: "takeProfitPct" } : { pct: null, source: null, reason: "takeProfitPct is not a number > 0" };
}

export function holdTakeProfitConfig(mgmt = {}) {
  const mode = modeFor("holdTakeProfitMode", mgmt?.holdTakeProfitMode);
  const level = holdTakeProfitLevel(mgmt);
  const sec = finAny(mgmt?.holdTakeProfitConfirmSec);
  return {
    mode,
    levelPct: level.pct,
    levelSource: level.source,
    levelReason: level.reason ?? null,
    confirmSec: sec != null && sec >= HOLD_TP_MIN_CONFIRM_SEC ? sec : HOLD_TP_DEFAULT_CONFIRM_SEC,
  };
}

/** Is the rule able to close (mode enforce AND a level in force)? hold-override.js reads this. */
export function holdTakeProfitEnforcing(mgmt = {}) {
  const c = holdTakeProfitConfig(mgmt);
  return c.mode === "enforce" && c.levelPct != null;
}

/**
 * The profit grace (state.js profitGraceRemainingMin > 0), as a pure function of the position
 * (test/hold-take-profit.test.js pins it to state.js). For hold-override.js, which cannot import
 * state.js (cycle).
 */
export function profitGraceActive(pos, mgmt = {}, nowMs = Date.now()) {
  const graceMin = Number(mgmt?.adoptedProfitGraceMinutes ?? 0);
  if (graceMin > 0 && pos?.adopted && pos?.adopted_at && !pos.profit_grace_released_at) {
    const el = (nowMs - new Date(pos.adopted_at).getTime()) / 60_000;
    if (Number.isFinite(el) && graceMin - el > 0) return true;
  }
  const until = pos?.profit_grace_until ? new Date(pos.profit_grace_until).getTime() : 0;
  return Number.isFinite(until) && until > nowMs;
}

/** Card field (scan row + dashboard-report row): the level in force for a held position in enforce, else null. */
export function holdTakeProfitCardFields(tracked, mgmt = {}) {
  const c = holdTakeProfitConfig(mgmt);
  return { hold_take_profit_pct: tracked?.hold_mode === true && c.mode === "enforce" ? c.levelPct : null };
}

/**
 * Advance the in-memory chain of one held position with the guard's verdict for this reading.
 * Pure. `prev` = { id, start, since, anchored } | null; `guard` = hold-observer.js
 * heldReadingVerdict ({ checked, plausible, chain_at, accepted_by_persistence }); `pnl` the reading.
 *   start    — when this chain began (as seen here): the settle clock
 *   since    — start, moved to the last disputed reading while the chain is unanchored
 *   anchored — a checked, explained reading of this chain was under the level
 */
export function advanceTpChain(prev, guard, pnl, levelPct, nowMs) {
  if (!guard || fin(pnl) == null || fin(levelPct) == null) return prev ?? null;
  const below = pnl < levelPct;
  // A new reference (unchecked reading): this reading starts a chain. Its level proves nothing (it
  // may be an unindexed top-up), so the chain is not anchored by it.
  if (!guard.checked) return guard.chain_at != null ? { id: guard.chain_at, start: nowMs, since: nowMs, anchored: false } : null;
  // A chain this module has not seen start (e.g. seeded from the last trusted non-held valuation, or
  // after a reset of the in-memory map): it starts here.
  const c = prev && prev.id === guard.chain_at ? { ...prev } : { id: guard.chain_at, start: nowMs, since: nowMs, anchored: false };
  // An unexplained level the guard accepted after 15 min: a new origin, the settle clock starts again.
  if (guard.accepted_by_persistence) return { id: c.id, start: nowMs, since: nowMs, anchored: false };
  if (guard.plausible && below) c.anchored = true;
  // A reading the guard could not explain: the chain's reference is disputed. An unanchored chain's
  // undisputed clock starts again; an anchored chain stays anchored (its reference was reached from
  // under the level by explained steps; the unexplained reading was simply not taken).
  if (!guard.plausible && !c.anchored) c.since = nowMs;
  return c;
}

/** Is the chain settled for a reading at/over the level? { ok, min (minutes it has stood) } */
export function chainSettled(chain, nowMs) {
  if (!chain) return { ok: false, min: 0 };
  const age = nowMs - Number(chain.start ?? chain.since);
  const quiet = nowMs - Number(chain.since);
  const ok = age >= HOLD_TP_SETTLE_MS && (chain.anchored === true || quiet >= HOLD_TP_SETTLE_MS);
  return { ok, min: Math.floor(Math.max(0, Math.min(age, chain.anchored ? age : quiet)) / 60_000) };
}

/** Usability of the row for the take-profit figure. { ok, pnl, reason, cause } */
export function holdTakeProfitReading(p, tracked = null) {
  if (!p || typeof p !== "object") return { ok: false, cause: "no_valuation", reason: "no valuation" };
  const eff = finAny(p.effective_pnl_pct);
  const pnl = eff != null ? eff : finAny(p.pnl_pct);
  const base = { pnl, bin: finAny(p.active_bin), key: `${p.pnl_pct}|${p.active_bin ?? ""}|${p.total_value_usd ?? ""}` };
  if (p.pnl_management_ready === false) return { ...base, ok: false, cause: "not_ready", reason: "the valuation is not management-ready" };
  if (p.pnl_pct_suspicious === true) return { ...base, ok: false, cause: "suspicious", reason: "the valuation is flagged suspicious" };
  if (p.pnl_basis != null && p.pnl_basis !== "sol") return { ...base, ok: false, cause: "basis", reason: `the pnl basis is ${p.pnl_basis}` };
  if (pnl == null || finAny(p.pnl_pct) == null) return { ...base, ok: false, cause: "no_pnl", reason: "the pnl is not a finite number" };
  if (p.flow_pending === true || tracked?.pending_flow) return { ...base, ok: false, cause: "flow_pending", reason: "a capital flow is pending" };
  if (tracked?.capital_rebase_pending) return { ...base, ok: false, cause: "capital_rebase", reason: "a capital re-base is pending" };
  return { ...base, ok: true };
}

/**
 * Meteora's own figure check (point 4 of the header). `sameBasis` = our percent is on Meteora's
 * deposits (caller: !reRangedForPctBasis). { applies, ok, reported }
 */
export function reportedFigureCheck(p, levelPct, sameBasis) {
  const rep = finAny(p?.pnl_pct_reported);
  if (!sameBasis || rep == null) return { applies: false, ok: true, reported: rep };
  return { applies: true, ok: rep >= levelPct - HOLD_TP_REPORTED_SLACK_PP, reported: rep };
}

/**
 * Classify one reading (pure). `ctx` = { guard, chain (after advanceTpChain), graceActive,
 * handsOff, rangeHarvest, sameBasis, nowMs }. Returns
 *   { status: "inert"|"hands_off"|"grace"|"range_harvest"|"not_counted"|"counted", pnl, bin, key,
 *     above, cause?, reason? }
 */
export function classifyHoldTakeProfitReading(p, tracked, cfg, ctx = {}) {
  const level = cfg.levelPct;
  const r = holdTakeProfitReading(p, tracked);
  const above = r.pnl != null && level != null && r.pnl >= level;
  const out = (status, extra = {}) => ({ status, pnl: r.pnl, bin: r.bin, key: r.key, above, ...extra });
  if (level == null) return out("inert", { cause: "no_level", reason: cfg.levelReason || "no level" });
  if (ctx.handsOff) return out("hands_off", { cause: "hands_off", reason: "hands-off is in force (operator)" });
  if (ctx.rangeHarvest) return out("range_harvest", { cause: "range_harvest", reason: "the range-harvest profile suppresses profit exits" });
  if (ctx.graceActive) return out("grace", { cause: "grace", reason: "a profit grace is active" });
  if (!r.ok) return out("not_counted", { cause: r.cause, reason: r.reason });
  const g = ctx.guard;
  if (!g) return out("not_counted", { cause: "no_guard", reason: "the held-reading guard gave no verdict" });
  if (g.no_bin_step) return out("not_counted", { cause: "no_bin_step", reason: "the bin step is unknown, so the move cannot be checked against the price" });
  if (!g.checked) return out("not_counted", { cause: "no_reference", reason: "the held-reading guard has no reference yet (first reading after a restart, a hold set or a capital / range change)" });
  if (!g.plausible) return out("not_counted", { cause: "unexplained", reason: g.reason || "the PnL move is not explained by the price move" });
  if (above) {
    const set = chainSettled(ctx.chain, ctx.nowMs);
    if (!set.ok) {
      return out("not_counted", { cause: "settling", reason: `the guard's reference is too new to prove the level was reached by the price (counted once it has stood ${HOLD_TP_SETTLE_MS / 60_000} min undisputed; ${set.min} min so far)` });
    }
    const rc = reportedFigureCheck(p, level, ctx.sameBasis === true);
    if (!rc.ok) return out("not_counted", { cause: "meteora_disagrees", reason: `Meteora's own figure is ${rc.reported.toFixed(2)}% (under ${level} − ${HOLD_TP_REPORTED_SLACK_PP} pp)` });
  }
  return out("counted");
}

const iso = (ms) => new Date(ms).toISOString();

/** Fresh record summary (perf record field). */
function newSummary(cfg) {
  return { level_pct: cfg.levelPct, mode: cfg.mode, first_streak_at: null, fired_at: null, fire_pnl_pct: null, readings: 0, held_sec: 0, rejected_count: 0, rejected_causes: {} };
}

/**
 * Advance the stored state with one classified reading. Pure.
 * prev = { streak, summary } | null. streak = { count, first_at, last_at, counted_at, last_key,
 * first_pnl_pct, last_pnl_pct, max_pnl_pct, confirmed_at, alerted_at } | null.
 * Any call drops a confirmation stamp (`confirmed_at`) — the caller re-stamps only on the
 * reading that completes the proof, so the stamp never outlives the reading that earned it.
 * Returns { state, event, ready, held_sec, changed, first_cause }:
 *   event: idle | not_counted | hands_off | grace | range_harvest | inert | below | reset |
 *          started | restarted | counted | repeat
 *   first_cause: a cause seen for the first time on this position for a reading at/over the level
 */
export function advanceHoldTakeProfit(prev, obs, cfg, nowMs = Date.now()) {
  const st = prev && typeof prev === "object" ? prev : null;
  let summary = st?.summary ?? null;
  let streak = st?.streak && Number(st.streak.count) > 0 ? { ...st.streak } : null;
  const hadStamp = !!streak?.confirmed_at;
  if (streak) streak.confirmed_at = null;
  const heldSec = (s) => (s ? Math.max(0, (nowMs - new Date(s.first_at).getTime()) / 1000) : 0);
  const pack = (event, extra = {}) => {
    const state = summary || streak ? { streak, summary } : null;
    const changed = JSON.stringify(state) !== JSON.stringify(st);
    return { state, event, ready: false, held_sec: heldSec(streak), changed, first_cause: null, ...extra };
  };
  const reject = (cause) => {
    // A reading at/over the level that did not count: recorded (count + cause) on the summary.
    if (!obs.above) return null;
    summary = summary ? { ...summary, rejected_causes: { ...summary.rejected_causes } } : newSummary(cfg);
    const first = !(cause in summary.rejected_causes);
    summary.rejected_count += 1;
    summary.rejected_causes[cause] = (summary.rejected_causes[cause] || 0) + 1;
    return first ? cause : null;
  };

  // States in which no streak may exist: drop it (and its stamp).
  if (obs.status === "inert" || obs.status === "hands_off" || obs.status === "grace" || obs.status === "range_harvest") {
    streak = null;
    const first = obs.status === "inert" ? null : reject(obs.cause);
    return pack(obs.status, { first_cause: first });
  }
  if (obs.status === "not_counted") {
    const first = reject(obs.cause);
    return pack("not_counted", { first_cause: first, stamp_dropped: hadStamp });
  }
  // Counted.
  const pnl = obs.pnl;
  if (!obs.above) {
    if (!streak) return pack(hadStamp ? "reset" : "below");
    streak = null;
    return pack("reset");
  }
  const lastMs = streak ? new Date(streak.last_at).getTime() : NaN;
  const stale = !!streak && (!Number.isFinite(lastMs) || nowMs - lastMs > HOLD_TP_MAX_GAP_MS || nowMs < lastMs);
  if (!streak || stale) {
    const nowIso = iso(nowMs);
    streak = { count: 1, first_at: nowIso, last_at: nowIso, counted_at: nowIso, last_key: obs.key, first_pnl_pct: pnl, last_pnl_pct: pnl, max_pnl_pct: pnl, confirmed_at: null };
    summary = summary ? { ...summary } : newSummary(cfg);
    if (!summary.first_streak_at) summary.first_streak_at = nowIso;
    summary.level_pct = cfg.levelPct;
    summary.mode = cfg.mode;
    if (!summary.fired_at) { summary.readings = 1; summary.held_sec = 0; }
    return pack(stale ? "restarted" : "started");
  }
  const countedMs = new Date(streak.counted_at).getTime();
  const distinct = obs.key !== streak.last_key || !(nowMs - countedMs < HOLD_TP_RECONFIRM_MS);
  const nowIso = iso(nowMs);
  streak = {
    ...streak,
    last_at: nowIso,
    last_pnl_pct: pnl,
    max_pnl_pct: Math.max(Number(streak.max_pnl_pct), pnl),
    ...(distinct ? { count: streak.count + 1, counted_at: nowIso, last_key: obs.key } : {}),
  };
  const held = heldSec(streak);
  const ready = streak.count >= HOLD_TP_MIN_VALUATIONS && held >= cfg.confirmSec;
  summary = summary ? { ...summary } : newSummary(cfg);
  if (!summary.fired_at) { summary.readings = streak.count; summary.held_sec = Math.round(held); }
  const res = pack(distinct ? "counted" : "repeat");
  return { ...res, ready, held_sec: held };
}

const pct1 = (v) => `${Number(v).toFixed(1)}%`;

/**
 * Canonical close reason. exitFamilyFromReason (exit-family.js) keys on "take profit"; the wording
 * avoids "oor", "below", "floor", "above" and "volume" on purpose: legacy substring scans
 * (pool-memory.js, lessons.js, hivemind.js) read those as out-of-range / volume closes.
 */
export function holdTakeProfitReason({ pnlPct, heldSec, valuations, levelPct }) {
  return `Take profit on HOLD: PnL ${pct1(pnlPct)} at or over ${levelPct}% for ${Math.round(heldSec)}s on ${valuations} valuations (price-explained) — closes a held position (overrides HOLD)`;
}

/** The exit object, same shape the single evaluator emits (state.js finalizeExit). NOT urgent. */
export function buildHoldTakeProfitExit({ pnlPct, heldSec, valuations, levelPct }) {
  return {
    action: "HOLD_TAKE_PROFIT",
    rule: "hold_take_profit",
    family: "take_profit",
    urgent: false, // a calm profit exit: exit-swap guard, slippage cap and close path as for the normal take-profit
    confirm_ticks: 1, // the rule carries its own confirmation (2 valuations, confirmSec)
    hold_override: HOLD_TAKE_PROFIT_HOLD_OVERRIDE,
    reason: holdTakeProfitReason({ pnlPct, heldSec, valuations, levelPct }),
  };
}

/** Text of a cause for the once-per-position-per-cause log line. */
export function heldBackLine({ pair, pnl, levelPct, reason, cause }) {
  const hint = cause === "unexplained" || cause === "meteora_disagrees" || cause === "settling" || cause === "no_reference" ? " (unindexed top-up?)" : "";
  return `[HOLD_TAKE_PROFIT] ${pair}: PnL ${Number(pnl).toFixed(2)}% ≥ ${levelPct}% but ${reason} — not counted${hint}`;
}

/** Perf record field: the summary, or null when nothing happened. */
export function holdTakeProfitRecordField(tracked) {
  const s = tracked?.hold_take_profit?.summary;
  return s && typeof s === "object" ? { ...s, rejected_causes: { ...(s.rejected_causes || {}) } } : null;
}
