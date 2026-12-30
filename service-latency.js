/**
 * How fast the outside services answer (operator, 2026-12-30): the `service_latency` field of the dashboard-report
 * document. Leaf module, record only: nothing decides by it, no model is shown it, and nothing in it throws.
 *
 * Every request the bot makes anyway leaves one entry { at, ms, outcome } in its service's ring (the last hour, at
 * most RING_MAX requests; O(1), figures are computed when the report is written). In memory: empty after a restart.
 *   n         finished requests, failed ones included
 *   p50 / p95 / last_ms / last_at   answered requests only; null when there is none
 *   errors    network failures, HTTP status >= 400 and JSON-RPC errors that are not about the request itself
 *   timeouts  requests cut off by a deadline
 * A request its own caller aborted is not counted.
 */
export const WINDOW_MIN = 60;
export const RING_MAX = 10_000;
const WINDOW_MS = WINDOW_MIN * 60_000;

const SERVICES = [
  ["helius", "Helius RPC"], ["jupiter", "Jupiter"], ["meteora", "Meteora"],
  ["llm", "LLM"], ["candles", "GeckoTerminal"], ["telegram", "Telegram"],
];
const OUTCOMES = ["answer", "error", "timeout"];
const HOSTS = [["jup.ag", "jupiter"], ["meteora.ag", "meteora"], ["geckoterminal.com", "candles"]];
const rings = new Map(SERVICES.map(([id]) => [id, { list: [], next: 0 }]));

/** The measured service a URL belongs to, or null. Helius is measured in tools/rpc.js, Telegram in telegram.js. */
export function serviceOfUrl(url) {
  try {
    const host = new URL(String(url?.url ?? url)).hostname.toLowerCase();
    return HOSTS.find(([domain]) => host === domain || host.endsWith(`.${domain}`))?.[1] ?? null;
  } catch { return null; }
}

/** "timeout" for an error that a deadline caused (an abort included), else "error". */
export function failureOf(error) {
  try {
    const text = `${error?.name} ${error?.code} ${error?.message}`;
    return /AbortError|TimeoutError|HTTP_DEADLINE|time[ds]?[ -]?out|ETIMEDOUT/i.test(text) ? "timeout" : "error";
  } catch { return "error"; }
}

/**
 * Start the clock of one request. → end(outcome, { provider, limitMs }): "answer" (later than `limitMs`: a timeout),
 * "error" or "timeout"; anything else records nothing. A second call only corrects the outcome (a body that failed
 * after the headers). An unknown service: a function that does nothing.
 */
export function startServiceRequest(id) {
  const ring = rings.get(id);
  if (!ring) return () => {};
  const t0 = performance.now();
  let entry = null;
  return (outcome, opts) => {
    try { // the callers are the requests of the exit path: whatever goes wrong here stays here
      const { provider = null, limitMs = Infinity } = opts ?? {};
      if (!OUTCOMES.includes(outcome)) return;
      if (entry) { entry.outcome = outcome; return; }
      const ms = Math.max(0, Math.round(performance.now() - t0));
      entry = { at: Date.now(), ms, outcome: outcome === "answer" && ms > limitMs ? "timeout" : outcome, provider };
      ring.list[ring.next] = entry;
      ring.next = (ring.next + 1) % RING_MAX;
    } catch { /* one figure less */ }
  };
}

/** Watch a fetch that is under way; returns the same promise. `ms` runs to the response headers. */
export function observeFetch(url, promise) {
  const end = startServiceRequest(serviceOfUrl(url));
  Promise.resolve(promise).then((res) => end(res?.status >= 400 ? "error" : "answer"), (e) => end(failureOf(e)));
  return promise;
}

/** One loop's clock for its model steps: it keeps running while a failed step is asked again. */
export function createLlmClock() {
  let end = null;
  return {
    provider: null, // set where the answering provider cannot be told from the model's name
    start() { end ??= startServiceRequest("llm"); },
    /** Nothing when it does not run. */
    stop(outcome, provider = null) {
      end?.(outcome, { provider: this.provider ?? provider });
      end = null; this.provider = null;
    },
  };
}

const rank = (sorted, q) => sorted[Math.max(0, Math.ceil(q * sorted.length) - 1)];

/** The report field: { at, window_min, services: [{ id, label, n, p50_ms, p95_ms, last_ms, last_at, errors, timeouts }] }; "llm" also `provider`. */
export function serviceLatencyField(now = Date.now()) {
  return {
    at: new Date(now).toISOString(),
    window_min: WINDOW_MIN,
    services: SERVICES.map(([id, label]) => {
      const seen = rings.get(id).list.filter((e) => Math.abs(now - e.at) <= WINDOW_MS);
      const answered = seen.filter((e) => e.outcome === "answer");
      const sorted = answered.map((e) => e.ms).sort((a, b) => a - b);
      const last = answered.reduce((a, e) => (a && a.at > e.at ? a : e), null);
      const count = (outcome) => seen.filter((e) => e.outcome === outcome).length;
      return {
        id, label, n: seen.length,
        p50_ms: rank(sorted, 0.5) ?? null, p95_ms: rank(sorted, 0.95) ?? null,
        last_ms: last?.ms ?? null, last_at: last ? new Date(last.at).toISOString() : null,
        errors: count("error"), timeouts: count("timeout"),
        ...(id === "llm" ? { provider: last?.provider ?? null } : {}),
      };
    }),
  };
}

/** Test hook: what a restart does. */
export function _resetServiceLatencyForTests() { for (const r of rings.values()) { r.list = []; r.next = 0; } }
