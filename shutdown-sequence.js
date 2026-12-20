/**
 * The order of shutdown (2026-12-01). Leaf module: no imports; index.js `shutdown()` wires the real
 * functions, tests drive it with fakes (test/shutdown-sequence.test.js).
 *
 * Why it exists: the final state / doc-store flush used to sit behind `stopCronJobs()`, which also
 * stops the socket monitor. A teardown step that throws skipped everything after it, and a stop that
 * starves the event loop (web3.js 1.98.4's unsubscribe retry spins in microtasks when a socket close
 * lands at that moment — see ws-call-guard.js) left the process frozen before any flush ran.
 *
 * Order (bounds in brackets):
 *   1. startDraining()                     — first, as D2 requires: no new transaction from here on.
 *   2. stopSteps, each isolated             — everything that STARTS new work (telegram polling, cron
 *                                              tasks, poller / discovery / opportunity intervals,
 *                                              timers, command server, bounce followers, the state
 *                                              verifier). One that throws is logged; the rest run.
 *   3. early flush [5 s + 5 s]             — flushState({ agentShutdown: true }), then
 *                                              flushDocStores() (incl. the pool-memory pre-flush hook):
 *                                              the cheap protection against anything later.
 *   4. waitForTx(), only with a wallet operation in flight (D2) [self-bounded by shutdownWaitMs,
 *      ≤ 40 s; txWaitBoundMs backstop].
 *   5. snapshot (open positions, log line only) [5 s].
 *   6. FINAL flush, same as 3 [5 s + 5 s]: whatever the finished wallet operation, an in-flight cycle
 *      or a socket event wrote after step 3.
 *   7. stopSocketMonitor(), isolated: a synchronous throw is logged; a returned promise gets a
 *      .catch and is NOT awaited (process.exit closes the socket whether or not the unsubscribes
 *      finished, so its tail is worth nothing and costs nothing).
 *   8. the other flushes (ticks, flow readings, archive, liquidity ticks, lane store), each bounded.
 *   9. exit(0).
 *
 * Every awaited step is raced against its own timer, so a step that never settles cannot hold the
 * exit; a step that throws or rejects is logged and the sequence goes on. A stop that starves the
 * event loop (step 7) cannot be interrupted from this thread: steps 1–6 — state, doc stores and the
 * wallet-operation wait — are already done; only step 8 (data-capture buffers) is lost, and PM2
 * kills the process at kill_timeout. The socket monitor is the last thing stopped because none of
 * its callbacks can start a transaction while draining (they write out-of-range marks, buffered
 * ticks, discovery hints and shadow logs only).
 */

export const SHUTDOWN_FLUSH_TIMEOUT_MS = 5_000;
export const SHUTDOWN_SNAPSHOT_TIMEOUT_MS = 5_000;

function errMsg(e) {
  return e?.message || String(e);
}

/** Resolves with "done" | "error" | "timeout"; never rejects, never waits longer than `ms`. */
function bounded(promise, ms, setTimeoutFn, clearTimeoutFn) {
  let timer = null;
  const timeout = new Promise((resolve) => {
    timer = setTimeoutFn(() => resolve("timeout"), Math.max(0, ms));
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer != null) clearTimeoutFn(timer);
  });
}

/**
 * @param {object} d
 * @param {() => void} d.startDraining
 * @param {Array<[string, () => void]>} [d.stopSteps]
 * @param {(opts: {agentShutdown: boolean}) => Promise<unknown>} d.flushState
 * @param {() => Promise<unknown>} d.flushDocStores
 * @param {() => unknown} [d.stopSocketMonitor]
 * @param {() => boolean} [d.walletOpInFlight]
 * @param {() => Promise<unknown>} [d.waitForTx]       self-bounded (shutdownWaitMs); txWaitBoundMs is a backstop
 * @param {() => Promise<unknown>} [d.snapshot]
 * @param {Array<[string, () => Promise<unknown>, number]>} [d.extraFlushes]
 * @param {(code: number) => void} d.exit
 * @param {(tag: string, msg: string) => void} [d.log]
 * @returns {Promise<{ steps: string[] }>} the steps in the order they ran (diagnostics / tests)
 */
