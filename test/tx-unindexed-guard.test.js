// Transaction-not-indexed guard (tx-unindexed.js, 2026-12-21, txUnindexedGuardMode).
// FROGBOY-SOL 3knJJCWH 2026-12-21: an operator Meteora-UI Rebalance paid ≈ ◎0.0986 to the wallet
// (claimed fees + a small net withdrawal); the on-chain value fell at once, Meteora's deposit
// record showed it minutes later, and in between the reading was −6.47 % instead of −3.18 % at
// an unchanged bin, pnl_quality "valid".
process.env.OPENAI_API_KEY = "mock-key";
process.env.OPENROUTER_API_KEY = "mock-key";
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";

import { indexSource } from "./index-source.js"; // index.js with position-step.js put back inline
import { test, describe, after, mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const G = await import("../tx-unindexed.js");
const pnl = await import("../tools/pnl.js");
const state = await import("../state.js");
const { buildPerfRecord } = await import("../perf-record.js");
const { config, reloadScreeningThresholds } = await import("../config.js");
await state.ensureStateInitialized?.();

const realFetch = globalThis.fetch;
after(() => { globalThis.fetch = realFetch; });
const jsonRes = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, statusText: "x", json: async () => body, text: async () => JSON.stringify(body) });

// ── pure helpers ──────────────────────────────────────────────────────────────
describe("helpers", () => {
  test("mode: absent → shadow, unknown → shadow, strict case", () => {
    assert.equal(G.txUnindexedGuardMode({}), "shadow");
    assert.equal(G.txUnindexedGuardMode(undefined), "shadow");
    assert.equal(G.txUnindexedGuardMode({ txUnindexedGuardMode: null }), "shadow");
    for (const m of ["off", "shadow", "enforce"]) assert.equal(G.txUnindexedGuardMode({ txUnindexedGuardMode: m }), m);
    for (const m of ["ENFORCE", "", "on", 1, true, " off"]) assert.equal(G.txUnindexedGuardMode({ txUnindexedGuardMode: m }), "shadow", String(m));
  });

  test("recordTotals / totalsMoved", () => {
    assert.equal(G.recordTotals(null), null);
    assert.equal(G.recordTotals({}), null);
    assert.equal(G.recordTotals({ allTimeDeposits: { total: { sol: "x" } } }), null);
    const a = G.recordTotals({ allTimeDeposits: { total: { sol: 5.9996 } }, allTimeWithdrawals: { total: { sol: 2.998 } }, allTimeFees: { total: { sol: 0.385149 } } });
    assert.deepEqual(a, { deposits: 5.9996, withdrawals: 2.998, fees: 0.385149 });
    assert.deepEqual(G.recordTotals({ allTimeDeposits: { total: { sol: 1 } } }), { deposits: 1, withdrawals: 0, fees: 0 });
    assert.equal(G.totalsMoved(a, { ...a }), false);
    assert.equal(G.totalsMoved(a, { ...a, fees: 0.451108 }), true);
    assert.equal(G.totalsMoved(a, { ...a, deposits: 8.422 }), true);
    assert.equal(G.totalsMoved(a, { ...a, withdrawals: 5.4531 }), true);
    assert.equal(G.totalsMoved(a, null), false);
    assert.deepEqual(G.totalsMovedKeys(a, { deposits: 8.422, withdrawals: 5.4531, fees: 0.451108 }), ["deposits", "withdrawals", "fees"]);
    assert.deepEqual(G.totalsMovedKeys(a, { ...a, withdrawals: 3.1 }), ["withdrawals"]);
    assert.deepEqual(G.totalsMovedKeys(a, { ...a }), []);
  });

  const pd = (over = {}) => ({
    lowerBinId: -640, upperBinId: -571, lastUpdatedAt: { toString: () => "1000" },
    totalClaimedFeeXAmount: { toString: () => "5" }, totalClaimedFeeYAmount: { toString: () => "7" },
    positionBinData: [{ binId: -640, positionLiquidity: "111" }, { binId: -639, positionLiquidity: "222" }],
    ...over,
  });

  test("chainStampOf / compareChainStamp", () => {
    assert.equal(G.chainStampOf(null), null);
    assert.equal(G.chainStampOf({ lowerBinId: 1, upperBinId: 2, positionBinData: [] }), null, "no stamp fields → the signature fallback");
    const a = G.chainStampOf(pd());
    assert.equal(a.updatedAt, 1000);
    assert.equal(G.compareChainStamp(a, G.chainStampOf(pd())), "same");
    assert.equal(G.compareChainStamp(a, G.chainStampOf(pd({ lastUpdatedAt: "1100" }))), "advanced", "lastUpdatedAt alone (a claim of zero fees) is no value change");
    assert.equal(G.compareChainStamp(a, G.chainStampOf(pd({ lastUpdatedAt: "1100", totalClaimedFeeYAmount: "9" }))), "changed");
    assert.equal(G.compareChainStamp(a, G.chainStampOf(pd({ lastUpdatedAt: "1100", positionBinData: [{ binId: -640, positionLiquidity: "111" }, { binId: -639, positionLiquidity: "223" }] }))), "changed");
    // the digest covers the bins that HOLD shares: a resize over empty bins is no change …
    const grown = pd({ lastUpdatedAt: "1100", lowerBinId: -650, upperBinId: -560, positionBinData: [{ binId: -650, positionLiquidity: "0" }, { binId: -640, positionLiquidity: "111" }, { binId: -639, positionLiquidity: "222" }, { binId: -560, positionLiquidity: "0" }] });
    assert.equal(G.chainStampOf(grown).shares, a.shares);
    assert.equal(G.compareChainStamp(a, G.chainStampOf(grown)), "advanced", "range-only resize: nothing Meteora's totals would show");
    // … while every liquidity change is one: a bin emptied, a bin first funded, shares moved to another bin
    for (const bins of [
      [{ binId: -640, positionLiquidity: "111" }, { binId: -639, positionLiquidity: "0" }],
      [{ binId: -641, positionLiquidity: "1" }, { binId: -640, positionLiquidity: "111" }, { binId: -639, positionLiquidity: "222" }],
      [{ binId: -640, positionLiquidity: "222" }, { binId: -639, positionLiquidity: "111" }],
      [{ binId: -623, positionLiquidity: "111" }, { binId: -622, positionLiquidity: "222" }],
      [{ binId: -640, positionLiquidity: "0" }, { binId: -639, positionLiquidity: "0" }],
    ]) assert.equal(G.compareChainStamp(a, G.chainStampOf(pd({ lastUpdatedAt: "1100", positionBinData: bins }))), "changed", JSON.stringify(bins));
    // (an empty positionBinData carries no shares digest: then the range decides)
    assert.equal(G.compareChainStamp(G.chainStampOf(pd({ positionBinData: [] })), G.chainStampOf(pd({ lastUpdatedAt: "1100", positionBinData: [], lowerBinId: -623, upperBinId: -555 }))), "changed", "no shares on the read: the range is the evidence");
    assert.equal(G.compareChainStamp(a, G.chainStampOf(pd({ lastUpdatedAt: "900", totalClaimedFeeYAmount: "3" }))), "regressed", "a node behind the last read");
    assert.equal(G.compareChainStamp(a, G.chainStampOf(pd({ lastUpdatedAt: undefined, totalClaimedFeeYAmount: "3" }))), "regressed", "claimed counters never go down");
    assert.equal(G.compareChainStamp(a, G.chainStampOf(pd({ lastUpdatedAt: "1000", totalClaimedFeeXAmount: "6" }))), "changed", "two transactions in one second");
  });

  test("log lines", () => {
    assert.equal(G.txUnindexedLine({ type: "start" }, "FROGBOY-SOL"), "[TX_UNINDEXED] FROGBOY-SOL: new transaction on the position not yet in Meteora's record — readings unverified (retrying every 20 s, ≤ 10 min)");
    assert.match(G.txUnindexedLine({ type: "start" }, "X-SOL", "shadow"), /readings would be unverified .* \(txUnindexedGuardMode=shadow\)$/);
    assert.equal(
      G.txUnindexedLine({ type: "indexed", ms: 216_000, moved: ["deposits", "withdrawals", "fees"], from: { deposits: 5.9996, withdrawals: 2.998, fees: 0.385149 }, to: { deposits: 8.422, withdrawals: 5.4531, fees: 0.451108 } }, "FROGBOY-SOL"),
      "[TX_UNINDEXED] FROGBOY-SOL: indexed after 216 s (deposits 5.999600 → 8.422000, withdrawals 2.998000 → 5.453100, fees 0.385149 → 0.451108; moved: deposits, withdrawals, fees)",
    );
    assert.equal(
      G.txUnindexedLine({ type: "indexed", ms: 60_000, moved: ["withdrawals"], from: { deposits: 6, withdrawals: 3, fees: 0.4 }, to: { deposits: 6, withdrawals: 5.4, fees: 0.4 } }, "X-SOL", "shadow"),
      "[TX_UNINDEXED] X-SOL: indexed after 60 s (deposits 6.000000 → 6.000000, withdrawals 3.000000 → 5.400000, fees 0.400000 → 0.400000; moved: withdrawals) (txUnindexedGuardMode=shadow)",
      "a half-indexed end (one total only) is recognisable from the shadow log line alone",
    );
    assert.equal(G.txUnindexedLine({ type: "timeout", ms: 600_000 }, "X-SOL"), "[TX_UNINDEXED] X-SOL: not indexed after 10 min — readings trusted again");
    assert.equal(G.txUnindexedLine({ type: "nope" }, "X-SOL"), null);
  });
});

