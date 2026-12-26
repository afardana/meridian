---
id: wide-range-loose-stop
config_key: null
status: not_met
mode: none (replay only)
registered_at: 2026-12-25
enforce_built: false
---

# Wide range, loose stop, small size — the package against the bot's ladder

## Claim
On the bot's own entries, a SOL-only spot ladder far wider than 69 bins, at 30 % of the size and with a
−50 % stop, ends with more net SOL than the bot's ladder with its −15 % stop, and more than that
same ladder merely made smaller.

Source: a manual LP trader (public posts, 2025–2026): lower edge 75–90 % below the price near the high,
40–55 % after a pullback, smaller size, default stop −50 %, and cutting by hand. The hand cannot be
tested. His results are self-reported, cover several chains and are partly promotional.

## Why now
The operator asked for it on 2026-12-25 ("Yes please allow wide-range and loose-stop"), offline first.

## What was known at registration (2026-12-25) — every related test failed
- **Tighter stops** (09-25): net negative, −15 % stayed. **Loss floors on held positions** (10-02, 12-06): the sign
  flips between periods; they sell the bottom of dips that recover.
- **Wider or no trailing** (`trailing-threshold`, 11-25): released positions mostly ran on into the −15 % stop
  (no trailing: Σ −◎4.80 on 260).
- **`young-token-wider-stop`** (12-15): −25 % instead of −15 %: Σ −◎0.67, 7 better / 18 worse; no stop at all −◎0.63
  (model invalid at 73 %, but every outcome check failed too).
- **`yunus-flip-own-exits`** (12-18): holding 48 h with a loose stop looked like +◎5 and was −◎2.5 with the
  post-close fees halved; positions at ≤ −10 % rose from 7 % to 26 %. **`bidask-flip`**: not met.
- August, 117 closes at 70–121 bins (known accounting errors): 86 % never passed bin 69; the 16 that did
  lost about 62 points together.
**What is different here:** all of those kept the ladder's width and loosened the exit, so the position was
already fully converted to tokens when the looser stop mattered. A wide ladder still holds unspent SOL
there and keeps buying lower. Width, stop and size were never moved together. The looser stop alone is
not re-opened: it appears only as the sensitivity N_S50. The paths, however, are largely the
ones replayed on 12-15 and 12-18, so this is a further look at seen price data. Prior: low.

## Two facts that fix the comparison (tested in `test/wide-range-replay.test.js`)
**Equal SOL per bin.** In a spot ladder every bin holds the same SOL. While the price stays inside the
first 69 bins, a 232-bin ladder of any size earns and loses exactly what a 69-bin ladder of 69/232 = 30 %
of that size does. Width changes only what happens below bin 69, and when a percentage stop is reached.

**Price drop at which a stop is reached** (bin step 100, no fees):

| bins | lower edge | −15 % | −25 % | −50 % |
|---|---|---|---|---|
| 70 | −50 % | −39 % | −48 % | −66 % |
| 140 | −75 % | −52 % | −62 % | −77 % |
| 232 | −90 % | −62 % | −73 % | −87 % |

At equal capital a wide ladder therefore looks safer only because it is a smaller position near the
price. Hence the control below.

## Population and exclusions
Bot SPOT deploys closed from 2026-09-26 whose deploy + 48 h lies before the export, SOL-quoted. Excluded and
counted: straddled, re-ranged, held, missing geometry, fewer than 2 own ticks, first tick > 15 min late or
> 10 bins under the top, distance from the high unknown, no usable post-close path, model error > 1 pp.
Operator positions are not used (re-ranges, holds, top-ups, human exits).

**The path after the live close.** The bot closed at −15 % what the wide arm would still hold, so the pool's
price afterwards is needed. Sources, in this order:
1. `price_ticks` of the position itself: ends about 10 minutes after the close.
2. `price_ticks` of other positions in the same pool: true bins, only while the bot was in the pool.
3. `post_close_ticks`: true bins once a minute, 6 h per close, only since 2026-12-06 — 47 bot closes from
   9 pools so far, about 29 of them eligible. It never covers the 48 h alone.
4. GeckoTerminal 5-minute candles for the rest (72 % of the minutes on 12-18): four points per candle, wicks and
   crossings inside a candle invisible, no candle without a trade, bins fitted to our own ticks. Older history
   may stop being served, so it is fetched once and kept.
A position is included only with a calibrated candle set reaching past the live close, decided before any
arm is run. This excludes pools that vanished, the worst cases for the wide arm; they are listed by name.

## Method
- **Bot arm (B):** the deployed range and size in the passive bin model to the recorded close, recorded fees,
  the record's own exit-swap cost. Model validity as in earlier replays.
