// venues/dlmm-pro/open.js — the bot opens a DLMM Pro position: which pool the chain allows, which range,
// and the order build → send → build again. Everything that touches the network is handed in
// (tools/dlmm.js deployProPosition), so the flow is tested alone.
//
// What such a position is: ONE range of even liquidity, SOL only, under the price. Even LIQUIDITY is not even
// SOL: per 1 % of price the range holds SOL in proportion to the square root of the price, so over 69 % steps
// the top holds about 1.4 times what the bottom holds (a DLMM spot ladder holds the same in every bin). Fees
// are not added to the range as it earns; they wait to be claimed.
import { PublicKey } from "@solana/web3.js";
import { TOKEN_2022_PROGRAM_ID, unpackMint, getTransferHook } from "@solana/spl-token";
import { loadProSdk, toRequest } from "./sdk.js";
import { loadProPool, CIRCUIT_BREAKER } from "./read.js";
import { PRO_MAX_PRICE_STEP_PCT, priceStepPct } from "./screen.js";
import { customErrorOf } from "./close.js";
import { proSteps } from "./rows.js";

const SOL = "So11111111111111111111111111111111111111112";
const TICKS_PER_STEP = Math.log(1.01) / Math.log(1.0001);

/**
 * What an open takes from the wallet beside the deposit: ◎0.0030 by simulation on mainnet (2027-01-01), and ◎0.0005
 * for each tick array it creates (at most two). Position, NFT and ticks come back on close, a tick array does not.
 * The balance check asks for three times that.
 */
export const PRO_OPEN_RENT_SOL = 0.01;
export const TICK_ARRAY_RENT_SOL = 0.0005;

/**
 * Ticks of a SOL-only range `binsBelow` steps of 1 % deep. It ends at the highest usable tick at or under the
 * price. The lower end is rounded DOWN to a usable tick, so the range is never narrower than asked and at
 * most one tick spacing wider.
 */
export function proOpenRange({ tick, tickSpacing, binsBelow }) {
  const floor = (t) => Math.floor(t / tickSpacing) * tickSpacing;
  const upper = floor(tick);
  return { lower_tick: floor(upper - binsBelow * TICKS_PER_STEP), upper_tick: upper };
}
/** Steps of 1 % down to `pct` percent under the price. */
export const stepsForDownside = (pct) => Math.ceil(-Math.log(1 - pct / 100) / Math.log(1.01) - 1e-9);

function hookProgram(mint, raw) {
  if (raw?.owner !== TOKEN_2022_PROGRAM_ID.toBase58()) return null;
  const hook = getTransferHook(unpackMint(new PublicKey(mint), { data: Buffer.from(raw.data[0], "base64"), owner: TOKEN_2022_PROGRAM_ID }, TOKEN_2022_PROGRAM_ID));
  return hook && !hook.programId.equals(PublicKey.default) ? hook.programId.toBase58() : null;
}

/**
 * The pool as the chain has it. → { ok: true, base_mint, tick, tick_spacing, sqrt_price, price, decimals_x,
 * decimals_y, base_fee_pct, slot } | { ok: false, reason } (the pool is not one to open in) |
 * { ok: false, unreadable: true, reason }. Throws on a failed request.
 * A pool whose WITHDRAWALS are not open is refused too: the money could not come out again.
 */
export async function readProOpenState({ rpc, pool, owner = null }) {
  const { pro } = await loadProSdk();
  const loaded = await loadProPool({ request: toRequest(rpc), pool, owner });
  if (loaded.problem) return { ok: false, unreadable: true, reason: `the pool could not be read (${loaded.problem})` };
  const { info, side, accounts } = loaded;
  const no = (reason) => ({ ok: false, reason: `DLMM Pro: ${reason}`, base_mint: info.token_x_mint });
  if (info.token_y_mint !== SOL) return no("token Y of this pool is not SOL");
  const shut = side.gates.open ?? side.gates.close ?? side.gates.claim;
  if (shut) return no(shut);
  const breaker = accounts.get(CIRCUIT_BREAKER);
  const disabled = breaker?.owner === pro.DLMM_PRO_PROGRAM_ADDRESS ? pro.getCircuitBreakerDecoder().decode(Buffer.from(breaker.data[0], "base64")) : null;
  if (disabled && !pro.isActionEnabled(disabled, pro.ActionGroup.Swap)) return no("Meteora's circuit breaker has switched off swaps");
  if (side.pool.poolStatus & (1 << pro.PoolStatus.Swap)) return no("the pool has swaps switched off");
  const fee = side.pool.feeConfig.baseFee;
  if (fee.baseFeeMode !== pro.BaseFeeMode.Fixed) return no("the base fee follows a schedule");
  const step = priceStepPct(info.tick_spacing);
  if (step > PRO_MAX_PRICE_STEP_PCT) return no(`price step ${step.toFixed(2)} % > ${PRO_MAX_PRICE_STEP_PCT} %`);
  const hook = hookProgram(info.token_x_mint, accounts.get(info.token_x_mint));
  if (hook) return no("the token runs a transfer hook");
  return {
    ok: true, base_mint: info.token_x_mint, tick: info.tick_current, tick_spacing: info.tick_spacing, sqrt_price: info.sqrt_price, price: info.price,
    decimals_x: info.decimals_x, decimals_y: info.decimals_y, slot: info.slot,
    base_fee_pct: Number((Number(Buffer.from(fee.data).readBigUInt64LE(0)) / Number(pro.FEE_DENOMINATOR) * 100).toFixed(4)),
  };
}

