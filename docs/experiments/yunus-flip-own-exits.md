---
id: yunus-flip-own-exits
config_key: null
status: registered
mode: none
registered_at: 2026-12-18
enforce_built: false
---

# Bid-ask flip WITH yunus's own exits (take profit +10 %, stop −10 % only after a bounce, hold ≤ 48 h)

## Claim
yunus (@0xyunss) runs the bid-ask flip together with his own exit policy, not ours: re-shape the
converted bins as top-heavy asks every ~15 bins of decline (latest post: every 10 %), take profit at
≥ +10 %, stop at −10 % but only after a bounce, average hold 16 h. Run that way on the bot's own
deploys, it ends with more SOL than what the bot actually booked, AND the flip itself adds value
beyond the exit policy (the same exits without the flip do worse).

Source: X posts and article of 2026-11-19 / 11-22 (memory `meridian-yunus-bidask-flip`; session
notes `yunus/report.md` of 2026-12-18 — the Meteora Club video in that study is Michael Zogot's
"Layer Cake", not yunus, and is not tested here). Operator request 2026-12-18: "test the flip the
way Yunus actually runs it".

## What was known at registration (2026-12-18, before any data for this replay was cut)
- `bidask-flip` (2026-11-23, NOT MET): the flip with OUR exits and the close time unchanged,
  361 bot positions 09-26 → 11-13: capital ◎+0.85 vs fees ◎−0.59, Σ ◎+0.18 (CI −0.07 … +0.46),
  67 better / 90 worse; with the trailing re-run on the flipped path ◎−1.89. Its own conclusion:
  the trailing exit closes before the price reaches the re-added asks; the full method (hold for
  +10 % with a late stop) changes the close time and needs its own registration and a post-close
  price path. That is this file.
- `trailing-threshold` (2026-11-25): with trailing removed, released bot positions mostly ran on
  into the −15 % stop (no trailing −◎4.80 over 260 positions, fees after the close = 0). That is
  evidence that holding longer on our population is costly; it was not computed with a +10 % take
  profit, a bounce-gated stop or a flip.
- Toy model (2026-11-23, no fees): the flip weakly dominates the passive ladder on any bounce and
  changes nothing on the way down.
- Not seen: any per-position result with these exits, any post-close path of this population cut
  for this purpose.

## Population (fixed before data)
- Perf records of bot deploys: not `adopted` (and `owner` not "operator" where present), not a
  rebalance leg, closed (`recorded_at`) 2026-09-26T00:00Z → the export time, with deploy time
  (`recorded_at` − `minutes_held`) + 48 h ≤ the export time (else `horizon_not_reached`).
- Excluded, each counted with its reason (the `bidask-flip` / `hybrid-shape` exclusions):
  `straddle_count` > 0; `rebalance_count` > 0; `was_held` true, plus CRAWL-SOL 69F2FsPS by address
  (held; records before 2026-10-11 carry no `was_held`); strategy not spot / bid_ask; missing
  geometry (`bin_range`, `bin_step`, `amount_sol`); non-SOL quote; < 2 own ticks in the hold; first
  own tick > 15 min after the deploy; first own tick > 10 bins under `bin_range.max` (re-ranged
  without a counter); model error > 1 pp (below).
- **The post-close path (the counterfactual needs it, because these exits change the close time).**
  The position is carried past our live close on the POOL's active-bin path to the 48 h horizon:
  1. internal pool ticks: every `price_ticks` row (poller or socket, any position) whose
     `pool_address` is the position's pool, after the live close, and `post_close_ticks` rows of
     the pool (exist only since 2026-12-06, 6 h each) — the true active bin;
  2. GeckoTerminal OHLCV of the pool, 5-minute candles (`aggregate=5`, `currency=token`, one
     request of ≤ 1000 candles covering deploy − 1 h … deploy + 49 h), converted to bins as in
     `operator_trailing_replay.js` (O→L→H→C on a green candle, O→H→L→C on a red one, a quarter
     candle apart; bin = ln(price)/ln(1 + binStep/1e4) + offset, the offset the median of
     (own or pool tick bin − ln(close)/ln(1+s)) over candles that contain a tick, ≥ 3 such candles
     and MAD ≤ 3 bins, else the candles are unusable);
  3. merged: internal ticks where present, candle points only where no internal tick lies within
     10 min; after the last path point the active bin is held where it was (no trade, no bin move).
  A position is INCLUDED only if it has a usable candle set (rule 2) with ≥ 1 candle after the live
  close — whether or not a variant ends up needing the extension, so inclusion never depends on a
  variant's outcome. A position whose live close is already at or after deploy + 48 h needs no
  extension and is included (counted). Every other position whose path ends at our live close is
  EXCLUDED as `no_extension_path` and counted. Internal pool ticks alone do not qualify a position
  (they stop when the bot leaves the pool; holding them flat would be invented).
- Positions whose V1 / V3 exit fires on the own path before the live close are decided there.

## Model (fixed before data)
- Bin model and flip mechanics of `scripts/replay/bidask_flip_replay.js` (imported, not copied):
  bin i holds X_i tokens below / X_i·p_i SOL above the active bin; flip at active bin a = pool the
  tokens of every in-range bin above a and re-add them over those bins with SOL-value weights
  rising linearly to the top bin (top-heavy bid-ask asks); same range, no swap. Flip trigger: the
  anchor starts at the deploy's top bin; a reading with active bin ≤ anchor − N flips and sets the
  anchor to that bin (repeats; also below the range, where it re-shapes the whole range).
