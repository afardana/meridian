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

const never = () => new Promise(() => {});
const held = () => { let done; const p = new Promise((r) => { done = r; }); return { p, done }; };

test("guard: free again after a result or a throw, other positions untouched, a second close refused", async () => {
  const g = createPositionOpGuard();
  const a = held();
  const first = g.run("P", "close", () => a.p, () => assert.fail("first refused"));
  assert.equal(g.kindFor("P"), "close");
  assert.equal(await g.run("P", "close", () => assert.fail("overlap ran"), (m, k) => `${k}|${m}`), "close|A close for P… is already in progress");
  assert.equal(await g.run("P", "claim", () => assert.fail("overlap ran"), (m, k) => `${k}|${m}`), "close|A close of P… is in progress; fee claim refused, nothing was sent");
  assert.equal(await g.run("Q", "close", async () => "ran", () => "refused"), "ran");
  a.done("ok");
  assert.equal(await first, "ok");
  assert.equal(g.kindFor("P"), null);
  for (const kind of ["claim", "close"]) {
    await assert.rejects(g.run("P", kind, async () => { throw new Error("x"); }, () => {}), /x/);
    assert.equal(g.kindFor("P"), null);
  }
});

test("guard: a close waits for the holder at most 20 s and then runs beside it; nothing else starts meanwhile", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
  for (const kind of ["claim", "straddle", "rebalance"]) {
    // released after 3 s: the close starts then
    const lines = [], g = createPositionOpGuard({ log: (x) => lines.push(x) });
    const h = held();
    const holder = g.run("P", kind, () => h.p, () => assert.fail());
    let ran = 0;
    const close = g.run("P", "close", async () => { ran++; return "closed"; }, () => assert.fail("a close is never refused for another kind"));
    await flush(); t.mock.timers.tick(3_000); await flush();
    assert.equal(ran, 0);
    assert.equal(g.kindFor("P"), "close", "a waiting close counts as in flight");
    assert.equal(await g.run("P", "close", () => assert.fail(), () => "refused"), "refused");
    assert.equal(await g.run("P", "straddle", () => assert.fail(), () => "refused"), "refused");
    h.done("held"); await flush();
    assert.equal(ran, 1);
    assert.equal(await close, "closed"); assert.equal(await holder, "held");
    assert.equal(g.kindFor("P"), null);

    // a holder that never ends: the close runs at the bound, and again next time
    void g.run("P", kind, never, () => assert.fail());
    const beside = g.run("P", "close", async () => { ran++; return "closed"; }, () => assert.fail());
    await flush(); t.mock.timers.tick(19_999); await flush();
    assert.equal(ran, 1);
    t.mock.timers.tick(1); await flush();
    assert.equal(await beside, "closed");
    assert.ok(lines.some((l) => /^\[POSITION_OP\] close proceeds beside a (fee claim|straddle|rebalance) running for 20 s/.test(l)), lines.join("\n"));
    assert.equal(g.kindFor("P"), kind, "the holder keeps its own slot");
    t.mock.timers.tick(100_000); await flush();
    assert.equal(lines.filter((l) => /has been running for 120 s/.test(l)).length, 1);
  }
});

test("guard: a straddle waits for a claim at most 10 s; a close that came meanwhile goes first", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
  const g = createPositionOpGuard();
  const h = held();
  void g.run("P", "claim", () => h.p, () => assert.fail());
  assert.equal(await g.run("P", "claim", () => assert.fail(), (_m, k) => k), "claim");
  const s = g.run("P", "straddle", async () => "straddled", () => "refused");
  await flush(); h.done(); await flush();
  assert.equal(await s, "straddled");

  void g.run("P", "claim", never, () => assert.fail());
  const late = g.run("P", "rebalance", () => assert.fail(), (_m, k) => k);
  await flush(); t.mock.timers.tick(10_000); await flush();
  assert.equal(await late, "claim");

  const k = held();
  void g.run("R", "claim", () => k.p, () => assert.fail());
  const order = [];
  const waiting = g.run("R", "straddle", async () => order.push("straddle"), (_m, kind) => order.push(`refused:${kind}`));
  const close = g.run("R", "close", async () => order.push("close"), () => assert.fail());
  await flush(); k.done(); await flush();
  await Promise.all([waiting, close]);
  assert.deepEqual(order.sort(), ["close", "refused:close"]);
  assert.equal(g.kindFor("R"), null);
});

