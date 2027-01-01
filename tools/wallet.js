import { withActivity, isDraining } from "../tx-activity.js"; // in-flight count for /command/health + shutdown (D2)
import { paceSend } from "../wallet-ops.js";
import {
  Connection,
  PublicKey,
  LAMPORTS_PER_SOL,
  VersionedTransaction,
  Keypair,
  Transaction,
} from "@solana/web3.js";
import {
  getAssociatedTokenAddress,
  createBurnCheckedInstruction,
  createCloseAccountInstruction,
  createHarvestWithheldTokensToMintInstruction,
  TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
} from "@solana/spl-token";
import bs58 from "bs58";
import { log } from "../logger.js";
import { guardClient } from "../ws-call-guard.js";
import { config } from "../config.js";
import { getSolPriceUsd, setSolPriceUsd } from "../sol-price.js";
import { getCachedSymbol, getJupiterPrices, getPositionDiscoverySnapshot, clampPriceTimeoutMs, configuredPriceFallbackMs } from "./pnl.js";
import { peekTrackedPosition, getTrackedPositions } from "../state.js";
import { classifyTokenSwap, classifyBaselineWithdrawal, walkSignaturesInOrder, initTokenSwapEvictedTotal, trimTokenSwapRing, accountKeyString } from "../baseline-classify.js";
import { unsupportedTxVersion, readHigherVersionTransaction, readAfterVersionRefusal } from "../tx-version.js";
import { callRpc, registerRpcConnection, RPC_CONNECTION_OPTIONS, rawRpcRequest } from "./rpc.js";
import { closedAccounts } from "../ata-close-ledger.js";
import { fetchWithDeadline } from "../http-deadline.js";
import { observeFetch } from "../service-latency.js"; // latency figures of the dashboard
import { parsedTokenQuantity, sumTokenQuantities, rawToNumber, toRawBigInt, isScaledUiBalance, positionNftReason } from "../token-amount.js"; // real quantity = raw ÷ 10^decimals (2026-12-21)

let _connection = null;
let _wallet = null;

export function getConnection() {
  if (!_connection) {
    _connection = new Connection(process.env.RPC_URL, RPC_CONNECTION_OPTIONS);
    guardClient(_connection._rpcWebSocket); // WebSocket call guard (ws-call-guard.js): confirmTransaction subscribes to the signature
    registerRpcConnection(_connection, {
      pool: "standard",
      url: process.env.RPC_URL,
      source: "wallet",
    });
  }
  return _connection;
}

export function getWallet() {
  if (!_wallet) {
    if (!process.env.WALLET_PRIVATE_KEY) throw new Error("WALLET_PRIVATE_KEY not set");
    _wallet = Keypair.fromSecretKey(bs58.decode(process.env.WALLET_PRIVATE_KEY));
  }
  return _wallet;
}

/** Read only the native SOL balance through the RPC failover pool. */
export async function getSolBalance() {
  const owner = getWallet().publicKey;
  const lamports = await callRpc(
    (conn) => conn.getBalance(owner, "confirmed"),
    { method: "getBalance" },
  );
  return lamports / LAMPORTS_PER_SOL;
}

/**
 * Build the wallet portion of the AUM snapshot from standard Solana RPC data
 * and Jupiter prices. Helius Wallet API charges 100 credits per request; this
 * path uses ordinary RPC calls and avoids tying the 3-minute AUM sampler to an
 * expensive product endpoint.
 */
export async function fetchRpcWalletSnapshot(walletAddress, { mintOverride = null } = {}) {
  const owner = new PublicKey(walletAddress);
  const [lamports, legacyAccounts, token2022Accounts] = await Promise.all([
    callRpc(
      (conn) => conn.getBalance(owner, "confirmed"),
      { method: "getBalance" },
    ),
    callRpc(
      (conn) => conn.getParsedTokenAccountsByOwner(owner, { programId: TOKEN_PROGRAM_ID }, "confirmed"),
      { method: "getTokenAccountsByOwner" },
    ),
    callRpc(
      (conn) => conn.getParsedTokenAccountsByOwner(owner, { programId: TOKEN_2022_PROGRAM_ID }, "confirmed"),
      { method: "getTokenAccountsByOwner" },
    ),
  ]);

  const tokenAccounts = [...(legacyAccounts?.value || []), ...(token2022Accounts?.value || [])];
  // Per mint: the REAL quantity (raw ÷ 10^decimals, token-amount.js) as `balance`, the raw sum
  // and decimals, and the RPC's UI figure as `ui_balance` (the same number unless the mint has
  // the Token-2022 ScaledUiAmount extension). An account without a usable raw amount falls back
  // to the UI figure, as before.
  const partsByMint = new Map();
  let recoverableRentSol = 0;
  for (const { account } of tokenAccounts) {
    recoverableRentSol += (Number(account?.lamports) || 0) / LAMPORTS_PER_SOL;
    const info = account?.data?.parsed?.info;
    const mint = info?.mint;
    const q = parsedTokenQuantity(info?.tokenAmount);
    if (!mint) continue;
    if (q.raw != null ? q.raw <= 0n : !(q.ui > 0)) continue;
    if (!partsByMint.has(mint)) partsByMint.set(mint, []);
    partsByMint.get(mint).push(q);
  }
  const byMint = new Map();
  for (const [mint, parts] of partsByMint) byMint.set(mint, sumTokenQuantities(parts));

  // A fresher reading of ONE mint (the after-close auto-swap's primary-RPC read at or after
  // the close's slot — readWalletMintBalance) replaces the pooled read's figure for it, so
  // the token is priced and listed at its real balance. See the 2026-10-18 CLAUDIA entry.
  if (mintOverride?.mint && Number.isFinite(Number(mintOverride.balance)) && Number(mintOverride.balance) >= 0) {
    if (Number(mintOverride.balance) > 0) {
      const ovRaw = toRawBigInt(mintOverride.amount_raw);
      const ovUi = Number(mintOverride.ui_balance);
      byMint.set(mintOverride.mint, {
        balance: Number(mintOverride.balance),
        amount_raw: ovRaw != null && Number.isInteger(mintOverride.decimals) ? ovRaw.toString() : null,
        decimals: ovRaw != null && Number.isInteger(mintOverride.decimals) ? mintOverride.decimals : null,
        ui_balance: Number.isFinite(ovUi) && ovUi > 0 ? ovUi : Number(mintOverride.balance),
      });
    } else byMint.delete(mintOverride.mint);
  }

  const solBalance = (Number(lamports) || 0) / LAMPORTS_PER_SOL;
  // A wrapped-SOL token account is still SOL economically. Merge it with the
  // native balance so it is counted once and excluded from held-token AUM.
  const wrappedSol = byMint.get(config.tokens.SOL)?.balance || 0;
  byMint.delete(config.tokens.SOL);

  const pricedMints = [config.tokens.SOL, ...byMint.keys()];
  // A failed or slow price request must not zero a held token's USD value: the after-close swap
  // skips a balance worth < $0.10 as dust. Fall back to the last good price of ANY held mint for
  // the same age as the valuation read (pnlPriceFallbackMaxAgeSec; that read asks for an open
  // position's token on every tick, so the price a close leaves behind is seconds old). A token
  // that moved inside that window is judged on the remembered price here and by the swap's own
  // guards afterwards. Efficiency review C1.
  const prices = await getJupiterPrices(pricedMints, {
    timeoutMs: clampPriceTimeoutMs(Number(config.pnl?.priceTimeoutMs ?? 2500) * 2, 5000),
    fallbackMaxAgeMs: configuredPriceFallbackMs(),
  });
  const solPrice = Number(prices[config.tokens.SOL]) || getSolPriceUsd() || 0;
  if (solPrice > 0) setSolPriceUsd(solPrice);

  const balances = [{
    mint: config.tokens.SOL,
    symbol: "SOL",
    balance: solBalance + wrappedSol,
    pricePerToken: solPrice,
    usdValue: (solBalance + wrappedSol) * solPrice,
  }];
  for (const [mint, q] of byMint) {
    const pricePerToken = Number(prices[mint]) || 0;
    balances.push({
      mint,
      symbol: mint === config.tokens.USDC ? "USDC" : (getCachedSymbol(mint) || mint.slice(0, 8)),
      balance: q.balance,
      amountRaw: q.amount_raw,
      decimals: q.decimals,
      uiBalance: q.ui_balance,
      pricePerToken,
      // USD stays UI figure × price (today's number): whether the price feed quotes a
      // scaled-UI mint per scaled or per raw unit is not established, and USD only feeds the
      // dust / tier decisions. For every other mint the UI figure IS the balance.
      usdValue: q.ui_balance * pricePerToken,
    });
  }

  return {
    balances,
    totalUsdValue: balances.reduce((sum, item) => sum + item.usdValue, 0),
    recoverableRentSol,
  };
}

/**
 * The wallet's balance of ONE mint (whole tokens, every token account of the mint summed),
 * read on the PRIMARY RPC (`RPC_URL` — the connection close and swap transactions are sent
 * and confirmed on) at `confirmed` commitment, evaluated at or after `minContextSlot` and,
 * when `afterSignature` is given, at or after that transaction's slot.
 *
 * Why not getWalletBalances: that read goes through the read-only failover pool
 * (tools/rpc.js round-robins several endpoints, a public node included), two calls (SPL +
 * Token-2022) with no minimum slot, so right after a close it can be answered by a node that
 * has not processed the close yet (CLAUDIA-SOL 2026-10-18: 31.55 tokens read 1.8 s after a
 * close that returned ~2,724). With a minimum slot a lagging node refuses instead (RPC error
 * -32016) → `{ balance: null, behind: true }`. Any other error throws.
 */
