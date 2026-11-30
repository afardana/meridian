# Transactions in flight: `/command/health` `tx_in_flight` and the shutdown wait (2026-11-30)

Security audit 2026-11-30, dashboard F4 / item D2. Code only: no exit rule, sizing, swap,
close or skim logic changed. These are flags around those paths, plus a time-boxed wait in
`shutdown()`.

## Why

The dashboard's System page can restart the bot (`pm2 restart meridian`). Before restarting,
it asks `GET /command/health`, but that answer's `busy` was only
`busy || _managementBusy || _screeningBusy`. It said "idle" during:

- a Telegram `/close`, `/closeall` or button-menu close;
- a Telegram `/deploy <n>`;
- a `/orders` limit-order close;
- a skim send.

`shutdown()` did not wait for any of them, and PM2 killed the process after
`kill_timeout: 10000`. A restart could therefore cut a close between its transactions, for
example after the withdraw and before the swap back to SOL. It could also cut a deploy
mid-way and leave a position on chain that the bot does not track.

## What

**`tx-activity.js` (leaf module).** A counter of wallet operations running right now, by kind.

- `withActivity(kind, fn)` / `beginActivity(kind)`: nesting is fine, and the operation is
  released when it settles, even on a throw.
- `txInFlight()`, `activitiesInFlight()`.
- `waitForTxIdle(maxMs, { isBusy })`.
- `startDraining()` / `isDraining()`.

**Counted at two levels.**

- **Operations:**
  - `executeTool` for `TX_TOOLS` (`deploy_position`, `claim_fees`, `close_position`,
    `rebalance_position`, `swap_token`), for the whole call. A close includes its after-close
    swap, and a deploy its straddle swaps. This covers Telegram `/close`, `/closeall`,
    `/deploy`, the button menu, the management cycle, the PnL poller, the dashboard and the
    LLM agent.
  - `sweepWalletDust` (deferred exit swaps included).
  - `closeLimitOrder` (dashboard and Telegram `/orders`).
  - `sendSkim`.
- **Primitives:**
  - every DLMM transaction (`sendAndConfirmWithRetry`);
  - `swapToken`;
  - `closeEmptyTokenAccount`, `burnAndCloseTokenAccount`, `sweepEmptyTokenAccounts`.

A test fails if a new direct send (`sendAndConfirmTransaction` / `sendRawTransaction` /
`.sendTransaction` / Jupiter `/execute`) appears outside these.

**`/command/health`.** It now also answers:

- `tx_in_flight` = `txInFlight() || engineBusy() || _commandCloseInFlight || _skimSendInFlight`;
- `in_flight`: kind names only, e.g. `["swap", "tool:close_position"]`.

`busy` is unchanged. The dashboard refuses a restart of the bot while `tx_in_flight` is true,
and also when the field is missing or not a boolean.

**`shutdown()`.**

- `startDraining()` runs first. From then on:
  - `executeTool` refuses the tx tools with "The bot is shutting down: no new transaction is
    started". Read tools still answer.
  - At their entry, these also refuse, each in its own result shape, with nothing sent:
    - `sendSkim` → `{status:"refused", error:"the bot is shutting down"}`, with no journal line;
    - `closeLimitOrder` → `{success:false, code:"shutting_down"}`;
    - `closeEmptyTokenAccount` / `burnAndCloseTokenAccount` → `{success:false, reason}`;
    - the two sweepers.
  - A run that started before draining is untouched.
- Then Telegram polling, the cron jobs and the command server stop, as before.
- If anything is in flight, it first flushes state and doc stores (time-boxed). It then waits
  up to `SHUTDOWN_TX_WAIT_MS` (40 s), but never longer than PM2's `kill_timeout` (from the
  environment) minus an 8 s reserve and minus the time already spent. It logs what it waits
  for and whether it finished. On an entry still on the old 10 s, it waits about 2 s.
- `self_update` is refused while draining. Under PM2 it now goes through `shutdown()`
  (SIGTERM to itself, with a 120 s exit backstop) instead of `process.exit(0)` at once.
- The dust sweeper and the empty-ATA sweep start nothing new while draining.
- The watchdog's `pm2 restart meridian` waits up to 120 s, above `kill_timeout`. A timeout is
  counted as a requested restart, with an honest alert, instead of a false "failed".
- Then the snapshot and the flushes run, as before.
- `kill_timeout` in `ecosystem.config.cjs` goes from 10 s to **90 s**: 40 s + the 5 s
  snapshot + the time-boxed flushes (≤ ~38 s). A restart therefore takes longer only while
  something is in flight. A PM2 entry started before this change keeps its old kill_timeout
  until it is recreated from the ecosystem file.

**Tests:** `test/tx-activity.test.js`.

- The counter, the wait, and draining.
- The real entry points counting while they run (DRY_RUN, offline).
- The wiring of every primitive.
- No direct send left outside them.
- The health fields, the shutdown order, and kill_timeout ≥ wait + 45 s.

