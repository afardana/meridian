// Efficiency review T1 (2026-12-01): outbound HTTP reads awaited inside the PnL poller, the
// management cycle and the screening cycle had no deadline. fetchWithDeadline bounds them; on a
// timeout each site returns / throws exactly what it does for a failed request.
process.env.OPENAI_API_KEY = "mock-key";
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";

import { test, describe, after, mock } from "node:test";
import assert from "node:assert/strict";

const { fetchWithDeadline, isHttpDeadlineError, safeHost, HTTP_DEADLINE_CODE } = await import("../http-deadline.js");
const pnl = await import("../tools/pnl.js");
const screening = await import("../tools/screening.js");
const dlmm = await import("../tools/dlmm.js");
const pvp = await import("../pvp.js");
const token = await import("../tools/token.js");
const { config } = await import("../config.js");

const realFetch = globalThis.fetch;
after(() => { globalThis.fetch = realFetch; });

const flush = async (n = 30) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };

/** A fetch that never answers (and, like a stalled TLS read, ignores the abort signal unless told). */
function stalledFetch({ honourAbort = false } = {}) {
  const calls = [];
  const fn = (url, init) => {
    calls.push({ url: String(url), init });
    return new Promise((_, reject) => {
      if (honourAbort && init?.signal) {
        init.signal.addEventListener("abort", () => { const e = new Error("aborted"); e.name = "AbortError"; reject(e); });
      }
    });
  };
  fn.calls = calls;
  return fn;
}
const jsonRes = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, statusText: "x", json: async () => body, text: async () => JSON.stringify(body) });

// ── The helper ────────────────────────────────────────────────────────────────
describe("fetchWithDeadline", () => {
  test("resolves normally; the body reads work; every timer it starts is cleared", async () => {
    const started = new Set();
    const realST = globalThis.setTimeout;
    const realCT = globalThis.clearTimeout;
    globalThis.setTimeout = (fn, ms, ...a) => { const t = realST(fn, ms, ...a); started.add(t); return t; };
    globalThis.clearTimeout = (t) => { started.delete(t); return realCT(t); };
    try {
      const res = await fetchWithDeadline("https://api.example.com/x?key=SECRET", {}, {
        timeoutMs: 1000, label: "Example", fetchImpl: async () => jsonRes({ a: 1 }),
      });
      assert.equal(res.ok, true);
      assert.deepEqual(await res.json(), { a: 1 });
      assert.equal(await res.text(), JSON.stringify({ a: 1 }));
      assert.equal(started.size, 0, "no live timer after the answer and the body reads");
    } finally {
      globalThis.setTimeout = realST;
      globalThis.clearTimeout = realCT;
    }
  });

  test("a stalled request rejects with HTTP_DEADLINE at the deadline, aborts the request, and the message carries no query string or header", async () => {
    const f = stalledFetch({ honourAbort: true });
    const t0 = Date.now();
    await assert.rejects(
      fetchWithDeadline("https://api.example.com/path/to?api-key=SECRET123&user=W", { headers: { "x-api-key": "HDRSECRET" } }, { timeoutMs: 60, label: "Example read", fetchImpl: f }),
      (e) => {
        assert.equal(e.code, HTTP_DEADLINE_CODE);
        assert.equal(e.name, "HttpDeadlineError");
        assert.ok(isHttpDeadlineError(e));
        assert.match(e.message, /Example read: no answer from api\.example\.com within 60 ms/);
        assert.ok(!/SECRET|HDRSECRET|path|user=|\?/.test(e.message), e.message);
        return true;
      },
    );
    assert.ok(Date.now() - t0 < 1000);
    assert.equal(f.calls[0].init.signal.aborted, true);
  });

  test("a transport that ignores the abort signal still settles at the deadline", async () => {
    const f = stalledFetch({ honourAbort: false });
    await assert.rejects(fetchWithDeadline("https://h.example/x", {}, { timeoutMs: 40, fetchImpl: f }), (e) => isHttpDeadlineError(e));
  });

  test("a stalled body read is bounded by what is left of the same deadline", async () => {
    const res = await fetchWithDeadline("https://h.example/x", {}, {
      timeoutMs: 80, fetchImpl: async () => ({ ok: true, status: 200, json: () => new Promise(() => {}) }),
    });
    const t0 = Date.now();
    await assert.rejects(res.json(), (e) => isHttpDeadlineError(e) && /no body from h\.example/.test(e.message));
    assert.ok(Date.now() - t0 < 1000);
  });

  test("composes with a caller's signal: the caller's abort wins and is not reported as a deadline", async () => {
    const f = stalledFetch({ honourAbort: true });
    const ctl = new AbortController();
    const p = fetchWithDeadline("https://h.example/x", { signal: ctl.signal }, { timeoutMs: 5000, fetchImpl: f });
    await flush(3);
    ctl.abort(new Error("caller stop"));
    await assert.rejects(p, (e) => !isHttpDeadlineError(e) && e.message === "caller stop");
    assert.equal(f.calls[0].init.signal.aborted, true, "the request itself is aborted");
    // an already-aborted caller signal: nothing is sent
    const f2 = stalledFetch();
    await assert.rejects(fetchWithDeadline("https://h.example/x", { signal: AbortSignal.abort() }, { timeoutMs: 5000, fetchImpl: f2 }), (e) => !isHttpDeadlineError(e));
    assert.equal(f2.calls.length, 0);
  });

  test("a failed request rejects with its own error (no retry, called once)", async () => {
    let n = 0;
    await assert.rejects(fetchWithDeadline("https://h.example/x", {}, { timeoutMs: 1000, fetchImpl: async () => { n++; throw new TypeError("fetch failed"); } }), /fetch failed/);
    assert.equal(n, 1);
  });

  test("no unhandled rejection when the abandoned request rejects after the deadline", async () => {
    let unhandled = 0;
    const onU = () => { unhandled++; };
    process.on("unhandledRejection", onU);
    try {
      let rejectLate;
      const f = () => new Promise((_, rej) => { rejectLate = rej; });
      await assert.rejects(fetchWithDeadline("https://h.example/x", {}, { timeoutMs: 20, fetchImpl: f }), (e) => isHttpDeadlineError(e));
      rejectLate(new Error("late failure"));
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(unhandled, 0);
    } finally {
      process.off("unhandledRejection", onU);
    }
  });

  test("bad timeoutMs is refused; safeHost never returns a path", async () => {
    await assert.rejects(fetchWithDeadline("https://h.example/x", {}, { timeoutMs: 0 }), TypeError);
    assert.equal(safeHost("https://mainnet.helius-rpc.com/?api-key=abc"), "mainnet.helius-rpc.com");
    assert.equal(safeHost(new URL("https://openapi.gmgn.ai/v1/token/info?x=1")), "openapi.gmgn.ai");
    assert.equal(safeHost("not a url"), "unknown host");
  });
});

