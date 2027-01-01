/**
 * The exit rules run at all times (exitRulesAlwaysOn = enforce, 2026-12-29). Imports only rule-mode.js.
 *
 * Without it the 5 s PnL poller returns at once while a cycle, a deploy, a discovery read, a skim or its own last
 * close runs, and a confirmed exit is executed inside the tick, so one slow close blinds every other position. Here:
 *   - a tick only reads and evaluates; the next one starts whatever else runs (createAlwaysOnPoller);
 *   - a confirmed exit is handed over (`dispatch`) and runs beside the ticks, one per position (`claim`); what it
 *     must wait for is wallet-ops.js's business;
 *   - each position is evaluated on readings that only go forward in time, never on one that overlaps an operation
 *     of the bot on it (`gate`): half a straddle or a landed close is not a loss.
 * The management cycle uses the same `gate` and `claim`: it judges what only it reads (pool TVL, market flow) on
 * the newest row and leaves the PnL rules to the poller, unless the poller has not evaluated the position lately.
 */
import { modeFor } from "./rule-mode.js";

export function exitRulesMode(pnlCfg) {
  try { return modeFor("exitRulesAlwaysOn", pnlCfg?.exitRulesAlwaysOn); } catch { return "off"; }
}

/** After this long a straddle, rebalance or exit of a position no longer keeps its rules from running. */
export const OP_HIDES_MS = 180_000;
/** The same for a fee claim whose fees have already left the reading. */
export const CLAIM_HIDES_MS = 60_000;
export const ALERT_AFTER_MS = 5 * 60_000;
const FAILURE_LOG_MS = 5 * 60_000;
/** Why the rules could not use this reading although it was handed to them, or null. */
export const notReady = (p) => (p?.pnl_management_ready === false ? `the valuation is not ready (${p.pnl_quality_reason || p.pnl_quality || "no reason given"})` : null);
const num = (v) => (v == null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));

/** Fees of the reading `p` have left the account since `before` (a claim landed). Unreadable = yes. */
export function feesLeft(before, p) {
  const legs = ["fee_x_amount_raw", "fee_y_amount_raw"].map((k) => [num(before?.[k]), num(p?.[k])]);
  if (legs.some(([a, b]) => a == null || b == null)) return true;
  return legs.some(([a, b]) => b < a);
}

/**
 * opOf(addr) → { kind, since } | null: the bot's own operation running on the position (position-op-guard.js).
 * opEndedAt(addr) → ms of the end of the last one, or null. onStuck({ position, pair, ms, why }): once per episode.
 */
