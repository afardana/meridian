// exitRulesAlwaysOn absent, unknown or shadow = the bot before it. Whole-tree differential on random books
// (test/position-step-driver.js: the real loops of index.js, rules, actions and state, with a restart in the
// middle) against the commit before it, and the transaction path of the real executor.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import * as D from "./position-step-diff.js";

const BASE_COMMIT = "6145ed1"; // the last commit without exitRulesAlwaysOn
const BOOKS = Number(process.env.POSITION_STEP_BOOKS || 18);
after(D.cleanup);

const withoutShadowLog = (runs) => runs.map((r) => ({ ...r, out: r.out.filter((o) => !(o[0] === "log" && /^exit_rules_shadow/.test(o[1]))) }));

test("absent, unknown and shadow: every log line, tool call, message, row and record is the one of the commit before", async (t) => {
  if (!D.hasCommit(BASE_COMMIT)) { t.skip(`commit ${BASE_COMMIT} is not in this checkout`); return; }
  const base = D.treeAt(BASE_COMMIT);
  const runs = [];
  for (const [i, b] of D.batches(BOOKS, 6).entries()) {
    const mode = [undefined, "shadow", "ENFORCE"][i % 3];
    const [x, y] = await Promise.all([D.runTree(base, b, { userConfig: { exitRulesAlwaysOn: mode } }), D.runTree(D.WT, b, { userConfig: { exitRulesAlwaysOn: mode } })]);
    assert.equal(D.firstDifference(x, mode === "shadow" ? withoutShadowLog(y) : y), null, `${mode}, books ${b.join(",")}`);
    runs.push(...x);
  }
  const c = D.coverage(runs);
  assert.ok(c.records >= 25 && c.held > 200 && c.straddled > 80, JSON.stringify(c));
});

test("the real startCronJobs on a fake clock — its poller, schedules, cycles, chat, dashboard close, /pause: the same events at the same times", async (t) => {
  if (!D.hasCommit(BASE_COMMIT)) { t.skip(`commit ${BASE_COMMIT} is not in this checkout`); return; }
  const base = D.treeAt(BASE_COMMIT);
  const seen = {}, shadow = [];
  const seeds = Array.from({ length: Number(process.env.CRON_JOBS_SEEDS || 12) }, (_, i) => i + 1);
  await Promise.all([0, 1].map(async () => {
    for (let seed = seeds.shift(); seed; seed = seeds.shift()) {
      const mode = [undefined, "shadow", "enforced"][seed % 3];
      const x = await D.runCron(base, seed, {}), y = await D.runCron(D.WT, seed, mode ? { exitRulesAlwaysOn: mode } : {});
      const mine = y.filter((e) => e[1] === "log" && /^(exit_rules_shadow|wallet_ops)$/.test(e[2]));
      if (mode === "shadow") shadow.push(...mine); else assert.equal(mine.length, 0);
      const z = y.filter((e) => !mine.includes(e));
      for (let i = 0; i < Math.max(x.length, z.length); i++) assert.equal(JSON.stringify(z[i]), JSON.stringify(x[i]), `seed ${seed} (${mode}), event ${i}`);
      for (const e of x) { const k = e[1] === "tool" ? e[2] : e[1]; seen[k] = (seen[k] || 0) + 1; }
    }
  }));
  assert.ok(seen.read > 1500 && seen.close_position >= 20 && seen.claim_fees >= 5 && seen.model >= 20 && seen.pause >= 1, JSON.stringify(seen));
  // Shadow saw real pauses, none longer than the run, none across an idle book or a /pause.
  const s = shadow.map((e) => Number(/after (\d+) s without a reading/.exec(e[3])?.[1] ?? 0));
  assert.ok(shadow.length > 0 && Math.max(...s) < 200, JSON.stringify(shadow.map((e) => e[3])));
});

test("off: a transaction tool runs exactly as before, nothing is counted, waited for or paced", async () => {
  const { walletOps, paceSend } = await import("../wallet-ops.js");
  const { executeTool } = await import("../tools/executor.js");
  assert.equal(walletOps.mode(), "off");
  const r = await executeTool("close_position", { position_address: "NoSuchPosition" });
  assert.notEqual(r?.success, true);
  assert.equal(walletOps.stats().runs, 0);
  assert.equal(await paceSend(), 0);
});

test("shadow: an idle book and stopped jobs end a pause; every cause of an unjudged tick is counted", () => {
  const src = fs.readFileSync(new URL("../index.js", import.meta.url), "utf8");
  assert.match(src, /_pollGap\.noteIdle = \(\.\.\.a\) => \{ _exitRulesShadow\.reset\(\); return noteIdle\(\.\.\.a\); \};/);
  assert.match(src, /_pollGap\.noteRefused = \(cause, \.\.\.a\) => \{ if \(getTrackedPositions\(true\)\.length > 0\) _exitRulesShadow\.refused\(cause\); return noteRefused\(cause, \.\.\.a\); \};/);
  assert.match(src, /\["always-on exit rules", \(\) => \{ _alwaysOn = null; _exitRulesShadow\?\.reset\(\); \}\]/);
  for (const cause of ["read_failed", "stale_snapshot", "slot_regression"]) assert.match(src, new RegExp(`_pollGap\\.noteRefused\\("${cause}"\\)`));
});

test("the key is read at startup only and by nobody a model can reach", () => {
  const read = (f) => fs.readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
  assert.doesNotMatch(read("tools/executor.js").match(/const CONFIG_MAP = \{[\s\S]*?\n {2,}\};/)?.[0] ?? assert.fail("CONFIG_MAP not found"), /exitRulesAlwaysOn/);
  assert.doesNotMatch(read("tools/definitions.js"), /exitRulesAlwaysOn/);
  const cfg = read("config.js");
  assert.equal(cfg.match(/exitRulesAlwaysOn:/g).length, 1, "the defaults only");
  assert.doesNotMatch(cfg.slice(cfg.indexOf("export function reloadScreeningThresholds")), /exitRulesAlwaysOn/);
});
