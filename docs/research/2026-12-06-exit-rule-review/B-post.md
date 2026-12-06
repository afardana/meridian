## Post-close direction (mcap change vs exit mcap; non-held population; `pct` from the record's post_close probes)

| family | owner | period | n | n probed m60 | median m30 / m60 / m180 % | share m60 > +5 % | share m60 < −5 % | exit_quality counts |
|---|---|---|---|---|---|---|---|---|
| stop_loss | bot | discovery | 32 | 32 | 0.3 / 0.3 / 4 | 34% | 31% | {'flat': 7, 'good_exit': 7, 'early_exit': 8, 'marginal': 10} |
| stop_loss | bot | holdout | 2 | 2 | 9.8 / 15.9 / 58 | 100% | 0% | {'marginal': 1, 'early_exit': 1} |
| stop_loss | operator | discovery | 8 | 8 | 7.7 / 7.3 / 11.6 | 50% | 25% | {'marginal': 2, 'good_exit': 2, 'early_exit': 3, 'flat': 1} |
| stop_loss | operator | holdout | 2 | 2 | -15.1 / 5.1 / 17.5 | 50% | 50% | {'marginal': 1, 'good_exit': 1} |
| young_stop | bot | discovery | 5 | 5 | 3.3 / -10.8 / -0.9 | 40% | 60% | {'good_exit': 3, 'early_exit': 2} |
| trailing_tp | bot | discovery | 141 | 141 | -0.9 / -2.7 / -5.2 | 26% | 43% | {'marginal': 41, 'good_exit': 45, 'early_exit': 27, 'flat': 28} |
| trailing_tp | bot | holdout | 18 | 18 | -3.4 / -4.4 / -4.6 | 22% | 44% | {'good_exit': 6, 'marginal': 6, 'early_exit': 3, 'flat': 3} |
| trailing_tp | operator | discovery | 59 | 59 | -4.8 / -9.6 / -15.8 | 15% | 66% | {'good_exit': 32, 'flat': 7, 'marginal': 13, 'early_exit': 7} |
| trailing_tp | operator | holdout | 16 | 16 | -1.4 / -6.3 / -2.4 | 25% | 69% | {'good_exit': 8, 'marginal': 3, 'early_exit': 3, None: 2} |
| take_profit | bot | discovery | 3 | 3 | -9 / -16.8 / -17.8 | 0% | 100% | {'good_exit': 3} |
| take_profit | operator | discovery | 2 | 2 | 79.2 / 86 / 180.4 | 50% | 50% | {'early_exit': 1, 'marginal': 1} |
| harvest | bot | discovery | 79 | 79 | 1.2 / -2 / -6.7 | 37% | 42% | {'marginal': 18, 'good_exit': 27, 'flat': 11, 'early_exit': 23} |
| harvest | bot | holdout | 9 | 9 | -1.9 / -6.5 / -4.8 | 22% | 56% | {'early_exit': 2, 'flat': 1, 'good_exit': 3, 'marginal': 3} |
| harvest | operator | discovery | 12 | 12 | -2.1 / -4.7 / -17.3 | 25% | 50% | {'marginal': 4, 'flat': 1, 'good_exit': 5, 'early_exit': 2} |
| harvest | operator | holdout | 6 | 6 | -8.3 / -15.5 / -18.3 | 0% | 83% | {'good_exit': 5, 'flat': 1} |
| oor_above_unfilled | bot | discovery | 61 | 61 | -0.8 / -3.6 / -4.3 | 31% | 49% | {'good_exit': 22, 'flat': 7, 'early_exit': 17, 'marginal': 15} |
| oor_above_unfilled | bot | holdout | 9 | 9 | -4.1 / -7.7 / -13.7 | 0% | 67% | {'marginal': 3, 'good_exit': 3, 'flat': 3} |
| oor_above_unfilled | operator | discovery | 5 | 5 | -7.4 / -5.6 / -24.9 | 20% | 60% | {'good_exit': 2, 'early_exit': 1, 'marginal': 1, 'flat': 1} |
| oor_above_unfilled | operator | holdout | 1 | 1 | 25.7 / 135.6 / 66.6 | 100% | 0% | {'early_exit': 1} |
| oor_above | bot | discovery | 1 | 1 | -4.4 / -13.7 / -47.3 | 0% | 100% | {'good_exit': 1} |
| oor_below | bot | discovery | 1 | 1 | -2.7 / -8 / 2.7 | 0% | 100% | {'good_exit': 1} |
| low_yield | bot | discovery | 24 | 24 | -1 / 0.7 / -1.6 | 25% | 17% | {'flat': 9, 'good_exit': 4, 'marginal': 9, 'early_exit': 2} |
| low_yield | bot | holdout | 5 | 5 | -0.4 / -3.8 / -16.2 | 20% | 40% | {'flat': 1, 'marginal': 3, 'early_exit': 1} |
| low_yield | operator | discovery | 1 | 1 | -1.7 / 2.4 / -1 | 0% | 0% | {'flat': 1} |
| low_yield | operator | holdout | 2 | 2 | 0.5 / 19.5 / 4.3 | 50% | 0% | {'flat': 1, 'early_exit': 1} |
| rug | bot | discovery | 9 | 9 | 2.7 / -0.9 / -1.7 | 44% | 22% | {'early_exit': 4, 'marginal': 1, 'flat': 2, 'good_exit': 2} |
| rug | bot | holdout | 2 | 2 | 8.3 / 11.8 / 15.9 | 50% | 0% | {'flat': 1, 'early_exit': 1} |
| rug | operator | discovery | 6 | 6 | 6 / 15.1 / 13.2 | 67% | 17% | {'early_exit': 3, 'good_exit': 1, 'flat': 1, 'marginal': 1} |
| rug | operator | holdout | 4 | 4 | 14.8 / 5.2 / 20.5 | 50% | 0% | {'marginal': 2, 'early_exit': 1, 'flat': 1} |
| crash | operator | discovery | 4 | 4 | 10.7 / 11.8 / 43.7 | 50% | 25% | {'good_exit': 1, 'marginal': 1, 'early_exit': 2} |