export async function readWalletMintBalance(mint, { minContextSlot = null, afterSignature = null } = {}) {
  const conn = getConnection();
  const owner = getWallet().publicKey;
  let minSlot = Number.isFinite(Number(minContextSlot)) && Number(minContextSlot) > 0 ? Number(minContextSlot) : null;
  if (afterSignature) {
    try {
      const { value } = await conn.getSignatureStatuses([afterSignature]);
      const slot = Number(value?.[0]?.slot);
      if (Number.isFinite(slot) && slot > 0) minSlot = Math.max(minSlot ?? 0, slot);
    } catch { /* the close slot (or none) still applies */ }
  }
  const cfg = { commitment: "confirmed", encoding: "jsonParsed" };
  if (minSlot) cfg.minContextSlot = minSlot;
  const response = await conn._rpcRequest("getTokenAccountsByOwner", [owner.toBase58(), { mint: String(mint) }, cfg]);
  if (response?.error) {
    if (Number(response.error.code) === -32016 || /minimum context slot/i.test(String(response.error.message || ""))) {
      return { balance: null, behind: true, slot: null, min_slot: minSlot };
    }
    throw new Error(`getTokenAccountsByOwner (${response.error.code ?? "?"}): ${response.error.message || "RPC error"}`);
  }
  // A node that ignores minContextSlot answers from an older slot instead of refusing: the same
  // "behind" as -32016 (efficiency review C4).
  const answeredSlot = Number(response?.result?.context?.slot);
  if (minSlot && Number.isFinite(answeredSlot) && answeredSlot < minSlot) {
    return { balance: null, behind: true, slot: answeredSlot, min_slot: minSlot };
  }
  // Real quantity (raw ÷ 10^decimals): this figure is compared with the close's expected base
  // tokens (raw-based) and sold as is. `amount_raw` / `decimals` accompany it when every account
  // carried a raw amount; `ui_balance` only when the RPC's UI figure differs (ScaledUiAmount).
  const parts = [];
  for (const { account } of response?.result?.value || []) {
    const q = parsedTokenQuantity(account?.data?.parsed?.info?.tokenAmount);
    if (q.raw != null ? q.raw > 0n : q.ui > 0) parts.push(q);
  }
  const sum = sumTokenQuantities(parts);
  return {
    balance: sum.balance,
    ...(sum.amount_raw != null ? { amount_raw: sum.amount_raw, decimals: sum.decimals } : {}),
    ...(isScaledUiBalance(sum.balance, sum.ui_balance) ? { ui_balance: sum.ui_balance } : {}),
    behind: false, slot: Number(response?.result?.context?.slot) || null, min_slot: minSlot,
  };
}

/** The agent's wallet public key (base58), or null if the key isn't configured. */
export function getWalletAddress() {
  try {
    return getWallet().publicKey.toString();
  } catch {
    return null;
  }
}

const JUPITER_SWAP_V2_API = "https://api.jup.ag/swap/v2";
const DEFAULT_JUPITER_API_KEY = "b15d42e9-e0e4-4f90-a424-ae41ceeaa382";

function getJupiterApiKey() {
  return config.jupiter.apiKey || process.env.JUPITER_API_KEY || DEFAULT_JUPITER_API_KEY;
}

/**
 * Query string of a Swap V2 `/order` request (pure). `taker` omitted = a
 * hypothetical quote (no balance check, no transaction); `slippageBps` only
 * when finite and positive (otherwise Jupiter's RTSE picks the tolerance).
 */
export function buildJupiterOrderQuery({ inputMint, outputMint, amountRaw, taker = null, slippageBps = null, excludeRouters = null }) {
  const search = new URLSearchParams({
    inputMint,
    outputMint,
    amount: String(amountRaw),
  });
  if (taker) search.set("taker", String(taker));
  if (Number.isFinite(slippageBps) && slippageBps > 0) {
    search.set("slippageBps", String(Math.round(slippageBps)));
  }
  if (excludeRouters) search.set("excludeRouters", String(excludeRouters));
  return search;
}

/**
 * Get current wallet balances: SOL, USDC, and all SPL tokens using standard
 * Solana RPC account reads, with USD prices supplied by Jupiter.
 */
/**
 * `freshPositions: false` reuses the getMyPositions in-process cache (5-min
 * TTL) instead of forcing an on-chain rescan — used by the piggyback AUM
 * sampler, which runs right after the management cycle has already done a
 * force-fresh fetch (so the cache is seconds old and the rescan would be
 * pure duplicate RPC load).
 */
// Successful snapshots → when their SOL balance was asked for (env-snapshot.js; the result's shape is unchanged).
const _snapshotAskedAt = new WeakMap();
let _lastSnapshot = null;
export const walletReadAt = (snapshot) => (snapshot && typeof snapshot === "object" ? _snapshotAskedAt.get(snapshot) ?? null : null);
/** The newest successful snapshot of this process, or null. No request. */
export const peekWalletSnapshot = () => _lastSnapshot;

