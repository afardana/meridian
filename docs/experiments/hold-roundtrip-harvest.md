---
id: hold-roundtrip-harvest
config_key: null
status: not_met
mode: none (replay only)
registered_at: 2026-12-02
enforce_built: false
---

# Round-trip harvest also on HOLD and inside the profit grace

## Claim
The round-trip harvest (`evaluateRoundTripHarvest`, state.js: active bin ≥ `roundTripMinBinsAbove`
5 past the upper bin, pnl ≥ `roundTripMinPnlPct` 1.0 %, pnl within `roundTripFrozenEpsilonPct`
0.05 pp across the last `roundTripFrozenTicks` 6 readings) should also run on positions that are on
HOLD (the evaluator does not run there) and inside an adoption / straddle profit grace (the
evaluator suppresses it there): closing at the FIRST moment the rule's own conditions hold beats
what actually happened to those positions.

## Origin (seen before registration — not counted)
Warren-SOL `HeNB35Ja…` (operator, ◎1.3847, 2026-12-02): adopted at the top of its range, held
twice, closed by the harvest 37 s after the operator released the second hold, at +20.25 %. This
position is reported in the study but EXCLUDED from the verdict set (it prompted the hypothesis).
Only the Warren position's data and the shape of the tables were looked at before this file was
written; no historical position was cut.

## How this differs from rejected ideas
- *Trailing on held positions* / *managed-hold-trailing* (not met 2026-10-02, 2026-11-25): those
  close on a DROP from a peak while the position still holds base tokens (pays the exit swap, cuts
  recoveries). This harvest closes only in a state where the position is provably all SOL above
  its range with a frozen pnl — no swap, no inventory at risk at that moment.
- *Loss floor on held positions*: a harvest only ever closes a win (pnl ≥ 1 %).
- *Sub-1 % frozen harvest* (2026-11-08): about lowering `roundTripMinPnlPct`; here the thresholds
  are unchanged and only the blocked situations are added.
- *Hold-age alert*: time-based alert on held positions; not a state-based close.

## Method (replay on stored ticks; nothing is built)
- **Population:** every position with a performance record closed ≥ 2026-09-26T00:00Z, bot or
  operator, not a rebalance leg, with poller rows in `price_ticks`. One unit per position.
- **Range:** the range in force at each reading is rebuilt from `position_events`
  (`rebalance_external` previous → new, `straddle` new `bin_range`) back from the final range in
  `positions`. Readings whose range cannot be established (before a straddle with no earlier
  range event) are unusable. Positions with `in_place_rerange_count` > 0 (a re-range with no event)
  or any `capital_change_external` event are excluded (percent basis not comparable to the
  record's capital); re-ranged / straddled positions are used only from 2026-10-04 on (capital
  basis fix of 2026-10-03). State the excluded counts.
- **Readings:** poller rows with a pnl and an active bin. Rows from 2026-12-01T00:00Z on are run
  -deduped and are rebuilt with `fillSteadyGaps(rows, { cadenceMs: 5000 })` (production cadence);
  earlier rows are every reading. pnl rounded to 2 dp as the live ring does.
- **Qualifying state at reading i:** active bin − range upper ≥ 5, pnl_i ≥ 1.00, and readings
  i−5 … i all within 0.05 pp of pnl_i. (Approximation: the live ring also holds management-cycle
  readings and is frozen on HOLD; the stored poller series is used as if the evaluator had run on
  every poller reading.)
- **Blocked:** the reading is inside a HOLD interval (`hold` → next `resume` / close) → class H;
  else inside a profit grace (adoption: `adopted_at` … +60 min; straddle: `straddle` event …
  +60 min; either ended early by a `grace_release` event) → class G. The FIRST qualifying reading
  of the position decides its class: blocked → H or G; not blocked → R (the rule could act).
- **Measure (H, G):** Δ◎ = (pnl at the first blocked qualifying reading − record `pnl_pct`) / 100
  × record `amount_sol`; positive = harvesting there would have been better. Gross on both sides
  (the harvest pays no exit swap, the actual close may have — so gross is conservative for the
  claim; Δ on `pnl_sol_net` reported beside it). Also: minutes from that reading to the close,
  max further gain and max drawdown of pnl after it, how the position ended (exit family).