// ── the tracker ───────────────────────────────────────────────────────────────
describe("tracker", () => {
  const T0 = 1_000_000_000_000;
  const stamp = (n, over = {}) => ({ updatedAt: 1000 + n, claimedX: "0", claimedY: String(n), shares: "2:abc", lower: -640, upper: -571, ...over });
  const totals = (d = 6, w = 3, f = 0.4) => ({ deposits: d, withdrawals: w, fees: f });
  const types = (evs) => evs.map((e) => e.type);
  const seeded = () => {
    const g = G.createTxUnindexedGuard();
    assert.deepEqual(g.observe("P", { stamp: stamp(0), now: T0 }), []);
    g.noteFetch("P", totals(), T0);
    return g;
  };

  test("first sight only seeds; no totals held → never an episode", () => {
    const g = G.createTxUnindexedGuard();
    assert.deepEqual(g.observe("P", { stamp: stamp(0), now: T0 }), []);
    assert.deepEqual(g.observe("P", { stamp: stamp(1), now: T0 + 5000 }), [], "changed, but there is no earlier record to compare with");
    assert.equal(g.status("P"), null);
    assert.equal(g.retryDue("P", T0 + 5000), false);
  });

  test("totals are seeded from the record a read is served (cache hit), never over held ones or an open episode", () => {
    const g = G.createTxUnindexedGuard();
    g.observe("P", { stamp: stamp(0), now: T0 });
    g.seedTotals("P", null);
    g.seedTotals("P", totals());
    g.seedTotals("P", totals(9, 9, 9)); // held ones stand
    g.observe("P", { stamp: stamp(1), now: T0 + 5000 });
    assert.equal(g.status("P")?.flag, true, "a baseline exists: the change opens an episode");
    g.seedTotals("P", totals(9, 9, 9)); // an open episode keeps its baseline
    assert.deepEqual(g.noteFetch("P", totals(), T0 + 5000), [], "still the seeded totals → not indexed");
  });

  test("start → retry every 20 s → indexed (the event says which totals moved)", () => {
    const g = seeded();
    assert.deepEqual(g.observe("P", { stamp: stamp(1), now: T0 + 5000 }), []);
    assert.deepEqual(g.status("P"), { active: true, explained: false, flag: true, since: T0 + 5000 });
    assert.equal(g.retryDue("P", T0 + 5000), true, "refetched at once");
    assert.deepEqual(g.noteFetch("P", totals(), T0 + 5000), [], "same totals: not indexed");
    assert.deepEqual(types(g.announce("P")), ["start"], "announced once the fetch of the same read did not show it");
    assert.deepEqual(g.announce("P"), [], "once");
    assert.equal(g.retryDue("P", T0 + 10_000), false);
    assert.equal(g.retryDue("P", T0 + 24_999), false);
    assert.equal(g.retryDue("P", T0 + 25_000), true);
    assert.deepEqual(g.observe("P", { stamp: stamp(1), now: T0 + 25_000 }), [], "one start line per episode");
    g.noteFlaggedReading("P"); g.noteFlaggedReading("P");
    const evs = g.noteFetch("P", totals(6, 3.1, 0.4), T0 + 25_000);
    assert.deepEqual(types(evs), ["indexed"]);
    assert.equal(evs[0].ms, 20_000);
    assert.deepEqual(evs[0].from, totals());
    assert.deepEqual(evs[0].moved, ["withdrawals"], "a one-sided move is recognisable");
    assert.equal(evs[0].summary, undefined, "not the end: the record is watched for three more fetches");
    // settling: still open (flagged), still retried every 20 s
    assert.equal(g.status("P")?.flag, true);
    assert.equal(g.retryDue("P", T0 + 44_999), false);
    assert.equal(g.retryDue("P", T0 + 45_000), true);
    assert.deepEqual(g.noteFetch("P", totals(6, 3.1, 0.4), T0 + 45_000), []);
    assert.deepEqual(g.noteFetch("P", totals(6, 3.1, 0.4), T0 + 65_000), []);
    assert.equal(g.status("P")?.flag, true, "two of three");
    const end = g.noteFetch("P", totals(6, 3.1, 0.4), T0 + 85_000);
    assert.deepEqual(types(end), ["settled"]);
    assert.equal(G.txUnindexedLine(end[0], "X-SOL"), null, "no log line for the end of the settling");
    assert.deepEqual(end[0].summary, {
      started_at: T0 + 5000, ended_at: T0 + 85_000, end: "indexed", duration_s: 20, open_s: 80, changes: 1, trigger: "chain", flagged_readings: 2,
      moved: ["withdrawals"], from: totals(), to: totals(6, 3.1, 0.4),
      moves: [{ at_s: 20, moved: ["withdrawals"], from: totals(), to: totals(6, 3.1, 0.4) }], settled: true,
    });
    assert.equal(g.status("P"), null);
    assert.equal(g.retryDue("P", T0 + 105_000), false, "back to the normal cache lifetime");
    assert.deepEqual(g.observe("P", { stamp: stamp(1), now: T0 + 90_000 }), [], "no new episode on the same stamp");
  });

  test("settling: a further move (indexed in steps) is reported and restarts the three fetches; a failed fetch does not count; a new change goes back to waiting; the bound ends it silently", () => {
    let g = seeded();
    g.observe("P", { stamp: stamp(1), now: T0 });
    g.noteFetch("P", totals(), T0);
    g.announce("P");
    assert.deepEqual(types(g.noteFetch("P", totals(6, 5.4, 0.4), T0 + 20_000)), ["indexed"]); // the withdrawal half
    assert.deepEqual(g.noteFetch("P", totals(6, 5.4, 0.4), T0 + 40_000), []);
    g.noteFetchFailed("P", T0 + 60_000, 60_000);
    assert.equal(g.retryDue("P", T0 + 119_000), false, "a failed settling fetch waits the caller's back-off");
    assert.equal(g.retryDue("P", T0 + 120_000), true);
    const further = g.noteFetch("P", totals(8.4, 5.4, 0.45), T0 + 120_000); // the re-deposit half
    assert.deepEqual(types(further), ["indexed_further"]);
    assert.deepEqual(further[0].moved, ["deposits", "fees"]);
    assert.deepEqual(further[0].from, totals(6, 5.4, 0.4));
    assert.equal(G.txUnindexedLine(further[0], "X-SOL", "shadow"), "[TX_UNINDEXED] X-SOL: indexed further after 120 s (deposits 6.000000 → 8.400000, withdrawals 5.400000 → 5.400000, fees 0.400000 → 0.450000; moved: deposits, fees) (txUnindexedGuardMode=shadow)");
    assert.deepEqual(g.noteFetch("P", totals(8.4, 5.4, 0.45), T0 + 140_000), []);
    assert.deepEqual(g.noteFetch("P", totals(8.4, 5.4, 0.45), T0 + 160_000), [], "the count restarted at the further move");
    const end = g.noteFetch("P", totals(8.4, 5.4, 0.45), T0 + 180_000);
    assert.deepEqual(types(end), ["settled"]);
    assert.equal(end[0].summary.moves.length, 2);
    assert.deepEqual(end[0].summary.moves.map((m) => [m.at_s, m.moved.join("+")]), [[20, "withdrawals"], [120, "deposits+fees"]]);
    assert.deepEqual(end[0].summary.to, totals(8.4, 5.4, 0.45));
    assert.equal(end[0].summary.settled, true);
    // totals held afterwards are the latest: the same account stamp opens nothing, a new change compares against them
    g.observe("P", { stamp: stamp(2), now: T0 + 400_000 });
    assert.deepEqual(g.noteFetch("P", totals(8.4, 5.4, 0.45), T0 + 400_000), [], "unchanged vs the latest totals: not indexed");

    // a new change of the account during settling → waiting for a move again (no settling countdown)
    g = seeded();
    g.observe("P", { stamp: stamp(1), now: T0 });
    g.noteFetch("P", totals(), T0); g.announce("P");
    g.noteFetch("P", totals(6, 3.1, 0.4), T0 + 20_000);
    g.observe("P", { stamp: stamp(2), now: T0 + 30_000 });
    for (let t = 30_000; t <= 200_000; t += 20_000) assert.deepEqual(g.noteFetch("P", totals(6, 3.1, 0.4), T0 + t), [], "no end while the second transaction is not shown");
    assert.equal(g.status("P")?.flag, true);
    assert.deepEqual(types(g.noteFetch("P", totals(6.5, 3.1, 0.4), T0 + 210_000)), ["indexed_further"]);

    // the bound during settling: a silent end, flagged as not settled (settling never extends the caps)
    g = seeded();
    g.observe("P", { stamp: stamp(1), now: T0 });
    g.noteFetch("P", totals(), T0); g.announce("P");
    g.noteFetch("P", totals(6, 3.1, 0.4), T0 + G.TX_UNINDEXED_MAX_MS - 30_000);
    g.noteFetch("P", totals(6, 3.1, 0.4), T0 + G.TX_UNINDEXED_MAX_MS - 10_000);
    const capped = g.observe("P", { stamp: stamp(1), now: T0 + G.TX_UNINDEXED_MAX_MS });
    assert.deepEqual(types(capped), ["settled"]);
    assert.equal(capped[0].summary.end, "indexed");
    assert.equal(capped[0].summary.settled, false);
    assert.equal(g.status("P"), null);

    // an explained episode settles the same way, silently
    g = seeded();
    g.noteOwnTx("P", T0);
    g.observe("P", { stamp: stamp(1), now: T0 + 1000 });
    assert.deepEqual(g.noteFetch("P", totals(6, 3, 0.5), T0 + 1000), []);
    assert.equal(g.status("P")?.explained, true, "still open: settling");
    for (const t of [21_000, 41_000]) assert.deepEqual(g.noteFetch("P", totals(6, 3, 0.5), T0 + t), []);
    assert.deepEqual(g.noteFetch("P", totals(6, 3, 0.5), T0 + 61_000), []);
    assert.equal(g.status("P"), null);
  });

  test("totals never move → ends at the 10-min bound", () => {
    const g = seeded();
    g.observe("P", { stamp: stamp(1), now: T0 });
    g.noteFetch("P", totals(), T0);
    g.announce("P");
    assert.deepEqual(g.observe("P", { stamp: stamp(1), now: T0 + G.TX_UNINDEXED_MAX_MS - 1 }), []);
    assert.equal(g.status("P")?.flag, true);
    const evs = g.observe("P", { stamp: stamp(1), now: T0 + G.TX_UNINDEXED_MAX_MS });
    assert.deepEqual(types(evs), ["timeout"]);
    assert.equal(evs[0].summary.end, "timeout");
    assert.equal(evs[0].summary.moved, null);
    assert.equal(g.status("P"), null);
    assert.equal(g.retryDue("P", T0 + G.TX_UNINDEXED_MAX_MS), false);
  });

  test("a second transaction inside the episode restarts the bound, capped at 20 min; a change on the tick after the cap opens a NEW episode", () => {
    const g = seeded();
    g.observe("P", { stamp: stamp(1), now: T0 });
    g.noteFetch("P", totals(), T0);
    g.announce("P");
    assert.deepEqual(g.observe("P", { stamp: stamp(2), now: T0 + 8 * 60_000 }), [], "no second start line");
    assert.deepEqual(g.announce("P"), []);
    assert.equal(g.retryDue("P", T0 + 8 * 60_000), true, "refetched at once");
    assert.equal(g.status("P")?.flag, true);
    assert.deepEqual(g.observe("P", { stamp: stamp(2), now: T0 + 17 * 60_000 }), [], "still open: 10 min from the second one");
    g.observe("P", { stamp: stamp(3), now: T0 + 17.5 * 60_000 });
    assert.equal(g.status("P")?.flag, true);
    const evs = g.observe("P", { stamp: stamp(4), now: T0 + G.TX_UNINDEXED_TOTAL_MAX_MS });
    assert.equal(evs[0].type, "timeout", "one episode never runs beyond 20 min from its first change");
    assert.equal(evs[0].summary.changes, 3);
    // KNOWN: the 20-min cap is per episode — a change seen on the tick the cap ends starts another
    assert.equal(g.status("P")?.since, T0 + G.TX_UNINDEXED_TOTAL_MAX_MS);
  });

  test("a regressed read, a lastUpdatedAt-only change and a range-only resize start nothing", () => {
    const g = seeded();
    g.observe("P", { stamp: stamp(5), now: T0 });
    const atOnce = g.noteFetch("P", totals(7), T0);
    assert.deepEqual(types(atOnce), ["indexed"], "Meteora already shows it on the read that saw the change");
    assert.equal(atOnce[0].ms, 0);
    assert.deepEqual(g.announce("P"), [], "no start line: 'indexed after 0 s' is the first line");
    for (const t of [20_000, 40_000]) assert.deepEqual(g.noteFetch("P", totals(7), T0 + t), []);
    assert.deepEqual(types(g.noteFetch("P", totals(7), T0 + 60_000)), ["settled"], "it settles like any other");
    assert.equal(g.status("P"), null);
    assert.deepEqual(g.observe("P", { stamp: stamp(0), now: T0 + 65_000 }), [], "older stamp ignored");
    assert.deepEqual(g.observe("P", { stamp: stamp(5), now: T0 + 70_000 }), [], "and the newer one again is not a change");
    g.observe("P", { stamp: { ...stamp(5), updatedAt: 2000 }, now: T0 + 75_000 });
    assert.equal(g.status("P"), null, "claim of zero fees");
    g.observe("P", { stamp: { ...stamp(5), updatedAt: 2100, lower: -700, upper: -500 }, now: T0 + 80_000 });
    assert.equal(g.status("P"), null, "the range grew over empty bins: same shares, nothing Meteora's totals would show");
  });

  test("own transaction: explained by ORDER — a note made before the change is first read, however long before", () => {
    // noted, then first read 95 s … 1 h later with no reading in between (reviewer repro A)
    for (const gap of [1000, 95_000, 3_600_000]) {
      const g = seeded();
      g.noteOwnTx("P", T0 + 1000);
      g.observe("P", { stamp: stamp(1), now: T0 + 1000 + gap });
      assert.deepEqual(g.announce("P"), [], `no start line (${gap} ms)`);
      assert.deepEqual(g.status("P"), { active: true, explained: true, flag: false, since: T0 + 1000 + gap });
      assert.equal(g.retryDue("P", T0 + 1000 + gap), true, "the faster retry applies to explained episodes too");
      assert.deepEqual(g.noteFetch("P", totals(6, 3, 0.5), T0 + 30_000 + gap), [], "no log / record for an explained episode");
    }
    // a send in flight / a node behind: unchanged readings inside the standing time keep the note
    const g = seeded();
    g.noteOwnTx("P", T0);
    g.observe("P", { stamp: stamp(0), now: T0 + 5000 });
    g.observe("P", { stamp: stamp(0), now: T0 + G.TX_UNINDEXED_OWN_STANDING_MS });
    g.observe("P", { stamp: stamp(1), now: T0 + 500_000 });
    assert.equal(g.status("P").flag, false);
    // a live pending_flow when the change is first read
    const h = seeded();
    h.observe("P", { stamp: stamp(1), ownFlow: true, now: T0 + 5000 });
    assert.deepEqual(h.announce("P"), []);
    assert.equal(h.status("P").flag, false);
  });

  test("own transaction: what does NOT explain", () => {
    // a note that a later reading still shows nothing of (the send did not land) is dropped
    let g = seeded();
    g.noteOwnTx("P", T0);
    g.observe("P", { stamp: stamp(0), now: T0 + G.TX_UNINDEXED_OWN_STANDING_MS + 1 });
    g.observe("P", { stamp: stamp(1), now: T0 + 200_000 });
    assert.deepEqual(types(g.announce("P")), ["start"]);
    // a note made AFTER the change was first observed never explains it (reviewer repro C) …
    g = seeded();
    g.observe("P", { stamp: stamp(1), now: T0 + 5000 });
    assert.deepEqual(types(g.announce("P")), ["start"]);
    g.noteOwnTx("P", T0 + 7000);
    assert.deepEqual(g.observe("P", { stamp: stamp(1), now: T0 + 10_000 }), []);
    assert.equal(g.status("P").flag, true);
    // … nor does a pending_flow that appears later
    assert.deepEqual(g.observe("P", { stamp: stamp(1), ownFlow: true, now: T0 + 15_000 }), []);
    assert.equal(g.status("P").flag, true);
    // … and the bot's own change on top (explained by that note) does not clear the open unexplained episode
    g.observe("P", { stamp: stamp(2), now: T0 + 20_000 });
    assert.equal(g.status("P").flag, true, "sticky");
    // a note explains ONE change: the next one is unexplained
    g = seeded();
    g.noteOwnTx("P", T0);
    g.observe("P", { stamp: stamp(1), now: T0 + 1000 });
    assert.equal(g.status("P").flag, false);
    g.observe("P", { stamp: stamp(2), now: T0 + 200_000 });
    assert.deepEqual(types(g.announce("P")), ["start"]);
    assert.equal(g.status("P").flag, true);
    // a note from before the position was first seen (the deploy's own signature) is gone at first sight
    g = G.createTxUnindexedGuard();
    g.noteOwnTx("P", T0);
    g.observe("P", { stamp: stamp(0), now: T0 + 1000 });
    g.noteFetch("P", totals(), T0 + 1000);
    g.observe("P", { stamp: stamp(1), now: T0 + 2000 });
    assert.equal(g.status("P").flag, true);
  });

  test("signature fallback (no chain stamp): a new signature starts one, a failed transaction does not", () => {
    const g = G.createTxUnindexedGuard();
    assert.deepEqual(g.observe("P", { sig: "A", now: T0 }), []);
    g.noteFetch("P", totals(), T0);
    assert.deepEqual(g.observe("P", { sig: "A", now: T0 + 5000 }), []);
    assert.deepEqual(g.observe("P", { sig: undefined, now: T0 + 6000 }), [], "an unknown signature is no change");
    assert.deepEqual(g.observe("P", { sig: "B", sigTxFailed: true, now: T0 + 10_000 }), [], "failed transaction: nothing changed on chain");
    assert.equal(g.status("P"), null);
    g.observe("P", { sig: "C", now: T0 + 15_000 });
    g.noteFetch("P", totals(), T0 + 15_000);
    assert.deepEqual(types(g.announce("P")), ["start"]);
    assert.deepEqual(types(g.noteFetch("P", totals(6.5), T0 + 35_000)), ["indexed"]);
    for (const t of [55_000, 75_000]) g.noteFetch("P", totals(6.5), T0 + t);
    assert.equal(g.noteFetch("P", totals(6.5), T0 + 95_000)[0].summary.trigger, "signature");
    // with a chain stamp the signature alone never starts one (anyone can name the account in a transaction)
    const h = seeded();
    h.observe("P", { stamp: stamp(0), sig: "A", now: T0 });
    assert.deepEqual(h.observe("P", { stamp: stamp(0), sig: "B", now: T0 + 5000 }), []);
    assert.equal(h.status("P"), null);
  });

  test("a failed Meteora fetch waits (20 s, or the caller's back-off) and never extends the episode; prune drops closed positions", () => {
    const g = seeded();
    g.observe("P", { stamp: stamp(1), now: T0 });
    g.noteFetchFailed("P", T0);
    g.announce("P");
    assert.equal(g.retryDue("P", T0 + 19_000), false);
    assert.equal(g.retryDue("P", T0 + 20_000), true);
    g.noteFetchFailed("P", T0 + 20_000, 60_000);
    assert.equal(g.retryDue("P", T0 + 79_000), false);
    assert.equal(g.retryDue("P", T0 + 80_000), true);
    for (let t = 80_000; t < G.TX_UNINDEXED_MAX_MS; t += 20_000) g.noteFetchFailed("P", T0 + t);
    assert.equal(g.observe("P", { stamp: stamp(1), now: T0 + G.TX_UNINDEXED_MAX_MS })[0].type, "timeout");
    g.observe("Q", { stamp: stamp(0), now: T0 });
    assert.equal(g.size(), 2);
    g.prune(new Set(["Q"]));
    assert.equal(g.size(), 1);
    g.reset();
    assert.equal(g.size(), 0);
    assert.deepEqual(g.noteFetch("", totals(), T0), []);
    assert.deepEqual(g.observe("", {}), []);
  });
});

