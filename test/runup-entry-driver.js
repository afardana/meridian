// deploy_position of ONE checkout, end to end through the real executor and the real deployPosition,
// against an in-memory pool and wallet (used by test/runup-entry.test.js). Fakes: the chain, the wallet,
// Jupiter, the send, and the check that looks for a landed deploy after a failed send. No network, no
// key, no transaction. As a script it writes a set of plain deploys as JSON, so an older tree can be
// compared:  node test/runup-entry-driver.js <cfg.json>   cfg = { root, out, modes: [...] }
import { registerHooks } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import bs58 from "bs58";
import { Keypair, PublicKey } from "@solana/web3.js";

process.env.OPENAI_API_KEY = "mock-key";
process.env.PERSIST_BACKEND = "json";
process.env.TELEGRAM_BOT_TOKEN = "";
process.env.RPC_URL = "http://127.0.0.1:9";
process.env.DRY_RUN = "false";

export const POOL = "ATe287quS14THv5SjdCbXvBhNaPHepoytjdhHCJJ8Syd";
export const MINT = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
export const SOL = "So11111111111111111111111111111111111111112";
export const DEC = 6;
const EVENT = Buffer.from([0xe4, 0x45, 0xa5, 0x2e, 0x51, 0xcb, 0x9a, 0x1d, 31, 94, 125, 90, 227, 52, 61, 186]);
const DLMM_PROGRAM = "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo";

let S = null; // the scenario running now
const rec = () => S.log;

function hook(root) {
  const stub = (src, head) => {
    if (!src.includes(head)) throw new Error(`driver: ${head} not found`);
    const name = /function (\w+)/.exec(head)[1];
    return src.replace(head, `${head.slice(0, head.indexOf("("))}(...__a) { return globalThis.__RUNUP.${name}(...__a); }\n${head.replace(/^export /, "").replace(/function (\w+)/, "function __orig_$1")}`);
  };
  const edits = {
    "tools/dlmm.js": ["async function getPool(", "async function sendAndConfirmWithRetry(", "function getConnection(", "function getWallet(", "async function recoverLandedDeploy(", "export async function getMyPositions("],
    "tools/wallet.js": ["export async function getWalletBalances(", "export async function getSwapQuote(", "export async function swapToken(", "export async function readWalletMintBalance("],
  };
  const byUrl = Object.fromEntries(Object.entries(edits).map(([f, heads]) => [pathToFileURL(path.join(root, f)).href, heads]));
  registerHooks({ load(url, context, next) {
    const r = next(url, context);
    return byUrl[url] ? { ...r, source: byUrl[url].reduce(stub, String(r.source)) } : r;
  } });
}

const wallet = Keypair.fromSeed(Uint8Array.from({ length: 32 }, (_, i) => i + 1));
const W = wallet.publicKey.toBase58();

globalThis.__RUNUP = {
  getWallet: () => wallet,
  getConnection: () => ({
    getMultipleAccountsInfo: async (keys) => keys.map((_, i) => (S.missingArray?.(i) ? null : { data: Buffer.alloc(0) })),
    getParsedAccountInfo: async () => ({ value: { data: { parsed: { info: { decimals: DEC, extensions: S.feeBps ? [{ extension: "transferFeeConfig", state: { newerTransferFee: { transferFeeBasisPoints: S.feeBps } } }] : [] } } } } }),
  }),
  getPool: async () => S.pool,
  getMyPositions: async () => S.positions ?? { positions: [], total_positions: 0 },
  getWalletBalances: async () => ({ sol: S.sol, sol_price: 100, tokens: [] }),
  getSwapQuote: async (a) => { rec().push(["quote", a.amount, a.skip_taker === true]); return S.quote ? S.quote(a) : { out_amount: Math.floor((a.amount / S.price()) * (1 - S.impact / 100) * 10 ** DEC) }; },
  readWalletMintBalance: async (mint, o = {}) => {
    const n = S.reads++;
    const r = S.read?.(n, o);
    if (r !== undefined) { if (r instanceof Error) throw r; return r; }
    return S.reading();
  },
  swapToken: async (a) => {
    const buy = a.input_mint === SOL;
    rec().push([buy ? "buy" : "sell", buy ? a.amount : String(a.amount_raw), a.slippage_bps ?? null]);
    const over = (buy ? S.buy : S.sell)?.(a);
    if (over) return over;
    return buy ? S.landBuy(a.amount) : S.landSell(BigInt(a.amount_raw));
  },
  sendAndConfirmWithRetry: async (_conn, tx, _signers, label, _retries, opts) => {
    rec().push(["send", label]);
    if (S.sendError) throw S.sendError;
    return S.landDeposit(tx, opts?.keepTx === true);
  },
  recoverLandedDeploy: async (a) => { rec().push(["recover"]); return S.recover ? S.recover(a) : null; },
};

