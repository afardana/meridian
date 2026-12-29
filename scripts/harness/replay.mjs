#!/usr/bin/env node
/**
 * Offline replay of captured and made-up model requests: README.md beside this file has the commands.
 * Asks the gateway model and / or Claude the same questions with the current and with changed prompts, and judges
 * the answers by code. No tool, transaction, state or configuration is touched; nothing is sent without --yes.
 * Output: tables on stdout, one JSON file in <data dir>/prompt-replay/ (gitignored, 0600). Neither names a host,
 * URL, key or model id. Exit 0 = done, 1 = error, 2 = nothing asked (no --yes, or not configured).
 */
import "../../envcrypt.js"; // first: loads .env (config.js does not)
import "./quiet.js"; // before anything that logs
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import OpenAI from "openai";
import { config, FALLBACK_LLM_MODEL } from "../../config.js";
import { readGitShortCommit } from "../../lifecycle-notify.js";
import { gatewayEnv } from "../../llm-fallback.js";
import { primaryGatewayModel, ROUTER_ROLES } from "../../llm-router.js";
import * as cli from "../../llm-cli.js";
import { maskText, secretValues } from "../../prompt-capture.js";
import { dataPath, REPO_ROOT } from "../../repo-root.js";
import { createClaudeProvider, createGatewayProvider } from "./providers.js";
import { buildJobs, estimateTokens, formatTables, loadCaptures, maskAll, parseDates, resolveVariants, runJobs, STRADDLE_KIND, STRADDLE_TIME_LIMIT_MS, summarizeAll } from "./replay-lib.js";

const llm = config.llm;
const secrets = secretValues();
const modelIds = [llm.gatewayModel, llm.claudeCliFallbackModel, FALLBACK_LLM_MODEL, ...Object.values(ROUTER_ROLES).flatMap((r) => [llm[r.claudeKey], llm[r.modelKey]])].filter((id) => typeof id === "string" && id !== "gateway/default");
const mask = (text) => maskText(text, secrets, modelIds);
const say = (text) => process.stdout.write(`${mask(text)}\n`);
const progress = (text) => process.stderr.write(`${mask(text)}\n`);

const OPTIONS = {
  capture: { type: "string", multiple: true, default: [] }, "no-made": { type: "boolean", default: false },
  role: { type: "string" }, kind: { type: "string" }, date: { type: "string" }, limit: { type: "string" },
  variant: { type: "string", multiple: true, default: [] }, repeats: { type: "string", default: "5" }, provider: { type: "string", default: "gateway" },
  parallel: { type: "string" }, "timeout-sec": { type: "string" }, "time-limit-sec": { type: "string", default: "45" },
  "dry-run": { type: "boolean", default: false }, yes: { type: "boolean", default: false },
};
function positive(name, value, integer = true) {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!(n > 0) || (integer && !Number.isInteger(n))) throw new Error(`--${name} takes a ${integer ? "whole " : ""}number over 0`);
  return n;
}

