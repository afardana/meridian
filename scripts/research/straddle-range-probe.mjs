#!/usr/bin/env node
/**
 * READ-ONLY probe for the flexible straddle range (straddle-range.js, 2026-12-27).
 *
 *   RPC_URL=<endpoint> node scripts/research/straddle-range-probe.mjs <position address> [below:above ...]
 *
 * For a live position it builds the stage-A RebalanceLiquidity transaction (all out, part of the SOL
 * kept in the wallet, the rest back over the chosen range) for each pair and calls
 * simulateTransaction with sigVerify off. It never signs, needs no key, and its
 * connection refuses every RPC request that would submit a transaction. Prints per pair: the range, the SOL share, bin
 * arrays to create, compute units, the program error, and the range the position account would
 * have afterwards (that is what proves a resize). "balanced" is the SDK's own builder, i.e. what
 * the trend rule sends today.
 *
 * What to read from it: errors on narrow pairs → a width change inside 70 bins is not possible in
 * this instruction; errors only on a position wider than 70 bins → keep STRADDLE_RANGE_HARD.maxOwnWidth.
 */
import { Connection, PublicKey, Transaction, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import BN from "bn.js";
import * as sdkNs from "@meteora-ag/dlmm";
import { simulateExplicitRange, clampStraddleRange, straddleRangeLimits, straddleBaseShare } from "../../straddle-range.js";

const DEFAULT_PAIRS = [[34, 34], [34, 35], [50, 18], [18, 50], [30, 15], [14, 5], [5, 14], [63, 5]];
const url = process.env.RPC_URL;
const [address, ...rest] = process.argv.slice(2);
if (!url || !address) {
  console.error("usage: RPC_URL=<endpoint> node scripts/research/straddle-range-probe.mjs <position address> [below:above ...]");
  process.exit(2);
}
const mask = (t) => String(t?.message ?? t).split(url).join("<rpc>").replace(/https?:\/\/\S+/g, "<url>").slice(0, 300);
const pairs = rest.length ? rest.map((s) => s.split(":").map(Number)) : DEFAULT_PAIRS;

// Read-only at the wire: any RPC request that submits a transaction or asks for an airdrop is refused here.
const readOnlyFetch = (input, init) => {
  const body = String(init?.body ?? "");
  if (/"method"\s*:\s*"(send|request)/i.test(body)) throw new Error("this probe never submits a transaction");
  return fetch(input, init);
};
const conn = new Connection(url, { commitment: "confirmed", fetch: readOnlyFetch });

const sdk = sdkNs.RebalancePosition ? sdkNs : sdkNs.default;
const DLMM = sdkNs.default?.create ? sdkNs.default : sdkNs.default.default;

async function main() {
  const posPk = new PublicKey(address);
  const info = await conn.getAccountInfo(posPk);
  if (!info) throw new Error("position account not found");
  // PositionV2 header: 8-byte discriminator, lb_pair, owner.
  const lbPair = new PublicKey(info.data.subarray(8, 40));
  const owner = new PublicKey(info.data.subarray(40, 72));
  const pool = await DLMM.create(conn, lbPair);
  const { positionData: pd } = await pool.getPosition(posPk);
  const binStep = Number(pool.lbPair.binStep);
  const sol = Number(pd.totalYAmount) / 1e9;
  const width = pd.upperBinId - pd.lowerBinId + 1;
  console.log(`position ${address} pool ${lbPair.toBase58()} bin step ${binStep}`);
  console.log(`range ${pd.lowerBinId}..${pd.upperBinId} (${width} bins), active ${pool.lbPair.activeId}, account ${info.data.length} bytes, SOL leg ${sol.toFixed(4)}, base raw ${pd.totalXAmount}`);

  async function probe(label, simulate) {
    const out = { pair: label };
    try {
      const resp = await simulate();
      out.target = `${resp.rebalancePosition.lowerBinId}..${resp.rebalancePosition.upperBinId}`;
      out.new_arrays = resp.binArrayCount;
      out.rent_lamports = Number(resp.simulationResult.rentalCostLamports);
      out.sol_out = Number(((Number(resp.simulationResult.actualAmountYWithdrawn) - Number(resp.simulationResult.actualAmountYDeposited)) / 1e9).toFixed(4));
      const { initBinArrayInstructions, rebalancePositionInstruction } = await pool.rebalancePosition(resp, new BN(3), owner, 100);
      const { blockhash } = await conn.getLatestBlockhash();
      const ixs = [...initBinArrayInstructions, ...rebalancePositionInstruction];
      const tx = new VersionedTransaction(new TransactionMessage({ payerKey: owner, recentBlockhash: blockhash, instructions: ixs }).compileToLegacyMessage());
      const legacy = new Transaction({ feePayer: owner, recentBlockhash: blockhash }).add(...ixs);
      out.tx_bytes = legacy.serializeMessage().length + 65;
      const { value } = await conn.simulateTransaction(tx, {
        sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed",
        accounts: { encoding: "base64", addresses: [address] },
      });
      out.units = value.unitsConsumed ?? null;
      out.ok = value.err == null;
      if (value.err) {
        out.err = JSON.stringify(value.err);
        out.log = (value.logs || []).filter((l) => /Error|failed|insufficient/i.test(l)).slice(-2).map((l) => l.slice(0, 160)).join(" | ");
      } else if (value.accounts?.[0]?.data) {
        const data = Buffer.from(value.accounts[0].data[0], "base64");
        const after = pool.program.coder.accounts.decode("positionV2", data);
        out.after = `${after.lowerBinId}..${after.upperBinId}`;
        out.after_bytes = data.length;
        out.after_matches = out.after === out.target;
      }
    } catch (e) {
      out.ok = false;
      out.err = mask(e);
    }
    console.log(JSON.stringify(out));
  }

  await probe("balanced", () => pool.simulateRebalancePositionWithBalancedStrategy(posPk, pd, 0, new BN(0), new BN(0), new BN(100), new BN(5000)));
  const limits = straddleRangeLimits({});
  for (const [below, above] of pairs) {
    const share = straddleBaseShare(below, above, binStep);
    const fit = clampStraddleRange({ below, above, binStep, limits });
    const label = `${below}:${above} share ${(share * 100).toFixed(1)}%${fit.ok && !fit.changed.length ? "" : ` (code would use ${fit.ok ? `${fit.below}:${fit.above}` : "nothing"})`}`;
    await probe(label, () => simulateExplicitRange({
      sdk, BN, pool, positionAddress: posPk, positionData: pd, range: { below, above }, xWithdrawBps: 100, yWithdrawBps: Math.round(share * 10000), strategyType: 0,
    }));
  }
}

main().then(() => process.exit(0), (e) => { console.error(`probe failed: ${mask(e)}`); process.exit(1); });
