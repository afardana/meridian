// The share of holders flagged as bots affects no decision and reaches no model (operator, 2026-12-29).
// It is still recorded: signal snapshot of a deploy, fresh-lane paper capture.
Object.assign(process.env, { OPENAI_API_KEY: "mock-key", DRY_RUN: "true", PERSIST_BACKEND: "json" });
delete process.env.TELEGRAM_BOT_TOKEN;

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const src = (f) => fs.readFileSync(path.join(ROOT, f), "utf8");
const { config, reloadScreeningThresholds } = await import("../config.js");
const { executeTool } = await import("../tools/executor.js");
const { buildSystemPrompt } = await import("../prompt.js");
const { getLoneCandidateSkipReason } = await import("../index.js");
const { jsonForModel } = await import("../market-pnl.js");
const { toolResultForModel } = await import("../model-view.js");
const { promptJson } = await import("../untrusted-text.js");
const { computeIntelScore } = await import("../intel-score.js");
const { tools } = await import("../tools/definitions.js");
const { mentionsBotShare } = await import("../bot-share.js");
const G = await import("../screener-goal.js");
const L = await import("../lessons.js");
const D = await import("../decision-log.js");
const S = config.screening;
Object.assign(S, { minTvl: 100_000, degenMinTvlUsd: 15_000, minTokenFeesSol: 30, maxTop10Pct: 60 });

const MODES = ["off", "shadow", "enforce"];
// Any word for it: "bots" as holders, the field names, the removed keys. "bot" alone is the agent itself.
const SHARE = /\bbots\b|bot[ _-]?holder|bot[ _-]?degen|bot %|BotHolders/i;
const LEFTOVER = { maxBotHoldersPct: 7, degenMaxBotHoldersPct: 7 };
const tokenInfo = (bots) => ({ global_fees_sol: 100, launchpad: "pump.fun", audit: { top_holders_pct: 10, ...(bots === undefined ? {} : { bot_holders_pct: bots }) } });

test("lone-candidate check: 99.9 % and an unknown share both pass, in every lane mode; the other flags still hold", () => {
  for (const mode of MODES) for (const pool of [{ name: "N" }, { name: "D", _degenLane: true }, { name: "G", gmgn_bot_degen_pct: 99.9 }]) {
    S.degenLaneMode = mode;
    const lone = (ti) => getLoneCandidateSkipReason({ pool, n: { narrative: "x" }, ti });
    for (const bots of [99.9, "99.90", 0, null, undefined]) assert.equal(lone(tokenInfo(bots)), null, `${mode} ${pool.name} ${bots}`);
    const top = tokenInfo(1); top.audit.top_holders_pct = 61;
    assert.match(lone(top), /^top10 concentration 61% above maximum 60%/);
    assert.match(lone({ ...tokenInfo(1), global_fees_sol: 1 }), /^token fees 1 SOL below minimum/);
  }
});

test("no system prompt, candidate block, goal or tool text mentions the share, in any lane mode", () => {
  assert.equal(reloadScreeningThresholds({ ...LEFTOVER }) instanceof Error, false);
  for (const mode of MODES) {
    S.degenLaneMode = mode;
    for (const role of ["SCREENER", "MANAGER", "GENERAL"]) {
      const text = buildSystemPrompt(role, { sol: 1 }, { positions: [{ position: "P", audit: { bot_holders_pct: 41.7 } }] }, null, null, null, null);
      assert.doesNotMatch(text, SHARE, `${mode} ${role}`);
      assert.doesNotMatch(text, /41\.7/);
    }
    for (const bots of ["73.21", undefined]) for (const degen of [true, false]) {
      const passing = [{ pool: { pool: "P1", name: "A-SOL", bin_step: 100, fee_pct: 2, tvl: 50_000, fee_active_tvl_ratio: 1, volatility: 2, mcap: 1e6, _degenLane: degen }, sw: null, n: null, ti: tokenInfo(bots), mem: null }];
      const evidence = G.cycleEvidence(passing);
      const blocks = G.candidateBlocks(passing, { deployUsd: 100, evidence, activeBins: [1], checks: new Map() });
      const goal = G.screeningGoal({ strategyBlock: "s", positionsLine: "0/3", sol: 2, deployAmount: 1, blocks, evidence, hasDegen: degen });
      assert.match(goal, /audit: top10=10%, fees=100SOL, launchpad=pump\.fun/);
      assert.doesNotMatch(goal, SHARE);
      assert.doesNotMatch(goal, /73\.21/);
    }
  }
  assert.doesNotMatch(JSON.stringify(tools), SHARE);
});

