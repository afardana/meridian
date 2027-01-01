import fs from "fs";
import { REPO_ROOT, repoPath, dataPath } from "./repo-root.js";
import { dlmmProMode } from "./venues/dlmm-pro/venue.js";
import { RUG_FLOOR_TVL_USD, TVL_FLOOR_EXIT_MODES, TVL_FLOOR_DEFAULT_MIN_READINGS, TVL_FLOOR_DEFAULT_MIN_MINUTES } from "./tvl-floor-exit.js";
import { holdThinLimitConfig, HOLD_THIN_LIMIT_MODES, avgCostBasisEnabled, holdThinYoungTokenHours } from "./hold-thin-limit.js";
import { normalizeReauditSince } from "./close-audit.js";
import { firstEntryProbationConfig, FIRST_ENTRY_PROBATION_MODES } from "./first-entry-probation.js";
import { maxHoldConfig, MAX_HOLD_MODES, nearestGridMinutes } from "./max-hold.js";
import { modeFor } from "./rule-mode.js";
import { canonicalShape } from "./bin-shape.js";
import { holdTakeProfitConfig } from "./hold-take-profit.js";
import { flowGuardOffLatched } from "./flow-guard.js"; // flow guard kill-switch latch (leaf module)
import { tvlRelativeExitConfig, TVL_RELATIVE_STORED_MODES } from "./tvl-relative-exit.js";
import { HOLD_LIMIT_BOUNCE_STORED_MODES } from "./hold-limit-bounce-shadow.js";
import { TRAIL_REREAD_STORED_MODES } from "./trail-reread-shadow.js";
import { AGENT_KEYS, agentKeysOf, agentOffLatched, positionAgentConfig } from "./position-agent-gate.js";
import { graceBackstopConfig, setGraceBackstopWarn } from "./grace-backstop.js";
import { tvlFloorDistressConfig, setTvlDistressWarn } from "./tvl-floor-distress.js";
import { tvlFloorLiquidityConfig, setTvlLiquidityWarn } from "./tvl-floor-liquidity.js";
import { straddleDecisionMode } from "./straddle-decision.js";
import { degenLaneConfig, setDegenLaneWarn, DEGEN_DEFAULT_MIN_TVL_USD, DEGEN_DEFAULT_GRACE_MIN } from "./tvl-lane.js";
import { parseTopWindows, setTopListsWarn } from "./top-lists.js";
import { researchBudgetSec, researchMode } from "./deploy-research-config.js";
import { setRunupEntryWarn, runupEntryConfig, RUNUP_DEFAULTS } from "./runup-entry.js";
import { log } from "./logger.js";
import { postStopCooldownConfig, POST_STOP_COOLDOWN_MODES } from "./post-stop-cooldown.js";
import { freshLaneConfig, FRESH_LANE_MODES } from "./fresh-lane.js";
import { postCloseTrackConfig } from "./post-close-track-config.js";
import { deploySlippagePctFrom, setDeploySlippageWarn } from "./deploy-slippage.js";
import { wideRangeMaxTotal } from "./wide-range.js";
import { namesWideForBig, wideForBigSettings } from "./wide-for-big.js";
import { fallbackTimeoutFrom } from "./llm-fallback.js";
import { GATEWAY_ROLE_ID, isGatewayRoleModel, routerConfig } from "./llm-router.js";
import { contextMode } from "./env-snapshot.js";
import { lowYieldMinutes, lowYieldCooldownHours, LOW_YIELD_CLAIM_QUIET_DEFAULT_MIN, LOW_YIELD_PERSIST_DEFAULT_MIN, LOW_YIELD_VERIFY_DEFAULT_MIN } from "./low-yield-guard.js";

export { REPO_ROOT, repoPath };

const USER_CONFIG_PATH = dataPath("user-config.json");
/** One-line config warning (invalid stored values); logging never breaks the config load. */
function warnConfig(msg) { try { log("config_warn", msg); } catch { /* ignore */ } }
// Bin-distribution shape keys through the shared normaliser (bin-shape.js, 2026-12-18): canonical
// spot | curve | bid_ask; an unknown word is warned once at load / reload and reads as `fallback`.
function shapeSetting(key, raw, fallback = "spot") {
  if (raw == null) return fallback;
  const shape = canonicalShape(raw);
  if (shape) return shape;
  warnConfig(`${key} '${String(raw).slice(0, 40)}' is not a bin shape (spot | curve | bid_ask) — using ${fallback}`);
  return fallback;
}
setTvlDistressWarn(warnConfig); // distress-gate reader: invalid stored values warn once (load + reload)
setTvlLiquidityWarn(warnConfig); // liquidity-gate reader: the same
setDegenLaneWarn(warnConfig); // degen lane reader: an unusable band or share warns once (load + reload)
setTopListsWarn(warnConfig); // Top Performers lists: a value naming none of them warns once (load + reload)
setRunupEntryWarn(warnConfig); // run-up entry reader: invalid stored values warn once (load + reload)
const warnAgentSettings = (mgmt) => { const problems = []; positionAgentConfig(mgmt, problems); for (const text of problems) warnConfig(text); };
setGraceBackstopWarn(warnConfig); // grace backstop pct reader: invalid stored values warn once (load + reload)
setDeploySlippageWarn(warnConfig); // deploy price tolerance reader: invalid / clamped values warn once (load + reload)
const GMGN_CONFIG_PATH = dataPath("gmgn-config.json");
const DEFAULT_AGENT_MERIDIAN_API_URL = "https://api.agentmeridian.xyz/api";
const DEFAULT_AGENT_MERIDIAN_PUBLIC_KEY = "bWVyaWRpYW4taXMtdGhlLWJlc3QtYWdlbnRz";
export const DEFAULT_LLM_BASE_URL = "https://openrouter.ai/api/v1";
export const DEFAULT_LLM_MODEL = "claude-cli/sonnet";
export const FALLBACK_LLM_MODEL = "google/gemini-helium";
// Retired provider model ids still found in old configs map to the default.
const LEGACY_LLM_MODELS = new Set([
  "deepseek-v4-flash-vision-exp",
  "deepseek-v4-flash",
  "glm-5.3-flash",
]);

export function normalizeLlmModel(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  const model = value.trim();
  if (isGatewayRoleModel(model)) return GATEWAY_ROLE_ID; // the gateway's real id never lives in a role key
  return LEGACY_LLM_MODELS.has(model) ? DEFAULT_LLM_MODEL : model;
}

export function normalizeFallbackLlmModel(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  const model = value.trim();
  return model === "deepseek-v4-flash-vision-exp" ? FALLBACK_LLM_MODEL : model;
}

function readJsonIfExists(filePath) {
  return fs.existsSync(filePath)
    ? JSON.parse(fs.readFileSync(filePath, "utf8"))
    : {};
}

const u = readJsonIfExists(USER_CONFIG_PATH);
warnAgentSettings(u); // position agent: clamped or unreadable values are named once
const gmgnUserConfig = readJsonIfExists(GMGN_CONFIG_PATH);
export const MIN_SAFE_BINS_BELOW = 35;
export const MAX_SAFE_BINS_BELOW = 69; // 69 bins below + 1 active bin = 70 bins (Meteora single position account limit for 1-click rebalance)

/** Highest bins_below a deploy may use: 69 as always, or a higher configured maxBinsBelow (it cannot exceed binsBelowCap). */
export const deployBinsBelowLimit = () => Math.max(MAX_SAFE_BINS_BELOW, Number(config.strategy.maxBinsBelow) || 0);

function numericConfig(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

// Playstyle presets → the tight/balanced/wide bins range (plan #2). `balanced` preserves the
// historical default (min = MIN_SAFE_BINS_BELOW, max = 69), so an unset/balanced playstyle is a
// no-op. Explicit minBinsBelow/maxBinsBelow always override the preset.
// All presets are bounded by MAX_SAFE_BINS_BELOW (69) to fit within 1 Meteora position account.
// A wider range is set explicitly: wideRangeMaxBins plus maxBinsBelow (2026-12-28).
export const PLAYSTYLE_PRESETS = {
  tight:    { min: MIN_SAFE_BINS_BELOW, max: 45 },
  balanced: { min: MIN_SAFE_BINS_BELOW, max: 69 },
  wide:     { min: 60, max: 69 },
  // single_account (plan #12, 2026-08-22): bins_below <= 69 → 70 bins incl. the
  // active bin = ONE Meteora position account, which is the geometry the Meteora
  // UI's rebalance button requires and the width the operator's manual winners
  // used (69–81 bins). Closed positions since 07-20: <=72 bins avg +2.71% (n=5),
  // >110 bins avg −0.29% / worst −32% (n=63) — confounded by volatility, so this
  // is opt-in, not the default.
  single_account: { min: 45, max: 69 },
};
const playstyle = Object.prototype.hasOwnProperty.call(PLAYSTYLE_PRESETS, u.playstyle) ? u.playstyle : "balanced";
const _playstylePreset = PLAYSTYLE_PRESETS[playstyle];

const legacyBinsBelow = numericConfig(u.binsBelow);
const configuredMinBinsBelow = numericConfig(u.minBinsBelow) ?? _playstylePreset.min;
const configuredMaxBinsBelow = numericConfig(u.maxBinsBelow)
  ?? (legacyBinsBelow != null ? Math.max(legacyBinsBelow, configuredMinBinsBelow) : _playstylePreset.max);
const configuredDefaultBinsBelow = numericConfig(u.defaultBinsBelow) ?? legacyBinsBelow ?? configuredMaxBinsBelow;
// Highest bins_below a config key may hold: 69, or wideRangeMaxBins − 1 when the operator set that key.
export const binsBelowCap = (strategy = config.strategy) => wideRangeMaxTotal(strategy.wideRangeMaxBins) - 1;
const strategyMinBinsBelow = Math.min(binsBelowCap(u), Math.max(MIN_SAFE_BINS_BELOW, Math.round(configuredMinBinsBelow)));
const strategyMaxBinsBelow = Math.min(binsBelowCap(u), Math.max(strategyMinBinsBelow, Math.round(configuredMaxBinsBelow)));
const strategyDefaultBinsBelow = Math.max(
  strategyMinBinsBelow,
  Math.min(strategyMaxBinsBelow, Math.round(configuredDefaultBinsBelow)),
);

// Apply wallet/RPC from user-config if not already in env
if (u.rpcUrl)    process.env.RPC_URL            ||= u.rpcUrl;
if (u.walletKey) process.env.WALLET_PRIVATE_KEY ||= u.walletKey;
if (u.llmModel)  process.env.LLM_MODEL          ||= normalizeLlmModel(u.llmModel);
if (process.env.LLM_MODEL) process.env.LLM_MODEL = normalizeLlmModel(process.env.LLM_MODEL);
if (u.llmBaseUrl) process.env.LLM_BASE_URL      ||= u.llmBaseUrl;
if (u.llmApiKey)  process.env.LLM_API_KEY       ||= u.llmApiKey;
if (u.dryRun !== undefined) process.env.DRY_RUN ||= String(u.dryRun);
if (u.publicApiKey) process.env.PUBLIC_API_KEY ||= u.publicApiKey;
if (u.agentMeridianApiUrl) process.env.AGENT_MERIDIAN_API_URL ||= u.agentMeridianApiUrl;
if (gmgnUserConfig.apiKey || u.gmgnApiKey) {
  process.env.GMGN_API_KEY ||= gmgnUserConfig.apiKey || u.gmgnApiKey;
}
if (u.telegramChatId) process.env.TELEGRAM_CHAT_ID ||= String(u.telegramChatId);

function nonEmptyString(...values) {
  for (const value of values) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (trimmed) return trimmed;
  }
  return null;
}

