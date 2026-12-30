// Efficiency review C4 (2026-12-01, cut down after three independent reviews): every valuation
// read records the slot its accounts came from — with the SAME requests as before — and the PnL
// poller never evaluates a read older than the last one it evaluated.
//
// (1) TRUE-PARENT EQUIVALENCE: the parent's tools/pnl.js AND tools/rpc.js (PARENT_COMMIT, loaded
//     from a temporary tree) and this tree's, driven through the same fake endpoints and the same
//     seeded faults, must produce the IDENTICAL request sequence (endpoint, method, wire params),
//     results, failures, breaker trips, 429s and wall time — exact equalities.
// (2) the gate; (3) the per-request lag model: the poller never evaluates a back-in-time read;
// (4) readWalletMintBalance.
//
// Both pools build real web3.js Connection objects; the fake replaces
// Connection.prototype.getMultipleAccountsInfoAndContext (getMultipleAccountsInfo calls it), and
// records the exact params the connection would send (its own _buildArgs).
process.env.OPENAI_API_KEY = "mock-key";
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";
process.env.RPC_URL = "https://mainnet.helius-rpc.com/?api-key=testkey_a111";
process.env.HELIUS_API_KEYS = "testkey_b222,testkey_c333";
for (const k of ["RPC_URL_FALLBACK_1", "RPC_URL_FALLBACK_2", "HELIUS_API_KEY", "HELIUS_API_KEY_ALT", "HELIUS_API_KEY_FB", "HELIUS_API_KEY_FALLBACK", "RPC_INDEXED_URL", "PNL_RPC_URL", "PNL_RPC_URL_ALT", "PNL_RPC_URL_FALLBACK"]) delete process.env[k];

import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { Connection, Keypair, PublicKey, SolanaJSONRPCError } from "@solana/web3.js";
import { MintLayout, TOKEN_PROGRAM_ID, MINT_SIZE } from "@solana/spl-token";
import bs58 from "bs58";

process.env.WALLET_PRIVATE_KEY = bs58.encode(Keypair.generate().secretKey); // test-only key, never funded

const unhandled = [];
process.on("unhandledRejection", (reason) => { unhandled.push(reason); });

(await import("../config.js")).config.screening.degenLaneMode = "off"; // degen lane (2026-12-27) postdates the parent: its row fields are absent while off
const rpc = await import("../tools/rpc.js");
const pnl = await import("../tools/pnl.js");
const wallet = await import("../tools/wallet.js");
const vs = await import("../valuation-slot.js");
const { pollerSlotGate, createSlotRegressionGuard, getValuationSlotStats, setValuationSlotClockForTests, setValuationSlotLogForTests, resetValuationSlotForTests, validSlot } = vs;

const CLOCK = "SysvarC1ock11111111111111111111111111111111";
const PROGRAM_ID = new PublicKey("LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo");
const BINS_PER_ARRAY = 70;
const keyOf = (seed) => new PublicKey(createHash("sha256").update(String(seed)).digest());
const jsonInfo = (obj) => ({ data: Buffer.from(JSON.stringify(obj)), owner: PROGRAM_ID, lamports: 1, executable: false });
function mintInfo(decimals) {
  const data = Buffer.alloc(MINT_SIZE);
  MintLayout.encode({ mintAuthorityOption: 0, mintAuthority: PublicKey.default, supply: 1_000_000n, decimals, isInitialized: true, freezeAuthorityOption: 0, freezeAuthority: PublicKey.default }, data);
  return { data, owner: TOKEN_PROGRAM_ID, lamports: 1, executable: false };
}
const POOL = keyOf("pool:A").toBase58();
const MINT_X = keyOf("mintX:A").toBase58();
const MINT_Y = keyOf("mint:SOL").toBase58();
const POS = keyOf("pos:A").toBase58();
let range = [0, 68];
function accountAt(key, slot) {
  if (key === CLOCK) return jsonInfo({ kind: "clock", slot, unixTimestamp: 1_764_000_000 + slot });
  if (key === MINT_X) return mintInfo(6);
  if (key === MINT_Y) return mintInfo(9);
  if (key === POOL) return jsonInfo({ kind: "lbPair", tokenXMint: MINT_X, tokenYMint: MINT_Y, activeId: slot });
  if (key === POS) return jsonInfo({ kind: "position", lbPair: POOL, lower: range[0], upper: range[1], owner: "wallet", posSlot: slot });
  for (let i = -10; i <= 20; i++) if (key === keyOf(`bin:${POOL}:${i}`).toBase58()) return jsonInfo({ kind: "binArray", index: i, liquidity: 7 });
  return null;
}
const arrayIndex = (bin) => Math.floor(bin / BINS_PER_ARRAY);
const fakeDlmm = {
  ClockLayout: { decode: (data) => JSON.parse(Buffer.from(data).toString()) },
  createProgram: () => ({ programId: PROGRAM_ID }),
  decodeAccount: (_p, type, data) => { const o = JSON.parse(Buffer.from(data).toString()); if (o.kind !== type) throw new Error(`not a ${type}`); return type === "lbPair" ? { ...o, tokenXMint: new PublicKey(o.tokenXMint), tokenYMint: new PublicKey(o.tokenYMint), rewardInfos: [] } : o; },
  wrapPosition: (_p, address, info) => {
    const o = JSON.parse(Buffer.from(info.data).toString());
    if (o.kind !== "position") throw new Error("not a position");
    const pool = new PublicKey(o.lbPair);
    return {
      raw: o, lbPair: () => pool, owner: () => keyOf(o.owner),
      lowerBinId: () => ({ toString: () => String(o.lower) }), upperBinId: () => ({ toString: () => String(o.upper) }),
      getBinArrayKeysCoverage: () => { const out = []; for (let i = arrayIndex(o.lower); i <= arrayIndex(o.upper); i++) out.push(keyOf(`bin:${o.lbPair}:${i}`)); return out; },
    };
  },
  default: { processPosition: async (_p, lbPair, clock, wrapper) => ({ activeId: lbPair.activeId, clockSlot: clock.slot, posSlot: wrapper.raw.posSlot }) },
};

