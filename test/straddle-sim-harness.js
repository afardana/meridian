// Runs the real straddlePositionInPlace of ONE checkout against an in-memory pool: the real SDK
// strategy and simulation code, with fakes only for the chain, the wallet, Jupiter and the send.
// The source hooks replace a few helpers of tools/dlmm.js / tools/wallet.js while loading, so the
// production files need no test seam. No network, no key, no transaction.
import { registerHooks } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import BN from "bn.js";
import { Keypair, PublicKey, TransactionInstruction } from "@solana/web3.js";

const POOL = new PublicKey("6ZTujq6BZiAyxmsXKg5vMQfAtyd9SqLGwbmnTZ2aW1aA").toBase58();
export const MINT = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
const SOL = "So11111111111111111111111111111111111111112";
const DEC_X = 6;

let hooked = false;
/** Install the source hooks for `root` (once per process, before its modules are imported). */
export function hookTree(root, extra = {}) {
  if (hooked) return;
  hooked = true;
  const stub = (src, head, name) => {
    if (!src.includes(head)) throw new Error(`harness: ${head} not found`);
    return src.replace(head, `${head.slice(0, head.indexOf("("))}(...__a) { return globalThis.__SIM.${name}(...__a); }\n${head.replace(/^export /, "").replace(/function (\w+)/, "function __orig_$1")}`);
  };
  const edits = {
    "tools/dlmm.js": (s) => ["async function getPool(", "async function sendAndConfirmWithRetry(", "function getConnection(", "function getWallet(", "function sleep(", "export async function getMyPositions("]
      .reduce((acc, h) => stub(acc, h, /function (\w+)/.exec(h)[1]), s),
    "tools/wallet.js": (s) => ["export async function getWalletBalances(", "export async function getSwapQuote(", "export async function swapToken("]
      .reduce((acc, h) => stub(acc, h, /function (\w+)/.exec(h)[1]), s),
    ...extra,
  };
  const byUrl = Object.fromEntries(Object.entries(edits).map(([f, fn]) => [pathToFileURL(path.join(root, f)).href, fn]));
  registerHooks({
    load(url, context, next) {
      const r = next(url, context);
      const fn = byUrl[url];
      return fn ? { ...r, source: fn(String(r.source)) } : r;
    },
  });
}

/**
 * One position and its pool. `opts`: lower, upper, active, binStep, sol, base (whole tokens), feeSol,
 * wallet { sol, base }, missingArrays [indexes], impact (0.01 = 1 %), quote (fn), swap (fn),
 * landed (true = the send returns the transaction's reserve balances, as in production), moveAfter { A: +bins, B: +bins }, fail { "straddle:withdraw": [Error|fn, …], "straddle:deposit": […] }.
 */
