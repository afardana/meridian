// Efficiency review Q2 (2026-12-01): the 5 s PnL poller no longer waits for the management
// cycle's post-close maintenance. The cycle releases `_managementBusy` first and then starts the
// maintenance READS (probes, max-hold counterfactual, close audits, group audit) under their own
// single-flight runner (management-tail.js); the dust sweep, which sends transactions, stays inside
// the cycle under the flag. index.js cannot be driven with fakes (it starts timers, RPC and
// Telegram), so the ordering lives in management-tail.js, which index.js calls, and the wiring is
// pinned by source checks.
import { indexSource } from "./index-source.js"; // index.js with position-step.js put back inline
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.PERSIST_BACKEND = "json";
process.env.DRY_RUN = "true";
process.env.OPENAI_API_KEY ||= "mock-key";
process.env.MERIDIAN_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "meridian-q2-"));

import { test } from "node:test";
import assert from "node:assert/strict";

const { createPostCloseReads, releaseManagementCycle, pollerSkipReason, MAINTENANCE_SKIP_LOG_MS } = await import("../management-tail.js");
const { createPollGapTracker, pollGapThresholdMs, PNL_POLL_GAP_MIN_MS, PNL_POLL_GAP_INTERVALS, POLL_GAP_MAX_RECORDS, POLL_GAP_CAUSES } = await import("../poll-gap.js");
const lessons = await import("../lessons.js");
const txActivity = await import("../tx-activity.js");
const { fetchCloseFlows } = await import("../close-audit.js");

const IDX = indexSource();

// ─── perf records + one audit pass (real lessons.js, json store) ─────────────
function perf(position, recordedAtMs, extra = {}) {
  return {
    position, pool: `pool-${position}`, pool_name: `${position}-SOL`, base_mint: `mint-${position}`,
    strategy: "spot", amount_sol: 1, deposit_sol_true: 1,
    initial_value_usd: 1, final_value_usd: 1.01, fees_earned_usd: 0,
    minutes_held: 30, minutes_in_range: 30, pnl_sol: 0.01, total_gas_sol: 0.0001,
    close_reason: "Trailing TP: test", recorded_at: new Date(recordedAtMs).toISOString(), ...extra,
  };
}

/** One audit pass shaped like index.js runCloseAudits: queue → chain read (await) → recordCloseAudit. */
const auditedBy = new Map();
async function auditPass({ prefix = "", delayMs = 0, now = Date.now(), gate = null } = {}) {
  const queue = lessons.getCloseAuditQueue({ minAgeMin: 10, maxAgeHours: 24, limit: 50, now })
    .filter((r) => String(r.position).startsWith(prefix));
  for (const rec of queue) {
    if (gate) await gate; else await new Promise((r) => setTimeout(r, delayMs)); // the chain read
    const verdict = { status: "ok", net_sol: rec.pnl_sol_net, booked_sol: rec.pnl_sol_net, diff_sol: 0 };
    lessons.recordCloseAudit(rec.position, { ...verdict, attempts: 1, version: 99 }, { force: true });
    auditedBy.set(rec.position, (auditedBy.get(rec.position) || 0) + 1);
  }
  return queue.map((r) => r.position);
}


// ─── source helpers ───────────────────────────────────────────────────────────
function fnBody(src, header) {
  const start = src.indexOf(header);
  assert.ok(start >= 0, `index.js: ${header} not found`);
  // the body ends at the first line that is exactly "}" after the header
  const end = src.indexOf("\n}\n", start);
  assert.ok(end > start, `index.js: end of ${header} not found`);
  return src.slice(start, end + 2);
}
const CYCLE = () => fnBody(IDX, "export async function runManagementCycle(");
const cycleTry = () => { const c = CYCLE(); return c.slice(0, c.indexOf("} finally {")); };
const cycleFinally = () => { const c = CYCLE(); return c.slice(c.indexOf("} finally {")); };

/** The wiring the regression depends on. Every check fails on the parent commit (17d4f3f). */
function assertNewOrderingWiring() {
  const body = cycleTry();
  // nothing of the read maintenance runs inside the flagged part of the cycle …
  for (const name of ["runPostCloseMaintenance(", "runPostCloseReadMaintenance(", "runCloseAudits(", "runCloseAuditGroups(", "runPostCloseProbes(", "runMaxHoldCfCapture("]) {
    assert.ok(!body.includes(name), `runManagementCycle calls ${name} while it holds _managementBusy`);
  }
  // … only the transaction part, on both paths (empty book and with positions)
  assert.equal((body.match(/await runPostCloseTxMaintenance\(/g) || []).length, 2);
  assert.equal((body.match(/maintenanceDue = true;/g) || []).length, 2);
  // the finally releases the flag through releaseManagementCycle, as its FIRST statement, and awaits
  // the reads as its LAST
  const fin = cycleFinally();
  assert.match(fin, /^\} finally \{\s+(\/\/[^\n]*\n\s+)*const maintenanceReads = releaseManagementCycle\(\{\s+release: releaseManagementFlag,[^\n]*\n\s+readsDue: maintenanceDue,\s+reads: _postCloseReads,\s+\}\);/);
  assert.ok(!/\n\s+_managementBusy = false;/.test(fin), "the flag is released only through releaseManagementCycle");
  assert.match(fin, /if \(maintenanceReads\) await maintenanceReads;[^\n]*\n\s+\}\n\s+return mgmtReport;/);
  // the runner wraps the read part only
  assert.match(IDX, /const _postCloseReads = createPostCloseReads\(\{\s+run: runPostCloseReadMaintenance,/);
  // the poller's guard is pollerSkipReason over the same flags; post-close reads are not one of them
  // (Q1, 2026-12-01: two screening-mode flags joined the call; both are false in modes off / shadow,
  // and the shadow bookkeeping line between noteRefused and return changes no decision.)
  assert.match(IDX, /const pollSkip = pollerSkipReason\(\{ managementBusy: _managementBusy, screeningBusy: _screeningBusy, pollBusy: _pnlPollBusy, discoveryBusy: _pnlDiscoveryBusy, skimSendInFlight: _skimSendInFlight, screeningExclusive: _screeningExclusive\.active\(\), screeningPollerEnforce: _screeningCycleMode === "enforce" \}\);\n\s+if \(pollSkip\) \{\n\s+_pollGap\.noteRefused\([^\n]+\);\n(\s+if \(pollSkip === "screening_cycle" && _screeningCycleMode === "shadow"\) \{\n[^\n]+\n\s+\}\n)?\s+return;\n\s+\}/);
  assert.ok(!/_managementBusy \|\| _screeningBusy \|\| _pnlPollBusy \|\| _pnlDiscoveryBusy \|\| _skimSendInFlight\) return;/.test(IDX), "old inline poller guard still present");
}

// ─── a simulated cycle + poller on fake time ─────────────────────────────────
const flush = () => new Promise((r) => setImmediate(r));
async function advance(t, totalMs, stepMs = 1000) {
  for (let done = 0; done < totalMs; done += stepMs) {
    t.mock.timers.tick(stepMs);
    for (let i = 0; i < 5; i++) await flush();
  }
}

function simulation(t, { maintenanceMs, ordering }) {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 0 });
  const flags = { managementBusy: false, screeningBusy: false, pollBusy: false, discoveryBusy: false, skimSendInFlight: false };
  const ticks = [];
  const refused = [];
  const gapLines = [];
  const gaps = createPollGapTracker({ pollMs: 5000, log: (l) => gapLines.push(l) });
  // the poller as index.js wires it: guard → noteRefused, a read → noteRead(its start)
  const poller = setInterval(() => {
    const why = pollerSkipReason(flags);
    if (why) { refused.push({ at: Date.now(), why }); gaps.noteRefused(why); return; }
    ticks.push(Date.now());
    gaps.noteRead(Date.now());
  }, 5000);
  const window = { start: null, end: null };
  const reads = createPostCloseReads({
    run: async () => {
      window.start = Date.now();
      await new Promise((r) => setTimeout(r, maintenanceMs));
      window.end = Date.now();
    },
  });
  // decide + tx part take 2 s of fake time, the Telegram finalize 1 s
  const decide = () => new Promise((r) => setTimeout(r, 2000));
  const finish = () => new Promise((r) => setTimeout(r, 1000));
  const cycles = {
    // the parent commit's ordering, pinned: maintenance awaited while the flag is held
    old: async () => {
      flags.managementBusy = true;
      try { await decide(); await reads.start(); }
      finally { flags.managementBusy = false; await finish(); }
    },
    // index.js's ordering (the real releaseManagementCycle)
    new: async () => {
      flags.managementBusy = true;
      let pending = null;
      try { await decide(); }
      finally {
        pending = releaseManagementCycle({ release: () => { flags.managementBusy = false; }, readsDue: true, reads });
        await finish();
        if (pending) await pending;
      }
    },
  };
  return { flags, ticks, refused, window, gaps, gapLines, run: cycles[ordering], stop: () => clearInterval(poller) };
}

