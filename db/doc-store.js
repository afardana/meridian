/**
 * Shared single-document store used by the non-state JSON stores.
 *
 * Same cache + ordered write-through model as state.js, factored out so each
 * store module keeps its existing synchronous load()/save() API while gaining a
 * Postgres backend. Backend is chosen by PERSIST_BACKEND (db/pool.js usePg()):
 *   • json — the legacy atomic file write (behaviour unchanged)
 *   • pg   — one jsonb row in kv_store keyed by the store name
 *
 * For the json backend get() lazily loads, so scripts/CLI that touch a store
 * need no init. For the pg backend the cache must be primed first — call
 * initAllDocStores() once at process startup (wired into index.js boot).
 *
 * pg writes keep only the LATEST pending value (2026-12-01, efficiency review P1). A set()
 * used to serialise the whole document at once and chain one upsert per call, so k calls in a
 * burst held k full JSON strings and wrote the document k times (pool-memory: 38 MB, once per
 * open position per management cycle). Now a set() that finds a write already queued does
 * nothing more: the queued write serialises the cache when it STARTS, so it carries every
 * change made up to that moment. At most one write is in flight and one is queued. The last
 * value set is always written; intermediate values that were never the cache at a write start
 * are not, which is all a whole-document upsert ever preserved anyway.
 */

import fs from "fs";
import { usePg, query } from "./pool.js";

const _stores = [];

/**
 * @param {string} name   stable key (e.g. "lessons"); used as the kv_store key
 * @param {string} file   absolute path to the legacy JSON file
 * @param {() => any} emptyValue factory returning the default document
 * @param {{ usePg?: () => boolean, query?: (text: string, params: any[]) => Promise<any> }} [deps]
 *        backend overrides (tests)
 */
export function makeDocStore(name, file, emptyValue, deps = {}) {
  const isPg = deps.usePg || usePg;
  const run = deps.query || query;
  let cache = null;
  let writeChain = Promise.resolve();
  let writeQueued = false; // a pg write is chained and has not started serialising yet
  const counters = { sets: 0, writes: 0, coalesced: 0, bytes: 0, failures: 0 };
  const tmpFile = `${file}.tmp`;

  function readFile() {
    if (!fs.existsSync(file)) return emptyValue();
    try {
      return JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      return emptyValue();
    }
  }

  async function init() {
    if (isPg()) {
      const { rows } = await run("SELECT doc FROM kv_store WHERE key = $1", [name]);
      cache = rows[0]?.doc ?? emptyValue();
    } else {
      cache = readFile();
    }
    return cache;
  }

  function get() {
    if (cache) return cache;
    if (isPg()) {
      throw new Error(`doc store "${name}" not initialised — call initAllDocStores() at startup (pg backend).`);
    }
    cache = readFile();
    return cache;
  }

  function persist() {
    if (isPg()) {
      if (writeQueued) { counters.coalesced++; return; }
      writeQueued = true;
      writeChain = writeChain
        .then(() => {
          writeQueued = false; // from here on a new set() queues the next write
          const snapshot = JSON.stringify(cache);
          counters.writes++;
          counters.bytes += snapshot.length;
          return run(
            "INSERT INTO kv_store (key, doc, updated_at) VALUES ($1, $2::jsonb, now()) " +
              "ON CONFLICT (key) DO UPDATE SET doc = EXCLUDED.doc, updated_at = now()",
            [name, snapshot]
          );
        })
        .catch((err) => {
          // writeQueued is NOT touched here: this write cleared it when it started, and if it
          // is true now it belongs to a follow-up write that is already chained behind us.
          counters.failures++;
          console.error(`[db] failed to persist kv_store "${name}":`, err.message);
        });
    } else {
      // Atomic file write (temp + rename).
      const json = JSON.stringify(cache, null, 2);
      const dir = file.substring(0, file.lastIndexOf("/"));
      if (dir && !fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(tmpFile, json);
      fs.renameSync(tmpFile, file);
      counters.writes++;
      counters.bytes += json.length;
    }
  }

  // Under pg a store that was never read must not be written: the stored document would be replaced by
  // whatever default its caller fell back to (signal-weights, 2026-12-29).
  function assertRead(action) {
    if (isPg() && !cache) throw new Error(`doc store "${name}" not initialised — ${action} refused, the stored document was never read (pg backend).`);
  }

  function set(value) {
    assertRead("write");
    cache = value;
    counters.sets++;
    persist();
  }

  /**
   * Replace the cached document WITHOUT writing it. For a caller that batches several changes
   * and persists once with set() (pool-memory's management-cycle batch). Readers see the staged
   * value at once; durability waits for the caller's set().
   */
  function stage(value) {
    assertRead("change");
    cache = value;
  }

  function flush() {
    return writeChain;
  }

  /** Counters since process start: set() calls, writes started, set() calls absorbed by a queued write, JSON characters written, failed writes. */
  function stats() {
    return { ...counters };
  }

  const store = { name, init, get, set, stage, flush, stats };
  _stores.push(store);
  return store;
}

/** Initialise every registered doc store. Await once at startup for the pg backend. */
export async function initAllDocStores() {
  for (const s of _stores) await s.init();
}

const _preFlushHooks = [];

/**
 * Register a function that flushAllDocStores() runs first — for a module that holds changes
 * back from its store (pool-memory's save batch) and must hand them over before a shutdown
 * flush. A hook that throws is ignored.
 */
export function registerDocStorePreFlush(fn) {
  if (typeof fn === "function") _preFlushHooks.push(fn);
}

/** Drain pending async writes across all doc stores. Call before process exit. */
export async function flushAllDocStores() {
  for (const hook of _preFlushHooks) {
    try { hook(); } catch { /* a failed hook must not stop the flush of the other stores */ }
  }
  await Promise.all(_stores.map((s) => s.flush()));
}

/** Per-store write counters ({ name: { sets, writes, coalesced, bytes, failures } }). */
export function docStoreStats() {
  return Object.fromEntries(_stores.map((s) => [s.name, s.stats()]));
}
