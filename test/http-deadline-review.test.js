// Efficiency review T1, second round (2026-12-01): the fixes the independent review asked for.
//  M1 — a Meteora /pnl record served from memory after a failed / timed-out refresh, older than
//       the normal cache lifetime, carries only its BASIS fields; a stale Meteora PnL no longer
//       makes our own reading "extreme_divergence" (which paused every exit rule).
//  S1 — the post-close probe records `delisted` only when the API answered "no such pool".
//  S2 — the adoption enricher's pool-detail read: 15 s, up to 3 attempts.
//  S3 — the poller's pool-detail cache backs off 60 s after a failure; a stale detail never feeds
//       the row's dynamic_fee_pct.
//  S5 — per-label deadline telemetry.
//  nit — a 429 on /order whose body read runs past the deadline still says "429".
process.env.OPENAI_API_KEY = "mock-key";
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";

import { test, describe, after, mock } from "node:test";
import assert from "node:assert/strict";

const http = await import("../http-deadline.js");
const pnl = await import("../tools/pnl.js");
const screening = await import("../tools/screening.js");
const state = await import("../state.js");
const { config } = await import("../config.js");
await state.ensureStateInitialized?.();

const realFetch = globalThis.fetch;
after(() => { globalThis.fetch = realFetch; });
const flush = async (n = 40) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
const jsonRes = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, statusText: "x", json: async () => body, text: async () => JSON.stringify(body) });

const SOL = config.tokens.SOL;
const XMINT = "TknX111111111111111111111111111111111111111";
const WALLET = "WaLLet11111111111111111111111111111111111111";

