/**
 * Pool memory — persistent deploy history per pool.
 *
 * Keyed by pool address. Automatically updated when positions close
 * (via recordPerformance in lessons.js). Agent can query before deploying.
 */

import { log } from "./logger.js";
import { config } from "./config.js";

import { dataPath } from "./repo-root.js";
import { makeDocStore, registerDocStorePreFlush } from "./db/doc-store.js";
import { archiveHistory, archiveHistoryStrict } from "./db/history-archive.js";
import { usePg } from "./db/pool.js";
import { exitFamilyFromReason } from "./exit-family.js";
import { chronologicalIndex } from "./chronological-index.js";
import { lowYieldCooldownHours } from "./low-yield-guard.js";

const POOL_MEMORY_FILE = dataPath("pool-memory.json");
const MAX_NOTE_LENGTH = 280;
const _store = makeDocStore("pool-memory", POOL_MEMORY_FILE, () => ({}));

// ─── Rejected-candidate snapshots (offline replay/backtest data) ───────────
// Dedicated doc store — kept OUT of the main pool-memory doc so screening's
// per-cycle writes don't bloat the (already-hot) deploy-history document.
const REJECTED_CANDIDATES_FILE = dataPath("rejected-candidates.json");
const REJECTED_MAX_SNAPS_PER_POOL = 12; // ring buffer per pool
const REJECTED_MAX_REASONS = 5; // last few rejection reasons kept
const REJECTED_MAX_POOLS = 400; // evict oldest last_seen beyond this
const _rejectedStore = makeDocStore("rejected-candidates", REJECTED_CANDIDATES_FILE, () => ({}));

