/**
 * Stop confirmed on the very next reading — LOG ONLY (2026-12-30; docs/experiments/stop-next-reading-confirm.md,
 * pass rule registered before any capture).
 *
 * Live: a stop-class breach (stop_loss, young_stop, probation_stop, grace_backstop) closes on the second DISTINCT
 * valuation, or on the same one standing valuationReconfirmSec. An episode starts at the first registered breach
 * and records what two alternatives would have done beside it:
 *   A  confirm on the next poller reading, changed or not, when it is still at or under the level and the drop since
 *      the last reading above the level is explained by the active-bin move (crossingIsPlausible: 5 pp slack);
 *   B  (control) every live stop level 1.5 pp tighter, confirmed by the live rule. B runs on every reading, because
 *      its false alarms need no breach of the live level.
 * `a_first` / `b_first` = the first time each would have closed the position; the grade is per position.
 *
 * Episode end (`live.outcome`): confirmed | recovered (a trusted reading above the level) | other_rule | other.
 * A recovered one is followed for 60 min (lowest PnL, PnL at +10 / +30 / +60 min) while its entry is kept.
 *
 * Nothing here changes an exit, a registration, a peak or a message: the only write is `pos.stop_confirm_shadow`
 * (absent until something happens) and no rule reads it (test-guarded). The market-valued PnL is stored under the
 * row's own key, which jsonForModel (market-pnl.js) drops from everything a model reads.
 *
 * Leaf module: hold-thin-limit.js, rule-mode.js, exit-family.js — no state.js import.
 */
import { crossingIsPlausible } from "./hold-thin-limit.js";
import { exitFamilyFromReason } from "./exit-family.js";
import { modeFor } from "./rule-mode.js";

export const STOP_CONFIRM_FAMILIES = Object.freeze(["young_stop", "probation_stop", "stop_loss", "grace_backstop"]); // the evaluator's order
export const STOP_CONFIRM_TIGHTER_PP = 1.5;
export const STOP_CONFIRM_RECENT = 6;
export const STOP_CONFIRM_MARKS_MIN = Object.freeze([10, 30, 60]);
const MARK_LATE_MS = 5 * 60_000;       // a mark without a reading for this long stays null
const MAX_OPEN_MS = 60 * 60_000;       // neither closed nor recovered for this long
const MAX_GAP_MS = 15 * 60_000;        // no trusted reading for this long
const YOUNG_TIMER_MS = 15_000;         // the young-token stop's own timer (state.js)

export const stopConfirmShadowMode = (mgmt = {}) => modeFor("stopConfirmShadowMode", mgmt?.stopConfirmShadowMode);

/** The row's display-only market-valued PnL: recorded, compared with nothing. */
export const rowMarketPct = (row) => row?.pnl_market_pct ?? null;

const fin = (v) => (v == null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));
const r2 = (v) => (fin(v) == null ? null : Math.round(Number(v) * 100) / 100);
const iso = (ms) => new Date(ms).toISOString();
const secs = (from, to) => Math.max(0, Math.round((to - Date.parse(from)) / 1000));
const isStop = (family) => STOP_CONFIRM_FAMILIES.includes(family);

// position → { above: { pnl_pct, bin } | null, b: { family, count }, hit: B's confirmation in this dip | null, youngSince }
// Least recently read first; capped, because a close found only by discovery never clears its entry.
const _mem = new Map();
export const STOP_CONFIRM_MEM_MAX = 256;
export const _stopConfirmMemorySize = () => _mem.size; // tests
function remember(address, mem) {
  _mem.delete(address);
  _mem.set(address, mem);
  if (_mem.size > STOP_CONFIRM_MEM_MAX) _mem.delete(_mem.keys().next().value);
  return mem;
}
export function _resetStopConfirmMemory() { _mem.clear(); } // tests: a restart
const newMem = () => ({ above: null, b: null, hit: null, youngSince: null });

const newStore = () => ({ base_fee_pct: null, a_first: null, b_first: null, episodes: 0, counts: { confirmed: 0, recovered: 0, other_rule: 0, other: 0, a_confirmed: 0 }, open: null, recent: [] });

