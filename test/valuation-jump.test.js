process.env.OPENAI_API_KEY = "mock-key";
process.env.OPENROUTER_API_KEY = "mock-key";
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";
delete process.env.TELEGRAM_BOT_TOKEN; // nothing is ever sent from a test

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const { classifyPnlJump } = await import("../valuation-jump.js");

test("valuation step plausibility (original cases)", () => {
  // 2026-10-04 glitches: PnL rose while the price fell fast.
  assert.equal(classifyPnlJump({ lastPnl: 0.28, lastBin: -377, pnl: 4.91, bin: -395 }), "up");   // knightcat-SOL
  assert.equal(classifyPnlJump({ lastPnl: 4.32, lastBin: -443, pnl: 8.30, bin: -459 }), "up");   // SPLICE-SOL
  // The readings that followed stay suspect against the same trusted reference.
  assert.equal(classifyPnlJump({ lastPnl: 0.28, lastBin: -377, pnl: 5.40, bin: -396 }), "up");
  // The real value arriving is a plain (trusted) drop, not a suspect one.
  assert.equal(classifyPnlJump({ lastPnl: 0.28, lastBin: -377, pnl: -5.77, bin: -396 }), null);

  // Ordinary moves are untouched.
  assert.equal(classifyPnlJump({ lastPnl: 1.0, lastBin: -400, pnl: 3.5, bin: -396 }), null);     // rise with price rising
  assert.equal(classifyPnlJump({ lastPnl: 1.0, lastBin: -400, pnl: 2.5, bin: -401 }), null);     // +1.5 pp, 1 bin down (fees)
  assert.equal(classifyPnlJump({ lastPnl: 1.0, lastBin: -400, pnl: 3.2, bin: -402 }), null);     // 2 bins only
  assert.equal(classifyPnlJump({ lastPnl: 1.0, lastBin: -400, pnl: 2.9, bin: -404 }), null);     // +1.9 pp < 2
  assert.equal(classifyPnlJump({ lastPnl: -3, lastBin: -400, pnl: -9, bin: -410 }), null);       // normal loss on a fall
  // Existing rules keep working.
  assert.equal(classifyPnlJump({ lastPnl: 2, lastBin: -400, pnl: 20, bin: -398 }), "up");        // > 15 pp
  assert.equal(classifyPnlJump({ lastPnl: 2, lastBin: -400, pnl: -40, bin: -400 }), "down");     // drop, price not falling
  assert.equal(classifyPnlJump({ lastPnl: 2, lastBin: -400, pnl: -40, bin: -460 }), null);       // a real crash
  assert.equal(classifyPnlJump({ lastPnl: 2, lastBin: -400, pnl: -40, bin: -460, binStep: 100 }), null); // 60 bins explain ≈ 46 pp
  // Missing data never flags.
  assert.equal(classifyPnlJump({ lastPnl: null, lastBin: -400, pnl: 5, bin: -410 }), null);
  assert.equal(classifyPnlJump({ lastPnl: 0.3, lastBin: null, pnl: 5, bin: -410 }), null);
  assert.equal(classifyPnlJump({ lastPnl: 2, lastBin: null, pnl: -40, bin: -410, binStep: 100 }), null);
  // Switchable.
  assert.equal(classifyPnlJump({ lastPnl: 0.28, lastBin: -377, pnl: 4.91, bin: -395, riseOnFallPp: 0 }), null);
});

// ── 2026-12-10: a drop the bin fall cannot explain is suspect (TWO-SOL BjQhMMwv) ──

// The function as it was before the fix, verbatim.
function oldClassify({ lastPnl, lastBin, pnl, bin, capPp = 15, riseOnFallPp = 2, riseOnFallBins = 3 } = {}) {
  const a = Number(lastPnl), b = Number(pnl);
  if (lastPnl == null || pnl == null || !Number.isFinite(a) || !Number.isFinite(b)) return null;
  const jump = b - a;
  const binsOk = lastBin != null && bin != null && Number.isFinite(Number(lastBin)) && Number.isFinite(Number(bin));
  const fell = binsOk ? Number(lastBin) - Number(bin) : 0;
  const cap = Number(capPp);
  if (cap > 0 && jump > cap) return "up";
  if (Number(riseOnFallPp) > 0 && jump >= Number(riseOnFallPp) && fell >= Number(riseOnFallBins)) return "up";
  if (cap > 0 && jump < -cap && binsOk && fell <= 0) return "down";
  return null;
}
// Independent copy of the explained-drop bound (not the shared helper).
const explainedPp = (lastPnl, fell, bs) => (fell > 0 ? Math.max(0, 100 + lastPnl) * (1 - Math.pow(1 + bs / 1e4, -fell)) : 0);

