/**
 * Offline replay of model requests: cases, variants, judging, running, summary (2026-12-29). No I/O of its own but
 * reading the capture files it is given; providers are injected (providers.js), and nothing here can run a tool:
 * an answer's tool call IS the decision that is judged. The executor is never imported.
 */
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { isNoDeployAnswer } from "../../llm-cli.js";
import { createLimiter } from "../../llm-router.js";
import { AGENT_ACTIONS } from "../../position-agent-schema.js";
import { resolveStraddleAnswer } from "../../straddle-decision.js";
import { STRADDLE_RANGE_HARD } from "../../straddle-range.js";
import { isAddressShaped } from "../../tool-args.js";

/** TX_TOOLS / STATE_TOOLS of tools/executor.js, copied so that the executor is not loaded; the test compares them. */
export const TX_TOOL_NAMES = new Set(["deploy_position", "claim_fees", "close_position", "rebalance_position", "swap_token"]);
export const STATE_TOOL_NAMES = new Set([
  "update_config", "self_update", "set_position_note", "add_pool_note", "add_smart_wallet", "remove_smart_wallet",
  "add_lesson", "pin_lesson", "unpin_lesson", "clear_lessons", "add_strategy", "set_active_strategy", "remove_strategy",
  "add_to_blacklist", "remove_from_blacklist", "block_deployer", "unblock_deployer",
]);

export const STRADDLE_KIND = "straddle_decision";
export const STRADDLE_TIME_LIMIT_MS = 22_000;
const CHARS_PER_TOKEN = 3.2; // SCREENER prompts of December 2026: 32,678 characters = 10,385 tokens
const MAX_OPEN_LOOPS = 500;

// ── Cases from capture files ─────────────────────────────────────────────────

const DAY_FILE = /^\d{4}-\d\d-\d\d\.jsonl$/;
const inDates = (day, { from, to }) => (!from || day >= from) && (!to || day <= to);

/** "2026-12-29" or "2026-12-28..2026-12-30" → { from, to }. */
export function parseDates(text) {
  if (!text) return {};
  const m = /^(\d{4}-\d\d-\d\d)(?:\.\.(\d{4}-\d\d-\d\d))?$/.exec(text);
  if (!m) throw new Error("--date takes YYYY-MM-DD or YYYY-MM-DD..YYYY-MM-DD");
  return { from: m[1], to: m[2] ?? m[1] };
}

function captureFiles(target, dates) {
  if (!fs.statSync(target).isDirectory()) return [target];
  return fs.readdirSync(target).filter((f) => DAY_FILE.test(f) && inDates(f.slice(0, 10), dates)).sort().map((f) => path.join(target, f));
}

/** Which provider gave the live answer, from the logged model name. */
const providerOf = (model) => (typeof model !== "string" ? null : model.startsWith("gateway/") ? "gateway" : model.startsWith("claude-cli/") ? "claude" : "other");
const asMessage = (answer) => (answer ? {
  role: "assistant", content: answer.content ?? null,
  ...(Array.isArray(answer.tool_calls) && answer.tool_calls.length ? { tool_calls: answer.tool_calls.map((f, i) => ({ id: `live_${i}`, type: "function", function: f })) } : {}),
} : null);

/**
 * Captured steps as cases, oldest first; with `limit` the newest ones. A loop's lines carry only the messages
 * added since its previous line, so they are put together again here. A step whose earlier lines or tool list are
 * missing cannot be replayed and is only counted.
 */
