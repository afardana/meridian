// DLMM Pro transactions, built for tools/dlmm.js sendAndConfirmWithRetry: legacy web3.js
// Transactions with the fee payer set, no blockhash, and no compute-unit price (the send path sets
// both, again on each retry). Never v0: the program has no lookup table, so a v0 message is LARGER
// than the legacy one, and the send path signs and re-prices legacy transactions only. What does
// not fit one transaction is split.
//
// Every builder returns { ok: false, code, reason } instead of throwing for anything the operator
// can act on; a failed RPC request throws.
import { ComputeBudgetProgram, Keypair, PublicKey, Transaction } from "@solana/web3.js";
import { NATIVE_MINT, TOKEN_2022_PROGRAM_ID, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { PRO_PROGRAM_ID, loadProSdk, toRequest, createProClient, toWeb3Instruction, fetchRawAccounts } from "./sdk.js";
import { loadProPosition, loadProPool, afterTransferFee, proPositionAddress } from "./read.js";

export const MAX_TX_BYTES = 1232;
const MAX_UNITS = 1_400_000;
const UNITS_MARGIN = 1.25;
const UNITS_MARGIN_MIN = 30_000;
const SOL = NATIVE_MINT.toBase58();
const PRICE_SCALE = 1_000_000n;

const refuse = (code, reason) => ({ ok: false, code, reason });
const ata = (mint, owner, program) => getAssociatedTokenAddressSync(new PublicKey(mint), new PublicKey(owner), true, new PublicKey(program)).toBase58();

function isqrt(n) {
  if (n < 2n) return n;
  let x = 1n << BigInt((n.toString(2).length + 1) >> 1);
  for (let y = (x + n / x) >> 1n; y < x; y = (x + n / x) >> 1n) x = y;
  return x;
}
/** sqrt price bounds of a price move of `pct` percent down / up. */
export function priceBand(sqrtPrice, pct) {
  const p = BigInt(Math.round((Number(pct) / 100) * Number(PRICE_SCALE)));
  const s = BigInt(sqrtPrice);
  return { min: isqrt((s * s * (PRICE_SCALE - p)) / PRICE_SCALE), max: isqrt((s * s * (PRICE_SCALE + p)) / PRICE_SCALE) };
}
const validPct = (pct) => Number.isFinite(pct) && pct > 0 && pct < 100;

// ─── Packing and simulation ──────────────────────────────────────────────────

/** Pro instructions of several builders in one transaction: setup once, the rest in order, SOL unwrapped last. */
function merge(parts) {
  const setup = new Map();
  const core = [];
  const teardown = new Map();
  for (const ixs of parts) {
    const isPro = ixs.map((ix) => ix.programAddress === PRO_PROGRAM_ID);
    const last = isPro.lastIndexOf(true);
    ixs.forEach((ix, i) => {
      if (isPro[i]) { core.push(ix); return; }
      const key = `${ix.programAddress}|${(ix.accounts ?? []).map((a) => a.address)}|${Buffer.from(ix.data ?? []).toString("hex")}`;
      (i < last ? setup : teardown).set(key, ix);
    });
  }
  return [...setup.values(), ...core, ...teardown.values()].map(toWeb3Instruction);
}

function transactionOf(instructions, payer, unitLimit) {
  const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: unitLimit }), ...instructions);
  tx.feePayer = new PublicKey(payer);
  return tx;
}

/** Wire size including the compute-unit price instruction the send path adds. Infinity when it cannot be serialized. */
export function wireBytes(tx) {
  const probe = new Transaction().add(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1 }), ...tx.instructions);
  probe.feePayer = tx.feePayer;
  probe.recentBlockhash = PublicKey.default.toBase58();
  try {
    const message = probe.compileMessage();
    return 1 + 64 * message.header.numRequiredSignatures + message.serialize().length;
  } catch (e) {
    if (e instanceof RangeError) return Infinity; // web3.js writes into a fixed packet-size buffer
    throw e;
  }
}

