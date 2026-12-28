// Position agent, the parts around it on the real modules: POST / GET /command/agent, the executor's and
// closePosition's HOLD guards, and prompts that never carry its settings.
process.env.OPENAI_API_KEY = "mock-key";
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";
const TOKEN = "test-command-token-agent-0123456789abcdef";
process.env.MERIDIAN_COMMAND_TOKEN = TOKEN;
for (const k of ["LLM_FALLBACK_BASE_URL", "LLM_FALLBACK_API_KEY"]) delete process.env[k];
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";

const I = await import("../index.js");
const S = await import("../state.js");
const { config } = await import("../config.js");
const { dataPath } = await import("../repo-root.js");
const { holdOverrideActive, AGENT_STAMP_TTL_MS } = await import("../hold-override.js");
const { AGENT_KEYS } = await import("../position-agent-gate.js");
const { buildSystemPrompt } = await import("../prompt.js");

let srv;
test.before(async () => { srv = http.createServer(I.handleCommandRequest); await new Promise((r) => srv.listen(0, "127.0.0.1", r)); });
test.after(() => srv.close());
const call = (method, body, token = TOKEN) => new Promise((resolve, reject) => {
  const req = http.request({ host: "127.0.0.1", port: srv.address().port, method, path: "/command/agent", headers: { "Content-Type": "application/json", ...(token ? { "x-meridian-token": token } : {}) } }, (res) => {
    let d = ""; res.on("data", (c) => { d += c; }); res.on("end", () => { let json = null; try { json = JSON.parse(d); } catch { /* not JSON */ } resolve({ status: res.statusCode, json }); });
  });
  req.on("error", reject);
  req.end(body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body));
});
const stored = () => JSON.parse(fs.readFileSync(dataPath("user-config.json"), "utf8")).positionAgentMode;

test("/command/agent: token, exact body, status; on needs the gateway model, off always works", async () => {
  for (const m of ["GET", "POST"]) for (const t of [null, "wrong"]) assert.equal((await call(m, m === "POST" ? { mode: "off" } : undefined, t)).status, 401);
  assert.equal((await call("POST", "{no json")).status, 400);
  for (const b of [{}, { mode: "enforce" }, { mode: "ON" }, { mode: "off", reset_tripwire: true }, { mode: "off", positionAgentStopDeferMaxMin: 99 }, { reset_tripwire: "yes" }, []]) assert.equal((await call("POST", b)).status, 400, JSON.stringify(b));
  const s = await call("GET");
  assert.deepEqual([s.status, s.json.mode, s.json.core, s.json.urgent_available, s.json.limits.stop.maxMin, s.json.deferrals.length], [200, "off", true, false, 10, 0]);
  const on = await call("POST", { mode: "on" });
  assert.equal(on.status, 409);
  assert.match(on.json.error, /gateway model/);
  assert.equal(config.management.positionAgentMode ?? "off", "off");
  assert.equal((await call("POST", { mode: "shadow" })).json.mode, "shadow");
  assert.equal(stored(), "shadow");
  assert.equal((await call("POST", { mode: "off" })).json.mode, "off");
  assert.equal(stored(), "off");
  S.saveAgentBook({ closes: [], tripwire: { worse: 5, scored: 5, seen: [], tripped_at: new Date().toISOString() } });
  assert.ok((await call("GET")).json.tripped_at);
  assert.equal((await call("POST", { reset_tripwire: true })).json.tripped_at, null);
});

test("HOLD guards of the executor and closePosition: only the runner's fresh stamp opens them, never under hands-off", async () => {
  const { executeTool } = await import("../tools/executor.js");
  const addr = "HeLdAgent1111111111111111111111111111111111";
  S.trackPosition({ position: addr, pool: "Poo1Agent1111111111111111111111111111111111", pool_name: "HELD-SOL", strategy: "spot", bin_range: { min: -69, max: 0 }, amount_sol: 1, active_bin: 0, bin_step: 100, initial_value_usd: 150, base_mint: "M1nt" });
  S.setPositionHold(addr, true, "operator");
  config.management.positionAgentMode = "on";
  const row = () => S.peekTrackedPosition(addr);
  const close = (hold_override) => executeTool("close_position", { position_address: addr, reason: "Position agent: closed at +1.00%", ...(hold_override ? { hold_override } : {}) });
  const stamp = (over = {}) => S.updateAgentFields(addr, (r) => ({ agent_stamp: { decision_id: "d", action: "close", seq: r.agent_seq, at: new Date().toISOString(), ...over } }));
  S.ensureAgentSeq(addr);
  assert.equal((await close("position_agent")).blocked, true, "the name alone opens nothing");
  stamp({ at: new Date(Date.now() - AGENT_STAMP_TTL_MS - 1000).toISOString() });
  assert.equal((await close("position_agent")).blocked, true, "a minute old");
  stamp({ seq: 99 });
  assert.equal((await close("position_agent")).blocked, true, "made on another state of the position");
  stamp();
  assert.equal((await close()).blocked, true, "a stamp without the name");
  assert.equal((await close("take_profit")).blocked, true, "another rule's name");
  // Our own operation starting (closePosition) moves the counter: the stamp moves along and its inner guard still opens.
  S.noteAgentOperation(addr);
  assert.equal(row().agent_stamp.seq, row().agent_seq);
  assert.equal(holdOverrideActive(row(), config.management, "position_agent"), true);
  const passed = await close("position_agent");
  assert.notEqual(passed?.blocked, true, JSON.stringify(passed));
  assert.equal(row().hold_mode, true);
  if (!row().closed) {
    stamp();
    config.management.positionAgentOnHold = false;
    assert.equal(holdOverrideActive(row(), config.management, "position_agent"), false);
    delete config.management.positionAgentOnHold;
    config.management.positionAgentMode = "shadow";
    assert.equal(holdOverrideActive(row(), config.management, "position_agent"), false);
    config.management.positionAgentMode = "on";
    S.setPositionHandsOff(addr, new Date(Date.now() + 3_600_000).toISOString());
    stamp();
    assert.equal((await close("position_agent")).blocked, true, "hands-off");
  }
  config.management.positionAgentMode = "off";
});

test("role prompts are the same with every agent key set and with none", () => {
  const prompts = () => ["SCREENER", "MANAGER", "GENERAL"].map((r) => buildSystemPrompt(r, { sol: 1 }, { positions: [] }).replace(/\d{4}-\d\d-\d\dT[\d:.]+Z?/g, "T"));
  for (const k of AGENT_KEYS) delete config.management[k];
  const before = prompts();
  for (const k of AGENT_KEYS) config.management[k] = k === "positionAgentMode" ? "on" : 7;
  const after = prompts();
  for (const k of AGENT_KEYS) delete config.management[k];
  assert.deepEqual(after, before);
  assert.ok(before.every((p) => p.length > 500 && !/positionAgent/.test(p)));
});
