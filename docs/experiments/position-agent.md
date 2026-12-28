---
id: position-agent
config_key: positionAgentMode
status: registered (operator instruction; forward records only)
mode: off until the operator switches it on
registered_at: 2026-12-28
enforce_built: true
---

# Position agent: a model that may defer rule closes and close on its own

## Claim
Operator instruction of 2026-12-28: a model watches every open position (HOLD included, hands-off
excluded). When a fixed rule is breached it may defer the close within bounds; between the rules it may
close a position after two separate looks, or claim fees. It cannot deploy, swap, re-range, change
settings or switch HOLD. Everything it does not answer in time is done by the fixed rules as before.

## Evidence before the start
None for the model as a judge of open positions. Against it: the only model judge graded here before
vetoed 78 of 78 candidates, winners included, and earlier replays of wider stops and looser exits lost
money or changed sign between periods. The expectation is that deferral does not help.

## Capture
- Perf record field `agent`: decisions, closes, windows (count, timeouts, wait) and the last 8 deferrals
  (family, class, PnL at the grant = where the rule would have closed, floor, how it ended, PnL then).
- Table `agent_decisions` (or `agent-decisions.jsonl`): every question with latency, outcome, action,
  reason, and whether the runner accepted it.
- `post_close_ticks` / `post_close` on the record: the pool after an agent close.

`node scripts/experiments/position-agent-table.js --input <performance.json> [--journal <file> | --pg] [--ticks <file>]`

## Measured
1. **Deferrals**, soft and stop class apart: (PnL at the end − PnL at the grant) / 100 × capital. The
   end is the close; for a deferral that ended with the rule no longer breached (`recovered`) it is the
   position's final PnL, or the grant of the next deferral when there was one, so nothing counts twice.
   Also: the share that ended worse than the rule, and how many ended at the floor.
2. **Discretionary closes** (exit family `agent`): the pool's price at +30 / +60 / +180 min against the
   price at the close. +5 % or more = early, −5 % or less = good, between = flat.
3. **Windows**: how often the model did not answer in time.
4. **Answers**: unusable and late shares, median and p95 latency per lane.

## Pass rule
Written before any data. Report to the operator at 20 deferrals or 14 days after the first decision in
mode `on`, whichever comes first. Per part:

- soft deferrals are kept when Σ > 0 and still > 0 without the best one;
- stop-class deferrals are kept when Σ > 0, still > 0 without the best one, and not more than half ended
  worse than the rule;
- discretionary closes are kept when good ≥ early at +60 min.

A part with fewer than 5 cases is reported as "too few" and nothing is proposed for it. A part that
fails becomes a proposal to switch that part off. The operator decides; nothing is promoted or kept
automatically.

## Tripwires
Checked weekly by the table, from the first record on:

1. Five stop-class deferrals ended worse than the rule → stop-class deferral is switched off. This is the
   only automatic one and it is done by the gate itself; the table only shows its count.
2. 15 soft deferrals with Σ < 0 → proposal to switch soft deferral off.
3. 20 discretionary closes with more early than good at +60 min → proposal to allow agent closes only at a
   rule breach.
4. More than 1 in 5 questions unusable or late over a week → a finding of its own (provider or prompt).

## Known limits
- The PnL at a grant is a reading, not a sale: the rule's own close would have landed a little lower,
  which flatters nothing but makes a deferral look slightly worse than it was.
- A deferral changes when a position closes, so other running exit experiments are confounded from the
  day the mode is `on`.
- The price after a close says nothing about fees that would have been earned.
- Only the last 8 deferrals of a position are kept on the record.
- Shadow decisions appear only in the journal; there is no outcome for a deferral that never happened.

## Grading log
