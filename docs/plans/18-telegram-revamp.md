# Plan 18 — Telegram message revamp (2026-12-08)

Operator, 2026-12-08: "revamp the Telegram bot messages for Meridian, starting with fixing the amounts
reported in Management Cycle … the value does not include idle SOLs. Also I'm seeing too much details
on reports regarding thin pool, and hard-to-read Experiments message."

Branch `claude/telegram-revamp` (from `experimental` e87c4e5). Text and presentation only: no rule,
exit, sizing, config default or decision changes. The full message inventory is in the appendix.

## 0. Hand-back (for the coordinator)

- Branch `claude/telegram-revamp` (worktree `/private/tmp/claude-501/-Users-Angga-Repos-meridian/telegram-revamp`),
  6 commits on `experimental` e87c4e5 (25bce9a … bda86aa, plus this doc update). Not pushed, not deployed.
- Tests: `npm run test:unit -- --jobs 2` → 216 / 216 passed after the review fixes (jobs 2: ~32 % RAM free).
- Independent review (subagent) on the diff: one bug (USD sign in `fmtSignedSolUsd`) and one gap (header total
  after a claim) — both fixed in bda86aa with tests; differential test tightened; nits fixed.
- Deploy: bot restart needed (index.js, telegram.js, state.js, …). `scripts/experiments/*` need no restart; the
  daily experiment run should switch to `telegram-summary.js | notify.js --html` (§1.3).
- No coordinator session was listed when handing back, so this file is the hand-back.

## 1. What changed (before → after)

### 1.1 Management Cycle header — wallet total (commit 25bce9a)

