// Driver of test/wide-range.test.js: runs deploy_position through ONE checkout's real executor and
// deployPosition (real SDK instruction building) against an in-memory pool and prints, per case, the
// transaction it would send, the result and the tracked range — plus the screener prompt, the tool
// schemas and what update_config stores. No network, no key, no transaction.
//
// Optional per case (test/wide-for-big.test.js): opts (call context), step (bin step), change (price change %),
// tvl, set ({ section: { key: value } }); `full` in a case also returns the row and every log line.
//
// usage: node test/wide-range-driver.js <tree root> <cases json> <output file>   (MERIDIAN_DATA_DIR with user-config.json)
process.env.OPENAI_API_KEY = "mock-key";
process.env.PERSIST_BACKEND = "json";
process.env.DRY_RUN = "false";
process.env.RPC_URL = "http://127.0.0.1:9";
process.env.TELEGRAM_BOT_TOKEN = "";
import fs from "node:fs";
import path from "node:path";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";
import BN from "bn.js";
import bs58 from "bs58";
import { Keypair, PublicKey } from "@solana/web3.js";

const root = fs.realpathSync(process.argv[2]);
const cases = JSON.parse(process.argv[3]);
const out = { cases: [] };
const lines = [];
console.log = (...a) => { lines.push(a.join(" ")); };
console.error = console.log;

const owner = Keypair.fromSeed(Buffer.alloc(32, 7));
process.env.WALLET_PRIVATE_KEY = bs58.encode(owner.secretKey);
const SOL = "So11111111111111111111111111111111111111112";
const MINT = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
const POOL = "6ZTujq6BZiAyxmsXKg5vMQfAtyd9SqLGwbmnTZ2aW1aA";
const TOKEN = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
let now = {}; // the case running

const stub = (src, head) => {
  if (!src.includes(head)) throw new Error(`driver: ${head} not found`);
  const name = /function (\w+)/.exec(head)[1];
  return src.replace(head, `${head.slice(0, head.indexOf("("))}(...__a) { return globalThis.__WR.${name}(...__a); }\n${head.replace(/^export /, "").replace(/function (\w+)/, "function __orig_$1")}`);
};
const edits = {
  "tools/dlmm.js": ["async function getPool(", "async function sendAndConfirmWithRetry(", "function getConnection(", "function sleep(", "export async function getMyPositions("],
  "tools/wallet.js": ["export async function getWalletBalances("],
};
const byUrl = Object.fromEntries(Object.entries(edits).map(([f, heads]) => [pathToFileURL(path.join(root, f)).href, heads]));
registerHooks({ load(url, ctx, next) { const r = next(url, ctx); return byUrl[url] ? { ...r, source: byUrl[url].reduce(stub, String(r.source)) } : r; } });
const imp = (f) => import(pathToFileURL(path.join(root, f)).href);

