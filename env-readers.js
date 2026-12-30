/**
 * env-readers.js — the live getters behind env-snapshot.js (2026-12-29). Everything here is synchronous and reads what
 * the process already holds: no request, no wait, no write. Limits and rules come from the readers the
 * executor and the exit rules use, so a changed setting changes the text.
 */
import { config, computeDeployAmount } from "./config.js";
import { minDeployAmountSol } from "./deploy-sizing.js";
import { deploySlippagePctFrom } from "./deploy-slippage.js";
import { buildEnvSnapshot, contextManifest, contextMode, renderSnapshot, snapshotEntries, straddleFacts } from "./env-snapshot.js";
import { exitFamilyOf } from "./exit-family.js";
import { firstEntryProbationConfig } from "./first-entry-probation.js";
import { effectiveGraceBackstopPct, graceBackstopConfig } from "./grace-backstop.js";
import { holdTakeProfitConfig, holdTakeProfitEnforcing } from "./hold-take-profit.js";
import { holdThinLimitConfig } from "./hold-thin-limit.js";
import { flowGuardMode } from "./flow-guard.js";
import { handsOffActive } from "./hands-off.js";
import { getAllPerformance } from "./lessons.js";
import { llmServiceState } from "./llm-status.js";
import { log } from "./logger.js";
import { maxHoldConfig } from "./max-hold.js";
import { isManualOwner } from "./owner-tag.js";
import { isOperatorRecord } from "./perf-record.js";
import { positionAgentConfig } from "./position-agent-gate.js";
import { countPositionsTowardCap, positionReadProblem } from "./position-cap.js";
import { modeFor } from "./rule-mode.js";
import {
  adoptedProfitGraceRemainingMin, DEFAULT_YOUNG_STOP_MAX_AGE_HOURS, DEFAULT_YOUNG_STOP_PCT, getTrackedPositions, isStopPausedByGrace, lowYieldAdoptGraceMinutes, lowYieldWaitsAfterAdoption, peekTrackedPosition, profitGraceRemainingMin,
  profitGraceStopLossMode, RANGE_HARVEST_PROFILE,
} from "./state.js";
import { straddleDecisionMode } from "./straddle-decision.js";
import { storyServiceState } from "./token-story.js";
import { tvlFloorDistressConfig } from "./tvl-floor-distress.js";
import { tvlFloorExitConfig } from "./tvl-floor-exit.js";
import { tvlFloorLiquidityConfig } from "./tvl-floor-liquidity.js";
import { peekPositionsResult } from "./tools/dlmm.js";
import { entryLimitsInForce } from "./tools/executor.js";
import { getPriceFeedSnapshot } from "./tools/pnl.js";
import { getRpcHealthReport } from "./tools/rpc.js";
import { lpStudyState } from "./tools/study.js";
import { peekWalletSnapshot, walletReadAt } from "./tools/wallet.js";

const DAY_MS = 86_400_000;
export const currentContextMode = () => contextMode(config.llm?.contextSnapshotMode);

const set = (v) => v != null && v !== "" && Number.isFinite(Number(v));
const positive = (v) => set(v) && Number(v) > 0;
/**
 * Every exit rule: is it in force (its own reader), and for which positions does it act. `acts(c)`, c = ruleContext():
 * { hold, handsOff, grace: null | "adoption" | "straddle", stopsPaused, adopted, yieldWaits, lazy, harvestProfile, armed }. The conditions
 * are the evaluator's (state.js updatePnlAndCheckExits), the hold branch's and hold-override.js'; test/env-snapshot.test.js
 * drives the evaluator against them.
 */
