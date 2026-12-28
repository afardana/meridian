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
let _list = null, _broken = null, _told = false;
const _live = new Set(); // records a running entry of THIS process owns
const _settling = new Set(); // records a resolver pass is working on right now

function load() {
  if (_list) return _list;
  let text = null;
  try { text = fs.readFileSync(FILE, "utf8"); } catch (e) {
    if (e.code !== "ENOENT") { _broken = `${path.basename(FILE)} cannot be read (${e.code || e.message})`; return []; }
  }
  if (text == null) { _broken = null; return (_list = []); }
  try {
    const v = JSON.parse(text);
    if (!Array.isArray(v?.entries)) throw new Error("no entries list");
    const usable = (e) => e?.id && e.mint && e.pool && e.purchase && /^\d+$/.test(e.pre_raw) && (!e.buy || /^\d+$/.test(e.buy.raw)) && (!e.deposit || e.deposit.position);
    if (!v.entries.every(usable)) throw new Error("an entry lacks its fields");
    _broken = null;
    return (_list = v.entries);
  } catch (e) { _broken = `${path.basename(FILE)} is damaged (${e.message})`; keepAside(text); return []; }
}
/** A damaged file stays where it is (that is what blocks) and a copy is kept, once per content. */
function keepAside(text) {
  try {
    const dir = path.dirname(FILE), head = `${path.basename(FILE)}.corrupt-`;
    if (fs.readdirSync(dir).some((f) => f.startsWith(head) && fs.readFileSync(path.join(dir, f), "utf8") === text)) return;
    fs.writeFileSync(path.join(dir, `${head}${Date.now()}`), text, { mode: 0o600 });
  } catch { /* the original is still there */ }
}
/** Never over a file that could not be read. */
function save() {
  if (!_list) throw new Error(_broken || `${path.basename(FILE)} is not loaded`);
  writeUserConfigAtomic(FILE, { entries: _list });
}

/** Why no new purchase may start (the file is unreadable), or null. */
export function pendingProblem() { load(); if (!_broken) _told = false; return _broken; }
/** The problem, once per time it appears (for the one Telegram line), else null. */
export function newPendingProblem() { const p = pendingProblem(); if (!p || _told) return null; _told = true; return p; }
/** Unsettled records; `{ orphans: true }` = only those no running entry owns. */
export function pendingEntries({ orphans = false } = {}) { return load().filter((e) => !orphans || !_live.has(e.id)); }
/**
 * Does the record forbid any deploy into its token? Yes while a purchase or a deposit is not proven
 * either way (a position may exist). Tokens that only wait to be sold back do not.
 */
export const isOpenOutcome = (e) => !e.buy || !!e.recheck_at || !!(e.deposit && !e.deposit.not_landed);
export const isSettling = (id) => _settling.has(id);
/**
 * The operator's way out of a record that cannot be settled (/runup clear). → the removed record | null.
 * Not while a resolver pass works on it: that pass may be about to sell or track.
 */
export function clearPending(id) {
  if (isSettling(id)) return null;
  const rec = pendingEntries({ orphans: true }).find((e) => e.id === id);
  if (!rec) return null;
  handle(rec).close();
  return rec;
}
export const hasPendingMint = (mint) => pendingEntries().some((e) => e.mint === String(mint));

function handle(rec) {
  return {
    rec,
    exists: () => load().includes(rec),
    /** A resolver pass takes the record. → leave() */
    enter() { _settling.add(rec.id); return () => _settling.delete(rec.id); },
    /** Merge and write. Throws when it cannot be written or the record is gone (before a send: then nothing is sent). */
    update(patch) { if (!load().includes(rec)) throw new Error(_broken || "the record is gone"); Object.assign(rec, patch); save(); },
    close() { _live.delete(rec.id); load(); if (_list) _list = _list.filter((e) => e.id !== rec.id); save(); },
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
export function _reloadPendingForTests() { _list = null; _broken = null; _told = false; _live.clear(); _settling.clear(); }
