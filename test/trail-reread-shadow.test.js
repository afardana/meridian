process.env.OPENAI_API_KEY = "mock-key";
process.env.OPENROUTER_API_KEY = "mock-key";
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { PublicKey } from "@solana/web3.js";
import { MintLayout, TOKEN_PROGRAM_ID, MINT_SIZE } from "@solana/spl-token";

// Trailing re-read confirmation — LOG ONLY (trail-reread-shadow.js, 2026-12-01, efficiency E4;
// docs/experiments/trailing-reread-confirm.md). At a trailing TP's first breach one isolated
// re-read of the position; the episode records whether it agrees and how the live confirmation
// ended. Pure machine, the isolated read, the grader, then: the same ticks through the real state
// functions with the mode off and on (re-read answering / failing / timing out) change nothing live.

const T = await import("../trail-reread-shadow.js");
const S = await import("../state.js");
const { config } = await import("../config.js");
const { buildPerfRecord } = await import("../perf-record.js");
const PNL = await import("../tools/pnl.js");
const RPC = await import("../tools/rpc.js");
const VS = await import("../valuation-slot.js");
const L = await import("../scripts/experiments/lib.js");
const { experimentById } = await import("../scripts/experiments/definitions.js");
await S.ensureStateInitialized();

const T0 = Date.parse("2026-12-01T06:00:00+07:00");
const at = (sec) => T0 + sec * 1000;
const BOOT = T.TRAIL_REREAD_BOOT_ID;
const MGMT = { trailRereadShadowMode: "shadow" };
const reading = (o = {}) => ({
  kind: "reading", source: "poller", fresh: true, suspect: false, ready: true, pnl: 1.3, activeBin: -500, readSlot: 1000, readSlotMax: 1001, readEndpoint: "helius#0",
  capitalSol: 1, capitalRebasePending: false,
  exit: { action: "TRAILING_TP", threshold_pnl_pct: 1.5, peak_pnl_pct: 3.0 },
  registration: { fire: false, count: 1, action: "TRAILING_TP", stale: false },
  gate: {}, ...o,
});
const none = (o = {}) => reading({ exit: null, registration: { fire: false, count: 0, action: null, stale: false }, ...o });
let addrSeq = 0;
const addr = () => `TRR_ADDR_${addrSeq++}`;

// ── config ─────────────────────────────────────────────────────────────────────────────────────
test("config: default shadow, enforce built (2026-12-17, operator-only), update_config takes off | shadow only", () => {
  assert.equal(config.management.trailRereadShadowMode, "shadow");
  assert.deepEqual(T.trailRereadConfig({}), { mode: "shadow" });
  assert.deepEqual(T.trailRereadConfig({ trailRereadShadowMode: "off" }), { mode: "off" });
  assert.deepEqual(T.trailRereadConfig({ trailRereadShadowMode: "enforce" }), { mode: "enforce" });
  assert.equal(T.trailRereadConfig({ trailRereadShadowMode: "bogus" }).mode, "shadow");
  assert.equal(T.trailRereadConfig({ trailRereadShadowMode: "ENFORCE" }).mode, "shadow", "strict case");
  const exe = fs.readFileSync(new URL("../tools/executor.js", import.meta.url), "utf8");
  assert.match(exe, /trailRereadShadowMode: \["management", "trailRereadShadowMode"\]/);
  assert.match(exe, /"trailRereadShadowMode" && !\["off", "shadow"\]\.includes\(val\)/);
  const cfg = fs.readFileSync(new URL("../config.js", import.meta.url), "utf8");
  assert.match(cfg, /trailRereadShadowMode:\s+TRAIL_REREAD_STORED_MODES\.includes\(u\.trailRereadShadowMode\)/);
  assert.match(cfg, /fresh\.trailRereadShadowMode/);
  assert.match(fs.readFileSync(new URL("../tools/definitions.js", import.meta.url), "utf8"), /trailRereadShadowMode/);
});

// ── the pure machine ───────────────────────────────────────────────────────────────────────────
function step(store, a, obs, sec, opt) { return T.stepTrailReread(store, a, obs, at(sec), opt); }
const ok = (pnl, slot = 1003, extra = {}) => ({ status: "ok", pnl_pct: pnl, slot, endpoint: "helius#1", active_bin: -500, at: at(1), lag_ms: 400, ...extra });

test("first breach opens one episode and asks for one re-read; nothing else starts one", () => {
  T._resetTrailRereadForTests();
  const a = addr();
  const r = step(null, a, reading(), 15);
  assert.equal(r.store.episodes, 1);
  assert.equal(r.store.open.reread_status, "pending");
  assert.deepEqual(r.launch, { first_at: new Date(at(15)).toISOString() });
  assert.equal(r.store.open.first_slot_max, 1001);
  assert.equal(r.store.open.endpoint_first, "helius#0");
  assert.equal(T.trailRereadInFlight(), 1);
  assert.deepEqual(r.events.map((e) => e.type), ["start"]);
  T.releaseTrailReread();
  for (const [why, o] of [
    ["overshoot shortcut (fired at once)", reading({ registration: { fire: true, count: 1, action: "TRAILING_TP" } })],
    ["second registration", reading({ registration: { fire: false, count: 2, action: "TRAILING_TP" } })],
    ["repeated valuation", reading({ fresh: false, registration: { fire: false, count: 1, stale: true } })],
    ["suspect", reading({ suspect: true })],
    ["not ready", reading({ ready: false })],
    ["capital re-base pending", reading({ capitalRebasePending: true })],
    ["management cycle", reading({ source: "management" })],
    ["other rule", reading({ exit: { action: "STOP_LOSS", threshold_pnl_pct: -15 } })],
  ]) {
    const x = step(null, addr(), o, 15);
    assert.equal(x.store, null, why);
    assert.equal(x.launch, null, why);
  }
  assert.equal(T.trailRereadInFlight(), 0);
});

