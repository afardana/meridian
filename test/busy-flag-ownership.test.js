// 2026-12-01: busy flags are released only by their holder (busy-flag.js).
//
// BUG 1 — a management cycle can start while a PnL poller tick is mid-flight (the tick began before
// the cycle took `_managementBusy`). When that tick fired a close it did
// `_managementBusy = true; try { … } finally { _managementBusy = false; }` and the finally cleared
// the flag of the still-running cycle (and, the other way round, a cycle ending first cleared the
// flag under the poller's close).
// BUG 2 — the dashboard close did `busy = true; … finally { busy = false; }`, clearing `busy` under
// a Telegram agent / REPL command that was still running.
//
// index.js cannot be imported in a test (it boots the bot), so: (1) the leaf module is tested
// directly; (2)/(3) the two bugs are replayed against the OLD inline pattern (pinned here as code)
// and the new mechanism, through the same scenario and the same assertion — the assertion throws on
// the old pattern; (4) the wiring in index.js is checked on its AST (TypeScript's parser, a declared
// devDependency); (5) a seeded property test compares old and new over random schedules.
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";

import { indexSource } from "./index-source.js"; // index.js with position-step.js put back inline
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";

const { createBusyFlag, BUSY_FLAG_LONG_HOLD_MS, bindChildHold } = await import("../busy-flag.js");
const { EventEmitter } = await import("node:events");
const { pollerSkipReason } = await import("../management-tail.js");

const IDX_URL = new URL("../index.js", import.meta.url);
const IDX = indexSource();

// ─── the two implementations, same interface ─────────────────────────────────
/** The pattern index.js used until 2026-12-01: take = `flag = true`, release = `flag = false`. */
function oldInlineFlag() {
  let flag = false;
  return {
    take() { flag = true; return () => { flag = false; }; },
    read: () => flag,
  };
}
/** The new mechanism, wired the way index.js wires it (a mirrored boolean kept by onChange). */
function newFlag() {
  let mirrored = false;
  const f = createBusyFlag("test", { onChange: (b) => { mirrored = b; } });
  return { take: (h) => f.take(h), read: () => mirrored, flag: f };
}

function gate() {
  let open;
  const p = new Promise((r) => { open = r; });
  return { wait: () => p, open: () => open() };
}
const tick = () => new Promise((r) => setImmediate(r));

// ─── (1) the leaf module ─────────────────────────────────────────────────────
test("take / release pairing, out-of-order release, idempotent release", () => {
  const seen = [];
  const f = createBusyFlag("managementBusy", { onChange: (b) => seen.push(b) });
  assert.equal(f.isBusy(), false);
  const relA = f.take("A");
  const relB = f.take("B");
  assert.equal(f.isBusy(), true);
  assert.deepEqual(f.holders().map((h) => h.holder), ["A", "B"]);
  assert.equal(relA(), true);           // A finishes first …
  assert.equal(f.isBusy(), true);       // … B still holds it
  assert.deepEqual(f.holders().map((h) => h.holder), ["B"]);
  assert.equal(relA(), false);          // a second release of A does nothing
  assert.equal(f.isBusy(), true);
  assert.equal(relB(), true);
  assert.equal(f.isBusy(), false);
  assert.equal(relB(), false);
  assert.deepEqual(seen, [true, true, true, false]); // take A, take B, release A, release B (repeats are silent)
});

test("onChange is called after every take and every first release, with the current value", () => {
  const seen = [];
  const f = createBusyFlag("x", { onChange: (b) => seen.push(b) });
  const a = f.take("a"); const b = f.take("b");
  a(); a(); b(); b();
  assert.deepEqual(seen, [true, true, true, false]);
});

test("a throw between take and release, with try/finally, leaves the flag free", async () => {
  const f = createBusyFlag("x");
  await assert.rejects(async () => {
    const release = f.take("thrower");
    try { await tick(); throw new Error("boom"); } finally { release(); }
  }, /boom/);
  assert.equal(f.isBusy(), false);
  // an explicit release followed by the finally's release counts once
  const other = f.take("other");
  const r = f.take("explicit");
  try { r(); } finally { r(); }
  assert.equal(f.isBusy(), true, "the explicit + finally double release must not drop `other`");
  other();
  assert.equal(f.isBusy(), false);
});

test("holders() lists name, start and age; checkLongHolds logs ONE line per hold past 30 min, never releases", () => {
  let t = 1_000_000;
  const lines = [];
  const f = createBusyFlag("managementBusy", { now: () => t, log: (l) => lines.push(l) });
  assert.equal(BUSY_FLAG_LONG_HOLD_MS, 30 * 60_000);
  const rel = f.take("management_cycle");
  t += 10 * 60_000;
  const rel2 = f.take("poller_exit_close");
  assert.deepEqual(f.holders(), [
    { holder: "management_cycle", since: 1_000_000, held_ms: 600_000 },
    { holder: "poller_exit_close", since: 1_600_000, held_ms: 0 },
  ]);
  t = 1_000_000 + 29 * 60_000;
  assert.deepEqual(f.checkLongHolds(), []);
  t = 1_000_000 + 31 * 60_000;
  assert.deepEqual(f.checkLongHolds(), ["[BUSY_FLAG] managementBusy held for 31 min by management_cycle"]);
  t += 60 * 60_000;
  assert.deepEqual(f.checkLongHolds(), ["[BUSY_FLAG] managementBusy held for 81 min by poller_exit_close"]);
  assert.deepEqual(f.checkLongHolds(), [], "one line per hold");
  assert.deepEqual(lines, ["[BUSY_FLAG] managementBusy held for 31 min by management_cycle", "[BUSY_FLAG] managementBusy held for 81 min by poller_exit_close"]);
  assert.equal(f.isBusy(), true, "the diagnostic never releases");
  rel(); rel2();
  assert.equal(f.isBusy(), false);
  // a throwing logger cannot break the caller
  const g = createBusyFlag("busy", { now: () => t, log: () => { throw new Error("log down"); } });
  g.take("agy"); t += BUSY_FLAG_LONG_HOLD_MS;
  assert.equal(g.checkLongHolds().length, 1);
});

