// runup-pending.js — run-up entries whose purchase is not settled yet (2026-12-28).
//
// One record per purchase, written BEFORE it is signed and removed on every terminal outcome, so a
// killed process leaves a trace the next start resolves (runup-entry-deploy.js resolvePending).
//
// A file under the data dir, not a state_meta singleton: state_meta is written behind (a mutation is
// lost when the process is killed before its async flush), and that is exactly the moment this record
// is for. This write is synchronous, fsynced and renamed over the old file, between signing and sending.

import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { dataPath } from "./repo-root.js";
import { writeUserConfigAtomic } from "./user-config-io.js"; // the generic atomic + fsync JSON write

const FILE = dataPath("runup-pending.json");
let _list = null, _broken = null;
const _live = new Set(); // records a running entry of THIS process owns

function load() {
  if (_list) return _list;
  let text = null;
  try { text = fs.readFileSync(FILE, "utf8"); } catch (e) {
    if (e.code !== "ENOENT") { _broken = `${path.basename(FILE)} cannot be read (${e.code || e.message})`; return []; }
  }
  if (text == null) return (_list = []);
  try {
    const v = JSON.parse(text);
    if (!Array.isArray(v?.entries)) throw new Error("no entries list");
    _broken = null;
    return (_list = v.entries.filter((e) => e && typeof e === "object" && e.id));
  } catch (e) { _broken = `${path.basename(FILE)} is damaged (${e.message})`; return []; }
}
const save = () => writeUserConfigAtomic(FILE, { entries: _list });

/** Why no new purchase may start (the file is unreadable), or null. */
export function pendingProblem() { load(); return _broken; }
/** Unsettled records; `{ orphans: true }` = only those no running entry owns. */
export function pendingEntries({ orphans = false } = {}) { return load().filter((e) => !orphans || !_live.has(e.id)); }
export const hasPendingMint = (mint) => pendingEntries().some((e) => e.mint === String(mint));

function handle(rec) {
  return {
    rec,
    /** Merge and write. Throws when it cannot be written (before a send: then nothing is sent). */
    update(patch) { Object.assign(rec, patch); save(); },
    close() { _list = load().filter((e) => e.id !== rec.id); _live.delete(rec.id); save(); },
    /** The entry returned: whatever is still open is an orphan from now on. */
    release() { _live.delete(rec.id); },
  };
}
export function openPending(fields) {
  if (pendingProblem()) throw new Error(_broken);
  const rec = { id: randomBytes(6).toString("hex"), at: new Date().toISOString(), ...fields };
  load().push(rec);
  try { save(); } catch (e) { _list = _list.filter((x) => x !== rec); throw e; }
  _live.add(rec.id);
  return handle(rec);
}
export const pendingHandle = (rec) => handle(rec);
/** Tests: forget the memory, as a new process would. */
export function _reloadPendingForTests() { _list = null; _broken = null; _live.clear(); }
