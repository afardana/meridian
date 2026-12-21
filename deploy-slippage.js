// deploy-slippage.js — the price tolerance of a deposit that opens a position (2026-12-21).
// Leaf module (no imports); the callers inject what touches the chain.
//
// What was wrong. deployPosition and the close-and-reopen rebalance re-deposit called the SDK's
// initializePositionAndAddLiquidityByStrategy with `slippage: 1000` under the comment "10% in
// bps". In @meteora-ag/dlmm 1.9.14 the argument is a PERCENT of price:
//     maxActiveBinSlippage = slippage ? Math.ceil(slippage / (binStep / 100)) : MAX_ACTIVE_BIN_SLIPPAGE (3)
// so 1000 meant ~1,000 bins at bin step 100 — no tolerance check at all. The instruction
// (addLiquidityByStrategy2) carries `activeId` + `maxActiveBinSlippage`; the program refuses with
// ExceededBinSlippageTolerance (6004 = 0x1774) when the pool's active bin is further than that
// from `activeId`. The SDK takes `activeId` from its CACHED `lbPair` (the bot caches a pool
// instance ~5 min; getActiveBin() reads the pair account but does not update `lbPair`), so a
// real tolerance needs the pool state refreshed (refetchStates) right before the build, and the
// range derived from that same active bin.
//
// Key: tx.deploySlippagePct (default 5; finite, > 0, clamped to 0.5–50; anything else → 5 with one
// config_warn per value). Operator only — user-config.json, read at startup and on hot reload;
// not an update_config key (a model must not widen it).

export const DEPLOY_SLIPPAGE_DEFAULT_PCT = 5;
export const DEPLOY_SLIPPAGE_MIN_PCT = 0.5;
export const DEPLOY_SLIPPAGE_MAX_PCT = 50;
/** ExceededBinSlippageTolerance in the DLMM IDL (SDK 1.9.14). */
export const BIN_SLIPPAGE_ERROR_CODE = 6004;

const _warned = new Set();
let _defaultWarn = null;
/** The warning sink used when a call passes none (config.js registers its config_warn logger). */
export function setDeploySlippageWarn(fn) { _defaultWarn = typeof fn === "function" ? fn : null; }

function strictNumber(raw) {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
  if (typeof raw === "string" && raw.trim() !== "" && Number.isFinite(Number(raw))) return Number(raw);
  return null;
}

/**
 * The tolerance in percent from a stored value (config.js load, hot reload and the deploy path
 * all go through here). Absent → 5. A finite number (or numeric string) > 0 → clamped to
 * 0.5–50, with one warning when the clamp changed it. Anything else → 5 with one warning.
 */
export function deploySlippagePctFrom(raw, { warn = _defaultWarn } = {}) {
  if (raw === undefined) return DEPLOY_SLIPPAGE_DEFAULT_PCT;
  const n = strictNumber(raw);
  let out = DEPLOY_SLIPPAGE_DEFAULT_PCT;
  let note = null;
  if (n == null || !(n > 0)) {
    note = `is invalid (a number from ${DEPLOY_SLIPPAGE_MIN_PCT} to ${DEPLOY_SLIPPAGE_MAX_PCT} expected) — using the default ${DEPLOY_SLIPPAGE_DEFAULT_PCT}`;
  } else {
    out = Math.min(DEPLOY_SLIPPAGE_MAX_PCT, Math.max(DEPLOY_SLIPPAGE_MIN_PCT, n));
    if (out !== n) note = `is outside ${DEPLOY_SLIPPAGE_MIN_PCT}–${DEPLOY_SLIPPAGE_MAX_PCT} — using ${out}`;
  }
  if (note && typeof warn === "function") {
    let shown;
    try { shown = typeof raw === "number" ? String(raw) : JSON.stringify(raw); } catch { shown = String(raw); }
    if (shown === undefined) shown = String(raw);
    if (!_warned.has(shown)) {
      _warned.add(shown);
      try { warn(`[DEPLOY_SLIPPAGE] deploySlippagePct ${String(shown).slice(0, 40)} ${note}`); } catch { /* never breaks the reader */ }
    }
  }
  return out;
}

/**
 * Bins the program tolerates between the `activeId` sent and the pool's active bin at landing —
 * the SDK's own formula (percent ÷ bin step in percent, rounded up). Null when either input is
 * unusable.
 */
