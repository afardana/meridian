/**
 * candidate-dossier.js — what the code fetches for every candidate before the screener is asked (2026-12-29): price
 * history, trade flow, and the last decision on this pool. The model never has to fetch it.
 *
 * All reads start together as soon as the cycle knows its candidates and share ONE budget; collect() never waits
 * past it, a late part is "missing". Raw figures with unit, window and age: no verdict words.
 * I/O is injected (index.js wires it); nothing here throws into a caller.
 */
import { errorKind, figure, pct, usdShort, ageText } from "./env-snapshot.js";
import { barsFrom5m, createCandleCache } from "./candle-cache.js";
import { FLOW_SNAPSHOT_MAX_AGE_MS, FLOW_SNAPSHOT_MAX_AHEAD_MS } from "./flow-guard.js";
import { summarizeCandles } from "./straddle-decision.js";

export const DOSSIER_BUDGET_MS = 4000;
/** collect(): what the reads may still take once the deploy checks are done; inside the budget as well. */
export const DOSSIER_SETTLE_MS = 1500;
const RETRY_MIN_LEFT_MS = 1000;
const STALE_AFTER_MS = FLOW_SNAPSHOT_MAX_AGE_MS; // the flow guard's own limit; for candles too
export const DAY_OF_5M = 288;
/** The dossier's own requests a minute; candle-gate.js limits everybody together. */
export const DOSSIER_CANDLES_PER_MIN = 4;
/** At the same time to one host, so that a first refusal stops the rest. */
export const PER_HOST = 2;

/** Did the source refuse (429 / 403)? An error, or a text of ours. A refusal is never tried again. */
export const isRefusal = (e) => /\b(?:429|403)\b|rate.?limit|too many requests/i.test(String(e?.message ?? e ?? ""));

const num = (v) => (v == null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));

// ── Candles ──────────────────────────────────────────────────────────────────
/**
 * One day of 5m candles as three summaries (the straddle question's summarizeCandles) and the 24h high. A bar without
 * trades does not exist at the source, so windows go by time, not by count. Pure; null when nothing is usable.
 */
export function priceHistory(candles, at) {
  const nowSec = Math.floor(at / 1000);
  const good = (Array.isArray(candles) ? candles : [])
    .filter((c) => c && [c.timestamp, c.open, c.high, c.low, c.close].every((v) => num(v) > 0) && c.timestamp > nowSec - 86_400 && c.timestamp <= nowSec + 300)
    .map((c) => ({ ...c, volume: num(c.volume) ?? 0 }));
  if (!good.length) return null;
  const since = (min) => good.filter((c) => c.timestamp > nowSec - min * 60);
  const high = Math.max(...good.map((c) => c.high));
  return {
    m5: summarizeCandles(since(60)), m15: summarizeCandles(barsFrom5m(since(120), 15)), h1: summarizeCandles(barsFrom5m(good, 60)),
    from_24h_high_pct: (good.at(-1).close / high - 1) * 100, hours: Math.round((nowSec - good[0].timestamp) / 360) / 10,
  };
}

/**
 * The dossier's candles: one day of 5m candles a pool, in a list of its own, so nobody else is served from it. The
 * request itself goes through candle-gate.js, which keeps room for the harvests; when the source cannot be asked or
 * gives nothing, `fallback` (Meteora, 8 hours, SOL prices) answers.
 */
export function createDossierCandles({ fetchCandles, fallback = null, refused = () => false, now = Date.now, cache = createCandleCache({ now }) }) {
  let sent = [];
  return async (pool) => {
    let candles = cache.get(pool, "5m", DAY_OF_5M);
    if (!candles) {
      sent = sent.filter((t) => now() - t < 60_000);
      const why = refused() ? "source refused a request lately" : sent.length >= DOSSIER_CANDLES_PER_MIN ? "request limit" : null;
      if (!why) { sent.push(now()); candles = await fetchCandles(pool, { timeframe: "5m", limit: DAY_OF_5M }); }
      if (!candles?.length && fallback) candles = await fallback(pool, { timeframe: "5m", limit: DAY_OF_5M });
      if (!candles?.length) return { ok: false, why: why ?? "no usable candles" };
      cache.note(pool, "5m", DAY_OF_5M, candles);
    }
    const at = cache.at(pool, "5m") ?? now();
    const data = priceHistory(candles, at);
    return data ? { ok: true, data: candles.source ? { ...data, source: candles.source } : data, at } : { ok: false, why: "no usable candles" };
  };
}

