/**
 * screener-goal.js — what the screening cycle tells the SCREENER: one block per candidate and the goal around
 * them (moved out of index.js 2026-12-29 so the exact text can be tested).
 *
 * Rules for this file: a figure carries its unit and the window it covers; limits come from the live config
 * through the readers the executor uses; what no service gave this cycle is said once, as missing, and the
 * parts of the instructions that would need it are left out. Text only: nothing here filters.
 */
import { config } from "./config.js";
import { minDeployAmountSol } from "./deploy-sizing.js";
import { deployCheckLine, deployCheckNote } from "./deploy-check.js";
import { deploySlippagePctFrom } from "./deploy-slippage.js";
import { formatFeeEfficiency } from "./fee-efficiency.js";
import { formatSimilarDeploysLine } from "./lessons.js";
import { formatTopLperStyle } from "./lper-signal.js";
import { formatOrganicMomentum } from "./organic-momentum.js";
import { formatPoolSimLine } from "./pool-simulator.js";
import { runupCandidateLine, runupEntryConfig, runupQualifies, runupRangeFacts, runupRangeOffered } from "./runup-entry.js";
import { topListsLine } from "./top-lists.js";
import { wideBand, wideCandidateLine, wideForBig, widePromptSentence } from "./wide-for-big.js";
import { peekPoolEntry } from "./pump-gate.js";
import { poolChoiceLine } from "./same-token-pool.js";
import { NO_STORY, tokenStory } from "./token-story.js";
import { isProCandidate, proCandidateLine } from "./venues/dlmm-pro/screen.js";
import { degenCandidateLine, degenLaneConfig, degenPromptSentence } from "./tvl-lane.js";
import { log } from "./logger.js";

const TF_MINUTES = { "5m": 5, "30m": 30, "1h": 60, "2h": 120, "4h": 240, "12h": 720, "24h": 1440 };
const screeningWindow = () => config.screening.timeframe || "1h";
/** The window a candidate's windowed figures cover (24h on a row from the Top Performers list). */
export const rowWindow = (pool) => pool?.metrics_window || screeningWindow();

