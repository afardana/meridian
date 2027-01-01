// venues/dlmm-pro/rows.js — DLMM Pro positions as input of the PnL engine (tools/pnl.js): what to
// read, which reading may be trusted, and the flat valuation item in the shape a DLMM one has.
// Chain reads go through read.js; the SDK is loaded there on the first read.
import { log } from "../../logger.js";
import { discoverProPositions, readProPositions } from "./read.js";
import { sqrtPriceToPrice, tickToPrice, rangeView } from "./bins.js";
import { DLMM_PRO, noteProPool } from "./venue.js";

/** A Pro read may hold the DLMM rows back for at most this long after they are ready. */
export const PRO_EXTRA_WAIT_MS = 2_500;
export const PRO_RECORD_TIMEOUT_MS = 1_500; // the API hangs at times; the last good basis serves then
const REGRESSION_MAX = 3;
const REGRESSION_MAX_MS = 30_000;
const UNREADABLE_BACKOFF_MS = 5 * 60_000;
const RPC_ALERT_AFTER_MS = 5 * 60_000;

// ─── Which reading may be trusted ────────────────────────────────────────────
// The read pool rotates endpoints, so an answer can come from a node behind the last one.

const _seen = new Map(); // position → { slot, behind, since, absentAt }
const ABSENT_ONCE = { problem: "absent", detail: null };
/** Has the process read this account as a Pro position? */
export const proSeen = (position) => _seen.has(position);
/** Newest slot the account was seen at, or null. */
export const proSeenSlot = (position) => (_seen.get(position)?.absentAt == null ? _seen.get(position)?.slot : null) ?? null;

/**
 * Judge one position of a read at `slot`. "ok" | "gone" | { problem }. An account is gone only
 * when two reads in a row do not show it, both at or after the slot it was last seen at; an older
 * answer is never evidence.
 */
export function judgeProReading(position, item, slot, now = Date.now()) {
  if (item?.error) return { problem: item.error, detail: item.detail };
  const last = _seen.get(position);
  if (last && !(slot >= last.slot)) {
    last.since ??= now;
    last.behind += 1;
    if (last.behind <= REGRESSION_MAX && now - last.since < REGRESSION_MAX_MS) return { problem: "behind", detail: `node at slot ${slot}, last reading at ${last.slot}` };
    // One bogus high slot must not blind the bot for longer: start again from this answer.
    _seen.set(position, { slot, behind: 0, since: null, absentAt: item ? null : slot });
    return item ? "ok" : ABSENT_ONCE;
  }
  if (!item) {
    // The reference stays, so an older answer that still shows the account is "behind".
    if (last?.absentAt != null) return "gone";
    _seen.set(position, { slot, behind: 0, since: null, absentAt: slot });
    return ABSENT_ONCE;
  }
  _seen.set(position, { slot, behind: 0, since: null, absentAt: null });
  return "ok";
}

// ─── The flat item ───────────────────────────────────────────────────────────

/**
 * The position in 1 % steps for the rules. Two deliberate differences to read.js' own view:
 * the steps are those of the RAW price (Y units per X unit), because every reader of a bin turns
 * it into a price with the decimals applied afterwards; and where the steps of price and edge
 * coincide the active step is moved to the side the exact price is on, so that a rule comparing
 * bin numbers never disagrees with in_range. In a gap it stays between the edges, on no side.
 */
export function proSteps(item) {
  const shown = item.ranges.filter((r) => r.liquidity !== "0");
  const raw = (shown.length ? shown : item.ranges).map((r) => ({ lower_price: tickToPrice(r.lower_tick, 0, 0), upper_price: tickToPrice(r.upper_tick, 0, 0) }));
  const v = rangeView(raw, sqrtPriceToPrice(item.sqrt_price, 0, 0), { side: item.side });
  if (!v) return null;
  const active = v.side === "above" ? Math.max(v.active_bin, v.upper_bin + 1)
    : v.side === "below" ? Math.min(v.active_bin, v.lower_bin - 1)
      : Math.min(Math.max(v.active_bin, v.lower_bin), v.upper_bin);
  return { ...v, active_bin: active };
}

