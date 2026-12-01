// History archive — nothing the agent records is deleted (operator, 2026-09-26).
//
// The document stores keep a bounded hot window (their jsonb doc is re-serialised on
// every write, so it must stay small); items that leave the window are appended to the
// `history_archive` table instead of being dropped. Ordered, fire-and-forget,
// fail-soft: an archive failure is logged and never blocks the caller. Under the json
// backend (dev/tests) archiving is a no-op.
import { usePg, query } from "./pool.js";

let _chain = Promise.resolve();

function tsOf(item, tsField) {
  const raw = item && tsField ? item[tsField] : null;
  if (raw == null) return null;
  const d = new Date(raw);
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}

/**
 * Append items to history_archive.
 * @param {string} store   logical store name ("pool-snapshots", "decision-log", …)
 * @param {Array}  items   the items leaving the hot window
 * @param {object} [opts]  { key, tsField }
 */
export function archiveHistory(store, items, { key = null, tsField = "ts" } = {}) {
  if (!Array.isArray(items) || items.length === 0) return;
  if (!usePg()) return;
  const rows = items.filter((x) => x != null);
  _chain = _chain
    .then(async () => {
      for (let i = 0; i < rows.length; i += 200) {
        const batch = rows.slice(i, i + 200);
        const params = [];
        const tuples = batch.map((item, j) => {
          params.push(store, key, tsOf(item, tsField), JSON.stringify(item));
          const b = j * 4;
          return `($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4}::jsonb)`;
        });
        await query(`INSERT INTO history_archive (store, key, item_ts, item) VALUES ${tuples.join(", ")}`, params);
      }
    })
    .catch((e) => console.error(`[history-archive] ${store} append failed (items kept in memory only): ${e.message}`));
}

/**
 * Like archiveHistory, but the caller learns the outcome: resolves with the number of rows
 * appended once they are in the table, and REJECTS when the insert fails. For a caller that
 * removes the items from its hot window only after they are safely archived (pool-memory's
 * move of closed positions' snapshots, efficiency review P1 step 2). Ordered on the same chain
 * as archiveHistory. Under the json backend nothing can be archived: resolves 0 and the caller
 * must keep the items.
 */
export function archiveHistoryStrict(store, items, { key = null, tsField = "ts" } = {}, deps = {}) {
  const isPg = deps.usePg || usePg;
  const run = deps.query || query;
  if (!Array.isArray(items) || items.length === 0) return Promise.resolve(0);
  if (!isPg()) return Promise.resolve(0);
  const rows = items.filter((x) => x != null);
  const work = _chain.then(async () => {
    for (let i = 0; i < rows.length; i += 200) {
      const batch = rows.slice(i, i + 200);
      const params = [];
      const tuples = batch.map((item, j) => {
        params.push(store, key, tsOf(item, tsField), JSON.stringify(item));
        const b = j * 4;
        return "($" + (b + 1) + ", $" + (b + 2) + ", $" + (b + 3) + ", $" + (b + 4) + "::jsonb)";
      });
      await run("INSERT INTO history_archive (store, key, item_ts, item) VALUES " + tuples.join(", "), params);
    }
    return rows.length;
  });
  _chain = work.catch(() => {}); // the shared chain never rejects; the caller gets the outcome
  return work;
}

/**
 * Read archived items of one store, oldest first. pg only; [] under json.
 * `key`: one key; `keys`: a list of keys (an empty list reads nothing); neither: the whole store.
 * @returns {Promise<Array<{ key: string|null, item_ts: string|null, item: any }>>}
 */
export async function readHistoryArchive(store, { key = null, keys = null } = {}, deps = {}) {
  const isPg = deps.usePg || usePg;
  const run = deps.query || query;
  if (!isPg()) return [];
  const select = "SELECT key, item_ts, item FROM history_archive WHERE store = $1";
  const order = " ORDER BY item_ts NULLS FIRST, id";
  if (Array.isArray(keys)) {
    const list = [...new Set(keys.filter((k) => typeof k === "string" && k))];
    if (list.length === 0) return [];
    return (await run(select + " AND key = ANY($2::text[])" + order, [store, list])).rows;
  }
  const { rows } = key == null
    ? await run(select + order, [store])
    : await run(select + " AND key = $2" + order, [store, key]);
  return rows;
}

export function flushHistoryArchive() {
  return _chain;
}