test("TWO-SOL 2026-12-09 22:43: −38 % at a 2-bin fall stays suspect; −3.50 % is accepted back", () => {
  const trusted = { lastPnl: -2.75, lastBin: -578 };
  // 22:43:33 — bin unchanged: suspect under both rules
  assert.equal(classifyPnlJump({ ...trusted, pnl: -37.97, bin: -578, binStep: 100 }), "down");
  // 22:43:48 — bin fell 2 (explains ≈ 1.9 pp): suspect now; the old rule trusted it
  assert.equal(oldClassify({ ...trusted, pnl: -38.04, bin: -580 }), null);
  assert.equal(classifyPnlJump({ ...trusted, pnl: -38.04, bin: -580, binStep: 100 }), "down");
  // 22:44:03 — back near the trusted reading: not a jump
  assert.equal(classifyPnlJump({ ...trusted, pnl: -3.50, bin: -580, binStep: 100 }), null);
  // bin step unknown → old behaviour
  assert.equal(classifyPnlJump({ ...trusted, pnl: -38.04, bin: -580 }), null);
  assert.equal(classifyPnlJump({ ...trusted, pnl: -38.04, bin: -580, binStep: null }), null);
  assert.equal(classifyPnlJump({ ...trusted, pnl: -38.04, bin: -580, binStep: 0 }), null);
  assert.equal(classifyPnlJump({ ...trusted, pnl: -38.04, bin: -580, binStep: "garbage" }), null);
});

test("a genuine fast dump stays trusted (−20 pp over 25 bins at bin step 100)", () => {
  assert.ok(explainedPp(0, 25, 100) > 21); // ≈ 22 pp
  assert.equal(classifyPnlJump({ lastPnl: 0, lastBin: -400, pnl: -20, bin: -425, binStep: 100 }), null);
  // a 30 pp dump over 10 bins (explains ≈ 9.5) is beyond explained + 15
  assert.equal(classifyPnlJump({ lastPnl: 0, lastBin: -400, pnl: -30, bin: -410, binStep: 100 }), "down");
  // and within explained + 15 it is trusted
  assert.equal(classifyPnlJump({ lastPnl: 0, lastBin: -400, pnl: -24, bin: -410, binStep: 100 }), null);
});

