/**
 * A transaction on a position that Meteora's deposit record does not show yet (2026-12-21,
 * txUnindexedGuardMode).
 *
 * The valuation is (on-chain amounts + Meteora's allTimeWithdrawals + fees) − allTimeDeposits.
 * The on-chain half is fresh on every read; Meteora's record (tools/pnl.js getMeteoraData) is
 * cached per pool and only as new as Meteora's indexer. A transaction made outside the bot
 * (a Meteora-UI Rebalance, top-up, withdrawal or claim) moves the on-chain half at once, and
 * the record minutes later. In between the reading is off by what the transaction moved:
 * FROGBOY-SOL 3knJJCWH 2026-12-21 00:29:03Z (operator UI Rebalance, ≈ ◎0.099 to the wallet) read
 * −6.47 % instead of −3.18 % for 3.5 min at an unchanged bin, `pnl_quality: valid`. An
 * unindexed top-up reads high the same way.
 *
 * This module decides, per position, whether such a window is open:
 *   start  the position ACCOUNT changed in a way that moves value — its liquidity shares, its
 *          claimed-fee counters or its bin range (chainStampOf, read from the same account read
 *          every valuation already makes: no request) — while Meteora's totals held for it are
 *          from before the change. A read with no chain stamp falls back to "the latest
 *          signature changed and that transaction did not fail".
 *   end    any of Meteora's three totals (deposits, withdrawals, claimed fees) differs from the
 *          totals held when the episode started ("indexed"), or TX_UNINDEXED_MAX_MS after the
 *          latest change, never more than TX_UNINDEXED_TOTAL_MAX_MS after the first ("timeout").
 *   retry  while open, the caller refetches Meteora's record every TX_UNINDEXED_RETRY_MS
 *          instead of serving the cached one for depositCacheTtlSec.
 *   explained  the bot's own transaction (noteOwnTx within TX_UNINDEXED_OWN_WINDOW_MS of the
 *          change, either side) or a live pending_flow: the claim ledger / pending flow already
 *          correct the reading, so it is retried faster but never flagged.
 * Never an episode: first sight of a position (only seeds), no Meteora totals held (new /
 * unindexed position), a read from a node behind the last one (regressed stamp), a failed
 * transaction (changes nothing in the account), a change of `lastUpdatedAt` alone (e.g. a
 * claim of zero fees).
 *
 * Leaf module (imports only rule-mode.js). No I/O, no clock of its own: `now` is passed in.
 * State is in memory: a restart mid-episode forgets it (readings are trusted as before).
 */
import { modeFor } from "./rule-mode.js";

export const TX_UNINDEXED_RETRY_MS = 20_000;
export const TX_UNINDEXED_MAX_MS = 10 * 60_000;
export const TX_UNINDEXED_TOTAL_MAX_MS = 20 * 60_000;
export const TX_UNINDEXED_OWN_WINDOW_MS = 90_000;
export const TX_UNINDEXED_QUALITY = "tx_unindexed";
export const TX_UNINDEXED_REASON = "new transaction on the position not yet in Meteora's record";
/** Totals closer than this (SOL) are the same figure. */
export const TX_UNINDEXED_TOTAL_EPS = 1e-9;

export function txUnindexedGuardMode(mgmt) {
  return modeFor("txUnindexedGuardMode", mgmt?.txUnindexedGuardMode);
}

/** Meteora's three account totals of a /pnl record in SOL, or null without a usable record. */
export function recordTotals(meteora) {
  if (!meteora || typeof meteora !== "object") return null;
  const raw = meteora.allTimeDeposits?.total?.sol;
  if (raw == null || raw === "") return null;
  const deposits = Number(raw);
  if (!Number.isFinite(deposits)) return null;
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  return {
    deposits,
    withdrawals: num(meteora.allTimeWithdrawals?.total?.sol),
    fees: num(meteora.allTimeFees?.total?.sol),
  };
}

export function totalsMoved(a, b) {
  if (!a || !b) return false;
  return Math.abs(a.deposits - b.deposits) > TX_UNINDEXED_TOTAL_EPS
    || Math.abs(a.withdrawals - b.withdrawals) > TX_UNINDEXED_TOTAL_EPS
    || Math.abs(a.fees - b.fees) > TX_UNINDEXED_TOTAL_EPS;
}

const str = (v) => {
  if (v == null) return null;
  try { const s = v.toString(); return typeof s === "string" && s !== "[object Object]" ? s : null; } catch { return null; }
};

/**
 * What a transaction on the position changes in its account, from the SDK's processed position
 * (positionData): { updatedAt (seconds, or null), claimedX, claimedY (raw strings, or null),
 * shares (digest of the per-bin liquidity shares, or null), lower, upper }. Null when the read
 * carries none of them (the caller then falls back to the signature).
 */
