---
id: tvl-relative-exit
config_key: tvlRelativeExitMode
status: registered
mode: shadow (forward capture from the ship date)
registered_at: 2026-11-27
enforce_built: false
---

# Relative TVL exit (pool TVL under $10K AND at or under 50 % of the position's TVL reference) vs the fixed $10K exit

## Claim
Closing a position on a pool-TVL collapse RELATIVE to that position's own TVL reference — pool
TVL under `tvlFloorExitUsd` ($10,000) AND at or under 50 % of the higher of the entry TVL and the
highest TVL seen since — keeps the protection the fixed $10K TVL exit gives against real
collapses while no longer closing positions in small pools that only dip under $10K and come back.

## What was known at registration (2026-11-27) — exploratory
The study behind this rule is exploratory: its thresholds were chosen on the same cases they were
tested on, so it cannot grade the claim; the test below is forward-only.
- All 6 fires of the live TVL exit so far (MCAT 4.7K → 6.1K, OpenIndex 10.0K → 9.7K, OpenIndex
  6.3K → 5.5K, JIMMY 12.7K → 9.2K, JIMMY 11.7K → 9.3K, PVE 10.4K → 8.2K; entry → fire TVL) were
  operator positions entered at ≤ 1.3× the floor; none was a collapse (TVL ≤ 27 % below entry),
  and only 1 of the 6 pools later died.
- Small pools that dip under $10K mostly come back; real collapses cross $10K far too late
  (FACTORY-SOL 10-10: $42.9K at adoption, first under $10K with the position already at −51 %).
- On 52 small-pool positions (16 collapses) the proposed rule caught 9 collapses with 3 other
  fires, against 16 / 30 for today's rule, and 0 of 8 named false fires.

## Shadow capture (ships with this registration)
`tvlRelativeExitMode` off | **shadow** (no enforce exists; "enforce" reads as shadow and is
logged once). Module `tvl-relative-exit.js`; it closes nothing and changes no field of the live
rule.
- **Reading:** the live rule's own `p.tvl_floor_reading` (Meteora pool-discovery `tvl`, usable
  only when the fetch succeeded for this pool and the value is a finite number ≥ 0), once per
  management cycle.
- **Other liquidity:** at each usable reading, other liquidity = max(0, pool TVL − the position's
  own `total_value_true_usd` (always USD) at THAT reading); the own value is used when it is a
  finite number ≥ 0 and the row's `pnl_quality` is absent or "valid", otherwise nothing is
  subtracted (`own_value_subtracted: false`).
- **Reference (on other liquidity):** `ref_usd` = max(entry reference, the peak of other liquidity
  over the usable readings since this code first evaluated the position); entry reference =
  `entry_tvl` (finite > 0) minus the own value at the first reading that had it (nothing
  subtracted when the own value was unknown then), fixed from then on; `ref_source` entry | peak.
  (Amended 2026-11-27 before capture: the first version subtracted the CURRENT own value from a
  raw peak, so a peak of $12K with own $8K, later own $4K and TVL $6K, read 25 % while other
  liquidity had only halved — 50 % now.)
- **Qualifies:** other liquidity now < $10,000 AND ≤ `tvlRelativeExitPct` (50) % of the reference.
- **Proof:** ≥ `tvlRelativeExitMinReadings` (3) qualifying readings spanning ≥
  `tvlRelativeExitMinMinutes` (30) min; a usable non-qualifying reading resets, an unusable one
  neither counts nor resets, readings < 60 s apart are one, a gap > 45 min between usable readings
  restarts. Then the live rule's on-chain reserve figure minus the own value now, both bars:
  unavailable (incl. a read taking > 5 s) → tried next cycle, disagree → reset, confirmed →
  `would_fire` (first only).
- **Order:** in the management cycle the shadow runs AFTER the fixed rule's decision for the
  position is made and its exit (if any) recorded, detached (never awaited), so it cannot delay
  a close; a reading that changes only `last_at` / the own value is stored at most every 10 min.
- **Fields** (position → perf record): `tvl_relative_exit` = { ref_usd, ref_source, peak_usd (other liquidity),
  entry_ref_usd, entry_own_value_usd, own_value_usd, own_value_subtracted, last_at, streak, would_fire { at, tvl_usd, ref_usd,
  pct_of_ref, chain_tvl_usd, pnl_pct, held, hands_off, readings, span_min, … } };
  `tvl_floor_shadow_compare` = { old_first_ready_at, old_first_ready_pnl_pct, old_closed,
  new_would_fire_at, new_would_fire_pnl_pct } — "old ready" = the live rule's proof completed AND
  its on-chain check agreed, whether or not it then closed (hands-off / shadow mode); `old_closed`
  = the record's close was the live TVL exit's.
