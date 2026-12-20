## Simulator validation (baseline = live parameters of each date)
Reproduced = modelled family: sim fires the same family within 3 min of the recorded close (or the same family is signalling at the close — management-cycle phase unknown); non-modelled family: sim fires nothing earlier than 3 min before the close. Held-at-close positions: sim fires nothing before HOLD was set.

| family | owner | n | reproduced | % | of which pending-at-close | median |Δt| s (fired) | median / p90 |Δ pnl| pp vs record |
|---|---|---|---|---|---|---|---|
| trailing_tp | bot | 159 | 129 | 81 | 16 | 9 | 0.00 / 0.85 |
| held stretch (pre-HOLD) | operator | 90 | 88 | 98 | 0 | None | - / - |
| harvest | bot | 88 | 76 | 86 | 19 | 12 | 0.00 / 0.06 |
| trailing_tp | operator | 75 | 62 | 83 | 8 | 10 | 0.00 / 0.57 |
| oor_above_unfilled | bot | 70 | 69 | 99 | 12 | 9 | 0.00 / 0.01 |
| manual | operator | 59 | 59 | 100 | 0 | None | - / - |
| stop_loss | bot | 34 | 33 | 97 | 5 | 15 | 0.01 / 0.69 |
| low_yield | bot | 29 | 29 | 100 | 0 | None | - / - |
| manual | bot | 29 | 27 | 93 | 1 | None | - / - |
| harvest | operator | 18 | 17 | 94 | 1 | 16 | 0.02 / 0.33 |
| rug | bot | 11 | 11 | 100 | 0 | None | - / - |
| rug | operator | 10 | 10 | 100 | 0 | None | - / - |
| stop_loss | operator | 10 | 9 | 90 | 2 | 10 | 0.00 / 0.61 |
| external | operator | 9 | 9 | 100 | 0 | None | - / - |
| tvl_floor | operator | 7 | 7 | 100 | 0 | None | - / - |
| oor_above_unfilled | operator | 6 | 2 | 33 | 1 | 18 | 0.00 / 0.00 |
| held stretch (pre-HOLD) | bot | 6 | 5 | 83 | 0 | None | - / - |
| young_stop | bot | 5 | 5 | 100 | 1 | 29 | 0.00 / 1.34 |
| crash | operator | 4 | 4 | 100 | 0 | 29 | 1.97 / 1.97 |
| take_profit | bot | 3 | 3 | 100 | 0 | 12 | 0.15 / 0.31 |
| low_yield | operator | 3 | 3 | 100 | 0 | None | - / - |
| phantom_stop | bot | 2 | 1 | 50 | 0 | None | - / - |
| take_profit | operator | 2 | 1 | 50 | 0 | 26 | 0.35 / 0.35 |
| oor_below | bot | 1 | 0 | 0 | 0 | None | - / - |
| oor_above | bot | 1 | 1 | 100 | 0 | 17 | 0.02 / 0.02 |

| era | owner | n | reproduced | % |
|---|---|---|---|---|
| 09-26…10-04 (market-price valuation, no 30 s reconfirm) | bot | 163 | 127 | 78 |
| 09-26…10-04 (market-price valuation, no 30 s reconfirm) | operator | 45 | 30 | 67 |
| 10-05…11-08 | bot | 224 | 215 | 96 |
| 10-05…11-08 | operator | 114 | 108 | 95 |
| holdout 11-09…12-06 | bot | 51 | 47 | 92 |
| holdout 11-09…12-06 | operator | 134 | 133 | 99 |

## Held positions — the stretch before HOLD was set (not in the primary tables; Δ compares an exit before the hold with the held outcome, so it mixes in the operator's hold decision)
| variant | period | n units | n aff | Σ Δ ◎ | better / worse |
|---|---|---|---|---|---|
| SL_-8 | discovery | 17 | 3 | +0.593 | 3 / 0 |
| SL_-8 | holdout | 71 | 3 | +1.340 | 2 / 1 |
| SL_-10 | discovery | 17 | 1 | +0.274 | 1 / 0 |
| SL_-10 | holdout | 71 | 2 | +1.237 | 1 / 1 |
| SL_-12 | discovery | 17 | 1 | +0.270 | 1 / 0 |
| SL_-12 | holdout | 71 | 2 | +1.114 | 1 / 1 |
| GA_0 | discovery | 17 | 4 | +0.829 | 2 / 2 |
| GA_0 | holdout | 71 | 8 | -0.408 | 5 / 3 |
| GA_15 | discovery | 17 | 3 | -0.231 | 1 / 2 |
| GA_15 | holdout | 71 | 4 | +0.510 | 3 / 1 |
| GA_30 | discovery | 17 | 2 | +0.334 | 1 / 1 |
| GA_30 | holdout | 71 | 1 | -0.150 | 0 / 1 |
| GS_0 | discovery | 17 | 1 | +0.326 | 1 / 0 |
