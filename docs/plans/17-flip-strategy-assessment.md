# "Flip" strategy — implementation assessment (2026-12-06)

Read-only. Sources: the operator's description (third-party, unverified, no wallet address), the repo at `experimental` (dca8831), the frozen exit-review export (`scratchpad/exitreview/data`, closes to 2026-12-06 03:21Z). Script and output: `scratchpad/flip/sanity.py` → `sanity_out.md`, `scratchpad/flip/templates.py`. Nothing was built or changed. No trade advice.

## 1. The strategy as a state machine

Per pool, one position at a time:

1. **Enter** — choose template from the previous position's end state; swap to the template's ratio (swap BEFORE deposit); deposit spot over the template range around the active bin.
2. **Hold** — no stop, no take-profit. Average hold 16.5 h.
3. **End** — trigger **not stated**. Candidates: (a) price leaves the range on either side → position is 100 % one asset, which is exactly what the flip needs to decide the next template; (b) a timer (≈ 16–24 h); (c) fee decay / pool cooling; (d) a composition threshold (e.g. ≥ 90 % one asset). (a) is the only one that makes "holds SOL" / "stuck with the token" literal; with (b)–(d) the "direction" must be defined as price at close vs entry, or as majority asset.
4. **Re-open 6 s later** in the same pool (claimed); what ends a pool's chain (pool goes quiet, token dies) is not stated.

Templates at bin step 100 (price ratio per bin 1.01; computed in `templates.py`, passive spot model, no fees):

| | range | bins below / above | SOL share at entry | value at exit below | value at exit above |
|---|---|---|---|---|---|
| A (after "price went up", holds SOL) | −40 % / +14 % | 51 / 13 (65 incl. active) | 80 % | −25.7 % (at −40 %) | +1.5 % (at +14 %) |
| B (after "broke down", holds token) | −10 % / +64 % | 11 / 50 (62 incl. active) | 18 % | −10.3 % (at −10 %) | +24.8 % (at +64 %) |

The 80/20 is not a separate setting: a spot (equal-per-bin) deposit over an asymmetric range IS 80/20. Reaching it needs one swap of ~20 % of the position (buy token for A, sell token for B). "~55 % wide" is the sum −40 + 14; the range is 1.9× top-to-bottom, ~61–65 bins — narrower than our 69-bin ladders (98.7 % at bin step 100). A is a fee position that gives up almost nothing upside and takes −26 % on a full dump; B is a long-token position that leaves −10 % below and harvests a bounce. After a dump the bot stays long the token (A → B → B …) and never sells it except through a bounce.

**Internal arithmetic**

| claim | check | verdict |
|---|---|---|
| fees +1,208, price −1,074, positions +134.4 | 1,208 − 1,074 = 134 | adds up |
| A +126.6 (965), B −4.8 (942) | 1,907 classified; 168 positions (+◎12.6) unaccounted; 275 pool-first positions ≠ 168 | unexplained |
| wallet +81 after swaps 31 | 134.4 − 31 = 103.4 → ◎22 of further costs (≈ ◎0.011/position: gas, priority fees, non-refundable bin-array rent at ◎0.0714 each ≈ 300 arrays?) | plausible, not stated |
| +40 % in SOL | 81 / 0.40 ≈ ◎202 starting capital; consistent with 80–290 deployed | adds up |
| sizes 2–13 SOL | 2,075 × 16.5 h / 1,344 h ≈ 25 positions open on average → ≈ ◎8 each | adds up |
| fees per position | mean ◎0.58 ≈ 7 % of ◎8 vs median 8.8 % | plausible |
| fee rate | ≈ ◎21.6/day on ≈ ◎200 ≈ 10.8 %/day of capital | high but within what our meme positions realise (§4) |
| swap cost | ◎31 / 2,013 = ◎0.0154 per swap ≈ 1 % of a ◎1.6 (20 %) swap | plausible |
| 63 % exited cheaper | if closes were range exits, downside exits ≈ B entries = 45 %; 63 % ≠ 45 % | the close trigger or the direction definition is not what the text implies |
| USD | SOL $118 → $70 (−41 %); 1.40 × 0.59 ≈ 0.83 → **≈ −17 % in USD** | holding USDC beat it; holding SOL did not |

Nothing can be checked on chain without a wallet address.

## 2. Capability map (our code)