export async function getWalletBalances({ freshPositions = true, mintOverride = null, proWaitMs = null } = {}) {
  let walletAddress;
  try {
    walletAddress = getWallet().publicKey.toString();
  } catch {
    return { wallet: null, sol: 0, sol_price: 0, sol_usd: 0, usdc: 0, tokens: [], total_usd: 0, error: "Wallet not configured" };
  }

  // callRpc already performs endpoint failover and bounded retries. Retrying
  // this whole multi-call snapshot would amplify provider load on failures.
  const maxRetries = 1;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const askedAt = Date.now();
      const data = await fetchRpcWalletSnapshot(walletAddress, { mintOverride });
      const balances = data.balances || [];

      // ─── Find SOL and USDC ────────────────────────────────────
      const solEntry = balances.find(b => b.mint === config.tokens.SOL || b.symbol === "SOL");
      const usdcEntry = balances.find(b => b.mint === config.tokens.USDC || b.symbol === "USDC");

      const solBalance = solEntry?.balance || 0;
      const solPrice = solEntry?.pricePerToken || 0;
      const solUsd = solEntry?.usdValue || 0;
      if (solPrice > 0) setSolPriceUsd(solPrice); // feed the shared display-price cache
      const usdcBalance = usdcEntry?.balance || 0;

      // ─── Map all tokens ───────────────────────────────────────
      // `balance` = real quantity (raw ÷ 10^decimals); `amount_raw` (string) + `decimals` are
      // what a sell-all passes to swapToken; `ui_balance` appears only when the RPC's UI figure
      // differs (a Token-2022 ScaledUiAmount mint).
      const enrichedTokens = balances.map(b => ({
        mint: b.mint,
        symbol: b.symbol || b.mint.slice(0, 8),
        balance: b.balance,
        ...(b.amountRaw != null ? { amount_raw: b.amountRaw, decimals: b.decimals } : {}),
        ...(isScaledUiBalance(b.balance, b.uiBalance) ? { ui_balance: b.uiBalance } : {}),
        usd: b.usdValue ? Math.round(b.usdValue * 100) / 100 : null,
      }));

      // ─── Calculate Deployed Value & AUM ───────────────────────
      let deployedSol = 0;
      let deployedUsd = 0;
      let unclaimedFeesSol = 0;
      let unclaimedFeesUsd = 0;
      let rentSol = 0;
      let rentUsd = 0;

      // Fallback estimate for DLMM position-account rent, used ONLY if the
      // batched on-chain measurement below fails. The real rent varies with
      // range width (bin count), so a hardcoded constant is never right
      // per-position — we measure it instead (see the getMultipleAccountsInfo
      // block after this loop). This is the last-resort value only.
      const METEORA_DLMM_RENT_SOL_FALLBACK = 0.065;
      const positionPubkeys = [];
      let aumUntrackedPositionCount = 0;
      let aumValuationComplete = true;
      let aumProUnread = false;
      try {
        const { getMyPositions } = await import("./dlmm.js");
        const result = await getMyPositions({ force: freshPositions, silent: true, ...(proWaitMs != null ? { proWaitMs } : {}) });
        const aumPositions = new Map(
          (Array.isArray(result?.positions) ? result.positions : [])
            .filter((p) => p?.position)
            .map((p) => [p.position, p]),
        );

        // A manual deployment can be visible to the owner discovery scan
        // before the adoption dwell writes it into local state. The wallet
        // balance has already fallen, so omitting that row creates a false AUM
        // valley. Include only a recent, value-bearing discovery extra and
        // exclude any position already marked closed locally.
        const discovery = getPositionDiscoverySnapshot();
        const discoveryAt = discovery?.snapshot_at ? Date.parse(discovery.snapshot_at) : NaN;
        const discoveryFresh = Number.isFinite(discoveryAt)
          && (Date.now() - discoveryAt) <= 2 * 60 * 1000;
        if (discoveryFresh) {
          for (const p of discovery.positions) {
            if (!p?.position || aumPositions.has(p.position)) continue;
            if (peekTrackedPosition(p.position)?.closed) continue; // read-only: no persistence mark
            aumUntrackedPositionCount++;
            if (!Number.isFinite(Number(p.total_value_usd))) {
              aumValuationComplete = false;
              continue;
            }
            aumPositions.set(p.position, p);
          }
        }

        for (const p of aumPositions.values()) {
            const val = p.total_value_usd || 0;
            if (p.pro_unread) { aumValuationComplete = false; aumProUnread = true; } // DLMM Pro: no value, or one that may be in the wallet by now
            const unclaimed = p.unclaimed_fees_usd || 0;

            if (config.management.solMode) {
              // val and unclaimed are in SOL
              deployedSol += val;
              deployedUsd += val * solPrice;
              unclaimedFeesSol += unclaimed;
              unclaimedFeesUsd += unclaimed * solPrice;
            } else {
              // val and unclaimed are in USD
              deployedUsd += val;
              deployedSol += solPrice > 0 ? (val / solPrice) : 0;
              unclaimedFeesUsd += unclaimed;
              unclaimedFeesSol += solPrice > 0 ? (unclaimed / solPrice) : 0;
            }
            if (p.position) positionPubkeys.push(p.position);
        }
        if (aumUntrackedPositionCount > 0) {
          log("wallet", `[AUM] Including ${aumUntrackedPositionCount} recently discovered position(s) before adoption`);
        }
      } catch (e) {
        log("wallet_error", `Failed to retrieve deployed positions for AUM: ${e.message}`);
        aumValuationComplete = false;
      }

      // Position-account rent (refundable at close). The rent locked in a DLMM
      // position is exactly the lamports balance of its program-owned position
      // account, whose address we already have (p.position). Measure it with one
      // batched read instead of a hardcoded estimate — the old 0.065 constant
      // showed phantom drawdown for wide ranges (real rent ~0.08 SOL). Chunked at
      // 100 (getMultipleAccountsInfo limit). On any failure, fall back to the
      // per-position estimate so this never breaks getWalletBalances.
      if (positionPubkeys.length > 0) {
        try {
          for (let i = 0; i < positionPubkeys.length; i += 100) {
            const chunk = positionPubkeys.slice(i, i + 100).map((pk) => new PublicKey(pk));
            const infos = await callRpc(
              (conn) => conn.getMultipleAccountsInfo(chunk, "confirmed"),
              { method: "getMultipleAccounts", itemCount: chunk.length },
            );
            for (const info of infos) {
              if (info && typeof info.lamports === "number") {
                rentSol += info.lamports / LAMPORTS_PER_SOL;
              } else {
                // Null entry (account not found) — use the fallback estimate.
                rentSol += METEORA_DLMM_RENT_SOL_FALLBACK;
              }
            }
          }
        } catch (e) {
          log("wallet_warn", `Failed to measure position rent; using estimate: ${e.message}`);
          rentSol = positionPubkeys.length * METEORA_DLMM_RENT_SOL_FALLBACK;
        }
        rentUsd = rentSol * solPrice;
      }

      // Recoverable rent locked in the wallet's token accounts (one ATA per
      // position's base token, ~0.002 SOL each). It's our SOL — just held in
      // separate accounts that getBalance() doesn't see — so counting it keeps
      // AUM flat across open/close instead of dipping when an ATA is created or
      // stranded empty. (Part A reclaims it; this keeps the graph honest meanwhile.)
      let recoverableRentSol = 0;
      try {
        recoverableRentSol = Number(data.recoverableRentSol) || 0;
      } catch (e) {
        log("wallet_warn", `Failed to read token-account rent for AUM: ${e.message}`);
      }
      const recoverableRentUsd = recoverableRentSol * solPrice;

      // Held SPL tokens sitting idle in the wallet (e.g. a base token left
      // unsold by the exit-swap price-impact guard or held back by the dust
      // sweeper). Helius's whole-wallet `data.totalUsdValue` already includes
      // these — but `totalSol` had no equivalent term, so any held token was
      // counted in total_usd and silently dropped from total_sol. Build the
      // list excluding the SOL/wrapped-SOL entry by MINT identity (never by
      // array index — Helius doesn't guarantee ordering) and dust/zero
      // balances. USDC is kept — it's a real asset with the same omission.
      let heldTokensUsd = 0;
      let heldTokensSol = 0;
      let heldTokens = [];
      try {
        const solMint = solEntry?.mint ?? config.tokens.SOL;
        heldTokens = balances
          .filter((b) => {
            const isSol = b.mint === config.tokens.SOL || b.mint === solMint || b.symbol === "SOL";
            if (isSol) return false;
            const bal = Number(b.balance) || 0;
            return bal > 0;
          })
          .map((b) => ({
            mint: b.mint,
            symbol: b.symbol || (b.mint ? b.mint.slice(0, 8) : "?"),
            balance: b.balance,
            usd: b.usdValue ? Math.round(b.usdValue * 100) / 100 : 0,
          }));
        heldTokensUsd = heldTokens.reduce((s, t) => s + (t.usd || 0), 0);
        heldTokensSol = solPrice > 0 ? heldTokensUsd / solPrice : 0;
      } catch (e) {
        log("wallet_warn", `Failed to compute held-token AUM component: ${e.message}`);
        heldTokensUsd = 0;
        heldTokensSol = 0;
        heldTokens = [];
      }

      const idleSol = solBalance;
      const idleUsd = solUsd;
      // NOTE the asymmetry here is deliberate, not a bug: `data.totalUsdValue`
      // is the whole-wallet RPC/Jupiter USD figure and already includes every held
      // SPL token (that's the bug this fixes for totalSol), so adding
      // heldTokensUsd into totalUsdVal AGAIN would double-count it. Only
      // totalSol needs the new term, because it never had a token component
      // at all.
      const totalSol = idleSol + deployedSol + unclaimedFeesSol + rentSol + recoverableRentSol + heldTokensSol;
      const totalUsdVal = (data.totalUsdValue || 0) + deployedUsd + unclaimedFeesUsd + rentUsd + recoverableRentUsd;

      const snapshot = {
        wallet: walletAddress,
        sol: Math.round(solBalance * 1e6) / 1e6,
        sol_price: Math.round(solPrice * 100) / 100,
        sol_usd: Math.round(solUsd * 100) / 100,
        usdc: Math.round(usdcBalance * 100) / 100,
        tokens: enrichedTokens,
        aum: {
          idle_sol: Math.round(idleSol * 1e6) / 1e6,
          idle_usd: Math.round(idleUsd * 100) / 100,
          deployed_sol: Math.round(deployedSol * 1e6) / 1e6,
          deployed_usd: Math.round(deployedUsd * 100) / 100,
          unclaimed_sol: Math.round(unclaimedFeesSol * 1e6) / 1e6,
          unclaimed_usd: Math.round(unclaimedFeesUsd * 100) / 100,
          rent_sol: Math.round(rentSol * 1e6) / 1e6,
          rent_usd: Math.round(rentUsd * 100) / 100,
          recoverable_rent_sol: Math.round(recoverableRentSol * 1e6) / 1e6,
          recoverable_rent_usd: Math.round(recoverableRentUsd * 100) / 100,
          tokens_sol: Math.round(heldTokensSol * 1e6) / 1e6,
          tokens_usd: Math.round(heldTokensUsd * 100) / 100,
          held_tokens: heldTokens,
          untracked_position_count: aumUntrackedPositionCount,
          // Positions valued in this sample (display only: the management header uses it to
          // tell whether the sample's idle SOL still matches the open set — mgmt-header.js).
          position_count: positionPubkeys.length,
          valuation_complete: aumValuationComplete,
          ...(aumProUnread ? { pro_unread: true } : {}),
          total_sol: Math.round(totalSol * 1e6) / 1e6,
          total_usd: Math.round(totalUsdVal * 100) / 100,
        },
        total_usd: Math.round(totalUsdVal * 100) / 100,
      };
      _snapshotAskedAt.set(snapshot, askedAt);
      _lastSnapshot = snapshot;
      return snapshot;
    } catch (error) {
      log("wallet_error", `Attempt ${attempt}/${maxRetries} failed: ${error.message}`);
      if (attempt === maxRetries) {
        return {
          wallet: walletAddress,
          sol: 0,
          sol_price: 0,
          sol_usd: 0,
          usdc: 0,
          tokens: [],
          total_usd: 0,
          error: error.message,
        };
      }
    }
  }
}

/**
 * Swap tokens via Jupiter Swap API V2 (order → sign → execute).
 */
const SOL_MINT = "So11111111111111111111111111111111111111112";

// Normalize any SOL-like address to the correct wrapped SOL mint
export function normalizeMint(mint) {
  if (!mint) return mint;
  const SOL_MINT = "So11111111111111111111111111111111111111112";
  if (
    mint === "SOL" || 
    mint === "native" || 
    /^So1+$/.test(mint) || 
    (mint.length >= 32 && mint.length <= 44 && mint.startsWith("So1") && mint !== SOL_MINT)
  ) {
    return SOL_MINT;
  }
  return mint;
}

/**
 * Fetch a Jupiter Swap V2 order as a read-only quote (no sign, no execute).
 * Same endpoint/params as swapToken so the quoted outAmount reflects what the
 * real swap would deliver. Used by the exit-swap
 * price-impact guard and the close-efficiency gate. Throws on any API failure —
 * callers fail-open. `amount` is in UI units (decimals resolved on-chain for
 * non-SOL inputs); pass `amount_raw` (smallest units, e.g. a prior quote's
 * out_amount) instead to skip the decimals lookup entirely.
 *
 * `skip_taker` omits the taker param — REQUIRED for hypothetical quotes on a
 * token we don't currently hold, because with a taker Jupiter validates that
 * wallet's input balance and returns "Insufficient funds" instead of a price
 * (this silently killed every close-efficiency round-trip probe 2026-07-22..25:
 * its sell leg quotes a base token the wallet only receives AFTER the close).
 * The quote is otherwise equivalent — measured drift vs. a taker quote is
 * ~0.01% on outAmount. Callers pricing a balance they DO hold (the exit-swap
 * guard) keep the taker so the quote matches the real swap exactly.
 */
