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
  assert.equal(commandTokenMatches("\uD800", "\uDBFF"), false, "ill-formed strings never match");
  assert.equal(commandTokenMatches("\uD800", "\uD800"), false);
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
    "handleCommandAgent", "handleCommandClose", "handleCommandCloseLimitOrder", "handleCommandReleaseGrace",
    "handleCommandSetFlowGuard", "handleCommandSetHandsOff", "handleCommandSetHold",
    "handleCommandSetThinLimitExempt", "handleCommandSettings", "handleCommandSettingsChange",
  ]);
  for (const h of tokenHandlers) {
    const start = idx.indexOf(`async function ${h}(req, res) {`);
    const body = idx.slice(start, start + 700);
    const empty = body.indexOf("if (!COMMAND_TOKEN) {");
    const check = body.indexOf('if (!commandTokenMatches(req.headers["x-meridian-token"], COMMAND_TOKEN)) {');
    assert.ok(empty > 0 && check > empty, `${h}: 503 on an empty token, then the constant-time check`);
    assert.match(body.slice(check, check + 160), /commandJson\(res, 401, \{ success: false, error: "Unauthorized" \}\)/, `${h}: 401`);
  }
  assert.equal((idx.match(/commandTokenMatches\(req\.headers\["x-meridian-token"\], COMMAND_TOKEN\)/g) || []).length, 10);
  assert.match(idx, /_commandServer = http\.createServer\(handleCommandRequest\);/);
});

test("HTTP: every token endpoint answers 401 to a missing, wrong or wrong-length token (no handler acts)", async () => {
  const srv = await serve();
  try {
    const endpoints = [
      ["GET", "/command/settings"], ["POST", "/command/settings"],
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
    assert.equal(keys.length, 60); // 43 + the three LLM-page models (2026-12-09) + the four degen-lane keys + harvestStraddleDecisionMode (2026-12-27) + sameTokenPoolPreference, degenMaxBotHoldersPct, the five run-up entry keys (2026-12-28), runupEntryRangeMode, topPerformersWindows (2026-12-29)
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
      assert.ok(it.value_hidden !== true && it.stored_hidden !== true, `${it.key}: served (config.js defaults)`);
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

test("HTTP: /command/settings takes GET and POST only (POST: test/command-settings-change.test.js); /command/health keeps its shape", async () => {
  const srv = await serve();
  try {
    for (const m of ["PUT", "PATCH", "DELETE"]) {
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

  // Per kind: a value must have the item's own shape, else it is hidden.
  const num = { kind: "number" }, tog = { kind: "toggle" }, cho = { kind: "choice", choices: ["off", "shadow", "enforce"] };
  assert.equal(SC.valueForKind(num, 2.5), 2.5);
  assert.equal(SC.valueForKind(num, null), null);
  assert.equal(SC.valueForKind(num, undefined), null);
  assert.equal(SC.valueForKind(num, "bid_ask"), undefined, "a label for a number item");
  assert.equal(SC.valueForKind(num, "3"), 3, "a plain decimal string is served as the number");
  assert.equal(SC.valueForKind(num, "-12.5"), -12.5);
  assert.equal(SC.valueForKind(num, "1e3"), undefined, "not the menu's number syntax");
  assert.equal(SC.valueForKind(num, "0x10"), undefined);
  assert.equal(SC.valueForKind(num, true), undefined);
  assert.equal(SC.valueForKind(tog, false), false);
  assert.equal(SC.valueForKind(tog, 1), undefined);
  assert.equal(SC.valueForKind(cho, "shadow"), "shadow");
  assert.equal(SC.valueForKind(cho, "enforced"), undefined, "not one of the choices");
  assert.equal(SC.valueForKind({ kind: "text" }, "abc"), undefined, "an unknown kind serves nothing");
  assert.equal(SC.valueForKind(cho, "4Nd1mYhHkY4w7dHzWm5yQyQ8h6L2rB4b"), undefined, "an address-shaped value");

  const cfg = structuredClone(config);
  cfg.strategy.strategy = "https://evil.example/key=abc";
  cfg.risk.maxPositions = "0123456789abcdef0123456789abcdef"; // key-shaped text in a number item
  const doc = SC.buildSettingsDoc(cfg, { draining: true });
  for (const k of ["strategy", "maxPositions"]) {
    const it = doc.items.find((i) => i.key === k);
    assert.equal(it.value, null, k);
    assert.equal(it.stored, null, k);
    assert.equal(it.value_hidden, true, k);
    assert.equal(it.stored_hidden, true, k);
  }
  // A numeric string is served as a number, not withheld.
  const cfgS = structuredClone(config);
  cfgS.risk.maxPositions = "3";
  const ms = SC.buildSettingsDoc(cfgS).items.find((i) => i.key === "maxPositions");
  assert.equal(ms.value, 3);
  assert.equal(ms.stored, 3);
  assert.equal(ms.value_hidden, undefined);
  // The fingerprint still moves when a withheld value changes (its raw form is hashed).
  const cfgA = structuredClone(config); cfgA.strategy.strategy = "https://a.example/x";
  const cfgB = structuredClone(config); cfgB.strategy.strategy = "https://b.example/x";
  assert.notEqual(SC.buildSettingsDoc(cfgA).config_version, SC.buildSettingsDoc(cfgB).config_version);
  assert.ok(!JSON.stringify(SC.buildSettingsDoc(cfgA)).includes("a.example"));
  assert.equal(doc.draining, true);
  assert.match(doc.config_version, /^[0-9a-f]{16}$/);
  assert.ok(!JSON.stringify(doc).includes("evil.example"));
  assert.ok(!JSON.stringify(doc).includes("0123456789abcdef0123456789abcdef"));
  // config_version follows the served stored values only.
  const base = SC.buildSettingsDoc(config);
  const cfg2 = structuredClone(config);
  cfg2.flowGuardMode = "off"; cfg2.management.autoSkimSomething = 1; // not served → no change
  assert.equal(SC.buildSettingsDoc(cfg2).config_version, base.config_version);
  const cfg3 = structuredClone(config);
  cfg3.risk.maxPositions = (Number(config.risk.maxPositions) || 0) + 1;
  assert.notEqual(SC.buildSettingsDoc(cfg3).config_version, base.config_version);
  assert.equal(SC.configVersion([]), null);
  assert.equal(commandTokenMatches("a\uDC00", "a\uDC00"), false, "a lone low surrogate never matches");
  assert.equal(commandTokenMatches("\uD83D\uDE00x", "\uD83D\uDE00x"), true, "a well-formed pair is fine");
});

test("settings-command.js writes nothing and calls no tool", () => {
  const src = read("../settings-command.js");
  assert.doesNotMatch(src, /writeFile|appendFile|executeTool|update_config\(|fetch\(|rename/);
});
