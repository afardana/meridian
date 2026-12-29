// index.js as text for the source-pinned tests, with the two per-position steps of position-step.js
// (moved out 2026-12-28) put back where they are called, at the loops' own indentation and wording.
import fs from "node:fs";

const read = (f) => fs.readFileSync(new URL(`../${f}`, import.meta.url), "utf8");

function body(step, name) {
  const from = step.indexOf(`return async function ${name}(`);
  const start = step.indexOf("\n", from) + 1;
  return step.slice(start, step.indexOf("\n  };\n}", start));
}
const inline = (text, extra) => text.split("\n").map((l) => (l ? " ".repeat(extra) + l : l)).join("\n")
  .replace(/\breturn "stop";/g, "break;").replace(/\breturn;/g, "continue;");

/**
 * What the position agent (2026-12-28) added to the two steps, taken out again: the older tests pin the rules'
 * own path. Each entry must match, so a change there is noticed. That the mode off changes nothing is tested by
 * running both trees (position-step.test.js).
 */
const AGENT_PARTS = [
  [/^.*(?:holdLimitExit|exit) = .*_agentHooks\.onReading\(.*\n/gm, "", 4],
  [/^.*_agentHooks\.onConfirmed\(.*\n/gm, "", 4],
  [/^.*_agentHooks\.(?:onUnready|onSignal)\(.*\n/gm, "", 3],
  [/^ *\/\/ Position agent: (?:its loss|a deferral or).*\n/gm, "", 2],
  [/^ *\/\/ an answer closes at once, as before; .*\n/gm, "", 1],
  [/^ *if \(holdLimitExit\?\.agent_latched .*\n/gm, "", 1],
  [/^ *holdLimitExit\?\.announce\?\.\(\);.*\n/gm, "", 2],
  [/let holdLimitExit = /g, "const holdLimitExit = ", 2],
  [/^      let exit = await applyExitGates/gm, "      const exit = await applyExitGates", 1],
  [/^ *const run = \(spec\) => .*\n *const rpt = holdLimitExit\.agent_latched .*\n/gm, "          const rpt = await executeManagementActions([p], new Map([[p.position, actionSpec]]), {});\n", 1],
  [/const registration = exit\?\.agent_latched\n.*\n *: registerExitSignal/g, "const registration = registerExitSignal", 1],
  [/ && !exit\.agent_latched\) \{/g, ") {", 1],
  [/exit\.agent_latched \? exit\.agent_exit_context : /g, "", 1],
];
/** The same for exitRulesAlwaysOn (2026-12-29): its hooks are absent in every other mode (exit-rules-off.test.js). */
const ALWAYS_ON_PARTS = [
  [/^ *if \(dispatch\b.*\n/gm, "", 2],
  [/^ *onEvaluated\?\.\(.*\n/gm, "", 2],
  [/^ *if \(watch\) p = .*\n/gm, "", 1],
  [/^ *if \(watch\) \{[\s\S]*?\} \/\/ end of watch\n/gm, "", 1],
];
function withoutAgent(step) {
  for (const [re, to, n] of [...AGENT_PARTS, ...ALWAYS_ON_PARTS]) {
    const found = (step.match(re) || []).length;
    if (found !== n) throw new Error(`position-step.js: ${found} matches instead of ${n} for ${re}`);
    step = step.replace(re, to);
  }
  return step;
}

/** What exitRulesAlwaysOn added inside index.js's older paths, put back to the text those tests pin (each must match once). */
const ALWAYS_ON_INDEX = [
  ["(_managementBusy || (!alwaysOn && (_commandCloseInFlight || busy)))", "(_managementBusy || _commandCloseInFlight || busy)"],
  ["(_screeningBusy || (!_alwaysOn && (_commandCloseInFlight || busy)))", "(_screeningBusy || _commandCloseInFlight || busy)"],
  [/^ *if \(!_screeningBusy\) _exitRulesShadow.*\n/m, ""],
  ['_alwaysOn ? "enforce" : parseScreeningPollerMode(config.pnl)', "parseScreeningPollerMode(config.pnl)"],
  ["await (alwaysOn ? atMost(_closeRunner.runDue(getTrackedPositions(true)), 5_000) : _closeRunner.runDue(getTrackedPositions(true)))", "await _closeRunner.runDue(getTrackedPositions(true))"],
  [/^  const alwaysOn = _alwaysOn != null;.*\n.*_exitRulesShadow.*\n/m, ""],
  [/^ *if \(_alwaysOn\) \{ await _alwaysOn\.tick\(\).*\n/m, ""],
  [/^  if \(_alwaysOn\) \{ \/\/ executeTool itself waits[\s\S]*?\n  \}\n/m, ""],
  ["(_managementBusy || (_screeningBusy && !_alwaysOn))", "(_managementBusy || _screeningBusy)"],
  [" || (_alwaysOn && walletOps.busy())", ""],
  [/^ *if \(taken === true\) exitMap\.releaseOf.*\n/m, ""],
  [/^    const deployMayRun = .*\n    if \(deployMayRun\(\)\) \{/m, "    if (_managementBusy || _screeningBusy) {"],
  [/^ *if \(_alwaysOn && walletOps\.holds\(CAPITAL\)\) return;.*\n/m, ""],
  ["pollerTick: _pnlPollTickActive || exitWorkRunning()", "pollerTick: _pnlPollTickActive"],
  [" && (!_screeningBusy || _screeningCycleMode === \"enforce\")", " && !_screeningBusy"],
  [/^  \/\/ With the always-on poller nothing is queued:.*\n.*\n/m, ""],
  ["if (!_alwaysOn && (_managementBusy || _screeningBusy || busy || (!drained && _telegramQueue.length > 0))) {", "if (_managementBusy || _screeningBusy || busy || (!drained && _telegramQueue.length > 0)) {"],
  [/^ *_exitRulesShadow\?\.kept\("chat".*\n/m, ""],
  [/^ *exitMap\.watch\?\.done.*\n/m, ""],
  ["runPostCloseTxMaintenance({ alwaysOn,", "runPostCloseTxMaintenance({"],
  ["queuedAt = null, onTurn = null }", "queuedAt = null }"],
  [/^ *onTurn\?\.\(\);\n/m, ""],
  ["if (!_alwaysOn && _agentHooks.stopPending()) {\n    if (!_stop", "if (_agentHooks.stopPending()) {\n    if (!_stop"],
  [/^    if \(alwaysOn\) \{\n      \/\/ Beside the cycle, one at a time[\s\S]*?\n    \}\n/m, ""],
  ["llmPositions.length > 0 && !_alwaysOn && _agent", "llmPositions.length > 0 && _agent"],
];
export function withoutAlwaysOn(s) {
  for (const [a, b] of ALWAYS_ON_INDEX) {
    const n = typeof a === "string" ? s.split(a).length - 1 : (s.match(new RegExp(a.source, "gm")) || []).length;
    if (n !== 1) throw new Error(`index.js: ${n} matches instead of 1 for ${a}`);
    s = s.replace(a, () => b);
  }
  return s;
}

/** `alwaysOn`: index.js as it is, for the structural guards that must hold in every mode. */
export function indexSource({ alwaysOn = false } = {}) {
  const step = withoutAgent(read("position-step.js"));
  let s = alwaysOn ? read("index.js") : withoutAlwaysOn(read("index.js"));
  // A stop that waits for the agent keeps screening from starting (position-agent-deadlines.test.js).
  for (const re of [/  \/\/ A stop waits for the position agent:[\s\S]*?_stopPendingLogged = false;\n/, / \|\| _agentHooks\.stopPending\(\)(?=\) return;)/]) {
    if (!re.test(s)) throw new Error(`index.js: no match for ${re}`);
    s = s.replace(re, "");
  }
  for (const [line, name, extra] of [[/^ *if \(await pollerPositionStep\(p, .*$/m, "pollerPositionStep", 4], [/^ *await managementExitStep\(p, .*$/m, "managementExitStep", 2]]) {
    if (!line.test(s)) throw new Error(`index.js no longer calls ${name}`);
    s = s.replace(line, () => inline(body(step, name), extra));
  }
  return s;
}
