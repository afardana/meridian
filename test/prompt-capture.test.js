// prompt-capture.js: bounded, masked, and never in the caller's way.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createPromptCapture, maskText, secretValues, CAPTURE_LIMITS } from "../prompt-capture.js";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "capture-"));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));
let n = 0;
const NOW = Date.parse("2026-12-29T10:00:00Z");
const make = (over = {}) => { const dir = path.join(TMP, `d${++n}`); const warns = []; return { dir, warns, c: createPromptCapture({ enabled: () => true, dir, env: {}, now: () => NOW, version: () => "abc1234", warn: (m) => warns.push(m), ...over }) }; };
const lines = (dir, day = "2026-12-29") => fs.readFileSync(path.join(dir, `${day}.jsonl`), "utf8").trim().split("\n").map((l) => JSON.parse(l));

test("a loop: each step carries only what is new, tools once, file 0600 in a 0700 folder", async () => {
  const { dir, c } = make();
  const step = c.loop({ role: "SCREENER", id: "L1" });
  const messages = [{ role: "system", content: "S" }, { role: "user", content: "G" }];
  const tools = [{ type: "function", function: { name: "deploy_position" } }];
  const call = { role: "assistant", content: null, tool_calls: [{ id: "1", function: { name: "deploy_position", arguments: "{}" } }] };
  step({ step: 0, model: "gateway/default", messages, tools, answer: call });
  messages.push(call, { role: "tool", tool_call_id: "1", content: "{\"blocked\":true}" });
  step({ step: 1, model: "gateway/default", messages, tools, answer: { content: "NO DEPLOY" } });
  messages[1].content = "edited later";
  await c.idle();
  const [t, a, b] = lines(dir);
  assert.deepEqual([t.kind, t.tools[0].function.name, a.tools === t.hash, b.tools === t.hash, lines(dir).length], ["tools", "deploy_position", true, true, 3]);
  assert.deepEqual([a.loop, a.role, a.step, a.from, a.messages.map((m) => m.content), a.answer.tool_calls[0].name, a.code], ["L1", "SCREENER", 0, 0, ["S", "G"], "deploy_position", "abc1234"]);
  assert.deepEqual([b.from, b.messages.length, b.answer.content], [2, 2, "NO DEPLOY"]);
  assert.equal(fs.statSync(path.join(dir, "2026-12-29.jsonl")).mode & 0o777, 0o600);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
});

