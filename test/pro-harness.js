// The real bot modules (state, pnl, dlmm, executor, lessons) over an in-memory chain holding DLMM Pro
// positions built from test/fixtures/dlmm-pro.json: real account bytes, SDK decoding, transaction
// building, signing and send path. Fakes only for the RPC answers, the web APIs and the swap.
// No network, no key, no transaction. Not a test file itself.
import { registerHooks } from "node:module";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as web3 from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import bs58 from "bs58";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const FX = JSON.parse(fs.readFileSync(path.join(ROOT, "test/fixtures/dlmm-pro.json")));
export const SOL = "So11111111111111111111111111111111111111112";
const T22 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const PRO = "dPro1D5wiqnGMH8vMDG23jh35btTHoWdyqXjqkqxe8n";
export const CASE = FX.cases.one_range;
export const POOL = CASE.pool;
const bytes = (a) => Buffer.from(a.data[0], "base64");
const raw = (owner, data) => ({ owner, data: [Buffer.from(data).toString("base64"), "base64"], lamports: 3e6, executable: false, rentEpoch: 0, space: data.length });
const withBytes = (a, data) => ({ ...a, data: [Buffer.from(data).toString("base64"), "base64"] });
export const realTimeout = globalThis.setTimeout;

/** Everything the fake world knows; the tests change it directly. */
export const world = {
  slot: 1000, rpcDown: false, rpcDelayMs: 0, apiDown: false, apiHangs: false, solUsd: 60, tokenUsd: null, price: null,
  accounts: new Map(), records: new Map(), poolRow: {}, tokens: new Map(), sims: null, answer: null,
  calls: [], urls: [], sent: [], swaps: [], messages: [], sendStep: null, dlmm: null, sigTimes: new Map(), proceeds: 1000, skew: 0, opened: [], balanceArgs: [], realBalances: false,
};

let pro;
let mint; // the fixture pool's token X
export let wallet;