// ─── agy: the hold is bound to the child with a time bound (bindChildHold) ────
/** A fake child + fake timer; `releases` counts EFFECTIVE releases (the flag's release returns true once). */
function agyHarness({ onTimeout = () => {} } = {}) {
  const child = new EventEmitter();
  const f = createBusyFlag("busy");
  const release = f.take("agy");
  const log = [];
  let releases = 0;
  const counted = () => { if (release()) { releases++; log.push("released"); } };
  let fire = null; let cleared = false;
  const hold = bindChildHold(child, counted, {
    timeoutMs: 300000,
    onTimeout: () => { log.push("timeout"); onTimeout(); },
    setTimer: (fn, ms) => { assert.equal(ms, 300000); fire = fn; return 1; },
    clearTimer: () => { cleared = true; },
  });
  // the runner's own handlers, attached after the bind (as in runAgyCommand)
  child.on("error", () => { hold.cancelTimeout(); log.push("runner error handler"); });
  child.on("close", () => { hold.cancelTimeout(); log.push("runner close handler"); });
  return { child, f, log, fire: () => fire(), get releases() { return releases; }, get cleared() { return cleared; } };
}

test("agy hold: 'exit' without 'close' (a grandchild keeps stdout open) releases busy", () => {
  const h = agyHarness();
  h.child.emit("exit", 0, null);
  assert.equal(h.f.isBusy(), false);
  assert.equal(h.releases, 1);
});

test("agy hold: the 5-minute kill timeout releases busy even with no child event (and if onTimeout throws)", () => {
  const h = agyHarness();
  assert.equal(h.f.isBusy(), true);
  h.fire();
  assert.deepEqual(h.log, ["timeout", "released"]);
  assert.equal(h.f.isBusy(), false);
  const g = agyHarness({ onTimeout: () => { throw new Error("kill failed"); } });
  assert.throws(() => g.fire(), /kill failed/);
  assert.equal(g.f.isBusy(), false, "released in the timer's finally");
});

test("agy hold: 'error' then 'close' releases once; a normal run releases once, at 'exit' (before 'close', where it was released until now)", () => {
  const e = agyHarness();
  e.child.emit("error", new Error("spawn ENOENT"));
  assert.equal(e.f.isBusy(), false);
  e.child.emit("close", -2);
  assert.equal(e.releases, 1);
  assert.deepEqual(e.log, ["released", "runner error handler", "runner close handler"]);
  assert.equal(e.cleared, true, "the runner's handlers still cancel the kill timer");

  const n = agyHarness();
  n.child.emit("exit", 0, null);
  assert.deepEqual(n.log, ["released"], "released at 'exit' — earlier than the old 'close' handler");
  n.child.emit("close", 0, null);
  assert.equal(n.releases, 1);
  assert.deepEqual(n.log, ["released", "runner close handler"]);
  n.fire(); // a late timer (if it were not cancelled) releases nothing more
  assert.equal(n.releases, 1);
});

test("bindChildHold refuses a missing release or timeout", () => {
  const c = new EventEmitter();
  assert.throws(() => bindChildHold(c, null, { timeoutMs: 1 }), /release/);
  assert.throws(() => bindChildHold(c, () => {}, {}), /timeoutMs/);
});

// ─── (2) BUG 1: the poller's close un-busies a running management cycle ──────
/**
 * A poller tick starts its read, a management cycle starts (the tick has not taken the flag yet, so
 * the cycle's entry check passes), the tick then fires a close (take … release). Returns what the
 * readers see while the cycle is still running, and whether a second cycle could start then.
 */
async function bug1Scenario(impl) {
  const read = gate(); const close = gate(); const cycleWork = gate();
  const seen = {};
  let pollBusy = false;
  const pollerTick = (async () => {
    pollBusy = true;
    try {
      await read.wait();                       // getMyPositions …
      const release = impl.take("poller_exit_close");
      try { await close.wait(); } finally { release(); }
    } finally { pollBusy = false; }
  })();
  await tick();
  let cycleRan = false;
  const runCycle = async () => {
    if (impl.read()) return null;            // runManagementCycle's entry check
    const release = impl.take("management_cycle");
    try { cycleRan = true; await cycleWork.wait(); return "done"; } finally { release(); }
  };
  const cycle = runCycle();
  await tick();
  read.open(); await tick();                   // the tick fires its close mid-cycle
  close.open(); await pollerTick;              // … and finishes it
  seen.flagMidCycle = impl.read();
  seen.pollerSkip = pollerSkipReason({ managementBusy: impl.read(), pollBusy });
  seen.secondCycle = await Promise.race([runCycle().then((r) => r ?? "refused"), tick().then(() => "started")]);
  cycleWork.open();
  await cycle;
  await tick();
  seen.flagAfter = impl.read();
  seen.cycleRan = cycleRan;
  return seen;
}

function assertCycleStaysExcluded(seen) {
  assert.equal(seen.cycleRan, true);
  assert.equal(seen.flagMidCycle, true, "the management cycle is still running: _managementBusy must stay set");
  assert.equal(seen.pollerSkip, "management_cycle", "the next poller tick must stay excluded");
  assert.equal(seen.secondCycle, "refused", "a second management cycle must not start");
  assert.equal(seen.flagAfter, false, "free once the last holder released");
}

