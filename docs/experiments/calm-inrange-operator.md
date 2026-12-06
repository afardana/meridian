---
id: calm-inrange-operator
config_key: null (crashRegimeMode is global today; a per-owner setting for the in-range half does not exist)
status: closed 2026-12-06 — moot (the rule was removed on the operator's instruction)
mode: none (replay only)
registered_at: 2026-12-05
enforce_built: false
---

# The calm-pair crash rule's in-range half on operator positions

## Claim
On positions the OPERATOR opened (adopted by the bot, not on HOLD, profit grace over), a close by
the in-range half of the calm-pair crash rule (`crashRegimeMode=enforce`, reason
`in-range rug (calm regime) …`, family `rug`) ends with LESS SOL than leaving the position open
under the other live rules would have, net of exit costs.

## What was known at registration (2026-12-05)
- Post-mortem of QI-SOL tN9Ln3Cw (operator, ◎1.00, bin step 100; closed 2026-12-04 09:54 WIB at
  −3.34 %, wallet net −◎0.0467): the rule acted as specified (16 bins in 105 s = 9.1 b/min ≥ 6,
  pair noise p95 0 → floor 1, pnl ≤ −3 on two distinct readings). Rough estimate from the pool's
  later ticks: the position would have sat between about −4.4 % and +2 % over the next 3 hours
  (≈ +0.9 % at +180 min); no other rule would have fired. The operator re-opened the pool at
  11:32 WIB and closed that position at +9.19 %.
- Operator, 2026-12-04: "Please help to disable to rug rules for all held positions" — held
  positions are already exempt; the open case is his positions that are not on HOLD.
- Earlier counts in CLAUDE.md (not a grade): 7 `rug`-family closes on operator positions by the
  calm rule to 2026-11-24 netted −◎0.31 with the token higher 3 h later in 5; STONK-SOL 2Nb826ni
  (2026-12-02, bin step 20, −3.46 %, price recovered) led to the bin-step scaling. The rule's
  replay basis (`crash_path_replay.js`, 2026-09-26 / 09-30) was all positions pooled, mostly bot
  deploys: +◎1.12 over 35 days, 9 better / 2 worse.
- Counted today, no outcome computed: 9 operator and 7 bot closes whose reason contains
  "in-range rug (calm regime)" since 2026-09-30.
- No counterfactual figure for any of these closes has been computed except the QI estimate above.

## Method (replay; nothing is built)

**Population.** Closed perf records, closed (`recorded_at`) at or after 2026-09-30T00:00Z (the
30 s violent-persistence version of the rule), `close_reason` containing
`in-range rug (calm regime)`, not a rebalance leg. Primary group: owner operator
(`owner === "operator"`, or no `owner` and `adopted === true`). Bot group: reported separately,
never decides the verdict. Fires that arrive after today count as they close.

**Variant (one).** The same position with the calm rule's in-range half not applied: it stays
open from the live close for a fixed horizon of **6 h**, under the rules below.

**Path and value after the live close.** The extension model of `operator-trailing-young`
(`scripts/replay/operator_trailing_replay.js`), unchanged: active-bin path from any `price_ticks`
row of the same pool, else GeckoTerminal OHLCV (SOL-quoted, 1-minute, else 5- / 15-minute)
anchored on the position's own ticks in the hour before the close; passive bin model on the
record's final `bin_range`, pinned to the close reading and fitted to the position's own ticks
(fit MAD > 1.0 pp → `model_bad`, excluded and counted); a stretch > 15 min with no bin from
either source ends the extension there.

**Rules applied in the extension:** stop loss −15 % (two distinct readings); trailing TP at the
live parameters of the close date, state carried over from the record's confirmed peak
(`peak_pnl_pct`); take-profit 45 %; round-trip harvest; pumped far above (50 bins); OOR below for
60 min. NOT modelled: the in-range rug latch and the crash fast path below the range (a real rug
that continues is left to the −15 % stop in the model — this counts AGAINST the variant), TVL
exit, low yield, max hold, operator or LLM closes, HOLD.

**Fees after the live close:** primary = zero. Secondary (reported) = the record's
`fees_sol_true` / `minutes_in_range` per minute in range. Never mixed.

**Costs.** Exit swap in the variant = the base side the model holds at its exit × the record's own
slippage ratio (`exit_slippage_sol` / (`exit_swap.sol_received` + `exit_slippage_sol`), clamped
0–10 %), else 0.3 %; an all-SOL exit costs nothing. Booked = `amount_sol` × `pnl_pct` / 100 −
`exit_slippage_sol`. Gas cancels. Δ = variant result − booked result, ◎, on `amount_sol`.

**Reported, not in Δ:** operator re-entries into the same pool within 60 min of the close and
their result; the `post_close` mcap change at +30 / 60 / 180 min; each fire's bins, velocity,
noise p95 and bin step.

## Pass rule
Registered 2026-12-05, before any counterfactual was computed (the QI estimate above is the only
figure seen). Operator group, zero fees after the live close. The claim is `met` when ALL hold:
1. ≥ 10 operator fires with a usable path and fit, from ≥ 6 distinct pools, and ≥ 75 % of the
   operator fires are usable — otherwise `insufficient` (below 75 % usable: `invalid_model`).
2. Σ Δ > 0 and the bootstrap 90 % CI lower bound > 0.
3. Σ Δ > 0 without the two largest positive Δ.
4. Fires better ≥ fires worse (|Δ| > ◎0.0005 counts).
5. Tail: at most 1 in 10 fires ends, in the variant, 10 pp of capital or more BELOW its booked
   figure, and the worst single Δ is no larger in size than half of Σ Δ.
6. Σ Δ > 0 in each half of the fires by close time.

Outcomes:
- `met` → a PROPOSAL to the operator: a per-owner mode for the in-range half (operator positions
  log-only), on his word; never an automatic change.
- `not_met` → the rule stays as it is for operator positions; "calm-pair in-range rule off for
  operator positions" joins the rejected list with these numbers. HOLD remains the way to exempt
  a position.
- `insufficient` → wait for more fires; at the report-by date the replay is run on what exists
  and reported as insufficient.

**When.** The replay runs at the first daily run with ≥ 10 operator fires in the export, else at
the report-by date **2027-01-31**. The method is frozen once the replay has run.

## Known weaknesses (stated at registration)
- Small n; the fires cluster in a few pools and weeks.
- The extension cannot see what the operator would have done (he often closes by hand or sets
  HOLD), nor the latch / crash fast paths, nor fees.
- The rule exists for slow grinds; a 6 h horizon may end before a grind completes (check 5 looks
  at the tail inside the horizon only).
- The bin-step scaling of 2026-12-02 changed which fires happen on pools with bin step < 100;
  fires before and after it are pooled.

## Revert rule
None (nothing is built).

## Grading log

### 2026-12-05 — **registered** (registration)
Registered from the QI-SOL tN9Ln3Cw post-mortem (rule acted as specified). 9 operator fires in
the export (need 10); no replay run.

### 2026-12-06 — **closed** (moot; no replay run)
The operator ordered the rug and crash closing rules removed for every position ("please remove rug and crash rules for good"): switched off in prod at 11:27 WIB, code removed the same day. The rule under test no longer exists, so the replay is not run and no verdict is issued (9 operator fires at closing). Recorded in `decisions.json`.