| element | status | where |
|---|---|---|
| Two-sided deposit at a chosen ratio, asymmetric range, new position | **missing for deploys** — refused twice | `tools/dlmm.js` `deployPosition` throws on `amount_x > 0` and forces `bins_above = 0` for SOL-only; `tools/executor.js` `runSafetyChecks("deploy_position")` refuses `amount_x` and `bins_above ≠ 0` |
| Two-sided via close + buy + reopen (6-s-style re-entry) | exists, restricted | `rebalancePosition` (`straddle=true, in_place=false`): closes, buys `straddle_ratio` (clamped 0.2–0.8) of the SOL proceeds, re-deposits with `bins_below`/`bins_above`; asymmetry allowed when each side ≥ 10 bins (A 51/13 and B 11/50 pass). Only the SOL→token direction; no token→SOL (template B) swap; chain depth `rebalanceMaxCount` 2 (operator override skips); executor pool re-validation |
| Two-sided in place | exists, symmetric only | `straddlePositionInPlace` (RebalanceLiquidity, ±34, 50 % buy); harvest → straddle routing in index.js |
| Spot / curve / bid-ask shape; X and Y amounts | exists | `deployPosition` strategy map → `initializePositionAndAddLiquidityByStrategy({ totalXAmount, totalYAmount })`; X decimals read from the mint |
| Range ≤ 69 bins (one account) | exists; 61–65 fits | `config.js` `MAX_SAFE_BINS_BELOW` 69, `MIN_SAFE_BINS_BELOW` 35 |
| New bin arrays (◎0.0714 non-refundable each) | refused | `assertRangeDoesNotRequireBinArrayInitialization` — a range into new price territory after a big move is blocked |
| Buy / sell the token | exists | `tools/wallet.js` `getSwapQuote`, `swapToken` (Jupiter `/order`→`/execute`); impact pre-check `straddleBuyPreCheck`, `buyImpactAbortReason` (3 % cap) |
| One position per pool, many pools | exists | executor duplicate-pool check; `duplicateBaseTokenDecision` = one position per **token** (the source ran 275 pools / 199 tokens, so several pools per token); `position-cap.js` `countPositionsTowardCap`, prod `maxPositions` 6 |
| "Busy pool" selection | exists, LLM-gated | `tools/screening.js` `RANK_ENVELOPE`, `applyRankSafetyGates`, `admitByFeeRate` (sort on fee rate), `minTvl` 100k; the deploy itself is the SCREENER LLM's tool call |
| Immediate re-entry | blocked by several cooldowns | `pool-memory.js` `recordPoolDeploy`: 3 consecutive OOR-below closes → 12 h pool + mint cooldown (a B chain in a falling token trips it), low-yield 4 h, gas-negative 6 h; `post-stop-cooldown.js` 24 h (enforce; stop-class only) |
| No stop / no TP per lane | partial | `state.js` `updatePnlAndCheckExits` has one per-position profile, `RANGE_HARVEST_PROFILE`, which suppresses only TAKE_PROFIT/TRAILING_TP; HOLD (`hold_mode`) switches off all rules but leaves the TVL exit and is operator semantics; hands-off is operator-only |
| Keep token inventory between positions | mostly missing | every close sells the base (`executor` `afterCloseSwapCall` → `swapBaseToSolWithRetry`); `close_position.skip_swap` exists but the dust sweeper (`sweepWalletDust`) sells ≤ $25 of any mint without an open position, and a sibling close sells the wallet balance of the mint |
| Accounting | partial | `net-cost.js` measures zap/straddle entry premium; a chain re-depositing carried tokens is a `close-audit.js` v7 tail cut-off → `incomplete`, then one `close-audit-group.js` `buildCloseGroups` group per pool chain (≤ 2,500 tx cap — a long chain may exceed it); per-position PnL marks carried tokens at each re-deposit, so position results ≠ wallet result (the source's own 134 vs 81) |
| Mechanical (no LLM) | exists for exits/straddles, not entries | screening is an `agentLoop`; the paper lane (`fresh-lane-paper.js`) is mechanical |

## 3. What our evidence already says

| part | our evidence | source |
|---|---|---|
| Re-centring / rolling at the top | −4 SOL live, ≈ break-even under gates; re-centring is LVR (≈ 3 % on a 20-bin retrace) | rejected list, `docs/experiments/README.md`; plan 11 |
| Two-sided first deploy as default | −3.5 … −4.9 SOL over 182 deploys vs the SOL ladder; disasters 16 → 38–48; only hindsight "unfilled above" cases gain | rejected list (2026-10-02 replay) |
| Harvest → straddle (≈ template A at the top, 50/50) | 15 straddles: gross +◎0.117, modelled +◎0.081, wallet +◎0.008 — ≈ break-even; entry premium is 51 % of the wallet-vs-model gap | `docs/research/2026-11-25-wallet-vs-modelled-gap.md` |
| Converting bins into asks on the way down (≈ template B's idea) | not met: capital +◎0.85 vs fees −◎0.59, 67 better / 90 worse, first half negative; the full "hold for the bounce" version untested | `docs/experiments/bidask-flip.md` |
| Two-sided ±34 in young top pools | paper, 40 ended entries (not yet gradable): Σ −◎1.09 per ◎1 units, 30 % ≤ −10 %; SOL ladder −◎0.33 — with stops and a 120-min box | `docs/experiments/fresh-top-lane.md` |
| No stop on young meme tokens | held operator positions −◎7.84 / 101 (68 % of all losses); loss floors flip sign between periods; 16 of 51 held positions past −15 % ended in profit | `docs/research/2026-12-06-exit-rule-review.md` |
| Fees vs price on young tokens | tokens < 6 h: fees 12.1 % vs price −18.5 % of capital | `docs/research/2026-11-28-operator-positions-study.md` |
| Immediate re-entry | operator re-opened the same pool after 52 of 92 manual profit closes, median 1.6 min, Σ +◎0.14; re-entry ≤ 30 min after a loss −◎2.66 / 27 (+◎0.15 without top 2) | `2026-12-06-exit-rule-review/TP-held.md`; operator study Q6 |

**The operator's held two-sided positions are the nearest analogue, and they differ** in: symmetric ±34 ranges (UI zap ≈ 50/50), not direction-dependent 80/20; younger, thinner pools; discretionary HOLD and hand closes instead of a fixed end rule; tokens sold at every close; holds mostly 1–10 h, not 16.5 h; one pool at a time per token.

**Not tested by us at all:** the asymmetric 80/20 chosen by the last direction; carrying token inventory across positions; a fixed "never stop" policy on a whole book; chains of many positions per pool over days.

## 4. Sanity check (exploratory, labelled)

Our closes 2026-09-26 → 12-06 (no rebalance legs, held ≥ 10 min). Price/IL = `pnl_sol` − `fees_sol_true` (includes swap costs). "Exit lower" = last poller bin < first. Two-sided operator = range ≥ 5 bins above the first observed bin. Groups chosen before looking at outcomes; no thresholds tuned.

| group | n | median hold h | Σ fees ◎ | Σ price ◎ | price ÷ fees | Σ net ◎ | median fees % cap | fees %/day of capital | exit lower |
|---|---|---|---|---|---|---|---|---|---|
| bot SOL ladder | 391 | 2.0 | +9.08 | −7.28 | 80 % | +1.00 | 2.6 % | 9.6 % | 46 % |
| bot straddled | 47 | 4.0 | +2.68 | −1.17 | 44 % | +1.12 | 6.4 % | 30.9 % | 26 % |
| operator one-sided | 125 | 1.4 | +10.61 | −16.76 | 158 % | −6.74 | 3.8 % | 23.3 % | 58 % |
| operator two-sided | 141 | 1.7 | +20.19 | −18.08 | 90 % | +0.43 | 5.4 % | 28.8 % | 45 % |
| operator two-sided, ≥ 6 h | 33 | 10.8 | +10.72 | −12.46 | 116 % | −2.12 | 10.4 % | 17.7 % | 64 % |
| — closes ≤ 11-08 | 12 | 10.9 | +1.97 | −5.31 | 270 % | −3.53 | 9.9 % | 7.1 % | 75 % |
| — closes ≥ 11-09 | 21 | 10.2 | +8.75 | −7.15 | 82 % | +1.41 | 11.4 % | 26.7 % | 57 % |
| all, held ≥ 24 h | 21 | 57 | +5.54 | −10.66 | 192 % | −5.29 | 10.3 % | 4.1 % | 81 % |

Reading: the claimed profile (median fee 8.8 % per position, 63 % exit lower, price loss 89 % of fees, ≈ 11 %/day) is close to what our two-sided positions held ≥ 6 h show (10.4 %, 64 %, 116 %, 18 %/day). The fee side is reachable; the whole result rests on price loss staying ~10 % under fees, and ours swung from 270 % to 82 % between halves. Positions left open ≥ 24 h earned 4 %/day and lost twice their fees. n is small; operator positions include discretionary closes.

A proper test needs per-pool paths (bin, fees per 5-min bucket, active-bin liquidity) for days, a swap-cost quote at every flip, and chained positions carrying inventory — none of which our position-bound data has (it stops ~10 min after each close).

## 5. Options

**(a) Paper lane — M.** Reuse `fresh-lane-paper.js` capture (batched Meteora discovery request, fee buckets, read-only Jupiter quotes, rate gate), `fresh_lane_sim.js` passive bin model (already does two-sided spot), the experiment registry. New: (1) follow a pool for its whole chain (days), not 6 h — today the lane's `freshLaneTrackHours` max is 24 and `post-close-track.js` follows ≤ 40 pools for 6 h at 60 s; (2) an entry rule for which pools start a chain (the source does not say; e.g. fee-rate admission); (3) quotes sized at ~20 % of the paper position in both directions at each flip; (4) chained simulation: templates A/B, inventory carried, close-trigger variants (range exit primary; timer secondary), no stops, pool death marked at the last reading (optimistic — say so); (5) a registered pass rule before capture (≥ N chains over ≥ 21 days, Σ net > 0 without the two best pools, both halves, fees halved, worst chain bounded). Biggest model risk: our share of the active bin is estimated from `active_tvl` ÷ 69; reading the pool's bin liquidity on chain would remove it (new RPC reads). No transaction, no rule touched.

**(b) Live "flip lane" at minimum size — L.** Behind `flipLaneMode` off | shadow | live, files:
- `tools/dlmm.js` `deployPosition`: accept `amount_x` and `bins_above` for lane deploys only.
- `tools/executor.js` `runSafetyChecks`: lane branch (token balance check, ratio sanity, no `bins_above = 0` rule); keep the pool re-validation, SOL-quote rule and bin-array guard.
- new `flip-lane.js` (pure: template, bins, ratio from end state) + a mechanical runner (no LLM): on a lane close, read end state → swap (impact-capped, `straddleBuyPreCheck`-style, both directions) → deploy.
- `state.js`: a `flip_lane` management profile suppressing stop, trailing, TP, harvest, low-yield, above-range caps; closing on range exit (and a timer variant).
- close path: `skip_swap` for lane closes; lane-inventory registry so `sweepWalletDust` and sibling closes never sell it; exit-swap early path untouched.
- cooldowns: lane exemption (or deliberate keep) in `pool-memory.js` OOR-below / gas-negative cooldowns; `position-cap.js` lane count.
- accounting: perf-record fields (`lane:"flip"`, template, carried tokens, swap cost); chain-level ledger; group-audit size limit.
- Telegram / dashboard labels.

Capital reality: the wallet is ~◎5–10; the source ran ~25 positions of ~◎8. At ◎1 × 3–5 positions: swap ≈ ◎0.2 at ~1 % = 0.2 % per flip, gas < 0.05 %, position rent ◎0.042 (refundable) — fine; a new bin array (◎0.071) would be 7 % and stays refused, so some re-entries after big moves cannot happen. Concentration is the real change: 3–5 meme tokens instead of ~25 means one token death (DUST-type −95 %) on ◎1 of ◎5 is ≈ −19 % of the book. RPC load at 3–5 is inside today's (prod `maxPositions` 6); Helius free plan's 1 send/s is enough for 2–3 tx per flip.

**(c) Not build.** Keep (a)'s evidence questions open; cost zero.

## 6. Downsides a careful reader should weigh

- **Self-reported, 8 weeks, no wallet:** survivorship (a bot that lost would not be posted) and one market regime.
- **Margin is thin:** price loss = 89 % of fees; a 10 % drop in fee income (meme volume cools, more LPs crowd the same pools) erases the edge; our own ratio ranged 82–270 % by period.
- **Inventory without a stop:** after a dump the bot stays long the token (A → B → B …); a dead token is held to zero. The text gives no exit from a dying pool.
- **The B leg loses** (39 % profitable, −4.8 SOL on 942) — it is the price of not selling; A carries everything.
- **Swap drag:** ◎31 = 23 % of position profit; unstated other costs ◎22.
- **Correlation:** all positions are meme/SOL; a market-wide meme dump hits every chain at once, in template B.
- **USD:** +40 % in SOL during a −41 % SOL move is ≈ −17 % in USD.
- **Our code fights it:** one position per token, LLM-gated entries, cooldowns, auto-sell of every remainder.

## 7. Recommendation

Do not build a live lane now: every part we have tested (two-sided default entry, re-centring at the top, asks on the way down, no stop on young tokens) came out flat or negative, and the strategy's claimed edge (fees ~11 % above price loss) sits inside the range our own positions swing through. If the operator wants to pursue it, the paper lane (a) with a registered pass rule is the honest next step, after the claims are checked on chain.

**Question for the operator first:** "Where did you find this — can you send the link or the bot's wallet address, so the 2,075 positions, the close trigger and the +81 SOL can be checked on chain before we build anything?"
