// venues/dlmm-pro/close.js — the order of a Pro close: build from the chain, send, build again.
// Everything that touches the network is handed in (tools/dlmm.js), so the flow is tested alone.

const MAX_REBUILDS = 3;

/** The program error number of a failed send, or null. Such a transaction did not change anything. */
export function customErrorOf(error) {
  const text = String(error?.message ?? error ?? "");
  const hex = text.match(/custom program error: 0x([0-9a-f]+)/i);
  if (hex) return parseInt(hex[1], 16);
  const dec = text.match(/"?Custom"?\s*:\s*(\d+)/);
  return dec ? Number(dec[1]) : null;
}

/** What a build refused, as an error. `chain_blocked`: trying again at once cannot help. */
export function proRefusalError(r) {
  const e = new Error(`DLMM Pro: ${r.reason}`);
  e.code = r.code;
  e.chain_blocked = r.emptied === true || ["blocked", "locked", "not_owner", "unknown_layout", "wrong_owner"].includes(r.code);
  return e;
}

// Over all parts: what there was at the start less what the last part leaves behind.
const takenOut = (first, built) => ({
  x: first.amount_x - (built.expected.amount_x - built.withdraws.x),
  y: first.amount_y - (built.expected.amount_y - built.withdraws.y),
  fees: built.withdraws.fees,
});

/**
 * Close one position. `build({ minContextSlot })` = buildProClose bound to the position;
 * `send(tx, rebuild)` sends one transaction and returns when it is confirmed (throws otherwise);
 * it calls `rebuild()` before each repeat of its own: a fresh transaction, or null when the account
 * is gone. So nothing is ever sent twice as it was, and no part acts on ranges that are gone.
 * `seenSlot`: the newest slot the account was seen at; "gone" counts only at or after it, twice.
 *
 * A send the program refused changed nothing: it is built and sent again, at most three times. Any
 * other failure is thrown.
 * → { already_closed, expected, left_open }. expected = the position as first read (null when it was
 *   gone); left_open = { why, withdraws } when only the free liquidity could be taken out.
 */
export async function runProClose({ build, send, seenSlot = null, onPartial = () => {}, stopped = () => false, log = () => {} }) {
  let rebuilds = 0, landed = 0, expected = null;
  const fresh = async () => {
    const b = await build({});
    if (b.ok || b.code !== "gone") return b;
    const again = await build({ minContextSlot: Math.max(seenSlot ?? 0, b.slot ?? 0) || null }); // a node behind that slot refuses
    if (!again.ok && again.code === "gone") return again;
    throw new Error("the chain nodes disagree whether the position still exists");
  };
  for (;;) {
    if (landed > 0 && stopped()) throw new Error("close not continued");
    let built = await fresh();
    if (!built.ok) {
      if (built.code === "gone") return { already_closed: landed === 0, expected, left_open: null };
      throw proRefusalError(built);
    }
    expected ??= built.expected;
    let gone = false;
    try {
      await send(built.transactions[0].transaction, async () => {
        const again = await fresh();
        if (!again.ok && again.code !== "gone") throw proRefusalError(again);
        if (again.ok) built = again; else gone = true;
        return gone ? null : again.transactions[0].transaction;
      });
    } catch (e) {
      if (customErrorOf(e) === null || rebuilds >= MAX_REBUILDS) throw e;
      rebuilds++;
      log(`the program refused the close (${e.message}) — building it again (${rebuilds}/${MAX_REBUILDS})`);
      continue;
    }
    if (gone) return { already_closed: false, expected, left_open: null };
    landed++;
    if (built.remaining === 1) return { already_closed: false, expected, left_open: built.partial ? { why: built.why, withdraws: takenOut(expected, built) } : null };
    onPartial(landed, landed + built.remaining - 1);
  }
}

/** Base tokens the close pays out (whole tokens), after a Token-2022 transfer fee; null when unknown. */
export function expectedBaseOf(item) {
  if (!item) return null;
  return { tokens: (item.amount_x + item.fee_x) * (1 - (item.transfer_fee_bps_x || 0) / 10_000), source: "position_account" };
}
