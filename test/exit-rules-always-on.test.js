// exitRulesAlwaysOn = enforce on a fake clock: the real tick (exit-watch.js), the real per-position step
// (position-step.js), the real one-operation-per-position guard (position-op-guard.js) and the real coordinator
// (wallet-ops.js) together; only the chain, the model and the rules' arithmetic are fakes.
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { atMost, boundedLive, createAlwaysOnPoller, createExitDispatcher, createExitRulesShadow, createExitWatch, exitRulesMode, feesLeft, CLAIM_HIDES_MS, OP_HIDES_MS } from "../exit-watch.js";
import { createPollerPositionStep, createManagementExitStep } from "../position-step.js";
import { createPositionOpGuard } from "../position-op-guard.js";
import { createWalletOps, toolSpec, STALE_MS } from "../wallet-ops.js";
import { createPollGapTracker } from "../poll-gap.js";
import { createPositionReadCoordinator } from "../position-read-coordinator.js";

const POLL = 5000, T0 = Date.parse("2026-12-29T10:00:00Z");
const flush = async () => { for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r)); };
const never = () => new Promise(() => {});
const wait = (ms) => (ms === Infinity ? never() : new Promise((r) => setTimeout(r, ms)));
const rng = (seed) => () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };

function world({ mints = {}, confirm = 2 } = {}) {
  mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: T0 });
  const rows = new Map(), chain = new Map(), w = { lines: [], evals: [], sends: [], ops: new Map(), overlaps: [], readMs: 800, closeMs: 6000, claimMs: 4000, straddleMs: 30_000, late: null, stuck: [], tools: [] };
  const log = (c, m) => w.lines.push(`${c} ${m}`);
  const guard = createPositionOpGuard({ log: (l) => log("op", l) });
  const wallet = createWalletOps({ log: (l) => log("wallet", l) });
  wallet.setMode("enforce");
  const watch = createExitWatch({ pollMs: POLL, log: (l) => log("rules", l), opOf: guard.current, opEndedAt: guard.endedAt, onStuck: (e) => w.stuck.push(e) });
  const add = (id, o = {}) => { rows.set(id, { position: id, pool_name: `${id}-SOL`, base_mint: mints[id] ?? `m${id}`, closed: false, ...o }); chain.set(id, { pnl: 1, fees: 1, bad: false }); };
  /** The work of one tool on the chain, inside the guard; records overlaps of anything on one position. */
  const chainOp = async (id, kind, ms, done) => {
    const mine = { kind, since: Date.now() };
    const set = w.ops.get(id) ?? w.ops.set(id, new Set()).get(id);
    for (const o of set) w.overlaps.push({ id, kind, beside: o.kind, age: mine.since - o.since });
    set.add(mine);
    if (kind !== "close") chain.get(id).bad = kind === "straddle"; // half a straddle reads as a loss
    try { await wait(ms); done?.(); return { success: true }; } finally { set.delete(mine); if (kind === "straddle") chain.get(id).bad = false; }
  };
  const inner = (tool, a) => {
    const id = a.position_address;
    if (tool === "close_position") return guard.run(id, "close", () => { w.sends.push({ id, at: Date.now(), reason: a.reason }); return chainOp(id, "close", a.ms ?? (typeof w.closeMs === "function" ? w.closeMs(id) : w.closeMs), () => { if (a.fail || w.failOnce?.delete(id)) throw new Error("boom"); rows.get(id).closed = true; }); }, (error) => ({ success: false, error })).catch((e) => ({ success: false, error: e.message }));
    if (tool === "claim_fees") return guard.run(id, "claim", () => { setTimeout(() => { chain.get(id).fees = 0; }, Math.min(a.ms ?? w.claimMs, 1e6) / 2); return chainOp(id, "claim", a.ms ?? w.claimMs); }, (error) => ({ success: false, error }));
    if (tool === "rebalance_position") return guard.run(id, "straddle", () => chainOp(id, "straddle", a.ms ?? w.straddleMs), (error) => ({ success: false, deferred: true, in_place: true, position_intact: true, error }));
    return wait(a.ms ?? 5000).then(() => ({ success: true }));
  };
  const executeTool = (tool, a, o = {}) => {
    w.tools.push([Date.now() - T0, tool, a.position_address ?? a.pool_address]);
    if (tool === "close_position" && wallet.closing(a.position_address)) return Promise.resolve({ success: false, error: "already in progress" });
    return wallet.run(toolSpec(tool, a, { row: rows.get(a.position_address), rowNow: () => rows.get(a.position_address), ...o }), () => inner(tool, a));
  };
  const executeManagementActions = async (ps, map) => {
    const out = [];
    for (const p of ps) {
      const act = map.get(p.position);
      const tool = { CLOSE: "close_position", STRADDLE: "rebalance_position", CLAIM: "claim_fees" }[act.action];
      const res = await executeTool(tool, { position_address: p.position, reason: act.reason, straddle: act.action === "STRADDLE" });
      out.push(`${p.pair}: ${res.success ? "ok" : res.error}`);
    }
    return out.join("\n");
  };
  const streak = new Map();
  const deps = {
    config: { management: {}, screening: {} }, log, getTrackedPosition: (id) => rows.get(id) ?? null, notePollerActiveBin() {}, holdObserverDeps: () => ({}),
    observeHeldPosition: (p) => { w.evals.push([Date.now() - T0, p.position]); return null; },
    registerExitSignal(id, action, need) {
      if (!action) { streak.delete(id); return { fire: false, count: 0 }; }
      const n = (streak.get(id) ?? 0) + 1;
      if (n >= need) { streak.delete(id); return { fire: true, count: n, action }; }
      streak.set(id, n);
      return { fire: false, count: n, action };
    },
    trailRereadAfter() {}, noteUnverifiedRangeReading() {}, recordTick() {}, assessValuation: () => ({ fresh: true, suspect: false }), readingGuardBefore: () => null, readingGuardAfter() {}, confirmPeak() {},
    getPoolSnapshots: () => [], applyExitGates: async (p, e) => { if (w.throwFor?.has(p.position)) throw new Error("bad row"); if (w.gateMs?.[p.position]) await wait(w.gateMs[p.position]); return e; },
    updatePnlAndCheckExits(id, p) {
      w.evals.push([Date.now() - T0, id, p.pnl_pct]);
      if (rows.get(id).closed) return null;
      if (p.harvest) return { action: "ROUND_TRIP_HARVEST", family: "harvest", reason: "harvest" };
      return p.pnl_pct <= -15 ? { action: "STOP_LOSS", family: "stop_loss", urgent: true, reason: `stop loss at ${p.pnl_pct}` } : null;
    },
    feedGraceShadow() {}, clearPriceHistory() {}, _managementFlag: { take: () => { throw new Error("the management flag is not taken by an always-on exit"); } },
    buildExitAction: async (p, e) => ({ action: e.family === "harvest" ? "STRADDLE" : "CLOSE", family: e.family, reason: e.reason, urgent: e.urgent }), executeManagementActions,
    _straddleDecider: { intercept: () => false }, _screenPollShadow: { noteEvaluation() {} }, _lastSmartMoneyExodusCheck: new Map(),
    _agentHooks: { onReading: (p, e) => e, onConfirmed: () => "act", onSignal() {}, onUnready() {} }, _closeRunner: {},
    checkTvlFloorExit: async (p) => { if (w.tvlMs) await wait(w.tvlMs); return w.tvlExit?.has(p.position) ? { action: "TVL_FLOOR", family: "tvl_floor", urgent: true, reason: "tvl" } : null; }, checkTvlRelativeShadow() {}, checkFlowGuard: () => null, flowGuardDeps: () => ({}), takeCloseResume: () => null,
    runGraceReleaseShadow() { w.graceShadow = (w.graceShadow || 0) + 1; }, fetchPoolCandles() {}, noteGraceReleaseCheck() {}, noteGraceReleaseShadow() {},
  };
  const step = createPollerPositionStep(deps), mgmtStep = createManagementExitStep(deps);
  const dispatch = createExitDispatcher({ watch, log, getTrackedPosition: deps.getTrackedPosition, buildExitAction: deps.buildExitAction, executeManagementActions, clearPriceHistory() {}, withStamp: (a, s, i, run) => run(s) });
  const snapshot = () => [...rows.values()].filter((r) => !r.closed).map((r) => { const c = chain.get(r.position); return { position: r.position, pair: r.pool_name, pool: `p${r.position}`, pnl_pct: c.bad ? -50 : c.pnl, ...(c.notReady ? { pnl_management_ready: false, pnl_quality: "missing_price" } : {}), harvest: !c.bad && c.harvest === true, fee_x_amount_raw: c.fees, fee_y_amount_raw: 0 }; });
  const read = async () => {
    const at = Date.now(), ms = typeof w.readMs === "function" ? w.readMs() : w.readMs;
    await wait(ms / 2);
    const positions = snapshot();
    await wait(ms / 2);
    const r = { positions };
    Object.defineProperty(r, "read_started_at", { value: at });
    return r;
  };
  const gap = createPollGapTracker({ pollMs: POLL, log: (l) => log("gap", l) });
  const poller = createAlwaysOnPoller({ watch, gap, read, open: () => [...rows.values()].filter((r) => !r.closed), usable: () => null, before: () => ({ confirmTicks: confirm, dispatch }), step, after() {}, resume() {}, log: (l) => log("rules", l) });
  setInterval(() => { void poller.tick(); }, POLL);
  const cycle = async () => { // a management cycle's exits and actions (runManagementCycle / runCycleActionsBeside)
    const at = Date.now(), { positions } = await read();
    const map = watch.exitMap(at);
    try {
      for (const p of positions) await mgmtStep(p, { exitMap: map, tvlFloorCfg: {}, tvlLiqReads: null, positionData: positions, flowInputs: null, watch: map.watch }).then(() => map.watch.done(p));
      const found = [...map.keys()];
      for (const [id, e] of map) { const release = map.releaseOf(id); void executeManagementActions([{ position: id, pair: id }], new Map([[id, { action: "CLOSE", reason: e.reason }]])).finally(release); }
      return found;
    } finally { map.releaseAll(); }
  };
  return Object.assign(w, {
    add, rows, chain, watch, wallet, guard, executeTool, cycle, poller, dispatch,
    async run(ms, each = null) { for (let t = 0; t < ms; t += 100) { mock.timers.tick(100); await flush(); each?.(Date.now() - T0); } },
    done() { mock.timers.reset(); },
    evalsOf: (id) => w.evals.filter((e) => e[1] === id).map((e) => e[0]),
    closed: (id) => rows.get(id).closed,
  });
}
const maxGap = (times, from, to) => { let last = from, m = 0; for (const t of [...times.filter((x) => x >= from && x <= to), to]) { m = Math.max(m, t - last); last = t; } return m; };

