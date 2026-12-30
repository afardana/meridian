// The dashboard's latency figures (operator, 2026-12-30): service-latency.js and each place that measures.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";

if (!process.env.MERIDIAN_DATA_DIR) throw new Error("run through scripts/run-tests.js (MERIDIAN_DATA_DIR is not set)");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// A model endpoint; the question names the delay and whether it fails: "[gw 200 fail] [last 100]".
const serve = (kind) => new Promise((resolve) => {
  const s = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", async () => {
      const m = new RegExp(`\\[${kind} (\\d+)( fail)?( empty)?\\]`).exec(raw);
      await sleep(Number(m?.[1] ?? 0));
      res.writeHead(m?.[2] ? 400 : 200, { "content-type": "application/json" });
      res.end(JSON.stringify(m?.[2] ? { error: { message: "no" } } : { choices: [{ message: { role: "assistant", content: m?.[3] ? "" : "fine" }, finish_reason: "stop" }], usage: {} }));
    });
  }).listen(0, "127.0.0.1", () => resolve(s));
});
const [gw, last] = [await serve("gw"), await serve("last")];
after(() => { gw.closeAllConnections(); last.closeAllConnections(); gw.close(); last.close(); setTimeout(() => process.exit(process.exitCode ?? 0), 200).unref(); });
// A fake Claude, so that no test can reach a real one on PATH: it answers when the question says so.
const claude = path.join(process.env.MERIDIAN_DATA_DIR, "claude");
fs.writeFileSync(claude, `#!/bin/sh\nif [ -f "${claude}.ok" ]; then echo '{"type":"result","is_error":false,"result":"{\\"type\\":\\"respond\\",\\"content\\":\\"fine\\"}"}'; else echo failing >&2; exit 1; fi\n`, { mode: 0o755 });
Object.assign(process.env, {
  LLM_BASE_URL: `http://127.0.0.1:${last.address().port}/v1`, LLM_API_KEY: "k", OPENROUTER_API_KEY: "k",
  LLM_FALLBACK_BASE_URL: `http://127.0.0.1:${gw.address().port}/v1`, LLM_FALLBACK_API_KEY: "k",
  TELEGRAM_BOT_TOKEN: "1:x", TELEGRAM_CHAT_ID: "5", PERSIST_BACKEND: "json", CLAUDE_CLI_PATH: claude, PATH: "/usr/bin:/bin",
});
fs.writeFileSync(path.join(process.env.MERIDIAN_DATA_DIR, "user-config.json"), JSON.stringify({ gatewayModel: "secret-vendor-model-9" }));

const L = await import("../service-latency.js");
const { fetchWithDeadline } = await import("../http-deadline.js");
const { registerRpcConnection } = await import("../tools/rpc.js");
const S = await import("../llm-status.js");
S.setLlmStatusNotifier(async () => {});
const T = await import("../telegram.js");
const { agentLoop, singleCompletion } = await import("../agent.js");
const { publishDashboardReport } = await import("../report.js");

const IDS = ["helius", "jupiter", "meteora", "llm", "candles", "telegram"];
const of = (id, now) => L.serviceLatencyField(now).services.find((s) => s.id === id);
const counts = (id) => { const { n, errors, timeouts } = of(id); return [n, errors, timeouts]; };
beforeEach(() => L._resetServiceLatencyForTests());

test("nothing measured yet, as after a restart: every service, in order, with nulls", () => {
  const f = L.serviceLatencyField(Date.UTC(2026, 11, 30, 8));
  assert.deepEqual([f.at, f.window_min], ["2026-12-30T08:00:00.000Z", 60]);
  assert.deepEqual(Object.keys(f), ["at", "window_min", "services"]);
  assert.deepEqual(f.services.map((s) => [s.id, s.label]), [["helius", "Helius RPC"], ["jupiter", "Jupiter"], ["meteora", "Meteora"], ["llm", "LLM"], ["candles", "GeckoTerminal"], ["telegram", "Telegram"]]);
  const empty = { n: 0, p50_ms: null, p95_ms: null, last_ms: null, last_at: null, errors: 0, timeouts: 0 };
  for (const { id, label, ...rest } of f.services) assert.deepEqual(rest, id === "llm" ? { ...empty, provider: null } : empty, label);
});