/** o: active, binStep, change, tvl, sol, impact, pre (raw base held), feeBps + the overrides used above. */
export function scenario(o = {}) {
  const s = {
    active: -420, binStep: 100, change: 31, tvl: 250_000, sol: 10, impact: 1, base: 0n, feeBps: 0, moves: [], log: [], reads: 0, builds: [], slot: 1000, ...o,
  };
  s.price = () => Math.pow(1 + s.binStep / 1e4, s.active) * 10 ** (DEC - 9);
  s.reading = () => (s.base > 0n
    ? { balance: Number(s.base) / 10 ** DEC, amount_raw: s.base.toString(), decimals: DEC, behind: false, slot: s.slot }
    : { balance: 0, behind: false, slot: s.slot });
  s.landBuy = (sol, extra = {}) => {
    const got = BigInt(Math.floor((sol / s.price()) * (1 - s.impact / 100) * 10 ** DEC));
    s.base += got; s.sol -= sol; s.slot += 10; s.bought = got;
    return { success: true, tx: "BUYSIG", amount_out: String(got), amount_out_landed: Number(got), amount_out_source: "tx_meta", gas_cost_sol: 0.00001, ...extra };
  };
  s.landSell = (raw) => {
    const out = Math.floor((Number(raw) / 10 ** DEC) * s.price() * 0.99 * 1e9);
    s.base -= raw; s.sol += out / 1e9; s.slot += 10;
    return { success: true, tx: "SELLSIG", amount_out: String(out), amount_out_landed: out, amount_out_source: "tx_meta", gas_cost_sol: 0.00001 };
  };
  s.landDeposit = (tx, keepTx) => {
    const pre = s.base, x = BigInt(tx.x) - BigInt(Math.floor(Number(tx.x) * (s.untaken ?? 0)));
    s.base -= x; s.sol -= Number(tx.y) / 1e9; s.slot += 10; s.deposited = x;
    const ev = Buffer.alloc(132); EVENT.copy(ev, 0); new PublicKey(tx.position).toBuffer().copy(ev, 80); ev.writeInt32LE(s.landedBin ?? s.active, 128);
    const tok = (amount) => [{ accountIndex: 1, mint: MINT, owner: W, uiTokenAmount: { amount: amount.toString() } }];
    const landed = { meta: { err: null, fee: 7000, preTokenBalances: tok(pre), postTokenBalances: tok(s.base), innerInstructions: [{ index: 0, instructions: [{ programIdIndex: 2, data: bs58.encode(ev) }] }] },
      transaction: { message: { staticAccountKeys: [W, MINT, DLMM_PROGRAM] } } };
    return { txHash: "DEPOSITSIG", fee: 7000, slot: s.slot, ...(keepTx ? { tx: s.txUnread ? null : landed } : {}) };
  };
  s.pool = {
    pubkey: new PublicKey(POOL), lbPair: { activeId: s.active, binStep: s.binStep, tokenXMint: new PublicKey(MINT), tokenYMint: new PublicKey(SOL), parameters: { baseFactor: 10000 } },
    refetchStates: async () => { s.active += s.moves.shift() ?? 0; s.pool.lbPair.activeId = s.active; },
    initializePositionAndAddLiquidityByStrategy: async (a) => {
      const b = { x: a.totalXAmount.toString(), y: a.totalYAmount.toString(), min: a.strategy.minBinId, max: a.strategy.maxBinId, type: a.strategy.strategyType, slippage: a.slippage };
      s.builds.push(b);
      return { ...b, position: a.positionPubKey.toString() };
    },
  };
  return s;
}

