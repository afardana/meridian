// degenMaxBotHoldersPct (tvl-lane.js, 2026-12-28): the degen lane's own bot-holder limit.
process.env.OPENAI_API_KEY = "mock-key";
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";
delete process.env.TELEGRAM_BOT_TOKEN;

import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const L = await import("../tvl-lane.js");
const { config, reloadScreeningThresholds } = await import("../config.js");
const { executeTool } = await import("../tools/executor.js");
const { buildSystemPrompt } = await import("../prompt.js");
const { getLoneCandidateSkipReason } = await import("../index.js");

const degen = { name: "D", _degenLane: true }, normal = { name: "N" };
const S = config.screening;
beforeEach(() => Object.assign(S, { minTvl: 100_000, degenMinTvlUsd: 15_000, degenLaneMode: "enforce", maxBotHoldersPct: 38, degenMaxBotHoldersPct: 45, minTokenFeesSol: 30, maxTop10Pct: 60 }));
const lone = (pool, bots) => getLoneCandidateSkipReason({ pool, n: { narrative: "x" }, ti: { global_fees_sol: 100, audit: { top_holders_pct: 10, bot_holders_pct: bots } } });
// c54f399, verbatim condition and text
const before = (bots, max) => (bots != null && max != null && bots > max ? `${bots}% > ${max}%` : null);

test("filter and lone-candidate check: 45 on the degen lane, 38 on the normal one", () => {
  assert.equal(L.botHolderExcess(degen, 40, S), null);
  assert.equal(L.botHolderExcess(degen, 45, S), null);
  assert.equal(L.botHolderExcess(degen, 46.2, S), "46.2% > 45% (degen lane)");
  assert.equal(L.botHolderExcess(normal, 40, S), "40% > 38%");
  assert.equal(lone(degen, 40), null);
  assert.equal(lone(degen, 46), "bot holders 46% above maximum 45% (degen lane)");
  assert.equal(lone(normal, 40), "bot holders 40% above maximum 38%");
  for (const p of [degen, normal]) for (const v of [null, undefined]) assert.equal(L.botHolderExcess(p, v, S), null);
  assert.equal(lone(degen, undefined), null);
});

test("key null / absent / invalid, or lane not in enforce: exactly the old rule", () => {
  const cases = [];
  for (const v of [null, undefined, 0, 101, -5, "x", "", NaN, {}, true]) cases.push({ degenMaxBotHoldersPct: v });
  for (const m of ["off", "shadow", "ENFORCE"]) cases.push({ degenLaneMode: m });
  cases.push({ degenMinTvlUsd: 100_000 }); // band unusable = lane off
  for (const over of cases) for (const max of [38, null, 0]) for (const p of [degen, normal]) for (const bots of [null, undefined, 0, 38, 38.1, 40, 60]) {
    assert.equal(L.botHolderExcess(p, bots, { ...S, ...over, maxBotHoldersPct: max }), before(bots, max), JSON.stringify([over, max, bots]));
  }
  S.degenMaxBotHoldersPct = null;
  assert.equal(lone(degen, 40), "bot holders 40% above maximum 38%");
});

test("the screener prompt names both limits only while the degen one is in force", () => {
  const line = () => buildSystemPrompt("SCREENER", {}, []).split("\n").find((l) => l.startsWith("- bots >"));
  const old = "- bots > 38% → already hard-filtered before you see the candidate list.";
  assert.equal(line(), `- bots > 38% (> 45% for a "tvl_lane: degen" candidate) → already hard-filtered before you see the candidate list.`);
  S.degenLaneMode = "shadow"; assert.equal(line(), old);
  S.degenLaneMode = "enforce"; S.degenMaxBotHoldersPct = null; assert.equal(line(), old);
  for (const role of ["MANAGER", "GENERAL"]) assert.ok(!buildSystemPrompt(role, {}, []).includes("degenMaxBotHoldersPct"));
});

test("setting: validation, clearing, reload; one reader in index.js", async () => {
  const set = (v) => executeTool("update_config", { changes: { degenMaxBotHoldersPct: v } });
  for (const bad of [0, 101, "x", "", true]) { assert.equal((await set(bad)).success, false, String(bad)); assert.equal(S.degenMaxBotHoldersPct, 45); }
  assert.equal((await set("50")).success, true); assert.equal(S.degenMaxBotHoldersPct, 50);
  assert.equal((await set(null)).success, true); assert.equal(S.degenMaxBotHoldersPct, null);
  reloadScreeningThresholds({ degenMaxBotHoldersPct: 45 }); assert.equal(S.degenMaxBotHoldersPct, 45);
  reloadScreeningThresholds({ minHolders: 500 }); assert.equal(S.degenMaxBotHoldersPct, 45);
  reloadScreeningThresholds({ degenMaxBotHoldersPct: 500 }); assert.equal(S.degenMaxBotHoldersPct, null);
  const warns = [];
  L.readDegenBotHolders(777, { warn: (m) => warns.push(m) }); L.readDegenBotHolders(777, { warn: (m) => warns.push(m) });
  assert.equal(warns.length, 1);
  const idx = fs.readFileSync(new URL("../index.js", import.meta.url), "utf8");
  assert.match(idx, /const overBots = botHolderExcess\(pool, botPct, config\.screening\);\s+if \(overBots\) \{\s+log\("screening", `Bot-holder filter: dropped \$\{pool\.name\} — bots \$\{overBots\}`\);/);
  assert.doesNotMatch(idx, /config\.screening\.maxBotHoldersPct/);
});
