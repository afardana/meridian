// Efficiency review J1 (2026-12-01): a read-only Jupiter /build quote beside each AFTER-CLOSE exit
// swap, LOG ONLY (jupiter-build-shadow.js). Mode off = no extra request and the same swap; shadow =
// one quote per swap chain, started only after /execute settled, never awaited by the swap.
import { Keypair, TransactionMessage, VersionedTransaction, Connection } from "@solana/web3.js";
import bs58 from "bs58";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const keypair = Keypair.generate();
process.env.OPENAI_API_KEY = "mock-key";
process.env.PERSIST_BACKEND = "json";
process.env.DRY_RUN = "false";
process.env.RPC_URL = "http://127.0.0.1:1";
process.env.WALLET_PRIVATE_KEY = bs58.encode(keypair.secretKey);
if (!process.env.MERIDIAN_DATA_DIR) process.env.MERIDIAN_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "jup-build-shadow-"));
const DIR = process.env.MERIDIAN_DATA_DIR;

import { test, after, mock } from "node:test";
import assert from "node:assert/strict";

const unhandled = [];
process.on("unhandledRejection", (e) => { unhandled.push(e); });

const WALLET = keypair.publicKey.toBase58();
const MINT = Keypair.generate().publicKey.toBase58();
const WSOL = "So11111111111111111111111111111111111111112";
const perf = (position) => ({
  position, pool: "POOL_X", pool_name: "TKN-SOL", strategy: "spot", amount_sol: 1,
  pnl_pct: 1.2, pnl_sol: 0.012, close_reason: "Trailing TP", recorded_at: new Date().toISOString(),
  minutes_held: 30, minutes_in_range: 30, range_efficiency: 100,
});
fs.writeFileSync(path.join(DIR, "lessons.json"), JSON.stringify({ lessons: [], performance: ["P_REC", "P_LATE", "P_EARLY", "P_ONCE", "P_E2E"].map(perf) }, null, 2));

const S = await import("../jupiter-build-shadow.js");
const wallet = await import("../tools/wallet.js");
const { swapBaseToSolWithRetry } = await import("../tools/executor.js");
const L = await import("../lessons.js");
const { config } = await import("../config.js");
const { startDraining, _resetTxActivityForTests } = await import("../tx-activity.js");
const { isHttpDeadlineError } = await import("../http-deadline.js");

const realFetch = globalThis.fetch;
const realGetParsed = Connection.prototype.getParsedAccountInfo;
const realGetTx = Connection.prototype.getParsedTransaction;
Connection.prototype.getParsedAccountInfo = async () => ({ value: { data: { parsed: { info: { decimals: 6 } } } } });
// The confirmed swap: the wallet's SOL went up by 4995 after paying the 5000-lamport fee → 4995 landed... (lam −5 + fee 5000).
Connection.prototype.getParsedTransaction = async () => ({
  meta: { err: null, fee: 5000, preBalances: [1_000_000_000], postBalances: [1_000_000_000 - 5], preTokenBalances: [], postTokenBalances: [] },
  transaction: { message: { accountKeys: [{ pubkey: keypair.publicKey }] } },
});
after(() => {
  globalThis.fetch = realFetch;
  Connection.prototype.getParsedAccountInfo = realGetParsed;
  Connection.prototype.getParsedTransaction = realGetTx;
});

const flush = async (n = 40) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
const never = () => new Promise(() => {});
function unsignedTxBase64() {
  const msg = new TransactionMessage({ payerKey: keypair.publicKey, recentBlockhash: bs58.encode(Buffer.alloc(32, 7)), instructions: [] }).compileToV0Message();
  return Buffer.from(new VersionedTransaction(msg).serialize()).toString("base64");
}
const orderBody = () => ({ transaction: unsignedTxBase64(), requestId: "req-1", inAmount: "1000", outAmount: "5000", feeBps: 10, feeMint: WSOL, router: "dflow" });
const execBody = { status: "Success", signature: "SIG1", inputAmountResult: "1000", outputAmountResult: "5000" };
const res = (body, status = 200, headers = {}) => ({
  ok: status === 200, status, headers: { get: (k) => headers[k.toLowerCase()] ?? null },
  json: async () => body, text: async () => JSON.stringify(body),
});

/** Route the Jupiter endpoints; every request is recorded in order. */
function jupiter({ order = () => Promise.resolve(res(orderBody())), execute = () => Promise.resolve(res(execBody)), build = never } = {}) {
  const seq = [];
  globalThis.fetch = (url, init) => {
    const u = String(url);
    const kind = u.includes("/swap/v2/order") ? "order" : u.includes("/swap/v2/execute") ? "execute" : u.includes("/swap/v2/build") ? "build" : "other";
    seq.push(kind);
    if (kind === "order") return order(u, init);
    if (kind === "execute") return execute(u, init).then((r) => { seq.push("execute:settled"); return r; });
    if (kind === "build") return build(u, init);
    return Promise.reject(new Error(`unexpected request ${new URL(u).host}`));
  };
  return seq;
}

function withMode(mode, fn) {
  const saved = config.management.jupiterBuildShadowMode;
  config.management.jupiterBuildShadowMode = mode;
  return Promise.resolve().then(fn).finally(() => { config.management.jupiterBuildShadowMode = saved; });
}

// ─── pure parts ──────────────────────────────────────────────────────────────

test("mode parse: default off; only 'shadow' turns it on (unknown, enforce, case → off)", () => {
  assert.equal(config.management.jupiterBuildShadowMode, "off", "code default");
  assert.equal(S.jupiterBuildShadowMode({}), "off");
  assert.equal(S.jupiterBuildShadowMode(null), "off");
  assert.equal(S.jupiterBuildShadowMode({ jupiterBuildShadowMode: "shadow" }), "shadow");
  for (const x of ["enforce", "SHADOW", " shadow", "on", true, 1, ""]) assert.equal(S.jupiterBuildShadowMode({ jupiterBuildShadowMode: x }), "off", String(x));
});

