process.env.DRY_RUN = "false"; // no wallet key in this process: nothing can be signed or sent
process.env.PERSIST_BACKEND = "json";
delete process.env.WALLET_PRIVATE_KEY;

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createPositionOpGuard } from "../position-op-guard.js";
import { straddleFailureNextStep } from "../harvest-straddle.js";

// Plan 20 phase 0: close, claim, rebalance and straddle share one slot per position.
const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const read = (f) => fs.readFileSync(path.join(ROOT, f), "utf8");
const dlmm = await import("../tools/dlmm.js");
const { trackPosition } = await import("../state.js");
const A = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
const B = "4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R";
trackPosition({ position: A, pool: B, pool_name: "AAA-SOL", strategy: "spot", bin_range: { min: 1, max: 10 }, amount_sol: 1 });

test("guard: one at a time per position, free again after a result or a throw, other positions untouched", async () => {
  const g = createPositionOpGuard();
  let done;
  const first = g.run("P", "straddle", () => new Promise((r) => { done = r; }), () => assert.fail("first refused"));
  assert.equal(g.kindFor("P"), "straddle");
  assert.equal(await g.run("P", "close", () => assert.fail("overlap ran"), (m, k) => `${k}|${m}`), "straddle|A straddle of P… is in progress; close refused, nothing was sent");
  assert.equal(await g.run("Q", "close", async () => "ran", () => "refused"), "ran");
  done("ok");
  assert.equal(await first, "ok");
  assert.equal(g.kindFor("P"), null);
  await assert.rejects(g.run("P", "claim", async () => { throw new Error("x"); }, () => {}), /x/);
  assert.equal(g.kindFor("P"), null);
});

const ops = {
  close: () => dlmm.closePosition({ position_address: A, reason: "test" }),
  claim: () => dlmm.claimFees({ position_address: A }),
  rebalance: () => dlmm.rebalancePosition({ position_address: A, reason: "test" }),
  straddle: () => dlmm.rebalancePosition({ position_address: A, straddle: true, reason: "test" }),
  straddle_reopen: () => dlmm.rebalancePosition({ position_address: A, straddle: true, in_place: false, reason: "test" }),
};

test("real operations: every overlapping pair is refused with a clear result, the first is not disturbed", async () => {
  for (const [first, runFirst] of Object.entries(ops)) {
    const alone = await runFirst();
    for (const [second, runSecond] of Object.entries(ops)) {
      const p = runFirst(); // in flight until its first awaited step fails (no wallet)
      const kind = dlmm.positionOperationInFlight(A);
      assert.equal(kind, first === "straddle_reopen" ? "rebalance" : first);
      assert.equal(dlmm.isPositionCloseInFlight(A), first === "close");
      const refused = await runSecond();
      assert.equal(refused.success, false);
      assert.match(refused.error, first === "close" && second === "close" ? /^A close for 9xQeWvG8… is already in progress$/ : /is in progress; .* refused, nothing was sent$/);
      if (!(first === "close" && second === "close")) assert.equal(refused.operation_in_flight, kind);
      if (second.startsWith("straddle")) {
        assert.ok(refused.in_place && refused.position_intact);
        assert.equal(straddleFailureNextStep(refused), "keep", "a refused straddle is not turned into a close");
      }
      assert.deepEqual(await p, alone, `${first} is the same with a refused ${second} beside it`);
      assert.equal(dlmm.positionOperationInFlight(A), null);
    }
  }
});

test("the in-place straddle inside rebalancePosition uses the slot its caller took", () => {
  const src = read("tools/dlmm.js");
  assert.match(src, /return straddlePositionInPlaceUnchecked\(\{ position_address, target_strategy/);
  assert.doesNotMatch(src, /_closesInFlight/);
});

test("tool callbacks read the arguments agentLoop passes (`args`), so pair names reach the live message", () => {
  assert.match(read("agent.js"), /onToolStart\?\.\(\{ name: functionName, args: functionArgs, step \}\)/);
  const idx = read("index.js");
  assert.equal((idx.match(/onTool(Start|Finish): async \(\{ name, args: input/g) || []).length, 6);
  assert.doesNotMatch(idx, /onTool(Start|Finish): async \(\{ name, input/);
});

test("the July TVL table is gone from the screener prompt; the floor and scout wording stay", async () => {
  const { buildSystemPrompt } = await import("../prompt.js");
  const text = buildSystemPrompt("SCREENER", null, null);
  assert.doesNotMatch(text, /280 closes|strongest outcome discriminator|worst band|disaster-rate|STEP at 100k/);
  assert.match(text, /ENTRY TVL: the screening floor \(minTvl\)/);
  assert.match(text, /no pool history exempts a pool from the floor/);
});