Before (sum of position values only, idle SOL missing — the operator's 2026-12-08 message):

```
💼 ◎1.9920 ($117.67) · 💵 fees ◎0.0035 ($0.21) · ⏱️ next screen Immediate
```

After (solMode; `mgmt-header.js`):

```
💼 ◎3.4973 wallet ($206.59) · ⏱️ next screen Immediate
   ◎1.9920 in positions · ◎1.4165 idle · ◎0.0035 fees · ◎0.0853 rent
   📋 ◎0.5000 in 2 limit orders (not in the total)        ← only when orders are open
```

- Total = this cycle's fresh positions value + unclaimed fees + the last balance sample's idle SOL,
  position/ATA rent and held tokens (`_lastSampledAum`, the piggyback sample at the end of the
  previous cycle or the 5-min cron, ≤ one cycle old). Same components as the dashboard AUM / balance
  chart. No new RPC call.
- Staleness guard: `aum.position_count` (new, display-only field in `getWalletBalances().aum`) must be
  present and equal this cycle's position count, and the unclaimed fees must not have fallen by more
  than ◎0.0005 since the sample (a claim moved them into idle). Otherwise the header shows
  `💼 ◎X in positions ($Y) · 💵 fees ◎Z` + `idle pending (the wallet changed since the last read)`
  for that cycle instead of a wrong total. Not detectable without a new figure: an operator withdrawal
  or a limit-order fill between the sample and the cycle (total off for one cycle).
- `$` only from the cached SOL price × the SOL total. Limit orders shown beside the total, never in it.
- Non-solMode header unchanged. Dashboard-report doc unchanged.
- Rows: per-row `$` dropped in solMode (header carries it), yield to one decimal, `1 position` /
  `2 positions`. Progress note says "in positions", not "AUM".

Row before / after:

```
1. 🧑 Poppy-SOL → · 🟢 IN RANGE · STAY
   💰◎1.9920 ($117.67) · 📈 +1.51% (net ≈ -0.8%) · ⏱️ 11m · 💎◎0.0035 ($0.21) (32.77%/24h)
1 position(s) · no action · 🕐 updated 08:36:00 WIB
---
1. 🧑 Poppy-SOL → · 🟢 IN RANGE · STAY
   💰◎1.9920 · 📈 +1.51% (net ≈ -0.8%) · ⏱️ 11m · 💎◎0.0035 · 32.8%/24h
1 position · no action · 🕐 updated 08:36:00 WIB
```

### 1.2 Thin pool (commit 58594e1)

Alert A (`thinPoolAdoptionAlertText`, once per adopted operator position) — before, with prod config
(limit off, TVL exit enforce with distress + liquidity gates), a thin pool above the TVL-exit minimum got (abridged):

```
⚠️ Thin pool — adopted position
🧑 X-SOL (◎1.000): pool TVL at entry $42,623 — under the bot's own $100,000 entry bar.
Held or not (HOLD does not prevent it), the TVL exit closes it if pool TVL falls under $5,000 and the position is at or under -10% (or, with no usable PnL, the price at least 30% under entry) or the pool shows heavy selling with the price falling (1h volume at least 2× pool TVL with the price at least 5% under entry), and …
If you put it on hold: the thin-pool limit (-25%) is NOT closing anything (holdThinPoolLimitMode=off).
Switches: holdThinPoolLimitMode, tvlFloorExitMode, tvlFloorExitDistressMode, tvlFloorExitLiquidityMode, adoptThinPoolWarnEnabled.
```

After: **no message** (nothing the operator can act on; the one-off latch and the
`[THIN_POOL_ADOPT] … — no rule can act, no message` log line still happen). Cases that still send:

```
🚨 Adopted pool is under the TVL-exit minimum
🧑 X-SOL (◎1.000): pool TVL at entry $4,681, minimum $5,000.
The TVL exit closes it even on HOLD after about 3 readings over 5+ min under $5,000 with a loss at or under -10% or heavy selling with the price falling, and at least 50% of its liquidity withdrawn. Per-position override: hands-off (on HOLD).
```

```
⚠️ Thin pool — adopted position                    ← TVL exit shadow, or the hold limit in enforce
🧑 X-SOL: pool TVL at entry $6,311, under the $10,000 TVL-exit minimum (the TVL exit is log-only — it will not close it).
On HOLD the thin-pool limit closes it at -25% — exempt it on the dashboard card to keep holding.
```

Alert B (`holdDownsideAlertText`, held position at the stop level): the thin-pool line appears only
while the limit is in enforce, one short sentence; footer `Switch: holdDownsideAlertEnabled` dropped.

```
🧊 Held position at the stop level
🤖 F-SOL: PnL -15.40% hit the stop loss (-15%), 42 min into the hold. Held — nothing closed.
/unset hands it back to the rules.
```

The partial-withdrawal notice (`avgCostBasisAlertText`) was already silent with the limit off.
No per-position thin-pool lines exist in the management rows.

### 1.3 Experiments message (commit 1ea704b)

New `scripts/experiments/telegram-summary.js` (pure formatter + CLI) and `notify.js --html`.
Real output on today's grader file:

```
🧪 Experiments · 8 Dec 08:53 WIB · 1,623 closes

Open (6)
⏳ max-hold — 22/30 · needs 8 more closes or until 19 Dec (11 d)
⏳ trail-straddle-trigger — 10/30 · needs 20 more closes
⏳ grace-profit-lock — 3/15 · needs 12 more closes
⏳ hold-limit-bounce-exit — 4/12 · needs 8 more closes
⏳ tvl-relative-exit — 19 so far · count reached; waits for 18 Dec, or until 25 Feb 2027
⏳ trailing-reread-confirm — 4/30 · needs 26 more closes

Waiting on you
• trailing-threshold: decide on 9 Dec whether to re-grade on 4 closes or wait for 20

No promotion, revert or config change.
6 finished · 4 report-only · 1 enforced — details on the dashboard.
```

Template: header (WIB time, record count) → **Needs a decision** (promote 🚀 / escalate ❓ /
build_enforce 🛠 / drop 🗑 from `action_list`, revert ↩️ / keep ✅ from `revert_checks`) → **Open (n)**
one line per `action: wait` experiment (n/need, the grader's `threshold.missing` with ISO dates as
"19 Dec") → **Done this run** (`--done`) → **Waiting on you** (`--waiting`) → free notes (`--note`) →
footer counts. All free text is escaped. `promotionNoticeHtml` / `revertNoticeHtml` give the one-off
auto-promotion / revert notices (there was no fixed text for these in the scripts; the session
composed them).

**How the daily run calls it** (replace the hand-written notify text):

```bash
node scripts/experiments/grade.js --input .experiments/status/performance.json --config .experiments/status/modes.json --json > .experiments/status/$(date +%F).json
node scripts/experiments/telegram-summary.js --status .experiments/status/$(date +%F).json \
  --waiting "trailing-threshold: decide on 9 Dec …" --done "promoted max-hold (backup user-config.json.2026…)" \
  > /tmp/exp-msg.html
ssh <vm> 'cd /opt/meridian && sudo -u angga node scripts/experiments/notify.js --html' < /tmp/exp-msg.html
```

Records / replay experiments that the grader does not cover (scoreboard rows like grace-backstop-stop,
fresh-top-lane) go in as `--waiting` or `--note` lines, one per item, ≤ 1 line each. Keep the long
tables on the board / dashboard, not in Telegram. `notify.js` without `--html` behaves as before.

### 1.4 High-traffic messages (commit 9881005)

Close notice — before / after:

```
🏁 Closed Position · 🤖 QI-SOL
• PnL: 🔴 ◎-0.0412 ($-5.81) (-10.05%)
• Capital: ◎0.4100 deployed → ◎0.3688 received
• Fees: ◎0.0031 ($0.43) · ⏱️ 3h 20m · ⛽ ◎0.00200 · spot
• Peak: +4.10% → exit -10.05%
• Reason: stop loss: pnl -10.05% ≤ -10%
🔗 pool · tx
---
🏁 Closed Position · 🤖 QI-SOL
🔴 −◎0.0412 (−$5.81) (-10.05%) · ⏱️ 3h 20m · peak +4.10%
• ◎0.4100 → ◎0.3688 · fees ◎0.0031 ($0.43)
• stop loss: pnl -10.05% ≤ -10%
🔗 pool · tx
```

Swap notice — before / after:

```
🔄 Swapped 🧑 PEPE → SOL
• Amount: 1234567.12345 PEPE → 0.3688 SOL
• Value: ◎0.3688 ($52.00)
• Slippage: -$0.31 (0.60%)
---
🔄 Swapped 🧑 PEPE → SOL
• 1,234,567 PEPE → 0.3688 SOL · ◎0.3688 ($52.00)
• slippage cost $0.31 (0.60%)
```

Other changes in the same commit:
- Briefing `Portfolio (now)` line in solMode: `💼 In positions: ◎X ($Y) · 💵 Unclaimed: ◎Z · 📂 Open: n`
  (was `$` over `total_value_true_usd ?? total_value_usd`, i.e. SOL shown as $ whenever the true-USD
  field was missing). The stored briefing snapshot figures are unchanged.
- Flow-guard fire alert: "Armed by the operator 6 Dec 09:12 WIB" (was raw ISO).
- `Switch: <configKey>` footers removed from: hold take profit, thin-pool hold limit fire, avg-cost basis,
  TVL floor exit, distress held-back, liquidity held-back. Max-hold notice: "Max hold changed: 240 → 210 min".
- Escaped dynamic text: PVP line (now `⚔️ PVP rival X (3xk2abcd…) · TVL $18,000 · 412 holders · fees ◎3.12`),
  health alert lines, max-hold reason, reconciliation alerts.
- Reconciliation alerts reworded: `⚠️ Position gone on-chain`, `🩹 Untracked position adopted`,
  `🚨 Untracked position — could not adopt` (Action: /adopt or the Meteora UI), `⚠️ PnL readings disagree`
  (one line: ours vs Meteora, diff in pp). Short address (8 chars) except the could-not-adopt case.

## 2. Not changed yet — proposed (priority order)

1. **OOR alert repeats** (`index.js` ~2072–2103): sent for every OOR position on every notifying cycle,
   no per-position latch. Proposal: send once per OOR episode (+ a reminder at 50 % / 100 % of the
   wait). Needs a latch field on the position → a small state change, so it is proposed, not done.
2. **Screening bubble**: the `funnel[rank]: universe=… safety=… gates=…` block and the `Admission: …`
   thresholds line every cycle. Proposal: one line `🔎 212 pools → 9 passed gates → 3 admitted` and the
   thresholds only on `/screen`. The LLM-written deploy report (20 lines, ALL-CAPS sections) duplicates
   the 🚀 Deployed notice — proposal: a 3-line prompt template.
3. **Deploy**: `/deploy n` sends two deploy messages (`🚀 Deployed Candidate` + `🚀 Deployed`); drop the
   first. Jargon in the Range/Pool lines (`step 80`, `vol 12.4`, `crowd:`).
4. **Per close up to five messages** (live line, Closed, Swapped, new bubble, Exit review 3 h later):
   fold the auto-swap into the close notice when it lands within the same cycle.
5. **Standalone scripts** that bypass `sanitizeTelegramHTML`: `scripts/watchdog.js` (HTML),
   `scripts/repo_syncer.js` and `scripts/db_backup.js` (Markdown — a `_` or backtick in a commit subject
   makes Telegram reject the message; no fallback). Route through the same sanitize + plain fallback as
   `notify.js --html`. The `/agy` flow also sends Markdown unsanitised.
6. **Missing owner tag**: auto-swap (caller passes owner for close-path swaps, not for the dust sweep),
   dust swept, exit review, exit remainder, `/hold` replies, `/deploy` result, management exec lines.
7. **Management exec lines** (`index.js` ~1398–1446): `p.pair` and the claim error are not escaped and
   the lines then go through `markdownToTelegramHTML` — check for double escaping before changing.
8. `markdownToTelegramHTML` emits `<br/>` in `[!NOTE]` blockquotes, which the sanitiser shows as literal
   `&lt;br/&gt;`.
9. `/help` is 52 lines; `/config` duplicates the settings menu; `/health` prints raw RPC URLs (operator
   chat only, but still).
10. Settings edit prompts print the config key (`<code>deployAmountSol</code>`) — keep (the operator uses
    `/setcfg`), but move it to the help line.

## 3. Open choices for the operator

1. **Thin-pool adoption warning when no rule can act** — now silent (only logged). Alternative: one line
   "🧑 X-SOL adopted — pool TVL at entry $42k (thin); no automatic exit applies on HOLD." Say if you want it.
2. **Header total includes fees and rent** (= dashboard AUM). Alternative: "idle + positions" only, with
   fees/rent shown but not summed.
3. **Gas and strategy name dropped from the close notice** — put back if you read them there.
4. **Config-key footers removed** from rule alerts. If you change rules from Telegram with `/setcfg`
   and want the key named, it can come back as a short `(key: tvlFloorExitMode)` suffix.
5. **Experiments message**: grader experiments only by default; the scoreboard's records / replay rows
   come in as session-written `--waiting` / `--note` lines. Alternative: a `--scoreboard` flag that
   reads the scoreboard rows directly (one line each, DUE / STALE only).
6. OOR alert latch (section 2.1) — go ahead?

## 4. Proposed CLAUDE.md entry (for the coordinator)

> **Telegram revamp (2026-12-08, plan 18, operator: "fixing the amounts reported in Management Cycle … the value does not include idle SOLs. Also … too much details on reports regarding thin pool, and hard-to-read Experiments message").** Text only — no rule, exit, sizing or config change. (1) The rolling management header (solMode) is the WALLET total: `💼 ◎X wallet ($Y)` + `◎ in positions · ◎ idle · ◎ fees · ◎ rent (· ◎ tokens)` (`mgmt-header.js` `formatMgmtWalletHeader`): fresh positions + fees from the cycle, idle / rent / tokens from the last balance sample (`_lastSampledAum`, ≤ one cycle old, no extra RPC); `aum.position_count` (new, display only, tools/wallet.js) must equal the cycle's position count and the unclaimed fees must not have fallen > ◎0.0005 since the sample (a claim), else the header shows positions only + "idle pending (the wallet changed since the last read)". Open limit orders (`_lastSampledOrders`) are shown beside the total, never in it. `$` = SOL price × SOL. Rows lost their per-row `$`. (2) `thinPoolAdoptionAlertText` returns **null** when no rule can act (thin-pool limit off/shadow and the pool above the TVL-exit minimum, or a young token) — the caller then sends nothing (latch still written, log `… — no rule can act, no message`); under the TVL-exit minimum with the exit in enforce it is a 3-line 🚨 naming hands-off as the per-position override. `holdDownsideAlertText` names the thin-pool limit only in enforce. (3) No `Switch: <configKey>` footers on rule alerts (hold TP, thin limit, avg cost, TVL exit, distress / liquidity held-back); max-hold notice without the key. (4) Close notice 4–5 lines with `fmtSignedSolUsd` ("−◎0.0412 (−$5.81)"; the $ side keeps the true-USD sign); swap notice 2–3 lines with `fmtTokenAmount`; briefing portfolio line in ◎ under solMode; flow-guard fire time via `fmtWib`; PVP / health / max-hold / reconciliation alert text escaped, reconciliation alerts reworded. (5) Experiments digest: `scripts/experiments/telegram-summary.js --status <grader json> [--done …] [--waiting …] [--note …] | node scripts/experiments/notify.js --html` (sanitised; plain-text resend if Telegram refuses); the daily run uses it instead of hand-written text. Base-tree differential `test/hold-take-profit.test.js` drops the removed "Switch:" footers before comparing Telegram text and compares the reworded stop-level alert by title + the numbers of its first body line. Tests: `test/telegram-mgmt-header.test.js`, `test/telegram-revamp-texts.test.js`, `test/telegram-experiments-summary.test.js`. Inventory + open items: `docs/plans/18-telegram-revamp.md`.

---

# Appendix — Telegram message inventory (2026-12-08)


Line numbers refer to branch claude/telegram-revamp at the time of writing; some rows already describe the trimmed texts. Frequencies are estimates from the code (cron cadence, latches, cooldowns), not measured. Defaults: management cron 3 min (`config.js:823`), screening cron 15 min (`:824`), PnL poller 3 s.

## A1. Send paths in telegram.js (what is protected centrally)

| path | sanitize `<>&` | truncate 4096 | notes |
|---|---|---|---|
| `sendHTML` / `sendHTMLWithButtons` -> `sendMessage(..., "HTML")` (`telegram.js:265-291`) | yes (`prepareText` :96) | yes, tag-safe | The normal path. Both functions run `truncateTelegramHTML(sanitizeTelegramHTML(text))` for every HTML send. |
| `editMessage` / `editHTMLWithButtons` with "HTML" (`:294-321`) | yes | yes | Same `prepareText`. Live-bubble edits and every menu edit go through here. |
| `sendMessage(text)` / `editMessage(text, id)` with NO parse mode | no (not needed) | plain `.slice(0,4096)` | Plain text. Queue notices, `/agy` errors, "Settings error", cooldown-release edit. |
| `sendMessage(text, "Markdown")` (`index.js:7351, 7956, 7801`) | **no** | plain slice | Legacy Markdown: nothing sanitizes it. The HTML parse-failure fallback in `postTelegram` (:221) does not apply, so a bad `_` or `` ` `` in an interpolated value drops the message. |
| `answerCallbackQuery` (`:328`) | n/a | `.slice(0,200)` | Toast only. |
| `createLiveMessage` (`:536`) | via `sendHTML`/`editMessage` | its own `.slice(0,4096)` first (`:570`) | The raw slice can cut a tag in half. `sanitize` then escapes the half tag but leaves unclosed `<b>`. |
| `postTelegram` 400 "can't parse entities" fallback (`:216-229`) | | | Re-sends as plain text with all tags stripped. All formatting is lost silently, no log to the user. |
| **Standalone scripts (do NOT use telegram.js)**: `scripts/watchdog.js:48` (HTML, no sanitize), `scripts/repo_syncer.js:28` (Markdown, no sanitize), `scripts/db_backup.js:44` (Markdown, no sanitize), `scripts/experiments/notify.js:34` (plain) | no | `.slice(0,4000)` | Dynamic text (commit subjects, `pullError.message`, error text) goes in raw. A single `_`, `*` or `` ` `` in a commit subject can make Telegram reject the whole message. |

Consequence for check (c) in the tables below: for everything sent through `sendHTML` / `editHTML*` the central layer is enough, so "unsanitized" only matters in the four standalone scripts and the Markdown/plain sends above. Check (d), `escapeHTML` on dynamic text, is still worth doing: central sanitize escapes a stray `<`, but it cannot tell `<b>` typed by the model from markup.

Related defects seen while reading the send layer:
- `markdownToTelegramHTML` (`telegram.js:1110`) emits `<br/>` in `[!NOTE]` blockquotes (:1143). `br` is not in `TELEGRAM_HTML_TAGS` and `<br/>` does not match the tag regex, so sanitize turns it into literal `&lt;br/&gt;` text. This affects LLM screening and management text.
- `escapeHTML` rewrites `<=` to `≤` and `>=` to `≥` (:102). Good for close reasons.
- `editMessage` at `index.js:7859` passes backticks without a parse mode, so literal `` ` `` characters show.
- The bot's own tool-line wording uses key names: `formatToolStart` falls back to `name.replace(/_/g," ")` for unknown tools (:424).

Helpers used by almost all messages: `tagPair(pair, owner)` (`owner-tag.js`) adds 🤖/🧑 when `owner != null`. `fmtWib(ms, style)` (`wib-time.js`) formats "08:15 WIB". `fmtSolUsd(sol, usd)` (`telegram.js:17`) prints `◎x ($y)` and derives USD from the cached SOL price when `usd` is missing or 0, so it is real USD.

## A2. Top 10 highest-traffic messages (estimated)

1. **Management Cycle rolling bubble** (`mgmt-cycle`). Cron every 3 min is about 480 cycles/day. Each cycle edits the bubble 2-4 times (intro, "Evaluating", optional "Executing", finalize with a 3 s edit gap). It is silent (edit) unless state changed, in which case it posts a new message (push).
2. **Screening Cycle rolling bubble** (`screen-cycle`). Cron every 15 min is about 96/day, plus triggered cycles (no positions, free slot after management). 2-3 edits each. A new message is pushed on a deploy.
3. **Live tool lines inside both bubbles** (`live-tool-lines`). One `ℹ️ ...` line then `✅/❌ ...` per tool call, per position, edited into the same bubble (about 3 s flush). Every action cycle.
4. **Out of Range Alert** (`oor-alert`). Sent for EVERY OOR position past the wait on every notifying cycle (any action or state change). It repeats, with no per-position latch (`index.js:2072-2103`). Roughly 10-50/day on a bad day.
5. **Swapped** (`swap`). One per close with a base token (auto-swap) plus manual swaps. About one per close.
6. **Closed Position** (`close`). One per close that no open live bubble already covers.
7. **Deployed** (`deploy`). One per deploy (plus the LLM's own 🚀 DEPLOYED report in the screening bubble: 2 messages per deploy).
8. **Exit review** (`exit-review`). About 3 h after each close, decisive verdicts only.
9. **Repo syncer pair** (`syncer`). "Auto-Syncing" then "Sync Complete" (2 messages) for every upstream push, via cron. It runs for each of the two PM2 apps, so it is noisy in active development.
10. **Held-position / flow-guard alerts** (`hold-giveback`, `flow-guard-*`, `tvl-*`). Latched per position or per step, but a held position that keeps sliding emits one per 10 pp step.

Near misses: dust swept (after closes), Position Adopted, deposit/withdrawal detected, daily briefing and DB backup (1/day each).

## A3. Cycles (rolling bubbles)

| id | file:line (builder) | trigger | frequency | lines | example | noise notes |
|---|---|---|---|---|---|---|
| mgmt-cycle | `index.js:1959-1976` (header), `:1895-1925` (rows), `:1963-1976` (footer), finalize `:2060`; bubble `telegram.js:536` | `runManagementCycle` (cron `*/3`, poller-triggered, `/manage`) | every 3 min, edit; new message only if `stateChanged` | 6 + 3 per position | `💼 ◎3.6012 wallet ($510.40) · ⏱️ next screen 4m 10s` / `◎1.2 in positions · ◎2.3 idle · ◎0.05 fees` / `1. 🤖 QI-SOL ↗ · 🟢 IN RANGE · STAY` / `💰◎1.21 ($171) · 📈 +1.20% · ⏱️ 2h 5m · 💎◎0.02 (4.1%/24h)` / `1 position(s) · no action · 🕐 updated 14:03:22 WIB` | (a) OK: `dualCur` and `mgmt-header` use `◎` plus true USD or price-derived USD; non-solMode uses `$`. (b) OK: `fmtWib(…,"time_s")`. (c) central. (d) `p.pair` escaped; `act.reason` escaped; health alert text `p.health.alerts[].message` (`position-alerts.js:156`) and `pvp.rival_name` (`pvp.js:135`) NOT escaped. (e) no key names, but `act.rule` codes (`EXIT_LABEL` `:1291`) and `STAY / HOLD (instruction) / REVIEW / STRADDLE` action codes are shown raw. Row suffixes: `· hands-off until 09:30` (`hands-off.js:130`) and `· 🛡 flow guard armed (counting 1/3)` (`flow-guard.js:682`). Very long: 3 lines per position + header + footer + LLM line. |
| mgmt-note | `index.js:1570, 1946, 1996, 2005` via `liveMessage.note` | in-cycle progress | every cycle, edit | 1 | `📊 Evaluating 2 active position(s) · ◎3.6012 ($510.40) in positions...` | Pure progress text, replaced a few seconds later. (a) `cur` is `◎` in solMode and the `$` part uses `totalValueTrueUsd` (OK). The "No open positions" and "All N position(s) within parameters · No actions needed." variants are also bubble edits. |
| mgmt-noop | `index.js:1577-1582` | no open positions | each 3 min cycle with an empty book | 1 | `No open positions. Screening is on cooldown (212s remaining).` | Internal wording ("on cooldown", seconds). Plain text in a bubble. |
| mgmt-exec-report | `index.js:1395-1445`, appended `:2002` via `markdownToTelegramHTML` | action cycle (CLOSE/CLAIM/STRADDLE/LLM judgment) | per action | 1-3 | `QI-SOL: closed (stop loss: pnl -20.71% ≤ limit -15.00%)` / `X: fees claimed` / `Y: harvest → straddle in place 61..95 (spot, ◎0.300 + 1.2k base)` | `p.pair` NOT escaped in these `lines.push`; `claim FAILED — ${res.error}` NOT escaped; `res.error` can be a raw RPC string. The LLM judgment line is free text. No owner tag in these lines. |
| mgmt-fail | `index.js:2034` | cycle throws | rare | 1 | `🚨 Management cycle failed: Cannot read properties of undefined` | Raw JS error text for the operator. Escaped. |
| screen-cycle | `index.js:2797-2813` (finalize), `telegram.js:536` | `runScreeningCycle` (cron `*/15`, triggers, `/screen`?) | every 15 min, edit | 10-35 (LLM-written) | `🔍 Screening Cycle` / `⛔ NO DEPLOY` / `BEST LOOKING CANDIDATE …` / `funnel[rank]: universe=212 → safety=40 → gates=9 → admitted=3` / `🕐 updated 14:15:01 WIB` | (a) The LLM report prompt (`index.js:2640-2690`) asks for "Volume: $", "TVL: $", "Mcap: $" (pool-level USD, fine) and "◎ <deploy amount> SOL"; no enforcement. (b) OK: `fmtWib`. (c) central. (d) the LLM text goes through `markdownToTelegramHTML` (escapes). (e) `funnelBlock` shows raw stage names (`funnel[rank]: universe=… safety=… gates=…`), the reason families and `thresholds` (`Admission: fee-rate ranking behind safety floors (top ${rankAdmitCount}) | tvl>$… | fee/tvl>…%`), i.e. internal pipeline vocabulary. Long every cycle even when nothing happens. |
| screen-skip | `index.js:2164, 2176, 2206, 5293` | pre-check skip or LLM-skip | per cycle that skips (common) | 1 | `Screening skipped — same candidate set already declined 12m ago.` / `Screening skipped — SOL volatility: 4.2% down` | Internal rule names ("verdict cache", "declined"). Plain text, bubble edit. |
| screen-fail | `index.js:2231, 2285, 2782` | pre-check or cycle error | rare | 1 | `🚨 Screening failed: <err>` | Escaped. |
| screen-noop | `index.js:2701`, `telegram.js:457` | model returns no tool call | occasional | 1 | `ℹ️ <LLM text>` | Raw LLM text. |
| live-tool-lines | `telegram.js:457-531` (`formatToolStart/Finish`), call sites `index.js:1346-1470, 2702-2718, 8634-8638` | each tool call within a bubble | per action (about 2 lines per tool) | 1 each | `ℹ️ Closing QI-SOL (stop loss: …)...` → `✅ Closed QI-SOL (-15.40% PnL)` / `✅ Claimed fees on QI-SOL (+◎0.0123)` / `🚀 Deployed to QI-SOL (pos 4f2a9c1d...)` / `❌ Failed to close QI-SOL: <err>` | (a) `+◎` correct. (b) none. (d) pair, reason and error escaped. (e) default branch prints the tool name (`update config`, `get top candidates`); `summarizeToolResult` can print `Object.keys(result.applied)` for `update_config` (config key names such as `minTvl, maxTvl`). No owner tag on live lines. Lines edit in place every 3 s, so they flicker. |
| live-fail | `telegram.js:703-715` | `liveMessage.fail` | rare | 1 | `🚨 Cycle failed: <err>` | `Cycle failed` is the generic title even for free-form chat. |
| live-finalize-fallback | `telegram.js:676` | finalize(asNewMessage) cannot delete the old bubble | rare | 2 | `🔄 Management Cycle` / `✅ Cycle completed · Action executed. See below ↓` | Stale placeholder left behind when delete fails. |
| chat-live | `index.js:8638-8655` | free-form chat to the agent | per chat message | 2-10 | `🤖 Live Update` / `Request: <text>` then tool lines then the reply | Echoes the operator's own request text back (up to 240 chars). Title says "Live Update", not what it is. |
| typing-indicator | `telegram.js:377` (`sendChatAction`) | free-form chat | per chat message, every 4 s | 0 | (typing…) | Not a message. |

## A4. Position lifecycle

| id | file:line | trigger | frequency | lines | example | noise notes |
|---|---|---|---|---|---|---|
| deploy | `telegram.js:808-846`, caller `tools/executor.js:2012` | `deploy_position` success, not covered by an open bubble | per deploy (about 5-15/day) | 5 | `🚀 Deployed 🤖 <code>QI-SOL</code>` / `• Size: ◎0.4100 ($57.80) · SOL @ $141.00` / `• Range: -35% ↓ · 0% ↑ · 70 bins · spot · step 80 · fee 0.25%` / `• Pool: fee/TVL 5.20%/24h · vol 12.4 · mcap $2.3M · crowd: rising` / `🔗 pool · position · tx` | (a) OK: `$` only from price-derived `fmtSolUsd` and real mcap. (b) none, no time. (c) central. (d) pair/strategy/momentum escaped. (e) `step 80`, `vol 12.4`, `fee/TVL`, `crowd:` are jargon; `fee/TVL` repeated. `owner` defaults to `{adopted:false}`, so it is always 🤖 (right for bot deploys). `/deploy n` also sends its own message (below), so there are two. |
| deploy-candidate | `index.js:8402-8409` | `/deploy <n>` | on command | 4 | `🚀 Deployed Candidate · QI-SOL` / `• Amount: 0.41 SOL` / `• Coverage: …` | Duplicates the executor's 🚀 Deployed message (two messages per manual deploy). No owner tag. |
| deploy-llm-report | prompt `index.js:2640-2690` | screening deploy | per deploy | 20 | `🚀 DEPLOYED` / `<pool> <address>` / `◎ 0.41 SOL \| spot \| bin 123` / `Range cover: …` / `MARKET … AUDIT … WHY THIS WON` | Long LLM-written report on top of the notify (bubble, pushed as a new message on a deploy). All-caps section titles. Content depends on the model. |
| close | `telegram.js:849-882`, caller `tools/executor.js:2046` | `close_position` success, not covered by a bubble | per close (about 5-15/day) | 5-6 | `🏁 Closed Position · 🤖 <code>QI-SOL</code>` / `• PnL: 🔴 ◎-0.0412 ($-5.81) (-10.05%)` / `• Capital: ◎0.4100 deployed → ◎0.3688 received` / `• Fees: ◎0.0031 ($0.44) · ⏱️ 3h 20m · ⛽ ◎0.00200 · spot` / `• Reason: stop loss: pnl -20.71% ≤ limit -15.00%` | (a) Negative values render as `◎-0.0412 ($-5.81)` (minus after the symbol, `fmtSolUsd` `toFixed` on a negative); `sign` is only added for gains. When solMode is off the SOL fields fall back to 0, so `◎0.0000` would show. (b) none, no close time. (c) central. (d) reason escaped. (e) `Reason:` prints raw rule strings (`pnl … <= limit …`). Peak line `• Peak: +4.10% → exit -15.40%` appears only when peak is far above the exit. 🤖/🧑 tag present when `owner` is passed; `owner = null` gives no tag. |
| swap | `telegram.js:885-905`, callers `tools/executor.js:2006, 2143` | `swap_token` or auto-swap after close | per close with a base token | 4 | `🔄 Swapped 🤖 <code>PEPE → SOL</code>` / `• Amount: 1234567 PEPE → 0.3688 SOL` / `• Value: ◎0.3688 ($52.00)` / `• Slippage: -$0.31 (0.60%)` | (a) `$` slippage comes from `token.usd` (wallet USD): real. Raw `amountIn` (can be 9+ digits, unformatted). (b) none. (d) symbols escaped. Slippage sign is inverted (`-` means a cost). No hold time etc. A duplicate of the close in spirit (two messages per close). |
| rebalance | `telegram.js:908-997`, caller `tools/executor.js:2201` | `rebalance_position` success | per rebalance (rare, manual) | 5-7 | `🔄 Rebalanced 🧑 QI-SOL (Rebalance #2)` / `Old: 4f2a9c1d... → New: 8b1e22aa...` / `Range: -35 → 34 (active: -2) · 70 bins · curve` / `Redeployed: ◎0.3 ($42) · 1,234 base tokens` | Raw bin numbers, truncated addresses; `Reason:` raw. (a) OK. |
| oor-alert | `telegram.js:999-1013`, caller `index.js:2072-2103` | OOR past the wait during a notifying cycle | repeats per cycle per OOR position | 2-4 | `📉 Out of Range Alert · 🤖 <code>QI-SOL</code> (Below, 12 bins)` / `• Duration: 14m · Auto-close at 14m/30m` / `• Status: PnL -3.20% · Value ◎0.38 ($53)` | (a) `valueSol` only when solMode, USD from true USD: OK. (b) none. (e) `Auto-close at 14m/30m` is rule jargon; the held variant says `🛡️ Auto-close disabled (On Hold)`. No latch, so it can repeat every cycle that notifies. |
| position-adopted | `index.js:3214` | poller auto-adopts an untracked manual position | rare | 2 | `🩹 Position Adopted` / `4f2a9c1d… (🧑 QI-SOL) remained untracked for ~35s and was adopted — now tracked and protected. PnL baseline = value at adoption.` | Raw address prefix; "untracked" is internal. |
| adopt-reconcile | `state.js:6359, 6405, 6426` | reconciliation cron (:07/:22/:37/:52) or `/adopt` | event | 2-3 | `⚠️ Drift Warning: Phantom Position` / `Position <code>4f2a…full 44-char…</code> (QI-SOL) was tracked as open in local state, but not found on-chain...` | (d) `pos.pool_name`, `p.pair` NOT escaped; full 44-char address; "Drift", "local state" jargon. PnL discrepancy variant `On-chain derived: 3.2% / Meteora reported: …` (every 6 h per position). |
| dust-swept | `tools/executor.js:1851` | dust sweep after close | after closes (few/day) | 1 | `🧹 Dust swept PEPE $0.31 → ◎0.00220 · BONK $0.12 <i>(+◎0.002 rent each)</i>` | (a) `$` from wallet USD: real. Pair not tagged. |
| exit-remainder | `exit-swap-wait.js:146`, send `tools/executor.js:1773` | exit swap left a remainder over the sweeper ceiling | rare | 1 | `⚠️ Exit remainder left unsold QI-SOL — PEPE 1.2M ($4.20) is above the $2 dust-sweeper ceiling, so nothing will sell it automatically — sell it by hand or with swap_token.` | One run-on sentence; names the `swap_token` tool. `$` is price-derived (OK). Not owner-tagged. |
| close-bookkeeping-fail | `exit-swap-early.js:350`, send `tools/executor.js:1983` | close threw after the early swap sold | very rare | 1 | `⚠️ Closed and sold, but the close's bookkeeping failed QI-SOL — … no performance record was written.` | Internal ("bookkeeping", "performance record"). |
| exit-review | `lessons.js:893-910` | probes complete about 3 h after a close; verdict good_exit / early_exit / delisted | per decisive close | 3 | `🔬 Exit review — QI-SOL` / `⚠️ sold early — token +12.4% in the 60m after close` / `<i>stop loss: pnl …</i>` | Jargon "exit_quality"-style (good exit / sold early). Pair untagged. Close reason repeated (80 chars). |
| close-audit | `index.js:1120`, `close-audit.js:586` | wallet-vs-ledger audit mismatch; backfill summary | rare / on startup | 2-3 | `🧾 Close audit mismatch` / `QI-SOL: booked ◎0.412 but the wallet's on-chain flows net ◎0.389 (difference ◎0.023, tolerance ◎0.01).` | Accounting jargon. Backfill summary uses `fmtWib(since,"datetime")` (OK). `escapeHTML(since)` is applied before `fmtWib` parses it, so a changed value can show the raw string. |
| group-audit | `close-audit-group.js:463, 468`, send `:539, :543` | overlapping-position group audit | rare | 1-3 | `🧾 Group audit QI-SOL: 3 positions (3 settled by the group), wallet ◎+0.012300 vs ledger ◎+0.011900. Residual …` | Six-decimal SOL, "residual", "pro rata". `pairOf(g)` escaped. |
| max-hold | `lessons.js:1423` | max-hold evolver steps or reverts | rare | 2 | `⏱️ Max hold evolved: maxHoldMinutes 240 → 210` / `<i>reason</i>` | (e) prints the internal key `maxHoldMinutes`; `v.reason` is not escaped. |
| starvation-relaxer | `index.js:2870` | empty-screening cycles reach the threshold | rare (hours) | 2 | `🔧 Starvation relaxer (6 empty cycles)` / `Relaxed: minTvl→45000, minFeeActiveTvlRatio→0.3` | (e) config key names plus raw values. Operator jargon. |
| deposit / withdrawal | `index.js:2923, 2934` | balance scan detects an external deposit or withdrawal | event | 2 | `💰 Deposit detected: +◎1.0000 ($141.00)` / `Baseline is now ◎6.0000 — ROI rebased.` | `fmtSolUsd` OK. "Baseline", "ROI rebased" jargon. `−` is U+2212 on withdrawal. |

## A5. Alerts on held / thin-pool / exits (poller and management cycle)

| id | file:line | trigger | frequency | lines | example | noise notes |
|---|---|---|---|---|---|---|
| hold-giveback | `hold-observer.js:289` | held position gives back another 10 pp from its peak (6 h cooldown, once per step) | per held position per step | 3 | `🧊 Held position giving back` / `🤖 QI-SOL: peak +8.20% → now -1.90% (−10.1 pp, ≈◎0.041 unrealised).` / `Hold mode is yours — the bot will not close it. /unset hands it back to the rules.` | (a) OK: `◎`. (e) no key name. Tag via `tagPair(..., tracked)`. Mild jargon "Hold mode". |
| hold-downside | `index.js:4914`, send `hold-observer.js:311` | held position hit the stop (once per hold) | once per hold | 3-4 | `🧊 Held position at the stop level` / `🤖 QI-SOL: PnL -15.20% hit the stop loss (-15%), 22 min into the hold. Held — nothing closed.` / `Thin pool: the limit closes it at -20% — exempt it on the dashboard card to keep holding.` / `/unset hands it back to the rules.` | Trimmed 2026-12-08. No key names. |
| hold-takeprofit | `index.js:4891` | take profit on HOLD fires | once per streak | 3 | `🎯 Take profit — HOLD overridden` / `🤖 QI-SOL: PnL +10.40% has been at or over the 10% take-profit level for 34s (2 valuations), each reading explained by the price move within 5 pp and confirmed by Meteora's own figure. This position was On Hold; closing now…` / `Switch: holdTakeProfitMode (enforce \| shadow \| off) in user-config.json, restart to change.` | **(e)** key name `holdTakeProfitMode`, `user-config.json`, "valuations", "held-reading guard" wording. Very long sentence. |
| hold-thinlimit | `index.js:4793`, send `:4783` | thin-pool hold limit closes a held position | rare | 4 | `🚨 Thin-pool hold limit — HOLD overridden` / `🤖 QI-SOL: PnL -20.30% has been at or under the -20% limit for 31s (2 valuations). Pool TVL at entry $48,200, under the $60,000 thin-pool bar.` / `…closing now and selling the remainder to SOL.` / `Switch: holdThinPoolLimitMode (enforce \| shadow \| off).` | **(e)** `holdThinPoolLimitMode`. `$` is pool TVL (real). |
| avg-cost-basis | `index.js:4904`, notifier `:3957` | partial withdrawal on a held thin-pool position | rare | 3 | `🧮 Held position — partial withdrawal` / `🤖 QI-SOL: capital ◎0.4000 → ◎0.2000. The card now shows -3.10% on net capital; the thin-pool hold limit measures -6.20% on the cost of what is left (◎0.1700) and closes only when both figures are at or under the -20% limit.` / `Switch: holdThinPoolAvgCostBasis (true \| false).` | **(e)** `holdThinPoolAvgCostBasis`. Hard to read. |
| thin-pool-adoption | `index.js:4944`, send `:5003` | adopting an operator position in a thin pool or under the TVL minimum | once per adoption | 2-3 | `⚠️ Thin pool — adopted position` / `🧑 QI-SOL (◎0.300): pool TVL at entry $52,000.` / `On HOLD the thin-pool limit closes it at -20% — exempt it on the dashboard card to keep holding.` | Trimmed (no key names). `$` is pool TVL. Can be `null` (nothing sent). |
| tvl-floor-exit | `index.js:4328`, send `:4312` | TVL floor close fires | once per streak | 4-6 | `🚨 TVL floor exit` / `🤖 QI-SOL: pool TVL $41,200 is below the $60,000 floor (3 readings over 5m; on-chain reserves $40,900). PnL -7.10%.` / `Closing now and selling the remainder to SOL.` / `Switch off with tvlFloorExitMode=off (or shadow).` | **(e)** `tvlFloorExitMode=off`. `$` is pool TVL (real). `on-chain reserves` jargon. |
| tvl-distress-heldback | `tvl-floor-distress.js:327`, send `index.js:4259` | TVL floor reached but the distress gate withholds the close | once per position | 5 | `ℹ️ Pool under the TVL minimum — not closing` / `🤖 QI-SOL: pool TVL $41,200 (on-chain $40,900) is under the $60,000 minimum; PnL -2.00%.` / `Not closing yet: signs of a dying pool on 1 of the 3 readings…` / `tvlFloorExitDistressMode=off restores the old rule (TVL alone closes).` | **(e)** `tvlFloorExitDistressMode`. A long explanatory paragraph. `$` real pool TVL. |
| tvl-liquidity-heldback | `tvl-floor-liquidity.js:429`, send `index.js:4280` | same, liquidity gate | once per position | 4-5 | `ℹ️ Pool under the TVL minimum — not closing: no liquidity withdrawal shown` | **(e)** `tvlFloorExitLiquidityMode`. Very long title (title carries the full reason). |
| flow-guard-blind | `flow-guard-cycle.js:143` | armed guard has no usable reading for a while | per position per episode | 1 | `⚠️ Flow guard blind — 🤖 QI-SOL: no usable reading for 15 min (no GMGN data)` | `res.reason` raw internal reason string. |
| flow-guard-reading | `flow-guard-cycle.js:148` | reading restored | per episode | 1 | `✅ Flow guard reading again — 🤖 QI-SOL` | |
| flow-guard-counting | `flow-guard-cycle.js:160` | first reading of a condition (rate-limited by `FLOW_START_ALERT_INTERVAL_MS`) | per position per condition | 2 | `⚠️ Flow guard counting — QI-SOL: sell/buy 1.9 in 5m (≥ 1.5) and 1.7 in 1h (≥ 1.4), price 1h -9.0% (≤ −8%), reading 1/3` / `Closes after 3 distinct readings … Disarm: POST /command/set-flow-guard {"position": "…", "arm": false}` | **(e)** raw API path and JSON in the message; `/command/set-flow-guard` is not an operator-facing control (the operator has no HTTP client in Telegram). Dense numbers. |
| flow-guard-fire | `flow-guard-cycle.js:187` | flow guard closes | once per fire | 4 | `🛡 Flow guard — closing (HOLD overridden)` / `🤖 QI-SOL: <condition text>` / `PnL -9.20%. Closing now and selling the remainder to SOL.` / `Armed by the operator 2026-12-06T09:12:44.123Z.` | **(b) non-WIB raw ISO `armed_at`** (`flow-guard-cycle.js:191`). |
| smart-exodus | `index.js:3540` | `smartExodusAlertEnabled` and a sharp drop (checked every 15 min per position) | rare, only when enabled | 4 | `⚠️ Smart Money Exodus Alert: 🤖 QI-SOL` / `• Smart wallets dumping: 4 exiting (0 accumulating)` / `• Current PnL: -4.20% (dist below: 9 bins)` / `• Trailing stop ratchet armed. Consider reviewing position with /positions.` | "ratchet armed" is a claim made without checking. No owner issue. |
| mgmt-rows alerts | `position-alerts.js:156`, `pvp.js:133` | inside the management bubble | per cycle while active | 1 each | `   └ 🟠 Yield decaying: fee/TVL −32% (4.10→2.80%/24h) over 8 cycles` / `⚔️ PVP rival <b>PEPE2</b> (3xk2…) tvl=$18000 holders=412 fees=3.1SOL` | `message` and `rival_name` are NOT escaped. `$` is the rival's pool TVL (real USD). |

## A6. Commands (replies) — on demand

All replies go through `sendHTML` (central sanitize). Registered in `BOT_COMMANDS` (`telegram.js:758`): manage, burn, orders, positions, status, screen, candidates, settings, config, briefing, health, llm, help, restart. Handled but NOT registered: `/wallet /pool /close /closeall /rebalance /hold /unhold /set /unset /setcfg /deploy /cri /timing /exits /maxhold /gitstatus /gitpull /sync /pause /resume /cooldowns /hive /agy /sessions /adopt /skim`.

| id | file:line | trigger | frequency | lines | example | noise notes |
|---|---|---|---|---|---|---|
| help | `index.js:7185`, send `:8008` | `/help` | on command | 52 | `📋 Meridian Command Center` / `📊 Portfolio & Monitoring` / `• /manage — Interactive position control buttons` | 52 lines; the `/skim …` lines are 300+ chars of grammar. Lists `/wallet`, `/hold` that are absent from the menu. |
| positions | `index.js:6239` (row), send `:8104-8112` | `/positions` | on command | 3 per position | `📊 Open Positions (2)` / `1. 🟢 🤖 QI-SOL · 🛡️ [HOLD]` / `• Value: ◎1.21 ($171.0) · PnL: +◎0.0123 (+1.02%)` / `• Fees: ◎0.0210 ($2.96) · Age: 125m` | (a) OK: `cur` `◎` in solMode, `$` only from true USD (or plain USD when not solMode). Raw numbers not rounded (`p.pnl_usd` unformatted), age in raw `125m`. Footer repeats the command list. |
| pool-card | `index.js:6302`, send `:8133` | `/pool n`, `/manage` view | on command | 9 | `🏊 Position #1 · 🤖 QI-SOL (Bot)` / `• Status: 🟢 In Range · ⚡ Active Auto` / `• Value: ◎1.21 ($171)` / `• Range Bins: -35 → 34 (active: -2)` | Raw bin numbers; `⚡ Active Auto` jargon; tag shown twice (🤖 and "(Bot)"). |
| manage-menu | `index.js:6262` + `renderConfirmCloseCard :6352` | `/manage`, button presses `pos:*` | on command | 3-9 | `🕹️ Meridian Position Manager (2 active)` / buttons `1. 🤖 QI-SOL (🟢) · ◎1.21` | Button text, not message text. `Yes, Close …` confirm card is 8 lines of explanation. Results edit the card: `⏳ Closing …`, `✅ …`, `❌ Failed to close … <code>reason</code>`, `🔄 Rebalancing …`, `✅ Rebalanced … successfully!`. `answerCallbackQuery` toasts: Refreshing positions..., Closed, `<pair> loaded`, Closing …, Rebalancing …, Position not found (reloading)..., Unknown action. |
| status-wallet | `index.js:6077`, send `:8060` | `/status`, `/wallet` | on command | 17 | `💼 Meridian Portfolio Status` / `• Wallet (Idle): 2.30 SOL ($324.30)` / `• Total AUM: 3.60 SOL ($507.60)` / `• Net Profit/ROI: +0.4020 SOL (+12.1%)` / `📈 Market Context …` | (a) `$` from `aum.*_usd` fields (true USD in `wallet.aum`, OK). SOL price shown raw (`$141.2345…`) not rounded. |
| config | `index.js:6155`, send `:8068` | `/config` | on command | 22 | `⚙️ Meridian Runtime Configuration` / `• Stop Loss: -15% · Take Profit: 10%` / `• PnL Polling: every 3s (confirm 2 ticks)` | Duplicates much of the settings menu. Mostly labels, no keys. |
| settings | `settings-menu.js:319` | `/settings /menu /configmenu` | on command | 8-9 | `Settings menu` / `Mode: SOL` / `TVL exit: enforce · distress gate enforce · min $60,000` / `✏ = tap to edit…` | Inline keyboard; "TVL exit: enforce" prints raw mode values. |
| settings-edit-prompt | `settings-menu.js:346` | tap ✏ on an item | per edit | 7 | `✏️ Deploy SOL (<code>deployAmountSol</code>)` / `Current: 0.4 SOL` / `<help text>` / `Accepted: …` / `Send the new value…` | **(e)** prints the internal key in every edit prompt and help block (`:348, :369, :442`). `buildPageHelp` (`:376`) can be 2-3 messages long. |
| settings-result | `settings-menu.js:362, 589-599` | after an edit | per edit | 1-2 | `✅ Deploy SOL is now 0.5 SOL.` / `ℹ️ <b>…</b> is now … <help text>` | Menu then re-renders. The refusal says `Tap ✏ again to retry`. Toasts: `Deploy SOL: 0.5 SOL`, `… not changed — <refusal>`, `Menu outdated — reopen /settings`, `Closed`. |
| screen | `index.js:7238`, `6057` | `/screen` | on command | 3 per candidate | `🔍 Top Candidates (3) · 14:20:11 WIB` / `1. QI-SOL` / `• Fee/aTVL: 5.2% · Vol: $12400 · In-range: 74% · Organic: 71` / `Use /deploy <n> to deploy` | (a) `$` pool volume (real USD). (b) OK `fmtWib`. Raw floats (`Fee/aTVL`) not rounded. `/candidates` shows the same cached list. Empty state: `⚠️ <b>No candidates met screening criteria.</b> + Filtered Examples`. |
| cri | `index.js:8338-8384` | `/cri <mint\|n>` | on command | 10-14 | `🔍 Cluster Risk & Smart Money Audit` / `• Top 10 Concentration: 41.2%` / `👨‍💻 Developer Reputation: 62/100` | Dense. |
| close | `index.js:8146-8155` | `/close n` | on command | 1 then the 🏁 close card | `⏳ Closing QI-SOL...` | Failure: `🚫 Close blocked: reason` / `❌ Close failed: <code>{json}</code>` (raw JSON). |
| closeall | `index.js:8193-8206` | `/closeall` | on command | 1 + n | `⏳ Closing 2 position(s)...` then `🏁 Close-all Summary` | |
| rebalance | `index.js:8169-8182` | `/rebalance n [strat]` | on command | 1-2 | `🔄 Rebalancing QI-SOL (curve, ≤70 bins)...` | |
| hold / unhold | `index.js:7764-7778` | `/hold`, `/unhold` | on command | 4 | `🛡️ Operator HOLD Active · QI-SOL` / `• Automatic exits (TP/SL/trailing/OOR) disabled` / `• Autonomous fee claims remain enabled` | Not tagged with owner. |
| set / unset | `index.js:8221, 8234` | `/set n note`, `/unset n` | on command | 2 | `📝 Instruction Set · QI-SOL` / `"close if …"` | |
| setcfg | `index.js:8249-8252` | `/setcfg key val` | on command | 2 | `✅ Config Updated` / `<code>minTvl</code> = <code>50000</code>` | **(e)** key and JSON value by design. |
| adopt | `index.js:8077-8096` | `/adopt` | on command | 1-2 | `⏳ A cycle is running… retrying in ~20s...` → `🩹 Adopted 1 Position(s) — Now tracked and protected…` | Lists the reconciliation cron minutes. |
| exits | `index.js:8277-8289` | `/exits` | on command | `<pre>` table | `🚪 Exit Quality (last 18 probed closes)` / `<pre>stop_loss n=6 good 4 / early 1 …</pre>` | Family names are rule codes. Footer explains `good`/`early`. |
| maxhold | `index.js:8301` | `/maxhold` | on command | `<pre>` | `⏱️ Max hold` / `<pre>…table…</pre>` | |
| timing | `index.js:8310` | `/timing` | on command | `<pre>` | `<pre>Deploy timing…</pre>` | Report is built in `deploy-timing.js` (UTC hour blocks translated to WIB). |
| health | `index.js:8021-8049` | `/health` | on command | 20+ | `📊 System Health Check` / `💻 Resource Usage:` / `🌐 RPC Endpoints Status:` / `⚠️ Error Telemetry:` | Raw RPC endpoint URLs in the text (`r.url`) and per-method counters. Developer view. |
| llm-status | `llm-status.js:239`, send `index.js:8013` | `/llm` | on command | 10-12 | `✅ LLM: Claude answering` / `• Screening: claude-cli/opus` / `• State since 06:12 WIB` | OK, WIB. |
| briefing-cmd | `briefing.js:428`, send `index.js:7945` | `/briefing` | on command | 18-30 | see briefing section | |
| gitstatus / gitpull / restart / sync | `index.js:8440-8546` | ops commands | on command | 1-8 | `📦 Updating dependencies...` / `✅ Pull complete (clean update).` / `🔄 Restarting PM2 meridian daemon...` | Developer chatter; `<pre>` with raw `git status`. |
| pause / resume | `index.js:8554, 8564` | `/pause /resume` | on command | 2 | `⏸ Autonomous Cycles Paused` / `Telegram control still works. Use /resume…` | |
| cooldowns | `index.js:8576-8592`, release `:7858` | `/cooldowns` | on command | 2 + buttons | `🧊 Active Cooldowns` / button `❌ Release Pool: QI-SOL (low yield until 18:20 WIB)` | OK, WIB. Release edits `✅ Released pool cooldown for address: \`…\`` with literal backticks (no parse mode). |
| hive | `index.js:8602-8625` | `/hive` | on command | 8 | `🧠 HiveMind Network Status` / `• Pull Mode: auto` | Raw URL and agent ID. |
| agy | `index.js:7351, 7601-7700, 7801, 7956-7976` | `/agy`, `/sessions` | on command | variable | `✅ *Google Antigravity Session Resumed*` / `ID: \`abc\`` | Markdown parse mode (no sanitize). Third-party tool output streamed into HTML pages. |
| queue | `index.js:7934, 7937, 5439, 5441`, `telegram-queue-drain.js:86, 91` | message sent while a cycle runs | per queued message | 1 | `⏳ Queued (2 in queue): "close 1"` / `▶️ Running queued message (queued 45s ago): "…"` / `⏸ Not run: queued 2m ago while the bot was busy…` | Plain text; echo of the user's text. Three message types for one message. |
| orders | `limit-order-menu.js:33-121`, send `index.js:6540-6601, 5960` | `/orders` | on command | 6-10 | `📒 Meteora limit orders (2 open)` / `• Filled: 40.00%` / `🏁 Limit order closed …` | `$` only from `value_usd` (feed true USD). Dashboard-triggered close also sends the result (`index.js:5960`). |
| burn | `index.js:6385-6430`, `6519-6531` | `/burn` | on command | 5-9 | `🔥 Meridian Dust Burner (2 burnable)` / `• Mint: <code>…44 chars…</code>` / `⚠️ Confirm Burn: PEPE` | Full mint printed. `$` from wallet token USD. |
| errors | `index.js:7902-7914, 8049, 8062…` | any command failure | rare | 1 | `❌ Error: <code>err.message</code>` | Generic "Error:" title repeated across commands. Raw `err.message`. |

## A7. Briefing and periodic reports

| id | file:line | trigger | frequency | lines | example | noise notes |
|---|---|---|---|---|---|---|
| briefing | `briefing.js:289-322`, send `index.js:866-871` | cron `0 1 * * *` UTC (08:00 WIB), watchdog `0 */6 * * *` if missed, `/briefing` | daily | 18-30 | `☀️ Morning Briefing — Tue 8 Dec 2026 · last 24h` / `💼 AUM: ◎3.6012 ($507.60) · 24h +1.20% · ROI +12.1%` / `💰 Net PnL: +◎0.0412 ($5.81) · 💎 Fees: ◎0.1 · 📈 Win: 67%` / `🤖 Bot: 6 closed · +◎0.0412 · 67% win \| 🧑 Manual: …` / `🏆 Best: 🤖 X +◎0.02` / `💼 Value: $510.40 · 💵 Unclaimed: $12.20 · 📂 Open: 2` / `🚪 Exits: …` / `Lessons (24h)` | (a) mostly OK (`fmtPerfMoney` `:20-32`). **`liveValUsd` falls back to `total_value_usd` (`briefing.js:204`), so if the true-USD field is missing in solMode it prints SOL as `$`.** (b) OK `fmtWib(now,"date_long")`; the stored snapshot `date` is UTC (data, not shown). (c) central. (d) pair and lessons escaped. (e) `Exits:` line prints probe stats and a recommendation ("Consider raising its wait") plus `ledgerTruthLine` and Deploy Timing blocks. Long. |
| db-backup | `scripts/db_backup.js:90, 95` | cron (daily) | daily | 3 | `💾 *Meridian DB backup OK* · 08 Dec 02:00 WIB` / `meridian-20261207-190000.dump (12.3 MB, file name stamped UTC)` / `Retention: 7 kept, 1 pruned.` | Markdown without sanitize (`msg` from `err.stderr` in backticks). Dump name contains UTC stamp. WIB header OK. |
| watchdog | `scripts/watchdog.js:98, 134, 142`, `watchdog-core.js:139-167` | heartbeat stale or heap/lag over threshold | rare | 2 | `🐕 Watchdog Alert` / `Meridian heartbeat stale (95s). Restarted PM2 process successfully.` / `🚨 Watchdog CRITICAL …` | HTML without central sanitize; `errorDetail` goes inside `<code>`. 4 message types. |
| syncer | `scripts/repo_syncer.js:116-156, 203-226` | cron, upstream ahead | per push, 2-3 messages | 4-8 | `🔄 *Auto-Syncing with Upstream*` / `• \`4b67767\` fix: make position ordering cross-runtime` / `✅ *Sync Complete* … 🔄 *Restarting PM2 meridian daemon...*` | Markdown without sanitize; commit subjects containing `_`, `*` or `` ` `` can break it (400, no fallback). Pushed for each app. Developer-only information in an ops chat. |
| experiments | `scripts/experiments/notify.js:34` | experiment session (promotion, revert, escalation, daily verdict) via stdin | daily/event | free text | `🧪 Experiments` / `<text from the session>` | Plain text, no parse mode (safe). Composer is outside the repo; shape depends on the session. |
| llm-down / back | `llm-status.js:105-215` | state change (login rejected, rate limit, streak of errors, down, recovered) | rare; one per state change | 3-4 | `⚠️ Claude unavailable — login rejected` / `<code>…</code>` / `• Using fallback gemini…; Claude is retried at 06:12 WIB` / `• Fix on the VM as angga: claude setup-token → CLAUDE_CODE_OAUTH_TOKEN in /opt/meridian/.env → restart` | (b) OK `hhmm` -> `fmtWib`. (e) names env var and VM path (operator-only, deliberate). |
| llm-status-line | `llm-status.js:220-232` | appended to every mgmt/screen bubble | every cycle | 1 | `🤖 sonnet ✓ · last answer 2m ago` / `🤖 ⚠️ fallback gemini-2.5 — Claude CLI failing` | One extra line on every bubble (about 576/day). `ago()` is relative (OK). |

## A8. Skim (profit skimmer; disabled by default)

| id | file:line | trigger | frequency | lines | example | noise notes |
|---|---|---|---|---|---|---|
| skim-card | `index.js:6848` | `/skim`, `skim:refresh` | on command | 14 | `💸 Profit Skimmer` / `• Status: ⏸️ Disabled` / `• Destination: 8Gk…x3Pq (.env) ✅` / `• Net operator capital: ◎5.0000 (deposits … − your withdrawals …)` / `• Profit: ◎0.4100 · floor … · reserve …` | (a) SOL only. (b) OK `fmtWib`. (e) `.env AUTO_SKIM_REQUIRE_CONFIRMATION=false` shown when unattended is on. Very dense (`skimFigureLines` `:6837`). |
| skim-proposal | `index.js:6869` | `/skim now`, cron (30 min tick, proposes at most every 6 h when enabled) | at most every 6 h | 10 | `💸 Skim proposal 3f9a` / `Send ◎0.4100 to 8Gk…x3Pq (.env)` / `Expires 14:40 WIB · one use. Nothing has been sent.` | Reuses the long figure block. Buttons: `✅ Send ◎0.4100 → 8Gk…x3Pq`, `✖️ Cancel`. |
| skim-result | `index.js:6887, 6901` | confirm result | per skim | 2-4 | `💸 Profit skimmed` / `Sent ◎0.4100 to 8Gk…x3Pq` / `Wallet after: ◎3.20 · booked as a withdrawal` / `🔗 View on Solscan` | |
| skim-pending | `index.js:6782-6787, 6943` | resolver finds a pending skim landed / not landed / unresolved | rare | 1-2 | `💸 Earlier skim confirmed: ◎0.4100 landed (tx) — booked as a withdrawal.` / `⚠️ Skim unresolved for 45 min …` | Names the `/skim resolve <sig> landed\|failed` command. |
| skim-setting | `index.js:6951` | `/skim on\|off\|set` | on command | 2-3 | `✅ Profit Skimmer Enabled` / `⏸️ Profit Skimmer Disabled` | Prints `<code>field</code> = <code>value</code>` for `/skim set` (internal setting name). |
| skim-destination | `skim-destination.js:302-418` | `/skim address …` | on command | 3-8 | `🔐 Skim destination change — not applied yet` / `✅ Destination change applied: 8Gk…x3Pq` / `⚠️ Skim destination changed` | Masked addresses only; times via `fmtWib`. Multi-step (code, 24 h hold). |
| skim-journal | `index.js:7028` | `/skim journal` | on command | 6-12 | `🧾 Skim journal check (read-only, nothing is repaired)` | Raw file path and signatures. |
| skim-startup | `index.js:3923-3924` | boot with a corrupt journal/destination | rare | 1 | `⚠️ Profit skimmer blocked at startup: <reason>` | |
| skim-cancel | `index.js:7022, 7116` | cancel | on command | 1 | `✖️ Skim cancel: any open proposal is cleared; nothing was being sent.` | |
| skim-toasts | `index.js:6996-7034` | button presses | per tap | toast | `Refreshing...`, `Enabling...`, `Checking…`, `Confirming…`, `Cancelled`, gate texts | |

## A9. Cross-cutting findings (summary)

- **Currency (a)**: no confirmed wrong-`$`-on-SOL in the main flows. Every money line is `◎x` plus either a true-USD field (`*_true_usd`, `pnl_usd_true`, `aum.*_usd`) or a price-derived value (`fmtSolUsd`, `getSolPriceUsd`). Two weak spots: `briefing.js:204` (`total_value_true_usd ?? total_value_usd`) and `notifyClose` (`telegram.js:849`) when `solMode` is off (SOL fields fall back to 0). The LLM-written deploy report (`index.js:2640`) asks for `$` and `◎` by instruction only.
- **WIB (b)**: all absolute times shown go through `fmtWib` except the raw ISO `armed_at` in the flow-guard fire alert (`flow-guard-cycle.js:191`). The syncer/watchdog/experiments scripts print no time. The telegram client timestamp is the viewer's local time.
- **Central sanitize (c)**: covered for all `sendHTML` / `editHTML*` traffic; NOT covered for `sendMessage(…, "Markdown")` (agy), and for the four standalone scripts.
- **Missing escape (d)**: phantom/orphan/PnL drift alerts (`state.js:6359-6430`), `position-alerts` messages, `pvp` rival name, management exec lines (`index.js:1405-1445`), max-hold reason (`lessons.js:1423`), `res.reason` in the flow-guard blind alert (escaped) is fine.
- **Internal key names (e)**: `holdTakeProfitMode`, `holdThinPoolLimitMode`, `holdThinPoolAvgCostBasis`, `tvlFloorExitMode`, `tvlFloorExitDistressMode`, `tvlFloorExitLiquidityMode`, `maxHoldMinutes`, starvation relaxer `key→value`, `/setcfg` and settings-edit prompts (`<code>key</code>`), `AUTO_SKIM_REQUIRE_CONFIRMATION`, `/command/set-flow-guard` JSON, tool names in live lines, and `rule` codes in `/exits`.
- **Missing owner tag**: swap (auto), dust swept, exit review, exit remainder, bookkeeping failure, hold/unhold reply, `/deploy` result, management exec lines, group/close audit, phantom/orphan alerts, live tool lines. Tagged: deploy, close, rebalance, OOR, position rows, hold/flow/TVL alerts, briefing rows.
- **Duplication per close**: live bubble line + `🏁 Closed Position` (unless covered) + `🔄 Swapped` + new bubble message (if `stateChanged`) + `🧹 Dust swept` + `🔬 Exit review` (3 h later). Per deploy: `🚀 Deployed` + the LLM `🚀 DEPLOYED` report (+ `🚀 Deployed Candidate` for `/deploy`).