/** One reading of B: the first live level (evaluator order) that is breached 1.5 pp early, confirmed as registerExitSignal does. */
function advanceB(mem, o, nowMs) {
  const tight = (f) => (o.levels[f] == null ? null : o.levels[f] + STOP_CONFIRM_TIGHTER_PP);
  const under = STOP_CONFIRM_FAMILIES.filter((f) => tight(f) != null && o.pnl <= tight(f));
  const direct = o.source === "management"; // acts on one reading and never touches the live streak
  if (under.includes("young_stop")) mem.youngSince ??= nowMs; else mem.youngSince = null;
  if (!under.length) { if (!direct) { mem.b = null; mem.hit = null; } return; }
  const family = under.find((f) => f !== "young_stop" || nowMs - mem.youngSince >= YOUNG_TIMER_MS);
  if (!family) { if (!direct) mem.b = null; return; }
  if (!direct) {
    if (!o.fresh) return;
    mem.b = mem.b?.family === family ? { family, count: mem.b.count + 1 } : { family, count: 1 };
    if (mem.b.count < o.confirmTicks) return;
  }
  mem.hit ??= { at: iso(nowMs), pnl_pct: r2(o.pnl), level_pct: r2(tight(family)), family, capital_sol: o.capitalSol };
}

/** Closes the open episode; returns it. */
function endEpisode(s, outcome, nowMs, { pnl = null, family = null, why = null, market = null, source = null } = {}) {
  const ep = s.open;
  if (ep.a.confirmed == null) ep.a = { ...ep.a, confirmed: false, why: "no next reading" };
  ep.live = { outcome, at: iso(nowMs), pnl_pct: r2(pnl), family, after_s: secs(ep.first.at, nowMs), pnl_market_pct: r2(market), ...(source ? { source } : {}), ...(why ? { why } : {}) };
  delete ep.last_at;
  if (outcome === "recovered") ep.after = { from: iso(nowMs), next: 0, m10: null, m30: null, m60: null };
  s.counts[outcome]++;
  s.recent = [...s.recent, ep].slice(-STOP_CONFIRM_RECENT);
  s.open = null;
  return ep;
}

/** Follows the recovered episodes. True when one is complete. */
function followUp(s, pnl, nowMs) {
  let done = false;
  for (const ep of s.recent) {
    const a = ep.after;
    if (!a || a.next >= STOP_CONFIRM_MARKS_MIN.length) continue;
    if (pnl < ep.low_pnl_pct) ep.low_pnl_pct = r2(pnl);
    while (a.next < STOP_CONFIRM_MARKS_MIN.length) {
      const late = nowMs - Date.parse(a.from) - STOP_CONFIRM_MARKS_MIN[a.next] * 60_000;
      if (late < 0) break;
      if (late <= MARK_LATE_MS) a[`m${STOP_CONFIRM_MARKS_MIN[a.next]}`] = r2(pnl);
      a.next++;
      if (a.next === STOP_CONFIRM_MARKS_MIN.length) done = true;
    }
  }
  return done;
}
/** The PnL % is on another capital from here on: the marks still missing would not compare. */
const stopFollowUps = (s) => { for (const ep of s?.recent ?? []) if (ep.after && ep.after.next < STOP_CONFIRM_MARKS_MIN.length) ep.after.next = STOP_CONFIRM_MARKS_MIN.length; };

/** Variant A's one look: the poller reading right after the first breach. */
function lookA(s, o, nowMs) {
  const ep = s.open;
  const at = { at: iso(nowMs), after_s: secs(ep.first.at, nowMs), pnl_pct: r2(o.pnl), active_bin: o.bin };
  let why = null;
  if (!o.trusted) why = "reading not trusted";
  else if (o.pnl > ep.level_pct) why = "above the level";
  else if (!ep.above) why = "no reading above the level to compare with";
  else {
    const c = crossingIsPlausible(ep.above, { pnl_pct: o.pnl, bin: o.bin }, o.binStep);
    if (!c.ok) why = c.reason;
  }
  ep.a = { confirmed: !why, ...at, ...(why ? { why } : {}) };
  if (why) return;
  s.counts.a_confirmed++;
  s.a_first ??= { at: at.at, pnl_pct: at.pnl_pct, level_pct: ep.level_pct, family: ep.family, capital_sol: ep.capital_sol };
}

