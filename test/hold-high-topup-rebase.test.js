/**
 * A held high set shortly before a booked capital increase is settled, not only rescaled
 * (2026-11-29).
 *
 * Snowball-SOL 6JRgq7JA (operator, 2026-11-28 WIB): adopted 20:50:29 with ◎1 tracked while the
 * account held ◎1.3911 (part of the deposit not indexed yet); readings at an unchanged bin read
 * 20.09 % / 40 %. HOLD was set 20:50:42, so setPositionHold seeded the held high from the peak
 * confirmed on the inflated reading (20.09 %). At 20:52:56 the reconciler booked ◎1 → ◎1.3911 and
 * rescaled the held high to 14.44 %; the first trusted reading on the new capital was 0.39 %, the
 * real high stayed ≈ 0.8 % for hours, and four give-back alerts measured from 14.44 %.
 * A non-held position's peak already settled at min(rescaled, first trusted reading); now a held
 * high set ≤ 15 min before a capital INCREASE does too.
 */
process.env.OPENAI_API_KEY = "mock-key";
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";
import { test } from "node:test";
import assert from "node:assert/strict";
const S = await import("../state.js");
const CR = await import("../capital-rebase.js");
await S.ensureStateInitialized();

const mgmt = { trailingTakeProfit: true, trailingTriggerPct: 2, trailingDropPct: 1.5, stopLossPct: -15, holdGiveBackAlertPp: 10, holdThinPoolLimitMode: "off", adoptedProfitGraceMinutes: 0 };
const near = (a, b, eps = 0.01) => Math.abs(Number(a) - Number(b)) <= eps;
const C0 = 1, C1 = 1.3911;

let n = 0;
const mk = ({ peak = 20.09, hold = true } = {}) => {
  const P = `HOLDTOPUP_${Date.now()}_${++n}`;
  S.trackPosition({ position: P, pool: "POOL_SNOWBALL", pool_name: "Snowball-SOL", strategy: "spot", amount_sol: C0, initial_value_usd: 70, bin_range: { min: -600, max: -531 }, active_bin: -560, bin_step: 100, entry_tvl: 50000, adopted: true });
  if (peak != null) { S.confirmPeak(P, peak, 2); S.confirmPeak(P, peak, 2); }
  if (hold) S.setPositionHold(P, true);
  return P;
};
const row = (P, pnl, over = {}) => ({
  position: P, pool: "POOL_SNOWBALL", pair: "Snowball-SOL", pnl_pct: pnl, effective_pnl_pct: pnl, in_range: true,
  active_bin: -560, lower_bin: -600, upper_bin: -531, pnl_quality: "valid", pnl_basis: "sol",
  pnl_management_ready: true, pnl_pct_suspicious: false, net_deposit_sol: C0, ...over,
});
const done = (P) => { try { S.closeTrackedPosition(P, "test"); } catch { /* test cleanup */ } };
const minutesAgo = (m) => new Date(Date.now() - m * 60_000).toISOString();

