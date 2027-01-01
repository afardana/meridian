// rule-mode.js: one parser for the rule mode keys (2026-11-05 refactor).
// For every key: the allowed set, the fallback for a missing value, the answer for an unknown
// value and the case rule — and, over a grid of raw values, equality with the parse the call
// site used before the refactor (copied verbatim below as LEGACY). For the inline parses that
// used to keep an unknown string (e.g. "bogus") and compare it with "off" / "enforce", LEGACY
// returns the mode that string acted as.
process.env.OPENAI_API_KEY = "mock-key";
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";

import assert from "node:assert/strict";
import { ruleMode, modeFor, RULE_MODE_SPECS } from "../rule-mode.js";

// ── ruleMode itself ─────────────────────────────────────────────────────────────────────────
const A = ["off", "shadow", "enforce"];
assert.equal(ruleMode(" Enforce ", { allowed: A, fallback: "shadow" }), "enforce"); // default trim-lower
assert.equal(ruleMode("", { allowed: A, fallback: "shadow", unknown: "off" }), "shadow"); // "" is missing by default
assert.equal(ruleMode("   ", { allowed: A, fallback: "shadow", unknown: "off" }), "shadow");
assert.equal(ruleMode(null, { allowed: A, fallback: "x" }), "x");
assert.equal(ruleMode(undefined, { allowed: A, fallback: "x" }), "x");
assert.equal(ruleMode("bogus", { allowed: A, fallback: "shadow", unknown: "off" }), "off");
assert.equal(ruleMode("bogus", { allowed: A, fallback: "shadow" }), "shadow"); // unknown defaults to fallback
assert.equal(ruleMode("", { allowed: A, fallback: "enforce", unknown: "shadow", missing: "nullish" }), "shadow");
assert.equal(ruleMode(0, { allowed: A, fallback: "off", unknown: "x", missing: "falsy", normalize: "lower" }), "off");
assert.equal(ruleMode(["off"], { allowed: A, fallback: "s", normalize: "strict" }), "s"); // strict: no coercion
assert.equal(ruleMode(["off"], { allowed: A, fallback: "s", normalize: "string" }), "off"); // String(["off"])
assert.equal(ruleMode("OFF", { allowed: A, fallback: "s", normalize: "string" }), "s");
assert.equal(ruleMode("OFF", { allowed: A, fallback: "s", normalize: "lower" }), "off");
assert.equal(ruleMode(" off", { allowed: A, fallback: "s", normalize: "lower" }), "s"); // lower does not trim
assert.throws(() => ruleMode("off", { allowed: [], fallback: "s" }));
assert.throws(() => ruleMode("off", { allowed: A, fallback: "s", normalize: "nope" }));
assert.throws(() => modeFor("notAKey", "off"));
assert.equal(modeFor("closeAuditGroupMode", "bogus", { fallback: "off" }), "off");

