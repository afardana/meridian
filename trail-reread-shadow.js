/**
 * Trailing re-read confirmation — LOG ONLY (2026-12-01, efficiency review E4;
 * docs/experiments/trailing-reread-confirm.md, pass rule registered before any capture).
 *
 * Claim under test: when a trailing-TP threshold is first breached on a trusted, fresh valuation
 * (and the overshoot shortcut does not already fire it), confirming the breach by ONE independent
 * re-read of the same position — at once, through another RPC endpoint where possible, at a slot
 * not older than the first reading's — and closing if it agrees would realise more than the live
 * rule (a second distinct valuation, or the same one standing valuationReconfirmSec): 12.2 s median
 * / 34.6 s p90 from first breach to confirmation for ≈ 0.09 pp (review M6 / M8, n 18).
 *
 * Episode (one open per position):
 *   start   the poller's FIRST registration of a TRAILING_TP signal: registerExitSignal returned
 *           count 1 and did not fire (so not the overshoot shortcut), on a fresh, non-suspect,
 *           management-ready reading, not on HOLD (the hold branch never registers), no capital
 *           re-base pending. One re-read is requested (≤ 1 per position per 60 s, ≤ 2 in flight,
 *           ≤ TRAIL_REREAD_DAILY_CAP per rolling 24 h process-wide; skipped while draining or while
 *           a close is in flight) — see runTrailReread. The first reading's slot is the poller
 *           read's C4 slot facts (lowest / highest slot of its calls, non-enumerable on the read result),
 *           handed down explicitly by index.js; its endpoint is C4's keyless label (helius#k / other#k).
 *   re-read a PLAIN pooled read (tools/pnl.js readPositionValuationIsolated: no minContextSlot,
 *           no endpoint steering). Its result is applied to the episode it was started for (even
 *           after the episode ended): status ok | failed | timeout | stale_slot (answered below
 *           the first reading's highest slot) | unusable | skipped:<why>; `agrees`
 *           = re-read pnl ≤ the threshold at the breach AND within TRAIL_REREAD_AGREE_PP of the
 *           first reading.
 *   end     from readings the live path already has (no extra read):
 *             confirmed   the live rule fired TRAILING_TP (poller registration fired; or the
 *                         management cycle's trailing exit) — signal pnl + time recorded
 *             cancelled   the live streak was cleared by a fresh, trusted, ready poller reading
 *                         with no exit signal and pnl ABOVE the threshold at the breach
 *             superseded  another rule's signal on a fresh reading / the position closed by any
 *                         other path / HOLD set
 *             unresolved  cleared by a suspect, repeated or not-ready reading, or by a trusted
 *                         reading at or under the threshold with no trailing exit; a new first
 *                         breach restarted the streak; a restart; open TRAIL_REREAD_MAX_OPEN_MS;
 *                         the mode switched off
 *
 * The only write is `pos.trail_reread_shadow`. No rule module reads it (test-guarded); in modes
 * off / shadow the re-read's figures reach nothing but this field (tools/pnl.js
 * readPositionValuationIsolated). Mode enforce (2026-12-17): trail-reread-enforce.js closes the
 * position on an agreeing re-read; the episode then carries enforced / fired_by_reread and ends
 * `fired_by_reread` at the close (the helpers at the end of this file are its pure half).
 * In-memory: the per-position last re-read time, the in-flight count, this process's boot id.
 *
 * Leaf module: rule-mode.js only.
 */
import { modeFor } from "./rule-mode.js";

export const TRAIL_REREAD_AGREE_PP = 0.5;
export const TRAIL_REREAD_TIMEOUT_MS = 4_000;
export const TRAIL_REREAD_MIN_GAP_MS = 60_000;
export const TRAIL_REREAD_MAX_IN_FLIGHT = 2;
/** At most this many re-reads start per rolling 24 h, process-wide (≈ 2 a day expected). */
export const TRAIL_REREAD_DAILY_CAP = 20;
export const TRAIL_REREAD_DAY_MS = 24 * 60 * 60_000;
export const TRAIL_REREAD_MAX_OPEN_MS = 15 * 60_000;
export const TRAIL_REREAD_RECENT = 12;
export const TRAIL_REREAD_OUTCOMES = Object.freeze(["confirmed", "cancelled", "superseded", "unresolved", "fired_by_reread"]);
/** The live reason of an episode the enforce path closed on its agreeing re-read. */
export const TRAIL_REREAD_FIRED_REASON = "closed on the agreeing re-read (trailRereadShadowMode=enforce)";
/** Accepted values of the mode key as stored (anything else reads as shadow). */
export const TRAIL_REREAD_STORED_MODES = Object.freeze(["off", "shadow", "enforce"]);
/**
 * Enforce (2026-12-17, operator): how long the close on an agreeing re-read may wait for the
 * poller tick (or owner-discovery read) that is running when the re-read answers. Past it the
 * enforce path does nothing and the live rule decides. Never longer.
 */