## Restart time (operator request 2026-11-30: "minimize it so the restarts take the shortest time")

- **The shutdown waits only for real wallet operations:** the tx-activity counter, the close slot
  (`_commandCloseInFlight`) and the skim broadcast (`_skimSendInFlight`).
  - It does NOT wait for `engineBusy()` alone, such as a management or screening cycle, or the
    agent between transactions. Once draining is on, such a cycle cannot start a new
    transaction (all of them go through `executeTool`, which is counted and refused), so there
    is nothing to protect.
  - With nothing in flight, the early flushes and the wait are skipped entirely.
  - The wait ends within 100 ms of the last operation finishing (poll 100 ms, was 250 ms).
- **`/command/health`:** `tx_in_flight` means the same: real wallet operations only. `busy` is
  unchanged (it includes the cycles), and the `in_flight` kinds still list
  `management_cycle` / `screening_cycle` / `agent`.
  - The dashboard (F4, `controls.js`) refuses a restart when `busy` OR `tx_in_flight` is true,
    so its guard is unchanged.
- **Measured on the VM** (bot logs, the last 21 restarts, read-only):
  - with nothing in flight, the shutdown path is the position snapshot (50–300 ms, capped at
    5 s) plus the flushes (milliseconds), unchanged by D2;
  - from the signal to the new process's first `[STARTUP]` line: **0.6–0.8 s**. PM2's
    `restart_delay` (5 s) does not apply to `pm2 restart`; it applies only to an automatic
    restart after the process exits by itself, e.g. `self_update`.
- **With a close in flight:** the restart waits for that close to finish, at most 40 s (or
  kill_timeout − 8 s − time already spent), then about 0.6–0.8 s as above. The typical close
  takes about 10–30 s: withdraw + claim, then the exit-swap wait and the swap.
- **Other fixed time, left unchanged:**
  - `self_update` waits 3 s before it signals itself, so its reply reaches Telegram first;
  - PM2's `restart_delay: 5000` before the automatic restart that follows;
  - the per-step time-boxes in `shutdown()` (5 s each) only matter when a flush hangs.
- `kill_timeout: 90000` stays the upper bound.

## Proposed CLAUDE.md paragraph (house style; for the maintainer to add)

> - **Transactions in flight (2026-11-30, security audit D2; `tx-activity.js`, leaf).**
>   `/command/health` answers `tx_in_flight` (and `in_flight`, kind names only) besides
>   `busy` (unchanged, includes the engine cycles). `tx_in_flight` is true only while a real
>   wallet operation runs:
>   - `executeTool` of a tx tool (`TX_TOOLS`: deploy, claim, close incl. its after-close swap,
>     rebalance, swap);
>   - the dust sweeper, a limit-order close, a skim send;
>   - any DLMM send / `swapToken` / token-account close or burn;
>   - a held close slot (`_commandCloseInFlight`) / skim broadcast (`_skimSendInFlight`).
>
>   An engine cycle alone does not count: once draining is on, it cannot start a new one.
>
>   The dashboard (v1.0.228, `controls.js`) refuses to restart the bot while it is true or
>   missing. `shutdown()` first calls `startDraining()`, after which `executeTool` refuses the
>   tx tools, and `sendSkim` / `closeLimitOrder` / `closeEmptyTokenAccount` /
>   `burnAndCloseTokenAccount` / the two sweepers refuse at entry, each in its own result shape
>   (a refused skim sends nothing and writes no journal line). A run that started before
>   draining is untouched. It then waits, only if a wallet operation is in flight, up to `SHUTDOWN_TX_WAIT_MS`
>   (40 s, or kill_timeout − 8 s − elapsed), polling every 100 ms, before flushing. With nothing
>   in flight a restart takes 0.6–0.8 s (measured). `kill_timeout` is 90 s (it was 10 s). A new code path that sends a transaction
>   must go through `withActivity` (`test/tx-activity.test.js` fails on a new direct
>   `sendAndConfirmTransaction` / `sendRawTransaction` / `.sendTransaction` / `/execute`). No
>   rule, sizing, swap, close or skim behaviour changed.

## Deploy (main session; restarts the bot, so at a quiet moment)

1. Merge the branch into `experimental` locally, then push. The hourly syncer pulls it and
   restarts the bot itself. Or deploy it deliberately on the VM.
2. The new `kill_timeout` applies only when the PM2 entry is recreated from
   `ecosystem.config.cjs` (`pm2 delete meridian && env -i HOME=… PATH=… pm2 start
   ecosystem.config.cjs --only meridian && pm2 save`, the clean way F6 used). A plain
   `pm2 restart` keeps the old 10 s.
3. Verify, read-only, no token needed: `curl -s http://127.0.0.1:3012/command/health` shows
   `tx_in_flight` and `in_flight`.