const ticksIn = (ticks, w) => ticks.filter((at) => at > w.start && at <= w.end).length;

test("REGRESSION: the poller ticks while a 60 s post-close maintenance runs (it was refused for all of it)", async (t) => {
  assertNewOrderingWiring();

  // a read at 5 s, then the cycle starts at 7 s: decide 7–9 s, maintenance 9–69 s
  const oldSim = simulation(t, { maintenanceMs: 60_000, ordering: "old" });
  await advance(t, 7_000);
  const oldDone = oldSim.run();
  await advance(t, 73_000);
  await oldDone;
  oldSim.stop();
  assert.equal(oldSim.window.end - oldSim.window.start, 60_000);
  assert.equal(ticksIn(oldSim.ticks, oldSim.window), 0, "old ordering: no poller tick during maintenance");
  assert.ok(oldSim.refused.filter((r) => r.at > oldSim.window.start && r.at <= oldSim.window.end && r.why === "management_cycle").length >= 11);
  // the gap measurement sees it: one gap, cause management cycle, 65 s (read at 5 s → next at 70 s)
  const og = oldSim.gaps.stats();
  assert.equal(og.gaps_recorded, 1);
  assert.deepEqual(og.since_start.management_cycle, { count: 1, total_s: 65, max_s: 65 });
  assert.equal(oldSim.gapLines.length, 1);
  assert.match(oldSim.gapLines[0], /^\[PNL_POLL_GAP\] positions unread for 65 s \(threshold 20 s\) — management cycle 12 ticks, dust sweep 0, health check 0, screening 0, /);
  t.mock.timers.reset();

  const newSim = simulation(t, { maintenanceMs: 60_000, ordering: "new" });
  await advance(t, 7_000);
  const newDone = newSim.run();
  await advance(t, 73_000);
  await newDone;
  newSim.stop();
  assert.equal(newSim.window.end - newSim.window.start, 60_000);
  assert.equal(ticksIn(newSim.ticks, newSim.window), 12, "new ordering: a tick every 5 s during maintenance");
  // the only refusals are the deciding part (flag held 0–2 s): none during maintenance
  assert.ok(newSim.refused.every((r) => r.at <= newSim.window.start));
  for (let i = 1; i < newSim.ticks.length; i++) assert.equal(newSim.ticks[i] - newSim.ticks[i - 1], 5000);
  assert.equal(newSim.gaps.stats().gaps_recorded, 0, "new ordering: no [PNL_POLL_GAP] for a 60 s maintenance");
  assert.deepEqual(newSim.gapLines, []);
});

test("the cycle's promise still covers its maintenance; the flag is clear before the reads start", async () => {
  const order = [];
  let busy = true;
  const reads = createPostCloseReads({ run: async () => { order.push(`reads start, busy=${busy}`); await new Promise((r) => setTimeout(r, 20)); order.push("reads end"); } });
  const pending = releaseManagementCycle({ release: () => { busy = false; order.push("release"); }, readsDue: true, reads });
  order.push("finalize");
  await pending;
  order.push("cycle returns");
  assert.deepEqual(order, ["release", "finalize", "reads start, busy=false", "reads end", "cycle returns"]);
  // a cycle that failed before its maintenance point starts no reads
  let ran = false;
  const none = releaseManagementCycle({ release: () => {}, readsDue: false, reads: createPostCloseReads({ run: async () => { ran = true; } }) });
  assert.equal(none, null);
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(ran, false);
});

// ─── decisions unchanged ─────────────────────────────────────────────────────
test("decisions unchanged: the same inputs give the same actions, closes and records with a fast and a slow maintenance", async () => {
  // A cycle whose decision is a pure function of its inputs, closing through the real
  // recordPerformance; its maintenance audits eligible records through the real lessons.js.
  const NOW = Date.now();
  const inputs = [
    { id: "p1", pnl: -16 }, { id: "p2", pnl: 3.2 }, { id: "p3", pnl: -2 }, { id: "p4", pnl: 0.4 },
  ];
  const decide = (rows) => rows.map((r) => ({ id: r.id, action: r.pnl <= -15 ? "CLOSE" : r.pnl >= 3 ? "CLOSE" : "STAY" }));

  async function runOnce(prefix, maintenanceMs) {
    // two closes 30 min ago, waiting for their audit
    for (const n of [1, 2]) {
      await lessons.recordPerformance(perf(`${prefix}-old${n}`, NOW - 30 * 60_000));
    }
    let busy = false;
    const actions = [];
    const reads = createPostCloseReads({ run: () => auditPass({ prefix, delayMs: maintenanceMs, now: NOW }) });
    async function cycle(rows) {
      busy = true;
      let due = false;
      let pending = null;
      try {
        for (const a of decide(rows)) {
          actions.push(a);
          if (a.action === "CLOSE") await lessons.recordPerformance(perf(`${prefix}-${a.id}`, NOW));
        }
        due = true;
      } finally {
        pending = releaseManagementCycle({ release: () => { busy = false; }, readsDue: due, reads });
        if (pending) await pending;
      }
    }
    await cycle(inputs);
    assert.equal(busy, false);
    const records = lessons.getAllPerformance()
      .filter((r) => String(r.position).startsWith(`${prefix}-`))
      .map((r) => ({ position: r.position.slice(prefix.length + 1), pnl_sol: r.pnl_sol, pnl_sol_net: r.pnl_sol_net, audit: r.chain_audit ? { status: r.chain_audit.status, net_sol: r.chain_audit.net_sol, version: r.chain_audit.version } : null }));
    return { actions, records };
  }
  const fast = await runOnce("fast", 0);
  const slow = await runOnce("slow", 150);
  assert.deepEqual(slow, fast);
  assert.deepEqual(fast.actions.map((a) => a.action), ["CLOSE", "CLOSE", "STAY", "STAY"]);
  assert.equal(fast.records.filter((r) => r.audit?.status === "ok").length, 2, "both old closes audited");
  assert.equal(fast.records.filter((r) => r.audit == null).length, 2, "the fresh closes wait for their 10 min");
});