export function proFlatItem(item) {
  const steps = proSteps(item);
  if (!steps) return null;
  const shown = item.ranges.filter((r) => r.liquidity !== "0");
  const edges = shown.length ? shown : item.ranges;
  return {
    venue: DLMM_PRO,
    position: item.position, pool: item.pool,
    baseMint: item.token_x_mint, tokenXMint: item.token_x_mint, tokenYMint: item.token_y_mint,
    decX: item.decimals_x, decY: item.decimals_y,
    binStep: steps.bin_step, active: steps.active_bin, lower: steps.lower_bin, upper: steps.upper_bin,
    xRaw: item.amount_x_raw, yRaw: item.amount_y_raw, feeXRaw: item.fee_x_raw, feeYRaw: item.fee_y_raw,
    price: item.price, // exact pool price, whole Y per whole X: the value and the card use it, not the step
    priceLower: Math.min(...edges.map((r) => r.lower_price)),
    priceUpper: Math.max(...edges.map((r) => r.upper_price)),
    inRange: item.in_range,
    // What a transaction on the position changes in its account (tx-unindexed.js); swaps do not.
    chain: { updatedAt: item.slot, claimedX: null, claimedY: null, lower: steps.lower_bin, upper: steps.upper_bin,
      shares: `${item.layout_version}:${item.ranges.map((r) => `${r.lower_tick}/${r.upper_tick}/${r.liquidity}/${r.fee_checkpoint}`).join(",")}` },
    binData: [],
    rowFields: {
      venue: DLMM_PRO, nft_mint: item.nft_mint, side: item.side, bins_outside: steps.bins_outside,
      range_count: item.ranges.length,
      tick_lower: Math.min(...edges.map((r) => r.lower_tick)), tick_upper: Math.max(...edges.map((r) => r.upper_tick)), tick_current: item.tick_current,
      locked_pct: item.locked_pct, close_blocked: item.blocked?.close ?? null,
    },
  };
}

/**
 * Meteora's own PnL % of a Pro record, re-expressed at our pool price. Meteora values token X at a
 * MARKET price, up to 5 % from the pool's, so the two figures differ without anything being wrong;
 * its price is in the record (amountSol / amount). null when the record does not carry it.
 */
export function proReportedPct(record, poolPriceSol) {
  const pct = record?.pnlSolPctChange;
  const deposits = Number(record?.allTimeDeposits?.total?.sol);
  if (!Number.isFinite(pct) || !(deposits > 0)) return null;
  let shift = 0;
  for (const t of [record.unrealizedPnl?.balanceTokenX, record.unrealizedPnl?.unclaimedFeeTokenX]) {
    if (!(t?.amount > 0)) continue;
    if (!Number.isFinite(t.amountSol) || !(poolPriceSol > 0)) return null;
    shift += t.amount * poolPriceSol - t.amountSol;
  }
  return pct + (shift / deposits) * 100;
}

// ─── A position that could not be read ───────────────────────────────────────

const _lastRow = new Map(); // position → last good scan row
export const rememberProRow = (row) => {
  _lastRow.set(row.position, row);
  if (row.pnl_quality === "valid" && row.total_value_sol + row.fee_x_amount_raw + row.fee_y_amount_raw > 0) _funded.set(row.position, row.pnl_sol_rule);
};

const _funded = new Map(); // position → SOL PnL of the last valid reading that held something
const _emptySince = new Map();
const EMPTY_ACCEPT_MS = 15 * 60_000;
/**
 * An account that is still open but holds nothing and owes no fees reads as a total loss until
 * Meteora shows the withdrawal that emptied it. → why such a reading is not valid, or null.
 * Accounted for = a withdrawal is known and the loss did not jump by a quarter of the deposits since
 * the last reading with contents; or the reading has stood 15 minutes with a withdrawal known.
 */