// Jupiter Swap V2 deadlines (2026-12-01, efficiency review T1).
//  - /order (the quote and the unsigned transaction): 8 s. Nothing is signed or broadcast before
//    /order answers, so a timeout is an ordinary failed request: getSwapQuote throws (its callers
//    fail open), swapToken returns { success: false } into the caller's existing retry path.
//  - /execute (POSTs the SIGNED transaction; Jupiter lands it): deliberately NO deadline. Aborting
//    the request does not stop Jupiter from landing the swap; reporting "failed" there would send
//    swapBaseToSolWithRetry / the dust sweeper / a straddle unwind into another /order and a
//    second sale, or record no swap although the tokens were sold. undici's own 300 s header
//    timeout is unchanged (see docs/system-logic/02 and the efficiency review T1 notes).
export const JUPITER_ORDER_TIMEOUT_MS = 8000;

/** Body of a failed /order answer for the error text; never throws (the status is what matters). */
async function orderBodyText(res) {
  try {
    return String(await res.text());
  } catch (e) {
    return `(body not read: ${e?.code === "HTTP_DEADLINE" ? "deadline" : (e?.message || "error")})`;
  }
}

/** A raw amount given as a digit string or a bigint → its exact decimal string; anything else → null. */
function exactRawAmountString(amountRaw) {
  if (typeof amountRaw !== "string" && typeof amountRaw !== "bigint") return null;
  const r = toRawBigInt(amountRaw);
  return r != null ? r.toString() : null;
}

export async function getSwapQuote({ input_mint, output_mint, amount, amount_raw, skip_taker = false }) {
  input_mint = normalizeMint(input_mint);
  output_mint = normalizeMint(output_mint);

  const wallet = getWallet();
  const connection = getConnection();

  let amountStr;
  if (amount_raw != null) {
    // A digit string / bigint (a wallet balance's raw amount) is sent exactly; a number (a prior
    // quote's out_amount) is floored as before.
    amountStr = exactRawAmountString(amount_raw) ?? Math.floor(Number(amount_raw)).toString();
  } else {
    let decimals = 9;
    if (input_mint !== config.tokens.SOL) {
      const mintInfo = await connection.getParsedAccountInfo(new PublicKey(input_mint));
      decimals = mintInfo.value?.data?.parsed?.info?.decimals ?? 9;
    }
    amountStr = Math.floor(amount * Math.pow(10, decimals)).toString();
  }

  const search = buildJupiterOrderQuery({
    inputMint: input_mint,
    outputMint: output_mint,
    amountRaw: amountStr,
    taker: skip_taker ? null : wallet.publicKey.toString(),
  });
  const jupiterApiKey = getJupiterApiKey();
  const orderRes = await fetchWithDeadline(`${JUPITER_SWAP_V2_API}/order?${search.toString()}`, {
    headers: jupiterApiKey ? { "x-api-key": jupiterApiKey } : {},
  }, { timeoutMs: JUPITER_ORDER_TIMEOUT_MS, label: "Jupiter quote" });
  if (!orderRes.ok) {
    // The status must reach the message even when the body read fails or runs past the deadline
    // (a 429 is told apart by "429" in the text).
    throw new Error(`Swap V2 quote failed: ${orderRes.status} ${await orderBodyText(orderRes)}`);
  }
  const order = await orderRes.json();
  if (order.errorCode || order.errorMessage) {
    throw new Error(`Swap V2 quote error: ${order.errorMessage || order.errorCode}`);
  }
  return {
    in_amount: order.inAmount != null ? Number(order.inAmount) : null,
    out_amount: order.outAmount != null ? Number(order.outAmount) : null, // smallest units of output mint
    price_impact_pct: order.priceImpactPct != null ? Number(order.priceImpactPct) : null,
  };
}

/**
 * Read a confirmed swap transaction once (parsed, retried like fetchTxFeeLamports: 4 × 800 ms)
 * and return its fee and what it delivered to `wallet` (close-audit.js swapLandedOutput).
 * Read-only. `{ fee_lamports: null, landed: null }` when the transaction cannot be read.
 */
