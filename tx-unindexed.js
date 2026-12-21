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
 *   start  the position ACCOUNT changed in a way that moves value — its per-bin liquidity shares
 *          or its claimed-fee counters (chainStampOf, read from the same account read every
 *          valuation already makes: no request) — while Meteora's totals held for it are from
 *          before the change. The bin range counts only when the read carries no shares. A read
 *          with no chain stamp at all falls back to "the latest signature changed and that
 *          transaction did not fail".
 *   end    any of Meteora's three totals (deposits, withdrawals, claimed fees) differs from the
 *          totals held when the episode started ("indexed" — the FIRST move of any one total;
 *          the event names which moved), or TX_UNINDEXED_MAX_MS after the latest change, never
 *          more than TX_UNINDEXED_TOTAL_MAX_MS after the first ("timeout").
 *   retry  while open, the caller refetches Meteora's record every TX_UNINDEXED_RETRY_MS
 *          instead of serving the cached one for depositCacheTtlSec.
 *   explained  ORDER-based, decided once, when the change is first observed: the bot noted a
 *          transaction of its own on the position (noteOwnTx) before that observation and that
 *          note is still standing, or the position has a live pending_flow. A note stands until
 *          a change consumes it, or until a reading more than TX_UNINDEXED_OWN_STANDING_MS after
 *          it still shows the account unchanged (the send did not land; inside that time an
 *          unchanged reading is a send in flight or a node behind). There is no limit on how
 *          long after the note the change may first be read. A note made AFTER an unexplained
 *          change was observed never explains it, and an explained change never clears an
 *          episode that is already unexplained.
 * Never an episode: first sight of a position (only seeds), no Meteora totals held, a read from
 * a node behind the last one (regressed stamp), a failed transaction (changes nothing in the
 * account), a change of `lastUpdatedAt` alone (e.g. a claim of zero fees), a resize of the bin
 * range that moves no liquidity.
 *
 * Leaf module (imports only rule-mode.js). No I/O, no clock of its own: `now` is passed in.
 * State is in memory: a restart mid-episode forgets it (readings are trusted as before).
 */
import { modeFor } from "./rule-mode.js";

export const TX_UNINDEXED_RETRY_MS = 20_000;
export const TX_UNINDEXED_MAX_MS = 10 * 60_000;
export const TX_UNINDEXED_TOTAL_MAX_MS = 20 * 60_000;
/** An own-transaction note is dropped by a reading this long after it that shows no change. */
export const TX_UNINDEXED_OWN_STANDING_MS = 120_000;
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

const TOTAL_KEYS = Object.freeze(["deposits", "withdrawals", "fees"]);
/** Which of the three totals differ between two readings (names, in a fixed order). */
export function totalsMovedKeys(a, b) {
  if (!a || !b) return [];
  return TOTAL_KEYS.filter((k) => Math.abs(a[k] - b[k]) > TX_UNINDEXED_TOTAL_EPS);
}
export function totalsMoved(a, b) {
  return totalsMovedKeys(a, b).length > 0;
}

const str = (v) => {
  if (v == null) return null;
  try { const s = v.toString(); return typeof s === "string" && s !== "[object Object]" ? s : null; } catch { return null; }
};
const isZeroShare = (s) => s == null || /^0*(\.0*)?$/.test(s);

/**
 * What a transaction on the position changes in its account, from the SDK's processed position
 * (positionData): { updatedAt (seconds, or null), claimedX, claimedY (raw strings, or null),
 * shares (digest of the NON-ZERO per-bin liquidity shares, or null), lower, upper }. Null when
 * the read carries none of them (the caller then falls back to the signature).
 *
 * The digest covers every (binId, shares) pair with shares > 0. A bin without shares adds
 * nothing to it, so growing or shrinking the range over empty bins leaves it unchanged, while
 * any change of any bin's shares — added to, reduced, emptied (the pair leaves the set), or a
 * first deposit into an empty bin (a pair joins it) — changes the set and hence the digest
 * (but for a 32-bit hash collision).
 */
