// DLMM Pro positions read from chain: discovery through the owner's NFTs, and the valuation read.
//
// Units: raw token amounts, liquidity and sqrt prices are decimal STRINGS (they exceed 2^53);
// ticks, bins, decimals, slots and whole-token amounts / prices are numbers.
import { PublicKey } from "@solana/web3.js";
import { TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID, unpackMint, getTransferFeeConfig, getEpochFee, calculateFee } from "@solana/spl-token";
import { PRO_PROGRAM_ID, loadProSdk, toRequest, fetchRawAccounts, createProClient } from "./sdk.js";
import { tickToPrice, sqrtPriceToPrice, sideOf, rangeView } from "./bins.js";

const PROGRAM = new PublicKey(PRO_PROGRAM_ID);
const SYSTEM_PROGRAM = "11111111111111111111111111111111";
export const CLOCK = "SysvarC1ock11111111111111111111111111111111";
const POSITION_DISCRIMINATOR = Buffer.from([191, 127, 182, 83, 240, 21, 253, 160]);
const POSITION_HEADER = 144;
const SLOT_BYTES = 128;
const SLOT_WITH_REWARD_BYTES = 192;
const MAX_RANGES = 45;
const POOL_BYTES = 648;
const POOL_REWARDS_BYTES = 352;
const POOL_ACTIVATION_BYTES = 128;

const pda = (...seeds) => PublicKey.findProgramAddressSync(seeds, PROGRAM)[0].toBase58();
/** The pool authority account doubles as the global circuit breaker. */
export const CIRCUIT_BREAKER = pda(Buffer.from("pool_auth"));
export const proPositionAddress = (nftMint) => pda(Buffer.from("position"), new PublicKey(nftMint).toBuffer());

const bytesOf = (raw) => Buffer.from(raw.data[0], "base64");
const ui = (raw, decimals) => Number(raw) / 10 ** decimals;

/** null = a position account; otherwise why it is not one. `raw` must not be null. */
function positionProblem(raw) {
  if (raw.owner !== PRO_PROGRAM_ID) return "wrong_owner";
  const data = bytesOf(raw);
  if (data.length < POSITION_HEADER + SLOT_BYTES || !data.subarray(0, 8).equals(POSITION_DISCRIMINATOR)) return "unknown_layout";
  return null;
}
// Lamports sent to a closed account's address bring it back as an empty system account.
const isGone = (raw) => raw === null || (raw.owner === SYSTEM_PROGRAM && bytesOf(raw).length === 0);

// ─── Discovery ───────────────────────────────────────────────────────────────

/** A node that cannot parse a token account answers base64: mint and amount from the bytes (decimals unknown). */
function tokenAccountOf(data) {
  if (!Array.isArray(data) || data[1] !== "base64") return null;
  const d = Buffer.from(data[0], "base64");
  if (d.length < 165) return null;
  const amount = String(d.readBigUInt64LE(64));
  // One raw unit of an ordinary token passes too; it has no position account and is left out below.
  return { mint: new PublicKey(d.subarray(0, 32)).toBase58(), tokenAmount: { amount, decimals: 0 } };
}

const NEGATIVE_FRESH_MS = 2 * 60_000; // a just opened position can be missing on a lagging node
const NEGATIVE_TTL_MS = 10 * 60_000;
const _nfts = new Map(); // nft mint → { position, pool, error } | { none: true, since, at }
const _scans = new Map(); // owner → { at, list }

/**
 * The owner's Pro positions: [{ position, nft_mint, nft_account, pool, error? }].
 * One getTokenAccountsByOwner (Token-2022) + one getMultipleAccounts for NFTs not seen before.
 * `maxAgeMs` answers from the last scan while it is younger. NFTs without a position account
 * (limit orders, other collections) are left out. error "unknown_layout": the account belongs to
 * the program but is not readable as a position — report it, never treat it as absent.
 * Throws when a request fails.
 */
