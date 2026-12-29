/**
 * candidate-dossier.js — what the code fetches for every candidate before the screener is asked (2026-12-29): price
 * history, trade flow, and the last decision on this pool. The model never has to fetch it.
 *
 * All reads start together as soon as the cycle knows its candidates and share ONE budget; collect() never waits
 * past it, a late part is "missing". Raw figures with unit, window and age: no verdict words.
 * I/O is injected (index.js wires it); nothing here throws into a caller.
 */
import { errorKind, figure, pct, usdShort, ageText } from "./env-snapshot.js";
import { summarizeCandles } from "./straddle-decision.js";

export const DOSSIER_BUDGET_MS = 4000;
/** collect(): what the reads may still take once the deploy checks are done; inside the budget as well. */
export const DOSSIER_SETTLE_MS = 1500;
const RETRY_MIN_LEFT_MS = 1000;
const STALE_AFTER_MS = 5 * 60_000; // a five-minute candle or a 5m trade count older than this
export const DAY_OF_5M = 288;
/** Kept free of the shared GeckoTerminal budget for the position agent. */
export const CANDLE_RESERVE = 2;

const num = (v) => (v == null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));

// ── Candles ──────────────────────────────────────────────────────────────────
/** Bars of `minutes` from 5m candles (oldest first), on the clock like the source's own. Pure. */
export function barsFrom5m(candles, minutes) {
  const out = [];
  for (const c of candles) {
    const start = Math.floor(c.timestamp / (minutes * 60)) * minutes * 60;
    const last = out.at(-1);
    if (last?.timestamp === start) {
      last.high = Math.max(last.high, c.high); last.low = Math.min(last.low, c.low); last.close = c.close; last.volume += c.volume;
    } else out.push({ timestamp: start, open: c.open, high: c.high, low: c.low, close: c.close, volume: c.volume });
  }
  return out;
}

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

/** The shared cached candle reader (candle-cache.js createAgentCandles) as a dossier read: { ok, data, at } or { ok: false, why }. */
export function candleRead({ reader, cache, blocked = () => false }) {
  return async (pool) => {
    if (!cache.get(pool, "5m", DAY_OF_5M)) {
      if (blocked()) return { ok: false, why: "left to the exit rules" };
      if (cache.paused()) return { ok: false, why: "source paused after a refusal" };
      if (!reader.room(CANDLE_RESERVE)) return { ok: false, why: "request limit" };
    }
    const candles = await reader(pool, { timeframe: "5m", limit: DAY_OF_5M, reserve: CANDLE_RESERVE });
    const at = cache.at(pool, "5m") ?? Date.now();
    const data = candles ? priceHistory(candles, at) : null;
    return data ? { ok: true, data, at } : { ok: false, why: "no usable candles" }; // no retry: a refusal pauses the source for all
  };
}

// ── The cycle's reads ────────────────────────────────────────────────────────
/**
 * Starts at once. reads: { [part]: (candidate) => { ok, data, at } | { ok: false, why, retry? } }, one per part and candidate.
 * A failed read that says `retry` gets one more try while enough of the budget is left.
 */
