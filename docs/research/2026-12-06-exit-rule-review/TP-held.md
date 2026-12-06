# TP-held — the fixed take-profit also on positions on HOLD (exploratory, seen data)

Scripts `exitreview/tp/` (`tp.py` guard + fire, `run.py`, `stats.py`, `base.py`, `reopen.py`, `detail.py`); raw output `out/TP-stats.txt`, `out/TP-rejected.txt`. Built on `v/ds.pkl` (from `data/` only). Times UTC. Variants looked at: 5 thresholds × 5 settings (primary, cost ×3, grace ignored, window from adoption, released positions) — none chosen; T = 45 is the question, the rest is sensitivity.

## Method
- **Population:** closes 2026-09-26 … 12-06, no rebalance legs, `hold_mode` true + `hold_set_at` at close. Operator: discovery 17 / holdout 73 (one holdout position has no ticks → 72). Bot-deployed, operator-held: 4 / 2. Window = last `hold_set_at` → close. Held-then-released (11: operator 4 / 5, bot 1 / 1): their hold intervals are not recoverable, so they were run over their whole life from adoption (an upper bound; the live TP already ran when they were not held). The 109 pre-10-11 operator closes with unknown hold status are not in the population.
- **Trusted reading:** rescaled for the six doubled-basis paths and the three pre-10-03 diluted ones; a rise (or drop) more than the active-bin move explains + 5 pp against the last accepted reading is held back unless it stands 15 min; readings from 5 min before to 2 min after a capital-basis jump in the snapshots (pnl◎ ÷ pnl %), and −15 / +3 min around `last_capital_rebase.at`, are untrusted. **Fire** = two consecutive distinct trusted readings ≥ T (or one standing 30 s), inside the window, not inside the 60-min adoption grace (the live rule suppresses TP there; ignoring the grace changes nothing at T ≥ 30).
- **Δ◎** = (fire % − record final %) × capital at the fire / 100 − exit cost (base share at fire from the snapshot × the record's slippage ratio, else 0.3 %, + ◎0.00002; 0 above range) + the record's own exit slippage scaled to that capital. Positive = the take-profit would have been better.

## Result per T and period (primary)
| T | owner | D: n, Σ Δ◎, b/w | H: n, Σ Δ◎, b/w | largest, Σ without | LOPO min | halves (by fire time) |
|---|---|---|---|---|---|---|
| 20 | op | 3, −0.262, 1/2 | 13, +1.136, 4/9 | Fortnite2 wFZJ52bo +1.57 → H −0.44 | H −0.17 | H +0.62 / +0.52 |
| 30 | op | 1, −0.131, 0/1 | 8, +2.844, 3/5 | Fortnite2 wFZJ52bo +1.96 → H +0.88 | H +1.01 | H +1.42 / +1.43 |
| **45** | **op** | **0** | **2, −0.071, 0/2** | WLFI −0.051 → −0.020 | −0.051 | −0.05 / −0.02 |
| 60, 80 | op | 0 | 0 | — | — | — |
| 20–60 | bot | 1 each (CRAWL 69F2FsPS): −1.31 / −0.97 / −0.58 / −0.18 | 0 | — | — | — |

Cost ×3: T 45 op −0.108; grace ignored / window from adoption: identical at T ≥ 30 (T 20 H: 14 fires, +0.995). Released positions (whole life): no true 45 % (T 20: 3 fires −0.156; T 30: 2, +0.049). T 20 includes four fires that exist only after the doubled / diluted rescale (SNDK FNdbkic2, darwin DsLQcv6k, JIMMY 9gH8jqU9, Snowball 6f27z4B8): the live rule, reading half the percent, would not have fired — without them T 20 is D −0.279 (1) / H +1.338 (11). T 30 H's sign rests on two positions that peaked at 37 % and closed at −24 % / −14 % (Fortnite2 wFZJ52bo, Pompom A1BM9YU7); that is a 30 % level, not the question.

## T = 45: every fire
| pair | pos | owner | fire (UTC) | % at fire | max later | final | cap at fire ◎ | min to close | real close | range at fire (base share) | Δ◎ (×3 cost) |
|---|---|---|---|---|---|---|---|---|---|---|---|
| CRAWL-SOL | 69F2FsPS | bot (operator-held) | 10-09 09:31 | 46.3 | 66.6 | 66.4 | 2.840 | 959 | manual (dashboard) | in (0.50) | −0.579 (−0.591) |
| WLFI-SOL | 45aCNFig | operator | 11-28 08:23 | 45.1 | 47.4 | 47.4 | 1.497 | 3 | manual | in (0.28) | −0.051 (−0.087) |
| Jesus-SOL | 4d8rbvBQ | operator | 12-04 21:28 | 45.0 | 45.8 | 45.8 | 2.486 | 11 | manual | in, top edge (0.02) | −0.020 (−0.021) |

**Evidence they are real levels:** no untrusted reading in the WLFI and CRAWL hold windows, 3 of 2,562 in Jesus'; each fire is reached by a run of small steps that track the bin (WLFI 36.9 → 45.1 % while the bin went −572 → −547 in 6 min, then −532 at 47.4 %; Jesus 43.5–45 % for 3 h above / at its upper edge, −410 … −437; CRAWL 43.2 → 46.7 % at −327 → −320, ≥ 45 for 569 of the 959 min left). Fees carried most of it (claimed fees ◎0.62 / ◎1.01 / ◎1.88 on ◎1.50 / ◎2.49 / ◎2.84). SOL value at fire ◎2.17 / ◎3.61 / ◎4.15. The bot's own guarded held high agrees (47.37, 45.79; CRAWL's was frozen pre-10-11, snapshots 44.8 % at 09:24, 52.9 % at 18:30).

**What the operator did:** closed WLFI by hand 3 min after the fire at its peak and re-opened the pool 40 min later; closed Jesus 11 min after the fire at its peak and re-opened 1.4 min later; held CRAWL 16 h more through a dip to 33 % and closed by hand at 66.4 % (peak 66.6). Give-back from the true peak to the real close for the three positions that ever passed 45 %: 0.2 / 0.0 / 0.0 pp (◎0.005 / 0 / 0).

**Rejected candidates (fake readings)** — 15 held positions show two consecutive raw readings ≥ 45 % inside the hold window; all 15 are unindexed operator top-ups (the bin did not move; the capital re-base was booked within minutes; the bot's held high and the final % sit far below): 10 inside the grace, 5 outside — JIMMY EsbF2V1E (bot, raw 54 %, true max 12 %), FIONA 3jyL5hyk (71 → 16), Fortnite2 wFZJ52bo (7.3 → 45.6 → 7.3 % at bin −471, true max 37.6), JIMMY HVJvWFrc (166 → 23), Jesus goRhWhEw (59 → 7.5). Full list incl. the T 20 and from-adoption ones in `out/TP-rejected.txt`. **No case was uncertain**; at T 45 every fake is decided by an unchanged bin plus a booked top-up. Implementation note: the live take-profit's own guards (15 pp up-jump suspect for 60 s, 50 pp divergence) would not necessarily have stopped all five — wFZJ52bo's fake level stood ≈ 70 s.

## Base rate and the peak distribution (held, hold window, true series)
| owner | n | max ≥ 20 | ≥ 30 | ≥ 45 | ≥ 60 | ≥ 100 | median / p90 / max |
|---|---|---|---|---|---|---|---|
| operator D | 17 | 3 | 1 | 0 | 0 | 0 | |
| operator H | 72 | 14 | 8 | 2 | 0 | 0 | |
| operator all | 89 | 17 | 9 | 2 | 0 | 0 | 6.9 / 29.8 / 47.4 |
| bot-held | 6 | 1 | 1 | 1 | 1 | 0 | 1.7 / — / 66.6 |

The big give-backs on HOLD peaked below 45 %: Fortnite2 wFZJ52bo 37.6 → −23.8 (◎2.22), Pompom A1BM9YU7 37.4 → −13.7 (◎1.77), WINSTON 4C4jzy4R 43.3 → −4.3 (◎0.48).

## Side effect: re-entry
Of 45 manual profit closes of positions held at the close, the operator re-opened the same pool within 60 min after 24 (discovery 1 / 5, holdout 23 / 40), median 1.7 min later; those 24 returned Σ +◎1.32 net, median +0.69 %, 16 wins. All operator manual profit closes: 52 of 92 re-opened (median 1.6 min), Σ +◎0.14. Closes ≥ 20 %: 8 of 12 re-opened. A take-profit close on HOLD would mostly move a close the operator makes himself by minutes.

## Neighbours
`managed-hold-trailing` (15 / 7.5 on HOLD, not met) and the 10-02 rejection close on a DROP and cut recoveries; a fixed TP needs no drop and cannot cut a dip — it caps the upside (CRAWL). `hold-roundtrip-harvest` (not met) bears directly: Jesus at the fire was almost all SOL at its top edge, the harvest state; that study found such holds mostly earned a little more. `grace-profit-lock` (open, 0 forward fires) acts inside the grace, a different window. The 12-06 review rejected other take-profit levels for non-held positions. A fixed 45 % on HOLD is a different rule, but its whole effect here is three positions.

## Conclusion
At 45 % the rule would have fired 3 times in 10 weeks (operator 0 / 2, bot 1 / 0 by period), each time on a real level, and cost Σ −◎0.65 (operator −◎0.07, both closed by hand at the top within 11 min; bot CRAWL −◎0.58 by capping a run to 66 %). n = 3 cannot support a sign. The only finding with some weight: on HOLD, fake ≥ 45 % readings outnumbered real ones 15 to 3.

**Forward pass rule I would register** (shadow: log a would-fire on HOLD, bin-explained guard as above, capital re-base suppression): grade at ≥ 10 would-fires on trusted readings or 2027-06-06, whichever first (base rate ≈ 2 per month); checks (1) Σ Δ◎ > 0 with capital at the fire, (2) > 0 without the largest, (3) better ≥ worse, (4) both halves > 0, (5) no would-fire on a reading later shown to be a top-up. `met` → a proposal to the operator; time-cap without 10 → closed insufficient.

**Could be wrong because:** n = 3; Δ assumes the capital at the fire ends at the record's final %; operator closes are judgement calls (the counterfactual credits his timing); the trust guard may hide a real fast spike (none seen: every rejected level is contradicted by the bot's own held high); pre-10-11 hold status unknown; released positions' hold intervals unknown.