// ── simulated world: clock, endpoints, faults (the model of c4rev3/sim.mjs) ─────────────────────
let now = 1_764_000_000_000;
let SLOT_MS = 200;
const tip = () => Math.floor(now / SLOT_MS);
function mkRng(s0) { let s = s0; return () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x7fffffff; }; }
// Windowed outages: per endpoint, a seeded schedule of down intervals (identical for both runs).
function mkWindows(seed0, frac, start) { const r = mkRng(seed0); const w = []; let t = start; while (t < start + 4 * 3600_000) { const up = 500 + r() * 8000 * (1 - frac) / Math.max(frac, 0.01); const down = 500 + r() * 4500; t += up; w.push([t, t + down]); t += down; } return w; }
const inWindow = (w, t) => { for (const [a, b] of w) { if (t < a) return false; if (t < b) return true; } return false; };
const defaultEp = () => [0, 1, 2, 3].map((i) => ({ lagMax: i === 3 ? 5 : 3, err: 0, dead: false, slowMs: 0, windows: null, burst: null, bg: 0 }));
let EP = defaultEp();
let errRng; let lagRng; let rlog; let world;
function resetWorld() {
  errRng = [11, 22, 33, 44].map(mkRng);
  lagRng = [55, 66, 77, 88].map(mkRng);
  rlog = [[], [], [], []];
  world = { trace: [], r429: 0, errors: 0 };
}
resetWorld();
const urlIndex = (u) => (u.includes("testkey_a111") ? 0 : u.includes("testkey_b222") ? 1 : u.includes("testkey_c333") ? 2 : 3);
async function fakeRequest(conn, keys, cfg) {
  const i = urlIndex(conn.rpcEndpoint);
  const e = EP[i];
  const commitment = typeof cfg === "string" ? cfg : cfg?.commitment;
  const config = typeof cfg === "string" ? undefined : (() => { const { commitment: _c, ...rest } = cfg || {}; return Object.keys(rest).length ? rest : undefined; })();
  const params = conn._buildArgs([keys.map((k) => k.toBase58())], commitment, "base64", config);
  const rec = { t: now, ep: i, method: "getMultipleAccounts", params: JSON.stringify(params), outcome: "ok" };
  world.trace.push(rec);
  const rtt = 40 + Math.floor(lagRng[i]() * 81);
  const L = rlog[i]; L.push(now); while (L.length && L[0] <= now - 1000) L.shift();
  const fail = (msg, cost = rtt) => { now += cost; world.errors++; rec.outcome = msg; throw new Error(msg); };
  if (e.bg > 0 && L.length + e.bg > 10) { world.r429++; fail("429 Too Many Requests"); }
  if (e.dead) fail("RPC call timed out after 15000ms", 15_000);
  if (e.windows && inWindow(e.windows, now)) fail("503 Service Unavailable: window");
  if (e.burst && now >= e.burst.from && now < e.burst.to && errRng[i]() < e.burst.p) { world.r429++; fail("429 Too Many Requests: rate limited"); }
  if (e.err > 0 && errRng[i]() < e.err) fail("503 Service Unavailable: upstream");
  now += Math.floor(rtt / 2) + (e.slowMs || 0);
  const slot = tip() - Math.floor(lagRng[i]() * (e.lagMax + 1));
  now += rtt - Math.floor(rtt / 2);
  rec.slot = slot;
  return { context: { slot }, value: keys.map((k) => accountAt(k.toBase58(), slot)) };
}

// Installed for the whole file: every pool connection (parent and new) answers from the fake.
const saved = { ctx: Connection.prototype.getMultipleAccountsInfoAndContext, setTimeout: globalThis.setTimeout, dateNow: Date.now };
Connection.prototype.getMultipleAccountsInfoAndContext = function (keys, cfg) { return fakeRequest(this, keys, cfg); };
// The pool's failover backoff (1–10 s, a timer created inside tools/rpc.js — the parent's or this
// tree's) runs on the simulated clock; every other timer (price / API deadlines, state writes,
// RPC timeouts of 15 s) is untouched, so nothing else can move the simulated time.
globalThis.setTimeout = (fn, ms, ...a) => {
  if (ms >= 1000 && ms <= 10_000 && /tools[\\/]rpc\.js/.test(new Error().stack || "")) { now += ms; return saved.setTimeout(fn, 0, ...a); }
  return saved.setTimeout(fn, ms, ...a);
};
Date.now = () => now;
setValuationSlotClockForTests(() => now);
const slotLogs = [];
setValuationSlotLogForTests((c, m) => slotLogs.push(`[${String(c).toUpperCase()}] ${m}`));
after(() => {
  Connection.prototype.getMultipleAccountsInfoAndContext = saved.ctx;
  globalThis.setTimeout = saved.setTimeout;
  Date.now = saved.dateNow;
  setValuationSlotClockForTests(null);
  setValuationSlotLogForTests(null);
  pnl.setPositionReadDepsForTests(null);
});

/** Console lines of the pool (breaker trips, failovers) while fn runs. */
async function withPoolLog(fn) {
  const lines = [];
  const orig = console.error;
  console.error = (...a) => lines.push(a.join(" "));
  try { return { value: await fn(), lines }; } finally { console.error = orig; }
}

