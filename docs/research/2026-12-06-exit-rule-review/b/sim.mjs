// Analysis B — tick-path simulator of the live exit stack + parameter grid.
// node b/sim.mjs  → writes b/results.json
import fs from "node:fs";
import { loadPerf, loadPositions, loadPollerTicks, loadSocketTicks, loadRangeSnapshots } from "./load.mjs";
import { fitLadder, modelValue } from "./operator_trailing_replay.js";

const OUT = new URL("./results.json", import.meta.url).pathname;
const T = (s) => (s ? Date.parse(s) : NaN);
const STUDY_FROM = T("2026-09-26T00:00:00Z");
const HOLDOUT_FROM = T("2026-11-09T00:00:00Z");
const RECONFIRM_FROM = T("2026-10-05T00:00:00Z");
const STOP_PAUSE_FROM = T("2026-10-17T00:00:00Z");
const MGMT_MS = 180_000;
const TP45_FROM = T("2026-11-07T00:00:00Z"); // inferred: TP closes at 20 % until 11-03; ≥ 20.5 % held without TP from 11-11

const LATENCY_MS = 15_000;
const RECONFIRM_MS = 30_000;
const GAP_MS = 180_000;
const REPRO_MS = 180_000;
const HORIZON_MS = 6 * 3600_000;
const PATH_GAP_MS = 15 * 60_000;
const GAS = 0.00002;
const MIN = 60_000;

export function liveTrail(t) {
  if (t < T("2026-11-25T10:29:00Z")) return { trig: 2, drop: 1.5 };
  if (t < T("2026-11-28T15:19:00Z")) return { trig: 2, drop: 1.0 };
  return { trig: 2.1, drop: 1.0 };
}

// ── variants (fixed before any result was looked at) ─────────────────────────
export const VARIANTS = [];
for (const sl of [-8, -10, -12, -20, null]) VARIANTS.push({ id: `SL_${sl ?? "none"}`, rule: "stop", sl, changes: "stop_loss" });
for (const trig of [1.5, 2.1, 3, 4]) for (const drop of [0.75, 1.0, 1.5, 2.5]) VARIANTS.push({ id: `TR_${trig}_${drop}`, rule: "trailing", trail: { trig, drop }, changes: "trailing_tp" });
for (const k of [0.2, 0.33]) VARIANTS.push({ id: `TRk_${k}`, rule: "trailing", trail: { trig: 2.1, drop: null, k }, changes: "trailing_tp" });
for (const w of [15, 30, 120, null]) VARIANTS.push({ id: `OORB_${w ?? "none"}`, rule: "oor_below", oorB: w, changes: "oor_below" });
for (const g of [0, 15, 30]) VARIANTS.push({ id: `GA_${g}`, rule: "grace", adoptGrace: g, changes: null });
for (const g of [0, 15, 30]) VARIANTS.push({ id: `GS_${g}`, rule: "grace", straddleGrace: g, changes: null });
VARIANTS.push({ id: "G_stop_active", rule: "grace", stopPaused: false, changes: null });
VARIANTS.push({ id: "G_stop_paused", rule: "grace", stopPaused: true, changes: null });
for (const tp of [20, 30, 45, null]) VARIANTS.push({ id: `TP_${tp ?? "none"}`, rule: "tp", tp, changes: "take_profit" });

const BASE = { id: "BASE" };
function params(V, t) {
  const lt = liveTrail(t);
  const tr = V.trail ?? lt;
  return {
    sl: "sl" in V ? V.sl : -15,
    trig: tr.trig,
    drop: (peak) => (tr.drop != null ? tr.drop : Math.max(1.0, tr.k * peak)),
    tp: "tp" in V ? V.tp : (t < TP45_FROM ? 20 : 45),
    oorB: "oorB" in V ? V.oorB : 60,
    stopPaused: "stopPaused" in V ? V.stopPaused : t >= STOP_PAUSE_FROM,
  };
}

