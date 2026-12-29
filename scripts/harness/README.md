# Offline prompt replay

Asks the gateway model and / or Claude the same questions with the current prompt and with changed ones, and
judges the answers by code. Nothing is executed: no tool, transaction, state or setting. It only sends prompts.

## On the server

Run as `angga` from the repo, so that `.env`, `user-config.json` and `prompt-capture/` are found.

```bash
cd /opt/meridian

# 1. What would be asked (no call is made)
sudo -u angga node scripts/harness/replay.mjs --capture prompt-capture --limit 60 --dry-run

# 2. Made cases only, gateway: the cheapest first run (105 calls, about 0.7M prompt tokens)
sudo -u angga node scripts/harness/replay.mjs --yes

# 3. The 60 newest captured requests + the made cases
sudo -u angga node scripts/harness/replay.mjs --capture prompt-capture --limit 60 --yes

# 4. Straddle time: current effort against none and low
sudo -u angga node scripts/harness/replay.mjs --capture prompt-capture --kind straddle_decision \
  --variant effort-none --variant effort-low --parallel 3 --yes

# 5. A changed prompt, on the gateway and on Claude
sudo -u angga node scripts/harness/replay.mjs --capture prompt-capture --role SCREENER --limit 40 \
  --variant shorter=/home/angga/shorter.mjs --provider both --parallel 8 --yes
```

Tables go to stdout, the full result to `prompt-replay/<time>.json` (gitignored, 0600). Both are masked: no host,
URL, key or model id. The answers in the file can still hold what the prompts hold (pools, positions), so keep it local.

**Before a large run:** it uses the running bot's gateway key and Claude login.
- All calls start at once unless `--parallel N` is given. A 429 is tried again (2 s doubling, up to 6 times) and
  counted, but the bot's own steps can be refused in the same minute; two in a row send its gateway roles to Claude
  for 2 minutes.
- Each Claude call is its own process of a few hundred MB, and a used-up Claude limit is used up for the bot too:
  always give `--parallel` for Claude.

## Options

| Option | Meaning |
|---|---|
| `--capture <dir or file>` | capture files (repeatable); without it only the made cases |
| `--no-made` | leave the made cases out |
| `--role`, `--kind` | `SCREENER`, `MANAGER`, `GENERAL`, `AGENT`; `loop`, `straddle_decision`, `position_agent_urgent`, … |
| `--date` | `2026-12-29` or `2026-12-28..2026-12-30` (UTC days, captures only) |
| `--limit N` | the N newest captured requests after the filters |
| `--variant` | `effort-none`, `effort-low`, or `name=file.mjs` (repeatable); `current` always runs too |
| `--repeats N` | times each question is asked (5) |
| `--provider` | `gateway` (default), `claude`, `both` |
| `--parallel N` | at most N calls at a time (default: all at once) |
| `--timeout-sec N` | time for one call (default: the bot's own, 45 s gateway, 90 s Claude; the gateway takes 10 to 300) |
| `--time-limit-sec N` | "over the time limit" for everything but the straddle question, whose limit is 22 s (45) |
| `--dry-run`, `--yes` | count only; really ask |

## A variant

```js
// shorter.mjs — gets a copy of the request, returns the same shape
export function transform({ messages, tools, params, role, kind }) {
  if (role === "SCREENER") messages[0].content = messages[0].content.replace(/\nSIM \(sim:[\s\S]*?\n\n/, "\n");
  return { messages, tools, params, role, kind };
}
```

`params` = `max_tokens`, `temperature`, `reasoning_effort`, `tool_choice` (optional). As in the bot, the gateway gets at least
16,384 `max_tokens` (2,048 without reasoning). Claude takes neither `max_tokens` nor `temperature`, and its lowest
effort is `low`, so there `effort-none` equals `effort-low`. A variant that changes nothing in a request is reported.

## Reading the tables

- **right (made cases)**: the made case's one right action, for a deploy also the right pool address.
- **agrees with live / itself / current**: *action* = deploy, low, decline, straddle, cash, …; *exact* = also the same
  pool or the same bins. "Itself" and "current" are the share of equal pairs, averaged over cases. A variant is as
  steady as the current prompt when its agreement with `current` is not under the agreement of `current` with itself.
- **no reply**: the provider gave none (timeout, error). **invalid**: it answered with something the bot could not act on.
- Times are those of the last try, without 429 waits. Many calls at once can slow each other down, which the bot's single
  calls do not see: to judge a time limit, repeat the run with a small `--parallel` such as 3.

Agreement with the live answer is not correctness: nobody knows what the other choice would have earned.

## Limits

- For a captured request `current` is the text as it was captured, which can be older than the prompts of this checkout.
  The made cases always use this checkout's prompts.
- Only the captured step is asked. Tool calls are recorded, never run, so later steps are not explored.
- A GENERAL first step that the bot sent with a forced tool call is replayed with `tool_choice: auto` (the capture does not say).
- Text masked in the capture stays masked. A step whose earlier lines are missing is counted as `incomplete` and left out.
- The made cases use fixed settings, not the server's. They show clear-cut behaviour, not judgment on close calls.