export function exitRules(m = config.management) {
  const tvl = tvlFloorExitConfig(m), sick = tvlFloorDistressConfig(m, { warn: null }), left = tvlFloorLiquidityConfig(m, { warn: null });
  const thin = holdThinLimitConfig(m), htp = holdTakeProfitConfig(m), mh = maxHoldConfig(m), fe = firstEntryProbationConfig(m), gb = graceBackstopConfig(m, { warn: null }), agent = positionAgentConfig(m);
  const straddle = modeFor("harvestStraddleMode", m.harvestStraddleMode) === "enforce", byModel = straddleDecisionMode(m) === "llm";
  const evaluated = (c) => !c.hold && !c.lazy;
  const stop = (c) => evaluated(c) && !c.stopsPaused;
  const profit = (c) => evaluated(c) && !c.grace;
  const bins = (c) => evaluated(c) && c.grace !== "adoption";
  const held = (c) => c.hold && !c.handsOff;
  const rule = (key, on, name, text, acts) => ({ key, on: !!on, name, text, acts });
  const tvlNeeds = [sick.mode === "enforce" ? `PnL ≤ ${sick.lossPct}% or heavy selling` : null, left.mode === "enforce" ? `≥ ${left.leftPct}% of liquidity gone` : null].filter(Boolean).map((x) => ` + ${x}`).join("");
  return [
    rule("stop_loss", set(m.stopLossPct), "stop", `stop ${Number(m.stopLossPct)}%`, stop),
    rule("young_stop", m.youngStopEnabled, "young-token stop", `young-token stop ${Number(m.youngStopPct ?? DEFAULT_YOUNG_STOP_PCT)}% (token < ${Number(m.youngStopMaxAgeHours ?? DEFAULT_YOUNG_STOP_MAX_AGE_HOURS)}h at entry)`, stop),
    rule("probation_stop", fe.mode === "enforce", "first-entry stop", `first-entry stop ${fe.pct}%`, stop),
    rule("grace_backstop", gb.mode === "enforce" && profitGraceStopLossMode(m) === "paused", "grace stop", `stop ${effectiveGraceBackstopPct(gb.pct, m.stopLossPct)}%`, (c) => evaluated(c) && c.stopsPaused),
    rule("trailing_tp", m.trailingTakeProfit, "trailing", `trailing from +${Number(m.trailingTriggerPct ?? 3)}% drop ${Number(m.trailingDropPct ?? 1.5)}`, (c) => profit(c) && !c.harvestProfile),
    rule("take_profit", set(m.takeProfitPct), "take-profit", `take-profit +${Number(m.takeProfitPct)}%`, (c) => profit(c) && !c.harvestProfile),
    rule("harvest", m.roundTripHarvestEnabled, "harvest", `harvest above range (${straddle ? `${byModel ? "model" : "trend rule"}: re-centre or cash` : "to cash"})`, profit),
    rule("pumped_above", set(m.outOfRangeBinsToClose), "far-above", `> ${Number(m.outOfRangeBinsToClose)} bins above range`, bins),
    rule("unfilled_above", positive(m.outOfRangeBinsToCloseUnfilled), "unfilled", `unfilled and > ${Number(m.outOfRangeBinsToCloseUnfilled)} bins above`, bins),
    rule("oor_below", positive(m.outOfRangeWaitMinutesBelow), "below-range close", `below range ${Number(m.outOfRangeWaitMinutesBelow)}m`, evaluated),
    rule("oor_above", positive(m.outOfRangeWaitMinutesAbove), "above-range close", `above range ${Number(m.outOfRangeWaitMinutesAbove)}m`, evaluated),
    rule("low_yield", positive(m.minFeePerTvl24h), `low yield (first ${lowYieldAdoptGraceMinutes(m)}m)`, `low yield < ${Number(m.minFeePerTvl24h)}%/24h`, (c) => evaluated(c) && !c.yieldWaits),
    rule("max_hold", mh.mode === "enforce", "max hold", `max hold ${mh.minutes}m${mh.appliesToAdopted ? "" : " (bot positions)"}`, (c) => profit(c) && (!c.adopted || mh.appliesToAdopted)),
    rule("surge_decay", m.surgeDecayExitEnabled, "fee collapse", "fee collapse in profit", evaluated),
    rule("toxic_conversion", m.toxicConversionEnabled !== false, "toxic conversion", "toxic conversion", evaluated),
    rule("tvl_floor", tvl.mode === "enforce", "TVL exit", `TVL exit (pool < $${tvl.floorUsd}${tvlNeeds})`, (c) => !(c.hold && c.handsOff)),
    rule("hold_limit", thin.mode === "enforce", `thin-pool limit ${thin.limitPct}%`, null, held),
    rule("hold_take_profit", holdTakeProfitEnforcing(m), `take-profit +${htp.levelPct}% (not in a grace)`, null, (c) => held(c) && !c.grace),
    rule("flow_guard", flowGuardMode(m) === "armed", "its flow guard if armed", null, (c) => c.armed),
    rule("position_agent", agent.mode === "on", "position agent", "position agent (closes or defers)", (c) => (c.hold ? agent.onHold && !c.handsOff : true)),
  ];
}