export const config = {
  // ─── Risk Limits ─────────────────────────
  risk: {
    maxPositions:    u.maxPositions    ?? 5,
    maxDeployAmount: u.maxDeployAmount ?? 3.2,
    // Plan #15 item 4: held positions COUNT against the cap by default. Excluding
    // them let the screener see free slots the executor then blocked (187× in 11
    // days with zero deploys) and, had the executor agreed, would have made
    // exposure unbounded (9 positions held at once on 2026-09-14).
    maxPositionsExcludeHold: u.maxPositionsExcludeHold ?? false,
  },

  // ─── Pool Screening Thresholds ───────────
  screening: {
    excludeHighSupplyConcentration: u.excludeHighSupplyConcentration ?? true,
    minFeeActiveTvlRatio: u.minFeeActiveTvlRatio ?? 0.05,
    minVolumeTvlRatio: u.minVolumeTvlRatio ?? 0.05,
    minTxPerMin:       u.minTxPerMin       ?? 5.0,
    minTvl:            u.minTvl            ?? 100_000,
    maxTvl:            u.maxTvl !== undefined ? u.maxTvl : 800_000,
    minHolders:        u.minHolders        ?? 500,
    minMcap:           u.minMcap           ?? 300_000,
    maxMcap:           u.maxMcap           ?? 10_000_000,
    minBinStep:        u.minBinStep        ?? 80,
    maxBinStep:        u.maxBinStep        ?? 125,
    timeframe:         u.timeframe         ?? "1h",
    category:          u.category          ?? "trending",
    minTokenFeesSol:   u.minTokenFeesSol   ?? 30,  // global fees paid (priority+jito tips). below = bundled/scam
    topPerformersEnabled: u.topPerformersEnabled ?? true,
    topPerformersLimit:   u.topPerformersLimit   ?? 10, // per list
    // Which Top Performers lists are read (top-lists.js); [] = none, as topPerformersEnabled false.
    topPerformersWindows: parseTopWindows(u.topPerformersWindows),
    topPerformersMinTvl:  u.topPerformersMinTvl  ?? 15_000,
    topPerformersRequireTrend: u.topPerformersRequireTrend ?? true,
    topPerformerTrendTimeframe: u.topPerformerTrendTimeframe ?? "5m",
    topPerformerTrendCandles:   u.topPerformerTrendCandles   ?? 6,
    // ── Per-pool NO-DEPLOY verdict cache (Charon decision-cache pattern) — ships ON.
    //    A screener decline is cached per pool for verdictCacheTtlMin and the LLM is
    //    skipped while every candidate's verdict is fresh AND its metrics unmoved
    //    (mcap ±20%, holders ±30% — drift re-judges). Cleared on any deploy. Cuts
    //    redundant claude-cli quota burn during candidate droughts. See index.js.
    verdictCacheEnabled: u.verdictCacheEnabled ?? true,
    verdictCacheTtlMin:  u.verdictCacheTtlMin  ?? 30,
    // ── Scout tier (2026-07-31; its [SCOUT_SHADOW] shadow log and the scoutMinIntel
    //    bar were removed — since fee-rate admission (2026-09-26) every sub-minTvl
    //    pool is a scout, no intel bar; prod scoutTierEnabled=false since 2026-10-04).
    //    Sub-minTvl pools are admitted as
    //    SCOUTS: size hard-clamped to scoutSizeSol in the executor (whatever the
    //    LLM requests), max scoutMaxPositions open at once, tagged scout:true
    //    through state → perf records. Purpose: build the >=3-close history the
    //    TVL exemption needs — without scouts the exemptable set only shrinks,
    //    because the floor blocks the first deploy that would create history.
    //    Bounded worst case ≈ scoutSizeSol × worst-band loss (~$5 at 0.12 SOL).
    scoutTierEnabled:   u.scoutTierEnabled   ?? true,
    scoutSizeSol:       u.scoutSizeSol       ?? 0.15,
    scoutMaxPositions:  u.scoutMaxPositions  ?? 2,
    // ── Degen lane (tvl-lane.js, 2026-12-27, operator): a second entry path for pools with TVL in
    //    [degenMinTvlUsd, minTvl), full pipeline otherwise unchanged. off | shadow (default: logs
    //    [DEGEN_LANE_SHADOW], admits nothing) | enforce. Size = normal sizing capped at
    //    degenMaxPoolSharePct % of the pool's TVL. degenMinTvlUsd must be ≥ the $10k rug floor and
    //    < minTvl, else the lane is inert (one config_warn). The shorter profit grace of a
    //    position stamped degen is management.degenGraceMinutes.
    degenLaneMode:        degenLaneConfig(u, { warn: null }).configuredMode,
    degenMinTvlUsd:       u.degenMinTvlUsd ?? DEGEN_DEFAULT_MIN_TVL_USD,
    degenMaxPoolSharePct: degenLaneConfig(u).sharePct,
    // Which eligible pool of ONE token is admitted (same-token-pool.js, 2026-12-28, operator):
    // fee_pct = the highest base fee tier, whatever the lane; fee_rate = the older order.
    sameTokenPoolPreference: modeFor("sameTokenPoolPreference", u.sameTokenPoolPreference),
    // The trades-per-minute floor (minTxPerMin) is judged on the token's pools together (token) or on
    // each pool alone (pool, as before 2026-12-29).
    txFloorScope: modeFor("txFloorScope", u.txFloorScope),
    // Run-up entry (runup-entry.js, 2026-12-28, operator): a new deploy into a pool whose price rose
    // ≥ runupEntryMinChangePct % over the screening window opens …BinsBelow under / …BinsAbove above the
    // price, the token side bought first. off | shadow (default: logs only) | enforce. The research
    // found no gain over the SOL-only ladder. runupEntryMaxImpactPct null = harvestStraddleMaxImpactPct.
    // Stored as given; every reader goes through runupEntryConfig (invalid → default, one warning).
    runupEntryMode:         modeFor("runupEntryMode", u.runupEntryMode),
    runupEntryMinChangePct: u.runupEntryMinChangePct ?? RUNUP_DEFAULTS.minChangePct,
    runupEntryBinsBelow:    u.runupEntryBinsBelow    ?? RUNUP_DEFAULTS.binsBelow,
    runupEntryBinsAbove:    u.runupEntryBinsAbove    ?? RUNUP_DEFAULTS.binsAbove,
    runupEntryMaxImpactPct: u.runupEntryMaxImpactPct ?? null,
    // Who names those bins: llm (default: the screener model may, inside the code's bounds; without an
    // answer the two numbers above) | fixed (always the two numbers above).
    runupEntryRangeMode:    modeFor("runupEntryRangeMode", u.runupEntryRangeMode),
    // ── Probe tier (plan #12, 2026-08-22) — removed 2026-10-10 (operator). A
    //    lower-conviction pick is deployed at management.deployAmountSol instead
    //    (deploy_position conviction:"low", deploy-sizing.js), with no slot cap.
    //    Leftover probeTierEnabled / probeSizeSol / probeMaxPositions keys in
    //    user-config.json are simply not read.
    // ── Steady-pool envelope (plan #12, 2026-08-22) — default OFF (shadow logs
    //    [STEADY_ENVELOPE_SHADOW]). RANK_ENVELOPE's 1h fee/active-TVL floor (0.30%/h)
    //    only surfaces pools mid-burst; steady payers (24h fee/TVL 2–3%, TVL > $100k)
    //    are invisible between bursts. When ON, discoverPoolsBroad() runs one extra
    //    discovery request at the 24h timeframe and unions pools with TVL >=
    //    rankSteadyMinTvl and fee/active-TVL(24h) >= rankSteadyMinFeeTvl24h, re-fetched
    //    at the screening timeframe so downstream windowed fields stay consistent.
    // ── Window-aware intel Yield (plan #12 Phase 2) — "legacy" | "log" (default; the
    //    legacy-mode [YIELD_WINDOW_SHADOW] log went with the rank intel gate). See
    //    scoreYield() in intel-score.js: the legacy ÷2.0 / ÷5.0 normalizers are 24h
    //    thresholds applied to 1h-windowed fields. Backtest: scripts/yield_window_backtest.js.
    intelYieldWindowMode: u.intelYieldWindowMode ?? "log",
    rankSteadyEnvelopeEnabled: u.rankSteadyEnvelopeEnabled ?? true,
    rankSteadyMinFeeTvl24h:    u.rankSteadyMinFeeTvl24h    ?? 1.5,
    rankSteadyMinTvl:          u.rankSteadyMinTvl          ?? 100_000,
    rankSteadyMaxExtra:        u.rankSteadyMaxExtra        ?? 10,
    //    rankSteadyMinIntel (steady-lane intel bar) and steadyLanePlaystyle /
    //    steadyLaneShape (per-lane width hint) were removed 2026-11-05: fee-rate
    //    admission (2026-09-26) dropped the intel bar and getSteadyLaneHint, so
    //    nothing read them. Leftover keys in user-config.json are not read.
    avoidPvpSymbols:   u.avoidPvpSymbols   ?? true, // avoid exact-symbol rivals with real active pools
    blockPvpSymbols:   u.blockPvpSymbols   ?? true, // hard-filter PVP rivals before the LLM sees them
    maxTop10Pct:       u.maxTop10Pct       ?? 60,  // max top 10 holders concentration
    loneCandidateMinDegen: u.loneCandidateMinDegen ?? 50, // degen score that lets a SOLO candidate deploy without a narrative

    // ─── Rug-signal filter (rug-signals.js) — practitioner rug heuristics ───
    //   Two experienced Meteora DLMM practitioners flagged rug signals we lack:
    //   insider holdings >0%, unburnt initial liquidity, a pump.fun "offchain coin"
    //   signature (creator wallet != minter), and top10 >30%. Their claimed rug shape
    //   matches our worst loss (TrumpCoin 2026-07-14, -64% mcap inside the range).
    //   ⚠️ Their horizon is DAYS; ours is minutes-to-hours, and none of this is
    //   validated against our own closes yet — so the detector always runs and always
    //   lands in the deploy signal snapshot (free: the fields ride along on the
    //   getTokenInfo call the recon loop already makes), while the GATE ships off.
    //     "off"      — detect + capture only. No logs, no admission change (default).
    //     "log_only" — additionally log a [RUG_FILTER] would-reject line per tripped
    //                  candidate. Still zero admission change. Grep these to size the
    //                  gate against live candidates without risking starvation.
    //     "enforce"  — reject tripped candidates before the LLM sees them.
    //   Every check FAILS OPEN: a null value or a null threshold never rejects. This
    //   matters because the audit fields are sparse (insiderPct present on ~12% of
    //   tokens) and absence is ambiguous between "zero" and "unknown".
    rugFilterMode:     u.rugFilterMode     ?? "log_only", // "off" | "log_only" | "enforce"
    // Deliberately OUR existing bars, NOT the practitioners' — tightening to their
    // values is a separate, evidence-gated decision (they say insider >0% and top10
    // >30%; measured over an 84-mint live universe those reject 11.9% and 44.0%
    // respectively, vs 3.6% and 20.2% here — a starvation risk on a funnel that
    // already admits ~5).
    rugMaxInsiderPct:  u.rugMaxInsiderPct  ?? 20,   // matches the existing gmgn.maxRatTraderRate (0.2) insider bar
    rugMaxTop10Pct:    u.rugMaxTop10Pct    ?? 60,   // = maxTop10Pct, which today only gates the SOLO-candidate path
    rugMaxDevMints:    u.rugMaxDevMints    ?? null, // null = disabled; keyless proxy for creator!=minter, unvalidated
    // ─── Cluster Risk Index & Smart Money Flow ───
    criFilterMode:           u.criFilterMode           ?? "log_only", // "off" | "log_only" | "enforce"
    criRejectThreshold:      u.criRejectThreshold      ?? 75.0,
    smartExodusAlertEnabled: u.smartExodusAlertEnabled ?? true,
    allowedLaunchpads: u.allowedLaunchpads ?? [],  // allow-list launchpads, [] = no allow-list
    blockedLaunchpads:  u.blockedLaunchpads  ?? [],  // e.g. ["letsbonk.fun", "pump.fun"]
    minTokenAgeHours:   u.minTokenAgeHours   ?? 2, // null = no minimum
    maxTokenAgeHours:   u.maxTokenAgeHours   ?? 720, // null = no maximum
    // Intel score system
    minIntelScore:       u.minIntelScore       ?? 52,
    intelWeights: {
      safety:   u.intelWeightSafety   ?? 0.30,
      yield:    u.intelWeightYield    ?? 0.35,
      momentum: u.intelWeightMomentum ?? 0.20,
      trust:    u.intelWeightTrust    ?? 0.15,
    },
    // SOL volatility guard
    solVolatilityThresholdPct: u.solVolatilityThresholdPct ?? 8,
    // TVL drain guard
    tvlDrainEnabled:       u.tvlDrainEnabled       ?? true,
    tvlDrainThresholdPct:  u.tvlDrainThresholdPct  ?? -30,
    // LPAgent winning-LPer study surfaced into the screener candidate blocks (advisory).
    // Studies only the few post-filter candidates, rate-limit-aware + 30m client cache.
    lpStudyEnabled:            u.lpStudyEnabled            ?? true,
    lpStudyMaxPools:           u.lpStudyMaxPools           ?? 4,   // cap API calls per cycle
    // Organic-momentum signal — is the crowd growing or leaving? (organic-momentum.js)
    // Advisory by default; thresholds are the live candidate-population quartiles.
    organicMomentumEnabled:          u.organicMomentumEnabled          ?? true,
    organicMomentumDecayTraderPct:   u.organicMomentumDecayTraderPct   ?? -18,
    organicMomentumDecayVolumePct:   u.organicMomentumDecayVolumePct   ?? -42,
    organicMomentumGrowTraderPct:    u.organicMomentumGrowTraderPct    ?? 38,
    organicMomentumMinUniqueTraders: u.organicMomentumMinUniqueTraders ?? 30,
    organicMomentumHardFilter:       u.organicMomentumHardFilter       ?? true,
    // Cycle-based starvation relaxer — breaks the zero-deploy deadlock. When the
    // screener returns zero candidates for N consecutive cycles, relax one
    // evolution-owned floor by one bounded step (within EVOLVE_BOUNDS), on a
    // cooldown. Ships ON — only ever loosens screening floors, never touches
    // execution; the closed-loop evolution re-tightens once closes resume.
    // ── Evolution master switch (plan #15, 2026-09-24). evolveThresholds() acts on the
    //    perf ledger's own PnL; while that ledger disagrees with wallet truth (it
    //    claimed +8.5 SOL for a month the wallet lost 2.5 SOL) every "learned"
    //    adjustment is noise. false = recordPerformance skips the every-5-closes
    //    evolve pass (manual `evolve` in the REPL still works — operator's call).
    evolutionEnabled:                u.evolutionEnabled                ?? false,
    starvationRelaxEnabled:          u.starvationRelaxEnabled          ?? true,
    starvationRelaxAfterEmptyCycles: u.starvationRelaxAfterEmptyCycles ?? 12,
    starvationRelaxCooldownHours:    u.starvationRelaxCooldownHours    ?? 3,
    // ── Candidate admission ("rank, don't gate"; the only mode since 2026-09-25 —
    //    gate-mode admission + [RANK_SHADOW] removed per audit 01 §3). A BROAD
    //    universe constrained only by a hardcoded safety/structural envelope
    //    (RANK_ENVELOPE in tools/screening.js) is fetched, only SAFETY hard gates
    //    apply client-side, survivors are ranked by computeAdmissionScore
    //    (intel-from-payload + organic-momentum modifier + fee_tvl-percentile
    //    modifier + fee-efficiency modifier) and the top rankAdmitCount are admitted;
    //    quality floors are score inputs, not kill switches. rankMinIntelScore is an
    //    absolute garbage backstop. Defaults from the 2026-07-07 backtest of 181
    //    closes: intel_total is real only above ~52 (≥52 blocked 68% of failures,
    //    kept 71% of winners); best tested rule was intel-led rank with fee_tvl as
    //    secondary signal admitting a SMALL top-N (→ rankAdmitCount=5).
    rankAdmitCount:         u.rankAdmitCount         ?? 5,      // top-N admitted (2026-07-07 backtest)
    pumpGateMode:       u.pumpGateMode       ?? "shadow", // off | shadow | enforce — skip candidates up ≥ pumpGateMax24hPct in 24 h (pump-gate.js)
    // Fee-versus-loss edge tag (fee-edge.js, 2026-10-04): off | shadow. Deploys with an edge
    // below feeEdgeGateMin are tagged and logged, never blocked.
    feeEdgeGateMode:    modeFor("feeEdgeGateMode", u.feeEdgeGateMode, { normalize: "strict" }),
    feeEdgeGateMin:     u.feeEdgeGateMin     ?? 5,
    pumpGateMax24hPct:  u.pumpGateMax24hPct  ?? 100,
    // Post-win cooling gate (reentry-gate.js, 2026-10-02) — shadow: re-entry into a pool
    // 60–240 min after a winning close there carried 7 of 27 deploys to ≤ −10 % (26 % vs
    // 7.9 % elsewhere). Logs would-skip and tags every deploy with the previous close.
    reentryGateMode:       u.reentryGateMode       ?? "shadow", // off | shadow | enforce
    reentryGateMinWinPct:  u.reentryGateMinWinPct  ?? 1,
    reentryGateMinGapMin:  u.reentryGateMinGapMin  ?? 60,
    reentryGateMaxGapMin:  u.reentryGateMaxGapMin  ?? 240,
    // Post-stop cooldown (post-stop-cooldown.js, 2026-11-08) — shadow: no new bot deploy into a
    // pool within postStopCooldownHours of a stop-class close there (bot, and operator since 2026-12-22; stop_loss / rug / crash /
    // probation_stop / young_stop). Replay 09-26 → 11-08: 24 blocked, Σ net −◎0.446.
    postStopCooldownMode:  postStopCooldownConfig(u).mode,  // off | shadow | enforce
    postStopCooldownHours: postStopCooldownConfig(u).hours, // 1–72
    postStopCooldownCountsOperator: postStopCooldownConfig(u).countOperator, // true (default): a stop-class close of an operator position starts the cooldown too
    // Fresh top-performer lane (plan 16 Phase 1, fresh-lane.js / fresh-lane-paper.js, 2026-11-27):
    // CAPTURE ONLY — paper entries on Meteora's 2h Top Performers list, own timer, no transaction,
    // no LLM, no effect on any rule. off | shadow (enforce not built). Registered as
    // docs/experiments/fresh-top-lane.md.
    freshLaneMode:       freshLaneConfig(u).mode,
    freshLanePollSec:    freshLaneConfig(u).pollSec,    // ≥ 30
    freshLaneTrackHours: freshLaneConfig(u).trackHours, // 1–24
    rankMinIntelScore:     u.rankMinIntelScore      ?? 61,     // absolute intel floor (backtest knee, re-based 61 under log-yield)
    // admissionShadowEnabled ([ADMISSION_SHADOW], the pre-cut-over admission shadow) and
    // safetyEnrichMode / safetyEnrichMaxPerCycle (intel Safety enrichment) were removed
    // 2026-11-05: their code went with fee-rate admission on 2026-09-26 and nothing read
    // them. Leftover keys in user-config.json are not read.
  },

  // GMGN token-info client (dev score, safety enrichment, fee refinement, smart-money
  // exodus). The GMGN discovery source (screeningSource="gmgn") was removed 2026-09-25
  // (audit 01 §3) together with its rank/filter/KOL/indicator keys.
  gmgn: {
    apiKey: nonEmptyString(gmgnUserConfig.apiKey, u.gmgnApiKey, process.env.GMGN_API_KEY),
    baseUrl: nonEmptyString(gmgnUserConfig.baseUrl, u.gmgnBaseUrl, "https://openapi.gmgn.ai"),
    // gmgn = use GMGN /v1/token/info total_fee for global_fees_sol (minTokenFeesSol gate); jupiter = legacy Jupiter fees
    feeSource: nonEmptyString(gmgnUserConfig.feeSource, u.gmgnFeeSource, "gmgn"),
    requestDelayMs: gmgnUserConfig.requestDelayMs ?? u.gmgnRequestDelayMs ?? 350,
    maxRetries: gmgnUserConfig.maxRetries ?? u.gmgnMaxRetries ?? 2,
  },

  // ─── Position Management ────────────────
  management: {
    minClaimAmount:        u.minClaimAmount        ?? 5,
    autoSwapAfterClaim:    u.autoSwapAfterClaim    ?? true,
    autoSwapRetryAttempts: u.autoSwapRetryAttempts ?? 3,    // retries for base→SOL auto-swap on Jupiter failure
    autoSwapRetryDelayMs:  u.autoSwapRetryDelayMs  ?? 3000, // delay between auto-swap retries
    autoSwapRateLimitExtraAttempts: u.autoSwapRateLimitExtraAttempts ?? 2, // extra attempts allowed when Jupiter answers 429 (each waits 8 s × streak)
    // Hold-cohort visibility (audit 01 §4.3, 2026-09-25): hold_mode positions are the operator's
    // decision and no exit rule touches them, but the bot tells when a held position has given
    // back more than N pp from its confirmed peak (Telegram alert, once per 10-pp step, 6 h cooldown).
    holdGiveBackAlertPp:   u.holdGiveBackAlertPp   ?? 10,   // 0 = off
    // Close audit (close-audit.js, 2026-10-04): after each close, compare the booked net result
    // with the wallet's on-chain flows and alert on a mismatch. Read-only.
    closeAuditEnabled:     u.closeAuditEnabled     ?? true,
    // Net-of-cost estimate on open positions (net-cost.js, 2026-10-12) — DISPLAY ONLY, no rule
    // reads it. Entry: the premium a two-sided position's base-token purchase (UI zap, or the
    // bot's straddle buy) paid over the active-bin price, measured once from chain. Exit: a
    // read-only sell quote for the base side against the active-bin price + exit gas, refreshed
    // in the management cycle at most once per netCostQuoteMinIntervalSec per position and one
    // position per cycle (the quote shares Jupiter's rate limit with real exit swaps).
    netCostEstimateEnabled:    u.netCostEstimateEnabled ?? true,
    netCostQuoteMinIntervalSec: u.netCostQuoteMinIntervalSec ?? 900,
    // Market-price PnL on open positions (market-pnl.js, 2026-12-02) — DISPLAY ONLY, no rule reads
    // it: the same token amounts valued at Jupiter's market price (what Meteora's own page shows)
    // beside the pool-priced figure every rule uses. false = the fields are always null.
    marketPnlDisplayEnabled:   u.marketPnlDisplayEnabled !== false && u.marketPnlDisplayEnabled !== "false",
    // One-off wider re-audit window (2026-10-11): while set (ISO timestamp), the close audit
    // also re-audits records closed at or after it whose stored verdict is from an older
    // CLOSE_AUDIT_VERSION — oldest first, behind fresh closes, one Telegram summary at the end.
    closeAuditReauditSince: normalizeReauditSince(u.closeAuditReauditSince),
    // Group audit (close-audit-group.js, 2026-10-12): positions of one token whose lifetimes
    // overlap are audited as a group and the residual is spread over the members that have no
    // wallet figure of their own. off | shadow (computes, stamps chain_audit.group, logs
    // [CLOSE_AUDIT_GROUP] would-apply, changes no pnl_sol_net) | enforce (applies).
    closeAuditGroupMode:   modeFor("closeAuditGroupMode", u.closeAuditGroupMode),
    // ISO timestamp: also take groups whose LAST close is at or after it (null = last 24 h only).
    closeAuditGroupSince:  normalizeReauditSince(u.closeAuditGroupSince),
    // Lifetime vs managed-span PnL on adopted positions, LOG ONLY (2026-10-11). off | shadow.
    adoptionPnlShadowMode: modeFor("adoptionPnlShadowMode", u.adoptionPnlShadowMode, { normalize: "strict" }),
    // Hold that pauses profit-taking only (2026-10-04, shadow): logs when the stop loss would
    // have closed a held position and records it on the position for grading. off | shadow.
    holdDownsideMode:      modeFor("holdDownsideMode", u.holdDownsideMode, { normalize: "strict" }),
    // Early grace release, LOG ONLY (grace-release-shadow.js, 2026-10-11): at each 10-minute mark
    // of a profit grace, logs when the last 3 completed 5m candles all closed up. off | shadow.
    graceEarlyReleaseMode: modeFor("graceEarlyReleaseMode", u.graceEarlyReleaseMode),
    // Grace counterfactual, LOG ONLY (grace-shadow.js, 2026-10-19): the trailing TP / take-profit
    // simulated as if there were no profit grace; one [GRACE_SHADOW] line at the grace end.
    graceShadowEnabled: u.graceShadowEnabled ?? true,
    // Straddle trailing shadow, LOG ONLY (trail-straddle-shadow.js, 2026-10-19): on straddled
    // positions, would this trailing trigger (%) have held a live trailing close? 0 = off.
    trailStraddleShadowTrigger: u.trailStraddleShadowTrigger ?? 3,
    // Grace profit lock, LOG ONLY (grace-lock-shadow.js, 2026-11-24): inside a profit grace, a
    // wide trailing (armed once the confirmed in-grace peak ≥ ArmPct, fires DropPct pp under that
    // peak) simulated; one [GRACE_LOCK_SHADOW] would-close line. off | shadow (no enforce).
    graceLockShadowMode: modeFor("graceLockShadowMode", u.graceLockShadowMode),
    graceLockShadowArmPct: Number(u.graceLockShadowArmPct) > 0 ? Number(u.graceLockShadowArmPct) : 10,
    graceLockShadowDropPct: Number(u.graceLockShadowDropPct) > 0 ? Number(u.graceLockShadowDropPct) : 5,
    // Reading guard on non-held positions, LOG ONLY (reading-guard-shadow.js, 2026-11-25): a PnL
    // reading that moved > 5 pp beyond what the active-bin move explains is recorded as an
    // episode on the position (perf record); nothing is changed. off | shadow (no enforce).
    readingGuardMode: modeFor("readingGuardMode", u.readingGuardMode),
    // Stop confirmed on the very next reading, LOG ONLY (stop-confirm-shadow.js, 2026-12-30): at a stop's
    // first breach, what that and a 1.5 pp tighter stop would have done. off | shadow (no enforce).
    stopConfirmShadowMode: modeFor("stopConfirmShadowMode", u.stopConfirmShadowMode),
    // Higher trailing start by pool fee tier, LOG ONLY (trail-start-shadow.js, 2026-12-30): a stamp at each
    // live trailing close for the offline comparison. off | shadow (no enforce).
    trailStartShadowMode: modeFor("trailStartShadowMode", u.trailStartShadowMode),
    // Transaction-not-indexed guard (tx-unindexed.js, 2026-12-21): after a transaction on a
    // position that the bot did not send (Meteora-UI rebalance / top-up / withdrawal / claim) the
    // on-chain value moves at once and Meteora's deposit record minutes later. off | shadow
    // (default: the record is refetched every 20 s for ≤ 10 min, one log line at the start and
    // the end, readings stay trusted) | enforce (also: the reading is not management-ready,
    // pnl_quality "tx_unindexed" — operator only, set here in user-config.json; update_config
    // takes off | shadow).
    txUnindexedGuardMode: modeFor("txUnindexedGuardMode", u.txUnindexedGuardMode),
    // Same-range withdraw + re-deposit (redeposit-basis.js, 2026-12-06): a Meteora-UI "Rebalance"
    // that keeps the bin range doubles Meteora's gross deposits without moving any re-range
    // counter, so the PnL % halves. off | shadow (detect + record + log) | enforce (counted
    // re-deposits join the re-ranged test of the PnL % basis: measured on the capital). Since
    // 2026-12-26 the key also covers adopted positions re-deposited before the bot saw them.
    // OPERATOR ONLY: user-config.json by hand, read at startup (restart to change) — not an
    // update_config key, not hot-reloaded (the jupiterBuildShadowMode precedent).
    redepositBasisMode: modeFor("redepositBasisMode", u.redepositBasisMode),
    // Flow guard shadow, LOG ONLY (flow-guard.js, 2026-11-27): the default flow thresholds on
    // every open position the operator has NOT armed. off | shadow (arming is the live path).
    flowGuardShadowMode: modeFor("flowGuardShadowMode", u.flowGuardShadowMode),
    // Global kill switch of the operator-armed flow guards: armed (default) | off (no armed guard
    // evaluates or fires; arming state kept). An unknown value reads as off (fail closed).
    // Operator only: user-config.json by hand or POST /command/set-flow-guard { mode } — never update_config.
    flowGuardMode: modeFor("flowGuardMode", u.flowGuardMode),
    // Position agent (position-agent-gate.js, 2026-12-28): positionAgentMode off (default) | shadow | on and its
    // bounds, as stored; positionAgentConfig is the one reader (defaults, clamps). OPERATOR ONLY:
    // user-config.json, Telegram /agent, POST /command/agent — never update_config, not shown to a model.
    ...agentKeysOf(u),
    // Alert when a held position's trusted reading reaches the stop level (once per hold, with
    // the [HOLD_DOWNSIDE_SHADOW] line). Nothing is closed.
    holdDownsideAlertEnabled: u.holdDownsideAlertEnabled ?? true,
    // One daemon per data directory (instance-lock.js): off | warn (default: log + Telegram on a
    // second live daemon, start anyway) | enforce (wait up to 100 s for the other to exit, then
    // refuse the start). Absent / unknown → warn. Operator only: user-config.json, read at
    // startup — deliberately NOT an update_config key.
    singleInstanceLockMode: modeFor("singleInstanceLockMode", u.singleInstanceLockMode),
    // DLMM Pro positions (venues/dlmm-pro/, plan 21): off (default; also any unknown value) |
    // manage (read, adopt, exit, claim, close) | deploy (manage + Pro pools compete in screening and the
    // bot opens them, venues/dlmm-pro/screen.js and open.js).
    // dlmmProHoldOpenedBefore (ISO): one created before it, or at an unknown time, is adopted ON
    // HOLD. OPERATOR ONLY: user-config.json, read at startup — never update_config, not shown to a model.
    dlmmProMode: dlmmProMode(u),
    dlmmProHoldOpenedBefore: u.dlmmProHoldOpenedBefore ?? null,
    // One Telegram line when the daemon starts and one when it begins to stop
    // (lifecycle-notify.js; fire-and-forget, the PM2 / non-TTY daemon only). false = none.
    lifecycleNotifyEnabled: u.lifecycleNotifyEnabled !== false && u.lifecycleNotifyEnabled !== "false",
    // Thin-pool hold limit (hold-thin-limit.js, 2026-10-11, operator): a HELD position whose
    // pool TVL at entry was under holdThinPoolTvlUsd is closed once its PnL on capital is
    // confirmed (2 valuations, holdThinPoolLimitConfirmSec) at or under holdThinPoolLimitPct.
    // off | shadow | enforce. The bar is a fixed default, deliberately NOT tied to screening
    // minTvl: moving the bot's entry bar must not silently move this rule.
    holdThinPoolLimitMode:       holdThinLimitConfig(u).mode,
    holdThinPoolLimitPct:        holdThinLimitConfig(u).limitPct,
    holdThinPoolTvlUsd:          holdThinLimitConfig(u).tvlUsd,
    holdThinPoolLimitConfirmSec: holdThinLimitConfig(u).confirmSec,
    // After a partial withdrawal the limit reads the PnL on the average-cost basis of what is
    // still in the position, when that is the smaller loss (capital-rebase.js nextAvgCostBasis,
    // 2026-11-26). false = the plain percent on net capital; the basis is recorded either way.
    holdThinPoolAvgCostBasis:    avgCostBasisEnabled(u), // false or the string "false" switches it off
    // Young-token exemption (2026-11-28, operator): a position whose base token was under this many
    // hours old at entry (adopted_at / deployed_at) is never closed by the thin-pool hold limit —
    // the limit runs log-only for it ([HOLD_THIN_LIMIT_YOUNG]). 0 = off; finite 0 … 720; an
    // unknown creation time is NOT young (the limit applies as before). Absent → 72; a present but
    // invalid value → 0 (off), never the default.
    holdThinPoolYoungTokenHours: holdThinYoungTokenHours(u),
    // Take profit on HOLD (hold-take-profit.js, 2026-12-06, operator: "enable the take-profit on held
    // positions"): the FIXED take-profit also closes a held position once its PnL is confirmed at or
    // over the level on readings the price move explains (2 valuations, holdTakeProfitConfirmSec).
    // off | shadow | enforce; absent → off. holdTakeProfitPct: null / absent = follow takeProfitPct;
    // any other value must be a number > 0 or the rule is inert (never falls back). OPERATOR ONLY:
    // user-config.json by hand, read at startup (restart to change) — not update_config keys, not
    // hot-reloaded (the redepositBasisMode / jupiterBuildShadowMode precedent).
    holdTakeProfitMode:          modeFor("holdTakeProfitMode", u.holdTakeProfitMode),
    holdTakeProfitPct:           u.holdTakeProfitPct ?? null,
    holdTakeProfitConfirmSec:    holdTakeProfitConfig(u).confirmSec,
    // One Telegram warning when an adopted operator position sits in a pool under that bar.
    adoptThinPoolWarnEnabled:    u.adoptThinPoolWarnEnabled ?? true,
    // TVL-floor exit (tvl-floor-exit.js, 2026-10-11, operator): pool TVL confirmed below the
    // floor closes the position and sells the remainder — overrides HOLD (hold-override.js).
    // off | shadow | enforce. Default floor = the screening rug floor (one constant).
    tvlFloorExitMode:        modeFor("tvlFloorExitMode", u.tvlFloorExitMode),
    tvlFloorExitUsd:         Number(u.tvlFloorExitUsd) > 0 ? Number(u.tvlFloorExitUsd) : RUG_FLOOR_TVL_USD,
    tvlFloorExitMinReadings: u.tvlFloorExitMinReadings ?? TVL_FLOOR_DEFAULT_MIN_READINGS, // below-floor readings in a row (min 2)
    tvlFloorExitMinMinutes:  u.tvlFloorExitMinMinutes  ?? TVL_FLOOR_DEFAULT_MIN_MINUTES,  // …spanning at least this long
    // Distress gate on the TVL exit (tvl-floor-distress.js, 2026-11-28, operator): the TVL proof may
    // close only when the pool also shows distress on MinReadings over MinMinutes — PnL ≤ LossPct
    // (no usable PnL: price since entry ≤ PriceDropPct) OR 1h volume ≥ DumpTurnover × pool TVL with
    // the price ≥ |DumpPricePct| % under entry. off (TVL alone) | shadow (TVL alone, gate logged) |
    // enforce (absent / unknown → enforce). Invalid numbers → default, one warning (same reader on reload).
    tvlFloorExitDistressMode:  tvlFloorDistressConfig(u).mode,
    tvlFloorExitLossPct:       tvlFloorDistressConfig(u).lossPct,       // −95 … −1
    tvlFloorExitPriceDropPct:  tvlFloorDistressConfig(u).priceDropPct,  // −99 … −5
    tvlFloorExitDumpTurnover:  tvlFloorDistressConfig(u).dumpTurnover,  // 0.25 … 100
    tvlFloorExitDumpPricePct:  tvlFloorDistressConfig(u).dumpPricePct,  // −99 … −1
    // Liquidity gate on the TVL exit (tvl-floor-liquidity.js, 2026-11-29, operator): the TVL proof (and
    // the distress gate, as configured) may close only once at least LeftPct % of the pool's other-LP
    // liquidity at the reference — its reserves valued at the reference price, which trading cannot
    // lower — has been withdrawn, on 2 readings ≥ 60 s apart. off | shadow | enforce (absent / unknown
    // → enforce). LeftPct 10 … 90 (invalid → 50, one warning; same reader on reload).
    tvlFloorExitLiquidityMode:    tvlFloorLiquidityConfig(u).mode,
    tvlFloorExitLiquidityLeftPct: tvlFloorLiquidityConfig(u).leftPct,  // 10 … 90
    // Relative TVL exit, LOG ONLY (tvl-relative-exit.js, 2026-11-27): pool TVL under tvlFloorExitUsd
    // AND at or under Pct % of the position's TVL reference, MinReadings over MinMinutes, on-chain
    // confirmed → one [TVL_RELATIVE_SHADOW] would-close line. off | shadow; "enforce" reads as shadow.
    tvlRelativeExitMode:        TVL_RELATIVE_STORED_MODES.includes(u.tvlRelativeExitMode) ? u.tvlRelativeExitMode : "shadow",
    tvlRelativeExitPct:         tvlRelativeExitConfig(u).pct,          // 10–90
    tvlRelativeExitMinReadings: tvlRelativeExitConfig(u).minReadings,  // min 2
    tvlRelativeExitMinMinutes:  tvlRelativeExitConfig(u).minMinutes,   // min 5
    // Hold-limit bounce exit, LOG ONLY (hold-limit-bounce-shadow.js, 2026-11-29): at the thin-pool
    // hold limit's proof, simulate closing on the first 5 % bounce (30 min limit, −15 pp floor)
    // instead; one record on the perf record. off | shadow; "enforce" reads as shadow (logged once).
    holdLimitBounceMode:        HOLD_LIMIT_BOUNCE_STORED_MODES.includes(u.holdLimitBounceMode) ? u.holdLimitBounceMode : "shadow",
    // Trailing re-read confirmation (trail-reread-shadow.js, 2026-12-01, efficiency E4): at a
    // trailing TP's first breach, one isolated re-read of the position; records whether it agrees
    // and how the live confirmation ended. off | shadow | enforce (2026-12-17, trail-reread-enforce.js:
    // an agreeing re-read closes the position); anything else reads as shadow.
    trailRereadShadowMode:      TRAIL_REREAD_STORED_MODES.includes(u.trailRereadShadowMode) ? u.trailRereadShadowMode : "shadow",
    // /burn Telegram menu (2026-09-26): a wallet token may be burned only when it is worth
    // at most this many USD (and is not SOL/USDC or an open position's base token).
    burnMaxUsd:            u.burnMaxUsd            ?? 1,
    // Audit 01 §8: a positive PnL jump larger than this (percentage points) between two
    // distinct valuations is treated as a suspect reading (exit rules + peak confirmation
    // skip it while it persists). 0/null disables.
    pnlJumpSuspectPp:      u.pnlJumpSuspectPp      ?? 15,
    // An unchanged trusted valuation counts as a new confirming reading once it has stood
    // this long (quiet pools repeat the same pool-price valuation for minutes). 0 = never.
    valuationReconfirmSec: u.valuationReconfirmSec ?? 30,
    // A PnL rise of ≥ pnlRiseOnFallPp while the active bin fell ≥ pnlRiseOnFallBins is not
    // possible for a SOL-quoted ladder — treated as a suspect up-jump (valuation-jump.js).
    // Price used to value a position's base tokens: "pool" (the active-bin price, default) or
    // "market" (Jupiter's USD feed — the pre-2026-10-04 behaviour, kept as a rollback).
    valuationPriceSource:  u.valuationPriceSource === "market" ? "market" : "pool",
    pnlRiseOnFallPp:       u.pnlRiseOnFallPp       ?? 2,
    pnlRiseOnFallBins:     u.pnlRiseOnFallBins     ?? 3,
    outOfRangeBinsToClose: u.outOfRangeBinsToClose ?? 50,
    // Tighter above-range cap for an UNFILLED ladder (2026-09-25): a single-sided SOL
    // ladder deployed under a price that keeps running never converts, so it earns
    // nothing while it waits for the 50-bin RULE_3. Since 08-25, 40 positions went
    // ≥20 bins above with pnl <1%; only 8 ever came back into range, and RULE_3 closed
    // 11/15 of its fires at ≤0.6%. When the active bin is more than
    // outOfRangeBinsToCloseUnfilled past the upper bin AND pnl_pct < unfilledMaxPnlPct,
    // close to cash early (same rule-3 path; harvest still wins whenever pnl ≥ 1%).
    // null = disabled (byte-identical to the 50-bin behaviour).
    outOfRangeBinsToCloseUnfilled: u.outOfRangeBinsToCloseUnfilled !== undefined ? u.outOfRangeBinsToCloseUnfilled : null,
    unfilledMaxPnlPct:      u.unfilledMaxPnlPct      ?? 1.0,
    outOfRangeWaitMinutes: u.outOfRangeWaitMinutes ?? 60,
    // OOR auto-close wait limits. An EXPLICIT null (set via update_config or in
    // user-config.json) = DISABLED — the OOR-duration close rules for that direction
    // are skipped entirely (stop-loss / low-yield still protect the
    // position). An ABSENT key inherits outOfRangeWaitMinutes. The old
    // `u.X ?? generic` chains treated null and absent identically, so a null never
    // survived a restart and silently degraded to the generic wait instead.
    outOfRangeWaitMinutesAbove: u.outOfRangeWaitMinutesAbove !== undefined ? u.outOfRangeWaitMinutesAbove : (u.outOfRangeWaitMinutes ?? 720),
    outOfRangeWaitMinutesBelow: u.outOfRangeWaitMinutesBelow !== undefined ? u.outOfRangeWaitMinutesBelow : (u.outOfRangeWaitMinutes ?? 60),
    oorAboveStableTicks:    u.oorAboveStableTicks    ?? 2,   // require N stable management ticks before closing OOR-above
    oorCooldownTriggerCount: u.oorCooldownTriggerCount ?? 3,
    oorCooldownHours:       u.oorCooldownHours       ?? 12,
    minVolumeToRebalance:  u.minVolumeToRebalance  ?? 1000,
    stopLossPct:           u.stopLossPct           ?? -15,
    takeProfitPct:         u.takeProfitPct         ?? 35,
    minFeePerTvl24h:       u.minFeePerTvl24h       ?? 1,
    minAgeBeforeYieldCheck: u.minAgeBeforeYieldCheck ?? 120, // minutes before low yield can trigger close
    // Low-yield guard (2026-11-27, low-yield-guard.js): Meteora's feePerTvl24h can read 0 for a
    // few cycles right after a fee claim. No low-yield exit within lowYieldClaimQuietMinutes of
    // the last claim; a low reading must stand lowYieldPersistMinutes on ≥ 2 distinct Meteora
    // fetches; and the position's own on-chain fee accrual over ≥ lowYieldVerifyMinutes must be
    // under the minimum too (fail closed). 0 = off for each; all three 0 = the old rule.
    lowYieldClaimQuietMinutes: lowYieldMinutes(u.lowYieldClaimQuietMinutes, LOW_YIELD_CLAIM_QUIET_DEFAULT_MIN),
    lowYieldPersistMinutes:    lowYieldMinutes(u.lowYieldPersistMinutes, LOW_YIELD_PERSIST_DEFAULT_MIN),
    lowYieldVerifyMinutes:     lowYieldMinutes(u.lowYieldVerifyMinutes, LOW_YIELD_VERIFY_DEFAULT_MIN),
    // Pool cooldown (hours) after a low-yield close (pool-memory.js); 0 = none, 0 … 72.
    lowYieldCooldownHours:     lowYieldCooldownHours(u.lowYieldCooldownHours),
    deployAmountSol:       u.deployAmountSol       ?? 0.4,
    gasReserve:            u.gasReserve            ?? 0.05,
    positionSizePct:       u.positionSizePct       ?? 0.5,
    // Trailing take-profit
    trailingTakeProfit:    u.trailingTakeProfit    ?? true,
    trailingTriggerPct:    u.trailingTriggerPct    ?? 2,    // activate trailing at X% PnL
    trailingDropPct:       u.trailingDropPct       ?? 1.5,  // close after a X percentage-point drop from peak
    trailingMinPnlPct:     u.trailingMinPnlPct     ?? null, // optional absolute PnL floor; null = off
    trailingOvershootPct:  u.trailingOvershootPct  ?? 0.5,  // first breach margin that bypasses confirm ticks
    // ── Round-trip harvest — default OFF (shadow mode). Harvests a position that has
    //    completed a full round trip OUT THE TOP of its range: all bins reconverted to
    //    SOL, so the gain is locked, further upside is exactly zero, and the exit pays
    //    no swap slippage. Measured on CATE-SOL 2026-07-27: pnl pinned at exactly 7.98%
    //    across 12 consecutive ticks while the active bin swung 16→28 bins above range.
    //    No existing rule reaches this state — trailing TP needs pnl to fall (it can't,
    //    frozen), RULE_3 needs 50 bins above, and RULE_4's 720m clock resets on any wick
    //    back into range. While OFF logs `[ROUNDTRIP_SHADOW]` would-harvest lines only.
    //    See evaluateRoundTripHarvest() in state.js.
    roundTripHarvestEnabled:     u.roundTripHarvestEnabled     ?? true,
    roundTripMinPnlPct:          u.roundTripMinPnlPct          ?? 1.0,  // only ever harvests a win
    roundTripFrozenTicks:        u.roundTripFrozenTicks        ?? 6,    // ~4.5m at the ~45s poller cadence
    roundTripFrozenEpsilonPct:   u.roundTripFrozenEpsilonPct   ?? 0.05, // pnl "unchanged" band
    roundTripMinBinsAbove:       u.roundTripMinBinsAbove       ?? 5,    // ignore boundary oscillation
    // ── Age-conditional stop-loss ("young stop") — default OFF (shadow mode). A
    //    tighter stop that applies ONLY to positions whose base token was younger
    //    than youngStopMaxAgeHours at deploy. Empirical basis: 2026-07-19 study over
    //    137 replayed paths — tokens <12h old at deploy had a ~19% disaster rate vs
    //    7.8% for older, and a −10% stop restricted to young positions had ZERO
    //    winner-kills in-sample (no young winner ever dipped ≤−10) while cutting young
    //    disasters ~3–7pt earlier than the global −15 stop. A −5 threshold was
    //    REJECTED: two of our best winners dipped −5.8/−6.1 mid-hold, so −5 would have
    //    whipsawed them. Small affected-n (5) → ships shadow-first. Fires via the same
    //    confirm-tick + TWAP gateExit path as the plain stop; positions with the
    //    Unknown token age (null) is treated as NOT young — never tightens on unknown.
    //    While OFF it logs `[YOUNG_SL_SHADOW]` would-close lines only (rate-limited
    //    1/hr per position). See state.js updatePnlAndCheckExits().
    youngStopEnabled:      u.youngStopEnabled      ?? true,
    youngStopPct:          u.youngStopPct          ?? -10,  // stop threshold for young-token positions
    youngStopMaxAgeHours:  u.youngStopMaxAgeHours  ?? 12,   // token age (at deploy) below which the young stop applies
    pnlSanityMaxDiffPct:   u.pnlSanityMaxDiffPct   ?? 5,    // max allowed diff between reported and derived pnl % before ignoring a tick
    // Extreme reported-vs-derived divergence is a hard safety signal. Normal
    // short-lived indexer lag remains informational; absurd gaps (e.g. a quote
    // asset interpreted as SOL) make the tick ineligible for automatic exits.
    pnlExtremeDivergencePct: u.pnlExtremeDivergencePct ?? 50,
    // Adopted/manual positions need two consecutive asset-aware samples before
    // automatic management is armed. Normal bot-created rows remain immediate.
    postAdoptionValidTicks: u.postAdoptionValidTicks ?? 2,
    // SOL mode — positions, PnL, and balances reported in SOL instead of USD
    solMode:               u.solMode               ?? true,
    // Adopted-position grace: an orphaned on-chain position re-imported by
    // adoptOrphanPosition (state.js) starts with NO tracked fee/snapshot history,
    // so history-based mechanical exits (esp. LOW_YIELD, which reads a fee/TVL
    // that is 0 until snapshots accrue) would fire on the very first management
    // tick and insta-close it — even though on-chain `age_minutes` is already
    // large (the position may have existed for hours before we adopted it, which
    // defeats minAgeBeforeYieldCheck). Suppress those exits for this many minutes
    // AFTER adoption (measured from `adopted_at`, not the backdated deploy time)
    // so the position accumulates live data before it can be judged. Paired with
    // the poolHealthMinSnapshots history floor below. update_config-tunable.
    adoptGraceMinutes:     u.adoptGraceMinutes     ?? 30,
    // Harvest → straddle (operator technique, 2026-09-25): at a round-trip harvest on a
    // pool still trending up, swap `ratio` of the proceeds to base and open a symmetric
    // ±bins range (spot|curve) instead of cashing out. "shadow" logs [STRADDLE_SHADOW].
    harvestStraddleMode:          u.harvestStraddleMode          ?? "shadow",
    harvestStraddleShape:         shapeSetting("harvestStraddleShape", u.harvestStraddleShape), // spot | curve | bid_ask (balanced builder supports all three)
    harvestStraddleBins:          u.harvestStraddleBins          ?? 34,    // ±bins of the CLOSE-AND-REOPEN variant only (harvestStraddleInPlace=false); in place keeps the account's width
    harvestStraddleRatio:         u.harvestStraddleRatio         ?? 0.5,
    // Who decides a harvest (straddle-decision.js, 2026-12-27): rule (the trend rule below) | shadow
    // (the model is asked, logged, recorded) | llm (the model decides cash or straddle and the range).
    harvestStraddleDecisionMode:  straddleDecisionMode(u),
    // Operator-only (user-config.json): the longest wait for the model's answer (10–120 s; then the
    // trend rule decides) and tighter limits for a chosen range (straddle-range.js clamps them).
    harvestStraddleDecisionTimeoutSec: u.harvestStraddleDecisionTimeoutSec ?? 45,
    harvestStraddleLlmMinSideBins: u.harvestStraddleLlmMinSideBins ?? 5,
    harvestStraddleLlmMinBins:    u.harvestStraddleLlmMinBins    ?? 20,
    harvestStraddleLlmMaxBins:    u.harvestStraddleLlmMaxBins    ?? 69,
    harvestStraddleTrendCandles:  u.harvestStraddleTrendCandles  ?? 3,
    harvestStraddleTrendTimeframe:u.harvestStraddleTrendTimeframe?? "5m",
    // Net-gain ceiling on the trend gate: off | shadow ([STRADDLE_CEILING_SHADOW]) | enforce.
    harvestStraddleTrendCeilingMode: u.harvestStraddleTrendCeilingMode ?? "shadow",
    harvestStraddleMaxTrendNetPct:   u.harvestStraddleMaxTrendNetPct   ?? 15,
    harvestStraddleMinProceedsSol:u.harvestStraddleMinProceedsSol?? 0.3,
    harvestStraddleMaxImpactPct:  u.harvestStraddleMaxImpactPct  ?? 3,
    harvestStraddleInPlace:       u.harvestStraddleInPlace       ?? true,   // same position account via RebalanceLiquidity
    harvestStraddleGraceMinutes:  u.harvestStraddleGraceMinutes  ?? 60,    // no profit-taking on the fresh two-sided range
    harvestStraddleHeadroomBps:   u.harvestStraddleHeadroomBps   ?? 100,   // stage C keeps 1 % of each leg (+ Token-2022 fee) out of the re-deposit
    // Operator (adopted) positions: no profit-taking rule (trailing TP, take-profit, harvest)
    // for this many minutes after adoption. 0 = off. The stop-class rules: see the next key.
    adoptedProfitGraceMinutes: u.adoptedProfitGraceMinutes ?? 60,
    // Degen lane (tvl-lane.js, degenLaneMode=enforce only): the profit grace of a position whose
    // pool TVL at entry was in the degen band — replaces adoptedProfitGraceMinutes and, after a
    // straddle, harvestStraddleGraceMinutes. Must be > 0 and shorter than the one it replaces,
    // else the normal grace is used. Default 5: the 2026-12-27 study's registered default rule
    // picked it; the data could not prove any value under 60 better (docs/experiments/degen-lane.md).
    degenGraceMinutes: u.degenGraceMinutes ?? DEGEN_DEFAULT_GRACE_MIN,
    // A profit grace (this adoption window, or a straddle's profit_grace_until) also pauses the
    // stop loss, the young-token stop and the first-entry probation (2026-10-17, operator: "The
    // grace is supposed to let everything happen within the timeframe"). The TVL exit and the
    // thin-pool hold limit are unaffected.
    // paused (default) | active (the stop runs inside the grace — the behaviour before 10-17).
    profitGraceStopLossMode: modeFor("profitGraceStopLossMode", u.profitGraceStopLossMode),
    // Grace backstop stop (grace-backstop.js, 2026-12-18): while the grace pauses the stops, a
    // reading at or under graceBackstopStopPct (−20; −60 … −5, invalid → −20 + one warning) still
    // counts (never tighter than stopLossPct: min of the two). off | shadow (default; logs a
    // would-close + `grace_backstop`) | enforce (closes; operator only — update_config takes
    // off | shadow). The pct is operator-only (no update_config key). Absent / unknown mode → shadow.
    graceBackstopStopMode:   graceBackstopConfig(u).mode,
    graceBackstopStopPct:    graceBackstopConfig(u).pct,
    // First-entry probation (first-entry-probation.js, 2026-10-17, SHADOW): a pool's first entry
    // (no bot close there in the prior 12 h) closes at firstEntryProbationPct within
    // firstEntryProbationMin of the deploy. off | shadow | enforce; pct must be < 0; min ≥ 10.
    firstEntryProbationMode: firstEntryProbationConfig(u).mode,
    firstEntryProbationPct:  firstEntryProbationConfig(u).pct,
    firstEntryProbationMin:  firstEntryProbationConfig(u).min,
    // Max hold (max-hold.js, 2026-11-07, SHADOW): a bot position held maxHoldMinutes (a grid
    // value: 240 | 360 | 480 | 720 | 1440) closes — off | shadow | enforce. Operator positions are
    // log-only unless maxHoldAppliesToAdopted. maxHoldEvolveMode: the gated evolver that moves the
    // cap one grid step (off | shadow = log the verdict | enforce = apply); never changes the mode.
    maxHoldMode:             maxHoldConfig(u).mode,
    maxHoldMinutes:          maxHoldConfig(u).minutes,
    maxHoldEvolveMode:       maxHoldConfig(u).evolveMode,
    maxHoldAppliesToAdopted: maxHoldConfig(u).appliesToAdopted,
    // Position health alerts (concentration risk + leave-pool) — advisory by default
    poolHealthAlertsEnabled:   u.poolHealthAlertsEnabled   ?? true,
    poolHealthAutoReview:      u.poolHealthAutoReview      ?? false, // promote alerting positions to LLM review
    poolHealthMinSnapshots:    u.poolHealthMinSnapshots    ?? 3,
    poolHealthMinAgeMinutes:   u.poolHealthMinAgeMinutes   ?? 20,
    poolHealthWindowSize:      u.poolHealthWindowSize      ?? 12,
    // Move a closed position's snapshots out of the pool-memory document into history_archive
    // (pool-memory.js archiveClosedPositionSnapshots; efficiency review P1 step 2). Default
    // OFF: the dashboard and scripts/replay/extract.js must read the archive first. pg only.
    poolMemoryArchiveClosedSnapshots: u.poolMemoryArchiveClosedSnapshots ?? false,
    poolHealthYieldDecayPct:   u.poolHealthYieldDecayPct   ?? 50,
    poolHealthTvlDilutionRisePct: u.poolHealthTvlDilutionRisePct ?? 40,
    poolHealthVolumeDeathPct:  u.poolHealthVolumeDeathPct  ?? 60,
    poolHealthFeeRatioCollapsePct: u.poolHealthFeeRatioCollapsePct ?? 60,
    // The crash fast path, the in-range rug detector / latch, the pair-adaptive calm-regime rule,
    // the socket crash twin and their grace pause / bin-step scaling were removed on 2026-12-06
    // (operator: "please remove rug and crash rules for good"). A leftover key of those rules
    // in user-config.json is not read.
    // ── Per-pool range-harvest canary. Positions in an allowlisted pool keep
    //    earning through ordinary in-range PnL oscillation: absolute TP,
    //    trailing TP is suppressed. Downside
    //    safety, OOR, low-yield and round-trip (fully converted to SOL) exits
    //    remain active. Array is intentionally file-configured, not LLM-tunable.
    rangeHarvestPools: Array.isArray(u.rangeHarvestPools)
      ? [...new Set(u.rangeHarvestPools.map((value) => String(value || "").trim()).filter(Boolean))]
      : [],
    // ── Post-close outcome probe (plan #05) — read-only. Samples the pool's token price
    //    (mcap ∝ price) at ~30/60/180 min after each close and scores exit quality
    //    (good_exit / early_exit) per close-reason family — the ground truth for tuning
    //    outOfRangeWaitMinutesBelow, crash thresholds, and trailing TP. Ships ON: GETs +
    //    an additive analytics field only, bounded to 0–2 fetches/cycle; cannot trade.
    //    See docs/plans/05-post-close-probe.md. /exits shows the rollup.
    postCloseProbeEnabled: u.postCloseProbeEnabled ?? true,
    postCloseProbeMinutes: u.postCloseProbeMinutes ?? [30, 60, 180],
    // ── Post-close pool tracker (post-close-track.js, 2026-12-06) — CAPTURE ONLY. Follows every
    //    closed position's pool for postCloseTrackHours (1–24, default 6) with one batched
    //    Meteora discovery request per postCloseTrackPollSec (30–600, default 60) → tables
    //    post_close_ticks / post_close_follows (migration 010). No RPC, no Jupiter, no LLM; no rule
    //    reads it. Off with postCloseTrackEnabled=false.
    postCloseTrackEnabled: postCloseTrackConfig(u).enabled,
    postCloseTrackHours: postCloseTrackConfig(u).hours,
    postCloseTrackPollSec: postCloseTrackConfig(u).pollSec,
    // ── Wallet dust sweep — auto-swap leftover non-SOL tokens back to SOL.
    //    Catches dust from failed/bypassed auto-swaps and partial fills. Only sweeps
    //    tokens worth >= dustSweepMinUsd (below that, swap gas/route minimums make it
    //    net-negative — the ATA rent is still counted in AUM as recoverable) and
    //    <= dustSweepMaxUsd (larger balances are deliberate holds, e.g. skip_swap —
    //    never auto-sold). Skips mints with open positions. Runs after closes + every
    //    ~10th management cycle; each sweep also reclaims the ~0.002 SOL ATA rent.
    dustSweepEnabled: u.dustSweepEnabled ?? true,
    dustSweepMinUsd:  u.dustSweepMinUsd  ?? 0.25,
    dustSweepMaxUsd:  u.dustSweepMaxUsd  ?? 25,
    // ── Exit-swap price-impact guard — default OFF, ships in shadow mode.
    //    Small base-token remainders in thin/dying pools have lost 10-16% to Jupiter
    //    slippage on the post-close auto-swap (live 2026-07-13/14 data). Before every
    //    auto-swap (after close / after claim / dust sweep) a read-only Jupiter quote
    //    is compared against the token's market value; if the quoted impact exceeds
    //    exitSwapMaxImpactPct the swap is SKIPPED (guard ON) — the balance stays in
    //    the wallet and the dust sweeper re-quotes on later passes, selling only once
    //    impact is back under the cap. While OFF: [EXIT_SWAP_GUARD_SHADOW] would-skip
    //    lines only, zero behavior change. Quote failures always fail-open to the swap.
    exitSwapGuardEnabled: u.exitSwapGuardEnabled ?? true,
    exitSwapMaxImpactPct: u.exitSwapMaxImpactPct ?? 5,
    // ── TWAP wick guard (Charm maxTwapDeviation pattern) — default OFF, ships in
    //    shadow mode. Before a non-crash MECHANICAL close fires (stop loss / trailing
    //    TP / OOR / low yield — the deterministic rules in updatePnlAndCheckExits),
    //    compares the current pnl_pct tick against a short TWAP of our own recently
    //    recorded pnl_pct ticks; a wild deviation suggests a 1-tick manipulation wick
    //    rather than a real move, and the close is deferred one tick instead of acted
    //    on. Bounded to twapGuardMaxDeferrals consecutive deferrals per position, then
    //    the close proceeds regardless — this guard can never indefinitely block an
    //    exit. (It never applied to the crash / rug fast paths, removed 2026-12-06.)
    //    While OFF, logs `[TWAP_GUARD_SHADOW]` would-defer lines
    //    for calibration with zero behavior change. See state.js applyTwapWickGuard()/
    //    evaluateTwapWickGuard().
    twapGuardEnabled:        u.twapGuardEnabled        ?? false,
    twapGuardTicks:          u.twapGuardTicks          ?? 5,   // TWAP window, in poller ticks
    twapGuardDeviationPct:   u.twapGuardDeviationPct   ?? 8,   // |current - TWAP| pp threshold to suspect a wick
    twapGuardMaxDeferrals:   u.twapGuardMaxDeferrals   ?? 2,   // max consecutive deferrals before forcing the close through
    // ── Close-efficiency gate (RSRLP closeMinReturnPct pattern) — default OFF,
    //    ships in shadow mode. Trailing-TP fires on GROSS pnl_pct, but closing
    //    costs gas + Jupiter swap impact on the base-token remainder; at our
    //    position sizes (~1.25 SOL) a "+2% win" can net a loss. When a TRAILING_TP
    //    exit would fire, this estimates the net-of-cost pnl — a read-only Jupiter
    //    quote for the base-token side (rate-limited to closeEffQuoteMinIntervalSec
    //    per position) plus a conservative claim+close+swap gas estimate
    //    (estimateExitGasCost) — and DEFERS the close when net < closeEffMinNetPnlPct
    //    (the trigger naturally re-evaluates on later ticks; stop-loss still
    //    protect downside). Applies ONLY to TRAILING_TP — never to stop-loss, young
    //    stop, crash/rug fast-paths, OOR, LOW_YIELD, or manual/LLM
    //    closes. While OFF it logs `[CLOSE_EFF_SHADOW] would-defer` (and, as free
    //    calibration, a `[CLOSE_EFF_SHADOW] lowyield-cost` breakdown on LOW_YIELD
    //    closes, which it NEVER gates) with zero behavior change. Fail-open: any
    //    quote/data error logs once and lets the close proceed. See
    //    evaluateCloseEfficiency() in state.js + evaluateCloseEfficiencyGate() in
    //    index.js.
    closeEffGateEnabled:        u.closeEffGateEnabled        ?? false,
    closeEffMinNetPnlPct:       u.closeEffMinNetPnlPct       ?? 0.5,  // min net-of-cost pnl % to allow a trailing-TP close
    closeEffQuoteMinIntervalSec: u.closeEffQuoteMinIntervalSec ?? 600, // min seconds between base-side quotes per position (60 → 600 2026-09-25: the shadow quote shares Jupiter's rate limit with the real exit swaps)
    // ── Auto-swap slippage cap — default OFF (shadow). Our Jupiter /order calls
    //    historically sent no slippageBps, so RTSE (Jupiter's dynamic slippage)
    //    chose the tolerance on every swap — same gap as Charon audit C1. When ON,
    //    auto-swaps of sweeper-retryable remainders (<= dustSweepMaxUsd) send a
    //    fixed slippageBps cap; a slippage-exceeded failure falls to the existing
    //    retry + dust-sweeper machinery. Balances above the ceiling are urgent-exit
    //    inventory that must fill — always RTSE, never capped. Manual/LLM
    //    swap_token calls are untouched. While OFF logs [SLIPPAGE_CAP_SHADOW].
    swapSlippageCapEnabled:     u.swapSlippageCapEnabled     ?? false,
    swapSlippageCapBps:         u.swapSlippageCapBps         ?? 500, // 5%, matches exitSwapMaxImpactPct
    // ── Jupiter build-path quote beside each after-close exit swap, LOG ONLY (2026-12-01,
    //    efficiency review J1, jupiter-build-shadow.js). off (default, absent and any unknown
    //    value: no extra request) | shadow: after the exit swap's /execute settled, ONE read-only
    //    GET /swap/v2/build quote for the same amount; both out-amounts logged
    //    ([JUPITER_BUILD_SHADOW]) and amended onto the exit_swap record. Operator only: read
    //    from user-config.json at startup, deliberately NOT an update_config key (it spends the
    //    shared Jupiter key's rate budget on the swap path).
    jupiterBuildShadowMode:     modeFor("jupiterBuildShadowMode", u.jupiterBuildShadowMode),
    // ── Fast close: skip the separate pre-close claim (default ON; history below).
    //    closePosition Step 1 sends a standalone claimSwapFee (2 txs, measured
    //    2.4–5.3s / median ~3.5s across 13 live closes) before Step 2's
    //    removeLiquidity({shouldClaimAndClose:true}) — which claims the same fees
    //    itself, so Step 1 is redundant latency on the exit critical path. The
    //    recentlyClaimed branch already proves the skip path (claim <60s ago →
    //    straight to Step 2). When ON, urgent exits (crash/rug fast-path, stop-loss,
    //    young stop) skip Step 1; trailing-TP/OOR/low-yield/manual
    //    closes keep the explicit claim. (Its [FAST_CLOSE_SHADOW] would-skip log was
    //    removed 2026-10-05.) Community-sourced (2026-07-29 scrape: "alur
    //    closenya ubah — claim dulu baru close, ganti langsung close saja").
    //    Since 2026-10-05 (operator) the skip applies to EVERY close, not only urgent ones;
    //    false restores the standalone claim on automatic closes.
    fastCloseSkipClaim:         u.fastCloseSkipClaim         ?? true,
    // Efficiency review S2: after a close transaction is confirmed, do not wait for its fee read
    // (accounting; read in the background and added before the record is written), take the
    // confirmation slot from the send when it knows it, and run the two remaining reads together.
    closeFastSettle:            u.closeFastSettle            ?? false,
    // Efficiency review S3 (exit-swap-early.js): start the after-close exit swap as soon as the
    // close is confirmed and the position account verified closed, before the closed-PnL polling
    // and the performance record (its outcome is still applied after the record exists); the 2 s
    // settle sleep is skipped when the close's slot is known. Read from user-config.json at
    // startup; deliberately NOT an update_config key (a model must not change how exits are sold).
    exitSwapEarly:              u.exitSwapEarly              ?? false,
    // ── Toxic Inventory Conversion Guard ─────────────────────────
    toxicConversionEnabled:         u.toxicConversionEnabled         ?? false,
    toxicConversionThresholdPct:    u.toxicConversionThresholdPct    ?? 85,
    toxicConversionMaxAgeMinutes:   u.toxicConversionMaxAgeMinutes   ?? 20,
    toxicConversionMaxFeeYieldPct:  u.toxicConversionMaxFeeYieldPct  ?? 1.5,
    // ── Dynamic Fee Surge Decay & Rotation Engine ─────────────────
    surgeDecayExitEnabled:          u.surgeDecayExitEnabled          ?? false,
    surgeDecayThresholdPct:         u.surgeDecayThresholdPct         ?? 50,
    surgeDecayMinAgeMinutes:        u.surgeDecayMinAgeMinutes        ?? 15,
    // ── Plan #15 item 5: close transactions are SENT via RPC_URL (rebate-address,
    //    guaranteed endpoint); reads keep using the failover pool. false = 6d63ec8
    //    behaviour (send on whichever pooled endpoint answered getPool).
    closeSendsViaPrimaryRpc:        u.closeSendsViaPrimaryRpc        ?? true,
    rebalanceMaxCount:              u.rebalanceMaxCount              ?? 2,
    rebalanceBinsBelow:             u.rebalanceBinsBelow             ?? 35,
    rebalanceBinsAbove:             u.rebalanceBinsAbove             ?? 34,
  },

  // ─── Strategy Mapping ───────────────────
  strategy: {
    strategy:     u.strategy     ?? "spot",
    playstyle:    playstyle,
    minBinsBelow: strategyMinBinsBelow,
    maxBinsBelow: strategyMaxBinsBelow,
    defaultBinsBelow: strategyDefaultBinsBelow,
    // Most bins one deploy may span, active bin included (wide-range.js, 2026-12-28). Absent = 70,
    // one standard account, and every bins key stays clamped to 69 as before; up to 250. It only
    // opens the bound: the width comes from min / max / defaultBinsBelow. Operator only
    // (user-config.json, startup and hot reload), deliberately NOT an update_config key.
    wideRangeMaxBins: wideRangeMaxTotal(u.wideRangeMaxBins),
    // wideRangeForBigMode / MinSol / MinDropPct / MaxDropPct (wide-for-big.js): a deploy of at least MinSol opens
    // a range whose bottom lies between the two drops. Operator only, NOT update_config keys; off by default.
    ...wideForBigSettings(u, warnConfig),
    dynamicVolatilityThreshold: u.dynamicVolatilityThreshold ?? 2.5,
    targetDownsidePct: u.targetDownsidePct ?? null,
    // Bin-distribution SHAPE fallback (2026-12-18, resolveDeployShape in bin-shape.js): used for
    // a deploy that names neither `shape` nor `strategy`, and only when it is a NON-spot shape —
    // "spot" (the default, prod unset) keeps the legacy strategy→StrategyType resolution
    // byte-identical (an explicit spot would override a configured strategy such as bid_ask or
    // dynamic). Before 2026-12-18 it was read only when a shape was already given, i.e. never. Not tied to playstyle: playstyle
    // governs range WIDTH (bins), shape governs the intra-range liquidity CURVE —
    // orthogonal axes, so no shapeByPlaystyle mapping (would conflate the two).
    defaultShape: shapeSetting("defaultShape", u.defaultShape),
  },

  // ─── Scheduling ─────────────────────────
  schedule: {
    managementIntervalMin:  u.managementIntervalMin  ?? 3,
    screeningIntervalMin:   u.screeningIntervalMin   ?? 15,
    healthCheckIntervalMin: u.healthCheckIntervalMin ?? 60,
  },

  // ─── Deploy-timing gate (plan #1 Phase 2) ─────
  // Governs the AUTONOMOUS screener only (manual /deploy keeps user intent). Uses the same
  // hour-of-day analysis as the advisory. OFF by default — enable after the advisory confirms
  // a stable edge. Default action is size_down (deploy smaller in weak blocks), not skip.
  timing: {
    gateEnabled:          u.timingGateEnabled          ?? true,
    minBucketN:           u.timingMinBucketN           ?? 8,     // per-block decisive closes needed to gate
    deadHourSuccessFloor: u.timingDeadHourSuccessFloor ?? 0.3,  // block below this success-rate is "weak"
    deadHourAction:       u.timingDeadHourAction       ?? "size_down", // "size_down" | "skip"
    sizeDownPct:          u.timingSizeDownPct          ?? 0.5,   // deploy-size multiplier in weak blocks
  },

  // ─── LLM Settings ──────────────────────
  llm: {
    temperature: u.temperature ?? 0.1,
    maxTokens:   u.maxTokens   ?? 16384,
    maxSteps:    u.maxSteps    ?? 20,
    managementModel: normalizeLlmModel(u.managementModel) ?? process.env.LLM_MODEL ?? DEFAULT_LLM_MODEL,
    screeningModel:  normalizeLlmModel(u.screeningModel)  ?? process.env.LLM_MODEL ?? DEFAULT_LLM_MODEL,
    generalModel:    normalizeLlmModel(u.generalModel)    ?? process.env.LLM_MODEL ?? DEFAULT_LLM_MODEL,
    // ── Claude Code CLI backend (llm-cli.js). Prefix ANY per-role model with
    //    `claude-cli/` to route that role's reasoning through the `claude -p`
    //    subprocess instead of per-token OpenRouter — e.g.
    //    screeningModel: "claude-cli/opus". The suffix after the slash is passed
    //    to `claude --model` verbatim (aliases opus/sonnet/haiku or full model
    //    ids). No API key is involved: auth is the operator's Claude subscription
    //    OAuth, so the `claude` binary must be on PATH and pre-authorized on the
    //    VM via `claude setup-token` (a one-time interactive step). Because a
    //    Claude subscription has usage limits (unlike metered OpenRouter), default
    //    only the judgment-heavy roles (screening/general) to the CLI and keep the
    //    frequent, cheap management cycle on OpenRouter — or set a
    //    claudeCliFallbackModel so CLI rate-limits degrade cleanly.
    //      claudeCliTimeoutMs    — per-call subprocess timeout (SIGKILL after grace).
    //      claudeCliFallbackModel — model to use when the CLI fails/rate-limits;
    //                    null → reuse the role's existing OpenRouter fallback chain
    //                    (same machinery as the 502/529 fallback). Must NOT itself
    //                    be a claude-cli/ id.
    claudeCliTimeoutMs:     u.claudeCliTimeoutMs     ?? 240000,
    claudeCliFallbackModel: normalizeFallbackLlmModel(u.claudeCliFallbackModel) ?? FALLBACK_LLM_MODEL,
    // Fallback gateway (llm-fallback.js; LLM_FALLBACK_BASE_URL + LLM_FALLBACK_API_KEY in .env):
    // with both set, claudeCliFallbackModel is the GATEWAY's model and FALLBACK_LLM_MODEL the
    // last resort. Total time for one attempt there; 10 s … 5 min, read at startup. Operator
    // only: deliberately not an update_config key.
    fallbackTimeoutMs:      fallbackTimeoutFrom(u.fallbackTimeoutMs),
    // Gateway as PRIMARY (llm-router.js): a role model "gateway/default" runs gateway → Claude CLI →
    // last resort. Read at startup, operator only (none is an update_config key):
    //   gatewayModel          the gateway's real model id; absent → the role runs on its Claude chain
    //   gatewayTimeoutMs      one attempt incl. the body, 45000 (10 s … 5 min)
    //   gatewayClaudeFallbackTimeoutMs  Claude's time for a step the gateway did not answer, 90000
    //   gatewayNoCache        true: ask for a fresh answer on every gateway request, fallback included
    //   <role>ClaudeFallbackModel  claude-cli/ id behind the gateway (screening: Opus, others: Sonnet)
    //   <role>GatewayEffort   none|minimal|low|medium|high; null or unknown → field not sent
    ...routerConfig(u),
    // Requests and answers of every model step kept in local files for offline replay
    // (prompt-capture.js). Default on; false switches it off. Operator only, no update_config key.
    promptCaptureEnabled: u.promptCaptureEnabled !== false && u.promptCaptureEnabled !== "false",
    // The environment snapshot and the candidate dossier (env-snapshot.js, candidate-dossier.js): off | shadow
    // (built and logged) | on (the models read them). Unknown = off. Operator only, no update_config key.
    contextSnapshotMode: contextMode(u.contextSnapshotMode),
    // Two parts of the screener's dossier, each off | shadow (built and logged) | on, shown only while
    // contextSnapshotMode is on: the token's facts (token-profile.js) and how the bot's own earlier decisions
    // ended (decision-outcomes.js). Unknown = off. Operator only, no update_config key.
    tokenProfileMode: modeFor("tokenProfileMode", u.tokenProfileMode),
    decisionOutcomesMode: modeFor("decisionOutcomesMode", u.decisionOutcomesMode),
    // Optional read-only research of the SCREENER before a deploy decision (deploy-research.js): off | shadow (logs what
    // it would have allowed) | on. Unknown = off. Its time in seconds, 20 … 90. Operator only, no update_config key.
    // The mode is read again before each question (readDeployResearchMode), the budget only here and in the reload.
    deployResearchMode: researchMode(u.deployResearchMode),
    deployResearchBudgetSec: researchBudgetSec(u.deployResearchBudgetSec),
  },

  // ─── Darwinian Signal Weighting ───────
  darwin: {
    enabled:        u.darwinEnabled     ?? true,
    windowDays:     u.darwinWindowDays  ?? 60,
    boostFactor:    u.darwinBoost       ?? 1.05,
    decayFactor:    u.darwinDecay       ?? 0.95,
    weightFloor:    u.darwinFloor       ?? 0.3,
    weightCeiling:  u.darwinCeiling     ?? 2.5,
    minSamples:     u.darwinMinSamples  ?? 10,
  },

  // ─── Transaction Settings ─────────────
  tx: {
    enablePriorityFees:          u.enablePriorityFees          ?? true,
    priorityFeeMultiplier:       u.priorityFeeMultiplier       ?? 1.5,
    maxPriorityFeeMicroLamports: u.maxPriorityFeeMicroLamports ?? 5_000_000,
    txMaxRetries:                u.txMaxRetries                ?? 5,
    // ── Exit-urgency priority fee (AutoLP-Orca pattern) — closes/flips matter most
    //    during congestion (rugs/crashes), exactly when a static/median fee fails to
    //    land. Pegs to the 75th percentile (vs. median for normal txs) and multiplies
    //    higher, still hard-capped. Ships ON: strictly bounded extension of the
    //    already-enabled priority-fee machinery (see getDynamicPriorityFee() in
    //    tools/dlmm.js for the worst-case-tip cap math).
    exitPriorityFeeEnabled:         u.exitPriorityFeeEnabled         ?? true,
    exitPriorityFeeMultiplier:      u.exitPriorityFeeMultiplier      ?? 1.5,
    maxExitPriorityFeeMicroLamports: u.maxExitPriorityFeeMicroLamports ?? 3_000_000,
    // ── Exit priority-fee floor + per-pool fee cache key (efficiency review S4, exit-fee-floor.js).
    //    off (default) = today exactly; shadow = one [TX_PRIORITY] line per exit send, nothing
    //    changed and no extra request; enforce = the first attempt of an exit pays
    //    max(estimate, floor) and the 30 s fee cache is keyed on the pool (lb_pair). Unknown mode
    //    → shadow. Floor 1,000–100,000 µL/CU (invalid → 10,000), never above the exit cap. Only
    //    while exitPriorityFeeEnabled is on (off: exits are priced as normal transactions).
    exitPriorityFeeFloorMode:       u.exitPriorityFeeFloorMode       ?? "off",
    exitPriorityFeeFloorMicroLamports: u.exitPriorityFeeFloorMicroLamports ?? 10_000,
    //    Log-only comparison with the provider's getPriorityFeeEstimate: one extra request per
    //    exit send while on, fire-and-forget, never used for the send. Operator only (spends RPC
    //    credits on a free plan): not an update_config key.
    exitPriorityFeeEstimateShadow:  u.exitPriorityFeeEstimateShadow  ?? false,
    // ── Re-broadcast of close transactions (efficiency review S1, tx-resend.js). Off = the
    //    web3.js send-once-and-wait call. On: sign once with a fresh blockhash and send the
    //    SAME signed bytes again every closeResendIntervalMs until confirmed or expired (one
    //    signature, so it cannot execute twice). 1100 ms because Helius' free plan allows one
    //    sendTransaction per second per key; clamped to 250–5000. Operator only: read from
    //    user-config.json at startup, deliberately NOT an update_config key (a model must
    //    not be able to change how exits are sent).
    closeResendEnabled:             u.closeResendEnabled             ?? false,
    closeResendIntervalMs:          u.closeResendIntervalMs          ?? 1100,
    // ── Price tolerance of a deposit that opens a position (deploy-slippage.js, 2026-12-21):
    //    PERCENT of price the pool's active bin may move between the build and the landing of a
    //    deploy / the close-and-reopen rebalance re-deposit (the SDK turns it into bins:
    //    ceil(pct ÷ bin step %), 5 % = 5 bins at bin step 100). Default 5; clamped to 0.5–50;
    //    invalid → 5 with one config_warn. Operator only: user-config.json, read at startup and
    //    on hot reload, deliberately NOT an update_config key (a model must not widen it).
    deploySlippagePct:              deploySlippagePctFrom(u.deploySlippagePct),
    // Close a position wider than 70 bins in ONE transaction when that simulates cleanly, instead of
    // the SDK's 70-bin transactions one after another (wide-range.js oneTxClose, 2026-12-28).
    // Operator only: user-config.json, read at startup, NOT an update_config key.
    closeWideInOneTx:               u.closeWideInOneTx               === true,
  },

  // ─── Common Token Mints ────────────────
  tokens: {
    SOL:  "So11111111111111111111111111111111111111112",
    USDC: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  },

  // ─── HiveMind ─────────────────────────
  hiveMind: {
    // Opt-in only (2026-09-25, audit 01 §3): no built-in URL/key. The hive mind is
    // active only when HIVE_MIND_URL + HIVE_MIND_API_KEY are set in .env
    // (HIVEMIND_API_KEY is the legacy env name for the key).
    url: nonEmptyString(process.env.HIVE_MIND_URL),
    apiKey: nonEmptyString(process.env.HIVE_MIND_API_KEY, process.env.HIVEMIND_API_KEY),
    agentId: u.agentId ?? null,
    pullMode: u.hiveMindPullMode ?? "auto",
  },

  api: {
    url: nonEmptyString(u.agentMeridianApiUrl, process.env.AGENT_MERIDIAN_API_URL, DEFAULT_AGENT_MERIDIAN_API_URL),
    publicApiKey: nonEmptyString(u.publicApiKey, process.env.PUBLIC_API_KEY, DEFAULT_AGENT_MERIDIAN_PUBLIC_KEY),
  },

  // ─── PnL fetcher / poller (public infra: RPC + Meteora deposits + Jupiter) ──
  pnl: {
    // PNL_RPC_URL_ALT is the preferred endpoint during a key rotation. Keep the
    // original PNL_RPC_URL available to the PnL socket failover path below.
    rpcUrl: nonEmptyString(process.env.PNL_RPC_URL_ALT, process.env.PNL_RPC_URL, u.pnlRpcUrl, u.rpcUrl, process.env.RPC_URL, "https://api.mainnet-beta.solana.com"),
    source: nonEmptyString(u.pnlSource, "rpc"), // rpc | meteora (fallback-only)
    pollIntervalSec: Number(u.pnlPollIntervalSec ?? 3),
    depositCacheTtlSec: Number(u.pnlDepositCacheTtlSec ?? 300),
    // Jupiter price feed (efficiency review C1, 2026-12-01). priceTimeoutMs: how long the
    // valuation read waits for the price request (clamped to 250 … 10000; the wallet snapshot
    // waits twice as long). priceFallbackMaxAgeSec: when the request fails, is slower than that
    // or omits them, the last good SOL and USDC prices bridge the valuation read — and the last
    // good price of any held mint bridges the wallet snapshot — for at most this long (ceiling
    // 120; 0 = never, the old behaviour: a failed request makes every position "missing_price"
    // and clears its pending exit confirmation). The market price of a pool's base token is not
    // bridged on the valuation read. Rows built on a bridged price carry price_feed_stale_sec.
    priceTimeoutMs: Number(u.pnlPriceTimeoutMs ?? 2500),
    priceFallbackMaxAgeSec: Number(u.pnlPriceFallbackMaxAgeSec ?? 60),
    // Efficiency review Q1 (screening-poller.js): whether this poller runs during a screening
    // cycle. off (default) = refused for the whole cycle, as before; shadow = the same, plus a
    // log-only [SCREEN_POLL_SHADOW] measurement of what the pause costs; enforce = runs during the
    // cycle except inside the deploy section (a transaction tool call of the screening loop, which
    // waits ≤ 60 s for a poller tick in flight and is refused past that). Absent / unknown → off.
    // Operator only: read from user-config.json at startup (restart to change), deliberately NOT
    // an update_config key (a model must not change when positions are monitored).
    screeningPollerMode: modeFor("screeningPollerMode", u.screeningPollerMode),
    // The exit rules run at all times (exit-watch.js, wallet-ops.js, 2026-12-29): enforce = the poller never
    // pauses, exits run beside it and wait only for operations that really conflict; implies the enforce
    // behaviour of screeningPollerMode. shadow = log only. Operator only, read at startup, not an update_config key.
    exitRulesAlwaysOn: modeFor("exitRulesAlwaysOn", u.exitRulesAlwaysOn),
    // Full owner/program discovery is reserved for manual-position adoption and
    // reconciliation. Fast ticks read known accounts only.
    // Background owner discovery is deliberately slower than the 3-5s PnL
    // safety poll. Confirmed Meridian mutations request an immediate scan, so
    // this interval only controls detection latency for external/manual wallet
    // changes. 30s is the fallback when the wallet WebSocket is unavailable;
    // a healthy filtered stream moves this to discoveryFallbackIntervalSec.
    discoveryIntervalSec: Number(u.pnlDiscoveryIntervalSec ?? 30),
    // When the wallet-filtered PositionV2 WebSocket subscription is healthy,
    // owner-wide discovery becomes a safety fallback rather than the primary
    // trigger. Keep a periodic reconciliation scan so a dropped subscription
    // event cannot leave state stale indefinitely.
    discoveryFallbackIntervalSec: Number(u.pnlDiscoveryFallbackIntervalSec ?? 300),
    // Manual-position adoption burst: only candidate addresses are checked at
    // this cadence after discovery/WebSocket detection; the normal owner scan
    // is never accelerated globally.
    adoptionBurstIntervalSec: Number(u.pnlAdoptionBurstIntervalSec ?? 5),
    adoptionBurstWindowSec: Number(u.pnlAdoptionBurstWindowSec ?? 120),
    // Signature invalidation is useful after claims/deposits, but does not need
    // to run at the same cadence as the price/bin PnL poll.
    // On-chain mutations invalidate the affected position immediately. The
    // periodic signature check is therefore a fallback for manual/external
    // changes and can run at a lower cadence without weakening the 5s safety
    // PnL poll.
    signatureCheckIntervalSec: Number(u.pnlSignatureCheckIntervalSec ?? 300),
    // Consecutive confirming polls required before a peak is raised or an exit fires.
    // At a 3s poll cadence, 2 ticks ≈ 3-6s — filters single-tick noise without the
    // old fixed 15s setTimeout recheck.
    confirmTicks: Number(u.pnlConfirmTicks ?? 2),
  },

  // ─── Opportunity poller (catches strong pools between screening cycles) ──
  opportunity: {
    enabled: u.opportunityPollEnabled ?? true,
    pollIntervalSec: Number(u.opportunityPollIntervalSec ?? 45),
    limit: Number(u.opportunityPollLimit ?? 10),
    // Pre-gate: only trigger the full deploy decision when the best candidate's
    // Degen Score (0..100) clears this bar — avoids running screening every 45s.
    minScore: Number(u.opportunityMinScore ?? 40),
    // A smart wallet (from the agentmeridian server) sitting on the pool LOWERS the
    // effective minScore by this much — a strong signal nudges a borderline pool through.
    smartWalletScoreBonus: Number(u.opportunitySmartWalletBonus ?? 20),
    // After the fast-path triggers a deploy decision for a pool, that same pool cannot
    // re-trigger it for this long — the 15-min screening cron still re-evaluates everything.
    // Caps LLM spend when one hot-scoring candidate is repeatedly declined (TrumpCoin
    // 2026-07-14: ~12 identical NO DEPLOY decisions/hour off the 45s poll).
    retriggerCooldownMin: Number(u.opportunityRetriggerCooldownMin ?? 30),
    // Degen Score targets (each sub-score saturates at its target). Tune to calibrate.
    // Inputs are normalized to a fixed 30m reference window, so these are timeframe-independent.
    targetVolRatio: Number(u.degenTargetVolRatio ?? 20),     // (30m) volume/active_tvl for full trading sub-score
    targetLpCount: Number(u.degenTargetLpCount ?? 40),       // (30m) unique_lps + positions_created for full LP sub-score
    targetFeeRatio: Number(u.degenTargetFeeRatio ?? 0.20),   // (30m) fee/active_tvl for full fee sub-score (tune per timeframe; fees don't normalize as cleanly as volume)
    // active_tvl ($) for full liquidity sub-score. NOT timeframe-scaled. Set near your
    // active-TVL floor (≈ minTvl) so it acts as a dust floor, not a stretch goal — the
    // screening minTvl filter already removes tiny pools.
    targetLiquidity: Number(u.degenTargetLiquidity ?? 20000),
  },

  jupiter: {
    apiKey: process.env.JUPITER_API_KEY ?? "",
  },

  // ─── Auto-Skim / profit skimmer (2026-11-25, skim-policy.js + tools/transfer.js) ──
  // Thresholds only, set by the operator's Telegram /skim on|off|set (index.js →
  // tools/transfer.js applySkimSetting); no update_config key exists for any of them.
  // The DESTINATION (PIONEX_DEPOSIT_ADDRESS), the CONFIRMATION requirement
  // (AUTO_SKIM_REQUIRE_CONFIRMATION, required unless exactly "false") and the ceilings
  // (AUTO_SKIM_MAX_PER_SKIM_SOL / AUTO_SKIM_MAX_DAILY_SOL) are .env-only.
  autoSkim: {
    enabled:                     u.autoSkim?.enabled === true,
    targetWorkingCapitalSol:     Number(u.autoSkim?.targetWorkingCapitalSol ?? 6.2529),
    minTransferAmountSol:        Number(u.autoSkim?.minTransferAmountSol ?? 0.5),
    maxPerSkimSol:               Number(u.autoSkim?.maxPerSkimSol ?? 1.0),
    minWalletReserveSol:         Number(u.autoSkim?.minWalletReserveSol ?? 0.1),
    transferIntervalMin:         Number(u.autoSkim?.transferIntervalMin ?? 60),
    maxDailyTransferSol:         Number(u.autoSkim?.maxDailyTransferSol ?? 2.0),
  },
};