export function createExitWatch({ pollMs = 5000, now = Date.now, log = () => {}, opOf = () => null, opEndedAt = () => null, onStuck = () => {} } = {}) {
  let interval = pollMs;
  const jobs = new Map();       // position → { label, since }: the exit being executed
  const evaluating = new Map(); // position → since
  const seen = new Map();       // position → { readAt, row }: the last reading handed to the rules
  const judged = new Map();     // position → ms: when the rules last finished on a usable reading
  const skipped = new Map();    // position → why the last reading was not judged
  const late = new Map();       // position → { since, logged, told }
  const stats = { evaluated: 0, skipped: 0, dispatched: 0, max_gap_ms: 0 };
  const line = (text) => { try { log(text); } catch { /* log only */ } };
  const overdueMs = () => Math.max(3 * interval, 20_000);

  /** An exit this old is given up as the position's exit, unless a close of it is really running. */
  const jobHung = (addr, j, t) => t - j.since >= OP_HIDES_MS && opOf(addr)?.kind !== "close";

  /** The position's one exit slot → release(), or null while an exit of it is being executed. */
  function claim(addr, label) {
    const t = now(), j = jobs.get(addr);
    if (j && !jobHung(addr, j, t)) return null;
    if (j) line(`[EXIT_RULES] ${addr.slice(0, 8)}: ${j.label} has not finished in ${Math.round((t - j.since) / 1000)} s — a new exit may run`);
    const mine = { label, since: t };
    jobs.set(addr, mine);
    return () => { if (jobs.get(addr) === mine) jobs.delete(addr); };
  }

  /** A DLMM Pro row can come from an earlier read than the result it is in: its own time counts. */
  const rowReadAt = (p, readAt) => Math.min(readAt, Number.isFinite(p.read_started_at) ? p.read_started_at : readAt);

  /** Why the reading `p` (its read began at `readAt`) must not be judged, or null. */
  function gate(p, readAt, { again = false } = {}) { // again: the cycle judges a reading the poller could not finish
    readAt = rowReadAt(p, readAt);
    const addr = p.position, t = now();
    const j = jobs.get(addr);
    if (j && !jobHung(addr, j, t)) return `${j.label} is being executed`;
    const e = evaluating.get(addr);
    if (!again && e != null && t - e < CLAIM_HIDES_MS) return "the last evaluation has not finished";
    const last = seen.get(addr);
    if (!again && last && readAt <= last.readAt) return "a newer reading was evaluated";
    const op = opOf(addr);
    if (op?.kind === "close") return "a close is running";
    if (op?.kind === "claim") { if (t - op.since < CLAIM_HIDES_MS && feesLeft(last?.row, p)) return "a fee claim is landing"; }
    else if (op && t - op.since < OP_HIDES_MS) return `a ${op.kind} is running`;
    const ended = opEndedAt(addr);
    if (ended != null && ended >= readAt) return "the reading began before the last operation ended";
    return null;
  }

  const busy = (addr) => { const t = now(), j = jobs.get(addr), op = opOf(addr); return (!!j && !jobHung(addr, j, t)) || (!!op && op.kind !== "claim" && (op.kind === "close" || t - op.since < OP_HIDES_MS)); };

  /** The rules are done with this position: `why` null = judged, else why not. */
  function finished(addr, why = null) {
    if (why) { skipped.set(addr, why); return; }
    const t = now(), was = judged.get(addr);
    if (was != null) stats.max_gap_ms = Math.max(stats.max_gap_ms, t - was);
    judged.set(addr, t);
    skipped.delete(addr);
    stats.evaluated++;
  }

  /** gate() + bookkeeping. → end(why), or null (skipped). Without end() the position counts as not judged. */
  function begin(p, readAt) {
    const why = gate(p, readAt);
    const addr = p.position;
    if (why) { stats.skipped++; skipped.set(addr, why); return null; }
    const mine = now();
    seen.set(addr, { readAt: rowReadAt(p, readAt), row: p });
    evaluating.set(addr, mine);
    return (whyNot = null) => { if (evaluating.get(addr) === mine) evaluating.delete(addr); finished(addr, whyNot); };
  }

  /** Execute a confirmed exit beside the ticks. false = one of this position is already being executed. */
  function dispatch(addr, label, work) {
    const release = claim(addr, label);
    if (!release) return false;
    stats.dispatched++;
    Promise.resolve().then(work).catch((e) => line(`[EXIT_RULES] ${label} failed: ${e?.message || e}`)).finally(release);
    return true;
  }

  /** After a tick: every open position must have been evaluated within three intervals. */
  function check(open) {
    const t = now(), addrs = new Set(open.map((r) => r.position));
    for (const map of [seen, judged, skipped, late]) for (const addr of map.keys()) if (!addrs.has(addr)) map.delete(addr);
    for (const { position: addr, pool_name: pair } of open) {
      const l = late.get(addr) ?? { since: t };
      late.set(addr, l);
      const at = judged.get(addr);
      if (at != null && at > l.since) {
        if (l.logged) line(`[EXIT_RULES] ${pair || addr.slice(0, 8)}: evaluated again after ${Math.round((at - l.since) / 1000)} s`);
        late.set(addr, { since: at });
        continue;
      }
      const gap = t - l.since;
      if (gap <= overdueMs()) continue;
      const why = skipped.get(addr) ?? "it was in no reading";
      if (!l.logged) { l.logged = true; line(`[EXIT_RULES] ${pair || addr.slice(0, 8)}: not evaluated for ${Math.round(gap / 1000)} s — ${why}`); }
      if (!l.told && gap >= ALERT_AFTER_MS) { l.told = true; try { onStuck({ position: addr, pair: pair || addr.slice(0, 8), ms: gap, why }); } catch { /* message only */ } }
    }
  }

  return {
    claim, gate, begin, dispatch, check,
    configure({ pollMs: p } = {}) { if (p > 0) interval = p; },
    job: (addr) => { const j = jobs.get(addr); return j && !jobHung(addr, j, now()) ? { ...j } : null; },
    jobs: () => jobs.size,
    lastRow: (addr) => seen.get(addr) ?? null,
    /** An exit or an operation of the bot runs on this position. */
    busy: (addr) => busy(addr),
    /**
     * The exits of one management cycle whose read began at `readAt`: an exit put in takes the position's slot at
     * once, or is left out. `.watch` is what position-step.js asks: the newest row, and whether the position's PnL
     * rules are still this cycle's to run (false), the poller's, or pointless because it is being closed.
     */
    exitMap(readAt) {
      const releases = new Map(), mine = new Set();
      const map = new (class extends Map {
        set(addr, exit) {
          if (!releases.has(addr)) {
            const release = claim(addr, `${exit?.action ?? "exit"} (management cycle)`);
            if (!release) { line(`[EXIT_RULES] ${addr.slice(0, 8)}: ${exit?.action ?? "exit"} of the management cycle left out — ${jobs.get(addr)?.label} is being executed`); return this; }
            releases.set(addr, release);
          }
          return super.set(addr, exit);
        }
      })();
      map.watch = {
        newest(p) { const s = seen.get(p.position); return s && s.readAt > readAt ? { ...p, ...s.row } : p; },
        taken(p, held) {
          const addr = p.position;
          mine.delete(addr);
          if (busy(addr)) return "exit";
          const at = judged.get(addr);
          if (!held && at != null && now() - at <= overdueMs()) return "poller";
          // Held (its trackers do not count one reading twice), or the backstop: the poller has not judged it lately.
          if (gate(p, Math.max(readAt, seen.get(addr)?.readAt ?? 0), { again: true })) return "exit";
          mine.add(addr);
          return false;
        },
        /** The cycle's step is through with this position. */
        done(p) { if (mine.delete(p.position)) finished(p.position, p.cycle_step_failed ? "its evaluation fails" : notReady(p)); },
      };
      map.releaseOf = (addr) => { const r = releases.get(addr); releases.delete(addr); return r ?? null; };
      map.releaseAll = () => { for (const r of releases.values()) r(); releases.clear(); };
      return map;
    },
    stats: () => ({ ...stats, jobs: [...jobs].map(([position, j]) => ({ position, ...j })) }),
  };
}

