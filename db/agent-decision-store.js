/**
 * Storage of the position agent's journal (table agent_decisions, migration 011). Nothing on the
 * money path reads it. Built like db/post-close-store.js:
 *
 *   insert()   synchronous, never throws, never blocks: a bounded queue, written by a timer on one
 *              promise chain; every query carries query_timeout, so a hung one frees its client
 *   pg down or migration not run → the rows go to agent-decisions.jsonl under dataPath() instead, one
 *              log line per cause per 10 min
 *   json       the same JSONL file is the store
 */
import fs from "node:fs";
import { usePg, query as pgQuery } from "./pool.js";
import { dataPath } from "../repo-root.js";

export const DECISIONS_FILE = "agent-decisions.jsonl";
export const DECISION_COLS = Object.freeze(["decision_id", "position_address", "pool_address", "pair", "mode", "lane", "urgent", "trigger_kind", "episode", "look", "asked_at", "answered_at", "latency_ms", "provider", "model", "outcome", "action", "family", "minutes", "floor_pnl_pct", "clamped", "reason", "confidence", "accepted", "executed", "why_not", "pnl_pct_at_ask", "active_bin", "agent_seq", "context_hash", "context_chars", "context"]);
const NUMERIC = new Set(["latency_ms", "minutes", "floor_pnl_pct", "confidence", "pnl_pct_at_ask", "active_bin", "agent_seq", "context_chars", "look"]);
const INTEGER = new Set(["latency_ms", "active_bin", "agent_seq", "context_chars", "look"]);
const FLUSH_MS = 5_000;
const BATCH = 50;                       // rows per INSERT (32 columns each)
export const MAX_PENDING = 2_000;
export const WRITE_TIMEOUT_MS = 15_000;
const READ_TIMEOUT_MS = 5_000;
const ERROR_LOG_MS = 10 * 60_000;
const TAIL_BYTES = 2_000_000;           // how much of the JSONL file a read looks at

const cell = (col, v) => {
  if (v == null) return null;
  if (!NUMERIC.has(col)) return v;
  const n = Number(v);
  return Number.isFinite(n) ? (INTEGER.has(col) ? Math.round(n) : n) : null;
};
const bounded = (p, ms) => {
  let t;
  return Promise.race([p, new Promise((_, no) => { t = setTimeout(() => no(new Error(`no answer within ${ms} ms`)), ms); t.unref?.(); })]).finally(() => clearTimeout(t));
};
/** Journal row → the /why shape of the contract (§9). */
export const toWhyRow = (r) => ({
  at: r.asked_at instanceof Date ? r.asked_at.toISOString() : r.asked_at, action: r.action ?? null, family: r.family ?? null, reason: r.reason ?? null,
  valid: r.outcome === "answered", executed: r.executed === true, refused_why: r.why_not ?? null, pnl_shown_pct: r.pnl_pct_at_ask ?? null, model: r.model ?? null, latency_ms: r.latency_ms ?? null,
});

