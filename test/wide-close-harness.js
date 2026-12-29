// Runs the real closePosition (through the real executor) against an in-memory position account: real
// close instructions of the SDK's program, fakes only for the chain, the wallet and the send.
// No network, no key, no transaction. Used by test/wide-range-close.test.js and test/wide-range.test.js.
import { registerHooks } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as web3 from "@solana/web3.js";
import BN from "bn.js";
import bs58 from "bs58";
import * as sdk from "@meteora-ag/dlmm";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const SOL = "So11111111111111111111111111111111111111112";
export const MINT = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
export const POOL = "6ZTujq6BZiAyxmsXKg5vMQfAtyd9SqLGwbmnTZ2aW1aA";
const BLOCKHASH = "11111111111111111111111111111111";
const key = (b) => new web3.PublicKey(Buffer.alloc(32, b));

/** What the SDK's removeLiquidity builds: one transaction per 70 bins. */
export async function chunkTxs({ program, pool, user, position, lower, upper, reward = false }) {
  const txs = [];
  for (const { lowerBinId: lo, upperBinId: hi } of sdk.chunkBinRange(lower, upper)) {
    const arrays = sdk.getBinArrayAccountMetasCoverage(new BN(lo), new BN(hi), pool, program.programId);
    const common = { position, lbPair: pool, reserveX: key(10), reserveY: key(11), tokenXMint: key(12), tokenYMint: key(13), userTokenX: key(14), userTokenY: key(15), memoProgram: sdk.MEMO_PROGRAM_ID, sender: user };
    const ixs = [
      await program.methods.removeLiquidityByRange2(lo, hi, 10000, { slices: [] }).accountsPartial({ ...common, binArrayBitmapExtension: program.programId, tokenXProgram: key(16), tokenYProgram: key(16) }).remainingAccounts(arrays).instruction(),
      await program.methods.claimFee2(lo, hi, { slices: [] }).accountsPartial({ ...common, tokenProgramX: key(16), tokenProgramY: key(16) }).remainingAccounts(arrays).instruction(),
      ...(reward ? [await program.methods.claimReward2(new BN(1), lo, hi, { slices: [] }).accountsPartial({ lbPair: pool, sender: user, position, rewardVault: key(17), rewardMint: key(18), tokenProgram: key(16), userTokenAccount: key(19), memoProgram: sdk.MEMO_PROGRAM_ID }).remainingAccounts(arrays).instruction()] : []),
      await program.methods.closePositionIfEmpty().accountsPartial({ rentReceiver: user, position, sender: user }).instruction(),
    ];
    txs.push(new web3.Transaction({ blockhash: BLOCKHASH, lastValidBlockHeight: 1, feePayer: user }).add(web3.ComputeBudgetProgram.setComputeUnitLimit({ units: 1 }), ...ixs));
  }
  return txs;
}

/** Call once per process, before the bot's modules are imported anywhere. */
export async function loadBot(userConfig) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wide-close-"));
  fs.writeFileSync(path.join(dir, "user-config.json"), JSON.stringify(userConfig));
  const wallet = web3.Keypair.fromSeed(Buffer.alloc(32, 7));
  Object.assign(process.env, { MERIDIAN_DATA_DIR: dir, PERSIST_BACKEND: "json", DRY_RUN: "false", RPC_URL: "http://127.0.0.1:9", TELEGRAM_BOT_TOKEN: "", OPENAI_API_KEY: "mock", WALLET_PRIVATE_KEY: bs58.encode(wallet.secretKey) });
  const stub = (src, head) => {
    if (!src.includes(head)) throw new Error(`harness: ${head} not found`);
    const name = /function (\w+)/.exec(head)[1];
    return src.replace(head, `${head.slice(0, head.indexOf("("))}(...__a) { return globalThis.__WC.${name}(...__a); }\n${head.replace(/^export /, "").replace(/function (\w+)/, "function __orig_$1")}`);
  };
  const edits = {
    "tools/dlmm.js": ["async function getPool(", "async function sendAndConfirmWithRetry(", "function getConnection(", "function sleep(", "export async function getMyPositions("],
    "tools/wallet.js": ["export async function getWalletBalances(", "export async function readWalletMintBalance(", "export async function swapToken(", "export async function getSwapQuote("],
    "telegram.js": ["export async function notifySwap("],
  };
  const byUrl = Object.fromEntries(Object.entries(edits).map(([f, heads]) => [pathToFileURL(path.join(ROOT, f)).href, heads]));
  registerHooks({ load(url, ctx, next) { const r = next(url, ctx); return byUrl[url] ? { ...r, source: byUrl[url].reduce(stub, String(r.source)) } : r; } });
  globalThis.fetch = async () => { throw new Error("offline"); };
  globalThis.setTimeout = ((real) => (fn, ms, ...a) => real(fn, Math.min(ms ?? 0, 5), ...a))(globalThis.setTimeout);
  const imp = (f) => import(pathToFileURL(path.join(ROOT, f)).href);
  const S = await imp("state.js");
  await S.ensureStateInitialized();
  return { dir, wallet, S, executor: await imp("tools/executor.js"), dlmm: await imp("tools/dlmm.js"), lessons: await imp("lessons.js"), config: (await imp("config.js")).config };
}

