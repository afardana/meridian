---
id: size-tiers-by-token-age
config_key: null
status: not_met
mode: none (records only)
registered_at: 2026-12-25
enforce_built: false
---

# Size tiers by token age (small in new pairs, large in proven tokens)

## Claim
Sizing new pairs at 5–10 % and proven tokens at 30–60 % of the deployable balance would have earned
more net SOL than the bot's actual sizing, with the same total capital deployed.

Source: a manual LP trader (public posts, 2025–2026). His "proven" is a token more than one day old
with a clear narrative, team or KOL following. Only the age can be read from our records.

## Why now
The operator approved an offline test of the trader's practices on 2026-12-25 (plan 19, section 6).
This one needs no new data and costs minutes.

## What was known at registration (2026-12-25)
Seen, and mostly against the claim:
- Bot study 2026-11-28 (451 bot closes from 09-26): token age has no monotone relation with the
  result (|ρ| ≤ 0.12). Tiers can only help if the two groups differ, so the prior is low.
- Pump-gate review 2026-10-02: pools with under 24 h of candles were the BETTER segment
  (+0.47 % mean against −0.46 %). That is the opposite of what these tiers assume.
- `young-token-wider-stop`, `operator-trailing-young`: exit rules by token age, both failed.
Not seen: the result of any re-weighting, or the 24 h split by net % on this population.
**Overlap with the rejected list:** none tests size. "Pump gate extended to young pools" was rejected
because it would skip good young deploys; shrinking them to a sixth is a milder form of the same step.
It is registered because the size question itself was never computed, not because the evidence is new.

## Population and exclusions
Bot deploys (`adopted` not true, `owner` not operator, not a rebalance leg), `recorded_at` from
2026-09-26T00:00Z to the export, with finite `pnl_sol_net`, `amount_sol` > 0 and a token age.
Straddled and held positions stay in (the size decision is made at entry); they are counted.
Operator positions are not part of the verdict: they are not sized by a rule.

## Method (records only, nothing simulated except the size)
- **Age at entry:** `signal_snapshot.token_age_hours`, else (`recorded_at` − `minutes_held`) −
  `base_token_created_at`. New = age ≤ 24 h, proven = age > 24 h.
- **Tier multiplier:** proven 1, new 7.5 / 45 = 1/6 (the midpoints of his two ranges).
- **Capital-neutral size:** s'ᵢ = λ · mᵢ · sᵢ, with sᵢ the actual `amount_sol` and one λ such that
  Σ s' = Σ s. Without this the test would only measure using more or less capital. λ is recomputed
  inside each half and each resample.