test("diffBps: (a − b) / b in bps; null on missing, NaN, zero or negative base", () => {
  assert.equal(S.diffBps("10010", "10000"), 10);
  assert.equal(S.diffBps(9990, 10000), -10);
  assert.equal(S.diffBps("1", "3"), -6666.7);
  assert.equal(S.diffBps(null, "1"), null);
  assert.equal(S.diffBps("1", null), null);
  assert.equal(S.diffBps("1", "0"), null);
  assert.equal(S.diffBps("1", "-5"), null);
  assert.equal(S.diffBps("x", "5"), null);
  assert.equal(S.diffBps(NaN, 5), null);
  assert.equal(S.diffBps("", "5"), null);
});

test("parseBuildQuote: outAmount + route labels; router Metis unless given; garbage → null", () => {
  const q = S.parseBuildQuote({ outAmount: "123456", routePlan: [{ swapInfo: { label: "Meteora DLMM" } }, { swapInfo: { label: "Meteora DLMM" } }, { swapInfo: { label: "Raydium CLMM" } }] });
  assert.deepEqual(q, { out_raw: "123456", router: "metis", route: "Meteora DLMM > Raydium CLMM", fee_bps: null });
  assert.equal(S.parseBuildQuote({ outAmount: "1", router: "metis", feeBps: 0 }).fee_bps, 0);
  for (const g of [null, "<html>", [], {}, { outAmount: "-1" }, { outAmount: "1.5" }, { outAmount: "abc" }]) assert.equal(S.parseBuildQuote(g), null, JSON.stringify(g));
});

test("buildShadowField + log line: the diffs, and a non-ok status leaves the build side null", () => {
  const entry = { at: "2026-12-01T00:00:00.000Z", gap_ms: 812.4, status: "ok", in_amount_raw: "99999999999999999999", order_out_raw: "1000000000", build: { out_raw: "1002000000", router: "metis", route: "Meteora DLMM", fee_bps: null } };
  const f = S.buildShadowField(entry, 998_000_000);
  assert.deepEqual(f, {
    at: "2026-12-01T00:00:00.000Z", gap_ms: 812, status: "ok", in_amount_raw: "99999999999999999999",
    order_out_raw: "1000000000", landed_out_raw: "998000000", build_out_raw: "1002000000",
    build_router: "metis", build_route: "Meteora DLMM", build_fee_bps: null,
    diff_bps_vs_order: 20, diff_bps_vs_landed: 40.1,
  });
  const line = S.buildShadowLogLine("TKN-SOL", f, { router: "dflow", fee_bps: 10 });
  assert.equal(line, "[JUPITER_BUILD_SHADOW] TKN-SOL: order out ◎1.000000 (router dflow, fee 10 bps), landed ◎0.998000, build quote ◎1.002000 taken 812 ms after the swap landed (after our own sale moved the pool) → build vs order +20.0 bps, vs landed +40.1 bps (jupiterBuildShadowMode=shadow)");
  const bad = S.buildShadowField({ ...entry, status: "http_429", error: "Too many" }, null);
  assert.equal(bad.build_out_raw, null);
  assert.equal(bad.diff_bps_vs_order, null);
  assert.equal(bad.landed_out_raw, null);
  assert.equal(S.buildShadowLogLine("TKN-SOL", bad, { router: "dflow", fee_bps: 10 }),
    "[JUPITER_BUILD_SHADOW] TKN-SOL: build quote http_429 (Too many) — order out ◎1.000000 (router dflow, fee 10 bps), landed n/a (jupiterBuildShadowMode=shadow)");
});

// ─── swapToken: the hook, the request order, the result ─────────────────────

const EXPECTED_SWAP_RESULT = {
  // the parent commit's result for this fixture, plus `router` (free on the /order answer)
  success: true, tx: "SIG1", input_mint: MINT, output_mint: WSOL,
  amount_in: "1000", amount_out: "5000", amount_out_landed: 4995, amount_out_source: "tx_meta",
  fee_bps_applied: 10, fee_mint: WSOL, router: "dflow", gas_cost_sol: 0.000005,
};

test("swapToken without a hook (every caller in mode off): /order then /execute, nothing else; result pinned", async () => {
  const seq = jupiter();
  const out = await wallet.swapToken({ input_mint: MINT, output_mint: "SOL", amount: 0.001 });
  assert.deepEqual(seq, ["order", "execute", "execute:settled"]);
  assert.deepEqual(out, EXPECTED_SWAP_RESULT);
});

test("swapToken with a hook: called once, only after /execute accepted the swap, with the order's figures; the result is identical", async () => {
  const seq = jupiter();
  const calls = [];
  const out = await wallet.swapToken({ input_mint: MINT, output_mint: "SOL", amount: 0.001, after_execute: (ctx) => { seq.push("hook"); calls.push(ctx); } });
  assert.deepEqual(seq, ["order", "execute", "execute:settled", "hook"]);
  assert.equal(calls.length, 1);
  const { executed_at, ...ctx } = calls[0];
  assert.ok(Number.isFinite(executed_at));
  assert.deepEqual(ctx, { input_mint: MINT, output_mint: WSOL, in_amount_raw: "1000", order_out_raw: "5000", router: "dflow", fee_bps: 10, taker: WALLET });
  assert.deepEqual(out, EXPECTED_SWAP_RESULT);
});

test("swapToken: a hook that throws or returns a rejecting promise changes nothing", async () => {
  jupiter();
  const a = await wallet.swapToken({ input_mint: MINT, output_mint: "SOL", amount: 0.001, after_execute: () => { throw new Error("boom"); } });
  assert.deepEqual(a, EXPECTED_SWAP_RESULT);
  const b = await wallet.swapToken({ input_mint: MINT, output_mint: "SOL", amount: 0.001, after_execute: () => Promise.reject(new Error("late boom")) });
  assert.deepEqual(b, EXPECTED_SWAP_RESULT);
  await flush();
  assert.equal(unhandled.length, 0, String(unhandled[0]));
});

