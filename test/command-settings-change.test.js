// POST /command/settings (dashboard Settings page, step 4): one change through the same path as
// Telegram /settings — offered keys only, the expect-conflict check, the menu's parser, a
// user-config.json backup, update_config (validators, persistence, cron restart) — and the
// atomic user-config.json write (user-config-io.js). Real HTTP against the command server's
// handler on 127.0.0.1; the runner gives this file its own empty MERIDIAN_DATA_DIR.
process.env.OPENAI_API_KEY = "mock-key"; // agent.js builds its client at import
import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import http from "node:http";

process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";
const TOKEN = "test-command-token-settings-change-0123456789";
process.env.MERIDIAN_COMMAND_TOKEN = TOKEN;

const I = await import("../index.js");
const { config } = await import("../config.js");
const { dataPath } = await import("../repo-root.js");
const menu = await import("../settings-menu.js");
const io = await import("../user-config-io.js");
const TX = await import("../tx-activity.js");

const USER_CONFIG = dataPath("user-config.json");
const BACKUPS = dataPath("config-backups");
const read = (p) => fs.readFileSync(new URL(p, import.meta.url), "utf8");

let srv;
test.before(async () => {
  srv = http.createServer(I.handleCommandRequest);
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
});
test.after(() => srv.close());

function post(body, { token = TOKEN, raw = null } = {}) {
  const { port } = srv.address();
  return new Promise((resolve, reject) => {
    const headers = { "Content-Type": "application/json" };
    if (token !== null) headers["x-meridian-token"] = token;
    const req = http.request({ host: "127.0.0.1", port, method: "POST", path: "/command/settings", headers }, (res) => {
      let d = "";
      res.setEncoding("utf8");
      res.on("data", (c) => { d += c; });
      res.on("end", () => { let json = null; try { json = JSON.parse(d); } catch { /* */ } resolve({ status: res.statusCode, json, text: d }); });
    });
    req.on("error", reject);
    req.end(raw != null ? raw : JSON.stringify(body));
  });
}
const stored = (key) => menu.storedSettingValue(key, config);
const backups = () => (fs.existsSync(BACKUPS) ? fs.readdirSync(BACKUPS).filter((f) => f.startsWith("user-config.")) : []);

test("refusals change nothing: token, body, key not offered, missing fields", async () => {
  const before = JSON.stringify(config);
  assert.equal((await post({ key: "maxPositions", value: 3, expect: stored("maxPositions"), actor: "op" }, { token: null })).status, 401);
  assert.equal((await post({}, { token: "wrong" })).status, 401);
  assert.equal((await post(null, { raw: "{not json" })).status, 400);
  assert.equal((await post(null, { raw: "[1,2]" })).status, 400);
  for (const key of ["flowGuardMode", "autoSkim", "autoSkimEnabled", "hold", "handsOffHours", "minTvl", "gmgnApiKey", "rpcUrl", "__proto__", "constructor"]) {
    const r = await post({ key, value: 1, expect: null, actor: "op" });
    assert.ok([400, 403].includes(r.status), `${key}: ${r.status}`);
    assert.equal(r.json.success, false);
  }
  assert.equal((await post({ key: "maxPositions", value: 3, expect: stored("maxPositions") })).status, 400, "no actor");
  assert.equal((await post({ key: "maxPositions", value: 3, actor: "op" })).status, 400, "no expect");
  assert.equal((await post({ key: "maxPositions", expect: stored("maxPositions"), actor: "op" })).status, 400, "no value");
  assert.equal(JSON.stringify(config), before, "the live config is untouched");
  assert.equal(fs.existsSync(USER_CONFIG), false, "nothing written");
  assert.deepEqual(backups(), []);
});

test("expect must equal the stored value (a change made meanwhile is never overwritten)", async () => {
  const cur = stored("maxPositions");
  const r = await post({ key: "maxPositions", value: Number(cur) + 1, expect: Number(cur) + 7, actor: "op" });
  assert.equal(r.status, 409);
  assert.match(r.json.error, /changed since the page loaded it/);
  assert.equal(r.json.stored, cur);
  assert.equal(stored("maxPositions"), cur);
  // Strict: same type and value only ("5", [5], "0x5", "" never stand in for a number).
  for (const loose of [String(cur), [cur], `0x${Number(cur).toString(16)}`, "", false]) {
    const l = await post({ key: "maxPositions", value: Number(cur) + 1, expect: loose, actor: "op" });
    assert.equal(l.status, 409, JSON.stringify(loose));
  }
});