test("agreement at the 0.5 pp boundary, the threshold, contradicted re-reads, slots, endpoint labels", () => {
  const ep = { first_pnl_pct: 1.0, threshold_pct: 1.0, first_slot: 1000, first_slot_max: 1002, endpoint_first: "helius#0" };
  assert.equal(T.classifyReread(ep, ok(0.5)).agrees, true, "gap exactly 0.5 pp agrees");
  const c = T.classifyReread(ep, ok(0.49));
  assert.equal(c.agrees, false, "gap 0.51 pp disagrees");
  assert.equal(c.gap_pp, 0.51);
  assert.equal(T.classifyReread(ep, ok(1.0)).agrees, true, "at the threshold agrees");
  assert.equal(T.classifyReread(ep, ok(1.01)).agrees, false, "above the threshold disagrees");
  // slots: the re-read's slot against the HIGHEST slot of the first reading's calls
  assert.equal(T.classifyReread(ep, ok(1.0, 1002)).reread_status, "ok", "at the first reading's highest slot: usable");
  assert.equal(T.classifyReread(ep, ok(1.0, 1002)).slot_delta, 0);
  assert.equal(T.classifyReread(ep, ok(1.0, 1001)).reread_status, "stale_slot", "above its lowest but below its highest: stale");
  assert.equal(T.classifyReread(ep, ok(1.0, 999)).reread_status, "stale_slot");
  assert.equal(T.classifyReread({ ...ep, first_slot_max: null }, ok(1.0, 1001)).reread_status, "ok", "no max recorded: the lowest decides");
  assert.equal(T.classifyReread({ ...ep, first_slot: null, first_slot_max: null }, ok(1.0)).slot_check, "time_only");
  assert.equal(T.classifyReread(ep, ok(1.0, null)).slot_check, "time_only");
  // endpoints: C4's keyless labels; "unknown" / missing → endpoint_known false, differs null
  assert.deepEqual([T.classifyReread(ep, ok(1.0)).endpoint_known, T.classifyReread(ep, ok(1.0)).endpoint_differs], [true, true]);
  assert.equal(T.classifyReread(ep, ok(1.0, 1003, { endpoint: "helius#0" })).endpoint_differs, false);
  for (const e of ["unknown", null]) {
    const x = T.classifyReread(ep, ok(1.0, 1003, { endpoint: e }));
    assert.deepEqual([x.endpoint_known, x.endpoint_differs], [false, null]);
  }
  assert.equal(T.classifyReread({ ...ep, endpoint_first: null }, ok(1.0)).endpoint_known, false);
  assert.equal(T.classifyReread(ep, { status: "timeout" }).reread_status, "timeout");
  assert.equal(T.classifyReread(ep, { status: "failed", reason: "x" }).reread_status, "failed");
  assert.equal(T.classifyReread(ep, { status: "unusable" }).reread_status, "unusable");
  assert.equal(T.classifyReread(ep, { status: "skipped", reason: "pool is not SOL-quoted" }).reread_status, "skipped:pool is not SOL-quoted");

  // counts through applyTrailReread
  T._resetTrailRereadForTests();
  const a = addr();
  let s = step(null, a, reading({ pnl: 1.3 }), 15).store;
  T.releaseTrailReread();
  const fa = s.open.first_at;
  s = T.applyTrailReread(s, fa, ok(0.6)).store; // gap 0.7 > 0.5
  assert.equal(s.open.agrees, false);
  assert.deepEqual([s.counts.reread_ok, s.counts.disagrees, s.counts.contradicted], [1, 1, 1]);
  assert.equal(T.applyTrailReread(s, fa, ok(1.2)).changed, false, "applied once");
  assert.equal(T.applyTrailReread(s, "1999-01-01T00:00:00.000Z", ok(1.2)).changed, false, "unknown episode");
});

test("live outcomes: confirmed, cancelled, superseded, unresolved", () => {
  const open = () => { T._resetTrailRereadForTests(); const a = addr(); const r = step(null, a, reading(), 15); return { a, s: r.store }; };
  const fin = (s) => s.recent[s.recent.length - 1];
  // confirmed (poller)
  let { a, s } = open();
  let r = step(s, a, reading({ pnl: 1.25, registration: { fire: true, count: 2, action: "TRAILING_TP" } }), 35);
  assert.equal(fin(r.store).live_outcome, "confirmed");
  assert.equal(fin(r.store).live_signal_pnl_pct, 1.25);
  assert.equal(fin(r.store).delay_ms, 20_000);
  assert.equal(fin(r.store).live_signal_source, "poller");
  // confirmed (management cycle)
  ({ a, s } = open());
  r = step(s, a, reading({ source: "management", pnl: 1.1, registration: null }), 60);
  assert.equal(fin(r.store).live_outcome, "confirmed");
  assert.equal(fin(r.store).live_signal_source, "management");
  // management cycle without an exit leaves it open
  ({ a, s } = open());
  assert.ok(step(s, a, none({ source: "management", pnl: 2.5, registration: null }), 60).store.open);
  // cancelled: next fresh trusted reading above the threshold
  ({ a, s } = open());
  r = step(s, a, none({ pnl: 1.8 }), 20);
  assert.equal(fin(r.store).live_outcome, "cancelled");
  assert.equal(fin(r.store).cancel_pnl_pct, 1.8);
  // unresolved: cleared by a suspect / repeated reading, or at/under the threshold with no exit
  for (const [o, why] of [[none({ pnl: 1.8, suspect: true }), "suspect"], [none({ pnl: 1.8, fresh: false }), "repeated"], [none({ pnl: 1.4 }), "at or under"]]) {
    ({ a, s } = open());
    r = step(s, a, o, 20);
    assert.equal(fin(r.store).live_outcome, "unresolved", why);
    assert.match(fin(r.store).live_reason, new RegExp(why));
  }
  ({ a, s } = open());
  assert.equal(fin(step(s, a, { kind: "not_ready" }, 20).store).live_outcome, "unresolved");
  // a stale trailing tick neither confirms nor clears
  ({ a, s } = open());
  assert.ok(step(s, a, reading({ fresh: false, registration: { fire: false, count: 1, stale: true } }), 20).store.open);
  // restarted streak → unresolved, and a new episode (rate-limited re-read)
  ({ a, s } = open());
  r = step(s, a, reading(), 20);
  assert.equal(r.store.recent[0].live_outcome, "unresolved");
  assert.equal(r.store.open.reread_status, "skipped:rate_limit");
  assert.equal(r.store.episodes, 2);
  // superseded: other signal, closed, hold
  ({ a, s } = open());
  assert.equal(fin(step(s, a, reading({ exit: { action: "STOP_LOSS" }, registration: { fire: false, count: 1, action: "STOP_LOSS" } }), 20).store).live_outcome, "superseded");
  ({ a, s } = open());
  assert.equal(fin(step(s, a, { kind: "closed" }, 20).store).live_reason, "closed by another path");
  ({ a, s } = open());
  assert.equal(fin(step(s, a, { kind: "hold" }, 20).store).live_reason, "HOLD set");
  // restart (other boot id) and the 15-min cap
  ({ a, s } = open());
  r = step(s, a, none({ pnl: 3 }), 20, { bootId: "other-process" });
  assert.equal(r.store.recent[0].live_reason, "restart");
  assert.equal(r.store.recent[0].reread_status, "failed", "a pending re-read of an earlier process is lost");
  ({ a, s } = open());
  assert.match(fin(step(s, a, reading({ fresh: false, registration: { stale: true, count: 1 } }), 15 + 16 * 60).store).live_reason, /15 min/);
  T._resetTrailRereadForTests();
});

test("rate limits: one re-read per position per 60 s, two in flight, draining, close in flight", () => {
  T._resetTrailRereadForTests();
  const a = addr(), b = addr(), c = addr();
  assert.equal(step(null, a, reading(), 0).store.open.reread_status, "pending");
  assert.equal(step(null, b, reading(), 0).store.open.reread_status, "pending");
  assert.equal(step(null, c, reading(), 0).store.open.reread_status, "skipped:in_flight_cap");
  T.releaseTrailReread(); T.releaseTrailReread();
  assert.equal(step(null, a, reading(), 59).store.open.reread_status, "skipped:rate_limit");
  assert.equal(step(null, a, reading(), 61).store.open.reread_status, "pending");
  T.releaseTrailReread();
  assert.equal(step(null, addr(), reading({ gate: { draining: true } }), 61).store.open.reread_status, "skipped:draining");
  assert.equal(step(null, addr(), reading({ gate: { closeInFlight: true } }), 61).store.open.reread_status, "skipped:close_in_flight");
  assert.equal(T.trailRereadInFlight(), 0);
  T._resetTrailRereadForTests();
});