- **Logs** (no Telegram): `[TVL_RELATIVE_SHADOW] would-close …` once per position;
  `[TVL_RELATIVE_SHADOW] <pair>: reference $z (entry | peak …)` when a streak starts.

## Pass rule
Registered 2026-11-27, before any capture. Population: records carrying
`tvl_floor_shadow_compare`, bot and operator pooled (`bot_and_operator`).

Capture until 21 days have passed AND ≥ 10 positions exist where the two rules DISAGREE (old
ready and new not, or new would-fire and old not), or 90 days (2027-02-25), whichever first.

`met` requires all of:
1. Among positions where the old rule was ready and the new one never fired, the position's PnL
   60 min after the old-ready time is at or above the old-ready PnL in ≥ 60 % of cases AND the
   sum of the differences is ≥ 0. The 60-min PnL comes from `price_ticks`; when the position
   closed within 60 min of the old-ready time (by any path), its close PnL (`pnl_pct`) is used
   instead. **Minimum: ≥ 5 gradeable cases** (old ready, new never fired, a 60-min-later PnL
   available); with fewer the verdict is `insufficient` — and at the 90-day arm the experiment
   is closed as `insufficient`, never `met`.
2. Every position that ended ≤ −30 % and on which the old rule was ready was also caught by the
   new rule, each at a PnL no more than 10 pp worse than the old-ready PnL, OR was closed earlier
   by another rule — meaning closed by something other than the fixed TVL exit (another rule or
   by hand) **within 60 min of the old-ready time, or at a PnL no more than 10 pp under the
   old-ready PnL**. Otherwise the case FAILS (the new rule missed a collapse the old one would
   have cut). With no such position the check is reported as "no cases"; that does not by itself
   block `met`.
3. The new rule fired on at most 1 position that ended above its would-fire PnL by more than
   10 pp.

`met` → a proposal to the operator to replace the fixed rule (`build_enforce`-style; never
automatic). `not_met` → the fixed rule stays and the idea is listed as rejected.

**Confound:** a position the OLD rule closes stops existing, so the new rule cannot be observed on
it after that point. `old_closed` is recorded and such positions are treated as "old ready, new
unknown": excluded from check 1's numerator and denominator; in check 2 an old-closed position
the new rule had not fired on is "unknown". Implemented: the grader excludes / flags them; it does
NOT look for ticks of another position in the same pool. When grading by hand, such a case may be
included only if ticks from another position in the same pool cover the next 60 min — say so in
the grading log.

**Grader** (`scripts/experiments/definitions.js` id `tvl-relative-exit`, `lib.js`
`gradeTvlRelative`): counts the disagreements, answers check 1 from the record where the position
closed within 60 min of old-ready, holds the verdict at `insufficient` with fewer than 5
gradeable check-1 cases (`closed_insufficient` at the 90-day arm), and at `insufficient`
("graded by hand from price_ticks") while any check-1 case or check-2 unknown needs ticks; those
are graded by hand from `price_ticks` and logged below.

## Revert rule
None — no enforce path exists.

## Grading log

### 2026-11-27 — **registered** (registration)
(none yet — forward capture starts with the deploy)

### 2026-11-27 — amended before capture (independent review of 2c64f5c)
Before any record existed: reference tracked on other liquidity (own value at each reading);
check 1 minimum of 5 gradeable cases (90-day arm with fewer → closed as `insufficient`); check 2
"closed earlier" bounded to ≤ 60 min after old-ready or ≤ 10 pp under the old-ready PnL, else a
fail; check 2 with no cases reported as such; shadow moved after the fixed rule's decision,
detached, on-chain read capped at 5 s; write throttle. The pass rule is frozen from here.

### 2026-11-28 — note: the live rule changed (pass rule unchanged)
From 2026-11-28 the live TVL exit no longer closes on TVL alone: a distress gate
(`tvlFloorExitDistressMode`, default enforce; `tvl-floor-distress.js`, registered as
[tvl-exit-distress](tvl-exit-distress.md)) also requires a loss ≤ −10 % or heavy selling with the
price falling on its own N readings over M minutes. For this experiment: `old_first_ready_at`
still marks the TVL-only proof (TVL streak complete + on-chain agree — `noteTvlFloorReadyForShadow`
is called before hands-off and before the gate, unchanged), so "old ready" keeps its meaning;
`old_closed` now means the record was closed by the live TVL exit UNDER the distress gate. A
position whose old-ready proof the gate held back stays open, so from this date fewer old-ready
cases are confounded by an old close. Records before / after 2026-11-28 should be reported
separately. The pass rule above is not edited.

