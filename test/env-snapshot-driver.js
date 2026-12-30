// Child of test/env-snapshot.test.js: every prompt text of the tree named in argv[2], for fixed inputs, mode off.
import { pathToFileURL } from "node:url";
Object.assign(process.env, { OPENAI_API_KEY: "x", DRY_RUN: "true", PERSIST_BACKEND: "json" });
globalThis.fetch = async () => { throw new Error("no network"); };
const RealDate = Date, AT = RealDate.parse("2026-12-28T21:35:00Z");
globalThis.Date = class extends RealDate { constructor(...a) { super(...(a.length ? a : [AT])); } static now() { return AT; } };
const load = (f) => import(pathToFileURL(`${process.argv[2].replace(/\/$/, "")}/${f}`).href);
const { config } = await load("config.js"), P = await load("prompt.js"), G = await load("screener-goal.js"), SD = await load("straddle-decision.js");
const { CONTEXT_FIXTURE: F } = await import("./env-snapshot-fixture.js");
const out = [];
for (const solMode of [true, false]) for (const degen of ["off", "enforce"]) for (const runup of ["off", "enforce"]) {
  Object.assign(config.management, { solMode }); Object.assign(config.screening, F.screening, { degenLaneMode: degen, runupEntryMode: runup }); Object.assign(config.strategy, F.strategy);
  for (const role of ["SCREENER", "MANAGER", "GENERAL"]) out.push(P.buildSystemPrompt(role, { sol: 1 }, { positions: [{ position: "P", pnl_usd: 1 }] }, { open_positions: 1 }, runup === "off" ? null : "- lesson", null, "1. x"));
  const passing = [F.candidate("A-SOL", "Pa"), { ...F.candidate("B-SOL", "Pb"), ti: null, mem: "memory text" }];
  const evidence = G.cycleEvidence(passing, {});
  for (const checks of [new Map(), new Map([["Pa", F.check]])]) out.push(G.screeningGoal({ strategyBlock: "S", positionsLine: "0/3", sol: 2, deployAmount: 1, evidence, hasDegen: degen === "enforce", blocks: G.candidateBlocks(passing, { evidence, checks, activeBins: [1, null], now: AT }) }));
}
out.push(SD.STRADDLE_SYSTEM_PROMPT, JSON.stringify(SD.buildStraddleContext({ p: { pair: "A-SOL", lower_bin: 1, upper_bin: 9, active_bin: 20 }, tracked: { amount_sol: 1 }, m: { proceeds_sol: 1 }, now: AT })));
process.stdout.write(`@@${JSON.stringify(out)}@@`, () => process.exit(0)); // exit only once a piped write is out, or it is cut at 64 KB
