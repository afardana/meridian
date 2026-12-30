import { config } from "../config.js";
import { getGmgnTokenFees, hasGmgnApiKey } from "./gmgn.js";
import { fetchWithDeadline } from "../http-deadline.js";
import { noteStoryLookup, tokenStory } from "../token-story.js";
import { DESCRIPTION_TIMEOUT_MS, profileFacts } from "../token-profile.js";

const DATAPI_BASE = "https://datapi.jup.ag/v1";
// 8 s per Jupiter token request (2026-12-01, efficiency review T1). These are screening and LLM
// tool reads; a timeout throws (or returns null where the function returns null on a failure),
// exactly like a failed request.
const TOKEN_API_TIMEOUT_MS = 8000;
const jup = (url, label) => fetchWithDeadline(url, {}, { timeoutMs: TOKEN_API_TIMEOUT_MS, label });

// Resolve the global_fees_sol gate value. GMGN's /v1/token/info total_fee is the
// accurate all-time fee figure; Jupiter's `fees` is slightly off and misleading.
// Falls back to the Jupiter value when GMGN is disabled / keyless / errors.
async function resolveGlobalFeesSol(mint, jupiterFees) {
  const jup = jupiterFees != null ? parseFloat(jupiterFees.toFixed(2)) : null;
  if (!mint || config.gmgn?.feeSource !== "gmgn" || !hasGmgnApiKey()) return jup;
  const fees = await getGmgnTokenFees(mint);
  if (fees?.total_fee != null) return parseFloat(fees.total_fee.toFixed(2));
  return jup;
}

/**
 * Get the narrative/story behind a token from Jupiter ChainInsight.
 * Useful for understanding if a token has a real community/theme vs nothing.
 */
export async function getTokenNarrative({ mint }) {
  try {
    const res = await jup(`${DATAPI_BASE}/chaininsight/narrative/${mint}`, "Jupiter narrative");
    if (!res.ok) throw new Error(`Narrative API error: ${res.status}`);
    const data = await res.json();
    noteStoryLookup(tokenStory(data) ? "story" : "none");
    return {
      mint,
      narrative: data.narrative || null,
      status: data.status,
    };
  } catch (e) {
    noteStoryLookup("error");
    throw e;
  }
}

/** What the token's creator wrote about it (untrusted text), or null when nothing is given. One short request; throws like the others. */
export async function getTokenDescription(mint) {
  const res = await fetchWithDeadline(`${DATAPI_BASE}/assets/${encodeURIComponent(mint)}/description`, {}, { timeoutMs: DESCRIPTION_TIMEOUT_MS, label: "Jupiter description" });
  if (!res.ok) throw new Error(`Token description API error: ${res.status}`);
  const text = (await res.json())?.description;
  return typeof text === "string" ? text : null;
}

/**
 * Search for token data by name, symbol, or mint address.
 * Returns condensed token info useful for confidence scoring.
 */
export async function getTokenInfo({ query }) {
  const url = `${DATAPI_BASE}/assets/search?query=${encodeURIComponent(query)}`;
  const res = await jup(url, "Jupiter asset search");
  if (!res.ok) throw new Error(`Token search API error: ${res.status}`);
  const data = await res.json();
  const tokens = Array.isArray(data) ? data : [data];
  if (!tokens.length) return { found: false, query };

  const results = tokens.slice(0, 5).map((t) => ({
    mint: t.id,
    name: t.name,
    symbol: t.symbol,
    mcap: t.mcap,
    price: t.usdPrice,
    liquidity: t.liquidity,
    holders: t.holderCount,
    organic_score: t.organicScore,
    organic_label: t.organicScoreLabel,
    launchpad: t.launchpad,
    graduated: !!t.graduatedPool,
    global_fees_sol: t.fees != null ? parseFloat(t.fees.toFixed(2)) : null, // refined to GMGN below

    audit: t.audit ? {
      mint_disabled: t.audit.mintAuthorityDisabled,
      freeze_disabled: t.audit.freezeAuthorityDisabled,
      top_holders_pct: t.audit.topHoldersPercentage?.toFixed(2),
      bot_holders_pct: t.audit.botHoldersPercentage?.toFixed(2),
      dev_migrations: t.audit.devMigrations,
      // ── Rug-signal fields (rug-signals.js) ──
      // Present in this exact response but never projected out, so the practitioner
      // rug heuristics were untestable against our own closes. Data-only: extraction
      // is free (this call already happens per candidate) and the gate that reads
      // them is flag-gated off. SPARSE — several are absent on most tokens, and
      // absent is ambiguous between "zero" and "unknown", so every consumer must
      // fail open. See the rug-signals.js header for measured availability.
      insider_pct: t.audit.insiderPct,
      sniper_pct: t.audit.sniperPct,
      dev_balance_pct: t.audit.devBalancePercentage,
      dev_mints: t.audit.devMints,
      permanent_control: t.audit.permanentControlEnabled,
      // Already a 0-100 percentage — same field, same endpoint as getTokenAudit reads.
      bundler_pct: t.audit.bundlerStats?.holdingPct,
      bundler_pct_ath: t.audit.bundlerStats?.holdingPctATH,
    } : null,
    stats_1h: t.stats1h ? {
      price_change: t.stats1h.priceChange?.toFixed(2),
      buy_vol: t.stats1h.buyVolume?.toFixed(0),
      sell_vol: t.stats1h.sellVolume?.toFixed(0),
      buyers: t.stats1h.numOrganicBuyers,
      net_buyers: t.stats1h.numNetBuyers,
    } : null,
    // stats_24h omitted — misleading for short-timeframe LP (reflects full pump history)
    stats_24h_net_buyers: t.stats24h ? t.stats24h.numNetBuyers : null, // keep only net buyer direction
  }));

  // Beside the result, not in it: a tool answer, a record or a log line of this object stays as it was.
  for (const [i, r] of results.entries()) Object.defineProperty(r, "profile", { value: profileFacts(tokens[i]), enumerable: false });

  // Refine the primary match's fee figure from GMGN (the gate value consumers read).
  if (results[0]?.mint) {
    results[0].global_fees_sol = await resolveGlobalFeesSol(results[0].mint, tokens[0]?.fees);
  }

  return { found: true, query, results };
}

