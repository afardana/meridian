/**
 * Take profit on HOLD — the independent review of 7fff75f (2026-12-06). Each scenario below is the
 * reviewer's (scratchpad rv/synth.mjs, rv/synth2.mjs), driven through the real hold branch
 * (hold-observer.js + state.js + index.js checkHoldTakeProfit). The "must not fire" ones fired on
 * 7fff75f; they pass after the four fixes:
 *   1. a partial withdrawal on a re-ranged held position: the rule tests min(plain, cost-basis %)
 *   2. Meteora's own figure is checked on every basis and fails closed when it is missing
 *   3. the total unexplained rise is bounded from this rule's anchor (latest accepted reading under
 *      the level) — small top-ups no longer add up across the level
 *   4. a rejected reading of a known cause is written at most once a minute
 */
process.env.OPENAI_API_KEY = "mock-key";
process.env.OPENROUTER_API_KEY = "mock-key";
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";
delete process.env.TELEGRAM_BOT_TOKEN;

import test, { describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const S = await import("../state.js");
const { config } = await import("../config.js");
const HO = await import("../hold-observer.js");
const I = await import("../index.js");
const TP = await import("../hold-take-profit.js");
await S.ensureStateInitialized();

const mgmt = config.management;
const ENFORCE = { takeProfitPct: 45, holdTakeProfitMode: "enforce", holdTakeProfitPct: 45, adoptedProfitGraceMinutes: 60, holdThinPoolLimitMode: "off", redepositBasisMode: "off" };
function withCfg(over, fn) {
  const saved = Object.fromEntries(Object.keys(over).map((k) => [k, Object.prototype.hasOwnProperty.call(mgmt, k) ? mgmt[k] : undefined]));
  Object.assign(mgmt, over);
  try { return fn(); } finally { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete mgmt[k]; else mgmt[k] = v; } }
}

let seq = 0;
/**
 * The reviewer's harness. Rows: { pnl, bin, dt (s), net (Meteora net deposit), rep (Meteora's own
 * figure; "own" = our reading, null = absent), src, tag } or { cmd(addr) }. Returns { fired, causes, addr }.
 */
function scenario(t, name, { rebal = 1, cap = 1, bs = 100, hold = true } = {}, rows) {
  HO._resetHeldReadingRefs(); I._resetHoldTakeProfitChains();
  const addr = (`Rv${name.replace(/[^1-9A-HJ-NP-Za-km-z]/g, "x")}${seq++}${"1".repeat(44)}`).slice(0, 44);
  let now = Date.parse("2026-12-07T00:00:00Z") + seq * 86_400_000;
  const start0 = now;
  t.mock.timers.setTime(now);
  S.trackPosition({ position: addr, pool: "P" + addr.slice(1), pool_name: name, amount_sol: cap, strategy: "spot", bin_range: { min: -700, max: -300 }, bin_step: bs, adopted: false, entry_tvl: 200000 });
  S.getTrackedPosition(addr).rebalance_count = rebal;
  if (hold) S.setPositionHold(addr, true, "review");
  const deps = { ...I._holdObserverDepsForTest(), sendHTML: () => Promise.resolve() };
  let fired = null;
  const lines = [];
  const orig = console.error;
  console.error = (...a) => lines.push(a.join(" "));
  try {
    for (const r of rows) {
      if (r.cmd) { r.cmd(addr); continue; }
      now += (r.dt ?? 5) * 1000; t.mock.timers.setTime(now);
      const tr = S.getTrackedPosition(addr);
      const rep = r.rep === undefined || r.rep === "own" ? r.pnl : r.rep;
      const row = {
        position: addr, pool: tr.pool, pair: name, bin_step: bs, pnl_pct: r.pnl, effective_pnl_pct: r.pnl, pnl_basis: "sol", active_bin: r.bin,
        pnl_management_ready: r.ready ?? true, pnl_quality: "valid", total_value_usd: +(100 + r.pnl).toFixed(4),
        net_deposit_sol: r.net ?? tr.amount_sol, amount_sol: tr.amount_sol, pnl_sol_rule: r.sol ?? tr.amount_sol * r.pnl / 100,
        ...(rep != null ? { pnl_pct_reported: rep } : {}),
      };
      if (!tr.hold_mode) { I._assessValuationForTest(row, now); continue; }
      const ex = HO.observeHeldPosition(row, tr, { source: r.src || "poller", confirmTicks: 2, cfg: mgmt, deps });
      if (ex) { fired = { min: +((now - start0) / 60000).toFixed(2), pnl: r.pnl, tag: r.tag ?? null, reason: ex.reason }; break; }
    }
  } finally { console.error = orig; }
  return { fired, causes: S.getTrackedPosition(addr)?.hold_take_profit?.summary?.rejected_causes ?? {}, addr, lines };
}
const steady = (n, pnl, bin, extra = {}) => Array.from({ length: n }, (_, k) => ({ pnl: +(pnl + (k % 2 ? 0.01 : 0)).toFixed(2), bin, dt: 15, ...extra }));