export async function discoverProPositions({ rpc, owner, maxAgeMs = 0, now = Date.now() }) {
  const last = _scans.get(String(owner));
  if (last && now - last.at < maxAgeMs) return last.list.map((p) => ({ ...p }));
  const request = toRequest(rpc);
  const res = await request("getTokenAccountsByOwner", [String(owner), { programId: TOKEN_2022_PROGRAM_ID.toBase58() }, { encoding: "jsonParsed", commitment: "confirmed" }]);
  if (!Array.isArray(res?.value)) throw new Error("getTokenAccountsByOwner: malformed answer");
  const nfts = new Map();
  for (const { pubkey, account } of res.value) {
    const info = account?.data?.parsed?.info ?? tokenAccountOf(account?.data);
    if (!info) throw new Error("getTokenAccountsByOwner: a token account is unreadable"); // skipping it would hide a position
    if (info.tokenAmount?.amount === "1" && info.tokenAmount.decimals === 0) nfts.set(info.mint, pubkey);
  }
  const unknown = [...nfts.keys()].filter((mint) => {
    const c = _nfts.get(mint);
    return !c || (c.none && (now - c.since < NEGATIVE_FRESH_MS || now - c.at >= NEGATIVE_TTL_MS));
  });
  if (unknown.length) {
    const addr = new Map(unknown.map((mint) => [mint, proPositionAddress(mint)]));
    const { accounts } = await fetchRawAccounts(request, [...addr.values()]);
    for (const [mint, position] of addr) {
      const raw = accounts.get(position);
      if (isGone(raw)) _nfts.set(mint, { none: true, since: _nfts.get(mint)?.since ?? now, at: now });
      else {
        const error = positionProblem(raw);
        _nfts.set(mint, { position, pool: error ? null : new PublicKey(bytesOf(raw).subarray(8, 40)).toBase58(), error });
      }
    }
  }
  const list = [];
  for (const [nft_mint, nft_account] of nfts) {
    const c = _nfts.get(nft_mint);
    if (c?.position) list.push({ position: c.position, nft_mint, nft_account, pool: c.pool, ...(c.error ? { error: c.error } : {}) });
  }
  for (const [mint, c] of _nfts) if (c.none && now - c.at > 2 * NEGATIVE_TTL_MS) _nfts.delete(mint);
  _scans.set(String(owner), { at: now, list });
  return list.map((p) => ({ ...p }));
}

// ─── Position read ───────────────────────────────────────────────────────────

const _deps = new Map(); // position → account addresses its valuation needs besides itself
const MAX_REMEMBERED = 512;
function remember(position, keys) {
  _deps.delete(position);
  _deps.set(position, keys);
  if (_deps.size > MAX_REMEMBERED) _deps.delete(_deps.keys().next().value);
}
export function forgetProReadCaches() { _deps.clear(); _nfts.clear(); _scans.clear(); }

function decodePool(pro, raw) {
  if (raw.owner !== PRO_PROGRAM_ID) throw new Error("the pool account belongs to another program");
  const data = bytesOf(raw);
  const pool = pro.getPoolDecoder().decode(data);
  const extensions = pro.decodePoolExtensionsFromData(data); // checks the discriminator
  const size = POOL_BYTES + (pool.extensions & 1 ? POOL_REWARDS_BYTES : 0) + (pool.extensions & 2 ? POOL_ACTIVATION_BYTES : 0);
  if (pool.extensions > 3 || data.length !== size) throw new Error(`unknown pool layout (${data.length} bytes, extensions ${pool.extensions})`);
  return { ...pool, rewards: extensions.rewards ?? [], activation: extensions.activation ?? null };
}

function decodePosition(pro, raw, withReward) {
  const data = bytesOf(raw);
  const size = withReward ? SLOT_WITH_REWARD_BYTES : SLOT_BYTES;
  const count = (data.length - POSITION_HEADER) / size;
  if (!Number.isInteger(count) || count < 1 || count > MAX_RANGES) throw new Error(`unknown position layout (${data.length} bytes)`);
  return { ...pro.getPositionArrayDecoder().decode(data), slots: pro.decodePositionsFromData(data, withReward) };
}

function decodeClock(raw) {
  const d = raw ? bytesOf(raw) : null;
  if (!d || d.length < 40) return null;
  return { slot: d.readBigUInt64LE(0), epoch: d.readBigUInt64LE(16), timestamp: d.readBigInt64LE(32) };
}

