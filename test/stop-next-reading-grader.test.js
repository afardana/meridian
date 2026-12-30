// The grader of docs/experiments/stop-next-reading-confirm.md (scripts/experiments/lib.js stop_next_reading).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { gradeExperiment, actionFor, stopNextReadingRows, stopNextReadingChecks } from "../scripts/experiments/lib.js";
import { EXPERIMENTS } from "../scripts/experiments/definitions.js";

const DEF = EXPERIMENTS.find((e) => e.id === "stop-next-reading-confirm");
const NOW = Date.parse("2027-02-01T00:00:00Z");
let n = 0;
// a / b = PnL at which each would have confirmed (null = never); live = PnL at the live confirmation (null = it did not close)
const rec = ({ a = null, b = null, live = null, booked, fee = 3, cap = 1, episodes = 1, ...over }) => {
  const t = new Date(Date.parse("2027-01-01T00:00:00Z") + n++ * 3600_000).toISOString();
  const first = (p) => (p == null ? null : { at: t, pnl_pct: p, level_pct: -22.5, family: "stop_loss", capital_sol: cap });
  return {
    position: `P${n}`, pool_name: "X-SOL", recorded_at: new Date(Date.parse(t) + 60_000).toISOString(), amount_sol: cap, pnl_pct: booked, pnl_sol_net: (booked / 100) * cap,
    exit_family: live == null ? "trailing_tp" : "stop_loss",
    stop_confirm_shadow: { base_fee_pct: fee, a_first: first(a), b_first: first(b), episodes, counts: { confirmed: live == null ? 0 : 1 }, open: null, recent: episodes ? [{ first: { at: t }, live: live == null ? { outcome: "recovered", pnl_pct: -20 } : { outcome: "confirmed", pnl_pct: live } }] : [] },
    ...over,
  };
};
const stop = (o = {}) => rec({ a: -24, b: -25, live: -26, booked: -26.3, ...o });
const grade = (rs, now = NOW) => gradeExperiment(DEF, rs, { now });

test("registered: definition, doc and rule belong together, nothing is promoted by itself", () => {
  const doc = fs.readFileSync(new URL("../docs/experiments/stop-next-reading-confirm.md", import.meta.url), "utf8");
  assert.match(doc, /^config_key: stopConfirmShadowMode$/m);
  assert.equal(DEF.enforceBuilt, false);
  const r = grade(Array.from({ length: 25 }, () => stop()));
  assert.equal(r.verdict, "met");
  assert.equal(actionFor(r), "build_enforce");
});

test("Δ: against the live confirmation when it closed the position, else against booked + H; 0 without a confirmation", () => {
  const { rows } = stopNextReadingRows(DEF, [stop(), stop({ a: null, b: null }), rec({ a: -23, b: -21.5, booked: 5 }), rec({ b: -21.2, booked: -10, episodes: 0 })]);
  const { deltas, stats } = stopNextReadingChecks(rows, DEF);
  const near = (x, y) => assert.ok(Math.abs(x - y) < 1e-9, `${x} vs ${y}`);
  near(deltas[0].a, 0.02); near(deltas[0].b, 0.01);
  assert.deepEqual([deltas[1].a, deltas[1].b], [0, 0]);
  near(deltas[2].a, (-23 - 5.3) / 100); // H = 0.3 with fewer than 5 stops
  near(deltas[3].b, (-21.2 + 9.7) / 100);
  assert.equal(stats.false_alarms_a, 1);
  assert.equal(stats.false_alarms_b, 2);
});

test("a confirmed stop whose close failed and left a newer breach open is still a real stop", () => {
  const r = stop();
  r.stop_confirm_shadow.recent.push({ first: { at: r.recorded_at }, live: { outcome: "other", pnl_pct: null, why: "closed" } });
  const { deltas, stats } = stopNextReadingChecks(stopNextReadingRows(DEF, [r]).rows, DEF);
  assert.equal(stats.false_alarms_a, 0);
  assert.equal(stats.live_stop_closes, 1);
  assert.ok(Math.abs(deltas[0].a - 0.02) < 1e-9);
  const other = stop({ exit_family: "manual" });
  assert.equal(stopNextReadingChecks(stopNextReadingRows(DEF, [other]).rows, DEF).stats.live_stop_closes, 0, "booked under another reason");
});

test("false alarms, a tighter stop that does as well, too few cases, and what is left out", () => {
  const stops = (k, o) => Array.from({ length: k }, () => stop(o));
  const failed = (r) => r.checks.filter((c) => !c.pass).map((c) => c.name[0]).join("");
  const half = () => [...stops(20), rec({ a: -23, b: -21.5, booked: 5 })];
  const alarm = grade([...half(), ...half()]);
  assert.equal(failed(alarm), "4", "gain 0.80, cost 0.57");
  assert.equal(alarm.verdict, "not_met");
  const tight = grade(stops(25, { b: -24 }));
  assert.equal(failed(tight), "5");
  assert.equal(tight.verdict, "drop");
  assert.equal(grade(stops(25, { a: -27 })).verdict, "drop");
  assert.equal(failed(grade([stop({ cap: 100 }), ...stops(24, { a: -26.1, b: -26.2 })])), "23", "one large case carries it");
  const few = grade(stops(24));
  assert.equal(few.verdict, "insufficient");
  assert.equal(actionFor(few), "wait");
  assert.match(grade(stops(24), Date.parse("2027-04-01")).reason, /closed insufficient/);
  const out = stopNextReadingRows(DEF, [stop({ was_held: true }), stop({ capital_rebase: { last_at: "2028-01-01" } }), stop({ agent: { deferrals: [{}] } }), stop({ fee: 1 }), stop({ fee: null }), stop({ rebalance_leg: true }), stop()]);
  assert.equal(out.rows.length, 1);
  assert.equal(out.low_fee.length, 1);
  assert.equal(out.unknown_fee, 1);
  assert.deepEqual(Object.values(out.unusable), [1, 1, 1]);
});
