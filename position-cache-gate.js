/**
 * position-cache-gate.js — when may getMyPositions answer from its cache instead of reading
 * the chain. Leaf module (no imports), extracted from tools/dlmm.js on 2026-12-01
 * (efficiency review L2) so the rule can be tested without RPC.
 *
 * Two ways to be served from the cache:
 *   - the long one (existing, unchanged): a non-forced read younger than `ttlMs` (5 min);
 *   - NEW (L2): any read, forced or not, whose caller passed `maxAgeMs`, whose cache is
 *     younger than that AND whose cache is `cacheCurrent`. Only the opportunity poller's slot
 *     pre-check passes `maxAgeMs`: it only decides whether to look further, and whatever it
 *     triggers re-reads the positions itself (runScreeningCycle: force:true; executor deploy
 *     check: force:true).
 *
 * Mutations: a deploy / close / claim / rebalance zeroes the cache stamp and bumps a mutation
 * counter (tools/dlmm.js markPositionsMutated). That alone does NOT guarantee the cache is never
 * fresh after a mutation: a read that STARTED before the mutation and is delivered after it puts
 * its (older) position list back under a fresh stamp — this was already so before L2 and is left
 * unchanged for every caller that does not pass `maxAgeMs`. tools/dlmm.js remembers the counter
 * at the start of the read that filled the cache; `cacheCurrent` is false when a mutation
 * happened since, and the `maxAgeMs` path then reads. An error result is never served.
 */
export function positionCacheDecision({ force = false, maxAgeMs = null, hasCache = false, cacheAt = 0, now = Date.now(), ttlMs = 300_000, cacheHasError = false, cacheCurrent = true } = {}) {
  if (!hasCache || cacheHasError) return "read";
  const age = now - cacheAt;
  if (!(age >= 0)) return "read"; // clock moved back / unset stamp: never trust it
  const maxAge = Number(maxAgeMs);
  if (Number.isFinite(maxAge) && maxAge > 0 && age < maxAge && cacheCurrent === true) return "cache";
  if (!force && age < ttlMs) return "cache";
  return "read";
}
