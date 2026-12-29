# Young-token stop: with and without the 15 s wait (replay, 2026-12-30)

Result: rule not met, the wait stays (6 young positions touched -10 %, 2-3 affected of the 10 required).

## Rule
Written 2026-12-30 before any result was seen.
Population: bot positions, base token < 12 h old at deploy (positions.data.token_age_hours_at_deploy), deployed since 2026-09-26, never held, with at least one own poller reading <= -10 % outside a profit grace.
A (live): readings <= -10 % without a break for 15 s, then 2 distinct valuations carrying the signal.
B (candidate): 2 distinct valuations <= -10 %, no 15 s wait (same as the plain stop loss).
C (reported only): the first reading <= -10 %.
Distinct = (pnl, bin) differs from the previous reading, or unchanged for 30 s. Fill = first reading >= 6 s after the fire (the median landing), else the fire's reading. Position that a variant never closes keeps its recorded result.
Recommend B only if: affected (A and B differ by > 0.0005 SOL) >= 10, sum(B-A) SOL > 0, > 0 without the largest single difference, better >= worse, and both halves of the period not negative. Otherwise keep the 15 s wait.
Amended after the first run (fill model only; decision rule unchanged): when no own reading exists >= 6 s after a fire, the fill is not known: worst case = the booked result, best case = the fire's reading. Added, exploratory and not decisive: the same comparison on bot positions of any token age.

## Output
```
closed bot positions 543 | touched -10 %: 72 | young 6
2026-10-02T13:05 www-SOL       0.40 booked -10.8 A -10.8 | B -12.3..-12.3 C -8.0..-8.0 | B-A -0.0059..-0.0059 C-A +0.0112..+0.0112
2026-10-04T01:00 SPEC-SOL      1.51 booked -10.6 A -10.6 | B -10.4..-10.4 C -13.8..-13.8 | B-A +0.0024..+0.0024 C-A -0.0498..-0.0498
2026-10-04T08:41 TERMINAL-SOL  0.15 booked -9.4 A -9.4 | B -9.3..-9.3 C -10.1..-10.1 | B-A +0.0002..+0.0002 C-A -0.0010..-0.0010
2026-10-07T04:50 AUTON-SOL     0.25 booked -10.4 A -10.4 | B -10.4..-10.4 C -10.4..-10.4 | B-A -0.0000..-0.0000 C-A -0.0000..-0.0000
2026-12-28T22:00 NIFE-SOL      1.01 booked -20.5 A -20.5 | B -20.5..-20.5 C -20.5..-20.5 | B-A +0.0000..+0.0000 C-A +0.0000..+0.0000
2026-12-29T14:15 QUANT-SOL     1.00 booked -18.7 A -18.7 | B -18.7..-12.3 C -10.6..-10.6 | B-A +0.0000..+0.0641 C-A +0.0813..+0.0813
YOUNG B-A worst affected 2 sum -0.0033 w/o largest +0.0026 better 1 worse 1 halves -0.0033 -0.0000
YOUNG B-A best affected 3 sum +0.0608 w/o largest -0.0033 better 2 worse 1 halves -0.0033 +0.0641
YOUNG C-A worst affected 4 sum +0.0416 w/o largest -0.0397 better 2 worse 2 halves -0.0397 +0.0813
YOUNG C-A best affected 4 sum +0.0416 w/o largest -0.0397 better 2 worse 2 halves -0.0397 +0.0813
ANY AGE B-A worst affected 27 sum -0.7787 w/o largest +0.2888 better 16 worse 11 halves +0.0277 -0.8064
ANY AGE B-A best affected 28 sum -0.7143 w/o largest +0.3532 better 17 worse 11 halves +0.0280 -0.7423
ANY AGE C-A worst affected 47 sum -1.4749 w/o largest -0.4074 better 24 worse 23 halves -0.0995 -1.3754
ANY AGE C-A best affected 47 sum -1.4749 w/o largest -0.4074 better 24 worse 23 halves -0.0995 -1.3754
B fires, A never: 9 [('e/acc-SO', 0.7, -11.2), ('swordcat', -16.6, -16.6), ('tOpenAI-', 1.6, 1.6), ('www-SOL', -12.3, -10.8), ('INVERSE-', 0.2, 0.3), ('Diamond-', -10.9, -25.8), ('ETCHY-SO', -100.0, 6.8), ('NIFE-SOL', -20.5, -20.5), ('QUANT-SO', -18.7, -18.7)]
```
The -100 % ETCHY-SOL reading in the any-age list is a valuation glitch the live bot would not have trusted; it is the largest single difference there.