export const TRAIL_REREAD_ENFORCE_WAIT_MS = 3_000;
export const TRAIL_REREAD_ENFORCE_WAIT_STEP_MS = 100;

/** { mode: off | shadow | enforce } — absent and any unknown value read as shadow (rule-mode.js). */
export function trailRereadConfig(mgmt = {}) {
  return { mode: modeFor("trailRereadShadowMode", mgmt?.trailRereadShadowMode) };
}

const fin = (v) => (v == null || v === "" ? null : Number.isFinite(Number(v)) ? Number(v) : null);
const r2 = (v) => (v == null ? null : Math.round(Number(v) * 100) / 100);
const r4 = (v) => (v == null ? null : Math.round(Number(v) * 1e4) / 1e4);
const iso = (ms) => { const d = new Date(ms); return Number.isFinite(d.getTime()) ? d.toISOString() : null; };
const msOf = (v) => (typeof v === "number" ? v : Date.parse(v));

// ── In-memory (per process) ──────────────────────────────────────────────────────────────────
export const TRAIL_REREAD_BOOT_ID = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const _lastRereadAt = new Map(); // position → ms of the last re-read started
let _inFlight = 0;
let _startedAt = []; // ms of the re-reads started in the last 24 h (≤ TRAIL_REREAD_DAILY_CAP)
// The re-read's own counters (it is NOT a valuation read: valuation-slot.js [SLOT_STATS] never sees it).
const _stats = { started: 0, skipped: 0, settled: 0, dropped_after_close: 0 };
export function _resetTrailRereadForTests() { _lastRereadAt.clear(); _inFlight = 0; _startedAt = []; _stats.started = 0; _stats.skipped = 0; _stats.settled = 0; _stats.dropped_after_close = 0; }
/** A re-read answered for a position that had already closed: dropped (no write), counted here. */
export function noteTrailRereadDroppedAfterClose() { _stats.dropped_after_close++; }
export function trailRereadInFlight() { return _inFlight; }
export function trailRereadStats() { return { ..._stats, in_flight: _inFlight, started_24h: _startedAt.length }; }
/** The underlying read settled (success, failure or after a timeout): free its in-flight slot. */
export function releaseTrailReread() { _inFlight = Math.max(0, _inFlight - 1); _stats.settled++; }

/**
 * May a re-read start now? Reserves the slot when it may (caller must release it once the read
 * settles). Returns { ok: true } or { ok: false, reason }.
 */
export function planTrailReread(address, nowMs, { draining = false, closeInFlight = false } = {}) {
  const skip = (reason) => { _stats.skipped++; return { ok: false, reason }; };
  if (draining) return skip("draining");
  if (closeInFlight) return skip("close_in_flight");
  const last = _lastRereadAt.get(address);
  if (last != null && nowMs - last < TRAIL_REREAD_MIN_GAP_MS) return skip("rate_limit");
  if (_inFlight >= TRAIL_REREAD_MAX_IN_FLIGHT) return skip("in_flight_cap");
  _startedAt = _startedAt.filter((t) => nowMs - t < TRAIL_REREAD_DAY_MS);
  if (_startedAt.length >= TRAIL_REREAD_DAILY_CAP) return skip("daily_cap");
  _lastRereadAt.set(address, nowMs);
  if (_lastRereadAt.size > 256) _lastRereadAt.delete(_lastRereadAt.keys().next().value);
  _startedAt.push(nowMs);
  _inFlight++;
  _stats.started++;
  return { ok: true };
}

