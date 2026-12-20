/**
 * jupiter-build-shadow.js — Jupiter build-path quote beside each exit swap, LOG ONLY
 * (2026-12-01, efficiency review J1; registry id `jupiter-build-path`).
 *
 * The after-close exit swap goes through Jupiter's `/order` + `/execute` (several routers
 * compete, Jupiter lands the transaction and takes its swap fee). Jupiter also documents
 * `GET /swap/v2/build` (Metis routing only, raw instructions, no Jupiter swap fee, the caller
 * sends the transaction). Whether `/build` would net more is unknown. With
 * `jupiterBuildShadowMode=shadow` (management, operator only — not an update_config key), each
 * AFTER-CLOSE exit swap chain gets ONE read-only `/build` request for the same input mint, output
 * mint and input amount, and the two out-amounts are logged and amended onto the perf record's
 * `exit_swap.build_shadow`. Default `off`: no request, no field, nothing in memory.
 *
 * It cannot touch the real swap:
 *   - the request is started only AFTER `/execute` ACCEPTED the swap (HTTP OK, status not
 *     "Failed"): the hook in tools/wallet.js swapToken is called on the success path only, never
 *     from a failure path, synchronously, in a try/catch (its context is built inside that try);
 *     its only work is to start a detached promise — nothing is awaited by the swap. A failed
 *     attempt therefore spends nothing from the shared rate bucket before the retry's `/order`;
 *   - once per SOLD swap (the chain object latches on its first successful attempt), at most one
 *     in flight process-wide; the order / landed / input amounts all belong to that attempt;
 *   - skipped while the process drains for shutdown, and once after an answer whose
 *     `x-ratelimit-remaining` was ≤ 2 (`/build` is not named among the endpoints with their own
 *     rate-limit bucket, so it counts against the same bucket as `/order`);
 *   - 5 s deadline (fetchWithDeadline); a 429, any HTTP error, a timeout, a throw or a body that is
 *     not a quote becomes a `status` value and is otherwise ignored; every promise has a handler.
 *
 * BIAS (state it wherever the numbers are used): the `/build` quote is taken AFTER our own sale
 * landed — at a later moment, and against a pool our own sale has just moved. For a sell into a
 * thin pool that biases the build quote DOWN (worse) relative to the `/order` quote, by roughly the
 * price impact of our own swap, unless the pool recovered in `gap_ms`. `gap_ms` (time from
 * `/execute` returning to the `/build` answer) is recorded so the comparison can be split by it.
 *
 * Fields (perf record, `exit_swap.build_shadow`, write-once): { at, gap_ms, attempt?, status (ok |
 * http_<code> | timeout | error | skipped:<why>), in_amount_raw, order_out_raw, landed_out_raw,
 * build_out_raw, build_router, build_route, build_fee_bps, diff_bps_vs_order, diff_bps_vs_landed,
 * error? }. Raw amounts are strings in the smallest unit of their mint (a base-token input can
 * exceed 2^53). No rule module reads them (test-guarded).
 */
import { modeFor } from "./rule-mode.js";
import { isDraining as defaultIsDraining } from "./tx-activity.js";
import { isHttpDeadlineError } from "./http-deadline.js";
import { maskAddressesIn } from "./skim-policy.js";

export const BUILD_SHADOW_TIMEOUT_MS = 5000;
// After an answer that left this many (or fewer) requests in the window, the NEXT shadow quote is
// skipped, so the shadow never spends the last slots of the shared key's bucket.
export const BUILD_SHADOW_RATE_FLOOR = 2;
// Pending entries (a chain whose quote or swap outcome is not settled yet), bounded.
export const BUILD_SHADOW_MAX_ENTRIES = 20;
export const BUILD_SHADOW_ENTRY_TTL_MS = 15 * 60_000;
// Stale entries are also swept by a slow timer (unref'd: it never keeps the process alive), so a
// chain that never settles does not wait for the next shadow quote to be dropped.
export const BUILD_SHADOW_SWEEP_MS = 60_000;
const WSOL_MINT = "So11111111111111111111111111111111111111112";

/** off | shadow; absent and any unknown value → off (rule-mode.js spec). */
export function jupiterBuildShadowMode(mgmt) {
  return modeFor("jupiterBuildShadowMode", mgmt?.jupiterBuildShadowMode);
}