export function slippageToleranceBins(pct, binStep) {
  const p = Number(pct);
  const s = Number(binStep);
  if (!Number.isFinite(p) || !(p > 0) || !Number.isFinite(s) || !(s > 0)) return null;
  return Math.ceil(p / (s / 100));
}

/**
 * Is this send error the program's bin-tolerance refusal? Looks at the message, the simulation /
 * transaction logs web3.js attaches (`logs`, `transactionLogs`) and a landed status error:
 * the Anchor name or text, `custom program error: 0x1774`, or `{"Custom":6004}`.
 */
export function isBinSlippageToleranceError(err) {
  if (err == null) return false;
  const parts = [];
  if (typeof err === "string") parts.push(err);
  else {
    parts.push(String(err.message ?? ""));
    for (const k of ["logs", "transactionLogs"]) {
      const v = err[k];
      if (Array.isArray(v)) parts.push(v.join("\n"));
    }
    for (const k of ["err", "transactionError"]) {
      if (err[k] != null) { try { parts.push(JSON.stringify(err[k])); } catch { /* ignore */ } }
    }
  }
  const text = parts.join("\n");
  return /ExceededBinSlippageTolerance|Exceeded bin slippage tolerance|custom program error: 0x1774\b|"Custom":\s*6004\b/i.test(text);
}

/** The failure text a caller returns when the program refused the deposit by the tolerance. */
export function binSlippageRefusalText({ pct, binStep, what = "Deploy" } = {}) {
  const bins = slippageToleranceBins(pct, binStep);
  return `${what} refused by the price tolerance: the pool's active bin moved more than ${bins ?? "?"} bins (deploySlippagePct=${pct} at bin step ${binStep}) between build and landing`;
}

/** One log line per deposit: the tolerance in bins. */
export function toleranceLogLine({ pct, binStep, activeBin, what = "deploy" } = {}) {
  const bins = slippageToleranceBins(pct, binStep);
  return `[DEPLOY_SLIPPAGE] ${what}: price tolerance ${bins ?? "?"} bins (deploySlippagePct=${pct} at bin step ${binStep}), active bin ${activeBin} from a fresh pool state`;
}

/**
 * Refresh the SDK pool instance and return the active bin id it will SEND as `activeId`
 * (`pool.lbPair.activeId` after `refetchStates()` — one getMultipleAccounts of the pair, its
 * reserves, mints, reward accounts and the clock, plus a transfer-hook lookup only for a
 * Token-2022 mint that has one). Throws when the refresh fails or yields no integer bin.
 */
export async function refreshedActiveBinId(pool) {
  if (!pool || typeof pool.refetchStates !== "function") throw new Error("pool state cannot be refreshed (SDK refetchStates missing)");
  await pool.refetchStates();
  const id = Number(pool.lbPair?.activeId);
  if (!Number.isInteger(id)) throw new Error("pool state refresh returned no active bin");
  return id;
}

/**
 * Build a deposit and send it; when the program refuses it by the bin tolerance and nothing of
 * that build has landed, build once more (the build refreshes the pool and re-centres the range)
 * and send again. Any other error, and a second tolerance refusal, is thrown to the caller.
 *   build(attempt)   → the built deposit (whatever the caller needs afterwards)
 *   send(built)      → sends it; throws on failure
 *   landedCount()    → transactions of the current build that confirmed (0 = safe to rebuild)
 * @returns {Promise<{ built: any, sent: any, rebuilt: boolean }>}
 */
export async function depositWithToleranceRebuild({ build, send, landedCount = () => 0, isToleranceError = isBinSlippageToleranceError, log = () => {}, maxRebuilds = 1 } = {}) {
  let rebuilds = 0;
  for (;;) {
    const built = await build(rebuilds + 1);
    try {
      const sent = await send(built);
      return { built, sent, rebuilt: rebuilds > 0 };
    } catch (e) {
      if (rebuilds >= maxRebuilds || !isToleranceError(e) || Number(landedCount()) > 0) throw e;
      rebuilds++;
      log(`price tolerance refusal — the active bin moved past the tolerance between build and landing; refreshing the pool and rebuilding once (${rebuilds}/${maxRebuilds})`);
    }
  }
}
