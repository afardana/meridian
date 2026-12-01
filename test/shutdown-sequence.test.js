// Shutdown order (2026-12-01, shutdown-sequence.js): the final state / doc-store flush must not depend
// on the socket monitor stopping cleanly. The monitor is stopped AFTER the final flush: a stop that
// throws, returns a promise that never settles, or starves the event loop can lose only the data-capture
// flushes after it — never state, never the wait for a wallet operation in flight. A scheduler stop
// that throws skips nothing.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { spawn } from "child_process";
import { fileURLToPath, pathToFileURL } from "url";
import { runShutdownSequence } from "../shutdown-sequence.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, "..");
const read = (f) => fs.readFileSync(path.join(REPO, f), "utf8");
const tick = (ms) => new Promise((r) => setTimeout(r, ms));

/** Fakes recording every call in order; flushes take a real timer turn (they need the event loop). */
function harness({ stop, inFlight = false, stopSteps } = {}) {
  const calls = [];
  const settled = [];
  const logs = [];
  let exitCode = null;
  const deps = {
    log: (tag, msg) => logs.push(`${tag}: ${msg}`),
    startDraining: () => calls.push("startDraining"),
    stopSteps: stopSteps ?? [
      ["telegram polling", () => calls.push("stop:polling")],
      ["cron task 0", () => calls.push("stop:cron0")],
      ["pnl poll interval", () => calls.push("stop:pnl")],
    ],
    flushState: async (opts) => { calls.push(`flushState:${opts?.agentShutdown === true}`); await tick(2); settled.push("flushState"); },
    flushDocStores: async () => { calls.push("flushDocStores"); await tick(2); settled.push("flushDocStores"); },
    stopSocketMonitor: () => { calls.push("stopSocketMonitor"); settled.push("stopSocketMonitor"); return stop ? stop() : undefined; },
    walletOpInFlight: () => inFlight,
    waitForTx: async () => { calls.push("waitForTx"); await tick(5); settled.push("waitForTx"); },
    snapshot: async () => { calls.push("snapshot"); },
    extraFlushes: [["ticks", async () => { calls.push("flushTicks"); await tick(1); settled.push("flushTicks"); }, 5000]],
    exit: (code) => { exitCode = code; calls.push("exit"); },
  };
  return { deps, calls, settled, logs, exited: () => exitCode };
}

/** Index of `name` in calls; settled entries checked separately. */
const at = (calls, name, from = 0) => calls.indexOf(name, from);

/** Every state / doc-store flush (call) happens before the stop; the capture flushes after it. */
function assertFlushesBeforeStop(h) {
  const stopAt = at(h.calls, "stopSocketMonitor");
  assert.ok(stopAt > 0, h.calls.join(","));
  const flushesBefore = h.calls.slice(0, stopAt).filter((c) => c === "flushState:true" || c === "flushDocStores");
  assert.deepEqual(flushesBefore, ["flushState:true", "flushDocStores", "flushState:true", "flushDocStores"], "early + final flush before the stop");
  assert.ok(!h.calls.slice(stopAt).some((c) => c.startsWith("flushState") || c === "flushDocStores"), "no state / doc-store flush after the stop");
  // and both pairs had FINISHED when the stop was invoked
  assert.deepEqual(h.settled.slice(0, h.settled.indexOf("stopSocketMonitor")).filter((c) => c !== "waitForTx"), ["flushState", "flushDocStores", "flushState", "flushDocStores"]);
  return stopAt;
}

test("1. a socket-monitor stop that never settles: every flush finished before it, exit not delayed", async () => {
  const h = harness({ stop: () => new Promise(() => {}) });
  const t0 = Date.now();
  await runShutdownSequence(h.deps);
  const elapsed = Date.now() - t0;
  const stopAt = assertFlushesBeforeStop(h);
  assert.ok(at(h.calls, "snapshot") < stopAt);
  assert.ok(at(h.calls, "flushTicks") > stopAt && at(h.calls, "exit") > at(h.calls, "flushTicks"));
  assert.equal(h.exited(), 0);
  assert.ok(elapsed < 500, `exit reached in ${elapsed} ms: the stop's promise is never awaited`);
});

