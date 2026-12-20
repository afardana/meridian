---
id: young-token-wider-stop
config_key: null (stopLossPct / youngStopPct are global today; a per-age stop does not exist)
status: invalid_model 2026-12-15 (baseline 73 % < 80 %; V1 also fails checks 2–7: Σ Δ −◎0.67, 7 better / 18 worse)
mode: none (replay only)
registered_at: 2026-12-15
enforce_built: false
---

# A wider stop loss for positions in young tokens

## Claim
On positions whose base token was young at entry (< 72 h), the −15 % stop loss (and the −10 %
young-token stop on bot deploys of tokens < 12 h) closes at the bottom of ordinary volatility that
later recovers. A wider stop for these positions — −25 % — would end with more SOL over the same
positions than the live stop, net of exit costs.

Prompt: WEIGHTS-SOL 3ioH6cGv (operator, ◎3, token ≈ 27 h old at entry) was stop-lossed at
−16.2 % on 2026-12-14 21:10 WIB; the operator asked whether such tokens can be exempt. Seen before
registration (context, not counted as evidence): after that close the pool's bin went from −541 to
−545 … −550 within 25 min (lower, no recovery yet).

Related rejections (README): tighter stops (2026-09-25); loss floors on held positions
(2026-10-02, 2026-12-06); wider trailing for operator young-token positions (2026-11-30). The
2026-12-06 exit-rule review could not grade a looser stop (95–98 % of units censored: no path
after the close). The post-close tracker (`post_close_ticks`, 6 h of pool bins after every close)
exists since 2026-12-06, and the operator-trailing-young extension model fills older closes.

## Method (replay; nothing is built)

**Population.** Closed perf records, both owners, not a rebalance leg, closed (`recorded_at`) in
[2026-10-05T00:00Z, 2026-12-15T00:00Z) — the pool-price valuation and capital-basis era.
- **Young at entry:** entry = `adopted_at` for an adopted row, else `deployed_at`. Token creation
  time = the record's `base_token_created_at`, else Meteora's public pool-discovery API
  `token_x.created_at` for the record's pool, accepted only when `token_x.address` equals the
  record's `base_mint` (one request per pool, cached). Young = entry − creation < 72 h; creation
  more than 5 min after entry → excluded (`age_bad`); unknown → excluded (`age_unknown`).
- **Excluded:** straddled by the bot (`straddle_count > 0`); fewer than 2 usable readings; a gap
  > 10 min between poller ticks in the last 60 min before the close (`tick_gap`).
- Only positions whose live close was the stop loss or the young-token stop (`exit_family`
  `stop_loss` / `young_stop`) can differ: until the live stop fires the variant and the live path
  are the same. Every other young-token position has Δ = 0 and is counted in the population.

**Readings and stop semantics (live).** Poller ticks (`price_ticks`, source poller). A stop fires
on the second distinct reading at or under the threshold (an unchanged reading counts again after
30 s); paused while a profit grace is active (adoption window 60 min, or `profit_grace_until`);
never on HOLD (a variant window ends at the first `hold` or `capital_change_external` event — the
operator's hold / top-up would have happened anyway: no fire there → Δ 0 from that point, valued
as the live result). Baseline check: the live threshold (−15 %, or −10 % for a bot deploy of a
token < 12 h with `youngStopEnabled`) replayed on the recorded path must reproduce the recorded
stop close (fire within 3 min and 2 pp of the recorded `pnl_pct`).

**Extension past the live close** (same model as `operator-trailing-young`): active-bin path from
(1) `price_ticks` of the same pool (any position), (2) `post_close_ticks` (since 2026-12-06),
else (3) GeckoTerminal OHLCV (SOL-quoted, 1-minute, else 5 / 15-minute) mapped to bins with an
offset anchored on the position's own ticks in the hour before the close; candle order O → L → H →
C for green, O → H → L → C for red. Value: the passive bin model on the record's final
`bin_range`, fitted to the position's own ticks after its last range change (fit MAD > 1.0 pp →
`model_bad`). Horizon: 6 h after the live close; a stretch > 15 min with no bin ends the extension
there (valued at the last point). Rules in the extension: the variant's stop (two distinct
readings), trailing at the parameters in force at the close (2 / 1.5 until 2026-11-25T10:29Z,
2 / 1.0 until 2026-11-28T15:19Z, 2.1 / 1.0 after; peak state carried over), take-profit 45 %,
round-trip harvest (≥ 5 bins above with pnl ≥ 1 % → all-SOL value, no swap), pumped far above
(50 bins), OOR below for 60 min. Not modelled: TVL exit, low yield, max hold, LLM or operator
closes, operator holds after the close.
- **Fees after the live close:** primary zero; secondary = the record's `fees_sol_true` /
  `minutes_in_range` per extension minute in range. Never mixed.