const sdk = await import("@meteora-ag/dlmm");
const programId = new PublicKey(sdk.LBCLMM_PROGRAM_IDS["mainnet-beta"]);
const poolPk = new PublicKey(POOL);
const arrayKey = (i) => sdk.deriveBinArray(poolPk, new BN(i), programId)[0].toBase58();
const ARRAYS = new Set(Array.from({ length: 30 }, (_, i) => arrayKey(i - 20)));
const connection = {
  commitment: "confirmed",
  getMultipleAccountsInfo: async (keys) => { const gone = new Set((now.missing || []).map(arrayKey)); return keys.map((k) => (gone.has(k.toBase58()) ? null : { data: Buffer.alloc(0), owner: programId })); },
  getAccountInfo: async (k) => (ARRAYS.has(k.toBase58()) ? { data: Buffer.alloc(0), owner: programId } : null), // bin arrays exist, token accounts do not
  getLatestBlockhash: async () => ({ blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 1 }),
  simulateTransaction: async () => ({ value: { err: null, unitsConsumed: 500_000, logs: [] } }),
  getBalance: async () => Math.round((now.wallet ?? 5) * 1e9),
  getAddressLookupTable: async () => ({ value: null }),
};
const reserve = (b) => new PublicKey(Buffer.alloc(32, b));
const pool = Object.create(sdk.default.prototype);
const lbPair = () => ({ activeId: now.active ?? -420, binStep: now.step ?? 100, tokenXMint: new PublicKey(MINT), tokenYMint: new PublicKey(SOL), reserveX: reserve(3), reserveY: reserve(4), rewardInfos: [], parameters: { baseFactor: 10000 } });
Object.assign(pool, {
  pubkey: poolPk, program: sdk.createProgram(connection), lbPair: lbPair(), rewards: [], opt: {},
  tokenX: { publicKey: new PublicKey(MINT), owner: TOKEN, mint: { decimals: 6 }, transferHookAccountMetas: [] },
  tokenY: { publicKey: new PublicKey(SOL), owner: TOKEN, mint: { decimals: 9 }, transferHookAccountMetas: [] },
  refetchStates: async () => { pool.lbPair = lbPair(); },
});
const HEADS = new Map(sdk.IDL.instructions.map((i) => [Buffer.from(i.discriminator).toString("hex"), i.name]));
const describe = (tx, signers) => {
  const fresh = signers.at(-1).publicKey.toBase58();
  return tx.instructions.map((ix) => ({
    program: ix.programId.toBase58().slice(0, 6), name: HEADS.get(Buffer.from(ix.data.subarray(0, 8)).toString("hex")) ?? null,
    data: Buffer.from(ix.data).toString("hex"),
    keys: ix.keys.map((k) => `${k.pubkey.toBase58() === fresh ? "POSITION" : k.pubkey.toBase58()}${k.isSigner ? "s" : ""}${k.isWritable ? "w" : ""}`),
  }));
};
let sent = [];
globalThis.__WR = {
  getPool: async () => pool, getConnection: () => connection, sleep: async () => {},
  getMyPositions: async () => ({ positions: now.landed && sent.length ? [{ position: sent.at(-1).position, pool: POOL, pair: "WR-SOL", lower_bin: -1, upper_bin: 0 }] : [] }),
  getWalletBalances: async () => ({ sol: now.wallet ?? 5, tokens: [] }),
  sendAndConfirmWithRetry: async (_c, tx, signers, label) => {
    sent.push({ label, position: signers.at(-1).publicKey.toBase58(), ixs: describe(tx, signers) });
    if (now.fail) throw new Error(now.fail);
    return { txHash: `tx${sent.length}`, fee: 5000 };
  },
};
globalThis.setTimeout = ((real) => (fn, ms, ...a) => real(fn, Math.min(ms ?? 0, 5), ...a))(globalThis.setTimeout);
const row = { pool_address: POOL, name: "WR-SOL", pool_type: "dlmm", token_x: { symbol: "WR", address: MINT, market_cap: 1e6 }, token_y: { symbol: "SOL", address: SOL }, tvl: 200_000, active_tvl: 200_000, volume: 400_000, fee_active_tvl_ratio: 0.9, swap_count: 6000, base_token_holders: 1500, volatility: 2.1, dlmm_params: { bin_step: 100 } };
globalThis.fetch = async (url) => {
  if (!String(url).includes("pool-discovery-api")) throw new Error("offline");
  return { ok: true, status: 200, statusText: "OK", headers: new Headers(), json: async () => ({ data: [{ ...row, ...(now.tvl ? { tvl: now.tvl, active_tvl: now.tvl } : {}), ...(now.change != null ? { pool_price_change_pct: now.change } : {}), dlmm_params: { bin_step: now.step ?? 100 } }], total: 1 }) };
};

