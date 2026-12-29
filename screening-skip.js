/**
 * The two "do not ask the model again" checks of the screening cycle, as pure functions
 * (efficiency review L1, 2026-12-01). Moved out of runScreeningCycle (index.js) unchanged so
 * the cycle can run them twice: once EARLY — right after the lone-candidate skip, before the
 * active-bin reads, the LP study and the candidate blocks — with a safety margin, and once at
 * their old place (no margin), exactly as before.
 *
 * Why the early call can only remove work, never change a decision:
 *  - both checks read only the PASSING set (pool addresses, mcap, holders, fee/TVL of the
 *    condensed candidates) plus the two in-memory stores, and everything that builds the
 *    passing set (token lookups, launchpad / bot-holder / rug / CRI filters, lone-candidate
 *    skip) still runs before the early call;
 *  - the work moved behind it (active-bin reads, LP study, candidate blocks) writes none of
 *    those fields and neither store;
 *  - the only input that differs is the clock: the early call runs Δ earlier (Δ = the time
 *    the moved work takes). Ages only grow, so a check that is true early could turn false Δ
 *    later at a TTL / cooldown boundary. `marginMs` closes that: the early call skips only
 *    when the window has at least `marginMs` left, and a pending "identical set" match inside
 *    the margin blocks an early verdict-cache skip (the late call would report the other
 *    kind). With Δ ≤ marginMs the early call skips only where the late call would skip with
 *    the same kind; everything else falls through to the late call, unchanged. The cycle uses
 *    5 min (index.js SCREENING_EARLY_SKIP_MARGIN_MS). Δ has no hard bound (the active-bin
 *    reads have no overall deadline): if it ever exceeds the margin, ONE cycle at the very end
 *    of a window is skipped where the late call would have asked the model; nothing is
 *    re-stamped, so the next trigger asks and the delay never extends.
 *
 * Fingerprint fix (2026-12-01): from commit 2c81df0 until this fix the fingerprint was
 * `passing.map((p) => p.pool).sort().join(",")` where `p.pool` is the candidate OBJECT, so it
 * stringified to "[object Object],…" and encoded only the NUMBER of passing candidates: any
 * different set of the same size within the cooldown of a decline was skipped unseen. It is now
 * the sorted pool ADDRESSES (`p.pool.pool`); a candidate with no usable address makes the whole
 * fingerprint null, and a null fingerprint is never suppressed and never stored.
 */

/**
 * The declined-set fingerprint: the sorted, comma-joined pool addresses of the passing set, or
 * null when it cannot be told apart (empty set, or any candidate whose address is missing, empty
 * or not a string). null never matches anything and is never stored as a declined fingerprint.
 */
export function candidateFingerprint(passing) {
  if (!Array.isArray(passing) || passing.length === 0) return null;
  const addrs = [];
  for (const p of passing) {
    const a = p?.pool?.pool;
    if (typeof a !== "string" || a.trim() === "") return null;
    addrs.push(a);
  }
  return addrs.sort().join(",");
}

/**
 * "Identical candidate set declined recently" (index.js `_lastDeclinedCandidates`).
 * @returns {{ fp, matches, ageMs, cooldownMs, skip, minLeft }}
 *   matches — same fingerprint and inside the cooldown (no margin);
 *   skip    — same fingerprint and inside the cooldown minus `marginMs`.
 */
export function declinedSetDecision({ passing, last, cooldownMin, now, marginMs = 0 }) {
  const fp = candidateFingerprint(passing);
  const cooldownMs = Math.max(0, Number(cooldownMin ?? 30)) * 60 * 1000;
  const ageMs = now - (last?.at ?? 0);
  const same = !!fp && fp === last?.fp;
  const matches = same && ageMs < cooldownMs;
  const skip = same && ageMs < cooldownMs - marginMs;
  const minLeft = Math.ceil((cooldownMs - ageMs) / 60000);
  return { fp, matches, ageMs, cooldownMs, skip, minLeft };
}

