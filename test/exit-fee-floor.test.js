// Efficiency review S4 (2026-12-01): exit priority-fee floor and the per-pool fee cache key,
// behind tx.exitPriorityFeeFloorMode (off by default = today's behaviour). Pure selection tests,
// then instruction-level tests through the real send path (tools/dlmm.js sendAndConfirmWithRetry
// via limitOrderCloseAccess().send) with a fake connection and a fake fee read.
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import bs58 from "bs58";
import { ComputeBudgetProgram, Keypair, PublicKey, Transaction, TransactionInstruction } from "@solana/web3.js";

if (!process.env.MERIDIAN_DATA_DIR) process.env.MERIDIAN_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "meridian-test-"));

const { config } = await import("../config.js");
const {
  exitFeeFloorSettings, selectExitFee, isValidExitFeeFloor, buildLbPairIndexTable, exitFeePoolKey,
  exitFeeFloorShadowLine, parseProviderEstimate, providerFeeEstimate, EXIT_FEE_FLOOR_DEFAULT,
} = await import("../exit-fee-floor.js");
const { modeFor } = await import("../rule-mode.js");
const dlmmMod = await import("../tools/dlmm.js");
const { limitOrderCloseAccess, setPriorityFeeReaderForTests, setProviderFeeEstimatorForTests, computePriorityFee } = dlmmMod;
const sendAndConfirmWithRetry = limitOrderCloseAccess().send;
process.env.RPC_URL = "disabled-in-tests";
const sdk = await import("@meteora-ag/dlmm");

const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const read = (rel) => fs.readFileSync(path.join(REPO, rel), "utf8");
const DLMM_PROGRAM = new PublicKey(sdk.LBCLMM_PROGRAM_IDS["mainnet-beta"]);
const disc = (name) => Buffer.from(sdk.IDL.instructions.find((i) => i.name === name).discriminator);
const payer = Keypair.generate();
const newBlockhash = () => Keypair.generate().publicKey.toBase58();
const rnd = () => Keypair.generate().publicKey;

/** A close-shaped transaction: an ATA-create-like instruction first (fee payer writable — the
 *  account today's cache key uses), then remove_liquidity_by_range2 with lb_pair at index 1. */
function closeTx(lbPair, { position = rnd(), dlmmIx = "remove_liquidity_by_range2" } = {}) {
  const tx = new Transaction();
  tx.add(new TransactionInstruction({
    programId: new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"),
    keys: [{ pubkey: payer.publicKey, isSigner: true, isWritable: true }, { pubkey: rnd(), isSigner: false, isWritable: true }],
    data: Buffer.from([1]),
  }));
  const keys = dlmmIx === "remove_liquidity_by_range2"
    ? [position, lbPair, rnd(), rnd(), rnd(), rnd(), rnd()].map((pubkey) => ({ pubkey, isSigner: false, isWritable: true }))
        .concat([{ pubkey: payer.publicKey, isSigner: true, isWritable: false }])
    : [{ pubkey: position, isSigner: false, isWritable: true }, { pubkey: payer.publicKey, isSigner: true, isWritable: false }, { pubkey: payer.publicKey, isSigner: false, isWritable: true }];
  tx.add(new TransactionInstruction({ programId: DLMM_PROGRAM, keys, data: Buffer.concat([disc(dlmmIx), Buffer.alloc(8)]) }));
  tx.feePayer = payer.publicKey;
  return tx;
}

function conn({ failFirst = 0 } = {}) {
  let sends = 0;
  return {
    commitment: "confirmed",
    async getLatestBlockhash() { return { blockhash: newBlockhash(), lastValidBlockHeight: 1000 }; },
    async sendTransaction(tx, signers) {
      if (++sends <= failFirst) throw new Error("Blockhash not found");
      tx.recentBlockhash = newBlockhash(); tx.lastValidBlockHeight = 1000; tx.sign(...signers);
      return bs58.encode(tx.signature);
    },
    async confirmTransaction() { return { context: { slot: 111 }, value: { err: null } }; },
    async getSignatureStatuses() { return { context: { slot: 500 }, value: [null] }; },
    async getTransaction() { return { meta: { fee: 5000 } }; },
  };
}

/** The compute-unit price on the transaction (µL/CU), or null when it has none. */
function priceOf(tx) {
  const ix = tx.instructions.find((i) => i.programId.equals(ComputeBudgetProgram.programId) && i.data[0] === 3);
  return ix ? Number(Buffer.from(ix.data).readBigUInt64LE(1)) : null;
}

