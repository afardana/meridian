// venues/dlmm-pro/own-opens.js — Pro positions the bot itself is opening. The wallet's NFT listing can show
// one before its deploy has been booked (or after a send whose outcome nobody could read): it must not be
// adopted as the operator's. Leaf, in memory: after a restart such a position is adopted, as on DLMM.
const KEEP = 50;
const _open = new Map(); // position → { state: "sending" | "unknown", row, at }

/** row: the trackPosition fields of the deploy. Called before anything is sent. */
export function noteOwnOpen(position, row) {
  _open.set(position, { state: "sending", row, at: Date.now() });
  if (_open.size > KEEP) _open.delete(_open.keys().next().value);
}
/** The send ended without full proof. blocks: nothing else may be opened in this token until it is clear. */
export function ownOpenUnknown(position, { blocks = true } = {}) { const o = _open.get(position); if (o) Object.assign(o, { state: "unknown", blocks }); }
export const forgetOwnOpen = (position) => { _open.delete(position); };
export const ownOpenOf = (position) => _open.get(position) ?? null;

/** An open of this pool or token whose outcome is not known and may still show up, or null. */
export const BLOCK_MS = 10 * 60_000;
export function unsettledOwnOpen({ pool, mint }, now = Date.now()) {
  for (const [position, o] of _open) if (o.state === "unknown" && o.blocks && now - o.at < BLOCK_MS && (o.row.pool === pool || (mint && o.row.base_mint === mint))) return { position, at: o.at };
  return null;
}
export const _ownOpensForTests = () => [..._open.keys()];