const MODELLED = new Set(["young_stop", "stop_loss", "trailing_tp", "take_profit", "harvest", "oor_above", "oor_above_unfilled", "oor_below"]);
const RULE_FAMILY = { YOUNG: "young_stop", STOP: "stop_loss", TRAIL: "trailing_tp", TP: "take_profit", HARVEST: "harvest", PUMPED: "oor_above", UNFILLED: "oor_above_unfilled", OORB: "oor_below", OORA: "oor_above" };

// ── readings ─────────────────────────────────────────────────────────────────
function buildReadings(tk, from, to, binStep) {
  const rows = [];
  for (let i = 0; i < tk.t.length; i++) {
    const t = tk.t[i];
    if (t < from - 1) continue; if (t > to + 1000) break;
    const p = tk.p[i]; if (!Number.isFinite(p)) continue;
    rows.push({ t, a: Number.isFinite(tk.a[i]) ? tk.a[i] : null, p });
  }
  // suspect flags (assessValuation-like)
  let ref = null, held = null, lastKey = null;
  const guard = { ref: null, since: null };
  for (const r of rows) {
    const key = `${r.p}|${r.a}`;
    r.newVal = key !== lastKey; lastKey = key;
    let dir = null;
    if (ref) {
      const j = r.p - ref.p;
      const binFell = r.a != null && ref.a != null ? ref.a - r.a : 0;
      if (j > 15) dir = "up";
      else if (j >= 2 && binFell >= 3) dir = "up";
      else if (j < -15 && r.a != null && ref.a != null && r.a >= ref.a) dir = "down";
    }
    let suspect = false;
    if (dir) {
      const since = held?.dir === dir ? held.since : r.t;
      suspect = r.t - since < (dir === "up" ? 60_000 : 30 * MIN);
      held = suspect ? { dir, since } : null;
    } else held = null;
    // bin-explained guard (robustification, DATA.md): a PnL move more than 5 pp beyond what the
    // active-bin move explains is not trusted until the level has stood 15 min.
    if (!suspect && Number.isFinite(binStep) && binStep > 0) {
      const g = guard;
      let unexplained = false;
      if (g.ref == null) { if (Math.abs(r.p) > 30) unexplained = true; }
      else if (r.a != null && g.ref.a != null) {
        const expl = (100 + g.ref.p) * Math.abs(Math.pow(1 + binStep / 1e4, r.a - g.ref.a) - 1);
        if (Math.abs(r.p - g.ref.p) > expl + 5) unexplained = true;
      }
      if (unexplained) {
        if (g.since == null) g.since = r.t;
        if (r.t - g.since < 15 * MIN) suspect = true; else { g.since = null; }
      } else g.since = null;
      if (!suspect) g.ref = { p: r.p, a: r.a };
    }
    r.suspect = suspect;
    if (!suspect) ref = { p: r.p, a: r.a };
  }
  // events: fresh poller readings (+ 30 s reconfirms), and management-cycle reads every 3 min
  const ev = [];
  let lastFresh = null;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    let fresh = r.newVal;
    if (!fresh && r.t >= RECONFIRM_FROM && lastFresh != null && r.t - lastFresh >= RECONFIRM_MS) fresh = true;
    if (fresh) lastFresh = r.t;
    ev.push({ t: r.t, p: r.p, a: r.a, fresh, suspect: r.suspect, src: "poll", ri: i });
    // synthetic reconfirms inside a long run (runs storage from 12-01)
    const nx = rows[i + 1];
    if (nx && r.t >= RECONFIRM_FROM && nx.t - r.t <= GAP_MS) {
      let k = lastFresh + RECONFIRM_MS;
      while (k < nx.t - 500) { ev.push({ t: k, p: r.p, a: r.a, fresh: true, suspect: r.suspect, src: "poll", ri: i, synth: true }); lastFresh = k; k += RECONFIRM_MS; }
    }
  }
  if (rows.length) {
    let j = 0;
    for (let m = rows[0].t + MGMT_MS; m <= rows[rows.length - 1].t; m += MGMT_MS) {
      while (j + 1 < rows.length && rows[j + 1].t <= m) j++;
      const r = rows[j];
      if (m - r.t > GAP_MS) continue;
      ev.push({ t: m, p: r.p, a: r.a, fresh: true, suspect: r.suspect, src: "mgmt", ri: j });
    }
  }
  ev.sort((x, y) => x.t - y.t || (x.src === "mgmt") - (y.src === "mgmt"));
  return { rows, ev };
}