/** A fee read that answers `values` (µL) and counts calls; records the queried accounts. */
function reader(values = [], { throwAfter = Infinity } = {}) {
  const r = async (accounts) => {
    r.calls.push(accounts.map(String));
    if (r.calls.length > throwAfter) throw new Error("rpc down");
    return values.map((v) => ({ slot: 1, prioritizationFee: v }));
  };
  r.calls = [];
  return r;
}

const TX_KEYS = ["exitPriorityFeeEnabled", "enablePriorityFees", "exitPriorityFeeFloorMode", "exitPriorityFeeFloorMicroLamports", "maxExitPriorityFeeMicroLamports", "exitPriorityFeeMultiplier", "exitPriorityFeeEstimateShadow", "closeResendEnabled", "txMaxRetries", "priorityFeeMultiplier", "maxPriorityFeeMicroLamports"];
function withTx(t, patch) {
  const saved = Object.fromEntries(TX_KEYS.map((k) => [k, config.tx[k]]));
  Object.assign(config.tx, patch);
  t.after(() => { Object.assign(config.tx, saved); setPriorityFeeReaderForTests(null); setProviderFeeEstimatorForTests(null); });
}
async function captureLogs(fn) {
  const lines = [];
  const orig = console.error;
  console.error = (...a) => { lines.push(a.join(" ")); };
  try { await fn(); } finally { console.error = orig; }
  return lines;
}
const send = (tx, label = "close:removeLiquidity", c = conn()) => sendAndConfirmWithRetry(c, tx, [payer], label);

// ── pure ─────────────────────────────────────────────────────────────────────────────────────
test("defaults ship off: today's behaviour", () => {
  assert.equal(config.tx.exitPriorityFeeFloorMode, "off");
  assert.equal(config.tx.exitPriorityFeeFloorMicroLamports, 10_000);
  assert.equal(config.tx.exitPriorityFeeEstimateShadow, false);
  assert.equal(exitFeeFloorSettings(config.tx).mode, "off");
});

test("mode parse: absent → off, unknown → shadow (never enforce), case-sensitive", () => {
  for (const v of [null, undefined]) assert.equal(modeFor("exitPriorityFeeFloorMode", v), "off");
  for (const v of ["off", "shadow", "enforce"]) assert.equal(exitFeeFloorSettings({ exitPriorityFeeFloorMode: v }).mode, v);
  for (const v of ["", "ENFORCE", "Enforce", " enforce", "on", "true", true, 1]) {
    assert.equal(exitFeeFloorSettings({ exitPriorityFeeFloorMode: v }).mode, "shadow", String(v));
  }
});

test("floor: valid range, invalid → 10,000, never above the exit cap", () => {
  assert.equal(EXIT_FEE_FLOOR_DEFAULT, 10_000);
  for (const v of [1000, 10_000, 100_000, "5000", 2500.4]) assert.equal(isValidExitFeeFloor(v), true, String(v));
  for (const v of [999, 100_001, 0, -5, NaN, Infinity, "", null, undefined, "abc", true, false]) assert.equal(isValidExitFeeFloor(v), false, String(v));
  assert.equal(exitFeeFloorSettings({}).floor, 10_000);
  assert.equal(exitFeeFloorSettings({ exitPriorityFeeFloorMicroLamports: 50 }).floor, 10_000);
  assert.equal(exitFeeFloorSettings({ exitPriorityFeeFloorMicroLamports: 50_000 }).floor, 50_000);
  assert.equal(exitFeeFloorSettings({ exitPriorityFeeFloorMicroLamports: 2500.4 }).floor, 2500);
  assert.equal(exitFeeFloorSettings({ exitPriorityFeeFloorMicroLamports: 50_000, maxExitPriorityFeeMicroLamports: 20_000 }).floor, 20_000);
  assert.equal(exitFeeFloorSettings({ maxExitPriorityFeeMicroLamports: 300_000 }).cap, 300_000);
  assert.equal(exitFeeFloorSettings({ exitPriorityFeeEstimateShadow: "true" }).estimateShadow, false, "only a literal true");
});

