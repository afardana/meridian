---
id: hold-sell-pressure-1h
config_key: flowGuardShadowMode (existing capture of flow readings; no mode of its own)
status: registered — forward only (0 of 15)
mode: none (forward replay from stored data)
registered_at: 2026-12-06
enforce_built: false
---

# Held position at or under break-even while the token is net sold over an hour

## Claim
A position on HOLD with PnL ≤ 0 while Jupiter's 1 h sell volume is ≥ 1.3 × the 1 h buy volume ends
with LESS SOL than closing it at that moment would have returned — and by MORE than the same test
without the sell condition.

## What was known at registration (2026-12-06)
Exploratory origin: flow readings exist only from 2026-11-27, so there was no discovery period.
Exit-rule review, analysis C (family H9) re-derived in V: 15 fires on 60 held positions with flow
data, +◎3.39 on the capital at the fire (8 better / 7 worse; +◎2.51 without the largest; 7 pools;
leaving any one pool out ≥ +◎1.73), median fire at −2.4 %, 13 h before the close.
Reasons to doubt it: one nine-day window in which held positions mostly fell — a placebo ("PnL ≤ 0 on
2 consecutive flow readings", no sell condition) gets +◎2.46 on 42 fires; with the 5 m ratio instead
of 1 h the sum is +◎0.45, with a −10 % bar +◎1.14; ◎1.96 of the ◎3.39 is against thin-pool-limit
closes (limit off since 2026-12-02); 19.7 % of held flow readings meet ≥ 1.3; 7 of the 8
`hold-dead-trade` holdout fires are also fires here. The first report described the rule as having
"no PnL bar"; the numbers are for PnL ≤ 0 — without the bar it is a different rule (21 fires incl. a
+29.9 % profit exit) and is NOT what is registered.

## Method (forward replay; nothing is built in the bot)
Graded from data the bot already stores: the per-cycle pool snapshots (pool-memory → `history_archive`
store `pool-snapshots`), `price_ticks`, the `flow_readings` table, the positions table and the perf records. Export as in
`docs/research/2026-12-06-exit-rule-review/DATA.md`; code: the independent re-derivation in
`docs/research/2026-12-06-exit-rule-review/v/` (`engine.py`, `h9.py`, `h9sweep.py`), which is the method of record (not the first
analysis in `c/`).

**Population.** Positions on HOLD (bot or operator; rebalance legs out) whose hold window (last
`hold_set_at` → close) STARTED at or after **2026-12-07T00:00:00Z** and that have closed. The rule is
evaluated only inside the hold window. Positions whose live percent was on doubled deposits are
rescaled by record ÷ last tick (stated per case) or, when that cannot be done, excluded and counted.

**Condition.** On 2 consecutive flow readings of the position inside the hold window (`flow_readings`, as stored by the flow-guard shadow): 1 h sell volume ÷ 1 h buy volume ≥ 1.3 AND the position's PnL at that reading ≤ 0. Fires once per position (the first time).

**Outcome.** PnL at the fire = median of the last 3 distinct poller readings at or before the fire
(≤ 10 min old; never after). Δ◎ = (PnL at the fire ÷ 100 × capital AT THE FIRE − exit cost) −
(what that capital went on to return: record gross `pnl_pct` ÷ 100 × capital at the fire − the
record's exit slippage scaled to that capital). Exit cost = base-side share at the fire × the
record's own slippage ratio (else 0.3 %) + ◎0.00002; also reported at ×3.
## Pass rule
Registered 2026-12-06. The 2026-09-26 … 2026-12-06 results above selected this hypothesis and are
NOT counted. `insufficient` under 15 fires from ≥ 6 distinct pools; the count is reported on
**2027-03-31** if not reached. Then `met` only if ALL hold:
1. Σ Δ◎ > 0, and > 0 with the exit cost ×3.
2. Σ Δ◎ > 0 without the largest single Δ, and > 0 leaving out the pool with the largest Σ.
3. Fires better ≥ 1.5 × fires worse (|Δ| ≤ ◎0.0005 is a tie).
4. The most negative single Δ is no larger in size than ½ of Σ Δ◎.
5. Σ Δ◎ > 0 in each half of the fires by fire time.
6. Winners cut: the fires whose position went on to close at ≥ +5 % sum to no more (in size) than ⅓ of
   the positive Δ total.
7. Placebo: on the SAME positions, Σ Δ◎ of the rule's fires must exceed Σ Δ◎ of closing each at its first "PnL ≤ 0 on 2 consecutive flow readings" moment (no sell condition).

`met` → a PROPOSAL to the operator (first as an alert or a log-only shadow on held positions, an
automatic close only on his word) — never automatic. `not_met` → rejected list. Co-fires with
`flow-guard-holder-exodus` and `hold-dead-trade` are reported; a position counts in each experiment it fires in.

## Known weaknesses (stated at registration)
- Jupiter is the only source of the buy / sell split; the flow-guard shadow skips cycles with more than 8 distinct mints and stores only counted (fresh) readings.
- No discovery period existed; the window that suggested it was nine days.
- A position armed with the operator's own flow guard is not in the shadow capture.
- Exit cost is modelled (×3 shown).

## Revert rule
None (nothing is built).

## Grading log

### 2026-12-06 — **registered** (registration)
From the exit-rule review (`docs/research/2026-12-06-exit-rule-review.md`). 0 forward fires.

### 2026-12-14 14:45 WIB (weekly re-evaluation, 1,776-record export) — forward replay: **3 fires / 15, 2 pools / 6** (insufficient)
Same 15 holds; flow_readings inside each hold window (1,015 readings), PnL = the last poller reading at or before
each flow reading. Fires (2 consecutive readings with 1h sell/buy ≥ 1.3 and PnL ≤ 0): TWO-SOL 3F6rxwZL 09:21 UTC
12-13 (1.72, −1.07 %; final +30.07 %, Δ gross −◎1.245), BEAT-SOL HRzGPzAX 05:13 UTC 12-13 (1.31, −7.47 %; final
−70.87 %, +◎1.268), BEAT-SOL FasV3rVV 15:33 UTC 12-13 (1.37, −11.94 %; final −52.47 %, +◎1.551). Σ Δ gross
≈ +◎1.57 before exit costs; better 2 / worse 1. Not covered: exit costs, the `v/` engine (ad-hoc SQL, same
definitions); flow readings exist only for positions the shadow covered.

### 2026-12-28 09:30 WIB (weekly re-evaluation, 1,994-record export) — forward replay with the `v/` engine: **not_met** (sample reached)
Same 31 holds, `v/engine.py` + `h9.py` (L = 0) on the whole forward window. **15 fires / 15, 8 pools / 6.** Per fire Δ◎: BEAT HRzGPzAX
+1.263, TWO 3F6rxwZL −1.252, CALYPSO F3tfnHiE +1.169, BEAT FasV3rVV +1.733, TWO 5D9KYKCU (bot) +3.438, TWO E92PfnsJ +1.168,
STEVE 4B9zcn4W +0.114, GPRO BW3eyjgw −0.025, GPRO 8WE3o1Vm −0.238, GPRO 2PYkS2Sb −0.422, SKYNET FChxBnCx +0.187, TWO HJJTTvfU
−0.035, JELLYT 8YiDbPSD +0.588, 2099 XMVj6iFH +0.127, 2099 8gWwhb4R −0.238.
1. Σ +7.576; cost ×3 +7.001 → PASS. 2. Without the largest +4.138; without the best pool (TWO) +4.257 → PASS.
3. 9 / 6 → PASS, exactly 1.5 ×. 4. Worst −1.252 vs ½ Σ 3.788 → PASS.
5. Halves +7.63 / −0.06 → **FAIL** (7 / 8 split; three GPRO fires share one minute, so this one depends on the tie order).
6. Winners cut 1.252 vs ⅓ of the positives 3.262 → PASS.
7. Placebo (first PnL ≤ 0 on 2 readings, same 15 positions): Σ +13.874 > +7.576 → **FAIL**, by a wide margin.
**Verdict: not_met.** Waiting for the sell signal did worse than closing at the first break-even or loss reading: the sell condition
adds nothing. Goes to the rejected list; `decisions.json` is left to the daily loop. The two 2099-SOL tick series were rescaled as
stated in `hold-dead-trade.md`. Not covered: holds still open, and the outage 12-24 09:28Z – 12-25 08:30Z.