export function startDossier({ passing, reads, budgetMs = DOSSIER_BUDGET_MS, now = Date.now }) {
  const startedAt = now();
  const left = () => startedAt + budgetMs - now();
  const out = new Map(passing.map((c) => [c.pool.pool, Object.fromEntries(Object.keys(reads).map((k) => [k, { ok: false, why: "not in time" }]))]));
  let open = true;
  const one = async (c, name, read) => {
    const attempt = async () => { try { return (await read(c)) ?? { ok: false, why: "nothing returned" }; } catch (e) { return { ok: false, why: errorKind(e), retry: true }; } };
    let r = await attempt();
    if (!r.ok && r.retry && open && left() >= RETRY_MIN_LEFT_MS) r = await attempt();
    if (open) out.get(c.pool.pool)[name] = r;
  };
  const all = Promise.all(passing.flatMap((c) => Object.entries(reads).map(([name, read]) => one(c, name, read))));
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

/** Trade flow of the token (tools/token-flow.js) as a dossier read. */
export const flowRead = (getFlow) => async (c) => {
  const mint = c.pool.base?.mint;
  if (!mint) return { ok: false, why: "no token mint" };
  const r = await getFlow(mint);
  return r?.ok ? { ok: true, data: r, at: Date.parse(r.at) } : { ok: false, why: errorKind(r?.reason), retry: !/HTTP 429/.test(r?.reason || "") };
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
const age = (at, now) => `${ageText(at == null ? null : now - at)} old${at != null && now - at > STALE_AFTER_MS ? ", STALE" : ""}`;
const bars = (label, s) => (s ? `${label} x${s.n} net ${pct(s.net_pct)}` : null);
const moves = (s) => (s?.last_moves_pct?.length ? `, last ${s.last_moves_pct.length} (%): ${s.last_moves_pct.map((x) => figure(x, 1)).join(" ")}` : "");

function pricesLine(r, now) {
  if (!r?.ok) return null;
  const h = r.data;
  return `prices (USD, ${age(r.at, now)}): ${[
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
  const read = (part, r) => (r?.ok ? { part, of, status: r.at != null && now - r.at > STALE_AFTER_MS ? "stale" : "ok" } : { part, of, status: "missing", why: r?.why || "not read" });
  const audit = ti?.global_fees_sol != null && ti?.audit?.top_holders_pct != null;
  return [
    flag("deploy check", !!check && check.status !== "unknown", /^check failed/.test(check?.reason ?? "") ? errorKind(check.reason) : check?.reason || "not checked"),
    flag("audit figures", audit, ti ? "the lookup lacks some" : "token lookup failed", { safety: true }),
    read("price history", parts.prices), read("trades", parts.trades), flag("active bin", activeBin != null, "pool read failed"),
    flag("story", story, "the service gives none"),
    ...(lpStudy === undefined ? [] : [flag("top-LPer study", !!lpStudy, "no study")]),
  ];
}

/** One more try for a failed deploy check or active-bin read before `untilMs`. Changes `checks` and `bins` in place, only from unknown to known. */
export async function retryMissing({ passing, checks, bins, rerunChecks, readBin, untilMs, now = Date.now }) {
  const left = untilMs - now();
  if (left < RETRY_MIN_LEFT_MS) return;
  const open = passing.filter((c) => checks.get(c.pool.pool)?.status === "unknown").map((c) => c.pool);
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
 */
export function assembleContext({ context, manifest, passing, parts, checks, bins = [], lpStudies = {}, lpAsked = new Set(), hasStory, memory, decisions = [], now = Date.now() }) {
  const lines = new Map(), entries = [...context.entries];
  const filled = passing.map((c) => { const again = parts.get(c.pool.pool)?.audit; return !c.ti && again?.ok ? { ...c, ti: again.data } : c; });
  filled.forEach((c, i) => {
    const p = parts.get(c.pool.pool) || {};
    lines.set(c.pool.pool, dossierLines({ parts: p, last: memory.last(c.pool.pool, decisions), pool: c.pool, now }));
    entries.push(...candidateEntries({ pool: c.pool, parts: p, check: checks.get(c.pool.pool), ti: c.ti, story: hasStory(c), lpStudy: lpAsked.has(c.pool.pool) ? lpStudies[c.pool.pool] ?? null : undefined, activeBin: bins[i], now }));
  });
  const m = manifest("SCREENER", entries);
  const line = `${m.log} (snapshot ${context.id}${context.shown ? "" : ", shadow"})`;
  if (context.shown) return { passing: filled, extras: lines, env: `${context.text}\n${m.line}`, line };
  context.hidden = [context.hidden, m.line, ...filled.map((c) => [`${c.pool.pool}:`, ...lines.get(c.pool.pool)].join("\n  "))].join("\n");
  return { passing, extras: new Map(), env: null, line: `${line}\n${context.hidden}` };
}