// ── fix 1: cost basis after a partial withdrawal ───────────────────────────────────────────────
describe("fix 1 — a partial withdrawal on a re-ranged held position", () => {
  test("reviewer withdrawal_rerange: +30 % on ◎3, withdraw ◎2 → +90 % on ◎1 at an unchanged bin — does not fire (fired at 90.01 % on 7fff75f)", (t) => {
    t.mock.timers.enable({ apis: ["Date"] });
    withCfg(ENFORCE, () => {
      // Meteora's own figure is re-expressed on the (now smaller) capital too, so it reads +90 % as well ("own").
      const r = scenario(t, "withdrawal_rerange", { rebal: 1, cap: 3 }, [
        ...steady(100, 30, -500, { net: 3 }), { pnl: -36.7, bin: -500, dt: 15, net: 3 }, ...steady(4, -36.7, -500, { net: 3 }), ...steady(200, 90, -500, { net: 1, tag: "post" }),
      ]); // (the reviewer's rows, unchanged: pnl_sol_rule = tracked capital × percent)
      assert.equal(r.fired, null, JSON.stringify(r.fired));
      const tr = S.getTrackedPosition(r.addr);
      assert.equal(tr.amount_sol, 1, "the withdrawal was booked");
      const rd = TP.holdTakeProfitReading({ pnl_pct: 90, effective_pnl_pct: 90, pnl_basis: "sol", active_bin: -500, pnl_sol_rule: 0.9 }, tr);
      assert.equal(rd.ok, true);
      assert.ok(rd.pnl <= 30.5, `the rule tests the cost-basis figure, not 90 % (${rd.pnl})`);
      // With a consistent SOL PnL (◎0.9 before and after) the cost-basis figure is the pre-withdrawal 30 %.
      const c = scenario(t, "withdrawal_rerange_consistent", { rebal: 1, cap: 3 }, [
        ...steady(100, 30, -500, { net: 3, sol: 0.9 }), ...steady(200, 90, -500, { net: 1, sol: 0.9 }),
      ]);
      assert.equal(c.fired, null);
      const rc = TP.holdTakeProfitReading({ pnl_pct: 90, effective_pnl_pct: 90, pnl_basis: "sol", active_bin: -500, pnl_sol_rule: 0.9 }, S.getTrackedPosition(c.addr));
      assert.ok(Math.abs(rc.pnl - 30) < 0.1, `cost-basis figure ${rc.pnl}`);
      assert.equal(rd.raw_pnl, 90);
    });
  });

  test("a real climb after the withdrawal still fires once the cost-basis figure itself reaches the level", (t) => {
    t.mock.timers.enable({ apis: ["Date"] });
    withCfg(ENFORCE, () => {
      // after: capital ◎1, basis ≈ ◎1.4615; cost-basis 45 % needs SOL PnL ≥ 1.119 (plain ≥ 111.9 %).
      const climb = [];
      let L = 0.9, bin = -500;
      for (let k = 0; k < 40; k++) { bin += 1; L = (1 + L) * 1.01 - 1; climb.push({ pnl: +(L * 100).toFixed(2), sol: +L.toFixed(6), bin, dt: 10, net: 1 }); }
      const r = scenario(t, "withdrawal_then_climb", { rebal: 1, cap: 3 }, [
        ...steady(100, 30, -500, { net: 3, sol: 0.9 }), ...steady(80, 90, -500, { net: 1, sol: 0.9 }), ...climb, ...steady(20, +(L * 100).toFixed(2), bin, { net: 1, sol: +L.toFixed(6) }),
      ]);
      assert.ok(r.fired, JSON.stringify(r.causes));
      const tr = S.getTrackedPosition(r.addr);
      const B = tr.avg_cost_basis?.basis_sol ?? null;
      const pct = Number(/PnL (-?[\d.]+)%/.exec(r.fired.reason)[1]);
      const started = r.lines.find((l) => l.includes("at or over the 45% take-profit level"));
      const startPct = Number(/PnL \+?(-?[\d.]+)% at or over/.exec(started)[1]);
      assert.ok(startPct >= 45 && startPct < 46, `the streak starts when the cost-basis figure reaches the level (${startPct} %)`);
      assert.ok(pct >= 45, `fires on the cost-basis figure (${pct} %; the climb is 1 % a bin every 10 s)`);
      assert.ok(r.fired.pnl > 110, "plain percent far above the level when it fires");
      assert.ok(B == null || Math.abs(B - 1.4615) < 0.01, `basis ${B}`);
    });
  });

  test("provisional basis window: before the basis is stored the provisional one is used; no SOL PnL → not counted", (t) => {
    t.mock.timers.enable({ apis: ["Date"] });
    withCfg(ENFORCE, () => {
      const r = scenario(t, "provisional", { rebal: 1, cap: 3 }, [...steady(100, 30, -500, { net: 3, sol: 0.9 }), ...steady(2, 90, -500, { net: 1, sol: 0.9 })]);
      const tr = S.getTrackedPosition(r.addr);
      assert.ok(tr.avg_cost_basis_pending, "the capital change opened the marker");
      const rd = TP.holdTakeProfitReading({ pnl_pct: 90, pnl_basis: "sol", active_bin: -500, pnl_sol_rule: 0.9 }, tr);
      assert.equal(rd.cost_basis.provisional, true);
      assert.ok(rd.pnl < 31, `provisional figure ${rd.pnl}`);
      const none = TP.holdTakeProfitReading({ pnl_pct: 90, pnl_basis: "sol", active_bin: -500 }, tr);
      assert.deepEqual([none.ok, none.cause], [false, "cost_basis"], "fail closed without the SOL PnL");
    });
  });

  test("a top-up after the withdrawal: min(plain, cost basis) stays the lower figure; nothing fires on the capital change", (t) => {
    t.mock.timers.enable({ apis: ["Date"] });
    withCfg(ENFORCE, () => {
      // withdraw ◎2 (30 % → 90 % plain), resolve, then top up ◎1 (plain 90 % on ◎1 → 45 % on ◎2 for the same ◎0.9)
      const r = scenario(t, "withdraw_then_topup", { rebal: 1, cap: 3 }, [
        ...steady(100, 30, -500, { net: 3, sol: 0.9 }), ...steady(80, 90, -500, { net: 1, sol: 0.9 }), ...steady(120, 45, -500, { net: 2, sol: 0.9 }),
      ]);
      assert.equal(r.fired, null, JSON.stringify(r.fired));
      const tr = S.getTrackedPosition(r.addr);
      assert.equal(tr.amount_sol, 2);
      const rd = TP.holdTakeProfitReading({ pnl_pct: 45, pnl_basis: "sol", active_bin: -500, pnl_sol_rule: 0.9 }, tr);
      assert.ok(rd.ok && rd.pnl < 45, `tested figure ${rd.pnl} (plain 45, cost basis ${rd.cost_basis?.pnl_pct})`);
    });
  });

  test("a withdrawal on a NON-re-ranged position (percent on deposits) still never fires (reviewer withdrawal_nonrerange)", (t) => {
    t.mock.timers.enable({ apis: ["Date"] });
    withCfg(ENFORCE, () => {
      const r = scenario(t, "withdrawal_nonrerange", { rebal: 0, cap: 3 }, [...steady(100, 30, -500, { net: 3 }), ...steady(200, 30, -500, { net: 1 })]);
      assert.equal(r.fired, null);
    });
  });
});

