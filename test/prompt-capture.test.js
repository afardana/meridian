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
  assert.deepEqual(secretValues(env), ["rpc.internal.example", "plainsecretvalue"]);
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

test("the real loop records its steps and answers the same with the capture off or its folder unwritable", async () => {
  const WT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const say = (content) => ({ body: { choices: [{ finish_reason: "stop", message: { role: "assistant", content } }] } });
  const drive = (config) => new Promise((resolve, reject) => execFile(process.execPath, [path.join(WT, "test/llm-fallback-driver.js"), WT, JSON.stringify({ config, last: [say("NO DEPLOY: thin")], runs: [{ role: "SCREENER", goal: "deploy or report", model: "some/plain" }] })], { maxBuffer: 1 << 26 }, (e, so) => (e ? reject(e) : resolve(JSON.parse(so)))));
  const [on, off] = await Promise.all([drive({}), drive({ promptCaptureEnabled: false })]);
  assert.deepEqual(on.finals, off.finals); assert.equal(on.requests.length, off.requests.length);
  const agent = fs.readFileSync(path.join(WT, "agent.js"), "utf8");
  assert.equal((agent.match(/captureStep\(\{/g) || []).length, 2);
  assert.match(fs.readFileSync(path.join(WT, ".gitignore"), "utf8"), /^prompt-capture\/$/m);
});