test("percentiles and the last answer come from answers only; integer ms; an hour later nothing is left", async (t) => {
  let ms = 0;
  t.mock.method(performance, "now", () => ms);
  const run = (d, outcome) => { const end = L.startServiceRequest("jupiter"); ms += d; end(outcome); };
  for (let i = 1; i <= 100; i++) run(i + 0.4, "answer");
  run(9000, "error"); run(5000, "timeout");
  const s = of("jupiter");
  assert.deepEqual([s.n, s.p50_ms, s.p95_ms, s.last_ms, s.errors, s.timeouts], [102, 50, 95, 100, 1, 1]);
  assert.equal(new Date(s.last_at).toISOString(), s.last_at);
  assert.equal(of("jupiter", Date.now() + 59 * 60_000).n, 102);
  assert.equal(of("jupiter", Date.now() + 61 * 60_000).n, 0);
});

test("only failures: counted, no figures", () => {
  L.startServiceRequest("candles")("error");
  const { n, p50_ms, last_ms, last_at, errors } = of("candles");
  assert.deepEqual([n, p50_ms, last_ms, last_at, errors], [1, null, null, null, 1]);
});

test("the ring is capped and keeps the newest", () => {
  for (let i = 0; i < L.RING_MAX + 5; i++) L.startServiceRequest("helius")(i < 5 ? "error" : "answer");
  assert.deepEqual(counts("helius"), [L.RING_MAX, 0, 0]);
});

test("junk records nothing and never throws", () => {
  for (const id of [null, undefined, "nope", {}, "__proto__"]) L.startServiceRequest(id)("answer");
  const end = L.startServiceRequest("meteora");
  for (const o of [null, undefined, "x", 5]) end(o);
  assert.equal(of("meteora").n, 0);
  for (const u of [null, undefined, "", "x", {}, 5, "https://evil-jup.ag.example/x", "https://notjup.ag"]) assert.equal(L.serviceOfUrl(u), null, String(u));
  assert.deepEqual(["https://api.jup.ag/a", new URL("https://datapi.jup.ag/b"), { url: "https://dlmm.datapi.meteora.ag" }, "https://api.geckoterminal.com/c"].map(L.serviceOfUrl), ["jupiter", "jupiter", "meteora", "candles"]);
  for (const e of [null, undefined, "x", {}, { get message() { throw new Error("x"); } }]) assert.equal(L.failureOf(e), "error");
});

test("requests beside each other keep their own times", async () => {
  await Promise.all([80, 5, 40].map(async (d) => { const end = L.startServiceRequest("meteora"); await sleep(d); end("answer"); }));
  const s = of("meteora");
  assert.equal(s.n, 3);
  assert.ok(s.p50_ms >= 38 && s.p50_ms < s.p95_ms, JSON.stringify(s));
  assert.equal(s.last_ms, s.p95_ms, "the slowest one ended last");
});