// ── FROGBOY replay through the valuation read ─────────────────────────────────
describe("FROGBOY-SOL replay", () => {
  const SOL = config.tokens.SOL;
  const XMINT = "FrgX111111111111111111111111111111111111111";
  const WALLET = "WaLLet11111111111111111111111111111111111111";
  const CAPITAL = 2.998;
  const PRE = { deposits: 5.9996, withdrawals: 2.998, fees: 0.385149 };
  const POST = { deposits: 8.422, withdrawals: 5.4531, fees: 0.451108 };
  const VALUE_PRE = 2.521111;  // on-chain SOL value before the rebalance → −3.18 % on the capital
  const PAID_OUT = 0.0986;     // claimed fees ◎0.065959 + net withdrawal ◎0.032641, to the wallet
  const T_START = Date.parse("2026-12-21T00:26:11Z"); // 07:26:11 WIB
  const T_TX = Date.parse("2026-12-21T00:29:05Z");    // first reading after the rebalance
  const T_INDEXED = Date.parse("2026-12-21T00:31:15Z"); // when Meteora's record shows it (not known; the bot saw it at 07:32:41)
  const T_LAST_BAD = Date.parse("2026-12-21T00:32:36Z");
  const T_GOOD = Date.parse("2026-12-21T00:32:41Z");

  const record = (pos, pool, t) => ({
    positionAddress: pos, poolAddress: pool, owner: WALLET,
    allTimeDeposits: { total: { sol: t.deposits, usd: t.deposits * 150 } },
    allTimeWithdrawals: { total: { sol: t.withdrawals, usd: t.withdrawals * 150 } },
    allTimeFees: { total: { sol: t.fees, usd: t.fees * 150 } },
    createdAt: 1_700_000_000, tokenX: "FROGBOY", tokenY: "SOL", feePerTvl24h: 5, isOutOfRange: false,
  });
  /** The decoded position: all SOL (a re-ranged ladder), bin −589 throughout. */
  const positionData = (after) => ({
    lowerBinId: after ? -623 : -640, upperBinId: after ? -555 : -571,
    totalXAmount: "0", totalYAmount: String(Math.round((after ? VALUE_PRE - PAID_OUT : VALUE_PRE) * 1e9)),
    feeX: "0", feeY: "0",
    lastUpdatedAt: { toString: () => (after ? "1766276943" : "1766270000") },
    totalClaimedFeeXAmount: { toString: () => (after ? "766820" : "500000") },
    totalClaimedFeeYAmount: { toString: () => (after ? "451108000" : "385149000") },
    positionBinData: [{ binId: after ? -623 : -640, positionLiquidity: after ? "9000" : "8000", positionXAmount: "0", positionYAmount: "1" }],
  });
  const decodedMap = (pool, entries) => new Map([[pool, {
    lbPair: { tokenXMint: { toString: () => XMINT }, tokenYMint: { toString: () => SOL }, activeId: -589, binStep: 100 },
    tokenX: { mint: { decimals: 6 } }, tokenY: { mint: { decimals: 9 } },
    lbPairPositionsData: entries.map(([pos, after]) => ({ publicKey: { toString: () => pos }, positionData: positionData(after) })),
  }]]);

  /** Runs the incident timeline in one mode; returns the rows by time and the /pnl request count. */
  async function replay(mode, { pool, pos, sibling = null, pnlFails = () => false, afterRead = null }) {
    const saved = { ttl: config.pnl.depositCacheTtlSec, sig: config.pnl.signatureCheckIntervalSec, mode: config.management.txUnindexedGuardMode, mkt: config.management.marketPnlDisplayEnabled, rd: config.management.redepositBasisMode };
    config.pnl.depositCacheTtlSec = 300;
    config.pnl.signatureCheckIntervalSec = 1e9; // no getSignaturesForAddress (no RPC in the test)
    config.management.txUnindexedGuardMode = mode;
    config.management.marketPnlDisplayEnabled = false;
    config.management.redepositBasisMode = "off";
    pnl.resetMeteoraCacheForTests();
    pnl.resetPoolDiscoveryCacheForTests();
    mock.timers.enable({ apis: ["setTimeout", "Date"], now: T_START });
    const calls = [];
    globalThis.fetch = (url) => {
      const u = String(url);
      if (u.includes("datapi.jup.ag")) return Promise.resolve(jsonRes([{ id: SOL, usdPrice: 150 }, { id: XMINT, usdPrice: 0.0001 }]));
      if (u.includes("/positions/") && u.includes("/pnl?")) {
        calls.push(Date.now());
        if (pnlFails(Date.now())) return Promise.reject(new TypeError("fetch failed"));
        const t = Date.now() >= T_INDEXED ? POST : PRE;
        return Promise.resolve(jsonRes({ positions: [record(pos, pool, t), ...(sibling ? [record(sibling, pool, PRE)] : [])] }));
      }
      if (u.includes("pool-discovery-api")) return Promise.resolve(jsonRes({ data: [{ pool_address: pool, dynamic_fee_pct: 1.2 }] }));
      return Promise.reject(new Error(`unexpected request ${new URL(u).host}`));
    };
    const rows = [];
    try {
      for (const p of [pos, sibling].filter(Boolean)) {
        state.trackPosition({ position: p, pool, pool_name: "FROGBOY-SOL", strategy: "spot", bin_range: { min: -640, max: -571 }, amount_sol: CAPITAL, active_bin: -589, bin_step: 100, initial_value_usd: 450 });
        state.getTrackedPosition(p).rebalance_count = 1; // re-ranged: PnL % on the tracked capital
        pnl.invalidatePositionPnlCache(p, { signature: `sig-${p.slice(0, 6)}` });
      }
      const read = async () => {
        const after = Date.now() >= T_TX;
        const out = await pnl.buildPositionsFromMapForTests(WALLET, decodedMap(pool, [[pos, after], ...(sibling ? [[sibling, false]] : [])]));
        rows.push({ at: Date.now(), row: out.positions.find((r) => r.position === pos), sibling: sibling ? out.positions.find((r) => r.position === sibling) : null });
        afterRead?.();
      };
      await read(); // 07:26:11
      // the 5 s poller grid from the first reading after the rebalance, plus the two logged times
      const times = new Set([T_LAST_BAD, T_GOOD]);
      for (let t = T_TX; t <= T_GOOD + 20_000; t += 5000) times.add(t);
      for (const t of [...times].sort((x, y) => x - y)) {
        mock.timers.tick(t - Date.now());
        await read();
      }
      return { rows, calls, tracked: state.getTrackedPosition(pos) };
    } finally {
      mock.timers.reset();
      Object.assign(config.pnl, { depositCacheTtlSec: saved.ttl, signatureCheckIntervalSec: saved.sig });
      config.management.txUnindexedGuardMode = saved.mode;
      config.management.marketPnlDisplayEnabled = saved.mkt;
      config.management.redepositBasisMode = saved.rd;
    }
  }
  const at = (rows, t) => rows.find((r) => r.at === t)?.row;

  test("enforce: unverified from 07:29:05 until Meteora's record has shown the transaction and held for three more fetches; trusted again by 07:32:41", async () => {
    const pos = "FrgEnf1111111111111111111111111111111111111";
    const { rows, calls, tracked } = await replay("enforce", { pool: "FrgPoolEnf11111111111111111111111111111111", pos });
    const r0 = rows[0].row;
    assert.equal(r0.pnl_quality, "valid");
    assert.equal(r0.pnl_management_ready, true);
    assert.equal(r0.pnl_pct, -3.18);

    const first = at(rows, T_TX);
    assert.equal(first.pnl_pct, -6.47, "the on-chain value fell by what the rebalance paid out");
    assert.equal(first.pnl_quality, "tx_unindexed");
    assert.equal(first.pnl_quality_reason, G.TX_UNINDEXED_REASON);
    assert.equal(first.pnl_management_ready, false);
    assert.equal(first.pnl_pct_suspicious, true);
    assert.equal(first.active_bin, -589);

    const during = rows.filter((r) => r.at >= T_TX && r.at < T_INDEXED);
    assert.ok(during.length >= 25);
    for (const r of during) {
      assert.equal(r.row.pnl_management_ready, false, new Date(r.at).toISOString());
      assert.equal(r.row.pnl_quality, "tx_unindexed");
      assert.equal(r.row.pnl_pct, -6.47);
    }
    // the record shows the transaction at the first 20-s retry after Meteora indexed it (the figure is
    // right from there), and is trusted after three more fetches 20 s apart showed the same totals
    const firstRight = rows.find((r) => r.at >= T_TX && r.row.pnl_pct === -3.18);
    assert.ok(firstRight.at >= T_INDEXED && firstRight.at - T_INDEXED <= G.TX_UNINDEXED_RETRY_MS, `shown ${firstRight.at - T_INDEXED} ms after indexing`);
    assert.equal(firstRight.row.pnl_management_ready, false, "settling: not trusted on the first look");
    const firstGood = rows.find((r) => r.at >= T_TX && r.row.pnl_management_ready === true);
    assert.equal(firstGood.at, firstRight.at + G.TX_UNINDEXED_SETTLE_FETCHES * G.TX_UNINDEXED_RETRY_MS);
    assert.equal(firstGood.row.pnl_pct, -3.18);
    for (const r of rows.filter((x) => x.at >= firstGood.at)) {
      assert.equal(r.row.pnl_quality, "valid");
      assert.equal(r.row.pnl_pct, -3.18);
    }
    const good = at(rows, T_GOOD);
    assert.equal(good.pnl_management_ready, true, "07:32:41");
    assert.equal(good.pnl_pct, -3.18);
    assert.equal(good.lifetime_deposits_sol, 8.422);

    // requests: the first read, then one every 20 s from the change until indexed, then three more — nothing per tick
    const episodeCalls = calls.filter((t) => t >= T_TX);
    assert.equal(episodeCalls[0], T_TX, "refetched on the very read that saw the change");
    for (let i = 1; i < episodeCalls.length; i++) assert.equal(episodeCalls[i] - episodeCalls[i - 1], G.TX_UNINDEXED_RETRY_MS, "20 s apart");
    assert.equal(episodeCalls.length, Math.floor((T_INDEXED - T_TX) / 20_000) + 2 + G.TX_UNINDEXED_SETTLE_FETCHES);
    assert.equal(calls.length, 1 + episodeCalls.length);

    // the evaluator never acts on such a reading; the poller clears a pending confirmation as for any not-ready reading
    assert.equal(state.updatePnlAndCheckExits(pos, { ...first }, { ...config.management, stopLossPct: -5 }), null, "no stop on the unverified −6.47 %");

    // record-only field → perf record
    assert.equal(tracked.tx_unindexed.episodes, 1);
    assert.equal(tracked.tx_unindexed.last.end, "indexed");
    assert.equal(tracked.tx_unindexed.last.mode, "enforce");
    assert.equal(tracked.tx_unindexed.last.settled, true);
    assert.deepEqual(tracked.tx_unindexed.last.moves.map((m) => m.moved), [["deposits", "withdrawals", "fees"]], "one move: indexed in one step");
    assert.equal(tracked.tx_unindexed.last.duration_s, Math.round((firstRight.at - T_TX) / 1000));
    assert.equal(tracked.tx_unindexed.flagged_readings, rows.filter((r) => r.row.pnl_quality === "tx_unindexed").length);
    const rec = buildPerfRecord({ source: "closed_api", tracked, close: { pnl_sol: 0, pnl_pct: 0 }, extra: {} });
    assert.deepEqual(rec.tx_unindexed, tracked.tx_unindexed);
  });

  test("off: the rows and the requests are today's (valid −6.47 % until the cache lifetime ends)", async () => {
    const pos = "FrgOff1111111111111111111111111111111111111";
    const { rows, calls, tracked } = await replay("off", { pool: "FrgPoolOff11111111111111111111111111111111", pos });
    assert.equal(rows[0].row.pnl_pct, -3.18);
    const stale = rows.filter((r) => r.at >= T_TX && r.at < T_START + 300_000);
    assert.ok(stale.length > 20);
    for (const r of stale) {
      assert.equal(r.row.pnl_quality, "valid");
      assert.equal(r.row.pnl_management_ready, true);
      assert.equal(r.row.pnl_pct, -6.47);
      assert.equal(r.row.pnl_quality_reason, null);
    }
    assert.deepEqual(calls, [T_START, rows.find((r) => r.at >= T_START + 300_000).at], "one request per cache lifetime, as before");
    assert.equal(tracked.tx_unindexed, undefined);
    const rec = buildPerfRecord({ source: "closed_api", tracked, close: { pnl_sol: 0, pnl_pct: 0 }, extra: {} });
    assert.equal(Object.prototype.hasOwnProperty.call(rec, "tx_unindexed"), false);
  });

  test("shadow: fast retry and the record, readings stay trusted", async () => {
    const pos = "FrgShd1111111111111111111111111111111111111";
    const { rows, calls, tracked } = await replay("shadow", { pool: "FrgPoolShd11111111111111111111111111111111", pos });
    for (const r of rows) {
      assert.equal(r.row.pnl_quality, "valid");
      assert.equal(r.row.pnl_management_ready, true);
    }
    assert.equal(at(rows, T_TX).pnl_pct, -6.47);
    const firstGood = rows.find((r) => r.at >= T_TX && r.row.pnl_pct === -3.18);
    assert.ok(firstGood.at - T_INDEXED <= G.TX_UNINDEXED_RETRY_MS, "the faster retry brings the right figure back sooner than the 300 s cache");
    assert.ok(calls.length > 5);
    assert.equal(tracked.tx_unindexed.last.mode, "shadow");
    assert.ok(tracked.tx_unindexed.flagged_readings > 20, "readings that enforce would have marked");
  });

  test("several positions in one pool: only the one whose account changed is flagged", async () => {
    const pos = "FrgTwoA111111111111111111111111111111111111";
    const sibling = "FrgTwoB111111111111111111111111111111111111";
    const { rows } = await replay("enforce", { pool: "FrgPoolTwo11111111111111111111111111111111", pos, sibling });
    const first = rows.find((r) => r.at === T_TX);
    assert.equal(first.row.pnl_quality, "tx_unindexed");
    assert.equal(first.sibling.pnl_quality, "valid");
    assert.equal(first.sibling.pnl_management_ready, true);
    for (const r of rows) assert.equal(r.sibling.pnl_quality, "valid");
    assert.equal(state.getTrackedPosition(sibling).tx_unindexed, undefined);
  });

  test("Meteora failing during the episode: still unverified; the guard's own retries wait out the 60 s back-off; the cache entry and the other requests are the base's", async () => {
    const fails = (t) => t >= T_TX;
    const off = await replay("off", { pool: "FrgPoolFailO111111111111111111111111111111", pos: "FrgFailO11111111111111111111111111111111111", pnlFails: fails });
    let peeks = [];
    const pos = "FrgFail111111111111111111111111111111111111";
    const pool = "FrgPoolFail1111111111111111111111111111111";
    const { rows, calls } = await replay("enforce", { pool, pos, pnlFails: fails, afterRead: () => peeks.push({ at: Date.now(), status: pnl.peekDepositRecordForReread(pool, pos).status }) });
    const episode = rows.filter((r) => r.at >= T_TX);
    for (const r of episode) assert.equal(r.row.pnl_management_ready, false, "never trusted on a record from before the transaction");
    // requests the base would not have made = the guard's retries: each ≥ 60 s after the previous request
    const extra = calls.filter((t) => !off.calls.includes(t));
    assert.ok(extra.length >= 2, `guard retries: ${extra.length}`);
    for (const t of extra) {
      const prev = calls[calls.indexOf(t) - 1];
      assert.ok(prev === T_START || t - prev >= pnl.METEORA_PNL_RETRY_MS, `retry ${t - prev} ms after the previous request`);
    }
    assert.deepEqual(calls.filter((t) => off.calls.includes(t)), off.calls, "every request of the base is still made, at the same time");
    // review item 8: a failed retry on a healthy cache entry leaves it a plain entry (the trail
    // re-read is not skipped as deposit_record_fallback where the base would not skip it) …
    const inLifetime = peeks.filter((x) => x.at >= T_TX && x.at < T_START + 300_000);
    assert.ok(inLifetime.length > 20);
    for (const x of inLifetime) assert.equal(x.status, "ok", new Date(x.at).toISOString());
    // … and the row is served what the base served on every read (the cached record, then C3's fallback)
    for (const r of rows) {
      const o = off.rows.find((x) => x.at === r.at).row;
      for (const k of ["lifetime_deposits_sol", "lifetime_withdrawals_sol", "lifetime_fees_sol", "deposit_sol", "pnl_pct", "pnl_pct_reported", "fee_per_tvl_24h", "meteora_basis_stale_sec"]) assert.equal(r.row[k], o[k], `${k} @ ${new Date(r.at).toISOString()}`);
    }
  });

  test("review item 8: retry due + the fetch fails + a signature read failed → the cached record is served as the base serves it, not {}", async () => {
    const pos = "FrgSigF111111111111111111111111111111111111";
    const pool = "FrgPoolSigF1111111111111111111111111111111";
    const saved = { sig: config.pnl.signatureCheckIntervalSec, ttl: config.pnl.depositCacheTtlSec, mode: config.management.txUnindexedGuardMode, mkt: config.management.marketPnlDisplayEnabled };
    config.pnl.signatureCheckIntervalSec = 60;
    config.pnl.depositCacheTtlSec = 300;
    config.management.marketPnlDisplayEnabled = false;
    const run = async (mode) => {
      config.management.txUnindexedGuardMode = mode;
      pnl.resetMeteoraCacheForTests();
      pnl.resetPoolDiscoveryCacheForTests();
      mock.timers.enable({ apis: ["setTimeout", "Date"], now: T_START });
      let fail = false;
      globalThis.fetch = (url) => {
        const u = String(url);
        if (u.includes("datapi.jup.ag")) return Promise.resolve(jsonRes([{ id: SOL, usdPrice: 150 }, { id: XMINT, usdPrice: 0.0001 }]));
        if (u.includes("/pnl?")) return fail ? Promise.reject(new TypeError("fetch failed")) : Promise.resolve(jsonRes({ positions: [record(pos, pool, PRE)] }));
        if (u.includes("pool-discovery-api")) return Promise.resolve(jsonRes({ data: [] }));
        return Promise.reject(new Error("unexpected"));
      };
      let sigOk = true;
      pnl.setLatestSigReaderForTests(async () => (sigOk ? "sig0" : undefined));
      try {
        state.trackPosition({ position: pos, pool, pool_name: "FROGBOY-SOL", strategy: "spot", bin_range: { min: -640, max: -571 }, amount_sol: CAPITAL, active_bin: -589, bin_step: 100, initial_value_usd: 450 });
        state.getTrackedPosition(pos).rebalance_count = 1;
        pnl.invalidatePositionPnlCache(pos, { signature: "sig0" });
        const read = async (after) => (await pnl.buildPositionsFromMapForTests(WALLET, decodedMap(pool, [[pos, after]]))).positions[0];
        await read(false);
        mock.timers.tick(100_000); // past the periodic signature interval: the next read re-reads the signature, and it fails
        sigOk = false; fail = true;
        const r = await read(true);  // the change: retry due, fetch fails, signature read failed
        return { r, peek: pnl.peekDepositRecordForReread(pool, pos).status };
      } finally { mock.timers.reset(); pnl.setLatestSigReaderForTests(null); }
    };
    try {
      const base = await run("off");
      const enf = await run("enforce");
      assert.equal(base.r.lifetime_deposits_sol, PRE.deposits, "base: a cache hit inside the lifetime");
      assert.equal(enf.r.lifetime_deposits_sol, PRE.deposits, "the same record, not {}");
      assert.equal(enf.r.pnl_pct, base.r.pnl_pct);
      assert.equal(enf.peek, "ok");
      assert.equal(base.peek, "ok");
      assert.equal(enf.r.pnl_quality, "tx_unindexed");
    } finally {
      config.pnl.signatureCheckIntervalSec = saved.sig;
      config.pnl.depositCacheTtlSec = saved.ttl;
      config.management.txUnindexedGuardMode = saved.mode;
      config.management.marketPnlDisplayEnabled = saved.mkt;
    }
  });

  test("the bot's own transaction (a signature handed to invalidatePositionPnlCache) is never flagged", async () => {
    const pos = "FrgOwn1111111111111111111111111111111111111";
    const pool = "FrgPoolOwn11111111111111111111111111111111";
    const saved = { sig: config.pnl.signatureCheckIntervalSec, mode: config.management.txUnindexedGuardMode, mkt: config.management.marketPnlDisplayEnabled };
    config.pnl.signatureCheckIntervalSec = 1e9;
    config.management.txUnindexedGuardMode = "enforce";
    config.management.marketPnlDisplayEnabled = false;
    pnl.resetMeteoraCacheForTests();
    pnl.resetPoolDiscoveryCacheForTests();
    mock.timers.enable({ apis: ["setTimeout", "Date"], now: T_START });
    let pnlCalls = 0;
    globalThis.fetch = (url) => {
      const u = String(url);
      if (u.includes("datapi.jup.ag")) return Promise.resolve(jsonRes([{ id: SOL, usdPrice: 150 }, { id: XMINT, usdPrice: 0.0001 }]));
      if (u.includes("/pnl?")) { pnlCalls++; return Promise.resolve(jsonRes({ positions: [record(pos, pool, PRE)] })); }
      if (u.includes("pool-discovery-api")) return Promise.resolve(jsonRes({ data: [{ pool_address: pool }] }));
      return Promise.reject(new Error("unexpected"));
    };
    try {
      state.trackPosition({ position: pos, pool, pool_name: "FROGBOY-SOL", strategy: "spot", bin_range: { min: -640, max: -571 }, amount_sol: CAPITAL, active_bin: -589, bin_step: 100, initial_value_usd: 450 });
      pnl.invalidatePositionPnlCache(pos, { signature: "sig0" });
      const read = async (after) => (await pnl.buildPositionsFromMapForTests(WALLET, decodedMap(pool, [[pos, after]]))).positions[0];
      assert.equal((await read(false)).pnl_quality, "valid");
      mock.timers.tick(200_000);
      pnl.noteOwnPositionTx(pos); // e.g. claim_fees about to send
      mock.timers.tick(3000);
      pnl.invalidatePositionPnlCache(pos, { poolAddress: pool, signature: "sigClaim" }); // confirmed
      const r = await read(true);
      assert.equal(r.pnl_quality, "valid", "explained: as today (the claim ledger / pending flow correct the reading)");
      assert.equal(r.pnl_management_ready, true);
      const before = pnlCalls;
      mock.timers.tick(20_000);
      await read(true);
      assert.equal(pnlCalls, before + 1, "the faster retry applies to the bot's own transaction too");
      assert.equal(state.getTrackedPosition(pos).tx_unindexed, undefined);
    } finally {
      mock.timers.reset();
      config.pnl.signatureCheckIntervalSec = saved.sig;
      config.management.txUnindexedGuardMode = saved.mode;
      config.management.marketPnlDisplayEnabled = saved.mkt;
    }
  });
});

