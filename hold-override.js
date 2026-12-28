/**
 * The one way an automatic close gets through the HOLD guards (2026-10-11).
 *
 * Three rules close a held position: the TVL exit (tvl-floor-exit.js), the thin-pool hold
 * limit (hold-thin-limit.js) and the operator-armed flow guard (flow-guard.js, 2026-11-27).
 * All use this single authorisation, checked identically at the
 * three guards (index.js executeManagementActions, tools/executor.js close_position,
 * tools/dlmm.js closePositionUnchecked). A close passes only when ALL hold:
 *   - the caller asked for it by rule name (`hold_override: "tvl_floor" | "hold_limit" | "flow_guard"`);
 *   - that rule is in enforce mode right now;
 *   - the position carries that rule's confirmation stamp (written by the rule itself, in
 *     process, after its own proof completed), and the stamp is at most HOLD_OVERRIDE_TTL_MS old.
 * So the argument alone — e.g. set by a model in tool args — opens nothing, a stale stamp
 * opens nothing, a stamp of one rule does not serve the other, and `hold_mode` is never toggled.
 * A position the operator marked hands-off (hands-off.js, 2026-11-27) opens for neither the TVL
 * exit nor the thin-pool limit while that is in force, whatever stamp it carries. The flow
 * guard is the exception (`overridesHandsOff`): it exists only because the operator armed it on
 * that one position, so it is the operator's explicit instruction; its stamp is valid only while
 * the guard is still armed (`flow_guard.armed_at`), so disarming closes the door at once.
 * The thin-pool limit never opens for a position whose token was young at entry
 * (hold-thin-limit.js youngTokenStatus, holdThinPoolYoungTokenHours, 2026-11-28).
 * The TVL exit never opens for a streak its distress gate held back (tvl-floor-distress.js,
 * tvlFloorExitDistressMode=enforce, 2026-11-28) — the rule also drops its stamp when it holds back.
 * Likewise for a streak its liquidity gate held back (tvl-floor-liquidity.js,
 * tvlFloorExitLiquidityMode=enforce, 2026-11-29).
 * Take profit on HOLD (hold-take-profit.js, 2026-12-06): `hold_override: "take_profit"`, stamp
 * `hold_take_profit.streak.confirmed_at`, enforcing only with holdTakeProfitMode=enforce and a
 * level in force; refused under hands-off (like the TVL exit and the thin-pool limit) and while a
 * profit grace is active (the rule never stamps there; belt and braces).
 * Finishing a half-finished close (close-resume.js, 2026-12-28): `hold_override: "close_resume"`. Not a
 * rule: the close was authorised when it started (by a rule above or by the operator) and part of it
 * has landed. Its stamp is `close_in_progress.resume_at`; a HOLD or hands-off set AFTER the close
 * started removes the marker, so it never works against a newer instruction.
 * Position agent (close-runner.js, 2026-12-28): `hold_override: "position_agent"`, stamp `agent_stamp.at`
 * valid 60 s, written only by the runner right before a close it has fully re-validated; opens only
 * with positionAgentMode=on, positionAgentOnHold and an unchanged `agent_seq`; never under hands-off.
 */
import { tvlFloorExitConfig, TVL_FLOOR_CONFIRM_TTL_MS, TVL_FLOOR_HOLD_OVERRIDE } from "./tvl-floor-exit.js";
import { tvlFloorDistressConfig } from "./tvl-floor-distress.js";
import { tvlFloorLiquidityConfig } from "./tvl-floor-liquidity.js";
import { holdThinLimitConfig, HOLD_LIMIT_HOLD_OVERRIDE, youngTokenStatus } from "./hold-thin-limit.js";
import { handsOffActive } from "./hands-off.js";
import { CLOSE_RESUME_HOLD_OVERRIDE, closeResumeRevoked } from "./close-resume.js";
import { FLOW_GUARD_HOLD_OVERRIDE, flowGuardMode } from "./flow-guard.js";
import { positionAgentConfig } from "./position-agent-gate.js";
import { HOLD_TAKE_PROFIT_HOLD_OVERRIDE, holdTakeProfitEnforcing, profitGraceActive } from "./hold-take-profit.js";

/** How long a confirmation lets a close through the HOLD guards (one value for every rule). */
export const HOLD_OVERRIDE_TTL_MS = TVL_FLOOR_CONFIRM_TTL_MS;

export const POSITION_AGENT_HOLD_OVERRIDE = "position_agent";
export const AGENT_STAMP_TTL_MS = 60_000;