/** Call once per process, before any bot module is imported. */
export async function loadProBot(userConfig, { root = ROOT } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pro-bot-"));
  fs.writeFileSync(path.join(dir, "user-config.json"), JSON.stringify({ solMode: true, closeResendEnabled: true, closeResendIntervalMs: 250, harvestStraddleMode: "enforce", ...userConfig }));
  wallet = web3.Keypair.fromSeed(Buffer.alloc(32, 9));
  Object.assign(process.env, { MERIDIAN_DATA_DIR: dir, PERSIST_BACKEND: "json", DRY_RUN: "false", RPC_URL: "http://127.0.0.1:9", TELEGRAM_BOT_TOKEN: "", OPENAI_API_KEY: "mock", WALLET_PRIVATE_KEY: bs58.encode(wallet.secretKey) });
  const stub = (src, head) => {
    assert.ok(src.includes(head), `harness: ${head} not found`);
    const name = /function (\w+)/.exec(head)[1];
    return src.replace(head, `${head.slice(0, head.indexOf("("))}(...__a) { return globalThis.__PRO.${name}(__orig_${name}, ...__a); }\n${head.replace(/^export /, "").replace(/function (\w+)/, "function __orig_$1")}`);
  };
  const edits = {
    "tools/rpc.js": ["export async function callRpcMethod(", "export async function callRpc("],
    "tools/pnl.js": ["export async function buildPositionMapFromAccounts("],
    "tools/dlmm.js": ["async function sendAndConfirmWithRetry(", "function getConnection(", "function sleep("],
    "tools/wallet.js": ["export async function getWalletBalances(", "export async function readWalletMintBalance(", "export async function swapToken(", "export async function getSwapQuote("],
    "telegram.js": ["export async function sendHTML(", "export async function sendMessage("],
  };
  const byUrl = Object.fromEntries(Object.entries(edits).map(([f, heads]) => [pathToFileURL(path.join(root, f)).href, heads]));
  const indexUrl = pathToFileURL(path.join(root, "index.js")).href;
  registerHooks({ load(url, ctx, next) { const r = next(url, ctx); if (url === indexUrl) return { ...r, source: `${r.source}\nexport { pollerPositionStep as __step, executeManagementActions as __execute, buildExitAction as __buildExit, renderPositionActionCard as __card, startTvlLiquidityRefCaptures as __liqRefs, captureAdoptedEntryMetrics as __enrich, trailRereadAfter as __trailReread, recordBalanceHistory as __sample${/\bwatchedPositions =/.test(String(r.source)) ? ", watchedPositions as __watched" : ""} };` }; return byUrl[url] ? { ...r, source: byUrl[url].reduce(stub, String(r.source)) } : r; } });
  globalThis.fetch = fakeFetch;
  // Short waits; a deadline (the Pro read's 2.5 s, an HTTP timeout) still comes after the fakes answer.
  globalThis.setTimeout = (fn, ms, ...a) => realTimeout(fn, [2000, 2500, 4000, 8000, 10000, 15000].includes(ms) ? 300 : Math.min(ms ?? 0, 5), ...a);
  globalThis.__PRO = fakes;
  // A clock the tests can move: world.skew ms ahead of the real one.
  const RealDate = Date;
  globalThis.Date = class extends RealDate {
    constructor(...a) { if (a.length) super(...a); else super(RealDate.now() + world.skew); }
    static now() { return RealDate.now() + world.skew; }
  };
  pro = await import("@meteora-ag/dlmm-pro-sdk");
  const pool = pro.getPoolDecoder().decode(bytes(CASE.accounts[POOL]));
  mint = pool.tokenXMint;
  world.tokens.set(mint, 0);
  const vault = (m, amount) => { const d = Buffer.alloc(165); new web3.PublicKey(m).toBuffer().copy(d, 0); d.writeBigUInt64LE(BigInt(amount), 64); d[108] = 1; return raw(T22, d); };
  for (const [k, a] of Object.entries(CASE.accounts)) if (k !== CASE.position) world.accounts.set(k, a);
  // No fee growth anywhere, so moving the price never invents fees.
  world.accounts.set(POOL, withBytes(world.accounts.get(POOL), pro.getPoolEncoder().encode({ ...pool, feeGrowthGlobalX: 0n, feeGrowthGlobalY: 0n })));
  for (const [key, a] of [...world.accounts]) {
    if (a?.owner !== PRO || bytes(a)[0] !== 69) continue; // tick arrays
    const d = bytes(a);
    for (const t of pro.decodeTicksFromData(d, false)) for (const g of [t.feeGrowthOutsideX, t.feeGrowthOutsideY]) {
      if (g === 0n) continue;
      const needle = Buffer.alloc(16); needle.writeBigUInt64LE(g & 0xffffffffffffffffn, 0); needle.writeBigUInt64LE(g >> 64n, 8);
      for (let at = d.indexOf(needle); at >= 0; at = d.indexOf(needle, at + 1)) d.fill(0, at, at + 16);
    }
    world.accounts.set(key, withBytes(a, d));
  }
  world.accounts.set(pool.reserveX, vault(mint, 4e14));
  world.accounts.set(pool.reserveY, vault(SOL, 2e12));
  const imp = (f) => import(pathToFileURL(path.join(root, f)).href);
  const S = await imp("state.js");
  await S.ensureStateInitialized();
  const { setSolPriceUsd } = await imp("sol-price.js");
  setSolPriceUsd(world.solUsd);
  const I = await imp("index.js");
  return {
    dir, S, I, mint, imp, setSolPriceUsd, executor: await imp("tools/executor.js"), dlmm: await imp("tools/dlmm.js"), pnl: await imp("tools/pnl.js"),
    lessons: await imp("lessons.js"), config: (await imp("config.js")).config,
  };
}

/** Set the pool price, SOL per whole token (ticks and sqrt price move together). */
export function setPrice(price) {
  const a = world.accounts.get(POOL);
  const p = pro.getPoolDecoder().decode(bytes(a));
  const exact = BigInt(Math.round(Math.sqrt(price * 1e3) * 2 ** 50)) << 14n; // decimals 6 / 9
  world.accounts.set(POOL, withBytes(a, pro.getPoolEncoder().encode({ ...p, sqrtPrice: exact, tickCurrentId: pro.tickIdFromSqrtPrice(exact) })));
  world.price = price;
}
export const editPool = (fields) => { const a = world.accounts.get(POOL); world.accounts.set(POOL, withBytes(a, pro.getPoolEncoder().encode({ ...pro.getPoolDecoder().decode(bytes(a)), ...fields }))); };