// ── Store ────────────────────────────────────────────────────────────────────────────────────
const emptyCounts = () => ({ confirmed: 0, cancelled: 0, superseded: 0, unresolved: 0, reread_ok: 0, reread_not_ok: 0, agrees: 0, disagrees: 0, contradicted: 0, dropped: 0 });
const emptyStore = () => ({ episodes: 0, recent: [], open: null, counts: emptyCounts() });
const cloneStore = (s) => (s && typeof s === "object"
  ? { episodes: Number(s.episodes) || 0, recent: Array.isArray(s.recent) ? s.recent.map((e) => ({ ...e })) : [], open: s.open ? { ...s.open } : null, counts: { ...emptyCounts(), ...(s.counts || {}) } }
  : null);

/** Is this observation the poller's first registration of a trailing signal on a trusted reading? */
export function isTrailFirstBreach(obs) {
  if (!obs || obs.kind !== "reading" || obs.source !== "poller") return false;
  const reg = obs.registration;
  return obs.exit?.action === "TRAILING_TP" && reg != null && reg.fire !== true && reg.stale !== true && Number(reg.count) === 1
    && obs.fresh === true && obs.suspect !== true && obs.ready !== false && obs.capitalRebasePending !== true
    && fin(obs.pnl) != null && fin(obs.exit.threshold_pnl_pct) != null;
}

function endEpisode(s, outcome, reason, nowMs, extra = {}) {
  const ep = { ...s.open, ...extra };
  ep.live_outcome = outcome;
  ep.live_reason = reason;
  ep.ended_at = iso(nowMs);
  const started = msOf(ep.first_at);
  ep.duration_s = Number.isFinite(started) ? Math.max(0, Math.round((nowMs - started) / 1000)) : null;
  s.counts[outcome] = (s.counts[outcome] ?? 0) + 1;
  s.recent = [...s.recent, ep];
  if (s.recent.length > TRAIL_REREAD_RECENT) { s.counts.dropped += s.recent.length - TRAIL_REREAD_RECENT; s.recent = s.recent.slice(-TRAIL_REREAD_RECENT); }
  s.open = null;
  return ep;
}

/** The status a re-read still pending at the close gets (not usable): its result can no longer be written. */
export const TRAIL_REREAD_CLOSED_PENDING = "unresolved:closed_before_result";
/** The status of an episode whose opening save failed (not usable): no re-read was started. */
export const TRAIL_REREAD_SAVE_FAILED = "unresolved:save_failed";

/** Every episode of `s` (open or kept) still waiting for its re-read → closed_before_result. Mutates `s`. */
function closePendingRereads(s) {
  let n = 0;
  for (const ep of [...(s.recent || []), ...(s.open ? [s.open] : [])]) {
    if (ep && ep.reread_status === "pending") { ep.reread_status = TRAIL_REREAD_CLOSED_PENDING; s.counts.reread_not_ok++; n++; }
  }
  return n;
}

/**
 * The save right after an episode opened failed: its re-read is never started (the in-flight slot
 * is released by the caller). Mark the episode `unresolved:save_failed` IN MEMORY so a later
 * successful save never persists a stale "pending". Returns true when an episode was marked.
 */
export function markTrailRereadSaveFailed(pos, firstAt) {
  const s = pos?.trail_reread_shadow;
  if (!s || typeof s !== "object") return false;
  for (const ep of [...(Array.isArray(s.recent) ? s.recent : []), ...(s.open ? [s.open] : [])]) {
    if (ep && ep.first_at === firstAt && ep.reread_status === "pending") {
      ep.reread_status = TRAIL_REREAD_SAVE_FAILED;
      if (s.counts && typeof s.counts === "object") s.counts.reread_not_ok = (Number(s.counts.reread_not_ok) || 0) + 1;
      return true;
    }
  }
  return false;
}

/**
 * Pure step for one observation. `obs` = { kind: "reading" | "not_ready" | "closed" | "hold" |
 * "mode_off", source: "poller" | "management", fresh, suspect, ready, pnl, activeBin, readSlot,
 * readSlotMax, readEndpoint (the poller read's C4 slot facts), capitalSol, capitalRebasePending, peakPct, exit: { action, threshold_pnl_pct,
 * peak_pnl_pct } | null, registration: { fire, count, action, stale } | null, gate: { draining,
 * closeInFlight } }. Returns { store, changed, events: [{ type, episode }], launch }.
 * `launch` = { first_at } when a re-read must be started (its in-flight slot is reserved).
 */
