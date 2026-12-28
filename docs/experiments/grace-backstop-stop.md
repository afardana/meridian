---
id: grace-backstop-stop
config_key: graceBackstopStopMode
status: insufficient
mode: shadow since 2026-12-18 (`grace_backstop` capture; graded until then from `grace_stop_paused`)
registered_at: 2026-11-24
enforce_built: true (operator-only, user-config.json; 2026-12-18)
---

# Backstop stop inside the grace (a deeper stop while the −15 % stop is paused)

## Claim
Since 2026-10-17 (`profitGraceStopLossMode=paused`, operator: "The grace is supposed to let
everything happen within the timeframe") the stop loss, young-token stop and first-entry
probation do not fire inside a profit grace. A backstop at −B % on capital inside the grace,
deeper than the −15 % stop, ends with more SOL than no stop at all in the grace — and no less
than simply re-activating the −15 % stop there (`profitGraceStopLossMode=active`, which already
exists).

## What was known at registration (2026-11-24)
Seen — the four records that carry `grace_stop_paused` so far (all operator positions):
- 索拉纳-SOL: held back at −15.8 %, closed by the crash rule at −32.2 %.
- mucron-SOL: held back at −20.7 %, closed at −29.1 %; the token was +44.6 % 30 min later.
- Mimi-SOL: held back at −15.7 %, closed at −27.8 %; the token was +11.8 % 60 min later.
- Nothing-SOL: held back at −15.9 %, stop loss at −15.8 % after the grace.
Against the −15 % stop firing at the held-back reading these four cost ≈ ◎0.27–0.30 in total.
Before the pause, in-grace stops also cut positions that recovered (darwin-SOL twice, stopped
10–12 min after adoption, token +155 % / +42 % afterwards). So the direction is known for n = 4
and contradicted by older cases; nothing is known about a level between "−15 %" and "none".
The `worst_pnl_pct` values of the four have not been looked at.

## Grade (records only — no replay needed, the capture exists)
- **Population:** perf records closed on or after 2026-10-17 with a non-null `grace_stop_paused`
  (a stop-class rule was held back by the grace at least once). Bot and operator pooled;
  reported per owner.
- **Three policies per record**, all in gross `pnl_pct` × `amount_sol` / 100:
  - paused (what happened): the record's `pnl_pct`.
  - active-15: fires at `grace_stop_paused.pnl_pct` (the first held-back reading) − 2 pp.
  - backstop-B: fires only if `grace_stop_paused.worst_pnl_pct` ≤ −B, at −B − 2 pp; otherwise
    the record's `pnl_pct`.
  The 2 pp allowance stands for the overshoot past the line plus the exit swap on a falling
  token (operator stop-loss closes booked a median −16.06 % against the −15 % line).
- **Primary:** B = 20. Reported beside it: B = 25 and 30.

## Pass rule
Registered 2026-11-24, with four records seen (above).
1. ≥ 12 records in the population AND ≥ 6 backstop fires — otherwise `insufficient`. No time arm
   forces a verdict; on 2027-01-31 the count is reported to the operator, who decides whether to
   keep waiting.
2. Σ (backstop − paused) > 0 SOL over the fires.
3. The same sum > 0 without the largest term.
4. Σ (backstop − active-15) ≥ 0 over the whole population — the backstop must not lose to
   re-activating the existing stop.
5. At most 1 in 3 of the fires finished (record `pnl_pct`) more than 5 pp above its fire level
   (recoveries cut).
6. Check 2 still holds with the allowance at 4 pp.

`met` → building a `graceBackstopStopPct` (shadow first) is proposed in the session; it reverses
part of the operator's 2026-10-17 instruction, so it is the operator's decision either way.
If check 4 is the only failure and Σ (active-15 − paused) > 0 also without its largest term, the
finding reported is "re-activate the stop inside the grace" — again a proposal, not a change.

Not covered: closes by the crash / rug / calm-regime rules inside the grace (they are not
paused); the profit side (see `grace-profit-lock.md`).

## Revert rule
None registered. An enforce path exists since 2026-12-18 (`graceBackstopStopMode=enforce`, operator-only in
user-config.json); switching it on or back is the operator's decision, never automatic.

## Grading log

### 2026-11-24 — **insufficient** (registration)
4 of 12 records. Not graded beyond the figures listed under "What was known at registration".
The bot has made no deploy since 2026-11-13, so the count grows with operator positions only.

### 2026-11-24 08:55 WIB (1,461-record export) — **insufficient**
6 of 12 records; 3 of 6 fires at B = 20.
- Correction to "What was known at registration": the export held FIVE records, not four.
  INVERSE-SOL (held back at −15.26 %, worst −15.26 %, finished **+16.74 %**) was not in the
  review's list. It points the other way from the four that were seen: the −15 % stop in the
  grace would have cut a +16.7 % result.
- New today: JIMMY-SOL 31ir6RAo — held back at −15.34 %, worst −17.08 %, closed by the in-range
  rug latch at −16.27 % (that latch is paused inside a grace on operator positions from 07:43 WIB,
  `profitGraceRugMode`, so later records will run further before any rule acts).
- `worst_pnl_pct`, now read: 索拉纳 −34.11, mucron −29.10, Mimi −22.27, Nothing −16.73,
  INVERSE −15.26, JIMMY −17.08 → a −20 % backstop would fire on the first three only.
- Not graded: the threshold is not reached.

### 2026-11-26 08:55 WIB (1,482-record export) — **insufficient**
7 of 12 records by the mechanical count; 4 of 6 "fires" at B = 20, of which one is not a real one.
- New: Huss-SOL E96pMB2p — `grace_stop_paused` first −37.27 %, worst −37.27 %, finished **+6.00 %**
  (closed by hand). The −37.27 % is ONE valuation taken during the operator's top-up on 11-25
  (≈ 06:00 WIB) before Meteora indexed it, with the bin one lower; the position was at ≈ +12 %
  before and after. It is a valuation artefact, not a drawdown: a stop (−15 % or a −20 % backstop)
  needs two distinct valuations and would not have confirmed on it. When this experiment is
  graded by hand, Huss is counted in the population as a record with NO real held-back stop
  and NO backstop fire → honest count **6 records with a real held-back stop, 3 fires**
  (unchanged from 11-24). The scoreboard's automatic counter still shows 7 / 12 and 4 / 6.
- `worst_pnl_pct` of the real ones, unchanged: 索拉纳 −34.11, mucron −29.10, Mimi −22.27,
  Nothing −16.73, INVERSE −15.26, JIMMY −17.08.
- Not graded: the threshold is not reached.

### 2026-12-10 09:15 WIB (1,660-record export) — **insufficient**
11 of 12 records with a real held-back stop; 7 of 6 fires at B = 20. The scoreboard's mechanical
counter shows 13 / 12 and 9 / 6. Tick paths read from `price_ticks` (poller rows) for the six records
added since 11-26.
- Not counted (valuation artefacts, same convention as Huss): Huss-SOL E96pMB2p (11-26 entry) and
  Snowball-SOL 6f27z4B8 — `grace_stop_paused` first = worst = −39.70 % at 02:42:50 UTC 11-27, 10 s after
  adoption, during the operator's top-ups (4 capital re-bases): −0.32 → −39.70 with the bin 5 lower,
  back to −0.58 at 02:43:40; every reading ≤ −15 in its grace is one of these (min real ≈ −4 %). Finished
  +24.22 %.
- TWO-SOL BjQhMMwv: the record's −38.04 (first = worst) is an artefact (15:43:33–15:43:58 UTC 12-09,
  −2.75 → −37.97 at an unchanged bin). It does have a real held-back stop: 16:08:18 −18.68 %, 16:08:28
  −21.46 % (bin −614 → −618, falling), then the operator set HOLD at 16:08:32; the position ran to
  −42.14 % on HOLD (closed by hand 16:15). Graded on the real readings: first −18.68, worst −21.46
  (before HOLD — no grace rule runs on HOLD).