export async function createSim(root, opts = {}) {
  const imp = (f) => import(pathToFileURL(path.join(root, f)).href);
  const sdk = await import("@meteora-ag/dlmm");
  const DLMM = sdk.default;
  const o = { lower: -500, upper: -431, active: -420, binStep: 100, sol: 1, base: 0, feeSol: 0, wallet: { sol: 0.5, base: 0 }, missingArrays: [], impact: 0.01, moveAfter: {}, fail: {}, ...opts };
  const position = Keypair.generate().publicKey.toBase58();
  const owner = Keypair.generate();
  const poolPk = new PublicKey(POOL);
  const w = { ...o.wallet };
  const acct = { lower: o.lower, upper: o.upper, y: Math.round(o.sol * 1e9), x: Math.round(o.base * 10 ** DEC_X), feeY: Math.round(o.feeSol * 1e9), feeX: 0 };
  let active = o.active;
  const sent = [];
  const swaps = [];
  let last = null;

  const price = () => Math.pow(1 + o.binStep / 1e4, active) * 10 ** (DEC_X - 9); // SOL per whole base token
  const lbPair = () => ({
    activeId: active, binStep: o.binStep, tokenXMint: new PublicKey(MINT), tokenYMint: new PublicKey(SOL), rewardInfos: [],
    parameters: { baseFactor: 10000, filterPeriod: 30, decayPeriod: 600, reductionFactor: 5000, variableFeeControl: 0, maxVolatilityAccumulator: 150000, baseFeePowerFactor: 0, protocolShare: 500 },
    vParameters: { volatilityAccumulator: 0, volatilityReference: 0, indexReference: active, lastUpdateTimestamp: new BN(0) },
  });
  const positionData = () => {
    const width = acct.upper - acct.lower + 1;
    // All in the lowest bin: only the totals matter to a full withdrawal.
    const bins = Array.from({ length: width }, (_, i) => ({
      binId: acct.lower + i, price: "1", pricePerToken: "1",
      positionXAmount: i ? "0" : String(acct.x), positionYAmount: i ? "0" : String(acct.y),
      positionFeeXAmount: i ? "0" : String(acct.feeX), positionFeeYAmount: i ? "0" : String(acct.feeY), positionRewardAmount: ["0", "0"],
    }));
    return { lowerBinId: acct.lower, upperBinId: acct.upper, totalXAmount: String(acct.x), totalYAmount: String(acct.y), feeX: new BN(acct.feeX), feeY: new BN(acct.feeY), owner: owner.publicKey, positionBinData: bins };
  };
  const missing = new Set(o.missingArrays.map((i) => sdk.deriveBinArray(poolPk, new BN(i), new PublicKey(sdk.LBCLMM_PROGRAM_IDS["mainnet-beta"]))[0].toBase58()));
  const programId = new PublicKey(sdk.LBCLMM_PROGRAM_IDS["mainnet-beta"]);
  const connection = {
    ...(o.simulate ? { getLatestBlockhash: async () => ({ blockhash: "11111111111111111111111111111111" }), simulateTransaction: o.simulate } : {}), // compute check of wide accounts
    getMinimumBalanceForRentExemption: async (n) => 890880 + n * 6960,
    getMultipleAccountsInfo: async (keys) => keys.map((k) => (missing.has(k.toBase58()) ? null : { data: Buffer.alloc(0) })),
    getParsedAccountInfo: async () => ({ value: { data: { parsed: { info: { decimals: DEC_X, extensions: [] } } } } }),
    getAccountInfo: async () => ({ data: Buffer.from(JSON.stringify(acct)) }),
    getSignatureStatuses: async () => ({ value: [null] }),
    getTransaction: async () => ({ meta: { logMessages: ["Program log: insufficient funds"], err: { InstructionError: [2, { Custom: 1 }] } } }),
  };
  sdk.RebalancePosition.create = async (p) => new sdk.RebalancePosition(p.positionAddress, p.positionData, lbPair(), null, true, true, new BN(1_700_000_000));
  const pool = Object.create(DLMM.prototype);
  Object.assign(pool, {
    pubkey: poolPk, program: { programId, provider: { connection } }, lbPair: lbPair(),
    tokenX: { publicKey: new PublicKey(MINT), mint: { decimals: DEC_X } }, tokenY: { publicKey: new PublicKey(SOL), mint: { decimals: 9 } },
    getPosition: async () => ({ positionData: positionData() }),
    getActiveBin: async () => ({ binId: active, price: String(price()), pricePerToken: String(price()) }),
    rebalancePosition: async (resp) => {
      last = resp;
      return { initBinArrayInstructions: [], rebalancePositionInstruction: [new TransactionInstruction({ programId, keys: [], data: Buffer.alloc(0) })] };
    },
  });
  /** What the program does with a landed RebalanceLiquidity. */
  const land = (resp) => {
    const s = resp.simulationResult;
    const v = (b) => Number(b.toString());
    acct.lower = resp.rebalancePosition.lowerBinId.toNumber(); acct.upper = resp.rebalancePosition.upperBinId.toNumber();
    w.sol += (v(s.actualAmountYWithdrawn) - v(s.actualAmountYDeposited)) / 1e9;
    w.sol -= v(s.rentalCostLamports) / 1e9; // rent of a resized account, paid by / returned to the wallet
    w.base += (v(s.actualAmountXWithdrawn) - v(s.actualAmountXDeposited)) / 10 ** DEC_X;
    acct.y = v(s.amountYDeposited); acct.x = v(s.amountXDeposited); acct.feeX = 0; acct.feeY = 0;
  };
  /** The confirmed transaction's meta: only the pool's reserves say what the position moved. */
  const landedTx = (resp) => {
    const s = resp.simulationResult;
    const d = (a, b) => BigInt(b.toString()) - BigInt(a.toString());
    const bal = (accountIndex, mint, amount) => ({ accountIndex, owner: POOL, mint, uiTokenAmount: { amount: String(amount) } });
    const R0 = 10n ** 15n;
    return { meta: { err: null, preTokenBalances: [bal(3, MINT, R0), bal(4, SOL, R0)], postTokenBalances: [bal(3, MINT, R0 + d(s.actualAmountXWithdrawn, s.actualAmountXDeposited)), bal(4, SOL, R0 + d(s.actualAmountYWithdrawn, s.actualAmountYDeposited))] } };
  };
  const tries = {};
  globalThis.__SIM = {
    getPool: async () => { pool.lbPair = lbPair(); return pool; },
    getWallet: () => owner,
    getConnection: () => connection,
    sleep: async () => {},
    getMyPositions: async () => ({ positions: [] }),
    sendAndConfirmWithRetry: async (_c, _tx, _s, label) => {
      const resp = last;
      const stage = label === "straddle:withdraw" ? "A" : "C";
      const n = (tries[label] = (tries[label] || 0) + 1);
      const deposit = resp.simulationResult.depositParams[0];
      sent.push({ label, range: [resp.rebalancePosition.lowerBinId.toNumber(), resp.rebalancePosition.upperBinId.toNumber()], delta: [deposit.minDeltaId, deposit.maxDeltaId], x: resp.simulationResult.amountXDeposited.toString(), y: resp.simulationResult.amountYDeposited.toString(), new_arrays: resp.binArrayCount });
      const f = o.fail[label]?.[n - 1];
      if (f) { const e = typeof f === "function" ? f({ land: () => land(resp), acct }) : f; if (e) throw e; } else land(resp);
      active += o.moveAfter[stage] || 0;
      return { txHash: `${label}#${n}`, fee: 5000, tx: o.landed ? landedTx(resp) : null };
    },
    getWalletBalances: async () => (o.balances ? o.balances(w) : { sol: w.sol, tokens: [{ mint: MINT, balance: w.base }] }),
    getSwapQuote: async (q) => (o.quote ? o.quote(q, { price: price() }) : { out_amount: String(Math.floor((q.amount / price()) * (1 - o.impact) * 10 ** DEC_X)) }),
    swapToken: async (s) => {
      swaps.push({ input: s.input_mint === SOL ? "SOL" : "BASE", amount: s.amount });
      if (o.swap) return o.swap(s, { w, price: price() });
      if (s.input_mint === SOL) { w.sol -= s.amount; w.base += (s.amount / price()) * (1 - o.impact); } else { w.base -= s.amount; w.sol += s.amount * price() * (1 - o.impact); }
      active += o.moveAfter.B || 0;
      return { success: true };
    },
  };
  const S = await imp("state.js");
  await S.ensureStateInitialized();
  S.trackPosition({ position, pool: POOL, pool_name: "SIM-SOL", amount_sol: o.sol, initial_value_usd: o.sol, strategy: "spot", bin_range: { min: o.lower, max: o.upper }, active_bin: o.active, bin_step: o.binStep, base_mint: MINT });
  return {
    position, sent, swaps, wallet: w, acct, S, price, sdk, pool, positionData,
    dlmm: await imp("tools/dlmm.js"), config: (await imp("config.js")).config,
    active: () => active,
  };
}