export function chainStampOf(d) {
  if (!d || typeof d !== "object") return null;
  const upd = str(d.lastUpdatedAt);
  const updatedAt = upd != null && Number.isFinite(Number(upd)) ? Number(upd) : null;
  const claimedX = str(d.totalClaimedFeeXAmount);
  const claimedY = str(d.totalClaimedFeeYAmount);
  let shares = null;
  if (Array.isArray(d.positionBinData) && d.positionBinData.some((b) => b && b.positionLiquidity != null)) {
    let h = 0x811c9dc5; // FNV-1a over "binId:shares;" of the bins that hold shares
    let n = 0;
    for (const b of d.positionBinData) {
      const share = str(b?.positionLiquidity);
      if (isZeroShare(share)) continue;
      n += 1;
      const s = `${b?.binId}:${share};`;
      for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
    }
    shares = `${n}:${h.toString(16)}`;
  }
  if (updatedAt == null && claimedX == null && claimedY == null && shares == null) return null;
  const bin = (v) => (v == null || !Number.isFinite(Number(v)) ? null : Number(v));
  return { updatedAt, claimedX, claimedY, shares, lower: bin(d.lowerBinId), upper: bin(d.upperBinId) };
}

const big = (s) => { try { return s == null ? null : BigInt(s); } catch { return null; } };

/**
 * prev → next: "changed" (a value-moving part differs: shares or claimed counters; the range
 * only when either side has no shares digest), "advanced" (only lastUpdatedAt moved — nothing
 * Meteora's totals would show), "same", or "regressed" (next is OLDER: a lower lastUpdatedAt or
 * a lower claimed counter — a node behind the previous read; the caller keeps prev).
 */
export function compareChainStamp(prev, next) {
  if (!prev || !next) return "same";
  if (prev.updatedAt != null && next.updatedAt != null && next.updatedAt < prev.updatedAt) return "regressed";
  for (const k of ["claimedX", "claimedY"]) {
    const a = big(prev[k]); const b = big(next[k]);
    if (a != null && b != null && b < a) return "regressed";
  }
  const differs = (k) => prev[k] != null && next[k] != null && prev[k] !== next[k];
  if (differs("shares") || differs("claimedX") || differs("claimedY")) return "changed";
  const sharesKnown = prev.shares != null && next.shares != null;
  if (!sharesKnown && (differs("lower") || differs("upper"))) return "changed";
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
    case "indexed": {
      const moved = Array.isArray(event.moved) && event.moved.length ? event.moved.join(", ") : "none";
      return `${tag} indexed after ${Math.round((event.ms || 0) / 1000)} s (deposits ${fmt(event.from?.deposits)} → ${fmt(event.to?.deposits)}, withdrawals ${fmt(event.from?.withdrawals)} → ${fmt(event.to?.withdrawals)}, fees ${fmt(event.from?.fees)} → ${fmt(event.to?.fees)}; moved: ${moved})${shadow ? " (txUnindexedGuardMode=shadow)" : ""}`;
    }
    case "timeout":
      return `${tag} not indexed after ${Math.round((event.ms || 0) / 60_000)} min — readings trusted again${shadow ? " (txUnindexedGuardMode=shadow)" : ""}`;
    default:
      return null;
  }
}

/**
 * The per-position tracker. All methods are synchronous and never throw on odd input.
 *   observe(address, { stamp, sig, sigTxFailed, ownFlow, now }) → events[]   once per read, before the fetch
 *   seedTotals(address, totals)           the record SERVED to this read (cache hit included), when none is held
 *   retryDue(address, now) → boolean      should Meteora's record be refetched for it now
 *   noteFetch(address, totals, now) → events[]   after a SUCCESSFUL fetch of its pool
 *   noteFetchFailed(address, now, waitMs) after a failed one
 *   announce(address) → events[]          once per read, after the fetch: the "start" event
 *   noteOwnTx(address, now)               the bot sends / sent a transaction on it
 *   status(address) → { active, explained, flag } | null
 *   noteFlaggedReading(address)           a reading was marked unverified
 * Events: { type: "start" | "indexed" | "timeout", address, ms?, from?, to?, moved?, summary? }.
 * "indexed" / "timeout" are emitted (with `summary`, the finished episode) only for an episode
 * that was announced, i.e. unexplained and still open after the fetch of the read that opened it.
 */
