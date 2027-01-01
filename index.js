// Sync Node.js process timezone with the VM's local system timezone
process.env.TZ = Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Jakarta";

import { txInFlight, activitiesInFlight, waitForTxIdle, startDraining, shutdownWaitMs, isDraining } from "./tx-activity.js"; // D2: /command/health tx_in_flight + shutdown wait
import { runShutdownSequence } from "./shutdown-sequence.js"; // shutdown order: complete flush before the socket monitor stop
import { INSTANCE_LOCK_BASENAME, INSTANCE_LOCK_WAIT_MS, instanceLockMode, acquireInstanceLock, releaseInstanceLock, instanceLockNoticeDue, instanceLockLogLine, instanceLockTelegramText } from "./instance-lock.js"; // one daemon per data dir
import { lifecycleNotifyEnabled, startNoticeText, stopNoticeText, positionCounts, readGitShortCommit, sendLifecycleNotice } from "./lifecycle-notify.js"; // start / stop Telegram notices
import { createPostCloseReads, releaseManagementCycle, pollerSkipReason } from "./management-tail.js"; // Q2: the poller no longer waits for post-close maintenance
import { createQueueDrainer, queuedRunNoticeText, queuedExpiredNoticeText, QUEUED_MESSAGE_MAX_AGE_MS } from "./telegram-queue-drain.js"; // a queued Telegram message is drained whenever the bot becomes free
import { createBusyFlag, bindChildHold } from "./busy-flag.js"; // `_managementBusy` / `busy` are released only by the holder that took them
import { rescaleValuationRef, rememberBounded } from "./redeposit-basis.js"; // same-range re-deposit: valuation reference across a percent-basis switch
import { screeningPollerMode as parseScreeningPollerMode, createScreeningExclusive, createScreenPollShadow, screeningOutcomeBookkeeping, SCREENING_EXCLUSIVE_MAX_WAIT_MS, SCREENING_EXCLUSIVE_READ_IDLE_MS } from "./screening-poller.js"; // Q1: the poller during the screening cycle (screeningPollerMode, default off)
import { createPollGapTracker } from "./poll-gap.js"; // Q2: [PNL_POLL_GAP] — how long positions went unread, and why
import "./envcrypt.js";
import cron from "node-cron";
import readline from "readline";
import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";
import { agentLoop, singleCompletion } from "./agent.js";
import { log } from "./logger.js";
import http from "node:http";
import { recordError } from "./error-telemetry.js";
import { settlePendingProOpens, getMyPositions, getActiveBin, estimateExitGasCost, setPositionDiscoveryTrigger, reconcileExternallyClosedPosition, getPoolOnChainTvlUsd, exitRefPriceSolPerBase, straddleBuyPreCheck } from "./tools/dlmm.js";
import { tvlFloorExitConfig, readPoolTvlUsd, crossCheckTvlFloor, buildTvlFloorExit } from "./tvl-floor-exit.js";
import { nonSolQuotedReason } from "./close-audit.js"; // SOL-quote test on stored mints (leaf; distress gate price leg)
import { tvlFloorDistressConfig, readPoolVolumeUsd, evaluateTvlFloorDistress, distressPnlFromReading, distressRefBin, tvlFloorDistressGate, distressEvidenceText, distressHeldBackText, distressHeldBackAlertText, distressTriggerText } from "./tvl-floor-distress.js";
import { tvlRelativeExitConfig, ownValueForTvl, advanceTvlRelativeExit, crossCheckTvlRelative, applyTvlRelativeCrossCheck, noteOldReady, noteNewWouldFire, tvlRelativeReferenceLine, tvlRelativeWouldCloseLine } from "./tvl-relative-exit.js";
import { updateTvlRelativeShadow } from "./state.js";
import { tvlFloorLiquidityConfig, ownAmountsFromRows, refRetakeKind, refIdentity, retakeTvlLiquidityRef, buildTvlLiquidityRef, evaluateTvlFloorLiquidity, tvlFloorLiquidityGate, liquidityWithdrawnText, combineTvlExitEvidence, liquidityHeldBackText, liquidityHeldBackAlertText, liquidityTriggerText, TVL_LIQUIDITY_REFS_PER_CYCLE } from "./tvl-floor-liquidity.js";
import { noteTvlLiquidityRef, noteTvlLiquidityRefReplace, noteTvlFloorLiquidityReading, noteTvlFloorLiquidityHeldBack, noteTvlFloorLiquidityFired } from "./state.js";
import { runGraceReleaseShadow } from "./grace-release-shadow.js";
import { fetchPoolCandles, HARVEST_BARS, harvestCandles } from "./tools/rebalance-trend.js";
import { fetchMeteoraCandles } from "./tools/meteora-candles.js";
import { tickMarketPnlFields } from "./market-pnl.js";
import { isOperatorRecord, rangeWidthBins } from "./perf-record.js";
import { fetchEntryCostTxs, findZapPurchases, measureEntryCost, mergeEntryCost, straddleTimes, entryCostWork, exitQuoteQueue, hasRecentDeferredExitSwap, exitImpactFromQuote, halfRoundTripCostPct, exitEstimateStale, MIN_EXIT_BASE_SOL, baseSideOf, tickNetCostFields, tickPnlReadinessFields, netPnlSuffix } from "./net-cost.js";
import { holdThinLimitConfig, holdThinLimitReading, buildHoldThinLimitExit, thinPoolEntry, thinPoolAdoptionWarning, parseThinLimitExemptBody, thinLimitExemptRefusal, youngTokenStatus, youngTokenLabel } from "./hold-thin-limit.js";
import { holdOverrideActive } from "./hold-override.js";
import { dueCloseResume, buildCloseResumeExit } from "./close-resume.js";
import { handsOffActive, handsOffUntilLabel, handsOffRowSuffix, parseHandsOffBody, handsOffRefusal, heldPositionAction } from "./hands-off.js";
import { holdTakeProfitConfig, holdTakeProfitReading, advanceTpChain, advanceTpAnchor, chainForHold, buildHoldTakeProfitExit, heldBackLine, holdTakeProfitWaitingText, refusedCauseWords } from "./hold-take-profit.js";
// ── Flow guard (flow-guard.js, 2026-11-27): operator-armed per-position flow stop ──
import { flowGuardMode, parseFlowGuardBody, parseFlowGuardModeBody, flowGuardRefusal, flowGuardMintOf, flowGuardRowSuffix, flowGuardSummary, FLOW_GUARD_ARMING_FACTS } from "./flow-guard.js";
import { applyFlowGuardMode } from "./flow-guard-config.js";
import { prefetchArmedFlowGuardInputs, checkFlowGuard, runFlowGuardShadowDetached } from "./flow-guard-cycle.js";
import { noteDeployResearch, setFlowGuard, noteFlowGuardReading, noteFlowGuardMark, noteFlowGuardShadowReading } from "./state.js";
import { positionTxActivityAt, proDiscoveryReason } from "./tools/pnl.js"; // position agent: reading-proof.js; DLMM Pro
import { isProPosition, proManaged } from "./venues/dlmm-pro/venue.js";
import { proAdoptionNote } from "./venues/dlmm-pro/texts.js";
import { setProNotice } from "./venues/dlmm-pro/rows.js";
import { candleRefusals, createAgentCandles } from "./candle-cache.js";
import { assembleContext, auditRead, createDecisionMemory, createDossierCandles, flowRead, DOSSIER_SETTLE_MS, isRefusal, retryMissing, startDossier } from "./candidate-dossier.js"; // llm.contextSnapshotMode
import { contextManifest } from "./env-snapshot.js";
import { createDeployResearch, createFreshCheck, createResearchCandles, createResearchReads, researchForCycle } from "./deploy-research.js"; // llm.deployResearchMode
import { deploySlippagePctFrom } from "./deploy-slippage.js";
import { researchBlocked, researchPrompt } from "./deploy-research-config.js";
import { currentContextMode, quickContext, roleContext, straddleNow } from "./env-readers.js";
import { tokenStory } from "./token-story.js";
import { getPoolActiveBinFresh, peekPositionsResult, waitForPositionReadsIdle, isPositionCloseInFlight, positionOperationInFlight, positionReRange, positionOperation, positionOperationEndedAt, positionsCacheCurrent } from "./tools/dlmm.js";
import { getTokenFlowAsset } from "./tools/token-flow.js";
import { recordFlowReading, flushFlowReadings } from "./db/flow-reading-store.js";
// ── end flow guard imports ──
import { getSolBalance, getWalletBalances, getWalletAddress, getSwapQuote, burnAndCloseTokenAccount, evaluateBurnEligibility } from "./tools/wallet.js";
import { closeLimitOrder, inspectLimitOrder, httpStatusForCloseResult, parseCloseLimitOrderBody } from "./tools/limit-order-close.js";
import { listOpenLimitOrders } from "./limit-orders.js";
import { renderOrdersMenu, renderOrderCard, renderConfirmOrderCard, renderOrderCloseResult } from "./limit-order-menu.js";
import { getTopCandidates, degenScore, quoteTokenRejectReason, effectiveAdmitLimit, recheckSharedCandidates, setDiscoveryRateGate } from "./tools/screening.js";
import { createCandidateShare, occupancyOf } from "./candidate-share.js";
import { readSlotState, opportunityPositionMaxAgeMs } from "./opportunity-poll.js";
import { candidateBlocks, cycleEvidence, screeningGoal } from "./screener-goal.js"; // what the screener reads
import { factsOfCandidate } from "./deploy-facts.js";
import { chatRole } from "./chat-routing.js";
import { config, readDeployResearchMode, reloadScreeningThresholds, computeDeployAmount, DEFAULT_LLM_MODEL, setSkimOffLatch } from "./config.js";
import { evolveThresholds, getPerformanceSummary, getAllPerformance, recordCloseAudit, getCloseAuditQueue, getCloseAuditBackfillQueue, recordCloseAuditBackfill, markCloseAuditBackfillChecked, recordCloseAuditGroup, noteCloseAuditGroupPending, noteCloseAuditTxWindows, clearCloseAuditGroup, getCloseAuditBackfillSummary, recordPostCloseProbe, markPostCloseUnprobeable, getExitQualitySummary, applyStarvationRelaxation, recordMaxHoldCf, getMaxHoldEvolveState, exitFamilyOf, setLessonOwnerResolver, amendStraddleDecision, PERF_RECORD_CHANGED } from "./lessons.js";
import "./signal-weights.js"; // registers its doc store before initAllDocStores(); lessons.js loads it only when it recalculates
import { configKeySaves, DEPLOY_PREVIEW_BUDGET_MS, executeTool, markPreviewRefusals, previewDeploys, previewRefusedPools, registerCronRestarter, runupPendingText, settlePendingRunupEntries, sweepWalletDust, TX_TOOLS } from "./tools/executor.js";
import { evaluateSkim as evaluateSkimRaw, executeSkim, verifySkimDestinationOnChain, getSkimDestination, getEnvSkimDestination, checkSkimAddressCandidate, applySkimDestinationChange, applySkimDestinationVerified, isSkimSendInProgress, currentSkimConfig, currentTestTransferSol, resolvePendingSkims, getSkims, skimJournalState, operatorResolveSkim, applySkimSetting, primaryBalanceSlot, operatorAdoptSkim, skimJournalReport, skimThresholdReportField } from "./tools/transfer.js";
import { createSkimProposalStore, skimCommandRefusal, newOperatorWithdrawalSol, maskAddressesIn } from "./skim-policy.js";
import { createSkimFlow, skimBusyReasons, createCoalescer, operatorSetSkim, skimCommandGate, skimGateKey, skimGateLogName, isSkimCommandText, skimCommandArgs, skimSafeLogText } from "./skim-flow.js";
import { createSkimAddressChangeStore, createSkimAddressCommands, skimAddressHoldHours, SKIM_DEST_SOURCE_LABEL, skimDestinationLineText } from "./skim-destination.js";
import { randomBytes } from "node:crypto";
import { commandTokenMatches } from "./command-auth.js"; // constant-time x-meridian-token check (every /command/* handler)
import { buildSettingsDoc, fileSettingValue, parseSettingsChange, servedValueForEntry } from "./settings-command.js"; // GET / POST /command/settings (the dashboard's Settings page)
import { backupUserConfig } from "./user-config-io.js"; // a user-config.json backup before each dashboard settings change
import {
  startPolling,
  stopPolling,
  sendMessage,
  sendMessageWithButtons,
  sendHTML,
  sendHTMLWithButtons,
  editMessage,
  editMessageWithButtons,
  editHTMLWithButtons,
  deleteMessage,
  answerCallbackQuery,
  notifyOutOfRange,
  isEnabled as telegramEnabled,
  createLiveMessage,
  createTypingIndicator,
  markdownToTelegramHTML,
  escapeHTML,
  fmtDuration,
  fmtPct,
  fmtSolUsd,
  meteoraPool,
  solscanAcct,
  solscanTx,
  withLlmTook,
} from "./telegram.js";
import {
  readLastOutboundId,
  readRollingMessageId,
  recordRollingMessageId,
  clearRollingMessageId,
} from "./telegram-marker.js";
import { generateBriefing, generateBriefingData, saveDailyBriefing, getDailyBriefing } from "./briefing.js";
import { publishDashboardReport, pgNotify, setLastScreeningFunnel } from "./report.js";
import { buildScreeningFunnel, rejectFamily } from "./screening-funnel.js";
import { flushHistoryArchive } from "./db/history-archive.js";
import { decideHarvestStraddle, cashHarvestReason, straddleFailureNextStep } from "./harvest-straddle.js";
import { atMost, boundedLive, createAlwaysOnPoller, createExitDispatcher, createExitRulesShadow, createExitWatch, exitRulesMode } from "./exit-watch.js"; // exitRulesAlwaysOn: the exit rules never pause
import { CAPITAL, mintKey, walletOps } from "./wallet-ops.js";
import { createStraddleDecider, straddleDecisionHtml, harvestCandleParts } from "./straddle-decision.js"; // harvestStraddleDecisionMode (2026-12-27)
import { pastRecentres } from "./recentre-history.js";
import { parseShape } from "./bin-shape.js";
import { createPollerPositionStep, createManagementExitStep } from "./position-step.js";
// ── Position agent (plan 20, 2026-12-28) ──
import { positionAgentConfig, deferralSuffix, deferralBlocked, familyLabel, agentFamilyClass, agentRowField, reRangeRuns } from "./position-agent-gate.js";
import { createAgentHooks } from "./position-agent-hooks.js";
import { createCloseRunner } from "./close-runner.js";
import { applyPositionAgentMode, parseAgentBody } from "./position-agent-config.js";
import { agentEventHtml, agentStatusHtml, agentWhyHtml, parseAgentCommand } from "./position-agent-text.js";
import { updateAgentFields, ensureAgentSeq, endAllAgentWork, getAgentBook, saveAgentBook, agentRuleView, profitGraceRemainingMin } from "./state.js";
import { setPerformanceObserver } from "./lessons.js";
import { createPositionAgent } from "./position-agent.js";
import { gatewayAnswersFor } from "./agent.js";
import { getLastBriefingDate, setLastBriefingDate, getTrackedPosition, getTrackedPositions, setPositionInstruction, setPositionHold, releasePositionProfitGrace, stampOpenTvlLanes, updatePnlAndCheckExits, confirmPeak, registerExitSignal, getBaselineState, saveBaselineState, initState, flushState, startStatePersistVerifier, stopStatePersistVerifier, peekTrackedPosition, persistWalletAddress, getScreeningStarvation, saveScreeningStarvation, evaluateCloseEfficiency, estimateBaseTokenFraction, recordCloseEffTracking, setAdoptionEnricher, setAvgCostBasisNotifier, setCloseDroppedNotifier, dropRevokedCloseResume, attachEntryMetrics, attachAssetProfile, markPositionClosedByReconciliation, syncConfiguredManagementProfiles, evaluateHoldGiveBack, noteHoldGiveBackAlert, noteHoldCapitalReading, noteHoldRangeReading, noteUnverifiedRangeReading, noteHoldPeakReading, noteHoldPathReading, evaluateHoldDownside, evaluateAdoptionPnlShadow, noteAdoptionPnlShadow, adoptionPnlShadowLine, noteHoldDownsideShadow, clearRecentActiveBins, finalizeExit, noteStraddleGate, noteStraddleDecision, straddleDecisionBlocker, noteTvlFloorReading, noteTvlFloorCrossCheck, noteTvlFloorDistressHeldBack, noteTvlFloorDistressFired, noteHoldThinLimitReading, noteHoldThinLimitMark, noteHoldTakeProfitReading, noteHoldTakeProfitMark, noteThinPoolAdoptWarned, attachBaseTokenCreatedAt, setHoldThinLimitExempt, setPositionHandsOff, noteGraceReleaseCheck, noteGraceReleaseShadow, recordNetCostTracking, getDeferredExitSwaps, noteGraceShadowReading, noteGraceLockShadowReading, noteTrailStraddleShadowFire, noteTrailStartShadowFire, noteReadingGuardReading, noteReadingGuardClosed, noteStopConfirmReading, noteStopConfirmClosed, startHoldLimitBounceShadow, noteHoldLimitBounceReading, noteTrailRereadReading, noteTrailRereadResult, noteTrailRereadClosed, claimTrailRereadEnforce, noteTrailRereadEnforce, noteCloseResumeAttempt, noteCloseResumeFailed } from "./state.js";
import { initAllDocStores, flushAllDocStores } from "./db/doc-store.js";
import { recordTick, flushTicks, getPositionTickPath, setTickPollerCadenceMs } from "./db/tick-store.js";
import { maxHoldConfig, maxHoldCfQueue, maxHoldCfTickWindow, computeMaxHoldCf, formatMaxHoldReport, MAX_HOLD_CF_VERSION } from "./max-hold.js";
import { recordLiquidityTicks, flushLiquidityTicks, setLiquidityTickCadenceMs } from "./db/liquidity-tick-store.js";
import { latestBalanceTs, recordBalanceEntry } from "./balance-history.js";
import { isBalanceJump } from "./balance-jump.js";
import { countPositionsTowardCap, positionReadProblem } from "./position-cap.js";
import { classifyPnlJump, repeatCountsAsFresh } from "./valuation-jump.js";
import { resolveBinStep } from "./bin-step-scale.js";
import { snapshotAgeMs } from "./position-read-coordinator.js";
import { pollerSlotGate } from "./valuation-slot.js";
import { runLedgerTruth } from "./ledger-truth.js";
import { isManualOwner, ownerTag, tagPair } from "./owner-tag.js";
import { deployRefusalEntries, onDeployRefusal, restoreDeployRefusals, tokenBestScore, tokenScoreText } from "./same-token-pool.js";
import { isMintClosing } from "./mint-reservation.js";
import { runupBuySignature } from "./runup-entry.js"; // two-sided entry after a price rise
import { degenLaneConfig, graceMinutesFor } from "./tvl-lane.js";
import { showSettingsMenu as showSettingsMenuView, handleSettingsCallback, handleSettingsInput, pendingInputVerdict, settingValue, storedSettingValue, fmtValueWithUnit } from "./settings-menu.js";
import { isExitBaselinePending } from "./exit-baseline.js";
import { observeHeldPosition } from "./hold-observer.js";
import { readingGuardSnapshot } from "./reading-guard-shadow.js";
import { runTrailReread, releaseTrailReread, trailRereadConfig } from "./trail-reread-shadow.js";
import { rowMarketPct as stopConfirmMarket } from "./stop-confirm-shadow.js";
import { poolBaseFeePct } from "./pool-base-fee.js";
import { createTrailRereadEnforcer } from "./trail-reread-enforce.js"; // trailRereadShadowMode=enforce (2026-12-17)
import { holdLimitBounceConfig } from "./hold-limit-bounce-shadow.js";
import { stopAllBounceFollowers } from "./hold-limit-bounce-follower.js";
import { fmtWib } from "./wib-time.js";
import { lastScreenVerdict, noteScreenVerdict, restoreScreenVerdict, skipReportWithVerdict } from "./screen-verdict-memo.js";
import { createDeclineWriter, readDeclines } from "./decline-store.js";
import { endCycle } from "./screening-cycles.js"; // record only; registers its doc store
import { decisionFeed, recentLlmDecisions, withFallbackLabels } from "./llm-decision-feed.js"; // record only; registers its doc store
import { getOpenLimitOrderValue } from "./limit-orders.js";
import { getActiveStrategy } from "./strategy-library.js";
import { getSolPriceUsd } from "./sol-price.js";
import { formatMgmtWalletHeader } from "./mgmt-header.js";
import { formatDeployTimingAdvisory, formatDeployTimingReport, getDeployTimingGate } from "./deploy-timing.js";
import { minDeployAmountSol, timingSizeDownAmount } from "./deploy-sizing.js";
import { getCachedLpStudy, getLpStudiesForCycle, peekCachedLpStudy, lperConsensusStyle } from "./lper-signal.js";
import { screeningSkipDecision, declinedSetDecision, verdictCacheDecision, pruneVerdictCache, previewSkipDecision, rememberRefusals } from "./screening-skip.js";
import { recordPositionSnapshot, recallForPool, addPoolNote, getPoolMemory, getPoolSnapshots, getRejectedCandidates, getPoolDeploys, withPoolMemoryBatch, setOpenPositionResolver, archiveClosedPositionSnapshots, openStateForArchive } from "./pool-memory.js";
import { analyzePositionHealth, getPoolHealthConfig, formatHealthAlertLines } from "./position-alerts.js";
import { checkPositionsPvp, formatPvpAlert, listPoolsOfMint } from "./pvp.js";
import { getPoolDetail, fetchAdoptionPoolDetail, fetchPoolsAtTimeframe, isPoolNotFoundError, TIMEFRAME_MINUTES } from "./tools/screening.js";
import { isHttpDeadlineError } from "./http-deadline.js";

// Young-token exemption (2026-11-28), per process: positions a management cycle has passed
// (pool-row step, where a missing creation time is backfilled) and positions whose "creation
// time unknown" line was logged.
const _mgmtPoolRowSeen = new Set();
const _youngAgeUnknownLogged = new Set();
/** Test hook: mark a position as passed by a management cycle. */
export function _noteMgmtPoolRowSeenForTest(position) { _mgmtPoolRowSeen.add(position); }

// ── Plan #12: adoption entry-metrics enricher ────────────────────────────────
// Adopted (manual) positions were tracked with entry_* = null, so the learning
// engine (similar_past, evolution, TVL-band tables) was blind to the operator's
// cohort. Registered into state.js at boot; runs fire-and-forget after every
// adoption (poller auto-adopt, reconcile cron, /adopt). One discovery GET.
export async function captureAdoptedEntryMetrics(positionAddress, poolAddress, observedPosition = null) {
  if (!positionAddress || !poolAddress) return;
  const tf = config.screening.timeframe || "1h";
  // Review S2 (2026-12-01): fire-and-forget with no busy flag, so a long deadline (15 s) and up to
  // 3 attempts 5 s apart — a single failed read left entry_tvl null for the position's whole life
  // (thin-pool hold limit and adoption warning off for it). Never throws.
  const got = await fetchAdoptionPoolDetail({ poolAddress, timeframe: tf });
  if (!got.ok) { log("state", `[ADOPT_ENRICH] pool detail for ${poolAddress.slice(0, 8)} unavailable after ${got.attempts} attempts (${got.error}) — entry metrics left null`); return; }
  const detail = got.detail;
  if (!detail) { log("state", `[ADOPT_ENRICH] no pool detail for ${poolAddress.slice(0, 8)} — entry metrics left null`); return; }
  const tokenXMint = observedPosition?.token_x_mint || detail?.token_x?.address || null;
  const tokenYMint = observedPosition?.token_y_mint || detail?.token_y?.address || null;
  const tokenXSymbol = observedPosition?.token_x_symbol || detail?.token_x?.symbol || null;
  const tokenYSymbol = observedPosition?.token_y_symbol || detail?.token_y?.symbol || null;
  const assetPair = tokenXSymbol && tokenYSymbol ? `${tokenXSymbol}-${tokenYSymbol}` : null;
  const assetProfileChanged = attachAssetProfile(positionAddress, {
    token_x_mint: tokenXMint,
    token_y_mint: tokenYMint,
    token_x_symbol: tokenXSymbol,
    token_y_symbol: tokenYSymbol,
    token_x_decimals: observedPosition?.token_x_decimals,
    token_y_decimals: observedPosition?.token_y_decimals,
    source: "meteora_discovery",
    validated_at: new Date().toISOString(),
  }, { pairName: assetPair });
  // Base token's creation time from the same row (young-token exemption of the thin-pool hold
  // limit, 2026-11-28) — written once, before Alert A so its text can name the exemption.
  let createdWritten = false;
  try { createdWritten = attachBaseTokenCreatedAt(positionAddress, detail, "meteora_adoption"); }
  catch (e) { log("state", `[ADOPT_ENRICH] ${positionAddress.slice(0, 8)}: base token creation time not recorded (${e.message})`); }
  const written = attachEntryMetrics(positionAddress, {
    entry_mcap: detail?.token_x?.market_cap ?? detail?.base_token_market_cap,
    entry_tvl: detail?.tvl ?? detail?.active_tvl,
    entry_volume: detail?.volume,
    entry_holders: detail?.base_token_holders ?? detail?.token_x?.holders,
    fee_tvl_ratio: detail?.fee_active_tvl_ratio,
    organic_score: detail?.token_x?.organic_score,
    volatility: detail?.volatility,
    entry_price_change_pct: detail?.pool_price_change_pct,
    base_mint: detail?.token_x?.address,
  });
  // Alert A: entry TVL is known from here on — warn once when the operator's pool is thin or already under the TVL-exit minimum.
  try { warnThinPoolAdoption(positionAddress); } catch (e) { log("state", `[THIN_POOL_ADOPT] ${positionAddress.slice(0, 8)}: ${e.message}`); }
  // Fresh top-performer lane (plan 16, capture only): hand the enricher's own row to the lane's
  // operator capture — synchronous, no network call here, never throws, changes nothing.
  noteFreshLaneOperatorAdoption(positionAddress, poolAddress, detail);
  const fields = [...written, ...(createdWritten ? ["base_token_created_at"] : []), ...(assetProfileChanged ? ["asset_profile"] : [])];
  log("state", `[ADOPT_ENRICH] ${positionAddress.slice(0, 8)} (${detail?.name || poolAddress.slice(0, 8)}): filled ${fields.length ? fields.join(", ") : "nothing (already populated)"} @${tf}`);
}

// ── Fresh top-performer lane (plan 16, Phase 1 — CAPTURE ONLY) ───────────────────────────────
// Paper entries on Meteora's 2h Top Performers list + the operator's own entries in that class.
// Never sends a transaction, never calls the LLM, changes no rule; every failure stays inside
// fresh-lane-paper.js. Own timer (startCronJobs); its quotes pause while a transaction may be in flight.
let _freshLane = null;
let _freshLaneTimer = null;
let _freshLaneStore = null;
// One rate gate for the background readers of the discovery API (the lane and the post-close
// tracker): a 429 or a low x-ratelimit-remaining on either one's answer pauses both. Screening's re-read
// of the Top-Performer rows respects and feeds it too.
const _discoveryRateGate = createDiscoveryRateGate();
setDiscoveryRateGate(_discoveryRateGate);
function freshLane() {
  if (_freshLane) return _freshLane;
  _freshLane = createFreshLane({
    getConfig: () => config.screening,
    discoveryBase: "https://pool-discovery-api.datapi.meteora.ag",
    rateGate: _discoveryRateGate,
    getTokenInfo,
    readMintAccount: (mint) => callRpcMethod("getAccountInfo", [mint, { encoding: "jsonParsed", commitment: "confirmed" }]).then((r) => r?.value ?? null),
    getQuote: (args) => getSwapQuote(args),
    isBlacklisted: isTokenBlacklisted,
    isDevBlocked: isDevWalletBlocked,
    store: (_freshLaneStore = createLanePaperStore({ log })),
    log,
    // Quotes only (the discovery reads always run): skipped while anything the skimmer's restart-safety
    // check treats as in flight is running — management cycle (closes, exit swaps, straddles),
    // screening cycle (deploys), a PnL-poller tick (fast-path closes), a dashboard close, a pending
    // straddle / re-range flow, a deferred exit swap — or a skim is being sent.
    quotesPaused: () => _skimSendInFlight || skimInFlightReasons().length > 0,
    pendingFile: dataPath("fresh-lane-pending.json"),
  });
  return _freshLane;
}
function noteFreshLaneOperatorAdoption(positionAddress, poolAddress, row) {
  try {
    const tracked = getTrackedPosition(positionAddress);
    freshLane().noteOperatorAdoption({ position: positionAddress, pool: poolAddress, row, owner: ownerTag(tracked).owner });
  } catch (e) {
    log("fresh_lane", `[FRESH_LANE] operator capture skipped for ${String(positionAddress).slice(0, 8)}: ${e?.message || e}`);
  }
}
import { checkSmartWalletsOnPool, trackedLpWalletCount } from "./smart-wallets.js";
import { getTokenHolders, getTokenNarrative, getTokenInfo } from "./tools/token.js";
import { profilePart } from "./token-profile.js"; // llm.tokenProfileMode
import { outcomesPart } from "./decision-outcomes.js"; // llm.decisionOutcomesMode
import { stageSignals } from "./signal-tracker.js";
import { extractRugSignals, evaluateRugFilter, getRugFilterConfig, formatRugTrips, computeClusterRiskIndex, evaluateClusterRisk, formatClusterRisk } from "./rug-signals.js";
import { checkGmgnSmartExodus } from "./tools/gmgn.js";
import { computeDevScore } from "./dev-scoring.js";
import { bootstrapHiveMind, ensureAgentId, getHiveMindPullMode, isHiveMindEnabled, pullHiveMindLessons, pullHiveMindPresets, registerHiveMindAgent, startHiveMindBackgroundSync } from "./hivemind.js";
import { appendDecision, getRecentDecisions } from "./decision-log.js";
import { recordSolPrice, checkSolVolatility, getSolVolatilityStatus } from "./sol-volatility.js";
import { formatRpcHealth, callRpcMethod } from "./tools/rpc.js";
import { createFreshLane, startFreshLaneTimer } from "./fresh-lane-paper.js";
import { createLanePaperStore } from "./db/lane-paper-store.js";
import { createDiscoveryRateGate } from "./discovery-rate-gate.js";
import { createPostCloseTracker, startPostCloseTrackTimer } from "./post-close-track.js";
import { createPostCloseStore } from "./db/post-close-store.js";

// ── Post-close pool tracker (2026-12-06 — CAPTURE ONLY) ──────────────────────────────────────
// Every closed position's pool for postCloseTrackHours after the close, one batched discovery
// request per poll. No RPC, no Jupiter, no LLM, no transaction; no rule reads what it writes;
// every failure stays inside post-close-track.js / db/post-close-store.js. Own timer (startCronJobs).
let _postCloseTracker = null;
let _postCloseTrackTimer = null;
let _postCloseStore = null;
function postCloseTracker() {
  if (_postCloseTracker) return _postCloseTracker;
  _postCloseTracker = createPostCloseTracker({
    getConfig: () => config.management,
    getPositions: () => getTrackedPositions(false), // read only (no row is marked or mutated)
    discoveryBase: "https://pool-discovery-api.datapi.meteora.ag",
    rateGate: _discoveryRateGate,
    isDraining,
    store: (_postCloseStore = createPostCloseStore({ log })),
    // The position's last poller bin at or before the close (price_ticks; pg only, null under json),
    // read by the store with a 5 s query_timeout.
    readExitBin: (position, closedAtMs, opts) => _postCloseStore?.readExitBin(position, closedAtMs, opts) ?? null,
    log,
  });
  return _postCloseTracker;
}
import { isBlacklisted as isTokenBlacklisted } from "./token-blacklist.js";
import { isDevBlocked as isDevWalletBlocked } from "./dev-blocklist.js";
import { monitorEventLoopDelay } from "perf_hooks";
import { startSocketMonitor, stopSocketMonitor, requestSocketSync, setPositionDiscoverySignalSink, notePollerActiveBin } from "./tools/socket-monitor.js";
import { getPnlConnectionWithFailover, isPositionAccountLive, hasPendingPositionHints, readPositionValuationIsolated, peekDepositRecordForReread } from "./tools/pnl.js";
import { formatLlmStatusLine, formatLlmStatusReport } from "./llm-status.js";
import { createLlmTiming, llmTookText } from "./llm-timing.js"; // one timer per message

import { REPO_ROOT, repoPath, dataPath } from "./repo-root.js";
import { modeFor } from "./rule-mode.js";
import { postStopVerdict } from "./post-stop-cooldown.js";

// ─── Heartbeat for Watchdog ─────────────────────────────────────
const _eld = monitorEventLoopDelay({ resolution: 20 });
_eld.enable();
const HEARTBEAT_FILE = repoPath(".heartbeat");
// Written first, then renamed over .heartbeat (same directory, so the rename is atomic): a plain
// writeFileSync truncates before it writes, and the watchdog read the empty file as stale and
// restarted a healthy bot (2026-08-27, 10-20, 11-22, 11-30). The bot is the only writer.
const HEARTBEAT_TMP_FILE = repoPath(".heartbeat.tmp");

function writeHeartbeat(cycle) {
  try {
    const data = JSON.stringify({
      timestamp: Date.now(),
      cycle,
      pid: process.pid,
      uptime_s: Math.round(process.uptime()),
      heap_mb: Math.round(process.memoryUsage().heapUsed / 1024 / 1024),
      event_loop_lag_ms: Math.round(_eld.mean / 1e6 * 100) / 100,
    });
    fs.writeFileSync(HEARTBEAT_TMP_FILE, data);
    fs.renameSync(HEARTBEAT_TMP_FILE, HEARTBEAT_FILE);
  } catch { /* non-blocking — watchdog is best-effort */ }
}

const entrypointPath = process.env.pm_exec_path || process.argv[1];
const indexPath = fileURLToPath(import.meta.url);
const isMain = process.env.pm_id != null
  || (entrypointPath ? path.resolve(entrypointPath) === indexPath : false);

// Single-instance lock (instance-lock.js): the file, and whether THIS process holds it (set only
// by the main block below; released in shutdown's exit step if it still names this pid).
const INSTANCE_LOCK_FILE = dataPath(INSTANCE_LOCK_BASENAME);
let _instanceLockHeld = false;

if (isMain) {
  log("startup", "DLMM LP Agent starting...");
  log("startup", `Repo: ${REPO_ROOT} | cwd: ${process.cwd()}${process.env.pm_id ? ` | PM2 id: ${process.env.pm_id}` : ""}`);
  // One daemon per data directory — checked before any state is initialised. Every doubt starts
  // (fail open); only mode enforce can refuse, after waiting for the other process to exit.
  {
    const lockMode = instanceLockMode(config.management.singleInstanceLockMode);
    const fmtLockTime = (t) => fmtWib(t, "datetime") || String(t);
    const lock = await acquireInstanceLock({
      mode: lockMode, file: INSTANCE_LOCK_FILE, selfPid: process.pid, selfScript: indexPath,
      startedAt: new Date(Date.now() - Math.round(process.uptime() * 1000)).toISOString(),
      onWaitStart: (c) => log("startup_warn", instanceLockLogLine("waiting", c, { mode: lockMode, waitMs: INSTANCE_LOCK_WAIT_MS, fmtTime: fmtLockTime })),
    });
    _instanceLockHeld = lock.held;
    for (const note of lock.notes) log("startup", note);
    if (lock.conflict) {
      log(lock.outcome === "waited" ? "startup" : "startup_warn", instanceLockLogLine(lock.outcome, lock.conflict, { mode: lockMode, waitedMs: lock.waited_ms, fmtTime: fmtLockTime }));
      const notice = instanceLockTelegramText(lock.outcome, lock.conflict, { mode: lockMode, selfPid: process.pid, fmtTime: fmtLockTime, escape: escapeHTML });
      if (notice && instanceLockNoticeDue(INSTANCE_LOCK_FILE)) {
        const sent = sendHTML(notice).catch(() => {}); // fire-and-forget
        // A refused start exits right away: give the one line up to 3 s to leave first.
        if (!lock.proceed) await Promise.race([sent, new Promise((r) => setTimeout(r, 3000))]);
      }
    }
    if (!lock.proceed) {
      // No state was initialised and nothing is running: a plain exit, not the shutdown sequence.
      process.exit(1);
    }
  }
  if (path.resolve(process.cwd()) !== path.resolve(REPO_ROOT)) {
    log("startup_warn", `process.cwd() differs from repo root — use "npm run pm2:start" (not "pm2 start index.js" from another directory)`);
  }
  log("startup", `Mode: ${process.env.DRY_RUN === "true" ? "DRY RUN" : "LIVE"}`);
  log("startup", `Model: ${process.env.LLM_MODEL || DEFAULT_LLM_MODEL}`);
  // Initialise the persistence cache before any state accessor runs. Required
  // for the pg backend (Postgres can't be read synchronously); harmless for json.
  await initState();
  // P2: the agent's verification pass (pg only, unref'd 60 s timer): persists a changed row the
  // fast path skipped and re-asserts every state_meta key, whether or not anything saves.
  startStatePersistVerifier();
  await initAllDocStores();
  decisionFeed.seed(getTrackedPositions(false), getAllPerformance());
  // pool-memory keeps a closed position's snapshots only until they are in history_archive
  // (efficiency review P1 step 2; inert unless poolMemoryArchiveClosedSnapshots is on). A
  // position the state does not know, or one closed less than 30 min ago (it may be a wrong
  // close that the next reconciliation resurrects), is "unknown" and its snapshots stay. The
  // backlog sweep runs once, two minutes after start, off the boot path; later closes archive
  // themselves 31 min after the close.
  setOpenPositionResolver((address) => openStateForArchive(peekTrackedPosition(address))); // read-only: no persistence mark
  const closedSnapshotSweep = setTimeout(() => {
    archiveClosedPositionSnapshots().then((r) => {
      if (r.skipped) return;
      log("pool-memory", `[POOL_MEMORY] closed-snapshot sweep: archived ${r.archived} snapshot(s) from ${r.pools} pool(s), ${r.failed} pool(s) failed (kept), ${r.kept_unknown} row(s) kept for positions of unknown or recently closed state`);
    });
  }, 120_000);
  if (typeof closedSnapshotSweep?.unref === "function") closedSnapshotSweep.unref();
  // One-time relabel of pre-2026-08-21 adoptions recorded with the old "spot"
  // default (see normalizeAdoptedStrategies in state.js). Idempotent.
  try {
    const { normalizeAdoptedStrategies } = await import("./state.js");
    const n = normalizeAdoptedStrategies();
    if (n) log("startup", `Normalized ${n} adopted position(s) strategy spot → manual`);
  } catch (e) {
    log("startup_warn", `adopted-strategy normalization failed (non-fatal): ${e.message}`);
  }
  try {
    const n = syncConfiguredManagementProfiles();
    if (n) log("startup", `Applied ${n} pool-scoped range-harvest profile update(s)`);
  } catch (e) {
    log("startup_warn", `range-harvest profile sync failed (non-fatal): ${e.message}`);
  }
  // Publish the wallet address to state_meta so read-only consumers (dashboard)
  // resolve it from the DB instead of the stale monitor-status.json file.
  await persistWalletAddress(getWalletAddress());
  log("startup", `Persistence backend: ${(process.env.PERSIST_BACKEND || "json").toLowerCase()}`);
  ensureAgentId();
  bootstrapHiveMind().catch((error) => log("hivemind_warn", `Bootstrap failed: ${error.message}`));
  startHiveMindBackgroundSync();
}

const DEPLOY = config.management.deployAmountSol;

// Per-position last VALUATION seen by the exit evaluators (audit 01 §8, 2026-09-25).
// 82% of consecutive 5 s poller ticks repeat the previous PnL reading (the valuation
// refreshes ~every 15 s), so "N consecutive ticks" was mostly one valuation seen N
// times: a single spurious reading confirmed peaks and exit signals on its own
// (GO-SOL closed on a one-valuation +1.01% blip; a +223% blip fired take-profit).
// Confirmation now only advances on a DISTINCT valuation, and a PnL jump larger than
// pnlJumpSuspectPp between two valuations is treated as suspect:
//   up   — always (fake peaks); held PNL_JUMP_HOLD_UP_MS so a real pump on a two-sided
//          position still reaches the profit rules.
//   down — while the active bin did NOT fall, or (bin step known, 2026-12-10) when the
//          drop exceeds what the bin fall explains by more than pnlJumpSuspectPp
//          (valuation-jump.js; TWO-SOL 2026-12-09: −2.75 % → −38.04 % at a 2-bin fall was
//          trusted). Exception: while the reference is a level reached by an "up" jump that
//          was accepted only because it persisted (an unindexed top-up read as profit, within
//          PNL_JUMP_HOLD_DOWN_MS of the acceptance and still within the cap of that level),
//          the drop back is judged by the old "bin did not fall" test — otherwise the real
//          reading after such a fake high would stay suspect for 30 min with every exit rule
//          paused (30-day replay: 19 more such 30-min episodes without this exception, 2 with).
//          For a token/SOL LP the SOL value
//          cannot drop while the price rises, so that reading is an unindexed capital
//          flow, not a loss (tOpenAI-SOL 2026-09-29: +1.61% → −49.20% with the bin
//          rising 376 → 384 fired the stop loss). A real crash moves the bin down and
//          is accepted at once. Held PNL_JUMP_HOLD_DOWN_MS.
// While suspect, the reference stays the last TRUSTED valuation — the next reading
// is compared with it, not with the suspect one (which would launder the jump).
const PNL_JUMP_HOLD_UP_MS = 60_000;
const PNL_JUMP_HOLD_DOWN_MS = 30 * 60_000;
const _lastValuation = new Map(); // position -> { key, pnl, bin, suspect, dir, since }
const _basisSwitchRefSeen = new Map(); // position -> pct_basis_switch.at already acted on (bounded, rememberBounded)
const _pnlJumpLevel = new Map(); // position -> { at, pnl } of an "up" jump accepted by persistence (see above)
function assessValuation(p, now = Date.now()) {
  // A capital change awaits its re-base (capital-rebase.js, 2026-10-17): the last valuation is on
  // the old capital, so the first one on the new capital starts a new reference instead of being
  // judged a one-valuation jump against it (a top-up that halves the percent while the bin does
  // not fall would otherwise read as a suspect "down" jump and pause the rules for up to 30 min).
  const trackedForRef = getTrackedPosition(p.position);
  if (trackedForRef?.capital_rebase_pending) _lastValuation.delete(p.position);
  // A percent-basis switch from a counted same-range re-deposit (redeposit-basis.js; state.js
  // noteRedepositReading stamps pct_basis_switch { at, from_sol, to_sol }): the reference is the
  // same SOL PnL on the other base, so it is RESCALED by from / to, once per stamp — a suspect
  // window keeps its trusted reading and start (rescaleValuationRef; unknown factor → new reference).
  const basisSwitch = trackedForRef?.pct_basis_switch;
  if (basisSwitch?.at && _basisSwitchRefSeen.get(p.position) !== basisSwitch.at) {
    rememberBounded(_basisSwitchRefSeen, p.position, basisSwitch.at);
    const ref = _lastValuation.get(p.position);
    if (ref) {
      const scaled = rescaleValuationRef(ref, basisSwitch.from_sol, basisSwitch.to_sol);
      if (scaled) _lastValuation.set(p.position, scaled); else _lastValuation.delete(p.position);
    }
    const lvl = _pnlJumpLevel.get(p.position);
    if (lvl) {
      const scaledLvl = rescaleValuationRef(lvl, basisSwitch.from_sol, basisSwitch.to_sol);
      if (scaledLvl) _pnlJumpLevel.set(p.position, { at: lvl.at, pnl: scaledLvl.pnl }); else _pnlJumpLevel.delete(p.position);
    }
  }
  const key = `${p.pnl_pct}|${p.active_bin}|${p.total_value_usd ?? ""}`;
  const last = _lastValuation.get(p.position);
  if (!last) _pnlJumpLevel.delete(p.position);
  if (last && last.key === key) {
    if (last.suspect) p.pnl_pct_suspicious = true;
    // A trusted reading that has stood unchanged past the refresh cycle counts again
    // (valuation-jump.js repeatCountsAsFresh) — a quiet pool repeats the same valuation.
    const reconfirmMs = Number(config.management?.valuationReconfirmSec ?? 30) * 1000;
    if (!last.suspect && repeatCountsAsFresh({ lastFreshAt: last.freshAt, now, reconfirmMs })) {
      last.freshAt = now;
      return { fresh: true, suspect: false, reconfirmed: true };
    }
    return { fresh: false, suspect: !!last.suspect };
  }
  const pnl = Number(p.pnl_pct);
  const bin = p.active_bin != null ? Number(p.active_bin) : NaN;
  const cap = Number(config.management?.pnlJumpSuspectPp ?? 15);
  let dir = null;
  let jump = 0;
  if (last && Number.isFinite(last.pnl) && Number.isFinite(pnl)) {
    jump = pnl - last.pnl;
    dir = classifyPnlJump({
      lastPnl: last.pnl, lastBin: last.bin, pnl, bin, capPp: cap,
      riseOnFallPp: config.management?.pnlRiseOnFallPp ?? 2, riseOnFallBins: config.management?.pnlRiseOnFallBins ?? 3,
      // A drop the bin fall cannot explain is suspect too (2026-12-10, TWO-SOL phantom −38 %) —
      // not while the reference is a persistence-accepted jump level (null = the old test).
      binStep: jumpLevelActive(_pnlJumpLevel.get(p.position), now) ? null : resolveBinStep(p.bin_step, trackedForRef?.bin_step),
    });
  }
  if (dir) {
    const since = last.suspect && last.dir === dir ? last.since : now;
    const holdMs = dir === "up" ? PNL_JUMP_HOLD_UP_MS : PNL_JUMP_HOLD_DOWN_MS;
    if (now - since < holdMs) {
      if (!(last.suspect && last.dir === dir)) {
        log("pnl_jump", `[PNL_JUMP] ${p.pair}: ${jump >= 0 ? "+" : ""}${jump.toFixed(2)}pp in one valuation (${last.pnl.toFixed(2)}% → ${pnl.toFixed(2)}%${dir === "down" ? `, active bin ${last.bin} → ${bin}: ${Number.isFinite(bin) && bin < last.bin ? `price fell ${last.bin - bin} bin(s), far less than the drop` : "price not falling"}` : (Number.isFinite(bin) && Number.isFinite(last.bin) && bin < last.bin ? `, active bin ${last.bin} → ${bin}: price falling` : "")}) — treating as suspect, exit rules and peak confirmation skipped for up to ${Math.round(holdMs / 60_000)}m unless it reverts`);
      }
      _lastValuation.set(p.position, { key, pnl: last.pnl, bin: last.bin, suspect: true, dir, since, freshAt: now, trustedAt: last.trustedAt ?? (last.suspect ? null : last.freshAt) });
      p.pnl_pct_suspicious = true;
      return { fresh: true, suspect: true };
    }
    log("pnl_jump", `[PNL_JUMP] ${p.pair}: ${pnl.toFixed(2)}% persisted ${Math.round((now - since) / 60_000)}m — accepting it as the new level`);
    if (dir === "up") _pnlJumpLevel.set(p.position, { at: now, pnl }); else _pnlJumpLevel.delete(p.position);
  } else {
    // a trusted reading keeps the jump level only while it is still at that level
    const lvl = _pnlJumpLevel.get(p.position);
    if (lvl && !(jumpLevelActive(lvl, now) && Number.isFinite(pnl) && pnl >= lvl.pnl - cap)) _pnlJumpLevel.delete(p.position);
  }
  _lastValuation.set(p.position, { key, pnl, bin, suspect: false, freshAt: now });
  return { fresh: true, suspect: false };
}

function jumpLevelActive(lvl, now) {
  return !!lvl && Number.isFinite(lvl.at) && now - lvl.at < PNL_JUMP_HOLD_DOWN_MS;
}

/**
 * The last TRUSTED valuation of a position (pnl + active bin + when it was last seen trusted), or
 * null. A trusted entry was last seen at `freshAt`; a suspect one keeps the trusted pnl / bin and
 * carries the trusted reading's time as `trustedAt` (see above). Read by the hold branch to seed
 * its held-reading guard on the first held reading (hold-observer.js, 2026-11-26).
 */
function peekTrustedValuation(positionAddress) {
  const v = _lastValuation.get(positionAddress);
  const at = v ? (v.suspect ? v.trustedAt : v.freshAt) : null;
  if (!v || !Number.isFinite(Number(v.pnl)) || at == null || !Number.isFinite(Number(at))) return null;
  return { pnl: Number(v.pnl), bin: Number.isFinite(Number(v.bin)) ? Number(v.bin) : null, at: Number(at) };
}

/**
 * Grace counterfactual, LOG ONLY (grace-shadow.js, 2026-10-19): feed the reading confirmPeak just
 * saw (same stream, same confirmTicks) into the no-grace trailing simulation. Never throws.
 * Called right AFTER the exit evaluator since 2026-11-26: on the tick the evaluator reconciles an
 * operator top-up it marks `capital_rebase_pending`, and the state functions then feed nothing
 * until the re-base settles (the reconcile itself resets both shadows' peaks).
 */
function feedGraceShadow(p, confirmTicks) {
  try {
    noteGraceShadowReading(p.position, p.pnl_pct, { confirmTicks }, config.management);
  } catch (e) {
    log("cron_warn", `[GRACE_SHADOW] ${p.pair}: ${e.message}`);
  }
  // Grace profit lock, LOG ONLY (grace-lock-shadow.js, 2026-11-24): same reading + its active bin
  // (distinct = pnl or bin changed); its own mode key, independent of graceShadowEnabled.
  try {
    noteGraceLockShadowReading(p.position, p.pnl_pct, { activeBin: p.active_bin }, config.management);
  } catch (e) {
    log("cron_warn", `[GRACE_LOCK_SHADOW] ${p.pair}: ${e.message}`);
  }
}

/**
 * Reading guard on non-held positions, LOG ONLY (reading-guard-shadow.js, 2026-11-25): the two
 * halves around the live path, shared by the poller and the management cycle. `readingGuardBefore`
 * runs right after assessValuation (before confirmPeak) and snapshots the peak / capital fields;
 * `readingGuardAfter` runs once the exit decision for the reading is known and records an episode
 * when the PnL move is more than 5 pp beyond what the bin move explains. Neither touches a live
 * field; mode off → the snapshot is null and nothing is tracked. Never throw.
 */
function readingGuardBefore(p) {
  try {
    return readingGuardSnapshot(getTrackedPosition(p.position), config.management);
  } catch {
    return null;
  }
}
function readingGuardAfter(p, before, valuation, { exit = null, registration = null, source }) {
  if (!before) return;
  try {
    noteReadingGuardReading(p.position, p, { before, suspect: valuation?.suspect === true, exit, registration, source }, config.management);
  } catch (e) {
    log("cron_warn", `[READING_GUARD_SHADOW] ${p.pair}: ${e.message}`);
  }
}

/**
 * Trailing re-read confirmation (trail-reread-shadow.js, 2026-12-01, efficiency E4;
 * docs/experiments/trailing-reread-confirm.md). Called once the live path has acted on a reading
 * (poller: right after registerExitSignal; management cycle: after the evaluator; both: on a
 * not-ready reading, which clears the live streak). Opens an episode at a trailing TP's first
 * breach and closes it from what the live rule then did. At the start it fires ONE isolated
 * re-read (tools/pnl.js readPositionValuationIsolated), detached: never awaited here. It is a plain
 * pooled read (no minContextSlot, no endpoint steering). Mode shadow: its result reaches only the
 * episode. Mode enforce (2026-12-17): an agreeing re-read closes the position through the poller's
 * close path (trail-reread-enforce.js; the breach tick's row and exit are remembered here). Never throws.
 */
function trailRereadAfter(p, { exit = null, registration = null, valuation = null, source, notReady = false, readSlots = null }) {
  try {
    const tracked = peekTrackedPosition(p.position);
    const obs = notReady ? { kind: "not_ready", source, pair: p.pair } : {
      kind: "reading", source, pair: p.pair,
      fresh: valuation?.fresh === true,
      suspect: valuation?.suspect === true || p.pnl_pct_suspicious === true,
      ready: p.pnl_management_ready !== false,
      // The first reading's slot: the poller read's C4 facts (non-enumerable on the result), passed
      // down by the caller — never read from or written to the row.
      pnl: p.pnl_pct, activeBin: p.active_bin, readSlot: readSlots?.slot ?? null, readSlotMax: readSlots?.slotMax ?? null, readEndpoint: readSlots?.endpoint ?? null,
      capitalSol: tracked?.amount_sol ?? null, capitalRebasePending: !!tracked?.capital_rebase_pending, peakPct: tracked?.peak_pnl_pct ?? null,
      exit: exit ? { action: exit.action ?? null, threshold_pnl_pct: exit.threshold_pnl_pct ?? null, peak_pnl_pct: exit.peak_pnl_pct ?? null } : null,
      registration: registration ? { fire: registration.fire === true, count: registration.count ?? 0, action: registration.action ?? null, stale: registration.stale === true } : null,
      gate: { draining: isDraining(), closeInFlight: (_alwaysOn ? isPositionCloseInFlight(p.position) : _commandCloseInFlight === true) || tracked?.closed === true },
    };
    const r = noteTrailRereadReading(p.position, obs, config.management);
    if (r?.launch) {
      _trailRereadEnforcer.noteBreach(p.position, r.launch.first_at, { p, exit, registration }); // memory only
      launchTrailReread(p.position, p.pool, r.launch);
    }
  } catch (e) {
    log("cron_warn", `[TRAIL_REREAD_SHADOW] ${p.pair}: ${e.message}`);
  }
}

/**
 * Stop confirmed on the next reading, LOG ONLY (stop-confirm-shadow.js, 2026-12-30): sees every reading the
 * trailing re-read capture sees, after the live path acted on it (afterLivePath below). Never throws.
 */
function stopConfirmAfter(p, { exit = null, registration = null, valuation = null, source, notReady = false }) {
  try {
    const pnl = p.effective_pnl_pct ?? p.pnl_pct; // the figure the stop loss reads
    noteStopConfirmReading(p.position, p, {
      source, ready: !notReady && p.pnl_management_ready !== false,
      trusted: valuation?.suspect !== true && p.pnl_pct_suspicious !== true,
      fresh: valuation?.fresh === true,
      pnl: pnl == null || !Number.isFinite(Number(pnl)) ? null : Number(pnl),
      bin: p.active_bin ?? null, binStep: p.bin_step ?? peekTrackedPosition(p.position)?.bin_step ?? null, market: stopConfirmMarket(p),
      confirmTicks: Math.max(1, Number(config.pnl.confirmTicks ?? 2)), // the poller's own
      exit: exit ? { family: exit.family ?? null, latched: exit.agent_latched === true } : null,
      registration, baseFeePct: poolBaseFeePct(p.pool),
    }, config.management);
  } catch (e) {
    log("cron_warn", `[STOP_CONFIRM_SHADOW] ${p.pair}: ${e.message}`);
  }
}
/** The log-only captures that run once the live path has acted on a non-held reading. */
function afterLivePath(p, o) {
  trailRereadAfter(p, o);
  stopConfirmAfter(p, o);
}

/**
 * Trailing re-read ENFORCE wiring (trail-reread-enforce.js, 2026-12-17). The process-flag side
 * (`_trailRereadRuntime`: the bounded-wait test, the process blockers and the exclusive runner
 * that takes the management flag + the poller tick flags) is registered by startCronJobs, whose
 * closure owns the poller's flags, and dropped by stopCronJobs — with the jobs stopped the enforce
 * path never closes anything.
 */
let _trailRereadRuntime = null;
const _trailRereadEnforcer = createTrailRereadEnforcer({
  mode: () => trailRereadConfig(config.management).mode,
  waitBlocker: () => _trailRereadRuntime?.waitBlocker() ?? null,
  processBlocker: (addr, opts) => (_trailRereadRuntime ? _trailRereadRuntime.processBlocker(addr, opts) : "the PnL poller is stopped"),
  runExclusive: (check, work) => (_trailRereadRuntime ? _trailRereadRuntime.runExclusive(check, work) : Promise.resolve({ ran: false, reason: "the PnL poller is stopped" })),
  claimState: (addr, opts) => claimTrailRereadEnforce(addr, { ...opts, mgmtConfig: config.management }),
  applyExitGates: (p, exit) => applyExitGates(p, exit),
  buildExitAction: (p, exit, extra) => buildExitAction(p, exit, extra),
  executeManagementActions: (positions, map) => executeManagementActions(positions, map, {}),
  agentGate: (p, exit, ctx) => _agentHooks.onConfirmed(p, exit, { startedAt: ctx.startedAt }),
  isClosed: (addr) => peekTrackedPosition(addr)?.closed === true,
  clearPriceHistory: (addr) => clearPriceHistory(addr),
  noteEnforce: (addr, firstAt, fields) => noteTrailRereadEnforce(addr, firstAt, fields),
  log,
});
export { _trailRereadEnforcer as _trailRereadEnforcerForTest };

/**
 * Harvest straddle decision by the model (straddle-decision.js, 2026-12-27). `_straddleDecisionRuntime`
 * is registered by startCronJobs and dropped by stopCronJobs like the runtime above: with the jobs
 * stopped nothing is asked and the trend rule decides.
 */
let _straddleDecisionRuntime = null;
const _straddleDecider = createStraddleDecider({
  mgmt: () => config.management,
  running: () => _straddleDecisionRuntime != null,
  isDraining,
  getTracked: (addr) => peekTrackedPosition(addr),
  ruleDecide: ({ p, tracked, log: to, candles = null }) => decideHarvestStraddle({ p, tracked, cfg: config.management, log: to, recordGate: noteStraddleGate, candles }),
  harvestCandles: ({ p, timeoutMs }) => harvestCandles(p.pool, { timeoutMs, retry: true }),
  closing: (addr) => {
    if (isPositionCloseInFlight(addr)) return "a close of this position is already in flight";
    const retry = _closeRetryState.get(addr);
    return retry && Date.now() < retry.retryAt ? "a failed close of this position is backing off" : null;
  },
  gather: (o) => gatherStraddleContext(o),
  // Gateway reasoning off for this question (2026-12-29 replay, scripts/harness): with it 23 of 45 answers
  // missed the time limit, some never finished; without it all 45 took under 1 s, with matching decisions.
  ask: ({ system, user, timeoutMs }) => withTook((llmTiming) => withFallbackLabels((onFailed) => singleCompletion({ onFailed, llmTiming, role: "MANAGER", model: config.llm.managementModel, system, user, timeoutMs, label: "straddle_decision", effort: "none", snapshot: quickContext()?.id }))),
  stateBlocker: (addr, asked, row) => straddleDecisionBlocker(addr, asked, row, config.management),
  processBlocker: (addr, opts) => (_straddleDecisionRuntime ? _straddleDecisionRuntime.processBlocker(addr, opts) : "the PnL poller is stopped"),
  runExclusive: (check, work) => (_straddleDecisionRuntime ? _straddleDecisionRuntime.runExclusive(check, work) : Promise.resolve({ ran: false, reason: "the PnL poller is stopped" })),
  readRow: async (addr) => (await getMyPositions({ force: true, silent: true }))?.positions?.find((p) => p.position === addr) ?? null,
  execute: async (row, action, opts) => {
    try {
      return await executeManagementActions([row], new Map([[row.position, action]]), opts);
    } catch (e) {
      log("cron_error", `Straddle decision: the action failed: ${e.message}`);
      return `failed: ${e.message}`;
    } finally {
      clearPriceHistory(row.position); // as after a poller-fired exit
    }
  },
  isClosed: (addr) => peekTrackedPosition(addr)?.closed === true,
  note: (addr, entry) => {
    noteStraddleDecision(addr, entry);
    if (peekTrackedPosition(addr)?.closed) amendStraddleDecision(addr, entry); // the record may be written already
    decisionFeed.noteStraddle(addr, entry);
  },
  notify: (entry, row, took) => { sendHTML(straddleDecisionHtml(entry, tagPair(`<code>${escapeHTML(row.pair)}</code>`, ownerOf(row)), escapeHTML, took)).catch(() => {}); },
  log,
});
export { _straddleDecider as _straddleDeciderForTest };

/**
 * Position agent (plan 20). The hooks read, the runner acts; both do nothing while positionAgentMode is off or no
 * agent core is installed. `_agentRuntime` (the exclusive section) belongs to startCronJobs like the ones above.
 */
const _agentBootId = randomBytes(4).toString("hex"); // a window of an earlier process is not this one's
const _exitRules = exitRulesMode(config.pnl); // exitRulesAlwaysOn: off | shadow | enforce, for the life of the process
let _agentRuntime = null;
let _agentModeSeen = "off";
// Run-up entries whose purchase is not settled yet (runup-pending.js); a tree without that file has none.
let _entryPending = () => false;
import("./runup-pending.js").then((m) => { if (typeof m.hasPendingMint === "function") _entryPending = m.hasPendingMint; }, () => {});
/** Why the position agent stays off a position altogether (no question, window or close), or null. */
function agentUnsettled(row) {
  if (row.close_in_progress) return "a close of this position is half-finished";
  try { return row.base_mint && _entryPending(row.base_mint) ? "the entry in this token is not settled" : null; } catch { return "the entry records can not be read"; }
}
const AGENT_READING_MAX_AGE_MS = 60_000; // older than this, the figures are not shown to the model
const agentPairHtml = (p) => tagPair(`<code>${escapeHTML(p.pair || String(p.position).slice(0, 8))}</code>`, ownerOf(p));
function onAgentEvent(e) {
  if (e.type === "granted") log("position_agent", `[AGENT_DEFER] ${e.p.pair}: ${familyLabel(e.deferral.family)} deferred ${e.deferral.minutes} min at ${e.deferral.grant_pnl_pct}%, loss limit ${e.deferral.floor_pnl_pct}%${e.clamped ? ` (${e.clamped})` : ""}`);
  if (e.type === "ended") log("position_agent", `[AGENT_DEFER] ${e.p.pair}: deferral of ${familyLabel(e.deferral.family)} ended — ${e.end}${e.pnl != null ? ` at ${Number(e.pnl).toFixed(2)}%` : ""}`);
  const html = agentEventHtml(e, e.p ? agentPairHtml(e.p) : "", escapeHTML);
  if (html) sendHTML(html).catch(() => {});
}
const _agentHooks = createAgentHooks({
  mgmt: () => config.management, getRow: (addr) => peekTrackedPosition(addr), openRows: () => getTrackedPositions(true),
  updateFields: updateAgentFields, ensureSeq: ensureAgentSeq, levels: (row) => agentRuleView(row, config.management),
  stopTripped: () => _closeRunner.stopTripped(),
  // A running screening cycle pauses the poller unless screeningPollerMode is enforce: a loss limit would go unwatched.
  screeningPausesPoller: () => _screeningBusy && _screeningCycleMode !== "enforce",
  graceMinLeft: (row) => profitGraceRemainingMin(row, config.management), handsOff: (row) => handsOffActive(row), unsettled: agentUnsettled,
  urgentReady: () => gatewayAnswersFor("MANAGER", config.llm.managementModel),
  txActivityAt: positionTxActivityAt, reRange: (addr) => positionReRange(addr),
  bootId: _agentBootId, log, armWindow: (addr, episode, until) => _closeRunner.armWindow(addr, episode, until), watchDeferral: (addr) => _closeRunner.watchDeferral(addr), onDeferral: onAgentEvent,
});
const _closeRunner = createCloseRunner({
  mgmt: () => config.management, hooks: _agentHooks, getRow: (addr) => peekTrackedPosition(addr), updateFields: updateAgentFields,
  getBook: getAgentBook, saveBook: saveAgentBook, isDraining, handsOff: (row) => handsOffActive(row), unsettled: agentUnsettled,
  operationInFlight: (addr) => positionOperationInFlight(addr), reRange: (addr) => positionReRange(addr),
  busyElsewhere: (addr) => {
    if (_straddleDecider.isPending(addr)) return "a harvest of this position is being decided";
    const retry = _closeRetryState.get(addr);
    return retry && Date.now() < retry.retryAt ? "a failed close of this position is backing off" : null;
  },
  waitBlocker: () => (_agentRuntime ? _agentRuntime.waitBlocker() : null),
  processBlocker: (addr, opts) => (_agentRuntime ? _agentRuntime.processBlocker(addr, opts) : "the PnL poller is stopped"),
  runExclusive: (check, work) => (_agentRuntime ? _agentRuntime.runExclusive(check, work) : Promise.resolve({ ran: false, reason: "the PnL poller is stopped" })),
  latchedBlocker: (addr) => (_agentRuntime ? _agentRuntime.latchedBlocker(addr) : "the PnL poller is stopped"),
  runLatched: (check, work) => (_agentRuntime ? _agentRuntime.runLatched(check, work) : Promise.resolve({ ran: false, reason: "the PnL poller is stopped" })),
  claimWorthIt: (p) => (p.unclaimed_fees_usd ?? 0) >= claimMinimum(), bootId: _agentBootId,
  readRow: async (addr) => (await getMyPositions({ force: true, silent: true }))?.positions?.find((p) => p.position === addr) ?? null,
  buildExitAction: (p, exit, extra) => buildExitAction(p, exit, extra), finalizeExit,
  execute: (p, action) => executeManagementActions([p], new Map([[p.position, action]]), {}),
  clearHistory: (addr) => clearPriceHistory(addr), onEvent: onAgentEvent, log,
});
export { _agentHooks as _agentHooksForTest, _closeRunner as _closeRunnerForTest };

/** `minClaimAmount` (USD) in the unit of `unclaimed_fees_usd` (SOL under solMode); no price known → never. */
function claimMinimum() {
  if (!config.management.solMode) return config.management.minClaimAmount;
  const px = getSolPriceUsd();
  return px > 0 ? config.management.minClaimAmount / px : Infinity;
}

/** The agent core (position-agent.js). null removes it. */
export function installPositionAgentCore(core) {
  _agentHooks.install(core);
}

const candlesFor = (caller, extra) => (pool, o) => fetchPoolCandles(pool, { ...o, caller, ...extra });
// Harvests come first at the source (candle-gate.js); whoever only shows candles to a model falls back to Meteora's.
const agentCandles = createAgentCandles({ fetchCandles: candlesFor("position_agent", { maxWaitMs: 1000 }), fallback: fetchMeteoraCandles });
const dossierCandles = createDossierCandles({
  fetchCandles: candlesFor("dossier", { shared: false, maxWaitMs: 1000 }), fallback: fetchMeteoraCandles, refused: () => candleRefusals.recent(),
});
const researchCandles = createResearchCandles({
  fetchCandles: candlesFor("research", { shared: false, maxWaitMs: 3000 }), fallback: fetchMeteoraCandles, refused: () => candleRefusals.recent(),
});
const _poolDecisions = createDecisionMemory();

/** The cycle's session for optional reads before the deploy decision (deploy-research.js), or null: no research. */
function startDeployResearch({ passing, checks, bins, facts, depositUsd, tokenHostRefused, onKeptBack }) {
  const say = (text) => log("research", text);
  const openNow = () => peekPositionsResult()?.positions ?? facts.positions;
  const allowed = () => researchBlocked(config.pnl); // asked again at the first read: a reload can change it
  return researchForCycle({
    mode: readDeployResearchMode(), blocked: allowed(), log: say,
    create: () => createDeployResearch({
      passing, checks, bins, allowed, onKeptBack, onDeployed: noteDeployResearch, log: say, budgetMs: config.llm.deployResearchBudgetSec * 1000, refusedHosts: tokenHostRefused ? ["jupiter"] : [], tolerancePct: deploySlippagePctFrom(config.tx?.deploySlippagePct, { warn: null }),
      reads: createResearchReads({
        candles: researchCandles, holders: (mint) => getTokenHolders({ mint, limit: 100 }), poolsOfMint: listPoolsOfMint, poolRows: fetchPoolsAtTimeframe, memory: (pool) => getPoolMemory({ pool_address: pool }),
        lpStudy: (pool, budgetMs) => getCachedLpStudy(pool, { budgetMs }), depositUsd: () => depositUsd, screeningWindow: config.screening.timeframe || "1h",
      }),
      readBin: getPoolActiveBinFresh,
      freshCheck: createFreshCheck({
        preview: async (pool) => (_discoveryRateGate.isPaused(Date.now()) ? null : (await previewDeploys([pool], { ...facts, positions: openNow() })).get(pool.pool)),
        readBin: getPoolActiveBinFresh, recheck: (pools) => recheckSharedCandidates(pools, { occupancy: occupancyOf(openNow()) }),
      }),
    }),
  });
}

/** The candidates' extra facts, fetched beside the cycle's other reads; null with contextSnapshotMode off. */
function startCandidateDossier(passing, { tokenHostRefused }) {
  if (currentContextMode() === "off") return null;
  return startDossier({
    passing, refused: tokenHostRefused ? ["jupiter"] : [],
    reads: { prices: { host: "candles", read: (c) => dossierCandles(c.pool.pool) }, audit: { host: "jupiter", read: auditRead(getTokenInfo) }, trades: { host: "jupiter", read: flowRead(getTokenFlowAsset) } },
  });
}

/** The dossier's parts with a switch of their own (llm.tokenProfileMode, llm.decisionOutcomesMode); a fault costs that part only. */
function dossierExtraParts() {
  const build = (name, fn) => { try { return fn(); } catch (e) { log("context_warn", `[CONTEXT] ${name}: not built (${e?.name || "error"})`); return null; } };
  return [
    build("token profile", () => profilePart(config.llm.tokenProfileMode)),
    build("own decisions", () => outcomesPart(config.llm.decisionOutcomesMode, {
      isOperator: isOperatorRecord, lastOf: (pool) => _poolDecisions.last(pool),
      read: () => ({ records: getAllPerformance(), feed: recentLlmDecisions(), open: getTrackedPositions(true).filter((r) => !isManualOwner(r)), rejected: getRejectedCandidates() }),
    })),
  ];
}

/** Everything the agent core may read and call (position-agent-contract.md §8). */
export function positionAgentCoreDeps() {
  const handsOff = (row) => handsOffActive(row);
  return {
    // exitRulesAlwaysOn = enforce: no cap on questions running at once (the limits per 10 minutes stay).
    config: () => ({ ...positionAgentConfig(config.management), ...(_exitRules === "enforce" ? { maxConcurrent: Infinity } : {}) }),
    now: Date.now, log, isDraining,
    notify: (text) => { sendHTML(`🧠 ${escapeHTML(text)}`).catch(() => {}); },
    submitAgentDecision: (decision) => _closeRunner.submit(decision),
    listOpenPositions: () => getTrackedPositions(true).map((r) => ({ position: r.position, pair: r.pool_name, pool: r.pool, held: r.hold_mode === true, hands_off: handsOff(r), blocked: agentUnsettled(r), capital_sol: r.amount_sol ?? null, agent_seq: r.agent_seq ?? 0 })),
    getView: (position) => agentView(position),
    tickRing: (position, n) => _agentHooks.ring(position, n),
    tickPath: (position, { sinceMs } = {}) => getPositionTickPath(position, sinceMs ? { from: sinceMs } : {}).catch(() => []),
    candles: agentCandles,
    ask: (o) => agentCompletion(o),
    onDecision: decisionFeed.noteAgent,
  };
}

/** The harvest question with what the model took, on an error too: `llm_took`, for its message. */
async function withTook(ask) {
  const llmTiming = createLlmTiming();
  try {
    return { ...await ask(llmTiming), llm_took: llmTiming.took() };
  } catch (e) {
    if (e && typeof e === "object") e.llm_took = llmTiming.took();
    throw e;
  }
}

const AGENT_ASK = Object.freeze({ gatewayMs: 14_000, marginMs: 300 });
/**
 * The agent core's model call, on the management role's model. Urgent (a rule is breached): the gateway model only, the
 * whole budget, no reasoning, nobody after it; a late or failed answer means the rule acts. Standard: about 14 of
 * 20 s for the gateway, the rest for the role's normal fallbacks.
 */
function agentCompletion({ system, user, label, timeoutMs, maxTokens, urgent = false, effort, signal }) {
  const budget = Math.max(500, timeoutMs - AGENT_ASK.marginMs);
  return singleCompletion({
    role: "MANAGER", usageRole: "AGENT", model: config.llm.managementModel, system, user, label, maxTokens, timeoutMs: budget, signal, snapshot: quickContext()?.id,
    ...(urgent ? { gatewayOnly: true, gatewayMs: budget, effort: "none" } : { gatewayMs: Math.round(Math.min(AGENT_ASK.gatewayMs, budget * 0.7)), ...(effort ? { effort } : {}) }),
  });
}

/** One position as the agent core sees it (a copy), or null when it is not open. */
function agentView(position) {
  const live = peekTrackedPosition(position);
  if (!live || live.closed) return null;
  const mgmt = config.management;
  const cfg = positionAgentConfig(mgmt);
  if (cfg.mode === "on") ensureAgentSeq(position);
  const row = structuredClone(peekTrackedPosition(position));
  const last = _agentHooks.lastRow(position);
  const reading = last?.row ? structuredClone(last.row) : null;
  const { rules, graceMinLeft, levels, stopLossPct } = agentRuleView(row, mgmt, reading || {});
  const b = row.agent_budget || {};
  const softFamilies = ["trailing_tp", "take_profit", "oor_above", "oor_above_unfilled", "oor_below", "low_yield", "max_hold"];
  const ctx = _agentHooks.context(position, row);
  const d = row.agent_deferral;
  const stopOk = deferralBlocked({ ...row, agent_deferral: undefined }, "stop_loss", { ...cfg, mode: "on" }, { ...ctx, now: Date.now() }) == null; // shadow asks what "on" would ask
  return Object.freeze({
    agent_seq: row.agent_seq ?? 0, row, reading, reading_at: last?.at ?? null, ready: last?.reading?.ready === true && Date.now() - last.at <= AGENT_READING_MAX_AGE_MS, suspect: last?.reading?.suspect === true,
    owner: ownerTag(row).owner, held: row.hold_mode === true, hands_off: handsOffActive(row), blocked: agentUnsettled(row), grace_min_left: graceMinLeft, rules,
    deferral: {
      active: d ? { family: d.family, until: d.until, floor_pnl_pct: d.floor_pnl_pct } : null,
      stop_left: stopOk ? Math.max(0, cfg.stop.maxCount - (b.stop_count || 0)) : 0,
      soft_left: Object.fromEntries(softFamilies.map((f) => [f, Math.max(0, cfg.soft.maxCount - (b.soft_count?.[f] || 0))])),
      minutes_left: Math.max(0, cfg.maxTotalMin - (b.minutes_used || 0) - (d ? Math.max(0, Date.now() - Date.parse(d.started_at)) / 60_000 : 0)),
      levels, stop_loss_pct: stopLossPct, floors: { stop: b.floors?.stop ?? null, soft: b.floors?.soft ?? null }, // what grantDeferral computes the limit from
    },
    proof: _agentHooks.proof(position), claim_worth_it: !!reading && (reading.unclaimed_fees_usd ?? 0) >= claimMinimum(),
    pool: _agentPoolFacts.get(row.pool) ?? null,
    closes: (getAllPerformance() || []).filter((r) => r.pool === row.pool).slice(-5).reverse()
      .map((r) => ({ pnl_pct: r.pnl_pct ?? null, minutes_held: r.minutes_held ?? null, exit_family: r.exit_family ?? null, closed_at: r.recorded_at ?? null })),
  });
}
// POSITION AGENT CORE: installed always; it does nothing before positionAgentMode is shadow or on.
installPositionAgentCore(createPositionAgent(positionAgentCoreDeps()));

const _agentPoolFacts = new Map(); // pool → figures of the last management cycle's pool row
/** Contract §8 `pool`: USD for tvl / volume / mcap, % for the fee figures; what the row lacks is left out. */
function agentPoolFacts(detail, position) {
  const tf = String(config.screening.timeframe);
  const facts = {
    tvl: detail.tvl, holders: detail.base_token_holders, mcap: detail.token_x?.market_cap, dynamic_fee_pct: detail.dynamic_fee_pct,
    ...(tf === "1h" || tf === "24h" ? { [`volume_${tf}`]: detail.volume, [`fee_tvl_${tf}`]: detail.fee_active_tvl_ratio } : {}),
  };
  const left = peekTrackedPosition(position)?.tvl_floor_exit?.liquidity?.last_ratio;
  if (Number.isFinite(left)) facts.liquidity_left_pct = Math.round(left * 100);
  const out = Object.fromEntries(Object.entries(facts).filter(([, v]) => v != null && Number.isFinite(Number(v))).map(([k, v]) => [k, Number(v)]));
  return { ...out, at: Date.now() };
}

/** Mode changes reach the core and the rows once, whoever made them (/agent, the endpoint, a reload, a start). */
function syncAgentMode({ boot = false } = {}) {
  const mode = positionAgentConfig(config.management).mode;
  if (mode === _agentModeSeen && !boot) return;
  _agentModeSeen = mode;
  if (mode === "on") _closeRunner.resume(getTrackedPositions(true));
  if (mode !== "on") {
    const ended = endAllAgentWork("mode_off");
    _closeRunner.stop();
    if (ended.length) log("position_agent", `[AGENT] mode ${mode}: ${ended.length} deferral(s) ended — the rules decide from the next reading`);
  }
  try {
    const core = _agentHooks.core();
    core?.onModeChange?.(mode);
    if (mode !== "off" && _agentRuntime) core?.start?.(); else core?.stop?.(); // off: no timer runs
  } catch (e) { log("position_agent_warn", `[AGENT] mode change not taken by the core: ${e.message}`); }
}

function agentStatus() {
  const cfg = positionAgentConfig(config.management);
  const core = _agentHooks.core();
  let coreStatus = {}, urgent = false;
  try { coreStatus = core?.status?.() || {}; urgent = !!core && core.urgentAvailable?.() !== false && gatewayAnswersFor("MANAGER", config.llm.managementModel); } catch { /* status only */ }
  const book = getAgentBook();
  return {
    mode: cfg.mode, core: !!core, urgent_available: urgent, on_hold: cfg.onHold, closes_24h: _closeRunner.closesToday(), tripped_at: book.tripwire?.tripped_at ?? null,
    limits: { closes_per_hour: cfg.closesPerHour, closes_per_day: cfg.closesPerDay, stop: cfg.stop, soft: cfg.soft, total_min: cfg.maxTotalMin },
    deferrals: getTrackedPositions(true).filter((r) => r.agent_deferral).map((r) => ({ position: r.position, pair: r.pool_name, family: r.agent_deferral.family, until: r.agent_deferral.until, floor_pnl_pct: r.agent_deferral.floor_pnl_pct })),
    core_status: coreStatus,
  };
}

/** Operator switch (Telegram /agent, POST /command/agent). → { ok, status, error?, warning? } */
function setAgentMode(mode) {
  const core = _agentHooks.core();
  if (mode !== "off" && !core) return { ok: false, error: "the agent core is not installed" };
  if (mode === "on") {
    if (!gatewayAnswersFor("MANAGER", config.llm.managementModel)) return { ok: false, error: "the management role does not run on the gateway model, or the gateway is not answering; urgent questions need it" };
  }
  const r = applyPositionAgentMode(mode);
  syncAgentMode();
  if (!r.applied) return { ok: false, error: r.error };
  return { ok: true, ...(r.persisted ? {} : { warning: `user-config.json could not be written (${r.error}): off in memory and kept off` }) };
}

/** /agent and /why, handled before the busy queue (off must act at once). Private chat only, as /skim. */
async function handleAgentTextCommand(text, msg) {
  const why = /^\/why(?:@\w+)?(?:\s+(\S+))?$/i.exec(text);
  const cmd = why ? null : parseAgentCommand(text);
  if (!why && !cmd) return false;
  const reply = (html) => sendHTML(html).catch(() => {});
  if (why) {
    const open = (await getMyPositions().catch(() => null))?.positions || []; // the numbering of /positions
    const pos = why[1] ? peekTrackedPosition(selectTelegramPosition(open, why[1], text)?.position) : null;
    if (!pos) { await reply("Use <code>/why &lt;n&gt;</code> with a number from <code>/positions</code>."); return true; }
    let list = [];
    try { list = (await _agentHooks.core()?.recentDecisions?.(pos.position, 3)) || []; } catch { /* the row still has the last one */ }
    await reply(agentWhyHtml(agentPairHtml({ position: pos.position, pair: pos.pool_name }), pos, list, escapeHTML));
    return true;
  }
  if (cmd.error) { await reply(`❌ ${escapeHTML(cmd.error)}`); return true; }
  if (cmd.cmd !== "status" && !(cmd.cmd === "mode" && cmd.mode === "off")) {
    const refusal = skimCommandRefusal(msg);
    if (refusal) { await reply(`❌ ${escapeHTML(refusal)}`); return true; }
  }
  if (cmd.cmd === "reset") { _closeRunner.resetTripwire(); log("position_agent", "[AGENT] operator reset the stop-deferral tripwire"); }
  const r = cmd.cmd === "mode" ? setAgentMode(cmd.mode) : { ok: true };
  await reply(`${r.ok ? "" : `❌ <b>Not changed:</b> ${escapeHTML(r.error)}\n\n`}${r.warning ? `⚠️ ${escapeHTML(r.warning)}\n\n` : ""}${agentStatusHtml(agentStatus(), escapeHTML)}`);
  return true;
}

/** What the straddle question shows the model beside the row itself; every part is optional, ≤ 8 s each; `candles` (the harvest's one read) has its own limit. */
async function gatherStraddleContext({ p, tracked, quote, proceeds, candles }) {
  const soft = (work) => {
    let timer;
    const late = new Promise((resolve) => { timer = setTimeout(() => resolve(null), 8_000); });
    return Promise.race([Promise.resolve().then(work).catch(() => null), late]).finally(() => clearTimeout(timer));
  };
  const cfg = config.management;
  const [bars, h1, h24, buy] = await Promise.all([
    Promise.resolve().then(() => candles?.()).then((list) => harvestCandleParts(list, HARVEST_BARS)).catch(() => ({})),
    soft(() => getPoolDetail({ pool_address: p.pool, timeframe: "1h" })),
    soft(() => getPoolDetail({ pool_address: p.pool, timeframe: "24h" })),
    // The purchase a half / half straddle would make; the chosen range is quoted again before anything is sent.
    quote && proceeds > 0 && tracked?.base_mint ? soft(async () => {
      const solPerBase = exitRefPriceSolPerBase({ activeId: p.active_bin, binStep: p.bin_step, decX: p.token_x_decimals, decY: p.token_y_decimals, quoteMint: config.tokens.SOL });
      const sol = Math.floor(proceeds * 0.5 * 1e4) / 1e4;
      const r = await straddleBuyPreCheck({
        swapSol: sol, solPerBase, decX: p.token_x_decimals, maxImpactPct: Number(cfg.harvestStraddleMaxImpactPct ?? 3),
        getQuote: (amount) => getSwapQuote({ input_mint: config.tokens.SOL, output_mint: tracked.base_mint, amount, skip_taker: true }),
      });
      return { sol_converted: sol, impact_pct: r.impactPct == null ? null : Math.round(r.impactPct * 100) / 100, within_limit: r.impactPct == null ? null : r.ok === true };
    }) : null,
  ]);
  const row = h1 || h24 || {};
  return {
    env: straddleNow(), ...bars, quote: buy, history: getPoolDeploys(p.pool), grace_min: graceMinutesFor(tracked, cfg, "straddle"),
    past_recentres: pastRecentres(getAllPerformance, { pool: p.pool }),
    pool: {
      tvl: row.tvl, volume_1h: h1?.volume, fee_tvl_1h: h1?.fee_active_tvl_ratio, volume_24h: h24?.volume, fee_tvl_24h: h24?.fee_active_tvl_ratio,
      dynamic_fee_pct: row.dynamic_fee_pct, mcap: row.token_x?.market_cap, holders: row.base_token_holders,
    },
  };
}

/** Start the one isolated re-read of an episode (its in-flight slot is already reserved). Detached. */
function launchTrailReread(positionAddress, pool, launch) {
  let started = false;
  try {
    // The tracked row and the deposit record as the first reading was valued on, taken NOW,
    // synchronously, in the same tick (both are read only; the deposit peek writes nothing).
    const live = peekTrackedPosition(positionAddress);
    let trackedCopy = live;
    try { trackedCopy = structuredClone(live); } catch { trackedCopy = live; }
    const deposit = peekDepositRecordForReread(pool, positionAddress);
    started = true;
    void runTrailReread({
      read: () => readPositionValuationIsolated(positionAddress, { tracked: trackedCopy, pool, deposit }),
      onResult: (result) => {
        const applied = noteTrailRereadResult(positionAddress, launch.first_at, result);
        // Enforce only (mode shadow / off: returns at once, nothing else happens). Never awaited here.
        void _trailRereadEnforcer.onResult(positionAddress, launch.first_at, applied?.changed ? applied.episode : null).catch(() => {});
      },
    });
  } catch {
    if (!started) {
      releaseTrailReread();
      try { noteTrailRereadResult(positionAddress, launch.first_at, { status: "failed", reason: "re-read not started" }); } catch { /* log only */ }
    }
  }
}

/**
 * Drop a position's last-valuation reference. Called on every tick while a position is on
 * HOLD: no rule reads its valuations then, so the reference would go stale, and the first
 * reading after the release was compared with the last one from BEFORE the hold — a real
 * move during the hold looked like a one-valuation jump and paused the rules for up to a
 * minute (HIGGS-SOL 2026-10-06: "+17.56pp in one valuation (−14.93% → 2.63%)" after a
 * 27-minute hold). With no reference, the first reading after a release is simply the new one.
 */
function forgetValuationReference(positionAddress) {
  _lastValuation.delete(positionAddress);
}

/** What flow-guard-cycle.js reads and writes through (flow guard, 2026-11-27). */
function flowGuardDeps() {
  return {
    mgmt: config.management, getTrackedPosition, noteFlowGuardReading, noteFlowGuardMark, noteFlowGuardShadowReading,
    recordFlowReading, fetchAsset: (mint) => getTokenFlowAsset(mint), readActiveBin: (pool) => getPoolActiveBinFresh(pool),
    handsOffActive,
    log, sendHTML: (html) => sendHTML(html).catch(() => {}), tagPair, escapeHTML, ownerOf, fmtPct,
  };
}

/** What hold-observer.js reads and writes through: the state functions, log, Telegram, the rule checks. */
function holdObserverDeps() {
  return {
    registerExitSignal, forgetValuationReference, peekTrustedValuation, noteHoldPeakReading, noteHoldPathReading, recordTick, checkHoldThinLimit,
    checkHoldTakeProfit, // take profit on HOLD (hold-take-profit.js); null with holdTakeProfitMode=off
    noteHoldRangeReading: (address, row) => noteHoldRangeReading(address, row, config.management),
    noteHoldCapitalReading: (address, row) => noteHoldCapitalReading(address, row, config.management), // the poller passes no cfg
    evaluateHoldGiveBack, noteHoldGiveBackAlert, evaluateHoldDownside, noteHoldDownsideShadow,
    getTrackedPosition, holdDownsideAlertText, sendHTML, log, tagPair, escapeHTML, fmtPct,
    noteHoldLimitBounceReading: feedHoldLimitBounceShadow, // log only (hold-limit-bounce-shadow.js)
  };
}
export { holdObserverDeps as _holdObserverDepsForTest };
export { assessValuation as _assessValuationForTest }; // test/hold-take-profit.test.js: the real trusted reference that seeds the held guard

/** Clear price history for a closed position. */
function clearPriceHistory(positionAddress) {
  clearRecentActiveBins(positionAddress);
  _lastValuation.delete(positionAddress);
  _lastSmartMoneyExodusCheck.delete(positionAddress);
  if (peekTrackedPosition(positionAddress)?.closed) { _agentHooks.forget(positionAddress); _closeRunner.forget(positionAddress); }
  try { noteReadingGuardClosed(positionAddress); } catch { /* log only: an open reading-guard episode ends `closed` */ }
  try { noteStopConfirmClosed(positionAddress); } catch { /* log only (stop-confirm-shadow.js) */ }
  try { noteTrailRereadClosed(positionAddress); } catch { /* log only: an open trailing re-read episode ends `superseded` (or `fired_by_reread`) */ }
  try { if (peekTrackedPosition(positionAddress)?.closed) _trailRereadEnforcer.forget(positionAddress); } catch { /* memory only */ }
}

const _lastSmartMoneyExodusCheck = new Map(); // position_address -> timestamp

// ═══════════════════════════════════════════
//  CYCLE TIMERS
// ═══════════════════════════════════════════
const timers = {
  managementLastRun: null,
  screeningLastRun: null,
};

function nextRunIn(lastRun, intervalMin) {
  if (!lastRun) return intervalMin * 60;
  const elapsed = (Date.now() - lastRun) / 1000;
  return Math.max(0, intervalMin * 60 - elapsed);
}

function formatCountdown(seconds) {
  if (seconds <= 0) return "now";
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return m > 0 ? `${m}m ${s}s` : `${s}s`;
}

function buildPrompt() {
  const mgmt = formatCountdown(nextRunIn(timers.managementLastRun, config.schedule.managementIntervalMin));
  const scrn = formatCountdown(nextRunIn(timers.screeningLastRun, config.schedule.screeningIntervalMin));
  return `[manage: ${mgmt} | screen: ${scrn}]\n> `;
}

// ═══════════════════════════════════════════
//  CRON DEFINITIONS
// ═══════════════════════════════════════════
let _cronTasks = [];
let _pnlDiscoveryRetryTimer = null;
let _managementBusy = false; // prevents overlapping management cycles
// The only writer of `_managementBusy` (busy-flag.js): take() → own release; true while ANY holder
// (a management cycle, the health check, a close fired by the PnL poller) still holds it.
const _managementFlag = createBusyFlag("managementBusy", {
  onChange: (isBusy) => { _managementBusy = isBusy; if (!isBusy) requestTelegramQueueDrain(); }, // the write first; the drain is only scheduled (never runs here)
  log: (line) => log("busy_flag", line),
});
let _mgmtCycleCount = 0; // drives the periodic dust-sweep cadence (every ~10th cycle)
// Q2: which part of a `_managementBusy` holder refused a poller tick (poll-gap.js causes): null =
// the management cycle's deciding part; "dust_sweep" = its dust sweep; "health_check".
let _managementPhase = null;
// Q2: poller gap measurement (bookkeeping only). Re-configured with the poll interval when the
// cron jobs start; read through getPnlPollGapStats() (not in /command/health: that answer carries
// no diagnostic counters).
const _pollGap = createPollGapTracker({ pollMs: 5000, log: (line) => log("pnl_poll_gap", line) });
export function getPnlPollGapStats() { return _pollGap.stats(); }
let _stopPendingLogged = false; // one log line per wait
let _screeningBusy = false;  // prevents overlapping screening cycles

// The exit rules run at all times (exitRulesAlwaysOn, read at startup; exit-watch.js, wallet-ops.js, 2026-12-29).
// `_alwaysOn` is the running always-on poller (startCronJobs, mode enforce), else null: every place below that
// asks it behaves as before without one (off, shadow, /pause, the CLI). With it the flags above only keep a cycle
// from running twice; they stop neither the poller nor each other's cycles nor the chat. What may not overlap is
// decided per operation in wallet-ops.js.
let _alwaysOn = null;
/** The open positions the exit rules are expected to see: without DLMM Pro ones while dlmmProMode is off. */
const watchedPositions = () => getTrackedPositions(true).filter((r) => !isProPosition(r) || proManaged(config.management));
/** One line and one message at start when such positions are left alone. */
export function noteUnmanagedPro() {
  const n = getTrackedPositions(true).length - watchedPositions().length;
  if (!n) return;
  log("startup", `[DLMM_PRO] ${n} open DLMM Pro position(s) are not managed: dlmmProMode is off`);
  sendHTML(`⚠️ <b>DLMM Pro is switched off</b>\n${n} open DLMM Pro position${n === 1 ? " is" : "s are"} not read and no exit rule acts on ${n === 1 ? "it" : "them"}. Watch and close in Meteora.`).catch(() => {});
}
const _exitWatch = createExitWatch({
  opOf: (addr) => positionOperation(addr), opEndedAt: (addr) => positionOperationEndedAt(addr),
  log: (line) => log("exit_rules", line),
  onStuck: ({ position, pair, ms, why }) => {
    sendHTML(`🚨 <b>Exit rules not evaluated</b> — ${tagPair(`<code>${escapeHTML(pair)}</code>`, ownerOf({ position }))}\nNo exit rule has judged this position for ${Math.round(ms / 60_000)} min (${escapeHTML(why)}). Look at it and close it yourself if needed.`).catch(() => {});
  },
});
const _exitRulesShadow = _exitRules === "shadow" ? createExitRulesShadow({ log: (line) => log("exit_rules_shadow", line) }) : null;
if (_exitRulesShadow) {
  // Every reason the poller did not judge its positions is noted at _pollGap already (failed, stale and slot-behind reads too).
  const { noteRefused, noteIdle, noteRead } = _pollGap;
  _pollGap.noteRefused = (cause, ...a) => { if (getTrackedPositions(true).length > 0) _exitRulesShadow.refused(cause); return noteRefused(cause, ...a); };
  _pollGap.noteIdle = (...a) => { _exitRulesShadow.reset(); return noteIdle(...a); };
  _pollGap.noteRead = (...a) => { _exitRulesShadow.read(); return noteRead(...a); };
}
walletOps.onHung(({ label, ms }) => {
  sendHTML(`⏳ <b>Wallet operation hangs</b> — ${escapeHTML(label)} has been running for ${Math.round(ms / 1000)} s. Exits no longer wait for it; check the wallet if it does not end.`).catch(() => {});
});
/** Diagnostics of exitRulesAlwaysOn: evaluations, exits running, operations waiting. */
export function getExitRulesStats() { return { mode: _exitRules, active: _alwaysOn != null, watch: _exitWatch.stats(), wallet: walletOps.stats() }; }

// Profit skimmer (2026-11-25): proposals bound to amount + destination + expiry + a
// one-time id (in memory — a restart voids them); the PnL poller's tick flag mirrored
// here so a skim never runs while that tick may be closing or straddling a position.
const _skimProposals = createSkimProposalStore({ randomId: () => randomBytes(4).toString("hex") });
// /skim address: one pending destination change at a time (6-character code, 10 min, 3 tries).
const _skimAddressChanges = createSkimAddressChangeStore();
let _pnlPollTickActive = false;
let _skimSendInFlight = false; // set by sendSkim's pre-broadcast claim until the broadcast: no new poller tick starts
let _skimOwnsCloseSlot = false; // the skimmer (not a dashboard close) holds _commandCloseInFlight
let _lastBaselineScanResult = { at: 0, ok: false };

// Efficiency review Q1 (screening-poller.js): the PnL poller during a screening cycle.
// `_screeningCycleMode` is the mode the running (or last) cycle took at its start — off (default,
// the poller is refused for the whole cycle), shadow (the same + [SCREEN_POLL_SHADOW] measurement)
// or enforce (the poller runs except inside `_screeningExclusive`, the deploy section). The mode is
// read from config.pnl.screeningPollerMode, which config.js sets at startup only.
let _screeningCycleMode = "off";
const _screeningExclusive = createScreeningExclusive({
  isPollerTickActive: () => _pnlPollTickActive, // set and cleared with the tick flag, a close it fires included
  // The deploy check's forced position read must not JOIN a read that started before the section
  // (a close-and-reopen straddle's in-between read lists neither position): wait ≤ 5 s for the
  // read in flight to finish, then proceed (the executor's own check still runs).
  beforeRun: async (kind) => {
    const w = await waitForPositionReadsIdle(SCREENING_EXCLUSIVE_READ_IDLE_MS);
    if (!w?.idle) log("screening", `[SCREEN_POLL] ${kind}: a position read was still in flight after ${Math.round(SCREENING_EXCLUSIVE_READ_IDLE_MS / 1000)} s — the deploy check may share it`);
  },
  log: (line) => log("screening", line),
});
const _screenPollShadow = createScreenPollShadow({ log: (line) => log("screen_poll_shadow", line) });
/** Q1 shadow counters (cycles, paused seconds by phase, first-tick exit signals by family). */
export function getScreenPollShadowStats() { return _screenPollShadow.stats(); }
/** The screening cycle moved to another phase — shadow bookkeeping only. */
function screenPollPhase(phase) {
  if (_screeningCycleMode === "shadow") _screenPollShadow.setPhase(phase);
}
/** Every place the screening cycle clears its flag (mode off: exactly `_screeningBusy = false`). */
function releaseScreeningBusy() {
  _screeningBusy = false;
  requestTelegramQueueDrain(); // scheduled on a later macrotask, never throws
  if (_screeningCycleMode === "shadow") _screenPollShadow.endCycle();
}

// One position's share of a poller tick / of the management cycle's exit loop (position-step.js).
const pollerPositionStep = createPollerPositionStep({
  config, log, getTrackedPosition, notePollerActiveBin, observeHeldPosition, holdObserverDeps, registerExitSignal, trailRereadAfter: afterLivePath,
  noteUnverifiedRangeReading, recordTick, assessValuation, readingGuardBefore, readingGuardAfter, confirmPeak, getPoolSnapshots,
  applyExitGates, updatePnlAndCheckExits, feedGraceShadow, buildExitAction, executeManagementActions, clearPriceHistory,
  _managementFlag, _straddleDecider, _screenPollShadow, _lastSmartMoneyExodusCheck, checkGmgnSmartExodus, sendHTML, tagPair, escapeHTML, ownerOf, fmtPct,
  _agentHooks, _closeRunner,
});
const managementExitStep = createManagementExitStep({
  config, log, getTrackedPosition, checkTvlFloorExit, checkTvlRelativeShadow, checkFlowGuard, flowGuardDeps, observeHeldPosition, holdObserverDeps, takeCloseResume,
  registerExitSignal, trailRereadAfter: afterLivePath, noteUnverifiedRangeReading, assessValuation, readingGuardBefore, readingGuardAfter, confirmPeak,
  applyExitGates, updatePnlAndCheckExits, feedGraceShadow, runGraceReleaseShadow, fetchPoolCandles: candlesFor("grace_release"), noteGraceReleaseCheck, noteGraceReleaseShadow,
  _agentHooks,
});
const dispatchExit = createExitDispatcher({
  watch: _exitWatch, log, getTrackedPosition, buildExitAction, executeManagementActions, clearPriceHistory,
  withStamp: (...a) => _closeRunner.withStamp(...a),
});
/**
 * agentLoop toolGate for a screening cycle in mode enforce: a transaction-sending tool runs inside
 * the exclusive section (no poller tick starts; it waits ≤ SCREENING_EXCLUSIVE_MAX_WAIT_MS for a tick
 * in flight and is refused past that — `onRefused` tells the cycle, which records deploy_deferred);
 * every other tool runs directly. The deploy's checks then re-read positions and balance; the
 * AMOUNT is the model's (the goal text's computeDeployAmount from the cycle's pre-read). A plain
 * close only raises free SOL, but the pre-read can land mid-straddle (stage A's SOL in the wallet,
 * stage B not yet spent), so the amount may be sized from a balance about to drop — the executor's
 * fresh balance check (amount + gasReserve) and maxDeployAmount still bound it. A management-cycle
 * straddle does the same in the parent.
 */
async function screeningToolGate(name, run, onRefused = null) {
  if (!TX_TOOLS.has(name)) return run();
  if (_alwaysOn) { // executeTool itself waits for what conflicts (wallet-ops.js) and answers `deferred` at the bound
    const res = await run();
    if (res?.deferred) { try { onRefused?.({ tool: name, waited_ms: null }); } catch { /* bookkeeping only */ } }
    return res;
  }
  const r = await _screeningExclusive.run(name, run);
  if (r.ran) return r.value;
  const waitedS = Math.round((r.waited_ms ?? SCREENING_EXCLUSIVE_MAX_WAIT_MS) / 1000);
  try { onRefused?.({ tool: name, waited_ms: r.waited_ms ?? null }); } catch { /* bookkeeping only */ }
  log("screening", `[SCREEN_POLL] ${name} deferred to the next screening cycle — recorded as deploy_deferred (no declined fingerprint, no verdict entries)`);
  return {
    blocked: true,
    deferred: true,
    reason: `DEFERRED by the system: ${name} was not started because a position close by the PnL poller was still running after ${waitedS} s. This is not a judgment on the pool — the next screening cycle will evaluate it again. The deploy attempt for this cycle is used; state in your report that the deploy was deferred by the system.`,
  };
}

let _screeningLastTriggered = 0; // epoch ms — prevents management from spamming screening
// Declined-candidates suppressor: when a screening LLM decision declines a candidate set,
// remember its fingerprint and skip re-asking the LLM about the IDENTICAL set for
// opportunity.retriggerCooldownMin. Any change in the set (new pool, one drops out)
// changes the fingerprint and re-enables the LLM immediately. Covers all trigger paths
// (cron, post-management, opportunity poll). In memory; decline-store.js brings it back after a restart.
let _lastDeclinedCandidates = { fp: null, at: 0 };
// Per-pool NO-DEPLOY verdict cache (Charon decision-cache pattern, 2026-07-30).
// Finer-grained sibling of the fingerprint suppressor above: that one only skips
// when the ENTIRE candidate set is identical; this one skips when every candidate
// individually carries a recent NO-DEPLOY verdict with unmoved metrics (mcap
// within ±20%, holders within ±30% of judgment time — the drift bounds that
// invalidate a verdict). Cuts redundant LLM burn during droughts where the same
// 1-3 pools cycle through screening for hours (claude-cli plan quota). Entries
// only written on a genuine judgment decline (not no-tool fallbacks, not failed
// deploy attempts); cleared entirely on any successful deploy. In memory, restored as above.
const _refusalMemory = new Map(); // pool → Map refusal → last seen: WOULD BE REFUSED marks the model was shown (screening-skip.js)
const _verdictCache = new Map(); // pool_address → { at, mcap, holders, name }
let saveDeclines = () => {}; // the agent process alone writes the file (keepDeclines); a CLI run must not replace it
/** At start: what the process before this one was still waiting out, and from now on a copy for the next one. */
function keepDeclines() {
  const kept = readDeclines({ cooldownMin: config.opportunity.retriggerCooldownMin, verdictTtlMin: config.screening.verdictCacheTtlMin });
  if (kept.declined.fp) _lastDeclinedCandidates = kept.declined;
  for (const [pool, v] of kept.verdicts) _verdictCache.set(pool, v);
  for (const [pool, seen] of kept.refusals) _refusalMemory.set(pool, seen);
  restoreDeployRefusals(kept.marks);
  restoreScreenVerdict(kept.last);
  const n = kept.verdicts.length + kept.marks.length + (kept.declined.fp ? 1 : 0);
  if (n) log("startup", `[SCREEN_DECLINES] restored: ${kept.declined.fp ? `a set declined ${Math.round((Date.now() - kept.declined.at) / 60_000)} min ago` : "no declined set"}, ${kept.verdicts.length} pool verdict(s), ${kept.marks.length} pool(s) refused at deploy`);
  saveDeclines = createDeclineWriter(
    () => ({ declined: _lastDeclinedCandidates, verdicts: _verdictCache, refusals: _refusalMemory, marks: deployRefusalEntries(), last: lastScreenVerdict() }),
    { onError: (e) => log("cron_warn", `[SCREEN_DECLINES] not saved: ${e.code || e.message}`) },
  );
  onDeployRefusal(() => saveDeclines());
}
if (isMain) keepDeclines();
// The early run of the two checks above (efficiency review L1) skips only when at least this much
// of the cooldown / verdict window remains, because it runs before work the late run waits for:
// the active-bin reads (getPool → DLMM.create through the RPC pool, 15 s per endpoint attempt with
// fail-over and backoff, then two SDK reads with no deadline — no hard bound exists), the LP study
// (≤ 4 × (2 × 8 s deadline + 250 ms)) and the candidate blocks. If that work would take longer than
// this, ONE cycle at the very end of a window can be skipped where the old order would have asked
// the model; nothing is re-stamped, so the next trigger asks and the delay never extends.
// Not a config key: a proof margin.
const SCREENING_EARLY_SKIP_MARGIN_MS = 5 * 60_000;
let _lastNotifiedMgmtSig = null; // last management state (status+action+set) we notified on — suppresses unchanged "all STAY" spam
// Persisted separately from the last-outbound marker so these ids survive a PM2
// restart without allowing another worker's direct message to be overwritten.
let _lastMgmtMsgId = readRollingMessageId("management"); // message_id of the rolling management-cycle bubble
let _lastScreenMsgId = readRollingMessageId("screening"); // message_id of the rolling screening-cycle bubble

function rememberRollingMessage(role, messageId) {
  const currentId = messageId ?? null;
  if (role === "management") {
    const previousId = _lastMgmtMsgId;
    _lastMgmtMsgId = currentId;
    if (currentId != null) recordRollingMessageId(role, currentId);
    else clearRollingMessageId(role, previousId);
    return;
  }
  if (role === "screening") {
    const previousId = _lastScreenMsgId;
    _lastScreenMsgId = currentId;
    if (currentId != null) recordRollingMessageId(role, currentId);
    else clearRollingMessageId(role, previousId);
  }
}

// The management and screening bubbles alternate every few minutes, so requiring a
// bubble to be THE last outbound message meant each stream permanently invalidated
// the other — both posted a brand-new message every cycle (audited 2026-08-21: the
// chat was one full-size cycle report every 3 minutes, the roll never held). The two
// rolling bubbles sit adjacent at the bottom of the chat, so either of them being
// last means nothing REAL (deploy/close/alert/briefing) has interposed — each stream
// still edits only its OWN bubble.
function isRollingBubbleLast() {
  const last = readLastOutboundId();
  return last != null && (last === _lastMgmtMsgId || last === _lastScreenMsgId);
}
let _lastTickNotify = 0; // epoch ms — throttles the meridian_tick pg NOTIFY to at most 1/2s (runs synchronously with PnL poll)
// The IPC file is intentionally global because one management cycle evaluates
// every open position. A flapping OOR position must not start another cycle on
// every socket transition while the previous result is still fresh.
const FORCE_SYNC_MIN_INTERVAL_MS = 60 * 1000;
let _lastForceSyncAt = 0;

// Position addresses in the most recent dashboard-report publish — lets the
// PnL poller detect a fresh deploy the report doc doesn't know about yet and
// fast-publish, instead of leaving the dashboard's card degraded (bin-id
// "prices", zero token lines) until the next management cycle.
let _lastReportPositionSet = new Set();
function publishReportTracked(args = {}) {
  decisionFeed.touch(); // once per management cycle: the dashboard sees that the feed is alive
  args = args && typeof args === "object" ? args : {};
  try {
    // A call without a position list (the screening-cycle "skipped"/funnel callers)
    // used to publish an EMPTY position list over the live report every 15 min and then
    // throw on args.positions (26–33 warnings/day since at least 2026-09-25). Record the
    // funnel and leave the report to the next management cycle instead.
    if (!Array.isArray(args.positions)) {
      if (args.screeningFunnel) setLastScreeningFunnel(args.screeningFunnel);
      return;
    }
    publishDashboardReport({ ...args, suspectReading: (address) => _lastValuation.get(address)?.suspect === true, skimDestination: skimDestinationReportField(), skimThreshold: skimThresholdReportField() });
    _lastReportPositionSet = new Set((args.positions || []).map((p) => p.position).filter(Boolean));
  } catch (e) {
    try { log("cron_warn", `report publish failed (non-fatal): ${e.message}`); } catch { /* never throw */ }
  }
}
/**
 * dashboard-report `skim_destination` (masked only), so a second channel can show a change:
 * { masked, source, hold_until, verified, changed_at, state: "ok"|"hold"|"mismatch"|"refused" }.
 */
function skimDestinationReportField() {
  try {
    const d = getSkimDestination();
    return {
      masked: d.masked ?? null, source: d.source ?? null, hold_until: d.hold_until ?? null,
      verified: d.mismatch ? null : d.verified !== false, changed_at: d.changed_at ?? null,
      state: d.mismatch ? "mismatch" : d.holdActive ? "hold" : d.ok ? "ok" : "refused",
    };
  } catch { return null; }
}
// Exit/peak confirmation is now done by consecutive-tick counting in state.js
// (registerExitSignal / confirmPeak), driven by the 3s RPC poller — no setTimeout rechecks.

/** Strip <think>...</think> reasoning blocks that some models leak into output */
function stripThink(text) {
  if (!text) return text;
  return text.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
}

async function runBriefing() {
  log("cron", "Starting morning briefing");
  try {
    const data = await generateBriefingData();
    if (telegramEnabled()) {
      await sendHTML(data.raw_text);
    }
    setLastBriefingDate();
    await saveDailyBriefing(data);
  } catch (error) {
    log("cron_error", `Morning briefing failed: ${error.message}`);
  }
}

/**
 * If the agent restarted after the 1:00 AM UTC cron window,
 * fire the briefing immediately on startup so it's never skipped.
 */
async function maybeRunMissedBriefing() {
  const todayUtc = new Date().toISOString().slice(0, 10);
  const lastSent = getLastBriefingDate();

  if (lastSent === todayUtc) return; // already sent today

  // Only fire if it's past the scheduled time (1:00 AM UTC)
  const nowUtc = new Date();
  const briefingHourUtc = 1;
  if (nowUtc.getUTCHours() < briefingHourUtc) return; // too early, cron will handle it

  log("cron", `Missed briefing detected (last sent: ${lastSent || "never"}) — sending now`);
  await runBriefing();
}

/**
 * The steps that stop every scheduler (cron tasks, intervals, timers) — everything stopCronJobs()
 * stops except the socket monitor. stopCronJobs() runs them in order as before (a throw propagates,
 * as it always did); shutdown runs each one isolated (shutdown-sequence.js).
 */
function schedulerStopSteps() {
  return [
    ["position discovery trigger", () => setPositionDiscoveryTrigger(null)],
    ["position discovery signal sink", () => setPositionDiscoverySignalSink(null)],
    ..._cronTasks.map((task, i) => [`cron task ${i}`, () => task.stop()]),
    ["pnl poll interval", () => { if (_cronTasks._pnlPollInterval) clearInterval(_cronTasks._pnlPollInterval); }],
    ["pnl discovery interval", () => { if (_cronTasks._pnlDiscoveryInterval) clearInterval(_cronTasks._pnlDiscoveryInterval); }],
    ["DLMM Pro discovery interval", () => { if (_cronTasks._proDiscoveryInterval) clearInterval(_cronTasks._proDiscoveryInterval); }],
    ["adoption burst interval", () => { if (_cronTasks._adoptionBurstInterval) clearInterval(_cronTasks._adoptionBurstInterval); }],
    ["pnl discovery retry timer", () => {
      if (_pnlDiscoveryRetryTimer) {
        clearTimeout(_pnlDiscoveryRetryTimer);
        _pnlDiscoveryRetryTimer = null;
      }
    }],
    ["opportunity poll interval", () => { if (_cronTasks._opportunityPollInterval) clearInterval(_cronTasks._opportunityPollInterval); }],
    ["fresh lane timer", () => { if (_freshLaneTimer) { try { _freshLaneTimer.stop(); } catch { /* capture only */ } _freshLaneTimer = null; } }],
    ["post-close track timer", () => { if (_postCloseTrackTimer) { try { _postCloseTrackTimer.stop(); } catch { /* capture only */ } _postCloseTrackTimer = null; } }],
    ["trail re-read close runner", () => { _trailRereadRuntime = null; }],
    ["straddle decision runner", () => { _straddleDecisionRuntime = null; }],
    ["always-on exit rules", () => { _alwaysOn = null; _exitRulesShadow?.reset(); }],
    ["position agent", () => { _agentRuntime = null; _closeRunner.stop(); _agentHooks.core()?.stop?.(); }],
    ["cron task list", () => { _cronTasks = []; }],
  ];
}

function stopCronJobs() {
  for (const [, fn] of schedulerStopSteps()) fn();
  try {
    stopSocketMonitor();
  } catch (e) {
    log("cron_error", `Failed to stop WebSocket active bin monitor: ${e.message}`);
  }
}

/**
 * Post-close outcome probes (plan #05). Scan-based and idempotent — no timers, so
 * restarts just pick up due slots on the next cycle. Scans recent perf records
 * (newest-first, early-stopping past the probe horizon +1h since the list is
 * append-ordered) and fetches the pool's current mcap for any due, unfilled
 * configured slot. Slots that missed their grace window (restart gap) are
 * marked stale rather than retried forever. Exit-review Telegram notification
 * is emitted when the m60 anchor is written (or m180 fallback), while longer
 * slots remain analytics-only. 0–2 fetches/cycle in steady state. A slot is marked
 * `delisted` only when the API answers that the pool is not there; a timeout or other
 * failure leaves it open for the next cycle (review S1), and a timeout, an HTTP 429 or a 5xx
 * answer ends this cycle's probing (at most one such failed request per cycle).
 */
async function runPostCloseProbes() {
  const mins = (Array.isArray(config.management.postCloseProbeMinutes) && config.management.postCloseProbeMinutes.length)
    ? config.management.postCloseProbeMinutes
    : [30, 60, 180];
  const maxAgeMin = Math.max(...mins) + 60;
  const graceMin = 20;
  const now = Date.now();
  // Efficiency Q2: only the LAST record of a position address (by array position, as
  // findPerfByPosition) can be written; an older duplicate is skipped.
  const seen = new Set();
  for (const perf of [...getAllPerformance()].reverse()) { // newest-first
    const olderDuplicate = perf?.position != null && seen.has(perf.position);
    if (perf?.position != null) seen.add(perf.position);
    if (olderDuplicate) continue;
    const ageMin = (now - Date.parse(perf.recorded_at)) / 60000;
    if (!Number.isFinite(ageMin)) continue;
    if (ageMin > maxAgeMin) break; // append-ordered → everything older is done or out of scope
    if (perf.post_close?.complete) continue;
    if (perf.exit_mcap == null) {
      // A reconciled external close whose baseline read is still in flight (exit-baseline.js):
      // look again next cycle instead of marking it unprobeable. No request is made here.
      if (isExitBaselinePending(perf.position)) continue;
      markPostCloseUnprobeable(perf.position, { recordedAt: perf.recorded_at });
      continue;
    }
    for (const m of mins) {
      if (perf.post_close?.[`m${m}`] != null) continue; // idempotent
      if (ageMin < m) continue;                          // not due yet
      if (ageMin >= m + graceMin) {                      // missed its window (restart gap)
        recordPostCloseProbe(perf.position, m, { status: "stale", minutes: mins, recordedAt: perf.recorded_at });
        continue;
      }
      const outcome = await postCloseProbeOutcome(() => getPoolDetail({ pool_address: perf.pool, timeframe: "5m" }));
      const tag = perf.pool_name || perf.pool.slice(0, 8);
      if (outcome.kind === "mcap") {
        recordPostCloseProbe(perf.position, m, { mcap: outcome.mcap, minutes: mins, recordedAt: perf.recorded_at });
        log("probe", `Post-close m${m} for ${tag}: mcap ${outcome.mcap ?? "n/a"} (exit ${perf.exit_mcap})`);
      } else if (outcome.kind === "delisted") {
        recordPostCloseProbe(perf.position, m, { status: "delisted", minutes: mins, recordedAt: perf.recorded_at });
        log("probe", `Post-close m${m} for ${tag}: pool gone from discovery API → delisted`);
      } else {
        // Review S1 (2026-12-01): a timeout or any other failure is NOT a verdict. The slot stays
        // unset and the next cycle asks again inside its grace window; once the window has
        // passed the slot is marked stale (above), so it never retries forever. After a TIMEOUT
        // no further probe runs this cycle (each one can cost the whole 5 s deadline), and the same
        // after an HTTP 429 / 5xx answer, so a slow or rate-limiting API adds at most one failed
        // request per cycle; any other fast failure moves on.
        log("probe", `Post-close m${m} for ${tag}: pool detail unavailable (${outcome.error}) — slot left open, retried next cycle within ${graceMin} min of m${m}`);
        if (outcome.error === "timeout" || outcome.rate_limited_or_server_error) return;
      }
    }
  }
}

/**
 * One post-close probe read → { kind: "mcap", mcap } | { kind: "delisted" } | { kind: "error", error }.
 * "delisted" only when the discovery API ANSWERED that the pool is not there (no row for the
 * address, or HTTP 404 — isPoolNotFoundError); a timeout, a network error or any other HTTP status
 * is "error" (review S1). Never throws. Exported for tests.
 */
export async function postCloseProbeOutcome(readDetail) {
  try {
    const detail = await readDetail();
    return { kind: "mcap", mcap: parseFloat(detail?.token_x?.market_cap) || null };
  } catch (e) {
    if (isPoolNotFoundError(e)) return { kind: "delisted" };
    const error = isHttpDeadlineError(e) ? "timeout" : String(e?.message || e).slice(0, 120);
    // HTTP 429 / 5xx (the pool-detail read names the status: "Pool detail API error: 429 …"):
    // like a timeout it ends this cycle's probing.
    const status = Number(e?.status ?? e?.statusCode) || Number(/API error: (\d{3})\b/.exec(String(e?.message || ""))?.[1]) || null;
    return { kind: "error", error, ...(status === 429 || (status >= 500 && status <= 599) ? { rate_limited_or_server_error: true } : {}) };
  }
}
/** Test hook. */
export const runPostCloseProbesForTests = () => runPostCloseProbes();

/**
 * End-of-cycle maintenance, shared by BOTH management-cycle paths (with
 * positions and the zero-positions early return — probes are due precisely
 * after closes empty the book). Post-close probes every cycle; dust sweep
 * after any close, on the first cycle after boot, and every ~10th cycle.
 * Each pass is individually contained — a failure never affects the cycle.
 */
/**
 * Close audit (close-audit.js): compare each recent close's booked net result with the
 * wallet's on-chain flows. Read-only; at most 2 records per cycle; a mismatch is logged and
 * sent to Telegram once.
 */
// Backfill latch + per-process counters (closeAuditReauditSince). In memory by design: after a
// restart the scan runs once more, finds nothing left and latches again without a message.
let _closeAuditBackfillDoneKey = null;
let _closeAuditBackfillProcessed = 0;
const _closeAuditBackfillAttempts = new Map();

async function runCloseAudits() {
  if (process.env.DRY_RUN === "true") return;
  const { fetchCloseFlows, evaluateCloseAudit, isRepeatVerdict, backfillOutcome, planCloseAuditCycle, backfillSummaryText, nonSolQuotedReason, nonSolQuotedVerdict, walletScopeNote, reReadNote, CLOSE_AUDIT_VERSION } = await import("./close-audit.js");
  // Fresh closes (and the last 24 h after a version bump) first; the backfill only gets what
  // is left of the cycle's budget (2 records), so it can never starve them.
  const since = config.management.closeAuditReauditSince || null;
  const plan = planCloseAuditCycle({
    freshQueue: getCloseAuditQueue({ minAgeMin: 10, maxAgeHours: 24, limit: 2, version: CLOSE_AUDIT_VERSION }),
    since, version: CLOSE_AUDIT_VERSION, doneKey: _closeAuditBackfillDoneKey, perCycle: 2,
    pickBackfill: (limit, exclude) => getCloseAuditBackfillQueue({ since, version: CLOSE_AUDIT_VERSION, limit, exclude }),
  });
  if (plan.complete) {
    // Nothing eligible remains: say so once and stop scanning (the key can stay set).
    _closeAuditBackfillDoneKey = plan.backfillKey;
    const sum = getCloseAuditBackfillSummary({ since, version: CLOSE_AUDIT_VERSION });
    log("close_audit", `[CLOSE_AUDIT] backfill since ${since} complete (${sum.reaudited} re-audited, ${sum.changed} changed)${sum.kept ? ` — ${sum.kept} kept their verdict (wallet history not readable)` : ""}; ledger effect ◎${sum.ledger_delta_sol}`);
    // One summary instead of per-record alerts — only from the process that did the work
    // (after a restart the scan finds nothing left and latches silently).
    if (_closeAuditBackfillProcessed > 0) sendHTML(backfillSummaryText(escapeHTML(since), sum)).catch(() => {});
    _closeAuditBackfillProcessed = 0;
    _closeAuditBackfillAttempts.clear();
  }
  if (!plan.items.length) return 0;
  const { PublicKey } = await import("@solana/web3.js");
  const { callRpc } = await import("./tools/rpc.js");
  const { getWalletAddress } = await import("./tools/wallet.js");
  const wallet = getWalletAddress();
  if (!wallet) return 0;
  for (const { rec, isBackfill } of plan.items) {
    const attempts = isBackfill
      ? (_closeAuditBackfillAttempts.get(rec.position) ?? 0) + 1
      : (rec.chain_audit?.version === CLOSE_AUDIT_VERSION ? (rec.chain_audit?.attempts ?? 0) : 0) + 1;
    const tag = `${rec.pool_name || rec.position.slice(0, 8)} ${String(rec.position).slice(0, 8)}`;
    // Q2: the identity of the record evaluated here — the writers refuse a newer record of the same
    // address pushed while the reads below run (nothing written, attempts unchanged, not counted).
    const recordedAt = rec.recorded_at;
    const recordChanged = (stored) => {
      if (stored !== PERF_RECORD_CHANGED) return false;
      log("close_audit", `[CLOSE_AUDIT] ${tag}: the record changed while it was being audited — verdict not written, will be audited again`);
      return true;
    };
    try {
      // A pool that is not SOL-quoted gets a non-verdict before any chain read (close-audit.js).
      const notSolQuoted = nonSolQuotedReason(rec) != null;
      const flows = notSolQuoted ? null : await fetchCloseFlows({
        rpc: (fn) => callRpc(fn, { method: "closeAudit" }), PublicKey, wallet,
        positionAddress: rec.position, baseMint: rec.base_mint, buySignature: runupBuySignature(rec),
      });
      const verdict = notSolQuoted ? nonSolQuotedVerdict() : flows ? evaluateCloseAudit(rec, flows) : { status: "no_data" };
      const scope = walletScopeNote(verdict.net_sol_whole_life, verdict.pre_adoption_sol); // "" unless rebased
      // the position's exact on-chain window, for the group audit's grouping
      const txWindow = flows ? { t0: flows.first_position_tx_time, t1: flows.last_position_tx_time } : null;
      if (isBackfill) {
        // A backfill re-audit is the one picked by getCloseAuditBackfillQueue (older than the
        // normal queue's 24 h, stale version). It never alerts per record: the stored verdict
        // carries a `backfill` stamp and one summary is sent when the backfill completes.
        const was = `was v${rec.chain_audit?.version ?? "?"} ${rec.chain_audit?.status ?? "?"}`;
        const outcome = backfillOutcome(flows, verdict, attempts);
        if (outcome === "retry") {
          _closeAuditBackfillAttempts.set(rec.position, attempts);
          log("close_audit", `[CLOSE_AUDIT] backfill ${tag}: ${verdict.why || "short read"} — retry (${attempts}/3)`);
        } else if (outcome === "keep") {
          if (recordChanged(markCloseAuditBackfillChecked(rec.position, CLOSE_AUDIT_VERSION, { recordedAt }))) continue;
          _closeAuditBackfillProcessed++;
          log("close_audit", `[CLOSE_AUDIT] backfill ${tag}: ${verdict.why || "wallet history not readable"} — stored verdict kept (${was})`);
        } else {
          const stored = recordCloseAuditBackfill(rec.position, { ...verdict, attempts: 1, version: CLOSE_AUDIT_VERSION }, { txWindow, recordedAt });
          if (recordChanged(stored)) continue;
          _closeAuditBackfillProcessed++;
          log("close_audit", `[CLOSE_AUDIT] backfill ${verdict.status} ${tag}${verdict.booked_sol != null ? `: booked ◎${verdict.booked_sol} vs wallet ◎${verdict.net_sol}${scope} (diff ◎${verdict.diff_sol})` : ""}${verdict.why ? ` — ${verdict.why}` : ""} (${was}; ${stored?.backfill?.changed ? `changed, ledger ◎${stored.backfill.ledger_delta_sol}` : "unchanged"}; no alert)`);
        }
        continue;
      }
      const repeat = isRepeatVerdict(rec.chain_audit ? { ...rec.chain_audit } : null, verdict);
      const reRead = reReadNote(rec.chain_audit?.status, rec.chain_audit?.version, verdict.status, CLOSE_AUDIT_VERSION);
      const stored = recordCloseAudit(rec.position, { ...verdict, attempts, version: CLOSE_AUDIT_VERSION }, { force: true, txWindow, recordedAt });
      if (recordChanged(stored)) continue;
      if (verdict.status === "mismatch") {
        log("close_audit", `[CLOSE_AUDIT] MISMATCH ${tag}: booked ◎${verdict.booked_sol} vs wallet ◎${verdict.net_sol}${scope} (diff ◎${verdict.diff_sol}, tolerance ◎${verdict.tolerance_sol}, ${verdict.tx_count} txs)${repeat ? " — unchanged from the stored verdict, no alert" : ""}`);
        const applied = stored?.applied === true;
        // a re-audit that finds the same mismatch to the figure was already reported
        if (!repeat) sendHTML(`🧾 <b>Close audit mismatch</b>\n${escapeHTML(rec.pool_name || "?")}: booked ◎${verdict.booked_sol} but the wallet's on-chain flows net ◎${verdict.net_sol}${scope} (difference ◎${verdict.diff_sol}, tolerance ◎${verdict.tolerance_sol}).\n${applied ? "The record's net result now uses the wallet figure." : "Too large to apply automatically — the record is unchanged and worth a look."}${reRead}`).catch(() => {});
      } else {
        log("close_audit", `[CLOSE_AUDIT] ${verdict.status} ${tag}${verdict.booked_sol != null ? `: booked ◎${verdict.booked_sol} vs wallet ◎${verdict.net_sol}${scope} (diff ◎${verdict.diff_sol})` : ""}${verdict.why ? ` — ${verdict.why}` : ""}`);
      }
    } catch (e) {
      if (isBackfill) {
        // An RPC failure never overwrites a stored verdict: retry, then keep it.
        _closeAuditBackfillAttempts.set(rec.position, attempts);
        if (attempts >= 3 && !recordChanged(markCloseAuditBackfillChecked(rec.position, CLOSE_AUDIT_VERSION, { recordedAt }))) _closeAuditBackfillProcessed++;
        log("close_audit_warn", `[CLOSE_AUDIT] backfill ${tag}: ${e.message} (attempt ${attempts}/3${attempts >= 3 ? ", stored verdict kept" : ""})`);
        continue;
      }
      if (recordChanged(recordCloseAudit(rec.position, { status: attempts >= 3 ? "error" : "pending", attempts, version: CLOSE_AUDIT_VERSION, error: String(e.message).slice(0, 160) }, { force: true, recordedAt }))) continue;
      log("close_audit_warn", `[CLOSE_AUDIT] ${rec.pool_name || rec.position.slice(0, 8)}: ${e.message} (attempt ${attempts}/3)`);
    }
  }
  return plan.items.length;
}

/**
 * Max-hold counterfactual capture (max-hold.js, 2026-11-07): for up to 2 closed bot records per
 * management cycle (not adopted, not a rebalance leg, never held, closed 10 min … 14 d ago) that
 * lack `max_hold_cf`, read the position's own price_ticks and store what closing at each grid
 * age would have changed — the evolver's signal. Detached from the cycle (never awaited, one run
 * at a time), so it can never delay a close. Under the json backend there are no ticks and the
 * record is stamped { unavailable: "no_ticks" }. A failed read is retried on the next cycles, at
 * most 3 times, then stamped { unavailable: "read_error: …" }.
 */
let _maxHoldCfInFlight = false;
const _maxHoldCfAttempts = new Map();
async function runMaxHoldCfCapture() {
  if (_maxHoldCfInFlight) return;
  _maxHoldCfInFlight = true;
  try {
    for (const rec of maxHoldCfQueue(getAllPerformance() || [], { limit: 2 })) {
      const tag = `${rec.pool_name || "?"} ${String(rec.position).slice(0, 8)}`;
      try {
        const ticks = await getPositionTickPath(rec.position, maxHoldCfTickWindow(rec) || {});
        const cf = computeMaxHoldCf(rec, ticks);
        // Q2: not written on a newer record of the address — then nothing is logged (the next pass
        // does not select this record again: maxHoldCfQueue skips an older duplicate)
        const stored = recordMaxHoldCf(rec.position, cf, { recordedAt: rec.recorded_at });
        _maxHoldCfAttempts.delete(rec.position);
        if (!stored) continue;
        const cells = cf.grid ? Object.entries(cf.grid).filter(([, c]) => c.affected).map(([T, c]) => `${T}:${c.delta_sol >= 0 ? "+" : ""}${c.delta_sol}`) : [];
        log("max_hold", `[MAX_HOLD_CF] ${tag}: ${cf.unavailable ? `unavailable (${cf.unavailable})` : `${cf.ticks} ticks, affected ${cells.length ? cells.join(" ") : "none"}`}`);
      } catch (e) {
        const attempts = (_maxHoldCfAttempts.get(rec.position) ?? 0) + 1;
        _maxHoldCfAttempts.set(rec.position, attempts);
        if (attempts >= 3) {
          recordMaxHoldCf(rec.position, { version: MAX_HOLD_CF_VERSION, computed_at: new Date().toISOString(), unavailable: `read_error: ${String(e.message).slice(0, 120)}`, source: "price_ticks" }, { recordedAt: rec.recorded_at });
          _maxHoldCfAttempts.delete(rec.position);
        }
        log("max_hold", `[MAX_HOLD_CF] ${tag}: ${e.message} (attempt ${attempts}/3${attempts >= 3 ? ", stamped unavailable" : ""})`);
      }
    }
  } finally {
    _maxHoldCfInFlight = false;
  }
}

/**
 * Efficiency review Q2 (2026-12-01): end-of-cycle maintenance is split in two.
 *
 * runPostCloseTxMaintenance — the part that can SEND transactions (the dust sweep, which also
 * sells the deferred exit-swap remainders and reclaims empty token accounts). It stays inside the
 * management cycle, under `_managementBusy`, so the poller, the opportunity poll, the skimmer and a
 * dashboard close still cannot start alongside it — exactly as before. Same cadence counter.
 *
 * runPostCloseReadMaintenance — reads + perf-record writes only (post-close probes, the max-hold
 * counterfactual, the close audits, the group audit). It runs after the cycle has released
 * `_managementBusy`, through the single-flight `_postCloseReads` (management-tail.js), so the PnL
 * poller keeps reading positions and running the exit rules while it runs. It used to hold the
 * flag for 25–100 s at cycle boundaries.
 */
/** With the always-on poller a close can run beside a reconciliation: an account that is gone then proves nothing (null = ask later). */
function reconcileDeps() {
  if (!_alwaysOn) return {};
  return { deps: { isPositionAccountLive: async (addr) => { const live = await isPositionAccountLive(addr); return _exitWatch.busy(addr) || walletOps.holds(CAPITAL) ? null : live; } } };
}

let _dustSweep = null;
async function runPostCloseTxMaintenance({ closedCount = 0, alwaysOn = false } = {}) {
  _mgmtCycleCount++;
  if (config.management.dustSweepEnabled && (closedCount > 0 || _mgmtCycleCount % 10 === 1)) {
    if (alwaysOn) {
      // Beside the cycle, one at a time: a slow sale must not hold up the next cycle's TVL and flow rules.
      _dustSweep ??= sweepWalletDust({ skipMint: (mint) => isMintClosing(mint) || walletOps.holds(mintKey(mint)) })
        .catch((e) => log("cron_warn", `Dust sweep failed (non-fatal): ${e.message}`)).finally(() => { _dustSweep = null; });
      return;
    }
    _managementPhase = "dust_sweep"; // poll-gap cause label only
    try { await sweepWalletDust({ skipMint: isMintClosing }); }
    catch (e) { log("cron_warn", `Dust sweep failed (non-fatal): ${e.message}`); }
    finally { _managementPhase = null; }
  }
}

async function runPostCloseReadMaintenance() {
  if (config.management.postCloseProbeEnabled) {
    try { await runPostCloseProbes(); }
    catch (e) { log("probe_warn", `Post-close probe pass failed (non-fatal): ${e.message}`); }
  }
  {
    const mh = maxHoldConfig(config.management);
    if (mh.mode !== "off" || mh.evolveMode !== "off") {
      runMaxHoldCfCapture().catch((e) => log("max_hold", `[MAX_HOLD_CF] pass failed (non-fatal): ${e.message}`));
    }
  }
  if (config.management.closeAuditEnabled !== false) {
    let individual = 0;
    try { individual = (await runCloseAudits()) || 0; }
    catch (e) { individual = 1; log("close_audit_warn", `[CLOSE_AUDIT] pass failed (non-fatal): ${e.message}`); }
    // Groups come after fresh closes and the backfill: only in a cycle those left idle.
    if (!individual) {
      try { await runCloseAuditGroups(); }
      catch (e) { log("close_audit_warn", `[CLOSE_AUDIT_GROUP] pass failed (non-fatal): ${e.message}`); }
    }
  }
}

// One maintenance read pass at a time: a cycle that finds the previous cycle's pass still running
// does not start another (rate-limited [MAINTENANCE] line). Not started while shutdown drains.
const _postCloseReads = createPostCloseReads({
  run: runPostCloseReadMaintenance,
  log: (line) => log("cron", line),
  isDraining,
});

/**
 * Group audit (close-audit-group.js, 2026-10-12): positions of one token whose lifetimes
 * overlap get no individual verdict (a sibling's swaps cannot be split out), but the GROUP's
 * wallet total is attributable. Runs only in a cycle where the individual audits and the
 * backfill had nothing to do. Per cycle: groups with a stored wallet total are re-allocated
 * without a chain read (at most 3 writes), and ONE group is read from the chain, at most
 * GROUP_READS_PER_CYCLE transactions — a larger group continues next cycle from the session.
 * A group that waits (an open position in the token, a member too young or not yet audited)
 * is decided from the records and the position registry: no chain read.
 */
// The largest group of the 14-day dry run (CRAWL, 10 positions) needed 159 reads: two cycles.
const GROUP_READS_PER_CYCLE = 150;
const GROUP_HORIZON_DAYS = 45;
const _closeAuditGroupSession = {};

async function runCloseAuditGroups() {
  const mode = config.management.closeAuditGroupMode;
  if (process.env.DRY_RUN === "true" || modeFor("closeAuditGroupMode", mode, { fallback: "off" }) === "off") return;
  const { runGroupAuditCycle } = await import("./close-audit-group.js");
  await runGroupAuditCycle({
    mode, since: config.management.closeAuditGroupSince || null,
    horizonDays: GROUP_HORIZON_DAYS, maxReads: GROUP_READS_PER_CYCLE, session: _closeAuditGroupSession,
    getRecords: () => getAllPerformance() || [],
    getPositions: () => getTrackedPositions(false),
    store: { recordGroup: recordCloseAuditGroup, notePending: noteCloseAuditGroupPending, noteWindows: noteCloseAuditTxWindows, clearGroup: clearCloseAuditGroup },
    // resolved only when a group is actually read from the chain
    chain: async () => {
      const { PublicKey } = await import("@solana/web3.js");
      const { callRpc } = await import("./tools/rpc.js");
      const { getWalletAddress } = await import("./tools/wallet.js");
      const wallet = getWalletAddress();
      return wallet ? { rpc: (fn) => callRpc(fn, { method: "closeAuditGroup" }), PublicKey, wallet } : null;
    },
    log: (line, warn = false) => log(warn ? "close_audit_warn" : "close_audit", line),
    send: (html) => sendHTML(html).catch(() => {}),
    escape: escapeHTML,
  });
}

/**
 * Execute the actions decided by the deterministic rules. CLOSE/CLAIM run directly
 * via executeTool (no LLM) — preserving all post-effects (notify, auto-swap,
 * recordPerformance, decision-log, HiveMind). INSTRUCTION positions (free-text
 * condition) and REVIEW positions (health-alert judgment) — which JS can't evaluate —
 * are handed to the MANAGER LLM. Returns a one-line-per-position result string.
 */
// Tools whose execution means the cycle actually changed position/on-chain state
// (as opposed to read-only judgment). Used to decide whether the cycle's Telegram
// finalize must be a NEW, notifying message instead of a silent bubble edit.
const STATE_CHANGING_TOOLS = new Set(["close_position", "claim_fees", "swap_token"]);

// Exit urgency (may skip closePosition's redundant pre-close claim, fastCloseSkipClaim)
// travels on the exit object itself (`urgent`, stamped by state.js finalizeExit) —
// the single evaluator is the only source of exit objects (the crash / rug fast paths that
// built the same shape in the poller were removed 2026-12-06).
const EXIT_LABEL = {
  young_stop: "Young stop", stop_loss: "Stop loss", trailing_tp: "Trailing TP", take_profit: "Take profit",
  round_trip: "Round-trip harvest", pumped_above: "Pumped above", unfilled_above: "Unfilled ladder",
  oor_below: "OOR below", oor_above: "OOR above", low_yield: "Low yield", surge_decay: "Surge decay",
  toxic_conversion: "Toxic conversion", crash: "Crash fast-path", tvl_floor: "TVL floor",
  hold_limit: "Thin-pool hold limit", probation_stop: "First-entry probation", max_hold: "Max hold",
  close_resume: "Finishing a half-finished close", flow_guard: "Flow guard", hold_take_profit: "Take profit on HOLD", grace_backstop: "Grace backstop stop",
  agent: "Position agent",
};
// A rate-limited RPC close should not be retried on every 5-second PnL tick.
// Keep this in-process because it is only a safety valve for a transient
// provider outage; a restart naturally gives the endpoint health pool a fresh
// chance while exponential backoff prevents a live failure storm.
const _closeRetryState = new Map();
const CLOSE_RETRY_INITIAL_MS = 30_000;
const CLOSE_RETRY_MAX_MS = 5 * 60_000;

/**
 * The half-finished close to continue now, or null (close-resume.js). Not due while the rate-limit
 * back-off of its last close runs: executeManagementActions would not send it. The try is counted and
 * announced there, when the close is really sent.
 * @returns {{ row: { position, pool, pair }, exit: object } | null}
 */
function takeCloseResume(positions) {
  const guardArmed = flowGuardMode(config.management) === "armed";
  const open = (positions || []).filter((pos) => pos?.close_in_progress && !dropRevokedCloseResume(pos.position, guardArmed));
  const pos = dueCloseResume(open, { inFlight: isPositionCloseInFlight, retryAt: (addr) => _closeRetryState.get(addr)?.retryAt });
  const marker = pos && noteCloseResumeAttempt(pos.position); // the stamp for the HOLD guards
  if (!marker) return null;
  return { row: { position: pos.position, pool: pos.pool, pair: pos.pool_name || pos.position.slice(0, 8) }, exit: buildCloseResumeExit(marker) };
}

/** The close of a half-closed position is being sent: count it, log it, tell the operator the first time. */
function announceCloseResume(position) {
  const marker = noteCloseResumeAttempt(position, { sent: true });
  if (!marker) return;
  const pos = getTrackedPosition(position);
  const pair = pos.pool_name || position.slice(0, 8);
  log("close", `[CLOSE_RESUME] ${pair}: try ${marker.attempts} to finish the close started ${marker.started_at} (${marker.landed} of ${marker.total} transactions landed): ${marker.reason}`);
  if (marker.attempts === 1) {
    sendHTML(`⚠️ <b>Close stopped half-way</b> — ${tagPair(`<code>${escapeHTML(pair)}</code>`, pos)}\n${marker.landed} of ${marker.total} transactions landed; part of the position is already in the wallet. Finishing the close now (/hold stops it).\n<i>${escapeHTML(marker.reason)}</i>`).catch(() => {});
  }
}

/** Poller: continue a half-finished close when one is due. Runs after the tick's other work. */
async function finishHalfClosed() {
  const resume = takeCloseResume(getTrackedPositions(true));
  if (!resume) return;
  const { row, exit } = resume;
  const releaseManagementFlag = _managementFlag.take("poller_close_resume");
  try {
    const rpt = await executeManagementActions([row], new Map([[row.position, await buildExitAction(row, exit)]]), {});
    if (getTrackedPosition(row.position)?.closed) clearPriceHistory(row.position);
    log("state", `[PnL poll] ${row.pair}: ${rpt || "closed"}`);
  } catch (e) {
    noteCloseResumeFailed(row.position, e.message);
    log("cron_error", `Resumed close failed: ${e.message}`);
  } finally {
    releaseManagementFlag();
  }
}

/** The same with the always-on poller: beside the ticks, in the position's exit slot. */
function resumeHalfClosedBeside() {
  const resume = takeCloseResume(getTrackedPositions(true).filter((r) => !_exitWatch.busy(r.position)));
  if (!resume) return;
  const { row, exit } = resume;
  _exitWatch.dispatch(row.position, `unfinished close of ${row.pair}`, async () => {
    try {
      const rpt = await executeManagementActions([row], new Map([[row.position, await buildExitAction(row, exit)]]), {});
      if (getTrackedPosition(row.position)?.closed) clearPriceHistory(row.position);
      log("state", `[PnL poll] ${row.pair}: ${rpt || "closed"}`);
    } catch (e) {
      noteCloseResumeFailed(row.position, e.message);
      log("cron_error", `Resumed close failed: ${e.message}`);
    }
  });
}

const CYCLE_ACTIONS_WAIT_MS = 45_000;
const _judging = new Set(); // positions the management model is judging now
let _lastJudgment = null;   // { at, text, took }: shown once in the next cycle's report
/**
 * The actions of a management cycle with the always-on poller: each position on its own, beside the others and the
 * poller; the cycle waits at most 45 s for its report and never for the model. An exit already holds its position's
 * slot (exitMap); a kept cash-out takes it here. A claim takes none, so the position's rules keep running.
 */
async function runCycleActionsBeside(actionPositions, actionMap, exitMap, { liveMessage, cur, onStateChange }) {
  const opts = { liveMessage: boundedLive(liveMessage), cur, onStateChange };
  const model = actionPositions.filter((p) => ["INSTRUCTION", "REVIEW"].includes(actionMap.get(p.position).action));
  const runs = actionPositions.filter((p) => !model.includes(p)).map((p) => {
    const act = actionMap.get(p.position);
    if (act.action === "CLAIM" && _exitWatch.busy(p.position)) return Promise.resolve(`${p.pair}: an exit is being executed`);
    const release = act.action === "CLAIM" ? () => {} : exitMap.releaseOf(p.position) ?? _exitWatch.claim(p.position, `${act.action} of ${p.pair} (management cycle)`);
    if (!release) return Promise.resolve(`${p.pair}: an exit is already being executed`);
    const run = executeManagementActions([p], new Map([[p.position, act]]), opts)
      .catch((e) => { log("cron_error", `Management action failed for ${p.pair}: ${e.message}`); return `${p.pair}: failed — ${escapeHTML(e.message)}`; })
      .finally(() => { release(); if (act.action === "CLOSE") clearPriceHistory(p.position); });
    return atMost(run, CYCLE_ACTIONS_WAIT_MS).then((r) => (r.done ? r.value : `${p.pair}: still running`));
  });
  if (model.length) judgeBeside(model, actionMap, cur);
  const lines = await Promise.all(runs);
  if (model.length) lines.push(`${model.map((p) => p.pair).join(", ")}: with the model`);
  return lines.filter(Boolean).join("\n");
}
/** The management model judges notes and health alerts, detached: it holds nothing while it thinks. */
function judgeBeside(positions, actionMap, cur) {
  for (const p of positions) _judging.add(p.position);
  let acted = false;
  const llmTiming = createLlmTiming();
  executeManagementActions(positions, actionMap, {
    cur, llmTiming, onStateChange: () => { acted = true; },
    judgmentGate: createJudgmentGate(getTrackedPositions(true), peekTrackedPosition, (l) => log("cron", l)),
  })
    .then((text) => {
      if (!text) return;
      log("cron", `Management review: ${stripThink(text).slice(0, 500)}`);
      if (acted && telegramEnabled()) sendHTML(withLlmTook(`🔄 <b>Management review</b>\n\n${markdownToTelegramHTML(stripThink(text))}`, llmTiming.took())).catch(() => {});
      else _lastJudgment = { at: Date.now(), text: stripThink(text), took: llmTiming.took() };
    })
    .catch((e) => log("cron_error", `Management review failed: ${e.message}`))
    .finally(() => { for (const p of positions) _judging.delete(p.position); });
}

/** What tools/executor.js asks when a close's turn has come (exitRulesAlwaysOn = enforce only: a close may wait there). */
function _closeContext(addr, act, cashNow = false) {
  const decided = act.llm_took ? { llmTook: act.llm_took } : {}; // a model decided this close: for its notice
  if (!walletOps.enforced()) return act.llm_took ? [decided] : [];
  const resume = act.rule === "close_resume"; // part of the position is already sold: never given back, whatever family began it
  const soft = !cashNow && !resume && (agentFamilyClass(act.family) === "soft" || act.family === "harvest" || act.family === "agent");
  const seq = act.family === "agent" ? getTrackedPosition(addr)?.agent_seq : null;
  const changed = resume ? () => {
    dropRevokedCloseResume(addr, flowGuardMode(config.management) === "armed");
    const row = getTrackedPosition(addr);
    return row && !row.closed && !row.close_in_progress ? "the unfinished close was stopped (HOLD, hands-off or flow guard) while it waited" : null;
  } : act.hold_override === "position_agent" ? () => _closeRunner.restamp(addr)
    : seq != null ? () => (getTrackedPosition(addr)?.agent_seq === seq ? null : "the position changed while its close waited") : null;
  // A half-finished close: the try counts, and its HOLD stamp is renewed, only now that it is sent.
  const atTurn = getTrackedPosition(addr)?.close_in_progress ? () => {
    const no = changed?.() ?? null;
    if (!no) announceCloseResume(addr);
    return no;
  } : changed;
  return [{ softExit: soft, ...(atTurn ? { atTurn } : {}), ...decided }];
}

/**
 * toolGate of the management model when it judges beside everything else: it answers up to minutes after the
 * question, so its close or claim runs only on a position that is still the one it was asked about.
 */
export function createJudgmentGate(openRows, getRow, logLine = () => {}) {
  const print = (r) => (r && !r.closed ? JSON.stringify([r.bin_range?.min, r.bin_range?.max, r.amount_sol, r.straddle_count || 0, r.rebalance_count || 0, r.in_place_rerange_count || 0, r.adopted_at ?? null, r.hold_mode === true, r.instruction ?? null]) : null);
  const asked = new Map(openRows.map((r) => [r.position, print(r)]));
  return (name, run, args) => {
    if (!["close_position", "claim_fees", "rebalance_position"].includes(name)) return run();
    const addr = String(args?.position_address ?? "").trim();
    const changed = () => (!asked.has(addr) ? "this position was not open when the question was asked"
      : asked.get(addr) === print(getRow(addr)) ? null : "the position has changed since the question (closed, re-ranged, topped up, or its note or HOLD changed)");
    const no = changed();
    if (!no) return run({ atTurn: changed });
    logLine(`Management review: ${name} on ${addr.slice(0, 8)} refused — ${no}`);
    return { success: false, blocked: true, error: `${no}. Nothing was executed; it is judged again next cycle.` };
  };
}

async function executeManagementActions(actionPositions, actionMap, { liveMessage = null, cur = "$", onStateChange = null, onStraddleResult = null, onAlreadyClosed = null, judgmentGate = null, llmTiming = createLlmTiming() } = {}) {
  const lines = [];
  // Fired as soon as this cycle does something that changes on-chain/position
  // state (close/flip/claim). The caller uses it to finalize the cycle with a
  // NEW Telegram message instead of a silent in-place edit — an edit produces no
  // push notification, so mechanical closes were landing unannounced.
  const markStateChanged = () => { try { onStateChange?.(); } catch { /* never break the cycle on a notify concern */ } };
  // INSTRUCTION (free-text condition) and REVIEW (health-alert judgment) need the LLM;
  // CLOSE/CLAIM run mechanically.
  const llmActions = new Set(["INSTRUCTION", "REVIEW"]);
  const llmPositions = [];

  const mechanical = actionPositions.filter(p => !llmActions.has(actionMap.get(p.position).action));
  if (mechanical.length) {
    log("cron", `Management: executing ${mechanical.length} mechanical action(s) — no LLM`);
  }

  for (const p of actionPositions) {
    const act = actionMap.get(p.position);
    const heldNow = getTrackedPosition(p.position);
    // Position agent: a latched rule exit may close a position while this cycle runs.
    if (act.action !== "STAY" && _agentHooks.running() && (heldNow?.closed || isPositionCloseInFlight(p.position))) {
      lines.push(`${p.pair}: ${heldNow?.closed ? "closed meanwhile" : "a close is already running"}`);
      continue;
    }
    // HOLD suppresses every automatic action except a close carrying a fresh confirmation of
    // the TVL exit or the thin-pool hold limit (hold-override.js — one authorisation for both).
    const holdOverride = act.action === "CLOSE" && holdOverrideActive(heldNow, config.management, act.hold_override);
    // Operator hands-off (hands-off.js): only STAY and CLAIM for this held position (fee claims
    // run, operator 2026-11-27) — no close (holdOverrideActive is false for the TVL exit and the
    // thin-pool limit; only an operator-armed flow guard passes), no straddle.
    if (handsOffActive(heldNow) && act.action !== "STAY" && act.action !== "CLAIM" && !holdOverride) {
      log("safety_block", `Automatic ${act.action.toLowerCase()} suppressed for ${p.pair}: hands-off until ${handsOffUntilLabel(heldNow.hands_off_until)} (operator)`);
      lines.push(p.pair + ": " + act.action.toLowerCase() + " suppressed — hands-off");
      continue;
    }
    if (heldNow?.hold_mode === true && act.action !== "CLAIM" && act.action !== "STAY" && !holdOverride) {
      log("safety_block", "Automatic " + act.action.toLowerCase() + " suppressed for " + p.pair + ": operator HOLD is active");
      lines.push(p.pair + ": " + act.action.toLowerCase() + " suppressed — On Hold");
      continue;
    }
    if (llmActions.has(act.action)) { llmPositions.push(p); continue; }

    let cashNow = false;
    if (act.action === "STRADDLE") {
      // Harvest → straddle (operator technique): rebalance_position with straddle=true.
      // Refused before the close (executor gates: pool validation, chain depth) → plain
      // close below. Aborted after the close → the leg is already cash; nothing to do.
      markStateChanged();
      const sp = act.straddle || {};
      const sctx = { pair: p.pair, reason: act.reason, key: `straddle:${p.position}` };
      await liveMessage?.toolStart("rebalance_position", sctx);
      const res = await executeTool("rebalance_position", {
        position_address: p.position,
        target_strategy: sp.shape || "spot",
        bins_below: sp.bins ?? 34,
        bins_above: sp.bins ?? 34,
        straddle: true,
        straddle_ratio: sp.ratio ?? 0.5,
        straddle_max_impact_pct: sp.maxImpactPct ?? 3,
        in_place: sp.inPlace !== false,
        ...(sp.binsBelow != null ? { straddle_bins_below: sp.binsBelow, straddle_bins_above: sp.binsAbove } : {}), // range chosen by the model
        lane: "straddle",
        reason: `harvest straddle: ${act.reason}`,
      }, ...(act.llm_took ? [{ llmTook: act.llm_took }] : [])).catch((e) => ({ error: e.message }));
      onStraddleResult?.(res); // straddle-decision.js: before a refused straddle is closed to cash below
      const ok = res?.success !== false && !res?.error && !res?.blocked;
      await liveMessage?.toolFinish("rebalance_position", res, ok, sctx);
      if (ok) {
        lines.push(`${p.pair}: harvest → straddle${res.in_place ? " in place" : ""} ${res.bin_range?.min}..${res.bin_range?.max} (${res.strategy}, ◎${Number(res.amount_sol || 0).toFixed(3)} + ${res.amount_x} base)${res.in_place ? "" : ` → ${String(res.position || "").slice(0, 8)}`}`);
        continue;
      }
      if (res?.in_place && res?.position_intact) {
        const next = straddleFailureNextStep(res);
        if (next === "keep") {
          lines.push(res.external_change
            ? `${p.pair}: straddle failed at stage ${res.stage} — the position was re-ranged by another transaction just before ours (e.g. a Meteora-UI rebalance); kept as it is (${res.error})`
            : `${p.pair}: straddle ${res.aborted ? "aborted" : "failed"} at stage ${res.stage} — position intact (${res.error})`);
          continue;
        }
        // Refused before anything was sent, or stopped after stage A re-ranged the account:
        // the harvest cashes out. A SOL-only half ladder re-centred at the top is not kept.
        log("straddle", `[STRADDLE] ${p.pair}: ${next === "close_untouched" ? "refused before stage A" : `stopped at stage ${res.stage} after the re-range`} (${res.error}) — closing to cash`);
        cashNow = next !== "close_untouched"; // a re-ranged half ladder is closed however long it waits
        act.reason = `${act.reason} (straddle ${next === "close_untouched" ? "refused" : "stopped"}: ${res.error})`;
      } else if (res?.closed_leg) {
        lines.push(`${p.pair}: straddle aborted after the close — cashed out (${res.error || res.reason})`);
        continue;
      } else {
        log("straddle", `[STRADDLE] ${p.pair}: rebalance refused before the close (${res?.error || res?.reason}) — closing to cash`);
      }
      act.action = "CLOSE";
    }

    if (act.action === "CLOSE") {
      const reason = cashHarvestReason(act.reason, act.family) || (act.rule ? `Rule ${act.rule}` : "rule close");
      const retryState = _closeRetryState.get(p.position);
      if (retryState && Date.now() < retryState.retryAt) {
        const waitSeconds = Math.ceil((retryState.retryAt - Date.now()) / 1000);
        lines.push(`${p.pair}: close deferred — RPC retry backoff (${waitSeconds}s)`);
        continue;
      }
      markStateChanged(); // announce even if the close ultimately fails — a failed close matters too
      const closeCtx = { pair: p.pair, reason, key: `close:${p.position}` };
      await liveMessage?.toolStart("close_position", closeCtx);
      if (heldNow?.close_in_progress && !walletOps.enforced()) announceCloseResume(p.position); // enforced: at its turn (_closeContext)
      act.on_close?.before(); // straddle-decision.js: a kept cash-out records whether its close completed
      const res = await executeTool("close_position", {
        position_address: p.position,
        reason,
        urgent: act.urgent === true,
        exit_context: act.exit_context || null,
        ...(holdOverride ? { hold_override: act.hold_override } : {}),
      }, ..._closeContext(p.position, act, cashNow)).catch(e => ({ error: e.message }));
      if (res?.deferred) { // it waited behind another operation (wallet-ops.js); nothing was sent
        act.on_close?.after(res.error, res);
        await liveMessage?.toolFinish("close_position", res, false, closeCtx);
        lines.push(`${p.pair}: close ${escapeHTML(res.error)}`);
        continue;
      }
      const ok = (res?.success !== false && !res?.error && !res?.blocked) || res?.already_closed === true;
      if (res?.already_closed) onAlreadyClosed?.();
      act.on_close?.after(ok && !res?.already_closed ? null : String(res?.error || res?.reason || "unknown"), res);
      await liveMessage?.toolFinish("close_position", res, ok, closeCtx);
      if (ok) {
        _closeRetryState.delete(p.position);
      } else {
        const errorText = String(res?.error || res?.reason || "");
        _agentHooks.closeFailed(p.position, act.family, errorText);
        const stuck = noteCloseResumeFailed(p.position, errorText); // half-finished close: when to try next (no-op otherwise)
        if (stuck) {
          sendHTML(`🚨 <b>Close still not finished</b> — ${tagPair(`<code>${escapeHTML(p.pair)}</code>`, heldNow)}\n${stuck.attempts} more tries since ${fmtWib(stuck.started_at, "datetime")}, ${stuck.landed} of ${stuck.total} transactions landed. Last error: ${escapeHTML(stuck.last_error)}. The bot keeps trying; /hold stops it.`).catch(() => {});
        }
        const rateLimited = /429|too many requests|rate.?limit|rpc/i.test(errorText);
        if (rateLimited || res?.chain_blocked) { // chain_blocked: the DLMM Pro program refuses the close
          const delayMs = Math.min(
            retryState?.delayMs ? retryState.delayMs * 2 : CLOSE_RETRY_INITIAL_MS,
            CLOSE_RETRY_MAX_MS,
          );
          _closeRetryState.set(p.position, { retryAt: Date.now() + delayMs, delayMs });
          log("cron_warn", `[CLOSE_BACKOFF] ${p.pair}: ${res?.chain_blocked ? "close refused by the chain" : "RPC/rate-limit failure"}; retrying in ${Math.round(delayMs / 1000)}s`);
        }
      }
      // escapeHTML: these lines land in a parse_mode=HTML Telegram message, and close
      // reasons routinely contain "<=" (e.g. "stop loss: pnl -20.71% <= limit -15.00%").
      // Telegram reads that as a malformed tag and 400s the send; telegram.js then
      // retries as raw plain text, so nothing was lost — but the message arrived
      // unformatted. 37 sends degraded this way between 2026-06-22 and 07-25.
      lines.push(`${p.pair}: ${res?.already_closed ? "already closed" : ok ? `closed (${escapeHTML(reason)})` : `close FAILED — ${escapeHTML(res?.error || res?.reason || "unknown")}`}`);
    } else if (act.action === "CLAIM") {
      markStateChanged();
      const feeSol = p.unclaimed_fees_usd;
      const feeUsd = p.unclaimed_fees_true_usd;
      const feeStr = config.management.solMode
        ? `◎${Number(feeSol ?? 0).toFixed(4)}${feeUsd ? ` / $${Number(feeUsd).toFixed(2)}` : ""}`
        : `$${Number(feeSol ?? 0).toFixed(2)}`;
      const claimCtx = { pair: p.pair, detail: feeStr, feeSol, feeUsd, key: `claim:${p.position}` };
      await liveMessage?.toolStart("claim_fees", claimCtx);
      const res = await executeTool("claim_fees", { position_address: p.position }).catch(e => ({ error: e.message }));
      const ok = res?.success !== false && !res?.error && !res?.blocked;
      act.on_claim?.(ok ? null : String(res?.error || res?.reason || "unknown"));
      await liveMessage?.toolFinish("claim_fees", res, ok, claimCtx);
      lines.push(`${p.pair}: ${ok ? "fees claimed" : `claim FAILED — ${res?.error || res?.reason || "unknown"}`}`);
    }
  }

  // INSTRUCTION positions (free-text condition) and REVIEW positions (health alert fired)
  // need the LLM to judge — JS can't evaluate them.
  if (llmPositions.length > 0 && !_alwaysOn && _agentHooks.stopPending()) {
    // The model's answer would hold the management flag, and with it the poller, for its whole length.
    log("cron", `Management: ${llmPositions.length} position(s) not judged this cycle — a stop loss is waiting for the position agent`);
    lines.push(...llmPositions.map((p) => `${p.pair}: review next cycle (a stop is being watched)`));
  } else if (llmPositions.length > 0) {
    log("cron", `Management: ${llmPositions.length} position(s) need LLM judgment (instruction/review) — invoking LLM [model: ${config.llm.managementModel}]`);
    const actionBlocks = llmPositions.map((p) => {
      const act = actionMap.get(p.position);
      // Bin drift over the last ~30 min (10 snapshots at 3-min cycles) — gives the
      // LLM price direction/momentum, not just the current point-in-time bin.
      // Snapshots are per-pool; filter to THIS position so a redeploy into the
      // same pool can't splice another position's history into the trend.
      let driftLine = null;
      try {
        const snaps = getPoolSnapshots(p.pool).filter((s) => s.position === p.position && s.active_bin != null);
        if (snaps.length >= 2 && p.active_bin != null) {
          const back = snaps[Math.max(0, snaps.length - 10)];
          const drift = Number(p.active_bin) - Number(back.active_bin);
          const spanMin = Math.max(1, Math.round((Date.now() - new Date(back.ts).getTime()) / 60000));
          const dir = drift < 0 ? "falling" : drift > 0 ? "rising" : "flat";
          driftLine = `  bin_drift: ${drift >= 0 ? "+" : ""}${drift} bins over ${spanMin}m (${dir})`;
        }
      } catch { /* advisory only — never block the judgment prompt */ }
      return [
        `POSITION: ${p.pair} (${p.position})`,
        `  pool: ${p.pool}`,
        `  action: ${act.action}${act.reason ? ` (${act.reason})` : ""}`,
        `  pnl_pct (SOL basis): ${p.pnl_pct}%${p.pnl_pct_derived != null ? ` (incl_fees: ${p.pnl_pct_derived}%)` : ""} | unclaimed_fees: ${cur}${p.unclaimed_fees_usd} | value: ${cur}${p.total_value_usd} | fee_per_tvl_24h: ${p.fee_per_tvl_24h ?? "?"}%`,
        `  bins: lower=${p.lower_bin} upper=${p.upper_bin} active=${p.active_bin} | oor_minutes: ${p.minutes_out_of_range ?? 0}`,
        driftLine,
        p.health?.alerts?.length ? `  health_alerts: ${p.health.alerts.map((a) => a.message).join("; ")}` : null,
        p.pvp ? `  pvp_alert: rival ${p.pvp.rival_name} (${p.pvp.rival_mint.slice(0, 8)}…) has pool tvl=$${p.pvp.rival_tvl}, holders=${p.pvp.rival_holders}, fees=${p.pvp.rival_fees}SOL` : null,
        p.instruction ? `  instruction: "${p.instruction}"` : null,
      ].filter(Boolean).join("\n");
    }).join("\n\n");

    const { content } = await agentLoop(`
MANAGEMENT JUDGMENT REQUIRED — ${llmPositions.length} position(s)

${actionBlocks}

RULES:
- INSTRUCTION: evaluate the instruction condition against the live data. If MET → call close_position (it claims fees internally; do NOT call claim_fees first). If NOT met → HOLD, do nothing.
- REVIEW: a health alert fired (yield decay / fee-share dilution / volume death). Call get_position_pnl and judge: close_position ONLY if yield has genuinely vanished or the pool is dying; otherwise HOLD. Bias to hold.
- pvp_alert: a rival mint with the same symbol has emerged. This is informational — note it in your result but do NOT close solely for PVP. Only factor it if combined with other negatives (yield decay, OOR, etc).

After evaluating, write a brief one-line result per position.
    `, config.llm.maxSteps, [], "MANAGER", config.llm.managementModel, 2048, {
      decisionTrace: decisionFeed.managementTrace({ positions: llmPositions, actions: actionMap }),
      llmTiming,
      ...(judgmentGate ? { toolGate: judgmentGate } : {}),
      onToolStart: async ({ name, args: input }) => {
        const pair = input?.position_address ? actionPositions.find(p => p.position === input.position_address)?.pair : null;
        await liveMessage?.toolStart(name, { pair, key: input?.position_address ? `${name}:${input.position_address}` : name, covers: false });
      },
      onToolFinish: async ({ name, args: input, result, success }) => {
        // An LLM-judged INSTRUCTION/REVIEW position can be closed by the model
        // itself — treat that as state-changing too, so the cycle finalizes with
        // a real (notifying) message rather than a silent bubble edit.
        if (STATE_CHANGING_TOOLS.has(name)) markStateChanged();
        const pair = input?.position_address ? actionPositions.find(p => p.position === input.position_address)?.pair : null;
        await liveMessage?.toolFinish(name, result, success, { pair, key: input?.position_address ? `${name}:${input.position_address}` : name, covers: false });
      },
    });
    if (content) lines.push(content);
  }

  return lines.join("\n");
}

// silent: notify only when an action is needed (poll/trailing rechecks).
// quiet:  notify on action OR a change vs the last notified cycle (routine cron) —
//         suppresses the every-interval "all STAY" repeats.
// neither: always notify (manual /forcesync, explicit runs).
export async function runManagementCycle({ silent = false, quiet = false } = {}) {
  const alwaysOn = _alwaysOn != null; // one mode for the whole cycle: /pause and /resume can come in between
  if (!_managementBusy && (_commandCloseInFlight || busy)) _exitRulesShadow?.kept("management cycle", "chat or a close");
  if (_managementBusy || (!alwaysOn && (_commandCloseInFlight || busy))) return null;
  // Taken immediately after the check (check-and-take is one synchronous step: no second cycle can
  // pass the check meanwhile); released only by this cycle's own release, first thing in the finally.
  const releaseManagementFlag = _managementFlag.take("management_cycle");
  let mgmtReport = null;
  let positions = [];
  let liveMessage = null;
  let needsAction = [];
  let mgmtSig = null; // status+action+composition fingerprint for change detection
  let cycleFailed = false; // force-notify on error even in quiet mode
  // Set when this cycle closes/flips/claims. Such a cycle must finalize with a
  // NEW Telegram message (which pushes a notification) — the default in-place
  // bubble edit is silent, which is why real closes went unannounced.
  let stateChanged = false;
  // Set once the cycle has reached its post-close maintenance: the read part then starts AFTER
  // `_managementBusy` is released (releaseManagementCycle in the finally, efficiency review Q2).
  let maintenanceDue = false;
  const screeningCooldownMs = 5 * 60 * 1000;
  let exitMap = null; // released in the finally: with exitRulesAlwaysOn it holds the exit slots of its positions

  try {
    // Inside the try since 2026-12-01 (busy-flag.js), in their old order: a throw here releases the flag.
    timers.managementLastRun = Date.now();
    writeHeartbeat("management");
    // Position agent: an exit a rule latched and that is due goes before anything this cycle does.
    if (_agentHooks.running()) await (alwaysOn ? atMost(_closeRunner.runDue(getTrackedPositions(true)), 5_000) : _closeRunner.runDue(getTrackedPositions(true)));

    // Log heap usage and telemetry warning if > 70% of 2048MB
    const mem = process.memoryUsage();
    const heapUsedMb = Math.round(mem.heapUsed / 1024 / 1024);
    log("memory", `Heap usage: ${heapUsedMb} MB / 2048 MB (limit)`);
    if (heapUsedMb > 1433) {
      log("memory_warn", `Heap usage is high: ${heapUsedMb} MB (> 70% of limit)`);
      recordError("memory_warning", `High memory usage: ${heapUsedMb} MB`);
    }

    // Tag the model, mirroring the screening cycle line. Without it there is no
    // per-cycle record of which model handled a management decision — which matters
    // now that this role routes through the claude-cli backend, where a rate limit or
    // error_during_execution silently falls back to claudeCliFallbackModel.
    log("cron", `Starting management cycle [model: ${config.llm.managementModel}]`);
    if (!silent && telegramEnabled()) {
      // Reuse (edit) the previous management bubble when the chat still ends in
      // the rolling-bubble pair (mgmt or screening); start a fresh one if anything
      // else (deploy/close/alert, other processes) has posted since.
      const canReuse = _lastMgmtMsgId != null && isRollingBubbleLast();
      const opening = createLiveMessage("🔄 Management Cycle", "🔍 Scanning portfolio positions...", {
        role: "management",
        reuseMessageId: canReuse ? _lastMgmtMsgId : null,
      });
      if (alwaysOn) {
        // Telegram being slow must not hold up the rules only this cycle runs; a bubble that comes too late is ended.
        const opened = await atMost(opening.catch(() => null), 8_000);
        if (!opened.done) opening.then((late) => late?.finalize?.("Management cycle ran without a live report (Telegram was slow).")).catch(() => {});
        liveMessage = boundedLive(opened.value ?? null, 8_000);
      } else liveMessage = await opening;
      rememberRollingMessage("management", liveMessage?.getMessageId?.());
    }
    // Run-up purchases an earlier entry left open (runup-entry-deploy.js); nothing to do = no read.
    if (alwaysOn) await atMost(settlePendingRunupEntries(), 10_000); else await settlePendingRunupEntries();
    const proOpens = settlePendingProOpens(); // DLMM Pro opens that were not booked (own-opens.js); null = none
    if (proOpens) await (alwaysOn ? atMost(proOpens, 10_000) : proOpens);
    // Degen lane (tvl-lane.js): stamp open positions that have an entry TVL but no lane yet.
    try { stampOpenTvlLanes(); } catch (e) { log("cron_warn", `[DEGEN_LANE] lane stamp failed: ${e.message}`); }
    const readStartedAt = Date.now();
    const livePositions = await getMyPositions({ force: true }).catch(() => null);
    positions = livePositions?.positions || [];
    if (positions.length > 0) {
      await liveMessage?.note(`📊 Evaluating ${positions.length} active position(s)...`);
    }

    if (positions.length === 0) {
      const timeSinceLastScreen = Date.now() - _screeningLastTriggered;
      if (timeSinceLastScreen > screeningCooldownMs) {
        log("cron", "No open positions — triggering screening cycle");
        mgmtReport = "No open positions. Triggering screening cycle.";
        runScreeningCycle().catch((e) => log("cron_error", `Triggered screening failed: ${e.message}`));
      } else {
        const remainingSec = Math.round((screeningCooldownMs - timeSinceLastScreen) / 1000);
        log("cron", `No open positions — screening on cooldown (${remainingSec}s remaining)`);
        mgmtReport = `No open positions. Screening is on cooldown (${remainingSec}s remaining).`;
      }
      // Keep the dashboard fresh even with nothing open (0-position report).
      publishReportTracked({ positions: [], actions: null, nextScreenSec: null, aum: _lastSampledAum });
      // Maintenance still runs with an empty book — post-close probes are due
      // precisely AFTER closes empty it, and orphaned dust needs sweeping.
      // The dust sweep (sends transactions) here, under the flag; the reads after its release.
      await runPostCloseTxMaintenance();
      maintenanceDue = true;
      return mgmtReport;
    }

    // Snapshot + load pool memory (+ pool-level metrics for health alerts)
    const poolHealthCfg = getPoolHealthConfig(config.management);
    const tvlFloorCfg = tvlFloorExitConfig(config.management);
    // One pool-memory write for the whole cycle instead of one per position: each
    // recordPositionSnapshot below would otherwise serialise and upsert the entire document
    // (efficiency review P1; pool-memory.js withPoolMemoryBatch).
    const positionData = await withPoolMemoryBatch(() => Promise.all(positions.map(async (p) => {
      let poolMetrics = null;
      // TVL-floor exit reading (tvl-floor-exit.js): the RAW `tvl` of a successful fetch of this
      // pool, or a failed reading. Kept apart from pool_tvl below, whose `|| null` / active_tvl
      // fallback is fine for advisory alerts and wrong for an exit that overrides HOLD.
      let tvlFloorReading = { ok: false, reason: "not fetched" };
      let tvlFloorVolumeUsd = null; // distress gate (tvl-floor-distress.js): the SAME row's windowed volume, or null
      let agentPool = null; // position agent: this row's figures (contract §8)
      let flowPoolHolders = null; // flow guard: Meteora base_token_holders of THIS pool row (second source)
      if (poolHealthCfg.enabled || tvlFloorCfg.mode !== "off") {
        try {
          const detail = await getPoolDetail({ pool_address: p.pool, timeframe: config.screening.timeframe });
          tvlFloorReading = readPoolTvlUsd(detail, p.pool);
          if (_agentHooks.running() && detail?.pool_address === p.pool) agentPool = agentPoolFacts(detail, p.position);
          tvlFloorVolumeUsd = tvlFloorReading.ok ? readPoolVolumeUsd(detail, p.pool) : null;
          // Young-token exemption (2026-11-28): backfill the base token's creation time once from
          // this same row for a position that has none yet (no extra request; a wrong row or an
          // invalid timestamp writes nothing).
          try {
            const tr = getTrackedPosition(p.position);
            if (tr && tr.base_token_created_at == null && attachBaseTokenCreatedAt(p.position, detail, "meteora_cycle")) {
              log("hold_thin_limit", `[HOLD_THIN_LIMIT] ${p.pair || p.position.slice(0, 8)}: base token creation time recorded from the pool row (${getTrackedPosition(p.position)?.base_token_created_at})`);
            }
          } catch { /* capture only — never blocks the cycle */ }
          if (detail?.pool_address === p.pool && typeof detail.base_token_holders === "number" && Number.isFinite(detail.base_token_holders)) flowPoolHolders = detail.base_token_holders;
          if (detail && poolHealthCfg.enabled) {
            poolMetrics = {
              pool_tvl: Number(detail.tvl ?? detail.active_tvl) || null,
              pool_volume: Number(detail.volume) || null,
              pool_fee_active_tvl_ratio: Number(detail.fee_active_tvl_ratio) || null,
            };
          }
        } catch (e) {
          /* advisory only — never block the cycle on pool detail */
          tvlFloorReading = { ok: false, reason: `fetch failed: ${e.message}` };
        }
      }
      if (agentPool) _agentPoolFacts.set(p.pool, agentPool);
      _mgmtPoolRowSeen.add(p.position); // young-token exemption: the backfill had its chance this process
      const enriched = { ...(poolMetrics ? { ...p, ...poolMetrics } : p), tvl_floor_reading: tvlFloorReading, tvl_floor_volume_usd: tvlFloorVolumeUsd, flow_pool_holders: flowPoolHolders };
      const priorSnaps = getPoolSnapshots(p.pool).filter((s) => s.position === p.position);
      const prevSnap = priorSnaps.length > 0 ? priorSnaps[priorSnaps.length - 1] : null;
      recordPositionSnapshot(p.pool, enriched);
      const snaps = getPoolSnapshots(p.pool);
      const health = poolHealthCfg.enabled
        ? analyzePositionHealth({ position: enriched, snapshots: snaps, config: poolHealthCfg })
        : { alerts: [], review: false };
      // Count THIS position's own snapshots (isolated from any prior position in
      // the same pool) so updatePnlAndCheckExits can floor the low-yield exit on
      // real accumulated history — a just-adopted row starts at ~1 and must not be
      // judged on a missing-data fee/TVL of 0. See adoptGraceMinutes.
      const fresh_snapshots = snaps.filter((s) => s.position === p.position).length;
      return { ...enriched, recall: recallForPool(p.pool), health, fresh_snapshots, prevSnap };
    })));

    // PVP rival check for open positions
    const pvpMap = await checkPositionsPvp(positionData).catch((e) => {
      log("pvp", `PVP check failed (non-fatal): ${e.message}`);
      return new Map();
    });
    for (const p of positionData) {
      const pvp = pvpMap.get(p.position);
      if (pvp) p.pvp = pvp;
    }

    // JS exit checks. Management is the slow cron backstop: raise peak immediately
    // (confirmTicks=1) and act on detected exits directly. Real-time 2-tick
    // confirmation lives in the fast 3s poller below.
    // With the always-on poller an exit takes its position's slot when it is put in (exit-watch.js).
    exitMap = alwaysOn ? _exitWatch.exitMap(Math.min(readStartedAt, livePositions.read_started_at ?? readStartedAt)) : new Map();
    // Flow guard (flow-guard.js): ARMED positions only — one Jupiter read per base mint + one active-bin
    // read each, bounded at 4 s in total; nothing armed (or flowGuardMode=off) → no request, no wait.
    const flowInputs = await prefetchArmedFlowGuardInputs(positionData, flowGuardDeps()).catch(() => null);
    // Liquidity gate of the TVL exit (tvl-floor-liquidity.js): up to 2 new liquidity references / re-takes
    // per cycle, detached (each on-chain read capped at 5 s) — never delays the cycle or any rule. The
    // reserve reads of readings under the minimum are prefetched in parallel (one 5 s bound in all).
    startTvlLiquidityRefCaptures(positionData);
    const tvlLiqReads = await prefetchTvlLiquidityReads(positionData);
    for (const p of positionData) {
      await managementExitStep(p, { exitMap, tvlFloorCfg, tvlLiqReads, positionData, flowInputs, watch: exitMap.watch }).catch((e) => { if (!alwaysOn) throw e; log("cron_error", `Exit rules of the cycle failed for ${p.pair}: ${e.message}`); p.cycle_step_failed = true; });
      exitMap.watch?.done(p); // it counts as judged, unless it failed or its valuation was not ready
    }

    // Flow guard shadow, LOG ONLY (default thresholds on positions that are not armed): detached,
    // after the exit decisions — never awaited, never delays the cycle.
    void runFlowGuardShadowDetached(positionData, flowGuardDeps()).catch(() => {});

    // ── Deterministic rule checks (no LLM) ──────────────────────────
    // action: CLOSE | CLAIM | STAY | INSTRUCTION (needs LLM) | REVIEW (needs LLM)
    const actionMap = new Map();
    let _claimPriceWarned = false; // rate-limit the cold-start price warning to once per cycle
    for (const p of positionData) {
      // Shadow (log only): on an adopted position with real pre-adoption PnL, would the rules
      // decide differently on the managed span's figure than on the lifetime one they read?
      try {
        if (p.pnl_management_ready !== false && p.pnl_pct_suspicious !== true) {
          const av = evaluateAdoptionPnlShadow(getTrackedPosition(p.position), p, config.management);
          if (av && noteAdoptionPnlShadow(p.position, av).log) log("adoption_pnl_shadow", adoptionPnlShadowLine(p.pair, av));
        }
      } catch (e) {
        log("adoption_pnl_shadow_warn", `[ADOPTION_PNL_SHADOW] ${p.pair}: ${e.message}`);
      }
      // Hard exit — highest priority
      if (alwaysOn && !exitMap.has(p.position) && _exitWatch.busy(p.position)) {
        actionMap.set(p.position, { action: "STAY", reason: "an exit or straddle of this position is being executed" });
        continue;
      }
      if (exitMap.has(p.position)) {
        const taken = _straddleDecider.intercept(p, exitMap.get(p.position));
        if (taken === true) exitMap.releaseOf?.(p.position)?.(); // the decision takes the slot itself when it acts
        if (taken) {
          // An action = a cash-out already decided, its close retried.
          actionMap.set(p.position, taken === true ? { action: "STAY", reason: "harvest: the model is deciding between cash and a straddle" } : taken);
          continue;
        }
        actionMap.set(p.position, await buildExitAction(p, exitMap.get(p.position)));
        continue;
      }
      const tracked = getTrackedPosition(p.position);
      if (tracked?.close_in_progress) {
        actionMap.set(p.position, { action: "STAY", reason: "half-finished close: next try is due shortly" });
        continue;
      }
      if (tracked?.hold_mode === true) {
        // Observed in the exit loop above (observeHeldPosition); here only the CLAIM / STAY decision.
        // Hands-off (hands-off.js) does not stop the claim (operator, 2026-11-27 late evening).
        let holdClaimThresholdSol = config.management.minClaimAmount;
        if (config.management.solMode) {
          const solPx = getSolPriceUsd();
          holdClaimThresholdSol = solPx > 0 ? config.management.minClaimAmount / solPx : Infinity;
        }
        actionMap.set(p.position, heldPositionAction(tracked, p.unclaimed_fees_usd, holdClaimThresholdSol));
        continue;
      }
      if (p.pnl_management_ready === false) {
        actionMap.set(p.position, {
          action: "STAY",
          pnl_quality: p.pnl_quality || "unknown",
          reason: `automatic management paused: ${p.pnl_quality_reason || p.pnl_quality || "valuation not ready"}`,
        });
        continue;
      }
      // Instruction-set — pass to LLM, can't parse in JS
      if (p.instruction) {
        // Position agent on: it reads the note on its own looks; no model is asked under the management flag.
        if (_agentHooks.takesReview(p, { source: "instruction", text: String(p.instruction).slice(0, 280) })) { actionMap.set(p.position, { action: "STAY", reason: "note handed to the position agent" }); continue; }
        actionMap.set(p.position, _judging.has(p.position) ? { action: "STAY", reason: "the model is still judging this position" } : { action: "INSTRUCTION" });
        continue;
      }

      // Claim rule — unit-aware. Unit landmine (CLAUDE.md): under solMode the
      // `*_usd` fields (incl. unclaimed_fees_usd) carry SOL, while minClaimAmount
      // is configured in USD. Convert the USD floor to SOL via the cached price so
      // the comparison is apples-to-apples; if no price is known yet (cold start)
      // skip claiming this tick rather than compare mismatched units.
      let claimThresholdSol = config.management.minClaimAmount;
      if (config.management.solMode) {
        const solPx = getSolPriceUsd();
        if (solPx > 0) {
          claimThresholdSol = config.management.minClaimAmount / solPx;
        } else {
          claimThresholdSol = Infinity; // conservative: never claim without a price
          if (!_claimPriceWarned) {
            log("cron_warn", "CLAIM skipped this cycle: SOL price unavailable (cold start) — cannot convert minClaimAmount USD→SOL");
            _claimPriceWarned = true;
          }
        }
      }
      if ((p.unclaimed_fees_usd ?? 0) >= claimThresholdSol) {
        actionMap.set(p.position, { action: "CLAIM" });
        continue;
      }
      // Health-alert review (only when autoReview is enabled; advisory otherwise)
      if (p.health?.review && p.health.alerts?.length) {
        if (_agentHooks.takesReview(p, { source: "health", text: p.health.alerts.map((a) => a.code).join(", ") })) { actionMap.set(p.position, { action: "STAY", reason: "health alert handed to the position agent" }); continue; }
        actionMap.set(p.position, _judging.has(p.position) ? { action: "STAY", reason: "the model is still judging this position" } : { action: "REVIEW", reason: p.health.alerts.map((a) => a.code).join(", ") });
        continue;
      }
      actionMap.set(p.position, { action: "STAY" });
    }

    // ── Build HTML report ──────────────────────────────────────────────
    const totalValue = positionData.reduce((s, p) => s + (p.total_value_usd ?? 0), 0);
    const totalUnclaimed = positionData.reduce((s, p) => s + (p.unclaimed_fees_usd ?? 0), 0);
    // True-USD sums for dual display (the *_usd fields above carry SOL under solMode)
    const totalValueTrueUsd = positionData.reduce((s, p) => s + (p.total_value_true_usd ?? 0), 0);
    const totalUnclaimedTrueUsd = positionData.reduce((s, p) => s + (p.unclaimed_fees_true_usd ?? 0), 0);
    // Dual-currency renderer: solMode → "◎X ($Y)", plain USD otherwise.
    const dualCur = (val, trueUsd, dec = 4) => config.management.solMode
      ? `◎${Number(val ?? 0).toFixed(dec)}${trueUsd != null && trueUsd !== 0 ? ` ($${Number(trueUsd).toFixed(2)})` : ""}`
      : `$${Number(val ?? 0).toFixed(2)}`;

    const reportLines = positionData.map((p, index) => {
      const act = actionMap.get(p.position);
      
      const activeBin = p.active_bin != null ? Number(p.active_bin) : null;
      const lowerBin = p.lower_bin != null ? Number(p.lower_bin) : null;
      const upperBin = p.upper_bin != null ? Number(p.upper_bin) : null;
      
      let OorDetail = "";
      let statusText = "🟢 IN RANGE";

      if (p.in_range === false) {
        let direction = "OOR";
        let binDiff = 0;
        // Direction-specific auto-close limit; null = explicitly disabled.
        let limit = null;

        if (activeBin != null && lowerBin != null && activeBin < lowerBin) {
          direction = "Below";
          binDiff = lowerBin - activeBin;
          limit = config.management.outOfRangeWaitMinutesBelow;
        } else if (activeBin != null && upperBin != null && activeBin > upperBin) {
          direction = "Above";
          binDiff = activeBin - upperBin;
          limit = config.management.outOfRangeWaitMinutesAbove;
        }

        statusText = `🔴 OOR ${direction} ${fmtDuration(p.minutes_out_of_range ?? 0)}`;
        const autoCloseText = act.hold_mode === true
          ? "auto-close disabled (On Hold)"
          : limit == null
            ? "auto-close disabled (config)"
            : `auto-close ${fmtDuration(p.minutes_out_of_range ?? 0)}/${fmtDuration(limit)}`;
        OorDetail = p.side === "gap" ? "\n   └ <i>between two of its ranges · no range rule acts</i>" : `\n   └ <i>bin ${activeBin ?? "?"} vs ${direction === "Below" ? lowerBin : upperBin} (${direction === "Below" ? "-" : "+"}${binDiff}) · ${autoCloseText}</i>`;
      }

      // LP Trend compared to previous cycle snapshot (increasing ↗, decreasing ↘, flat →)
      let trendArrow = "→";
      if (p.prevSnap) {
        const currPnl = p.pnl_pct_derived ?? p.pnl_pct;
        const prevPnl = p.prevSnap.pnl_pct_derived ?? p.prevSnap.pnl_pct;
        if (currPnl != null && prevPnl != null) {
          const diff = currPnl - prevPnl;
          if (diff >= 0.01) {
            trendArrow = "↗";
          } else if (diff <= -0.01) {
            trendArrow = "↘";
          } else {
            trendArrow = "→";
          }
        } else {
          const currVal = p.total_value_true_usd ?? p.total_value_usd;
          const prevVal = p.prevSnap.total_value_usd;
          if (currVal != null && prevVal != null) {
            const valDiff = currVal - prevVal;
            if (valDiff >= 0.01) {
              trendArrow = "↗";
            } else if (valDiff <= -0.01) {
              trendArrow = "↘";
            } else {
              trendArrow = "→";
            }
          }
        }
      }

      // Plan 18: no per-row $ in solMode — the header carries the wallet total in $.
      const val = neverRead(p) ? "unknown" : dualCur(p.total_value_usd, null);
      const unclaimed = neverRead(p) ? "unknown" : dualCur(p.unclaimed_fees_usd, null);
      const statusLabel = act.action === "INSTRUCTION" ? "HOLD (instruction)" : (act.hold_mode ? `On Hold${handsOffRowSuffix(getTrackedPosition(p.position))}` : act.action) + flowGuardRowSuffix(getTrackedPosition(p.position)) + deferralSuffix(getTrackedPosition(p.position), Date.now());
      // pnl_pct is the API's (lags fee accrual); pnl_pct_derived is the local
      // fee-inclusive total (balance + unclaimed fees − deposit). Show Σ when
      // it meaningfully differs so accruing fees are visible pre-claim.
      let pnlStr = p.pnl_pct != null ? `${p.pnl_pct >= 0 ? "+" : ""}${p.pnl_pct.toFixed(2)}%` : "?%";
      if (p.pnl_pct_derived != null && p.pnl_pct != null && Math.abs(p.pnl_pct_derived - p.pnl_pct) >= 0.05) {
        pnlStr += ` (Σ${p.pnl_pct_derived >= 0 ? "+" : ""}${p.pnl_pct_derived.toFixed(2)}%)`;
      }
      pnlStr += netPnlSuffix(p); // two-sided positions: estimated net of entry + exit swap costs
      const pnlNum = p.pnl_pct_derived ?? p.pnl_pct ?? 0;
      const pnlEmoji = neverRead(p) ? "❔" : pnlNum >= 0 ? "📈" : "📉";
      const yieldStr = p.fee_per_tvl_24h != null ? `${p.fee_per_tvl_24h.toFixed(1)}%` : "?%";

      // Two compact lines per position: identity/status/action, then the numbers.
      const ageStr = p.age_minutes != null ? fmtDuration(p.age_minutes) : "?";
      let line = `<b>${index + 1}.</b> <a href="${meteoraPool(p.pool)}"><b>${tagPair(escapeHTML(p.pair), ownerOf(p))}</b></a> ${trendArrow} · ${statusText} · <b>${statusLabel}</b>` +
                 `\n   💰<code>${val}</code> · ${pnlEmoji} ${pnlStr} · ⏱️ ${ageStr} · 💎<code>${unclaimed}</code> · ${yieldStr}/24h` +
                 OorDetail;

      if (p.instruction) line += `\n   └ 📝 <i>"${escapeHTML(p.instruction)}"</i>`;
      if (p.pnl_management_ready === false) {
        line += `\n   └ 🛡️ <i>Automatic management paused: ${escapeHTML(p.pnl_quality_reason || p.pnl_quality || "valuation not ready")}</i>`;
      }
      if (act.action === "CLOSE" || act.action === "STRADDLE") line += `\n   └ ⚠️ <i>${EXIT_LABEL[act.rule] ?? act.rule ?? "Exit"}: ${escapeHTML(act.reason)}</i>`;
      if (act.action === "CLAIM") line += `\n   └ 🔄 <i>Claiming fees</i>`;
      const healthLines = formatHealthAlertLines(p.health?.alerts);
      if (healthLines.length) line += "\n" + healthLines.join("\n");
      const pvpLine = formatPvpAlert(p.pvp);
      if (pvpLine) line += "\n   " + pvpLine;
      return line;
    });

    needsAction = [...actionMap.values()].filter(a => a.action !== "STAY");
    // Fingerprint the meaningful state (open set + per-position range status + action),
    // deliberately excluding PnL/fees so routine drift doesn't count as a "change".
    mgmtSig = positionData
      .map(p => `${p.position}:${p.in_range ? 1 : 0}:${actionMap.get(p.position)?.action ?? "?"}`)
      .sort()
      .join("|");
    const actionSummary = needsAction.length > 0
      ? needsAction.map(a => a.action === "INSTRUCTION" ? "EVAL instruction" : `${a.action}${a.reason ? ` (${a.reason})` : ""}`).join(", ")
      : "no action";

    const cur = config.management.solMode ? "◎" : "$";
    const displayValue = config.management.solMode
      ? `${totalValue.toFixed(4)}${totalValueTrueUsd > 0 ? ` ($${totalValueTrueUsd.toFixed(2)})` : ""}`
      : totalValue.toFixed(2);
    const displayUnclaimed = config.management.solMode
      ? `${totalUnclaimed.toFixed(4)}${totalUnclaimedTrueUsd > 0 ? ` ($${totalUnclaimedTrueUsd.toFixed(2)})` : ""}`
      : totalUnclaimed.toFixed(2);
    await liveMessage?.note(`📊 Evaluating ${positions.length} active position(s) · ${cur}${displayValue} in positions...`);
    
    // Calculate countdown remaining for next screening
    const timeSinceLastScreen = Date.now() - _screeningLastTriggered;
    const remainingSec = Math.max(0, Math.round((screeningCooldownMs - timeSinceLastScreen) / 1000));
    const nextScreenText = remainingSec > 0 
      ? `${Math.floor(remainingSec / 60)}m ${remainingSec % 60}s`
      : "Immediate";
    
    // Bubbles are edited in place, so the Telegram timestamp is frozen at creation
    // — surface the actual refresh time in the content (WIB, whatever the host zone).
    const updatedAt = fmtWib(Date.now(), "time_s");
    // solMode (prod): the wallet total — positions + idle + fees + rent — from this
    // cycle's rows and the last balance sample, no extra RPC (mgmt-header.js, plan 18).
    const header = config.management.solMode
      ? formatMgmtWalletHeader({
          positionsSol: totalValue,
          unclaimedSol: totalUnclaimed,
          positionCount: positionData.length,
          aum: _lastSampledAum,
          orders: _lastSampledOrders,
          solPriceUsd: getSolPriceUsd(),
          nextScreenText,
        })
      : `💼 <b>${cur}${displayValue}</b> · 💵 fees <b>${cur}${displayUnclaimed}</b> · ⏱️ next screen <code>${nextScreenText}</code>`;
    const llmLine = formatLlmStatusLine({ roleModel: config.llm.managementModel });
    mgmtReport = header +
                 `\n\n` +
                 reportLines.join("\n\n") +
                 `\n\n<b>${positions.length} position${positions.length === 1 ? "" : "s"}</b> · ${actionSummary} · 🕐 updated <code>${updatedAt}</code>` +
                 `\n${llmLine}`;

    // Publish the same data to the dashboard-report doc (single source of
    // truth for the web dashboard — it renders this instead of re-deriving).
    publishReportTracked({ positions: positionData, actions: actionMap, nextScreenSec: remainingSec, aum: _lastSampledAum });

    // Piggyback AUM sample: the cycle just force-fetched positions, so reuse
    // that cache (freshPositions:false → no rescan). Gives the balance chart
    // ~3-min resolution for the cost of one Helius balance call; the 5-min
    // cron remains as the idle-period fallback. Fire-and-forget — never
    // delays or fails the cycle.
    recordBalanceHistory({ freshPositions: false })
      .catch((e) => log("cron_error", `Piggyback balance sample failed: ${e.message}`));

    // ── Call LLM only if action needed ──────────────────────────────
    const actionPositions = positionData.filter(p => {
      const a = actionMap.get(p.position);
      return a.action !== "STAY";
    });

    if (actionPositions.length > 0) {
      await liveMessage?.note(`⚡ Executing ${actionPositions.length} management action(s)...`);
      const llmTiming = createLlmTiming();
      const execOpts = { llmTiming, liveMessage, cur, onStateChange: () => { stateChanged = true; } };
      const execReport = alwaysOn
        ? await runCycleActionsBeside(actionPositions, actionMap, exitMap, execOpts)
        : await executeManagementActions(actionPositions, actionMap, execOpts);
      // The cycle asked the model itself: its line says what that took.
      const took = llmTiming.took();
      if (took) mgmtReport = mgmtReport.replace(llmLine, () => formatLlmStatusLine({ roleModel: config.llm.managementModel, took }));
      if (execReport) mgmtReport += `\n\n${markdownToTelegramHTML(execReport)}`;
    } else {
      log("cron", "Management: all positions STAY — skipping");
      await liveMessage?.note(`All ${positions.length} position(s) within parameters · No actions needed.`);
    }

    if (_lastJudgment) { mgmtReport += `\n\n🧠 <i>Last review (${[fmtWib(_lastJudgment.at, "time"), llmTookText(_lastJudgment.took)].filter(Boolean).join(" · ")}):</i>\n${markdownToTelegramHTML(_lastJudgment.text)}`; _lastJudgment = null; }

    // Clean up price history for positions that were closed (with the always-on poller: when their close ends)
    const closedActions = [...actionMap.entries()].filter(([, a]) => a.action === "CLOSE");
    if (!alwaysOn) for (const [posAddr] of closedActions) {
      clearPriceHistory(posAddr);
    }

    // Dust sweep (sends transactions) — under the flag, as before. The post-close reads (probes,
    // max-hold counterfactual, close audits, group audit) run after the flag is released, in the
    // finally below (efficiency review Q2). Shared with the zero-positions early return above.
    await runPostCloseTxMaintenance({ alwaysOn, closedCount: closedActions.length });
    maintenanceDue = true;

    // Display-only cost estimates (net-cost.js). Never while this cycle acted on a position.
    await runNetCostMaintenance({ positions: positionData, acted: actionPositions.length })
      .catch((e) => log("net_cost", `[NET_COST] maintenance error (ignored): ${e.message}`));

    // Trigger screening after management if available slots exist
    const afterPositions = await getMyPositions({ force: true }).catch(() => null);
    const afterCount = positionsTowardCap(afterPositions?.positions);
    if (afterCount < config.risk.maxPositions && Date.now() - _screeningLastTriggered > screeningCooldownMs) {
      log("cron", `Post-management: ${afterCount}/${config.risk.maxPositions} positions — triggering screening`);
      runScreeningCycle().catch((e) => log("cron_error", `Triggered screening failed: ${e.message}`));
    }
  } catch (error) {
    log("cron_error", `Management cycle failed: ${error.message}`);
    recordError("llm_error", `Management cycle failed: ${error.message}`);
    mgmtReport = `🚨 <b>Management cycle failed:</b> <code>${escapeHTML(error.message)}</code>`;
    cycleFailed = true;
  } finally {
    // (An exit slot nobody used is given back right after it.)
    // Q2: the flag goes FIRST, then the post-close reads start (own single-flight), beside the
    // Telegram finalize and alerts below; the cycle awaits them at the end of this block.
    const maintenanceReads = releaseManagementCycle({
      release: releaseManagementFlag, // this cycle's own hold only (a poller close may still hold the flag)
      readsDue: maintenanceDue,
      reads: _postCloseReads,
    });
    exitMap?.releaseAll?.();
    // Notify decision (for the separate OOR alerts + the silent-cycle one-off):
    // silent → actions only; quiet → actions or a state change; otherwise → always.
    const changed = mgmtSig !== _lastNotifiedMgmtSig;
    let wantNotify;
    if (silent) wantNotify = needsAction.length > 0;
    else if (quiet) wantNotify = needsAction.length > 0 || changed;
    else wantNotify = true;
    const shouldNotify = (wantNotify || cycleFailed) && telegramEnabled();

    // Rolling Management Cycle bubble. For a NO-OP/STAY tick we edit it in place:
    // editing is silent (no push), so consecutive STAY ticks update one bubble
    // instead of spamming new ones. But when the cycle actually CHANGED STATE
    // (close/flip/claim) we must post a NEW message instead — an in-place edit
    // never reaches the user's phone, which is why the Jimothy-SOL close on
    // 2026-07-18 was never announced. The new message becomes the bubble that
    // subsequent STAY ticks edit. Silent cycles have no bubble → one-off send.
    if (liveMessage) {
      await liveMessage
        .finalize(stripThink(mgmtReport || "Cycle finished."), { asNewMessage: stateChanged })
        .catch((e) => log("telegram_error", `Management cycle finalize failed: ${e.message}`));
      rememberRollingMessage("management", liveMessage.getMessageId?.());
    } else if (shouldNotify && mgmtReport) {
      sendHTML(`🔄 <b>Management Cycle</b>\n\n${stripThink(mgmtReport)}`)
        .catch((e) => log("telegram_error", `Management cycle send failed: ${e.message}`));
    }

    if (shouldNotify) {
      for (const p of positions) {
        const held = p.hold_mode === true || getTrackedPosition(p.position)?.hold_mode === true;
        if (!held && !p.in_range && p.minutes_out_of_range >= config.management.outOfRangeWaitMinutes) {
          const aBin = p.active_bin != null ? Number(p.active_bin) : null;
          const lBin = p.lower_bin != null ? Number(p.lower_bin) : null;
          const uBin = p.upper_bin != null ? Number(p.upper_bin) : null;
          let oorDir = null, oorDist = null, oorLimit = null;
          if (aBin != null && lBin != null && aBin < lBin) {
            oorDir = "Below"; oorDist = lBin - aBin; oorLimit = config.management.outOfRangeWaitMinutesBelow;
          } else if (aBin != null && uBin != null && aBin > uBin) {
            oorDir = "Above"; oorDist = aBin - uBin; oorLimit = config.management.outOfRangeWaitMinutesAbove;
          }
          // Direction limit explicitly null = OOR auto-close disabled — no alert
          // (the "auto-close in Xm" premise the alert is built on would be false).
          if (oorLimit == null) continue;
          notifyOutOfRange({
            pair: p.pair,
            minutesOOR: p.minutes_out_of_range,
            direction: oorDir,
            binDistance: oorDist,
            limitMinutes: oorLimit,
            pool: p.pool,
            pnlPct: p.pnl_pct ?? null,
            valueSol: config.management.solMode ? (p.total_value_usd ?? null) : null,
            valueUsd: p.total_value_true_usd ?? null,
            holdMode: p.hold_mode === true || getTrackedPosition(p.position)?.hold_mode === true,
            owner: ownerOf(p),
          }).catch((e) => log("telegram_error", `notifyOutOfRange failed for ${p.pair}: ${e.message}`));
        }
      }
    }
    // Remember the state we last surfaced (bubble edit counts), so the next
    // cycle's `changed` check compares against what the user last saw.
    if (mgmtSig != null && (liveMessage || shouldNotify)) _lastNotifiedMgmtSig = mgmtSig;
    if (maintenanceReads) await maintenanceReads; // never rejects (createPostCloseReads)
  }
  return mgmtReport;
}

// Short-lived shared candidate fetch (efficiency review L2, candidate-share.js): the opportunity
// poll stores what it fetched; the screening cycle it triggers (or the next cron cycle within
// 30 s of the poll's fetch START) may use it once instead of fetching again. The key's open
// pools / base mints are, on the producer side, the position view getTopCandidates itself used
// (onOccupancy) and, on the consumer side, the cycle's forced read (prePositions) — no position
// read of its own. The model's get_top_candidates tool and the Telegram commands always fetch.
const candidateShare = createCandidateShare({
  fetch: ({ limit, onOccupancy }) => getTopCandidates({ limit, onOccupancy }),
  // limit + config part: read live by the consumer, captured at the fetch's START by the producer
  snapshotOf: ({ limit }) => ({ limit: effectiveAdmitLimit(limit), cfg: JSON.stringify(config.screening) }),
  keyOf: ({ limit, occupancy, snap }) => {
    const s = snap ?? { limit: effectiveAdmitLimit(limit), cfg: JSON.stringify(config.screening) };
    return JSON.stringify([s.limit, s.cfg, occupancy.pools, occupancy.mints]);
  },
  recheck: (candidates, { occupancy }) => recheckSharedCandidates(candidates, { occupancy }),
  log: (m) => log("screening", m),
});

export async function runScreeningCycle({ silent = false } = {}) {
  // A stop waits for the position agent: a cycle could pause the poller for its length. The next trigger runs it.
  if (!_alwaysOn && _agentHooks.stopPending()) {
    if (!_stopPendingLogged) log("cron", "Screening skipped — a stop loss is waiting for the position agent");
    _stopPendingLogged = true;
    return null;
  }
  _stopPendingLogged = false;
  if (_screeningBusy || (!_alwaysOn && (_commandCloseInFlight || busy))) {
    if (!_screeningBusy) _exitRulesShadow?.kept("screening cycle", "chat or a close");
    log("cron", "Screening skipped — previous cycle or close operation in flight");
    return null;
  }
  _screeningBusy = true; // set immediately — prevents TOCTOU race with concurrent callers
  _screeningLastTriggered = Date.now();
  _screeningCycleMode = _alwaysOn ? "enforce" : parseScreeningPollerMode(config.pnl); // Q1: one mode for the whole cycle
  if (_screeningCycleMode === "shadow") _screenPollShadow.beginCycle();
  writeHeartbeat("screening");

  // Hard guards — don't even run the agent if preconditions aren't met
  const cycle = {}; // this cycle's facts for the dashboard (screening-cycles.js buildCycle); nothing here reads them
  cycle.startedAt = _screeningLastTriggered;
  let prePositions, preBalance;
  let liveMessage = null;
  let screenReport = null;
  let candidatesReachedLLM = false; // set true once ≥1 candidate is handed to the LLM
  let funnelRan = false;            // set true once the funnel executed to completion
  // Function-scoped mirror of the inner `deploySucceeded` so the finally block can
  // see it. An opportunity-triggered cycle runs silent (no live bubble), which used
  // to discard the LLM's rationale entirely — the user got only the bare "🚀
  // Deployed" notify with no reasoning. A cycle that actually deployed always
  // reports, silent or not.
  let deployedThisCycle = false;
  let deployedPoolName = null;
  let llmTiming = null; // what this cycle waited for the model (llm-timing.js); null: it asked none
  try {
    [prePositions, preBalance] = await Promise.all([getMyPositions({ force: true }), getWalletBalances()]);

    // ── Record SOL price for volatility tracking ──
    if (preBalance.sol_price) {
      recordSolPrice(preBalance.sol_price);
    }

    // ── SOL volatility guard ──
    const solVol = checkSolVolatility(config.screening.solVolatilityThresholdPct);
    if (solVol.volatile) {
      log("cron", `Screening skipped — SOL volatility guard: ${solVol.changePct.toFixed(1)}% ${solVol.direction} move in 1h`);
      screenReport = `Screening skipped — SOL volatility: ${solVol.changePct.toFixed(1)}% ${solVol.direction}`;
      cycle.skipped = `SOL moved ${solVol.changePct.toFixed(1)}% ${solVol.direction} within an hour`;
      appendDecision({ type: "skip", actor: "SCREENER", summary: `SOL volatility: ${solVol.changePct.toFixed(1)}% ${solVol.direction}` });
      releaseScreeningBusy();
      return endCycle(cycle, screenReport);
    }

    // A failed position read answers { positions: [], error } — not "no positions". Handled like
    // the balance failure below: the cycle stops in the pre-check catch (2026-12-21).
    const prePositionsProblem = positionReadProblem(prePositions);
    if (prePositionsProblem) {
      throw new Error(`Position read failed: ${prePositionsProblem}`);
    }

    const excludeHold = config.risk.maxPositionsExcludeHold === true;
    const activeManagedPositions = positionsTowardCap(prePositions.positions);

    if (activeManagedPositions >= config.risk.maxPositions) {
      const skipReason = `Max positions reached (${activeManagedPositions}/${config.risk.maxPositions}${excludeHold ? " managed" : ""})`;
      log("cron", `Screening skipped — ${skipReason}`);
      screenReport = `Screening skipped — ${skipReason}.`;
      cycle.skipped = skipReason;
      setLastScreeningFunnel({
        ts: new Date().toISOString(),
        total_scanned: 0,
        candidates_found: 0,
        passing_count: 0,
        llm_evaluated: 0,
        deployed: 0,
        skipped_reason: skipReason,
        stage_counts: null,
        top_reasons: []
      });
      publishReportTracked();
      appendDecision({
        type: "skip",
        actor: "SCREENER",
        summary: "Screening skipped",
        reason: skipReason,
      });
      releaseScreeningBusy();
      return endCycle(cycle, screenReport);
    }
    const minRequired = config.management.deployAmountSol + config.management.gasReserve;
    const isDryRun = process.env.DRY_RUN === "true";
    if (preBalance.error) {
      throw new Error(`Balance check failed: ${preBalance.error}`);
    }
    if (!isDryRun && preBalance.sol < minRequired) {
      const skipReason = `Insufficient SOL (${preBalance.sol.toFixed(3)} < ${minRequired})`;
      log("cron", `Screening skipped — ${skipReason} needed for deploy + gas)`);
      screenReport = `Screening skipped — ${skipReason} needed for deploy + gas.`;
      cycle.skipped = skipReason;
      setLastScreeningFunnel({
        ts: new Date().toISOString(),
        total_scanned: 0,
        candidates_found: 0,
        passing_count: 0,
        llm_evaluated: 0,
        deployed: 0,
        skipped_reason: skipReason,
        stage_counts: null,
        top_reasons: []
      });
      publishReportTracked();
      appendDecision({
        type: "skip",
        actor: "SCREENER",
        summary: "Screening skipped",
        reason: skipReason,
      });
      releaseScreeningBusy();
      return endCycle(cycle, screenReport);
    }
  } catch (e) {
    try {
      cycle.failed = `Pre-check failed: ${e.message}`;
      log("cron_error", `Screening pre-check failed: ${e.message}`);
      screenReport = `🚨 <b>Screening pre-check failed:</b> <code>${escapeHTML(e.message)}</code>`;
    } finally {
      releaseScreeningBusy(); // same order as before; also when log() throws (it appends to a file)
    }
    return endCycle(cycle, screenReport);
  }
  try {
    // First in the main try since 2026-12-01 (its finally releases `_screeningBusy`): a rejected
    // createLiveMessage or a throw here used to leave the flag set — and the poller stopped — for good.
    if (!silent && telegramEnabled()) {
      // Same rolling-bubble reuse as the management cycle (see isRollingBubbleLast).
      const canReuse = _lastScreenMsgId != null && isRollingBubbleLast();
      liveMessage = await createLiveMessage("🔍 Screening Cycle", "Scanning candidates...", {
        role: "screening",
        reuseMessageId: canReuse ? _lastScreenMsgId : null,
      });
      rememberRollingMessage("screening", liveMessage?.getMessageId?.());
    }
    timers.screeningLastRun = Date.now();
    log("cron", `Starting screening cycle [model: ${config.llm.screeningModel}]`);
    // Reuse pre-fetched balance — no extra RPC call needed
    const currentBalance = preBalance;
    let deployAmount = computeDeployAmount(currentBalance.sol);

    // Deploy-timing gate (plan #1 Phase 2) — autonomous screener only. Skip or size-down in
    // historically weak UTC blocks. No-op unless config.timing.gateEnabled.
    const timingGate = getDeployTimingGate();
    if (timingGate.gated && timingGate.action === "skip") {
      const msg = `⏸️ Deploy-timing gate: skipping this cycle — ${timingGate.reason}.`;
      log("cron", msg);
      cycle.skipped = `Deploy-timing gate: ${timingGate.reason}`;
      appendDecision({ type: "no_deploy", actor: "SCREENER", summary: "Timing gate skip", reason: timingGate.reason });
      return msg;
    }
    if (timingGate.gated && timingGate.action === "size_down") {
      // Never below the minimum deploy amount (2026-10-10): the executor refuses a
      // smaller amount, and agent.js allows one deploy attempt per cycle.
      const minDeploySol = minDeployAmountSol(config.management.deployAmountSol);
      const sized = timingSizeDownAmount(deployAmount, timingGate.sizeMultiplier, minDeploySol);
      log("cron", `Deploy-timing gate: size-down ${deployAmount} → ${sized.amount} SOL${sized.floored ? ` (floored at the ${minDeploySol} SOL minimum)` : ""} (${timingGate.reason})`);
      deployAmount = sized.amount;
    }

    const deployUsd = deployAmount * (currentBalance.sol_price || 0);
    log("cron", `Computed deploy amount: ${deployAmount} SOL (wallet: ${currentBalance.sol} SOL)`);

    // Load active strategy
    const activeStrategy = getActiveStrategy();
    const deployStrategy = config.strategy.strategy;
    const strategyBlock = `DEPLOY STRATEGY: ${deployStrategy} (from config) | bins_above: 0 (FIXED — never change) | deposit: SOL only (amount_y, amount_x=0)`
      + (activeStrategy ? `\nSTRATEGY CONTEXT: ${activeStrategy.name} — entry: ${activeStrategy.entry?.condition || "n/a"} | exit: ${activeStrategy.exit?.notes || "n/a"} | best for: ${activeStrategy.best_for}` : "");

    // Fetch top candidates, then recon each sequentially with a small delay to avoid 429s
    const topCandidates = await candidateShare.fetchOrReuse({ limit: 10, positions: prePositions?.error ? null : prePositions?.positions }).catch((e) => ({ _error: e.message }));
    cycle.search = topCandidates;
    if (topCandidates?._error) {
      cycle.failed = `The pool search failed: ${topCandidates._error}`;
      screenReport = `🚨 <b>Screening failed:</b> <code>${escapeHTML(topCandidates._error)}</code>`;
      return screenReport;
    }
    const candidates = (topCandidates?.candidates || topCandidates?.pools || []).slice(0, 10);
    const earlyFilteredExamples = topCandidates?.filtered_examples || [];
    // Funnel telemetry — the rank-admission stage_counts; feeds buildFunnelReport.
    const funnelStageCounts = topCandidates?.stage_counts ?? null;
    const funnelAllFiltered = topCandidates?.all_filtered ?? [];

    const allCandidates = [];
    let tokenHostRefused = false; // a token lookup of this cycle got a 429: the dossier leaves that host alone
    for (const pool of candidates) {
      const mint = pool.base?.mint;
      const [smartWallets, narrative, tokenInfo] = await Promise.allSettled([
        checkSmartWalletsOnPool({ pool_address: pool.pool }),
        mint ? getTokenNarrative({ mint }) : Promise.resolve(null),
        mint ? getTokenInfo({ query: mint }) : Promise.resolve(null),
      ]);
      if ([narrative, tokenInfo].some((r) => r.status === "rejected" && isRefusal(r.reason))) tokenHostRefused = true;
      allCandidates.push({
        pool,
        sw: smartWallets.status === "fulfilled" ? smartWallets.value : null,
        n: narrative.status === "fulfilled" ? narrative.value : null,
        ti: tokenInfo.status === "fulfilled" ? tokenInfo.value?.results?.[0] : null,
        mem: recallForPool(pool.pool),
      });
      await new Promise(r => setTimeout(r, 150)); // avoid 429s
    }

    // ── Rug-signal detection (rug-signals.js) — ALWAYS runs, data-only by default ──
    // Reads the audit block the recon loop above already fetched via getTokenInfo, so
    // this costs zero extra API calls and needs no cache or per-cycle cap. Runs here
    // rather than inside tools/screening.js so the post-admission recon loop is the
    // single insertion point. The verdict is computed even while rugFilterMode is
    // "off" so `rug_checks_tripped` still reaches the deploy snapshot below; that is
    // what makes these heuristics backtestable against our own closes before we gate.
    const rugCfg = getRugFilterConfig(config.screening);
    for (const c of allCandidates) {
      c.pool._rugSignals = extractRugSignals(c.ti, c.pool);
      c.pool._rugVerdict = evaluateRugFilter(c.pool._rugSignals, rugCfg);
      c.pool.cri = computeClusterRiskIndex(c.pool._rugSignals, { holders: c.ti?.audit?.top_holders });
      c.pool._criVerdict = evaluateClusterRisk(c.pool.cri, rugCfg);
    }

    // Hard filters after token recon — launchpads, rug and cluster-risk signals
    const filteredOut = [];
    const passing = allCandidates.filter(({ pool, ti }) => {
      const launchpad = ti?.launchpad ?? null;
      if (launchpad && config.screening.allowedLaunchpads?.length > 0 && !config.screening.allowedLaunchpads.includes(launchpad)) {
        log("screening", `Skipping ${pool.name} — launchpad ${launchpad} not in allow-list`);
        filteredOut.push({ name: pool.name, reason: `launchpad ${launchpad} not in allow-list` });
        return false;
      }
      if (launchpad && config.screening.blockedLaunchpads.includes(launchpad)) {
        log("screening", `Skipping ${pool.name} — blocked launchpad (${launchpad})`);
        filteredOut.push({ name: pool.name, reason: `blocked launchpad (${launchpad})` });
        return false;
      }
      // Rug-signal filter — inert unless rugFilterMode says otherwise (see config.js).
      if (rugCfg.mode !== "off" && pool._rugVerdict?.reject) {
        const detail = formatRugTrips(pool._rugVerdict);
        log("screening", `[RUG_FILTER] ${rugCfg.mode === "enforce" ? "reject" : "would-reject"} ${pool.name}: ${detail}`);
        if (rugCfg.mode === "enforce") {
          filteredOut.push({ name: pool.name, reason: `rug filter: ${detail}` });
          return false;
        }
      }
      // Cluster Risk Index (CRI) filter — inert unless criFilterMode says otherwise
      if (rugCfg.criFilterMode !== "off" && pool._criVerdict?.would_reject) {
        log("screening", `[CRI_SHADOW] ${rugCfg.criFilterMode === "enforce" ? "reject" : "would-reject"} ${pool.name}: ${pool._criVerdict.reason}`);
        if (rugCfg.criFilterMode === "enforce" && pool._criVerdict?.reject) {
          filteredOut.push({ name: pool.name, reason: `CRI filter: ${pool._criVerdict.reason}` });
          return false;
        }
      }
      return true;
    });

    Object.assign(cycle, { all: allCandidates, passing, filteredOut });
    // The funnel executed to completion (empty or not). A cycle whose main pool search failed says nothing
    // about the market, so it is not an empty one for the starvation counter.
    const searchError = topCandidates?.search_error ?? null;
    funnelRan = !searchError;

    // Every way out of this cycle records its funnel for the dashboard card (an early
    // return used to leave the card on the last cycle that reached the model).
    const recordFunnel = (over = {}) => {
      try {
        setLastScreeningFunnel(buildScreeningFunnel({
          totalScanned: topCandidates?.total_screened || 0, candidates, passing, reachedLlm: false,
          stageCounts: funnelStageCounts, allFiltered: funnelAllFiltered, ...over,
        }));
      } catch (funnelErr) {
        log("cron_warn", `Failed to record screening funnel: ${funnelErr.message}`);
      }
    };

    if (passing.length === 0) {
      const combined = filteredOut.length > 0 ? filteredOut : earlyFilteredExamples;
      const combinedExamples = combined.slice(0, 5)
        .map((entry) => `- ${entry.name}: ${entry.reason}`)
        .join("\n");
      const funnelBlock = buildFunnelReport(funnelStageCounts, funnelAllFiltered);
      const thresholds = `Admission: fee-rate ranking behind safety floors (top ${config.screening.rankAdmitCount}) | tvl>$${config.screening.minTvl} | fee/tvl>${config.screening.minFeeActiveTvlRatio}%`;
      screenReport = funnelBlock
        ? `No candidates available.\n\n${funnelBlock}`
        : combinedExamples
          ? `No candidates available.\nFiltered examples:\n${combinedExamples}`
          : `No candidates available (all filtered).\n${thresholds}`;
      if (searchError) {
        cycle.failed = `The main ${searchError}; no pool of the other lists passed`;
        screenReport = `🚨 The main ${searchError}. Only the other lists were read.\n\n${screenReport}`;
      }
      appendDecision({
        type: "no_deploy",
        actor: "SCREENER",
        summary: searchError ? "Pool search failed" : "No candidates available",
        reason: searchError || funnelBlock || combinedExamples || "All candidates filtered before deploy",
        rejected: combined.slice(0, 5).map((entry) => `${entry.name}: ${entry.reason}`),
      });
      recordFunnel({ allFiltered: funnelAllFiltered.length ? funnelAllFiltered : combined });
      return screenReport;
    }

    if (passing.length <= 1 && funnelStageCounts) {
      const funnelBlock = buildFunnelReport(funnelStageCounts, funnelAllFiltered);
      if (funnelBlock) log("screening", `funnel (sparse):\n${funnelBlock}`);
    }

    if (passing.length === 1) {
      const skipReason = getLoneCandidateSkipReason(passing[0]);
      if (skipReason) {
        cycle.notAsked = { kind: "lone", reason: skipReason };
        const candidateName = passing[0].pool?.name || "unknown";
        const funnelBlock = buildFunnelReport(funnelStageCounts, funnelAllFiltered);
        screenReport = [
          "⛔ NO DEPLOY",
          "",
          "Cycle finished with no valid entry.",
          "",
          "BEST LOOKING CANDIDATE",
          candidateName,
          "",
          "WHY SKIPPED",
          `Only one candidate survived filtering, but it was not worth deploying: ${skipReason}.`,
          "",
          "REJECTED",
          `- ${candidateName}: ${skipReason}`,
          funnelBlock ? `\n─────────────\n${funnelBlock}` : null,
        ].filter(Boolean).join("\n");
        appendDecision({
          type: "no_deploy",
          actor: "SCREENER",
          summary: "Single candidate skipped",
          reason: skipReason,
          pool: passing[0].pool?.pool,
          pool_name: candidateName,
        });
        recordFunnel();
        return screenReport;
      }
    }

    // Early skip (efficiency review L1, 2026-12-01). The two "do not ask the model again"
    // checks below (identical declined set, per-pool verdict cache) read only the passing set
    // and their two in-memory stores — all final at this point — so they run here first and a
    // cycle they would end skips the active-bin reads, the LP study and the candidate blocks.
    // The early call skips only with ≥ 5 min of the window left (SCREENING_EARLY_SKIP_MARGIN_MS),
    // which covers the moved work unless it takes longer than that; a cycle in the last 5 min of
    // a window, or not skipped, falls through and the checks run again at their old place,
    // unchanged. Proof sketch: screening-skip.js. Nothing between here and the late check may
    // write _verdictCache / _lastDeclinedCandidates or change the passing set (test-guarded).
    {
      const early = screeningSkipDecision({
        passing,
        lastDeclined: _lastDeclinedCandidates,
        verdictCache: _verdictCache,
        cooldownMin: config.opportunity.retriggerCooldownMin,
        verdictCacheEnabled: config.screening.verdictCacheEnabled,
        verdictTtlMin: config.screening.verdictCacheTtlMin,
        now: Date.now(),
        marginMs: SCREENING_EARLY_SKIP_MARGIN_MS,
      });
      if (early.kind) {
        // The Darwinian signal capture the candidate-block builder would have staged; the LP
        // study only from its cache (no request) — absent when the cache had expired.
        if (config.darwin?.enabled) {
          const studied = new Set(config.screening.lpStudyEnabled
            ? passing.slice(0, config.screening.lpStudyMaxPools ?? 4).map(({ pool }) => pool.pool)
            : []);
          for (const c of passing) {
            const peek = studied.has(c.pool.pool) ? peekCachedLpStudy(c.pool.pool) : { hit: false };
            stageCandidateSignals(c, peek.hit ? peek.data : undefined);
          }
        }
        if (early.kind === "verdict_cache") pruneVerdictCache(_verdictCache, { ttlMs: early.verdict.ttlMs, now: Date.now() });
        candidatesReachedLLM = true; // as on the late skip: candidates existed, not a starvation cycle
        cycle.notAsked = { kind: early.kind, declined: early.declined };
        screenReport = reportScreeningSkip({ kind: early.kind, declined: early.declined, verdict: early.verdict, passing });
        log("cron", `[SCREEN_SKIP_EARLY] ${early.kind} — skipped before the active-bin reads (${passing.length}) and the LP study${config.screening.lpStudyEnabled ? ` (${Math.min(passing.length, config.screening.lpStudyMaxPools ?? 4)} pool(s))` : " (off)"}`);
        recordFunnel();
        return screenReport;
      }
    }

    const dossier = startCandidateDossier(passing, { tokenHostRefused }); // not awaited: collected after the deploy checks

    // Pre-fetch active_bin for all passing candidates in parallel
    const activeBinResults = await Promise.allSettled(
      passing.map(({ pool }) => getActiveBin({ pool_address: pool.pool }))
    );

    // Top-LP study (advisory, tools/study.js; 8 s for all of them together, cached) — only the few post-filter candidates.
    const lpStudies = config.screening.lpStudyEnabled
      ? await getLpStudiesForCycle(passing.slice(0, config.screening.lpStudyMaxPools ?? 4).map(({ pool }) => pool.pool))
      : {};

    // Darwinian signal capture per candidate (the text the model reads is built below, after the last
    // reasons not to ask it: screener-goal.js).
    if (config.darwin?.enabled) {
      for (const { pool, sw, n, ti } of passing) stageCandidateSignals({ pool, sw, n, ti }, lpStudies[pool.pool]);
    }

    // Advisory only (Phase 1): null until there's enough history to be meaningful.
    const timingAdvisory = formatDeployTimingAdvisory();

    let deployAttempted = false;
    let attemptedPool = null;
    let deploySucceeded = false;
    let gateRefusal = null; // Q1: set when the exclusive section deferred a deploy (enforce only)
    cycle.refusal = () => (gateRefusal ? { reason: gateRefusal.reason, pool: attemptedPool } : null);
    candidatesReachedLLM = true; // ≥1 candidate survived the funnel and is being evaluated by the LLM

    // Declined-candidates suppressor — identical set was declined by the LLM within the
    // cooldown: skip the call, the answer won't change. candidatesReachedLLM stays true
    // (candidates DID exist — this must not feed the starvation counter).
    // The same check also runs earlier (see "Early skip" above); here it runs exactly as it
    // always has, for the cycles the early call left alone (screening-skip.js, margin 0).
    const declinedLate = declinedSetDecision({
      passing, last: _lastDeclinedCandidates, cooldownMin: config.opportunity.retriggerCooldownMin, now: Date.now(),
    });
    const candidateFp = declinedLate.fp;
    if (declinedLate.skip) {
      cycle.notAsked = { kind: "declined_set", declined: declinedLate };
      screenReport = reportScreeningSkip({ kind: "declined_set", declined: declinedLate, passing });
      recordFunnel();
      return screenReport;
    }
    // Per-pool verdict cache — skips even when the SET differs, as long as every
    // individual candidate was recently declined and its metrics haven't moved.
    if (config.screening.verdictCacheEnabled !== false) {
      const now = Date.now();
      const verdict = verdictCacheDecision({
        passing, cache: _verdictCache, enabled: config.screening.verdictCacheEnabled, ttlMin: config.screening.verdictCacheTtlMin, now,
      });
      pruneVerdictCache(_verdictCache, { ttlMs: verdict.ttlMs, now }); // prune expired
      if (verdict.skip) {
        cycle.notAsked = { kind: "verdict_cache" };
        screenReport = reportScreeningSkip({ kind: "verdict_cache", verdict, passing });
        recordFunnel();
        return screenReport;
      }
      if (verdict.needsJudgment.length < passing.length) {
        log("cron", `[VERDICT_CACHE] ${passing.length - verdict.needsJudgment.length}/${passing.length} candidate(s) cached NO-DEPLOY, ${verdict.needsJudgment.length} changed/new — running LLM on the full set`);
      }
    }
    screenPollPhase("llm"); // Q1 shadow bookkeeping
    // The deploy check of each candidate, on a fresh pool read right before the question: in parallel, 4 s
    // for all of them. It marks a block; no candidate is dropped, and the check at the call decides.
    const previewFacts = { amountSol: deployAmount, positions: prePositions.positions, balanceSol: currentBalance.sol, solPriceUsd: currentBalance.sol_price };
    const activeBins = activeBinResults.map((r) => (r.status === "fulfilled" ? r.value?.binId : null));
    const previewUntil = Date.now() + DEPLOY_PREVIEW_BUDGET_MS;
    const checks = await previewDeploys(passing.map((c) => c.pool), previewFacts);
    if (dossier && currentContextMode() === "on") {
      await retryMissing({ passing, checks, bins: activeBins, untilMs: previewUntil, rerunChecks: (pools, budgetMs) => (_discoveryRateGate.isPaused(Date.now()) ? [] : previewDeploys(pools, previewFacts, { budgetMs })), readBin: (pool) => getActiveBin({ pool_address: pool }) });
    }
    // Third and last "do not ask again" check, on the fresh deploy checks: a refused pool the model has already
    // been shown is no reason to ask again, nor to ask again about the pools it declined beside it.
    const preview = previewSkipDecision({
      candidateFp, passing, checks, memory: _refusalMemory, last: _lastDeclinedCandidates, verdictCache: _verdictCache,
      cooldownMin: config.opportunity.retriggerCooldownMin, verdictCacheEnabled: config.screening.verdictCacheEnabled, verdictTtlMin: config.screening.verdictCacheTtlMin, now: Date.now(),
    });
    if (preview.skip) {
      rememberRefusals({ passing, checks, memory: _refusalMemory, declined: false, now: Date.now() });
      markPreviewRefusals(passing.map((c) => c.pool), checks, { onlyExpired: true });
      saveDeclines();
      cycle.notAsked = { kind: "preview_refused", refused: preview.refused, checks };
      screenReport = reportScreeningSkip({ kind: "preview_refused", refused: preview.refused, checks, passing });
      recordFunnel();
      return screenReport;
    }
    const evidence = cycleEvidence(passing, { lpStudies, trackedWallets: trackedLpWalletCount() });
    // The situation and each candidate's dossier (null: mode off). Shadow waits for nothing: what is there is logged.
    let context = dossier ? roleContext("SCREENER", { wallet: currentBalance, positions: prePositions, sizeSol: deployAmount }) : null;
    let told = null;
    if (context) try {
      told = assembleContext({
        context, manifest: contextManifest, passing, checks, lpStudies, bins: activeBins, memory: _poolDecisions, decisions: getRecentDecisions(100), extraParts: dossierExtraParts(),
        parts: await dossier.collect(context.shown ? Math.min(DOSSIER_SETTLE_MS, previewUntil - Date.now()) : 0), hasStory: (c) => tokenStory(c.n) != null,
        lpAsked: new Set(config.screening.lpStudyEnabled ? passing.slice(0, config.screening.lpStudyMaxPools ?? 4).map((c) => c.pool.pool) : []),
      });
      log("context", told.line);
    } catch (e) { context = told = null; log("context_warn", `[CONTEXT] role=SCREENER: not built (${e?.name || "error"}), asking without it`); }
    const research = startDeployResearch({ passing, checks, bins: activeBins, facts: previewFacts, depositUsd: deployUsd, tokenHostRefused, onKeptBack: (reason, pool) => { gateRefusal = { reason }; attemptedPool = pool; } });
    const goal = screeningGoal({
      research: research ? researchPrompt(config.llm.deployResearchBudgetSec) : null,
      strategyBlock,
      positionsLine: `${positionsTowardCap(prePositions.positions)}/${config.risk.maxPositions}${config.risk.maxPositionsExcludeHold === true ? ` (held positions excluded; ${prePositions.total_positions} open in total)` : ""}`,
      sol: currentBalance.sol, deployAmount, timingAdvisory, evidence, env: told?.env,
      blocks: candidateBlocks(told?.passing ?? passing, { deployUsd, deploySol: deployAmount, lpStudies, evidence, checks, activeBins, extras: told?.extras }),
      hasDegen: passing.some((c) => c.pool?._degenLane),
    });
    llmTiming = createLlmTiming();
    cycle.asked = true;
    const { content, noToolFallback } = await agentLoop(goal, config.llm.maxSteps, [], "SCREENER", config.llm.screeningModel, 2048, {
        llmTiming,
        decisionTrace: decisionFeed.screeningTrace({ passing, checks, research: () => research?.record() ?? null }),
        research, // null: no research this cycle (deploy-research.js)
        candidateFacts: (addr) => factsOfCandidate(passing.find((c) => c.pool?.pool === addr)?.pool),
        context: dossier ? context ?? false : null, // false: it could not be built, the loop goes without one
        defaultRangeDeploys: true, // the bins in the call are the formula's (runup-entry.js)
        // Q1: a transaction tool runs inside the exclusive section in mode enforce (no toolGate otherwise)
        ...(_screeningCycleMode === "enforce" ? { toolGate: (name, run) => screeningToolGate(name, run, (r) => { gateRefusal = r; }) } : {}),
        onToolStart: async ({ name, args: input }) => {
          if (TX_TOOLS.has(name)) screenPollPhase("deploy"); // Q1 shadow bookkeeping
          if (name === "deploy_position") { deployAttempted = true; attemptedPool = input?.pool_address ?? attemptedPool; cycle.attempted ??= input?.pool_address ?? "?"; }
          let poolName = null;
          if (input?.pool_address) {
            poolName = passing.find(c => c.pool?.pool === input.pool_address)?.pool?.name;
          }
          await liveMessage?.toolStart(name, { poolName, amountSol: input?.amount_y || input?.amount_sol, covers: false });
        },
        onToolFinish: async ({ name, args: input, result, success }) => {
          if (TX_TOOLS.has(name)) screenPollPhase("llm"); // Q1 shadow bookkeeping
          if (name === "deploy_position") {
            deployAttempted = true;
            const landed = Boolean(success && result?.success !== false && !result?.error && !result?.blocked);
            deploySucceeded ||= landed; // a second, refused call does not undo a deploy that landed
            cycle.deploy ??= { pool: input?.pool_address, result, ok: landed }; // the first call is the attempt
            if (landed) {
              deployedThisCycle = true;
              deployedPoolName = passing.find(c => c.pool?.pool === input?.pool_address)?.pool?.name ?? result?.pool_name ?? null;
            }
          }
          let poolName = null;
          if (input?.pool_address) {
            poolName = passing.find(c => c.pool?.pool === input.pool_address)?.pool?.name;
          }
          await liveMessage?.toolFinish(name, result, success, { poolName, amountSol: input?.amount_y || input?.amount_sol, covers: false });
        },
      });
    screenPollPhase("other"); cycle.answer = { content, failed: noToolFallback === true }; // Q1 shadow bookkeeping
    // Declined fingerprint, verdict cache and decision log (screening-poller.js
    // screeningOutcomeBookkeeping — the parent's inline logic, plus the Q1 gate refusal).
    // candidateFp is the sorted pool addresses (screening-skip.js); null is never stored. Per-pool
    // NO-DEPLOY verdicts only on a genuine judgment decline: a no-tool fallback is a model
    // failure, a failed deploy attempt means the model WANTED one of these pools. A deploy the
    // exclusive section deferred (screeningPollerMode=enforce) writes neither and is logged as
    // deploy_deferred.
    const outcome = screeningOutcomeBookkeeping({
      deploySucceeded, deployAttempted, noToolFallback, gateRefused: !!gateRefusal, refusedPools: previewRefusedPools(checks), candidateFp: preview.fp,
      verdictCacheEnabled: config.screening.verdictCacheEnabled, passing, content, now: Date.now,
    });
    if (!deployAttempted && !noToolFallback) markPreviewRefusals(passing.map((c) => c.pool), checks);
    if (outcome.declined !== "keep") _lastDeclinedCandidates = outcome.declined;
    rememberRefusals({ passing, checks, memory: _refusalMemory, declined: outcome.declined !== "keep" && !deploySucceeded, now: Date.now() });
    if (outcome.clearVerdictCache) _verdictCache.clear(); // the book changed — stale NO-DEPLOY judgments no longer apply
    for (const [k, v] of outcome.verdictEntries) _verdictCache.set(k, v);
    if (deployAttempted || !noToolFallback) _poolDecisions.note(passing, { attempted: attemptedPool, deployed: deploySucceeded ? attemptedPool : null });
    const funnelAppend = buildFunnelReport(funnelStageCounts, funnelAllFiltered);
    if (noToolFallback) {
      // Model declined to emit a tool call this cycle — present as a calm info
      // notice, not a deploy/no-deploy report, and don't log it as a decision.
      log("cron", "Screening: model returned no tool call — no action this cycle");
      screenReport = `ℹ️ ${content}`;
    } else {
      screenReport = funnelAppend ? `${content}\n\n─────────────\n${funnelAppend}` : content;
      // Display only: remember the model's answer so later "skipped" reports can show it.
      noteScreenVerdict({ at: Date.now(), text: content, deployed: deployedThisCycle, candidates: passing, took: llmTiming.took() });
    }
    saveDeclines(); // not waited for
    if (gateRefusal?.reason && outcome.decision) Object.assign(outcome.decision, { summary: "Deploy kept back by the system", reason: gateRefusal.reason });
    if (outcome.decision) {
      appendDecision({
        type: outcome.decision.type,
        actor: "SCREENER",
        summary: outcome.decision.summary,
        reason: outcome.decision.useContent ? stripThink(content).slice(0, 500) : outcome.decision.reason,
        metrics: {
          candidates: passing.map(p => ({
            name: p.pool?.name,
            pool: p.pool?.pool,
            intel_score: p.pool?._intelScore ? {
              total: p.pool._intelScore.total,
              safety: p.pool._intelScore.safety,
              yield: p.pool._intelScore.yield,
              momentum: p.pool._intelScore.momentum,
              trust: p.pool._intelScore.trust,
            } : null
          }))
        }
      });
    }

    try {
      const screeningFunnelData = buildScreeningFunnel({
        totalScanned: topCandidates?.total_screened || 0, candidates, passing,
        reachedLlm: candidatesReachedLLM, deployedName: deployedThisCycle ? deployedPoolName : null,
        stageCounts: funnelStageCounts, allFiltered: funnelAllFiltered,
      });
      if (deployedThisCycle && !screeningFunnelData.deployed) screeningFunnelData.deployed = 1;
      setLastScreeningFunnel(screeningFunnelData);
      publishReportTracked({ screeningFunnel: screeningFunnelData });
    } catch (funnelErr) {
      log("cron_warn", `Failed to compile screening funnel telemetry: ${funnelErr.message}`);
    }
  } catch (error) {
    cycle.failed = `The cycle stopped on an error: ${error?.message}`;
    log("cron_error", `Screening cycle failed: ${error.message}`);
    recordError("llm_error", `Screening cycle failed: ${error.message}`);
    screenReport = `🚨 <b>Screening cycle failed:</b> <code>${escapeHTML(error.message)}</code>`;
  } finally {
    releaseScreeningBusy();
    endCycle(cycle); // every way out of the main part, once
    // Cycle-based starvation tracking + relaxer (deadlock breaker). Never allowed
    // to break the cycle — fully try/catch-isolated.
    if (candidatesReachedLLM || funnelRan) {
      await maybeRelaxOnStarvation({ reachedLLM: candidatesReachedLLM }).catch((e) =>
        log("cron_error", `Starvation relaxer failed (non-fatal): ${e.message}`));
    }
    // Report gate. Normally silent cycles (the 45s opportunity poller) stay quiet —
    // that's the point of `silent`. But a cycle that actually DEPLOYED must always
    // report, because the report IS the reasoning: `screenReport` is the LLM's own
    // rationale for the entry. Without this, an opportunity-triggered deploy emitted
    // only the bare "🚀 Deployed" notify and the rationale was written to the log and
    // then thrown away (regression since c915e6c added the silent poller).
    // Silent + deployed → no live bubble exists, so this takes the sendHTML branch:
    // a brand-new message, which pushes a notification.
    if ((!silent || deployedThisCycle) && telegramEnabled()) {
      if (screenReport) {
        // Bubbles are edited in place, so the Telegram timestamp is frozen at
        // creation — surface the actual refresh time in the content (same as the
        // management bubble's 🕐 stamp, WIB).
        const updatedAt = fmtWib(Date.now(), "time_s");
        const htmlReport = `${markdownToTelegramHTML(stripThink(screenReport))}\n\n🕐 updated <code>${updatedAt}</code>` +
          `\n${formatLlmStatusLine({ roleModel: config.llm.screeningModel, took: llmTiming?.took() ?? null })}`;
        if (liveMessage) {
          await liveMessage.finalize(htmlReport)
            .catch((e) => log("telegram_error", `Screening cycle finalize failed: ${e.message}`));
          // finalize(asNewMessage) can move the bubble — track the id we'll edit next.
          rememberRollingMessage("screening", liveMessage.getMessageId?.());
        } else sendHTML(`🔍 <b>Screening Cycle</b>\n\n${htmlReport}`)
          .catch((e) => log("telegram_error", `Screening cycle send failed: ${e.message}`));
      }
    }
  }
  return screenReport;
}

/**
 * Consecutive-empty-cycle tracker + cycle-based starvation relaxer.
 *
 * Breaks the zero-deploy deadlock: the closed-loop evolution relaxer only fires
 * on a close, so a screener returning zero candidates can never loosen its own
 * floors. When ≥1 candidate reaches the LLM the counter resets; otherwise it
 * accrues, and once it crosses starvationRelaxAfterEmptyCycles (with the cooldown
 * satisfied) we step the tightest evolution-owned floor back toward baseline.
 *
 * @param {{ reachedLLM: boolean }} opts
 */
async function maybeRelaxOnStarvation({ reachedLLM }) {
  const cfg = config.screening;
  const prev = getScreeningStarvation();

  if (reachedLLM) {
    if (prev.emptyCycles !== 0) saveScreeningStarvation({ ...prev, emptyCycles: 0 });
    return;
  }

  const emptyCycles = (prev.emptyCycles || 0) + 1;
  const threshold = Number(cfg.starvationRelaxAfterEmptyCycles ?? 12);
  if (emptyCycles >= threshold) {
    log("cron", `⚠️ ${emptyCycles} consecutive empty screening cycles`);
  } else {
    log("cron", `Screening produced no candidates (${emptyCycles} consecutive empty cycle${emptyCycles === 1 ? "" : "s"})`);
  }

  // Audit 01 §2: the relaxer is the other half of the evolution loop — while evolution is
  // frozen for ledger reconciliation it must not move floors either (it lowered
  // minIntelScore 61→52 on 2026-09-24 with the freeze on).
  if (cfg.starvationRelaxEnabled === false || cfg.evolutionEnabled === false) {
    saveScreeningStarvation({ ...prev, emptyCycles });
    return;
  }

  const cooldownMs = Number(cfg.starvationRelaxCooldownHours ?? 3) * 3_600_000;
  const lastRelaxedAt = prev.lastRelaxedAt ? Date.parse(prev.lastRelaxedAt) : null;
  const cooldownOk = lastRelaxedAt == null || (Date.now() - lastRelaxedAt) >= cooldownMs;

  if (emptyCycles >= threshold && cooldownOk) {
    const result = await applyStarvationRelaxation({ trigger: `cycle-based: ${emptyCycles} empty cycles` });
    // Advance lastRelaxedAt regardless of whether a floor actually moved — otherwise
    // an already-at-baseline set would retry every cycle. Counter keeps accruing so
    // the next step fires after another full cooldown if still starved.
    saveScreeningStarvation({ emptyCycles, lastRelaxedAt: new Date().toISOString() });
    if (result.changed && Object.keys(result.changes).length > 0) {
      const summary = Object.entries(result.changes).map(([k, v]) => `${k}→${v}`).join(", ");
      log("evolve", `Starvation relaxer stepped floors: ${summary}`);
      if (telegramEnabled()) {
        sendHTML(`🔧 <b>Starvation relaxer</b> (${emptyCycles} empty cycles)\nRelaxed: <code>${escapeHTML(summary)}</code>`)
          .catch((e) => log("telegram_error", `notify starvation-relaxer failed: ${e.message}`));
      }
    } else {
      log("evolve", "Starvation relaxer triggered but all floors already at baseline — nothing to relax");
    }
  } else {
    saveScreeningStarvation({ ...prev, emptyCycles });
  }
}

// Open positions that count against risk.maxPositions (held ones excluded when the toggle is on).
function positionsTowardCap(positions) {
  return countPositionsTowardCap(positions, {
    excludeHold: config.risk.maxPositionsExcludeHold === true,
    isHeld: (addr) => getTrackedPosition(addr)?.hold_mode === true,
  });
}

// Most recent wallet AUM object from the piggyback balance sample, reused by the
// dashboard-report publish so it can carry the held-token list without making its
// own (network) wallet call. See the assignment in recordBalanceHistory().
let _lastSampledAum = null;
// The same sample's open-limit-order read ({ sol, count } | null) — shown beside the
// management header's wallet total, never in it (mgmt-header.js).
let _lastSampledOrders = null;
// Previous sample's total, to spot a deposit/withdrawal-sized step between two samples.
let _lastSampledTotalSol = null;
let _baselineScanInFlight = false;
let _baselineRescanBudget = 0;

/**
 * Scan for new on-chain deposits/withdrawals and announce them. Incremental via the
 * last_signature checkpoint. Returns true when the baseline changed.
 */
async function runBaselineScan(source = "hourly", scanOpts = {}) {
  if (_baselineScanInFlight) return false;
  _baselineScanInFlight = true;
  try {
    const beforeState = getBaselineState();
    const beforeDeposited = beforeState.total_deposited || 0;
    const beforeWithdrawn = beforeState.total_withdrawn || 0;
    const beforeSigs = new Set((beforeState.withdrawals || []).map((w) => w?.signature));
    const { getBaselineDeposits } = await import("./tools/wallet.js");
    const res = await getBaselineDeposits(scanOpts);
    // The skimmer trusts the capital figure only right after a scan that read every
    // new signature (no error, not stopped on an unfetchable one).
    _lastBaselineScanResult = { at: Date.now(), ok: !res?.error && !res?.aborted && !getBaselineState()?.stuck_signature, primary: !!scanOpts.conn };
    let changed = false;
    if (!res.error && (res.total_deposited || 0) > beforeDeposited) {
      const added = Math.round((res.total_deposited - beforeDeposited) * 1e6) / 1e6;
      changed = true;
      log("cron", `Baseline: detected new deposit(s) +${added} SOL → total ${res.total_deposited} (${source} scan)`);
      sendHTML(`💰 <b>Deposit detected</b>: +${fmtSolUsd(added)}\nBaseline is now ◎${res.total_deposited.toFixed(4)} — ROI rebased.`)
        .catch((e) => log("telegram_error", `notify deposit-detected failed: ${e.message}`));
    }
    if (!res.error && (res.total_withdrawn || 0) > beforeWithdrawn) {
      changed = true;
      // Skims (journal signature or skim flag) are announced by the skimmer itself (2026-11-25).
      let journalSigs = new Set();
      try { journalSigs = new Set(getSkims().map((s) => s.signature)); } catch { /* unreadable journal: notice as before */ }
      const pulled = newOperatorWithdrawalSol(beforeSigs, res.withdrawals || [], journalSigs);
      log("cron", `Baseline: detected new withdrawal(s) → total withdrawn ${res.total_withdrawn}; ◎${pulled} not from skims (${source} scan)`);
      if (pulled > 0) {
        sendHTML(`📤 <b>Withdrawal detected</b>: −${fmtSolUsd(pulled)} — Net Profit rebased.`)
          .catch((e) => log("telegram_error", `notify withdrawal-detected failed: ${e.message}`));
      }
    }
    return changed;
  } catch (e) {
    log("cron_error", `Baseline deposit scan failed: ${e.message}`);
    return false;
  } finally {
    _baselineScanInFlight = false;
  }
}

async function recordBalanceHistory({ freshPositions = true } = {}) {
  try {
    const lastTs = await latestBalanceTs();
    if (lastTs != null) {
      const timeDiff = Date.now() - lastTs;
      // Min-gap guard: below the management cadence so the piggyback sample
      // (end of each 3-min cycle) isn't skipped, while still deduping the
      // 5-min cron against a just-recorded piggyback sample (and vice versa).
      if (timeDiff < 2.5 * 60 * 1000) {
        log("state", `[Balance History] Skipping logging, last entry is only ${Math.round(timeDiff / 1000 / 60)} minutes old.`);
        return;
      }
    }

    // Always-on poller: a close can land between the two halves of a sample (wallet, positions). Such a sample
    // would count the position twice or not at all; the next one is minutes away.
    const runsBefore = walletOps.stats().runs;
    const settled = () => !_alwaysOn || (!walletOps.busy() && walletOps.stats().runs === runsBefore && (freshPositions || positionsCacheCurrent()));
    if (!settled()) { log("state", "[Balance History] Skipping sample: a wallet operation is running or has just ended"); return; }
    const wallet = await getWalletBalances({ freshPositions });
    if (!settled()) { log("state", "[Balance History] Skipping sample: a wallet operation ran during it"); return; }
    if (wallet.error) {
      log("cron_error", `Failed to get wallet balance for history: ${wallet.error}`);
      return;
    }
    const aum = wallet.aum || {};
    if (aum.pro_unread) {
      log("state", "[Balance History] Skipping sample: a DLMM Pro position has no current value");
      return;
    }
    if (aum.untracked_position_count > 0 && aum.valuation_complete !== true) {
      log("state", `[Balance History] Skipping sample: ${aum.untracked_position_count} newly discovered position(s) have incomplete valuation`);
      return;
    }
    // Hand the AUM to the next dashboard-report publish. The report is published
    // BEFORE this piggyback sample runs (it must not wait on a Helius call), so
    // the doc carries the previous sample's held-token list — at most one cycle
    // (~3 min) stale, which is fine for a "what's sitting unsold" panel and costs
    // no extra network call. Null until the first sample lands after a restart,
    // and report.js omits the block when it's null.
    _lastSampledAum = aum;
    const idleSol = aum.idle_sol || 0;
    const deployedSol = aum.deployed_sol || 0;
    const unclaimedFeesSol = aum.unclaimed_sol || 0;
    // Fold recoverable ATA rent into the stored rent component so totalSol stays
    // = idle+deployed+unclaimed+rent+tokens (keeps the dashboard's recompute
    // consistent and the chart flat across open/close — see ATA rent reclaim
    // work). tokensSol is the held-SPL-token component (base tokens left over
    // from the exit-swap guard / dust sweeper) — without it the recompute would
    // silently disagree with the stored totalSol.
    const rentSol = (aum.rent_sol || 0) + (aum.recoverable_rent_sol || 0);
    const tokensSol = aum.tokens_sol || 0;
    const totalSol = aum.total_sol || 0;
    const solPriceUsd = wallet.sol_price || 0;
    const totalUsd = aum.total_usd || 0;
    // The operator's open Meteora limit orders, recorded BESIDE totalSol, never in it:
    // totalSol excludes order escrow by contract (the dashboard adds open orders on
    // top of it). null when the feed is down and no recent value is cached.
    const orders = await getOpenLimitOrderValue(wallet.wallet).catch(() => null);
    _lastSampledOrders = orders;

    await recordBalanceEntry({
      ts: new Date().toISOString(),
      idleSol: Math.round(idleSol * 100000) / 100000,
      deployedSol: Math.round(deployedSol * 100000) / 100000,
      unclaimedFeesSol: Math.round(unclaimedFeesSol * 100000) / 100000,
      rentSol: Math.round(rentSol * 100000) / 100000,
      tokensSol: Math.round(tokensSol * 100000) / 100000,
      totalSol: Math.round(totalSol * 100000) / 100000,
      solPriceUsd: Math.round(solPriceUsd * 100) / 100,
      totalUsd: Math.round(totalUsd * 100) / 100,
      ...(orders ? {
        limitOrdersSol: Math.round(orders.sol * 100000) / 100000,
        limitOrdersUsd: Math.round(orders.usd * 100) / 100,
        limitOrdersCount: orders.count,
      } : {}),
    });
    log("state", `[Balance History] Logged entry. Total SOL: ${totalSol.toFixed(4)}, Total USD: $${totalUsd.toFixed(2)}${orders?.count ? ` (+ ${orders.count} open limit order(s) ◎${orders.sol.toFixed(4)} outside AUM${orders.stale ? ", stale" : ""})` : ""}`);
    // A step between two samples is usually a deposit or withdrawal: scan now instead of
    // waiting for the hourly :50 scan, and once more on the next sample if the RPC had not
    // indexed the transfer yet.
    const jumped = isBalanceJump(_lastSampledTotalSol, { totalSol, idleSol });
    if (jumped) {
      _baselineRescanBudget = 2;
      log("cron", `[BALANCE_JUMP] total ◎${Number(_lastSampledTotalSol.totalSol).toFixed(4)} → ◎${totalSol.toFixed(4)}, idle ◎${Number(_lastSampledTotalSol.idleSol).toFixed(4)} → ◎${idleSol.toFixed(4)} between samples — scanning for deposits/withdrawals now`);
    }
    _lastSampledTotalSol = { totalSol, idleSol };
    if (_baselineRescanBudget > 0) {
      _baselineRescanBudget -= 1;
      runBaselineScan("balance-jump").then((changed) => { if (changed) _baselineRescanBudget = 0; }).catch(() => {});
    }
  } catch (err) {
    log("cron_error", `Failed to record balance history: ${err.message}`);
  }
}

export function startCronJobs() {
  stopCronJobs(); // stop any running tasks before (re)starting

  // Populate initially
  recordBalanceHistory().catch((e) => log("cron_error", `Initial balance history log failed: ${e.message}`));

  const mgmtTask = cron.schedule(`*/${Math.max(1, config.schedule.managementIntervalMin)} * * * *`, async () => {
    if (_managementBusy) return;
    timers.managementLastRun = Date.now();
    // quiet: only message Telegram when an action is taken or the position
    // state changed since the last notification (no every-interval STAY spam).
    await runManagementCycle({ quiet: true });
  });

  const screenTask = cron.schedule(`*/${Math.max(1, config.schedule.screeningIntervalMin)} * * * *`, runScreeningCycle);

  // healthCheckIntervalMin (default 60 → `0 */1 * * *`, i.e. the historical hourly :00 tick).
  const healthEveryMin = Math.max(1, Math.round(Number(config.schedule.healthCheckIntervalMin) || 60));
  const healthCron = healthEveryMin >= 60
    ? `0 */${Math.max(1, Math.round(healthEveryMin / 60))} * * *`
    : `*/${healthEveryMin} * * * *`;
  const healthTask = cron.schedule(healthCron, async () => {
    if (_managementBusy) return;
    const releaseManagementFlag = _managementFlag.take("health_check");
    try {
      _managementPhase = "health_check"; // poll-gap cause label only
      log("cron", "Starting health check");
      // Health telemetry must be read-only. A MANAGER agent exposes close/claim
      // tools, so using agentLoop here allowed a health summary to become an
      // autonomous close (Qenis-SOL, 2026-08-30). Keep the hourly check useful
      // without granting it any action-capable tool path.
      const [wallet, live] = await Promise.all([
        getWalletBalances({ freshPositions: false }),
        getMyPositions({ force: true, silent: true }),
      ]);
      const open = live?.positions || [];
      const held = open.filter((p) => p.hold_mode === true || getTrackedPosition(p.position)?.hold_mode === true).length;
      const oor = open.filter((p) => p.in_range === false).length;
      const totalSol = Number(wallet?.aum?.total_sol ?? wallet?.sol ?? 0);
      log("cron", `Health check: ${open.length} open position(s), ${held} On Hold, ${oor} OOR, wallet/AUM ${Number.isFinite(totalSol) ? totalSol.toFixed(4) : "?"} SOL`);
      if (live?.error) log("cron_warn", `Health check position read degraded: ${live.error}`);
    } catch (error) {
      log("cron_error", `Health check failed: ${error.message}`);
    } finally {
      releaseManagementFlag();
      _managementPhase = null;
    }
  });

  // Morning Briefing at 8:00 AM UTC+7 (1:00 AM UTC)
  const briefingTask = cron.schedule(`0 1 * * *`, async () => {
    await runBriefing();
  }, { timezone: 'UTC' });

  // Every 6h — catch up if briefing was missed (agent restart, crash, etc.)
  const briefingWatchdog = cron.schedule(`0 */6 * * *`, async () => {
    await maybeRunMissedBriefing();
  }, { timezone: 'UTC' });

  // Fast PnL poller — the real-time exit path between management cycles, no LLM.
  // Runs on public infra (RPC + Jupiter + Meteora deposits) so it can poll aggressively.
  // Exits require `confirmTicks` consecutive confirming polls (registerExitSignal) so a
  // single noisy tick can't close a position; confirmed exits close DIRECTLY here (no
  // management-interval cooldown gate that used to swallow rule hits).
  const pnlPollMs = Math.max(1, Number(config.pnl.pollIntervalSec ?? 3)) * 1000;
  // Tick dedupe (db/tick-dedupe.js): an observation gap = TICK_GAP_FACTOR poll intervals without a reading.
  setTickPollerCadenceMs(pnlPollMs);
  setLiquidityTickCadenceMs(pnlPollMs);
  const confirmTicks = Math.max(1, Number(config.pnl.confirmTicks ?? 2));
  _pollGap.configure({ pollMs: pnlPollMs }); // Q2: threshold max(3 × interval, 20 s); no gap across a restart of the jobs
  let _pnlPollBusy = false;
  // Keep a short dwell before adopting an untracked on-chain position so a
  // deploy that is still finishing its local trackPosition write is not
  // double-counted. This is elapsed-time based rather than sighting-count
  // based because the poll interval can change at runtime.
  const ORPHAN_ADOPTION_DWELL_MS = 10_000;
  const ORPHAN_ADOPTION_BURST_INTERVAL_MS = Math.max(1, Number(config.pnl.adoptionBurstIntervalSec ?? 5)) * 1000;
  const ORPHAN_ADOPTION_BURST_WINDOW_MS = Math.max(30, Number(config.pnl.adoptionBurstWindowSec ?? 120)) * 1000;
  const _orphanCandidates = new Map(); // position_address -> { position, firstSeenAt, expiresAt }
  let _adoptionBurstBusy = false;
  const _missingTrackedCheckAt = new Map();
  const MISSING_TRACKED_CHECK_INTERVAL_MS = 30_000;
  const _externalCloseRepairAt = new Map();
  const EXTERNAL_CLOSE_REPAIR_INTERVAL_MS = 60_000;

  // Manual-position discovery remains owner-wide only as a fallback. Once a
  // candidate is seen, the bounded burst below checks only that position's
  // account every few seconds until it is adopted or the candidate expires.
  const observeOrphanPositions = async (result) => {
    if (!result?.positions) return;
    try {
      const trackedSet = new Set(getTrackedPositions(true).map((t) => t.position));
      const nowMs = Date.now();
      for (const p of result.positions) {
        if (!p?.position) continue;
        const trackedState = getTrackedPosition(p.position);
        const closedAt = trackedState?.closed_at ? new Date(trackedState.closed_at).getTime() : NaN;
        const snapshotAt = result.snapshot_at ? new Date(result.snapshot_at).getTime() : NaN;
        // A discovery result can be older than a close that completed while the
        // scan was being processed. Never treat that stale result as evidence that
        // the closed position is still an orphan.
        if (trackedState?.closed && Number.isFinite(closedAt) && Number.isFinite(snapshotAt) && closedAt >= snapshotAt) {
          _orphanCandidates.delete(p.position);
          log("state", `[PNL_DISCOVERY] suppressing stale orphan ${p.position}: state closed after snapshot`);
          continue;
        }
        if (trackedSet.has(p.position)) { _orphanCandidates.delete(p.position); continue; }
        const existing = _orphanCandidates.get(p.position);
        const firstSeenAt = existing?.firstSeenAt ?? nowMs;
        _orphanCandidates.set(p.position, {
          position: p,
          firstSeenAt,
          lastSeenAt: nowMs,
          expiresAt: firstSeenAt + ORPHAN_ADOPTION_BURST_WINDOW_MS,
        });
      }
      for (const k of [..._orphanCandidates.keys()]) {
        if (!result.positions.some((p) => p?.position === k)) _orphanCandidates.delete(k);
      }
    } catch (e) {
      log("cron_warn", `poller auto-adoption error (ignored): ${e.message}`);
    }
  };

  const adoptOrphanCandidate = async (candidate) => {
    const p = candidate?.position;
    if (!p?.position) return;
    const tracked = getTrackedPosition(p.position);
    if (tracked && !tracked.closed) {
      _orphanCandidates.delete(p.position);
      return;
    }
    const nowMs = Date.now();
    if (nowMs < candidate.firstSeenAt + ORPHAN_ADOPTION_DWELL_MS) return;
    if (nowMs >= candidate.expiresAt) {
      _orphanCandidates.delete(p.position);
      log("state", `[PNL_DISCOVERY] adoption burst expired for ${p.position}`);
      return;
    }

    // The discovery payload is a point-in-time observation. Recheck the
    // position account immediately before adoption so a close that landed
    // after the scan cannot reopen a just-closed state row. null means the
    // provider failed; retain the candidate for the next burst check.
    const stillLive = await isPositionAccountLive(p.position);
    if (stillLive === null) return;
    if (!stillLive) {
      _orphanCandidates.delete(p.position);
      log("state", `[PNL_DISCOVERY] dropping stale orphan ${p.position}: position account is closed`);
      return;
    }

    // The liveness read yields to the event loop. Re-read local state before
    // the synchronous adoption so a close completing during that read cannot
    // be undone by the discovery payload.
    const stateBeforeAdoption = getTrackedPosition(p.position);
    if (stateBeforeAdoption?.closed) {
      _orphanCandidates.delete(p.position);
      log("state", `[PNL_DISCOVERY] dropping stale orphan ${p.position}: state closed before adoption`);
      return;
    }

    const { adoptOrphanPosition } = await import("./state.js");
    const adopted = adoptOrphanPosition(p, { reason: "poller auto-adoption (manual deploy)" });
    _orphanCandidates.delete(p.position);
    if (!adopted) return;

    log("state", `Poller auto-adopted untracked position ${p.position} (${p.pair}) via 5s adoption burst`);
    // Keep the notification behind one final state/liveness check. The
    // adoption itself is synchronous, but a fast close can complete while
    // Telegram is still accepting the request; suppress that misleading
    // after-the-fact message instead of announcing a position no longer open.
    setTimeout(async () => {
      try {
        await waitForEntryTvl(p.position); // degen lane: the enricher stamps the lane seconds after the adoption
        const current = getTrackedPosition(p.position);
        const live = await isPositionAccountLive(p.position);
        if (!current || current.closed || live !== true) {
          log("state", `[PNL_DISCOVERY] suppressed adoption notification for ${p.position}: position closed before send`);
          return;
        }
        const dwellSeconds = Math.max(10, Math.round((Date.now() - candidate.firstSeenAt) / 1000));
        await sendMessage(`🩹 <b>Position Adopted</b>\n<code>${p.position.slice(0, 8)}…</code> (${tagPair(escapeHTML(p.pair), current)}) remained untracked for ~${dwellSeconds}s and was adopted — now tracked and protected. PnL baseline = value at adoption.${escapeHTML(proAdoptionNote(current, config.management))}${degenAdoptionNote(current)}`, "HTML");
      } catch (error) {
        log("telegram_error", `Position adoption notification failed: ${error.message}`);
      }
    }, 300);
  };

  const runAdoptionBurst = async () => {
    if (_adoptionBurstBusy || _orphanCandidates.size === 0) return;
    // Never compete with a management action, poll, or discovery read.
    // Candidates stay queued and the next 5s slot retries them.
    if (_managementBusy || _pnlPollBusy || _pnlDiscoveryBusy) return;
    if (_alwaysOn && walletOps.holds(CAPITAL)) return; // the new account may be the bot's own deploy or rebalance
    _adoptionBurstBusy = true;
    try {
      for (const candidate of [..._orphanCandidates.values()]) {
        if (_managementBusy || _pnlPollBusy || _pnlDiscoveryBusy) break;
        await adoptOrphanCandidate(candidate);
      }
    } catch (e) {
      log("cron_warn", `adoption burst check failed (ignored): ${e.message}`);
    } finally {
      _adoptionBurstBusy = false;
    }
  };

  // Discovery can be incomplete while the provider is catching up, so a
  // missing state row is never closed from set subtraction alone. Confirm each
  // missing account directly first; this moves the existing safe phantom-heal
  // behavior from the 15-minute reconciliation schedule into the discovery
  // fallback path without making partial scans authoritative.
  const repairPendingExternalCloses = async () => {
    const performancePositions = new Set(getAllPerformance().map((p) => p.position));
    const pending = getTrackedPositions(false).filter((p) =>
      p?.closed && p.external_close_pending === true && p.position && !performancePositions.has(p.position)
    );
    for (const tracked of pending) {
      const lastAttempt = _externalCloseRepairAt.get(tracked.position) || 0;
      if (Date.now() - lastAttempt < EXTERNAL_CLOSE_REPAIR_INTERVAL_MS) continue;
      _externalCloseRepairAt.set(tracked.position, Date.now());
      const repaired = await reconcileExternallyClosedPosition(tracked.position).catch((error) => ({
        recovered: false,
        error: error.message,
      }));
      if (repaired.recovered) {
        log("state", `[RECONCILIATION] recovered external close for ${tracked.position}: ${repaired.pnl_pct?.toFixed?.(2) ?? "?"}%`);
      } else if (repaired.error) {
        log("state", `[RECONCILIATION] external close repair deferred for ${tracked.position}: ${repaired.error}`);
      }
    }
  };

  const reconcileMissingTrackedPositions = async (result) => {
    if (!Array.isArray(result?.positions)) return;
    await repairPendingExternalCloses();
    const discovered = new Set(result.positions.map((p) => p?.position).filter(Boolean));
    const nowMs = Date.now();
    const missing = getTrackedPositions(true).filter((p) => p?.position && !discovered.has(p.position));
    for (const tracked of missing) {
      const lastChecked = _missingTrackedCheckAt.get(tracked.position) || 0;
      if (nowMs - lastChecked < MISSING_TRACKED_CHECK_INTERVAL_MS) continue;
      _missingTrackedCheckAt.set(tracked.position, nowMs);
      const stillLive = await isPositionAccountLive(tracked.position);
      // The bot's own close (or rebalance) of it is under way: the account is gone, the record is still to come.
      if (_alwaysOn && (_exitWatch.busy(tracked.position) || getTrackedPosition(tracked.position)?.closed)) { _missingTrackedCheckAt.delete(tracked.position); continue; }
      if (stillLive === false) {
        const repaired = await reconcileExternallyClosedPosition(tracked.position, {
          reason: "External close detected during discovery reconciliation",
        }).catch((error) => ({ recovered: false, error: error.message }));
        if (repaired.recovered) {
          log("state", `[RECONCILIATION] external close realized for ${tracked.position}: ${repaired.pnl_pct?.toFixed?.(2) ?? "?"}%`);
        } else {
          markPositionClosedByReconciliation(tracked.position, {
            minAgeMinutes: 5,
            note: repaired.error
              ? `Auto-closed during discovery reconciliation (position account absent); closed PnL lookup deferred: ${repaired.error}`
              : "Auto-closed during discovery reconciliation (position account absent); closed PnL lookup pending",
          });
        }
      } else if (stillLive === true) {
        log("pnl_safety", `[PNL_DISCOVERY] missing tracked position is still live: ${tracked.position}`);
      }
    }
    for (const position of _missingTrackedCheckAt.keys()) {
      if (discovered.has(position) || !peekTrackedPosition(position)?.closed) continue;
      _missingTrackedCheckAt.delete(position);
    }
  };

  let _pnlDiscoveryBusy = false;
  let _pnlDiscoveryPending = false;
  let _pnlDiscoveryReason = null;
  const pnlDiscoveryMs = Math.max(10, Number(config.pnl.discoveryIntervalSec ?? 30)) * 1000;
  const pnlDiscoveryFallbackMs = Math.max(
    pnlDiscoveryMs,
    Math.max(30, Number(config.pnl.discoveryFallbackIntervalSec ?? 300)) * 1000,
  );
  let _ownerDiscoveryWsHealthy = false;
  let _lastPnlDiscoveryAt = 0;
  const queuePnlDiscovery = (delayMs = 0, reason = null) => {
    _pnlDiscoveryPending = true;
    if (reason) _pnlDiscoveryReason = reason;
    if (_pnlDiscoveryRetryTimer || _pnlDiscoveryBusy) return;
    _pnlDiscoveryRetryTimer = setTimeout(() => {
      _pnlDiscoveryRetryTimer = null;
      runPnlDiscovery().catch((e) => log("cron_warn", `Queued PnL discovery failed (ignored): ${e.message}`));
    }, delayMs);
  };
  // Trailing re-read ENFORCE (trail-reread-enforce.js, 2026-12-17): the poller-flag side, here
  // because this closure owns _pnlPollBusy / _pnlDiscoveryBusy. `processBlocker` = the poller's own
  // skip test (owned: the caller already holds the management + poller flags) plus the process
  // drain, the close slot and a close of this position in flight. `runExclusive` checks everything
  // and takes the management flag + the poller tick flags in ONE synchronous step, so no poller
  // tick, management cycle or discovery read starts while the close on the re-read runs.
  const trailRereadProcessBlocker = (addr, { owned = false } = {}) => {
    if (isDraining()) return "the process is shutting down";
    if (_commandCloseInFlight) return "a dashboard close, limit-order close or skim holds the close slot";
    if (isPositionCloseInFlight(addr)) return "a close of this position is already in flight";
    const skip = pollerSkipReason({ managementBusy: owned ? false : _managementBusy, screeningBusy: _screeningBusy, pollBusy: owned ? false : (_pnlPollBusy || _pnlPollTickActive), discoveryBusy: _pnlDiscoveryBusy, skimSendInFlight: _skimSendInFlight, screeningExclusive: _screeningExclusive.active(), screeningPollerEnforce: _screeningCycleMode === "enforce" });
    return skip ? `the poller would not run now (${skip})` : null;
  };
  const runTrailRereadExclusive = async (check, work) => {
    const blocker = check();
    if (blocker || _managementBusy || _pnlPollBusy || _pnlPollTickActive) {
      return { ran: false, reason: blocker || "the management flag or a poller tick is held" };
    }
    const releaseManagementFlag = _managementFlag.take("trail_reread_close");
    try {
      _pnlPollBusy = true;
      _pnlPollTickActive = true;
      return { ran: true, result: await work() };
    } finally {
      releaseManagementFlag(); // only this close's hold
      _pnlPollBusy = false;
      _pnlPollTickActive = false;
      if (_pnlDiscoveryPending && !_managementBusy && !_screeningBusy) queuePnlDiscovery();
    }
  };
  // Harvest straddle decision (straddle-decision.js): the same exclusive section for its execution.
  // Nothing is held while the model is asked.
  const runStraddleDecisionExclusive = async (check, work) => {
    const blocker = check();
    if (blocker || _managementBusy || _pnlPollBusy || _pnlPollTickActive) {
      return { ran: false, reason: blocker || "the management flag or a poller tick is held" };
    }
    const releaseManagementFlag = _managementFlag.take("straddle_decision");
    try {
      _pnlPollBusy = true;
      _pnlPollTickActive = true;
      return { ran: true, result: await work() };
    } finally {
      releaseManagementFlag(); // only this decision's hold
      _pnlPollBusy = false;
      _pnlPollTickActive = false;
      if (_pnlDiscoveryPending && !_managementBusy && !_screeningBusy) queuePnlDiscovery();
    }
  };
  _straddleDecisionRuntime = { processBlocker: trailRereadProcessBlocker, runExclusive: runStraddleDecisionExclusive };
  // Position agent (close-runner.js): the same exclusive section for a close it decided or a window that ended.
  const runAgentExclusive = async (check, work) => {
    const blocker = check();
    if (blocker || _managementBusy || _pnlPollBusy || _pnlPollTickActive) {
      return { ran: false, reason: blocker || "the management flag or a poller tick is held" };
    }
    const releaseManagementFlag = _managementFlag.take("agent_close");
    try {
      _pnlPollBusy = true;
      _pnlPollTickActive = true;
      return { ran: true, result: await work() };
    } finally {
      releaseManagementFlag(); // only this close's hold
      _pnlPollBusy = false;
      _pnlPollTickActive = false;
      if (_pnlDiscoveryPending && !_managementBusy && !_screeningBusy) queuePnlDiscovery();
    }
  };
  // An exit a fixed rule confirmed and the agent only delayed (close-runner.js runDueExit). It does not wait for a
  // management or screening cycle: both could last minutes, and a dashboard close runs beside them too. It does
  // wait for the bot's own straddle or rebalance of this position, at most AGENT_RERANGE_MAX_MS from its start;
  // past that the close goes on and waits its 20 s in position-op-guard.js like any other.
  const agentLatchedBlocker = (addr) => {
    if (isDraining()) return "the process is shutting down";
    if (isPositionCloseInFlight(addr)) return "a close of this position is already in flight";
    if (reRangeRuns(positionReRange(addr), Date.now())) return "the bot is re-ranging this position";
    if (_pnlPollBusy || _pnlPollTickActive) return "a poller tick is running";
    return _skimSendInFlight ? "a skim is being sent" : null;
  };
  const runAgentLatched = async (check, work) => {
    const blocker = check();
    if (blocker) return { ran: false, reason: blocker };
    const releaseManagementFlag = _managementFlag.take("agent_latched_close");
    try {
      _pnlPollBusy = true;
      _pnlPollTickActive = true;
      return { ran: true, result: await work() };
    } finally {
      releaseManagementFlag(); // only this close's hold
      _pnlPollBusy = false;
      _pnlPollTickActive = false;
      if (_pnlDiscoveryPending && !_managementBusy && !_screeningBusy) queuePnlDiscovery();
    }
  };
  _agentRuntime = {
    latchedBlocker: agentLatchedBlocker, runLatched: runAgentLatched,
    waitBlocker: () => (_pnlPollBusy || _pnlPollTickActive ? "a poller tick is running" : _pnlDiscoveryBusy ? "an owner-discovery read is running" : null),
    processBlocker: trailRereadProcessBlocker, runExclusive: runAgentExclusive,
  };
  syncAgentMode({ boot: true });
  _trailRereadRuntime = {
    waitBlocker: () => (_pnlPollBusy || _pnlPollTickActive ? "a poller tick is running" : _pnlDiscoveryBusy ? "an owner-discovery read is running" : null),
    processBlocker: trailRereadProcessBlocker,
    runExclusive: runTrailRereadExclusive,
  };
  if (_exitRules === "enforce") {
    // exitRulesAlwaysOn: the three runners above take the position's exit slot instead of every flag. The poller,
    // the cycles and other positions' exits go on; the close itself waits only for what conflicts (wallet-ops.js).
    const slotBlocker = (addr, { owned = false } = {}) => {
      if (isDraining()) return "the process is shutting down";
      if (isPositionCloseInFlight(addr)) return "a close of this position is already in flight";
      if (reRangeRuns(positionReRange(addr), Date.now())) return "the bot is re-ranging this position";
      return !owned && _exitWatch.job(addr) ? "an exit of this position is being executed" : null;
    };
    const inSlot = (label) => async (check, work, addr) => {
      const blocker = check();
      if (blocker) return { ran: false, reason: blocker };
      const release = _exitWatch.claim(addr, label); // in the same synchronous step as the check
      if (!release) return { ran: false, reason: "an exit of this position is being executed" };
      try { return { ran: true, result: await work() }; } finally { release(); }
    };
    _straddleDecisionRuntime = { processBlocker: slotBlocker, runExclusive: inSlot("straddle decision") };
    _trailRereadRuntime = { waitBlocker: () => null, processBlocker: slotBlocker, runExclusive: inSlot("close on the re-read") };
    _agentRuntime = { waitBlocker: () => null, processBlocker: slotBlocker, runExclusive: inSlot("position agent close"), latchedBlocker: (addr) => slotBlocker(addr), runLatched: inSlot("deferred rule exit") };
  }
  const runPnlDiscovery = async () => {
    // A busy guard must defer discovery, not drop it. The old return-only guard
    // could starve the 30s owner scan because the 5s PnL tick usually occupied
    // the entire gap between discovery attempts. That left manual positions
    // visible on-chain but absent from persisted state and therefore absent from
    // the dashboard. Management/screening retries are deliberately delayed by
    // one second; the fast-poller case is drained from its finally block.
    if (_managementBusy) {
      queuePnlDiscovery(1_000);
      return;
    }
    if (_pnlPollBusy || _pnlDiscoveryBusy) {
      _pnlDiscoveryPending = true;
      return;
    }
    _pnlDiscoveryPending = false;
    const triggerReason = _pnlDiscoveryReason;
    _pnlDiscoveryReason = null;
    _pnlDiscoveryBusy = true;
    _lastPnlDiscoveryAt = Date.now();
    try {
      if (triggerReason) log("state", `[PNL_DISCOVERY] immediate scan requested: ${triggerReason}`);
      const result = await getMyPositions({
        force: true,
        silent: true,
        discovery: true,
        persist: false,
      }).catch(() => null);
      if (!result?.positions) return;
      await reconcileMissingTrackedPositions(result);
      await observeOrphanPositions(result);
      if (result.discovery_added?.length || result.discovery_removed?.length) {
        log("state", `[PNL_DISCOVERY] added=${result.discovery_added?.length ?? 0} removed=${result.discovery_removed?.length ?? 0} positions=${result.positions.length}`);
      }
    } finally {
      _pnlDiscoveryBusy = false;
      if (_pnlDiscoveryPending && !_managementBusy && !_pnlPollBusy) {
        queuePnlDiscovery();
      } else if (hasPendingPositionHints()) {
        // A hinted account the RPC could not read yet: retry shortly instead
        // of waiting for the 5-minute fallback scan.
        queuePnlDiscovery(5_000);
      }
    }
  };
  setPositionDiscoveryTrigger((reason) => queuePnlDiscovery(0, reason));
  setPositionDiscoverySignalSink((healthy) => {
    _ownerDiscoveryWsHealthy = healthy === true;
    log("socket_monitor", `Wallet PositionV2 discovery WebSocket ${_ownerDiscoveryWsHealthy ? "ready" : "unavailable"}; owner-scan fallback ${_ownerDiscoveryWsHealthy ? "5m" : `${Math.round(pnlDiscoveryMs / 1000)}s`}`);
  });
  const adoptionBurstInterval = setInterval(() => {
    runAdoptionBurst().catch((e) => log("cron_warn", `Adoption burst failed (ignored): ${e.message}`));
  }, ORPHAN_ADOPTION_BURST_INTERVAL_MS);
  const pnlDiscoveryInterval = setInterval(() => {
    const cadenceMs = _ownerDiscoveryWsHealthy ? pnlDiscoveryFallbackMs : pnlDiscoveryMs;
    if (_lastPnlDiscoveryAt && Date.now() - _lastPnlDiscoveryAt < cadenceMs) return;
    writeHeartbeat("pnl_discovery");
    runPnlDiscovery().catch((e) => log("cron_warn", `PnL discovery failed (ignored): ${e.message}`));
  }, pnlDiscoveryMs);
  // DLMM Pro: the wallet's position NFTs are listed every 30 s (one request), because the socket
  // above reports DLMM accounts only. A new or vanished one starts a discovery scan at once.
  const proDiscoveryInterval = !proManaged(config.management) ? null : setInterval(() => {
    const wallet = getWalletAddress();
    if (!wallet || _pnlDiscoveryBusy) return;
    proDiscoveryReason(wallet).then((why) => { if (why) queuePnlDiscovery(0, why); }).catch(() => {});
  }, PRO_DISCOVERY_MS);
  // Run once immediately so a manually deployed position is not delayed until
  // the first discovery interval, while the fast poller remains independent.
  runPnlDiscovery().catch((e) => log("cron_warn", `Initial PnL discovery failed (ignored): ${e.message}`));

  const publishNewPositions = (result) => {
    // Fresh-deploy fast publish: a brand-new position won't reach the
    // dashboard-report doc until the next management cycle (~3 min), during
    // which the dashboard card renders bin ids for prices and zeroed token
    // lines. The poller's positions carry the full card payload (same
    // buildPosition shape the cycle publishes), so publish immediately when
    // an address is missing from the last report. Health/pvp enrichment and
    // actions arrive with the next cycle publish; restart's first tick
    // fast-publishes once (empty set), which is just a fresh report.
    try {
      if (result.positions.some((p) => p.position && !_lastReportPositionSet.has(p.position))) {
        publishReportTracked({ positions: result.positions, actions: null, nextScreenSec: null, aum: _lastSampledAum });
        log("state", `[REPORT] fast publish — new position detected by poller`);
      }
    } catch (e) { log("cron_warn", `poller fast report publish failed (ignored): ${e.message}`); }
  };
  _exitWatch.configure({ pollMs: pnlPollMs });
  _alwaysOn = _exitRules !== "enforce" ? null : createAlwaysOnPoller({
    watch: _exitWatch, gap: _pollGap, log: (line) => log("exit_rules", line), readTimeoutMs: Math.max(2 * pnlPollMs, 10_000),
    open: watchedPositions,
    read: () => {
      _pnlPollBusy = _pnlPollTickActive = true; // the read only: discovery and adoption keep out of its way
      return getMyPositions({ force: true, silent: true, independentAfterMs: pnlPollMs });
    },
    usable: (result) => {
      const age = snapshotAgeMs(result);
      if (age != null && age > Math.max(2 * pnlPollMs, 15_000)) return "stale_snapshot";
      return pollerSlotGate(result) ? "slot_regression" : null;
    },
    before: (result) => {
      publishNewPositions(result);
      return { confirmTicks, screenFirstTick: false, tickReadSlots: { slot: result.snapshot_slot ?? null, slotMax: result.snapshot_slot_max ?? null, endpoint: result.slot_endpoint ?? null }, dispatch: dispatchExit };
    },
    step: (p, ctx) => pollerPositionStep(p, ctx),
    unjudged: (p) => (getTrackedPosition(p.position)?.close_in_progress ? "a half-finished close is being finished" : null),
    after: (result) => notifyDashboardTick(result),
    resume: resumeHalfClosedBeside,
    done: () => {
      _pnlPollBusy = _pnlPollTickActive = false;
      if (_pnlDiscoveryPending && !_managementBusy) queuePnlDiscovery();
    },
  });
  if (_alwaysOn) log("startup", "[EXIT_RULES] the exit rules run at all times: poller, cycles, chat and exits run beside each other; only operations that conflict wait (exitRulesAlwaysOn=enforce)");

  const pnlPollInterval = setInterval(async () => {
    writeHeartbeat("pnl_poll");
    // Diagnostics only (busy-flag.js): one [BUSY_FLAG] line per hold older than 30 min; never releases.
    try { _managementFlag.checkLongHolds(); _busyFlag.checkLongHolds(); } catch { /* log only */ }
    // R1: Live Force Sync check
    const forceSyncFile = repoPath(".force-sync");
    if (fs.existsSync(forceSyncFile)) {
      if (!_managementBusy) {
        try {
          fs.unlinkSync(forceSyncFile);
          const now = Date.now();
          const sinceLastForceSync = now - _lastForceSyncAt;
          if (sinceLastForceSync < FORCE_SYNC_MIN_INTERVAL_MS) {
            const remainingSec = Math.ceil((FORCE_SYNC_MIN_INTERVAL_MS - sinceLastForceSync) / 1000);
            log("state", `[Force Sync] Suppressed duplicate trigger; ${remainingSec}s cooldown remains.`);
          } else {
            _lastForceSyncAt = now;
            log("state", "[Force Sync] IPC file .force-sync detected, deleting file and triggering runManagementCycle immediately.");
            runManagementCycle({ silent: false }).catch((e) => {
              log("cron_error", `Force-sync triggered management failed: ${e.message}`);
            });
          }
        } catch (err) {
          log("cron_error", `Failed to unlink/process force-sync: ${err.message}`);
        }
      }
    }

    // Q2: post-close maintenance reads are deliberately not a reason to skip (management-tail.js).
    // The _pollGap calls are bookkeeping only ([PNL_POLL_GAP], poll-gap.js; they never throw).
    // Q1 (screening-poller.js): in mode enforce the screening flag refuses a tick only while the
    // cycle's deploy section is active; in off / shadow the two extra flags are always false.
    syncAgentMode(); // a mode changed in the settings file
    if (_alwaysOn) { await _alwaysOn.tick().catch((e) => log("cron_error", `[EXIT_RULES] tick failed: ${e.message}`)); return; }
    const pollSkip = pollerSkipReason({ managementBusy: _managementBusy, screeningBusy: _screeningBusy, pollBusy: _pnlPollBusy, discoveryBusy: _pnlDiscoveryBusy, skimSendInFlight: _skimSendInFlight, screeningExclusive: _screeningExclusive.active(), screeningPollerEnforce: _screeningCycleMode === "enforce" });
    if (pollSkip) {
      _pollGap.noteRefused(pollSkip === "management_cycle" && _managementPhase ? _managementPhase : pollSkip);
      if (pollSkip === "screening_cycle" && _screeningCycleMode === "shadow") {
        try { if (getTrackedPositions(true).length > 0) _screenPollShadow.noteRefusedTick(); } catch { /* bookkeeping only */ }
      }
      return;
    }
    if (getTrackedPositions(true).length === 0) { _pollGap.noteIdle(); return; }
    let screenFirstTick = false; // Q1 shadow: this tick is the first read after a screening cycle that refused ticks
    let resumeCloses = false; // the positions were read: a half-finished close may be continued at the end
    _pnlPollBusy = true;
    _pnlPollTickActive = true;
    const pollReadStartedAt = Date.now();
    try {
      const result = await getMyPositions({ force: true, silent: true }).catch(() => null);
      if (!result?.positions) { _pollGap.noteRefused("read_failed"); return; }
      // Backstop for efficiency review C2: a read older than two poll intervals is not a current
      // valuation, whatever handed it over (the read coordinator no longer gives the fast path a
      // reused discovery result). Skip the tick: nothing is confirmed and nothing is cleared.
      const snapshotAge = snapshotAgeMs(result);
      if (snapshotAge != null && snapshotAge > Math.max(2 * pnlPollMs, 15_000)) {
        log("pnl_warn", `[STALE_SNAPSHOT] poller read is ${Math.round(snapshotAge / 1000)} s old (source ${result.source ?? "?"}) — tick skipped`);
        _pollGap.noteRefused("stale_snapshot");
        return;
      }
      // Backstop for efficiency review C4: every valuation read records the slot its accounts
      // came from (tools/pnl.js; same request as before). A read answered at a slot BEFORE the last
      // evaluated read's (another backend, behind) is skipped the same way — nothing confirmed,
      // nothing cleared; the next read is one interval later. valuation-slot.js resets the
      // reference after 3 skips / 30 s. Reads without a slot (Meteora-API fallback) pass untouched.
      // A skipped tick leaves the positions unread: it counts toward the poll gap as its own cause.
      if (pollerSlotGate(result)) { _pollGap.noteRefused("slot_regression"); return; }
      _pollGap.noteRead(pollReadStartedAt); // positions read: the unread clock restarts at this read's start
      if (_screenPollShadow.hasPending()) screenFirstTick = _screenPollShadow.beginFirstTick(pollReadStartedAt) === true;
      // The fast path intentionally contains tracked positions only. Do not
      // pass it through observeOrphanPositions: its cleanup treats an absent
      // address as no longer on-chain, which would erase a manual orphan's
      // first-seen dwell timer on every 5s tick before discovery can adopt it.
      resumeCloses = true; // after this tick's evaluation, see below
      if (!result.positions.length) return;

      publishNewPositions(result);

      // Trailing re-read shadow, log only: the slot facts of THIS read (C4, non-enumerable on the
      // result — never put on a row); read once here and handed to the shadow at a first breach.
      const tickReadSlots = { slot: result.snapshot_slot ?? null, slotMax: result.snapshot_slot_max ?? null, endpoint: result.slot_endpoint ?? null };
      for (const p of result.positions) {
        if (await pollerPositionStep(p, { confirmTicks, screenFirstTick, tickReadSlots, ...(_exitRulesShadow ? { onEvaluated: (q, exit, reg) => { if (exit && (reg?.fire || reg?.count === 1)) _exitRulesShadow.signal(q, exit, reg.fire === true); } } : {}) }) === "stop") break;
      }

      notifyDashboardTick(result);
    } finally {
      // A close that stopped half-way (close-resume.js) goes on last, from the tracked rows (its account
      // may be gone from this read): sending it can take a minute, every other position comes first.
      if (resumeCloses) await finishHalfClosed().catch((e) => log("cron_error", `Resumed close failed: ${e.message}`));
      if (screenFirstTick) _screenPollShadow.finishFirstTick(); // Q1 shadow summary line (never throws)
      _pnlPollBusy = false;
      _pnlPollTickActive = false;
      // If the discovery timer fired during this tick, run that scan as soon
      // as the fast read releases the guard instead of waiting another 15s.
      // (With screeningPollerMode=enforce the poller also ticks during screening: not held back by it either.)
      if (_pnlDiscoveryPending && !_managementBusy && (!_screeningBusy || _screeningCycleMode === "enforce")) {
        queuePnlDiscovery();
      }
    }
  }, pnlPollMs);
  const notifyDashboardTick = (result) => {
    // Lightweight real-time tick for the dashboard's pg LISTEN → SSE bridge.
    // Built from the position data the poller already holds (no extra RPC).
    // Throttled to ≤1/15s and fully try/catch-isolated so it can NEVER break
    // the poll loop; pgNotify itself is fire-and-forget + fail-open.
    try {
      const now = Date.now();
      if (now - _lastTickNotify >= 2_000) {
        _lastTickNotify = now;
        const tickTs = new Date(now).toISOString();
        // value_sol/fees_sol: explicit SOL-basis position value for the
        // dashboard's live Current Balance interpolation. Only shipped under
        // solMode (where *_usd already carries SOL) — the dashboard skips the
        // interpolation entirely when they're null, so a non-solMode config
        // can never leak a USD figure into a SOL sum.
        const tickSolMode = !!config.management?.solMode;
        // The tick is complete only when the fast RPC result exactly covers
        // the persisted open LP set. During restart/discovery the known-address
        // reader can temporarily return a partial set; marking that partial
        // result complete would make the dashboard close still-live rows.
        const liveTickPositions = (result.positions || []).filter((p) => !peekTrackedPosition(p.position)?.closed);
        const expectedPositionIds = new Set(watchedPositions().map((p) => p.position));
        const tickPositionIds = new Set(liveTickPositions.map((p) => p.position));
        const completeTick = expectedPositionIds.size === tickPositionIds.size
          && [...expectedPositionIds].every((position) => tickPositionIds.has(position));
        if (!completeTick) {
          log("pnl_safety", `[TICK] partial active set — expected=${expectedPositionIds.size} received=${tickPositionIds.size}; dashboard reconciliation deferred`);
        }
        const positions = liveTickPositions.map((p) => ({
          position: p.position ?? null,
          pair: p.pair ?? null,
          pnl_pct: p.pnl_pct ?? null,
          pnl_pct_usd: p.pnl_pct_usd ?? null,
          pnl_usd: p.pnl_usd ?? null,
          pnl_true_usd: p.pnl_true_usd ?? null,
          in_range: p.in_range ?? null,
          minutes_out_of_range: p.minutes_out_of_range ?? null,
          value_sol: tickSolMode ? (p.total_value_usd ?? null) : null,
          fees_sol: tickSolMode ? (p.unclaimed_fees_usd ?? null) : null,
          active_bin: p.active_bin ?? null,
          lower_bin: p.lower_bin ?? null,
          upper_bin: p.upper_bin ?? null,
          price_active: p.price_active ?? null,
          price_lower: p.price_lower ?? null,
          price_upper: p.price_upper ?? null,
          // display only: two_sided + the two cost % of capital (net = pnl_pct − their sum)
          ...tickNetCostFields(p),
          // display only: is this PnL reading verified (the card marks an unverified one)
          ...tickPnlReadinessFields(p),
          // display only: the same reading valued at Jupiter's market price (market-pnl.js) — the
          // card shows it as its headline; every rule keeps the pool-priced pnl_pct above.
          ...tickMarketPnlFields(p),
          bins: Array.isArray(p.bins) && p.bins.length > 0 ? p.bins : null,
        }));
        // Dashboard movement telemetry uses the same already-computed PnL
        // snapshot. It is display-only and intentionally records even when
        // deposit basis temporarily pauses automatic exits.
        const solPriceUsd = getSolPriceUsd();
        recordLiquidityTicks(
          liveTickPositions.map((p) => ({ ...p, sol_price_usd: solPriceUsd })),
          new Date(now),
        );
        let json = JSON.stringify({ ts: tickTs, complete: completeTick, positions });
        // NOTIFY payloads must stay < 7900 bytes; tier-strip if large.
        if (Buffer.byteLength(json, "utf8") > 7500) {
          json = JSON.stringify({
            ts: tickTs,
            complete: completeTick,
            positions: positions.map(({ bins: _b, ...rest }) => rest),
          });
        }
        if (Buffer.byteLength(json, "utf8") > 7500) {
          json = JSON.stringify({
            ts: tickTs,
            complete: completeTick,
            positions: positions.map((p) => ({ position: p.position, pnl_pct: p.pnl_pct, active_bin: p.active_bin, pnl_management_ready: p.pnl_management_ready })),
          });
        }
        pgNotify("meridian_tick", json); // fire-and-forget
      }
    } catch (e) {
      log("cron_warn", `tick notify build error (ignored): ${e.message}`);
    }
  };

  // Opportunity poller — catches strong pools between the (slow) screening cycles.
  // Reuses the getTopCandidates pipeline (discovery + holder audit + filters + score);
  // when the best candidate clears the score pre-gate it triggers the existing screening
  // deploy decision (runScreeningCycle), which re-checks guards and forces the deploy LLM.
  let opportunityPollInterval = null;
  if (config.opportunity.enabled) {
    const oppMs = Math.max(15, Number(config.opportunity.pollIntervalSec ?? 45)) * 1000;
    const oppCooldownMs = 5 * 60 * 1000; // don't re-trigger the deploy LLM more than every 5m
    // Per-pool: once a pool triggers the fast-path, it can't trigger again for
    // retriggerCooldownMin (the 15-min screening cron still sees it every cycle).
    const _oppPoolLastTriggered = new Map();
    let _opportunityPollBusy = false;
    opportunityPollInterval = setInterval(async () => {
      if (_screeningBusy || _managementBusy || _opportunityPollBusy || _agentHooks.stopPending()) return;
      if (Date.now() - _screeningLastTriggered < oppCooldownMs) return;
      _opportunityPollBusy = true;
      try {
        // Capacity is the cheapest guard and normally blocks deployments first.
        // Only read native SOL when a slot is actually available; a full AUM
        // snapshot here previously drove the paid Wallet API every 45 seconds.
        // L2: the slot pre-check accepts the position cache the PnL poller refreshes every ~5 s,
        // unless a deploy / close / claim happened since the read that filled it started
        // (tools/dlmm.js mutation counter); otherwise it is today's forced read. The
        // cycle this may trigger re-reads the positions with force:true, and the deploy's own
        // check is unchanged.
        const slot = await readSlotState({
          getPositions: getMyPositions,
          countTowardCap: positionsTowardCap,
          maxPositions: config.risk.maxPositions,
          maxAgeMs: opportunityPositionMaxAgeMs(oppMs),
        });
        if (!slot.hasSlot) return;
        const minRequired = config.management.deployAmountSol + config.management.gasReserve;
        const solBalance = process.env.DRY_RUN === "true"
          ? Infinity
          : await getSolBalance().catch(() => null);
        if (process.env.DRY_RUN !== "true" && (solBalance == null || solBalance < minRequired)) return;

        const top = await candidateShare.fetchAndStore({ limit: config.opportunity.limit }).catch(() => null);
        // SOL-quote rule (2026-10-11): admission already drops non-SOL-quoted pools; re-checked
        // here so such a pool can never trigger a screening cycle + LLM call that must end in
        // NO DEPLOY (CLAUDIA-USDC re-triggered from 17:05 to 19:55 on 10-11).
        // Post-stop cooldown (post-stop-cooldown.js): admission already drops an enforce-blocked
        // pool; re-checked here with the same predicate so a stale candidate list cannot trigger a
        // cycle on it. In shadow nothing is filtered.
        let postStopRecords = [];
        try { postStopRecords = getAllPerformance(); } catch { /* fail open */ }
        const postStopNow = Date.now();
        const postStopBlocks = (c) => {
          try {
            const v = postStopVerdict(postStopRecords, c.pool, postStopNow, config.screening, { familyOf: exitFamilyOf });
            return v.mode === "enforce" && v.wouldSkip;
          } catch { return false; }
        };
        const oppScore = (c) => tokenBestScore(c, (p) => degenScore(p, config.opportunity));
        const candidates = (top?.candidates || []).filter((c) => !quoteTokenRejectReason(c) && !postStopBlocks(c))
          .sort((a, b) => oppScore(b) - oppScore(a));
        if (!candidates.length) return;

        const minScore = config.opportunity.minScore;
        const bonus = Number(config.opportunity.smartWalletScoreBonus ?? 0);
        const floor = minScore - bonus; // lowest degen that could qualify, only WITH a smart wallet

        // A pool qualifies if degen >= minScore, OR it's borderline (floor..minScore) AND a
        // tracked smart wallet sits on it (checkSmartWalletsOnPool, on-chain positions of our
        // tracked KOL list). The smart-wallet lookup runs only for borderline pools to keep
        // the 45s poll cheap.
        const poolCooldownMs = Math.max(0, Number(config.opportunity.retriggerCooldownMin ?? 30)) * 60 * 1000;
        let trigger = null;
        for (const c of candidates) {
          const s = oppScore(c);
          if (s < floor) break; // sorted desc — nothing below can qualify either
          const lastTs = _oppPoolLastTriggered.get(c.pool);
          if (lastTs && Date.now() - lastTs < poolCooldownMs) continue; // recently triggered (likely declined) — let the cron re-evaluate
          if (s >= minScore) { trigger = { c, s, smart: [] }; break; }
          if (bonus <= 0) continue; // borderline but smart-wallet rescue disabled
          const smart = (await checkSmartWalletsOnPool({ pool_address: c.pool }).catch(() => null))?.in_pool || [];
          if (smart.length > 0) { trigger = { c, s, smart }; break; }
        }
        if (!trigger) return;
        _oppPoolLastTriggered.set(trigger.c.pool, Date.now());
        if (_oppPoolLastTriggered.size > 100) {
          for (const [k, ts] of _oppPoolLastTriggered) if (Date.now() - ts > poolCooldownMs) _oppPoolLastTriggered.delete(k);
        }

        const smartTag = trigger.smart.length
          ? ` + smart wallet [${trigger.smart.map((w) => w.name || w.address?.slice(0, 4)).join(", ")}] (bar lowered ${minScore}→${floor})`
          : "";
        log("cron", `[Opportunity] ${trigger.c.name} degen ${tokenScoreText(trigger.c, (p) => degenScore(p, config.opportunity))} >= ${trigger.smart.length ? floor : minScore}${smartTag} — triggering screening deploy decision`);
        runScreeningCycle({ silent: true }).catch((e) => log("cron_error", `Opportunity-triggered screening failed: ${e.message}`));
      } catch (e) {
        log("cron_error", `Opportunity poll failed: ${e.message}`);
      } finally {
        _opportunityPollBusy = false;
      }
    }, oppMs);
  }

  // Fresh top-performer lane (plan 16, capture only): its own timer, independent of the
  // position cap, the busy-guards and the LLM. Mode off → each tick returns at once.
  try {
    if (_freshLaneTimer) _freshLaneTimer.stop();
    _freshLaneTimer = startFreshLaneTimer(freshLane(), () => config.screening.freshLanePollSec);
  } catch (e) {
    log("cron_error", `[FRESH_LANE] timer not started: ${e.message}`);
  }
  // Post-close pool tracker (capture only): its own timer; postCloseTrackEnabled=false → each tick returns at once.
  try {
    if (_postCloseTrackTimer) _postCloseTrackTimer.stop();
    _postCloseTrackTimer = startPostCloseTrackTimer(postCloseTracker(), () => config.management.postCloseTrackPollSec);
  } catch (e) {
    log("cron_error", `[POST_CLOSE_TRACK] timer not started: ${e.message}`);
  }

  const balanceHistoryTask = cron.schedule(`*/5 * * * *`, recordBalanceHistory);

  // ⚠️ Schedule offset is load-bearing: `*/15` fires at :00/:15/:30/:45 — minutes
  // divisible by 3, i.e. the exact seconds the every-3-min management cycle starts —
  // so the busy-guard skipped nearly every tick (observed 2026-08-21: last successful
  // run 7h stale; a manually-created position sat unadopted/unprotected the whole
  // time). Minutes ≡1 (mod 3) never collide with a management-cycle start; the
  // busy-retry covers screening overlap.
  const runReconciliation = async (attempt = 0) => {
    if (_managementBusy || (_screeningBusy && !_alwaysOn)) {
      if (attempt < 3) {
        setTimeout(() => { runReconciliation(attempt + 1).catch(() => {}); }, 45_000);
      } else {
        log("cron_warn", "State reconciliation skipped: busy through all retries");
      }
      return;
    }
    try {
      const { reconcileStateWithChain } = await import("./state.js");
      // With the always-on poller a close can run beside this: its account is gone before its record is written.
      await reconcileStateWithChain(reconcileDeps());
    } catch (e) {
      log("cron_error", `State reconciliation failed: ${e.message}`);
    }
  };
  const reconciliationTask = cron.schedule(`7,22,37,52 * * * *`, () => { runReconciliation().catch(() => {}); });

  // Daily: reclaim rent from empty token accounts (closed positions leave ~0.002
  // SOL stranded per ATA). Skipped while busy to avoid concurrent wallet txs.
  const ataSweepTask = cron.schedule(`30 3 * * *`, async () => {
    if (_managementBusy || _screeningBusy || busy || (_alwaysOn && walletOps.busy())) return;
    try {
      const { sweepEmptyTokenAccounts } = await import("./tools/wallet.js");
      const r = await sweepEmptyTokenAccounts();
      if (r.closed > 0) log("cron", `ATA sweep: closed ${r.closed}, reclaimed ~${r.reclaimed_sol} SOL${r.remaining ? ` (${r.remaining} left)` : ""}`);
    } catch (e) {
      log("cron_error", `ATA sweep failed: ${e.message}`);
    }
  });

  // Hourly: scan for new on-chain deposits so baseline capital (ROI denominator)
  // stays current without a manual `cli.js baseline` run. Incremental via the
  // last_signature checkpoint — typically one getSignaturesForAddress call.
  // Minute 50 deliberately avoids the */3 management and */15 screening grids
  // (a :45 schedule was starved every hour by the busy-guard — both cycles
  // start at :45:00 sharp).
  const baselineTask = cron.schedule(`50 * * * *`, async () => {
    if (_managementBusy || _screeningBusy || busy) {
      log("cron", "Baseline deposit scan skipped: agent busy");
      return;
    }
    await runBaselineScan("hourly");
  });

  // Profit skimmer (2026-11-25): every 30 min at :07/:37 (off the */3 management and
  // */15 screening grids). Enabled → it PROPOSES on Telegram at most once per 6 h; a
  // send needs the operator's confirmation of that proposal (unless the operator set
  // AUTO_SKIM_REQUIRE_CONFIRMATION=false in .env).
  // Startup: validate the effective destination (Telegram override in skim-destination.json, else
  // .env; format + plain system wallet on chain), masked, with its source and any hold.
  // Startup also reports the journal ↔ Postgres mirror ↔ baseline check (a missing journal
  // with mirror entries refuses every skim; it is never rebuilt silently).
  const _skimDest0 = getSkimDestination();
  if (config.autoSkim?.enabled === true || _skimDest0.masked || _skimDest0.corrupt || _skimDest0.hold_until) {
    verifySkimDestinationOnChain()
      .then((d) => {
        const c = currentSkimConfig();
        const js = skimJournalState({ baseline: getBaselineState() });
        const hold = d.holdActive ? `, hold until ${fmtWib(d.holdUntilMs, "datetime")}` : "";
        const destState = d.ok ? "valid" : d.holdActive ? "on hold" : `REFUSED (${d.error})`;
        log(d.ok && js.integrity.ok ? "skim" : "skim_warn", maskAddressesIn(`[SKIM] startup: ${c.enabled ? "enabled" : "disabled"}, destination ${d.masked || "not set"} (${d.source || "env"})${hold}${d.verified === false && !d.mismatch ? ", unverified (test transfer only)" : ""} ${destState}, confirmation ${c.requireConfirmation ? "required" : "NOT required (.env AUTO_SKIM_REQUIRE_CONFIRMATION=false)"}, journal ${js.integrity.ok ? `ok (${js.skims.length} skim(s))` : `REFUSED — ${js.integrity.reason}`}`));
        if (!js.integrity.ok) sendHTML(`⚠️ <b>Profit skimmer blocked at startup</b>: ${escapeHTML(maskAddressesIn(js.integrity.reason))}`).catch(() => {});
        if (d.corrupt) sendHTML(`⚠️ <b>Profit skimmer blocked at startup</b>: ${escapeHTML(maskAddressesIn(d.error))}`).catch(() => {});
      })
      .catch((e) => log("skim_warn", `[SKIM] startup destination check failed: ${maskAddressesIn(e.message)}`));
  }
  // Runs enabled or not: pending skims are resolved (and alerted) even while disabled.
  const autoSkimTask = cron.schedule(`7,37 * * * *`, async () => {
    try { await runSkimCron(); } catch (e) { log("skim_error", `[SKIM] cron check failed: ${e.message}`); }
  });

  // Plan #15: wallet-truth reconciliation of the perf ledger (24h + 7d), read-only.
  // Minute 11 of every 4th hour: never a */3 management or */15 screening boundary.
  const ledgerTruthTask = cron.schedule(`11 */4 * * *`, async () => {
    try { await runLedgerTruth(); } catch (e) { log("ledger_truth_warn", `ledger-truth cron failed: ${e.message}`); }
  });
  _cronTasks = [mgmtTask, screenTask, healthTask, briefingTask, briefingWatchdog, balanceHistoryTask, reconciliationTask, ataSweepTask, baselineTask, autoSkimTask, ledgerTruthTask];
  // Store interval refs so stopCronJobs can clear them
  _cronTasks._pnlPollInterval = pnlPollInterval;
  _cronTasks._pnlDiscoveryInterval = pnlDiscoveryInterval;
  _cronTasks._proDiscoveryInterval = proDiscoveryInterval;
  _cronTasks._adoptionBurstInterval = adoptionBurstInterval;
  _cronTasks._opportunityPollInterval = opportunityPollInterval;

  // WebSocket active bin monitor for low-latency range checks
  // lesson-owner.js: tells a recovered bot deploy from an operator position for the lessons
  // filter (prompt text only).
  setPerformanceObserver((entry) => _closeRunner.notePerformance(entry)); // position agent: stop-deferral tripwire
  setLessonOwnerResolver(peekTrackedPosition); // read-only, called for every adopted perf record: no persistence mark
  // plan #12: entry metrics for adopted positions; + the display-only entry-cost read (net-cost.js)
  setAdoptionEnricher((positionAddress, poolAddress, observed) => {
    scheduleEntryCostMeasure(positionAddress);
    return captureAdoptedEntryMetrics(positionAddress, poolAddress, observed);
  });
  // Thin-pool hold limit on the cost basis of what is left after a partial withdrawal
  // (state.recordAvgCostBasisOnSettle decides when; text only, fire-and-forget).
  setCloseDroppedNotifier((d) => {
    sendHTML(`ℹ️ <b>Half-finished close stopped</b> — ${tagPair(`<code>${escapeHTML(d.pair)}</code>`, ownerOf({ position: d.position }))}\n${escapeHTML(d.why)}: ${d.landed} of ${d.total} transactions had landed. The transaction being sent may still land; no further one is sent. The rest of the position stays open; the SOL and tokens already withdrawn stay in the wallet, the tokens unsold until the next claim or close.`).catch(() => {});
  });
  setAvgCostBasisNotifier((info) => {
    sendHTML(avgCostBasisAlertText({ ...info, owner: ownerOf({ position: info.position_address }) })).catch(() => {});
  });
  getPnlConnectionWithFailover().then(async (pnlConn) => {
    await startSocketMonitor(pnlConn, { walletAddress: getWalletAddress() });
    requestSocketSync("startup", { urgent: true }); // schedule only (the monitor also asks at start); never awaited
  }).catch((err) => {
    log("cron_error", `Failed to initialize WebSocket active bin monitor: ${err.message}`);
  });

  log("cron", `Cycles started — management every ${config.schedule.managementIntervalMin}m, screening every ${config.schedule.screeningIntervalMin}m, PnL every ${config.pnl.pollIntervalSec}s, discovery every ${config.pnl.discoveryIntervalSec}s${config.opportunity.enabled ? `, opportunity poll every ${config.opportunity.pollIntervalSec}s` : ""}`);
}

// ═══════════════════════════════════════════
//  GRACEFUL SHUTDOWN
// ═══════════════════════════════════════════
let _shuttingDown = false;
// Lifecycle notices (lifecycle-notify.js): armed only by the daemon's own start (the non-TTY main
// branch) — never by cli.js importing this module, the REPL or a test.
let _lifecycleNoticeArmed = false;

function withTimeout(promise, ms) {
  let timer = null;
  return Promise.race([
    promise,
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), ms);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

// D2: how long shutdown waits for operations in flight. kill_timeout (ecosystem.config.cjs) is 90 s:
// early flush (≤ 10 s) + this wait + the 5 s position snapshot + the final flushes (≤ 33 s) stay
// under it (≤ 88 s; shutdown-sequence.js).
const SHUTDOWN_TX_WAIT_MS = 40_000;

// Stop notice (lifecycle-notify.js): fire-and-forget — returns nothing to await, is not a step of
// the shutdown sequence and adds no time to its budget. On a fast idle shutdown the process may
// exit before the message is delivered. Only after the daemon branch armed it.
function sendStopNotice(signal) {
  try {
    if (!_lifecycleNoticeArmed || !lifecycleNotifyEnabled(config.management)) return;
    let opInFlight = false;
    try { opInFlight = !!walletOpInFlight(); } catch { /* the notice is best effort */ }
    sendLifecycleNotice(sendHTML, stopNoticeText({ signal, walletOpInFlight: opInFlight, escape: escapeHTML }), (e) => log("telegram_error", `stop notice failed: ${e?.message || e}`));
  } catch { /* never delays or breaks the shutdown */ }
}

async function shutdown(signal) {
  if (_shuttingDown) {
    log("shutdown", `Received ${signal} while shutdown is already in progress.`);
    return;
  }
  _shuttingDown = true;
  const shutdownStartedAt = Date.now(); // PM2's kill_timeout clock starts with the signal

  log("shutdown", `Received ${signal}. Shutting down...`);
  sendStopNotice(signal); // fire-and-forget: not awaited, not a shutdown step
  // The order lives in shutdown-sequence.js: draining first (D2); every scheduler stop, each
  // isolated; the early state + doc-store flush; the D2 wait; the snapshot; the FINAL state +
  // doc-store flush; only then the socket monitor (isolated, never awaited); the capture flushes; exit.
  await runShutdownSequence({
    log,
    startDraining, // D2: no new transaction from here on (executeTool refuses the tx tools)
    stopSteps: [
      ["telegram polling", () => stopPolling()],
      ...schedulerStopSteps(),
      ["command server", () => _commandServer?.close()],
      ["bounce followers", () => stopAllBounceFollowers("shutdown")], // hold-limit bounce shadow: record the followers unresolved before the flush
      // agentShutdown: a last full verification pass and every state_meta key from the agent's
      // cache (state.js "Write efficiency"); the "I am the agent" flag outlives this stop.
      ["state persist verifier", () => stopStatePersistVerifier()],
    ],
    flushState, // the sequence passes { agentShutdown: true }; 5 s each
    flushDocStores: flushAllDocStores,
    // D2: let a close / deploy / swap / skim that is already running finish (time-boxed), so a
    // restart does not cut it between its transactions (e.g. after the withdraw, before the swap
    // back to SOL). Skipped entirely when no wallet operation is in flight. The early flush has
    // already run, so a kill_timeout shorter than the wait still finds the state saved.
    walletOpInFlight,
    waitForTx: async () => {
      // PM2 passes the entry's kill_timeout: never wait so long that PM2 kills before the final flushes.
      const waitMs = shutdownWaitMs(process.env.kill_timeout, { maxMs: SHUTDOWN_TX_WAIT_MS, elapsedMs: Date.now() - shutdownStartedAt });
      log("shutdown", `Waiting up to ${Math.round(waitMs / 1000)}s for operations in flight: ${inFlightKinds().join(", ")}`);
      const w = await waitForTxIdle(waitMs, { isBusy: () => _commandCloseInFlight || _skimSendInFlight, pollMs: 100 });
      if (w.idle) log("shutdown", `Operations finished after ${Math.round(w.waited_ms / 1000)}s`);
      else log("shutdown_warn", `Still in flight after ${Math.round(w.waited_ms / 1000)}s (${[...new Set([...w.still, ...inFlightKinds()])].join(", ")}); exiting anyway`);
    },
    txWaitBoundMs: SHUTDOWN_TX_WAIT_MS + 1_000, // backstop only: waitForTxIdle is bounded by waitMs
    snapshot: async () => {
      const positions = await withTimeout(
        getMyPositions({ force: true, silent: true }).catch((error) => {
          log("shutdown", `Position snapshot failed during shutdown: ${error.message}`);
          return null;
        }),
        5000
      );
      if (positions) log("shutdown", `Open positions at shutdown: ${positions.total_positions}`);
      else log("shutdown", "Open position snapshot skipped during shutdown timeout");
    },
    snapshotTimeoutMs: 5_000,
    // Stopped after the final state / doc-store flush: while draining its callbacks only write
    // out-of-range marks, buffered ticks, discovery hints and shadow logs (none starts a transaction),
    // and process.exit closes the socket anyway, so its unsubscribes are not awaited.
    stopSocketMonitor,
    // Drain any buffered price/bin ticks (data-capture ring) and the other buffers before exit.
    extraFlushes: [
      ["ticks", () => flushTicks(), 5000],
      ["flow readings", () => flushFlowReadings(), 5000],
      ["history archive", () => flushHistoryArchive(), 5000],
      ["liquidity ticks", () => flushLiquidityTicks(), 5000],
      // lane paper capture (plan 16) + post-close tracker: one step, flushed in parallel under the
      // lane's own 3 s bound, so the shutdown's worst case does not grow.
      ["capture stores", () => Promise.all([_freshLaneStore?.flush(), _postCloseStore?.flush(), _agentHooks.core()?.flush?.()]), 3000],
    ],
    exit: (code) => {
      // Clean shutdown: remove the instance lock if it still names this pid (sync, never throws).
      if (_instanceLockHeld) releaseInstanceLock(INSTANCE_LOCK_FILE, process.pid);
      process.exit(code);
    },
  });
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

// ═══════════════════════════════════════════
//  FORMAT CANDIDATES TABLE
// ═══════════════════════════════════════════
function formatCandidates(candidates) {
  if (!candidates.length) return "  No eligible pools found right now.";

  const lines = candidates.map((p, i) => {
    const name = (p.name || "unknown").padEnd(20);
    const ftvl = `${p.fee_active_tvl_ratio ?? p.fee_tvl_ratio}%`.padStart(8);
    const vol = `$${((p.volume_window || 0) / 1000).toFixed(1)}k`.padStart(8);
    const active = `${p.active_pct}%`.padStart(6);
    const org = String(p.organic_score).padStart(4);
    return `  [${i + 1}]  ${name}  fee/aTVL:${ftvl}  vol:${vol}  in-range:${active}  organic:${org}`;
  });

  return [
    "  #   pool                  fee/aTVL     vol    in-range  organic",
    "  " + "─".repeat(68),
    ...lines,
  ].join("\n");
}

// ─── Close-efficiency gate orchestration (async seam for state.js's pure
//     evaluateCloseEfficiency) ────────────────────────────────────────────
//
// updatePnlAndCheckExits is synchronous and can't await a Jupiter quote, so the
// net-of-cost check runs just-in-time here (both async call sites: the mgmt cycle
// and the 3s PnL poller) when a TRAILING_TP exit has been detected. Gathers the
// two cost inputs — a rate-limited read-only base-side swap-impact quote (cached
// per position for closeEffQuoteMinIntervalSec) + a conservative claim+close+swap
// gas estimate — then delegates the math/decision to state.evaluateCloseEfficiency.
//
// `kind`:
//   "TRAILING_TP" → the real gate. Returns { defer } — true only in enforce mode;
//                   in shadow mode always false (logs `[CLOSE_EFF_SHADOW] would-defer`).
//   "LOW_YIELD"   → calibration only. NEVER defers (returns { defer:false }); logs
//                   a `[CLOSE_EFF_SHADOW] lowyield-cost` breakdown for tuning.
// Fail-open everywhere: any quote/data error logs once and returns { defer:false }.
/**
 * Close-efficiency gate applied to an exit object from the single evaluator:
 * a TRAILING_TP exit may be deferred (enforce mode → null); LOW_YIELD only gets
 * the calibration cost-log. Everything else passes through untouched.
 */
async function applyExitGates(p, exit) {
  if (!exit) return null;
  if (exit.action === "TRAILING_TP") {
    const g = await evaluateCloseEfficiencyGate(p, "TRAILING_TP").catch(() => ({ defer: false }));
    if (g.defer) return null;
  } else if (exit.action === "LOW_YIELD") {
    await evaluateCloseEfficiencyGate(p, "LOW_YIELD").catch(() => {});
  }
  return exit;
}

/**
 * Turn a confirmed exit object into the management action the executor runs:
 * a ROUND_TRIP_HARVEST becomes a STRADDLE when the harvest→straddle decision says
 * so (enforce mode + up-trend), otherwise every exit is a CLOSE carrying the
 * rule/family/urgency the evaluator stamped on it.
 */
async function buildExitAction(p, exit, extra = {}) {
  // Straddle trailing shadow, LOG ONLY (trail-straddle-shadow.js): the live trailing TP is about
  // to close this position — record whether the 3 % shadow trigger would have held it.
  if (exit?.action === "TRAILING_TP") {
    try { noteTrailStraddleShadowFire(p.position, p.pnl_pct, config.management); } catch (e) { log("cron_warn", `[TRAIL_STRADDLE_SHADOW] ${p.pair}: ${e.message}`); }
    noteTrailStartShadowFire(p.position, p, poolBaseFeePct(p.pool), config.management); // LOG ONLY (trail-start-shadow.js); never throws
  }
  if (exit.action === "ROUND_TRIP_HARVEST") {
    const candles = harvestCandles(p.pool);
    const sd = await decideHarvestStraddle({ p, tracked: getTrackedPosition(p.position), cfg: config.management, log, recordGate: noteStraddleGate, candles });
    _straddleDecider.shadow(p, exit, sd, candles); // harvestStraddleDecisionMode=shadow: asked detached, log and record only
    if (sd.enforce) {
      return { action: "STRADDLE", rule: exit.rule, family: exit.family, reason: exit.reason, straddle: sd.params, ...extra };
    }
  }
  return {
    action: "CLOSE",
    rule: exit.rule,
    family: exit.family,
    reason: exit.reason,
    urgent: exit.urgent === true,
    oor_direction: exit.oor_direction ?? null,
    hold_override: exit.hold_override ?? null, // set by the HOLD-overriding rules (hold-override.js)
    ...extra,
  };
}

/**
 * TVL-floor exit for one open position (tvl-floor-exit.js; operator rule 2026-10-11): pool TVL
 * confirmed below the floor → close and sell the remainder, HOLD or not. Runs once per
 * management cycle on the pool-detail reading that cycle already fetched. Order of proof:
 * API streak (N readings below, >= M minutes; state.noteTvlFloorReading) → on-chain reserves
 * also below (getPoolOnChainTvlUsd) → (2026-11-28) the distress gate (tvl-floor-distress.js,
 * tvlFloorExitDistressMode): a loss ≤ −10 % or heavy selling with the price falling on N readings
 * over M minutes of its own; in enforce a proof without it is held back (no exit, no HOLD-override
 * stamp, one log line per streak, one Telegram line per position) → (2026-11-29) the liquidity gate
 * (tvl-floor-liquidity.js, tvlFloorExitLiquidityMode): ≥ 50 % of the pool's other-LP liquidity at the
 * reference price withdrawn, on 2 readings ≥ 60 s apart; held back the same way. Hands-off wins over all of it.
 * Any failure on the way returns null — nothing closes. shadow: logs `[TVL_FLOOR_EXIT_SHADOW]
 * would-close` once per streak. Returns an exit object (enforce + confirmed) or null.
 */
/**
 * The TVL exit's on-chain read, capped at `timeoutMs`: resolves to the reader's answer, to
 * { ok:false, reason } when it throws, or to { ok:false, reason: "slow: > N s" } when it takes
 * longer. The losing promise is caught, so a late rejection is never unhandled. Never rejects.
 */
export async function readChainTvlCapped(chainTvl, pool, timeoutMs = TVL_RELATIVE_CHAIN_TIMEOUT_MS) {
  let timer = null;
  const read = Promise.resolve()
    .then(() => chainTvl(pool))
    .catch((e) => ({ ok: false, reason: `read failed: ${e?.message || e}` }));
  try {
    return await Promise.race([
      read,
      new Promise((resolve) => { timer = setTimeout(() => resolve({ ok: false, reason: `slow: > ${Math.round(timeoutMs / 1000)} s` }), timeoutMs); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function checkTvlFloorExit(p, cfg, held, { chainTvl = getPoolOnChainTvlUsd, nowMs = Date.now(), chainTimeoutMs = TVL_RELATIVE_CHAIN_TIMEOUT_MS, prefetched = null, cycleRows = null, clock = Date.now } = {}) {
  try {
    // Distress gate (tvl-floor-distress.js, 2026-11-28): this reading's verdict, fed with the TVL
    // reading so both streaks advance together. Never throws (undefined → not fed → cannot close).
    const dcfg = tvlFloorDistressConfig(config.management);
    const distressIn = dcfg.mode !== "off" ? tvlFloorDistressInput(p, dcfg) : undefined;
    const res = noteTvlFloorReading(p.position, p.tvl_floor_reading, config.management, nowMs, distressIn);
    if (!res || cfg.mode === "off") return null;
    const s = res.streak;
    if (res.event === "started" || res.event === "restarted") {
      log("tvl_floor", `[TVL_FLOOR_EXIT] ${p.pair}: pool TVL $${Math.round(s.last_tvl_usd)} < $${cfg.floorUsd} — reading 1/${cfg.minReadings}${held ? " (held)" : ""}`);
    } else if (res.event === "reset") {
      log("tvl_floor", `[TVL_FLOOR_EXIT] ${p.pair}: pool TVL $${Math.round(p.tvl_floor_reading.tvl_usd)} back at/above $${cfg.floorUsd} — streak cleared`);
    } else if (res.event === "ignored" && s) {
      log("tvl_floor", `[TVL_FLOOR_EXIT] ${p.pair}: no usable TVL reading this cycle (${p.tvl_floor_reading?.reason || "unknown"}) — streak ${s.count}/${cfg.minReadings} kept, not advanced`);
    }
    // Liquidity gate (tvl-floor-liquidity.js, 2026-11-29): with it on, the chain is read on EVERY
    // usable below-minimum reading (capped like the ready read below, which reuses it) and the
    // liquidity streak advances with the TVL streak. Off: nothing tracked, no extra read.
    const lcfg = tvlFloorLiquidityConfig(config.management);
    const liqOn = lcfg.mode !== "off";
    let chainEarly = null, chainEarlyAt = null, liqState = null;
    if (liqOn && s && ["started", "restarted", "counted", "merged"].includes(res.event)) {
      // the cycle prefetched it (prefetchTvlLiquidityReads, in parallel before the loop); a caller
      // without a prefetch (tests, a pool missing from it) reads here, capped as before
      if (prefetched instanceof Map && prefetched.has(p.pool)) {
        const e = prefetched.get(p.pool);
        chainEarly = e?.chain ?? null; chainEarlyAt = Number.isFinite(e?.read_at) ? e.read_at : null;
      } else {
        chainEarly = await readChainTvlCapped(chainTvl, p.pool, chainTimeoutMs); chainEarlyAt = clock();
      }
      liqState = tvlLiquidityReading(p, chainEarly, res.event, nowMs, lcfg, cfg, cycleRows);
    }
    // Only a fresh below-floor reading of THIS cycle can complete the proof.
    if (!res.ready || (res.event !== "counted" && res.event !== "merged")) return null;

    // Capped (2026-11-28): a held-back streak now reads the chain every ready cycle, so a slow RPC
    // must not stall the management loop. The read is never skipped (a "disagree" must still be
    // able to clear the streak); a read slower than the cap is "unavailable" (nothing closes).
    // a prefetched answer older than 10 s is not used for the on-chain cross-check: re-read (capped)
    const earlyFresh = chainEarly != null && chainEarlyAt != null && clock() - chainEarlyAt <= TVL_LIQUIDITY_CROSSCHECK_MAX_AGE_MS;
    const chain = earlyFresh ? chainEarly : await readChainTvlCapped(chainTvl, p.pool, chainTimeoutMs);
    const check = crossCheckTvlFloor(chain, cfg);
    if (check.verdict === "unavailable") {
      log("tvl_floor", `[TVL_FLOOR_EXIT] ${p.pair}: API streak complete (${s.count} readings, last $${Math.round(s.last_tvl_usd)}) but the on-chain figure is unavailable (${check.reason}) — nothing closed, retried next cycle`);
      return null;
    }
    if (check.verdict === "disagree") {
      noteTvlFloorCrossCheck(p.position, "disagree");
      log("tvl_floor", `[TVL_FLOOR_EXIT] ${p.pair}: API says $${Math.round(s.last_tvl_usd)} but on-chain reserves are worth $${Math.round(check.chain_tvl_usd)} (>= $${cfg.floorUsd}) — sources disagree, streak cleared, nothing closed`);
      return null;
    }
    noteTvlFloorReadyForShadow(p); // record only (tvl-relative-exit.js comparison); never throws
    // Operator hands-off on this held position (hands-off.js): the proof is complete, but no
    // confirmation stamp, no alert, no exit. Logged once per streak.
    const handsOffPos = getTrackedPosition(p.position);
    if (handsOffActive(handsOffPos)) {
      if (!s.hands_off_logged_at) {
        noteTvlFloorCrossCheck(p.position, "hands_off", null, { hands_off_logged_at: new Date().toISOString(), chain_tvl_usd: check.chain_tvl_usd });
        log("tvl_floor", `[TVL_FLOOR_EXIT] ${p.pair}: confirmed under the minimum (pool TVL $${Math.round(s.last_tvl_usd)}, on-chain $${Math.round(check.chain_tvl_usd)}, ${s.count} readings) but the position is hands-off until ${handsOffUntilLabel(handsOffPos.hands_off_until)} (operator) — not closing`);
      }
      return null;
    }
    // Distress gate: the TVL proof stands; may it close? off → TVL alone (the old rule).
    const gateOn = dcfg.mode !== "off";
    const gate = gateOn ? tvlFloorDistressGate(s.distress, cfg, nowMs, s.count) : null;
    if (gateOn && !gate.ok && dcfg.mode === "enforce") {
      // Held back: no exit, no HOLD-override stamp (a stale one is dropped), one log line per streak,
      // one Telegram line per position (enforce only). Hands-off already returned above.
      const info = cfg.mode === "enforce"
        ? noteTvlFloorDistressHeldBack(p.position, { current: gate.current, poolTvlUsd: s.last_tvl_usd, chainTvlUsd: check.chain_tvl_usd, nowMs })
        : null;
      if (!s.distress_held_back_logged_at) {
        noteTvlFloorCrossCheck(p.position, "held_back", null, { distress_held_back_logged_at: new Date(nowMs).toISOString() });
        log("tvl_floor", `[TVL_FLOOR_EXIT] ${p.pair}: under the minimum (pool TVL $${Math.round(s.last_tvl_usd).toLocaleString("en-US")}, on-chain $${Math.round(check.chain_tvl_usd).toLocaleString("en-US")}, ${s.count} readings) but ${distressHeldBackText(gate, dcfg, cfg)} — not closing (tvlFloorExitDistressMode=${dcfg.mode}${cfg.mode !== "enforce" ? `, tvlFloorExitMode=${cfg.mode}` : ""})`);
      }
      if (info?.first_alert) {
        sendHTML(distressHeldBackAlertText({
          pairHtml: tagPair(escapeHTML(p.pair), ownerOf(p)), poolTvlUsd: s.last_tvl_usd, chainTvlUsd: check.chain_tvl_usd,
          floorUsd: cfg.floorUsd, gate, cfg: dcfg, tvlCfg: cfg, liquidityText: lcfg.mode === "enforce" ? liquidityTriggerText(lcfg) : "",
        })).catch(() => {});
      }
      return null;
    }
    // Liquidity gate (tvl-floor-liquidity.js, 2026-11-29): the TVL proof and the distress gate stand;
    // has the pool's liquidity actually left? off → not consulted (the rule above alone).
    const lgate = liqOn ? tvlFloorLiquidityGate(liqState, nowMs, s.count, refIdentity(getTrackedPosition(p.position)?.tvl_floor_liquidity_ref ?? null)) : null;
    if (liqOn && !lgate.ok && lcfg.mode === "enforce") {
      // Held back: no exit, no HOLD-override stamp, one log line per streak, one Telegram line per
      // position (enforce only). Hands-off already returned above.
      const info = cfg.mode === "enforce"
        ? noteTvlFloorLiquidityHeldBack(p.position, { current: lgate.current, pnlPct: tvlLiquidityRecordPnl(p), poolTvlUsd: s.last_tvl_usd, chainTvlUsd: check.chain_tvl_usd, nowMs })
        : null;
      if (!s.liquidity_held_back_logged_at) {
        noteTvlFloorCrossCheck(p.position, "held_back", null, { liquidity_held_back_logged_at: new Date(nowMs).toISOString() });
        log("tvl_floor", `[TVL_FLOOR_EXIT] ${p.pair}: under the minimum (pool TVL $${Math.round(s.last_tvl_usd).toLocaleString("en-US")}, on-chain $${Math.round(check.chain_tvl_usd).toLocaleString("en-US")}, ${s.count} readings)${gateOn && gate.ok ? " and distress shown" : ""}, but ${liquidityHeldBackText(lgate, lcfg)} — not closing (tvlFloorExitLiquidityMode=${lcfg.mode}${cfg.mode !== "enforce" ? `, tvlFloorExitMode=${cfg.mode}` : ""})`);
      }
      if (info?.first_alert) {
        sendHTML(liquidityHeldBackAlertText({
          pairHtml: tagPair(escapeHTML(p.pair), ownerOf(p)), poolTvlUsd: s.last_tvl_usd, chainTvlUsd: check.chain_tvl_usd,
          floorUsd: cfg.floorUsd, gate: lgate, distressShown: gateOn && gate.ok, cfg: lcfg,
        })).catch(() => {});
      }
      return null;
    }
    const distressEv = gateOn && gate.ok ? distressEvidenceText(gate.current, dcfg) : "";
    const liquidityEv = liqOn && lgate.ok ? liquidityWithdrawnText(lgate.current, tvlLiquidityRefLabel(p)) : "";
    const evidence = combineTvlExitEvidence(distressEv, liquidityEv);
    const exit = buildTvlFloorExit({ streak: s, chainTvlUsd: check.chain_tvl_usd, cfg, held, evidence });
    const wouldHoldBack = gateOn && !gate.ok; // distress mode shadow: TVL alone still closes
    const liqWouldHoldBack = liqOn && !lgate.ok; // liquidity mode shadow: closes without the liquidity proof
    if (cfg.mode !== "enforce") {
      if (!s.shadow_logged_at) {
        noteTvlFloorCrossCheck(p.position, "shadow", null, { shadow_logged_at: new Date().toISOString(), chain_tvl_usd: check.chain_tvl_usd });
        log("tvl_floor", `[TVL_FLOOR_EXIT_SHADOW] would-close ${p.pair}: ${exit.reason} — pnl ${fmtPct(p.pnl_pct)}, nothing closed (tvlFloorExitMode=${cfg.mode})${wouldHoldBack ? ` — the distress gate would hold it back: ${distressHeldBackText(gate, dcfg, cfg)} (tvlFloorExitDistressMode=${dcfg.mode})` : ""}${liqWouldHoldBack ? ` — the liquidity gate would hold it back: ${liquidityHeldBackText(lgate, lcfg)} (tvlFloorExitLiquidityMode=${lcfg.mode})` : ""}`);
      }
      return null;
    }
    const firstAlert = !s.alerted_at;
    if (gateOn) {
      noteTvlFloorDistressFired(p.position, { current: gate.current, wouldHoldBack, mode: dcfg.mode, nowMs });
      if (wouldHoldBack) log("tvl_floor", `[TVL_FLOOR_EXIT] ${p.pair}: the distress gate would have held this close back — ${distressHeldBackText(gate, dcfg, cfg)} — closing on TVL alone (tvlFloorExitDistressMode=${dcfg.mode})`);
    }
    if (liqOn) {
      noteTvlFloorLiquidityFired(p.position, { current: lgate.current, wouldHoldBack: liqWouldHoldBack, mode: lcfg.mode, nowMs });
      if (liqWouldHoldBack) log("tvl_floor", `[TVL_FLOOR_EXIT] ${p.pair}: the liquidity gate would have held this close back — ${liquidityHeldBackText(lgate, lcfg)} — closing anyway (tvlFloorExitLiquidityMode=${lcfg.mode})`);
    }
    noteTvlFloorCrossCheck(p.position, "confirmed", check.chain_tvl_usd, firstAlert ? { alerted_at: new Date().toISOString() } : {});
    log("tvl_floor", `[TVL_FLOOR_EXIT] ${p.pair}: ${exit.reason} — pnl ${fmtPct(p.pnl_pct)}; closing${held ? " a HELD position" : ""}`);
    if (firstAlert) {
      sendHTML(tvlFloorExitAlertText({
        pairHtml: tagPair(escapeHTML(p.pair), ownerOf(p)), held, streak: s, spanMin: res.span_min,
        chainTvlUsd: check.chain_tvl_usd, floorUsd: cfg.floorUsd, pnlPct: p.pnl_pct, evidence: distressEv, liquidity: liquidityEv,
      })).catch(() => {});
    }
    return exit;
  } catch (e) {
    log("tvl_floor_warn", `[TVL_FLOOR_EXIT] ${p.pair}: check failed, nothing closed (${e.message})`);
    return null;
  }
}

/**
 * The `🚨 TVL floor exit` Telegram text (once per streak, on a close). With no `evidence` (distress
 * gate off, or shadow without the gate) it is exactly the pre-2026-11-28 text.
 */
export function tvlFloorExitAlertText({ pairHtml, held, streak, spanMin, chainTvlUsd, floorUsd, pnlPct, evidence = "", liquidity = "" }) {
  return `🚨 <b>TVL floor exit${held ? " — HOLD overridden" : ""}</b>\n${pairHtml}: pool TVL $${Math.round(streak.last_tvl_usd).toLocaleString("en-US")} is below the $${floorUsd.toLocaleString("en-US")} floor ` +
    `(${streak.count} readings over ${Math.round(spanMin)}m; on-chain reserves $${Math.round(chainTvlUsd).toLocaleString("en-US")}). PnL ${fmtPct(pnlPct)}.\n` +
    (evidence ? `Pool distress: ${escapeHTML(evidence.replace(/^with /, ""))}.\n` : "") +
    // liquidity gate (2026-11-29): "Liquidity: 62% of the pool's liquidity withdrawn since entry (valued at the entry price)."
    (liquidity ? `Liquidity: ${escapeHTML(liquidity)} (valued at the entry price).\n` : "") +
    (held
      ? "This position was On Hold. The TVL floor is the one rule that closes a held position; closing now and selling the remainder to SOL."
      : "Closing now and selling the remainder to SOL.");
}

/**
 * Distress-gate input for one management-cycle row (tvl-floor-distress.js): this reading's verdict
 * (loss leg on the thin-pool hold limit's own figure for the row — the plain PnL, or the higher
 * cost-basis figure when a cost basis applies — and only with no capital re-base pending; dump leg on the SAME row's volume ÷ its tvl, scaled to one hour) and, when the
 * position has no entry bin, the first-seen reference bin to store. Only for a usable TVL
 * reading. No I/O; never throws (undefined → the gate is not fed and cannot be satisfied).
 */
function tvlFloorDistressInput(p, dcfg) {
  try {
    if (p?.tvl_floor_reading?.ok !== true) return undefined;
    const tracked = getTrackedPosition(p.position);
    // Loss leg: the thin-pool hold limit's figure (holdThinLimitReading → holdThinLimitPnl): the
    // higher of the plain percent and the cost-basis figure when a basis applies, else the plain one.
    const pnl = distressPnlFromReading(holdThinLimitReading(p, tracked, config.management), tracked);
    const binStep = Number.isFinite(p.bin_step) && p.bin_step > 0 ? p.bin_step : (Number.isFinite(tracked?.bin_step) && tracked.bin_step > 0 ? tracked.bin_step : null);
    const activeBin = Number.isInteger(p.active_bin) ? p.active_bin : null;
    const ref = distressRefBin(tracked, activeBin);
    // A pool positively known NOT to be SOL-quoted (SOL is token X, or token Y is another mint —
    // the close audit's rule on the tracked mints and the scan row's mints): the bin price is not
    // "SOL per base", so the price since entry is unknown there (only the PnL loss leg can fire).
    const nonSol = nonSolQuotedReason(tracked)
      || nonSolQuotedReason({ asset_profile: { token_x_mint: p.token_x_mint ?? null, token_y_mint: p.token_y_mint ?? null } });
    const verdict = evaluateTvlFloorDistress({
      pnlPct: pnl.pnl_pct, rawPnlPct: pnl.raw_pnl_pct, pnlReason: pnl.reason,
      activeBin, entryBin: ref.bin, binStep, refSource: ref.source,
      priceUnavailable: nonSol ? "pool is not SOL-quoted" : null,
      volumeUsd: p.tvl_floor_volume_usd ?? null, tvlUsd: p.tvl_floor_reading.tvl_usd,
      timeframeMinutes: TIMEFRAME_MINUTES[config.screening?.timeframe] ?? null,
    }, dcfg);
    return { verdict, ref_bin_store: ref.store ? { bin: ref.bin, source: ref.source } : null };
  } catch {
    return undefined;
  }
}

/**
 * The wallet's own share of the pool for the liquidity gate (review 2026-11-29): liquidity + unclaimed
 * fees of EVERY scan row of this cycle in the same pool (the position and its siblings — operator
 * positions often share a pool). A tracked open position in the pool that is missing from the rows,
 * or a row without usable amounts → not ok (its liquidity would otherwise count as other LPs').
 * `cycleRows` null → only `p` (tests / a caller without the cycle's rows).
 */
function tvlLiquidityOwn(p, cycleRows = null) {
  try {
    const rows = (Array.isArray(cycleRows) && cycleRows.length ? cycleRows : [p]).filter((r) => r && r.pool === p.pool);
    if (!rows.some((r) => r.position === p.position)) rows.push(p);
    const inRows = new Set(rows.map((r) => r.position));
    const missing = getTrackedPositions(true).find((t) => t && t.pool === p.pool && !inRows.has(t.position));
    if (missing) return { ok: false, reason: `sibling position ${String(missing.position).slice(0, 8)} in this pool is not in this cycle's scan` };
    return ownAmountsFromRows(rows);
  } catch (e) {
    return { ok: false, reason: `own amounts unreadable (${e?.message || e})` };
  }
}

/**
 * Liquidity gate input for one usable below-minimum reading (tvl-floor-liquidity.js): takes the
 * position's liquidity reference from this read when it has none yet (written once), evaluates the
 * reading against it and advances the liquidity streak inside the TVL streak. Never throws (null →
 * the gate is not satisfied on this reading).
 */
function tvlLiquidityReading(p, chain, event, nowMs, lcfg, cfg, cycleRows = null) {
  try {
    const tracked = getTrackedPosition(p.position);
    if (!tracked) return null;
    const own = tvlLiquidityOwn(p, cycleRows);
    let ref = tracked.tvl_floor_liquidity_ref ?? null;
    if (!ref) {
      const b = buildTvlLiquidityRef({ chain, own, poolTvlUsd: p.tvl_floor_reading?.ok === true ? p.tvl_floor_reading.tvl_usd : null, nowMs });
      if (b.ok && noteTvlLiquidityRef(p.position, b.ref)) logTvlLiquidityRef(p, b.ref);
      ref = getTrackedPosition(p.position)?.tvl_floor_liquidity_ref ?? null;
    }
    const verdict = evaluateTvlFloorLiquidity({ ref, chain, own }, lcfg);
    return noteTvlFloorLiquidityReading(p.position, verdict, event, nowMs, { mgmtConfig: config.management, pnlPct: tvlLiquidityRecordPnl(p), record: cfg.mode === "enforce" });
  } catch {
    return null;
  }
}

/** The usable PnL figure for the liquidity record (the distress gate's: thin-limit figure, no re-base pending), or null. */
function tvlLiquidityRecordPnl(p) {
  try {
    const tracked = getTrackedPosition(p.position);
    return distressPnlFromReading(holdThinLimitReading(p, tracked, config.management), tracked).pnl_pct;
  } catch {
    return null;
  }
}

/** null ("since entry") when the reference was taken within 30 min of the position's entry, else its WIB time. */
function tvlLiquidityRefLabel(p) {
  try {
    const t = getTrackedPosition(p.position);
    const refAt = Date.parse(t?.tvl_floor_liquidity_ref?.at ?? "");
    const entryAt = Date.parse(t?.adopted_at || t?.deployed_at || "");
    if (Number.isFinite(refAt) && Number.isFinite(entryAt) && refAt - entryAt <= 30 * 60_000) return null;
    return Number.isFinite(refAt) ? fmtWib(refAt, "datetime") : null;
  } catch {
    return null;
  }
}

function logTvlLiquidityRef(p, ref, how = "taken") {
  log("tvl_floor", `[TVL_FLOOR_EXIT] ${p.pair}: liquidity reference ${how} — other LPs' liquidity ◎${Number(ref.liquidity).toFixed(4)} at the reference price (bin ${ref.active_bin ?? "?"})` +
    `${ref.pool_tvl_usd != null ? `, pool TVL $${Math.round(ref.pool_tvl_usd).toLocaleString("en-US")}` : ""}${ref.degenerate ? " — this wallet's positions dominate the pool: the liquidity gate reads it as unknown until a later reference clears the bound" : ""}`);
}

/**
 * Liquidity gate (review 2026-11-29): the reserve reads of this cycle's usable below-minimum
 * readings, in parallel before the exit loop — one read per pool, each capped at 5 s and all started
 * together, so the whole prefetch waits at most one cap (the 5 s PnL poller is paused while the
 * management cycle runs). Liquidity gate or TVL exit off, or no reading under the minimum → no read,
 * no wait. Returns Map(pool → { chain: the reader's answer, read_at: ms when it arrived }); never
 * throws (empty map on error). The READY reading's on-chain cross-check re-reads when its answer is
 * older than TVL_LIQUIDITY_CROSSCHECK_MAX_AGE_MS (10 s).
 */
export const TVL_LIQUIDITY_CROSSCHECK_MAX_AGE_MS = 10_000;
export async function prefetchTvlLiquidityReads(rows, { chainTvl = getPoolOnChainTvlUsd, chainTimeoutMs = TVL_RELATIVE_CHAIN_TIMEOUT_MS, clock = Date.now } = {}) {
  const out = new Map();
  try {
    const cfg = tvlFloorExitConfig(config.management);
    if (tvlFloorLiquidityConfig(config.management).mode === "off" || cfg.mode === "off") return out;
    const pools = new Set();
    for (const p of Array.isArray(rows) ? rows : []) {
      const r = p?.tvl_floor_reading;
      if (p?.pool && r?.ok === true && typeof r.tvl_usd === "number" && Number.isFinite(r.tvl_usd) && r.tvl_usd >= 0 && r.tvl_usd < cfg.floorUsd) pools.add(p.pool);
    }
    if (!pools.size) return out;
    const res = await Promise.all([...pools].map(async (pool) => { const chain = await readChainTvlCapped(chainTvl, pool, chainTimeoutMs); return [pool, { chain, read_at: clock() }]; }));
    for (const [pool, v] of res) out.set(pool, v);
  } catch { /* nothing prefetched: checkTvlFloorExit reads for itself */ }
  return out;
}

const _tvlLiqRefInFlight = new Set();
const _tvlLiqRefLastTry = new Map();
const _tvlLiqRefLastFail = new Map();
const _tvlLiqRefNextTry = new Map();
/** Test hook: does the reference capture still remember this position (last try / failure / back-off)? */
export function tvlLiquidityRefMemoryHas(position) {
  return _tvlLiqRefLastTry.has(position) || _tvlLiqRefLastFail.has(position) || _tvlLiqRefNextTry.has(position);
}
/** A reference that cannot be taken for a lasting reason is retried at most this often (review 2026-11-29). */
export const TVL_LIQUIDITY_REF_BACKOFF_MS = 10 * 60_000;
const TVL_LIQUIDITY_LASTING_FAIL = /quote token is not SOL|SOL price missing or stale/;
/**
 * Liquidity references (tvl-floor-liquidity.js): for every open position without one, read the pool
 * on chain (capped like the TVL exit's read) and store the reference ONCE; a reference taken once is
 * re-taken once ≥ 60 s later (the lower L0 kept), a degenerate one afresh until it clears the bound.
 * At most TVL_LIQUIDITY_REFS_PER_CYCLE (2) reads per call, least recently tried first, never two for
 * one position at a time; a lasting failure (pool not SOL-quoted, SOL price stale) backs off 10 min.
 * The own share sums every row of the call in the same pool (the position's siblings). Detached: the
 * caller does not await it. Off (liquidity gate or TVL exit) → no read. Returns the started promises
 * (tests await them); none of them rejects; never throws.
 */
export function startTvlLiquidityRefCaptures(rows, { chainTvl = getPoolOnChainTvlUsd, nowMs = Date.now(), chainTimeoutMs = TVL_RELATIVE_CHAIN_TIMEOUT_MS } = {}) {
  try {
    if (tvlFloorLiquidityConfig(config.management).mode === "off" || tvlFloorExitConfig(config.management).mode === "off") return [];
    const list = Array.isArray(rows) ? rows : [];
    // prune the per-position memory of positions no longer open
    for (const m of [_tvlLiqRefLastTry, _tvlLiqRefLastFail, _tvlLiqRefNextTry]) {
      for (const k of [...m.keys()]) { const t = peekTrackedPosition(k); if (!t || t.closed) m.delete(k); }
    }
    const cands = [];
    for (const p of list) {
      try {
        if (!p?.position || !p.pool || _tvlLiqRefInFlight.has(p.position)) continue;
        const tr = getTrackedPosition(p.position);
        if (!tr || tr.closed) continue;
        const kind = tr.tvl_floor_liquidity_ref ? refRetakeKind(tr.tvl_floor_liquidity_ref, nowMs) : "new";
        if (!kind) continue;
        if ((_tvlLiqRefNextTry.get(p.position) ?? 0) > nowMs) continue;
        if (!tvlLiquidityOwn(p, list).ok) continue; // the reference needs the own amounts (never guessed)
        cands.push({ p, kind });
      } catch { /* skip this row */ }
    }
    cands.sort((a, b) => (_tvlLiqRefLastTry.get(a.p.position) ?? 0) - (_tvlLiqRefLastTry.get(b.p.position) ?? 0));
    const reads = new Map(); // one read per pool within a call
    return cands.slice(0, TVL_LIQUIDITY_REFS_PER_CYCLE).map(({ p, kind }) => {
      _tvlLiqRefInFlight.add(p.position);
      _tvlLiqRefLastTry.set(p.position, nowMs);
      if (!reads.has(p.pool)) reads.set(p.pool, readChainTvlCapped(chainTvl, p.pool, chainTimeoutMs));
      const read = reads.get(p.pool);
      return (async () => {
        try {
          const chain = await read;
          const own = tvlLiquidityOwn(p, list);
          const poolTvlUsd = p.tvl_floor_reading?.ok === true ? p.tvl_floor_reading.tvl_usd : null;
          const prev = getTrackedPosition(p.position)?.tvl_floor_liquidity_ref ?? null;
          const b = kind === "new"
            ? buildTvlLiquidityRef({ chain, own, poolTvlUsd, nowMs })
            : retakeTvlLiquidityRef(prev, { chain, own, poolTvlUsd, nowMs });
          if (!b.ok) {
            if (TVL_LIQUIDITY_LASTING_FAIL.test(b.reason)) _tvlLiqRefNextTry.set(p.position, nowMs + TVL_LIQUIDITY_REF_BACKOFF_MS);
            if (_tvlLiqRefLastFail.get(p.position) !== b.reason && b.reason !== "still degenerate") {
              _tvlLiqRefLastFail.set(p.position, b.reason);
              log("tvl_floor", `[TVL_FLOOR_EXIT] ${p.pair}: no liquidity reference ${kind === "new" ? "" : "re-take "}this cycle (${b.reason}) — retried ${TVL_LIQUIDITY_LASTING_FAIL.test(b.reason) ? "in 10 min" : "next cycle"}`);
            }
            return { ok: false, reason: b.reason };
          }
          _tvlLiqRefLastFail.delete(p.position);
          _tvlLiqRefNextTry.delete(p.position);
          if (kind === "new") {
            if (noteTvlLiquidityRef(p.position, b.ref)) logTvlLiquidityRef(p, b.ref);
          } else if (noteTvlLiquidityRefReplace(p.position, prev?.at ?? null, b.ref)) {
            if (b.replaced) logTvlLiquidityRef(p, b.ref, "replaced (the earlier one was degenerate)");
            else if (b.lowered) log("tvl_floor", `[TVL_FLOOR_EXIT] ${p.pair}: liquidity reference re-taken — lowered ◎${Number(b.ref.first_liquidity).toFixed(4)} → ◎${Number(b.ref.liquidity).toFixed(4)} at the first reference price${b.ref.degenerate ? " — this wallet's positions dominate the pool: unknown until a later reference clears the bound" : ""}`);
          }
          return { ok: true, kind };
        } catch (e) {
          return { ok: false, reason: e?.message || String(e) };
        } finally {
          _tvlLiqRefInFlight.delete(p.position);
        }
      })();
    });
  } catch {
    return [];
  }
}

/** Alert-text fragment (distress gate in enforce): what besides TVL closes a position, or "" when TVL alone does. */
function tvlExitDistressClause(mgmt) {
  const d = tvlFloorDistressConfig(mgmt);
  const l = tvlFloorLiquidityConfig(mgmt, { warn: null });
  const dist = d.mode === "enforce" ? ` with a loss at or under ${d.lossPct}% or heavy selling with the price falling` : "";
  // liquidity gate (2026-11-29): enforce adds its own condition
  if (l.mode !== "enforce") return dist;
  return dist ? `${dist}, and at least ${l.leftPct}% of its liquidity withdrawn` : ` with at least ${l.leftPct}% of its liquidity withdrawn`;
}

/**
 * The live TVL exit's proof just completed AND its on-chain check agreed: record the first such
 * moment beside the relative-TVL shadow (tvl_floor_shadow_compare), whether or not the live rule
 * then closes (hands-off / shadow mode may stop it). Record only — touches no field the live rule
 * reads, and swallows every error.
 */
function noteTvlFloorReadyForShadow(p, nowMs = Date.now()) {
  try {
    if (tvlRelativeExitConfig(config.management).mode === "off") return;
    updateTvlRelativeShadow(p.position, ({ compare }) => ({ compare: noteOldReady(compare, { pnlPct: p.pnl_pct, nowMs }) }));
  } catch { /* record only */ }
}

let _tvlRelativeEnforceWarned = false;
/**
 * Relative TVL exit, SHADOW ONLY (tvl-relative-exit.js; experiment tvl-relative-exit, 2026-11-27):
 * pool TVL under tvlFloorExitUsd AND at or under tvlRelativeExitPct % of the position's TVL
 * reference, both net of the position's own value, for MinReadings over MinMinutes, confirmed by
 * the on-chain reserves → one [TVL_RELATIVE_SHADOW] would-close line and `would_fire` on the
 * position. Reads the same `p.tvl_floor_reading` the live rule reads, writes only its own two
 * fields, closes nothing, returns nothing the cycle uses, and never throws.
 */
/** The shadow's on-chain read gives up after this long ("unavailable this cycle"). */
export const TVL_RELATIVE_CHAIN_TIMEOUT_MS = 5_000;
export async function checkTvlRelativeShadow(p, held, { chainTvl = getPoolOnChainTvlUsd, nowMs = Date.now(), chainTimeoutMs = TVL_RELATIVE_CHAIN_TIMEOUT_MS } = {}) {
  try {
    const cfg = tvlRelativeExitConfig(config.management);
    if (cfg.mode === "off") return null;
    if (cfg.enforceRequested && !_tvlRelativeEnforceWarned) {
      _tvlRelativeEnforceWarned = true;
      log("tvl_floor", "[TVL_RELATIVE_SHADOW] tvlRelativeExitMode=enforce is not built — running as shadow (log only)");
    }
    const own = ownValueForTvl(p);
    let res = null;
    updateTvlRelativeShadow(p.position, ({ relative, entry_tvl }) => {
      res = advanceTvlRelativeExit(relative, { reading: p.tvl_floor_reading, entryTvlUsd: entry_tvl, own, cfg, nowMs });
      return { relative: res.state };
    });
    if (!res) return null;
    if (res.event === "started" || res.event === "restarted") log("tvl_floor", tvlRelativeReferenceLine(p.pair, res.state, res.ref_adj_usd));
    if (!res.ready || (res.event !== "counted" && res.event !== "merged")) return res;
    let timer = null;
    const chain = await Promise.race([
      Promise.resolve().then(() => chainTvl(p.pool)),
      new Promise((resolve) => { timer = setTimeout(() => resolve({ ok: false, reason: `on-chain read over ${Math.round(chainTimeoutMs / 1000)} s` }), chainTimeoutMs); }),
    ]).finally(() => clearTimeout(timer));
    const check = crossCheckTvlRelative(chain, { refUsd: res.ref_adj_usd, own, cfg });
    if (check.verdict === "unavailable") {
      log("tvl_floor", `[TVL_RELATIVE_SHADOW] ${p.pair}: proof complete but the on-chain figure is unavailable (${check.reason}) — retried next cycle`);
      return { ...res, check };
    }
    const handsOff = handsOffActive(getTrackedPosition(p.position));
    let wf = null;
    updateTvlRelativeShadow(p.position, ({ relative, compare }) => {
      const next = applyTvlRelativeCrossCheck(relative, check, { nowMs, pnlPct: p.pnl_pct, held, handsOff, refAdjUsd: res.ref_adj_usd, pctOfRef: res.pct_of_ref });
      wf = next !== relative && next?.would_fire && !relative?.would_fire ? next.would_fire : null;
      return { relative: next, compare: wf ? noteNewWouldFire(compare, { at: wf.at, pnlPct: wf.pnl_pct }) : compare };
    });
    if (check.verdict === "disagree") {
      log("tvl_floor", `[TVL_RELATIVE_SHADOW] ${p.pair}: on-chain reserves $${Math.round(check.chain_tvl_usd)} do not meet both bars — streak reset`);
    } else if (wf) {
      log("tvl_floor", tvlRelativeWouldCloseLine(p.pair, wf, cfg));
    }
    return { ...res, check, would_fire: wf };
  } catch (e) {
    log("tvl_floor_warn", `[TVL_RELATIVE_SHADOW] ${p?.pair}: check failed (${e.message}) — log only, nothing changed`);
    return null;
  }
}

/**
 * Hold-limit bounce shadow, LOG ONLY (hold-limit-bounce-shadow.js; docs/experiments/
 * hold-limit-bounce-exit.md, 2026-11-29): the thin-pool hold limit's proof just completed on a
 * held thin-pool position (enforce close, young-token would-close, limit shadow) → start the
 * position's one simulation of "close on the first 5 % bounce instead". Changes no exit, stamp or
 * text; never throws. Mode off → nothing is tracked.
 */
let _holdLimitBounceEnforceWarned = false;
function noteHoldLimitBounceProof(p, tracked, reading) {
  try {
    const cfg = holdLimitBounceConfig(config.management);
    if (cfg.mode === "off" || !tracked || tracked.hold_limit_bounce_shadow != null) return;
    if (cfg.enforceRequested && !_holdLimitBounceEnforceWarned) {
      _holdLimitBounceEnforceWarned = true;
      log("hold_limit_bounce", "[HOLD_LIMIT_BOUNCE_SHADOW] holdLimitBounceMode=enforce is not built — running as shadow (log only)");
    }
    startHoldLimitBounceShadow(p.position, {
      pnl_f: reading?.pnl_pct, bin_f: reading?.bin, bin_step: p.bin_step ?? tracked.bin_step ?? null,
      // The base the percent is on at the fire: the cost basis when the limit's figure is the cost-basis one.
      capital_sol: reading?.adjusted === true && Number(reading.basis_sol) > 0 ? Number(reading.basis_sol) : (tracked.amount_sol ?? null),
      lower_bin: tracked.bin_range?.min ?? null, pair: p.pair, mode: cfg.mode,
    });
  } catch (e) {
    log("hold_limit_bounce_warn", `[HOLD_LIMIT_BOUNCE_SHADOW] ${p?.pair}: start failed (${e.message}) — log only, nothing changed`);
  }
}

/**
 * Hold-limit bounce shadow, LOG ONLY: one held reading for an open simulation (hold-observer.js,
 * right after the hold limit's check). Same usable-reading test as the limit
 * (holdThinLimitReading: management-ready, not suspicious, SOL basis, finite pnl, no pending
 * flow) plus no capital re-base pending; the PnL is the limit's own figure. Never throws.
 */
function feedHoldLimitBounceShadow(p) {
  try {
    if (holdLimitBounceConfig(config.management).mode === "off") return;
    const tracked = getTrackedPosition(p.position);
    const st = tracked?.hold_limit_bounce_shadow;
    if (!tracked || tracked.closed || st == null || st.pnl_fill != null || st.ended_by === "closed" || st.ended_by === "unresolved") return;
    if (tracked.capital_rebase_pending) return;
    const reading = holdThinLimitReading(p, tracked, config.management);
    if (!reading.ok || reading.bin == null) return;
    noteHoldLimitBounceReading(p.position, { pnl_pct: reading.pnl_pct, bin: reading.bin, source: "own" });
  } catch { /* log only */ }
}

const usdInt = (v) => `$${Math.round(Number(v)).toLocaleString("en-US")}`;
/** The limit's figure for a log line; the plain percent in brackets when the cost basis was used. */
const limitFigure = (reading) => (reading?.adjusted === true
  ? `${fmtPct(reading.pnl_pct)} [${fmtPct(reading.raw_pnl_pct)} on net capital]`
  : fmtPct(reading?.pnl_pct));

/**
 * Thin-pool hold limit for one HELD position (hold-thin-limit.js; operator rule 2026-10-11):
 * pool TVL at entry under the thin-pool bar and PnL on capital confirmed at or under the
 * limit → close and sell the remainder, overriding HOLD. Called from the PnL poller's hold
 * branch (every ~5 s) and the management cycle's hold block; both feed the same streak on the
 * position (state.noteHoldThinLimitReading). Synchronous, no network call. Proof: usable
 * reading (management-ready, not suspicious, SOL basis, no pending flow) → the drop from the
 * last above-limit reading is explained by the price move → 2 distinct valuations and
 * confirmSec at or under the limit. shadow: logs `[HOLD_THIN_LIMIT_SHADOW] would-close` once
 * per streak. Returns an exit object (enforce + confirmed) or null; any fault returns null.
 */
/**
 * "Closing a held position" is said when it is true: with the position agent on, position-step.js sends it once
 * the agent's gate let the close through (a deferral has its own message). Otherwise at once, as before.
 */
function announceWhenClosing(exit, send) {
  const say = () => { try { Promise.resolve(send()).catch(() => {}); } catch { /* alert only */ } };
  if (_agentHooks.gates()) Object.defineProperty(exit, "announce", { value: say }); else say();
}
export function checkHoldThinLimit(p) {
  try {
    const cfg = holdThinLimitConfig(config.management);
    const tracked = getTrackedPosition(p.position);
    if (!tracked || tracked.closed || tracked.hold_mode !== true) return null;
    const reading = holdThinLimitReading(p, tracked, config.management);
    const res = noteHoldThinLimitReading(p.position, reading, config.management, { binStep: p.bin_step ?? tracked.bin_step ?? null });
    if (!res || !res.thin || cfg.mode === "off") return null;
    if (res.event === "hands_off") {
      if (res.first_hands_off) log("hold_thin_limit", `[HOLD_THIN_LIMIT] ${p.pair}: hands-off until ${handsOffUntilLabel(res.hands_off_until)} (operator)`);
      return null;
    }
    if (res.event === "exempt") {
      if (res.first_exempt) log("hold_thin_limit", `[HOLD_THIN_LIMIT] ${p.pair}: exempt by the operator`);
      return null;
    }
    // Young-token exemption (2026-11-28, holdThinPoolYoungTokenHours): log-only for this position.
    const young = res.young_active === true ? res.young : null;
    if (res.young_ended) {
      log("hold_thin_limit", `[HOLD_THIN_LIMIT] ${p.pair}: no longer treated as a young token (${res.young_ended_reason}) — the ${cfg.limitPct}% limit applies from a fresh ${cfg.confirmSec} s proof`);
    }
    // Once per position per process, and only after a management cycle has passed this position
    // (its pool row is where a missing creation time is backfilled).
    if (res.age_unknown && _mgmtPoolRowSeen.has(p.position) && !_youngAgeUnknownLogged.has(p.position)) {
      _youngAgeUnknownLogged.add(p.position);
      log("hold_thin_limit", `[HOLD_THIN_LIMIT] ${p.pair}: ${res.age_unknown_reason || "token age unknown"} — the young-token exemption cannot apply; the ${cfg.limitPct}% limit applies as usual`);
    }
    if (young && res.young_first_applied) {
      log("hold_thin_limit", `[HOLD_THIN_LIMIT] ${p.pair}: young token (${young.token_age_h_at_entry.toFixed(1)} h old at entry, under ${young.threshold_h} h) — the ${cfg.limitPct}% limit is log-only for this position`);
    }
    const youngNote = young ? ` — log-only for this position (young token, ${young.token_age_h_at_entry.toFixed(1)} h old at entry)` : "";
    // `s` is the PLAIN streak (latches + HOLD-override stamp live there). With a cost basis two
    // machines run (hold-thin-limit.js advanceHoldThinLimitDual): `res.event` / `held_sec` /
    // `count` are the cost-basis machine's, and the rule is ready only when both machines are.
    const s = res.streak;
    if (res.dual && res.plain_only_ready && s && !s.plain_only_logged_at) {
      noteHoldThinLimitMark(p.position, { plain_only_logged_at: new Date().toISOString() });
      log("hold_thin_limit", `[HOLD_THIN_LIMIT] ${p.pair}: PnL ${fmtPct(reading.raw_pnl_pct)} under the ${cfg.limitPct}% limit on net capital, ${fmtPct(reading.pnl_pct)} on the cost basis of what is left after a partial withdrawal — above it on the cost basis, not closing`);
    }
    if (res.event === "started" || res.event === "restarted") {
      log("hold_thin_limit", `[HOLD_THIN_LIMIT] ${p.pair}: PnL ${limitFigure(reading)} at or under ${cfg.limitPct}% on a held thin-pool position (TVL at entry ${usdInt(res.entry_tvl_usd)}) — valuation 1, needs 2 and ${cfg.confirmSec}s${youngNote}`);
    } else if (res.event === "reset") {
      log("hold_thin_limit", `[HOLD_THIN_LIMIT] ${p.pair}: PnL ${limitFigure(reading)} back above ${cfg.limitPct}% — streak cleared`);
    } else if (res.event === "implausible" && !(getTrackedPosition(p.position)?.hold_thin_limit?.implausible_logged_at || getTrackedPosition(p.position)?.hold_thin_limit?.streak?.implausible_logged_at)) {
      noteHoldThinLimitMark(p.position, { implausible_logged_at: new Date().toISOString() });
      log("hold_thin_limit", `[HOLD_THIN_LIMIT] ${p.pair}: reading left out — ${res.reason}; not counted until the price move explains it or PnL is back above ${cfg.limitPct}%`);
    }
    // Two machines: the plain one's "implausible" is logged too (once per latch, like the line above).
    if (res.dual && res.plain?.event === "implausible") {
      const hl = getTrackedPosition(p.position)?.hold_thin_limit;
      if (!(hl?.plain_implausible_logged_at || hl?.streak?.plain_implausible_logged_at)) {
        noteHoldThinLimitMark(p.position, { plain_implausible_logged_at: new Date().toISOString() });
        log("hold_thin_limit", `[HOLD_THIN_LIMIT] ${p.pair}: reading left out on net capital — ${res.plain.reason}; the plain figure is not counted until the price move explains it or it is back above ${cfg.limitPct}%`);
      }
    }
    // Only a usable at/under-limit reading of THIS tick can complete the proof (both machines
    // when a cost basis applies — res.ready is their AND).
    if (!res.ready || !s || (res.event !== "counted" && res.event !== "repeat")) return null;
    noteHoldLimitBounceProof(p, tracked, reading); // log only (hold-limit-bounce-shadow.js); never throws
    // Young token: the proof completed, nothing is stamped, closed or alerted — one line per position.
    if (young) {
      if (res.young_would_fire_first) {
        log("hold_thin_limit", `[HOLD_THIN_LIMIT_YOUNG] would-close ${p.pair}: PnL ${limitFigure(reading)} at or under ${cfg.limitPct}% for ${Math.round(res.held_sec)}s — not closing: token was ${young.token_age_h_at_entry.toFixed(1)} h old at entry (< ${young.threshold_h} h, holdThinPoolYoungTokenHours)`);
      }
      return null;
    }

    const exit = buildHoldThinLimitExit({ pnlPct: reading.pnl_pct, heldSec: res.held_sec, entryTvlUsd: res.entry_tvl_usd, cfg, rawPnlPct: reading.raw_pnl_pct, adjusted: reading.adjusted === true });
    if (cfg.mode !== "enforce") {
      if (!s.shadow_logged_at) {
        noteHoldThinLimitMark(p.position, { shadow_logged_at: new Date().toISOString() });
        log("hold_thin_limit", `[HOLD_THIN_LIMIT_SHADOW] would-close ${p.pair}: ${exit.reason} — nothing closed (holdThinPoolLimitMode=${cfg.mode})`);
      }
      return null;
    }
    const firstAlert = !s.alerted_at;
    if (!noteHoldThinLimitMark(p.position, firstAlert ? { alerted_at: new Date().toISOString() } : {}, { confirm: true })) return null;
    log("hold_thin_limit", `[HOLD_THIN_LIMIT] ${p.pair}: ${exit.reason}; closing a HELD position`);
    if (firstAlert) {
      announceWhenClosing(exit, () => sendHTML(holdThinLimitAlertText({ pair: p.pair, pnlPct: reading.pnl_pct, heldSec: res.held_sec, valuations: res.count || s.count, entryTvlUsd: res.entry_tvl_usd, cfg, owner: ownerOf(p), rawPnlPct: reading.adjusted === true ? reading.raw_pnl_pct : null })));
    }
    return exit;
  } catch (e) {
    log("hold_thin_limit_warn", `[HOLD_THIN_LIMIT] ${p.pair}: check failed, nothing closed (${e.message})`);
    return null;
  }
}

/** Telegram text when the thin-pool hold limit closes a held position (one per streak). */
export function holdThinLimitAlertText({ pair, pnlPct, heldSec, valuations, entryTvlUsd, cfg, owner = null, rawPnlPct = null }) {
  const basisNote = rawPnlPct != null && Number.isFinite(Number(rawPnlPct)) ? ` on the cost basis of what is left after a partial withdrawal (${fmtPct(rawPnlPct)} on net capital)` : "";
  return `🚨 <b>Thin-pool hold limit — HOLD overridden</b>\n${tagPair(escapeHTML(pair), owner)}: PnL ${fmtPct(pnlPct)}${basisNote} has been at or under the ${cfg.limitPct}% limit for ${Math.round(heldSec)}s (${valuations} valuations). ` +
    `Pool TVL at entry ${usdInt(entryTvlUsd)}, under the ${usdInt(cfg.tvlUsd)} thin-pool bar.\n` +
    "This position was On Hold. A held position in a thin pool is closed at this level; closing now and selling the remainder to SOL.";
}

// ── Take profit on HOLD (hold-take-profit.js, 2026-12-06) ────────────────────────────────────
// position → chain of the held-reading guard (in memory; a restart starts every chain afresh, as
// the guard's own reference does). Bounded like the other in-memory maps.
const _holdTpChains = new Map();
let _holdTpInertLogged = null;
/** Test hook: forget the in-memory chains. */
export function _resetHoldTakeProfitChains() { _holdTpChains.clear(); _holdTpInertLogged = null; }

/**
 * Take profit on HOLD for one HELD position (hold-take-profit.js; operator 2026-12-06): the fixed
 * take-profit on readings the held-reading guard checked and accepted (`guard`, hold-observer.js
 * heldReadingVerdict), anchored below the level (or standing 15 min), and — where Meteora's figure
 * is on our basis — confirmed by it; 2 distinct valuations and confirmSec at or over the level.
 * Called from observeHeldPosition (poller + management cycle; one streak on the position).
 * Synchronous, no network call. Mode off → null, nothing read or written. shadow: one
 * `[HOLD_TAKE_PROFIT_SHADOW] would-close` per position. enforce: stamps the HOLD-override and
 * returns the exit (one Telegram alert per streak). Any fault returns null.
 */
export function checkHoldTakeProfit(p, guard = null, { send = sendHTML } = {}) {
  try {
    const cfg = holdTakeProfitConfig(config.management);
    if (cfg.mode === "off") return null;
    const tracked = getTrackedPosition(p.position);
    if (!tracked || tracked.closed || tracked.hold_mode !== true) return null;
    if (cfg.levelPct == null && _holdTpInertLogged !== cfg.levelReason) {
      _holdTpInertLogged = cfg.levelReason;
      log("hold_take_profit", `[HOLD_TAKE_PROFIT] no level in force (${cfg.levelReason}) — the take profit on HOLD is inert (holdTakeProfitMode=${cfg.mode})`);
    }
    const nowMs = Date.now();
    const binStep = Number(p.bin_step ?? tracked.bin_step) || null;
    // The chain of the guard's accepted readings and this rule's anchor (in memory). A new hold
    // (hold_set_at moved) drops the anchor: it belongs to one hold.
    let chain = chainForHold(_holdTpChains.get(p.position) ?? null, tracked.hold_set_at);
    const guardPnl = Number(p.pnl_pct);
    if (guard && !guard.unusable && !guard.no_bin_step && Number.isFinite(guardPnl) && cfg.levelPct != null) {
      chain = advanceTpChain(chain, guard, guardPnl, cfg.levelPct, nowMs);
    }
    if (chain) chain = { ...chain, hold_set_at: tracked.hold_set_at ?? null };
    const res = noteHoldTakeProfitReading(p.position, p, config.management, { guard, chain, binStep, nowMs });
    // The anchor follows the latest usable reading under the level that the guard accepted
    // (after the check, so a reading is never judged against itself).
    if (chain && cfg.levelPct != null) chain = advanceTpAnchor(chain, holdTakeProfitReading(p, getTrackedPosition(p.position) ?? tracked), guard, cfg.levelPct, nowMs);
    if (chain) rememberBounded(_holdTpChains, p.position, chain); else _holdTpChains.delete(p.position);
    if (!res) return null;
    const pair = p.pair || p.position.slice(0, 8);
    const level = cfg.levelPct;
    if (res.first_cause) {
      log("hold_take_profit", heldBackLine({ pair, pnl: res.obs.pnl, levelPct: level, reason: res.obs.reason, cause: res.first_cause }) + ` (holdTakeProfitMode=${cfg.mode})`);
    }
    // Starved take-profit, ALERT ONLY (2026-12-06): usable readings at/over the level refused for
    // ≥ 15 min (not the settle wait, not the guard's refusals) — one line per run, ≤ 1 per 6 h.
    if (res.refused_alert_due) {
      try {
        const mins = Math.floor(res.refused_run_ms / 60_000);
        log("hold_take_profit", `[HOLD_TAKE_PROFIT] ${pair}: waiting — PnL ${fmtPct(res.obs.pnl)} has been at or over ${level}% for ${mins} min but the bot cannot confirm it (${refusedCauseWords(res.obs)}); nothing closed (holdTakeProfitMode=${cfg.mode})`);
        noteHoldTakeProfitMark(p.position, { topPatch: { refused_alerted_at: new Date(nowMs).toISOString() }, summaryPatch: { refused_alerts: (Number(res.summary?.refused_alerts) || 0) + 1 } });
        if (cfg.mode === "enforce") {
          const text = holdTakeProfitWaitingText({ taggedPair: tagPair(escapeHTML(pair), ownerOf(p)), pnlPct: res.obs.pnl, levelPct: level, runMs: res.refused_run_ms, obs: res.obs });
          try { Promise.resolve(send(text)).catch(() => {}); } catch { /* a sender that throws synchronously */ }
        }
      } catch { /* alert only: never affects the hold branch */ }
    }
    if (res.event === "started" || res.event === "restarted") {
      log("hold_take_profit", `[HOLD_TAKE_PROFIT] ${pair}: PnL ${fmtPct(res.obs.pnl)} at or over the ${level}% take-profit level on a held position (price-explained) — valuation 1, needs ${2} and ${cfg.confirmSec}s`);
    } else if (res.event === "reset") {
      log("hold_take_profit", `[HOLD_TAKE_PROFIT] ${pair}: PnL ${fmtPct(res.obs.pnl)} back under ${level}% — streak cleared`);
    }
    const s = res.streak;
    if (!res.ready || !s || (res.event !== "counted" && res.event !== "repeat")) return null;
    const exit = buildHoldTakeProfitExit({ pnlPct: res.obs.pnl, heldSec: res.held_sec, valuations: s.count, levelPct: level });
    const firstFire = !res.summary?.fired_at;
    const summaryPatch = firstFire ? { fired_at: new Date(nowMs).toISOString(), fire_pnl_pct: res.obs.pnl, readings: s.count, held_sec: Math.round(res.held_sec), mode: cfg.mode } : {};
    if (cfg.mode !== "enforce") {
      if (!res.summary?.shadow_logged_at) {
        noteHoldTakeProfitMark(p.position, { summaryPatch: { ...summaryPatch, shadow_logged_at: new Date(nowMs).toISOString() } });
        log("hold_take_profit", `[HOLD_TAKE_PROFIT_SHADOW] would-close ${pair}: ${exit.reason} — nothing closed (holdTakeProfitMode=${cfg.mode})`);
      }
      return null;
    }
    const firstAlert = !s.alerted_at;
    if (!noteHoldTakeProfitMark(p.position, { streakPatch: firstAlert ? { alerted_at: new Date(nowMs).toISOString() } : {}, summaryPatch, confirm: true })) return null;
    log("hold_take_profit", `[HOLD_TAKE_PROFIT] ${pair}: ${exit.reason}; closing a HELD position`);
    if (firstAlert) {
      announceWhenClosing(exit, () => send(holdTakeProfitAlertText({ pair, pnlPct: res.obs.pnl, heldSec: res.held_sec, valuations: s.count, levelPct: level, owner: ownerOf(p) })));
    }
    return exit;
  } catch (e) {
    log("hold_take_profit_warn", `[HOLD_TAKE_PROFIT] ${p.pair}: check failed, nothing closed (${e.message})`);
    return null;
  }
}

/** Telegram text when the take profit on HOLD closes a held position (one per streak). */
export function holdTakeProfitAlertText({ pair, pnlPct, heldSec, valuations, levelPct, owner = null }) {
  return `🎯 <b>Take profit — HOLD overridden</b>\n${tagPair(escapeHTML(pair), owner)}: PnL ${fmtPct(pnlPct)} has been at or over the ${levelPct}% take-profit level for ${Math.round(heldSec)}s (${valuations} valuations), each reading explained by the price move within 5 pp and confirmed by Meteora's own figure. ` +
    "This position was On Hold; closing now and selling the remainder to SOL.";
}

/**
 * One-off text after a partial withdrawal on a held thin-pool position (2026-11-26): the card shows
 * the PnL on net capital, the hold limit measures the PnL on the cost of what is left.
 */
export function avgCostBasisAlertText({ pair, from_sol, to_sol, flows = 1, basis_sol, limit_pnl_pct, plain_pnl_pct, limit_pct, owner = null }) {
  const sol = (v) => `◎${Number(v).toFixed(4)}`;
  const several = Number(flows) > 1;
  return `🧮 <b>Held position — ${several ? "capital changes (net withdrawal)" : "partial withdrawal"}</b>\n${tagPair(escapeHTML(pair), owner)}: capital ${sol(from_sol)} → ${sol(to_sol)}${several ? ` over ${Number(flows)} changes` : ""}. ` +
    `The card now shows ${fmtPct(plain_pnl_pct)} on net capital; the thin-pool hold limit measures ${fmtPct(limit_pnl_pct)} on the cost of what is left (${sol(basis_sol)}) ` +
    `and closes only when both figures are at or under the ${limit_pct}% limit.`;
}

/**
 * Alert B text: a held position's trusted reading reached the stop level (once per hold).
 * Trimmed 2026-12-08 (plan 18): the thin-pool line appears only while that limit is in
 * enforce, in one short sentence; no config key names.
 */
export function holdDownsideAlertText({ pair, verdict, heldMin, tracked, mgmt, owner = null }) {
  const cfg = holdThinLimitConfig(mgmt);
  const entry = thinPoolEntry(tracked, cfg);
  const level = verdict.rule === "young_stop" ? "young-token stop" : "stop loss";
  let thinLine = "";
  if (entry.thin && cfg.mode === "enforce") {
    const y = youngTokenStatus(tracked, mgmt);
    thinLine = tracked?.hold_thin_limit_exempt === true
      ? `\nThin pool: exempt from the ${cfg.limitPct}% thin-pool limit.`
      : (y.young === true
        ? `\nThin pool: the ${cfg.limitPct}% thin-pool limit skips this young token.`
        : `\nThin pool: the limit closes it at ${cfg.limitPct}% — exempt it on the dashboard card to keep holding.`);
  }
  return `🧊 <b>Held position at the stop level</b>\n${tagPair(escapeHTML(pair), owner)}: PnL ${fmtPct(verdict.pnl_pct)} hit the ${level} (${verdict.threshold_pct}%)` +
    `${heldMin != null ? `, ${heldMin} min into the hold` : ""}. Held — nothing closed.` +
    thinLine +
    "\n<i>/unset hands it back to the rules.</i>";
}

/**
 * Alert A text: an adopted operator position sits in a pool under the thin-pool bar and/or
 * already under the TVL exit's minimum (2026-11-24). Trimmed 2026-12-08 (plan 18, operator:
 * "too much details on reports regarding thin pool"): only what the operator can act on.
 *  - Pool already under the TVL-exit minimum, TVL exit enforce → 🚨, the close condition in one
 *    sentence and the per-position override (hands-off, on HOLD).
 *  - Same, TVL exit shadow → one line: it only logs.
 *  - Thin pool and the thin-pool hold limit in ENFORCE → one line: on HOLD it closes at the
 *    limit (exempt on the dashboard card); a young token, which the limit skips, gets nothing.
 *  - A rule that is off / shadow is not explained; the generic "the TVL exit closes it if TVL
 *    falls under the minimum" reminder is gone (true of every position).
 * Returns null when nothing is left to say — the caller then sends nothing (the one-off latch
 * is already written, so it never retries). Text only — no rule reads it.
 */
export function thinPoolAdoptionAlertText({ pair, amountSol, entryTvlUsd, mgmt, owner = null, young = null }) {
  const cfg = holdThinLimitConfig(mgmt);
  const tvlExit = tvlFloorExitConfig(mgmt);
  const size = Number.isFinite(Number(amountSol)) && Number(amountSol) > 0 ? ` (◎${Number(amountSol).toFixed(3)})` : "";
  const tvl = Number(entryTvlUsd);
  const known = entryTvlUsd != null && Number.isFinite(tvl);
  const thin = known && tvl < cfg.tvlUsd;
  const underFloor = known && tvl < tvlExit.floorUsd;
  const floor = usdInt(tvlExit.floorUsd);
  const head = `${tagPair(escapeHTML(pair), owner)}${size}`;
  const limitLine = thin && cfg.mode === "enforce" && young?.young !== true
    ? `On HOLD the thin-pool limit closes it at ${cfg.limitPct}% — exempt it on the dashboard card to keep holding.`
    : null;
  if (underFloor && tvlExit.mode === "enforce") {
    return `🚨 <b>Adopted pool is under the TVL-exit minimum</b>\n${head}: pool TVL at entry ${usdInt(entryTvlUsd)}, minimum ${floor}.\n` +
      `The TVL exit closes it even on HOLD after about ${tvlExit.minReadings} readings over ${tvlExit.minMinutes}+ min under ${floor}${tvlExitDistressClause(mgmt)}. ` +
      "Per-position override: hands-off (on HOLD)." +
      (limitLine ? `\n${limitLine}` : "");
  }
  const shadowFloor = underFloor && tvlExit.mode === "shadow";
  if (!shadowFloor && !limitLine) return null;
  return `⚠️ <b>Thin pool — adopted position</b>\n${head}: pool TVL at entry ${usdInt(entryTvlUsd)}` +
    (shadowFloor ? `, under the ${floor} TVL-exit minimum (the TVL exit is log-only — it will not close it).` : ".") +
    (limitLine ? `\n${limitLine}` : "");
}

/**
 * Alert A (hold-thin-limit.js): called once the adoption enricher has written `entry_tvl`.
 * state.noteThinPoolAdoptWarned latches on the position, so it sends at most once; unknown
 * TVL, a bot deploy or a recovered bot deploy never warns. Sent whatever holdThinPoolLimitMode
 * is (the text states the mode); fire-and-forget from the enricher, never delays adoption.
 */
function warnThinPoolAdoption(positionAddress) {
  if (!noteThinPoolAdoptWarned(positionAddress, config.management)) return false;
  const pos = getTrackedPosition(positionAddress);
  const w = thinPoolAdoptionWarning(pos, config.management);
  const why = [
    ...(w.thin ? [`thin pool (TVL at entry ${usdInt(w.entry_tvl_usd)} < ${usdInt(holdThinLimitConfig(config.management).tvlUsd)})`] : []),
    ...(w.under_tvl_exit_floor ? [`already under the ${usdInt(tvlFloorExitConfig(config.management).floorUsd)} TVL-exit minimum (tvlFloorExitMode=${w.tvl_exit_mode})`] : []),
  ].join("; ");
  const text = thinPoolAdoptionAlertText({ pair: pos.pool_name || positionAddress.slice(0, 8), amountSol: pos.amount_sol, entryTvlUsd: w.entry_tvl_usd, mgmt: config.management, owner: pos, young: youngTokenStatus(pos, config.management) });
  // null = nothing the operator can act on (rules off / shadow): logged, no message.
  log("state", `[THIN_POOL_ADOPT] ${pos.pool_name || positionAddress.slice(0, 8)}: adopted — ${why} — ${text ? "operator warned" : "no rule can act, no message"}`);
  if (text) sendHTML(text).catch(() => {});
  return true;
}

// ─── Net-of-cost estimates on open positions (net-cost.js, 2026-10-12) ───────────
// DISPLAY ONLY. Entry cost is measured once per base-token purchase from the position's own
// transactions; the exit cost is a slow, rate-limited sell quote. Neither runs in the 5 s
// poller, neither can delay an adoption or an exit, and no rule reads the result.
const _entryCostInFlight = new Set();

/** Fire-and-forget entry-cost read shortly after an adoption (the cycle retries if it is too early). */
function scheduleEntryCostMeasure(positionAddress, delayMs = 20_000) {
  if (!positionAddress || config.management.netCostEstimateEnabled === false) return;
  const t = setTimeout(() => {
    measureEntryCostFor(positionAddress).catch((e) => log("net_cost", `[NET_COST] entry ${String(positionAddress).slice(0, 8)}: ${e.message}`));
  }, delayMs);
  t.unref?.();
}

/**
 * Read the position's unread transactions and add the premium its base-token purchases paid
 * over the active-bin price. One bounded pass (see fetchEntryCostTxs); a short read counts as
 * an attempt and after three the source becomes "unavailable". Returns true when it read chain.
 */
async function measureEntryCostFor(positionAddress) {
  if (_entryCostInFlight.has(positionAddress)) return false;
  const pos = getTrackedPosition(positionAddress);
  const work = entryCostWork(pos, { minAgeSec: 0 });
  if (!work) return false;
  const tag = `${pos.pool_name || positionAddress.slice(0, 8)} ${positionAddress.slice(0, 8)}`;
  const nowIso = new Date().toISOString();
  const rebalances = Number(pos.rebalance_count) || 0;
  if (work === "none") {
    recordNetCostTracking(positionAddress, { ...mergeEntryCost(pos, { kind: "measured", events: 0, at: nowIso }), entry_cost_rebalances_seen: rebalances });
    return false;
  }
  const giveUp = (why) => {
    recordNetCostTracking(positionAddress, {
      ...((Number(pos.entry_cost_events) || 0) > 0 ? {} : { entry_cost_source: "unavailable", entry_cost_at: nowIso }),
      entry_cost_rebalances_seen: rebalances, entry_cost_more: false, entry_cost_attempts: 0,
    });
    log("net_cost", `[NET_COST] entry ${tag}: unavailable — ${why}`);
  };
  if (work === "giveup") { giveUp("transactions not readable after 3 attempts"); return false; }
  const baseMint = pos.base_mint || pos.asset_profile?.token_x_mint;
  const quoteMint = pos.asset_profile?.token_y_mint ?? null;
  const decX = pos.asset_profile?.token_x_decimals, decY = pos.asset_profile?.token_y_decimals ?? 9;
  const failAttempt = () => recordNetCostTracking(positionAddress, { entry_cost_attempts: (Number(pos.entry_cost_attempts) || 0) + 1 });
  // Not known yet right after an adoption (the asset profile lands with the first valuation).
  if (!baseMint || decX == null || !pos.bin_step) { failAttempt(); return false; }
  if (quoteMint && quoteMint !== config.tokens.SOL) { giveUp("quote token is not SOL"); return false; }
  _entryCostInFlight.add(positionAddress);
  try {
    const { PublicKey } = await import("@solana/web3.js");
    const { callRpc } = await import("./tools/rpc.js");
    const wallet = getWalletAddress();
    if (!wallet) return false;
    const txs = await fetchEntryCostTxs({
      rpc: (fn) => callRpc(fn, { method: "netCostEntry" }), PublicKey, wallet,
      positionAddress, baseMint, afterSlot: pos.entry_cost_cursor_slot ?? null,
    });
    const cur = getTrackedPosition(positionAddress);
    if (!cur || cur.closed) return true;
    // Nothing new although a re-range was seen, or a transaction would not parse: try again.
    if (!txs || txs.unreadable > 0 || (txs.posTxs.length === 0 && rebalances > (Number(cur.entry_cost_rebalances_seen) || 0))) { failAttempt(); return true; }
    const purchases = findZapPurchases({ posTxs: txs.posTxs, walletTxs: txs.walletTxs, wallet, baseMint, positionAddress, skipTimes: straddleTimes(cur) });
    // Fallback reference when a deposit carries no event: the bin the bot saw at that moment.
    const lastEv = Array.isArray(cur.rebalance_events) && cur.rebalance_events.length ? cur.rebalance_events[cur.rebalance_events.length - 1] : null;
    const hintBin = isProPosition(cur) ? null // 1 % steps are too coarse to price a purchase: "unavailable" instead of a wrong premium
      : cur.entry_cost_cursor_slot != null ? (lastEv?.active_bin ?? null) : (cur.active_bin_at_deploy ?? null);
    const res = measureEntryCost({ purchases, binStep: cur.bin_step, decX, decY, hintBin });
    const patch = {
      ...mergeEntryCost(cur, { kind: "measured", cost_sol: res.cost_sol, events: res.events, at: nowIso, detail: res.detail.slice(0, 3) }),
      entry_cost_cursor_slot: txs.last_slot ?? cur.entry_cost_cursor_slot ?? null,
      entry_cost_more: txs.more === true,
      entry_cost_rebalances_seen: rebalances,
      entry_cost_attempts: 0,
    };
    // A purchase that could not be priced, or a history too long to reach the opening, with
    // nothing measured: say so instead of showing a zero.
    if (res.events === 0 && (Number(cur.entry_cost_events) || 0) === 0 && (res.unmeasured > 0 || txs.truncated)) patch.entry_cost_source = "unavailable";
    recordNetCostTracking(positionAddress, patch);
    const capital = Number(cur.amount_sol);
    log("net_cost", `[NET_COST] entry ${tag}: ${res.events ? `${res.events} purchase(s), premium ◎${res.cost_sol.toFixed(6)}${capital > 0 ? ` (${((res.cost_sol / capital) * 100).toFixed(2)}% of capital)` : ""}${res.detail[0]?.premium_pct != null ? `, ${res.detail[0].premium_pct}% vs the bin price` : ""}` : `no base-token purchase (${patch.entry_cost_source})`} — ${txs.reads} RPC reads${txs.more ? ", more to read" : ""}`);
    return true;
  } catch (e) {
    failAttempt();
    log("net_cost", `[NET_COST] entry ${tag}: read failed (attempt ${(Number(pos.entry_cost_attempts) || 0) + 1}/3): ${e.message}`);
    return true;
  } finally {
    _entryCostInFlight.delete(positionAddress);
  }
}

/**
 * One management cycle of cost estimates: at most ONE position's entry-cost read and at most
 * ONE position's exit quote. Skipped entirely while this cycle acted on a position, a manual
 * close is in flight, or an exit swap is waiting to be retried (the quote shares Jupiter's
 * rate limit with real exit swaps). Fail-silent: a failed quote keeps the last estimate.
 */
async function runNetCostMaintenance({ positions = [], acted = 0 } = {}) {
  const mc = config.management;
  if (mc.netCostEstimateEnabled === false || !positions.length) return;
  if (acted > 0 || _commandCloseInFlight || hasRecentDeferredExitSwap(getDeferredExitSwaps())) return;

  // Entry cost: bot ladders are settled without RPC; one chain read per cycle for the rest.
  let read = false;
  for (const p of positions) {
    const work = entryCostWork(getTrackedPosition(p.position));
    if (!work) continue;
    if (work === "scan" && read) continue;
    if (await measureEntryCostFor(p.position)) read = true;
  }

  // Exit cost: one sell quote for the base side the position holds now, against the active-bin price.
  const { estimateExitGasCost } = await import("./tools/dlmm.js");
  const byId = new Map(positions.map((p) => [p.position, p]));
  const queue = exitQuoteQueue(positions, getTrackedPosition, { minIntervalSec: Number(mc.netCostQuoteMinIntervalSec ?? 900) });
  for (const id of queue) {
    const p = byId.get(id);
    const nowIso = new Date().toISOString();
    const tag = `${p.pair || "?"} ${String(id).slice(0, 8)}`;
    const base = baseSideOf(p);
    const decX = p.token_x_decimals == null ? NaN : Number(p.token_x_decimals);
    // Base side unknown (fallback valuation row, missing decimals): no estimate — never a zero.
    if (!base || !p.base_mint || !Number.isFinite(decX)) { recordNetCostTracking(id, { exit_cost_est_tried_at: nowIso }); continue; }
    const stale = exitEstimateStale(getTrackedPosition(id), base);
    const gasSol = estimateExitGasCost(rangeWidthBins({ min: p.lower_bin, max: p.upper_bin }));
    if (base.value_sol < MIN_EXIT_BASE_SOL) {
      // Nothing meaningful to sell (an all-SOL ladder): gas only, no quote spent — try the next one.
      recordNetCostTracking(id, { exit_cost_est_impact_pct: 0, exit_cost_est_gas_sol: gasSol, exit_cost_est_base_sol: Math.round(base.value_sol * 1e6) / 1e6, exit_cost_est_at: nowIso, exit_cost_est_tried_at: nowIso });
      continue;
    }
    let impact = null, why = "quote failed";
    try {
      // skip_taker: the tokens are still inside the position (a taker quote answers "Insufficient funds").
      const q = await getSwapQuote({ input_mint: p.base_mint, output_mint: "SOL", amount_raw: Math.floor(base.tokens * Math.pow(10, decX)), skip_taker: true });
      const outRaw = q?.out_amount == null ? null : Number(q.out_amount);
      if (outRaw == null || !Number.isFinite(outRaw)) why = "quote carried no output amount";
      else {
        const solOut = outRaw / 1e9;
        const vsPool = (1 - solOut / base.value_sol) * 100;
        let routeCostPct = null;
        if (!(vsPool > 0) && outRaw > 0) {
          // The quote is at or above the bin price (the bin lags the market): not a zero cost.
          // One more read-only quote buys the tokens back; half the round-trip loss is the rate.
          const back = await getSwapQuote({ input_mint: "SOL", output_mint: p.base_mint, amount_raw: Math.floor(outRaw), skip_taker: true });
          routeCostPct = back?.out_amount == null ? null : halfRoundTripCostPct({ tokensIn: base.tokens, tokensBack: Number(back.out_amount) / Math.pow(10, decX) });
        }
        impact = exitImpactFromQuote({ tokens: base.tokens, solPerToken: base.sol_per_token, solOut, routeCostPct });
        why = `◎${base.value_sol.toFixed(4)} of base quoted ◎${solOut.toFixed(4)} (${vsPool.toFixed(2)}% under the bin price${vsPool > 0 ? "" : `; round-trip half ${routeCostPct == null ? "n/a" : `${routeCostPct.toFixed(2)}%`}`})`;
      }
    } catch (e) { why = `quote failed: ${String(e?.message || e).slice(0, 120)}`; /* fail-silent: keep the last estimate */ }
    recordNetCostTracking(id, impact != null
      ? { exit_cost_est_impact_pct: Math.round(impact * 1e4) / 1e4, exit_cost_est_gas_sol: gasSol, exit_cost_est_base_sol: Math.round(base.value_sol * 1e6) / 1e6, exit_cost_est_at: nowIso, exit_cost_est_tried_at: nowIso }
      : { exit_cost_est_tried_at: nowIso });
    log("net_cost", `[NET_COST] exit ${tag}: ${impact != null ? `sell cost ${impact.toFixed(2)}%` : "no estimate"} — ${why}${stale ? ` [re-quote: ${stale}]` : ""}`);
    break; // one quote per cycle
  }
}

async function evaluateCloseEfficiencyGate(p, kind) {
  try {
    const mc = config.management;
    const enabled = !!mc.closeEffGateEnabled;
    const grossPnlPct = Number(p.pnl_pct);
    if (!Number.isFinite(grossPnlPct)) return { defer: false };

    // Position value in SOL (unit-safe): solMode already carries SOL in *_usd
    // fields; otherwise convert the always-USD field via the cached SOL price.
    let positionValueSol;
    if (mc.solMode) {
      positionValueSol = Number(p.total_value_usd);
    } else {
      const px = getSolPriceUsd();
      const usd = Number(p.total_value_true_usd);
      positionValueSol = px > 0 && Number.isFinite(usd) ? usd / px : NaN;
    }
    if (!Number.isFinite(positionValueSol) || positionValueSol <= 0) return { defer: false };

    // Base-token remainder that will be swapped to SOL on close (bin-geometry
    // estimate) and its SOL value.
    const baseFrac = estimateBaseTokenFraction(p.active_bin, p.lower_bin, p.upper_bin);
    const baseValueSol = positionValueSol * baseFrac;

    // Swap-cost estimate, rate-limited per position via the cached %. Skip the
    // network calls for a dust base side (cost ~0). We don't know the in-position
    // base amount pre-close, so measure with a ROUND-TRIP quote pair: SOL→base for
    // the base side's SOL value, then base→SOL of the quoted out_amount (via
    // amount_raw, no decimals lookup). Half the round-trip loss ≈ the one-way
    // all-in sell cost (route fees + impact) — same out_amount-based measure the
    // proven exit-swap guard uses; deliberately NOT Jupiter's priceImpactPct field
    // (ambiguous scale, excludes route fees).
    const tracked = getTrackedPosition(p.position);
    const minIntervalMs = Number(mc.closeEffQuoteMinIntervalSec ?? 60) * 1000;
    const nowMs = Date.now();
    const lastQuoteAt = tracked?.close_eff_last_quote_at ? new Date(tracked.close_eff_last_quote_at).getTime() : 0;
    const cacheFresh = tracked?.close_eff_cached_impact_pct != null && (nowMs - lastQuoteAt) < minIntervalMs;
    let quotedImpactPct = cacheFresh ? Number(tracked.close_eff_cached_impact_pct) : null;

    if (!cacheFresh && baseValueSol > 0.0005 && p.base_mint) {
      // Quote FAILURE fails the whole gate open (log once, allow the close).
      let sellQuote;
      try {
        // skip_taker on BOTH legs: the sell leg prices a base token the wallet only
        // receives after the close, and a taker quote would 400 "Insufficient funds".
        const buyQuote = await getSwapQuote({ input_mint: "SOL", output_mint: p.base_mint, amount: baseValueSol, skip_taker: true });
        if (!(buyQuote?.out_amount > 0)) throw new Error("buy-leg quote returned no out_amount");
        sellQuote = await getSwapQuote({ input_mint: p.base_mint, output_mint: "SOL", amount_raw: buyQuote.out_amount, skip_taker: true });
        if (!(sellQuote?.out_amount > 0)) throw new Error("sell-leg quote returned no out_amount");
      } catch (e) {
        log("close_eff_shadow", `[CLOSE_EFF_SHADOW] quote failed for ${p.pair} (fail-open, allowing close): ${e.message}`);
        return { defer: false };
      }
      const roundTripSol = sellQuote.out_amount / 1e9;
      quotedImpactPct = Math.max(0, ((baseValueSol - roundTripSol) / baseValueSol) * 100 / 2);
      recordCloseEffTracking(p.position, {
        close_eff_cached_impact_pct: quotedImpactPct,
        close_eff_last_quote_at: new Date(nowMs).toISOString(),
      });
    } else if (!cacheFresh) {
      // Dust base side (nothing meaningful to swap) — impact ~0, no quote needed.
      quotedImpactPct = 0;
    }

    const gasSol = estimateExitGasCost(rangeWidthBins({ min: p.lower_bin, max: p.upper_bin }));
    const decision = evaluateCloseEfficiency({
      grossPnlPct,
      positionValueSol,
      baseValueSol,
      quotedImpactPct,
      gasSol,
      minNetPnlPct: Number(mc.closeEffMinNetPnlPct ?? 0.5),
    });

    const floor = Number(mc.closeEffMinNetPnlPct ?? 0.5);
    const fmt = (v) => (v == null || !Number.isFinite(v) ? "?" : v.toFixed(2));
    const breakdown =
      `gross=${fmt(grossPnlPct)}% cost=${fmt(decision.costPct)}% ` +
      `(impact ${fmt(decision.impactCostPct)}% + gas ${fmt(decision.gasCostPct)}%) net=${fmt(decision.netPnlPct)}% ` +
      `[baseFrac=${baseFrac.toFixed(2)}, impact=${fmt(quotedImpactPct)}%, gas=◎${gasSol.toFixed(6)}]`;

    if (kind === "LOW_YIELD") {
      // Calibration only — never gates LOW_YIELD, in shadow or enforce.
      log("close_eff_shadow", `[CLOSE_EFF_SHADOW] lowyield-cost ${p.pair}: ${breakdown}`);
      return { defer: false };
    }

    if (!decision.defer) return { defer: false };

    // Rate-limit the defer log to ~1/10min per position (both modes).
    const CLOSE_EFF_LOG_INTERVAL_MS = 10 * 60 * 1000;
    const lastLog = tracked?.close_eff_shadow_last_log_at ? new Date(tracked.close_eff_shadow_last_log_at).getTime() : 0;
    if (nowMs - lastLog >= CLOSE_EFF_LOG_INTERVAL_MS) {
      const verb = enabled ? "deferring" : "would-defer";
      log("close_eff_shadow", `[CLOSE_EFF_SHADOW] ${verb} ${p.pair}: ${breakdown} < floor ${floor}% (closeEffGateEnabled=${enabled})`);
    }
    recordCloseEffTracking(p.position, {
      close_eff_defer_count: (tracked?.close_eff_defer_count ?? 0) + 1,
      close_eff_last_defer_at: new Date(nowMs).toISOString(),
      ...(nowMs - lastLog >= CLOSE_EFF_LOG_INTERVAL_MS ? { close_eff_shadow_last_log_at: new Date(nowMs).toISOString() } : {}),
    });

    return { defer: enabled }; // shadow mode: logged only, never actually defers
  } catch (e) {
    log("close_eff_shadow", `[CLOSE_EFF_SHADOW] gate error for ${p?.pair} (fail-open, allowing close): ${e.message}`);
    return { defer: false };
  }
}

function buildFunnelReport(stageCounts, allFiltered = []) {
  if (!stageCounts) return null;
  const sc = stageCounts;
  // Rank-admission stage counts (tools/screening.js getTopCandidatesRank stage_counts).
  const order = ["universe", "safety", "gates", "admitted"];
  const stageLine = "funnel[rank]: " + order.filter((k) => sc[k] != null).map((k) => `${k}=${sc[k]}`).join(" → ") +
    (sc.admitted_degen ? ` (degen ${sc.admitted_degen})` : "");
  // Compact reason breakdown from the accumulated pushFilteredReason list.
  const reasonCounts = {};
  for (const f of allFiltered) {
    const fam = rejectFamily(f.reason);
    reasonCounts[fam] = (reasonCounts[fam] || 0) + 1;
  }
  const breakdown = Object.entries(reasonCounts)
    .sort((x, y) => y[1] - x[1])
    .slice(0, 8)
    .map(([reason, n]) => `  • ${reason}: ${n}`)
    .join("\n");
  return [stageLine, breakdown ? `rejects:\n${breakdown}` : null].filter(Boolean).join("\n");
}

// Log + report of a "do not ask the model again" skip — the texts the cycle has always used.
function reportScreeningSkip({ kind, declined, verdict, refused, checks, passing }) {
  if (kind === "preview_refused") {
    const names = passing.filter((c) => refused.includes(c.pool.pool)).map((c) => `${c.pool.name}: ${checks.get(c.pool.pool)?.reason ?? "no fresh reading"}`).join("; ");
    log("cron", `[SCREEN_SKIP_REFUSED] ${refused.length} of ${passing.length} candidate(s) would still be refused by the deploy check (${names}), the rest recently declined — skipping LLM re-ask until a status changes`);
    return skipReportWithVerdict({
      base: `Screening skipped — ${refused.length} of ${passing.length} candidate(s) would be refused by the deploy check${refused.length < passing.length ? ", the rest recently declined" : ""}: ${names}`,
      now: Date.now(),
    });
  }
  if (kind === "declined_set") {
    log("cron", `Screening: identical candidate set declined ${Math.round(declined.ageMs / 60000)}m ago — skipping LLM re-ask (${declined.minLeft}m cooldown left)`);
    return skipReportWithVerdict({
      base: `Screening skipped — same candidate set already declined ${Math.round(declined.ageMs / 60000)}m ago.`,
      now: Date.now(), cooldownMinLeft: declined.minLeft,
    });
  }
  log("cron", `[VERDICT_CACHE] all ${passing.length} candidate(s) carry a fresh NO-DEPLOY verdict (<${verdict.ttlMin}m, mcap ±20% / holders ±30% unmoved) — skipping LLM re-ask`);
  return skipReportWithVerdict({
    base: `Screening skipped — all ${passing.length} candidate(s) recently declined with unchanged metrics (verdict cache).`,
    now: Date.now(),
  });
}

// Stage signals for Darwinian weighting — captured before the LLM decides. Built from the
// candidate's recon (pool, smart wallets, narrative, token info) and its LP study (undefined when
// none was taken). Moved out of the candidate-block builder unchanged (efficiency review L1) so a
// cycle that skips the model before the LP study still captures it.
function stageCandidateSignals({ pool, sw, n, ti }, lpStudy) {
  const baseMint = pool.base?.mint || pool.base_mint || ti?.mint || null;
  stageSignals(pool.pool, {
    base_mint:             baseMint,
    organic_score:         pool.organic_score         ?? null,
    fee_tvl_ratio:         pool.fee_active_tvl_ratio  ?? null,
    volume:                pool.volume_window         ?? null,
    mcap:                  pool.mcap                  ?? null,
    holder_count:          ti?.holders                ?? null,
    // Jupiter-audit bot-holder % at entry: RECORDED ONLY (operator, 2026-12-29). No filter,
    // score, weight or prompt reads it; it stays so outcomes can be studied over the full range.
    bot_holders_pct:       ti?.audit?.bot_holders_pct ?? null,
    top10_pct:             ti?.audit?.top_holders_pct ?? null,
    // Entry momentum — shown to the LLM in the candidate block but never
    // persisted, so "do deploys into a rising 1h candle gap OOR-above and
    // fee-die?" (KET/CATE 2026-07-31/08-01: OOR-above from t≈0, zero fees,
    // low-yield close at 121m) was unanswerable from our own closes.
    price_change_1h:       ti?.stats_1h?.price_change ?? null,
    net_buyers_1h:         ti?.stats_1h?.net_buyers   ?? null,
    smart_wallets_present: (sw?.in_pool?.length ?? 0) > 0,
    narrative_quality:     n?.narrative ? "present" : "absent",
    volatility:            pool.volatility            ?? null,
    // Already computed per candidate but never persisted, so "do young tokens rug
    // more?" was untestable against our own closes (minTokenAgeHours defaults to
    // null = no floor on the Meteora path). Practitioner claim to validate: tokens
    // that rug do so <24h old. TrumpCoin (worst loss, -64% in-range) was ~7h old.
    token_age_hours:       pool.token_age_hours       ?? null,
    // ── Practitioner rug heuristics (rug-signals.js) — capture only ──
    // Free (projected off the getTokenInfo recon call), fail-open, and gated by
    // nothing: rugFilterMode="off" still records these. In a few weeks these
    // columns make "do insider-heavy / concentrated / factory-minted tokens rug
    // more?" answerable against our own closes instead of on practitioner say-so.
    // NOTE: sparse by nature — a null means the audit omitted the field, which is
    // ambiguous between "zero" and "unknown". Do not read null as 0 when analysing.
    rug_insider_pct:       pool._rugSignals?.insider_pct     ?? null,
    rug_sniper_pct:        pool._rugSignals?.sniper_pct      ?? null,
    rug_top10_pct:         pool._rugSignals?.top10_pct       ?? null,
    rug_dev_balance_pct:   pool._rugSignals?.dev_balance_pct ?? null,
    rug_bundler_pct:       pool._rugSignals?.bundler_pct     ?? null,
    rug_bundler_pct_ath:   pool._rugSignals?.bundler_pct_ath ?? null,
    rug_dev_mints:         pool._rugSignals?.dev_mints       ?? null,
    rug_dev_migrations:    pool._rugSignals?.dev_migrations  ?? null,
    rug_permanent_control: pool._rugSignals?.permanent_control ?? null,
    rug_liq_burnt:         pool._rugSignals?.liq_burnt       ?? null,
    // Which checks WOULD have rejected this deploy at the current thresholds —
    // recorded even while the gate is off, so the counterfactual is measurable.
    rug_checks_tripped:    pool._rugVerdict?.tripped?.map((t) => t.check).join(",") || null,
    cri_score:             pool.cri?.cri                     ?? null,
    cri_risk_level:        pool.cri?.risk_level              ?? null,
    cri_concentration:     pool.cri?.concentration           ?? null,
    smart_flow_ratio:      pool._intelScore?.breakdown?.smart_flow_ratio ?? null,
    // Intel score dimensions
    intel_safety:          pool._intelScore?.safety   ?? null,
    intel_yield:           pool._intelScore?.yield    ?? null,
    intel_momentum:        pool._intelScore?.momentum ?? null,
    intel_trust:           pool._intelScore?.trust    ?? null,
    intel_total:           pool._intelScore?.total    ?? null,
    intel_safety_enriched: pool._intelSafetyEnriched  ?? null,
    intel_total_enriched:  pool._intelTotalEnriched   ?? null,
    // top-LP signal (plan #3; source in tools/study.js) — for later "did matching style help?" validation
    lper_suggested_style:  lpStudy?.patterns?.suggested_style ?? null,
    lper_consensus_style:  lperConsensusStyle(lpStudy)?.name ?? null,
  });
}

export function getLoneCandidateSkipReason({ pool, sw, n, ti } = {}) {
  if (!pool) return "missing candidate data";
  const tokenInfo = ti || {};
  const hasNarrative = !!n?.narrative;
  // Degen Score is the conviction signal for a solo deploy. Smart wallet is NO LONGER a
  // gate here — it's a confidence boost surfaced to the LLM, not a requirement.
  // tokenBestScore: the token's best eligible pool, so the same-token choice cannot lose a token.
  const degen = tokenBestScore(pool, (p) => degenScore(p, config.opportunity));
  const degenStrong = degen >= (config.screening.loneCandidateMinDegen ?? 50);
  const globalFeesSol = Number(tokenInfo.global_fees_sol);
  // gmgn_top10_holder_pct is the safety-enrichment field name (enforce mode).
  const top10Pct = Number(tokenInfo.audit?.top_holders_pct ?? pool.gmgn_top10_holder_pct);

  // Hard flags — no override.
  if (Number.isFinite(globalFeesSol) && globalFeesSol < config.screening.minTokenFeesSol) {
    return `token fees ${globalFeesSol} SOL below minimum ${config.screening.minTokenFeesSol} SOL`;
  }
  if (Number.isFinite(top10Pct) && top10Pct > config.screening.maxTop10Pct) {
    return `top10 concentration ${top10Pct}% above maximum ${config.screening.maxTop10Pct}%`;
  }

  // Risk flags need strong conviction (degen) to deploy solo.
  if (pool.is_pvp && !degenStrong) {
    return `PVP symbol conflict without strong degen conviction (degen ${degen.toFixed(1)} < ${config.screening.loneCandidateMinDegen ?? 50})`;
  }
  // Conviction: a solo deploy needs a narrative OR a strong degen score.
  if (!hasNarrative && !degenStrong) {
    return `only candidate has no narrative and weak degen score (${degen.toFixed(1)} < ${config.screening.loneCandidateMinDegen ?? 50})`;
  }
  return null;
}

function computeBinsBelow(volatility) {
  const parsedVolatility = Number(volatility);
  if (!Number.isFinite(parsedVolatility) || parsedVolatility <= 0) {
    throw new Error(`Invalid volatility ${volatility ?? "unknown"} — refusing volatility-scaled deploy.`);
  }
  const lo = config.strategy.minBinsBelow;
  const hi = config.strategy.maxBinsBelow;
  return Math.max(lo, Math.min(hi, Math.round(lo + (parsedVolatility / 5) * (hi - lo))));
}

// ═══════════════════════════════════════════
//  INTERACTIVE REPL
// ═══════════════════════════════════════════
const isTTY = process.stdin.isTTY;
let cronStarted = false;
let busy = false;
// The only writer of `busy` (busy-flag.js): true while ANY holder (the Telegram agent, an agy
// command, the REPL, a dashboard close) still holds it; each holder releases only its own hold.
const _busyFlag = createBusyFlag("busy", {
  onChange: (isBusy) => { busy = isBusy; if (!isBusy) requestTelegramQueueDrain(); },
  log: (line) => log("busy_flag", line),
});
const _telegramQueue = []; // queued messages received while agent was busy: { msg, queuedAt }
// Drains the queue whenever the bot BECOMES free (any of the three flags clears), whoever held it —
// not only after a Telegram agent turn. Single-flight, scheduled on a later macrotask (telegram-queue-drain.js).
const _telegramQueueDrainer = createQueueDrainer({
  canDrain: () => _telegramQueue.length > 0 && !_managementBusy && !_screeningBusy && !busy,
  takeNext: () => _telegramQueue.shift(),
  // Announce the run BEFORE any branch handles it (a queued /close, /deploy … acts on its own): fire-and-forget,
  // never delays or blocks the message. If the gate then bounces it (rare), it is announced again when it really runs.
  beforeHandle: (entry) => { sendMessage(queuedRunNoticeText({ text: entry.msg?.text?.trim(), queuedAt: entry.queuedAt, sanitize: skimSafeLogText })).catch(() => {}); },
  maxAgeMs: QUEUED_MESSAGE_MAX_AGE_MS, // an old message is not run by itself
  onExpired: (entry) => { sendMessage(queuedExpiredNoticeText({ text: entry.msg?.text?.trim(), queuedAt: entry.queuedAt, sanitize: skimSafeLogText })).catch(() => {}); },
  // The message goes to the handler marked as a drained delivery (an argument, not a property of the Telegram message).
  handle: (entry) => telegramHandler(entry.msg, { drained: true, queuedAt: entry.queuedAt }),
  isShuttingDown: () => _shuttingDown || isDraining(),
  onError: (e) => { try { log("telegram", `[QUEUE_DRAIN] ${e?.message || e}`); } catch { /* ignore */ } },
});
/** Called from the three flag-release paths, after the flag variable is written; never throws. */
function requestTelegramQueueDrain() {
  try { _telegramQueueDrainer.request(); } catch { /* a broken drainer must not break a release */ }
}
const sessionHistory = []; // persists conversation across REPL turns
const MAX_HISTORY = 20;    // keep last 20 messages (10 exchanges)
let _ttyInterface = null;
let _latestCandidates = [];
let _latestCandidatesAt = null;
let _pendingInput = null; // { key, page, menuMsgId }

// ═══════════════════════════════════════════
//  LOCALHOST COMMAND SERVER (dashboard → bot)
// ═══════════════════════════════════════════
// The dashboard holds no keys; manual closes from its UI are executed HERE, in
// the process that owns the wallet. Binds loopback by default (MERIDIAN_COMMAND_HOST
// to relax deliberately, e.g. if the dashboard is ever split onto another host);
// MERIDIAN_COMMAND_TOKEN adds an optional shared-secret check. Only started from
// the isMain-gated startup blocks below, so `cli.js` imports never bind a port.
const COMMAND_PORT = Number(process.env.MERIDIAN_COMMAND_PORT || 3001);
const COMMAND_HOST = process.env.MERIDIAN_COMMAND_HOST || "127.0.0.1";
const COMMAND_TOKEN = process.env.MERIDIAN_COMMAND_TOKEN || "";
const COMMAND_BODY_LIMIT = 10 * 1024;
const COMMAND_BUSY_WAIT_MS = 90_000;
let _commandServer = null;
let _commandCloseInFlight = false;

function engineBusy() {
  return busy || _managementBusy || _screeningBusy;
}

// D2: a real wallet operation in flight — the tx-activity counter plus the flags that hold a
// multi-step flow (a close slot held by a dashboard close / limit-order close / the skimmer, a
// skim broadcast). NOT engineBusy() alone: a management / screening cycle or the agent between
// transactions sends nothing, and once draining is on it cannot start a new one (every
// transaction of a cycle goes through executeTool, which is counted and refused while draining).
// The cycle state stays visible in /command/health `busy` and the `in_flight` kinds.
function walletOpInFlight() {
  return txInFlight() || _commandCloseInFlight || _skimSendInFlight;
}

function inFlightKinds() {
  const kinds = activitiesInFlight();
  if (_managementBusy) kinds.push("management_cycle");
  if (_screeningBusy) kinds.push("screening_cycle");
  // Q2: post-close maintenance reads (no transaction, not `busy`: a restart mid-audit is safe —
  // an unfinished audit leaves no verdict and is taken again after the restart).
  if (_postCloseReads.isRunning()) kinds.push("post_close_maintenance");
  if (busy) kinds.push("agent");
  if (_commandCloseInFlight) kinds.push("close_slot");
  if (_skimSendInFlight) kinds.push("skim_broadcast");
  return [...new Set(kinds)].sort();
}

function commandJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) });
  res.end(body);
}

function readCommandBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > COMMAND_BODY_LIMIT) {
        reject(new Error("Body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Politeness wait only — `busy` is set by the TTY REPL and is permanently false
// under PM2, so this is NOT the real serialization mechanism. The actual
// double-close guard lives inside closePosition (tools/dlmm.js, in-flight set).
async function waitForEngineIdle(timeoutMs = COMMAND_BUSY_WAIT_MS) {
  const start = Date.now();
  while (engineBusy()) {
    if (Date.now() - start >= timeoutMs) return false;
    await sleep(500);
  }
  return true;
}

async function handleCommandClose(req, res) {
  if (!COMMAND_TOKEN) {
    return commandJson(res, 503, { success: false, error: "Command authentication is not configured" });
  }
  if (!commandTokenMatches(req.headers["x-meridian-token"], COMMAND_TOKEN)) {
    return commandJson(res, 401, { success: false, error: "Unauthorized" });
  }

  let body;
  try {
    body = JSON.parse((await readCommandBody(req)) || "{}");
  } catch {
    return commandJson(res, 400, { success: false, error: "Invalid JSON body" });
  }

  const positionAddress = typeof body.position === "string" ? body.position.trim() : "";
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(positionAddress)) {
    return commandJson(res, 400, { success: false, error: "Missing or malformed `position` (base58 address expected)" });
  }

  const isStreaming = req.headers["accept"]?.includes("application/x-ndjson");
  if (_commandCloseInFlight) {
    return commandJson(res, 503, { success: false, error: "A close is already in progress" });
  }
  // Reserve the command slot before any asynchronous lookup/wait. Everything after it runs inside
  // the try whose finally clears it (2026-12-01: the response head and the first progress line used
  // to sit between the two, so a throw there would have kept every cycle out for good).
  _commandCloseInFlight = true;
  const sendProgress = (stage, step, pct, message, meta = {}) => {
    if (isStreaming) {
      try {
        res.write(JSON.stringify({ stage, step, pct, message, ...meta }) + "\n");
      } catch (_) {}
    }
  };

  try {
    if (isStreaming) {
      res.writeHead(200, {
        "Content-Type": "application/x-ndjson",
        "Cache-Control": "no-cache, no-transform",
        "Connection": "keep-alive",
      });
    }
    sendProgress("initiating", 0, 15, "Contacting bot engine & verifying position…");

    const tracked = getTrackedPosition(positionAddress);
    if (tracked && tracked.closed) {
      const err = "Position is already closed in the bot";
      if (isStreaming) {
        res.write(JSON.stringify({ stage: "error", error: err, status: 404 }) + "\n");
        return res.end();
      }
      return commandJson(res, 404, {
        success: false,
        error: err,
      });
    }

    // Make inbound Telegram commands queue (index.js telegramHandler gate) instead
    // of interleaving with the close. Released below without touching another holder's `busy`
    // (a Telegram agent or REPL command still running keeps it set).
    const releaseBusy = _busyFlag.take("dashboard_close");
    let result;
    try {
      sendProgress("withdrawing", 1, 35, "Withdrawing liquidity & claiming fees on Solana…");
      result = await executeTool("close_position", {
        position_address: positionAddress,
        reason: typeof body.reason === "string" && body.reason.trim() ? body.reason.trim() : "manual close (dashboard)",
        skip_swap: body.skip_swap === true,
        onProgress: (stage, msg, meta = {}) => {
          if (stage === "withdrawing") sendProgress("withdrawing", 1, 35, msg, meta);
          else if (stage === "confirming") sendProgress("confirming", 1, 50, msg, meta);
          else if (stage === "pnl_settling") sendProgress("pnl_settling", body.skip_swap ? 2 : 2, 65, msg, meta);
          else if (stage === "swapping") sendProgress("swapping", 2, 75, msg, meta);
          else if (stage === "cleaning_ata") sendProgress("cleaning_ata", 3, 90, msg, meta);
        },
      }, { operatorOverride: true });
    } finally {
      releaseBusy();
    }

    if (result?.blocked === true) {
      const err = result.reason || "Close blocked by the bot";
      if (isStreaming) {
        res.write(JSON.stringify({ stage: "error", error: err, status: 409 }) + "\n");
        return res.end();
      }
      return commandJson(res, 409, { success: false, error: err });
    }
    if (result?.dry_run === true) {
      // DRY_RUN returns no `success` field — treat it as success.
      const payload = { success: true, dry_run: true, message: result.message || "DRY RUN — no transaction sent", position: positionAddress };
      if (isStreaming) {
        res.write(JSON.stringify({ stage: "completed", step: body.skip_swap ? 2 : 3, pct: 100, result: payload }) + "\n");
        return res.end();
      }
      return commandJson(res, 200, payload);
    }
    if (result?.success === true) {
      const payload = {
        success: true,
        position: positionAddress,
        pool_name: result.pool_name ?? null,
        pnl_usd: result.pnl_usd ?? null,
        // pnl_usd carries SOL under solMode — the dashboard printed it with a "$"
        // (Aiden-SOL 2026-10-04: "+$0.09" for +◎0.0905 / $10.96). Explicit units:
        pnl_sol: result.pnl_sol ?? null,
        pnl_usd_true: result.pnl_usd_true ?? null,
        pnl_unit: config.management.solMode ? "sol" : "usd",
        pnl_pct: result.pnl_pct ?? null,
        close_txs: result.close_txs ?? result.txs ?? [],
        claim_txs: result.claim_txs ?? [],
        auto_swapped: result.auto_swapped === true,
        base_mint: result.base_mint ?? null,
      };
      if (isStreaming) {
        res.write(JSON.stringify({ stage: "completed", step: body.skip_swap ? 2 : 3, pct: 100, result: payload }) + "\n");
        return res.end();
      }
      return commandJson(res, 200, payload);
    }
    const err = result?.error || result?.reason || "Close failed";
    if (isStreaming) {
      res.write(JSON.stringify({ stage: "error", error: err, status: 500, result }) + "\n");
      return res.end();
    }
    return commandJson(res, 500, { success: false, error: err, result });
  } catch (err) {
    log("command_error", `close ${positionAddress}: ${err.message}`);
    if (isStreaming) {
      res.write(JSON.stringify({ stage: "error", error: err.message, status: 500 }) + "\n");
      return res.end();
    }
    return commandJson(res, 500, { success: false, error: err.message });
  } finally {
    _commandCloseInFlight = false;
  }
}

async function handleCommandSetHold(req, res) {
  if (!COMMAND_TOKEN) {
    return commandJson(res, 503, { success: false, error: "Command authentication is not configured" });
  }
  if (!commandTokenMatches(req.headers["x-meridian-token"], COMMAND_TOKEN)) {
    return commandJson(res, 401, { success: false, error: "Unauthorized" });
  }

  let body;
  try {
    body = JSON.parse((await readCommandBody(req)) || "{}");
  } catch {
    return commandJson(res, 400, { success: false, error: "Invalid JSON body" });
  }

  const positionAddress = typeof body.position === "string" ? body.position.trim() : "";
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(positionAddress)) {
    return commandJson(res, 400, { success: false, error: "Missing or malformed `position` (base58 address expected)" });
  }
  if (typeof body.hold !== "boolean") {
    return commandJson(res, 400, { success: false, error: "`hold` must be a boolean" });
  }
  if (_commandCloseInFlight) {
    return commandJson(res, 409, { success: false, error: "A close is already in progress for the bot" });
  }

  try {
    const { positions } = await getMyPositions({ force: true });
    const open = (positions || []).find((p) => p.position === positionAddress);
    if (!open) {
      return commandJson(res, 404, { success: false, error: "Position is not open in the bot" });
    }

    const reason = body.hold ? "dashboard operator hold" : null;
    const ok = setPositionHold(positionAddress, body.hold, reason);
    if (!ok) return commandJson(res, 404, { success: false, error: "Position is not tracked locally" });

    return commandJson(res, 200, {
      success: true,
      position: positionAddress,
      pair: open.pair ?? null,
      hold_mode: body.hold,
    });
  } catch (err) {
    log("command_error", `hold ${positionAddress}: ${err.message}`);
    return commandJson(res, 500, { success: false, error: err.message });
  }
}

// Ends a position's profit grace early (dashboard "Grace Nm" badge). No transaction is
// sent: it only lets the profit-taking rules look at the position again.
async function handleCommandReleaseGrace(req, res) {
  if (!COMMAND_TOKEN) {
    return commandJson(res, 503, { success: false, error: "Command authentication is not configured" });
  }
  if (!commandTokenMatches(req.headers["x-meridian-token"], COMMAND_TOKEN)) {
    return commandJson(res, 401, { success: false, error: "Unauthorized" });
  }

  let body;
  try {
    body = JSON.parse((await readCommandBody(req)) || "{}");
  } catch {
    return commandJson(res, 400, { success: false, error: "Invalid JSON body" });
  }

  const positionAddress = typeof body.position === "string" ? body.position.trim() : "";
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(positionAddress)) {
    return commandJson(res, 400, { success: false, error: "Missing or malformed `position` (base58 address expected)" });
  }

  try {
    const tracked = getTrackedPosition(positionAddress);
    if (!tracked || tracked.closed) {
      return commandJson(res, 404, { success: false, error: "Position is not open in the bot" });
    }
    const result = releasePositionProfitGrace(positionAddress, config.management);
    if (!result.ok) return commandJson(res, 404, { success: false, error: "Position is not tracked locally" });
    if (!result.was_active) {
      return commandJson(res, 409, { success: false, error: "Position is not in a profit grace window" });
    }
    return commandJson(res, 200, {
      success: true,
      position: positionAddress,
      pair: tracked.pool_name ?? null,
      released_minutes: Math.ceil(result.remaining_min),
    });
  } catch (err) {
    log("command_error", `release-grace ${positionAddress}: ${err.message}`);
    return commandJson(res, 500, { success: false, error: err.message });
  }
}

// Per-position opt-out from the thin-pool hold limit (dashboard card switch). No transaction
// is sent; the TVL exit is not affected. Cleared by the bot on hold release and on close.
async function handleCommandSetThinLimitExempt(req, res) {
  if (!COMMAND_TOKEN) {
    return commandJson(res, 503, { success: false, error: "Command authentication is not configured" });
  }
  if (!commandTokenMatches(req.headers["x-meridian-token"], COMMAND_TOKEN)) {
    return commandJson(res, 401, { success: false, error: "Unauthorized" });
  }

  let body;
  try {
    body = JSON.parse((await readCommandBody(req)) || "{}");
  } catch {
    return commandJson(res, 400, { success: false, error: "Invalid JSON body" });
  }
  const input = parseThinLimitExemptBody(body);
  if (!input.ok) return commandJson(res, 400, { success: false, error: input.error });

  try {
    const tracked = getTrackedPosition(input.position);
    const refusal = thinLimitExemptRefusal(tracked, config.management);
    if (refusal) return commandJson(res, refusal.status, { success: false, error: refusal.error });
    if (!setHoldThinLimitExempt(input.position, input.exempt)) {
      return commandJson(res, 404, { success: false, error: "Position is not tracked locally" });
    }
    return commandJson(res, 200, {
      success: true,
      position: input.position,
      pair: tracked.pool_name ?? null,
      exempt: input.exempt,
    });
  } catch (err) {
    log("command_error", `set-thin-limit-exempt ${input.position}: ${err.message}`);
    return commandJson(res, 500, { success: false, error: err.message });
  }
}

// Operator-armed flow guard on one position (flow-guard.js). Body { position, arm: true, params? }
// or { position, arm: false }. Arming takes one reference reading (Jupiter asset + active bin),
// best effort; no transaction is sent. Cleared by the bot on close.
async function handleCommandSetFlowGuard(req, res) {
  if (!COMMAND_TOKEN) {
    return commandJson(res, 503, { success: false, error: "Command authentication is not configured" });
  }
  if (!commandTokenMatches(req.headers["x-meridian-token"], COMMAND_TOKEN)) {
    return commandJson(res, 401, { success: false, error: "Unauthorized" });
  }
  let body;
  try {
    body = JSON.parse((await readCommandBody(req)) || "{}");
  } catch {
    return commandJson(res, 400, { success: false, error: "Invalid JSON body" });
  }
  // The kill-switch form { mode: "armed" | "off" } (operator only; never update_config).
  if (body && typeof body === "object" && !Array.isArray(body) && Object.prototype.hasOwnProperty.call(body, "mode")) {
    const m = parseFlowGuardModeBody(body);
    if (!m.ok) return commandJson(res, 400, { success: false, error: m.error });
    const applied = applyFlowGuardMode(m.mode);
    if (!applied.inMemory) return commandJson(res, 500, { success: false, error: `not applied: ${applied.error?.message || "write failed"}` });
    return commandJson(res, 200, { success: true, mode: m.mode, persisted: applied.persisted, ...(applied.persisted ? {} : { warning: `in memory only (latched): ${applied.error?.message}` }) });
  }
  const input = parseFlowGuardBody(body);
  if (!input.ok) return commandJson(res, 400, { success: false, error: input.error });
  try {
    const tracked = getTrackedPosition(input.position);
    const refusal = flowGuardRefusal(tracked, { disarming: !input.arm });
    if (refusal) return commandJson(res, refusal.status, { success: false, error: refusal.error });
    let ref = {};
    if (input.arm) {
      // The reference: the active bin MUST be read (≤ 3 s; it seeds the guard's on-chain price
      // ring), the Jupiter asset is display only (it can never serve as a cycle reading: a cycle
      // reading must carry a newer `updatedAt`).
      const mint = flowGuardMintOf(tracked);
      const [asset, bin] = await Promise.all([
        getTokenFlowAsset(mint).catch(() => null),
        getPoolActiveBinFresh(tracked.pool, { timeoutMs: 3_000 }).catch(() => null),
      ]);
      if (!bin?.ok) return commandJson(res, 503, { success: false, error: `Could not read the pool's active bin for the reference (${bin?.reason || "no answer"}) — not armed; retry` });
      const solUsd = getSolPriceUsd();
      ref = {
        at: bin.at || new Date().toISOString(),
        liquidity_usd: asset?.ok ? asset.liquidity_usd : null,
        holders: asset?.ok ? asset.holders : null,
        price_usd: asset?.ok ? asset.price_usd : null,
        price_sol: asset?.ok && asset.price_usd != null && solUsd > 0 ? asset.price_usd / solUsd : null,
        updated_at: asset?.ok ? asset.updated_at : null,
        active_bin: bin.active_bin,
        bin_step: bin.bin_step,
      };
    }
    const result = setFlowGuard(input.position, input.arm ? { params: input.params, ref } : null);
    if (!result.ok) return commandJson(res, result.status || 400, { success: false, error: result.error });
    return commandJson(res, 200, {
      success: true,
      position: input.position,
      pair: tracked.pool_name ?? null,
      flow_guard: flowGuardSummary(result.flow_guard) ? { ...flowGuardSummary(result.flow_guard), ref: result.flow_guard.ref } : null,
      ...(input.arm ? { facts: FLOW_GUARD_ARMING_FACTS } : {}),
    });
  } catch (err) {
    log("command_error", `set-flow-guard ${input.position}: ${err.message}`);
    return commandJson(res, 500, { success: false, error: err.message });
  }
}

// Per-position hands-off on a HELD position (hands-off.js): until the given time no rule overrides
// the hold and its auto-claim is skipped. No transaction is sent. Body { position, until | hours }
// (until: ISO or null; hours: number, 0 = clear). Cleared by the bot on hold release and on close.
async function handleCommandSetHandsOff(req, res) {
  if (!COMMAND_TOKEN) {
    return commandJson(res, 503, { success: false, error: "Command authentication is not configured" });
  }
  if (!commandTokenMatches(req.headers["x-meridian-token"], COMMAND_TOKEN)) {
    return commandJson(res, 401, { success: false, error: "Unauthorized" });
  }

  let body;
  try {
    body = JSON.parse((await readCommandBody(req)) || "{}");
  } catch {
    return commandJson(res, 400, { success: false, error: "Invalid JSON body" });
  }
  const input = parseHandsOffBody(body);
  if (!input.ok) return commandJson(res, 400, { success: false, error: input.error });

  try {
    const tracked = getTrackedPosition(input.position);
    const refusal = handsOffRefusal(tracked, { clearing: input.untilMs == null });
    if (refusal) return commandJson(res, refusal.status, { success: false, error: refusal.error });
    const result = setPositionHandsOff(input.position, input.untilMs == null ? null : new Date(input.untilMs).toISOString());
    if (!result.ok) return commandJson(res, result.status || 400, { success: false, error: result.error });
    return commandJson(res, 200, {
      success: true,
      position: input.position,
      pair: tracked.pool_name ?? null,
      hands_off_until: result.hands_off_until,
    });
  } catch (err) {
    log("command_error", `set-hands-off ${input.position}: ${err.message}`);
    return commandJson(res, 500, { success: false, error: err.message });
  }
}

// Operator-only: cancel / withdraw one of the wallet's Meteora limit orders. Shares the
// command slot with the position close so the two can never interleave (the slot also
// keeps a management or screening cycle from starting meanwhile). Used by the dashboard
// endpoint and the Telegram /orders menu; there is no LLM tool for it.
async function runLimitOrderClose({ pool, order, source, onProgress = null }) {
  if (_commandCloseInFlight) {
    return { success: false, code: "busy", error: "A close is already in progress for the bot" };
  }
  _commandCloseInFlight = true;
  try {
    log("command", `[LIMIT_ORDER_CLOSE] requested via ${source}: order ${order} pool ${pool}`);
    return await walletOps.run(
      { kind: "limit_order", label: "limit-order close", keys: [CAPITAL], maxWaitMs: 30_000, refuse: (why) => ({ success: false, code: "busy", error: `${why}; try again in a minute` }) },
      () => closeLimitOrder({ pool_address: pool, order_address: order, onProgress }),
    );
  } finally {
    _commandCloseInFlight = false;
  }
}

async function handleCommandCloseLimitOrder(req, res) {
  if (!COMMAND_TOKEN) {
    return commandJson(res, 503, { success: false, error: "Command authentication is not configured" });
  }
  if (!commandTokenMatches(req.headers["x-meridian-token"], COMMAND_TOKEN)) {
    return commandJson(res, 401, { success: false, error: "Unauthorized" });
  }

  let body;
  try {
    body = JSON.parse((await readCommandBody(req)) || "{}");
  } catch {
    return commandJson(res, 400, { success: false, error: "Invalid JSON body" });
  }
  const input = parseCloseLimitOrderBody(body);
  if (!input.ok) return commandJson(res, 400, { success: false, error: input.error });

  try {
    const result = await runLimitOrderClose({ pool: input.pool, order: input.order, source: "dashboard" });
    const status = httpStatusForCloseResult(result);
    if (!result.success) {
      log("command_error", `close-limit-order ${input.order}: ${result.error}`);
      return commandJson(res, status, { success: false, error: result.error, code: result.code, ...(result.txs?.length ? { txs: result.txs } : {}) });
    }
    if (!result.dry_run && !result.already_closed) {
      sendHTML(renderOrderCloseResult(result, { source: "dashboard" })).catch(() => {});
    }
    return commandJson(res, 200, result);
  } catch (err) {
    log("command_error", `close-limit-order ${input.order}: ${err.message}`);
    return commandJson(res, 500, { success: false, error: err.message });
  }
}

// GET /command/settings (2026-11-30, dashboard Settings page, read-only): the Telegram /settings
// table — label, explanation, accepted input and current value of every menu item — built by
// settings-command.js from the menu's own functions. Token auth as the other endpoints. Writes
// nothing (the write endpoint is POST /command/settings below).
export async function handleCommandSettings(req, res) {
  if (!COMMAND_TOKEN) {
    return commandJson(res, 503, { success: false, error: "Command authentication is not configured" });
  }
  if (!commandTokenMatches(req.headers["x-meridian-token"], COMMAND_TOKEN)) {
    return commandJson(res, 401, { success: false, error: "Unauthorized" });
  }
  return commandJson(res, 200, { success: true, ...buildSettingsDoc(config, { draining: isDraining() }) });
}

// POST /command/settings (2026-11-30, dashboard Settings page step 4; operator decisions D4, D9):
// ONE change from the dashboard, through the SAME path as Telegram /settings —
// parseSettingsChange (settings-command.js: offered key, expect-conflict check, the menu's own
// parser) → a backup of user-config.json (config-backups/, newest 50) → update_config (its
// validators, persistence and cron restart) — then a Telegram line. Token auth as the other
// endpoints. Refused while the bot is shutting down (not while a cycle runs, as in Telegram);
// one change at a time. Sends no transaction.
let _settingsChangeInFlight = false;
// Keys whose last change runs in memory but could not be saved: key → { mem, file, saves } as they
// were then. While all still hold (nobody saved the key since), the same value sent again is written
// (not "unchanged") and the difference from the file is not taken for somebody else's edit.
const _settingsUnsaved = new Map();
// Min / max bins limit each other: raising the minimum also raises the maximum in memory, and
// config.js does the same at load, while the file keeps what was sent. Memory and file then differ
// without any edit, so these two are not compared with the file.
const SETTINGS_FILE_MAY_DIFFER = new Set(["minBinsBelow", "maxBinsBelow"]);
const SETTINGS_INTERVAL_KEYS = new Set(["managementIntervalMin", "screeningIntervalMin"]);
export async function handleCommandSettingsChange(req, res) {
  if (!COMMAND_TOKEN) {
    return commandJson(res, 503, { success: false, error: "Command authentication is not configured" });
  }
  if (!commandTokenMatches(req.headers["x-meridian-token"], COMMAND_TOKEN)) {
    return commandJson(res, 401, { success: false, error: "Unauthorized" });
  }
  let body;
  try {
    body = JSON.parse((await readCommandBody(req)) || "{}");
  } catch {
    return commandJson(res, 400, { success: false, error: "Invalid JSON body" });
  }
  if (isDraining()) return commandJson(res, 503, { success: false, error: "The bot is restarting — nothing changed; try again in a minute" });
  if (_settingsChangeInFlight) return commandJson(res, 409, { success: false, error: "Another settings change is being applied — nothing changed; try again" });
  _settingsChangeInFlight = true;
  try {
    const p = parseSettingsChange(body, config);
    if (!p.ok) {
      const { ok, status, ...rest } = p;
      return commandJson(res, status, { success: false, ...rest });
    }
    const readFileText = () => { try { return fs.readFileSync(dataPath("user-config.json"), "utf8"); } catch { return null; } };
    const fileBefore = readFileText();
    const held = servedValueForEntry(p.entry, storedSettingValue(p.key, config)) ?? null; // the running bot's stored value
    const inFile = fileSettingValue(p.entry, p.key, fileBefore);
    const un = _settingsUnsaved.get(p.key);
    const unsaved = !!un && un.mem === held && un.file === inFile && un.saves === configKeySaves.get(p.key);
    // The file was edited (by hand, cli.js) after the bot read it: never overwrite that silently.
    if (!unsaved && inFile !== undefined && inFile !== held && !SETTINGS_FILE_MAY_DIFFER.has(p.key)) {
      return commandJson(res, 409, { success: false, label: p.entry.label, error: `${p.entry.label} not changed: user-config.json holds ${JSON.stringify(inFile)} but the running bot uses ${JSON.stringify(held)} (the file was edited, or an earlier save failed). Set it in Telegram /settings; or, if the file is right, restart the bot to load it` });
    }
    if (unsaved) { if (inFile !== undefined) p.from = inFile; } // what the file moves from
    else if (p.unchanged && (inFile === undefined || inFile === held)) { // (bins: the file may still need it)
      return commandJson(res, 200, { success: true, unchanged: true, key: p.key, from: p.from, to: p.from });
    }
    let backup;
    try {
      backup = backupUserConfig(dataPath("user-config.json"), dataPath("config-backups"));
    } catch (err) {
      log("command_error", `settings change ${p.key}: backup failed (${err.code || err.message}) — nothing changed`);
      return commandJson(res, 500, { success: false, error: "The config backup could not be written — nothing changed" });
    }
    // A fixed reason: it becomes a [SELF-TUNED] lesson (model prompts; the hive when enabled),
    // so the operator's name stays out of it — it goes only to the local log and Telegram.
    // What update_config did, judged afterwards (it applies to the live config, then writes the
    // file, then the lesson / cron restart — an error can come after either step).
    const snap = () => JSON.stringify([storedSettingValue(p.key, config), settingValue(p.key, config)]);
    const memBefore = snap();
    const result = await executeTool("update_config", { changes: { [p.key]: p.value }, reason: "dashboard settings page" });
    const nowRaw = servedValueForEntry(p.entry, settingValue(p.key, config));
    const to = nowRaw === undefined ? null : nowRaw;
    if (!result?.success) {
      const applied = snap() !== memBefore || p.value === held; // (a value the bot already ran with, sent to be saved)
      if (applied) {
        const saved = readFileText() !== fileBefore; // the file is rewritten (with a new _lastAgentTune) on every applied save
        if (saved) _settingsUnsaved.delete(p.key);
        else _settingsUnsaved.set(p.key, { mem: servedValueForEntry(p.entry, storedSettingValue(p.key, config)) ?? null, file: inFile, saves: configKeySaves.get(p.key) });
        const outcome = saved ? "applied_saved_followup_failed" : "applied_not_saved";
        const what = saved
          ? `is now ${JSON.stringify(to)} and saved, but a follow-up step failed (${result?.error || "update_config error"})`
          : `is now ${JSON.stringify(to)} in the running bot, but saving it failed (${result?.error || "update_config error"}); it may not survive a restart`;
        log("command_error", `settings change ${p.key}: ${outcome} (${result?.error || "no detail"}) — now ${JSON.stringify(to)} (dashboard: ${p.actor})`);
        sendHTML(`⚠️ <b>${escapeHTML(p.entry.label)}</b> (<code>${escapeHTML(p.key)}</code>): ${escapeHTML(fmtValueWithUnit(p.key, p.from))} → <b>${escapeHTML(fmtValueWithUnit(p.key, to))}</b> from the dashboard (${escapeHTML(p.actor)}) ${saved ? "is applied and saved, but a follow-up step failed" : "is running, but saving it failed — it may not survive a restart"}. Check the bot log.`).catch(() => {});
        return commandJson(res, 500, { success: false, outcome, key: p.key, from: p.from, to, error: `${p.entry.label} ${what}`, update_config: result ?? null });
      }
      const detail = result?.error ? `update_config refused it (${result.error})` : `update_config refused ${p.key} = ${JSON.stringify(p.value)}`;
      log("command", `settings change ${p.key} refused by update_config (dashboard: ${p.actor})`);
      return commandJson(res, 400, { success: false, error: `${p.entry.label} not changed: ${detail}`, accepts: p.entry.accepts, update_config: result ?? null });
    }
    _settingsUnsaved.delete(p.key);
    // The timers are replaced only when cronStarted is set (Telegram /resume); at a PM2 start it is not.
    const cronRestarted = SETTINGS_INTERVAL_KEYS.has(p.key) && cronStarted;
    const later = SETTINGS_INTERVAL_KEYS.has(p.key) && !cronRestarted ? ". Saved, not in use yet: it applies after a bot restart or /resume. After /resume, intervals the model sets also apply at once" : "";
    log("command", `settings change ${p.key}: ${JSON.stringify(p.from)} → ${JSON.stringify(to)} (dashboard: ${p.actor})${backup ? "" : " (no user-config.json to back up)"}`);
    sendHTML(`⚙️ <b>${escapeHTML(p.entry.label)}</b> (<code>${escapeHTML(p.key)}</code>): ${escapeHTML(fmtValueWithUnit(p.key, p.from))} → <b>${escapeHTML(fmtValueWithUnit(p.key, to))}</b> — changed on the dashboard by ${escapeHTML(p.actor)}${later}`).catch(() => {});
    return commandJson(res, 200, {
      success: true, key: p.key, from: p.from, to,
      stored: servedValueForEntry(p.entry, storedSettingValue(p.key, config)) ?? null, // what the next `expect` must be
      cron_restarted: cronRestarted,
      backup: !backup ? "none (no user-config.json yet)" : backup.reused ? "kept (identical to the newest backup)" : "written",
      update_config: result,
    });
  } finally {
    _settingsChangeInFlight = false;
  }
}

/** GET = status; POST { mode } or { reset_tripwire: true } (operator only; never update_config). */
async function handleCommandAgent(req, res) {
  if (!COMMAND_TOKEN) {
    return commandJson(res, 503, { success: false, error: "Command authentication is not configured" });
  }
  if (!commandTokenMatches(req.headers["x-meridian-token"], COMMAND_TOKEN)) {
    return commandJson(res, 401, { success: false, error: "Unauthorized" });
  }
  if (req.method === "GET") return commandJson(res, 200, { success: true, ...agentStatus() });
  let body;
  try { body = JSON.parse((await readCommandBody(req)) || "{}"); } catch { return commandJson(res, 400, { success: false, error: "Invalid JSON body" }); }
  const input = parseAgentBody(body);
  if (!input.ok) return commandJson(res, 400, { success: false, error: input.error });
  if (input.resetTripwire) { _closeRunner.resetTripwire(); log("position_agent", "[AGENT] operator reset the stop-deferral tripwire"); return commandJson(res, 200, { success: true, ...agentStatus() }); }
  const r = setAgentMode(input.mode);
  if (r.ok) sendHTML(`🧠 <b>Position agent: ${input.mode}</b> (set from the dashboard)`).catch(() => {});
  return commandJson(res, r.ok ? 200 : 409, r.ok ? { success: true, ...(r.warning ? { warning: r.warning } : {}), ...agentStatus() } : { success: false, error: r.error });
}

// The command server's request handler (exported for tests; startCommandServer binds it).
export async function handleCommandRequest(req, res) {
  const url = req.url?.split("?")[0];
  try {
    if (req.method === "GET" && url === "/command/health") {
      return commandJson(res, 200, {
        ok: true,
        dry_run: process.env.DRY_RUN === "true",
        busy: engineBusy(),
        // D2: true while a real wallet operation runs (a counted close / deploy / swap / claim /
        // rebalance from any caller, a skim send, a limit-order close, the dust sweeper, a held
        // close slot). An engine cycle alone is in `busy` (and the in_flight kinds); the dashboard
        // refuses to restart the bot while `busy` OR `tx_in_flight` is true.
        tx_in_flight: walletOpInFlight(),
        in_flight: inFlightKinds(),
        auth_configured: !!COMMAND_TOKEN,
      });
    }
    if (req.method === "GET" && url === "/command/settings") {
      return await handleCommandSettings(req, res);
    }
    if (req.method === "POST" && url === "/command/settings") {
      log("command", "POST /command/settings");
      return await handleCommandSettingsChange(req, res);
    }
    if (req.method === "POST" && url === "/command/close") {
      log("command", "POST /command/close");
      return await handleCommandClose(req, res);
    }
    if (req.method === "POST" && url === "/command/set-hold") {
      log("command", "POST /command/set-hold");
      return await handleCommandSetHold(req, res);
    }
    if (req.method === "POST" && url === "/command/release-grace") {
      log("command", "POST /command/release-grace");
      return await handleCommandReleaseGrace(req, res);
    }
    if (req.method === "POST" && url === "/command/set-hands-off") {
      log("command", "POST /command/set-hands-off");
      return await handleCommandSetHandsOff(req, res);
    }
    if (url === "/command/agent" && (req.method === "POST" || req.method === "GET")) {
      if (req.method === "POST") log("command", "POST /command/agent");
      return await handleCommandAgent(req, res);
    }
    if (req.method === "POST" && url === "/command/set-flow-guard") {
      log("command", "POST /command/set-flow-guard");
      return await handleCommandSetFlowGuard(req, res);
    }
    if (req.method === "POST" && url === "/command/set-thin-limit-exempt") {
      log("command", "POST /command/set-thin-limit-exempt");
      return await handleCommandSetThinLimitExempt(req, res);
    }
    if (req.method === "POST" && url === "/command/close-limit-order") {
      log("command", "POST /command/close-limit-order");
      return await handleCommandCloseLimitOrder(req, res);
    }
    return commandJson(res, 404, { success: false, error: "Not found" });
  } catch (err) {
    log("command_error", `${req.method} ${url}: ${err.message}`);
    return commandJson(res, 500, { success: false, error: err.message });
  }
}

function startCommandServer() {
  if (_commandServer) return;
  _commandServer = http.createServer(handleCommandRequest);
  // PM2's kill_timeout can still abort an in-flight close mid-transaction on a
  // `pm2 restart` — a pre-existing risk for every close path, unchanged here.
  _commandServer.on("error", (err) => {
    log("command_error", `Command server error: ${err.message}`);
    if (err.code === "EADDRINUSE") _commandServer = null;
  });
  _commandServer.listen(COMMAND_PORT, COMMAND_HOST, () => {
    log("startup", `Command server on http://${COMMAND_HOST}:${COMMAND_PORT}`);
  });
}

function setLatestCandidates(candidates = []) {
  _latestCandidates = Array.isArray(candidates) ? candidates : [];
  _latestCandidatesAt = new Date().toISOString();
}

function getLatestCandidatesMeta() {
  return {
    candidates: _latestCandidates,
    count: _latestCandidates.length,
    updatedAt: _latestCandidatesAt,
  };
}

function formatCandidatesList(candidates, { title = "Screened Candidates", timestamp = null } = {}) {
  if (!candidates || candidates.length === 0) return "ℹ️ <i>No cached candidates yet. Run <code>/screen</code> first.</i>";
  const lines = candidates.map((pool, i) => {
    const feeTvl = pool.fee_active_tvl_ratio ?? pool.fee_tvl_ratio ?? "?";
    const vol = pool.volume_window ?? pool.volume_24h ?? "?";
    const active = pool.active_pct != null ? ` · In-range: <code>${pool.active_pct}%</code>` : "";
    const source = pool.organic_score != null ? ` · Organic: <code>${pool.organic_score}</code>` : "";
    const criBadge = pool.cri?.cri != null ? ` · ${formatClusterRisk(pool.cri)}` : "";
    const smartFlow = pool._intelScore?.breakdown?.smart_flow_ratio != null
      ? ` · Flow: <code>${pool._intelScore.breakdown.smart_flow_ratio > 0 ? "+" : ""}${pool._intelScore.breakdown.smart_flow_ratio}</code>`
      : "";
    const poolLink = pool.pool ? `<a href="${meteoraPool(pool.pool)}">${escapeHTML(pool.name)}</a>` : escapeHTML(pool.name);
    return `<b>${i + 1}. ${poolLink}${isProPosition(pool) ? " PRO" : ""}</b>\n   • Fee/aTVL: <code>${feeTvl}%</code> · Vol: <code>$${vol}</code>${active}${source}${criBadge}${smartFlow}`;
  });
  const at = timestamp ? fmtWib(timestamp, "time_s") : null;
  const timeStr = at ? ` · <i>${at}</i>` : "";
  return `🔍 <b>${title} (${candidates.length})</b>${timeStr}\n\n${lines.join("\n")}\n\n<i>Use <code>/deploy &lt;n&gt;</code> to deploy</i>`;
}

function describeLatestCandidates(limit = 5) {
  if (!_latestCandidates.length) return "ℹ️ <i>No cached candidates yet. Run <code>/screen</code> first.</i>";
  return formatCandidatesList(_latestCandidates.slice(0, limit), {
    title: "Screened Candidates",
    timestamp: _latestCandidatesAt,
  });
}

function formatWalletStatus(wallet, positions) {
  const deployAmount = computeDeployAmount(wallet.sol);
  const hive = isHiveMindEnabled() ? "on" : "off";
  const aum = wallet.aum || {
    idle_sol: wallet.sol || 0,
    idle_usd: wallet.sol_usd || 0,
    deployed_sol: 0,
    deployed_usd: 0,
    unclaimed_sol: 0,
    unclaimed_usd: 0,
    rent_sol: 0,
    rent_usd: 0,
    total_sol: wallet.sol || 0,
    total_usd: wallet.sol_usd || 0,
  };

  const baseline = getBaselineState();
  const totalDeposited = baseline.total_deposited || 0;
  const totalWithdrawn = baseline.total_withdrawn || 0;
  let roiHtml = "";
  if (totalDeposited > 0) {
    // Withdrawn capital is added back so a user withdrawal doesn't read as a loss.
    const netProfitSol = aum.total_sol + totalWithdrawn - totalDeposited;
    const netProfitPct = (netProfitSol / totalDeposited) * 100;
    const sign = netProfitSol >= 0 ? "+" : "";
    roiHtml = `\n• <b>Net Profit/ROI:</b> <code>${sign}${netProfitSol.toFixed(4)} SOL</code> (${sign}${netProfitPct.toFixed(2)}%)`;
    if (totalWithdrawn > 0) {
      roiHtml += `\n• <b>Withdrawn:</b> <code>${totalWithdrawn.toFixed(4)} SOL</code>`;
    }
  }

  const unclaimedSol = aum.unclaimed_sol || 0;
  const unclaimedUsd = aum.unclaimed_usd || 0;
  const rentSol = aum.rent_sol || 0;
  const rentUsd = aum.rent_usd || 0;
  const recoverableRentSol = aum.recoverable_rent_sol || 0;
  const recoverableRentUsd = aum.recoverable_rent_usd || 0;
  const heldTokensSol = aum.tokens_sol || 0;
  const heldTokensUsd = aum.tokens_usd || 0;

  let feeHtml = "";
  if (unclaimedSol > 0) {
    feeHtml = `\n• <b>Unclaimed Fees:</b> <code>${unclaimedSol.toFixed(4)} SOL</code> ($${unclaimedUsd.toFixed(2)})`;
  }
  let rentHtml = "";
  if (rentSol > 0) {
    rentHtml = `\n• <b>Locked Rent:</b> <code>${rentSol.toFixed(4)} SOL</code> ($${rentUsd.toFixed(2)})`;
  }
  let recoverableRentHtml = "";
  if (recoverableRentSol > 0) {
    recoverableRentHtml = `\n• <b>Recoverable ATA Rent:</b> <code>${recoverableRentSol.toFixed(4)} SOL</code> ($${recoverableRentUsd.toFixed(2)})`;
  }
  let heldTokensHtml = "";
  if (heldTokensSol > 0 || heldTokensUsd > 0) {
    heldTokensHtml = `\n• <b>Held Tokens:</b> <code>${heldTokensSol.toFixed(4)} SOL</code> ($${heldTokensUsd.toFixed(2)})`;
  }

  const volStatus = getSolVolatilityStatus();

  return [
    `💼 <b>Meridian Portfolio Status</b>`,
    ``,
    `• <b>Wallet (Idle):</b> <code>${aum.idle_sol.toFixed(4)} SOL</code> ($${aum.idle_usd.toFixed(2)})`,
    `• <b>Deployed (LP):</b> <code>${aum.deployed_sol.toFixed(4)} SOL</code> ($${aum.deployed_usd.toFixed(2)})${feeHtml}${rentHtml}${recoverableRentHtml}${heldTokensHtml}`,
    `• <b>Total AUM:</b> <code>${aum.total_sol.toFixed(4)} SOL</code> ($${aum.total_usd.toFixed(2)})${roiHtml}`,
    `• <b>SOL Price:</b> <code>$${wallet.sol_price}</code>`,
    ``,
    `⚡️ <b>Execution & Rules</b>`,
    `• <b>Open Positions:</b> <code>${positions.total_positions}/${config.risk.maxPositions}</code>`,
    `• <b>Next Deploy:</b> <code>${deployAmount} SOL</code>`,
    `• <b>Dry Run:</b> <code>${process.env.DRY_RUN === "true" ? "yes" : "no"}</code>`,
    `• <b>HiveMind:</b> <code>${hive}</code>`,
    ``,
    `📈 <b>Market Context</b>`,
    `<code>${escapeHTML(volStatus)}</code>`,
  ].join("\n");
}

function formatConfigSnapshot() {
  return [
    "⚙️ <b>Meridian Runtime Configuration</b>",
    "",
    "🎯 <b>Strategy &amp; Sizing</b>",
    `• <b>Strategy:</b> <code>${escapeHTML(config.strategy.strategy)}</code> (bins: <code>-${config.strategy.minBinsBelow}..+${config.strategy.maxBinsBelow}</code>)`,
    `• <b>Deploy Size:</b> <code>${config.management.deployAmountSol} SOL</code> · <b>Gas Reserve:</b> <code>${config.management.gasReserve} SOL</code>`,
    `• <b>Max Positions:</b> <code>${config.risk.maxPositions}</code> (exclude HOLD: <code>${config.risk.maxPositionsExcludeHold ? "yes" : "no"}</code>)`,
    "",
    "🛡️ <b>Risk &amp; Exits</b>",
    `• <b>Stop Loss:</b> <code>${config.management.stopLossPct}%</code> · <b>Take Profit:</b> <code>${config.management.takeProfitPct}%</code>`,
    `• <b>Trailing TP:</b> <code>${config.management.trailingTakeProfit ? "active" : "off"}</code> (trigger <code>+${config.management.trailingTriggerPct}%</code>, drop <code>-${config.management.trailingDropPct}pp</code>)`,
    `• <b>OOR Timeout:</b> <code>${config.management.outOfRangeWaitMinutes}m</code> (cooldown <code>${config.management.oorCooldownTriggerCount}x / ${config.management.oorCooldownHours}h</code>)`,
    `• <b>Yield Floor:</b> <code>${config.management.minFeePerTvl24h}%/24h</code> (after <code>${config.management.minAgeBeforeYieldCheck}m</code>)`,
    "",
    "🔄 <b>Rebalance &amp; Flow</b>",
    `• <b>Rebalance:</b> manual <code>/rebalance</code> only (chain cap <code>${config.management.rebalanceMaxCount}x</code>)`,
    `• <b>Target Bins:</b> <code>-${config.management.rebalanceBinsBelow}..+${config.management.rebalanceBinsAbove}</code>`,
    `• <b>PnL Polling:</b> <code>every ${config.pnl.pollIntervalSec}s</code> (confirm <code>${config.pnl.confirmTicks} ticks</code>)`,
    "",
    "🔍 <b>Screening &amp; Schedule</b>",
    `• <b>Discovery:</b> <code>${escapeHTML(config.screening.category)}/${escapeHTML(config.screening.timeframe)}</code> · TVL: <code>$${config.screening.minTvl}-$${config.screening.maxTvl}</code>`,
    `• <b>Cron Intervals:</b> Management <code>${config.schedule.managementIntervalMin}m</code> · Screening <code>${config.schedule.screeningIntervalMin}m</code>`,
    `• <b>HiveMind:</b> <code>${isHiveMindEnabled() ? "connected" : "disabled"}</code>${config.hiveMind.agentId ? ` (<code>${escapeHTML(config.hiveMind.agentId)}</code>)` : ""}`,
  ].join("\n");
}

function parseConfigValue(raw) {
  const value = String(raw ?? "").trim();
  if (!value.length) return "";
  if (/^(true|false)$/i.test(value)) return value.toLowerCase() === "true";
  if (/^null$/i.test(value)) return null;
  if (/^-?\d+(\.\d+)?$/.test(value)) return Number(value);
  if ((value.startsWith("[") && value.endsWith("]")) || (value.startsWith("{") && value.endsWith("}"))) {
    return JSON.parse(value);
  }
  return value;
}

// ─── Settings menu (settings-menu.js; items + explanations in settings-help.js) ───
// Everything renders and parses in settings-menu.js; changes go through update_config
// (executeTool) only. These wrappers inject the Telegram senders.
function settingsMenuDeps() {
  return {
    executeTool,
    answerCallbackQuery,
    sendHTML,
    sendHTMLWithButtons,
    editHTMLWithButtons,
    editMessage,
    formatConfigSnapshot,
    setPendingInput: (p) => { _pendingInput = p; },
    clearPendingInput: () => { _pendingInput = null; },
  };
}

async function showSettingsMenu({ messageId = null, page = "main" } = {}) {
  return showSettingsMenuView(settingsMenuDeps(), { messageId, page });
}

async function applySettingsMenuCallback(msg) {
  return handleSettingsCallback(msg, settingsMenuDeps());
}

// ─── Interactive Position Manager ─────────────────────────────

const PRO_DISCOVERY_MS = 30_000;
// DLMM Pro: a position that cannot be read, or whose close the chain refuses (rows.js, tools/dlmm.js).
setProNotice(({ position, pair, text, own = false }) => { // own: a deploy of the bot that has no row yet
  sendHTML(`⚠️ <b>DLMM Pro</b>${pair ? ` — ${tagPair(`<code>${escapeHTML(pair)}</code>`, own ? { adopted: false } : ownerOf({ position }))}` : ""}\n${escapeHTML(text)}`).catch(() => {});
});

/** Wait (≤ 6 s) for the adoption enricher's entry TVL so the adoption message can name the lane; no wait while the lane is off. */
async function waitForEntryTvl(position, { maxMs = 6_000, stepMs = 500 } = {}) {
  if (degenLaneConfig(config.screening).mode === "off") return;
  for (let waited = 0; waited < maxMs; waited += stepMs) {
    const t = getTrackedPosition(position);
    if (!t || t.closed || t.entry_tvl != null) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
}

/** Extra line of the adoption message for a degen-lane position (tvl-lane.js); "" otherwise. */
export function degenAdoptionNote(pos, mgmt = config.management) {
  if (pos?.tvl_lane !== "degen") return "";
  const grace = graceMinutesFor(pos, mgmt, "adoption");
  return `\n🎲 Degen lane: pool TVL at entry ${usdInt(pos.entry_tvl)}${grace > 0 ? ` · profit grace ${grace} min` : ""}.`;
}

/**
 * Who opened this position, for the 🤖 / 🧑 tag (owner-tag.js). A live position row
 * carries no `adopted` flag, so the tracked position is looked up by its address.
 */
export function ownerOf(p) {
  if (!p) return { adopted: false };
  if (p.adopted !== undefined) return p;
  return (p.position && getTrackedPosition(p.position)) || p;
}

/** One row of the /positions list. Pure given `owner` (the tracked position, or the row itself). */
/** DLMM Pro after a restart with an unreadable chain: open, but without any figure. */
const neverRead = (p) => p.pnl_quality === "unreadable" && p.total_value_usd == null;

export function renderPositionsListRow(p, i, { solMode = config.management.solMode, owner = ownerOf(p) } = {}) {
  const cur = solMode ? "◎" : "$";
  // Dual display: under solMode the *_usd fields carry SOL; the *_true_usd
  // fields carry real USD. Σ = fee-inclusive total PnL (pnl_pct_derived).
  const dual = (val, trueUsd) => neverRead(p) ? "unknown" : solMode && trueUsd != null && trueUsd !== 0
    ? `${cur}${val} ($${Number(trueUsd).toFixed(2)})`
    : `${cur}${val}`;
  const pnl = neverRead(p) ? "unknown" : (p.pnl_usd ?? 0) >= 0 ? `+${cur}${p.pnl_usd}` : `-${cur}${Math.abs(p.pnl_usd)}`;
  const pct = (p.pnl_pct != null ? ` (${p.pnl_pct >= 0 ? "+" : ""}${p.pnl_pct}%` +
    (p.pnl_pct_derived != null && Math.abs(p.pnl_pct_derived - p.pnl_pct) >= 0.05
      ? `, Σ${p.pnl_pct_derived >= 0 ? "+" : ""}${p.pnl_pct_derived}%` : "") + ")" : "") + netPnlSuffix(p);
  const age = p.age_minutes != null ? `${p.age_minutes}m` : "?";
  const rangeChip = p.in_range ? "🟢" : "🔴 OOR";
  const holdBadge = p.hold_mode ? ` · 🛡️ <b>[HOLD]</b>${handsOffRowSuffix(p.hands_off_until != null ? p : getTrackedPosition(p.position))}` : "";
  const poolLink = p.pool ? `<a href="${meteoraPool(p.pool)}">${escapeHTML(p.pair)}</a>` : escapeHTML(p.pair);
  const flowBadge = flowGuardRowSuffix(p.flow_guard !== undefined ? { flow_guard: p.flow_guard } : getTrackedPosition(p.position));
  return [
    `<b>${i + 1}.</b> ${rangeChip} ${tagPair(poolLink, owner)}${holdBadge}${flowBadge}`,
    `   • Value: <code>${dual(p.total_value_usd, p.total_value_true_usd)}</code> · PnL: <code>${pnl}${pct}</code>`,
    `   • Fees: <code>${dual(p.unclaimed_fees_usd, p.unclaimed_fees_true_usd)}</code> · Age: <code>${age}</code>`,
  ].join("\n");
}

export function renderPositionsMenu(positions) {
  if (!positions || positions.length === 0) {
    return {
      text: "ℹ️ <b>No open positions.</b>\nThere are currently no active LP positions to manage.",
      keyboard: [
        [{ text: "🔄 Refresh", callback_data: "pos:list" }],
      ],
    };
  }

  const cur = config.management.solMode ? "◎" : "$";
  const dual = (val, trueUsd) => config.management.solMode && trueUsd != null && trueUsd !== 0
    ? `${cur}${val} ($${Number(trueUsd).toFixed(2)})`
    : `${cur}${val}`;

  const summary = [
    `🕹️ <b>Meridian Position Manager</b> (${positions.length} active)`,
    ``,
    `<i>Tap any position below to manage HOLD status, rebalance, or close:</i>`,
  ].join("\n");

  const posButtons = positions.map((p, i) => {
    const holdChip = p.hold_mode ? "🛡️" : (p.in_range ? "🟢" : "🔴");
    const valStr = neverRead(p) ? "value unknown" : `${cur}${Number(p.total_value_usd || 0).toFixed(2)}`;
    return [{
      text: `${i + 1}. ${tagPair(p.pair, ownerOf(p))} (${holdChip}) · ${valStr}`,
      callback_data: `pos:view:${i}`,
    }];
  });

  const controls = [
    [
      { text: "🔄 Refresh", callback_data: "pos:list" },
      { text: "❌ Close Menu", callback_data: "pos:dismiss" },
    ],
  ];

  return { text: summary, keyboard: [...posButtons, ...controls] };
}

const fmtPrice = (v) => (Number(v) > 0 ? Number(v).toPrecision(4) : "?");

export function renderPositionActionCard(pos, idx) {
  const cur = config.management.solMode ? "◎" : "$";
  const dual = (val, trueUsd) => neverRead(pos) ? "unknown" : config.management.solMode && trueUsd != null && trueUsd !== 0
    ? `${cur}${val} ($${Number(trueUsd).toFixed(2)})`
    : `${cur}${val}`;
  const pnl = neverRead(pos) ? "unknown" : (pos.pnl_usd ?? 0) >= 0 ? `+${cur}${pos.pnl_usd}` : `-${cur}${Math.abs(pos.pnl_usd)}`;
  const pct = pos.pnl_pct != null ? ` (${pos.pnl_pct >= 0 ? "+" : ""}${pos.pnl_pct}%` +
    (pos.pnl_pct_derived != null && Math.abs(pos.pnl_pct_derived - pos.pnl_pct) >= 0.05
      ? `, Σ${pos.pnl_pct_derived >= 0 ? "+" : ""}${pos.pnl_pct_derived}%` : "") + ")" : "";
  const rangeStatus = pos.in_range ? "🟢 In Range" : `🔴 OOR (${pos.minutes_out_of_range ?? 0}m)`;
  const holdStatus = pos.hold_mode ? " · 🛡️ <b>On Hold</b>" : " · ⚡ <b>Active Auto</b>";
  const stratStr = pos.strategy ? ` · <code>${escapeHTML(pos.strategy)}</code>` : "";

  const links = [
    pos.pool ? `<a href="${meteoraPool(pos.pool)}">Meteora Pool</a>` : null,
    pos.position ? `<a href="${solscanAcct(pos.position)}">Solscan Position</a>` : null,
  ].filter(Boolean).join(" · ");

  const cardText = [
    `🏊 <b>Position #${idx + 1} · ${tagPair(escapeHTML(pos.pair), ownerOf(pos))}</b> <i>(${ownerTag(ownerOf(pos)).label})</i>`,
    ``,
    `• <b>Status:</b> ${rangeStatus}${holdStatus}${stratStr}`,
    `• <b>Value:</b> <code>${dual(pos.total_value_usd, pos.total_value_true_usd)}</code>`,
    `• <b>PnL:</b> <code>${pnl}${pct}</code>`,
    `• <b>Unclaimed Fees:</b> <code>${dual(pos.unclaimed_fees_usd, pos.unclaimed_fees_true_usd)}</code>`,
    isProPosition(pos)
      ? `• <b>Range:</b> <code>${fmtPrice(pos.price_lower)} → ${fmtPrice(pos.price_upper)}</code> ${escapeHTML(pos.token_y_symbol || String(pos.pair).split(/[-/]/).pop())} (now <code>${fmtPrice(pos.price_active)}</code>)`
      : `• <b>Range Bins:</b> <code>${pos.lower_bin} → ${pos.upper_bin}</code> (active: <code>${pos.active_bin}</code>)`,
    `• <b>Age:</b> <code>${pos.age_minutes ?? "?"}m</code>`,
    pos.instruction ? `• <b>Instruction:</b> <i>${escapeHTML(pos.instruction)}</i>` : null,
    links ? `\n🔗 ${links}` : null,
  ].filter(Boolean).join("\n");

  const holdBtn = pos.hold_mode
    ? { text: "▶️ Resume Management (Unhold)", callback_data: `pos:hold:${idx}` }
    : { text: "🛡️ Put On Hold", callback_data: `pos:hold:${idx}` };

  const keyboard = [
    [holdBtn],
    [
      { text: "🏁 Close Position", callback_data: `pos:confirmclose:${idx}` },
      ...(isProPosition(pos) ? [] : [{ text: "🔄 Rebalance (≤70)", callback_data: `pos:rebal:${idx}` }]),
    ],
    [
      { text: "⬅️ All Positions", callback_data: "pos:list" },
      { text: "🔄 Refresh", callback_data: `pos:view:${idx}` },
    ],
  ];

  return { text: cardText, keyboard };
}

export function renderConfirmCloseCard(pos, idx) {
  const cardText = [
    `⚠️ <b>Confirm Close: #${idx + 1} ${escapeHTML(pos.pair)}</b>`,
    ``,
    `Are you sure you want to exit and close this position?`,
    `• <b>Liquidity:</b> Unwound from Meteora DLMM`,
    `• <b>Fees:</b> Harvested to wallet`,
    `• <b>Swap:</b> Base tokens auto-swapped back to SOL`,
    ``,
    `<i>This action will withdraw capital on-chain.</i>`,
  ].join("\n");

  const keyboard = [
    [{ text: `🔴 Yes, Close ${pos.pair}`, callback_data: `pos:close:${idx}` }],
    [{ text: "❌ Cancel", callback_data: `pos:view:${idx}` }],
  ];

  return { text: cardText, keyboard };
}

// ── /burn — interactive dust-burn menu (mirrors /manage) ─────────────────────
// Lists wallet tokens that pass evaluateBurnEligibility (not SOL/USDC, not an open
// position's base token, worth ≤ burnMaxUsd), shows a card per token and burns +
// closes the account (rent back to the wallet) only after an explicit confirm tap.
// Operator-only: there is no LLM tool for this.
async function listBurnableTokens() {
  const balances = await getWalletBalances({ freshPositions: false });
  const openMints = new Set(getTrackedPositions(true).map((p) => p.base_mint).filter(Boolean));
  const opts = { openMints, maxUsd: config.management.burnMaxUsd ?? 1, usdcMint: config.tokens?.USDC || null };
  const items = (balances?.tokens || []).map((t) => ({ token: t, ...evaluateBurnEligibility(t, opts) }));
  return { items, solPrice: Number(balances?.sol_price) || 0 };
}

export function renderBurnMenu(items) {
  const eligible = items.filter((i) => i.ok);
  const blocked = items.filter((i) => !i.ok && i.reason !== "native/wrapped SOL" && i.reason !== "USDC");
  const lines = [
    `🔥 <b>Meridian Dust Burner</b> (${eligible.length} burnable)`,
    ``,
    eligible.length
      ? `<i>Tap a token to review it. Burning destroys the balance and closes its account; the ~0.002 SOL rent returns to the wallet.</i>`
      : `<i>Nothing to burn: no wallet token is under $${config.management.burnMaxUsd ?? 1} outside the open positions.</i>`,
  ];
  if (blocked.length) {
    lines.push(``, `<b>Not burnable</b>`);
    for (const b of blocked) lines.push(`• ${escapeHTML(b.token.symbol)} — ${escapeHTML(b.reason)}`);
  }
  const buttons = eligible.map((i) => [{
    text: `${i.token.symbol} · ${Number(i.token.balance).toLocaleString(undefined, { maximumFractionDigits: 6 })} · $${(Number(i.token.usd) || 0).toFixed(2)}`,
    callback_data: `burn:view:${i.token.mint}`,
  }]);
  const controls = [[{ text: "🔄 Refresh", callback_data: "burn:list" }, { text: "❌ Close Menu", callback_data: "burn:dismiss" }]];
  return { text: lines.join("\n"), keyboard: [...buttons, ...controls] };
}

export function renderBurnCard(item) {
  const t = item.token;
  const text = [
    `🔥 <b>${escapeHTML(t.symbol)}</b>`,
    ``,
    `• <b>Mint:</b> <code>${escapeHTML(t.mint)}</code>`,
    `• <b>Balance:</b> ${Number(t.balance).toLocaleString(undefined, { maximumFractionDigits: 9 })}`,
    `• <b>Value:</b> $${(Number(t.usd) || 0).toFixed(2)} (cap $${config.management.burnMaxUsd ?? 1})`,
    `• <b>Rent back:</b> ≈ ◎0.002 when the account closes`,
    ``,
    item.ok ? `<i>Burning is irreversible. The balance is destroyed on-chain.</i>` : `⛔ <i>Not burnable: ${escapeHTML(item.reason)}</i>`,
  ].join("\n");
  const keyboard = item.ok
    ? [[{ text: `🔥 Burn ${t.symbol}`, callback_data: `burn:confirm:${t.mint}` }], [{ text: "⬅️ Back", callback_data: "burn:list" }]]
    : [[{ text: "⬅️ Back", callback_data: "burn:list" }]];
  return { text, keyboard };
}

export function renderConfirmBurnCard(item) {
  const t = item.token;
  const text = [
    `⚠️ <b>Confirm Burn: ${escapeHTML(t.symbol)}</b>`,
    ``,
    `Destroy ${Number(t.balance).toLocaleString(undefined, { maximumFractionDigits: 9 })} ${escapeHTML(t.symbol)} (≈ $${(Number(t.usd) || 0).toFixed(2)}) and close the token account?`,
    ``,
    `<i>One transaction: burn + close account. Cannot be undone.</i>`,
  ].join("\n");
  return {
    text,
    keyboard: [
      [{ text: `🔴 Yes, burn ${t.symbol}`, callback_data: `burn:go:${t.mint}` }],
      [{ text: "❌ Cancel", callback_data: `burn:view:${t.mint}` }],
    ],
  };
}

async function showBurnMenu({ messageId = null } = {}) {
  const { items } = await listBurnableTokens();
  const menu = renderBurnMenu(items);
  if (messageId) await editHTMLWithButtons(menu.text, messageId, menu.keyboard);
  else await sendHTMLWithButtons(menu.text, menu.keyboard);
}

async function handleBurnMenuCallback(msg) {
  const data = msg.callbackData || msg.text || "";
  const [, action, mint] = data.split(":");
  const backToList = [[{ text: "⬅️ Back to burner", callback_data: "burn:list" }]];

  if (action === "list") {
    await answerCallbackQuery(msg.callbackQueryId, "Refreshing wallet...").catch(() => {});
    await showBurnMenu({ messageId: msg.messageId });
    return;
  }
  if (action === "dismiss") {
    await answerCallbackQuery(msg.callbackQueryId, "Closed").catch(() => {});
    await deleteMessage(msg.messageId).catch(() => {});
    return;
  }

  // Every other action re-reads the wallet and re-runs the rails on the mint —
  // never on a cached menu index.
  const { items } = await listBurnableTokens();
  const item = items.find((i) => i.token.mint === mint);
  if (!item) {
    await answerCallbackQuery(msg.callbackQueryId, "Token no longer in the wallet").catch(() => {});
    await showBurnMenu({ messageId: msg.messageId });
    return;
  }

  if (action === "view") {
    await answerCallbackQuery(msg.callbackQueryId, `${item.token.symbol} loaded`).catch(() => {});
    const card = renderBurnCard(item);
    await editHTMLWithButtons(card.text, msg.messageId, card.keyboard);
    return;
  }
  if (action === "confirm") {
    await answerCallbackQuery(msg.callbackQueryId).catch(() => {});
    if (!item.ok) {
      const card = renderBurnCard(item);
      await editHTMLWithButtons(card.text, msg.messageId, card.keyboard);
      return;
    }
    const confirm = renderConfirmBurnCard(item);
    await editHTMLWithButtons(confirm.text, msg.messageId, confirm.keyboard);
    return;
  }
  if (action === "go") {
    if (!item.ok) {
      await answerCallbackQuery(msg.callbackQueryId, `Blocked: ${item.reason}`).catch(() => {});
      const card = renderBurnCard(item);
      await editHTMLWithButtons(card.text, msg.messageId, card.keyboard);
      return;
    }
    await answerCallbackQuery(msg.callbackQueryId, `Burning ${item.token.symbol}...`).catch(() => {});
    if (process.env.DRY_RUN === "true") {
      await editHTMLWithButtons(`🧪 <b>DRY_RUN:</b> would burn ${escapeHTML(item.token.symbol)} and close its account.`, msg.messageId, backToList);
      return;
    }
    await editHTMLWithButtons(`⏳ <b>Burning ${escapeHTML(item.token.symbol)}...</b>\nBurn + close account in one transaction.`, msg.messageId, []);
    try {
      log("wallet", `[BURN] operator burn via Telegram: ${item.token.symbol} (${mint}) balance ${item.token.balance} ≈ $${(Number(item.token.usd) || 0).toFixed(2)}`);
      const result = await burnAndCloseTokenAccount(mint);
      if (result?.success) {
        await editHTMLWithButtons(
          `✅ <b>Burned ${escapeHTML(item.token.symbol)}</b> and closed its account.\n• Burned: ${Number(result.burnedAmount ?? item.token.balance).toLocaleString(undefined, { maximumFractionDigits: 9 })}\n• Rent returned to the wallet\n• Tx: ${solscanTx(result.tx)}`,
          msg.messageId, backToList,
        );
      } else {
        await editHTMLWithButtons(`❌ <b>Burn failed for ${escapeHTML(item.token.symbol)}:</b> <code>${escapeHTML(result?.error || result?.reason || "unknown")}</code>`, msg.messageId, backToList);
      }
    } catch (err) {
      await editHTMLWithButtons(`❌ <b>Burn error for ${escapeHTML(item.token.symbol)}:</b> <code>${escapeHTML(err.message)}</code>`, msg.messageId, backToList);
    }
    return;
  }
  await answerCallbackQuery(msg.callbackQueryId, "Unknown action").catch(() => {});
}

// ── /orders — the wallet's Meteora limit orders (mirrors /burn) ──────────────
// The feed gives the list; every tap re-reads the order ON CHAIN (it may have filled
// or been closed meanwhile) and the close itself re-checks owner, pool and bins.
// Confirm-gated, operator-only: there is no LLM tool for this.
async function showOrdersMenu({ messageId = null } = {}) {
  const menu = renderOrdersMenu(await listOpenLimitOrders(getWalletAddress()));
  if (messageId) await editHTMLWithButtons(menu.text, messageId, menu.keyboard);
  else await sendHTMLWithButtons(menu.text, menu.keyboard);
}

async function handleOrdersMenuCallback(msg) {
  const data = msg.callbackData || msg.text || "";
  const [, action, orderAddress] = data.split(":");
  const backToList = [[{ text: "⬅️ Back to orders", callback_data: "ord:list" }]];

  if (action === "list") {
    await answerCallbackQuery(msg.callbackQueryId, "Refreshing orders...").catch(() => {});
    await showOrdersMenu({ messageId: msg.messageId });
    return;
  }
  if (action === "dismiss") {
    await answerCallbackQuery(msg.callbackQueryId, "Closed").catch(() => {});
    await deleteMessage(msg.messageId).catch(() => {});
    return;
  }
  if (!["view", "confirm", "go"].includes(action)) {
    await answerCallbackQuery(msg.callbackQueryId, "Unknown action").catch(() => {});
    return;
  }

  // Every other action re-reads the feed for the row (it carries the pool) and then
  // the order account itself — never a cached menu entry.
  const row = (await listOpenLimitOrders(getWalletAddress())).find((o) => o.address === orderAddress);
  if (!row || !row.pool) {
    await answerCallbackQuery(msg.callbackQueryId, "Order is no longer open").catch(() => {});
    await showOrdersMenu({ messageId: msg.messageId });
    return;
  }
  const chain = await inspectLimitOrder({ pool_address: row.pool, order_address: row.address });
  if (chain.status === "closed") {
    await answerCallbackQuery(msg.callbackQueryId, "Order already closed").catch(() => {});
    await editHTMLWithButtons(`ℹ️ <b>${escapeHTML(row.pair || "Limit order")}:</b> the order account no longer exists — it was already closed.`, msg.messageId, backToList);
    return;
  }
  if (chain.status !== "open") {
    await answerCallbackQuery(msg.callbackQueryId, "Order cannot be closed here").catch(() => {});
    await editHTMLWithButtons(`⛔ <b>${escapeHTML(row.pair || "Limit order")}:</b> <code>${escapeHTML(chain.error || "refused")}</code>`, msg.messageId, backToList);
    return;
  }

  if (action === "view") {
    await answerCallbackQuery(msg.callbackQueryId, `${row.pair || "Order"} loaded`).catch(() => {});
    const card = renderOrderCard(row, chain);
    await editHTMLWithButtons(card.text, msg.messageId, card.keyboard);
    return;
  }
  if (action === "confirm") {
    await answerCallbackQuery(msg.callbackQueryId).catch(() => {});
    const confirm = renderConfirmOrderCard(row, chain, { dryRun: process.env.DRY_RUN === "true" });
    await editHTMLWithButtons(confirm.text, msg.messageId, confirm.keyboard);
    return;
  }
  // action === "go": only reachable from the confirm card. Under DRY_RUN
  // closeLimitOrder simulates and reports; it sends nothing.
  await answerCallbackQuery(msg.callbackQueryId, "Closing order...").catch(() => {});
  await editHTMLWithButtons(`⏳ <b>Closing the ${escapeHTML(row.pair || "")} order...</b>\nSimulating, then sending.`, msg.messageId, []);
  const result = await runLimitOrderClose({ pool: row.pool, order: row.address, source: "telegram /orders" });
  await editHTMLWithButtons(renderOrderCloseResult(result, { pair: row.pair }), msg.messageId, backToList);
}

async function showPositionsMenu({ messageId = null } = {}) {
  const { positions } = await getMyPositions({ force: true });
  const menu = renderPositionsMenu(positions);
  if (messageId) {
    await editHTMLWithButtons(menu.text, messageId, menu.keyboard);
  } else {
    await sendHTMLWithButtons(menu.text, menu.keyboard);
  }
}

async function handlePositionMenuCallback(msg) {
  const data = msg.callbackData || msg.text || "";
  const parts = data.split(":");
  const action = parts[1];
  const idx = parts[2] != null ? parseInt(parts[2], 10) : null;

  if (action === "list") {
    await answerCallbackQuery(msg.callbackQueryId, "Refreshing positions...").catch(() => {});
    await showPositionsMenu({ messageId: msg.messageId });
    return;
  }

  if (action === "dismiss") {
    await answerCallbackQuery(msg.callbackQueryId, "Closed").catch(() => {});
    await deleteMessage(msg.messageId).catch(() => {});
    return;
  }

  const { positions } = await getMyPositions({ force: true });
  if (idx == null || idx < 0 || idx >= positions.length) {
    await answerCallbackQuery(msg.callbackQueryId, "Position not found (reloading)...").catch(() => {});
    await showPositionsMenu({ messageId: msg.messageId });
    return;
  }

  const pos = positions[idx];

  if (action === "view") {
    await answerCallbackQuery(msg.callbackQueryId, `${pos.pair} loaded`).catch(() => {});
    const card = renderPositionActionCard(pos, idx);
    await editHTMLWithButtons(card.text, msg.messageId, card.keyboard);
    return;
  }

  if (action === "hold") {
    const nextHold = !pos.hold_mode;
    setPositionHold(pos.position, nextHold, "telegram_button");
    const toast = nextHold ? `🛡️ ${pos.pair} is now On Hold` : `▶️ ${pos.pair} management resumed`;
    await answerCallbackQuery(msg.callbackQueryId, toast).catch(() => {});
    const refetched = await getMyPositions({ force: true });
    const updatedPos = refetched?.positions?.[idx] || { ...pos, hold_mode: nextHold };
    const card = renderPositionActionCard(updatedPos, idx);
    await editHTMLWithButtons(card.text, msg.messageId, card.keyboard);
    return;
  }

  if (action === "confirmclose") {
    await answerCallbackQuery(msg.callbackQueryId).catch(() => {});
    const confirm = renderConfirmCloseCard(pos, idx);
    await editHTMLWithButtons(confirm.text, msg.messageId, confirm.keyboard);
    return;
  }

  if (action === "close") {
    await answerCallbackQuery(msg.callbackQueryId, `Closing ${pos.pair}...`).catch(() => {});
    await editHTMLWithButtons(`⏳ <b>Closing ${escapeHTML(pos.pair)}...</b>\nUnwinding on-chain liquidity and harvesting fees...`, msg.messageId, []);
    try {
      const result = await executeTool("close_position", {
        position_address: pos.position,
        reason: "manual close (button menu)",
      }, { operatorOverride: true });
      if (result?.success) {
        await editHTMLWithButtons(
          `✅ <b>Closed ${escapeHTML(pos.pair)}</b> successfully!\nLiquidity withdrawn and base tokens swapped back to SOL.`,
          msg.messageId,
          [[{ text: "⬅️ Return to Positions", callback_data: "pos:list" }]]
        );
      } else {
        await editHTMLWithButtons(
          `❌ <b>Failed to close ${escapeHTML(pos.pair)}:</b> <code>${escapeHTML(result?.reason || result?.error || "unknown")}</code>`,
          msg.messageId,
          [[{ text: "⬅️ Return to Positions", callback_data: "pos:list" }]]
        );
      }
    } catch (err) {
      await editHTMLWithButtons(
        `❌ <b>Error closing ${escapeHTML(pos.pair)}:</b> <code>${escapeHTML(err.message)}</code>`,
        msg.messageId,
        [[{ text: "⬅️ Return to Positions", callback_data: "pos:list" }]]
      );
    }
    return;
  }

  if (action === "rebal") {
    await answerCallbackQuery(msg.callbackQueryId, `Rebalancing ${pos.pair}...`).catch(() => {});
    await editHTMLWithButtons(`🔄 <b>Rebalancing ${escapeHTML(pos.pair)} (curve, ≤70 bins)...</b>`, msg.messageId, []);
    try {
      const result = await executeTool("rebalance_position", {
        position_address: pos.position,
        target_strategy: "curve",
        bins_below: 35,
        bins_above: 34,
        reason: "manual rebalance (button menu)",
      }, { operatorOverride: true });
      if (result?.success) {
        await editHTMLWithButtons(
          `✅ <b>Rebalanced ${escapeHTML(pos.pair)}</b> successfully!`,
          msg.messageId,
          [[{ text: "⬅️ Return to Positions", callback_data: "pos:list" }]]
        );
      } else if (result?.blocked) {
        await editHTMLWithButtons(
          `🚫 <b>Rebalance blocked:</b> ${escapeHTML(result.reason)}`,
          msg.messageId,
          [[{ text: "⬅️ Return to Positions", callback_data: "pos:list" }]]
        );
      } else {
        await editHTMLWithButtons(
          `❌ <b>Rebalance failed:</b> <code>${escapeHTML(result?.error || JSON.stringify(result))}</code>`,
          msg.messageId,
          [[{ text: "⬅️ Return to Positions", callback_data: "pos:list" }]]
        );
      }
    } catch (err) {
      await editHTMLWithButtons(
        `❌ <b>Error rebalancing ${escapeHTML(pos.pair)}:</b> <code>${escapeHTML(err.message)}</code>`,
        msg.messageId,
        [[{ text: "⬅️ Return to Positions", callback_data: "pos:list" }]]
      );
    }
    return;
  }
}

// ═══════════════════════════════════════════
//  PROFIT SKIMMER (2026-11-25) — Telegram side. Decision: skim-policy.js; chain I/O and
//  the one send function: tools/transfer.js. A send needs a proposal (amount + masked
//  destination + 10-min expiry + one-time id) that the operator confirms.
// ═══════════════════════════════════════════
const fmtSkimSol = (v) => (Number.isFinite(Number(v)) ? `◎${Number(v).toFixed(4)}` : "—");
const maskSkimSig = (s) => (String(s).length > 12 ? `${String(s).slice(0, 6)}…${String(s).slice(-6)}` : String(s));

/** Always-on poller: exits and other wallet operations run without the flags a skim looks at. */
function exitWorkRunning() { return _alwaysOn != null && (_exitWatch.jobs() > 0 || walletOps.busy()); }
walletOps.addExternal((key) => (key === CAPITAL && _skimSendInFlight ? "a skim" : null)); // a deploy or straddle waits for it

/** Why a skim must wait right now (cycles, the poller tick, closes, straddle flows, deferred swaps). */
function skimInFlightReasons({ holdingCloseSlot = false } = {}) {
  let positions = [];
  let deferredSwapPending = false;
  let positionsUnreadable = false;
  try {
    positions = getTrackedPositions(true);
    deferredSwapPending = hasRecentDeferredExitSwap(getDeferredExitSwaps());
  } catch { positionsUnreadable = true; }
  return skimBusyReasons({
    managementBusy: _managementBusy, screeningBusy: _screeningBusy, chatBusy: busy, pollerTick: _pnlPollTickActive || exitWorkRunning(),
    closeInFlight: _commandCloseInFlight, holdingCloseSlot,
    positions, deferredSwapPending, positionsUnreadable,
  }).concat(_agentHooks.stopPending({ stuck: true }) ? ["a stop loss is waiting for the position agent"] : []);
}

/** SYNC claim for the pre-broadcast window: the close slot (no cycle / dashboard close starts) + no new poller tick. */
function claimSkimSlot() {
  if (_commandCloseInFlight) throw new Error("a close is in flight");
  _commandCloseInFlight = true;
  _skimOwnsCloseSlot = true;
  _skimSendInFlight = true;
}
/** Releases only what the skimmer claimed (never a dashboard close's slot). Idempotent. */
function unclaimSkimSlot() {
  if (_skimOwnsCloseSlot) { _commandCloseInFlight = false; _skimOwnsCloseSlot = false; }
  _skimSendInFlight = false;
}

/** evaluateSkim + Telegram lines (fire-and-forget) whenever an earlier unresolved skim is found landed or failed. */
async function evaluateSkim(opts) {
  const ev = await evaluateSkimRaw(opts);
  notifySkimResolved(ev.resolved);
  return ev;
}
function notifySkimResolved(resolved) {
  for (const s of resolved?.landed || []) {
    sendHTML(`💸 <b>Earlier skim confirmed</b>: ${fmtSkimSol(s.amount_sol)} landed (<a href="${solscanTx(s.signature)}">tx</a>) — booked as a withdrawal.`).catch(() => {});
  }
  for (const s of resolved?.failed || []) {
    sendHTML(`ℹ️ <b>Earlier skim did not land</b>: ${fmtSkimSol(s.amount_sol)} — nothing left the wallet; skims are possible again.`).catch(() => {});
  }
}

/**
 * A fresh deposit scan on the PRIMARY RPC from a node at/after the balance read's slot;
 * true only when it completed. `signal` cancels it between transactions (the flow's
 * deadline), so a timed-out scan stops and releases _baselineScanInFlight.
 */
async function skimBaselineScan({ conn, minContextSlot, signal } = {}) {
  if (_baselineScanInFlight || !conn || !Number.isFinite(Number(minContextSlot))) return false;
  const started = Date.now();
  await runBaselineScan("skim", { conn, minContextSlot, signal });
  return _lastBaselineScanResult.ok && _lastBaselineScanResult.primary && _lastBaselineScanResult.at >= started;
}

const _skimFlow = createSkimFlow({
  proposals: _skimProposals,
  evaluate: (opts) => evaluateSkim(opts),
  scan: (opts) => skimBaselineScan(opts),
  // The bulk of the deposit scan, before the 30 s window, bounded at 90 s (N3).
  warmScan: async ({ signal }) => { const { conn, slot } = await primaryBalanceSlot(); return skimBaselineScan({ conn, minContextSlot: slot, signal }); },
  isEnabled: () => config.autoSkim?.enabled === true,
  send: (args, hooks) => executeSkim(args, hooks),
  reasons: (opts) => skimInFlightReasons(opts),
  claim: () => claimSkimSlot(),
  unclaim: () => unclaimSkimSlot(),
  pollerTickActive: () => _pnlPollTickActive || exitWorkRunning(),
  resolvePending: async () => { const r = await resolvePendingSkims({ getBaseline: getBaselineState, saveBaseline: saveBaselineState }); notifySkimResolved(r); return r; },
  pendingSkims: () => { try { return getSkims().filter((s) => s.status === "pending"); } catch { return []; } },
  log,
});

/** Run a skim operation off the Telegram poll loop; any error is logged, never thrown into the loop. */
function runSkimDetached(label, fn) {
  Promise.resolve().then(fn).catch((e) => log("skim_error", `[SKIM] ${label} failed: ${maskAddressesIn(e.message)}`));
}

// Status / refresh / on / off evaluations: one at a time; repeated taps join the running one (N5).
const _skimStatusRuns = createCoalescer();
function startSkimStatusCard(reply) {
  _skimStatusRuns
    .run(() => evaluateSkim({ inFlight: () => skimInFlightReasons() }), async (ev, err) => {
      if (err) { await reply(`❌ <b>Skim status failed</b>: ${escapeHTML(maskAddressesIn(err.message))}`, []); return; }
      const card = formatSkimCard(ev);
      await reply(card.text, card.keyboard);
    })
    .catch((e) => log("skim_error", `[SKIM] status card failed: ${maskAddressesIn(e.message)}`));
}

/** /skim off, /skim cancel, Cancel: clear the proposal and stop a running confirm (N1). Returns the reply text. */
function stopSkim(reason) {
  _skimProposals.clear();
  const r = _skimFlow.requestAbort(reason);
  if (!r.inFlight) return "any open proposal is cleared; nothing was being sent";
  if (r.alreadySent) return `proposal <code>${escapeHTML(r.proposalId || "")}</code> was already past its last check and is being sent — see the result message`;
  return `the running confirmation of proposal <code>${escapeHTML(r.proposalId || "")}</code> is stopped — nothing will be sent`;
}

function skimFigureLines(d) {
  const f = d?.figures || {};
  return [
    `• Net operator capital: <code>${fmtSkimSol(f.netCapital)}</code> (deposits ${fmtSkimSol(f.totalDeposited)} − your withdrawals ${fmtSkimSol(f.operatorWithdrawn)})${f.untrackedSwapInflowSol > 0 ? ` + ${fmtSkimSol(f.untrackedSwapInflowSol)} from selling tokens sent in` : ""}`,
    `• Equity counted: <code>${fmtSkimSol(f.equityConservativeSol)}</code> (free ${fmtSkimSol(f.freeSol)} + positions at min(value, cost) ${fmtSkimSol(f.positionsConservativeSol)}; unrealised gain left out ${fmtSkimSol(f.unrealisedGainExcludedSol)})`,
    `• Profit: <b>${fmtSkimSol(f.profitSol)}</b> · floor ${fmtSkimSol(f.floorSol)} · reserve ${fmtSkimSol(f.reserveSol)}`,
    `• Withdrawn last 24 h: <code>${fmtSkimSol(f.used24h)}</code> · skimmed so far ${fmtSkimSol(f.skimmedTotal)}`,
    `<i>"Profit" here = lifetime gains above your net deposited capital (deposits − your own withdrawals); profit you already withdrew by hand counts as returned capital.</i>`,
  ];
}

function formatSkimCard({ cfg, destination, decision }) {
  const lines = [
    `💸 <b>Profit Skimmer</b>`,
    `━━━━━━━━━━━━━━━━━━━━`,
    `• <b>Status:</b> ${cfg.enabled ? "🟢 Enabled — proposes, sends only on your confirmation" : "⏸️ Disabled"}${cfg.enabled && !cfg.requireConfirmation ? " ⚠️ (.env AUTO_SKIM_REQUIRE_CONFIRMATION=false: sends WITHOUT confirmation)" : ""}`,
    skimDestinationLineText(destination, Date.now(), { testTransferSol: cfg.testTransferSol }),
    `• Target working capital ${fmtSkimSol(cfg.targetWorkingCapitalSol)} · per skim ≤ ${fmtSkimSol(cfg.maxPerSkimSol)} · 24 h ≤ ${fmtSkimSol(cfg.maxDailyTransferSol)} · min ${fmtSkimSol(cfg.minTransferAmountSol)}`,
    `━━━━━━━━━━━━━━━━━━━━`,
    ...skimFigureLines(decision),
    decision.ok ? `• <b>Skimmable now:</b> ${fmtSkimSol(decision.amountSol)}${decision.testTransfer ? " — test transfer to an unverified destination" : ""}` : `• <b>No skim:</b> ${escapeHTML(maskAddressesIn(decision.reason))}`,
    `━━━━━━━━━━━━━━━━━━━━`,
    `<i><code>/skim on</code> · <code>/skim off</code> · <code>/skim now</code> (proposes; nothing is sent until you confirm)</i>`,
  ];
  const keyboard = [[
    { text: cfg.enabled ? "⏸️ Disable" : "▶️ Enable", callback_data: cfg.enabled ? "skim:off" : "skim:on" },
    { text: "💸 Propose", callback_data: "skim:now" },
    { text: "🔄 Refresh", callback_data: "skim:refresh" },
  ]];
  return { text: lines.join("\n"), keyboard };
}

function skimProposalCard(p, decision) {
  return {
    text: [
      `💸 <b>Skim proposal</b> <code>${p.id}</code>`,
      `━━━━━━━━━━━━━━━━━━━━`,
      `Send <b>${fmtSkimSol(p.amountSol)}</b> to <code>${escapeHTML(p.destinationMasked)}</code> (${escapeHTML(SKIM_DEST_SOURCE_LABEL[p.destinationSource] || ".env")})`,
      ...(p.testTransfer ? [`⚠️ <b>Test transfer to an unverified destination</b> — one transfer of ◎${p.amountSol}; once it arrived, <code>/skim address verified</code>.`] : []),
      ...skimFigureLines(decision),
      `Expires ${fmtWib(p.expiresAt, "time")} · one use. Nothing has been sent.`,
      `Confirm with the button or <code>/skim confirm ${p.id}</code>.`,
    ].join("\n"),
    keyboard: [[
      { text: `✅ Send ${fmtSkimSol(p.amountSol)} → ${p.destinationMasked}`, callback_data: `skim:confirm:${p.id}` },
      { text: "✖️ Cancel", callback_data: "skim:cancel" },
    ]],
  };
}

function skimResultText(result) {
  const amt = fmtSkimSol(result.amountSol);
  if (result.status === "landed") {
    return [`💸 <b>Profit skimmed</b>`, `Sent <b>${amt}</b> to <code>${escapeHTML(result.destinationMasked || "")}</code>`,
      `Wallet after: ${fmtSkimSol(result.remainingSol)} · booked as a withdrawal`, `🔗 <a href="${solscanTx(result.signature)}">View on Solscan</a>`].join("\n");
  }
  if (result.status === "dry_run") return `🧪 <b>DRY_RUN</b>: the ${amt} skim simulated OK — nothing was sent.`;
  if (result.status === "unknown") return `⚠️ <b>Skim of ${amt} not confirmed yet</b>\n${escapeHTML(result.error || "")}\nTx: <a href="${solscanTx(result.signature)}">Solscan</a> — no new skim until it is confirmed or expired.`;
  if (result.status === "failed") return `❌ <b>Skim of ${amt} failed</b>: ${escapeHTML(result.error || "unknown")}\nNothing left the wallet.`;
  return `❌ <b>Skim not sent</b>: ${escapeHTML(result.error || "refused")}`;
}

/** Text + keyboard for a propose() outcome. */
function renderSkimProposeOutcome(out) {
  if (out.busy) return { text: `⏳ ${escapeHTML(out.busy)} — try again in a moment.`, keyboard: [] };
  if (out.error) return { text: `❌ <b>Skim check failed</b>: ${escapeHTML(out.error)} — nothing was sent.`, keyboard: [[{ text: "⬅️ Skimmer Status", callback_data: "skim:refresh" }]] };
  if (out.proposal) return skimProposalCard(out.proposal, out.ev.decision);
  return formatSkimCard(out.ev);
}

/** Text for a confirm() outcome. */
function renderSkimConfirmOutcome(r) {
  if (r.refused) return `❌ <b>Not sent</b>: ${escapeHTML(r.refused)}${r.needNew ? " — use <code>/skim now</code> for a new proposal." : ""}`;
  return skimResultText(r.result);
}

/** Propose off the Telegram loop; `reply(text, keyboard)` shows the outcome. */
function startSkimPropose(source, reply) {
  runSkimDetached("propose", async () => {
    const out = await _skimFlow.propose(source);
    const view = renderSkimProposeOutcome(out);
    await reply(view.text, view.keyboard);
  });
}

/** Confirm off the Telegram loop (serialised by the flow's own flag); `reply(text)` shows the outcome. */
function startSkimConfirm(id, msg, source, reply) {
  runSkimDetached("confirm", async () => {
    const r = await _skimFlow.confirm(id, msg, source);
    await reply(renderSkimConfirmOutcome(r));
  });
}

/** Cron, every 30 min, enabled or not: resolve pending skims + alerts; propose (≤ 6 h) when enabled. */
async function runSkimCron() {
  const res = await _skimFlow.cronTick({ enabled: config.autoSkim?.enabled === true });
  for (const a of res.alerts) {
    sendHTML(`⚠️ <b>Skim unresolved for ${a.ageMin} min</b>: ${fmtSkimSol(a.amountSol)} — <a href="${solscanTx(a.signature)}">Solscan</a>. No skim until it resolves; check it, then <code>/skim resolve ${a.signature} landed|failed</code> (the chain must agree).`).catch(() => {});
  }
  if (res.action === "proposal") {
    const view = renderSkimProposeOutcome(res.out);
    await sendHTMLWithButtons(view.text, view.keyboard).catch((e) => log("telegram_error", `skim proposal notify failed: ${e.message}`));
  } else if (res.action === "unattended") {
    await sendHTML(`🤖 <b>Unattended skim</b> (AUTO_SKIM_REQUIRE_CONFIRMATION=false)\n${renderSkimConfirmOutcome(res.result)}`).catch(() => {});
  }
}

/** Operator-only setter for /skim on|off|set (never through update_config / the LLM). */
function setSkimSettingFromTelegram(name, value) {
  // "off" always stops a running confirm (stopSkim also clears the proposal) and stays off in
  // memory even when user-config.json cannot be written (R1).
  return operatorSetSkim({
    name, value, current: config.autoSkim || {}, env: process.env,
    apply: (field, v) => applySkimSetting(field, v),
    // "off" also drops a pending /skim address change (the stop direction).
    stop: (reason) => { const dropped = _skimAddressChanges.cancel(); const note = stopSkim(reason); return dropped ? `${note}; the pending destination change was dropped` : note; },
    forceOff: () => { config.autoSkim.enabled = false; setSkimOffLatch(true); },
  });
}

/** Reply line for a setter result. */
function skimSettingReply(r) {
  if (!r.ok) return `❌ <b>Skimmer setting not changed</b>: ${escapeHTML(r.error)}`;
  const warn = r.warning ? `\n⚠️ ${escapeHTML(r.warning)}` : "";
  if (r.field === "enabled" && r.value === false) return `⏸️ <b>Profit Skimmer Disabled</b>\nNo proposals, no transfers (pending skims are still resolved); ${r.stopNote}.${warn}`;
  if (r.field === "enabled") {
    const cfg = currentSkimConfig();
    return `✅ <b>Profit Skimmer Enabled</b>\nIt proposes a skim on Telegram (at most every 6 h) when realised profit above your net capital and the target is ≥ ◎${cfg.minTransferAmountSol}. ${cfg.requireConfirmation ? "Nothing is sent until you confirm the proposal." : "⚠️ .env AUTO_SKIM_REQUIRE_CONFIRMATION=false — it sends WITHOUT asking."}${warn}`;
  }
  return `✅ <b>Skimmer</b>: <code>${escapeHTML(r.field)}</code> = <code>${escapeHTML(JSON.stringify(r.value))}</code>${warn}`;
}

async function handleSkimMenuCallback(msg) {
  const data = msg.callbackData || msg.text || "";
  const parts = data.split(":");
  const action = parts[1];

  const back = [[{ text: "⬅️ Skimmer Status", callback_data: "skim:refresh" }]];

  const edit = (text, keyboard = back) => editHTMLWithButtons(text, msg.messageId, keyboard).catch(() => {});

  // R5: every button except the read-only refresh and the safe direction (off, cancel) needs the private chat.
  const gate = skimCommandGate(action, msg);
  if (gate) {
    log("skim_warn", `[SKIM] button skim:${skimGateLogName(action)} refused: ${gate}`);
    await answerCallbackQuery(msg.callbackQueryId, gate).catch(() => {});
    return;
  }

  if (action === "refresh") {
    await answerCallbackQuery(msg.callbackQueryId, "Refreshing...").catch(() => {});
    startSkimStatusCard((text, keyboard) => edit(text, keyboard));
    return;
  }

  if (action === "on" || action === "off") {
    const enabled = action === "on";
    await answerCallbackQuery(msg.callbackQueryId, enabled ? "Enabling..." : "Disabling...").catch(() => {});
    const r = setSkimSettingFromTelegram("enabled", enabled);
    if (!r.ok || r.warning) await sendHTML(skimSettingReply(r)).catch(() => {});
    if (r.ok && !enabled) log("skim", `[SKIM] disabled by the operator (button): ${String(r.stopNote || "").replace(/<[^>]+>/g, "")}`);
    startSkimStatusCard((text, keyboard) => edit(text, keyboard));
    return;
  }

  if (action === "now") {
    await answerCallbackQuery(msg.callbackQueryId, "Checking…").catch(() => {});
    await edit("⏳ <b>Checking profit and capital…</b>", []);
    startSkimPropose("button", (text, keyboard) => edit(text, keyboard));
    return;
  }

  if (action === "cancel") {
    const note = stopSkim("cancelled by the operator");
    log("skim", `[SKIM] cancel (button): ${note.replace(/<[^>]+>/g, "")}`);
    await answerCallbackQuery(msg.callbackQueryId, "Cancelled").catch(() => {});
    await sendHTML(`✖️ <b>Skim cancel</b>: ${note}.`).catch(() => {});
    return;
  }

  if (action === "confirm") {
    // Replace the Send button first (a double tap cannot reach a second confirm); keep a Stop.
    await answerCallbackQuery(msg.callbackQueryId, "Confirming…").catch(() => {});
    await edit("⏳ <b>Checking the skim again before sending…</b>", [[{ text: "✖️ Stop", callback_data: "skim:cancel" }]]);
    startSkimConfirm(parts[2], msg, "button", (text) => edit(text));
    return;
  }

  await answerCallbackQuery(msg.callbackQueryId, "Unknown skim action").catch(() => {});
}

function formatSkimJournalReport(r) {
  if (r.error) return `❌ <b>Skim journal unreadable</b>: ${escapeHTML(r.error)}`;
  const lines = [
    `🧾 <b>Skim journal check</b> (read-only, nothing is repaired)`,
    `• File: <code>${escapeHTML(r.file)}</code> — ${r.exists ? `${r.lineCount} line(s), ${r.skims.length} skim(s)` : "<b>missing</b>"}`,
  ];
  if (r.badLines.length) {
    lines.push(`• <b>Unreadable line(s)</b>:`);
    for (const b of r.badLines.slice(0, 5)) lines.push(`  line ${b.line}: <code>${escapeHTML(b.preview)}</code>`);
  } else lines.push("• No unreadable lines");
  const notInJournal = r.mirrorEntries.filter((m) => !m.inJournal);
  lines.push(`• Postgres mirror: ${r.mirrorEntries.length} entr${r.mirrorEntries.length === 1 ? "y" : "ies"}${notInJournal.length ? `, <b>${notInJournal.length} not in the journal</b>` : ""}`);
  for (const m of notInJournal.slice(0, 5)) lines.push(`  <code>${escapeHTML(m.signature)}</code> ${escapeHTML(m.status || "?")} ${fmtSkimSol(m.amount_sol)}`);
  if (r.unknownBooked.length) {
    lines.push(`• <b>Baseline skim withdrawal(s) the journal does not know</b>:`);
    for (const w of r.unknownBooked.slice(0, 5)) lines.push(`  <code>${escapeHTML(w.signature)}</code> ${fmtSkimSol(w.amount)} ${escapeHTML(w.reason || "skim")}`);
  }
  const changes = r.destinationChanges || [];
  lines.push(`• Destination changes: ${changes.length}${changes.length ? " (not skims)" : ""}`);
  for (const c of changes.slice(-5)) lines.push(`  ${escapeHTML(fmtWib(c.at, "datetime") || c.at || "?")}: <code>${escapeHTML(c.from_masked || "?")}</code> → <code>${escapeHTML(c.to_masked || "?")}</code>${c.kind === "reset" ? " (reset to .env)" : ""}`);
  lines.push(r.integrity.ok ? "✅ Skims allowed by the journal check" : `⛔ ${escapeHTML(r.integrity.reason)}`);
  if (notInJournal.length || r.unknownBooked.length) lines.push(`<i>Fix a missing signature with <code>/skim adopt &lt;signature&gt;</code> (the chain must show it).</i>`);
  return lines.join("\n");
}

// ─── /skim address (2026-11-27): set / re-set the destination from Telegram ─────────────
// Two steps (code, 10 min, 3 tries), then a hold (24 h; .env may lengthen it) during which no
// skim is proposed, confirmed or sent. The bot never echoes a full address: masked only.
/** What the apply must refuse on (flow flags + the send lock). */
function skimAddressBusy() {
  return { sendInFlight: _skimSendInFlight || isSkimSendInProgress(), confirmInFlight: _skimFlow.state.confirmInFlight, proposeInFlight: _skimFlow.state.proposeInFlight };
}

// Test seam only (test/skim-destination-e2e.test.js): capture the /skim replies and stub the
// connection used by the address check. Production never sets it.
const _skimTestHooks = { send: null, conn: null };
/** Every reply of the /skim text handler goes through here (sanitised; 8…8 survives, a full address does not). */
function skimReply(text) {
  const t = maskAddressesIn(text);
  return _skimTestHooks.send ? Promise.resolve(_skimTestHooks.send(t, null)) : sendHTML(t);
}
function skimReplyButtons(text, keyboard) {
  const t = maskAddressesIn(text);
  return _skimTestHooks.send ? Promise.resolve(_skimTestHooks.send(t, keyboard)) : sendHTMLWithButtons(t, keyboard);
}
let _lastSkimAddressRun = null;

const _skimAddressCommands = createSkimAddressCommands({
  store: _skimAddressChanges,
  getDestination: () => getSkimDestination(),
  getEnvDestination: () => getEnvSkimDestination(),
  checkCandidate: (raw) => checkSkimAddressCandidate(raw, _skimTestHooks.conn ? { conn: _skimTestHooks.conn } : {}),
  apply: (change) => applySkimDestinationChange(change, { busy: skimAddressBusy(), cancelProposal: () => _skimProposals.clear() }),
  verify: () => applySkimDestinationVerified(),
  holdHours: () => skimAddressHoldHours(process.env),
  testTransferSol: () => currentTestTransferSol(),
  log,
});

/** /skim address …: off the Telegram loop (the set path reads the chain). Returns the run (tests await it). */
function handleSkimAddressCommand(arg) {
  return Promise.resolve().then(async () => {
    for (const text of await _skimAddressCommands.handle(arg)) await skimReply(text).catch(() => {});
  }).catch((e) => log("skim_error", `[SKIM] address failed: ${maskAddressesIn(e.message)}`));
}

/** For tests only: the /skim text handler with its reply sink and stubbed connection. */
export const _skimTestApi = {
  handleSkimTextCommand,
  setHooks: (h = {}) => Object.assign(_skimTestHooks, h),
  lastAddressRun: () => _lastSkimAddressRun,
  addressChanges: _skimAddressChanges,
};

/**
 * Text /skim commands — handled directly (never the LLM / tool executor) and BEFORE the
 * busy queue, so off / cancel / confirm act at once. Returns true when it handled `text`.
 */
async function handleSkimTextCommand(text, msg) {
  if (!isSkimCommandText(text)) return false;
  const rawSub = skimCommandArgs(text);
  const sub = rawSub.toLowerCase();

  // R5: the private-chat shape check for every subcommand except the read-only status card /
  // journal check and the safe direction (off, cancel, address cancel). Gate key = the first
  // word ("journal check" and "address cancel" whole).
  const gateKey = skimGateKey(sub);
  const gate = skimCommandGate(gateKey, msg);
  if (gate) {
    log("skim_warn", `[SKIM] /skim ${skimGateLogName(gateKey)} refused: ${gate}`);
    await skimReply(`❌ ${escapeHTML(gate)}`).catch(() => {});
    return true;
  }

  if (sub === "on" || sub === "off") {
    let r;
    try { r = setSkimSettingFromTelegram("enabled", sub); } catch (e) { r = { ok: false, error: e.message }; }
    await skimReply(skimSettingReply(r)).catch(() => {});
    return true;
  }

  if (sub === "cancel") {
    await skimReply(`✖️ <b>Skim cancel</b>: ${stopSkim("cancelled by the operator")}.`).catch(() => {});
    return true;
  }

  if (sub === "address" || sub.startsWith("address ")) {
    _lastSkimAddressRun = handleSkimAddressCommand(rawSub.replace(/^address\s*/i, "").trim());
    return true;
  }

  const setMatch = /^set\s+(\S+)\s+(\S+)$/i.exec(rawSub);
  if (setMatch) {
    let r;
    try { r = setSkimSettingFromTelegram(setMatch[1], setMatch[2]); } catch (e) { r = { ok: false, error: e.message }; }
    await skimReply(skimSettingReply(r)).catch(() => {});
    return true;
  }

  if (sub === "now") {
    await skimReply("⏳ <b>Checking profit and capital…</b>").catch(() => {});
    startSkimPropose("command", (t, k) => skimReplyButtons(t, k).catch(() => {}));
    return true;
  }

  const confirmMatch = /^confirm\s+([0-9a-f]{4,16})$/i.exec(sub);
  if (confirmMatch) {
    await skimReply(`⏳ <b>Checking the skim again before sending…</b> (<code>/skim cancel</code> stops it)`).catch(() => {});
    startSkimConfirm(confirmMatch[1], msg, "command", (t) => skimReply(t).catch(() => {}));
    return true;
  }

  const resolveMatch = /^resolve\s+([1-9A-HJ-NP-Za-km-z]{64,90})\s+(landed|failed)$/i.exec(rawSub);
  if (resolveMatch) {
    const shape = skimCommandRefusal(msg);
    if (shape) { await skimReply(`❌ ${escapeHTML(shape)}`).catch(() => {}); return true; }
    runSkimDetached("resolve", async () => {
      const r = await operatorResolveSkim(resolveMatch[1], resolveMatch[2].toLowerCase());
      await skimReply(r.ok ? `✅ Skim <code>${escapeHTML(maskSkimSig(resolveMatch[1]))}</code> recorded as <b>${r.verdict}</b> (the chain agrees).` : `❌ <b>Not recorded</b>: ${escapeHTML(r.error)}`).catch(() => {});
    });
    return true;
  }

  const adoptMatch = /^adopt\s+([1-9A-HJ-NP-Za-km-z]{64,90})$/i.exec(rawSub);
  if (adoptMatch) {
    const shape = skimCommandRefusal(msg);
    if (shape) { await skimReply(`❌ ${escapeHTML(shape)}`).catch(() => {}); return true; }
    runSkimDetached("adopt", async () => {
      const r = await operatorAdoptSkim(adoptMatch[1]);
      await skimReply(r.ok ? `✅ Skim <code>${escapeHTML(maskSkimSig(adoptMatch[1]))}</code> journaled as <b>${r.verdict}</b> ${fmtSkimSol(r.amountSol)} (chain-verified).` : `❌ <b>Not adopted</b>: ${escapeHTML(r.error)}`).catch(() => {});
    });
    return true;
  }

  if (sub === "journal check" || sub === "journal") {
    await skimReply(formatSkimJournalReport(skimJournalReport())).catch(() => {});
    return true;
  }

  // Default: the status card (off the Telegram loop, coalesced)
  startSkimStatusCard((t, k) => skimReplyButtons(t, k).catch(() => {}));
  return true;
}

function formatHelpText() {
  return [
    "📋 <b>Meridian Command Center</b>",
    "",
    "📊 <b>Portfolio &amp; Monitoring</b>",
    "• <code>/manage</code> — Interactive position control buttons",
    "• <code>/orders</code> — Meteora limit orders: cancel / withdraw (menu)",
    "• <code>/runup</code> — Run-up entries that are not settled yet",
    "• <code>/positions</code> — List open positions &amp; status",
    "• <code>/status</code> — Wallet + positions snapshot",
    "• <code>/wallet</code> — Balance, sizing &amp; baseline metrics",
    "• <code>/pool &lt;n&gt;</code> — Detailed info for one open position",
    "• <code>/health</code> — System health check &amp; telemetry",
    "• <code>/briefing</code> — 24h market &amp; portfolio briefing",
    "",
    "⚙️ <b>Position Management</b>",
    "• <code>/close &lt;n&gt;</code> — Safely close position by number",
    "• <code>/rebalance &lt;n&gt; [strat]</code> — Rebalance bins (≤70 bins)",
    "• <code>/hold &lt;n|pair&gt;</code> — Operator HOLD (disable auto-exits)",
    "• <code>/unhold &lt;n|pair&gt;</code> — Resume autonomous management",
    "• <code>/adopt</code> — Adopt on-chain manual LP position",
    "• <code>/closeall</code> — Close all active positions",
    "• <code>/set &lt;n&gt; &lt;note&gt;</code> — Set custom instructions",
    "• <code>/agent on|off|status</code> — Position agent · <code>/why &lt;n&gt;</code> its last decisions",
    "• <code>/unset &lt;n&gt;</code> — Clear custom instructions",
    "",
    "🔍 <b>Screening &amp; Discovery</b>",
    "• <code>/screen</code> — Run live candidate screening",
    "• <code>/candidates</code> — View latest screened pools",
    "• <code>/deploy &lt;n&gt;</code> — Deploy candidate by number",
    "• <code>/cri &lt;mint|n&gt;</code> — Cluster risk &amp; smart money audit",
    "• <code>/timing</code> — Deploy-timing profile by hour",
    "• <code>/exits</code> — Exit quality &amp; probe performance",
    "• <code>/maxhold</code> — Max-hold counterfactual &amp; evolver verdict",
    "",
    "🛠️ <b>Config &amp; Controls</b>",
    "• <code>/config</code> — Active configuration overview",
    "• <code>/llm</code> — LLM status (Claude / fallback)",
    "• <code>/settings</code> — Interactive settings menu",
    "• <code>/setcfg &lt;key&gt; &lt;val&gt;</code> — Update runtime parameter",
    "• <code>/skim [on|off|now|confirm &lt;id&gt;|cancel|set &lt;name&gt; &lt;value&gt;|resolve &lt;sig&gt; landed|failed|adopt &lt;sig&gt;|journal check]</code> — Profit skimmer: status, on/off, propose, confirm, stop a running confirm, settings (target, min, perskim, daily, reserve, interval), resolve a stuck skim / adopt an unknown one (the chain must agree), journal check (read-only)",
    "• <code>/skim address [&lt;address&gt;|confirm &lt;code&gt;|reset|verified|cancel]</code> — Skim destination: show, set (two steps, then no skim for 24 h, then one minimum-size test transfer), back to .env, mark verified after the test transfer arrived, drop a pending change",
    "• <code>/pause</code> | <code>/resume</code> — Pause/resume cron loops",
    "• <code>/hive</code> | <code>/hive pull</code> — HiveMind sync status",
    "",
    "🤖 <b>Agent &amp; System</b>",
    "• <code>/agy &lt;prompt&gt;</code> — Google Antigravity session",
    "• <code>/sessions</code> — List/resume past Agy sessions",
    "• <code>/gitstatus</code> — Git repo sync status",
    "• <code>/gitpull [force]</code> — Pull updates &amp; restart",
    "• <code>/restart</code> — Restart PM2 daemon",
    "• <code>/sync</code> — Trigger manual repo sync check",
  ].join("\n");
}

async function runDeterministicScreen(limit = 5) {
  const top = await getTopCandidates({ limit });
  const candidates = (top?.candidates || top?.pools || []).slice(0, limit);
  setLatestCandidates(candidates);
  if (candidates.length > 0) {
    return formatCandidatesList(candidates, { title: "Top Candidates" });
  }
  const examples = (top?.filtered_examples || []).slice(0, 3)
    .map((entry) => `• <b>${escapeHTML(entry.name)}:</b> <i>${escapeHTML(entry.reason)}</i>`)
    .join("\n");
  return examples
    ? `⚠️ <b>No candidates met screening criteria.</b>\n\n<b>Filtered Examples:</b>\n${examples}`
    : "⚠️ <i>No candidates available right now.</i>";
}

async function deployLatestCandidate(index) {
  const candidate = _latestCandidates[index];
  if (!candidate) {
    throw new Error("Invalid candidate index. Run /screen first.");
  }
  if (_latestCandidates.length === 1) {
    const mint = candidate.base?.mint || candidate.base_mint || null;
    const [smartWallets, narrative, tokenInfo] = await Promise.allSettled([
      checkSmartWalletsOnPool({ pool_address: candidate.pool }),
      mint ? getTokenNarrative({ mint }) : Promise.resolve(null),
      mint ? getTokenInfo({ query: mint }) : Promise.resolve(null),
    ]);
    const context = {
      pool: candidate,
      sw: smartWallets.status === "fulfilled" ? smartWallets.value : null,
      n: narrative.status === "fulfilled" ? narrative.value : null,
      ti: tokenInfo.status === "fulfilled" ? tokenInfo.value?.results?.[0] : null,
    };
    const skipReason = getLoneCandidateSkipReason(context);
    if (skipReason) {
      appendDecision({
        type: "no_deploy",
        actor: "SCREENER",
        summary: "Single cached candidate skipped",
        reason: skipReason,
        pool: candidate.pool,
        pool_name: candidate.name,
      });
      throw new Error(`NO DEPLOY: only cached candidate ${candidate.name} is not worth deploying — ${skipReason}`);
    }
  }
  const deployAmount = computeDeployAmount((await getWalletBalances()).sol);
  const binsBelow = computeBinsBelow(candidate.volatility);
  const result = await executeTool("deploy_position", {
    pool_address: candidate.pool,
    amount_y: deployAmount,
    strategy: config.strategy.strategy,
    bins_below: binsBelow,
    bins_above: 0,
    pool_name: candidate.name,
    base_mint: candidate.base?.mint || candidate.base_mint || null,
    bin_step: candidate.bin_step,
    base_fee: candidate.base_fee,
    volatility: candidate.volatility,
    fee_tvl_ratio: candidate.fee_active_tvl_ratio ?? candidate.fee_tvl_ratio,
    organic_score: candidate.organic_score,
    initial_value_usd: candidate.tvl ?? candidate.active_tvl ?? null,
  }, { defaultRange: true }); // the operator chose the pool; the bins above are the formula's (runup-entry.js)
  if (result?.success === false || result?.error) {
    throw new Error(result.error || "Deploy failed");
  }
  return { result, candidate, deployAmount, binsBelow };
}

function appendHistory(userMsg, assistantMsg) {
  sessionHistory.push({ role: "user", content: userMsg });
  sessionHistory.push({ role: "assistant", content: assistantMsg });
  // Trim to last MAX_HISTORY messages
  if (sessionHistory.length > MAX_HISTORY) {
    sessionHistory.splice(0, sessionHistory.length - MAX_HISTORY);
  }
}

function refreshPrompt() {
  if (!_ttyInterface) return;
  _ttyInterface.setPrompt(buildPrompt());
  _ttyInterface.prompt(true);
}

// ─── Google Antigravity Session Management ──────────────────────
let _agySessionActive = false;
let _agyLastResponse = "";
let _agyActiveConversationId = null;
let _agyLastActiveTime = 0;
const AGY_SESSION_TIMEOUT = 24 * 60 * 60 * 1000; // 24 hours (1 day)

function checkAgySessionTimeout() {
  if (_agySessionActive && Date.now() - _agyLastActiveTime > AGY_SESSION_TIMEOUT) {
    _agySessionActive = false;
    _agyLastResponse = "";
    _agyActiveConversationId = null;
    log("telegram", "Google Antigravity session timed out after 24 hours of inactivity.");
    sendMessage("🚪 *Agy session closed* due to 24-hour inactivity timeout.", "Markdown").catch(() => {});
  }
}

async function getAgyConversationHistory(conversationId) {
  const path = await import("path");
  const os = await import("os");
  const fs = await import("fs");
  const transcriptPath = path.join(
    os.homedir(),
    `.gemini/antigravity-cli/brain/${conversationId}/.system_generated/logs/transcript.jsonl`
  );
  if (!fs.existsSync(transcriptPath)) return "";
  try {
    const lines = fs.readFileSync(transcriptPath, "utf8").trim().split("\n");
    let history = "";
    for (const line of lines) {
      if (!line) continue;
      const step = JSON.parse(line);
      if (step.source === "MODEL" && step.type === "PLANNER_RESPONSE" && step.content) {
        if (history) history += "\n";
        history += step.content.trim();
      }
    }
    return history.trim();
  } catch (e) {
    console.error("Failed to parse transcript history:", e.message);
    return "";
  }
}

async function getAgyConversations() {
  const path = await import("path");
  const os = await import("os");
  const fs = await import("fs");
  const convsDir = path.join(os.homedir(), ".gemini/antigravity-cli/conversations");
  if (!fs.existsSync(convsDir)) return [];
  
  try {
    const files = fs.readdirSync(convsDir)
      .filter(f => f.endsWith(".db"))
      .map(f => {
        const id = f.replace(".db", "");
        const stat = fs.statSync(path.join(convsDir, f));
        return { id, mtime: stat.mtime };
      })
      .sort((a, b) => b.mtime - a.mtime)
      .slice(0, 5); // top 5
    
    const list = [];
    for (const item of files) {
      const transcriptPath = path.join(
        os.homedir(),
        `.gemini/antigravity-cli/brain/${item.id}/.system_generated/logs/transcript.jsonl`
      );
      let preview = "No prompt found";
      if (fs.existsSync(transcriptPath)) {
        try {
          const firstLine = fs.readFileSync(transcriptPath, "utf8").split("\n")[0];
          if (firstLine) {
            const step = JSON.parse(firstLine);
            if (step.content) {
              // Strip off system instruction block if present in preview
              let content = step.content.trim();
              if (content.startsWith("[SYSTEM INSTRUCTION]")) {
                const endTag = "[END OF SYSTEM INSTRUCTION]";
                const idx = content.indexOf(endTag);
                if (idx !== -1) {
                  content = content.substring(idx + endTag.length).trim();
                }
              }
              preview = content.slice(0, 35) + (content.length > 35 ? "..." : "");
            }
          }
        } catch {}
      }
      list.push({
        id: item.id,
        mtime: item.mtime,
        preview
      });
    }
    return list;
  } catch (e) {
    console.error("Failed to read agy conversations:", e.message);
    return [];
  }
}

// ─── Block Splitting Helper ──────────────────────────────────────
// Paginate text into chunks of ≤ AGY_PAGE_CHARS, preferring line boundaries so no
// single Telegram message exceeds the 4096-char cap. A lone over-long line is
// hard-split. Conservative size leaves room for markdown→HTML expansion + footer.
const AGY_PAGE_CHARS = 3500;
function paginateForTelegram(text, max = AGY_PAGE_CHARS) {
  const out = [];
  let cur = "";
  for (const rawLine of String(text).split("\n")) {
    let line = rawLine;
    // Hard-split a single line longer than the page size.
    while (line.length > max) {
      if (cur) { out.push(cur); cur = ""; }
      out.push(line.slice(0, max));
      line = line.slice(max);
    }
    if (cur && cur.length + line.length + 1 > max) {
      out.push(cur);
      cur = line;
    } else {
      cur = cur ? `${cur}\n${line}` : line;
    }
  }
  if (cur) out.push(cur);
  return out.length ? out : [""];
}

async function runAgyCommand(promptText, isContinuation, releaseBusy = () => {}) {
  let args = ["--dangerously-skip-permissions", "--print"];
  
  if (isContinuation && _agyActiveConversationId) {
    args.push("--conversation", _agyActiveConversationId);
  }
  
  let finalPrompt = promptText;
  if (!isContinuation) {
    // System runtime rules to prevent interactive tool errors
    const sysInstruction = 
      "[SYSTEM INSTRUCTION]\n" +
      "=== SYSTEM RUNTIME RULES ===\n" +
      "1. This is a non-interactive CLI wrapper. The stdin is ignored and the output is streamed to a chat interface.\n" +
      "2. DO NOT use the `ask_question` or `ask_permission` tools. Calling them will result in an immediate execution error.\n" +
      "3. If you need clarification, require confirmation, or want to ask the user a question, simply output the question as plain text in your final response. The user will reply in the chat to continue the conversation.\n" +
      "4. The active project workspace is `/opt/meridian`. Limit all file reads, writes, and grep searches to `/opt/meridian`. DO NOT search or view files outside `/opt/meridian` (such as in `/home/angga` or `/home/angga/Repos`).\n" +
      "[END OF SYSTEM INSTRUCTION]\n\n";
    finalPrompt = sysInstruction + promptText;
  }

  args.push(finalPrompt);

  const typingIndicator = createTypingIndicator();

  const { spawn } = await import("child_process");
  
  // Clean environment to use user's keyring credentials / Ultra plan quota
  const cleanEnv = { ...process.env };
  delete cleanEnv.GEMINI_API_KEY;
  delete cleanEnv.LLM_API_KEY;
  delete cleanEnv.LLM_FALLBACK_API_KEY;
  delete cleanEnv.LLM_FALLBACK_BASE_URL;

  const child = spawn("/home/angga/.local/bin/agy", args, {
    cwd: REPO_ROOT,
    env: cleanEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });

  let stdoutBuffer = "";
  let stderrBuffer = "";
  
  let currentStep = "Initializing...";
  let stepCount = 0;
  const stepSummary = [];
  const startTime = Date.now();

  // Rolling + spillover pages: pages[i] = { messageId, text }. The last page is
  // the live bubble (edited each tick); earlier pages are frozen once full.
  const pages = [];

  function formatToolName(rawName) {
    const mapped = {
      ReadFile: "Read File",
      ViewFile: "Read File",
      WriteFile: "Write File",
      WriteToFile: "Create File",
      ReplaceFileContent: "Modify File",
      GrepSearch: "Grep Search",
      SearchWeb: "Web Search",
      RunCommand: "Execute Command",
      InvokeSubagent: "Invoke Subagent",
    };
    return mapped[rawName] || rawName.replace(/_/g, " ");
  }

  function parseStderr(chunk) {
    const lines = chunk.split("\n");
    for (const line of lines) {
      if (line.includes("Starting conversation update stream")) {
        currentStep = "Starting agent loop...";
      } else if (line.includes("Auto-approving tool confirmation") || line.includes("approved=true")) {
        const match = line.match(/confirmation:\s*\"([^\"]+)\"/i) || line.match(/type=\*[a-zA-Z0-9_]+\.?([a-zA-Z0-9_]+)/i);
        let toolName = match ? match[1] : "tool";
        if (toolName.startsWith("Step_")) toolName = toolName.substring(5);
        
        const cleanName = formatToolName(toolName);
        if (!stepSummary.includes(`✅ ${cleanName}`)) {
          stepSummary.push(`✅ ${cleanName}`);
          stepCount++;
        }
        currentStep = `Step ${stepCount}: Executed ${cleanName}`;
      } else if (line.includes("error executing cascade step")) {
        currentStep = "Step execution error";
      } else {
        if (line.includes("grep_search") || line.includes("GREP_SEARCH")) {
          currentStep = "Searching codebase...";
        } else if (line.includes("view_file") || line.includes("ViewFile")) {
          currentStep = "Reading file...";
        } else if (line.includes("run_command") || line.includes("RunCommand")) {
          currentStep = "Running terminal command...";
        } else if (line.includes("search_web")) {
          currentStep = "Searching the web...";
        } else if (line.includes("read_url_content")) {
          currentStep = "Fetching URL content...";
        } else if (line.includes("write_to_file") || line.includes("replace_file_content") || line.includes("multi_replace_file_content")) {
          currentStep = "Saving file modifications...";
        }
      }
    }
  }

  // Render the current output across rolling pages. Only the last page carries the
  // live footer; earlier pages are frozen (body only). Edits are by stored id, so
  // streaming new lines just replaces the live bubble's content (spilling into a
  // fresh bubble when a page fills) rather than spamming a bubble per chunk.
  let rendering = false;
  async function render(isFinal = false) {
    if (rendering) return;
    rendering = true;
    try {
      let clean = stripThink(stdoutBuffer).trim();
      if (isContinuation && _agyLastResponse && clean.startsWith(_agyLastResponse)) {
        clean = clean.substring(_agyLastResponse.length).trim();
      }
      if (!clean) return; // nothing to show yet (or no new content) — close handles empties

      const chunks = paginateForTelegram(clean);
      const elapsed = Math.round((Date.now() - startTime) / 1000);
      const listStr = stepSummary.length > 0 ? stepSummary.join(" | ") : "Thinking";
      const footer = isFinal
        ? `\n\n<tg-spoiler>⚡ [${listStr} — Completed in ${elapsed}s]</tg-spoiler>`
        : `\n\n<tg-spoiler>⚡ [${listStr} — ${currentStep} (${elapsed}s)]</tg-spoiler>`;

      for (let i = 0; i < chunks.length; i++) {
        const isLive = i === chunks.length - 1;
        const body = markdownToTelegramHTML(chunks[i]);
        const wantText = (isLive ? body + footer : body).slice(0, 4096);

        if (!pages[i]) {
          // New page → send a fresh bubble (this records the cross-process marker
          // via postTelegram, so the management cycle starts a new bubble after us).
          const init = (i === 0 && isContinuation && _agyActiveConversationId)
            ? `⏳ <i>Antigravity thinking…</i> (resuming <code>${_agyActiveConversationId.slice(0, 8)}…</code>)`
            : `⏳ <i>Antigravity thinking…</i>`;
          const sent = await sendHTML(init);
          pages[i] = { messageId: sent?.result?.message_id ?? null, text: null };
        }
        if (pages[i].messageId && pages[i].text !== wantText) {
          await editMessage(wantText, pages[i].messageId, "HTML").catch(() => {});
          pages[i].text = wantText;
        }
      }
    } finally {
      rendering = false;
    }
  }

  child.stdout.on("data", (chunk) => {
    stdoutBuffer += chunk.toString();
  });

  child.stderr.on("data", (chunk) => {
    const text = chunk.toString();
    stderrBuffer += text;
    parseStderr(text);
  });

  const updateTimer = setInterval(() => { render(false).catch(() => {}); }, 1500);

  // `busy` (this command's hold only) is released on the child's 'exit', 'error' or 'close' — 'close'
  // waits for every stdio pipe, which a grandchild that inherited stdout can keep open — and at the
  // latest when the 5-minute kill timeout fires (busy-flag.js bindChildHold; release is idempotent).
  const childHold = bindChildHold(child, releaseBusy, {
    timeoutMs: 300000,
    onTimeout: () => {
      child.kill("SIGKILL");
      if (updateTimer) clearInterval(updateTimer);
      typingIndicator.stop();
      sendMessage("⚠️ Google Antigravity CLI execution timed out (5 minutes). Process killed.").catch(() => {});
    },
  });

  child.on("error", async (err) => {
    childHold.cancelTimeout();
    if (updateTimer) clearInterval(updateTimer);
    typingIndicator.stop();
    const errMessage = `❌ Process error: ${err.message}`;
    await sendMessage(errMessage).catch(() => {});
  });

  child.on("close", async (code) => {
    childHold.cancelTimeout();
    if (updateTimer) clearInterval(updateTimer);
    typingIndicator.stop();

    // Let any in-flight timer render finish so the final render isn't skipped by
    // the re-entrancy guard.
    for (let i = 0; i < 40 && rendering; i++) await new Promise((r) => setTimeout(r, 50));

    // Render the final state (completed footer). Uses the prior _agyLastResponse to
    // strip the continuation echo — so this MUST run before we overwrite it below.
    await render(true);

    const fullStdout = stripThink(stdoutBuffer).trim();
    let finalResponse = fullStdout;
    if (isContinuation && _agyLastResponse && finalResponse.startsWith(_agyLastResponse)) {
      finalResponse = finalResponse.substring(_agyLastResponse.length).trim();
    }

    if (!finalResponse) {
      if (pages.length === 0) await sendMessage("✅ Executed successfully (no output).").catch(() => {});
      return;
    }

    if (!_agyActiveConversationId) {
      try {
        const list = await getAgyConversations();
        if (list.length > 0) _agyActiveConversationId = list[0].id;
      } catch (err) {
        log("error", `Failed to detect conversation ID: ${err.message}`);
      }
    }

    _agySessionActive = true;
    _agyLastResponse = fullStdout;
    _agyLastActiveTime = Date.now();

    // After a short beat, strip the footer from the live (last) page for a clean read.
    const live = pages[pages.length - 1];
    if (live?.messageId) {
      setTimeout(async () => {
        const chunks = paginateForTelegram(finalResponse);
        const cleanLast = markdownToTelegramHTML(chunks[chunks.length - 1]).slice(0, 4096);
        if (cleanLast && cleanLast !== live.text) {
          await editMessage(cleanLast, live.messageId, "HTML").catch(() => {});
          live.text = cleanLast;
        }
      }, 5000);
    }
  });
}


function isExplicitHoldRequest(text) {
  const value = String(text || "").trim();
  if (!value || /^\/(?:hold|unhold)\b/i.test(value)) return false;
  if (!/\bhold\b/i.test(value)) return false;
  if (/\b(?:until|when|if|after)\b/i.test(value) &&
      !/\b(?:do not|don't|nothing|only claim|no action)\b/i.test(value)) {
    return false;
  }
  return /\b(?:position|lp|set|keep|leave|manage|close|tp|sl|claim|nothing|anything)\b/i.test(value);
}

function matchesTelegramPosition(position, text) {
  const value = String(text || "").toLowerCase();
  return [position?.pair, position?.pool_name, position?.position, position?.pool]
    .filter(Boolean)
    .some((candidate) => value.includes(String(candidate).toLowerCase()));
}

function selectTelegramPosition(positions, selector, text) {
  if (selector) {
    const value = String(selector).trim().toLowerCase();
    if (/^\d+$/.test(value)) {
      const index = Number(value) - 1;
      return index >= 0 && index < positions.length ? positions[index] : null;
    }
    return positions.find((position) =>
      [position?.pair, position?.pool_name, position?.position, position?.pool]
        .filter(Boolean)
        .some((candidate) => String(candidate).toLowerCase() === value)
    ) || null;
  }

  const matches = positions.filter((position) => matchesTelegramPosition(position, text));
  if (matches.length === 1) return matches[0];
  return matches.length === 0 && positions.length === 1 ? positions[0] : null;
}

async function handleTelegramHoldControl(text) {
  const command = String(text || "").trim().match(/^\/(hold|unhold)(?:\s+(.+))?$/i);
  const natural = !command && isExplicitHoldRequest(text);
  if (!command && !natural) return false;

  const holding = natural || command[1].toLowerCase() === "hold";
  const selector = command?.[2]?.trim() || null;
  try {
    const result = await getMyPositions({ force: true });
    const positions = result?.positions || [];
    const position = selectTelegramPosition(positions, selector, text);
    if (!position) {
      const targetHint = positions.length > 1
        ? "Use <code>/positions</code>, then <code>/hold &lt;n&gt;</code> or <code>/unhold &lt;n&gt;</code>."
        : "No matching open position was found.";
      await sendHTML("⚠️ <b>Hold request not applied.</b> " + targetHint).catch(() => {});
      return true;
    }

    const ok = setPositionHold(position.position, holding, text);
    if (!ok) {
      await sendHTML("❌ <b>Hold request failed:</b> position is not tracked locally.").catch(() => {});
      return true;
    }

    const index = positions.indexOf(position) + 1;
    if (holding) {
      await sendHTML(
        `🛡️ <b>Operator HOLD Active</b> · <code>${escapeHTML(position.pair)}</code>\n` +
        `• Automatic exits (TP/SL/trailing/OOR) disabled\n` +
        `• Autonomous fee claims remain enabled\n\n` +
        `<i>Clear with <code>/unhold ${index}</code> or <code>/unset ${index}</code>.</i>`
      ).catch(() => {});
    } else {
      await sendHTML(
        `▶️ <b>Automatic Management Resumed</b> · <code>${escapeHTML(position.pair)}</code>\n` +
        `• Autonomous TP, SL, trailing, and OOR monitors re-armed\n` +
        `• Existing notes/instructions kept (clear with <code>/unset ${index}</code> if needed)`
      ).catch(() => {});
    }
  } catch (error) {
    await sendHTML("❌ <b>Hold request failed:</b> <code>" + escapeHTML(error.message) + "</code>").catch(() => {});
  }
  return true;
}

/**
 * The message loop's entry. With the always-on poller the loop goes on as soon as a free-text turn has begun, so the
 * next message or button is handled while the model still thinks (and a second question is asked beside the first).
 */
function handleTelegramMessage(msg) {
  if (!_alwaysOn) return telegramHandler(msg);
  return new Promise((resolve, reject) => { telegramHandler(msg, { onTurn: resolve }).then(resolve, reject); });
}

async function telegramHandler(msg, { drained = false, queuedAt = null, onTurn = null } = {}) {
  const text = msg?.text?.trim();
  if (!text) return;

  // Check timeout on incoming messages
  checkAgySessionTimeout();

  // Handle agy session resumption callback
  if (msg?.isCallback && text.startsWith("resumeagy:")) {
    try {
      const convId = text.substring(10).trim();
      _agySessionActive = true;
      _agyActiveConversationId = convId;
      _agyLastActiveTime = Date.now();
      await answerCallbackQuery(msg.callbackQueryId, "Resuming session...").catch(() => {});
      
      _agyLastResponse = await getAgyConversationHistory(convId);
      
      await sendMessage(`✅ *Google Antigravity Session Resumed*\nID: \`${convId}\`\n\nYou are now in a two-way chat session. Send any message directly to the agent. Type \`/exit\` to end.`, "Markdown");
    } catch (e) {
      await answerCallbackQuery(msg.callbackQueryId, `Error: ${e.message}`).catch(() => {});
      await sendMessage(`❌ Failed to resume session: ${e.message}`);
    }
    return;
  }

  // Auto-route non-command messages if session is active
  if (_agySessionActive && !msg.isCallback && !text.startsWith("/")) {
    const releaseBusy = _busyFlag.take("agy");
    _agyLastActiveTime = Date.now();
    // Released by the child's 'error' / 'close' handler, or here when runAgyCommand rejects before
    // the child exists (an async function never throws synchronously, so a try/catch caught nothing).
    runAgyCommand(text, true, releaseBusy).catch((e) => {
      sendMessage(`Error: ${e.message}`).catch(() => {});
      releaseBusy();
    });
    return;
  }

  if (_pendingInput && !msg.isCallback && !text.startsWith("/")) {
    // Reply to a settings ✏ prompt: parsed, checked and sent through update_config in
    // settings-menu.js (one attempt; a refused value needs a new tap on ✏). Only a text sent
    // AFTER the prompt and within 5 min is the value: an expired prompt is dropped, and a text
    // queued before the prompt (bot busy) keeps the prompt and is handled as a normal message.
    const verdict = pendingInputVerdict(_pendingInput, msg);
    if (verdict === "expired") _pendingInput = null;
    if (verdict === "accept") {
      const pending = _pendingInput;
      _pendingInput = null;
      try {
        await handleSettingsInput(pending, text, settingsMenuDeps());
      } catch (e) {
        await sendMessage(`Settings error: ${e.message}`).catch(() => {});
      }
      return;
    }
  }
  if (msg?.isCallback && text.startsWith("cfg:")) {
    try {
      await applySettingsMenuCallback(msg);
    } catch (e) {
      await answerCallbackQuery(msg.callbackQueryId, e.message).catch(() => {});
    }
    return;
  }
  if (msg?.isCallback && text.startsWith("relcb:")) {
    try {
      const parts = text.split(":");
      const type = parts[1];
      const address = parts[2];
      
      const { releaseCooldown } = await import("./pool-memory.js");
      const released = releaseCooldown({ type, address });
      
      if (released) {
        await answerCallbackQuery(msg.callbackQueryId, "Cooldown released!").catch(() => {});
        await editMessage(`✅ Released ${type} cooldown for address: \`${address}\``, msg.messageId);
      } else {
        await answerCallbackQuery(msg.callbackQueryId, "Cooldown not found or already released.").catch(() => {});
      }
    } catch (e) {
      await answerCallbackQuery(msg.callbackQueryId, `Error: ${e.message}`).catch(() => {});
      await sendMessage(`❌ Failed to release cooldown: ${e.message}`);
    }
    return;
  }
  if (msg?.isCallback && text.startsWith("pos:")) {
    try {
      await handlePositionMenuCallback(msg);
    } catch (e) {
      await answerCallbackQuery(msg.callbackQueryId, e.message).catch(() => {});
    }
    return;
  }
  if (msg?.isCallback && text.startsWith("skim:")) {
    try {
      await handleSkimMenuCallback(msg);
    } catch (e) {
      await answerCallbackQuery(msg.callbackQueryId, e.message).catch(() => {});
    }
    return;
  }
  if (msg?.isCallback && text.startsWith("burn:")) {
    try {
      await handleBurnMenuCallback(msg);
    } catch (e) {
      await answerCallbackQuery(msg.callbackQueryId, e.message).catch(() => {});
    }
    return;
  }
  if (msg?.isCallback && text.startsWith("ord:")) {
    try {
      await handleOrdersMenuCallback(msg);
    } catch (e) {
      await answerCallbackQuery(msg.callbackQueryId, e.message).catch(() => {});
    }
    return;
  }
  if (text === "/orders") {
    await showOrdersMenu().catch((e) => sendHTML(`❌ <b>Orders error:</b> <code>${escapeHTML(e.message)}</code>`).catch(() => {}));
    return;
  }
  if (/^\/runup(\s|$)/i.test(text)) { // unsettled run-up entries; "clear <id>" forgets one (operator only, no tool)
    await sendMessage(runupPendingText(text.slice("/runup".length))).catch(() => {});
    return;
  }
  if (text === "/burn") {
    await showBurnMenu().catch((e) => sendHTML(`❌ <b>Burner error:</b> <code>${escapeHTML(e.message)}</code>`).catch(() => {}));
    return;
  }
  if (text === "/manage" || text === "/control") {
    await showPositionsMenu().catch((e) => sendHTML(`❌ <b>Manager error:</b> <code>${escapeHTML(e.message)}</code>`).catch(() => {}));
    return;
  }
  if (text === "/settings" || text === "/menu" || text === "/configmenu") {
    await showSettingsMenu().catch((e) => sendMessage(`Settings error: ${e.message}`).catch(() => {}));
    return;
  }
  if (await handleTelegramHoldControl(text)) {
    return;
  }
  // /skim acts at once like its buttons (off / cancel must reach a running confirm) — N6.
  if (await handleSkimTextCommand(text, msg)) {
    return;
  }
  if (await handleAgentTextCommand(text, msg)) {
    return;
  }
  // A NEW message never overtakes queued ones (FIFO); a message the drainer is delivering passes this clause.
  // With the always-on poller nothing is queued: a cycle or another question never holds up the chat, and what a
  // command would do to the wallet waits by itself for what conflicts (wallet-ops.js).
  if (!_alwaysOn && (_managementBusy || _screeningBusy || busy || (!drained && _telegramQueue.length > 0))) {
    _exitRulesShadow?.kept("chat", _managementBusy ? "management cycle" : _screeningBusy ? "screening cycle" : "chat or a close");
    if (drained && Number.isFinite(queuedAt)) {
      // A drained message that meets a busy flag in the window before this gate goes back to the FRONT with its
      // original age: no cap (it was already counted), no second notice (its 'Running' notice is sent again when it really runs).
      _telegramQueue.unshift({ msg, queuedAt });
      return;
    }
    if (_telegramQueue.length < 5) {
      _telegramQueue.push({ msg, queuedAt: Date.now() });
      sendMessage(`⏳ Queued (${_telegramQueue.length} in queue): "${skimSafeLogText(text).slice(0, 60)}"`).catch(() => {});
      requestTelegramQueueDrain(); // nothing may be left behind when the bot is already free
    } else {
      sendMessage("Queue is full (5 messages). Wait for the agent to finish.").catch(() => {});
    }
    return;
  }

  if (text === "/briefing") {
    try {
      const briefing = await generateBriefing();
      await sendHTML(briefing);
    } catch (e) {
      await sendMessage(`Error: ${e.message}`).catch(() => {});
    }
    return;
  }

  if (text === "/exit" || text === "/done") {
    _agySessionActive = false;
    _agyLastResponse = "";
    _agyActiveConversationId = null;
    await sendMessage("🚪 *Google Antigravity Session Closed.*\nBack to normal Meridian bot control.", "Markdown");
    return;
  }

  if (text === "/sessions") {
    try {
      const list = await getAgyConversations();
      if (list.length === 0) {
        await sendMessage("No previous Google Antigravity sessions found.");
        return;
      }
      const inlineKeyboard = list.map((item, i) => {
        const label = `${i + 1}. ${item.preview}`;
        return [{
          text: label,
          callback_data: `resumeagy:${item.id}`
        }];
      });
      await sendMessageWithButtons("Select a Google Antigravity session to resume:", inlineKeyboard);
    } catch (e) {
      await sendMessage(`Failed to fetch sessions: ${e.message}`);
    }
    return;
  }

  if (text.startsWith("/agy ") || text === "/agy") {
    const promptText = text.substring(4).trim();
    if (!promptText) {
      await sendMessage("Usage: /agy <prompt>");
      return;
    }

    const isNew = promptText.startsWith("new ") || promptText.startsWith("reset ");
    let actualPrompt = promptText;
    if (isNew) {
      actualPrompt = promptText.substring(promptText.indexOf(" ") + 1).trim();
      _agySessionActive = false;
      _agyLastResponse = "";
      _agyActiveConversationId = null;
    }

    const releaseBusy = _busyFlag.take("agy");
    const isContinuation = _agySessionActive && _agyActiveConversationId !== null;
    // Released by the child's 'error' / 'close' handler, or here when runAgyCommand rejects.
    runAgyCommand(actualPrompt, isContinuation, releaseBusy).catch((e) => {
      sendMessage(`Error: ${e.message}`).catch(() => {});
      releaseBusy();
    });
    return;
  }

  if (text === "/help") {
    await sendHTML(formatHelpText()).catch(() => {});
    return;
  }

  if (text === "/llm") {
    await sendHTML(formatLlmStatusReport(config.llm)).catch(() => {});
    return;
  }

  if (text === "/health") {
    try {
      const { getTelemetrySummary } = await import("./error-telemetry.js");
      const { getRpcHealthReport, getRpcTelemetrySnapshot } = await import("./tools/rpc.js");
      const telemetry = getTelemetrySummary();
      const rpcReport = getRpcHealthReport().map(r => `  ${r.status} ${r.pool}/${r.url}: ${r.avgLatencyMs}ms (${r.errorRate} err)`).join("\n");
      const rpcMetrics = getRpcTelemetrySnapshot({ kind: "wire" }).slice(0, 10)
        .map(r => `  ${r.kind}/${r.transport} ${r.pool}/${r.method}: ${r.requests} req, ${r.attempts} attempts, ${r.retries} retries, ${r.inFlight} in-flight, ${r.avgLatencyMs}ms avg`)
        .join("\n") || "  No RPC calls recorded yet";

      const mem = process.memoryUsage();
      const heapUsed = Math.round(mem.heapUsed / 1024 / 1024);
      const heapTotal = Math.round(mem.heapTotal / 1024 / 1024);

      const healthMsg = [
        `📊 <b>System Health Check</b>`,
        ``,
        `💻 <b>Resource Usage:</b>`,
        `  Heap Used: ${heapUsed} MB / ${heapTotal} MB`,
        `  Uptime: ${Math.round(process.uptime() / 60)} minutes`,
        ``,
        `🌐 <b>RPC Endpoints Status:</b>`,
        rpcReport,
        ``,
        `📈 <b>RPC Method Counters:</b>`,
        rpcMetrics,
        ``,
        `⚠️ <b>Error Telemetry:</b>`,
        telemetry
      ].join("\n");
      await sendHTML(healthMsg).catch(() => {});
    } catch (e) {
      await sendHTML(`❌ <b>Health check error:</b> <code>${escapeHTML(e.message)}</code>`).catch(() => {});
    }
    return;
  }

  if (text === "/wallet" || text === "/status") {
    try {
      const [wallet, positions] = await Promise.all([getWalletBalances(), getMyPositions({ force: true })]);
      const suffix = text === "/status" && positions.total_positions
        ? `\n\nUse <b>/positions</b> for the numbered list.`
        : "";
      await sendHTML(`${formatWalletStatus(wallet, positions)}${suffix}`).catch(() => {});
    } catch (e) {
      await sendHTML(`❌ <b>Status error:</b> <code>${escapeHTML(e.message)}</code>`).catch(() => {});
    }
    return;
  }

  if (text === "/config") {
    await sendHTML(formatConfigSnapshot()).catch(() => {});
    return;
  }

  if (text === "/adopt") {
    // Instant adoption of manually-created positions (operator deployed via wallet UI).
    // Bypasses the reconcile cron's 5-min age grace — the busy-guard covers the only
    // genuine race (a bot deploy whose trackPosition write is seconds behind its tx).
    const deployMayRun = () => (_alwaysOn ? walletOps.holds(CAPITAL) : _managementBusy || _screeningBusy);
    if (deployMayRun()) {
      await sendHTML("⏳ <i>A cycle is running (a bot deploy could be in flight) — retrying adoption in ~20s...</i>").catch(() => {});
      await new Promise((r) => setTimeout(r, 20_000));
      if (deployMayRun()) {
        await sendHTML("⚠️ <i>Still busy — run <code>/adopt</code> again in a minute, or wait for the reconciliation cron (:07/:22/:37/:52).</i>").catch(() => {});
        return;
      }
    }
    try {
      const before = getTrackedPositions(true).length;
      const { reconcileStateWithChain } = await import("./state.js");
      await reconcileStateWithChain({ minAgeMinutes: 0, ...reconcileDeps() });
      const after = getTrackedPositions(true).length;
      const delta = after - before;
      await sendHTML(
        delta > 0
          ? `🩹 <b>Adopted ${delta} Position(s)</b>\nNow tracked and protected (${after} open total). PnL baseline = value at adoption.`
          : `ℹ️ <b>No untracked positions found on-chain</b> (${after} open, all tracked). If you deployed seconds ago, wait for the tx to finalize and run <code>/adopt</code> again.`
      ).catch(() => {});
    } catch (e) {
      await sendHTML(`❌ <b>/adopt failed:</b> <code>${escapeHTML(e.message)}</code>`).catch(() => {});
    }
    return;
  }

  if (text === "/positions") {
    try {
      const { positions, total_positions } = await getMyPositions({ force: true });
      if (total_positions === 0) { await sendHTML("ℹ️ <b>No open positions.</b>"); return; }
      // 🤖 = the bot deployed it, 🧑 = the operator opened it (adopted).
      const lines = positions.map((p, i) => renderPositionsListRow(p, i));
      const summaryHeader = `📊 <b>Open Positions (${total_positions})</b>\n\n`;
      const footer = `\n\n<i>🤖 bot · 🧑 manual</i>\n<i>Quick commands: <code>/manage</code> · <code>/pool &lt;n&gt;</code> · <code>/close &lt;n&gt;</code> · <code>/rebalance &lt;n&gt;</code> · <code>/hold &lt;n&gt;</code></i>`;
      const keyboard = [
        [{ text: "🕹️ Manage Positions (Buttons)", callback_data: "pos:list" }]
      ];
      await sendHTMLWithButtons(`${summaryHeader}${lines.join("\n\n")}${footer}`, keyboard).catch(() => {});
    } catch (e) { await sendHTML(`❌ <b>Error:</b> <code>${escapeHTML(e.message)}</code>`).catch(() => {}); }
    return;
  }

  async function resolveTelegramPositionByIndex(idxStr) {
    const idx = parseInt(idxStr, 10) - 1;
    const { positions } = await getMyPositions({ force: true });
    if (!Number.isFinite(idx) || idx < 0 || idx >= positions.length) {
      await sendHTML("⚠️ <b>Invalid number.</b> Use <code>/positions</code> first.").catch(() => {});
      return null;
    }
    return { pos: positions[idx], idx, positions };
  }

  const poolMatch = text.match(/^\/pool\s+(\d+)$/i);
  if (poolMatch) {
    try {
      const target = await resolveTelegramPositionByIndex(poolMatch[1]);
      if (!target) return;
      const card = renderPositionActionCard(target.pos, target.idx);
      await sendHTMLWithButtons(card.text, card.keyboard).catch(() => {});
    } catch (e) {
      await sendHTML(`❌ <b>Error:</b> <code>${escapeHTML(e.message)}</code>`).catch(() => {});
    }
    return;
  }

  const closeMatch = text.match(/^\/close\s+(\d+)$/i);
  if (closeMatch) {
    try {
      const target = await resolveTelegramPositionByIndex(closeMatch[1]);
      if (!target) return;
      const pos = target.pos;
      await sendHTML(`⏳ <b>Closing</b> <code>${escapeHTML(pos.pair)}</code>...`);
      // Route through executeTool (NOT closePosition directly) so all close
      // post-effects fire: the rich 🏁 close notification, base-token auto-swap
      // back to SOL, pool notes, and WebSocket resync. Manual closes previously
      // bypassed all of these.
      const result = await executeTool("close_position", { position_address: pos.position, reason: "manual close (/close)" }, { operatorOverride: true });
      if (result?.blocked) {
        await sendHTML(`🚫 <b>Close blocked:</b> ${escapeHTML(result.reason)}`);
      } else if (!result?.success) {
        await sendHTML(`❌ <b>Close failed:</b> <code>${escapeHTML(result?.error || JSON.stringify(result))}</code>`);
      }
      // On success the executor already sent the full 🏁 summary — no duplicate.
    } catch (e) { await sendHTML(`❌ <b>Error:</b> <code>${escapeHTML(e.message)}</code>`).catch(() => {}); }
    return;
  }

  const rebalanceMatch = text.match(/^\/rebalance\s+(\d+)(?:\s+(\w+))?$/i);
  if (rebalanceMatch) {
    try {
      const target = await resolveTelegramPositionByIndex(rebalanceMatch[1]);
      if (!target) return;
      const pos = target.pos;
      // Shared shape normaliser (bin-shape.js, 2026-12-18): bidask / bid_ask / curve / spot (any
      // case); an unknown word is refused instead of silently becoming curve.
      const shapeArg = parseShape(rebalanceMatch[2], { fallback: "curve", what: "shape" });
      if (!shapeArg.ok) {
        await sendHTML(`❌ <b>Rebalance not started:</b> ${escapeHTML(shapeArg.error)}`);
        return;
      }
      const targetStrategy = shapeArg.shape;
      await sendHTML(`🔄 <b>Rebalancing</b> <code>${escapeHTML(pos.pair)}</code> (${escapeHTML(targetStrategy)}, ≤70 bins)...`);
      const result = await executeTool("rebalance_position", {
        position_address: pos.position,
        target_strategy: targetStrategy,
        bins_below: 35,
        bins_above: 34,
        reason: "manual rebalance (/rebalance)",
      }, { operatorOverride: true });
      if (result?.blocked) {
        await sendHTML(`🚫 <b>Rebalance blocked:</b> ${escapeHTML(result.reason)}`);
      } else if (!result?.success) {
        await sendHTML(`❌ <b>Rebalance failed:</b> <code>${escapeHTML(result?.error || JSON.stringify(result))}</code>`);
      } else if (result?.dry_run) {
        await sendHTML(`ℹ️ <b>Dry run:</b> would rebalance <code>${escapeHTML(pos.pair)}</code> (${result.would_rebalance?.total_bins ?? 70} bins)`);
      }
      // On success the executor already sent the full 🔄 summary — no duplicate.
    } catch (e) { await sendHTML(`❌ <b>Error:</b> <code>${escapeHTML(e.message)}</code>`).catch(() => {}); }
    return;
  }

  if (text === "/closeall") {
    try {
      const { positions } = await getMyPositions({ force: true });
      if (!positions.length) { await sendHTML("ℹ️ <b>No open positions.</b>"); return; }
      await sendHTML(`⏳ <b>Closing ${positions.length} position(s)...</b>`);
      const results = [];
      for (const pos of positions) {
        try {
          // Through executeTool so each close gets the rich 🏁 notification,
          // auto-swap to SOL, pool notes, and socket resync (was bypassed).
          const result = await executeTool("close_position", { position_address: pos.position, reason: "manual close (/closeall)" }, { operatorOverride: true });
          const status = result?.success ? "✅ Closed" : `❌ Failed (${escapeHTML(result?.reason || result?.error || "unknown")})`;
          results.push(`• <b>${escapeHTML(pos.pair)}:</b> ${status}`);
        } catch (error) {
          results.push(`• <b>${escapeHTML(pos.pair)}:</b> ❌ Failed (${escapeHTML(error.message)})`);
        }
      }
      await sendHTML(`🏁 <b>Close-all Summary</b>\n\n${results.join("\n")}`).catch(() => {});
    } catch (e) {
      await sendHTML(`❌ <b>Close-all Error:</b> <code>${escapeHTML(e.message)}</code>`).catch(() => {});
    }
    return;
  }

  const setMatch = text.match(/^\/set\s+(\d+)\s+(.+)$/i);
  if (setMatch) {
    try {
      const target = await resolveTelegramPositionByIndex(setMatch[1]);
      if (!target) return;
      const pos = target.pos;
      const note = setMatch[2].trim();
      setPositionInstruction(pos.position, note);
      await sendHTML(`📝 <b>Instruction Set</b> · <code>${escapeHTML(pos.pair)}</code>\n<i>"${escapeHTML(note)}"</i>`);
    } catch (e) { await sendHTML(`❌ <b>Error:</b> <code>${escapeHTML(e.message)}</code>`).catch(() => {}); }
    return;
  }

  const unsetMatch = text.match(/^\/unset\s+(\d+)$/i);
  if (unsetMatch) {
    try {
      const target = await resolveTelegramPositionByIndex(unsetMatch[1]);
      if (!target) return;
      const pos = target.pos;
      setPositionInstruction(pos.position, null);
      setPositionHold(pos.position, false);
      await sendHTML(`🧹 <b>Instruction Cleared</b> · <code>${escapeHTML(pos.pair)}</code>\n<i>Autonomous management restored.</i>`);
    } catch (e) { await sendHTML(`❌ <b>Error:</b> <code>${escapeHTML(e.message)}</code>`).catch(() => {}); }
    return;
  }

  const setCfgMatch = text.match(/^\/setcfg\s+([A-Za-z0-9_]+)\s+(.+)$/i);
  if (setCfgMatch) {
    try {
      const key = setCfgMatch[1];
      const value = parseConfigValue(setCfgMatch[2]);
      const result = await executeTool("update_config", {
        changes: { [key]: value },
        reason: "Telegram slash command /setcfg",
      });
      if (!result?.success) {
        await sendHTML(`❌ <b>Config update failed.</b>\nUnknown keys: <code>${escapeHTML((result?.unknown || []).join(", ") || "none")}</code>`).catch(() => {});
        return;
      }
      await sendHTML(`✅ <b>Config Updated</b>\n<code>${escapeHTML(key)}</code> = <code>${escapeHTML(JSON.stringify(value))}</code>`).catch(() => {});
    } catch (e) {
      await sendHTML(`❌ <b>Error:</b> <code>${escapeHTML(e.message)}</code>`).catch(() => {});
    }
    return;
  }

  if (text === "/screen") {
    try {
      await sendHTML(await runDeterministicScreen(5)).catch(() => {});
    } catch (e) {
      await sendHTML(`❌ <b>Screening Error:</b> <code>${escapeHTML(e.message)}</code>`).catch(() => {});
    }
    return;
  }

  if (text === "/candidates") {
    await sendHTML(describeLatestCandidates(5)).catch(() => {});
    return;
  }

  if (text === "/exits") {
    try {
      const { total_probed, families } = getExitQualitySummary({ limit: 30 });
      if (!total_probed) {
        await sendHTML("ℹ️ <i>No probed closes yet — post-close probes need ≥30 min after a close to start filling in. Check back after a few closes.</i>").catch(() => {});
        return;
      }
      const rows = families.map((f) => {
        const avg = f.avg_missed_pct != null && (f.early > f.good)
          ? `avg missed +${f.avg_missed_pct}%`
          : f.avg_saved_pct != null
            ? `avg saved +${f.avg_saved_pct}%`
            : "";
        const warn = f.selling_bottoms ? "  ⚠ selling bottoms" : "";
        return `${f.family.padEnd(12)} n=${String(f.n).padEnd(3)} good ${f.good} / early ${f.early} / flat ${f.flat}${f.delisted ? ` / dead ${f.delisted}` : ""}  ${avg}${warn}`;
      });
      await sendHTML(`🚪 <b>Exit Quality</b> (last ${total_probed} probed closes)\n<pre>${escapeHTML(rows.join("\n"))}</pre>\n<i>good = price kept falling after close · early = it bounced (sold the bottom)</i>`).catch(() => {});
    } catch (e) {
      await sendHTML(`❌ <b>Error:</b> <code>${escapeHTML(e.message)}</code>`).catch(() => {});
    }
    return;
  }

  if (text === "/maxhold") {
    // Read-only: the max-hold counterfactual table (last 60 closes with max_hold_cf) and the
    // evolver's current verdict (max-hold.js). Changes nothing.
    try {
      const report = formatMaxHoldReport(getAllPerformance() || [], { cfg: config.management, state: getMaxHoldEvolveState() });
      await sendHTML(`⏱️ <b>Max hold</b>\n<pre>${escapeHTML(report)}</pre>`).catch(() => {});
    } catch (e) {
      await sendHTML(`❌ <b>Error:</b> <code>${escapeHTML(e.message)}</code>`).catch(() => {});
    }
    return;
  }

  if (text === "/timing") {
    try {
      await sendHTML(`<pre>${escapeHTML(formatDeployTimingReport())}</pre>`).catch(() => {});
    } catch (e) {
      await sendHTML(`❌ <b>Error:</b> <code>${escapeHTML(e.message)}</code>`).catch(() => {});
    }
    return;
  }

  const criMatch = text.match(/^\/cri(?:\s+(.+))?$/i);
  if (criMatch) {
    try {
      const query = criMatch[1]?.trim();
      if (!query) {
        await sendHTML("ℹ️ <i>Usage: <code>/cri &lt;mint|n&gt;</code> — inspect cluster risk and smart money flow.</i>").catch(() => {});
        return;
      }
      let mint = query;
      let poolObj = null;
      if (/^\d+$/.test(query)) {
        const idx = parseInt(query, 10) - 1;
        if (!_latestCandidates || !_latestCandidates[idx]) {
          await sendHTML(`❌ <i>Invalid candidate index #${query}. Run <code>/screen</code> first.</i>`).catch(() => {});
          return;
        }
        poolObj = _latestCandidates[idx];
        mint = poolObj.base?.mint || poolObj.mint;
      }

      await sendHTML(`⏳ <i>Auditing supply clusters &amp; smart money for <code>${escapeHTML(mint)}</code>...</i>`).catch(() => {});

      const tokenInfoRes = await getTokenInfo({ query: mint }).catch(() => null);
      const ti = tokenInfoRes?.results?.[0] || null;
      const targetMint = ti?.mint || mint;

      const signals = extractRugSignals(ti, poolObj || { base: { mint: targetMint } });
      const criResult = computeClusterRiskIndex(signals, { holders: ti?.audit?.top_holders });

      let devAnalysis = null;
      const devInput = ti?.dev || poolObj?.dev || (signals.dev_mints ? { creator_open_count: signals.dev_mints, dev_balance_pct: signals.dev_balance_pct } : null);
      if (devInput) {
        devAnalysis = computeDevScore({ dev: devInput });
      }

      const symbol = ti?.symbol || poolObj?.symbol || poolObj?.name || targetMint.slice(0, 8);
      const name = ti?.name || poolObj?.name || symbol;
      const badge = formatClusterRisk(criResult);

      const lines = [
        `🔍 <b>Cluster Risk &amp; Smart Money Audit</b>`,
        `Token: <b>${escapeHTML(name)}</b> (<code>${escapeHTML(symbol)}</code>)`,
        `Mint: <code>${escapeHTML(targetMint)}</code>`,
        ``,
        `<b>${badge}</b>`,
        `• <b>Top 10 Concentration:</b> <code>${criResult.concentration != null ? criResult.concentration.toFixed(1) + "%" : "N/A"}</code>`,
        `• <b>Bundler Supply:</b> <code>${criResult.bundler_pct != null ? criResult.bundler_pct.toFixed(1) + "%" : "N/A"}</code>`,
        `• <b>Fresh Wallets (&lt;24h):</b> <code>${criResult.fresh_wallet_pct != null ? criResult.fresh_wallet_pct.toFixed(1) + "%" : "N/A"}</code>`,
      ];

      if (signals.insider_pct != null) {
        lines.push(`• <b>Insider Holdings:</b> <code>${signals.insider_pct.toFixed(1)}%</code>`);
      }
      if (signals.sniper_pct != null) {
        lines.push(`• <b>Snipers:</b> <code>${signals.sniper_pct.toFixed(1)}%</code>`);
      }

      if (devAnalysis?.total != null) {
        lines.push(``, `👨‍💻 <b>Developer Reputation:</b> <code>${devAnalysis.total}/100</code>`);
        if (devAnalysis.components) {
          const c = devAnalysis.components;
          lines.push(`• Launch: <code>${c.launch_history ?? "?"}/25</code> · ATH: <code>${c.ath_record ?? "?"}/30</code> · Align: <code>${c.alignment ?? "?"}/20</code>`);
        }
      }

      await sendHTML(lines.join("\n")).catch(() => {});
    } catch (e) {
      await sendHTML(`❌ <b>CRI Audit Error:</b> <code>${escapeHTML(e.message)}</code>`).catch(() => {});
    }
    return;
  }

  const deployMatch = text.match(/^\/deploy\s+(\d+)$/i);
  if (deployMatch) {
    try {
      const idx = parseInt(deployMatch[1]) - 1;
      const { candidate, result, deployAmount, binsBelow } = await deployLatestCandidate(idx);
      const coverage = result.range_coverage
        ? `${fmtPct(result.range_coverage.downside_pct)} downside | ${fmtPct(result.range_coverage.upside_pct)} upside`
        : `${result.strategy || config.strategy.strategy} | binsBelow: ${binsBelow}`;
      const links = [
        candidate.pool ? `<a href="${meteoraPool(candidate.pool)}">pool</a>` : null,
        result.position ? `<a href="${solscanAcct(result.position)}">position</a>` : null,
        result.txs?.length ? `<a href="${solscanTx(result.txs[0])}">tx</a>` : null,
      ].filter(Boolean).join(" · ");
      await sendHTML([
        `🚀 <b>Deployed Candidate</b> · <code>${escapeHTML(candidate.name)}</code>`,
        `• <b>Amount:</b> <code>${deployAmount} SOL</code>`,
        `• <b>Coverage:</b> <code>${coverage}</code>`,
        links ? `🔗 ${links}` : (result.position ? `Position: <code>${result.position.slice(0, 8)}...</code>` : null),
      ].filter(Boolean).join("\n")).catch(() => {});
    } catch (e) {
      await sendHTML(`❌ <b>Deploy Error:</b> <code>${escapeHTML(e.message)}</code>`).catch(() => {});
    }
    return;
  }

  if (text === "/gitstatus" || text === "/git") {
    try {
      const { execSync } = await import("child_process");
      try {
        execSync("git fetch origin", { cwd: REPO_ROOT, timeout: 10000 });
      } catch (fetchErr) {
        console.error("Fetch failed in /gitstatus:", fetchErr.message);
      }
      const branch = execSync("git branch --show-current", { cwd: REPO_ROOT }).toString().trim();
      const localHash = execSync("git rev-parse HEAD", { cwd: REPO_ROOT }).toString().trim();
      let statusLines = [
        `🐙 <b>Git Repository Status</b>`,
        ``,
        `• <b>Branch:</b> <code>${escapeHTML(branch)}</code>`,
        `• <b>Commit:</b> <code>${escapeHTML(localHash.slice(0, 7))}</code>`,
      ];
      
      let remoteExists = false;
      try {
        execSync(`git rev-parse --verify origin/${branch}`, { cwd: REPO_ROOT });
        remoteExists = true;
      } catch {}

      if (remoteExists) {
        const remoteHash = execSync(`git rev-parse origin/${branch}`, { cwd: REPO_ROOT }).toString().trim();
        if (localHash === remoteHash) {
          statusLines.push(`• <b>Upstream:</b> 🟢 Up-to-date with <code>origin/${escapeHTML(branch)}</code>`);
        } else {
          const mergeBase = execSync(`git merge-base HEAD origin/${branch}`, { cwd: REPO_ROOT }).toString().trim();
          if (mergeBase === localHash) {
            const commits = execSync(`git log HEAD..origin/${branch} --oneline`, { cwd: REPO_ROOT }).toString().trim();
            const commitCount = commits.split("\n").length;
            statusLines.push(
              `• <b>Upstream:</b> ⚠️ Behind <code>origin/${escapeHTML(branch)}</code> by ${commitCount} commit(s)`,
              ``,
              `<b>New Commits:</b>`,
              `<pre>${escapeHTML(commits)}</pre>`,
              ``,
              `<i>Use <code>/gitpull</code> to pull updates.</i>`
            );
          } else if (mergeBase === remoteHash) {
            statusLines.push(`• <b>Upstream:</b> 🚀 Ahead of <code>origin/${escapeHTML(branch)}</code>`);
          } else {
            statusLines.push(`• <b>Upstream:</b> ⚠️ Diverged from <code>origin/${escapeHTML(branch)}</code>`);
          }
        }
      }
      
      const uncommitted = execSync("git status --porcelain", { cwd: REPO_ROOT }).toString().trim();
      if (uncommitted) {
        statusLines.push(``, `⚠️ <b>Local uncommitted files:</b>`, `<pre>${escapeHTML(uncommitted)}</pre>`);
      } else {
        statusLines.push(`• <b>Working Tree:</b> 🟢 Clean (no uncommitted changes)`);
      }
      
      await sendHTML(statusLines.join("\n")).catch(() => {});
    } catch (e) {
      await sendHTML(`❌ <b>Git Error:</b> <code>${escapeHTML(e.message)}</code>`).catch(() => {});
    }
    return;
  }

  if (text === "/gitpull" || text === "/gitpull force") {
    try {
      const { execSync } = await import("child_process");
      const uncommitted = execSync("git status --porcelain", { cwd: REPO_ROOT }).toString().trim();
      const isForce = text === "/gitpull force";
      
      if (uncommitted && !isForce) {
        await sendHTML(
          `⚠️ <b>Uncommitted changes detected:</b>\n<pre>${escapeHTML(uncommitted)}</pre>\n` +
          `Pull aborted. Use <code>/gitpull force</code> to stash modifications, pull, and pop stash.`
        ).catch(() => {});
        return;
      }
      
      await sendHTML("⏳ <i>Fetching and pulling changes...</i>").catch(() => {});
      let stashed = false;
      if (uncommitted && isForce) {
        execSync("git stash", { cwd: REPO_ROOT });
        stashed = true;
      }
      
      execSync("git pull", { cwd: REPO_ROOT });
      await sendHTML("📦 <i>Updating dependencies...</i>").catch(() => {});
      execSync("npm install", { cwd: REPO_ROOT });
      
      if (stashed) {
        try {
          execSync("git stash pop", { cwd: REPO_ROOT });
          await sendHTML("✅ <b>Pull complete</b> (local changes stashed and popped back).").catch(() => {});
        } catch (popError) {
          await sendHTML("⚠️ <b>Pull complete, but stashed pop encountered conflicts.</b> Please resolve manually on the VM.").catch(() => {});
        }
      } else {
        await sendHTML("✅ <b>Pull complete</b> (clean update).").catch(() => {});
      }
      
      await sendHTML("🔄 <i>Restarting PM2 meridian daemon...</i>").catch(() => {});
      execSync("pm2 restart meridian --update-env");
    } catch (e) {
      await sendHTML(`❌ <b>Pull failed:</b> <code>${escapeHTML(e.message)}</code>`).catch(() => {});
    }
    return;
  }

  if (text === "/restart") {
    try {
      const { execSync } = await import("child_process");
      await sendHTML("🔄 <i>Restarting PM2 meridian daemon...</i>").catch(() => {});
      execSync("pm2 restart meridian --update-env");
    } catch (e) {
      await sendHTML(`❌ <b>Restart failed:</b> <code>${escapeHTML(e.message)}</code>`).catch(() => {});
    }
    return;
  }

  if (text === "/sync") {
    try {
      const { exec } = await import("child_process");
      await sendHTML("⏳ <i>Triggering upstream sync check...</i>").catch(() => {});
      exec(`node ${repoPath("scripts/repo_syncer.js")}`, (err, stdout, stderr) => {
        if (err) {
          sendHTML(`❌ <b>Sync failed:</b> <code>${escapeHTML(err.message)}</code>`).catch(() => {});
        } else {
          const out = stdout.trim() || stderr.trim();
          if (out.includes("Up to date")) {
            sendHTML(`✅ <b>Syncer:</b> <code>${escapeHTML(out)}</code>`).catch(() => {});
          }
        }
      });
    } catch (e) {
      await sendHTML(`❌ <b>Sync trigger failed:</b> <code>${escapeHTML(e.message)}</code>`).catch(() => {});
    }
    return;
  }

  if (text === "/pause") {
    stopCronJobs();
    cronStarted = false;
    await sendHTML("⏸ <b>Autonomous Cycles Paused</b>\nTelegram control still works. Use <code>/resume</code> to start again.").catch(() => {});
    return;
  }

  if (text === "/resume") {
    if (!cronStarted) {
      cronStarted = true;
      timers.managementLastRun = Date.now();
      timers.screeningLastRun = Date.now();
      startCronJobs();
      await sendHTML("▶️ <b>Autonomous Cycles Resumed</b>").catch(() => {});
    } else {
      await sendHTML("ℹ️ <b>Autonomous cycles are already running.</b>").catch(() => {});
    }
    return;
  }

  if (text === "/cooldowns" || text === "/cooldown" || text === "/release") {
    try {
      const { getActiveCooldowns } = await import("./pool-memory.js");
      const list = getActiveCooldowns();
      if (list.length === 0) {
        await sendHTML("ℹ️ <b>No active pool or token cooldowns.</b>");
        return;
      }
      
      const inlineKeyboard = list.map((item) => {
        const typeLabel = item.type === "pool" ? "Pool" : "Token";
        const timeStr = fmtWib(item.until, "datetime") ?? "?"; // a cooldown can run past midnight
        const label = `❌ Release ${typeLabel}: ${item.name} (${item.reason || "cooldown"} until ${timeStr})`;
        return [{
          text: label,
          callback_data: `relcb:${item.type}:${item.address}`
        }];
      });
      
      await sendHTMLWithButtons("🧊 <b>Active Cooldowns</b>\nSelect a cooldown to release manually:", inlineKeyboard);
    } catch (e) {
      await sendHTML(`❌ <b>Failed to fetch cooldowns:</b> <code>${escapeHTML(e.message)}</code>`);
    }
    return;
  }

  if (text === "/hive" || text === "/hive pull") {
    try {
      const enabled = isHiveMindEnabled();
      const agentId = ensureAgentId();
      if (!enabled) {
        await sendHTML(`🧠 <b>HiveMind:</b> <code>disabled</code>\nAgent ID: <code>${escapeHTML(agentId)}</code>\nSet <code>HIVE_MIND_URL</code> + <code>HIVE_MIND_API_KEY</code> in .env to connect.`).catch(() => {});
        return;
      }
      const isManualPull = text === "/hive pull";
      const pullMode = getHiveMindPullMode();
      const [registerResult, lessons, presets] = await Promise.all([
        registerHiveMindAgent({ reason: isManualPull ? "telegram_pull" : "telegram_status" }),
        (pullMode === "auto" || isManualPull) ? pullHiveMindLessons(12) : Promise.resolve(null),
        (pullMode === "auto" || isManualPull) ? pullHiveMindPresets() : Promise.resolve(null),
      ]);
      await sendHTML([
        "🧠 <b>HiveMind Network Status</b>",
        "",
        `• <b>Status:</b> 🟢 Active`,
        `• <b>Agent ID:</b> <code>${escapeHTML(agentId)}</code>`,
        `• <b>URL:</b> <code>${escapeHTML(config.hiveMind.url)}</code>`,
        `• <b>Pull Mode:</b> <code>${escapeHTML(pullMode)}</code>`,
        `• <b>Registration:</b> <code>${registerResult ? "✅ ok" : "⚠️ warn"}</code>`,
        `• <b>Shared Lessons:</b> <code>${Array.isArray(lessons) ? lessons.length : (pullMode === "manual" ? "manual" : 0)}</code>`,
        `• <b>Presets:</b> <code>${Array.isArray(presets) ? presets.length : (pullMode === "manual" ? "manual" : 0)}</code>`,
        isManualPull ? "\n✅ <i>Manual pull completed successfully.</i>" : null,
      ].filter(Boolean).join("\n")).catch(() => {});
    } catch (e) {
      await sendHTML(`❌ <b>HiveMind error:</b> <code>${escapeHTML(e.message)}</code>`).catch(() => {});
    }
    return;
  }

  const releaseBusy = _busyFlag.take("telegram_agent");
  let liveMessage = null;
  try {
    onTurn?.();
    const llmTiming = createLlmTiming();
    log("telegram", `Incoming: ${skimSafeLogText(text)}`);
    const agentRole = chatRole(text); // a deploy request → SCREENER; a question about one → GENERAL
    const agentModel = agentRole === "SCREENER" ? config.llm.screeningModel : config.llm.generalModel;
    liveMessage = await createLiveMessage("🤖 Live Update", `Request: ${skimSafeLogText(text).slice(0, 240)}`, true);
    const { content } = await agentLoop(text, config.llm.maxSteps, sessionHistory, agentRole, agentModel, null, {
      interactive: true,
      llmTiming,
      decisionTrace: decisionFeed.chatTrace({ text, role: agentRole, history: sessionHistory }),
      onToolStart: async ({ name, args: input }) => {
        const pair = input?.pair || (input?.position_address ? `pos ${input.position_address.slice(0, 8)}...` : null);
        await liveMessage?.toolStart(name, { pair, poolName: input?.pool_name, covers: false });
      },
      onToolFinish: async ({ name, args: input, result, success }) => {
        const pair = input?.pair || (input?.position_address ? `pos ${input.position_address.slice(0, 8)}...` : null);
        await liveMessage?.toolFinish(name, result, success, { pair, poolName: input?.pool_name, covers: false });
      },
    });
    appendHistory(text, content);
    const answer = withLlmTook(stripThink(content), llmTiming.took());
    if (liveMessage) await liveMessage.finalize(answer);
    else await sendMessage(answer);
  } catch (e) {
    if (liveMessage) await liveMessage.fail(e.message).catch(() => {});
    else await sendMessage(`Error: ${e.message}`).catch(() => {});
  } finally {
    releaseBusy();
    refreshPrompt();
    requestTelegramQueueDrain();
  }
}

// Register restarter — when update_config changes intervals, running cron jobs get replaced
registerCronRestarter(() => { if (cronStarted) startCronJobs(); });

if (isMain && isTTY) {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: buildPrompt(),
  });
  _ttyInterface = rl;

  // Update prompt countdown every 10 seconds
  setInterval(() => {
    if (!busy) {
      rl.setPrompt(buildPrompt());
      rl.prompt(true); // true = preserve current line
    }
  }, 10_000);

  function launchCron() {
    if (!cronStarted) {
      cronStarted = true;
      // Seed timers so countdown starts from now
      timers.managementLastRun = Date.now();
      timers.screeningLastRun = Date.now();
      startCronJobs();
      console.log("Autonomous cycles are now running.\n");
      rl.setPrompt(buildPrompt());
      rl.prompt(true);
    }
  }

  async function runBusy(fn) {
    if (busy) { console.log("Agent is busy, please wait..."); rl.prompt(); return; }
    rl.pause();
    const releaseBusy = _busyFlag.take("repl");
    try { await fn(); }
    catch (e) { console.error(`Error: ${e.message}`); }
    finally { releaseBusy(); rl.setPrompt(buildPrompt()); rl.resume(); rl.prompt(); }
  }

  // ── Startup: show wallet + top candidates ──
  console.log(`
╔═══════════════════════════════════════════╗
║         DLMM LP Agent — Ready             ║
╚═══════════════════════════════════════════╝
`);

  console.log("Fetching wallet and top pool candidates...\n");

  const releaseStartupBusy = _busyFlag.take("repl_startup");
  try {
    const [wallet, positions, { candidates, total_eligible, total_screened }] = await Promise.all([
      getWalletBalances(),
      getMyPositions({ force: true }),
      getTopCandidates({ limit: 5 }),
    ]);

    setLatestCandidates(candidates);

    console.log(`Wallet:    ${wallet.sol} SOL  ($${wallet.sol_usd})  |  SOL price: $${wallet.sol_price}`);
    console.log(`Positions: ${positions.total_positions} open\n`);

    if (positions.total_positions > 0) {
      console.log("Open positions:");
      for (const p of positions.positions) {
        const status = p.in_range ? "in-range ✓" : "OUT OF RANGE ⚠";
        console.log(`  ${p.pair.padEnd(16)} ${status}  fees: $${p.unclaimed_fees_usd}`);
      }
      console.log();
    }

    console.log(`Top pools (${total_eligible} eligible from ${total_screened} screened):\n`);
    console.log(formatCandidates(candidates));

  } catch (e) {
    console.error(`Startup fetch failed: ${e.message}`);
  } finally {
    releaseStartupBusy();
  }

  // Always start autonomous cycles on launch
  launchCron();
  maybeRunMissedBriefing().catch(() => { });

  startPolling(handleTelegramMessage, { sanitize: skimSafeLogText }); // masks a /skim text in the backlog summary
  startCommandServer();

  console.log(`
Commands:
  1 / 2 / 3 ...  Deploy ${DEPLOY} SOL into that pool
  auto           Let the agent pick and deploy automatically
  /status        Refresh wallet + positions
  /candidates    Refresh top pool list
  /briefing      Show morning briefing (last 24h)
  /learn         Study top LPers from the best current pool and save lessons
  /learn <addr>  Study top LPers from a specific pool address
  /thresholds    Show current screening thresholds + performance stats
  /timing        Show deploy-timing profile by hour-of-day (advisory)
  /evolve        Manually trigger threshold evolution from performance data
  /stop          Shut down
`);

  rl.prompt();

  rl.on("line", async (line) => {
    const input = line.trim();
    if (!input) { rl.prompt(); return; }

    // ── Number pick: deploy into pool N ─────
    const pick = parseInt(input);
    const latest = getLatestCandidatesMeta().candidates;
    if (!isNaN(pick) && pick >= 1 && pick <= latest.length) {
      await runBusy(async () => {
        const pool = latest[pick - 1];
        console.log(`\nDeploying ${DEPLOY} SOL into ${pool.name}...\n`);
        const { content: reply } = await agentLoop(
          `Deploy ${DEPLOY} SOL into pool ${pool.pool} (${pool.name}). Call get_active_bin first then deploy_position. Report result.`,
          config.llm.maxSteps,
          [],
          "SCREENER", null, null, { defaultRangeDeploys: true, decisionTrace: decisionFeed.chatTrace({ role: "SCREENER" }) }
        );
        console.log(`\n${reply}\n`);
        launchCron();
      });
      return;
    }

    // ── auto: agent picks and deploys ───────
    if (input.toLowerCase() === "auto") {
      await runBusy(async () => {
        console.log("\nAgent is screening for a deploy-worthy candidate...\n");
        const { content: reply } = await agentLoop(
          `get_top_candidates, decide whether any candidate is worth deploying, and call deploy_position with ${DEPLOY} SOL when you have real conviction. A single returned candidate is the normal state — judge it on its own merits (narrative, degen/pool-metric conviction, or ACCELERATING flow with a clean safety profile); smart wallets are a boost, not a requirement. If the best candidate is safety-clean but you are less sure, deploy it with conviction="low" (the executor sets the minimum size) instead of skipping. Report NO DEPLOY only on a safety flag or a hard skip rule. Execute now, don't ask.`,
          config.llm.maxSteps,
          [],
          "SCREENER", null, null, { defaultRangeDeploys: true, decisionTrace: decisionFeed.chatTrace({ role: "SCREENER" }) }
        );
        console.log(`\n${reply}\n`);
        launchCron();
      });
      return;
    }

    // ── go: start cron without deploying ────
    if (input.toLowerCase() === "go") {
      launchCron();
      rl.prompt();
      return;
    }

    // ── Slash commands ───────────────────────
    if (input === "/stop") { await shutdown("user command"); return; }

    if (input === "/status") {
      await runBusy(async () => {
        const [wallet, positions] = await Promise.all([getWalletBalances(), getMyPositions({ force: true })]);
        console.log(`\nWallet: ${wallet.sol} SOL  ($${wallet.sol_usd})`);
        console.log(`Positions: ${positions.total_positions}`);
        for (const p of positions.positions) {
          const status = p.in_range ? "in-range ✓" : "OUT OF RANGE ⚠";
          console.log(`  ${p.pair.padEnd(16)} ${status}  fees: ${config.management.solMode ? "◎" : "$"}${p.unclaimed_fees_usd}`);
        }
        console.log();
      });
      return;
    }

    if (input === "/briefing") {
      await runBusy(async () => {
        const briefing = await generateBriefing();
        console.log(`\n${briefing.replace(/<[^>]*>/g, "")}\n`);
      });
      return;
    }

    if (input === "/candidates") {
      await runBusy(async () => {
        const { candidates, total_eligible, total_screened } = await getTopCandidates({ limit: 5 });
        setLatestCandidates(candidates);
        console.log(`\nTop pools (${total_eligible} eligible from ${total_screened} screened):\n`);
        console.log(formatCandidates(candidates));
        console.log();
      });
      return;
    }

    if (input === "/timing") {
      console.log("\n" + formatDeployTimingReport() + "\n");
      rl.prompt();
      return;
    }

    if (input === "/thresholds") {
      const s = config.screening;
      console.log("\nCurrent screening thresholds:");
      console.log(`  minFeeActiveTvlRatio: ${s.minFeeActiveTvlRatio}`);
      console.log(`  rankMinIntelScore:    ${s.rankMinIntelScore} (inert since fee-rate admission, 2026-09-26)`);
      console.log(`  rankAdmitCount:       ${s.rankAdmitCount}`);
      console.log(`  minHolders:           ${s.minHolders}`);
      console.log(`  minTvl:               ${s.minTvl}`);
      console.log(`  maxTvl:               ${s.maxTvl}`);
      console.log(`  minTokenFeesSol:      ${s.minTokenFeesSol}`);
      console.log(`  maxTop10Pct:          ${s.maxTop10Pct}`);
      console.log(`  timeframe:            ${s.timeframe}`);
      const perf = getPerformanceSummary();
      if (perf) {
        console.log(`\n  Based on ${perf.total_positions_closed} closed positions`);
        console.log(`  Win rate: ${perf.win_rate_pct}%  |  Avg PnL: ${perf.avg_pnl_pct}%`);
      } else {
        console.log("\n  No closed positions yet — thresholds are preset defaults.");
      }
      console.log();
      rl.prompt();
      return;
    }

    if (input.startsWith("/learn")) {
      await runBusy(async () => {
        const parts = input.split(" ");
        const poolArg = parts[1] || null;

        let poolsToStudy = [];

        if (poolArg) {
          poolsToStudy = [{ pool: poolArg, name: poolArg }];
        } else {
          // Fetch top 10 candidates across all eligible pools
          console.log("\nFetching top pool candidates to study...\n");
          const { candidates } = await getTopCandidates({ limit: 10 });
          if (!candidates.length) {
            console.log("No eligible pools found to study.\n");
            return;
          }
          poolsToStudy = candidates.map((c) => ({ pool: c.pool, name: c.name }));
        }

        console.log(`\nStudying top LPers across ${poolsToStudy.length} pools...\n`);
        for (const p of poolsToStudy) console.log(`  • ${p.name || p.pool}`);
        console.log();

        const poolList = poolsToStudy
          .map((p, i) => `${i + 1}. ${p.name} (${p.pool})`)
          .join("\n");

        const { content: reply } = await agentLoop(
          `Study top LPers across these ${poolsToStudy.length} pools by calling study_top_lpers for each:

${poolList}

For each pool, call study_top_lpers then move to the next. After studying all pools:
1. Identify patterns that appear across multiple pools (hold time, scalping vs holding, win rates).
2. Note pool-specific patterns where behaviour differs significantly.
3. Derive 4-8 concrete, actionable lessons using add_lesson. Prioritize cross-pool patterns — they're more reliable.
4. Summarize what you learned.

Focus on: hold duration, entry/exit timing, what win rates look like, whether scalpers or holders dominate.`,
          config.llm.maxSteps,
          [],
          "GENERAL"
        );
        console.log(`\n${reply}\n`);
      });
      return;
    }

    if (input === "/evolve") {
      await runBusy(async () => {
        const perf = getPerformanceSummary();
        if (!perf || perf.total_positions_closed < 5) {
          const needed = 5 - (perf?.total_positions_closed || 0);
          console.log(`\nNeed at least 5 closed positions to evolve. ${needed} more needed.\n`);
          return;
        }
        const { getAllPerformance } = await import("./lessons.js");
        const result = evolveThresholds(getAllPerformance(), config);
        if (!result || Object.keys(result.changes).length === 0) {
          console.log("\nNo threshold changes needed — current settings already match performance data.\n");
        } else {
          reloadScreeningThresholds();
          console.log("\nThresholds evolved:");
          for (const [key, val] of Object.entries(result.changes)) {
            console.log(`  ${key}: ${result.rationale[key]}`);
          }
          console.log("\nSaved to user-config.json. Applied immediately.\n");
        }
      });
      return;
    }

    // ── Free-form chat ───────────────────────
    await runBusy(async () => {
      log("user", input);
      const { content } = await agentLoop(input, config.llm.maxSteps, sessionHistory, "GENERAL", config.llm.generalModel, null, { interactive: true, decisionTrace: decisionFeed.chatTrace({ text: input, history: sessionHistory }) });
      appendHistory(input, content);
      console.log(`\n${content}\n`);
    });
  });

  rl.on("close", () => shutdown("stdin closed"));

} else if (isMain) {
  // Non-TTY: start immediately
  log("startup", "Non-TTY mode — starting cron cycles immediately.");
  // Start notice (lifecycle-notify.js): one fire-and-forget line, the daemon only. Counts come
  // from the position registry loaded above (no chain read); the commit from the .git files.
  _lifecycleNoticeArmed = true;
  try {
    if (lifecycleNotifyEnabled(config.management)) {
      const counts = positionCounts(getTrackedPositions(true));
      sendLifecycleNotice(sendHTML, startNoticeText({
        commit: readGitShortCommit(REPO_ROOT), openPositions: counts.open, heldPositions: counts.held,
        dryRun: process.env.DRY_RUN === "true", escape: escapeHTML,
      }), (e) => log("telegram_error", `start notice failed: ${e?.message || e}`));
    }
  } catch (e) {
    log("startup_warn", `start notice skipped: ${e?.message || e}`);
  }
  noteUnmanagedPro();
  startCronJobs();
  void settlePendingRunupEntries(); // a purchase a killed process left open; never throws
  void settlePendingProOpens(); // likewise a DLMM Pro open
  maybeRunMissedBriefing().catch(() => { });
  startPolling(handleTelegramMessage, { sanitize: skimSafeLogText }); // masks a /skim text in the backlog summary
  startCommandServer();
  (async () => {
    try {
      await runScreeningCycle({ silent: false });
    } catch (e) {
      log("startup_error", e.message);
    }
  })();
}