test("selection: every mode × estimate 0 / under / over the floor / above the cap", () => {
  const floor = 10_000;
  const cases = [
    // estimate, off-send, shadow-send, enforce-send
    [0, 0, 0, 10_000],
    [4_000, 4_000, 4_000, 10_000],
    [10_000, 10_000, 10_000, 10_000],
    [45_000, 45_000, 45_000, 45_000],
    [300_000, 300_000, 300_000, 300_000],       // at the cap: unchanged
    [3_500_000, 3_500_000, 3_500_000, 3_500_000], // a stale value above a lowered cap: never lowered
  ];
  for (const [e, off, shadow, enforce] of cases) {
    assert.equal(selectExitFee({ estimate: e, mode: "off", floor }).send, off);
    assert.equal(selectExitFee({ estimate: e, mode: "shadow", floor }).send, shadow);
    const s = selectExitFee({ estimate: e, mode: "enforce", floor });
    assert.equal(s.send, enforce);
    assert.ok(s.send >= e, "never lowers an estimate");
    assert.equal(s.noPriceToday, e <= 0);
    assert.equal(s.changed, enforce !== e);
  }
  // A floor clamped to the cap can never push the send above it.
  const st = exitFeeFloorSettings({ exitPriorityFeeFloorMode: "enforce", exitPriorityFeeFloorMicroLamports: 50_000, maxExitPriorityFeeMicroLamports: 8_000 });
  assert.equal(selectExitFee({ estimate: 0, mode: st.mode, floor: st.floor }).send, 8_000);
  assert.equal(selectExitFee({ estimate: NaN, mode: "enforce", floor }).send, 10_000);
});

test("lb_pair table from the SDK IDL: the close instructions carry the pool", () => {
  const table = buildLbPairIndexTable(sdk.IDL);
  const idx = (n) => table.get(disc(n).toString("hex"));
  assert.equal(idx("remove_liquidity_by_range2"), 1);
  assert.equal(idx("remove_liquidity2"), 1);
  assert.equal(idx("remove_liquidity_by_range"), 1);
  assert.equal(idx("claim_fee2"), 0);
  assert.equal(idx("close_position"), 1);
  assert.equal(idx("cancel_limit_order"), 0);
  assert.equal(idx("rebalance_liquidity"), 1);
  assert.equal(idx("close_position2"), undefined, "no lb_pair on close_position2");
  for (const ix of sdk.IDL.instructions) {
    const i = ix.accounts.findIndex((a) => a.name === "lb_pair");
    if (i >= 0) assert.equal(table.get(Buffer.from(ix.discriminator).toString("hex")), i, ix.name);
  }
  assert.equal(buildLbPairIndexTable(null).size, 0);
});

test("pool key: lb_pair from the DLMM instruction; else a stable hash of the queried writable set", () => {
  const ctx = { table: buildLbPairIndexTable(sdk.IDL), programIds: Object.values(sdk.LBCLMM_PROGRAM_IDS) };
  const lb = rnd();
  const tx = closeTx(lb);
  const accounts = tx.instructions.flatMap((i) => i.keys.filter((k) => k.isWritable).map((k) => k.pubkey));
  const k = exitFeePoolKey(tx, accounts, ctx);
  assert.deepEqual(k, { key: `pool:${lb.toString()}`, source: "lb_pair", account: lb.toString() });
  // close_position2 only (no lb_pair) → hash, independent of order, different per set
  const t2 = closeTx(lb, { dlmmIx: "close_position2" });
  const acc2 = [payer.publicKey, rnd(), rnd()];
  const h1 = exitFeePoolKey(t2, acc2, ctx);
  assert.equal(h1.source, "writable_hash");
  assert.match(h1.key, /^ws:[0-9a-f]{16}$/);
  assert.equal(exitFeePoolKey(t2, [...acc2].reverse(), ctx).key, h1.key);
  assert.notEqual(exitFeePoolKey(t2, [payer.publicKey, rnd()], ctx).key, h1.key);
  // No table (IDL unavailable) → hash too; a non-DLMM program id is ignored.
  assert.equal(exitFeePoolKey(tx, accounts, {}).source, "writable_hash");
  assert.equal(exitFeePoolKey(tx, accounts, { ...ctx, programIds: [rnd().toString()] }).source, "writable_hash");
});

