process.env.OPENAI_API_KEY = "mock-key"; // agent.js builds its client at import (as the other index.js tests do)
// GET /command/settings (read-only Settings table for the dashboard) and the constant-time
// command-token check used by every /command/* handler (2026-11-30, dashboard API-key /
// Settings work, step 2). Real HTTP against the command server's own request handler on an
// ephemeral 127.0.0.1 port; no POST here ever carries the right token, so no handler acts.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import http from "node:http";

process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";
const TOKEN = "test-command-token-0123456789abcdef0123456789abcdef";
process.env.MERIDIAN_COMMAND_TOKEN = TOKEN;

const { commandTokenMatches } = await import("../command-auth.js");
const SC = await import("../settings-command.js");
const { SETTINGS_HELP, SETTINGS_PAGES } = await import("../settings-help.js");
const menu = await import("../settings-menu.js");
const { config } = await import("../config.js");
const I = await import("../index.js");

const read = (p) => fs.readFileSync(new URL(p, import.meta.url), "utf8");

function serve() {
  return new Promise((resolve) => {
    const srv = http.createServer(I.handleCommandRequest);
    srv.listen(0, "127.0.0.1", () => resolve(srv));
  });
}

function request(srv, method, path, headers = {}, body = null) {
  const { port } = srv.address();
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path, headers }, (res) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (c) => { data += c; });
      res.on("end", () => {
        let json = null;
        try { json = JSON.parse(data); } catch { /* not JSON */ }
        resolve({ status: res.statusCode, json, text: data });
      });
    });
    req.on("error", reject);
    if (body != null) req.write(body);
    req.end();
  });
}

// ── commandTokenMatches ────────────────────────────────────────────────────────────────
test("commandTokenMatches: accepts exactly the configured token, fails closed otherwise", () => {
  assert.equal(commandTokenMatches(TOKEN, TOKEN), true);
  assert.equal(commandTokenMatches(TOKEN.slice(0, -1) + "x", TOKEN), false, "same length, last char differs");
  assert.equal(commandTokenMatches(TOKEN + "x", TOKEN), false, "longer");
  assert.equal(commandTokenMatches(TOKEN.slice(1), TOKEN), false, "shorter");
  assert.equal(commandTokenMatches("", TOKEN), false);
  assert.equal(commandTokenMatches(undefined, TOKEN), false);
  assert.equal(commandTokenMatches(null, TOKEN), false);
  assert.equal(commandTokenMatches([TOKEN], TOKEN), false, "an array header never matches");
  assert.equal(commandTokenMatches(TOKEN, ""), false, "no configured token: nothing matches");
  assert.equal(commandTokenMatches("", ""), false);
  assert.equal(commandTokenMatches(undefined, undefined), false);
  assert.equal(commandTokenMatches(` ${TOKEN}`, TOKEN), false, "no trimming");
});

test("command-auth.js compares in constant time (sha256 + timingSafeEqual), no early string compare", () => {
  const src = read("../command-auth.js").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, ""); // code only
  assert.match(src, /timingSafeEqual\(digest\(sent\), digest\(expected\)\)/);
  assert.doesNotMatch(src, /sent\s*[!=]==?\s*expected|expected\s*[!=]==?\s*sent/);
});

