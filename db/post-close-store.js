// db/post-close-store.js — storage for the post-close pool tracker (post-close-track.js;
// CAPTURE ONLY — nothing on the money path reads it).
//
//   pg backend:   tables post_close_ticks / post_close_follows (migration 010). Writes go on an
//                 in-process queue drained by a timer on ONE chained promise (in order, never
//                 blocking the caller). A failing write (tables not migrated yet, DB down, a hung
//                 query past 15 s) drops that batch and logs once per 10 min per cause. The queue
//                 + writes in flight are bounded: beyond MAX_PENDING the oldest queued ticks are
//                 dropped (follow rows are kept).
//   json backend: two append-only JSONL files under dataPath() (post-close-ticks.jsonl,
//                 post-close-follows.jsonl — one line per new or changed follow; merged by
//                 position on read, followed_from = the earliest).
// No retention deletes (keep all history).
import fs from "node:fs";
import { usePg, query as pgQuery } from "./pool.js";
import { dataPath } from "../repo-root.js";

export const TICKS_FILE = "post-close-ticks.jsonl";
export const FOLLOWS_FILE = "post-close-follows.jsonl";
const FLUSH_MS = 5_000;
const BATCH_LIMIT = 50;
export const MAX_PENDING = 5_000;
export const WRITE_TIMEOUT_MS = 15_000;
export const EXIT_BIN_QUERY_TIMEOUT_MS = 5_000;
const ERROR_LOG_MS = 10 * 60_000;

export const TICK_COLS = ["pool_address", "at", "seen", "active_bin", "bin_step", "price", "tvl", "active_tvl", "volume_usd", "fee_usd", "volume_window_min", "volume_bucket_start", "market_cap", "holders", "sol_price_usd"];
const FOLLOW_KEY_FIELDS = ["pool_address", "closed_at", "close_reason", "close_source", "exit_bin", "followed_until"];

function withTimeout(promise, ms) {
  let timer = null;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error(`write timed out after ${ms} ms`), { code: "TIMEOUT" })), ms); if (typeof timer.unref === "function") timer.unref(); }),
  ]).finally(() => { if (timer) clearTimeout(timer); });
}

const fin = (v) => (v == null ? null : Number.isFinite(Number(v)) ? Number(v) : null);
const intOrNull = (v) => { const n = fin(v); return n == null ? null : Math.round(n); };
const followKey = (f) => JSON.stringify(FOLLOW_KEY_FIELDS.map((k) => f?.[k] ?? null));

