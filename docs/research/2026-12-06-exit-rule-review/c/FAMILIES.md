# Analysis C — candidate families, written 2026-12-06 BEFORE any outcome was computed

Only population counts, field availability and hold-start timing (adoption → hold_set_at) were
looked at before this file. No Δ◎ of any rule had been computed.

## Populations
- P1 = positions HELD AT CLOSE (`data.hold_mode` true and `hold_set_at` present). Window = hold_set_at … close.
  Positions with hold evidence but released before the close (hold interval unknown) are excluded from P1 and P2 and listed.
- P2 = positions with NO hold evidence. Window: bot = deploy … close; operator = adopted_at + 60 min (or
  profit_grace_released_at if earlier) … close. Bot and operator reported separately.
- Discovery = close 2026-09-26 … 2026-11-08; holdout = 2026-11-09 … 2026-12-06.

## Confirmation and robustness (all families)
- Readings: poller ticks; consecutive identical (pnl, bin) collapsed into distinct readings.
- Plausibility: a reading whose PnL move from the last accepted reading is not explained by the bin move
  (rise ≤ (100+ref)((1+bs)^up − 1) + 5 pp; drop ≤ (100+ref)(1 − (1+bs)^−down) + 5 pp) is skipped (neither
  counts nor resets); a skipped level that stands ≥ 15 min (within 3 pp) is accepted and becomes the reference.
- A condition fires when it holds on ≥ 2 consecutive distinct usable readings, or on one value standing ≥ 45 s;
  any usable reading where it is false resets. Snapshot / flow conditions: 2 consecutive snapshots / flow readings.
- Fires once (first time); Δ◎ = (pnl_fire/100·C − exit cost) − (pnl_final/100·C − actual exit cost).
- Exit cost = base-side share (snapshot liq_x/(liq_x+liq_y), else bin geometry) × value × record slippage ratio
  (else 0.3 %) + ◎0.00002; ×3 sensitivity.

## Baseline (scale only, not a pick)
- B0 (P1): PnL ≤ −X, X ∈ {10, 15, 20, 25, 35} — 5 variants.

## P1 families (held positions)
- H1 dwell under water: PnL ≤ −L on every usable reading for ≥ T min. L ∈ {10,15,20,25}, T ∈ {30,60,120,240} — 16
- H2 price since entry (bin): price ≤ −X % vs entry bin. X ∈ {30,40,50,60} — 4
- H3 pool TVL decay + loss: pool TVL ≤ Y % of entry TVL AND PnL ≤ −L. Y ∈ {25,40,60}, L ∈ {0,10,20} — 9
- H4 turnover death + loss: 1h volume / pool TVL ≤ v AND PnL ≤ −L. v ∈ {0.05,0.1,0.25}, L ∈ {0,10,20} — 9
- H5 round trip to loss: own confirmed peak since hold start ≥ P AND PnL ≤ −L. P ∈ {10,20}, L ∈ {0,10,20} — 6
- H6 fast drop + loss: PnL fell ≥ S pp below its max of the last W min AND PnL ≤ −L. S ∈ {10,20}, W ∈ {10,30}, L ∈ {10,20} — 8
- H7 young token + loss: token age at entry < A h AND PnL ≤ −L. A ∈ {24,72}, L ∈ {15,20,25,35} — 8
- H8 below-range dwell: active bin ≥ B bins under the range for ≥ T min. B ∈ {10,30}, T ∈ {30,120,360} — 6
- H9 flow sell pressure + loss (flow data from 11-27 only): sell÷buy 1h ≥ r AND PnL ≤ −L. r ∈ {1.3,1.6,2.0}, L ∈ {0,10,20} — 9
- H10 all-venue liquidity drop + loss (flow only): liquidity ≤ q × running peak AND PnL ≤ −L. q ∈ {0.5,0.7}, L ∈ {10,20} — 4
  (holder exodus: under forward test `flow-guard-holder-exodus` → context numbers only, no pick)
P1 variants: 79 (+5 baseline).

## P2 families (not held; must fire before the live rules did)
- N1 dwell: PnL ≤ −L for ≥ T min. L ∈ {5,8,10}, T ∈ {60,120,240} — 9
- N3 TVL decay + loss: Y ∈ {40,60,80}, L ∈ {0,5} — 6
- N4 turnover death + loss: v ∈ {0.05,0.1,0.25}, L ∈ {0,5} — 6
- N5 round trip: peak ≥ P ∈ {3,5} AND PnL ≤ −L ∈ {3,5} — 4
- N6 fast drop: S ∈ {5,10} pp within W ∈ {5,15} min AND PnL ≤ −5 — 4
- N7 young token + loss: age at entry < 24 h AND PnL ≤ −L ∈ {8,10,12} — 3
- N9 flow sell pressure + loss (operator, holdout only): r ∈ {1.3,1.6,2.0}, L ∈ {3,5,8} — 9
P2 variants: 41, each run for bot and operator separately.

Total variants looked at: 79 + 41 (+5 baseline) = 125 rule definitions (×2 owners for P2).

## Pick criterion (fixed before outcomes)
On DISCOVERY, within a family and owner group, among variants with n_fired ≥ 4 (P1) / ≥ 8 (P2):
eligible = Σ Δ◎ > 0 AND better ≥ 1.5 × worse AND Σ without the largest |Δ| > 0 AND
|most negative Δ| ≤ ½ Σ Δ◎. Pick = eligible variant with the largest Σ Δ◎ (ties → fewer fires).
No eligible variant → no pick. Each pick is evaluated ONCE on holdout with the same code.
Families where no variant reaches the discovery n floor → "discovery insufficient": the same criterion is
applied on HOLDOUT as EXPLORATORY selection (not a test) and a forward registration is proposed instead.