/**
 * Fetch just the on-chain safety/audit profile for a mint from Jupiter's
 * asset-search endpoint (keyless). Thin sibling of getTokenInfo — skips the
 * GMGN fee refinement and the holder cross-referencing so it stays cheap for
 * per-cycle Safety enrichment (intel-score.js scoreSafety inputs).
 *
 * Returns null (never throws) on network error / missing audit, so callers
 * degrade to the neutral Safety fallback.
 *
 * @param {string} mint
 * @returns {Promise<null | {
 *   mint_disabled: boolean|null,
 *   freeze_disabled: boolean|null,
 *   top_holders_pct: number|null,   // 0-100
 *   bot_holders_pct: number|null,   // 0-100
 *   dev_balance_pct: number|null,   // 0-100
 *   bundler_pct: number|null,       // 0-100 (bundlerStats.holdingPct, already a percentage)
 * }>}
 */
export async function getTokenAudit(mint) {
  if (!mint) return null;
  try {
    const res = await jup(`${DATAPI_BASE}/assets/search?query=${encodeURIComponent(mint)}`, "Jupiter token audit");
    if (!res.ok) return null;
    const data = await res.json();
    const tokens = Array.isArray(data) ? data : [data];
    const t = tokens.find((x) => x?.id === mint) || tokens[0];
    const a = t?.audit;
    if (!a || typeof a !== "object") return null;
    const numOrNull = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
    // bundlerStats.holdingPct is ALREADY a 0-100 percentage, not a 0-1 fraction: the
    // sibling holdingPctATH reads 12.929 on the same payload, which as a fraction would
    // be a nonsensical 1292% all-time high (probe of 84 live mints: max holdingPct 7.76).
    // The old ×100 inflated it 100×, pushing most tokens past scoreSafety's 0-15 bundler
    // band and flooring their Safety score — silently corrupting the calibration data
    // the (removed) safety-enrichment log_only mode collected.
    const bundlerHolding = a.bundlerStats?.holdingPct;
    return {
      mint_disabled: typeof a.mintAuthorityDisabled === "boolean" ? a.mintAuthorityDisabled : null,
      freeze_disabled: typeof a.freezeAuthorityDisabled === "boolean" ? a.freezeAuthorityDisabled : null,
      top_holders_pct: numOrNull(a.topHoldersPercentage),
      bot_holders_pct: numOrNull(a.botHoldersPercentage),
      dev_balance_pct: numOrNull(a.devBalancePercentage),
      bundler_pct: numOrNull(bundlerHolding),
    };
  } catch {
    return null;
  }
}

/**
 * Get holder distribution for a token mint.
 * Fetches top 100 holders — caller decides how many to display.
 */