/**
 * One reading, after the live path acted on it. Mutates `pos.stop_confirm_shadow` only.
 * o: { source, ready, trusted, fresh, pnl, bin, binStep, market, levels { family: % }, stopLossPct, confirmTicks,
 *      exit { family, latched } | null, registration { fire, count, stale } | null, capitalSol, capitalPending, baseFeePct }
 * → { changed (an episode started, ended or was completed: save), line }
 */
export function advanceStopConfirmShadow(pos, address, o, mgmt = {}, nowMs = Date.now()) {
  if (stopConfirmShadowMode(mgmt) === "off") return endStopConfirmShadow(pos, address, "mode off", nowMs);
  let s = pos.stop_confirm_shadow ?? null;
  let mem = _mem.get(address);
  if (!mem) {
    mem = newMem();
    if (s?.open) s.open.restarts = (s.open.restarts ?? 0) + 1;
  }
  remember(address, mem);
  let changed = false, ended = null;
  const store = () => { if (!s) s = pos.stop_confirm_shadow = newStore(); s.base_fee_pct ??= o.baseFeePct ?? null; return s; };
  const end = (...a) => { ended = endEpisode(s, ...a); changed = true; };
  const result = () => ({ changed, line: ended ? stopConfirmLine(pos.pool_name || address, ended, s) : null });

  if (o.capitalPending) {
    if (s?.open) end("other", nowMs, { why: "capital change" });
    stopFollowUps(s);
    remember(address, newMem());
    return result();
  }
  const usable = o.ready && o.trusted && o.pnl != null;
  const family = o.exit?.family ?? null;
  const act = { pnl: o.pnl, family, market: o.market, source: o.source };

  if (o.source === "management") { // no look for A, no recovery: it does not touch the live streak. It closes on one reading.
    if (!usable) return result();
    advanceB(mem, o, nowMs);
    if (mem.hit && !store().b_first) { s.b_first = mem.hit; changed = true; }
    if (o.exit && isStop(family)) {
      if (!s?.open) { start(); s.open.a = { confirmed: false, why: "the management cycle closed on the first reading" }; }
      s.open.b ??= mem.hit;
      end("confirmed", nowMs, act);
    } else if (o.exit && s?.open) end("other_rule", nowMs, act);
    return result();
  }

  if (!usable) {
    mem.b = null; // the live streak was cleared as well
    if (s?.open) { if (s.open.a.confirmed == null) lookA(s, { ...o, trusted: false }, nowMs); s.open.cleared = (s.open.cleared ?? 0) + 1; }
    return result();
  }

  advanceB(mem, o, nowMs);
  if (mem.hit && !store().b_first) { s.b_first = mem.hit; changed = true; }
  if (s && followUp(s, o.pnl, nowMs)) changed = true;

  const fired = o.registration?.fire === true;
  const gapMs = s?.open ? nowMs - Date.parse(s.open.last_at) : 0;
  if (gapMs > MAX_GAP_MS) end("other", nowMs, { why: `no trusted reading for ${Math.round(gapMs / 60_000)} min` });
  if (s?.open) {
    const ep = s.open;
    ep.last_at = iso(nowMs);
    ep.readings++;
    if (o.pnl < ep.low_pnl_pct) ep.low_pnl_pct = r2(o.pnl);
    if (ep.a.confirmed == null) lookA(s, o, nowMs);
    ep.b ??= mem.hit;
    if (o.exit?.latched) end("other", nowMs, { ...act, why: "position agent" });
    else if (fired && isStop(family)) end("confirmed", nowMs, act);
    else if (fired) end("other_rule", nowMs, act);
    else if (o.pnl > ep.level_pct) end("recovered", nowMs, act);
    else if (nowMs - Date.parse(ep.first.at) > MAX_OPEN_MS) end("other", nowMs, { ...act, why: "still at or under the level after 60 min" });
    else if (!o.exit) ep.cleared = (ep.cleared ?? 0) + 1; // under the level without an exit: deferred, or the rule is paused
  } else if (o.exit && !o.exit.latched && isStop(family) && o.registration?.stale !== true && (Number(o.registration?.count) === 1 || fired)) {
    start();
    if (fired) { s.open.a = { confirmed: false, why: "the live rule closed on the first reading" }; end("confirmed", nowMs, act); }
  }
  const level = Math.max(...Object.values(o.levels).filter((v) => v != null), o.stopLossPct ?? -Infinity);
  if (o.pnl > level) mem.above = { pnl_pct: o.pnl, bin: o.bin };
  return result();

  function start() {
    const level = o.levels[family] ?? o.stopLossPct;
    const ref = mem.above && level != null && mem.above.pnl_pct > level ? mem.above : null;
    store().episodes++;
    s.open = {
      family, level_pct: r2(level), capital_sol: o.capitalSol, bin_step: o.binStep,
      first: { at: iso(nowMs), pnl_pct: r2(o.pnl), active_bin: o.bin, trusted: true, explained: ref ? crossingIsPlausible(ref, { pnl_pct: o.pnl, bin: o.bin }, o.binStep).ok : null, pnl_market_pct: r2(o.market) },
      above: ref, last_at: iso(nowMs), readings: 1, low_pnl_pct: r2(o.pnl), a: { confirmed: null }, b: mem.hit, live: null,
    };
    changed = true;
  }
}