/** Delete expired verdicts (the prune the cycle runs before each verdict-cache check). */
export function pruneVerdictCache(cache, { ttlMs, now }) {
  for (const [k, v] of cache) if (now - v.at > ttlMs) cache.delete(k);
}

/**
 * Per-pool NO-DEPLOY verdict cache (index.js `_verdictCache`). Does not mutate the cache; an
 * entry counts only while `now - at <= ttlMs - marginMs` (with marginMs 0 this is exactly the
 * entry set the old prune left behind).
 * @returns {{ enabled, ttlMin, ttlMs, needsJudgment, skip }}
 */
export function verdictCacheDecision({ passing, cache, enabled, ttlMin: ttlMinRaw, now, marginMs = 0 }) {
  if (enabled === false) return { enabled: false, ttlMin: null, ttlMs: null, needsJudgment: passing, skip: false };
  const ttlMin = Math.max(1, Number(ttlMinRaw ?? 30));
  const ttlMs = ttlMin * 60_000;
  const needsJudgment = passing.filter(({ pool }) => {
    const cached = cache.get(pool.pool);
    if (!cached) return true;
    if (now - cached.at > ttlMs - marginMs) return true; // expired (pruned, in the old code)
    // Condensed-candidate field names (audit 01 §2: this read pool.base.market_cap /
    // base_token_holders, which condensePool never emits, so every pool counted as
    // drifted and the cache never skipped a call).
    const mcapNow = Number(pool.mcap) || 0;
    const holdersNow = Number(pool.holders) || 0;
    // Missing data on either side → treat as drifted (fail-open: re-judge).
    const mcapDrift = mcapNow > 0 && cached.mcap > 0 ? Math.abs(mcapNow / cached.mcap - 1) : 1;
    const holderDrift = holdersNow > 0 && cached.holders > 0 ? Math.abs(holdersNow / cached.holders - 1) : 0;
    // Renewed-flow invalidation: a NO-DEPLOY issued during a fee trough must not
    // suppress re-judgment once live fee velocity recovers (MANLET 2026-08-21).
    const feeNow = Number(pool.fee_active_tvl_ratio) || 0;
    const feeFlowRecovered = feeNow > 0 && cached.fee_tvl > 0 && feeNow / cached.fee_tvl >= 1.6;
    return mcapDrift > 0.20 || holderDrift > 0.30 || feeFlowRecovered;
  });
  return { enabled: true, ttlMin, ttlMs, needsJudgment, skip: needsJudgment.length === 0 };
}

/**
 * Both checks in the cycle's order. `kind` is "declined_set", "verdict_cache" or null.
 * With marginMs > 0 (the early call) a fingerprint match that is not certain to hold at the
 * late call blocks the verdict-cache skip, so an early skip always has the kind the late call
 * would report.
 */
export function screeningSkipDecision({
  passing, lastDeclined, verdictCache, cooldownMin, verdictCacheEnabled, verdictTtlMin, now, marginMs = 0,
}) {
  const declined = declinedSetDecision({ passing, last: lastDeclined, cooldownMin, now, marginMs });
  if (declined.skip) return { kind: "declined_set", declined, verdict: null };
  if (declined.matches) return { kind: null, declined, verdict: null }; // late call decides
  const verdict = verdictCacheDecision({ passing, cache: verdictCache, enabled: verdictCacheEnabled, ttlMin: verdictTtlMin, now, marginMs });
  return { kind: verdict.skip ? "verdict_cache" : null, declined, verdict };
}

// ── After the deploy check of each candidate (2026-12-29) ────────────────────────────────────
export const REFUSAL_MEMORY_MAX = 300;
const REFUSAL_MEMORY_MS = 24 * 60 * 60_000;

/** A refusal without its figures: "tx/min 1.32 …" and "tx/min 0.12 …" are the same status. */
export const refusalKey = (reason) => String(reason ?? "").replace(/\d[\d.,]*/g, "#");

