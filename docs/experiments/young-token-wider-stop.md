---
id: young-token-wider-stop
config_key: null (stopLossPct / youngStopPct are global today; a per-age stop does not exist)
status: registered — replay pending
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