/** The made cases, built in a child process with an empty data folder and none of this one's environment. */
function loadMadeCases() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-cases-"));
  try {
    const file = path.join(dir, "cases.json");
    execFileSync(process.execPath, [fileURLToPath(new URL("./build-cases.mjs", import.meta.url)), file], {
      env: { PATH: process.env.PATH, MERIDIAN_DATA_DIR: dir, PERSIST_BACKEND: "json", DRY_RUN: "true" }, stdio: ["ignore", "ignore", "pipe"],
    });
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

function makeProviders(which, timeoutMs) {
  const names = { gateway: ["gateway"], claude: ["claude"], both: ["gateway", "claude"] }[which];
  if (!names) throw new Error("--provider takes gateway, claude or both");
  const env = gatewayEnv(), model = primaryGatewayModel(llm, FALLBACK_LLM_MODEL), notes = [];
  const problems = [];
  const providers = names.map((name) => {
    if (name === "claude") return createClaudeProvider({ cli, llm, ...(timeoutMs ? { timeoutMs } : {}) });
    if (!env) problems.push("LLM_FALLBACK_BASE_URL / LLM_FALLBACK_API_KEY are not both set");
    if (!model) problems.push("gatewayModel is not set in user-config.json");
    const ready = env && model;
    return createGatewayProvider({
      env: env ?? {}, model, llm, note: (t) => notes.push(t), ...(timeoutMs ? { timeoutMs } : {}),
      client: ready && new OpenAI({ baseURL: env.baseUrl, apiKey: env.apiKey, timeout: timeoutMs ?? llm.gatewayTimeoutMs, maxRetries: 0, defaultHeaders: { Connection: "close" } }),
    });
  });
  return { providers, problems, notes };
}

const count = (list, key) => Object.entries(Object.groupBy(list, key)).map(([k, v]) => `${k} ${v.length}`).join(", ");

async function main() {
  const { values: o } = parseArgs({ options: OPTIONS });
  const repeats = positive("repeats", o.repeats), parallel = positive("parallel", o.parallel), limit = positive("limit", o.limit);
  const timeoutMs = o["timeout-sec"] && positive("timeout-sec", o["timeout-sec"], false) * 1000;
  const otherLimitMs = positive("time-limit-sec", o["time-limit-sec"], false) * 1000;
  const { providers, problems, notes } = makeProviders(o.provider, timeoutMs);
  const variants = await resolveVariants(o.variant, (file) => import(pathToFileURL(path.resolve(file)).href));
  const captured = o.capture.length ? await loadCaptures(o.capture, { role: o.role, kind: o.kind, dates: parseDates(o.date), limit }) : { cases: [], stats: null };
  const made = o["no-made"] ? [] : loadMadeCases().filter((c) => (!o.role || c.role === o.role) && (!o.kind || c.kind === o.kind));
  const cases = [...captured.cases, ...made];
  if (captured.stats) say(`Capture: ${Object.entries(captured.stats).map(([k, n]) => `${k} ${n}`).join(", ")}`);
  if (!cases.length) throw new Error("no case left after the filters");

  const jobs = await buildJobs({ cases, variants, providers, repeats });
  say(`Cases: ${cases.length} (captured ${captured.cases.length}, made ${made.length}); by question: ${count(cases, (c) => (c.kind === "loop" ? c.role : c.kind))}`);
  say(`Calls: ${jobs.length} = ${cases.length} cases × ${variants.length} variant(s) (${variants.map((v) => v.name).join(", ")}) × ${repeats} repeat(s) × ${providers.length} provider(s) (${providers.map((p) => p.name).join(", ")}), ${parallel ? `${parallel} at a time` : "all at once"}`);
  say(`Prompt tokens, estimated: ${jobs.reduce((n, j) => n + estimateTokens(j.request), 0).toLocaleString("en-US")}`);
  const same = new Map(jobs.filter((j) => j.repeat === 1 && j.variant === "current").map((j) => [`${j.provider.name} ${j.kase.id}`, JSON.stringify(j.request)]));
  for (const v of variants.slice(1)) {
    const own = jobs.filter((j) => j.repeat === 1 && j.variant === v.name);
    const n = own.filter((j) => JSON.stringify(j.request) === same.get(`${j.provider.name} ${j.kase.id}`)).length;
    if (n) say(`NOTE variant ${v.name} changes nothing in ${n} of ${own.length} requests`);
  }
  const claudeCalls = Math.min(parallel ?? Infinity, jobs.filter((j) => j.provider.name === "claude").length);
  if (claudeCalls > 10) say(`NOTE up to ${claudeCalls} Claude processes at the same time, each a few hundred MB: on the server use --parallel`);
  if (o["dry-run"]) return 0;
  if (problems.length) { say(`Not configured: ${problems.join("; ")}`); return 2; }
  if (!o.yes) { say("Nothing was asked. Add --yes to make these calls."); return 2; }

  let done = 0;
  const step = Math.max(1, Math.floor(jobs.length / 20));
  const startedAt = new Date().toISOString();
  const runs = await runJobs(jobs, { parallel, onDone: () => { if (++done % step === 0 || done === jobs.length) progress(`${done}/${jobs.length} answered`); } });
  const summary = summarizeAll(runs, cases, { variants: variants.map((v) => v.name), providers: providers.map((p) => p.name), timeLimitMs: (c) => (c.kind === STRADDLE_KIND ? STRADDLE_TIME_LIMIT_MS : otherLimitMs) });
  for (const n of notes) say(`NOTE ${n}`);
  say(`\n${formatTables(summary)}`);
  const failures = runs.filter((r) => !r.answered);
  if (failures.length) say(`\nNo answer or none usable: ${count(failures, (r) => `${r.provider}: ${r.reason}`)}`);

  const dir = dataPath("prompt-replay");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${startedAt.replace(/[:.]/g, "-")}.json`);
  const result = {
    v: 1, at: startedAt, code: readGitShortCommit(REPO_ROOT) ?? null, repeats, parallel: parallel ?? null, notes, capture: captured.stats, summary,
    cases: cases.map(({ id, source, role, kind, step: n, expect, why, live }) => ({ id, source, role, kind, step: n, expect: expect ?? null, ...(why ? { why } : {}), live_by: live?.by ?? null })), runs,
  };
  fs.writeFileSync(file, JSON.stringify(maskAll(result, mask), null, 1), { mode: 0o600, flag: "wx" });
  say(`\nResult file: ${file}`);
  return 0;
}

// The text only, masked: a stack or a cause could carry a host.
const code = await main().catch((e) => { process.stderr.write(`ERROR ${mask(e?.message ?? e)}\n`); return 1; });
process.stdout.write("", () => process.exit(code));
