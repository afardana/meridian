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
    if (!src.includes(head) && head.includes("fetchSwapTxOutcome")) return src;
    if (!src.includes(head)) throw new Error(`driver: ${head} not found`);
    const name = /function (\w+)/.exec(head)[1];
    return src.replace(head, `${head.slice(0, head.indexOf("("))}(...__a) { return globalThis.__RUNUP.${name}(...__a); }\n${head.replace(/^export /, "").replace(/function (\w+)/, "function __orig_$1")}`);
  };
  const edits = {
    "tools/dlmm.js": ["async function getPool(", "async function sendAndConfirmWithRetry(", "function getConnection(", "function getWallet(", "async function recoverLandedDeploy(", "export async function getMyPositions("],
    "tools/wallet.js": ["export function getConnection(", "export async function fetchSwapTxOutcome(", "export async function getWalletBalances(", "export async function getSwapQuote(", "export async function swapToken(", "export async function readWalletMintBalance("],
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
  getConnection: () => S.conn,
  getPool: async () => S.pool,
  getMyPositions: async () => S.positions ?? { positions: [], total_positions: 0 },
  getWalletBalances: async () => ({ sol: S.sol, sol_price: 100, tokens: [] }),
  getSwapQuote: async (a) => { rec().push(["quote", a.amount, a.skip_taker === true]); return S.quote ? S.quote(a) : { out_amount: Math.floor((a.amount / S.price()) * (1 - S.impact / 100) * 10 ** DEC) }; },
  // As the real one: minContextSlot, raised to the slot of `afterSignature` when that can be read.
  readWalletMintBalance: async (mint, o = {}) => {
    const n = S.reads++;
    const r = S.read?.(n, o);
    if (r !== undefined) { if (r instanceof Error) throw r; return r; }
    let min = o.minContextSlot || 0;
    if (o.afterSignature) try { min = Math.max(min, (await S.conn.getSignatureStatuses([o.afterSignature])).value[0]?.slot ?? 0); } catch { /* as the real one */ }
    const at = S.node();
    if (at < min) return { balance: null, behind: true, slot: at };
    return S.reading(at);
  },
  fetchSwapTxOutcome: async (_c, sig) => { const t = S.node() && S.txs.get(sig); return t && !t.err ? { fee_lamports: 10000, landed: t.out == null ? null : { amount_raw: Number(t.out) } } : { fee_lamports: null, landed: null }; },
  // As the real one: the order is checked, signed, sent. `S.buy` / `S.sell` replace what happens then.
  swapToken: async (a) => {
    const buy = a.input_mint === SOL;
    const out = buy ? S.outFor(a.amount, S.orderImpact ?? S.impact) : 1n;
    const no = a.before_sign?.({ out_amount: S.noOut ? null : out.toString() });
    if (no) return { success: false, error: `Swap V2 order refused before signing: ${no}` };
    const over = (buy ? S.buy : S.sell)?.(a);
    if (over !== undefined && over !== null) { rec().push([buy ? "buy" : "sell", buy ? a.amount : String(a.amount_raw), a.slippage_bps ?? null]); return over; }
    a.on_signed?.(buy ? "BUYSIG" : `SELLSIG${S.txs.size}`);
    rec().push([buy ? "buy" : "sell", buy ? a.amount : String(a.amount_raw), a.slippage_bps ?? null]);
    return buy ? S.landBuy(a.amount) : S.landSell(BigInt(a.amount_raw), `SELLSIG${S.txs.size}`);
  },
  sendAndConfirmWithRetry: async (_conn, tx, signers, label, retries, opts) => {
    S.sendRetries = retries; rec().push(["send", label]); S.signer = signers[1];
    if (S.hangSend) return new Promise(() => {});
    tx.lastValidBlockHeight = S.slot + 150;
    if (S.sendError) { // default: signed and sent once, never lands
      S.beforeSendError?.(tx);
      throw Object.assign(S.sendError, { attemptSignatures: S.sendSigs ?? ["DEPOSITSIG"], attemptSignaturesComplete: S.sendSigsComplete ?? true });
    }
    return S.landDeposit(tx, opts?.keepTx === true);
  },
  recoverLandedDeploy: async (a) => { rec().push(["recover"]); return S.recover ? S.recover(a) : null; },
};