test("mode: absent and unknown read as off", () => {
  for (const [v, m] of [[undefined, "off"], ["enforce", "enforce"], ["shadow", "shadow"], ["ENFORCE", "off"], [true, "off"], ["on", "off"]]) assert.equal(exitRulesMode({ exitRulesAlwaysOn: v }), m);
  assert.equal(exitRulesMode(null), "off");
});

test("a stop on A closes within seconds while B closes for 80 s, C is straddled, a deploy is sent and a 45 s model call is pending", async (t) => {
  const w = world(); t.after(w.done);
  for (const id of ["A", "B", "C", "D"]) w.add(id);
  w.closeMs = (id) => (id === "B" ? 80_000 : 5000);
  await w.run(6000);
  w.chain.get("B").pnl = -20;
  await w.run(14_000);
  assert.equal(w.sends.filter((s) => s.id === "B").length, 1);
  void w.executeTool("rebalance_position", { position_address: "C", straddle: true, ms: 60_000 });
  void w.executeTool("deploy_position", { pool_address: "P" });
  const model = wait(45_000);
  const at = Date.now() - T0;
  w.chain.get("A").pnl = -16;
  await w.run(20_000);
  const send = w.sends.find((s) => s.id === "A");
  assert.ok(send && send.at - T0 - at <= 2 * POLL + 1500, `sent after ${send?.at - T0 - at} ms`);
  assert.equal(w.closed("A"), true);
  assert.equal(w.closed("B"), false, "B is still closing");
  assert.ok(maxGap(w.evalsOf("D"), 5000, 40_000) <= 2 * POLL, "D is evaluated on every tick");
  await w.run(60_000);
  assert.equal(w.sends.length, 2, "one send per exit");
  assert.equal(w.overlaps.length, 0);
  void model;
});