test("2. a stop that throws synchronously: flushes done before, capture flushes still run, exit reached", async () => {
  const h = harness({ stop: () => { throw new Error("boom"); } });
  await runShutdownSequence(h.deps);
  const stopAt = assertFlushesBeforeStop(h);
  for (const later of ["flushTicks", "exit"]) assert.ok(at(h.calls, later) > stopAt, later);
  assert.ok(h.settled.includes("flushTicks"), "the capture flushes still run after the throw");
  assert.equal(h.exited(), 0);
  assert.ok(h.logs.some((l) => /Socket monitor stop failed: boom/.test(l)));
});

test("2b. a stop that rejects later: logged, no unhandled rejection, exit reached", async () => {
  const unhandled = [];
  const onU = (e) => unhandled.push(e);
  process.on("unhandledRejection", onU);
  try {
    const h = harness({ stop: () => tick(1).then(() => { throw new Error("late"); }) });
    await runShutdownSequence(h.deps);
    await tick(10);
    assert.equal(h.exited(), 0);
    assert.ok(h.logs.some((l) => /Socket monitor stop failed: late/.test(l)));
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", onU);
  }
});

/**
 * Runs the real module in a child whose stop starves the event loop, with a wallet operation in flight
 * (short fake wait); every fake that does work needs a timer turn, like a real flush. Returns the journal.
 */