export function createTxUnindexedGuard() {
  const byPosition = new Map();
  const get = (address) => {
    let s = byPosition.get(address);
    if (!s) { s = { seen: false, stamp: null, sig: undefined, totals: null, own: null, episode: null }; byPosition.set(address, s); }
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
        moved: Array.isArray(extra.moved) ? extra.moved : null,
        from: extra.from ?? ep.baseline ?? null, to: extra.to ?? null,
      },
    }];
  };

  return {
    observe(address, { stamp = null, sig = undefined, sigTxFailed = false, ownFlow = false, now = Date.now() } = {}) {
      if (!address) return [];
      const s = get(address);
      const events = [];
      if (s.episode && now >= s.episode.until) events.push(...finish(address, s, "timeout", now));
      // First sight: the state read now is the starting point; a note made before it (the
      // deploy's own signature) has nothing left to explain.
      if (!s.seen) { s.seen = true; s.own = null; }

      let trigger = null;
      let unchanged = false;
      if (stamp) {
        if (!s.stamp) s.stamp = stamp;
        else {
          const c = compareChainStamp(s.stamp, stamp);
          if (c === "changed") { trigger = "chain"; s.stamp = stamp; }
          else if (c === "advanced") { s.stamp = stamp; unchanged = true; }
          else if (c === "same") unchanged = true;
        }
      } else if (sig !== undefined && s.sig !== undefined) {
        if (sig != null && sig !== s.sig && !sigTxFailed) trigger = "signature";
        else unchanged = true;
      }
      if (sig !== undefined) s.sig = sig;

      // An own-transaction note that a later reading still shows nothing of: the send did not land.
      if (unchanged && s.own && now - s.own.at > TX_UNINDEXED_OWN_STANDING_MS) s.own = null;

      if (trigger) {
        const explained = !!ownFlow || !!s.own; // decided here, once: the order of note and observation
        s.own = null;                           // a note explains one change
        const ep = s.episode;
        if (ep) {
          // A second transaction inside the episode: the totals have not moved yet (or the
          // episode would have ended), so the baseline stands; the bound restarts, capped.
          ep.changes += 1;
          ep.until = Math.min(now + TX_UNINDEXED_MAX_MS, ep.firstAt + TX_UNINDEXED_TOTAL_MAX_MS);
          ep.nextRetryAt = now;
          if (!explained) ep.explained = false; // an explained change never clears an unexplained one
        } else if (s.totals) {
          s.episode = {
            firstAt: now, until: now + TX_UNINDEXED_MAX_MS, baseline: s.totals,
            nextRetryAt: now, explained, announced: false, changes: 1, trigger, flagged: 0,
          };
        }
      }
      return events;
    },
    seedTotals(address, totals) {
      if (!address || !totals) return;
      const s = get(address);
      if (!s.totals && !s.episode) s.totals = totals;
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
      const moved = totals ? totalsMovedKeys(ep.baseline, totals) : [];
      if (moved.length > 0) {
        const from = ep.baseline;
        s.totals = totals;
        return finish(address, s, "indexed", now, { from, to: totals, moved });
      }
      ep.nextRetryAt = now + TX_UNINDEXED_RETRY_MS;
      return [];
    },
    noteFetchFailed(address, now = Date.now(), waitMs = TX_UNINDEXED_RETRY_MS) {
      const ep = byPosition.get(address)?.episode;
      if (ep) ep.nextRetryAt = now + Math.max(TX_UNINDEXED_RETRY_MS, Number(waitMs) || 0);
    },
    noteOwnTx(address, now = Date.now()) {
      if (!address) return;
      get(String(address)).own = { at: now };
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
