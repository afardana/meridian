// Runs agentLoop of the checkout named in argv[2] against two local fake endpoints and a fake
// `claude` binary, and prints what was sent. argv[3] = scenario JSON:
//   { config, gateway: "on" | "off" | "dead" | "half", last: [answers], primary: [answers],
//     runs: [{ goal, role, model, maxOutputTokens?, tools?, history?, single? }],
//     cli: "fail" | "ok" | [raw reply, …], settings?: true }
// run.single = { timeoutMs }: singleCompletion instead of agentLoop. settings: out.settings = the
// rendered LLM settings page and the served settings document.
// cli as a list: the fake `claude` prints these result texts in order (the last one repeats) and its
// stdin is recorded. run.tools = { name: { ms, result } }: the tools are not executed; a toolGate
// answers for them (other names get {}) and out.tools records every start and end.
// Without run.tools the real executor runs (DRY_RUN); sc.state = the state.json it reads.
// sc.primaryRefuses = { field, status, message }: a request that carries the field gets this error
// instead of the next answer. sc.timers = { "90000": 300 }: such a timer fires early. cli "hang": never answers.
// run.research = { candidates: [{ pool, name }], bins, reads: { name: { ms?, hang?, data?, why?, refused? } }, fresh: [{ bin, check }],
// budgetMs, limits }: a session of deploy-research.js with these reads; out.research = [{ record, asked, kept }].
// sc.speed = N: a clock that runs N times faster (timers, Date.now, performance.now), so real limits can be waited for;
// out.walls are then its milliseconds. A cli reply "HANG" never answers.
// An answer is { status?, body?, hang?, hangBody? }; the last one repeats. No live endpoint is used.
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const root = path.resolve(process.argv[2]);
const sc = JSON.parse(process.argv[3]);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "llmfb-"));

const out = { requests: [], waits: [], results: [], finals: [], tools: [], callbacks: [], cliInputs: [], alerts: [], logs: [], walls: [] };
console.error = (...a) => { out.logs.push(a.join(" ")); };

// The loop's own retry waits: recorded, not waited for.
const LOOP_WAITS = new Set([3000, 5000, 6000, 10000, 15000, 30000]);
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...rest) => {
  if (sc.speed) return realSetTimeout(fn, ms / sc.speed, ...rest);
  if (sc.timers?.[ms]) return realSetTimeout(fn, sc.timers[ms], ...rest);
  if (!LOOP_WAITS.has(ms)) return realSetTimeout(fn, ms, ...rest);
  out.waits.push(ms);
  return realSetTimeout(fn, 1, ...rest);
};
let clockShift = 0;
const realNow = Date.now;
const bootAt = realNow(), perfBootAt = performance.now();
const fast = (t, t0) => (sc.speed ? t0 + (t - t0) * sc.speed : t);
Date.now = () => Math.floor(fast(realNow(), bootAt)) + clockShift;
const realPerfNow = performance.now.bind(performance);
performance.now = () => fast(realPerfNow(), perfBootAt) + clockShift; // the breaker's monotonic clock

