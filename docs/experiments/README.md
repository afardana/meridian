# Experiment registry

Meridian runs many rules in SHADOW: they stamp a would-fire verdict on each closed-position perf
record and change nothing. This directory holds one file per hypothesis, with the pass rule that
decides it. `scripts/experiments/grade.js` grades them against an export of the perf records.

## Process

1. **Hypothesis.** A claim about one rule ("re-entry 60–240 min after a win is a disaster bucket").
2. **Pass rule, registered before grading, with a date.** Written into `docs/experiments/<id>.md`
   (and, for rules shipped with a CLAUDE.md entry, quoted verbatim from it) before anyone cuts
   the data that will grade it. A rule written after seeing the data says so in its file and
   counts as weaker evidence (see `pump-gate.md`).
3. **Shadow capture.** The bot stamps the verdict on every perf record from the ship date. Only
   records carrying the field are graded.
4. **Daily grade.** `node scripts/experiments/grade.js --input <export> --config <modes.json>`
   on the operator's Mac, against an export (never the live DB). The verdict comes from the
   pre-registered rule only; the bootstrap CI, the robust re-run (largest record removed) and
   the decision-point view are context.
5. **Automatic promotion when `met`.** The operator pre-approved automatic promotion on
   2026-11-23, on three conditions: a config backup before the change, a Telegram notice, and
   an automatic revert check. Only an experiment with `action: promote` (met + enforce built +
   mode shadow) is promoted; `build_enforce` needs code first.
6. **Revert check.** For exit rules, once promoted: closes made BY the rule (its exit family)
   after the promotion with a scored `post_close.exit_quality`; with n ≥ 8, early exits
   outnumbering good exits → revert. Entry gates cannot be graded from records once enforced
   (the blocked deploys never happen) — they need the rejected-candidates counterfactual.
   CLI: `--promoted <id>=<ISO>`.
7. **Verdict logged** in the experiment's "Grading log".

### Guards on the automatic path

- **Promotion guard.** `promote` needs more than `met`: the robust re-run (largest record
  removed) must pass every check too. A rule that is `met` but fails the robust re-run gets
  `escalate` — the operator decides, nothing is changed.
- **Recorded decisions.** `scripts/experiments/decisions.json` lists experiments that are
  finished (`dropped`, `closed_not_met`, `promoted`, `reverted`) with the date and the numbers.
  A listed experiment's action is `none` whatever later data says; re-opening one needs a new
  registration (new file section, new date, new pass rule).
