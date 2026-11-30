---
id: operator-trailing-young
config_key: null (trailingTriggerPct / trailingDropPct are global today; a per-owner setting does not exist)
status: not_met
mode: none (replay only)
registered_at: 2026-11-30
enforce_built: false
---

# A wider trailing take-profit for operator positions in young tokens

## Claim
On positions the OPERATOR opened (adopted by the bot) in tokens that were young at entry
(< 72 h), the live trailing take-profit (confirmed peak ≥ 2.1 %, fires 1.0 pp under it, overshoot
shortcut 0.5 pp) closes too early: a wider trailing drop (or a later arming point) would have
ended these positions with more SOL than they booked, net of exit costs, even after accounting
for what the price did after the live close.

## What was known at registration (2026-11-30)
- Operator question of 2026-11-30: "Replay a wider trailing for my positions in young tokens."
  On 2026-11-29 the live trailing closed Fortnite2-SOL three times (+3.2 %, +29.2 %, +4.3 %);
  the operator re-opened the same pool within 1–3 minutes each time; three hours after each of
  the last four trailing closes the token's market cap was 6–25 % higher (`post_close` probes).
  The workaround today is HOLD, which also switches every downside rule off.
- Structural counts looked at before writing this file (no outcome of any variant computed, no
  post-close path read): 54 operator trailing-TP closes since 2026-10-05, of which 31 re-ranged
  and 3 straddled; `base_token_created_at` is on 20 records in total.
- Related, graded before: `trailing-threshold` (bot positions; every wider setting lost, 2 / 1.0
  passed; operator positions reported there separately: V9 +◎0.198 not significant, no
  trailing −◎5.49 with zero post-close fees but +◎2.82 with the secondary fee assumption);
  `managed-hold-trailing` (wide trailing on HELD positions, not met); 2026-09-25 tick replay:
  static trailing −0.98 SOL / 30 d on adopted positions vs the adaptive era ("the operator holds
  through dips the rules cut").
- No number for any variant below has been computed.

## Method (replay; nothing is built)

**Population.** Closed perf records, owner operator (`owner === "operator"`, or no `owner` and
`adopted === true`), not a rebalance leg, closed (`recorded_at`) in
[2026-10-05T00:00Z, 2026-11-30T00:00Z) — the pool-price valuation and capital-basis era.
- **Young at entry:** entry = `adopted_at` (record, else the position row, else the first
  `adopt` event). Token creation time = the record's `base_token_created_at`, else Meteora's
  public pool-discovery API `token_x.created_at` (epoch ms) for the record's pool, accepted only
  when `token_x.address` equals the record's `base_mint` (one request per pool, cached on disk).
  Young = entry − creation < 72 h (the `holdThinPoolYoungTokenHours` rule); a creation time more
  than 5 min after the entry → excluded (`age_bad`); no creation time → excluded (`age_unknown`).
- **Excluded:** straddled by the bot (`straddle_count > 0`: the straddle resets grace, peak and
  basis); fewer than 2 usable readings after the grace end; a gap > 10 min between poller ticks
  inside the replay window (`tick_gap`).
- **HOLD and capital changes:** the replay window ends at the first `hold` event and at the first
  `capital_change_external` event after the grace end. A variant that fires before that point
  counts; otherwise the position's Δ is 0 (the operator's hold / top-up would have happened
  anyway). Re-ranges (`rebalance_external`) inside the window are mirrored as the live code does
  them: the peak is reset to the first reading after the event and trailing is disarmed.

**Readings.** The position's own poller ticks (`price_ticks`, source poller, `pnl_pct` +
`active_bin`). Dropped: empty or ≤ −99.9 readings; a reading more than 15 pp above the previous
kept one (the live up-jump suspect rule). Distinct reading = (pnl, bin) differs from the previous
kept one; an unchanged reading counts again after 30 s (`valuationReconfirmSec`).

**Trailing state machine (live semantics).** Grace: no trailing until `adopted_at` + 60 min
(earlier at a `grace_release` event); at the grace end the peak is set to the first reading after
it (`[GRACE_END]`). Confirmed peak: two consecutive distinct readings above it, the lower one
(`confirmPeak`). Armed once the confirmed peak ≥ trigger. A breach = reading ≤ peak − drop; it
fires on that reading when threshold − reading ≥ 0.5 pp (overshoot), else on the second
consecutive distinct breaching reading. Exit figure = the first reading ≥ 15 s after the fire
(close latency), else the fire reading.

