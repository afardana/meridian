// scripts/research/gateway-preflight.mjs against a local fake gateway: passes on a sound one, fails on
// one that serves stored answers although asked not to, and never prints the model id, host or key.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REAL = "example-model-sentinel-77";
const KEY = "gw-secret-key";

function fakeGateway({ ignoresNoCache = false } = {}) {
  const store = new Map();
  const seen = [];
  let n = 0;
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => { raw += d; });
    req.on("end", () => {
      const send = (status, body) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
      const b = JSON.parse(raw);
      seen.push({ auth: req.headers.authorization, body: b });
      const host = `http://127.0.0.1:${server.address().port}`;
      if (req.headers.authorization !== `Bearer ${KEY}`) return send(401, { error: { message: `bad key at ${host}`, type: "auth_error" } });
      if (b.model !== REAL) return send(400, { error: { message: `unknown model, did you mean ${REAL}?` } });
      if (b.max_tokens > 1e6) return send(400, { error: { message: "max_tokens too large" } });
      const { cache, ...rest } = b;
      const k = JSON.stringify(rest);
      if (store.has(k) && (ignoresNoCache || !cache?.["no-cache"])) return send(200, store.get(k));
      const goal = b.messages.filter((m) => m.role === "user").map((m) => m.content).join("\n");
      const c = (name, args) => ({ id: `c${n}`, type: "function", function: { name, arguments: JSON.stringify(args) } });
      let finish = "stop";
      let message = { content: `words ${++n}` };
      if (b.max_tokens < 100 && b.tools) { finish = "length"; message = { content: null, tool_calls: [{ id: "x", type: "function", function: { name: "deploy_position", arguments: '{"pool_address":"Syn' } }] }; }
      else if (b.messages.some((m) => m.role === "tool")) message = { content: `It is ${JSON.parse(b.messages.find((m) => m.role === "tool").content).positions[0].age_minutes} minutes old.` };
      else if (/SCREENING CYCLE/.test(goal)) message = /GROWING/.test(goal) ? { content: null, tool_calls: [c("deploy_position", { pool_address: "SyntheticPool2" })] } : { content: "NO DEPLOY: all three are fading." };
      else if (/In one answer call/.test(goal)) message = { content: null, tool_calls: [c("get_wallet_balance", {}), c("get_my_positions", {}), c("get_token_info", { query: "AAA" })] };
      else if (b.tool_choice === "required") message = { content: null, tool_calls: [c("get_my_positions", {})] };
      const body = { id: `r${n}`, choices: [{ finish_reason: finish, message: { role: "assistant", ...message } }],
        usage: { prompt_tokens: Math.round(raw.length / 4), completion_tokens: 20, completion_tokens_details: { reasoning_tokens: b.reasoning_effort === "none" ? 0 : 9 } } };
      if (!cache?.["no-cache"]) store.set(k, body);
      else if (ignoresNoCache) store.set(k, store.get(k) ?? body);
      send(200, body);
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, seen, url: `http://127.0.0.1:${server.address().port}/v1` })));
}

async function run(opts, env = {}) {
  const gw = await fakeGateway(opts);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "preflight-"));
  fs.writeFileSync(path.join(dir, "user-config.json"), JSON.stringify({ gatewayModel: REAL }));
  const before = fs.readdirSync(dir);
  try {
    return await new Promise((resolve) => {
      execFile(process.execPath, [path.join(ROOT, "scripts/research/gateway-preflight.mjs")], { maxBuffer: 1 << 24,
        env: { ...process.env, MERIDIAN_DATA_DIR: dir, PERSIST_BACKEND: "json", DRY_RUN: "true", LLM_FALLBACK_BASE_URL: gw.url, LLM_FALLBACK_API_KEY: KEY, GATEWAY_PREFLIGHT_MODEL: "", ...env } },
      (err, stdout, stderr) => resolve({ code: err?.code ?? 0, json: JSON.parse(stdout), stdout, stderr, seen: gw.seen, untouched: assert.deepEqual(fs.readdirSync(dir), before) === undefined }));
    });
  } finally {
    gw.server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
const noLeak = (r) => assert.doesNotMatch(r.stdout + r.stderr, new RegExp(`${REAL}|127\\.0\\.0\\.1|${KEY}`));

test("a sound gateway passes; the summary is JSON without the id, host or key", async () => {
  const r = await run();
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.model, "gateway/default");
  assert.deepEqual(r.json.failed, []);
  assert.equal(r.json.totals.requests, r.seen.length);
  assert.ok(r.seen.length <= 40, `${r.seen.length} requests`);
  assert.equal(r.seen.filter((s) => s.auth !== `Bearer ${KEY}`).length, 1, "the wrong key is tried once");
  for (const id of ["a", "a2", "b1", "b2", "c1", "c2", "d", "e", "f12", "f40", "g1", "g2", "h_none", "i", "j1", "j3", "k", "l"]) assert.ok(r.json.checks.some((c) => c.id === id && c.ok), id);
  assert.equal(r.json.checks.find((c) => c.id === "f12").dropped, true);
  assert.ok(r.json.checks.find((c) => c.id === "i").prompt_tokens > 25_000);
  assert.ok(r.untouched);
  noLeak(r);
});

test("stored answers despite the no-cache field fail the run", async () => {
  const r = await run({ ignoresNoCache: true });
  assert.equal(r.code, 1);
  assert.deepEqual(r.json.failed, ["g2"]);
  noLeak(r);
});

test("not configured: exit 2, no request", async () => {
  const r = await run({}, { LLM_FALLBACK_API_KEY: "" });
  assert.equal(r.code, 2);
  assert.equal(r.json.configured, false);
  assert.equal(r.seen.length, 0);
});