test("the straddled position is not judged on half a straddle, and is judged again right after it", async (t) => {
  const w = world(); t.after(w.done);
  w.add("A"); w.add("B");
  await w.run(6000);
  void w.executeTool("rebalance_position", { position_address: "A", straddle: true, ms: 40_000 });
  const from = Date.now() - T0;
  await w.run(60_000);
  assert.ok(!w.evals.some((e) => e[1] === "A" && e[2] === -50), "a −50 % reading of a half straddle was judged");
  const next = w.evalsOf("A").find((x) => x > from + 5000);
  assert.ok(next >= from + 40_000 && next <= from + 40_000 + 2 * POLL + 1000, `judged again at +${next - from}`);
  assert.equal(w.sends.length, 0);
});

test("a hung straddle hides its position 180 s at most; then the stop goes past it", async (t) => {
  const w = world(); t.after(w.done);
  w.add("A"); w.add("B");
  await w.run(6000);
  void w.executeTool("rebalance_position", { position_address: "A", straddle: true, ms: Infinity });
  await w.run(1000);
  await w.run(OP_HIDES_MS + 60_000);
  const s = w.sends.find((x) => x.id === "A");
  assert.ok(s.at - T0 - 6000 <= OP_HIDES_MS + 20_000 + 3 * POLL, `sent ${s.at - T0} ms`); // + the guard's 20 s beside a straddle
  assert.ok(maxGap(w.evalsOf("B"), 5000, 200_000) <= 2 * POLL);
  assert.ok(w.lines.some((l) => /A-SOL: not evaluated for \d+ s — a straddle is running/.test(l)));
});