export function stepTrailReread(store, address, obs, nowMs, { bootId = TRAIL_REREAD_BOOT_ID } = {}) {
  let s = cloneStore(store);
  const events = [];
  let changed = false;
  const end = (outcome, reason, extra) => { events.push({ type: "end", episode: endEpisode(s, outcome, reason, nowMs, extra) }); changed = true; };

  if (s?.open) {
    if (s.open.boot !== bootId) {
      // The re-read of an episode from an earlier process can never arrive.
      const lost = s.open.reread_status === "pending";
      if (lost) s.counts.reread_not_ok++;
      end("unresolved", "restart", lost ? { reread_status: "failed", reread_reason: "restart" } : {});
    }
    else if (nowMs - msOf(s.open.first_at) > TRAIL_REREAD_MAX_OPEN_MS) end("unresolved", "open 15 min without an end");
  }
  const kind = obs?.kind;
  if (kind === "mode_off") { if (s?.open) end("unresolved", "trailRereadShadowMode=off"); return { store: s, changed, events, launch: null }; }
  if (kind === "closed") {
    if (s?.open) {
      if (s.open.fired_by_reread === true) end("fired_by_reread", TRAIL_REREAD_FIRED_REASON);
      else end("superseded", "closed by another path");
    }
    if (s && closePendingRereads(s) > 0) changed = true;
    return { store: s, changed, events, launch: null };
  }
  if (kind === "hold") { if (s?.open) end("superseded", "HOLD set"); return { store: s, changed, events, launch: null }; }
  if (kind === "not_ready") { if (s?.open) end("unresolved", "live streak cleared by a reading that is not management-ready"); return { store: s, changed, events, launch: null }; }
  if (kind !== "reading") return { store: s, changed, events, launch: null };

  const action = obs.exit?.action ?? null;
  const reg = obs.registration ?? null;
  const pnl = fin(obs.pnl);
  if (s?.open) {
    const ep = s.open;
    if (obs.source === "management") {
      if (action === "TRAILING_TP") end("confirmed", "management cycle trailing exit", { live_signal_at: iso(nowMs), live_signal_pnl_pct: r2(pnl), live_signal_source: "management", delay_ms: Math.max(0, nowMs - msOf(ep.first_at)) });
      else if (action) end("superseded", `other exit signal: ${action}`);
    } else if (action === "TRAILING_TP") {
      if (reg?.fire === true) {
        end("confirmed", "live confirmation fired", { live_signal_at: iso(nowMs), live_signal_pnl_pct: r2(pnl), live_signal_source: "poller", delay_ms: Math.max(0, nowMs - msOf(ep.first_at)) });
      } else if (reg && reg.stale !== true && Number(reg.count) === 1 && obs.fresh === true) {
        end("unresolved", "a new first breach restarted the live streak");
      }
    } else if (action) {
      if (obs.fresh === true && reg?.stale !== true) end("superseded", `other exit signal: ${action}`);
    } else {
      // No exit signal: registerExitSignal cleared the live streak (whatever the freshness).
      const threshold = fin(ep.threshold_pct);
      if (obs.fresh === true && obs.suspect !== true && obs.ready !== false && pnl != null && threshold != null && pnl > threshold) {
        end("cancelled", "next trusted reading above the threshold", { cancel_pnl_pct: r2(pnl), cancel_at: iso(nowMs) });
      } else {
        const why = obs.fresh !== true ? "a repeated reading" : obs.suspect === true ? "a suspect reading" : "a trusted reading at or under the threshold with no trailing exit";
        end("unresolved", `live streak cleared by ${why}`);
      }
    }
  }

  let launch = null;
  if (!s?.open && isTrailFirstBreach(obs)) {
    if (!s) s = emptyStore();
    const plan = planTrailReread(address, nowMs, obs.gate || {});
    const ep = {
      first_at: iso(nowMs),
      boot: bootId,
      first_pnl_pct: r2(pnl),
      threshold_pct: r2(obs.exit.threshold_pnl_pct),
      peak_pct: r2(fin(obs.exit.peak_pnl_pct) ?? fin(obs.peakPct)),
      active_bin: fin(obs.activeBin),
      first_slot: fin(obs.readSlot),
      first_slot_max: fin(obs.readSlotMax) ?? fin(obs.readSlot),
      endpoint_first: obs.readEndpoint ?? null,
      capital_sol: fin(obs.capitalSol),
      reread_status: plan.ok ? "pending" : `skipped:${plan.reason}`,
      reread_reason: null,
      reread_at: null, reread_pnl_pct: null, reread_slot: null, endpoint_reread: null, reread_lag_ms: null, reread_active_bin: null,
      slot_check: null, slot_delta: null, endpoint_known: null, endpoint_differs: null, agrees: null, gap_pp: null,
      live_outcome: null, live_reason: null, live_signal_at: null, live_signal_pnl_pct: null, live_signal_source: null, delay_ms: null,
      ended_at: null, duration_s: null,
    };
    s.open = ep;
    s.episodes++;
    if (!plan.ok) s.counts.reread_not_ok++;
    events.push({ type: "start", episode: { ...ep } });
    changed = true;
    if (plan.ok) launch = { first_at: ep.first_at };
  }
  return { store: s, changed, events, launch };
}