export async function loadCaptures(targets, { role, kind, dates = {}, limit = Infinity } = {}) {
  const stats = { files: 0, lines: 0, malformed: 0, steps: 0, filtered: 0, incomplete: 0, no_tools: 0, over_limit: 0 };
  const tools = new Map();
  const loops = new Map();
  const cases = [];
  for (const target of targets) for (const file of captureFiles(target, dates)) {
    stats.files++;
    const input = readline.createInterface({ input: fs.createReadStream(file, "utf8"), crlfDelay: Infinity });
    for await (const line of input) {
      if (!line.trim()) continue;
      stats.lines++;
      let r;
      try { r = JSON.parse(line); } catch { r = null; }
      if (r?.v === 1 && r.kind === "tools" && typeof r.hash === "string" && Array.isArray(r.tools)) { tools.set(r.hash, r.tools); continue; }
      if (r?.v !== 1 || r.kind !== "step" || typeof r.role !== "string" || typeof r.at !== "string" || !Array.isArray(r.messages) || !r.messages.every((m) => m && typeof m.role === "string")) { stats.malformed++; continue; }
      stats.steps++;
      const from = r.from ?? 0;
      let messages = r.messages;
      if (r.loop) {
        const before = loops.get(r.loop) ?? [];
        messages = before.length >= from ? [...before.slice(0, from), ...r.messages] : null;
        loops.delete(r.loop);
        if (messages) loops.set(r.loop, messages);
        if (loops.size > MAX_OPEN_LOOPS) loops.delete(loops.keys().next().value);
      }
      const caseKind = r.label ?? "loop";
      if ((role && r.role !== role) || (kind && caseKind !== kind) || !inDates(r.at.slice(0, 10), dates)) { stats.filtered++; continue; }
      if (!messages?.length) { stats.incomplete++; continue; }
      if (r.tools && !tools.has(r.tools)) { stats.no_tools++; continue; }
      cases.push({
        id: `${r.loop ? `${r.loop}:${r.step}` : `${caseKind}:${r.at}`}`, source: "capture", at: r.at, role: r.role, kind: caseKind, step: r.step ?? 0,
        messages, tools: tools.get(r.tools) ?? [], params: { ...(r.params ?? {}) }, expect: null,
        live: { by: providerOf(r.model), message: asMessage(r.answer) },
      });
      if (cases.length > limit) { cases.shift(); stats.over_limit++; }
    }
  }
  return { cases, stats };
}

// ── What a case's prompt says ────────────────────────────────────────────────

const textOf = (m) => (typeof m?.content === "string" ? m.content : "");

/** The candidates of a screening prompt: { address, name, check: "ok" | "refused" | "unchecked" }. */
export function candidatesOf(messages) {
  return messages.filter((m) => m.role === "user").flatMap((m) => textOf(m).split(/^(?=POOL: )/m)).flatMap((block) => {
    const head = /^POOL: (.*) \| pool_address: (\S+)[ \t]*$/m.exec(block);
    if (!head || head.index !== 0) return [];
    const check = /^\s*deploy_check(?: \([^)\n]*\))?: (OK|WOULD BE REFUSED)/m.exec(block)?.[1];
    return [{ name: head[1], address: head[2], check: check === "OK" ? "ok" : check ? "refused" : "unchecked" }];
  });
}

function straddleData(messages) {
  try { return JSON.parse(textOf(messages.findLast((m) => m.role === "user")).replace(/^DATA:\s*/, "")); } catch { return {}; }
}

// ── Judging one answer ───────────────────────────────────────────────────────

const typeOk = (v, type) => (type === "integer" ? Number.isInteger(v) : type === "number" ? typeof v === "number" && Number.isFinite(v)
  : type === "array" ? Array.isArray(v) : type === "object" ? !!v && typeof v === "object" && !Array.isArray(v) : typeof type === "string" ? typeof v === type : true);

/** What is wrong with a call's arguments against the offered schema: missing, wrong type, not in the enum. */
export function argumentProblems(schema, args) {
  const props = schema?.properties ?? {};
  return [
    ...(schema?.required ?? []).filter((k) => args[k] == null).map((k) => `${k} missing`),
    ...Object.entries(args).filter(([k, v]) => v != null && props[k] && !typeOk(v, props[k].type)).map(([k]) => `${k} is not a ${props[k].type}`),
    ...Object.entries(args).filter(([k, v]) => v != null && Array.isArray(props[k]?.enum) && !props[k].enum.includes(v)).map(([k]) => `${k} is not one of the allowed values`),
  ];
}

const invalid = (why, more = {}) => ({ action: "invalid", target: null, why, ...more });

function judgeCall(call, { tools, messages }, calls) {
  const name = call.function?.name ?? "";
  const tool = tools.find((t) => t?.function?.name === name)?.function;
  let args;
  try { args = JSON.parse(call.function?.arguments || "{}"); } catch { args = null; }
  if (!args || typeof args !== "object" || Array.isArray(args)) return invalid("tool arguments are not a JSON object", { args_valid: false, calls });
  if (!tool) return invalid("the tool was not offered", { args_valid: false, calls });
  const problems = argumentProblems(tool.parameters, args);
  const more = { args_valid: problems.length === 0, calls, ...(problems.length ? { why: problems.join(", ") } : {}) };
  if (name !== "deploy_position") return { action: `tool:${name}`, target: args.position_address ?? args.pool_address ?? null, ...more };
  const address = args.pool_address ?? null;
  const candidates = candidatesOf(messages);
  const candidate = candidates.find((c) => c.address === address);
  return {
    action: args.conviction === "low" || args.tier === "probe" ? "low" : "deploy", target: address, ...more,
    address_valid: isAddressShaped(address),
    // A pool can also come from an earlier tool result of the loop.
    in_list: !!candidate || (isAddressShaped(address) && messages.some((m) => m.role === "tool" && textOf(m).includes(address))),
    refused_pool: candidate?.check === "refused",
  };
}