test("masking: URLs, tokens, keys, IPs, the environment's secrets and hosts, private names; also in tool results", async () => {
  const key58 = "5".repeat(88), bytes = `[${Array(64).fill(17).join(", ")}]`;
  const env = { MY_API_KEY: "plainsecretvalue", RPC_URL: "https://rpc.internal.example/?k=1", SHORT_KEY: "abc", PATH: "/usr/local/bin" };
  assert.deepEqual(secretValues(env), ["rpc.internal.example", "plainsecretvalue", "internal.example"]);
  const dirty = `see https://a.b/c?api-key=zzz and rpc.internal.example, plainsecretvalue, Bearer abcdefgh12345, sk-ant-abcdefghijklmnop, 123456789:${"A".repeat(35)}, ${key58}, ${bytes}, 10.1.2.3:80, real-model-id end`;
  const { dir, c } = make({ env, privateNames: () => ["real-model-id", null] });
  c.capture({ role: "GENERAL", model: "x", messages: [{ role: "tool", content: dirty }], answer: { content: dirty } });
  await c.idle();
  const raw = fs.readFileSync(path.join(dir, "2026-12-29.jsonl"), "utf8");
  for (const s of ["a.b/c", "zzz", "rpc.internal", "plainsecret", "abcdefgh12345", "sk-ant", "AAAAA", key58, "17, 17", "10.1.2.3", "real-model-id"]) assert.ok(!raw.includes(s), s);
  assert.match(raw, /see <url> and <secret>/); assert.match(raw, / end"/);
  const plain = "pool ATe287quS14THv5SjdCbXvBhNaPHepoytjdhHCJJ8Syd tvl=$21,300 bins [60, 69]";
  assert.equal(maskText(plain), plain, "addresses and figures stay");
});

test("the gateway's host, domain, port and model id, the RPC URL and every key, in any shape and letter case", async () => {
  const env = {
    LLM_FALLBACK_BASE_URL: "https://api.gw-corp.example:8443/openai/v1", LLM_FALLBACK_API_KEY: "gwk-Zz19", RPC_URL: "https://mainnet.rpc-prov.example/?api-key=1f2e3d4c-aaaa&rebate-address=Wal",
    PNL_RPC_URL: "wss://user:pa55word@ws.rpc-prov.example/abcdefghijklmnopqrst", TELEGRAM_BOT_TOKEN: "tok-short", PGPASSWORD: "pg-pass-1", CLAUDE_CODE_OAUTH_TOKEN: "oat_abc.def-123",
  };
  const { dir, c } = make({ env, privateNames: () => ["gwvendor/Big-Model-9"] });
  const bad = ["api.gw-corp.example", "API.GW-CORP.EXAMPLE:8443", "gw-corp.example", "gwk-Zz19", "https://api.gw-corp.example:8443/openai/v1/chat", "mainnet.rpc-prov.example/?api-key=1f2e3d4c-aaaa", "1f2e3d4c-aaaa", "pa55word", "abcdefghijklmnopqrst", "tok-short", "pg-pass-1", "oat_abc.def-123", "GWVENDOR/big-model-9", "big-model-9"];
  const text = `${bad.join(" | ")} apiKey: "fresh-key-77" {"gmgnApiKey":"json-key-88"} password=hunter2222`;
  c.capture({ role: "GENERAL", model: "gateway/default", messages: [{ role: "user", content: text }, { role: "assistant", content: null, tool_calls: [{ function: { name: "update_config", arguments: JSON.stringify({ changes: { gmgnApiKey: "json-key-99", note: text } }) } }] }], tools: [{ function: { name: "t", description: text } }], answer: { content: text, tool_calls: [{ function: { name: "t", arguments: text } }] } });
  await c.idle();
  assert.equal(c.stats.failed, 0);
  const raw = fs.readFileSync(path.join(dir, "2026-12-29.jsonl"), "utf8").toLowerCase();
  for (const s of [...bad, "fresh-key-77", "json-key-88", "json-key-99", "hunter2222", "8443"]) assert.ok(!raw.includes(s.toLowerCase()), s);
  for (const l of raw.trim().split("\n")) JSON.parse(l);
});

test("no shape of a host, address, model name or key slips through; data the replay needs stays", () => {
  const ids = ["gwvendor/Big-Model-9"];
  const gone = {
    "2001:db8:85a3::8a2e:370:7334": "addr 2001:db8:85a3::8a2e:370:7334 up", "fe80::1": "[fe80::1]:8080", "::1": "on ::1 now", "::ffff:10.1.2.3": "x ::ffff:10.1.2.3",
    "gw.corp-name.co.id": "connect to gw.corp-name.co.id failed", "llm.corp-name.internal": "ENOTFOUND llm.corp-name.internal", "corp-name.com": "(corp-name.com)", "proxy.box:8443": "at proxy.box:8443", "localhost:4000": "localhost:4000/v1", "svc.pump.fun": "svc.pump.fun",
    "big_model_9": "big_model_9", "BigModel9": "use BigModel9", "big model 9": "big model 9 is", "gwvendor.big.model.9": "gwvendor.big.model.9", "GWVENDOR big-model/9": "GWVENDOR big-model/9",
    "abcd-1234": "api_key is abcd-1234", "zq81kk": "my API key was zq81kk", "hunter2": "the password is: hunter2", "k9k9k9": "set api-key to k9k9k9", "mm77mm": "secret => mm77mm", "word1": "private key is `word1 ", "p4p4": 'the bot token = "p4p4"',
  };
  for (const [s, text] of Object.entries(gone)) { const m = maskText(text, [], ids); assert.ok(!m.toLowerCase().includes(s.toLowerCase()), `${text} → ${m}`); }
  const plain = "launchpad=pump.fun at 12:34:56 WIB 2026-12-29T10:00:00Z tvl=$21,300 vol 1.5x config.screening.minTvl prompt.js bins 60:69 a: b :: c Volatility: 2.4 e.g. api key is";
  assert.equal(maskText(plain, [], ids), plain);
});

test("no text makes the masking slow: it runs on the bot's own thread", () => {
  for (const unit of ["a", "a-", "a.", "a:", "a_", "1.", "f:", "a.b-", "key ", "api_key ", "eyJ", "x.com."]) {
    const text = unit.repeat(Math.ceil(200_000 / unit.length)), t0 = performance.now();
    maskText(text, ["plainsecretvalue"], ["gwvendor/Big-Model-9"]);
    assert.ok(performance.now() - t0 < 1500, `${unit}: ${Math.round(performance.now() - t0)} ms`);
  }
});

test("bounded in total: the folder never exceeds totalBytes, the oldest files go; an old file's mode is corrected", async () => {
  const { dir, c } = make({ limits: { ...CAPTURE_LIMITS, dayBytes: 1000, totalBytes: 3000 } });
  fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
  for (const d of ["20", "21", "22", "27", "28"]) fs.writeFileSync(path.join(dir, `2026-12-${d}.jsonl`), "x".repeat(900));
  fs.writeFileSync(path.join(dir, "2026-12-29.jsonl"), "", { mode: 0o644 });
  for (let i = 0; i < 20; i++) c.capture({ messages: [{ content: "y".repeat(200) }], answer: null });
  await c.idle();
  assert.deepEqual(fs.readdirSync(dir).sort(), ["2026-12-27.jsonl", "2026-12-28.jsonl", "2026-12-29.jsonl"]);
  assert.ok(fs.readdirSync(dir).reduce((n, f) => n + fs.statSync(path.join(dir, f)).size, 0) <= 3000);
  assert.deepEqual([fs.statSync(dir).mode & 0o777, fs.statSync(path.join(dir, "2026-12-29.jsonl")).mode & 0o777], [0o700, 0o600]);
});

test("off: nothing is written or created", async () => {
  const { dir, c } = make({ enabled: () => false });
  c.capture({ messages: [], answer: null }); await c.idle();
  assert.equal(fs.existsSync(dir), false);
});

test("bounds: queue, line, day; what does not fit is dropped and said once", async () => {
  const q = make({ limits: { ...CAPTURE_LIMITS, queueLines: 5 } });
  for (let i = 0; i < 50; i++) q.c.capture({ messages: [{ content: "x" }], answer: null });
  await q.c.idle();
  assert.deepEqual([q.c.stats.written, q.c.stats.dropped, q.warns.length], [5, 45, 1]);
  const chars = make({ limits: { ...CAPTURE_LIMITS, queueChars: 100 } });
  for (let i = 0; i < 3; i++) chars.c.capture({ messages: [{ content: "x".repeat(60) }], answer: null });
  await chars.c.idle(); chars.c.capture({ messages: [{ content: "x".repeat(60) }], answer: null }); await chars.c.idle();
  assert.deepEqual([chars.c.stats.written, chars.c.stats.dropped], [2, 2], "the room comes back once written");
  const day = make({ limits: { ...CAPTURE_LIMITS, dayBytes: 2000, lineBytes: 1000 } });
  for (let i = 0; i < 30; i++) { day.c.capture({ messages: [{ content: "y".repeat(300) }], answer: null }); await day.c.idle(); }
  day.c.capture({ messages: [{ content: "y".repeat(3000) }], answer: null }); await day.c.idle();
  assert.ok(fs.statSync(path.join(day.dir, "2026-12-29.jsonl")).size <= 2000);
  assert.ok(day.c.stats.dropped > 20);
  const long = make();
  long.c.capture({ messages: [{ content: "z".repeat(CAPTURE_LIMITS.textChars + 5) }], answer: null }); await long.c.idle();
  assert.match(lines(long.dir)[0].messages[0].content, /…\[cut, 200005 characters\]$/);
});

test("retention: files older than 60 days go, others and foreign names stay", async () => {
  const { dir, c } = make();
  fs.mkdirSync(dir, { recursive: true });
  for (const f of ["2026-10-29.jsonl", "2026-10-30.jsonl", "2026-12-01.jsonl", "notes.txt"]) fs.writeFileSync(path.join(dir, f), "");
  c.capture({ messages: [], answer: null }); await c.idle();
  assert.deepEqual(fs.readdirSync(dir).sort(), ["2026-10-30.jsonl", "2026-12-01.jsonl", "2026-12-29.jsonl", "notes.txt"]);
});

test("failure isolation: a dead or hanging disk, odd records and a throwing log never reach the caller", async () => {
  const dead = make({ io: { ...fs.promises, mkdir: async () => { throw Object.assign(new Error("full"), { code: "ENOSPC" }); } }, warn: () => { throw new Error("log"); } });
  dead.c.capture({ messages: [], answer: null }); await dead.c.idle();
  assert.equal(dead.c.stats.failed, 1);
  const hang = make({ io: { ...fs.promises, mkdir: () => new Promise(() => {}) } });
  const t0 = performance.now();
  for (let i = 0; i < 1000; i++) hang.c.capture({ messages: [{ content: "x".repeat(35_000) }], answer: null });
  assert.ok(performance.now() - t0 < 200, "the caller only queues");
  assert.equal(hang.c.stats.queued, CAPTURE_LIMITS.queueLines);
  const odd = make();
  const loop = odd.c.loop({ role: "X" });
  const cyclic = {}; cyclic.self = cyclic;
  for (const r of [{ messages: null }, { messages: [null] }, { messages: "x", answer: 5 }, { messages: [{ content: cyclic }], answer: null }, {}]) assert.doesNotThrow(() => loop(r));
  assert.doesNotThrow(() => odd.c.capture(null));
  odd.c.capture({ role: "after", messages: [], answer: null });
  await odd.c.idle();
  assert.equal(lines(odd.dir).at(-1).role, "after", "a bad record does not stop the next one");
});

test("the real loop: a gateway run leaves a 0600 file in the data directory with neither its host, key nor model id; a full or stuck disk costs no time", async () => {
  const WT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const say = (content) => ({ body: { choices: [{ finish_reason: "stop", message: { role: "assistant", content } }] } });
  const text = "NO DEPLOY: thin, says vendor/secret-model-x at api.gateway.example with gw-secret-key";
  const drive = (config, extra = {}) => new Promise((resolve, reject) => execFile(process.execPath, [path.join(WT, "test/llm-fallback-driver.js"), WT, JSON.stringify({
    gateway: "on", config: { gatewayModel: "vendor/secret-model-x", ...config }, primary: [say(text)], last: [say("never")], capture: true, ...extra,
    runs: [{ role: "SCREENER", goal: "deploy or report", model: "gateway/default" }, { role: "MANAGER", model: "gateway/default", single: { timeoutMs: 9000 } }],
  })], { maxBuffer: 1 << 26 }, (e, so) => (e ? reject(e) : resolve(JSON.parse(so)))));
  const on = await drive({});
  assert.deepEqual([on.capture.name, on.capture.mode, on.capture.dirMode], [`${new Date().toISOString().slice(0, 10)}.jsonl`, 0o600, 0o700]);
  const steps = on.capture.text.trim().split("\n").map((l) => JSON.parse(l)).filter((l) => l.kind === "step");
  assert.deepEqual(steps.map((s) => [s.role, s.model]), [["SCREENER", "gateway/default"], ["MANAGER", "gateway/default"]]);
  assert.doesNotMatch(on.capture.text, /secret-model|gateway\.example|gw-secret-key|127\.0\.0\.1/i);
  assert.match(on.capture.text, /NO DEPLOY: thin/);
  for (const disk of ["full", "stuck"]) {
    const o = await drive({}, { disk });
    assert.deepEqual([o.results, o.finals], [on.results, on.finals], disk);
    assert.ok(o.walls.every((w, i) => w < on.walls[i] + 1000), `${disk}: ${o.walls} against ${on.walls}`);
    assert.equal(o.capture, null, disk);
  }
  const off = await drive({ promptCaptureEnabled: false });
  assert.deepEqual([off.finals, off.capture], [on.finals, null]);
  const agent = fs.readFileSync(path.join(WT, "agent.js"), "utf8");
  assert.equal((agent.match(/captureStep\(\{/g) || []).length, 3); // an answer, no answer, no answer in the time research leaves
  assert.match(fs.readFileSync(path.join(WT, ".gitignore"), "utf8"), /^prompt-capture\/$/m);
});