test("daily cap: at most 20 re-reads per rolling 24 h process-wide; beyond it skipped:daily_cap", () => {
  T._resetTrailRereadForTests();
  assert.equal(T.TRAIL_REREAD_DAILY_CAP, 20);
  for (let i = 0; i < 20; i++) {
    assert.equal(step(null, addr(), reading(), i * 600).store.open.reread_status, "pending", `re-read ${i + 1}`);
    T.releaseTrailReread();
  }
  assert.equal(step(null, addr(), reading(), 20 * 600).store.open.reread_status, "skipped:daily_cap");
  assert.equal(T.trailRereadStats().started_24h, 20);
  // the window rolls: 24 h after the first one, one more may start
  assert.equal(step(null, addr(), reading(), 24 * 3600 + 1).store.open.reread_status, "pending");
  T.releaseTrailReread();
  const st = T.trailRereadStats();
  assert.equal(st.started, 21);
  assert.ok(st.skipped >= 1);
  T._resetTrailRereadForTests();
});

test("mode off: nothing starts; an open episode ends unresolved; the record helper closes an open one", () => {
  T._resetTrailRereadForTests();
  const pos = { position: "X", pool_name: "TRR-SOL" };
  assert.equal(T.advanceTrailRereadShadow(pos, "X", reading(), { trailRereadShadowMode: "off" }, at(0)).changed, false);
  assert.equal(pos.trail_reread_shadow, undefined, "mode off: the field stays absent");
  const r = T.advanceTrailRereadShadow(pos, "X", reading(), MGMT, at(0));
  assert.equal(r.changed, true);
  assert.match(r.lines[0], /^\[TRAIL_REREAD_SHADOW\] TRR-SOL: first trailing breach at pnl 1\.30% \(threshold 1\.50%, peak 3\.00%, slot 1000\) — re-reading once \(trailRereadShadowMode=shadow\)$/);
  const rec = T.trailRereadRecordField(pos, at(30));
  assert.equal(rec.recent[0].live_outcome, "superseded");
  assert.ok(pos.trail_reread_shadow.open, "the record helper does not mutate the position");
  const off = T.advanceTrailRereadShadow(pos, "X", reading(), { trailRereadShadowMode: "off" }, at(20));
  assert.equal(pos.trail_reread_shadow.recent[0].live_reason, "trailRereadShadowMode=off");
  assert.match(off.lines[0], /episode ended unresolved after 20s/);
  assert.equal(T.trailRereadRecordField({}), null);
  T._resetTrailRereadForTests();
});

test("runTrailReread: answer, failure, timeout; the slot is freed when the read itself settles", async () => {
  T._resetTrailRereadForTests();
  const got = [];
  T.planTrailReread("A", 0, {});
  await T.runTrailReread({ read: async () => ok(1.2), onResult: (r) => got.push(r) });
  assert.equal(got[0].status, "ok");
  assert.ok(got[0].lag_ms >= 0);
  assert.equal(T.trailRereadInFlight(), 0);
  T.planTrailReread("B", 0, {});
  await T.runTrailReread({ read: async () => { throw new Error("boom"); }, onResult: (r) => got.push(r) });
  assert.equal(got[1].status, "failed");
  T.planTrailReread("C", 0, {});
  let resolveLate;
  const late = new Promise((r) => { resolveLate = r; });
  await T.runTrailReread({ read: () => late, timeoutMs: 15, onResult: (r) => got.push(r) });
  assert.equal(got[2].status, "timeout");
  assert.equal(T.trailRereadInFlight(), 1, "still in flight after the timeout");
  resolveLate(ok(1));
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(T.trailRereadInFlight(), 0);
  assert.equal(got.length, 3, "a late answer after the timeout is not delivered");
  T._resetTrailRereadForTests();
});

// ── the isolated read (tools/pnl.js) ───────────────────────────────────────────────────────────
const CLOCK = "SysvarC1ock11111111111111111111111111111111";
const PROGRAM_ID = new PublicKey("LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo");
const keyOf = (seed) => new PublicKey(createHash("sha256").update(String(seed)).digest());
const jsonInfo = (obj) => ({ data: Buffer.from(JSON.stringify(obj)), owner: PROGRAM_ID, lamports: 1, executable: false });
function mintInfo(decimals) {
  const data = Buffer.alloc(MINT_SIZE);
  MintLayout.encode({ mintAuthorityOption: 0, mintAuthority: PublicKey.default, supply: 1_000_000n, decimals, isInitialized: true, freezeAuthorityOption: 0, freezeAuthority: PublicKey.default }, data);
  return { data, owner: TOKEN_PROGRAM_ID, lamports: 1, executable: false };
}
const chain = new Map();
const POOL = keyOf("pool:TRR").toBase58(), MINT_X = keyOf("mintX:TRR").toBase58(), POSITION = keyOf("pos:TRR").toBase58();
chain.set(CLOCK, jsonInfo({ kind: "clock", slot: 4242 }));
chain.set(MINT_X, mintInfo(6));
chain.set(config.tokens.SOL, mintInfo(9));
chain.set(POOL, jsonInfo({ kind: "lbPair", tokenXMint: MINT_X, tokenYMint: config.tokens.SOL, activeId: -100, binStep: 100 }));
chain.set(keyOf("bin:0").toBase58(), jsonInfo({ kind: "binArray" }));
chain.set(POSITION, jsonInfo({ kind: "position", lbPair: POOL, lower: -130, upper: -62 }));
const rpcCalls = [];
const fakeDlmm = {
  ClockLayout: { decode: (data) => JSON.parse(Buffer.from(data).toString()) },
  createProgram: () => ({ programId: PROGRAM_ID }),
  decodeAccount: (_p, type, data) => {
    const o = JSON.parse(Buffer.from(data).toString());
    if (o.kind !== type) throw new Error(`not a ${type}`);
    return type === "lbPair" ? { ...o, tokenXMint: new PublicKey(o.tokenXMint), tokenYMint: new PublicKey(o.tokenYMint), rewardInfos: [] } : o;
  },
  wrapPosition: (_p, address, info) => {
    const o = JSON.parse(Buffer.from(info.data).toString());
    return { address, raw: o, lbPair: () => new PublicKey(o.lbPair), owner: () => keyOf("wallet"), lowerBinId: () => ({ toString: () => String(o.lower) }), upperBinId: () => ({ toString: () => String(o.upper) }), getBinArrayKeysCoverage: () => [keyOf("bin:0")] };
  },
  default: {
    processPosition: async (_p, lbPair, clock, wrapper) => ({ lowerBinId: wrapper.raw.lower, upperBinId: wrapper.raw.upper, totalXAmount: "2000000", totalYAmount: "400000000", feeX: "10000", feeY: "2000000", positionBinData: [] }),
  },
};
let fakeSlot = 7777;
async function fakeCallRpc(operation, meta) {
  rpcCalls.push(meta);
  return operation({
    getMultipleAccountsInfo: async (keys) => keys.map((k) => chain.get(k.toBase58()) ?? null),
    getMultipleAccountsInfoAndContext: async (keys, commitment) => {
      assert.equal(commitment, "confirmed", "the same plain request as a valuation read (no minContextSlot)");
      return { context: { slot: fakeSlot }, value: keys.map((k) => chain.get(k.toBase58()) ?? null) };
    },
  });
}
const METEORA = { allTimeDeposits: { total: { sol: 1, usd: 200 } }, allTimeWithdrawals: { total: { sol: 0, usd: 0 } }, allTimeFees: { total: { sol: 0.01, usd: 2 } }, pnlSolPctChange: null };

