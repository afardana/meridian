import OpenAI from "openai";
import { jsonrepair } from "jsonrepair";
import { buildSystemPrompt } from "./prompt.js";
import { executeTool, STATE_TOOLS, TX_TOOLS } from "./tools/executor.js";
import { getToolsForRole, permittedTools } from "./role-tools.js";
import { sanitizeModelToolArgs, droppedArgsLogLine, cleanName, isAddressShaped, MAX_DEPLOY_ADDRESS_REFUSALS } from "./tool-args.js";

// Cache unsupported model capabilities to avoid repeating API failures across cycles
const _unsupportedRequiredModels = new Set();
const _unsupportedToolChoiceModels = new Set();
// Fallback models the existing endpoint refused (logged once each)
const _refusedFallbackModels = new Set();
import { getWalletBalances } from "./tools/wallet.js";
import { getMyPositions } from "./tools/dlmm.js";
import { log } from "./logger.js";
import { config, DEFAULT_LLM_BASE_URL, DEFAULT_LLM_MODEL, FALLBACK_LLM_MODEL, normalizeLlmModel } from "./config.js";
import { getStateSummary } from "./state.js";
import { getLessonsForPrompt, getPerformanceSummary } from "./lessons.js";
import { getDecisionSummary } from "./decision-log.js";
import { RESEARCH_TOOL_NAMES, RESEARCH_TOOLS } from "./deploy-research-config.js"; // options.research (llm.deployResearchMode)
import { loopContext } from "./env-readers.js"; // the situation every role reads (llm.contextSnapshotMode)
import { jsonForModel } from "./market-pnl.js";
import { toolResultForModel } from "./model-view.js";
import { createPromptCapture } from "./prompt-capture.js";
import { createLlmTiming } from "./llm-timing.js";
import { createLlmClock, failureOf } from "./service-latency.js";
import {
  isClaudeCliModel,
  runClaudeCliDetailed,
  buildClaudeSystemPrompt,
  buildTranscript,
  parseClaudeAction,
  actionToMessage,
  isNoDeployAnswer,
  CLAUDE_EFFORT_BY_ROLE,
  getClaudeCliCooldown,
} from "./llm-cli.js";
import {
  recordClaudeSuccess,
  recordClaudeFailure,
  recordProviderSuccess,
  recordProviderFailure,
  recordLlmUsage,
  normalizeOpenAiUsage,
  recordGatewayDown,
  recordGatewayBack,
  setFallbackChainSource,
  setRouterSource,
  recordGatewayAnswer,
  recordStandbyFailure,
  recordNoCacheRefused,
} from "./llm-status.js";
import { createBreaker, createFallbackGateway, fallbackOutputTokens, FALLBACK_PROBE_GRACE_MS, gatewayEnv, gatewayModel, maskModelIds, toolCallProblem, toolNameOf } from "./llm-fallback.js";
import {
  createLimiter, gatewayMessages, gatewayRoleConfigured, gatewayRoleProblem, GATEWAY_ROLE_ID, isGatewayRoleModel, normalizePrimaryResponse,
  PRIMARY_BREAKER_COOLDOWN_MS, PRIMARY_MAX_PARALLEL_READS, primaryOptionalFields, primaryOutputTokens, resolveRoute, ROUTER_LAST_RESORT_TIMEOUT_MS, ROUTER_ROLES, withoutSystemRole,
} from "./llm-router.js";

// Role models prefixed `claude-cli/` run through the VM's Claude Code CLI
// (llm-cli.js, subscription login). Everything else — and the CLI's fallback —
// goes to an OpenAI-compatible endpoint, OpenRouter by default (LM Studio etc.
// via LLM_BASE_URL + LLM_API_KEY).
const LLM_BASE_URL = process.env.LLM_BASE_URL || DEFAULT_LLM_BASE_URL;
const LLM_API_KEY = process.env.LLM_API_KEY || process.env.OPENROUTER_API_KEY;

const client = new OpenAI({
  baseURL: LLM_BASE_URL,
  apiKey: LLM_API_KEY,
  timeout: 5 * 60 * 1000,
  defaultHeaders: {
    "Connection": "close",
  },
});

// Primary fallback gateway (llm-fallback.js): only with LLM_FALLBACK_BASE_URL AND
// LLM_FALLBACK_API_KEY set. It answers failed claude-cli/ steps with claudeCliFallbackModel;
// `client` above with FALLBACK_LLM_MODEL is then the last resort. Roles on a plain model id
// never use it. PRIVACY: prompts sent there pass through that gateway's operator.
const GATEWAY_ENV = gatewayEnv();
// Once a role runs on gateway/default, the gateway's real model id is not printed anywhere, also not
// where a claude-cli/ role falls back to it. With no such role every text is as before.
let _gatewayRoleSeen = false;
const hideGatewayId = () => _gatewayRoleSeen || gatewayRoleConfigured(config.llm);
const gwName = (id) => (id && hideGatewayId() ? GATEWAY_ROLE_ID : id);
// The same for the existing client: without the env pair claudeCliFallbackModel goes there, and it may
// still hold the gateway's id.
const CUSTOM_FALLBACK = "custom-fallback";
const sameId = (a, b) => typeof a === "string" && typeof b === "string" && a.trim().toLowerCase() === b.trim().toLowerCase();
const isPrivateId = (id) => id !== FALLBACK_LLM_MODEL && !isClaudeCliModel(id) && (sameId(id, config.llm.gatewayModel) || sameId(id, config.llm.claudeCliFallbackModel));
const publicModel = (id) => (hideGatewayId() && isPrivateId(id) ? CUSTOM_FALLBACK : id);
const publicText = (text) => (hideGatewayId() ? maskModelIds(text, [config.llm.gatewayModel, config.llm.claudeCliFallbackModel].filter(isPrivateId)) : text);
/** The error itself, with those ids cut from its message: it is logged, alerted and thrown on. */
function publicError(error) {
  if (!hideGatewayId() || typeof error?.message !== "string") return error;
  const message = publicText(error.message);
  if (message !== error.message) {
    try { error.message = message; error.stack = publicText(error.stack); } catch { return new Error(message); }
  }
  return error;
}
/** The model of the existing client when Claude failed; the gateway's own model is never sent there. */
function lastResortFor(cfgFb) {
  if (fallbackGateway || !cfgFb || isClaudeCliModel(cfgFb) || sameId(cfgFb, config.llm.gatewayModel)) return FALLBACK_LLM_MODEL;
  return cfgFb;
}
// Requests and answers of every role, for offline replay (prompt-capture.js): local files, masked.
const promptCapture = createPromptCapture({
  enabled: () => config.llm.promptCaptureEnabled !== false,
  // Never written: the gateway's real model id, and the keys that can live in config files.
  privateNames: () => [
    ...[config.llm.gatewayModel, config.llm.claudeCliFallbackModel].filter(isPrivateId),
    config.gmgn?.apiKey, config.hiveMind?.apiKey, config.api?.publicApiKey, config.jupiter?.apiKey,
  ],
});
let _noCacheRefused = false; // shared by both uses of the gateway below
const gatewayNoCache = () => config.llm.gatewayNoCache !== false && !_noCacheRefused;
const onNoCacheRefused = () => {
  if (_noCacheRefused) return;
  _noCacheRefused = true;
  recordNoCacheRefused();
};
const fallbackGateway = GATEWAY_ENV && createFallbackGateway({
  ...GATEWAY_ENV,
  noCache: gatewayNoCache,
  onNoCacheRefused,
  maskModel: hideGatewayId,
  timeoutMs: config.llm.fallbackTimeoutMs,
  txTools: TX_TOOLS, stateTools: STATE_TOOLS,
  client: new OpenAI({
    baseURL: GATEWAY_ENV.baseUrl,
    apiKey: GATEWAY_ENV.apiKey,
    timeout: config.llm.fallbackTimeoutMs,
    maxRetries: 0,
    defaultHeaders: { "Connection": "close" },
  }),
  breaker: createBreaker({
    probeMaxMs: config.llm.fallbackTimeoutMs + FALLBACK_PROBE_GRACE_MS,
    onDown: ({ reason, retryAt, probe }) => recordGatewayDown({ model: gwName(config.llm.claudeCliFallbackModel), lastResortModel: FALLBACK_LLM_MODEL, reason, retryAt, probe }),
    onBack: ({ since }) => recordGatewayBack({ model: gwName(config.llm.claudeCliFallbackModel), since }),
  }),
});
if (fallbackGateway) {
  setFallbackChainSource(() => ({
    primary: gwName(gatewayModel(config.llm.claudeCliFallbackModel, FALLBACK_LLM_MODEL)),
    lastResort: FALLBACK_LLM_MODEL,
    ...fallbackGateway.state(),
  }));
  if (!gatewayModel(config.llm.claudeCliFallbackModel, FALLBACK_LLM_MODEL)) {
    log("llm_status", `[LLM_FALLBACK] claudeCliFallbackModel is ${config.llm.claudeCliFallbackModel}, not a model of the fallback gateway — the gateway is not used until it is set`);
  }
} else if (process.env.LLM_FALLBACK_BASE_URL || process.env.LLM_FALLBACK_API_KEY) {
  log("llm_status", "[LLM_FALLBACK] only one of LLM_FALLBACK_BASE_URL / LLM_FALLBACK_API_KEY is set — the fallback gateway is not used");
}