test("a tool result loses the figure on its way to a model, at any depth; the caller's object keeps it", () => {
  const result = { found: true, results: [{ mint: "M", audit: { top_holders_pct: "12.00", bot_holders_pct: "44.10", bundler_pct: 3 } }] };
  const seen = JSON.parse(jsonForModel(toolResultForModel("get_token_info", result, {})));
  assert.deepEqual(seen.results[0].audit, { top_holders_pct: "12.00", bundler_pct: 3 });
  assert.equal(result.results[0].audit.bot_holders_pct, "44.10");
  const row = { candidates: [{ gmgn_bot_degen_pct: 9, _intelScore: { total: 50, breakdown: { safety: { bot_holder_pct: 5, bundler_pct: 7.5 } } } }] };
  assert.deepEqual(JSON.parse(promptJson(row)), { candidates: [{ _intelScore: { total: 50, breakdown: { safety: { bundler_pct: 7.5 } } } }] });
  // agent.js sends every tool result through it; token.js still reads the figure for the records.
  assert.match(src("agent.js"), /content: jsonForModel\(next \? \{ \.\.\.shown, \.\.\.next \} : shown\)/);
  assert.match(src("tools/token.js"), /bot_holders_pct: t\.audit\.botHoldersPercentage/);
});

test("stored lessons and decisions that argue from the share are not shown; the store is not touched", async () => {
  for (const t of ["AVOID: bots > 38%", "bot holders 46.2% > 45% (degen lane)", "[SELF-TUNED] Changed degenMaxBotHoldersPct=45 — x", "bots=33.1%", "33 % bots", "bots above 38% are bad", "high bot-holder share"]) assert.ok(mentionsBotShare(t), t);
  for (const t of ["the bot closed 3% up", "bot deploys lost 12 %", "closed by the bot at 5% profit", "top10 concentration 61%", "bundlers 12%", "Never average down on bot positions; cap at -8% bot stop", "PREFER: hold winners, +5% bot deploys vs -3% operator", "win rate is 80% bot, 60% manual", "Telegram bot rate limit hit; deploy skipped", "Bot share of TVL capped", null, 5]) assert.ok(!mentionsBotShare(t), String(t));

  L.addLesson("[SELF-TUNED] Changed degenMaxBotHoldersPct=45 — operator", ["self_tune"]);
  L.addLesson("AVOID pools with bots > 38%", [], { pinned: true });
  L.addLesson("Prefer deep pools", []);
  const prompt = L.getLessonsForPrompt({ agentType: "GENERAL" });
  assert.match(prompt, /Prefer deep pools/);
  assert.doesNotMatch(prompt, SHARE);
  assert.equal(L.listLessons({ full: true }).lessons.length, 3);
  assert.deepEqual((await executeTool("list_lessons", {})).lessons.map((l) => l.rule), ["Prefer deep pools"]);

  D.appendDecision({ type: "no_deploy", actor: "SCREENER", summary: "No candidate", reason: "Volume is fading. Audit shows bots 41% of holders. Fees are low.", rejected: ["A-SOL: bot holders 46% > 45%", "B-SOL: blocked launchpad (x)"] });
  assert.doesNotMatch(D.getDecisionSummary(6), SHARE);
  assert.match(D.getDecisionSummary(6), /reason: Volume is fading\. Fees are low\. \| rejected: B-SOL/);
  const [seen] = (await executeTool("get_recent_decisions", {})).decisions;
  assert.deepEqual(seen.rejected, ["B-SOL: blocked launchpad (x)"]);
  assert.equal(D.getRecentDecisions(1)[0].rejected.length, 2);
});