- Two fires rest on ONE valuation under −20 (next reading back above): Snowball GoCbH3yU −20.40
  (23:20:09 UTC 11-26) and TWO 4bLu7Fcm −20.55 (16:14:48 UTC 12-09); TWO BjQh's −21.46 is also one
  valuation before the HOLD. Counted by the rule as written (`worst_pnl_pct` ≤ −B).
- Fortnite2-SOL 2uK47GFD: −15.58 is one management reading on a real 15-bin wick (poller −13.3 / −13.9).

| record | amt ◎ | first | worst | final | B20 fires | active-15 | Δ B20−paused | Δ B20−active |
|---|---|---|---|---|---|---|---|---|
| 索拉纳 5AyELqhJ 10-17 | 0.45 | −15.76 | −34.11 | −32.19 | −22 | −17.76 | +10.19 pp / +◎0.046 | −◎0.019 |
| mucron EiEXT3Rk 10-18 | 2.3312 | −20.71 | −29.10 | −29.10 | −22 | −22.71 | +7.10 / +◎0.166 | +◎0.017 |
| Mimi 8a5qDRWS 10-19 | 0.2516 | −15.73 | −22.27 | −27.78 | −22 | −17.73 | +5.78 / +◎0.015 | −◎0.011 |
| Nothing 278sUFKt 10-28 | 0.4998 | −15.95 | −16.73 | −15.83 | no | −17.95 | 0 | +◎0.011 |
| INVERSE czaHecDw 10-28 | 0.45 | −15.26 | −15.26 | +16.74 | no | −17.26 | 0 | +◎0.153 |
| JIMMY 31ir6RAo 11-24 | 0.3092 | −15.34 | −17.08 | −16.27 | no | −17.34 | 0 | +◎0.003 |
| Snowball GoCbH3yU 11-26 | 0.9999 | −15.67 | −20.40 | −17.97 | −22 | −17.67 | −4.03 / −◎0.040 | −◎0.043 |
| Fortnite2 2uK47GFD 11-29 | 1.6822 | −15.58 | −15.58 | +3.20 | no | −17.58 | 0 | +◎0.350 |
| Pinu CqJk9UYC 12-06 | 2.5628 | −19.49 | −35.78 | −28.29 | −22 | −21.49 | +6.29 / +◎0.161 | −◎0.013 |
| TWO BjQhMMwv 12-09 | 5 | −18.68* | −21.46* | −42.14 | −22 | −20.68 | +20.14 / +◎1.007 | −◎0.066 |
| TWO 4bLu7Fcm 12-09 | 2 | −15.50 | −20.55 | −15.35 | −22 | −17.50 | −6.65 / −◎0.133 | −◎0.090 |
(* real readings, see above.) All operator positions except INVERSE (bot).