// ── review round 1 (2026-12-21): the reviewer's repros, asserting the FIXED behaviour ─────────
describe("review round 1", () => {
  const SOL = config.tokens.SOL;
  const XMINT = "FrgX111111111111111111111111111111111111111";
  const WALLET = "WaLLet11111111111111111111111111111111111111";
  const T0 = Date.parse("2026-12-21T00:00:00Z");
  const PRE = { deposits: 5.9996, withdrawals: 2.998, fees: 0.385149 };
  const record = (pos, pool, t) => ({
    positionAddress: pos, poolAddress: pool, owner: WALLET,
    allTimeDeposits: { total: { sol: t.deposits, usd: t.deposits * 150 } },
    allTimeWithdrawals: { total: { sol: t.withdrawals, usd: t.withdrawals * 150 } },
    allTimeFees: { total: { sol: t.fees, usd: t.fees * 150 } },
    createdAt: 1_700_000_000, tokenX: "FROGBOY", tokenY: "SOL", feePerTvl24h: 5, isOutOfRange: false,
  });
  // v = version of the account (0 = initial, n = after n transactions); valueSol = on-chain SOL value
  const positionData = (v, valueSol, { lower = -640 } = {}) => ({
    lowerBinId: lower, upperBinId: lower + 69, totalXAmount: "0", totalYAmount: String(Math.round(valueSol * 1e9)),
    feeX: "0", feeY: "0",
    lastUpdatedAt: { toString: () => String(1766270000 + v * 100) },
    totalClaimedFeeXAmount: { toString: () => "500000" },
    totalClaimedFeeYAmount: { toString: () => String(385149000 + v * 1000000) },
    positionBinData: [{ binId: lower, positionLiquidity: String(8000 + v), positionXAmount: "0", positionYAmount: "1" }],
  });
  const decodedMap = (pool, entries) => new Map([[pool, {
    lbPair: { tokenXMint: { toString: () => XMINT }, tokenYMint: { toString: () => SOL }, activeId: -589, binStep: 100 },
    tokenX: { mint: { decimals: 6 } }, tokenY: { mint: { decimals: 9 } },
    lbPairPositionsData: entries.map(([pos, v, val, opts]) => ({ publicKey: { toString: () => pos }, positionData: positionData(v, val, opts) })),
  }]]);
  let saved = null;
  function setup(totalsFor, { mode = "enforce", sigInterval = 1e9 } = {}) {
    saved = { ttl: config.pnl.depositCacheTtlSec, sig: config.pnl.signatureCheckIntervalSec, mode: config.management.txUnindexedGuardMode, mkt: config.management.marketPnlDisplayEnabled, rd: config.management.redepositBasisMode };
    config.pnl.depositCacheTtlSec = 300;
    config.pnl.signatureCheckIntervalSec = sigInterval;
    config.management.txUnindexedGuardMode = mode;
    config.management.marketPnlDisplayEnabled = false;
    config.management.redepositBasisMode = "off";
    pnl.resetMeteoraCacheForTests();
    pnl.resetPoolDiscoveryCacheForTests();
    mock.timers.enable({ apis: ["setTimeout", "Date"], now: T0 });
    const calls = [];
    globalThis.fetch = (url) => {
      const u = String(url);
      if (u.includes("datapi.jup.ag")) return Promise.resolve(jsonRes([{ id: SOL, usdPrice: 150 }, { id: XMINT, usdPrice: 0.0001 }]));
      if (u.includes("/pnl?")) { calls.push(Date.now()); return Promise.resolve(jsonRes({ positions: totalsFor(Date.now()) })); }
      if (u.includes("pool-discovery-api")) return Promise.resolve(jsonRes({ data: [] }));
      return Promise.reject(new Error("unexpected"));
    };
    return calls;
  }
  function teardown() {
    mock.timers.reset();
    pnl.setLatestSigReaderForTests(null);
    Object.assign(config.pnl, { depositCacheTtlSec: saved.ttl, signatureCheckIntervalSec: saved.sig });
    config.management.txUnindexedGuardMode = saved.mode;
    config.management.marketPnlDisplayEnabled = saved.mkt;
    config.management.redepositBasisMode = saved.rd;
  }
  const track = (pos, pool, { reRanged = true } = {}) => {
    state.trackPosition({ position: pos, pool, pool_name: "FROGBOY-SOL", strategy: "spot", bin_range: { min: -640, max: -571 }, amount_sol: 2.998, active_bin: -589, bin_step: 100, initial_value_usd: 450 });
    if (reRanged) state.getTrackedPosition(pos).rebalance_count = 1;
    pnl.invalidatePositionPnlCache(pos, { signature: `sig-${pos.slice(0, 6)}` });
  };
  const read = async (pool, entries) => (await pnl.buildPositionsFromMapForTests(WALLET, decodedMap(pool, entries))).positions;

  test("A (fixed): the bot's OWN claim, first read 95 s after it was sent and confirmed → explained, reading trusted, never flagged", async () => {
    const pos = "RevA111111111111111111111111111111111111111", pool = "RevPoolA11111111111111111111111111111111111";
    setup(() => [record(pos, pool, PRE)]);
    try {
      track(pos, pool);
      assert.equal((await read(pool, [[pos, 0, 2.5]]))[0].pnl_quality, "valid");
      mock.timers.tick(400_000);
      pnl.noteOwnPositionTx(pos);              // claim_fees about to send
      mock.timers.tick(3000);
      pnl.invalidatePositionPnlCache(pos, { poolAddress: pool, signature: "sigClaim" }); // confirmed
      mock.timers.tick(95_000);                // no position read for 95 s (long management cycle / LLM step)
      const r = (await read(pool, [[pos, 1, 2.44]]))[0];
      assert.equal(r.pnl_quality, "valid");
      assert.equal(r.pnl_management_ready, true);
      for (let i = 0; i < 6; i++) { mock.timers.tick(5000); assert.equal((await read(pool, [[pos, 1, 2.44]]))[0].pnl_quality, "valid"); }
      assert.equal(state.getTrackedPosition(pos).tx_unindexed, undefined);
    } finally { teardown(); }
  });

  test("B (KNOWN LIMIT, pinned — not fixed): two external transactions; Meteora shows the first → the episode ends while the second is still not indexed, and the reading is trusted and wrong", async () => {
    const pos = "RevB111111111111111111111111111111111111111", pool = "RevPoolB11111111111111111111111111111111111";
    const T_IDX1 = T0 + 540_000;
    // tx1: withdraw 0.1 (indexed at T_IDX1). tx2: withdraw 0.5 (never indexed in this window).
    setup((now) => [record(pos, pool, now >= T_IDX1 ? { ...PRE, withdrawals: PRE.withdrawals + 0.1 } : PRE)]);
    try {
      track(pos, pool);
      const r0 = (await read(pool, [[pos, 0, 2.5]]))[0];
      mock.timers.tick(400_000);
      assert.equal((await read(pool, [[pos, 1, 2.4]]))[0].pnl_quality, "tx_unindexed");   // tx1
      mock.timers.tick(60_000);
      assert.equal((await read(pool, [[pos, 2, 1.9]]))[0].pnl_quality, "tx_unindexed");   // tx2
      mock.timers.tick(100_000); // past T_IDX1 and past the 20-s retry: the record shows tx1 → settling
      assert.equal((await read(pool, [[pos, 2, 1.9]]))[0].pnl_quality, "tx_unindexed", "the first look at a moved record is not trusted");
      for (let k = 0; k < 2; k++) { mock.timers.tick(20_000); assert.equal((await read(pool, [[pos, 2, 1.9]]))[0].pnl_quality, "tx_unindexed"); }
      mock.timers.tick(20_000); // three more fetches showed the same totals: the episode ends
      const r = (await read(pool, [[pos, 2, 1.9]]))[0];
      assert.equal(r.pnl_quality, "valid", "known limit: the totals moved once and then held — tx2 is simply not in them yet");
      assert.equal(r.pnl_management_ready, true);
      assert.ok(r.pnl_pct < r0.pnl_pct - 10, `trusted ${r.pnl_pct}% vs true ${r0.pnl_pct}% (off by the 0.5 SOL not yet indexed) — the same figure the code gave before the guard`);
      // what makes it recognisable afterwards: the record says only withdrawals moved, over 2 changes
      const last = state.getTrackedPosition(pos).tx_unindexed.last;
      assert.deepEqual(last.moved, ["withdrawals"]);
      assert.equal(last.moves.length, 1);
      assert.equal(last.changes, 2);
      assert.equal(last.from.withdrawals, PRE.withdrawals);
      assert.equal(last.to.withdrawals, PRE.withdrawals + 0.1);
    } finally { teardown(); }
  });

  test("C (fixed): an own transaction noted AFTER an external change was first read does not explain it — still unverified", async () => {
    const pos = "RevC111111111111111111111111111111111111111", pool = "RevPoolC11111111111111111111111111111111111";
    setup(() => [record(pos, pool, PRE)]);
    try {
      track(pos, pool);
      await read(pool, [[pos, 0, 2.5]]);
      mock.timers.tick(400_000);
      assert.equal((await read(pool, [[pos, 1, 3.5]]))[0].pnl_quality, "tx_unindexed"); // external top-up of 1 SOL
      mock.timers.tick(60_000);
      pnl.noteOwnPositionTx(pos); // the bot starts a claim (or a close that then fails) 60 s later
      mock.timers.tick(5000);
      const r = (await read(pool, [[pos, 1, 3.5]]))[0];
      assert.equal(r.pnl_quality, "tx_unindexed");
      assert.equal(r.pnl_management_ready, false);
      // … and when that claim lands on top, the episode stays unexplained
      pnl.invalidatePositionPnlCache(pos, { poolAddress: pool, signature: "sigClaim" });
      mock.timers.tick(5000);
      assert.equal((await read(pool, [[pos, 2, 3.45]]))[0].pnl_quality, "tx_unindexed");
    } finally { teardown(); }
  });

  test("D (fixed): a position (re)appearing while its pool's cache is warm takes its totals from the served record → an external change is flagged and refetched", async () => {
    const pos = "RevD111111111111111111111111111111111111111", sib = "RevDs11111111111111111111111111111111111111", pool = "RevPoolD11111111111111111111111111111111111";
    const calls = setup(() => [record(pos, pool, PRE), record(sib, pool, PRE)]);
    pnl.setLatestSigReaderForTests(async (addr) => `sig-${addr.slice(0, 6)}`); // the chain's latest signature is unchanged
    try {
      track(pos, pool); track(sib, pool);
      await read(pool, [[sib, 0, 2.5], [pos, 0, 2.5]]);       // e.g. the discovery read
      mock.timers.tick(5000);
      await read(pool, [[sib, 0, 2.5]]);                      // a read without it
      mock.timers.tick(5000);
      await read(pool, [[sib, 0, 2.5], [pos, 0, 2.5]]);       // back: first sight again, cache hit → totals seeded from it
      assert.equal(calls.length, 1);
      mock.timers.tick(30_000);
      const rows = await read(pool, [[sib, 0, 2.5], [pos, 1, 2.0]]); // external withdrawal
      const r = rows.find((x) => x.position === pos);
      assert.equal(r.pnl_quality, "tx_unindexed");
      assert.equal(r.pnl_management_ready, false);
      assert.equal(rows.find((x) => x.position === sib).pnl_quality, "valid");
      assert.equal(calls.length, 2, "refetched on the read that saw the change");
      mock.timers.tick(20_000);
      await read(pool, [[sib, 0, 2.5], [pos, 1, 2.0]]);
      assert.equal(calls.length, 3, "and every 20 s");
    } finally { teardown(); }
  });

  // E: first external re-range of a NON-held position. The loop below is what index.js does with a
  // row (poller and management cycle): evaluator on a ready row; on a not-ready row no evaluator,
  // and — the fix — the range bookkeeping of state.noteUnverifiedRangeReading.
  test("E (fixed): the first trusted reading after the episode is the base's steady-state figure, never the one on doubled gross deposits; no peak or exit from a flagged row", async () => {
    const T_TX = T0 + 600_000, T_IDX = T_TX + 150_000;
    const PRE_E = { deposits: 2.998, withdrawals: 0, fees: 0.385149 }, POST_E = { deposits: 5.4204, withdrawals: 2.4551, fees: 0.451108 };
    const run = async (mode, tag) => {
      const pos = `RevE${tag}11111111111111111111111111111111111111`.slice(0, 43), pool = `RevPoolE${tag}1111111111111111111111111111111111`.slice(0, 43);
      setup((now) => [record(pos, pool, now >= T_IDX ? POST_E : PRE_E)], { mode, sigInterval: 60 });
      pnl.setLatestSigReaderForTests(async () => (Date.now() >= T_TX ? "sigUI" : "sig0"));
      const seq = [];
      const mgmt = { ...config.management, stopLossPct: -5, trailingTakeProfit: true, trailingTriggerPct: 2, trailingDropPct: 1 };
      try {
        state.trackPosition({ position: pos, pool, pool_name: "FROGBOY-SOL", strategy: "spot", bin_range: { min: -640, max: -571 }, amount_sol: 2.998, active_bin: -589, bin_step: 100, initial_value_usd: 450 });
        pnl.invalidatePositionPnlCache(pos, { signature: "sig0" });
        for (let t = T0; t <= T_IDX + 400_000; t += 5000) { // past the base's own next refresh of the cached record
          mock.timers.tick(t - Date.now());
          const after = t >= T_TX;
          const row = (await read(pool, [[pos, after ? 1 : 0, after ? 2.4225 : 2.521111, { lower: after ? -623 : -640 }]]))[0];
          let exit = null;
          if (row.pnl_management_ready !== false) exit = state.updatePnlAndCheckExits(pos, { ...row }, mgmt);
          else state.noteUnverifiedRangeReading(pos, { ...row }, mgmt);
          const tr = state.getTrackedPosition(pos);
          seq.push({ t: (t - T0) / 1000, pct: row.pnl_pct, ready: row.pnl_management_ready, q: row.pnl_quality, rc: tr.rebalance_count ?? 0, peak: tr.peak_pnl_pct ?? null, range: `${tr.bin_range.min}..${tr.bin_range.max}`, exit: exit?.action ?? null });
        }
      } finally { teardown(); }
      return seq;
    };
    const off = await run("off", "o");
    const enf = await run("enforce", "e");
    const trusted = (s) => [...new Set(s.filter((x) => x.t >= 600 && x.ready).map((x) => x.pct))];
    // base / off: the unverified −6.35 % is trusted (and here trips the −5 % stop) until indexed, then −3.06 %
    assert.deepEqual(trusted(off), [-6.35, -3.06]);
    assert.equal(off.find((x) => x.t === 600).exit, "STOP_LOSS", "base acts on the unverified figure");
    // enforce: nothing is trusted until Meteora shows the transaction, and the first trusted reading is the true one
    assert.deepEqual(trusted(enf), [-3.06], "never −1.69 % (−◎0.0917 over the doubled deposits ◎5.4204)");
    const flagged = enf.filter((x) => x.q === "tx_unindexed");
    assert.ok(flagged.length >= 25);
    assert.equal(flagged[0].t, 600);
    for (const x of flagged) { assert.equal(x.exit, null); assert.equal(x.ready, false); }
    // the range bookkeeping happened on the first flagged row, as the base does on its first row
    assert.equal(flagged[0].rc, 1);
    assert.equal(flagged[0].range, "-623..-554");
    assert.equal(off.find((x) => x.t === 600).rc, 1);
    assert.equal(enf.at(-1).rc, 1, "counted once");
    // no peak was taken from a flagged row; the first verified reading re-bases it
    const peakBefore = enf.find((x) => x.t === 595).peak;
    for (const x of flagged) assert.equal(x.peak, peakBefore, "peak untouched while unverified");
    const firstReady = enf.find((x) => x.t >= 600 && x.ready);
    assert.equal(firstReady.pct, -3.06);
    assert.equal(firstReady.peak, -3.06, "re-based on the first verified reading");
    assert.equal(firstReady.exit, null);
    assert.equal(enf.at(-1).pct, off.at(-1).pct, "same steady state as the base");
    // wired where index.js handles a not-ready row of a non-held position (poller and management cycle)
    const idx = indexSource();
    assert.equal((idx.match(/registerExitSignal\(p\.position, null, (?:1|confirmTicks)\);\s+trailRereadAfter\(p, \{ source: "(?:poller|management)", notReady: true \}\);[^\n]*\n\s+\/\/ tx-unindexed guard:[^\n]*\n\s+try \{ noteUnverifiedRangeReading\(p\.position, p, config\.management\); \}/g) || []).length, 2);
  });

  test("noteUnverifiedRangeReading acts only on a tx_unindexed row of a non-held position", () => {
    const pos = "RevN111111111111111111111111111111111111111";
    state.trackPosition({ position: pos, pool: "RevPoolN11111111111111111111111111111111111", pool_name: "N-SOL", strategy: "spot", bin_range: { min: -640, max: -571 }, amount_sol: 1, active_bin: -589, bin_step: 100, initial_value_usd: 150 });
    const row = { lower_bin: -623, upper_bin: -554, active_bin: -589, pnl_pct: -6, pnl_management_ready: false, pnl_quality: "tx_unindexed", pnl_pct_suspicious: true };
    assert.deepEqual(state.noteUnverifiedRangeReading(pos, { ...row, pnl_quality: "missing_price" }, config.management), { rangeChanged: false });
    assert.deepEqual(state.noteUnverifiedRangeReading(pos, { ...row, pnl_management_ready: true, pnl_quality: "valid" }, config.management), { rangeChanged: false });
    assert.deepEqual(state.noteUnverifiedRangeReading(pos, { ...row, lower_bin: null }, config.management), { rangeChanged: false });
    state.setPositionHold(pos, true, "test");
    assert.deepEqual(state.noteUnverifiedRangeReading(pos, row, config.management), { rangeChanged: false }, "HOLD has its own range sync");
    state.setPositionHold(pos, false);
    const t = state.getTrackedPosition(pos);
    t.peak_pnl_pct = 4; t.trailing_active = true; t.hold_resume_rebase = false;
    assert.equal(t.bin_range.min, -640);
    assert.deepEqual(state.noteUnverifiedRangeReading(pos, row, config.management), { rangeChanged: true });
    const a = state.getTrackedPosition(pos);
    assert.equal(a.rebalance_count, 1);
    assert.deepEqual([a.bin_range.min, a.bin_range.max], [-623, -554]);
    assert.equal(a.peak_pnl_pct, 4, "not set from the unverified reading");
    assert.equal(a.trailing_active, false, "trailing waits for the re-base");
    assert.equal(a.hold_resume_rebase, true);
    assert.deepEqual(state.noteUnverifiedRangeReading(pos, row, config.management), { rangeChanged: false }, "once");
    assert.equal(state.getTrackedPosition(pos).rebalance_count, 1);
  });

  test("review item 5: switching the guard off empties the tracker — off → on starts from first sight, not from stale stamps", async () => {
    const pos = "RevF111111111111111111111111111111111111111", pool = "RevPoolF11111111111111111111111111111111111";
    setup(() => [record(pos, pool, PRE)]);
    try {
      track(pos, pool);
      await read(pool, [[pos, 0, 2.5]]);
      config.management.txUnindexedGuardMode = "off";
      mock.timers.tick(5000);
      pnl.noteOwnPositionTx(pos); // not kept while off
      assert.equal((await read(pool, [[pos, 1, 2.4]]))[0].pnl_quality, "valid"); // a change while off
      config.management.txUnindexedGuardMode = "enforce";
      mock.timers.tick(5000);
      assert.equal((await read(pool, [[pos, 1, 2.4]]))[0].pnl_quality, "valid", "the stamp from before the switch is not compared: first sight again");
      mock.timers.tick(5000);
      assert.equal((await read(pool, [[pos, 2, 2.3]]))[0].pnl_quality, "tx_unindexed", "a change after the switch is seen (no stale own note explains it)");
    } finally { teardown(); }
  });

  // ── review round 2: a record Meteora indexes in steps ──────────────────────────────────────
  // One external UI rebalance at T0+400 s: ◎2.5 out, ◎2.4 back in (◎0.1 to the wallet).
  const T_TX2 = T0 + 400_000, T_IDXA = T0 + 460_000;
  const HALF = { ...PRE, withdrawals: PRE.withdrawals + 2.5 };                                   // the withdrawal booked, the re-deposit not yet
  const FULL = { deposits: PRE.deposits + 2.4, withdrawals: PRE.withdrawals + 2.5, fees: PRE.fees };
  async function indexing(mode, tag, { stepMs }) {
    const pos = `RevH${tag}11111111111111111111111111111111111111`.slice(0, 43), pool = `RevPoolH${tag}1111111111111111111111111111111111`.slice(0, 43);
    const calls = setup((now) => [record(pos, pool, now >= T_IDXA + stepMs ? FULL : now >= T_IDXA ? HALF : PRE)], { mode });
    const lines = [];
    const realError = console.error;
    console.error = (...a) => { const l = a.join(" "); if (l.includes("[TX_UNINDEXED]")) lines.push(l.replace(/^\[[^\]]+\] \[PNL_WARN\] /, "")); };
    const rows = [];
    try {
      track(pos, pool);
      for (let t = T0; t <= T_IDXA + 500_000; t += 5000) {
        mock.timers.tick(t - Date.now());
        const after = t >= T_TX2;
        rows.push({ t: (t - T0) / 1000, row: (await read(pool, [[pos, after ? 1 : 0, after ? 2.4 : 2.5]]))[0] });
      }
      return { rows, calls: calls.map((c) => (c - T0) / 1000), lines, last: state.getTrackedPosition(pos).tx_unindexed?.last ?? null };
    } finally { console.error = realError; teardown(); }
  }
  const TRUE_PCT = -3.88; // (2.4 + 5.498 + 0.385149 − 8.3996) / 2.998 — the same before the rebalance: ◎0.1 left as a withdrawal

  test("(a) half-indexed record (withdrawals first, deposits 25 s later): shadow serves the completed record ≤ 20 s after it exists and logs both lines; enforce never trusts the half record", async () => {
    const sh = await indexing("shadow", "s", { stepMs: 25_000 });
    const half = sh.rows.filter((x) => x.row.pnl_pct > 50);
    assert.ok(half.length > 0, "the half record reads the whole withdrawn amount as profit (what the base shows for up to 5 min when its refresh lands there)");
    for (const x of half) assert.ok(x.t >= 460 && x.t < 485 + 20, `half record served at ${x.t} s`);
    const firstFull = sh.rows.find((x) => x.t >= 460 && x.row.pnl_pct === TRUE_PCT);
    assert.ok(firstFull.t - 485 <= 20, `completed record served ${firstFull.t - 485} s after it existed`);
    for (const x of sh.rows.filter((y) => y.t >= firstFull.t)) assert.equal(x.row.pnl_pct, TRUE_PCT);
    for (const x of sh.rows) assert.equal(x.row.pnl_management_ready, true, "shadow never flags");
    assert.deepEqual(sh.lines, [
      "[TX_UNINDEXED] FROGBOY-SOL: new transaction on the position not yet in Meteora's record — readings would be unverified (retrying every 20 s, ≤ 10 min) (txUnindexedGuardMode=shadow)",
      "[TX_UNINDEXED] FROGBOY-SOL: indexed after 60 s (deposits 5.999600 → 5.999600, withdrawals 2.998000 → 5.498000, fees 0.385149 → 0.385149; moved: withdrawals) (txUnindexedGuardMode=shadow)",
      "[TX_UNINDEXED] FROGBOY-SOL: indexed further after 100 s (deposits 5.999600 → 8.399600, withdrawals 5.498000 → 5.498000, fees 0.385149 → 0.385149; moved: deposits) (txUnindexedGuardMode=shadow)",
    ]);
    assert.deepEqual(sh.last.moves.map((m) => [m.at_s, m.moved]), [[60, ["withdrawals"]], [100, ["deposits"]]], "the record shows the two steps");
    assert.equal(sh.last.settled, true);
    // fetches: every 20 s from the change, through both moves, three more after the last, then the normal lifetime
    assert.deepEqual(sh.calls, [0, 300, 400, 420, 440, 460, 480, 500, 520, 540, 560, 860], "(300: the base's own refresh at the cache lifetime)");

    const enf = await indexing("enforce", "e", { stepMs: 25_000 });
    const trusted = enf.rows.filter((x) => x.t >= 400 && x.row.pnl_management_ready !== false);
    assert.ok(trusted.length > 0);
    assert.equal(trusted[0].t, 560, "trusted once three fetches after the LAST move agreed");
    for (const x of trusted) assert.equal(x.row.pnl_pct, TRUE_PCT, "never the half record, never the unindexed one");
    for (const x of enf.rows.filter((y) => y.t >= 400 && y.t < 560)) assert.equal(x.row.pnl_quality, "tx_unindexed");
    assert.deepEqual(enf.calls, sh.calls, "same requests in both modes");
    assert.equal(enf.lines.length, 3);
  });

  test("(b) atomic indexing: one 'indexed' line, three more fetches 20 s apart, then the normal cache lifetime", async () => {
    const sh = await indexing("shadow", "a", { stepMs: 0 });
    assert.equal(sh.lines.length, 2);
    assert.match(sh.lines[1], /indexed after 60 s \(.*; moved: deposits, withdrawals\) \(txUnindexedGuardMode=shadow\)$/);
    assert.ok(!sh.lines.some((l) => l.includes("indexed further")));
    assert.deepEqual(sh.calls, [0, 300, 400, 420, 440, 460, 480, 500, 520, 820], "…460 shows it; 480 / 500 / 520 settle; the next is 300 s after the last");
    assert.deepEqual(sh.last.moves.map((m) => m.moved), [["deposits", "withdrawals"]]);
    for (const x of sh.rows.filter((y) => y.t >= 460)) assert.equal(x.row.pnl_pct, TRUE_PCT);
    for (const x of sh.rows.filter((y) => y.t < 400)) assert.equal(x.row.pnl_pct, TRUE_PCT, "the rebalance kept the PnL: ◎0.1 went to the wallet as a withdrawal");
  });

  test("review round 2, item 2: the own-transaction note is renewed at every send attempt of a fee claim", async () => {
    const { limitOrderCloseAccess } = await import("../tools/dlmm.js");
    const send = limitOrderCloseAccess().send;
    const { Keypair, SystemProgram, Transaction } = await import("@solana/web3.js");
    const bs58 = (await import("bs58")).default;
    const savedRpc = process.env.RPC_URL;
    process.env.RPC_URL = "disabled-in-tests";
    const payer = Keypair.generate();
    const blockhash = () => Keypair.generate().publicKey.toBase58();
    let sends = 0;
    const conn = {
      commitment: "confirmed",
      async getLatestBlockhash() { return { blockhash: blockhash(), lastValidBlockHeight: 1000 }; },
      async sendTransaction(tx, signers) { sends++; if (sends === 1) throw new Error("Blockhash not found"); tx.recentBlockhash = blockhash(); tx.lastValidBlockHeight = 1000; tx.sign(...signers); return bs58.encode(tx.signature); },
      async confirmTransaction() { return { context: { slot: 1 }, value: { err: null } }; },
      async getSignatureStatuses() { return { context: { slot: 1 }, value: [null] }; },
      async getTransaction() { return { meta: { fee: 5000 } }; },
    };
    const tx = new Transaction().add(SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: Keypair.generate().publicKey, lamports: 1 }));
    tx.feePayer = payer.publicKey;
    const attempts = [];
    try {
      const out = await send(conn, tx, [payer], "claim:fees", 2, { onAttempt: (n) => { attempts.push(n); if (n === 1) throw new Error("a hook that throws never reaches the send"); } });
      assert.ok(out.txHash);
      assert.deepEqual(attempts, [0, 1], "once per attempt, before it is sent");
    } finally { if (savedRpc === undefined) delete process.env.RPC_URL; else process.env.RPC_URL = savedRpc; }
    const dlmm = fs.readFileSync(new URL("../tools/dlmm.js", import.meta.url), "utf8");
    assert.match(dlmm, /const ownTxSendOpts = \(positionAddress, opts\) => \(\{ \.\.\.\(opts \|\| \{\}\), onAttempt: \(\) => noteOwnPositionTx\(positionAddress\) \}\);/);
    assert.match(dlmm, /"claim:fees", undefined, ownTxSendOpts\(position_address\)\)/, "the fee claim: the own send made while the poller runs");
    assert.match(dlmm, /try \{ opts\?\.onAttempt\?\.\(attempt\); \} catch \{/);
  });

  test("review round 2, item 3: the trail re-read enforce refusal names why a re-base is pending", async () => {
    const T = await import("../trail-reread-shadow.js");
    const ctx = { mode: "enforce", firstAt: "x", startedAt: "S" };
    const base = { hold_resume_rebase: true, trailing_active: true };
    assert.equal(T.trailRereadEnforceBlocker({ ...base, hold_resume_rebase_reason: "tx_unindexed" }, ctx), "a re-base after an unverified re-range is pending");
    assert.equal(T.trailRereadEnforceBlocker({ ...base }, ctx), "a hold-release re-base is pending");
  });
});