const { config } = await imp("config.js");
const { executeTool } = await imp("tools/executor.js");
const S = await imp("state.js");
await S.ensureStateInitialized();
Object.assign(config.screening, { degenLaneMode: "off", scoutTierEnabled: false, topPerformersEnabled: false });
for (const c of cases) {
  now = c; sent = []; lines.length = 0;
  for (const [section, o] of Object.entries(c.set ?? {})) Object.assign(config[section], o);
  const res = await executeTool("deploy_position", { pool_address: POOL, pool_name: "WR-SOL", amount_y: 0.5, bin_step: c.step ?? 100, volatility: 2, strategy: "spot", ...c.args }, ...(c.opts ? [c.opts] : []));
  const id = sent.at(-1)?.position;
  const tracked = id ? S.getTrackedPosition(id) : null;
  const text = (v) => (id ? JSON.stringify(v ?? null).split(id).join("POSITION") : JSON.stringify(v ?? null));
  out.cases.push({
    sent: sent.map(({ label, ixs }) => ({ label, ixs })), result: JSON.parse(text(res)), bin_range: tracked?.bin_range ?? null,
    log: lines.filter((l) => /Clamping|narrowed|Bins: |price tolerance/.test(l)).map((l) => l.replace(/^\S*\s*\[?[\dT:.+-]*\]?\s*/, "")),
    ...(c.full ? { row: JSON.parse(text(tracked).replace(/\d{4}-\d\d-\d\dT[\d:.]+(?:Z|[+-]\d\d:\d\d)/g, "T")), all: JSON.parse(text(lines).replace(/\(\d+ms\)/g, "(ms)").replace(/\d{4}-\d\d-\d\dT[\d:.]+(?:Z|[+-]\d\d:\d\d)/g, "T")) } : {}),
  });
  if (tracked) tracked.closed = true;
}
const { buildSystemPrompt } = await imp("prompt.js");
out.prompt = ["SCREENER", "MANAGER", "GENERAL"].map((r) => buildSystemPrompt(r, {}, [], null).replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "T"));
out.tools = JSON.stringify((await imp("tools/definitions.js")).tools);
if (fs.existsSync(path.join(root, "screener-goal.js"))) {
  const G = await imp("screener-goal.js");
  const pool = (o) => ({ name: "A-SOL", pool: POOL, bin_step: 100, fee_pct: 1, fee_active_tvl_ratio: 0.9, volume_window: 9e4, tvl: 2e5, active_tvl: 2e5, volatility: 2.1, mcap: 1e6, price_change_pct: 31, ...o });
  const passing = [{}, { bin_step: 80, price_change_pct: 2 }, { _degenLane: true, tvl: 5e4 }].map((o) => ({ pool: pool(o), sw: null, n: null, ti: null, mem: null }));
  const evidence = G.cycleEvidence(passing);
  out.goals = [1, 4].map((deployAmount) => G.screeningGoal({ strategyBlock: "S", positionsLine: "0/3", sol: 9, deployAmount, evidence, blocks: G.candidateBlocks(passing, { deployUsd: 400, deploySol: deployAmount, evidence, now: 0 }) }));
}
out.strategy = { ...config.strategy };
await executeTool("update_config", { changes: { maxBinsBelow: 120, minBinsBelow: 40, defaultBinsBelow: 100, wideRangeMaxBins: 200, closeWideInOneTx: true } });
out.updated = { ...config.strategy };
out.tx = { ...config.tx };
// Hot reload: from given values, then from the file as it is on disk.
const { reloadScreeningThresholds } = await imp("config.js");
const bins = () => (({ wideRangeMaxBins: w, minBinsBelow, maxBinsBelow, defaultBinsBelow }) => [w, minBinsBelow, maxBinsBelow, defaultBinsBelow])(config.strategy);
const file = path.join(process.env.MERIDIAN_DATA_DIR, "user-config.json");
out.reloaded = [{ wideRangeMaxBins: 200, maxBinsBelow: 180, defaultBinsBelow: 150 }, { maxBinsBelow: 190 }, { maxBinsBelow: 190, wideRangeMaxBins: 100 }].map((o) => { reloadScreeningThresholds(o); return bins(); });
fs.writeFileSync(file, JSON.stringify({ maxBinsBelow: 180 }));
reloadScreeningThresholds();
out.reloaded.push(bins());
out.limits = (await imp("straddle-range.js")).straddleRangeLimits(config.management);
fs.writeFileSync(process.argv[4], JSON.stringify(out)); // a pipe would be cut by process.exit
process.exit(0);
