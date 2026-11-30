import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import {
  parseTelegramEnvText,
  resolveTelegramConfig,
  describeTelegramConfig,
  DEFAULT_ENV_PATH,
} from "../scripts/watchdog-env.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, "..");

// Throwaway fake values only.
const FILE_TOKEN = "111111:test-token-from-file";
const FILE_CHAT = "-100222333";
const ENV_TOKEN = "999999:test-token-from-env";
const ENV_CHAT = "-100999888";

const OTHER_VALUES = [
  "fake-wallet-key-NOT-REAL-abc",
  "fake-pem-body-line-one",
  "abc-something-inside-pem",
  "333333:test-token-old-inside-pem",
  "444444:test-token-old-plain",
  "-100555666",
  "fake-rpc-url-value",
  "777777:test-token-inside-pem",
];

const FIXTURE = [
  "# Envrypt managed environment file.",
  "",
  "WALLET_PRIVATE_KEY=fake-wallet-key-NOT-REAL-abc",
  'GMGN_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----',
  "fake-pem-body-line-one",
  "SOMETHING=abc-something-inside-pem",
  "TELEGRAM_BOT_TOKEN_OLD=333333:test-token-old-inside-pem",
  "TELEGRAM_BOT_TOKEN=777777:test-token-inside-pem",
  '-----END PRIVATE KEY-----"',
  "RPC_URL=fake-rpc-url-value",
  "TELEGRAM_BOT_TOKEN_OLD=444444:test-token-old-plain",
  "XTELEGRAM_CHAT_ID=-100555666",
  `TELEGRAM_BOT_TOKEN="${FILE_TOKEN}"\r`,
  `TELEGRAM_CHAT_ID=${FILE_CHAT}\r`,
  "",
].join("\n");

function tmpEnv(content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "watchdog-env-"));
  const p = path.join(dir, ".env");
  if (content != null) fs.writeFileSync(p, content);
  return p;
}

test("default .env path is the repo root next to package.json", () => {
  assert.equal(DEFAULT_ENV_PATH, path.join(REPO, ".env"));
  assert.ok(fs.existsSync(path.join(path.dirname(DEFAULT_ENV_PATH), "package.json")));
});

test("fixture: only the two keys come back, nothing else from the file anywhere", () => {
  const r = parseTelegramEnvText(FIXTURE);
  assert.deepEqual(Object.keys(r.values).sort(), ["TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID"]);
  assert.equal(r.values.TELEGRAM_BOT_TOKEN, FILE_TOKEN); // quotes and \r stripped
  assert.equal(r.values.TELEGRAM_CHAT_ID, FILE_CHAT);
  const blob = JSON.stringify(r);
  for (const v of OTHER_VALUES) assert.ok(!blob.includes(v), `leaked ${v}`);
  assert.ok(!blob.includes("BEGIN PRIVATE KEY"));
  assert.ok(!blob.includes("WALLET_PRIVATE_KEY"));

  const p = tmpEnv(FIXTURE);
  const cfg = resolveTelegramConfig({ envPath: p, env: {} });
  const all = JSON.stringify(cfg);
  for (const v of OTHER_VALUES) assert.ok(!all.includes(v), `leaked ${v}`);
  assert.equal(cfg.botToken, FILE_TOKEN);
  assert.equal(cfg.chatId, FILE_CHAT);
});

test("a key line inside another key's multi-line quoted value is not taken", () => {
  const text = 'GMGN_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----\nTELEGRAM_BOT_TOKEN=777777:test-token-inside-pem\n-----END PRIVATE KEY-----"\n';
  assert.equal(parseTelegramEnvText(text).values.TELEGRAM_BOT_TOKEN, null);
  // single and backtick quotes, and an escaped quote that does not close
  const t2 = "A='x\nTELEGRAM_CHAT_ID=-1001\n'\nB=`y\\`\nTELEGRAM_CHAT_ID=-1002\n`\n";
  assert.equal(parseTelegramEnvText(t2).values.TELEGRAM_CHAT_ID, null);
  // a quoted value closed on its own line does not swallow the next lines
  const t3 = 'A="closed"\nTELEGRAM_CHAT_ID=-1003\n';
  assert.equal(parseTelegramEnvText(t3).values.TELEGRAM_CHAT_ID, "-1003");
});