// ── fix 2: Meteora's own figure on every basis, fail closed ─────────────────────────────────────
describe("fix 2 — Meteora's own figure: every basis, fail closed", () => {
  // An unindexed top-up is not in Meteora's figure: during each fake it shows the real level (10 %).
  const real10 = { rep: 10 };
  const timing = [
    ["restart_long_fake_20min", (t) => scenario(t, "restart_long_fake_20min", { rebal: 1 }, [...steady(100, 10, -500), ...steady(4, 80, -500, real10), { cmd: () => { HO._resetHeldReadingRefs(); I._resetHoldTakeProfitChains(); } }, ...steady(80, 80, -500, { ...real10, tag: "fake" }), ...steady(20, 10, -500)])],
    ["anchored_fake_40min", (t) => scenario(t, "anchored_fake_40min", { rebal: 1 }, [...steady(100, 10, -500), ...steady(160, 80, -500, { ...real10, tag: "fake" }), ...steady(20, 10, -500)])],
    ["anchored_fake_25min", (t) => scenario(t, "anchored_fake_25min", { rebal: 1 }, [...steady(100, 10, -500), ...steady(100, 80, -500, { ...real10, tag: "fake" }), ...steady(20, 10, -500)])],
    ["hold_during_fake_17min", (t) => scenario(t, "hold_during_fake_17min", { rebal: 1, hold: false }, [...steady(60, 10, -500), ...steady(8, 60, -500, real10), { cmd: (a) => S.setPositionHold(a, true, "x") }, ...steady(68, 60, -500, { ...real10, tag: "fake" }), ...steady(20, 10, -500)])],
  ];
  for (const [name, run] of timing) {
    test(`reviewer ${name} on a re-ranged position with Meteora's figure at the real level: does not fire`, (t) => {
      t.mock.timers.enable({ apis: ["Date"] });
      withCfg(ENFORCE, () => {
        const r = run(t);
        assert.equal(r.fired, null, JSON.stringify(r));
      });
    });
  }

  test("the same four with Meteora agreeing with every fake reading (worst case): the guard / settle / anchor still decide", (t) => {
    t.mock.timers.enable({ apis: ["Date"] });
    withCfg(ENFORCE, () => {
      const out = {};
      out.restart = scenario(t, "restart_own", { rebal: 1 }, [...steady(100, 10, -500), ...steady(4, 80, -500), { cmd: () => { HO._resetHeldReadingRefs(); I._resetHoldTakeProfitChains(); } }, ...steady(80, 80, -500), ...steady(20, 10, -500)]).fired;
      out.anchored40 = scenario(t, "anchored40_own", { rebal: 1 }, [...steady(100, 10, -500), ...steady(160, 80, -500), ...steady(20, 10, -500)]).fired;
      out.anchored25 = scenario(t, "anchored25_own", { rebal: 1 }, [...steady(100, 10, -500), ...steady(100, 80, -500), ...steady(20, 10, -500)]).fired;
      out.hold17 = scenario(t, "hold17_own", { rebal: 1, hold: false }, [...steady(60, 10, -500), ...steady(8, 60, -500), { cmd: (a) => S.setPositionHold(a, true, "x") }, ...steady(68, 60, -500), ...steady(20, 10, -500)]).fired;
      t.diagnostic(JSON.stringify(out));
      // The anchor (fix 3) keeps the anchored 40-min fake out; the restart / hold-set cases have no anchor
      // (the chain started at the fake) and rely on the settle time — documented as not covered.
      assert.equal(out.anchored40, null);
      assert.equal(out.anchored25, null);
    });
  });

  test("no Meteora figure (outage / stale basis-only copy / fallback row): a real reading over the level is not counted, logged once", (t) => {
    t.mock.timers.enable({ apis: ["Date"] });
    withCfg(ENFORCE, () => {
      const r = scenario(t, "alt_sources_no_meteora", { rebal: 1 }, [...steady(100, 40, -500), ...Array.from({ length: 6 }, (_, k) => ({ pnl: 46, bin: -490, dt: 12, src: k % 2 ? "management" : "poller", rep: null }))]);
      assert.equal(r.fired, null);
      assert.equal(r.causes.meteora_unavailable, 6);
      assert.equal(r.lines.filter((l) => l.includes("Meteora's own figure is unavailable — not counted")).length, 1);
      const ok = scenario(t, "alt_sources_meteora", { rebal: 1 }, [...steady(100, 40, -500), ...Array.from({ length: 6 }, (_, k) => ({ pnl: 46, bin: -490, dt: 12, src: k % 2 ? "management" : "poller", rep: 44 }))]);
      assert.ok(ok.fired, "with the figure (44 ≥ 40) it fires");
    });
  });
});

