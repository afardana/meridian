# Position agent core (part B) — handover for the merge

Coded against contract version 1 (`positionAgentCoreDeps()` / `installPositionAgentCore()`). Everything the
core touches goes through `position-agent-ports.js`; a contract change is an edit of that file.

## Wiring

```js
import { createPositionAgent } from "./position-agent.js";
installPositionAgentCore(createPositionAgent(positionAgentCoreDeps()));
```

| Call | Where |
|---|---|
| `core.start()` | startCronJobs |
| `core.stop()` | a step of `schedulerStopSteps()`: stops the heartbeat, every one-shot timer and the journal's timer, cancels running questions |
| `await core.flush()` | the data-capture step of the shutdown (after `stop()`), beside the other capture stores, with its 3 s bound |
| `core.onModeChange(mode)` | every mode change |
| `core.urgentAvailable()` | before a window is opened |

Deps read by the core, beyond the contract's list — all optional:

| Dep | Without it |
|---|---|
| `isDraining()` → boolean | questions are still sent while shutting down (the runner refuses the decisions) |
| `notify(text)` plain text, sanitised by the wiring | the self-pause alert is only a log line |
| `getView().closes` `[{ pnl_pct, minutes_held, exit_family, closed_at }]` | the model is told nothing about earlier closes in the pool |
| `getView().pool` `{ tvl, volume_1h, volume_24h, fee_tvl_1h, fee_tvl_24h, dynamic_fee_pct, holders, mcap, liquidity_left_pct, at }` | those figures are "unknown" |

**`ask` needs a decision at the merge.** The core calls
`ask({ system, user, role: "MANAGER", label, timeoutMs, budgetMs, maxTokens, effort, urgent, noCache: true, signal })`
→ `{ text, model }`. Passing it to `singleCompletion` as it is works, but that function gives the gateway only half
of `timeoutMs`: 4.75 s of a 9.5 s stop question, 8 to 10 s of a standard look, and Claude then gets about 3 s and
6.5 s, less than its median step (9.5 s). Recommended: with `urgent: true` ask the gateway only, with the whole
budget, reasoning off and 2,048 output tokens; for a standard look give the gateway about 14 of the 20 s.
Without this, expect a visible share of `late` rows, i.e. rules acting as today.

## Database

`npm run db:migrate` (011_agent_decisions.sql) before the mode is switched on. Without it the rows go to
`agent-decisions.jsonl` in the data directory, with one log line per 10 min. For a history page:

```sql
GRANT SELECT ON TABLE public.agent_decisions TO meridian_dashboard;
```

## Keys

Read from the gate's parsed config: `mode`, `onHold`, `stopWindowMs`, `softWindowMs`, `stop.{maxMin,maxLossPp,maxCount}`,
`soft.{maxMin,maxLossPp,maxCount}`, `maxTotalMin`, `heartbeatMin`, `movePp`, `moveBins`, `maxConcurrent`.
One more is wanted: `storeContext` (`positionAgentStoreContext`, default false, only `true` switches it on): stores the
data part of each prompt in the journal. The text of an operator note and pool names would then be in the table.

## Limits built in (constants in position-agent.js)

- one question in flight per position; at most `positionAgentMaxConcurrent` calls, two of them kept free for breaches (never fewer than 2 slots for urgent)
- standard: 3 s debounce, one look per position in 3 min, none once 30 questions were asked in 10 min
- urgent: one question per breach, 12 per position and 60 in all per 10 min
- answer deadline: `window_until` − 0.5 s; before a window is open, window length + 5 s − 0.5 s; HOLD rules and ending deferrals 20 s
- a provider failure stops questions for 2 min, as do 3 standard looks in a row without an answer in time; 5 unusable answers in a row for 10 min, with one alert

## Volume and cost at 5 positions

Quiet: 30 questions an hour (heartbeat only). Expected with ordinary movement: 40 to 60 an hour, about 1,000 to 1,400 a day
(estimate). A position with an operator note is looked at up to 20 times an hour, because the cycle's `review` trigger comes
every cycle. Ceiling: 180 standard questions an hour.

A typical question is about 2,100 tokens (standard) or 1,100 (urgent), prompts included, estimated at 3 characters per token.
At USD 0.08 per million prompt tokens: 1,400 × 2,100 ≈ 3 M tokens ≈ **USD 0.25 a day**; at the ceiling ≈ 9 M ≈ USD 0.75. Reasoning
output is not in that price basis and is not measured. When Claude answers instead, the questions use the plan's quota.

## Experiment

`docs/experiments/position-agent.md` + a row in `schedule.json`; the weekly table is
`node scripts/experiments/position-agent-table.js --input <export> --pg`. **Not registered in `definitions.js`:** the daily
grader looks its functions up in `lib.js`, which was not mine to edit, and an unknown grader name makes the whole daily run
throw. To add it: in `lib.js` `import { gradePositionAgent } from "./position-agent-grade.js"` and, in `REPORTERS`,
`report_position_agent: (def, records, { now }) => gradePositionAgent({ records, now })`; in `definitions.js` append

```js
{ id: "position-agent", title: "Position agent (defers rule closes, closes on its own)", configKey: "positionAgentMode", codeDefault: "off", modeKind: "mode",
  grader: "report_position_agent", enforceBuilt: true, autoPromote: false, kind: "report", shadowSince: "2026-12-28", registeredAt: "2026-12-28",
  ruleSource: "docs/experiments/position-agent.md, Pass rule (2026-12-28)", rule: "report at 20 deferrals or 14 days after the first decision; the operator decides, never automatic", tagField: "agent" },
```

(`resolveMode` knows off / shadow / enforce; the agent's third mode is called `on` — check how it is displayed.)
The two tables of `docs/experiments/README.md` need a row as well.