let seq = 0;
/** A position of the wallet: `ranges` [[lowerTick, upperTick, liquidity, lockedLiquidity]…], default the fixture's one range. */
export function openPosition({ createdMs = Date.now() - 3 * 3_600_000, ranges = null, pending = [0n, 0n], record = {} } = {}) {
  seq++;
  const nftMint = web3.Keypair.fromSeed(Buffer.alloc(32, 100 + seq)).publicKey;
  const position = web3.PublicKey.findProgramAddressSync([Buffer.from("position"), nftMint.toBuffer()], new web3.PublicKey(PRO))[0].toBase58();
  const src = bytes(CASE.accounts[CASE.position]);
  const head = Buffer.from(src.subarray(0, 144));
  nftMint.toBuffer().copy(head, 40);
  world.accounts.set(position, raw(PRO, Buffer.concat([head, ...slotsOf(ranges, pending)])));
  const nft = getAssociatedTokenAddressSync(nftMint, wallet.publicKey, true, new web3.PublicKey(T22)).toBase58();
  const d = Buffer.alloc(165);
  nftMint.toBuffer().copy(d, 0); wallet.publicKey.toBuffer().copy(d, 32); d.writeBigUInt64LE(1n, 64); d[108] = 1;
  world.accounts.set(nft, raw(T22, d));
  const p = { position, nftMint: nftMint.toBase58(), nft, createdMs };
  world.sigTimes.set(position, Math.floor(createdMs / 1000));
  world.opened.push(p);
  if (record) setRecord(p, record);
  return p;
}
function slotsOf(ranges, pending) {
  const slot = Buffer.from(bytes(CASE.accounts[CASE.position]).subarray(144, 272));
  slot.fill(0, 64, 112); // fee checkpoints and stored fees
  return (ranges ?? [[slot.readInt32LE(112), slot.readInt32LE(116)]]).map(([lo, hi, liquidity, lockedLiquidity], i) => {
    const s = Buffer.from(slot);
    if (liquidity != null) { s.fill(0, 0, 16); s.writeBigUInt64LE(BigInt(liquidity), 0); }
    if (lockedLiquidity != null) s.writeBigUInt64LE(BigInt(lockedLiquidity), 16);
    s.writeInt32LE(lo, 112); s.writeInt32LE(hi, 116);
    if (i === 0) { s.writeBigUInt64LE(pending[0], 96); s.writeBigUInt64LE(pending[1], 104); }
    return s;
  });
}
/** The same account with other ranges, as after a re-range in Meteora's app. */
export function setRanges(p, ranges) {
  const a = world.accounts.get(p.position);
  world.accounts.set(p.position, withBytes(a, Buffer.concat([bytes(a).subarray(0, 144), ...slotsOf(ranges, [0n, 0n])])));
}
/** SOL fees (lamports) a position has earned since the last look. */
export function addFees(p, lamports) {
  const a = world.accounts.get(p.position), d = bytes(a);
  d.writeBigUInt64LE(d.readBigUInt64LE(144 + 104) + lamports, 144 + 104);
  world.accounts.set(p.position, withBytes(a, d));
}

/** Meteora's row of a position, open or closed. x / xSol: the token amount it shows and its value. */
export function setRecord(p, { deposits = 2, withdrawals = 0, fees = 0, closed = false, x = 0, xSol = 0, pnlPct = null, feePerTvl = 50 } = {}) {
  const total = (sol) => ({ token_x: { amount: 0, usd: 0, amount_sol: 0 }, token_y: { amount: sol, usd: sol * world.solUsd, amount_sol: sol }, total: { usd: sol * world.solUsd, sol } });
  const pnl = withdrawals + fees - deposits;
  const none = { amount: 0, usd: 0, amount_sol: 0 };
  world.records.set(p.position, {
    position_address: p.position, pool_address: POOL, nft_mint: p.nftMint, token_x: mint, token_y: SOL, is_closed: closed,
    created_at: Math.floor(p.createdMs / 1000), closed_at: closed ? Math.floor(Date.now() / 1000) : null,
    pnl_usd: pnl * world.solUsd, pnl_sol: pnl, pnl_pct_change: 0, pnl_sol_pct_change: closed ? (pnl / deposits) * 100 : pnlPct, fee_per_tvl_24h: feePerTvl,
    all_time_deposits: total(deposits), all_time_withdrawals: total(withdrawals), all_time_fees: total(fees),
    unrealized_pnl: { balances: 0, balances_sol: 0, balance_token_x: { amount: x, usd: xSol * world.solUsd, amount_sol: xSol }, balance_token_y: none, unclaimed_fee_token_x: none, unclaimed_fee_token_y: none },
  });
}

