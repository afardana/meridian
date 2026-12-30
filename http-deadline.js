/**
 * http-deadline.js — a deadline for one outbound HTTP request (2026-12-01, efficiency review T1).
 *
 * Node's fetch has no deadline of its own: a stalled request waits for undici's 300 s header
 * timeout. Several reads sit inside the PnL poller, the management cycle or the screening cycle,
 * which exclude one another through busy flags, so one stalled read stopped position monitoring
 * and exits for as long as it hung.
 *
 * fetchWithDeadline(url, init, { timeoutMs, label }) → Promise<Response>
 *   - the caller waits at most `timeoutMs` for the response headers; the body readers of the
 *     returned response (json / text / arrayBuffer / blob) are bounded by what is left of the
 *     same deadline, so `await (await fetchWithDeadline(...)).json()` cannot outlive it;
 *   - on the deadline the request is aborted and the promise rejects with an Error whose
 *     `code` is "HTTP_DEADLINE" (name "HttpDeadlineError") — callers that catch "any failure"
 *     treat it as one, and `isHttpDeadlineError(e)` tells it apart;
 *   - a caller-supplied `init.signal` is honoured: when it aborts first, the request is aborted
 *     and the promise rejects with that signal's reason (not a deadline error);
 *   - no retries. The error message names the label and the HOST only — never the path, query
 *     string or a header (URLs here can carry API keys);
 *   - every timer it starts is cleared when the step it guards settles, and every promise it
 *     abandons has a rejection handler (no unhandled rejection, no live timer left behind).
 *
 * Telemetry (review S5): per label it counts requests, timeouts (headers or body), other
 * failures and answers slower than half the deadline, and keeps the longest time to the answer.
 * httpDeadlineStats() returns it. When a label had a timeout or a slow answer, ONE summary line
 * is logged for that label at most every 10 minutes (category `http_deadline`):
 *   [HTTP_DEADLINE] Meteora pnl: 240 requests, 2 timeouts (4000 ms), 5 slower than 2000 ms, max 3870 ms
 * The counts in the line cover the window since the label's previous line (a quiet window — no
 * timeout, no slow answer — is reset silently after 10 minutes). Labels are fixed strings chosen
 * by the call sites (never a URL); at most STATS_MAX_LABELS are kept, the rest count under
 * "other".
 *
 * Only project imports: logger.js (itself fs / path / repo-root only) and the leaf service-latency.js.
 */

import { log as defaultLog } from "./logger.js";
import { serviceOfUrl, startServiceRequest } from "./service-latency.js";

export const HTTP_DEADLINE_CODE = "HTTP_DEADLINE";

// Shared by every read of one row of Meteora's pool-discovery API (pool detail, the deploy
// check, the exit-market row in closePosition): one endpoint, one deadline.
export const POOL_DETAIL_TIMEOUT_MS = 5000;

// ─── Telemetry ───────────────────────────────────────────────────────────────
export const STATS_WINDOW_MS = 10 * 60_000;
export const STATS_MAX_LABELS = 64;
const _stats = new Map(); // label -> entry
let _logSink = defaultLog;
let _now = () => Date.now();

function emptyCounts() {
  return { requests: 0, timeouts: 0, slow: 0, errors: 0, max_ms: 0 };
}

function statsEntry(label, deadlineMs) {
  let key = String(label || "HTTP request");
  if (!_stats.has(key) && _stats.size >= STATS_MAX_LABELS) key = "other";
  let e = _stats.get(key);
  if (!e) {
    const now = _now();
    e = { label: key, deadline_ms: deadlineMs, total: emptyCounts(), window: { ...emptyCounts(), started_at: now }, last_logged_at: 0 };
    _stats.set(key, e);
  }
  e.deadline_ms = deadlineMs;
  return e;
}

// kind: "answer" (headers arrived after durationMs), "answer_timeout", "error" (any other
// failure before the headers) — each one request; "body_timeout" — a body read of a request
// already counted ran past the deadline.
function bump(e, kind, durationMs) {
  for (const c of [e.total, e.window]) {
    if (kind !== "body_timeout") c.requests++;
    if (kind === "answer_timeout" || kind === "body_timeout") c.timeouts++;
    if (kind === "error") c.errors++;
    if (kind === "answer" && durationMs > e.deadline_ms / 2) c.slow++;
    if (kind !== "error" && durationMs > c.max_ms) c.max_ms = durationMs;
  }
}

function summaryLine(e) {
  const w = e.window;
  const half = Math.round(e.deadline_ms / 2);
  const parts = [
    `${w.requests} request${w.requests === 1 ? "" : "s"}`,
    `${w.timeouts} timeout${w.timeouts === 1 ? "" : "s"} (${e.deadline_ms} ms)`,
    `${w.slow} slower than ${half} ms`,
  ];
  if (w.errors > 0) parts.push(`${w.errors} other failure${w.errors === 1 ? "" : "s"}`);
  parts.push(`max ${Math.round(w.max_ms)} ms`);
  return `[HTTP_DEADLINE] ${e.label}: ${parts.join(", ")}`;
}

function maybeLog(e) {
  const now = _now();
  const w = e.window;
  const eventful = w.timeouts > 0 || w.slow > 0;
  if (eventful && now - e.last_logged_at >= STATS_WINDOW_MS) {
    try { _logSink("http_deadline", summaryLine(e)); } catch { /* logging never breaks a read */ }
    e.last_logged_at = now;
    e.window = { ...emptyCounts(), started_at: now };
  } else if (!eventful && now - w.started_at >= STATS_WINDOW_MS) {
    e.window = { ...emptyCounts(), started_at: now };
  }
}

