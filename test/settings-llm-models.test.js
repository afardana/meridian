process.env.OPENAI_API_KEY = "mock-key"; // agent.js builds its client at import (index.js is imported for the HTTP test)
// Telegram /settings → LLM models page (2026-12-09): screening / management / chat model as a
// choice among the four ids verified on the VM's Claude CLI 2.1.340. Every change goes through
// update_config (which persists to user-config.json); a stored id outside the three renders as
// "custom"; GET /command/settings serves the three items. Run through `npm run test:unit --
// settings-llm-models` (the runner gives it a fresh MERIDIAN_DATA_DIR).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import http from "node:http";

process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";
const TOKEN = "test-command-token-llm-0123456789abcdef0123456789ab";
process.env.MERIDIAN_COMMAND_TOKEN = TOKEN;

const { config, normalizeLlmModel } = await import("../config.js");
const { executeTool } = await import("../tools/executor.js");
const { dataPath } = await import("../repo-root.js");
const { SETTINGS_HELP, SETTINGS_PAGES, LLM_MODEL_CHOICES, LLM_MODEL_LABELS } = await import("../settings-help.js");
const menu = await import("../settings-menu.js");
const SC = await import("../settings-command.js");
const { sanitizeTelegramHTML } = await import("../telegram.js");

const OPUS = "claude-cli/claude-opus-5-6";
const SONNET = "claude-cli/claude-sonnet-5-6";
const HAIKU = "claude-cli/claude-haiku-5-5";
const FABLE = "claude-cli/claude-fable-5-2";
const GATEWAY = "gateway/default";
const MODEL_KEYS = ["screeningModel", "managementModel", "generalModel"];

const original = { ...config.llm };
function setModels(screening, management, general) {
  config.llm.screeningModel = screening;
  config.llm.managementModel = management;
  config.llm.generalModel = general;
}
test.after(() => Object.assign(config.llm, original));

let _nextMsgId = 5000;
function fakeDeps() {
  const calls = { answers: [], sendHTML: [], edits: [], updates: [], cleared: 0 };
  const deps = {
    executeTool: async (name, args) => { if (name === "update_config") calls.updates.push(args); return executeTool(name, args); },
    answerCallbackQuery: async (_id, text = "") => { calls.answers.push(text); },
    sendHTML: async (html) => { calls.sendHTML.push(html); return { ok: true, result: { message_id: ++_nextMsgId } }; },
    sendHTMLWithButtons: async () => {},
    editHTMLWithButtons: async (html, id, kb) => { calls.edits.push({ html, id, kb }); },
    editMessage: async () => {},
    formatConfigSnapshot: () => "<b>snapshot</b>",
    setPendingInput: () => {},
    clearPendingInput: () => { calls.cleared++; },
  };
  return { deps, calls };
}
const cb = (data) => ({ callbackData: data, callbackQueryId: "q1", messageId: 77, isCallback: true });
const readUserConfig = () => {
  const p = dataPath("user-config.json");
  return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf8")) : {};
};
const flat = (kb) => kb.flat();