/** rule name → where its stamp lives on the tracked position, and whether it is enforcing. */
export const HOLD_OVERRIDE_RULES = Object.freeze({
  [TVL_FLOOR_HOLD_OVERRIDE]: Object.freeze({
    label: "TVL exit",
    stampOf: (tracked) => tracked?.tvl_floor_exit?.confirmed_at ?? null,
    enforcing: (mgmt) => tvlFloorExitConfig(mgmt).mode === "enforce",
    // Distress gate (tvl-floor-distress.js, 2026-11-28): a streak the gate held back never opens,
    // whatever stamp it carries (the rule drops the stamp when it holds back; belt and braces).
    // Liquidity gate (tvl-floor-liquidity.js, 2026-11-29): the same for a streak it held back.
    blocked: (tracked, mgmt) => (tvlFloorDistressConfig(mgmt).mode === "enforce" && tracked?.tvl_floor_exit?.distress?.held_back === true)
      || (tvlFloorLiquidityConfig(mgmt, { warn: null }).mode === "enforce" && tracked?.tvl_floor_exit?.liquidity?.held_back === true),
  }),
  [HOLD_LIMIT_HOLD_OVERRIDE]: Object.freeze({
    label: "thin-pool hold limit",
    stampOf: (tracked) => tracked?.hold_thin_limit?.streak?.confirmed_at ?? null,
    enforcing: (mgmt) => holdThinLimitConfig(mgmt).mode === "enforce",
    // Young-token exemption (2026-11-28): a position whose token was young at entry never opens
    // for this rule, whatever stamp it carries (the rule writes none for it; belt and braces).
    blocked: (tracked, mgmt) => youngTokenStatus(tracked, mgmt).young === true,
  }),
  [FLOW_GUARD_HOLD_OVERRIDE]: Object.freeze({
    label: "flow guard",
    // The stamp counts only while the guard is armed (disarm clears it anyway).
    stampOf: (tracked) => (tracked?.flow_guard?.armed_at ? tracked?.flow_guard?.confirmed_at ?? null : null),
    // Arming the position is the enforcement; the global kill switch flowGuardMode=off refuses it.
    enforcing: (mgmt) => flowGuardMode(mgmt) === "armed",
    overridesHandsOff: true,
  }),
  [HOLD_TAKE_PROFIT_HOLD_OVERRIDE]: Object.freeze({
    label: "take profit on HOLD",
    stampOf: (tracked) => tracked?.hold_take_profit?.streak?.confirmed_at ?? null,
    enforcing: (mgmt) => holdTakeProfitEnforcing(mgmt),
    // A profit grace pauses the take-profit (as for a non-held position): the rule writes no stamp
    // there; a stamp that somehow exists does not open the guards either.
    blocked: (tracked, mgmt) => profitGraceActive(tracked, mgmt),
  }),
  [CLOSE_RESUME_HOLD_OVERRIDE]: Object.freeze({
    label: "half-finished close",
    stampOf: (tracked) => tracked?.close_in_progress?.resume_at ?? null,
    enforcing: () => true,
    overridesHandsOff: true,
    // Started by the flow guard, which the operator has disarmed or switched off since.
    blocked: (tracked, mgmt) => closeResumeRevoked(tracked, flowGuardMode(mgmt) === "armed"),
  }),
  [POSITION_AGENT_HOLD_OVERRIDE]: Object.freeze({
    label: "position agent",
    ttlMs: AGENT_STAMP_TTL_MS,
    stampOf: (tracked) => (tracked?.agent_stamp?.action === "close" ? tracked.agent_stamp.at ?? null : null),
    enforcing: (mgmt) => { const c = positionAgentConfig(mgmt); return c.mode === "on" && c.onHold; },
    blocked: (tracked) => !Number.isInteger(tracked?.agent_seq) || tracked.agent_stamp?.seq !== tracked.agent_seq,
  }),
});

/**
 * @param {object|null} tracked    the tracked position
 * @param {object} mgmt            config.management
 * @param {*} requested            the `hold_override` value the caller passed
 * @returns {boolean}
 */
export function holdOverrideActive(tracked, mgmt, requested, nowMs = Date.now()) {
  if (typeof requested !== "string" || !Object.prototype.hasOwnProperty.call(HOLD_OVERRIDE_RULES, requested)) return false;
  const rule = HOLD_OVERRIDE_RULES[requested];
  // Operator hands-off: no rule overrides this hold, except the operator's own flow guard.
  if (handsOffActive(tracked, nowMs) && rule.overridesHandsOff !== true) return false;
  if (!rule.enforcing(mgmt)) return false;
  if (typeof rule.blocked === "function" && rule.blocked(tracked, mgmt)) return false;
  const stamp = rule.stampOf(tracked);
  const at = stamp ? new Date(stamp).getTime() : NaN;
  return Number.isFinite(at) && nowMs >= at && nowMs - at <= (rule.ttlMs ?? HOLD_OVERRIDE_TTL_MS);
}

/** For the guard's log line: which rule opened it, and when it was confirmed. */
export function describeHoldOverride(tracked, requested) {
  const rule = typeof requested === "string" && Object.prototype.hasOwnProperty.call(HOLD_OVERRIDE_RULES, requested) ? HOLD_OVERRIDE_RULES[requested] : null;
  return rule ? `${rule.label} confirmed ${rule.stampOf(tracked)}` : "no rule";
}