async function runSpinChild(kind) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shutdown-spin-"));
  const journal = path.join(dir, "journal.txt");
  const modUrl = pathToFileURL(path.join(REPO, "shutdown-sequence.js")).href;
  const spin = kind === "sync"
    ? "for (;;) { /* synchronous infinite loop */ }"
    : "queueMicrotask(function spin() { queueMicrotask(spin); }); /* microtask spin: no timer or I/O ever runs again */";
  const code = `
    import fs from "fs";
    import { runShutdownSequence } from ${JSON.stringify(modUrl)};
    const j = (l) => fs.appendFileSync(${JSON.stringify(journal)}, l + "\\n");
    const turn = (ms = 5) => new Promise((r) => setTimeout(r, ms)); // real work needs the event loop
    let inFlight = true;
    setTimeout(() => { inFlight = false; }, 30).unref(); // the wallet operation lands 30 ms in
    await runShutdownSequence({
      startDraining: () => j("startDraining"),
      stopSteps: [["cron", () => j("stop:cron")]],
      flushState: async (o) => { j("flushState:begin:" + (o && o.agentShutdown)); await turn(); j("flushState:end"); },
      flushDocStores: async () => { j("flushDocStores:prehook"); await turn(); j("flushDocStores:end"); },
      walletOpInFlight: () => inFlight,
      waitForTx: async () => { j("wait:begin"); while (inFlight) await turn(5); j("wait:end"); },
      snapshot: async () => { j("snapshot:begin"); await turn(); j("snapshot:end"); },
      stopSocketMonitor: () => { j("stop:begin"); ${spin} },
      extraFlushes: [["ticks", async () => { j("ticks:begin"); await turn(); j("ticks:end"); }, 5000]],
      exit: () => { j("exit"); process.exit(0); },
    });`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (b) => { stderr += b; });
  const exited = new Promise((r) => child.on("exit", (c, s) => r({ code: c, signal: s })));
  const hardKill = setTimeout(() => child.kill("SIGKILL"), 8000); // never hang the runner
  try {
    const deadline = Date.now() + 6000;
    const lines = () => (fs.existsSync(journal) ? fs.readFileSync(journal, "utf8").trim().split("\n") : []);
    while (Date.now() < deadline && !lines().includes("stop:begin") && child.exitCode == null) await tick(20);
    await tick(400); // the child is spinning (or would have moved on by now)
    const stillRunning = child.exitCode == null && child.signalCode == null;
    child.kill("SIGKILL");
    await exited;
    return { lines: lines(), stillRunning, stderr };
  } finally {
    clearTimeout(hardKill);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

for (const kind of ["microtask", "sync"]) {
  test(`3. a stop that starves the event loop (${kind} spin): early flush, D2 wait, snapshot and final flush all completed first`, async () => {
    const { lines, stillRunning, stderr } = await runSpinChild(kind);
    assert.ok(stillRunning, `the child must be frozen in the stop (stderr: ${stderr})`);
    const stopAt = lines.indexOf("stop:begin");
    assert.deepEqual(lines.slice(0, stopAt + 1), [
      "startDraining",
      "stop:cron",
      "flushState:begin:true", "flushState:end",
      "flushDocStores:prehook", "flushDocStores:end",
      "wait:begin", "wait:end",
      "snapshot:begin", "snapshot:end",
      "flushState:begin:true", "flushState:end",
      "flushDocStores:prehook", "flushDocStores:end",
      "stop:begin",
    ], "the wallet-operation wait, the snapshot and both flushes completed before the spin began");
    // After the stop only the capture flushes are at stake: under a microtask spin the first one may
    // start (microtask-only), but it never ends and exit is never reached — PM2 kills at kill_timeout.
    const after = lines.slice(stopAt + 1);
    assert.ok(after.every((l) => l === "ticks:begin"), `after the stop: ${after.join(", ")}`);
    if (kind === "sync") assert.deepEqual(after, [], "a synchronous loop runs nothing at all after it");
  });
}

test("4. a scheduler stop that throws does not skip the other stops or the flush", async () => {
  const calls = [];
  const h = harness({
    stopSteps: [
      ["telegram polling", () => calls.push("polling")],
      ["cron task 0", () => { throw new Error("cron stop exploded"); }],
      ["cron task 1", () => calls.push("cron1")],
      ["pnl poll interval", () => calls.push("pnl")],
      ["cron task list", () => calls.push("list")],
    ],
  });
  await runShutdownSequence(h.deps);
  assert.deepEqual(calls, ["polling", "cron1", "pnl", "list"]);
  assert.ok(h.logs.some((l) => /"stop:cron task 0" failed: cron stop exploded/.test(l)));
  assert.ok(h.settled.includes("flushState") && h.settled.includes("flushDocStores"));
  assert.equal(h.exited(), 0);
});

test("4b. a flush that throws, rejects or never settles does not stop the sequence", async () => {
  const h = harness();
  h.deps.flushTimeoutMs = 50;
  let n = 0;
  h.deps.flushState = () => { n++; if (n === 1) throw new Error("sync throw"); return new Promise(() => {}); };
  h.deps.flushDocStores = async () => { throw new Error("rejected"); };
  const t0 = Date.now();
  await runShutdownSequence(h.deps);
  assert.equal(h.exited(), 0);
  assert.ok(Date.now() - t0 < 1000);
  assert.ok(h.calls.includes("stopSocketMonitor") && h.calls.includes("flushTicks"));
});

test("5. D2: draining first; in flight → early flush, bounded wait, snapshot, final flush, then the socket stop", async () => {
  const h = harness({ inFlight: true });
  const r = await runShutdownSequence(h.deps);
  assert.equal(h.calls[0], "startDraining");
  assert.equal(r.steps[0], "startDraining");
  const flush1 = at(h.calls, "flushState:true");
  const wait = at(h.calls, "waitForTx");
  const finalFlush = at(h.calls, "flushState:true", wait);
  const stop = at(h.calls, "stopSocketMonitor");
  assert.ok(flush1 < wait && wait < at(h.calls, "snapshot") && at(h.calls, "snapshot") < finalFlush && finalFlush < stop
    && stop < at(h.calls, "flushTicks") && at(h.calls, "flushTicks") < at(h.calls, "exit"), h.calls.join(","));
  assert.ok(h.settled.indexOf("waitForTx") < h.settled.lastIndexOf("flushState"), "the final flush starts after the wait finished");
  assert.ok(at(h.calls, "stop:pnl") < flush1, "every stop step ran before anything was awaited");
  assertFlushesBeforeStop(h);
  assert.deepEqual(r.steps, ["startDraining", "stop:telegram polling", "stop:cron task 0", "stop:pnl poll interval",
    "earlyFlush:flushState", "earlyFlush:flushDocStores", "waitForTx", "snapshot", "finalFlush:flushState", "finalFlush:flushDocStores",
    "stopSocketMonitor", "flush:ticks", "exit"]);
});

test("5b. D2: a wait that never settles is bounded by the backstop", async () => {
  const h = harness({ inFlight: true });
  h.deps.waitForTx = () => new Promise(() => {});
  h.deps.txWaitBoundMs = 60;
  const t0 = Date.now();
  await runShutdownSequence(h.deps);
  assert.equal(h.exited(), 0);
  assert.ok(Date.now() - t0 < 1000);
});

test("5c. idle: no wait, and the sequence adds no timer delay of its own", async () => {
  const h = harness({ inFlight: false, stop: () => Promise.resolve() });
  // instant fakes: anything measurable here would be the sequence's own waiting
  h.deps.flushState = async () => { h.calls.push("flushState:true"); };
  h.deps.flushDocStores = async () => { h.calls.push("flushDocStores"); };
  const runs = [];
  for (let i = 0; i < 20; i++) {
    const t0 = process.hrtime.bigint();
    await runShutdownSequence(h.deps);
    runs.push(Number(process.hrtime.bigint() - t0) / 1e6);
  }
  assert.ok(!h.calls.includes("waitForTx"));
  runs.sort((a, b) => a - b);
  assert.ok(runs[10] < 5, `median ${runs[10].toFixed(3)} ms per sequence with instant steps`);
});

test("5d. idle: a slow socket stop does not delay the exit (its promise is never awaited)", async () => {
  const h = harness({ stop: () => tick(300) });
  const t0 = Date.now();
  await runShutdownSequence(h.deps);
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 200, `elapsed ${elapsed} ms with a 300 ms stop`);
});