function serve(name, answers) {
  let n = 0;
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => { raw += d; });
    req.on("end", () => {
      const body = JSON.parse(raw);
      const no = name === "primary" && sc.primaryRefuses && sc.primaryRefuses.field in body ? sc.primaryRefuses : null;
      const a = no ? { status: no.status, body: { error: { message: no.message } } } : answers[Math.min(n++, answers.length - 1)];
      out.requests.push({ to: name, url: req.url, auth: req.headers.authorization, body });
      if (a.hang) return;
      res.writeHead(a.status ?? 200, { "content-type": "application/json", "retry-after-ms": "1" });
      if (a.hangBody) { res.write('{"choices":['); return; }
      res.end(JSON.stringify(a.body));
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

const last = await serve("last", sc.last);
const primary = await serve("primary", sc.primary ?? [{ hang: true }]);
const claude = path.join(dir, "claude");
const reply = path.join(dir, "reply.json");
fs.writeFileSync(reply, JSON.stringify({ type: "result", is_error: false, result: JSON.stringify({ action: "respond", content: "from claude" }) }));
fs.writeFileSync(claude, sc.cli === "ok"
  ? `#!/bin/sh\ncat >/dev/null\ncat '${reply}'\n`
  : sc.cli === "hang" ? "#!/bin/sh\nexec sleep 20\n"
  : "#!/bin/sh\ncat >/dev/null\necho 'scripted cli failure' >&2\nexit 1\n", { mode: 0o755 });
const cliLog = path.join(dir, "cli-inputs.jsonl");
if (Array.isArray(sc.cli)) {
  fs.writeFileSync(cliLog, "");
  fs.writeFileSync(claude, `#!${process.execPath}
const fs = require("fs");
const n = fs.readFileSync(${JSON.stringify(cliLog)}, "utf8").split("\\n").length - 1;
fs.appendFileSync(${JSON.stringify(cliLog)}, JSON.stringify({ args: process.argv.slice(2), stdin: fs.readFileSync(0, "utf8") }) + "\\n");
const replies = ${JSON.stringify(sc.cli)};
const text = replies[Math.min(n, replies.length - 1)];
if (text === "HANG") setTimeout(() => {}, 20000);
else process.stdout.write(JSON.stringify({ type: "result", is_error: false, result: text }));
`);
}

const primaryPort = primary.address().port;
if (sc.gateway === "dead") await new Promise((r) => primary.close(r));
process.env.MERIDIAN_DATA_DIR = path.join(dir, "data");
fs.mkdirSync(process.env.MERIDIAN_DATA_DIR);
fs.writeFileSync(path.join(process.env.MERIDIAN_DATA_DIR, "user-config.json"), JSON.stringify(sc.config ?? {}));
if (sc.state) fs.writeFileSync(path.join(process.env.MERIDIAN_DATA_DIR, "state.json"), JSON.stringify(sc.state));
Object.assign(process.env, {
  PERSIST_BACKEND: "json", DRY_RUN: "true", CLAUDE_CLI_PATH: claude,
  LLM_BASE_URL: `http://127.0.0.1:${last.address().port}/v1`, LLM_API_KEY: "last-key",
});
for (const k of ["LLM_FALLBACK_BASE_URL", "LLM_FALLBACK_API_KEY", "LLM_MODEL", "TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID"]) delete process.env[k];
if (sc.gateway && sc.gateway !== "off") process.env.LLM_FALLBACK_BASE_URL = `http://api.gateway.example:${primaryPort}/v1`;
if (sc.gateway && sc.gateway !== "off" && sc.gateway !== "half") process.env.LLM_FALLBACK_API_KEY = "gw-secret-key";
// The gateway's fake host name resolves to this machine, so a leak of the name would be visible.
const dns = (await import("node:dns")).default;
const realLookup = dns.lookup;
dns.lookup = (host, opts, cb) => {
  if (typeof opts === "function") { cb = opts; opts = {}; }
  if (!String(host).endsWith("gateway.example")) return realLookup(host, opts, cb);
  if (opts?.all) return cb(null, [{ address: "127.0.0.1", family: 4 }]);
  return cb(null, "127.0.0.1", 4);
};

// sc.disk: the capture folder's disk is "full" (ENOSPC) or "stuck" (never answers). sc.capture: out.capture.
if (sc.disk) {
  const real = fs.promises.mkdir;
  fs.promises.mkdir = (p, ...rest) => (!String(p).endsWith("prompt-capture") ? real(p, ...rest)
    : sc.disk === "full" ? Promise.reject(Object.assign(new Error("no space left"), { code: "ENOSPC" })) : new Promise(() => {}));
}
const at = (f) => import(pathToFileURL(path.join(root, f)).href);
const status = await at("llm-status.js");
status.setLlmStatusNotifier((html) => { out.alerts.push(html); });
const { agentLoop, singleCompletion } = await at("agent.js");
/** A research session whose reads and fresh checks are scripted. */
async function sessionOf(spec) {
  if (!spec) return null;
  const { createDeployResearch } = await at("deploy-research.js");
  const seen = { asked: [], kept: null };
  const reads = Object.fromEntries(Object.entries(spec.reads ?? {}).map(([name, f]) => [name, async (pool, args) => {
    seen.asked.push([name, pool.pool, args]);
    if (f.hang) return new Promise(() => {});
    await new Promise((done) => realSetTimeout(done, f.ms ?? 5));
    return f.data ? { ok: true, data: f.data } : { ok: false, why: f.why ?? "x", refused: f.refused };
  }]));
  const fresh = [...(spec.fresh ?? [])];
  seen.session = createDeployResearch({
    passing: spec.candidates.map((c) => ({ pool: { bin_step: 100, base: { mint: "m" }, ...c } })), bins: spec.bins ?? [], reads, budgetMs: spec.budgetMs ?? 45_000,
    limits: { ...(sc.speed ? {} : { answerMs: 30_100 }), ...spec.limits }, // half of 30 s would be taken for one of LOOP_WAITS tolerancePct: 5,
    freshCheck: async () => fresh.shift() ?? {}, onKeptBack: (why) => { seen.kept = why; }, onDeployed: (...a) => { seen.deployed = a; }, log: (text) => out.logs.push(text),
  });
  return seen;
}
for (const run of sc.runs) {
  if (run.shiftMs) clockShift += run.shiftMs;
  const t0 = sc.speed ? Date.now() : realNow();
  const research = await sessionOf(run.research);
  try {
    const r = run.single ? { content: await singleCompletion({ role: run.role, model: run.model, system: "SYS", user: "Q", label: "single", ...run.single }) } : await agentLoop(run.goal ?? "Say hello", run.maxSteps ?? 4, run.history ?? [], run.role ?? "SCREENER", run.model ?? "claude-cli/claude-opus-5-5", run.maxOutputTokens ?? null, {
      ...(research ? { research: research.session } : {}), ...(run.interactive ? { interactive: true } : {}),
      onToolStart: async ({ name, args }) => { out.callbacks.push({ at: "start", name, args }); },
      onToolFinish: async ({ name, args, result, success }) => { out.callbacks.push({ at: "finish", name, args, result, success }); },
      ...(run.tools ? { toolGate: async (name) => {
        const fake = run.tools[name] ?? {};
        const id = out.tools.filter((e) => e.at === "start").length;
        out.tools.push({ at: "start", name, id });
        await new Promise((done) => realSetTimeout(done, fake.ms ?? 5));
        out.tools.push({ at: "end", name, id });
        return fake.result ?? {};
      } } : {}),
    });
    out.results.push(r.content);
    out.finals.push(r);
  } catch (e) {
    out.results.push(`THROWN ${e.message}`);
  }
  out.walls.push((sc.speed ? Date.now() : realNow()) - t0);
  if (research) (out.research ??= []).push({ record: research.session.record(), asked: research.asked, kept: research.kept, deployed: research.deployed ?? null });
}
if (fs.existsSync(cliLog)) out.cliInputs = fs.readFileSync(cliLog, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
const roleModel = sc.config?.screeningModel;
out.statusLine = status.formatLlmStatusLine({ roleModel: roleModel ?? "claude-cli/claude-opus-5-5" });
out.report = status.formatLlmStatusReport(roleModel ? (await at("config.js")).config.llm : { claudeCliFallbackModel: sc.config?.claudeCliFallbackModel });
if (sc.settings) {
  const { config } = await at("config.js");
  out.settings = [(await at("settings-menu.js")).renderSettingsMenu("llm"), (await at("settings-command.js")).buildSettingsDoc(config)];
}
if (sc.capture) {
  const folder = path.join(process.env.MERIDIAN_DATA_DIR, "prompt-capture");
  await new Promise((r) => realSetTimeout(r, 300));
  const name = fs.existsSync(folder) ? fs.readdirSync(folder)[0] : null;
  out.capture = name ? { name, text: fs.readFileSync(path.join(folder, name), "utf8"), mode: fs.statSync(path.join(folder, name)).mode & 0o777, dirMode: fs.statSync(folder).mode & 0o777 } : null;
}
await new Promise((r) => { process.stdout.write(JSON.stringify(out) + "\n", r); });
// The prompt capture may still be writing into the data directory.
fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
process.exit(0);
