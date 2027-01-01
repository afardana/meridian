// DLMM Pro venue module, offline: real accounts and API rows (test/fixtures/dlmm-pro.json) behind
// a fake RPC function. Any request the fixture does not cover fails the test.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { Keypair, PublicKey, Transaction } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { toWeb3Instruction, loadProSdk, toRequest, PRO_PROGRAM_ID } from "../venues/dlmm-pro/sdk.js";
import { readProPositions, discoverProPositions, forgetProReadCaches, proPositionAddress, afterTransferFee, CLOCK, CIRCUIT_BREAKER } from "../venues/dlmm-pro/read.js";
import * as B from "../venues/dlmm-pro/bins.js";
import * as A from "../venues/dlmm-pro/api.js";
import { buildProClose, buildProClaim, buildProOpen, priceBand, wireBytes, MAX_TX_BYTES } from "../venues/dlmm-pro/tx.js";

const FX = JSON.parse(fs.readFileSync(new URL("./fixtures/dlmm-pro.json", import.meta.url)));
const OWNER = FX.owner;
const SOL = "So11111111111111111111111111111111111111112";
const T22 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const SYSTEM = "11111111111111111111111111111111";
const raw = (owner, data) => ({ owner, data: [Buffer.from(data).toString("base64"), "base64"], lamports: 1, executable: false, rentEpoch: 0, space: data.length });
const bytes = (a) => Buffer.from(a.data[0], "base64");
const nftMintOf = (c) => new PublicKey(bytes(c.accounts[c.position]).subarray(40, 72)).toBase58();
const ataOf = (mint, program) => getAssociatedTokenAddressSync(new PublicKey(mint), new PublicKey(OWNER), true, new PublicKey(program)).toBase58();
function nftAccount(mint, owner = OWNER, amount = 1n) {
  const d = Buffer.alloc(165);
  new PublicKey(mint).toBuffer().copy(d, 0); new PublicKey(owner).toBuffer().copy(d, 32); d.writeBigUInt64LE(amount, 64); d[108] = 1;
  return raw(T22, d);
}

/** A chain holding one fixture case, the test wallet as the NFT's holder. */
function chain(name, { edit = null, sim = null } = {}) {
  const c = structuredClone(FX.cases[name]);
  const accounts = new Map(Object.entries(c.accounts));
  const mint = nftMintOf(c);
  const nft = ataOf(mint, T22);
  accounts.set(nft, nftAccount(mint));
  edit?.(accounts, c);
  const calls = [];
  const sims = [];
  const rpc = async (method, params) => {
    calls.push(method);
    if (method === "getMultipleAccounts") return { context: { slot: c.slot }, value: params[0].map((k) => accounts.get(k) ?? null) };
    if (method === "simulateTransaction") {
      const tx = Transaction.from(Buffer.from(params[0], "base64"));
      assert.equal(params[1].sigVerify, false);
      sims.push(tx);
      return { context: { slot: c.slot }, value: { err: null, unitsConsumed: 100_000, logs: [], ...(sim?.(tx, sims.length) ?? {}) } };
    }
    throw new Error(`unexpected request ${method}`);
  };
  return { ...c, rpc, calls, sims, accounts, mint, nft };
}
const edited = (accounts, key, fn) => { const a = accounts.get(key); const d = bytes(a); fn(d); accounts.set(key, { ...a, data: [d.toString("base64"), "base64"] }); };
const instructionNames = async (tx) => {
  const { pro } = await loadProSdk();
  return tx.instructions.map((ix) => (ix.programId.toBase58() === PRO_PROGRAM_ID
    ? pro.DlmmProInstruction[pro.identifyDlmmProInstruction({ data: new Uint8Array(ix.data) })]
    : ix.programId.toBase58().slice(0, 6)));
};
beforeEach(() => forgetProReadCaches());

// ─── bins ────────────────────────────────────────────────────────────────────

test("priceBin is exact on every 1 % step and just under it", () => {
  for (let n = -3000; n <= 3000; n++) {
    for (const p of [Math.pow(1.01, n), Math.exp(n * Math.log(1.01)), Math.pow(1.01, n + 1) / 1.01]) assert.equal(B.priceBin(p), n, `step ${n}`);
    assert.equal(B.priceBin(Math.pow(1.01, n) * (1 - 1e-9)), n - 1);
    assert.equal(B.priceBin(Math.pow(1.01, n) * 1.005), n);
    assert.equal(B.topBin(Math.pow(1.01, n)), n - 1, "the top of a range is exclusive");
    assert.equal(B.topBin(Math.pow(1.01, n) * 1.005), n);
  }
  for (const bad of [0, -1, NaN, Infinity, null, undefined, "x"]) assert.equal(B.priceBin(bad), null);
});

test("ticks and prices round trip, with decimals", () => {
  for (const [dx, dy] of [[6, 9], [9, 6], [8, 9], [0, 0]]) {
    for (let t = -400000; t <= 400000; t += 7919) assert.equal(B.priceToTick(B.tickToPrice(t, dx, dy), dx, dy), t, `tick ${t}`);
  }
  assert.ok(Math.abs(B.sqrtPriceToPrice((1n << 64n).toString(), 6, 9) - 1e-3) < 1e-15);
});