test("swapToken: /execute failing in each way (HTTP error, non-JSON, network throw, status Failed) and a failed /order → NO hook; the result equals the no-hook result", async () => {
  const nonJson = () => Promise.resolve({ ok: true, status: 200, headers: { get: () => null }, json: async () => { throw new SyntaxError("Unexpected token < in JSON"); }, text: async () => "<html>" });
  const cases = [
    ["http_500", { execute: () => Promise.resolve(res({ error: "x" }, 500)) }, /^Swap V2 execute failed: 500 \{"error":"x"\}$/],
    ["non_json", { execute: nonJson }, /^Unexpected token < in JSON$/],
    ["throw", { execute: () => Promise.reject(new Error("fetch failed")) }, /^fetch failed$/],
    ["status_failed", { execute: () => Promise.resolve(res({ status: "Failed", code: -1005, signature: "SIGF" })) }, /^Swap failed on-chain: code=-1005$/],
  ];
  for (const [name, routes, want] of cases) {
    jupiter(routes);
    const parent = await wallet.swapToken({ input_mint: MINT, output_mint: "SOL", amount: 0.001 });
    let n = 0;
    const seq = jupiter(routes);
    const withHook = await wallet.swapToken({ input_mint: MINT, output_mint: "SOL", amount: 0.001, after_execute: () => { n++; } });
    assert.deepEqual(withHook, parent, name);
    assert.deepEqual(parent, { success: false, error: parent.error }, name);
    assert.match(parent.error, want, name);
    assert.equal(n, 0, `${name}: no hook on a failed /execute`);
    assert.ok(!seq.includes("build"), name);
  }
  let m = 0;
  jupiter({ order: never });
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  try {
    let d = null;
    wallet.swapToken({ input_mint: MINT, output_mint: "SOL", amount: 0.001, after_execute: () => { m++; } }).then((v) => { d = v; });
    await flush(); mock.timers.tick(8000); await flush();
    assert.equal(d?.success, false);
    assert.equal(m, 0, "no /execute → no hook");
  } finally { mock.timers.reset(); }
  await flush();
  assert.equal(unhandled.length, 0, String(unhandled[0]));
});

test("swapToken: the hook's context is built inside the guard — a throw while building it cannot reach the swap", async () => {
  // order.router throws on its FIRST read only: the hook's context is built (and reads it) before
  // the swap's own result does, so the throw lands in the hook's guard and the swap is unaffected.
  const body = orderBody();
  let reads = 0;
  Object.defineProperty(body, "router", { get() { reads++; if (reads === 1) throw new Error("getter boom"); return "dflow"; }, enumerable: false });
  let n = 0;
  jupiter({ order: () => Promise.resolve({ ok: true, status: 200, headers: { get: () => null }, json: async () => body, text: async () => "" }) });
  const out = await wallet.swapToken({ input_mint: MINT, output_mint: "SOL", amount: 0.001, after_execute: () => { n++; } });
  assert.equal(reads, 2, "read once for the hook context, once for the result");
  assert.equal(n, 0, "the context threw before the hook ran");
  assert.deepEqual(out, EXPECTED_SWAP_RESULT);
  await flush();
  assert.equal(unhandled.length, 0, String(unhandled[0]));
});

test("fetchJupiterBuildQuote: GET /build with the taker, 5 s deadline → HTTP_DEADLINE; headers read", async () => {
  let seen = null;
  globalThis.fetch = (url, init) => { seen = { url: String(url), init }; return Promise.resolve(res({ outAmount: "7" }, 200, { "x-ratelimit-remaining": "3" })); };
  const r = await wallet.fetchJupiterBuildQuote({ input_mint: MINT, output_mint: WSOL, amount_raw: "1000", taker: WALLET });
  assert.deepEqual(r, { http_status: 200, body: { outAmount: "7" }, ratelimit_remaining: 3 });
  const u = new URL(seen.url);
  assert.equal(u.origin + u.pathname, "https://api.jup.ag/swap/v2/build");
  assert.deepEqual(Object.fromEntries(u.searchParams), { inputMint: MINT, outputMint: WSOL, amount: "1000", taker: WALLET });
  assert.equal(seen.init.method, undefined, "GET");
  globalThis.fetch = () => never();
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  try {
    let out = null;
    wallet.fetchJupiterBuildQuote({ input_mint: MINT, output_mint: WSOL, amount_raw: "1000", taker: WALLET }).then((v) => { out = { v }; }, (e) => { out = { e }; });
    await flush(); mock.timers.tick(4999); await flush();
    assert.equal(out, null);
    mock.timers.tick(1); await flush();
    assert.ok(isHttpDeadlineError(out?.e));
  } finally { mock.timers.reset(); }
});

// ─── swapBaseToSolWithRetry: which swaps get a shadow, and that it cannot touch the swap ─────

const balances = async () => ({ tokens: [{ mint: MINT, balance: 0.001, usd: 50, symbol: "TKN" }], sol_price: 100 });
// Mirrors swapToken: the hook is called only on the success path.
function fakeSwap({ failFirst = 0 } = {}) {
  const calls = [];
  let n = 0;
  const swapToken = async (args) => {
    calls.push(args);
    n++;
    if (n <= failFirst) return { success: false, error: "Swap V2 execute failed: 500" };
    if (typeof args.after_execute === "function") {
      args.after_execute({ input_mint: MINT, output_mint: WSOL, in_amount_raw: "1000", order_out_raw: "5000", router: "dflow", fee_bps: 10, taker: WALLET, executed_at: Date.now() });
    }
    return { ...EXPECTED_SWAP_RESULT };
  };
  return { swapToken, calls };
}
const baseDeps = (extra = {}) => ({ getWalletBalances: balances, getSwapQuote: async () => ({ out_amount: null }), sleep: async () => {}, ...extra });

test("mode off: no hook passed (swap args unchanged), no build request, no pending entry", async () => {
  S._resetBuildShadowForTests();
  await withMode("off", async () => {
    const f = fakeSwap();
    let builds = 0;
    const out = await swapBaseToSolWithRetry(MINT, "after close", {
      urgent: true, pair: "TKN-SOL", buildShadow: { position: "P_OFF" },
      deps: baseDeps({ swapToken: f.swapToken, buildShadow: { fetchBuild: async () => { builds++; return { http_status: 200, body: { outAmount: "1" } }; } } }),
    });
    assert.equal(out.swapped, true);
    assert.deepEqual(f.calls, [{ input_mint: MINT, output_mint: "SOL", amount: 0.001, slippage_bps: null }]);
    assert.equal(builds, 0);
    assert.equal(S.settleBuildShadowSwap("P_OFF", { recorded: true }), false);
    assert.deepEqual(S._buildShadowStateForTests().pending, []);
  });
});