/**
 * Classify a re-read result against its episode. `result` = readPositionValuationIsolated's (or
 * { status: "timeout" }), plus `at` (ms) and `lag_ms`. Pure.
 */
export function classifyReread(ep, result) {
  const status = result?.status;
  const out = {
    reread_at: result?.at != null ? iso(result.at) : null,
    reread_lag_ms: fin(result?.lag_ms),
    reread_pnl_pct: fin(result?.pnl_pct) != null ? r2(result.pnl_pct) : null,
    reread_slot: fin(result?.slot),
    endpoint_reread: result?.endpoint ?? null,
    reread_active_bin: fin(result?.active_bin),
    reread_reason: result?.reason ?? null,
    slot_check: null, slot_delta: null, endpoint_known: false, endpoint_differs: null, agrees: null, gap_pp: null,
  };
  // C4's keyless labels (helius#k / other#k); "unknown" or missing on either side → not known.
  const known = (l) => typeof l === "string" && l !== "" && l !== "unknown";
  out.endpoint_known = known(ep.endpoint_first) && known(out.endpoint_reread);
  out.endpoint_differs = out.endpoint_known ? ep.endpoint_first !== out.endpoint_reread : null;
  if (status === "timeout") return { ...out, reread_status: "timeout" };
  if (status === "skipped") return { ...out, reread_status: `skipped:${result?.reason || "unknown"}` };
  if (status !== "ok") return { ...out, reread_status: status === "unusable" ? "unusable" : "failed" };
  if (out.reread_pnl_pct == null) return { ...out, reread_status: "failed", reread_reason: "no pnl in the re-read" };
  // The re-read must not be older than the first reading: its (lowest) slot is compared with the
  // HIGHEST slot of the first reading's calls (first_slot_max).
  const first = fin(ep.first_slot_max) ?? fin(ep.first_slot);
  if (first != null && out.reread_slot != null) {
    out.slot_check = "slot";
    out.slot_delta = out.reread_slot - first;
    if (out.slot_delta < 0) return { ...out, reread_status: "stale_slot" };
  } else {
    out.slot_check = "time_only";
  }
  const gap = Math.abs(out.reread_pnl_pct - Number(ep.first_pnl_pct));
  out.gap_pp = r4(gap);
  out.agrees = out.reread_pnl_pct <= Number(ep.threshold_pct) + 1e-9 && gap <= TRAIL_REREAD_AGREE_PP + 1e-9;
  return { ...out, reread_status: "ok" };
}

/**
 * Apply a re-read result to the episode started at `firstAt` (open, or already ended and kept in
 * `recent`). Pure. Returns { store, changed, episode }.
 */
export function applyTrailReread(store, firstAt, result) {
  const s = cloneStore(store);
  if (!s) return { store: s, changed: false, episode: null };
  const inOpen = s.open && s.open.first_at === firstAt ? s.open : null;
  const idx = inOpen ? -1 : s.recent.findIndex((e) => e.first_at === firstAt);
  const ep = inOpen || (idx >= 0 ? s.recent[idx] : null);
  if (!ep || ep.reread_status !== "pending") return { store: s, changed: false, episode: null };
  Object.assign(ep, classifyReread(ep, result));
  if (ep.reread_status === "ok") {
    s.counts.reread_ok++;
    if (ep.agrees) s.counts.agrees++; else s.counts.disagrees++;
    if (Number(ep.gap_pp) > TRAIL_REREAD_AGREE_PP) s.counts.contradicted++;
  } else {
    s.counts.reread_not_ok++;
  }
  return { store: s, changed: true, episode: { ...ep } };
}

const pct = (v) => (v == null ? "n/a" : `${Number(v).toFixed(2)}%`);