// ── The cycle's reads ────────────────────────────────────────────────────────
/**
 * Starts at once. reads: { [part]: { read: (candidate) => { ok, data, at } | { ok: false, why, retry?, refused? }, host? } }, in
 * order of importance; one with `optional` is never waited for. A failed read that says `retry` gets one more try while enough of the budget is left; a refusal
 * never does. Reads with a `host` go out PER_HOST at a time, and after a refusal no more start to that host;
 * `refused` names the hosts that refused the cycle before.
 */
export function startDossier({ passing, reads, refused = [], budgetMs = DOSSIER_BUDGET_MS, now = Date.now }) {
  const startedAt = now();
  const left = () => startedAt + budgetMs - now();
  const out = new Map(passing.map((c) => [c.pool.pool, Object.fromEntries(Object.keys(reads).map((k) => [k, { ok: false, why: "not in time" }]))]));
  const closed = new Set(refused);
  const queues = new Map(); // host → [job]
  let open = true;
  const one = async (c, name, { read, host }) => {
    let r = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (host && closed.has(host)) { r ??= { ok: false, why: "not asked, the source refused a request" }; break; }
      try { r = (await read(c)) ?? { ok: false, why: "nothing returned" }; } catch (e) { r = { ok: false, why: errorKind(e), retry: true, refused: isRefusal(e) }; }
      if (r.refused && host) closed.add(host);
      if (r.ok || r.refused || !r.retry || !open || left() < RETRY_MIN_LEFT_MS) break;
    }
    if (open) out.get(c.pool.pool)[name] = r;
  };
  const drain = async (queue) => { while (queue.length && open) await queue.shift()(); };
  const work = [];
  for (const [name, spec] of Object.entries(reads)) for (const c of passing) {
    if (!spec.host) { const w = one(c, name, spec); if (!spec.optional) work.push(w); continue; }
    let finished;
    if (!spec.optional) work.push(new Promise((r) => { finished = r; }));
    queues.set(spec.host, [...(queues.get(spec.host) ?? []), () => one(c, name, spec).finally(() => finished?.())]);
  }
  for (const queue of queues.values()) for (let i = 0; i < PER_HOST; i++) drain(queue);
  const all = Promise.all(work);
  return {
    left,
    /** → Map pool address → { [part]: result }. Waits at most `maxWaitMs`, never past the budget. */
    async collect(maxWaitMs = DOSSIER_SETTLE_MS) {
      const wait = Math.min(maxWaitMs, left());
      if (open && wait > 0) {
        let timer;
        await Promise.race([all, new Promise((r) => { timer = setTimeout(r, wait); })]);
        clearTimeout(timer);
      } else await new Promise((r) => { setImmediate(r); }); // what is already there
      open = false;
      return out;
    },
  };
}

/**
 * When Jupiter took the snapshot, on our clock: its own `updated_at` against the answer's clock (as the flow guard
 * measures it), not the time of our request. null = not stated, unreadable or in the future.
 */
export function flowSnapshotAt(r) {
  const asked = Date.parse(r?.at ?? ""), taken = Date.parse(r?.updated_at ?? ""), server = Date.parse(r?.server_at ?? "");
  const age = (Number.isFinite(server) ? server : asked) - taken;
  return Number.isFinite(asked) && Number.isFinite(age) && age >= -FLOW_SNAPSHOT_MAX_AHEAD_MS ? asked - Math.max(0, age) : null;
}
/** Trade flow of the token (tools/token-flow.js) as a dossier read. */
export const flowRead = (getFlow) => async (c) => {
  const mint = c.pool.base?.mint;
  if (!mint) return { ok: false, why: "no token mint" };
  const r = await getFlow(mint);
  return r?.ok ? { ok: true, data: r, at: flowSnapshotAt(r) } : { ok: false, why: errorKind(r?.reason), retry: true, refused: isRefusal(r?.reason) };
};
/** Second try for a token's audit figures; only for a candidate whose own lookup failed. */
export const auditRead = (getInfo) => async (c) => {
  if (c.ti) return { ok: true, data: null, at: null };
  const mint = c.pool.base?.mint;
  const ti = mint ? (await getInfo({ query: mint }))?.results?.find((t) => t.mint === mint) : null;
  return ti ? { ok: true, data: ti, at: Date.now() } : { ok: false, why: "token lookup failed" };
};