/** What decides which rules act on a tracked position, from the rules' own readers. */
export function ruleContext(row, m = config.management, now = Date.now()) {
  const adoption = adoptedProfitGraceRemainingMin(row, m) > 0, graceMin = profitGraceRemainingMin(row, m);
  return {
    hold: row?.hold_mode === true, handsOff: handsOffActive(row, now), grace: adoption ? "adoption" : graceMin > 0 ? "straddle" : null, graceMin, stopsPaused: isStopPausedByGrace(row, m),
    adopted: row?.adopted === true, yieldWaits: lowYieldWaitsAfterAdoption(row, m), lazy: !!row?.lazy, harvestProfile: row?.management_profile === RANGE_HARVEST_PROFILE, armed: !!row?.flow_guard?.armed_at && flowGuardMode(m) === "armed",
  };
}
/** Marks on a position's row: only what changes its rules. */
export function ruleTags(row, m = config.management, now = Date.now()) {
  if (!row) return [];
  const c = ruleContext(row, m, now);
  return [c.graceMin > 0 ? `grace ${Math.ceil(c.graceMin)}m left` : null, c.handsOff ? "hands-off" : null, c.armed ? "flow guard armed" : null, c.lazy ? "lazy: only the TVL exit" : null, c.harvestProfile ? "no trailing or take-profit" : null].filter(Boolean);
}

/** The rules in force, sorted by where they act (env-snapshot.js rulesLine). `armed`: some open position has a flow guard. */
export function exitRulesInForce(m = config.management, { armed = getTrackedPositions(true).some((r) => ruleContext(r, m).armed) } = {}) {
  const plain = { hold: false, handsOff: false, grace: null, stopsPaused: false, adopted: false, yieldWaits: false, lazy: false, harvestProfile: false, armed };
  const straddle = { ...plain, grace: "straddle", stopsPaused: profitGraceStopLossMode(m) === "paused" }, adoption = { ...straddle, grace: "adoption", adopted: true, yieldWaits: lowYieldAdoptGraceMinutes(m) > 0 };
  const hold = { ...plain, hold: true }, handsOff = { ...hold, handsOff: true };
  const rules = exitRules(m).filter((r) => r.on);
  const names = (test) => rules.filter(test).map((r) => r.name);
  return {
    live: rules.filter((r) => r.acts(plain)).map((r) => r.text ?? r.name),
    graceWaits: names((r) => r.acts(plain) && !r.acts(straddle)), adoptionWaits: names((r) => r.acts(straddle) && !r.acts(adoption)),
    graceOnly: rules.filter((r) => !r.acts(plain) && !r.acts(hold) && r.acts(straddle)).map((r) => r.text),
    onHold: names((r) => r.acts(hold)), handsOff: names((r) => r.acts(handsOff)),
  };
}

function rpcState() {
  const report = getRpcHealthReport();
  if (!report.length) return { state: "unknown", why: "no endpoint" };
  const usable = report.filter((r) => /^🟢|Degraded|Limited$/u.test(r.status) && !r.circuitOpen).length;
  return { state: usable === report.length ? "ok" : usable ? "degraded" : "down", why: `${usable} of ${report.length} endpoints usable` };
}
function priceState(now) {
  const p = getPriceFeedSnapshot();
  if (!p.lastSuccessAt) return p.lastFailureAt ? { state: "down", why: "no price yet", at: p.lastFailureAt } : { state: "unknown", why: "not asked since the start" };
  if (p.consecutiveFailures > 0) return { state: "degraded", why: `${p.consecutiveFailures} failed in a row, last good`, at: p.lastSuccessAt };
  return now - p.lastSuccessAt > 5 * 60_000 ? { state: "degraded", why: "last good price", at: p.lastSuccessAt } : { state: "ok", at: p.lastSuccessAt };
}
/** Each service is read on its own: one broken reader is one unknown service. */
export function servicesNow({ now = Date.now(), role = "GENERAL" } = {}) {
  const model = { SCREENER: config.llm.screeningModel, MANAGER: config.llm.managementModel }[role] ?? config.llm.generalModel;
  const read = (name, fn) => { try { return { name, ...fn() }; } catch { return { name, state: "unknown", why: "state not readable" }; } };
  return [
    read("LP study", () => (config.screening.lpStudyEnabled ? lpStudyState() : { state: "off" })), read("token stories", storyServiceState),
    read("prices", () => priceState(now)), read("RPC", rpcState), read("model", () => llmServiceState(model)),
    // The token profile stands in for the stories: a service that never has one is not reported every time.
  ].filter((s) => !(s.name === "token stories" && s.state === "none" && currentContextMode() === "on" && config.llm.tokenProfileMode === "on"));
}

