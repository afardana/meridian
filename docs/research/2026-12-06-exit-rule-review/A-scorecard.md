# A — How well does each existing exit rule do its job? (descriptive scorecard)

Data: frozen export of 2026-12-06 (`DATA.md`). Scripts: `exitreview/a/` (`build.py` → per-close rows, `analyze.py` → `out/A-tables.md`, `feeadj.py`). Long tables: `out/A-tables.md`.

## Population and definitions
- 758 closes 2026-09-26 … 12-06 (no rebalance legs in the period): **bot 451**, operator 307. Discovery (≤ 11-08) 566, holdout (≥ 11-09) 192. Net = `pnl_sol_net`.
- **Held** (operator): from 10-11 `was_held` (88 held / 97 never held). Before 10-11 only holds still on at the close or stamped `hold_downside_shadow` are visible (13); a hold released before the close leaves no trace, so 109 pre-10-11 operator closes are a separate group "op-pre1011-noevid" (unknown, not "never held"). 8 bot positions were held by the operator; they stay in "bot".
- Ticks: crossings and path maxima use a robustified series — a move larger than the active-bin move explains (+5 pp) is held back unless it stands 15 min (912 readings, 98 positions), then a level must hold on two consecutive distinct readings. The six known doubled-basis positions were rescaled by record/last-tick (×1.65–2.04); 21 others (mostly pre-10-03 diluted straddle/re-range bases, ratio 1.5–3.5, plus the two phantom stops) are excluded from tick metrics. Last tick vs booked pnl agrees within ±0.6 pp for 90 % of the rest.
- "Was it a bottom": `post_close` mcap probes (USD, 744–747 closes) and, where another position kept the pool watched, the pool's own bin path (SOL basis; covers 286 closes at +60 min). For "would it have been worth": below-range exits scale one-for-one with price; in/above-range exits use a uniform-spot passive bin model (fit on own ticks, 848 pairs 60 min apart: median |error| 0.99 pp, bot 0.71 / operator 1.65; actual runs **+0.69 pp/h above the model** = fees + shape). All later-than-close values are **estimates**. Baseline drift matters: across ALL bot closes the pool mcap is up at +180 min in only 42 % (median −4.4 %), operator 31–41 % (median −9 … −14 %) — a family is "early" or "a bottom" only relative to that.

## 1. Scorecard (study period; full table incl. last 30 days and halves in A-tables §1)

| group | family | n | Σ net ◎ | median % | ≤ −10 % | med min | med cap | Σ disc / hold |
|---|---|---|---|---|---|---|---|---|
| bot | trailing_tp | 164 | +2.85 | +1.92 | 0 % | 168 | 0.44 | +2.61 / +0.23 |
| bot | harvest | 88 | +1.23 | +2.02 | 0 % | 98 | 0.40 | +1.08 / +0.15 |
| bot | manual | 35 | +1.53 | +0.67 | 6 % | 239 | 0.45 | +1.06 / +0.47 |
| bot | oor_above_unfilled | 70 | +0.09 | +0.24 | 0 % | 35 | 0.41 | |
| bot | low_yield | 29 | 0.00 | +0.01 | 0 % | 120 | 0.45 | |
| bot | stop_loss | 37 | −3.33 | −16.0 | 100 % | 241 | 0.45 | −3.18 / −0.16 |
| bot | rug | 12 | −0.37 | −6.6 | 17 % | 99 | 0.45 | |
| bot | young_stop | 5 | −0.27 | −10.6 | 80 % | 60 | 0.40 | |
| **bot total** | | 451 | **+2.02** | +1.00 | 10 % | 120 | 0.40 | +1.45 / +0.57 |
| op-held | manual | 68 | +1.71 | +3.3 | 22 % | 304 | 1.50 | −4.34 / +6.05 |
| op-held | hold_limit | 9 | −4.96 | −28.4 | 100 % | 284 | 1.70 | −0.76 / −4.20 |
| op-held | external | 4 | −3.51 | −37.3 | 100 % | 2387 | 1.39 | −1.13 / −2.38 |
| op-held | tvl_floor | 11 | −2.79 | −2.9 | 45 % | 81 | 1.20 | 0 / −2.79 |
| **op-held total** | | 101 | **−7.84** | +1.06 | 33 % | 283 | 1.49 | −6.04 / −1.80 |
| op-never | trailing_tp | 28 | +0.87 | +2.9 | 0 % | 105 | 0.91 | |
| op-never | crash | 3 | −0.99 | −29.1 | 100 % | 51 | 0.45 | |
| op-never | rug | 6 | −0.60 | −4.1 | 33 % | 111 | 0.76 | |
| **op-never total** | | 97 | −0.27 | +0.64 | 11 % | 65 | 1.00 | −0.76 / +0.49 |
| **op-pre1011-noevid total** | | 109 | +1.83 | +1.89 | 7 % | 61 | 1.00 | +1.83 / — |