test("6. wiring: index.js shutdown() goes through the sequence; stopCronJobs keeps its behaviour for its other callers", () => {
  const idx = read("index.js");
  const sd = idx.slice(idx.indexOf("async function shutdown(signal) {"), idx.indexOf('process.on("SIGINT"'));
  assert.ok(sd.length > 500);
  assert.match(sd, /await runShutdownSequence\(\{/);
  assert.doesNotMatch(sd, /stopCronJobs\(\)/, "shutdown no longer calls stopCronJobs (it stops the socket monitor first)");
  assert.doesNotMatch(sd, /stopSocketMonitor\(/, "the socket monitor is handed to the sequence, never called here");
  assert.match(sd, /\n    stopSocketMonitor,\n/);
  assert.doesNotMatch(sd, /\bflushState\(|\bflushAllDocStores\(/, "no flush outside the sequence");
  assert.match(sd, /\n    flushState, /);
  assert.match(sd, /\n    flushDocStores: flushAllDocStores,\n/);
  assert.match(sd, /\.\.\.schedulerStopSteps\(\),/);
  assert.ok(sd.indexOf("startDraining,") < sd.indexOf("stopSteps:"), "draining is handed over first");
  // the scheduler steps never stop the socket monitor; stopCronJobs still does, after them
  const steps = idx.slice(idx.indexOf("function schedulerStopSteps() {"), idx.indexOf("function stopCronJobs() {"));
  assert.ok(steps.length > 200);
  assert.doesNotMatch(steps, /stopSocketMonitor/);
  const scj = idx.slice(idx.indexOf("function stopCronJobs() {"), idx.indexOf("function stopCronJobs() {") + 400);
  assert.match(scj, /function stopCronJobs\(\) \{\n  for \(const \[, fn\] of schedulerStopSteps\(\)\) fn\(\);\n  try \{\n    stopSocketMonitor\(\);/);
  // index.js hands the monitor over after the snapshot (readability; the sequence fixes the order)
  assert.ok(sd.indexOf("\n    stopSocketMonitor,\n") > sd.indexOf("snapshot: async"));
  // in the sequence the socket stop sits after the final flush, nothing flushes state / doc stores after
  // it, and its promise is never awaited
  const seq = read("shutdown-sequence.js");
  const body = seq.slice(seq.indexOf("export async function runShutdownSequence("));
  const early = body.indexOf('await completeFlush("earlyFlush");');
  const fin = body.indexOf('await completeFlush("finalFlush");');
  const call = body.indexOf("d.stopSocketMonitor()");
  assert.ok(early > 0 && fin > early && call > fin, "early flush, final flush, then the socket stop");
  assert.equal(body.split("d.stopSocketMonitor()").length, 2, "one call site");
  const afterStop = body.slice(call);
  assert.doesNotMatch(afterStop, /completeFlush\(|d\.flushState\(|d\.flushDocStores\(/, "no state / doc-store flush after the stop");
  assert.match(afterStop, /d\.extraFlushes/, "the capture flushes may follow it");
  assert.match(body.slice(body.lastIndexOf("try {", call), call), /^try \{\n\s+const r = typeof d\.stopSocketMonitor === "function" \? $/);
  assert.doesNotMatch(body, /await[^\n]*\br\b[^\n]*\.catch|await Promise\.resolve\(r\)|await r\b/, "the stop's promise is never awaited");
});
