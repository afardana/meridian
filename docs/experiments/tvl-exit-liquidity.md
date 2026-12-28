---
id: tvl-exit-liquidity
config_key: tvlFloorExitLiquidityMode
status: registered (operator instruction, live 2026-11-29; forward records only)
mode: live (the liquidity gate is in effect; every hold-back is recorded)
registered_at: 2026-11-29
enforce_built: true
---

# TVL exit closes only when the pool's liquidity has actually left

## What is live
Operator instruction of 2026-11-29 after Fortnite2-SOL 3gXtmFW3 ("This is unacceptable. Please
make the ultimate solution to prevent this from happening again."): the TVL exit (pool TVL under
$10,000 on 3 readings over ≥ 5 min, confirmed by the on-chain reserves) and its distress gate
(`tvl-exit-distress`) may close a position only when, in addition, at least
`tvlFloorExitLiquidityLeftPct` (50 %; 10 … 90) of the other LPs' liquidity at the reference has
been withdrawn, on 2 readings ≥ 60 s apart with the current reading among them
(`tvlFloorExitLiquidityMode` enforce; `tvl-floor-liquidity.js`).

Measure: the pool's reserves (X base, Y quote, whole tokens; the two reserves in one RPC read, the
active bin separately) valued at the fixed reference price P0 (the active-bin price when the
reference was taken), the wallet's own share — liquidity + unclaimed fees of every position of this
wallet in the pool (siblings included) — subtracted: L = (Y − ownY) + (X − ownX) × P0. Trading can only raise
it (each bin is worth least at P0 in the state it had at P0; fees add), so a price dump alone never
lowers it. Reference: once per position, at the first management cycle with a usable on-chain read
and the own amounts (≤ 2 reads per cycle, detached), or at the first below-minimum reading if none
exists yet; re-taken once ≥ 60 s later with the lower L0 kept; a degenerate one (other liquidity
under ◎0.05 or under 25 % of the wallet's value at P0) taken afresh once it clears the bound. Verdict per usable below-minimum reading: R = L / L0 — `left` (R ≤
1 − leftPct / 100), `stayed`, `unknown` (no / degenerate reference, read unavailable or slower than
5 s, own amounts missing — a sibling's included —, the wallet's positions dominating the pool). A held-back proof: no exit, no HOLD-override stamp, one log line per
TVL streak, one Telegram line per position.

This file does not test whether to switch the gate on — the operator decided that. It registers,
before any forward record exists, how its cost or gain will be reported.

## Seen data (not counted) — exploratory
Exact reserves of past pools are not stored. With U = pool USD TVL ÷ TVL at entry (first pool
snapshot) and p = price ratio since entry, R lies between U and U / p (SOL/USD drift and the own
share ignored). Replayed through the TVL + distress + liquidity rules
(`test/fixtures/tvl-floor-liquidity-bounds.json`): Fortnite2, the 10 closes the operator called
false and PVE 4sXgrxZt are held back at every bound (U > 0.5 on every reading; PVE: closed −5.73 %,
pool at $349 two hours later — the gate now holds it); ART 5SfEQz44 (ended −18.3 %) is held back too;
WINSTON 4C4jzy4R, ART 2j7NdhFh, FACTORY 49vHKAKV, SAPIJIJU 6o46rs4r and wifout 4fz7zmt7 still close
at every bound (WINSTON up to 1 h 45 min later in the worst case, FACTORY up to 13 min later);
DUST 9Zy1FnJ9 and ART 2rZ62tQj are undetermined. A model pool shows the limit: after a −51 % dump,
a withdrawal of exactly 50 % never reads `left`; 60 % reads `left` unless the liquidity sat on the
bid side all the way to the low (R 0.59); 70 % always.

## Capture
`tvl_floor_liquidity` on the position → perf record (`buildPerfRecord`): `held_back_count` (TVL
streaks held back), `first_held_back_at`, `ratio_at_first`, `pnl_pct_at_first` (the distress
gate's usable PnL), `pool_tvl_at_first`, `min_ratio`, `worst_pnl_pct` (later below-minimum
readings), `last_held_back_at`, `alerted_at`, and on a TVL-exit close `fired_at`, `fired_ratio`,
`fired_mode`, `would_hold_back` (liquidity mode shadow: closed while the gate was not satisfied);
plus `tvl_floor_liquidity_ref` trimmed to { at, price, liquidity, pool_tvl_usd }. The record is
written only while `tvlFloorExitMode=enforce`.

## Population
Perf records (bot and operator) closed on or after 2026-11-29T00:00Z that carry
`tvl_floor_liquidity.first_held_back_at`. One case per record.