test("values go through the menu's own parser: wrong type, out of range, nullable", async () => {
  const wrongType = [
    ["maxPositions", "4"], ["maxPositions", true], ["solMode", 1], ["solMode", "on"],
    ["tvlFloorExitMode", 1], ["deployAmountSol", 1e21], ["deployAmountSol", null],
  ];
  for (const [key, value] of wrongType) {
    const r = await post({ key, value, expect: stored(key) ?? null, actor: "op" });
    assert.equal(r.status, 400, `${key}=${JSON.stringify(value)}`);
    assert.ok(r.json.accepts, `${key}: the accepted input comes back`);
  }
  // The help table's own check: deployAmountSol must be above 0; maxPositions a whole number.
  assert.match((await post({ key: "deployAmountSol", value: 0, expect: stored("deployAmountSol"), actor: "op" })).json.error, /out of range/);
  assert.match((await post({ key: "maxPositions", value: 2.5, expect: stored("maxPositions"), actor: "op" })).json.error, /not a whole number/);
  assert.match((await post({ key: "tvlFloorExitMode", value: "enforced", expect: stored("tvlFloorExitMode") ?? null, actor: "op" })).json.error, /not one of/);
  assert.equal(fs.existsSync(USER_CONFIG), false, "still nothing written");
});

test("a change: backup, update_config, live config, persisted atomically, answer with from / to", async () => {
  // First change: no user-config.json yet → no backup, then the file exists.
  const cur = Number(stored("maxPositions"));
  const r1 = await post({ key: "maxPositions", value: cur + 1, expect: cur, actor: "operator@example (session)" });
  assert.equal(r1.status, 200, r1.text);
  assert.equal(r1.json.success, true);
  assert.equal(r1.json.from, cur);
  assert.equal(r1.json.to, cur + 1);
  assert.equal(r1.json.backup, "none (no user-config.json yet)");
  assert.equal(r1.json.cron_restarted, false);
  assert.equal(r1.json.update_config.success, true);
  assert.equal(config.risk.maxPositions, cur + 1, "live");
  assert.equal(JSON.parse(fs.readFileSync(USER_CONFIG, "utf8")).maxPositions, cur + 1, "persisted");
  // Second change: the file is backed up first (0600), then written.
  const r2 = await post({ key: "maxPositions", value: cur + 2, expect: cur + 1, actor: "op" });
  assert.equal(r2.status, 200);
  assert.equal(r2.json.backup, "written");
  const b = backups();
  assert.equal(b.length, 1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(BACKUPS, b[0]), "utf8")).maxPositions, cur + 1, "the backup holds the value before");
  assert.equal(fs.statSync(path.join(BACKUPS, b[0])).mode & 0o777, 0o600);
  assert.equal(fs.readdirSync(path.dirname(USER_CONFIG)).filter((f) => f.endsWith(".tmp")).length, 0, "no temp file left");
  // The same value again: nothing written, no backup.
  const mtime = fs.statSync(USER_CONFIG).mtimeMs;
  const r3 = await post({ key: "maxPositions", value: cur + 2, expect: cur + 2, actor: "op" });
  assert.equal(r3.status, 200);
  assert.equal(r3.json.unchanged, true);
  assert.equal(fs.statSync(USER_CONFIG).mtimeMs, mtime);
  assert.equal(backups().length, 1);
});

test("toggles, choices, a nullable number and an interval (cron restart flagged)", async () => {
  const sol = stored("solMode");
  const t = await post({ key: "solMode", value: !sol, expect: sol, actor: "op" });
  assert.equal(t.status, 200, t.text);
  assert.equal(config.management.solMode, !sol);
  const mode = stored("tvlFloorExitMode") ?? null;
  const target = mode === "shadow" ? "off" : "shadow";
  const c = await post({ key: "tvlFloorExitMode", value: target, expect: mode, actor: "op" });
  assert.equal(c.status, 200, c.text);
  assert.equal(stored("tvlFloorExitMode"), target);
  const tr = await post({ key: "trailingMinPnlPct", value: null, expect: stored("trailingMinPnlPct") ?? null, actor: "op" });
  assert.equal(tr.status, 200, tr.text); // nullable: "off" stored as null
  const iv = Number(stored("managementIntervalMin"));
  const nv = iv === 5 ? 4 : 5;
  const i = await post({ key: "managementIntervalMin", value: nv, expect: iv, actor: "op" });
  assert.equal(i.status, 200, i.text);
  assert.equal(i.json.cron_restarted, false, "no cron jobs run in a test process; reported as they are");
  assert.equal(config.schedule.managementIntervalMin, nv);
});