// ── fix 3: the total unexplained rise from the anchor ───────────────────────────────────────────
describe("fix 3 — cumulative slack", () => {
  test("reviewer creeping_3x4pp_topups (34 → 38 → 42 → 46 % at one bin): does not fire (fired at 46 % on 7fff75f)", (t) => {
    t.mock.timers.enable({ apis: ["Date"] });
    withCfg(ENFORCE, () => {
      const r = scenario(t, "creeping", { rebal: 1 }, [...steady(100, 34, -500), ...steady(4, 38, -500), ...steady(4, 42, -500), ...steady(20, 46, -500, { tag: "fake" })]);
      assert.equal(r.fired, null, JSON.stringify(r.fired));
      assert.ok(r.causes.unexplained_since_anchor > 0);
    });
  });

  test("reviewer small_topup (41 % + 4.9 pp at one bin, Meteora's figure at the real 41 %): does not fire (fired on 7fff75f)", (t) => {
    t.mock.timers.enable({ apis: ["Date"] });
    withCfg(ENFORCE, () => {
      for (const rebal of [0, 1]) {
        const r = scenario(t, `small_topup_${rebal}`, { rebal }, [...steady(100, 41, -500, { rep: 41 }), ...steady(12, 45.9, -500, { rep: 41, tag: "fake" }), ...steady(40, 41, -500, { rep: 41 })]);
        assert.equal(r.fired, null, `rebal ${rebal}: ${JSON.stringify(r.fired)}`);
        assert.equal(r.causes.unexplained_since_anchor, 12);
      }
    });
  });

  test("fee accrual absorbed step by step: 44 → 45.6 % over 40 min at one bin (0.04 pp a minute) still fires", (t) => {
    t.mock.timers.enable({ apis: ["Date"] });
    withCfg(ENFORCE, () => {
      const rows = [...steady(80, 40, -500)];
      for (let k = 0; k <= 160; k++) rows.push({ pnl: +(44 + k * 0.01).toFixed(2), bin: -500, dt: 15 });
      const r = scenario(t, "fees", { rebal: 1 }, rows);
      assert.ok(r.fired, JSON.stringify(r.causes));
    });
  });

  test("the anchor belongs to one hold: a new hold_set_at drops it; the same hold keeps it", () => {
    const anchor = { pnl: 44, bin: -500, at: 1 };
    const chain = { id: 1, start: 1, since: 1, anchored: true, anchor, hold_set_at: "2026-12-07T00:00:00.000Z" };
    assert.deepEqual(TP.chainForHold(chain, "2026-12-07T00:00:00.000Z").anchor, anchor);
    assert.equal(TP.chainForHold(chain, "2026-12-07T01:00:00.000Z").anchor, null);
    assert.equal(TP.chainForHold(chain, null).anchor, null, "released");
    const idx = fs.readFileSync(new URL("../index.js", import.meta.url), "utf8");
    assert.match(idx, /let chain = chainForHold\(_holdTpChains\.get\(p\.position\) \?\? null, tracked\.hold_set_at\);/);
  });
});