test("shadow: exactly one build request per exit-swap chain, for the attempt that sold (failed attempts add none)", async () => {
  S._resetBuildShadowForTests();
  await withMode("shadow", async () => {
    const f = fakeSwap({ failFirst: 2 });
    const builds = [];
    const lines = [];
    const out = await swapBaseToSolWithRetry(MINT, "after close", {
      urgent: true, pair: "TKN-SOL", buildShadow: { position: "P_CHAIN" },
      deps: baseDeps({ swapToken: f.swapToken, buildShadow: { log: (c, m) => lines.push([c, m]), fetchBuild: async (q) => { builds.push(q); return { http_status: 200, body: { outAmount: "5010", routePlan: [{ swapInfo: { label: "Meteora DLMM" } }] } }; } } }),
    });
    assert.equal(out.swapped, true);
    assert.equal(f.calls.length, 3, "three attempts");
    assert.ok(f.calls.every((a) => typeof a.after_execute === "function"));
    assert.equal(builds.length, 1, "one quote for the chain");
    assert.deepEqual(builds[0], { input_mint: MINT, output_mint: WSOL, amount_raw: "1000", taker: WALLET, timeoutMs: 5000 });
    await flush();
    assert.equal(lines.length, 0, "nothing logged before the swap outcome is known");
    assert.equal(S.settleBuildShadowSwap("P_CHAIN", { recorded: false, landed_out_raw: 4995 }), true);
    assert.equal(lines.length, 1);
    assert.match(lines[0][1], /vs landed/);
    assert.equal(lines[0][0], "jupiter_build_shadow");
    assert.match(lines[0][1], /^\[JUPITER_BUILD_SHADOW\] TKN-SOL: order out ◎0\.000005 \(router dflow, fee 10 bps\), landed ◎0\.000005, build quote ◎0\.000005 taken \d+ ms after the swap landed \(after our own sale moved the pool\) → build vs order \+20\.0 bps, vs landed \+30\.0 bps \(jupiterBuildShadowMode=shadow\)$/);
  });
});

test("excluded swap kinds: no buildShadow option (after claim, dust sweep, the non-SOL leg) → no hook even in shadow; only one call site passes it", async () => {
  S._resetBuildShadowForTests();
  await withMode("shadow", async () => {
    for (const label of ["after claim", "dust sweep", "after close"]) {
      const f = fakeSwap();
      const out = await swapBaseToSolWithRetry(MINT, label, { deps: baseDeps({ swapToken: f.swapToken, buildShadow: { fetchBuild: async () => { throw new Error("must not run"); } } }) });
      assert.equal(out.swapped, true);
      assert.equal(f.calls[0].after_execute, undefined, label);
    }
  });
  const src = fs.readFileSync(new URL("../tools/executor.js", import.meta.url), "utf8");
  assert.equal((src.match(/\{ buildShadow: \{ position: hint\.position \} \}/g) || []).length, 1, "only the after-close base-mint swap passes it");
  const i = src.indexOf("{ buildShadow: { position: hint.position } }");
  const fnStart = src.lastIndexOf("export function afterCloseSwapCall(", i);
  assert.ok(fnStart > 0 && src.lastIndexOf("checkRemainder: true", i) > fnStart, "it sits in afterCloseSwapCall (late and early path)");
  // the settle runs after recordExitSwapOutcome: in the success block, and in the finally's untaken-outcome path
  const iRec = src.indexOf("exitSwapRecorded = recordExitSwapOutcome(");
  const iSettle = src.indexOf("settleBuildShadowSwap(result.position");
  assert.ok(iRec > 0 && iSettle > iRec);
  const iRec2 = src.indexOf("const recorded = recordExitSwapOutcome(hint.position, fields) === true;");
  assert.ok(iRec2 > 0 && src.indexOf("settleBuildShadowSwap(hint.position", iRec2) > iRec2);
  // manual swap_token / straddles call swapToken directly with no hook
  const dlmm = fs.readFileSync(new URL("../tools/dlmm.js", import.meta.url), "utf8");
  assert.ok(!/after_execute/.test(dlmm));
});

test("a hanging, 429, throwing or garbage build answer leaves the swap result and timing unchanged; statuses recorded; no unhandled rejection", async () => {
  await withMode("shadow", async () => {
    const run = async (position, fetchBuild, lines) => {
      const f = fakeSwap();
      const out = await swapBaseToSolWithRetry(MINT, "after close", {
        urgent: true, pair: "TKN-SOL", buildShadow: { position },
        deps: baseDeps({ swapToken: f.swapToken, buildShadow: { log: (c, m) => lines.push(m), fetchBuild } }),
      });
      return out;
    };
    const expected = { swapped: true, result: EXPECTED_SWAP_RESULT, token: { mint: MINT, balance: 0.001, usd: 50, symbol: "TKN" }, balances: await balances() };

    // hanging: the swap resolves anyway; the entry stays in flight; the next chain is skipped
    S._resetBuildShadowForTests();
    const lines = [];
    const out = await run("P_HANG", () => never(), lines);
    assert.deepEqual(out, expected);
    assert.equal(S._buildShadowStateForTests().inFlight, 1);
    const out2 = await run("P_NEXT", async () => { throw new Error("must not run"); }, lines);
    assert.deepEqual(out2, expected);
    S.settleBuildShadowSwap("P_NEXT", { recorded: false });
    assert.match(lines.at(-1), /build quote skipped:in_flight/);

    // 429 with remaining 0 → status http_429, and the next chain is skipped once
    S._resetBuildShadowForTests();
    lines.length = 0;
    await run("P_429", async () => ({ http_status: 429, body: { error: "Too many requests" }, ratelimit_remaining: 0 }), lines);
    await flush();
    S.settleBuildShadowSwap("P_429", { recorded: false });
    assert.match(lines.at(-1), /build quote http_429 \(Too many requests\)/);
    await run("P_AFTER_429", async () => { throw new Error("must not run"); }, lines);
    S.settleBuildShadowSwap("P_AFTER_429", { recorded: false });
    assert.match(lines.at(-1), /build quote skipped:rate_limit/);
    assert.equal(S._buildShadowStateForTests().skipNextForRate, false, "only one skip");

    // a 200 with remaining ≤ 2 also skips the next one
    lines.length = 0;
    await run("P_LOW", async () => ({ http_status: 200, body: { outAmount: "5000" }, ratelimit_remaining: 2 }), lines);
    await flush();
    assert.equal(S._buildShadowStateForTests().skipNextForRate, true);
    S._resetBuildShadowForTests();

    // throwing (sync and async) and garbage
    for (const [pos, fb, want] of [
      ["P_THROW", () => { throw new Error(`bad ${WALLET}`); }, /build quote error \(bad \w{4}…\w{4}\)/],
      ["P_REJ", async () => { throw new Error("ECONNRESET"); }, /build quote error \(ECONNRESET\)/],
      ["P_DEADLINE", async () => { const e = new Error("deadline"); e.code = "HTTP_DEADLINE"; e.name = "HttpDeadlineError"; throw e; }, /build quote timeout/],
      ["P_GARBAGE", async () => ({ http_status: 200, body: "<html>oops</html>" }), /build quote error \(answer is not a quote\)/],
      ["P_400", async () => ({ http_status: 400, body: { success: false, error: { issues: [{ path: ["taker"], message: "Required" }] } } }), /build quote http_400/],
    ]) {
      lines.length = 0;
      const o = await run(pos, fb, lines);
      assert.deepEqual(o, expected, pos);
      await flush();
      S.settleBuildShadowSwap(pos, { recorded: false });
      assert.match(lines.at(-1), want, pos);
      assert.ok(!lines.at(-1).includes(WALLET), "the wallet address is masked");
    }
  });
  await flush();
  assert.equal(unhandled.length, 0, String(unhandled[0]));
});