- Path: the own poller ticks from the deploy to the live close, then the post-close path. Each
  path point is one reading; exits are evaluated on every reading (no confirmation delay, no
  latency; exit at that reading's bin).
- Fees: crossing-weighted as in `bidask-flip`: c = recorded fees ÷ (Σ over the own-path crossings
  of the SOL value the PASSIVE ladder holds in the crossed bins); a variant earns c × (the SOL value
  its own ladder holds in each crossed bin) on every crossing of its path, own path and extension.
  A position with no in-range crossing on the own path (c undefined) earns its recorded fees in
  every variant that closes at or after the live close and 0 extension fees (counted).
  Candles under-count crossings (no intra-candle oscillation beyond O/H/L/C), so extension fees are
  a lower bound.
- pnl % of a reading = (ladder value at the reading's bin − capital + fees so far − gas so far) ÷
  capital × 100 (before the exit swap).
- Gas: ◎0.0001 per flip. Exit cost at any close = token value held at the exit bin × r, r = the
  record's own pool-basis exit-slippage ratio (clamped 0 … 10 %), else 0.3 %.
- **Baseline V4 (our live result)** = the passive model of the deployed shape on the own path to
  the recorded close, with the recorded fees, less its exit cost. Model validity: per position
  |baseline pnl % (before exit cost) − recorded `pnl_pct`| ≤ 1 pp, else excluded `model_error`;
  precondition for any verdict: median |err| ≤ 0.5 pp over the included set, else `invalid_model`.
  Δ per position = variant net ◎ − baseline net ◎ (both in the model, so costs common to both —
  entry premium, deploy gas — cancel).

## Variants (all fixed before data)
| id | flip | exits |
|---|---|---|
| **V1 (primary)** | every 15 bins (N = 15) | take profit at pnl ≥ +10 %; stop at pnl ≤ −10 % only after a bounce (B1); max hold 48 h after the deploy, then close at the bin then |
| V2 | every 10 bins | as V1 |
| V3 | none (passive ladder) | as V1 — isolates the flip from the exit policy |
| V4 | — | our live result (the baseline) |

**Bounce (B1, primary):** a reading is "after a bounce" when its active bin is ≥ k bins above the
lowest active bin seen since the later of the deploy and the last flip (that flip's reading
included), k = ceil(ln 1.05 / ln(1 + binStep/1e4)) — the price has risen ≥ 5 % from the low since
the last flip (bin step 100 → 5 bins). The stop fires on the first reading with pnl ≤ −10 % that
is after a bounce (it sells into the bounce, not into the dump). **B2 (sensitivity only):** the
same with a ≥ 10 % bounce, k = ceil(ln 1.10 / ln(1 + s)). Nothing else closes a variant: no
−15 % stop, no trailing, no OOR or TVL rule.

**Shapes:** primary = the position's actual shape and width as deployed (spot or bid_ask). Secondary
(reported, decides nothing) = "as he deploys": a bid-ask ladder of 69 bins with its top at the
deploy's top bin (`bin_range.max`), same capital, same fee constant c.

## Pass rule (registered 2026-12-18, before any data was exported)
All on V1 vs V4, Δ per position in ◎ at the actual capital, over the included set:
1. n ≥ 60 included positions (with a usable extended path) — else `insufficient`.
2. Σ Δ > 0.
3. Σ Δ > 0 without the two largest Δ.
4. better ≥ worse (|Δ| ≤ ◎0.0005 is a tie).
5. Both halves of the included set, split at the median live close time, have Σ Δ > 0.
6. Fee-halved: Σ Δ > 0 when V1's modelled fee income on crossings after the live close and on
   re-shaped bins (any time) is halved.
7. Disaster share: the share of V1 positions ending ≤ −10 % on capital (net) is not higher than
   the baseline's share (modelled baseline net ≤ −10 %) by more than 3 pp.
8. The flip itself: Σ (V1 − V3) > 0.

Verdict: all eight → `met` → a proposal to the operator only (nothing is built or switched without
the operator's word). Checks 1–7 pass but 8 fails, and V3 vs V4 passes checks 2–7 on its own →
`exit_policy_not_flip` (the exit policy carries the result, not the flip; neither is built, the
exit finding needs its own registration). Anything else → `not_met`, rejected list.

Reported beside the verdict, deciding nothing: V2, V3 vs V4 (all checks), B2, the secondary shape,
the bootstrap 90 % CI of Σ Δ (seeded), V1 hold-time distribution and exit reasons, how many V1
closes happen on a flat tail at the horizon, coverage (positions by exclusion reason; share of
post-close path minutes from internal ticks vs candles; calibration MAD), and the subset of his
stated universe — token 48–72 h old at deploy (`signal_snapshot.token_age_hours`, else
`base_token_created_at`, else `entry_pool_age_h`) and entry mcap > $300k (`entry_mcap`, else
`signal_snapshot.mcap`) — descriptive only.

**Known limits (stated now):** survivorship — pools whose candles GeckoTerminal no longer serves
are excluded; candle resolution (5 min, 4 points) vs 5-s ticks under-counts crossings (fees) and
smooths wicks (a wick through +10 % or −10 % inside a candle shows only at its high / low point);
no exit latency, no slippage beyond the ratio, no Token-2022 transfer fee, no indexer / accounting
effects of re-deposits; the bot's own close may have moved the pool (our exit swap) — the post-close
path includes that move.

## Revert rule
n/a (replay only; nothing is built).

## Grading log

### 2026-12-18 — registered
Written and committed before any record, tick or candle for this replay was exported. Code:
`scripts/replay/yunus_flip_replay.js` (to be written after this commit).