test("the LLM page: five choices, friendly labels, ✓ on the current model, full ids in the text", () => {
  setModels(OPUS, SONNET, SONNET);
  const { text, keyboard } = menu.renderSettingsMenu("llm");
  assert.match(text, /^<b>Settings: LLM models<\/b>/);
  assert.ok(text.includes(`Screening model: Opus 5.6 · <code>${OPUS}</code>`), text);
  assert.ok(text.includes(`Management model: Sonnet 5.6 · <code>${SONNET}</code>`));
  assert.ok(text.includes(`Chat model: Sonnet 5.6 · <code>${SONNET}</code>`));
  assert.match(text, /Fallback when the Claude CLI fails or is rate-limited: <code>[^<]+<\/code> \(not changed here\)/);
  assert.equal(sanitizeTelegramHTML(text), text, "valid Telegram HTML");

  assert.deepEqual(menu.menuKeysOnPage("llm"), MODEL_KEYS);
  const buttons = flat(keyboard);
  const label = (key) => buttons.find((b) => b.callback_data === `cfg:noop:${key}`)?.text;
  assert.equal(label("screeningModel"), "Screening model: Opus 5.6");
  assert.equal(label("managementModel"), "Management model: Sonnet 5.6");
  assert.equal(label("generalModel"), "Chat model: Sonnet 5.6");
  const row = (key) => keyboard.find((r) => r.length === LLM_MODEL_CHOICES.length && r[0].callback_data.startsWith(`cfg:set:${key}:`));
  assert.deepEqual(row("screeningModel").map((b) => b.text), ["Fable 5.2", "Opus 5.6 ✓", "Sonnet 5.6", "Haiku 5.5", "Gateway model"]);
  assert.deepEqual(row("screeningModel").map((b) => b.callback_data), LLM_MODEL_CHOICES.map((id) => `cfg:set:screeningModel:${id}`));
  assert.deepEqual(row("managementModel").map((b) => b.text), ["Fable 5.2", "Opus 5.6", "Sonnet 5.6 ✓", "Haiku 5.5", "Gateway model"]);
  assert.deepEqual(row("generalModel").map((b) => b.text), ["Fable 5.2", "Opus 5.6", "Sonnet 5.6 ✓", "Haiku 5.5", "Gateway model"]);
  // Reachable from Main and from the navigation rows of every page.
  assert.ok(flat(menu.renderSettingsMenu("main").keyboard).some((b) => b.callback_data === "cfg:page:llm" && b.text === "LLM models"));
  for (const page of Object.keys(SETTINGS_PAGES)) {
    assert.ok(flat(menu.renderSettingsMenu(page).keyboard).some((b) => b.callback_data === "cfg:page:llm" && b.text === "LLM"), `${page}: nav`);
  }
});

test("only the verified Claude ids and the gateway placeholder are offered; help entries name the role, the restart-free change, the fallback", () => {
  assert.deepEqual([...LLM_MODEL_CHOICES], [FABLE, OPUS, SONNET, HAIKU, GATEWAY]);
  assert.deepEqual({ ...LLM_MODEL_LABELS }, { [FABLE]: "Fable 5.2", [OPUS]: "Opus 5.6", [SONNET]: "Sonnet 5.6", [HAIKU]: "Haiku 5.5", [GATEWAY]: "Gateway model" });
  for (const key of MODEL_KEYS) {
    const e = SETTINGS_HELP[key];
    assert.equal(e.page, "llm");
    assert.equal(e.kind, "choice");
    assert.deepEqual([...e.choices], [FABLE, OPUS, SONNET, HAIKU, GATEWAY]);
    assert.match(e.help, /next LLM call without a restart/);
    assert.match(e.help, /user-config\.json/);
    assert.match(e.help, /claudeCliFallbackModel/);
    assert.match(e.help, /Fable: strongest, slowest, most quota\. Opus: strong\. Sonnet: balanced\. Haiku: fastest, cheapest, weakest judgement\./);
    for (const id of LLM_MODEL_CHOICES) assert.ok(e.accepts.includes(id), `${key}: accepts names ${id}`);
  }
  assert.match(SETTINGS_HELP.screeningModel.help, /SCREENER.*money decision/);
  assert.match(SETTINGS_HELP.managementModel.help, /MANAGER.*money decision/);
  assert.match(SETTINGS_HELP.generalModel.help, /GENERAL/);
  // Help page: each item with its explanation and its current value incl. the full id.
  setModels(HAIKU, SONNET, OPUS);
  const parts = menu.buildPageHelp("llm");
  assert.equal(parts.length, 1);
  assert.ok(parts[0].includes(`<b>Screening model</b> (<code>screeningModel</code>) — now <b>Haiku 5.5 (${HAIKU})</b>`), parts[0]);
  assert.ok(parts[0].includes(`<b>Chat model</b> (<code>generalModel</code>) — now <b>Opus 5.6 (${OPUS})</b>`));
});

