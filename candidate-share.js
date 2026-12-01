/**
 * candidate-share.js — a short-lived shared result for the screening candidate fetch
 * (efficiency review L2). Leaf module (no imports; every effect is injected).
 *
 * The opportunity poller fetches candidates every 45 s; when it triggers a screening cycle,
 * the cycle used to fetch them all again seconds later (4–14 Meteora requests, rival lookups
 * and document writes each time). Now the poller STORES what it fetched and the next cycle
 * may CONSUME it once, when all of these hold:
 *   - the fetch STARTED less than `ttlMs` (30 s) ago (the lifetime counts from the start of the
 *     fetch, so nothing served is older than 30 s);
 *   - it was produced for the same key: the effective admit limit and `config.screening` (both captured
 *     at the START of the fetch, so a reload during it cannot relabel the list), and the
 *     open pools / base mints. On the producer side that occupancy is the one the fetch ITSELF
 *     used to exclude occupied pools (handed back through `capture.occupancy`, never re-read
 *     after the fetch), on the consumer side it comes from the cycle's own forced position
 *     read. A position that opened (or closed) while the poll was fetching therefore makes the
 *     keys differ;
 *   - `recheck(result.candidates, { occupancy })` finds nothing wrong with the admitted pools
 *     NOW (blacklist, blocked deployer, pool / token cooldown, enforce post-stop and re-entry
 *     verdicts, SOL-quote rule, and occupancy against the consumer's forced read). A single hit
 *     discards the entry and the cycle fetches fresh, so the list the cycle sees is never one a
 *     fresh fetch would not admit for a reason the reuse would have had to patch.
 * A fetch that does not report the occupancy it used is not stored. The entry is consumed on
 * use (one cycle per poll) and the served object is a deep copy: the cycle annotates candidates
 * (rug signals etc.) and must not write into the stored one. The fetch's side effects
 * (rejected-candidate capture, funnel log, TVL-drain snapshot, shadow would-skip lines) happen
 * once, in the producing fetch.
 */

export const CANDIDATE_SHARE_TTL_MS = 30_000;

function deepCopy(x) {
  return typeof structuredClone === "function" ? structuredClone(x) : JSON.parse(JSON.stringify(x));
}

/**
 * Canonical occupancy (sorted, de-duplicated open pools and base mints) from a position list.
 * The same function shapes both sides of the key.
 */
export function occupancyOf(positions) {
  const list = Array.isArray(positions) ? positions : [];
  const pools = [...new Set(list.map((p) => p?.pool).filter(Boolean).map(String))].sort();
  const mints = [...new Set(list.map((p) => p?.base_mint).filter(Boolean).map(String))].sort();
  return { pools, mints };
}

/**
 * @param {object} o
 * @param {(args:{limit:number, onOccupancy:(positions:object[])=>void})=>Promise<object>} o.fetch
 *        the real candidate fetch; it must call `onOccupancy` with the position list it used to
 *        exclude occupied pools
 * @param {(args:{limit:number, occupancy:{pools:string[],mints:string[]}, snap?:any})=>string} o.keyOf
 *        the reuse key (limit, config, occupancy) — no I/O. `snap` is what `snapshotOf` returned
 *        (producer side only); without it keyOf reads the live limit / config (consumer side)
 * @param {(args:{limit:number})=>any} [o.snapshotOf]
 *        the limit and config parts of the key, taken at the START of the producer's fetch, so a
 *        threshold reload while the fetch is in flight cannot label an old-config list with the new key
 * @param {(candidates:object[], ctx:{occupancy:{pools:string[],mints:string[]}})=>Promise<{ok:boolean,reason?:string}>} o.recheck
 * @param {()=>number} [o.now]
 * @param {number} [o.ttlMs]
 * @param {(msg:string)=>void} [o.log]
 */
export function createCandidateShare({ fetch, keyOf, snapshotOf = () => undefined, recheck, now = Date.now, ttlMs = CANDIDATE_SHARE_TTL_MS, log = () => {} }) {
  let entry = null; // { key, at, result }
  const stats = { fetches: 0, stored: 0, reused: 0, discarded: 0 };

  return {
    stats,
    invalidate(reason = "") { if (entry) { entry = null; stats.discarded++; if (reason) log(`[CANDIDATE_SHARE] dropped: ${reason}`); } },
    peek() { return entry ? { key: entry.key, at: entry.at } : null; },

    /** Producer (opportunity poll): always fetches, then stores a copy. */
    async fetchAndStore({ limit }) {
      stats.fetches++;
      const startedAt = now();
      let snap;
      try { snap = snapshotOf({ limit }); } catch { snap = undefined; }
      let seen = null;
      const onOccupancy = (positions) => { try { seen = occupancyOf(positions); } catch { seen = null; } };
      entry = null; // a new poll supersedes whatever was stored
      const result = await fetch({ limit, onOccupancy });
      try {
        if (result && !result._error && Array.isArray(result.candidates)) {
          if (!seen) {
            log("[CANDIDATE_SHARE] not stored: the fetch did not report the open positions it used");
          } else {
            entry = { key: keyOf({ limit, occupancy: seen, snap }), at: startedAt, result: deepCopy(result) };
            stats.stored++;
          }
        }
      } catch (err) {
        entry = null; // sharing is an optimisation: never break the poll
        log(`[CANDIDATE_SHARE] not stored: ${err?.message || err}`);
      }
      return result;
    },

    /**
     * Consumer (screening cycle): the stored result when it may be served, else a fresh fetch.
     * `positions` = the cycle's own forced position read; without it nothing is reused.
     */
    async fetchOrReuse({ limit, positions = null }) {
      const e = entry;
      entry = null; // one-shot, whatever happens next
      let why = null;
      const age = e ? now() - e.at : NaN;
      if (!e) why = "none stored";
      else if (!(age >= 0) || age >= ttlMs) why = `fetched ${Math.round(age / 1000)} s ago (ttl ${Math.round(ttlMs / 1000)} s)`;
      else if (!Array.isArray(positions)) why = "no position read for this cycle";
      else {
        try {
          const occupancy = occupancyOf(positions);
          if (keyOf({ limit, occupancy }) !== e.key) why = "limit, thresholds or open positions changed";
          else {
            const v = await recheck(e.result.candidates, { occupancy });
            if (!v?.ok) why = `re-check: ${v?.reason || "failed"}`;
          }
        } catch (err) { why = `re-check error: ${err?.message || err}`; }
      }
      if (!why) {
        try {
          const served = deepCopy(e.result);
          stats.reused++;
          log(`[CANDIDATE_SHARE] reused the opportunity poll's candidate list (fetch started ${Math.round(age / 1000)} s ago, ${served.candidates.length} candidate(s)) — no new fetch`);
          return served;
        } catch (err) { why = `copy failed: ${err?.message || err}`; }
      }
      if (e) { stats.discarded++; log(`[CANDIDATE_SHARE] not reused (${why}) — fetching`); }
      stats.fetches++;
      return fetch({ limit, onOccupancy: () => {} });
    },
  };
}