/** o: active, binStep, change, tvl, sol, impact, pre (raw base held), feeBps + the overrides used above. */
export function scenario(o = {}) {
  const s = {
    active: -420, binStep: 100, change: 31, tvl: 250_000, sol: 10, impact: 1, base: 0n, feeBps: 0, moves: [], log: [], reads: 0, builds: [], slot: 1000,
    txs: new Map(), accounts: new Map(), later: [], hist: [], lag: () => 0, fail: () => false, ...o,
  };
  s.hist.push([0, s.base]);
  /** One RPC answer: the slot the answering node is at (it may lag), or a failure. */
  s.node = () => { if (s.fail()) throw new Error("rpc down"); return s.slot - s.lag(); };
  s.baseAt = (at) => s.hist.filter(([sl]) => sl <= at).at(-1)[1];
  s.mark = () => s.hist.push([s.slot, s.base]);
  /** Time passes (200 ms a slot); what was sent earlier lands on its slot. */
  s.advance = (slots) => {
    const end = s.slot + slots;
    for (const e of s.later.filter((x) => x.slot <= end).sort((a, b) => a.slot - b.slot)) { s.slot = Math.max(s.slot, e.slot); s.later.splice(s.later.indexOf(e), 1); e.run(); }
    s.slot = Math.max(s.slot, end);
  };
  s.conn = {
    getMultipleAccountsInfo: async (keys) => keys.map((_, i) => (s.missingArray?.(i) ? null : { data: Buffer.alloc(0) })),
    getParsedAccountInfo: async () => ({ value: { data: { parsed: { info: { decimals: DEC, extensions: s.feeBps ? [{ extension: "transferFeeConfig", state: { newerTransferFee: { transferFeeBasisPoints: s.feeBps } } }] : [] } } } } }),
    getAccountInfoAndContext: async (k, c) => { const at = s.node(); if (at < (c?.minContextSlot ?? 0)) throw new Error("Minimum context slot has not been reached"); const b = s.accounts.get(k.toString()); return { context: { slot: at }, value: b != null && b <= at ? { data: Buffer.alloc(1) } : null }; },
    // as a real node: without the history search a transaction is forgotten after 300 slots
    getSignatureStatuses: async (sigs, c) => { if (c?.searchTransactionHistory && s.noHistory?.()) throw new Error("history down"); const at = s.node(), old = c?.searchTransactionHistory ? Infinity : 300; return { context: { slot: at }, value: sigs.map((x) => { const t = s.txs.get(x); return t && t.slot <= at && at - t.slot <= old ? { slot: t.slot, err: t.err ?? null, confirmationStatus: "confirmed" } : null; }) }; },
    getSlot: async () => s.node(),
    getEpochInfo: async () => { const at = s.node(); return { blockHeight: at, absoluteSlot: at }; },
    getTransaction: async (sig) => (s.readable && sig === "DEPOSITSIG" ? s.landedTx : { meta: { err: null, fee: 7000 }, transaction: {} }),
    getParsedTokenAccountsByOwner: async () => { s.node(); return { value: [{ pubkey: "ATA" }] }; },
    getSignaturesForAddress: async () => { const at = s.node(); return [...s.txs].filter(([, t]) => t.slot <= at).map(([signature, t]) => ({ signature, slot: t.slot, err: t.err ?? null })); },
  };
  s.price = () => Math.pow(1 + s.binStep / 1e4, s.active) * 10 ** (DEC - 9);
  s.reading = (at = s.slot) => { const b = s.baseAt(at); return b > 0n
    ? { balance: Number(b) / 10 ** DEC, amount_raw: b.toString(), decimals: DEC, behind: false, slot: at }
    : { balance: 0, behind: false, slot: at }; };
  s.outFor = (sol, impact) => BigInt(Math.floor((sol / s.price()) * (1 - impact / 100) * 10 ** DEC));
  s.landBuy = (sol, extra = {}) => {
    const got = s.outFor(sol, s.fillImpact ?? s.impact);
    s.base += got; s.sol -= sol; s.slot += 10; s.bought = got; s.mark();
    s.txs.set(extra.tx ?? "BUYSIG", { slot: s.slot, out: got });
    return { success: true, tx: "BUYSIG", amount_out: String(got), amount_out_landed: Number(got), amount_out_source: "tx_meta", gas_cost_sol: 0.00001, ...extra };
  };
  s.landSell = (raw, sig = "SELLSIG") => {
    if (raw > s.base) { s.slot += 10; s.txs.set(sig, { slot: s.slot, err: "insufficient" }); return { success: false, error: "Swap failed on-chain: code=1" }; }
    const out = Math.floor((Number(raw) / 10 ** DEC) * s.price() * 0.99 * 1e9);
    s.base -= raw; s.sol += out / 1e9; s.slot += 10; s.sold = (s.sold ?? 0n) + raw; s.mark(); s.txs.set(sig, { slot: s.slot, out });
    return { success: true, tx: sig, amount_out: String(out), amount_out_landed: out, amount_out_source: "tx_meta", gas_cost_sol: 0.00001 };
  };
  s.landDeposit = (tx, keepTx) => {
    const pre = s.base, x = BigInt(tx.x) - BigInt(Math.floor(Number(tx.x) * (s.untaken ?? 0)));
    s.base -= x; s.sol -= Number(tx.y) / 1e9; s.slot += 10; s.deposited = x; s.mark(); s.txs.set("DEPOSITSIG", { slot: s.slot }); if (BigInt(tx.x) > 0n) s.accounts.set(tx.position, s.slot);
    const ev = Buffer.alloc(132); EVENT.copy(ev, 0); new PublicKey(tx.position).toBuffer().copy(ev, 80); ev.writeInt32LE(s.landedBin ?? s.active, 128);
    const tok = (amount) => [{ accountIndex: 1, mint: MINT, owner: W, uiTokenAmount: { amount: amount.toString() } }];
    const landed = { meta: { err: null, fee: 7000, preTokenBalances: tok(pre), postTokenBalances: tok(s.base), innerInstructions: [{ index: 0, instructions: [{ programIdIndex: 2, data: bs58.encode(ev) }] }] },
      transaction: { message: { staticAccountKeys: [W, MINT, DLMM_PROGRAM] } } };
    s.landedTx = landed;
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
  pool_address: POOL, name: s.name === undefined ? "X-SOL" : s.name, pool_type: "dlmm", token_x: { symbol: "X", address: MINT, market_cap: 1e6 }, token_y: { symbol: "SOL", address: SOL },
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
    bind(s) { S = s; },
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
  if (cfg.repro) {
    // The review's reproductions of 36d233a: what is left at the end of one deploy.
    const res = [], notices = [];
    let s;
    T.executor._setRunupDepsForTests({ sleep: async (ms) => { s.advance(ms / 200); }, notify: (kind) => notices.push(kind) });
    Object.assign(T.config.screening, { runupEntryMode: "enforce" });
    const one = async (name, o) => {
      notices.length = 0; s = scenario(o);
      const pre = s.base, r = await T.run(s);
      const pos = [...s.accounts.keys()][0], row = T.state.getTrackedPositions(true)[0];
      res.push({ name, pre: String(pre), bought: String(s.bought ?? 0n), held: String(s.base), sold: String(s.sold ?? 0n), position: !!pos, tracked: row ? row.entry_shape ?? "ladder" : null,
        impact: row?.runup_entry?.buy_impact_pct, fallback: row?.runup_entry?.fallback, error: r.res.error, notices: [...notices], kinds: r.log.map((x) => x[0]) });
      for (const p of T.state.getTrackedPositions(true)) { T.state.recordClose(p.position, "test"); T.state.getTrackedPosition(p.position).closed_at = "2026-01-01T00:00:00Z"; }
      const D = await T.imp("runup-entry-deploy.js"); D._clearUndoneForTests?.();
    };
    let sent = false, once = true;
    // 1: the purchase confirms, every wallet read until the deposit fails, then one node is behind the purchase
    await one("behind", { sendError: new Error("Simulation failed: x"), beforeSendError: () => { sent = true; }, read: (n) => (n > 0 && !sent ? new Error("rpc") : undefined), lag: () => (sent && once ? (once = false, s.slot - 1001) : 0) });
    // 2: the deposit lands, its send fails; the wallet is read from a node behind it / cannot be read
    const lands = { sendError: new Error("timeout"), beforeSendError: (tx) => { sent = true; s.landDeposit(tx); } };
    sent = false; await one("landed_behind", { ...lands, base: 900_000_000_000n, lag: () => (sent ? 8 : 0) });
    sent = false; await one("landed_unreadable", { ...lands, read: () => (sent ? new Error("rpc") : undefined) });
    // 3: the quote says 1 %, the order that is signed 25 %
    await one("bad_order", { impact: 1, orderImpact: 25, fillImpact: 25 });
    fs.writeFileSync(cfg.out, JSON.stringify(res));
    process.exit(0);
  }
  const cases = [
    [{}, {}], [{ change: 5 }, {}], [{ change: null }, {}], [{ change: 80 }, { conviction: "low" }], [{ change: 40 }, { shape: "bidask" }],
    [{ change: 40 }, { bins_above: 5 }], [{ change: 40 }, { amount_x: 3 }], [{ change: 40, sol: 0.5 }, {}], [{ change: 40, tvl: 50_000 }, {}],
    [{ change: 40, sendError: new Error("Simulation failed: custom program error: 0x1774") }, {}],
    [{ change: 40, sendError: new Error("boom") }, {}], [{ change: 40, positions: { positions: [], error: "rpc" } }, {}],
    [{ change: 40, positions: { positions: [{ pool: "OTHER", base_mint: MINT }] } }, {}],
  ];
  const out = {};
  for (const mode of cfg.modes) {
    if (cfg.rangeMode) T.config.screening.runupEntryRangeMode = cfg.rangeMode;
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