test("isolated read: same valuation as the live calculator, slot recorded, nothing shared written", async () => {
  PNL.setPositionReadDepsForTests({ callRpc: fakeCallRpc, dlmm: fakeDlmm, connection: {} });
  PNL.resetPositionReadCachesForTests();
  try {
    // no cached deposit record → skipped, after one account read
    const skipped = await PNL.readPositionValuationIsolated(POSITION, { tracked: null });
    assert.equal(skipped.status, "skipped");
    assert.equal(skipped.reason, "no cached deposit record");
    assert.equal(skipped.slot, 7777, "the slot the pool answered at (C4 slot facts of the read)");
    assert.equal(skipped.slot_max, 7777);
    PNL.seedValuationCachesForTests({ pool: POOL, byPosition: { [POSITION]: METEORA }, solPrice: 150 });
    const before = {
      positions: JSON.stringify(S.getTrackedPositions()),
      price: PNL.peekLastGoodPrice(config.tokens.SOL),
      feed: JSON.stringify(PNL.getPriceFeedSnapshot()),
      meteora: PNL.peekDepositRecordForReread(POOL, POSITION).record,
      discovery: JSON.stringify(PNL.getPositionDiscoverySnapshot()),
      slotStats: JSON.stringify(VS.getValuationSlotStats()),
      gateRef: VS.pollerSlotGuard.reference(),
    };
    rpcCalls.length = 0;
    fakeSlot = 8888;
    const r = await PNL.readPositionValuationIsolated(POSITION, { tracked: { amount_sol: 1 } });
    assert.equal(r.status, "ok", JSON.stringify(r));
    assert.equal(r.slot, 8888);
    assert.equal(r.active_bin, -100);
    // ONE plain pooled call, exactly as a valuation read's account call: no minContextSlot, no steering
    assert.equal(rpcCalls.length, 1, "one account call for one position");
    assert.deepEqual(Object.keys(rpcCalls[0]).sort(), ["itemCount", "method"]);
    // not a valuation read: [SLOT_STATS] counters and the poller gate's reference do not move
    assert.equal(JSON.stringify(VS.getValuationSlotStats()), before.slotStats);
    assert.equal(VS.pollerSlotGuard.reference(), before.gateRef);
    // the same calculator the live row uses, on the same inputs
    const flat = PNL.flattenPositionMap(await PNL.buildPositionMapFromAccounts([POSITION])).find((f) => f.position === POSITION);
    const direct = PNL.calculateAssetAwareValue(flat, { [config.tokens.SOL]: 150 }, 150, METEORA, !!config.management.solMode, { amount_sol: 1 });
    assert.equal(r.pnl_pct, Math.round(direct.ourPct * 100) / 100);
    // SOL basis: the SOL price cancels for a SOL-quoted pool valued at the pool price
    const v2 = PNL.isolatedValuation(flat, { meteora: METEORA, solUsd: 300, tracked: { amount_sol: 1 } });
    assert.equal(v2.pnl_pct, r.pnl_pct);
    // nothing shared moved: tracked rows, price memory and feed counters, the deposit record, discovery
    assert.equal(JSON.stringify(S.getTrackedPositions()), before.positions);
    assert.deepEqual(PNL.peekLastGoodPrice(config.tokens.SOL), before.price);
    assert.equal(JSON.stringify(PNL.getPriceFeedSnapshot()), before.feed);
    assert.equal(PNL.peekDepositRecordForReread(POOL, POSITION).record, before.meteora);
    assert.equal(JSON.stringify(PNL.getPositionDiscoverySnapshot()), before.discovery);
    // a non-SOL pool is skipped, an error never throws
    const failing = await (async () => { PNL.setPositionReadDepsForTests({ callRpc: async () => { throw new Error("rpc down https://x.example/?api-key=SECRET"); }, dlmm: fakeDlmm, connection: {} }); return PNL.readPositionValuationIsolated(POSITION, {}); })();
    assert.equal(failing.status, "failed");
    assert.ok(!failing.reason.includes("SECRET"), "never a URL in the reason");
  } finally {
    PNL.setPositionReadDepsForTests(null);
    PNL.resetPositionReadCachesForTests();
  }
});


// ── the deposit basis: the re-read is valued on what the poller was served, or skipped ─────────
const WALLET_ADDR = "WaLLet11111111111111111111111111111111111111";
const jsonRes = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, statusText: "x", json: async () => body, text: async () => JSON.stringify(body) });
const recordFor = () => ({ positionAddress: POSITION, poolAddress: POOL, owner: WALLET_ADDR, ...METEORA, pnlSolPctChange: null, feePerTvl24h: 3 });

