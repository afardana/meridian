### A. by population (closes 2026-09-26 → 2026-12-06, no rebalance legs, held ≥ 10 min)

| group | n | median hold h | median cap ◎ | Σ fees ◎ | Σ price/IL ◎ | price loss ÷ fees | Σ gross ◎ | Σ net ◎ | median fees % cap | fees %/day (Σfees ÷ Σcap·days) | median fees %/day | exit bin below entry bin (n) |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| bot SOL ladder | 391 | 2.0 | 0.40 | +9.08 | -7.28 | 80% | +1.79 | +1.00 | 2.6% | 9.6% | 22.9% | 46% (388) |
| bot two-sided (straddled) | 47 | 4.0 | 0.45 | +2.68 | -1.17 | 44% | +1.51 | +1.12 | 6.4% | 30.9% | 52.8% | 26% (47) |
| operator one-sided | 125 | 1.4 | 1.00 | +10.61 | -16.76 | 158% | -6.15 | -6.74 | 3.8% | 23.3% | 38.0% | 58% (125) |
| operator two-sided | 141 | 1.7 | 1.11 | +20.19 | -18.08 | 90% | +2.10 | +0.43 | 5.4% | 28.8% | 65.0% | 45% (141) |
| all | 704 | 2.0 | 0.45 | +42.56 | -43.30 | 102% | -0.74 | -4.18 | 3.3% | 19.4% | 30.8% | 47% (701) |

### B. by hold time (all owners)

| group | n | median hold h | median cap ◎ | Σ fees ◎ | Σ price/IL ◎ | price loss ÷ fees | Σ gross ◎ | Σ net ◎ | median fees % cap | fees %/day (Σfees ÷ Σcap·days) | median fees %/day | exit bin below entry bin (n) |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| < 1 h | 176 | 0.5 | 0.45 | +5.47 | -6.10 | 111% | -0.63 | -1.34 | 1.7% | 189.9% | 85.0% | 35% (175) |
| 1–6 h | 397 | 2.0 | 0.45 | +17.13 | -12.67 | 74% | +4.46 | +2.46 | 3.4% | 54.0% | 34.4% | 46% (395) |
| 6–24 h | 110 | 9.4 | 0.46 | +14.42 | -13.87 | 96% | +0.55 | -0.02 | 4.9% | 29.4% | 11.4% | 62% (110) |
| ≥ 24 h | 21 | 57.0 | 0.91 | +5.54 | -10.66 | 192% | -5.12 | -5.29 | 10.3% | 4.1% | 4.2% | 81% (21) |

### C. range width in % of price (bin_step, bins), all owners

| group | n | median hold h | median cap ◎ | Σ fees ◎ | Σ price/IL ◎ | price loss ÷ fees | Σ gross ◎ | Σ net ◎ | median fees % cap | fees %/day (Σfees ÷ Σcap·days) | median fees %/day | exit bin below entry bin (n) |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| < 60 % wide | 69 | 2.4 | 0.45 | +1.56 | -1.76 | 113% | -0.20 | -0.43 | 1.7% | 6.7% | 13.4% | 46% (69) |
| 60–90 % wide | 251 | 2.1 | 0.45 | +10.07 | -6.69 | 66% | +3.38 | +2.56 | 3.0% | 12.8% | 23.9% | 42% (251) |
| ≥ 90 % wide | 381 | 1.7 | 0.51 | +30.92 | -34.85 | 113% | -3.93 | -6.33 | 4.0% | 26.4% | 47.6% | 50% (381) |

### D. operator two-sided, held ≥ 6 h (closest to the described holds)

| group | n | median hold h | median cap ◎ | Σ fees ◎ | Σ price/IL ◎ | price loss ÷ fees | Σ gross ◎ | Σ net ◎ | median fees % cap | fees %/day (Σfees ÷ Σcap·days) | median fees %/day | exit bin below entry bin (n) |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| operator two-sided ≥ 6 h | 33 | 10.8 | 1.68 | +10.72 | -12.46 | 116% | -1.74 | -2.12 | 10.4% | 17.7% | 13.4% | 64% (33) |
| operator two-sided ≥ 6 h, discovery (≤ 11-08) | 12 | 10.9 | 1.16 | +1.97 | -5.31 | 270% | -3.35 | -3.53 | 9.9% | 7.1% | 10.2% | 75% (12) |
| operator two-sided ≥ 6 h, holdout (≥ 11-09) | 21 | 10.2 | 2.02 | +8.75 | -7.15 | 82% | +1.60 | +1.41 | 11.4% | 26.7% | 26.0% | 57% (21) |

bin_step counts: [(100, 533), (80, 96), (125, 43), (50, 11), (20, 7), (200, 4)]
width % median / p10 / p90: 93 60 101
positions with ticks for entry/exit bin: 701 of 704