**Baseline check.** The live parameters in force at each moment (2 / 1.5 until
2026-11-25T10:29Z, 2 / 1.0 until 2026-11-28T15:19Z, 2.1 / 1.0 after) are replayed on the
recorded path. A live trailing close is reproduced when the simulated fire lies within 3 min of
the recorded close and within 2 pp of the recorded `pnl_pct`.

**Variants (fixed now; trigger / drop in pp):** V1 2.1 / 1.0 (today's live setting); V2 2.1 / 2;
**V3 2.1 / 3 (primary)**; V4 2.1 / 5; V5 2.1 / drop = max(1.0, 0.25 × peak) (a drop that grows
with the peak); V6 8 / 3 (no trailing until the confirmed peak reaches 8 %). Only V3 decides the
verdict; the rest are reported.

**Outcome per variant and position.**
- Fires before the live close (and before a hold / capital-change cut) → that exit figure.
- Not fired by the live close, live close NOT by trailing TP (stop, rug, crash, TVL exit, hold
  limit, harvest, manual, …) → the booked result stands (Δ 0): that rule would have closed it
  anyway.
- Not fired by the live close, live close BY trailing TP → the position stays open in the model
  (extension), up to a fixed horizon of **6 h after the live close**.

**Extension model.** The active-bin path after the close comes from (1) any `price_ticks` row of
the same pool (other positions, e.g. the operator's re-entry; the active bin is pool-wide whatever
the range), else (2) GeckoTerminal OHLCV (SOL-quoted, 1-minute, else 5- / 15-minute) mapped to
bins with an offset anchored on the position's own ticks in the hour before the close (median of
bin − log(price)/log(1+binStep)); candle order O → L → H → C for green, O → H → L → C for red.
Value: a passive bin model on the record's final `bin_range`, SOL below the pivot bin and an
equal token amount per bin above it (pivot = active bin at the last range change); the position's
value at the close is pinned to C·(1 + pnl/100) − recorded fees, and the token/SOL split is fitted
to the position's own ticks after its last range change (residual MAD in pp is reported per
position; a fit with MAD > 1.0 pp is `model_bad`). PnL in the extension = close reading +
100 × (V(a) − V(a_close)) / C. Rules applied in the extension: the variant's own trailing (state
carried over), stop loss −15 % (two distinct readings), take-profit 45 %, round-trip harvest
(≥ 5 bins above the range with pnl ≥ 1 % → closed at that value, no swap), pumped far above
(50 bins above), OOR below for 60 min. Not modelled: TVL exit, low yield, rug / crash / calm fast
paths, max hold, LLM or operator closes; a stretch of > 15 min with no bin from either source ends
the extension there (valued at the last point).
- **Fees after the live close:** primary = zero. Secondary = the record's `fees_sol_true` /
  `minutes_in_range` per minute spent in range in the extension (the records carry no last-hour
  fee rate). Never mixed.
- **Costs:** exit swap = the base side the model holds at the exit × the record's own slippage
  ratio (`exit_slippage_sol` / (`exit_swap.sol_received` + `exit_slippage_sol`), clamped to
  0–10 %), else 0.3 %; an all-SOL exit costs nothing. Booked = `amount_sol` × `pnl_pct` / 100 −
  `exit_slippage_sol`. Gas is one close in both, so it cancels.
- Δ = variant result − booked result, ◎, on `amount_sol`.

**Churn (reported, not in Δ):** live trailing closes followed by an operator position opened in
the same pool within 10 min: the close's exit slippage + the re-entry's `entry_cost_sol` (when
measured).

**Model-free tables (reported):** operator trailing closes in the period; how many were followed
by an operator re-entry into the same pool within 10 / 60 min; the `post_close` mcap change at
+30 / 60 / 180 min for operator trailing closes on young tokens vs other operator trailing closes
vs bot trailing closes.