Pass rule (provisional — check 1 fails):
1. 11 records < 12 (fires 7 ≥ 6) → **fail → insufficient**.
2. Σ (B20 − paused) over the 7 fires = +◎1.221 → would pass.
3. Without the largest term (TWO BjQh +◎1.007) = +◎0.214 → would pass. TWO BjQh is 82 % of the sum.
4. Σ (B20 − active-15) over the 11 = +◎0.291 → would pass (carried by Fortnite2 +◎0.350 and INVERSE
   +◎0.153, both cut by the −15 % stop and finished positive).
5. Recoveries cut: 1 of 7 (TWO 4bLu, final 6.65 pp above −22) ≤ 1 in 3 → would pass.
6. Allowance 4 pp: Σ = +◎0.949 (+◎0.042 without TWO BjQh) → would pass.
- Sensitivity, a fire needing two valuations ≤ −B (as for Huss): 4 fires (drops GoCb, TWO BjQh, TWO
  4bLu), Σ (B20 − paused) +◎0.387 (+◎0.222 without mucron), but Σ (B20 − active-15) −◎0.543 → check 4
  would FAIL (TWO BjQh: the −15 % stop confirms on 16:08:18/16:08:28 before the HOLD, the backstop does not).
- B = 25: 4 fires, Σ +◎0.862 (+◎0.105 w/o largest), Σ vs active −◎0.068 (check 4 fails).
  B = 30: 3 fires, Σ +◎0.413, −◎0.094 w/o largest (check 3 fails), vs active −◎0.517.
