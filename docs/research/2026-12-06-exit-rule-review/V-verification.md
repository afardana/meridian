# V — independent re-derivation of H4 (`hold-dead-trade`) and H9 (`hold-sell-pressure-1h`)

Own code in `exitreview/v/` (`pop.py`, `build.py` → `ds.pkl`, `engine.py`, `h4b.py`, `h4c.py`, `h9.py`, `h9sweep.py`, `base.py`, `basis.py`, `recon.py`); built from `data/` only. `c/*.py` was read only after my numbers existed. Times UTC.

**Population** (same as claimed): operator, `hold_mode` true + `hold_set_at`, closes 09-26 → 12-06, no rebalance legs: discovery 17 (16 + SNDK FNdbkic2, mismatch), holdout 73. Released-before-close positions with hold evidence: I find 11 (claim 14); over their WHOLE life (an upper bound on any hold interval) neither rule fires, so leaving them out changes nothing.

**Method.** PnL at a snapshot / flow reading = median of the last 3 distinct poller ticks at or before that time (≤ 10 min old) — never after. Δ as briefed; base share from the snapshot's liq_x/liq_y; slippage ratio = exit_slippage ÷ (received + slippage), else 0.3 %. Two corrections the original does not make (see below): (1) **capital at fire** — Δ is computed on the capital the position held at the fire (snapshot `pnl_usd`/`pnl_pct`, SOL in solMode), assuming that capital would have ended at the record's final %; (2) **diluted percent** — before the 10-03 capital-basis fix, re-ranged positions showed live % on ~2× deposits; the snapshot basis series shows this for SI-SOL aUCZtAUG (×1.99 until 10-02 23:36) and wifout 4fz7zmt7, which are not in the known list because their last tick matches the record.

## Claim 1 — H4: turnover ≤ 0.25 AND PnL ≤ −10 % on 2 consecutive snapshots

**Original method reproduced:** D 9 fires +◎1.295 (claim +1.310), H the same 8 fires +◎2.249 (claim +2.223). Discovery set equal except tie labelling (FACTORY +0.004, FTR +0.009 near zero). **Corrected:**

| per | pair | pos | fire (UTC) | PnL at fire | final | cap rec / at fire | Δ◎ corrected | Δ◎ claim-method | closed by |
|---|---|---|---|---|---|---|---|---|---|
| D | SAPIJIJU | 6o46rs4r | 09-29 17:15 | −57.8 | −69.5 | 0.833 | +0.088 | +0.088 | manual |
| D | SI | aUCZtAUG | 10-01 03:21 | **−19.0** (live −9.5, diluted) | −41.3 | 0.909 | **+0.201** | +0.269 | manual |
| D | DUST | 9Zy1FnJ9 | 10-03 14:51 | −63.0 | −94.8 | 2.000 | +0.638 | +0.638 | manual |
| D | ART | 2j7NdhFh | 10-07 19:00 | −80.2 | −76.2 | 0.512 | −0.025 | −0.025 | manual |
| D | FACTORY | 49vHKAKV | 10-10 19:09 | −72.7 | −73.0 | 1.480 | +0.004 | +0.004 | external |
| D | CRAWL | HMAQj6ho | 10-11 02:12 | −10.5 | −46.0 | 1.406 | +0.489 | +0.489 | manual |
| D | Dacity | EBa8py9b | 10-16 12:27 | −14.2 | +5.0 | 1.000 | −0.197 | −0.197 | manual |
| D | PsyopAnime | 7qxvsaks | 10-16 15:54 | −10.8 | −12.6 | 1.000 | +0.019 | +0.019 | manual |
| D | FTR | 8LqJFPHb | 10-17 05:51 | −15.8 | −17.9 | 0.459 | +0.009 | +0.009 | manual |
| H | JIMMY | CV7AUcQh | 11-25 15:33 | −10.4 | −26.1 | 2.846 | +0.443 | +0.443 | hold_limit |
| H | FIONA | 3jyL5hyk | 11-27 08:33 | −11.6 | −48.4 | 4.014 / **1.994** | **+0.730** | +1.469 | external |
| H | JIMMY | 6rc5ij9j | 11-28 15:03 | −11.1 | −26.1 | 1.299 | +0.193 | +0.193 | external |
| H | FIONA | 9e3B5Pna | 11-29 06:15 | −10.7 | −26.4 | 2.501 | +0.391 | +0.391 | hold_limit |
| H | FIONA | 9iBf8RKg | 11-30 11:09 | −12.6 | +5.2 | 0.500 | −0.091 | −0.091 | manual |
| H | JIMMY | FwXvtLC1 | 12-01 18:21 | −15.5 | −28.4 | 1.704 | +0.220 | +0.220 | hold_limit |
| H | FIONA | 4XkzmKcC | 12-01 20:15 | −10.9 | −7.4 | 2.736 | −0.096 | −0.096 | manual |
| H | STONK | 7PuruLVb | 12-04 20:18 | −10.1 | −0.8 | 3.001 | −0.280 | −0.280 | manual |