- **Costs:** exit swap = base side held at the exit × the record's own slippage ratio
  (`exit_slippage_sol` / (`exit_swap.sol_received` + `exit_slippage_sol`), clamped 0–10 %), else
  0.3 %; all-SOL exit costs nothing. Booked = `amount_sol` × `pnl_pct` / 100 − `exit_slippage_sol`.
- Δ = variant result − booked result, ◎, on `amount_sol`.

**Variants (fixed now):** **V1 stop −25 % for young-token positions (primary; replaces both the
−15 % stop and the −10 % young-token stop)**; V2 −20 %; V3 −30 %; V4 no stop (exits by the other
rules or the 6 h horizon); V5 −25 % only when the record's entry `volatility` ≥ 3. Only V1
decides the verdict; the rest are reported. Also reported: bot vs operator subtotals; token age
buckets < 24 h / 24–72 h; the mcap change at +30 / 60 / 180 min (`post_close`) after young-token
stop closes vs other stop closes (model-free).

## Pass rule
Registered 2026-12-15, before any variant was computed. V1 passes when ALL hold, zero fees after
the live close, Δ in ◎ net of exit costs:
1. ≥ 15 young-token stop closes in the population with a usable extension, ≥ 10 of them with
   |Δ| > ◎0.0005, from ≥ 6 distinct pools — otherwise `insufficient`.
2. Σ Δ > 0 and the bootstrap 90 % CI lower bound > 0.
3. Σ Δ > 0 without the two largest positive Δ.
4. Σ Δ > 0 without the pool that contributes the largest Σ Δ.
5. Positions better ≥ positions worse.
6. Σ Δ > 0 in each half of the period (split at the median close time of the differing positions).
7. The worst single Δ is no larger in size than half of Σ Δ.
8. Model: the baseline reproduces ≥ 80 % of the live stop closes, and ≥ 75 % of the stop closes
   have a usable fit and post-close path — otherwise `invalid_model`.

Outcomes:
- `met` → a PROPOSAL to the operator: a shadow capture first (record the −25 % would-hold on live
  young-token stop closes and grade it forward), a setting only on the operator's word. Never an
  automatic change.
- `not_met` → the −15 % stop stays for young tokens; "wider stop for young tokens" joins the
  rejected list with these numbers.
- `insufficient` / `invalid_model` → forward capture proposal only.

## Grading log

### 2026-12-15 — INVALID_MODEL (baseline reproduces 19 / 26 = 73 % < 80 %); V1 would fail every outcome check anyway
Replay `scripts/replay/young_stop_replay.js` (exports `scripts/replay/young_stop_export_records.sql`,
`young_stop_export_rows_events.sql`; per-unit tick / pool / post-close SQL generated by the script's `sql`
command; data in the session scratchpad `ystop/`, not in git). Export 2026-12-15 read-only; records closed
up to 2026-12-15T00:00Z. Machinery reused from `operator_trailing_replay.js` (readings, passive bin model +
fit, candle → bin mapping, exit cost); steady runs after 2026-12-01 filled with `fillSteadyGaps` (5 s).
Implementation choices the registration left open: close time = the position row's `closed_at` (fallback
`recorded_at`); entry = `adopted_at` for operator records, else the row's `deployed_at`; the stop pause in
the adoption grace applies only from 2026-10-17T13:00Z (b74fbb5); the capital-change cut counts from the
stop-active start (grace end where the pause applied, else the entry) — no stop close was cut; the OOR-below
timer and the live trailing state are carried from the recorded path into the extension.

- **Population.** 724 records in the period → 369 young (< 72 h at entry); excluded 331 not young, 24
  straddled, 0 age unknown (Meteora `token_x.created_at` found for all 108 pools needing it), 0 age_bad;
  then 1 `tick_gap` (BORDR-SOL, not a stop close), 0 with < 2 readings → **368 replayed**, 342 with Δ 0
  (not a stop close). **26 young-token stop closes** (25 `stop_loss`, 1 `young_stop`; 10 bot, 16 operator;
  < 24 h 11, 24–72 h 15), none cut by a hold / capital change.