/** (a − b) / b in basis points, one decimal; null unless both are finite and b > 0. */
export function diffBps(a, b) {
  if (a == null || b == null || a === "" || b === "") return null;
  const x = Number(a), y = Number(b);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !(y > 0)) return null;
  const d = ((x - y) / y) * 1e4;
  return Number.isFinite(d) ? Math.round(d * 10) / 10 : null;
}

/** A positive integer amount as a decimal string, else null (never a float, NaN or negative). */
function rawAmount(v) {
  if (v == null) return null;
  const s = typeof v === "bigint" ? v.toString() : String(v).trim();
  if (!/^\d+$/.test(s)) {
    const n = Number(v);
    if (Number.isFinite(n) && n >= 0 && Number.isInteger(n)) return String(n);
    return null;
  }
  return s.replace(/^0+(?=\d)/, "");
}

/**
 * The quote out of a `/build` answer body (pure). The documented BuildResponse carries
 * `outAmount` and a `routePlan` of `swapInfo.label`s; it has no `router` and no fee field (the
 * router is always Metis; "Jupiter does not charge swap fees on /build"). Any of those that do
 * appear are kept. null when the body is not a quote.
 */
export function parseBuildQuote(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const out = rawAmount(body.outAmount);
  if (out == null) return null;
  const labels = [];
  if (Array.isArray(body.routePlan)) {
    for (const step of body.routePlan) {
      const l = step?.swapInfo?.label;
      if (typeof l === "string" && l.trim() && !labels.includes(l.trim())) labels.push(l.trim().slice(0, 40));
    }
  }
  const fee = Number(body.feeBps ?? body.platformFee?.feeBps);
  return {
    out_raw: out,
    router: typeof body.router === "string" && body.router ? body.router.slice(0, 20) : "metis",
    route: labels.length ? labels.slice(0, 6).join(" > ") : null,
    fee_bps: (body.feeBps != null || body.platformFee?.feeBps != null) && Number.isFinite(fee) ? fee : null,
  };
}

/** The `exit_swap.build_shadow` sub-object of a settled entry (pure). */
export function buildShadowField(entry, landedRaw = null) {
  const landed = rawAmount(landedRaw);
  const orderOut = rawAmount(entry?.order_out_raw);
  const buildOut = entry?.status === "ok" ? rawAmount(entry?.build?.out_raw) : null;
  return {
    at: entry?.at ?? null,
    gap_ms: Number.isFinite(entry?.gap_ms) ? Math.round(entry.gap_ms) : null,
    ...(Number.isInteger(entry?.attempt) && entry.attempt >= 1 ? { attempt: entry.attempt } : {}),
    status: entry?.status ?? "error",
    in_amount_raw: rawAmount(entry?.in_amount_raw),
    order_out_raw: orderOut,
    landed_out_raw: landed,
    build_out_raw: buildOut,
    build_router: buildOut != null ? (entry.build.router ?? null) : null,
    build_route: buildOut != null ? (entry.build.route ?? null) : null,
    build_fee_bps: buildOut != null ? (entry.build.fee_bps ?? null) : null,
    diff_bps_vs_order: diffBps(buildOut, orderOut),
    diff_bps_vs_landed: diffBps(buildOut, landed),
    ...(entry?.error ? { error: entry.error } : {}),
  };
}

function solText(raw, outputMint) {
  if (raw == null) return "n/a";
  if (outputMint && outputMint !== WSOL_MINT && outputMint !== "SOL") return `${raw} raw`;
  const n = Number(raw) / 1e9;
  return Number.isFinite(n) ? `◎${n.toFixed(6)}` : "n/a";
}
const signed = (v) => (v == null ? "n/a" : `${v >= 0 ? "+" : ""}${v.toFixed(1)}`);

/** The one log line per shadow quote (pure). */
export function buildShadowLogLine(pair, field, { router = null, fee_bps = null, output_mint = WSOL_MINT } = {}) {
  const head = `[JUPITER_BUILD_SHADOW] ${pair || "?"}: `;
  const orderPart = `order out ${solText(field.order_out_raw, output_mint)} (router ${router || "?"}, fee ${fee_bps ?? "?"} bps), landed ${solText(field.landed_out_raw, output_mint)}`;
  if (field.status === "ok") {
    return `${head}${orderPart}, build quote ${solText(field.build_out_raw, output_mint)} taken ${field.gap_ms ?? "?"} ms after the swap landed (after our own sale moved the pool) → build vs order ${signed(field.diff_bps_vs_order)} bps, vs landed ${signed(field.diff_bps_vs_landed)} bps (jupiterBuildShadowMode=shadow)`;
  }
  return `${head}build quote ${field.status}${field.error ? ` (${field.error})` : ""} — ${orderPart} (jupiterBuildShadowMode=shadow)`;
}

