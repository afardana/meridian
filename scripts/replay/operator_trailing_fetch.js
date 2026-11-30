#!/usr/bin/env node
/**
 * scripts/replay/operator_trailing_fetch.js — input helpers for operator_trailing_replay.js
 * (docs/experiments/operator-trailing-young.md). Read-only; writes only into the data dir D.
 *
 *   node …fetch.js ages --dir D             Meteora pool-discovery token_x.created_at, one GET per
 *                                           operator pool, cached in D/token_ages.json (300 ms apart)
 *   node …fetch.js sql ticks|pool <batch> <size> --dir D
 *                                           prints one COPY query for a small batch of positions of
 *                                           D/population.json (ticks: own poller rows; pool: pool-wide
 *                                           active-bin changes for 6 h after a trailing close)
 *   node …fetch.js split <outDir>           streams a batch CSV from stdin into <outDir>/<position>.csv
 *   node …fetch.js candles --dir D          GeckoTerminal OHLCV (SOL-quoted; 1 m, else 5 m / 15 m) for
 *                                           each trailing-close unit, cached in D/candles/ (2.5 s apart)
 *
 * The export run of 2026-11-30 (VM side, read-only):
 *   ssh root@oraclevm.fardana.com 'cd /tmp && sudo -u postgres psql -X -q -d meridian' \
 *     < scripts/replay/operator_trailing_export_records.sql > D/records.jsonl
 *   ssh … < scripts/replay/operator_trailing_export_rows_events.sql > D/rows_events.csv
 *   node …fetch.js ages --dir D && node …replay.js population --dir D
 *   for i in 0..12: node …fetch.js sql ticks $i 10 --dir D > b.sql && ssh … < b.sql | node …fetch.js split D/ticks
 *   for i in 0..3:  node …fetch.js sql pool $i 8 --dir D > b.sql && ssh … < b.sql | node …fetch.js split D/pool
 *   node …fetch.js candles --dir D && node …replay.js replay --dir D --json out.json
 */
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { parseCopyJsonl, isOperator } from "./operator_trailing_replay.js";

const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const D = opt("--dir", null);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function ages() {
  const recs = parseCopyJsonl(fs.readFileSync(path.join(D, "records.jsonl"), "utf8"));
  const cf = path.join(D, "token_ages.json");
  const cache = fs.existsSync(cf) ? JSON.parse(fs.readFileSync(cf, "utf8")) : {};
  const pools = [...new Set(recs.filter((r) => isOperator(r) && r.recorded_at >= "2026-10-05" && !r.base_token_created_at).map((r) => r.pool))];
  for (const p of pools) {
    if (cache[p] && (cache[p].created_at || cache[p].missing)) continue;
    const url = `https://pool-discovery-api.datapi.meteora.ag/pools?page_size=1&filter_by=${encodeURIComponent("pool_address=" + p)}&timeframe=24h`;
    try {
      const res = await fetch(url, { headers: { "user-agent": "replay-study" } });
      const row = (await res.json())?.data?.[0];
      cache[p] = row && row.pool_address === p ? { token_x: row.token_x?.address ?? null, created_at: row.token_x?.created_at ?? null } : { missing: true, status: res.status };
    } catch (e) { cache[p] = { error: String(e).slice(0, 120) }; }
    await sleep(300);
  }
  fs.writeFileSync(cf, JSON.stringify(cache));
  console.log(`pools ${pools.length}, with created_at ${Object.values(cache).filter((x) => x.created_at).length}`);
}