- **A dropped shadow may keep running as capture.** "Drop" means never enforce. The config key
  stays at `shadow` when the shadow costs nothing and its capture feeds other analysis (the pump
  gate's candle fetch feeds the entry-range fields); it is set to `off` only when it has a cost.
- **How a promotion is made.** Config backup in `/home/angga/meridian-config-backups/`, one key
  changed in prod `user-config.json`, no close / swap / deploy / straddle in flight, restart as
  `angga`, verify the mode in the log, Telegram notice, entry in `decisions.json` and in the
  experiment's grading log. A revert is the same steps back to `shadow`.

### Daily run and the board

- `scripts/experiments/export.sh` — read-only export of the perf records and the rule-mode keys
  of prod `user-config.json` (no secrets) into `.experiments/status/` (gitignored).
- `node scripts/experiments/grade.js --input .experiments/status/performance.json --config .experiments/status/modes.json`
- `.experiments/BOARD.md` (local, gitignored) is the two-way file: the grading session appends a
  dated log entry per run; the operator writes `hold <id>`, `revert <id>` or `pause` in its
  inbox. Those three only ever reduce what the bot does and are always honoured. Anything that
  adds or enables behaviour is answered in the log and must be asked for in the session itself.

A new hypothesis needs a file here **before any data is cut** for it.

### Re-evaluation schedule (2026-11-25, operator request)

Every open experiment has a row in `scripts/experiments/schedule.json`: what produces its numbers
(`by`: grader | records | replay | report), how stale they may get (`recheck_days`), the sample
arm of its pass rule (`need`), the date that forces a verdict (`time_arm`) or, where the rule has
none, the date its count is put in front of the operator (`report_by`).

- **Daily** (session cron, ≈ 08:53 WIB, the operator's main session): export → grade → act on
  `action_list` → post-mortems → `node scripts/experiments/scoreboard.js --out .experiments/SCOREBOARD.md`
  → board entry. The only run allowed to promote or revert.
- **Weekly** (durable scheduled task `meridian-experiments-weekly`, Monday ≈ 09:15 WIB, a fresh
  session, report only): export → grade → scoreboard → re-run every `records` / `replay`
  experiment flagged DUE or STALE and log it in that file's grading log and in
  `.experiments/status/replay-runs.json` → board entry → Telegram digest. It also reports when
  the daily loop has left no board entry for 2 days.
- **Scoreboard** (`scripts/experiments/scoreboard.js`, `test/experiment-scoreboard.test.js`): per
  open experiment n / need, the change over 7 days, pace and ETA, the next decision date, and a
  DUE / STALE flag; plus the objective block (bot vs operator closes, net SOL, win rate, share at
  ≤ −10 %, over 7 and 30 days) so a frozen population is visible.
- **Board publisher** (`scripts/experiments/publish.js`, PM2 cron `meridian-experiments-publisher` on the VM, hourly at :37):
  grades and builds the board, writes the one kv row `experiments-board`, read-only otherwise; the dashboard's Experiments section renders it.

| id | by | next decision |
|---|---|---|
| max-hold | grader, daily | closed 2026-12-19: not met at the time arm (28 / 30) |
| trail-straddle-trigger | grader, daily | 30 straddled trailing closes; count reported 2026-12-31 |
| grace-profit-lock | grader, daily | 15 forward fires; count reported 2027-01-31 |
| reading-guard | closed 2026-11-29 (not met at the sample threshold) | — |
| flow-guard | closed 2026-12-06 (not met at the sample threshold) | — |
| flow-guard-holder-exodus | records, weekly | 10 forward holder-exodus would-fires from ≥ 5 pools; count reported 2027-02-28 |
| hold-dead-trade | replay, weekly (forward only) | 12 forward fires from ≥ 6 pools; count reported 2027-03-31 |
| hold-sell-pressure-1h | replay, weekly (forward only) | 15 forward fires from ≥ 6 pools; count reported 2027-03-31 |
| stop-next-reading-confirm | grader, daily (shadow capture since 2026-12-30) | 25 positions with a stop-class first breach in pools with a base fee ≥ 2 %; count reported 2027-02-28; 2027-03-30 under 25 → closed insufficient; `met` → proposal to the operator |
| trail-start-high-fee | replay (`scripts/experiments/trail_start_sim.js` on the export), every 14 days (shadow capture since 2026-12-30) | 15 graded trailing closes in pools with a base fee ≥ 5 % that a 4 % start would have held on; count reported 2027-03-31; 2027-06-30 under 15 → closed insufficient; `met` → proposal to the operator |
| trailing-reread-confirm | grader, daily (shadow capture since 2026-12-01) | 30 trailing first-breach episodes with a usable re-read; drop at 30 with Σ Δ ≤ 0; 2027-03-01 under 30 → closed insufficient |
| grace-backstop-stop | records, weekly | 12 records and 6 fires; count reported 2027-01-31 |
| trailing-threshold | closed 2026-12-11 | kept at 2 / 1.0 by the operator (revert check at 10 / 20, not triggered) |
| calm-inrange-operator | closed 2026-12-06 (moot: rule removed on the operator's instruction) | — |
| hold-stop-25 | replay, every 14 days | 10 forward fires on held positions the live thin-pool limit does not cover (holds started ≥ 2026-11-26); count reported 2027-02-28 |
| young-token-limit-exempt | records, weekly | 8 records with a young-token would-fire of the thin-pool hold limit; count reported 2027-02-28 |
| tvl-exit-distress | records, weekly | 10 records the distress gate held back (`tvl_floor_distress.first_held_back_at`); count reported 2027-02-28 |
| tvl-exit-liquidity | records, weekly | 10 records the liquidity gate held back (`tvl_floor_liquidity.first_held_back_at`); count reported 2027-02-28 |
| hold-limit-bounce-exit | grader, daily (shadow capture since 2026-11-29; the replay graded 2026-11-29 met, fragile) | 12 forward hold-limit proofs; count reported 2027-03-31 |
| fresh-top-lane | replay (`scripts/experiments/fresh_lane_sim.js`), daily; n = ENDED paper entries counted from `lane_paper_trades` | 40 ended paper entries over ≥ 14 days, or 60 days from the first capture day (2027-01-26 if capture starts 2026-11-27) → drop without 40; met → proposal to the operator |
| tvl-relative-exit | grader, daily | 21 days AND 10 positions where the relative and the fixed TVL exit disagree, or 2027-02-25 (90 days); `met` → proposal to the operator |
| jupiter-build-path | records, weekly (capture ships off — `jupiterBuildShadowMode=shadow` starts it) | 50 exit swaps with an ok `/build` shadow quote; count reported 2027-03-01; `met` → proposal for a `/build` prototype, else close as no action |
| degen-lane | records, counted daily (`report_degen_lane` + the lanes block) | 20 bot degen closes or 21 days; keep / back to shadow is the operator's decision |
| straddle-llm-decision | records, daily (`report_straddle_llm`) | 20 harvest decisions or 21 days after the first; keep llm / back to rule is the operator's decision |
| runup-entry | records, daily (`report_runup_entry`); the SOL-only counterfactual is modelled by hand at the review | 20 two-sided run-up entries or 21 days after the first; keep / back to shadow is the operator's decision |
| top-lists | records, daily (`report_top_lists`) | 20 bot closes of entries only the 1h / 2h lists supplied, or 21 days; keep / 24h list alone is the operator's decision |
| deploy-research | records, daily (`report_deploy_research`) | 20 closes of researched deploys or 30 days after the first; keep / off is the operator's decision |
| wide-range-big | records, daily (`report_wide_big`) | 15 bot closes of wide deploys or 30 days after the first; keep / off is the operator's decision |
| position-agent | records, daily (`report_position_agent`); weekly table `scripts/experiments/position-agent-table.js` with the decision journal | 20 deferrals or 14 days after the first decision in mode `on`; each part kept or switched off by the operator |
| regime-throttle | closed 2026-12-26 (not met) | — |
| size-tiers-by-token-age | closed 2026-12-26 (not met) | — |
| wide-range-loose-stop | closed 2026-12-26 (not met) | — |
| shape-by-volume-trend | closed 2026-12-26 (not met) | — |
| entry-distance-from-high | closed 2026-12-26 (dropped at stage A) | — |

## Reading `price_ticks` since 2026-12-01

Poller rows of `price_ticks` (and `position_liquidity_ticks`) are deduped from the deploy of efficiency
change P5 (2026-12-01): the table is a **step function** — a value holds from a row until the next row of
that position; a run of identical readings is stored as its first reading, heartbeats ≤ 60 s apart
and its last two readings. Graders reading ticks by hand: "PnL at time t" = the **latest row at or before
t**; a gap over 3 min between rows is still a real recording gap; anything that counts readings or needs
repeats (e.g. "an unchanged valuation counts again after 30 s") must rebuild them with `fillSteadyGaps`
(`db/tick-dedupe.js`). Full note: `scripts/replay/README.md`, "Reading price_ticks … since 2026-12-01".
Open experiments that read ticks carry a dated data-reading note (hold-stop-25, tvl-relative-exit,
trailing-threshold).

## Verdicts and actions

| verdict | meaning |
|---|---|
| `met` | sample/time threshold reached and every check passes |
| `not_met` | threshold reached, a check fails; the rule has no drop clause → do not enforce (a later `met` on more data is a second look and needs a new registration) |
| `drop` | threshold reached, a check fails, and the rule says "otherwise drop" (or the drop point is passed) |
| `insufficient` | threshold not reached; the reason says how many more closes / until when |
| `report_only` | descriptive statistics only (no pass rule or no promotion path) |
| `already_enforced` | the effective mode is enforce |

| action | when |
|---|---|
| `promote` | met + enforce built + mode shadow |
| `build_enforce` | met but no enforce path exists |
| `drop` | verdict drop (set the mode to off) |
| `wait` | insufficient |
| `none` | everything else |

## Status (grader run 2026-11-23T01:20Z on the 1,455-record export of 2026-11-23)

Prod config (at that run; the crash / rug rules and `crashRegimeMode` were removed 2026-12-06): `postStopCooldownMode=enforce`, `crashRegimeMode=enforce`, `harvestStraddleMode=enforce`;
every other mode key below is absent → code default.

| id | mode | n tagged / need | key numbers | verdict | action |
|---|---|---|---|---|---|
| [reentry-gate](reentry-gate.md) | shadow | 21 / 20 or 21 d | ≤ −10 %: 1/21 (4.8 %) vs 36/326 (11.0 %), ×0.43; Σ net ◎+1.6356 | drop | drop |
| [fee-edge](fee-edge.md) | shadow | 114 / 30 | ≤ −10 %: 14/114 (12.3 %) vs 19/182 (10.4 %), ×1.18; Σ net ◎−0.3084 | not_met | none |
| [first-entry-probation](first-entry-probation.md) | shadow | 3 / 15 or 21 d | Σ net ◎−0.0111 on ◎1.35 = −0.82 %; winners 2/3 | not_met | none |
| [max-hold](max-hold.md) | shadow | 28 / 30, 42 d (time arm 2026-12-19) | T=360: Σ Δ −◎0.186, w/o largest +◎0.104, 12/14, halves +0.242 / −0.428; four of five checks fail | **not met** (2026-12-19) | closed — never enforce on this registration |
| [trail-straddle-trigger](trail-straddle-trigger.md) | shadow (3 %) | 10 / ~30 | would_hold 2, same 8; probe + 1/2; "the gain" not computable | insufficient | wait |
| [pump-gate](pump-gate.md) | shadow | 72 / 20 (drop at 40) | ≤ −10 %: 9/72 (12.5 %) vs 29/289 (10.0 %), ×1.25; Σ net ◎+2.6494 | drop | drop |
| [grace-shadow](grace-shadow.md) | shadow | — | straddle: 17 fires, Σ (pnl − no-grace fire) −54.44 pp; adoption: 2 fires, −27.08 pp | report_only | none |
| [grace-early-release](grace-early-release.md) | shadow | — | 16 would-release; final − at-release Σ +28.29 pp (10 above / 6 below) | report_only | none |
| [hold-downside](hold-downside.md) | shadow | — | 0 records (not written to perf records) | report_only | none |
| [straddle-trend-ceiling](straddle-trend-ceiling.md) | shadow | — | 31 flagged; 16 straddled anyway: Σ ◎+1.1933, 1 at ≤ −10 % | report_only | none |
| [post-stop-cooldown](post-stop-cooldown.md) | enforce | — | 0 would-skips on 43 bot records before enforce | already_enforced | none |
| [bidask-flip](bidask-flip.md) | none (replay only) | 201 flipped / 30 | N=15: Σ Δ ◎+0.1831 (CI −0.07 … +0.46), better/worse 67/90, halves −0.04 / +0.22, fee-robust ◎−1.23 | not_met | none |

| [grace-profit-lock](grace-profit-lock.md) | shadow (forward capture since 2026-11-24) | 0 forward fires / 15 | replay (not counted): A = 10, D = 5 over 205 graces, 14 fires, Σ Δ ◎+0.3349 (CI +0.02 … +0.66), 10 / 4; forward rule registered 2026-11-24, bot + operator pooled | insufficient | wait |
| [grace-backstop-stop](grace-backstop-stop.md) | none (records: `grace_stop_paused`) | 6 / 12 (3 fires / 6) | registered 2026-11-24: backstop −20 % inside the grace vs paused vs −15 % active; INVERSE-SOL (+16.74 % after a held-back −15.26 %) was missed at registration | insufficient | wait |
| [unchanged-bin-drop-guard](unchanged-bin-drop-guard.md) | none (event study only) | 1 / 20 events | 10-05 → 11-24, 399 positions: 3 raw events at X = 3, 1 after exclusions (reverted in 36 s, fees claimed outside the bot); 0 closes fired on one | insufficient (closed 2026-11-24) | none |
| [reading-guard](reading-guard.md) | shadow (capture only; closed 2026-11-29) | 16 episodes on 13 positions / 12 on 6 | 11 / 16 (69 %) ended reverted or capital re-base (need 80 %), 5 cut off by a HOLD; 0 persisted; 6 trusted episodes with a confirmed peak, no exit fired on a flagged reading | not_met | none |
| [flow-guard](flow-guard.md) | shadow (capture only; closed 2026-12-06) | 15 / 15 would-fires | 10 / 15 closed lower than at the would-fire (need ≥ 2/3), Σ −◎2.37 (90 % CI −6.89 … +2.40); without the largest contributor (EET-SOL −◎1.73) 9 / 14 (64 %) — check (c) fails | not_met | none |
| [flow-guard-holder-exodus](flow-guard-holder-exodus.md) | shadow (the flow-guard capture) | 0 / 10 forward would-fires | registered 2026-12-06, forward only: the holder-exodus condition alone (7 / 7 closed lower, Σ −◎3.46 in the closed experiment — seen data, not counted); met → proposal, never automatic | registered | wait |
| [hold-dead-trade](hold-dead-trade.md) | none (forward replay) | 0 / 12 forward fires | registered 2026-12-06 from the exit-rule review: on HOLD, pool 1 h volume ÷ TVL ≤ 0.25 and PnL ≤ −10 % on 2 snapshots; seen data (not counted): discovery +◎1.23 over 9, holdout +◎1.51 over 8 (3 pools); met → proposal | registered | wait |
| [hold-sell-pressure-1h](hold-sell-pressure-1h.md) | none (forward replay) | 0 / 15 forward fires | registered 2026-12-06 from the exit-rule review (exploratory origin): on HOLD, Jupiter 1 h sell ÷ buy ≥ 1.3 and PnL ≤ 0 on 2 readings; seen data: +◎3.39 over 15, placebo +◎2.46 over 42; must beat the placebo; met → proposal | registered | wait |
| [stop-next-reading-confirm](stop-next-reading-confirm.md) | shadow (capture since 2026-12-30, no enforce) | 0 / 25 positions | registered 2026-12-30 (pool-lag study): a stop confirmed on the very next reading when the bin move explains the drop, against the live rule and against a stop 1.5 pp tighter | insufficient | wait |
| [trail-start-high-fee](trail-start-high-fee.md) | shadow (capture since 2026-12-30, no enforce) | 0 / 15 graded cases | registered 2026-12-30 (pool-lag study): the trailing take-profit starting at 4 % instead of 2.2 % in pools with a base fee ≥ 5 %, valued on the pool's path after the live close, net of the exit swap | insufficient | wait |
| [trailing-reread-confirm](trailing-reread-confirm.md) | shadow (capture since 2026-12-01; enforce built 2026-12-17) | 37 / 30 usable episodes | registered 2026-12-01 (efficiency review E4): at a trailing TP's first breach one isolated re-read of the position (other RPC endpoint where possible, slot not older than the first reading's); agrees = ≤ the threshold and within 0.5 pp of the first reading; vs the live second-valuation confirmation (12.2 s median, −0.09 pp, n 18 in the review); prize ≈ 0.09 pp × capital per episode; met 2026-12-14 (37 usable, 0 disagreements); enforce built 2026-12-17 (operator-only switch, never automatic), revert rule written and amended the same day | met | escalate |
| [trailing-threshold](trailing-threshold.md) | none (replay only; prod drop 1.0 since 2026-11-25) | 70 differ / 30 | V9 2 / 1.0: Σ Δ ◎+0.172, CI +0.088 … +0.258, 62 / 8; V0 no trailing ◎−4.80; reproduction 94.6 % with imposed closes, 63.8 % literal | met (with deviation D1/D2) → operator approved; prod `trailingDropPct` 1.0 since 2026-11-25 (trigger 2); closed 2026-12-11, kept (10 / 20 closes, all net > 0, mean ◎+0.031 vs era median ◎+0.006) | none |
| [managed-hold-trailing](managed-hold-trailing.md) | none (replay only) | 44 fires / 15 | 15 / 7.5 + stop −15 over 65 held positions: Σ Δ ◎−1.0987 (◎+1.2880 without CRAWL-SOL 69F2FsPS −2.3866), 22 / 22, halves −1.2213 / +0.1227; checks 2, 4, 5, 6 fail | not_met | none |
| [hold-age-alert](hold-age-alert.md) | none (event study only) | 32 / 15 | final below the event figure in 18 of 32 (56 %, need 60 %); Σ (event − final) ◎−0.6505 (◎+2.0111 without CRAWL-SOL 69F2FsPS); median Δ ◎−0.0551 | not_met | none |
| [hybrid-shape](hybrid-shape.md) | none (replay only) | 332 / 100 positions | registered 2026-11-25 (HawkFi "Precision Hybrid" post), replayed the same day: 50 / 50 Σ Δ ◎+0.130 (CI −0.099 … +0.379), better / worse 77 / 176, halves −0.072 / +0.202; capital +1.14 vs fees −1.06; stop-class +0.50, rest −0.37; exit paths differ on 155 positions; related rejections: bid-ask flip, roll-up / re-centre, two-sided first deploy | not_met | none |
| [operator-trailing-young](operator-trailing-young.md) | none (replay only) | 18 differ / 10 (16 pools) | registered and replayed 2026-11-30 (operator question after Fortnite2-SOL 11-29): 122 operator positions in tokens < 72 h at entry, V3 2.1 / 3 Σ Δ −◎0.250 (CI −0.463 … −0.039), 3 / 15, halves −0.195 / −0.056; V2 2.1 / 2 −0.147, V4 2.1 / 5 −0.486, V5 ¼-peak drop −0.017, V6 8 / 3 −2.000; model: baseline 18 / 24, extension 18 / 20 | not_met | none |
| [yunus-flip-own-exits](yunus-flip-own-exits.md) | none (replay only) | 352 / 60 positions with an extended path | registered and replayed 2026-12-18 (operator: "test the flip the way Yunus actually runs it"): flip every 15 bins + TP +10 % + stop −10 % after a 5 % bounce + 48 h max hold, carried past our live close (pool ticks 28 %, GeckoTerminal 5-min candles 72 % of minutes): V1 vs live Σ Δ ◎+4.97 (CI +2.54 … +7.40), 259 / 80, but fee-halved −1.55, ≤ −10 % 26.7 % vs 7.1 %, V1 − V3 (flip itself) −0.05; his universe (2–3 d, mcap > $300k) n 29: −0.29 | not_met | none |
| [calm-inrange-operator](calm-inrange-operator.md) | none (closed 2026-12-06) | 9 / 10 operator fires | closed without a replay: the rug and crash closing rules were removed for every position on the operator's instruction (2026-12-06) | closed (moot) | none |
| [hold-stop-25](hold-stop-25.md) | none (forward replay only) | 0 / 10 forward fires | registered 2026-11-25: the thin-pool hold limit's −25 % proof without its TVL bar, on holds started ≥ 2026-11-26 that the live limit does not cover; seen-data context (not counted): of the replay's +◎2.70 over 30 fires, entry TVL < $100k +◎3.50 (15), ≥ $100k −◎0.55 (13), unknown −◎0.25 (2) | registered | wait |
| [young-token-limit-exempt](young-token-limit-exempt.md) | `holdThinPoolYoungTokenHours` 72 (live) | 0 / 8 would-fires | operator instruction 2026-11-28: the thin-pool hold limit is log-only for tokens under 72 h old at entry; the record keeps each would-fire; seen data (not counted): 6 unclosed young crossings, 5 finished lower | registered | report at 8 |
| [tvl-exit-distress](tvl-exit-distress.md) | `tvlFloorExitDistressMode` enforce (live; prod loss level −20 since 2026-11-28) | 2 / 10 held-back records (2026-11-29) | operator instruction 2026-11-28: the TVL exit also needs PnL ≤ −10 % (or price ≤ −30 % with no usable PnL) or 1h volume ≥ 2× pool TVL with the price ≥ 5 % under entry, on its own 3 readings over ≥ 5 min; seen data (not counted, thresholds chosen on it): 10 / 10 false closes held back, PVE + WINSTON + 7 historical collapses still close | registered | report at 10 |
| [tvl-exit-liquidity](tvl-exit-liquidity.md) | `tvlFloorExitLiquidityMode` enforce (live since 2026-11-29) | 0 / 10 held-back records | operator instruction 2026-11-29 (Fortnite2-SOL): the TVL exit also needs ≥ 50 % of the other LPs' liquidity at the reference withdrawn — reserves valued at the reference price, which trading cannot lower — on 2 readings ≥ 60 s apart; seen data (bounds only, not counted): Fortnite2, the 10 false closes and PVE held back at every bound, WINSTON + FACTORY + ART 2j7N + SAPIJIJU + wifout still close, DUST + ART 2rZ6 undetermined | registered | report at 10 |
| [hold-limit-bounce-exit](hold-limit-bounce-exit.md) | `holdLimitBounceMode` shadow (capture since 2026-11-29) | 0 / 12 forward proofs (replay: 16 / 10 cases) | registered 2026-11-29 (EvilPanda green-candle / yunus after-bounce): execute the −25 % hold-limit close on the first 5 % bounce (30-min limit, −15 pp floor). Σ Δ ◎+0.6517, 13 / 3, all six checks pass; every case ended on a bounce, median 3 min. Fragile: with DUST (pre-10-04 feed valuation) valued from bins the first half is −◎0.027 and check 5 fails; no fill latency or slippage modelled. Forward capture (operator 2026-11-29, log only): the graded figure is the fill 10 s after the trigger; closed / unresolved count as 0 | replay met (fragile); forward insufficient | wait |
| [fresh-top-lane](fresh-top-lane.md) | shadow (paper capture continues; rule dropped) | 89 / 40 ended paper entries over 15.6 d | registered 2026-11-27 before capture: paper entries at rank ≤ 5 on Meteora's 2h Top Performers list, token ≤ 24 h, active TVL ≥ $10K, mcap ≥ $100K, holders ≥ 500, authorities off, no transfer fee / hook, token fees ≥ 30 SOL; simulated two-sided ±34 spot, stop −10 / trailing 3 / 1.5 / box 120 min / TVL < $10K; fees estimated, halved-fee stress in the rule; context (seen, not counted): operator's fresh thin entries −◎4.57 over 80 since 09-26 | **dropped 2026-12-14** (Σ −◎2.571 per ◎1, 29.2 % ≤ −10 %, both halves < 0) | none |
| [tvl-relative-exit](tvl-relative-exit.md) | shadow (capture since 2026-11-27) | 0 / 10 disagreements (and ≥ 21 days) | registered 2026-11-27: pool TVL < $10K AND ≤ 50 % of the position's TVL reference (entry or peak, own value subtracted), 3 readings over ≥ 30 min, on-chain confirmed, vs the fixed $10K exit; exploratory study (52 small-pool positions): 9 of 16 collapses caught with 3 other fires vs 16 / 30 for the fixed rule; bot + operator pooled | insufficient | wait |
| [jupiter-build-path](jupiter-build-path.md) | `jupiterBuildShadowMode` off (capture built 2026-12-01, report-only) | 0 / 50 ok shadow quotes | registered 2026-12-01 (efficiency review J1): beside each after-close exit swap one read-only Jupiter `/build` quote for the same amount, taken AFTER our own sale landed (biased against `/build` on thin pools); `met` = median build − landed ≥ +15 bps AND > 0 in the smallest-gap tercile | registered | wait |
| [degen-lane](degen-lane.md) | `degenLaneMode` enforce (prod since 2026-12-27; code default shadow) | 0 / 20 bot degen closes | operator instruction 2026-12-27: entries into pools with TVL $15k–$100k, size capped at 2 % of pool TVL, 5-min profit grace. Review rule registered before any data | registered (report only) | none |
| [straddle-llm-decision](straddle-llm-decision.md) | `harvestStraddleDecisionMode` rule (code default) | 0 / 20 decisions | operator instruction 2026-12-27: the model decides a round-trip harvest (cash, or re-centre in place over bins it chooses) instead of the trend rule. Review rule registered before any data | registered (report only) | none |
| [runup-entry](runup-entry.md) | `runupEntryMode` shadow (code default) | 0 / 20 two-sided entries | operator instruction 2026-12-28: the "do not chase a pump" rule is gone; a deploy into a pool that rose ≥ 20 % in the window opens 54 bins below / 5 above. The research found NO gain (−0.28 % of capital per entry vs the SOL-only ladder, CI −0.75 … +0.09, n = 128). Review rule registered before any data | registered (report only) | none |
| [top-lists](top-lists.md) | `topPerformersWindows` 1h, 2h, 24h (code default) | 0 / 20 closes | operator instruction 2026-12-29: read Meteora's 1h and 2h Top Performers lists beside the 24h one, with every other candidate's limits. Expectation: few extra entries, mostly pools that earn too little for the 1h search. Review rule registered before any data | registered (report only) | none |
| [deploy-research](deploy-research.md) | `deployResearchMode` off (code default) | 0 / 20 closes | operator instruction 2026-12-29: before a deploy decision the screener may ask for more facts (read-only, 2 rounds, 6 reads, 45 s). Expectation: none known. Review rule registered before any data | registered (report only) | none |
| [wide-range-big](wide-range-big.md) | `wideRangeForBigMode` off (code default) | 0 / 15 closes | operator instruction 2027-01-01: deploys of ◎3 or more open a range whose bottom is 60 to 70 % under the price. Expectation: none known; the stop loss fires before the bottom is reached. Review rule registered before any data | registered (report only) | none |
| [position-agent](position-agent.md) | `positionAgentMode` off (code default) | 0 / 20 deferrals | operator instruction 2026-12-28: a model watches every open position, may defer a rule's close within bounds and close on its own after two looks. Expectation: deferral does not help (the earlier model judge vetoed 78 of 78). Pass rule registered before any data | registered (report only) | none |
| [regime-throttle](regime-throttle.md) | none (replay only) | 62 low / 30 | registered 2026-12-25, run 2026-12-26: low group Σ −◎0.119 (+0.037 without its worst day), +0.62 pp better per deploy than the rest (CI −1.41 … +2.74). Rule: skip bot deploys while the number of tokens passing admission in 24 h is in the lower third of the last 28 days; Σ net of the skipped group must be < 0 and ≥ 1.5 pp below the rest. No earlier test conditions on supply; likely `insufficient` | not_met | none |
| [size-tiers-by-token-age](size-tiers-by-token-age.md) | none (replay only) | 132 and 364 / 60 per tier | registered 2026-12-25, run 2026-12-26: Σ Δ +◎0.902 = 0.27 % of capital, CI −0.26 … +2.31; six of seven checks pass; reversed at a 72 h boundary; half of it is CRAWL-SOL. Rule: capital-neutral re-weighting of realised results, new (≤ 24 h) at 1/6 of proven, with fee-dilution and exit-impact terms; Σ Δ ≥ 0.25 % of capital with its CI above 0. Token age showed no signal on 451 closes (11-28), so the prior is low | not_met | none |
| [wide-range-loose-stop](wide-range-loose-stop.md) | none (replay only) | 336 / 150 positions | registered 2026-12-25, run 2026-12-26: W +◎0.345, live +0.152, shrunk live ladder +0.023; W − control +0.321 (CI −0.04 … +0.68); post-close fees halved: W −0.041; 49 entries truly wide. Rule: lower edge −75 % near the high, else −55 %, stop −50 %, 0.30 × size (same SOL at risk) vs the deployed ladder with its −15 % stop AND vs that ladder shrunk to the same SOL per bin; post-close fees halved in the rule. Related and failed: wider stop, wider / no trailing, loose exits (yunus), held-loss floors — none changed the width | not_met | none |
| [shape-by-volume-trend](shape-by-volume-trend.md) | none (replay only) | 95 and 228 / 40 per bucket | registered 2026-12-25, run 2026-12-26: declining: bid-ask +◎0.948 over spot, healthy −0.141; interaction +1.23 pp (CI −0.24 … +2.93); +0.026 with close times fixed. Rule: bid-ask vs spot on the same entries, 3 h volume against the 3 h before (declining 0.30–0.80); the rule tests the INTERACTION, because unconditional bid-ask is rejected (`hybrid-shape`) | not_met | none |
| [entry-distance-from-high](entry-distance-from-high.md) | none (replay only) | 72 and 119 / 40 per band | registered 2026-12-25, run 2026-12-26: stage A: pullback − near = −0.43 pp (CI −2.49 … +1.73), halves +1.37 / −1.27; operator arm −1.60 pp; no stage B. Rule: net % of entries 40–55 % under the high (≤ 41 d of hourly candles) vs within 20 % of it, ≥ 2 pp; partly seen: the 24 h version pointed the other way (`dip-entry-retracement`, rejected), so a forward stage B is required; operator arm reported only | drop | none |

The five rows registered 2026-12-25 test one trader's practices on our own history. They are one family and
were run and reported together on 2026-12-26: none is met. With five tests, one passing by luck would not have
been surprising; none passes even before any correction. Three share the same price paths
and the same CRAWL / TWO / BEAT positions, so they are not independent.

The three rows registered 2026-11-24 come from the review of the operator's manual positions
(178 since 09-26). `grace-profit-lock` has a forward shadow capture since 2026-11-24 and is in
`scripts/experiments/definitions.js` (population `bot_and_operator`; a `met` gives
`build_enforce`, never `promote`); the other two are not: one needs the tick history, and the
backstop stop is graded by hand from the export until it has enough records.

**Data caveat for every row:** the export has no bot close after 2026-11-13T04:42Z (only seven
operator closes on 11-22/23), so every bot population has been frozen for 10 days.

## Rejected — do not re-test without new evidence

- **Loss floors and path rules on HELD positions** (exit-rule review 2026-12-06, `docs/research/2026-12-06-exit-rule-review.md`): close at the first −10 / −15 / −20 / −25 / −35 % wins on closes to 11-08 (+◎2.4 … +◎3.8) and loses on closes from 11-09 (−◎2.5 … −◎4.5); the same sign flip for dwell under water (−15 % for 30 min), price ≤ −30 % under entry, pool TVL ≤ 60 % of entry with a loss, a 20 pp drop in 30 min, ≥ 30 bins under the range for 30 min, young-token loss floors and an all-venue liquidity drop. They fire at the bottom of young-token dips that were held through to a profit. `hold-stop-25` stays under its own forward test.
- **Parameter changes for non-held positions** (same review, 39 variants per owner): tighter stops (−8 … −12 %), wider or peak-scaled trailing, shorter adoption grace, other take-profit levels — none holds on both periods once the largest contributor is removed.
- **Flow guard armed by default** (`flow-guard`, 2026-12-06): not met at 15 shadow would-fires (10 / 15 closed lower, Σ −◎2.37, but 9 / 14 without the largest contributor; need ≥ 2/3). Liquidity-pull and sell-pressure would-fires were as often followed by a higher close as a lower one (Σ +◎0.88 and +◎0.21). The guard stays a per-position operator tool; holder exodus alone is under forward test (`flow-guard-holder-exodus`).
- **Round-trip harvest on HOLD / in the profit grace** (`hold-roundtrip-harvest`, 2026-12-02): not met on 31 positions (Σ ◎+2.20 from two disasters, 8 better / 18 worse, first half negative). The harvest state proves the position is all SOL, not that the price has left: in half the cases it came back within minutes and earned more fees.
| idea | date | evidence |
|---|---|---|
| Peak-crash exit | 2026-09-25 | fires 4× in 30 d (0× on bot deploys ahead of trailing); best variant +0.21 SOL / 30 d with more truncations than saves |
| Slow-bleed exit | 2026-09-25 | fires 2× in 30 d, both on positions that recovered; reaches none of the 37 disasters (they are fast, < 7 h) |
| Tighter stops (−6 … −12 %) | 2026-09-25 | net negative on 380 scored closes; −15 % stays |
| Bin-estimated trailing trigger | 2026-09-29 | 381-close stack replay: every variant net ≤ 0; 43 live trailing closes: +0.5 pp on 22 but 8 closed on earlier wicks (−14.9 pp) |
| Fee-acceleration entry filter | 2026-10-04 | decelerating 128 deploys +0.24 % / 12 % disasters vs accelerating 182 −0.31 % / 8 %; non-monotone, sign flips by period (339-deploy re-run: same verdict) |
| Downtrend (falling-token) entry gate | 2026-09-29 | 24h ≤ −30 %: +0.04 SOL, 12 winners lost — noise |
| Pump gate extended to young pools (≤ 24 h run-up) | 2026-10-02 | run-up ≥ +300 %: 40 deploys, +1.92 %, 78 % wins, 0 disasters — it would skip the best deploys |
| Loss floor on held positions | 2026-10-02 | 58 held positions: actual −0.17 SOL; −20 % floor −0.26, −30 % −0.89 (half the breaches recovered); a forward-only second look at −25 % on held positions the thin-pool limit does not cover is registered as [hold-stop-25](hold-stop-25.md) (2026-11-25) — the rejection stands until it is graded |
| Trailing on held positions | 2026-10-02 | arm 10–20 % all worse; arm 30 / drop 15 better on only 10 fires; second look 2026-11-25 on capital-basis paths: 15 / 7.5 + stop −15 over 65 positions Σ −◎1.10 (one +65 % recovery, CRAWL, carries −◎2.39), 22 / 22, first half negative ([managed-hold-trailing](managed-hold-trailing.md)) |
| Hold-age alert (pool-age-scaled T of 6 / 24 / 48 h) | 2026-11-25 | 32 events: final below the event figure in 56 % (need 60 %), Σ (event − final) −◎0.65 ([hold-age-alert](hold-age-alert.md)) |
| Two-sided first deploy as the default | 2026-10-02 | −3.5 … −4.9 SOL over 182 deploys (memory: two-sided entry replay) |
| Rapid re-entry cooldown | 2026-07-29 (reverted), removed 2026-09-25 | no penalty for rapid re-entry (the apparent one was a June artifact); blocks cost idle SOL |
| Roll-up / re-centre engine | 2026-09-25 | −4 SOL live, ≈ break-even under gates; re-centring at the top is LVR (≈ 3 % on a 20-bin retrace) |
| Bid-ask flip on the current exit stack (re-shape converted bins as top-heavy asks every 10–20 bins down, close time unchanged) | 2026-11-23 | 361-position bin-level replay: capital ◎+0.85 vs fees ◎−0.59 → Σ ◎+0.18 (90 % CI −0.07 … +0.46), 67 better / 90 worse, first half negative ([bidask-flip](bidask-flip.md)) |
| Hybrid initial shape (50 % spot + 50 % bid-ask on the same single-sided range; also 30/70, 70/30, 100 % bid-ask, 100 % curve) | 2026-11-25 | 332-position bin-level replay, close times fixed: 50 / 50 Σ ◎+0.13 (90 % CI −0.10 … +0.38), 77 better / 176 worse, first half negative; capital +1.14 vs fees −1.06 — a smaller position near the price bought with fee income; no mix separates from zero ([hybrid-shape](hybrid-shape.md); HawkFi post assessment in docs/research) |
| Dip entry (deploy after a 0.382–0.786 retracement of the 24 h leg; X post "Dip Hunter Strategy") | 2026-11-27 | 353 bot deploys since 10-02: zone 134 mean −0.21 % vs rest 219 −0.03 % (difference −0.18 pp, 90 % CI −1.65 … +1.25), disasters 11.2 % vs 10.0 %, sign flips between halves; entries nearest the high did best (+1.13 %), nearest the low worst (−1.07 %). Entry timing only — narrow width and a pre-placed range are untested ([dip-entry-retracement](dip-entry-retracement.md)) |
| Wider trailing for operator positions in young tokens (2.1 / 2, 3, 5; drop ¼ of the peak; 8 / 3) | 2026-11-30 | 122 operator positions (token < 72 h at entry), paths extended 6 h past the live close: primary 2.1 / 3 Σ Δ −◎0.250 (CI −0.46 … −0.04), 3 better / 15 worse; every variant fails; the live close comes while the price is already falling and the wider exit fires ~11 min later, lower; young-token mcap 3 h after an operator trailing close median −17 % (8 / 28 up) ([operator-trailing-young](operator-trailing-young.md)) |
| Bid-ask flip with yunus's own exits (flip every 10–15 bins, take profit +10 %, stop −10 % only after a bounce, hold ≤ 48 h) | 2026-12-18 | 352 bot positions carried past the live close on the pool path: Σ ◎+4.97 vs live but all of it extrapolated fee income (fee-halved −1.55), capital −5.9 worse, 27 % of positions at ≤ −10 % vs 7 %; the flip adds nothing over the same exits (V1 − V3 −◎0.05) ([yunus-flip-own-exits](yunus-flip-own-exits.md)) |
| Regime throttle (no deploys while few pools qualify) | 2026-12-26 | 62 low-supply deploys Σ −◎0.12, but better per deploy than the other 79 (+0.62 pp, CI −1.41 … +2.74); one day decides the sign ([regime-throttle](regime-throttle.md)) |
| Size tiers by token age (≤ 24 h at a sixth of the size) | 2026-12-26 | 496 bot closes, capital-neutral: +◎0.90 (CI −0.26 … +2.31), half of it one held position, reversed at a 72 h boundary ([size-tiers-by-token-age](size-tiers-by-token-age.md)) |
| Wide range (−75 / −55 %) + −50 % stop + 0.30 × size | 2026-12-26 | 336 positions to 48 h: +◎0.32 over the same ladder shrunk (CI −0.04 … +0.68), −◎0.06 with post-close fees halved ([wide-range-loose-stop](wide-range-loose-stop.md)) |
| Bid-ask when 3 h volume declines, else spot | 2026-12-26 | 95 declining entries +◎0.95, but interaction CI −0.24 … +2.93 pp and +◎0.03 with close times fixed; other volume definitions reverse it ([shape-by-volume-trend](shape-by-volume-trend.md)) |
| Entry after a 40–55 % pullback from the 41-day high | 2026-12-26 | 119 against 72 bot entries near the high: −0.43 pp (needed +2.0), halves disagree ([entry-distance-from-high](entry-distance-from-high.md)) |
| Removing trailing / wider trailing (3 / 1.5 … 15 / 7.5, proportional drop, net-cost gate) | 2026-11-25 | 260 bot positions with paths extended past the live close: no trailing −◎4.80 (35 / 55), 5 / 2.5 −◎2.39, 10 / 5 −◎4.42; released positions mostly ran into the −15 % stop ([trailing-threshold](trailing-threshold.md)) |
| Sub-1 % frozen harvest | 2026-11-08 | studied, leave as is (evidence figure not recorded in CLAUDE.md) |
| Probation stop on re-entries | 2026-10-17 | would have cut CRAWL (+66 %) and HIGGS: −◎2.5 |
| Max hold under 240 min / naive best-T evolver | 2026-11-07 | every T < 240 negative; a best-of-40 evolver lost out of sample |
| Post-stop cooldown 48 h | 2026-11-08 | fails on one +66 % outlier (CRAWL-SOL) |
| Early grace release as a rule | 2026-10-11 | 76 graces: fixed 60 min +2.01 SOL vs early release −0.28 |
| Shorter straddle grace (15 / 30 min, harvest − K floor) | 2026-10-03 | 60 min +0.135 SOL vs 30 min +0.096, 15 min +0.075, no grace +0.098 |
| Straddle trend gate as a predictor | 2026-10-03 | price up 2 h later after only 8 of 22 passes (avg −0.2 %) |
| Bear-case debate veto | 2026-07-27, removed 2026-09-25 | veto on 78/78 calls, including both of the day's winners |
| Breakeven profit ratchet | 2026-07-27, removed 2026-09-25 | byte-identical to no ratchet at trailing 2/1.5 |
| Adaptive (vol-scaled) trailing | removed 2026-09-25 | trigger pinned at 8 %, 0 trailing exits in 4 days |
| Surge-decay exit | OFF 2026-09-25 | 26 closes netted +0.012 SOL at a 35-min average hold; closes ladders as the oscillation regime begins |

## Ungraded — no gradable capture

| rule | key | what capture is needed |
|---|---|---|
| Close-efficiency gate | `closeEffGateEnabled` | `[CLOSE_EFF_SHADOW] would-defer` is log only — a `close_eff_shadow` stamp (first would-defer: at, gross pnl, estimated net, threshold) on the record |
| TWAP wick guard | `twapGuardEnabled` | only a deferral counter reaches the record — the would-defer reading and the pnl one deferral later |
| Swap slippage cap | `swapSlippageCapEnabled` | `[SLIPPAGE_CAP_SHADOW]` is log only — the cap that would have applied + realized slippage bps on `exit_swap` |
| Adoption-PnL shadow | `adoptionPnlShadowMode` | `adoption_pnl_shadow` is captured (null on all 215 carrying records) but records a divergence, not an outcome — needs a pass rule and the counterfactual exit |
| Hold downside (listed above as report-only) | `holdDownsideMode` | `hold_downside_shadow` lives on the position only; perf-record.js does not copy it |

## Files

- `scripts/experiments/definitions.js` — the experiments (rule text, thresholds, fields)
- `scripts/experiments/lib.js` — pure graders, bootstrap, revert check, human formatter
- `scripts/experiments/grade.js` — CLI
- `test/experiment-grader.test.js`
- `.experiments/` (gitignored) — local board and daily status

Note: `docs/` is in `.gitignore`; files here are committed with `git add -f` like `docs/plans/`.
