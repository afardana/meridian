#!/usr/bin/env node
/**
 * Weekly table of the position agent (docs/experiments/position-agent.md). Read-only.
 *
 *   node scripts/experiments/position-agent-table.js --input .experiments/status/performance.json
 *     [--journal agent-decisions.jsonl | --pg]   journal rows from a file, or from the bot's database
 *     [--ticks post-close-ticks.jsonl]           pool path after the closes (else the records' probes)
 *     [--days 7] [--json]
 */
import fs from "node:fs";
import { formatTable, gradePositionAgent } from "./position-agent-grade.js";

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : null; };
const fail = (why) => { console.error(why); process.exit(2); };

/** A JSON array, { performance: [...] }, or one JSON object per line. */
function rowsOf(file) {
  let text;
  try { text = fs.readFileSync(file, "utf8"); } catch (e) { fail(`cannot read ${file}: ${e.code}`); }
  try {
    const o = JSON.parse(text);
    if (Array.isArray(o)) return o;
    if (Array.isArray(o?.performance)) return o.performance;
    return [o];
  } catch { /* one object per line */ }
  return text.split("\n").flatMap((l) => { try { return l.trim() ? [JSON.parse(l)] : []; } catch { return []; } });
}

const input = opt("input");
if (!input) fail("usage: position-agent-table.js --input <performance.json> [--journal <file> | --pg] [--ticks <file>] [--days 7] [--json]");
const days = Number(opt("days") ?? 7);
if (!(days > 0)) fail("--days must be a positive number");
let journal = opt("journal") ? rowsOf(opt("journal")) : [];
if (args.includes("--pg")) {
  await import("../../envcrypt.js"); // .env → PGHOST …
  const [{ createAgentDecisionStore }, { closePool }] = await Promise.all([import("../../db/agent-decision-store.js"), import("../../db/pool.js")]);
  try { journal = await createAgentDecisionStore({ backend: "pg" }).since(new Date(0).toISOString()); } catch (e) { fail(`cannot read agent_decisions: ${e.message}`); } finally { await closePool().catch(() => {}); }
}
const grade = gradePositionAgent({ records: rowsOf(input), journal, ticks: opt("ticks") ? rowsOf(opt("ticks")) : [], days });
console.log(args.includes("--json") ? JSON.stringify(grade, null, 2) : formatTable(grade, days));