export async function fetchSwapTxOutcome(conn, signature, { wallet, outputMint, attempts = 4, delayMs = 800 } = {}) {
  const { swapLandedOutput } = await import("../close-audit.js");
  const outcome = (tx) => {
    const fee = Number.isFinite(Number(tx.meta.fee)) ? Number(tx.meta.fee) : null;
    return { fee_lamports: fee, landed: swapLandedOutput(tx, wallet, outputMint) };
  };
  for (let i = 0; i < attempts; i++) {
    try {
      const tx = await conn.getParsedTransaction(signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
      if (tx?.meta) return outcome(tx);
    } catch (e) {
      // A version-1 swap (Jupiter signs some as version 1) is refused at version 0 — on every
      // attempt, so the old loop always fell back to the quote. Read it ONCE raw (tx-version.js).
      if (unsupportedTxVersion(e)) {
        const r = await readAfterVersionRefusal(e, signature, (method, params) => rawRpcRequest(conn, method, params));
        if (r?.tx?.meta) return outcome(r.tx);
        log("wallet_warn", `[SWAP_OUTCOME] ${String(signature).slice(0, 8)}: ${r?.reason || "transaction version"} — landed output not read, the quote is used`);
        return { fee_lamports: null, landed: null };
      }
      /* not indexed yet — retry */
    }
    if (i < attempts - 1) await new Promise((r) => setTimeout(r, delayMs));
  }
  return { fee_lamports: null, landed: null };
}

/**
 * Is `signature` in the history of the wallet's token accounts of `mint`? true / false, or null when
 * the listing failed or does not reach back to `sinceSlot`. One bounded look, never throws.
 */
export async function tokenHistoryHas(mint, signature, sinceSlot = null) {
  try {
    const conn = getConnection();
    const { value } = await conn.getParsedTokenAccountsByOwner(getWallet().publicKey, { mint: new PublicKey(mint) }, "confirmed");
    let complete = value.length > 0 && sinceSlot != null; // no account now: it may have been closed since
    for (const { pubkey } of value) {
      const list = await conn.getSignaturesForAddress(pubkey, { limit: 100 }, "confirmed");
      if (list.some((s) => s.signature === signature)) return true;
      if (list.length >= 100 && !(list.at(-1).slot < sinceSlot)) complete = false;
    }
    return complete ? false : null;
  } catch { return null; }
}

/**
 * Read-only `GET /swap/v2/build` quote (efficiency review J1, jupiter-build-shadow.js; LOG ONLY).
 * Nothing is signed or sent: the answer is a quote plus raw instructions, and only the quote is
 * read. `taker` is a required parameter of /build (a request without it answers 400 "Required"),
 * so the caller passes the bot wallet's PUBLIC key — the same key every /order already carries.
 * 5 s deadline (fetchWithDeadline). Never throws for an HTTP status: returns { http_status, body
 * (parsed JSON or null), ratelimit_remaining (number or null) }; a deadline or network error
 * rejects (the shadow records it as a status).
 */
export async function fetchJupiterBuildQuote({ input_mint, output_mint, amount_raw, taker, timeoutMs = 5000 }) {
  // /build takes the same four parameters as a taker /order (and nothing else here: no slippage,
  // no platform fee), so the same pure builder makes the query.
  const search = buildJupiterOrderQuery({
    inputMint: String(input_mint),
    outputMint: String(output_mint),
    amountRaw: String(amount_raw),
    taker: String(taker),
  });
  const jupiterApiKey = getJupiterApiKey();
  const res = await fetchWithDeadline(`${JUPITER_SWAP_V2_API}/build?${search.toString()}`, {
    headers: jupiterApiKey ? { "x-api-key": jupiterApiKey } : {},
  }, { timeoutMs, label: "Jupiter build shadow" });
  let remaining = null;
  try {
    const h = res.headers?.get?.("x-ratelimit-remaining");
    if (h != null && h !== "" && Number.isFinite(Number(h))) remaining = Number(h);
  } catch { /* no headers */ }
  let body = null;
  try { body = await res.json(); } catch (e) {
    if (e?.code === "HTTP_DEADLINE") throw e;
    body = null;
  }
  return { http_status: res.status, body, ratelimit_remaining: remaining };
}

/**
 * The swap's `after_execute` hook (jupiter-build-shadow.js): called at most once per swapToken
 * call, only after /execute accepted the swap (HTTP OK, status not "Failed") — never on a failure
 * path. The context is built by `makeCtx` INSIDE the try, so nothing evaluated for the hook can
 * throw into the swap. Synchronous, never throws, and whatever the hook returns is ignored (a
 * returned promise gets a rejection handler) — the swap's own result and timing cannot depend on it.
 */
function notifyAfterExecute(hook, makeCtx) {
  if (typeof hook !== "function") return;
  try {
    const p = hook(makeCtx());
    if (p && typeof p.then === "function") p.then(() => {}, () => {});
  } catch { /* shadow only */ }
}

// D2: a swap counts as in flight until it has settled.
export async function swapToken(...args) {
  return withActivity("swap", () => swapTokenInner(...args));
}

async function swapTokenInner({
  input_mint,
  output_mint,
  amount,
  // The input amount in the mint's smallest units (digit string or bigint), sent to /order
  // exactly — what a sell-all passes (the wallet balance's raw amount), so no UI figure and no
  // float round trip is involved and no decimals lookup is made (2026-12-21; a Token-2022
  // ScaledUiAmount mint's UI balance × 10^decimals exceeds what the wallet holds). When absent,
  // `amount` (whole tokens) is converted as before.
  amount_raw = null,
  // Optional fixed slippage cap in basis points. When finite, sent as
  // `slippageBps` on the /order call — Jupiter docs: "If you pass slippageBps
  // to /order, it overrides RTSE with a fixed value." When null/omitted the
  // order keeps Jupiter's RTSE dynamic slippage (the historical behavior).
  // Callers decide the tier (see swapBaseToSolWithRetry in executor.js);
  // this function is mechanism-only.
  slippage_bps = null,
  // Log-only hook (efficiency review J1): called once, only after /execute accepted the swap.
  // Only the after-close exit swap passes one, and only with jupiterBuildShadowMode=shadow.
  after_execute = null,
  // Run-up entry (runup-entry-deploy.js, 2026-12-28); functions, so never from a model's arguments.
  //   before_sign(order)    → a reason to refuse this order: nothing is signed or sent
  //   on_signed(signature)  between signing and sending (null when the fee payer is somebody else,
  //                         so the transaction's id is not ours to know); a throw stops the send
  //   own_fee_payer         leave out the router whose market maker pays the fee (JupiterZ)
  own_fee_payer = false,
  before_sign = null,
  on_signed = null,
}) {
  input_mint  = normalizeMint(input_mint);
  output_mint = normalizeMint(output_mint);

  if (process.env.DRY_RUN === "true") {
    return {
      dry_run: true,
      would_swap: { input_mint, output_mint, amount, ...(amount_raw != null ? { amount_raw: String(amount_raw) } : {}) },
      message: "DRY RUN — no transaction sent",
    };
  }

  try {
    const exactRaw = amount_raw != null ? exactRawAmountString(amount_raw) : null;
    if (amount_raw != null && (exactRaw == null || exactRaw === "0")) {
      throw new Error(`Invalid amount_raw ${String(amount_raw).slice(0, 40)} — a positive integer string of the mint's smallest units is expected`);
    }
    log("swap", `${exactRaw != null ? `${amount ?? "?"} (raw ${exactRaw})` : amount} of ${input_mint} → ${output_mint}`);
    const wallet = getWallet();
    const connection = getConnection();

    // ─── Convert to smallest unit ──────────────────────────────
    let amountStr;
    if (exactRaw != null) {
      amountStr = exactRaw;
    } else {
      let decimals = 9; // SOL default
      if (input_mint !== config.tokens.SOL) {
        const mintInfo = await connection.getParsedAccountInfo(new PublicKey(input_mint));
        decimals = mintInfo.value?.data?.parsed?.info?.decimals ?? 9;
      }
      amountStr = Math.floor(amount * Math.pow(10, decimals)).toString();
      // the last barrier for a swap asked for by hand or by a model: one unit of a 0-decimals mint
      const nft = positionNftReason({ amount_raw: amountStr, decimals });
      if (nft) throw new Error(`Swap refused: ${nft}`);
    }

    // ─── Get Swap V2 order (unsigned tx + requestId) ───────────
    const search = buildJupiterOrderQuery({
      inputMint: input_mint,
      outputMint: output_mint,
      amountRaw: amountStr,
      taker: wallet.publicKey.toString(),
      slippageBps: slippage_bps,
      ...(own_fee_payer === true ? { excludeRouters: "jupiterz" } : {}),
    });
    const orderUrl = `${JUPITER_SWAP_V2_API}/order?${search.toString()}`;
    const jupiterApiKey = getJupiterApiKey();

    const orderRes = await fetchWithDeadline(orderUrl, {
      headers: jupiterApiKey ? { "x-api-key": jupiterApiKey } : {},
    }, { timeoutMs: JUPITER_ORDER_TIMEOUT_MS, label: "Jupiter order" });
    if (!orderRes.ok) {
      // The status must reach the message even when the body read fails or runs past the
      // deadline: the auto-swap retry loop (executor.js isRateLimited) recognises a 429 by
      // "429" in this text and then uses its rate-limit back-off.
      const body = await orderBodyText(orderRes);
      throw new Error(`Swap V2 order failed: ${orderRes.status} ${body}`);
    }

    const order = await orderRes.json();
    if (order.errorCode || order.errorMessage) {
      throw new Error(`Swap V2 order error: ${order.errorMessage || order.errorCode}`);
    }

    const { transaction: unsignedTx, requestId } = order;
    if (typeof before_sign === "function") {
      const refusal = before_sign({ out_amount: order.outAmount ?? null, router: order.router ?? null });
      if (refusal) throw new Error(`Swap V2 order refused before signing: ${refusal}`);
    }

    // ─── Deserialize and sign ─────────────────────────────────
    const tx = VersionedTransaction.deserialize(Buffer.from(unsignedTx, "base64"));
    tx.sign([wallet]);
    const signedTx = Buffer.from(tx.serialize()).toString("base64");
    if (typeof on_signed === "function") {
      on_signed(tx.message.staticAccountKeys[0].equals(wallet.publicKey) ? bs58.encode(tx.signatures[0]) : null);
    }

    // ─── Execute ───────────────────────────────────────────────
    // No deadline here, on purpose (see JUPITER_ORDER_TIMEOUT_MS above): the transaction is
    // signed, and a timeout cannot tell "not landed" from "landed but slow to answer".
    const execRes = await observeFetch(JUPITER_SWAP_V2_API, fetch(`${JUPITER_SWAP_V2_API}/execute`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(jupiterApiKey ? { "x-api-key": jupiterApiKey } : {}),
      },
      body: JSON.stringify({ signedTransaction: signedTx, requestId }),
    }));
    if (!execRes.ok) {
      throw new Error(`Swap V2 execute failed: ${execRes.status} ${await execRes.text()}`);
    }

    const result = await execRes.json();
    if (result.status === "Failed") {
      throw new Error(`Swap failed on-chain: code=${result.code}`);
    }

    log("swap", `SUCCESS tx: ${result.signature}`);
    // The swap was accepted: only now may the log-only build-path quote start
    // (jupiter-build-shadow.js) — once per SOLD swap, never on a failure path. Nothing is awaited.
    if (after_execute) notifyAfterExecute(after_execute, () => ({
      input_mint, output_mint, in_amount_raw: amountStr,
      order_out_raw: order.outAmount ?? null, router: order.router ?? null, fee_bps: order.feeBps ?? null,
      taker: wallet.publicKey.toString(), executed_at: Date.now(),
    }));

    // Look up the actual swap gas fee and what the swap really delivered, from ONE read of the
    // confirmed transaction (retried: it is often not yet queryable right after confirmation).
    // `amount_out` stays Jupiter's `outputAmountResult` (every existing reader keeps its
    // meaning); `amount_out_landed` is the wallet's own change — on a SOL output 0.1 % below
    // Jupiter's figure, Jupiter's fee being taken after the reported output (2026-11-25 study).
    let swap_gas_lamports = 5000;
    let landed = null;
    try {
      const conn = new Connection(process.env.RPC_URL, RPC_CONNECTION_OPTIONS);
      registerRpcConnection(conn, {
        pool: "standard",
        url: process.env.RPC_URL,
        source: "wallet-swap",
      });
      const got = await fetchSwapTxOutcome(conn, result.signature, { wallet: wallet.publicKey.toString(), outputMint: output_mint });
      if (got.fee_lamports != null) swap_gas_lamports = got.fee_lamports;
      landed = got.landed;
    } catch (_) { /* use default */ }

    return {
      success: true,
      tx: result.signature,
      input_mint,
      output_mint,
      amount_in: result.inputAmountResult,
      amount_out: result.outputAmountResult,
      // what landed in the wallet (smallest units of the output mint), null when the
      // transaction could not be read — then the recorded figure falls back to amount_out
      amount_out_landed: landed?.amount_raw ?? null,
      amount_out_source: landed ? "tx_meta" : "quote",
      fee_bps_applied: order.feeBps ?? null,
      fee_mint: order.feeMint ?? null,
      // the router that won the /order (metis | jupiterz | dflow | okx), free on the /order answer
      router: order.router ?? null,
      gas_cost_sol: swap_gas_lamports / 1e9,
    };
  } catch (error) {
    log("swap_error", error.message);
    return { success: false, error: error.message };
  }
}

// Pure classifiers live in the leaf module baseline-classify.js (no state.js import), so the
// backfill script can use the same code; re-exported here for existing importers.
export { classifyWithdrawal, classifySwapPayment, classifyTokenSwap, walkSignaturesInOrder } from "../baseline-classify.js";
// Swaps kept on the baseline object (only those of tokens no position uses — see below).
const TOKEN_SWAPS_CAP = 300;

// A signature that stays unfetchable across this many scans (hourly) is skipped with a
// warning, so one pruned/unavailable transaction cannot stall deposit detection forever.
const BASELINE_STUCK_MAX_SCANS = 6;

/**
 * Programmatically calculate baseline capital by scanning on-chain transfers.
 * Records external DEPOSITS (non-signer positive balance changes) and manual
 * WITHDRAWALS (self-signed System sends, and payments routed through a swap —
 * classifyBaselineWithdrawal). Bot operations (deploys/closes/claims/swaps) are ignored.
 *
 * @param {{ fullRescan?: boolean }} [opts] - fullRescan ignores the
 *   last_signature checkpoint and rescans the full 1000-signature window
 *   (used for the one-time withdrawal backfill; recording is idempotent).
 */