- **Wide arm (W, primary):** top bin and entry as deployed. Lower edge −75 % when the entry was within 20 %
  of the high (`distanceFromHigh`), −55 % otherwise, never narrower than deployed. Bins at step 80 / 100 / 125:
  174 / 140 / 112 and 101 / 81 / 65. −75 % is the end of his range closest to ours.
- **Exits of W** (`runArm` in `scripts/replay/wide_range_replay.js`): stop −50 % on its own capital on two readings;
  the profit side as live (trailing in force on that date, take-profit 45 %, harvest, above-range caps);
  below its own range 60 min; 48 h after the deploy closed at the price then. Live closes by low yield, a
  human, the model or the TVL exit close W at the same time.
- **Fees:** per bin crossed in proportion to the SOL held in the crossed bin, at the rate that reproduces the
  recorded fees. After the live close this is extrapolation.
- **Costs:** exit swap = tokens held × the record's slippage ratio (0.3 % when missing), three times that on
  the stop (cap 10 %), ◎0.0002 more gas for the extra transactions. No entry swap in either arm.
- **Size.** Results scale with size, so one run gives three comparisons:

| comparison | W's size | meaning | role |
|---|---|---|---|
| equal risk | 0.30 × C | the same SOL lost at the stop (50 % × 0.30 = 15 %) | decides |
| equal capital | C | same SOL committed, 69/N of the SOL per bin | reported |
| equal SOL per bin | C × N/n | same liquidity near the price, more capital | reported |

- **Control (K):** the bot arm shrunk to W's SOL per bin. W − K is the effect of width and stop alone; its sign is
  the same in all three comparisons. Without it, a small position would "beat" any losing one.
- **Sensitivities, named now, deciding nothing:** W90 (−90 % near the high); W_S25 and W_S15 (tighter
  stops on the wide range); N_S50 (−50 % on the deployed range); W_TP10 (take-profit +10 %, no trailing); one new
  bin array (◎0.0714, not refunded) charged to every wide position; net per SOL-hour.

## Pass rule
Registered 2026-12-25, before any candle was fetched or path run. Primary W at equal risk:

1. ≥ 150 included positions from ≥ 40 base tokens, and ≥ 30 where W closes after the live close — otherwise
   `insufficient`.
2. Σ net(W) > 0.
3. Σ (W − B) > 0 and Σ (W − K) > 0, the 90 % bootstrap interval of Σ (W − K) (5,000 resamples of base
   tokens) above 0.
4. Checks 2 and 3 (sums) hold without the base token that contributes most to Σ (W − K).
5. Σ net(W) > 0 and Σ (W − K) > 0 in each half of the period (split at the median live close time).
6. Checks 2 and 3 (sums) hold with all fees after the live close halved and, where the path goes silent more
   than 6 h before the horizon, W's remaining tokens valued at half.
7. The share of W at ≤ −30 % of its own capital is ≤ 10 %, and the share losing more than 10 % of the bot's
   capital C is not higher than for B.

Precondition: median model error of B ≤ 0.5 pp, else `invalid_model`.
`met` → a proposal to the operator: a paper stage on live entries first, then a decision on building it.
**Drop:** the sample is reached and Σ net(W) ≤ 0 or Σ (W − K) ≤ 0 → rejected list. Other failure → `not_met`. No
sensitivity can rescue the primary; one that looks better needs its own registration and new data.

## Feasibility and expected sample
Feasible: the bin model accepts any width and the path code exists. 398 bot closes pass the record-level
filter before the path checks (spot and bid-ask together); on 12-18, 352 of 376 survived them. Expected
≈ 330–370 positions, ~90 tokens. Only positions the live rules closed by PnL can differ after the close.

## What a live version would need
The path above 69 bins was removed on 2026-09-25 as unreachable code, not because it lost money. It would
have to be rebuilt: range caps in the config and executor, an extended position account or several of
them, more transactions to open and close (a partly closed position, retries, the close audit), rent of about
◎0.11 at 140 bins and ◎0.18 at 232 (refunded) plus unrefunded bin arrays, a larger token remainder sold into a
falling pool, and no in-place straddle above 70 bins. At 0.3 size those fixed costs weigh three times more.

## Confounds
Entries were chosen for a 69-bin ladder. Fees after our close assume the pool keeps paying at the same rate per
bin, while many closes happen because activity fades. The trader's human cutting is absent.

## Not covered
Bid-ask on the wide range (his usual shape in a decline), several positions at once, freed capital (0.7 C)
used elsewhere, re-opening lower, holds beyond 48 h, transfer-fee tokens.