// ─── Runtime state ───────────────────────────────────────────────────────────
const _entries = new Map(); // position -> entry (insertion order = age)
let _inFlight = 0;
let _skipNextForRate = false;
let _sweepTimer = null;

function defaults(deps) {
  return {
    now: () => Date.now(),
    isDraining: defaultIsDraining,
    log: () => {},
    fetchBuild: null,
    amend: () => false,
    ...(deps || {}),
  };
}

function safeLog(d, msg) {
  try { d.log("jupiter_build_shadow", msg); } catch { /* logging never breaks anything */ }
}

function iso(ms) {
  try { return new Date(ms).toISOString(); } catch { return null; }
}

function finalize(entry) {
  if (entry.done || !entry.resolved || !entry.swap) return;
  entry.done = true;
  if (_entries.get(entry.position) === entry) _entries.delete(entry.position);
  const d = entry.deps;
  let field;
  try {
    field = buildShadowField(entry, entry.swap.landed_out_raw);
  } catch {
    return;
  }
  safeLog(d, buildShadowLogLine(entry.pair, field, { router: entry.router, fee_bps: entry.fee_bps, output_mint: entry.output_mint }));
  if (entry.swap.recorded) {
    try { d.amend(entry.position, field); } catch { /* record-only: never throws */ }
  }
}

/** Drop entries past their TTL (a chain whose swap outcome never arrived). */
function sweepStale(nowMs) {
  for (const [pos, e] of _entries) {
    if (nowMs - (e.created_ms ?? nowMs) <= BUILD_SHADOW_ENTRY_TTL_MS) continue;
    _entries.delete(pos);
    e.done = true;
    safeLog(e.deps, `[JUPITER_BUILD_SHADOW] ${e.pair || "?"}: entry dropped after ${Math.round(BUILD_SHADOW_ENTRY_TTL_MS / 60000)} min — ${e.resolved ? "the exit swap outcome never arrived" : "the build quote never settled"} (jupiterBuildShadowMode=shadow)`);
  }
}

/** Arm the slow sweep timer while entries are pending (unref'd; re-armed until the map is empty). */
function scheduleSweep(d) {
  try {
    if (_sweepTimer || _entries.size === 0) return;
    _sweepTimer = setTimeout(() => {
      _sweepTimer = null;
      try { sweepStale(d.now()); } catch { /* clock */ }
      scheduleSweep(d);
    }, BUILD_SHADOW_SWEEP_MS);
    _sweepTimer?.unref?.();
  } catch { _sweepTimer = null; }
}

function remember(entry) {
  const old = _entries.get(entry.position);
  if (old) { old.done = true; _entries.delete(entry.position); }
  _entries.set(entry.position, entry);
  while (_entries.size > BUILD_SHADOW_MAX_ENTRIES) {
    const [pos, e] = _entries.entries().next().value;
    _entries.delete(pos);
    e.done = true;
    safeLog(e.deps, `[JUPITER_BUILD_SHADOW] ${e.pair || "?"}: entry dropped (more than ${BUILD_SHADOW_MAX_ENTRIES} pending) (jupiterBuildShadowMode=shadow)`);
  }
}

async function runQuote(entry) {
  const d = entry.deps;
  try {
    const r = await d.fetchBuild({
      input_mint: entry.input_mint,
      output_mint: entry.output_mint,
      amount_raw: entry.in_amount_raw,
      taker: entry.taker,
      timeoutMs: BUILD_SHADOW_TIMEOUT_MS,
    });
    const remaining = Number(r?.ratelimit_remaining);
    if (r?.ratelimit_remaining != null && Number.isFinite(remaining) && remaining <= BUILD_SHADOW_RATE_FLOOR) _skipNextForRate = true;
    const http = Number(r?.http_status);
    if (http === 200) {
      const q = parseBuildQuote(r?.body);
      if (q) { entry.status = "ok"; entry.build = q; }
      else { entry.status = "error"; entry.error = "answer is not a quote"; }
    } else {
      entry.status = Number.isInteger(http) && http > 0 ? `http_${http}` : "error";
      const msg = r?.body?.error?.message ?? r?.body?.error ?? r?.body?.errorMessage ?? r?.body?.message ?? null;
      if (msg != null) entry.error = maskAddressesIn(String(typeof msg === "object" ? JSON.stringify(msg) : msg)).slice(0, 120);
    }
  } catch (e) {
    entry.status = isHttpDeadlineError(e) ? "timeout" : "error";
    if (entry.status === "error") entry.error = maskAddressesIn(String(e?.message ?? e)).slice(0, 120);
  } finally {
    _inFlight = Math.max(0, _inFlight - 1);
    try {
      const t = d.now();
      entry.at = iso(t);
      entry.gap_ms = t - entry.executed_at;
    } catch { /* clock */ }
    entry.resolved = true;
    try { finalize(entry); } catch { /* never throws */ }
  }
}

