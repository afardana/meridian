process.env.OPENAI_API_KEY = "mock-key";
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";

// Deploy guard fails closed on a failed position read (2026-12-21). getMyPositions answers
// { positions: [], error } when its reads fail; the slot count and the duplicate-pool /
// duplicate-token checks used to pass on that empty list.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import { positionReadProblem, countPositionsTowardCap } from "../position-cap.js";
import { readSlotState } from "../opportunity-poll.js";

const SOL = "So11111111111111111111111111111111111111112";
const POOL = "ATe287quS14THv5SjdCbXvBhNaPHepoytjdhHCJJ8Syd";

test("positionReadProblem: usable results give null, failed reads give a short reason", () => {
  assert.equal(positionReadProblem({ positions: [] }), null);
  assert.equal(positionReadProblem({ positions: [{ position: "A" }], total_positions: 1 }), null);
  assert.equal(positionReadProblem(null), "no result");
  assert.equal(positionReadProblem(undefined), "no result");
  assert.equal(positionReadProblem("x"), "no result");
  assert.equal(positionReadProblem({ positions: [], error: "Wallet not configured" }), "Wallet not configured");
  assert.equal(positionReadProblem({ positions: [], error: new Error("boom") }), "boom");
  assert.equal(positionReadProblem({ total_positions: 0 }), "position list missing");
  assert.equal(positionReadProblem({ positions: null }), "position list missing");
  assert.equal(positionReadProblem({ positions: {} }), "position list missing");
});

test("positionReadProblem: the reason carries no URL (api key) and no full address", () => {
  const r = positionReadProblem({
    positions: [],
    error: `failed to get info about account ${POOL}: fetch https://mainnet.helius-rpc.com/?api-key=SECRETKEY123 failed\n  at x`,
  });
  assert.doesNotMatch(r, /SECRETKEY123|helius/);
  assert.doesNotMatch(r, new RegExp(POOL));
  assert.match(r, /<url>/);
  assert.match(r, /ATe2…8Syd/);
  assert.ok(r.length <= 160);
  assert.equal(positionReadProblem({ positions: [], error: "x".repeat(500) }).length, 160);
});

test("opportunity poll: a failed read (error object) is not a free slot", async () => {
  const count = (list) => countPositionsTowardCap(list);
  const failed = await readSlotState({ getPositions: async () => ({ positions: [], total_positions: 0, error: "rpc down" }), countTowardCap: count, maxPositions: 3, maxAgeMs: 20_000 });
  assert.deepEqual(failed, { positions: null, hasSlot: false });
  const malformed = await readSlotState({ getPositions: async () => ({ total_positions: 0 }), countTowardCap: count, maxPositions: 3, maxAgeMs: 20_000 });
  assert.equal(malformed.hasSlot, false);
  const ok = await readSlotState({ getPositions: async () => ({ positions: [], total_positions: 0 }), countTowardCap: count, maxPositions: 3, maxAgeMs: 20_000 });
  assert.equal(ok.hasSlot, true);
  const full = await readSlotState({ getPositions: async () => ({ positions: [{}, {}, {}] }), countTowardCap: count, maxPositions: 3, maxAgeMs: 20_000 });
  assert.equal(full.hasSlot, false);
});

test("executor: deploy_position is refused when the position read failed", async () => {
  // No wallet in the test environment → getMyPositions answers { positions: [], error:
  // "Wallet not configured" }. The pool row passes every threshold before the position read.
  const { executeTool } = await import("../tools/executor.js");
  const realFetch = globalThis.fetch;
  const row = {
    pool_address: POOL, name: "X-SOL", pool_type: "dlmm",
    token_x: { symbol: "X", address: "XMint1111111111111111111111111111111111111" }, token_y: { symbol: "SOL", address: SOL },
    tvl: 250_000, active_tvl: 200_000, volume: 400_000, fee_active_tvl_ratio: 0.9, swap_count: 6000,
    volatility: 2.1, dlmm_params: { bin_step: 100 },
  };
  globalThis.fetch = async (url) => {
    if (!String(url).includes("pool-discovery-api")) throw new Error(`unexpected fetch in test: ${url}`);
    return { ok: true, status: 200, statusText: "OK", json: async () => ({ data: [row] }) };
  };
  try {
    const res = await executeTool("deploy_position", { pool_address: POOL, pool_name: "X-SOL", amount_y: 0.4, bins_below: 62, bins_above: 0 });
    assert.equal(res.blocked, true);
    assert.match(res.reason, /^Position read unavailable \(Wallet not configured\) — deploy refused$/);
  } finally { globalThis.fetch = realFetch; }
});

test("wiring: the executor and the screening pre-check test the read before they count on it", () => {
  const exec = fs.readFileSync(new URL("../tools/executor.js", import.meta.url), "utf8");
  const read = exec.indexOf("const positions = await getMyPositions({ force: true });");
  const guard = exec.indexOf("const positionsProblem = positionReadProblem(positions);", read);
  const count = exec.indexOf("countPositionsTowardCap(positions.positions", read);
  const dupPool = exec.indexOf("positions.positions.some(", read);
  const dupToken = exec.indexOf("duplicateBaseTokenDecision({", read);
  assert.ok(read > 0 && guard > read && guard < count && count < dupPool && dupPool < dupToken);
  assert.match(exec.slice(guard, count), /pass: false,\s*reason: `Position read unavailable \(\$\{positionsProblem\}\) — deploy refused`/);

  const idx = fs.readFileSync(new URL("../index.js", import.meta.url), "utf8");
  const pre = idx.indexOf("[prePositions, preBalance] = await Promise.all([getMyPositions({ force: true }), getWalletBalances()]);");
  const preGuard = idx.indexOf("const prePositionsProblem = positionReadProblem(prePositions);", pre);
  const preCount = idx.indexOf("positionsTowardCap(prePositions.positions)", pre);
  const preCatch = idx.indexOf("Screening pre-check failed:", pre);
  assert.ok(pre > 0 && preGuard > pre && preGuard < preCount && preCount < preCatch);
  // thrown inside the pre-check try, like the balance failure: same catch, same early return
  assert.match(idx.slice(preGuard, preCount), /throw new Error\(`Position read failed: \$\{prePositionsProblem\}`\)/);
  assert.match(idx.slice(preCount, preCatch), /throw new Error\(`Balance check failed: \$\{preBalance\.error\}`\)/);
});