export async function getTokenHolders({ mint, limit = 20 }) {
  // Fetch holders and total supply in parallel
  const [holdersRes, tokenRes] = await Promise.all([
    jup(`${DATAPI_BASE}/holders/${mint}?limit=100`, "Jupiter holders"),
    jup(`${DATAPI_BASE}/assets/search?query=${mint}`, "Jupiter asset search"),
  ]);
  if (!holdersRes.ok) throw new Error(`Holders API error: ${holdersRes.status}`);
  const data = await holdersRes.json();
  const tokenData = tokenRes.ok ? await tokenRes.json() : null;
  const tokenInfo = Array.isArray(tokenData) ? tokenData[0] : tokenData;
  const totalSupply = tokenInfo?.totalSupply || tokenInfo?.circSupply || null;

  const holders = Array.isArray(data) ? data : (data.holders || data.data || []);

  const mapped = holders.slice(0, Math.min(limit, 100)).map((h) => {
    const tags = (h.tags || []).map((t) => t.name || t.id || t);
    const isPool = tags.some((t) => /pool|amm|liquidity|raydium|orca|meteora/i.test(t));
    const pct = totalSupply ? (Number(h.amount) / totalSupply) * 100 : (h.percentage ?? h.pct ?? null);
    return {
      address: h.address || h.wallet,
      amount: h.amount,
      pct: pct != null ? parseFloat(pct.toFixed(4)) : null,
      sol_balance: h.solBalanceDisplay ?? h.solBalance,
      tags: tags.length ? tags : undefined,
      is_pool: isPool || undefined,
      funding: h.addressInfo?.fundingAddress ? {
        address: h.addressInfo.fundingAddress,
        amount: h.addressInfo.fundingAmount,
        slot: h.addressInfo.fundingSlot,
      } : undefined,
    };
  });

  const realHolders = mapped.filter((h) => !h.is_pool);
  const top10Pct = realHolders.slice(0, 10).reduce((s, h) => s + (Number(h.pct) || 0), 0);

  // ─── Smart Wallet / KOL Cross-reference ──────────────────────
  // Use targeted holders endpoint — only returns matching wallets, no noise
  const { listSmartWallets } = await import("../smart-wallets.js");
  const { wallets: smartWallets } = listSmartWallets();
  let smartWalletsHolding = [];

  if (smartWallets.length > 0) {
    const addresses = smartWallets.map((w) => w.address).join(",");
    const kwRes = await jup(
      `${DATAPI_BASE}/holders/${mint}?addresses=${addresses}`, "Jupiter holders (smart wallets)"
    ).catch(() => null);
    const kwData = kwRes?.ok ? await kwRes.json() : null;
    const kwHolders = Array.isArray(kwData) ? kwData : (kwData?.holders || kwData?.data || []);

    const smartWalletMap = new Map(smartWallets.map((w) => [w.address, w]));
    const matchedHolders = kwHolders
      .map((h) => ({ ...h, addr: h.address || h.wallet }))
      .filter((h) => smartWalletMap.has(h.addr));

    await Promise.all(matchedHolders.map(async (h) => {
      const wallet = smartWalletMap.get(h.addr);
      const pct = totalSupply ? parseFloat(((Number(h.amount) / totalSupply) * 100).toFixed(4)) : null;

      let pnl = null;
      try {
        const pnlRes = await jup(`${DATAPI_BASE}/pnl-positions?address=${h.addr}&assetId=${mint}`, "Jupiter pnl positions");
        if (pnlRes.ok) {
          const pnlData = await pnlRes.json();
          const pos = pnlData?.[h.addr]?.tokenPositions?.[0];
          if (pos) pnl = {
            balance: pos.balance,
            balance_usd: pos.balanceValue,
            avg_cost: pos.averageCost,
            realized_pnl: pos.realizedPnl,
            unrealized_pnl: pos.unrealizedPnl,
            total_pnl: pos.totalPnl,
            total_pnl_pct: pos.totalPnlPercentage,
            buys: pos.totalBuys,
            sells: pos.totalSells,
            wins: pos.totalWins,
            bought_value: pos.boughtValue,
            sold_value: pos.soldValue,
            first_active: pos.firstActiveTime,
            last_active: pos.lastActiveTime,
            holding_days: pos.holdingPeriodInSeconds ? Math.round(pos.holdingPeriodInSeconds / 86400) : null,
          };
        }
      } catch { /* ignore */ }

      smartWalletsHolding.push({
        name: wallet.name,
        category: wallet.category,
        address: h.addr,
        pct,
        sol_balance: h.solBalanceDisplay ?? h.solBalance,
        pnl,
      });
    }));
  }

  return {
    mint,
    global_fees_sol: await resolveGlobalFeesSol(mint, tokenInfo?.fees),
    total_fetched: holders.length,
    showing: mapped.length,
    top_10_real_holders_pct: top10Pct.toFixed(2),
    smart_wallets_holding: smartWalletsHolding,
    holders: mapped,
  };
}