function decodeMint(address, raw, epoch) {
  const program = raw && new PublicKey(raw.owner);
  if (!program || (!program.equals(TOKEN_PROGRAM_ID) && !program.equals(TOKEN_2022_PROGRAM_ID))) throw new Error(`mint ${address} unreadable`);
  const mint = unpackMint(new PublicKey(address), { data: bytesOf(raw), owner: program }, program);
  const config = program.equals(TOKEN_2022_PROGRAM_ID) ? getTransferFeeConfig(mint) : null;
  return { address, program: raw.owner, decimals: mint.decimals, transferFee: config ? getEpochFee(config, epoch) : null };
}
export const afterTransferFee = (mint, amount) => (mint.transferFee ? amount - calculateFee(mint.transferFee, amount) : amount);

const activationAllows = (info, action, point) => {
  const d = Buffer.from(info.data);
  if (info.activationMode === 0) return true;
  if (info.activationMode === 1) return d[0] === 1; // bonding curve: open once the target was reached
  if (info.activationMode === 2) return point >= BigInt(d.readUIntLE(action === "add" ? 5 : 10, 5));
  return false;
};

/**
 * Why the program would refuse an action now: { open, claim, close }, each null or a sentence.
 * close covers removing, claiming and closing.
 */
function gatesOf(pro, { pool, breaker, clock, owner }) {
  const off = (group) => breaker !== null && !pro.isActionEnabled(breaker, pro.ActionGroup[group]);
  const disabled = (groups) => {
    const hit = groups.filter(off);
    return hit.length ? `Meteora's circuit breaker has switched off ${hit.join(", ")} for every DLMM Pro pool` : null;
  };
  const point = pool.activationType === 0 ? clock.slot : clock.timestamp;
  const a = pool.activation;
  const closedBy = (action, whitelisted, what) =>
    a && !(owner && whitelisted === String(owner)) && !a.activations.every((i) => activationAllows(i, action, point))
      ? `this launch pool does not allow ${what} yet` : null;
  return {
    open: disabled(["AddLiquidity"])
      ?? (pool.poolStatus & (1 << pro.PoolStatus.AddLiquidity) ? "the pool has deposits switched off" : null)
      ?? closedBy("add", a?.whitelistedAddLiquidity, "deposits"),
    claim: disabled(["ClaimFee", "Maintenance"]),
    close: disabled(["RemoveLiquidity", "ClaimFee", "PositionManagement"])
      ?? closedBy("remove", a?.whitelistedRemoveLiquidity, "withdrawals"),
  };
}

// A schedule that has run out is withdrawable: the program releases it on the next withdrawal.
function vestingIsOver(vesting, pool, clock) {
  const point = pool.activationType === 0 ? clock.slot : clock.timestamp;
  return vesting.initialize === 1 && point >= vesting.cliffPoint + vesting.periodFrequency * BigInt(vesting.numberOfPeriod);
}

/** The pool side of a read: pool, mints, clock, gates. Throws when something is missing. */
function decodePoolSide(pro, { accounts, address, owner }) {
  const raw = accounts.get(address);
  if (!raw) throw new Error("pool account missing");
  const clock = decodeClock(accounts.get(CLOCK));
  if (!clock) throw new Error("clock unreadable");
  const pool = decodePool(pro, raw);
  const mintX = decodeMint(pool.tokenXMint, accounts.get(pool.tokenXMint), clock.epoch);
  const mintY = decodeMint(pool.tokenYMint, accounts.get(pool.tokenYMint), clock.epoch);
  const b = accounts.get(CIRCUIT_BREAKER); // absent or not the program's until an operator sets it up
  const breaker = b && b.owner === PRO_PROGRAM_ID ? pro.getCircuitBreakerDecoder().decode(bytesOf(b)) : null;
  return { address, pool, mintX, mintY, clock, gates: gatesOf(pro, { pool, breaker, clock, owner }) };
}