### 2026-12-01 — count reached, time condition not yet (daily run)
10 positions with a disagreement (all operator positions, all "old rule ready, new rule never fired";
0 "new fired, old not"; 4 more where both agree), so the count half of the capture rule is met on
day 4. The rule needs 21 days AND the count: capture continues to **2026-12-18**. Nothing is graded
before that date. State of the checks for orientation only (not a verdict): check 1 has 5 gradeable
cases (5 more were closed by the old rule and are excluded), 2 answered by the close PnL (1 at or
above the old-ready PnL) and 3 that need `price_ticks`; check 2 has one ≤ −30 % case (Fortnite2
3gXtmFW3), closed by the old rule before the new one could fire — graded by hand at the decision
date; check 3 lists one recovered position (Fortnite2 9jwRof7U). The ten cases come from two
tokens on two days: five on 2026-11-28 (WLFI ×4, Snowball; four closed by the old rule, before or
on the day the distress gate shipped) and five on 2026-11-29 (all Fortnite2; one closed by the old
rule). Report the periods separately as noted above.

### 2026-12-01 — data-reading note (not a change to the rule)
`price_ticks` poller rows are deduped from the deploy of efficiency change P5 (2026-12-01): the table
is a step function (a value holds from a row until the next row of that position; heartbeats ≤ 60 s
apart; each run's last two readings are stored). Check 1's "PnL 60 min after the old-ready time" is read
as the **latest row at or before** old-ready + 60 min of that position (not the first row at or after
it, which on a deduped series is the next change or heartbeat). A gap over 3 min between that row and
the time means no reading was taken then, as on the full series — such a case is handled as before
(close PnL when it closed within 60 min, else not gradeable from ticks).

### 2026-12-06 — data-reading note: the shared bar moved to $5,000 (operator config change)
The operator set `tvlFloorExitUsd` to 5000 in prod on 2026-12-06 07:06 WIB (was the $10,000 default). This shadow's first bar (other liquidity < `tvlFloorExitUsd`) and the old rule's "ready" moment both read that key, so from this time a disagreement is measured on a $5,000 bar. The pass rule is unchanged; report would-fires and old-ready moments before and after 2026-12-06T00:06Z separately and do not pool them in checks 1–3 without saying so. Capture still runs to 2026-12-18.

### 2026-12-14 14:45 WIB (weekly re-evaluation, 1,776-record export) — insufficient; **21-day minimum reached 2026-12-18**
27 disagreements (need 10), day 17 of 21. Check 1: 15 gradeable cases (6 answered by the close PnL, 4 at/above;
9 need price_ticks, graded by hand at the decision). Check 2: 3 positions ≤ −30 % with the old rule ready, all
closed by the old rule before the new one fired (unknown). Check 3: 1 (Fortnite2 16.87 → 29.15 %) — at the limit.

### 2026-12-18 09:30 WIB — decision date reached (21 days, 27 disagreements); graded by hand, registered rule only
Population as the grader: 15 check-1 cases (12 more closed by the old rule, excluded), 3 check-2 cases ≤ −30 %, 5 would-fires.
- **Check 1 — PASS.** 11 / 15 at or above the old-ready PnL 60 min later (73 %), Σ +87.41 pp. Six answered by the close PnL
  (4 at/above, Σ +31.60), nine from `price_ticks` (latest poller row ≤ 1 min before old-ready + 60 min in every case).
  Split as the 12-06 note requires: before 2026-12-06T00:06Z 7 cases, 4 at/above (57 %, under the 60 % bar), Σ +49.91;
  after 8 cases, 7 at/above (87.5 %), Σ +37.50. The check is defined on all cases; the earlier period alone would not pass.
  Ten of the fifteen cases come from two tokens (Fortnite2 ×4, CONCENTRIC ×6).
- **Check 2 — 3 unknown, 0 caught, 0 failed.** All three were closed by the fixed TVL exit before the new rule fired:
  Fortnite2 3gXtmFW3 (no new-rule streak; a sibling position's ticks cover only 02:22–03:37, i.e. not the first 13 min,
  and they are its own PnL), BUFFETT GBucwDoQ (new-rule streak since 03:27, earliest fire ≈ 03:57; nothing covers the
  window), EET FM34tCS1 (streak since 00:45, earliest fire ≈ 01:15; post-close tracking starts 05:07; its −55.95 % is the
  cache-fallback figure on the same-range re-deposit basis — its last live tick read −29.09 %, so on the live basis it may
  not be a ≤ −30 % case at all). Per the Confound section these are "unknown"; the ticks needed to resolve them do not exist.
- **Check 3 — PASS** (1 case, at the limit: Fortnite2 9jwRof7U 16.87 → 29.15 %).

**Verdict: insufficient — checks 1 and 3 pass; check 2 cannot be established.** The Confound section classes an
old-closed ≤ −30 % case as "unknown" and the grader holds `insufficient` while any is unresolved (reading A). Reading B
(unknown does not block) would give `met` → a proposal only. Which reading applies is put to the operator; nothing changed.
Capture continues (90-day arm 2027-02-25). Since 2026-11-28/29 the distress and liquidity gates hold the old rule back on
most thin-pool readings, so a future collapse is more likely to reach the new rule before the old one closes it — that is
the only way check 2 can resolve.

### 2026-12-20 — hand reconstruction of check 2's three unknown cases (operator request; decides nothing by itself)
Read-only replay of the shadow rule on pool-level readings taken AFTER each close (3-min cycles, other liquidity =
pool TVL, the record's stored `ref_usd`; position PnL scaled by the active bin from the close, all three were entirely
below their range; on-chain agreement assumed from the API figure). Working files: session scratchpad `tvlrel/`.
- **Fortnite2-SOL 3gXtmFW3** (old-ready 02:09:02Z at −33.95 %; ref $15,813 → 50 % = $7,907; no streak at the close):
  `lane_paper_ticks` of the same pool (~45 s, 01:50–07:30Z): TVL under $7,907 from 02:11:47 and never back above;
  would-fire ≈ 02:42–02:46Z at bins −581…−583 (close bin −612) → estimated PnL −10 … −15 %. **Caught** (≈ 20 pp better).
- **BUFFETT-SOL GBucwDoQ** (TVL exit, not the hold limit; old-ready 03:33:01Z at −40.25 %; ref $37,075; streak 5 readings
  since 03:27:00 at 21.6 % of ref → earliest fire ≈ 03:57Z): no TVL reading after the close; bin known to 03:48:44Z,
  mcap −18 % / −27 % at +30 / +60 min. Bound only (no deposits, no ≥ 24 % spike in 03:48–03:57): TVL ≤ ~$8.9k API /
  ~$9.7k on-chain, under the $10k bar; PnL ≈ −38 % (band −31 … −43 %), at worst 2.9 pp under old-ready. **Likely caught —
  not measured.**
- **EET-SOL FM34tCS1** (bar $5,000; old-ready 00:54:00Z at −29.24 % on the live basis; ref $18,786; streak 6 readings
  since 00:45:00 at 11 % of ref → earliest fire ≈ 01:15Z): `lane_paper_ticks` 00:30–05:14Z then `post_close_ticks`:
  TVL $1,270–2,190 throughout; would-fire ≈ 01:15Z at bins −745…−742 → −29.5 … −28.9 % live (−56.8 … −55.5 % on
  capital). **Caught** (within ≈ 0.3 pp). Note: on the live basis EET is not a ≤ −30 % case; it enters check 2 through the
  record's capital-basis −55.95 % (the same-range re-deposit basis issue of 2026-12-06).
**Reading under the registered wording:** the Confound section admits an old-closed case only with "ticks from another
position in the same pool". Strict: lane ticks are pool-level readings, not another position's ticks → 3 unknown, as
before. Admitting pool-level lane data: 2 caught, 1 unknown (BUFFETT). Accepting the bound too: 3 caught. No reading
gives a failed case. Weaknesses: the post-close path includes our own exit swap and the operator's later re-opens
(Fortnite2); cycle phase and on-chain agreement are assumed; PnL is a bin scaling that ignores fees; BUFFETT is
unobserved 03:48–03:57Z. **Verdict unchanged (insufficient) until the operator rules on which reading applies.**

### 2026-12-28 09:30 WIB (weekly re-evaluation, 1,994-record export) — **not_met on the pooled population: check 3 fails, confirmed on ticks**
31 disagreements, day 31. Hand grade of the cases added since 12-18:
- **Check 1 — PASS.** One new gradeable case (BAWK 4Ca6YPQr, closed 58 min after old-ready, 0.22 vs 0.22 %): 12 / 16 at or above, Σ +87.41 pp.
- **Check 2 — still open.** Six cases ≤ −30 %: 2099 8gWwhb4R caught (both rules in the same cycle), five unknown (the three of 12-18 plus
  GPRO BW3eyjgw and 2099 XMVj6iFH, closed by the old rule in the cycle it became ready).
- **Check 3 — FAIL** (at most 1 allowed). Fortnite2 9jwRof7U 16.87 → 29.15 %, and GPRO 2PYkS2Sb −12.24 → +1.56 %. The GPRO case is real on
  ticks: −12.24 at 08:12:21Z, +0.86 at 09:08:56Z, high +2.82 at 09:15:21Z. The grader's third case, 2099 8gWwhb4R (−60.06 → −49.06), is a
  booking difference (cache fallback), not a recovery; the check fails without it.
Check 3 fails whichever reading of the Confound rule applies to check 2, so that open question no longer decides the verdict.
Periods, as the 12-06 note requires: one check-3 case on the $10,000 bar and one after it (the bar was lowered several times, $1,000 now).
Split by period each has one, within the limit; the registered rule is written on the whole population, and that is what is graded.
The grader still prints `insufficient` because checks 1 and 2 need hand grading. Closing it (`decisions.json`) is for the operator or the
daily loop.
