// Position agent: source guards and the operator-only surface (plan 20).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { AGENT_KEYS, positionAgentConfig } from "../position-agent-gate.js";

const read = (f) => fs.readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
const imports = (f) => [...read(f).matchAll(/^(?:import|export)[^;]*?from "([^"]+)"/gm)].map((m) => m[1]);
const WALLET = /executor\.js|dlmm\.js|wallet\.js|state\.js|index\.js/;

test("the agent's modules reach no tool, wallet or state module; the gate imports nothing", () => {
  assert.deepEqual(imports("position-agent-gate.js"), []);
  for (const f of ["position-agent.js", "position-agent-context.js", "position-agent-schema.js", "position-agent-ports.js", "position-agent-hooks.js", "close-runner.js", "position-agent-text.js", "position-op-guard.js", "position-step.js", "untrusted-text.js"]) {
    assert.deepEqual(imports(f).filter((i) => WALLET.test(i)), [], f);
  }
});

test("only the runner and state.js name the HOLD stamp; no agent key is in update_config or a role prompt", async () => {
  const writers = fs.readdirSync(new URL("..", import.meta.url)).filter((f) => f.endsWith(".js") && /agent_stamp/.test(read(f)));
  assert.deepEqual(writers.sort(), ["close-runner.js", "hold-override.js", "position-agent-gate.js", "state.js"]);
  assert.doesNotMatch(read("tools/executor.js"), /positionAgent/);
  assert.doesNotMatch(read("tools/definitions.js"), /positionAgent|position_agent/);
  assert.match(read("prompt.js"), /for \(const k of AGENT_KEYS\) delete rest\[k\]/);
  const { executeTool } = await import("../tools/executor.js");
  for (const k of AGENT_KEYS) {
    const r = await executeTool("update_config", { changes: { [k]: "on" }, reason: "test" });
    assert.notEqual(r.success, true, k);
  }
});

test("scheduler and shutdown: the runtime is dropped, runner and core stop, the journal shares the existing 3 s", () => {
  const idx = read("index.js");
  assert.match(idx, /\["position agent", \(\) => \{ _agentRuntime = null; _closeRunner\.stop\(\); _agentHooks\.core\(\)\?\.stop\?\.\(\); \}\]/);
  assert.match(idx, /\["capture stores", \(\) => Promise\.all\(\[[^\]]*_agentHooks\.core\(\)\?\.flush\?\.\(\)\]\), 3000\]/);
  for (const f of ["position-agent.js", "close-runner.js"]) assert.match(read(f), /unref\?\.\(\)/, f);
});

test("settings: garbage reads as off and as the defaults; numbers are clamped and named", () => {
  for (const v of [undefined, null, "", "ON", "enforce", true, 1, {}]) assert.equal(positionAgentConfig({ positionAgentMode: v }).mode, "off");
  const problems = [];
  const c = positionAgentConfig({ positionAgentMode: "on", positionAgentStopDeferMaxLossPp: 99, positionAgentSoftDeferMaxMin: "x", positionAgentMaxClosesPerHour: -3 }, problems);
  assert.deepEqual([c.stop.maxLossPp, c.soft.maxMin, c.closesPerHour, problems.length], [10, 30, 0, 3]);
});