test("Snowball replay: held high seeded on an inflated peak settles to the first reading on the new capital", () => {
  const P = mk();
  try {
    let pos = S.getTrackedPosition(P);
    assert.equal(pos.peak_pnl_pct, 20.09);
    assert.equal(pos.hold_peak_pnl_pct, 20.09, "seeded from the confirmed peak at HOLD");
    pos.hold_peak_at = minutesAgo(2); // HOLD 20:50:42, booking 20:52:56
    // inflated readings while Meteora has not indexed the deposit (not management-ready): nothing booked
    for (const v of [40, 40.1]) {
      assert.equal(S.noteHoldCapitalReading(P, row(P, v, { pnl_management_ready: false, pnl_quality: "extreme_divergence" }), mgmt).capitalChanged, false);
    }
    // 20:52:56: indexed, ◎1 → ◎1.3911; the reading in hand is still on ◎1
    const change = S.noteHoldCapitalReading(P, row(P, 20.09, { net_deposit_sol: C1 }), mgmt);
    assert.deepEqual(change, { capitalChanged: true, settled: false, pending: true });
    pos = S.getTrackedPosition(P);
    assert.ok(near(pos.hold_peak_pnl_pct, 14.44), `rescaled first (got ${pos.hold_peak_pnl_pct})`);
    assert.equal(pos.capital_rebase_pending.hold_peak_recent, true);
    assert.ok(near(pos.capital_rebase_pending.hold_peak_rescaled, 14.44));

    // first trusted reading on ◎1.3911: 0.39 %
    const settle = S.noteHoldCapitalReading(P, row(P, 0.39, { net_deposit_sol: C1 }), mgmt);
    assert.deepEqual(settle, { capitalChanged: false, settled: true, pending: false });
    pos = S.getTrackedPosition(P);
    assert.equal(pos.hold_peak_pnl_pct, 0.39, "held high settled at the first reading on the new capital");
    assert.equal(pos.peak_pnl_pct, 0.39, "peak settled as before");
    assert.equal(pos.hold_giveback_alert_pp, 0);
    assert.equal(pos.hold_giveback_alert_at, null);
    assert.equal(pos.hold_peak_pending, null);
    assert.ok(Date.now() - new Date(pos.hold_peak_at).getTime() < 60_000, "held high re-stamped now");
    assert.equal(pos.hold_mode, true, "HOLD untouched");

    // a later −9 % reading: 9.39 pp from 0.39 — no 10-pp alert (it would have been 23.4 pp from 14.44)
    const g = S.evaluateHoldGiveBack(pos, -9, mgmt);
    assert.equal(g.alert, false);
    assert.equal(g.peak, 0.39);
    assert.ok(near(g.drop_pp, 9.39));
  } finally { done(P); }
});

test("a held high set 2 hours before a top-up is only rescaled; the latch moves as before", () => {
  const P = mk({ peak: 30 });
  try {
    let pos = S.getTrackedPosition(P);
    pos.hold_peak_at = minutesAgo(120);
    S.noteHoldGiveBackAlert(P, 20);
    S.noteHoldCapitalReading(P, row(P, 10, { net_deposit_sol: 1.5 }), mgmt);
    pos = S.getTrackedPosition(P);
    assert.equal(pos.hold_peak_pnl_pct, 20, "30 % on ◎1 is 20 % on ◎1.5");
    assert.equal(pos.hold_giveback_alert_pp, 10, "20 pp on ◎1 → 13.3 pp on ◎1.5 → floor to the 10-pp step");
    assert.equal(pos.capital_rebase_pending.hold_peak_recent, undefined);
    S.noteHoldCapitalReading(P, row(P, 1, { net_deposit_sol: 1.5 }), mgmt);
    pos = S.getTrackedPosition(P);
    assert.equal(pos.capital_rebase_pending, null, "settled");
    assert.equal(pos.hold_peak_pnl_pct, 20, "rescaled only");
    assert.equal(pos.hold_giveback_alert_pp, 10, "latch unchanged by the settle");
    assert.equal(pos.peak_pnl_pct, 1, "peak settles as before");
  } finally { done(P); }
});

test("a capital DECREASE with a recent held high is only rescaled", () => {
  const P = mk({ peak: 4 });
  try {
    S.noteHoldCapitalReading(P, row(P, 3, { net_deposit_sol: 0.6 }), mgmt);
    let pos = S.getTrackedPosition(P);
    assert.ok(near(pos.hold_peak_pnl_pct, 4 / 0.6));
    assert.equal(pos.capital_rebase_pending.hold_peak_recent, undefined);
    S.noteHoldCapitalReading(P, row(P, 0.5, { net_deposit_sol: 0.6 }), mgmt);
    pos = S.getTrackedPosition(P);
    assert.equal(pos.capital_rebase_pending, null);
    assert.ok(near(pos.hold_peak_pnl_pct, 4 / 0.6), "held high stays rescaled");
  } finally { done(P); }
});

test("a first reading on the new capital ABOVE the rescaled held high leaves it at the rescaled value", () => {
  const P = mk({ peak: 2 });
  try {
    S.noteHoldGiveBackAlert(P, 0);
    S.noteHoldCapitalReading(P, row(P, 2, { net_deposit_sol: 2 }), mgmt);
    let pos = S.getTrackedPosition(P);
    assert.equal(pos.hold_peak_pnl_pct, 1);
    const at = pos.hold_peak_at;
    S.noteHoldCapitalReading(P, row(P, 3, { net_deposit_sol: 2 }), mgmt);
    pos = S.getTrackedPosition(P);
    assert.equal(pos.capital_rebase_pending, null);
    assert.equal(pos.hold_peak_pnl_pct, 1, "min(rescaled, reading)");
    assert.equal(pos.hold_peak_at, at, "not re-stamped");
  } finally { done(P); }
});