const isLeg = (r) => r.rebalance_leg === true || exitFamilyOf(r) === "rebalance_leg";
/** Closed records of the last 24 h and, however old, the newest three; the list is appended to in time order. */
function recentCloses(now) {
  const all = getAllPerformance() || [];
  const rows = [];
  let older = 0;
  for (let i = all.length - 1; i >= 0 && i >= all.length - 1000 && older < 20; i--) {
    const r = all[i], at = Date.parse(r?.recorded_at ?? "");
    if (!Number.isFinite(at)) continue;
    if (now - at > DAY_MS) older++;
    rows.push({ name: r.pool_name, manual: isOperatorRecord(r), leg: isLeg(r), at, pnl_pct: r.pnl_pct, net_sol: r.pnl_sol_net ?? r.pnl_sol, family: exitFamilyOf(r) });
  }
  return { rows };
}

/** The deploy check's limits and the deposit's price tolerance. */
export const limitsNow = () => ({ ...entryLimitsInForce(), slippagePct: deploySlippagePctFrom(config.tx?.deploySlippagePct, { warn: null }) });

/**
 * The snapshot now. `wallet` / `positions`: the caller's own reads (getWalletBalances / getMyPositions results);
 * without them the newest ones this process made, with their real age. `sizeSol`: the cycle's own size.
 */
export function envSnapshotNow({ wallet, positions, sizeSol = null, role = "GENERAL", now = Date.now() } = {}) {
  const bal = wallet ?? peekWalletSnapshot();
  const pos = positions ?? peekPositionsResult();
  const problem = pos ? positionReadProblem(pos) : null;
  return buildEnvSnapshot({
    wallet: () => {
      if (!bal || bal.error) return bal && { error: bal.error };
      const excludeHold = config.risk.maxPositionsExcludeHold === true;
      return {
        sol: bal.sol, at: walletReadAt(bal), gasReserveSol: config.management.gasReserve, minDeploySol: minDeployAmountSol(config.management.deployAmountSol),
        sizeSol: sizeSol ?? computeDeployAmount(bal.sol), slotsMax: config.risk.maxPositions, heldExcluded: excludeHold,
        slotsUsed: pos && !problem ? countPositionsTowardCap(pos.positions, { excludeHold, isHeld: (a) => peekTrackedPosition(a)?.hold_mode === true }) : null,
      };
    },
    positions: () => (problem ? { error: problem } : pos && { rows: pos.positions, at: pos.snapshot_at }),
    tracked: (addr) => { const row = peekTrackedPosition(addr); return { row, manual: isManualOwner(row), tags: ruleTags(row, config.management, now) }; },
    closes: () => recentCloses(now), limits: limitsNow, rules: () => exitRulesInForce(), services: () => ({ list: servicesNow({ now, role }) }),
  }, { now });
}

/**
 * What a model question of `role` gets: null in mode off; else { id, shown, text, hidden, entries }. `text` (null
 * in shadow) goes into the prompt, `hidden` is the same text for the capture when the model does not see it.
 * Never throws: a fault is one log line and no context.
 */
export function roleContext(role, opts = {}) {
  const mode = currentContextMode();
  if (mode === "off") return null;
  try {
    const snap = envSnapshotNow({ ...opts, role });
    const text = renderSnapshot(snap, role), shown = mode === "on";
    return { id: snap.id, shown, text: shown ? text : null, hidden: shown ? null : text, entries: snapshotEntries(snap, role), snap };
  } catch (e) { log("context_warn", `[CONTEXT] role=${role}: snapshot not built (${e?.name || "error"})`); return null; }
}
/** The context of an agent loop without its own (chat, management), logged. */
export function loopContext(role, opts) {
  const c = roleContext(role, opts);
  if (!c) return null;
  const manifest = contextManifest(role, c.entries);
  log("context", `${manifest.log} (snapshot ${c.id}${c.shown ? "" : ", shadow"})`);
  if (c.shown && manifest.ok < manifest.total) c.text += `\n${manifest.line}`;
  return c;
}

let _last = null; // { at, context } — the one-question roles ask often; half a minute old is the same situation
/** For questions that must not wait and only name the snapshot, or take a few facts of it (position agent, straddle). */
export function quickContext(now = Date.now()) {
  if (currentContextMode() === "off") return null;
  if (!_last || now - _last.at > 30_000 || now < _last.at || _last.context?.shown !== (currentContextMode() === "on")) _last = { at: now, context: roleContext("GENERAL", { now }) };
  return _last.context;
}
/** { now: … } for the straddle question's data, or {} unless the mode is on. */
export function straddleNow() {
  try { const c = quickContext(); return c?.shown ? { now: straddleFacts(c.snap) } : {}; } catch { return {}; }
}