test("rangeView: side comes from the prices, also where the steps coincide, and a gap has no side", () => {
  const r = [{ lower_price: 1, upper_price: 1.5 }, { lower_price: 2, upper_price: 3 }];
  const at = (p) => { const v = B.rangeView(r, p); return [v.side, v.in_range, v.bins_outside]; };
  assert.deepEqual(at(1), ["in", true, 0]);
  assert.deepEqual(at(1.5), ["gap", false, 0]);
  assert.deepEqual(at(2.5), ["in", true, 0]);
  assert.deepEqual(at(0.9999), ["below", false, 1]);
  assert.equal(at(3)[0], "above");
  const top = B.rangeView(r, 3.0001);
  assert.equal(top.active_bin, top.upper_bin, "3.0001 is in the same 1 % step as the top edge");
  assert.equal(top.bins_outside, 1, "but it is outside");
  assert.equal(B.rangeView(r, 3 * 1.01 ** 25).bins_outside, 25);
  assert.equal(B.rangeView([], 1), null);
  assert.equal(B.rangeView(r, NaN), null);
});

test("rangeForBins gives usable ticks: SOL only under the price, or around it", () => {
  for (const spacing of [1, 64, 128, 256]) {
    for (const tick of [-53605, -1, 0, 1, 51234, 256 * 7]) {
      const one = B.rangeForBins({ tick, tickSpacing: spacing, binsBelow: 50 });
      assert.ok(one.upper_tick <= tick && tick - one.upper_tick < spacing && one.lower_tick < one.upper_tick);
      const two = B.rangeForBins({ tick, tickSpacing: spacing, binsBelow: 20, binsAbove: 5 });
      assert.ok(two.lower_tick < tick && two.upper_tick > tick);
      for (const t of Object.values(one).concat(Object.values(two))) assert.equal(Math.abs(t % spacing), 0);
    }
  }
});

// ─── read ────────────────────────────────────────────────────────────────────

/** Fee growth inside a range by the textbook formula, independent of the SDK's service. */
async function feesByHand(c) {
  const { pro } = await loadProSdk();
  const pool = pro.getPoolDecoder().decode(bytes(c.accounts[c.pool]));
  const slots = pro.decodePositionsFromData(bytes(c.accounts[c.position]), false);
  const ticks = new Map();
  for (const k of await pro.tickArraysForRanges(c.pool, slots, pool.tickSpacing)) for (const t of pro.decodeTicksFromData(bytes(c.accounts[k]), false)) ticks.set(t.tickId, t);
  const M = (1n << 128n) - 1n;
  return slots.map((s) => ["X", "Y"].map((side) => {
    const g = pool[`feeGrowthGlobal${side}`];
    const [lo, hi] = [ticks.get(s.tickLowerId)[`feeGrowthOutside${side}`], ticks.get(s.tickUpperId)[`feeGrowthOutside${side}`]];
    const below = pool.tickCurrentId >= s.tickLowerId ? lo : (g - lo) & M;
    const above = pool.tickCurrentId < s.tickUpperId ? hi : (g - hi) & M;
    const liquidity = s.unlockedLiquidity + s.permanentLockedLiquidity + s.vestingLiquidity;
    return s[`feePending${side}`] + ((liquidity * ((g - below - above - s[`feeGrowthCheckpoint${side}`]) & M)) >> 64n);
  }));
}

for (const name of ["one_range", "one_range_in", "many_ranges"]) {
  test(`read ${name}: fees equal the hand-computed growth, and Meteora's figures of the same moment`, async () => {
    const c = chain(name);
    const p = (await readProPositions({ rpc: c.rpc, positions: [{ position: c.position, pool: c.pool }] })).get(c.position);
    assert.equal(p.error, undefined, p.detail);
    const hand = await feesByHand(FX.cases[name]);
    assert.deepEqual(p.ranges.map((r) => [r.fee_x_raw, r.fee_y_raw]), hand.map((f) => f.map(String)));
    assert.equal(p.fee_x_raw, String(hand.reduce((s, f) => s + f[0], 0n)));
    assert.equal(p.nft_mint, c.mint);
    assert.equal(proPositionAddress(p.nft_mint), c.position);
    const api = c.api && A.mapProPosition(c.api.data.find((r) => r.position_address === c.position));
    if (!api) return;
    const u = api.unrealizedPnl;
    for (const [ours, theirs, digits] of [[p.amount_x, u.balanceTokenX.amount, 1e-5], [p.amount_y, u.balanceTokenY.amount, 1e-8], [p.fee_x, u.unclaimedFeeTokenX.amount, 1e-6], [p.fee_y, u.unclaimedFeeTokenY.amount, 1e-9]]) {
      assert.ok(Math.abs(ours - theirs) <= digits, `${ours} vs ${theirs}`);
    }
    // Meteora values token X at a market price: with that price the PnL is its own to 0.001 pp.
    const priceX = u.balanceTokenX.amountSol / u.balanceTokenX.amount;
    const dep = api.allTimeDeposits.total.sol;
    const pct = ((p.amount_x + p.fee_x) * priceX + p.amount_y + p.fee_y + api.allTimeWithdrawals.total.sol + api.allTimeFees.total.sol - dep) / dep * 100;
    assert.ok(Math.abs(pct - api.pnlSolPctChange) < 1e-3, `${pct} vs ${api.pnlSolPctChange}`);
  });
}