// ── per key: allowed set, fallback (missing), unknown value, case rule ────────────────────────
const KEYS = {
  //                                allowed                              missing      unknown     case-insensitive
  profitGraceStopLossMode:         [["paused", "active"],                "paused",    "paused",   false],
  graceEarlyReleaseMode:           [["off", "shadow"],                   "shadow",    "shadow",   false],
  graceLockShadowMode:             [["off", "shadow"],                   "shadow",    "shadow",   false],
  readingGuardMode:                [["off", "shadow"],                   "shadow",    "shadow",   false],
  stopConfirmShadowMode:           [["off", "shadow"],                   "shadow",    "shadow",   false],
  trailStartShadowMode:            [["off", "shadow"],                   "shadow",    "shadow",   false],
  holdLimitBounceMode:             [["off", "shadow"],                   "shadow",    "shadow",   false],
  trailRereadShadowMode:           [["off", "shadow", "enforce"],        "shadow",    "shadow",   false],
  graceBackstopStopMode:           [["off", "shadow", "enforce"],        "shadow",    "shadow",   false],
  sameTokenPoolPreference:         [["fee_pct", "fee_rate"],             "fee_pct",   "fee_pct",  false],
  txFloorScope:                    [["token", "pool"],                   "token",     "token",    false],
  runupEntryMode:                  [["off", "shadow", "enforce"],        "shadow",    "shadow",   false],
  wideRangeForBigMode:             [["off", "enforce"],                  "off",       "off",      false],
  runupEntryRangeMode:             [["fixed", "llm"],                    "llm",       "fixed",    false],
  degenLaneMode:                   [["off", "shadow", "enforce"],        "shadow",    "shadow",   false],
  harvestStraddleDecisionMode:     [["rule", "shadow", "llm"],           "rule",      "rule",     false],
  freshLaneMode:                   [["off", "shadow"],                   "shadow",    "shadow",   false],
  tvlRelativeExitMode:             [["off", "shadow"],                   "shadow",    "shadow",   false],
  closeAuditGroupMode:            [["off", "shadow", "enforce"],        "shadow",    "shadow",   false],
  flowGuardShadowMode:             [["off", "shadow"],                   "shadow",    "shadow",   false],
  flowGuardMode:                   [["armed", "off"],                    "armed",     "off",      false],
  intelYieldWindowMode:            [["legacy", "log"],                   "legacy",    "legacy",   true],
  hiveMindPullMode:                [["auto", "manual"],                  "auto",      "auto",     false],
  firstEntryProbationMode:         [["off", "shadow", "enforce"],        "shadow",    "shadow",   false],
  maxHoldMode:                     [["off", "shadow", "enforce"],        "shadow",    "shadow",   false],
  maxHoldEvolveMode:               [["off", "shadow", "enforce"],        "shadow",    "shadow",   false],
  tvlFloorExitMode:                [["off", "shadow", "enforce"],        "enforce",   "shadow",   false],
  holdThinPoolLimitMode:           [["off", "shadow", "enforce"],        "enforce",   "shadow",   false],
  tvlFloorExitDistressMode:        [["off", "shadow", "enforce"],        "enforce",   "enforce",  false],
  tvlFloorExitLiquidityMode:       [["off", "shadow", "enforce"],        "enforce",   "enforce",  false],
  holdTakeProfitMode:              [["off", "shadow", "enforce"],        "off",       "shadow",   false],
  txUnindexedGuardMode:            [["off", "shadow", "enforce"],        "shadow",    "shadow",   false],
  pumpGateMode:                    [["off", "shadow", "enforce"],        "shadow",    "shadow",   false],
  reentryGateMode:                 [["off", "shadow", "enforce"],        "shadow",    "shadow",   false],
  postStopCooldownMode:            [["off", "shadow", "enforce"],        "shadow",    "shadow",   false],
  feeEdgeGateMode:                 [["off", "shadow"],                   "shadow",    "shadow",   false],
  harvestStraddleMode:             [["off", "shadow", "enforce"],        "shadow",    "shadow",   true],
  harvestStraddleTrendCeilingMode: [["off", "shadow", "enforce"],        "shadow",    "shadow",   true],
  holdDownsideMode:                [["off", "shadow"],                   "shadow",    "shadow",   false],
  adoptionPnlShadowMode:           [["off", "shadow"],                   "shadow",    "shadow",   false],
  exitPriorityFeeFloorMode:        [["off", "shadow", "enforce"],        "off",       "shadow",   false],
  redepositBasisMode:              [["off", "shadow", "enforce"],        "shadow",    "shadow",   false],
  jupiterBuildShadowMode:          [["off", "shadow"],                   "off",       "off",      false],
  screeningPollerMode:             [["off", "shadow", "enforce"],        "off",       "off",      false],
  exitRulesAlwaysOn:               [["off", "shadow", "enforce"],        "off",       "off",      false],
  tokenProfileMode:                [["off", "shadow", "on"],             "off",       "off",      false],
  decisionOutcomesMode:            [["off", "shadow", "on"],             "off",       "off",      false],
  singleInstanceLockMode:          [["off", "warn", "enforce"],          "warn",      "warn",     false],
  rugFilterMode:                   [["off", "log_only", "enforce"],      "off",       "log_only", true],
  criFilterMode:                   [["off", "log_only", "enforce"],      "log_only",  "log_only", true],
};
assert.deepEqual(Object.keys(RULE_MODE_SPECS).sort(), Object.keys(KEYS).sort());
for (const [key, [allowed, missing, unknown, ci]] of Object.entries(KEYS)) {
  assert.deepEqual([...RULE_MODE_SPECS[key].allowed], allowed, `${key} allowed`);
  for (const v of allowed) assert.equal(modeFor(key, v), v, `${key} ${v}`);
  assert.equal(modeFor(key, null), missing, `${key} null`);
  assert.equal(modeFor(key, undefined), missing, `${key} undefined`);
  assert.equal(modeFor(key, "bogus"), unknown, `${key} unknown`);
  const upper = allowed[allowed.length - 1].toUpperCase();
  assert.equal(modeFor(key, upper), ci ? allowed[allowed.length - 1] : unknown, `${key} case (${upper})`);
  assert.equal(modeFor(key, ` ${allowed[0]}`), unknown, `${key} is not trimmed`);
}