test("prefix / suffix key names are not taken", () => {
  const r = parseTelegramEnvText("TELEGRAM_BOT_TOKEN_OLD=1:test-token-a\nXTELEGRAM_CHAT_ID=-1\nTELEGRAM_CHAT_ID_2=-2\n");
  assert.deepEqual(r.values, { TELEGRAM_BOT_TOKEN: null, TELEGRAM_CHAT_ID: null });
});

test("duplicate lines: the last one wins (dotenv's rule)", () => {
  const r = parseTelegramEnvText("TELEGRAM_CHAT_ID=-1001\nTELEGRAM_CHAT_ID=-1002\n");
  assert.equal(r.values.TELEGRAM_CHAT_ID, "-1002");
});

test("spaces around '=' and leading whitespace are trimmed; 'export ' prefix accepted", () => {
  assert.equal(parseTelegramEnvText("TELEGRAM_CHAT_ID = -1001\n").values.TELEGRAM_CHAT_ID, "-1001");
  assert.equal(parseTelegramEnvText("   TELEGRAM_CHAT_ID=-1001  \n").values.TELEGRAM_CHAT_ID, "-1001");
  assert.equal(parseTelegramEnvText("export TELEGRAM_BOT_TOKEN=5:test-token-123\n").values.TELEGRAM_BOT_TOKEN, "5:test-token-123");
  // only lowercase 'export' (shell keyword), not other prefixes
  assert.equal(parseTelegramEnvText("EXPORT TELEGRAM_CHAT_ID=-1001\n").values.TELEGRAM_CHAT_ID, null);
  assert.equal(parseTelegramEnvText("set TELEGRAM_CHAT_ID=-1001\n").values.TELEGRAM_CHAT_ID, null);
});

test("quotes: one matching pair stripped; mismatched or unclosed quotes are not usable", () => {
  assert.equal(parseTelegramEnvText("TELEGRAM_CHAT_ID='-1001'\n").values.TELEGRAM_CHAT_ID, "-1001");
  assert.equal(parseTelegramEnvText('TELEGRAM_CHAT_ID="-1001" # comment\n').values.TELEGRAM_CHAT_ID, "-1001");
  assert.equal(parseTelegramEnvText("TELEGRAM_CHAT_ID=-1001 # comment\n").values.TELEGRAM_CHAT_ID, "-1001");
  const r = parseTelegramEnvText("TELEGRAM_CHAT_ID=\"-1001'\n");
  assert.equal(r.values.TELEGRAM_CHAT_ID, null);
  assert.equal(r.issues[0].key, "TELEGRAM_CHAT_ID");
});

test("an envcrypt '# encrypted' value is not used; the key is named, the value never", () => {
  const text = "# encrypted\nTELEGRAM_BOT_TOKEN=ZmFrZS1lbmNyeXB0ZWQ=\nTELEGRAM_CHAT_ID=-1001\n";
  const r = parseTelegramEnvText(text);
  assert.equal(r.values.TELEGRAM_BOT_TOKEN, null);
  assert.deepEqual(r.issues.map((i) => i.key), ["TELEGRAM_BOT_TOKEN"]);
  const cfg = resolveTelegramConfig({ envPath: tmpEnv(text), env: { TELEGRAM_BOT_TOKEN: ENV_TOKEN } });
  assert.equal(cfg.botToken, ENV_TOKEN); // fallback to the environment
  assert.equal(cfg.chatId, "-1001");
  assert.ok(cfg.messages.some((m) => m.includes("TELEGRAM_BOT_TOKEN") && m.includes("encrypted")));
  assert.ok(!JSON.stringify(cfg.messages).includes("ZmFrZS1lbmNyeXB0ZWQ="));
  // a blank line between marker and key resets the marker (envcrypt's rule)
  assert.equal(parseTelegramEnvText("# encrypted\n\nTELEGRAM_CHAT_ID=-1001\n").values.TELEGRAM_CHAT_ID, "-1001");
});

test("garbage that does not look like a Telegram setting is not used", () => {
  const cfg = resolveTelegramConfig({ envPath: tmpEnv("TELEGRAM_BOT_TOKEN=not a token\n"), env: {} });
  assert.equal(cfg.botToken, null);
  assert.ok(cfg.messages.some((m) => m.includes("TELEGRAM_BOT_TOKEN")));
  assert.ok(!cfg.messages.join(" ").includes("not a token"));
});