const commonFields = ({ pool, mintX, mintY, gates }, slot) => ({
  slot,
  token_x_mint: mintX.address, token_y_mint: mintY.address,
  token_x_program: mintX.program, token_y_program: mintY.program,
  decimals_x: mintX.decimals, decimals_y: mintY.decimals,
  transfer_fee_bps_x: mintX.transferFee?.transferFeeBasisPoints ?? 0,
  transfer_fee_bps_y: mintY.transferFee?.transferFeeBasisPoints ?? 0,
  tick_spacing: pool.tickSpacing,
  tick_current: pool.tickCurrentId,
  sqrt_price: String(pool.sqrtPrice),
  price: sqrtPriceToPrice(pool.sqrtPrice, mintX.decimals, mintY.decimals),
  has_rewards: pool.rewards.some((r) => r.mint !== SYSTEM_PROGRAM),
  blocked: gates,
});

async function flatItem({ pro, client, position, decoded, side, slot }) {
  const { pool, mintX, mintY, clock } = side;
  const vested = vestingIsOver(decoded.vesting, pool, clock);
  // The stored fee_pending is stale: the SDK adds the growth since each range's checkpoint.
  const fees = await client.position.getClaimableFees({ pool: side.address, nftMint: decoded.nftMint });
  // tickCurrentId can be one under the price's tick after a downward cross, so amounts use the price.
  const tick = pro.tickIdFromSqrtPrice(pool.sqrtPrice);
  const sum = { x: 0n, y: 0n, free: 0n, permanent: 0n, vesting: 0n };
  const ranges = decoded.slots.map((s, index) => {
    const edge = [pro.getSqrtPriceFromTickId(s.tickLowerId), pro.getSqrtPriceFromTickId(s.tickUpperId)];
    const liquidity = pro.positionTotalLiquidity(s);
    const { amountX, amountY } = pro.getAmountsFromLiquidity({
      tickCurrentId: tick, currentSqrtPrice: pool.sqrtPrice, tickLowerId: s.tickLowerId, tickUpperId: s.tickUpperId, liquidity: -liquidity,
    });
    const locked = vested ? 0n : s.vestingLiquidity;
    sum.x += amountX; sum.y += amountY;
    sum.free += liquidity - s.permanentLockedLiquidity - locked;
    sum.permanent += s.permanentLockedLiquidity; sum.vesting += locked;
    return {
      index,
      lower_tick: s.tickLowerId, upper_tick: s.tickUpperId,
      lower_price: tickToPrice(s.tickLowerId, mintX.decimals, mintY.decimals),
      upper_price: tickToPrice(s.tickUpperId, mintX.decimals, mintY.decimals),
      in_range: pool.sqrtPrice >= edge[0] && pool.sqrtPrice < edge[1],
      liquidity: String(liquidity),
      unlocked_liquidity: String(liquidity - s.permanentLockedLiquidity - locked),
      permanent_locked_liquidity: String(s.permanentLockedLiquidity),
      vesting_liquidity: String(locked),
      amount_x_raw: String(amountX), amount_y_raw: String(amountY),
      fee_x_raw: String(fees.slots[index].feeX), fee_y_raw: String(fees.slots[index].feeY),
      fee_checkpoint: `${s.feeGrowthCheckpointX}:${s.feeGrowthCheckpointY}`, // moves with every claim or liquidity change
    };
  });
  const common = commonFields(side, slot);
  // An emptied range earns nothing and holds nothing: the edges and the side are those of the
  // funded ranges. A position without any keeps its own.
  const funded = ranges.filter((r) => r.liquidity !== "0");
  const shown = funded.length ? funded : ranges;
  const edges = shown.map((r) => [pro.getSqrtPriceFromTickId(r.lower_tick), pro.getSqrtPriceFromTickId(r.upper_tick)]);
  const total = sum.free + sum.permanent + sum.vesting;
  return {
    position, nft_mint: decoded.nftMint, pool: side.address, layout_version: decoded.layoutVersion,
    ...common,
    ...rangeView(shown, common.price, { side: sideOf(edges, pool.sqrtPrice) }),
    ranges,
    amount_x_raw: String(sum.x), amount_y_raw: String(sum.y),
    fee_x_raw: String(fees.feeX), fee_y_raw: String(fees.feeY),
    amount_x: ui(sum.x, mintX.decimals), amount_y: ui(sum.y, mintY.decimals),
    fee_x: ui(fees.feeX, mintX.decimals), fee_y: ui(fees.feeY, mintY.decimals),
    // Share of the position's liquidity, not of its value.
    locked_pct: total > 0n ? Number(((total - sum.free) * 10000n) / total) / 100 : 0,
    has_permanent_lock: sum.permanent > 0n,
    has_vesting_lock: sum.vesting > 0n,
  };
}

