# Analysis C — new closing rules (counterfactual study, 2026-12-06)

Scripts: `exitreview/c/` (`build.py` → `prep.py` → `rules.py` → `agg.py` / `picks.py` / `detail.py` / `tables.py`). Long tables: `out/C-tables.md` (T1 hold intervals, T2 exclusions, T3 every variant in both periods, T4 pick details). Nothing was built; no advice.

## 1. Pre-stated families (written to `c/FAMILIES.md` before any Δ was computed)

Confirmation for every rule: the condition holds on ≥ 2 consecutive distinct usable readings (or one value standing ≥ 45 s); a reading whose PnL move is not explained by its bin move (±5 pp slack) is skipped unless it stands ≥ 15 min. Snapshot / flow conditions: 2 consecutive snapshots / flow readings. Fires once. Δ◎ = (PnL at fire × capital − base side × record slippage ratio (else 0.3 %) − ◎0.00002) − (record gross − recorded exit slippage).

| id | population | condition | grid | n var |
|---|---|---|---|---|
| B0 | P1 | PnL ≤ −X (baseline) | X 10/15/20/25/35 | 5 |
| H1 | P1 | PnL ≤ −L for ≥ T min | L 10/15/20/25 × T 30/60/120/240 | 16 |
| H2 | P1 | price vs entry bin ≤ −X % | 30/40/50/60 | 4 |
| H3 | P1 | pool TVL ≤ Y % of entry TVL AND PnL ≤ −L | Y 25/40/60 × L 0/10/20 | 9 |
| H4 | P1 | 1 h volume ÷ pool TVL ≤ v AND PnL ≤ −L | v 0.05/0.1/0.25 × L 0/10/20 | 9 |
| H5 | P1 | confirmed peak since hold ≥ P AND PnL ≤ −L | P 10/20 × L 0/10/20 | 6 |
| H6 | P1 | PnL ≥ S pp under its W-min max AND PnL ≤ −L | S 10/20 × W 10/30 × L 10/20 | 8 |
| H7 | P1 | token age at entry < A h AND PnL ≤ −L | A 24/72 × L 15/20/25/35 | 8 |
| H8 | P1 | ≥ B bins under the range for ≥ T min | B 10/30 × T 30/120/360 | 6 |
| H9 | P1 | Jupiter sell÷buy 1 h ≥ r AND PnL ≤ −L (flow, 11-27 on) | r 1.3/1.6/2.0 × L 0/10/20 | 9 |
| H10 | P1 | all-venue liquidity ≤ q × running peak AND PnL ≤ −L | q 0.5/0.7 × L 10/20 | 4 |
| N1 | P2 | PnL ≤ −L for ≥ T min | L 5/8/10 × T 60/120/240 | 9 |
| N3 | P2 | TVL ≤ Y % entry AND PnL ≤ −L | Y 40/60/80 × L 0/5 | 6 |
| N4 | P2 | turnover ≤ v AND PnL ≤ −L | v 0.05/0.1/0.25 × L 0/5 | 6 |
| N5 | P2 | peak ≥ P AND PnL ≤ −L | P 3/5 × L 3/5 | 4 |
| N6 | P2 | S pp drop within W min AND PnL ≤ −5 | S 5/10 × W 5/15 | 4 |
| N7 | P2 | token age < 24 h AND PnL ≤ −L | 8/10/12 | 3 |
| N9 | P2 | sell÷buy 1 h ≥ r AND PnL ≤ −L (flow) | r 1.3/1.6/2.0 × L 3/5/8 | 9 |

125 rule definitions (P2 run for bot and operator separately → 166 evaluations). Holder exodus (under forward test) was computed as context only.

Pick criterion (fixed in advance, applied by code on DISCOVERY): n ≥ 4 (P1) / ≥ 8 (P2); Σ Δ > 0; better ≥ 1.5 × worse; Σ without the largest |Δ| > 0; |most negative Δ| ≤ ½ Σ; largest Σ wins. No discovery variant reaching the n floor → "discovery insufficient", the same criterion applied on holdout and labelled EXPLORATORY. The T3 grid shows holdout numbers for every variant; they were printed but the choice was made by `picks.py` on discovery only.

## 2. Populations and the HOLD interval

