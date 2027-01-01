// Efficiency review Q1 (2026-12-01): the PnL poller can run during a screening cycle outside the
// deploy section, behind screeningPollerMode (off | shadow | enforce, ships off).
//
// index.js cannot be driven with fakes (it starts timers, RPC and Telegram), so the decisions live
// in management-tail.js (pollerSkipReason) and screening-poller.js (the exclusive section and the
// shadow bookkeeping), which index.js calls; the tests drive those for real and pin the index.js /
// agent.js wiring by source checks. Each test says which kind it is.
import { indexSource } from "./index-source.js"; // index.js with position-step.js put back inline
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.PERSIST_BACKEND = "json";
process.env.DRY_RUN = "true";
process.env.OPENAI_API_KEY ||= "mock-key";
process.env.MERIDIAN_DATA_DIR ||= fs.mkdtempSync(path.join(os.tmpdir(), "meridian-q1-"));

import { test } from "node:test";
import assert from "node:assert/strict";

const { pollerSkipReason } = await import("../management-tail.js");
const SP = await import("../screening-poller.js");
const { createPollGapTracker } = await import("../poll-gap.js");
const { modeFor } = await import("../rule-mode.js");

const read = (f) => fs.readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
const IDX = indexSource();

// The parent's function (ad16741 management-tail.js), verbatim — the truth table mode off must keep.
function parentPollerSkipReason({ managementBusy = false, screeningBusy = false, pollBusy = false, discoveryBusy = false, skimSendInFlight = false } = {}) {
  if (pollBusy) return "poll_tick";
  if (managementBusy) return "management_cycle";
  if (screeningBusy) return "screening_cycle";
  if (discoveryBusy) return "discovery";
  if (skimSendInFlight) return "skim_broadcast";
  return null;
}
const FLAGS = ["managementBusy", "screeningBusy", "pollBusy", "discoveryBusy", "skimSendInFlight"];
function* allFlagSets() {
  for (let m = 0; m < 1 << FLAGS.length; m++) {
    const o = {};
    FLAGS.forEach((f, i) => { o[f] = !!(m & (1 << i)); });
    yield o;
  }
}

// seeded PRNG (mulberry32)
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// A virtual clock: sleep(ms) resolves when the clock reaches it; run() advances timer by timer and
// lets every microtask settle in between (setImmediate runs after the microtask queue is empty).
function virtualClock() {
  let t = 0;
  let seq = 0;
  const timers = [];
  const now = () => t;
  const sleep = (ms) => new Promise((r) => { timers.push({ at: t + Math.max(0, Number(ms) || 0), seq: seq++, r }); });
  const settle = () => new Promise((r) => setImmediate(r));
  async function run(maxSteps = 100_000) {
    await settle();
    let steps = 0;
    while (timers.length) {
      if (++steps > maxSteps) throw new Error("virtual clock: too many steps (livelock?)");
      timers.sort((a, b) => a.at - b.at || a.seq - b.seq);
      const x = timers.shift();
      t = x.at;
      x.r();
      await settle();
    }
  }
  return { now, sleep, run, pending: () => timers.length };
}

// ─── mode parse + config key ─────────────────────────────────────────────────
test("rule-mode: screeningPollerMode — absent and any unknown value read as off; strict case (behavioural)", () => {
  for (const v of ["off", "shadow", "enforce"]) assert.equal(SP.screeningPollerMode({ screeningPollerMode: v }), v);
  for (const v of [undefined, null, "", " ", "ENFORCE", "Shadow", " enforce", "on", true, 1, {}, []]) {
    assert.equal(SP.screeningPollerMode({ screeningPollerMode: v }), "off", String(v));
    assert.equal(modeFor("screeningPollerMode", v), "off", String(v));
  }
  assert.equal(SP.screeningPollerMode(null), "off");
  assert.equal(SP.screeningPollerMode(undefined), "off");
});

test("config: lives in the pnl section, ships off, read at startup; NOT an update_config key (behavioural + source)", async () => {
  const { config } = await import("../config.js");
  assert.equal(config.pnl.screeningPollerMode, "off");
  assert.match(read("config.js"), /screeningPollerMode: modeFor\("screeningPollerMode", u\.screeningPollerMode\),/);
  // not reloaded (reloadScreeningThresholds) and not mapped by update_config
  const cfg = read("config.js");
  const reload = cfg.slice(cfg.indexOf("export function reloadScreeningThresholds("));
  assert.ok(!reload.includes("screeningPollerMode"), "hot reload must not change it (startup only)");
  assert.ok(!read("tools/executor.js").includes("screeningPollerMode"), "update_config must not know the key");
  // a model asking for it gets it refused and nothing changes
  const { executeTool } = await import("../tools/executor.js");
  const res = await executeTool("update_config", { changes: { screeningPollerMode: "enforce" }, reason: "test" });
  assert.equal(config.pnl.screeningPollerMode, "off");
  assert.ok(JSON.stringify(res).includes("screeningPollerMode"), `refusal names the key: ${JSON.stringify(res)}`);
  assert.notEqual(res?.success, true);
});

// ─── mode off: the poller's skip decisions are the parent's ───────────────────
test("mode off / shadow: pollerSkipReason equals the parent's function on every flag combination (behavioural, brute force)", () => {
  let n = 0;
  for (const f of allFlagSets()) {
    // what index.js passes in modes off and shadow: the exclusive section is never entered
    // (no toolGate) and screeningPollerEnforce is false
    assert.equal(pollerSkipReason({ ...f, screeningExclusive: false, screeningPollerEnforce: false }), parentPollerSkipReason(f), JSON.stringify(f));
    assert.equal(pollerSkipReason(f), parentPollerSkipReason(f), JSON.stringify(f));
    n++;
  }
  assert.equal(n, 32);
  assert.equal(pollerSkipReason(), null);
});

test("mode enforce: the screening flag refuses a tick only inside the deploy section; every other guard unchanged (behavioural)", () => {
  for (const f of allFlagSets()) {
    const outside = pollerSkipReason({ ...f, screeningExclusive: false, screeningPollerEnforce: true });
    const expectOutside = parentPollerSkipReason({ ...f, screeningBusy: false });
    assert.equal(outside, expectOutside, `outside the section ${JSON.stringify(f)}`);
    const inside = pollerSkipReason({ ...f, screeningExclusive: true, screeningPollerEnforce: true });
    const expectInside = f.pollBusy ? "poll_tick" : f.managementBusy ? "management_cycle" : "screening_deploy";
    assert.equal(inside, expectInside, `inside the section ${JSON.stringify(f)}`);
  }
});