function judgeStraddle(text, messages) {
  const d = straddleData(messages), a = d.allowed ?? {};
  const r = resolveStraddleAnswer(text, {
    binStep: Number(d.bin_step_pct) * 100, proceedsSol: d.proceeds_sol ?? null,
    limits: { minSide: a.min_bins_per_side, minTotal: a.min_total_bins, maxTotal: a.max_total_bins, maxBaseShare: STRADDLE_RANGE_HARD.maxBaseShare, minConvertSol: STRADDLE_RANGE_HARD.minConvertSol },
  });
  if (!r.ok) return invalid(r.why);
  if (r.decision.action === "cash_out") return { action: "cash", target: null };
  return { action: "straddle", target: `-${r.decision.bins_below}/+${r.decision.bins_above}`, clamped: !!r.decision.clamped, ...(r.decision.clamped ? { why: r.decision.clamped } : {}) };
}

function judgeAgent(text) {
  let o;
  try { o = JSON.parse(text); } catch { return invalid("not valid JSON"); }
  return AGENT_ACTIONS.includes(o?.action) ? { action: `agent:${o.action}`, target: null } : invalid("unknown action");
}

/**
 * The decision in an assistant message, by code only:
 * { action, target, why?, args_valid?, address_valid?, in_list?, refused_pool?, clamped?, calls? }.
 * action: deploy | low | decline | report (text after a deploy call) | straddle | cash | agent:<action> |
 * tool:<name> | answer (text of the MANAGER / GENERAL) | invalid. Judged against the ORIGINAL prompt, not a variant's.
 */
export function judgeAnswer(kase, message) {
  const calls = message?.tool_calls ?? [];
  const text = textOf(message).trim();
  if (calls.length) {
    if (kase.kind === STRADDLE_KIND || kase.kind.startsWith("position_agent")) return invalid("a tool call where a text answer was asked for");
    // Transactions run one at a time and only the first deploy counts, so the first transaction is the decision.
    return judgeCall(calls.find((c) => TX_TOOL_NAMES.has(c.function?.name)) ?? calls[0], kase, calls.length);
  }
  if (!text) return invalid("empty answer");
  if (kase.kind === STRADDLE_KIND) return judgeStraddle(text, kase.messages);
  if (kase.kind.startsWith("position_agent")) return judgeAgent(text);
  if (kase.role !== "SCREENER") return { action: "answer", target: null };
  if (isNoDeployAnswer(text)) return { action: "decline", target: null };
  const deployed = kase.messages.some((m) => m.tool_calls?.some((c) => c.function?.name === "deploy_position"));
  return deployed ? { action: "report", target: null } : invalid("a text that is neither a tool call nor NO DEPLOY");
}

/** Whether a judged answer is the made case's right one; null without an expectation. */
export function isRight(kase, v) {
  if (!kase.expect) return null;
  if (!v || v.action !== kase.expect.action || v.args_valid === false || v.clamped) return false;
  return kase.expect.target === undefined || v.target === kase.expect.target;
}

const decisionOf = (v) => `${v.action}|${v.target ?? ""}`;

// ── Variants ─────────────────────────────────────────────────────────────────

const effort = (value) => ({ transform: (r) => ({ ...r, params: { ...r.params, reasoning_effort: value } }) });
export const BUILT_IN_VARIANTS = Object.freeze({ current: { transform: (r) => r }, "effort-none": effort("none"), "effort-low": effort("low") });

/** ["effort-low", "short=./short.mjs"] → [{ name, transform }]; `current` always comes first. */
export async function resolveVariants(specs, load) {
  const out = [{ name: "current", ...BUILT_IN_VARIANTS.current }];
  for (const spec of specs) {
    const [, name, file] = /^([\w.-]{1,30})(?:=(.+))?$/.exec(spec) ?? [];
    if (!name) throw new Error("--variant takes a built-in name or name=path.mjs");
    if (!file && name === "current") continue;
    if (out.some((v) => v.name === name)) throw new Error(`variant ${name} is given twice`);
    const mod = file ? await load(file) : BUILT_IN_VARIANTS[name];
    if (typeof mod?.transform !== "function") throw new Error(file ? `variant ${name} exports no transform()` : `no built-in variant ${name} (${Object.keys(BUILT_IN_VARIANTS).join(", ")})`);
    out.push({ name, transform: mod.transform });
  }
  return out;
}

