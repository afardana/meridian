#!/usr/bin/env node
/**
 * READ-ONLY probe for the bot's own DLMM Pro deploys (venues/dlmm-pro/open.js). Needs no key, never signs; its
 * RPC function refuses every method that is not a read or a simulation.
 *
 *   RPC_URL=<endpoint> node scripts/research/dlmm-pro-open-probe.mjs <funded wallet address> <pool>… [--sol 1] [--bins 35,69]
 *
 * Per pool: what the chain check says, the range the bot would take, the simulated open (compute units, bytes), what it
 * costs the wallet beside the deposit, how the SOL is spread, and that a price outside the band is refused.
 */
import { Connection, PublicKey, Transaction } from "@solana/web3.js";
import { toRequest } from "../../venues/dlmm-pro/sdk.js";
import { buildProOpen, priceBand } from "../../venues/dlmm-pro/tx.js";
import { proOpenRange, readProOpenState, openSteps } from "../../venues/dlmm-pro/open.js";
import { tickToPrice } from "../../venues/dlmm-pro/bins.js";

const argv = process.argv.slice(2);
const opt = (name, d) => { const i = argv.indexOf(name); if (i < 0) return d; const v = argv[i + 1]; argv.splice(i, 2); return v; };
const sol = Number(opt("--sol", 1)), depths = String(opt("--bins", "35,69")).split(",").map(Number);
const [owner, ...pools] = argv;
if (!process.env.RPC_URL || !pools.length) { console.error("usage: RPC_URL=<endpoint> node scripts/research/dlmm-pro-open-probe.mjs <funded wallet> <pool>… [--sol 1] [--bins 35,69]"); process.exit(2); }
const raw = toRequest(new Connection(process.env.RPC_URL, "confirmed"));
const ALLOWED = new Set(["getMultipleAccounts", "getAccountInfo", "simulateTransaction", "getBalance"]);
const rpc = async (method, params) => {
  if (!ALLOWED.has(method)) throw new Error(`${method} is not allowed here`);
  await new Promise((r) => setTimeout(r, 350));
  return raw(method, params);
};
for (const pool of pools) {
  try {
    const s = await readProOpenState({ rpc, pool });
    if (!s.ok) { console.log(JSON.stringify({ pool, refused: s.reason })); continue; }
    for (const binsBelow of depths) {
      const range = proOpenRange({ tick: s.tick, tickSpacing: s.tick_spacing, binsBelow });
      const input = { rpc, owner, pool, ...range, amount_y_raw: BigInt(Math.round(sol * 1e9)), price_band_pct: 5, reference_sqrt_price: s.sqrt_price };
      const b = await buildProOpen(input);
      const [min, max] = [range.lower_tick, range.upper_tick].map((t) => tickToPrice(t, s.decimals_x, s.decimals_y));
      const out = { pool, spacing: s.tick_spacing, fee_pct: s.base_fee_pct, bins_below: binsBelow, depth_pct: +((1 - min / s.price) * 100).toFixed(2), width_steps: +(Math.log(max / min) / Math.log(1.01)).toFixed(2), gap_under_price_pct: +((1 - max / s.price) * 100).toFixed(2), steps: openSteps({ ...range, sqrt_price: s.sqrt_price }) };
      if (!b.ok) { console.log(JSON.stringify({ ...out, code: b.code, reason: b.reason, custom: b.custom })); continue; }
      const t = b.transactions[0];
      const before = (await rpc("getBalance", [owner, { commitment: "confirmed" }])).value;
      const probe = new Transaction().add(...t.transaction.instructions);
      probe.feePayer = new PublicKey(owner); probe.recentBlockhash = PublicKey.default.toBase58();
      const wire = probe.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64");
      const sim = await rpc("simulateTransaction", [wire, { encoding: "base64", sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed", accounts: { encoding: "base64", addresses: [owner] } }]);
      // Same transaction for a reference price 8 % away: nothing must be built.
      const far = await buildProOpen({ ...input, reference_sqrt_price: priceBand(s.sqrt_price, 8).max });
      console.log(JSON.stringify({ ...out, units: t.compute_units, limit: t.compute_limit, bytes: t.bytes, new_tick_arrays: b.new_tick_arrays, deposited_sol: Number(b.expected.amount_y_raw) / 1e9,
        beside_deposit_sol: sim.value.err ? JSON.stringify(sim.value.err) : +((before - sim.value.accounts[0].lamports) / 1e9 - Number(b.expected.amount_y_raw) / 1e9).toFixed(6), stale_price: far.ok ? "BUILT (wrong)" : far.code }));
    }
  } catch (e) { console.log(JSON.stringify({ pool, error: String(e.message).replace(/https?:\/\/\S+/g, "<url>") })); }
}