test("deposit basis: whole record → valued identically to the poller's row; failed refresh (basis copy) and failed refresh + failed signature ({}) → skipped:deposit_record_fallback, no request", async () => {
  const realFetch = globalThis.fetch;
  const saved = { ttl: config.pnl.depositCacheTtlSec, sig: config.pnl.signatureCheckIntervalSec };
  let pnlMode = "ok";
  let sig = "SIG1";
  globalThis.fetch = (url) => {
    const u = String(url);
    if (u.includes("datapi.jup.ag")) return Promise.resolve(jsonRes([{ id: config.tokens.SOL, usdPrice: 150 }, { id: MINT_X, usdPrice: 0.0001 }]));
    if (u.includes("/positions/") && u.includes("/pnl?")) return pnlMode === "ok" ? Promise.resolve(jsonRes({ positions: [recordFor()] })) : Promise.reject(new TypeError("fetch failed"));
    if (u.includes("pool-discovery-api")) return Promise.resolve(jsonRes({ data: [] }));
    return Promise.reject(new Error("unexpected request"));
  };
  PNL.setPositionReadDepsForTests({ callRpc: fakeCallRpc, dlmm: fakeDlmm, connection: {} });
  PNL.resetPositionReadCachesForTests();
  PNL.resetMeteoraCacheForTests();
  PNL.setLatestSigReaderForTests(() => sig);
  config.pnl.depositCacheTtlSec = 300;
  config.pnl.signatureCheckIntervalSec = 1e9;
  try {
    const tracked = { amount_sol: 1 };
    // 1. healthy: the poller's row and the isolated re-read on the deposit state it left behind
    const map = await PNL.buildPositionMapFromAccounts([POSITION]);
    const row = (await PNL.buildPositionsFromMapForTests(WALLET_ADDR, map)).positions.find((r) => r.position === POSITION);
    const dep = PNL.peekDepositRecordForReread(POOL, POSITION);
    assert.equal(dep.status, "ok");
    const r = await PNL.readPositionValuationIsolated(POSITION, { tracked: S.getTrackedPosition(POSITION), pool: POOL, deposit: dep }); // the row's own tracked state (none here)
    assert.equal(r.status, "ok", JSON.stringify(r));
    assert.equal(r.pnl_pct, row.pnl_pct, "valued identically to the poller's row");
    // 2. refresh FAILED with a matching signature: the poller is served the BASIS-only copy
    config.pnl.depositCacheTtlSec = 0; // the next read must refresh
    pnlMode = "fail";
    const served = await PNL.getMeteoraDataForTests(WALLET_ADDR, [{ position: POSITION, pool: POOL }]);
    assert.ok(served[POSITION] && served[POSITION].pnlSolPctChange === undefined, "the poller got a basis-only copy");
    let fb = PNL.peekDepositRecordForReread(POOL, POSITION);
    assert.deepEqual(fb, { status: "fallback" });
    rpcCalls.length = 0;
    let x = await PNL.readPositionValuationIsolated(POSITION, { tracked, pool: POOL, deposit: fb });
    assert.deepEqual([x.status, x.reason], ["skipped", "deposit_record_fallback"]);
    assert.equal(rpcCalls.length, 0, "skipped before any request");
    assert.equal(T.classifyReread({ first_pnl_pct: 1, threshold_pct: 1 }, x).reread_status, "skipped:deposit_record_fallback");
    // 3. refresh failed AND the signature read failed: the poller is served {} (basis = amount_sol)
    sig = undefined;
    config.pnl.signatureCheckIntervalSec = 1; // due again 1 s later: the signature is re-read (and fails)
    const realNow3 = Date.now;
    Date.now = () => realNow3() + 2000; // still inside the 60 s retry wait
    let served2;
    try { served2 = await PNL.getMeteoraDataForTests(WALLET_ADDR, [{ position: POSITION, pool: POOL }]); } finally { Date.now = realNow3; }
    assert.equal(served2[POSITION], null, "the poller got no record");
    fb = PNL.peekDepositRecordForReread(POOL, POSITION);
    assert.deepEqual(fb, { status: "fallback" });
    x = await PNL.readPositionValuationIsolated(POSITION, { tracked, pool: POOL, deposit: fb });
    assert.equal(x.reason, "deposit_record_fallback");
    // without a deposit handed in, the read peeks itself (after the account call) and skips too
    x = await PNL.readPositionValuationIsolated(POSITION, { tracked });
    assert.equal(x.reason, "deposit_record_fallback");
    // 4. a successful refresh (after the retry wait) clears the fallback state
    sig = "SIG2"; pnlMode = "ok";
    const realNowFn = Date.now;
    Date.now = () => realNowFn() + PNL.METEORA_PNL_RETRY_MS + 5000;
    try { await PNL.getMeteoraDataForTests(WALLET_ADDR, [{ position: POSITION, pool: POOL }]); } finally { Date.now = realNowFn; }
    assert.equal(PNL.peekDepositRecordForReread(POOL, POSITION).status, "ok");
    assert.deepEqual(PNL.peekDepositRecordForReread("NoSuchPool", POSITION), { status: "none" });
  } finally {
    globalThis.fetch = realFetch;
    config.pnl.depositCacheTtlSec = saved.ttl;
    config.pnl.signatureCheckIntervalSec = saved.sig;
    PNL.setLatestSigReaderForTests(null);
    PNL.resetMeteoraCacheForTests();
    PNL.setPositionReadDepsForTests(null);
    PNL.resetPositionReadCachesForTests();
  }
});

test("close: a re-read still pending is recorded unresolved:closed_before_result; a late result is dropped (no write)", () => {
  T._resetTrailRereadForTests();
  const pos = { position: "Y", pool_name: "TRR-SOL" };
  T.advanceTrailRereadShadow(pos, "Y", reading(), MGMT, at(0));
  assert.equal(pos.trail_reread_shadow.open.reread_status, "pending");
  // the record built at the close
  const rec = T.trailRereadRecordField(pos, at(10));
  assert.equal(rec.recent[0].reread_status, "unresolved:closed_before_result");
  assert.equal(rec.recent[0].live_outcome, "superseded");
  // an ended episode whose re-read is still pending, finalised by the close path
  T.advanceTrailRereadShadow(pos, "Y", none({ pnl: 1.8 }), MGMT, at(5)); // cancelled, re-read still pending
  assert.equal(pos.trail_reread_shadow.recent[0].reread_status, "pending");
  assert.equal(T.trailRereadNeedsCloseFinalise(pos), true);
  pos.closed = true;
  const fin = T.advanceTrailRereadShadow(pos, "Y", { kind: "closed" }, { trailRereadShadowMode: "off" }, at(12));
  assert.equal(fin.changed, true, "finalised even with the mode off");
  assert.equal(pos.trail_reread_shadow.recent[0].reread_status, "unresolved:closed_before_result");
  assert.equal(pos.trail_reread_shadow.counts.reread_not_ok, 1);
  assert.equal(T.trailRereadNeedsCloseFinalise(pos), false);
  // the pure apply refuses it too (no longer pending)
  assert.equal(T.applyTrailReread(pos.trail_reread_shadow, pos.trail_reread_shadow.recent[0].first_at, ok(1.2)).changed, false);
  T._resetTrailRereadForTests();
});

test("close through the state functions: noteTrailRereadClosed finalises; a result for a closed row is dropped and counted", async () => {
  Date.now = () => clock;
  T._resetTrailRereadForTests();
  try {
    const c = mk("LATE");
    let launch = null;
    for (const [t, v, b] of [...ARM, [20, 1.4, -503]]) {
      clock = at(400 + t);
      const p = row(v, b);
      S.confirmPeak(c, v, 2);
      const exit = S.updatePnlAndCheckExits(c, p, mgmt);
      const registration = S.registerExitSignal(c, exit?.action ?? null, exit?.confirm_ticks ?? 2, null, { fresh: true });
      const r = S.noteTrailRereadReading(c, { kind: "reading", source: "poller", pair: "TRR-SOL", fresh: true, suspect: false, ready: true, pnl: v, activeBin: b, capitalSol: 1, exit: exit ? { action: exit.action, threshold_pnl_pct: exit.threshold_pnl_pct, peak_pnl_pct: exit.peak_pnl_pct } : null, registration: { fire: registration.fire === true, count: registration.count, action: registration.action ?? null, stale: false }, gate: {} }, mgmt, clock);
      if (r?.launch) launch = r.launch;
    }
    assert.ok(launch, "a re-read was requested");
    S.recordClose(c, "test");
    S.noteTrailRereadClosed(c);
    const st = pos(c).trail_reread_shadow;
    assert.equal(st.recent[0].reread_status, "unresolved:closed_before_result");
    const before = JSON.stringify(pos(c));
    S.noteTrailRereadResult(c, launch.first_at, ok(1.3));
    assert.equal(JSON.stringify(pos(c)), before, "no write to a closed row");
    assert.equal(T.trailRereadStats().dropped_after_close, 1);
    T.releaseTrailReread();
  } finally { Date.now = realNow; T._resetTrailRereadForTests(); }
});

