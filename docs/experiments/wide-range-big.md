---
id: wide-range-big
config_key: wideRangeForBigMode
status: registered (operator instruction; forward records only)
mode: off (code default)
registered_at: 2027-01-01
enforce_built: true
---

# Wide range (bottom 60 to 70 % under the price) for bigger deploys

## Claim
Operator instruction: "please steer the LLM model to open wide range (-70% up to -60%) instead for bigger
positions." A new deploy of `wideRangeForBigMinSol` (◎3) or more opens a SOL-only ladder whose bottom lies 60 to
70 % under the price; the screener picks the width inside that band. It takes the place of the run-up entry too.

## Evidence before the start
None in favour of it at full size:

- [wide-range-loose-stop](wide-range-loose-stop.md) (336 positions, not met). Its width-alone variant, W_S15, at 0.3 of
  the size: +◎0.161 against the same SOL per bin (90 % CI −0.08 … +0.40), and −◎0.139 in all with the later fees
  halved. Most of its "wide" ranges ended at −55 %, not −60 to −70 %.
- August 2026, 117 closes: 86 % never passed bin 69.
- Arithmetic (bin step 100, even ladder, no fees), price fall at which a loss is reached:

| bins below | bottom | −15 % | −22.5 % | loss at the bottom |
|---|---|---|---|---|
| 57 | −43 % | −36 % | −43 % | −24 % |
| 93 | −60 % | −44 % | −52 % | −35 % |
| 121 | −70 % | −49 % | −57 % | −42 % |

So with the stop loss unchanged, the stop fires before the price reaches the bottom: the lowest part of the range is
never used, and each bin near the price holds about half the SOL of a 57-bin ladder, so about half the fees per SOL.

## Capture
Position and perf record: `wide_for_big: true`, `range_drop_pct` (the bottom as opened), `wide_bins` { asked, used, why }
when the width was changed, `wide_short_of_band: true` when missing bin arrays kept the bottom above −60 %.
`runup_entry.fallback` names this rule when it replaced a two-sided entry. Absent on every other record.

## Review rule
Written before any data. Report to the operator at 15 closes with `wide_for_big`, or 30 days after the first one,
whichever comes first. Report only: there is no pass mark and nothing is switched automatically. Side by side with
the bot's other closes opened since the first wide deploy:

1. number, Σ `pnl_sol_net`, the same without the best one, mean net % of capital, count at −10 % or worse
2. net per SOL-hour of capital (bigger positions tie up more)
3. closes whose price left the range at the bottom, and closes by the stop loss; how many passed bin 69 (by hand, from
   `price_ticks`)
4. harvests: re-centred or cashed out
5. entries short of the band, and entries that replaced a run-up entry, listed

## Known limits
Size and width change together and there is no control: a wide deploy is by definition a bigger one, in a pool where a
big size was allowed. A difference between the groups is not evidence about width. The SOL-only ladder at the usual
width on the same entries would have to be modelled by hand with the bin model of `scripts/replay/wide_range_replay.js`.

## Grading log
- 2027-01-01: registered, no records yet (0 / 15).