/** Stamps of the deploy check that go to the tracked row as they are (the arguments of deployPosition). */
export const PRO_ROW_FIELDS = [
  "pool_name", "fee_tvl_ratio", "organic_score", "entry_mcap", "entry_tvl", "entry_volume", "entry_holders", "base_token_created_at", "base_token_created_source",
  "lazy", "entry_price_change_pct", "entry_price_change_24h_pct", "pump_gate_would_skip", "entry_fee_edge", "fee_edge_gate_would_skip", "prev_close_pct", "prev_close_gap_min",
  "reentry_gate_would_skip", "post_stop_block_until", "post_stop_gate_would_skip", "first_entry", "first_entry_strict", "organic_score_exact_75", "top_source",
  "entry_pool_age_h", "entry_runup_from_low_pct", "entry_off_high_pct", "entry_vs_first_open_pct", "lane",
];

/** Range and price in 1 % steps, exactly as the reads of the open position will show them (rows.js). */
export function openSteps({ lower_tick, upper_tick, sqrt_price, side = "above" }) {
  const v = proSteps({ ranges: [{ liquidity: "1", lower_tick, upper_tick }], sqrt_price, side });
  return { min: v.lower_bin, max: v.upper_bin, active: v.active_bin };
}

const MAX_TRIES = 3;
/** The program's "exceeded slippage tolerance": the price is outside the band, or inside the range. */
export const PRICE_ERROR = 6019;
const moved = (r) => r.code === "needs_token_x" || (r.code === "simulation_failed" && r.custom === PRICE_ERROR);
const refused = (r) => Object.assign(new Error(`DLMM Pro: ${r.reason}`), { code: moved(r) ? "price_moved" : r.code });

/**
 * Open one position. `state()` = readProOpenState; `build({ lower_tick, upper_tick, reference_sqrt_price })` =
 * buildProOpen bound to wallet, pool, amount, price band and ONE NFT keypair: whatever is sent again can
 * create that position only once. `send(tx, rebuild)` sends and returns when it is confirmed; before a repeat
 * of its own it calls rebuild(), which gives a fresh transaction, or null when the position exists by now.
 * `exists()`: does the position account exist (null = not known)?
 *
 * The price may move: the range follows it at every build, but never further than the price band around the
 * price of the FIRST read. A price that fell into the range (the deposit would need the token) and a send the
 * program refused are built again, at most twice.
 * → { sent, built }. Throws the last error with `.code` ("price_moved" = the band), `.unsent` (nothing was ever
 * sent) and, when something was, `.open` = { signatures, complete, never_sent, last_valid_block_height, built } for the proof.
 */
export async function runProOpen({ state, build, send, exists, first = null, log = () => {} }) {
  let reference = null, built = null, tx = null, complete = true, neverSent = true;
  const signatures = new Set();
  const fresh = async () => {
    for (let n = 1; ; n++) {
      const s = first ?? await state();
      first = null;
      if (!s.ok) throw Object.assign(new Error(s.reason), { code: "blocked" });
      reference ??= s.sqrt_price;
      const b = await build({ ...s, reference_sqrt_price: reference });
      if (b.ok) { built = b; tx = b.transactions[0].transaction; return tx; }
      if (!moved(b) || n >= MAX_TRIES) throw refused(b);
      log(`${b.reason} — reading the price again (${n}/${MAX_TRIES - 1})`);
    }
  };
  let sentAny = false;
  for (let n = 1; ; n++) {
    let sending = false;
    try {
      const next = await fresh();
      sentAny = sending = true;
      const sent = await send(next, async () => ((await exists()) === true ? null : fresh()));
      return { sent, built };
    } catch (e) {
      for (const sig of e.attemptSignatures ?? []) signatures.add(sig);
      if (sending && e.attemptSignaturesComplete !== true) complete = false;
      if (sending && e.attemptsNeverSent !== true) neverSent = false;
      // A transaction the program refused changed nothing. Anything else may have landed: the caller finds out.
      if (sending && customErrorOf(e) !== null && n < MAX_TRIES) { log(`the program refused the open (${e.message}) — building it again (${n}/${MAX_TRIES - 1})`); continue; }
      throw Object.assign(e, sentAny ? { unsent: false, open: { signatures: [...signatures], complete, never_sent: neverSent, last_valid_block_height: Number(tx?.lastValidBlockHeight) || null, built } } : { unsent: true });
    }
  }
}
