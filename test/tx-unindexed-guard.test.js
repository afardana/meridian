// Transaction-not-indexed guard (tx-unindexed.js, 2026-12-21, txUnindexedGuardMode).
// FROGBOY-SOL 3knJJCWH 2026-12-21: an operator Meteora-UI Rebalance paid ≈ ◎0.0986 to the wallet
// (claimed fees + a small net withdrawal); the on-chain value fell at once, Meteora's deposit
// record showed it minutes later, and in between the reading was −6.47 % instead of −3.18 % at
// an unchanged bin, pnl_quality "valid".
process.env.OPENAI_API_KEY = "mock-key";
process.env.OPENROUTER_API_KEY = "mock-key";
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";

import { test, describe, after, mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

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
  test("mode: absent → enforce, unknown → shadow, strict case", () => {
    assert.equal(G.txUnindexedGuardMode({}), "enforce");
    assert.equal(G.txUnindexedGuardMode(undefined), "enforce");
    assert.equal(G.txUnindexedGuardMode({ txUnindexedGuardMode: null }), "enforce");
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
    assert.equal(G.compareChainStamp(a, G.chainStampOf(pd({ lastUpdatedAt: "1100", lowerBinId: -623, upperBinId: -555 }))), "changed");
    assert.equal(G.compareChainStamp(a, G.chainStampOf(pd({ lastUpdatedAt: "900", totalClaimedFeeYAmount: "3" }))), "regressed", "a node behind the last read");
    assert.equal(G.compareChainStamp(a, G.chainStampOf(pd({ lastUpdatedAt: undefined, totalClaimedFeeYAmount: "3" }))), "regressed", "claimed counters never go down");
    assert.equal(G.compareChainStamp(a, G.chainStampOf(pd({ lastUpdatedAt: "1000", totalClaimedFeeXAmount: "6" }))), "changed", "two transactions in one second");
  });

  test("log lines", () => {
    assert.equal(G.txUnindexedLine({ type: "start" }, "FROGBOY-SOL"), "[TX_UNINDEXED] FROGBOY-SOL: new transaction on the position not yet in Meteora's record — readings unverified (retrying every 20 s, ≤ 10 min)");
    assert.match(G.txUnindexedLine({ type: "start" }, "X-SOL", "shadow"), /readings would be unverified .* \(txUnindexedGuardMode=shadow\)$/);
    assert.equal(
      G.txUnindexedLine({ type: "indexed", ms: 216_000, from: { deposits: 5.9996, withdrawals: 2.998, fees: 0.385149 }, to: { deposits: 8.422, withdrawals: 5.4531, fees: 0.451108 } }, "FROGBOY-SOL"),
      "[TX_UNINDEXED] FROGBOY-SOL: indexed after 216 s (deposits 5.999600 → 8.422000, withdrawals 2.998000 → 5.453100, fees 0.385149 → 0.451108)",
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

  test("first sight only seeds; no totals held → never an episode (new / unindexed position)", () => {
    const g = G.createTxUnindexedGuard();
    assert.deepEqual(g.observe("P", { stamp: stamp(0), now: T0 }), []);
    assert.deepEqual(g.observe("P", { stamp: stamp(1), now: T0 + 5000 }), [], "changed, but there is no earlier record to compare with");
    assert.equal(g.status("P"), null);
    assert.equal(g.retryDue("P", T0 + 5000), false);
  });

  test("start → retry every 20 s → indexed", () => {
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
    const evs = g.noteFetch("P", totals(8.4, 5.4, 0.45), T0 + 25_000);
    assert.deepEqual(types(evs), ["indexed"]);
    assert.equal(evs[0].ms, 20_000);
    assert.deepEqual(evs[0].from, totals());
    assert.deepEqual(evs[0].summary, { started_at: T0 + 5000, ended_at: T0 + 25_000, end: "indexed", duration_s: 20, changes: 1, trigger: "chain", flagged_readings: 2 });
    assert.equal(g.status("P"), null);
    assert.deepEqual(g.observe("P", { stamp: stamp(1), now: T0 + 30_000 }), [], "no new episode on the same stamp");
  });

  test("totals never move (e.g. a transaction Meteora books as nothing) → ends at the 10-min bound", () => {
    const g = seeded();
    g.observe("P", { stamp: stamp(1), now: T0 });
    g.noteFetch("P", totals(), T0);
    g.announce("P");
    assert.deepEqual(g.observe("P", { stamp: stamp(1), now: T0 + G.TX_UNINDEXED_MAX_MS - 1 }), []);
    assert.equal(g.status("P")?.flag, true);
    const evs = g.observe("P", { stamp: stamp(1), now: T0 + G.TX_UNINDEXED_MAX_MS });
    assert.deepEqual(types(evs), ["timeout"]);
    assert.equal(evs[0].summary.end, "timeout");
    assert.equal(g.status("P"), null);
    assert.equal(g.retryDue("P", T0 + G.TX_UNINDEXED_MAX_MS), false);
  });

  test("a second transaction inside the episode restarts the bound, capped at 20 min in total", () => {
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
    assert.equal(evs[0].type, "timeout", "never beyond 20 min from the first");
    assert.equal(evs[0].summary.changes, 3);
    // the change seen on the very tick the cap ended starts a fresh, bounded episode
    assert.equal(g.status("P")?.since, T0 + G.TX_UNINDEXED_TOTAL_MAX_MS);
  });

  test("a regressed read (a node behind) and a lastUpdatedAt-only change start nothing", () => {
    const g = seeded();
    g.observe("P", { stamp: stamp(5), now: T0 });
    assert.deepEqual(g.noteFetch("P", totals(7), T0), [], "indexed on the read that saw it: no line, no record");
    assert.deepEqual(g.announce("P"), []);
    assert.equal(g.status("P"), null);
    assert.deepEqual(g.observe("P", { stamp: stamp(0), now: T0 + 5000 }), [], "older stamp ignored");
    assert.deepEqual(g.observe("P", { stamp: stamp(5), now: T0 + 10_000 }), [], "and the newer one again is not a change");
    assert.deepEqual(g.observe("P", { stamp: { ...stamp(5), updatedAt: 2000 }, now: T0 + 15_000 }), [], "claim of zero fees");
    assert.equal(g.status("P"), null);
  });

  test("the bot's own transaction: explained, retried faster, never flagged — stamp before or after the change", () => {
    let g = seeded();
    g.noteOwnTx("P", T0 + 1000);
    g.observe("P", { stamp: stamp(1), now: T0 + 5000 });
    assert.deepEqual(g.announce("P"), [], "no start line");
    assert.deepEqual(g.status("P"), { active: true, explained: true, flag: false, since: T0 + 5000 });
    assert.equal(g.retryDue("P", T0 + 5000), true, "the faster retry applies to explained episodes too");
    assert.deepEqual(g.noteFetch("P", totals(6, 3, 0.5), T0 + 25_000), [], "no log / record for an explained episode");

    g = seeded();
    g.observe("P", { stamp: stamp(1), now: T0 + 5000 });
    assert.deepEqual(types(g.announce("P")), ["start"], "seen before the bot's own stamp");
    g.noteOwnTx("P", T0 + 7000);
    assert.deepEqual(types(g.observe("P", { stamp: stamp(1), now: T0 + 10_000 })), ["explained"]);
    assert.equal(g.status("P").flag, false);

    g = seeded();
    g.noteOwnTx("P", T0 - G.TX_UNINDEXED_OWN_WINDOW_MS - 1000);
    g.observe("P", { stamp: stamp(1), now: T0 + 1 });
    assert.deepEqual(types(g.announce("P")), ["start"], "an own transaction more than 90 s earlier explains nothing");

    g = seeded();
    g.observe("P", { stamp: stamp(1), ownFlow: true, now: T0 + 5000 });
    assert.deepEqual(g.announce("P"), [], "a live pending_flow explains it");
    assert.equal(g.status("P").flag, false);
  });

  test("an unexplained transaction after an explained one is flagged", () => {
    const g = seeded();
    g.noteOwnTx("P", T0);
    g.observe("P", { stamp: stamp(1), now: T0 + 1000 });
    assert.equal(g.status("P").flag, false);
    g.observe("P", { stamp: stamp(2), now: T0 + 200_000 });
    assert.deepEqual(types(g.announce("P")), ["start"]);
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
    assert.equal(g.noteFetch("P", totals(6.5), T0 + 35_000)[0].summary.trigger, "signature");
    // with a chain stamp the signature alone never starts one (anyone can name the account in a transaction)
    const h = seeded();
    h.observe("P", { stamp: stamp(0), sig: "A", now: T0 });
    assert.deepEqual(h.observe("P", { stamp: stamp(0), sig: "B", now: T0 + 5000 }), []);
    assert.equal(h.status("P"), null);
  });

  test("a failed Meteora fetch waits 20 s and never extends the episode; prune drops closed positions", () => {
    const g = seeded();
    g.observe("P", { stamp: stamp(1), now: T0 });
    g.noteFetchFailed("P", T0);
    g.announce("P");
    assert.equal(g.retryDue("P", T0 + 19_000), false);
    assert.equal(g.retryDue("P", T0 + 20_000), true);
    for (let t = 20_000; t < G.TX_UNINDEXED_MAX_MS; t += 20_000) g.noteFetchFailed("P", T0 + t);
    assert.equal(g.observe("P", { stamp: stamp(1), now: T0 + G.TX_UNINDEXED_MAX_MS })[0].type, "timeout");
    g.observe("Q", { stamp: stamp(0), now: T0 });
    assert.equal(g.size(), 2);
    g.prune(new Set(["Q"]));
    assert.equal(g.size(), 1);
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
  const T_INDEXED = Date.parse("2026-12-21T00:31:30Z"); // when Meteora's record shows it (not known; the bot saw it at 07:32:41)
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
  async function replay(mode, { pool, pos, sibling = null, pnlFails = () => false }) {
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

  test("enforce: 07:29:05 … 07:32:36 are not management-ready, 07:32:41 is trusted again", async () => {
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
    // trusted again at the first 20-s retry after Meteora's record shows the transaction
    const firstGood = rows.find((r) => r.at >= T_TX && r.row.pnl_management_ready === true);
    assert.ok(firstGood.at >= T_INDEXED && firstGood.at - T_INDEXED <= G.TX_UNINDEXED_RETRY_MS, `trusted ${firstGood.at - T_INDEXED} ms after indexing`);
    assert.equal(firstGood.row.pnl_pct, -3.18);
    for (const r of rows.filter((x) => x.at >= firstGood.at)) {
      assert.equal(r.row.pnl_quality, "valid");
      assert.equal(r.row.pnl_pct, -3.18);
    }
    const good = at(rows, T_GOOD);
    assert.equal(good.pnl_management_ready, true, "07:32:41");
    assert.equal(good.pnl_pct, -3.18);
    assert.equal(good.lifetime_deposits_sol, 8.422);

    // requests: the first read, then one every 20 s from the change until indexed — nothing per tick
    const episodeCalls = calls.filter((t) => t >= T_TX);
    assert.equal(episodeCalls[0], T_TX, "refetched on the very read that saw the change");
    for (let i = 1; i < episodeCalls.length; i++) assert.ok(episodeCalls[i] - episodeCalls[i - 1] >= G.TX_UNINDEXED_RETRY_MS, "≥ 20 s apart");
    assert.equal(episodeCalls.length, Math.floor((T_INDEXED - T_TX) / 20_000) + 2);
    assert.equal(calls.length, 1 + episodeCalls.length);

    // the evaluator never acts on such a reading; the poller clears a pending confirmation as for any not-ready reading
    assert.equal(state.updatePnlAndCheckExits(pos, { ...first }, { ...config.management, stopLossPct: -5 }), null, "no stop on the unverified −6.47 %");

    // record-only field → perf record
    assert.equal(tracked.tx_unindexed.episodes, 1);
    assert.equal(tracked.tx_unindexed.last.end, "indexed");
    assert.equal(tracked.tx_unindexed.last.mode, "enforce");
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

  test("Meteora failing during the episode: C3 back-off kept, still unverified, ends by the 10-min bound at the latest", async () => {
    const pos = "FrgFail111111111111111111111111111111111111";
    const { rows, calls } = await replay("enforce", { pool: "FrgPoolFail1111111111111111111111111111111", pos, pnlFails: (t) => t >= T_TX });
    const episode = rows.filter((r) => r.at >= T_TX);
    for (const r of episode) assert.equal(r.row.pnl_management_ready, false, "never trusted on a record from before the transaction");
    const failed = calls.filter((t) => t >= T_TX);
    for (let i = 1; i < failed.length; i++) assert.ok(failed[i] - failed[i - 1] >= pnl.METEORA_PNL_RETRY_MS, "a failed refresh waits out its 60 s back-off");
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

// ── config surface ────────────────────────────────────────────────────────────
describe("config", () => {
  test("default enforce; update_config validates; hot reload uses the same parser", async () => {
    const { executeTool } = await import("../tools/executor.js");
    const before = config.management.txUnindexedGuardMode;
    assert.equal(before, "enforce", "default without user-config: enforce");
    try {
      for (const m of ["off", "shadow", "enforce"]) {
        assert.equal((await executeTool("update_config", { changes: { txUnindexedGuardMode: m }, reason: "test" })).success, true, m);
        assert.equal(config.management.txUnindexedGuardMode, m);
      }
      await executeTool("update_config", { changes: { txUnindexedGuardMode: "bogus" }, reason: "test" });
      assert.equal(config.management.txUnindexedGuardMode, "enforce", "an unknown value is refused");
      reloadScreeningThresholds({ txUnindexedGuardMode: "off" });
      assert.equal(config.management.txUnindexedGuardMode, "off");
      reloadScreeningThresholds({ txUnindexedGuardMode: "ENFORCE" });
      assert.equal(config.management.txUnindexedGuardMode, "shadow", "a typo never enforces — and never switches the fast retry off");
      reloadScreeningThresholds({ stopLossPct: -15 });
      assert.equal(config.management.txUnindexedGuardMode, "shadow", "a partial reload leaves it alone");
    } finally {
      config.management.txUnindexedGuardMode = before;
    }
  });

  test("off runs no guard code; no new row field; the flat stamp never reaches a row", () => {
    const src = fs.readFileSync(new URL("../tools/pnl.js", import.meta.url), "utf8");
    assert.match(src, /const txGuardOn = txGuardMode !== "off";/);
    assert.match(src, /if \(ageOk && sigsMatch && !txRetryDue\)/);
    assert.match(src, /const txRetryDue = txGuardOn && /);
    assert.doesNotMatch(src, /tx_unindexed\s*:/, "rows gain no field: the reason travels in pnl_quality / pnl_quality_reason");
    assert.equal((src.match(/\bf\.chain\b/g) || []).length, 1, "read by getMeteoraData only");
  });
});