export function chainStampOf(d) {
  if (!d || typeof d !== "object") return null;
  const upd = str(d.lastUpdatedAt);
  const updatedAt = upd != null && Number.isFinite(Number(upd)) ? Number(upd) : null;
  const claimedX = str(d.totalClaimedFeeXAmount);
  const claimedY = str(d.totalClaimedFeeYAmount);
  let shares = null;
  if (Array.isArray(d.positionBinData) && d.positionBinData.some((b) => b && b.positionLiquidity != null)) {
    // FNV-1a over "binId:shares" — the shares change only when liquidity is added or removed.
    let h = 0x811c9dc5;
    for (const b of d.positionBinData) {
      const s = `${b?.binId}:${str(b?.positionLiquidity) ?? ""};`;
      for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
    }
    shares = `${d.positionBinData.length}:${h.toString(16)}`;
  }
  if (updatedAt == null && claimedX == null && claimedY == null && shares == null) return null;
  const bin = (v) => (v == null || !Number.isFinite(Number(v)) ? null : Number(v));
  return { updatedAt, claimedX, claimedY, shares, lower: bin(d.lowerBinId), upper: bin(d.upperBinId) };
}

const big = (s) => { try { return s == null ? null : BigInt(s); } catch { return null; } };

/**
 * prev → next: "changed" (a value-moving part differs: shares, claimed counters, range),
 * "advanced" (only lastUpdatedAt moved — nothing Meteora's totals would show), "same", or
 * "regressed" (next is OLDER: a lower lastUpdatedAt or a lower claimed counter — a node behind
 * the previous read; the caller keeps prev).
 */
export function compareChainStamp(prev, next) {
  if (!prev || !next) return "same";
  if (prev.updatedAt != null && next.updatedAt != null && next.updatedAt < prev.updatedAt) return "regressed";
  for (const k of ["claimedX", "claimedY"]) {
    const a = big(prev[k]); const b = big(next[k]);
    if (a != null && b != null && b < a) return "regressed";
  }
  const differs = (k) => prev[k] != null && next[k] != null && prev[k] !== next[k];
  if (differs("shares") || differs("claimedX") || differs("claimedY") || differs("lower") || differs("upper")) return "changed";
  if (prev.updatedAt != null && next.updatedAt != null && next.updatedAt > prev.updatedAt) return "advanced";
  return "same";
}

const fmt = (v) => (Number.isFinite(Number(v)) ? Number(v).toFixed(6) : "n/a");

/** Log lines (category pnl_warn). `mode` is named only in shadow, where readings stay trusted. */
export function txUnindexedLine(event, pair, mode = "enforce") {
  const tag = `[TX_UNINDEXED] ${pair}:`;
  const shadow = mode === "shadow";
  switch (event?.type) {
    case "start":
      return `${tag} new transaction on the position not yet in Meteora's record — readings ${shadow ? "would be unverified" : "unverified"} (retrying every ${TX_UNINDEXED_RETRY_MS / 1000} s, ≤ ${TX_UNINDEXED_MAX_MS / 60_000} min)${shadow ? " (txUnindexedGuardMode=shadow)" : ""}`;
    case "indexed":
      return `${tag} indexed after ${Math.round((event.ms || 0) / 1000)} s (deposits ${fmt(event.from?.deposits)} → ${fmt(event.to?.deposits)}, withdrawals ${fmt(event.from?.withdrawals)} → ${fmt(event.to?.withdrawals)}, fees ${fmt(event.from?.fees)} → ${fmt(event.to?.fees)})${shadow ? " (txUnindexedGuardMode=shadow)" : ""}`;
    case "timeout":
      return `${tag} not indexed after ${Math.round((event.ms || 0) / 60_000)} min — readings trusted again${shadow ? " (txUnindexedGuardMode=shadow)" : ""}`;
    case "explained":
      return `${tag} the new transaction is the bot's own — readings trusted${shadow ? " (txUnindexedGuardMode=shadow)" : ""}`;
    default:
      return null;
  }
}

/**
 * The per-position tracker. All methods are synchronous and never throw on odd input.
 *   observe(address, { stamp, sig, sigTxFailed, ownFlow, now }) → events[]   once per read, before the fetch
 *   announce(address) → events[]          once per read, after the fetch: the "start" event
 *   retryDue(address, now) → boolean      should Meteora's record be refetched for it now
 *   noteFetch(address, totals, now) → events[]   after a SUCCESSFUL fetch of its pool
 *   noteFetchFailed(address, now)         after a failed one
 *   noteOwnTx(address, now)               the bot sends / sent a transaction on it
 *   status(address) → { active, explained, flag } | null
 *   noteFlaggedReading(address)           a reading was marked unverified
 * Events: { type: "start" | "explained" | "indexed" | "timeout", address, ms?, from?, to?,
 * summary? }. "indexed" / "timeout" carry `summary` (the finished episode) only when the
 * episode was announced, i.e. unexplained when it started.
 */
