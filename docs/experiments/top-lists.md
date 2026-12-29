---
id: top-lists
config_key: topPerformersWindows
status: registered (operator instruction; forward records only)
mode: live with the code default (1h, 2h, 24h)
registered_at: 2026-12-29
enforce_built: true
---

# The 1h and 2h Top Performers lists as a source of candidates

## Claim
Operator instruction of 2026-12-29: the bot also reads the 1h and 2h "Top Performers" lists the operator
browses, with today's token-age and pool-size limits.

## Evidence before the start
None in favour of these entries, and little is expected from them:

- The normal search already asks for all pools inside the same limits at the 1h window, if they earn at least
  0.30 % of their liquidity in fees per hour. So a pool the 1h list ALONE supplies is one that earns LESS than that.
  In the first live comparisons (2026-12-29 04:54Z and 05:09Z) those were SOLC-SOL and TWO-SOL, 0.1-0.2 % per hour,
  both refused on tx/min; the admitted pool was the same with and without the lists.
- Tokens under 2 h, the ones the operator noticed on the site, stay excluded (`minTokenAgeHours`). Past operator
  entries of that age lost money (24 closes since 2026-11-01, net ◎−10.4, 90 % interval −18.4 … −4.0), and the
  paper lane on young tokens of the 2h list was dropped ([fresh-top-lane](fresh-top-lane.md)).

## Capture
Position and perf record: `top_lists` (which lists named the pool within 30 minutes before the deploy) and
`top_lists_only` (true = no other feed had it, the 24h list included). Absent on every other entry.

## Review rule
Written before any data. Report to the operator at 20 bot closes with `top_lists_only`, or 21 days after the first
recorded close, whichever comes first. "Keep" needs both:

1. Σ `pnl_sol_net` > 0
2. Σ `pnl_sol_net` > 0 without the best one

Otherwise: a proposal to set `topPerformersWindows` to `["24h"]`. The operator decides; nothing is switched
automatically. Entries other feeds had as well are listed as context, not counted.

## Known limits
A handful of entries is likely; at 21 days the count may be far under 20 and then shows nothing either way.

## Grading log
- 2026-12-29: registered, no records yet (0 / 20).
