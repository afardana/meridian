---
id: straddle-llm-decision
config_key: harvestStraddleDecisionMode
status: registered (operator instruction; forward records only)
mode: rule by default; the operator switches shadow or llm on
registered_at: 2026-12-27
enforce_built: true
---

# Harvest decided by the model, with a range it chooses

## Claim
Operator instruction of 2026-12-27: at a confirmed round-trip harvest (position all SOL above its
range) the management model decides between cashing out and re-centring in place, and chooses how
many bins go under and over the price. Until now a fixed rule decided: last three 5m candles up →
50/50 spot over the account's own width, else cash.

## Evidence before the start
None for the model. Against the rule it replaces: 27 harvests to 2026-10-03, the trend gate had no
measurable predictive power (price up 2 h later after 8 of 22 passes). The straddle lane was about
break-even over the 30 days to 2026-11-25 (15 closes, wallet +◎0.008).

## Capture
`straddle_decision` on the position and the perf record, last 6 per position: time, mode, source
(`llm`, `rule` = no provider answered, `timeout`, `invalid`, `ceiling` = not asked, the trend ceiling in enforce, `no_candles` = not asked, the trend rule had no usable candles), action, bins, base share, reason,
`rule_would`, model, latency, PnL at the decision, executed or why not.

## Feasibility
Verified by simulation 2026-12-27, not by a landed transaction: stage A over eight chosen ranges
(34:34, 34:35, 50:18, 18:50, 30:15, 14:5, 5:14, 63:5) on two 70-bin accounts and one of 122 bins.
All passed, the account had exactly the chosen range afterwards, 398k–812k compute units, no new bin
arrays. The 122-bin account shrinks and returns ◎0.0150 of rent, which is not counted as proceeds or
as a flow. Stages B and C were not simulated.

## Review rule
Written before any data. Report to the operator at 20 decisions or 21 days after the first one,
whichever comes first. Decisions where the model and the trend rule agree say nothing about the
model's choice (only about its range) and are counted, not graded. Where they differ:

- a straddle happened (the model's in `llm`, the rule's in `shadow`): result of the position
  (`pnl_sol_net`) minus the PnL locked at the harvest. That difference is the model's gain when the
  model chose the straddle and its loss when the rule did.
- a cash-out happened and the other side would have straddled: the rule's straddle (50/50, the
  account's own width, trailing 2 / 1.0, −15 % stop, the grace in force) or the model's range, valued
  on the pool's path from the post-close tracker (`post_close_ticks`, 6 h), without fees; fees are
  stated as unknown.

"Keep `llm`" needs Σ (model − rule) > 0 over the differing decisions, and still > 0 without the
largest single case. Otherwise: a proposal to switch back to `rule`. With fewer than 5 differing
decisions the report says so and proposes nothing. The report also states: unusable answers and
timeouts (more than 1 in 5 is a finding of its own), decisions not executed and why, clamped ranges,
median latency, and results by chosen width. The operator decides; nothing is switched automatically.

Bot and operator positions both count; rebalance legs carry no decision of their own.

## Known limits
- A position straddled twice carries one result; it is given to its last decision.
- The price path has no fees, so it understates every straddle that did not happen.
- The model sees the trend rule's verdict, so the two are not independent.

## Grading log
- 2026-12-28 09:30 WIB (weekly re-evaluation, 1,994-record export): 0 / 20 decisions recorded; `harvestStraddleDecisionMode` reads `llm` in production.