test("update_config's own validator has the last word (verbatim refusal, nothing written)", async () => {
  const before = fs.readFileSync(USER_CONFIG, "utf8");
  const nb = backups().length;
  // The distress loss % has no menu-side check; update_config refuses values outside −95 … −1.
  const r = await post({ key: "tvlFloorExitLossPct", value: 5, expect: stored("tvlFloorExitLossPct") ?? null, actor: "op" });
  assert.equal(r.status, 400, r.text);
  assert.match(r.json.error, /not changed: update_config refused/);
  assert.equal(r.json.update_config.success, false);
  assert.equal(fs.readFileSync(USER_CONFIG, "utf8"), before);
  assert.equal(backups().length, nb + 1, "the backup was taken before update_config refused (harmless)");
});

test("the operator's name never goes into a lesson (model prompts / the hive); it stays in the log and Telegram", () => {
  const lessons = fs.readFileSync(dataPath("lessons.json"), "utf8");
  assert.match(lessons, /dashboard settings page/);
  assert.doesNotMatch(lessons, /operator@example/);
});

test("a backup that cannot be written changes nothing (500)", async () => {
  const before = fs.readFileSync(USER_CONFIG, "utf8");
  const cur = Number(stored("maxPositions"));
  const moved = `${BACKUPS}.moved`;
  fs.renameSync(BACKUPS, moved);
  fs.writeFileSync(BACKUPS, "a file where the backup directory should be");
  try {
    const r = await post({ key: "maxPositions", value: cur + 1, expect: cur, actor: "op" });
    assert.equal(r.status, 500);
    assert.match(r.json.error, /backup could not be written — nothing changed/);
    assert.equal(Number(stored("maxPositions")), cur);
    assert.equal(fs.readFileSync(USER_CONFIG, "utf8"), before);
  } finally {
    fs.unlinkSync(BACKUPS);
    fs.renameSync(moved, BACKUPS);
  }
});

test("applied in memory but not saved is reported as such (500 applied_not_saved), never as 'not changed'", { skip: process.getuid?.() === 0 && "root ignores directory permissions" }, async () => {
  const dir = path.dirname(USER_CONFIG);
  const cur = Number(stored("maxPositions"));
  // The backup directory stays writable; the data dir (temp file for user-config.json) is not.
  fs.chmodSync(dir, 0o500);
  try {
    const r = await post({ key: "maxPositions", value: cur + 1, expect: cur, actor: "op" });
    assert.equal(r.status, 500, r.text);
    assert.equal(r.json.outcome, "applied_not_saved");
    assert.equal(r.json.to, cur + 1);
    assert.equal(Number(config.risk.maxPositions), cur + 1, "the running bot uses it");
  } finally {
    fs.chmodSync(dir, 0o700);
  }
  // Put it back the normal way.
  const back = await post({ key: "maxPositions", value: cur, expect: cur + 1, actor: "op" }); // the running value
  assert.equal(back.status, 200, back.text);
  // A key whose stored value differs from its effective one (a stored TVL minimum of 0 reads as
  // the default): only the stored value moves, and that still counts as applied.
  const tvlBefore = config.management.tvlFloorExitUsd;
  config.management.tvlFloorExitUsd = 0;
  const eff = menu.settingValue("tvlFloorExitUsd", config);
  fs.chmodSync(dir, 0o500);
  try {
    const r = await post({ key: "tvlFloorExitUsd", value: eff, expect: 0, actor: "op" });
    assert.equal(r.status, 500, r.text);
    assert.equal(r.json.outcome, "applied_not_saved");
  } finally {
    fs.chmodSync(dir, 0o700);
    config.management.tvlFloorExitUsd = tvlBefore; // later tests start from the real value
  }
});