export async function getBaselineDeposits({ fullRescan = false, conn: scanConn = null, minContextSlot = null, signal = null } = {}) {
  let connection, walletAddress;
  try {
    connection = getConnection();
    walletAddress = getWallet().publicKey;
  } catch (err) {
    return { error: "Wallet or Connection not configured: " + err.message };
  }

  const walletStr = walletAddress.toString();
  let scanAborted = false;
  try {
    const { getBaselineState, saveBaselineState } = await import("../state.js");
    const { callRpc: pooledRpc } = await import("./rpc.js");
    // The profit skimmer's pre-skim scan passes the PRIMARY connection and the slot of its
    // balance read: signatures are listed at `confirmed` from a node at or past that slot,
    // so a deposit already in the balance cannot be missing from the scan (2026-11-25).
    const callRpc = scanConn ? (fn) => fn(scanConn) : pooledRpc;
    const sigOpts = scanConn && Number.isFinite(Number(minContextSlot)) ? { minContextSlot: Number(minContextSlot) } : {};
    const sigCommitment = scanConn ? "confirmed" : undefined;
    const baseline = getBaselineState();

    // Backfill new fields on old baselines
    baseline.deposits ??= [];
    baseline.total_deposited ??= 0;
    baseline.withdrawals ??= [];
    baseline.total_withdrawn ??= 0;

    // Build dedupe sets ONCE (not per-tx) — required for idempotent full rescan
    const seenDeposits = new Set(baseline.deposits.map(d => d.signature));
    const seenWithdrawals = new Set(baseline.withdrawals.map(w => w.signature));
    // Swaps of tokens no position (open or closed) has as its base token: a hand trade, a swept
    // airdrop. This scan reads every new wallet transaction anyway, so noting them is free;
    // ledger-truth filters again at report time (a position adopted after the scan).
    baseline.token_swaps ??= [];
    initTokenSwapEvictedTotal(baseline, TOKEN_SWAPS_CAP);
    const seenSwaps = new Set(baseline.token_swaps.map(w => w.signature));
    const positionMints = new Set(getTrackedPositions(false).map(p => p?.base_mint).filter(Boolean));

    // Everything newer than the checkpoint, paged back with `before` — one 1000-row page
    // used to drop anything beyond it. A full rescan keeps its documented 1000 window.
    const until = !fullRescan && baseline.last_signature ? baseline.last_signature : undefined;
    const signatures = [];
    let before;
    for (let page = 0; page < (until ? 10 : 1); page++) {
      const rows = await callRpc(
        (conn) => conn.getSignaturesForAddress(walletAddress, { limit: 1000, until, before, ...sigOpts }, sigCommitment),
        { method: "getSignaturesForAddress", itemCount: 1000 },
      );
      signatures.push(...rows);
      if (rows.length < 1000) break;
      before = rows[rows.length - 1].signature;
      if (page === 9) log("wallet_warn", "[BASELINE] more than 10,000 new signatures since the last scan — older ones are left for the next scan");
    }

    if (signatures.length > 0) {
      // Process new signatures oldest to newest
      const sortedSignatures = [...signatures].reverse();

      // A version-1 transaction is refused at maxSupportedTransactionVersion 0 (-32015) and web3.js
      // cannot validate it at 1, so it is read once more with a raw jsonParsed request at the
      // version the node reported and checked for completeness (tx-version.js, 2026-11-30).
      const rawRequest = (method, params) => callRpc((conn) => rawRpcRequest(conn, method, params), { method });
      let fetchFailure = null; // { signature, reason } of the last signature that could not be read
      const fetchTx = async (sigInfo) => {
        let versionRefusal = null; // the v0 refusal, once seen: later attempts go straight to the higher version
        let reason = null;
        for (let attempt = 0; attempt < 3; attempt++) {
          // 150ms between calls respects Helius free-tier rate limits (10 RPS)
          await new Promise(resolve => setTimeout(resolve, attempt === 0 ? 150 : 1500));
          if (!versionRefusal) {
            let v0Err = null;
            const tx = await callRpc(
              (conn) => conn.getParsedTransaction(sigInfo.signature, {
                maxSupportedTransactionVersion: 0,
                commitment: "confirmed"
              }),
              { method: "getTransaction" },
            ).catch((e) => { v0Err = e; return null; });
            if (tx) return tx;
            if (!unsupportedTxVersion(v0Err)) continue;
            versionRefusal = v0Err;
          }
          let r;
          try {
            r = await readHigherVersionTransaction(versionRefusal, sigInfo.signature, rawRequest);
          } catch (e) {
            reason = `version-${unsupportedTxVersion(versionRefusal)?.version ?? "?"} read failed: ${e.message}`;
            continue;
          }
          if (r.tx) {
            log("wallet", `[BASELINE] ${sigInfo.signature.slice(0, 8)} is a version-${r.version} transaction — read with maxSupportedTransactionVersion ${r.version}`);
            return r.tx;
          }
          reason = r.reason;
          if (r.deterministic) break; // asking again gives the same answer
        }
        fetchFailure = { signature: sigInfo.signature, reason };
        // Stuck on the same signature for too many scans: skip it (loudly) so it
        // cannot block detection forever. Returning a stub advances past it.
        if (baseline.stuck_signature === sigInfo.signature && (baseline.stuck_scans || 0) + 1 >= BASELINE_STUCK_MAX_SCANS) {
          log("wallet_warn", `[BASELINE] ${sigInfo.signature} unfetchable for ${BASELINE_STUCK_MAX_SCANS} scans${reason ? ` (${reason})` : ""} — skipping it; check it by hand for a deposit/withdrawal`);
          return { skipped: true };
        }
        return null;
      };

      const handleTx = (sigInfo, tx) => {
        if (tx.skipped) return;
        // Check if the wallet is a signer (trades, claims, and manual sends)
        const isSigner = tx.transaction.message.accountKeys.some(
          (acc) => accountKeyString(acc) === walletStr && acc.signer
        );

        if (isSigner) {
          if (!seenSwaps.has(sigInfo.signature)) {
            const swap = classifyTokenSwap(tx, walletStr);
            if (swap && !positionMints.has(swap.mint)) {
              baseline.token_swaps.push({ signature: sigInfo.signature, timestamp: new Date(sigInfo.blockTime * 1000).toISOString(), ...swap });
              seenSwaps.add(sigInfo.signature);
            }
          }
          // Signer tx: candidate for a MANUAL WITHDRAWAL — a plain System send, or a payment
          // routed through a swap (Jupiter QR pay: SOL out, nothing back, a token delivered to
          // an account the wallet does not own; withdrawal_type "swap_payment"). Bot operations never
          // qualify (see baseline-classify.js).
          // The live array too: a skim booked by tools/transfer.js while this scan ran is
          // not in the set built at its start (2026-11-25 — no double booking).
          if (seenWithdrawals.has(sigInfo.signature) || baseline.withdrawals.some((x) => x?.signature === sigInfo.signature)) return;
          const w = classifyBaselineWithdrawal(tx, walletStr, sigInfo);
          if (w) {
            baseline.withdrawals.push(w);
            baseline.total_withdrawn += w.amount;
            seenWithdrawals.add(sigInfo.signature);
            if (w.withdrawal_type === "swap_payment") {
              log("wallet", `[BASELINE] swap payment ${sigInfo.signature.slice(0, 8)}: ◎${w.amount.toFixed(6)} spent, ${w.delivered_amount} of ${w.delivered_mint.slice(0, 6)}… delivered to ${w.delivered_to.slice(0, 6)}… — booked as a withdrawal`);
            }
          }
          return;
        }

        // Non-signer tx: candidate for an external DEPOSIT
        if (seenDeposits.has(sigInfo.signature)) return;

        // Find balance change for our wallet
        const accountIndex = tx.transaction.message.accountKeys.findIndex(
          (acc) => accountKeyString(acc) === walletStr
        );
        if (accountIndex === -1) return;

        const pre = tx.meta.preBalances[accountIndex];
        const post = tx.meta.postBalances[accountIndex];
        const change = post - pre;

        // Filter out micro-spam transfers (< 0.01 SOL)
        if (change > 10000000) {
          const changeSol = change / 1e9;
          baseline.deposits.push({
            signature: sigInfo.signature,
            timestamp: new Date(sigInfo.blockTime * 1000).toISOString(),
            amount: changeSol
          });
          baseline.total_deposited += changeSol;
          seenDeposits.add(sigInfo.signature);
        }
      };

      const walk = await walkSignaturesInOrder(sortedSignatures, fetchTx, handleTx, { isAborted: signal ? () => signal.aborted === true : null });
      // Checkpoint = the newest signature actually handled. A stop leaves the
      // unfetched one (and everything after it) for the next scan.
      if (walk.checkpoint) baseline.last_signature = walk.checkpoint;
      if (walk.aborted) {
        scanAborted = true; // cancelled between transactions: the rest is left for the next scan; not a stuck signature
        log("wallet", `[BASELINE] scan cancelled after ${walk.handled}/${sortedSignatures.length} signatures (bounded skimmer scan); the rest is read next scan`);
      } else if (walk.stoppedAt) {
        baseline.stuck_scans = baseline.stuck_signature === walk.stoppedAt ? (baseline.stuck_scans || 0) + 1 : 1;
        baseline.stuck_signature = walk.stoppedAt;
        const why = fetchFailure?.signature === walk.stoppedAt && fetchFailure.reason ? `: ${fetchFailure.reason}` : "";
        log("wallet_warn", `[BASELINE] could not fetch ${walk.stoppedAt} (scan ${baseline.stuck_scans}/${BASELINE_STUCK_MAX_SCANS})${why} — stopped after ${walk.handled}/${sortedSignatures.length} signatures; it is retried next scan`);
      } else {
        baseline.stuck_signature = null;
        baseline.stuck_scans = 0;
      }
      baseline.total_deposited = Math.round(baseline.total_deposited * 1e6) / 1e6;
      baseline.total_withdrawn = Math.round(baseline.total_withdrawn * 1e6) / 1e6;
      trimTokenSwapRing(baseline, TOKEN_SWAPS_CAP);
      saveBaselineState(baseline);
    }

    return {
      wallet: walletStr,
      total_deposited: baseline.total_deposited,
      deposit_count: baseline.deposits.length,
      deposits: baseline.deposits,
      total_withdrawn: baseline.total_withdrawn,
      withdrawals: baseline.withdrawals,
      ...(scanAborted ? { aborted: true } : {}),
    };
  } catch (err) {
    return { error: "Failed to calculate baseline: " + err.message };
  }
}