## Revert rule
None — nothing is built.

## Grading log

### 2026-12-25 — **registered**
`scripts/replay/wide_range_replay.js` is a skeleton: model and size arithmetic, tested on synthetic paths, no
data loader; its command line refuses to run.

### 2026-12-26 — **not_met** (checks 3, 4 and 6 fail)
Run once as registered (commit 4ff1ac0), `scripts/replay/wide_range_replay.js`. Records, ticks and pool bins read from
production 2026-12-25 22:45Z; candles from GeckoTerminal. A second implementation in Python, written from the text
above, gives the same sums to four decimals.

- **Sample:** 498 bot closes → **336 positions, 82 tokens, ◎211.8**, closed 09-26 to 12-24. Excluded: straddled 57,
  re-ranged 42, not spot 19, candles not calibrated 14, first tick under the top 11, model error 8, no candles 5 (all
  QI-SOL), missing geometry 3, held 2, horizon not reached 1. No position was open during the outage of 12-24/25;
  three have it in the 48 h after the close, covered by candles (without them the verdict and every check are the same).
- **Path after the close:** pool bins 28 % of the minutes, candles 72 %; no silent tail. Model error median 0.015 pp.
- **How wide it really was:** only 49 entries were within 20 % of the 41-day high and got 112–174 bins; the other 287
  got the −55 % edge, i.e. mostly 81 bins against a median of 61 deployed.

| arm (equal risk, 0.30 × size) | Σ net ◎ | 90 % CI |
|---|---|---|
| W wide, −50 % stop | +0.345 | −0.11 … +0.79 |
| B bot's ladder, full size | +0.152 | — |
| K bot's ladder shrunk to W's SOL per bin | +0.023 | — |
| W − B | +0.192 | −1.03 … +1.44 |
| **W − K** | **+0.321** | **−0.04 … +0.68** |

1. Sample: PASS (336 / 82 tokens / 149 close later than live)
2. Σ net(W) > 0: PASS (+0.345)
3. W − B and W − K > 0, CI of W − K above 0: **FAIL** (lower end −0.043)
4. Without the top token (SOLC-SOL): **FAIL** (W +0.335, W − K +0.234, but W − B −0.163)
5. Both halves: PASS (W +0.224 / +0.120; W − K +0.094 / +0.228)
6. Post-close fees halved: **FAIL** (W −0.041, W − B −0.193, W − K −0.064)
7. Deep losses: PASS (1.2 % at ≤ −30 % of own capital; 1.2 % vs 7.1 % lose more than 10 % of C)

**Reported, deciding nothing** (W − K, its CI, and Σ net(W) with post-close fees halved):

| variant | Σ net(W) | W − K | CI | W, fees halved |
|---|---|---|---|---|
| equal capital | +1.305 | +1.227 | +0.01 … +2.44 | +0.020 |
| equal SOL per bin | +2.560 | +2.407 | +0.40 … +4.47 | +0.370 |
| W90 | +0.236 | +0.218 | −0.15 … +0.56 | −0.130 |
| W_S25 | +0.252 | +0.229 | −0.07 … +0.54 | −0.114 |
| W_S15 (width alone) | +0.184 | +0.161 | −0.08 … +0.40 | −0.139 |
| N_S50 (stop alone) | +0.276 | +0.230 | −0.12 … +0.60 | +0.064 |
| W_TP10 | +0.515 | +0.491 | −0.48 … +1.40 | −0.607 |

One unrefunded bin array per position (◎0.0714) would cost ◎24 over the set: at this size any range that needs a
new array is out of the question. SOL-hours: 306 against 717.

**Where it comes from.** Stop-class closes (stop loss, young stop, rug; 33) give +◎0.236 of the +0.321: most of these
prices came back within 48 h, far enough for trailing to close W. Only one W position reached −50 % and five ran out of range
below. The 49 near-high entries carry +0.248. The gain needs fees earned after our close: ◎0.77 of W's ◎1.90 of fees.

**What it does not show.** Not that the package loses: Σ is positive in both halves with few deep losses. It shows that the gain is not separable from chance and disappears when the
extrapolated fees are halved. It does not test the truly wide setup at scale (49 entries), the trader's token choice or
his hand cutting. The liquidity and capital rows look stronger, but they put more SOL at risk, share the halved-fee
problem, and were declared non-deciding. In the simulated live stack 77 % of positions land within 1 pp of the booked
result (sum +0.109 against +0.095), so exit modelling adds noise of the same order as the effect.
**Decision:** not built; the wide deploy path stays removed. Not to be re-run on these paths.