test("a failed save right after an episode opens: unresolved:save_failed in memory, slot released", () => {
  T._resetTrailRereadForTests();
  const pos = { position: "Z", pool_name: "TRR-SOL" };
  const r = T.advanceTrailRereadShadow(pos, "Z", reading(), MGMT, at(0));
  assert.ok(r.launch);
  assert.equal(T.trailRereadInFlight(), 1);
  // what state.js noteTrailRereadReading does when save() throws
  T.releaseTrailReread();
  assert.equal(T.markTrailRereadSaveFailed(pos, r.launch.first_at), true);
  assert.equal(pos.trail_reread_shadow.open.reread_status, "unresolved:save_failed");
  assert.equal(T.markTrailRereadSaveFailed(pos, r.launch.first_at), false, "once");
  assert.equal(T.trailRereadInFlight(), 0);
  // a later reading ends it normally; the status stays not usable
  T.advanceTrailRereadShadow(pos, "Z", none({ pnl: 1.8 }), MGMT, at(5));
  assert.equal(pos.trail_reread_shadow.recent[0].reread_status, "unresolved:save_failed");
  assert.equal(T.trailRereadRecordField(pos).recent[0].reread_status, "unresolved:save_failed");
  const src = fs.readFileSync(new URL("../state.js", import.meta.url), "utf8");
  assert.match(src, /if \(r\?\.launch\) \{\n\s*releaseTrailReread\(\);[^\n]*\n[^\n]*\n\s*try \{ markTrailRereadSaveFailed\(pos, r\.launch\.first_at\); \} catch/);
  T._resetTrailRereadForTests();
});

test("isolated read: source guard — no shared-cache entry point is reachable from it", () => {
  const src = fs.readFileSync(new URL("../tools/pnl.js", import.meta.url), "utf8");
  const body = src.slice(src.indexOf("export async function readPositionValuationIsolated"));
  const fn = body.slice(0, body.indexOf("\n}\n") + 2);
  assert.match(fn, /buildPositionMapFromAccounts\(\[positionAddress\], \{ countRead: false \}\)/, "kept out of the valuation-read counters");
  for (const forbidden of ["getMyPositions", "computePositions", "buildPositionsFromMap", "buildPosition(", "getMeteoraData", "getValuationPrices", "getJupiterPrices", "getCachedPoolDiscoveryDetail", "recordPositionValuationState", "settlePendingFlow", "syncClaimedFeesFloor", "markInRange", "markOutOfRange", "rememberPrice", "_meteoraCache.set", "attachSlotFields", "noteValuationRead", "noteEvaluated", "pollerSlotGate", "minContextSlot", "avoidEndpoint", "callRpcWithConnection"]) {
    assert.ok(!fn.includes(forbidden), `readPositionValuationIsolated must not call ${forbidden}`);
  }
  const idx = fs.readFileSync(new URL("../index.js", import.meta.url), "utf8");
  const launch = idx.slice(idx.indexOf("function launchTrailReread"), idx.indexOf("function launchTrailReread") + 1200);
  for (const forbidden of ["assessValuation", "confirmPeak", "registerExitSignal", "recordTick", "getMyPositions", "_lastValuation", "await ", "pollerSlotGate", "_pollGap", "noteEvaluated"]) {
    assert.ok(!launch.slice(0, launch.indexOf("\n}\n")).includes(forbidden), `launchTrailReread must not use ${forbidden}`);
  }
});

test("tools/rpc.js is untouched: nothing passes avoidEndpoint; callRpcWithConnection keeps its signature and return", async () => {
  const root = new URL("..", import.meta.url).pathname;
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.name === "node_modules" || e.name === ".git" || e.name === "docs" || e.name === "test") return [];
    const f = path.join(dir, e.name);
    return e.isDirectory() ? walk(f) : (/\.(m|c)?js$/.test(e.name) ? [f] : []);
  });
  for (const f of walk(root)) assert.ok(!fs.readFileSync(f, "utf8").includes("avoidEndpoint"), `${path.relative(root, f)} passes avoidEndpoint`);
  const src = fs.readFileSync(new URL("../tools/rpc.js", import.meta.url), "utf8");
  assert.ok(!/orderAvoidingEndpoint|rpcEndpointLabel|endpoint:\s*rpcEndpointLabel/.test(src));
  assert.equal(RPC.callRpcWithConnection.length, 1, "(operation, options = {})");
  const saved = { RPC_URL: process.env.RPC_URL, HELIUS_API_KEYS: process.env.HELIUS_API_KEYS };
  try {
    process.env.RPC_URL = "https://mainnet.helius-rpc.com/?api-key=helius_key_a111";
    process.env.HELIUS_API_KEYS = "helius_key_b222";
    RPC.resetConnectionPools();
    const r = await RPC.callRpcWithConnection(async () => 1, { method: "getMultipleAccounts" });
    assert.deepEqual(Object.keys(r).sort(), ["connection", "result", "url"], "the base's return shape");
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    RPC.resetConnectionPools();
  }
});