test("shadow line: short, no full addresses", () => {
  const lb = "7qbRF6YsyGuLUVs6Y1q64bdVrfe4ZcUUz1JRdoVNUJnm";
  const line = exitFeeFloorShadowLine({ sel: selectExitFee({ estimate: 0, mode: "shadow", floor: 10_000 }), floor: 10_000, todayKey: payer.publicKey.toString(), poolKey: { key: `pool:${lb}`, source: "lb_pair" } });
  assert.equal(line, `exit fee floor (shadow): estimate 0 µL, floor 10000 µL → would send max = 10000 µL (today: 0 µL, no price instruction); cache key today=${payer.publicKey.toString().slice(0, 8)}, pool=7qbRF6Ys`);
  assert.ok(!line.includes(lb));
  const l2 = exitFeeFloorShadowLine({ sel: selectExitFee({ estimate: 40_000, mode: "shadow", floor: 10_000 }), floor: 10_000, todayKey: "global", poolKey: { key: "ws:0123456789abcdef", source: "writable_hash" } });
  assert.match(l2, /today: 40000 µL\); cache key today=global, pool=01234567 \(writable-set hash\)$/);
});

test("provider estimate: request shape, both response shapes, anything else is null, never throws", async () => {
  assert.equal(parseProviderEstimate({ result: { priorityFeeEstimate: 1234.6 } }), 1235);
  assert.equal(parseProviderEstimate({ result: 77 }), 77);
  for (const b of [null, {}, { result: null }, { result: {} }, { result: { priorityFeeEstimate: "x" } }, { result: -1 }, { error: { code: -32601 } }]) {
    assert.equal(parseProviderEstimate(b), null, JSON.stringify(b));
  }
  let seen = null;
  const ok = await providerFeeEstimate({ url: "http://x", accountKeys: ["A", "B"], fetchFn: async (url, init) => { seen = JSON.parse(init.body); return { ok: true, json: async () => ({ result: { priorityFeeEstimate: 5000 } }) }; } });
  assert.equal(ok, 5000);
  assert.equal(seen.method, "getPriorityFeeEstimate");
  assert.deepEqual(seen.params, [{ accountKeys: ["A", "B"], options: { priorityLevel: "High" } }]);
  assert.equal(await providerFeeEstimate({ url: "http://x", fetchFn: async () => { throw new Error("boom"); } }), null);
  assert.equal(await providerFeeEstimate({ url: "http://x", fetchFn: async () => ({ ok: false }) }), null);
  assert.equal(await providerFeeEstimate({ url: "http://x", fetchFn: async () => ({ ok: true, json: async () => { throw new Error("bad json"); } }) }), null);
  assert.equal(await providerFeeEstimate({ url: "", fetchFn: async () => { throw new Error("must not be called"); } }), null);
  const hang = (url, init) => new Promise((_, rej) => init.signal.addEventListener("abort", () => rej(new Error("aborted"))));
  const t0 = Date.now();
  assert.equal(await providerFeeEstimate({ url: "http://x", fetchFn: hang, timeoutMs: 50 }), null);
  assert.ok(Date.now() - t0 < 1000, "time-boxed");
});

// ── through the real send path ─────────────────────────────────────────────────────────────────
test("off: estimate 0 → no price instruction, one fee read on the writable set, no new log line", async (t) => {
  withTx(t, { exitPriorityFeeFloorMode: "off", exitPriorityFeeEnabled: true });
  const r = reader([]); setPriorityFeeReaderForTests(r);
  const tx = closeTx(rnd());
  const logs = await captureLogs(() => send(tx));
  assert.equal(priceOf(tx), null, "today: base fee only");
  assert.equal(r.calls.length, 1);
  assert.equal(r.calls[0][0], payer.publicKey.toString(), "first writable is the fee payer");
  assert.ok(!logs.some((l) => /exit fee floor|exit fee estimate/.test(l)));
});

test("off: a non-zero estimate is priced exactly as today (p75 × multiplier)", async (t) => {
  withTx(t, { exitPriorityFeeFloorMode: "off", exitPriorityFeeEnabled: true, exitPriorityFeeMultiplier: 1.5, maxExitPriorityFeeMicroLamports: 300_000 });
  const fees = [1000, 2000, 3000, 20_000];
  setPriorityFeeReaderForTests(reader(fees));
  const tx = closeTx(rnd());
  await send(tx);
  assert.equal(priceOf(tx), computePriorityFee(fees, { percentile: 0.75, multiplier: 1.5, cap: 300_000 }));
  assert.equal(priceOf(tx), 30_000);
  assert.equal(tx.instructions.length, 3, "one price instruction added, nothing else");
});

