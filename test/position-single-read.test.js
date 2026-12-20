// Efficiency review R1 (2026-12-01): the known-position read fetches the position accounts and,
// when every position has a remembered pool + bin-array key set, the clock, pools and bin arrays
// in ONE getMultipleAccounts. The map it builds (what buildPositionsFromMap values) must equal the
// one the old two-call read builds from the same account state, and it must never use more calls.
process.env.OPENAI_API_KEY = "mock-key";
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";

import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { PublicKey } from "@solana/web3.js";
import { MintLayout, TOKEN_PROGRAM_ID, MINT_SIZE } from "@solana/spl-token";

const {
  buildPositionMapFromAccounts,
  setPositionReadDepsForTests,
  resetPositionReadCachesForTests,
  invalidatePositionPnlCache,
} = await import("../tools/pnl.js");

const CLOCK = "SysvarC1ock11111111111111111111111111111111";
const PROGRAM_ID = new PublicKey("LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo");
const BINS_PER_ARRAY = 70;

const keyOf = (seed) => new PublicKey(createHash("sha256").update(String(seed)).digest());
const jsonInfo = (obj) => ({ data: Buffer.from(JSON.stringify(obj)), owner: PROGRAM_ID, lamports: 1, executable: false });

// ── chain state ────────────────────────────────────────────────────────────
let state; // base58 -> AccountInfo
let calls; // [{ method, keys: [base58] }]
let failOnCall; // 1-based call number to throw on, or null
let derivations;
let afterCall = null; // (callNumber) => void, runs after a fake RPC call has answered

function mintInfo(decimals) {
  const data = Buffer.alloc(MINT_SIZE);
  MintLayout.encode({
    mintAuthorityOption: 0, mintAuthority: PublicKey.default, supply: 1_000_000n, decimals,
    isInitialized: true, freezeAuthorityOption: 0, freezeAuthority: PublicKey.default,
  }, data);
  return { data, owner: TOKEN_PROGRAM_ID, lamports: 1, executable: false };
}
function binArrayKey(pool, index) { return keyOf(`bin:${pool}:${index}`); }
const arrayIndex = (bin) => Math.floor(bin / BINS_PER_ARRAY);

function addPool(name, { decX = 6, decY = 9, withBins = [-10, 10] } = {}) {
  const pool = keyOf(`pool:${name}`).toBase58();
  const mintX = keyOf(`mintX:${name}`).toBase58();
  const mintY = keyOf("mint:SOL").toBase58();
  state.set(mintX, mintInfo(decX));
  state.set(mintY, mintInfo(decY));
  state.set(pool, jsonInfo({ kind: "lbPair", name, tokenXMint: mintX, tokenYMint: mintY, activeId: 3 }));
  for (let i = withBins[0]; i <= withBins[1]; i++) {
    state.set(binArrayKey(pool, i).toBase58(), jsonInfo({ kind: "binArray", pool, index: i, liquidity: (i + 100) * 7 + name.length }));
  }
  return pool;
}
function setPosition(name, pool, lower, upper, owner = "wallet") {
  const address = keyOf(`pos:${name}`).toBase58();
  state.set(address, jsonInfo({ kind: "position", lbPair: pool, lower, upper, owner, shares: name.length }));
  return address;
}

// ── fake SDK (deterministic function of the account data handed to it) ───
const fakeDlmm = {
  ClockLayout: { decode: (data) => JSON.parse(Buffer.from(data).toString()) },
  createProgram: () => ({ programId: PROGRAM_ID }),
  decodeAccount: (_program, type, data) => {
    const obj = JSON.parse(Buffer.from(data).toString());
    if (obj.kind !== type) throw new Error(`not a ${type}`);
    if (type === "lbPair") {
      return { ...obj, tokenXMint: new PublicKey(obj.tokenXMint), tokenYMint: new PublicKey(obj.tokenYMint), rewardInfos: [] };
    }
    return obj;
  },
  wrapPosition: (_program, address, info) => {
    const obj = JSON.parse(Buffer.from(info.data).toString());
    if (obj.kind !== "position") throw new Error("not a position");
    const pool = new PublicKey(obj.lbPair);
    return {
      address,
      raw: obj,
      lbPair: () => pool,
      owner: () => keyOf(obj.owner),
      lowerBinId: () => ({ toString: () => String(obj.lower) }),
      upperBinId: () => ({ toString: () => String(obj.upper) }),
      getBinArrayKeysCoverage: () => {
        derivations++;
        const out = [];
        for (let i = arrayIndex(obj.lower); i <= arrayIndex(obj.upper); i++) out.push(binArrayKey(obj.lbPair, i));
        return out;
      },
    };
  },
  default: {
    processPosition: async (_program, lbPair, clock, wrapper, tokenX, tokenY, r0, r1, binMap) => {
      if (binMap.size === 0) return null;
      return {
        pool: lbPair.name,
        activeId: lbPair.activeId,
        slot: clock.slot,
        range: [wrapper.raw.lower, wrapper.raw.upper],
        shares: wrapper.raw.shares,
        decimals: [tokenX.decimals, tokenY.decimals],
        rewards: [r0, r1],
        bins: [...binMap.entries()].map(([k, v]) => [k, v.index, v.liquidity]),
      };
    },
  },
};