/** The position account and its NFT are gone (closed in Meteora's app). */
export function removePosition(p) { world.accounts.delete(p.position); world.accounts.delete(p.nft); world.slot += 5; }

// ─── The fakes ───────────────────────────────────────────────────────────────

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
async function fakeFetch(url, init) {
  const u = String(url);
  world.urls.push(u);
  const mine = world.fetch?.(u); // a test's own answer: rows, or an Error / status
  if (mine instanceof Error) throw mine;
  if (mine !== undefined) return typeof mine === "number" ? json({}, mine) : json(mine);
  if (u.includes("datapi.jup.ag")) {
    const asked = new URL(u).searchParams.get("query").split(",");
    return json(asked.map((id) => ({ id, symbol: id === SOL ? "SOL" : id === mint ? "SF" : id.slice(0, 4), usdPrice: id === SOL ? world.solUsd : world.tokenUsd ?? world.price * world.solUsd, updatedAt: new Date().toISOString() })));
  }
  if (u.startsWith("https://dlmm-pro.datapi.meteora.ag/")) {
    if (world.apiDown) return json({ error: "down" }, 503);
    if (world.apiHangs) return new Promise((_, no) => init?.signal?.addEventListener("abort", () => no(init.signal.reason)));
    const status = new URL(u).searchParams.get("status");
    const rows = [...world.records.values()].filter((r) => status === "all" || r.is_closed === (status === "closed"));
    return json({ data: rows, page: 1, pages: 1 });
  }
  if (u.includes("pool-discovery-api")) return json({ data: [{ pool_address: POOL, pool_type: "dlmm_pro", tvl: 20_000, volume: 1000, token_x: { address: mint, market_cap: 1e6, created_at: Date.now() - 5 * 3_600_000 }, token_y: { address: SOL }, ...world.poolRow }] });
  if (u.startsWith("https://dlmm.datapi.meteora.ag/positions/")) return json({ positions: world.dlmm?.records ?? [] });
  if (u.startsWith("https://dlmm.datapi.meteora.ag/portfolio")) return json({ pools: [] });
  throw new Error(`offline: ${u} ${init?.method ?? ""}`);
}

async function rpc(method, params) {
  world.calls.push(method);
  if (world.rpcDelayMs) await new Promise((r) => realTimeout(r, world.rpcDelayMs));
  if (world.rpcDown) throw new Error("RPC down");
  const odd = world.answer?.(method, params);
  if (odd !== undefined) return odd;
  const context = { slot: world.slot };
  if (method === "getMultipleAccounts") {
    if (params[1]?.minContextSlot > world.slot) throw new Error("Minimum context slot has not been reached");
    return { context, value: params[0].map((k) => world.accounts.get(k) ?? null) };
  }
  if (method === "getTokenAccountsByOwner") {
    const value = [...world.accounts].filter(([, a]) => a?.owner === T22 && bytes(a).length === 165 && new web3.PublicKey(bytes(a).subarray(32, 64)).equals(wallet.publicKey))
      .map(([pubkey, a]) => ({ pubkey, account: { data: { parsed: { info: { mint: new web3.PublicKey(bytes(a).subarray(0, 32)).toBase58(), tokenAmount: { amount: String(bytes(a).readBigUInt64LE(64)), decimals: 0 } } } } } }));
    return { context, value };
  }
  if (method === "getProgramAccountsV2") return { context, value: { accounts: (world.dlmm?.addresses ?? []).map((pubkey) => ({ pubkey })), paginationKey: null } };
  if (method === "getSignaturesForAddress") return [{ signature: `sig-${params[0].slice(0, 6)}-${world.sigTimes.get(params[0])}`, blockTime: world.sigTimes.get(params[0]), err: null }];
  if (method === "simulateTransaction") {
    const names = namesOf(web3.Transaction.from(Buffer.from(params[0], "base64")));
    return { context, value: { err: null, unitsConsumed: 100_000, logs: [], ...(world.sims?.(names) ?? {}) } };
  }
  throw new Error(`unexpected request ${method}`);
}