// ── M1 ────────────────────────────────────────────────────────────────────────
describe("M1: stale-served Meteora record carries only BASIS fields", () => {
  const POOL = "PooLM1111111111111111111111111111111111111";
  const POS = "PosM11111111111111111111111111111111111111";

  const goodRecord = () => ({
    positionAddress: POS, poolAddress: POOL, owner: WALLET,
    allTimeDeposits: { total: { sol: 1, usd: 150 } },
    allTimeWithdrawals: { total: { sol: 0, usd: 0 } },
    allTimeFees: { total: { sol: 0, usd: 0 } },
    createdAt: 1_999_000, tokenX: "TKN", tokenY: "SOL",
    pnlSolPctChange: 2, pnlUsdPctChange: 2, feePerTvl24h: 5, isOutOfRange: false, dynamic_fee_pct: 1.5,
    unrealizedPnlSol: 0.02, someFutureLiveField: 7,
  });

  /** A decoded position map as buildPositionMapFromAccounts produces it (SOL-only, 0 base). */
  const decodedMap = ({ ySol, active = 100 }) => new Map([[POOL, {
    lbPair: { tokenXMint: { toString: () => XMINT }, tokenYMint: { toString: () => SOL }, activeId: active, binStep: 100 },
    tokenX: { mint: { decimals: 6 } }, tokenY: { mint: { decimals: 9 } },
    lbPairPositionsData: [{
      publicKey: { toString: () => POS },
      positionData: { lowerBinId: 50, upperBinId: 118, totalXAmount: "0", totalYAmount: String(Math.round(ySol * 1e9)), feeX: "0", feeY: "0", positionBinData: [] },
    }],
  }]]);

  let pnlMode = "ok";
  let pnlCalls = 0;
  function routeFetch() {
    globalThis.fetch = (url) => {
      const u = String(url);
      if (u.includes("datapi.jup.ag")) return Promise.resolve(jsonRes([{ id: SOL, usdPrice: 150 }, { id: XMINT, usdPrice: 0.0001 }]));
      if (u.includes("/positions/") && u.includes("/pnl?")) {
        pnlCalls++;
        if (pnlMode === "ok") return Promise.resolve(jsonRes({ positions: [goodRecord()] }));
        if (pnlMode === "fail") return Promise.reject(new TypeError("fetch failed"));
        return new Promise(() => {}); // stall
      }
      if (u.includes("pool-discovery-api")) return Promise.resolve(jsonRes({ data: [{ pool_address: POOL, dynamic_fee_pct: 1.2 }] }));
      return Promise.reject(new Error(`unexpected request ${new URL(u).host}`));
    };
  }

  test("a 60 pp move with a stale-served record: management-ready, exits evaluated, basis kept, live fields gone; a record within the cache lifetime is served whole", async () => {
    const saved = { ttl: config.pnl.depositCacheTtlSec, sig: config.pnl.signatureCheckIntervalSec };
    config.pnl.depositCacheTtlSec = 300;
    config.pnl.signatureCheckIntervalSec = 1e9; // no periodic getSignaturesForAddress (no RPC)
    pnl.resetMeteoraCacheForTests();
    pnl.resetPoolDiscoveryCacheForTests();
    mock.timers.enable({ apis: ["setTimeout", "Date"], now: 2_000_000_000 });
    routeFetch();
    try {
      state.trackPosition({ position: POS, pool: POOL, pool_name: "TKN-SOL", strategy: "spot", bin_range: { min: 50, max: 118 }, amount_sol: 1, active_bin: 100, bin_step: 100, initial_value_usd: 150 });
      pnl.invalidatePositionPnlCache(POS, { signature: "sigA" });

      // t0: healthy read, +2 % (ours) vs +2 % (Meteora)
      pnlMode = "ok";
      const r0 = (await pnl.buildPositionsFromMapForTests(WALLET, decodedMap({ ySol: 1.02 }))).positions[0];
      assert.equal(r0.pnl_quality, "valid");
      assert.equal(r0.pnl_pct, 2);
      assert.equal(r0.pnl_pct_reported, 2);
      assert.equal(r0.fee_per_tvl_24h, 5);
      assert.ok(r0.fee_per_tvl_24h_fetched_at > 0);
      assert.equal(r0.meteora_basis_stale_sec, null);
      assert.equal(pnlCalls, 1);

      // t0 + 100 s: inside the 300 s lifetime the cached record is served whole (no request)
      mock.timers.tick(100_000);
      const r1 = (await pnl.buildPositionsFromMapForTests(WALLET, decodedMap({ ySol: 1.02 }))).positions[0];
      assert.equal(pnlCalls, 1);
      assert.equal(r1.pnl_pct_reported, 2, "within the lifetime: served whole, as before");
      assert.equal(r1.fee_per_tvl_24h, 5);
      assert.equal(r1.fee_per_tvl_24h_fetched_at, r0.fee_per_tvl_24h_fetched_at, "same fetch, same stamp");

      // t0 + 301 s: the refresh STALLS (4 s deadline) while the price gaps −60 pp
      mock.timers.tick(201_000);
      pnlMode = "stall";
      let out = null;
      pnl.buildPositionsFromMapForTests(WALLET, decodedMap({ ySol: 0.42 })).then((v) => { out = v; });
      await flush();
      mock.timers.tick(pnl.DLMM_PNL_TIMEOUT_MS);
      await flush();
      assert.ok(out, "settled at the /pnl deadline");
      assert.equal(pnlCalls, 2);
      const r2 = out.positions[0];
      assert.equal(r2.pnl_pct, -58);
      assert.equal(r2.pnl_quality, "valid", "no extreme_divergence against a stale Meteora PnL");
      assert.equal(r2.pnl_pct_suspicious, false);
      assert.equal(r2.pnl_management_ready, true);
      assert.equal(r2.pnl_pct_reported, null);
      assert.equal(r2.deposit_sol, 1, "basis: the last good deposits");
      assert.equal(r2.lifetime_deposits_sol, 1);
      assert.equal(r2.fee_per_tvl_24h, null, "no stale fee/TVL reading for the low-yield exit");
      assert.equal(r2.fee_per_tvl_24h_fetched_at, null, "a stale copy is no new Meteora fetch");
      assert.ok(r2.meteora_basis_stale_sec >= 301 && r2.meteora_basis_stale_sec <= 306, String(r2.meteora_basis_stale_sec));
      assert.equal(r2.in_range, true, "on-chain range decides");

      // the exit evaluation runs on it: the −15 % stop fires
      const exit = state.updatePnlAndCheckExits(POS, r2, config.management);
      assert.equal(exit?.action, "STOP_LOSS", JSON.stringify(exit));

      // within the 60 s back-off (no request): still basis-only; on-chain says out of range
      mock.timers.tick(10_000);
      const r3 = (await pnl.buildPositionsFromMapForTests(WALLET, decodedMap({ ySol: 0.42, active: 40 }))).positions[0];
      assert.equal(pnlCalls, 2);
      assert.equal(r3.in_range, false, "the stale record's isOutOfRange:false is not used");
      assert.equal(r3.pnl_quality, "valid");
      assert.equal(r3.fee_per_tvl_24h, null);

      // after the back-off a healthy answer replaces it: whole record again
      mock.timers.tick(pnl.METEORA_PNL_RETRY_MS);
      pnlMode = "ok";
      const r4 = (await pnl.buildPositionsFromMapForTests(WALLET, decodedMap({ ySol: 0.42 }))).positions[0];
      assert.equal(pnlCalls, 3);
      assert.equal(r4.pnl_pct_reported, 2);
      assert.equal(r4.pnl_quality, "extreme_divergence", "a FRESH Meteora figure is still compared, as before");
      assert.equal(r4.meteora_basis_stale_sec, null);
    } finally {
      mock.timers.reset();
      globalThis.fetch = realFetch;
      config.pnl.depositCacheTtlSec = saved.ttl;
      config.pnl.signatureCheckIntervalSec = saved.sig;
      pnl.resetMeteoraCacheForTests();
      pnl.resetPoolDiscoveryCacheForTests();
    }
  });

  // Review round 2, change 1: a FAILED signature read means the "no transaction since" proof is
  // gone, so no stale basis-only copy is served ({} instead).
  async function staleReadAfter({ sigReader, now }) {
    const saved = { ttl: config.pnl.depositCacheTtlSec, sig: config.pnl.signatureCheckIntervalSec };
    config.pnl.depositCacheTtlSec = 300;
    config.pnl.signatureCheckIntervalSec = 60;
    pnl.resetMeteoraCacheForTests();
    pnl.resetPoolDiscoveryCacheForTests();
    mock.timers.enable({ apis: ["setTimeout", "Date"], now });
    routeFetch();
    try {
      state.trackPosition({ position: POS, pool: POOL, pool_name: "TKN-SOL", strategy: "spot", bin_range: { min: 50, max: 118 }, amount_sol: 1, active_bin: 100, bin_step: 100, initial_value_usd: 150 });
      pnl.invalidatePositionPnlCache(POS, { signature: "sigA" });
      pnlMode = "ok";
      const r0 = (await pnl.buildPositionsFromMapForTests(WALLET, decodedMap({ ySol: 1.02 }))).positions[0];
      assert.equal(r0.pnl_pct_reported, 2);
      // past the cache lifetime and the periodic signature interval; the refresh fails
      mock.timers.tick(301_000);
      pnlMode = "fail";
      pnl.setLatestSigReaderForTests(sigReader);
      const r = (await pnl.buildPositionsFromMapForTests(WALLET, decodedMap({ ySol: 0.42 }))).positions[0];
      return r;
    } finally {
      pnl.setLatestSigReaderForTests(null);
      mock.timers.reset();
      globalThis.fetch = realFetch;
      config.pnl.depositCacheTtlSec = saved.ttl;
      config.pnl.signatureCheckIntervalSec = saved.sig;
      pnl.resetMeteoraCacheForTests();
      pnl.resetPoolDiscoveryCacheForTests();
    }
  }

  test("(a) Meteora refresh fails AND the signature read fails: no basis-only copy ({} behaviour), still management-ready", async () => {
    const r = await staleReadAfter({ sigReader: async () => undefined, now: 2_600_000_000 });
    assert.equal(r.meteora_basis_stale_sec ?? null, null, "no copy served");
    assert.equal(r.pnl_pct_reported ?? null, null);
    assert.equal(r.lifetime_deposits_sol, 0, "the deposit basis falls back as with {}");
    assert.equal(r.pnl_management_ready, true);
  });

  test("(b) Meteora refresh fails, signature read succeeds and matches: the basis-only copy is served", async () => {
    const r = await staleReadAfter({ sigReader: async () => "sigA", now: 2_700_000_000 });
    assert.ok(r.meteora_basis_stale_sec >= 301, String(r.meteora_basis_stale_sec));
    assert.equal(r.deposit_sol, 1);
    assert.equal(r.pnl_pct_reported ?? null, null);
    assert.equal(r.pnl_management_ready, true);
  });

  test("(c) Meteora refresh fails, signature read shows a NEW signature (external change): no copy", async () => {
    // The cache rule under test is independent of the tx-unindexed guard (2026-12-21): off = as before.
    const savedMode = config.management.txUnindexedGuardMode;
    try {
      config.management.txUnindexedGuardMode = "off";
      const r = await staleReadAfter({ sigReader: async () => "sigB", now: 2_800_000_000 });
      assert.equal(r.meteora_basis_stale_sec ?? null, null);
      assert.equal(r.lifetime_deposits_sol, 0);
      assert.equal(r.pnl_management_ready, true);
      // enforce (default), signature fallback (this fake position carries no account stamp): an
      // unexplained new transaction that Meteora's record cannot show → unverified, same record served.
      config.management.txUnindexedGuardMode = "enforce";
      const e = await staleReadAfter({ sigReader: async () => "sigB", now: 2_850_000_000 });
      assert.equal(e.meteora_basis_stale_sec ?? null, null);
      assert.equal(e.lifetime_deposits_sol, 0);
      assert.equal(e.pnl_quality, "tx_unindexed");
      assert.equal(e.pnl_management_ready, false);
      // a failed transaction (err on the signature) changes nothing on chain: never flagged
      const f = await staleReadAfter({ sigReader: async () => ({ signature: "sigB", err: { InstructionError: [0, "Custom"] } }), now: 2_900_000_000 });
      assert.equal(f.pnl_quality, "valid");
      assert.equal(f.pnl_management_ready, true);
    } finally {
      config.management.txUnindexedGuardMode = savedMode;
    }
  });

  test("the copy holds exactly the BASIS fields; the cached original keeps its fetch stamp", async () => {
    const saved = config.pnl.depositCacheTtlSec;
    const savedSig = config.pnl.signatureCheckIntervalSec;
    config.pnl.depositCacheTtlSec = 300;
    config.pnl.signatureCheckIntervalSec = 1e9; // no periodic signature read (it would fail without an RPC)
    pnl.resetMeteoraCacheForTests();
    mock.timers.enable({ apis: ["setTimeout", "Date"], now: 3_000_000_000 });
    routeFetch();
    try {
      const flat = [{ pool: POOL, position: POS }];
      pnl.invalidatePositionPnlCache(POS, { signature: "sigC" });
      pnlMode = "ok";
      const fresh = (await pnl.getMeteoraDataForTests(WALLET, flat))[POS];
      const at = pnl.meteoraFetchedAt(fresh);
      assert.ok(at > 0);
      mock.timers.tick(301_000);
      pnlMode = "fail";
      const stale = (await pnl.getMeteoraDataForTests(WALLET, flat))[POS];
      assert.notEqual(stale, fresh, "a copy, not the cached object");
      assert.deepEqual(Object.keys(stale).sort(), [...pnl.METEORA_BASIS_FIELDS].filter((k) => k in fresh).sort());
      for (const k of ["pnlSolPctChange", "pnlUsdPctChange", "feePerTvl24h", "isOutOfRange", "dynamic_fee_pct", "unrealizedPnlSol", "someFutureLiveField"]) {
        assert.equal(k in stale, false, `${k} dropped`);
      }
      assert.deepEqual(stale.allTimeDeposits, fresh.allTimeDeposits);
      assert.equal(pnl.meteoraFetchedAt(stale), null);
      assert.equal(pnl.meteoraBasisCopyFetchedAt(stale), at);
      assert.equal(pnl.meteoraFetchedAt(fresh), at, "the original still refers to its fetch");
      assert.equal(pnl.meteoraBasisCopyFetchedAt(fresh), null);
    } finally {
      mock.timers.reset();
      globalThis.fetch = realFetch;
      config.pnl.depositCacheTtlSec = saved;
      config.pnl.signatureCheckIntervalSec = savedSig;
      pnl.resetMeteoraCacheForTests();
    }
  });
});