/**
 * One shadow chain per after-close exit swap (tools/executor.js swapBaseToSolWithRetry). Its
 * `afterExecute(ctx)` is handed to swapToken, which calls it only when `/execute` accepted the
 * swap (so at most once per chain in practice; a second call does nothing). Returns synchronously
 * and never throws; the quote runs detached.
 *   ctx: { input_mint, output_mint, in_amount_raw, order_out_raw, router, fee_bps, taker,
 *          executed_at (ms), attempt? (1-based, added by the retry wrapper) }
 */
export function createBuildShadowChain({ position, pair = null, deps = null } = {}) {
  const d = defaults(deps);
  let fired = false;
  return {
    get fired() { return fired; },
    afterExecute(ctx) {
      try {
        if (fired || !position) return;
        fired = true;
        const nowMs = d.now();
        sweepStale(nowMs);
        const entry = {
          position, pair, deps: d, created_ms: nowMs,
          executed_at: Number.isFinite(ctx?.executed_at) ? ctx.executed_at : nowMs,
          attempt: Number.isInteger(ctx?.attempt) && ctx.attempt >= 1 ? ctx.attempt : null,
          input_mint: ctx?.input_mint ?? null,
          output_mint: ctx?.output_mint ?? null,
          in_amount_raw: rawAmount(ctx?.in_amount_raw),
          order_out_raw: rawAmount(ctx?.order_out_raw),
          router: typeof ctx?.router === "string" ? ctx.router : null,
          fee_bps: Number.isFinite(Number(ctx?.fee_bps)) && ctx?.fee_bps != null ? Number(ctx.fee_bps) : null,
          taker: ctx?.taker ?? null,
          status: null, build: null, error: null, at: null, gap_ms: null,
          resolved: false, swap: null, done: false,
        };
        let skip = null;
        if (typeof d.fetchBuild !== "function") skip = "skipped:no_client";
        else if (!entry.input_mint || !entry.output_mint || !entry.in_amount_raw || !entry.taker) skip = "skipped:no_amount";
        else if (d.isDraining()) skip = "skipped:draining";
        else if (_inFlight >= 1) skip = "skipped:in_flight";
        else if (_skipNextForRate) { skip = "skipped:rate_limit"; _skipNextForRate = false; }
        remember(entry);
        scheduleSweep(d);
        if (skip) {
          entry.status = skip;
          entry.at = iso(nowMs);
          entry.resolved = true;
          finalize(entry);
          return;
        }
        _inFlight++;
        runQuote(entry).catch(() => {}); // detached; runQuote handles its own failures
      } catch { /* the swap never sees a shadow failure */ }
    },
  };
}

/**
 * The exit swap chain is over (tools/executor.js, "after close" block): `recorded` = the perf
 * record's `exit_swap` was written by recordExitSwapOutcome; `landed_out_raw` = what landed
 * (smallest units, null when the transaction could not be read). Finalizes the entry when its
 * quote has settled too; otherwise the quote's settle does it. No-op without an entry (mode off,
 * or no shadow chain fired). Never throws. Returns true when an entry was found.
 */
export function settleBuildShadowSwap(position, { recorded = false, landed_out_raw = null } = {}) {
  try {
    const entry = position ? _entries.get(position) : null;
    if (entry?.deps) { try { sweepStale(entry.deps.now()); } catch { /* clock */ } }
    if (!entry || entry.done) return false;
    entry.swap = { recorded: recorded === true, landed_out_raw: rawAmount(landed_out_raw) };
    finalize(entry);
    return true;
  } catch {
    return false;
  }
}

/** Test hooks. */
export function _buildShadowStateForTests() {
  return { inFlight: _inFlight, skipNextForRate: _skipNextForRate, pending: [..._entries.keys()] };
}
export function _resetBuildShadowForTests() {
  if (_sweepTimer) { clearTimeout(_sweepTimer); _sweepTimer = null; }
  _entries.clear();
  _inFlight = 0;
  _skipNextForRate = false;
}
