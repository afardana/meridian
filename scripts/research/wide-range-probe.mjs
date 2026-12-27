#!/usr/bin/env node
/**
 * READ-ONLY probe for ranges wider than 70 bins (wide-range.js, 2026-12-28).
 *
 *   RPC_URL=<endpoint> node scripts/research/wide-range-probe.mjs deploy   <pool> <owner public key> [70,161,250] [sol=0.4] [spot|curve|bid_ask] [above=0] [base raw=0]
 *   RPC_URL=<endpoint> node scripts/research/wide-range-probe.mjs straddle <position> [80:80,100:60]
 *   RPC_URL=<endpoint> node scripts/research/wide-range-probe.mjs close    <position>
 *
 * Every line is one simulateTransaction with sigVerify off. It never signs, needs no key (the owner
 * is a public key; it must hold the SOL, and the base tokens for above > 0), and its connection
 * refuses every RPC request that would submit a transaction.
 *
 * deploy   the exact transaction deployPosition sends for N bins (above 70: buildWideDeployInstructions),
 *          N includes the active bin: bytes, compute units, account size, rent, new bin arrays, error.
 * straddle stage A of the in-place straddle over the chosen sides. On a position that is already N
 *          bins wide the N-bin line is what stage C costs (withdraw N, deposit N).
 * close    the SDK's transactions (one line each, all against today's state) and the one-transaction
 *          close; also what one valuation read of the position needs.
 * Results that differ from the comment on WIDE_RANGE mean its constants have to change.
 */
import * as web3 from "@solana/web3.js";
import BN from "bn.js";
import * as sdkNs from "@meteora-ag/dlmm";
import { WIDE_RANGE, buildWideDeployInstructions, mergeCloseInstructions, positionRentSol } from "../../wide-range.js";
import { simulateExplicitRange, straddleBaseShare } from "../../straddle-range.js";