// ─── the exclusive section ───────────────────────────────────────────────────
test("exclusive section: active synchronously, waits for the tick in flight, refuses past the bound without running fn (behavioural)", async () => {
  const clk = virtualClock();
  let tick = true;
  const lines = [];
  const ex = SP.createScreeningExclusive({ isPollerTickActive: () => tick, now: clk.now, sleep: clk.sleep, maxWaitMs: 1_000, pollMs: 100, log: (l) => lines.push(l) });
  let ran = 0;
  const p = ex.run("deploy_position", async () => { ran++; return "v"; });
  assert.equal(ex.active(), true, "active before the first await");
  setTimeout(() => {}, 0);
  clk.sleep(450).then(() => { tick = false; });
  await clk.run();
  const r = await p;
  assert.equal(r.ran, true);
  assert.equal(r.value, "v");
  assert.ok(r.waited_ms >= 450 && r.waited_ms <= 550, String(r.waited_ms));
  assert.equal(ex.active(), false);
  assert.equal(ran, 1);
  // a tick that never ends: refused at the bound, fn not run, section released
  tick = true;
  const p2 = ex.run("deploy_position", async () => { ran++; });
  await clk.run();
  const r2 = await p2;
  assert.deepEqual({ ran: r2.ran, refused: r2.refused }, { ran: false, refused: true });
  assert.ok(r2.waited_ms >= 1_000 && r2.waited_ms < 1_100);
  assert.equal(ran, 1, "the deploy is refused, never forced");
  assert.equal(ex.active(), false);
  assert.match(lines[0], /^\[SCREEN_POLL\] deploy_position: a PnL poller tick \(and the close it may be running\) was still in flight after 1 s — not starting the deploy_position \(screeningPollerMode=enforce\)$/);
  // fn throwing propagates and releases; a throwing probe counts as "tick in flight" (conservative)
  tick = false;
  await assert.rejects(ex.run("deploy_position", async () => { throw new Error("boom"); }), /boom/);
  assert.equal(ex.active(), false);
  const ex2 = SP.createScreeningExclusive({ isPollerTickActive: () => { throw new Error("x"); }, now: clk.now, sleep: clk.sleep, maxWaitMs: 300, pollMs: 100 });
  const p3 = ex2.run("deploy_position", async () => "never");
  await clk.run();
  assert.equal((await p3).refused, true);
});

test("exclusive section: two transaction tools of one model step run one after the other (behavioural)", async () => {
  const clk = virtualClock();
  const ex = SP.createScreeningExclusive({ isPollerTickActive: () => false, now: clk.now, sleep: clk.sleep });
  const spans = [];
  const job = (id, d) => ex.run("deploy_position", async () => { const s = clk.now(); await clk.sleep(d); spans.push([id, s, clk.now()]); });
  const a = job("a", 300); const b = job("b", 100);
  assert.equal(ex.active(), true);
  await clk.run();
  await Promise.all([a, b]);
  assert.deepEqual(spans, [["a", 0, 300], ["b", 300, 400]]);
  assert.equal(ex.active(), false);
});

/**
 * One simulated schedule on a virtual clock: the real pollerSkipReason and the real exclusive
 * section, a poller firing every 5 s whose tick reads (1–3 s) and sometimes fires a close (2–25 s),
 * and a screening cycle (fetch, LLM wait, then a deploy through the section, then "other").
 * Returns the close / deploy intervals and what happened.
 */
async function simulateSchedule(seed, mode) {
  const R = rng(seed);
  const clk = virtualClock();
  const st = { screeningBusy: false, tickActive: false, managementBusy: false };
  const closes = []; const deploys = []; const ticksRan = { during: 0, outside: 0 }; const refused = [];
  const maxWaitMs = R() < 0.3 ? 2_000 + Math.floor(R() * 4_000) : 60_000;
  const ex = SP.createScreeningExclusive({ isPollerTickActive: () => st.tickActive, now: clk.now, sleep: clk.sleep, maxWaitMs, pollMs: 100 });
  const enforce = mode === "enforce";
  const end = 120_000 + Math.floor(R() * 60_000);
  let ticksStarted = 0; let ticksFinished = 0;

  async function tick() {
    const skip = pollerSkipReason({ managementBusy: st.managementBusy, screeningBusy: st.screeningBusy, pollBusy: st.tickActive, screeningExclusive: ex.active(), screeningPollerEnforce: enforce && st.screeningBusy });
    if (skip) { refused.push(skip); return; }
    st.tickActive = true; ticksStarted++;
    if (st.screeningBusy) ticksRan.during++; else ticksRan.outside++;
    try {
      await clk.sleep(1_000 + Math.floor(R() * 2_000)); // position read
      if (R() < 0.35) {
        st.managementBusy = true; // the poller's own close holds the cycle flag, as in index.js
        const s = clk.now();
        try { await clk.sleep(2_000 + Math.floor(R() * 23_000)); } finally { st.managementBusy = false; }
        closes.push([s, clk.now()]);
      }
    } finally { st.tickActive = false; ticksFinished++; }
  }
  async function poller() {
    while (clk.now() < end) { await clk.sleep(5_000); void tick(); }
  }
  async function screening() {
    await clk.sleep(Math.floor(R() * 20_000));
    while (clk.now() < end - 40_000) {
      st.screeningBusy = true;
      try {
        await clk.sleep(500 + Math.floor(R() * 8_000)); // pre-checks + fetch
        await clk.sleep(2_000 + Math.floor(R() * 30_000)); // LLM wait
        if (R() < 0.8) {
          const doDeploy = async () => { const s = clk.now(); await clk.sleep(1_000 + Math.floor(R() * 15_000)); deploys.push([s, clk.now()]); return "deployed"; };
          const r = enforce ? await ex.run("deploy_position", doDeploy) : { ran: true, value: await doDeploy(), waited_ms: 0 };
          if (r.refused) deploys.push(["refused", r.waited_ms, maxWaitMs]);
        }
        await clk.sleep(Math.floor(R() * 3_000)); // after the loop
      } finally { st.screeningBusy = false; }
      await clk.sleep(5_000 + Math.floor(R() * 40_000));
    }
  }
  const all = Promise.all([poller(), screening()]);
  await clk.run();
  await all;
  return { closes, deploys, ticksRan, refused, ticksStarted, ticksFinished, pending: clk.pending(), active: ex.active() };
}