test("draining for shutdown → skipped, no request", async () => {
  S._resetBuildShadowForTests();
  await withMode("shadow", async () => {
    startDraining();
    try {
      const lines = [];
      let builds = 0;
      const f = fakeSwap();
      await swapBaseToSolWithRetry(MINT, "after close", {
        urgent: true, pair: "TKN-SOL", buildShadow: { position: "P_DRAIN" },
        deps: baseDeps({ swapToken: f.swapToken, buildShadow: { log: (c, m) => lines.push(m), fetchBuild: async () => { builds++; return {}; } } }),
      });
      S.settleBuildShadowSwap("P_DRAIN", { recorded: false });
      assert.equal(builds, 0);
      assert.match(lines.at(-1), /build quote skipped:draining/);
    } finally { _resetTxActivityForTests(); }
  });
});

test("real swapToken: attempt 1's /execute fails, attempt 2 sells → one /build request, after attempt 2's /execute; the record holds attempt 2's amounts", async () => {
  S._resetBuildShadowForTests();
  await withMode("shadow", async () => {
    let orders = 0, executes = 0;
    const seq = jupiter({
      order: () => { orders++; return Promise.resolve(res({ ...orderBody(), inAmount: orders === 1 ? "1000" : "900", outAmount: orders === 1 ? "5000" : "4500" })); },
      execute: () => { executes++; return Promise.resolve(executes === 1 ? res({ error: "x" }, 500) : res(execBody)); },
      build: () => Promise.resolve(res({ outAmount: "4510", routePlan: [{ swapInfo: { label: "Meteora DLMM" } }] }, 200, { "x-ratelimit-remaining": "40" })),
    });
    let balanceCalls = 0;
    const out = await swapBaseToSolWithRetry(MINT, "after close", {
      urgent: true, pair: "TKN-SOL", buildShadow: { position: "P_E2E" },
      deps: baseDeps({ getWalletBalances: async () => { balanceCalls++; return { tokens: [{ mint: MINT, balance: balanceCalls === 1 ? 0.001 : 0.0009, usd: 50, symbol: "TKN" }], sol_price: 100 }; } }),
    });
    assert.equal(out.swapped, true);
    await flush();
    assert.deepEqual(seq, ["order", "execute", "execute:settled", "order", "execute", "execute:settled", "build"], "no build after the failed attempt; one after the one that sold");
    // what the executor does next: record the swap outcome, then settle the shadow
    assert.equal(L.recordExitSwapOutcome("P_E2E", { sol_received: out.result.amount_out_landed / 1e9, sol_received_source: "tx_meta", fee_bps: out.result.fee_bps_applied, router: out.result.router }), true);
    S.settleBuildShadowSwap("P_E2E", { recorded: true, landed_out_raw: out.result.amount_out_landed });
    const b = L.getAllPerformance().find((r) => r.position === "P_E2E").exit_swap.build_shadow;
    assert.equal(b.attempt, 2);
    assert.equal(b.in_amount_raw, "900");
    assert.equal(b.order_out_raw, "4500");
    assert.equal(b.landed_out_raw, "4995");
    assert.equal(b.build_out_raw, "4510");
    assert.equal(b.status, "ok");
  });
});

// ─── the early path (efficiency S3, exitSwapEarly): the same after-close call, started inside the close ───

const SOL_ = WSOL;
const POOL = "FAKEpool11111111111111111111111111111111111";
const E = await import("../exit-swap-early.js");
const X = await import("../tools/executor.js");

