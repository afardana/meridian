---
id: hold-stop-25
config_key: holdThinPoolTvlUsd (existing key; no new code path)
status: registered (forward-only; no forward data yet)
mode: none (replay only)
registered_at: 2026-11-25
enforce_built: false
---

# Hold stop at −25 % on every held position (the thin-pool hold limit without its TVL bar)

## Claim
Extending the −25 % hold limit to every held position — not only positions in pools whose entry
TVL was under `holdThinPoolTvlUsd` ($100k) — ends with more SOL than the indefinite hold.

## Why this is a second look at a rejected idea
"Loss floor on held positions" was rejected on 2026-10-02 (58 held positions: actual −0.17 SOL;
a −20 % floor −0.26, a −30 % floor −0.89; half the breaches recovered). The thin-pool hold limit
study of 2026-10-11 found that on pools with entry TVL ≥ $100k any such limit loses (CRAWL-SOL was
cut at −29 % and finished +66 %); that is why the shipped limit has a TVL bar.

New since then: the 2026-11-25 managed-hold replay ([managed-hold-trailing](managed-hold-trailing.md))
reported a secondary row, "stop −25 alone", over its 65-position verdict set: 30 fires, Σ Δ
◎+2.7034, ◎+4.1515 without the largest, 21 better / 9 worse, halves ◎−0.0771 / ◎+2.7805, worst
single Δ ◎−1.4480. That is a post-hoc look at data that was already SEEN, so it cannot grade this
claim. The test below is forward-only.

The thin-pool hold limit (`holdThinPoolLimitMode`, enforce in prod since 2026-11-24) already closes
a held position with entry TVL under $100k at −25 %. The only NEW population is held positions
where that live limit does not apply.

### Context — seen data, not part of the verdict
The 30 "stop −25 alone" fires of the 2026-11-25 replay, split by the entry TVL on the position's
perf record (one record per position, joined on the position address against the export of
2026-11-25):

| entry TVL | fires | Σ Δ ◎ | better / worse |
|---|---|---|---|
| under $100k (the live limit covers these today) | 15 | +3.5018 | 13 / 2 |
| $100k or more | 13 | −0.5494 | 7 / 6 |
| unknown (no entry TVL on the record) | 2 | −0.2490 | 1 / 1 |
| all | 30 | +2.7034 | 21 / 9 |

The whole of the replay's gain comes from positions the live limit already covers; on the new
population (≥ $100k or unknown, 15 fires) the seen data reads Σ Δ ◎−0.7984, 8 better / 7 worse
(largest negative OTC-SOL −◎1.4480). This is consistent with the 2026-10-11 finding and is the
reason the claim is tested forward before anything changes.

## Method (forward replay; nothing is built)
- **Population:** positions (bot or operator) that were on HOLD at any time, with the hold
  starting on or after 2026-11-26 00:00 WIB, closed, with a tick path covering the hold, and to
  which the live thin-pool limit did NOT apply during the hold. Each position is listed with the
  reason the live limit did not apply: entry TVL ≥ `holdThinPoolTvlUsd`; entry TVL unknown;
  exempted by the operator (`hold_thin_limit_exempt`); or `holdThinPoolLimitMode` not `enforce`
  at the time.
- **Basis:** SOL; each reading's percent is on the capital in the position at that reading. Held
  positions are capital-synced and re-range-synced since 2026-11-25, so the stored percent can be
  used from then on, but every position is checked: one whose basis cannot be established for the
  hold is excluded and listed with the reason.
- **Rule simulated from the hold start:** the shipped thin-pool hold limit's own proof
  (`hold-thin-limit.js`) at −25 % with the TVL bar removed — a streak starts only on a reading
  whose drop from the last usable reading above the limit the price move explains (the plausible
  crossing test, 5 pp slack); it fires after ≥ 2 distinct valuations (an unchanged one counts again
  after 30 s) and ≥ 60 s with every usable reading at or under the limit (one above resets; a pause
  over 3 min starts over). A hold released before a fire ends the simulation (no difference for
  that position).
