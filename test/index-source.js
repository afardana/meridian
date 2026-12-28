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

export function indexSource() {
  const step = read("position-step.js");
  let s = read("index.js");
  for (const [line, name, extra] of [[/^ *if \(await pollerPositionStep\(p, .*$/m, "pollerPositionStep", 4], [/^ *await managementExitStep\(p, .*$/m, "managementExitStep", 2]]) {
    if (!line.test(s)) throw new Error(`index.js no longer calls ${name}`);
    s = s.replace(line, () => inline(body(step, name), extra));
  }
  return s;
}
