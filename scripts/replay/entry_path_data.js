#!/usr/bin/env node
/**
 * scripts/replay/entry_path_data.js — shared data layer of wide-range-loose-stop,
 * shape-by-volume-trend and entry-distance-from-high (registered 2026-12-25).
 *
 * Data dir D: perf.json (perf records), ticks.csv.gz (bidask_flip_export.sql), export_time.txt,
 * pool_ticks.csv.gz (`poolsql` → psql), candles/<pool>_<tf>_<before>.json (GeckoTerminal pages, kept).
 *   node scripts/replay/entry_path_data.js poolsql --dir D      SQL on stdout
 *   node scripts/replay/entry_path_data.js candles --dir D      the only command that uses the network;
 *                                                               sends pool addresses, nothing else
 */
import fs from "node:fs";
import zlib from "node:zlib";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readTicksFile } from "./bidask_flip_replay.js";
import { classify, HORIZON_MS } from "./yunus_flip_replay.js";
import { isBotDeploy, closeMs, num } from "./cluster_stats.js";
import { HIGH_LOOKBACK_H } from "./entry_context.js";

export const SOL = "So11111111111111111111111111111111111111112";
export const TF = { hour: 3600, m5: 300 };
export const PAGE = 1000;
const PACE_MS = Number(process.env.CANDLE_PACE_MS) || 6500;
export const OUTAGE = [Date.parse("2026-12-24T09:27:00Z"), Date.parse("2026-12-25T08:29:00Z")];
export const BOT_FROM = Date.parse("2026-09-26T00:00:00Z");
export const STAGE_A_TO = Date.parse("2026-12-26T00:00:00Z");
export const OP_FROM = Date.parse("2026-10-02T00:00:00Z");

/** Entry time: adopted_at for an adopted row, else close − minutes held. */
export function entryTimeMs(r) {
  const a = r.adopted === true ? Date.parse(r.adopted_at) : NaN;
  if (Number.isFinite(a)) return a;
  const mh = num(r.minutes_held);
  return mh == null ? null : closeMs(r) - mh * 60_000;
}

/** Greedy pages (latest first) so that every window [from, to] (s) of one pool and tf is inside a page. */
export function planNext(windows, pages) {
  const covered = (w) => pages.some((p) => p.before >= w.to && (p.complete || p.first <= w.from));
  const open = windows.filter((w) => !covered(w)).sort((a, b) => b.to - a.to);
  if (!open.length) return null;
  const w = open[0];
  // a page that ended at/after this window but did not reach back: continue from its first candle
  const p = pages.filter((x) => x.before >= w.to && x.first > w.from).sort((a, b) => a.first - b.first)[0];
  return p ? { before: p.first } : { before: w.to };
}

/** Pages chained backwards are contiguous: merge them so `planNext` sees one long page. */
export function mergePages(pages) {
  const s = [...pages].sort((a, b) => b.before - a.before);
  const out = [];
  for (const p of s) {
    const q = out.find((x) => p.before >= x.first && p.before <= x.before && !x.complete);
    if (q) { q.first = Math.min(q.first, p.first); q.complete = q.complete || p.complete; } else out.push({ ...p });
  }
  return out;
}

const invert = (k) => ({ ...k, o: 1 / k.o, h: 1 / k.l, l: 1 / k.h, c: 1 / k.c });

export function pageCandles(raw, tf) {
  const list = (raw.list || []).map(([t, o, h, l, c, v]) => ({ t, tf, o, h, l, c, v })).filter((k) => k.o > 0 && k.h > 0 && k.l > 0 && k.c > 0);
  return raw.base === SOL ? list.map(invert) : list;
}

export function readPages(D) {
  const m = new Map();
  const dir = path.join(D, "candles");
  if (!fs.existsSync(dir)) return m;
  for (const f of fs.readdirSync(dir)) {
    const x = /^([1-9A-HJ-NP-Za-km-z]+)_(hour|m5)_(\d+)\.json$/.exec(f);
    if (!x) continue;
    const raw = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
    const key = `${x[1]}_${x[2]}`;
    if (!m.has(key)) m.set(key, []);
    m.get(key).push({ before: Number(x[3]), first: raw.list?.length ? Math.min(...raw.list.map((k) => k[0])) : Number(x[3]), complete: (raw.list?.length || 0) < PAGE, status: raw.status, raw });
  }
  return m;
}

/** { get(pool, tf) → candles oldest first, deduplicated } */
export function candleStore(D) {
  const pages = readPages(D), cache = new Map();
  return {
    get(pool, tf) {
      const key = `${pool}_${tf}`;
      if (!cache.has(key)) {
        const byT = new Map();
        for (const p of pages.get(key) || []) for (const k of pageCandles(p.raw, TF[tf])) byT.set(k.t, k);
        cache.set(key, [...byT.values()].sort((a, b) => a.t - b.t));
      }
      return cache.get(key);
    },
  };
}

export function loadDir(D) {
  const records = JSON.parse(fs.readFileSync(path.join(D, "perf.json"), "utf8"));
  const exportMs = Date.parse(fs.readFileSync(path.join(D, "export_time.txt"), "utf8").trim());
  const { byPos } = readTicksFile(path.join(D, "ticks.csv.gz"));
  return { records, exportMs, byPos };
}