test("fetchWithDeadline: by host; status, network, deadline, body deadline; a caller's own abort is not counted", async () => {
  const url = "https://api.jup.ag/x?key=1";
  const go = (fetchImpl, o = {}, init = {}) => fetchWithDeadline(url, init, { timeoutMs: 30, label: "t", fetchImpl, ...o });
  await go(async () => new Response("{}"));
  assert.deepEqual(counts("jupiter"), [1, 0, 0]);
  await go(async () => new Response("no", { status: 429 }));
  await go(async () => { throw new Error("ECONNRESET"); }).catch(() => {});
  assert.deepEqual(counts("jupiter"), [3, 2, 0]);
  await go(() => new Promise(() => {})).catch(() => {});
  assert.deepEqual(counts("jupiter"), [4, 2, 1]);
  const slow = await go(async () => ({ status: 200, ok: true, json: () => new Promise(() => {}) }));
  await slow.json().catch(() => {});
  await sleep(1);
  assert.deepEqual(counts("jupiter"), [5, 2, 2], "one request, corrected");
  const ctl = new AbortController();
  const p = go(() => new Promise(() => {}), {}, { signal: ctl.signal }).catch(() => {});
  ctl.abort(); await p;
  assert.equal(of("jupiter").n, 5);
  await fetchWithDeadline("https://example.com", {}, { timeoutMs: 30, fetchImpl: async () => new Response("") });
  assert.equal(L.serviceLatencyField().services.reduce((s, x) => s + x.n, 0), 5);
});

test("observeFetch hands back the very promise, a rejection included", async () => {
  const ok = Promise.resolve({ status: 200 });
  assert.equal(L.observeFetch("https://api.geckoterminal.com", ok), ok);
  await assert.rejects(L.observeFetch("https://api.geckoterminal.com", Promise.reject(Object.assign(new Error("x"), { name: "TimeoutError" }))), /x/);
  assert.equal(L.observeFetch("https://api.geckoterminal.com", 5), 5);
  await sleep(1);
  assert.deepEqual(counts("candles"), [3, 0, 1]);
});

test("Helius: standard endpoints only; an answer about the request is an answer; the result and the error pass through", async () => {
  const make = (url, pool, answer, source = "t") => registerRpcConnection({ _rpcRequest: async () => { const a = answer(); if (a instanceof Error) throw a; return a; } }, { url, pool, source });
  const H = "https://mainnet.helius-rpc.com/?api-key=x";
  const res = { result: 1 };
  assert.equal(await make(H, "standard", () => res)._rpcRequest("getSlot", []), res);
  await make(H, "indexed", () => res)._rpcRequest("getProgramAccountsV2", []);
  await make("https://api.mainnet-beta.solana.com", "standard", () => res)._rpcRequest("getSlot", []);
  await make(null, "standard", () => res)._rpcRequest("getSlot", []);
  assert.deepEqual(counts("helius"), [1, 0, 0]);
  await make(H, "standard", () => ({ error: { code: -32016 } }))._rpcRequest("getSlot", []);
  assert.deepEqual(counts("helius"), [2, 0, 0]);
  await make(H, "standard", () => ({ error: { code: -32603 } }))._rpcRequest("getSlot", []);
  const boom = new Error("429 Too Many Requests");
  await assert.rejects(make(H, "standard", () => boom)._rpcRequest("getSlot", []), (e) => e === boom);
  assert.deepEqual(counts("helius"), [4, 2, 0]);
});

test("Helius: an answer after the pool stopped waiting is a timeout there, an answer elsewhere", async (t) => {
  let ms = 0;
  t.mock.method(performance, "now", () => ms);
  for (const source of ["rpc-pool", "dlmm"]) {
    const c = registerRpcConnection({ _rpcRequest: async () => { ms += 16_000; return { result: 1 }; } }, { url: "https://x.helius-rpc.com", pool: "standard", source });
    await c._rpcRequest("getSlot", []);
  }
  assert.deepEqual(counts("helius"), [2, 0, 1]);
});

test("Telegram: sends and edits, each attempt; typing and button answers are not counted", async (t) => {
  const seen = [];
  let reply = () => new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }));
  t.mock.method(globalThis, "fetch", async (url) => { seen.push(String(url).split("/").pop()); return reply(); });
  await T.sendMessage("a");
  await T.editMessage("b", 1);
  await T.answerCallbackQuery("1", "x");
  assert.ok(seen.includes("answerCallbackQuery"));
  assert.deepEqual(counts("telegram"), [2, 0, 0]);
  reply = () => new Response("Bad Request: message is not modified", { status: 400 });
  await T.editMessage("b", 1);
  reply = () => new Response("Bad Request: chat not found", { status: 400 });
  await T.sendMessage("c");
  assert.deepEqual(counts("telegram"), [4, 1, 0]);
});

