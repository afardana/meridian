---
id: hold-limit-bounce-exit
config_key: none (replay only; nothing is built)
status: registered (replay; pass rule written before any data was cut)
mode: none (replay only)
registered_at: 2026-11-29
enforce_built: false
---

# Thin-pool hold limit: execute the close on a bounce, not on the proving reading

## Claim
When the thin-pool hold limit's proof completes (PnL at or under −25 % for 60 s on a held
position in a thin pool), waiting for the first bounce before closing — with a time limit and a
hard floor — ends with more SOL than closing on the proving reading.

## Why (operator request 2026-11-29: "use whatever lesson learned, from X, or otherwise")
- The last three hold-override closes all landed well under their line, at or near a local low:
  MoonBoy-SOL EbcXot25 −29.52 % (token mcap +34 % / +46 % at +60 / +180 min), Snowball-SOL Bnm46T7f
  −31.68 % (+11 % / +16 %), Fortnite2-SOL 3gXtmFW3 (TVL exit) −34 % with the pool 22 bins higher
  ten minutes later.
- X, read 2026-07-16 and 2026-11-23 (memory notes): EvilPanda — "exit only on a green candle
  (except known rugs)"; yunus — stop "only after a bounce".
- Our stop-loss probes (bot, 37 closes): median +5 % at 3 h, 26 of 37 above the exit — but median
  −27 % at 24 h. A bounce is common and short; that is what this variant tries to use.

Not a re-test of a rejected idea: "Loss floor on held positions" (2026-10-02) and "Trailing on
held positions" are about WHETHER to close; this is about WHEN to execute a close the live rule
has already decided. The TWAP wick guard defers on one outlier reading; it does not wait for a
bounce.

## Method (replay; read-only)
- **Population:** every position (bot or operator) that was on HOLD in a pool with entry TVL under
  $100,000 and on whose tick path the SHIPPED limit's proof completes (hold-thin-limit.js: a streak
  that starts on a reading the price move explains, ≥ 2 distinct valuations, ≥ 60 s, every usable
  reading at or under −25 %) — whether or not the live rule closed it there (the limit was off in
  prod 2026-10-17 → 11-24; young-token and operator exemptions since 11-11 / 11-28 leave
  would-fires open). Hold start on or after 2026-10-03 (capital-basis fix); a position whose
  percent basis cannot be established is excluded and listed with the reason. One case per
  position: its FIRST proof.
- **Fire reading:** time t_f, PnL_f, active bin b_f.
- **Primary variant (fixed now):** do not close at t_f. Track the lowest active bin since t_f.
  Close at the first usable reading where the price is ≥ 5 % above that low (bins: ceil(5 % ÷ bin
  step)), or at the first reading at or after t_f + 30 min, or at once on a reading with PnL ≤
  PnL_f − 15 pp (hard floor), whichever comes first.
- **Value at the variant's close:** the position's own tick PnL when it was still open then
  (fees included). When the live rule closed the position at t_f: from the pool price path after
  the close (another position's ticks in the same pool, `lane_paper_ticks`, pool-memory snapshots,
  else GeckoTerminal 1-minute candles of the pool) as PnL_v = (100 + PnL_f) × P_v ÷ P_f − 100 —
  valid while the price stays under the position's range (all base token); a case where the price
  re-enters the range before the variant's close uses the range's bin geometry or is excluded and
  listed. Fees after t_f are not credited in that case (conservative).
