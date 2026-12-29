// scripts/experiments/definitions.js — the registered experiments the shadow grader grades.
//
// One entry per hypothesis in docs/experiments/<id>.md. A pass rule is copied VERBATIM from the
// CLAUDE.md entry that shipped the shadow (`rule`, `ruleSource`) and encoded as parameters
// that lib.js turns into checks. Change an encoding only together with its doc file, and
// never after looking at the data it would grade without saying so in the doc.
//
// Fields
//   id, title, configKey, codeDefault   effective mode = --config value, else codeDefault
//                                       (code defaults from config.js / rule-mode.js RULE_MODE_SPECS)
//   modeKind       "mode" (off|shadow|enforce, parsed with rule-mode.js) | "trigger" (number, 0 = off)
//                  | "flag" (boolean, true = shadow)
//   grader         which grader in lib.js
//   enforceBuilt   an enforce path exists in the bot
//   kind           "entry_gate" | "exit_rule" | "report"
//   shadowSince    date the shadow capture shipped (CLAUDE.md) — the time arm counts from it
//   registeredAt   date the pass rule was registered
//   tagField       the perf-record field carrying the verdict (population = records carrying it)
//   minTagged / minDays / dropAtN / dropClause   the rule's sample/time threshold and drop clause
//   exitFamily     exit_family of a close made BY the rule once enforced (revert check)
//   revertCloses   optional: "trail_reread_fired" = the rule's closes share their exit_family with
//                  the live rule they replace, so the revert check takes the records whose
//                  trail_reread_shadow carries an episode fired_by_reread (lib.js revertCheck)
//   revertMaxAboveThresholdPp / revertMinAboveThreshold   optional (with revertCloses): that many such
//                  closes whose record pnl_pct is more than this many pp above the episode's threshold_pct → revert
//   revertEarlyShareMarginPp   optional (with revertCloses): the early_exit test reverts only when the
//                  rule's early_exit share is ≥ this many pp above the live-confirmed control's
//   autoPromote    optional, false = a met verdict never gives "promote" (action "escalate": the operator decides)
//   population     "bot" (default: bot deploys only) | "bot_and_operator" (bot and adopted
//                  operator records pooled, rebalance legs excluded; reported per owner)
//
// Leaf module: no imports.

