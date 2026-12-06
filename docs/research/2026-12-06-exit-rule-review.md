# Exit-rule review, 2026-12-06

Operator request: "reevaluate rules that control the position closure and determine empirically what
other new rules might be beneficial to be added." Nothing on the bot was changed by this review.

**Data.** One frozen export (2026-12-06 01:53Z – 03:21Z): 1,600 perf records, 2.84 M poller ticks,
140 k pool bin changes, pool TVL / volume snapshots, 13.7 k flow readings. Study period: closes from
2026-09-26 (single exit evaluator), 758 closes without rebalance legs (451 bot, 307 operator).
Choice of any rule or threshold was made on closes to 2026-11-08 (discovery) and checked once on
closes from 2026-11-09 (holdout). Details, tables, scripts and the data description are in
`2026-12-06-exit-rule-review/` (`DATA.md`; A = scorecard, B = parameters, C = new rules,
V = independent re-derivation of C's two candidates). To repeat: re-run the export commands in
`DATA.md`'s file list against the VM (read-only `COPY … TO STDOUT`), then the scripts per report.

## 1. Where the result comes from

| group | closes | net ◎ |
|---|---|---|
| bot deploys | 451 | +2.02 |
| operator, held | 101 | −7.84 |
| operator, never held | 97 | −0.27 |
| operator, before 2026-10-11 (hold status unknown) | 109 | +1.83 |
| **total** | 758 | **−4.27** |

- 68 % of all losses (−◎20.2 of −◎29.75) are held operator positions. 30 held positions crossed −15 %
  at a time when no price rule could act on them: −◎16.5, 56 % of all losses (49 % of the earlier
  period's losses, 63 % of the later one's).
- Counterpoint: of 51 held positions that crossed −15 %, 16 closed in profit (+◎4.74).

## 2. Existing rules (A, B)

- **Trailing TP (2.1 / 1.0):** does its job. Fills a median 0.18 pp under the threshold; every wider
  setting is negative for bot deploys in both periods (later exits: estimates). Supported.
- **Stop −15 %:** bot stop fires near local lows (pool higher 3 h later in 70 % vs 42 % for all bot
  closes) but tighter stops do not help: −10 % is +◎0.30 on discovery with −8 % ≈ 0 and −12 % < 0, and
  negative on holdout; for operator positions every tighter stop lost on holdout. Looser / no stop is
  not decidable (the price path after a close is ~10 min long). Supported as is.
- **60-min adoption grace:** every shorter grace makes more operator positions worse than better in
  both periods. Supported, weakly.
- **Rug / crash rules on operator positions NOT on HOLD:** 11 in-range rug closes, 2 right / 9 wrong at
  +180 min, ≈ −◎1.15 fee-adjusted; crash 3 closes at a median −29 %, pools +36 % after. Small n; on bot
  deploys the same rules are neutral. This is the open operator question (and `calm-inrange-operator`).
- **Thin-pool hold limit (off since 12-02):** 9 fires at a median −28.4 %; pools bounced +8 % at
  +60 min and were −18 % at +180 min.
- **TVL exit on held positions:** 11 fires, median close −2.9 %; 9 had crossed −15 % and recovered
  first; right / wrong 5 / 5. Cannot tell.
- **OOR-below wait, take-profit, low yield, above-range caps:** rarely bind or show no problem.
- Nothing in the parameter grid (39 variants per owner) is contradicted on both periods once the
  largest contributor is removed. Closest: trailing drop 0.75 for bot (+◎0.05 / +◎0.06, weak) and
  trigger 1.5 / drop 1.0 for non-held operator positions (+◎0.56 discovery, flat on holdout).

## 3. New rules (C, verified in V)

125 rule definitions in 18 families, fixed before outcomes were computed.
- **Loss floors on held positions do not survive.** "Close at the first −X %" wins on discovery and
  loses on holdout at every X (−25 %: +◎3.38 then −◎4.54). So do dwell-under-water, price-vs-entry,
  TVL-decay, fast-drop and below-range-dwell rules: they fire at the bottom of young-token dips that
  were held through (Jesus 4d8rbvBQ −32 % → +45.8 %, Jellykit −37 % → +15.3 %, INFINITE, WINSTON,
  Snowball). The period, not the threshold, decides the sign.
- **Held, "dead trade"** — pool 1 h volume ÷ pool TVL ≤ 0.25 AND PnL ≤ −10 % on two snapshots.
  Verified with corrections: discovery 9 fires +◎1.23 (7 better / 2 worse), holdout 8 fires +◎1.51
  (5 / 3; +◎0.78 without the largest). Weak: holdout is 3 pools; ◎1.05 of it is against closes the
  thin-pool limit made at −26 … −28 % (limit now off); at turnover ≤ 0.40 both periods turn negative.
- **Held, "sell pressure 1 h"** — Jupiter 1 h sell ÷ buy ≥ 1.3 on two readings AND PnL ≤ 0. Flow data
  exists only from 11-27, so this is exploratory: 15 fires, +◎3.39 corrected (8 / 7), 7 pools, median
  fire at −2.4 %, 13 h before the close. A placebo ("PnL ≤ 0 on two readings") gets ≈ 70 % of that in
  the same nine days. 7 of the 8 dead-trade holdout fires are also sell-pressure fires.
- Non-held: no new rule for operator positions; for bot deploys a small "dead trade at −5 %"
  (+◎0.34 on 20, +◎0.07 on 3) — not registered while the bot opens nothing.

## 4. What follows

Registered forward-only, graded from data the bot already stores (no code in the bot):
`hold-dead-trade`, `hold-sell-pressure-1h` (docs/experiments). Already open and relevant:
`flow-guard-holder-exodus`, `calm-inrange-operator`, `hold-stop-25`, `grace-backstop-stop`,
`tvl-relative-exit`, `tvl-exit-liquidity`.
Not registered (candidates): trailing drop 0.75 (bot), trigger 1.5 / 1.0 (non-held operator),
bot dead-trade loss. Data gap worth closing (operator decision, capture only): the pool's bin path
for 6 h after every close — without it no looser rule (wider stop, no stop, longer waits) can be graded.

Corrections to this review's own inputs: the flow guard was armed and fired once (2026-11-27, −4.31 %);
two more positions carried the doubled-deposit percent before 2026-10-03 (SI aUCZtAUG, wifout 4fz7zmt7).
