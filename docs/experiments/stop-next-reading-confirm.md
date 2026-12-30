---
id: stop-next-reading-confirm
config_key: stopConfirmShadowMode
status: registered (forward records only)
mode: shadow (capture from the ship date); no enforce exists
registered_at: 2026-12-30
enforce_built: false
---

# Stop confirmed on the very next reading

## Claim
A stop-class close (stop loss, young-token stop, first-entry probation, grace backstop) waits for a second
DISTINCT valuation, or for the same one standing `valuationReconfirmSec` (30 s). Confirming on the next 5 s
poller reading instead, changed or not, when it is still at or under the level and the active-bin move explains
the drop, would close better in pools with a base fee of 2 % or more, and better than simply setting the stop
1.5 pp tighter.

## What was known at registration (2026-12-30)
An offline study of closes from 5 October to 30 December 2026 (data local):
- Waiting for the confirmation cost 0.93 pp on average at stops in pools ≥ 2 % (41 stop-loss closes) and 0.12 pp
  under 2 % (22); 0 at the median, a few cases carry it (10.4 pp and 4.6 pp).
- Next reading: +◎0.33 over 22 stop cases, both halves positive, no wrong close seen; about 3 of its 21 pp are
  an artefact of the simulation. The first reading alone: −◎0.34, through one false reading of −57 pp.
- False readings stand for 10–75 s at an unchanged bin, hence the bin check.
- A stop judged on the market price was no better than a stop 1–1.5 pp tighter. Hence control B.
Nothing captured by this experiment existed when the rule below was written.

## Capture
`stop-confirm-shadow.js`, on every non-held position, all fee tiers, both owners; changes nothing. Perf record
(and position) field `stop_confirm_shadow`, absent when nothing happened:
- `base_fee_pct`; `a_first`, `b_first` = { at, pnl_pct, level_pct, family, capital_sol }: the first time each
  alternative would have closed the position; `episodes`, `counts`; `open`; `recent` (last 6 episodes).
- Episode: `family`, `level_pct`, `capital_sol`, `bin_step`, `first` (time, PnL, bin, trusted by the live guards,
  drop explained by the bins, market-valued PnL), `above` (last reading above the level), `a` (confirmed or why
  not, time, PnL), `b`, `live` (outcome confirmed | recovered | other_rule | other, time, PnL, market-valued PnL),
  `low_pnl_pct`, and after a recovery `after` (`m10`, `m30`, `m60`: PnL that many minutes later while open).
- **A** = the poller reading right after the first registered breach: trusted, at or under the level, and its drop
  from the last reading above the level explained by the bin move within 5 pp (`crossingIsPlausible`). One look
  only; when it does not confirm, A is the live rule. No reading above the level known (restart) → not confirmed.
- **B** = every live stop level 1.5 pp tighter with the live confirmation, evaluated on every reading, also when
  the live level is never reached.

## Pass rule
Written 2026-12-30, before any capture. Graded by `grade.js` (`stop_next_reading`).

Population: bot and operator positions, one figure per position, in pools with a base fee ≥ 2 %. Lower tiers and
unknown fees are reported only. Left out and counted: positions ever on HOLD, a capital change after the first
breach, a close deferred by the position agent.

Δ_X = (PnL where X first confirmed − reference) / 100 × capital; 0 when X never confirmed. Reference = the PnL at
which the live stop confirmed, when that closed the position; else the booked `pnl_pct` + H, with H = the median
gap from a live stop's confirmation to its booked PnL (not under 0; 0.3 pp with fewer than 5 such closes).

Sample: 25 graded positions with a registered stop-class breach. Then all of:
1. Σ Δ_A > 0.
2. Σ Δ_A > 0 without its largest position.
3. Σ Δ_A > 0 in both time halves.
4. False alarms (A would have closed, the live stop did not): their Σ Δ_A ≥ −0.5 × the gain on real stops.
5. A beats the tighter stop: Σ (Δ_A − Δ_B) > 0, also without the position that contributes most.

Drop at the sample when check 1 or 5 fails. Fewer than 25 by 2027-03-30 (90 days) → closed insufficient, never
met. The count is reported on 2027-02-28 whatever it is. `met` leads to a proposal to the operator, never to a
change: no enforce path exists and none is built before their decision.

## Known limits
- The exit swap and the landing are taken as equal for A, B and the live rule.
- The final result of a false alarm includes everything that happened to the position afterwards; the PnL at
  +10 / +30 / +60 min is there to judge the single case.
- Positions that never go near a stop carry no record; they add 0 to every sum.

## Corrections
- 2026-12-30, before any forward record was graded: "the PnL at which the live stop confirmed, when that closed the
  position" is read from the LATEST confirmed episode of a record booked under a stop reason, not only from its
  last episode. A confirmed stop whose close failed can leave a newer, unfinished breach behind it; that real stop
  counted as a false alarm. The rule itself is unchanged.

## Grading log
None yet.
