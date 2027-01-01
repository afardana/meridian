// A pool search whose requests failed is reported as failed, never as an empty market (2027-01-01).
process.env.OPENAI_API_KEY = "mock-key";
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";
process.env.RPC_URL = "http://127.0.0.1:9";
delete process.env.TELEGRAM_BOT_TOKEN;

import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const { config } = await import("../config.js");
const S = await import("../tools/screening.js");
const { buildCycle } = await import("../screening-cycles.js");
const { createCandidateShare } = await import("../candidate-share.js");

const row = { pool_address: "P".repeat(43), name: "AAA-SOL", pool_type: "dlmm", tvl: 2e5, active_tvl: 2e5, volume: 1e5, fee_active_tvl_ratio: 1, volatility: 2, dlmm_params: { bin_step: 100 },
  token_x: { address: "M".repeat(43), symbol: "AAA" }, token_y: { address: "So11111111111111111111111111111111111111112", symbol: "SOL" } };
const list = (data) => ({ ok: true, status: 200, statusText: "OK", headers: new Headers(), json: async () => ({ data }) });
const http500 = { ok: false, status: 500, statusText: "Server Error", headers: new Headers(), json: async () => ({}) };
let main, top24; // answers by category for the main search, and for the 24h Top Performers list
const realFetch = globalThis.fetch;
globalThis.fetch = async (url) => {
  const u = new URL(String(url));
  const q = u.searchParams;
  const answer = q.get("timeframe") === "24h" && q.get("category") === "top" ? top24
    : q.get("category") ? main[q.get("category")] : list([row]); // no category: the re-read at the screening window
  if (answer instanceof Error) throw answer;
  return answer;
};
const orig = { log: console.log, error: console.error };
console.log = console.error = () => {};
after(() => { globalThis.fetch = realFetch; Object.assign(console, orig); });
beforeEach(() => {
  Object.assign(config.screening, { category: "trending", timeframe: "1h", topPerformersEnabled: true, topPerformersWindows: ["24h"], rankSteadyEnvelopeEnabled: false });
  main = { trending: new Error("fetch failed"), top: http500 }; top24 = list([]);
});

test("every main request failing with nothing from the other feeds throws, with the cause", async () => {
  await assert.rejects(S.discoverPoolsBroad(), /^Error: pool search failed: 500 Server Error$/);
  top24 = http500;
  await assert.rejects(S.discoverPoolsBroad(), /pool search failed/);
  main = { trending: list(undefined), top: list(undefined) };
  await assert.rejects(S.discoverPoolsBroad(), /no pool list/);
});

test("pools from another feed are still used, and the failure is carried along", async () => {
  top24 = list([row]);
  const r = await S.discoverPoolsBroad();
  assert.equal(r.universe, 1);
  assert.equal(r.searchError, "pool search failed: 500 Server Error");
});

test("one category that answered is a search; an empty list is an empty market", async () => {
  main.top = list([]);
  const r = await S.discoverPoolsBroad();
  assert.deepEqual([r.universe, r.searchError], [0, undefined]);
});

test("the cycle record says failed, and a failed poll search is never shared", async () => {
  const cycle = buildCycle({ startedAt: Date.now(), all: [], passing: [], filteredOut: [], search: { candidates: [], total_screened: 1, stage_counts: { universe: 1, safety: 1 }, all_filtered: [{ name: "AAA-SOL", reason: "tx/min 0.5 < 2" }] },
    failed: "The main pool search failed: 500 Server Error; no pool of the other lists passed" });
  assert.equal(cycle.result, "failed");
  assert.match(cycle.note, /500 Server Error/);
  assert.equal(cycle.pools.length, 1);
  const share = createCandidateShare({ fetch: async () => { throw new Error("pool search failed: x"); }, keyOf: () => "k", recheck: async () => ({ ok: true }) });
  await assert.rejects(share.fetchAndStore({ limit: 5 }));
  assert.equal(share.peek(), null);
});

test("index.js: a failed search is kept out of the starvation counter", () => {
  const src = fs.readFileSync(new URL("../index.js", import.meta.url), "utf8");
  assert.match(src, /const searchError = topCandidates\?\.search_error \?\? null;\s+funnelRan = !searchError;/);
  assert.match(src, /if \(candidatesReachedLLM \|\| funnelRan\) \{\s+await maybeRelaxOnStarvation/);
  // A thrown search returns before the funnel is marked as run.
  const from = src.indexOf("if (topCandidates?._error)"), ran = src.indexOf("funnelRan = !searchError");
  assert.ok(from > 0 && from < ran && src.slice(from, ran).includes("return screenReport;"));
});