test("one request in the steady state, and every account from the same answer", async () => {
  const c = chain("many_ranges");
  const first = await readProPositions({ rpc: c.rpc, positions: [{ position: c.position, pool: c.pool }] });
  assert.equal(first.calls, 2);
  c.calls.length = 0;
  const next = await readProPositions({ rpc: c.rpc, positions: [c.position] });
  assert.deepEqual(c.calls, ["getMultipleAccounts"]);
  assert.deepEqual(next.get(c.position), first.get(c.position));
  forgetProReadCaches();
  assert.equal((await readProPositions({ rpc: c.rpc, positions: [c.position] })).calls, 3, "without the pool address");
});

test("gone, unreadable, unknown layout and wrong program are told apart", async () => {
  const read = async (edit, rpcOf = (c) => c.rpc) => {
    forgetProReadCaches();
    const c = chain("one_range_in", { edit });
    const m = await readProPositions({ rpc: rpcOf(c), positions: [{ position: c.position, pool: c.pool }] });
    return m.has(c.position) ? m.get(c.position).error ?? "ok" : "gone";
  };
  const { position, pool } = FX.cases.one_range_in;
  const array = Object.entries(FX.cases.one_range_in.accounts).find(([, a]) => a?.owner === PRO_PROGRAM_ID && bytes(a)[0] === 69)[0];
  assert.equal(await read(null), "ok");
  assert.equal(await read((a) => a.delete(position)), "gone");
  assert.equal(await read((a) => a.set(position, raw(SYSTEM, []))), "gone", "lamports sent to a closed account");
  assert.equal(await read((a) => a.set(position, raw(SYSTEM, [1]))), "wrong_owner");
  assert.equal(await read((a) => a.set(position, { ...a.get(position), owner: T22 })), "wrong_owner");
  assert.equal(await read((a) => edited(a, position, (d) => { d[0] ^= 1; })), "unknown_layout");
  assert.equal(await read((a) => a.set(position, raw(PRO_PROGRAM_ID, Buffer.concat([bytes(a.get(position)), Buffer.alloc(8)])))), "unknown_layout");
  assert.equal(await read((a) => a.set(pool, raw(PRO_PROGRAM_ID, Buffer.concat([bytes(a.get(pool)), Buffer.alloc(8)])))), "unknown_layout");
  assert.equal(await read((a) => a.delete(pool)), "unreadable");
  assert.equal(await read((a) => a.delete(array)), "unreadable");
  assert.equal(await read((a) => a.delete(CLOCK)), "unreadable");
  assert.equal(await read(null, () => async () => { throw new Error("429 from https://host/?key=abc"); }), "rpc");
  assert.equal(await read(null, () => async () => ({ context: { slot: 1 }, value: [] })), "rpc", "a short answer");
  assert.equal(await read(null, () => async (m, p) => ({ context: { slot: 1 }, value: p[0].map(() => undefined) })), "rpc", "undefined is not 'no account'");
  const m = await readProPositions({ rpc: async () => { throw new Error("429 from https://host/?key=abc"); }, positions: [position] });
  assert.ok(!m.get(position).detail.includes("key"), "no URL in an error");
});

test("a position with a gap: empty ranges do not count, and the price between two funded ones is a gap", async () => {
  const c0 = chain("many_ranges");
  const p0 = (await readProPositions({ rpc: c0.rpc, positions: [c0.position] })).get(c0.position);
  assert.equal(p0.side, "in");
  const active = p0.ranges.filter((r) => r.in_range).map((r) => r.index); // layered ranges overlap
  forgetProReadCaches();
  const empty = (indexes) => chain("many_ranges", { edit: (a, c) => edited(a, c.position, (d) => { for (const i of indexes) d.fill(0, 144 + 128 * i, 144 + 128 * i + 16); }) });
  const gap = empty(active);
  const p = (await readProPositions({ rpc: gap.rpc, positions: [gap.position] })).get(gap.position);
  assert.equal(p.error, undefined, p.detail);
  assert.deepEqual([p.side, p.in_range, p.bins_outside, p.lower_bin, p.upper_bin], ["gap", false, 0, p0.lower_bin, p0.upper_bin]);
  const above = p0.ranges.filter((r) => r.upper_price > p0.price).map((r) => r.index);
  const below = empty(above);
  const q = (await readProPositions({ rpc: below.rpc, positions: [below.position] })).get(below.position);
  assert.equal(q.side, "above");
  assert.ok(q.upper_bin < p0.upper_bin && q.bins_outside >= 1);
});