function sql(kind, bi, bs) {
  const pop = JSON.parse(fs.readFileSync(path.join(D, "population.json"), "utf8"));
  const units = kind === "pool" ? pop.units.filter((u) => u.family === "trailing_tp") : pop.units;
  const batch = units.slice(Number(bi) * Number(bs), (Number(bi) + 1) * Number(bs));
  if (!batch.length) process.exit(3);
  const iso = (ms) => new Date(ms).toISOString();
  const ok = (s) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s);
  const parts = batch.filter((u) => ok(u.position) && ok(u.pool)).map((u) => (kind === "ticks"
    ? `select position_address, round(extract(epoch from ts)*1000)::bigint, active_bin, pnl_pct from price_ticks where position_address='${u.position}' and source='poller' and ts >= '${iso(u.entry_ms - 300_000)}' and ts <= '${iso(u.close_ms + 120_000)}'`
    : `select '${u.position}', t, active_bin, null::float8 from (select round(extract(epoch from ts)*1000)::bigint t, active_bin, lag(active_bin) over (order by ts, id) pb from price_ticks where pool_address='${u.pool}' and active_bin is not null and ts > '${iso(u.close_ms)}' and ts <= '${iso(u.close_ms + 6 * 3600_000 + 60_000)}') s where pb is null or pb <> active_bin`));
  process.stdout.write(`copy (${parts.join(" union all ")} order by 1, 2) to stdout with csv;\n`);
}

function split(out) {
  fs.mkdirSync(out, { recursive: true });
  const rl = readline.createInterface({ input: process.stdin });
  let cur = null, buf = [], n = 0, files = 0;
  const flush = () => { if (cur) { fs.writeFileSync(path.join(out, `${cur}.csv`), buf.join("\n") + "\n"); files++; } buf = []; };
  rl.on("line", (l) => {
    if (!l) return;
    const i = l.indexOf(",");
    const pos = l.slice(0, i);
    if (pos !== cur) { flush(); cur = pos; }
    buf.push(l.slice(i + 1)); n++;
  });
  rl.on("close", () => { flush(); console.log(`rows ${n}, files ${files}`); });
}

async function candles() {
  const pop = JSON.parse(fs.readFileSync(path.join(D, "population.json"), "utf8"));
  const out = path.join(D, "candles");
  fs.mkdirSync(out, { recursive: true });
  const tfs = [{ agg: 1, ms: 60_000 }, { agg: 5, ms: 300_000 }, { agg: 15, ms: 900_000 }];
  for (const u of pop.units.filter((x) => x.family === "trailing_tp")) {
    const f = path.join(out, `${u.position}.json`);
    if (fs.existsSync(f)) continue;
    const before = Math.floor((u.close_ms + 6 * 3600_000 + 300_000) / 1000);
    const from = (u.close_ms - 3600_000) / 1000;
    for (const tf of tfs) {
      const limit = Math.min(1000, Math.ceil((before - from) / (tf.ms / 1000)) + 2);
      const url = `https://api.geckoterminal.com/api/v2/networks/solana/pools/${u.pool}/ohlcv/minute?aggregate=${tf.agg}&limit=${limit}&before_timestamp=${before}&currency=token`;
      let j = null;
      for (let a = 0; a < 3; a++) {
        const res = await fetch(url, { headers: { accept: "application/json", "user-agent": "replay-study" } });
        if (res.status === 429) { await sleep(20_000); continue; }
        j = res.ok ? await res.json() : null;
        break;
      }
      await sleep(2500);
      const list = (j?.data?.attributes?.ohlcv_list || []).map(([t, o, h, l, c]) => ({ t, o, h, l, c })).filter((k) => k.t >= from).sort((a, b) => a.t - b.t);
      if (list.length >= 5) { fs.writeFileSync(f, JSON.stringify({ tf_ms: tf.ms, base: j?.meta?.base?.address ?? null, list })); break; }
    }
  }
}

const cmd = args[0];
if (cmd === "ages") await ages();
else if (cmd === "sql") sql(args[1], args[2], args[3]);
else if (cmd === "split") split(args[1]);
else if (cmd === "candles") await candles();
else { console.error("usage: ages | sql ticks|pool <batch> <size> | split <outDir> | candles  (--dir D)"); process.exit(2); }