test("a value that could not be saved is saved when it is sent again (never 'unchanged' while the file holds the old one)", { skip: process.getuid?.() === 0 && "root ignores directory permissions" }, async () => {
  const dir = path.dirname(USER_CONFIG);
  const inFile = () => JSON.parse(fs.readFileSync(USER_CONFIG, "utf8")).maxPositions;
  const cur = Number(stored("maxPositions"));
  assert.equal(inFile(), cur);
  fs.chmodSync(dir, 0o500);
  try {
    assert.equal((await post({ key: "maxPositions", value: cur + 1, expect: cur, actor: "op" })).json.outcome, "applied_not_saved");
    const again = await post({ key: "maxPositions", value: cur + 1, expect: cur + 1, actor: "op" });
    assert.equal(again.json.outcome, "applied_not_saved", "still not saved, and still said so");
  } finally { fs.chmodSync(dir, 0o700); }
  assert.equal(inFile(), cur);
  const retry = await post({ key: "maxPositions", value: cur + 1, expect: cur + 1, actor: "op" });
  assert.equal(retry.status, 200, retry.text);
  assert.equal(retry.json.unchanged, undefined);
  assert.equal(retry.json.from, cur, "what the file held");
  assert.equal(inFile(), cur + 1);
  assert.equal((await post({ key: "maxPositions", value: cur + 1, expect: cur + 1, actor: "op" })).json.unchanged, true, "now it really is");
  assert.equal((await post({ key: "maxPositions", value: cur, expect: cur + 1, actor: "op" })).status, 200);
});

test("raising Min bins above Max bins never blocks a later Max bins change; the answer carries the stored value", async () => {
  const min0 = stored("minBinsBelow"), max0 = stored("maxBinsBelow");
  const ok = async (key, value) => { const r = await post({ key, value, expect: stored(key), actor: "op" }); assert.equal(r.status, 200, r.text); return r.json; };
  await ok("minBinsBelow", 35);
  await ok("maxBinsBelow", 50);
  await ok("minBinsBelow", 60);
  assert.equal(stored("maxBinsBelow"), 60, "raised with it in memory");
  assert.equal(JSON.parse(fs.readFileSync(USER_CONFIG, "utf8")).maxBinsBelow, 50, "the file keeps what was sent");
  const same = await ok("maxBinsBelow", 60);
  assert.equal(same.unchanged, undefined, "the file still held 50");
  assert.equal(JSON.parse(fs.readFileSync(USER_CONFIG, "utf8")).maxBinsBelow, 60, "saved, so a restart keeps it");
  assert.equal((await ok("maxBinsBelow", 60)).unchanged, true);
  await ok("maxBinsBelow", 65);
  const low = await ok("minBinsBelow", 20);
  assert.equal(low.stored, stored("minBinsBelow"), "limited by the bot, and said so");
  await ok("maxBinsBelow", max0);
  await ok("minBinsBelow", min0);
});

test("an unsaved key: a save by another caller ends it, a refused value is a refusal, `from` is never a made-up 'off'", { skip: process.getuid?.() === 0 && "root ignores directory permissions" }, async () => {
  const dir = path.dirname(USER_CONFIG);
  const { executeTool } = await import("../tools/executor.js");
  const original = fs.readFileSync(USER_CONFIG, "utf8");
  const cur = Number(stored("maxPositions"));
  const failSave = async (key, value) => {
    fs.chmodSync(dir, 0o500);
    try { assert.equal((await post({ key, value, expect: stored(key), actor: "op" })).json.outcome, "applied_not_saved"); } finally { fs.chmodSync(dir, 0o700); }
  };
  await failSave("maxPositions", cur + 1);
  // Telegram saves the key, ending on the same value; then the file is edited back by hand.
  for (const v of [cur + 2, cur + 1]) assert.equal((await executeTool("update_config", { changes: { maxPositions: v }, reason: "t" })).success, true);
  fs.writeFileSync(USER_CONFIG, original);
  assert.equal((await post({ key: "maxPositions", value: cur + 3, expect: cur + 1, actor: "op" })).status, 409, "the hand edit is kept");
  await executeTool("update_config", { changes: { maxPositions: cur }, reason: "t" });
  // The file never held this key: the retry reports the running value, not "off".
  const doc = JSON.parse(fs.readFileSync(USER_CONFIG, "utf8"));
  delete doc.tvlFloorExitLossPct;
  fs.writeFileSync(USER_CONFIG, JSON.stringify(doc));
  const loss = stored("tvlFloorExitLossPct");
  const next = loss === -30 ? -31 : -30;
  await failSave("tvlFloorExitLossPct", next);
  const refused = await post({ key: "tvlFloorExitLossPct", value: -0.5, expect: next, actor: "op" });
  assert.equal(refused.status, 400, refused.text);
  const retry = await post({ key: "tvlFloorExitLossPct", value: next, expect: next, actor: "op" });
  assert.equal(retry.status, 200, retry.text);
  assert.equal(retry.json.from, next);
  if (loss != null) assert.equal((await post({ key: "tvlFloorExitLossPct", value: loss, expect: next, actor: "op" })).status, 200);
});