// ── engine ───────────────────────────────────────────────────────────────────
function rangeAt(u, t) {
  let r = u.ranges[0];
  for (const x of u.ranges) { if (x.t <= t) r = x; else break; }
  return r && r.lo != null ? r : null;
}
function graceAt(u, V, t) {
  let adopted = false, straddle = false;
  const rel = u.released_ms;
  if (u.adopted_ms != null) {
    const g = "adoptGrace" in V ? V.adoptGrace : 60;
    const end = u.adopted_ms + g * MIN;
    adopted = t >= u.adopted_ms && t < end && !(rel != null && rel >= u.adopted_ms && rel < end && t >= rel);
  }
  if (u.straddle_ms != null) {
    const g = "straddleGrace" in V ? V.straddleGrace : 60;
    const end = u.straddle_ms + g * MIN;
    straddle = t >= u.straddle_ms && t < end && !(rel != null && rel >= u.straddle_ms && rel < end && t >= rel);
  }
  return { active: adopted || straddle, adopted };
}

export function runEngine(u, V, events, { stopAt = Infinity } = {}) {
  const st = { peak: 0, pend: null, pc: 0, trail: false, prevGrace: false, act: null, n: 0, oorSince: null, ring: [], youngSince: null, resetPending: false, lastSig: null, lastSigT: null };
  let ri = 0;
  const resets = u.resets;
  for (let e = 0; e < events.length; e++) {
    const ev = events[e];
    if (ev.t >= stopAt) break;
    while (ri < resets.length && resets[ri].t <= ev.t) { st.resetPending = true; st.trail = false; st.act = null; st.n = 0; if (resets[ri].kind === "straddle") { st.oorSince = null; st.ring = []; } ri++; }
    const P = params(V, ev.t);
    const g = graceAt(u, V, ev.t);
    if (ev.suspect) continue;
    if (st.prevGrace && !g.active) { st.peak = ev.p; st.pend = null; st.pc = 0; st.trail = false; }
    st.prevGrace = g.active;
    if (st.resetPending) { st.peak = ev.p; st.pend = null; st.pc = 0; st.resetPending = false; }
    const rng = rangeAt(u, ev.t);
    const a = ev.a;
    // out-of-range clock and frozen-pnl band (state, updated on every reading)
    if (rng && a != null) { if (a < rng.lo || a > rng.hi) { if (st.oorSince == null) st.oorSince = ev.t; } else st.oorSince = null; }
    const ring = st.ring;
    const frozen = ring.length >= 6 && ring.slice(-6).every((v) => Math.abs(v - ev.p) <= 0.05 + 1e-9);
    if (ev.src !== "mgmt") { ring.push(ev.p); if (ring.length > 20) ring.shift(); }
    if (ev.src === "poll" && !ev.fresh) continue;
    // peak confirmation
    if (ev.src === "mgmt") { if (ev.p > st.peak) { st.peak = ev.p; st.pend = null; st.pc = 0; } }
    else if (ev.p <= st.peak) { st.pend = null; st.pc = 0; }
    else { st.pend = st.pend == null ? ev.p : Math.min(st.pend, ev.p); st.pc++; if (st.pc >= 2) { st.peak = Math.max(st.peak, st.pend); st.pend = null; st.pc = 0; } }
    if (!g.active && st.peak >= P.trig) st.trail = true;
    // evaluator
    const p = ev.p;
    const stopPaused = g.active && P.stopPaused;
    let sig = null, immediate = false;
    if (u.young && p <= -10 && !stopPaused) {
      if (st.youngSince == null) st.youngSince = ev.t; else if (ev.t - st.youngSince >= 15_000) sig = "YOUNG";
    } else st.youngSince = null;
    if (!sig && P.sl != null && p <= P.sl && !stopPaused) sig = "STOP";
    if (!sig && !g.active && st.trail) { const thr = st.peak - P.drop(st.peak); if (p <= thr) { sig = "TRAIL"; immediate = thr - p >= 0.5; } }
    if (!sig && !g.active && P.tp != null && p >= P.tp) sig = "TP";
    if (!sig && rng && a != null) {
      const harvestOk = !(u.straddle_ms != null && ev.t < u.straddle_ms);
      if (harvestOk && !g.active && a - rng.hi >= 5 && p >= 1 && frozen) sig = "HARVEST";
      else if (!g.adopted && a > rng.hi + 50) sig = "PUMPED";
      else if (!g.adopted && a > rng.hi + 25 && p < 1) sig = "UNFILLED";
      else if (a < rng.lo && P.oorB != null && st.oorSince != null && ev.t - st.oorSince >= P.oorB * MIN) sig = "OORB";
      else if (a > rng.hi && st.oorSince != null && ev.t - st.oorSince >= 720 * MIN) sig = "OORA";
    }
    if (sig) { st.lastSig = sig; st.lastSigT = ev.t; } else if (ev.src !== "mgmt") { st.lastSig = null; }
    let fire = false;
    if (ev.src === "mgmt" || ev.src === "ext") fire = !!sig;
    else if (!sig) { st.act = null; st.n = 0; }
    else { if (st.act === sig) st.n++; else { st.act = sig; st.n = 1; } fire = immediate || st.n >= 2; if (fire) { st.act = null; st.n = 0; } }
    if (fire) return { fired: true, rule: sig, family: RULE_FAMILY[sig], fire_t: ev.t, fire_e: e, peak: st.peak };
  }
  return { fired: false, st, pending: st.lastSig ? RULE_FAMILY[st.lastSig] : null, pendingT: st.lastSigT };
}

