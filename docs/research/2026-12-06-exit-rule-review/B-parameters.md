# B — Are the parameters of the automatic exit rules right? (non-held positions)

Analysis B of three, 2026-12-06. Data: the frozen export in `exitreview/data/` only. Code: `exitreview/b/` (`sim.mjs` simulator + grid, `analyze.py`, `extra.py`, `post.py`; the ladder fit is copied from `scripts/replay/operator_trailing_replay.js`). Long tables: `B-tables.md` (every variant × owner × period), `B-validation.md` (validation + held stretches), `B-post.md` (post-close direction). Nothing was changed in the repo or on the VM.

## Grid (fixed before any variant result was computed) — 39 variants
1. Stop loss: −8, −10, −12, −20, none (live −15) — 5
2. Trailing: trigger {1.5, 2.1, 3, 4} × drop {0.75, 1.0, 1.5, 2.5} — 16; scaled drop = max(1.0, k × confirmed peak), trigger 2.1, k ∈ {0.2, 0.33} — 2
3. OOR-below wait: 15, 30, 120 min, none (live 60) — 4
4. Grace: adopted grace 0 / 15 / 30 min; straddle grace 0 / 15 / 30 min (live 60 each); stop active vs paused inside the grace at all dates — 8
5. Take profit: 20, 30, 45, none — 4. One deviation from the brief, stated before results: **the live take-profit was 20 % until between 2026-11-03 and 11-11** (five closes read "target +20.00 %"; mihao-SOL sat ≥ 20.5 % un-held on 11-11 without a close), modelled as 20 → 45 on 11-07. So "45" is a variant in discovery and live only in holdout.

Baseline = live parameters of each date (trailing 2/1.5 → 2/1.0 on 11-25 10:29Z → 2.1/1.0 on 11-28 15:19Z; stop paused in grace from 10-17; 30-s reconfirm from 10-05). Selection rule (registered with the grid): per rule and owner, the discovery variant with the largest Σ Δ whose Σ without the largest contributor is also > 0, else "live".

## Population
758 closes since 09-26 without rebalance legs → excluded 27 (released from HOLD at an unknown time 11, tick vs record gap > 5 pp 12, straddled twice 2, no / too few ticks 2) → 731 simulated. 96 were on HOLD at the close: only their pre-HOLD stretch is simulated, reported apart (`B-validation.md`), because Δ there mixes in the operator's hold decision; the five known doubled-deposit positions are all in this held group and are left out of it too. **Primary: 635 never-held units, of which 567 reproduced** (bot 339 discovery / 45 holdout; operator 122 / 61). The holdout has only 45 bot units — no bot deploys since 11-28.

Δ = variant − live, ◎, gross PnL at the exit reading (15 s after the fire) minus base share × the record's own slippage ratio (else 0.3 %) − ◎0.00002; above-range exits cost 0. Earlier-than-live exits are measured on own ticks (exact up to the cost model). Later-than-live exits (looser stop, wider trailing, no TP / OOR) continue only on the pool's own continuing bin path (socket rows + sibling positions; ≤ 15-min gaps, 6 h horizon) through the passive ladder fit (fit error ≤ 1 pp required, fees after the close = 0) — **an estimate**; where no path exists the variant is "censored" and counted as Δ 0 (columns ext / cens in the tables).

## Simulator validation
Overall 660 / 731 reproduced (90 %). By era: 09-26…10-04 (market-price valuation, no reconfirm) bot 78 %, operator 67 %; 10-05…11-08 bot 96 %, operator 95 %; holdout bot 92 %, operator 99 %. Fired reproductions: median |Δt| 9–16 s, |Δ pnl| median 0.00 pp, p90 ≤ 0.85 pp.

| family | owner | n | reproduced | % | via "signalling at close"¹ |
|---|---|---|---|---|---|
| trailing_tp | bot / op | 159 / 75 | 129 / 62 | 81 / 83 | 16 / 8 |
| harvest | bot / op | 88 / 18 | 76 / 17 | 86 / 94 | 19 / 1 |
| oor_above_unfilled | bot / op | 70 / 6 | 69 / 2 | 99 / **33** | 12 / 1 |
| stop_loss | bot / op | 34 / 10 | 33 / 9 | 97 / 90 | 5 / 2 |
| young_stop / take_profit (bot) | 5 / 3 | 5 / 3 | 100 | 1 / 0 |
| take_profit (op) / oor_below (bot) | 2 / 1 | 1 / 0 | 50 / **0** | – |
| not modelled (manual, low_yield, rug, crash, tvl_floor, external) | all | 175 | 172 | 98 | – |
| pre-HOLD stretch | all | 96 | 93 | 97 | – |