test("seeded property: new vs old classifier", () => {
  let s = 20261210;
  const rnd = () => ((s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
  let newDowns = 0;
  for (let i = 0; i < 200_000; i++) {
    const lastPnl = -95 + rnd() * 200;
    const pnl = lastPnl + (rnd() - 0.5) * 140;
    const lastBin = Math.round(-800 + rnd() * 400);
    const bin = rnd() < 0.05 ? null : lastBin + Math.round((rnd() - 0.6) * 60);
    const binStep = pick([null, undefined, 0, -5, NaN, 1, 5, 20, 25, 50, 80, 100, 125, 150, 250]);
    const capPp = pick([15, 15, 15, 5, 25, 0]);
    const args = { lastPnl, lastBin, pnl, bin, capPp, binStep };
    const o = oldClassify(args), n = classifyPnlJump(args);
    const binsOk = bin != null;
    const fell = binsOk ? lastBin - bin : 0;
    const bsOk = Number.isFinite(Number(binStep)) && Number(binStep) > 0 && binStep != null;
    if (!binsOk || fell <= 0 || !bsOk) { assert.equal(n, o, JSON.stringify(args)); continue; }
    if (o === "down") assert.equal(n, "down", JSON.stringify(args));
    if (o === "up") assert.equal(n, "up", JSON.stringify(args));
    if (n === "up") assert.equal(o, "up", JSON.stringify(args));
    if (n === "down" && o !== "down") {
      newDowns++;
      assert.equal(o, null, JSON.stringify(args));
      assert.ok(lastPnl - pnl > explainedPp(lastPnl, fell, Number(binStep)) + capPp, JSON.stringify(args));
    }
    if (n === null && o === null && capPp > 0 && lastPnl - pnl > explainedPp(lastPnl, fell, Number(binStep)) + capPp + 1e-9) {
      assert.fail(`should be down: ${JSON.stringify(args)}`);
    }
  }
  assert.ok(newDowns > 1000, `property exercised the new branch (${newDowns})`);
});

test("through the real assessValuation: the TWO-SOL ticks", async () => {
  const I = await import("../index.js");
  const t0 = Date.parse("2026-12-09T15:43:28Z");
  const run = (addr, binStep) => {
    const row = (pnl, bin) => ({ position: addr, pair: "TWO-SOL", pnl_pct: pnl, active_bin: bin, total_value_usd: 500 + pnl, ...(binStep != null ? { bin_step: binStep } : {}) });
    return [
      I._assessValuationForTest(row(-2.75, -578), t0),
      I._assessValuationForTest(row(-37.97, -578), t0 + 5_000),
      I._assessValuationForTest(row(-38.04, -580), t0 + 20_000),
      I._assessValuationForTest(row(-3.50, -580), t0 + 35_000),
    ].map((v) => v.suspect);
  };
  assert.deepEqual(run("TWOtestBinStepKnown", 100), [false, true, true, false]);
  // without a bin step on the row (and no tracked row): the old (live) behaviour — the 2-bin fall
  // is trusted and the real −3.50 % then reads as a suspect "up" jump
  assert.deepEqual(run("TWOtestBinStepUnknown", null), [false, true, false, true]);
  // a genuine fast dump at bin step 100 stays trusted
  const dump = (pnl, bin, t) => I._assessValuationForTest({ position: "DUMPtest", pair: "X-SOL", pnl_pct: pnl, active_bin: bin, total_value_usd: 1, bin_step: 100 }, t);
  assert.equal(dump(0, -400, t0).suspect, false);
  assert.equal(dump(-20, -425, t0 + 25_000).suspect, false);
});

test("real assessValuation: the drop back from a persistence-accepted fake high keeps the old test", async () => {
  // Operator top-up read as profit (Fortnite2-SOL 3gXtmFW3 11-29 pattern): 0 % → 82.65 % at an
  // unchanged bin, accepted after 60 s; the real ~1.5 % then arrives with the bin one lower. The old
  // rule trusts it (bin fell); the proportional rule would hold it suspect 30 min — the exception keeps
  // the old behaviour while the reference is that jump level, and drops the level once it reverted.
  const I = await import("../index.js");
  const t0 = Date.parse("2026-11-29T01:30:00Z");
  const row = (pnl, bin) => ({ position: "JUMPLEVELtest", pair: "F2-SOL", pnl_pct: pnl, active_bin: bin, total_value_usd: 100 + pnl, bin_step: 100 });
  assert.equal(I._assessValuationForTest(row(0, -534), t0).suspect, false);
  assert.equal(I._assessValuationForTest(row(82.65, -534), t0 + 5_000).suspect, true);   // up jump
  assert.equal(I._assessValuationForTest(row(82.70, -534), t0 + 70_000).suspect, false); // persisted → accepted level
  assert.equal(I._assessValuationForTest(row(1.49, -535), t0 + 80_000).suspect, false);  // drop back, bin fell 1: trusted (old test)
  assert.equal(I._assessValuationForTest(row(-35, -536), t0 + 90_000).suspect, true);    // level gone: a phantom drop is caught again
  assert.equal(I._assessValuationForTest(row(1.2, -536), t0 + 100_000).suspect, false);  // reverts
  // a drop back with the bin unchanged is still "down" (fell ≤ 0 is never changed)
  const r2 = (pnl, bin) => ({ ...row(pnl, bin), position: "JUMPLEVELtest2" });
  I._assessValuationForTest(r2(0, -534), t0);
  I._assessValuationForTest(r2(82.65, -534), t0 + 5_000);
  I._assessValuationForTest(r2(82.70, -534), t0 + 70_000);
  assert.equal(I._assessValuationForTest(r2(1.49, -534), t0 + 80_000).suspect, true);
});

test("index.js passes the bin step (row, else tracked) into the classifier", () => {
  const idx = fs.readFileSync(new URL("../index.js", import.meta.url), "utf8");
  assert.match(idx, /dir = classifyPnlJump\(\{/);
  assert.match(idx, /binStep: jumpLevelActive\(_pnlJumpLevel\.get\(p\.position\), now\) \? null : resolveBinStep\(p\.bin_step, trackedForRef\?\.bin_step\),/);
});