- **Result of a fire:** that reading, less 1.5 % of the base side then held (0.75 % of capital when
  the base side is unknown). Capital is idle afterwards — no re-entry is credited, and capital the
  operator added after the simulated exit is not in the managed figure.
- **Δ per position** = managed SOL − actual final SOL (`pnl_sol_net`, else `pnl_sol`).
- **Reported beside it, descriptive only:** held positions the LIVE thin-pool limit closed in the
  same period (count, close pnl, post-close probe at +60 / +180 min), and the same simulation at
  −20 % and −30 %.

## Pass rule
Registered 2026-11-25, before any forward data exists.
1. ≥ 10 positions on which the rule fires — else `insufficient`. There is no forced verdict date;
   the count is reported to the operator on 2027-02-28.
2. Σ Δ > 0 SOL, and > 0 without the largest |Δ|.
3. Positions better > positions worse.
4. Σ Δ > 0 in each half of the fires by hold-start time.
5. The worst single Δ is no larger in size than half of Σ Δ.
6. Check 2 still holds when positions with a top-up after the simulated exit are left out.

Drop clause: at ≥ 10 fires with Σ Δ ≤ 0 → `not_met`; the 2026-10-02 and 2026-10-11 rejections
stand and the idea is not looked at again without new evidence.

`met` → an operator decision in the session: the existing key `holdThinPoolTvlUsd` could be raised
so the live limit covers every held position with a known entry TVL (no new code). Nothing changes
automatically, and HOLD itself is never changed by the grader.

## Revert rule
None while it is a replay. If the operator later raises the key, the same replay is re-run on the
fires since the change, and early exits outnumbering good exits over ≥ 8 scored fires (post-close
probes) is reported for a revert decision.

## Grading log

### 2026-11-25 — **registered** (registration)
(none yet — forward-only; first count due with the 14-day re-check)

### 2026-12-01 — data-reading note (not a change to the rule)
`price_ticks` poller rows are deduped from the deploy of efficiency change P5 (2026-12-01): a run of
identical readings is stored as its first reading, heartbeats ≤ 60 s apart and its last two readings
(`scripts/replay/README.md`, "Reading price_ticks … since 2026-12-01"). For this replay: "a pause over
3 min starts over" — unchanged, a gap over 3 min between rows of a position is still a real pause; "an
unchanged valuation counts again after 30 s" — the repeats are not stored, so rebuild the readings with
`fillSteadyGaps` (db/tick-dedupe.js) before simulating the proof on holds after that date.

### 2026-12-10 — forward re-run (export 2026-12-10 09:15 WIB, 1,660 records) — **not_met**
Hold starts from `position_events` (`hold` / `resume`, ≥ 2026-11-25 17:00Z), closed, joined to the last
perf record; poller ticks from `price_ticks` (`fillSteadyGaps`, cadence 5 s) through the shipped
`advanceHoldThinLimit` (−25 %, 60 s, bin step from the record, ref null at the hold start, key
pnl|bin|price). Check of the replay: it reproduces all 5 live limit closes of the period to the reading
and fires on none of the 5 other covered holds. "Live limit did not apply" taken literally, from prod
state and VM logs: entry TVL ≥ $100k (11); operator exempt (10, mapped pair + time → position);
hands-off (1); young-token exemption (live from 2026-11-28, log-only — not in the registered list, but the
limit did not apply); `holdThinPoolLimitMode` off from 2026-12-02 01:50Z (every thin hold after that).
A fire inside a still-covered part would have been a live close, so each window is simulated from its
hold start. **68 qualifying holds**, 1 excluded for basis (EET-SOL FM34tCS1: stored % on the doubled gross
deposits of a same-range re-deposit, −29 % vs −56 % booked); 67 graded, **14 fires**. Cost: base side
= whole position at every fire (`position_liquidity_ticks` liq_y 0) → 1.5 % of value. Δ = managed −
`pnl_sol_net`; capital = the record's percent base, the value before any later top-up.