const statuses = new Map();
const lost = new Set(); // signatures no block ever includes
/** One transaction reaches the chain: `sendStep(n, names)` → undefined = lands, { fail } = refused by preflight, { expire } = never seen. */
function submit(tx) {
  const names = namesOf(tx);
  const sig = bs58.encode(tx.signature);
  if (statuses.has(sig) || lost.has(sig)) return sig; // the same bytes again
  const entry = { label: world.label, names };
  world.sent.push(entry);
  world.slot += 2;
  const step = world.sendStep?.(world.sent.length, names);
  if (step?.fail) { entry.refused = true; throw new Error(step.fail); }
  if (step?.expire) { entry.expired = true; if (step.lands) land(tx); // on chain, but no node ever says so
    lost.add(sig); world.height += 1001; /* another blockhash */ return sig; }
  land(tx);
  statuses.set(sig, { slot: world.slot, confirmationStatus: "confirmed", err: null });
  return sig;
}
world.height = 100;
const info = (k) => { const a = world.accounts.get(k.toBase58()); return a ? { data: bytes(a), lamports: a.lamports } : null; };
export const conn = {
  commitment: "confirmed",
  _rpcRequest: async (method, params) => ({ jsonrpc: "2.0", id: 1, result: await rpc(method, params) }),
  getAccountInfo: async (k) => { if (world.rpcDown) throw new Error("RPC down"); return info(k); },
  getAccountInfoAndContext: async (k) => { if (world.rpcDown || world.accountReadsFail) throw new Error("RPC down"); return { context: { slot: world.slot }, value: info(k) }; },
  getSlot: async () => world.slot,
  getMultipleAccountsInfo: async (keys) => keys.map(info),
  getLatestBlockhash: async () => ({ blockhash: new web3.PublicKey(Buffer.alloc(32, (world.height % 250) + 1)).toBase58(), lastValidBlockHeight: world.height + 150 }),
  getLatestBlockhashAndContext: async () => ({ context: { slot: world.slot }, value: await conn.getLatestBlockhash() }),
  getEpochInfo: async () => ({ blockHeight: world.height, absoluteSlot: world.slot }),
  getBalance: async () => 1e9,
  getParsedTokenAccountsByOwner: async () => ({ value: [] }),
  getSignatureStatuses: async (sigs) => ({ context: { slot: world.slot }, value: sigs.map((s) => statuses.get(s) ?? null) }),
  getSignaturesForAddress: async (k) => rpc("getSignaturesForAddress", [k.toBase58()]),
  getRecentPrioritizationFees: async () => [],
  getTransaction: async () => ({ meta: { fee: 7000 } }),
  sendRawTransaction: async (wire) => submit(web3.Transaction.from(wire)),
  sendTransaction: async (tx, signers) => { Object.assign(tx, (({ blockhash, lastValidBlockHeight }) => ({ recentBlockhash: blockhash, lastValidBlockHeight }))(await conn.getLatestBlockhash())); tx.sign(...signers); const sig = submit(tx); return world.hang ? new Promise(() => {}) : sig; }, // hang: the process dies before the answer
  confirmTransaction: async (s) => {
    const sig = s?.signature ?? s;
    if (lost.has(sig)) throw new web3.TransactionExpiredBlockheightExceededError(sig);
    return { context: { slot: world.slot }, value: { err: null } };
  },
};

