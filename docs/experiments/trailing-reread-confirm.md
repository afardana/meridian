---
id: trailing-reread-confirm
config_key: trailRereadShadowMode
status: met
mode: shadow (capture from the ship date); enforce built 2026-12-17
registered_at: 2026-12-01
enforce_built: true
---

# Trailing re-read confirmation (one independent re-read instead of a second changed valuation)

## Claim
When a trailing-TP threshold is first breached on a trusted, fresh valuation (and the overshoot
shortcut does not already fire it), confirming the breach by ONE independent re-read of the same
position — taken at once, through a different RPC endpoint where possible, at a slot not older
than the first reading's — and closing if the re-read agrees, would realise a better result than
the live rule (a second distinct valuation, or the same one standing `valuationReconfirmSec`).

## What was known at registration (2026-12-01)
Efficiency review 2026-12-01 (`docs/research/2026-12-01-efficiency-review.md`, item E4, M3b, M6,
M8), live logs 2026-11-22 → 12-01:
- A trailing exit waits for a second distinct valuation (`registerExitSignal`, `fresh` from
  `assessValuation`); an unchanged reading counts again after 30 s (`valuationReconfirmSec`). A
  moving position's reading changes every 20.2 s at the median (M3b).
- First breach → confirmed: 12.2 s median, 34.6 s p90 (M6, n 18 trailing exits in 10 days).
- In those 18: confirmed − first breach −0.09 pp on average, worst decile 0.41 pp; confirmed →
  realised −0.06 pp on average (M8).
- The rule exists because single spurious readings closed positions (GO-SOL +1.01 % one-valuation
  blip, a +223 % blip, SPLICE 4.32 → 8.30 %, knightcat 0.28 → 4.91 % while the bin fell). Most of
  those came from the market-price feed, replaced by the pool-price valuation on 2026-10-04.
- The prize is small: about 0.09 pp of capital per trailing close.
Nothing in this file was cut from data after this date.

## Definitions (operational, from the code)
How the slot and the re-read are obtained was simplified before any capture: see the Implementation note of 2026-12-01 below; the hypothesis, X and the checks are unchanged.

**First breach.** In the 5 s PnL poller (index.js), on a position NOT on HOLD (the hold branch
never reaches the exit registration), with `pnl_management_ready !== false`, `assessValuation`
returning `fresh: true, suspect: false`, `pnl_pct_suspicious` not true, and no
`capital_rebase_pending` on the position: the exit object that reaches `registerExitSignal`
(the single evaluator `updatePnlAndCheckExits` + `applyExitGates`, not replaced by the crash / rug
/ calm-regime fast paths) has `action === "TRAILING_TP"`, and `registerExitSignal` returns
`count === 1` and `fire === false`. `fire === false` excludes the overshoot shortcut
(`bypass_confirmation` → `confirm_ticks` 1, fires at once) and a configured confirmation of 1.
The **threshold in force** is that exit's `threshold_pnl_pct` (confirmed peak − `trailingDropPct`,
or the `trailingMinPnlPct` floor). The **first reading** is that tick's `pnl_pct` (SOL basis).
The management cycle never opens an episode (it acts on a trailing exit at once).

**Re-read.** ONE valuation read of that position, started at once and detached (never awaited by
the poller or the management cycle), bounded by 4 s: the position, its pool, its bin arrays and
the clock sysvar in one `getMultipleAccounts` through the read-only failover pool, with the
endpoint that served the first reading's clock moved to the end of the try order (so another
endpoint answers when one is healthy), valued by the same `calculateAssetAwareValue` against the
same cached Meteora deposit record and the same remembered SOL price the first reading used. Its
result is used by this capture only. It is **usable** (`reread_status: "ok"`) when it completed
within 4 s, the position account read back, the pool is SOL-quoted, the valuation quality is
`valid`, and its clock slot is ≥ the first reading's clock slot (when the first reading carries no
slot — a Meteora-API fallback row — a re-read later in time is accepted and the episode says
`slot_check: "time_only"`). Otherwise `failed`, `timeout`, `stale_slot`, `unusable` or
`skipped:<why>` (rate limit: one re-read per position per 60 s; two in flight process-wide; the
process draining for shutdown; a close in flight).