export function createPostCloseStore({ backend = usePg() ? "pg" : "json", query: rawQuery = pgQuery, dir = null, log = () => {}, now = () => Date.now(), maxPending = MAX_PENDING, writeTimeoutMs = WRITE_TIMEOUT_MS } = {}) {
  // Every query goes out as ONE node-postgres query config object carrying query_timeout, so a
  // slow or hung query is failed by the client at the bound and pg-pool removes that client from
  // the shared pool (PG_POOL_MAX 5) instead of keeping it busy; db/pool.js passes the object
  // through unchanged (pool.query(config)). The outer withTimeout is a backstop for a fake / odd
  // query function. node-postgres 8.21 has no per-query statement_timeout (it is a connection
  // startup parameter only), so the bound is the client-side one.
  const query = (text, values, ms = writeTimeoutMs) =>
    withTimeout(Promise.resolve().then(() => rawQuery({ text, values, query_timeout: ms })), ms + 1_000);
  const errAt = new Map();
  const noteError = (cause, e) => {
    const t = now();
    if (errAt.has(cause) && t - errAt.get(cause) < ERROR_LOG_MS) return;
    errAt.set(cause, t);
    const missing = e?.code === "42P01" ? " — tables absent, run npm run db:migrate (capture dropped until then)" : "";
    try { log("post_close_track", `[POST_CLOSE_TRACK] store ${cause} failed: ${String(e?.message || e).split("\n")[0]}${missing} (muted 10 min)`); } catch { /* never throw */ }
  };
  const file = (name) => (dir ? `${dir}/${name}` : dataPath(name));
  const stats = { ticks: 0, follows: 0, dropped: 0, failedBatches: 0 };

  // ── json ──
  const appendLine = (name, obj) => {
    try { fs.appendFileSync(file(name), JSON.stringify(obj) + "\n"); return true; } catch (e) { noteError(`append ${name}`, e); return false; }
  };
  let jsonFollowKeys = null; // position → key of the last line written (seeded from the file once)
  const jsonFollowSeen = () => {
    if (jsonFollowKeys) return jsonFollowKeys;
    jsonFollowKeys = new Map();
    for (const f of readJsonFollows(file(FOLLOWS_FILE))) jsonFollowKeys.set(f.position_address, followKey(f));
    return jsonFollowKeys;
  };

  // ── pg queue ──
  let queue = [];
  let inChain = 0;
  let chain = Promise.resolve();
  let timer = null;
  const ensureTimer = () => {
    if (timer) return;
    timer = setInterval(() => { drain(); }, FLUSH_MS);
    if (typeof timer.unref === "function") timer.unref();
  };
  const push = (op) => {
    queue.push(op);
    let over = queue.length + inChain - maxPending;
    if (over > 0) {
      const kept = [];
      for (const q of queue) { if (over > 0 && q.kind === "tick") { over--; stats.dropped++; continue; } kept.push(q); }
      queue = kept;
      noteError("backlog", new Error(`${stats.dropped} row(s) dropped so far: ${queue.length + inChain} writes pending (cap ${maxPending})`));
    }
    ensureTimer();
    if (queue.length >= BATCH_LIMIT) drain();
  };
  async function runBatch(batch) {
    const ticks = batch.filter((o) => o.kind === "tick").map((o) => o.row);
    const follows = batch.filter((o) => o.kind === "follow").map((o) => o.row);
    if (ticks.length) {
      const params = [];
      const values = ticks.map((t, i) => {
        const base = i * TICK_COLS.length;
        params.push(t.pool_address, t.at, t.seen !== false, intOrNull(t.active_bin), intOrNull(t.bin_step), fin(t.price), fin(t.tvl), fin(t.active_tvl), fin(t.volume_usd), fin(t.fee_usd), fin(t.volume_window_min), t.volume_bucket_start ?? null, fin(t.market_cap), intOrNull(t.holders), fin(t.sol_price_usd));
        return `(${TICK_COLS.map((_, j) => `$${base + j + 1}`).join(",")})`;
      });
      try { await query(`INSERT INTO post_close_ticks (${TICK_COLS.join(",")}) VALUES ${values.join(",")}`, params); stats.ticks += ticks.length; }
      catch (e) { stats.failedBatches++; noteError("row insert", e); }
    }
    for (const f of follows) {
      try {
        await query(
          "INSERT INTO post_close_follows (position_address, pool_address, pool_name, closed_at, close_reason, close_source, exit_bin, followed_from, followed_until) " +
          "VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (position_address) DO UPDATE SET " +
          "pool_address = EXCLUDED.pool_address, pool_name = COALESCE(EXCLUDED.pool_name, post_close_follows.pool_name), " +
          "closed_at = EXCLUDED.closed_at, close_reason = COALESCE(EXCLUDED.close_reason, post_close_follows.close_reason), " +
          "close_source = COALESCE(EXCLUDED.close_source, post_close_follows.close_source), exit_bin = COALESCE(EXCLUDED.exit_bin, post_close_follows.exit_bin), " +
          "followed_from = LEAST(post_close_follows.followed_from, EXCLUDED.followed_from), followed_until = EXCLUDED.followed_until, updated_at = now()",
          [f.position_address, f.pool_address, f.pool_name ?? null, f.closed_at, f.close_reason ?? null, f.close_source ?? null, intOrNull(f.exit_bin), f.followed_from, f.followed_until],
        );
        stats.follows++;
      } catch (e) { stats.failedBatches++; noteError("follow upsert", e); }
    }
  }
  function drain() {
    if (!queue.length) return chain;
    const batch = queue; queue = [];
    inChain += batch.length;
    chain = chain.then(() => runBatch(batch)).catch((e) => noteError("flush", e)).finally(() => { inChain -= batch.length; });
    return chain;
  }

  const safe = (fn) => (...a) => { try { return fn(...a); } catch (e) { noteError("call", e); return undefined; } };

  return {
    backend,
    insertTick: safe((row) => {
      if (!row?.pool_address || !row?.at) return;
      if (backend === "pg") push({ kind: "tick", row });
      else if (appendLine(TICKS_FILE, row)) stats.ticks++;
    }),
    upsertFollow: safe((row) => {
      if (!row?.position_address || !row?.pool_address || !row?.closed_at) return;
      if (backend === "pg") { push({ kind: "follow", row }); return; }
      const seen = jsonFollowSeen();
      const key = followKey(row);
      if (seen.get(row.position_address) === key) return; // a restart: nothing new for this position
      if (appendLine(FOLLOWS_FILE, row)) { seen.set(row.position_address, key); stats.follows++; }
    }),
    /**
     * The position's last poller bin at or before the close (price_ticks, −15 min … +1 min), for
     * the follow row. pg only (null under json); bounded with query_timeout (5 s). Never throws.
     */
    async readExitBin(position, closedAtMs, { timeoutMs = EXIT_BIN_QUERY_TIMEOUT_MS } = {}) {
      if (backend !== "pg" || !position || !Number.isFinite(closedAtMs)) return null;
      try {
        const r = await query(
          "SELECT active_bin FROM price_ticks WHERE position_address = $1 AND pnl_pct IS NOT NULL AND active_bin IS NOT NULL " +
          "AND ts >= $2::timestamptz AND ts <= $3::timestamptz ORDER BY ts DESC LIMIT 1",
          [position, new Date(closedAtMs - 15 * 60_000).toISOString(), new Date(closedAtMs + 60_000).toISOString()],
          timeoutMs,
        );
        const b = Number(r?.rows?.[0]?.active_bin);
        return r?.rows?.length && Number.isFinite(b) ? b : null;
      } catch (e) { noteError("exit bin read", e); return null; }
    },
    /** Drain everything queued (shutdown / tests). Never rejects. */
    flush() { if (backend !== "pg") return Promise.resolve(); return drain().catch(() => {}); },
    stop() { if (timer) clearInterval(timer); timer = null; },
    stats: () => ({ ...stats, pending: queue.length + inChain }),
    _queueLength: () => queue.length,
    _pending: () => queue.length + inChain,
  };
}

/** JSONL follow lines merged by position: the last line's fields, followed_from = the earliest. */
export function readJsonFollows(path) {
  let text = "";
  try { text = fs.readFileSync(path, "utf8"); } catch { return []; }
  const byPos = new Map();
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    if (!o?.position_address) continue;
    const prev = byPos.get(o.position_address);
    if (!prev) { byPos.set(o.position_address, o); continue; }
    const from = [prev.followed_from, o.followed_from].filter(Boolean).sort()[0] ?? null;
    byPos.set(o.position_address, { ...prev, ...o, exit_bin: o.exit_bin ?? prev.exit_bin ?? null, followed_from: from });
  }
  return [...byPos.values()];
}
export function readJsonTicks(path) {
  let text = "";
  try { text = fs.readFileSync(path, "utf8"); } catch { return []; }
  const out = [];
  for (const line of text.split("\n")) { if (!line.trim()) continue; try { out.push(JSON.parse(line)); } catch { /* skip */ } }
  return out;
}