/** `[TRAIL_REREAD_SHADOW] <pair>: first trailing breach …` — one line per episode at its start. */
export function trailRereadStartLine(pair, ep, mode = "shadow") {
  const what = ep.reread_status === "pending" ? "re-reading once" : `re-read ${ep.reread_status.replace(/^skipped:/, "skipped: ")}`;
  return `[TRAIL_REREAD_SHADOW] ${pair}: first trailing breach at pnl ${pct(ep.first_pnl_pct)} (threshold ${pct(ep.threshold_pct)}, peak ${pct(ep.peak_pct)}, slot ${ep.first_slot ?? "?"}) — ${what} (trailRereadShadowMode=${mode})`;
}

/** `[TRAIL_REREAD_SHADOW] <pair>: episode ended …` — one line per episode at its end. */
export function trailRereadEndLine(pair, ep, mode = "shadow") {
  const rr = ep.reread_status === "ok"
    ? `re-read ok at pnl ${pct(ep.reread_pnl_pct)} (${ep.agrees ? "agrees" : "disagrees"}, gap ${Number(ep.gap_pp).toFixed(2)} pp, ${ep.slot_check === "slot" ? `slot ${ep.slot_delta >= 0 ? "+" : ""}${ep.slot_delta}` : "slot unknown"}, endpoint ${ep.endpoint_differs === true ? "differs" : ep.endpoint_differs === false ? "same" : "unknown"}, ${ep.reread_lag_ms ?? "?"} ms)`
    : `re-read ${ep.reread_status}`;
  const live = ep.live_outcome === "confirmed"
    ? `live signal at pnl ${pct(ep.live_signal_pnl_pct)} after ${Math.round((ep.delay_ms ?? 0) / 100) / 10}s (${ep.live_signal_source})`
    : ep.live_reason;
  return `[TRAIL_REREAD_SHADOW] ${pair}: episode ended ${ep.live_outcome} after ${ep.duration_s ?? "?"}s — ${live}; ${rr} (trailRereadShadowMode=${mode})`;
}

/**
 * Feed one observation into `pos.trail_reread_shadow` (created on the first episode; absent until
 * then). Mutates that field only. Returns { changed, lines, launch }. Mode off: an open episode
 * ends `unresolved`, nothing new starts.
 */
export function advanceTrailRereadShadow(pos, address, obs, mgmt = {}, nowMs = Date.now()) {
  if (!pos || pos.closed && obs?.kind !== "closed") return { changed: false, lines: [], launch: null };
  const { mode } = trailRereadConfig(mgmt);
  const closing = obs?.kind === "closed"; // the close is finalised whatever the mode
  const o = mode === "off" && !closing ? { kind: "mode_off" } : obs;
  if (mode === "off" && !closing && !pos.trail_reread_shadow?.open) return { changed: false, lines: [], launch: null };
  const r = stepTrailReread(pos.trail_reread_shadow ?? null, address, o, nowMs);
  if (r.store && r.changed) pos.trail_reread_shadow = r.store;
  const pair = obs?.pair || pos.pool_name || address;
  const lines = r.events.map((e) => (e.type === "start" ? trailRereadStartLine(pair, e.episode, mode) : trailRereadEndLine(pair, e.episode, mode)));
  return { changed: r.changed, lines, launch: r.launch };
}

/** At the close: is there an open episode, or a re-read still pending, to finalise? (Read only.) */
export function trailRereadNeedsCloseFinalise(pos) {
  const s = pos?.trail_reread_shadow;
  if (!s || typeof s !== "object") return false;
  return !!s.open || (Array.isArray(s.recent) && s.recent.some((ep) => ep?.reread_status === "pending"));
}

/** Does the position carry an open episode? (Read only.) */
export function hasOpenTrailReread(pos) {
  return !!pos?.trail_reread_shadow?.open;
}

/**
 * Apply a re-read result to `pos.trail_reread_shadow` (applyTrailReread). `dryRun` = only say
 * whether it would change anything (no write). Returns { changed, episode }.
 */
export function applyTrailRereadToPos(pos, firstAt, result, { dryRun = false } = {}) {
  const cur = pos?.trail_reread_shadow;
  if (!cur || typeof cur !== "object") return { changed: false, episode: null };
  const r = applyTrailReread(cur, firstAt, result);
  if (r.changed && !dryRun) pos.trail_reread_shadow = r.store;
  return { changed: r.changed, episode: r.episode };
}