// The EFFECTIVE degen-lane mode ("off" when the band is unusable), mirrored read-only into the
// management section: the grace helpers (state.js, grace-*.js, hold-take-profit.js) receive only
// that section. Enumerable, so a copy of config.management carries the value.
Object.defineProperty(config.management, "degenLaneMode", {
  enumerable: true, configurable: true,
  get: () => degenLaneConfig(config.screening).mode,
  set: () => { /* derived from config.screening — assignments are ignored */ },
});

/**
 * Compute the optimal deploy amount for a given wallet balance.
 * Scales position size with wallet growth (compounding).
 *
 * Formula: clamp(deployable × positionSizePct, floor=deployAmountSol, ceil=maxDeployAmount)
 *
 * Examples (defaults: gasReserve=0.2, positionSizePct=0.35, floor=0.5):
 *   0.8 SOL wallet → 0.6 SOL deploy  (floor)
 *   2.0 SOL wallet → 0.63 SOL deploy
 *   3.0 SOL wallet → 0.98 SOL deploy
 *   4.0 SOL wallet → 1.33 SOL deploy
 */
export function computeDeployAmount(walletSol) {
  const reserve  = config.management.gasReserve      ?? 0.05;
  const pct      = config.management.positionSizePct ?? 0.35;
  const floor    = config.management.deployAmountSol;
  const ceil     = config.risk.maxDeployAmount;
  const deployable = Math.max(0, walletSol - reserve);
  const dynamic    = deployable * pct;
  const result     = Math.min(ceil, Math.max(floor, dynamic));
  return parseFloat(result.toFixed(2));
}