// ── The last decision on a pool ──────────────────────────────────────────────
const KEEP_MS = 24 * 3_600_000, KEEP_MAX = 400;
const figuresOf = (p) => ({ mcap: num(p.mcap), tvl: num(p.tvl ?? p.active_tvl), holders: num(p.holders), fee: num(p.fee_active_tvl_ratio), window: p.metrics_window ?? null });

/** In memory: pool → { at, what, figures }. After a restart the decision log still says when, not what the figures were. */
export function createDecisionMemory({ now = Date.now } = {}) {
  const seen = new Map();
  return {
    /** After a cycle the model judged. `attempted` / `deployed`: pool addresses or null. */
    note(passing, { attempted = null, deployed = null } = {}) {
      const at = now();
      for (const { pool } of passing) {
        const what = pool.pool === deployed ? "deployed" : pool.pool === attempted ? "chosen, but the deploy did not go through" : deployed || attempted ? "not chosen, another pool was" : "declined";
        seen.delete(pool.pool);
        seen.set(pool.pool, { at, what, figures: figuresOf(pool) });
      }
      for (const [k, v] of seen) if (seen.size > KEEP_MAX || at - v.at > KEEP_MS) seen.delete(k);
    },
    /** The newest of memory and log ({ at, what, figures? }), or null. */
    last(pool, decisions = []) {
      const mem = seen.get(pool) ?? null;
      const d = decisions.find((x) => (x.type === "deploy" && x.pool === pool) || (x.type === "no_deploy" && (x.pool === pool || x.metrics?.candidates?.some((c) => c?.pool === pool))));
      const at = d ? Date.parse(d.ts) : NaN;
      // The log entry of the cycle the memory describes is written moments later: the same decision.
      if (mem && !(at > mem.at + 60_000)) return mem;
      return Number.isFinite(at) ? { at, what: d.type === "deploy" ? "deployed" : "declined", figures: null } : null;
    },
  };
}

// ── Lines ────────────────────────────────────────────────────────────────────
const age = (at, now) => (at == null ? "age unknown" : `${ageText(now - at)} old${now - at > STALE_AFTER_MS ? ", STALE" : ""}`);
const bars = (label, s) => (s ? `${label} x${s.n} net ${pct(s.net_pct)}` : null);
const moves = (s) => (s?.last_moves_pct?.length ? `, last ${s.last_moves_pct.length} (%): ${s.last_moves_pct.map((x) => figure(x, 1)).join(" ")}` : "");

