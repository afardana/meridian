---
id: degen-lane
config_key: degenLaneMode
status: registered (operator instruction; forward records only)
mode: enforce in production since 2026-12-27 22:48 WIB (operator); code default shadow
registered_at: 2026-12-27
enforce_built: true
---

# Degen lane: entries into pools with TVL $15k–$100k

## Claim
Operator instruction of 2026-12-27: a second entry path for thinner pools, beside the normal
$100k one, with a shorter profit grace. In enforce the bot may deploy into pools with TVL in
[`degenMinTvlUsd` 15,000, `minTvl` 100,000), after the normal candidates and with every other gate
unchanged, at the normal size capped at `degenMaxPoolSharePct` (2 %) of the pool's TVL. Every
position whose pool TVL at entry was in the band, the operator's own included, carries
`tvl_lane: "degen"` and has `degenGraceMinutes` instead of the 60-minute grace.

Extended the same evening (operator instruction): a position the operator opened is degen at any
known entry TVL under `minTvl`; the $15,000 minimum bounds only what the bot may enter. The review
rule below is unchanged: it counts the bot's degen closes only.

## Evidence before the start
Against the band: 280 closes to 2026-07-27, entry TVL $30–60k: mean -0.83 %, 8.9 % at -10 % or
worse; $60–100k: mean -2.13 %, 14.8 %, the worst band of all; $100k and more: no close at -10 %.
The lane is the operator's decision, not a tested result.

## Grace length
Study of 2026-12-27 on 291 operator grace windows since 2026-10-05 (rule registered before the
outcomes were computed); there are zero bot closes in the band. The data could not prove any value
under 60 minutes better than 60. The registered default rule (best average rank) picked 5, which is
the code default. Closes at -10 % or worse fell from 29 at 60 min to 17 at 5 min; the Σ gain rests
on three positions; SOL-only entries were worse with a short grace.

## Review rule
Written before any data. Report to the operator at 20 bot closes stamped degen or 21 days after the
lane went live (first bot degen deploy), whichever comes first. "Keep" needs all of:

1. Σ `pnl_sol_net` of the bot's degen closes > 0
2. the same sum > 0 without the best record
3. their share at -10 % or worse is not above 2× the bot's normal-lane share over the same window

Otherwise: a proposal to switch `degenLaneMode` back to shadow. The operator decides; nothing is
switched automatically. With no normal-lane close in the window check 3 has no answer and the
report says so. Operator positions, scouts, rebalance legs and lanes derived from `entry_tvl` are
shown in the lanes block and not counted here.

The schedule's count and the review use the same records: stamped degen, `owner` bot (a bot deploy
recovered through adoption included), a finite `entry_tvl`, no scouts, no rebalance legs. The
`entry_tvl` condition (added 2026-12-27, before any record) leaves out the child of a `/rebalance`: a
row with owner bot that only inherited its parent's stamp, possibly from an operator position.

## Before enforce
- Rolling back (`degenLaneMode` shadow or off) is safe for running positions: a degen grace that has
  ended is latched and does not reopen.
- Lowering `minTvl` to 15000 is not this lane: the lane goes inert, and such pools get full size and
  the 60-minute grace.
- The 60-minute grace also covered inflated readings after a top-up Meteora has not indexed yet. With
  5 minutes, take-profit, trailing and the stop can act on one from minute 5 on an operator position
  in the band. HOLD, or no top-up in the first minutes, avoids it; the reading guard for non-held
  positions is only a shadow.
- Enforce can be set through `update_config` (chat, settings menu, dashboard), unlike the
  operator-only enforce switches: the operator decided that settings access from chat is not limited.

## Grading log
- 2026-12-27: registered, no records yet (0 / 20).
- 2026-12-27 22:48 WIB: `degenLaneMode` set to enforce in production by the operator. Operator
  positions under $15,000 entry TVL are tagged degen from this change on; in the lanes block,
  unstamped operator records under $15,000 now derive to degen instead of "unknown". Still 0 / 20.
- 2026-12-28 09:30 WIB (weekly re-evaluation, 1,994-record export): 4 / 20 bot degen closes (all Hedwig-SOL, all trailing take-profit), Σ `pnl_sol_net` +◎0.088, +◎0.039
  without the best, none at −10 % or worse. No bot normal-lane close since the lane went live, so check 3 has no answer yet. Not due.