// ── the TRUE parent ──────────────────────────────────────────────────────────────────────────
// tools/pnl.js AND tools/rpc.js of PARENT_COMMIT (the commit this change sits on), loaded from a
// temporary tree whose every other file is a symlink to this worktree. Skipped ONLY without git;
// with git, a missing commit or one that is not an ancestor of HEAD FAILS the test.
const PARENT_COMMIT = "313e9ac";
const gitAt = (wt, args) => execFileSync("git", ["-C", wt, ...args], { stdio: ["ignore", "pipe", "pipe"] });
function hasGit() { try { execFileSync("git", ["--version"], { stdio: "ignore" }); return true; } catch (e) { return e?.code !== "ENOENT"; } }
let parentCache = null;
async function loadParent() {
  if (parentCache) return parentCache;
  const wt = fileURLToPath(new URL("..", import.meta.url));
  assert.doesNotThrow(() => gitAt(wt, ["cat-file", "-e", `${PARENT_COMMIT}^{commit}`]), `reference commit ${PARENT_COMMIT} is missing from this repository`);
  assert.doesNotThrow(() => gitAt(wt, ["merge-base", "--is-ancestor", PARENT_COMMIT, "HEAD"]), `reference commit ${PARENT_COMMIT} is not an ancestor of HEAD`);
  const sources = { "pnl.js": gitAt(wt, ["show", `${PARENT_COMMIT}:tools/pnl.js`]), "rpc.js": gitAt(wt, ["show", `${PARENT_COMMIT}:tools/rpc.js`]) };
  assert.ok(!sources["pnl.js"].toString().includes("readSlotFacts"), "the reference is the pre-C4 read path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "c4parent-"));
  for (const e of fs.readdirSync(wt)) if (e !== "tools" && e !== ".git") fs.symlinkSync(path.join(wt, e), path.join(dir, e));
  fs.mkdirSync(path.join(dir, "tools"));
  for (const e of fs.readdirSync(path.join(wt, "tools"))) if (!(e in sources)) fs.symlinkSync(path.join(wt, "tools", e), path.join(dir, "tools", e));
  for (const [f, src] of Object.entries(sources)) fs.writeFileSync(path.join(dir, "tools", f), src);
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  parentCache = { rpc: await import(path.join(dir, "tools", "rpc.js")), pnl: await import(path.join(dir, "tools", "pnl.js")) };
  return parentCache;
}

const IMPLS = {
  new: () => ({ rpc, pnl }),
  parent: () => parentCache,
};
function resetImpl(impl) {
  const m = IMPLS[impl]();
  m.rpc.resetConnectionPools();
  m.rpc.resetRpcHealth();
  m.pnl.resetPositionReadCachesForTests();
  m.pnl.setPositionReadDepsForTests({ dlmm: fakeDlmm, connection: {} });
}
const flatten = (map) => [...map.entries()].map(([pool, e]) => [pool, e.lbPairPositionsData.map((r) => [r.publicKey.toBase58(), r.positionData])]);

/** One cell through one implementation, from a fresh world and fresh module state. */
async function runCell({ impl, fault, mode, gap, slotMs, pairs }) {
  SLOT_MS = slotMs;
  now = 1_764_000_000_000;
  range = [0, 68];
  resetWorld();
  EP = FAULTS[fault]();
  resetImpl(impl);
  resetValuationSlotForTests();
  const gapRng = mkRng(4242);
  const guard = createSlotRegressionGuard({ now: () => now });
  const { pnl: P } = IMPLS[impl]();
  const out = { reads: [], skips: 0, evaluatedBack: 0, lines: null };
  let evalHi = null;
  const run = async () => {
    for (let n = 0; n < pairs; n++) {
      for (const which of ["A", "B"]) {
        if (mode === "rerange") range = range[0] === 0 ? [140, 208] : [0, 68];
        if (mode === "cold") P.resetPositionReadCachesForTests();
        const t0 = now;
        const before = world.trace.length;
        let rec;
        try {
          const map = await P.buildPositionMapFromAccounts([POS]);
          rec = { ok: true, rows: flatten(map), facts: map.readSlot ? { ...map.readSlot } : null };
        } catch (e) {
          rec = { ok: false, error: `${e?.constructor?.name}: ${e?.message}` };
        }
        rec.ms = now - t0;
        rec.requests = world.trace.length - before;
        out.reads.push(rec);
        if (impl === "new" && rec.ok) {
          const row = rec.rows[0]?.[1]?.[0]?.[1];
          const lo = row ? Math.min(row.activeId, row.clockSlot, row.posSlot) : null;
          if (pollerSlotGate(rec.facts, { guard, logFn: () => {} })) out.skips++;
          else if (lo != null) {
            if (evalHi != null && lo < evalHi) out.evaluatedBack++;
            evalHi = Math.max(evalHi ?? 0, row ? Math.max(row.activeId, row.clockSlot, row.posSlot) : 0);
          }
        }
        if (which === "A") now += gap === "0-50" ? Math.floor(gapRng() * 51) : gap;
      }
      now += 5000;
    }
  };
  const { lines } = await withPoolLog(run);
  out.trace = world.trace;
  out.r429 = world.r429;
  out.breakerTrips = lines.filter((l) => l.includes("Circuit breaker OPENED")).length;
  out.forceResets = lines.filter((l) => l.includes("Force-resetting")).length;
  out.rateLimitLines = lines.filter((l) => l.includes("rate limited (consecutive")).length;
  out.failoverLines = lines.filter((l) => l.includes("[RPC_FAILOVER]")).map((l) => l.replace(/^\[[^\]]+\] /, ""));
  out.endAt = now;
  return out;
}

const FAULTS = {
  healthy: defaultEp,
  err1: () => defaultEp().map((e) => ({ ...e, err: 0.01 })),
  err5: () => defaultEp().map((e) => ({ ...e, err: 0.05 })),
  err20: () => defaultEp().map((e) => ({ ...e, err: 0.2 })),
  err40: () => defaultEp().map((e) => ({ ...e, err: 0.4 })),
  win30: () => defaultEp().map((e, i) => ({ ...e, windows: mkWindows(100 + i, 0.3, now) })),
  win45: () => defaultEp().map((e, i) => ({ ...e, windows: mkWindows(150 + i, 0.45, now) })),
  win60: () => defaultEp().map((e, i) => ({ ...e, windows: mkWindows(200 + i, 0.6, now) })),
  slow1: () => defaultEp().map((e, i) => (i === 1 ? { ...e, slowMs: 8000 } : e)),
  dead0: () => defaultEp().map((e, i) => (i === 0 ? { ...e, dead: true } : e)),
  burst429: () => defaultEp().map((e, i) => (i === 0 ? { ...e, burst: { from: now + 20_000, to: now + 120_000, p: 0.7 } } : e)),
  bg8: () => defaultEp().map((e, i) => (i < 3 ? { ...e, bg: 8 } : e)),
};
const MODES = ["steady", "rerange", "cold"];
const GAPS = ["0-50", 300, 1000, 5000];
const SLOTS = [200, 400];

test("TRUE-PARENT EQUIVALENCE: same requests (endpoint, method, wire params) in the same order, same results, failures, breaker trips, 429s and wall time — every fault cell", async (t) => {
  if (!hasGit()) { t.skip("no git: the parent read path cannot be loaded"); return; }
  await loadParent();
  let cells = 0;
  let reads = 0;
  let failedReads = 0;
  let trips = 0;
  let r429 = 0;
  for (const fault of Object.keys(FAULTS)) for (const slotMs of SLOTS) for (const mode of MODES) for (const gap of GAPS) {
    const pairs = 20;
    const p = await runCell({ impl: "parent", fault, mode, gap, slotMs, pairs });
    const n = await runCell({ impl: "new", fault, mode, gap, slotMs, pairs });
    const where = JSON.stringify({ fault, slotMs, mode, gap });
    assert.deepStrictEqual(n.trace, p.trace, `request sequence in ${where}`);
    assert.equal(n.reads.length, p.reads.length);
    for (let k = 0; k < p.reads.length; k++) {
      const a = p.reads[k];
      const b = n.reads[k];
      assert.equal(b.ok, a.ok, `read ${k} outcome in ${where}`);
      if (a.ok) assert.deepStrictEqual(b.rows, a.rows, `read ${k} result in ${where}`);
      else assert.equal(b.error, a.error, `read ${k} error in ${where}`);
      assert.equal(b.ms, a.ms, `read ${k} wall time in ${where}`);
      assert.equal(b.requests, a.requests);
      if (a.ok) assert.equal(a.facts, null, "the parent map carries no slot");
      if (b.ok) assert.ok(b.facts && "snapshot_slot" in b.facts);
    }
    assert.equal(n.breakerTrips, p.breakerTrips, `breaker trips in ${where}`);
    assert.equal(n.forceResets, p.forceResets, `force resets in ${where}`);
    assert.equal(n.rateLimitLines, p.rateLimitLines, `rate-limit cooldowns in ${where}`);
    assert.equal(n.r429, p.r429, `429s in ${where}`);
    assert.deepStrictEqual(n.failoverLines, p.failoverLines, `failover lines in ${where}`);
    assert.equal(n.endAt, p.endAt, `wall time in ${where}`);
    cells++;
    reads += p.reads.length;
    failedReads += p.reads.filter((r) => !r.ok).length;
    trips += p.breakerTrips;
    r429 += p.r429;
  }
  assert.equal(cells, Object.keys(FAULTS).length * SLOTS.length * MODES.length * GAPS.length);
  // The fault model really does fail reads, trip breakers and rate-limit — on both sides alike.
  assert.ok(failedReads > 0 && trips > 0 && r429 > 0, JSON.stringify({ failedReads, trips, r429 }));
  if (process.env.C4_PRINT_TABLE) console.log(JSON.stringify({ cells, reads, failedReads, trips, r429 }));
});