/**
 * Close an empty Associated Token Account (ATA) to reclaim 0.002 SOL rent.
 * Skip native or wrapped SOL accounts.
 */
async function confirmTx(conn, signature, blockhash, lastValidBlockHeight) {
  try {
    if (blockhash && lastValidBlockHeight) {
      const res = await conn.confirmTransaction({ signature, blockhash, lastValidBlockHeight }, "confirmed");
      if (res?.value?.err) throw new Error(`Transaction failed: ${JSON.stringify(res.value.err)}`);
      return;
    }
  } catch (e) {
    if (e.message && e.message.includes("Transaction failed")) throw e;
  }
  const start = Date.now();
  while (Date.now() - start < 45000) {
    const status = await conn.getSignatureStatus(signature);
    if (status?.value?.confirmationStatus === "confirmed" || status?.value?.confirmationStatus === "finalized") {
      if (status.value.err) throw new Error(`Transaction failed: ${JSON.stringify(status.value.err)}`);
      return;
    }
    await new Promise((r) => setTimeout(r, 1200));
  }
}

/**
 * Withheld Token-2022 transfer fees on a jsonParsed token account (0n when none). Pure.
 * A transfer-fee mint withholds part of every transfer INTO the recipient account; the
 * balance can be 0 while withheld fees remain, and such an account cannot be closed.
 */
export function withheldTransferFee(parsedInfo) {
  const ext = (parsedInfo?.extensions || []).find((e) => e?.extension === "transferFeeAmount");
  const v = ext?.state?.withheldAmount;
  try { return v == null ? 0n : BigInt(String(v)); } catch { return 0n; }
}

/**
 * Instructions that close a token account. CloseAccount fails on a Token-2022
 * account with withheld transfer fees ("An account can only be closed if its withheld
 * fee balance is zero", custom 0x23), so those are harvested to the mint first —
 * harvesting is permissionless and moves only the fees, never the owner's balance. Pure.
 */
export function buildCloseInstructions({ account, mint, owner, programId, withheld = 0n }) {
  const ixs = [];
  if (withheld > 0n && programId.equals(TOKEN_2022_PROGRAM_ID)) {
    ixs.push(createHarvestWithheldTokensToMintInstruction(mint, [account], TOKEN_2022_PROGRAM_ID));
  }
  ixs.push(createCloseAccountInstruction(account, owner, owner, [], programId));
  return ixs;
}

async function readWithheldTransferFee(conn, account, programId) {
  if (!programId.equals(TOKEN_2022_PROGRAM_ID)) return 0n;
  try {
    const info = await conn.getParsedAccountInfo(account, "confirmed");
    return withheldTransferFee(info?.value?.data?.parsed?.info);
  } catch (e) {
    log("wallet_warn", `Could not read withheld transfer fees for ${account.toString()}: ${e.message}`);
    return 0n;
  }
}

/** True only when a confirmed read says the account does not exist (a read failure is "unknown" = false). */
async function tokenAccountIsGone(conn, account) {
  try {
    return (await conn.getAccountInfo(account, "confirmed")) == null;
  } catch {
    return false;
  }
}

export async function closeEmptyTokenAccount(mintAddress) {
  if (isDraining()) return { success: false, reason: "The bot is shutting down: no new transaction is started" }; // D2
  return withActivity("token_account_close", () => closeEmptyTokenAccountInner(mintAddress));
}

async function closeEmptyTokenAccountInner(mintAddress) {
  const mintStr = normalizeMint(mintAddress);
  const SOL_MINT = "So11111111111111111111111111111111111111112";
  if (mintStr === SOL_MINT) {
    return { success: false, reason: "Skipped native/wrapped SOL" };
  }

  let ata = null;
  let conn = null;
  try {
    const wallet = getWallet();
    conn = getConnection();
    const mint = new PublicKey(mintStr);

    // Token-2022 mints (most pump.fun tokens) derive their ATA under a
    // different program id than the classic SPL token program — get it
    // wrong and the lookup just hits a nonexistent address. Read the
    // mint's owning program to pick the right one; fall back to classic
    // if the mint account can't be fetched.
    let programId = TOKEN_PROGRAM_ID;
    try {
      const mintInfo = await conn.getAccountInfo(mint);
      if (mintInfo?.owner?.equals(TOKEN_2022_PROGRAM_ID)) {
        programId = TOKEN_2022_PROGRAM_ID;
      }
    } catch (e) {
      log("wallet_warn", `Failed to read mint owner for ${mintStr}, assuming classic token program: ${e.message}`);
    }

    ata = await getAssociatedTokenAddress(mint, wallet.publicKey, false, programId);

    // Closed a moment ago by this process (an earlier step of the same sweep): a stale read
    // would still show it, and a second close fails on chain.
    if (closedAccounts.has(ata.toString())) {
      log("wallet", `Token account ${ata.toString()} for mint ${mintStr} was already closed in this pass, skipping`);
      return { success: false, reason: "Account already closed" };
    }

    // Verify account exists and balance is 0
    const balanceInfo = await conn.getTokenAccountBalance(ata, "confirmed").catch(() => null);
    if (!balanceInfo) {
      return { success: false, reason: "Account does not exist" };
    }

    const balance = parseFloat(balanceInfo.value.amount);
    if (balance > 0) {
      log("wallet", `Token account ${ata.toString()} still has balance ${balance}, skipping close`);
      return { success: false, reason: "Account has non-zero balance" };
    }

    const withheld = await readWithheldTransferFee(conn, ata, programId);
    log("wallet", `Closing empty token account ${ata.toString()} for mint ${mintStr}${withheld > 0n ? ` (harvesting ${withheld} withheld transfer-fee units to the mint first)` : ""}`);
    const tx = new Transaction().add(...buildCloseInstructions({ account: ata, mint, owner: wallet.publicKey, programId, withheld }));
    await paceSend(); // wallet-ops.js: a no-op unless exitRulesAlwaysOn is enforce
    const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
    tx.recentBlockhash = blockhash;
    tx.feePayer = wallet.publicKey;

    const signature = await conn.sendTransaction(tx, [wallet]);
    await confirmTx(conn, signature, blockhash, lastValidBlockHeight);
    closedAccounts.note(ata.toString());

    log("wallet", `Successfully closed empty token account. Tx: ${signature}`);
    return { success: true, tx: signature };
  } catch (e) {
    // A failure on an account that is gone (closed by a step we did not see, or by the operator)
    // is not an error: re-read it before reporting.
    if (ata && conn && await tokenAccountIsGone(conn, ata)) {
      closedAccounts.note(ata.toString());
      log("wallet", `Token account ${ata.toString()} for mint ${mintStr} no longer exists, nothing to close (${e.message})`);
      return { success: false, reason: "Account does not exist" };
    }
    log("wallet_error", `Failed to close empty token account: ${e.message}`);
    return { success: false, error: e.message };
  }
}

/**
 * Burn any remaining token balance (e.g. dust or unsellable meme token) and close
 * the associated token account in a single transaction, reclaiming the rent
 * (~0.002 SOL) back to the wallet. Supports both classic SPL Token and Token-2022.
 */
export async function burnAndCloseTokenAccount(mintAddress) {
  if (isDraining()) return { success: false, reason: "The bot is shutting down: no new transaction is started" }; // D2
  return withActivity("token_account_burn", () => burnAndCloseTokenAccountInner(mintAddress));
}