export const EXPERIMENTS = Object.freeze([
  {
    id: "reentry-gate",
    title: "Post-win cooling gate (re-entry 60–240 min after a win)",
    configKey: "reentryGateMode",
    codeDefault: "shadow",
    modeKind: "mode",
    grader: "disaster_ratio_gate",
    enforceBuilt: true,
    kind: "entry_gate",
    shadowSince: "2026-10-02",
    registeredAt: "2026-10-02",
    ruleSource: "CLAUDE.md, Post-win cooling gate (2026-10-02)",
    rule: "after 20 tagged closes or three weeks, enforce only if the tagged group's ≤ −10 % rate is ≥ 2× the rest's AND its net is negative; otherwise drop.",
    tagField: "reentry_gate_would_skip",
    minTagged: 20,
    minDays: 21,
    dropClause: true,
  },
  {
    id: "fee-edge",
    title: "Fee-versus-loss edge tag (fee_edge_ratio < 5)",
    configKey: "feeEdgeGateMode",
    codeDefault: "shadow",
    modeKind: "mode",
    grader: "disaster_ratio_gate",
    enforceBuilt: false,
    kind: "entry_gate",
    shadowSince: "2026-10-04",
    registeredAt: "2026-10-04",
    ruleSource: "CLAUDE.md, Fee-versus-loss edge tag (2026-10-04)",
    rule: "after 30 tagged closes, enforce only if the tagged group's ≤ −10 % rate is ≥ 2× the rest's AND its net SOL is negative.",
    tagField: "fee_edge_gate_would_skip",
    minTagged: 30,
    minDays: null,
    dropClause: false,
  },
  {
    id: "first-entry-probation",
    title: "First-entry probation (−8 % within 240 min on a pool's first entry)",
    configKey: "firstEntryProbationMode",
    codeDefault: "shadow",
    modeKind: "mode",
    grader: "first_entry_probation",
    enforceBuilt: true,
    kind: "exit_rule",
    shadowSince: "2026-10-17",
    registeredAt: "2026-10-17",
    ruleSource: "CLAUDE.md, First-entry probation (2026-10-17)",
    rule: "after 15 would-fires or three weeks, enforce only if the would-fire positions finished at net worse than −8 % on their capital AND at most 1 in 4 of them were winners.",
    tagField: "first_entry_probation",
    minTagged: 15,
    minDays: 21,
    dropClause: false,
    netOnCapitalBelowPct: -8,
    maxWinnerShare: 0.25,
    exitFamily: "probation_stop",
  },
  {
    id: "max-hold",
    title: "Max hold (close at the cap, 360 min)",
    configKey: "maxHoldMode",
    codeDefault: "shadow",
    modeKind: "mode",
    grader: "max_hold",
    enforceBuilt: true,
    kind: "exit_rule",
    shadowSince: "2026-11-07",
    registeredAt: "2026-11-07",
    ruleSource: "CLAUDE.md, Max hold (2026-11-07) / max-hold.js header",
    rule: "after ≥ 30 would-fires at the cap or 6 weeks, enforce only if Σ Δ◎ > 0 and still > 0 without the largest |Δ|, better ≥ worse, worst truncation ≤ ½ Σ, same sign in both halves.",
    tagField: "max_hold_cf",
    minTagged: 30,
    minDays: 42,
    dropClause: false,
    exitFamily: "max_hold",
  },
  {
    id: "trail-straddle-trigger",
    title: "Straddle trailing trigger 3 % (shadow of the live 2 %)",
    configKey: "trailStraddleShadowTrigger",
    codeDefault: 3,
    modeKind: "trigger",
    grader: "trail_straddle",
    enforceBuilt: false,
    kind: "exit_rule",
    shadowSince: "2026-10-19",
    registeredAt: "2026-10-19",
    ruleSource: "CLAUDE.md, Straddle trailing shadow (2026-10-19)",
    rule: "after ~30 straddled trailing closes, enforce only if the would_hold cases' +60 min probe is positive in ≥ 2/3 AND the Σ of the tail risk those holds take on (live fire pnl − the stop, per would-hold case) stays under the gain.",
    tagField: "trail_straddle_shadow",
    minTagged: 30,
    minDays: null,
    dropClause: false,
    probeShare: 2 / 3,
  },
  {
    id: "pump-gate",
    title: "24h pump gate (skip candidates up ≥ +100 % in 24 h)",
    configKey: "pumpGateMode",
    codeDefault: "shadow",
    modeKind: "mode",
    grader: "disaster_ratio_gate",
    enforceBuilt: true,
    kind: "entry_gate",
    shadowSince: "2026-09-29",
    registeredAt: "2026-11-23",
    ruleSource: "docs/experiments/pump-gate.md (registered 2026-11-23 after partial sight of the data; CLAUDE.md has no pass rule)",
    rule: "≥ 20 tagged bot closes; tagged ≤ −10 % rate ≥ 2× the rest's AND tagged Σ net < 0; drop if after 40 tagged closes it is not met.",
    tagField: "pump_gate_would_skip",
    minTagged: 20,
    minDays: null,
    dropClause: false,
    dropAtN: 40,
  },
  {
    id: "grace-profit-lock",
    title: "Grace profit lock (inside a grace: armed at a confirmed peak ≥ 10 %, would-close 5 pp under it)",
    configKey: "graceLockShadowMode",
    codeDefault: "shadow",
    modeKind: "mode",
    grader: "grace_lock",
    enforceBuilt: false,
    kind: "exit_rule",
    shadowSince: "2026-11-24",
    registeredAt: "2026-11-24",
    ruleSource: "docs/experiments/grace-profit-lock.md, Shadow stage (forward capture), registered 2026-11-24 before any forward record existed",
    rule: "≥ 15 forward fires (no time arm); Σ Δ◎ > 0; Σ Δ◎ > 0 without the largest Δ; better ≥ 1.5 × worse (|Δ| ≤ ◎0.0005 a tie); worst truncation ≤ ½ Σ Δ◎; both halves by close time Σ Δ◎ > 0; Σ Δ◎ > 0 with 1 % of amount_sol charged per fire. Δ◎ = (fire_pnl_pct − pnl_pct) / 100 × amount_sol. met → an enforce path is proposed to the operator; not_met → rejected, mode off.",
    tagField: "grace_lock_shadow",
    population: "bot_and_operator",
    minTagged: 15,
    minDays: null,
    dropClause: false,
    betterWorseRatio: 1.5,
    tieSol: 0.0005,
    costPctOfCapital: 1,
    // Records left out of the whole grade (fire count AND comparison population), by full
    // position address → reason. Both forward "fires" so far were the capture artefact fixed on
    // 2026-11-26: the in-grace peak was built from readings of an operator top-up Meteora had not
    // indexed yet, and the lock "fired" on the tick the capital re-base settled (5P3jAEQo: peak
    // 34.71 % → 1.06 %, ◎1.4998 → ◎2.0; A1BM9YU7: 23.62 % → 1.48 %, ◎2.0 → ◎2.469). The capture now
    // resets the simulation on a capital change and voids a fire stamped ≤ 10 min before one.
    exclude: {
      "5P3jAEQo1nUEgEnyvHDMCpGj5aeQEW1zQNtgAhDpds1y": "fire on a peak built from an unindexed top-up; capture fixed 2026-11-26",
      "A1BM9YU7rrwWqEnuxNqiSMrBzjvyVHjQUpcarSd2Vt8G": "fire on a peak built from an unindexed top-up; capture fixed 2026-11-26",
    },
  },
  {
    id: "hold-limit-bounce-exit",
    title: "Hold-limit bounce exit (at the thin-pool hold limit's proof, close on the first 5 % bounce; 30 min limit, −15 pp floor)",
    configKey: "holdLimitBounceMode",
    codeDefault: "shadow",
    modeKind: "mode",
    grader: "bounce_exit",
    enforceBuilt: false, // met → a proposal to build the enforce mode (changes exit timing); never automatic
    kind: "exit_rule",
    shadowSince: "2026-11-29",
    registeredAt: "2026-11-29",
    ruleSource: "docs/experiments/hold-limit-bounce-exit.md, Shadow stage (forward capture) — Forward pass rule, registered 2026-11-29 before any forward record existed",
    rule: "`insufficient` under 12 forward proofs (the 16 replay cases are not counted). Then `met` only if ALL hold: 1. Σ Δ◎ > 0. 2. Σ Δ◎ > 0 without the single largest Δ. 3. cases better ≥ 1.5 × cases worse (|Δ| ≤ ◎0.0005 is a tie). 4. the worst single Δ is no larger in size than ½ of Σ Δ◎. 5. both halves by fire time have Σ Δ◎ > 0. Δ◎ = (pnl_fill − pnl_f) ÷ 100 × capital_sol; `closed` and `unresolved` count as Δ = 0 and are reported. `met` → a proposal to the operator to build the enforce mode (it changes exit timing on HOLD-overriding closes; never automatic). `not_met` → rejected list, mode off. Count reported 2027-03-31 if 12 are not reached.",
    tagField: "hold_limit_bounce_shadow",
    population: "bot_and_operator",
    minTagged: 12,
    minDays: null,
    dropClause: false,
    betterWorseRatio: 1.5,
    tieSol: 0.0005,
  },
  {
    id: "reading-guard",
    title: "Reading guard on non-held positions (a PnL move > 5 pp beyond the bin move is not a market move)",
    configKey: "readingGuardMode",
    codeDefault: "shadow",
    modeKind: "mode",
    grader: "reading_guard",
    enforceBuilt: false,
    kind: "exit_rule",
    shadowSince: "2026-11-25",
    registeredAt: "2026-11-25",
    ruleSource: "docs/experiments/reading-guard.md, Pass rule (registered 2026-11-25, before any capture)",
    rule: "1. ≥ 12 episodes on ≥ 6 positions, or 2027-01-06 — else insufficient. 2. ≥ 80 % of episodes ended reverted or capital_rebase. 3. No persisted episode had a stop-class exit (stop loss, young stop, probation, rug, crash) start or fire on a flagged reading. 4. ≥ 2 episodes the existing guards did NOT already mark suspect AND on which a peak was confirmed or an exit signal started. met → building readingGuardMode=enforce is proposed in the session. At the threshold with check 2 under 50 %, or check 4 failing → drop (mode off).",
    dropRule: "check 2 under 50 % or check 4 failing at the threshold",
    tagField: "reading_guard_shadow",
    population: "bot_and_operator",
    minTagged: 12, // episodes (pooled across records), with minPositions positions
    minPositions: 6,
    minDays: 42, // 2026-11-25 + 42 d = 2027-01-06
    dropClause: false,
    minExplainedShare: 0.8,
    dropExplainedShareBelow: 0.5,
    minTrustedEffect: 2,
    stopFamilies: ["stop_loss", "young_stop", "probation_stop", "rug", "crash"],
  },
  {
    id: "tvl-relative-exit",
    title: "Relative TVL exit (pool TVL < $10K AND ≤ 50 % of the position's TVL reference) vs the fixed $10K exit",
    configKey: "tvlRelativeExitMode",
    codeDefault: "shadow",
    modeKind: "mode",
    grader: "tvl_relative",
    enforceBuilt: false,
    kind: "exit_rule",
    shadowSince: "2026-11-27",
    registeredAt: "2026-11-27",
    ruleSource: "docs/experiments/tvl-relative-exit.md, Pass rule (registered 2026-11-27, before any capture)",
    rule: "Capture until 21 days have passed AND ≥ 10 positions exist where the two rules disagree (old ready and new not, or new would-fire and old not), or 90 days, whichever first. met requires all of (1) among positions where the old rule was ready and the new one never fired, the position's PnL 60 min after the old-ready time (from price_ticks, or the close PnL if it closed within 60 min) is at or above the old-ready PnL in ≥ 60 % of cases AND the sum of the differences is ≥ 0; (2) every position that ended ≤ −30 % and on which the old rule was ready was also caught by the new rule at a PnL no more than 10 pp worse than the old-ready PnL, OR was closed earlier by another rule (closed by something other than the fixed TVL exit within 60 min of the old-ready time, or at a PnL no more than 10 pp under the old-ready PnL; otherwise the case fails); (3) the new rule fired on at most 1 position that ended above its would-fire PnL by more than 10 pp. Minimums: check 1 needs ≥ 5 gradeable cases, else insufficient (at the 90-day arm: closed as insufficient, never met); check 2 with no ≤ −30 % case is reported as 'no cases' and does not by itself block met. met → a proposal to the operator to replace the fixed rule (never automatic). not_met → the fixed rule stays, idea listed as rejected.",
    tagField: "tvl_floor_shadow_compare",
    population: "bot_and_operator",
    minTagged: 10, // disagreements, AND minDays
    minDays: 21,
    maxDays: 90,
    dropClause: false,
    minHoldShare: 0.6,
    minCheck1Cases: 5, // gradeable check-1 cases (old ready, new never fired, a 60-min-later PnL available)
    collapsePct: -30,
    maxWorsePp: 10,
    maxRecoveredFires: 1,
  },
  {
    id: "flow-guard",
    title: "Flow guard shadow (default flow thresholds on positions the operator did not arm)",
    configKey: "flowGuardShadowMode",
    codeDefault: "shadow",
    modeKind: "mode",
    grader: "flow_guard",
    enforceBuilt: false, // met → a proposal to offer default arming as a mode; never automatic
    kind: "exit_rule",
    shadowSince: "2026-11-27",
    registeredAt: "2026-11-27",
    ruleSource: "docs/experiments/flow-guard.md, Pass rule (registered 2026-11-27, before any capture)",
    rule: "≥ 15 would-fires (flow_guard_shadow.first_would_fire_at with a trusted pnl_pct_at_fire), bot and operator pooled. met only if (a) ≥ 2/3 of would-fire positions closed at a PnL lower than pnl_pct_at_fire; (b) Σ (pnl_pct − pnl_pct_at_fire) / 100 × capital at the would-fire < 0 (gross vs gross); (c) (a) and (b) still hold without the single largest contributor. met → a proposal to make default arming available as a mode, never automatic. 90 days without 15 would-fires → closed insufficient.",
    tagField: "flow_guard_shadow",
    population: "bot_and_operator",
    minTagged: 15,
    minDays: null,
    closeAfterDays: 90, // 2026-11-27 + 90 d = 2027-02-25
    dropClause: false,
    minLowerShare: 2 / 3,
  },
  {
    id: "trailing-reread-confirm",
    title: "Trailing re-read confirmation (one independent re-read at the first breach instead of a second changed valuation)",
    configKey: "trailRereadShadowMode",
    codeDefault: "shadow",
    modeKind: "mode",
    grader: "trail_reread",
    enforceBuilt: true, // built 2026-12-17 on the operator's approval (trail-reread-enforce.js)
    autoPromote: false, // the registered rule says "never automatic": met → escalate (the operator sets enforce in user-config.json)
    kind: "exit_rule",
    exitFamily: "trailing_tp",
    // Revert rule (docs/experiments/trailing-reread-confirm.md, written 2026-12-17 before any enforced data,
    // amended the same day after review): closes fired by the re-read (episode fired_by_reread, sent but
    // unconfirmed included) since promotion; ≥ 2 of them with record pnl_pct > threshold_pct + 1 pp → back to
    // shadow; ≥ 8 scored with early_exit > good_exit AND an early_exit share ≥ 20 pp above the live-confirmed
    // trailing closes of the same window → back to shadow.
    revertCloses: "trail_reread_fired",
    revertMaxAboveThresholdPp: 1,
    revertMinAboveThreshold: 2,
    revertEarlyShareMarginPp: 20,
    shadowSince: "2026-12-01",
    registeredAt: "2026-12-01",
    ruleSource: "docs/experiments/trailing-reread-confirm.md, Pass rule (registered 2026-12-01, before any capture)",
    rule: "Population bot_and_operator, episodes pooled across records. Sample ≥ 30 episodes with a usable re-read (reread_status ok); 90 days (2027-03-01) under 30 → closed insufficient, never met. Δ◎ per usable episode: re-read disagrees → 0; agrees + confirmed → (reread_pnl_pct − live_signal_pnl_pct) / 100 × capital; agrees + cancelled → (reread_pnl_pct − H − record pnl_pct) / 100 × capital, H = max(0, median over the confirmed episodes of (live_signal_pnl_pct − record pnl_pct)), 0.06 pp with fewer than 5; superseded / unresolved not summed. 1. Σ Δ◎ > 0. 2. Σ Δ◎ > 0 without the single largest Δ. 3. Σ Δ◎(cancelled) ≥ −0.5 × max(0, Σ Δ◎(confirmed)). 4. the re-read disagreed in ≤ 25 % of usable episodes (re-reads contradicting the first reading by > 0.5 pp reported separately). 5. drop: at the sample threshold with Σ Δ◎ ≤ 0. met → build_enforce, a proposal to the operator, never automatic.",
    dropRule: "at the sample threshold with Σ Δ◎ ≤ 0",
    tagField: "trail_reread_shadow",
    population: "bot_and_operator",
    minTagged: 30, // usable episodes (pooled across records)
    minDays: null,
    closeAfterDays: 90, // 2026-12-01 + 90 d = 2027-03-01
    dropClause: false,
    agreePp: 0.5,
    maxDisagreeShare: 0.25,
    maxCancelledCostShare: 0.5,
    haircutMinConfirmed: 5,
    defaultHaircutPp: 0.06,
  },
  // ── Report-only (no promotion path) ───────────────────────────────────────────────────────
  {
    id: "grace-shadow",
    title: "Grace counterfactual (no-grace trailing / take-profit fire)",
    configKey: "graceShadowEnabled",
    codeDefault: true,
    modeKind: "flag",
    grader: "report_grace_shadow",
    enforceBuilt: false,
    kind: "report",
    shadowSince: "2026-10-19",
    registeredAt: null,
    ruleSource: "CLAUDE.md, Grace counterfactual — log only (2026-10-19)",
    rule: null,
    tagField: "grace_shadow",
  },
  {
    id: "grace-early-release",
    title: "Early grace release after 3 green 5m candles (log only)",
    configKey: "graceEarlyReleaseMode",
    codeDefault: "shadow",
    modeKind: "mode",
    grader: "report_grace_release",
    enforceBuilt: false,
    kind: "report",
    shadowSince: "2026-10-11",
    registeredAt: null,
    ruleSource: "CLAUDE.md, Early grace release — log only (2026-10-11)",
    rule: null,
    tagField: "grace_release_shadow",
  },
  {
    id: "hold-downside",
    title: "Hold that keeps the stop loss (would-close on held positions)",
    configKey: "holdDownsideMode",
    codeDefault: "shadow",
    modeKind: "mode",
    grader: "report_hold_downside",
    enforceBuilt: false,
    kind: "report",
    shadowSince: "2026-10-04",
    registeredAt: null,
    ruleSource: "CLAUDE.md, Hold that keeps the stop loss (2026-10-04)",
    rule: null,
    tagField: "hold_downside_shadow",
  },
  {
    id: "straddle-trend-ceiling",
    title: "Straddle trend ceiling (skip a straddle after ≥ +15 % over the gate candles)",
    configKey: "harvestStraddleTrendCeilingMode",
    codeDefault: "shadow",
    modeKind: "mode",
    grader: "report_straddle_ceiling",
    enforceBuilt: true,
    kind: "report",
    shadowSince: "2026-10-03",
    registeredAt: null,
    ruleSource: "CLAUDE.md, Straddle trend gate graded (2026-10-03)",
    rule: null,
    tagField: "straddle_gate_events",
  },
  {
    id: "post-stop-cooldown",
    title: "Post-stop cooldown (no bot re-entry within 24 h of a stop-class close)",
    configKey: "postStopCooldownMode",
    codeDefault: "shadow",
    modeKind: "mode",
    grader: "report_post_stop",
    enforceBuilt: true,
    kind: "report",
    shadowSince: "2026-11-08",
    registeredAt: "2026-11-08",
    ruleSource: "CLAUDE.md, Post-stop cooldown (2026-11-08)",
    rule: "after ≥ 10 would-skips or three weeks, enforce only if the would-skipped deploys' Σ net (pnl_sol_net) < 0 AND their winners' Σ ≤ ⅓ of |their losers' Σ|.",
    tagField: "post_stop_gate_would_skip",
  },
  {
    id: "degen-lane",
    title: "Degen lane (entries into pools with TVL $15k–$100k, capped size, short grace)",
    configKey: "degenLaneMode",
    codeDefault: "shadow",
    modeKind: "mode",
    grader: "report_degen_lane",
    enforceBuilt: true,
    autoPromote: false, // the operator's instruction, never the grader's decision
    kind: "report",
    shadowSince: "2026-12-27",
    registeredAt: "2026-12-27",
    ruleSource: "docs/experiments/degen-lane.md, Review rule (2026-12-27)",
    rule: "report at 20 bot degen closes or 21 days after the lane went live; keep needs Σ net > 0, Σ net > 0 without the best record, and a ≤ −10 % rate not above 2× the normal lane's over the same window; otherwise a proposal to switch back to shadow (operator decision, never automatic).",
    tagField: "tvl_lane",
  },
  {
    id: "straddle-llm-decision",
    title: "Harvest decided by the model (cash out, or re-centre over bins it chooses) vs the trend rule",
    configKey: "harvestStraddleDecisionMode",
    codeDefault: "rule",
    modeKind: "mode",
    grader: "report_straddle_llm",
    enforceBuilt: true,
    autoPromote: false, // the operator's instruction, never the grader's decision
    kind: "report",
    shadowSince: "2026-12-27",
    registeredAt: "2026-12-27",
    ruleSource: "docs/experiments/straddle-llm-decision.md, Review rule (2026-12-27)",
    rule: "report at 20 decisions or 21 days after the first one: where the model and the trend rule differ, the result of the executed choice vs the rule's counterfactual; keep llm only if Σ (model − rule) > 0, also without the largest case; otherwise a proposal to go back to rule (operator decision, never automatic).",
    tagField: "straddle_decision",
  },
  {
    id: "runup-entry",
    title: "Two-sided entry (54 bins below / 5 above) into a pool whose price just rose ≥ 20 %",
    configKey: "runupEntryMode",
    codeDefault: "shadow",
    modeKind: "mode",
    grader: "report_runup_entry",
    enforceBuilt: true,
    autoPromote: false, // the operator's instruction, never the grader's decision
    kind: "report",
    shadowSince: "2026-12-28",
    registeredAt: "2026-12-28",
    ruleSource: "docs/experiments/runup-entry.md, Review rule (2026-12-28)",
    rule: "report at 20 two-sided run-up entries or 21 days after the first: keep needs Σ net > 0 and a mean net per entry not more than 0.75 % of capital under the modelled SOL-only ladder on the same entries; otherwise a proposal to switch to shadow (operator decision, never automatic).",
    tagField: "runup_entry",
  },
  {
    id: "top-lists",
    title: "Entries only Meteora's 1h / 2h Top Performers lists supplied",
    configKey: "topPerformersWindows",
    codeDefault: null, // a list, not a mode
    modeKind: "none",
    grader: "report_top_lists",
    enforceBuilt: true,
    autoPromote: false, // the operator's instruction, never the grader's decision
    kind: "report",
    shadowSince: "2026-12-29",
    registeredAt: "2026-12-29",
    ruleSource: "docs/experiments/top-lists.md, Review rule (2026-12-29)",
    rule: "report at 20 bot closes of entries only the 1h / 2h lists supplied, or 21 days: keep needs Σ net > 0 and Σ net > 0 without the best one; otherwise a proposal to read the 24h list alone (operator decision, never automatic).",
    tagField: "top_lists",
  },
  {
    id: "position-agent",
    title: "Position agent (defers rule closes, closes on its own)",
    configKey: "positionAgentMode",
    codeDefault: "off",
    modeKind: "mode",
    grader: "report_position_agent",
    enforceBuilt: true,
    autoPromote: false, // the operator's switch, never the grader's
    kind: "report",
    shadowSince: "2026-12-28",
    registeredAt: "2026-12-28",
    ruleSource: "docs/experiments/position-agent.md, Pass rule (2026-12-28)",
    rule: "report at 20 deferrals or 14 days after the first decision in mode on, each part judged on its own; the operator decides, never automatic.",
    tagField: "agent",
  },
]);