test("a hand edit of user-config.json that the bot has not loaded is never overwritten (409)", async () => {
  const cur = Number(stored("maxPositions"));
  const original = fs.readFileSync(USER_CONFIG, "utf8");
  const edited = JSON.stringify({ ...JSON.parse(original), maxPositions: cur + 3 }, null, 2);
  fs.writeFileSync(USER_CONFIG, edited);
  try {
    for (const value of [cur + 1, cur, cur + 3]) {
      const r = await post({ key: "maxPositions", value, expect: cur, actor: "op" });
      assert.equal(r.status, 409, r.text);
      assert.match(r.json.error, /user-config\.json holds/);
    }
    assert.equal(fs.readFileSync(USER_CONFIG, "utf8"), edited);
    assert.equal(Number(stored("maxPositions")), cur);
  } finally { fs.writeFileSync(USER_CONFIG, original); }
  // A legacy model alias in the file is not an edit: config.js loads it as the default model.
  const { fileSettingValue } = await import("../settings-command.js");
  const { DEFAULT_LLM_MODEL } = await import("../config.js");
  const entry = { kind: "choice", allowCustom: true, choices: [] };
  assert.equal(fileSettingValue(entry, "generalModel", JSON.stringify({ generalModel: "deepseek-v4-flash-vision-exp" })), DEFAULT_LLM_MODEL);
  assert.equal(fileSettingValue({ kind: "number", nullable: true }, "trailingMinPnlPct", '{"trailingMinPnlPct":null}'), null, "off, written by hand");
  for (const t of [null, "", "{torn", "[]", "{}"]) assert.equal(fileSettingValue(entry, "generalModel", t), undefined);
});

test("saved, but a follow-up step failed (the lesson write) is reported as saved", async () => {
  const lessons = dataPath("lessons.json");
  const keep = `${lessons}.keep`;
  fs.renameSync(lessons, keep);
  fs.mkdirSync(lessons); // the lesson write fails: a directory where the file should be
  const cur = Number(stored("maxPositions"));
  try {
    const r = await post({ key: "maxPositions", value: cur + 1, expect: cur, actor: "op" });
    assert.equal(r.status, 500, r.text);
    assert.equal(r.json.outcome, "applied_saved_followup_failed");
    assert.equal(JSON.parse(fs.readFileSync(USER_CONFIG, "utf8")).maxPositions, cur + 1, "it is on disk");
  } finally {
    fs.rmdirSync(lessons);
    fs.renameSync(keep, lessons);
  }
});

test("one change at a time; refused while the bot shuts down", async () => {
  const cur = Number(stored("maxPositions"));
  const [a, b] = await Promise.all([
    post({ key: "maxPositions", value: cur + 1, expect: cur, actor: "a" }),
    post({ key: "maxPositions", value: cur + 3, expect: cur, actor: "b" }),
  ]);
  const statuses = [a.status, b.status].sort();
  assert.equal(statuses[0], 200);
  assert.equal(statuses[1], 409, "the second is refused (in flight or changed since loaded)");
  assert.equal(Number(stored("maxPositions")), a.status === 200 ? cur + 1 : cur + 3);
  TX.startDraining();
  try {
    const d = await post({ key: "maxPositions", value: 9, expect: stored("maxPositions"), actor: "op" });
    assert.equal(d.status, 503);
    assert.match(d.json.error, /restarting — nothing changed/);
  } finally {
    TX._resetTxActivityForTests();
  }
});

