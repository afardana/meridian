// Position liquidity telemetry for dashboard movement views. Kept in full since
// 2026-09-26 (operator: keep all history) — the 72 h prune is disabled unless
// LIQUIDITY_TICK_RETENTION_HOURS is set in .env.
// This is deliberately separate from price_ticks: it records mark-to-market
// value and per-leg USD contributions, not price/bin replay data.
import { query, usePg } from "./pool.js";
import { createRunDeduper, tickGapMs } from "./tick-dedupe.js";

const FLUSH_MS = 15_000;
const BUFFER_LIMIT = 200;
const RETENTION_MS = 72 * 60 * 60 * 1000;

let _buffer = [];
let _flushTimer = null;
let _writeChain = Promise.resolve();
let _lastRetentionAt = 0;
// Efficiency review P5 (2026-12-01): the same run rule as price_ticks' poller rows
// (db/tick-dedupe.js) — of each run of identical samples the first, a heartbeat every 60 s and
// the run's last two samples are written; the last two when the run ends (change, observation gap,
// stale position at the periodic drain, shutdown, lost batch). Nothing stored is deleted.
// Samples come from the poller at most every 2 s (index.js), so the gap threshold is
// TICK_GAP_FACTOR × max(poller interval, 2 s).
const LIQ_MIN_CADENCE_MS = 2_000;
const DEFAULT_LIQ_CADENCE_MS = 3_000;
const _dedupe = createRunDeduper({ gapMs: tickGapMs(DEFAULT_LIQ_CADENCE_MS) });
export function setLiquidityTickCadenceMs(ms) {
  const n = Number(ms);
  if (Number.isFinite(n) && n > 0) _dedupe.setGapMs(tickGapMs(Math.max(n, LIQ_MIN_CADENCE_MS)));
}
let _hooks = null; // test seam (test/tick-store-dedupe.test.js): { enabled, insert, now }
export function __setLiquidityStoreTestHooks(h) { _hooks = h || null; _buffer = []; _dedupe.clear(); _dedupe.setGapMs(tickGapMs(DEFAULT_LIQ_CADENCE_MS)); }
/** Test seam: one periodic drain (stale sweep + drain) on the hook clock. */
export function __liquidityPeriodicDrainForTest() { periodicDrain(); return _writeChain; }
const nowMs = () => (_hooks?.now ? _hooks.now() : Date.now());
function pushRows(rows) { for (const r of rows) _buffer.push(r); }

function finiteOrNull(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

export function recordLiquidityTicks(positions = [], capturedAt = new Date()) {
  try {
    if (!(_hooks?.enabled ?? usePg()) || !Array.isArray(positions)) return;
    for (const position of positions) {
      const liquidityUsd = finiteOrNull(position?.total_value_true_usd);
      if (!position?.position || liquidityUsd == null || liquidityUsd < 0) continue;
      const solPrice = finiteOrNull(position?.sol_price_usd);
      const poolAddress = position.pool ? String(position.pool) : null;
      const pair = position.pair ? String(position.pair) : null;
      const liqX = finiteOrNull(position.liq_x_usd);
      const liqY = finiteOrNull(position.liq_y_usd);
      const quality = position.pnl_quality ? String(position.pnl_quality) : null;
      const valid = position.pnl_quality !== "missing_price" && position.pnl_quality !== "missing_asset_metadata";
      const liquiditySol = solPrice > 0 ? liquidityUsd / solPrice : null;
      const at = capturedAt instanceof Date ? capturedAt.getTime() : Number(capturedAt) || Date.now();
      const row = {
        position_address: String(position.position),
        pool_address: poolAddress,
        pair,
        captured_at: capturedAt,
        liquidity_usd: liquidityUsd,
        liquidity_sol: liquiditySol,
        liq_x_usd: liqX,
        liq_y_usd: liqY,
        valuation_quality: quality,
        value_valid: valid,
      };
      pushRows(_dedupe.offer(row.position_address, [poolAddress, pair, liquidityUsd, liquiditySol, liqX, liqY, quality, valid], at, row));
    }
    if (!_buffer.length) return;
    ensureTimer();
    if (_buffer.length >= BUFFER_LIMIT) drain();
  } catch {
    // Dashboard telemetry must never touch the trading loop.
  }
}

function ensureTimer() {
  if (_flushTimer || _hooks || !usePg()) return; // tests drive the drains themselves
  _flushTimer = setInterval(periodicDrain, FLUSH_MS);
  _flushTimer.unref?.();
}

/** The timer's drain: end the runs of positions not sampled for longer than an observation gap, then drain. */
function periodicDrain() {
  try { pushRows(_dedupe.sweepStale(nowMs())); } catch { /* never throw from the timer */ }
  return drain();
}

function drain() {
  if (!_buffer.length) return _writeChain;
  const batch = _buffer;
  _buffer = [];
  _writeChain = _writeChain
    .then(() => flushBatch(batch))
    .then(() => maybePrune())
    .catch((error) => {
      // End the run of every position with a row in the lost batch: its pending samples are queued
      // and its next sample starts a new run (samples skipped while the batch was in flight survive).
      try { pushRows(_dedupe.endRuns(new Set(batch.map((r) => r.position_address)))); } catch { /* never throw */ }
      console.error("[db] position liquidity tick flush failed (dropped batch):", error.message);
    });
  return _writeChain;
}

async function flushBatch(batch) {
  if (_hooks?.insert) return _hooks.insert(batch);
  const tuples = [];
  const params = [];
  for (let i = 0; i < batch.length; i++) {
    const row = batch[i];
    const base = i * 10;
    tuples.push(`($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7}, $${base + 8}, $${base + 9}, $${base + 10})`);
    params.push(
      row.position_address,
      row.pool_address,
      row.pair,
      row.captured_at,
      row.liquidity_usd,
      row.liquidity_sol,
      row.liq_x_usd,
      row.liq_y_usd,
      row.valuation_quality,
      row.value_valid,
    );
  }
  await query(
    "INSERT INTO position_liquidity_ticks (position_address, pool_address, pair, captured_at, liquidity_usd, liquidity_sol, liq_x_usd, liq_y_usd, valuation_quality, value_valid) VALUES " + tuples.join(", "),
    params,
  );
}

async function maybePrune() {
  const hours = Number(process.env.LIQUIDITY_TICK_RETENTION_HOURS || 0);
  if (!(hours > 0)) return; // keep all history
  const now = Date.now();
  if (now - _lastRetentionAt < 60 * 60 * 1000) return;
  _lastRetentionAt = now;
  await query("DELETE FROM position_liquidity_ticks WHERE captured_at < now() - make_interval(hours => $1::int)", [hours]);
}

/** Shutdown drain: end every open run (its last two samples are written), then drain everything. */
export async function flushLiquidityTicks() {
  try {
    pushRows(_dedupe.endAll());
    drain();
    await _writeChain;
    if (_buffer.length) { drain(); await _writeChain; }
  } catch {
    // Best effort during shutdown.
  } finally {
    if (_flushTimer) clearInterval(_flushTimer);
    _flushTimer = null;
  }
}
