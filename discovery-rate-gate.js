// discovery-rate-gate.js — one shared pause state for the background readers of Meteora's
// pool-discovery API (2026-12-06): the fresh top-performer lane (fresh-lane-paper.js) and the
// post-close pool tracker (post-close-track.js). Leaf module: no imports, no network, no clock
// reads of its own (the caller passes `t`).
//
// Both readers hit the same API from the same IP, so they share one gate: a 429 or a low
// x-ratelimit-remaining on EITHER reader's answer pauses BOTH. The rules are the lane's own,
// moved here unchanged: a 429 → 10 min pause; remaining ≤ 5 → pause until the reset (at most
// 10 min; 10 s when the answer gives no reset). A reader may additionally yield earlier without
// pausing anyone (`headroomBelow`: the
// post-close tracker skips its poll once less than half the window's requests are left, because
// the money-path reads of the same API — getPoolDetail for the TVL exit, the pre-deploy check,
// the exit-market row, screening — do not consult this gate).

export const API_429_BACKOFF_MS = 10 * 60_000;
export const API_LOW_REMAINING = 5;
const LAST_RATE_MAX_AGE_MS = 60_000;

const num = (v) => (v == null || v === "" ? null : Number.isFinite(Number(v)) ? Number(v) : null);

/** x-ratelimit-* headers → { limit, remaining, resetMs } (reset read as unix ms / unix s / seconds-from-now). */
export function parseRateHeaders(headers, now) {
  const get = (k) => { try { return typeof headers?.get === "function" ? headers.get(k) : headers?.[k]; } catch { return null; } };
  const limit = num(get("x-ratelimit-limit"));
  const remaining = num(get("x-ratelimit-remaining"));
  const reset = num(get("x-ratelimit-reset"));
  let resetMs = null;
  if (reset != null) resetMs = reset > 1e12 ? reset : reset > 1e9 ? reset * 1000 : now + reset * 1000;
  return { limit, remaining, resetMs };
}

export function createDiscoveryRateGate() {
  let until = 0;
  let last = null; // { at, remaining, resetMs, limit }
  return {
    /** End of the current pause (ms; 0 = never paused). */
    pausedUntil: () => until,
    isPaused: (t) => t < until,
    /**
     * Record one answer's status + headers. Returns { rate, limited } — limited = it was a 429.
     * Never throws.
     */
    note(res, t) {
      let rate = { limit: null, remaining: null, resetMs: null };
      try { rate = parseRateHeaders(res?.headers, t); } catch { /* keep the empty rate */ }
      if (rate.remaining != null) last = { at: t, ...rate };
      const limited = res?.status === 429;
      if (limited) until = Math.max(until, t + API_429_BACKOFF_MS);
      if (rate.remaining != null && rate.remaining <= API_LOW_REMAINING) {
        until = Math.max(until, Math.min(t + API_429_BACKOFF_MS, rate.resetMs ?? t + 10_000));
      }
      return { rate, limited };
    },
    /**
     * True when the last answer (≤ 60 s old, or before its reset) left less than `fraction` of the
     * window's limit (x-ratelimit-limit known and > 0), else — no limit header — `absolute` or
     * fewer requests. A reader that yields early skips its own poll; nobody is paused.
     */
    headroomBelow(t, { fraction = 0.5, absolute = 2 * API_LOW_REMAINING } = {}) {
      if (!last || last.remaining == null) return false;
      const fresh = last.resetMs != null ? t < last.resetMs : t - last.at < LAST_RATE_MAX_AGE_MS;
      if (!fresh) return false;
      if (last.limit != null && last.limit > 0) return last.remaining < fraction * last.limit;
      return last.remaining <= absolute;
    },
    _last: () => last,
  };
}