/** Cheap pre-check (no write): would this observation do anything for this position? */
export function trailRereadWants(pos, obs, mgmt = {}) {
  if (!pos || (pos.closed && obs?.kind !== "closed")) return false;
  if (pos.trail_reread_shadow?.open) return true;
  return trailRereadConfig(mgmt).mode !== "off" && isTrailFirstBreach(obs);
}

/**
 * Run one re-read: `read()` (never awaited by the caller), raced against `timeoutMs`; `onResult`
 * gets the result (or { status: "timeout" }) with `at` / `lag_ms`. The in-flight slot is released
 * when `read()` itself settles, not at the timeout. Never throws; returns the race promise.
 */
export function runTrailReread({ read, onResult, timeoutMs = TRAIL_REREAD_TIMEOUT_MS, now = Date.now }) {
  const started = now();
  let timer = null;
  let underlying;
  try { underlying = Promise.resolve(read()); } catch (e) { underlying = Promise.resolve({ status: "failed", reason: String(e?.message || e) }); }
  const settled = underlying.then((r) => r, (e) => ({ status: "failed", reason: String(e?.message || e) }));
  settled.finally(() => releaseTrailReread()).catch(() => {});
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ status: "timeout", reason: `no answer within ${timeoutMs} ms` }), timeoutMs);
    if (typeof timer?.unref === "function") timer.unref();
  });
  return Promise.race([settled, timeout]).then((result) => {
    if (timer) clearTimeout(timer);
    const at = now();
    try { onResult({ ...(result || {}), at, lag_ms: at - started }); } catch { /* log only */ }
  }).catch(() => {});
}

/** Perf-record field: null without an episode; an episode still open at the close ends `superseded` (closed). */
export function trailRereadRecordField(pos, nowMs = Date.now()) {
  const s = pos?.trail_reread_shadow;
  if (!s || typeof s !== "object") return null;
  const c = cloneStore(s);
  if (c.open) {
    if (c.open.fired_by_reread === true) endEpisode(c, "fired_by_reread", TRAIL_REREAD_FIRED_REASON, nowMs);
    else endEpisode(c, "superseded", "closed by another path", nowMs);
  }
  closePendingRereads(c); // a re-read still in flight at the close is never "pending" in the record
  return c;
}

// ── Enforce (2026-12-17, operator approval; docs/experiments/trailing-reread-confirm.md) ────────
//
// In mode enforce an AGREEING usable re-read closes the position at once, as if the second
// distinct valuation had confirmed the breach — through the poller's own close path (index.js +
// trail-reread-enforce.js). Everything below is pure; no rule module reads the episode.

/** The episode with `firstAt` (open first, then the kept ones), or null. Read only. */
export function findTrailRereadEpisode(pos, firstAt) {
  const s = pos?.trail_reread_shadow;
  if (!s || typeof s !== "object") return null;
  if (s.open && s.open.first_at === firstAt) return s.open;
  return (Array.isArray(s.recent) ? s.recent : []).find((ep) => ep?.first_at === firstAt) || null;
}

/** Does this applied re-read agree in the enforce sense (usable, agrees, gap within X)? Pure. */
export function trailRereadAgreesForEnforce(ep) {
  if (!ep || ep.reread_status !== "ok" || ep.agrees !== true) return false;
  const reread = fin(ep.reread_pnl_pct), threshold = fin(ep.threshold_pct), first = fin(ep.first_pnl_pct);
  if (reread == null || threshold == null || first == null) return false;
  if (ep.slot_check === "slot" && !(Number(ep.slot_delta) >= 0)) return false;
  return reread <= threshold + 1e-9 && Math.abs(reread - first) <= TRAIL_REREAD_AGREE_PP + 1e-9;
}

/**
 * Why the enforce path must NOT close this position on the re-read of episode `firstAt` — or null
 * when it may. State-side conditions only (the process flags are index.js's). Pure.
 * ctx = { firstAt, startedAt (the live streak's pending_exit_started_at at the first breach), mode,
 * graceRemainingMin, profitSuppressed, handsOff, pendingFlow }.
 */