// ── equality with the pre-refactor parses ─────────────────────────────────────────────────────
// Effective mode of an inline String(x ?? "shadow") parse read as !== "off" / === "enforce".
const effOSE = (m) => (m === "off" ? "off" : m === "enforce" ? "enforce" : "shadow");
const effOS = (m) => (m === "off" ? "off" : "shadow");
const effRug = (m) => (m === "off" ? "off" : m === "enforce" ? "enforce" : "log_only");
function sanitizeText(text, maxLen = 400) { // hivemind.js, verbatim
  if (text == null) return null;
  const cleaned = String(text).replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").replace(/[<>`]/g, "").trim().slice(0, maxLen);
  return cleaned || null;
}
const LEGACY = {
  profitGraceStopLossMode: (x) => (x === "active" ? "active" : "paused"),
  graceEarlyReleaseMode: (x) => (x === "off" ? "off" : "shadow"),
  // added 2026-11-24 (grace-lock-shadow.js): no earlier parse; the spec IS the definition
  graceLockShadowMode: (x) => (x === "off" ? "off" : "shadow"),
  // added 2026-11-25 (reading-guard-shadow.js): no earlier parse; the spec IS the definition
  readingGuardMode: (x) => (x === "off" ? "off" : "shadow"),
  // added 2026-12-30 (stop-confirm-shadow.js): no earlier parse; the spec IS the definition
  stopConfirmShadowMode: (x) => (x === "off" ? "off" : "shadow"),
  trailStartShadowMode: (x) => (x === "off" ? "off" : "shadow"),
  // added 2026-11-29 (hold-limit-bounce-shadow.js): no earlier parse; the spec IS the definition
  holdLimitBounceMode: (x) => (x === "off" ? "off" : "shadow"),
  // added 2026-12-01 (trail-reread-shadow.js): no earlier parse; the spec IS the definition
  // enforce built 2026-12-17 (trail-reread-enforce.js)
  trailRereadShadowMode: (x) => (["off", "shadow", "enforce"].includes(x) ? x : "shadow"),
  // added 2026-12-18 (grace-backstop.js): no earlier parse; absent and unknown → shadow
  graceBackstopStopMode: (x) => (["off", "shadow", "enforce"].includes(x) ? x : "shadow"),
  // added 2026-12-27 (tvl-lane.js): no earlier parse; absent and unknown → shadow
  harvestStraddleDecisionMode: (x) => (["rule", "shadow", "llm"].includes(x) ? x : "rule"),
  // added 2026-12-28 (same-token-pool.js): no earlier parse; absent and unknown → fee_pct
  sameTokenPoolPreference: (x) => (x === "fee_rate" ? x : "fee_pct"),
  // added 2026-12-29 (same-token-pool.js): no earlier parse; absent and unknown → token
  txFloorScope: (x) => (x === "pool" ? x : "token"),
  // added 2026-12-28 (runup-entry.js): no earlier parse; absent and unknown → shadow
  // added 2026-12-29 (runup-entry.js): no earlier parse; absent → llm, unknown → fixed
  runupEntryRangeMode: (x) => (x == null || x === "llm" ? "llm" : "fixed"),
  runupEntryMode: (x) => (["off", "shadow", "enforce"].includes(x) ? x : "shadow"),
  // added 2027-01-01 (wide-for-big.js): no earlier parse; absent and unknown → off
  wideRangeForBigMode: (x) => (x === "enforce" ? x : "off"),
  degenLaneMode: (x) => (["off", "shadow", "enforce"].includes(x) ? x : "shadow"),
  // added 2026-11-27 (fresh-lane.js): no earlier parse; the spec IS the definition
  freshLaneMode: (x) => (x === "off" ? "off" : "shadow"),
  // added 2026-11-27 (flow-guard.js): no earlier parse; the spec IS the definition
  flowGuardShadowMode: (x) => (x === "off" ? "off" : "shadow"),
  // added 2026-11-27 (flow-guard.js kill switch): absent → armed, unknown → off (fail closed)
  flowGuardMode: (x) => (x == null ? "armed" : ["armed", "off"].includes(x) ? x : "off"),
  closeAuditGroupMode: (x) => (["off", "shadow", "enforce"].includes(x) ? x : "shadow"),
  intelYieldWindowMode: (x) => { const m = String(x ?? "legacy").toLowerCase(); return m === "log" ? "log" : "legacy"; },
  hiveMindPullMode: (x) => { const m = sanitizeText(x || "auto", 20) || "auto"; return m === "manual" ? "manual" : "auto"; },
  firstEntryProbationMode: (x) => (["off", "shadow", "enforce"].includes(x) ? x : "shadow"),
  tvlFloorExitMode: (x) => (["off", "shadow", "enforce"].includes(x) ? x : (x == null ? "enforce" : "shadow")),
  holdThinPoolLimitMode: (x) => (["off", "shadow", "enforce"].includes(x) ? x : (x == null ? "enforce" : "shadow")),
  // added 2026-11-28 (tvl-floor-distress.js): no earlier parse; absent and unknown → enforce
  tvlFloorExitDistressMode: (x) => (["off", "shadow", "enforce"].includes(x) ? x : "enforce"),
  // added 2026-11-29 (tvl-floor-liquidity.js): no earlier parse; absent and unknown → enforce
  tvlFloorExitLiquidityMode: (x) => (["off", "shadow", "enforce"].includes(x) ? x : "enforce"),
  // added 2026-12-01 (exit-fee-floor.js): no earlier parse; absent → off, unknown → shadow
  exitPriorityFeeFloorMode: (x) => (["off", "shadow", "enforce"].includes(x) ? x : (x == null ? "off" : "shadow")),
  // added 2026-12-06 (redeposit-basis.js): no earlier parse; absent and unknown → shadow
  redepositBasisMode: (x) => (["off", "shadow", "enforce"].includes(x) ? x : "shadow"),
  // added 2026-12-01 (jupiter-build-shadow.js): no earlier parse; anything but "shadow" → off
  jupiterBuildShadowMode: (x) => (x === "shadow" ? "shadow" : "off"),
  // added 2026-12-21 (instance-lock.js): no earlier parse; absent and unknown → warn
  singleInstanceLockMode: (x) => (["off", "warn", "enforce"].includes(x) ? x : "warn"),
  // added 2026-12-01 (screening-poller.js, efficiency review Q1): no earlier parse; anything outside the set → off
  screeningPollerMode: (x) => (["off", "shadow", "enforce"].includes(x) ? x : "off"),
  exitRulesAlwaysOn: (x) => (["off", "shadow", "enforce"].includes(x) ? x : "off"),
  tokenProfileMode: (x) => (["off", "shadow", "on"].includes(x) ? x : "off"),
  decisionOutcomesMode: (x) => (["off", "shadow", "on"].includes(x) ? x : "off"),
  // added 2026-12-06 (hold-take-profit.js): no earlier parse; absent → off, any other unknown → shadow
  holdTakeProfitMode: (x) => (["off", "shadow", "enforce"].includes(x) ? x : (x == null ? "off" : "shadow")),
  pumpGateMode: (x) => effOSE(String(x ?? "shadow")),
  reentryGateMode: (x) => effOSE(String(x ?? "shadow")),
  feeEdgeGateMode: (x) => effOS(String(x ?? "shadow")),
  harvestStraddleMode: (x) => effOSE(String(x ?? "shadow").toLowerCase()),
  harvestStraddleTrendCeilingMode: (x) => effOSE(String(x ?? "shadow").toLowerCase()),
  holdDownsideMode: (x) => effOS(String(x ?? "shadow")),
  adoptionPnlShadowMode: (x) => effOS(String(x ?? "shadow")),
  rugFilterMode: (x) => effRug(String(x || "off").toLowerCase()),
  criFilterMode: (x) => effRug(String(x || "log_only").toLowerCase()),
};
const RAW = [
  null, undefined, "", " ", 0, 1, false, true, NaN, ["off"], {},
  "off", "shadow", "enforce", "paused", "active", "legacy", "log", "auto", "manual", "log_only",
  "OFF", "Shadow", "ENFORCE", "Active", "LOG", "Manual", "LOG_ONLY", " off", "enforce ", " manual ",
  "bogus", "on", "enforced", "of",
];
for (const [key, legacy] of Object.entries(LEGACY)) {
  // hivemind.js sanitizes before parsing; the other sites hand the raw value over.
  const parse = key === "hiveMindPullMode" ? (x) => modeFor(key, sanitizeText(x || "auto", 20)) : (x) => modeFor(key, x);
  for (const x of RAW) assert.equal(parse(x), legacy(x), `${key}(${String(x)})`);
}