test("enforce: estimate 0 → a price instruction with the floor; above the floor → the estimate", async (t) => {
  withTx(t, { exitPriorityFeeFloorMode: "enforce", exitPriorityFeeEnabled: true, exitPriorityFeeMultiplier: 1.5, maxExitPriorityFeeMicroLamports: 300_000 });
  setPriorityFeeReaderForTests(reader([]));
  const tx = closeTx(rnd());
  await send(tx);
  assert.equal(priceOf(tx), 10_000);
  setPriorityFeeReaderForTests(reader([2000]));
  const t2 = closeTx(rnd()); await send(t2);
  assert.equal(priceOf(t2), 10_000, "3,000 under the floor → floor");
  setPriorityFeeReaderForTests(reader([100_000]));
  const t3 = closeTx(rnd()); await send(t3);
  assert.equal(priceOf(t3), 150_000);
  setPriorityFeeReaderForTests(reader([1_000_000]));
  const t4 = closeTx(rnd()); await send(t4);
  assert.equal(priceOf(t4), 300_000, "capped as today; the floor never exceeds it");
});

test("enforce: read fails with no cache → floor; a cached value is served within 30 s", async (t) => {
  withTx(t, { exitPriorityFeeFloorMode: "enforce", exitPriorityFeeEnabled: true, exitPriorityFeeMultiplier: 1.5, maxExitPriorityFeeMicroLamports: 300_000 });
  setPriorityFeeReaderForTests(reader([], { throwAfter: 0 }));
  const tx = closeTx(rnd()); await send(tx);
  assert.equal(priceOf(tx), 10_000);
  // same pool: first read caches 60,000; the stale value is served from the cache (the
  // function also serves stale cache on a read error, unchanged).
  const lb = rnd();
  setPriorityFeeReaderForTests(reader([40_000], { throwAfter: 1 }));
  const a = closeTx(lb); await send(a);
  const b = closeTx(lb); await send(b);
  assert.equal(priceOf(a), 60_000);
  assert.equal(priceOf(b), 60_000);
});

test("shadow: nothing changes; one log line per exit send", async (t) => {
  withTx(t, { exitPriorityFeeFloorMode: "shadow", exitPriorityFeeEnabled: true });
  const r = reader([]); setPriorityFeeReaderForTests(r);
  const lb = rnd();
  const tx = closeTx(lb);
  const logs = await captureLogs(() => send(tx));
  assert.equal(priceOf(tx), null);
  const lines = logs.filter((l) => l.includes("exit fee floor (shadow)"));
  assert.equal(lines.length, 1);
  assert.match(lines[0], new RegExp(`estimate 0 µL, floor 10000 µL → would send max = 10000 µL \\(today: 0 µL, no price instruction\\); cache key today=${payer.publicKey.toString().slice(0, 8)}, pool=${lb.toString().slice(0, 8)}`));
  assert.equal(r.calls.length, 1, "no extra request in shadow");
});

test("normal-urgency labels are untouched in every mode", async (t) => {
  withTx(t, { exitPriorityFeeEnabled: true, enablePriorityFees: true });
  for (const mode of ["off", "shadow", "enforce"]) {
    config.tx.exitPriorityFeeFloorMode = mode;
    setPriorityFeeReaderForTests(reader([]));
    for (const label of ["deploy:addLiquidity", "claim:fees", "rebalance:stageA"]) {
      const tx = closeTx(rnd());
      const logs = await captureLogs(() => send(tx, label));
      assert.equal(priceOf(tx), null, `${mode} ${label}`);
      assert.ok(!logs.some((l) => /exit fee floor/.test(l)));
    }
    setPriorityFeeReaderForTests(reader([10_000]));
    const tx = closeTx(rnd());
    await send(tx, "deploy:addLiquidity");
    assert.equal(priceOf(tx), computePriorityFee([10_000], { percentile: 0.5, multiplier: config.tx.priorityFeeMultiplier, cap: config.tx.maxPriorityFeeMicroLamports }));
  }
});