const ops = {
  close: () => dlmm.closePosition({ position_address: A, reason: "test" }),
  claim: () => dlmm.claimFees({ position_address: A }),
  rebalance: () => dlmm.rebalancePosition({ position_address: A, reason: "test" }),
  straddle: () => dlmm.rebalancePosition({ position_address: A, straddle: true, reason: "test" }),
  straddle_reopen: () => dlmm.rebalancePosition({ position_address: A, straddle: true, in_place: false, reason: "test" }),
};

test("real operations: nothing overlaps; a close beside another kind waits and gives its own result, the rest is refused", async () => {
  for (const [first, runFirst] of Object.entries(ops)) {
    const alone = await runFirst();
    for (const [second, runSecond] of Object.entries(ops)) {
      const secondAlone = await runSecond();
      const p = runFirst(); // in flight until its first awaited step fails (no wallet)
      const kind = dlmm.positionOperationInFlight(A);
      assert.equal(kind, first === "straddle_reopen" ? "rebalance" : first);
      assert.equal(dlmm.isPositionCloseInFlight(A), first === "close");
      const got = await runSecond();
      if (second === "close" ? first !== "close" : first === "claim" && second !== "claim") assert.deepEqual(got, secondAlone, `${second} waited for the ${first}`);
      else {
        assert.equal(got.success, false);
        assert.match(got.error, first === "close" && second === "close" ? /^A close for 9xQeWvG8… is already in progress$/ : /is in progress; .* refused, nothing was sent$/);
        if (second.startsWith("straddle")) {
          assert.ok(got.in_place && got.position_intact);
          assert.equal(straddleFailureNextStep(got), "keep", "a refused straddle is not turned into a close");
        }
      }
      assert.deepEqual(await p, alone, `${first} is the same with a ${second} beside it`);
      assert.equal(dlmm.positionOperationInFlight(A), null);
    }
  }
});

test("the in-place straddle inside rebalancePosition uses the slot its caller took", () => {
  const src = read("tools/dlmm.js");
  assert.match(src, /return straddlePositionInPlaceUnchecked\(\{ position_address, target_strategy/);
  assert.doesNotMatch(src, /_closesInFlight/);
});

test("the guard reports a position's last re-range: running, ended, after a throw, beside a close; never a claim", async () => {
  let t = 1_000;
  const g = createPositionOpGuard({ now: () => t });
  assert.equal(g.reRange("P"), null);
  await g.run("P", "claim", async () => {}, () => assert.fail());
  assert.equal(g.reRange("P"), null);
  const h = held();
  const straddle = g.run("P", "straddle", () => h.p, () => assert.fail());
  assert.deepEqual(g.reRange("P"), { kind: "straddle", since: 1_000, endedAt: null });
  const close = g.run("P", "close", async () => "closed", () => assert.fail());
  assert.equal(g.kindFor("P"), "close");
  assert.equal(g.reRange("P").endedAt, null, "still running beside the waiting close");
  t = 5_000; h.done();
  await straddle; await close;
  assert.equal(g.reRange("P").endedAt, 5_000);
  await assert.rejects(g.run("P", "rebalance", async () => { t = 6_000; throw new Error("x"); }, () => {}), /x/);
  assert.deepEqual(g.reRange("P"), { kind: "rebalance", since: 5_000, endedAt: 6_000 });
  t += 11 * 60_000;
  await g.run("Q", "straddle", async () => {}, () => assert.fail());
  assert.equal(g.reRange("P"), null, "forgotten after a while");
  assert.equal(dlmm.positionReRange("nothing"), null);
});