- Σ (active-15 − paused) = +◎0.930, −◎0.143 without TWO BjQh.
- Action: none (keep waiting; one more real held-back record reaches check 1). The direction of the
  B = 20 result hinges on one 5-SOL position the operator put on HOLD seconds after the crossing; a
  `met` would still lead only to a proposal (`graceBackstopStopPct`, shadow first), operator's decision.

### 2026-12-12 09:00 WIB (1,720-record export) — **insufficient**, unchanged
No record with `grace_stop_paused` closed since the 2026-12-10 grading; the counted population stays
11 real held-back stops (of 13 mechanical) with 7 fires at B = 20. Check 1 still fails by one record.

### 2026-12-14 14:45 WIB (weekly re-evaluation, 1,776-record export) — **met as written** (operator decision)
Three records with `grace_stop_paused` closed on 12-12, checked against `price_ticks` (poller rows):
- TA-SOL 8xArLy9a (operator, ◎1.497): **not counted** — valuation artefact. −13.22 % → −18.74 % at an unchanged
  bin −494 (01:26:32 → 01:26:37 UTC), then −16.24 % with the bin 3 HIGHER, then −10.68 %; real minimum −14.87 %
  at bin −496. Finished +4.58 %.
- TA-SOL 7KamAJ4p (operator, ◎1.5): real grind −514 → −530; first −15.92, record worst −18.87, final −19.50
  (closed by hand after the grace). No B20 fire by the record. Note: the poller shows −20.23 % at 04:28:12–32
  UTC (one valuation, 20 s, inside the grace) that the record's `worst_pnl_pct` does not carry.
- BEAT-SOL EN2FSr5k (operator, ◎1.9995): real, bin −453 → −465 and back; first −15.10, worst −19.62, final
  −15.24 (the −15 % stop after the grace). No fire.

Population now 13 real held-back stops (11 + TA 7KamAJ + BEAT), fires at B = 20: 7 (unchanged).
1. 13 ≥ 12 records, 7 ≥ 6 fires → PASS.
2. Σ (B20 − paused) over the 7 fires = +◎1.221 → PASS (unchanged).
3. without the largest (TWO BjQh +◎1.007) = +◎0.214 → PASS.
4. Σ (B20 − active-15) over the 13 = +◎0.291 − ◎0.024 (TA 7KamAJ) + ◎0.037 (BEAT) = **+◎0.305** → PASS.
5. recoveries cut 1 of 7 → PASS. 6. allowance 4 pp: +◎0.949 → PASS.
**Verdict as registered: met** → per the pass rule, building `graceBackstopStopPct` (shadow first) is a proposal,
and it reverses part of the operator's 2026-10-17 instruction: operator decision either way. Nothing changed.
Caveats carried from 12-10: TWO BjQh is 82 % of check 2 and is graded on its real readings (the record's −38.04 is
an artefact); the "two valuations ≤ −B" sensitivity fails check 4 (−◎0.543 then; +◎0.013 added now — still fails).
Tick-based sensitivity counting TA 7KamAJ's −20.23 as a fire: check 2 +◎1.184, check 3 +◎0.177, check 4 +◎0.267,
recoveries 1 of 8 — still met. The decision rests on very few positions, most of them operator positions.