- **Model (check 8 FAILS).** Baseline reproduces 19 / 26 (73 %). The 7 misses are closes decided on readings
  the poller tick table does not hold: Diamond-SOL (poller −10.9 %, booked −25.8 %), AUTON-SOL Azs6bNG6
  (poller ≥ −13.9 %), TWO-SOL xV2Gy324 (poller −9.42 %, booked −15.88 %), SATPAD-SOL (one poller reading
  under −15 %), Agency-SOL, Nothing-SOL, Pinu-SOL (one distinct reading at the 2-decimal pnl + bin key — the
  live key also includes the value). Fit + path usable 25 / 26 (96 %; SATPAD fit MAD 1.86 pp); paths:
  9 with `post_close_ticks` (since 12-06), 14 with other positions' `price_ticks`, 11 on GeckoTerminal
  1-min candles alone (candles fill every gap > 10 min; anchor MAD ≤ 2.8 bins).
- **V1 −25 % (primary)**, Δ ◎ net of exit costs, zero fees after the close: (1) PASS 25 gradeable stop closes,
  25 differ, 21 pools; (2) FAIL Σ −0.670, 90 % CI −2.817 … +1.436; (3) FAIL w/o top 2 −1.838; (4) FAIL w/o
  the top pool (TWO-SOL) −1.477; (5) FAIL 7 better / 18 worse; (6) FAIL halves +0.441 / −1.111; (7) FAIL worst
  −0.543 (BEAT-SOL DosZU5F6), Σ < 0; (8) FAIL as above. **Verdict: `invalid_model`.** On the 19 reproduced
  closes only: Σ −1.850, 3 better / 16 worse. Secondary fees: Σ −0.586.
- **Other variants** (25 gradeable; reported only): V2 −20 % Σ −0.539 (7 / 18); V3 −30 % Σ −0.202 (12 / 13;
  reproduced-only −1.325); V4 no stop Σ −0.627 (15 / 10, worst −1.516 クマ-SOL; reproduced-only −1.166);
  V5 −25 % only at volatility ≥ 3: 14 differ, Σ −0.048 (3 / 11; reproduced-only −0.814).
- **Subtotals V1:** bot 10 closes Σ +0.110 (Agency +0.362 is a baseline miss), operator 15 Σ −0.780;
  token < 24 h Σ −0.594 (10), 24–72 h Σ −0.077 (15).
- **Model-free (`post_close` mcap vs the close, median / up):** young-token stop closes (26): +30 min −3.1 %
  (12 up), +60 min +0.3 % (14), +180 min +6.1 % (17); other stop closes (20): +0.4 % (13), +3.7 % (12),
  +4.0 % (14). The young-token price does recover on median by +3 h, but in the model it first falls through
  −25 % (18 of 25 V1 extensions end on the −25 % stop, median 16 min after the live close; 6 on trailing, 1 on a path gap).
- **Per stop close (V1):** booked % → V1 exit % (Δ ◎, extension end): WEIGHTS-SOL 3ioH6cGv operator 26.7 h
  −16.23 → −27.22 (−0.334, stop 16 min later; V4 no stop +0.616 via trailing); TWO-SOL +0.806 (trailing,
  miss); BEAT-SOL EN2FSr5k +0.356 (trailing); Agency +0.362 (trailing, miss); darwin EKJDLcWh +0.256
  (trailing); BEAT DosZU5F6 −0.543, MOONCAT −0.352, クマ −0.275, Blip −0.268, Fortnite2 HQmy9VTb −0.124,
  LAUNCH −0.132, QEPE −0.110, Snowball GoCbH3yU −0.087 (all the −25 % stop); full table in the session output.
- **Limits.** 26 closes, 7 not reproduced, extensions are a passive bin model on 6 h of pool bins (no TVL
  exit, low yield, operator action); misses anchor the extension on the poller reading, not the booked figure
  (TWO-SOL's +0.81 is mostly that offset); slippage ratio is the record's own.

Outcome per the pass rule: `invalid_model` → forward capture proposal only (record the −25 % would-hold on
live young-token stop closes and grade it forward). Nothing built, nothing changed in prod. Note for that
proposal: every outcome check points the other way here (the −25 % stop mostly closes the same positions
lower).
