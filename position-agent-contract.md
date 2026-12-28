# Position agent — contract between the gate / runner (part A) and the core (part B)

2026-12-28, version 2 (integrated: both parts are in this tree). Part A owns every existing file plus `position-agent-gate.js`, `close-runner.js`,
`position-step.js`. Part B owns `position-agent.js`, `position-agent-context.js`,
`position-agent-schema.js`, `untrusted-text.js`, `db/agent-decision-store.js`, its migration and grader.
Spec: plan 20. The repo is public: "the internal gateway" / "the gateway model", never a name, host or id.

## 0. Wiring

Part B exports ONE factory. It imports nothing from index.js / state.js; everything arrives in `deps`.

```js
// position-agent.js
export function createPositionAgent(deps) {
  return {
    notifyAgentTrigger(trigger) {},      // called by the hooks: synchronous, returns at once, may be called every tick
    urgentAvailable() { return true; },  // false (urgent breaker known open / no gateway) → part A opens NO window
    start() {}, stop() {},               // heartbeat timer (unref'd); stop() also aborts running calls. Both idempotent
    onModeChange(mode) {},               // "off" → drop the queue and abort calls at once
    status() { return {}; },             // small plain object for /agent status, GET health and the report doc
    recentDecisions(position, n) { return []; }, // for /why: sync or a promise, newest first (shape in §7)
    flush() { return Promise.resolve(); }, // shutdown, in the capture-stores step (3 s together with the others)
    dailySummary() { return null; },     // for the briefing: { decisions, invalid, p50_ms, p95_ms, … } or null
  };
}
```

index.js exposes `installPositionAgentCore(core)` and `positionAgentCoreDeps()`; the core is installed at the
marker `POSITION AGENT CORE`:

```js
import { createPositionAgent } from "./position-agent.js";
installPositionAgentCore(createPositionAgent(positionAgentCoreDeps()));
```

Without an installed core the agent is INERT whatever the mode key says: no hook, no window, no field.
`onModeChange` runs on every mode change; `start()` when the mode is shadow or on and the cron jobs run, `stop()` when
it is off and from schedulerStopSteps.
Every call into the core is wrapped in try/catch; a throw is logged and ignored.

## 1. Modes and keys (all `config.management`, operator only: user-config.json, `/agent`, `POST /command/agent`)

`positionAgentConfig(mgmt)` (position-agent-gate.js) is the ONLY reader; it clamps and never throws.

| Key | Default | Range | Field in the parsed object |
|---|---|---|---|
| `positionAgentMode` | off | off / shadow / on; absent, unknown → off (case-sensitive) | `mode` |
| `positionAgentOnHold` | true | only false / "false" switch it off | `onHold` |
| `positionAgentStopWindowSec` | 5 | 0–10 | `stopWindowMs` |
| `positionAgentSoftWindowSec` | 12 | 0–30 | `softWindowMs` |
| `positionAgentStopDeferMaxMin` | 10 | 0–30 (0 = no stop deferral; a stored non-number reads as 0) | `stop.maxMin` |
| `positionAgentStopDeferMaxLossPp` | 4 | 0.5–10 | `stop.maxLossPp` |
| `positionAgentStopDeferMaxCount` | 1 per position, all stop families together | 0–3 | `stop.maxCount` |
| `positionAgentStopDeferMaxOpen` | 1 across the book | 1–5 | `stop.maxOpen` |
| `positionAgentSoftDeferMaxMin` | 30 | 0–240 | `soft.maxMin` |
| `positionAgentSoftDeferMaxLossPp` | 3 | 0.5–15 | `soft.maxLossPp` |
| `positionAgentSoftDeferMaxCount` | 2 per family | 0–10 | `soft.maxCount` |
| `positionAgentDeferMaxTotalMin` | 90 per position | 0–600 | `maxTotalMin` |
| `positionAgentHeartbeatMin` | 10 | 0–240 (0 = events only) | `heartbeatMin` (core) |
| `positionAgentMovePp` / `positionAgentMoveBins` | 3 / 8 (step-100 bins) | 0.5–50 / 1–200 | `movePp` / `moveBins` |
| `positionAgentMaxConcurrent` | 4 | 1–8 | `maxConcurrent` (core) |
| `positionAgentStoreContext` | false | only `true` | `storeContext` (core: journal the prompt data) |
| `positionAgentMaxClosesPerHour` / `PerDay` | 4 / 12 | 0–60 / 0–200 | `closesPerHour` / `closesPerDay` |