// ── through the real state functions: the shadow changes nothing live ──────────────────────────
const realNow = Date.now;
let clock = realNow();
const mgmt = {
  trailingTakeProfit: true, trailingTriggerPct: 2, trailingDropPct: 1.5, trailingMinPnlPct: null, trailingOvershootPct: 0.5,
  stopLossPct: -15, twapGuardEnabled: false, adoptedProfitGraceMinutes: 60, harvestStraddleGraceMinutes: 60,
  graceShadowEnabled: true, graceLockShadowMode: "shadow", readingGuardMode: "shadow", trailRereadShadowMode: "shadow",
};
const row = (pnl, bin) => ({ pnl_pct: pnl, effective_pnl_pct: pnl, in_range: true, active_bin: bin, lower_bin: -700, upper_bin: -400, bin_step: 100, pnl_basis: "sol", pnl_management_ready: true, pnl_quality: "valid", pair: "TRR-SOL" });
// The tick read's slot facts (C4: on the read RESULT, non-enumerable — never on a row).
const tickSlots = (bin) => ({ slot: 5000 + bin, slotMax: 5000 + bin, endpoint: "helius#0" });
let seq = 0;
const made = [];
const mk = (tag) => {
  const a = `TEST_TRAIL_REREAD_${tag}_${realNow()}_${seq++}`;
  S.trackPosition({ position: a, pool: "POOL_TRR", pool_name: "TRR-SOL", amount_sol: 1, initial_value_usd: 1, strategy: "spot", bin_range: { min: -700, max: -400 }, active_bin: -500, bin_step: 100 });
  made.push(a);
  return a;
};
const pos = (a) => S.getTrackedPosition(a);
// The poller's order: confirmPeak → evaluator → registerExitSignal → the shadow (+ its detached re-read).
async function tick(a, sec, pnl, bin, cfg, reread, fresh = true) {
  clock = at(sec);
  const p = row(pnl, bin);
  if (fresh) S.confirmPeak(a, pnl, 2);
  const exit = S.updatePnlAndCheckExits(a, p, cfg);
  const registration = S.registerExitSignal(a, exit?.action ?? null, exit?.confirm_ticks ?? 2, null, { fresh });
  const r = S.noteTrailRereadReading(a, {
    kind: "reading", source: "poller", pair: p.pair, fresh, suspect: false, ready: true, pnl, activeBin: bin, readSlot: tickSlots(bin).slot, readSlotMax: tickSlots(bin).slotMax, readEndpoint: tickSlots(bin).endpoint,
    capitalSol: pos(a)?.amount_sol, capitalRebasePending: false, peakPct: pos(a)?.peak_pnl_pct,
    exit: exit ? { action: exit.action, threshold_pnl_pct: exit.threshold_pnl_pct ?? null, peak_pnl_pct: exit.peak_pnl_pct ?? null } : null,
    registration: { fire: registration.fire === true, count: registration.count ?? 0, action: registration.action ?? null, stale: registration.stale === true },
    gate: {},
  }, cfg, clock);
  if (r?.launch) {
    await T.runTrailReread({ read: () => reread(pnl, bin), timeoutMs: 20, onResult: (res) => S.noteTrailRereadResult(a, r.launch.first_at, res) });
  }
  return { action: exit?.action ?? null, fire: registration.fire === true, count: registration.count ?? 0 };
}
const strip = (p) => {
  const o = { ...p };
  for (const k of ["position", "trail_reread_shadow"]) delete o[k];
  return JSON.stringify(o, (k, v) => (typeof v === "string" && /^\d{4}-\d\d-\d\dT/.test(v) && Math.abs(Date.parse(v) - realNow()) < 600_000 ? "<wall clock>" : v));
};
// arm (confirmed peak 3.1 → threshold 1.6), first breach 1.4 (overshoot 0.2 < 0.5), back above
// (cancel), new peak 3.5 (threshold 2.0), first breach 1.9, confirmed on 1.85.
const ARM = [[0, 1.0, -500], [5, 3.0, -495], [10, 3.2, -494], [15, 3.1, -494]];
const SEQ = [
  ...ARM, [20, 1.4, -503], [25, 1.9, -500],
  [30, 3.5, -493], [35, 3.6, -492], [40, 3.6, -492, false], [100, 1.9, -501], [105, 1.85, -501],
];
const VARIANTS = {
  answering: async (pnl, bin) => ({ status: "ok", pnl_pct: pnl - 0.1, slot: 5000 + bin + 2, slot_max: 5000 + bin + 2, endpoint: "helius#1", active_bin: bin }),
  failing: async () => ({ status: "failed", reason: "rpc down" }),
  timing_out: (pnl) => new Promise((r) => setTimeout(() => r({ status: "ok", pnl_pct: pnl, slot: 1 }), 60)),
};

for (const [name, reread] of Object.entries(VARIANTS)) {
  test(`the shadow changes no exit, timing, peak, signal or other field (re-read ${name})`, async () => {
    Date.now = () => clock;
    T._resetTrailRereadForTests();
    const on = mk(`ON_${name}`), off = mk(`OFF_${name}`);
    const cfgOff = { ...mgmt, trailRereadShadowMode: "off" };
    try {
      const exits = [];
      for (const [t, v, b, fresh = true] of SEQ) {
        const x = await tick(on, t, v, b, mgmt, reread, fresh);
        const y = await tick(off, t, v, b, cfgOff, reread, fresh);
        assert.deepEqual(x, y, `exit / registration at ${t}`);
        assert.equal(strip(pos(on)), strip(pos(off)), `every other field at ${t}`);
        if (x.action) exits.push([t, x.action, x.count, x.fire]);
      }
      assert.deepEqual(exits, [[20, "TRAILING_TP", 1, false], [100, "TRAILING_TP", 1, false], [105, "TRAILING_TP", 2, true]], JSON.stringify(exits));
      assert.equal(pos(off).trail_reread_shadow, undefined, "mode off: the field stays absent");
      await new Promise((r) => setTimeout(r, 80)); // a late answer after a timeout lands nowhere
      const s = pos(on).trail_reread_shadow;
      assert.equal(s.episodes, 2);
      const [first, second] = s.recent;
      assert.equal(first.live_outcome, "cancelled");
      assert.equal(first.threshold_pct, 1.6);
      assert.equal(first.first_slot, 4497);
      assert.equal(second.live_outcome, "confirmed");
      assert.equal(second.live_signal_pnl_pct, 1.85);
      assert.equal(second.delay_ms, 5000);
      if (name === "answering") {
        assert.equal(first.reread_status, "ok");
        assert.equal(first.reread_pnl_pct, 1.3);
        assert.equal(first.agrees, true);
        assert.equal(first.slot_delta, 2);
        assert.equal(first.endpoint_differs, true);
        assert.equal(second.reread_status, "ok");
      } else {
        assert.equal(first.reread_status, name === "failing" ? "failed" : "timeout");
      }
      assert.equal(T.trailRereadInFlight(), 0);
      // the perf record carries it (null without an episode)
      const rec = (tracked) => buildPerfRecord({ source: "closed_api", tracked, close: { position: "x", pool: "y", pool_name: "z", minutes_held: 10, minutes_oor: 0 } });
      assert.equal(rec(pos(on)).trail_reread_shadow.episodes, 2);
      assert.equal(rec(pos(off)).trail_reread_shadow, null);
    } finally { Date.now = realNow; T._resetTrailRereadForTests(); }
  });
}

test("the overshoot shortcut never opens an episode; hold and close end an open one", async () => {
  Date.now = () => clock;
  T._resetTrailRereadForTests();
  try {
    const o = mk("OVERSHOOT");
    for (const [t, v, b] of ARM) await tick(o, t, v, b, mgmt, VARIANTS.answering);
    const fired = await tick(o, 20, 1.0, -506, mgmt, VARIANTS.answering);
    assert.equal(fired.fire, true, "overshoot 0.6 ≥ 0.5 fires at once");
    assert.equal(pos(o).trail_reread_shadow, undefined);

    const h = mk("HOLD");
    for (const [t, v, b] of [...ARM, [20, 1.4, -503]]) await tick(h, 200 + t, v, b, mgmt, VARIANTS.answering);
    assert.ok(pos(h).trail_reread_shadow.open);
    S.setPositionHold(h, true, "test");
    assert.equal(pos(h).trail_reread_shadow.recent[0].live_reason, "HOLD set");

    const c = mk("CLOSE");
    T._resetTrailRereadForTests();
    for (const [t, v, b] of [...ARM, [20, 1.4, -503]]) await tick(c, 300 + t, v, b, mgmt, VARIANTS.answering);
    S.noteTrailRereadClosed(c);
    assert.ok(pos(c).trail_reread_shadow.open, "not closed yet → kept");
    S.recordClose(c, "test");
    S.noteTrailRereadClosed(c);
    assert.equal(pos(c).trail_reread_shadow.recent[0].live_outcome, "superseded");
  } finally { Date.now = realNow; T._resetTrailRereadForTests(); }
});