test("two capital changes before the settle: the flag survives and the settle uses the latest rescaled value", () => {
  const t0 = Date.parse("2026-11-28T13:50:42Z");
  const pos = { hold_mode: true, peak_pnl_pct: 20, hold_peak_pnl_pct: 20, hold_peak_at: new Date(t0).toISOString(), hold_giveback_alert_pp: 10, hold_giveback_alert_at: new Date(t0).toISOString() };
  const m1 = CR.rescaleCapitalReferences(pos, { fromSol: 1, toSol: 2, triggerPct: 2, at: new Date(t0 + 2 * 60_000).toISOString() });
  assert.equal(m1.hold_peak_recent, true);
  assert.equal(m1.hold_peak_rescaled, 10);
  // second change 40 min after the held high (not recent on its own), a decrease: flag kept
  const m2 = CR.rescaleCapitalReferences(pos, { fromSol: 2, toSol: 1.6, triggerPct: 2, at: new Date(t0 + 40 * 60_000).toISOString() });
  assert.equal(m2.hold_peak_recent, true);
  assert.equal(m2.hold_peak_rescaled, 12.5);
  assert.equal(m2.from_sol, 1, "existing marker fields unchanged: first change's from_sol");
  assert.equal(m2.peak_before, 20);
  const s = CR.settleCapitalRebase(pos, 0.4);
  assert.equal(s.hold_peak_before, 12.5);
  assert.equal(s.hold_peak_after, 0.4);
  assert.equal(pos.hold_peak_pnl_pct, 0.4);
  assert.equal(pos.hold_giveback_alert_pp, 0);
  assert.equal(pos.hold_giveback_alert_at, null);
  assert.equal(pos.peak_pnl_pct, 0.4);
});

test("hold released between the change and the settle: no throw, no held-high field written", () => {
  const P = mk();
  try {
    S.noteHoldCapitalReading(P, row(P, 20.09, { net_deposit_sol: C1 }), mgmt);
    assert.equal(S.getTrackedPosition(P).capital_rebase_pending.hold_peak_recent, true);
    S.setPositionHold(P, false);
    const pos = S.getTrackedPosition(P);
    assert.equal(pos.hold_peak_pnl_pct, null);
    const s = CR.settleCapitalRebase(pos, 0.39);
    assert.ok(s);
    assert.equal(s.hold_peak_before, undefined);
    assert.equal(s.hold_peak_after, undefined);
    assert.equal(pos.hold_peak_pnl_pct, null);
    assert.equal(pos.hold_peak_at, null);
  } finally { done(P); }
});