const fakeConnection = {
  getMultipleAccountsInfo: async (keys) => keys.map((k) => state.get(k.toBase58()) ?? null),
};
async function fakeCallRpc(operation, meta) {
  const record = { method: meta?.method, keys: null };
  calls.push(record);
  if (failOnCall === calls.length) throw new Error(`rpc failure on call ${calls.length}`);
  const answer = await operation({
    getMultipleAccountsInfo: async (keys, commitment) => {
      assert.equal(commitment, "confirmed");
      record.keys = keys.map((k) => k.toBase58());
      return fakeConnection.getMultipleAccountsInfo(keys);
    },
  });
  if (afterCall) afterCall(calls.length);
  return answer;
}

beforeEach(() => {
  state = new Map();
  state.set(CLOCK, jsonInfo({ kind: "clock", slot: 4242, unixTimestamp: 1_764_000_000 }));
  calls = [];
  failOnCall = null;
  derivations = 0;
  afterCall = null;
  resetPositionReadCachesForTests();
  setPositionReadDepsForTests({ callRpc: fakeCallRpc, dlmm: fakeDlmm, connection: fakeConnection });
});
after(() => setPositionReadDepsForTests(null));

const flatten = (map) => [...map.entries()].map(([pool, entry]) => [pool, entry.publicKey.toBase58(),
  entry.lbPairPositionsData.map((row) => [row.publicKey.toBase58(), row.positionData])]);

/** Read with the new path, then the old two-call path, on the same state; compare. */
async function compare(addresses, opts = {}) {
  calls = [];
  const fresh = await buildPositionMapFromAccounts(addresses, opts);
  const newCalls = calls;
  calls = [];
  const old = await buildPositionMapFromAccounts(addresses, { ...opts, singleRead: false });
  const oldCalls = calls;
  calls = [];
  assert.deepStrictEqual(fresh, old);
  assert.deepStrictEqual(flatten(fresh), flatten(old));
  assert.ok(newCalls.length <= oldCalls.length, `new ${newCalls.length} > old ${oldCalls.length}`);
  return { fresh, newCalls, oldCalls };
}
async function warm(addresses) {
  calls = [];
  await buildPositionMapFromAccounts(addresses);
  const n = calls.length;
  calls = [];
  return n;
}

function book(nPositions, nPools) {
  const pools = [];
  for (let i = 0; i < nPools; i++) pools.push(addPool(`P${i}`));
  const addresses = [];
  for (let i = 0; i < nPositions; i++) {
    const lower = -40 + i * 13;
    addresses.push(setPosition(`p${i}`, pools[i % nPools], lower, lower + 68));
  }
  return { pools, addresses };
}

for (const [n, pools] of [[1, 1], [3, 3], [8, 4]]) {
  test(`steady state, ${n} position(s) in ${pools} pool(s): one call, same map as two calls`, async () => {
    const { addresses } = book(n, pools);
    assert.equal(await warm(addresses), 3, "cold: positions, then pools/bins, then mints");
    const { fresh, newCalls, oldCalls } = await compare(addresses);
    assert.equal(newCalls.length, 1);
    assert.equal(oldCalls.length, 2);
    assert.equal(newCalls[0].method, "getMultipleAccounts");
    assert.ok(newCalls[0].keys.includes(CLOCK));
    for (const a of addresses) assert.ok(newCalls[0].keys.includes(a));
    // Every key the old second call read was in the single call.
    for (const k of oldCalls[1].keys) assert.ok(newCalls[0].keys.includes(k), `missing ${k}`);
    assert.equal([...fresh.values()].reduce((s, e) => s + e.lbPairPositionsData.length, 0), n);
  });
}