test("locked and vesting liquidity is reported and comes out only in its free part; a run-out schedule closes", async () => {
  const lock = (offset, schedule = null) => chain("one_range_in", { edit: (a, c) => edited(a, c.position, (d) => {
    const total = d.readBigUInt64LE(144);
    d.writeBigUInt64LE(total / 2n, 144);
    d.writeBigUInt64LE(total - total / 2n, 144 + offset);
    schedule?.(d);
  }) });
  const look = async (c) => { forgetProReadCaches(); return (await readProPositions({ rpc: c.rpc, positions: [c.position] })).get(c.position); };
  const plain = await look(chain("one_range_in"));
  const forever = lock(16);
  const p = await look(forever);
  assert.equal(p.has_permanent_lock, true);
  assert.ok(Math.abs(p.locked_pct - 50) < 0.1);
  assert.equal(p.amount_y_raw, plain.amount_y_raw, "locked liquidity still has its value");
  const half = await buildProClose({ rpc: forever.rpc, owner: OWNER, position: forever.position });
  assert.deepEqual([half.ok, half.partial, half.withdraws.fees], [true, "position_left_open", true], half.reason);
  assert.match(half.why, /locked, part of it for good/);
  assert.ok(Math.abs(half.withdraws.x / p.amount_x - 0.5) < 1e-6 && Math.abs(half.withdraws.y / p.amount_y - 0.5) < 1e-6);
  assert.ok(!(await instructionNames(half.transactions[0].transaction)).includes("ClosePosition"));
  const all = chain("one_range_in", { edit: (a, c) => edited(a, c.position, (d) => { d.copy(d, 160, 144, 160); d.fill(0, 144, 160); }) });
  const refused = await buildProClose({ rpc: all.rpc, owner: OWNER, position: all.position });
  assert.deepEqual([refused.ok, refused.code, refused.emptied], [false, "locked", true]);
  // header: vesting at 120 = cliff u64, period u64, 3 × u16, initialize u8
  const schedule = (cliff) => (d) => { const at = 144 - 24; d.writeBigUInt64LE(cliff, at); d.writeBigUInt64LE(10n, at + 8); d.writeUInt16LE(3, at + 20); d[at + 22] = 1; };
  const running = lock(32, schedule(1n << 62n));
  assert.equal((await look(running)).has_vesting_lock, true);
  assert.equal((await buildProClose({ rpc: running.rpc, owner: OWNER, position: running.position })).partial, "position_left_open");
  const over = lock(32, schedule(1n));
  assert.equal((await look(over)).has_vesting_lock, false);
  assert.equal((await buildProClose({ rpc: over.rpc, owner: OWNER, position: over.position })).ok, true);
});

test("one pass that saw the position beats a later, lagging answer: never gone", async () => {
  const c = chain("one_range_in");
  let n = 0;
  const lagging = (slotOf) => async (m, p) => {
    const r = await c.rpc(m, p);
    if (m !== "getMultipleAccounts" || ++n === 1) return { ...r, context: { slot: 900 } };
    return { context: { slot: slotOf }, value: p[0].map((k, i) => (k === c.position ? null : r.value[i])) };
  };
  for (const slot of [800, 950]) {
    forgetProReadCaches(); n = 0;
    const at = (await readProPositions({ rpc: lagging(slot), positions: [c.position] })).get(c.position);
    assert.equal(at?.error, "rpc", `slot ${slot}`);
    forgetProReadCaches(); n = 0;
    await assert.rejects(buildProClose({ rpc: lagging(slot), owner: OWNER, position: c.position }), /disagree/);
  }
  // the builders hand the slot they need to the node
  const asked = [];
  await buildProClose({ rpc: (m, p) => { if (m === "getMultipleAccounts") asked.push(p[1].minContextSlot); return c.rpc(m, p); }, owner: OWNER, position: c.position, minContextSlot: 77 });
  assert.ok(asked[0] === 77);
});

test("only the closing part is refused: the liquidity still comes out, without the fees when the claim is refused too", async () => {
  const off = (...bad) => chain("one_range_in", { sim: (tx) => { const list = tx.instructions.map((ix) => ix.data.subarray(0, 8).toString("hex")); return bad.some((b) => list.includes(b)) ? { err: { InstructionError: [3, { Custom: 6053 }] } } : {}; } });
  const { pro } = await loadProSdk();
  const id = (name) => Buffer.from(pro[`get${name}DiscriminatorBytes`]()).toString("hex");
  const close = async (c) => { const r = await buildProClose({ rpc: c.rpc, owner: OWNER, position: c.position }); return [r.partial, r.withdraws?.fees, r.ok && (await instructionNames(r.transactions[0].transaction)).filter((n) => /Claim|Close|Remove/.test(n))]; };
  assert.deepEqual(await close(off(id("ClosePosition"))), ["position_left_open", true, ["RemoveLiquidityByBps", "ClaimFee"]]);
  assert.deepEqual(await close(off(id("ClosePosition"), id("ClaimFee"))), ["position_left_open", false, ["RemoveLiquidityByBps"]]);
  assert.deepEqual(await close(off(id("RemoveLiquidityByBps"))), [undefined, undefined, false]);
});

test("discovery: an account the node could not parse is decoded or fails the listing, never skipped", async () => {
  const c = chain("one_range_in");
  const list = (data) => async (m, p) => (m === "getTokenAccountsByOwner" ? { value: [{ pubkey: c.nft, account: { data } }] } : c.rpc(m, p));
  assert.equal((await discoverProPositions({ rpc: list(nftAccount(c.mint).data), owner: OWNER }))[0].position, c.position);
  forgetProReadCaches();
  for (const bad of [["AAAA", "base64"], ["x", "base58"], null, {}]) await assert.rejects(discoverProPositions({ rpc: list(bad), owner: OWNER }), /unreadable/);
});