const poolSideKeys = (pool) => [CLOCK, CIRCUIT_BREAKER, pool];

/** Everything a valuation of `position` needs, as far as the accounts read so far can tell. */
async function neededKeys(pro, position, accounts, hint) {
  const raw = accounts.get(position);
  if (raw === undefined) return hint ? poolSideKeys(hint) : [];
  if (isGone(raw) || positionProblem(raw)) return [];
  const pool = new PublicKey(bytesOf(raw).subarray(8, 40)).toBase58();
  const keys = poolSideKeys(pool);
  const poolRaw = accounts.get(pool);
  if (!poolRaw) return keys;
  const p = decodePool(pro, poolRaw);
  const { slots } = decodePosition(pro, raw, (p.extensions & 1) !== 0);
  return [...keys, p.tokenXMint, p.tokenYMint, ...await pro.tickArraysForRanges(pool, slots, p.tickSpacing)];
}

/**
 * The accounts of these positions, all from the same read. Steady state: one getMultipleAccounts.
 * When the remembered accounts do not cover a position (first read, a re-range) the whole set is
 * read again, so amounts, price and fee growth never come from different answers.
 * `unsure`: positions the last answer does not show although that proves nothing, because an earlier
 * answer of this read did, or came from a newer slot (the passes can reach different nodes).
 */
async function readAccounts(pro, request, targets, { extra = [], minContextSlot = null } = {}) {
  let keys = new Set([CLOCK, CIRCUIT_BREAKER, ...extra]);
  for (const t of targets) for (const k of [t.position, ...(_deps.get(t.position) ?? poolSideKeys(t.pool ?? t.position))]) keys.add(k);
  const seen = new Set();
  let newest = 0;
  for (let pass = 0; ; pass++) {
    const read = await fetchRawAccounts(request, [...keys], { minContextSlot });
    newest = Math.max(newest, read.slot_max);
    for (const t of targets) if (!isGone(read.accounts.get(t.position))) seen.add(t.position);
    const needed = new Set();
    for (const t of targets) {
      let deps = [];
      try { deps = await neededKeys(pro, t.position, read.accounts, t.pool); } catch { /* reported when it is decoded */ }
      if (deps.length > 3) remember(t.position, deps);
      for (const k of deps) needed.add(k);
    }
    const missing = [...needed].filter((k) => !keys.has(k));
    // Three passes find everything from nothing; the fourth is for a re-range in between.
    if (!missing.length || pass >= 3) {
      const unsure = new Set(targets.map((t) => t.position).filter((p) => isGone(read.accounts.get(p)) && (seen.has(p) || read.slot < newest)));
      return { ...read, calls: pass + 1, unsure };
    }
    keys = new Set([...keys, ...missing]);
  }
}

const UNSURE = "the chain nodes disagree whether the account exists";
const failure = (position, error, detail) => ({ position, error, detail: String(detail?.message ?? detail ?? error).slice(0, 200) });

async function itemOrError({ pro, client, accounts, slot, position, owner }) {
  const raw = accounts.get(position);
  const problem = positionProblem(raw);
  if (problem) return { item: failure(position, problem) };
  const pool = new PublicKey(bytesOf(raw).subarray(8, 40)).toBase58();
  let side;
  let decoded;
  try {
    await neededKeys(pro, position, accounts); // names an unknown layout before the accounts it leaves unread
    side = decodePoolSide(pro, { accounts, address: pool, owner });
    decoded = decodePosition(pro, raw, (side.pool.extensions & 1) !== 0);
  } catch (e) {
    return { item: failure(position, /layout|discriminator|Account data/.test(String(e?.message)) ? "unknown_layout" : "unreadable", e) };
  }
  try {
    return { item: await flatItem({ pro, client, position, decoded, side, slot }), side, decoded };
  } catch (e) {
    return { item: failure(position, "unreadable", e) };
  }
}