/** simulateTransaction without signatures → { ok, units, error, custom, logs, accounts }. Throws when the request fails. */
export async function simulatePro(rpc, tx, { accounts = null } = {}) {
  const { pro } = await loadProSdk();
  const probe = new Transaction().add(...tx.instructions);
  probe.feePayer = tx.feePayer;
  probe.recentBlockhash = PublicKey.default.toBase58();
  const wire = probe.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64");
  const res = await toRequest(rpc)("simulateTransaction", [wire, {
    encoding: "base64", sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed",
    ...(accounts ? { accounts: { encoding: "base64", addresses: accounts } } : {}),
  }]);
  const v = res?.value;
  if (!v) throw new Error("simulateTransaction: malformed answer");
  const custom = v.err?.InstructionError?.[1]?.Custom ?? null;
  const name = custom === null ? null : pro.PoolErrorCode[custom];
  return {
    ok: v.err === null,
    units: Number(v.unitsConsumed) || 0,
    error: v.err === null ? null : name ?? JSON.stringify(v.err),
    custom,
    logs: v.logs ?? [],
    accounts: v.accounts ?? null,
  };
}

const unitLimitFor = (units) => Math.min(MAX_UNITS, Math.ceil(Math.max(units * UNITS_MARGIN, units + UNITS_MARGIN_MIN)));
const outOfUnits = (sim) => !sim.ok && /exceeded CUs|Computational budget exceeded|ComputationalBudgetExceeded|ProgramFailedToComplete/.test(`${sim.error} ${sim.logs.join(" ")}`);

/**
 * `plan(n)` gives n lists of instructions. The smallest n whose lists all fit and whose first one
 * simulates is used. Later lists depend on the earlier ones, so only the first is simulated; the
 * others carry the maximum compute limit and simulated: false.
 */
async function pack({ request, payer, signers, plan, maxParts, minParts = 1 }) {
  for (let n = Math.min(minParts, maxParts); n <= maxParts; n++) {
    const lists = await plan(n);
    const txs = lists.map((ixs) => transactionOf(ixs, payer, MAX_UNITS));
    const bytes = txs.map(wireBytes);
    if (bytes.some((b) => b > MAX_TX_BYTES)) continue;
    const sim = await simulatePro(request, txs[0]);
    if (outOfUnits(sim) && n < maxParts) continue;
    if (!sim.ok) return { ...refuse("simulation_failed", `the simulation was refused: ${sim.error}`), custom: sim.custom, logs: sim.logs };
    return {
      ok: true,
      transactions: txs.map((tx, i) => {
        const limit = i === 0 ? unitLimitFor(sim.units) : MAX_UNITS;
        return {
          transaction: transactionOf(tx.instructions.slice(1), payer, limit),
          signers: i === 0 ? signers : [],
          format: "legacy", bytes: bytes[i], compute_limit: limit,
          compute_units: i === 0 ? sim.units : null, simulated: i === 0,
        };
      }),
    };
  }
  return refuse("too_large", `does not fit ${maxParts} transactions of ${MAX_TX_BYTES} bytes`);
}

// Split into n groups, highest slots first: deleting a tail group leaves the other slot numbers alone.
function tailGroups(slots, n) {
  const size = Math.ceil(slots.length / n);
  const out = [];
  for (let end = slots.length; end > 0; end -= size) out.push(slots.slice(Math.max(0, end - size), end));
  return out;
}

// ─── Close and claim ─────────────────────────────────────────────────────────

const READ_REASONS = {
  wrong_owner: "the account belongs to another program",
  unknown_layout: "the account has a layout this version does not know",
  unreadable: "the position or its pool could not be read completely",
};

