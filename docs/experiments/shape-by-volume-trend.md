---
id: shape-by-volume-trend
config_key: null
status: not_met
mode: none (replay only)
registered_at: 2026-12-25
enforce_built: false
---

# Shape by volume trend (bid-ask while volume slowly declines, spot otherwise)

## Claim
On entries made while the pool's volume is slowly declining, a bid-ask ladder ends with more SOL than a
spot ladder on the same range; on entries with healthy volume it does not. So choosing the shape by the
volume trend beats always using spot.

Source: a manual LP trader (public posts, 2025–2026): volume fine and no sharp drop → spot, slow decline
expected → bid-ask. He gives no threshold; the bucket limits below are ours.

## Why now
Operator approval of 2026-12-25 (plan 19, section 6). It is the only one of the five that would need no new
machinery if it passed: `deploy_position` already takes the shape.

## What was known at registration (2026-12-25)
- `hybrid-shape` (2026-11-25, **rejected list**): on 332 bot entries with fixed close times, 100 % bid-ask
  against the deployed (mostly spot) shape gave Σ +◎0.20 (90 % CI −0.24 … +0.70), 70 better / 193 worse,
  halves −0.20 / +0.40. Capital saved ≈ fees given up. It gained on stop-class closes and lost elsewhere.
- **Rejected 2026-10-04:** the fee-acceleration entry filter (last hour's volume against the hour before)
  does not separate good from bad deploys.
- `bidask-flip`, `yunus-flip-own-exits`: re-shaping during the hold, not the initial shape.
**Why this is a new question:** the unconditional shape is settled and is not re-opened. The claim is an
interaction: is the difference between the shapes larger when volume is fading? Nobody has cut it that
way. Check 3 tests exactly that, so an unconditional bid-ask gain cannot pass.

## Population and exclusions
Bot deploys closed from 2026-09-26 whose deploy + 48 h lies before the export. Exclusions as in
`yunus-flip-own-exits`: straddled, re-ranged, held, missing geometry, non-SOL quote, fewer than 2 own
ticks, first tick > 15 min late or > 10 bins under the top, no usable candle extension, model error > 1 pp.
Also excluded: volume trend unknown (pool younger than 6 completed hours).

## Method
- **Bucket, from data available at entry only** (`volumeTrend` in `scripts/replay/entry_context.js`): R =
  volume of the last 3 completed clock hours ÷ the 3 before (GeckoTerminal hourly candles; an hour
  without a candle is zero volume). declining 0.30 ≤ R < 0.80; healthy R ≥ 0.80; collapsed R < 0.30
  (not a slow decline: reported, spot).
- **Two arms per entry**, same capital, range (as deployed) and path: spot and bid-ask, bin model of
  `scripts/replay/bidask_flip_replay.js`. Both are simulated, so model errors common to both cancel.
- **Path:** own `price_ticks` to the live close, then pool ticks, `post_close_ticks` and 5-minute candles
  to deploy + 48 h (`extensionPath` of `yunus_flip_replay.js`).
- **Exits:** each arm runs its own live exit stack (`runArm` in `scripts/replay/wide_range_replay.js`: stop
  −15 %, trailing as in force on that date, take-profit 45 %, harvest, above-range caps, out of range
  below 60 min). Live closes by low yield, a human, the model, the TVL exit → both arms close then too.
- **Fees:** per bin crossed in proportion to the SOL the arm holds in the crossed bin, at the rate that
  reproduces the recorded fees with the shape actually deployed.
- **Costs:** exit swap = tokens held × the record's own slippage ratio (0.3 % when missing), three times
  that on a stop. Deploy gas and entry cost are equal in both arms (SOL-only ladder: no entry swap).
- Δᵢ = net(bid-ask) − net(spot), also in % of capital. The policy differs from "always spot" only on the
  declining bucket, so its gain is Σ Δ there.
- **Sensitivities, deciding nothing:** limits 0.20 / 0.90 and 0.40 / 0.70; 6 h against 6 h; the
  record's `organic_momentum.volume_change_pct` (−42 … −10 % = declining) instead of candles; 50 / 50.

## Pass rule
Registered 2026-12-25, before any bucket was computed. Primary limits only:

1. ≥ 40 entries from ≥ 15 base tokens in declining, and ≥ 40 in healthy — otherwise `insufficient`.
2. Σ Δ over declining > 0, also without the base token that contributes most to it.
3. Interaction: mean Δ % (declining) − mean Δ % (healthy) > 0 with the 90 % bootstrap interval (5,000
   resamples of base tokens) above 0.
4. Σ Δ over declining > 0 in each half of the period (split at the median close time).
5. Σ Δ over declining > 0 when fees earned after the live close, and fees on liquidity the deployed
   shape did not have in a bin, are both halved.
6. Σ Δ over declining > 0 with both arms closed at the live close time.
7. The share of declining entries at ≤ −10 % net is not higher with bid-ask than with spot.

Precondition: the deployed shape in the model reproduces the recorded `pnl_pct` with a median error
≤ 0.5 pp, else `invalid_model`.
`met` → a proposal for a log-only stamp of the suggested shape on live deploys, graded forward. **Drop:** the
sample is reached and check 2's sum or check 3's difference is ≤ 0 → rejected list. Other failure → `not_met`.

## Feasibility and expected sample
Feasible: code and data sources exist. `yunus-flip-own-exits` could use 352 of 376 eligible positions on
2026-12-18; about the same now. How many had 6 hours of volume history is unknown until the candles are
fetched, and how they split was not counted. If a quarter are declining, that is ≈ 60–90. The
unconditional effect was ≈ 0.1 % of capital, so only a clearly larger conditional effect can pass.

## Confounds
Fading volume goes with fading price, and bid-ask always helps when price keeps falling. The fee model
uses one rate per position; if volume keeps fading after the entry, both arms are over-credited.

## Not covered
Curve, changing the shape during the hold, a price-trend condition, custom distributions.

## Revert rule
None — nothing is built.

## Grading log

### 2026-12-25 — **registered**
No candle was fetched and no bucket computed. Definitions tested on synthetic input only.

### 2026-12-26 — **not_met** (check 3, the interaction, fails)
Run once as registered (commit 4ff1ac0), `scripts/replay/shape_trend_replay.js`, on the data and paths of
`wide-range-loose-stop`. The second implementation in Python reproduces both sums.

- **Sample:** 355 positions with a path (exclusions as there, spot and bid-ask kept), 21 without six hours of volume → 334:
  declining 95 (42 tokens, ◎69.4), healthy 228, collapsed 11. Model error median 0.014 pp.

| bucket | n | Σ Δ ◎ (bid-ask − spot) | mean Δ % |
|---|---|---|---|
| declining | 95 | +0.948 (CI +0.37 … +1.60) | +1.06 |
| healthy | 228 | −0.141 | −0.17 |
| collapsed | 11 | −0.045 | — |

**Interaction +1.23 pp, 90 % CI −0.24 … +2.93.**

1. Sample: PASS
2. Σ Δ declining > 0, also without the top token (BEAT-SOL): PASS (+0.948 / +0.679)
3. Interaction with CI above 0: **FAIL** (lower end −0.24)
4. Both halves: PASS (+0.217 / +0.731)
5. Fees halved: PASS (+0.175)
6. Closed at the live time: PASS, barely (+0.026)
7. Share at ≤ −10 %: PASS (3.2 % against 9.5 %)

**Sensitivities** (decide nothing):

| variant | n declining | Σ Δ declining | interaction pp (CI) | verdict |
|---|---|---|---|---|
| limits 0.20 / 0.90 | 123 | +0.982 | +1.16 (−0.21 … +2.79) | not_met |
| limits 0.40 / 0.70 | 59 | +0.583 | +1.09 (−0.46 … +2.96) | not_met |
| 6 h against 6 h | 73 | +0.037 (healthy +0.917) | +0.40 (−1.41 … +2.04) | not_met |
| Meteora 1 h volume change | 63 | −0.025 (healthy +0.697) | −0.06 (−1.52 … +1.55) | drop |
| 50 / 50 mix, registered bucket | 95 | −0.014 | −0.17 (−1.00 … +0.69) | drop |

**Reading.** The primary number looks good and is fragile. With both arms closed at the live time the shapes differ by
◎0.026, so nearly all of the +0.95 comes from bid-ask reaching a different exit later: a few positions where spot is
stopped and bid-ask is not. More entries got worse (48) than better (36). Half a bid-ask gives nothing where a whole one
gives +0.95, and another definition of "declining" moves the gain to the healthy bucket. An effect of shape would not
behave like that; an effect of which side of the stop a position falls on would.
**What it does not show:** that shape never matters when volume fades — the interval includes effects up to +2.9 pp.
**Decision:** no stamp. Rejected list.
