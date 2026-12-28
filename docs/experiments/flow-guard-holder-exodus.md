---
id: flow-guard-holder-exodus
config_key: flowGuardShadowMode (capture only; no mode of its own)
status: registered — forward only (0 of 10)
mode: shadow (the existing flow-guard shadow capture)
registered_at: 2026-12-06
enforce_built: false
---

# Flow guard, holder-exodus condition only

## Claim
On a position the operator did not arm, the flow guard's HOLDER-EXODUS would-fire (holders ≤ 95 %
of their confirmed peak on 3 counted readings over ≥ 6 min, corroborated by an on-chain 1 h price
change ≤ −10 %) is followed by a close at a LOWER PnL than the PnL at the would-fire.

## What was known at registration (2026-12-06)
`flow-guard` closed `not_met` today at 15 would-fires (check (c) failed: 9 / 14 closed lower
without the largest contributor). Cut by condition AFTER that data was seen: holder exodus 7
fires, 7 closed lower, Σ −◎3.464; liquidity pull 6 fires, 3 lower, Σ +◎0.880; sell pressure 2,
0 lower, Σ +◎0.212. The 7 holder-exodus fires chose this hypothesis, so they are NOT evidence
for it and are not counted below. All 7 were operator positions in tokens under 3 days old; 5 of
the 7 were later closed by a rule that overrides HOLD (thin-pool hold limit or TVL exit).

## Method (records; nothing is built)
The existing shadow capture, unchanged (`flow_guard_shadow` on the perf record). Population
`bot_and_operator`, rebalance legs out. A record counts when `flow_guard_shadow.condition` is
`holder_exodus`, `first_would_fire_at` ≥ **2026-12-06T02:00:00Z**, and `pnl_pct_at_fire`,
`amount_sol_at_fire` and the final `pnl_pct` are finite. Δ◎ = (`pnl_pct` − `pnl_pct_at_fire`) /
100 × `amount_sol_at_fire` (gross vs gross, as `flow-guard`). Recounted from the daily export.

## Pass rule
Registered 2026-12-06, before any forward record exists.
1. ≥ 10 counted records from ≥ 5 distinct pools — else `insufficient`; reported as insufficient
   on **2027-02-28** if not reached.
2. `met` only if ALL hold:
   (a) at least two thirds closed at a `pnl_pct` lower than `pnl_pct_at_fire`;
   (b) Σ Δ◎ < 0;
   (c) (a) and (b) still hold without the single largest contributor (most negative Δ◎);
   (d) Σ Δ◎ < 0 in each half of the records by would-fire time.

`met` → a PROPOSAL to the operator: a mode that arms only the holder-exodus condition by default
on operator positions — on his word, never automatic. `not_met` → rejected list; the guard stays
a per-position operator tool.

## Known weaknesses (stated at registration)
- Holders are Jupiter's figure, one source; a token whose trading stops makes the guard blind.
- The capture keeps only the FIRST would-fire per position: a position whose first would-fire is
  another condition never counts here, even if holder exodus followed.
- The final PnL of a held position depends on what the operator and the HOLD-overriding rules do
  afterwards (the TVL-exit minimum is $5,000 from 2026-12-06), not on the guard.
- Exit costs are not charged to the would-fire side (gross vs gross); in a collapsing pool the
  sale at the would-fire would have cost several percent.

## Revert rule
None (nothing is built).

## Grading log

### 2026-12-06 — **registered** (registration)
Registered from the by-condition cut of the closed `flow-guard` experiment. 0 forward records.

### 2026-12-14 14:45 WIB (weekly re-evaluation, 1,776-record export) — recount 5 / 10, 3 pools / 5
Pinu ×2 (−◎0.0005, −◎0.215), CALYPSO +◎0.162, CONCENTRIC ×2 (+◎0.009, +◎1.713); Σ +◎1.667, lower 2 / 5.

### 2026-12-28 09:30 WIB (weekly re-evaluation, 1,994-record export) — **not_met** (sample reached: 18 / 10 records, 11 / 5 pools)
Recounted from the export by the registered method. The scoreboard has no counter for this row, so it did not flag it.
(a) closed lower than at the would-fire: 9 / 18 = 50 % (need ≥ 66.7 %) → **FAIL**.
(b) Σ Δ◎ = −6.569 → PASS. (c) without the largest: 8 / 17 = 47 %, Σ −3.460 → **FAIL** (share).
(d) halves +2.570 / −9.138 → **FAIL**.
On the first 10 records by close time: 3 / 10 lower, Σ +2.963 → also not met, so the verdict does not depend on when it is read.
With the two 2099-SOL would-fire readings rescaled to the capital basis: still 9 / 18, Σ −4.275.
**Verdict: not_met** → rejected list; default arming on holder exodus is not proposed. The guard stays a per-position tool.
The later losses are large (GPRO BW3eyjgw −2.379, 2099 XMVj6iFH −3.108, FMM Cx4HAcr7 −3.091), but half the would-fires recovered.
`decisions.json` is left to the daily loop.