// ── S3 ────────────────────────────────────────────────────────────────────────
describe("S3: poller pool-detail cache", () => {
  const POOL = "PooLS3111111111111111111111111111111111111";

  test("a failed refresh backs off 60 s and serves the old detail as NOT fresh; no previous detail → null", async () => {
    pnl.resetPoolDiscoveryCacheForTests();
    mock.timers.enable({ apis: ["setTimeout", "Date"], now: 4_000_000_000 });
    let mode = "ok";
    let calls = 0;
    globalThis.fetch = () => {
      calls++;
      if (mode === "ok") return Promise.resolve(jsonRes({ data: [{ pool_address: POOL, dynamic_fee_pct: 2 }] }));
      if (mode === "fail") return Promise.reject(new TypeError("fetch failed"));
      return new Promise(() => {});
    };
    try {
      let g = await pnl.getCachedPoolDiscoveryDetailForTests(POOL);
      assert.deepEqual(g, { detail: { pool_address: POOL, dynamic_fee_pct: 2 }, fresh: true });
      assert.equal(calls, 1);
      mock.timers.tick(30_000);
      g = await pnl.getCachedPoolDiscoveryDetailForTests(POOL);
      assert.equal(g.fresh, true); assert.equal(calls, 1);

      // expired + stalled refresh: settles at the 5 s deadline with the old detail, not fresh
      mock.timers.tick(31_000);
      mode = "stall";
      let out = null;
      pnl.getCachedPoolDiscoveryDetailForTests(POOL).then((v) => { out = v; });
      await flush();
      mock.timers.tick(http.POOL_DETAIL_TIMEOUT_MS); await flush();
      assert.deepEqual(out, { detail: { pool_address: POOL, dynamic_fee_pct: 2 }, fresh: false });
      assert.equal(calls, 2);
      // every 5 s tick for the next 60 s: no request, no wait
      for (let i = 0; i < 11; i++) {
        mock.timers.tick(5_000);
        g = await pnl.getCachedPoolDiscoveryDetailForTests(POOL);
        assert.equal(g.fresh, false);
      }
      assert.equal(calls, 2, "one request per pool per 60 s while it fails, not one per tick");
      mock.timers.tick(5_000);
      mode = "ok";
      g = await pnl.getCachedPoolDiscoveryDetailForTests(POOL);
      assert.equal(g.fresh, true); assert.equal(calls, 3);

      // no previous detail: null, and also backed off
      pnl.resetPoolDiscoveryCacheForTests();
      mode = "fail";
      g = await pnl.getCachedPoolDiscoveryDetailForTests(POOL);
      assert.deepEqual(g, { detail: null, fresh: false });
      g = await pnl.getCachedPoolDiscoveryDetailForTests(POOL);
      assert.equal(calls, 4);
    } finally {
      mock.timers.reset();
      globalThis.fetch = realFetch;
      pnl.resetPoolDiscoveryCacheForTests();
    }
  });

  test("source check: only a fresh detail reaches buildPosition (dynamic_fee_pct)", async () => {
    const fs = await import("node:fs");
    const src = fs.readFileSync(new URL("../tools/pnl.js", import.meta.url), "utf8");
    assert.match(src, /return \[pool, got\.fresh \? got\.detail : null\];/);
  });
});