// The same gateway as the FIRST provider of a gateway/default role (llm-router.js): its own deadline,
// and its own breaker, because "down" means something else here (steps go straight to Claude).
const createPrimaryGateway = (breaker) => createFallbackGateway({
  ...GATEWAY_ENV,
  timeoutMs: config.llm.gatewayTimeoutMs,
  txTools: TX_TOOLS, stateTools: STATE_TOOLS,
  noCache: gatewayNoCache,
  onNoCacheRefused,
  maskModel: () => true,
  normalize: normalizePrimaryResponse,
  strictRefusals: true,
  onFieldRefused: (field) => log("agent", `[LLM_ROUTER] the gateway refused ${field} — not sent any more`),
  client: new OpenAI({
    baseURL: GATEWAY_ENV.baseUrl,
    apiKey: GATEWAY_ENV.apiKey,
    timeout: config.llm.gatewayTimeoutMs,
    maxRetries: 0,
    defaultHeaders: { "Connection": "close" },
  }),
  breaker: createBreaker({ cooldownMs: PRIMARY_BREAKER_COOLDOWN_MS, probeMaxMs: config.llm.gatewayTimeoutMs + FALLBACK_PROBE_GRACE_MS, ...breaker }),
});
const primaryGateway = GATEWAY_ENV && createPrimaryGateway({
  onDown: ({ reason, retryAt, probe, kind }) => recordGatewayDown({ reason, retryAt, probe, kind, primary: true }),
  onBack: ({ since }) => recordGatewayBack({ since, primary: true }),
});
// The position agent's questions have a breaker of their own: their many short deadlines must not send the
// screener, the manager and the chat to Claude. Log lines only, no Telegram.
const agentGateway = GATEWAY_ENV && createPrimaryGateway({
  onDown: ({ reason }) => log("position_agent", `[AGENT] the gateway model does not answer the agent's questions (${reason}) — asked again in ${Math.round(PRIMARY_BREAKER_COOLDOWN_MS / 60_000)} min, the rules act meanwhile`),
  onBack: () => log("position_agent", "[AGENT] the gateway model answers the agent's questions again"),
});

const gatewayProblem = () => gatewayRoleProblem({ llm: config.llm, hasEnv: !!GATEWAY_ENV, lastResortModel: FALLBACK_LLM_MODEL });
let _routerWarned = false;
function warnRouter(problem, roles) {
  if (_routerWarned) return;
  _routerWarned = true;
  log("llm_status", `[LLM_ROUTER] ${GATEWAY_ROLE_ID} is configured but ${problem} — ${roles} on the Claude CLI until this is fixed`);
}
{
  const roles = Object.values(ROUTER_ROLES).filter((r) => isGatewayRoleModel(config.llm[r.modelKey]));
  const problem = roles.length ? gatewayProblem() : null;
  if (problem) warnRouter(problem, `${roles.map((r) => `${r.name} (${config.llm[r.claudeKey]})`).join(", ")} run${roles.length === 1 ? "s" : ""}`);
}
setRouterSource(() => ({
  problem: gatewayProblem(),
  claude: Object.fromEntries(Object.entries(ROUTER_ROLES).map(([role, r]) => [role, config.llm[r.claudeKey]])),
  lastResort: FALLBACK_LLM_MODEL,
  ...(primaryGateway?.state() ?? {}),
}));

/** The provider order for a role's model id (llm-router.js). */
function routeFor(model, role) {
  const route = resolveRoute({ model, role, llm: config.llm, hasEnv: !!GATEWAY_ENV, lastResortModel: FALLBACK_LLM_MODEL });
  if (route.kind === "gateway") _gatewayRoleSeen = true;
  else if (route.problem) warnRouter(route.problem, `${role} runs`);
  return route;
}

const failureLine = (gw, t0) => `after ${((Date.now() - t0) / 1000).toFixed(1)}s: ${gw.reason}${gw.detail ? ` — ${gw.detail}` : ""}${gw.outage ? "" : " (no outage)"}`;

/** One attempt on the gateway as primary, in the request shape of llm-router.js. Never throws. */
function askPrimaryGateway({ route, role, messages, tools, toolChoice, maxTokens, gateway = primaryGateway, signal, parallelReads = false }) {
  return gateway.attempt({
    model: route.gatewayModel, messages: gatewayMessages(messages, role), tools, toolChoice,
    temperature: config.llm.temperature, maxTokens: primaryOutputTokens(maxTokens, route.effort),
    optional: primaryOptionalFields({ role, effort: route.effort, hasTools: !!tools?.length, parallelReads }), signal,
  });
}

/** Is a role's model the gateway, and does the breaker of the position agent's questions let one through now? */
export function gatewayAnswersFor(role, model) {
  const route = resolveRoute({ model: normalizeLlmModel(model) || DEFAULT_MODEL, role, llm: config.llm, hasEnv: !!GATEWAY_ENV, lastResortModel: FALLBACK_LLM_MODEL });
  return route.kind === "gateway" && agentGateway?.available() === true;
}

const DEFAULT_MODEL = process.env.LLM_MODEL || DEFAULT_LLM_MODEL;