test("wiring: the poller, the management cycle and both not-ready paths feed the shadow after the live path", () => {
  const idx = fs.readFileSync(new URL("../index.js", import.meta.url), "utf8");
  assert.match(idx, /const registration = registerExitSignal\([^\n]*\);\n\s*readingGuardAfter\(p, rgBefore, valuation, \{ exit, registration, source: "poller" \}\);\n[^\n]*_screenPollShadow\.noteEvaluation[^\n]*\n\s*trailRereadAfter\(p, \{ exit, registration, valuation, source: "poller", readSlots: tickReadSlots \}\);/);
  assert.match(idx, /if \(pollerSlotGate\(result\)\)[\s\S]{0,2500}const tickReadSlots = \{ slot: result\.snapshot_slot \?\? null, slotMax: result\.snapshot_slot_max \?\? null, endpoint: result\.slot_endpoint \?\? null \};/, "read from the result AFTER the poller's own gate");
  assert.ok(!/p\.read_slot|row\.read_slot|read_slot:/.test(idx), "nothing is put on a row");
  assert.match(idx, /void runGraceReleaseShadow\(\{[\s\S]{0,700}\n\s*trailRereadAfter\(p, \{ exit, valuation, source: "management" \}\);\n\s*\}/);
  assert.match(idx, /if \(p\.pnl_management_ready === false\) \{\n\s*registerExitSignal\(p\.position, null, confirmTicks\);\n\s*trailRereadAfter\(p, \{ source: "poller", notReady: true \}\);/);
  assert.match(idx, /registerExitSignal\(p\.position, null, 1\);\n\s*trailRereadAfter\(p, \{ source: "management", notReady: true \}\);/);
  assert.match(idx, /function clearPriceHistory\(positionAddress\) \{[\s\S]*?noteTrailRereadClosed\(positionAddress\);[\s\S]*?\n\}/);
  assert.match(idx, /void runTrailReread\(\{/, "the re-read is detached");
  const pr = fs.readFileSync(new URL("../perf-record.js", import.meta.url), "utf8");
  assert.equal((pr.match(/trail_reread_shadow: safeTrailRereadRecordField\(tracked\)/g) || []).length, 1);
});

test("no rule module reads trail_reread_shadow", () => {
  const root = new URL("..", import.meta.url).pathname;
  const files = [
    ...fs.readdirSync(root).filter((f) => f.endsWith(".js")),
    ...fs.readdirSync(path.join(root, "tools")).filter((f) => f.endsWith(".js")).map((f) => path.join("tools", f)),
  ];
  const allowed = new Set(["trail-reread-shadow.js", "perf-record.js"]);
  for (const f of files) {
    if (allowed.has(f)) continue;
    const src = fs.readFileSync(path.join(root, f), "utf8");
    assert.ok(!/\.trail_reread_shadow\b|\[["']trail_reread_shadow["']\]|\btrail_reread_shadow\s*:/.test(src), `${f} must not read trail_reread_shadow`);
  }
});

// ── the grader (scripts/experiments/lib.js trail_reread) ───────────────────────────────────────
const DEF = experimentById("trailing-reread-confirm");
const NOW = Date.parse("2026-12-30T00:00:00Z");
let recSeq = 0;
function rec({ outcome = "confirmed", agrees = true, status = "ok", reread = 1.3, signal = 1.2, final = 1.1, cap = 1, gap = 0.1, adopted = false, firstAt = null } = {}) {
  const i = recSeq++;
  const fa = firstAt || new Date(Date.parse("2026-12-02T00:00:00Z") + i * 3_600_000).toISOString();
  return {
    position: `P${i}`, pool_name: `P${i}-SOL`, recorded_at: fa, pnl_pct: final, amount_sol: cap, adopted,
    trail_reread_shadow: { episodes: 1, recent: [{ first_at: fa, first_pnl_pct: 1.3, threshold_pct: 1.5, capital_sol: cap, reread_status: status, reread_pnl_pct: reread, agrees, gap_pp: gap, live_outcome: outcome, live_signal_pnl_pct: outcome === "confirmed" ? signal : null }], open: null, counts: {} },
  };
}
const grade = (records, now = NOW) => L.gradeExperiment(DEF, records, { now });

test("grader: insufficient under 30, met, not_met, drop, closed insufficient at 90 days", () => {
  assert.equal(DEF.grader, "trail_reread");
  assert.equal(DEF.population, "bot_and_operator");
  const few = Array.from({ length: 10 }, () => rec());
  assert.equal(grade(few).verdict, "insufficient");
  // met: 30 confirmed agreeing, +0.1 pp each on ◎1, plus 4 disagreeing (13 % ≤ 25 %)
  const met = [...Array.from({ length: 30 }, () => rec()), ...Array.from({ length: 4 }, () => rec({ agrees: false, reread: 1.9, gap: 0.6 }))];
  const g = grade(met);
  assert.equal(g.verdict, "met", JSON.stringify(g.checks));
  assert.equal(g.metrics.episodes.sum_delta_sol, 0.03);
  assert.equal(g.metrics.contradicted, 4);
  assert.equal(L.actionFor(g), "escalate"); // enforce built 2026-12-17 but never automatic (autoPromote false)
  // not_met: too many disagreements (check 4) with Σ > 0
  const nm = grade([...Array.from({ length: 20 }, () => rec()), ...Array.from({ length: 10 }, () => rec({ agrees: false }))]);
  assert.equal(nm.verdict, "not_met");
  assert.equal(nm.checks[3].pass, false);
  // drop: Σ ≤ 0 at the threshold (cancelled wicks cost more than the confirmed gain)
  const dr = grade([...Array.from({ length: 25 }, () => rec()), ...Array.from({ length: 5 }, () => rec({ outcome: "cancelled", reread: 1.3, final: 5 }))]);
  assert.equal(dr.verdict, "drop", JSON.stringify(dr.checks));
  // haircut: ≥ 5 confirmed → the sample's median signal − realised (0.1 pp here)
  assert.equal(dr.metrics.haircut.source, "sample");
  assert.equal(dr.metrics.haircut.H_pp, 0.1);
  // unusable re-reads do not count toward the sample; the 90-day arm closes it
  const late = grade(Array.from({ length: 29 }, () => rec()), Date.parse("2027-03-02T00:00:00Z"));
  assert.equal(late.verdict, "insufficient");
  assert.match(late.reason, /closed insufficient/);
  assert.equal(grade(Array.from({ length: 40 }, () => rec({ status: "timeout" }))).sample.n_tagged, 0);
  // every status other than ok is not usable — one fixture row per status, none counts
  for (const status of ["pending", "failed", "timeout", "stale_slot", "unusable", "skipped:rate_limit", "skipped:in_flight_cap", "skipped:daily_cap", "skipped:draining", "skipped:close_in_flight", "skipped:deposit_record_fallback", "skipped:pool is not SOL-quoted", "unresolved:closed_before_result", "unresolved:save_failed"]) {
    const g = grade([...Array.from({ length: 29 }, () => rec()), rec({ status })]);
    assert.equal(g.sample.n_tagged, 29, status);
    assert.equal(g.verdict, "insufficient", status);
  }
  // a superseded / unresolved episode is reported, never summed
  const sup = grade([...Array.from({ length: 30 }, () => rec()), rec({ outcome: "superseded", reread: 9 })]);
  assert.equal(sup.metrics.superseded_or_unresolved, 1);
  assert.equal(sup.metrics.episodes.sum_delta_sol, 0.03);
});

test.after(() => {
  Date.now = realNow;
  for (const a of made) { try { S.recordClose(a, "test"); } catch {} }
});