export function createAgentDecisionStore({ backend = usePg() ? "pg" : "json", query: rawQuery = pgQuery, file = null, log = () => {}, now = Date.now, maxPending = MAX_PENDING, writeTimeoutMs = WRITE_TIMEOUT_MS } = {}) {
  const query = (text, values, ms) => bounded(Promise.resolve().then(() => rawQuery({ text, values, query_timeout: ms })), ms + 1_000);
  const path = () => file ?? dataPath(DECISIONS_FILE);
  const loggedAt = new Map();
  const stats = { written: 0, to_file: 0, dropped: 0, failed_batches: 0 };
  let queue = [], writing = 0, chain = Promise.resolve(), timer = null, stopped = false;

  const warn = (cause, e) => {
    if (loggedAt.has(cause) && now() - loggedAt.get(cause) < ERROR_LOG_MS) return;
    loggedAt.set(cause, now());
    const hint = e?.code === "42P01" ? " — table absent, run npm run db:migrate" : "";
    try { log("position_agent", `[AGENT] journal ${cause} failed: ${String(e?.message || e).split("\n")[0].slice(0, 160)}${hint} (muted 10 min)`); } catch { /* never throw */ }
  };
  const toFile = (rows) => {
    try { fs.appendFileSync(path(), rows.map((r) => `${JSON.stringify(r)}\n`).join("")); stats.to_file += rows.length; } catch (e) { stats.dropped += rows.length; warn("file append", e); }
  };

  async function write(rows) {
    const params = [];
    const values = rows.map((r) => `(${DECISION_COLS.map((c) => `$${params.push(cell(c, r[c]))}`).join(",")})`);
    try {
      // A write that timed out may still land; its copy in the file has the same decision_id.
      await query(`INSERT INTO agent_decisions (${DECISION_COLS.join(",")}) VALUES ${values.join(",")} ON CONFLICT (decision_id) DO NOTHING`, params, writeTimeoutMs);
      stats.written += rows.length;
    } catch (e) { stats.failed_batches++; warn("insert", e); toFile(rows); }
  }
  function drain() {
    while (queue.length) {
      const batch = queue.splice(0, BATCH);
      writing += batch.length;
      chain = chain.then(() => write(batch)).catch((e) => warn("write", e)).finally(() => { writing -= batch.length; });
    }
    return chain;
  }

  /** Last lines of the JSONL file, newest first. */
  function fileRows() {
    let fd = null;
    try {
      fd = fs.openSync(path(), "r");
      const { size } = fs.fstatSync(fd);
      const len = Math.min(size, TAIL_BYTES);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      const lines = buf.toString("utf8").split("\n");
      if (len < size) lines.shift(); // cut in the middle
      const rows = [];
      for (const l of lines) { if (!l) continue; try { rows.push(JSON.parse(l)); } catch { /* torn line */ } }
      return rows.reverse();
    } catch { return []; } finally { if (fd != null) try { fs.closeSync(fd); } catch { /* closed */ } }
  }

  return {
    backend,
    insert(row) {
      try {
        if (!row?.decision_id || !row.position_address || !row.asked_at) return;
        const r = Object.fromEntries(DECISION_COLS.map((c) => [c, row[c] ?? null]));
        if (backend !== "pg") { toFile([r]); return; }
        if (queue.length + writing >= maxPending) { stats.dropped++; warn("queue", new Error(`${stats.dropped} row(s) dropped: ${queue.length + writing} waiting`)); return; }
        queue.push(r);
        if (!timer && !stopped) { timer = setInterval(drain, FLUSH_MS); timer.unref?.(); }
        if (queue.length >= BATCH) drain();
      } catch (e) { warn("insert call", e); }
    },
    /** Last answers about one position, newest first, in the /why shape. Never rejects; null = could not be read. */
    async recent(position, n = 3) {
      const limit = Math.min(50, Math.max(1, Math.floor(Number(n)) || 3));
      if (backend !== "pg") return fileRows().filter((r) => r.position_address === position && r.outcome === "answered").slice(0, limit).map(toWhyRow);
      try {
        const r = await query("SELECT asked_at, action, family, reason, outcome, executed, why_not, pnl_pct_at_ask, model, latency_ms FROM agent_decisions WHERE position_address = $1 AND outcome = 'answered' ORDER BY asked_at DESC LIMIT $2", [position, limit], READ_TIMEOUT_MS);
        return (r?.rows ?? []).map(toWhyRow);
      } catch (e) { warn("read", e); return null; }
    },
    /** Rows since `sinceIso`, oldest first, without the stored context (weekly table). Rejects on a failed read. */
    async since(sinceIso, { limit = 50_000 } = {}) {
      const cols = DECISION_COLS.filter((c) => c !== "context").join(",");
      if (backend !== "pg") return fileRows().filter((r) => r.asked_at >= sinceIso).reverse().map(({ context, ...r }) => r);
      return (await query(`SELECT ${cols} FROM agent_decisions WHERE asked_at >= $1::timestamptz ORDER BY asked_at LIMIT $2`, [sinceIso, limit], 60_000)).rows;
    },
    start() { stopped = false; },
    stop() { stopped = true; if (timer) clearInterval(timer); timer = null; },
    /** Everything queued is written (or in the file). Never rejects. */
    flush: () => (backend === "pg" ? drain().catch(() => {}) : Promise.resolve()),
    stats: () => ({ ...stats, pending: queue.length + writing }),
  };
}