export function proEmptyProblem(f, { withdrawSol, pnlSol, depositsSol, tracked }, now = Date.now()) {
  if ([f.xRaw, f.yRaw, f.feeXRaw, f.feeYRaw].some((v) => Number(v) > 0)) { _emptySince.delete(f.position); return null; }
  if (!_emptySince.has(f.position)) _emptySince.set(f.position, now);
  const last = _funded.get(f.position) ?? tracked?.last_clean_pnl?.pnl_sol ?? null;
  const settled = withdrawSol > 0 && (last == null || pnlSol >= last - depositsSol / 4 || now - _emptySince.get(f.position) >= EMPTY_ACCEPT_MS);
  return settled ? null : "the position is empty and Meteora does not show the withdrawal yet";
}

const WHY = {
  rpc: "the position could not be read from the chain",
  behind: "the chain answer was older than the last reading",
  slow: "the chain read took too long",
  overtaken: "the chain read began before the last transaction on the position",
  absent: "the position account was not found; this is being confirmed",
  not_held: "the NFT of this position is no longer in the wallet",
  unreadable: "the position or its pool could not be read completely",
  unknown_layout: "the position has a layout this version does not know",
  wrong_owner: "the position account belongs to another program",
};
// No answer about the position, as opposed to one that cannot be understood.
const MISSED = new Set(["rpc", "behind", "slow", "absent", "overtaken"]);
/** Kept open and visible, with its last figures, but no rule may act on it. */
export function unreadableProRow(tracked, { problem, detail = null }, { operationEndedAt = null } = {}) {
  const last = _lastRow.get(tracked.position) ?? {
    position: tracked.position, pool: tracked.pool, pair: tracked.pool_name, base_mint: tracked.base_mint ?? null,
    venue: DLMM_PRO, nft_mint: tracked.nft_mint ?? null,
    lower_bin: tracked.bin_range?.min ?? null, upper_bin: tracked.bin_range?.max ?? null, bin_step: tracked.bin_step ?? null,
    total_value_usd: null, total_value_true_usd: null, pnl_pct: null, pnl_usd: null, unclaimed_fees_usd: null,
    price_lower: tracked.price_range?.lower ?? null, price_upper: tracked.price_range?.upper ?? null,
    in_range: tracked.out_of_range_since == null, minutes_out_of_range: 0, bins: [], pnl_ticks: [], pnl_basis: "sol",
    age_minutes: tracked.deployed_at ? Math.floor((Date.now() - Date.parse(tracked.deployed_at)) / 60_000) : null,
  };
  const text = WHY[problem] ?? problem;
  const since = _episodes.get(tracked.position)?.since;
  // The last value cannot be counted beside the wallet: there is none, or the account has changed or gone since.
  const unread = last.total_value_usd == null || problem === "absent" || problem === "overtaken" || operationEndedAt > last.read_started_at;
  const missed = MISSED.has(problem) && since != null && Date.now() - since < REGRESSION_MAX_MS;
  const elsewhere = problem === "not_held" ? { total_value_usd: 0, total_value_true_usd: 0, unclaimed_fees_usd: 0, unclaimed_fees_true_usd: 0 } : {}; // not the wallet's money
  return {
    ...last,
    ...elsewhere,
    active_bin: null, price_active: null, side: null, bins_outside: null,
    fee_per_tvl_24h: null, pnl_pct_reported: null, pnl_pct_diff: null,
    instruction: tracked.instruction ?? null, hold_mode: tracked.hold_mode === true, hold_reason: tracked.hold_reason ?? null,
    ...(unread && problem !== "not_held" ? { pro_unread: true } : {}), // the balance sampler skips (index.js)
    ...(missed ? { reading_missed: true } : {}), // position-step.js: skip the tick, keep a counting exit signal
    pnl_pct_suspicious: true, pnl_management_ready: false, pnl_quality: "unreadable",
    pnl_quality_reason: detail && problem !== "rpc" ? `${text} (${detail})` : text,
  };
}

// ─── Discovery ───────────────────────────────────────────────────

const _badUntil = new Map(); // untracked position that cannot be read → retry time
export const noteUntrackedUnreadable = (position, now = Date.now()) => { _badUntil.set(position, now + UNREADABLE_BACKOFF_MS); };

