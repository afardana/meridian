// venues/dlmm-pro/texts.js — the sentence an adoption message of a DLMM Pro position ends with.
// Built from the modes in force, so it never promises more quiet than HOLD gives.
import { holdTakeProfitConfig, holdTakeProfitEnforcing } from "../../hold-take-profit.js";
import { holdThinLimitConfig } from "../../hold-thin-limit.js";
import { tvlFloorExitConfig } from "../../tvl-floor-exit.js";
import { flowGuardMode } from "../../flow-guard.js";
import { positionAgentMode } from "../../position-agent-gate.js";
import { isProPosition } from "./venue.js";

const usd = (n) => `$${Math.round(n).toLocaleString("en-US")}`;

/** What can still close a position on HOLD under these settings, in words. */
export function closesOnHold(tracked, mgmt) {
  const tvl = tvlFloorExitConfig(mgmt), thin = holdThinLimitConfig(mgmt);
  return [
    tvl.mode === "enforce" && `the TVL exit (pool under ${usd(tvl.floorUsd)})`,
    holdTakeProfitEnforcing(mgmt) && `the take-profit at ${holdTakeProfitConfig(mgmt).levelPct} %`,
    thin.mode === "enforce" && `the ${thin.limitPct} % limit for pools entered under ${usd(thin.tvlUsd)}`,
    tracked?.flow_guard?.armed_at && flowGuardMode(mgmt) === "armed" && "the flow guard you armed",
    positionAgentMode(mgmt) === "on" && mgmt?.positionAgentOnHold !== false && "the position agent",
  ].filter(Boolean);
}

/** "" for a DLMM position. Plain text. */
export function proAdoptionNote(tracked, mgmt) {
  if (!isProPosition(tracked)) return "";
  if (tracked.hold_mode !== true) return " The exit rules act on it as on a DLMM position.";
  const why = /^DLMM Pro: (.+)$/.exec(String(tracked.hold_reason))?.[1];
  const list = closesOnHold(tracked, mgmt);
  const still = list.length ? `Until you release it, only these can close it: ${list.join(", ")}.` : "No rule closes it until you release it.";
  return ` It is ON HOLD${why ? `: ${why}` : ""}. ${still} Fees are still claimed.`;
}