/**
 * One tick: read, then judge every position, each on its own (a slow or failing one delays nobody).
 * deps: watch, read() → positions result, open() → tracked open rows, usable(result) → reason to drop the whole read
 * or null, step(p, ctx) (position-step.js), before(result) → ctx and after(result) (display work), resume() (half-
 * finished closes), unjudged(p) → why the step could not judge it or null, gap (poll-gap.js), readTimeoutMs, now, setTimer, clearTimer, log.
 * A read that does not answer within readTimeoutMs is given up; the next tick starts its own.
 */
export function createAlwaysOnPoller(deps) {
  const { watch, gap, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout, log = () => {}, readTimeoutMs = 10_000 } = deps;
  let reading = null;
  const failed = new Map(); // position → when its failing evaluation was last logged
  function noteFailure(p, e) {
    const t = now();
    if (t - (failed.get(p.position) ?? -Infinity) < FAILURE_LOG_MS) return;
    for (const [a, at] of failed) if (t - at >= FAILURE_LOG_MS) failed.delete(a);
    failed.set(p.position, t);
    try { log(`[EXIT_RULES] ${p.pair || p.position}: evaluation failed: ${e?.message || e} (logged at most every ${FAILURE_LOG_MS / 60_000} min)`); } catch { /* log only */ }
  }
  const within = (p) => { let timer; return Promise.race([p, new Promise((r) => { timer = setTimer(() => r({ late: true }), readTimeoutMs); })]).finally(() => clearTimer(timer)); };

  function judge(p, readAt, ctx) {
    const end = watch.begin(p, readAt);
    if (!end) return;
    // The step runs up to its first await right here, so what it reads and writes in the state is one piece.
    let running;
    try { running = Promise.resolve(deps.step(p, ctx)); } catch (e) { running = Promise.reject(e); }
    running.then(() => end(deps.unjudged?.(p) ?? notReady(p)), (e) => { end("its evaluation fails"); noteFailure(p, e); });
  }

  async function tick() {
    if (reading) { gap.noteRefused("poll_tick"); return "reading"; }
    if (!deps.open().length) { gap.noteIdle(); return "idle"; }
    const mine = reading = {};
    const startedAt = now();
    try {
      const result = await within(Promise.resolve().then(deps.read).catch(() => null));
      const bad = !result?.positions ? "read_failed" : deps.usable(result);
      if (bad) { gap.noteRefused(bad); return bad; }
      gap.noteRead(startedAt);
      // A read shared with another caller may have begun before this tick did.
      const readAt = Math.min(startedAt, num(result.read_started_at) ?? startedAt);
      let ctx = {};
      try { ctx = deps.before?.(result) ?? {}; } catch (e) { log(`[EXIT_RULES] display work failed: ${e.message}`); }
      for (const p of result.positions) judge(p, readAt, ctx);
      try { deps.after?.(result); } catch (e) { log(`[EXIT_RULES] display work failed: ${e.message}`); }
      try { deps.resume?.(); } catch (e) { log(`[EXIT_RULES] resuming a close failed: ${e.message}`); }
      return "read";
    } finally {
      if (reading === mine) reading = null;
      watch.check(deps.open());
      try { deps.done?.(); } catch { /* bookkeeping only */ }
    }
  }
  return { tick, reading: () => reading != null };
}