## Pass rule
Registered 2026-11-30, before any variant was computed. The primary V3 (2.1 / 3) passes when ALL
hold, with zero fees after the live close, Δ = variant − booked in ◎ net of exit costs:
1. Population ≥ 15 positions, ≥ 10 positions whose Δ differs from 0 by more than ◎0.0005, and
   those come from ≥ 6 distinct pools — otherwise `insufficient`.
2. Σ Δ > 0 and the bootstrap 90 % CI lower bound > 0.
3. Σ Δ > 0 without the two largest positive Δ.
4. Σ Δ > 0 without any Fortnite2-SOL position, and without the pool that contributes the largest
   Σ Δ.
5. Positions better ≥ positions worse.
6. Σ Δ > 0 in each half of the period (split at the median close time of the differing positions).
7. The worst single Δ is no larger in size than half of Σ Δ.
8. Model: the baseline reproduces ≥ 70 % of the live trailing closes in the population, and
   ≥ 75 % of the positions that need an extension have a usable fit and path — otherwise
   `invalid_model`.

Outcomes:
- `met` → a PROPOSAL to the operator: a shadow field that records the 2.1 / 3 would-fire on
  operator positions in young tokens (forward capture), and only after that a per-owner trailing
  setting on the operator's word. Never an automatic change.
- `not_met` → 2.1 / 1.0 stays for operator positions; "wider trailing for operator young-token
  positions" joins the rejected list with these numbers.
- `insufficient` → proposal for forward capture only (the shadow field above), graded on live
  records.

## Grading log

### 2026-11-30 — NOT MET (V3 2.1 / 3: Σ Δ −◎0.250, 3 better / 15 worse); no variant passes
Replay `scripts/replay/operator_trailing_replay.js` (inputs via `operator_trailing_fetch.js` and the two
`operator_trailing_export_*.sql`; data in the session scratchpad `optrail/`, not in git). Export
2026-11-30 ≈ 13:30Z, read-only.

- **Population.** 123 operator records closed 10-05 → 11-30 with a token < 72 h old at entry
  (excluded: 61 older tokens, 2 straddled, 2 without an entry time; creation time from Meteora
  `token_x.created_at` for all 71 pools, `base_token_created_at` where the record has it; no pool
  missing). 1 more excluded in the replay (fewer than 2 readings) → **122 replayed**, 21 operator
  pools. 72 of them have no window at all — closed inside the 60-min adoption grace or put on
  HOLD before it ended — so every variant equals the booked result there; 6 more are cut by a
  later HOLD, 1 by a capital change; 21–22 were closed by a non-trailing rule (imposed, Δ 0).
  The decision rests on the 24 live trailing closes + the few earlier fires.
- **Model.** Baseline (live parameters of the day) reproduces 18 of 24 live trailing closes (75 %;
  the 6 misses never fire on the poller ticks — closes decided on a management-cycle reading or on
  ticks the export does not hold). Extension: 20 positions need it; 18 have a fit and a path
  (90 %); fit MAD median 0.28 pp (p75 0.55, max 0.93); BACKERS-SOL and BUBBLE-SOL have neither pool
  ticks nor a usable candle anchor (left out of Σ). Post-close path: 2,269 pool-tick points, 11,128
  candle points (candle → bin anchor MAD median 1.0 bin over 16 positions).
- **Grid** (Δ = variant − booked, ◎, zero fees after the live close; "differ" = |Δ| > ◎0.0005):