const loop = (goal) => agentLoop(goal, 4, [], "MANAGER", "gateway/default", 200, { context: false }).catch((e) => e);
const llm = () => { const { n, errors, timeouts, last_ms, provider } = of("llm"); return { c: [n, errors, timeouts], last_ms, provider }; };

test("LLM: one entry per step, failed providers and their time included; who answered", async () => {
  await loop("hold? [gw 100]");
  let r = llm();
  assert.deepEqual([r.c, r.provider], [[1, 0, 0], "gateway"]);
  await loop("hold? [gw 150 fail] [last 150]");
  r = llm();
  assert.deepEqual([r.c, r.provider], [[2, 0, 0], "last_resort"]);
  assert.ok(r.last_ms >= 290, String(r.last_ms));
  fs.writeFileSync(`${claude}.ok`, "");
  await loop("hold? [gw 10 fail]");
  fs.unlinkSync(`${claude}.ok`);
  assert.deepEqual([llm().c, llm().provider], [[3, 0, 0], "claude"]);
  assert.ok((await loop("hold? [gw 10 fail] [last 10 fail]")) instanceof Error);
  assert.deepEqual(llm().c, [4, 1, 0]);
  assert.equal(llm().provider, "claude", "of the last answer");
});

test("LLM: loops beside each other and the single question; the result is as before", async () => {
  const ask = (user, signal) => singleCompletion({ role: "MANAGER", model: "gateway/default", system: "s", user, timeoutMs: 8000, signal }).catch((e) => e);
  const [, , one] = await Promise.all([loop("hold? [gw 300]"), loop("hold? [gw 20]"), ask("[gw 100]")]);
  assert.deepEqual(one, { text: "fine", model: "gateway/default" });
  assert.deepEqual(llm().c, [3, 0, 0]);
  assert.ok(llm().last_ms >= 295);
  await ask("[gw 5 fail] [last 5 fail]");
  assert.deepEqual(llm().c, [4, 1, 0]);
  const ctl = new AbortController();
  const p = ask("[gw 300]", ctl.signal);
  setTimeout(() => ctl.abort(), 20);
  await p;
  assert.deepEqual(llm().c, [4, 1, 0], "stopped by its caller");
});

test("the report carries it; no model text is built from the report or from these figures", () => {
  L.startServiceRequest("meteora")("answer");
  publishDashboardReport({ positions: [] });
  const doc = JSON.parse(fs.readFileSync(path.join(process.env.MERIDIAN_DATA_DIR, "dashboard-report.json"), "utf8"));
  assert.deepEqual(doc.service_latency.services.map((s) => s.id), IDS);
  assert.equal(doc.service_latency.services[2].n, 1);
  const root = new URL("../", import.meta.url);
  const files = ["", "tools/", "db/"].flatMap((d) => fs.readdirSync(new URL(d || ".", root)).filter((f) => f.endsWith(".js")).map((f) => d + f));
  const using = (re) => files.filter((f) => re.test(fs.readFileSync(new URL(f, root), "utf8"))).sort();
  assert.deepEqual(using(/serviceLatencyField|service_latency/), ["report.js", "service-latency.js"]);
  assert.deepEqual(using(/makeDocStore\("dashboard-report"/), ["report.js"]);
  assert.deepEqual(using(/from "(\.\.?\/)+report\.js"|import\("(\.\.?\/)+report\.js"\)/), ["index.js"]);
});

test("a fault while a request is booked never reaches the request", () => {
  const end = L.startServiceRequest("helius"), now = Date.now;
  Date.now = () => { throw new Error("broken clock"); };
  try { assert.doesNotThrow(() => end("answer")); } finally { Date.now = now; }
  assert.doesNotThrow(() => L.startServiceRequest("helius")("answer", null));
});
