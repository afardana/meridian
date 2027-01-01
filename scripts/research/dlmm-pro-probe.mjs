#!/usr/bin/env node
/**
 * READ-ONLY probe for DLMM Pro (venues/dlmm-pro/). Needs no key, never signs, and its RPC
 * function refuses every method that is not a read or a simulation.
 *
 *   RPC_URL=<endpoint> node scripts/research/dlmm-pro-probe.mjs <position address> [--open-sol 1] [--open-as address] [--no-open] [--dump file]
 *
 * Reads the position, compares it with Meteora's figure (percentage points of PnL), simulates a
 * close, a claim and a hypothetical SOL-only open by the same wallet, and checks the price band of
 * the open with a stale price on both sides. --open-as: another funded wallet to simulate the open
 * with, when the owner holds too little SOL. --dump writes the raw accounts for a test fixture.
 */
import fs from "node:fs";
import { Connection, PublicKey, Transaction } from "@solana/web3.js";
import { getAssociatedTokenAddressSync, TOKEN_2022_PROGRAM_ID } from "@solana/spl-token";
import { toRequest, fetchRawAccounts } from "../../venues/dlmm-pro/sdk.js";
import { readProPositions, discoverProPositions, CLOCK, CIRCUIT_BREAKER } from "../../venues/dlmm-pro/read.js";
import { fetchProPositions } from "../../venues/dlmm-pro/api.js";
import { buildProClose, buildProClaim, buildProOpen, simulatePro, wireBytes } from "../../venues/dlmm-pro/tx.js";
import { rangeForBins } from "../../venues/dlmm-pro/bins.js";