/** A close_position tool: optional early start through on_close_landed, then the real recordPerformance. */
function earlyClose({ trace, position, perfThrows = false }) {
  const hint = {
    position, pool: POOL, pool_name: "FAKE-SOL", base_mint: MINT, exit_ref_price_sol: 0.001,
    expected_base_tokens: 1000, expected_base_source: "position_account", close_slot: 4242,
  };
  return async (args) => {
    trace.push("closeLanded");
    let started = false;
    const d = E.earlyExitSwapDecision({ exitSwapEarly: E.exitSwapEarlyEnabled(config.management), skipSwap: args.skip_swap === true, closeSlot: 4242, expectedBaseTokens: 1000, refPriceSol: 0.001 });
    if (d.early && typeof args.on_close_landed === "function") { args.on_close_landed({ ...hint }); started = true; trace.push("earlyStarted"); }
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
    if (perfThrows) { trace.push("recordPerformanceThrew"); return { success: false, error: "simulated: recordPerformance threw" }; }
    await L.recordPerformance({
      position, pool: POOL, pool_name: "FAKE-SOL", base_mint: MINT, strategy: "spot", amount_sol: 0.5,
      initial_value_usd: 0.5, final_value_usd: 0.505, fees_earned_usd: 0.001, minutes_held: 30, minutes_in_range: 30,
      close_reason: "Trailing TP: test", pnl_sol: 0.006, pnl_pct: 1.2, ...(started ? { exit_swap_early: true } : {}),
    });
    trace.push("recordPerformance");
    return {
      success: true, position, pool: POOL, pool_name: "FAKE-SOL", close_txs: ["CLOSETX"], txs: ["CLOSETX"],
      pnl_sol: 0.006, pnl_pct: 1.2, deployed_sol: 0.5, reason: args.reason, base_mint: MINT, asset_mints: [MINT, SOL_],
      exit_ref_price_sol: 0.001, expected_base_tokens: 1000, expected_base_source: "position_account", close_slot: 4242,
      ...(started ? { exit_swap_early: true } : {}),
    };
  };
}

/** The real swapBaseToSolWithRetry behind afterCloseSwapCall, with fake chain deps; every step traced. */
function tracedSwap({ trace, calls, builds }) {
  return async (mint, label, opts) => {
    calls.push({ mint, label, opts: { ...opts } });
    let sold = false;
    const deps = {
      readWalletMintBalance: async () => ({ balance: sold ? 0 : 1000, slot: 5000 }),
      getWalletBalances: async () => ({ sol_price: 150, tokens: sold ? [] : [{ mint, symbol: "FAKE", balance: 1000, usd: 30 }] }),
      getSwapQuote: async () => ({ out_amount: 200_000_000 }),
      swapToken: async (a) => {
        trace.push("order"); trace.push("execute:ok");
        sold = true;
        if (typeof a.after_execute === "function") a.after_execute({ input_mint: mint, output_mint: WSOL, in_amount_raw: "1000000", order_out_raw: "200000000", router: "metis", fee_bps: 10, taker: WALLET, executed_at: Date.now() });
        return { success: true, tx: "SWAPTX", amount_out: 200_000_000, amount_out_landed: 199_800_000, amount_out_source: "tx_meta", gas_cost_sol: 0.00001, fee_bps_applied: 10, router: "metis" };
      },
      sleep: async () => {},
      sendHTML: async () => {},
      now: () => Date.now(),
      buildShadow: { fetchBuild: async (q) => { trace.push("build"); builds.push(q); return { http_status: 200, body: { outAmount: "200400000" } }; } },
    };
    return X.swapBaseToSolWithRetry(mint, label, { ...opts, deps });
  };
}

async function runEarly({ early, shadow, perfThrows = false }) {
  const trace = [], calls = [], builds = [];
  const position = `J1pos${Date.now()}${Math.random().toString(36).slice(2, 8)}`.padEnd(44, "1").slice(0, 44);
  const prevEarly = config.management.exitSwapEarly;
  const prevShadow = config.management.jupiterBuildShadowMode;
  config.management.exitSwapEarly = early;
  config.management.jupiterBuildShadowMode = shadow;
  const restoreTool = X._setToolForTests("close_position", earlyClose({ trace, position, perfThrows }));
  const restoreSwap = X._setAfterCloseSwapForTests(tracedSwap({ trace, calls, builds }));
  try {
    const result = await X.executeTool("close_position", { position_address: position, reason: "Trailing TP: test" });
    await flush();
    return { result, trace, calls, builds, position };
  } finally {
    restoreTool(); restoreSwap();
    config.management.exitSwapEarly = prevEarly;
    config.management.jupiterBuildShadowMode = prevShadow;
  }
}

test("early path (exitSwapEarly on) + shadow: one build request, after the early swap's /execute succeeded; amended after recordExitSwapOutcome", async () => {
  S._resetBuildShadowForTests();
  const r = await runEarly({ early: true, shadow: "shadow" });
  assert.equal(r.result.success, true);
  assert.equal(r.result.exit_swap_early, true);
  assert.deepEqual(r.trace, ["closeLanded", "earlyStarted", "order", "execute:ok", "build", "recordPerformance"], "early swap before the record; the build request follows its successful /execute");
  assert.equal(r.builds.length, 1);
  assert.deepEqual(r.calls[0].opts.buildShadow, { position: r.position }, "afterCloseSwapCall passes it on the early path");
  const rec = L.getAllPerformance().find((x) => x.position === r.position);
  assert.equal(rec.exit_swap.fee_bps, 10);
  assert.equal(rec.exit_swap.router, "metis");
  assert.equal(rec.exit_swap.build_shadow.status, "ok");
  assert.equal(rec.exit_swap.build_shadow.attempt, 1);
  assert.equal(rec.exit_swap.build_shadow.landed_out_raw, "199800000");
  assert.equal(rec.exit_swap.build_shadow.build_out_raw, "200400000");
  assert.equal(rec.exit_swap.build_shadow.diff_bps_vs_order, 20);
  assert.deepEqual(S._buildShadowStateForTests().pending, []);
});

test("late path (exitSwapEarly off) + shadow: the same single build request; the record is amended", async () => {
  S._resetBuildShadowForTests();
  const r = await runEarly({ early: false, shadow: "shadow" });
  assert.deepEqual(r.trace, ["closeLanded", "recordPerformance", "order", "execute:ok", "build"]);
  assert.equal(r.builds.length, 1);
  assert.equal(L.getAllPerformance().find((x) => x.position === r.position).exit_swap.build_shadow.status, "ok");
});

test("early swap started, then the close FAILED: no amendment, no throw, the pending entry is dropped (logged only)", async () => {
  S._resetBuildShadowForTests();
  const r = await runEarly({ early: true, shadow: "shadow", perfThrows: true });
  assert.equal(r.result.success, false);
  assert.equal(r.result.exit_swap_early, true);
  assert.equal(r.builds.length, 1);
  assert.equal(L.getAllPerformance().find((x) => x.position === r.position), undefined, "no record exists");
  assert.deepEqual(S._buildShadowStateForTests().pending, [], "dropped, not left for the 15-min sweep");
  await flush();
  assert.equal(unhandled.length, 0, String(unhandled[0]));
});