test("precedence: the .env value wins over the environment", () => {
  const p = tmpEnv(`TELEGRAM_BOT_TOKEN=${FILE_TOKEN}\nTELEGRAM_CHAT_ID=${FILE_CHAT}\n`);
  const cfg = resolveTelegramConfig({ envPath: p, env: { TELEGRAM_BOT_TOKEN: ENV_TOKEN, TELEGRAM_CHAT_ID: ENV_CHAT } });
  assert.equal(cfg.botToken, FILE_TOKEN);
  assert.equal(cfg.chatId, FILE_CHAT);
  assert.deepEqual(cfg.sources, { TELEGRAM_BOT_TOKEN: "env_file", TELEGRAM_CHAT_ID: "env_file" });
  assert.equal(describeTelegramConfig(cfg), "Telegram: configured (from .env)");
});

test("fallback to the environment: missing file, unreadable file, key absent, empty value", () => {
  const env = { TELEGRAM_BOT_TOKEN: ENV_TOKEN, TELEGRAM_CHAT_ID: ENV_CHAT, WALLET_PRIVATE_KEY: "fake-wallet-key-NOT-REAL-abc" };

  const missing = resolveTelegramConfig({ envPath: tmpEnv(null), env });
  assert.equal(missing.botToken, ENV_TOKEN);
  assert.equal(missing.chatId, ENV_CHAT);
  assert.equal(describeTelegramConfig(missing), "Telegram: configured (from environment)");
  assert.equal(missing.messages.length, 1);
  assert.match(missing.messages[0], /could not read .*\.env \(ENOENT\)/);

  const unreadable = resolveTelegramConfig({
    envPath: "/x/.env", env,
    readFile: () => { throw Object.assign(new Error("EACCES: permission denied, open '/x/.env' secret-ish detail"), { code: "EACCES" }); },
  });
  assert.equal(unreadable.botToken, ENV_TOKEN);
  assert.equal(unreadable.messages[0], "could not read /x/.env (EACCES) — Telegram settings from the environment");

  const absent = resolveTelegramConfig({ envPath: tmpEnv("RPC_URL=fake-rpc-url-value\n"), env });
  assert.equal(absent.botToken, ENV_TOKEN);
  assert.deepEqual(absent.messages, []);

  const empty = resolveTelegramConfig({ envPath: tmpEnv('TELEGRAM_BOT_TOKEN=\nTELEGRAM_CHAT_ID=""\n'), env });
  assert.equal(empty.botToken, ENV_TOKEN);
  assert.equal(empty.chatId, ENV_CHAT);

  const mixed = resolveTelegramConfig({ envPath: tmpEnv(`TELEGRAM_CHAT_ID=${FILE_CHAT}\n`), env });
  assert.equal(mixed.botToken, ENV_TOKEN);
  assert.equal(mixed.chatId, FILE_CHAT);
  assert.equal(describeTelegramConfig(mixed), "Telegram: configured (from .env and environment)");

  for (const c of [missing, unreadable, absent, empty, mixed]) {
    assert.ok(!JSON.stringify(c).includes("fake-wallet-key-NOT-REAL-abc"));
  }
});

test("nothing anywhere: not configured, no throw", () => {
  const cfg = resolveTelegramConfig({ envPath: tmpEnv(null), env: {} });
  assert.equal(cfg.botToken, null);
  assert.equal(describeTelegramConfig(cfg), "Telegram: not configured");
  assert.doesNotThrow(() => resolveTelegramConfig({ envPath: tmpEnv(null), env: undefined, readFile: () => { throw "boom"; } }));
});

test("source: the watchdog and its env module load no dotenv / envcrypt and never touch the wallet key", () => {
  for (const f of ["scripts/watchdog.js", "scripts/watchdog-env.js"]) {
    const src = fs.readFileSync(path.join(REPO, f), "utf8");
    assert.ok(!/from\s+['"]dotenv['"]|require\(\s*['"]dotenv['"]|import\(\s*['"]dotenv/.test(src), `${f} imports dotenv`);
    assert.ok(!/envcrypt/.test(src.replace(/^\s*\/\/.*$/gm, "")), `${f} references envcrypt`);
    assert.ok(!src.includes("process.env.WALLET_PRIVATE_KEY"), `${f} reads the wallet key`);
    assert.ok(!/process\.env\.TELEGRAM_\w+\s*=[^=]/.test(src), `${f} writes a Telegram value into process.env`);
  }
  const wd = fs.readFileSync(path.join(REPO, "scripts/watchdog.js"), "utf8");
  assert.ok(!/process\.env\.TELEGRAM_/.test(wd), "watchdog still reads Telegram settings from process.env directly");
});