- **P1 = held at close** (`hold_mode` true with `hold_set_at`): window = last `hold_set_at` → close. For 88 of 96 such positions HOLD was set within 1.5 h of adoption / deploy (T1), so the window covers nearly the whole life; an earlier hold / release cycle is not in the export and cannot be recovered (notes carry no hold events). 14 positions with hold evidence but released before the close are excluded (T2); SNDK-SOL FNdbkic2 is excluded (last tick +6.7 % vs record +16.1 %). Doubled-deposit paths rescaled by record ÷ last tick: EET-SOL FM34tCS1 (×1.92), ART-SOL 2rZ62tQj (×2.01), darwin-SOL DsLQcv6k (×2.04), JIMMY-SOL 9gH8jqU9 (×2.01), Snowball-SOL 6f27z4B8 (×1.65); results without them are in T4.
- Usable P1: discovery 16 operator + 4 bot-deployed-held, holdout 73 operator + 2 bot. Discovery operator held positions are mostly the October disasters (10 of 16 ended ≤ −20 %, Σ gross −◎6.08); holdout has 17 such disasters (−◎11.47) but also 14 held winners ≥ +15 %.
- **P2 = no hold evidence**, window after the 60-min adoption grace (operator) or from deploy (bot); usable: bot 377 / 49, operator 91 / 31 (discovery / holdout); 19 non-reconciling paths excluded.

**Whether discovery could choose:** for P1 the 16 operator positions are enough to rank variants, but they are a biased sample (October thin-pool collapses), so every loss-type rule scores positive there. H5 (2 fires), H7 (operator token age not recorded before 11-09) and H9 / H10 (flow data from 11-27) had no usable discovery sample → exploratory only. P1 bot (4 positions) never reached n = 4 with a positive variant. P2 operator: no variant reached n = 8 with a positive sum.

## 3. Results — picks, discovery vs holdout (operator held positions unless stated)

| family | pick | mode | D n | D ΣΔ◎ | D b/w | D w/o largest | H n | H ΣΔ◎ | H b/w | H w/o largest | H halves | H ΣΔ cost ×3 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| H1 dwell | L15 T30 | test | 10 | +3.105 | 8/2 | +1.681 | 13 | **−3.054** | 8/5 | −1.126 | +0.50 / −3.55 | −3.530 |
| H2 price | ≤ −30 % | test | 14 | +3.302 | 12/2 | +2.036 | 33 | **−0.699** | 20/13 | +1.095 | −0.59 / −0.11 | −1.920 |
| H3 TVL decay | ≤ 60 % & L10 | test | 11 | +1.524 | 7/4 | +0.658 | 15 | **−3.894** | 5/10 | −2.202 | −2.66 / −1.24 | −4.691 |
| H4 dead trade | turnover ≤ 0.25 & L10 | test | 9 | +1.310 | 6/2 | +0.660 | 8 | **+2.223** | 5/3 | +0.772 | +2.19 / +0.03 | +1.998 |
| H6 fast drop | S20 W30 L20 | test | 8 | +3.174 | 8/0 | +1.908 | 17 | **−4.498** | 8/9 | −2.704 | −2.51 / −1.99 | −5.270 |
| H8 below range | ≥ 30 bins, 30 min | test | 8 | +1.634 | 6/2 | +0.867 | 10 | **−0.352** | 5/5 | +1.326 | +1.87 / −2.23 | −0.784 |
| H5 round trip | peak ≥ 10 & L20 | EXPLOR. | 2 | −0.163 | 1/1 | — | 5 | +1.542 | 5/0 | +0.479 | +0.37 / +1.18 | +1.390 |
| H9 sell pressure | sb 1 h ≥ 1.3, L0 | EXPLOR. | 0 | — | — | — | 15 | +3.911 | 9/6 | +2.453 | +3.36 / +0.56 | +3.472 |
| H7, H10 | none eligible | EXPLOR. | 0 | — | — | — | all 12 variants negative on holdout (−1.2 … −4.1) | | | | | |
| N4 (P2 **bot**) | turnover ≤ 0.1 & L5 | test | 20 | +0.339 | 12/8 | +0.201 | 3 | +0.065 | 2/1 | +0.014 | — | +0.044 |
| P2 operator, P1 bot, other N families | no eligible variant | — | | | | | | | | | | |