// The pre-change functions, copied verbatim (minus the held-high settle) — the non-held path must match them.
function oldRescale(pos, { fromSol, toSol, triggerPct = null, at = new Date().toISOString() } = {}) {
  const round = (v, dp) => { const m = 10 ** dp; return Math.round(Number(v) * m) / m; };
  const finite = (v) => v != null && Number.isFinite(Number(v));
  const from = Number(fromSol), to = Number(toSol);
  const factor = from > 0 && to > 0 ? from / to : null;
  const prev = pos.capital_rebase_pending && typeof pos.capital_rebase_pending === "object" ? pos.capital_rebase_pending : null;
  const peakBefore = finite(pos.peak_pnl_pct) ? Number(pos.peak_pnl_pct) : null;
  const scale = (v, dp) => (factor != null && finite(v) ? round(Number(v) * factor, dp) : v);
  pos.peak_pnl_pct = factor != null && finite(pos.peak_pnl_pct) ? round(Number(pos.peak_pnl_pct) * factor, 4) : pos.peak_pnl_pct;
  if (pos.hold_peak_pnl_pct != null) pos.hold_peak_pnl_pct = scale(pos.hold_peak_pnl_pct, 4);
  if (pos.mfe_pnl_pct != null) pos.mfe_pnl_pct = scale(pos.mfe_pnl_pct, 2);
  if (pos.mae_pnl_pct != null) pos.mae_pnl_pct = scale(pos.mae_pnl_pct, 2);
  pos.pending_peak_pnl_pct = null; pos.pending_peak_confirm_count = 0; pos.pending_peak_started_at = null;
  if (pos.hold_peak_pending != null) pos.hold_peak_pending = null;
  const trigger = Number(triggerPct);
  if (pos.trailing_active && (!Number.isFinite(trigger) || !(Number(pos.peak_pnl_pct ?? 0) >= trigger))) pos.trailing_active = false;
  pos.pnl_tick_history = []; pos.twap_guard_deferrals = 0;
  pos.pending_exit_action = null; pos.pending_exit_count = 0; pos.pending_exit_started_at = null; pos.pending_exit_context = null;
  pos.stop_loss_violated_since = null; pos.young_stop_violated_since = null;
  const marker = {
    at,
    from_sol: prev && finite(prev.from_sol) ? Number(prev.from_sol) : (finite(fromSol) ? Number(fromSol) : null),
    to_sol: finite(toSol) ? Number(toSol) : null,
    peak_before: prev ? (finite(prev.peak_before) ? Number(prev.peak_before) : null) : peakBefore,
    peak_rescaled: finite(pos.peak_pnl_pct) ? Number(pos.peak_pnl_pct) : null,
  };
  marker.delta_sol = finite(marker.from_sol) && finite(marker.to_sol) ? round(marker.to_sol - marker.from_sol, 4) : null;
  pos.capital_rebase_pending = marker;
  return marker;
}
function oldSettle(pos, readingPct) {
  const finite = (v) => v != null && Number.isFinite(Number(v));
  const marker = pos?.capital_rebase_pending;
  if (!marker || !finite(readingPct)) return null;
  const reading = Number(readingPct);
  const rescaled = finite(marker.peak_rescaled) ? Number(marker.peak_rescaled) : null;
  pos.peak_pnl_pct = rescaled != null ? Math.min(rescaled, reading) : reading;
  pos.pending_peak_pnl_pct = null; pos.pending_peak_confirm_count = 0; pos.pending_peak_started_at = null;
  pos.capital_rebase_pending = null;
  pos.last_capital_rebase = {
    count: (pos.last_capital_rebase ? Number(pos.last_capital_rebase.count) || 1 : 0) + 1,
    at: "T", from_sol: marker.from_sol ?? null, to_sol: marker.to_sol ?? null, delta_sol: marker.delta_sol ?? null,
    peak_before: marker.peak_before ?? null, peak_after: pos.peak_pnl_pct,
  };
  return { ...marker, peak_after: pos.peak_pnl_pct, reading };
}

test("non-held positions: marker, settle result and position identical to the pre-change behaviour", () => {
  const at = "2026-11-28T13:52:56.000Z";
  const base = () => ({ hold_mode: false, hold_peak_pnl_pct: null, hold_peak_at: null, peak_pnl_pct: 6.2, mfe_pnl_pct: 6.5, mae_pnl_pct: -2, trailing_active: true, pending_peak_pnl_pct: 7, pending_peak_confirm_count: 1, hold_giveback_alert_pp: 0 });
  for (const [from, to, reading] of [[1, 1.3911, 0.39], [1, 0.6, 3], [0.3079, 0.6569, 2.58], [1, 2, 10]]) {
    const a = base(), b = base();
    const ma = CR.rescaleCapitalReferences(a, { fromSol: from, toSol: to, triggerPct: 2, at });
    const mb = oldRescale(b, { fromSol: from, toSol: to, triggerPct: 2, at });
    assert.deepEqual(ma, mb);
    assert.deepEqual(a, b);
    // a second change before the settle
    const ma2 = CR.rescaleCapitalReferences(a, { fromSol: to, toSol: to * 1.2, triggerPct: 2, at });
    const mb2 = oldRescale(b, { fromSol: to, toSol: to * 1.2, triggerPct: 2, at });
    assert.deepEqual(ma2, mb2);
    const sa = CR.settleCapitalRebase(a, reading);
    const sb = oldSettle(b, reading);
    assert.deepEqual(sa, sb);
    a.last_capital_rebase.at = "T";
    assert.deepEqual(a, b);
  }
});