¹ management-cycle phase is unknown; a close whose rule was signalling within 3 min of the recorded close counts as reproduced. Not interpretable: OOR-below (one close, not reproduced), operator unfilled cap (2/6), take profit (n 5). Unreproduced units (68 never-held) are left out of every Δ.

## Results — best-on-discovery per rule, then holdout once

| owner | rule | chosen | discovery Σ Δ (90 % CI) · b/w · w/o largest · halves | holdout Σ Δ (CI) · b/w |
|---|---|---|---|---|
| bot | stop | −10 | +0.301 (−0.16 … +0.76) · 32/8 · +0.447 · +0.21/+0.09 | −0.040 (−0.22 … +0.10) · 2/1 |
| bot | trailing | 1.5 / 0.75 | +0.350 (−0.30 … +1.05) · 80/40 · +0.118 · +0.05/+0.30 | −0.188 (−0.45 … +0.00) · 4/7 |
| bot | OOR below | 15 min | +0.043 · 2/0 | 0 affected |
| bot | grace, TP | live | – | – |
| operator | stop | −12 | +0.031 (−0.38 … +0.34) · 8/1 · +0.232 | −0.440 (−0.99 … +0.01) · 1/2 |
| operator | trailing | 1.5 / 1.0 | +0.555 (+0.21 … +0.96) · 32/5 · +0.373 · +0.23/+0.33 | +0.002 (−0.06 … +0.07) · 2/3 |
| operator | grace | stop active in grace | +0.306 (+0.02 … +0.71) · 3/1 · +0.092 | +0.036 · 1/0 |
| operator | OOR below, TP | live | – | – |

Other grid points that matter (Σ Δ ◎, b/w):

| variant | bot disc | bot holdout | op disc | op holdout |
|---|---|---|---|---|
| SL −8 / −12 | +0.01 (36/19) / −0.15 (22/8) | −0.04 / +0.04 (n 3/2) | −0.03 / +0.03 | −0.55 (1/4) / −0.44 (1/2) |
| SL −20 = none | +0.06 (3/2; 6 ext, 31 censored) | 0 | +0.28 (1/0; 6 censored) | −0.05 / −0.20 (0/1) |
| TR 2.1/1.0 (today) | +0.017 (73/17) | +0.033 (8/0) | +0.242 (28/4, CI +0.07…+0.45) | +0.003 (1/0) |
| TR 2.1/0.75 | +0.051 (78/26) | +0.060 (9/0, CI +0.02…+0.11) | +0.143 (31/7) | −0.183 (3/2) |
| TR 3/1, 3/2.5 | −0.40 (55/18), −0.63 (12/35) | −0.02, −0.09 | −0.01, −0.59 (3/18) | +0.11 (4/0), −0.03 |
| TR 4/1.5, 4/2.5 | −0.64 (13/17), −0.76 (16/33) | −0.14, −0.18 | −0.38, −0.62 (4/17) | +0.22 (5/3), +0.11 — mostly ext/censored |
| TR k 0.2 / 0.33 | −0.09 / −0.21 (CI < 0) | +0.03 / +0.02 | +0.07 / −0.24 (CI < 0) | −0.03 / −0.06 |
| Adopted grace 0 / 15 / 30 | – | – | −0.23 (11/31), −0.09 (9/28), +0.26 (8/19) | +0.40 (8/12), −0.14 (7/10), −0.32 (5/8) |
| Straddle grace 0 / 15 / 30 | −0.51 (12/20), −0.42, −0.61 | ≈ 0 (n 1) | −0.27, −0.30, −0.23 (n 3–4) | n 1 |
| TP 20 / 30 / 45 / none | ≤ 2 affected, |Σ| ≤ 0.02 | 0 | 1 affected | −0.09 / −0.01 (n 1) |

Robustness checks: dropping the 09-26…10-04 era from discovery leaves the trailing and stop signs unchanged except that **the straddle-grace result vanishes** (bot GS 0 from 10-05: +0.15, 12/14; GS 30: −0.08, 11/6) and bot 3/1 shrinks to −0.06. Operator 1.5/1.0 holds (+0.57, 27/2).