// ── what is writable (2026-12-20) ─────────────────────────────────────────────────────
// The reviewed list. A new menu item fails here until someone decides it may be changed from the
// dashboard (and whether the dashboard must ask for the typed confirmation: settings-route.js there).
const WRITABLE = [
  "solMode", "trailingTakeProfit",
  "deployAmountSol", "gasReserve", "maxPositions", "maxPositionsExcludeHold", "maxDeployAmount", "takeProfitPct",
  "stopLossPct", "trailingTriggerPct", "trailingDropPct", "trailingMinPnlPct", "trailingOvershootPct",
  "toxicConversionEnabled", "toxicConversionThresholdPct",
  "strategy", "minBinsBelow", "maxBinsBelow", "rebalanceMaxCount", "rebalanceBinsBelow", "rebalanceBinsAbove",
  "topPerformersEnabled", "topPerformersRequireTrend", "topPerformerTrendTimeframe", "topPerformersMinTvl",
  "topPerformersLimit", "topPerformersWindows", "topPerformerTrendCandles", "minTxPerMin", "minVolumeTvlRatio", "blockPvpSymbols",
  "degenLaneMode", "degenMinTvlUsd", "degenMaxPoolSharePct", "degenGraceMinutes", // 2026-12-27, operator: tunable from the menu
  "runupEntryMode", "runupEntryMinChangePct", "runupEntryBinsBelow", "runupEntryBinsAbove", "runupEntryMaxImpactPct", "runupEntryRangeMode", // 2026-12-28, operator: tunable from the menu
  "sameTokenPoolPreference", // 2026-12-28, operator: highest fee tier among one token's pools
  "txFloorScope", // 2026-12-29, operator: the tx/min floor on one token's pools together
  "harvestStraddleDecisionMode", // 2026-12-27, operator: the model may decide a harvest
  "managementIntervalMin", "screeningIntervalMin",
  "tvlFloorExitMode", "tvlFloorExitDistressMode", "tvlFloorExitUsd", "tvlFloorExitMinReadings", "tvlFloorExitMinMinutes",
  "tvlFloorExitLossPct", "tvlFloorExitPriceDropPct", "tvlFloorExitDumpTurnover", "tvlFloorExitDumpPricePct",
  "tvlFloorExitLiquidityMode", "tvlFloorExitLiquidityLeftPct",
  "screeningModel", "managementModel", "generalModel",
];
// Operator-only: set in user-config.json or by their own commands, never from the dashboard's page.
const OPERATOR_ONLY = [
  "trailRereadShadowMode", "graceBackstopStopMode", "graceBackstopStopPct", "redepositBasisMode",
  "flowGuardMode", "flowGuardShadowMode", "exitSwapEarly", "screeningPollerMode", "exitRulesAlwaysOn", "jupiterBuildShadowMode",
  "holdTakeProfitMode", "holdTakeProfitPct", "closeResendEnabled", "closeResendIntervalMs", "postCloseTrackPollSec", "autoSkim", "autoSkimEnabled", "holdThinPoolLimitMode", "harvestStraddleMode",
  "claudeCliFallbackModel",
];