Corrected totals: **D 9, +◎1.227, 7/2, w/o largest +0.589; H 8, +◎1.510, 5/3, w/o largest +0.781, halves by fire time +1.76 / −0.25.** FIONA 3jyL5hyk: 5 top-ups took capital 1.0 → 4.0; at the fire it held ≈ ◎2.0, so the claim's Δ on ◎4.0 doubles it (the original only uses `from_sol` when the rebase count is 1). SI: the −10 % bar is crossed on the real percent a day earlier, at −19 %.

**Field semantics.** `pool_volume` = Meteora `detail.volume` at `config.screening.timeframe` (1 h in prod throughout; same code since 06-21; snapshot volume ≈ 0.21 × Jupiter all-venue 1 h volume, consistent with 1 h). Written as `Number(volume) || null`: a failed fetch AND a real zero both give null — never 0. 3,196 of 37,970 hold-window snapshots (8.4 %) are null; treating null as reset / skip / zero gives identical fires. `pool_tvl` = `tvl ?? active_tvl` (2 nulls). One turnover > 20. 959 consecutive snapshot pairs are < 30 s apart (double writes, same volume); dedupe on/off moves D by 0.006 only.

**Look-ahead:** none found; snapshot `pnl_pct` agrees with the tick value within 0.7 pp at every fire.

**Sensitivity (corrected Δ)** — D / H ΣΔ◎:

| turnover \ loss | −5 | −10 | −15 |
|---|---|---|---|
| ≤ 0.15 | +1.07 / +2.02 | +1.11 / +1.25 | +0.93 / +1.01 |
| ≤ 0.25 | +1.20 / +1.40 | **+1.23 / +1.51** | +1.04 / +1.20 |
| ≤ 0.40 | −0.09 / −0.80 | −0.05 / −1.16 | +0.51 / −1.77 |
| none | — | +2.88 / −2.34 | — |

k = 3: +1.25 / +1.27; k = 1: +1.24 / +1.62; PnL from snapshot: +1.24 / +1.49; window from adoption: +1.23 / +1.16; cost ×3: +1.05 / +1.30; bot-held pooled: D −0.75, H +0.96 (CRAWL 69F2FsPS −2.25). A plateau between 0.15 and 0.25, a cliff one step above: at 0.40 both periods turn negative.

**Concentration.** Holdout = 3 pools (all JIMMY fires one pool, all FIONA one pool, STONK). Leave-one-POOL-out: −FIONA +0.58, −JIMMY +0.65, −STONK +1.79.

**After the fire.** Every "worse" case was closed by hand after a recovery. In holdout, **◎1.054 of the ◎1.510 comes from three positions the thin-pool limit closed at −26…−28 %** (limit OFF since 12-02); two of them (JIMMY CV7AUcQh, FIONA 9e3B5Pna) had the pool mcap +13 % / +8 % an hour after that close, so without the limit their outcome may have been better and the Δ smaller (direction only). Without those three: 5 fires, +0.456, 2/3, w/o largest −0.273.

**Base rates** (operator held): D 17 — turnover ≤ 0.25 at some snapshot 12, PnL ≤ −10 % at some time 15, both 11, fired 9. H 73 — 32 / 35 / 16, fired 8. Weighted by snapshot, 75 % of hold-window snapshots have turnover ≤ 0.25 (median 0.108); per position the mean share is 0.38 (D) / 0.26 (H). The turnover part mainly excludes young high-turnover pools; it is not a rare signal.

**Verdict: REPRODUCED WITH CORRECTIONS** — D +◎1.23 (9, 7/2), H +◎1.51 (8, 5/3; +0.78 without FIONA 3jyL5hyk). Before trusting it: (1) the holdout is 3 pools, and ⅔ of its gain is "earlier than a thin-pool-limit close that no longer happens"; (2) the turnover threshold sits next to a sign flip (0.40 negative in both periods); (3) FIONA's headline Δ is half the claimed one.

## Claim 2 — H9: Jupiter sell ÷ buy (1 h) ≥ 1.3 on 2 consecutive flow readings

**The claim misstates its own rule.** Its numbers are for sell ÷ buy ≥ 1.3 **AND PnL ≤ 0** (variant "L0" in code is `PnL <= -0`), not "no PnL bar". With literally no PnL bar: 21 fires, +◎5.13, 12/9, median fire +0.1 %, largest Fortnite2 wFZJ52bo fired at **+29.9 %** (a profit exit, not a stop).