test("master switch off: exits priced as normal transactions, the floor does not apply", async (t) => {
  withTx(t, { exitPriorityFeeFloorMode: "enforce", exitPriorityFeeEnabled: false, enablePriorityFees: true, exitPriorityFeeEstimateShadow: true });
  let provider = 0; setProviderFeeEstimatorForTests(async () => { provider++; return 1; });
  setPriorityFeeReaderForTests(reader([]));
  const tx = closeTx(rnd());
  const logs = await captureLogs(() => send(tx));
  assert.equal(priceOf(tx), null);
  assert.ok(!logs.some((l) => /exit fee floor/.test(l)));
  await new Promise((r) => setImmediate(r));
  assert.equal(provider, 0, "no provider request while exits are on the normal tier");
  // enablePriorityFees off too: still nothing (exit → normal → 0)
  config.tx.enablePriorityFees = false;
  const t2 = closeTx(rnd()); await send(t2);
  assert.equal(priceOf(t2), null);
});

test("enablePriorityFees off does not switch the exit tier off (as today); the floor applies with it", async (t) => {
  withTx(t, { exitPriorityFeeFloorMode: "enforce", exitPriorityFeeEnabled: true, enablePriorityFees: false });
  setPriorityFeeReaderForTests(reader([]));
  const tx = closeTx(rnd()); await send(tx);
  assert.equal(priceOf(tx), 10_000);
});

test("cache key: different pools within 30 s — off 1 read, enforce 2; same pool — 1 in both", async (t) => {
  withTx(t, { exitPriorityFeeEnabled: true });
  for (const [mode, diff, same] of [["off", 1, 1], ["shadow", 1, 1], ["enforce", 2, 1]]) {
    config.tx.exitPriorityFeeFloorMode = mode;
    let r = reader([5000]); setPriorityFeeReaderForTests(r);
    await send(closeTx(rnd())); await send(closeTx(rnd()));
    assert.equal(r.calls.length, diff, `${mode}: different pools`);
    assert.deepEqual(r.calls.map((c) => c.length), Array(diff).fill(r.calls[0].length), "same accounts queried");
    r = reader([5000]); setPriorityFeeReaderForTests(r);
    const lb = rnd();
    await send(closeTx(lb)); await send(closeTx(lb));
    assert.equal(r.calls.length, same, `${mode}: same pool`);
  }
});

test("the accounts passed to the fee read are the same in every mode", async (t) => {
  const seen = {};
  const lb = rnd(); const position = rnd();
  withTx(t, { exitPriorityFeeEnabled: true });
  for (const mode of ["off", "enforce"]) {
    config.tx.exitPriorityFeeFloorMode = mode;
    const r = reader([5000]); setPriorityFeeReaderForTests(r);
    const tx = closeTx(lb, { position });
    // same fixed keys: rebuild deterministically by reusing the instruction list
    seen[mode] = { tx, r };
    await send(tx);
  }
  // Both reads queried the transaction's writable set in instruction order (first = fee payer).
  for (const m of ["off", "enforce"]) {
    const exp = [];
    for (const ix of seen[m].tx.instructions) for (const k of ix.keys) if (k.isWritable && !exp.includes(k.pubkey.toString())) exp.push(k.pubkey.toString());
    assert.deepEqual(seen[m].r.calls[0], exp.slice(0, 8));
  }
});

test("retry escalation unchanged (off / enforce at the default floor); a higher floor is never undercut", async (t) => {
  withTx(t, { exitPriorityFeeEnabled: true, txMaxRetries: 2 });
  for (const [mode, floorCfg, first, retry] of [["off", 10_000, null, 15_000], ["shadow", 10_000, null, 15_000], ["enforce", 10_000, 10_000, 15_000], ["enforce", 50_000, 50_000, 75_000]]) {
    Object.assign(config.tx, { exitPriorityFeeFloorMode: mode, exitPriorityFeeFloorMicroLamports: floorCfg });
    const r = reader([]); setPriorityFeeReaderForTests(r);
    const tx = closeTx(rnd());
    const prices = [];
    const c = conn({ failFirst: 1 });
    const origSend = c.sendTransaction;
    c.sendTransaction = async (txx, signers) => { prices.push(priceOf(txx)); return origSend(txx, signers); };
    await send(tx, "close:removeLiquidity", c);
    assert.deepEqual(prices, [first, retry], `${mode} floor ${floorCfg}`);
    assert.equal(r.calls.length, 1, "the retry is served from the cache (same key as the first attempt)");
  }
});

/** Sends `tx` as a close with `failFirst` failures; returns the price set on every attempt.
 *  `between(attempt)` runs inside each failed send (to change what the fee read answers). */