// ── guard off vs the base tree (adapted from the reviewer's differential driver) ──────────────
describe("guard off = the base tree", () => {
  const BASE_COMMIT = "7f1cd76"; // experimental before the guard
  const WT = fileURLToPath(new URL("..", import.meta.url));
  const DRIVER = fileURLToPath(new URL("./tx-unindexed-driver.js", import.meta.url));
  const hasGit = () => { try { execFileSync("git", ["--version"], { stdio: "ignore" }); return true; } catch (e) { return e?.code !== "ENOENT"; } };
  const tmpDirs = [];
  after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });
  const gitAt = (args, opts = {}) => execFileSync("git", ["-C", WT, ...args], { stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1 << 28, ...opts });
  function treeAt(commit) {
    assert.doesNotThrow(() => gitAt(["cat-file", "-e", `${commit}^{commit}`]), `commit ${commit} is missing`);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `txutree-${commit}-`));
    tmpDirs.push(dir);
    execFileSync("tar", ["-x", "-C", dir], { input: gitAt(["archive", "--format=tar", commit]) });
    fs.symlinkSync(fs.realpathSync(path.join(WT, "node_modules")), path.join(dir, "node_modules"));
    return dir;
  }
  function runDriver(root, mode) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "txudrv-"));
    tmpDirs.push(dir);
    const cfgPath = path.join(dir, "cfg.json");
    const out = path.join(dir, "out.json");
    fs.writeFileSync(cfgPath, JSON.stringify({ root, out, mode, seeds: 24, steps: 120 }));
    execFileSync(process.execPath, [DRIVER, cfgPath], { env: { ...process.env, MERIDIAN_DATA_DIR: path.join(dir, "data") }, stdio: ["ignore", "ignore", "pipe"], maxBuffer: 1 << 28 });
    return JSON.parse(fs.readFileSync(out, "utf8"));
  }

  test("random sequences (external withdrawals / top-ups / re-ranges, own claims, failed fetches and signature reads, a position missing from a read): every row, every /pnl request time, every exit and the tracked state are the base's", (t) => {
    if (!hasGit()) { t.skip("no git"); return; }
    const base = runDriver(treeAt(BASE_COMMIT), "base");
    const off = runDriver(WT, "off");
    assert.equal(off.length, base.length);
    let rows = 0, exits = 0, notReady = 0, calls = 0;
    for (let i = 0; i < base.length; i++) {
      const B = base[i], O = off[i];
      const label = `seed ${B.seed} step ${B.step ?? "end"}`;
      if (B.rows) {
        assert.deepStrictEqual(O.rows, B.rows, `rows ${label}`);
        assert.deepStrictEqual(O.exits, B.exits, `exits ${label}`);
        rows += B.rows.length; exits += B.exits.filter(Boolean).length; notReady += B.rows.filter((r) => r.pnl_management_ready === false).length;
      } else {
        assert.deepStrictEqual(O.calls, B.calls, `/pnl request times ${label}`);
        assert.deepStrictEqual(O.tracked, B.tracked, `tracked state ${label}`);
        for (const tr of O.tracked) assert.equal(tr.tx_unindexed, undefined);
        calls += B.calls.length;
      }
    }
    assert.ok(rows >= 5000 && calls >= 150 && exits >= 5, `coverage: ${rows} rows, ${calls} requests, ${exits} exits, ${notReady} not-ready rows`);
  });

  // The driver's load is far denser than reality (an external transaction about every two minutes
  // per pool, indexed 30 s … 5 min later), so several are usually open at once and the known limit
  // (an episode ends on the FIRST move of a total — repro B) decides most of what is left.
  test("enforce on the same sequences: far fewer trusted readings while an external transaction is not indexed; the rest is the known limit", () => {
    const tally = (d) => {
      const n = { rows: 0, trustedUnindexed: 0, exitsOnUnindexed: 0, flaggedUnindexed: 0, flagged: 0 };
      for (const s of d) {
        if (!s.rows) continue;
        s.rows.forEach((r, k) => {
          n.rows++;
          const unindexed = s.unindexed[s.P.indexOf(r.position)] > 0;
          const ready = r.pnl_management_ready !== false;
          if (r.pnl_quality === "tx_unindexed") n.flagged++;
          if (unindexed && ready) { n.trustedUnindexed++; if (s.exits[k]) n.exitsOnUnindexed++; }
          if (unindexed && !ready) n.flaggedUnindexed++;
        });
      }
      return n;
    };
    const off = tally(runDriver(WT, "off"));
    const enf = tally(runDriver(WT, "enforce"));
    assert.ok(off.trustedUnindexed > 3000, JSON.stringify(off));
    assert.ok(enf.trustedUnindexed < off.trustedUnindexed * 0.5, `trusted while unindexed: ${enf.trustedUnindexed} (enforce) vs ${off.trustedUnindexed} (off)`);
    assert.ok(enf.exitsOnUnindexed < off.exitsOnUnindexed * 0.5, `exits decided on such a reading: ${enf.exitsOnUnindexed} vs ${off.exitsOnUnindexed}`);
    assert.ok(enf.flaggedUnindexed > 1500, JSON.stringify(enf));
  });
});