test("a button tap writes the full id through update_config, live and in user-config.json", async () => {
  setModels(SONNET, SONNET, SONNET);
  const g = fakeDeps();
  await menu.handleSettingsCallback(cb(`cfg:set:screeningModel:${OPUS}`), g.deps);
  assert.deepEqual(g.calls.updates, [{ changes: { screeningModel: OPUS }, reason: "Telegram settings menu" }]);
  assert.equal(config.llm.screeningModel, OPUS, "live config (read by the next LLM call)");
  assert.equal(readUserConfig().screeningModel, OPUS, "persisted for the next restart");
  assert.equal(normalizeLlmModel(readUserConfig().screeningModel), OPUS, "config.js reads it back unchanged");
  assert.equal(config.llm.managementModel, SONNET, "other roles untouched");
  assert.equal(g.calls.answers.at(-1), `Screening model: Opus 5.6 (${OPUS})`);
  const edit = g.calls.edits.at(-1);
  assert.equal(edit.id, 77);
  assert.match(edit.html, /^<b>Settings: LLM models<\/b>/, "returns to the LLM page");
  assert.ok(edit.html.includes(`ℹ️ <b>Screening model</b> is now <b>Opus 5.6 (${OPUS})</b>`), edit.html);
  const row = edit.kb.find((r) => r.length === LLM_MODEL_CHOICES.length && r[0].callback_data.startsWith("cfg:set:screeningModel:"));
  assert.deepEqual(row.map((b) => b.text), ["Fable 5.2", "Opus 5.6 ✓", "Sonnet 5.6", "Haiku 5.5", "Gateway model"]);

  await menu.handleSettingsCallback(cb(`cfg:set:managementModel:${HAIKU}`), g.deps);
  assert.equal(config.llm.managementModel, HAIKU);
  assert.equal(readUserConfig().managementModel, HAIKU);
  await menu.handleSettingsCallback(cb(`cfg:set:generalModel:${OPUS}`), g.deps);
  assert.equal(config.llm.generalModel, OPUS);
  assert.equal(readUserConfig().generalModel, OPUS);
  assert.equal(g.calls.updates.length, 3);
});

test("tapping the current model writes nothing ('already')", async () => {
  setModels(OPUS, SONNET, SONNET);
  const before = fs.existsSync(dataPath("user-config.json")) ? fs.readFileSync(dataPath("user-config.json"), "utf8") : null;
  const g = fakeDeps();
  await menu.handleSettingsCallback(cb(`cfg:set:screeningModel:${OPUS}`), g.deps);
  assert.equal(g.calls.updates.length, 0, "no update_config call");
  assert.deepEqual(g.calls.answers, [`Screening model: already Opus 5.6 (${OPUS})`]);
  assert.equal(g.calls.edits.length, 0, "no identical edit");
  const after = fs.existsSync(dataPath("user-config.json")) ? fs.readFileSync(dataPath("user-config.json"), "utf8") : null;
  assert.equal(after, before);
});

test("a stored id outside the three renders as custom (no ✓) and a tap replaces it", async () => {
  for (const custom of ["claude-cli/sonnet", "google/gemini-3.7-flash", "glm-5.3-flash", "claude-cli/claude-haiku-4-5"]) {
    setModels(custom, SONNET, SONNET);
    const { text, keyboard } = menu.renderSettingsMenu("llm");
    assert.ok(text.includes(`Screening model: custom · <code>${custom}</code>`), text);
    assert.equal(flat(keyboard).find((b) => b.callback_data === "cfg:noop:screeningModel").text, `Screening model: custom: ${custom}`);
    const row = keyboard.find((r) => r.length === LLM_MODEL_CHOICES.length && r[0].callback_data.startsWith("cfg:set:screeningModel:"));
    assert.deepEqual(row.map((b) => b.text), ["Fable 5.2", "Opus 5.6", "Sonnet 5.6", "Haiku 5.5", "Gateway model"], "no ✓ on any button");
    assert.match(menu.buildPageHelp("llm")[0], new RegExp(`now <b>custom: ${custom.replace(/[.\/]/g, "\\$&")}</b>`));
  }
  // A custom value carrying HTML is escaped, never rendered.
  setModels("<b>x</b>&y", SONNET, SONNET);
  const odd = menu.renderSettingsMenu("llm");
  assert.ok(odd.text.includes("custom · <code>&lt;b&gt;x&lt;/b&gt;&amp;y</code>"));
  assert.equal(sanitizeTelegramHTML(odd.text), odd.text);
  // Unset (should not happen: config.js always resolves a default) still renders.
  setModels(null, undefined, "");
  const unset = menu.renderSettingsMenu("llm");
  assert.ok(unset.text.includes("Screening model: custom · <code>not set</code>"));
  assert.equal(flat(unset.keyboard).find((b) => b.callback_data === "cfg:noop:managementModel").text, "Management model: not set");

  setModels("claude-cli/sonnet", SONNET, SONNET);
  const g = fakeDeps();
  await menu.handleSettingsCallback(cb(`cfg:set:screeningModel:${HAIKU}`), g.deps);
  assert.deepEqual(g.calls.updates, [{ changes: { screeningModel: HAIKU }, reason: "Telegram settings menu" }]);
  assert.equal(config.llm.screeningModel, HAIKU);
  assert.equal(readUserConfig().screeningModel, HAIKU);
});