- **Result at the new size:** the outcome % is assumed not to change with size, except for:
  - *exit swap*: `exit_slippage_sol` × (s'/s)² (price impact taken as linear in the amount sold);
  - *fees*: `fees_sol_true` × (s'/s) × (T + s) / (T + s'), T = `entry_tvl` in SOL at the record's own
    `deposit_usd_true` / `deposit_sol_true` rate (a larger share of the pool dilutes itself);
  - *gas*: unchanged per position; everything else scales with s'/s.
  Missing slippage or fees → that term scales linearly (counted).
- **Where the assumption breaks:** if s' > 2 % of T the position would move the pool. Such records are
  capped at that size, the excess is redistributed by λ, and they are counted.
- Δᵢ = resultᵢ(s'ᵢ) − `pnl_sol_net`ᵢ.
- **Primary:** the above. **Sensitivities, named now, deciding nothing:** boundary 72 h; the range
  ends 5 / 60 % and 10 / 30 %; no impact terms; literal tiers (7.5 % / 45 % of the free SOL in
  `balance_history` at the deploy, clamped to the live minimum and maximum, not capital-neutral).

## Pass rule
Registered 2026-12-25, before the split was computed. All on the primary variant:

1. ≥ 60 records and ≥ 15 base tokens in EACH tier — otherwise `insufficient`.
2. Σ Δ > 0 and at least 0.25 % of the capital deployed (Σ s).
3. The 90 % bootstrap interval of Σ Δ (5,000 resamples of base tokens, fixed seed) lies above 0.
4. Σ Δ > 0 without the base token that contributes most to it.
5. Σ Δ > 0 in each half of the period (split at the median close time).
6. The SOL lost on positions at `pnl_pct` ≤ −10 % is not larger than under actual sizing.
7. Σ Δ > 0 with the impact terms doubled.

`met` → a proposal to the operator for a log-only stamp of the tiered size on new deploys, graded
forward; sizing changes only on the operator's word. **Drop:** the sample in check 1 is reached and
check 2 fails → rejected list. Any other failure → `not_met`, not built, no second look on the same
records.

## Feasibility and expected sample
Feasible today from the daily export. 498 bot closes from 102 tokens since 09-26; 496 have an age, 494
an `entry_tvl`, 395 an `exit_slippage_sol` (counts of field presence only). The split between the tiers
was not counted. Net % per close has SD ≈ 9 pp, so with, say, 150 against 350 records a difference under
≈ 2.5 pp between the tiers is not detectable, and tokens repeat, which makes it worse.

## Confounds
Age is correlated with volatility, range width and the admission era. The bot's actual sizes already
vary (low conviction, weak hours, wallet size). Low-age records are dominated by a few busy days.

## Not covered
Narrative, team and KOL following (never stored), sizing by market cap, smaller at the top and larger
lower down, and the effect of size on how many positions fit in the wallet at once.

## Revert rule
None — nothing is built.

## Grading log

### 2026-12-25 — **registered**
No split, tier count or outcome was computed. Definitions in `scripts/replay/entry_context.js`
(`tokenTier`, `tierMultiplier`), tested on synthetic input.

### 2026-12-26 — **not_met** (check 3 fails; the other six pass)
Run once as registered (commit 4ff1ac0), `scripts/replay/size_tiers_replay.js`, on 1,955 records exported 2026-12-25
22:45Z. 496 bot closes from 101 tokens (2 without an age excluded; 57 straddled and 5 marked held kept).
No size hit the 2 % cap. Missing: 103 exit slippages, 5 fees, 3 TVLs (treated as linear).

| tier | n / tokens | SOL deployed | Σ net ◎ | mean net % | ≤ −10 % |
|---|---|---|---|---|---|
| new (≤ 24 h) | 132 / 46 | 81.0 | −0.198 | −0.28 | 11.4 % |
| proven | 364 / 72 | 253.7 | +3.429 | +0.10 | 9.3 % |

Capital-neutral factor λ = 1.253. **Σ Δ ◎+0.902 = 0.27 % of the ◎334.7 deployed, 90 % CI −0.26 … +2.31.**

1. Sample: PASS (132 / 46 and 364 / 72)
2. Σ Δ > 0 and ≥ 0.25 % of capital: PASS (0.27 %)
3. CI above 0: **FAIL** (−0.26 … +2.31)
4. Without the top token (CRAWL-SOL): PASS (+0.523)
5. Both halves: PASS (+0.307 / +0.539)
6. Losses on ≤ −10 % positions not larger: PASS (−4.82 vs −5.05)
7. Impact doubled: PASS (+0.782)

**Sensitivities** (decide nothing):

| variant | Σ Δ ◎ | CI | halves |
|---|---|---|---|
| boundary 72 h | −1.232 | −4.42 … +1.33 | +1.34 / −2.33 |
| 5 / 60 % | +0.994 | −0.32 … +2.58 | +0.34 / +0.59 |
| 10 / 30 % | +0.718 (0.21 %) | −0.17 … +1.78 | +0.24 / +0.43 |
| no impact terms | +1.023 | −0.14 … +2.44 | +0.34 / +0.60 |
| literal 7.5 / 45 % of free SOL, clamped to today's 1–6 SOL | −3.228 | — | uses ◎565 instead of ◎335 |

**Reading.** The sign is the trader's, and it is steadier than expected. It is not separable from chance, and it is
not a smooth effect of age: at 72 h it reverses. Of the ◎0.90, ◎0.47 is one position, CRAWL-SOL 69F2FsPS, which
the operator held to +66 %; without that position Σ Δ is ◎+0.435 (0.13 % of capital, under the bar of check 2).
**What it does not show:** that new pairs lose money (−0.28 % ± a 9 pp spread), or what bigger positions do to
the outcome beyond the simple impact terms. The records had been studied by age before (11-28).
**Decision:** not built, no second look on these records.