Rarely-binding rules (counts, non-held, since 09-26): low yield bot 29 / op 3 — mcap after close median +0.7 % (disc) / −3.8 % (holdout) at 60 min, 17–40 % fell > 5 %; unfilled-above cap bot 70 / op 6 — after close median −3.6 % / −7.7 % at 60 min, only 0–31 % rose > 5 % (the price mostly did not come back into the ladder); OOR below 1 close; pumped / OOR above 1; take profit 5. Stop-loss closes, bot: mcap after close median +0.3 % at 60 min, +4 % at 180 min, 34 % up > 5 % vs 31 % down > 5 % — no sign the −15 % stop is systematically early or late (`B-post.md`).

## (a) What the data supports
- **Trailing drop ≤ 1.0 and trigger ≈ 2 for bot deploys.** 2.1/1.0 beats what was live at the time in both periods (73/17, 8/0 on holdout) — exact, earlier exits. Every wider setting (trigger 3–4, drop 2.5, scaled drop) is negative for bot on discovery, several with CI below 0, and on holdout — but a wider trailing only ever exits LATER, so these are extension estimates with 57–75 % of affected units censored at Δ 0; the sign agrees with `trailing-threshold` (2026-11-25, longer candle paths), now with a holdout.
- **Stop −15 for operator positions**: every tighter level loses on holdout (−0.42 … −0.55, mostly Fortnite2 / Snowball, which recovered).
- **Adopted grace 60 min**, by count only: every shorter grace makes more operator positions worse than better in both periods (11/31, 9/28, 8/19; 8/12, 7/10, 5/8); the sums flip sign with one or two positions.

## (b) What it contradicts, and how strongly
Nothing passes the bar "discovery AND holdout agree, robust without the largest contributor". Closest:
- **Drop 0.75 at trigger 2.1 (bot)**: +0.051 / +0.060, 78/26 and 9/0, both halves of holdout positive — but the discovery CI spans 0, the half-1 sum is negative, and the operator holdout is −0.18. Weak.
- **Trigger 1.5 / drop 1.0 for operator positions**: strong on discovery (+0.56, CI > 0, 32/5, robust), flat on holdout (2/3, 5 affected). Not confirmed; the holdout operator population (young tokens, mostly on HOLD) differs.
- **Stop −10 for bot**: discovery +0.30 (32/8, robust, both halves) but −8 ≈ 0 and −12 < 0 (non-monotone, i.e. noise-like), holdout −0.04 on 3. Does not overturn the 2026-09-25 rejection of tighter stops.
- **Straddle grace shorter than 60** looked worse only because of the 09-26…10-04 era; from 10-05 it is a wash.

## (c) Not decidable from this data
- **Looser stop / no stop, no take-profit, OOR-below 120 / none, wider operator trailing on holdout**: these hold past the live close; the pool path after a close exists only ~10 min (socket rows) unless a sibling stayed open, so 95–98 % of the looser-stop units and 57–75 % of the wider-trailing units are censored (counted as Δ 0). The +0.22 for operator 4/1.5 on holdout is such an estimate and contradicts discovery.
- **OOR-below wait**: 1 close in 10 weeks; 15–120 min changes ≤ 2 positions. The rule barely binds — crash / rug / stop act first.
- **Take profit level**: ≤ 3 affected per segment; 20 → 45 changed nothing measurable.
- **Stop paused vs active inside the grace** (`grace-backstop-stop` context, not a verdict): on non-held positions an active stop would have fired 6 times in 10 weeks — bot 1 (−0.15), operator 5 (4 better, +0.34), Σ +0.19; no fire in any pre-HOLD stretch.
- Anything in the 09-26…10-04 era (67–78 % reproduction), the operator unfilled cap, the management-cycle timing (phase unknown), and fee income after a close.

## (d) Validation — above. 

## Candidates (none recommended; each needs its own forward registration)
1. **Trailing drop 0.75 at trigger 2.1, bot deploys** — shadow the would-fire next to live; pass if ≥ 40 differing bot trailing closes, Σ Δ > 0 with 90 % CI lower bound > 0, > 0 without the largest, better ≥ 2 × worse, > 0 in both halves; else drop.
2. **Trigger 1.5 / drop 1.0 for operator positions that are not on HOLD** — same checks on ≥ 30 differing operator closes, reported by token age (< 72 h vs older) because the holdout population differs.
3. **Stop −10 for bot deploys** — only with new evidence: ≥ 30 stop-region fires, Σ > 0 at −10 AND at −8 and −12 (monotone), > 0 without the largest, both halves; otherwise it stays on the rejected list.
4. Not a parameter but a gap: the post-close bin path is too short to grade any looser rule. A capture of the pool's active bin for 6 h after each close would make (c) decidable.

Variants looked at: 39 per owner × 2 periods (selection only on discovery); robustness views: era cut 10-05 and the held stretches.
