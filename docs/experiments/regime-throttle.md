---
id: regime-throttle
config_key: null
status: registered
mode: none (replay only)
registered_at: 2026-12-25
enforce_built: false
---

# Regime throttle (no deploys while few pools qualify)

## Claim
Bot deploys made while few pools qualify lose money. Skipping them would have improved net SOL.

Source: a manual LP trader (public posts, 2025–2026), who trades larger in strong markets and smaller
or not at all in slow ones. His own close count fell from 561 in September to 44 in November. He gives no
threshold; the one below is ours.

## Why now
Operator approval of 2026-12-25 (plan 19, section 6). It is the least tested of the five ideas.

## What was known at registration (2026-12-25)
- Funnel audit 2026-07-27: about 8 pools universe-wide in the live TVL band. In December, 47 bot closes
  came from 9 pools. So supply is known to be thin; how results vary with it is not known.
- The deploy-timing gate (weak UTC blocks) is a cousin: it conditions on the hour, not on supply.
- Seen: monthly bot totals (2026-11-28 study) — not cut by supply.
**Overlap with the rejected list:** "Rapid re-entry cooldown" was reverted because blocked deploys cost
idle SOL. The same cost applies here and is why check 2 asks for a loss on the skipped group, not only a
worse result than the rest. No rejected entry conditions on supply; this is a new question.

## Population and exclusions
Bot deploys (as in `size-tiers-by-token-age`) closed from 2026-09-26 to the export. Graded are those
with a known regime (below). The fee-rate admission that defines "qualifies" went live on 2026-09-26, so
nothing earlier is comparable.

## Method
- **Qualifying pools, Q24(t):** the number of distinct base tokens that passed admission in the 24 h
  before t. Source: the rejected-candidates store — its hot document, the `rejected-snaps`,
  `rejected-reasons` and `rejected-pools` rows of `history_archive`, all kept since 2026-09-26. A pool
  qualified when it has a snapshot with no rejection reason written within 50 ms of it, or a reason
  starting `ranked #` (passed every gate, outranked). Pools the bot deployed into during the window
  are added, because a pool we hold is filtered out before admission.
- **Coverage:** a time t is known only if ≥ 12 of the 24 clock hours before it hold at least one
  `funnel[rank]` line in the agent log. No screening runs at the position cap or while deploys are
  switched off, so such days are unknown, not low.
- **Validity check, before any outcome is joined:** over all logged cycles the reconstructed admitted
  count must equal the line's `admitted=` within ±1 in ≥ 90 % of cycles. If not, Q24 becomes the median
  `gates=` over the lines of the window (the only permitted fallback).
- **Low regime at t:** Q24(t) ≤ the 33rd percentile (nearest rank) of Q24 at 00:00 UTC over the previous
  28 days, and below their median; needs ≥ 10 known days among the 28. Past data only.
- **Deploy time** = `recorded_at` − `minutes_held`. Unknown regime → not throttled, counted, not graded.
- **Outcome:** `pnl_sol_net`. A skipped deploy earns 0, so Δ = −Σ `pnl_sol_net` of the low group. Nothing
  is simulated: no fees, slippage or gas are modelled because they are in the record.
- **Primary:** the above. **Sensitivities, deciding nothing:** 20th and 50th percentile; Q24 from
  `gates=`; from `universe=`; half size instead of skipping (half the effect by construction).

## Pass rule
Registered 2026-12-25, before any regime was computed:

1. ≥ 30 low-regime deploys, on ≥ 10 distinct UTC days and from ≥ 10 base tokens, and ≥ 60 deploys in the
   rest — otherwise `insufficient`.
2. Σ `pnl_sol_net` of the low group < 0.
3. Still < 0 without its worst day, and without its worst base token.
4. Mean net % of the low group is ≥ 1.5 pp below the rest, and the 90 % bootstrap interval of that
   difference (5,000 resamples of deploy DAYS) lies below 0.
5. Σ of the low group < 0 in each half of the period (split at the median deploy time of all graded).
6. The share at `pnl_pct` ≤ −10 % is not lower in the low group than in the rest.

`met` → a proposal for a log-only stamp (`regime_would_skip`) on every deploy, graded forward on ≥ 30
stamped deploys; never an automatic gate. **Drop:** the sample is reached and check 2 fails → rejected
list. Other failure → `not_met`.

## Feasibility and expected sample
Feasible, thin. 498 bot closes on 62 close days since 09-26; 231 on 49 days since 10-10, when the first
10 known days can exist. A lower-tercile rule gives at most about 50–80 low deploys; how many days have
coverage is unknown (no autonomous deploy between 11-13 and 11-25, position cap often reached). Days, not
deploys, are the independent unit: ≈ 10–15 low days can show only a large effect. `insufficient` is the
likeliest verdict. The coverage count may be made first; it reveals no outcome.

## Confounds
A low count is also produced by a full book, by cooldowns and by config changes (SOL-quote rule 10-11,
`minTvl`, post-stop cooldown 11-08). The 28-day percentile absorbs slow drifts, not steps. Supply is
correlated with volatility and the hour. With few candidates the bot repeats the same pool.

## Not covered
What the freed SOL would have earned, a throttle on operator positions, market-wide volume as the
regime measure, and moving to another chain (which is what the trader does).

## Revert rule
None — nothing is built.

## Grading log

### 2026-12-25 — **registered**
No funnel line, archive row or outcome was read for this file.