/**
 * positions: [{ position, pool? }] or addresses (`pool` saves one request on the first read).
 * → Map(position → item | { position, error, detail }). A position the node says does not exist
 * is ABSENT; `error` is rpc | unreadable | unknown_layout | wrong_owner and never means gone.
 * Never throws for a failed read. The Map also carries `slot`, `slot_max` and `calls`.
 */
export async function readProPositions({ rpc, positions, owner = null, minContextSlot = null }) {
  const targets = [...new Map((positions ?? []).map((p) => (typeof p === "string" ? { position: p } : p)).map((p) => [p.position, p])).values()];
  const out = Object.assign(new Map(), { slot: null, slot_max: null, calls: 0 });
  if (!targets.length) return out;
  let pro;
  let read;
  try {
    ({ pro } = await loadProSdk());
    read = await readAccounts(pro, toRequest(rpc), targets, { minContextSlot });
  } catch (e) {
    for (const t of targets) out.set(t.position, failure(t.position, "rpc", String(e?.message ?? e).replace(/https?:\/\/\S+/g, "<url>")));
    return out;
  }
  Object.assign(out, { slot: read.slot, slot_max: read.slot_max, calls: read.calls });
  const client = await createProClient({ request: offline, snapshot: read.accounts, slot: read.slot });
  for (const { position } of targets) {
    if (read.unsure.has(position)) { out.set(position, failure(position, "rpc", UNSURE)); continue; }
    if (isGone(read.accounts.get(position))) { _deps.delete(position); continue; }
    out.set(position, (await itemOrError({ pro, client, accounts: read.accounts, slot: read.slot, position, owner })).item);
  }
  return out;
}
const offline = async (method) => { throw new Error(`${method}: the read did not cover an account`); };

// ─── For tx.js ───────────────────────────────────────────────────────────────

/** One position with its decoded accounts: { status: "ok", item, side, decoded, accounts, slot } | { status: "gone", slot } | { status: <error>, detail }. Throws on a failed request. */
export async function loadProPosition({ request, position, pool = null, owner, extra = [], minContextSlot = null }) {
  const { pro } = await loadProSdk();
  const read = await readAccounts(pro, request, [{ position, pool }], { extra, minContextSlot });
  if (read.unsure.has(position)) throw new Error(UNSURE);
  if (isGone(read.accounts.get(position))) return { status: "gone", slot: read.slot };
  const client = await createProClient({ request: offline, snapshot: read.accounts, slot: read.slot });
  const got = await itemOrError({ pro, client, accounts: read.accounts, slot: read.slot, position, owner });
  if (got.item.error) return { status: got.item.error, detail: got.item.detail };
  return { status: "ok", ...got, accounts: read.accounts, slot: read.slot };
}

/** A pool with its mints and gates: { info, side, accounts, slot }, or { problem } when the account is not a readable pool. Throws on a failed request. */
export async function loadProPool({ request, pool, owner, extra = [], minContextSlot = null }) {
  const { pro } = await loadProSdk();
  const first = await fetchRawAccounts(request, [...poolSideKeys(pool), ...extra], { minContextSlot });
  const raw = first.accounts.get(pool);
  if (!raw) return { problem: "the pool account does not exist" };
  let mints;
  try { const p = decodePool(pro, raw); mints = [p.tokenXMint, p.tokenYMint]; } catch (e) { return { problem: e.message }; }
  const read = await fetchRawAccounts(request, [...first.accounts.keys(), ...mints], { minContextSlot });
  try {
    const side = decodePoolSide(pro, { accounts: read.accounts, address: pool, owner });
    return { info: { pool, ...commonFields(side, read.slot) }, side, accounts: read.accounts, slot: read.slot };
  } catch (e) { return { problem: e.message }; }
}