- **Reconciliation:** a position whose last reading differs from the record `pnl_pct` by more
  than 3 pp is excluded as not reconciling (listed).
- **R (reference, descriptive only):** for harvests closed to cash, whether the pool price came
  back into the old range within 1 / 3 / 6 h and how deep (bins under the upper edge at the low),
  from GeckoTerminal 1-minute candles calibrated to the last active bin; the price-only value of
  "had stayed in place" (uniform SOL across the range, fees excluded) at +1 / +3 / +6 h vs the
  booked harvest. Harvests that became straddles: record `pnl_pct` vs the harvest pnl.

## Pass rule
Registered 2026-12-02, before any historical position was cut.
1. n ≥ 12 positions in H ∪ G (Warren excluded) — else `insufficient` (numbers reported as
   exploratory).
2. Σ Δ◎ > 0.
3. Σ Δ◎ > 0 without the single largest Δ (by size).
4. Positions better ≥ 1.5 × positions worse (|Δ| ≤ ◎0.0005 = tie, counted in neither).
5. The worst single case (most negative Δ) is no larger in size than ½ Σ Δ◎.
6. Σ Δ◎ > 0 in both halves of H ∪ G split by the time of the qualifying reading.

`met` → a proposal to the operator for a LOG-ONLY stage (a would-harvest stamp on held / in-grace
positions), never an automatic change. Anything else → no change; numbers recorded here.

## Drop rule
`not_met` at n ≥ 12 closes the idea (re-opening needs a new registration).

## Not covered
- Fee income after the simulated harvest is lost in the counterfactual by construction (the
  harvest closes); fee income the real position earned after the moment is inside its record.
- The live confirmation (2 valuations) and the close latency (~5 s) are not modelled; the pnl is
  frozen in that state, so the error is small.
- A harvest in prod may become a straddle (trend gate); the counterfactual is always cash.
- Operator top-ups / withdrawals after the moment (positions with capital events excluded).

## Revert rule
None — no enforce path exists.

## Grading log

### 2026-12-02 — **not_met** (replay, 31 positions; report `docs/research/2026-12-02-roundtrip-on-hold-study.md`)
- Reconstruction: 235 positions read tick by tick (821,793 poller rows); excluded 34 with a capital
  change, 10 re-ranged before 10-04. Fidelity on positions where the rule could act (R, 92): 90 ended
  as a harvest, median 0.66 min after the reconstructed first qualifying reading, median |pnl there −
  record| 0.01 pp.
- Blocked at the first qualifying reading: H 10, G 24 → verdict set 31 (Warren excluded as origin;
  SNDK-SOL 09-27 and JIMMY-SOL 11-24 excluded, last reading 9.4 / 11.8 pp from the record).
  1. n ≥ 12: PASS (31: H 7, G 24)
  2. Σ Δ◎ > 0: PASS (◎+2.1999; net basis ◎+2.2900)
  3. > 0 without the largest (FACTORY-SOL ◎+1.1196): PASS (◎+1.0803)
  4. better ≥ 1.5 × worse: **FAIL** (8 / 18, 5 ties)
  5. |worst| ≤ ½ Σ: PASS (ART-SOL ◎−0.1519)
  6. both halves > 0: **FAIL** (◎−0.1459 / ◎+2.3458, split 2026-10-10 13:37Z)
- Context: median Δ ◎−0.0008; without FACTORY and Snowball-SOL 3 ◎ (◎+1.1111, thin-pool limit
  −31.68 %) Σ ◎−0.031. The gain is two fall-throughs of the whole range; in the typical case the
  hold / grace earned a little more. H alone 7: Σ ◎+1.242, 4 / 3. G alone 24: Σ ◎+0.958, 4 / 15.
- Decision: not met → no change; the idea is closed (re-opening needs a new registration). A
  narrower idea the data points at (close a blocked, once-harvestable position only after the price
  falls through most of the range) would be a stop on held positions — the rejected family — and was
  not tested.
