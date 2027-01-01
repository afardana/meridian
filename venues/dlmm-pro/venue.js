// venues/dlmm-pro/venue.js — the switch, the venue test and the texts of DLMM Pro. Leaf, pure:
// safe to import from state.js, telegram.js and the rule modules (no SDK, no request).

export const DLMM_PRO = "dlmm_pro";
const MODES = new Set(["off", "manage", "deploy"]);

/** dlmmProMode: off | manage | deploy (deploy includes manage). Anything else reads as off. */
export const dlmmProMode = (mgmt) => (MODES.has(mgmt?.dlmmProMode) ? mgmt.dlmmProMode : "off");
/** Are Pro positions read, adopted, exited and closed? */
export const proManaged = (mgmt) => dlmmProMode(mgmt) !== "off";

/** A scan row, tracked row or perf record of a Pro position. Absent venue = DLMM. */
export const isProPosition = (x) => x?.venue === DLMM_PRO;

/** One sentence for an operation that exists on DLMM only. */
export const proRefusal = (what) => `${what} is not available for DLMM Pro positions`;

/**
 * Why a Pro position is adopted ON HOLD, or null. Positions created before
 * dlmmProHoldOpenedBefore (ISO) are; so are those whose creation time is unknown. No key = no
 * automatic hold; a key that is not a date holds every one (the safe reading of a typo).
 */
export function proHoldReason(row, mgmt) {
  const raw = mgmt?.dlmmProHoldOpenedBefore;
  if (!isProPosition(row) || raw == null || raw === "") return null;
  const before = typeof raw === "string" ? Date.parse(raw) : NaN;
  if (!Number.isFinite(before)) return "dlmmProHoldOpenedBefore is not a valid time";
  const created = Number(row.venue_created_ms);
  if (!(created > 0)) return "its creation time is unknown";
  return created < before ? "it was already open when the bot started to manage DLMM Pro positions" : null;
}

/** Fields of the tracked row a Pro adoption adds (spread into the new row, one state write). */
export function proTrackedFields(row, mgmt, nowIso = new Date().toISOString()) {
  if (!isProPosition(row)) return null;
  const why = proHoldReason(row, mgmt);
  return {
    venue: DLMM_PRO,
    nft_mint: row.nft_mint ?? null,
    ...proRangeFields(row),
    ...(why ? { hold_mode: true, hold_set_at: nowIso, ever_held: true, hold_reason: `DLMM Pro: ${why}`, hold_peak_reseed: true } : {}),
  };
}

/** Price range as stored on the tracked row and the perf record: SOL per whole token. */
export const proRangeFields = (row) => ({
  price_range: row?.price_lower > 0 && row?.price_upper > 0 ? { lower: row.price_lower, upper: row.price_upper } : null,
});

/** venue, nft_mint and price range of a tracked row, for the perf record; nothing for DLMM. */
export const proRecordFields = (tracked) => (isProPosition(tracked)
  ? { venue: DLMM_PRO, nft_mint: tracked.nft_mint ?? null, price_range: tracked.price_range ?? null } : {});

/** The same for the dashboard report, from a scan row. */
export const proReportFields = (p) => (isProPosition(p) ? {
  venue: DLMM_PRO, nft_mint: p.nft_mint ?? null, side: p.side ?? null, bins_outside: p.bins_outside ?? null, range_count: p.range_count ?? null,
} : {});

/** Pro pools the process has met: links and DLMM-only reads are chosen by pool where no row is at hand. */
const _pools = new Set();
export const noteProPool = (pool) => { if (pool) _pools.add(pool); };
export const isProPool = (pool) => _pools.has(pool);

/** Last sentence of the adoption message; "" for a DLMM position. Plain text. */
export function proAdoptionNote(tracked) {
  if (!isProPosition(tracked)) return "";
  return tracked.hold_mode === true && /^DLMM Pro: /.test(String(tracked.hold_reason))
    ? ` It is ON HOLD: ${tracked.hold_reason.slice("DLMM Pro: ".length)}. No stop or profit rule acts on it until you release it (only the TVL exit still can).`
    : " The exit rules act on it as on a DLMM position.";
}

export const proMark = (x) => (isProPosition(x) ? "PRO" : "");
export const meteoraPoolUrl = (pool) => (pool ? `https://app.meteora.ag/${isProPool(pool) ? "dlmm-pro" : "dlmm"}/${pool}` : null);