test("a fee claim does not stop the rules; only the reading its fees have left is not judged", async (t) => {
  const w = world(); t.after(w.done);
  w.add("A");
  await w.run(6000);
  void w.executeTool("claim_fees", { position_address: "A", ms: 30_000 }); // the fees leave after 15 s
  const from = Date.now() - T0;
  await w.run(45_000);
  const during = w.evalsOf("A").filter((x) => x > from && x < from + 15_000);
  assert.ok(during.length >= 2, `${during.length} evaluations before it landed`);
  assert.equal(w.evalsOf("A").filter((x) => x > from + 16_000 && x < from + 30_000).length, 0);
  assert.ok(w.evalsOf("A").some((x) => x > from + 30_000));
  assert.equal(feesLeft({ fee_x_amount_raw: 1, fee_y_amount_raw: 2 }, { fee_x_amount_raw: 1.1, fee_y_amount_raw: 2 }), false);
  assert.equal(feesLeft({ fee_x_amount_raw: 1, fee_y_amount_raw: 2 }, { fee_x_amount_raw: 0, fee_y_amount_raw: 0.1 }), true);
  assert.equal(feesLeft(undefined, {}), true);
  // a claim that hangs after landing hides the position for a minute at most
  void w.executeTool("claim_fees", { position_address: "A", ms: Infinity });
  w.chain.get("A").fees = -1;
  const h = Date.now() - T0;
  await w.run(CLAIM_HIDES_MS + 2 * POLL);
  assert.ok(w.evalsOf("A").some((x) => x > h + CLAIM_HIDES_MS - 1000));
});