`shadow`: triggers fire, the core asks and journals and submits nothing (`submitAgentDecision` would answer
`{ accepted: false, why: "shadow" }`). No window, no deferral, no close, no field on a row.

## 2. Families

| Class | Families | |
|---|---|---|
| `stop` | stop_loss, young_stop, probation_stop, grace_backstop, hold_limit | deferrable once per position |
| `soft` | trailing_tp, take_profit (also on HOLD), oor_above, oor_above_unfilled, oor_below, low_yield, max_hold, surge_decay, toxic_conversion | deferrable twice per family |
| never | tvl_floor, flow_guard, harvest (owned by straddle-decision.js), every operator close, the resume of a close already started (close_resume), agent, anything unknown | no question, no window |

`agentFamilyClass(family)` → `"stop" | "soft" | null`.

## 3. Persisted fields on the position row (absent until the agent first touches the position)

```
agent_seq       integer ≥ 1. +1 on: range change, capital change, percent-basis switch, HOLD / hands-off /
                note change, straddle, a wallet operation of ours starting on the position, every agent execution.
agent_question  { episode, family, action, class, asked_at, seq, answer: null | { decision_id, action:"defer"|"act",
                minutes, floor_pnl_pct, reason, at } }          a rule's breach the core was asked about
agent_window    { episode, family, class, action, exit, exit_context, opened_at, until, pnl_pct, boot_id }
agent_deferral  { id, decision_id, class, family, action, started_at, until, minutes, grant_pnl_pct, floor_pnl_pct,
                count, total_min, reason, model, held, exit, last_pnl_pct, last_bin, suspect_floor_hits,
                limit_hit_at, due_why, stuck_told_at (close due; when the operator was told that it does not complete) }
agent_budget    { stop_count, soft_count: { family: n }, minutes_used, floors: { stop, soft } }
agent_last      { at, action, reason (≤ 200), decision_id, model }
agent_stamp     { decision_id, action:"close", seq, at }         HOLD override, see §6
agent_history   { decisions, closes, windows: { count, timeouts, total_wait_ms }, deferrals: [last 8] }  → perf record `agent`
```

Caps: `reason` 200 characters, `deferrals` 8, one window / deferral / question at a time. Never write these
fields from the core.

Book-wide state (state_meta singleton, part A): times of discretionary closes (24 h), stop-deferral outcomes, tripwire.

## 4. The gate's pure API (`position-agent-gate.js`, leaf: no imports)

Every function takes the row and returns values; none mutates. `patch` = fields to assign to the row
(a value of `undefined` deletes). `cfg` = `positionAgentConfig(mgmt)`, `reading` =
`{ pnl_pct, active_bin, bin_step, trusted, at }`.

- `openWindow(row, exit, reading, cfg, now, { episode, exitContext, levels, bootId, urgentAvailable, screeningPausesPoller, stopOpenElsewhere, stopTripped })`
  → `{ opened: true, patch, until }` | `{ opened: false, why }` (then the rule acts now)