// ── the exported parsers use it ───────────────────────────────────────────────────────────────
const { profitGraceStopLossMode } = await import("../state.js");
const { graceEarlyReleaseMode } = await import("../grace-release-shadow.js");
const { normalizeGroupMode } = await import("../close-audit-group.js");
const { resolveYieldWindowMode } = await import("../intel-score.js");
const { firstEntryProbationConfig } = await import("../first-entry-probation.js");
const { tvlFloorExitConfig } = await import("../tvl-floor-exit.js");
const { holdThinLimitConfig } = await import("../hold-thin-limit.js");
const { getRugFilterConfig } = await import("../rug-signals.js");
const { evaluateFeeEdgeGate } = await import("../fee-edge.js");
const { evaluateTrendCeiling } = await import("../harvest-straddle.js");
const { graceLockShadowConfig } = await import("../grace-lock-shadow.js");
const { readingGuardMode } = await import("../reading-guard-shadow.js");
const { holdLimitBounceConfig } = await import("../hold-limit-bounce-shadow.js");
const { trailRereadConfig } = await import("../trail-reread-shadow.js");
const { freshLaneConfig } = await import("../fresh-lane.js");
const { tvlFloorDistressConfig } = await import("../tvl-floor-distress.js");
const { tvlFloorLiquidityConfig } = await import("../tvl-floor-liquidity.js");
const { exitFeeFloorSettings } = await import("../exit-fee-floor.js");
const { jupiterBuildShadowMode } = await import("../jupiter-build-shadow.js");
const { screeningPollerMode } = await import("../screening-poller.js");
for (const x of RAW) {
  assert.equal(screeningPollerMode({ screeningPollerMode: x }), LEGACY.screeningPollerMode(x));
  assert.equal(jupiterBuildShadowMode({ jupiterBuildShadowMode: x }), LEGACY.jupiterBuildShadowMode(x));
  assert.equal(readingGuardMode({ readingGuardMode: x }), LEGACY.readingGuardMode(x));
  assert.equal(exitFeeFloorSettings({ exitPriorityFeeFloorMode: x }).mode, LEGACY.exitPriorityFeeFloorMode(x));
  assert.equal(holdLimitBounceConfig({ holdLimitBounceMode: x }).mode, LEGACY.holdLimitBounceMode(x));
  assert.equal(trailRereadConfig({ trailRereadShadowMode: x }).mode, LEGACY.trailRereadShadowMode(x));
  assert.equal(freshLaneConfig({ freshLaneMode: x }).mode, LEGACY.freshLaneMode(x));
  assert.equal(profitGraceStopLossMode({ profitGraceStopLossMode: x }), LEGACY.profitGraceStopLossMode(x));
  assert.equal(graceEarlyReleaseMode({ graceEarlyReleaseMode: x }), LEGACY.graceEarlyReleaseMode(x));
  assert.equal(graceLockShadowConfig({ graceLockShadowMode: x }).mode, LEGACY.graceLockShadowMode(x));
  assert.equal(normalizeGroupMode(x), LEGACY.closeAuditGroupMode(x));
  assert.equal(normalizeGroupMode(x, "off"), ["off", "shadow", "enforce"].includes(x) ? x : "off");
  assert.equal(firstEntryProbationConfig({ firstEntryProbationMode: x }).mode, LEGACY.firstEntryProbationMode(x));
  assert.equal(tvlFloorExitConfig({ tvlFloorExitMode: x }).mode, LEGACY.tvlFloorExitMode(x));
  assert.equal(holdThinLimitConfig({ holdThinPoolLimitMode: x }).mode, LEGACY.holdThinPoolLimitMode(x));
  assert.equal(tvlFloorDistressConfig({ tvlFloorExitDistressMode: x }).mode, LEGACY.tvlFloorExitDistressMode(x));
  assert.equal(tvlFloorLiquidityConfig({ tvlFloorExitLiquidityMode: x }).mode, LEGACY.tvlFloorExitLiquidityMode(x));
  assert.equal(getRugFilterConfig({ rugFilterMode: x }).mode, LEGACY.rugFilterMode(x));
  assert.equal(getRugFilterConfig({ criFilterMode: x }).criFilterMode, LEGACY.criFilterMode(x));
  assert.equal(evaluateFeeEdgeGate(1, { feeEdgeGateMode: x }).wouldSkip, LEGACY.feeEdgeGateMode(x) === "off" ? null : true);
  assert.equal(evaluateTrendCeiling({ netGainPct: 20 }, { harvestStraddleTrendCeilingMode: x }).wouldSkip, LEGACY.harvestStraddleTrendCeilingMode(x) !== "off");
}
for (const x of RAW) {
  if (x == null) continue; // null / undefined fall through to config.screening (the ?? chain)
  assert.equal(resolveYieldWindowMode(x), LEGACY.intelYieldWindowMode(x));
}
console.log("rule-mode: ok");
