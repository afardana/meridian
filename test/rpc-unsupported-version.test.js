// 2026-11-30: "Transaction version (1) is not supported by the requesting client" (-32015) is the
// node answering the version the caller asked for — every endpoint gives it. The failover pool
// used to try every endpoint, log an [RPC_FAILOVER] line per endpoint and count it toward the
// circuit breaker. Now it is rethrown at once, untouched by endpoint health.
import test from "node:test";
import assert from "node:assert/strict";

process.env.OPENAI_API_KEY = "mock-key";
process.env.OPENROUTER_API_KEY = "mock-key";
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";

const { callRpcWithConnection, rawRpcRequest, resetConnectionPools, getRpcHealthReport } = await import("../tools/rpc.js");

function withPool(fn) {
  return async () => {
    const saved = { RPC_URL: process.env.RPC_URL, HELIUS_API_KEYS: process.env.HELIUS_API_KEYS };
    try {
      process.env.RPC_URL = "https://mainnet.helius-rpc.com/?api-key=helius_key_a111";
      process.env.HELIUS_API_KEYS = "helius_key_b222";
      resetConnectionPools();
      await fn();
    } finally {
      for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
      resetConnectionPools();
    }
  };
}

function versionError() {
  const e = new Error('failed to get transaction: Transaction version (1) is not supported by the requesting client. Please try the request again with the following configuration parameter: "maxSupportedTransactionVersion": 1');
  e.code = -32015;
  return e;
}

function captureLogs() {
  const lines = [];
  const orig = console.error;
  console.error = (...a) => { lines.push(a.join(" ")); };
  return { lines, restore: () => { console.error = orig; } };
}

test("a version refusal is thrown at once: one endpoint asked, no error counted, no failover line", withPool(async () => {
  let calls = 0;
  const logs = captureLogs();
  try {
    for (let i = 0; i < 8; i++) {
      await assert.rejects(
        callRpcWithConnection(async () => { calls++; throw versionError(); }, { method: "getTransaction" }),
        (e) => e.code === -32015 && /Transaction version \(1\)/.test(e.message),
      );
    }
  } finally { logs.restore(); }
  assert.equal(calls, 8, "one attempt per call, never the next endpoint");
  for (const n of getRpcHealthReport().filter((r) => r.pool === "standard")) {
    assert.equal(n.totalErrors, 0, n.url);
    assert.equal(n.consecutiveErrors, 0, n.url);
    assert.equal(n.circuitOpen, false, n.url);
  }
  assert.ok(!logs.lines.some((l) => l.includes("[RPC_FAILOVER]")));
  // The endpoints still answer normally afterwards.
  const { result } = await callRpcWithConnection(async () => "ok", { method: "getTransaction" });
  assert.equal(result, "ok");
}));

test("the raw request path (rawRpcRequest) carries rpcCode and is rethrown the same way", withPool(async () => {
  let calls = 0;
  const fake = { _rpcRequest: async () => { calls++; return { error: { code: -32015, message: "Transaction version (1) is not supported by the requesting client." } }; } };
  await assert.rejects(rawRpcRequest(fake, "getTransaction", ["x", {}]), (e) => e.rpcCode === -32015 && e.message === "getTransaction (-32015): Transaction version (1) is not supported by the requesting client.");
  await assert.rejects(callRpcWithConnection(() => rawRpcRequest(fake, "getTransaction", ["x", {}]), { method: "getTransaction" }), (e) => e.rpcCode === -32015);
  assert.equal(calls, 2, "one request each, no failover");
  assert.equal(await rawRpcRequest({ _rpcRequest: async () => ({ result: 42 }) }, "getSlot"), 42);
  assert.equal(getRpcHealthReport().filter((r) => r.pool === "standard").reduce((s, r) => s + r.totalErrors, 0), 0);
}));

test("any other error still fails over to the next endpoint and counts as before", withPool(async () => {
  let calls = 0;
  const res = await callRpcWithConnection(async (c) => {
    calls++;
    if (calls === 1) throw new Error("fetch failed");
    return "second";
  }, { method: "getTransaction" });
  assert.equal(res.result, "second");
  assert.equal(calls, 2);
  const errs = getRpcHealthReport().filter((r) => r.pool === "standard").reduce((s, r) => s + r.totalErrors, 0);
  assert.equal(errs, 1);
}));
