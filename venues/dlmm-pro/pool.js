// venues/dlmm-pro/pool.js — price and reserves of a Pro pool, for the reads that go by pool and not
// by position: the TVL exit's chain check, the flow guard's price ring, the price after a close.
import { loadProSdk, toRequest, fetchRawAccounts, PRO_PROGRAM_ID } from "./sdk.js";
import { loadProPool } from "./read.js";
import { priceBin, sqrtPriceToPrice, PRO_BIN_STEP } from "./bins.js";

const _pools = new Map(); // pool → what never changes: vaults, mints, decimals, account size
const bytesOf = (raw) => Buffer.from(raw.data[0], "base64");
const tokenAmount = (raw) => (raw && bytesOf(raw).length >= 72 ? bytesOf(raw).readBigUInt64LE(64) : null);

/**
 * One consistent read (after the first, one request): { price (whole Y per whole X), active_bin
 * (1 % steps of the raw price, as in a scan row), bin_step, x, y (vaults, whole tokens, unclaimed
 * and protocol fees included, as a DLMM reserve), token_x_mint, token_y_mint, dec_x, dec_y, slot }.
 * Throws when anything is missing.
 */
export async function readProPoolState({ rpc, pool }) {
  const request = toRequest(rpc);
  let s = _pools.get(pool);
  if (!s) {
    const got = await loadProPool({ request, pool, owner: null });
    if (got.problem) throw new Error(got.problem);
    const { info, side } = got;
    s = {
      x: side.pool.reserveX, y: side.pool.reserveY, mintX: info.token_x_mint, mintY: info.token_y_mint,
      decX: info.decimals_x, decY: info.decimals_y, bytes: bytesOf(got.accounts.get(pool)).length,
    };
    _pools.set(pool, s);
  }
  const { accounts, slot } = await fetchRawAccounts(request, [pool, s.x, s.y]);
  const raw = accounts.get(pool);
  if (raw?.owner !== PRO_PROGRAM_ID || bytesOf(raw).length !== s.bytes) { _pools.delete(pool); throw new Error("the pool account changed its layout"); }
  const { pro } = await loadProSdk();
  const { sqrtPrice } = pro.getPoolDecoder().decode(bytesOf(raw));
  const [x, y] = [tokenAmount(accounts.get(s.x)), tokenAmount(accounts.get(s.y))];
  if (x === null || y === null) throw new Error("a vault balance is unreadable");
  return {
    price: sqrtPriceToPrice(sqrtPrice, s.decX, s.decY), active_bin: priceBin(sqrtPriceToPrice(sqrtPrice, 0, 0)), bin_step: PRO_BIN_STEP,
    x: Number(x) / 10 ** s.decX, y: Number(y) / 10 ** s.decY,
    token_x_mint: s.mintX, token_y_mint: s.mintY, dec_x: s.decX, dec_y: s.decY, slot,
  };
}
export function forgetProPools() { _pools.clear(); }
