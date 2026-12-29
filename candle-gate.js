/**
 * candle-gate.js — one queue for every request to GeckoTerminal (2026-12-30). Leaf module, memory only.
 *
 * The free API allows "approximately 10 calls/minute, which may fluctuate" (its own API description, read 2026-12-30)
 * and refuses bursts well before that: a second request one second after the first got HTTP 429, five in a row
 * 2.5 s apart did not. A harvest whose request is refused cashes out, so:
 *   - requests start at least CANDLE_GAP_MS apart, a waiting harvest always before anybody else;
 *   - everybody else together may start one only while fewer than PER_MINUTE − HARVEST_RESERVE started in the last
 *     minute (harvests counted too), so HARVEST_RESERVE are always left: one per harvest for three positions, and a retry;
 *   - for a minute after a refusal nobody but a harvest asks.
 * take() always settles within the caller's own maxWaitMs. A harvest is never refused by the budget, only by its time.
 */
export const PER_MINUTE = 10;
export const HARVEST_RESERVE = 4;
export const CANDLE_GAP_MS = 3000;
export const REFUSAL_PAUSE_MS = 60_000;
const MINUTE = 60_000;

export function createCandleGate({ now = () => Date.now(), gapMs = CANDLE_GAP_MS, setTimer = (f, ms) => setTimeout(f, ms), clearTimer = (t) => clearTimeout(t) } = {}) {
  const queues = { harvest: [], other: [] };
  let starts = [], pausedUntil = -Infinity, timer = null;
  const recent = () => (starts = starts.filter((t) => Math.abs(now() - t) < MINUTE)).length;
  const full = () => (now() < pausedUntil ? "source refused a request lately" : recent() >= PER_MINUTE - HARVEST_RESERVE ? "request limit" : null);

  // `due`: called by the gap's own timer, which is the proof that the gap is over.
  function pump(due = false) {
    clearTimer(timer); timer = null;
    for (const q of [queues.harvest, queues.other]) while (q.length) {
      const why = q === queues.other ? full() : null;
      if (why) { q.shift().done({ ok: false, why }); continue; }
      const wait = due || !starts.length ? 0 : Math.min(gapMs, starts.at(-1) + gapMs - now());
      if (wait > 0) { timer = setTimer(() => pump(true), wait); return; }
      due = false;
      starts.push(now());
      q.shift().done({ ok: true });
    }
  }

  return {
    /** → { ok: true } when the caller may send its request now, else { ok: false, why }. */
    take({ harvest = false, maxWaitMs = 0 } = {}) {
      return new Promise((resolve) => {
        const q = harvest ? queues.harvest : queues.other;
        const job = { done(r) { clearTimer(job.late); resolve(r); } };
        q.push(job);
        job.late = setTimer(() => { const i = q.indexOf(job); if (i >= 0) { q.splice(i, 1); job.done({ ok: false, why: "no free moment in time" }); } }, Math.max(0, maxWaitMs));
        pump();
      });
    },
    /** The source refused somebody (HTTP 429 / 403). */
    refused(retryAfterMs = 0) { pausedUntil = now() + Math.min(10 * MINUTE, Math.max(REFUSAL_PAUSE_MS, retryAfterMs || 0)); },
    startedLastMinute: recent,
    _reset() { starts = []; pausedUntil = -Infinity; }, // tests
  };
}
export const candleGate = createCandleGate();