// Shadows that write nothing gradable into the perf records (or nothing with an outcome).
export const UNGRADED = Object.freeze([
  {
    id: "close-efficiency-gate",
    configKey: "closeEffGateEnabled",
    note: "No perf-record field: the [CLOSE_EFF_SHADOW] would-defer exists only in the log. Needs a close_eff_shadow stamp on the record (first would-defer: at, gross pnl, estimated net, threshold) so the eventual close can be compared with the deferred-close pnl.",
  },
  {
    id: "twap-wick-guard",
    configKey: "twapGuardEnabled",
    note: "Only twap_guard_deferrals_total (a counter, non-zero on 13 records) reaches the record; the [TWAP_GUARD_SHADOW] would-defer is log only. Needs the would-defer reading + the pnl one deferral later (the cost or saving of the deferral) on the record.",
  },
  {
    id: "swap-slippage-cap",
    configKey: "swapSlippageCapEnabled",
    note: "[SLIPPAGE_CAP_SHADOW] would cap is log only. Needs the cap that would have applied and the realized slippage (bps) of the exit swap on the record's exit_swap, so capped-and-failed vs filled can be modelled.",
  },
  {
    id: "adoption-pnl-shadow",
    configKey: "adoptionPnlShadowMode",
    note: "adoption_pnl_shadow is written to perf records, but it records a divergence between lifetime and managed-span PnL, not an outcome; it is null on every record so far (no material pre-adoption PnL seen). Needs a pass rule and the exit the managed-span figure would have taken (rule + pnl at that moment) before it can be graded.",
  },
]);

export function experimentById(id) {
  return EXPERIMENTS.find((d) => d.id === id) || null;
}
