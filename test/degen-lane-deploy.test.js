// Degen lane (tvl-lane.js): deploy_position through the real executor up to the deploy itself, and
// the real admission function. A throwaway key and no tracked position make the position read
// answer "no positions" without a request; the deploy tool is replaced by a recorder.
import { Keypair } from "@solana/web3.js";
import bs58 from "bs58";
process.env.OPENAI_API_KEY = "mock-key";
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";
process.env.WALLET_PRIVATE_KEY = bs58.encode(Keypair.generate().secretKey);
process.env.RPC_URL = "http://127.0.0.1:9";
delete process.env.TELEGRAM_BOT_TOKEN;

import { test, after, mock } from "node:test";
import assert from "node:assert/strict";

const { config } = await import("../config.js");
const { executeTool, _setToolForTests } = await import("../tools/executor.js");
const { setSolPriceUsd, getSolPriceUsd } = await import("../sol-price.js");
const { getTopCandidates } = await import("../tools/screening.js");

const SOL = "So11111111111111111111111111111111111111112";
const POOL = "ATe287quS14THv5SjdCbXvBhNaPHepoytjdhHCJJ8Syd";
const row = (tvl, over = {}) => ({
  pool_address: POOL, name: "X-SOL", pool_type: "dlmm", token_x: { symbol: "X", address: "XMint1111111111111111111111111111111111111", market_cap: 1e6 },
  token_y: { symbol: "SOL", address: SOL }, tvl, active_tvl: tvl, volume: tvl * 2, fee_active_tvl_ratio: 0.9, swap_count: 6000,
  base_token_holders: 1500, volatility: 2.1, dlmm_params: { bin_step: 100 }, ...over,
});
let rows = [];
let jupiterSol = null; // null = the price request fails
const realFetch = globalThis.fetch;
globalThis.fetch = async (url) => {
  if (String(url).includes("datapi.jup.ag") && jupiterSol != null) {
    return { ok: true, status: 200, headers: new Headers(), json: async () => [{ id: SOL, usdPrice: jupiterSol, symbol: "SOL" }], text: async () => "" };
  }
  if (!String(url).includes("pool-discovery-api")) throw new Error("no network in tests");
  return { ok: true, status: 200, statusText: "OK", headers: new Headers(), json: async () => ({ data: rows, total: rows.length }) };
};
const calls = [];
const restore = _setToolForTests("deploy_position", async (args) => { calls.push({ ...args }); return { success: true, dry_run: true }; });
after(() => { restore?.(); globalThis.fetch = realFetch; });
Object.assign(config.screening, { minTvl: 100_000, maxTvl: 800_000, degenMinTvlUsd: 15_000, degenMaxPoolSharePct: 2, scoutTierEnabled: false, topPerformersEnabled: false });
Object.assign(config.management, { deployAmountSol: 0.4 });
config.risk.maxDeployAmount = 50;

async function deploy(mode, tvl, args = {}) {
  config.screening.degenLaneMode = mode;
  rows = [row(tvl)]; calls.length = 0;
  const res = await executeTool("deploy_position", { pool_address: POOL, pool_name: "X-SOL", amount_y: 5, bins_below: 62, bins_above: 0, ...args });
  return { res, call: calls[0] ?? null };
}

test("no SOL price: a degen deploy is refused, a normal one is not affected", async () => {
  assert.equal(getSolPriceUsd(), 0);
  const d = await deploy("enforce", 15_000);
  assert.equal(d.call, null); assert.match(d.res.reason, /no SOL price/);
  assert.equal((await deploy("enforce", 100_000)).call.amount_y, 5);
});

test("the size is cut to the share of pool TVL in every amount field the caller used", async () => {
  setSolPriceUsd(100);
  assert.equal((await deploy("enforce", 15_000)).call?.amount_y, 3);
  const s = await deploy("enforce", 15_000, { amount_y: undefined, amount_sol: 5 });
  assert.equal(s.call?.amount_sol, 3);
  assert.equal((await deploy("enforce", 15_000, { amount_y: 1 })).call?.amount_y, 1, "never raised");
  assert.equal((await deploy("enforce", 15_000, { conviction: "low" })).call?.amount_y, 0.4);
});

test("band edges: 99,999.99 is capped, 100,000 is a normal deploy", async () => {
  setSolPriceUsd(1000); // 2 % of $100k = ◎2
  assert.equal((await deploy("enforce", 99_999.99)).call?.amount_y, 1.999);
  assert.equal((await deploy("enforce", 100_000)).call?.amount_y, 5);
});

test("a cap under the minimum deploy size refuses", async () => {
  setSolPriceUsd(1000); // 2 % of $15k = ◎0.3 < 0.4
  const d = await deploy("enforce", 15_000);
  assert.equal(d.call, null); assert.equal(d.res.blocked, true);
  assert.match(d.res.reason, /0\.3 SOL, under the minimum deploy amount \(0\.4 SOL\)/);
});

test("a stale SOL price is not used: refused when the fresh read fails", async () => {
  setSolPriceUsd(100);
  mock.timers.enable({ apis: ["Date"], now: Date.now() + 31 * 60_000 });
  try {
    const d = await deploy("enforce", 15_000);
    assert.equal(d.call, null); assert.match(d.res.reason, /no SOL price/);
  } finally { mock.timers.reset(); }
});

test("a fresh price wins over the cached one", async () => {
  setSolPriceUsd(100); jupiterSol = 150;
  try { assert.equal((await deploy("enforce", 15_000)).call?.amount_y, 2); } finally { jupiterSol = null; }
});

test("shadow and off: refused under minTvl as before", async () => {
  setSolPriceUsd(100);
  for (const mode of ["shadow", "off"]) {
    const d = await deploy(mode, 50_000);
    assert.equal(d.call, null); assert.match(d.res.reason, /below configured minTvl \$100000/);
  }
});

test("getTopCandidates marks and counts degen candidates in enforce only", async () => {
  config.screening.degenLaneMode = "enforce";
  rows = [row(50_000)];
  const en = await getTopCandidates({ limit: 5 });
  assert.deepEqual(en.candidates.map((c) => c._degenLane), [true]);
  assert.equal(en.stage_counts.admitted_degen, 1);
  for (const mode of ["shadow", "off"]) {
    config.screening.degenLaneMode = mode;
    const r = await getTopCandidates({ limit: 5 });
    assert.equal(r.candidates.length, 0); assert.equal("admitted_degen" in r.stage_counts, false);
  }
});