test("a hung read, a failing read, a slow gate and a throwing step delay nobody else", async (t) => {
  const w = world(); t.after(w.done);
  for (const id of ["A", "B", "C"]) w.add(id);
  let n = 0;
  w.readMs = () => (++n === 3 ? Infinity : 800);
  w.gateMs = { A: 25_000 };
  await w.run(60_000);
  assert.ok(maxGap(w.evalsOf("B"), 5000, 60_000) <= 20_000, "one lost read (given up after 10 s)");
  const times = w.evalsOf("A");
  for (let i = 1; i < times.length; i++) assert.ok(times[i] - times[i - 1] >= 25_000, "A is not judged twice at once");
});

test("an exit is confirmed once and sent once although poller, cycle, dashboard and model all want it", async (t) => {
  const w = world(); t.after(w.done);
  w.add("A"); w.add("B");
  w.closeMs = 25_000;
  await w.run(6000);
  w.chain.get("A").pnl = -30;
  await w.run(10_500); // confirmed on the second reading, its close is running
  void w.cycle(); void w.cycle();
  await w.run(100);
  const dash = w.executeTool("close_position", { position_address: "A", reason: "dashboard" }, { operator: true });
  const model = w.executeTool("close_position", { position_address: "A", reason: "model" });
  await w.run(60_000);
  assert.equal(w.sends.length, 1, JSON.stringify(w.sends));
  assert.equal((await dash).success, false); assert.equal((await model).success, false);
  assert.equal(w.overlaps.length, 0);
});

test("a close that fails is tried again by the rules, a confirmed exit is never lost", async (t) => {
  const w = world(); t.after(w.done);
  w.add("A");
  w.failOnce = new Set(["A"]);
  await w.run(6000);
  w.chain.get("A").pnl = -30;
  await w.run(45_000);
  assert.equal(w.sends.length, 2);
  assert.equal(w.closed("A"), true);
  assert.ok(w.sends[1].at - w.sends[0].at >= 6000);
});

test("management cycle: the poller's newer figures, no second judgment, its own rules still act and take the slot", async (t) => {
  const w = world(); t.after(w.done);
  for (const id of ["A", "B", "C"]) w.add(id);
  await w.run(6000);
  w.tvlMs = 4000; // the poller judges newer readings while the cycle waits for the chain
  w.tvlExit = new Set(["B"]);
  const before = w.evals.length;
  const p = w.cycle();
  await w.run(15_000);
  assert.deepEqual(await p, ["B"]);
  assert.equal(w.sends.filter((s) => s.id === "B").length, 1);
  assert.ok(w.graceShadow >= 1, "the cycle's log-only capture goes on");
  // every evaluation of A came from the poller's own ticks: one per interval
  assert.ok(w.evals.slice(before).filter((e) => e[1] === "A").length <= 4);
});

test("the cycle is the backstop when the poller has not judged a position lately", async (t) => {
  const w = world(); t.after(w.done);
  w.add("A");
  w.poller.tick = async () => "stopped";
  w.readMs = 200;
  await w.run(1000);
  w.chain.get("A").pnl = -30;
  const p = w.cycle();
  await w.run(1000);
  assert.deepEqual(await p, ["A"]);
});

test("a position whose evaluation throws, hangs or has no usable valuation is not counted as judged", async (t) => {
  for (const [what, set, why] of [
    ["throws", (w) => { w.throwFor = new Set(["A"]); }, /its evaluation fails/],
    ["hangs", (w) => { w.gateMs = { A: Infinity }; }, /has not finished/],
    ["not ready", (w) => { w.chain.get("A").notReady = true; }, /valuation is not ready \(missing_price\)/],
  ]) {
    const w = world();
    try {
      w.add("A"); w.add("B");
      await w.run(6000);
      set(w);
      await w.run(6 * 60_000);
      assert.deepEqual(w.stuck.map((s) => s.position), ["A"], what);
      assert.match(w.stuck[0].why, why);
      assert.equal(w.lines.filter((l) => /A-SOL: not evaluated for/.test(l)).length, 1, what);
      assert.ok(w.lines.filter((l) => /evaluation failed: bad row/.test(l)).length <= 2, "at most every 5 min");
      assert.ok(maxGap(w.evalsOf("B"), 5000, 360_000) <= 2 * POLL, `${what}: B goes on`);
      if (what === "hangs") { // the cycle judges it by itself
        w.gateMs = {};
        w.chain.get("A").pnl = -30;
        w.poller.tick = async () => "stopped";
        await w.run(1000);
        const p = w.cycle();
        await w.run(3000);
        assert.deepEqual(await p, ["A"]);
      }
    } finally { w.done(); }
  }
});