const url = process.env.RPC_URL;
const [mode, address, ...rest] = process.argv.slice(2);
if (!url || !address || !["deploy", "straddle", "close"].includes(mode) || (mode === "deploy" && !rest[0])) {
  console.error("usage: RPC_URL=<endpoint> node scripts/research/wide-range-probe.mjs deploy <pool> <owner> [bins,…] [sol] [shape] [above] [base raw] | straddle <position> [below:above,…] | close <position>");
  process.exit(2);
}
const mask = (t) => String(t?.message ?? t).split(url).join("<rpc>").replace(/https?:\/\/\S+/g, "<url>").slice(0, 300);
const readOnlyFetch = (input, init) => {
  if (/"method"\s*:\s*"(send|request)/i.test(String(init?.body ?? ""))) throw new Error("this probe never submits a transaction");
  return fetch(input, init);
};
const conn = new web3.Connection(url, { commitment: "confirmed", fetch: readOnlyFetch });
const sdk = sdkNs.RebalancePosition ? sdkNs : sdkNs.default;
const DLMM = sdkNs.default?.create ? sdkNs.default : sdkNs.default.default;
console.error = () => {}; // the SDK prints whole error objects, endpoint included, when its own CU estimate fails
const pause = () => new Promise((r) => setTimeout(r, 800));
const budget = web3.ComputeBudgetProgram;

/** Simulate; the priority-fee instruction every real send carries is included in the size. */
async function simulate(ixs, payer, watch) {
  const out = {};
  const all = [budget.setComputeUnitLimit({ units: WIDE_RANGE.maxUnits }), budget.setComputeUnitPrice({ microLamports: 1 }), ...ixs.filter((i) => !i.programId.equals(budget.programId))];
  const { blockhash } = await conn.getLatestBlockhash();
  const signers = new Set([payer.toBase58(), ...all.flatMap((i) => i.keys.filter((k) => k.isSigner).map((k) => k.pubkey.toBase58()))]).size;
  try { out.tx_bytes = new web3.Transaction({ feePayer: payer, recentBlockhash: blockhash }).add(...all).serializeMessage().length + 1 + 64 * signers; } catch { out.tx_bytes = "too large"; }
  const tx = new web3.VersionedTransaction(new web3.TransactionMessage({ payerKey: payer, recentBlockhash: blockhash, instructions: all }).compileToLegacyMessage());
  const { value } = await conn.simulateTransaction(tx, { sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed", accounts: { encoding: "base64", addresses: [watch] } });
  out.units = value.unitsConsumed ?? null;
  out.ok = value.err == null;
  if (value.err) {
    out.err = JSON.stringify(value.err);
    out.log = (value.logs || []).filter((l) => /Error|failed|insufficient|memory|exceeded/i.test(l)).slice(-2).map((l) => l.slice(0, 160)).join(" | ");
  }
  return { out, account: value.err ? null : value.accounts?.[0] ?? null };
}
const line = async (label, work) => {
  let out;
  try { out = await work(); } catch (e) { out = { ok: false, err: mask(e) }; }
  console.log(JSON.stringify({ ...label, ...out }));
  await pause();
};

async function deploy() {
  const [ownerArg, binsArg = "70,120,161,200,250,256,257", sol = "0.4", shape = "spot", aboveArg = "0", baseRaw = "0"] = rest;
  const pool = await DLMM.create(conn, new web3.PublicKey(address));
  const user = new web3.PublicKey(ownerArg);
  const active = pool.lbPair.activeId;
  const above = Number(aboveArg);
  console.log(`pool ${address} bin step ${pool.lbPair.binStep}, active ${active}, shape ${shape}`);
  for (const bins of binsArg.split(",").map(Number)) {
    const minBinId = active - (bins - 1 - above), maxBinId = active + above;
    await line({ bins, range: `${minBinId}..${maxBinId}` }, async () => {
      const idx = sdk.getBinArrayIndexesCoverage(new BN(minBinId), new BN(maxBinId));
      const keys = sdk.getBinArrayKeysCoverage(new BN(minBinId), new BN(maxBinId), pool.pubkey, pool.program.programId);
      const missing = (await conn.getMultipleAccountsInfo(keys)).filter((a) => !a).length;
      const position = web3.Keypair.generate().publicKey; // never signed for
      const ixs = await buildWideDeployInstructions({
        sdk, BN, web3, pool, position, user, minBinId, maxBinId, slippage: 5,
        totalXAmount: new BN(baseRaw), totalYAmount: new BN(Math.floor(Number(sol) * 1e9)),
        strategyType: sdk.StrategyType[{ spot: "Spot", curve: "Curve", bid_ask: "BidAsk" }[shape]],
      });
      const { out, account } = await simulate(ixs, user, position.toBase58());
      if (account) {
        const data = Buffer.from(account.data[0], "base64");
        const p = pool.program.coder.accounts.decode("positionV2", data);
        Object.assign(out, { account_bytes: data.length, rent_sol: account.lamports / 1e9, rent_expected: positionRentSol(bins), as_asked: p.lowerBinId === minBinId && p.upperBinId === maxBinId });
      }
      return { txs: 1, bin_arrays: idx.length, new_arrays: missing, new_arrays_sol: Number((missing * sdk.BIN_ARRAY_FEE).toFixed(4)), ...out };
    });
  }
}

async function openPosition() {
  const key = new web3.PublicKey(address);
  const info = await conn.getAccountInfo(key);
  if (!info) throw new Error("position account not found");
  const pool = await DLMM.create(conn, new web3.PublicKey(info.data.subarray(8, 40)));
  const owner = new web3.PublicKey(info.data.subarray(40, 72));
  const t0 = performance.now();
  const { positionData: pd } = await pool.getPosition(key);
  const width = pd.upperBinId - pd.lowerBinId + 1;
  console.log(`position ${address} range ${pd.lowerBinId}..${pd.upperBinId} (${width} bins, account ${info.data.length} bytes), active ${pool.lbPair.activeId}, SOL leg ${(Number(pd.totalYAmount) / 1e9).toFixed(4)}, base raw ${pd.totalXAmount}, read ${Math.round(performance.now() - t0)} ms`);
  return { key, pool, owner, pd, width };
}

async function straddle() {
  const { key, pool, owner, pd, width } = await openPosition();
  const pairs = (rest[0] || "34:34,60:60,80:80,100:60").split(",").map((s) => s.split(":").map(Number));
  for (const [below, above] of pairs) {
    await line({ from_bins: width, to_bins: below + above + 1, pair: `${below}:${above}` }, async () => {
      const share = straddleBaseShare(below, above, pool.lbPair.binStep);
      const resp = await simulateExplicitRange({ sdk, BN, pool, positionAddress: key, positionData: pd, range: { below, above }, xWithdrawBps: 100, yWithdrawBps: Math.round(share * 10000), strategyType: 0 });
      const { initBinArrayInstructions, rebalancePositionInstruction } = await pool.rebalancePosition(resp, new BN(3), owner, 100);
      const { out, account } = await simulate([...initBinArrayInstructions, ...rebalancePositionInstruction], owner, address);
      if (account) out.account_bytes = Buffer.from(account.data[0], "base64").length;
      return { new_arrays: resp.binArrayCount, rent_delta_sol: Number(resp.simulationResult.rentalCostLamports) / 1e9, ...out };
    });
  }
}

async function close() {
  const { key, pool, owner, pd, width } = await openPosition();
  const keys = new Set(sdk.getBinArrayKeysCoverage(new BN(pd.lowerBinId), new BN(pd.upperBinId), pool.pubkey, pool.program.programId).map(String));
  const account = await conn.getAccountInfo(key);
  const [arrays, clock] = [await conn.getMultipleAccountsInfo([...keys].map((k) => new web3.PublicKey(k))), await conn.getAccountInfo(web3.SYSVAR_CLOCK_PUBKEY)];
  const map = new Map([...keys].map((k, i) => [k, pool.program.coder.accounts.decode("binArray", arrays[i].data)]));
  const t0 = performance.now();
  const ROUNDS = 20;
  for (let i = 0; i < ROUNDS; i++) await DLMM.processPosition(pool.program, pool.lbPair, sdk.ClockLayout.decode(clock.data), sdk.wrapPosition(pool.program, key, account), pool.tokenX.mint, pool.tokenY.mint, undefined, undefined, map);
  console.log(JSON.stringify({ valuation: "one read", bins: width, account_keys: keys.size + 2, processPosition_ms: Number(((performance.now() - t0) / ROUNDS).toFixed(1)) }));
  const res = await pool.removeLiquidity({ user: owner, position: key, fromBinId: pd.lowerBinId, toBinId: pd.upperBinId, bps: new BN(10000), shouldClaimAndClose: true });
  const txs = Array.isArray(res) ? res : [res];
  for (const [i, tx] of txs.entries()) await line({ close: `sdk ${i + 1}/${txs.length}` }, async () => (await simulate(tx.instructions, owner, address)).out);
  const merged = mergeCloseInstructions({ sdk, BN, web3, pool, txs });
  if (merged) await line({ close: "one transaction" }, async () => { const { out, account: left } = await simulate(merged, owner, address); return { ...out, closed: out.ok && !(left?.lamports > 0) }; });
}

({ deploy, straddle, close })[mode]().then(() => process.exit(0), (e) => { console.log(`probe failed: ${mask(e)}`); process.exit(1); });