test("BUG 1 reproduced: the old inline pattern clears the cycle's flag; the new mechanism keeps it until the cycle ends", async () => {
  const old = await bug1Scenario(oldInlineFlag());
  assert.equal(old.flagMidCycle, false, "old pattern: the poller's finally cleared the running cycle's flag");
  assert.equal(old.pollerSkip, null, "old pattern: the next poller tick would run beside the cycle");
  assert.throws(() => assertCycleStaysExcluded(old), "the regression assertion FAILS on the old pattern");
  assertCycleStaysExcluded(await bug1Scenario(newFlag()));
});

test("BUG 1, other order: the cycle ends while the poller's close still runs", async () => {
  async function scenario(impl) {
    const close = gate();
    const releaseCycle = impl.take("management_cycle");
    const pollerClose = (async () => { const r = impl.take("poller_exit_close"); try { await close.wait(); } finally { r(); } })();
    await tick();
    releaseCycle();                            // the cycle's finally (releaseManagementCycle)
    const mid = impl.read();
    close.open(); await pollerClose;
    return { mid, after: impl.read() };
  }
  assert.deepEqual(await scenario(oldInlineFlag()), { mid: false, after: false }, "old: a new cycle could start beside the close");
  assert.deepEqual(await scenario(newFlag()), { mid: true, after: false });
});

// ─── (3) BUG 2: the dashboard close un-busies the Telegram agent ─────────────
async function bug2Scenario(impl) {
  const agentWork = gate(); const closeWork = gate();
  const agent = (async () => { const r = impl.take("telegram_agent"); try { await agentWork.wait(); } finally { r(); } })();
  const dashboardClose = (async () => { const r = impl.take("dashboard_close"); try { await closeWork.wait(); } finally { r(); } })();
  await tick();
  closeWork.open(); await dashboardClose;
  const midAgent = impl.read();
  // the readers: the management / screening entry checks and the Telegram queue all read `busy`
  const cycleWouldStart = !(false || false || impl.read());
  agentWork.open(); await agent;
  return { midAgent, cycleWouldStart, after: impl.read() };
}
function assertAgentStaysBusy(seen) {
  assert.equal(seen.midAgent, true, "the agent is still running: busy must stay set");
  assert.equal(seen.cycleWouldStart, false);
  assert.equal(seen.after, false);
}

test("BUG 2 reproduced: the old dashboard close clears `busy` under the agent; the new one does not", async () => {
  const old = await bug2Scenario(oldInlineFlag());
  assert.equal(old.midAgent, false, "old pattern: the dashboard close's finally cleared the agent's busy");
  assert.throws(() => assertAgentStaysBusy(old), "the regression assertion FAILS on the old pattern");
  assertAgentStaysBusy(await bug2Scenario(newFlag()));
});

// ─── (4) source-level guards over index.js (AST) ─────────────────────────────
// Same rule as test/index-no-undef.test.js: typescript is a declared devDependency; when it cannot be
// resolved these tests FAIL, unless MERIDIAN_SKIP_TS_CHECK=1 (then they are skipped).
const SKIP_TS = process.env.MERIDIAN_SKIP_TS_CHECK === "1";
let ts = null;
try { ts = createRequire(import.meta.url)("typescript"); } catch { /* reported below */ }
const tsOpt = ts ? {} : { skip: SKIP_TS ? "typescript not installed (MERIDIAN_SKIP_TS_CHECK=1)" : "typescript not installed" };
if (!ts && !SKIP_TS) {
  test("typescript is installed (busy-flag AST guards)", () => {
    assert.fail("typescript is a devDependency — run npm install (or set MERIDIAN_SKIP_TS_CHECK=1 to skip this check)");
  });
}