function pricesLine(r, now) {
  if (!r?.ok) return null;
  const h = r.data;
  return `prices (${h.source === "meteora" ? "in SOL, Meteora" : "USD"}, ${age(r.at, now)}): ${[
    h.m5 ? `${bars("5m", h.m5)}${moves(h.m5)}` : "no trade in the last hour", bars("15m", h.m15), h.h1 ? `${bars("1h", h.h1)}${moves(h.h1)}` : null,
    `${pct(h.from_24h_high_pct)} from the ${h.hours < 23 ? `high of its ${figure(h.hours, 1)}h of candles` : "24h high"}`,
  ].filter(Boolean).join(" | ")}`;
}
function flowText(r, now) {
  if (!r?.ok) return null;
  const w = (label, s) => (s?.buy == null || s?.sell == null ? `${label} unknown` : `${label} bought ${usdShort(s.buy)} sold ${usdShort(s.sell)}, ${figure(s.num_buys, 0)} buys ${figure(s.num_sells, 0)} sells, ${figure(s.num_traders, 0)} traders`);
  return `trades (whole token, ${age(r.at, now)}): ${w("5m", r.data.s5m)} | ${w("1h", r.data.s1h)}`;
}
export function lastDecisionLine(last, pool, now) {
  if (!last) return null;
  const head = `last decision on this pool: ${last.what} ${ageText(now - last.at)} ago`;
  if (!last.figures) return `${head}; its figures then are not known`;
  const cur = figuresOf(pool), was = last.figures;
  const step = (name, a, b, f) => (a > 0 && b != null ? `${name} ${f(a)} to ${f(b)} (${pct((b / a - 1) * 100, 0)})` : null);
  const parts = [
    step("mcap", was.mcap, cur.mcap, usdShort), step("TVL", was.tvl, cur.tvl, usdShort), step("holders", was.holders, cur.holders, (v) => figure(v, 0)),
    was.window === cur.window && was.fee != null && cur.fee != null ? `fee/TVL ${figure(was.fee, 2)}% to ${figure(cur.fee, 2)}%` : null,
  ].filter(Boolean);
  return `${head}; since then ${parts.length ? parts.join(", ") : "no comparable figure"}`;
}

/** The lines added to one candidate's block. */
export function dossierLines({ parts = {}, last = null, pool, now = Date.now() }) {
  return [pricesLine(parts.prices, now), flowText(parts.trades, now), lastDecisionLine(last, pool, now)].filter(Boolean);
}

/** Manifest entries of one candidate. `has`: what the cycle's other services gave for it. */
export function candidateEntries({ pool, parts = {}, check, ti, story, lpStudy, activeBin, now = Date.now() }) {
  const of = pool.name;
  const flag = (part, ok, why, extra) => ({ part, of, status: ok ? "ok" : "missing", ...(ok ? {} : { why }), ...extra });
  const read = (part, r) => (!r?.ok ? { part, of, status: "missing", why: r?.why || "not read" }
    : r.at == null ? { part, of, status: "stale", why: "age unknown" } : { part, of, status: now - r.at > STALE_AFTER_MS ? "stale" : "ok" });
  const audit = ti?.global_fees_sol != null && ti?.audit?.top_holders_pct != null;
  return [
    flag("deploy check", !!check && check.status !== "unknown", /^check failed/.test(check?.reason ?? "") ? errorKind(check.reason) : check?.reason || "not checked"),
    flag("audit figures", audit, ti ? "the lookup lacks some" : "token lookup failed", { safety: true }),
    read("price history", parts.prices), read("trades", parts.trades), flag("active bin", activeBin != null, "pool read failed"),
    flag("story", story, "the service gives none"),
    ...(lpStudy === undefined ? [] : [flag("top-LPer study", !!lpStudy, "no study")]),
  ];
}

/** One more try for a failed (not refused) deploy check or active-bin read before `untilMs`. Changes `checks` and `bins` in place, only from unknown to known. */
export async function retryMissing({ passing, checks, bins, rerunChecks, readBin, untilMs, now = Date.now }) {
  const left = untilMs - now();
  if (left < RETRY_MIN_LEFT_MS) return;
  const refused = [...checks.values()].some((v) => v.source_refused); // one refusal: the source is not asked again
  const open = refused ? [] : passing.filter((c) => checks.get(c.pool.pool)?.status === "unknown").map((c) => c.pool);
  const noBin = passing.map((c, i) => [c.pool.pool, i]).filter(([, i]) => bins[i] == null);
  if (!open.length && !noBin.length) return;
  let timer, live = true;
  const work = Promise.all([
    open.length ? Promise.resolve().then(() => rerunChecks(open, left)).then((again) => { if (live) for (const [k, v] of again) if (v.status !== "unknown") checks.set(k, v); }) : null,
    ...noBin.map(([pool, i]) => Promise.resolve().then(() => readBin(pool)).then((r) => { if (live && r?.binId != null) bins[i] = r.binId; })),
  ].map((p) => Promise.resolve(p).catch(() => {})));
  await Promise.race([work, new Promise((r) => { timer = setTimeout(r, left); })]);
  live = false;
  clearTimeout(timer);
}