With PnL ≤ 0 (original method reproduces: 15 fires, +◎3.86 vs claim +3.911, median fire −2.4 %, 13.0 h early). Corrected for capital at fire (FIONA 3jyL5hyk ◎2.50 of 4.01; JIMMY HVJvWFrc ◎0.30 of 0.80):

| pair | pos | fire | PnL fire | sb | final | Δ◎ | closed by |
|---|---|---|---|---|---|---|---|
| FIONA | 3jyL5hyk | 11-27 20:12 | −12.7 | 1.47 | −48.4 | +0.885 | external |
| Snowball | Bnm46T7f | 11-27 22:12 | −1.9 | 1.40 | −31.7 | +0.881 | hold_limit |
| JIMMY | 6rc5ij9j | 11-28 13:42 | −2.5 | 1.47 | −26.1 | +0.306 | external |
| Snowball | 6JRgq7JA | 11-28 14:30 | −6.4 | 1.39 | −10.8 | +0.062 | manual |
| FIONA | 9e3B5Pna | 11-29 02:36 | −1.3 | 1.40 | −26.4 | +0.634 | hold_limit |
| JIMMY | HVJvWFrc | 11-29 15:24 | −1.4 | 1.46 | +13.3 | −0.044 | manual |
| FIONA | 9iBf8RKg | 11-30 03:51 | −2.4 | 1.86 | +5.2 | −0.038 | manual |
| Fortnite2 | wFZJ52bo | 11-30 15:12 | −9.3 | 1.43 | −23.8 | +0.476 | manual |
| SIDOOR | J7VFcbZH | 12-01 12:09 | −3.1 | 1.79 | +4.5 | −0.157 | manual |
| FIONA | 4XkzmKcC | 12-01 12:21 | −1.3 | 1.48 | −7.4 | +0.186 | manual |
| JIMMY | FwXvtLC1 | 12-01 15:36 | −2.1 | 2.25 | −28.4 | +0.448 | hold_limit |
| SIDOOR | S4TTcV3t | 12-02 00:54 | −4.1 | 1.78 | +1.5 | −0.052 | manual |
| Warren | 47to7pwh | 12-02 10:30 | −30.6 | 1.36 | −24.1 | −0.107 | manual |
| STONK | 5H1dK1rQ | 12-04 00:15 | −0.2 | 1.96 | +5.2 | −0.080 | manual |
| STONK | 7PuruLVb | 12-04 01:57 | −0.9 | 1.59 | −0.8 | −0.005 | manual |

**Corrected: 15 fires of 60 covered positions (claim 58), +◎3.394, 8/7, w/o largest +2.509, halves +2.69 / +0.71.** 7 pools; leave-one-pool-out min +1.73 (FIONA out).

**Fields.** `data.sell_1h` / `buy_1h` = Jupiter all-venue USD volume. `buy_1h` is never 0 or missing; smallest firing volume $6.2k; a floor of $5k / $20k / $50k gives +3.39 / +3.21 / +3.51 (n 15/15/10) — no floor needed in this data. 19.7 % of 10,898 held flow readings are ≥ 1.3 (matches the claim); 23 of 60 positions ever had one.

**Sensitivity** (holdout only; ΣΔ◎, n): r 1.2 / 1.3 / 1.5 with PnL ≤ 0: +2.82 (20) / +3.39 (15) / +2.65 (11); with PnL ≤ −10: +0.32 / +1.14 / +2.12 (n 5); k = 3 ≈ k = 2; the 5-minute ratio instead: +0.45 (31); cost ×3 +2.97; window from adoption +3.26. **Placebo — PnL ≤ 0 on 2 flow readings, no flow condition: 42 fires, +◎2.46** (w/o largest +3.86). The 9-day window (11-27 → 12-06) was one in which held positions mostly fell; the sell ratio raises the gain per fire (+0.23 vs +0.06) but most of the sum would come from "exit held positions that are below zero" in this period.

**After the fire:** the three thin-pool-limit closes carry +1.96 of 3.39; the other 12 fires: +1.43, 5/7. 7 of the 8 H4 holdout fires are also H9 fires — the two claims are not independent evidence.

**Verdict: REPRODUCED WITH CORRECTIONS** — the rule is "sell ÷ buy ≥ 1.3 AND PnL ≤ 0"; +◎3.39 (15, 8/7), not +3.91 (9/6). Before trusting it: (1) one 9-day falling window, no discovery period, and a no-flow placebo gets ≈ 70 % of the sum; (2) 58 % of the gain is earlier-than-the-limit closes that no longer happen; (3) the claim's own text describes the rule wrongly — a forward registration copied from it would test the 21-fire no-bar rule, which also takes profit exits.