test("two positions in one pool (shared bin arrays): one call, same map", async () => {
  const pool = addPool("shared");
  const a = setPosition("a", pool, 0, 68);
  const b = setPosition("b", pool, 10, 78);
  await warm([a, b]);
  const { fresh, newCalls } = await compare([a, b]);
  assert.equal(newCalls.length, 1);
  assert.equal(new Set(newCalls[0].keys).size, newCalls[0].keys.length, "no duplicate keys");
  assert.equal(fresh.size, 1);
  assert.equal(fresh.get(pool).lbPairPositionsData.length, 2);
});

test("position re-ranged between ticks: one call + one fallback re-reading the whole dependency set", async () => {
  const pool = addPool("rr");
  const other = addPool("other");
  const a = setPosition("a", pool, 0, 68); // arrays 0
  const b = setPosition("b", other, 0, 68);
  await warm([a, b]);
  setPosition("a", pool, 200, 268); // arrays 2,3
  const { newCalls, oldCalls, fresh } = await compare([a, b]);
  assert.equal(newCalls.length, 2);
  assert.equal(oldCalls.length, 2);
  // The fallback reads exactly what the old second call read: clock, pools and EVERY bin array.
  assert.deepStrictEqual(newCalls[1].keys, oldCalls[1].keys);
  assert.ok(newCalls[1].keys.includes(CLOCK));
  assert.ok(newCalls[1].keys.includes(pool) && newCalls[1].keys.includes(other));
  assert.deepStrictEqual(fresh.get(pool).lbPairPositionsData[0].positionData.range, [200, 268]);
  // Next tick: the cache now holds the new range → one call again.
  const again = await compare([a, b]);
  assert.equal(again.newCalls.length, 1);
});

test("re-range with the chain changing between the two calls: every pool, clock and bin array comes from the fallback", async () => {
  const pool = addPool("shift");
  const a = setPosition("a", pool, 0, 138); // arrays 0,1
  await warm([a]);
  setPosition("a", pool, 70, 208); // arrays 1,2,3 — array 1 is shared with the old range
  const before = new Map(state);
  const change = () => {
    state.set(pool, jsonInfo({ kind: "lbPair", name: "shift", tokenXMint: keyOf("mintX:shift").toBase58(), tokenYMint: keyOf("mint:SOL").toBase58(), activeId: 99 }));
    state.set(binArrayKey(pool, 1).toBase58(), jsonInfo({ kind: "binArray", pool, index: 1, liquidity: 555 }));
    state.set(CLOCK, jsonInfo({ kind: "clock", slot: 4300, unixTimestamp: 1_764_000_100 }));
  };
  afterCall = (n) => { if (n === 1) change(); };
  calls = [];
  const fresh = await buildPositionMapFromAccounts([a]);
  const newCalls = calls;
  state = new Map(before);
  calls = [];
  const old = await buildPositionMapFromAccounts([a], { singleRead: false });
  assert.equal(newCalls.length, 2);
  assert.equal(calls.length, 2);
  assert.deepStrictEqual(flatten(fresh), flatten(old));
  const row = fresh.get(pool).lbPairPositionsData[0].positionData;
  assert.equal(row.activeId, 99, "pool read after the change");
  assert.equal(row.slot, 4300, "clock read after the change");
  assert.ok(row.bins.some(([, index, liquidity]) => index === 1 && liquidity === 555), "shared bin array read after the change");
});

test("re-range inside the remembered bin arrays needs no fallback", async () => {
  const pool = addPool("inside");
  const a = setPosition("a", pool, 0, 138); // arrays 0,1
  await warm([a]);
  setPosition("a", pool, 5, 120); // still arrays 0,1
  const { newCalls, fresh } = await compare([a]);
  assert.equal(newCalls.length, 1);
  assert.deepStrictEqual(fresh.get(pool).lbPairPositionsData[0].positionData.range, [5, 120]);
});