// ── fix 4: housekeeping ─────────────────────────────────────────────────────────────────────────
describe("fix 4 — housekeeping", () => {
  test("a rejected reading of a known cause is written at most once a minute (state.json writes counted)", (t) => {
    t.mock.timers.enable({ apis: ["Date"] });
    withCfg(ENFORCE, () => {
      const writes = [];
      const realWrite = fs.writeFileSync;
      t.mock.method(fs, "writeFileSync", function (p, ...rest) { if (String(p).includes("state.json")) writes.push(Date.now()); return realWrite.call(fs, p, ...rest); });
      // 10 min of a fake at 58.9 % (unexplained, bin unchanged), a reading every 5 s = 120 rejected readings
      let mark = 0;
      const r = scenario(t, "save_throttle", { rebal: 1 }, [...steady(60, 7.2, -471), { cmd: () => { mark = writes.length; } }, ...Array.from({ length: 120 }, () => ({ pnl: 58.9, bin: -471, dt: 5 }))]);
      assert.equal(r.causes.unexplained, 120);
      const during = writes.length - mark; // 7fff75f: 120 (one per reading)
      t.diagnostic(`state writes for 120 rejected readings: ${during}`);
      assert.ok(during <= 13, `at most ~1 a minute (${during})`);
    });
  });

  test("Telegram text says what is true", () => {
    const txt = I.holdTakeProfitAlertText({ pair: "X-SOL", pnlPct: 46.1, heldSec: 62, valuations: 3, levelPct: 45 });
    assert.match(txt, /each reading explained by the price move within 5 pp and confirmed by Meteora's own figure/);
    assert.doesNotMatch(txt, /every reading explained by the price move\./);
  });

  test("card field absent unless the mode is enforce and the position is held", () => {
    assert.deepEqual(TP.holdTakeProfitCardFields({ hold_mode: true }, { holdTakeProfitMode: "off", takeProfitPct: 45 }), {});
    assert.deepEqual(TP.holdTakeProfitCardFields({ hold_mode: false }, { holdTakeProfitMode: "enforce", takeProfitPct: 45 }), {});
    assert.deepEqual(TP.holdTakeProfitCardFields({ hold_mode: true }, { holdTakeProfitMode: "enforce", takeProfitPct: 45 }), { hold_take_profit_pct: 45 });
  });
});
