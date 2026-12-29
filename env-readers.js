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
import { holdTakeProfitConfig } from "./hold-take-profit.js";
import { holdThinLimitConfig } from "./hold-thin-limit.js";
import { getAllPerformance } from "./lessons.js";
import { llmServiceState } from "./llm-status.js";
import { log } from "./logger.js";
import { maxHoldConfig } from "./max-hold.js";
import { isManualOwner } from "./owner-tag.js";
import { isOperatorRecord } from "./perf-record.js";
import { positionAgentConfig } from "./position-agent-gate.js";
import { countPositionsTowardCap, positionReadProblem } from "./position-cap.js";
import { modeFor } from "./rule-mode.js";
import { DEFAULT_YOUNG_STOP_MAX_AGE_HOURS, DEFAULT_YOUNG_STOP_PCT, peekTrackedPosition } from "./state.js";
import { straddleDecisionMode } from "./straddle-decision.js";
import { storyServiceState } from "./token-story.js";
import { tvlFloorExitConfig } from "./tvl-floor-exit.js";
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
const stateOf = (mode) => (mode === "enforce" ? "live" : mode === "off" ? "off" : "log");

/** The exit rules as configured now, each through its own reader: [{ name, text, state: live | log | off }]. */
export function exitRulesInForce(m = config.management) {
  const rule = (on, live, name, state = "live") => ({ name, text: on ? live : name, state: on ? state : "off" });
  const tvl = tvlFloorExitConfig(m), thin = holdThinLimitConfig(m), htp = holdTakeProfitConfig(m), mh = maxHoldConfig(m);
  const fe = firstEntryProbationConfig(m), gb = graceBackstopConfig(m, { warn: null }), agent = positionAgentConfig(m);
  const straddle = modeFor("harvestStraddleMode", m.harvestStraddleMode);
  const by = straddleDecisionMode(m) === "llm" ? "asks the model" : "by the trend rule";
  const minutes = (v) => `${Number(v)}m`;
  return [
    rule(set(m.stopLossPct), `stop ${Number(m.stopLossPct)}%`, "stop"),
    rule(!!m.youngStopEnabled, `young-token stop ${Number(m.youngStopPct ?? DEFAULT_YOUNG_STOP_PCT)}% (token < ${Number(m.youngStopMaxAgeHours ?? DEFAULT_YOUNG_STOP_MAX_AGE_HOURS)}h at entry)`, "young-token stop"),
    rule(!!m.trailingTakeProfit, `trailing from +${Number(m.trailingTriggerPct ?? 3)}% drop ${Number(m.trailingDropPct ?? 1.5)}`, "trailing"),
    rule(set(m.takeProfitPct), `take-profit +${Number(m.takeProfitPct)}%`, "take-profit"),
    rule(m.roundTripHarvestEnabled === true, `harvest above range${straddle === "enforce" ? ` (re-centre or cash: ${by})` : " to cash"}`, "harvest"),
    rule(positive(m.outOfRangeWaitMinutesBelow), `below range ${minutes(m.outOfRangeWaitMinutesBelow)}`, "below-range close"),
    rule(positive(m.outOfRangeWaitMinutesAbove), `above range ${minutes(m.outOfRangeWaitMinutesAbove)}`, "above-range close"),
    rule(set(m.outOfRangeBinsToClose), `> ${Number(m.outOfRangeBinsToClose)} bins above range`, "far-above close"),
    rule(positive(m.outOfRangeBinsToCloseUnfilled), `never filled and > ${Number(m.outOfRangeBinsToCloseUnfilled)} bins above`, "unfilled-ladder close"),
    rule(positive(m.minFeePerTvl24h), `low yield < ${Number(m.minFeePerTvl24h)}%/24h`, "low yield"),
    rule(tvl.mode !== "off", `TVL exit < $${tvl.floorUsd}`, "TVL exit", stateOf(tvl.mode)),
    rule(thin.mode !== "off", `thin-pool HOLD limit ${thin.limitPct}%`, "thin-pool HOLD limit", stateOf(thin.mode)),
    rule(htp.mode !== "off" && htp.levelPct != null, `take-profit on HOLD +${htp.levelPct}%`, "take-profit on HOLD", stateOf(htp.mode)),
    rule(mh.mode !== "off", `max hold ${minutes(mh.minutes)}`, "max hold", stateOf(mh.mode)),
    rule(fe.mode !== "off", `first-entry stop ${fe.pct}%`, "first-entry stop", stateOf(fe.mode)),
    rule(gb.mode !== "off", `stop in grace ${effectiveGraceBackstopPct(gb.pct, m.stopLossPct)}%`, "stop in grace", stateOf(gb.mode)),
    rule(agent.mode !== "off", "position agent may defer a rule", "position agent", agent.mode === "on" ? "live" : "log"),
  ];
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
  ];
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
    tracked: (addr) => { const row = peekTrackedPosition(addr); return { row, manual: isManualOwner(row) }; },
    closes: () => recentCloses(now), limits: limitsNow, rules: () => ({ list: exitRulesInForce() }), services: () => ({ list: servicesNow({ now, role }) }),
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