test("position closed between ticks: one call, closed position absent in both", async () => {
  const { addresses } = book(3, 2);
  await warm(addresses);
  state.delete(addresses[1]);
  const { fresh, newCalls } = await compare(addresses);
  assert.equal(newCalls.length, 1);
  const read = flatten(fresh).flatMap(([, , rows]) => rows.map(([a]) => a));
  assert.deepStrictEqual(read.sort(), [addresses[0], addresses[2]].sort());
});

test("all positions closed: one call, empty map in both", async () => {
  const { addresses } = book(2, 2);
  await warm(addresses);
  for (const a of addresses) state.delete(a);
  const { fresh, newCalls, oldCalls } = await compare(addresses);
  assert.equal(fresh.size, 0);
  assert.equal(newCalls.length, 1);
  assert.equal(oldCalls.length, 1);
});

test("a new position appears: cold read (two calls) as today, then one call", async () => {
  const { pools, addresses } = book(2, 2);
  await warm(addresses);
  const added = setPosition("new", pools[0], 300, 368);
  const first = await compare([...addresses, added]);
  assert.equal(first.newCalls.length, 2);
  assert.deepStrictEqual(first.newCalls.map((c) => c.keys), first.oldCalls.map((c) => c.keys));
  const second = await compare([...addresses, added]);
  assert.equal(second.newCalls.length, 1);
});

test("a new position in a new pool: positions, pools/bins and mints, exactly as today", async () => {
  const { addresses } = book(1, 1);
  await warm(addresses);
  const pool = addPool("fresh");
  const added = setPosition("fresh", pool, 0, 68);
  calls = [];
  const fresh = await buildPositionMapFromAccounts([...addresses, added]);
  assert.equal(calls.length, 3);
  calls = [];
  resetPositionReadCachesForTests();
  const old = await buildPositionMapFromAccounts([...addresses, added], { singleRead: false });
  assert.equal(calls.length, 3);
  assert.deepStrictEqual(fresh, old);
});

test("invalidatePositionPnlCache drops the remembered keys: next read is two calls", async () => {
  const { addresses } = book(2, 2);
  await warm(addresses);
  invalidatePositionPnlCache(addresses[0]);
  const { newCalls } = await compare(addresses);
  assert.equal(newCalls.length, 2);
});

test("more keys than one chunk: union saves a chunk (2 calls vs 3), same map", async () => {
  const pools = [addPool("c0"), addPool("c1")];
  const addresses = [];
  for (let i = 0; i < 150; i++) addresses.push(setPosition(`c${i}`, pools[i % 2], 0, 138));
  await warm(addresses); // 150 positions + clock + 2 pools + 4 bin arrays = 157 keys → 2 chunks
  const { newCalls, oldCalls } = await compare(addresses);
  assert.equal(oldCalls.length, 3);
  assert.equal(newCalls.length, 2);
  assert.ok(newCalls.every((c) => c.keys.length <= 100));
});

test("union that would cross a chunk boundary stays on two calls", async () => {
  const pool = addPool("big");
  const addresses = [];
  for (let i = 0; i < 99; i++) addresses.push(setPosition(`b${i}`, pool, 0, 68));
  await warm(addresses); // 99 positions + clock + pool + bins = 102 keys → 2 chunks vs 1
  const { newCalls, oldCalls } = await compare(addresses);
  assert.equal(oldCalls.length, 2);
  assert.equal(newCalls.length, 2);
  assert.deepStrictEqual(newCalls.map((c) => c.keys), oldCalls.map((c) => c.keys));
});

test("null accounts in the answer: missing pool and missing bin array give the same map", async () => {
  const { pools, addresses } = book(4, 2);
  await warm(addresses);
  state.delete(pools[0]);
  state.delete(binArrayKey(pools[1], 0).toBase58());
  const { fresh, newCalls } = await compare(addresses);
  assert.equal(newCalls.length, 1);
  assert.equal(fresh.has(pools[0]), false);
});

test("all bin arrays of a position missing: processPosition null → skipped in both", async () => {
  const pool = addPool("nobins", { withBins: [5, 6] });
  const a = setPosition("nb", pool, 0, 68);
  await warm([a]);
  const { fresh } = await compare([a]);
  assert.equal(fresh.size, 0);
});