async function openContext({ rpc, owner, position, pool, nft_mint, nft_account, minContextSlot = null }) {
  const request = toRequest(rpc);
  const wallet = String(owner);
  const nft = nft_account ?? (nft_mint ? ata(nft_mint, wallet, TOKEN_2022_PROGRAM_ID) : null);
  const got = await loadProPosition({ request, position, pool, owner: wallet, extra: nft ? [nft] : [], minContextSlot });
  if (got.status === "gone") return { ...refuse("gone", "the position account no longer exists"), slot: got.slot };
  if (got.status !== "ok") return refuse(got.status, `${READ_REASONS[got.status]}${got.detail ? ` (${got.detail})` : ""}`);
  const nftAccount = nft ?? ata(got.decoded.nftMint, wallet, TOKEN_2022_PROGRAM_ID);
  const { side, decoded, accounts } = got;
  const more = [nftAccount, ata(side.mintX.address, wallet, side.mintX.program), ata(side.mintY.address, wallet, side.mintY.program)].filter((a) => !accounts.has(a));
  if (more.length) for (const [k, v] of (await fetchRawAccounts(request, more)).accounts) accounts.set(k, v);
  const holder = accounts.get(nftAccount);
  const held = holder && holder.owner === TOKEN_2022_PROGRAM_ID.toBase58() ? Buffer.from(holder.data[0], "base64") : null;
  if (!held || held.length < 72 || new PublicKey(held.subarray(0, 32)).toBase58() !== decoded.nftMint
    || new PublicKey(held.subarray(32, 64)).toBase58() !== wallet || held.readBigUInt64LE(64) !== 1n) {
    return refuse("not_owner", "the wallet does not hold this position's NFT");
  }
  const { pro, kit } = await loadProSdk();
  const client = await createProClient({ request, snapshot: accounts, slot: got.slot });
  const signer = kit.createNoopSigner(kit.address(wallet));
  const base = {
    pool: side.address, nftMint: decoded.nftMint, owner: wallet, signer, nftAccount,
    tokenXMint: side.pool.tokenXMint, tokenYMint: side.pool.tokenYMint,
  };
  const slots = decoded.slots.map((s, index) => ({ ...s, index, liquidity: pro.positionTotalLiquidity(s) }));
  return { ok: true, request, wallet, pro, client, signer, base, slots, side, decoded, item: got.item };
}

const bitmapOf = (pro, slots) => pro.liquidityBitmap(slots.map((s) => s.index));
const rangesOf = (slots) => slots.map(({ tickLowerId, tickUpperId }) => ({ tickLowerId, tickUpperId }));

// X out falls and Y out grows with the price, so the least of each inside the band sits at its ends.
function withdrawalMinimums(pro, { pool, mintX, mintY }, slots, slippagePct) {
  if (slippagePct === null) return { minAmountX: 0n, minAmountY: 0n };
  const clamp = (s) => (s < pro.MIN_SQRT_PRICE ? pro.MIN_SQRT_PRICE : s > pro.MAX_SQRT_PRICE ? pro.MAX_SQRT_PRICE : s);
  const band = priceBand(pool.sqrtPrice, slippagePct);
  const at = (sqrt, key) => slots.reduce((sum, s) => sum + pro.getAmountsFromLiquidity({
    tickCurrentId: pro.tickIdFromSqrtPrice(sqrt), currentSqrtPrice: sqrt, tickLowerId: s.tickLowerId, tickUpperId: s.tickUpperId, liquidity: -s.unlockedLiquidity,
  })[key], 0n);
  return {
    minAmountX: afterTransferFee(mintX, at(clamp(band.max), "amountX")),
    minAmountY: afterTransferFee(mintY, at(clamp(band.min), "amountY")),
  };
}

async function rewardClaims(ctx, slots) {
  const { client, side, base, pro } = ctx;
  const out = [];
  for (const [rewardIndex, r] of side.pool.rewards.entries()) {
    if (r.mint === pro.DEFAULT_ADDRESS) continue;
    out.push((await client.reward.claimReward({ ...base, rewardIndex, rewardMint: r.mint, bitmap: bitmapOf(pro, slots), tickRanges: rangesOf(slots) })).instructions);
  }
  return out;
}

/**
 * What a simulation refused, with the local reading of the pool's switches when that explains it.
 * The switches never veto anything by themselves: the chain decides.
 */
const refusedBy = (packed, gate) => (packed.code === "simulation_failed" && gate ? { ...packed, code: "blocked", reason: gate } : packed);

/**
 * Remove everything, claim fees (and farm rewards), close, unwrap SOL.
 *
 * One transaction when it fits. Otherwise an ordered list: each transaction empties and deletes
 * the last ranges (remove, claim, delete), the final one closes. Each is complete in itself and
 * carries the layout version it was built for, so one that is out of order is refused by the
 * program instead of touching other ranges. After a failure, build again: it starts from what is
 * on chain. Only the first transaction is simulated here, so building again before each send also
 * gives every transaction its own simulation (`remaining` says how many are left).
 *
 * When the whole close is refused (a part switched off by Meteora, locked liquidity), the free
 * liquidity is taken out with the fees, or without them, and the position stays open:
 * `partial: "position_left_open"`, `why`, and `withdraws` { x, y, fees } in whole tokens.
 *
 * slippage_pct: price move in percent, either way, the minimum amounts allow for. Default none: a
 * withdrawal is not a swap, and a minimum only stops an exit in a fast move. Anything that is not a
 * usable percent reads as none, so a setting can never block a close.
 * min_parts forces a split (probe and tests).
 * → { ok: true, transactions: [{ transaction, signers, format, bytes, compute_limit, compute_units, simulated }],
 *     remaining, expected: item } | { ok: false, code, reason }
 */
