---
id: runup-entry
config_key: runupEntryMode
status: registered (operator instruction; forward records only)
mode: shadow (code default)
registered_at: 2026-12-28
enforce_built: true
---

# Run-up entry: 54 bins below / 5 above after a price rise

## Claim
Operator instruction of 2026-12-28: the rule that told the screener to skip a pool because its price
just rose is removed, and a deploy into such a pool gets bins on both sides of the price. In enforce
a new bot deploy into a pool whose price rose `runupEntryMinChangePct` (20 %) or more over the
screening window opens `runupEntryBinsBelow` (54) SOL bins under and `runupEntryBinsAbove` (5) token
bins above the active bin, spot. About 8 % of the deploy is bought as the token first. When the
purchase is refused the deploy is the usual SOL-only ladder.

## Evidence before the start
None in favour. Research of 2026-12-28 (rule registered before the outcomes; bin model, 1 SOL per
entry, up to 6 h on 5-minute candles, the live exit rules, no grace):

- 128 entries after a rise of 20 % or more in the hour before (61 bot deploys, 67 candidates the
  model had declined). No two-sided range beat the SOL-only ladder after costs.
- 54 / 5 was the least harmful pair: ◎1.19 against ◎1.55 for the ladder, −0.28 % of capital per entry
  (90 % CI −0.75 … +0.09); 4 results at −10 % or worse against 2.
- More bins above did worse. The price was down 5 % or more two hours later in 68 of the 128 cases.
- **Pools under $100k TVL:** the only evidence is 101 operator entries, and it is worse: −1.06 % of
  capital per entry (Σ −◎1.07, CI −2.02 … −0.17), the whole interval under zero. With the degen lane
  in enforce, run-up entries can land in such pools.

The operator saw these figures and chose 54 / 5.

## Capture
Position and perf record: `entry_shape: "runup_two_sided"`, `runup_entry` (price change, bins, share,
tokens and SOL of the purchase, its landed impact and the order's, entry cost, or `fallback` = why the deploy stayed
SOL-only); in shadow `runup_entry_shadow` (what enforce would have opened, before any quote).

A purchase under ◎0.05 is not made. At 54 / 5 that is every deploy under about ◎0.62 (bin step 100),
including the lower-conviction size, so those stay SOL-only. So does a deploy whose shape the model named
itself (curve, bidask).

Since 2026-12-29 (`runupEntryRangeMode`, default llm) the model may name the two sides per deploy: also
recorded are `range_source` (llm | settings; absent = mode fixed), `range_asked`, `range_clamped`,
`range_unusable` and `range_reduced_from` (bins above before the impact cap forced fewer).

## Review rule
Written before any data. Report to the operator at 20 closed two-sided run-up entries, or 21 days
after the first one, whichever comes first. The report lists per entry the recorded net result and
the modelled SOL-only ladder, the count at −10 % or worse, and the summed entry cost.

"Keep" needs both:

1. Σ `pnl_sol_net` of the entries > 0
2. their mean net result per entry is not more than 0.75 % of capital under the modelled ladder's (the
   lower bound of the research's interval)

Otherwise: a proposal to switch `runupEntryMode` to shadow. The operator decides; nothing is switched
automatically. Entries under $100k TVL are listed separately. SOL-only fallbacks and shadow records
are context, not counted.

**Split added 2026-12-29, before any model-chosen entry existed.** The report also lists the entries by who
named the range (llm / settings / fixed) and by bins above (1-4, 5-9, 10-20): count, net, count at −10 % or
worse, entry cost (`by_range`, `by_bins_above` in the grader). The two conditions are applied to all entries
together, as registered, and shown per range source as well. If the llm entries alone fail them and the
others do not, the proposal is `runupEntryRangeMode: "fixed"`, not switching the entry off. At 20 entries the
groups will be small: a difference between them is an indication, not a result.

## Counterfactual
The SOL-only ladder on the same entry is **modelled, not observed**: the bin model of the research
(`docs/research/data/2026-12-28-entry-range/`, local: `sim.mjs`, `main.mjs`) over the position's own
`price_ticks`, with the ladder width the call asked for. Two differences to state in the report:
the model's fees are calibrated, not measured; and the model did not apply the unfilled-ladder cap to
two-sided ranges, the bot does (more than 25 bins above the top with PnL under 1 %).

## Bins above on past entries (exploratory, 2026-12-29)
Same model, entries, costs and exit rules as the research above, 6 h paths, 54 bins below (49 for 20 above),
entries after a rise of 20 % or more. Net ◎ per 1 SOL each, difference to the SOL-only 54-bin ladder in brackets.

| bins above | 0 | 1 | 3 | 5 | 10 | 15 | 20 |
|---|---|---|---|---|---|---|---|
| bot and declined, all ages (117) | +1.00 | +0.63 (−0.37) | +1.02 (+0.02) | +0.96 (−0.04) | +0.47 (−0.53) | +0.47 (−0.54) | +0.05 (−0.95) |
| operator, all ages (106) | −0.68 | −0.78 (−0.09) | −1.04 (−0.35) | −1.55 (−0.87) | −1.56 (−0.88) | −2.27 (−1.59) | −2.47 (−1.78) |
| both, token under 24 h (79) | −1.04 | −1.25 (−0.21) | −1.19 (−0.14) | −1.57 (−0.53) | −1.30 (−0.26) | −1.79 (−0.75) | −2.08 (−1.04) |
| both, token under 2 h (9) | −0.30 | −0.31 | −0.31 | −0.30 | −0.31 | −0.62 | −0.66 |

For tokens of 6–24 h alone the differences are small and of both signs (18 and 29 entries): one cell of many
(15 above, bot, +◎0.38, interval 0.03 … 0.84) is above zero and is not confirmed by the operator entries
(+◎0.02). With fee income halved, 1 to 15 bins above are worse than the ladder in every group of 15 or more.

## Grading log
- 2026-12-28: registered, no records yet (0 / 20).