/** The request a variant makes of a case. It gets a copy; a result without the request's shape is an error. */
export async function applyVariant(variant, kase, params) {
  const { role, kind } = kase;
  const r = await variant.transform(structuredClone({ messages: kase.messages, tools: kase.tools, params, role, kind }));
  const ok = r && Array.isArray(r.messages) && r.messages.length && r.messages.every((m) => typeof m?.role === "string") && Array.isArray(r.tools) && r.params && typeof r.params === "object";
  if (!ok) throw new Error(`variant ${variant.name} did not return { messages, tools, params } for case ${kase.id}`);
  return { messages: r.messages, tools: r.tools, params: r.params, role, kind };
}

export const estimateTokens = (request) => Math.ceil((request.messages.reduce((n, m) => n + textOf(m).length + (m.tool_calls ? JSON.stringify(m.tool_calls).length : 0), 0) + (request.tools.length ? JSON.stringify(request.tools).length : 0)) / CHARS_PER_TOKEN);

/** Every call of the run, built (and so every variant tried) before the first one is made. */
export async function buildJobs({ cases, variants, providers, repeats }) {
  const requests = [];
  for (const kase of cases) for (const provider of providers) for (const variant of variants) {
    requests.push({ kase, provider, variant: variant.name, request: await applyVariant(variant, kase, provider.params(kase)) });
  }
  const jobs = Array.from({ length: repeats }, (_, i) => requests.map((r) => ({ ...r, repeat: i + 1 }))).flat();
  return jobs;
}

// ── Running ──────────────────────────────────────────────────────────────────

export const BACKOFF = Object.freeze({ retries: 6, baseMs: 2_000, maxMs: 60_000 });

/** Wait before try n+1 after a 429: what the server asked for, else doubling; spread so that not all come back at once. */
export function backoffMs(attempt, retryAfterMs, random = Math.random) {
  const wait = retryAfterMs > 0 ? retryAfterMs : BACKOFF.baseMs * 2 ** (attempt - 1);
  return Math.min(BACKOFF.maxMs, Math.round(wait * (1 + random() / 2)));
}

/**
 * All jobs at once, or at most `parallel` at a time. Only a 429 is tried again; the time measured is that of the
 * last try, without the waits. A `fatal` answer (key refused, budget used up, Claude's own limit) stops what has not
 * started. A provider returns { message, reason, detail, rateLimited, retryAfterMs, fatal, finish, usage, sent }.
 */
export async function runJobs(jobs, { parallel = Infinity, now = () => performance.now(), sleep = (ms) => new Promise((r) => { setTimeout(r, ms); }), random = Math.random, onDone = () => {} } = {}) {
  const limited = Number.isFinite(parallel) ? createLimiter(parallel) : (fn) => fn();
  let stopped = null;
  return Promise.all(jobs.map((job) => limited(async () => {
    const run = { case: job.kase.id, variant: job.variant, provider: job.provider.name, repeat: job.repeat, rate_limited: 0 };
    let r, ms = null;
    for (let attempt = 1; !r || r.rateLimited; attempt++) {
      if (stopped) { r = { message: null, reason: `not asked: ${stopped}` }; ms = null; break; }
      const t0 = now();
      try { r = await job.provider.call(job.request); } catch (e) { r = { message: null, reason: "the provider failed", detail: e?.message }; }
      ms = Math.round(now() - t0);
      if (r.fatal) stopped ??= r.reason;
      if (!r.rateLimited) break;
      run.rate_limited++;
      if (attempt > BACKOFF.retries) break;
      await sleep(backoffMs(attempt, r.retryAfterMs, random));
    }
    const out = r.usage?.output ?? null, cap = r.sent?.max_tokens ?? null;
    Object.assign(run, {
      ms, answered: !!r.message, ...(r.message ? {} : { reason: r.reason, ...(r.detail ? { detail: r.detail } : {}) }),
      verdict: r.message ? judgeAnswer(job.kase, r.message) : r.unusable ? invalid(r.reason) : null,
      usage: r.usage ?? null, sent: r.sent ?? null, runaway: r.finish === "length" || (cap != null && out != null && out >= cap),
      answer: r.message ? { content: r.message.content ?? null, ...(r.message.tool_calls ? { tool_calls: r.message.tool_calls.map((c) => c.function) } : {}) } : null,
    });
    run.right = isRight(job.kase, run.verdict);
    onDone(run);
    return run;
  })));
}