test("per-request lag model: the poller never evaluates a back-in-time read; skipped ticks per cell (the gate's cost)", async () => {
  const rows = [];
  for (const slotMs of SLOTS) for (const mode of MODES) for (const gap of GAPS) {
    const n = await runCell({ impl: "new", fault: "healthy", mode, gap, slotMs, pairs: mode === "steady" ? 60 : 40 });
    assert.equal(n.evaluatedBack, 0, JSON.stringify({ slotMs, mode, gap }));
    assert.ok(n.reads.every((r) => r.ok));
    rows.push({ slotMs, mode, gap, reads: n.reads.length, skipped: n.skips, skippedPct: +(100 * n.skips / n.reads.length).toFixed(1) });
    if (gap === 5000 || gap === 1000) assert.ok(n.skips / n.reads.length < 0.05, `skips at ${gap} ms: ${n.skips}`);
  }
  if (process.env.C4_PRINT_TABLE) console.table(rows);
});

test("slot recording: snapshot_slot = lowest, snapshot_slot_max = highest; slot_mixed when a later call answered lower; NON-enumerable on the result, nothing on rows", async () => {
  SLOT_MS = 200; now = 1_764_000_000_000; resetWorld(); EP = defaultEp(); resetImpl("new"); resetValuationSlotForTests();
  range = [0, 68];
  await pnl.buildPositionMapFromAccounts([POS]); // cold: positions, dependencies, mints
  // A re-range read whose second call lands on a backend 3 slots behind the first.
  range = [140, 208];
  let n = 0;
  const lags = [0, 3];
  for (let i = 0; i < 4; i++) EP[i].lagMax = 0;
  const realLag = lagRng;
  lagRng = [0, 1, 2, 3].map(() => () => 0);
  const orig = Connection.prototype.getMultipleAccountsInfoAndContext;
  Connection.prototype.getMultipleAccountsInfoAndContext = async function (keys, cfg) {
    const res = await fakeRequest(this, keys, cfg);
    const lag = lags[n++] ?? 0;
    const slot = res.context.slot - lag;
    return { context: { slot }, value: keys.map((k) => accountAt(k.toBase58(), slot)) };
  };
  let map;
  try { map = await pnl.buildPositionMapFromAccounts([POS]); } finally { Connection.prototype.getMultipleAccountsInfoAndContext = orig; lagRng = realLag; }
  const f = map.readSlot;
  assert.equal(n, 2, "union call + the dependency re-read");
  assert.equal(f.slot_mixed, true);
  assert.ok([2, 3].includes(f.snapshot_slot_max - f.snapshot_slot), JSON.stringify(f));
  assert.match(f.slot_endpoint, /^helius#[012]$/, "keyless endpoint label");
  assert.equal("read_endpoint" in f, false);
  assert.equal(Object.keys(map).length, 0, "readSlot is not enumerable");
  const s = getValuationSlotStats();
  assert.equal(s.slot_mixed_reads, 1);
  assert.equal(s.reads_with_slot, 2);
  // The result carries the slot NON-enumerably (an empty-read result needs no network).
  const fake = new Map();
  Object.defineProperty(fake, "readSlot", { value: f, enumerable: false });
  const result = await pnl.buildPositionsFromMapForTests("wallet", fake);
  assert.equal(result.snapshot_slot, f.snapshot_slot);
  assert.equal(result.snapshot_slot_max, f.snapshot_slot_max);
  assert.equal(result.slot_mixed, true);
  const plain = await pnl.buildPositionsFromMapForTests("wallet", new Map());
  assert.deepStrictEqual(Object.keys(result), Object.keys(plain), "same enumerable keys as a slot-less result");
  assert.ok(!/snapshot_slot|slot_mixed|slot_endpoint|read_endpoint/.test(JSON.stringify(result)));
  assert.equal({ ...result }.snapshot_slot, undefined, "an object spread drops it");
  assert.equal("snapshot_slot" in plain, false);
});

test("gate: a regressed read is skipped (logged), a slot_mixed read that is not behind is evaluated, slot-less reads pass without moving the reference", () => {
  let t = 0;
  const guard = createSlotRegressionGuard({ now: () => t });
  const logs = [];
  const logFn = (c, m) => logs.push(`[${c}] ${m}`);
  assert.equal(pollerSlotGate({ snapshot_slot: 500, snapshot_slot_max: 510 }, { guard, logFn }), false);
  assert.equal(guard.reference(), 510);
  assert.equal(pollerSlotGate({ snapshot_slot: 505, snapshot_slot_max: 512, slot_mixed: true }, { guard, logFn }), true);
  assert.match(logs.at(-1), /^\[pnl_warn\] \[SLOT_REGRESSION\] poller read at slot 505 is behind the last evaluated slot 510 \(slots mixed\) — tick skipped$/);
  assert.equal(pollerSlotGate({ snapshot_slot: 511, snapshot_slot_max: 520, slot_mixed: true }, { guard, logFn }), false, "mixed but not behind: evaluated");
  assert.equal(guard.reference(), 520);
  assert.equal(pollerSlotGate({ source: "meteora" }, { guard, logFn }), false, "a read without a slot passes");
  assert.equal(pollerSlotGate({ discovery_reused: true }, { guard, logFn }), false);
  assert.equal(guard.reference(), 520, "and does not move the reference");
  assert.equal(pollerSlotGate({ snapshot_slot: 520 }, { guard, logFn }), false, "the same slot is not behind");
});

test("gate self-healing: a bogus high slot costs at most 3 skipped ticks, or 30 s", () => {
  let t = 0;
  const guard = createSlotRegressionGuard({ now: () => t });
  const logs = [];
  const logFn = (c, m) => logs.push(m);
  pollerSlotGate({ snapshot_slot: 1_000_000_000 }, { guard, logFn }); // bogus
  const verdicts = [];
  for (let n = 0; n < 5; n++) { t += 11_000; verdicts.push(pollerSlotGate({ snapshot_slot: 1000 + n }, { guard, logFn })); } // > 10 s apart: every line logged
  assert.deepStrictEqual(verdicts, [true, true, true, false, false], "3 skips, then the reference resets and reads flow");
  assert.match(logs.find((l) => l.includes("reset")), /reference slot 1000000000 reset after 3 skipped tick\(s\) over \d+ s — evaluating the read at slot 1003/);
  // sparse ticks: 30 s bound (a bogus FIRST reference — later ones do not move it at all)
  const g2 = createSlotRegressionGuard({ now: () => t });
  pollerSlotGate({ snapshot_slot: 2_000_000_000 }, { guard: g2, logFn });
  t += 5_000; assert.equal(pollerSlotGate({ snapshot_slot: 2000 }, { guard: g2, logFn }), true);
  t += 31_000; assert.equal(pollerSlotGate({ snapshot_slot: 2001 }, { guard: g2, logFn }), false);
  // a normal regression costs one tick: the next read is newer
  const g3 = createSlotRegressionGuard({ now: () => t });
  pollerSlotGate({ snapshot_slot: 3000, snapshot_slot_max: 3005 }, { guard: g3, logFn });
  assert.equal(pollerSlotGate({ snapshot_slot: 3003 }, { guard: g3, logFn }), true);
  t += 5_000;
  assert.equal(pollerSlotGate({ snapshot_slot: 3030 }, { guard: g3, logFn }), false);
});

test("gate never throws on garbage slots", () => {
  const guard = createSlotRegressionGuard({ now: () => 0 });
  const garbage = [NaN, -5, 0, "abc", "123", Infinity, 2 ** 60, 1e308, null, undefined, {}, [], true, 10n, Symbol("x")];
  for (const g of garbage) {
    assert.doesNotThrow(() => pollerSlotGate({ snapshot_slot: g, snapshot_slot_max: g }, { guard, logFn: () => {} }));
    assert.doesNotThrow(() => pollerSlotGate(g, { guard, logFn: () => {} }));
  }
  assert.doesNotThrow(() => pollerSlotGate(null, { guard, logFn: () => { throw new Error("log"); } }));
  assert.equal(validSlot("123"), 123);
  for (const g of [NaN, -5, 0, "abc", Infinity, 2 ** 60, true, null]) assert.equal(validSlot(g), null, String(g));
});

test("counters and the rate-limited [SLOT_STATS] line: silent while nothing changed, at most one per 10 min, keyless endpoint labels only", () => {
  resetValuationSlotForTests();
  slotLogs.length = 0;
  now = 1_764_000_000_000;
  for (let n = 0; n < 50; n++) vs.noteValuationRead({ snapshot_slot: 100 + n, snapshot_slot_max: 100 + n, slot_mixed: false });
  assert.equal(slotLogs.length, 0, "healthy reads: silent");
  const g = vs.pollerSlotGuard;
  pollerSlotGate({ snapshot_slot: 1000, snapshot_slot_max: 1000 }, { logFn: () => {} });
  pollerSlotGate({ snapshot_slot: 998, slot_endpoint: "helius#1" }, { logFn: () => {} });
  assert.equal(slotLogs.length, 1);
  assert.match(slotLogs[0], /^\[PNL_RPC\] \[SLOT_STATS\] since last summary: 50 valuation reads with a slot, 0 with a later call at a lower slot \(recorded only\), 1 poller ticks skipped \[SLOT_REGRESSION\] \(slots behind <=2:1; max ever 2\) — answered by helius#1 1, reference resets 0, implausibly high slots not taken as reference 0$/);
  now += 5_000;
  pollerSlotGate({ snapshot_slot: 900 }, { logFn: () => {} });
  vs.noteValuationRead({ snapshot_slot: 5, slot_mixed: true });
  assert.equal(slotLogs.length, 1, "not again within 10 min");
  now += 10 * 60_000;
  vs.noteValuationRead({ snapshot_slot: 6 });
  assert.equal(slotLogs.length, 2);
  assert.match(slotLogs[1], /1 with a later call at a lower slot .* 1 poller ticks skipped .*<=100:1/);
  const s = getValuationSlotStats();
  assert.equal(s.regressions_skipped, 2);
  assert.equal(s.regression_max_slots, 100);
  assert.ok(!slotLogs.some((l) => /testkey|api-key|\[\.\./.test(l)), "no key characters");
  // An endpoint value that is not a keyless label is never echoed.
  pollerSlotGate({ snapshot_slot: 1, slot_endpoint: "https://mainnet.helius-rpc.com/ [..b222]" }, { logFn: () => {} });
  assert.ok(!Object.keys(getValuationSlotStats().regression_by_endpoint).some((k) => k.includes("..")));
  void g;
});

test("the poller: slot gate after the stale check, counted as its own poll-gap cause, returning before anything is evaluated", () => {
  const index = fs.readFileSync(new URL("../index.js", import.meta.url), "utf8");
  const start = index.indexOf("const pnlPollInterval = setInterval(async () => {");
  const loop = index.indexOf("for (const p of result.positions) {", start);
  const poller = index.slice(start, loop);
  const stale = poller.indexOf("[STALE_SNAPSHOT]");
  const gate = poller.indexOf('if (pollerSlotGate(result)) { _pollGap.noteRefused("slot_regression"); return; }');
  assert.ok(stale > 0 && gate > stale);
  assert.ok(gate < poller.indexOf("_pollGap.noteRead(pollReadStartedAt)"), "a skipped tick is not a read for the gap clock");
  assert.ok(gate < poller.indexOf("publishNewPositions(result)"));
  // exitRulesAlwaysOn = enforce asks the same two questions before it uses a reading
  assert.match(index, /usable: \(result\) => \{\n\s+const age = snapshotAgeMs\(result\);\n\s+if \(age != null && age > Math\.max\(2 \* pnlPollMs, 15_000\)\) return "stale_snapshot";\n\s+return pollerSlotGate\(result\) \? "slot_regression" : null;/);
  const gap = fs.readFileSync(new URL("../poll-gap.js", import.meta.url), "utf8");
  assert.match(gap, /\["stale_snapshot", "stale snapshot"\],\n\s+\["slot_regression", "slot regression"\],/);
});

test("the valuation read sends no minContextSlot and tools/rpc.js is the parent's", async (t) => {
  const src = fs.readFileSync(new URL("../tools/pnl.js", import.meta.url), "utf8");
  assert.ok(!/minContextSlot/.test(src.replace(/\/\/[^\n]*/g, "")), "no minContextSlot in tools/pnl.js code");
  if (!hasGit()) { t.skip("no git"); return; }
  const wt = fileURLToPath(new URL("..", import.meta.url));
  const parentRpc = gitAt(wt, ["show", `${PARENT_COMMIT}:tools/rpc.js`]).toString();
  // 2026-12-30: whole lines that only time requests for the dashboard (service-latency.js) were added.
  const TIMING = /service-latency|ANSWERED_RPC_ERRORS = |^\/\/ JSON-RPC errors that answer|^\/\*\* Clock of one HTTP request|^\s*(const served = heliusClock\(|served\(|\{ limitMs: |\/\/ The pool stops waiting after CALL_TIMEOUT_MS)/;
  const now = fs.readFileSync(new URL("../tools/rpc.js", import.meta.url), "utf8")
    .replace(/\nfunction heliusClock\([\s\S]*?\n\}\n/, "\n").split("\n").filter((l) => !TIMING.test(l)).join("\n");
  const squeeze = (s) => s.replace(/\n{2,}/g, "\n");
  assert.equal(squeeze(now), squeeze(parentRpc), "tools/rpc.js unchanged");
});

test("readWalletMintBalance: an answer below the requested minContextSlot is 'behind'; -32016 too; at or above it is read", async () => {
  const conn = wallet.getConnection();
  const savedReq = conn._rpcRequest;
  const answer = (slot) => async () => ({ result: { context: { slot }, value: [{ account: { data: { parsed: { info: { tokenAmount: { uiAmountString: "12.5" } } } } } }] } });
  try {
    conn._rpcRequest = answer(990);
    assert.deepStrictEqual(await wallet.readWalletMintBalance(MINT_X, { minContextSlot: 1000 }), { balance: null, behind: true, slot: 990, min_slot: 1000 });
    conn._rpcRequest = answer(1000);
    assert.deepStrictEqual(await wallet.readWalletMintBalance(MINT_X, { minContextSlot: 1000 }), { balance: 12.5, behind: false, slot: 1000, min_slot: 1000 });
    conn._rpcRequest = answer(990);
    assert.equal((await wallet.readWalletMintBalance(MINT_X)).balance, 12.5, "no minimum: any slot is read");
    conn._rpcRequest = async () => ({ error: { code: -32016, message: "Minimum context slot has not been reached" } });
    assert.equal((await wallet.readWalletMintBalance(MINT_X, { minContextSlot: 1000 })).behind, true);
    conn._rpcRequest = async () => ({ error: { code: -32602, message: "Invalid params" } });
    await assert.rejects(wallet.readWalletMintBalance(MINT_X, { minContextSlot: 1000 }), /-32602/);
  } finally {
    conn._rpcRequest = savedReq;
  }
  void SolanaJSONRPCError;
});

// ── review 4, finding 2: a false high slot costs no later good read; long pauses are followed ──
test("reference cap: a bogus far-ahead slot is evaluated but does not move the reference — the next good reads are not skipped, even when it repeats", () => {
  let t = 0;
  const guard = createSlotRegressionGuard({ now: () => t });
  const slot = () => Math.floor(t / 200);
  t = 1_000_000;
  pollerSlotGate({ snapshot_slot: slot() }, { guard, logFn: () => {} }); // first reference, as is
  assert.equal(guard.reference(), slot());
  let skips = 0;
  for (let n = 0; n < 200; n++) {
    t += 5_000;
    const bogus = n % 3 === 0;
    const s = bogus ? slot() + 1_000_000 : slot() - (n % 4);
    if (pollerSlotGate({ snapshot_slot: s, snapshot_slot_max: s }, { guard, logFn: () => {} })) skips++;
    assert.ok(guard.reference() <= slot() + vs.REF_RISE_SLACK_SLOTS, "the reference stays near the chain");
  }
  assert.equal(skips, 0);
  assert.ok(getValuationSlotStats().reference_rises_held >= 0);
});

test("reference cap: the first reference after a start or a reset is taken as is; a genuine jump after a 2-minute pause is followed without a skip", () => {
  let t = 0;
  const guard = createSlotRegressionGuard({ now: () => t });
  const slot = () => Math.floor(t / 200);
  t = 5_000_000;
  for (let n = 0; n < 10; n++) { t += 5_000; assert.equal(pollerSlotGate({ snapshot_slot: slot() - 1, snapshot_slot_max: slot() }, { guard, logFn: () => {} }), false); }
  const before = guard.reference();
  t += 120_000; // the poller paused; the chain moved on ~600 slots
  assert.equal(pollerSlotGate({ snapshot_slot: slot() - 2, snapshot_slot_max: slot() }, { guard, logFn: () => {} }), false);
  assert.ok(guard.reference() >= before + 600, "the reference follows the jump");
  t += 5_000;
  assert.equal(pollerSlotGate({ snapshot_slot: slot() - 3 }, { guard, logFn: () => {} }), false, "no skip after it");
  // reset → the next reference is taken as is, however high
  const g2 = createSlotRegressionGuard({ now: () => t });
  pollerSlotGate({ snapshot_slot: 10 ** 12 }, { guard: g2, logFn: () => {} });
  assert.equal(g2.reference(), 10 ** 12);
});

test("gate fuzz with the cap: never throws, never more than 3 consecutive skips", () => {
  let t = 1e12;
  const guard = createSlotRegressionGuard({ now: () => t });
  const r = mkRng(9);
  const garbage = [undefined, null, NaN, -1, 0, 1.5, "123", "abc", {}, [], true, Infinity, 2 ** 53, 1e300, 10n, Symbol("x"), Number.MAX_SAFE_INTEGER];
  const pick = () => garbage[Math.floor(r() * garbage.length)];
  let run = 0;
  let maxRun = 0;
  for (let i = 0; i < 50_000; i++) {
    t += Math.floor(r() * 6000);
    const res = r() < 0.2 ? pick() : { snapshot_slot: r() < 0.3 ? pick() : Math.floor(r() * 1e6), snapshot_slot_max: r() < 0.3 ? pick() : Math.floor(r() * 1e6), slot_mixed: pick(), slot_endpoint: pick() };
    let skip;
    assert.doesNotThrow(() => { skip = pollerSlotGate(res, { guard, logFn: () => {} }); });
    if (skip) { run++; maxRun = Math.max(maxRun, run); } else run = 0;
  }
  assert.ok(maxRun <= 3, String(maxRun));
});

test("[SLOT_REGRESSION] line: at most one per 10 s, the next one says how many were held back; every skip still counts", () => {
  let t = 0;
  const guard = createSlotRegressionGuard({ now: () => t, stats: null });
  const logs = [];
  pollerSlotGate({ snapshot_slot: 1000 }, { guard, logFn: (c, m) => logs.push(m) });
  let skips = 0;
  for (let n = 0; n < 12; n++) {
    t += 2_000;
    if (pollerSlotGate({ snapshot_slot: 990 }, { guard, logFn: (c, m) => logs.push(m) })) skips++;
    if (n % 2 === 1) pollerSlotGate({ snapshot_slot: 1000 }, { guard, logFn: (c, m) => logs.push(m) }); // keep the streak short
  }
  assert.equal(skips, 12);
  assert.ok(logs.length <= Math.ceil((12 * 2_000) / 10_000) + 1, String(logs.length));
  assert.match(logs.find((l) => l.includes("held back")), /\(\d+ \[SLOT_REGRESSION\] line\(s\) held back in the last 10 s\)$/);
});

// ── review 4, finding 1: nothing new reaches the model, a stored document or a log beyond rpc.js ──
const WALLET = "WalletTest1111111111111111111111111111111111";
async function withOfflineFetch(fn) {
  const savedFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("offline (test)"); };
  pnl.setLatestSigReaderForTests(() => undefined);
  try { return await fn(); } finally { globalThis.fetch = savedFetch; pnl.setLatestSigReaderForTests(null); }
}
// snapshot_at (new Date()) and a row's age_minutes (the tracked deployed_at is stamped by
// trackPosition with the real clock) depend on the real clock, not the simulated one.
const comparable = (result) => JSON.parse(JSON.stringify(result, (k, v) => (k === "snapshot_at" || k === "age_minutes" ? "<real clock>" : v)));
// The display-only market-price fields (market-pnl.js, 2026-12-02) are a later deliberate addition to
// every row; test/market-pnl.test.js proves every other row field is unchanged by them.
const { MARKET_PNL_FIELDS } = await import("../market-pnl.js");
const withoutMarket = (result) => ({ ...result, positions: (result.positions || []).map((row) => { const o = { ...row }; for (const k of MARKET_PNL_FIELDS) delete o[k]; return o; }) });

test("result shape: JSON.stringify and Object.keys of the result and of every row are identical to the parent's for the same input; the slot is only non-enumerable", async (t) => {
  if (!hasGit()) { t.skip("no git"); return; }
  const parent = await loadParent();
  const state = await import("../state.js");
  state.trackPosition({ position: POS, pool: POOL, pool_name: "A-SOL", strategy: "spot", bin_range: { min: 0, max: 68 }, amount_sol: 1, active_bin: 3, bin_step: 100 });
  parent.pnl.setLatestSigReaderForTests(() => undefined);
  try {
    for (const fault of ["healthy", "err20", "win45"]) for (const mode of MODES) {
      for (const impl of ["parent", "new"]) { SLOT_MS = 200; resetImpl(impl); }
      const outs = {};
      for (const impl of ["parent", "new"]) {
        now = 1_764_000_000_000; range = [0, 68]; resetWorld(); EP = FAULTS[fault]();
        const P = IMPLS[impl]().pnl;
        outs[impl] = [];
        await withOfflineFetch(async () => {
          for (let n = 0; n < 6; n++) {
            if (mode === "rerange") range = range[0] === 0 ? [140, 208] : [0, 68];
            if (mode === "cold") P.resetPositionReadCachesForTests();
            now += 5_000;
            try { outs[impl].push({ ok: true, r: await P.computePositions(WALLET) }); } catch (e) { outs[impl].push({ ok: false, e: e.message }); }
          }
        });
      }
      for (let k = 0; k < outs.parent.length; k++) {
        const a = outs.parent[k];
        const b = outs.new[k].ok ? { ...outs.new[k], r: withoutMarket(outs.new[k].r) } : outs.new[k];
        assert.equal(b.ok, a.ok);
        if (!a.ok) { assert.equal(b.e, a.e); continue; }
        assert.deepStrictEqual(Object.keys(b.r), Object.keys(a.r), `result keys, ${fault}/${mode}`);
        assert.deepStrictEqual(b.r.positions.map((row) => Object.keys(row)), a.r.positions.map((row) => Object.keys(row)), `row keys, ${fault}/${mode}`);
        assert.equal(JSON.stringify(comparable(b.r)), JSON.stringify(comparable(a.r)), `serialised result, ${fault}/${mode}`);
        assert.ok(!/snapshot_slot|slot_mixed|slot_endpoint|read_endpoint/.test(JSON.stringify(b.r)));
        if (b.r.positions.length) assert.ok(Number.isSafeInteger(outs.new[k].r.snapshot_slot), "the slot is there for the gate");
      }
    }
  } finally {
    parent.pnl.setLatestSigReaderForTests(null);
  }
});

test("the poller receives the slot through the real getMyPositions path (fresh read and cache), and through the discovery-share copy; the tool result has no slot key", async () => {
  const dlmm = await import("../tools/dlmm.js");
  const state = await import("../state.js");
  state.trackPosition({ position: POS, pool: POOL, pool_name: "A-SOL", strategy: "spot", bin_range: { min: 0, max: 68 }, amount_sol: 1, active_bin: 3, bin_step: 100 });
  SLOT_MS = 200; now = 1_764_000_000_000; range = [0, 68]; resetWorld(); EP = defaultEp(); resetImpl("new");
  await withOfflineFetch(async () => {
    const fresh = await dlmm.getMyPositions({ force: true, silent: true });
    assert.ok(Array.isArray(fresh.positions) && fresh.positions.length === 1, JSON.stringify(fresh).slice(0, 200));
    assert.ok(Number.isSafeInteger(fresh.snapshot_slot), "fresh read: slot present");
    assert.equal(Object.getOwnPropertyDescriptor(fresh, "snapshot_slot").enumerable, false);
    const cached = await dlmm.getMyPositions({ silent: true });
    assert.equal(cached, fresh, "the cache serves the same object");
    assert.equal(cached.snapshot_slot, fresh.snapshot_slot);
    const shared = dlmm.restrictPositionResultToTrackedForTests(fresh);
    assert.notEqual(shared, fresh);
    assert.equal(shared.snapshot_slot, fresh.snapshot_slot, "the discovery-share copy keeps the slot");
    assert.equal(Object.getOwnPropertyDescriptor(shared, "snapshot_slot").enumerable, false);
    // What the model sees: agent.js sends a tool result as JSON.stringify(result).
    for (const r of [fresh, cached, shared]) {
      const wire = JSON.stringify(r);
      assert.ok(!/snapshot_slot|slot_mixed|slot_endpoint|read_endpoint/.test(wire));
      for (const row of r.positions) assert.ok(!Object.keys(row).some((k) => /slot/.test(k) && k !== "slot"), JSON.stringify(Object.keys(row)));
    }
    const { executeTool } = await import("../tools/executor.js");
    const viaTool = await executeTool("get_my_positions", { force: true });
    assert.ok(!/snapshot_slot|slot_mixed|slot_endpoint|read_endpoint/.test(JSON.stringify(viaTool)), "get_my_positions tool result");
    assert.ok(Number.isSafeInteger(viaTool.snapshot_slot) || viaTool.positions?.length === 0);
    // 2026-12-02 (market-pnl.js): the real get_my_positions result rows carry the display-only market
    // fields; the text the model receives (agent.js → jsonForModel) and the audit summary carry none.
    const { MARKET_PNL_FIELDS, jsonForModel } = await import("../market-pnl.js");
    const { summarizeResultForTests } = await import("../tools/executor.js");
    assert.ok(viaTool.positions.length >= 1 && MARKET_PNL_FIELDS.every((k) => k in viaTool.positions[0]), "the rows carry the fields");
    viaTool.positions[0].pnl_market_pct = -2.84; viaTool.positions[0].pnl_market_sol = -0.0394; // as when shown
    for (const wire of [jsonForModel(viaTool), JSON.stringify(summarizeResultForTests(viaTool))]) {
      for (const k of MARKET_PNL_FIELDS) assert.ok(!wire.includes(`"${k}"`), `${k} reached the model / the audit log`);
    }
    const stripped = { ...viaTool, positions: viaTool.positions.map((r) => { const o = { ...r }; for (const k of MARKET_PNL_FIELDS) delete o[k]; return o; }) };
    assert.equal(jsonForModel(viaTool), JSON.stringify(stripped), "otherwise byte-identical");
  });
  const agent = fs.readFileSync(new URL("../agent.js", import.meta.url), "utf8");
  assert.match(agent, /content: jsonForModel\(next \? \{ \.\.\.shown, \.\.\.next \} : shown\),/, "tool results go to the model through jsonForModel (JSON.stringify without the market fields)");
});

test("E4 trailing re-read (readPositionValuationIsolated): no effect on the result / row shape, the cache, the gate or the read counters", async () => {
  const dlmm = await import("../tools/dlmm.js");
  const state = await import("../state.js");
  state.trackPosition({ position: POS, pool: POOL, pool_name: "A-SOL", strategy: "spot", bin_range: { min: 0, max: 68 }, amount_sol: 1, active_bin: 3, bin_step: 100 });
  SLOT_MS = 200; now = 1_764_000_000_000; range = [0, 68]; resetWorld(); EP = defaultEp(); resetImpl("new");
  await withOfflineFetch(async () => {
    const first = await dlmm.getMyPositions({ force: true, silent: true });
    assert.ok(first.positions.length === 1);
    vs.pollerSlotGate(first); // the poller's own gate takes its reference from the poller's read
    const ref = vs.pollerSlotGuard.reference();
    const stats = JSON.stringify(vs.getValuationSlotStats());
    const reread = await pnl.readPositionValuationIsolated(POS, { tracked: state.getTrackedPosition(POS) });
    assert.ok(["ok", "skipped", "unusable"].includes(reread.status), JSON.stringify(reread));
    assert.ok(Number.isSafeInteger(reread.slot), "the re-read knows its own slot");
    assert.equal(vs.pollerSlotGuard.reference(), ref, "the gate's reference does not move");
    assert.equal(JSON.stringify(vs.getValuationSlotStats()), stats, "not counted as a valuation read");
    const cached = await dlmm.getMyPositions({ silent: true });
    assert.equal(cached, first, "the position cache still serves the poller's read");
    const second = await dlmm.getMyPositions({ force: true, silent: true });
    assert.deepStrictEqual(Object.keys(second), Object.keys(first), "result keys");
    assert.deepStrictEqual(second.positions.map((row) => Object.keys(row)), first.positions.map((row) => Object.keys(row)), "row keys");
    // Values move between two reads of the simulated world (active bin, validated_at); the SHAPE
    // (every key at every depth, with its type) must not.
    const shape = (o) => JSON.stringify(o, (k, v) => (v !== null && typeof v === "object" ? v : typeof v));
    assert.equal(shape(second), shape(first), "serialised shape");
    assert.ok(!/snapshot_slot|slot_mixed|slot_endpoint|read_endpoint|reread/.test(JSON.stringify(second)));
    assert.ok(Number.isSafeInteger(second.snapshot_slot), "the poller's read still carries its own slot");
  });
});

test("guard: no file writes read_endpoint; no file outside tools/pnl.js / tools/dlmm.js / valuation-slot.js / index.js names the slot fields", (t) => {
  if (!hasGit()) { t.skip("no git"); return; }
  const wt = fileURLToPath(new URL("..", import.meta.url));
  const files = gitAt(wt, ["ls-files", "*.js", "*.mjs", "*.cjs"]).toString().split("\n").filter((f) => f && !f.startsWith("test/") && !f.startsWith("docs/"));
  const allowed = new Set(["tools/pnl.js", "tools/dlmm.js", "valuation-slot.js", "index.js", "poll-gap.js"]);
  for (const f of files) {
    const src = fs.readFileSync(path.join(wt, f), "utf8");
    assert.ok(!src.includes("read_endpoint"), `${f} names read_endpoint`);
    if (!allowed.has(f)) assert.ok(!/snapshot_slot|slot_endpoint|slot_mixed/.test(src), `${f} names a slot field`);
  }
  for (const f of ["agent.js", "prompt.js", "tools/executor.js"]) {
    assert.ok(!/snapshot_slot|slot_endpoint|slot_mixed/.test(fs.readFileSync(path.join(wt, f), "utf8")), f);
  }
});

test("no unhandled rejections anywhere above", async () => {
  await new Promise((r) => saved.setTimeout(r, 0));
  assert.deepStrictEqual(unhandled, []);
});