export function loadPoolTicks(D) {
  const m = new Map(), p = path.join(D, "pool_ticks.csv.gz");
  if (!fs.existsSync(p)) return m;
  for (const l of zlib.gunzipSync(fs.readFileSync(p)).toString("utf8").split("\n")) {
    if (!l) continue;
    const [pool, t, a] = l.split(",");
    if (!m.has(pool)) m.set(pool, []);
    m.get(pool).push({ t: Number(t), a: Number(a) });
  }
  return m;
}

/** Path population (bot deploys that pass the record and own-tick filters), with exclusion counts. */
export function pathPopulation({ records, exportMs, byPos }) {
  const excluded = {}, units = [];
  const out = (k) => { excluded[k] = (excluded[k] || 0) + 1; };
  for (const r of records) {
    const c = classify(r, byPos, exportMs);
    if (c.reason) { out(c.reason); continue; }
    if (c.unit.deployMs < OUTAGE[1] && c.unit.closeMs > OUTAGE[0]) { out("outage"); continue; }
    units.push({ ...c.unit, own: c.own, base_mint: r.base_mint, rec: r });
  }
  return { units, excluded };
}

export function candleWindows({ records, units }) {
  const w = new Map();
  const add = (pool, tf, from, to) => { const k = `${pool}_${tf}`; if (!w.has(k)) w.set(k, []); w.get(k).push({ from: Math.floor(from), to: Math.ceil(to) }); };
  for (const r of records) {
    if (r.rebalance_leg === true || !r.pool) continue;
    const bot = isBotDeploy(r), t = closeMs(r);
    if (!bot && (r.capital_rebase || r.rebalance_count > 0 || r.straddle_count > 0 || r.backfilled === true)) continue; // excluded from the operator arm
    if (!(t >= (bot ? BOT_FROM : OP_FROM) && t < STAGE_A_TO)) continue;
    const e = entryTimeMs(r);
    if (e == null) continue;
    const s = e / 1000;
    add(r.pool, "hour", s - HIGH_LOOKBACK_H * 3600, s);
    add(r.pool, "m5", s - 2 * 3600, s);
  }
  for (const u of units) add(u.pool, "m5", u.deployMs / 1000 - 3600, (u.deployMs + HORIZON_MS) / 1000 + 3600);
  return w;
}

async function fetchCandles(D, windows) {
  const dir = path.join(D, "candles");
  fs.mkdirSync(dir, { recursive: true });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const have = readPages(D);
  let n = 0, limited = 0;
  let missing = 0;
  for (const [key, ws] of windows) if (planNext(ws, mergePages(have.get(key) || []))) missing++;
  console.log(`${missing} pool/timeframe keys still need a page`);
  for (const [key, ws] of windows) {
    const [pool, tf] = key.split("_");
    let pages = have.get(key) || [];
    for (let guard = 0; guard < 40; guard++) {
      const next = planNext(ws, mergePages(pages));
      if (!next || pages.some((p) => p.before === next.before)) break;
      const url = `https://api.geckoterminal.com/api/v2/networks/solana/pools/${pool}/ohlcv/${tf === "hour" ? "hour?aggregate=1" : "minute?aggregate=5"}&limit=${PAGE}&before_timestamp=${next.before}&currency=token`;
      let raw = null;
      for (let a = 0; a < 8 && !raw; a++) {
        try {
          const res = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(20_000) });
          if (res.status === 429 || res.status >= 500) { limited++; await sleep(20_000); continue; }
          const j = res.ok ? await res.json() : null;
          raw = { status: res.status, base: j?.meta?.base?.address ?? null, quote: j?.meta?.quote?.address ?? null, list: j?.data?.attributes?.ohlcv_list || [] };
        } catch { await sleep(10_000); }
      }
      if (!raw) { console.log(`gave up ${key} ${next.before}`); break; }
      fs.writeFileSync(path.join(dir, `${key}_${next.before}.json`), JSON.stringify(raw));
      pages = [...pages, { before: next.before, first: raw.list.length ? Math.min(...raw.list.map((k) => k[0])) : next.before, complete: raw.list.length < PAGE }];
      if (++n % 25 === 0) console.log(`${n} requests, ${limited} refused`);
      await sleep(PACE_MS);
    }
  }
  console.log(`done, ${n} requests`);
}

async function main() {
  const a = process.argv.slice(2), D = a[a.indexOf("--dir") + 1];
  const data = loadDir(D);
  const { units, excluded } = pathPopulation(data);
  if (a[0] === "poolsql") {
    const pools = [...new Set(units.map((u) => u.pool))].filter((s) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s));
    const list = pools.map((p) => `'${p}'`).join(",");
    process.stdout.write(`copy (select pool_address, t, active_bin from (
  select pool_address, round(extract(epoch from ts)*1000)::bigint t, active_bin, lag(active_bin) over (partition by pool_address order by ts, id) pb
  from price_ticks where pool_address in (${list}) and active_bin is not null and ts >= '2026-09-25') s where pb is null or pb <> active_bin
 union all select pool_address, round(extract(epoch from at)*1000)::bigint, active_bin from post_close_ticks
  where pool_address in (${list}) and seen and active_bin is not null order by 1, 2) to stdout with csv;\n`);
  } else if (a[0] === "candles") {
    const w = candleWindows({ records: data.records, units });
    console.log(JSON.stringify({ excluded, units: units.length, pool_tf: w.size }));
    await fetchCandles(D, w);
  } else { console.error("usage: poolsql | candles --dir D"); process.exit(2); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