export async function buildProClose({ rpc, owner, position, pool = null, nft_mint = null, nft_account = null, slippage_pct = null, min_parts = 1, minContextSlot = null }) {
  const pct = slippage_pct != null && validPct(Number(slippage_pct)) ? Number(slippage_pct) : null;
  const ctx = await openContext({ rpc, owner, position, pool, nft_mint, nft_account, minContextSlot });
  if (!ctx.ok) return ctx;
  const { pro, client, base, slots, side, item, decoded, signer } = ctx;
  const locked = item.has_permanent_lock ? `${item.locked_pct} % of the liquidity is locked, part of it for good`
    : item.has_vesting_lock ? `${item.locked_pct} % of the liquidity is still vesting` : null;
  const removal = async (funded, expectedLayoutVersion) => (await client.position.removeLiquidityByBps({
    ...base, tickRanges: rangesOf(funded),
    parameters: { ...withdrawalMinimums(pro, side, funded, pct), expectedLayoutVersion, bps: 10_000, bitmap: bitmapOf(pro, funded) },
  })).instructions;

  const plan = async (n) => {
    const groups = tailGroups(slots, n);
    return Promise.all(groups.map(async (group, i) => {
      const last = i === groups.length - 1;
      const expectedLayoutVersion = (decoded.layoutVersion + i) & 0xffff;
      const funded = group.filter((s) => s.liquidity > 0n);
      const parts = [];
      if (funded.length) parts.push(await removal(funded, expectedLayoutVersion));
      // Removing everything already brought the fees up to date: the claim needs no refresh.
      const claim = (await client.position.claimFee({ ...base, tickRanges: rangesOf(group), bitmap: bitmapOf(pro, group) })).instructions;
      const refresh = claim.findIndex((ix) => ix.programAddress === PRO_PROGRAM_ID);
      parts.push(claim.filter((_, k) => k !== refresh));
      parts.push(...await rewardClaims(ctx, group));
      parts.push((last
        ? await client.position.closePosition({ pool: base.pool, nftMint: base.nftMint, nftAccount: base.nftAccount, rentReceiver: ctx.wallet, owner: signer, tickRanges: rangesOf(group) })
        : await client.position.removePosition({
          pool: base.pool, signer, nftMint: base.nftMint, nftAccount: base.nftAccount, owner: ctx.wallet, rentReceiver: ctx.wallet,
          tickRanges: rangesOf(group), parameters: { expectedLayoutVersion, bitmap: bitmapOf(pro, group) },
        })).instructions);
      return merge(parts);
    }));
  };
  const full = locked ? refuse("locked", locked) : await pack({ request: ctx.request, payer: ctx.wallet, signers: [], plan, maxParts: slots.length, minParts: min_parts });
  if (full.ok) return { ...full, remaining: full.transactions.length, expected: item };
  const refused = refusedBy(full, side.gates.close);

  const free = slots.filter((s) => BigInt(item.ranges[s.index].unlocked_liquidity) > 0n);
  if (!free.length) return { ...refused, emptied: true }; // nothing left that could be lost
  if (full.code === "too_large") return refused;
  for (const withFees of [true, false]) {
    const takeOut = (n) => Promise.all(tailGroups(free, n).map(async (group) => {
      const parts = [await removal(group, decoded.layoutVersion)];
      if (withFees) {
        const claim = (await client.position.claimFee({ ...base, tickRanges: rangesOf(group), bitmap: bitmapOf(pro, group) })).instructions;
        const refresh = claim.findIndex((ix) => ix.programAddress === PRO_PROGRAM_ID);
        parts.push(claim.filter((_, k) => k !== refresh));
      }
      return merge(parts);
    }));
    const packed = await pack({ request: ctx.request, payer: ctx.wallet, signers: [], plan: takeOut, maxParts: free.length });
    if (!packed.ok) continue;
    const sumOf = (key, decimals) => free.reduce((sum, s) => sum + (Number(item.ranges[s.index][key]) * Number(item.ranges[s.index].unlocked_liquidity)) / Number(item.ranges[s.index].liquidity), 0) / 10 ** decimals;
    return {
      ...packed, remaining: packed.transactions.length, expected: item, partial: "position_left_open", why: refused.reason,
      withdraws: { x: sumOf("amount_x_raw", item.decimals_x), y: sumOf("amount_y_raw", item.decimals_y), fees: withFees },
    };
  }
  return refused;
}