const url = process.env.RPC_URL;
const args = process.argv.slice(2);
const opt = (name, fallback) => { const i = args.indexOf(name); return i < 0 ? fallback : args[i + 1]; };
const position = args[0];
if (!url || !position) {
  console.error("usage: RPC_URL=<endpoint> node scripts/research/dlmm-pro-probe.mjs <position address> [--open-sol 1] [--open-as address] [--no-open] [--dump file]");
  process.exit(2);
}
const mask = (t) => String(t?.message ?? t).split(url).join("<rpc>").replace(/https?:\/\/\S+/g, "<url>").slice(0, 300);
const ALLOWED = new Set(["getMultipleAccounts", "getAccountInfo", "getTokenAccountsByOwner", "getSignaturesForAddress", "getTransaction", "simulateTransaction"]);
const raw = toRequest(new Connection(url, "confirmed"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const counts = {};
async function rpc(method, params) {
  if (!ALLOWED.has(method)) throw new Error(`this probe never calls ${method}`);
  counts[method] = (counts[method] ?? 0) + 1;
  for (let attempt = 0; ; attempt++) {
    try { return await raw(method, params); } catch (e) {
      if (attempt >= 4 || !/429|Too many/i.test(String(e?.message))) throw e;
      await sleep(3000 * (attempt + 1));
    }
  }
}
const describe = (r) => (r.ok
  ? r.transactions.map((t) => `${t.format} ${t.bytes} bytes, ${t.simulated ? `${t.compute_units} CU, limit ${t.compute_limit}` : "not simulated"}`).join(" | ")
  : `refused: ${r.code} — ${r.reason}${r.logs ? `\n    ${r.logs.slice(-4).join("\n    ")}` : ""}`);

// Public endpoints refuse getTokenLargestAccounts, so: the holder after the position's latest transactions.
async function holderOf(nftMint) {
  for (const { signature, err } of await rpc("getSignaturesForAddress", [position, { limit: 20 }])) {
    if (err) continue;
    const tx = await rpc("getTransaction", [signature, { encoding: "json", commitment: "confirmed", maxSupportedTransactionVersion: 1 }]);
    const owner = tx?.meta?.postTokenBalances?.find((b) => b.mint === nftMint && b.uiTokenAmount.amount === "1")?.owner;
    if (owner) return { owner, nft_account: getAssociatedTokenAddressSync(new PublicKey(nftMint), new PublicKey(owner), true, TOKEN_2022_PROGRAM_ID).toBase58() };
  }
  return {};
}

async function main() {
  const read = await readProPositions({ rpc, positions: [position] });
  const p = read.get(position);
  if (!p) { console.log("gone: the position account does not exist"); return; }
  if (p.error) { console.log(`not readable: ${p.error} — ${p.detail}`); return; }
  const again = await readProPositions({ rpc, positions: [position] });
  console.log(`position ${position}: ${p.ranges.length} range(s), side ${p.side}, bins ${p.lower_bin}..${p.upper_bin}, active ${p.active_bin}, locked ${p.locked_pct} %`);
  console.log(`requests: first read ${read.calls}, next read ${again.calls}`);

  const { owner, nft_account } = await holderOf(p.nft_mint);
  if (!owner) { console.log("the NFT's holder could not be found from the position's transactions"); return; }
  const found = await discoverProPositions({ rpc, owner });
  console.log(`discovery: ${found.length} position(s) of this owner, this one ${found.some((f) => f.position === position) ? "found" : "MISSING"}`);

  if (p.token_y_mint === "So11111111111111111111111111111111111111112") {
    const api = (await fetchProPositions({ wallet: owner, pool: p.pool, status: "open" })).find((r) => r.positionAddress === position);
    const now = (await readProPositions({ rpc, positions: [position] })).get(position);
    const value = now.amount_y + now.amount_x * now.price;
    const fees = now.fee_y + now.fee_x * now.price;
    console.log(`ours: value ◎${value.toFixed(6)}, claimable ◎${fees.toFixed(6)} (X ${now.fee_x}, Y ${now.fee_y}), price ${now.price}`);
    if (api) {
      const u = api.unrealizedPnl;
      const dep = api.allTimeDeposits.total.sol;
      const pct = ((value + fees + (api.allTimeWithdrawals?.total?.sol ?? 0) + (api.allTimeFees?.total?.sol ?? 0) - dep) / dep) * 100;
      console.log(`API:  value ◎${u?.balancesSol?.toFixed(6)}, claimable ◎${((u?.unclaimedFeeTokenX?.amountSol ?? 0) + (u?.unclaimedFeeTokenY?.amountSol ?? 0)).toFixed(6)} (X ${u?.unclaimedFeeTokenX?.amount}, Y ${u?.unclaimedFeeTokenY?.amount}), row ${Math.round(Date.now() / 1000 - api.updatedAt)} s old`);
      console.log(`PnL: ours ${pct.toFixed(3)} %, API ${api.pnlSolPctChange?.toFixed(3)} %, difference ${(pct - api.pnlSolPctChange).toFixed(3)} pp`);
      // The API row is some seconds old and values token X at a market price, not the pool's. So:
      // find the pool price its SOL balance stands for, and value OUR liquidity there its way.
      const at = u?.balanceTokenX?.amountSol / u?.balanceTokenX?.amount;
      if (at > 0 && u.balanceTokenY?.amount > 0) {
        const poolPrice = priceForY(now, u.balanceTokenY.amount);
        const then = amountsAt(now, poolPrice);
        const sum = then.x * at + then.y + (u.unclaimedFeeTokenX?.amountSol ?? 0) + (u.unclaimedFeeTokenY?.amountSol ?? 0);
        const pctThen = ((sum + (api.allTimeWithdrawals?.total?.sol ?? 0) + (api.allTimeFees?.total?.sol ?? 0) - dep) / dep) * 100;
        console.log(`API basis: pool price ${poolPrice}, but token X valued at ${at} (${((at / poolPrice - 1) * 100).toFixed(2)} %)`);
        console.log(`same moment, same prices: X ours ${then.x.toFixed(6)}, API ${u.balanceTokenX.amount}; PnL ours ${pctThen.toFixed(5)} %, difference ${(pctThen - api.pnlSolPctChange).toFixed(5)} pp`);
      }
    }
  }

  const ref = { rpc, owner, position, pool: p.pool, nft_account };
  const close = await buildProClose(ref);
  console.log(`close: ${describe(close)}`);
  console.log(`claim: ${describe(await buildProClaim(ref))}`);

  if (p.ranges.length > 1 && close.ok) {
    const split = await buildProClose({ ...ref, min_parts: 2 });
    console.log(`close split in two: ${describe(split)}`);
    if (split.ok) {
      // Later parts cannot be simulated on their own, but both in one transaction prove the sequence.
      const both = new Transaction().add(split.transactions.at(-1).transaction.instructions[0], ...split.transactions.flatMap((t) => t.transaction.instructions.slice(1)));
      both.feePayer = new PublicKey(owner);
      const bytes = wireBytes(both);
      const sim = bytes <= 1232 ? await simulatePro(rpc, both) : null;
      console.log(`both parts in sequence (${bytes} bytes): ${sim ? (sim.ok ? `ok, ${sim.units} CU` : `refused (${sim.error})\n    ${sim.logs.slice(-5).join("\n    ")}`) : "too large to simulate together"}`);
    }
  }

  if (args.includes("--dump")) {
    const wallet = new PublicKey(owner);
    const atas = [[p.token_x_mint, p.token_x_program], [p.token_y_mint, p.token_y_program]].map(([m, t]) => getAssociatedTokenAddressSync(new PublicKey(m), wallet, true, new PublicKey(t)).toBase58());
    const keys = new Set([position, p.pool, CLOCK, CIRCUIT_BREAKER, nft_account, getAssociatedTokenAddressSync(new PublicKey(p.nft_mint), wallet, true, TOKEN_2022_PROGRAM_ID).toBase58(), ...atas]);
    for (const t of close.transactions ?? []) for (const ix of t.transaction.instructions) for (const k of ix.keys) keys.add(k.pubkey.toBase58());
    const all = await fetchRawAccounts(rpc, [...keys]);
    fs.writeFileSync(opt("--dump"), JSON.stringify({ owner, position, nft_account, slot: all.slot, accounts: Object.fromEntries(all.accounts) }));
    console.log(`dumped ${keys.size} accounts`);
  }
  if (args.includes("--no-open")) return;

  const sol = Number(opt("--open-sol", 1));
  const { lower_tick, upper_tick } = rangeForBins({ tick: p.tick_current, tickSpacing: p.tick_spacing, binsBelow: 50 });
  const entry = { rpc, owner: opt("--open-as", owner), pool: p.pool, lower_tick, upper_tick, amount_y_raw: BigInt(Math.round(sol * 1e9)), price_band_pct: 2 };
  const open = await buildProOpen(entry);
  console.log(`open ◎${sol}, ticks ${lower_tick}..${upper_tick}: ${describe(open)}${open.ok ? `, ${open.new_tick_arrays} new tick array(s)` : ""}`);
  if (!open.ok) return;
  // The builder refuses a stale reference itself, so the built transaction's own band is moved
  // here: the program must refuse it on both sides, and take it again unchanged.
  const built = open.transactions[0].transaction;
  const ix = built.instructions.find((i) => i.data.includes(u128(open.band.min_sqrt_price)));
  const original = Buffer.from(ix.data);
  const now = BigInt(open.info.sqrt_price);
  for (const [name, lo, hi] of [["price fell 3 % since the reference", now * 1005n / 1000n, now * 1025n / 1000n], ["price rose 3 % since the reference", now * 975n / 1000n, now * 995n / 1000n], ["band around the price now", BigInt(open.band.min_sqrt_price), BigInt(open.band.max_sqrt_price)]]) {
    const at = original.indexOf(u128(open.band.min_sqrt_price));
    ix.data = Buffer.concat([original.subarray(0, at), u128(lo), u128(hi), original.subarray(at + 32)]);
    const sim = await simulatePro(rpc, built);
    console.log(`band test, ${name}: ${sim.ok ? "lands" : `refused (${sim.error})`}`);
  }
}
function amountsAt(p, price) {
  const atoms = 10 ** (p.decimals_y - p.decimals_x);
  const s = Math.sqrt(price * atoms);
  return p.ranges.reduce((sum, r) => {
    const [lo, hi] = [Math.sqrt(r.lower_price * atoms), Math.sqrt(r.upper_price * atoms)];
    const c = Math.min(Math.max(s, lo), hi);
    return { x: sum.x + (Number(r.liquidity) * (1 / c - 1 / hi)) / 10 ** p.decimals_x, y: sum.y + (Number(r.liquidity) * (c - lo)) / 10 ** p.decimals_y };
  }, { x: 0, y: 0 });
}
function priceForY(p, y) {
  let [lo, hi] = [Math.min(...p.ranges.map((r) => r.lower_price)), Math.max(...p.ranges.map((r) => r.upper_price))];
  for (let i = 0; i < 100; i++) { const mid = (lo + hi) / 2; if (amountsAt(p, mid).y < y) lo = mid; else hi = mid; }
  return lo;
}
function u128(v) {
  const b = Buffer.alloc(16);
  b.writeBigUInt64LE(BigInt(v) & 0xffffffffffffffffn, 0);
  b.writeBigUInt64LE(BigInt(v) >> 64n, 8);
  return b;
}
main().then(() => console.log("requests:", JSON.stringify(counts)), (e) => { console.error(`failed: ${mask(e)}`); process.exitCode = 1; });
