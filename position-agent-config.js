/**
 * Operator-only switch of the position agent, `management.positionAgentMode` (plan 20, F.3). Reached only from
 * Telegram `/agent on|off|shadow` and POST /command/agent — never from update_config, so no model can use it.
 *
 * As the flow guard's kill switch (flow-guard-config.js), except that "off" does not even wait for the file:
 * it takes effect in memory first, and when the file can not be written a latch keeps a reload of the stale
 * file from switching the agent on again. "on" and "shadow" are applied only after the file was written.
 */
import fs from "fs";
import { config } from "./config.js";
import { log } from "./logger.js";
import { dataPath } from "./repo-root.js";
import { AGENT_MODES, setAgentOffLatch } from "./position-agent-gate.js";

export function applyPositionAgentMode(mode, { userConfigPath = dataPath("user-config.json") } = {}) {
  if (!AGENT_MODES.includes(mode)) return { applied: false, persisted: false, error: `mode must be one of ${AGENT_MODES.join(", ")}` };
  if (mode === "off") { config.management.positionAgentMode = "off"; setAgentOffLatch(true); }
  try {
    const uc = fs.existsSync(userConfigPath) ? JSON.parse(fs.readFileSync(userConfigPath, "utf8")) : {};
    uc.positionAgentMode = mode;
    const tmp = `${userConfigPath}.agent.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(uc, null, 2));
    fs.renameSync(tmp, userConfigPath);
  } catch (e) {
    log("position_agent_warn", `[AGENT] mode ${mode}: user-config.json could not be written (${e.message}) — ${mode === "off" ? "off in memory, kept off against reloads" : "not applied"}`);
    return { applied: mode === "off", persisted: false, error: e.message };
  }
  config.management.positionAgentMode = mode;
  setAgentOffLatch(false);
  log("position_agent", `[AGENT] operator set positionAgentMode = ${mode}`);
  return { applied: true, persisted: true };
}

/** Body of POST /command/agent: exactly { mode } or { reset_tripwire: true }. */
export function parseAgentBody(body) {
  const keys = body && typeof body === "object" && !Array.isArray(body) ? Object.keys(body) : [];
  if (keys.length !== 1) return { ok: false, error: "Body must be exactly { mode } or { reset_tripwire: true }" };
  if (keys[0] === "mode" && AGENT_MODES.includes(body.mode)) return { ok: true, mode: body.mode };
  if (keys[0] === "reset_tripwire" && body.reset_tripwire === true) return { ok: true, resetTripwire: true };
  return { ok: false, error: `mode must be one of ${AGENT_MODES.join(", ")}` };
}