export function sanitizeUntrustedPromptText(text, maxLen = 500) {
  if (!text) return null;
  const cleaned = String(text)
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/[<>`]/g, "")
    .trim()
    .slice(0, maxLen);
  return cleaned ? JSON.stringify(cleaned) : null;
}

/**
 * Live-vs-trailing fee velocity: separates a pool whose fees are flowing NOW from one coasting on its 24h
 * average (MANLET-SOL 2026-08-21). Only a pool that came through the 24h pass carries both readings.
 */
export function flowLine(pool) {
  const live = Number(pool.fee_active_tvl_ratio);
  const day = Number(pool.fee_tvl_24h);
  if (!Number.isFinite(live) || live < 0 || !Number.isFinite(day) || !(day > 0)) return null;
  const liveHourly = live * (60 / (TF_MINUTES[rowWindow(pool)] || 60));
  const trailHourly = day / 24;
  const factor = liveHourly / trailHourly;
  if (!Number.isFinite(factor)) return null;
  const label = factor >= 1.5 ? "ACCELERATING" : factor <= 0.5 ? "FADING" : "steady";
  return `flow: live fee velocity ${liveHourly.toFixed(2)}%/hr vs 24h-avg ${trailHourly.toFixed(2)}%/hr → ${label} (x${factor.toFixed(1)})`;
}

const lpStudyLine = (study) => (config.screening.lpStudyEnabled ? formatTopLperStyle(study) : null);

/** What this cycle's services gave, over all candidates: decides which instructions the goal carries. */
export function cycleEvidence(passing, { lpStudies = {}, trackedWallets = 0 } = {}) {
  return {
    story: passing.some((c) => tokenStory(c.n)),
    flow: passing.some((c) => flowLine(c.pool)),
    lpStudy: !config.screening.lpStudyEnabled || passing.every((c) => isProCandidate(c.pool)) || passing.some((c) => lpStudyLine(lpStudies[c.pool.pool])),
    wallets: trackedWallets > 0,
  };
}

/** What the model may choose for a run-up entry, from figures already fetched (the 24h ones: pump-gate.js' cache). */
function runupRange(pool, amountSol, now) {
  const seen = peekPoolEntry(pool.pool, now);
  return runupRangeFacts({ pool, timeframe: config.screening.timeframe, amountSol, change24hPct: seen?.change, stats: seen?.stats }, runupEntryConfig(config.screening, config.management));
}

/**
 * The wide range this candidate gets at the size its deploy would have (wide-for-big.js), or null. Without a
 * deploy check the size of a scout or degen candidate is not known, so nothing is claimed.
 */
function wideOfCandidate(pool, check, deploySol, sameWindow) {
  const rule = wideForBig(config.strategy);
  if (!rule) return null;
  const amountSol = check?.amountSol ?? (pool._scoutTier || pool._degenLane ? null : deploySol);
  const pro = isProCandidate(pool), cfg = runupEntryConfig(config.screening, config.management);
  const rose = cfg.mode === "enforce" && sameWindow && !pro && runupQualifies(pool.price_change_pct, cfg);
  // Size unknown while the rule could apply: no range is promised, the run-up one included.
  if (amountSol == null && deploySol >= rule.minSol) return { line: null, band: null };
  const line = wideCandidateLine({
    amountSol, binStep: pool.bin_step, pro, minDeploySol: minDeployAmountSol(config.management.deployAmountSol),
    runup: rose ? { changePct: Number(pool.price_change_pct), timeframe: config.screening.timeframe, below: cfg.below, above: cfg.above, named: runupRangeOffered(cfg) } : null,
  }, rule);
  return line && { line, band: wideBand(rule, pool.bin_step, { pro }) };
}

/**
 * One candidate's block. ctx: { deployUsd, lpStudy, activeBin, evidence, comparable } — comparable = every
 * candidate's figures cover the same window, so the fee_efficiency ranking means something.
 */
export function candidateBlock({ pool, sw, n, ti, mem }, { deployUsd = 0, deploySol = null, lpStudy = null, activeBin = null, evidence, comparable = true, check = null, extra = [], now = Date.now() }) {
  const s = config.screening;
  const window = rowWindow(pool);
  const sameWindow = window === screeningWindow();
  // A 24h row's volatility was read over 24h too, whatever the row's own label says.
  const volWindow = !sameWindow && pool.volatility_timeframe === screeningWindow() ? window : pool.volatility_timeframe || "30m";
  const audit = ti?.audit || {};
  const priceChange = ti?.stats_1h?.price_change;
  const launchpad = ti?.launchpad ?? null;
  const efficiency = comparable ? formatFeeEfficiency(pool) : null;
  const wide = wideOfCandidate(pool, check, deploySol, sameWindow);
  const sim = formatPoolSimLine({ ...pool, volatility_timeframe: volWindow }, { deposit_usd: deployUsd, minBinsBelow: wide?.band?.min ?? config.strategy.minBinsBelow, maxBinsBelow: wide?.band?.max ?? config.strategy.maxBinsBelow });
  const momentum = formatOrganicMomentum(pool);
  let similar = null;
  // The records it compares with hold screening-window figures: a 24h row is matched without its own.
  try { similar = formatSimilarDeploysLine(sameWindow ? pool : { ...pool, fee_active_tvl_ratio: null, volatility: null }); } catch (e) { log("screening", `similar_past retrieval failed for ${pool.name}: ${e.message}`); }
  const story = tokenStory(n);
  const day = pool.fee_active_tvl_ratio_24h;
  const lines = [
    `POOL: ${pool.name} | pool_address: ${pool.pool}`,
    `  ${deployCheckLine(check, now)}`,
    proCandidateLine(pool),
    `  metrics: ${isProCandidate(pool) ? `price_step=${pool.price_step_pct}%` : `bin_step=${pool.bin_step}`}, fee_pct=${pool.fee_pct}%, fee_tvl=${pool.fee_active_tvl_ratio != null ? `${pool.fee_active_tvl_ratio}% per ${window}` : "?"}, vol_${window}=$${pool.volume_window}, tvl=$${pool.tvl ?? pool.active_tvl}, volatility_${volWindow}=${pool.volatility}, mcap=$${pool.mcap}, organic=${pool.organic_score}${pool.token_age_hours != null ? `, age=${pool.token_age_hours}h` : ""}`,
    efficiency,
    sim,
    flowLine(pool),
    momentum ? `${momentum}${sameWindow ? "" : ` (over ${window})`}` : null,
    similar,
    lpStudyLine(lpStudy),
    `audit: top10=${audit.top_holders_pct ?? "?"}%, fees=${ti?.global_fees_sol ?? "?"}SOL${launchpad ? `, launchpad=${launchpad}` : ""}`,
    pool.is_pvp
      ? `pvp: HIGH — rival ${pool.pvp_rival_name || pool.pvp_symbol} (${pool.pvp_rival_mint?.slice(0, 8)}...) has pool ${pool.pvp_rival_pool?.slice(0, 8)}..., tvl=$${pool.pvp_rival_tvl}, holders=${pool.pvp_rival_holders}, fees=${pool.pvp_rival_fees}SOL`
      : null,
    pool._scoutTier
      ? `scout_tier: TVL below the $${s.minTvl} floor — admitted as a HISTORY-BUILDING scout. The executor will cap the deploy at ${s.scoutSizeSol ?? 0.12} SOL regardless of the amount you pass. Judge it on token quality and momentum; the small size already prices in the thin-pool risk.`
      : null,
    pool._degenLane ? degenCandidateLine(pool.tvl ?? pool.active_tvl, degenLaneConfig(s).sharePct) : null,
    poolChoiceLine(pool),
    pool.steady_envelope
      ? `steady_envelope: surfaced by the 24h steady-payer pass, i.e. it did NOT clear the ${s.timeframe} burst floor — fee/TVL 24h ${day != null ? `${day.toFixed(2)}%` : "?"} (own hourly avg ${day != null ? `${(day / 24).toFixed(3)}%/hr` : "?"}) vs this ${window} window ${pool.fee_active_tvl_ratio != null ? `${Number(pool.fee_active_tvl_ratio).toFixed(3)}%` : "?"}.`
      : null,
    topListsLine(pool.top_lists),
    pool.price_change_pct != null && Number.isFinite(Number(pool.price_change_pct))
      ? `pool_price_change: ${window} ${Number(pool.price_change_pct) >= 0 ? "+" : ""}${Number(pool.price_change_pct).toFixed(1)}% (Meteora pool price)`
      : null,
    // The executor decides on the screening window's change; a row over another window cannot tell.
    wide?.line,
    !wide && sameWindow && !isProCandidate(pool) ? runupCandidateLine({ changePct: pool.price_change_pct, binStep: pool.bin_step, timeframe: s.timeframe }, runupEntryConfig(s, config.management)) : null,
    !wide && sameWindow && !isProCandidate(pool) ? runupRange(pool, check?.amountSol ?? deploySol, now) : null,
    evidence.wallets ? `smart_wallets: ${sw?.in_pool?.length ?? 0} present${sw?.in_pool?.length ? ` → CONFIDENCE BOOST (${sw.in_pool.map((w) => w.name).join(", ")})` : ""}` : null,
    activeBin != null ? `active_bin: ${activeBin}${isProCandidate(pool) ? " (the price, counted in 1 % steps)" : ""}` : null,
    priceChange != null ? `1h: price${priceChange >= 0 ? "+" : ""}${priceChange}%, net_buyers=${ti?.stats_1h?.net_buyers ?? "?"}` : null,
    ...extra, // candidate-dossier.js, only with contextSnapshotMode on
    story ? `narrative_untrusted: ${sanitizeUntrustedPromptText(story, 500)}` : evidence.story ? `story: ${NO_STORY}` : null,
    mem ? `memory_untrusted: ${sanitizeUntrustedPromptText(mem, 700)}` : null,
  ];
  return lines.filter(Boolean).map((l, i) => (i ? `  ${l.trimStart()}` : l)).join("\n");
}

/** All blocks. `checks` = Map pool address → previewDeploy result; `activeBins` in candidate order. */
export function candidateBlocks(passing, { deployUsd, deploySol = null, lpStudies = {}, activeBins = [], evidence, checks = new Map(), extras = new Map(), now = Date.now() }) {
  const comparable = new Set(passing.map((c) => rowWindow(c.pool))).size <= 1;
  return passing.map((c, i) => candidateBlock(c, { deployUsd, deploySol, lpStudy: lpStudies[c.pool.pool], activeBin: activeBins[i] ?? null, evidence, comparable, check: checks.get(c.pool.pool), extra: extras.get(c.pool.pool), now }));
}

function missingLine(evidence) {
  const missing = [
    evidence.story ? null : "token stories",
    evidence.lpStudy ? null : "the top-LPer study",
  ].filter(Boolean);
  return missing.length ? `NOT AVAILABLE THIS CYCLE: ${missing.join(" and ")}. The service gave nothing, which says nothing about any candidate: do not count it for or against one. (An unknown audit figure is different: it is a reason for caution.)\n` : "";
}

const or = (list) => (list.length < 2 ? list.join("") : `${list.slice(0, -1).join(", ")}, or ${list.at(-1)}`);

/** The goal text of one screening cycle. `env`: the environment snapshot and the completeness line (it replaces missingLine). `research`: the paragraph that offers optional reads (deploy-research-config.js), or null. */
export function screeningGoal({ strategyBlock, positionsLine, sol, deployAmount, timingAdvisory = null, blocks, evidence, hasDegen = false, env = null, research = null }) {
  const { strategy: st, screening: s, management: m } = config;
  const legs = [evidence.story ? "narrative quality" : null, "strong degen/pool-metric conviction", evidence.flow ? "ACCELERATING flow with a clean safety profile" : null].filter(Boolean);
  const degen = hasDegen ? degenPromptSentence(s) : null;
  // Sizes only go down from the cycle's amount, so a smaller cycle has no wide deploy.
  const wideRule = wideForBig(st), wide = wideRule && deployAmount >= wideRule.minSol ? wideRule : null;
  return `
SCREENING CYCLE
${strategyBlock}
Positions: ${positionsLine} | SOL: ${sol.toFixed(3)} | Deploy: ${deployAmount} SOL${timingAdvisory ? `\n${timingAdvisory}` : ""}
${env ? "" : missingLine(evidence)}${deployCheckNote({ slippagePct: deploySlippagePctFrom(config.tx?.deploySlippagePct, { warn: null }) })}${env ? `\n\n${env}` : ""}

PRE-LOADED CANDIDATES (${blocks.length} pools):
${blocks.join("\n\n")}
${research ? `\n${research}\n` : ""}
STEPS:
1. Decide whether any candidate is worth deploying. A single remaining candidate is the NORMAL state in this thin universe (most cycles surface 0–1 pools) — it is not evidence that nothing is good enough, and not automatically good either. Judge it on its own merits.
2. Deploy the best candidate when it has ${legs.length > 1 ? `real conviction from at least one of: ${or(legs)}` : legs[0]}.${evidence.wallets ? ` Smart wallets are a CONFIDENCE BOOST, never a requirement — "zero smart wallets" is not a reason to skip.` : ""} Skip when ${legs.length > 1 ? "none of those hold" : "that does not hold"} or a safety flag is present.
   LOWER CONVICTION: if the best candidate is safety-clean but you are less sure, call deploy_position with conviction="low" instead of NO DEPLOY — the executor sizes it at ${minDeployAmountSol(config.management.deployAmountSol)} SOL whatever amount you pass. Use it for conviction gaps only, never to get around a safety flag or a hard skip rule.${degen ? `\n   ${degen}` : ""}
3. If a pool qualifies, call deploy_position with pool_address = the address after "pool_address:" in its block, never the pool's name (active_bin is pre-fetched above — no need to call get_active_bin).
   strategy = ${st.strategy} (always use this, never change it).
   shape (bin distribution, optional): default spot (uniform) — omit unless you have an edge. curve only with strong consolidation conviction (steady momentum + low volatility); bidask for a dip-entry thesis; when unsure, spot.
${evidence.flow ? `   RENEWED-FLOW RE-ENTRY: a low-yield close in this pool's memory is TIME-STAMPED evidence from a specific flow regime, not a permanent verdict on the pool. When a candidate's "flow:" line reads ACCELERATING (live fee velocity >=1.5x its 24h average), a prior same-pool low-yield close is STALE — the fee engine has restarted and the setup is fresh; judge it on current conditions. Strong ACCELERATING flow plus a clean safety profile also counts as the "exceptional case" that can clear the solo-candidate bar${evidence.wallets ? " in place of smart-wallet confirmation" : ""}. The reverse also binds: a FADING flow means the headline 24h fee/TVL is a rear-view mirror — do not deploy on it regardless of how good the trailing number looks. Only pools with a 24h reading have a flow line; a block without one says nothing about its flow.\n` : ""}${wide ? `   ${widePromptSentence(wide, { minDeploySol: minDeployAmountSol(m.deployAmountSol) })}\n   Normal range (every deploy under ◎${wide.minSol}):\n` : ""}   playstyle = ${st.playstyle} → range [${st.minBinsBelow}, ${st.maxBinsBelow}] bins.
   ${st.targetDownsidePct != null
     ? `bins_below: Omit this parameter. The deploy_position tool will automatically calculate the required number of bins to cover a ${st.targetDownsidePct}% downside price drop.`
     : `bins_below = round(${st.minBinsBelow} + (candidate volatility/5)*${st.maxBinsBelow - st.minBinsBelow}) clamped to [${st.minBinsBelow},${st.maxBinsBelow}].`
   }
   bins_above = 0. Single-side SOL only: set amount_y, keep amount_x = 0.
4. Report in this exact format (no tables, no extra sections):
   🚀 DEPLOYED

   <pool name>
   <pool address>

   ◎ <deploy amount> SOL | <strategy> | bin <active_bin>
   Range: <minPrice> → <maxPrice>
   Range cover: <downside %> downside | <upside %> upside | <total width %> total

   IMPORTANT:
   - Do NOT calculate the range percentages yourself.
   - Use the actual deploy_position tool result:
     strategy (the actual resolved strategy deployed, e.g. spot or bid_ask)
     range_coverage.downside_pct
     range_coverage.upside_pct
     range_coverage.width_pct
   - Copy the market figures as they stand in the block, with their unit and window; never convert them.

   MARKET
   Fee/TVL: <x>% per <window>
   Volume: $<x> per <window>
   TVL: $<x>
   Volatility: <x>
   Organic: <x>
   Mcap: $<x>
   Age: <x>h

   AUDIT
   Top10: <x>%
   Fees paid: <x> SOL
${evidence.wallets ? "   Smart wallets: <names or none>\n" : ""}
   WHY THIS WON
   <2-4 concise sentences on why this pool won, key risks, and why it still beat the alternatives>
5. If no pool qualifies, report in this exact format instead:
   ⛔ NO DEPLOY

   Cycle finished with no valid entry.

   BEST LOOKING CANDIDATE
   <name or none>

   WHY SKIPPED
   <2-4 concise sentences explaining why nothing was good enough>

   REJECTED
   <short flat list of top candidate names and why they were skipped>
IMPORTANT:
- Keep the whole report compact and highly scannable for Telegram.
      `;
}