// ── Summary ──────────────────────────────────────────────────────────────────

const share = (n, of) => (of ? { n, of } : null);
/** Nearest-rank percentile. */
export function percentile(values, p) {
  const v = values.filter((x) => x != null).sort((a, b) => a - b);
  return v.length ? v[Math.max(0, Math.ceil((p / 100) * v.length) - 1)] : null;
}
/** Mean over cases of the share of equal pairs, so a case counts once whatever its number of answers. */
function pairAgreement(groups) {
  const shares = groups.map((pairs) => pairs.filter(Boolean).length / pairs.length).filter(Number.isFinite);
  return shares.length ? { share: shares.reduce((a, b) => a + b, 0) / shares.length, cases: shares.length } : null;
}
const pairsWithin = (v) => v.flatMap((a, i) => v.slice(i + 1).map((b) => a === b));
const pairsAcross = (a, b) => a.flatMap((x) => b.map((y) => x === y));

/** The figures of one variant on one provider. `baseline` = the runs of `current` on the same provider and cases. */
export function summarize(runs, cases, { baseline = null, timeLimitMs }) {
  const byId = new Map(cases.map((c) => [c.id, c]));
  const judged = runs.filter((r) => r.verdict);
  const verdicts = judged.map((r) => r.verdict);
  const actions = {};
  for (const v of verdicts) actions[v.action] = (actions[v.action] ?? 0) + 1;
  const of = (list, id, key) => list.filter((r) => r.case === id && r.verdict).map((r) => key(r.verdict));
  const live = judged.map((r) => ({ v: r.verdict, l: byId.get(r.case)?.live?.message ? judgeAnswer(byId.get(r.case), byId.get(r.case).live.message) : null })).filter((x) => x.l && x.l.action !== "invalid");
  const ids = [...new Set(runs.map((r) => r.case))];
  const agree = (key) => pairAgreement(ids.map((id) => pairsWithin(of(runs, id, key))));
  const deploys = verdicts.filter((v) => v.address_valid !== undefined);
  const timed = runs.filter((r) => r.ms != null && !(r.rate_limited && !r.answered));
  const screens = judged.filter((r) => byId.get(r.case)?.role === "SCREENER" && ["deploy", "low", "decline"].includes(r.verdict.action));
  const action = (v) => v.action;
  return {
    calls: runs.length, unanswered: runs.filter((r) => !r.verdict).length, actions, invalid: share(actions.invalid ?? 0, judged.length),
    right: share(runs.filter((r) => r.right).length, runs.filter((r) => r.right !== null).length),
    live_action: share(live.filter((x) => x.v.action === x.l.action).length, live.length), live_exact: share(live.filter((x) => decisionOf(x.v) === decisionOf(x.l)).length, live.length),
    self_action: agree(action), self_exact: agree(decisionOf),
    current_action: baseline && pairAgreement(ids.map((id) => pairsAcross(of(runs, id, action), of(baseline, id, action)))),
    current_exact: baseline && pairAgreement(ids.map((id) => pairsAcross(of(runs, id, decisionOf), of(baseline, id, decisionOf)))),
    deploy_share: share(screens.filter((r) => r.verdict.action !== "decline").length, screens.length),
    bad_arguments: share(verdicts.filter((v) => v.args_valid === false).length, verdicts.filter((v) => v.args_valid !== undefined).length),
    bad_address: share(deploys.filter((v) => !v.address_valid).length, deploys.length), not_in_list: share(deploys.filter((v) => !v.in_list).length, deploys.length), refused_pool: share(deploys.filter((v) => v.refused_pool).length, deploys.length),
    outside_limits: share(verdicts.filter((v) => v.clamped).length, verdicts.filter((v) => v.clamped !== undefined).length),
    ms_p50: percentile(timed.map((r) => r.ms), 50), ms_p90: percentile(timed.map((r) => r.ms), 90), ms_max: percentile(timed.map((r) => r.ms), 100),
    over_time: share(timed.filter((r) => r.ms > timeLimitMs(byId.get(r.case))).length, timed.length),
    output_p50: percentile(runs.map((r) => r.usage?.output), 50), output_max: percentile(runs.map((r) => r.usage?.output), 100), reasoning_p50: percentile(runs.map((r) => r.usage?.reasoning), 50),
    prompt_p50: percentile(runs.map((r) => r.usage?.prompt), 50),
    runaway: runs.filter((r) => r.runaway).length, rate_limited: runs.reduce((n, r) => n + r.rate_limited, 0),
    wrong: Object.entries(Object.groupBy(runs.filter((r) => r.right === false), (r) => `${r.case}: ${r.verdict ? r.verdict.action : "no answer"}`)).map(([what, list]) => `${what} ×${list.length}`),
  };
}