| variant | n | differ (pools) | Σ Δ | 90 % CI | w/o top 2 | w/o Fortnite2 | w/o best pool | better / worse | halves | worst | Σ Δ secondary fees | checks 1–8 | verdict |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| V1 2.1 / 1.0 (live today) | 122 | 19 (18) | +0.0328 | −0.193 … +0.277 | −0.0833 | +0.0324 | −0.0823 (QI) | 11 / 8 | +0.015 / +0.018 | −0.097 HIGGS | +0.0328 | PFFFPPFP | not_met |
| V2 2.1 / 2 | 121 | 19 (17) | −0.1468 | −0.316 … +0.022 | −0.2275 | −0.1669 | −0.2086 (MAKERS) | 4 / 15 | −0.145 / −0.001 | −0.067 darwin | −0.0811 | PFFFFFFP | not_met |
| **V3 2.1 / 3 (primary)** | 120 | 18 (16) | **−0.2504** | −0.463 … −0.039 | −0.3403 | −0.2430 | −0.3123 (MAKERS) | **3 / 15** | −0.195 / −0.056 | −0.067 darwin | −0.4887 | PFFFFFFP | **not_met** |
| V4 2.1 / 5 | 120 | 18 (16) | −0.4859 | −0.821 … −0.178 | −0.5942 | −0.4207 | −0.5477 (MAKERS) | 3 / 15 | −0.367 / −0.118 | −0.069 darwin | −0.8525 | PFFFFFFP | not_met |
| V5 2.1 / max(1, ¼ peak) | 121 | 17 (15) | −0.0172 | −0.195 … +0.145 | −0.0979 | −0.0373 | −0.0791 (MAKERS) | 10 / 7 | −0.106 / +0.089 | −0.067 darwin | −0.4164 | PFFFPFFP | not_met |
| V6 8 / 3 | 120 | 19 (17) | −2.0002 | −3.389 … −0.817 | −2.1086 | −1.6048 | −2.0660 (FTR) | 5 / 14 | −0.995 / −1.005 | −0.416 Incognito | −0.4314 | PFFFFFFP | not_met |

- **Verdict: `not_met`.** Checks 1 and 8 pass (n 120, 18 differing positions in 16 pools; model 75 % /
  90 %); every outcome check fails, with the CI of the primary entirely below zero. Why: the live
  trailing closes operator young-token positions while the price is already falling, and it keeps
  falling — in the model the wider variants mostly fire 1–14 min later (median 11 min for V3) at a
  lower figure (16 of 18 extensions end on the variant's own trailing, 2 on the round-trip harvest:
  AUTON +◎0.028, MAKERS +◎0.062). The two Fortnite2 closes that entered the replay: 2uK47GFD
  −◎0.020, 9FFHfjiG +◎0.012; the +29.2 % close (9jwRof7U) was on HOLD earlier in its life, so the
  registered rule cut it (Δ 0). V1 (today's 2.1 / 1.0 against the older 2 / 1.5 closes) is ≈ 0.
  V6 (no trailing until +8 %) loses ◎2.0: positions that never reach +8 % ride into the −15 % stop
  (7 stop-loss exits in the extension).
- **Secondary fee assumption** (the record's lifetime fee per in-range minute, carried into the
  extension): makes every wide variant worse, not better (V3 −◎0.489) — at ~0.2 %/min for the
  hottest pools it lifts the peak and delays the exit into the next dump (Human-SOL DkLan7We: −33 %
  at the 6-h model's crash vs +14.3 % without fees). The assumption is not credible for 6 h of a
  young token and is reported only.
- **Model-free** (`describe`, same period): operator trailing closes on young tokens 28 (straddled
  incl.), median pnl +4.3 %; re-entry into the same pool by the operator ≤ 10 min after 7, ≤ 60 min
  after 12; churn (exit slippage + measured entry cost of the re-entry) ◎0.062 over the 7 (3 with a
  measured entry cost). Post-close market cap (`post_close`), median / positive count:
  young operator +30 min −4.1 % (9 / 28), +60 min −9.9 % (8 / 28), +180 min −17.2 % (8 / 28);
  older-token operator −4.3 / −5.6 / −11.0 % (7 / 25 up at +180); bot trailing closes −1.3 / −3.5 /
  −5.2 % (32 / 92 up at +180). Fortnite2 on 11-29 was the exception, not the pattern.
- **Limits.** n is small (18 differing positions) and the extension is a model: no TVL exit, low
  yield, rug / crash fast paths or operator action in the 6 h; the token side of a re-ranged
  two-sided position is a fitted spot split (MAD ≤ 0.93 pp on the readings it was fitted to, never
  checked out of sample); the slippage ratio is the record's own (0 for some records, so exits can
  be under-costed); the operator's HOLD-then-release positions — where the largest Fortnite2 gain
  sits — are cut by the registered rule; candles are pool-level 1-min OHLCV mapped to bins
  (≈ 1-bin anchor error).

Outcome: per the pass rule, 2.1 / 1.0 stays for operator positions, and "wider trailing for operator
young-token positions" joins the rejected list. Not built, nothing changed in prod.
