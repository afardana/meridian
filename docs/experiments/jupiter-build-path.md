---
id: jupiter-build-path
config_key: jupiterBuildShadowMode
status: registered — capture ships off (report-only)
mode: off (capture code ships off; shadow when the operator sets jupiterBuildShadowMode=shadow)
registered_at: 2026-12-01
enforce_built: false
---

# Jupiter /build quote beside each exit swap (efficiency review J1)

## Claim
The after-close exit swap goes through Jupiter's `/order` + `/execute`: several routers compete,
Jupiter lands the transaction and takes its swap fee (0 / 2 / 5 / 10 bps by pair, 50 bps on
tokens under 24 h old), and because Jupiter lands it the swap is not sent through our `RPC_URL`
and earns no Helius backrun rebate. Jupiter's `/build` path routes through Metis only, charges no
Jupiter swap fee, and leaves landing to the caller. The question: would `/build` have netted more
SOL than what our exit swaps actually received? Nothing is changed to find out; this is a
report-only capture.

Sources (read 2026-12-01, pages undated):
- https://developers.jup.ag/docs/swap/index.md — "The Router routes through Metis only and charges
  no Jupiter swap fee."; "10 bps for everything else, and 50 bps on tokens less than 24 hours old."
- https://developers.jup.ag/docs/swap/build.md — "`GET /build` returns a quote and all the
  instructions you need to build a swap transaction."; required parameters `inputMint`,
  `outputMint`, `amount`, `taker` ("Your wallet address"); "Jupiter does not charge swap fees on
  `/build`."
- https://developers.jup.ag/docs/api-reference/swap/build.md — `taker` is marked required; the
  response has `outAmount` (no description), `otherAmountThreshold`, `priceImpactPct`, `routePlan`
  with `swapInfo.label`; no `router` and no fee field. Whether the taker's balance is checked: not
  stated. Rate limits: not mentioned. Checked live 2026-12-01 (one keyless request, wSOL → USDC,
  no taker): HTTP 400, `"path":["taker"],"message":"Required"`.
- https://developers.jup.ag/docs/swap/order-and-execute.md — `/order` `outAmount`: "Expected
  output amount before slippage."; `router`: winning router (`metis`, `jupiterz`, `dflow`, `okx`);
  `feeBps`: "The total fee rate charged for the swap." Whether `outAmount` is net of the fee: not
  stated on that page; the swap index page says "The fee is deducted from the quote and shown in
  `feeBps`, `platformFee` and `feeMint`", and CLAUDE.md records a measurement (2026-11-25) that
  `/order` `outAmount` is already net of `feeBps`.
- https://developers.jup.ag/docs/portal/rate-limits.md — "Most requests share a single rate limit
  bucket."; "The /swap/v2/execute endpoint has its own bucket, separate from the main limit";
  `/build` is not mentioned, so it is taken to count against the main bucket with `/order`.

## What is captured (`jupiterBuildShadowMode=shadow`; code default and prod: off)
For the AFTER-CLOSE exit swap of a position's base token only (not manual `swap_token`, not
after-claim swaps, not the dust sweeper, not the non-SOL Y leg of a close, not straddle buys or
unwinds), one read-only `GET /swap/v2/build` for the same input mint, output mint and input
amount, with the bot wallet's public key as `taker` (required by the endpoint; the same key every
`/order` already carries). It is started only after a SUCCESSFUL `/execute` (HTTP OK, status not
"Failed") — once per sold swap, never for a failed attempt, so the order, input and landed amounts
all belong to the attempt that sold (`attempt` recorded) — is never awaited by the swap, at most
one in flight process-wide, skipped while the process drains for shutdown and once after an answer
with `x-ratelimit-remaining` ≤ 2; 5 s deadline. Jupiter's rate-limit page does not name `/build`;
it is treated as sharing the main bucket with `/order`, which is why it is never issued before a
sale has succeeded. On the perf record, `exit_swap.build_shadow` =
{ at, gap_ms, attempt, status (ok | http_<code> | timeout | error | skipped:<why>), in_amount_raw,
order_out_raw, landed_out_raw, build_out_raw, build_router, build_route, build_fee_bps,
diff_bps_vs_order, diff_bps_vs_landed, error? }; in every mode `swapToken`'s result gains `router`
and `exit_swap` gains `fee_bps` and `router` (free on the `/order` answer; the dashboard repo was
not checked for code that iterates `exit_swap` keys). Log: `[JUPITER_BUILD_SHADOW]`.

The key is read at startup only. Runbook: set `"jupiterBuildShadowMode": "shadow"` in prod
user-config.json, restart, and watch the first records' `exit_swap.build_shadow.status`.