async function pricesAcrossRetries(tx, { failFirst, between = () => {} }) {
  const prices = [];
  const c = conn({ failFirst });
  const origSend = c.sendTransaction;
  c.sendTransaction = async (txx, signers) => {
    prices.push(priceOf(txx));
    try { return await origSend(txx, signers); } catch (e) { between(prices.length); throw e; }
  };
  await send(tx, "close:removeLiquidity", c);
  return prices;
}

test("enforce: a failed fee read falls back to the highest cached exit value of any pool, then the floor; off keeps its wallet-key stale rule", async (t) => {
  withTx(t, { exitPriorityFeeEnabled: true, exitPriorityFeeFloorMicroLamports: 10_000, maxExitPriorityFeeMicroLamports: 300_000, exitPriorityFeeMultiplier: 1.5 });
  const realNow = Date.now;
  t.after(() => { Date.now = realNow; });
  for (const mode of ["off", "enforce"]) {
    config.tx.exitPriorityFeeFloorMode = mode;
    Date.now = realNow;
    setPriorityFeeReaderForTests(reader([20_000], { throwAfter: 1 })); // pool A: 20,000 × 1.5 = 30,000, then the reader throws
    const a = closeTx(rnd()); await send(a);
    assert.equal(priceOf(a), 30_000, `${mode}: pool A`);
    Date.now = () => realNow() + 31_000; // A's entry is older than the 30 s cache
    const b = closeTx(rnd()); await send(b);
    assert.equal(priceOf(b), 30_000, `${mode}: pool B, read failed → A's value (off: through today's wallet key, stale at any age; enforce: any exit key, any age)`);
  }
  // enforce, a second higher entry: the HIGHEST of all cached exit values, then max(that, floor), capped
  config.tx.exitPriorityFeeFloorMode = "enforce";
  Date.now = realNow;
  let n = 0;
  setPriorityFeeReaderForTests(async () => { if (++n > 2) throw new Error("rpc down"); return [{ slot: 1, prioritizationFee: n === 1 ? 20_000 : 40_000 }]; });
  await send(closeTx(rnd())); await send(closeTx(rnd())); // caches 30,000 and 60,000
  Date.now = () => realNow() + 31_000;
  const c3 = closeTx(rnd()); await send(c3);
  assert.equal(priceOf(c3), 60_000, "highest cached exit value");
  config.tx.exitPriorityFeeFloorMicroLamports = 100_000;
  const c4 = closeTx(rnd()); await send(c4);
  assert.equal(priceOf(c4), 100_000, "floor above the cached value");
  config.tx.maxExitPriorityFeeMicroLamports = 80_000;
  const c5 = closeTx(rnd()); await send(c5);
  assert.equal(priceOf(c5), 80_000, "floor is capped at the exit cap");
  // nothing cached at all → the floor
  config.tx.maxExitPriorityFeeMicroLamports = 300_000; config.tx.exitPriorityFeeFloorMicroLamports = 10_000;
  setPriorityFeeReaderForTests(reader([], { throwAfter: 0 }));
  const d = closeTx(rnd()); await send(d);
  assert.equal(priceOf(d), 10_000, "no exit entry cached → the floor");
});

test("enforce: a retry never bids less than 1.5 × the previous attempt (capped); off / shadow unchanged", async (t) => {
  withTx(t, { exitPriorityFeeEnabled: true, txMaxRetries: 2, exitPriorityFeeFloorMicroLamports: 10_000, maxExitPriorityFeeMicroLamports: 300_000, exitPriorityFeeMultiplier: 1.5 });
  const run = async (mode, cap) => {
    Object.assign(config.tx, { exitPriorityFeeFloorMode: mode, maxExitPriorityFeeMicroLamports: cap });
    setPriorityFeeReaderForTests(reader([100_000])); // first attempt: 150,000
    return pricesAcrossRetries(closeTx(rnd()), { failFirst: 2, between: () => setPriorityFeeReaderForTests(reader([3_334])) }); // the calm reading is 5,001
  };
  assert.deepEqual(await run("enforce", 300_000), [150_000, 225_000, 300_000]);
  assert.deepEqual(await run("enforce", 400_000), [150_000, 225_000, 337_500]);
  assert.deepEqual(await run("off", 300_000), [150_000, 15_000, 22_500], "today's retry lines");
  assert.deepEqual(await run("shadow", 300_000), [150_000, 15_000, 22_500], "today's retry lines");
  // a first attempt with no price instruction (cap 0 edge excluded): previous 0 → today's enforce formula
  Object.assign(config.tx, { exitPriorityFeeFloorMode: "enforce", maxExitPriorityFeeMicroLamports: 300_000 });
  setPriorityFeeReaderForTests(reader([]));
  assert.deepEqual(await pricesAcrossRetries(closeTx(rnd()), { failFirst: 1 }), [10_000, 15_000]);
});