/**
 * One open position whose bins all hold liquidity. `send`: per send "ok" (default), an Error (nothing
 * lands) or { landed: true, error }. `row`: what the last position scan said (the pre-close cache).
 */
export function createPosition(bot, { lower, upper, send = [], row = null, simulate = null, tracked = {}, track = true }) {
  const position = web3.Keypair.generate().publicKey.toBase58();
  const conn = {
    commitment: "confirmed",
    getLatestBlockhash: async () => ({ blockhash: BLOCKHASH, lastValidBlockHeight: 9 }),
    simulateTransaction: async (...a) => (simulate ? simulate(...a) : { value: { err: null, unitsConsumed: 900_000 } }),
    getAccountInfo: async () => (sim.closed ? null : { data: Buffer.from(JSON.stringify([...sim.bins])) }),
    getSignatureStatuses: async (sigs) => ({ value: sigs.map((s) => sim.statuses[s] ?? null) }),
    getSlot: async () => 500,
    getBalance: async () => 5e9,
  };
  const program = sdk.createProgram(conn);
  const poolPk = new web3.PublicKey(POOL);
  const sim = { position, closed: false, bins: new Set(Array.from({ length: upper - lower + 1 }, (_, i) => lower + i)), sent: [], swaps: [], notices: [], statuses: {}, base: 0, conn };
  const removeHead = Buffer.from(sdk.IDL.instructions.find((i) => i.name === "remove_liquidity_by_range2").discriminator).toString("hex");
  const rangeOf = (tx) => { const d = Buffer.from(tx.instructions.find((i) => Buffer.from(i.data.subarray(0, 8)).toString("hex") === removeHead).data); return [d.readInt32LE(8), d.readInt32LE(12)]; };
  const land = ([lo, hi]) => {
    for (const b of [...sim.bins]) if (b >= lo && b <= hi) { sim.bins.delete(b); sim.base += 1; }
    if (!sim.bins.size) sim.closed = true;
  };
  const pool = {
    pubkey: poolPk, program, tokenX: { mint: { decimals: 6 } }, tokenY: { mint: { decimals: 9 } },
    lbPair: { activeId: lower + 5, binStep: 100, tokenXMint: new web3.PublicKey(MINT), tokenYMint: new web3.PublicKey(SOL) },
    getActiveBin: async () => ({ binId: lower + 5 }),
    getPosition: async () => {
      if (sim.closed) throw new Error("Position account not found");
      return { positionData: { lowerBinId: lower, upperBinId: upper, totalXAmount: String(sim.bins.size * 1e6), feeX: new BN(0), positionBinData: Array.from({ length: upper - lower + 1 }, (_, i) => ({ binId: lower + i, positionLiquidity: sim.bins.has(lower + i) ? "1" : "0" })) } };
    },
    // As the SDK: from the first to the last bin that still holds something.
    removeLiquidity: async ({ user }) => chunkTxs({ program, pool: poolPk, user, position: new web3.PublicKey(position), lower: Math.min(...sim.bins), upper: Math.max(...sim.bins) }),
    closePosition: async () => { throw new Error("not empty"); },
  };
  globalThis.__WC = {
    getPool: async () => pool, getConnection: () => conn, sleep: async () => {},
    getMyPositions: async () => ({ positions: [] }),
    getWalletBalances: async () => ({ sol: 1, tokens: sim.base > 0 ? [{ mint: MINT, symbol: "WR", balance: sim.base, usd: sim.base }] : [], sol_price: 100 }),
    readWalletMintBalance: async () => ({ balance: sim.base, amount_raw: String(sim.base * 1e6), decimals: 6, slot: 1000 }),
    getSwapQuote: async () => { throw new Error("no quote"); },
    notifySwap: async (m) => { sim.notices.push(m); },
    swapToken: async (a) => { sim.swaps.push(a); const sold = sim.base; sim.base = 0; return { success: true, tx: "swap", amount_in: sold, amount_out: 1 }; },
    sendAndConfirmWithRetry: async (_c, tx, _s, label) => {
      const range = rangeOf(tx);
      const step = send[sim.sent.length] ?? "ok";
      sim.sent.push({ label, range });
      if (step === "ok" || step.landed) land(range);
      if (step !== "ok") throw step.error ?? step;
      return { txHash: `tx${sim.sent.length}`, fee: 5000, slot: 900 };
    },
  };
  sim.row = row;
  if (!track) return sim;
  bot.S.trackPosition({ position, pool: POOL, pool_name: "WR-SOL", strategy: "spot", bin_range: { min: lower, max: upper, bins_below: upper - lower, bins_above: 0 }, amount_sol: 2, base_mint: MINT, bin_step: 100, active_bin: upper });
  Object.assign(bot.S.getTrackedPosition(position), { deployed_at: new Date(Date.now() - 3 * 3_600_000).toISOString(), ...tracked });
  return sim;
}