export async function runShutdownSequence(d) {
  const log = typeof d.log === "function" ? d.log : () => {};
  const setT = d.setTimeoutFn ?? setTimeout;
  const clearT = d.clearTimeoutFn ?? clearTimeout;
  const flushMs = d.flushTimeoutMs ?? SHUTDOWN_FLUSH_TIMEOUT_MS;
  const steps = [];

  const runSync = (name, fn) => {
    steps.push(name);
    try {
      if (typeof fn === "function") fn();
    } catch (e) {
      try { log("shutdown_warn", `Shutdown step "${name}" failed: ${errMsg(e)} — continuing`); } catch { /* logging only */ }
    }
  };
  const runAsync = async (name, fn, ms) => {
    steps.push(name);
    let p;
    try {
      p = Promise.resolve(typeof fn === "function" ? fn() : undefined);
    } catch (e) {
      try { log("shutdown_warn", `Shutdown step "${name}" failed: ${errMsg(e)} — continuing`); } catch { /* logging only */ }
      return "error";
    }
    const settled = p.then(() => "done", (e) => {
      try { log("shutdown_warn", `Shutdown step "${name}" failed: ${errMsg(e)} — continuing`); } catch { /* logging only */ }
      return "error";
    });
    const r = await bounded(settled, ms, setT, clearT);
    if (r === "timeout") {
      try { log("shutdown_warn", `Shutdown step "${name}" did not finish within ${ms} ms — continuing`); } catch { /* logging only */ }
    }
    return r;
  };
  const completeFlush = async (label) => {
    await runAsync(`${label}:flushState`, () => d.flushState({ agentShutdown: true }), flushMs);
    await runAsync(`${label}:flushDocStores`, () => d.flushDocStores(), flushMs);
  };

  // 1. D2: draining first, never cleared.
  runSync("startDraining", d.startDraining);

  // 2. Stop everything that starts new work; each step on its own.
  for (const [name, fn] of d.stopSteps ?? []) runSync(`stop:${name}`, fn);

  // 3. The early flush: on disk before anything below can go wrong.
  await completeFlush("earlyFlush");

  // 4. D2: a wallet operation that started before draining is waited for (self-bounded).
  let inFlight = false;
  try { inFlight = typeof d.walletOpInFlight === "function" && d.walletOpInFlight() === true; } catch (e) {
    try { log("shutdown_warn", `walletOpInFlight() failed: ${errMsg(e)} — not waiting`); } catch { /* logging only */ }
  }
  if (inFlight) await runAsync("waitForTx", d.waitForTx, d.txWaitBoundMs ?? 41_000);

  // 5. Open-position snapshot (log line only).
  if (typeof d.snapshot === "function") await runAsync("snapshot", d.snapshot, d.snapshotTimeoutMs ?? SHUTDOWN_SNAPSHOT_TIMEOUT_MS);

  // 6. The final flush: whatever was written after step 3.
  await completeFlush("finalFlush");

  // 7. The socket monitor, after every state / doc-store flush: isolated, never awaited.
  steps.push("stopSocketMonitor");
  try {
    const r = typeof d.stopSocketMonitor === "function" ? d.stopSocketMonitor() : undefined;
    if (r && typeof r.then === "function") {
      Promise.resolve(r).catch((e) => {
        try { log("shutdown_warn", `Socket monitor stop failed: ${errMsg(e)}`); } catch { /* logging only */ }
      });
    }
  } catch (e) {
    try { log("shutdown_warn", `Socket monitor stop failed: ${errMsg(e)} — continuing`); } catch { /* logging only */ }
  }

  // 8. The other buffers (data capture).
  for (const [name, fn, ms] of d.extraFlushes ?? []) await runAsync(`flush:${name}`, fn, ms ?? flushMs);

  // 9.
  steps.push("exit");
  d.exit(0);
  return { steps };
}
