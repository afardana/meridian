process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";

import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import path from "node:path";

// 2026-11-26: index.js used `saveBaselineState` (skimmer resolvePending wiring) without importing
// it, so the cron's "resolve pending skims" step threw ReferenceError every tick. index.js boots
// the bot and cannot be imported in a test, so this is a static check: TypeScript's checker
// (scope-aware, no type resolution: noResolve) reports every free identifier that is neither
// declared, imported nor a standard built-in (diagnostics 2304 / 2552 "Cannot find name").
// typescript is a declared devDependency. If it cannot be resolved the test FAILS (it used to
// skip silently); MERIDIAN_SKIP_TS_CHECK=1 skips ONLY when typescript cannot be resolved (an
// install without dev dependencies). When typescript resolves the checks always run, whatever
// the variable says.

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
// 2026-12-01: the money-path modules were added after tools/dlmm.js turned out to carry the
// same failure shape on two failure paths (rebalancePosition's catch read three variables
// declared inside its try; deployPosition's sizing fallback called a getWalletBalances it never
// imported). All of them are clean now; a new undefined name in any of them fails here.
const FILES = [
  "index.js", "position-step.js", "position-agent.js", "position-agent-gate.js", "position-agent-hooks.js", "close-runner.js", "position-agent-config.js", "position-agent-text.js", "tools/transfer.js", "skim-flow.js", "skim-policy.js", "skim-destination.js", "fresh-lane.js", "fresh-lane-paper.js", "db/lane-paper-store.js", "scripts/experiments/fresh_lane_sim.js",
  "tools/dlmm.js", "tools/executor.js", "tools/wallet.js", "tools/pnl.js", "state.js", "lessons.js",
];

// Node globals that the ES lib alone does not declare.
const NODE_GLOBALS = new Set([
  "process", "console", "Buffer", "setTimeout", "setInterval", "clearTimeout", "clearInterval",
  "setImmediate", "clearImmediate", "fetch", "URL", "URLSearchParams", "AbortController",
  "AbortSignal", "globalThis", "structuredClone", "performance", "TextEncoder", "TextDecoder",
  "queueMicrotask", "__dirname", "__filename", "require", "module", "exports",
]);

let ts = null;
const SKIP_TS = process.env.MERIDIAN_SKIP_TS_CHECK === "1";
const TS_MODULE = "typescript";
try { ts = createRequire(import.meta.url)(TS_MODULE); } catch { /* reported below */ }
const tsOpt = ts ? {} : { skip: SKIP_TS ? "typescript not installed (MERIDIAN_SKIP_TS_CHECK=1)" : "typescript not installed" };
if (!ts && !SKIP_TS) {
  test("typescript is installed", () => {
    assert.fail("typescript is a devDependency — run npm install (or set MERIDIAN_SKIP_TS_CHECK=1 to skip this check)");
  });
}

function undefinedIdentifiers(files) {
  const prog = ts.createProgram(files.map((f) => path.join(ROOT, f)), {
    allowJs: true, checkJs: true, noEmit: true, noResolve: true, skipLibCheck: true, types: [],
    lib: ["lib.es2023.d.ts"], target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.ESNext,
  });
  const out = [];
  for (const f of files) {
    const sf = prog.getSourceFile(path.join(ROOT, f));
    for (const d of prog.getSemanticDiagnostics(sf)) {
      if (d.code !== 2304 && d.code !== 2552) continue;
      const msg = ts.flattenDiagnosticMessageText(d.messageText, "\n");
      const name = /Cannot find name '([^']+)'/.exec(msg)?.[1];
      if (!name || NODE_GLOBALS.has(name)) continue;
      out.push(`${f}:${sf.getLineAndCharacterOfPosition(d.start).line + 1} ${name}`);
    }
  }
  return out;
}

test("index.js, the skimmer modules and the money-path modules reference no undefined identifier", tsOpt, () => {
  assert.deepEqual(undefinedIdentifiers(FILES), []);
});

test("the checker flags an undeclared identifier (the 2026-11-26 failure shape)", tsOpt, async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "no-undef-"));
  fs.writeFileSync(path.join(dir, "x.js"), 'import { a } from "./y.js";\nexport const f = () => ({ a, b: saveBaselineState });\n');
  const prog = ts.createProgram([path.join(dir, "x.js")], { allowJs: true, checkJs: true, noEmit: true, noResolve: true, skipLibCheck: true, types: [], lib: ["lib.es2023.d.ts"], module: ts.ModuleKind.ESNext });
  const names = prog.getSemanticDiagnostics(prog.getSourceFile(path.join(dir, "x.js"))).filter((d) => d.code === 2304).map((d) => /'([^']+)'/.exec(ts.flattenDiagnosticMessageText(d.messageText, "\n"))[1]);
  assert.deepEqual(names, ["saveBaselineState"]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("the checker flags a try-block `let` read in its catch (the 2026-12-01 rebalancePosition shape)", tsOpt, async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "no-undef-"));
  fs.writeFileSync(path.join(dir, "x.js"), "export async function f(g) {\n  try {\n    let closedAtStep1 = false;\n    await g();\n    closedAtStep1 = true;\n  } catch (error) {\n    return { closed_leg: closedAtStep1, error: error.message };\n  }\n}\n");
  const prog = ts.createProgram([path.join(dir, "x.js")], { allowJs: true, checkJs: true, noEmit: true, noResolve: true, skipLibCheck: true, types: [], lib: ["lib.es2023.d.ts"], module: ts.ModuleKind.ESNext });
  const names = prog.getSemanticDiagnostics(prog.getSourceFile(path.join(dir, "x.js"))).filter((d) => d.code === 2304 || d.code === 2552).map((d) => /'([^']+)'/.exec(ts.flattenDiagnosticMessageText(d.messageText, "\n"))[1]);
  assert.deepEqual(names, ["closedAtStep1"]);
  fs.rmSync(dir, { recursive: true, force: true });
});