/** Claim the fees of every range, unwrap SOL. Same result shape as buildProClose; the transactions are independent. */
export async function buildProClaim({ rpc, owner, position, pool = null, nft_mint = null, nft_account = null, minContextSlot = null }) {
  const ctx = await openContext({ rpc, owner, position, pool, nft_mint, nft_account, minContextSlot });
  if (!ctx.ok) return ctx;
  const { pro, client, base, slots, item } = ctx;
  if (item.fee_x_raw === "0" && item.fee_y_raw === "0") return refuse("nothing_to_claim", "the position has no unclaimed fees");
  const plan = (n) => Promise.all(tailGroups(slots, n).map(async (group) => merge([
    (await client.position.claimFee({ ...base, tickRanges: rangesOf(group), bitmap: bitmapOf(pro, group) })).instructions,
  ])));
  const packed = await pack({ request: ctx.request, payer: ctx.wallet, signers: [], plan, maxParts: slots.length });
  return packed.ok ? { ...packed, remaining: packed.transactions.length, expected: item } : refusedBy(packed, ctx.side.gates.claim);
}

// ─── Open ────────────────────────────────────────────────────────────────────

/**
 * Open a one-range position and deposit, in one transaction. amount_y_raw: lamports; amount_x_raw:
 * raw token X, needed only when the range holds the price. Token Y must be SOL.
 *
 * The deposit lands only while the pool price is within price_band_pct percent, either way, of
 * reference_sqrt_price (default: the price read now). A caller that decided on an earlier price
 * passes that one. A SOL-only range also refuses any price inside it, which can be closer than the
 * band: the program would need token X then.
 *
 * Deposits are uniform over the range ("spot"); any other shape is refused. new_tick_arrays says
 * how many tick arrays the program creates with it (about ◎0.0006 each, not returned on close).
 *
 * → { ok: true, transactions: [one], position, nft_mint, lower_tick, upper_tick, band: { min_sqrt_price, max_sqrt_price },
 *     expected: { amount_x_raw, amount_y_raw, liquidity }, new_tick_arrays, info } | { ok: false, code, reason }
 * transactions[0].signers holds the NFT mint's keypair; the wallet signs as well.
 */
