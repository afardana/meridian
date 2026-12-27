#!/usr/bin/env node
/**
 * READ-ONLY probe for the two-sided run-up entry (runup-entry.js, 2026-12-28).
 *
 *   RPC_URL=<endpoint> node scripts/research/runup-entry-probe.mjs <pool address> <owner public key> [sol] [below:above ...]
 *
 * Builds the deposit the bot would send — initializePositionAndAddLiquidityByStrategy, spot, over
 * [active − below, active + above] — and calls simulateTransaction with sigVerify off. It never signs,
 * needs no secret key, and its connection refuses every RPC request that would submit a transaction.
 *
 * A simulation spends real balances, so <owner> must already hold SOL AND some of the pool's token
 * (any wallet will do: it is only named, not signed for). The token side is what that wallet holds,
 * at most the share the entry would buy, and the SOL side is scaled to match.
 *
 * Read from it, per pair: ok / the program error; compute units; how much of each side the program took
 * (`x_taken`, `y_taken` as a share of what was offered: the rest is the leftover); `x_in_active`, the part
 * of the token side in the active bin (the share formula assumes none). Then the same deposit with an active
 * bin staler than the price tolerance, which must be refused with 6004 (the price tolerance).
 */
import { Connection, Keypair, PublicKey, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import BN from "bn.js";
import * as sdkNs from "@meteora-ag/dlmm";
import { straddleBaseShare } from "../../straddle-range.js";
import { depositRaw } from "../../runup-entry-deploy.js";
import { slippageToleranceBins } from "../../deploy-slippage.js";

const url = process.env.RPC_URL;
const [poolArg, ownerArg, solArg = "0.5", ...rest] = process.argv.slice(2);
if (!url || !poolArg || !ownerArg) {
  console.error("usage: RPC_URL=<endpoint> node scripts/research/runup-entry-probe.mjs <pool address> <owner public key> [sol] [below:above ...]");
  process.exit(2);
}
const mask = (t) => String(t?.message ?? t).split(url).join("<rpc>").replace(/https?:\/\/\S+/g, "<url>").slice(0, 300);
const pairs = rest.length ? rest.map((s) => s.split(":").map(Number)) : [[54, 5], [35, 20], [64, 5]];
const SLIPPAGE_PCT = 5;

// Read-only at the wire: any RPC request that submits a transaction or asks for an airdrop is refused here.
const readOnlyFetch = (input, init) => {
  if (/"method"\s*:\s*"(send|request)/i.test(String(init?.body ?? ""))) throw new Error("this probe never submits a transaction");
  return fetch(input, init);
};
const conn = new Connection(url, { commitment: "confirmed", fetch: readOnlyFetch });
const DLMM = sdkNs.default?.create ? sdkNs.default : sdkNs.default.default;

async function main() {
  const owner = new PublicKey(ownerArg);
  const pool = await DLMM.create(conn, new PublicKey(poolArg));
  await pool.refetchStates();
  const mint = pool.lbPair.tokenXMint, step = Number(pool.lbPair.binStep), active = Number(pool.lbPair.activeId);
  const held = (await conn.getParsedTokenAccountsByOwner(owner, { mint })).value.reduce((s, a) => s + BigInt(a.account.data.parsed.info.tokenAmount.amount), 0n);
  console.log(`pool ${poolArg} bin step ${step} active ${active}; owner holds ${held} raw of the token, ◎${(await conn.getBalance(owner)) / 1e9}`);
  if (held === 0n) throw new Error("the owner holds none of the pool's token: name a wallet that does");

  const probe = async (label, below, above, staleBy = 0) => {
    const out = { pair: label };
    try {
      const share = straddleBaseShare(below, above, step), total = Number(solArg);
      const price = Math.pow(1 + step / 1e4, active); // raw SOL per raw token
      const want = BigInt(Math.floor((total * share * 1e9) / price));
      const bought = want < held ? want : held;
      const scale = Number(bought) / Number(want);
      const x = depositRaw(bought, 100, 0), y = Math.floor(total * (1 - share) * 1e9 * scale);
      const position = Keypair.generate().publicKey;
      const centre = active + staleBy;
      pool.lbPair.activeId = centre;
      const tx = await pool.initializePositionAndAddLiquidityByStrategy({
        positionPubKey: position, user: owner, totalXAmount: new BN(x.toString()), totalYAmount: new BN(y),
        strategy: { minBinId: centre - below, maxBinId: centre + above, strategyType: 0 }, slippage: SLIPPAGE_PCT,
      });
      const message = new TransactionMessage({ payerKey: owner, recentBlockhash: tx.recentBlockhash, instructions: tx.instructions }).compileToLegacyMessage();
      const reserves = [pool.lbPair.reserveX, pool.lbPair.reserveY];
      const amount = (d) => Buffer.from(d, "base64").readBigUInt64LE(64); // SPL token account: amount at 64
      const before = (await conn.getMultipleAccountsInfo(reserves)).map((a) => a.data.readBigUInt64LE(64));
      const { value } = await conn.simulateTransaction(new VersionedTransaction(message), {
        sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed",
        accounts: { encoding: "base64", addresses: [position.toBase58(), ...reserves.map((r) => r.toBase58())] },
      });
      Object.assign(out, { range: `${centre - below}..${centre + above}`, share: Number(share.toFixed(4)), offered_sol: y / 1e9, ok: value.err == null, units: value.unitsConsumed ?? null });
      if (value.err) {
        out.err = JSON.stringify(value.err);
        out.log = (value.logs || []).filter((l) => /Error|failed|insufficient/i.test(l)).slice(-2).map((l) => l.slice(0, 160)).join(" | ");
      } else {
        const [ax, ay] = value.accounts.slice(1).map((a) => amount(a.data[0]));
        out.x_taken = Number((Number(ax - before[0]) / Number(x)).toFixed(4));
        out.y_taken = Number((Number(ay - before[1]) / y).toFixed(4));
        // The SDK's own split of the same deposit, to see whether the active bin takes token.
        const bins = sdkNs.toAmountsBothSideByStrategy?.(centre, step, centre - below, centre + above, new BN(x.toString()), new BN(y), new BN(0), new BN(0), 0, pool.tokenX.mint, pool.tokenY.mint, pool.clock);
        const at = bins?.find((b) => Number(b.binId) === centre);
        out.x_in_active = at ? Number((Number(at.amountX) / Number(x)).toFixed(4)) : null;
      }
    } catch (e) { out.ok = false; out.err = mask(e); } finally { pool.lbPair.activeId = active; }
    console.log(JSON.stringify(out));
  };
  for (const [below, above] of pairs) await probe(`${below}:${above}`, below, above);
  const [b, a] = pairs[0], stale = slippageToleranceBins(SLIPPAGE_PCT, step) + 10; // 10 to spare: the pool may move meanwhile
  await probe(`${b}:${a} built ${stale} bins too high (must fail, 6004)`, b, a, stale);
}

main().then(() => process.exit(0), (e) => { console.error(`probe failed: ${mask(e)}`); process.exit(1); });