export function createTxUnindexedGuard() {
  const byPosition = new Map();
  const get = (address) => {
    let s = byPosition.get(address);
    if (!s) { s = { stamp: null, sig: undefined, totals: null, ownTxAt: null, episode: null }; byPosition.set(address, s); }
    return s;
  };
  const finish = (address, s, type, now, extra = {}) => {
    const ep = s.episode;
    s.episode = null;
    if (!ep.announced || ep.explained) return [];
    return [{
      type, address, ms: now - ep.firstAt, ...extra,
      summary: {
        started_at: ep.firstAt, ended_at: now, end: type, duration_s: Math.round((now - ep.firstAt) / 1000),
        changes: ep.changes, trigger: ep.trigger, flagged_readings: ep.flagged,
      },
    }];
  };

  return {
    observe(address, { stamp = null, sig = undefined, sigTxFailed = false, ownFlow = false, now = Date.now() } = {}) {
      if (!address) return [];
      const s = get(address);
      const events = [];
      if (s.episode && now >= s.episode.until) events.push(...finish(address, s, "timeout", now));

      let trigger = null;
      if (stamp) {
        if (!s.stamp) s.stamp = stamp;
        else {
          const c = compareChainStamp(s.stamp, stamp);
          if (c === "changed") { trigger = "chain"; s.stamp = stamp; }
          else if (c === "advanced") s.stamp = stamp;
        }
      } else if (sig !== undefined && s.sig !== undefined && sig != null && sig !== s.sig && !sigTxFailed) {
        trigger = "signature";
      }
      if (sig !== undefined) s.sig = sig;

      if (trigger) {
        const ep = s.episode;
        if (ep) {
          // A second transaction inside the episode: the totals have not moved yet (or the
          // episode would have ended), so the baseline stands; the bound restarts, capped.
          ep.changes += 1;
          ep.changeAt = now;
          ep.until = Math.min(now + TX_UNINDEXED_MAX_MS, ep.firstAt + TX_UNINDEXED_TOTAL_MAX_MS);
          ep.nextRetryAt = now;
          ep.explained = false;
        } else if (s.totals) {
          s.episode = {
            firstAt: now, changeAt: now, until: now + TX_UNINDEXED_MAX_MS, baseline: s.totals,
            nextRetryAt: now, explained: false, announced: false, changes: 1, trigger, flagged: 0,
          };
        }
      }

      const ep = s.episode;
      if (ep && !ep.explained) {
        const own = s.ownTxAt != null && Math.abs(s.ownTxAt - ep.changeAt) <= TX_UNINDEXED_OWN_WINDOW_MS;
        if (ownFlow || own) {
          ep.explained = true;
          if (ep.announced) events.push({ type: "explained", address });
        }
      }
      return events;
    },
    /**
     * The start event of an episode that is still open and unexplained AFTER this read's fetch
     * (once per episode). An episode Meteora's record already shows on the read that opened it
     * is never announced, logged or recorded.
     */
    announce(address) {
      const ep = byPosition.get(address)?.episode;
      if (!ep || ep.explained || ep.announced) return [];
      ep.announced = true;
      return [{ type: "start", address }];
    },
    retryDue(address, now = Date.now()) {
      const ep = byPosition.get(address)?.episode;
      return !!ep && now < ep.until && now >= ep.nextRetryAt;
    },
    noteFetch(address, totals, now = Date.now()) {
      if (!address) return [];
      const s = get(address);
      const ep = s.episode;
      if (!ep) { if (totals) s.totals = totals; return []; }
      if (totals && totalsMoved(ep.baseline, totals)) {
        const from = ep.baseline;
        s.totals = totals;
        return finish(address, s, "indexed", now, { from, to: totals });
      }
      ep.nextRetryAt = now + TX_UNINDEXED_RETRY_MS;
      return [];
    },
    noteFetchFailed(address, now = Date.now()) {
      const ep = byPosition.get(address)?.episode;
      if (ep) ep.nextRetryAt = now + TX_UNINDEXED_RETRY_MS;
    },
    noteOwnTx(address, now = Date.now()) {
      if (!address) return;
      get(String(address)).ownTxAt = now;
    },
    status(address) {
      const ep = byPosition.get(address)?.episode;
      if (!ep) return null;
      return { active: true, explained: !!ep.explained, flag: !ep.explained, since: ep.firstAt };
    },
    noteFlaggedReading(address) {
      const ep = byPosition.get(address)?.episode;
      if (ep) ep.flagged += 1;
    },
    /** Drop positions that are no longer read (closed). */
    prune(activeAddresses) {
      for (const address of byPosition.keys()) if (!activeAddresses.has(address)) byPosition.delete(address);
    },
    reset() { byPosition.clear(); },
    size() { return byPosition.size; },
  };
}