test("the intel score is the same whatever the share", () => {
  const base = { audit: { mint_disabled: true, freeze_disabled: true, top_holders_pct: 25 }, volume_window: 1000, tvl: 5000 };
  const want = computeIntelScore(base);
  for (const v of [0, 50, 99.9, null]) {
    assert.deepEqual(computeIntelScore({ ...base, audit: { ...base.audit, bot_holders_pct: v } }), want);
    assert.deepEqual(computeIntelScore({ ...base, gmgn_bot_degen_pct: v }), want);
  }
});

test("both keys: update_config refuses them as unknown; leftovers in user-config.json do nothing", async () => {
  for (const key of Object.keys(LEFTOVER)) {
    const r = await executeTool("update_config", { changes: { [key]: 45 } });
    assert.equal(r.success, false, key);
    assert.ok(JSON.stringify(r).includes(key), "the refusal names the key");
  }
  reloadScreeningThresholds({ ...LEFTOVER });
  for (const section of Object.values(config)) if (section && typeof section === "object") for (const key of Object.keys(LEFTOVER)) assert.ok(!(key in section), key);
  // Startup load, in its own process with its own data dir: silent, and nothing of it in the config.
  const dir = fs.mkdtempSync(path.join(process.env.MERIDIAN_DATA_DIR || fs.realpathSync(process.env.TMPDIR || "/tmp"), "bot-share-"));
  fs.writeFileSync(path.join(dir, "user-config.json"), JSON.stringify({ ...LEFTOVER, minHolders: 777 }));
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", 'const { config } = await import("./config.js"); console.log("CONFIG" + JSON.stringify(config));'], { cwd: ROOT, env: { ...process.env, MERIDIAN_DATA_DIR: dir }, encoding: "utf8" });
  assert.match(out, /"minHolders":777/);
  assert.doesNotMatch(out, /BotHolders/i);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("recording stays: the signal snapshot and the paper capture; no learning code reads the field", () => {
  const idx = src("index.js");
  const stage = idx.slice(idx.indexOf("function stageCandidateSignals("), idx.indexOf("export function getLoneCandidateSkipReason("));
  assert.match(stage, /bot_holders_pct:\s+ti\?\.audit\?\.bot_holders_pct \?\? null,/);
  assert.match(src("fresh-lane-paper.js"), /bot_holders_pct: num\(match\.audit\.bot_holders_pct\)/);
  for (const f of ["signal-weights.js", "lessons.js", "pool-memory.js", "lesson-owner.js", "hivemind.js", "tools/screening.js", "tools/executor.js", "rug-signals.js"]) assert.doesNotMatch(src(f), /bot_holders_pct|bot_degen/, f);
});

test("source guard: the removed names are gone from every runtime file; the field is read only where it is recorded", () => {
  const files = execFileSync("find", [".", "-name", "node_modules", "-prune", "-o", "-name", ".*", "-not", "-name", ".", "-prune", "-o", "-type", "f", "(", "-name", "*.js", "-o", "-name", "*.mjs", "-o", "-name", "user-config.example.json", ")", "-print"], { cwd: ROOT, encoding: "utf8" })
    .split("\n").filter(Boolean).map((f) => f.slice(2)).filter((f) => !/^(test|docs|logs|scripts)\//.test(f));
  assert.ok(files.length > 100 && files.includes("index.js") && files.includes("setup.js"));
  const GONE = /axBotHoldersPct|botHolderExcess|botHolderLimitFor|degenBotHolderLimit|readDegenBotHolders|bots_pct/;
  const FIELD = /bot_holders_pct|gmgn_bot_degen_pct/;
  const readers = [];
  for (const f of files) {
    const text = src(f);
    assert.doesNotMatch(text, GONE, f);
    if (FIELD.test(text)) readers.push(f);
  }
  assert.deepEqual(readers.sort(), ["bot-share.js", "fresh-lane-paper.js", "fresh-lane.js", "index.js", "tools/token.js"]);
  assert.equal(src("index.js").match(/bot_holders_pct/g).length, 2, "index.js: the one snapshot line");
});