/** Ends an open episode outside a reading (HOLD, a close, mode off) and forgets the position's memory. */
export function endStopConfirmShadow(pos, address, why, nowMs = Date.now()) {
  _mem.delete(address);
  const s = pos?.stop_confirm_shadow;
  if (!s?.open) return { changed: false, line: null };
  const family = why === "closed" ? closeFamily(pos.close_reason) : null;
  const ep = family && !isStop(family) ? endEpisode(s, "other_rule", nowMs, { family }) : endEpisode(s, "other", nowMs, { family, why });
  return { changed: true, line: stopConfirmLine(pos.pool_name || address, ep, s) };
}
const closeFamily = (reason) => (reason ? exitFamilyFromReason(reason) : null);

/** `[STOP_CONFIRM_SHADOW] …`, one line at the end of an episode. */
export function stopConfirmLine(pair, ep, store) {
  const pct = (v) => (v == null ? "?" : `${Number(v).toFixed(2)}%`);
  const a = ep.a.confirmed ? `the next reading would have confirmed at ${pct(ep.a.pnl_pct)} after ${ep.a.after_s}s` : `the next reading would not have confirmed (${ep.a.why})`;
  const b = ep.b ? `a level ${STOP_CONFIRM_TIGHTER_PP} pp tighter confirmed at ${pct(ep.b.pnl_pct)}` : `a level ${STOP_CONFIRM_TIGHTER_PP} pp tighter did not confirm`;
  const l = ep.live;
  return `[STOP_CONFIRM_SHADOW] ${pair}: ${ep.family} breached at ${pct(ep.first.pnl_pct)} (level ${pct(ep.level_pct)}, pool fee ${store.base_fee_pct ?? "?"}%); ${a}; ${b}; live rule: ${l.outcome.replace("_", " ")}${l.pnl_pct != null ? ` at ${pct(l.pnl_pct)}` : ""} after ${l.after_s}s${l.why ? ` (${l.why})` : ""} (stopConfirmShadowMode=shadow)`;
}

/** Perf-record field: the key is absent when nothing was captured. An episode still open ends with the close. */
export function stopConfirmRecordFields(pos, closeReason = null, nowMs = Date.now()) {
  try {
    if (!pos?.stop_confirm_shadow) return {};
    const copy = { pool_name: pos.pool_name, close_reason: closeReason, stop_confirm_shadow: structuredClone(pos.stop_confirm_shadow) };
    if (copy.stop_confirm_shadow.open) {
      const family = closeFamily(closeReason);
      if (family && !isStop(family)) endEpisode(copy.stop_confirm_shadow, "other_rule", nowMs, { family });
      else endEpisode(copy.stop_confirm_shadow, "other", nowMs, { family, why: "closed" });
    }
    return { stop_confirm_shadow: copy.stop_confirm_shadow };
  } catch { return {}; } // a corrupt stored value must never throw into a close
}
