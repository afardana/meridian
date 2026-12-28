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
function withoutAgent(step) {
  for (const [re, to, n] of AGENT_PARTS) {
    const found = (step.match(re) || []).length;
    if (found !== n) throw new Error(`position-step.js: ${found} matches instead of ${n} for ${re}`);
    step = step.replace(re, to);
  }
  return step;
}

export function indexSource() {
  const step = withoutAgent(read("position-step.js"));
  let s = read("index.js");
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