Period total **−4.27 ◎** (losers −29.75 ◎ over 259 closes, winners +25.48). Last 30 days −0.92 ◎.

### 1a–c. Exit quality per family (A-tables §1a, 1a-ii, 1b, 1c)
- **Trailing TP** does what it is built to do: realised vs its own threshold median −0.18 pp (bot; p90 1.9 pp; Σ ◎0.19 below threshold), 9 % of bot trailing closes ended < 0; given back from the confirmed peak median 1.69 pp (≈ the 1.5 pp design drop), path max → exit median 11.5 min. After the exit the bot pools look like the bot baseline (up at +180: 40 % vs 42 %); on operator positions trailing exits preceded falls more often than baseline (up 30 %, fee-adjusted model regret +7.98 ◎, 47 right / 29 wrong). Both halves positive.
- **Bot stop loss** fires on the line (median −15.96 %, p10 −18.1 %) but its path is slow: −5 % → close median 69 min, −10 % → 24 min (33 of 35 crossed −10 robustly). Afterwards pools were up at +180 in **70 %** (vs 42 % baseline, median +5 %): the exits sit near local lows. Fee-adjusted model regret (in-range, n 27) +0.10 ◎ with 8 right / 19 wrong; the sign rests on one position. Holdout has only 6 (2 valued).
- **Rug rules**: bot 12 — neutral (−0.20 ◎ fee-adj, 4/7). **Operator 11 in-range rug closes: −1.15 ◎ fee-adjusted at +180, 2 right / 9 wrong**; mcap up at +180 in 75–83 % vs 31–41 % baseline. Holdout op-never 0 / 4.
- **Crash (operator)** 5 closes, −1.13 ◎; op-never 3 at −29 %: pools +36 % capital-weighted at +180, regret −0.79 ◎ (n 3, discovery only).
- **Thin-pool hold limit** (9, −4.96 ◎): −25 % crossing → close median 1 min, realised −25.2 … −31.7 (median −28.4). Post-close is two-sided: +60 min up in 67 % (median +8 %, regret −0.38 ◎, 6 of 9 wrong), +180 min up in 33 % (median −18 %, regret +1.70 ◎, 6 of 9 right). Below-range, so one-for-one. n 9 (2 disc / 7 hold, same pattern).
- **TVL exit on held positions** (11, all holdout): median close −2.9 %, but 9 of 11 had crossed −15 % first and recovered (crossing a median 32 min before the close), confirmed peak → exit median 13.3 pp. Model regret +0.93 ◎ but 5 right / 5 wrong; without the largest it is −0.40 ◎ in range. Cannot tell right from wrong.
- **Above-range closes** (harvest, unfilled ladder, most low-yield): all SOL, so later price can only hurt a held-open position (regret ≥ 0 by construction, fees ignored); low-yield Σ 0.000 ◎ (bot 29).

## 2. Where the losses come from (A-tables §2)

| slice of the 259 losing closes | n | Σ net ◎ | share of all losses |
|---|---|---|---|
| held operator positions | 43 | −20.2 | **68 %** |
| bot deploys | 137 | −5.46 | 18 % |
| operator never held / pre-10-11 unknown | 47 / 32 | −2.54 / −1.54 | 9 % / 5 % |
| **crossed −15 % on HOLD with no price rule able to act** | 30 | **−16.5** | **56 %** (w/o largest −14.6) |
|  · before 10-11 (nothing acted on HOLD) | 8 | −6.27 | 21 % |
|  · entry TVL ≥ $100k (only the TVL exit) | 7 | −3.57 | 12 % |
|  · thin, limit OFF when −25 % was reached | 5 | −3.19 | 11 % |
|  · thin, never reached −25 % (nothing between −15 and −25) | 9 | −2.92 | 10 % |
|  · thin, young-token exempt | 1 | −0.59 | 2 % |
| crossed −15 % on HOLD, thin-pool limit able to act at −25 % | 8 | −4.10 | 14 % |
| crossed −15 % in a profit grace (stop paused since 10-17) | 8 | −1.52 | 5 % |
| crossed −15 % with the stop loss active | 21 | −1.66 | 6 % |
| never crossed −15 % (robust) | 183 | −5.27 | 18 % |

