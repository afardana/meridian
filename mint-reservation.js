// mint-reservation.js — who is using a token balance of the wallet right now (2026-12-28). In memory.
//
// A run-up entry (runup-entry-deploy.js) buys a token and deposits it seconds later; an earlier
// position's exit swap sells the wallet's WHOLE balance of its token. Both check and claim in one
// synchronous step, so they never overlap:
//   - an entry does not start while a sale of the mint is running (it stays the SOL-only ladder);
//   - a sale that starts while an entry holds the mint waits for it (waitForMint, bounded).

const _reserved = new Map(), _selling = new Map(), _closing = new Map();
function hold(map, key) {
  map.set(key, (map.get(key) || 0) + 1);
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    const n = (map.get(key) || 1) - 1;
    if (n > 0) map.set(key, n); else map.delete(key);
  };
}
/** Keep every other sale off a mint until its tokens are deposited or sold back. → release() */
export const reserveMint = (mint) => hold(_reserved, String(mint));
export const isMintReserved = (mint) => _reserved.has(String(mint));
/** An exit / claim / dust sale of the mint is running. → end() */
export const beginMintSale = (mint) => hold(_selling, String(mint));
export const isMintBeingSold = (mint) => _selling.has(String(mint));

/** A close of a position in this token runs, its after-close swap included. → end() */
export const beginMintClose = (mint) => hold(_closing, String(mint));
export const isMintClosing = (mint) => _closing.has(String(mint));

export const MINT_WAIT_MS = 60_000;
/** Wait until no entry holds the mint, at most maxMs. → ms waited */
export async function waitForMint(mint, { maxMs = MINT_WAIT_MS, stepMs = 1000, sleep }) {
  let waited = 0;
  while (isMintReserved(mint) && waited < maxMs) { await sleep(stepMs); waited += stepMs; }
  return waited;
}