| pair | pos | entry TVL | hold start (Z) | fire (Z) | fire % | final % | Δ ◎ |
|---|---|---|---|---|---|---|---|
| FIONA-SOL | 3jyL5hyk | 114.6k | 11-26 23:42 | 11-29 15:36 | −26.30 | −48.38 | +0.8532 |
| WINSTON-SOL | 2MFT8j5w | 22.2k | 11-27 14:45 | 11-27 15:06 | −31.52 | +17.85 | −1.1908 (top-up after) |
| Snowball-SOL | UzWyKKJ2 | 41.2k | 11-28 02:27 | 11-28 10:26 | −25.25 | +11.09 | −0.4576 |
| JIMMY-SOL | 6rc5ij9j | 49.3k | 11-28 13:31 | 11-29 05:17 | −26.10 | −26.13 | −0.0205 |
| Fortnite2-SOL | 3gXtmFW3 | 11.8k | 11-29 01:32 | 11-29 02:02 | −26.30 | −33.99 | +0.1011 |
| INFINITE-SOL | 5JWbMYAz | 24.7k | 11-30 17:01 | 11-30 17:32 | −26.92 | +16.76 | −1.2277 |
| BUFFETT-SOL | GBucwDoQ | 35.8k | 12-02 01:52 | 12-02 03:11 | −32.27 | −30.56 | −0.0270 |
| Warren-SOL | 47to7pwh | 148.8k | 12-02 08:23 | 12-02 10:25 | −31.23 | −24.06 | −0.1083 |
| Jellykit-SOL | HNkxvx6K | 24.0k | 12-02 13:22 | 12-02 16:05 | −30.99 | +15.28 | −1.4637 |
| Jesus-SOL | 4d8rbvBQ | 48.5k | 12-04 12:04 | 12-04 12:38 | −26.33 | +45.81 | −1.8139 |
| P=NIS-SOL | 7NwR5EC3 | 53.1k | 12-05 02:10 | 12-05 02:51 | −28.13 | −26.59 | +0.6842 (top-up after) |
| Jesus-SOL | goRhWhEw | 29.4k | 12-05 05:26 | 12-05 16:06 | −26.73 | −26.73 | −0.0184 |
| Pinu-SOL | B1ohDRX7 | 15.9k | 12-06 06:42 | 12-06 08:54 | −34.13 | −28.60 | −0.1088 |
| TWO-SOL | BjQhMMwv | 7.7k | 12-09 16:08 | 12-09 16:10 | −36.59 | −42.14 | +0.2539 |

Checks: (1) 14 ≥ 10 ✓; (2) Σ Δ ◎−4.5443 ✗, without the largest (Jesus 4d8rbvBQ) ◎−2.7304 ✗; (3) 4 better
/ 10 worse ✗; (4) halves ◎−1.9693 / ◎−2.5750 ✗; (5) worst ◎−1.8139 > ½ Σ ✗; (6) without the two
top-up-after positions Σ ◎−4.0377, ◎−2.2238 without the largest ✗. Drop clause applies (≥ 10 fires,
Σ Δ ≤ 0): the 2026-10-02 / 2026-10-11 rejections stand; not looked at again without new evidence.
Robust to the exclusion (EET at a rescaled basis would add ≈ ◎+0.9). Descriptive: −20 % 16 fires Σ
◎−2.4934 (9 / 7); −30 % 10 fires Σ ◎−3.5201 (3 / 7). Live limit closes in the period (5; post-close mcap
+60 / +180 min): Snowball Bnm46T7f −31.68 % (+11.3 / +16.4 %), MoonBoy EbcXot25 −29.52 (+34.1 / +46.5),
FIONA 9e3B5Pna −26.41 (+8.0 / +10.2), JIMMY FwXvtLC1 −28.43 (−16.8 / −18.1), BUFFETT 2yH7mnWA −31.08
(+1.8 / −57.0). No action (`not_met` → nothing changes; `holdThinPoolTvlUsd` untouched).
Scripts: session scratchpad `hs25/` (`sim.mjs`, `delta.mjs`).