// Profit skimmer (2026-11-25): set when an operator "/skim off" could not be written to
// user-config.json — memory says off, the file may still say on. While set, a reload never
// turns autoSkim.enabled back on. In memory only; cleared by a successful /skim on|off write.
let _skimOffLatch = false;
export function setSkimOffLatch(on) { _skimOffLatch = on === true; }
export function skimOffLatched() { return _skimOffLatch; }

// state.js registers its degen-grace latch here (it imports this module, not the other way round).
let _beforeReload = null;
export function setBeforeConfigReload(fn) { _beforeReload = typeof fn === "function" ? fn : null; }

/**
 * llm.deployResearchMode as user-config.json has it now, read by the screening cycle right before its question: this
 * file is not watched, so without it `off` would wait for a restart. A file that cannot be read is off.
 */
export function readDeployResearchMode() {
  try { config.llm.deployResearchMode = researchMode(readJsonIfExists(USER_CONFIG_PATH).deployResearchMode); } catch { config.llm.deployResearchMode = "off"; }
  return config.llm.deployResearchMode;
}

/**
 * Reload user-config.json and apply updated screening thresholds to the
 * in-memory config object. Called after threshold evolution so the next
 * agent cycle uses the evolved values without a restart.
 */
export function reloadScreeningThresholds(overrides = null) {
  try { _beforeReload?.(); } catch { /* state not ready — the reload goes on */ }
  try {
    const fresh = overrides || readJsonIfExists(USER_CONFIG_PATH);
    const s = config.screening;
    if (fresh.promptCaptureEnabled !== undefined) config.llm.promptCaptureEnabled = fresh.promptCaptureEnabled !== false && fresh.promptCaptureEnabled !== "false";
    if (!overrides || fresh.contextSnapshotMode !== undefined) config.llm.contextSnapshotMode = contextMode(fresh.contextSnapshotMode);
    for (const k of ["tokenProfileMode", "decisionOutcomesMode"]) if (!overrides || fresh[k] !== undefined) config.llm[k] = modeFor(k, fresh[k]);
    if (!overrides || fresh.deployResearchMode !== undefined) config.llm.deployResearchMode = researchMode(fresh.deployResearchMode);
    if (!overrides || fresh.deployResearchBudgetSec !== undefined) config.llm.deployResearchBudgetSec = researchBudgetSec(fresh.deployResearchBudgetSec);
    if (fresh.minFeeActiveTvlRatio != null) s.minFeeActiveTvlRatio = Number(fresh.minFeeActiveTvlRatio);
    if (fresh.minVolumeTvlRatio != null) s.minVolumeTvlRatio = Number(fresh.minVolumeTvlRatio);
    if (fresh.minTxPerMin      != null) s.minTxPerMin      = Number(fresh.minTxPerMin);
    if (fresh.minTokenFeesSol  != null) s.minTokenFeesSol  = fresh.minTokenFeesSol;
    if (fresh.maxTop10Pct      != null) s.maxTop10Pct      = fresh.maxTop10Pct;
    if (fresh.excludeHighSupplyConcentration !== undefined) s.excludeHighSupplyConcentration = fresh.excludeHighSupplyConcentration;
    if (fresh.minHolders     != null) s.minHolders     = fresh.minHolders;
    if (fresh.minMcap        != null) s.minMcap        = fresh.minMcap;
    if (fresh.maxMcap        != null) s.maxMcap        = fresh.maxMcap;
    if (fresh.minTvl         != null) s.minTvl         = fresh.minTvl;
    // Degen lane (tvl-lane.js): same reader as the startup load (absent / unknown mode → shadow).
    if (overrides == null || fresh.degenLaneMode !== undefined) s.degenLaneMode = degenLaneConfig(fresh, { warn: null }).configuredMode;
    if (overrides == null || fresh.sameTokenPoolPreference !== undefined) s.sameTokenPoolPreference = modeFor("sameTokenPoolPreference", fresh.sameTokenPoolPreference);
    if (overrides == null || fresh.txFloorScope !== undefined) s.txFloorScope = modeFor("txFloorScope", fresh.txFloorScope);
    if (overrides == null || fresh.runupEntryMode !== undefined) s.runupEntryMode = modeFor("runupEntryMode", fresh.runupEntryMode);
    if (overrides == null || fresh.runupEntryRangeMode !== undefined) s.runupEntryRangeMode = modeFor("runupEntryRangeMode", fresh.runupEntryRangeMode);
    if (fresh.runupEntryMinChangePct != null) s.runupEntryMinChangePct = fresh.runupEntryMinChangePct;
    if (fresh.runupEntryBinsBelow != null) s.runupEntryBinsBelow = fresh.runupEntryBinsBelow;
    if (fresh.runupEntryBinsAbove != null) s.runupEntryBinsAbove = fresh.runupEntryBinsAbove;
    if (fresh.runupEntryMaxImpactPct !== undefined) s.runupEntryMaxImpactPct = fresh.runupEntryMaxImpactPct;
    runupEntryConfig(s, config.management); // warns once about an unusable value
    if (fresh.degenMinTvlUsd != null) s.degenMinTvlUsd = fresh.degenMinTvlUsd;
    if (fresh.degenMaxPoolSharePct != null) s.degenMaxPoolSharePct = degenLaneConfig({ ...s, degenMaxPoolSharePct: fresh.degenMaxPoolSharePct }).sharePct;
    if (fresh.degenGraceMinutes != null) config.management.degenGraceMinutes = fresh.degenGraceMinutes;
    degenLaneConfig(s); // warns once when the band became unusable
    if (fresh.maxTvl         !== undefined) s.maxTvl   = fresh.maxTvl;
    if (fresh.minBinStep     != null) s.minBinStep     = fresh.minBinStep;
    if (fresh.maxBinStep     != null) s.maxBinStep     = fresh.maxBinStep;
    if (fresh.timeframe         != null) s.timeframe         = fresh.timeframe;
    if (fresh.category          != null) s.category          = fresh.category;
    if (fresh.minTokenAgeHours  !== undefined) s.minTokenAgeHours = fresh.minTokenAgeHours;
    if (fresh.maxTokenAgeHours  !== undefined) s.maxTokenAgeHours = fresh.maxTokenAgeHours;
    if (fresh.avoidPvpSymbols   !== undefined) s.avoidPvpSymbols = fresh.avoidPvpSymbols;
    if (fresh.blockPvpSymbols   !== undefined) s.blockPvpSymbols = fresh.blockPvpSymbols;
    if (fresh.allowedLaunchpads !== undefined) s.allowedLaunchpads = fresh.allowedLaunchpads;
    if (fresh.blockedLaunchpads !== undefined) s.blockedLaunchpads = fresh.blockedLaunchpads;
    if (fresh.criFilterMode     != null) s.criFilterMode     = fresh.criFilterMode;
    if (fresh.criRejectThreshold != null) s.criRejectThreshold = Number(fresh.criRejectThreshold);
    if (fresh.smartExodusAlertEnabled !== undefined) s.smartExodusAlertEnabled = fresh.smartExodusAlertEnabled;
    if (fresh.minIntelScore    != null) s.minIntelScore    = fresh.minIntelScore;
    if (fresh.topPerformersEnabled !== undefined) s.topPerformersEnabled = fresh.topPerformersEnabled;
    if (fresh.topPerformersLimit   != null) s.topPerformersLimit   = fresh.topPerformersLimit;
    if (overrides == null || fresh.topPerformersWindows !== undefined) s.topPerformersWindows = parseTopWindows(fresh.topPerformersWindows);
    if (fresh.topPerformersMinTvl  != null) s.topPerformersMinTvl  = fresh.topPerformersMinTvl;
    if (fresh.topPerformersRequireTrend !== undefined) s.topPerformersRequireTrend = fresh.topPerformersRequireTrend;
    if (fresh.topPerformerTrendTimeframe != null) s.topPerformerTrendTimeframe = fresh.topPerformerTrendTimeframe;
    if (fresh.topPerformerTrendCandles != null) s.topPerformerTrendCandles = Number(fresh.topPerformerTrendCandles);
    if (fresh.rebalanceMaxCount != null) config.management.rebalanceMaxCount = Number(fresh.rebalanceMaxCount);
    if (fresh.rebalanceBinsBelow != null) config.management.rebalanceBinsBelow = Number(fresh.rebalanceBinsBelow);
    if (fresh.rebalanceBinsAbove != null) config.management.rebalanceBinsAbove = Number(fresh.rebalanceBinsAbove);
    if (fresh.toxicConversionEnabled !== undefined) config.management.toxicConversionEnabled = fresh.toxicConversionEnabled;
    if (fresh.toxicConversionThresholdPct != null) config.management.toxicConversionThresholdPct = Number(fresh.toxicConversionThresholdPct);
    if (fresh.toxicConversionMaxAgeMinutes != null) config.management.toxicConversionMaxAgeMinutes = Number(fresh.toxicConversionMaxAgeMinutes);
    if (fresh.toxicConversionMaxFeeYieldPct != null) config.management.toxicConversionMaxFeeYieldPct = Number(fresh.toxicConversionMaxFeeYieldPct);
    if (fresh.surgeDecayExitEnabled !== undefined) config.management.surgeDecayExitEnabled = fresh.surgeDecayExitEnabled;
    if (fresh.surgeDecayThresholdPct != null) config.management.surgeDecayThresholdPct = Number(fresh.surgeDecayThresholdPct);
    if (fresh.surgeDecayMinAgeMinutes != null) config.management.surgeDecayMinAgeMinutes = Number(fresh.surgeDecayMinAgeMinutes);
    if (fresh.gasReserve != null) config.management.gasReserve = Number(fresh.gasReserve);
    if (fresh.deployAmountSol != null) config.management.deployAmountSol = Number(fresh.deployAmountSol);
    if (fresh.maxPositionsExcludeHold   !== undefined) config.risk.maxPositionsExcludeHold = fresh.maxPositionsExcludeHold;
    if (fresh.solVolatilityThresholdPct != null) s.solVolatilityThresholdPct = fresh.solVolatilityThresholdPct;
    if (fresh.tvlDrainThresholdPct != null) s.tvlDrainThresholdPct = fresh.tvlDrainThresholdPct;
    if (fresh.tvlDrainEnabled !== undefined) s.tvlDrainEnabled = fresh.tvlDrainEnabled;
    if (fresh.strategy != null) config.strategy.strategy = fresh.strategy;
    if (fresh.playstyle != null) config.strategy.playstyle = fresh.playstyle;
    if (fresh.defaultShape != null) config.strategy.defaultShape = shapeSetting("defaultShape", fresh.defaultShape);
    if (fresh.dynamicVolatilityThreshold != null) {
      config.strategy.dynamicVolatilityThreshold = Number(fresh.dynamicVolatilityThreshold);
    }
    if (fresh.targetDownsidePct !== undefined) {
      config.strategy.targetDownsidePct = fresh.targetDownsidePct === null ? null : Number(fresh.targetDownsidePct);
    }
    // Explicit null = disabled (see the management block comment); absent = untouched.
    if (fresh.adoptedProfitGraceMinutes != null) config.management.adoptedProfitGraceMinutes = Number(fresh.adoptedProfitGraceMinutes);
    if (["paused", "active"].includes(fresh.profitGraceStopLossMode)) config.management.profitGraceStopLossMode = fresh.profitGraceStopLossMode;
    // Same reader as the startup load (absent / unknown mode → shadow; invalid pct → −20 + one warning).
    {
      const gb = graceBackstopConfig(fresh);
      if (overrides == null || fresh.graceBackstopStopMode !== undefined) config.management.graceBackstopStopMode = gb.mode;
      if (overrides == null || fresh.graceBackstopStopPct !== undefined) config.management.graceBackstopStopPct = gb.pct;
    }
    // Deploy price tolerance: same reader as the startup load (absent → 5). Operator only.
    if (overrides == null || fresh.deploySlippagePct !== undefined) config.tx.deploySlippagePct = deploySlippagePctFrom(fresh.deploySlippagePct);
    if (FIRST_ENTRY_PROBATION_MODES.includes(fresh.firstEntryProbationMode)) config.management.firstEntryProbationMode = fresh.firstEntryProbationMode;
    if (fresh.firstEntryProbationPct != null && Number(fresh.firstEntryProbationPct) < 0) config.management.firstEntryProbationPct = Number(fresh.firstEntryProbationPct);
    if (fresh.firstEntryProbationMin != null) config.management.firstEntryProbationMin = firstEntryProbationConfig(fresh).min;
    if (POST_STOP_COOLDOWN_MODES.includes(fresh.postStopCooldownMode)) s.postStopCooldownMode = fresh.postStopCooldownMode;
    if (fresh.postStopCooldownHours != null) s.postStopCooldownHours = postStopCooldownConfig(fresh).hours;
    if (overrides == null || fresh.postStopCooldownCountsOperator !== undefined) s.postStopCooldownCountsOperator = postStopCooldownConfig(fresh).countOperator;
    if (FRESH_LANE_MODES.includes(fresh.freshLaneMode)) s.freshLaneMode = fresh.freshLaneMode;
    if (fresh.freshLanePollSec != null) s.freshLanePollSec = freshLaneConfig(fresh).pollSec;
    if (fresh.freshLaneTrackHours != null) s.freshLaneTrackHours = freshLaneConfig(fresh).trackHours;
    if (fresh.postCloseTrackEnabled !== undefined) config.management.postCloseTrackEnabled = postCloseTrackConfig(fresh).enabled;
    if (fresh.postCloseTrackHours != null) config.management.postCloseTrackHours = postCloseTrackConfig(fresh).hours;
    if (fresh.postCloseTrackPollSec != null) config.management.postCloseTrackPollSec = postCloseTrackConfig(fresh).pollSec;
    if (MAX_HOLD_MODES.includes(fresh.maxHoldMode)) config.management.maxHoldMode = fresh.maxHoldMode;
    if (fresh.maxHoldMinutes != null) config.management.maxHoldMinutes = nearestGridMinutes(fresh.maxHoldMinutes);
    if (MAX_HOLD_MODES.includes(fresh.maxHoldEvolveMode)) config.management.maxHoldEvolveMode = fresh.maxHoldEvolveMode;
    if (fresh.maxHoldAppliesToAdopted !== undefined) config.management.maxHoldAppliesToAdopted = fresh.maxHoldAppliesToAdopted === true;
    if (fresh.holdGiveBackAlertPp != null) config.management.holdGiveBackAlertPp = Number(fresh.holdGiveBackAlertPp);
    if (fresh.valuationPriceSource !== undefined) config.management.valuationPriceSource = fresh.valuationPriceSource === "market" ? "market" : "pool";
    if (fresh.closeAuditEnabled !== undefined) config.management.closeAuditEnabled = fresh.closeAuditEnabled !== false;
    if (fresh.netCostEstimateEnabled !== undefined) config.management.netCostEstimateEnabled = fresh.netCostEstimateEnabled !== false;
    if (fresh.marketPnlDisplayEnabled !== undefined) config.management.marketPnlDisplayEnabled = fresh.marketPnlDisplayEnabled !== false && fresh.marketPnlDisplayEnabled !== "false";
    if (fresh.netCostQuoteMinIntervalSec != null && Number.isFinite(Number(fresh.netCostQuoteMinIntervalSec))) config.management.netCostQuoteMinIntervalSec = Number(fresh.netCostQuoteMinIntervalSec);
    if (fresh.closeAuditReauditSince !== undefined) config.management.closeAuditReauditSince = normalizeReauditSince(fresh.closeAuditReauditSince);
    if (["off", "shadow", "enforce"].includes(fresh.closeAuditGroupMode)) config.management.closeAuditGroupMode = fresh.closeAuditGroupMode;
    if (fresh.closeAuditGroupSince !== undefined) config.management.closeAuditGroupSince = normalizeReauditSince(fresh.closeAuditGroupSince);
    if (["off", "shadow"].includes(fresh.adoptionPnlShadowMode)) config.management.adoptionPnlShadowMode = fresh.adoptionPnlShadowMode;
    if (["off", "shadow"].includes(fresh.holdDownsideMode)) config.management.holdDownsideMode = fresh.holdDownsideMode;
    if (["off", "shadow"].includes(fresh.graceEarlyReleaseMode)) config.management.graceEarlyReleaseMode = fresh.graceEarlyReleaseMode;
    if (fresh.graceShadowEnabled !== undefined) config.management.graceShadowEnabled = fresh.graceShadowEnabled !== false;
    if (fresh.trailStraddleShadowTrigger != null && Number.isFinite(Number(fresh.trailStraddleShadowTrigger)) && Number(fresh.trailStraddleShadowTrigger) >= 0) config.management.trailStraddleShadowTrigger = Number(fresh.trailStraddleShadowTrigger);
    if (["off", "shadow"].includes(fresh.graceLockShadowMode)) config.management.graceLockShadowMode = fresh.graceLockShadowMode;
    if (Number(fresh.graceLockShadowArmPct) > 0) config.management.graceLockShadowArmPct = Number(fresh.graceLockShadowArmPct);
    if (Number(fresh.graceLockShadowDropPct) > 0) config.management.graceLockShadowDropPct = Number(fresh.graceLockShadowDropPct);
    if (["off", "shadow"].includes(fresh.readingGuardMode)) config.management.readingGuardMode = fresh.readingGuardMode;
    if (["off", "shadow"].includes(fresh.stopConfirmShadowMode)) config.management.stopConfirmShadowMode = fresh.stopConfirmShadowMode;
    if (["off", "shadow"].includes(fresh.trailStartShadowMode)) config.management.trailStartShadowMode = fresh.trailStartShadowMode;
    // Same parser as the startup load; a key removed from the file falls back to the default
    // (shadow). A partial override (update_config of another key) leaves it alone.
    if (overrides == null || fresh.txUnindexedGuardMode !== undefined) config.management.txUnindexedGuardMode = modeFor("txUnindexedGuardMode", fresh.txUnindexedGuardMode);
    if (["off", "shadow"].includes(fresh.flowGuardShadowMode)) config.management.flowGuardShadowMode = fresh.flowGuardShadowMode;
    // Operator-only kill switch (POST /command/set-flow-guard { mode }): a stale file never re-arms after a failed "off" write.
    // Position agent: whole-file reloads only (no partial override carries its keys); a failed "off" write stays off.
    if (overrides == null) {
      for (const k of AGENT_KEYS) {
        if (k === "positionAgentMode" && agentOffLatched()) continue;
        if (fresh[k] === undefined) delete config.management[k]; else config.management[k] = fresh[k];
      }
      warnAgentSettings(config.management);
    }
    if (fresh.flowGuardMode !== undefined && !(flowGuardOffLatched() && fresh.flowGuardMode !== "off")) config.management.flowGuardMode = modeFor("flowGuardMode", fresh.flowGuardMode);
    if (fresh.holdDownsideAlertEnabled !== undefined) config.management.holdDownsideAlertEnabled = fresh.holdDownsideAlertEnabled !== false;
    if (fresh.lifecycleNotifyEnabled !== undefined) config.management.lifecycleNotifyEnabled = fresh.lifecycleNotifyEnabled !== false && fresh.lifecycleNotifyEnabled !== "false";
    if (fresh.adoptThinPoolWarnEnabled !== undefined) config.management.adoptThinPoolWarnEnabled = fresh.adoptThinPoolWarnEnabled !== false;
    if (HOLD_THIN_LIMIT_MODES.includes(fresh.holdThinPoolLimitMode)) config.management.holdThinPoolLimitMode = fresh.holdThinPoolLimitMode;
    if (fresh.holdThinPoolLimitPct != null && Number(fresh.holdThinPoolLimitPct) < 0) config.management.holdThinPoolLimitPct = Number(fresh.holdThinPoolLimitPct);
    if (Number(fresh.holdThinPoolTvlUsd) > 0) config.management.holdThinPoolTvlUsd = Number(fresh.holdThinPoolTvlUsd);
    if (fresh.holdThinPoolLimitConfirmSec != null) config.management.holdThinPoolLimitConfirmSec = holdThinLimitConfig(fresh).confirmSec;
    if (fresh.holdThinPoolAvgCostBasis !== undefined) config.management.holdThinPoolAvgCostBasis = avgCostBasisEnabled(fresh);
    // Same reader as the startup load, so a reload and a restart give the same value for the same
    // file: absent → 72, invalid → 0 (exemption off, warned once). Partial overrides leave it alone.
    if (overrides == null || fresh.holdThinPoolYoungTokenHours !== undefined) config.management.holdThinPoolYoungTokenHours = holdThinYoungTokenHours(fresh);
    if (TVL_FLOOR_EXIT_MODES.includes(fresh.tvlFloorExitMode)) config.management.tvlFloorExitMode = fresh.tvlFloorExitMode;
    if (Number(fresh.tvlFloorExitUsd) > 0) config.management.tvlFloorExitUsd = Number(fresh.tvlFloorExitUsd);
    if (fresh.tvlFloorExitMinReadings != null) config.management.tvlFloorExitMinReadings = Number(fresh.tvlFloorExitMinReadings);
    if (fresh.tvlFloorExitMinMinutes != null) config.management.tvlFloorExitMinMinutes = Number(fresh.tvlFloorExitMinMinutes);
    // Distress gate: same reader as the startup load (absent → default, invalid → default + one
    // warning). A partial override leaves the keys it does not name alone.
    {
      const d = tvlFloorDistressConfig(fresh);
      if (overrides == null || fresh.tvlFloorExitDistressMode !== undefined) config.management.tvlFloorExitDistressMode = d.mode;
      if (overrides == null || fresh.tvlFloorExitLossPct !== undefined) config.management.tvlFloorExitLossPct = d.lossPct;
      if (overrides == null || fresh.tvlFloorExitPriceDropPct !== undefined) config.management.tvlFloorExitPriceDropPct = d.priceDropPct;
      if (overrides == null || fresh.tvlFloorExitDumpTurnover !== undefined) config.management.tvlFloorExitDumpTurnover = d.dumpTurnover;
      if (overrides == null || fresh.tvlFloorExitDumpPricePct !== undefined) config.management.tvlFloorExitDumpPricePct = d.dumpPricePct;
    }
    // Liquidity gate: same reader as the startup load (absent → default, invalid → default + one warning).
    {
      const l = tvlFloorLiquidityConfig(fresh);
      if (overrides == null || fresh.tvlFloorExitLiquidityMode !== undefined) config.management.tvlFloorExitLiquidityMode = l.mode;
      if (overrides == null || fresh.tvlFloorExitLiquidityLeftPct !== undefined) config.management.tvlFloorExitLiquidityLeftPct = l.leftPct;
    }
    if (TVL_RELATIVE_STORED_MODES.includes(fresh.tvlRelativeExitMode)) config.management.tvlRelativeExitMode = fresh.tvlRelativeExitMode;
    // Same parse as the startup load: a stored value outside off | shadow | enforce (garbage included) → shadow.
    if (overrides == null || fresh.holdLimitBounceMode !== undefined) config.management.holdLimitBounceMode = HOLD_LIMIT_BOUNCE_STORED_MODES.includes(fresh.holdLimitBounceMode) ? fresh.holdLimitBounceMode : "shadow";
    // Same parse as the startup load: a stored value outside off | shadow | enforce → shadow (enforce is live since 2026-12-17).
    if (overrides == null || fresh.trailRereadShadowMode !== undefined) config.management.trailRereadShadowMode = TRAIL_REREAD_STORED_MODES.includes(fresh.trailRereadShadowMode) ? fresh.trailRereadShadowMode : "shadow";
    if (fresh.tvlRelativeExitPct != null) config.management.tvlRelativeExitPct = tvlRelativeExitConfig(fresh).pct;
    if (fresh.tvlRelativeExitMinReadings != null) config.management.tvlRelativeExitMinReadings = tvlRelativeExitConfig(fresh).minReadings;
    if (fresh.tvlRelativeExitMinMinutes != null) config.management.tvlRelativeExitMinMinutes = tvlRelativeExitConfig(fresh).minMinutes;
    if (fresh.burnMaxUsd != null) config.management.burnMaxUsd = Number(fresh.burnMaxUsd);
    if (fresh.autoSwapRateLimitExtraAttempts != null) config.management.autoSwapRateLimitExtraAttempts = Number(fresh.autoSwapRateLimitExtraAttempts);
    for (const k of ["harvestStraddleMode", "harvestStraddleTrendTimeframe", "harvestStraddleTrendCeilingMode"]) if (fresh[k] != null) config.management[k] = String(fresh[k]);
    if (fresh.harvestStraddleDecisionMode != null) config.management.harvestStraddleDecisionMode = straddleDecisionMode(fresh);
    for (const k of ["harvestStraddleDecisionTimeoutSec", "harvestStraddleLlmMinSideBins", "harvestStraddleLlmMinBins", "harvestStraddleLlmMaxBins"]) if (fresh[k] != null) config.management[k] = fresh[k];
    if (fresh.harvestStraddleShape != null) config.management.harvestStraddleShape = shapeSetting("harvestStraddleShape", fresh.harvestStraddleShape);
    for (const k of ["harvestStraddleMaxTrendNetPct", "harvestStraddleBins", "harvestStraddleRatio", "harvestStraddleTrendCandles", "harvestStraddleMinProceedsSol", "harvestStraddleMaxImpactPct", "harvestStraddleGraceMinutes", "harvestStraddleHeadroomBps"]) if (fresh[k] != null) config.management[k] = Number(fresh[k]);
    if (fresh.harvestStraddleInPlace != null) config.management.harvestStraddleInPlace = fresh.harvestStraddleInPlace !== false;
    if (fresh.outOfRangeBinsToCloseUnfilled !== undefined) {
      config.management.outOfRangeBinsToCloseUnfilled =
        fresh.outOfRangeBinsToCloseUnfilled === null ? null : Number(fresh.outOfRangeBinsToCloseUnfilled);
    }
    if (fresh.unfilledMaxPnlPct != null) config.management.unfilledMaxPnlPct = Number(fresh.unfilledMaxPnlPct);
    if (fresh.outOfRangeWaitMinutesAbove !== undefined) {
      config.management.outOfRangeWaitMinutesAbove =
        fresh.outOfRangeWaitMinutesAbove === null ? null : Number(fresh.outOfRangeWaitMinutesAbove);
    }
    if (fresh.outOfRangeWaitMinutesBelow !== undefined) {
      config.management.outOfRangeWaitMinutesBelow =
        fresh.outOfRangeWaitMinutesBelow === null ? null : Number(fresh.outOfRangeWaitMinutesBelow);
    }
    if (fresh.autoSkim && typeof fresh.autoSkim === "object") {
      // Named threshold keys only (a destination / confirmation key in the file is ignored).
      const s = fresh.autoSkim;
      // An operator "off" that could not be written to the file must not be undone by a
      // reload of that stale file (skimOffLatched; cleared by a successful /skim on|off write).
      if (s.enabled != null) {
        const next = s.enabled === true;
        if (!(next && _skimOffLatch)) config.autoSkim.enabled = next;
      }
      for (const k of ["targetWorkingCapitalSol", "minTransferAmountSol", "maxPerSkimSol", "minWalletReserveSol", "transferIntervalMin", "maxDailyTransferSol"]) {
        if (s[k] != null && Number.isFinite(Number(s[k]))) config.autoSkim[k] = Number(s[k]);
      }
    }
    const minBinsBelow = numericConfig(fresh.minBinsBelow) ?? config.strategy.minBinsBelow;
    const maxBinsBelow = numericConfig(fresh.maxBinsBelow) ?? numericConfig(fresh.binsBelow) ?? config.strategy.maxBinsBelow;
    const defaultBinsBelow = numericConfig(fresh.defaultBinsBelow) ?? numericConfig(fresh.binsBelow) ?? config.strategy.defaultBinsBelow ?? maxBinsBelow;
    if (overrides == null || fresh.wideRangeMaxBins !== undefined) config.strategy.wideRangeMaxBins = wideRangeMaxTotal(fresh.wideRangeMaxBins);
    if (overrides == null || namesWideForBig(fresh)) Object.assign(config.strategy, wideForBigSettings(overrides == null ? fresh : { ...config.strategy, ...fresh }, warnConfig));
    config.strategy.minBinsBelow = Math.min(binsBelowCap(), Math.max(MIN_SAFE_BINS_BELOW, Math.round(minBinsBelow)));
    config.strategy.maxBinsBelow = Math.min(binsBelowCap(), Math.max(config.strategy.minBinsBelow, Math.round(maxBinsBelow)));
    config.strategy.defaultBinsBelow = Math.max(
      config.strategy.minBinsBelow,
      Math.min(config.strategy.maxBinsBelow, Math.round(defaultBinsBelow)),
    );
  } catch { /* ignore */ }
  try {
    const freshGmgn = readJsonIfExists(GMGN_CONFIG_PATH);
    const g = config.gmgn;
    for (const [key, value] of Object.entries(freshGmgn)) {
      if (key in g && key !== "apiKey") g[key] = value;
    }
    if (freshGmgn.apiKey) g.apiKey = freshGmgn.apiKey;
  } catch { /* ignore */ }
}