export async function buildProOpen({
  rpc, owner, pool, lower_tick, upper_tick, amount_y_raw, amount_x_raw = 0n, price_band_pct = 5,
  reference_sqrt_price = null, shape = "spot", nft_keypair = Keypair.generate(), minContextSlot = null,
}) {
  if (shape !== "spot") return refuse("shape", `shape "${shape}" is not supported on DLMM Pro, only spot`);
  if (!validPct(price_band_pct)) return refuse("bad_input", "price_band_pct must be between 0 and 100");
  let x; let y;
  try { x = BigInt(amount_x_raw); y = BigInt(amount_y_raw); } catch { return refuse("bad_input", "amounts must be whole raw units"); }
  if (y <= 0n || x < 0n) return refuse("bad_input", "a SOL amount is needed");

  const request = toRequest(rpc);
  const wallet = String(owner);
  const { pro, kit } = await loadProSdk();
  const loaded = await loadProPool({ request, pool, owner: wallet, minContextSlot });
  if (loaded.problem) return refuse("unreadable", `the pool could not be read (${loaded.problem})`);
  const { info, side, accounts, slot } = loaded;
  if (info.token_y_mint !== SOL) return refuse("quote", "token Y of this pool is not SOL");
  if (side.gates.open) return refuse("blocked", side.gates.open);
  const spacing = side.pool.tickSpacing;
  if (!(lower_tick < upper_tick) || !pro.isUsableTickId(lower_tick, spacing) || !pro.isUsableTickId(upper_tick, spacing)) {
    return refuse("bad_range", `the range must be two ascending multiples of ${spacing}`);
  }

  const now = side.pool.sqrtPrice;
  const band = priceBand(reference_sqrt_price ?? now, price_band_pct);
  if (band.min < pro.MIN_SQRT_PRICE) band.min = pro.MIN_SQRT_PRICE;
  if (band.max > pro.MAX_SQRT_PRICE) band.max = pro.MAX_SQRT_PRICE;
  if (now < band.min || now > band.max) return refuse("price_moved", `the price moved more than ${price_band_pct} % since the reference price`);

  const [low, high] = [pro.getSqrtPriceFromTickId(lower_tick), pro.getSqrtPriceFromTickId(upper_tick)];
  // The program goes by its current tick, which can sit one under a price exactly on the edge.
  const solOnly = side.pool.tickCurrentId >= upper_tick;
  if (now < low) return refuse("bad_range", "the whole range is above the price: it would take token X only");
  // A two-sided deposit lands only while the price is inside the range: past an edge the program
  // would take one token only.
  if (!solOnly) {
    if (band.min < low) band.min = low;
    if (band.max >= high) band.max = high - 1n;
  }
  if (!solOnly && x === 0n) return refuse("needs_token_x", "the price is inside the range, so the deposit needs token X as well");

  const budget = { maxTokenX: solOnly ? 0n : afterTransferFee(side.mintX, x), maxTokenY: afterTransferFee(side.mintY, y), tickLowerId: lower_tick, tickUpperId: upper_tick };
  const liquidityAt = (sqrt) => pro.getLiquidityFromAmounts({ ...budget, tickCurrentId: solOnly ? side.pool.tickCurrentId : pro.tickIdFromSqrtPrice(sqrt), currentSqrtPrice: sqrt });
  let liquidity;
  // The least the budgets fund anywhere in the band: less than that means the wallet paid in less.
  let least;
  try {
    liquidity = liquidityAt(now);
    least = (solOnly ? [now] : [now, band.min, band.max]).map(liquidityAt).reduce((a, b) => (b < a ? b : a));
  } catch (e) {
    return refuse("amount", `the amounts fund no liquidity in this range (${e?.message ?? e})`);
  }
  const amounts = pro.getAmountsFromLiquidity({ tickCurrentId: solOnly ? side.pool.tickCurrentId : pro.tickIdFromSqrtPrice(now), currentSqrtPrice: now, tickLowerId: lower_tick, tickUpperId: upper_tick, liquidity });

  const tickRanges = [{ tickLowerId: lower_tick, tickUpperId: upper_tick }];
  const arrays = await pro.tickArraysForRanges(pool, tickRanges, spacing);
  const atas = [ata(info.token_x_mint, wallet, info.token_x_program), ata(SOL, wallet, info.token_y_program)];
  const more = await fetchRawAccounts(request, [...arrays, ...atas]);
  for (const [k, v] of more.accounts) accounts.set(k, v);
  const missing = arrays.filter((a) => more.accounts.get(a) === null).length;

  const client = await createProClient({ request, snapshot: accounts, slot });
  const signer = kit.createNoopSigner(kit.address(wallet));
  const nftMint = nft_keypair.publicKey.toBase58();
  const opened = await client.position.openPosition({ pool, owner: wallet, payer: signer, nftMint: kit.createNoopSigner(kit.address(nftMint)), tickRanges });
  const deposit = await client.position.addLiquidityImbalance({
    pool, nftMint, owner: wallet, signer, tokenXMint: info.token_x_mint, tokenYMint: info.token_y_mint, tickRanges,
    parameters: {
      maxAmountX: solOnly ? null : x, maxAmountY: y,
      slippage: { sqrtPriceSlippage: { minSqrtPrice: band.min, maxSqrtPrice: band.max }, minLiquidity: (least * 999n) / 1000n },
      expectedLayoutVersion: null, index: 0,
    },
  });
  const packed = await pack({ request, payer: wallet, signers: [nft_keypair], plan: async () => [merge([opened.instructions, deposit.instructions])], maxParts: 1 });
  if (!packed.ok) return packed;
  return {
    ...packed,
    position: proPositionAddress(nftMint), nft_mint: nftMint, lower_tick, upper_tick,
    band: { min_sqrt_price: String(band.min), max_sqrt_price: String(band.max) },
    expected: { amount_x_raw: String(amounts.amountX), amount_y_raw: String(amounts.amountY), liquidity: String(liquidity) },
    new_tick_arrays: missing, info,
  };
}

/** Name of a program error code (a failed send's { Custom: n }), or null. */
export async function proErrorName(custom) {
  return (await loadProSdk()).pro.PoolErrorCode[custom] ?? null;
}