The held-no-rule share is 49 % of discovery losses and 63 % of holdout losses. For held manual / external closes ≤ −10 %, the −15 % crossing came a median 12 h / 37 h before the close. Counterpoint: of 51 held operator positions that crossed −15 %, 21 closed above −15 % and 16 closed in profit (+4.74 ◎). The 30 largest losses (A-tables) are 27 operator positions (25 held) and 3 bot; the top four (FIONA 3jyL5hyk −1.95, DUST 9Zy1FnJ9 −1.91, EET FM34tCS1 −1.70, FACTORY 49vHKAKV −1.13) are all held, none coverable by a price rule at the time.

## 3. Winners side (A-tables §3; passive model, fees ignored → "saved" overstated by ≈ 0.7 pp/h of capital in range)

| exit | n | left on table +180 ◎ | saved from reversal +180 ◎ | fee-adj net | disc / hold |
|---|---|---|---|---|---|
| bot trailing_tp | 157 | 1.50 | 7.03 | +3.49 (80 / 77) | +5.10 / +0.42 |
| operator trailing_tp | 76 | 0.95 | 10.7 | +7.98 (47 / 29) | +7.46 / +2.33 |
| bot harvest (83 above range) | 87 | 0.03 | 1.60 | n/a | +1.45 / +0.12 |
| operator manual in profit | 88 | 0.46 | 15.4 | — | +6.66 / +8.30 |
| take_profit (bot 4, op 2) | 6 | 0.02 | 0.19 | — | disc only |

Upside left after profit exits is small in every family; most of the "saved" side is the pools' general decline after any exit (see baseline), so it shows the exits are not costly, not that they are well timed.

## 4. Rarely or never fired in the period
`oor_below` 2 (bot), `oor_above` 1, `phantom_stop` 2 (a correction label), **`flow_guard` 1** (operator 11-27, −4.31 % — DATA.md's "never armed" is not right), young_stop 5 (last 10-11), take_profit 6 (last 11-03, all at the old 20 % target; none since), `max_hold` / `probation_stop` / `surge_decay` / `toxic_conversion` / `llm` 0. Shadow-only records with would-fires: max_hold_shadow 21, grace_shadow 43, grace_release_shadow 41, reading_guard 29, flow_guard_shadow 15, grace_lock 5, tvl_relative 4, hold_limit_bounce 4, first_entry_probation 3, trail_straddle would-hold 2, trail_reread 3 (A-tables §4).

## 5. Rule-quality problems the data shows
1. **Most of the loss is outside every rule's reach**: 30 held positions crossed −15 % while no price rule could act, −16.5 ◎ = 56 % of all losses (both halves: 49 % / 63 %). Confidence high on the size; the reason mix depends on the coverage timeline.
2. **The thin-pool limit exits at about −28 % and at a 1-hour low**: 9 fires, realised median −28.4 %; pools bounced +8 % at +60 then fell to −18 % at +180. n 9 — direction only.
3. **Rug latch / crash on operator positions sell near lows**: 11 in-range rug closes 2 right / 9 wrong, −1.15 ◎ fee-adj; crash 3 cases −0.79 ◎. n small; holdout 0 / 4.
4. **Bot stop loss arrives late and at local lows**: −10 % → stop median 24 min; pools up 70 % at +180 vs 42 % baseline; counted 8 right / 19 wrong. Σ ≈ 0, n 27, almost all discovery.
5. **TVL exit on held positions closes after the dip recovered** (9 / 11 crossed −15 % then came back, median close −2.9 %); post-close 5 / 5. Holdout only, n 11.
6. Trailing TP, harvest, unfilled-ladder cap and low-yield show no quality problem in these data (slippage past threshold Σ ◎0.19; upside left ≤ ◎1.5 over 157 bot closes).

**Cannot be concluded:** any later-than-close value for in-range closes beyond direction (model error ≈ 1 pp at 60 min, fees not modelled); USD probes include SOL/USD drift; held intervals before 10-11 and release times of later holds (state at −15 % is "unknown" for those); the 109 pre-10-11 operator closes' hold status; whether a different threshold would have done better (B/C). Methods were fixed before looking at outcomes (one robustification, one model, one fee bias measured on all ticks); no variants were selected, so the discovery/holdout split here is reporting only.