test("discovery: position NFTs only, one scan plus one read, then from the cache", async () => {
  const c = chain("one_range_in");
  const other = Keypair.generate().publicKey.toBase58();
  const token = (mint, amount, decimals) => ({ pubkey: `acct-${mint}`, account: { data: { parsed: { info: { mint, tokenAmount: { amount, decimals } } } } } });
  const list = [token(c.mint, "1", 0), token(other, "1", 0), token("fungible", "1", 6), token("empty", "0", 0)];
  const calls = [];
  const rpc = async (m, p) => { calls.push(m); return m === "getTokenAccountsByOwner" ? { value: list } : c.rpc(m, p); };
  const t0 = 1_000_000_000;
  assert.deepEqual(await discoverProPositions({ rpc, owner: OWNER, now: t0 }), [{ position: c.position, nft_mint: c.mint, nft_account: `acct-${c.mint}`, pool: c.pool }]);
  assert.deepEqual(calls, ["getTokenAccountsByOwner", "getMultipleAccounts"]);
  await discoverProPositions({ rpc, owner: OWNER, now: t0 + 60_000 });
  assert.equal(calls.length, 4, "an NFT without an account is looked at again while it is new");
  await discoverProPositions({ rpc, owner: OWNER, now: t0 + 3 * 60_000 });
  assert.equal(calls.length, 5, "then only the scan");
  await discoverProPositions({ rpc, owner: OWNER, now: t0 + 5 * 60_000, maxAgeMs: 5 * 60_000 });
  assert.equal(calls.length, 5, "answered from the last scan");
  c.accounts.set(c.position, { ...c.accounts.get(c.position), data: [Buffer.alloc(300).toString("base64"), "base64"] });
  forgetProReadCaches();
  assert.equal((await discoverProPositions({ rpc, owner: OWNER }))[0].error, "unknown_layout");
  await assert.rejects(discoverProPositions({ rpc: async () => ({}), owner: OWNER }), /malformed/);
});

test("the circuit breaker, a closed pool and a launch pool block the right actions", async () => {
  const { pro } = await loadProSdk();
  const breaker = (groups) => (a) => a.set(CIRCUIT_BREAKER, raw(PRO_PROGRAM_ID, pro.getCircuitBreakerEncoder().encode({ disabledActions: groups.reduce((m, g) => m | (1n << BigInt(pro.ActionGroup[g])), 0n), nonce: 1n, padding: Array(6).fill(0n) })));
  const gates = async (edit) => { forgetProReadCaches(); const c = chain("one_range_in", { edit }); return [(await readProPositions({ rpc: c.rpc, positions: [c.position] })).get(c.position).blocked, c]; };
  assert.deepEqual((await gates(null))[0], { open: null, claim: null, close: null });
  const [b, c] = await gates(breaker(["RemoveLiquidity"]));
  assert.match(b.close, /circuit breaker.*RemoveLiquidity/);
  assert.deepEqual([b.open, b.claim], [null, null]);
  // Our reading of the switch vetoes nothing: the chain is asked, and its refusal gets the plain reason.
  assert.equal((await buildProClose({ rpc: c.rpc, owner: OWNER, position: c.position })).ok, true);
  const off = chain("one_range_in", { edit: breaker(["RemoveLiquidity"]), sim: () => ({ err: { InstructionError: [2, { Custom: 6053 }] } }) });
  const no = await buildProClose({ rpc: off.rpc, owner: OWNER, position: off.position });
  assert.deepEqual([no.ok, no.code], [false, "blocked"]); assert.match(no.reason, /circuit breaker/);
  assert.match((await gates(breaker(["ClaimFee"])))[0].claim, /ClaimFee/);
  assert.match((await gates(breaker(["AddLiquidity"])))[0].open, /AddLiquidity/);
  const fields = pro.getPoolDecoder().decode(bytes(FX.cases.one_range_in.accounts[FX.cases.one_range_in.pool]));
  const pool = (change, tail = Buffer.alloc(0)) => (a, k) => a.set(k.pool, raw(PRO_PROGRAM_ID, Buffer.concat([pro.getPoolEncoder().encode({ ...fields, ...change }), tail])));
  const [s] = await gates(pool({ poolStatus: 2 }));
  assert.match(s.open, /deposits switched off/);
  assert.equal(s.close, null);
  const activation = (reached, whitelisted = SYSTEM) => {
    const keys = [SYSTEM, SYSTEM, whitelisted].map((k) => new PublicKey(k).toBuffer());
    return Buffer.concat([...keys, Buffer.alloc(16), Buffer.from([1, reached, ...Array(14).fill(0)])]);
  };
  const [w] = await gates(pool({ extensions: 2 }, activation(0)));
  assert.match(w.close, /withdrawals yet/);
  assert.match(w.open, /deposits yet/);
  assert.deepEqual((await gates(pool({ extensions: 2 }, activation(1))))[0], { open: null, claim: null, close: null });
  const mine = await gates(pool({ extensions: 2 }, activation(0, OWNER)));
  const p = (await readProPositions({ rpc: mine[1].rpc, positions: [mine[1].position], owner: OWNER })).get(mine[1].position);
  assert.equal(p.blocked.close, null, "a whitelisted owner may withdraw");
});

// ─── tx ──────────────────────────────────────────────────────────────────────

test("kit instructions survive the conversion: program, data, order, roles", async () => {
  const { kit } = await loadProSdk();
  const [a, b, c, d, p] = Array.from({ length: 5 }, () => Keypair.generate().publicKey.toBase58());
  const ix = toWeb3Instruction({
    programAddress: p, data: new Uint8Array([1, 2, 255]),
    accounts: [{ address: a, role: kit.AccountRole.READONLY }, { address: b, role: kit.AccountRole.WRITABLE }, { address: c, role: kit.AccountRole.READONLY_SIGNER }, { address: d, role: kit.AccountRole.WRITABLE_SIGNER }],
  });
  assert.equal(ix.programId.toBase58(), p);
  assert.deepEqual([...ix.data], [1, 2, 255]);
  assert.deepEqual(ix.keys.map((k) => [k.pubkey.toBase58(), k.isSigner, k.isWritable]), [[a, false, false], [b, false, true], [c, true, false], [d, true, true]]);
  assert.throws(() => toWeb3Instruction({ programAddress: p, accounts: [{ address: a, role: 0, lookupTableAddress: b, addressIndex: 0 }] }), /lookup/);
  assert.deepEqual([...toWeb3Instruction({ programAddress: p }).data], []);
  assert.throws(() => toRequest({}), TypeError);
});