const parse = (src) => ts.createSourceFile("index.js", src, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
function walk(node, fn) { fn(node); ts.forEachChild(node, (c) => walk(c, fn)); }
/** Like walk, but does not enter nested functions (their bodies do not run where they are written). */
function walkRun(node, fn) { fn(node); ts.forEachChild(node, (c) => { if (!ts.isFunctionLike(c)) walkRun(c, fn); }); }
const lineOf = (sf, node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
const hasAwaitOrYield = (node) => { if (ts.isFunctionLike(node)) return false; let f = false; walkRun(node, (n) => { if (ts.isAwaitExpression(n) || ts.isYieldExpression(n)) f = true; }); return f; };
const callsIn = (sf, node) => { const out = []; walkRun(node, (n) => { if (ts.isCallExpression(n) || ts.isNewExpression(n)) out.push(n.expression.getText(sf).replace(/\?\./g, ".")); }); return out; };
const stmtText = (sf, st) => st.getText(sf).replace(/\s+/g, " ");
/** The statement (direct child of a block) that contains `node`. */
function stmtOf(node) { let p = node; while (p.parent && !ts.isBlock(p.parent) && !ts.isSourceFile(p.parent)) p = p.parent; return p; }
function findFn(sf, pred) { let f = null; walk(sf, (n) => { if (!f && ts.isFunctionLike(n) && n.body && pred(n)) f = n; }); return f; }
const fnNamed = (sf, name) => findFn(sf, (n) => n.name?.getText(sf) === name);
const endsWithExit = (st) => { const ss = ts.isBlock(st) ? st.statements : [st]; const l = ss[ss.length - 1]; return !!l && (ts.isReturnStatement(l) || ts.isThrowStatement(l)); };
/** A declaration that cannot throw or await: no initializer, a literal, [], {}, a function, or literal arithmetic. */
function isInertExpr(e) {
  if (!e) return true;
  if ([ts.SyntaxKind.NullKeyword, ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword].includes(e.kind)) return true;
  if (ts.isNumericLiteral(e) || ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return true;
  if (ts.isArrayLiteralExpression(e) && e.elements.length === 0) return true;
  if (ts.isObjectLiteralExpression(e) && e.properties.length === 0) return true;
  if (ts.isArrowFunction(e) || ts.isFunctionExpression(e)) return true;
  if (ts.isBinaryExpression(e)) return [ts.SyntaxKind.AsteriskToken, ts.SyntaxKind.PlusToken, ts.SyntaxKind.MinusToken, ts.SyntaxKind.SlashToken].includes(e.operatorToken.kind) && isInertExpr(e.left) && isInertExpr(e.right);
  if (ts.isParenthesizedExpression(e)) return isInertExpr(e.expression);
  return false;
}
const isInert = (st) => ts.isVariableStatement(st) && st.declarationList.declarations.every((d) => isInertExpr(d.initializer));

// Sync calls allowed between a flag's check and its take (they cannot await; a throw there happens
// before the take, so nothing is held): string / regex reads and the REPL's rl.pause().
const CHECK_TAKE_ALLOWED_CALLS = new Set(["rl.pause", "text.match", "text.startsWith"]);

/** Writes to `_managementBusy` / `busy`: only the onChange mirror. */
function checkFlagWrites(src) {
  const sf = parse(src);
  const writes = { _managementBusy: [], busy: [] };
  walk(sf, (n) => {
    const isAssign = ts.isBinaryExpression(n) && n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && n.operatorToken.kind <= ts.SyntaxKind.LastAssignment;
    const isUpdate = (ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n)) && (n.operator === ts.SyntaxKind.PlusPlusToken || n.operator === ts.SyntaxKind.MinusMinusToken);
    const target = isAssign ? n.left : isUpdate ? n.operand : null;
    if (target && ts.isIdentifier(target) && target.text in writes) writes[target.text].push(n);
  });
  for (const [name, flagVar] of [["_managementBusy", "_managementFlag"], ["busy", "_busyFlag"]]) {
    assert.equal(writes[name].length, 1, `${name}: exactly one write expected, found lines ${writes[name].map((n) => lineOf(sf, n)).join(", ")}`);
    const w = writes[name][0];
    assert.equal(w.right?.getText(sf), "isBusy", `${name}: the only write mirrors onChange's argument`);
    let p = w.parent; let inOnChange = false; let decl = null;
    while (p) {
      if (ts.isPropertyAssignment(p) && p.name.getText(sf) === "onChange") inOnChange = true;
      if (ts.isVariableDeclaration(p)) { decl = p; break; }
      p = p.parent;
    }
    assert.ok(inOnChange, `${name}: the write is not inside an onChange`);
    assert.equal(decl?.name.getText(sf), flagVar);
    assert.match(decl.initializer.getText(sf), /^createBusyFlag\(/);
  }
  assert.match(src, /^let _managementBusy = false;/m);
  assert.match(src, /^let busy = false;/m);
}

/**
 * Every `const X = <flag>.take("…")` is paired with its release: (a) followed only by inert
 * declarations, then a `try` whose `finally` begins with `X();` or with a call passing `release: X`;
 * or (b) the agy hand-off: X goes to runAgyCommand with a `.catch` that calls X(), and runAgyCommand
 * binds it to the child with bindChildHold (exit / error / close / kill timeout) with no await
 * between the spawn and the bind. Proves the lexical pairing; not Node's child-event contract.
 */
function checkTakePairing(src) {
  const sf = parse(src);
  const takes = [];
  walk(sf, (n) => {
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === "take"
      && ["_managementFlag", "_busyFlag"].includes(n.expression.expression.getText(sf))) takes.push(n);
  });
  assert.deepEqual(takes.map((c) => `${c.expression.expression.getText(sf)}:${c.arguments[0]?.getText(sf)}`).sort(), [
    '_busyFlag:"agy"', '_busyFlag:"agy"', '_busyFlag:"dashboard_close"', '_busyFlag:"repl"', '_busyFlag:"repl_startup"', '_busyFlag:"telegram_agent"',
    '_managementFlag:"agent_close"', '_managementFlag:"agent_latched_close"', '_managementFlag:"health_check"', '_managementFlag:"management_cycle"', '_managementFlag:"poller_close_resume"', '_managementFlag:"poller_exit_close"', '_managementFlag:"poller_hold_limit_close"', '_managementFlag:"straddle_decision"', '_managementFlag:"trail_reread_close"',
  ]);
  const callsRelease = (st, rel) => ts.isExpressionStatement(st) && ts.isCallExpression(st.expression) && st.expression.expression.getText(sf) === rel && st.expression.arguments.length === 0;
  const passesRelease = (st, rel) => { let f = false; walk(st, (n) => { if (ts.isPropertyAssignment(n) && n.name.getText(sf) === "release" && n.initializer.getText(sf) === rel) f = true; }); return f; };
  for (const call of takes) {
    const decl = call.parent;
    assert.ok(ts.isVariableDeclaration(decl) && decl.initializer === call, `line ${lineOf(sf, call)}: take() must initialise a const`);
    assert.equal(decl.parent.flags & ts.NodeFlags.Const, ts.NodeFlags.Const, `line ${lineOf(sf, call)}: not a const`);
    const rel = decl.name.getText(sf);
    const st = decl.parent.parent;
    const stmts = st.parent.statements;
    let i = stmts.indexOf(st) + 1;
    const holder = call.arguments[0].getText(sf);
    if (holder === '"agy"') {
      const rest = stmts.slice(i).map((x) => x.getText(sf)).join("\n");
      assert.match(rest, new RegExp(`runAgyCommand\\([^\\n]*, ${rel}\\)\\.catch\\(\\(e\\) => \\{[\\s\\S]{0,200}?\\n\\s+${rel}\\(\\);\\n\\s+\\}\\);\\n\\s*return;`), `line ${lineOf(sf, call)}: agy hand-off`);
      continue;
    }
    while (i < stmts.length && isInert(stmts[i])) i++;
    const tryStmt = stmts[i];
    assert.ok(tryStmt && ts.isTryStatement(tryStmt), `line ${lineOf(sf, call)} (${holder}): the take must be followed by inert declarations and a try (found ${tryStmt && stmtText(sf, tryStmt).slice(0, 60)})`);
    assert.ok(tryStmt.finallyBlock, `line ${lineOf(sf, call)} (${holder}): the try has no finally`);
    const first = tryStmt.finallyBlock.statements[0];
    assert.ok(first && (callsRelease(first, rel) || passesRelease(first, rel)), `line ${lineOf(sf, call)} (${holder}): the finally must release first (found ${first && stmtText(sf, first).slice(0, 80)})`);
  }
  // runAgyCommand: the hold is bound to the child (exit / error / close / kill timeout), right after spawn
  const agy = fnNamed(sf, "runAgyCommand");
  assert.ok(agy, "runAgyCommand not found");
  assert.equal(agy.parameters[2]?.name.getText(sf), "releaseBusy");
  const body = agy.body.statements;
  const iSpawn = body.findIndex((x) => /= spawn\(/.test(x.getText(sf)));
  const iBind = body.findIndex((x) => /= bindChildHold\(child, releaseBusy, \{\s+timeoutMs: 300000,/.test(x.getText(sf)));
  assert.ok(iSpawn >= 0 && iBind > iSpawn, "bindChildHold(child, releaseBusy, { timeoutMs: 300000 … }) after the spawn");
  for (let k = iSpawn + 1; k < iBind; k++) assert.ok(!hasAwaitOrYield(body[k]), `runAgyCommand: an await between the spawn and bindChildHold (line ${lineOf(sf, body[k])})`);
  assert.ok(!/killTimeout/.test(agy.getText(sf)), "the old unbound kill timer came back");
}

/**
 * Check-then-take is one synchronous step: between a flag's CHECK (an `if` reading it that returns
 * or throws) and its TAKE in the same block there is no await / yield and no call except the
 * allow-listed synchronous ones — other `if`s are allowed when their condition obeys the same rule
 * and their branch always returns (a path through them never reaches the take). Every taker of the
 * four flags is listed, either here or as one that checks nothing.
 */
const CHECK_TAKE_SITES = [
  { flag: "_managementBusy", take: '_managementFlag.take("management_cycle")' },
  { flag: "_managementBusy", take: '_managementFlag.take("health_check")' },
  { flag: "_managementBusy", take: '_managementFlag.take("agent_close")' }, // close-runner.js runExclusive (2026-12-28)
  { flag: "_managementBusy", take: '_managementFlag.take("straddle_decision")' }, // straddle-decision.js runExclusive (2026-12-27)
  { flag: "_managementBusy", take: '_managementFlag.take("trail_reread_close")' }, // trail-reread-enforce.js runExclusive (2026-12-17)
  { flag: "busy", take: '_busyFlag.take("repl")' },
  { flag: "busy", take: '_busyFlag.take("telegram_agent")' },
  { flag: "_screeningBusy", take: "_screeningBusy = true" },
  { flag: "_commandCloseInFlight", take: "_commandCloseInFlight = true", fn: "handleCommandClose" },
  { flag: "_commandCloseInFlight", take: "_commandCloseInFlight = true", fn: "runLimitOrderClose" },
  { flag: "_commandCloseInFlight", take: "_commandCloseInFlight = true", fn: "claimSkimSlot" },
];
// Takers that check nothing first (they rely on another exclusion, or none by design).
// agent_latched_close: a rule's own exit after its deadline; it runs beside a management cycle on purpose (its other checks are in check()).
const UNCHECKED_TAKES = ['_managementFlag.take("agent_latched_close")', '_managementFlag.take("poller_close_resume")', '_managementFlag.take("poller_hold_limit_close")', '_managementFlag.take("poller_exit_close")', '_busyFlag.take("dashboard_close")', '_busyFlag.take("agy")', '_busyFlag.take("repl_startup")'];

function findTakeStatements(sf, takeText) {
  const out = [];
  walk(sf, (n) => {
    if ((ts.isVariableStatement(n) || ts.isExpressionStatement(n)) && ts.isBlock(n.parent)) {
      const hit = ts.isVariableStatement(n)
        ? n.declarationList.declarations.some((d) => d.initializer?.getText(sf).startsWith(takeText))
        : n.getText(sf).startsWith(takeText);
      if (hit) out.push(n);
    }
  });
  return out;
}
function enclosingFnName(sf, node) { let p = node.parent; while (p && !(ts.isFunctionLike(p) && p.body)) p = p.parent; return p?.name?.getText(sf) ?? null; }

function checkAtomicCheckTake(src) {
  const sf = parse(src);
  // completeness: every take of the four flags is classified
  const all = [];
  walk(sf, (n) => {
    if (ts.isCallExpression(n) && /^(_managementFlag|_busyFlag)\.take$/.test(n.expression.getText(sf))) all.push(`${n.expression.getText(sf)}(${n.arguments[0].getText(sf)})`);
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && ["_screeningBusy", "_commandCloseInFlight"].includes(n.left.getText(sf)) && n.right.kind === ts.SyntaxKind.TrueKeyword) all.push(`${n.left.getText(sf)} = true`);
  });
  const classified = [...CHECK_TAKE_SITES.map((x) => x.take), ...UNCHECKED_TAKES];
  for (const t of all) assert.ok(classified.includes(t), `unclassified take: ${t}`);
  for (const site of CHECK_TAKE_SITES) {
    let takes = findTakeStatements(sf, site.take);
    if (site.fn) takes = takes.filter((x) => enclosingFnName(sf, x) === site.fn);
    assert.ok(takes.length >= 1, `take not found: ${site.take}${site.fn ? ` in ${site.fn}` : ""}`);
    for (const takeSt of takes) {
      const stmts = takeSt.parent.statements;
      const iTake = stmts.indexOf(takeSt);
      let iCheck = -1;
      for (let k = iTake - 1; k >= 0; k--) {
        const x = stmts[k];
        if (ts.isIfStatement(x) && new RegExp(`(^|[^\\w$])${site.flag}([^\\w$]|$)`).test(x.expression.getText(sf)) && endsWithExit(x.thenStatement)) { iCheck = k; break; }
      }
      const where = `${site.take} (line ${lineOf(sf, takeSt)})`;
      assert.ok(iCheck >= 0, `${where}: no check of ${site.flag} before the take in the same block`);
      assert.ok(!hasAwaitOrYield(stmts[iCheck].expression), `${where}: await in the check`);
      for (let k = iCheck + 1; k < iTake; k++) {
        const x = stmts[k];
        if (ts.isFunctionDeclaration(x)) continue;
        const scan = ts.isIfStatement(x) && !x.elseStatement && endsWithExit(x.thenStatement) ? x.expression : x;
        assert.ok(!hasAwaitOrYield(scan), `${where}: await / yield between the check and the take (line ${lineOf(sf, x)}: ${stmtText(sf, x).slice(0, 60)})`);
        if (ts.isIfStatement(x) && scan === x) assert.fail(`${where}: an if that can fall through to the take sits between the check and the take (line ${lineOf(sf, x)})`);
        for (const c of callsIn(sf, scan)) assert.ok(CHECK_TAKE_ALLOWED_CALLS.has(c), `${where}: call ${c}() between the check and the take (line ${lineOf(sf, x)})`);
      }
      // the take itself awaits nothing
      assert.ok(!hasAwaitOrYield(takeSt), `${where}: the take awaits`);
    }
  }
}

/**
 * `_screeningBusy`: set once (runScreeningCycle), cleared only by releaseScreeningBusy. From the set
 * to the main try: only calls that cannot throw (each try-wrapped inside) and inert declarations,
 * then the pre-check try (no finally; its catch releases and returns; every return in it is
 * preceded by a release), then IMMEDIATELY the main try whose finally releases first. So no await
 * and no throw can leave the flag set.
 */
const SCREENING_PRE_CALLS = new Set(["Date.now", "parseScreeningPollerMode", "_screenPollShadow.beginCycle", "writeHeartbeat"]);
function checkScreeningRelease(src) {
  const sf = parse(src);
  const sets = []; const clears = [];
  walk(sf, (n) => {
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && n.left.getText(sf) === "_screeningBusy") (n.right.kind === ts.SyntaxKind.TrueKeyword ? sets : clears).push(n);
  });
  assert.equal(sets.length, 1, "_screeningBusy is set in one place");
  assert.equal(clears.length, 1, "_screeningBusy is cleared in one place");
  assert.equal(enclosingFnName(sf, sets[0]), "runScreeningCycle");
  assert.equal(enclosingFnName(sf, clears[0]), "releaseScreeningBusy");
  const setSt = stmtOf(sets[0]);
  const stmts = setSt.parent.statements;
  let i = stmts.indexOf(setSt) + 1;
  for (; i < stmts.length && !ts.isTryStatement(stmts[i]); i++) {
    const x = stmts[i];
    if (isInert(x)) continue;
    assert.ok(ts.isExpressionStatement(x) || (ts.isIfStatement(x) && !x.elseStatement), `runScreeningCycle: unexpected statement before the pre-check try (line ${lineOf(sf, x)}: ${stmtText(sf, x).slice(0, 60)})`);
    assert.ok(!hasAwaitOrYield(x), `runScreeningCycle: await before the pre-check try (line ${lineOf(sf, x)})`);
    for (const c of callsIn(sf, x)) assert.ok(SCREENING_PRE_CALLS.has(c), `runScreeningCycle: call ${c}() between the set and the pre-check try (line ${lineOf(sf, x)})`);
  }
  const pre = stmts[i];
  assert.ok(pre && ts.isTryStatement(pre) && !pre.finallyBlock && pre.catchClause, "the pre-check try/catch follows");
  const isRelease = (x) => x && stmtText(sf, x) === "releaseScreeningBusy();";
  const cat = pre.catchClause.block.statements;
  const releasesFirst = isRelease(cat[0]) || (ts.isTryStatement(cat[0]) && cat[0].finallyBlock && isRelease(cat[0].finallyBlock.statements[0]));
  assert.ok(releasesFirst && cat.length === 2 && ts.isReturnStatement(cat[1]), "the pre-check catch releases (first, or in the finally of its first statement) and returns");
  walkRun(pre.tryBlock, (n) => {
    if (!ts.isReturnStatement(n)) return;
    const blockStmts = n.parent.statements;
    assert.ok(blockStmts && isRelease(blockStmts[blockStmts.indexOf(n) - 1]), `runScreeningCycle: a return in the pre-check without a release before it (line ${lineOf(sf, n)})`);
  });
  const main = stmts[i + 1];
  assert.ok(main && ts.isTryStatement(main) && main.finallyBlock, `runScreeningCycle: the main try must follow the pre-check IMMEDIATELY (found ${main && stmtText(sf, main).slice(0, 60)})`);
  assert.ok(isRelease(main.finallyBlock.statements[0]), "the main try's finally releases first");
}

/** `_commandCloseInFlight`: every take but the skimmer's is followed by inert declarations and a try whose finally clears it first. */
function checkCloseSlot(src) {
  const sf = parse(src);
  const takes = []; const clears = [];
  walk(sf, (n) => {
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && n.left.getText(sf) === "_commandCloseInFlight") (n.right.kind === ts.SyntaxKind.TrueKeyword ? takes : clears).push(n);
  });
  assert.deepEqual(takes.map((n) => enclosingFnName(sf, n)).sort(), ["claimSkimSlot", "handleCommandClose", "runLimitOrderClose"]);
  for (const n of takes) {
    const fn = enclosingFnName(sf, n);
    if (fn === "claimSkimSlot") continue; // released by unclaimSkimSlot from tools/transfer.js's own try/finally (ownership-aware)
    const st = stmtOf(n);
    const stmts = st.parent.statements;
    let i = stmts.indexOf(st) + 1;
    while (i < stmts.length && isInert(stmts[i])) i++;
    const t = stmts[i];
    assert.ok(t && ts.isTryStatement(t) && t.finallyBlock, `${fn}: the take must be followed by inert declarations and a try (found ${t && stmtText(sf, t).slice(0, 60)})`);
    assert.equal(stmtText(sf, t.finallyBlock.statements[0]), "_commandCloseInFlight = false;", `${fn}: the finally clears the slot first`);
  }
  for (const n of clears) {
    const fn = enclosingFnName(sf, n);
    if (fn === "unclaimSkimSlot") { let p = n.parent; while (p && !ts.isIfStatement(p)) p = p.parent; assert.equal(p?.expression.getText(sf), "_skimOwnsCloseSlot", "the skimmer clears only the slot it owns"); continue; }
    assert.ok(["handleCommandClose", "runLimitOrderClose"].includes(fn), `unexpected clear of _commandCloseInFlight in ${fn}`);
  }
}

test("index.js: `_managementBusy` and `busy` are written ONLY by their busy-flag's onChange", tsOpt, () => {
  checkFlagWrites(IDX);
  // regex backstop (text level, comments included)
  const rest = IDX.replace(/^let _managementBusy = false;.*$/m, "").replace(/^let busy = false;$/m, "");
  assert.ok(!/(^|[^\w.$])_managementBusy\s*=(?!=)/m.test(rest.replace("_managementBusy = isBusy;", "")), "a direct _managementBusy assignment came back");
  assert.ok(!/(^|[^\w.$])busy\s*=(?!=)/m.test(rest.replace("busy = isBusy;", "")), "a direct busy assignment came back");
});

test("index.js: every take is released by its own holder in a finally, or bound to the agy child (structural)", tsOpt, () => {
  checkTakePairing(IDX);
  assert.match(IDX, /release: releaseManagementFlag, \/\/ this cycle's own hold only/);
  assert.match(IDX, /writeHeartbeat\("pnl_poll"\);\n[^\n]*\n\s+try \{ _managementFlag\.checkLongHolds\(\); _busyFlag\.checkLongHolds\(\); \} catch \{ \/\* log only \*\/ \}/);
});

test("index.js: every check-then-take is one synchronous step (no await / yield / unlisted call between)", tsOpt, () => {
  checkAtomicCheckTake(IDX);
  // the management cycle's take is the statement right after its entry check
  assert.match(IDX, /if \(_managementBusy \|\| _commandCloseInFlight \|\| busy\) return null;\n(\s*\/\/[^\n]*\n)*\s*const releaseManagementFlag = _managementFlag\.take\("management_cycle"\);/);
});

test("index.js: _screeningBusy cannot stay set (no await / throw outside a releasing try)", tsOpt, () => {
  checkScreeningRelease(IDX);
});

test("index.js: _commandCloseInFlight is released by its taker's finally (response head inside the try)", tsOpt, () => {
  checkCloseSlot(IDX);
  assert.match(IDX, /\n  try \{\n    if \(isStreaming\) \{\n      res\.writeHead\(200, \{/);
});

test("the guards catch the mutants (an await / throwing call between check, take and try)", tsOpt, () => {
  const mutate = (from, to) => { assert.equal(IDX.split(from).length, 2, `mutation anchor not unique: ${from.slice(0, 60)}`); return IDX.replace(from, to); };
  // m5: an await between the management cycle's check and take
  const m5 = mutate("  if (_managementBusy || _commandCloseInFlight || busy) return null;\n", "  if (_managementBusy || _commandCloseInFlight || busy) return null;\n  await sleep(1);\n");
  assert.throws(() => checkAtomicCheckTake(m5), /await \/ yield between the check and the take/);
  // the same for the health check, the Telegram agent, the screening cycle and the dashboard close
  assert.throws(() => checkAtomicCheckTake(mutate('    if (_managementBusy) return;\n    const releaseManagementFlag', '    if (_managementBusy) return;\n    await sleep(1);\n    const releaseManagementFlag')), /await/);
  assert.throws(() => checkAtomicCheckTake(mutate('  const releaseBusy = _busyFlag.take("telegram_agent");', '  await sleep(1);\n  const releaseBusy = _busyFlag.take("telegram_agent");')), /await/);
  assert.throws(() => checkAtomicCheckTake(mutate("  _screeningBusy = true;", "  await sleep(1);\n  _screeningBusy = true;")), /await/);
  assert.throws(() => checkAtomicCheckTake(mutate('  // Reserve the command slot before', '  getTrackedPosition(positionAddress);\n  // Reserve the command slot before')), /call getTrackedPosition\(\)/);
  // the old management shape: work between the take and the try
  assert.throws(() => checkTakePairing(mutate('  const releaseManagementFlag = _managementFlag.take("management_cycle");\n', '  const releaseManagementFlag = _managementFlag.take("management_cycle");\n  writeHeartbeat("management");\n')), /inert declarations and a try/);
  // the old screening shape: an await between the pre-check and the main try
  assert.throws(() => checkScreeningRelease(mutate("    return endCycle(cycle, screenReport);\n  }\n  try {\n    // First in the main try", "    return endCycle(cycle, screenReport);\n  }\n  liveMessage = await createLiveMessage(\"x\");\n  try {\n    // First in the main try")), /main try must follow the pre-check IMMEDIATELY/);
  // the old close-slot shape: the response head between the take and the try
  assert.throws(() => checkCloseSlot(mutate("  _commandCloseInFlight = true;\n  const sendProgress", "  _commandCloseInFlight = true;\n  res.writeHead(200);\n  const sendProgress")), /inert declarations and a try/);
  // the agy hold without its time bound
  assert.throws(() => checkTakePairing(IDX.replace(/const childHold = bindChildHold\(child, releaseBusy, \{/, "const childHold = bindChildHold(child, () => {}, {")), /bindChildHold/);
});

test("index.js readers are unchanged: they read the mirrored booleans, nothing else", () => {
  for (const re of [
    /if \(_managementBusy \|\| _commandCloseInFlight \|\| busy\) return null;/,
    /function engineBusy\(\) \{\n\s+return busy \|\| _managementBusy \|\| _screeningBusy;\n\}/,
    /if \(_managementBusy\) kinds\.push\("management_cycle"\);/,
    /if \(busy\) kinds\.push\("agent"\);/,
    /managementBusy: _managementBusy, screeningBusy: _screeningBusy, chatBusy: busy, pollerTick: _pnlPollTickActive,/,
    /canDrain: \(\) => _telegramQueue\.length > 0 && !_managementBusy && !_screeningBusy && !busy,/, // the drain loop condition (telegram-queue-drain.js)
    /_pollGap\.noteRefused\(pollSkip === "management_cycle" && _managementPhase \? _managementPhase : pollSkip\);/,
  ]) assert.match(IDX, re);
  assert.ok(!/_managementFlag\.isBusy\(\)|_busyFlag\.isBusy\(\)/.test(IDX), "readers stay on the booleans");
});

test("index.js with the exitRulesAlwaysOn branches left in: the same structural guards hold", tsOpt, () => {
  const RAW = indexSource({ alwaysOn: true });
  assert.match(RAW, /_alwaysOn/);
  checkFlagWrites(RAW);
  checkTakePairing(RAW);
  checkAtomicCheckTake(RAW);
  checkScreeningRelease(RAW);
  checkCloseSlot(RAW);
  assert.match(RAW, /if \(_managementBusy \|\| \(!alwaysOn && \(_commandCloseInFlight \|\| busy\)\)\) return null;\n(\s*\/\/[^\n]*\n)*\s*const releaseManagementFlag = /);
  const m = RAW.replace("  if (_managementBusy || (!alwaysOn && (_commandCloseInFlight || busy))) return null;\n", (x) => `${x}  await sleep(1);\n`);
  assert.notEqual(m, RAW);
  assert.throws(() => checkAtomicCheckTake(m), /await \/ yield between the check and the take/);
  // the switch itself: set and cleared in one place each, never awaited on
  assert.equal(RAW.match(/\b_alwaysOn = /g).length, 3, "let, startCronJobs, the scheduler stop");
});

// ─── (5) property test: old vs new over seeded random schedules ──────────────
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Runs one schedule of {take h} / {release h} / {read} / {rerelease h} steps on both implementations. */
function runSchedule(steps) {
  const o = oldInlineFlag(); const n = newFlag();
  const oRel = new Map(); const nRel = new Map(); const active = new Set();
  const reads = [];
  for (const s of steps) {
    if (s.op === "take") { oRel.set(s.h, o.take(s.h)); nRel.set(s.h, n.take(s.h)); active.add(s.h); }
    else if (s.op === "release") { oRel.get(s.h)(); nRel.get(s.h)(); active.delete(s.h); }
    else if (s.op === "rerelease") { nRel.get(s.h)(); } // a finally after an explicit release (new only: the old one had no such call)
    reads.push({ old: o.read(), next: n.read(), active: active.size });
  }
  return reads;
}

test("property: non-overlapping holders → every reader sees exactly the old value (2,000 schedules)", () => {
  const rnd = mulberry32(20261201);
  for (let k = 0; k < 2000; k++) {
    const steps = [];
    const holders = 1 + Math.floor(rnd() * 6);
    for (let h = 0; h < holders; h++) {
      const name = `h${h}`;
      for (let r = Math.floor(rnd() * 3); r > 0; r--) steps.push({ op: "read" });
      steps.push({ op: "take", h: name });
      for (let r = Math.floor(rnd() * 3); r > 0; r--) steps.push({ op: "read" });
      steps.push({ op: "release", h: name });
      if (rnd() < 0.3) steps.push({ op: "rerelease", h: name });
    }
    for (const [i, r] of runSchedule(steps).entries()) assert.equal(r.next, r.old, `schedule ${k}, step ${i}`);
  }
});

test("property: overlapping holders → busy whenever at least one holder is active (2,000 schedules)", () => {
  const rnd = mulberry32(42);
  let oldWrong = 0;
  for (let k = 0; k < 2000; k++) {
    const n = 2 + Math.floor(rnd() * 5);
    // each holder: one take, then its release (plus maybe a duplicate release), in random interleaving
    const pending = Array.from({ length: n }, (_, i) => [{ op: "take", h: `h${i}` }, { op: "release", h: `h${i}` }, ...(rnd() < 0.3 ? [{ op: "rerelease", h: `h${i}` }] : [])]);
    const steps = [];
    while (pending.some((q) => q.length)) {
      const live = pending.filter((q) => q.length);
      steps.push(live[Math.floor(rnd() * live.length)].shift());
      if (rnd() < 0.5) steps.push({ op: "read" });
    }
    for (const [i, r] of runSchedule(steps).entries()) {
      assert.equal(r.next, r.active > 0, `schedule ${k}, step ${i}`);
      if (r.old !== (r.active > 0)) oldWrong++;
    }
  }
  assert.ok(oldWrong > 0, "the overlapping schedules must exercise the old bug (else the property proves nothing)");
});