**Bias — read every number with it.** The `/build` quote is taken AFTER our own sale landed: at a
later moment (`gap_ms` after `/execute` returned) and against a pool our own sale has just moved.
For a sell into a thin pool this biases the build quote DOWN relative to the `/order` quote by
roughly our own price impact, unless arbitrage restored the pool within `gap_ms`. The capture
therefore understates `/build` on thin pools; the smallest-gap tercile is where the bias is
largest. The alternative — quoting `/build` concurrently with `/order` — was not chosen because
the extra request would draw on the shared key's main bucket right before the real `/order` (and
a retry's `/order`); `/execute` has its own bucket and is not affected either way.

**First thing to check in production — unknown at registration:** whether `/build` validates the
taker's token balance (not stated by Jupiter). If it does, every quote taken after the sale (the
wallet then holds ~0 of the token) fails with `http_4xx` and a balance message in `error`, and the
capture is useless as built. In that case close this registration; the alternative (quoting
between `/order` and `/execute`) needs a new registration and the operator's decision.

## What the capture cannot tell
It compares quotes, not swaps we landed ourselves. Landing a `/build` transaction ourselves adds
costs the capture does not see: the priority fee and compute-unit limit we would set, the delay
before it lands (our own sends: median 1.9 s / p90 11.2 s before the close re-broadcast, efficiency
review M9; Jupiter lands its swaps in 0.9 s / 1.4 s), slippage between the quote and landing, and
failed or expired sends. The rebate such a send might earn is not measured at all. The `/order`
side is not affected (it lands as today).

## Pass rule (report-only; registered 2026-12-01, before any capture)
Population: perf records with `exit_swap.build_shadow.status == "ok"` (bot and operator pooled;
every after-close exit swap the bot makes).
1. Sample: n ≥ 50 such records — otherwise `insufficient`. No time arm; the count is reported to
   the operator on 2027-03-01 if 50 have not been reached.
2. Report: the median and Σ of (build − order) and (build − landed), in bps and in SOL
   (Σ in SOL = Σ (build_out_raw − order_out_raw) / 1e9 and the same with landed_out_raw), split
   by `fee_bps` bucket (0 / 2 / 5, 10, 50, other) and by `gap_ms` tercile; plus the count of each
   non-ok status.
3. "Worth a build-path prototype" (`met`) only if BOTH hold:
   a. the median `diff_bps_vs_landed` over the population is ≥ **+15 bps**, AND
   b. the median `diff_bps_vs_landed` in the smallest-`gap_ms` tercile is > 0 (the advantage does
      not vanish where the quotes are closest in time).
   Otherwise the verdict is `not_met` → close as "no action".
4. `met` never promotes anything and builds nothing: it leads to a proposal to the operator for a
   `/build` prototype (sent through `RPC_URL`), which would need its own registration.

Arithmetic of the +15 bps threshold (what a `/build` swap we land ourselves must beat the landed
`/order` swap by):
- Jupiter fee saved: already inside the measured difference (`/order` `outAmount` and the landed
  amount are net of `feeBps`; `/build` charges none) — not added again.
- Rebate: unmeasured; counted as 0 (the threshold is conservative on this term).
- Priority fee we would pay: ≤ 300,000 µL/CU (`maxExitPriorityFeeMicroLamports`, prod) ×
  300,000 CU (the swap figure in `EXIT_GAS_TXS`) = 90,000 lamports + 5,000 base = ◎0.000095 per
  swap; on the median exit swap (◎49.9 over 137 swaps in 30 days ≈ ◎0.36, efficiency review M10)
  that is ≈ 2.6 bps (an upper bound: Jupiter's landed swap already pays a priority fee today).
- Landing-delay slippage: unmeasured. Our sends land ≈ 1.0 s later than Jupiter's at the median
  and ≈ 9.8 s later at p90; allowance 10 bps.
- Margin: 2.4 bps (rounding up to 15).
Unmeasured terms: the rebate (would help `/build`), the landing-delay slippage and failed sends
(would hurt it), Metis-only routing on the actual send (inside the quote).

## Revert rule
n/a (log only; set `jupiterBuildShadowMode=off` to stop the extra request).

## Grading log
(none yet)

### 2026-12-14 14:45 WIB (weekly re-evaluation, 1,776-record export) — 0 / 50
No record carries `exit_swap.build_shadow`; `jupiterBuildShadowMode` is off in prod, so n stays 0.

### 2026-12-28 09:30 WIB (weekly re-evaluation, 1,994-record export) — 0 / 50 (no record carries an ok build-shadow quote)