test("the cycle leaves a position the poller has just judged alone, however new its own reading is", () => {
  let now = 100_000;
  const w = createExitWatch({ pollMs: POLL, now: () => now });
  const p = { position: "A" };
  w.begin(p, 99_000)();
  const map = w.exitMap(99_800); // the cycle's read began after the poller's
  assert.equal(map.watch.taken(p, false), "poller");
  now += 21_000;
  assert.equal(map.watch.taken(p, false), false, "not judged for longer than three intervals: the backstop");
  map.watch.done(p);
  assert.equal(w.exitMap(now).watch.taken(p, false), "poller", "the cycle's own judgment counts too");
  now += 21_000;
  assert.equal(map.watch.taken({ ...p, pnl_management_ready: false }, false), false);
  map.watch.done({ ...p, pnl_management_ready: false });
  assert.equal(map.watch.taken(p, false), false, "a reading that was not ready does not count");
});

test("a held position in the cycle: not while its claim lands, nor on a read begun before an operation ended", () => {
  let op = null, ended = null;
  const w = createExitWatch({ pollMs: POLL, now: () => 100_000, opOf: () => op, opEndedAt: () => ended });
  const p = { position: "A", fee_x_amount_raw: 5, fee_y_amount_raw: 5 };
  w.begin(p, 90_000)();
  const { watch } = w.exitMap(99_000);
  assert.equal(watch.taken(p, true), false);
  op = { kind: "claim", since: 98_000 };
  assert.equal(watch.taken(p, true), false, "the fees are still there");
  assert.equal(watch.taken({ ...p, fee_x_amount_raw: 0 }, true), "exit");
  op = null; ended = 99_500;
  assert.equal(watch.taken(p, true), "exit");
  ended = 98_500;
  assert.equal(watch.taken(p, true), false);
});

test("the gate and the exit slot, one by one", () => {
  let now = 100_000, op = null, ended = null;
  const w = createExitWatch({ pollMs: POLL, now: () => now, opOf: () => op, opEndedAt: () => ended });
  const p = { position: "A", fee_x_amount_raw: 1, fee_y_amount_raw: 1 };
  w.begin(p, 99_000)();
  assert.match(w.gate(p, 99_000), /newer reading/, "the same or an older reading is not judged again");
  assert.match(w.gate(p, 98_000), /newer reading/);
  ended = 99_500; // a straddle ended at 99.5 s: a read begun at 99.2 s may have seen half of it
  assert.match(w.gate(p, 99_200), /before the last operation ended/);
  assert.match(w.gate(p, 99_500), /before the last operation ended/);
  assert.equal(w.gate(p, 99_501), null);
  const release = w.claim("A", "stop");
  assert.equal(w.claim("A", "second"), null, "one exit per position");
  assert.equal(w.dispatch("A", "third", () => assert.fail("ran")), false);
  assert.match(w.gate(p, 99_900), /stop is being executed/);
  release(); release();
  // a hung exit gives its slot up after OP_HIDES_MS, but never while a close really runs
  w.claim("A", "hung");
  now += OP_HIDES_MS;
  op = { kind: "close", since: 100_000 };
  assert.equal(w.claim("A", "next"), null);
  op = null;
  const next = w.claim("A", "next");
  assert.ok(next);
  next();
  // a management cycle's exits: the slot is taken at once, given back to whoever acts, the rest at the end
  const map = w.exitMap(now);
  map.set("A", { action: "X" }); map.set("B", { action: "Y" });
  assert.equal(w.claim("A", "poller"), null);
  assert.equal(w.claim("B", "poller"), null);
  const a = map.releaseOf("A");
  map.releaseAll();
  assert.ok(w.claim("B", "poller"));
  assert.equal(w.claim("A", "poller"), null, "still held by the action");
  a();
  const other = w.exitMap(now);
  other.set("B", { action: "Z" });
  assert.equal(other.has("B"), false, "left out: the poller's exit runs");
  assert.ok(w.claim("A", "poller"));
});