/** Executes a confirmed exit beside the ticks: what position-step.js does inside one, without the management flag. */
export function createExitDispatcher({ watch, log, getTrackedPosition, buildExitAction, executeManagementActions, clearPriceHistory, withStamp }) {
  return function dispatch(p, exit, { held = false, exitContext = null, taken = null, confirmTicks = null } = {}) {
    const started = watch.dispatch(p.position, `${exit.action} of ${p.pair}`, async () => {
      const spec = taken || await buildExitAction(p, exit, held ? {} : { exit_context: exitContext });
      log("state", `[PnL poll] ${exit.action} confirmed${confirmTicks ? ` (${confirmTicks} ticks${exit.bypass_confirmation ? "; overshoot-immediate" : ""})` : ""}: ${p.pair} — ${exit.reason} — ${spec.action === "STRADDLE" ? "straddling" : "closing directly"}`);
      const run = (s) => executeManagementActions([p], new Map([[p.position, s]]), {});
      try {
        const rpt = held && exit.agent_latched && !exit.hold_override ? await withStamp(p.position, spec, "deferral", run) : await run(spec);
        log("state", `[PnL poll] ${p.pair}: ${rpt || "closed"}`);
      } catch (e) {
        log("cron_error", `Poll-triggered close failed: ${e.message}`);
      }
      if (!held || getTrackedPosition(p.position)?.closed) clearPriceHistory(p.position);
    });
    if (!started) log("state", `[EXIT_RULES] ${p.pair}: ${exit.action} confirmed while another exit of it is being executed`);
  };
}

/** Waits for `p`, at most `ms`: → { done: true, value } or { done: false }. A late rejection is swallowed. */
export function atMost(p, ms, { setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  let timer;
  const settled = Promise.resolve(p).then((value) => ({ done: true, value }));
  settled.catch(() => {});
  return Promise.race([settled, new Promise((r) => { timer = setTimer(() => r({ done: false }), ms); })]).finally(() => clearTimer(timer));
}

/** The live Telegram message with every call bounded: Telegram being slow must not hold up a close or a rule. */
export function boundedLive(live, ms = 5_000) {
  if (!live) return live;
  const wrap = (name) => async (...a) => { try { return (await atMost(live[name](...a), ms)).value; } catch { return undefined; } };
  return { ...live, note: wrap("note"), toolStart: wrap("toolStart"), toolFinish: wrap("toolFinish"), finalize: wrap("finalize") };
}

/**
 * exitRulesAlwaysOn = shadow: log only. What the pauses cost: an exit first seen on the read after a pause, and once
 * an hour the pauses by cause.
 */
export function createExitRulesShadow({ now = Date.now, log = () => {}, everyMs = 3_600_000 } = {}) {
  let first = null, causes = {}, after = null, since = now();
  let sum = { pauses: 0, ticks: {}, max: 0, exits: 0, kept: {} };
  const safe = (fn) => (...a) => { try { return fn(...a); } catch { return undefined; } };
  const list = (o) => Object.entries(o).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k.replace(/_/g, " ")} ${n}`).join(", ");
  return {
    /** Nothing was open, or the jobs were stopped: that time is no pause. */
    reset: safe(() => { first = null; causes = {}; after = null; }),
    refused: safe((cause) => { first ??= now(); causes[cause] = (causes[cause] || 0) + 1; }),
    /** Something that enforce would have started: "management cycle", "screening cycle", "chat". */
    kept: safe((what, by) => { sum.kept[`${what} (${by})`] = (sum.kept[`${what} (${by})`] || 0) + 1; }),
    read: safe(() => {
      const t = now();
      after = first == null ? null : { s: Math.round((t - first) / 1000), causes: list(causes) };
      if (first != null) { sum.pauses++; sum.max = Math.max(sum.max, after.s); for (const [k, n] of Object.entries(causes)) sum.ticks[k] = (sum.ticks[k] || 0) + n; }
      first = null; causes = {};
      if (t - since >= everyMs) {
        if (sum.pauses || Object.keys(sum.kept).length) log(`[EXIT_RULES_SHADOW] last ${Math.round((t - since) / 60_000)} min: the rules were paused ${sum.pauses} times (longest ${sum.max} s; ticks: ${list(sum.ticks) || "none"}), ${sum.exits} exit signals came right after a pause${Object.keys(sum.kept).length ? `; not started: ${list(sum.kept)}` : ""} (exitRulesAlwaysOn=shadow)`);
        since = t; sum = { pauses: 0, ticks: {}, max: 0, exits: 0, kept: {} };
      }
    }),
    signal: safe((p, exit, fired) => {
      if (!after || !exit) return;
      sum.exits++;
      log(`[EXIT_RULES_SHADOW] ${p.pair}: ${exit.family ?? exit.action} ${fired ? "confirmed" : "first seen"} at ${num(p.pnl_pct)?.toFixed(2) ?? "?"}% after ${after.s} s without a reading (${after.causes}) — enforce would have kept reading (exitRulesAlwaysOn=shadow)`);
    }),
  };
}