// ── S1 ────────────────────────────────────────────────────────────────────────
describe("S1: post-close probe verdicts", async () => {
  const I = await import("../index.js");
  const lessons = await import("../lessons.js");
  const POOL = "PooLS1111111111111111111111111111111111111";

  test("postCloseProbeOutcome: delisted only on an answer that says the pool is not there", async () => {
    const run = (fetchImpl) => { globalThis.fetch = fetchImpl; return I.postCloseProbeOutcome(() => screening.getPoolDetail({ pool_address: POOL, timeframe: "5m" })); };
    try {
      assert.deepEqual(await run(async () => jsonRes({ data: [] })), { kind: "delisted" });
      assert.deepEqual(await run(async () => jsonRes({}, 404)), { kind: "delisted" });
      assert.deepEqual(await run(async () => jsonRes({ data: [{ pool_address: POOL, token_x: { market_cap: "123.5" } }] })), { kind: "mcap", mcap: 123.5 });
      const e500 = await run(async () => jsonRes({}, 500));
      assert.equal(e500.kind, "error"); assert.match(e500.error, /500/);
      const enet = await run(async () => { throw new TypeError("fetch failed"); });
      assert.equal(enet.kind, "error");
      // timeout
      mock.timers.enable({ apis: ["setTimeout", "Date"], now: 5_000_000_000 });
      try {
        globalThis.fetch = () => new Promise(() => {});
        let out = null;
        I.postCloseProbeOutcome(() => screening.getPoolDetail({ pool_address: POOL, timeframe: "5m" })).then((v) => { out = v; });
        await flush();
        mock.timers.tick(http.POOL_DETAIL_TIMEOUT_MS); await flush();
        assert.deepEqual(out, { kind: "error", error: "timeout" });
      } finally { mock.timers.reset(); }
    } finally { globalThis.fetch = realFetch; }
  });

  test("runPostCloseProbes: a timeout leaves the slot open (retried next cycle), stops the cycle; a later answer fills it; past the grace window it is stale", async () => {
    const pos = "PosS11111111111111111111111111111111111111";
    const pos2 = "PosS12222222222222222222222222222222222222";
    const pos3 = "PosS13333333333333333333333333333333333333";
    const now = Date.now();
    lessons.recordPerformance({
      position: pos3, pool: POOL, pool_name: "STALE-SOL", strategy: "spot", amount_sol: 1, pnl_pct: 1, pnl_sol: 0.01, pnl_usd: 0.01,
      fees_earned_usd: 0, initial_value_usd: 1, final_value_usd: 1, minutes_held: 30, minutes_in_range: 30, range_efficiency: 100,
      close_reason: "trailing TP", recorded_at: new Date(now - 51 * 60_000).toISOString(), exit_mcap: 1000,
    });
    lessons.recordPerformance({
      position: pos2, pool: POOL, pool_name: "OLD-SOL", strategy: "spot", amount_sol: 1, pnl_pct: 1, pnl_sol: 0.01, pnl_usd: 0.01,
      fees_earned_usd: 0, initial_value_usd: 1, final_value_usd: 1, minutes_held: 30, minutes_in_range: 30, range_efficiency: 100,
      close_reason: "trailing TP", recorded_at: new Date(now - 32 * 60_000).toISOString(), exit_mcap: 1000,
    });
    lessons.recordPerformance({
      position: pos, pool: POOL, pool_name: "PRB-SOL", strategy: "spot", amount_sol: 1, pnl_pct: 1, pnl_sol: 0.01, pnl_usd: 0.01,
      fees_earned_usd: 0, initial_value_usd: 1, final_value_usd: 1, minutes_held: 30, minutes_in_range: 30, range_efficiency: 100,
      close_reason: "trailing TP", recorded_at: new Date(now - 31 * 60_000).toISOString(), exit_mcap: 1000,
    });
    const rec = (p) => lessons.getAllPerformance().find((r) => r.position === p);
    let calls = 0;
    let mode = "stall";
    globalThis.fetch = () => {
      calls++;
      if (mode === "stall") return new Promise(() => {});
      return Promise.resolve(jsonRes({ data: [{ pool_address: POOL, token_x: { market_cap: 2000 } }] }));
    };
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      let done = false;
      I.runPostCloseProbesForTests().then(() => { done = true; });
      await flush();
      mock.timers.tick(http.POOL_DETAIL_TIMEOUT_MS); await flush();
      assert.equal(done, true);
      assert.equal(calls, 1, "one timed-out request, then the cycle's probing stops");
      assert.equal(rec(pos).post_close?.m30 ?? null, null, "slot left open — no 'delisted' verdict on a timeout");
      assert.equal(rec(pos2).post_close?.m30 ?? null, null);
      assert.notEqual(rec(pos).post_close?.exit_quality, "delisted");

      mode = "ok";
      await I.runPostCloseProbesForTests();
      assert.equal(rec(pos).post_close.m30?.mcap, 2000, "filled on the next cycle");
      assert.equal(rec(pos2).post_close.m30?.mcap, 2000);
      assert.equal(rec(pos3).post_close.m30?.status ?? rec(pos3).post_close.m30, "stale", "past its 20-min grace window: stale, no request (the expiry that ends retries)");
      assert.equal(calls, 3);
    } finally {
      mock.timers.reset();
      globalThis.fetch = realFetch;
    }
  });

  test("runPostCloseProbes: an HTTP 429 or 5xx ends the cycle's probing like a timeout; other errors move on", async () => {
    const mk = (pos, mins) => lessons.recordPerformance({
      position: pos, pool: POOL, pool_name: `E-${pos.slice(-2)}`, strategy: "spot", amount_sol: 1, pnl_pct: 1, pnl_sol: 0.01, pnl_usd: 0.01,
      fees_earned_usd: 0, initial_value_usd: 1, final_value_usd: 1, minutes_held: 30, minutes_in_range: 30, range_efficiency: 100,
      close_reason: "trailing TP", recorded_at: new Date(Date.now() - mins * 60_000).toISOString(), exit_mcap: 1000,
    });
    for (const [status, ends] of [[429, true], [503, true], [400, false]]) {
      const a = `PosE${status}A`.padEnd(44, "1"), b = `PosE${status}B`.padEnd(44, "2");
      mk(a, 31); mk(b, 32);
      let calls = 0;
      globalThis.fetch = () => { calls++; return Promise.resolve(jsonRes({}, status)); };
      try {
        await I.runPostCloseProbesForTests();
        assert.equal(calls, ends ? 1 : 2, `status ${status}`);
      } finally { globalThis.fetch = realFetch; }
      // retire these records' open slots so they do not feed the next iteration
      lessons.markPostCloseUnprobeable(a); lessons.markPostCloseUnprobeable(b);
    }
  });
});