// ── config surface ────────────────────────────────────────────────────────────
describe("config", () => {
  test("default shadow; update_config takes off | shadow only; enforce comes from user-config.json (startup / hot reload)", async () => {
    const { executeTool } = await import("../tools/executor.js");
    const before = config.management.txUnindexedGuardMode;
    assert.equal(before, "shadow", "default without user-config: shadow");
    try {
      for (const m of ["off", "shadow"]) {
        assert.equal((await executeTool("update_config", { changes: { txUnindexedGuardMode: m }, reason: "test" })).success, true, m);
        assert.equal(config.management.txUnindexedGuardMode, m);
      }
      for (const m of ["enforce", "bogus", "ENFORCE"]) {
        const r = await executeTool("update_config", { changes: { txUnindexedGuardMode: m }, reason: "test" });
        assert.notEqual(r.success, true, `${m} is refused by update_config`);
        assert.equal(config.management.txUnindexedGuardMode, "shadow");
      }
      reloadScreeningThresholds({ txUnindexedGuardMode: "enforce" });
      assert.equal(config.management.txUnindexedGuardMode, "enforce", "the operator's file sets enforce");
      reloadScreeningThresholds({ stopLossPct: -15 });
      assert.equal(config.management.txUnindexedGuardMode, "enforce", "a partial override (another key) leaves it alone");
      reloadScreeningThresholds({ txUnindexedGuardMode: "ENFORCE" });
      assert.equal(config.management.txUnindexedGuardMode, "shadow", "a typo never enforces");
      reloadScreeningThresholds({ txUnindexedGuardMode: "off" });
      assert.equal(config.management.txUnindexedGuardMode, "off");
      // review item 6: a reload of the FILE with the key removed falls back to the default
      const file = path.join(process.env.MERIDIAN_DATA_DIR, "user-config.json");
      const stored = JSON.parse(fs.readFileSync(file, "utf8"));
      assert.equal(stored.txUnindexedGuardMode, "shadow", "update_config persisted the key");
      stored.txUnindexedGuardMode = "enforce";
      fs.writeFileSync(file, JSON.stringify(stored));
      reloadScreeningThresholds();
      assert.equal(config.management.txUnindexedGuardMode, "enforce", "the operator's edit of the file is hot-reloaded");
      delete stored.txUnindexedGuardMode;
      fs.writeFileSync(file, JSON.stringify(stored));
      reloadScreeningThresholds();
      assert.equal(config.management.txUnindexedGuardMode, "shadow", "key removed from the file → the default, not the value in memory");
    } finally {
      config.management.txUnindexedGuardMode = before;
    }
    const defs = fs.readFileSync(new URL("../tools/definitions.js", import.meta.url), "utf8");
    assert.match(defs, /txUnindexedGuardMode \(off\|shadow — [^)]*enforce is operator-only in user-config\.json\)/);
    const cfg = fs.readFileSync(new URL("../config.js", import.meta.url), "utf8");
    assert.match(cfg, /if \(overrides == null \|\| fresh\.txUnindexedGuardMode !== undefined\) config\.management\.txUnindexedGuardMode = modeFor\("txUnindexedGuardMode", fresh\.txUnindexedGuardMode\);/);
  });

  test("off runs no guard code; no new row field; the flat stamp never reaches a row", () => {
    const src = fs.readFileSync(new URL("../tools/pnl.js", import.meta.url), "utf8");
    assert.match(src, /const txGuardOn = txGuardMode !== "off";/);
    assert.match(src, /const cacheHit = !!\(ageOk && sigsMatch\);[\s\S]{0,400}?let data;\s+if \(cacheHit && !txRetryDue && !divergent\.length\) \{/);
    assert.match(src, /if \(!txGuardOn && _txGuard\.size\(\) > 0\) _txGuard\.reset\(\);/, "off: the tracker is emptied");
    assert.match(src, /if \(!positionAddress \|\| txUnindexedGuardMode\(config\.management\) === "off"\) return;/, "off: no own-transaction note is kept");
    assert.match(src, /const txRetryDue = txGuardOn && /);
    assert.doesNotMatch(src, /tx_unindexed\s*:/, "rows gain no field: the reason travels in pnl_quality / pnl_quality_reason");
    assert.equal((src.match(/\bf\.chain\b/g) || []).length, 1, "read by getMeteoraData only");
  });
});