function note(label, deadlineMs, kind, durationMs = 0) {
  try {
    const e = statsEntry(label, deadlineMs);
    bump(e, kind, durationMs);
    maybeLog(e);
  } catch { /* telemetry never breaks a read */ }
}

/** Per-label counters: { [label]: { deadline_ms, total: {...}, window: {...}, last_logged_at } }. */
export function httpDeadlineStats() {
  const out = {};
  for (const [k, e] of _stats) {
    out[k] = { deadline_ms: e.deadline_ms, total: { ...e.total }, window: { ...e.window }, last_logged_at: e.last_logged_at || null };
  }
  return out;
}

/** Test hooks. */
export function resetHttpDeadlineStatsForTests() { _stats.clear(); }
export function setHttpDeadlineLogSinkForTests(fn) { _logSink = typeof fn === "function" ? fn : defaultLog; }
export function setHttpDeadlineClockForTests(fn) { _now = typeof fn === "function" ? fn : () => Date.now(); }

/** Host of `url` for messages; never the path or query string. */
export function safeHost(url) {
  try {
    const u = url instanceof URL ? url : new URL(String(url?.url ?? url));
    return u.host || "unknown host";
  } catch {
    return "unknown host";
  }
}

export function isHttpDeadlineError(e) {
  return !!e && e.code === HTTP_DEADLINE_CODE;
}

function deadlineError(label, host, timeoutMs, phase) {
  const err = new Error(`${label || "HTTP request"}: no ${phase} from ${host} within ${timeoutMs} ms`);
  err.name = "HttpDeadlineError";
  err.code = HTTP_DEADLINE_CODE;
  err.host = host;
  err.timeout_ms = timeoutMs;
  return err;
}

function abortReason(signal) {
  const r = signal?.reason;
  if (r instanceof Error) return r;
  const e = new Error("The operation was aborted");
  e.name = "AbortError";
  return e;
}

const BODY_READERS = ["json", "text", "arrayBuffer", "blob", "formData", "bytes"];

/**
 * @param {string|URL} url
 * @param {RequestInit} [init]
 * @param {{ timeoutMs: number, label?: string, fetchImpl?: typeof fetch }} opts
 */
export async function fetchWithDeadline(url, init = {}, { timeoutMs, label = "HTTP request", fetchImpl = null } = {}) {
  const ms = Number(timeoutMs);
  if (!Number.isFinite(ms) || ms <= 0) throw new TypeError("fetchWithDeadline: timeoutMs must be a positive number");
  const doFetch = fetchImpl || globalThis.fetch;
  const host = safeHost(url);
  const callerSignal = init?.signal || null;
  if (callerSignal?.aborted) throw abortReason(callerSignal);

  const controller = new AbortController();
  const deadlineAt = Date.now() + ms;

  // One step (the headers, or one body read) raced against what is left of the deadline and
  // against the caller's signal. The timer and the listener live only while the step runs.
  const guard = (promise, phase, remainingMs) => new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    const onAbort = () => {
      try { controller.abort(callerSignal.reason); } catch { /* ignore */ }
      finish(reject, abortReason(callerSignal));
    };
    function finish(fn, v) {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (callerSignal) callerSignal.removeEventListener("abort", onAbort);
      fn(v);
    }
    timer = setTimeout(() => {
      try { controller.abort(); } catch { /* ignore */ }
      finish(reject, deadlineError(label, host, ms, phase));
    }, Math.max(1, remainingMs));
    if (typeof timer?.unref === "function") timer.unref();
    // A caller abort settles the step even when the transport ignores the signal (a test double).
    if (callerSignal) {
      if (callerSignal.aborted) { onAbort(); return; }
      callerSignal.addEventListener("abort", onAbort, { once: true });
    }
    Promise.resolve(promise).then((v) => finish(resolve, v), (e) => finish(reject, e));
  });

  const fetchPromise = Promise.resolve().then(() => doFetch(url, { ...(init || {}), signal: controller.signal }));
  fetchPromise.catch(() => {}); // a fetch abandoned at the deadline rejects later — never unhandled
  const startedAt = _now();
  const served = startServiceRequest(serviceOfUrl(url)); // the dashboard's latency figures
  let res;
  try {
    res = await guard(fetchPromise, "answer", ms);
  } catch (e) {
    if (isHttpDeadlineError(e)) note(label, ms, "answer_timeout", _now() - startedAt);
    else note(label, ms, "error");
    served(isHttpDeadlineError(e) ? "timeout" : callerSignal?.aborted ? null : "error");
    throw e;
  }
  served(res?.status >= 400 ? "error" : "answer");
  note(label, ms, "answer", _now() - startedAt);

  // Bound the body readers by what is left of the deadline. Own properties on the instance:
  // the response keeps its type and every other property.
  if (res && (typeof res === "object" || typeof res === "function")) {
    for (const name of BODY_READERS) {
      const original = res[name];
      if (typeof original !== "function") continue;
      try {
        Object.defineProperty(res, name, {
          configurable: true,
          writable: true,
          value: (...args) => {
            let p;
            try { p = Promise.resolve(original.apply(res, args)); } catch (e) { return Promise.reject(e); }
            p.catch(() => {});
            const g = guard(p, "body", deadlineAt - Date.now());
            g.catch((e) => {
              if (!isHttpDeadlineError(e)) return;
              note(label, ms, "body_timeout", _now() - startedAt);
              served("timeout");
            });
            return g;
          },
        });
      } catch { /* a frozen object: its readers stay unbounded */ }
    }
  }
  return res;
}