test("clock missing: both reads throw the same error", async () => {
  const { addresses } = book(2, 1);
  await warm(addresses);
  state.delete(CLOCK);
  await assert.rejects(buildPositionMapFromAccounts(addresses), /Clock account unavailable/);
  await assert.rejects(buildPositionMapFromAccounts(addresses, { singleRead: false }), /Clock account unavailable/);
});

test("undecodable position account: skipped in both", async () => {
  const { addresses } = book(2, 2);
  await warm(addresses);
  state.set(addresses[0], jsonInfo({ kind: "garbage" }));
  const { fresh } = await compare(addresses);
  const read = flatten(fresh).flatMap(([, , rows]) => rows.map(([a]) => a));
  assert.deepStrictEqual(read, [addresses[1]]);
});

test("RPC error on the read, and on the re-range fallback: both reads reject", async () => {
  const { pools, addresses } = book(2, 2);
  await warm(addresses);
  failOnCall = 1;
  calls = [];
  await assert.rejects(buildPositionMapFromAccounts(addresses), /rpc failure on call 1/);
  calls = [];
  await assert.rejects(buildPositionMapFromAccounts(addresses, { singleRead: false }), /rpc failure on call 1/);

  setPosition("p0", pools[0], 500, 568);
  failOnCall = 2;
  calls = [];
  await assert.rejects(buildPositionMapFromAccounts(addresses), /rpc failure on call 2/);
  calls = [];
  await assert.rejects(buildPositionMapFromAccounts(addresses, { singleRead: false }), /rpc failure on call 2/);
});

test("a short answer (fewer entries than keys) rejects the read in both modes, without naming keys", async () => {
  const { addresses } = book(2, 2);
  const short = async (operation, meta) => operation({
    getMultipleAccountsInfo: async (keys) => keys.slice(1).map((k) => state.get(k.toBase58()) ?? null),
  });
  for (const warmFirst of [false, true]) {
    for (const singleRead of [true, false]) {
      resetPositionReadCachesForTests();
      setPositionReadDepsForTests({ callRpc: fakeCallRpc, dlmm: fakeDlmm, connection: fakeConnection });
      if (warmFirst) await warm(addresses);
      setPositionReadDepsForTests({ callRpc: short, dlmm: fakeDlmm, connection: fakeConnection });
      await assert.rejects(buildPositionMapFromAccounts(addresses, { singleRead }), (error) => {
        assert.match(error.message, /getMultipleAccounts: answer has \d+ entries for \d+ keys requested/);
        for (const key of [...addresses, CLOCK]) assert.ok(!error.message.includes(key));
        return true;
      });
    }
  }
});

test("hinted address not owned by the wallet: ignored in both (cold path)", async () => {
  const { pools, addresses } = book(1, 1);
  await warm(addresses);
  const foreign = setPosition("foreign", pools[0], 0, 68, "someone-else");
  const requireOwner = keyOf("wallet").toBase58();
  const { fresh, newCalls } = await compare([...addresses, foreign], { requireOwner, requireOwnerFor: new Set([foreign]) });
  assert.equal(newCalls.length, 2);
  assert.equal(flatten(fresh)[0][2].length, 1);
});

test("randomised ticks: new map always equals the two-call map, never more calls", async () => {
  let seed = 12345;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed % n; };
  const pools = [addPool("r0"), addPool("r1"), addPool("r2")];
  const names = ["a", "b", "c", "d", "e", "f"];
  const live = new Map();
  for (const [i, nm] of names.slice(0, 3).entries()) live.set(nm, setPosition(nm, pools[i], -40, 28));
  await warm([...live.values()]); // every pool's mints read once
  let saved = 0;
  for (let tick = 0; tick < 60; tick++) {
    const action = rnd(6);
    const nm = names[rnd(names.length)];
    if (action === 0) live.set(nm, setPosition(nm, pools[rnd(3)], -140 + rnd(200), -140 + rnd(200) + 68)); // new / re-range
    else if (action === 1 && live.has(nm)) state.delete(live.get(nm)); // closed (still asked for)
    else if (action === 2) state.set(binArrayKey(pools[rnd(3)], rnd(5) - 2).toBase58(), jsonInfo({ kind: "binArray", index: 0, liquidity: rnd(1000) }));
    const { newCalls, oldCalls } = await compare([...live.values()]);
    saved += oldCalls.length - newCalls.length;
  }
  assert.ok(saved > 20, `saved ${saved}`);
});