// exit realisation: first own reading ≥ fire + latency (ext: the fire point)
function realise(u, rows, events, res) {
  const ev = events[res.fire_e];
  if (ev.src === "ext") return { t: ev.t, p: ev.p, a: ev.a };
  for (let i = ev.ri; i < rows.length; i++) if (rows[i].t >= res.fire_t + LATENCY_MS && !rows[i].suspect) return { t: rows[i].t, p: rows[i].p, a: rows[i].a };
  const r = rows[ev.ri];
  return { t: ev.t, p: ev.p, a: ev.a ?? r?.a };
}
function exitValue(u, t, p, a) {
  const rng = rangeAt(u, t) || u.ranges[u.ranges.length - 1];
  let share = 0.5;
  if (rng && a != null) share = a > rng.hi ? 0 : a < rng.lo ? 1 : Math.min(1, Math.max(0, (rng.hi - a) / Math.max(1, rng.hi - rng.lo)));
  const cost = share === 0 ? 0 : share * u.C * Math.max(0, 1 + p / 100) * u.slip + GAS;
  return (u.C * p) / 100 - cost;
}

// ── main ─────────────────────────────────────────────────────────────────────
async function main() {
  const perf = loadPerf();
  const P = await loadPositions();
  const study = perf.filter((r) => T(r.recorded_at) >= STUDY_FROM && !r.rebalance_leg);
  const excluded = {};
  const ex = (k) => { excluded[k] = (excluded[k] || 0) + 1; };
  const cand = [];
  for (const r of study) {
    const row = P.get(r.position);
    if (!row) { ex("no_registry_row"); continue; }
    const d = row.data || {};
    if ((d.straddle_count || 0) > 1) { ex("straddled_twice"); continue; }
    const heldAtClose = d.hold_mode === true;
    const released = !heldAtClose && (r.was_held || d.ever_held || d.hold_set_at);
    if (released) { ex("held_then_released_unknown_release_time"); continue; }
    cand.push({ r, row, d, heldAtClose });
  }
  const wanted = new Set(cand.map((c) => c.r.position));
  const pools = new Set(cand.map((c) => c.r.pool));
  for (const row of P.values()) if (pools.has(row.data?.pool)) wanted.add(row.position_address);
  console.error("loading ticks…");
  const ticks = await loadPollerTicks(wanted);
  const sock = await loadSocketTicks();
  const snaps = await loadRangeSnapshots();
  console.error("loaded", ticks.size, sock.size, snaps.size);

  // pool bin paths (socket + every position's poller bins) for the extension
  const poolPath = new Map();
  const addPP = (pool, t, a) => { if (a == null || !Number.isFinite(a)) return; let e = poolPath.get(pool); if (!e) { e = []; poolPath.set(pool, e); } e.push({ t, a }); };
  for (const pool of pools) for (const x of sock.get(pool) || []) addPP(pool, x.t, x.a);
  for (const row of P.values()) {
    const pool = row.data?.pool; if (!pools.has(pool)) continue;
    const tk = ticks.get(row.position_address); if (!tk) continue;
    for (let i = 0; i < tk.t.length; i++) if (Number.isFinite(tk.a[i])) addPP(pool, tk.t[i], tk.a[i]);
  }
  for (const e of poolPath.values()) e.sort((x, y) => x.t - y.t);

  const units = [];
  for (const { r, row, d, heldAtClose } of cand) {
    const tk = ticks.get(r.position);
    if (!tk || tk.t.length < 5) { ex("no_ticks"); continue; }
    const close_ms = Number.isFinite(T(d.closed_at)) ? T(d.closed_at) : T(r.recorded_at);
    const owner = r.owner ? r.owner : r.adopted === true ? "operator" : "bot";
    const C = Number(r.amount_sol || d.amount_sol);
    if (!(C > 0)) { ex("no_capital"); continue; }
    let end_ms = close_ms;
    if (heldAtClose) {
      const hs = T(d.hold_set_at);
      if (!Number.isFinite(hs)) { ex("held_at_close_no_set_time"); continue; }
      end_ms = Math.min(hs, close_ms);
    }
    // slip ratio
    let slip = 0.003;
    const sr = r.exit_swap?.sol_received, es = r.exit_slippage_sol;
    if (Number.isFinite(sr) && Number.isFinite(es) && sr + es > 0.001) { const x = es / (sr + es); if (x >= 0 && x <= 0.2) slip = Math.max(x, 0.0005); }
    // range timeline
    const S = snaps.get(r.position) || [];
    const E = Array.isArray(d.rebalance_events) ? d.rebalance_events.filter((x) => Array.isArray(x.to) && Number.isFinite(T(x.at))) : [];
    const finalR = { lo: Number(row.lower_bin ?? d.bin_range?.min), hi: Number(row.upper_bin ?? d.bin_range?.max) };
    const straddle_ms = (d.straddle_count || 0) === 1 && Number.isFinite(T(d.straddled_at)) ? T(d.straddled_at) : null;
    let init = E.length && Array.isArray(E[0].from) ? { lo: E[0].from[0], hi: E[0].from[1] } : S.length ? { lo: S[0].lo, hi: S[0].hi } : finalR;
    if (straddle_ms != null && !E.length && !(S.length && S[0].t < straddle_ms)) init = { lo: null, hi: null };
    const ranges = [{ t: -Infinity, ...init }];
    const changes = [];
    for (const x of E) changes.push({ t: T(x.at), lo: x.to[0], hi: x.to[1], kind: "rerange" });
    if (straddle_ms != null) { const after = S.find((s) => s.t > straddle_ms + 1000); changes.push({ t: straddle_ms, lo: after ? after.lo : finalR.lo, hi: after ? after.hi : finalR.hi, kind: "straddle" }); }
    if (!changes.length) { let prev = init; for (const s of S) if (s.lo !== prev.lo || s.hi !== prev.hi) { changes.push({ t: s.t, lo: s.lo, hi: s.hi, kind: "snapshot" }); prev = s; } }
    changes.sort((a, b) => a.t - b.t);
    for (const c of changes) ranges.push({ t: c.t, lo: c.lo, hi: c.hi });
    const resets = changes.filter((c) => c.kind !== "snapshot").map((c) => ({ t: c.t, kind: c.kind }));
    const adopted_ms = owner === "operator" ? (Number.isFinite(T(d.adopted_at)) ? T(d.adopted_at) : T(r.adopted_at)) : null;
    const tokAge = Number(d.token_age_hours_at_deploy);
    const start = tk.t[0];
    const { rows, ev } = buildReadings(tk, start, close_ms, Number(r.bin_step || d.bin_step));
    if (rows.length < 5) { ex("few_readings"); continue; }
    const last = [...rows].reverse().find((x) => !x.suspect) || rows[rows.length - 1];
    const recP = Number(r.pnl_pct);
    const mism = Math.abs(last.p - recP);
    if (!heldAtClose && mism > 5) { ex("last_tick_vs_record_gt5pp"); continue; }
    units.push({
      position: r.position, pool: r.pool, pair: r.pool_name, owner, period: close_ms >= HOLDOUT_FROM ? "holdout" : "discovery",
      C, close_ms, end_ms, preHold: heldAtClose, family: r.exit_family || "other", recP, rec_net: r.pnl_sol_net, slip,
      rec_value: (C * recP) / 100 - Math.max(0, r.exit_slippage_sol || 0) - GAS,
      adopted_ms: Number.isFinite(adopted_ms) ? adopted_ms : null, released_ms: Number.isFinite(T(d.profit_grace_released_at)) ? T(d.profit_grace_released_at) : null,
      straddle_ms, young: owner === "bot" && Number.isFinite(tokAge) && tokAge < 12, bin_step: Number(r.bin_step || d.bin_step),
      ranges, resets, rows, ev, fees: Number(r.fees_sol_true) || 0, mism,
      post: r.post_close || null, exit_quality: r.post_close?.exit_quality ?? r.exit_quality ?? null,
    });
  }
  console.error("units", units.length, excluded);

  // per-unit: baseline + variants
  const out = [];
  for (const u of units) {
    const { rows, ev } = u;
    const stop = u.end_ms + 1;
    const lastAt = (t) => { let x = null; for (const r of rows) { if (r.t <= t + 5000) { if (!r.suspect) x = r; } else break; } return x || rows[rows.length - 1]; };
    const closeR = lastAt(u.end_ms);
    const liveValue = u.preHold ? u.rec_value : exitValue(u, closeR.t, closeR.p, closeR.a);
    const b = runEngine(u, BASE, ev, { stopAt: stop });
    let base;
    if (b.fired) { const x = realise(u, rows, ev, b); base = { fired: true, rule: b.family, t: b.fire_t, value: exitValue(u, x.t, x.p, x.a), p: x.p }; }
    else base = { fired: false, value: liveValue };
    // reproduction
    let repro;
    if (u.preHold) repro = !b.fired;
    else if (MODELLED.has(u.family) && !b.fired) repro = b.pending === u.family && b.pendingT >= u.close_ms - REPRO_MS;
    else if (MODELLED.has(u.family)) repro = b.fired && Math.abs(b.fire_t - u.close_ms) <= REPRO_MS && (b.family === u.family || (u.family === "oor_above" && (b.family === "oor_above")));
    else repro = !b.fired || b.fire_t >= u.close_ms - REPRO_MS;
    const baseValue = repro ? (b.fired && MODELLED.has(u.family) ? base.value : liveValue) : base.value;
    // model fit for the extension (lazy)
    let fitC = undefined, pathC = undefined;
    const getFit = () => {
      if (fitC !== undefined) return fitC;
      const rng = rangeAt(u, u.close_ms) || u.ranges[u.ranges.length - 1];
      const lastChange = Math.max(rows[0].t, ...u.resets.map((x) => x.t).filter((t) => t < u.close_ms));
      const pts = rows.filter((x) => !x.suspect && x.t >= Math.max(lastChange, u.close_ms - 120 * MIN) && x.t <= u.close_ms).map((x) => ({ t: x.t, a: x.a, pnl: x.p }));
      const f = rng && rng.lo != null && Number.isFinite(u.bin_step) ? fitLadder(pts, { lo: rng.lo, hi: rng.hi, bin_step: u.bin_step, C: u.C, fees: u.fees }, { a: closeR.a, pnl: closeR.p }) : null;
      fitC = f && f.mad_pp <= 1.0 ? f : null;
      return fitC;
    };
    const getPath = () => {
      if (pathC !== undefined) return pathC;
      const pp = poolPath.get(u.pool) || [];
      const fit = getFit();
      if (!fit) return (pathC = null);
      const V0 = modelValue(fit, closeR.a).V;
      const pts = [];
      let prevT = u.close_ms, prevA = closeR.a;
      for (const x of pp) {
        if (x.t <= u.close_ms) continue;
        if (x.t > u.close_ms + HORIZON_MS) break;
        if (x.t - prevT > PATH_GAP_MS) break;
        if (x.a === prevA && x.t - prevT < 5000) continue;
        pts.push({ t: x.t, a: x.a, p: closeR.p + (100 * (modelValue(fit, x.a).V - V0)) / u.C, fresh: true, suspect: false, src: "ext" });
        prevT = x.t; prevA = x.a;
      }
      return (pathC = pts);
    };
    const vres = {};
    for (const V of VARIANTS) {
      const r = runEngine(u, V, ev, { stopAt: stop });
      let o;
      if (r.fired) {
        const x = realise(u, rows, ev, r);
        if (b.fired && repro && r.family === b.family && Math.abs(r.fire_t - b.fire_t) < 1000) o = { kind: "same", value: baseValue };
        else o = { kind: r.fire_t < u.close_ms - 1000 ? "early" : "own", rule: r.family, t: x.t, value: exitValue(u, x.t, x.p, x.a), p: x.p };
      } else if (u.preHold) o = { kind: "live_hold", value: liveValue };
      else if (r.pending && r.pending === u.family && r.pendingT >= u.close_ms - REPRO_MS && MODELLED.has(u.family)) o = { kind: "imposed_pending", value: baseValue };
      else if (V.changes && V.changes === u.family && MODELLED.has(u.family)) {
        const path = getPath();
        if (!path) o = { kind: "censored_no_model", value: baseValue };
        else if (!path.length) o = { kind: "censored_no_path", value: baseValue };
        else {
          const evs = ev.concat(path.map((x) => ({ ...x })));
          const r2 = runEngine(u, V, evs, {});
          if (r2.fired && evs[r2.fire_e].src === "ext") { const x = evs[r2.fire_e]; o = { kind: "ext", rule: r2.family, t: x.t, value: exitValue(u, x.t, x.p, x.a), p: x.p, ext_min: (x.t - u.close_ms) / MIN }; }
          else if (r2.fired) { const x = realise(u, rows, ev, r2); o = { kind: "own", rule: r2.family, t: x.t, value: exitValue(u, x.t, x.p, x.a), p: x.p }; }
          else { const x = path[path.length - 1]; o = { kind: "ext_censored", t: x.t, value: exitValue(u, x.t, x.p, x.a), p: x.p, ext_min: (x.t - u.close_ms) / MIN }; }
        }
      } else o = { kind: "imposed", value: baseValue };
      o.delta = o.value - baseValue;
      if (o.kind === "same" || o.kind === "imposed" || o.kind === "imposed_pending" || o.kind === "live_hold" || o.kind.startsWith("censored")) o.delta = o.kind.startsWith("censored") ? 0 : 0;
      vres[V.id] = o;
    }
    out.push({
      position: u.position, pair: u.pair, owner: u.owner, period: u.period, close_ms: u.close_ms, C: u.C, family: u.family, preHold: u.preHold,
      straddled: u.straddle_ms != null, adopted: u.adopted_ms != null, young: u.young, recP: u.recP, mism: +u.mism.toFixed(2),
      base: { ...base, repro, liveValue, baseValue, close_dt_s: b.fired ? Math.round((b.fire_t - u.close_ms) / 1000) : null },
      pending: b.fired ? null : b.pending, fit_ok: fitC === undefined ? null : !!fitC, path_n: pathC ? pathC.length : null, post: u.post, exit_quality: u.exit_quality,
      v: vres,
    });
  }
  fs.writeFileSync(OUT, JSON.stringify({ excluded, variants: VARIANTS.map((v) => v.id), units: out }));
  console.error("wrote", OUT, out.length);
}
main().catch((e) => { console.error(e); process.exit(1); });