/**
 * The cycle's context, put together. `context` = roleContext("SCREENER") (env-readers.js), `manifest` =
 * contextManifest. → { passing, extras, env, line }: what the goal gets (nothing new while the context is not
 * shown), and the log line. The hidden text of a shadow context gains the candidate lines for the capture.
 * `extraParts`: token-profile.js / decision-outcomes.js, each { name, mode, note, lines(c, reads), status(c), replaces? }
 * with a mode of its own; shown only when the context is, else logged. One that fails is one missing part.
 */
export function assembleContext({ context, manifest, passing, parts, checks, bins = [], lpStudies = {}, lpAsked = new Set(), hasStory, memory, decisions = [], extraParts = [], now = Date.now() }) {
  const lines = new Map(), entries = [...context.entries];
  const filled = passing.map((c) => { const again = parts.get(c.pool.pool)?.audit; return !c.ti && again?.ok ? { ...c, ti: again.data } : c; });
  filled.forEach((c, i) => {
    const p = parts.get(c.pool.pool) || {};
    lines.set(c.pool.pool, dossierLines({ parts: p, last: memory.last(c.pool.pool, decisions), pool: c.pool, now }));
    entries.push(...candidateEntries({ pool: c.pool, parts: p, check: checks.get(c.pool.pool), ti: c.ti, story: hasStory(c), lpStudy: lpAsked.has(c.pool.pool) ? lpStudies[c.pool.pool] ?? null : undefined, activeBin: bins[i], now }));
  });
  const extra = addExtraParts({ context, extraParts, filled, parts, lines, entries });
  const m = manifest("SCREENER", entries);
  const line = `${m.log} (snapshot ${context.id}${context.shown ? "" : ", shadow"})`;
  if (context.shown) {
    if (extra.hidden) context.hidden = extra.hidden; // for the capture; the model does not get it
    return { passing: filled, extras: lines, env: [context.text, m.line, ...extra.notes].join("\n"), line: [line, ...extra.log, extra.hidden].filter(Boolean).join("\n") };
  }
  context.hidden = [context.hidden, m.line, ...filled.map((c) => [`${c.pool.pool}:`, ...lines.get(c.pool.pool)].join("\n  ")), extra.hidden].filter((x) => x != null).join("\n");
  return { passing, extras: new Map(), env: null, line: [line, ...extra.log, context.hidden].join("\n") };
}

/** Builds the parts with a mode of their own: shown ones go into `lines` and `entries`, the others into `hidden`. */
function addExtraParts({ context, extraParts, filled, parts, lines, entries }) {
  const notes = [], logged = [], hidden = [];
  for (const p of extraParts) {
    if (!p) continue;
    const shown = context.shown && p.mode === "on";
    let built = null;
    try { built = filled.map((c) => ({ c, lines: p.lines(c, parts.get(c.pool.pool) || {}), status: p.status(c) })); } catch (e) {
      logged.push(`[CONTEXT] ${p.name}: not built (${e?.name || "error"})`);
      if (shown) entries.push({ part: p.name, status: "missing", why: "not built" });
      continue;
    }
    const chars = built.reduce((s, b) => s + b.lines.join("\n").length, 0) + (p.note?.length ?? 0);
    logged.push(`[CONTEXT] ${p.name} ${shown ? "shown" : "shadow"}: ${built.length} candidate(s), ${chars} characters`);
    if (!shown) { hidden.push(p.note, ...built.map((b) => [`${b.c.pool.pool}:`, ...b.lines].join("\n  "))); continue; }
    if (p.note) notes.push(p.note);
    for (const b of built) { lines.get(b.c.pool.pool).push(...b.lines); entries.push({ part: p.name, of: b.c.pool.name, ...b.status }); }
    // The part it stands in for is not reported as missing any more.
    if (p.replaces) for (let i = entries.length - 1; i >= 0; i--) if (entries[i].part === p.replaces && entries[i].status !== "ok") entries.splice(i, 1);
  }
  return { notes, log: logged, hidden: hidden.filter(Boolean).join("\n") || null };
}