export function trailRereadEnforceBlocker(pos, ctx = {}) {
  if (ctx.mode !== "enforce") return `trailRereadShadowMode=${ctx.mode ?? "?"}`;
  if (!pos) return "position not tracked";
  if (pos.closed) return "position already closed";
  if (pos.hold_mode === true) return "position is on HOLD";
  if (ctx.handsOff === true) return "position is hands-off";
  if (Number(ctx.graceRemainingMin) > 0) return "a profit grace is active";
  if (ctx.profitSuppressed === true) return "profit exits are suppressed for this position";
  if (pos.capital_rebase_pending) return "a capital re-base is pending";
  if (ctx.pendingFlow) return "a bot flow is pending";
  if (pos.hold_resume_rebase) return pos.hold_resume_rebase_reason === "tx_unindexed" ? "a re-base after an unverified re-range is pending" : pos.hold_resume_rebase_reason === "redeposit_basis" ? "a re-base after a PnL % basis switch is pending" : "a hold-release re-base is pending";
  if (pos.trailing_active !== true) return "trailing is no longer armed";
  const ep = pos.trail_reread_shadow?.open;
  if (!ep || ep.first_at !== ctx.firstAt) return "the episode is no longer open (the live rule ended it)";
  if (ep.enforced === true) return "the enforce path already acted on this episode";
  if (!trailRereadAgreesForEnforce(ep)) return "the re-read does not agree";
  if (pos.pending_exit_action !== "TRAILING_TP") return "the live trailing streak is no longer pending";
  if (Number(pos.pending_exit_count) !== 1) return "the live trailing streak is past its first reading";
  if (!ctx.startedAt || pos.pending_exit_started_at !== ctx.startedAt) return "the live trailing streak restarted since the first breach";
  return null;
}

/** Mark the OPEN episode as closed by the enforce path (set right before the close). Mutates `pos`. */
export function markTrailRereadEnforceFire(pos, firstAt, nowMs = Date.now()) {
  const ep = pos?.trail_reread_shadow?.open;
  if (!ep || ep.first_at !== firstAt) return false;
  ep.enforced = true;
  ep.fired_by_reread = true;
  ep.enforce_fired_at = iso(nowMs);
  ep.enforce_declined = null;
  return true;
}

/** Write enforce bookkeeping fields onto the episode `firstAt` (open or kept). Mutates `pos`. */
export function setTrailRereadEnforceFields(pos, firstAt, fields = {}) {
  const ep = findTrailRereadEpisode(pos, firstAt);
  if (!ep) return false;
  Object.assign(ep, fields);
  return true;
}

/**
 * The close reason: the live trailing reason with "confirmed on a second reading" replaced by the
 * re-read (or the re-read appended). Never introduces oor / below / floor / above / volume.
 */
export function trailRereadEnforceReason(baseReason, rereadPnlPct) {
  const base = String(baseReason || "Trailing TP");
  const what = `confirmed by an independent re-read at ${pct(rereadPnlPct)}`;
  if (base.includes("confirmed on a second reading")) return base.replace("confirmed on a second reading", what);
  // trailingOvershootPct 0: the reason has no overshoot clause — put the phrase inside the parenthesis.
  return base.endsWith(")") ? `${base.slice(0, -1)}; ${what})` : `${base}, ${what}`;
}

/** `[TRAIL_REREAD] <pair>: re-read agrees … — closing on the re-read (trailRereadShadowMode=enforce)` */
export function trailRereadEnforceFireLine(pair, ep) {
  return `[TRAIL_REREAD] ${pair}: re-read agrees (pnl ${pct(ep.reread_pnl_pct)} ≤ threshold ${pct(ep.threshold_pct)}, gap ${Number(ep.gap_pp).toFixed(2)} pp) — closing on the re-read (trailRereadShadowMode=enforce)`;
}

/** `[TRAIL_REREAD] <pair>: not closing on the re-read — <why>; the live rule decides (trailRereadShadowMode=enforce)` */
export function trailRereadEnforceDeclineLine(pair, ep, why) {
  const rr = ep?.reread_status === "ok"
    ? `re-read ${ep.agrees ? "agrees" : "disagrees"} at pnl ${pct(ep.reread_pnl_pct)} (threshold ${pct(ep.threshold_pct)}, gap ${ep.gap_pp == null ? "?" : Number(ep.gap_pp).toFixed(2)} pp)`
    : `re-read ${ep?.reread_status ?? "?"}`;
  return `[TRAIL_REREAD] ${pair}: ${rr} — not closing on the re-read: ${why}; the live rule decides (trailRereadShadowMode=enforce)`;
}
