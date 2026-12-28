// The per-position steps of the PnL poller and the management cycle moved from index.js into
// position-step.js (2026-12-28, a pure move). Whole-tree differential: the same random books through the
// inline loops of the commit before the move and through this tree, each in its own process, with a
// restart in the middle. Every log line, tool call, Telegram text, tracked row and perf record is compared.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import * as D from "./position-step-diff.js";

const BASE_COMMIT = "4cd49f5e47"; // the last commit with the inline loops
// 42 books of up to 9 positions each (≈ 300 position lives); POSITION_STEP_BOOKS=240 for a long run.
const BOOKS = Number(process.env.POSITION_STEP_BOOKS || 42);
after(D.cleanup);

test("extracted steps with the position agent off (never set, or set to off) = the inline loops, over random books", async (t) => {
  if (!D.hasCommit(BASE_COMMIT)) { t.skip(`commit ${BASE_COMMIT} is not in this checkout`); return; }
  const base = D.treeAt(BASE_COMMIT);
  const queue = D.batches(BOOKS, 6);
  const runs = [];
  await Promise.all(Array.from({ length: 2 }, async () => {
    for (let b = queue.shift(); b; b = queue.shift()) {
      const [x, y] = await Promise.all([D.runTree(base, b), D.runTree(D.WT, b, { agent: b[0] % 4 === 3 ? "off" : null })]);
      assert.equal(D.firstDifference(x, y), null, `books ${b.join(",")}`);
      runs.push(...x);
    }
  }));
  const c = D.coverage(runs);
  assert.ok(c.records >= 60 && c.held > 500 && c.handsOff > 50 && c.adopted > 500 && c.straddled > 200, JSON.stringify(c));
  for (const family of ["Stop loss", "Trailing TP", "Round-trip complete", "Grace backstop stop", "Young-token stop"]) assert.ok(c.exits[family] > 0, `${family}: ${JSON.stringify(c.exits)}`);
});

test("position agent in shadow, asking and answering all the time: exits, tool calls, rows and records are those of the base", async (t) => {
  if (!D.hasCommit(BASE_COMMIT)) { t.skip(`commit ${BASE_COMMIT} is not in this checkout`); return; }
  const base = D.treeAt(BASE_COMMIT);
  let asked = 0;
  for (const b of D.batches(Math.max(12, Math.round(BOOKS / 4)), 6)) {
    const [x, y] = await Promise.all([D.runTree(base, b), D.runTree(D.WT, b, { agent: "shadow" })]);
    assert.equal(D.firstDifference(D.withoutAgentLog(x), D.withoutAgentLog(y)), null, `books ${b.join(",")}`);
    asked += y.reduce((n, r) => n + r.asked, 0);
  }
  assert.ok(asked > 20, `${asked} questions`);
});