- **Exit cost:** the same percentage for both (the record's realised exit-swap cost, else 0.3 %).
- **Measure:** Δ◎ = (PnL_v − PnL_f) ÷ 100 × capital at t_f.
- **Secondary rows (reported, never graded):** bounce 3 % / 10 %; time limit 15 / 60 min; no hard
  floor; and, per case, the price 60 / 180 min after t_f.

## Pass rule (registered 2026-11-29, before the data was cut)
`insufficient` under 10 cases. Otherwise `met` only if ALL hold:
1. Σ Δ◎ > 0.
2. Σ Δ◎ > 0 without the single largest Δ.
3. cases better ≥ 1.5 × cases worse (|Δ| ≤ ◎0.0005 is a tie).
4. the worst single Δ is no larger in size than ½ of Σ Δ◎.
5. both halves by fire time have Σ Δ◎ > 0.
6. among the cases whose price 60 min after t_f was LOWER than at t_f (the collapse continued),
   Σ Δ◎ ≥ −⅓ × (Σ Δ◎ of the other cases).

`met` → a proposal to the operator to build it as a mode of the hold limit (shadow first; it
changes exit timing). `not_met` → rejected list. Nothing is built from this file.

## Not covered
Slippage differences between selling into a falling and a rising candle (EvilPanda's stated
reason) are not modelled. The TVL exit and the flow guard are not part of this test.

## Grading log
### 2026-11-29 (40 held thin-pool positions, holds 10-03 → 11-29; the proof completes on 16) — **met**, fragile (see sensitivity)
Run (session scratchpad `bounce/`, read-only): `proof.mjs` (the shipped proof functions copied verbatim from
hold-thin-limit.js @1684920) → `variant.py` → `grade.py`; ticks = `price_ticks` of the pool (any position / socket) +
`lane_paper_ticks`, GeckoTerminal 1-minute candles where the pool had no bins.

- population: 40 thin (entry TVL < $100k) positions held on / after 10-03, all operator positions; the shipped proof
  completes on **16** (6 live hold-limit closes, reproduced to the second and the figure; 1 young-token would-close; 9
  would-fires left open — limit not yet shipped / off / operator-exempt). No basis exclusions; 24 never proved (lowest
  −24.4 %). All 16 were ≥ 6 bins under their range at t_f (all base token).
- primary (bounce 5 % / 30 min / floor −15 pp): every case ended on a **bounce**, median +3.0 min (max +26.4); the floor
  and the time limit never fired. Σ Δ ◎+0.6517, 13 better / 3 worse.
  1. Σ Δ > 0: pass (+0.6517)
  2. without the largest: pass (+0.4821; largest DUST-SOL 9Zy1FnJ9 +0.1696)
  3. better ≥ 1.5 × worse: pass (13 / 3)
  4. worst ≤ ½ Σ: pass (PRIME-SOL 4Vk5vLJh −0.0558 vs 0.326)
  5. both halves > 0: pass (+0.1761 / +0.4757)
  6. price lower at +60 min (7 cases): pass (Σ +0.1235 vs bound −0.176)
- sensitivity (not graded): DUST is the only pre-10-04 case (market-feed valuation); its bounce reading reads −23.10 % at
  a bin 2 LOWER than the fire reading (bin-implied −33.26 %). DUST valued from bins: −0.0336, Σ +0.4485, first half
  −0.0271 → check 5 **fails**; every case valued from bins: Σ +0.4233, first half −0.0746 → fails. Gecko candles
  calibrated on the close instead of the low: Σ +0.6440, met. DUST dropped: Σ +0.4821, first half +0.0065.
- secondary (not graded): bounce 3 % +0.4725 (11 / 5); 10 % +0.7374 (13 / 3, one floor fire 索拉纳 −0.172); time limit
  15 min +0.5717 (12 / 4); 60 min and no floor = primary.
- cases (PnL_f → PnL_v, Δ◎): DUST −31.58 → −23.10 (+0.1696); SM −30.31 → −27.88 (+0.0243); ART 2j7N −36.24 → −38.69
  (−0.0108); ART 2rZ6 −29.04 → −30.50 (−0.0213); FACTORY −29.66 → −29.03 (+0.0093); PRIME −27.73 → −33.73 (−0.0558);
  索拉纳 −29.26 → −28.55 (+0.0081); PsyopAnime −29.21 → −23.89 (+0.0526); snowball GGqf −25.69 → −21.92 (+0.0139);
  JIMMY CV7A −26.05 → −23.23 (+0.0800); BASKET −25.09 → −23.70 (+0.0203); WINSTON 2MFT −31.52 → −27.53 (+0.0868);
  MoonBoy EbcX −29.52 → −22.92 (+0.0921); Snowball Bnm4 −31.59 → −28.81 (+0.0834); Snowball UzWy −25.25 → −23.75
  (+0.0180); Fortnite2 −26.30 → −21.75 (+0.0812).
- Verdict by the registered rule: **met** → a proposal to the operator (shadow mode of the hold limit first). Weight it
  accordingly: the pass depends on one jittery pre-10-04 reading; the variant is in effect "sell on the first 5 % uptick,
  ≈ 3 minutes later", the replay fills at the triggering reading (no latency, no slippage difference), four cases rest on
  GeckoTerminal candles for the timing, and the gain is small (median ≈ +◎0.02 per case; ≈ 2–7 pp on the recent ones).
