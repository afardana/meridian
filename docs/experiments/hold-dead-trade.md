---
id: hold-dead-trade
config_key: null
status: registered — forward only (0 of 12)
mode: none (forward replay from stored data)
registered_at: 2026-12-06
enforce_built: false
---

# Held position in a pool that has stopped trading, at a loss

## Claim
A position on HOLD that is ≥ 10 % under water while its pool's 1 h volume is ≤ 0.25 × the pool's TVL
ends with LESS SOL than closing it at that moment would have returned.

## What was known at registration (2026-12-06)
Exit-rule review, analysis C (family H4, 9 variants, one picked on discovery by a criterion fixed in
advance), re-derived independently (V): discovery (closes 09-26 … 11-08) 9 fires +◎1.23, 7 better /
2 worse, +◎0.59 without the largest; holdout (11-09 … 12-06) 8 fires +◎1.51, 5 / 3, +◎0.78 without
the largest, halves +1.76 / −0.25. It was the only one of six held-position rule families that kept
its sign on holdout; plain loss floors at −10 … −35 % all flipped to negative.
Reasons to doubt it: the holdout fires are in 3 pools (FIONA ×4, JIMMY ×3, STONK); ◎1.05 of the
holdout's ◎1.51 is measured against closes the thin-pool hold limit made at −26 … −28 % (that limit
is off since 2026-12-02, so the same positions would now run on); turnover ≤ 0.25 holds on 75 % of
held snapshots, so the PnL bar does most of the selecting; at turnover ≤ 0.40 both periods are
negative (a cliff, not a plateau); pooled with the four bot-deployed held positions discovery is
−◎0.39 (CRAWL 69F2FsPS fired at −12.6 % and ended +66 %).

## Method (forward replay; nothing is built in the bot)
Graded from data the bot already stores: the per-cycle pool snapshots (pool-memory → `history_archive`
store `pool-snapshots`), `price_ticks`, the positions table and the perf records. Export as in
`docs/research/2026-12-06-exit-rule-review/DATA.md`; code: the independent re-derivation in
`docs/research/2026-12-06-exit-rule-review/v/` (`engine.py`, `h4b.py`, `h4c.py`, `h4cap.py`), which is the method of record (not the first
analysis in `c/`).

**Population.** Positions on HOLD (bot or operator; rebalance legs out) whose hold window (last
`hold_set_at` → close) STARTED at or after **2026-12-07T00:00:00Z** and that have closed. The rule is
evaluated only inside the hold window. Positions whose live percent was on doubled deposits are
rescaled by record ÷ last tick (stated per case) or, when that cannot be done, excluded and counted.

**Condition.** On 2 consecutive management snapshots of the position inside the hold window: `pool_volume` ÷ `pool_tvl` ≤ 0.25 (both present and > 0 TVL; a null volume neither counts nor resets) AND the position's PnL at that snapshot ≤ −10 %. Fires once per position (the first time).