function sanitizeStoredNote(text, maxLen = MAX_NOTE_LENGTH) {
  if (text == null) return null;
  const cleaned = String(text)
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/[<>`]/g, "")
    .trim()
    .slice(0, maxLen);
  return cleaned || null;
}

function load() { return _store.get(); }

// ─── Save batching (2026-12-01, efficiency review P1) ──────────────────────
// Every writer below ends in save(db), and a save writes the WHOLE document. The management
// cycle records one snapshot per open position, so it wrote the document once per position:
// 38 MB of JSON serialised and upserted per open position per cycle, measured as 0.3 s of
// blocked event loop per position. Inside withPoolMemoryBatch() a save only stages the change
// (readers see it at once; load() returns the same object) and the document is written ONCE
// when the outermost batch ends. A batch that stays open with unwritten changes for
// POOL_MEMORY_BATCH_MAX_OPEN_MS is written anyway, so a stalled caller cannot hold back the
// writes of other code paths for long.
export const POOL_MEMORY_BATCH_MAX_OPEN_MS = 30_000;
let _batchDepth = 0;
let _batchDirty = false;
let _batchTimer = null;

function writeStaged() {
  if (!_batchDirty) return false;
  _store.set(_store.get());
  _batchDirty = false; // only once the store has taken it (the json backend can throw)
  return true;
}
// A shutdown flush (flushAllDocStores) must not leave an open batch's changes behind.
registerDocStorePreFlush(writeStaged);

function save(data) {
  if (_batchDepth > 0) {
    _store.stage(data);
    _batchDirty = true;
    return;
  }
  _store.set(data);
}

/**
 * Run `fn` with pool-memory saves batched into one write at the end (also when `fn` throws).
 * Batches nest; only the outermost one writes. Returns what `fn` returns.
 */
export async function withPoolMemoryBatch(fn) {
  _batchDepth++;
  if (_batchDepth === 1) {
    _batchTimer = setInterval(() => { try { writeStaged(); } catch { /* next tick or the batch end retries */ } }, POOL_MEMORY_BATCH_MAX_OPEN_MS);
    if (typeof _batchTimer?.unref === "function") _batchTimer.unref();
  }
  try {
    return await fn();
  } finally {
    _batchDepth--;
    if (_batchDepth === 0) {
      if (_batchTimer) { clearInterval(_batchTimer); _batchTimer = null; }
      // A failed write here must not replace fn's own result or error; the change stays
      // staged and dirty, and the next save (or the shutdown flush) writes it.
      try { writeStaged(); } catch (err) { console.error(`[pool-memory] batch write failed (kept in memory): ${err.message}`); }
    }
  }
}

/** { depth, dirty } of the save batch — tests and diagnostics. */
export function poolMemoryBatchState() {
  return { depth: _batchDepth, dirty: _batchDirty, store: _store.stats() };
}

function isOorCloseReason(reason) {
  const text = String(reason || "").trim().toLowerCase();
  return text === "oor" ||
    text.includes("out of range") ||
    text.includes("oor") ||
    text.includes("above range") ||
    text.includes("below range");
}

function isOorBelowCloseReason(reason) {
  const text = String(reason || "").trim().toLowerCase();
  return text.includes("below") || text === "oor" || (text.includes("oor") && !text.includes("above"));
}

function isAdjustedWinRateExcludedReason(reason) {
  const text = String(reason || "").trim().toLowerCase();
  return text.includes("out of range") ||
    text.includes("pumped far above range") ||
    text === "oor" ||
    text.includes("oor");
}

// Never shortens an active cooldown (2026-11-27): when the existing cooldown_until is later
// than the new one, both it and its reason are kept and the existing time is returned.
function setPoolCooldown(entry, hours, reason) {
  const nowMs = Date.now();
  const newMs = nowMs + hours * 60 * 60 * 1000;
  const existingMs = entry.cooldown_until ? new Date(entry.cooldown_until).getTime() : NaN;
  if (Number.isFinite(existingMs) && existingMs > newMs) {
    return entry.cooldown_until;
  }
  const cooldownUntil = new Date(newMs).toISOString();
  entry.cooldown_until = cooldownUntil;
  entry.cooldown_reason = reason;
  return cooldownUntil;
}

function setBaseMintCooldown(db, baseMint, hours, reason) {
  if (!baseMint) return null;
  const cooldownUntil = new Date(Date.now() + hours * 60 * 60 * 1000).toISOString();
  for (const entry of Object.values(db)) {
    if (entry?.base_mint === baseMint) {
      entry.base_mint_cooldown_until = cooldownUntil;
      entry.base_mint_cooldown_reason = reason;
    }
  }
  return cooldownUntil;
}

// ─── Write ─────────────────────────────────────────────────────

/**
 * Record a closed deploy into pool-memory.json.
 * Called automatically from recordPerformance() in lessons.js.
 *
 * @param {string} poolAddress
 * @param {Object} deployData
 * @param {string} deployData.pool_name
 * @param {string} deployData.base_mint
 * @param {string} deployData.deployed_at
 * @param {string} deployData.closed_at
 * @param {number} deployData.pnl_pct
 * @param {number} deployData.pnl_usd
 * @param {number} deployData.range_efficiency
 * @param {number} deployData.minutes_held
 * @param {string} deployData.close_reason
 * @param {string} deployData.strategy
 * @param {number} deployData.volatility
 * @param {Object} [opts]
 * @param {boolean} [opts.backfill]  a close from the past (lessons.js insertBackfilledPerformance):
 *        placed by its close time, no cooldown (those count from now), skipped when already there
 */
export function recordPoolDeploy(poolAddress, deployData, { backfill = false } = {}) {
  if (!poolAddress) return;

  const db = load();

  if (!db[poolAddress]) {
    db[poolAddress] = {
      name: deployData.pool_name || poolAddress.slice(0, 8),
      base_mint: deployData.base_mint || null,
      deploys: [],
      total_deploys: 0,
      avg_pnl_pct: 0,
      win_rate: 0,
      adjusted_win_rate: 0,
      adjusted_win_rate_sample_count: 0,
      last_deployed_at: null,
      last_outcome: null,
      notes: [],
    };
  }

  const entry = db[poolAddress];

  const deploy = {
    deployed_at: deployData.deployed_at || null,
    closed_at: deployData.closed_at || new Date().toISOString(),
    pnl_pct: deployData.pnl_pct ?? null,
    pnl_usd: deployData.pnl_usd ?? null,
    fees_earned_usd: deployData.fees_earned_usd ?? null,
    fees_earned_sol: deployData.fees_earned_sol ?? null,
    fee_earned_pct: deployData.fee_earned_pct ?? null,
    range_efficiency: deployData.range_efficiency ?? null,
    minutes_held: deployData.minutes_held ?? null,
    close_reason: deployData.close_reason || null,
    strategy: deployData.strategy || null,
    volatility_at_deploy: deployData.volatility ?? null,
    fee_efficiency_at_deploy: deployData.fee_efficiency ?? null,
    organic_momentum_at_deploy: deployData.organic_momentum ?? null,
    entry_mcap: deployData.entry_mcap ?? null,
    entry_tvl: deployData.entry_tvl ?? null,
    entry_volume: deployData.entry_volume ?? null,
    exit_mcap: deployData.exit_mcap ?? null,
    exit_tvl: deployData.exit_tvl ?? null,
    exit_volume: deployData.exit_volume ?? null,
    gas_cost_sol: deployData.gas_cost_sol ?? null,
    total_gas_sol: deployData.total_gas_sol ?? null,
    gas_adjusted_pnl_sol: deployData.gas_adjusted_pnl_sol ?? null,
  };

  if (backfill) {
    if (entry.deploys.some((d) => d.closed_at === deploy.closed_at && d.pnl_pct === deploy.pnl_pct)) return;
    entry.deploys.splice(chronologicalIndex(entry.deploys, deploy.closed_at, (d) => d.closed_at), 0, deploy);
  } else {
    entry.deploys.push(deploy);
  }
  const latest = entry.deploys[entry.deploys.length - 1];
  entry.total_deploys = entry.deploys.length;
  entry.last_deployed_at = latest.closed_at;
  entry.last_outcome = (latest.pnl_pct ?? 0) >= 0 ? "profit" : "loss";

  // Recompute aggregates
  const withPnl = entry.deploys.filter((d) => d.pnl_pct != null);
  if (withPnl.length > 0) {
    entry.avg_pnl_pct = Math.round(
      (withPnl.reduce((s, d) => s + d.pnl_pct, 0) / withPnl.length) * 100
    ) / 100;
    entry.win_rate = Math.round(
      (withPnl.filter((d) => d.pnl_pct >= 0).length / withPnl.length) * 100
    ) / 100;
  }
  const adjusted = withPnl.filter((d) => !isAdjustedWinRateExcludedReason(d.close_reason));
  entry.adjusted_win_rate_sample_count = adjusted.length;
  entry.adjusted_win_rate = adjusted.length > 0
    ? Math.round((adjusted.filter((d) => d.pnl_pct >= 0).length / adjusted.length) * 10000) / 100
    : 0;

  if (deployData.base_mint && !entry.base_mint) {
    entry.base_mint = deployData.base_mint;
  }

  if (backfill) {
    save(db);
    log("pool-memory", `Backfilled deploy for ${entry.name} (${poolAddress.slice(0, 8)}): PnL ${deploy.pnl_pct}%`);
    return;
  }

  // Set cooldown for low yield closes — pool wasn't profitable enough, don't redeploy soon.
  // Keyed on the exit family (2026-11-27): the old exact string comparison with "low yield" never
  // matched a real reason ("Low yield: fee/TVL 0.31% < min 1% (age: 131m)[ — verified: …]").
  const exitFamily = deployData.exit_family || exitFamilyFromReason(deploy.close_reason);
  const lowYieldHours = lowYieldCooldownHours(config.management?.lowYieldCooldownHours);
  if (exitFamily === "low_yield" && lowYieldHours > 0) {
    const cooldownUntil = setPoolCooldown(entry, lowYieldHours, "low yield");
    log("pool-memory", `Cooldown set for ${entry.name} until ${cooldownUntil} (low yield close)`);
  }

  const oorTriggerCount = config.management.oorCooldownTriggerCount ?? 3;
  const oorCooldownHours = config.management.oorCooldownHours ?? 12;
  const recentDeploys = entry.deploys.slice(-oorTriggerCount);
  const repeatedOorCloses =
    recentDeploys.length >= oorTriggerCount &&
    recentDeploys.every((d) => isOorBelowCloseReason(d.close_reason));

  if (repeatedOorCloses) {
    const reason = `repeated OOR closes (${oorTriggerCount}x)`;
    const poolCooldownUntil = setPoolCooldown(entry, oorCooldownHours, reason);
    const mintCooldownUntil = setBaseMintCooldown(db, entry.base_mint, oorCooldownHours, reason);
    log("pool-memory", `Cooldown set for ${entry.name} until ${poolCooldownUntil} (${reason})`);
    if (entry.base_mint && mintCooldownUntil) {
      log("pool-memory", `Base mint cooldown set for ${entry.base_mint.slice(0, 8)} until ${mintCooldownUntil} (${reason})`);
    }
  }

  // Gas-adjusted PnL feedback — extend cooldown for gas-negative pools
  const recentWithGas = entry.deploys.slice(-3).filter(d => d.gas_adjusted_pnl_sol != null);
  if (recentWithGas.length >= 2) {
    const avgGasAdjPnl = recentWithGas.reduce((s, d) => s + d.gas_adjusted_pnl_sol, 0) / recentWithGas.length;
    if (avgGasAdjPnl < 0) {
      const gasNegCooldownHours = 6;
      const cooldownUntil = setPoolCooldown(entry, gasNegCooldownHours, `gas-negative avg PnL (${avgGasAdjPnl.toFixed(6)} SOL)`);
      log("pool-memory", `Extended cooldown for ${entry.name} until ${cooldownUntil} — gas-adjusted PnL avg: ${avgGasAdjPnl.toFixed(6)} SOL`);
    }
  }

  save(db);
  log("pool-memory", `Recorded deploy for ${entry.name} (${poolAddress.slice(0, 8)}): PnL ${deploy.pnl_pct}%`);
  scheduleClosedSnapshotArchive(poolAddress);
}

// ─── Closed positions' snapshots → history_archive (2026-12-01, efficiency review P1 step 2) ──
// A position's snapshots used to stay in the document for good: they left it only when the
// 48-per-position / 480-per-pool caps trimmed them, so each of the ~1,600 positions ever held
// left up to 48 rows of about 1 kB behind (the document reached 38 MB). They are now moved to
// history_archive (store "pool-snapshots", key = pool address — the store the cap already
// appends to) once the position is closed.
//   What stays in the document, per pool:
//     - every snapshot of a position that is open, or whose state is unknown;
//     - the last `tail` snapshots of the pool's flat array whatever position they belong to,
//       so the two readers that look at other positions' rows see exactly what they saw:
//       recallForPool (last 6) and the health alerts (last poolHealthWindowSize, default 12).
//   Nothing is removed before it is in the table: the insert is awaited
//   (archiveHistoryStrict) and a failed insert leaves the document untouched. A crash between
//   the insert and the document write, or a retry after a partly failed insert, leaves the
//   same row in both places or twice in the table: readers dedupe on position + ts
//   (mergeSnapshotSources). Under the json
//   backend there is no archive, so nothing is ever removed. Off unless
//   poolMemoryArchiveClosedSnapshots is true: the dashboard and the replay extractor must read
//   the archive BEFORE the bot stops keeping these rows.
export const CLOSED_SNAPSHOT_TAIL_MIN = 12;
// A position counts as closed for the archive only once it has been closed this long. state.js
// can mark a live position closed by mistake (an RPC read that misses it past the sync grace)
// and resurrect it at the next reconciliation; archiving in between would leave the resurrected
// position with only the tail, and the low-yield rule counts its snapshots. Two reconciliation
// runs (every 15 min) fit in the window.
export const CLOSED_SNAPSHOT_SETTLE_MS = 30 * 60_000;
const CLOSED_SNAPSHOT_ARCHIVE_DELAY_MS = CLOSED_SNAPSHOT_SETTLE_MS + 60_000; // after a close
const CLOSED_SNAPSHOT_SAVE_EVERY_POOLS = 50;
let _openPositionResolver = null;
let _closedArchiveChain = Promise.resolve();

/**
 * Register how to tell whether a position is open: (address) => true (open) | false (closed)
 * | null (unknown — its snapshots are kept). Set by index.js at startup; without it nothing is
 * archived.
 */
export function setOpenPositionResolver(fn) {
  _openPositionResolver = typeof fn === "function" ? fn : null;
}

/**
 * Pure: the open state of a tracked position for the archive. true = open, false = closed and
 * settled, null = unknown (not tracked, or closed less than CLOSED_SNAPSHOT_SETTLE_MS ago, or
 * closed at a time that cannot be read as past) — unknown keeps the snapshots.
 */
export function openStateForArchive(tracked, nowMs = Date.now()) {
  if (!tracked || typeof tracked !== "object") return null;
  if (tracked.closed !== true) return true;
  const closedAt = Date.parse(tracked.closed_at ?? "");
  if (!Number.isFinite(closedAt)) return null;
  return nowMs - closedAt >= CLOSED_SNAPSHOT_SETTLE_MS ? false : null;
}

/** How many trailing snapshots of a pool stay in the document whatever position they belong to. */
export function closedSnapshotTail() {
  const window = Number(config.management?.poolHealthWindowSize);
  return Math.max(CLOSED_SNAPSHOT_TAIL_MIN, Number.isFinite(window) && window > 0 ? Math.ceil(window) : 0);
}

/**
 * Pure: split a pool's flat snapshots array (oldest → newest) into what stays and what moves
 * to the archive. `isOpen(address)` as in setOpenPositionResolver. Order is preserved.
 */
export function selectArchivableSnapshots(snapshots, isOpen, tail = CLOSED_SNAPSHOT_TAIL_MIN) {
  const list = Array.isArray(snapshots) ? snapshots : [];
  const tailN = Number(tail);
  // A tail that is not a number >= 0 is a caller error: keep everything.
  if (!Number.isFinite(tailN) || tailN < 0) return { keep: list.slice(), archive: [], unknown: 0 };
  const keepFrom = Math.max(0, list.length - Math.floor(tailN));
  const keep = [];
  const archive = [];
  let unknown = 0;
  const stateCache = new Map();
  // "closed" | "open" | "unknown"; legacy rows without a position belong to no open position.
  const stateOf = (position) => {
    if (position == null) return "closed";
    if (!stateCache.has(position)) {
      let open = null;
      try { open = isOpen(position); } catch { open = null; }
      stateCache.set(position, open === false ? "closed" : open === true ? "open" : "unknown");
    }
    return stateCache.get(position);
  };
  list.forEach((snap, i) => {
    if (i >= keepFrom || !snap) { keep.push(snap); return; }
    const state = stateOf(snap.position);
    if (state === "closed") archive.push(snap);
    else { keep.push(snap); if (state === "unknown") unknown++; }
  });
  return { keep, archive, unknown };
}

/**
 * Pure: one chronological series from archived and live snapshots of a pool. A row that is in
 * both (the archive insert landed but the document write that drops it did not, or a cap and
 * the closed-position move archived it twice) appears once: rows are the same when position
 * and ts match. Readers of history: scripts/replay/extract.js, the dashboard.
 */
export function mergeSnapshotSources(archived, live) {
  const seen = new Set();
  const out = [];
  for (const snap of [...(Array.isArray(archived) ? archived : []), ...(Array.isArray(live) ? live : [])]) {
    if (!snap || typeof snap !== "object") continue;
    const key = `${snap.position ?? ""}|${snap.ts ?? ""}`;
    if (snap.ts != null && seen.has(key)) continue;
    seen.add(key);
    out.push(snap);
  }
  const time = (s) => { const t = Date.parse(s.ts ?? ""); return Number.isFinite(t) ? t : 0; };
  return out.map((snap, i) => ({ snap, i })).sort((a, b) => time(a.snap) - time(b.snap) || a.i - b.i).map((x) => x.snap);
}

function closedSnapshotArchiveEnabled() {
  return config.management?.poolMemoryArchiveClosedSnapshots === true;
}

/**
 * Move closed positions' snapshots of the given pools (default: every pool) to history_archive.
 * Runs one at a time; never throws. Resolves { pools, archived, failed, kept_unknown, skipped }
 * (kept_unknown: rows outside the tail kept because their position's state is unknown).
 * @param {{ pools?: string[]|null, deps?: object }} [opts] deps: backend overrides (tests)
 */
export function archiveClosedPositionSnapshots({ pools = null, deps = {} } = {}) {
  const run = async () => {
    const out = { pools: 0, archived: 0, failed: 0, kept_unknown: 0, skipped: null };
    const isPg = deps.usePg || usePg;
    if (!closedSnapshotArchiveEnabled()) { out.skipped = "poolMemoryArchiveClosedSnapshots is off"; return out; }
    if (!isPg()) { out.skipped = "json backend has no archive"; return out; }
    const isOpen = _openPositionResolver;
    if (!isOpen) { out.skipped = "no open-position resolver registered"; return out; }
    const tail = closedSnapshotTail();
    const keys = Array.isArray(pools) ? pools.filter(Boolean) : Object.keys(load());
    let unsaved = 0;
    for (const pool of keys) {
      const entry = load()[pool];
      if (!entry || !Array.isArray(entry.snapshots) || entry.snapshots.length <= tail) continue;
      const { archive, unknown } = selectArchivableSnapshots(entry.snapshots, isOpen, tail);
      out.kept_unknown += unknown;
      if (archive.length === 0) continue;
      try {
        await archiveHistoryStrict("pool-snapshots", archive, { key: pool, tsField: "ts" }, deps);
      } catch (err) {
        out.failed++;
        log("pool-memory_warn", `Closed-snapshot archive failed for ${pool.slice(0, 8)} (${archive.length} row(s) kept in the document): ${err.message}`);
        continue;
      }
      // The array may have changed while the insert ran (a cycle recorded a snapshot, a cap
      // trimmed one): remove exactly the rows that were archived, by identity.
      const gone = new Set(archive);
      const current = load()[pool];
      if (current && Array.isArray(current.snapshots)) current.snapshots = current.snapshots.filter((s) => !gone.has(s));
      out.pools++;
      out.archived += archive.length;
      if (++unsaved >= CLOSED_SNAPSHOT_SAVE_EVERY_POOLS) { unsaved = 0; save(load()); await new Promise((r) => setImmediate(r)); }
    }
    if (unsaved > 0) save(load());
    return out;
  };
  const result = _closedArchiveChain.then(run).catch((err) => {
    log("pool-memory_warn", `Closed-snapshot archive stopped: ${err.message}`);
    return { pools: 0, archived: 0, failed: 1, kept_unknown: 0, skipped: `error: ${err.message}` };
  });
  _closedArchiveChain = result.then(() => {});
  return result;
}

function scheduleClosedSnapshotArchive(poolAddress) {
  if (!closedSnapshotArchiveEnabled() || !usePg()) return;
  const timer = setTimeout(() => {
    archiveClosedPositionSnapshots({ pools: [poolAddress] }).then((r) => {
      if (r.archived > 0) log("pool-memory", `Archived ${r.archived} snapshot(s) of closed position(s) from ${poolAddress.slice(0, 8)} (tail ${closedSnapshotTail()} kept)`);
    });
  }, CLOSED_SNAPSHOT_ARCHIVE_DELAY_MS);
  if (typeof timer?.unref === "function") timer.unref();
}

export function isPoolOnCooldown(poolAddress) {
  if (!poolAddress) return false;
  const db = load();
  const entry = db[poolAddress];
  if (!entry?.cooldown_until) return false;
  return new Date(entry.cooldown_until) > new Date();
}

export function isBaseMintOnCooldown(baseMint) {
  if (!baseMint) return false;
  const db = load();
  const now = new Date();
  return Object.values(db).some((entry) =>
    entry?.base_mint === baseMint &&
    entry?.base_mint_cooldown_until &&
    new Date(entry.base_mint_cooldown_until) > now
  );
}

/**
 * Clear any existing anti-LVR cooldowns from pool memory.
 * Can be called during initialization or on-demand to wipe stale Anti-LVR locks.
 * @returns {number} count of cleared cooldowns
 */
export function clearAntiLvrCooldowns() {
  const db = load();
  let cleared = 0;
  for (const [pool, entry] of Object.entries(db)) {
    if (entry?.cooldown_reason && String(entry.cooldown_reason).toLowerCase().includes("anti-lvr")) {
      entry.cooldown_until = null;
      entry.cooldown_reason = null;
      cleared++;
      log("pool-memory", `Cleared anti-LVR pool cooldown for ${entry.name || pool}`);
    }
    if (entry?.base_mint_cooldown_reason && String(entry.base_mint_cooldown_reason).toLowerCase().includes("anti-lvr")) {
      entry.base_mint_cooldown_until = null;
      entry.base_mint_cooldown_reason = null;
      cleared++;
      log("pool-memory", `Cleared anti-LVR base mint cooldown for ${entry.name || pool}`);
    }
  }
  if (cleared > 0) {
    save(db);
  }
  return cleared;
}

/**
 * Test helper: update pool memory document directly.
 * @param {(db: object) => void} fn
 */
export function setPoolMemoryForTesting(fn) {
  const db = load();
  fn(db);
  save(db);
}

// ─── Read ──────────────────────────────────────────────────────

/** Closed-deploy history of a pool (oldest → newest); [] when unknown. Read-only. */
export function getPoolDeploys(poolAddress) {
  if (!poolAddress) return [];
  const entry = load()[poolAddress];
  return Array.isArray(entry?.deploys) ? entry.deploys : [];
}

/**
 * Tool handler: get_pool_memory
 * Returns deploy history and summary for a pool.
 */
export function getPoolMemory({ pool_address }) {
  if (!pool_address) return { error: "pool_address required" };

  const db = load();
  const entry = db[pool_address];

  if (!entry) {
    return {
      pool_address,
      known: false,
      message: "No history for this pool — first time deploying here.",
    };
  }

  return {
    pool_address,
    known: true,
    name: entry.name,
    base_mint: entry.base_mint,
    total_deploys: entry.total_deploys,
    avg_pnl_pct: entry.avg_pnl_pct,
    // Both rates in percent: the store keeps win_rate as a fraction (1 = every close won) and
    // adjusted_win_rate as a percent, which read side by side as "1 %" and "100 %".
    win_rate_pct: winCount(entry).pct,
    win_rate_closes: winCount(entry).n,
    adjusted_win_rate_pct: entry.adjusted_win_rate_sample_count > 0 ? entry.adjusted_win_rate : null,
    adjusted_win_rate_sample_count: entry.adjusted_win_rate_sample_count ?? 0,
    last_deployed_at: entry.last_deployed_at,
    last_outcome: entry.last_outcome,
    cooldown_until: entry.cooldown_until || null,
    cooldown_reason: entry.cooldown_reason || null,
    base_mint_cooldown_until: entry.base_mint_cooldown_until || null,
    base_mint_cooldown_reason: entry.base_mint_cooldown_reason || null,
    notes: entry.notes,
    // Last 10 closes. pnl_usd / fees_earned_usd are left out: they hold SOL or USD depending on the record's age.
    history: entry.deploys.slice(-10).map(({ pnl_usd: _p, fees_earned_usd: _f, ...d }) => d),
  };
}

/** Closes with a known result and how many ended at or above zero (the store's own win rule). */
function winCount(entry) {
  const known = (entry?.deploys || []).filter((d) => d.pnl_pct != null);
  const wins = known.filter((d) => d.pnl_pct >= 0).length;
  return { n: known.length, wins, pct: known.length ? Math.round((wins / known.length) * 100) : null };
}

const agoText = (iso, now) => {
  const min = (now - Date.parse(iso)) / 60_000;
  if (!(min >= 0)) return null;
  return min < 90 ? `${Math.round(min)}m ago` : min < 48 * 60 ? `${Math.round(min / 60)}h ago` : `${Math.round(min / 1440)}d ago`;
};
const signedNum = (n, digits = 2) => `${n >= 0 ? "+" : ""}${Number(n.toFixed(digits))}`;

/** Where a position's last reading was: out of range has two directions that mean opposite things. */
function rangeExitText(snap) {
  if (snap.in_range !== false) return "in range";
  const [bin, lo, hi] = [snap.active_bin, snap.lower_bin, snap.upper_bin].map((v) => (v == null ? NaN : Number(v)));
  if (bin > hi) return "price ABOVE its range (sold out into SOL)";
  if (bin < lo) return "price BELOW its range (holding the token)";
  return "out of range, side unknown";
}

// Per-position snapshot cap (~4h at 5min intervals) and a total-per-pool
// ceiling (10 positions × 48) so a pool that's been reused many times can't
// grow its snapshots array unboundedly in the kv_store jsonb doc.
const MAX_SNAPSHOTS_PER_POSITION = 48;
const MAX_POSITION_BUCKETS_PER_POOL = 10;
const MAX_SNAPSHOTS_PER_POOL = MAX_SNAPSHOTS_PER_POSITION * MAX_POSITION_BUCKETS_PER_POOL;
const NO_POSITION_KEY = "_none";

/**
 * Cap a pool's flat snapshots array so each distinct `position` retains only
 * its last MAX_SNAPSHOTS_PER_POSITION entries (snapshots without a `position`
 * value group under NO_POSITION_KEY), and the pool total never exceeds
 * MAX_SNAPSHOTS_PER_POOL (dropping the oldest position-bucket(s) first).
 * Chronological order is preserved via `ts` when present, else original order.
 * Allocation-light: single pass to bucket, slice per bucket, single pass to flatten.
 */
function capSnapshots(snapshots) {
  if (!Array.isArray(snapshots) || snapshots.length === 0) return snapshots || [];

  // Bucket by position, preserving original relative order within each bucket.
  const buckets = new Map(); // key -> array of snapshots
  for (const snap of snapshots) {
    const key = snap && snap.position != null ? snap.position : NO_POSITION_KEY;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = [];
      buckets.set(key, bucket);
    }
    bucket.push(snap);
  }

  // Cap each bucket to its last 48 entries.
  for (const [key, bucket] of buckets) {
    if (bucket.length > MAX_SNAPSHOTS_PER_POSITION) {
      buckets.set(key, bucket.slice(-MAX_SNAPSHOTS_PER_POSITION));
    }
  }

  // Total guard: if the sum across buckets exceeds the pool ceiling, drop
  // whole position-buckets, oldest-first (by each bucket's last snapshot ts).
  let total = 0;
  for (const bucket of buckets.values()) total += bucket.length;
  if (total > MAX_SNAPSHOTS_PER_POOL) {
    const bucketKeys = [...buckets.keys()].sort((a, b) => {
      const aLast = buckets.get(a)[buckets.get(a).length - 1];
      const bLast = buckets.get(b)[buckets.get(b).length - 1];
      const aTs = aLast?.ts ? new Date(aLast.ts).getTime() : 0;
      const bTs = bLast?.ts ? new Date(bLast.ts).getTime() : 0;
      return aTs - bTs; // oldest last-ts first
    });
    for (const key of bucketKeys) {
      if (total <= MAX_SNAPSHOTS_PER_POOL) break;
      total -= buckets.get(key).length;
      buckets.delete(key);
    }
  }

  // Rebuild the flat array ordered by ts where present; otherwise fall back
  // to the bucketed (stable, original-order) sequence.
  const flat = [];
  for (const bucket of buckets.values()) flat.push(...bucket);
  const allHaveTs = flat.every((s) => s && s.ts);
  if (allHaveTs) {
    flat.sort((a, b) => new Date(a.ts).getTime() - new Date(b.ts).getTime());
  }
  return flat;
}

/**
 * Record a live position snapshot during a management cycle.
 * Builds a trend dataset while position is still open — not just at close.
 * Keeps last 48 snapshots per distinct position per pool (~4h at 5min
 * intervals each), with a total-per-pool ceiling of 480 (see capSnapshots).
 */
export function recordPositionSnapshot(poolAddress, snapshot) {
  if (!poolAddress) return;
  const db = load();

  if (!db[poolAddress]) {
    db[poolAddress] = {
      name: snapshot.pair || poolAddress.slice(0, 8),
      base_mint: null,
      deploys: [],
      total_deploys: 0,
      avg_pnl_pct: 0,
      win_rate: 0,
      adjusted_win_rate: 0,
      adjusted_win_rate_sample_count: 0,
      last_deployed_at: null,
      last_outcome: null,
      notes: [],
      snapshots: [],
    };
  }

  if (!db[poolAddress].snapshots) db[poolAddress].snapshots = [];

  db[poolAddress].snapshots.push({
    ts: new Date().toISOString(),
    position: snapshot.position,
    pnl_pct: snapshot.pnl_pct ?? null,
    pnl_pct_derived: snapshot.pnl_pct_derived ?? null,
    pnl_usd: snapshot.pnl_usd ?? null,
    // Always-USD PnL (for the dashboard's USD-denominated display, matching Fabriq).
    pnl_true_usd: snapshot.pnl_true_usd ?? null,
    pnl_pct_usd: snapshot.pnl_pct_usd ?? null,
    in_range: snapshot.in_range ?? null,
    unclaimed_fees_usd: snapshot.unclaimed_fees_usd ?? null,
    fee_per_tvl_24h: snapshot.fee_per_tvl_24h ?? null,
    minutes_out_of_range: snapshot.minutes_out_of_range ?? null,
    age_minutes: snapshot.age_minutes ?? null,
    lower_bin: snapshot.lower_bin ?? null,
    upper_bin: snapshot.upper_bin ?? null,
    active_bin: snapshot.active_bin ?? null,
    // Current position liquidity value (USD, excl. unclaimed fees) — lets the
    // dashboard compute deployed AUM the same way as getWalletBalances().aum
    // instead of approximating with amount_sol + pnl (which double-counts fees).
    total_value_usd: snapshot.total_value_true_usd ?? snapshot.total_value_usd ?? null,
    // Per-token breakdown + prices for the dashboard position card.
    token_x_symbol: snapshot.token_x_symbol ?? null,
    token_y_symbol: snapshot.token_y_symbol ?? null,
    bin_step: snapshot.bin_step ?? null,
    liq_x_amount: snapshot.liq_x_amount ?? null,
    liq_x_usd: snapshot.liq_x_usd ?? null,
    liq_y_amount: snapshot.liq_y_amount ?? null,
    liq_y_usd: snapshot.liq_y_usd ?? null,
    fee_x_amount: snapshot.fee_x_amount ?? null,
    fee_x_usd: snapshot.fee_x_usd ?? null,
    fee_y_amount: snapshot.fee_y_amount ?? null,
    fee_y_usd: snapshot.fee_y_usd ?? null,
    price_lower: snapshot.price_lower ?? null,
    price_upper: snapshot.price_upper ?? null,
    price_active: snapshot.price_active ?? null,
    // Pool-level metrics (for concentration/leave-pool trend detection).
    pool_tvl: snapshot.pool_tvl ?? null,
    pool_volume: snapshot.pool_volume ?? null,
    pool_fee_active_tvl_ratio: snapshot.pool_fee_active_tvl_ratio ?? null,
  });

  // Cap per-position (last 48 each) and enforce the total-per-pool ceiling. Snapshots that
  // leave the hot window are archived (history_archive), never dropped.
  const before = db[poolAddress].snapshots;
  const capped = capSnapshots(before);
  if (capped.length < before.length) {
    const kept = new Set(capped);
    archiveHistory("pool-snapshots", before.filter((s) => !kept.has(s)), { key: poolAddress, tsField: "ts" });
  }
  db[poolAddress].snapshots = capped;

  save(db);
}

/**
 * Get the recorded live-position snapshots for a pool (oldest→newest).
 * Used by position-health analysis to build a trend dataset.
 * @param {string} poolAddress
 * @returns {object[]}
 */
export function getPoolSnapshots(poolAddress) {
  if (!poolAddress) return [];
  const db = load();
  return db[poolAddress]?.snapshots ?? [];
}

/**
 * Recall focused context for a specific pool — used before screening or management.
 * Returns a short formatted string ready for injection into the agent goal.
 */
export function recallForPool(poolAddress, now = Date.now()) {
  if (!poolAddress) return null;
  const db = load();
  const entry = db[poolAddress];
  if (!entry) return null;

  const lines = [];

  // Deploy history summary
  if (entry.total_deploys > 0) {
    const w = winCount(entry);
    const last = entry.deploys?.at(-1);
    lines.push(`POOL MEMORY [${entry.name}]: ${entry.total_deploys} past close(s), avg PnL ${entry.avg_pnl_pct}%, win rate ${w.n ? `${w.pct}% (${w.wins} of ${w.n})` : "unknown"}`);
    if (last) {
      const ago = agoText(last.closed_at, now);
      lines.push(`LAST CLOSE: ${last.pnl_pct != null ? `${signedNum(last.pnl_pct)}%` : "PnL unknown"}${ago ? ` ${ago}` : ""}${last.close_reason ? `, reason: ${String(last.close_reason).slice(0, 80)}` : ""}`);
    }
  }

  if (entry.cooldown_until && new Date(entry.cooldown_until) > new Date()) {
    lines.push(`POOL COOLDOWN: active until ${entry.cooldown_until}${entry.cooldown_reason ? ` (${entry.cooldown_reason})` : ""}`);
  }

  if (entry.base_mint_cooldown_until && new Date(entry.base_mint_cooldown_until) > new Date()) {
    lines.push(`TOKEN COOLDOWN: active until ${entry.base_mint_cooldown_until}${entry.base_mint_cooldown_reason ? ` (${entry.base_mint_cooldown_reason})` : ""}`);
  }

  // The last position here, from its own last readings (up to 6; before 2026-12-29 the last 6 of the
  // pool were taken, whichever position they belonged to, and out of range was shown without a side).
  const all = entry.snapshots || [];
  const lastPosition = all.at(-1)?.position;
  const snaps = all.slice(-6).filter((s) => s.position === lastPosition);
  if (snaps.length >= 2) {
    const first = snaps[0];
    const last = snaps[snaps.length - 1];
    const pnlTrend = last.pnl_pct != null && first.pnl_pct != null
      ? (last.pnl_pct - first.pnl_pct).toFixed(2)
      : null;
    const span = Math.round((Date.parse(last.ts) - Date.parse(first.ts)) / 60_000);
    const ago = agoText(last.ts, now);
    lines.push(`LAST POSITION HERE: last reading${ago ? ` ${ago}` : ""}: ${rangeExitText(last)}; PnL ${pnlTrend !== null ? `${pnlTrend >= 0 ? "+" : ""}${pnlTrend} points` : "change unknown"} over its last ${snaps.length} readings${span > 0 ? ` (${span}m)` : ""}`);
  }

  // Notes
  if (entry.notes?.length > 0) {
    const lastNote = entry.notes[entry.notes.length - 1];
    const safeNote = sanitizeStoredNote(lastNote.note);
    if (safeNote) lines.push(`NOTE: ${safeNote}`);
  }

  return lines.length > 0 ? lines.join("\n") : null;
}

/**
 * Tool handler: add_pool_note
 * Agent can annotate a pool with a freeform note.
 */
export function addPoolNote({ pool_address, note }) {
  if (!pool_address) return { error: "pool_address required" };
  const safeNote = sanitizeStoredNote(note);
  if (!safeNote) return { error: "note required" };

  const db = load();

  if (!db[pool_address]) {
    db[pool_address] = {
      name: pool_address.slice(0, 8),
      base_mint: null,
      deploys: [],
      total_deploys: 0,
      avg_pnl_pct: 0,
      win_rate: 0,
      last_deployed_at: null,
      last_outcome: null,
      notes: [],
    };
  }

  db[pool_address].notes.push({
    note: safeNote,
    added_at: new Date().toISOString(),
  });

  save(db);
  log("pool-memory", `Note added to ${pool_address.slice(0, 8)}: ${safeNote}`);
  return { saved: true, pool_address, note: safeNote };
}

/**
 * Get all active pool and base mint/token cooldowns.
 * @returns {Array<object>} list of active cooldown objects
 */
// "K-HOME-SOL" → "K-HOME", "CATE-SOL" → "CATE", "CATE" → "CATE". Splits on the
// last separator because a base symbol may contain one while the quote (SOL,
// USDC) never does. Sibling of the same parse in tools/pnl.js.
function deriveBaseSymbol(poolName) {
  const raw = String(poolName || "").trim();
  const i = Math.max(raw.lastIndexOf("/"), raw.lastIndexOf("-"));
  return i > 0 ? raw.slice(0, i).trim() : raw;
}

export function getActiveCooldowns() {
  const db = load();
  const list = [];
  const now = new Date();
  const seenMints = new Set();
  
  for (const [pool, entry] of Object.entries(db)) {
    if (entry.cooldown_until && new Date(entry.cooldown_until) > now) {
      list.push({
        type: "pool",
        address: pool,
        name: entry.name || "Unknown Pool",
        until: entry.cooldown_until,
        reason: entry.cooldown_reason
      });
    }
    if (entry.base_mint && entry.base_mint_cooldown_until && new Date(entry.base_mint_cooldown_until) > now) {
      if (!seenMints.has(entry.base_mint)) {
        seenMints.add(entry.base_mint);
        list.push({
          type: "token",
          address: entry.base_mint,
          // Base symbol = everything before the LAST separator, since the symbol
          // itself may contain one ("K-HOME-SOL" is K-HOME, not K). Display only —
          // the cooldown is keyed on base_mint.
          name: entry.name ? deriveBaseSymbol(entry.name) : "Unknown Token",
          until: entry.base_mint_cooldown_until,
          reason: entry.base_mint_cooldown_reason
        });
      }
    }
  }
  return list;
}

/**
 * Manually release an active cooldown by type and address.
 * @param {object} param
 * @param {"pool"|"token"} param.type
 * @param {string} param.address
 * @returns {boolean} true if a cooldown was released, false otherwise
 */
export function releaseCooldown({ type, address }) {
  const db = load();
  let released = false;
  
  if (type === "pool") {
    if (db[address]) {
      db[address].cooldown_until = null;
      db[address].cooldown_reason = null;
      released = true;
    }
  } else if (type === "token") {
    for (const entry of Object.values(db)) {
      if (entry.base_mint === address) {
        entry.base_mint_cooldown_until = null;
        entry.base_mint_cooldown_reason = null;
        released = true;
      }
    }
  }
  
  if (released) {
    save(db);
    log("pool-memory", `Manually released ${type} cooldown for ${address.slice(0, 8)}...`);
  }
  return released;
}

// ─── Rejected-candidate capture (offline replay/backtest data) ────────────

const REJECTED_SNAPSHOT_FIELDS = [
  "tvl",
  "volume",
  "fee_active_tvl_ratio",
  "volatility",
  "mcap",
  "organic_score",
  "unique_traders",
  "unique_traders_change_pct",
  "volume_change_pct",
  "holders",
  "intel_total",
];

/**
 * Build a compact snapshot object from a screening candidate, pulling
 * whatever of REJECTED_SNAPSHOT_FIELDS exists on it (condensed pool shape
 * from tools/screening.js) and omitting anything missing/undefined.
 * @param {object} candidate
 * @returns {object} { ts, ...present fields }
 */
function buildRejectedSnapshot(candidate) {
  const snap = { ts: new Date().toISOString() };
  const src = candidate || {};
  const values = {
    tvl: src.tvl,
    volume: src.volume_window ?? src.volume,
    fee_active_tvl_ratio: src.fee_active_tvl_ratio,
    volatility: src.volatility,
    mcap: src.mcap,
    organic_score: src.organic_score,
    unique_traders: src.unique_traders,
    unique_traders_change_pct: src.unique_traders_change_pct,
    volume_change_pct: src.volume_change_pct,
    holders: src.holders,
    intel_total: src._intelScore?.total ?? src.intel_total,
  };
  for (const field of REJECTED_SNAPSHOT_FIELDS) {
    const v = values[field];
    if (v !== undefined && v !== null) snap[field] = v;
  }
  return snap;
}

/**
 * Record a rejected (or accepted-but-not-deployed) screening candidate.
 * Stored in a dedicated "rejected-candidates" doc store — kept separate
 * from pool-memory.json to avoid bloating that hot document.
 *
 * @param {string} poolAddress
 * @param {object} snapshot - candidate-shaped object (condensed pool from
 *   tools/screening.js) plus optional { reason, accepted, name }.
 */
export function recordRejectedCandidate(poolAddress, snapshot) {
  if (!poolAddress) return;
  const db = _rejectedStore.get();
  const nowIso = new Date().toISOString();

  if (!db[poolAddress]) {
    db[poolAddress] = {
      name: snapshot?.name || poolAddress.slice(0, 8),
      first_seen: nowIso,
      last_seen: nowIso,
      times_rejected: 0,
      accepted: false,
      reasons: [],
      snaps: [],
    };
  }

  const entry = db[poolAddress];
  entry.name = snapshot?.name || entry.name;
  entry.last_seen = nowIso;
  if (snapshot?.accepted) {
    entry.accepted = true;
  } else {
    entry.times_rejected = (entry.times_rejected || 0) + 1;
  }

  if (snapshot?.reason) {
    entry.reasons.push({ ts: nowIso, reason: String(snapshot.reason).slice(0, 200) });
    if (entry.reasons.length > REJECTED_MAX_REASONS) {
      archiveHistory("rejected-reasons", entry.reasons.slice(0, entry.reasons.length - REJECTED_MAX_REASONS), { key: poolAddress, tsField: "ts" });
      entry.reasons = entry.reasons.slice(-REJECTED_MAX_REASONS);
    }
  }

  entry.snaps.push(buildRejectedSnapshot(snapshot));
  if (entry.snaps.length > REJECTED_MAX_SNAPS_PER_POOL) {
    archiveHistory("rejected-snaps", entry.snaps.slice(0, entry.snaps.length - REJECTED_MAX_SNAPS_PER_POOL), { key: poolAddress, tsField: "ts" });
    entry.snaps = entry.snaps.slice(-REJECTED_MAX_SNAPS_PER_POOL);
  }

  // Evict oldest (by last_seen) once the store exceeds the pool cap.
  const keys = Object.keys(db);
  if (keys.length > REJECTED_MAX_POOLS) {
    const sorted = keys
      .map((k) => ({ k, last_seen: db[k]?.last_seen || "" }))
      .sort((a, b) => (a.last_seen < b.last_seen ? -1 : a.last_seen > b.last_seen ? 1 : 0));
    const toEvict = sorted.slice(0, keys.length - REJECTED_MAX_POOLS);
    for (const { k } of toEvict) {
      archiveHistory("rejected-pools", [{ pool: k, ...db[k] }], { key: k, tsField: "last_seen" });
      delete db[k];
    }
  }

  _rejectedStore.set(db);
}

/**
 * Read-only accessor for the rejected-candidates store.
 * @returns {object} keyed by pool address
 */
export function getRejectedCandidates() {
  return _rejectedStore.get();
}
