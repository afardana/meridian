// venues/dlmm-pro/own-opens.js — DLMM Pro positions the bot itself is opening and has not finished booking.
//
// One record per open, written before its transaction is sent and removed on every terminal outcome. The
// wallet's NFT listing can show such a position before it is booked, or after a send whose answer was lost:
// with the record it is never adopted as the operator's, also after a restart or a kill.
// A file in the data dir, written at once (fsync, rename), because state is written behind.
import fs from "node:fs";
import { dataPath } from "../../repo-root.js";
import { writeUserConfigAtomic } from "../../user-config-io.js"; // the generic atomic + fsync JSON write

const NAME = "pro-opens-pending.json";
const FILE = dataPath(NAME);
let _list = null, _broken = null, _told = false;
const _live = new Set(); // positions a running deploy of THIS process is working on

function load() {
  if (_list) return _list;
  try {
    const v = JSON.parse(fs.readFileSync(FILE, "utf8"));
    const usable = (o) => o?.position && o.pool && o.nft_mint && o.row?.position === o.position && o.row.amount_sol > 0 && Number.isFinite(o.at);
    if (!Array.isArray(v?.entries) || !v.entries.every(usable)) throw new Error("an entry lacks its fields");
    _list = v.entries;
    _broken = null;
  } catch (e) {
    if (e.code === "ENOENT") { _broken = null; return (_list = []); }
    _broken = `${NAME} ${e.code ? `cannot be read (${e.code})` : `is damaged (${e.message})`}`;
    return []; // read again at the next look, so a repair needs no restart
  }
  return _list;
}
/** Never over a file that could not be read. */
function save(next) {
  load();
  if (_broken) throw new Error(_broken);
  writeUserConfigAtomic(FILE, { entries: next });
  _list = next;
}

/** Why no new Pro position may be opened (the records cannot be read), or null. */
export function ownOpensProblem() { load(); if (!_broken) _told = false; return _broken; }
/** The problem once per time it appears (for the one message), else null. */
export function newOwnOpensProblem() { const p = ownOpensProblem(); if (!p || _told) return null; _told = true; return p; }

/** Before the send (again before each rebuilt one). `row`: the trackPosition fields. Throws when it cannot be written: then nothing may be sent. */
export function noteOwnOpen(position, row) {
  const old = ownOpenOf(position);
  const rec = { position, nft_mint: row.pro_fields.nft_mint, pool: row.pool, mint: row.base_mint ?? null, at: old?.at ?? Date.now(), state: "sending", row };
  save([...load().filter((o) => o.position !== position), rec]);
  _live.add(position);
}
/** The send is over without full proof. `facts`: what the proof needs; `blocks: false` = nothing suggests it landed. Never throws. */
export function ownOpenUnknown(position, facts = {}) {
  _live.delete(position);
  updateOwnOpen(position, { state: "unknown", ...facts });
}
/** Never throws: what cannot be written is settled again. */
export function updateOwnOpen(position, patch) {
  try { save(load().map((o) => (o.position === position ? { ...o, ...patch } : o))); } catch { /* the record stays as it was */ }
}
export function forgetOwnOpen(position) {
  _live.delete(position);
  if (load().some((o) => o.position === position)) try { save(load().filter((o) => o.position !== position)); } catch { /* settled and removed later */ }
}
/** The record; `state` is "sending" only while the deploy runs in this process. */
export function ownOpenOf(position) {
  const o = load().find((x) => x.position === position);
  return o ? { ...o, state: _live.has(position) ? "sending" : "unknown" } : null;
}
/** Records no running deploy owns. */
export const orphanOwnOpens = () => load().filter((o) => !_live.has(o.position));

/** An open into this pool or token that is not settled and may have landed, or null. */
export const unsettledOwnOpen = ({ pool, mint }) => orphanOwnOpens().find((o) => o.blocks !== false && (o.pool === pool || (mint && o.mint === mint))) ?? null;

/** Tests: forget the memory, as a new process would. */
export function _reloadOwnOpensForTests() { _list = null; _broken = null; _told = false; _live.clear(); }