const proName = (ix) => pro.DlmmProInstruction[pro.identifyDlmmProInstruction({ data: new Uint8Array(ix.data) })];
const namesOf = (tx) => tx.instructions.filter((ix) => ix.programId.toBase58() === PRO).map(proName);
/** An open with its deposit: the position account with the liquidity the SOL buys, and the NFT in the wallet. */
function landOpen(tx) {
  const find = (n) => tx.instructions.find((ix) => ix.programId.toBase58() === PRO && proName(ix) === n);
  const as = (ix) => ({ programAddress: PRO, accounts: ix.keys.map((k) => ({ address: k.pubkey.toBase58(), role: 0 })), data: new Uint8Array(ix.data) });
  const open = pro.parseOpenPositionInstruction(as(find("OpenPosition")));
  const { maxAmountY } = pro.parseAddLiquidityImbalanceInstruction(as(find("AddLiquidityImbalance"))).data.parameters;
  const { tickLowerId, tickUpperId } = open.data.parameters.tickRanges[0];
  const now = pro.getPoolDecoder().decode(bytes(world.accounts.get(POOL)));
  const liquidity = pro.getLiquidityFromAmounts({ maxTokenX: 0n, maxTokenY: maxAmountY.value, tickLowerId, tickUpperId, tickCurrentId: now.tickCurrentId, currentSqrtPrice: now.sqrtPrice });
  const nftMint = new web3.PublicKey(open.accounts.nftMint.address);
  const head = Buffer.from(bytes(CASE.accounts[CASE.position]).subarray(0, 144));
  nftMint.toBuffer().copy(head, 40);
  const position = open.accounts.position.address, nft = open.accounts.nftAccount.address;
  world.accounts.set(position, raw(PRO, Buffer.concat([head, ...slotsOf([[tickLowerId, tickUpperId, liquidity, 0n]], [0n, 0n])])));
  const d = Buffer.alloc(165);
  nftMint.toBuffer().copy(d, 0); wallet.publicKey.toBuffer().copy(d, 32); d.writeBigUInt64LE(1n, 64); d[108] = 1;
  world.accounts.set(nft, raw(T22, d));
  const p = { position, nftMint: nftMint.toBase58(), nft, createdMs: Date.now(), ticks: [tickLowerId, tickUpperId], lamports: maxAmountY.value };
  world.sigTimes.set(position, Math.floor(Date.now() / 1000));
  world.opened.push(p);
}
/** What a landed transaction does to the world, as far as the bot can see it. */
function land(tx) {
  for (const ix of tx.instructions) {
    if (ix.programId.toBase58() !== PRO) continue;
    const name = proName(ix);
    if (name === "OpenPosition") { landOpen(tx); continue; }
    const keys = ix.keys.map((k) => k.pubkey.toBase58());
    const position = keys.find((k) => world.accounts.get(k)?.owner === PRO && bytes(world.accounts.get(k))[0] === 191);
    if (!position) continue;
    const a = world.accounts.get(position);
    const d = bytes(a);
    if (/^RemoveLiquidity/.test(name)) {
      world.tokens.set(mint, world.tokens.get(mint) + world.proceeds);
      for (let at = 144; at < d.length; at += 128) d.fill(0, at, at + 16); // the free liquidity
      world.accounts.set(position, withBytes(a, d));
    }
    if (/^ClaimFee|^ClaimPositionFee/.test(name)) { for (let at = 144; at < d.length; at += 128) d.fill(0, at + 96, at + 112); world.accounts.set(position, withBytes(a, d)); }
    if (/^RemovePosition/.test(name)) world.accounts.set(position, withBytes(a, d.subarray(0, d.length - 128)));
    if (/^ClosePosition/.test(name)) {
      world.accounts.delete(position);
      for (const k of keys) { const t = world.accounts.get(k); if (t?.owner === T22 && bytes(t).length === 165 && bytes(t).readBigUInt64LE(64) === 1n) world.accounts.delete(k); }
    }
  }
}

const fakes = {
  callRpcMethod: (_o, method, params) => rpc(method, params),
  callRpc: async (_o, fn) => { if (world.rpcDown) throw new Error("RPC down"); return fn(conn); },
  buildPositionMapFromAccounts: async (_o, addrs) => { world.dlmm?.reads.push(addrs.map(String)); if (world.dlmm?.error) throw new Error(world.dlmm.error); return world.dlmm ? world.dlmm.map(addrs.map(String)) : new Map(); },
  getConnection: () => conn,
  sleep: async () => {},
  sendAndConfirmWithRetry: (orig, ...a) => { world.label = a[3]; return orig(...a); },
  getWalletBalances: async (orig, a) => (world.balanceArgs.push(a), world.realBalances) ? orig(a) : ({ sol: world.walletSol ?? 1, sol_price: world.solUsd, tokens: [...world.tokens].filter(([, n]) => n > 0).map(([m, n]) => ({ mint: m, symbol: "SF", balance: n, amount_raw: String(n * 1e6), decimals: 6, usd: n * world.price * world.solUsd })) }),
  readWalletMintBalance: async (_o, m) => ({ balance: world.tokens.get(m) ?? 0, amount_raw: String((world.tokens.get(m) ?? 0) * 1e6), decimals: 6, slot: world.slot }),
  getSwapQuote: async () => { throw new Error("no quote"); },
  swapToken: async (_o, a) => { const sold = world.tokens.get(a.input_mint) ?? 0; world.swaps.push({ ...a, sold }); world.tokens.set(a.input_mint, 0); return { success: true, tx: "swap", amount_in: sold, amount_out: Math.round(sold * world.price * 1e9) }; },
  sendHTML: async (_o, t) => { world.messages.push(t); return true; },
  sendMessage: async (_o, t) => { world.messages.push(t); return true; },
};