test("both keys off: request order identical to S3's key-off path, swap options without buildShadow, no build request", async () => {
  S._resetBuildShadowForTests();
  const r = await runEarly({ early: false, shadow: "off" });
  assert.deepEqual(r.trace, ["closeLanded", "recordPerformance", "order", "execute:ok"]);
  assert.equal(r.builds.length, 0);
  assert.deepEqual(r.calls[0].opts, { urgent: false, expectedTokens: 1000, expectedSource: "position_account", minContextSlot: 4242, refPriceSol: 0.001, checkRemainder: true, pair: "FAKE-SOL" });
  const es = L.getAllPerformance().find((x) => x.position === r.position).exit_swap;
  assert.equal(es.build_shadow, undefined);
  assert.equal(es.fee_bps, 10, "the always-on fields");
  assert.equal(es.router, "metis");
  // early key on, shadow off: same options as S3's early path (no buildShadow key)
  const e = await runEarly({ early: true, shadow: "off" });
  assert.deepEqual(e.calls[0].opts, r.calls[0].opts);
  assert.equal(e.builds.length, 0);
});

// ─── the record: fee_bps / router in every mode, build_shadow amended once ─────

const byPos = (p) => L.getAllPerformance().find((r) => r.position === p);

test("exit_swap: fee_bps and router added when the swap carried them; otherwise the parent's shape exactly", () => {
  const args = { sol_received: 0.5, sol_received_source: "tx_meta", sol_received_quoted: 0.5005, gas_sol: 0.000005, market_usd: 51, value_usd: 50, tokens_swapped: 1000, ref_price_sol: 0.00051 };
  const parent = L.applyExitSwapOutcome({ pnl_sol: 0.01, pnl_usd: 1 }, args).exit_swap;
  assert.deepEqual(parent, { sol_received: 0.5, sol_received_source: "tx_meta", sol_received_quoted: 0.5005, gas_sol: 0.000005, market_usd: 51, value_usd: 50, slippage_usd: 1, slippage_basis: "pool" });
  const now = L.applyExitSwapOutcome({ pnl_sol: 0.01, pnl_usd: 1 }, { ...args, fee_bps: 10, router: "dflow" }).exit_swap;
  assert.deepEqual(now, { ...parent, fee_bps: 10, router: "dflow" });
  const zero = L.applyExitSwapOutcome({ pnl_sol: 0.01 }, { ...args, fee_bps: 0, router: "metis" }).exit_swap;
  assert.equal(zero.fee_bps, 0, "a 0 bps fee is kept");
});

test("late amendment: write-once, idempotent, needs exit_swap; quote before or after the swap record", async () => {
  // amendExitSwapBuildShadow itself
  assert.equal(L.amendExitSwapBuildShadow("P_ONCE", { status: "ok" }), false, "no exit_swap yet");
  assert.equal(L.recordExitSwapOutcome("P_ONCE", { sol_received: 0.5, gas_sol: 0.000005, fee_bps: 10, router: "okx" }), true);
  assert.equal(byPos("P_ONCE").exit_swap.fee_bps, 10);
  assert.equal(byPos("P_ONCE").exit_swap.router, "okx");
  assert.equal(L.amendExitSwapBuildShadow("P_ONCE", { status: "ok", build_out_raw: "1" }), true);
  assert.equal(L.amendExitSwapBuildShadow("P_ONCE", { status: "ok", build_out_raw: "2" }), false, "write-once");
  assert.equal(byPos("P_ONCE").exit_swap.build_shadow.build_out_raw, "1");
  assert.equal(L.amendExitSwapBuildShadow("P_NONE", { status: "ok" }), false, "no record");
  assert.equal(L.amendExitSwapBuildShadow("P_ONCE", null), false);

  await withMode("shadow", async () => {
    const swapThenRecord = async (position, fetchBuild) => {
      const f = fakeSwap();
      await swapBaseToSolWithRetry(MINT, "after close", {
        urgent: true, pair: "TKN-SOL", buildShadow: { position },
        deps: baseDeps({ swapToken: f.swapToken, buildShadow: { fetchBuild, amend: L.amendExitSwapBuildShadow } }),
      });
    };
    // (a) the quote settles BEFORE the swap record: held in memory, applied at the settle
    S._resetBuildShadowForTests();
    await swapThenRecord("P_EARLY", async () => ({ http_status: 200, body: { outAmount: "5010" } }));
    await flush();
    assert.equal(byPos("P_EARLY").exit_swap, undefined, "nothing written before the swap record");
    assert.deepEqual(S._buildShadowStateForTests().pending, ["P_EARLY"]);
    L.recordExitSwapOutcome("P_EARLY", { sol_received: 0.000004995, sol_received_source: "tx_meta", fee_bps: 10, router: "dflow" });
    S.settleBuildShadowSwap("P_EARLY", { recorded: true, landed_out_raw: 4995 });
    const e = byPos("P_EARLY").exit_swap.build_shadow;
    assert.equal(e.status, "ok");
    assert.equal(e.build_out_raw, "5010");
    assert.equal(e.order_out_raw, "5000");
    assert.equal(e.landed_out_raw, "4995");
    assert.equal(e.diff_bps_vs_order, 20);
    assert.equal(e.diff_bps_vs_landed, 30);
    assert.ok(Number.isFinite(e.gap_ms));
    assert.deepEqual(S._buildShadowStateForTests().pending, []);
    // a repeated settle is a no-op
    assert.equal(S.settleBuildShadowSwap("P_EARLY", { recorded: true, landed_out_raw: 1 }), false);
    assert.equal(byPos("P_EARLY").exit_swap.build_shadow.landed_out_raw, "4995");

    // (b) the quote settles AFTER the swap record
    S._resetBuildShadowForTests();
    let release;
    await swapThenRecord("P_LATE", () => new Promise((r) => { release = r; }));
    L.recordExitSwapOutcome("P_LATE", { sol_received: 0.000004995, sol_received_source: "tx_meta", fee_bps: 10, router: "dflow" });
    S.settleBuildShadowSwap("P_LATE", { recorded: true, landed_out_raw: 4995 });
    assert.equal(byPos("P_LATE").exit_swap.build_shadow, undefined, "waits for the quote");
    release({ http_status: 200, body: { outAmount: "4990" } });
    await flush();
    assert.equal(byPos("P_LATE").exit_swap.build_shadow.diff_bps_vs_order, -20);
    assert.equal(byPos("P_LATE").exit_swap.fee_bps, 10);

    // (c) not recorded (swap failed): logged only, no field
    S._resetBuildShadowForTests();
    await swapThenRecord("P_REC", async () => ({ http_status: 200, body: { outAmount: "5000" } }));
    await flush();
    S.settleBuildShadowSwap("P_REC", { recorded: false });
    assert.equal(byPos("P_REC").exit_swap, undefined);
  });
});