// ─── single flight ───────────────────────────────────────────────────────────
test("no overlapping maintenance: a cycle that finds one running does not start another and says so once per 10 min", async () => {
  let clock = 1_000_000;
  const lines = [];
  let release;
  let runs = 0;
  const reads = createPostCloseReads({
    run: () => { runs++; return new Promise((r) => { release = r; }); },
    log: (l) => lines.push(l),
    now: () => clock,
  });
  const first = reads.start();
  await Promise.resolve(); await Promise.resolve();
  assert.equal(reads.isRunning(), true);
  clock += 180_000; // next cycle, 3 min later
  assert.deepEqual(await reads.start(), { started: false, reason: "running" });
  clock += 180_000;
  assert.deepEqual(await reads.start(), { started: false, reason: "running" });
  assert.equal(lines.length, 1, "logged once");
  assert.match(lines[0], /^\[MAINTENANCE\] post-close maintenance of an earlier cycle is still running \(started 180 s ago\) — this cycle does not start another \(1 start\(s\) skipped; logged at most every 10 min\)$/);
  clock += MAINTENANCE_SKIP_LOG_MS; // 10 min later, still running
  await reads.start();
  assert.equal(lines.length, 2);
  assert.match(lines[1], /\(started \d+ s ago\).*\(2 start\(s\) skipped;/);
  assert.equal(runs, 1);
  release();
  assert.deepEqual(await first, { started: true });
  assert.equal(reads.isRunning(), false);
  // after it ends the next cycle starts one again
  const second = reads.start();
  assert.equal(reads.isRunning(), true);
  await Promise.resolve(); await Promise.resolve(); // run() has been called (the runner yields once first)
  release();
  await second;
  assert.equal(runs, 2);
});

test("a maintenance pass that throws (also synchronously) is logged, never rejects, and frees the runner", async () => {
  const lines = [];
  const reads = createPostCloseReads({ run: () => { throw new Error("boom"); }, log: (l) => lines.push(l) });
  assert.deepEqual(await reads.start(), { started: true, error: "boom" });
  assert.equal(reads.isRunning(), false);
  assert.deepEqual(lines, ["[MAINTENANCE] post-close maintenance failed (non-fatal): boom"]);
  const reads2 = createPostCloseReads({ run: async () => { throw new Error("late"); }, log: (l) => lines.push(l) });
  assert.deepEqual(await reads2.start(), { started: true, error: "late" });
  assert.equal(reads2.isRunning(), false);
});

// ─── a poller close during maintenance ───────────────────────────────────────
test("a close fired by the poller during maintenance: its record is written, the audit's write to another record is kept, and its own audit runs once later", async () => {
  const NOW = Date.now();
  await lessons.recordPerformance(perf("pc-A", NOW - 30 * 60_000));
  let openGate;
  const gate = new Promise((r) => { openGate = r; });
  const reads = createPostCloseReads({ run: () => auditPass({ prefix: "pc-", gate, now: NOW }) });
  const running = reads.start();
  await new Promise((r) => setTimeout(r, 5)); // the pass took A and waits on its chain read

  // the poller closes B meanwhile (the flag is not held by the maintenance)
  assert.equal(pollerSkipReason({}), null);
  await lessons.recordPerformance(perf("pc-B", NOW));
  assert.equal(lessons.recordExitSwapOutcome("pc-B", { sol_received: 1.0, sol_received_source: "tx_meta", gas_sol: 0.00001 }), true);
  // the next cycle's start while the pass runs does not start a second pass
  assert.deepEqual(await reads.start(), { started: false, reason: "running" });

  openGate();
  await running;
  const recs = () => Object.fromEntries(lessons.getAllPerformance().filter((r) => r.position.startsWith("pc-")).map((r) => [r.position, r]));
  assert.equal(recs()["pc-A"].chain_audit?.status, "ok", "the audit's write to A is kept");
  assert.ok(recs()["pc-B"], "B's record is written");
  assert.ok(recs()["pc-B"].exit_swap, "B's exit-swap amend is kept");
  assert.equal(recs()["pc-B"].chain_audit, undefined, "B is not audited in the pass that was running (closed < 10 min)");
  // on disk too (the json doc store writes synchronously)
  const disk = JSON.parse(fs.readFileSync(path.join(process.env.MERIDIAN_DATA_DIR, "lessons.json"), "utf8"));
  const onDisk = Object.fromEntries(disk.performance.filter((r) => r.position.startsWith("pc-")).map((r) => [r.position, r]));
  assert.equal(onDisk["pc-A"].chain_audit?.status, "ok");
  assert.ok(onDisk["pc-B"]?.exit_swap);

  // B becomes eligible 10 min after its close: queued exactly once, audited once, then gone
  const later = NOW + 11 * 60_000;
  const q = lessons.getCloseAuditQueue({ minAgeMin: 10, maxAgeHours: 24, limit: 50, now: later }).filter((r) => r.position.startsWith("pc-")).map((r) => r.position);
  assert.deepEqual(q, ["pc-B"]);
  const reads2 = createPostCloseReads({ run: () => auditPass({ prefix: "pc-", now: later }) });
  await reads2.start();
  assert.equal(auditedBy.get("pc-A"), 1);
  assert.equal(auditedBy.get("pc-B"), 1);
  assert.deepEqual(lessons.getCloseAuditQueue({ minAgeMin: 10, maxAgeHours: 24, limit: 50, now: later }).filter((r) => r.position.startsWith("pc-")), []);
  assert.ok(recs()["pc-B"].exit_swap && recs()["pc-B"].chain_audit?.status === "ok");
});

// ─── readers of the management flag ──────────────────────────────────────────
test("readers of _managementBusy still see what they need (source-level where index.js has no seam)", () => {
  // 1. the PnL poller (behavioural): the cycle flag stops a tick, the maintenance reads do not
  assert.equal(pollerSkipReason({ managementBusy: true }), "management_cycle");
  assert.equal(pollerSkipReason({ screeningBusy: true }), "screening_cycle");
  assert.equal(pollerSkipReason({ pollBusy: true }), "poll_tick");
  assert.equal(pollerSkipReason({ discoveryBusy: true }), "discovery");
  assert.equal(pollerSkipReason({ skimSendInFlight: true }), "skim_broadcast");
  assert.equal(pollerSkipReason({}), null);
  assertNewOrderingWiring();

  // 2. the dust sweep (sends transactions, deferred exit swaps included) stays under the flag
  const tx = fnBody(IDX, "async function runPostCloseTxMaintenance(");
  assert.match(tx, /_mgmtCycleCount\+\+;\s+if \(config\.management\.dustSweepEnabled && \(closedCount > 0 \|\| _mgmtCycleCount % 10 === 1\)\) \{\s+_managementPhase = "dust_sweep";[^\n]*\n\s+try \{ await sweepWalletDust\([^;\n]*\); \}/);
  const rd = fnBody(IDX, "async function runPostCloseReadMaintenance(");
  for (const sends of ["sweepWalletDust", "executeTool(", "swapToken", "_mgmtCycleCount", "sendAndConfirm"]) assert.ok(!rd.includes(sends), `read maintenance contains ${sends}`);
  for (const step of ["runPostCloseProbes()", "runMaxHoldCfCapture()", "runCloseAudits()", "runCloseAuditGroups()"]) assert.ok(rd.includes(step), `read maintenance lost ${step}`);
  assert.ok(rd.indexOf("runPostCloseProbes()") < rd.indexOf("runMaxHoldCfCapture()") && rd.indexOf("runMaxHoldCfCapture()") < rd.indexOf("runCloseAudits()") && rd.indexOf("runCloseAudits()") < rd.indexOf("runCloseAuditGroups()"), "order inside the read pass unchanged");
  // net-cost estimates and the post-management screening trigger stay under the flag, after the sweep
  const body = cycleTry();
  const iSweep = body.lastIndexOf("await runPostCloseTxMaintenance(");
  assert.ok(iSweep > 0 && body.indexOf("await runNetCostMaintenance(") > iSweep && body.indexOf("Post-management:") > iSweep);

  // 3. command server: `busy` (the dashboard's restart guard, waitForEngineIdle) does NOT include the
  //    maintenance reads; tx_in_flight is untouched; in_flight names them
  assert.match(IDX, /function engineBusy\(\) \{\n\s+return busy \|\| _managementBusy \|\| _screeningBusy;\n\}/);
  assert.match(IDX, /function walletOpInFlight\(\) \{\n\s+return txInFlight\(\) \|\| _commandCloseInFlight \|\| _skimSendInFlight;\n\}/);
  assert.match(IDX, /if \(_postCloseReads\.isRunning\(\)\) kinds\.push\("post_close_maintenance"\);/);
  assert.match(IDX, /tx_in_flight: walletOpInFlight\(\),\n\s+in_flight: inFlightKinds\(\),/);
  assert.match(IDX, /async function waitForEngineIdle\(timeoutMs = COMMAND_BUSY_WAIT_MS\) \{\n\s+const start = Date\.now\(\);\n\s+while \(engineBusy\(\)\)/);

  // 4. readers that keep reading the cycle flag unchanged (they still wait for the deciding part
  //    and the dust sweep; they no longer wait for the reads)
  const unchanged = [
    [/const mgmtTask = cron\.schedule\([^\n]*\n\s+if \(_managementBusy\) return;/, "management cron"],
    [/export async function runManagementCycle\(\{ silent = false, quiet = false \} = \{\}\) \{\n\s+if \(_managementBusy \|\| _commandCloseInFlight \|\| busy\) return null;/, "runManagementCycle entry"],
    [/const healthTask = cron\.schedule\(healthCron, async \(\) => \{\n\s+if \(_managementBusy\) return;\n\s+const releaseManagementFlag = _managementFlag\.take\("health_check"\);\n\s+try \{/, "health check"],
    [/if \(_screeningBusy \|\| _managementBusy \|\| _opportunityPollBusy\) return;/, "opportunity poll"],
    [/const runReconciliation = async \(attempt = 0\) => \{\n\s+if \(_managementBusy \|\| _screeningBusy\) \{/, "state reconciliation cron"],
    [/const ataSweepTask = cron\.schedule\(`30 3 \* \* \*`, async \(\) => \{\n\s+if \(_managementBusy \|\| _screeningBusy \|\| busy\) return;/, "daily ATA sweep"],
    [/const baselineTask = cron\.schedule\(`50 \* \* \* \*`, async \(\) => \{\n\s+if \(_managementBusy \|\| _screeningBusy \|\| busy\) \{/, "baseline deposit scan"],
    [/if \(_managementBusy \|\| _pnlPollBusy \|\| _pnlDiscoveryBusy\) return;\n\s+_adoptionBurstBusy = true;/, "adoption burst"],
    [/const runPnlDiscovery = async \(\) => \{[\s\S]{0,1200}if \(_managementBusy\) \{\n\s+queuePnlDiscovery\(1_000\);/, "owner discovery"],
    [/managementBusy: _managementBusy, screeningBusy: _screeningBusy, chatBusy: busy, pollerTick: _pnlPollTickActive,/, "skimmer in-flight check"],
    [/canDrain: \(\) => _telegramQueue\.length > 0 && !_managementBusy && !_screeningBusy && !busy,/, "Telegram queue"],
    [/if \(text === "\/adopt"\) \{[\s\S]{0,700}if \(_managementBusy \|\| _screeningBusy\) \{/, "/adopt"],
    [/if \(fs\.existsSync\(forceSyncFile\)\) \{\n\s+if \(!_managementBusy\) \{/, "force-sync file"],
    [/export async function runScreeningCycle\(\{ silent = false \} = \{\}\) \{\n\s+if \(_screeningBusy \|\| _commandCloseInFlight \|\| busy\) \{/, "screening entry"],
  ];
  for (const [re, what] of unchanged) assert.match(IDX, re, what);
  // the poller's own closes still take the cycle flag around executeManagementActions (2 sites)
  assert.equal((IDX.match(/const releaseManagementFlag = _managementFlag\.take\("poller_(?:hold_limit|exit)_close"\);\n\s+try \{\n\s+(const actMap = [^\n]*\n\s+)?const rpt = await executeManagementActions\(\[p\]/g) || []).length, 2);
  // the watchdog heartbeat stays the first statement of the poller tick
  assert.match(IDX, /const pnlPollInterval = setInterval\(async \(\) => \{\n\s+writeHeartbeat\("pnl_poll"\);/);
  // shutdown drains before anything else, and the runner refuses to start while draining
  // (shutdown-sequence.js runs startDraining first: test/shutdown-sequence.test.js)
  assert.match(IDX, /_shuttingDown = true;[\s\S]{0,1000}await runShutdownSequence\(\{\n    log,\n    startDraining,/);
  assert.match(IDX, /createPostCloseReads\(\{\s+run: runPostCloseReadMaintenance,\s+log: [^\n]+\n\s+isDraining,\s+\}\);/);
});

// ─── shutdown ────────────────────────────────────────────────────────────────
test("shutdown during maintenance: nothing waits for it, no new pass starts, the unfinished audit stays queued", async () => {
  txActivity._resetTxActivityForTests();
  const NOW = Date.now();
  await lessons.recordPerformance(perf("sd-A", NOW - 30 * 60_000));
  const gate = new Promise(() => {}); // the chain read never returns (process exits mid-read)
  const reads = createPostCloseReads({ run: () => auditPass({ prefix: "sd-", gate, now: NOW }), isDraining: txActivity.isDraining });
  void reads.start();
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(reads.isRunning(), true);
  // shutdown's wait covers wallet operations only: the read pass is none of them
  assert.equal(txActivity.txInFlight(), false);
  const w = await txActivity.waitForTxIdle(1000, { pollMs: 10 });
  assert.equal(w.idle, true);
  assert.ok(w.waited_ms < 50);
  txActivity.startDraining();
  const other = createPostCloseReads({ run: async () => { throw new Error("must not run"); }, isDraining: txActivity.isDraining });
  assert.deepEqual(await other.start(), { started: false, reason: "draining" });
  // the record has no verdict, so after a restart the queue hands it out again
  const q = lessons.getCloseAuditQueue({ minAgeMin: 10, maxAgeHours: 24, limit: 50, now: NOW }).map((r) => r.position);
  assert.ok(q.includes("sd-A"));
  assert.equal(lessons.getAllPerformance().find((r) => r.position === "sd-A").chain_audit, undefined);
  txActivity._resetTxActivityForTests();
});

// ─── RPC budget of the audit reads (measured, no pacing added) ───────────────
test("the close audit's reads are already paced: ≤ 11 requests in any 1 s and transaction reads ≥ 115 ms apart", async () => {
  class PK { constructor(x) { this.x = String(x); } toString() { return this.x; } toBase58() { return this.x; } }
  const calls = [];
  const base = 1_700_000_000;
  const conn = {
    getSignaturesForAddress: async (pk) => {
      calls.push({ at: performance.now(), m: "sigs" });
      if (pk.x === "POS") return Array.from({ length: 6 }, (_, i) => ({ signature: `pos${i}`, blockTime: base + 600 - i * 60, err: null, slot: 1000 - i }));
      return [...Array.from({ length: 6 }, (_, i) => ({ signature: `w${i}`, blockTime: base + 500 - i * 30, err: null, slot: 900 - i })), { signature: "old", blockTime: base - 10_000, err: null, slot: 1 }];
    },
    getParsedTransaction: async (sig) => {
      calls.push({ at: performance.now(), m: "tx", sig });
      return { slot: 1, blockTime: base, meta: { err: null, fee: 5000, preBalances: [0], postBalances: [0], preTokenBalances: [], postTokenBalances: [], logMessages: [], innerInstructions: [] }, transaction: { message: { accountKeys: [{ pubkey: "W", signer: true }], instructions: [] } } };
    },
  };
  try {
    await fetchCloseFlows({ rpc: (fn) => fn(conn), PublicKey: PK, wallet: "W", positionAddress: "POS", baseMint: "MINT" });
  } catch { /* the flows of these stub transactions are irrelevant: only the request timing is measured */ }
  const txs = calls.filter((c) => c.m === "tx");
  assert.ok(txs.length >= 10, `read ${txs.length} transactions`);
  for (let i = 1; i < txs.length; i++) assert.ok(txs[i].at - txs[i - 1].at >= 115, `tx reads ${Math.round(txs[i].at - txs[i - 1].at)} ms apart`);
  let maxPerSecond = 0;
  for (const c of calls) maxPerSecond = Math.max(maxPerSecond, calls.filter((d) => d.at >= c.at && d.at < c.at + 1000).length);
  assert.ok(maxPerSecond <= 11, `${maxPerSecond} requests in one second`);
});

// ─── [PNL_POLL_GAP]: how long positions went unread, and why (poll-gap.js) ───
function gapHarness(pollMs = 5000) {
  let clock = 0;
  const lines = [];
  const g = createPollGapTracker({ pollMs, now: () => clock, log: (l) => lines.push(l) });
  return { g, lines, at: (ms) => { clock = ms; }, now: () => clock };
}

test("poll gap: threshold is max(3 × interval, 20 s); a gap exactly at it is not recorded, one ms over is", () => {
  assert.equal(PNL_POLL_GAP_INTERVALS, 3);
  assert.equal(PNL_POLL_GAP_MIN_MS, 20_000);
  assert.equal(pollGapThresholdMs(5000), 20_000);
  assert.equal(pollGapThresholdMs(3000), 20_000);
  assert.equal(pollGapThresholdMs(10_000), 30_000);
  assert.equal(pollGapThresholdMs(undefined), 20_000);
  const h = gapHarness();
  h.g.noteRead(0);
  for (let t = 5000; t < 20_000; t += 5000) h.g.noteRefused("management_cycle");
  assert.equal(h.g.noteRead(20_000), null);
  for (let t = 25_000; t < 40_000; t += 5000) h.g.noteRefused("management_cycle");
  const rec = h.g.noteRead(40_001);
  assert.equal(rec.cause, "management_cycle");
  assert.equal(rec.gap_ms, 20_001);
  assert.equal(h.lines.length, 1);
  // ordinary 5 s ticks never record anything
  const n = gapHarness();
  for (let t = 0; t <= 600_000; t += 5000) n.g.noteRead(t);
  assert.equal(n.g.stats().gaps_recorded, 0);
});

test("poll gap: mixed causes name the guard that refused most ticks and list the others; no attempt at all is `unknown`", () => {
  const h = gapHarness();
  h.g.noteRead(0);
  for (let i = 0; i < 3; i++) h.g.noteRefused("screening_cycle");
  for (let i = 0; i < 5; i++) h.g.noteRefused("poll_tick");
  h.g.noteRefused("dust_sweep");
  h.g.noteRefused("read_failed");
  const rec = h.g.noteRead(55_000); // 10 firings in between, all seen
  assert.equal(rec.cause, "poll_tick");
  assert.deepEqual({ ...rec.counts }, { management_cycle: 0, dust_sweep: 1, health_check: 0, screening_cycle: 3, poll_tick: 5, discovery: 0, skim_broadcast: 0, read_failed: 1, stale_snapshot: 0, slot_regression: 0, unknown: 0 });
  assert.match(h.lines[0], /^\[PNL_POLL_GAP\] positions unread for 55 s \(threshold 20 s\) — previous poller tick or its close 5 ticks, management cycle 0, dust sweep 1, health check 0, screening 3, owner discovery 0, skim send 0, read failed 1, stale snapshot 0, slot regression 0, never reached the poller 0$/);
  // a blocked event loop: 45 s, then 40 s, and the poller saw no attempt at all
  assert.equal(h.g.noteRead(100_000).cause, "unknown");
  const blocked = h.g.noteRead(140_000);
  assert.equal(blocked.cause, "unknown");
  assert.equal(blocked.counts.unknown, 7);
  // an unknown cause name is filed under unknown, never thrown
  h.g.noteRefused("something new");
  assert.equal(h.g.noteRead(170_000).counts.unknown >= 1, true);
  // no tracked position: nothing is unread, the clock restarts
  h.g.noteIdle(); h.at(500_000); h.g.noteIdle();
  assert.equal(h.g.noteRead(510_000), null);
  const st = h.g.stats();
  assert.equal(st.since_start.poll_tick.count, 1);
  assert.equal(st.since_start.unknown.count, 3);
  assert.equal(st.since_start.unknown.max_s, 45);
});

test("poll gap: a tick skipped for a slot regression is its own cause, listed after stale snapshot in the fixed order", () => {
  const h = gapHarness();
  h.g.noteRead(0);
  for (let i = 0; i < 4; i++) h.g.noteRefused("slot_regression");
  h.g.noteRefused("stale_snapshot");
  const rec = h.g.noteRead(30_000);
  assert.equal(rec.cause, "slot_regression");
  assert.equal(rec.counts.slot_regression, 4);
  assert.match(h.lines[0], /— slot regression 4 ticks, management cycle 0, .*, read failed 0, stale snapshot 1, never reached the poller 0$/);
  const order = POLL_GAP_CAUSES.map(([k]) => k);
  assert.equal(order.indexOf("slot_regression"), order.indexOf("stale_snapshot") + 1);
  assert.equal(order.at(-1), "unknown");
  assert.deepEqual(h.g.stats().since_start.slot_regression, { count: 1, total_s: 30, max_s: 30 });
});

test("poll gap: counters since start and for the last 24 h, bounded memory, and the tracker never throws", () => {
  const h = gapHarness();
  const HOUR = 3600_000;
  let t = 0;
  h.g.noteRead(t);
  // 30 management-cycle gaps of 30 s on day 1
  for (let i = 0; i < 30; i++) { t += 30_000; for (let k = 0; k < 5; k++) h.g.noteRefused("management_cycle"); h.g.noteRead(t); }
  h.at(t);
  assert.deepEqual(h.g.stats().last_24h.management_cycle, { count: 30, total_s: 900, max_s: 30 });
  // 25 h later: gone from the 24 h window, kept since start
  t += 25 * HOUR; h.g.noteIdle(); h.at(t); h.g.noteIdle();
  for (let k = 0; k < 8; k++) h.g.noteRefused("screening_cycle");
  t += 45_000; h.g.noteRead(t); h.at(t);
  const st = h.g.stats();
  assert.equal(st.last_24h.management_cycle.count, 0);
  assert.deepEqual(st.last_24h.screening_cycle, { count: 1, total_s: 45, max_s: 45 });
  assert.deepEqual(st.since_start.management_cycle, { count: 30, total_s: 900, max_s: 30 });
  assert.equal(st.gaps_recorded, 31);
  assert.equal(st.threshold_s, 20);
  // memory: never more than POLL_GAP_MAX_RECORDS records, however many gaps
  const m = gapHarness();
  let u = 0;
  m.g.noteRead(u);
  for (let i = 0; i < POLL_GAP_MAX_RECORDS + 300; i++) { u += 21_000 / 4; m.g.noteRead(u += 21_000); }
  assert.ok(m.g.recordCount() <= POLL_GAP_MAX_RECORDS);
  // never throws, whatever it is handed
  const bad = createPollGapTracker({ now: () => { throw new Error("clock"); }, log: () => { throw new Error("log"); } });
  assert.doesNotThrow(() => { bad.noteRefused(null); bad.noteIdle(); bad.noteRead(NaN); bad.noteRead(0); bad.noteRead(60_000); bad.stats(); bad.configure({ pollMs: "x" }); });
});

test("poll gap wiring in index.js: where it measures, the cause labels, the getter, and /command/health left alone", () => {
  // tracker + getter + cause phases
  assert.match(IDX, /const _pollGap = createPollGapTracker\(\{ pollMs: 5000, log: \(line\) => log\("pnl_poll_gap", line\) \}\);\nexport function getPnlPollGapStats\(\) \{ return _pollGap\.stats\(\); \}/);
  assert.match(IDX, /_pollGap\.configure\(\{ pollMs: pnlPollMs \}\);/);
  assert.match(IDX, /_managementPhase = "dust_sweep";[^\n]*\n\s+try \{ await sweepWalletDust\([^;\n]*\); \}\n[^\n]*\n\s+finally \{ _managementPhase = null; \}/);
  assert.match(IDX, /_managementFlag\.take\("health_check"\);\n\s+try \{\n\s+_managementPhase = "health_check";/);
  // the poller: refusal → cause (phase refines the management flag), idle, failed / stale read, read start
  assert.match(IDX, /_pollGap\.noteRefused\(pollSkip === "management_cycle" && _managementPhase \? _managementPhase : pollSkip\);/);
  assert.match(IDX, /if \(getTrackedPositions\(true\)\.length === 0\) \{ _pollGap\.noteIdle\(\); return; \}/);
  assert.match(IDX, /const pollReadStartedAt = Date\.now\(\);\n\s+try \{\n\s+const result = await getMyPositions\(\{ force: true, silent: true \}\)\.catch\(\(\) => null\);\n\s+if \(!result\?\.positions\) \{ _pollGap\.noteRefused\("read_failed"\); return; \}/);
  // C4: the slot-regression skip sits between the stale-snapshot skip and the read start, and
  // counts as its own cause.
  assert.match(IDX, /\[STALE_SNAPSHOT\][^\n]*\n\s+_pollGap\.noteRefused\("stale_snapshot"\);\n\s+return;\n\s+\}\n(\s+\/\/[^\n]*\n)+\s+if \(pollerSlotGate\(result\)\) \{ _pollGap\.noteRefused\("slot_regression"\); return; \}\n\s+_pollGap\.noteRead\(pollReadStartedAt\);/);
  // the read-maintenance runner is not a poller guard at all
  assert.ok(!/pollerSkipReason\([^)]*_postCloseReads/.test(IDX));
  // a close the poller fires itself holds both flags: labelled as its own tick
  assert.equal(pollerSkipReason({ pollBusy: true, managementBusy: true }), "poll_tick");
  // /command/health carries no diagnostic counters, so the gap counters are not added to it
  assert.match(IDX, /if \(req\.method === "GET" && url === "\/command\/health"\) \{\n\s+return commandJson\(res, 200, \{\n\s+ok: true,\n\s+dry_run: [^\n]+\n\s+busy: engineBusy\(\),\n(\s+\/\/[^\n]*\n)+\s+tx_in_flight: walletOpInFlight\(\),\n\s+in_flight: inFlightKinds\(\),\n\s+auth_configured: !!COMMAND_TOKEN,\n\s+\}\);/);
});

// ─── an audit verdict lands on the record it evaluated (recorded_at guard) ───
test("two records of one position address: a verdict computed on the older is not written when a newer one is pushed during the reads; the newer is audited on its own later", async () => {
  const NOW = Date.now();
  await lessons.recordPerformance(perf("dup-P", NOW - 30 * 60_000));
  const [evaluated] = lessons.getCloseAuditQueue({ minAgeMin: 10, maxAgeHours: 24, limit: 50, now: NOW }).filter((r) => r.position === "dup-P");
  assert.ok(evaluated);
  const recordedAt = evaluated.recorded_at;
  // … the chain reads run; meanwhile the poller closes a resurrected row of the same address
  await lessons.recordPerformance(perf("dup-P", NOW));
  const stored = lessons.recordCloseAudit("dup-P", { status: "ok", net_sol: 0.01, booked_sol: 0.01, diff_sol: 0, attempts: 1, version: 99 }, { force: true, recordedAt });
  assert.equal(stored, lessons.PERF_RECORD_CHANGED, "not done");
  const both = lessons.getAllPerformance().filter((r) => r.position === "dup-P");
  assert.equal(both.length, 2);
  assert.ok(both.every((r) => r.chain_audit === undefined), "nothing written to either record (attempts unchanged)");
  // next pass: the older record is no longer handed out (it cannot be written by address); the newer
  // one waits for its 10 min, then is audited once and leaves the queue
  assert.deepEqual(lessons.getCloseAuditQueue({ minAgeMin: 10, maxAgeHours: 24, limit: 50, now: NOW }).filter((r) => r.position === "dup-P"), []);
  const later = NOW + 11 * 60_000;
  const q = lessons.getCloseAuditQueue({ minAgeMin: 10, maxAgeHours: 24, limit: 50, now: later }).filter((r) => r.position === "dup-P");
  assert.equal(q.length, 1);
  assert.equal(q[0].recorded_at, both[1].recorded_at);
  const ok = lessons.recordCloseAudit("dup-P", { status: "ok", net_sol: 0.01, booked_sol: 0.01, diff_sol: 0, attempts: 1, version: 99 }, { force: true, recordedAt: q[0].recorded_at });
  assert.equal(ok.status, "ok");
  assert.equal(both[1].chain_audit.status, "ok");
  assert.equal(both[0].chain_audit, undefined);
  assert.deepEqual(lessons.getCloseAuditQueue({ minAgeMin: 10, maxAgeHours: 24, limit: 50, now: later }).filter((r) => r.position === "dup-P"), []);
  // the backfill selection skips an older duplicate too
  const recs = [
    { position: "B", recorded_at: "2026-10-01T00:00:00Z", base_mint: "M", chain_audit: { status: "ok", version: 1 } },
    { position: "B", recorded_at: "2026-10-02T00:00:00Z", base_mint: "M", chain_audit: { status: "ok", version: 1 } },
  ];
  assert.deepEqual(lessons.selectCloseAuditBackfill(recs, { since: "2026-09-01T00:00:00Z", version: 2, now: Date.parse("2026-10-20T00:00:00Z"), limit: 5 }).map((r) => r.recorded_at), ["2026-10-02T00:00:00Z"]);
});

test("single record: the guarded writers write exactly as the unguarded ones did", async () => {
  const NOW = Date.now();
  await lessons.recordPerformance(perf("one-G", NOW - 30 * 60_000));
  await lessons.recordPerformance(perf("one-U", NOW - 30 * 60_000));
  const g = lessons.getAllPerformance().find((r) => r.position === "one-G");
  const audit = { status: "ok", net_sol: 0.0099, booked_sol: 0.0099, diff_sol: 0, attempts: 1, version: 99 };
  const a = lessons.recordCloseAudit("one-G", audit, { force: true, recordedAt: g.recorded_at, txWindow: { t0: 10, t1: 20 } });
  const b = lessons.recordCloseAudit("one-U", audit, { force: true, txWindow: { t0: 10, t1: 20 } });
  const strip = (x) => { const { at, ...rest } = x; return rest; };
  assert.deepEqual(strip(a), strip(b));
  const [rg, ru] = ["one-G", "one-U"].map((p) => lessons.getAllPerformance().find((r) => r.position === p));
  const norm = (r) => ({ ...r, position: "x", pool: "x", pool_name: "x", base_mint: "x", signal_snapshot: null, chain_audit: strip(r.chain_audit), recorded_at: "x" });
  assert.deepEqual(norm(rg), norm(ru));
  assert.equal(lessons.recordPostCloseProbe("one-G", 30, { mcap: 100, recordedAt: rg.recorded_at }), true);
  assert.equal(lessons.recordMaxHoldCf("one-G", { version: 1 }, { recordedAt: rg.recorded_at }), true);
});

test("every guarded sibling writer refuses a newer record of the address and writes nothing; without recordedAt it writes as before", async () => {
  const NOW = Date.now();
  await lessons.recordPerformance(perf("sib-P", NOW - 40 * 60_000));
  const old = lessons.getAllPerformance().find((r) => r.position === "sib-P");
  const oldAt = old.recorded_at;
  await lessons.recordPerformance(perf("sib-P", NOW));
  const last = () => lessons.getAllPerformance().filter((r) => r.position === "sib-P").at(-1);
  const snap = () => JSON.stringify(lessons.getAllPerformance().filter((r) => r.position === "sib-P"));
  const before = snap();
  const C = lessons.PERF_RECORD_CHANGED;
  assert.equal(lessons.recordCloseAuditBackfill("sib-P", { status: "ok", net_sol: 0.01, version: 99 }, { recordedAt: oldAt }), C);
  assert.equal(lessons.markCloseAuditBackfillChecked("sib-P", 99, { recordedAt: oldAt }), C);
  assert.equal(lessons.recordPostCloseProbe("sib-P", 30, { mcap: 5, recordedAt: oldAt }), false);
  assert.equal(lessons.markPostCloseUnprobeable("sib-P", { recordedAt: oldAt }), false);
  assert.equal(lessons.recordMaxHoldCf("sib-P", { version: 1 }, { recordedAt: oldAt }), false);
  assert.equal(lessons.clearCloseAuditGroup("sib-P", { recordedAt: oldAt }), false);
  assert.equal(lessons.noteCloseAuditTxWindows({ "sib-P": { t0: 1, t1: 2 } }, { recordedAt: { "sib-P": oldAt } }), 0);
  assert.equal(lessons.noteCloseAuditGroupPending({ id: "g", members: [old] }, ["open1"], { version: 1, auditVersion: 99 }), 0);
  const grp = lessons.recordCloseAuditGroup({ members: ["sib-P"], status: "group_ok", shares: {} }, { mode: "enforce", recordedAt: { "sib-P": oldAt } });
  assert.equal(grp.record_changed, true);
  assert.equal(grp.changed, false);
  assert.equal(snap(), before, "nothing written to either record");
  // without an identity: exactly today's behaviour — the last record of the address is written
  assert.equal(lessons.recordPostCloseProbe("sib-P", 30, { mcap: 5 }), true);
  assert.ok(last().post_close?.m30);
  assert.equal(lessons.noteCloseAuditTxWindows({ "sib-P": { t0: 1, t1: 2 } }), 1);
  assert.deepEqual(last().tx_window, { t0: 1, t1: 2 });
  assert.equal(old.post_close, undefined);
});

test("index.js and the group audit pass the evaluated record's identity; a refused write is logged and not counted", () => {
  const audits = fnBody(IDX, "async function runCloseAudits(");
  assert.match(audits, /const recordedAt = rec\.recorded_at;/);
  assert.match(audits, /\[CLOSE_AUDIT\] \$\{tag\}: the record changed while it was being audited — verdict not written, will be audited again/);
  assert.match(audits, /recordCloseAudit\(rec\.position, \{ \.\.\.verdict, attempts, version: CLOSE_AUDIT_VERSION \}, \{ force: true, txWindow, recordedAt \}\);\n\s+if \(recordChanged\(stored\)\) continue;/);
  assert.match(audits, /recordCloseAuditBackfill\([^\n]+\{ txWindow, recordedAt \}\);\n\s+if \(recordChanged\(stored\)\) continue;\n\s+_closeAuditBackfillProcessed\+\+;/);
  assert.equal((audits.match(/markCloseAuditBackfillChecked\(rec\.position, CLOSE_AUDIT_VERSION, \{ recordedAt \}\)/g) || []).length, 2);
  assert.match(audits, /if \(recordChanged\(recordCloseAudit\(rec\.position, \{ status: attempts >= 3 \? "error" : "pending"[^\n]+\{ force: true, recordedAt \}\)\)\) continue;/);
  assert.equal((IDX.match(/recordedAt: perf\.recorded_at/g) || []).length, 4, "probes");
  assert.equal((IDX.match(/recordMaxHoldCf\(rec\.position, [^\n]*\{ recordedAt: rec\.recorded_at \}\)/g) || []).length, 2);
  const grp = fs.readFileSync(new URL("../close-audit-group.js", import.meta.url), "utf8");
  assert.equal((grp.match(/store\.recordGroup\([^\n]*recordedAt: recordedAtOf\(g\.members\)/g) || []).length, 2);
  assert.match(grp, /store\.noteWindows\(flows\.windows, \{ recordedAt: recordedAtOf\(g\.members\) \}\)/);
  assert.match(grp, /store\.clearGroup\(r\.position, \{ recordedAt: r\.recorded_at \}\)/);
  assert.match(grp, /if \(res\?\.record_changed\) \{/);
});

test("an older duplicate record is not selected by the max-hold or the post-close probe selector; the newer one is; single records unchanged", async () => {
  const { maxHoldCfQueue } = await import("../max-hold.js");
  const NOW = Date.parse("2026-11-30T12:00:00Z");
  const r = (position, minAgo, extra = {}) => ({ position, recorded_at: new Date(NOW - minAgo * 60_000).toISOString(), minutes_held: 60, pnl_pct: 1, amount_sol: 1, ...extra });
  // array order = record order (the newer record of D is pushed after the older)
  const recs = [r("D", 300), r("S1", 200), r("D", 100), r("S2", 50)];
  const picked = maxHoldCfQueue(recs, { now: NOW, limit: 10 });
  assert.deepEqual(picked.map((x) => `${x.position}@${x.recorded_at}`), [`S2@${recs[3].recorded_at}`, `D@${recs[2].recorded_at}`, `S1@${recs[1].recorded_at}`]);
  // the newer D already has its counterfactual: the older D is still not selected
  recs[2].max_hold_cf = { version: 1 };
  assert.deepEqual(maxHoldCfQueue(recs, { now: NOW, limit: 10 }).map((x) => x.position), ["S2", "S1"]);

  // post-close probes (the real runPostCloseProbes, fake pool-detail API): one request, for the newer record
  const I = await import("../index.js");
  const POOL = "PooLQ2111111111111111111111111111111111111";
  const now = Date.now();
  await lessons.recordPerformance(perf("prb-D", now - 34 * 60_000, { pool: POOL, exit_mcap: 1000 }));
  await lessons.recordPerformance(perf("prb-D", now - 31 * 60_000, { pool: POOL, exit_mcap: 1000 }));
  await lessons.recordPerformance(perf("prb-S", now - 33 * 60_000, { pool: POOL, exit_mcap: 1000 }));
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = () => {
    calls++;
    const body = { data: [{ pool_address: POOL, token_x: { market_cap: 2000 } }] };
    return Promise.resolve({ ok: true, status: 200, statusText: "OK", json: async () => body, text: async () => JSON.stringify(body) });
  };
  try {
    await I.runPostCloseProbesForTests();
  } finally {
    globalThis.fetch = realFetch;
  }
  const d = lessons.getAllPerformance().filter((x) => x.position === "prb-D");
  assert.equal(d.length, 2);
  assert.equal(d[1].post_close?.m30?.mcap, 2000, "the newer record is probed");
  assert.equal(d[0].post_close, undefined, "the older duplicate is not selected");
  assert.equal(lessons.getAllPerformance().find((x) => x.position === "prb-S").post_close?.m30?.mcap, 2000, "a single record is probed as before");
  assert.equal(calls, 2, "one request each for the newer D and S — none for the older D");
});

test("the group audit's 'last record of a position' is chosen before base_mint is checked (as findPerfByPosition)", async () => {
  const { buildCloseGroups } = await import("../close-audit-group.js");
  const rec = (position, at, extra = {}) => ({ position, base_mint: "MINTQ2", recorded_at: at, minutes_held: 30, amount_sol: 1, tx_window: { t0: Date.parse(at) / 1000 - 1800, t1: Date.parse(at) / 1000 }, ...extra });
  const a = rec("GA", "2026-11-30T10:00:00Z"), b = rec("GB", "2026-11-30T10:10:00Z");
  const single = buildCloseGroups([a, b]);
  assert.equal(single.length, 1);
  assert.deepEqual(single[0].members.map((m) => m.position).sort(), ["GA", "GB"]);
  // GB's newest record has no base_mint: GB is left out instead of falling back to its older record
  const b2 = rec("GB", "2026-11-30T10:20:00Z", { base_mint: null });
  const dup = buildCloseGroups([a, b, b2]);
  assert.ok(dup.every((g) => g.members.every((m) => m !== b)), "the older GB record is never a member");
  // a record without base_mint and no duplicate: left out, as before
  assert.deepEqual(buildCloseGroups([a, rec("GC", "2026-11-30T10:05:00Z", { base_mint: undefined })]).flatMap((g) => g.members.map((m) => m.position)), ["GA"]);
});