- `recordDecision(row, decision, reading, cfg, now, ctx)` → `{ accepted, why?, effect: "stored" | "deferred" | "act" | "none", patch, clamped? }`
- `gateVerdict(row, exit, reading, cfg, now, ctx)` →
  `{ verdict, exit?, why?, patch? }`, verdict one of
  `"act"` (pass the rule's exit on) · `"wait"` (window open) · `"defer-active"` (suppress this exit) ·
  `"expired"` (close with the returned latched exit) · `"floor-hit"` (same) · `"none"` (no exit, nothing pending)

Final bound of a deferral (all figures in % of capital, higher = closer to break-even):

```
loss  = min(requested, class maxLossPp)
stop:  floor = max( previous stop floor, reading − loss, level − maxLossPp, stopLossPct − maxLossPp, next deeper live stop level )
soft:  floor = max( previous soft floor, reading − loss, stopLossPct )
until = started_at + min(requested, class maxMin, minutes left of maxTotalMin)
```

`level` = the deferred rule's own threshold. A grant with less than 0.5 pp of room to its floor is refused. A floor that
was reached stays reached until the position is closed. A drop to the floor that the bin move does not explain (by more
than 5 pp) needs a second reading ≥ 5 s later. `previous … floor` lives in `agent_budget.floors` and is rescaled when
the capital changes; the deferral itself ends then (`capital_change`).

**Extension.** A running soft deferral may be extended once more: `deferral_ending` with `episode: "defer:<id>"` accepts
`defer`. It is a second grant: it uses one of the family's grants and the minutes left of the position's total, and its
floor never moves down. A stop deferral is not extended while `stop.maxCount` is 1.

**Tripwire.** Five stop deferrals whose position closed worse than the PnL at the grant switch stop deferral off until
`/agent reset` (the one registered in docs/experiments/position-agent.md).

## 5. Decision object and runner

```js
decision = {
  decision_id,            // string, unique, ≤ 64 chars
  position,               // full address (the core keeps the P1 alias map)
  agent_seq,              // the value getView() returned when the context was built
  action,                 // rule breached: "let_rule_act" | "defer". A look: "hold" | "close" | "claim" | "note"
  family,                 // at a breach: the breached family, else null
  episode,                // copy of trigger.episode when the decision answers a rule breach, else null
  minutes, floor_pnl_pct, // "defer" only; requests, clamped down, never up. Missing → the class maximum
  reason,                 // ≤ 200 chars, already cleaned
  model, asked_at, answered_at,   // ms or ISO
  pnl_shown_pct,          // the PnL figure in the context; REQUIRED for a "close" with no rule breached
  lane,                   // "urgent" | "standard"
  confirmations,          // optional, informational; the runner keeps its own record of the first look
}
const { accepted, executed, why, clamped, retry } = await submitAgentDecision(decision);
```

Never throws, never rejects. Meaning:

| action | rule breached (trigger with `exit` and `episode`) | a look |
|---|---|---|
| let_rule_act | an open window closes at once; otherwise the rule closes when it confirms | refused |
| defer | stored until the rule confirms, or granted at once when the window is open | refused `no rule breached` |
| hold | refused | recorded |
| close | refused | two looks |
| claim | refused | claims through the normal path; ≤ 1 per 60 min per position |
| note | refused | recorded |

**Two looks.** The first discretionary `close` returns `{ accepted: false, why: "second_look_required",
retry: { not_before, not_after } }` (45–90 s after `answered_at`). The core asks again, independently, on a
fresh context, without mentioning the first answer. A second `close` with a different `decision_id`,
`asked_at` ≥ the first `answered_at`, `answered_at` inside the window and an unchanged `agent_seq` runs. A `hold` (or anything else)
in between erases the first look.

Checked at execution, in this order: mode on · core installed · not draining · tracked and open · not hands-off · not `blocked` ·
HOLD only with `positionAgentOnHold` · `agent_seq` equal · decision age (`answered_at` ≤ 15 s urgent, ≤ 60 s
other) · no operation on the position in flight · 4 / h and 12 / day (closes) · then, inside one exclusive section,
a fresh read: management-ready, not suspicious, no capital re-base or bot flow pending, PnL within 2 pp of
`pnl_shown_pct` (not at a breach). `why` is one short machine-readable word or phrase; treat unknown values as final.

### Fix round 2026-12-28 (after the first review)

- `getView()` also returns `proof` (reading-proof.js: `{ ok, why, pnl, plain, explained }`), `claim_worth_it`, and in `deferral`: `levels`,
  `stop_loss_pct`, `floors` (what the grant computes the limit from; `minutes_left` counts a running deferral).
- `close` / `claim` are refused at every look without `proof.ok`; `pnl_shown_pct` of a look is `proof.pnl`.
- `candles()` may resolve to null (unknown). `ask()` gets `signal`; its abort reason `"late"` counts against the agent's own breaker.
- Part A runs latched exits by its own timers; `ended_by` gains `no_reading` and `unjudged`.
- A defer answer without a reading younger than 20 s is refused and the rule acts.

## 6. HOLD and reasons

`hold_override: "position_agent"` (hold-override.js). Stamp `agent_stamp`, written ONLY by the runner, synchronously
right before the close, valid 60 s, cleared in `finally`; opens only with mode `on`, `positionAgentOnHold`, no
hands-off, and `stamp.seq === agent_seq`. The core has no way to write it. `hold_mode` is never changed.
Agent close: exit action `AGENT_CLOSE`, rule / family `agent`, reason `Position agent: closed at ±x.xx%`:
the model's words are shown and journalled, never put into a close reason (other code reads those).

## 7. Triggers (`notifyAgentTrigger`)

```js
{ position, pair, pool, kind, urgent, at, agent_seq,
  episode,       // rule breaches only: a string that identifies this breach
  exit,          // rule breaches only: { action, family, class, rule, reason, threshold_pct }
  window_until,  // ms, when a window is already open; else null
  reading,       // { at, pnl_pct, active_bin, lower_bin, upper_bin, in_range, ready, suspect } or null
  detail }       // small object, per kind
```

| kind | urgent | when |
|---|---|---|
| `rule_breach` | yes | first breach of a deferrable rule (streak count 1) |
| `window_open` | yes | the rule confirmed and waits (same `episode`; do not ask twice for one episode) |
| `deferral_ending` | yes | 60 s before the end, or half of the allowed loss used (once each). `exit` + `episode` only while another grant is possible; without them a standard look |
| `hold_rule` | yes | a HOLD rule's own proof started (take profit on HOLD, thin-pool limit); carries `exit` + `episode`, the answer waits for the proof, no window |
| `tvl_count` | no (first in queue) | the TVL exit's count started, or its liquidity ratio fell ≥ 15 points |
| `pnl_move`, `bin_move` | no | since the last trigger or decision |
| `range_edge` | no | left / re-entered the range, or within 5 bins of an edge |
| `grace_ending`, `grace_end` | no | 5 min before, and at, the end of a profit grace |
| `giveback` | no | a step of the held give-back alert |
| `flow_count` | no | flow guard or its shadow started counting |
| `adopted`, `rerange`, `capital_change` | no | state changes |
| `valuation_ready` | no | readings usable again after > 2 min |
| `operator_change` | no | note, HOLD or hands-off changed |
| `review` | no | `detail: { source: "instruction" | "health", text }` — replaces the cycle's MANAGER call; not sent while `urgentAvailable()` is false, nor after one without a valid answer (`lastAnswer(position)`, `withdrawReview(position)`): the MANAGER model judges then |

The heartbeat is the core's own timer. Movement kinds fire only on usable readings.

## 8. Read access: `positionAgentCoreDeps()`

```js
{
  config: () => positionAgentConfig(...),     // parsed, current
  now: Date.now, log(category, line), isDraining(),
  notify(text),          // one Telegram line, escaped by the wiring
  submitAgentDecision,
  listOpenPositions(),   // [{ position, pair, pool, held, hands_off, blocked, capital_sol, agent_seq }]
  getView(position),     // null when closed; else a frozen copy:
                         // { agent_seq, row (tracked row), reading (last scan row), reading_at, ready, suspect,
                         //   owner, held, hands_off, blocked, grace_min_left, rules: [...], deferral: {...}, pool: {...}|null, closes: [...] }
                         // closes: ≤ 5 of this pool, newest first { pnl_pct, minutes_held, exit_family, closed_at }
                         // rules[]: { family, class, state: "live"|"paused"|"off", threshold_pct, value_pct, distance_pp, streak, note }
                         // deferral: { active: {family, until, floor_pnl_pct}|null, stop_left, soft_left: {family:n}, minutes_left }
  tickRing(position, n), // [{ at, pnl_pct, active_bin }] oldest first, in-memory, usable readings only
  tickPath(position, { sinceMs }),   // Promise of price_ticks rows (pg), [] on failure
  candles(pool, { timeframe, limit }), // Promise; may reject
  ask({ system, user, label, timeoutMs, maxTokens, urgent, effort }), // Promise<{ text, model }>
}
```

`blocked` = why the position is left alone altogether (a half-finished close, an entry not settled yet), or null: no trigger,
no question, no window, and the runner refuses. `ready` is false once the last reading is older than 60 s.

`pool` = the last management cycle's pool row; a figure that is missing there is absent:

| Field | Unit |
|---|---|
| `tvl`, `volume_1h` or `volume_24h` (the screening timeframe's), `mcap` | USD |
| `fee_tvl_1h` or `fee_tvl_24h`, `dynamic_fee_pct` | % |
| `holders` | count |
| `liquidity_left_pct` | % of the entry liquidity (TVL exit's measure, only while its count runs) |
| `at` | ms |

`ask` runs on the management role's model, logged as `[LLM_USAGE] role=AGENT`. `urgent`: the gateway model only, the
whole budget minus 0.3 s, no reasoning, nobody after it. Otherwise the gateway gets 14 of 20 s (70 % of a shorter budget)
and the role's normal fallbacks the rest. No window opens while the management role is not on the gateway model or its
breaker is open.

## 9. `/why` rows (from `recentDecisions`)

`{ at, action, family?, reason, valid, executed, refused_why?, pnl_shown_pct?, model }`.