**Agrees.** The re-read's SOL-basis `pnl_pct` is ≤ the threshold in force at the first breach AND
within **X = 0.5 pp** of the first reading. Why 0.5 pp: (a) a genuine reading drifts by less than
that between first breach and confirmation in 9 of 10 cases even over 12 s (M8 worst decile
0.41 pp), and the re-read comes well under a second after the first reading; (b) it is half the
trailing drop (`trailingDropPct` 1.0 in prod), so an agreeing re-read cannot be a reading the
trailing rule would read as a different state; (c) the spurious readings the confirmation was
built against were ≥ 1 pp off (GO-SOL +1.01 pp, SPLICE +3.98 pp, knightcat +4.63 pp). A re-read
more than 0.5 pp from the first reading **contradicts** it — that count is itself a finding about
spurious first readings.

**Live outcome** (what the live rule did after the first breach, from readings the poller and the
management cycle already have — no extra read):
- `confirmed` — the live rule fired TRAILING_TP on this position while the episode was open
  (poller: `registerExitSignal` fired; management cycle: its trailing exit). Recorded: the firing
  reading's `pnl_pct` (`live_signal_pnl_pct`), its time and source; the realised figure is the
  perf record's `pnl_pct`.
- `cancelled` — the live streak was cleared by a fresh, trusted, management-ready poller reading
  with no exit signal whose `pnl_pct` is above the threshold in force at the first breach (the
  case the live rule protects against). The live outcome figure is the position's eventual close
  (the perf record's `pnl_pct`).
- `superseded` — another rule's exit signal on a fresh reading, the position closed by any other
  path (another rule, the operator, a reconcile), or HOLD set while the episode was open.
- `unresolved` — the live streak was cleared by a suspect or not-ready reading, or by a trusted
  reading at or under the threshold with no trailing exit (a close-efficiency deferral, a grace
  starting, a peak re-base), a new first breach restarted it, the process restarted, or the
  episode stayed open 15 min.

## Shadow capture (ships with this registration)
`trailRereadShadowMode` off | **shadow** (at registration no enforce existed and a stored "enforce"
ran as shadow; enforce was built 2026-12-17 — see "Enforce" below). Per position → perf record: `trail_reread_shadow` = { episodes, recent: last 12
episodes { first_at, first_pnl_pct, threshold_pct, peak_pct, active_bin, first_slot, capital_sol,
reread_at, reread_pnl_pct, reread_slot, reread_lag_ms, reread_status, endpoint_differs, agrees,
gap_pp, live_outcome, live_signal_at, live_signal_pnl_pct, delay_ms, … }, counts }. Changes no
exit, peak, signal, timing or message.

## Pass rule
Registered 2026-12-01, before any capture. Population `bot_and_operator` (rebalance legs out),
episodes pooled across records (one record can carry several).

Per episode with a usable re-read (`reread_status: "ok"`), Δ◎ (the alternative minus the live
rule, in SOL; `capital` = `capital_sol` at the first breach, else the record's `amount_sol`):
- re-read disagrees → Δ = 0 (the alternative falls back to the live rule);
- agrees, `confirmed` → Δ = (reread_pnl_pct − live_signal_pnl_pct) / 100 × capital
  (signal-time vs signal-time; the realised figure is reported beside it);
- agrees, `cancelled` → Δ = (reread_pnl_pct − H − record pnl_pct) / 100 × capital, where
  H = max(0, median over the `confirmed` episodes in the graded sample of (live_signal_pnl_pct −
  record pnl_pct)), or 0.06 pp (M8) with fewer than 5 such episodes;
- `superseded` / `unresolved` → not in the sums (reported).

Sample: ≥ **30** episodes with a usable re-read. At ≈ 1.8 trailing first breaches a day (M6
counts only the confirmed ones, so first breaches are at least that) and a usable re-read on most
of them, 30 takes about 17–21 days of bot activity. **Time arm:** 90 days (2027-03-01): under 30
then → closed `insufficient`, never `met`.

1. Σ Δ◎ over the usable episodes > 0.
2. Σ Δ◎ > 0 without the single largest Δ.
3. The `cancelled` subset (the wicks the alternative would have closed on) costs no more than half
   of what the `confirmed` subset gains: Σ Δ◎(cancelled) ≥ −0.5 × max(0, Σ Δ◎(confirmed)).
4. The re-read disagreed with the first reading in at most 25 % of the usable episodes. Reported
   separately (not a check): how many re-reads contradicted the first reading by more than 0.5 pp.
5. **Drop:** at the sample threshold with Σ Δ◎ ≤ 0 → drop (mode off).

`met` → `build_enforce`: a proposal to the operator (it changes exit timing); never automatic.

### Exit costs not modelled
Both worlds pay the same close and exit swap, so costs are left out of Δ. Check 1 compares
signal-time with signal-time for `confirmed` episodes (the re-read figure and the live firing
reading are both pre-close valuations), so the comparison is fair there; the realised figure is
reported beside it. For `cancelled` episodes the live outcome exists only as a realised close (the
perf record's `pnl_pct`, after its exit swap and timing), while the alternative's figure is a
signal-time reading — H subtracts the sample's own signal → realised gap so the alternative is not
credited with the slippage the live close paid. Remaining bias: H is a median over different
positions and may not fit a given cancelled episode; gas is equal in both worlds; the swap's size
differs by the price move between the two closes (second order).

### Known limits of the capture
- The re-read is independent of the first reading only on chain (amounts, active bin, slot,
  endpoint). The Meteora deposit record and the SOL price are the ones the first reading used, so a
  spurious reading caused by indexer lag would be reproduced by the re-read and "agree". An
  enforce built from this would have the same blind spot; the live second-valuation rule has it
  too unless the record refreshes within the wait.
- "Different endpoint" is a different key in the same failover pool; prod's endpoints are Helius
  keys, likely served by the same backend.
- The first reading's slot is the clock sysvar of the call that read the pool and bin arrays; on a
  two-call read the position account may come from a slightly earlier slot.
- With fewer than ~1 episode a day the prize (≈ 0.09 pp × capital ≈ ◎0.001 per episode) cannot be
  measured with precision at n = 30; the pass rule can establish its direction, not its size.

### Implementation note 2026-12-01
Written the same day, before any capture, after the read path changed under this registration
(efficiency C4: valuation reads record the slot they were answered at; a request-side slot floor
and endpoint steering were rejected because any extra or re-ordered request changes the shared
failover pool's health and rate state). The hypothesis, X = 0.5 pp and the checks are unchanged;
only HOW the slot and the endpoint are obtained differs from the Definitions above:
- **First reading's slot** = the poller read's C4 slot facts, lowest and highest slot of its calls
  (kept off the rows and out of the result's JSON; passed down by the poller explicitly). The
  episode stores `first_slot` (lowest) and `first_slot_max` (highest). No slot (Meteora-API
  fallback, a shared discovery read) → `slot_check: "time_only"`, as defined.
- **Re-read** = a PLAIN pooled read: the same account call a valuation read makes (no
  `minContextSlot`, no endpoint steering, no retry of its own beyond the pool's), one call for one
  position's accounts when its dependency keys are remembered (always, right after the poller read
  it). Its slot is the C4 slot of that call. **`stale_slot`** = answered below the first reading's
  HIGHEST slot (`first_slot_max`); at or above it → usable.
- **"A different endpoint where possible" is best effort only**: the pool rotates per call, so the
  re-read usually lands on another endpoint, but nothing makes it. `endpoint_differs` compares C4's
  keyless labels (`helius#k` / `other#k`); when either label is missing or `unknown`,
  `endpoint_known: false` and `endpoint_differs: null`. Field names: `endpoint_first`,
  `endpoint_reread`.
- **Independence is partial**: same provider, possibly the same backend behind different keys; the
  Meteora deposit record and the SOL price are reused from memory (see Known limits).
- **Load on the shared pool**: one extra pooled request per first trailing breach (≈ 2 a day). It
  advances the pool's rotation counter and, if it FAILS for a real reason, books an endpoint error
  like any read. Hard limits: ≤ 1 re-read per position per 60 s, ≤ 2 in flight, none while the
  process drains or a close is in flight, and ≤ **20 per rolling 24 h** process-wide (beyond it the
  episode is recorded with `reread_status: "skipped:daily_cap"`). The re-read is not counted as a
  valuation read in `[SLOT_STATS]` and does not move the poller's slot-gate reference; it keeps its
  own counters (`trailRereadStats`).
- **Deposit record (precise statement, replaces "the same cached Meteora deposit record the first
  reading used" above):** the re-read is valued on the record the poller's valuation of that
  position was served, read synchronously at the first breach from the deposit cache without a
  fetch, a signature read or a cache write — and ONLY when that record was served whole (the
  pool's cache entry carries no failed-refresh marker). After a FAILED refresh the poller is served
  a fallback (the record within the cache lifetime, a basis-only copy past it, or `{}` — then the
  basis is `amount_sol` — when a signature read failed); the re-read does not reproduce that
  selection and is recorded `reread_status: "skipped:deposit_record_fallback"` (not usable), before
  any request.
- **Statuses that are not usable** (everything but `ok`): `pending` (only while in flight),
  `failed`, `timeout`, `stale_slot`, `unusable`, `skipped:<why>` (`rate_limit`, `in_flight_cap`,
  `daily_cap`, `draining`, `close_in_flight`, `deposit_record_fallback`, and the read's own skips:
  not SOL-quoted, no cached deposit record, no remembered SOL price, valuation price source market,
  pool changed), `unresolved:closed_before_result` (the position closed while the re-read was in
  flight; a result arriving later is dropped, never written to the closed row) and
  `unresolved:save_failed` (the save right after the episode opened failed; no re-read was
  started). No record keeps `pending`.

## Enforce (built 2026-12-17, operator approval of the 2026-12-14 proposal)
`trailRereadShadowMode` = **enforce** — set only by the operator in user-config.json (read at
startup and on hot reload; `update_config` accepts off | shadow only; never promoted
automatically, a met verdict stays a proposal). Code: `trail-reread-enforce.js`, wired in index.js. When the
poller's first trailing registration opens an episode and its re-read comes back usable and
agreeing (as defined above, slot not behind), the trailing exit closes at once through the poller's
own close path (the breach tick's exit object, the close-efficiency gate again on the re-read's
figure, the management flag, the normal close and its Telegram / perf record). It closes only when,
in one synchronous step: the position is open, tracked, not on HOLD, not hands-off, in no profit
grace, has no capital re-base, bot flow or hold-release re-base pending, trailing is still armed,
the episode is still open and the live streak is still that episode's pending TRAILING_TP at its
first reading; the process is not draining; no close of this position and no dashboard /
limit-order / skim close is in flight; and the poller would be allowed to run now (no management
cycle, no screening cycle outside Q1 enforce, no discovery read, no skim broadcast; a running
poller tick or discovery read is waited for at most 3 s). Otherwise the live rule decides, as in
shadow. The episode then carries `enforced: true`, `fired_by_reread: true`, `enforce_fired_at` and
ends `fired_by_reread`; a decline is recorded as `enforce_declined`; a close that was sent but
whose row was not closed at the check keeps `fired_by_reread: true` with `close_confirmed: false`
and `enforce_close_failed` (only a close that was never sent gets `fired_by_reread: false`). Enforced episodes are not in the shadow sums.

## Revert rule
Written 2026-12-17, before any enforced data (the mode is shadow in production on this date).
**Amended 2026-12-17 before any enforced data, after review:** the spurious-agreement test needs 2
closes instead of 1 (a single close can be a real price bounce while the close lands); the
early-exit test gets a control group; a close that was sent but not yet confirmed at the check
counts as a close by the rule. It applies once the mode is `enforce` (promotion time = when the
operator set the key in user-config.json; enforce is never set automatically — a met verdict is a
proposal). The rule's closes keep exit_family `trailing_tp`, so "closes by the rule" are the perf
records carrying a `trail_reread_shadow` episode with `fired_by_reread: true` (or
`live_outcome: "fired_by_reread"`; `close_confirmed: false` = sent, not confirmed at the check —
counted), closed after promotion, population `bot_and_operator` (rebalance legs out). The
**control** = the live-confirmed trailing closes of the same window: exit_family `trailing_tp`
records without such an episode. Back to `shadow` when EITHER:
1. **Spurious agreement:** at least **2** such closes whose record `pnl_pct` is more than **1 pp
   above** the episode's `threshold_pct` (the threshold in force at the first breach) — the first
   reading and the re-read both said "under the threshold" and the close realised well above it
   (the shared Meteora deposit record / SOL price is the known blind spot); or
2. **Early exits against the control:** ≥ **8** such closes with a scored
   `post_close.exit_quality`, `early_exit` outnumbering `good_exit`, AND their `early_exit` share
   at least **20 pp** higher than the control's scored `early_exit` share in the same window.
With ≥ 8 scored and neither → keep. Under 8 scored (or no scored control close) and fewer than 2
spurious agreements → insufficient (keep enforcing). Graded by `scripts/experiments/lib.js`
`revertCheck` (`revertCloses: "trail_reread_fired"`, `revertMaxAboveThresholdPp: 1`,
`revertMinAboveThreshold: 2`, `revertEarlyShareMarginPp: 20`).

## Grading log
(none yet)

### 2026-12-14 14:45 WIB (weekly re-evaluation, 1,776-record export) — **met → build_enforce (proposal)**, verdict changed from insufficient
37 usable episodes (≥ 30). 1. Σ Δ◎ +◎0.109 PASS (90 % CI +0.025 … +0.225). 2. without the largest (MOONCAT
12-11 +◎0.063) +◎0.045 PASS. 3. cancelled +◎0.067 vs −0.5 × confirmed +◎0.042 PASS. 4. disagreement 0 / 37 PASS.
Robust re-run without MOONCAT passes every check. Per the rule: `met` → a proposal to the operator to build the
enforce mode, never automatic. Caveat from the design: the re-read shares the first reading's Meteora deposit record
and SOL price, so independence is partial — 0 disagreements in 37 is consistent with that as much as with a
quiet market; the prize is ≈ ◎0.003 per episode.

### 2026-12-18 09:31 WIB — **enforced by the operator**
On the operator's instruction ("Yes please switch the trailing enforcement"). Status at the switch: 55 usable episodes,
55 agree (0 disagreements), Σ Δ +◎0.278, +◎0.162 without the largest. `trailRereadShadowMode=enforce` in prod
`user-config.json` (backup `user-config.json.20261218-093100.trail-reread-enforce`), bot restarted idle 09:31 WIB,
mode verified enforce, poller writing. Revert check from now on: `grade.js --promoted trailing-reread-confirm=2026-12-18T02:31:00Z`
(the amended revert rule). Rollback: set the key to `shadow` (hot-reloaded) or `update_config trailRereadShadowMode=shadow`.