// ── The read sites: with mocked timers, settle exactly at their deadline ──────
/**
 * Start `run()` with a stalled global fetch, then advance the mocked clock: the call must still be
 * pending at deadline − 1 ms and settled at the deadline. Returns { value } or { error }.
 */
async function settlesAtDeadline(run, deadlineMs, { honourAbort = false } = {}) {
  const f = stalledFetch({ honourAbort });
  globalThis.fetch = f;
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000_000 });
  try {
    let out = null;
    run().then((value) => { out = { value }; }, (error) => { out = { error }; });
    await flush();
    assert.ok(f.calls.length >= 1, "the request was sent");
    mock.timers.tick(deadlineMs - 1);
    await flush();
    assert.equal(out, null, "still pending 1 ms before the deadline");
    mock.timers.tick(1);
    await flush();
    assert.ok(out, `settled at the ${deadlineMs} ms deadline`);
    return { ...out, calls: f.calls };
  } finally {
    mock.timers.reset();
    globalThis.fetch = realFetch;
  }
}

describe("read sites", () => {
  const POOL = "PooL1111111111111111111111111111111111111111";
  const WALLET = "WaLLet11111111111111111111111111111111111111";

  test("fetchDlmmPnlForPool (poller / management): {} at 4 s, as on a failed request; a normal answer is unchanged", async () => {
    assert.equal(pnl.DLMM_PNL_TIMEOUT_MS, 4000);
    const out = await settlesAtDeadline(() => pnl.fetchDlmmPnlForPool(POOL, WALLET), 4000);
    assert.deepEqual(out.value, {});
    globalThis.fetch = async () => jsonRes({ positions: [{ positionAddress: "P1", allTimeDeposits: { total: { sol: 1 } } }] });
    try {
      assert.deepEqual(await pnl.fetchDlmmPnlForPool(POOL, WALLET), { P1: { positionAddress: "P1", allTimeDeposits: { total: { sol: 1 } } } });
      globalThis.fetch = async () => jsonRes({}, 500);
      assert.deepEqual(await pnl.fetchDlmmPnlForPool(POOL, WALLET), {});
    } finally { globalThis.fetch = realFetch; }
  });

  test("C3: a failed or timed-out /pnl refresh keeps serving the last good record's basis fields while the signatures match, and is retried after 60 s, not cached as empty for 300 s", async () => {
    const savedTtl = config.pnl.depositCacheTtlSec;
    config.pnl.depositCacheTtlSec = 0; // every read refreshes, so the failure path is reached at once
    pnl.resetMeteoraCacheForTests();
    mock.timers.enable({ apis: ["setTimeout", "Date"], now: 2_000_000_000 });
    let mode = "ok";
    let calls = 0;
    globalThis.fetch = (url) => {
      calls++;
      if (mode === "ok") return Promise.resolve(jsonRes({ positions: [{ positionAddress: "POS1", allTimeDeposits: { total: { sol: 2 } } }] }));
      if (mode === "fail") return Promise.reject(new TypeError("fetch failed"));
      return new Promise(() => {}); // stall
    };
    try {
      const flat = [{ pool: POOL, position: "POS1" }];
      pnl.invalidatePositionPnlCache("POS1", { signature: "sigA" }); // a known signature: no RPC lookup
      const r1 = await pnl.getMeteoraDataForTests(WALLET, flat);
      assert.equal(r1.POS1.allTimeDeposits.total.sol, 2);
      assert.equal(calls, 1);

      mode = "fail";
      const r2 = await pnl.getMeteoraDataForTests(WALLET, flat);
      assert.equal(r2.POS1.allTimeDeposits.total.sol, 2, "last good record served on a failure");
      assert.equal(calls, 2);
      const r3 = await pnl.getMeteoraDataForTests(WALLET, flat);
      assert.equal(r3.POS1.allTimeDeposits.total.sol, 2);
      assert.equal(calls, 2, "no retry before 60 s");

      // a stalled refresh after the back-off: settles at 4 s with the last good record
      mock.timers.tick(pnl.METEORA_PNL_RETRY_MS);
      mode = "stall";
      let out = null;
      pnl.getMeteoraDataForTests(WALLET, flat).then((v) => { out = v; });
      await flush();
      assert.equal(calls, 3);
      mock.timers.tick(3999); await flush();
      assert.equal(out, null);
      mock.timers.tick(1); await flush();
      assert.equal(out?.POS1?.allTimeDeposits?.total?.sol, 2);

      // back to healthy after the back-off
      mock.timers.tick(pnl.METEORA_PNL_RETRY_MS);
      mode = "ok";
      const r4 = await pnl.getMeteoraDataForTests(WALLET, flat);
      assert.equal(r4.POS1.allTimeDeposits.total.sol, 2);
      assert.equal(calls, 4);

      // our own transaction invalidates the entry: a failure now gives {} (null record), as before
      pnl.invalidatePositionPnlCache("POS1", { signature: "sigB", poolAddress: POOL });
      mode = "fail";
      const r5 = await pnl.getMeteoraDataForTests(WALLET, flat);
      assert.equal(r5.POS1, null);

      // a last good record older than 30 min is no longer served
      pnl.resetMeteoraCacheForTests();
      mode = "ok";
      await pnl.getMeteoraDataForTests(WALLET, flat);
      mock.timers.tick(pnl.METEORA_PNL_LAST_GOOD_MAX_MS + 1);
      mode = "fail";
      const r6 = await pnl.getMeteoraDataForTests(WALLET, flat);
      assert.equal(r6.POS1, null);
    } finally {
      mock.timers.reset();
      globalThis.fetch = realFetch;
      config.pnl.depositCacheTtlSec = savedTtl;
      pnl.resetMeteoraCacheForTests();
    }
  });

  test("fetchPoolDiscoveryDetail (poller cache / management / adoption / probe): throws HTTP_DEADLINE at 5 s; a normal answer is unchanged", async () => {
    const out = await settlesAtDeadline(() => screening.fetchPoolDiscoveryDetail({ poolAddress: POOL, timeframe: "1h" }), 5000);
    assert.ok(isHttpDeadlineError(out.error));
    const out2 = await settlesAtDeadline(() => screening.getPoolDetail({ pool_address: POOL, timeframe: "1h" }), 5000);
    assert.ok(isHttpDeadlineError(out2.error), "getPoolDetail throws, into the management cycle's existing catch");
    globalThis.fetch = async () => jsonRes({ data: [{ pool_address: POOL, tvl: 123 }] });
    try {
      assert.deepEqual(await screening.fetchPoolDiscoveryDetail({ poolAddress: POOL, timeframe: "1h" }), { pool_address: POOL, tvl: 123 });
    } finally { globalThis.fetch = realFetch; }
  });

  test("fetchMeteoraTopPerformers (screening): throws at 8 s", async () => {
    const out = await settlesAtDeadline(() => screening.fetchMeteoraTopPerformers({ limit: 3 }), 8000);
    assert.ok(isHttpDeadlineError(out.error));
  });

  test("getPoolMetadata (close path): the failure fallback at 4 s", async () => {
    const key = "Meta1111111111111111111111111111111111111111";
    const out = await settlesAtDeadline(() => dlmm.getPoolMetadata(key), 4000);
    assert.deepEqual(out.value, { address: key, name: null, token_x_symbol: null, token_y_symbol: null });
    globalThis.fetch = async () => jsonRes({ address: "M2", name: "AAA-SOL", token_x: { symbol: "AAA" }, token_y: { symbol: "SOL" } });
    try {
      assert.deepEqual(await dlmm.getPoolMetadata("M2"), { address: "M2", name: "AAA-SOL", token_x_symbol: "AAA", token_y_symbol: "SOL" });
    } finally { globalThis.fetch = realFetch; }
  });

  test("fetchClosedPositionPnl (close reconciliation): null at 5 s per attempt, as on a failed request", async () => {
    const out = await settlesAtDeadline(() => dlmm.fetchClosedPositionPnl("Clos1111111111111111111111111111111111111111", { pool_address: POOL, wallet_address: WALLET, retries: 1 }), 5000);
    assert.equal(out.value, null);
  });

  test("detectPvpRival (management rival check): null at 5 s", async () => {
    const out = await settlesAtDeadline(() => pvp.detectPvpRival("ABC", "OwnMint11111111111111111111111111111111111"), 5000);
    assert.equal(out.value, null);
  });

  test("getTokenAudit / getTokenInfo (screening): null / throw at 8 s", async () => {
    const a = await settlesAtDeadline(() => token.getTokenAudit("Mint1111111111111111111111111111111111111111"), 8000);
    assert.equal(a.value, null);
    const b = await settlesAtDeadline(() => token.getTokenInfo({ query: "Mint1111111111111111111111111111111111111111" }), 8000);
    assert.ok(isHttpDeadlineError(b.error));
  });

  test("every changed read site goes through the helper (source check)", async () => {
    const fs = await import("node:fs");
    const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
    const dl = read("tools/dlmm.js");
    assert.match(dl, /fetchWithDeadline\(`https:\/\/pool-discovery-api\.datapi\.meteora\.ag\/pools\?page_size=1[^\n]*EXIT_MARKET_TIMEOUT_MS/);
    assert.match(dl, /fetchWithDeadline\(portfolioUrl/);
    assert.match(dl, /fetchWithDeadline\(url, \{\}, \{ timeoutMs: POOL_SEARCH_TIMEOUT_MS/);
    assert.match(read("tools/gmgn.js"), /fetchWithDeadline\(url, \{[\s\S]*?GMGN_TIMEOUT_MS/);
    assert.match(read("tools/study.js"), /fetchWithDeadline\(`\$\{AGENT_MERIDIAN_API\}\/top-lp/);
    assert.match(read("tools/executor.js"), /const timeoutMs = deadline == null \? POOL_DETAIL_TIMEOUT_MS : Math\.min\(POOL_DETAIL_TIMEOUT_MS, deadline - Date\.now\(\)\);[\s\S]{0,120}fetchWithDeadline\(url, \{\}, \{ timeoutMs, label: "Pool detail \(deploy check\)" \}\)/);
    // the exit-market row is the same pool-discovery read as the pool detail: same deadline
    assert.match(dl, /const EXIT_MARKET_TIMEOUT_MS = POOL_DETAIL_TIMEOUT_MS;/);
    for (const p of ["tools/screening.js", "tools/token.js", "pvp.js", "tools/study.js", "tools/gmgn.js"]) {
      assert.equal(/(^|[^.\w])fetch\(/m.test(read(p).replace(/\/\/.*$/gm, "")), false, `${p}: no bare fetch( left`);
    }
  });
});