export const detail = (s) => ({
  pool_address: POOL, name: "X-SOL", pool_type: "dlmm", token_x: { symbol: "X", address: MINT, market_cap: 1e6 }, token_y: { symbol: "SOL", address: SOL },
  tvl: s.tvl, active_tvl: s.tvl, volume: s.tvl * 2, fee_active_tvl_ratio: 0.9, swap_count: 6000, base_token_holders: 1500, volatility: 2.1,
  dlmm_params: { bin_step: s.binStep }, pool_price_change_pct: s.change,
});

/** Load the tree at `root` → { config, state, run(scenario, args, opts) }. Once per process. */
export async function loadTree(dir) {
  const root = fs.realpathSync(dir); // modules load under their real path
  hook(root);
  process.env.WALLET_PRIVATE_KEY = bs58.encode(wallet.secretKey);
  const imp = (f) => import(pathToFileURL(path.join(root, f)).href);
  const { config } = await imp("config.js");
  const executor = await imp("tools/executor.js");
  const state = await imp("state.js");
  globalThis.fetch = async (url) => {
    if (!String(url).includes("pool-discovery-api")) throw new Error("no network in tests");
    return { ok: true, status: 200, statusText: "OK", headers: new Headers(), json: async () => ({ data: [detail(S)], total: 1 }) };
  };
  Object.assign(config.screening, {
    timeframe: "1h", minTvl: 100_000, maxTvl: 800_000, minBinStep: 80, maxBinStep: 125, minTxPerMin: 2, minVolumeTvlRatio: 0.05, minFeeActiveTvlRatio: 0.05,
    scoutTierEnabled: false, degenLaneMode: "off", topPerformersEnabled: false, pumpGateMode: "off", feeEdgeGateMode: "off", reentryGateMode: "off", postStopCooldownMode: "off",
  });
  Object.assign(config.management, { deployAmountSol: 0.4, gasReserve: 0.2, harvestStraddleMaxImpactPct: 2, harvestStraddleHeadroomBps: 100, degenLaneMode: "off" });
  Object.assign(config.risk, { maxPositions: 3, maxDeployAmount: 50 });
  Object.assign(config.strategy, { strategy: "spot", minBinsBelow: 60, maxBinsBelow: 69, defaultBinsBelow: 65 });
  if (config.darwin) config.darwin.enabled = false;
  const ARGS = { pool_address: POOL, pool_name: "X-SOL", amount_y: 1, bins_below: 62, bins_above: 0, strategy: "spot", bin_step: 100, volatility: 2.1, fee_tvl_ratio: 0.9 };
  return {
    config, state, executor, imp,
    async run(s, args = {}, opts = { defaultRange: true }) {
      S = s;
      const res = await executor.executeTool("deploy_position", { ...ARGS, ...args }, opts);
      const row = res?.position ? state.getTrackedPosition(res.position) : null;
      return { res, row, log: s.log, builds: s.builds, s };
    },
  };
}

// ── As a script: plain deploys, normalised, for the comparison with an older tree ──
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const cfg = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
  const lines = [];
  console.error = (...a) => { lines.push(a.join(" ")); }; // logger.js writes there
  const T = await loadTree(cfg.root);
  const cases = [
    [{}, {}], [{ change: 5 }, {}], [{ change: null }, {}], [{ change: 80 }, { conviction: "low" }], [{ change: 40 }, { shape: "bidask" }],
    [{ change: 40 }, { bins_above: 5 }], [{ change: 40 }, { amount_x: 3 }], [{ change: 40, sol: 0.5 }, {}], [{ change: 40, tvl: 50_000 }, {}],
    [{ change: 40, sendError: new Error("Simulation failed: custom program error: 0x1774") }, {}],
    [{ change: 40, sendError: new Error("boom") }, {}], [{ change: 40, positions: { positions: [], error: "rpc" } }, {}],
    [{ change: 40, positions: { positions: [{ pool: "OTHER", base_mint: MINT }] } }, {}],
  ];
  const out = {};
  for (const mode of cfg.modes) {
    T.config.screening.runupEntryMode = mode;
    out[mode] = [];
    for (const [o, a] of cases) {
      const from = lines.length;
      const r = await T.run(scenario(o), a, {});
      const viaCycle = await T.run(scenario(o), a, { defaultRange: true });
      out[mode].push({ runs: [r, viaCycle].map(({ res, row, log, builds }) => ({ res, row, log, builds })), lines: lines.slice(from) });
    }
  }
  fs.writeFileSync(cfg.out, JSON.stringify(out));
  process.exit(0);
}