async function burnAndCloseTokenAccountInner(mintAddress) {
  const mintStr = normalizeMint(mintAddress);
  const SOL_MINT = "So11111111111111111111111111111111111111112";
  if (mintStr === SOL_MINT) {
    return { success: false, reason: "Skipped native/wrapped SOL" };
  }

  try {
    const wallet = getWallet();
    const conn = getConnection();
    const mint = new PublicKey(mintStr);

    let programId = TOKEN_PROGRAM_ID;
    try {
      const mintInfo = await conn.getAccountInfo(mint);
      if (mintInfo?.owner?.equals(TOKEN_2022_PROGRAM_ID)) {
        programId = TOKEN_2022_PROGRAM_ID;
      }
    } catch (e) {
      log("wallet_warn", `Failed to read mint owner for ${mintStr}, assuming classic token program: ${e.message}`);
    }

    const ata = await getAssociatedTokenAddress(mint, wallet.publicKey, false, programId);

    const balanceInfo = await conn.getTokenAccountBalance(ata).catch(() => null);
    if (!balanceInfo) {
      return { success: false, reason: "Account does not exist" };
    }

    // The last barrier under /burn and scripts/burn_token.js. No price is known here, so an
    // amount of 1 with unreadable decimals is refused too.
    const nft = positionNftReason({ amount_raw: balanceInfo.value.amount, decimals: balanceInfo.value.decimals });
    if (nft) {
      log("wallet_warn", `Burn of ${mintStr} refused: ${nft}`);
      return { success: false, reason: nft };
    }

    const amountRaw = BigInt(balanceInfo.value.amount || "0");
    const decimals = balanceInfo.value.decimals ?? 0;
    // Reported quantity = what is burned (raw ÷ 10^decimals); the RPC's uiAmount is scaled for a
    // ScaledUiAmount mint and is only the fallback.
    const uiAmount = rawToNumber(amountRaw, decimals) ?? balanceInfo.value.uiAmount ?? 0;

    const tx = new Transaction();

    if (amountRaw > 0n) {
      log("wallet", `Burning ${uiAmount} (${amountRaw.toString()}) tokens of mint ${mintStr} in ${ata.toString()}`);
      tx.add(createBurnCheckedInstruction(
        ata,
        mint,
        wallet.publicKey,
        amountRaw,
        decimals,
        [],
        programId
      ));
    }

    const withheld = await readWithheldTransferFee(conn, ata, programId);
    log("wallet", `Closing token account ${ata.toString()} for mint ${mintStr}${withheld > 0n ? ` (harvesting ${withheld} withheld transfer-fee units first)` : ""}`);
    tx.add(...buildCloseInstructions({ account: ata, mint, owner: wallet.publicKey, programId, withheld }));

    await paceSend(); // wallet-ops.js: a no-op unless exitRulesAlwaysOn is enforce
    const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
    tx.recentBlockhash = blockhash;
    tx.feePayer = wallet.publicKey;

    const signature = await conn.sendTransaction(tx, [wallet]);
    await confirmTx(conn, signature, blockhash, lastValidBlockHeight);

    closedAccounts.note(ata.toString());
    log("wallet", `Successfully burned tokens and closed account. Tx: ${signature}`);
    return {
      success: true,
      tx: signature,
      burnedAmount: uiAmount,
      mint: mintStr,
      ata: ata.toString(),
    };
  } catch (e) {
    log("wallet_error", `Failed to burn and close token account: ${e.message}`);
    return { success: false, error: e.message };
  }
}

/**
 * Is a jsonParsed token account empty? The raw amount decides when present (a ScaledUiAmount
 * multiplier of 0 would make uiAmount 0 on a funded account, and one such account fails a whole
 * batch close); uiAmount only when the answer carries no raw amount.
 */
export function isZeroTokenAmount(amt) {
  if (typeof amt?.amount === "string") return amt.amount === "0";
  return amt?.uiAmount === 0;
}

/**
 * List empty (balance-0) token accounts across both the classic and
 * Token-2022 programs. Read-only — used by janitor passes that decide
 * per-mint whether/how to reclaim rent (e.g. sweepWalletDust's ATA janitor).
 */
export async function listEmptyTokenAccounts() {
  const wallet = getWallet();
  const conn = getConnection();
  const owner = wallet.publicKey;

  const empties = [];
  for (const programId of [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID]) {
    const res = await conn.getParsedTokenAccountsByOwner(owner, { programId }, "confirmed");
    for (const { pubkey, account } of res.value) {
      if (closedAccounts.has(pubkey.toString())) continue; // closed a moment ago: the listing is stale
      const amt = account.data.parsed.info.tokenAmount;
      if (isZeroTokenAmount(amt)) {
        empties.push({
          mint: account.data.parsed.info.mint,
          ata: pubkey.toString(),
          lamports: account.lamports,
        });
      }
    }
  }
  return empties;
}

/**
 * Sweep ALL empty (balance-0) token accounts on the wallet, batch-closing them in
 * one tx to reclaim their rent (~0.002 SOL each). Catch-all for ATAs the
 * post-close reclaim misses (dust-skipped swaps, skip_swap, failures, historical).
 * Handles both Token and Token-2022 programs. DRY_RUN-aware. Sends via RPC_URL
 * (rebate-eligible). Caps per run to keep the tx within size limits.
 */
export async function sweepEmptyTokenAccounts(...args) {
  if (isDraining()) return { closed: 0, reclaimed_sol: 0, found: 0 }; // D2: no new sweep during shutdown
  return withActivity("token_account_sweep", () => sweepEmptyTokenAccountsInner(...args));
}

async function sweepEmptyTokenAccountsInner({ max = 25 } = {}) {
  const TOKEN_PROGRAM = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
  const TOKEN_2022 = new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
  try {
    const wallet = getWallet();
    const conn = getConnection();
    const owner = wallet.publicKey;

    const empties = [];
    for (const programId of [TOKEN_PROGRAM, TOKEN_2022]) {
      const res = await conn.getParsedTokenAccountsByOwner(owner, { programId }, "confirmed");
      for (const { pubkey, account } of res.value) {
        if (closedAccounts.has(pubkey.toString())) continue; // closed a moment ago: the listing is stale
        const info = account.data.parsed.info;
        const amt = info.tokenAmount;
        if (isZeroTokenAmount(amt)) {
          empties.push({ pubkey, programId, lamports: account.lamports, mint: new PublicKey(info.mint), withheld: withheldTransferFee(info) });
        }
      }
    }

    if (empties.length === 0) return { closed: 0, reclaimed_sol: 0, found: 0 };

    // One account with withheld transfer fees used to fail the whole batch; each is
    // now harvested first, which adds its mint to the tx — budget unique account keys
    // (legacy tx ≈ 1232 bytes ≈ 30 keys incl. owner + programs).
    const batch = [];
    const keys = new Set();
    for (const e of empties) {
      if (batch.length >= max) break;
      const add = [e.pubkey.toString(), ...(e.withheld > 0n ? [e.mint.toString()] : [])].filter((k) => !keys.has(k));
      if (keys.size + add.length > 26) break;
      add.forEach((k) => keys.add(k));
      batch.push(e);
    }
    const reclaimedSol = Math.round((batch.reduce((s, e) => s + e.lamports, 0) / LAMPORTS_PER_SOL) * 1e6) / 1e6;

    if (process.env.DRY_RUN === "true") {
      log("wallet", `[DRY_RUN] Would close ${batch.length} empty token account(s), reclaiming ~${reclaimedSol} SOL (${empties.length} found).`);
      return { closed: 0, reclaimed_sol: reclaimedSol, found: empties.length, dry_run: true };
    }

    const tx = new Transaction();
    for (const e of batch) {
      tx.add(...buildCloseInstructions({ account: e.pubkey, mint: e.mint, owner, programId: e.programId, withheld: e.withheld }));
    }
    const harvested = batch.filter((e) => e.withheld > 0n).length;
    if (harvested > 0) log("wallet", `Harvesting withheld transfer fees to the mint on ${harvested} Token-2022 account(s) before closing`);
    await paceSend(); // wallet-ops.js: a no-op unless exitRulesAlwaysOn is enforce
    const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
    tx.recentBlockhash = blockhash;
    tx.feePayer = owner;
    const signature = await conn.sendTransaction(tx, [wallet]);
    await confirmTx(conn, signature, blockhash, lastValidBlockHeight);

    const remaining = empties.length - batch.length;
    for (const e of batch) closedAccounts.note(e.pubkey.toString());
    log("wallet", `Swept ${batch.length} empty token account(s), reclaimed ~${reclaimedSol} SOL${remaining > 0 ? ` (${remaining} remaining)` : ""}. Tx: ${signature}`);
    return { closed: batch.length, reclaimed_sol: reclaimedSol, found: empties.length, remaining, tx: signature };
  } catch (e) {
    log("wallet_error", `sweepEmptyTokenAccounts failed: ${e.message}`);
    return { closed: 0, reclaimed_sol: 0, error: e.message };
  }
}

/**
 * /burn rails (operator Telegram menu, 2026-09-26). Pure: decides whether a wallet token
 * may be burned via the menu. A token is burnable only when it is not SOL/USDC, not the
 * base token of an OPEN tracked position, not a position / order NFT, and worth at most `maxUsd` (unpriced balances
 * count as $0 — the card shows the raw balance so the operator sees what is destroyed).
 * @returns {{ ok: boolean, reason: string|null }}
 */
export function evaluateBurnEligibility(token, { openMints = new Set(), maxUsd = 1, solMint = "So11111111111111111111111111111111111111112", usdcMint = null } = {}) {
  const mint = String(token?.mint || "");
  if (!mint) return { ok: false, reason: "no mint" };
  if (mint === solMint) return { ok: false, reason: "native/wrapped SOL" };
  if (usdcMint && mint === usdcMint) return { ok: false, reason: "USDC" };
  if (openMints.has(mint)) return { ok: false, reason: "base token of an open position" };
  const nft = positionNftReason(token);
  if (nft) return { ok: false, reason: nft };
  const usd = Number(token?.usd) || 0;
  const cap = Number(maxUsd);
  if (Number.isFinite(cap) && cap >= 0 && usd > cap) return { ok: false, reason: `worth $${usd.toFixed(2)} > burnMaxUsd $${cap}` };
  if (!(Number(token?.balance) > 0)) return { ok: false, reason: "empty account (rent janitor closes it)" };
  return { ok: true, reason: null };
}