test("writable keys: exactly the menu table's 51, whatever else update_config or user-config.json knows", async () => {
  const C = await import("../settings-command.js");
  const { SETTINGS_HELP } = await import("../settings-help.js");
  const ex = read("../tools/executor.js");
  const map = ex.slice(ex.indexOf("const CONFIG_MAP = {"), ex.indexOf("\n    };", ex.indexOf("const CONFIG_MAP = {")));
  const tunable = [...map.matchAll(/^\s{6}([A-Za-z_]\w*):\s*\[/gm)].map((m) => m[1]);
  const fileKeys = [...read("../config.js").matchAll(/\b(?:u|fresh)\??\.([A-Za-z_]\w*)/g)].map((m) => m[1]);
  assert.ok(tunable.length > 150 && fileKeys.length > 150, `the key lists were read from the source (${tunable.length}, ${fileKeys.length})`);
  const everyKey = new Set([...tunable, ...fileKeys, ...OPERATOR_ONLY, ...Object.keys(SETTINGS_HELP), ...WRITABLE]);
  // 403 is the only answer for a key that is not offered; an offered one gets as far as its `expect`.
  const offered = [...everyKey].filter((key) => C.parseSettingsChange({ key, value: {}, expect: { no: 1 }, actor: "op" }, config).status !== 403);
  assert.deepEqual(offered.sort(), [...WRITABLE].sort());
  assert.deepEqual([...WRITABLE].sort(), menu.allMenuKeys(config).sort(), "the menu's own keys");
  assert.deepEqual([...WRITABLE].sort(), Object.keys(SETTINGS_HELP).sort(), "the help table's keys");
  // …and each of them is a key update_config writes under that very name.
  for (const key of WRITABLE) assert.ok(tunable.includes(key), `${key} is in update_config's map`);
});

test("operator-only keys are refused over HTTP (403, nothing written), also in another letter case", async () => {
  const before = fs.readFileSync(USER_CONFIG, "utf8");
  for (const key of [...OPERATOR_ONLY, "MAXPOSITIONS", "maxpositions", "SolMode"]) {
    for (const value of ["enforce", "off", 1, true]) {
      const r = await post({ key, value, expect: null, actor: "op" });
      assert.equal(r.status, 403, `${key}=${value}: ${r.text}`);
    }
  }
  assert.equal(fs.readFileSync(USER_CONFIG, "utf8"), before);
});

test("every choice the menu offers is accepted with its exact value; nothing else is", async () => {
  const C = await import("../settings-command.js");
  const { SETTINGS_HELP } = await import("../settings-help.js");
  const choiceKeys = WRITABLE.filter((k) => SETTINGS_HELP[k].kind === "choice");
  assert.ok(choiceKeys.length >= 8);
  for (const key of choiceKeys) {
    const item = C.buildSettingsDoc(config).items.find((i) => i.key === key);
    const ask = (value) => C.parseSettingsChange({ key, value, expect: item.stored, actor: "op" }, config);
    for (const c of SETTINGS_HELP[key].choices) {
      const p = ask(c);
      assert.equal(p.ok, true, `${key}=${c}: ${p.error}`);
      assert.equal(p.value, c);
      for (const bad of [c.toUpperCase(), ` ${c}`, `${c} `, `${c}x`]) {
        if (bad !== c) assert.equal(ask(bad).status, 400, `${key}=${JSON.stringify(bad)}`);
      }
    }
    for (const bad of ["", "cancel", "off ", "enforced", "openai/gpt-x", "claude-cli/opus", null, 1, true, ["off"]]) {
      if (!SETTINGS_HELP[key].choices.includes(bad)) assert.equal(ask(bad).status, 400, `${key}=${JSON.stringify(bad)}`);
    }
  }
});

test("LLM models: a change through HTTP, from one of the choices and from a custom stored id", async () => {
  const keep = config.llm.screeningModel;
  try {
    config.llm.screeningModel = "claude-cli/claude-opus-5-6";
    const a = await post({ key: "screeningModel", value: "claude-cli/claude-sonnet-5-6", expect: "claude-cli/claude-opus-5-6", actor: "op" });
    assert.equal(a.status, 200, a.text);
    assert.equal(a.json.from, "claude-cli/claude-opus-5-6");
    assert.equal(a.json.to, "claude-cli/claude-sonnet-5-6");
    assert.equal(config.llm.screeningModel, "claude-cli/claude-sonnet-5-6", "live");
    assert.equal(JSON.parse(fs.readFileSync(USER_CONFIG, "utf8")).screeningModel, "claude-cli/claude-sonnet-5-6", "persisted");
    // A stored id outside the choices (OpenRouter, a legacy alias) can be replaced, never set.
    config.llm.screeningModel = "google/gemini-3.7-flash";
    fs.writeFileSync(USER_CONFIG, JSON.stringify({ ...JSON.parse(fs.readFileSync(USER_CONFIG, "utf8")), screeningModel: "google/gemini-3.7-flash" }, null, 2)); // and the file, as a real one would
    const set = await post({ key: "screeningModel", value: "google/gemini-3.7-flash", expect: "google/gemini-3.7-flash", actor: "op" });
    assert.equal(set.status, 400, "a custom id is not selectable");
    const b = await post({ key: "screeningModel", value: "claude-cli/claude-haiku-5-5", expect: "google/gemini-3.7-flash", actor: "op" });
    assert.equal(b.status, 200, b.text);
    assert.equal(b.json.from, "google/gemini-3.7-flash");
    const stale = await post({ key: "screeningModel", value: "claude-cli/claude-opus-5-6", expect: "google/gemini-3.7-flash", actor: "op" });
    assert.equal(stale.status, 409, "changed meanwhile");
    // A value GET withholds (no provider prefix) cannot be changed here, and is not echoed.
    config.llm.screeningModel = "sk-Looks-Like-A-Key";
    const hid = await post({ key: "screeningModel", value: "claude-cli/claude-opus-5-6", expect: null, actor: "op" });
    assert.equal(hid.status, 409);
    assert.doesNotMatch(hid.text, /sk-Looks/);
  } finally {
    config.llm.screeningModel = keep;
  }
});

test("a change takes no busy flag and starts no wallet activity (D9: as Telegram /settings, also while a cycle runs)", () => {
  const idx = read("../index.js");
  const h = idx.slice(idx.indexOf("export async function handleCommandSettingsChange"), idx.indexOf("// The command server's request handler"));
  assert.ok(h.length > 1000);
  assert.doesNotMatch(h, /Busy|\bbusy\b|\.take\(|withActivity|beginActivity/);
  // From the drain check to update_config there is no await, so a shutdown cannot start in between.
  const span = h.slice(h.indexOf("if (isDraining())"), h.indexOf('await executeTool("update_config"'));
  assert.ok(span.length > 500);
  assert.doesNotMatch(span, /\bawait\b/);
});

test("source: the handler goes through parseSettingsChange → backup → update_config; no direct config write", () => {
  const idx = read("../index.js");
  const h = idx.slice(idx.indexOf("export async function handleCommandSettingsChange"), idx.indexOf("// The command server's request handler"));
  const order = ["commandTokenMatches", "readCommandBody", "isDraining()", "_settingsChangeInFlight", "parseSettingsChange(body, config)", "backupUserConfig(", "executeTool(\"update_config\""].map((s) => h.indexOf(s));
  assert.ok(order.every((x, i) => x > 0 && (i === 0 || x > order[i - 1])), `order ${order}`);
  assert.doesNotMatch(h, /writeFileSync|writeUserConfigAtomic|config\.\w+\s*=[^=]/, "no direct write; update_config persists");
  assert.match(h, /reason: "dashboard settings page"/);
  assert.match(h, /const cronRestarted = SETTINGS_INTERVAL_KEYS\.has\(p\.key\) && cronStarted;/);
  assert.match(h, /cron_restarted: cronRestarted/);
  const ex = read("../tools/executor.js");
  assert.doesNotMatch(ex, /fs\.writeFileSync\(USER_CONFIG_PATH/);
  assert.match(ex, /writeUserConfigAtomic\(USER_CONFIG_PATH, userConfig\)/);
});

// ── user-config-io.js ─────────────────────────────────────────────────────────────────
test("backups and a leftover temp file (copies of a file that can hold secrets) are ignored by git", () => {
  const ignore = read("../.gitignore").split("\n");
  assert.ok(ignore.includes("config-backups/"));
  assert.ok(ignore.includes(".user-config.json.*.tmp"));
});

test("writeUserConfigAtomic: keeps the mode, leaves no temp file, replaces a symlink instead of writing through it", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ucio-"));
  test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const f = path.join(dir, "user-config.json");
  io.writeUserConfigAtomic(f, { a: 1 });
  assert.equal(fs.statSync(f).mode & 0o777, 0o600, "a new file is 0600");
  fs.chmodSync(f, 0o640);
  io.writeUserConfigAtomic(f, { a: 2 });
  assert.equal(fs.statSync(f).mode & 0o777, 0o640, "the existing mode is kept");
  assert.deepEqual(JSON.parse(fs.readFileSync(f, "utf8")), { a: 2 });
  const victim = path.join(dir, "victim.txt");
  fs.writeFileSync(victim, "untouched");
  fs.unlinkSync(f);
  fs.symlinkSync(victim, f);
  io.writeUserConfigAtomic(f, { a: 3 });
  assert.equal(fs.readFileSync(victim, "utf8"), "untouched");
  assert.equal(fs.lstatSync(f).isSymbolicLink(), false);
  assert.deepEqual(fs.readdirSync(dir).filter((x) => x.endsWith(".tmp")), []);
});

test("backupUserConfig: 0600 copies, newest 50 kept, null without a file, throws when it cannot write", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ucbk-"));
  test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const f = path.join(dir, "user-config.json");
  const bdir = path.join(dir, "config-backups");
  assert.equal(io.backupUserConfig(f, bdir), null);
  fs.writeFileSync(f, '{"x":1}');
  const t0 = Date.parse("2026-12-01T00:00:00Z");
  for (let i = 0; i < 55; i++) {
    fs.writeFileSync(f, JSON.stringify({ x: i })); // a new content each time (identical copies are not repeated)
    io.backupUserConfig(f, bdir, { now: new Date(t0 + i * 1000) });
  }
  const left = fs.readdirSync(bdir).sort();
  assert.equal(left.length, 50);
  assert.match(left[0], /^user-config\.20261201T000005000Z\./, "the 5 oldest were pruned");
  assert.equal(fs.statSync(bdir).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(bdir, left[0])).mode & 0o777, 0o600);
  // The same content as the newest backup: no new file.
  const n = fs.readdirSync(bdir).length;
  const again = io.backupUserConfig(f, bdir, { now: new Date(t0 + 99_000) });
  assert.equal(fs.readdirSync(bdir).length, n);
  assert.equal(path.basename(again.path), left.at(-1));
  assert.equal(again.reused, true);
  fs.writeFileSync(path.join(dir, "file-not-dir"), "");
  assert.throws(() => io.backupUserConfig(f, path.join(dir, "file-not-dir", "sub")));
});
