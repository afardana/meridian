// rule-mode.js — one parser for the rule "mode" keys (off | shadow | enforce and friends).
//
// Leaf module (no imports). Every mode key used to be parsed at its own call site, with its own
// coercion and its own answer for a missing or unknown value. Those answers DIFFER BY DESIGN
// and are kept exactly as they were (2026-11-05 refactor; no rule changes behaviour):
//   - tvlFloorExitMode / holdThinPoolLimitMode: ABSENT → enforce (operator asked for them live),
//     a present but unknown value → shadow (a typo must never enforce);
//   - rugFilterMode: missing → off, but an unknown string acted like log_only (it is neither
//     "off" nor "enforce" where it is read), so unknown → log_only;
//   - profitGraceStopLossMode: anything but "active" → paused;
//   - exitPriorityFeeFloorMode: absent → off, a present unknown value → shadow (log only);
//   - most of the others: missing / unknown → shadow.
// Case handling is kept per key too: most keys are case-sensitive ("ENFORCE" does NOT enforce),
// five are lower-cased before the comparison (harvestStraddleMode,
// harvestStraddleTrendCeilingMode, intelYieldWindowMode, rugFilterMode, criFilterMode). No key
// is trimmed by its parser (hiveMindPullMode's input is trimmed by hivemind.js sanitizeText
// first); the default normalisation ("trim-lower") is only for new keys.
//
// test/rule-mode.test.js pins every key's allowed set, fallback, unknown value and case rule.

/**
 * ruleMode(raw, { allowed, fallback, unknown, normalize, missing })
 *   allowed:   the valid modes (a valid value is returned as normalised)
 *   fallback:  returned for a missing value
 *   unknown:   returned for a present value outside `allowed` (default: fallback)
 *   normalize: "trim-lower" (default) | "lower" (String().toLowerCase(), no trim) |
 *              "string" (String(), case-sensitive) | "strict" (no coercion at all)
 *   missing:   "empty" (default: null / undefined / "" after normalising) | "nullish" (null /
 *              undefined only — "" is an unknown value) | "falsy" (any falsy value)
 */
export function ruleMode(raw, { allowed, fallback, unknown = fallback, normalize = "trim-lower", missing = "empty" } = {}) {
  if (!Array.isArray(allowed) || allowed.length === 0) throw new TypeError("ruleMode: allowed must be a non-empty array");
  if (missing === "falsy" ? !raw : raw == null) return fallback;
  let v;
  switch (normalize) {
    case "strict": v = raw; break;
    case "string": v = String(raw); break;
    case "lower": v = String(raw).toLowerCase(); break;
    case "trim-lower": v = String(raw).trim().toLowerCase(); break;
    default: throw new TypeError(`ruleMode: unknown normalize "${normalize}"`);
  }
  if (missing === "empty" && v === "") return fallback;
  return allowed.includes(v) ? v : unknown;
}

const OSE = Object.freeze(["off", "shadow", "enforce"]);
const OS = Object.freeze(["off", "shadow"]);
const spec = (s) => Object.freeze(s);