test("bounded memory: at most 20 pending entries; a stale one is dropped after 15 min", async () => {
  S._resetBuildShadowForTests();
  const lines = [];
  let t = 1_000_000;
  const deps = { now: () => t, isDraining: () => false, log: (c, m) => lines.push(m), fetchBuild: async () => ({ http_status: 200, body: { outAmount: "1" } }) };
  for (let i = 0; i < 25; i++) {
    const c = S.createBuildShadowChain({ position: `P${i}`, pair: "X", deps });
    c.afterExecute({ input_mint: MINT, output_mint: WSOL, in_amount_raw: "1", order_out_raw: "1", taker: WALLET, executed_at: t });
    await flush();
  }
  assert.equal(S._buildShadowStateForTests().pending.length, 20);
  assert.equal(lines.filter((l) => /more than 20 pending/.test(l)).length, 5);
  t += S.BUILD_SHADOW_ENTRY_TTL_MS + 1;
  S.createBuildShadowChain({ position: "PNEW", pair: "X", deps }).afterExecute({ input_mint: MINT, output_mint: WSOL, in_amount_raw: "1", order_out_raw: "1", taker: WALLET, executed_at: t });
  await flush();
  assert.deepEqual(S._buildShadowStateForTests().pending, ["PNEW"]);
  assert.equal(lines.filter((l) => /dropped after 15 min/.test(l)).length, 20);
  // the chain latches: a second afterExecute does nothing
  const c = S.createBuildShadowChain({ position: "PLATCH", pair: "X", deps });
  let n = 0;
  const d2 = { ...deps, fetchBuild: async () => { n++; return { http_status: 200, body: { outAmount: "1" } }; } };
  const c2 = S.createBuildShadowChain({ position: "PLATCH2", pair: "X", deps: d2 });
  c2.afterExecute({ input_mint: MINT, output_mint: WSOL, in_amount_raw: "1", taker: WALLET });
  await flush();
  c2.afterExecute({ input_mint: MINT, output_mint: WSOL, in_amount_raw: "1", taker: WALLET });
  await flush();
  assert.equal(n, 1);
  assert.equal(c.fired, false);
});

test("stale entries: swept at settle time and by the slow unref'd timer, without waiting for the next quote", async () => {
  S._resetBuildShadowForTests();
  const lines = [];
  let t = 5_000_000;
  const deps = { now: () => t, isDraining: () => false, log: (c, m) => lines.push(m), fetchBuild: async () => ({ http_status: 200, body: { outAmount: "1" } }) };
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    S.createBuildShadowChain({ position: "PSTALE", pair: "X", deps }).afterExecute({ input_mint: MINT, output_mint: WSOL, in_amount_raw: "1", order_out_raw: "1", taker: WALLET, executed_at: t });
    await flush();
    assert.deepEqual(S._buildShadowStateForTests().pending, ["PSTALE"]);
    t += S.BUILD_SHADOW_ENTRY_TTL_MS + 1;
    mock.timers.tick(S.BUILD_SHADOW_SWEEP_MS);
    await flush();
    assert.deepEqual(S._buildShadowStateForTests().pending, [], "the timer dropped it");
    assert.ok(lines.some((l) => /PSTALE|X: entry dropped after 15 min/.test(l)));
  } finally { mock.timers.reset(); }
  // settle-time sweep: a stale entry is dropped when another chain settles
  S._resetBuildShadowForTests();
  t = 9_000_000;
  S.createBuildShadowChain({ position: "OLD", pair: "OLD", deps }).afterExecute({ input_mint: MINT, output_mint: WSOL, in_amount_raw: "1", taker: WALLET, executed_at: t });
  await flush();
  t += 60_000;
  S.createBuildShadowChain({ position: "NEW", pair: "NEW", deps }).afterExecute({ input_mint: MINT, output_mint: WSOL, in_amount_raw: "1", taker: WALLET, executed_at: t });
  await flush();
  assert.deepEqual(S._buildShadowStateForTests().pending, ["OLD", "NEW"]);
  t += S.BUILD_SHADOW_ENTRY_TTL_MS - 30_000; // OLD is now stale, NEW is not
  S.settleBuildShadowSwap("NEW", { recorded: false });
  assert.deepEqual(S._buildShadowStateForTests().pending, [], "OLD swept at NEW's settle; NEW finalized");
  assert.ok(lines.some((l) => /OLD: entry dropped after 15 min/.test(l)));
  S._resetBuildShadowForTests();
});

test("no rule module reads build_shadow (record-only field)", () => {
  const root = new URL("..", import.meta.url).pathname;
  const allowed = new Set(["jupiter-build-shadow.js", "lessons.js"]);
  const hits = [];
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (["node_modules", ".git", "test", "docs", ".experiments", ".claude"].includes(ent.name)) continue;
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (ent.name.endsWith(".js") && fs.readFileSync(p, "utf8").includes("build_shadow")) hits.push(path.relative(root, p));
    }
  };
  walk(root);
  assert.deepEqual(hits.filter((h) => !allowed.has(h)), []);
});

test("not an update_config key (operator only)", () => {
  const src = fs.readFileSync(new URL("../tools/executor.js", import.meta.url), "utf8");
  assert.ok(!/jupiterBuildShadowMode:\s*\[/.test(src));
});