test("the label row is inert; an id that is not offered is refused without a write", async () => {
  setModels(SONNET, SONNET, SONNET);
  const g = fakeDeps();
  await menu.handleSettingsCallback(cb("cfg:noop:screeningModel"), g.deps);
  assert.deepEqual(g.calls.answers, [""]);
  for (const data of [
    "cfg:set:screeningModel:claude-cli/claude-mythos-5", // not offered
    "cfg:set:screeningModel:claude-cli/sonnet",
    "cfg:set:screeningModel:opus",
    "cfg:set:screeningModel:",
    "cfg:toggle:screeningModel",
    "cfg:input:screeningModel",
    "cfg:set:claudeCliFallbackModel:google/gemini-3.7-flash", // out of scope: not a menu key
  ]) {
    await menu.handleSettingsCallback(cb(data), g.deps);
    assert.equal(g.calls.answers.at(-1), menu.MENU_OUTDATED, data);
  }
  assert.equal(g.calls.updates.length, 0);
  assert.equal(config.llm.screeningModel, SONNET);
});

test("every button on every page fits Telegram's 64-byte callback limit", () => {
  for (const models of [[FABLE, OPUS, SONNET, HAIKU], ["claude-cli/sonnet", "x".repeat(200), null]]) {
    setModels(...models);
    for (const page of Object.keys(SETTINGS_PAGES)) {
      for (const b of flat(menu.renderSettingsMenu(page).keyboard)) {
        assert.ok(Buffer.byteLength(b.callback_data, "utf8") <= 64, `${page}: ${b.callback_data} (${Buffer.byteLength(b.callback_data)} bytes)`);
      }
    }
  }
  const longest = Math.max(...MODEL_KEYS.flatMap((k) => LLM_MODEL_CHOICES.map((id) => Buffer.byteLength(`cfg:set:${k}:${id}`))));
  assert.equal(longest, 52);
});

test("old callbacks keep working next to the new page", async () => {
  setModels(SONNET, SONNET, SONNET);
  const g = fakeDeps();
  await menu.handleSettingsCallback(cb("cfg:page:tvl"), g.deps);
  assert.match(g.calls.edits.at(-1).html, /^<b>Settings: TVL exit<\/b>/);
  await menu.handleSettingsCallback(cb("cfg:page:llm"), g.deps);
  assert.match(g.calls.edits.at(-1).html, /^<b>Settings: LLM models<\/b>/);
  await menu.handleSettingsCallback(cb("cfg:help:llm"), g.deps);
  assert.match(g.calls.sendHTML.at(-1), /^ℹ️ <b>Help — LLM models<\/b>/);
  const strategyBefore = config.strategy.strategy;
  const target = strategyBefore === "spot" ? "bid_ask" : "spot";
  await menu.handleSettingsCallback(cb(`cfg:set:strategy:${target}`), g.deps);
  assert.equal(config.strategy.strategy, target);
  await menu.handleSettingsCallback(cb(`cfg:set:strategy:${strategyBefore}`), g.deps);
  assert.equal(config.strategy.strategy, strategyBefore);
  await menu.handleSettingsCallback(cb("cfg:set:tvlFloorExitMode:bogus"), g.deps);
  assert.equal(g.calls.answers.at(-1), menu.MENU_OUTDATED);
  await menu.handleSettingsCallback(cb("cfg:page:nosuchpage"), g.deps);
  assert.match(g.calls.edits.at(-1).html, /^<b>Settings menu<\/b>/);
});