// ── every handler uses it ──────────────────────────────────────────────────────────────
test("index.js: no command handler compares the token with !== / ===; each checks the empty token first", () => {
  const idx = read("../index.js");
  assert.doesNotMatch(idx, /x-meridian-token"\]\s*[!=]==/);
  assert.doesNotMatch(idx, /[!=]==\s*COMMAND_TOKEN/);
  const handlers = [...idx.matchAll(/async function (handleCommand\w+)\(req, res\) \{/g)].map((m) => m[1]);
  const tokenHandlers = handlers.filter((h) => h !== "handleCommandRequest");
  assert.deepEqual(tokenHandlers.sort(), [
    "handleCommandClose", "handleCommandCloseLimitOrder", "handleCommandReleaseGrace",
    "handleCommandSetFlowGuard", "handleCommandSetHandsOff", "handleCommandSetHold",
    "handleCommandSetThinLimitExempt", "handleCommandSettings",
  ]);
  for (const h of tokenHandlers) {
    const start = idx.indexOf(`async function ${h}(req, res) {`);
    const body = idx.slice(start, start + 700);
    const empty = body.indexOf("if (!COMMAND_TOKEN) {");
    const check = body.indexOf('if (!commandTokenMatches(req.headers["x-meridian-token"], COMMAND_TOKEN)) {');
    assert.ok(empty > 0 && check > empty, `${h}: 503 on an empty token, then the constant-time check`);
    assert.match(body.slice(check, check + 160), /commandJson\(res, 401, \{ success: false, error: "Unauthorized" \}\)/, `${h}: 401`);
  }
  assert.equal((idx.match(/commandTokenMatches\(req\.headers\["x-meridian-token"\], COMMAND_TOKEN\)/g) || []).length, 8);
  assert.match(idx, /_commandServer = http\.createServer\(handleCommandRequest\);/);
});

test("HTTP: every token endpoint answers 401 to a missing, wrong or wrong-length token (no handler acts)", async () => {
  const srv = await serve();
  try {
    const endpoints = [
      ["GET", "/command/settings"],
      ["POST", "/command/close"], ["POST", "/command/set-hold"], ["POST", "/command/release-grace"],
      ["POST", "/command/set-hands-off"], ["POST", "/command/set-flow-guard"],
      ["POST", "/command/set-thin-limit-exempt"], ["POST", "/command/close-limit-order"],
    ];
    const wrong = [undefined, "", "x", TOKEN.slice(0, -1) + (TOKEN.endsWith("f") ? "e" : "f"), TOKEN + "0", TOKEN.toUpperCase()];
    for (const [method, path] of endpoints) {
      for (const t of wrong) {
        const headers = { "Content-Type": "application/json" };
        if (t !== undefined) headers["x-meridian-token"] = t;
        const body = method === "POST" ? JSON.stringify({ position: "11111111111111111111111111111111", hold: true }) : null;
        const r = await request(srv, method, path, headers, body);
        assert.equal(r.status, 401, `${method} ${path} with ${t === undefined ? "no" : JSON.stringify(t.slice(0, 6))} token`);
        assert.deepEqual(r.json, { success: false, error: "Unauthorized" });
      }
    }
  } finally {
    srv.close();
  }
});

// ── GET /command/settings ──────────────────────────────────────────────────────────────
test("HTTP: GET /command/settings serves the menu table with explanations and current values", async () => {
  const srv = await serve();
  try {
    const r = await request(srv, "GET", "/command/settings", { "x-meridian-token": TOKEN });
    assert.equal(r.status, 200);
    const doc = r.json;
    assert.equal(doc.success, true);
    assert.deepEqual(doc.pages, { ...SETTINGS_PAGES });
    assert.equal(doc.draining, false);
    assert.ok(doc.config_version === null || /^[0-9a-f]{16}$/.test(doc.config_version));
    // Exactly the menu's keys, in the menu's order, and every help-table entry.
    const keys = doc.items.map((i) => i.key);
    assert.deepEqual(keys, menu.allMenuKeys(config));
    assert.deepEqual([...keys].sort(), Object.keys(SETTINGS_HELP).sort());
    assert.equal(keys.length, 43);
    for (const it of doc.items) {
      const h = SETTINGS_HELP[it.key];
      assert.equal(it.label, h.label);
      assert.equal(it.page, h.page);
      assert.equal(it.kind, h.kind);
      assert.equal(it.help, h.help);
      assert.equal(it.accepts, h.accepts);
      assert.deepEqual(it.choices, h.choices ? [...h.choices] : null);
      assert.equal(it.nullable, h.nullable === true);
      const v = menu.settingValue(it.key, config);
      assert.deepEqual(it.value, v === undefined ? null : v, `${it.key}: effective value`);
      assert.ok(it.hidden !== true, `${it.key}: served (no hidden value today)`);
      assert.ok(["number", "boolean", "string"].includes(typeof it.value) || it.value === null);
    }
    assert.ok(keys.includes("maxPositionsExcludeHold"), "the narrow exclusions keep this Risk item");
    assert.ok(!r.text.includes(TOKEN), "the token is never echoed");
    // Query strings are ignored (the router matches the path only), so ?x does not change auth.
    const q = await request(srv, "GET", "/command/settings?token=" + TOKEN);
    assert.equal(q.status, 401);
  } finally {
    srv.close();
  }
});

test("HTTP: there is no settings write endpoint; /command/health keeps its shape", async () => {
  const srv = await serve();
  try {
    for (const m of ["POST", "PUT", "PATCH", "DELETE"]) {
      const r = await request(srv, m, "/command/settings", { "x-meridian-token": TOKEN, "Content-Type": "application/json" }, m === "DELETE" ? null : JSON.stringify({ key: "maxPositions", value: 0 }));
      assert.equal(r.status, 404, `${m} /command/settings`);
    }
    const h = await request(srv, "GET", "/command/health");
    assert.equal(h.status, 200);
    assert.deepEqual(Object.keys(h.json).sort(), ["auth_configured", "busy", "dry_run", "in_flight", "ok", "tx_in_flight"]);
    assert.equal(h.json.auth_configured, true);
  } finally {
    srv.close();
  }
});

// ── settings-command.js ────────────────────────────────────────────────────────────────
test("exclusions: skimmer, flow guard, hands-off and HOLD keys are never served; the table has none", () => {
  for (const k of ["autoSkim", "autoSkimEnabled", "skimDestination", "skim_destination", "flowGuardMode", "flowGuardShadowMode",
    "flowGuardSellBuy5m", "handsOff", "hands_off_until", "handsOffHours", "hold", "hold_mode", "holdMode", "HOLD"]) {
    assert.equal(SC.isExcludedSettingKey(k), true, k);
  }
  for (const k of ["maxPositionsExcludeHold", "holdThinPoolLimitPct", "stopLossPct", "tvlFloorExitMode", "solMode"]) {
    assert.equal(SC.isExcludedSettingKey(k), false, k);
  }
  assert.deepEqual(Object.keys(SETTINGS_HELP).filter(SC.isExcludedSettingKey), [], "no operator-only key in the table");
});

test("buildSettingsDoc: values are numbers / booleans / null / short labels, anything else hidden", () => {
  assert.equal(SC.servableSettingValue(1.5), 1.5);
  assert.equal(SC.servableSettingValue(true), true);
  assert.equal(SC.servableSettingValue(null), null);
  assert.equal(SC.servableSettingValue(undefined), null);
  assert.equal(SC.servableSettingValue("bid_ask"), "bid_ask");
  assert.equal(SC.servableSettingValue(NaN), undefined);
  assert.equal(SC.servableSettingValue("https://rpc.example/?api-key=abc"), undefined);
  assert.equal(SC.servableSettingValue("x".repeat(41)), undefined);
  assert.equal(SC.servableSettingValue({ a: 1 }), undefined);
  assert.equal(SC.servableSettingValue([1, 2]), undefined);

  const cfg = structuredClone(config);
  cfg.strategy.strategy = "https://evil.example/key=abc";
  const doc = SC.buildSettingsDoc(cfg, { configText: "{}", draining: true });
  const s = doc.items.find((i) => i.key === "strategy");
  assert.equal(s.value, null);
  assert.equal(s.hidden, true);
  assert.equal(doc.draining, true);
  assert.equal(doc.config_version, SC.configVersion("{}"));
  assert.match(doc.config_version, /^[0-9a-f]{16}$/);
  assert.equal(SC.configVersion(null), null);
  assert.ok(!JSON.stringify(doc).includes("evil.example"));
});

test("settings-command.js writes nothing and calls no tool", () => {
  const src = read("../settings-command.js");
  assert.doesNotMatch(src, /writeFile|appendFile|executeTool|update_config\(|fetch\(|rename/);
});