for (const name of ["one_range_in", "many_ranges"]) {
  test(`close ${name}: one legacy transaction — remove, claim, close, unwrap`, async () => {
    const c = chain(name);
    const r = await buildProClose({ rpc: c.rpc, owner: OWNER, position: c.position, pool: c.pool });
    assert.equal(r.ok, true, r.reason);
    assert.equal(r.transactions.length, 1);
    const [t] = r.transactions;
    const names = await instructionNames(t.transaction);
    assert.deepEqual(names, ["Comput", "AToken", "RemoveLiquidityByBps", "ClaimFee", "ClosePosition", "Tokenk"].flatMap((n) => (n === "AToken" ? names.filter((k) => k === n) : n)));
    assert.ok(t.transaction instanceof Transaction);
    assert.ok(t.bytes <= MAX_TX_BYTES && t.bytes === wireBytes(t.transaction));
    assert.equal(t.compute_limit, 130_000, "100,000 simulated plus the margin");
    assert.equal(t.transaction.feePayer.toBase58(), OWNER);
    assert.deepEqual([...new Set(t.transaction.instructions.flatMap((i) => i.keys.filter((k) => k.isSigner).map((k) => k.pubkey.toBase58())))], [OWNER]);
    const { pro } = await loadProSdk();
    const remove = t.transaction.instructions.find((i) => i.data.subarray(0, 8).equals(Buffer.from(pro.getRemoveLiquidityByBpsDiscriminatorBytes())));
    const { parameters } = pro.getRemoveLiquidityByBpsInstructionDataDecoder().decode(new Uint8Array(remove.data));
    assert.equal(parameters.bps, 10_000);
    assert.deepEqual([parameters.minAmountX, parameters.minAmountY], [0n, 0n], "no minimum unless asked for");
    // SOL is unwrapped last: a CloseAccount (9) of the wallet's wSOL account.
    const last = t.transaction.instructions.at(-1);
    assert.deepEqual([...last.data], [9]);
    assert.equal(last.keys[0].pubkey.toBase58(), ataOf(SOL, "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"));
    for (const [slippage_pct, asked] of [["5", true], [5, true], ["soon", false], [0, false], [-1, false], [NaN, false], [{}, false]]) {
      const own = await buildProClose({ rpc: c.rpc, owner: OWNER, position: c.position, slippage_pct });
      const ix = own.transactions[0].transaction.instructions.find((i) => i.data.subarray(0, 8).equals(remove.data.subarray(0, 8)));
      const min = pro.getRemoveLiquidityByBpsInstructionDataDecoder().decode(new Uint8Array(ix.data)).parameters.minAmountX;
      assert.equal(min > 0n && min < BigInt(own.expected.amount_x_raw), asked, `${slippage_pct}`);
    }
  });
}

test("a close that needs too much compute is split from the tail, each part with its own layout version", async () => {
  const c = chain("many_ranges", { sim: (tx, n) => (n === 1 ? { err: { InstructionError: [3, "ProgramFailedToComplete"] }, logs: ["exceeded CUs meter at BPF instruction"] } : {}) });
  const r = await buildProClose({ rpc: c.rpc, owner: OWNER, position: c.position });
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.remaining, 2);
  const { pro } = await loadProSdk();
  const [first, second] = r.transactions.map((t) => t.transaction.instructions);
  const params = (list, name) => list.filter((i) => i.data.subarray(0, 8).equals(Buffer.from(pro[`get${name}DiscriminatorBytes`]())))
    .map((i) => pro[`get${name}InstructionDataDecoder`]().decode(new Uint8Array(i.data)).parameters);
  const [tail] = params(first, "RemoveLiquidityByBps");
  const [head] = params(second, "RemoveLiquidityByBps");
  const [gone] = params(first, "RemovePosition");
  const [low, high] = [head.bitmap.value, tail.bitmap.value];
  assert.equal(low & high, 0n);
  assert.equal(low | high, (1n << 45n) - 1n);
  assert.ok(high > low, "the highest ranges go first");
  assert.equal(gone.bitmap, high);
  assert.equal(params(second, "RemovePosition").length, 0);
  assert.equal(head.expectedLayoutVersion.value, tail.expectedLayoutVersion.value + 1);
  assert.deepEqual(r.transactions.map((t) => t.simulated), [true, false]);
  assert.equal(r.transactions[1].compute_limit, 1_400_000);
});

test("close and claim refuse with a plain reason", async () => {
  const c = chain("one_range_in");
  const at = { owner: OWNER, position: c.position };
  const code = async (ch, more = {}) => { forgetProReadCaches(); return (await buildProClose({ rpc: ch.rpc, ...at, ...more })).code; };
  assert.equal(await code(chain("one_range_in", { edit: (a) => a.delete(c.position) })), "gone");
  assert.equal(await code(chain("one_range_in", { edit: (a) => a.set(c.position, raw(T22, [1])) })), "wrong_owner");
  assert.equal(await code(chain("one_range_in", { edit: (a) => a.delete(c.nft) })), "not_owner");
  assert.equal(await code(chain("one_range_in", { edit: (a) => a.set(c.nft, nftAccount(c.mint, SYSTEM)) })), "not_owner");
  assert.equal(await code(chain("one_range_in", { edit: (a) => a.set(c.nft, nftAccount(c.mint, OWNER, 0n)) })), "not_owner");
  const failing = chain("one_range_in", { sim: () => ({ err: { InstructionError: [2, { Custom: 6019 }] } }) });
  const r = await buildProClose({ rpc: failing.rpc, ...at });
  assert.deepEqual([r.ok, r.code, r.custom], [false, "simulation_failed", 6019]);
  assert.match(r.reason, /ExceededSlippage/);
  const claim = await buildProClaim({ rpc: c.rpc, ...at });
  const names = await instructionNames(claim.transactions[0].transaction);
  assert.ok(names.indexOf("RefreshFeesAndRewards") >= 0 && names.indexOf("RefreshFeesAndRewards") < names.indexOf("ClaimFee"));
  assert.ok(!names.includes("ClosePosition"));
});