// ── S2 ────────────────────────────────────────────────────────────────────────
describe("S2: adoption enricher pool-detail read", () => {
  test("15 s per attempt, up to 3 attempts 5 s apart, first success wins; a null answer is not retried; never throws", async () => {
    assert.equal(screening.ADOPTION_DETAIL_TIMEOUT_MS, 15_000);
    const seen = [];
    const sleeps = [];
    let n = 0;
    const r = await screening.fetchAdoptionPoolDetail({
      poolAddress: "P", timeframe: "1h", sleep: async (ms) => { sleeps.push(ms); },
      fetchDetail: async (args) => { seen.push(args.timeoutMs); n++; if (n < 3) throw new Error("Pool detail: no answer within 15000 ms"); return { tvl: 42_000 }; },
    });
    assert.deepEqual(r, { detail: { tvl: 42_000 }, ok: true, attempts: 3, error: null });
    assert.deepEqual(seen, [15_000, 15_000, 15_000]);
    assert.deepEqual(sleeps, [5_000, 5_000]);

    const none = await screening.fetchAdoptionPoolDetail({ poolAddress: "P", timeframe: "1h", sleep: async () => {}, fetchDetail: async () => null });
    assert.deepEqual(none, { detail: null, ok: true, attempts: 1, error: null });
    const fail = await screening.fetchAdoptionPoolDetail({ poolAddress: "P", timeframe: "1h", sleep: async () => {}, fetchDetail: async () => { throw new Error("boom"); } });
    assert.deepEqual(fail, { detail: null, ok: false, attempts: 3, error: "boom" });
  });

  test("captureAdoptedEntryMetrics: a first timed-out read no longer leaves entry_tvl null; a late answer writes it once", async () => {
    const I = await import("../index.js");
    const pos = "PosS21111111111111111111111111111111111111";
    const POOL = "PooLS2111111111111111111111111111111111111";
    state.trackPosition({ position: pos, pool: POOL, pool_name: "ADP-SOL", strategy: "spot", bin_range: { min: 1, max: 69 }, amount_sol: 1 });
    let calls = 0;
    globalThis.fetch = () => {
      calls++;
      if (calls === 1) return new Promise(() => {}); // stalls past the deadline
      return Promise.resolve(jsonRes({ data: [{ pool_address: POOL, tvl: 42_000, volume: 9, token_x: { address: XMINT, symbol: "ADP", market_cap: 500_000 }, token_y: { address: SOL, symbol: "SOL" } }] }));
    };
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      let done = false;
      I.captureAdoptedEntryMetrics(pos, POOL).then(() => { done = true; }, () => { done = "threw"; });
      await flush();
      mock.timers.tick(14_999); await flush();
      assert.equal(done, false, "the adoption read waits up to 15 s, not 5 s");
      mock.timers.tick(1); await flush();
      mock.timers.tick(screening.ADOPTION_DETAIL_RETRY_DELAY_MS); await flush(80);
      assert.equal(done, true);
      assert.equal(calls, 2);
      assert.equal(state.getTrackedPosition(pos).entry_tvl, 42_000);
    } finally {
      mock.timers.reset();
      globalThis.fetch = realFetch;
    }
  });
});

