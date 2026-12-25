---
id: entry-distance-from-high
config_key: null
status: registered
mode: none (replay only)
registered_at: 2026-12-25
enforce_built: false
---

# Result by distance from the high at entry

## Claim
With the bot's fixed ladder (54–70 bins, lower edge about −42…−50 %), deploys made after the price has
pulled back 40–55 % from its high do better than deploys made near the high.

Source: a manual LP trader (public posts, 2025–2026). At the high he opens only very wide ranges; the
shorter range (−40…−55 %) is for after a pullback, and he names entering too high as a cause of losses.
Our ladder has the shorter width whatever the price does.

## Why now
Operator approval of 2026-12-25 (plan 19, section 6). The width rule of `wide-range-loose-stop` uses the
same distance, so whether it carries information matters there too.

## What was known at registration (2026-12-25)
This question is PARTLY SEEN, and what was seen points the other way:
- `dip-entry-retracement` (2026-11-27, not met, **rejected list**): 353 bot closes to 11-13 cut by the
  retracement of the 24 h leg. Entries nearest the high did best (+1.13 %, n 66), nearest the low worst
  (−1.07 %, n 66), not monotone in between.
- Bot study 2026-11-28: entries ≥ 45 % below the 24 h high looked weak overall, but not in both halves.
- Rejected 2026-09-29: the falling-token gate (noise).
**Why this is still a new question:** those used the high of the last 24 hours. The trader means the
token's high. The distance from the high of up to 41 days has never been computed here, nor any distance
for operator positions. For pools younger than a day the two are the same number, so the overlap is
large. Because of it the backlog alone cannot pass this rule; a forward stage must confirm it.

## Bands (fixed from the trader's numbers, in `scripts/replay/entry_context.js`)
| band | distance from the high | origin |
|---|---|---|
| near | 0 … −20 % | "at / near the high"; he gives no number, −20 % is ours |
| between | −20 … −40 % | reported only |
| pullback | −40 … −55 % | his stated zone |
| deep | below −55 % | reported only |

He does not say whether −40…−55 % is measured from the high or is the lower edge measured from the
price. Here it is read as the first; `wide-range-loose-stop` uses the second.

## Population and exclusions
- **Bot arm (decides):** bot deploys, not a rebalance leg, finite `pnl_sol_net` and `amount_sol` > 0.
  Stage A: closed 2026-09-26 to 2026-12-25. Stage B: closed from 2026-12-26T00:00Z. SOL-quoted only.
- **Operator arm (reported, own verdict line, cannot rescue the bot arm):** operator positions closed
  from 2026-10-02, never held, no capital change (`capital_rebase` null), not re-ranged or straddled —
  after a top-up, withdrawal or re-range the percent is on another capital than the entry's. Entry =
  `adopted_at`, else `recorded_at` − `minutes_held`. Held positions are listed separately.

## Method
- **High:** GeckoTerminal hourly candles of the pool, SOL-quoted, one request of 1,000 (≈ 41 days)
  ending at the entry, plus the completed 5-minute candles of the entry hour. Only candles that ended
  by the entry count (`distanceFromHigh`). No candle within 2 h of the entry → excluded, counted.
- **Outcome:** net % = `pnl_sol_net` / `amount_sol` × 100, winsorised at ±30 %. From the record; no
  simulated entry, fee or exit.
- **Difference** D = mean(pullback) − mean(near).
- **Sensitivities, deciding nothing:** the stored 24 h field `entry_off_high_pct`; near = 0 … −10 %;
  raw means; closes with 24 h-old pools only; D inside each volatility half.

## Pass rule
Registered 2026-12-25, before the distance was computed for any record.

1. Stage A: ≥ 40 bot records from ≥ 12 base tokens in EACH of near and pullback — otherwise `insufficient`.
2. Stage A: D ≥ +2.0 pp.
3. Stage A: the 90 % bootstrap interval of D (5,000 resamples of base tokens) lies above 0.
4. Stage A: D > 0 without the base token that contributes most to it.
5. Stage A: D > 0 in each half of the period (split at the median close time).
6. Stage A: the share at `pnl_pct` ≤ −10 % is not higher in pullback than in near.
7. Stage B: ≥ 25 records in each band and D ≥ +1.0 pp.

`met` (all seven) → a proposal: a log-only stamp and a size or width rule by band, each with its own
registration. Never automatic. **Drop:** the stage-A sample is reached and D ≤ 0 → rejected list, no
stage B. Checks 2–6 otherwise failing → `not_met`. A result in the opposite direction (near better) is
reported and does not pass anything; it would need its own registration.

## Feasibility and expected sample
Feasible after one candle download (shared with `shape-by-volume-trend` and `wide-range-loose-stop`).
Stage A: 498 bot closes (102 tokens). `entry_off_high_pct` exists on 399 of them (from 10-02), so 353 are the already-seen set and
about 45 are new. Operator arm: 561 closes from 145 tokens since 10-02; **none** carries the entry-range
fields (they are written at a bot deploy only), 283 pass the clean filter. Band sizes were not counted.
With SD ≈ 9 pp, 40 against 120 records detect ≈ 4.5 pp with 80 % power; a true effect of 2 pp
will probably end `not_met`. Stage B takes months at ≈ 2 bot closes a day.

## Confounds
Distance is correlated with token age, volatility and hour. The model that deploys sees the window price
change. The pool's high is not the token's when an older pool exists. Operator exits are discretionary.

## Not covered
Swing-low / swing-high (Fibonacci) levels, support, a range that starts below the price, width.

## Revert rule
None — nothing is built.

## Grading log

### 2026-12-25 — **registered**
Only field presence and dates were counted. No band count and no outcome by band was computed.
