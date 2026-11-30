// GET /command/settings with NO command token configured: 503, nothing served (fail closed),
// like every other token endpoint. Separate file: COMMAND_TOKEN is read when index.js loads.
process.env.OPENAI_API_KEY = "mock-key"; // agent.js builds its client at import
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";
delete process.env.MERIDIAN_COMMAND_TOKEN;

const I = await import("../index.js");

test("HTTP: no configured token → 503 on /command/settings and the POST endpoints, health still answers", async () => {
  const srv = http.createServer(I.handleCommandRequest);
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const { port } = srv.address();
  const call = (method, path, headers = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path, headers }, (res) => {
      let d = ""; res.setEncoding("utf8"); res.on("data", (c) => { d += c; });
      res.on("end", () => resolve({ status: res.statusCode, json: JSON.parse(d) }));
    });
    req.on("error", reject);
    req.end(method === "POST" ? "{}" : undefined);
  });
  try {
    for (const [m, p] of [["GET", "/command/settings"], ["POST", "/command/close"], ["POST", "/command/set-hold"]]) {
      for (const h of [{}, { "x-meridian-token": "" }, { "x-meridian-token": "anything" }]) {
        const r = await call(m, p, h);
        assert.equal(r.status, 503, `${m} ${p}`);
        assert.deepEqual(r.json, { success: false, error: "Command authentication is not configured" });
      }
    }
    const h = await call("GET", "/command/health");
    assert.equal(h.status, 200);
    assert.equal(h.json.auth_configured, false);
  } finally {
    srv.close();
  }
});