// Per key: the parse each call site used before 2026-11-05, written as a ruleMode spec.
// (The code DEFAULT a key gets in config.js when user-config.json lacks it is a separate thing
// and is noted where it differs from the parser's fallback.)
export const RULE_MODE_SPECS = Object.freeze({
  // state.js profitGraceStopLossMode(); config.js load. Was: === "active" ? "active" : "paused".
  profitGraceStopLossMode: spec({ allowed: Object.freeze(["paused", "active"]), fallback: "paused", normalize: "strict" }),
  // grace-release-shadow.js graceEarlyReleaseMode() + config.js load. Was: === "off" ? "off" : "shadow"
  // (enforce is not built, so it reads as shadow).
  graceEarlyReleaseMode: spec({ allowed: OS, fallback: "shadow", normalize: "strict" }),
  // grace-lock-shadow.js graceLockShadowConfig() + config.js load (2026-11-24; no earlier parse).
  // Log only: enforce is not built, so anything but "off" reads as shadow.
  graceLockShadowMode: spec({ allowed: OS, fallback: "shadow", normalize: "strict" }),
  // reading-guard-shadow.js readingGuardMode() + config.js load (2026-11-25; no earlier parse).
  // Log only: enforce is not built, so anything but "off" reads as shadow.
  readingGuardMode: spec({ allowed: OS, fallback: "shadow", normalize: "strict" }),
  // stop-confirm-shadow.js stopConfirmShadowMode() + config.js load (2026-12-30; no earlier parse).
  // Log only: enforce is not built, so anything but "off" reads as shadow.
  stopConfirmShadowMode: spec({ allowed: OS, fallback: "shadow", normalize: "strict" }),
  // trail-start-shadow.js trailStartShadowMode() + config.js load (2026-12-30; no earlier parse).
  // Log only: enforce is not built, so anything but "off" reads as shadow.
  trailStartShadowMode: spec({ allowed: OS, fallback: "shadow", normalize: "strict" }),
  // hold-limit-bounce-shadow.js holdLimitBounceConfig() + config.js load (2026-11-29; no earlier
  // parse). Log only: enforce is not built, so "enforce" and any unknown value read as shadow
  // (config.js keeps a stored "enforce" so index.js can log it once).
  holdLimitBounceMode: spec({ allowed: OS, fallback: "shadow", normalize: "strict" }),
  // trail-reread-shadow.js trailRereadConfig() + config.js load (2026-12-01; no earlier parse).
  // Enforce built 2026-12-17 (trail-reread-enforce.js): off | shadow | enforce; absent and any
  // unknown value read as shadow.
  trailRereadShadowMode: spec({ allowed: OSE, fallback: "shadow", normalize: "strict" }),
  // grace-backstop.js graceBackstopConfig() + config.js load (2026-12-18; no earlier parse). A
  // −20 % stop inside a paused profit grace: absent and any unknown value → shadow (log only — a
  // typo never closes). enforce is set by the operator in user-config.json (update_config: off | shadow).
  graceBackstopStopMode: spec({ allowed: OSE, fallback: "shadow", normalize: "strict" }),
  // fresh-lane.js freshLaneConfig() + config.js load (2026-11-27; no earlier parse). Capture
  // only: enforce is not built, so anything but "off" reads as shadow.
  freshLaneMode: spec({ allowed: OS, fallback: "shadow", normalize: "strict" }),
  // tvl-relative-exit.js tvlRelativeExitConfig() (2026-11-27; no earlier parse). Log only: enforce is
  // not built, so "enforce" and any unknown value read as shadow (config.js keeps a stored
  // "enforce" so the caller can log it once).
  tvlRelativeExitMode: spec({ allowed: OS, fallback: "shadow", normalize: "strict" }),
  // flow-guard.js flowGuardShadowMode() + config.js load (2026-11-27; no earlier parse). The
  // shadow evaluates the default thresholds on positions that are NOT armed; log only, there is
  // no enforce (arming a position is the live path), so anything but "off" reads as shadow.
  flowGuardShadowMode: spec({ allowed: OS, fallback: "shadow", normalize: "strict" }),
  // flow-guard.js flowGuardMode() + config.js load (2026-11-27): the global kill switch of the
  // operator-armed guards. Absent → armed; any other value outside the set → off (fail closed).
  flowGuardMode: spec({ allowed: Object.freeze(["armed", "off"]), fallback: "armed", unknown: "off", normalize: "strict", missing: "nullish" }),
  // close-audit-group.js normalizeGroupMode(v, fallback) + config.js load: unknown → shadow. The
  // cycle runner (index.js, runGroupAuditCycle) reads an unknown value as off (fallback "off").
  closeAuditGroupMode: spec({ allowed: OSE, fallback: "shadow", normalize: "strict" }),
  // intel-score.js resolveYieldWindowMode(). Was: String(x ?? "legacy").toLowerCase() === "log".
  // (config.js default when the key is absent: "log".)
  intelYieldWindowMode: spec({ allowed: Object.freeze(["legacy", "log"]), fallback: "legacy", normalize: "lower", missing: "nullish" }),
  // hivemind.js getHiveMindPullMode(): the raw value is sanitizeText()-ed first (trims, strips
  // <>` and collapses whitespace); then === "manual" ? "manual" : "auto".
  hiveMindPullMode: spec({ allowed: Object.freeze(["auto", "manual"]), fallback: "auto", normalize: "strict" }),
  // first-entry-probation.js firstEntryProbationConfig(). Unknown → shadow.
  firstEntryProbationMode: spec({ allowed: OSE, fallback: "shadow", normalize: "strict" }),
  // max-hold.js maxHoldConfig(). Unknown → shadow (a typo must never enforce).
  maxHoldMode: spec({ allowed: OSE, fallback: "shadow", normalize: "strict" }),
  maxHoldEvolveMode: spec({ allowed: OSE, fallback: "shadow", normalize: "strict" }),
  // tvl-floor-exit.js tvlFloorExitConfig() + config.js load. Absent (null / undefined) → enforce;
  // any other value outside the set ("" included) → shadow.
  tvlFloorExitMode: spec({ allowed: OSE, fallback: "enforce", unknown: "shadow", normalize: "strict", missing: "nullish" }),
  // tvl-floor-distress.js tvlFloorDistressConfig() + config.js load (2026-11-28; no earlier parse).
  // The distress gate on the TVL exit: absent and any unknown value → enforce (the gate only ever
  // REMOVES closes, so a typo falls on the side that closes less — the operator's instruction).
  tvlFloorExitDistressMode: spec({ allowed: OSE, fallback: "enforce", normalize: "strict", missing: "nullish" }),
  // tvl-floor-liquidity.js tvlFloorLiquidityConfig() + config.js load (2026-11-29; no earlier parse).
  // The liquidity gate on the TVL exit: absent and any unknown value → enforce (it only REMOVES closes).
  tvlFloorExitLiquidityMode: spec({ allowed: OSE, fallback: "enforce", normalize: "strict", missing: "nullish" }),
  // hold-thin-limit.js holdThinLimitConfig(). Same rule as the TVL exit.
  holdThinPoolLimitMode: spec({ allowed: OSE, fallback: "enforce", unknown: "shadow", normalize: "strict", missing: "nullish" }),
  // tx-unindexed.js txUnindexedGuardMode() + config.js load (2026-12-21; no earlier parse). A reading
  // taken while a transaction on the position is not yet in Meteora's record: absent and any
  // unknown value → shadow (fast retry + logs + record, readings stay trusted). enforce (the
  // reading is not management-ready, which pauses exits) is set by the operator in
  // user-config.json (update_config: off | shadow).
  txUnindexedGuardMode: spec({ allowed: OSE, fallback: "shadow", normalize: "strict" }),
  // hold-take-profit.js holdTakeProfitConfig() + config.js load (2026-12-06; no earlier parse). The
  // fixed take-profit on HOLD: absent (null / undefined) → off (ships off); any other value outside
  // the set ("" included) → shadow (log only — a typo never closes a held position). Operator only.
  holdTakeProfitMode: spec({ allowed: OSE, fallback: "off", unknown: "shadow", normalize: "strict", missing: "nullish" }),
  // tools/screening.js + tools/executor.js. Was: String(x ?? "shadow"), then !== "off" / === "enforce".
  pumpGateMode: spec({ allowed: OSE, fallback: "shadow", normalize: "string", missing: "nullish" }),
  reentryGateMode: spec({ allowed: OSE, fallback: "shadow", normalize: "string", missing: "nullish" }),
  // post-stop-cooldown.js postStopCooldownConfig() + config.js load. Unknown → shadow (a typo must never enforce).
  postStopCooldownMode: spec({ allowed: OSE, fallback: "shadow", normalize: "strict" }),
  // tvl-lane.js degenLaneConfig() + config.js load (2026-12-27; no earlier parse). The degen entry
  // lane: absent and any unknown value → shadow (log only — a typo never admits a pool).
  degenLaneMode: spec({ allowed: OSE, fallback: "shadow", normalize: "strict" }),
  // runup-entry.js runupEntryConfig() + config.js load (2026-12-28; no earlier parse). The two-sided
  // entry after a price rise: absent and any unknown value → shadow (log only — a typo never buys).
  runupEntryMode: spec({ allowed: OSE, fallback: "shadow", normalize: "strict" }),
  // Who picks that entry's bins (2026-12-29): absent → llm (operator), any unknown value → fixed.
  runupEntryRangeMode: spec({ allowed: Object.freeze(["fixed", "llm"]), fallback: "llm", unknown: "fixed", normalize: "strict", missing: "nullish" }),
  // wide-for-big.js wideForBigSettings() (2027-01-01): absent and any unknown value → off.
  wideRangeForBigMode: spec({ allowed: Object.freeze(["off", "enforce"]), fallback: "off", normalize: "strict" }),
  // same-token-pool.js sameTokenPreference() + config.js load (2026-12-28; no earlier parse).
  // Which eligible pool of a token is admitted: absent and any unknown value → fee_pct.
  sameTokenPoolPreference: spec({ allowed: Object.freeze(["fee_pct", "fee_rate"]), fallback: "fee_pct", normalize: "strict" }),
  // same-token-pool.js txFloorScope() + config.js load (2026-12-29; no earlier parse). What the
  // trades-per-minute floor is judged on: absent and any unknown value → token.
  txFloorScope: spec({ allowed: Object.freeze(["token", "pool"]), fallback: "token", normalize: "strict" }),
  // fee-edge.js evaluateFeeEdgeGate() + tools/executor.js (String(x ?? "shadow"), enforce not
  // built → shadow); config.js load is strict ["off","shadow"].includes(x) ? x : "shadow".
  feeEdgeGateMode: spec({ allowed: OS, fallback: "shadow", normalize: "string", missing: "nullish" }),
  // harvest-straddle.js: String(x ?? "shadow").toLowerCase() — case-insensitive ("ENFORCE" enforces).
  harvestStraddleMode: spec({ allowed: OSE, fallback: "shadow", normalize: "lower", missing: "nullish" }),
  // straddle-decision.js: who decides a harvest. Anything unknown = rule (the trend rule, as before 2026-12-27).
  harvestStraddleDecisionMode: spec({ allowed: Object.freeze(["rule", "shadow", "llm"]), fallback: "rule", normalize: "strict" }),
  harvestStraddleTrendCeilingMode: spec({ allowed: OSE, fallback: "shadow", normalize: "lower", missing: "nullish" }),
  // state.js evaluateHoldDownside() / evaluateAdoptionPnlShadow(): String(x ?? "shadow") === "off"
  // (enforce not built); config.js load is strict ["off","shadow"].includes(x) ? x : "shadow".
  holdDownsideMode: spec({ allowed: OS, fallback: "shadow", normalize: "string", missing: "nullish" }),
  adoptionPnlShadowMode: spec({ allowed: OS, fallback: "shadow", normalize: "string", missing: "nullish" }),
  // redeposit-basis.js redepositBasisMode() + config.js load (2026-12-06; no earlier parse). A
  // same-range withdraw + re-deposit counted as a re-range for the PnL % basis: absent and any
  // unknown value → shadow (log only — a typo never moves the basis).
  redepositBasisMode: spec({ allowed: OSE, fallback: "shadow", normalize: "strict" }),
  // exit-fee-floor.js exitFeeFloorSettings() (2026-12-01, efficiency review S4; no earlier parse).
  // The exit priority-fee floor + pool cache key: absent → off (today's behaviour, the default);
  // any other value outside the set ("" included) → shadow (log only — a typo never enforces).
  exitPriorityFeeFloorMode: spec({ allowed: OSE, fallback: "off", unknown: "shadow", normalize: "strict", missing: "nullish" }),
  // jupiter-build-shadow.js jupiterBuildShadowMode() + config.js load (2026-12-01, efficiency review
  // J1; no earlier parse). Log-only capture: absent and any unknown value → off (no extra request).
  jupiterBuildShadowMode: spec({ allowed: OS, fallback: "off", unknown: "off", normalize: "strict" }),
  // screening-poller.js screeningPollerMode() + config.js load (2026-12-01, efficiency review Q1; no
  // earlier parse). Whether the PnL poller runs during a screening cycle: absent and any unknown
  // value → off (today's behaviour — a typo never lets the poller overlap the cycle).
  screeningPollerMode: spec({ allowed: OSE, fallback: "off", unknown: "off", normalize: "strict" }),
  // exit-watch.js exitRulesMode() + config.js load (2026-12-29; no earlier parse). The exit rules run at all
  // times: absent and any unknown value → off (a typo never lets operations run side by side).
  exitRulesAlwaysOn: spec({ allowed: OSE, fallback: "off", unknown: "off", normalize: "strict" }),
  // token-profile.js / decision-outcomes.js + config.js load (2026-12-30; no earlier parse). What the screener's
  // question says about the token and about its own earlier decisions: absent and any unknown value → off (the
  // prompt stays as it is). Shown only with contextSnapshotMode on. Operator only.
  tokenProfileMode: spec({ allowed: Object.freeze(["off", "shadow", "on"]), fallback: "off", unknown: "off", normalize: "strict" }),
  decisionOutcomesMode: spec({ allowed: Object.freeze(["off", "shadow", "on"]), fallback: "off", unknown: "off", normalize: "strict" }),
  // instance-lock.js instanceLockMode() (2026-12-21; no earlier parse). One daemon per data
  // directory: absent and any unknown value → warn (log + Telegram, start anyway — a typo never
  // refuses a start). Operator only; read at startup.
  singleInstanceLockMode: spec({ allowed: Object.freeze(["off", "warn", "enforce"]), fallback: "warn", normalize: "strict" }),
  // rug-signals.js getRugFilterConfig(): String(x || "off").toLowerCase(), read as !== "off" /
  // === "enforce" — so a falsy value is off and an unknown string behaves as log_only.
  // (config.js default when the key is absent: "log_only".)
  rugFilterMode: spec({ allowed: Object.freeze(["off", "log_only", "enforce"]), fallback: "off", unknown: "log_only", normalize: "lower", missing: "falsy" }),
  // rug-signals.js: String(x || "log_only").toLowerCase(), read the same way.
  criFilterMode: spec({ allowed: Object.freeze(["off", "log_only", "enforce"]), fallback: "log_only", normalize: "lower", missing: "falsy" }),
});

/** ruleMode with the key's spec; `overrides` replaces spec fields for one call site. */
export function modeFor(key, raw, overrides = undefined) {
  const s = RULE_MODE_SPECS[key];
  if (!s) throw new Error(`modeFor: unknown mode key ${key}`);
  return ruleMode(raw, overrides ? { ...s, ...overrides } : s);
}