// ── GET /command/settings ──────────────────────────────────────────────────────────────
test("buildSettingsDoc: the three model items with labels and current values; custom ids served, key-shaped withheld", () => {
  setModels(OPUS, "google/gemini-3.7-flash", "claude-cli/sonnet");
  const doc = SC.buildSettingsDoc(config);
  assert.equal(doc.pages.llm, "LLM models");
  const items = Object.fromEntries(doc.items.filter((i) => i.page === "llm").map((i) => [i.key, i]));
  assert.deepEqual(Object.keys(items), MODEL_KEYS);
  for (const key of MODEL_KEYS) {
    const it = items[key];
    assert.equal(it.kind, "choice");
    assert.deepEqual(it.choices, [FABLE, OPUS, SONNET, HAIKU, GATEWAY]);
    assert.deepEqual(it.choice_labels, { [FABLE]: "Fable 5.2", [OPUS]: "Opus 5.6", [SONNET]: "Sonnet 5.6", [HAIKU]: "Haiku 5.5", [GATEWAY]: "Gateway model" });
    assert.equal(it.allow_custom, true);
    assert.ok(!it.value_hidden && !it.stored_hidden, key);
  }
  assert.equal(items.screeningModel.value, OPUS);
  assert.equal(items.screeningModel.stored, OPUS);
  assert.equal(items.managementModel.value, "google/gemini-3.7-flash");
  assert.equal(items.generalModel.value, "claude-cli/sonnet");
  // Other choice items are unchanged: no labels, no custom values.
  const strategy = doc.items.find((i) => i.key === "strategy");
  assert.equal(strategy.choice_labels, null);
  assert.equal(strategy.allow_custom, false);

  // A value the custom rule does not take is withheld (null + value_hidden), never echoed.
  for (const bad of ["sk-or-v1-0123456789abcdef0123456789abcdef", "https://evil.example/x?key=abc", "Claude-CLI/Opus", `claude-cli/${"a".repeat(80)}`, 42, { a: 1 }]) {
    setModels(bad, SONNET, SONNET);
    const it = SC.buildSettingsDoc(config).items.find((i) => i.key === "screeningModel");
    assert.equal(it.value, null, String(bad));
    assert.equal(it.value_hidden, true);
    assert.equal(it.stored_hidden, true);
  }
  // The new rule applies only to allowCustom entries: valueForKind is unchanged for the others.
  assert.equal(SC.valueForKind({ kind: "choice", choices: ["a/b"] }, "a/b"), undefined);
  assert.equal(SC.servedValueForEntry({ kind: "choice", choices: ["spot"] }, "google/x"), undefined);
});

test("HTTP: GET /command/settings lists the three model items with their current values", async () => {
  setModels(HAIKU, OPUS, SONNET);
  const I = await import("../index.js");
  const srv = await new Promise((resolve) => {
    const s = http.createServer(I.handleCommandRequest);
    s.listen(0, "127.0.0.1", () => resolve(s));
  });
  try {
    const { port } = srv.address();
    const r = await new Promise((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, method: "GET", path: "/command/settings", headers: { "x-meridian-token": TOKEN } }, (res) => {
        let data = "";
        res.setEncoding("utf8");
        res.on("data", (c) => { data += c; });
        res.on("end", () => resolve({ status: res.statusCode, json: JSON.parse(data) }));
      });
      req.on("error", reject);
      req.end();
    });
    assert.equal(r.status, 200);
    const byKey = Object.fromEntries(r.json.items.map((i) => [i.key, i]));
    assert.equal(byKey.screeningModel.value, HAIKU);
    assert.equal(byKey.managementModel.value, OPUS);
    assert.equal(byKey.generalModel.value, SONNET);
    for (const key of MODEL_KEYS) {
      assert.equal(byKey[key].page, "llm");
      assert.equal(byKey[key].label, SETTINGS_HELP[key].label);
    }
  } finally {
    srv.close();
  }
});
