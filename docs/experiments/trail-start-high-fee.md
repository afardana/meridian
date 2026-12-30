---
id: trail-start-high-fee
config_key: trailStartShadowMode
status: registered (forward records only)
mode: shadow (capture from the ship date); no enforce exists
registered_at: 2026-12-30
enforce_built: false
---

# A higher trailing start in pools with a base fee of 5 % or more

## Claim
The trailing take-profit starts at a confirmed peak of 2.2 % and closes 1.0 point under the peak, in every pool. In
pools with a base fee ≥ 5 %, starting at 4 % with the same drop would leave more SOL after costs.

## What was known at registration (2026-12-30)
Closes from 5 October to 30 December 2026 (data local):
- Trailing closes in ≥ 5 % pools: 18. Median +2.0 % before and −0.1 % after costs; 44 % at or under zero net; all
  together still +◎0.23. At or under zero net in 2 – < 5 % pools: 12 %; under 2 %: 14 %.
- These pools lag the market in a fall. The gain is valued at the pool price, the tokens are sold at the market:
  median gap 4.6 % of the tokens sold (1.7 / 0.9 / 0.4 % in the lower tiers).
- A grid of trailing settings over ALL pools on 2026-12-30 found nothing better than 2.2 / 1.0. It was not split by
  pool fee.
- Seen before registering: how many of the 18 had a peak under 3 / 4 / 5 % (5 / 9 / 10). No result of any variant in
  ≥ 5 % pools was computed.

## Variants
Start 3, 4 or 5 %, same confirmed peak, same drop. **Primary: 4 %.** Costs take about 2.1 points of capital in these
pools. A start of 4 % closes at 3 % or more, the lowest whole start that leaves a margin over that; 3 % closes from
2 %, still under the cost; 5 % waits longer than the reason requires. 3 and 5 % are sensitivities and decide nothing.

## Capture
`trail-start-shadow.js`, at every live trailing close, all fee tiers, both owners; changes nothing. Perf-record field
`trail_start_shadow` (CLAUDE.md has the fields). `held_starts` lists the starts the peak had not reached: those would
have held on.

Where the live rule did not close, there is nothing to compare. The variant needs the same fall from the same peak, so
it never closes first; if another rule, or a hand, closed the position, it ends there for both (Δ = 0). The same holds
for a trailing close whose peak had reached the start.

## Comparison
`scripts/experiments/trail_start_sim.js`; its header is the registered model. In short: the bins the position held at
the live close are valued at the pool's bins of the next 6 h (`post_close_ticks`). On every reading: the stop in force
at the close (−22.5 %, or a tighter one that was live), the variant's trailing, take-profit, ≥ 5 bins over the range at
≥ 1 % or > 25 bins over it, 60 min under the range, else the value after 6 h. Fees while held longer: half of the
position's own rate per minute in range.

Net = capital × PnL % − exit swap; the exit swap costs the tier's median gap on the tokens sold, for the variant and
for the live close alike. Δ = net of the variant − net of the live close.

## Pass rule
Written 2026-12-30, before any capture. Bot and operator positions, pools with a base fee ≥ 5 %, start 4 %. A case is
a trailing close the variant would have held on, with a complete path. Lower tiers and unknown fees are reported only.

Sample: 15 graded cases. Then all of:
1. Σ Δ > 0.
2. Σ Δ > 0 without the best case, and without the best pool.
3. Σ Δ > 0 in both time halves.
4. Tail: at most 20 % of the cases end at −10 % net or lower, and the worst case costs at most half of all gains.
5. Σ Δ > 0 with no fees earned while held longer.
6. At most 20 % of the finished cases are ungraded (no path, no bins).

Drop at the sample when Σ Δ ≤ 0. Fewer than 15 by 2027-06-30 (26 weeks) → closed insufficient, never met. The count is
reported on 2027-03-31 whatever it is. `met` leads to a proposal to the operator, never to a change: no enforce path
exists and none is built before their decision.

## How long it takes
18 trailing closes in 12 weeks, 9 of them under a 4 % peak: 0.75 cases a week, so 15 cases in about 20 weeks (mid-May
2027). December alone ran faster (8 in 30 days), which would be about 8 weeks. The date is a guess in either case; the
operator's choice of pools drives it (16 of the 18 were operator positions). Fifteen cases show a large effect only: a
difference of a point or less per position stays invisible.

## Known limits
- About one reading a minute after the close: a short peak or dip between readings is missed, and a stop can be
  passed by more than live. The bot confirms on two readings within seconds; here one reading decides.
- The path includes the bot's own sale after the close. In a thin pool it starts a little lower than it would have.
- A re-centre at the top of the range counts as a cash close. What the freed SOL earned meanwhile is not counted.
- The base fee is the pool's tier; the dynamic part is not in it.
- The exit cost is one figure per tier, from closes that fell from a peak; at a stop it was about the same (4.2 %).

## Grading log
None yet.