/**
 * What each passing pool's deploy check means for asking the model, against `memory` (Map pool →
 * Map refusalKey → last seen; written by rememberRefusals, only for refusals the model was shown and declined).
 * A failed read says nothing: the pool counts as still refused while a remembered refusal was seen within
 * `ttlMs`, else as not refused. → Map pool → refusal key, or "" (not refused)
 */
export function previewStatuses({ passing, checks, memory, ttlMs, now }) {
  const out = new Map();
  for (const { pool } of passing) {
    const c = checks.get(pool.pool);
    let key = "";
    if (c?.status === "refused") key = refusalKey(c.reason);
    else if (c?.status !== "ok") {
      const last = [...(memory.get(pool.pool) ?? [])].sort((a, b) => b[1] - a[1])[0];
      if (last && now - last[1] < ttlMs) key = last[0];
    }
    out.set(pool.pool, key);
  }
  return out;
}

/** The set's fingerprint with the refused pools' status; without a refused pool the plain fingerprint. */
export function previewFingerprint(fp, statuses) {
  const refused = [...statuses].filter(([, key]) => key).map(([pool, key]) => `${pool}=${key}`).sort();
  return fp && refused.length ? `${fp}|${refused.join("|")}` : fp;
}

/**
 * The third "do not ask again" check, run on the fresh deploy checks right before the question. Skips when
 *  - the same set with the same statuses was declined within the cooldown (as the plain fingerprint), or
 *  - no pool needs a judgment: each one is refused for a reason the model was already shown for it (the
 *    executor would refuse it, so nothing deployable waits), or carries a fresh NO-DEPLOY verdict.
 * A set without a refused pool is left to the two checks before it.
 * @returns {{ skip, fp, statuses, refused: string[] }}
 */
export function previewSkipDecision({ candidateFp, passing, checks, memory, last, verdictCache, cooldownMin, verdictCacheEnabled, verdictTtlMin, now }) {
  const ttlMs = Math.max(0, Number(cooldownMin ?? 30)) * 60_000;
  const statuses = previewStatuses({ passing, checks, memory, ttlMs, now });
  const fp = previewFingerprint(candidateFp, statuses);
  const refused = [...statuses].filter(([, key]) => key).map(([pool]) => pool);
  if (refused.length === 0) return { skip: false, fp, statuses, refused };
  const sameSet = !!fp && fp === last?.fp && now - (last?.at ?? 0) < ttlMs;
  const judge = new Set(verdictCacheDecision({ passing, cache: verdictCache, enabled: verdictCacheEnabled, ttlMin: verdictTtlMin, now }).needsJudgment.map((c) => c.pool.pool));
  const known = (pool) => (statuses.get(pool) ? memory.get(pool)?.has(statuses.get(pool)) : false);
  return { skip: sameSet || passing.every(({ pool }) => known(pool.pool) || !judge.has(pool.pool)), fp, statuses, refused };
}

/**
 * Keep the memory current: `declined` (the model saw the set and did not deploy) adds each refusal; otherwise
 * only refusals already known are marked as seen again.
 */
export function rememberRefusals({ passing, checks, memory, declined, now }) {
  for (const { pool } of passing) {
    const c = checks.get(pool.pool);
    if (c?.status !== "refused") continue;
    const key = refusalKey(c.reason);
    const seen = memory.get(pool.pool);
    if (!declined && !seen?.has(key)) continue;
    const next = (seen ?? new Map()).set(key, now);
    memory.delete(pool.pool); // re-insert: oldest first
    memory.set(pool.pool, next);
  }
  for (const [pool, seen] of memory) {
    for (const [key, at] of seen) if (now - at > REFUSAL_MEMORY_MS) seen.delete(key);
    if (seen.size === 0 || memory.size > REFUSAL_MEMORY_MAX) memory.delete(pool);
  }
}