// ── S5 ────────────────────────────────────────────────────────────────────────
describe("S5: deadline telemetry", () => {
  test("counts per label; one summary line per label at most every 10 minutes, only when a timeout or slow answer happened; no URL", async () => {
    http.resetHttpDeadlineStatsForTests();
    const lines = [];
    http.setHttpDeadlineLogSinkForTests((cat, msg) => lines.push([cat, msg]));
    let clock = 10_000_000;
    http.setHttpDeadlineClockForTests(() => clock);
    mock.timers.enable({ apis: ["setTimeout", "Date"], now: 10_000_000 });
    const fast = async () => { clock += 100; return jsonRes({}); };
    const slow = async () => { clock += 3000; return jsonRes({}); };
    const url = "https://dlmm.datapi.meteora.ag/positions/P/pnl?user=SECRETWALLET";
    try {
      for (let i = 0; i < 5; i++) await http.fetchWithDeadline(url, {}, { timeoutMs: 4000, label: "Meteora pnl", fetchImpl: fast });
      assert.equal(lines.length, 0, "a quiet window logs nothing");
      await http.fetchWithDeadline(url, {}, { timeoutMs: 4000, label: "Meteora pnl", fetchImpl: slow });
      assert.equal(lines.length, 1);
      assert.equal(lines[0][0], "http_deadline");
      assert.equal(lines[0][1], "[HTTP_DEADLINE] Meteora pnl: 6 requests, 0 timeouts (4000 ms), 1 slower than 2000 ms, max 3000 ms");
      // a timeout within the next 10 min: counted, not logged yet
      let p = http.fetchWithDeadline(url, {}, { timeoutMs: 4000, label: "Meteora pnl", fetchImpl: () => new Promise(() => {}) });
      p.catch(() => {});
      await flush(5);
      clock += 4000; mock.timers.tick(4000); await flush();
      await assert.rejects(p, (e) => http.isHttpDeadlineError(e));
      assert.equal(lines.length, 1);
      // a body read past the deadline counts as a timeout too
      const r = await http.fetchWithDeadline(url, {}, { timeoutMs: 4000, label: "Meteora pnl", fetchImpl: async () => ({ ok: true, status: 200, json: () => new Promise(() => {}) }) });
      const jp = r.json(); jp.catch(() => {});
      clock += 4000; mock.timers.tick(4000); await flush();
      const st = http.httpDeadlineStats()["Meteora pnl"];
      assert.equal(st.total.requests, 8);
      assert.equal(st.total.timeouts, 2);
      assert.equal(st.total.slow, 1);
      assert.equal(st.deadline_ms, 4000);
      // 10 min after the last line: the next request flushes the window
      clock += 10 * 60_000;
      await http.fetchWithDeadline(url, {}, { timeoutMs: 4000, label: "Meteora pnl", fetchImpl: fast });
      assert.equal(lines.length, 2);
      assert.match(lines[1][1], /^\[HTTP_DEADLINE\] Meteora pnl: 3 requests, 2 timeouts \(4000 ms\), 0 slower than 2000 ms, max \d+ ms$/);
      for (const [, m] of lines) assert.ok(!/SECRETWALLET|https?:|\?/.test(m), m);
      // a failure that is not a deadline is counted apart
      await assert.rejects(http.fetchWithDeadline(url, {}, { timeoutMs: 4000, label: "Other", fetchImpl: async () => { throw new TypeError("fetch failed"); } }));
      assert.equal(http.httpDeadlineStats().Other.total.errors, 1);
    } finally {
      mock.timers.reset();
      http.setHttpDeadlineLogSinkForTests(null);
      http.setHttpDeadlineClockForTests(null);
      http.resetHttpDeadlineStatsForTests();
    }
  });

  test("bounded memory: labels beyond the cap count under 'other'", async () => {
    http.resetHttpDeadlineStatsForTests();
    http.setHttpDeadlineLogSinkForTests(() => {});
    try {
      for (let i = 0; i < http.STATS_MAX_LABELS + 10; i++) {
        await http.fetchWithDeadline("https://h.example/x", {}, { timeoutMs: 1000, label: `L${i}`, fetchImpl: async () => jsonRes({}) });
      }
      const s = http.httpDeadlineStats();
      assert.equal(Object.keys(s).length, http.STATS_MAX_LABELS + 1);
      assert.equal(s.other.total.requests, 10);
    } finally {
      http.setHttpDeadlineLogSinkForTests(null);
      http.resetHttpDeadlineStatsForTests();
    }
  });
});