Six P1 picks were tested; **five fail on holdout**, one (H4) holds. The losers share a cause: they fire at the bottom of young-token dips the operator held through — Jesus-SOL 4d8rbvBQ (fires −26…−32 %, ended +45.8 %), Jellykit-SOL HNkxvx6K (−28…−37 % → +15.3 %), INFINITE-SOL 5JWbMYAz (−18…−27 % → +16.8 %), WINSTON-SOL 2MFT8j5w (−32 % → +17.9 %), Snowball-SOL UzWyKKJ2 (−21…−25 % → +11.1 %).

**H4 detail.** Discovery caught DUST-SOL (+◎0.650, fire −62 %, 60 h before the close), CRAWL-SOL HMAQj6ho (+0.489, fire −10.5 % → −46 %), SI-SOL (+0.273); cut Dacity-SOL (−0.206, −15.1 % → +5.0 %). Holdout caught FIONA-SOL 3jyL5hyk (+1.450, −12.2 % → −48.4 %, 99 h early), JIMMY-SOL CV7AUcQh (+0.441), FIONA 9e3B5Pna (+0.389), JIMMY FwXvtLC1 (+0.220), JIMMY 6rc5ij9j (+0.196); cut STONK-SOL 7PuruLVb (−0.285, −10.3 % → −0.8 %), FIONA 4XkzmKcC (−0.098), FIONA 9iBf8RKg (−0.091, → +5.2 %). Median fire 999 min (holdout) / 2,735 min (discovery) before the close, at −11 / −15 %. All 9 H4 variants are positive in both periods (seen after the pick). Weaknesses: the holdout fires sit in 3 pools (FIONA ×4, JIMMY ×3, STONK); FIONA 3jyL5hyk had 5 capital changes (Δ on mismatched capital — without it +◎0.772, 4/3); **pooled with the bot-deployed held positions, discovery is −◎0.387** because CRAWL-SOL 69F2FsPS fired at −12.6 % and ended +66.4 % (Δ −2.251); three holdout catches are compared with thin-pool-limit closes at ≈ −26 %, a limit that is OFF since 12-02 (real outcomes now would be the same or worse — not measurable). Every holdout fire with a known token age (7 of 8) was in a token ≥ 110 h old at entry; it never fired on the young-token winners (their turnover stays high).

## 4. Baseline — close every held position at the first confirmed −X % (operator)

| X | D n | D ΣΔ◎ | D b/w | D w/o largest | H n | H ΣΔ◎ | H b/w | H w/o largest | bot-held D (context) |
|---|---|---|---|---|---|---|---|---|---|
| 10 | 15 | +3.768 | 12/3 | +2.095 | 40 | −2.947 | 20/20 | −4.469 | 4: −1.685 |
| 15 | 15 | +2.889 | 11/4 | +1.324 | 33 | −3.256 | 16/17 | −1.479 | 4: −1.794 |
| 20 | 13 | +3.349 | 10/3 | +1.911 | 25 | −2.530 | 16/9 | −0.736 | 3: −1.901 |
| 25 | 12 | +3.383 | 10/2 | +2.024 | 21 | −4.537 | 6/12 | −2.743 | 3: −2.155 |
| 35 | 9 | +2.364 | 7/2 | +1.225 | 7 | −2.632 | 2/5 | −0.940 | 3: −2.415 |

Every floor wins on discovery and loses on holdout (cost ×3 makes holdout worse: −4.6 … −5.3). By entry TVL on holdout the sign is the reverse of `hold-stop-25`'s seen context: −25 % on entry TVL < $100k −◎5.34 (19 fires, 5/11), ≥ $100k +◎0.80 (2). Comparison: the 2026-10-02 rejection (58 held positions, −20 % floor −◎0.26, −30 % −◎0.89) and `managed-hold-trailing`'s "stop −25 alone" (+◎2.70 over 30) both sit between my two periods; the period, not the threshold, decides the sign. `hold-stop-25` is under forward test — numbers only, no verdict.

## 5. Candidates worth a forward registration (≤ 4)