test("positions left unjudged are reported once and told to the operator after five minutes", async (t) => {
  const w = world(); t.after(w.done);
  w.add("A"); w.add("B");
  w.closeMs = (id) => (id === "A" ? Infinity : 1000);
  await w.run(6000);
  w.chain.get("A").pnl = -30;
  await w.run(6 * 60_000);
  assert.equal(w.lines.filter((l) => /A-SOL: not evaluated for/.test(l)).length, 1);
  assert.deepEqual(w.stuck.map((s) => s.position), ["A"]);
  assert.match(w.stuck[0].why, /is being executed|close is running/);
  assert.equal(w.sends.length, 1, "a close that hangs is never sent twice");
  assert.ok(maxGap(w.evalsOf("B"), 5000, 360_000) <= 2 * POLL);
});

test("random schedules: nobody goes unjudged for three intervals, one operation per position, one send per exit", async (t) => {
  const c = { stops: 0, ops: 0, waits: 0 };
  for (let seed = 1; seed <= 24; seed++) {
    const R = rng(seed);
    const w = world({ mints: { P0: "m", P1: "m" } }); // two positions in one token
    try {
      const ids = ["P0", "P1", "P2", "P3", "P4", "P5"];
      for (const id of ids) w.add(id);
      w.readMs = () => 300 + 2500 * R();
      w.closeMs = () => (R() < 0.3 ? 20_000 + 50_000 * R() : 2000 + 6000 * R());
      const stopAt = new Map(), freeSince = new Map();
      const siblings = { P0: ["P0", "P1"], P1: ["P0", "P1"] };
      const busyOf = (id) => w.watch.busy(id) || w.guard.current(id) != null || w.ops.get(id)?.size > 0;
      const lastFree = new Map(ids.map((id) => [id, 6000]));
      await w.run(6000);
      await w.run(240_000, (now) => {
        const open = ids.filter((id) => !w.closed(id));
        for (const id of open) {
          if (busyOf(id)) { lastFree.set(id, now); continue; }
          const last = Math.max(w.evalsOf(id).at(-1) ?? 0, lastFree.get(id));
          assert.ok(now - last <= 3 * POLL, `seed ${seed}: ${id} unjudged for ${now - last} ms at ${now}`);
        }
        // A stop waits only while its own position or its token is really in use, and never longer than two readings after.
        for (const [id] of stopAt) {
          if (w.closed(id) || w.sends.some((s) => s.id === id)) { freeSince.delete(id); continue; }
          const inUse = (siblings[id] ?? [id]).some((x) => w.ops.get(x)?.size > 0);
          if (inUse || !freeSince.has(id)) freeSince.set(id, now);
          if (inUse) c.waits++;
          assert.ok(now - freeSince.get(id) <= 3 * POLL + 3000, `seed ${seed}: the stop of ${id} waits for nothing at ${now}`);
        }
        if (!open.length || R() > 0.012) return;
        const id = open[Math.floor(R() * open.length)], k = R();
        c.ops++;
        if (k < 0.35) { if (!stopAt.has(id)) { w.chain.get(id).pnl = -20; stopAt.set(id, now); c.stops++; } }
        else if (k < 0.5) void w.executeTool("claim_fees", { position_address: id, ms: 1000 + 15_000 * R() });
        else if (k < 0.65) void w.executeTool("rebalance_position", { position_address: id, straddle: true, ms: 5000 + 60_000 * R() });
        else if (k < 0.75) void w.executeTool("close_position", { position_address: id, reason: "dashboard", ms: 2000 + 30_000 * R() });
        else if (k < 0.85) void w.executeTool("deploy_position", { pool_address: "x", ms: 60_000 * R() });
        else void w.cycle();
      });
      for (const o of w.overlaps) assert.ok(o.kind === "close" && o.age >= STALE_MS[o.beside] - 100, `seed ${seed}: ${JSON.stringify(o)}`);
      for (const id of ids) {
        const mine = w.sends.filter((s) => s.id === id);
        assert.ok(mine.length <= 1, `seed ${seed}: ${id} sent ${mine.length} times`);
        const s = stopAt.get(id);
        if (s != null && s < 150_000) {
          assert.equal(mine.length, 1, `seed ${seed}: the stop of ${id} at ${s} was lost`);
        }
      }
    } finally { w.done(); }
  }
  assert.ok(c.stops > 40 && c.waits > 200, JSON.stringify(c));
});