### 2026-12-18 — built (shadow)
Operator: "build the -20% stop inside the profit grace" (log only first). `grace-backstop.js` + evaluator step 2b
(state.js): while the grace pauses the stops (`profitGraceStopLossMode=paused`), a trusted SOL-basis reading of the
stop loss's own figure (`effective_pnl_pct` ?? `pnl_pct`, not suspect, no capital re-base pending; a straddle's pending
flow does not block it) at or under the threshold in force — `graceBackstopStopPct` (−20), never tighter than
`stopLossPct` — logs `[GRACE_BACKSTOP_SHADOW] would-close …` once per grace and records `grace_backstop` { mode,
threshold_pct, first_at, pnl_pct, worst_pnl_pct, would_fire_count (crossings), last_signal_at, grace_kind,
grace_started_at, grace_remaining_min } (one record per grace; a position straddled twice keeps the last) on the perf
record. `graceBackstopStopMode` off | **shadow** | enforce;
enforce (exit `GRACE_BACKSTOP_STOP`, family `grace_backstop`, urgent, two distinct valuations on the poller like the
stop loss) is operator-only in user-config.json — `update_config` takes off | shadow; `graceBackstopStopPct` is
operator-only too. The forward records are graded
against this doc's policies: the record's `pnl_pct` at the first qualifying reading is the backstop's would-fire level
(the registered −B − 2 pp allowance stays the comparison); `would_fire_count` > 1 marks a crossing that recovered and
came back. Note for the grading: the shadow takes ONE qualifying reading; the enforce path needs two distinct
valuations on the poller — the "two valuations ≤ −B" sensitivity is the closer model of what enforce would do.

### 2026-12-28 09:30 WIB (weekly re-evaluation, 1,994-record export) — re-graded with 8 newer records: **the 12-14 `met` no longer holds** (checks 3 and 5 fail)
Eight records with `grace_stop_paused` since 12-14, tick-checked. Not counted: Pilly 8kL2efxX (−15.46 is one management reading;
the poller's minimum was −11.57). Counted: Pilly E7mo3Le1 (worst −18.28 in the grace, then HOLD; no fire), LEAR 3poXStJP (−18.56, no
fire) and five fires. Population 20, fires at B = 20: 12.

| new fire | amt ◎ | first | worst in grace | final | Δ B20 − paused ◎ |
|---|---|---|---|---|---|
| Grinch FRN4EoPz | 3.750 | −16.15 | −20.45 | +10.08 | −1.203 |
| Qavvi 75LSUEa2 | 3.999 | −18.44 | −22.17 | −0.14 | −0.874 |
| GPRO 2PYkS2Sb | 2.999 | −16.98 | −23.31 | +1.56 | −0.707 |
| 2099 7DLFZoqa | 0.300 | −23.84 | −23.84 | +2.03 | −0.072 |
| FMM Cx4HAcr7 | 7.480 | −25.78 | −29.65 | −68.41 | +3.471 |

1. 20 records, 12 fires → PASS. 2. Σ (B20 − paused) = +◎1.836 → PASS.
3. Without the largest (FMM): **−◎1.635 → FAIL**. 4. Σ (B20 − active-15) = +◎1.341 → PASS.
5. Recoveries cut 5 of 12 (Grinch, Qavvi, GPRO, 2099, TWO 4bLu), more than 1 in 3 → **FAIL**. 6. Allowance 4 pp: +◎1.194 → PASS.
**Verdict on all records: not_met.** Four of the five new fires would have cut a position that came back; the total rests on FMM.
Context: B = 25 has 4 fires, Σ +◎3.203, +◎0.105 without FMM. The operator already keeps the backstop log-only (12-20); nothing changes.
Data note: the production stop line was −22.5 for 2099 7DLFZoqa and FMM (−15 before), so their first held-back reading is deeper.