## Measure
Per record: Δ = (`pnl_pct` − `pnl_pct_at_first`) / 100 × `amount_sol` (gross vs gross; a record
whose `pnl_pct_at_first` is null is reported with its ratio instead), and whether the record ended
≤ −30 %. A top-up or withdrawal after the first hold-back is noted and the case reported separately.

## Report rule (fixed)
At 10 held-back records, or on 2027-02-28 with fewer: report n, Σ Δ, Σ Δ without the largest |Δ|,
cases better / worse, how each ended (rule or operator), the number that ended ≤ −30 % (each named,
with its `worst_pnl_pct`, `min_ratio` and how it was closed), and the worst single Δ.
- Any record ending ≤ −30 % that the gate held back and no other rule closed within 10 pp of
  `pnl_pct_at_first` → reported to the operator as "the gate let a collapse through", with the
  one-key switch-off (`tvlFloorExitLiquidityMode=off`).
- Otherwise → reported as it is. Nothing is changed automatically in either case (operator
  decision).

## Not covered
- A rug done by SELLING (price dump with the LPs staying in) raises the measure, so the TVL exit
  does not fire on it; for a held young-token position (also exempt from the −25 % hold limit) the
  only automatic exit left is the flow guard, and only if the operator armed it.
- After a dump the measure under-reads withdrawals (R ≤ (1 − withdrawn) ÷ price ratio): model
  pool after −51 %, exactly 50 % withdrawn never reads `left`, 60 % does unless the liquidity sat on
  the bid side to the low, 70 % always. Bound table: WINSTON, ART 2j7NdhFh, FACTORY, SAPIJIJU,
  wifout certainly still close; PVE and ART 5SfEQz44 are held back at the old rule's moment; DUST
  and ART 2rZ62tQj undetermined.
- LPs that withdraw after a dump and re-deposit re-centred (base sold elsewhere) read as liquidity
  leaving (reviewer: full re-centre after −70 % → R 0.354; after −50 % → 0.58) — that direction only
  restores the pre-change behaviour, never adds a close.
- Other LPs' fee claims (fees accrued before the reference), protocol-fee withdrawals and
  limit-order cancellations lower the measure like a withdrawal.
- `getMultipleParsedAccounts` shares the `getMultipleAccounts` method label / endpoint capability
  state with tools/pnl.js and tools/wallet.js; an endpoint that cannot return jsonParsed for a
  Token-2022 account yields "reserve balance unreadable" (no close).
- The own amounts come from the cycle's scan rows, read seconds before the reserves (bounded by the
  re-take and the 25 % dominance rule). A reference taken while a pool is already collapsing measures
  only what leaves after it. Positions open when this shipped take their reference at the first
  cycle after the deploy. A quiet death with the liquidity in place is no longer closed.

## Grading log

### 2026-11-30 — weekly re-evaluation (count only)
2026-11-30 export, perf records closed ≥ 2026-11-29T00:00Z: 8 (Snowball 6JRgq7JA manual,
Fortnite2 3gXtmFW3 TVL exit at 02:09Z — before the gate shipped at 03:44Z, Fortnite2 ×4 harvest /
trailing / manual, FIONA 9e3B5Pna thin-pool hold limit). With `tvl_floor_liquidity.first_held_back_at`:
**0 / 10**. Five carry `tvl_floor_liquidity_ref` (references are being taken). Nothing to report;
next count with the weekly run, report at 10 or 2027-02-28.

### 2026-12-06 — data-reading note: the shared bar moved to $5,000 (operator config change)
The operator set `tvlFloorExitUsd` to 5000 in prod on 2026-12-06 07:06 WIB (was the $10,000 default). Held-back records from this time are streaks under $5,000, not $10,000: fewer and deeper. Report records before and after 2026-12-06T00:06Z separately. The fire that led to the change: Jesus-SOL goRhWhEw, 2026-12-05T17:36Z, ratio 0.483, −26.73 %.

### 2026-12-14 14:45 WIB (weekly re-evaluation, 1,776-record export) — recount 5 / 10
KRUSTY +◎0.086, BUFFETT +◎0.097, TERMINUS +◎0.409, EET FM34tCS1 −◎0.801 (ended −55.95 %), CONCENTRIC 3fRd2xMG
+◎0.356; Σ +◎0.146; 2 ended ≤ −30 % (BUFFETT −30.56 %, EET −55.95 %). No change since 12-13.

### 2026-12-28 09:30 WIB (weekly re-evaluation, 1,994-record export) — recount 5 / 10 (unchanged since 12-14; the TVL minimum is $1,000 now)