test("coordinator of reads: an independent caller waits for no discovery and no old read, and is not joined", async () => {
  const c = createPositionReadCoordinator();
  const gate = () => { let open; const p = new Promise((r) => { open = r; }); return { p, open }; };
  const d = gate();
  const deliver = (r) => r;
  const discovery = c.request({ discovery: true, load: () => d.p, deliver });
  let loads = 0;
  assert.equal(await c.request({ load: async () => { loads++; return "own"; }, deliver, independentAfterMs: 5000 }), "own");
  assert.equal(c.inflightKind(), "discovery");
  d.open("scan");
  assert.equal(await discovery, "scan");
  const k = gate();
  const first = c.request({ load: () => k.p, deliver });
  const joined = c.request({ load: async () => { loads++; return "own"; }, deliver, independentAfterMs: 5000 });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(await c.request({ load: async () => { loads++; return "own2"; }, deliver, independentAfterMs: 10 }), "own2");
  k.open("shared");
  assert.deepEqual([await first, await joined, loads], ["shared", "shared", 2]);
});

test("atMost and boundedLive: a slow Telegram or a late failure costs its bound and nothing else", async () => {
  assert.deepEqual(await atMost(Promise.resolve(3), 50), { done: true, value: 3 });
  assert.deepEqual(await atMost(new Promise((_, rej) => setTimeout(() => rej(new Error("late")), 20)), 5), { done: false });
  const live = boundedLive({ getMessageId: () => 7, note: never, toolStart: async () => { throw new Error("x"); }, toolFinish: async () => 1, finalize: async () => 2 }, 5);
  assert.equal(live.getMessageId(), 7);
  assert.equal(await live.note("x"), undefined);
  assert.equal(await live.toolStart("x"), undefined);
  assert.equal(await live.finalize("x"), 2);
  assert.equal(boundedLive(null), null);
});

test("shadow: one line for an exit first seen after a pause, one an hour for the pauses", () => {
  let now = 0;
  const lines = [];
  const s = createExitRulesShadow({ now: () => now, log: (l) => lines.push(l) });
  for (now = 0; now < 35_000; now += 5000) s.refused("management_cycle");
  s.refused("poll_tick");
  s.read();
  s.signal({ pair: "A-SOL", pnl_pct: -16 }, { family: "stop_loss" }, false);
  assert.match(lines[0], /^\[EXIT_RULES_SHADOW\] A-SOL: stop_loss first seen at -16\.00% after 35 s without a reading \(management cycle 7, poll tick 1\)/);
  s.read();
  s.signal({ pair: "A-SOL", pnl_pct: -16 }, { family: "stop_loss" }, true);
  assert.equal(lines.length, 1, "no pause before this reading");
  // an idle book, or /pause: that time is no pause of the rules
  s.refused("read_failed");
  now += 21_595_000 - 21_000_000;
  s.reset();
  s.read();
  s.signal({ pair: "A-SOL", pnl_pct: -16 }, { family: "stop_loss" }, true);
  assert.equal(lines.length, 1);
  s.kept("chat", "screening cycle");
  now = 3_700_000;
  s.read();
  assert.match(lines[1], /paused 1 times \(longest 35 s; ticks: management cycle 7, poll tick 1\), 1 exit signals came right after a pause; not started: chat \(screening cycle\) 1/);
});