**Outcome.** PnL at the fire = median of the last 3 distinct poller readings at or before the fire
(≤ 10 min old; never after). Δ◎ = (PnL at the fire ÷ 100 × capital AT THE FIRE − exit cost) −
(what that capital went on to return: record gross `pnl_pct` ÷ 100 × capital at the fire − the
record's exit slippage scaled to that capital). Exit cost = base-side share at the fire × the
record's own slippage ratio (else 0.3 %) + ◎0.00002; also reported at ×3.
## Pass rule
Registered 2026-12-06. The 2026-09-26 … 2026-12-06 results above selected this hypothesis and are
NOT counted. `insufficient` under 12 fires from ≥ 6 distinct pools; the count is reported on
**2027-03-31** if not reached. Then `met` only if ALL hold:
1. Σ Δ◎ > 0, and > 0 with the exit cost ×3.
2. Σ Δ◎ > 0 without the largest single Δ, and > 0 leaving out the pool with the largest Σ.
3. Fires better ≥ 1.5 × fires worse (|Δ| ≤ ◎0.0005 is a tie).
4. The most negative single Δ is no larger in size than ½ of Σ Δ◎.
5. Σ Δ◎ > 0 in each half of the fires by fire time.
6. Winners cut: the fires whose position went on to close at ≥ +5 % sum to no more (in size) than ⅓ of
   the positive Δ total.

`met` → a PROPOSAL to the operator (first as an alert or a log-only shadow on held positions, an
automatic close only on his word) — never automatic. `not_met` → rejected list. Co-fires with
`flow-guard-holder-exodus` and `hold-sell-pressure-1h` are reported; a position counts in each experiment it fires in.

## Known weaknesses (stated at registration)
- Small, clustered samples; a single long-held recovery (CRAWL-type) can erase the total.
- The comparison depends on what closes the position afterwards (the operator, the TVL exit); with the thin-pool limit off the baseline changed on 2026-12-02.
- `pool_volume` is one API window (the screening timeframe, 1 h); a failed fetch is null.
- Exit cost in a pool that has stopped trading is modelled, not observed (×3 shown).

## Revert rule
None (nothing is built).

## Grading log

### 2026-12-06 — **registered** (registration)
From the exit-rule review (`docs/research/2026-12-06-exit-rule-review.md`). 0 forward fires.

### 2026-12-14 14:45 WIB (weekly re-evaluation, 1,776-record export) — forward replay: **2 fires / 12, 1 pool / 6** (insufficient)
15 holds started ≥ 2026-12-07 and closed; 7 reached PnL ≤ −10 % on HOLD. Pool snapshots (pool-memory doc +
history_archive) read on the VM; condition met on two consecutive snapshots only for the two BEAT-SOL positions
(same pool EPkvEGji): HRzGPzAX (◎2) fire 09:27 UTC 12-13, vol/TVL 0.07 → 0.21, PnL at fire (median of the last 3
distinct poller readings) −14.74 %, final −70.87 %; FasV3rVV (◎3.83) fire 19:30 UTC 12-13, 0.21, −31.12 %, final
−52.47 %. Approximate Δ◎ (exit cost from the record's net − gross gap, scaled): +◎1.06 and +◎0.79, Σ ≈ +◎1.85.
The other five (CONCENTRIC ×3, TA 7KamAJ, TWO BjQh) never had vol/TVL ≤ 0.25 while ≤ −10 % (min 0.65 … 1.99).
Not covered: the doubled-deposit rescale check (no capital_rebase on either record); exit cost ×3 not computed.
This was done with ad-hoc SQL, not the `v/` engine (same definitions; a re-run through `v/` is still owed).

### 2026-12-28 09:30 WIB (weekly re-evaluation, 1,994-record export) — forward replay with the `v/` engine: **met as written, at exactly the minimum sample** (operator decision)
31 holds started ≥ 2026-12-07 and closed (30 operator, 1 bot). Run with `v/engine.py` + `h4b.py` on a fresh export of the
whole forward window, which settles the `v/` re-run owed since 12-14. **12 fires / 12, 8 pools / 6.**

| fire (UTC) | position | PnL at fire | final | capital ◎ | Δ◎ |
|---|---|---|---|---|---|
| 12-13 09:30 | BEAT HRzGPzAX | −14.74 | −70.87 | 2.000 | +1.098 |
| 12-13 15:24 | CALYPSO F3tfnHiE | −15.36 | −33.56 | 4.000 | +0.720 |
| 12-13 19:30 | BEAT FasV3rVV | −31.12 | −52.47 | 3.828 | +0.813 |
| 12-15 21:21 | TWO 5D9KYKCU (bot) | −10.56 | −61.59 | 5.997 | +3.041 |
| 12-16 06:27 | TWO E92PfnsJ | −12.90 | −71.56 | 2.000 | +1.168 |
| 12-19 14:12 | STEVE 4B9zcn4W | −21.84 | −25.82 | 1.000 | +0.042 |
| 12-21 03:51 | FROGBOY 3knJJCWH | −17.80 | −4.02 | 2.998 | −0.446 |
| 12-25 09:06 | SKYNET FChxBnCx | −10.64 | −13.98 | 6.000 | +0.187 |
| 12-25 16:36 | TWO HJJTTvfU | −11.41 | −8.08 | 1.999 | −0.067 |
| 12-26 01:24 | 2099 XMVj6iFH | −65.33 | −77.71 | 5.886 | +0.721 |
| 12-26 01:24 | 2099 8gWwhb4R | −51.83 | −49.06 | 2.526 | −0.073 |
| 12-26 11:51 | FMM Cx4HAcr7 | −61.24 | −68.41 | 7.480 | +0.536 |

1. Σ Δ◎ = +7.739; exit cost ×3: +7.176 → PASS.
2. Without the largest (TWO 5D9KYKCU): +4.698; without the best pool (TWO): +3.597 → PASS.
3. Better / worse 9 / 3 (need ≥ 1.5 ×) → PASS.
4. Worst −0.446 vs ½ Σ = 3.870 → PASS.
5. Halves by fire time +6.88 / +0.86 → PASS.
6. No fire closed at ≥ +5 % (winners cut 0) → PASS.

**Verdict: met → a PROPOSAL only** (an alert or a log-only shadow on held positions first). Nothing changed.
- Rescaled: the two 2099-SOL positions ran on diluted deposits until 12-26 01:23:30Z; earlier ticks were multiplied by deposits ÷
  capital (11.943 / 5.886 and 9.592 / 2.526). Without both: 10 fires, Σ +7.091, 8 / 2 (would be under the sample minimum).
- 2099 8gWwhb4R was booked from the cache fallback at −49.06 % while its last ticks read ≈ −60 %; graded on the record.
- Weak points: n is the bare minimum; the TWO pool is 54 % of Σ; the gain is concentrated in the first half.
- Context, not part of the rule: the same replay WITHOUT the turnover condition (PnL ≤ −10 % on 2 snapshots) gives 21 fires,
  Σ +11.99, 14 / 7. The sample does not show that "stopped trading" adds anything to "≥ 10 % under water on HOLD".
- Not covered: holds still open; the bot outage 12-24 09:28Z – 12-25 08:30Z (no readings).
- Co-fires: 10 of the 12 also fire in `hold-sell-pressure-1h`.