// A tracked position whose NFT two listings in a row did not show: sold or sent to another wallet.
// Its account is still there, so it is not closed, and nobody here can close it.
const _missingNft = new Map(); // position → listings in a row without it
export const proNotHeld = (position) => _missingNft.get(position) >= 2;

/**
 * Has the wallet a Pro position the bot does not track, or has a tracked one lost its NFT? One
 * token-account listing. Never throws: null when the listing failed.
 */
export async function proDiscoveryHint({ rpc, owner, trackedOpen, now = Date.now() }) {
  try {
    const list = await discoverProPositions({ rpc, owner, now });
    const open = new Set(trackedOpen);
    const added = list.filter((p) => !open.has(p.position) && !(now < _badUntil.get(p.position)));
    const held = new Set(list.map((p) => p.position));
    for (const a of _missingNft.keys()) if (held.has(a) || !open.has(a)) _missingNft.delete(a);
    for (const a of trackedOpen) if (!held.has(a)) _missingNft.set(a, (_missingNft.get(a) ?? 0) + 1);
    const gone = trackedOpen.filter((a) => !held.has(a) && !(now < _badUntil.get(a)));
    for (const a of gone) noteUntrackedUnreadable(a, now); // an NFT moved to another wallet stays missing
    return { added: added.map((p) => p.position), gone };
  } catch (e) {
    log("pnl_warn", `[DLMM_PRO] position listing failed: ${e.message}`);
    return null;
  }
}

const _created = new Map();
/** Creation time in ms: Meteora's, else the oldest transaction of the account, else null. */
export async function proCreatedMs({ rpc, position, record }) {
  if (record?.createdAt > 0) return record.createdAt * 1000;
  if (_created.has(position)) return _created.get(position);
  try {
    const sigs = await rpc("getSignaturesForAddress", [position, { limit: 1000 }]);
    const at = Array.isArray(sigs) && sigs.length > 0 && sigs.length < 1000 ? Number(sigs.at(-1).blockTime) * 1000 : null;
    if (at > 0) _created.set(position, at);
    return at > 0 ? at : null;
  } catch {
    return null;
  }
}

// ─── Notices ─────────────────────────────────────────────────────────────────

let _notify = null;
/** fn({ pair, position, text }): index.js sends it to Telegram. */
export const setProNotice = (fn) => { _notify = fn; };
const _episodes = new Map(); // position → { since, told }
/** One log line and one message per spell of unreadable answers: at once for a layout, after 5 min for the RPC. */
export function noteProReadable(position, pair, problem, { quiet = false, now = Date.now() } = {}) {
  if (!problem) {
    const e = _episodes.get(position);
    if (!e) return;
    _episodes.delete(position);
    if (e.told) tellPro({ position, pair, text: "The position can be read again; the exit rules are active." });
    return;
  }
  const e = _episodes.get(position) ?? { since: now, told: false, logged: false };
  _episodes.set(position, e);
  if (quiet) return;
  if (!e.logged) { e.logged = true; log("pnl_warn", `[DLMM_PRO] ${pair} ${position.slice(0, 8)}: ${WHY[problem.problem] ?? problem.problem}${problem.detail ? ` (${problem.detail})` : ""} — no rule acts on it until it can be read`); }
  const lasting = ["unknown_layout", "wrong_owner", "not_held"].includes(problem.problem);
  if (e.told || !(lasting || now - e.since >= RPC_ALERT_AFTER_MS)) return;
  e.told = true;
  tellPro({ position, pair, text: `${(WHY[problem.problem] ?? problem.problem).replace(/^./, (c) => c.toUpperCase())}. No exit rule can act on it. Please watch it in Meteora.` });
}
export function tellPro(msg) { try { _notify?.(msg); } catch { /* a message never breaks a read */ } }

export function resetProRowsForTests() {
  for (const m of [_seen, _missingNft, _lastRow, _funded, _emptySince, _badUntil, _created, _episodes]) m.clear();
}
export { discoverProPositions, readProPositions, noteProPool };