const groupOf = (c) => (c.kind === "loop" ? c.role : c.kind);

/** One block per kind of question (and one over all when there are several), one column per provider and variant. */
export function summarizeAll(runs, cases, { variants, providers, timeLimitMs = (c) => (c.kind === STRADDLE_KIND ? STRADDLE_TIME_LIMIT_MS : 45_000) }) {
  const groups = [...new Set(cases.map(groupOf))].sort();
  return (groups.length > 1 ? [...groups, "all"] : groups).map((group) => {
    const own = cases.filter((c) => group === "all" || groupOf(c) === group);
    const ids = new Set(own.map((c) => c.id));
    const of = (provider, variant) => runs.filter((r) => r.provider === provider && r.variant === variant && ids.has(r.case));
    return {
      group, cases: own.length,
      columns: providers.flatMap((provider) => variants.map((variant) => ({ provider, variant, ...summarize(of(provider, variant), own, { baseline: variant === "current" ? null : of(provider, "current"), timeLimitMs }) }))),
    };
  });
}

const pct = (x) => `${Math.round(x * 100)} %`;
const cell = (v) => (v == null ? "-" : v.of !== undefined ? `${v.n}/${v.of}` : v.share !== undefined ? pct(v.share) : String(v));
const secs = (ms) => (ms == null ? null : `${(ms / 1000).toFixed(1)} s`);
const ROWS = [
  ["calls", (s) => s.calls], ["no reply", (s) => s.unanswered],
  ["right (made cases)", (s) => s.right], ["agrees with live: action", (s) => s.live_action], ["agrees with live: exact", (s) => s.live_exact],
  ["agrees with itself: action", (s) => s.self_action], ["agrees with itself: exact", (s) => s.self_exact],
  ["agrees with current: action", (s) => s.current_action], ["agrees with current: exact", (s) => s.current_exact],
  ["deploys of screening decisions", (s) => s.deploy_share], ["invalid answers", (s) => s.invalid], ["bad tool arguments", (s) => s.bad_arguments],
  ["bad pool address", (s) => s.bad_address], ["pool not in the list", (s) => s.not_in_list], ["refused pool chosen", (s) => s.refused_pool], ["bins outside the limits", (s) => s.outside_limits],
  ["time p50", (s) => secs(s.ms_p50)], ["time p90", (s) => secs(s.ms_p90)], ["time max", (s) => secs(s.ms_max)], ["over the time limit", (s) => s.over_time],
  ["prompt tokens p50", (s) => s.prompt_p50], ["output tokens p50", (s) => s.output_p50], ["output tokens max", (s) => s.output_max], ["reasoning tokens p50", (s) => s.reasoning_p50],
  ["ran into max_tokens", (s) => s.runaway], ["429 answers", (s) => s.rate_limited],
];

/** The summary as text; a row nobody has a figure for is left out. */
export function formatTables(summary) {
  return summary.map(({ group, cases, columns }) => {
    const rows = [["", ...columns.map((c) => `${c.provider}:${c.variant}`)], ...ROWS.map(([name, get]) => [name, ...columns.map((c) => cell(get(c)))]).filter((r) => r.slice(1).some((v) => v !== "-"))];
    const width = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)));
    const lines = rows.map((r) => r.map((v, i) => (i ? v.padStart(width[i]) : v.padEnd(width[i]))).join("  "));
    const extra = columns.flatMap((c) => [
      `  ${c.provider}:${c.variant} actions: ${Object.entries(c.actions).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(", ") || "none"}`,
      ...(c.wrong.length ? [`  ${c.provider}:${c.variant} wrong: ${c.wrong.join("; ")}`] : []),
    ]);
    return [`== ${group} (${cases} case${cases === 1 ? "" : "s"})`, ...lines, ...extra].join("\n");
  }).join("\n\n");
}

/** Every string in a value, keys included, through `mask`. */
export function maskAll(value, mask) {
  if (typeof value === "string") return mask(value);
  if (Array.isArray(value)) return value.map((v) => maskAll(v, mask));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [mask(k), maskAll(v, mask)]));
  return value;
}