test("no overlap, no deadlock: 2,000 seeded schedules — a poller close never overlaps the deploy section; every deploy runs or is refused within its bound (behavioural)", async () => {
  let deploysRan = 0, deploysRefused = 0, closesTotal = 0, ticksDuring = 0, closesDuringCycle = 0;
  for (let seed = 1; seed <= 2_000; seed++) {
    const s = await simulateSchedule(seed, "enforce");
    assert.equal(s.pending, 0, `seed ${seed}: timers left`);
    assert.equal(s.active, false, `seed ${seed}: section still held`);
    assert.equal(s.ticksStarted, s.ticksFinished, `seed ${seed}: a tick never finished`);
    for (const d of s.deploys) {
      if (d[0] === "refused") {
        deploysRefused++;
        assert.ok(d[1] >= d[2] && d[1] <= d[2] + 100, `seed ${seed}: refused after ${d[1]} ms, bound ${d[2]}`);
        continue;
      }
      deploysRan++;
      for (const c of s.closes) {
        const overlap = c[0] < d[1] && d[0] < c[1];
        assert.ok(!overlap, `seed ${seed}: close [${c}] overlaps deploy [${d}]`);
      }
    }
    closesTotal += s.closes.length;
    ticksDuring += s.ticksRan.during;
    if (s.ticksRan.during > 0 && s.closes.length) closesDuringCycle++;
  }
  // the schedules really exercised the interesting cases
  assert.ok(deploysRan > 1_000, `deploys ran ${deploysRan}`);
  assert.ok(deploysRefused > 0, `deploys refused ${deploysRefused}`);
  assert.ok(closesTotal > 1_000, `closes ${closesTotal}`);
  assert.ok(ticksDuring > 1_000, `ticks during screening ${ticksDuring}`);
  assert.ok(closesDuringCycle > 100);
});

test("mode off on the same schedules: no tick ever runs during a screening cycle (behavioural)", async () => {
  for (let seed = 1; seed <= 300; seed++) {
    const s = await simulateSchedule(seed, "off");
    assert.equal(s.ticksRan.during, 0, `seed ${seed}`);
    assert.ok(!s.refused.includes("screening_deploy"));
  }
});

// ─── a close during the LLM wait: the deploy check sees the fresh state ───────
test("a poller close during the LLM wait: the deploy's check (run inside the section) reads the count and balance after the close, never a half state (behavioural, fake executor)", async () => {
  // The fake ledger stands in for the chain: the close flips `closing` while its transactions run,
  // and the check records what it read. In the real executor that check is runSafetyChecks'
  // deploy_position case (force-fresh getMyPositions + getWalletBalances), which executeTool runs
  // inside the gate's fn — pinned by the source test below.
  for (const startDeployMidClose of [false, true]) {
    const clk = virtualClock();
    const ledger = { positions: 2, sol: 1.0, closing: false };
    const st = { screeningBusy: true, tickActive: false };
    const ex = SP.createScreeningExclusive({ isPollerTickActive: () => st.tickActive, now: clk.now, sleep: clk.sleep });
    const seen = [];
    const goalText = { positions: ledger.positions, sol: ledger.sol }; // computed before the LLM wait
    async function pollerTickWithClose() {
      assert.equal(pollerSkipReason({ screeningBusy: st.screeningBusy, screeningExclusive: ex.active(), screeningPollerEnforce: true }), null);
      st.tickActive = true;
      try {
        await clk.sleep(1_000);
        ledger.closing = true;
        await clk.sleep(8_000);
        ledger.positions -= 1; ledger.sol += 0.5; ledger.closing = false;
      } finally { st.tickActive = false; }
    }
    const checkThenSend = async () => {
      seen.push({ ...ledger, at: clk.now() });
      if (ledger.positions >= 3) return { pass: false, reason: "max positions" };
      if (ledger.sol < 0.4 + 0.2) return { pass: false, reason: "insufficient SOL" };
      await clk.sleep(3_000); // send + confirm
      ledger.positions += 1; ledger.sol -= 0.4;
      return { success: true };
    };
    void clk.sleep(2_000).then(pollerTickWithClose);
    const deployAt = startDeployMidClose ? 5_000 : 20_000;
    const done = clk.sleep(deployAt).then(() => ex.run("deploy_position", checkThenSend));
    await clk.run();
    const r = await done;
    assert.equal(r.ran, true);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].closing, false, "the check never reads a close half-way");
    assert.equal(seen[0].positions, 1, "fresh count after the close, not the goal text's");
    assert.equal(seen[0].sol, 1.5);
    assert.equal(goalText.positions, 2);
    if (startDeployMidClose) assert.ok(seen[0].at >= 11_000, "the deploy waited for the close to finish");
  }
});

