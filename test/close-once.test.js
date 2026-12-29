// A closed position is closed and recorded once (tools/dlmm.js closePositionUnchecked), in every mode of
// exitRulesAlwaysOn, through the real executor and closePosition on an in-memory account (wide-close-harness.js).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as D from "./position-step-diff.js";

const MODE = process.env.CLOSE_ONCE_MODE, OUT = process.env.CLOSE_ONCE_OUT;
const BASE_COMMIT = "6145ed1"; // the last commit without the guard
const child = (file, env) => execFileSync(process.execPath, [...(env.CLOSE_ONCE_OUT ? [] : ["--test"]), file], { env: { ...process.env, NODE_TEST_CONTEXT: undefined, ...env }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const self = fileURLToPath(import.meta.url);

if (OUT) await normalCloses();
else if (!MODE) {
  after(D.cleanup);
  for (const mode of ["off", "shadow", "enforce"]) test(`exitRulesAlwaysOn=${mode}`, () => { try { child(self, { CLOSE_ONCE_MODE: mode }); } catch (e) { assert.fail(e.stdout?.slice(-3000) || e.message); } });
  test("ordinary closes are those of the commit before: results, sends, swaps, rows and records", (t) => {
    if (!D.hasCommit(BASE_COMMIT)) { t.skip(`commit ${BASE_COMMIT} is not in this checkout`); return; }
    const base = D.treeAt(BASE_COMMIT);
    fs.copyFileSync(self, path.join(base, "test/close-once.test.js"));
    fs.copyFileSync(path.join(D.WT, "test/position-step-diff.js"), path.join(base, "test/position-step-diff.js"));
    const run = (root) => { const out = path.join(base, `out-${root === base ? "a" : "b"}.json`); child(path.join(root, "test/close-once.test.js"), { CLOSE_ONCE_OUT: out }); return JSON.parse(fs.readFileSync(out, "utf8")); };
    const [x, y] = [run(base), run(D.WT)];
    assert.equal(x.length, 6);
    assert.deepEqual(y, x);
  });
} else {
  const bot = await load();
  const recs = (p) => bot.lessons.getAllPerformance().filter((r) => r.position === p);
  const { createPosition } = await import("./wide-close-harness.js");
  after(() => setTimeout(() => process.exit(process.exitCode ?? 0), 50).unref());

  test("a second close sends nothing and writes no second record; tokens left in the wallet are still sold", async () => {
    const sim = createPosition(bot, { lower: 0, upper: 60 });
    const first = await bot.executor.executeTool("close_position", { position_address: sim.position, reason: "Stop loss: PnL -16%", urgent: true });
    assert.equal(first.success, true);
    assert.equal(recs(sim.position).length, 1);
    const rec = structuredClone(recs(sim.position)[0]), sent = sim.sent.length, swaps = sim.swaps.length, notices = sim.notices.length;
    const late = await bot.executor.executeTool("close_position", { position_address: sim.position, reason: "yield is dead" }, { modelCall: {} });
    assert.equal(late.success, false);
    assert.equal(late.already_closed, true);
    assert.deepEqual([recs(sim.position).length, sim.sent.length, sim.swaps.length], [1, sent, swaps]);
    assert.match(bot.S.getTrackedPosition(sim.position).close_reason, /Stop loss/);
    sim.base = 7; // a straddle that stopped after its purchase
    const left = await bot.executor.executeTool("close_position", { position_address: sim.position, reason: "harvest (straddle stopped)" });
    assert.equal(left.leftover_sold, true);
    assert.deepEqual([sim.base, sim.swaps.length], [0, swaps + 1]);
    assert.equal(sim.notices.length, notices + 1, "the operator is told of the sale, once");
    assert.deepEqual([sim.notices.at(-1).amountIn, sim.notices.at(-1).outputSymbol, sim.notices.at(-1).tx], [7, "SOL", "swap"]);
    assert.deepEqual(recs(sim.position), [rec], "the record is untouched by the leftover's sale");
  });

  test("closed without a record: the close still writes it, once", async () => {
    const sim = createPosition(bot, { lower: 0, upper: 60 });
    bot.S.recordClose(sim.position, "seen closed");
    await bot.executor.executeTool("close_position", { position_address: sim.position, reason: "x" });
    await bot.executor.executeTool("close_position", { position_address: sim.position, reason: "y" });
    assert.equal(recs(sim.position).length, 1);
  });

  test("a row reopened after a false close is a new lifetime with its own record", async () => {
    const sim = createPosition(bot, { lower: 0, upper: 60 });
    await bot.executor.executeTool("close_position", { position_address: sim.position, reason: "one" });
    await new Promise((r) => setTimeout(r, 5));
    assert.ok(bot.S.adoptOrphanPosition({ position: sim.position, pool: bot.S.getTrackedPosition(sim.position).pool, pair: "WR-SOL" }));
    sim.closed = false; sim.bins = new Set([1, 2, 3]);
    const again = await bot.executor.executeTool("close_position", { position_address: sim.position, reason: "two" });
    assert.equal(again.success, true);
    assert.equal(recs(sim.position).length, 2);
    assert.equal((await bot.executor.executeTool("close_position", { position_address: sim.position, reason: "three" })).already_closed, true);
  });

  if (MODE === "enforce") test("two closes at once and a claim after the close: one record, nothing more is sent", async () => {
    const sim = createPosition(bot, { lower: 0, upper: 60 });
    const [a, b] = await Promise.all(["rule", "chat"].map((reason) => bot.executor.executeTool("close_position", { position_address: sim.position, reason })));
    assert.deepEqual([a.success, b.success], [true, false]);
    const sent = sim.sent.length;
    const claim = await bot.executor.executeTool("claim_fees", { position_address: sim.position });
    assert.match(claim.error, /closed while this waited/);
    assert.deepEqual([recs(sim.position).length, sim.sent.length], [1, sent]);
  });
}

async function load() {
  const { loadBot } = await import("./wide-close-harness.js");
  return loadBot({ ...(MODE && MODE !== "off" ? { exitRulesAlwaysOn: MODE } : {}), solMode: true, stopLossPct: -15, dustSweepEnabled: false });
}
async function normalCloses() {
  const bot = await load();
  const { createPosition } = await import("./wide-close-harness.js");
  const res = [];
  const clean = (v, pos) => JSON.parse(JSON.stringify(v ?? null, (k, x) => (/(_at|_ms|^ts|^time|created|minutes|duration|date)$/.test(k) || /_at$/.test(k) ? undefined : typeof x === "string" ? x.replaceAll(pos, "POS").replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "T") : x)));
  for (const [o, args] of [
    [{ lower: 0, upper: 60 }, { reason: "Stop loss: PnL -16%", urgent: true }], [{ lower: 0, upper: 60 }, { reason: "low yield" }], [{ lower: 0, upper: 60 }, { reason: "keep", skip_swap: true }],
    [{ lower: 0, upper: 199 }, { reason: "Trailing TP" }], [{ lower: 0, upper: 60, send: [new Error("boom")] }, { reason: "Trailing TP" }], [{ lower: 0, upper: 199, send: ["ok", new Error("boom")] }, { reason: "Stop loss" }],
  ]) {
    const sim = createPosition(bot, o);
    const result = await bot.executor.executeTool("close_position", { position_address: sim.position, ...args });
    res.push(clean({ result, sent: sim.sent, swaps: sim.swaps, row: bot.S.getTrackedPosition(sim.position), records: bot.lessons.getAllPerformance().filter((r) => r.position === sim.position) }, sim.position));
  }
  fs.writeFileSync(OUT, JSON.stringify(res));
  process.exit(0);
}