const MUTATING_TOOL_INTENTS = /\b(deploy|open position|add liquidity|lp into|invest in|close|exit|withdraw|remove liquidity|claim|harvest|collect|swap|convert|sell|exchange|block|unblock|blacklist|add smart wallet|remove smart wallet|add wallet|remove wallet|pin|unpin|clear lesson|add lesson|set active strategy|remove strategy|add strategy|set |change |update |self.?update|pull latest|git pull|update yourself)\b/i;
const LIVE_DATA_TOOL_INTENTS = /\b(balance|wallet|position|portfolio|pnl|yield|range|show positions|open positions|screen|candidate|find pool|search|research|analyze|check pool|token holders|narrative|study top|top lpers?|lp behavior|who.?s lping|performance|history|stats|report|list smart wallets|list blacklist|list blocked deployers|list lessons)\b/i;
const CONFIG_READ_ONLY_INTENTS = /\b(check|show|what(?:'s| is)?|review|inspect|see)\b.*\b(config|settings?|thresholds?)\b/i;
const DECISION_EXPLANATION_INTENTS = /\b(why did you|why'd you|why was (?:this|that|it)|what made you|what was the reason|why no deploy|why didn't you deploy|why did you close|why did you deploy|why did you skip)\b/i;

function shouldRequireRealToolUse(goal, agentType, interactive = false) {
  if (agentType === "MANAGER") return false;
  if (DECISION_EXPLANATION_INTENTS.test(goal)) return false;
  if (CONFIG_READ_ONLY_INTENTS.test(goal)) return false;
  if (MUTATING_TOOL_INTENTS.test(goal)) return true;
  return interactive && LIVE_DATA_TOOL_INTENTS.test(goal);
}

function buildMessages(systemPrompt, sessionHistory, goal, providerMode = "system") {
  if (providerMode === "user_embedded") {
    return [
      ...sessionHistory,
      {
        role: "user",
        content: `[SYSTEM INSTRUCTIONS]\n${systemPrompt}\n\n[USER REQUEST]\n${goal}`,
      },
    ];
  }

  return [
    { role: "system", content: systemPrompt },
    ...sessionHistory,
    { role: "user", content: goal },
  ];
}

function isSystemRoleError(error) {
  const message = String(error?.message || error?.error?.message || error || "");
  return /invalid message role:\s*system/i.test(message);
}

function isToolChoiceRequiredError(error) {
  const message = String(error?.message || error?.error?.message || error || "");
  return (/tool_choice/i.test(message) && /required/i.test(message)) ||
         (/No endpoints found that support the provided 'tool_choice' value/i.test(message));
}

function isThinkingModeToolChoiceError(error) {
  const message = String(error?.message || error?.error?.message || error || "");
  return /thinking mode does not support/i.test(message) && /tool_choice/i.test(message);
}

// Character length of what is sent as messages (content strings + tool-call argument
// strings, system message included; excludes the tool schemas. Cheap: no serialisation
// of large objects. prompt_chars is comparable within one provider, not across
// providers (the claude-cli figure is system prompt + transcript text as sent).
function messagesChars(messages) {
  let n = 0;
  for (const m of messages || []) {
    if (typeof m?.content === "string") n += m.content.length;
    else if (Array.isArray(m?.content)) for (const p of m.content) n += typeof p === "string" ? p.length : (typeof p?.text === "string" ? p.text.length : 0);
    if (Array.isArray(m?.tool_calls)) for (const tc of m.tool_calls) n += tc?.function?.arguments?.length || 0;
  }
  return n;
}

/**
 * Claude Code CLI completion — the drop-in for `client.chat.completions.create`
 * when a role's model is prefixed `claude-cli/`. Builds a role-filtered JSON-action
 * prompt, runs `claude -p`, and normalizes the reply to an OpenAI-style assistant
 * message ({ role, content, tool_calls? }) so the rest of agentLoop is unchanged.
 * See llm-cli.js. Throws on CLI failure/rate-limit so the caller can degrade to the
 * fallback (the gateway when configured, else the existing client).
 */
async function createClaudeCliMessage(messages, model, agentType, roleTools, cliId, timeoutMs = config.llm?.claudeCliTimeoutMs ?? 240000) {
  const toolSummaries = roleTools.map((t) => ({
    name: t.function.name,
    description: t.function.description,
    parameters: t.function.parameters || { type: "object", properties: {} },
  }));
  const systemPrompt = buildClaudeSystemPrompt(agentType, toolSummaries);
  const transcript = buildTranscript(messages);
  const effort = CLAUDE_EFFORT_BY_ROLE[agentType] || "medium";
  const userPrompt = `CONVERSATION TRANSCRIPT:\n${transcript}\n\nRespond now with a single raw JSON action object.`;
  const { text: raw, usage } = await runClaudeCliDetailed(model, userPrompt, { systemPrompt, effort, timeoutMs });
  if (!raw) throw new Error("Empty response from Claude CLI");
  return {
    message: actionToMessage(parseClaudeAction(raw), cliId),
    usage,
    // claude-cli prompt_chars: system prompt + user/transcript text, exactly as sent.
    // Comparable within one provider, not across providers (see messagesChars).
    promptChars: systemPrompt.length + userPrompt.length,
  };
}

/**
 * Whether the system prompt for this role reads the wallet snapshot and the open positions.
 * The SCREENER branch of buildSystemPrompt (prompt.js) returns before it uses them (the
 * screening cycle's goal carries the position count and the SOL balance from the cycle's own
 * pre-check), the CLI backend builds its prompt from the role and tool list only, and nothing
 * else in agentLoop reads them — so for SCREENER the two reads (a wallet snapshot with a forced
 * position recompute inside getWalletBalances, plus getMyPositions) were done for nothing
 * (efficiency review L1, 2026-12-01). Tools the model calls still do their own reads;
 * deploy_position's safety check reads positions (force) and the balance itself.
 */
export function promptReadsPortfolio(agentType) {
  return agentType !== "SCREENER";
}

/** [portfolio, positions] for buildSystemPrompt: read for MANAGER / GENERAL, null for SCREENER. */
export async function loadPromptPortfolio(agentType, readers = { getWalletBalances, getMyPositions }) {
  if (!promptReadsPortfolio(agentType)) return [null, null];
  return Promise.all([readers.getWalletBalances(), readers.getMyPositions()]);
}

/** Claude's time for a step the gateway did not answer; a claude-cli/ role keeps claudeCliTimeoutMs. */
const claudeFallbackTimeoutMs = () => Math.min(config.llm.gatewayClaudeFallbackTimeoutMs, config.llm.claudeCliTimeoutMs ?? 240000);

/** run(signal), body included, or a timeout error after `ms`. */
async function withinDeadline(ms, label, run) {
  const late = () => Object.assign(new Error(`timeout (${label / 1000} s)`), { ownDeadline: true });
  if (ms <= 0) throw late();
  const ac = new AbortController();
  let timer;
  const deadline = new Promise((_, reject) => { timer = setTimeout(() => { reject(late()); ac.abort(); }, ms); });
  const work = run(ac.signal);
  work.catch(() => {}); // it may still reject after the deadline won
  try { return await Promise.race([work, deadline]); } finally { clearTimeout(timer); }
}

/**
 * One gateway attempt, given up after `ms` (null: only its own limits). Cut off here it is cancelled, which its breaker
 * does not count: a short budget of ours says nothing about the gateway.
 */
async function gatewayWithin(ms, attempt) {
  if (ms == null) return attempt();
  const ac = new AbortController();
  let timer;
  const late = new Promise((resolve) => { timer = setTimeout(() => { resolve({ ok: false, reason: "too late", detail: "", outage: false }); ac.abort(); }, ms); });
  try { return await Promise.race([attempt(ac.signal), late]); } finally { clearTimeout(timer); }
}

/** Whether a request failed only because the caller's budget ran out: a timeout, with nothing left. Any other error counts. */
export const cutOffByOwnBudget = (error, leftMs) => leftMs <= 250 && (error instanceof OpenAI.APIConnectionTimeoutError || error?.name === "AbortError");

/**
 * One plain completion for a role: no tools, no lessons / portfolio prompt, one answer text
 * (2026-12-27, the harvest straddle question — straddle-decision.js). Same provider chain as
 * agentLoop (Claude CLI → fallback gateway while its breaker allows it → last resort), one attempt
 * each, all inside `timeoutMs`; the CLI gets at most 2/3 of it when it is first, so a hanging CLI
 * still leaves time for a fallback. A gateway/default role asks the gateway first (at most half of it),
 * then the CLI, then the last resort. An answer that is a tool call or has no text is unusable. Each
 * answered step writes one [LLM_USAGE] line with step=`label`.
 * → { text, model } ; throws when no provider gave a usable text in time. `onFailed` hears of each provider
 * that failed before another one was asked: { provider | model, why, ms, skipped }. `llmTiming` (llm-timing.js):
 * the caller's timer for its message.
 */
export async function singleCompletion(given) {
  const llmTiming = given.llmTiming ?? createLlmTiming();
  const served = createLlmClock(); // the dashboard's latency figures; record only
  const opts = { ...given, llmTiming, served };
  const { role = "MANAGER", system, user, label = "single", usageRole = role, maxTokens = 600 } = opts;
  const record = (answer, model) => promptCapture.capture({
    role: usageRole, label, model, ...(opts.snapshot ? { snapshot: opts.snapshot } : {}), params: { max_tokens: maxTokens, temperature: config.llm.temperature },
    messages: [{ role: "system", content: system }, { role: "user", content: user }], answer,
  });
  try {
    llmTiming.start();
    served.start();
    const done = await completeOnce(opts);
    llmTiming.end();
    served.stop("answer", answeredBy(done.model));
    record({ content: done.text }, done.model);
    return done;
  } catch (error) {
    llmTiming.end({ error: true });
    served.stop(opts.signal?.aborted ? null : failureOf(error));
    record(null, null);
    throw error;
  }
}

/** Who answered, for the dashboard: the gateway under its role id, Claude, or the endpoint of the last resort. */
const answeredBy = (model) => (model === GATEWAY_ROLE_ID ? "gateway" : isClaudeCliModel(model) ? "claude" : "last_resort");

async function completeOnce({
  role = "MANAGER", model = null, system, user, label = "single", timeoutMs = 45_000, maxTokens = 600,
  // Position agent (2026-12-28), a gateway/… role only: the gateway's share of the time (default half), no provider
  // after it, another reasoning effort, the name its [LLM_USAGE] lines carry (AGENT: also its own gateway breaker),
  // and a signal that stops it: no provider is asked after an abort.
  gatewayMs = null, gatewayOnly = false, effort = undefined, usageRole = role, signal = undefined,
  onFailed = null, // record only; must not throw
  llmTiming = null, served = null,
}) {
  let route = routeFor(normalizeLlmModel(model) || DEFAULT_MODEL, role);
  if (gatewayOnly && route.kind !== "gateway") throw new Error("the gateway model is not in use for this role");
  if (effort !== undefined && route.kind === "gateway") route = { ...route, effort };
  const activeModel = route.model;
  const viaRouter = route.kind === "gateway";
  const deadline = Date.now() + timeoutMs;
  const left = () => deadline - Date.now();
  const messages = [{ role: "system", content: system }, { role: "user", content: user }];
  const promptChars = system.length + user.length;
  const textOf = (msg) => {
    if (Array.isArray(msg?.tool_calls) && msg.tool_calls.length) throw new Error("the answer is a tool call");
    const text = typeof msg?.content === "string" ? msg.content.trim() : "";
    if (!text) throw new Error("empty answer");
    return text;
  };
  const viaClient = async (usedModel, provider, viaFallback) => {
    if (left() < 1000) throw new Error("no time left");
    const t0 = Date.now();
    let response;
    try {
      response = await client.chat.completions.create({
        model: usedModel, messages, temperature: config.llm.temperature,
        max_tokens: viaFallback ? fallbackOutputTokens(maxTokens) : maxTokens,
      }, { timeout: left(), maxRetries: 0 });
    } catch (error) {
      // Cut off by this caller's own short budget: says nothing about the provider, raises no alert.
      publicError(error);
      if (!cutOffByOwnBudget(error, left())) recordProviderFailure({ role, model: publicModel(usedModel), error });
      throw error;
    }
    const text = textOf(response?.choices?.[0]?.message);
    recordProviderSuccess({ role, model: publicModel(usedModel), viaFallback, router: viaRouter, took: llmTiming?.took() });
    recordLlmUsage({ role: usageRole, step: label, provider, model: publicModel(usedModel), usage: () => normalizeOpenAiUsage(response.usage), wallMs: Date.now() - t0, promptChars });
    return { text, model: publicModel(usedModel) };
  };

  if (viaRouter) {
    const t0 = Date.now();
    let timer;
    // A gateway cut off by this caller's budget settles its own attempt later, by its own deadline.
    const late = new Promise((resolve) => { timer = setTimeout(() => resolve({ ok: false, reason: "too late", detail: "" }), gatewayMs ?? Math.round(timeoutMs / 2)); });
    const gw = await Promise.race([askPrimaryGateway({ route, role, messages, maxTokens, signal, ...(usageRole === "AGENT" ? { gateway: agentGateway } : {}) }), late]).finally(() => clearTimeout(timer));
    let why = gw.ok ? null : failureLine(gw, t0);
    if (gw.ok) {
      recordGatewayAnswer({ role, took: llmTiming?.took() });
      recordLlmUsage({ role: usageRole, step: label, provider: "gateway-primary", model: GATEWAY_ROLE_ID, usage: () => normalizeOpenAiUsage(gw.usage), wallMs: Date.now() - t0, promptChars });
      try { return { text: textOf(gw.message), model: GATEWAY_ROLE_ID }; } catch (e) { why = e.message; }
    }
    onFailed?.({ provider: "gateway", why: gw.ok ? why : gw.reason, ms: Date.now() - t0, skipped: gw.skipped });
    if (signal?.aborted) throw new Error("aborted");
    if (gatewayOnly) throw new Error(gw.reason === "too late" ? "timed out" : `gateway model failed ${why}`);
    if (!gw.skipped) log("agent", `[LLM_ROUTER] ${label}: gateway model failed ${why}; using ${route.claudeModel}`);
    const cliMs = Math.min(Math.round((left() * 2) / 3), claudeFallbackTimeoutMs());
    const t1 = Date.now();
    try {
      const { text, usage } = await runClaudeCliDetailed(route.claudeModel, user, { systemPrompt: system, effort: CLAUDE_EFFORT_BY_ROLE[role] || "medium", timeoutMs: cliMs });
      if (!text) throw new Error("Empty response from Claude CLI");
      recordClaudeSuccess({ role, model: route.claudeModel, router: true, took: llmTiming?.took() });
      recordLlmUsage({ role: usageRole, step: label, provider: "claude-fallback", model: route.claudeModel, usage, wallMs: Date.now() - t1, promptChars });
      return { text, model: route.claudeModel };
    } catch (cliErr) {
      const ownDeadline = /timed out after/i.test(String(cliErr?.message)) && cliMs < (config.llm?.claudeCliTimeoutMs ?? 240000);
      log("agent", `[CLAUDE_CLI] ${label}: falling back to ${FALLBACK_LLM_MODEL}: ${cliErr?.message || cliErr}`);
      if (!ownDeadline) recordStandbyFailure({ role, model: route.claudeModel, error: cliErr, lastResortModel: FALLBACK_LLM_MODEL, cooldown: getClaudeCliCooldown() });
    }
    if (signal?.aborted) throw new Error("aborted");
    return viaClient(FALLBACK_LLM_MODEL, "fallback-last", true);
  }

  if (!isClaudeCliModel(activeModel)) return viaClient(activeModel, "openai-compatible", false);

  const cfgFb = config.llm?.claudeCliFallbackModel;
  const gwModel = fallbackGateway ? gatewayModel(cfgFb, FALLBACK_LLM_MODEL) : null;
  const lastResort = lastResortFor(cfgFb);
  const cliMs = Math.round((timeoutMs * 2) / 3);
  const t0 = Date.now();
  let claudeText = null;
  try {
    const { text, usage } = await runClaudeCliDetailed(activeModel, user, { systemPrompt: system, effort: CLAUDE_EFFORT_BY_ROLE[role] || "medium", timeoutMs: cliMs });
    if (!text) throw new Error("Empty response from Claude CLI");
    recordClaudeSuccess({ role, model: activeModel, took: llmTiming?.took() });
    recordLlmUsage({ role: usageRole, step: label, provider: "claude-cli", model: activeModel, usage, wallMs: Date.now() - t0, promptChars });
    claudeText = text;
  } catch (cliErr) {
    // Our own short deadline is not evidence that Claude is down: it raises no alert.
    const ownDeadline = /timed out after/i.test(String(cliErr?.message)) && cliMs < (config.llm?.claudeCliTimeoutMs ?? 240000);
    const fb = gwModel && fallbackGateway.available() ? gwName(gwModel) : publicModel(lastResort);
    log("agent", `[CLAUDE_CLI] ${label}: falling back to ${fb}: ${cliErr?.message || cliErr}`);
    if (!ownDeadline) recordClaudeFailure({ role, model: activeModel, error: cliErr, fallbackModel: fb, cooldown: getClaudeCliCooldown() });
    onFailed?.({ model: activeModel, why: cliErr?.message, ms: Date.now() - t0 });
  }
  if (claudeText != null) return { text: claudeText, model: activeModel };

  if (gwModel && fallbackGateway.available() && left() > 1000) {
    const t1 = Date.now();
    let timer;
    const late = new Promise((resolve) => { timer = setTimeout(() => resolve({ ok: false, reason: "too late", detail: "" }), left()); });
    const gw = await Promise.race([
      fallbackGateway.attempt({ model: gwModel, messages, temperature: config.llm.temperature, maxTokens: fallbackOutputTokens(maxTokens) }),
      late,
    ]).finally(() => clearTimeout(timer));
    if (gw.ok) {
      const text = textOf(gw.message);
      if (served) served.provider = "gateway";
      recordProviderSuccess({ role, model: gwName(gwModel), viaFallback: true, took: llmTiming?.took() });
      recordLlmUsage({ role: usageRole, step: label, provider: "fallback-primary", model: gwName(gwModel), usage: () => normalizeOpenAiUsage(gw.usage), wallMs: Date.now() - t1, promptChars });
      return { text, model: gwName(gwModel) };
    }
    log("agent", `[LLM_FALLBACK] ${label}: ${gwName(gwModel)} failed: ${gw.reason}${gw.detail ? ` — ${gw.detail}` : ""}; using ${lastResort}`);
  }
  return viaClient(lastResort, fallbackGateway ? "fallback-last" : "openai-compatible", true);
}

/**
 * Core ReAct agent loop.
 *
 * @param {string} goal - The task description for the agent
 * @param {number} maxSteps - Safety limit on iterations (default 20)
 * @returns {string} - The agent's final text response
 */
export async function agentLoop(goal, maxSteps = config.llm.maxSteps, sessionHistory = [], agentType = "GENERAL", model = null, maxOutputTokens = null, options = {}) {
  // decisionTrace (llm-decision-feed.js): told what each step did; it records, returns nothing and never throws.
  const trace = options.decisionTrace;
  // llmTiming (llm-timing.js): the caller's timer for its message; every loop has its own.
  const llmTiming = options.llmTiming ?? createLlmTiming();
  const served = createLlmClock(); // the dashboard's latency figures; record only
  try {
    const result = await runAgentLoop(goal, maxSteps, sessionHistory, agentType, model, maxOutputTokens, { ...options, llmTiming, served });
    served.stop("timeout"); // still running: the loop ended because the time for an answer was over
    llmTiming.end({ usable: !result.noToolFallback });
    options.research?.finish(result.noToolFallback ? "no decision" : "no deploy call after it"); // nothing when a deploy call ended it
    trace?.done(result);
    return result;
  } catch (error) {
    llmTiming.end({ error: true });
    served.stop(failureOf(error));
    options.research?.finish("the loop failed");
    trace?.error();
    throw error;
  }
}

async function runAgentLoop(goal, maxSteps, sessionHistory, agentType, model, maxOutputTokens, options) {
  // toolGate(name, run): optional wrapper around each executeTool call (efficiency review Q1: the
  // screening cycle passes one only with screeningPollerMode=enforce, to run transaction tools in
  // its exclusive section). Absent → executeTool is called directly, exactly as before.
  const { interactive = false, onToolStart = null, onToolFinish = null, toolGate = null } = options;
  // candidateFacts(pool_address): the shown candidate's figures for a deploy's record, or null.
  // context: the caller put its own environment snapshot into the goal (the screening cycle; env-readers.js); false = none at all.
  const { defaultRangeDeploys = false, candidateFacts = null, context = null, decisionTrace = null, llmTiming, served } = options;
  // research (deploy-research.js): the screening cycle's session for optional reads before the deploy decision.
  // Only a SCREENER loop that is no chat takes one; every other question runs as if none had been passed.
  const research = agentType === "SCREENER" && !interactive ? options.research ?? null : null;
  // The provider order: a gateway/default role starts on the gateway (llm-router.js); a claude-cli/ or
  // plain id behaves as it always has.
  const route = routeFor(normalizeLlmModel(model) || DEFAULT_MODEL, agentType);
  const viaRouter = route.kind === "gateway";
  const resolvedModel = route.model;
  // Build dynamic system prompt with the current wallet and position state (not read for
  // SCREENER — see loadPromptPortfolio)
  const [portfolio, positions] = await loadPromptPortfolio(agentType);
  const stateSummary = getStateSummary();
  const lessons = getLessonsForPrompt({ agentType });
  const perfSummary = getPerformanceSummary();
  const decisionSummary = getDecisionSummary();
  const env = context === false ? null : context ?? loopContext(agentType, { wallet: portfolio, positions });
  const systemPrompt = buildSystemPrompt(agentType, portfolio, positions, stateSummary, lessons, perfSummary, decisionSummary, context == null ? env?.text : null);

  let providerMode = "system";
  let messages = buildMessages(systemPrompt, sessionHistory, goal, providerMode);

  // Track write tools fired this session — prevent the model from calling the same
  // destructive tool twice (e.g. deploy twice, swap twice after auto-swap)
  const ONCE_PER_SESSION = new Set(["deploy_position", "swap_token", "close_position"]);
  // These lock after first attempt regardless of success — retrying them is always wrong
  const NO_RETRY_TOOLS = new Set(["deploy_position"]);
  const firedOnce = new Set();
  const mustUseRealTool = shouldRequireRealToolUse(goal, agentType, interactive);
  let offeredTools = getToolsForRole(agentType, goal); // the schemas every provider is sent
  const permitted = permittedTools(agentType, { research: !!research }); // what may run
  let sawToolCall = false; // a permitted tool was called (a refused one is not tool use)
  let sawTxCall = false; // a transaction tool was called (executed or refused by its checks)
  let deployAddressRefusals = 0; // deploy_position calls answered without using the attempt
  // The SCREENER wanted a pool but never named one that could be tried: a model failure, not a
  // judgment on the candidates, so the next cycle shows them again (screening-poller.js).
  const deployNeverTried = () => agentType === "SCREENER" && deployAddressRefusals > 0 && !firedOnce.has("deploy_position");
  let noToolRetryCount = 0;
  const captureLoop = promptCapture.loop({ role: agentType, snapshot: env });
  const captureStep = research ? (line) => captureLoop({ ...line, label: "deploy_research" }) : captureLoop;
  let deployRefusal = null; // why this loop's deploy attempt was refused: a repeated call is told the same
  let cliCallCounter = 0; // disambiguates synthesized claude-cli tool_call ids
  
  const initialModel = resolvedModel || config.llm?.generalModel || DEFAULT_LLM_MODEL; // fallback for cache check
  let omitToolChoice = _unsupportedToolChoiceModels.has(initialModel);
  // Proactively prompt if we know toolChoice is unsupported but we need a tool, saving a turn
  if (omitToolChoice && mustUseRealTool) {
    messages.push({
      role: providerMode === "system" ? "system" : "user",
      content: providerMode === "system"
        ? "This request requires real tool execution or live tool-backed data. Do not answer from memory or inference. Call the appropriate tool first, then report only the real result."
        : "[SYSTEM REMINDER]\nThis request requires real tool execution or live tool-backed data. Do not answer from memory or inference. Call the appropriate tool first, then report only the real result.",
    });
  }

  // After research has started every answer has an end (research.answerBy); before it, and without it, null.
  const RESEARCH_MIN_MS = 1000;
  const tellResearchOver = () => {
    const note = research?.afterRound();
    if (note) messages.push(providerMode === "system" ? { role: "system", content: note } : { role: "user", content: `[SYSTEM REMINDER]\n${note}` });
  };
  const researchOutOfTime = () => {
    log("agent", "Giving up: no answer in the time that research leaves");
    return sawTxCall
      ? { content: "The model returned no final answer after its tool calls. Review logs for what was done.", userMessage: goal }
      : { content: "No action this cycle — the model gave no answer in the time that research leaves. Will retry on the next cycle.", userMessage: goal, noToolFallback: true };
  };

  let emptyStreak = 0;
  const limitReads = createLimiter(PRIMARY_MAX_PARALLEL_READS); // only used for the gateway's answers
  for (let step = 0; step < maxSteps; step++) {
    log("agent", `Step ${step + 1}/${maxSteps}`);
    decisionTrace?.step();
    if (research?.answerBy() != null) tellResearchOver(); // its time can end in an answer that has to be asked for again
    const answerBy = research?.answerBy() ?? null;
    const timeLeft = () => (answerBy == null ? Infinity : answerBy - Date.now());
    if (timeLeft() < RESEARCH_MIN_MS) return researchOutOfTime();
    /** A provider's part of the time left, so that a hanging one leaves some for the next; null: no such limit. */
    const partOfTime = (part) => (answerBy == null ? null : Math.max(0, Math.round(timeLeft() * part)));
    /** One Claude answer within its own limit or its part. A cut by the part is marked: it is no failure of Claude's. */
    const askClaude = async (cliModel, limitMs) => {
      const part = partOfTime(2 / 3);
      const ask = (ms) => createClaudeCliMessage(messages, cliModel, agentType, offeredTools, ++cliCallCounter, ms);
      if (part == null || part >= limitMs) return ask(limitMs);
      const until = Date.now() + part;
      try { return await withinDeadline(part, part, () => ask(part)); } catch (e) {
        if (e && Date.now() >= until - 50) e.cutByResearch = true;
        throw e;
      }
    };
    if (research) offeredTools = getToolsForRole(agentType, goal, { research: research.open() ? "open" : "over" });
    let fromGateway = false; // the internal gateway answered this step, first or as a fallback

    try {
      const activeModel = resolvedModel;

      // Retry up to 3 times on transient provider errors (502, 503, 529)
      const FALLBACK_MODEL = FALLBACK_LLM_MODEL;
      let response;
      let usedModel = activeModel;
      // Force a tool call on step 0 for action intents — prevents the model from inventing deploy/close outcomes.
      // GENERAL (operator requests) only: a SCREENER or MANAGER cycle must be able to answer NO DEPLOY / HOLD,
      // as it can on Claude, which never receives tool_choice. An invented screening outcome is still
      // refused by the no-tool guard below.
      const ACTION_INTENTS = /\b(deploy|open|add liquidity|close|exit|withdraw|claim|swap|block|unblock)\b/i;
      // Gateway first: only when a text answer would be refused below. A question that merely contains
      // "close" or "open" ("why did you close …") must not force a call; Claude was never forced.
      let toolChoice = (agentType === "GENERAL" && step === 0 && (mustUseRealTool || (!viaRouter && ACTION_INTENTS.test(goal)))) ? "required" : "auto";
      if (toolChoice === "required" && _unsupportedRequiredModels.has(usedModel)) {
        toolChoice = "auto";
      }
      let lastResortBy = null; // gateway first: when the last resort's one attempt ends
      llmTiming.start(); // until this step's answer is in hand; keeps running over an error that is retried
      served.start();

      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          // ── Gateway first ────────────────────────────────────────────────
          // One attempt (none while its breaker is open); any failure, an empty or malformed
          // answer included, gives this step to Claude, and a Claude failure to the last resort
          // on the retry loop below. The next step starts on the gateway again: the transcript is
          // provider-neutral (gatewayMessages / buildTranscript / plain OpenAI fields).
          if (viaRouter && usedModel === activeModel) {
            const t0 = Date.now();
            const gw = await gatewayWithin(partOfTime(1 / 2), (signal) => askPrimaryGateway({ route, role: agentType, messages, tools: offeredTools, toolChoice, maxTokens: maxOutputTokens ?? config.llm.maxTokens, parallelReads: research?.open() === true, signal }));
            if (gw.ok) {
              response = { choices: [{ message: gw.message }] };
              fromGateway = true;
              recordGatewayAnswer({ role: agentType, took: llmTiming.took() });
              recordLlmUsage({ role: agentType, step, provider: "gateway-primary", model: GATEWAY_ROLE_ID, usage: () => normalizeOpenAiUsage(gw.usage), wallMs: Date.now() - t0, promptChars: () => messagesChars(messages) });
              break;
            }
            if (!gw.skipped) log("agent", `[LLM_ROUTER] gateway model failed ${failureLine(gw, t0)}; using ${route.claudeModel}`);
            decisionTrace?.failed({ provider: "gateway", why: gw.reason, ms: Date.now() - t0, skipped: gw.skipped });
            usedModel = route.claudeModel;
            const t1 = Date.now();
            try {
              const cli = await askClaude(usedModel, claudeFallbackTimeoutMs());
              response = { choices: [{ message: cli.message }] };
              recordClaudeSuccess({ role: agentType, model: usedModel, router: true, took: llmTiming.took() });
              recordLlmUsage({ role: agentType, step, provider: "claude-fallback", model: usedModel, usage: cli.usage, wallMs: Date.now() - t1, promptChars: () => cli.promptChars });
              break;
            } catch (cliErr) {
              log("agent", `[CLAUDE_CLI] falling back to ${FALLBACK_MODEL}: ${cliErr?.message || cliErr}`);
              if (!cliErr?.cutByResearch) recordStandbyFailure({ role: agentType, model: usedModel, error: cliErr, lastResortModel: FALLBACK_MODEL, cooldown: getClaudeCliCooldown() });
              decisionTrace?.failed({ model: usedModel, why: cliErr?.message, ms: Date.now() - t1 });
              usedModel = FALLBACK_MODEL;
              lastResortBy = Math.min(Date.now() + ROUTER_LAST_RESORT_TIMEOUT_MS, answerBy ?? Infinity);
              continue; // this step on the last resort
            }
          }
          // ── Claude Code CLI backend ──────────────────────────────────────
          // When the resolved model is prefixed `claude-cli/`, route this
          // completion through `claude -p` instead of the OpenAI client. On
          // CLI failure/rate-limit: one attempt on the fallback gateway when it
          // is configured and its breaker allows it, then (or directly, without
          // a gateway) the existing retry loop re-issues via the OpenAI client.
          // Dormant when no claude-cli/ model is configured.
          if (isClaudeCliModel(usedModel)) {
            const t0 = Date.now();
            try {
              const cli = await askClaude(usedModel, config.llm?.claudeCliTimeoutMs ?? 240000);
              response = { choices: [{ message: cli.message }] };
              recordClaudeSuccess({ role: agentType, model: usedModel, took: llmTiming.took() });
              recordLlmUsage({ role: agentType, step, provider: "claude-cli", model: usedModel, usage: cli.usage, wallMs: Date.now() - t0, promptChars: () => cli.promptChars });
            } catch (cliErr) {
              // The fallback MUST be a non-CLI model, else we'd loop the CLI path
              // and never obtain a response. Ignore a misconfigured claude-cli/ fallback.
              const cfgFb = config.llm?.claudeCliFallbackModel;
              const gwModel = fallbackGateway ? gatewayModel(cfgFb, FALLBACK_MODEL) : null;
              const useGateway = !!gwModel && fallbackGateway.available();
              // With a gateway configured, cfgFb is ITS model and never goes to `client`.
              const lastResort = lastResortFor(cfgFb);
              const fb = useGateway ? gwName(gwModel) : publicModel(lastResort);
              log("agent", `[CLAUDE_CLI] falling back to ${fb}: ${cliErr?.message || cliErr}`);
              if (!cliErr?.cutByResearch) recordClaudeFailure({ role: agentType, model: usedModel, error: cliErr, fallbackModel: fb, cooldown: getClaudeCliCooldown() });
              decisionTrace?.failed({ model: usedModel, why: cliErr?.message, ms: Date.now() - t0 });
              response = undefined;
              if (useGateway) {
                const t0 = Date.now();
                const gw = await gatewayWithin(partOfTime(1 / 2), (signal) => fallbackGateway.attempt({
                  model: gwModel, messages, tools: offeredTools, toolChoice,
                  temperature: config.llm.temperature, maxTokens: fallbackOutputTokens(maxOutputTokens ?? config.llm.maxTokens), signal,
                }));
                if (gw.ok) {
                  usedModel = gwName(gwModel);
                  fromGateway = true;
                  response = { choices: [{ message: gw.message }] };
                  recordProviderSuccess({ role: agentType, model: usedModel, viaFallback: true, took: llmTiming.took() });
                  recordLlmUsage({ role: agentType, step, provider: "fallback-primary", model: usedModel, usage: () => normalizeOpenAiUsage(gw.usage), wallMs: Date.now() - t0, promptChars: () => messagesChars(messages) });
                  break;
                }
                log("agent", `[LLM_FALLBACK] ${gwName(gwModel)} failed after ${((Date.now() - t0) / 1000).toFixed(1)}s: ${gw.reason}${gw.detail ? ` — ${gw.detail}` : ""}${gw.outage ? "" : " (request refused, not an outage)"}; using ${lastResort}`);
              }
              usedModel = lastResort;
              continue; // retry this step on the existing client
            }
          } else {
          const reqParams = {
            model: usedModel,
            messages,
            tools: offeredTools,
            temperature: config.llm.temperature,
            max_tokens: usedModel === activeModel ? maxOutputTokens ?? config.llm.maxTokens : fallbackOutputTokens(maxOutputTokens ?? config.llm.maxTokens),
          };
          if (!omitToolChoice) reqParams.tool_choice = toolChoice;
          const t0 = Date.now();
          const by = lastResortBy ?? answerBy;
          response = by == null ? await client.chat.completions.create(reqParams)
            : await withinDeadline(by - Date.now(), ROUTER_LAST_RESORT_TIMEOUT_MS, (signal) => client.chat.completions.create(reqParams, { signal, maxRetries: 0 }));
          if (response?.choices?.length) {
            recordProviderSuccess({ role: agentType, model: publicModel(usedModel), viaFallback: usedModel !== activeModel, router: viaRouter, took: llmTiming.took() });
            recordLlmUsage({ role: agentType, step, provider: fallbackGateway && usedModel !== activeModel ? "fallback-last" : "openai-compatible", model: publicModel(usedModel), usage: () => normalizeOpenAiUsage(response.usage), wallMs: Date.now() - t0, promptChars: () => messagesChars(messages) });
          }
          }
        } catch (caught) {
          const error = publicError(caught);
          if (answerBy != null && timeLeft() <= 250) { // the time ended, whatever was tried last
            captureStep({ step, model: publicModel(usedModel), messages, tools: offeredTools, answer: null });
            if (!caught?.ownDeadline) recordProviderFailure({ role: agentType, model: publicModel(usedModel), error });
            throw Object.assign(new Error("no answer in the time that research leaves"), { researchTimeUp: true });
          }
          if (providerMode === "system" && isSystemRoleError(error)) {
            providerMode = "user_embedded";
            // Mid-loop (gateway or Claude answered earlier steps) the history must survive the switch.
            messages = viaRouter ? withoutSystemRole(messages) : buildMessages(systemPrompt, sessionHistory, goal, providerMode);
            log("agent", "Provider rejected system role — retrying with embedded system instructions");
            attempt -= 1;
            continue;
          }
          if (toolChoice === "required" && isToolChoiceRequiredError(error)) {
            toolChoice = "auto";
            _unsupportedRequiredModels.add(usedModel);
            log("agent", `Provider rejected tool_choice=required — retrying with tool_choice=auto (cached for ${publicModel(usedModel)})`);
            attempt -= 1;
            continue;
          }
          if (!omitToolChoice && isThinkingModeToolChoiceError(error)) {
            omitToolChoice = true;
            _unsupportedToolChoiceModels.add(usedModel);
            log("agent", `Provider thinking mode does not support tool_choice — retrying without it (cached for ${publicModel(usedModel)})`);
            attempt -= 1;
            continue;
          }
          
          const errMsg = String(error?.message || error?.error?.message || error || "");
          // A configured fallback model this endpoint does not have (e.g. the gateway's model left in
          // claudeCliFallbackModel after its env pair was removed): use the built-in one. Cannot
          // loop — the condition is false once usedModel is FALLBACK_MODEL.
          if (usedModel !== activeModel && usedModel !== FALLBACK_MODEL &&
              (error.status === 404 || (error.status === 400 && /model/i.test(errMsg)))) {
            if (!_refusedFallbackModels.has(usedModel)) {
              _refusedFallbackModels.add(usedModel);
              log("agent", `Fallback model ${publicModel(usedModel)} was refused (HTTP ${error.status}) — using ${FALLBACK_MODEL}; set claudeCliFallbackModel to a model this endpoint has (logged once)`);
            }
            usedModel = FALLBACK_MODEL;
            attempt -= 1;
            continue;
          }
          const isTransient = errMsg.includes("ECONNRESET") ||
                              errMsg.includes("ETIMEDOUT") ||
                              errMsg.includes("fetch failed") ||
                              errMsg.includes("502") ||
                              errMsg.includes("503") ||
                              errMsg.includes("504") ||
                              error.status === 429 ||
                              error.status === 502 ||
                              error.status === 503 ||
                              error.status === 504;
          const wait = (attempt + 1) * 3000;
          if (isTransient && attempt < 2 && lastResortBy == null && wait < timeLeft()) {
            log("agent", `Transient LLM error (${errMsg}), retrying in ${wait / 1000}s (attempt ${attempt + 1}/3)`);
            await new Promise((r) => setTimeout(r, wait));
            continue;
          }
          captureStep({ step, model: publicModel(usedModel), messages, tools: offeredTools, answer: null });
          recordProviderFailure({ role: agentType, model: publicModel(usedModel), error });
          throw error;
        }
        if (response.choices?.length) break;
        if (lastResortBy != null) { // one attempt, and nothing is left behind it
          recordProviderFailure({ role: agentType, model: publicModel(usedModel), error: new Error(`no choices in the answer${response.error?.code ? ` (error ${response.error.code})` : ""}`) });
          break;
        }
        const errCode = response.error?.code;
        if (errCode === 502 || errCode === 503 || errCode === 529) {
          const wait = (attempt + 1) * 5000;
          if (wait >= timeLeft()) break;
          if (attempt === 1 && usedModel !== FALLBACK_MODEL) {
            usedModel = FALLBACK_MODEL;
            log("agent", `Switching to fallback model ${FALLBACK_MODEL}`);
          } else {
            log("agent", `Provider error ${errCode}, retrying in ${wait / 1000}s (attempt ${attempt + 1}/3)`);
            await new Promise((r) => setTimeout(r, wait));
          }
        } else {
          break;
        }
      }

      if (!response.choices?.length) {
        log("error", `Bad API response: ${publicText(JSON.stringify(response)).slice(0, 200)}`);
        throw new Error(`API returned no choices: ${publicText(response.error?.message || JSON.stringify(response))}`);
      }
      llmTiming.stop();
      const msg = response.choices[0].message;
      decisionTrace?.answered({ provider: fromGateway ? "gateway" : null, model: usedModel });
      captureStep({
        step, model: publicModel(usedModel), messages, tools: offeredTools, answer: msg,
        params: { temperature: config.llm.temperature, max_tokens: maxOutputTokens ?? config.llm.maxTokens, tool_choice: toolChoice },
      });
      const fromClaude = isClaudeCliModel(usedModel);
      // Checked before any argument repair below. Claude's wrapper serialises the arguments itself
      // (actionToMessage), so they are always valid there; a gateway answer was checked already.
      const callProblem = fromClaude ? null : toolCallProblem(response.choices[0], TX_TOOLS, STATE_TOOLS);
      if (callProblem) {
        log("agent", `Answer from ${publicModel(usedModel)} dropped, no tool executed: ${callProblem}`);
        msg.content = null;
        msg.tool_calls = undefined;
      }
      // An empty or dropped answer is no usable one: the step is asked again.
      served.stop(msg.content || msg.tool_calls?.length ? "answer" : "error", fromGateway ? "gateway" : answeredBy(usedModel));
      // Repair malformed tool call JSON before pushing to history —
      // the API rejects the next request if history contains invalid JSON args
      if (msg.tool_calls) {
        for (const tc of msg.tool_calls) {
          if (tc.function?.arguments) {
            try {
              JSON.parse(tc.function.arguments);
            } catch {
              try {
                tc.function.arguments = JSON.stringify(JSON.parse(jsonrepair(tc.function.arguments)));
                log("warn", `Repaired malformed JSON args for ${tc.function.name}`);
              } catch {
                tc.function.arguments = "{}";
                log("error", `Could not repair JSON args for ${tc.function.name} — cleared to {}`);
              }
            }
          }
        }
      }
      messages.push(msg);

      // Remember the latest non-empty assistant text — the screener states its
      // CONFIDENCE/THESIS lines here, in the turn that also carries the deploy call.

      // If the model didn't call any tools, it's done
      if (!msg.tool_calls || msg.tool_calls.length === 0) {
        // Hermes sometimes returns null content — pop the empty message and retry once
        if (!msg.content) {
          messages.pop(); // remove the empty assistant message
          // Every provider of the step came back empty (e.g. all output spent on reasoning).
          if (!fromClaude && ++emptyStreak >= 3) {
            log("agent", "Giving up after 3 empty answers in a row");
            return sawTxCall
              ? { content: "The model returned no final answer after its tool calls. Review logs for what was done.", userMessage: goal }
              : { content: "No action this cycle — the model returned an empty answer. Will retry on the next cycle.", userMessage: goal, noToolFallback: true };
          }
          log("agent", "Empty response, retrying...");
          continue;
        }
        emptyStreak = 0;
        // Narrow bypass: a SCREENER turn that explicitly declares a structured
        // no-deploy decision (see llm-cli.js buildClaudeSystemPrompt and the
        // screening goal's report format) is accepted, from any provider, as final
        // without the retry loop below — it's a legitimate, clearly-marked
        // decision, not a hallucinated-action risk. All other
        // text-only finals (any model, any role) keep the existing 3x retry guard.
        const isNoDeployFinal = mustUseRealTool && !sawToolCall &&
          agentType === "SCREENER" && isNoDeployAnswer(msg.content);
        if (isNoDeployFinal) {
          log("agent", `Accepted structured NO DEPLOY final (${fromClaude ? "claude-cli" : publicModel(usedModel)}, no retry)`);
        } else if (mustUseRealTool && !sawToolCall) {
          noToolRetryCount += 1;
          messages.pop();
          log("agent", `Rejected no-tool final answer (${noToolRetryCount}/3) for tool-required request`);
          if (noToolRetryCount >= 3) {
            // The model declined to emit a tool call (a known thinking-model
            // quirk). This is a non-event for cron cycles — surface it calmly,
            // not as an error, and flag it so callers can present it gracefully.
            log("agent", "Giving up after 3 no-tool retries — returning no-action result");
            return {
              content: "No action this cycle — the model returned no tool call. Will retry on the next cycle.",
              userMessage: goal,
              noToolFallback: true,
            };
          }
          messages.push({
            role: providerMode === "system" ? "system" : "user",
            content: research?.rounds() ? `${providerMode === "system" ? "" : "[SYSTEM REMINDER]\n"}That is neither a deploy_position call nor an answer that begins with NO DEPLOY. Give one of the two now.` : providerMode === "system"
              ? "You have not used any tool yet. This request requires real tool execution or live tool-backed data. Do not answer from memory or inference. Call the appropriate tool first, then report only the real result."
              : "[SYSTEM REMINDER]\nYou have not used any tool yet. This request requires real tool execution or live tool-backed data. Do not answer from memory or inference. Call the appropriate tool first, then report only the real result.",
          });
          continue;
        }
        log("agent", "Final answer reached");
        log("agent", msg.content);
        return { content: msg.content, userMessage: goal, ...(deployNeverTried() ? { noToolFallback: true } : {}) };
      }
      emptyStreak = 0;

      // A tool outside the role's permitted set: refused before the once-per-session check, the deploy
      // claim, the callbacks, the toolGate and the executor. The model gets an error result.
      const refuseToolCall = (toolCall) => {
        const name = cleanName(toolNameOf(toolCall));
        log("agent", `[TOOL_ROLE] ${agentType}: refused ${name} (not permitted for this role)`);
        return {
          role: "tool",
          tool_call_id: toolCall.id,
          content: JSON.stringify({ error: `Tool ${name} is not available to this role. Nothing was executed.` }),
        };
      };

      // One read of the research phase: answered by its session, never by the executor. It is not "tool use" for the
      // guard above, so a text that claims a deploy is still refused.
      const runResearchRead = async (toolCall, allowed, why) => {
        const name = toolNameOf(toolCall);
        let args = {};
        try { args = JSON.parse(toolCall.function.arguments || "{}"); } catch { /* the session refuses it */ }
        const sanitized = sanitizeModelToolArgs(name, args, RESEARCH_TOOLS);
        if (sanitized.dropped.length) log("agent", droppedArgsLogLine(name, sanitized.dropped));
        const result = allowed ? await research.read(name, sanitized.args) : { not_available: why };
        return { role: "tool", tool_call_id: toolCall.id, content: jsonForModel(result) };
      };

      const firedBefore = new Set(firedOnce); // once-per-session tools used up before this answer
      const runToolCall = async (toolCall) => {
        const functionName = toolNameOf(toolCall);
        let functionArgs;

        try {
          functionArgs = JSON.parse(toolCall.function.arguments);
        } catch {
          try {
            functionArgs = JSON.parse(jsonrepair(toolCall.function.arguments));
            log("warn", `Repaired malformed JSON args for ${functionName}`);
          } catch (parseError) {
            log("error", `Failed to parse args for ${functionName}: ${parseError.message}`);
            functionArgs = {};
          }
        }
        // The one place a model's arguments enter execution, whatever provider answered: only what
        // the tool's schema declares goes on (tool-args.js).
        const sanitized = sanitizeModelToolArgs(functionName, functionArgs);
        functionArgs = sanitized.args;
        if (sanitized.dropped.length) log("agent", droppedArgsLogLine(functionName, sanitized.dropped));

        // A deploy whose pool_address cannot be an address (e.g. the pair name) could never reach a
        // pool: tell the model, keep the cycle's attempt, no callback, no toolGate, no executor.
        if (functionName === "deploy_position" && !firedOnce.has(functionName) &&
            deployAddressRefusals < MAX_DEPLOY_ADDRESS_REFUSALS && !isAddressShaped(functionArgs.pool_address)) {
          deployAddressRefusals += 1;
          // For the operator's chat the refusal is an answer to work with (ask for the address); a
          // screening cycle must still produce a real call or a NO DEPLOY.
          if (agentType !== "SCREENER") sawToolCall = true;
          log("agent", `[DEPLOY_ADDRESS] deploy_position refused (${deployAddressRefusals}/${MAX_DEPLOY_ADDRESS_REFUSALS}): pool_address ${functionArgs.pool_address == null ? "missing" : `"${cleanName(functionArgs.pool_address)}" is not an address`} — attempt not used`);
          return {
            role: "tool",
            tool_call_id: toolCall.id,
            content: JSON.stringify({
              blocked: true,
              reason: "pool_address must be the pool's address (base58, 32-44 characters, no spaces), not its name. Nothing was executed and the deploy attempt is not used. Call deploy_position again with the address given for that pool (in a candidate block: pool_address on the POOL line).",
            }),
          };
        }
        // After research the chosen pool is read again; what changed goes to the model once (deploy-research.js).
        if (research && functionName === "deploy_position" && !firedOnce.has(functionName)) {
          const held = await research.beforeDeploy(functionArgs.pool_address, step);
          if (held) {
            if (held.final) {
              firedOnce.add(functionName);
              deployRefusal = held.result.reason;
              decisionTrace?.tool({ name: functionName, args: functionArgs, result: held.result });
            }
            return { role: "tool", tool_call_id: toolCall.id, content: JSON.stringify(held.result) };
          }
        }
        sawToolCall = true;
        if (TX_TOOLS.has(functionName)) sawTxCall = true;

        // Block once-per-session tools from firing a second time
        if (ONCE_PER_SESSION.has(functionName) && firedOnce.has(functionName)) {
          // A second call in the SAME answer gets no callback: callers read the outcome of the
          // cycle's deploy from the last one, and this refusal says nothing about that deploy.
          const sameAnswer = !firedBefore.has(functionName);
          log("agent", `Blocked duplicate ${functionName} call — already executed ${sameAnswer ? "by an earlier call in the same answer" : "this session"}`);
          // A close the model decided and that never ran; a second deploy call is the same decision again.
          if (functionName === "close_position") decisionTrace?.tool({ name: functionName, args: functionArgs, result: { blocked: true, reason: "only one close per run: not attempted" } });
          if (!sameAnswer) await onToolFinish?.({
            name: functionName,
            args: functionArgs,
            result: { blocked: true, reason: `${functionName} already attempted this session — do not retry. If it failed, report the error and stop.` },
            success: false,
            step,
          });
          return {
            role: "tool",
            tool_call_id: toolCall.id,
            content: JSON.stringify({
              blocked: true, reason: `${functionName} already attempted this session — do not retry. If it failed, report the error and stop.`,
              ...(functionName === "deploy_position" && deployRefusal ? { first_refusal: deployRefusal } : {}),
            }),
          };
        }

        // Lock deploy_position at its first attempt, before it runs, regardless of outcome —
        // retrying is never right, and an answer can carry several calls.
        if (NO_RETRY_TOOLS.has(functionName)) firedOnce.add(functionName);

        await onToolStart?.({ name: functionName, args: functionArgs, step });

        // defaultRangeDeploys: the goal left the range to the bot (a screening cycle), so the bins in
        // the call are the formula's and the executor may open its own shape (runup-entry.js).
        // modelCall: the pool's figures are not in the tool's schema; the executor fills them, first from the
        // candidate row this loop's goal showed (deploy-facts.js).
        // llmTook: what the bot waited for the model up to this call, for the notice of what the tool did.
        // atTurn: the toolGate's last question before the tool really runs (wallet-ops.js); nothing else gets through.
        const execute = ({ atTurn } = {}) => (functionName === "deploy_position"
          ? executeTool(functionName, functionArgs, { ...(defaultRangeDeploys ? { defaultRange: true } : {}), modelCall: { poolFacts: candidateFacts?.(functionArgs.pool_address) ?? null }, atTurn, llmTook: llmTiming.took() })
          : executeTool(functionName, functionArgs, { atTurn, llmTook: llmTiming.took() }));
        const result = typeof toolGate === "function" ? await toolGate(functionName, execute, functionArgs) : await execute();
        if (TX_TOOLS.has(functionName)) decisionTrace?.tool({ name: functionName, args: functionArgs, result });
        if (functionName === "deploy_position" && result?.position) research?.deployed(result.position);
        await onToolFinish?.({
          name: functionName,
          args: functionArgs,
          result,
          success: result?.success !== false && !result?.error && !result?.blocked,
          step,
        });

        // For close/swap: only lock on success so genuine failures can be retried
        if (ONCE_PER_SESSION.has(functionName) && result.success === true) firedOnce.add(functionName);

        // A deploy that did not happen: what is left to do, so the model does not have to guess it.
        let next = null;
        if (functionName === "deploy_position" && (result?.blocked || result?.error || result?.success === false)) {
          deployRefusal = String(result.reason ?? result.error ?? "the deploy failed").slice(0, 300);
          next = {
            attempt_used: true,
            next: agentType === "SCREENER" && !interactive
              ? "Report NO DEPLOY and give this reason as stated here. The cycle's one deploy attempt is used; do not call deploy_position again."
              : "Tell the operator this reason as stated here. Do not call deploy_position again; another attempt needs a new message.",
          };
        }

        const shown = toolResultForModel(functionName, result, { solMode: !!config.management.solMode, screeningWindow: config.screening.timeframe || "1h" });
        return {
          role: "tool",
          tool_call_id: toolCall.id,
          // jsonForModel: the display-only market-price fields (market-pnl.js) never reach a model.
          // Nor does the bot-holder share (bot-share.js).
          // toolResultForModel: fields named *_usd that hold SOL are named *_sol (model-view.js).
          content: jsonForModel(next ? { ...shown, ...next } : shown),
        };
      };
      // Tools that send transactions run one at a time in the order of the calls, so each one's
      // checks (free slots, duplicates, balance) see what the previous one did. The rest run in parallel.
      let lastTx = null;
      const callsDeploy = msg.tool_calls.some((t) => toolNameOf(t) === "deploy_position");
      const reads = research ? msg.tool_calls.filter((t) => RESEARCH_TOOL_NAMES.includes(toolNameOf(t))) : [];
      const round = research?.startRound(reads, { withDeploy: callsDeploy });
      const readsBefore = research?.readsSoFar();
      const toolResults = await Promise.all(msg.tool_calls.map((toolCall) => {
        if (!permitted.has(toolNameOf(toolCall))) return refuseToolCall(toolCall);
        if (reads.includes(toolCall)) return runResearchRead(toolCall, reads.indexOf(toolCall) < round.n, round.why);
        if (!TX_TOOLS.has(toolNameOf(toolCall))) return usedModel === GATEWAY_ROLE_ID ? limitReads(() => runToolCall(toolCall)) : runToolCall(toolCall);
        lastTx = lastTx ? lastTx.then(() => runToolCall(toolCall)) : runToolCall(toolCall);
        return lastTx;
      }));

      messages.push(...toolResults);
      // With research every permitted tool is a read or the deploy: what is left are calls that were refused.
      const onlyRefused = !!research && !reads.length && !callsDeploy;
      if (onlyRefused) research.refusedRound();
      if (reads.length || onlyRefused) {
        if (round.n) research.logRound(readsBefore);
        tellResearchOver();
        if (research.exhausted()) {
          log("agent", "Giving up: the model still asks for data after its research was over");
          if (sawTxCall) return { content: "The model kept asking for data after its tool calls and gave no final answer. Review logs for what was done.", userMessage: goal };
          return { content: "No action this cycle — the model kept asking for data after its research was over. Will retry on the next cycle.", userMessage: goal, noToolFallback: true };
        }
      }
    } catch (error) {
      if (error?.researchTimeUp) {
        if (research.timeUp()) continue; // one more answer, for the decision alone
        return researchOutOfTime();
      }
      log("error", `Agent loop error at step ${step}: ${error.message}`);

      // If it's a rate limit, wait and retry (not behind the gateway: the whole chain has failed then)
      if (error.status === 429 && !viaRouter && timeLeft() > 31_000) {
        log("agent", "Rate limited, waiting 30s...");
        await sleep(30000);
        continue;
      }

      // For other errors, break the loop
      throw error;
    }
  }

  log("agent", "Max steps reached without final answer");
  // A SCREENER that never got a permitted tool call through (only refusals, or none) made no
  // judgment on the candidates: a model failure, like the no-tool exits above.
  const failed = (agentType === "SCREENER" && !sawToolCall) || deployNeverTried();
  return { content: "Max steps reached. Review logs for partial progress.", userMessage: goal, ...(failed ? { noToolFallback: true } : {}) };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