test("open: SOL only, the price band both ways, and what it refuses", async () => {
  const { pro } = await loadProSdk();
  const c = chain("one_range_in");
  const pool = pro.getPoolDecoder().decode(bytes(c.accounts.get(c.pool)));
  const range = B.rangeForBins({ tick: pool.tickCurrentId, tickSpacing: pool.tickSpacing, binsBelow: 50 });
  const nft = Keypair.generate();
  const entry = { rpc: c.rpc, owner: OWNER, pool: c.pool, ...range, amount_y_raw: 1_000_000_000n, price_band_pct: 2, nft_keypair: nft };
  const r = await buildProOpen(entry);
  assert.equal(r.ok, true, r.reason);
  const [t] = r.transactions;
  assert.deepEqual(t.signers, [nft]);
  assert.equal(r.nft_mint, nft.publicKey.toBase58());
  assert.equal(r.position, proPositionAddress(r.nft_mint));
  assert.ok(t.bytes <= MAX_TX_BYTES);
  const names = await instructionNames(t.transaction);
  assert.ok(names.indexOf("OpenPosition") > 0 && names.indexOf("OpenPosition") < names.indexOf("AddLiquidityImbalance"));
  const add = t.transaction.instructions[names.indexOf("AddLiquidityImbalance")];
  const { parameters: p } = pro.getAddLiquidityImbalanceInstructionDataDecoder().decode(new Uint8Array(add.data));
  assert.equal(p.maxAmountX.__option, "None", "a SOL-only deposit can never take token X");
  assert.equal(p.maxAmountY.value, 1_000_000_000n);
  const band = p.slippage.sqrtPriceSlippage.value;
  const pct = (s) => (Number(s) / Number(pool.sqrtPrice)) ** 2 * 100 - 100;
  assert.ok(Math.abs(pct(band.minSqrtPrice) + 2) < 1e-6 && Math.abs(pct(band.maxSqrtPrice) - 2) < 1e-6);
  assert.ok(BigInt(r.expected.amount_y_raw) <= 1_000_000_000n && BigInt(r.expected.amount_y_raw) > 999_999_000n);
  assert.ok(p.slippage.minLiquidity.value > 0n);
  t.transaction.recentBlockhash = SYSTEM;
  t.transaction.partialSign(nft); // the NFT key is a required signer of the built transaction

  const code = async (change) => (await buildProOpen({ ...entry, ...change })).code;
  const moved = (k) => (pool.sqrtPrice * k) / 1000n;
  assert.equal(await code({ reference_sqrt_price: moved(1020n) }), "price_moved");
  assert.equal(await code({ reference_sqrt_price: moved(980n) }), "price_moved");
  assert.equal((await buildProOpen({ ...entry, reference_sqrt_price: moved(1005n) })).ok, true);
  assert.equal(await code({ shape: "curve" }), "shape");
  assert.equal(await code({ amount_y_raw: 0n }), "bad_input");
  assert.equal(await code({ amount_y_raw: 1.5 }), "bad_input");
  assert.equal(await code({ price_band_pct: 0 }), "bad_input");
  assert.equal(await code({ upper_tick: range.upper_tick + 1 }), "bad_range");
  assert.equal(await code({ upper_tick: range.lower_tick }), "bad_range");
  const around = { upper_tick: range.upper_tick + 2 * pool.tickSpacing };
  assert.equal(await code(around), "needs_token_x");
  assert.equal(await code({ lower_tick: range.upper_tick + pool.tickSpacing, ...around }), "bad_range");
  const both = await buildProOpen({ ...entry, ...around, amount_x_raw: 10n ** 11n, price_band_pct: 40 });
  assert.equal(both.ok, true, both.reason);
  assert.deepEqual([BigInt(both.band.min_sqrt_price), BigInt(both.band.max_sqrt_price)], [range.lower_tick, around.upper_tick].map(pro.getSqrtPriceFromTickId).map((s, i) => s - BigInt(i)), "never past an edge of the range");
  const swapped = chain("one_range_in", { edit: (a, k) => a.set(k.pool, raw(PRO_PROGRAM_ID, pro.getPoolEncoder().encode({ ...pool, tokenXMint: pool.tokenYMint, tokenYMint: pool.tokenXMint }))) });
  assert.equal((await buildProOpen({ ...entry, rpc: swapped.rpc })).code, "quote");
  assert.equal(await code({ pool: SYSTEM }), "unreadable");
});