test("what the deploy re-validates at send time (source-level: executor.js has no seam for a fake position read)", () => {
  const ex = read("tools/executor.js");
  const caseStart = ex.indexOf('    case "deploy_position": {');
  const deployCase = ex.slice(caseStart, ex.indexOf('    case "rebalance_position": {', caseStart));
  // pool thresholds read live (config.screening at check time), fresh position count + duplicates, fresh balance
  assert.match(deployCase, /await validateDeployPoolThresholds\(\{ \.\.\.args, existing_position: false \}\)/);
  assert.match(deployCase, /const positions = await getMyPositions\(\{ force: true \}\);/);
  assert.match(deployCase, /const slots = deploySlotDecision\(positions\.positions, args\.pool_address\);\n\s+if \(slots\.reason\) return/);
  assert.match(deployCase, /duplicateBaseTokenDecision\(\{/);
  assert.match(deployCase, /const balance = await getWalletBalances\(\);\n\s+const balanceProblem = deployBalanceRefusal\(amountY, balance\.sol, \{ pro: poolThresholds\.pro \}\);/);
  assert.match(deployCase, /const amountProblem = deployAmountRefusal\(amountY, /);
  // the amount itself is the model's argument (from the goal text's Deploy: figure); it is bounded,
  // not recomputed from the fresh balance (positionSizePct)
  assert.ok(!deployCase.includes("computeDeployAmount"));
  // the checks run inside executeTool, before the tool function
  const et = ex.slice(ex.indexOf("async function executeToolInner("));
  assert.ok(et.indexOf("runSafetyChecks(name") > 0 && et.indexOf("runSafetyChecks(name") < et.indexOf("const result = await fn("));
  // the pool cooldown a close sets is checked again by deployPosition
  assert.match(read("tools/dlmm.js"), /if \(process\.env\.DRY_RUN !== "true" && isPoolOnCooldown\(pool_address\)\) \{/);
});

// ─── wiring (source-level) ─────────────────────────────────────────────────
test("index.js / agent.js wiring: the gate only in enforce, the whole executeTool inside it, the flag still spans the cycle (source-level)", () => {
  const ag = read("agent.js");
  assert.match(ag, /const \{ interactive = false, onToolStart = null, onToolFinish = null, toolGate = null \} = options;/);
  assert.match(ag, /const execute = \(\{ atTurn \} = \{\}\) => \(functionName === "deploy_position"\n\s+\? executeTool\(functionName, functionArgs, \{ \.\.\.\(defaultRangeDeploys \? \{ defaultRange: true \} : \{\}\), modelCall: [^\n]+, atTurn, llmTook: llmTiming\.took\(\) \}\)\n\s+: executeTool\(functionName, functionArgs, \{ atTurn, llmTook: llmTiming\.took\(\) \}\)\);\n\s+const result = typeof toolGate === "function" \? await toolGate\(functionName, execute, functionArgs\) : await execute\(\);/);
  assert.equal((ag.match(/executeTool\(functionName, functionArgs/g) || []).length, 2);
  // index.js: toolGate only in enforce; the gate runs transaction tools in the section
  assert.match(IDX, /\.\.\.\(_screeningCycleMode === "enforce" \? \{ toolGate: \(name, run\) => screeningToolGate\(name, run, \(r\) => \{ gateRefusal = r; \}\) \} : \{\}\),/);
  assert.match(IDX, /async function screeningToolGate\(name, run, onRefused = null\) \{\n\s+if \(!TX_TOOLS\.has\(name\)\) return run\(\);\n\s+const r = await _screeningExclusive\.run\(name, run\);\n\s+if \(r\.ran\) return r\.value;/);
  // the refusal goes back to the cycle; the model is told the system DEFERRED it (no "report NO DEPLOY")
  const gate = IDX.slice(IDX.indexOf("async function screeningToolGate("), IDX.indexOf("// Declined-candidates suppressor"));
  assert.match(gate, /onRefused\?\.\(\{ tool: name, waited_ms: r\.waited_ms \?\? null \}\)/);
  assert.match(gate, /reason: `DEFERRED by the system: /);
  assert.ok(!/report NO DEPLOY/i.test(gate), "the refusal must not tell the model to report NO DEPLOY");
  // the cycle's bookkeeping goes through the pure function, with the refusal
  assert.match(IDX, /const outcome = screeningOutcomeBookkeeping\(\{\n\s+deploySucceeded, deployAttempted, noToolFallback, gateRefused: !!gateRefusal, refusedPools: previewRefusedPools\(checks\), candidateFp: preview\.fp,\n\s+verdictCacheEnabled: config\.screening\.verdictCacheEnabled, passing, content, now: Date\.now,\n\s+\}\);\n\s+if \(!deployAttempted && !noToolFallback\) markPreviewRefusals[^\n]*\n\s+if \(outcome\.declined !== "keep"\) _lastDeclinedCandidates = outcome\.declined;\n\s+rememberRefusals\([^\n]*\n\s+if \(outcome\.clearVerdictCache\) _verdictCache\.clear\(\);[^\n]*\n\s+for \(const \[k, v\] of outcome\.verdictEntries\) _verdictCache\.set\(k, v\);/);
  const cyc0 = IDX.slice(IDX.indexOf("export async function runScreeningCycle("), IDX.indexOf("async function maybeRelaxOnStarvation("));
  assert.equal((cyc0.match(/_lastDeclinedCandidates = /g) || []).length, 1, "the fingerprint is written only through the outcome");
  assert.equal((cyc0.match(/_verdictCache\.set\(/g) || []).length, 1);
  assert.match(cyc0, /reason: outcome\.decision\.useContent \? stripThink\(content\)\.slice\(0, 500\) : outcome\.decision\.reason,/);
  // the section waits for a position read in flight before the deploy check
  assert.match(IDX, /beforeRun: async \(kind\) => \{\n\s+const w = await waitForPositionReadsIdle\(SCREENING_EXCLUSIVE_READ_IDLE_MS\);/);
  assert.match(read("tools/dlmm.js"), /export function waitForPositionReadsIdle\(maxMs = 5_000\) \{ return _positionReads\.waitIdle\(\{ maxMs \}\); \}/);
  assert.match(IDX, /isPollerTickActive: \(\) => _pnlPollTickActive,/);
  // the mode is taken once at the cycle start, right after the flag is set
  assert.match(IDX, /_screeningBusy = true; \/\/ set immediately[^\n]*\n\s+_screeningLastTriggered = Date\.now\(\);\n\s+_screeningCycleMode = parseScreeningPollerMode\(config\.pnl\);/);
  // every clear of the flag in the cycle goes through releaseScreeningBusy (5 sites), none left bare
  const cyc = IDX.slice(IDX.indexOf("export async function runScreeningCycle("), IDX.indexOf("async function maybeRelaxOnStarvation("));
  assert.equal((cyc.match(/releaseScreeningBusy\(\);/g) || []).length, 5);
  assert.ok(!/_screeningBusy = false;/.test(cyc));
  assert.match(IDX, /function releaseScreeningBusy\(\) \{\n\s+_screeningBusy = false;\n\s+requestTelegramQueueDrain\(\);[^\n]*\n\s+if \(_screeningCycleMode === "shadow"\) _screenPollShadow\.endCycle\(\);\n\}/);
  // the poller's guard passes both new flags; the shadow refusal note only in shadow
  assert.match(IDX, /screeningExclusive: _screeningExclusive\.active\(\), screeningPollerEnforce: _screeningCycleMode === "enforce" \}\);/);
  assert.match(IDX, /if \(pollSkip === "screening_cycle" && _screeningCycleMode === "shadow"\) \{/);
  // the poller tick flag is set synchronously right after the guard (no await between check and set)
  const g = IDX.indexOf("const pollSkip = pollerSkipReason(");
  const set = IDX.indexOf("_pnlPollTickActive = true;", g);
  assert.ok(set > g && !IDX.slice(g, set).includes("await "), "an await between the poller's check and its flag would race the section");
  // the section's start is synchronous too (holders++ before the first await)
  const sp = read("screening-poller.js");
  const runBody = sp.slice(sp.indexOf("async function run(kind, fn) {"));
  assert.ok(runBody.indexOf("holders++") < runBody.indexOf("await "));
  // engineBusy (the dashboard's restart guard) and in_flight unchanged
  assert.match(IDX, /function engineBusy\(\) \{\n\s+return busy \|\| _managementBusy \|\| _screeningBusy;\n\}/);
  assert.match(IDX, /if \(_screeningBusy\) kinds\.push\("screening_cycle"\);/);
});

test("other readers of _screeningBusy keep today's meaning: the flag spans the whole cycle in every mode (source-level)", () => {
  const unchanged = [
    [/export async function runScreeningCycle\(\{ silent = false \} = \{\}\) \{\n\s+if \(_screeningBusy \|\| _commandCloseInFlight \|\| busy\) \{/, "second screening cycle"],
    [/if \(_screeningBusy \|\| _managementBusy \|\| _opportunityPollBusy\) return;/, "opportunity poll"],
    [/const runReconciliation = async \(attempt = 0\) => \{\n\s+if \(_managementBusy \|\| _screeningBusy\) \{/, "state reconciliation"],
    [/const ataSweepTask = cron\.schedule\(`30 3 \* \* \*`, async \(\) => \{\n\s+if \(_managementBusy \|\| _screeningBusy \|\| busy\) return;/, "daily ATA sweep"],
    [/const baselineTask = cron\.schedule\(`50 \* \* \* \*`, async \(\) => \{\n\s+if \(_managementBusy \|\| _screeningBusy \|\| busy\) \{/, "baseline scan"],
    [/managementBusy: _managementBusy, screeningBusy: _screeningBusy, chatBusy: busy, pollerTick: _pnlPollTickActive,/, "skimmer"],
    [/canDrain: \(\) => _telegramQueue\.length > 0 && !_managementBusy && !_screeningBusy && !busy,/, "Telegram queue"],
    [/if \(_pnlDiscoveryPending && !_managementBusy && !_screeningBusy\) \{/, "discovery after a tick"],
  ];
  for (const [re, what] of unchanged) assert.match(IDX, re, what);
});

// ─── shadow ────────────────────────────────────────────────────────────────
function shadowHarness() {
  let t = 1_000_000;
  const lines = [];
  const sh = SP.createScreenPollShadow({ now: () => t, log: (l) => lines.push(l) });
  return { sh, lines, at: (v) => { t = v; }, now: () => t };
}

test("shadow: one summary line per affected cycle with the phase split, ticks and the first tick's exit signal; counters (behavioural)", () => {
  const h = shadowHarness();
  const T0 = 1_000_000;
  h.at(T0); h.sh.beginCycle();
  h.at(T0 + 2_000); h.sh.noteRefusedTick();
  h.at(T0 + 4_000); h.sh.setPhase("llm");
  for (const dt of [5_000, 10_000, 15_000, 20_000]) { h.at(T0 + dt); h.sh.noteRefusedTick(); }
  h.at(T0 + 28_000); h.sh.setPhase("other");
  h.at(T0 + 29_000); h.sh.noteRefusedTick();
  h.at(T0 + 31_000); h.sh.endCycle();
  assert.equal(h.lines.length, 0, "the line waits for the first tick");
  assert.equal(h.sh.beginFirstTick(T0 + 30_000), false, "a read that started before the cycle ended is not the first tick after");
  assert.equal(h.sh.beginFirstTick(T0 + 33_000), true);
  h.sh.noteEvaluation({ family: "trailing_tp", pnl_pct: 2.08, registered: true, fired: false });
  h.sh.noteEvaluation({ family: null, pnl_pct: 0.4, registered: false, fired: false });
  h.sh.finishFirstTick();
  assert.equal(h.lines.length, 1);
  assert.equal(h.lines[0], "[SCREEN_POLL_SHADOW] screening paused the poller 31 s (4 s fetch, 24 s LLM, 3 s other; 6 ticks) — first tick after: 1 exit signal (trailing_tp, pnl 2.1 %), up to 31 s earlier in enforce (screeningPollerMode=shadow)");
  const st = h.sh.stats();
  assert.equal(st.cycles, 1);
  assert.equal(st.cycles_affected, 1);
  assert.deepEqual(st.ticks_refused, { fetch: 1, llm: 4, deploy: 0, other: 1 });
  assert.deepEqual(st.paused_s, { fetch: 4, llm: 24, deploy: 0, other: 3 });
  assert.deepEqual(st.signals_by_family, { trailing_tp: 1 });
  assert.equal(st.first_tick_evaluations, 2);
  assert.equal(st.pause_p90_s, 31);
  assert.deepEqual(st.stop_class, []);

  // a stop-class fire, a deploy section, and a cycle with no refused tick (no line)
  h.at(T0 + 100_000); h.sh.beginCycle();
  h.sh.setPhase("llm"); h.at(T0 + 120_000); h.sh.noteRefusedTick();
  h.sh.setPhase("deploy"); h.at(T0 + 125_000); h.sh.noteRefusedTick();
  h.at(T0 + 135_000); h.sh.setPhase("llm"); h.sh.setPhase("other"); h.at(T0 + 136_000); h.sh.endCycle();
  h.sh.beginFirstTick(T0 + 138_000);
  h.sh.noteEvaluation({ family: "stop_loss", pnl_pct: -15.24, registered: true, fired: true });
  h.sh.finishFirstTick();
  assert.equal(h.lines[1], "[SCREEN_POLL_SHADOW] screening paused the poller 21 s (0 s fetch, 20 s LLM, 1 s other; 1 tick) + 15 s deploy section (1 tick, refused in enforce too) — first tick after: 1 exit fired (stop_loss, pnl -15.2 %), up to 18 s earlier in enforce (screeningPollerMode=shadow)");
  const st2 = h.sh.stats();
  assert.deepEqual(st2.fires_by_family, { stop_loss: 1 });
  assert.equal(st2.stop_class.length, 1);
  assert.deepEqual({ ...st2.stop_class[0], at: undefined }, { at: undefined, family: "stop_loss", pnl_pct: -15.24, fired: true, delay_s: 18 });

  h.at(T0 + 200_000); h.sh.beginCycle(); h.at(T0 + 230_000); h.sh.endCycle(); // nothing refused (no tracked position)
  assert.equal(h.sh.beginFirstTick(T0 + 231_000), false);
  assert.equal(h.lines.length, 2);
  assert.equal(h.sh.stats().cycles, 3);
  assert.equal(h.sh.stats().cycles_affected, 2);

  // an affected cycle followed by another cycle before any tick read: reported without a first tick
  h.at(T0 + 300_000); h.sh.beginCycle(); h.at(T0 + 305_000); h.sh.noteRefusedTick(); h.at(T0 + 310_000); h.sh.endCycle();
  h.at(T0 + 312_000); h.sh.beginCycle();
  assert.match(h.lines[2], /screening paused the poller 10 s \(10 s fetch, 0 s LLM, 0 s other; 1 tick\) — first tick after: no poller tick read positions before the next screening cycle \(screeningPollerMode=shadow\)$/);
  h.sh.endCycle();
  // no evaluation on the first tick (no positions)
  h.at(T0 + 400_000); h.sh.beginCycle(); h.sh.noteRefusedTick(); h.at(T0 + 405_000); h.sh.endCycle();
  h.sh.beginFirstTick(T0 + 406_000); h.sh.finishFirstTick();
  assert.match(h.lines[3], /first tick after: no exit signal \(0 positions evaluated\)/);
});

test("shadow: bounded memory and never throws, whatever it is fed (behavioural)", () => {
  const h = shadowHarness();
  for (let i = 0; i < 1_000; i++) {
    h.at(i * 100_000); h.sh.beginCycle(); h.sh.noteRefusedTick(); h.sh.setPhase("llm"); h.at(i * 100_000 + 20_000); h.sh.endCycle();
    h.sh.beginFirstTick(i * 100_000 + 21_000);
    for (let k = 0; k < 3; k++) h.sh.noteEvaluation({ family: `fam${i}`, registered: true, fired: i % 2 === 0, pnl_pct: -20 });
    h.sh.noteEvaluation({ family: "stop_loss", fired: true, pnl_pct: -16 });
    h.sh.finishFirstTick();
  }
  const st = h.sh.stats();
  assert.ok(st.recent_pauses_s.length <= SP.SCREEN_POLL_SHADOW_MAX_PAUSES);
  assert.ok(st.stop_class.length <= SP.SCREEN_POLL_SHADOW_MAX_STOP_EVENTS);
  assert.ok(Object.keys(st.signals_by_family).length <= 50);
  assert.ok(Object.keys(st.fires_by_family).length <= 51);
  // garbage in, nothing thrown
  const bad = SP.createScreenPollShadow({ now: () => { throw new Error("clock"); }, log: () => { throw new Error("log"); } });
  assert.doesNotThrow(() => {
    bad.setPhase("llm"); bad.noteRefusedTick(); bad.endCycle(); bad.finishFirstTick();
    bad.beginCycle(); bad.setPhase("nonsense"); bad.setPhase(null); bad.noteRefusedTick(); bad.endCycle();
    bad.beginFirstTick(NaN); bad.beginFirstTick("x"); bad.beginFirstTick(undefined);
    bad.noteEvaluation(null); bad.noteEvaluation(); bad.noteEvaluation({ family: { evil: 1 }, pnl_pct: "x", registered: "yes" });
    bad.finishFirstTick(); bad.stats();
  });
  const nanClock = SP.createScreenPollShadow({ now: () => NaN, log: () => {} });
  assert.doesNotThrow(() => { nanClock.beginCycle(); nanClock.noteRefusedTick(); nanClock.setPhase("llm"); nanClock.endCycle(); nanClock.beginFirstTick(5); nanClock.noteEvaluation({ family: "x", registered: true }); nanClock.finishFirstTick(); nanClock.stats(); });
});

test("shadow changes no decision: the poller's skip decisions and the order of the simulated side effects equal mode off's (behavioural)", async () => {
  // The same schedule driven twice. In shadow, index.js only adds tracker calls (which return
  // nothing the poller reads); the decision inputs are the same flags as off.
  async function run(mode, seed) {
    const R = rng(seed);
    const clk = virtualClock();
    const st = { screeningBusy: false, tickActive: false };
    const events = [];
    const sh = mode === "shadow" ? SP.createScreenPollShadow({ now: clk.now, log: () => {} }) : null;
    async function tick() {
      const skip = pollerSkipReason({ screeningBusy: st.screeningBusy, pollBusy: st.tickActive, screeningExclusive: false, screeningPollerEnforce: false });
      if (skip) { events.push(`skip:${skip}@${clk.now()}`); if (skip === "screening_cycle" && sh) sh.noteRefusedTick(); return; }
      st.tickActive = true; events.push(`tick@${clk.now()}`);
      const first = sh?.hasPending() ? sh.beginFirstTick(clk.now()) : false;
      try { await clk.sleep(1_000 + Math.floor(R() * 1_500)); if (first) sh.noteEvaluation({ family: "trailing_tp", registered: true }); }
      finally { if (first) sh.finishFirstTick(); st.tickActive = false; }
    }
    async function poller() { while (clk.now() < 200_000) { await clk.sleep(5_000); void tick(); } }
    async function cycle() {
      while (clk.now() < 160_000) {
        await clk.sleep(3_000 + Math.floor(R() * 20_000));
        st.screeningBusy = true; sh?.beginCycle(); events.push(`cycle+@${clk.now()}`);
        await clk.sleep(1_000 + Math.floor(R() * 5_000)); sh?.setPhase("llm");
        await clk.sleep(5_000 + Math.floor(R() * 20_000)); sh?.setPhase("other");
        st.screeningBusy = false; sh?.endCycle(); events.push(`cycle-@${clk.now()}`);
      }
    }
    const all = Promise.all([poller(), cycle()]);
    await clk.run(); await all;
    return { events, stats: sh?.stats() };
  }
  for (let seed = 1; seed <= 100; seed++) {
    const off = await run("off", seed);
    const shadow = await run("shadow", seed);
    assert.deepEqual(shadow.events, off.events, `seed ${seed}`);
    assert.ok(shadow.stats.cycles >= 1);
  }
});

test("shadow wiring in index.js: refusal note, first tick hooks, phases (source-level)", () => {
  assert.match(IDX, /try \{ if \(getTrackedPositions\(true\)\.length > 0\) _screenPollShadow\.noteRefusedTick\(\); \} catch \{/);
  assert.match(IDX, /_pollGap\.noteRead\(pollReadStartedAt\);[^\n]*\n\s+if \(_screenPollShadow\.hasPending\(\)\) screenFirstTick = _screenPollShadow\.beginFirstTick\(pollReadStartedAt\) === true;/);
  assert.match(IDX, /const registration = registerExitSignal\([^\n]+\n\s+readingGuardAfter\([^\n]+\n\s+if \(screenFirstTick\) _screenPollShadow\.noteEvaluation\(\{ family: exit\?\.family \?\? null, pnl_pct: p\.pnl_pct, registered: !!exit\?\.action && Number\(registration\?\.count\) >= 1, fired: !!\(exit\?\.action && registration\?\.fire\) \}\);/);
  assert.match(IDX, /\} finally \{\n(?:\s+\/\/[^\n]*\n)+\s+if \(resumeCloses\) await finishHalfClosed\(\)[^\n]*\n\s+if \(screenFirstTick\) _screenPollShadow\.finishFirstTick\(\);[^\n]*\n\s+_pnlPollBusy = false;\n\s+_pnlPollTickActive = false;/);
  assert.match(IDX, /function screenPollPhase\(phase\) \{\n\s+if \(_screeningCycleMode === "shadow"\) _screenPollShadow\.setPhase\(phase\);\n\}/);
  assert.match(IDX, /screenPollPhase\("llm"\);[\s\S]{0,4200}?const \{ content, noToolFallback \} = await agentLoop\(goal, /);
  assert.match(IDX, /if \(TX_TOOLS\.has\(name\)\) screenPollPhase\("deploy"\);/);
  assert.match(IDX, /if \(TX_TOOLS\.has\(name\)\) screenPollPhase\("llm"\);/);
  assert.match(IDX, /\}\);\n\s+screenPollPhase\("other"\);[^\n]*\n(\s+\/\/[^\n]*\n)+\s+const outcome = screeningOutcomeBookkeeping\(\{/);
  assert.match(IDX, /export function getScreenPollShadowStats\(\) \{ return _screenPollShadow\.stats\(\); \}/);
  // no Telegram from the shadow
  const sp = read("screening-poller.js");
  assert.ok(!/sendHTML|sendMessage|telegram/i.test(sp.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, "")));
});

// ─── [PNL_POLL_GAP] causes per mode ────────────────────────────────────────
test("poll gap: mode off lines and counts are exactly as before; the deploy section is its own cause, listed only when it refused ticks (behavioural)", () => {
  const mk = () => { const lines = []; let t = 0; const g = createPollGapTracker({ pollMs: 5000, now: () => t, log: (l) => lines.push(l) }); return { g, lines, at: (v) => { t = v; } }; };
  // off / shadow: a whole screening cycle refused the ticks
  const a = mk();
  a.g.noteRead(0);
  for (let i = 0; i < 8; i++) a.g.noteRefused(pollerSkipReason({ screeningBusy: true }));
  const ra = a.g.noteRead(45_000);
  assert.equal(ra.cause, "screening_cycle");
  assert.deepEqual(Object.keys(ra.counts), ["management_cycle", "dust_sweep", "health_check", "screening_cycle", "poll_tick", "discovery", "skim_broadcast", "read_failed", "stale_snapshot", "slot_regression", "unknown"]);
  assert.equal(a.lines[0], "[PNL_POLL_GAP] positions unread for 45 s (threshold 20 s) — screening 8 ticks, management cycle 0, dust sweep 0, health check 0, previous poller tick or its close 0, owner discovery 0, skim send 0, read failed 0, stale snapshot 0, slot regression 0, never reached the poller 0");
  assert.equal(a.g.stats().since_start.screening_deploy, undefined);
  // enforce: only the deploy section refuses — cause "screening deploy", never "screening"
  const b = mk();
  b.g.noteRead(0);
  for (let i = 0; i < 6; i++) b.g.noteRefused(pollerSkipReason({ screeningBusy: true, screeningExclusive: true, screeningPollerEnforce: true }));
  b.g.noteRefused("poll_tick");
  const rb = b.g.noteRead(40_000);
  assert.equal(rb.cause, "screening_deploy");
  assert.equal(rb.counts.screening_cycle, 0);
  assert.equal(rb.counts.screening_deploy, 6);
  assert.match(b.lines[0], /^\[PNL_POLL_GAP\] positions unread for 40 s \(threshold 20 s\) — screening deploy 6 ticks, management cycle 0, dust sweep 0, health check 0, screening 0, previous poller tick or its close 1, /);
  b.at(40_000);
  assert.deepEqual(b.g.stats().since_start.screening_deploy, { count: 1, total_s: 40, max_s: 40 });
  assert.deepEqual(b.g.stats().last_24h.screening_deploy, { count: 1, total_s: 40, max_s: 40 });
  // enforce, outside the section: the screening flag is no reason at all
  assert.equal(pollerSkipReason({ screeningBusy: true, screeningPollerEnforce: true }), null);
  // a deploy-section count below another cause is still listed (it is > 0)
  const c = mk();
  c.g.noteRead(0);
  c.g.noteRefused("screening_deploy");
  for (let i = 0; i < 5; i++) c.g.noteRefused("management_cycle");
  c.g.noteRead(35_000);
  assert.match(c.lines[0], /never reached the poller 0, screening deploy 1$/);
});

// ─── review fix 1: a deploy the section deferred is not the model's decline ───
// The parent's inline bookkeeping (index.js before this fix, verbatim apart from the variables
// becoming fields), to prove the extracted function is identical without a gate refusal — with one
// deliberate difference since 2026-12-25: a model failure (noToolFallback) leaves the declined
// fingerprint alone, so the same candidate set is shown to a model again on the next cycle — and
// since 2026-12-27 a second one: with no deploy attempted it writes no no_deploy decision either.
function parentBookkeeping({ deploySucceeded, deployAttempted, noToolFallback, candidateFp, verdictCacheEnabled, passing, content, now }) {
  const out = { declined: null, cleared: false, verdict: [], decisions: [] };
  if (deploySucceeded) {
    out.declined = { fp: null, at: 0 };
    out.cleared = true;
  } else {
    out.declined = candidateFp ? { fp: candidateFp, at: now() } : { fp: null, at: 0 };
    if (!noToolFallback && !deployAttempted && verdictCacheEnabled !== false) {
      for (const { pool } of passing) {
        out.verdict.push([pool.pool, { at: now(), mcap: Number(pool.mcap) || 0, holders: Number(pool.holders) || 0, fee_tvl: Number(pool.fee_active_tvl_ratio) || 0, name: pool.name || null }]);
      }
    }
  }
  if (/⛔\s*NO DEPLOY/i.test(content)) out.decisions.push({ type: "no_deploy", summary: "LLM chose no deploy" });
  else if (!deploySucceeded && !(noToolFallback && !deployAttempted)) out.decisions.push({ type: "no_deploy", summary: deployAttempted ? "Deploy attempt did not succeed" : "No successful deploy in screening cycle" });
  return out;
}
const PASSING = [
  { pool: { pool: "PoolA111", mcap: 500_000, holders: 900, fee_active_tvl_ratio: 0.8, name: "A-SOL" } },
  { pool: { pool: "PoolB222", mcap: "x", holders: null, name: "" } },
];
const counterClock = () => { let n = 1_000; return () => n++; };

test("fix 1: without a gate refusal the bookkeeping is the parent's on every combination, except that a model failure writes no fingerprint and no decision (behavioural, brute force)", () => {
  let n = 0;
  for (const deploySucceeded of [false, true]) for (const deployAttempted of [false, true]) for (const noToolFallback of [false, true])
  for (const candidateFp of [null, "PoolA111,PoolB222"]) for (const verdictCacheEnabled of [undefined, true, false])
  for (const content of ["⛔ NO DEPLOY\n\nCycle finished…", "🚀 DEPLOYED\n…", "", undefined, null, "⛔NO deploy"]) for (const passing of [[], PASSING]) {
    const args = { deploySucceeded, deployAttempted, noToolFallback, candidateFp, verdictCacheEnabled, passing, content };
    const old = parentBookkeeping({ ...args, now: counterClock() });
    for (const gateRefused of [false, undefined, null, 0]) {
      const neu = SP.screeningOutcomeBookkeeping({ ...args, gateRefused, now: counterClock() });
      assert.deepEqual(neu.declined, noToolFallback && !deploySucceeded ? "keep" : old.declined);
      assert.equal(neu.clearVerdictCache, old.cleared);
      assert.deepEqual(neu.verdictEntries, old.verdict);
      assert.deepEqual(neu.decision ? [{ type: neu.decision.type, summary: neu.decision.summary }] : [], old.decisions);
      if (neu.decision) assert.equal(neu.decision.useContent, true);
      n++;
    }
  }
  assert.equal(n, 2 * 2 * 2 * 2 * 3 * 6 * 2 * 4);
});

test("fix 1: the section refuses the deploy → no declined fingerprint, no verdict entry, decision deploy_deferred; a normal decline and a successful deploy unchanged (behavioural)", async () => {
  // drive the real section to a refusal, then the cycle's bookkeeping with that refusal
  const clk = virtualClock();
  const ex = SP.createScreeningExclusive({ isPollerTickActive: () => true, now: clk.now, sleep: clk.sleep, maxWaitMs: 60_000 });
  let gateRefusal = null;
  let deployRan = false;
  const gate = async (name, run) => {
    const r = await ex.run(name, run);
    if (r.ran) return r.value;
    gateRefusal = { tool: name, waited_ms: r.waited_ms };
    return { blocked: true, deferred: true };
  };
  const p = gate("deploy_position", async () => { deployRan = true; return { success: true }; });
  await clk.run();
  const toolResult = await p;
  assert.equal(deployRan, false);
  assert.ok(gateRefusal && gateRefusal.waited_ms >= 60_000);
  // agentLoop's onToolFinish (index.js) on that result
  const deployAttempted = true;
  const deploySucceeded = Boolean(toolResult?.success !== false && !toolResult?.error && !toolResult?.blocked);
  assert.equal(deploySucceeded, false);
  const lastDeclined = { fp: "OLD", at: 5 };
  const verdictCache = new Map([["PoolZ", { at: 1 }]]);
  const apply = (outcome) => {
    let declined = lastDeclined;
    if (outcome.declined !== "keep") declined = outcome.declined;
    const cache = new Map(verdictCache);
    if (outcome.clearVerdictCache) cache.clear();
    for (const [k, v] of outcome.verdictEntries) cache.set(k, v);
    return { declined, cache };
  };
  const deferred = SP.screeningOutcomeBookkeeping({ deploySucceeded, deployAttempted, noToolFallback: false, gateRefused: !!gateRefusal, candidateFp: "PoolA111,PoolB222", verdictCacheEnabled: true, passing: PASSING, content: "⛔ NO DEPLOY …", now: counterClock() });
  const a = apply(deferred);
  assert.deepEqual(a.declined, { fp: "OLD", at: 5 }, "the declined fingerprint is not written");
  assert.deepEqual([...a.cache.keys()], ["PoolZ"], "no verdict entry, nothing cleared");
  assert.deepEqual(deferred.decision, { type: "deploy_deferred", summary: "Deploy deferred by the system (screeningPollerMode=enforce)", reason: SP.DEPLOY_DEFERRED_REASON, useContent: false });
  assert.equal(SP.DEPLOY_DEFERRED_REASON, "poller close in flight for > 60 s");
  // a normal decline (no deploy attempt) → fingerprint + verdicts + "LLM chose no deploy"
  const decline = SP.screeningOutcomeBookkeeping({ deploySucceeded: false, deployAttempted: false, noToolFallback: false, gateRefused: false, candidateFp: "PoolA111,PoolB222", verdictCacheEnabled: true, passing: PASSING, content: "⛔ NO DEPLOY …", now: counterClock() });
  const b = apply(decline);
  assert.deepEqual(b.declined, { fp: "PoolA111,PoolB222", at: 1_000 });
  assert.deepEqual([...b.cache.keys()], ["PoolZ", "PoolA111", "PoolB222"]);
  assert.equal(decline.decision.summary, "LLM chose no deploy");
  // a successful deploy → fingerprint cleared, cache cleared, no decision
  const ok = SP.screeningOutcomeBookkeeping({ deploySucceeded: true, deployAttempted: true, noToolFallback: false, gateRefused: false, candidateFp: "PoolA111,PoolB222", verdictCacheEnabled: true, passing: PASSING, content: "🚀 DEPLOYED", now: counterClock() });
  const c = apply(ok);
  assert.deepEqual(c.declined, { fp: null, at: 0 });
  assert.equal(c.cache.size, 0);
  assert.equal(ok.decision, null);
  // a refusal recorded on a cycle whose deploy nevertheless succeeded (cannot happen: one deploy per loop) → success wins
  assert.equal(SP.screeningOutcomeBookkeeping({ deploySucceeded: true, gateRefused: true, candidateFp: "x", passing: [], content: "" }).decision, null);
});

// ─── review fix 2: the deploy check cannot join a position read started before the section ───
test("fix 2: a position read in flight when the section starts is not the one the deploy check receives (behavioural, real coordinator)", async () => {
  const { createPositionReadCoordinator } = await import("../position-read-coordinator.js");
  for (const withFix of [false, true]) {
    const coord = createPositionReadCoordinator();
    const clk = virtualClock();
    let readNo = 0;
    const fakeLoad = () => { const id = ++readNo; const startedAt = clk.now(); return clk.sleep(3_000).then(() => ({ id, startedAt, positions: [] })); };
    // a read (e.g. a close-and-reopen straddle's in-between view) starts before the section
    const early = coord.request({ discovery: false, load: fakeLoad, deliver: (r) => r });
    let sectionStartedAt = null;
    let seen = null;
    const ex = SP.createScreeningExclusive({
      isPollerTickActive: () => false, now: clk.now, sleep: clk.sleep,
      beforeRun: withFix ? () => coord.waitIdle({ maxMs: 5_000, now: clk.now, timeout: clk.sleep }) : null,
    });
    const deploy = clk.sleep(1_000).then(() => { sectionStartedAt = clk.now(); return ex.run("deploy_position", async () => {
      seen = await coord.request({ discovery: false, load: fakeLoad, deliver: (r) => r }); // the executor's forced read
      return seen;
    }); });
    await clk.run();
    await Promise.all([early, deploy]);
    if (withFix) {
      assert.equal(seen.id, 2, "a fresh read");
      assert.ok(seen.startedAt >= sectionStartedAt, "started after the section began");
    } else {
      assert.equal(seen.id, 1, "without the wait the deploy check shares the earlier read (the reviewer's finding)");
      assert.ok(seen.startedAt < sectionStartedAt);
    }
  }
});

test("fix 2: waitIdle is bounded and never rejects; a failing read counts as finished (behavioural)", async () => {
  const { createPositionReadCoordinator } = await import("../position-read-coordinator.js");
  const clk = virtualClock();
  const coord = createPositionReadCoordinator();
  assert.deepEqual(await coord.waitIdle({ maxMs: 5_000, now: clk.now, timeout: clk.sleep }), { idle: true });
  // a read that takes 20 s: the wait gives up at 5 s
  void coord.request({ discovery: false, load: () => clk.sleep(20_000).then(() => ({ positions: [] })), deliver: (r) => r });
  const w = coord.waitIdle({ maxMs: 5_000, now: clk.now, timeout: clk.sleep });
  let res = null; let at = null;
  void w.then((r) => { res = r; at = clk.now(); });
  await clk.run();
  assert.deepEqual(res, { idle: false });
  assert.equal(at, 5_000);
  // a read that fails: idle once it settled
  const c2 = createPositionReadCoordinator();
  const failing = c2.request({ discovery: false, load: () => clk.sleep(1_000).then(() => { throw new Error("rpc"); }), deliver: (r) => r }).catch(() => "failed");
  const w2 = c2.waitIdle({ maxMs: 5_000, now: clk.now, timeout: clk.sleep });
  await clk.run();
  assert.equal(await failing, "failed");
  assert.deepEqual(await w2, { idle: true });
  // a throwing beforeRun does not stop the section (the executor's own check still runs)
  const ex = SP.createScreeningExclusive({ isPollerTickActive: () => false, now: clk.now, sleep: clk.sleep, beforeRun: () => { throw new Error("x"); } });
  const r = ex.run("deploy_position", async () => "ran");
  await clk.run();
  assert.equal((await r).value, "ran");
});