**1. `hold-dead-trade` (H4).** *Condition:* position on HOLD; on 2 consecutive management snapshots the pool's 1 h volume ÷ pool TVL ≤ 0.25 AND trusted PnL ≤ −10 %. *Not a duplicate:* the rejected loss floor / trailing on HOLD / hold-age alert key on PnL level, peak or time; `tvl-relative-exit` keys on TVL level; this keys on trading activity — the low-yield exit's idea (off on HOLD) restricted to a loss. *Evidence:* D +◎1.31 (9, 6/2), H +◎2.22 (8, 5/3; +◎0.77 without FIONA 3jyL5hyk); pooled with bot-deployed held D −◎0.39. *Most likely wrong because:* 7 long-held old-token positions in 4 pools carry it, and one CRAWL-type recovery (+66 %) erases a discovery's worth of gain. *Pass rule:* holds started ≥ registration date, bot and operator pooled, would-fire stamp {at, pnl, capital, turnover}; ≥ 12 would-fires from ≥ 6 pools (else insufficient, report 2027-03-31); Σ Δ > 0 and > 0 without the largest |Δ|; better ≥ 1.5 × worse; Σ > 0 in both halves by fire time; |worst Δ| ≤ ½ Σ; check 2 also without positions whose capital changed after the fire. `met` → proposal to the operator (alert or per-position opt-in), never automatic.

**2. `hold-sell-pressure-1h` (H9, exploratory origin).** *Condition:* on HOLD; Jupiter sell ÷ buy over 1 h ≥ 1.3 on 2 consecutive flow readings (no PnL bar). *New vs the rejected flow-guard default:* that guard's sell-pressure condition also needed 5 m ≥ 2 and a ≥ 15 % price drop (2 would-fires); this simpler condition fired on 15 of 58 covered held positions, +◎3.91 (9/6, +◎2.45 without the largest, +◎2.56 without capital-changed positions), median fire at −2.4 %, 13 h before the close; worst cut SIDOOR-SOL −◎0.15. *Wrong because:* holdout-only, 19.7 % of all held flow readings meet ≥ 1.3, and its catches overlap H4 and the holder-exodus test (FIONA, JIMMY, Snowball). *Pass rule:* forward only, ≥ 15 would-fires from ≥ 6 pools; the five checks above; winners cut (final ≥ +5 %) total ≤ ⅓ of Σ gains; co-firing with holder exodus reported separately. `met` → proposal.

**3. `bot-dead-trade-loss` (N4, low priority).** *Condition:* bot position not on HOLD, turnover ≤ 0.1 on 2 snapshots AND PnL ≤ −5 %. D +◎0.339 (20, 12/8, +0.201 w/o largest), H +◎0.065 (3). Fires ~100 min ahead of the −15 % stop; small stakes. *Wrong because:* holdout n = 3 and the bot opens nothing at the position cap. *Pass rule:* ≥ 20 would-fires, same checks; `met` → proposal.

H5 (peak ≥ 10 then ≤ −20 %) is not proposed: 5/0 on holdout but it is a loss floor conditioned on a prior gain (rejected family) and discovery cut darwin-SOL −◎0.51.

## 6. Looked for, not found

- **Young tokens** (H7, N7): every variant negative on holdout (H7 −1.4 … −4.1); young-token dips recovered too often. This is evidence in the direction of the operator's young-token exemption (`young-token-limit-exempt`), not a grade of it.
- **Speed** (H6, N6): fast-drop rules fire near the low (median 28 min before close on holdout) — consistent with the rejected peak-crash exit.
- **TVL decay vs entry** (H3, N3): young-token pools lose TVL with price and come back; holdout −◎3.9.
- **Dwell under water** (H1, N1) and **below-range dwell** (H8): positive only on the October disasters.
- **All-venue liquidity drop** (H10): −◎1.2 … −3.4; the flow guard's liquidity-pull result again.
- **P2 operator**: no family positive with n ≥ 8; non-held operator positions are already cut by the stop / trailing / rug rules.
- **Holder exodus** (context, under forward test): holdout 13 fires +◎2.76 (+◎4.25 without Jellykit −1.49) — seen data, not counted.

Caveats: HOLD start is the last `hold_set_at`; fires are all before the real close (exactly measurable) but exit cost in a collapsing pool is modelled, not observed (×3 shown); Δ for positions with capital changes after the fire mixes capital (flagged); bot-deployed positions on HOLD are an operator act but were reported apart per the brief.