test("a mint's transfer fee is taken off as the program does: rounded up, capped", () => {
  const fee = (bps, max) => ({ transferFee: { epoch: 0n, transferFeeBasisPoints: bps, maximumFee: max } });
  assert.equal(afterTransferFee(fee(100, 10n ** 12n), 1001n), 990n);
  assert.equal(afterTransferFee(fee(100, 5n), 100_000n), 99_995n);
  assert.equal(afterTransferFee({ transferFee: null }, 7n), 7n);
});

test("priceBand is exact to the integer root", () => {
  for (const s of [4295048017n, 1264662415527852613n, 1n << 90n]) {
    const { min, max } = priceBand(s, 2);
    for (const [root, k] of [[min, 980_000n], [max, 1_020_000n]]) {
      const target = (s * s * k) / 1_000_000n;
      assert.ok(root * root <= target && (root + 1n) * (root + 1n) > target);
    }
  }
});

// ─── api ─────────────────────────────────────────────────────────────────────

const answer = (body, status = 200) => new Response(JSON.stringify(body), { status });

test("API rows take a DLMM record's names, and missing stays missing", () => {
  const rows = FX.cases.one_range.api.data.map(A.mapProPosition);
  const closed = rows.find((r) => r.isClosed);
  assert.equal(closed.allTimeDeposits.total.sol, 2);
  assert.ok(closed.allTimeWithdrawals.total.sol > 1.9 && closed.closedAt > closed.createdAt);
  assert.ok(Math.abs(closed.allTimeWithdrawals.total.sol + closed.allTimeFees.total.sol - 2 - closed.pnlSol) < 1e-8);
  assert.ok(!("isOutOfRange" in closed) && !("unrealizedPnl" in closed), "null is missing, not false or 0");
  const open = rows.find((r) => !r.isClosed);
  for (const k of ["positionAddress", "poolAddress", "nftMint", "createdAt", "pnlSolPctChange", "feePerTvl24h"]) assert.ok(k in open, k);
  assert.ok(!("closedAt" in open));
  assert.deepEqual(A.mapProPosition({ position_address: "p", pnl_sol: null, fee_per_tvl_24h: "", all_time_deposits: { total: { usd: 1 } } }), { venue: "dlmm_pro", positionAddress: "p", allTimeDeposits: { total: { usd: 1 } } });
  assert.equal(A.mapProPosition({}), null);
  const pool = A.mapProPool(FX.cases.one_range.api_pool);
  assert.deepEqual([pool.tickSpacing, pool.baseFeePct, pool.tokenY.mint], [256, 2, SOL]);
});

test("API: pages are followed, a failed page fails the read, a closed record is waited for", async () => {
  const at = { wallet: OWNER, pool: "pool" };
  const totals = Object.fromEntries(["deposits", "withdrawals", "fees"].map((k) => [`all_time_${k}`, { total: { sol: 1, usd: 60 } }]));
  let bare = false;
  const pages = (fail = null) => async (url) => {
    const page = Number(new URL(url).searchParams.get("page"));
    return page === fail ? answer({}, 500) : answer({ pages: 2, data: [{ position_address: `p${page}`, is_closed: page === 2, ...(bare ? {} : totals) }] });
  };
  assert.deepEqual((await A.fetchProPositions({ ...at, fetchImpl: pages() })).map((r) => r.positionAddress), ["p1", "p2"]);
  const full = Array.from({ length: 100 }, (_, i) => ({ position_address: `q${i}` }));
  await assert.rejects(A.fetchProPositions({ ...at, fetchImpl: async () => answer({ data: full }) }), /page count/);
  await assert.rejects(A.fetchProPositions({ ...at, fetchImpl: async () => answer({ pages: 1, data: [{ is_closed: false }] }) }), /without a position address/);
  await assert.rejects(A.fetchProPositions({ ...at, fetchImpl: pages(2) }), /HTTP 500/);
  await assert.rejects(A.fetchProPositions({ ...at, fetchImpl: async () => answer({}) }), /malformed/);
  assert.equal(await A.fetchProClosedRecord({ ...at, position: "p1", fetchImpl: pages() }), null);
  assert.equal((await A.fetchProClosedRecord({ ...at, position: "p2", fetchImpl: pages() })).positionAddress, "p2");
  bare = true;
  assert.equal(await A.fetchProClosedRecord({ ...at, position: "p2", fetchImpl: pages() }), null, "closed, but without its totals: not yet");
  assert.equal(await A.fetchProPool({ pool: "x", fetchImpl: async () => answer({}, 404) }), null);
  await assert.rejects(A.fetchProPool({ pool: "x", fetchImpl: async () => answer({}, 500) }), /HTTP 500/);
  await assert.rejects(A.fetchProPool({ pool: "x", timeoutMs: 20, fetchImpl: () => new Promise(() => {}) }), /within 20 ms/);
});

// ─── loading ─────────────────────────────────────────────────────────────────

test("importing the module loads neither the SDK nor kit, and only sdk.js names them", () => {
  const dir = new URL("../venues/dlmm-pro/", import.meta.url);
  for (const f of fs.readdirSync(dir)) {
    if (f !== "sdk.js") assert.ok(!/from "@solana\/kit|dlmm-pro-sdk|@solana-program/.test(fs.readFileSync(new URL(f, dir), "utf8")), f);
  }
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", `
    for (const f of ["read", "tx", "api", "bins"]) await import(new URL(f + ".js", "${dir}").href);
    const { proSdkLoaded } = await import(new URL("sdk.js", "${dir}").href);
    console.log("loaded:" + proSdkLoaded());`], { encoding: "utf8" });
  assert.match(out, /loaded:false/);
});