test("enforce: a pool-key lookup that throws on the retry cannot fail the close", async (t) => {
  withTx(t, { exitPriorityFeeEnabled: true, txMaxRetries: 1, exitPriorityFeeFloorMode: "enforce", exitPriorityFeeFloorMicroLamports: 10_000, maxExitPriorityFeeMicroLamports: 300_000 });
  setPriorityFeeReaderForTests(reader([]));
  const tx = closeTx(rnd());
  const dlmmIx = tx.instructions[1];
  const realKey = dlmmIx.keys[1];
  const poison = { pubkey: { toString() { throw new Error("poisoned key"); } }, isSigner: false, isWritable: false };
  const prices = [];
  const c = conn({ failFirst: 1 });
  const origSend = c.sendTransaction;
  c.sendTransaction = async (txx, signers) => {
    dlmmIx.keys[1] = realKey; // the poison is only in place while the retry looks up its pool key
    prices.push(priceOf(txx));
    try { return await origSend(txx, signers); } catch (e) { dlmmIx.keys[1] = poison; throw e; }
  };
  const lines = await captureLogs(async () => { await send(tx, "close:removeLiquidity", c); });
  assert.deepEqual(prices, [10_000, 15_000]);
  assert.ok(lines.some((l) => l.includes("pool key lookup failed")), "logged");
});

test("provider estimate shadow: fire-and-forget, one request per exit send, logged, never delays the send", async (t) => {
  withTx(t, { exitPriorityFeeFloorMode: "off", exitPriorityFeeEnabled: true, exitPriorityFeeEstimateShadow: true });
  setPriorityFeeReaderForTests(reader([]));
  let calls = 0; let resolveIt;
  setProviderFeeEstimatorForTests((keys) => { calls++; assert.ok(Array.isArray(keys) && keys.length > 0); return new Promise((r) => { resolveIt = r; }); });
  const tx = closeTx(rnd());
  const logs = await captureLogs(async () => {
    await send(tx); // the provider answer never came: the send completed anyway
    assert.equal(calls, 1);
    resolveIt(4321);
    await new Promise((r) => setTimeout(r, 10));
  });
  assert.equal(priceOf(tx), null, "the provider number is never used for the send");
  assert.ok(logs.some((l) => l.includes("exit fee estimate (shadow): ours 0 µL (sent 0 µL) vs provider 4321 µL")));
  // A failing estimator is swallowed.
  setProviderFeeEstimatorForTests(() => { throw new Error("boom"); });
  const l2 = await captureLogs(async () => { await send(closeTx(rnd())); await new Promise((r) => setTimeout(r, 10)); });
  assert.ok(l2.some((l) => l.includes("vs provider unavailable")));
  // Key off: never called.
  config.tx.exitPriorityFeeEstimateShadow = false;
  let n = 0; setProviderFeeEstimatorForTests(async () => { n++; return 1; });
  await send(closeTx(rnd())); await new Promise((r) => setTimeout(r, 10));
  assert.equal(n, 0);
});

test("wiring: config defaults, update_config map, gas estimator untouched", () => {
  const cfg = read("config.js");
  assert.match(cfg, /exitPriorityFeeFloorMode:\s+u\.exitPriorityFeeFloorMode\s+\?\? "off",/);
  assert.match(cfg, /exitPriorityFeeFloorMicroLamports: u\.exitPriorityFeeFloorMicroLamports \?\? 10_000,/);
  assert.match(cfg, /exitPriorityFeeEstimateShadow:\s+u\.exitPriorityFeeEstimateShadow\s+\?\? false,/);
  const ex = read("tools/executor.js");
  assert.match(ex, /exitPriorityFeeFloorMode: \["tx", "exitPriorityFeeFloorMode"\]/);
  assert.match(ex, /exitPriorityFeeFloorMicroLamports: \["tx", "exitPriorityFeeFloorMicroLamports"\]/);
  assert.ok(!/exitPriorityFeeEstimateShadow: \[/.test(ex), "operator only");
  assert.match(read("tools/dlmm.js"), /const priorityFee = cachedPriorityFeeValue\("normal"\);/);
});
