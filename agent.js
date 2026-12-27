import OpenAI from "openai";
import { jsonrepair } from "jsonrepair";
import { buildSystemPrompt } from "./prompt.js";
import { executeTool, TX_TOOLS } from "./tools/executor.js";
import { tools } from "./tools/definitions.js";
import { sanitizeModelToolArgs, droppedArgsLogLine, cleanName } from "./tool-args.js";

// Cache unsupported model capabilities to avoid repeating API failures across cycles
const _unsupportedRequiredModels = new Set();
const _unsupportedToolChoiceModels = new Set();
// Fallback models the existing endpoint refused (logged once each)
const _refusedFallbackModels = new Set();
const MANAGER_TOOLS  = new Set(["close_position", "claim_fees", "swap_token", "get_position_pnl", "simulate_pnl_curve", "predict_range_survival", "get_my_positions", "get_wallet_positions", "get_wallet_balance", "set_position_note"]);
const SCREENER_TOOLS = new Set(["deploy_position", "get_active_bin", "get_top_candidates", "check_smart_wallets_on_pool", "get_token_holders", "get_token_narrative", "get_token_info", "search_pools", "get_pool_memory", "simulate_pool", "get_wallet_balance", "get_my_positions"]);
const GENERAL_INTENT_ONLY_TOOLS = new Set([
  "self_update",
  "update_config",
  "add_to_blacklist",
  "remove_from_blacklist",
  "block_deployer",
  "unblock_deployer",
  "add_pool_note",
  "set_position_note",
  "add_smart_wallet",
  "remove_smart_wallet",
  "add_lesson",
  "pin_lesson",
  "unpin_lesson",
  "clear_lessons",
  "add_strategy",
  "remove_strategy",
  "set_active_strategy",
]);

// Intent → tool subsets for GENERAL role
const INTENT_TOOLS = {
  decisions:   new Set(["get_recent_decisions"]),
  deploy:      new Set(["deploy_position", "get_top_candidates", "get_active_bin", "get_pool_memory", "check_smart_wallets_on_pool", "get_token_holders", "get_token_narrative", "get_token_info", "search_pools", "get_wallet_balance", "get_my_positions", "add_pool_note"]),
  close:       new Set(["close_position", "get_my_positions", "get_position_pnl", "get_wallet_balance", "swap_token"]),
  claim:       new Set(["claim_fees", "get_my_positions", "get_position_pnl", "get_wallet_balance"]),
  swap:        new Set(["swap_token", "get_wallet_balance"]),
  config:      new Set(["update_config"]),
  blocklist:   new Set(["add_to_blacklist", "remove_from_blacklist", "list_blacklist", "block_deployer", "unblock_deployer", "list_blocked_deployers"]),
  selfupdate:  new Set(["self_update"]),
  balance:     new Set(["get_wallet_balance", "get_my_positions", "get_wallet_positions"]),
  positions:   new Set(["get_my_positions", "get_position_pnl", "get_wallet_balance", "set_position_note", "get_wallet_positions", "get_recent_decisions"]),
  strategy:    new Set(["list_strategies", "get_strategy", "add_strategy", "update_strategy", "delete_strategy", "remove_strategy", "set_active_strategy"]),
  screen:      new Set(["get_top_candidates", "get_token_holders", "get_token_narrative", "get_token_info", "search_pools", "check_smart_wallets_on_pool", "get_pool_detail", "get_my_positions"]),
  memory:      new Set(["get_pool_memory", "add_pool_note", "list_blacklist", "add_to_blacklist", "remove_from_blacklist"]),
  smartwallet: new Set(["add_smart_wallet", "remove_smart_wallet", "list_smart_wallets", "check_smart_wallets_on_pool"]),
  study:       new Set(["study_top_lpers", "get_top_lpers", "get_pool_detail", "search_pools", "get_token_info", "add_smart_wallet", "list_smart_wallets"]),
  performance: new Set(["get_performance_history", "get_my_positions", "get_position_pnl"]),
  lessons:     new Set(["add_lesson", "pin_lesson", "unpin_lesson", "list_lessons", "clear_lessons"]),
};

const INTENT_PATTERNS = [
  { intent: "decisions",   re: /\b(why did you|why'd you|why was (?:this|that|it)|what made you|what was the reason|why no deploy|why didn't you deploy|why did you close|why did you deploy|why did you skip|why.*rebalance|rebalanced?|drift|drifting)\b/i },
  { intent: "deploy",      re: /\b(deploy|open|add liquidity|lp into|invest in)\b/i },
  { intent: "close",       re: /\b(close|exit|withdraw|remove liquidity|shut down)\b/i },
  { intent: "claim",       re: /\b(claim|harvest|collect)\b.*\bfee/i },
  { intent: "swap",        re: /\b(swap|convert|sell|exchange)\b/i },
  { intent: "selfupdate",  re: /\b(self.?update|git pull|pull latest|update (the )?bot|update (the )?agent|update yourself)\b/i },
  { intent: "blocklist",   re: /\b(blacklist|block|unblock|blocklist|blocked deployer|rugger|block dev|block deployer)\b/i },
  { intent: "config",      re: /\b(config|setting|threshold|update|set |change)\b/i },
  { intent: "balance",     re: /\b(balance|wallet|sol|how much)\b/i },
  { intent: "positions",   re: /\b(position|portfolio|open|pnl|yield|range|drift|drifting)\b/i },
  { intent: "strategy",    re: /\b(strategy|strategies)\b/i },
  { intent: "screen",      re: /\b(screen|candidate|find pool|search|research|token)\b/i },
  { intent: "memory",      re: /\b(memory|pool history|note|remember)\b/i },
  { intent: "smartwallet", re: /\b(smart wallet|kol|whale|watch.?list|add wallet|remove wallet|list wallet|tracked wallet|check pool|who.?s in|wallets in|add to (smart|watch|kol))\b/i },
  { intent: "study",       re: /\b(study top|top lpers?|best lpers?|who.?s lping|lp behavior|lpers?)\b/i },
  { intent: "performance", re: /\b(performance|history|how.?s the bot|how.?s it doing|stats|report)\b/i },
  { intent: "lessons",     re: /\b(lesson|learned|teach|pin|unpin|clear lesson|what did you learn)\b/i },
];

// What a role may RUN, whatever schemas a call was sent: GENERAL is the operator's chat and may run
// every tool (operator decision 2026-12-25), so its intent sets above only choose which schemas are sent.
const ALL_TOOLS = new Set(tools.map((t) => t.function.name));
const permittedTools = (agentType) => (agentType === "MANAGER" ? MANAGER_TOOLS : agentType === "SCREENER" ? SCREENER_TOOLS : ALL_TOOLS);

function getToolsForRole(agentType, goal = "") {
  if (agentType === "MANAGER")  return tools.filter(t => MANAGER_TOOLS.has(t.function.name));
  if (agentType === "SCREENER") return tools.filter(t => SCREENER_TOOLS.has(t.function.name));

  // GENERAL: match intent from goal, combine matched tool sets
  const matched = new Set();
  for (const { intent, re } of INTENT_PATTERNS) {
    if (re.test(goal)) {
      for (const t of INTENT_TOOLS[intent]) matched.add(t);
    }
  }

  // Fall back to all tools if no intent matched
  if (matched.size === 0) return tools.filter(t => !GENERAL_INTENT_ONLY_TOOLS.has(t.function.name));
  return tools.filter(t => matched.has(t.function.name));
}
import { getWalletBalances } from "./tools/wallet.js";
import { getMyPositions } from "./tools/dlmm.js";
import { log } from "./logger.js";
import { config, DEFAULT_LLM_BASE_URL, DEFAULT_LLM_MODEL, FALLBACK_LLM_MODEL, normalizeLlmModel } from "./config.js";
import { getStateSummary } from "./state.js";
import { getLessonsForPrompt, getPerformanceSummary } from "./lessons.js";
import { getDecisionSummary } from "./decision-log.js";
import { jsonForModel } from "./market-pnl.js";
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
} from "./llm-status.js";
import { createBreaker, createFallbackGateway, fallbackOutputTokens, FALLBACK_PROBE_GRACE_MS, gatewayEnv, gatewayModel, toolCallProblem, toolNameOf } from "./llm-fallback.js";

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
const fallbackGateway = GATEWAY_ENV && createFallbackGateway({
  ...GATEWAY_ENV,
  timeoutMs: config.llm.fallbackTimeoutMs,
  txTools: TX_TOOLS,
  client: new OpenAI({
    baseURL: GATEWAY_ENV.baseUrl,
    apiKey: GATEWAY_ENV.apiKey,
    timeout: config.llm.fallbackTimeoutMs,
    maxRetries: 0,
    defaultHeaders: { "Connection": "close" },
  }),
  breaker: createBreaker({
    probeMaxMs: config.llm.fallbackTimeoutMs + FALLBACK_PROBE_GRACE_MS,
    onDown: ({ reason, retryAt, probe }) => recordGatewayDown({ model: config.llm.claudeCliFallbackModel, lastResortModel: FALLBACK_LLM_MODEL, reason, retryAt, probe }),
    onBack: ({ since }) => recordGatewayBack({ model: config.llm.claudeCliFallbackModel, since }),
  }),
});
if (fallbackGateway) {
  setFallbackChainSource(() => ({
    primary: gatewayModel(config.llm.claudeCliFallbackModel, FALLBACK_LLM_MODEL),
    lastResort: FALLBACK_LLM_MODEL,
    ...fallbackGateway.state(),
  }));
  if (!gatewayModel(config.llm.claudeCliFallbackModel, FALLBACK_LLM_MODEL)) {
    log("llm_status", `[LLM_FALLBACK] claudeCliFallbackModel is ${config.llm.claudeCliFallbackModel}, not a model of the fallback gateway — the gateway is not used until it is set`);
  }
} else if (process.env.LLM_FALLBACK_BASE_URL || process.env.LLM_FALLBACK_API_KEY) {
  log("llm_status", "[LLM_FALLBACK] only one of LLM_FALLBACK_BASE_URL / LLM_FALLBACK_API_KEY is set — the fallback gateway is not used");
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
async function createClaudeCliMessage(messages, model, agentType, roleTools, cliId) {
  const toolSummaries = roleTools.map((t) => ({
    name: t.function.name,
    description: t.function.description,
    parameters: t.function.parameters || { type: "object", properties: {} },
  }));
  const systemPrompt = buildClaudeSystemPrompt(agentType, toolSummaries);
  const transcript = buildTranscript(messages);
  const effort = CLAUDE_EFFORT_BY_ROLE[agentType] || "medium";
  const timeoutMs = config.llm?.claudeCliTimeoutMs ?? 240000;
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

/** Whether a request failed only because the caller's budget ran out: a timeout, with nothing left. Any other error counts. */
export const cutOffByOwnBudget = (error, leftMs) => leftMs <= 250 && (error instanceof OpenAI.APIConnectionTimeoutError || error?.name === "AbortError");

/**
 * One plain completion for a role: no tools, no lessons / portfolio prompt, one answer text
 * (2026-12-27, the harvest straddle question — straddle-decision.js). Same provider chain as
 * agentLoop (Claude CLI → fallback gateway while its breaker allows it → last resort), one attempt
 * each, all inside `timeoutMs`; the CLI gets at most 2/3 of it when it is first, so a hanging CLI
 * still leaves time for a fallback. An answer that is a tool call or has no text is unusable. Each
 * answered step writes one [LLM_USAGE] line with step=`label`.
 * → { text, model } ; throws when no provider gave a usable text in time.
 */
export async function singleCompletion({ role = "MANAGER", model = null, system, user, label = "single", timeoutMs = 45_000, maxTokens = 600 }) {
  const activeModel = normalizeLlmModel(model) || DEFAULT_MODEL;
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
      if (!cutOffByOwnBudget(error, left())) recordProviderFailure({ role, model: usedModel, error });
      throw error;
    }
    const text = textOf(response?.choices?.[0]?.message);
    recordProviderSuccess({ role, model: usedModel, viaFallback });
    recordLlmUsage({ role, step: label, provider, model: usedModel, usage: () => normalizeOpenAiUsage(response.usage), wallMs: Date.now() - t0, promptChars });
    return { text, model: usedModel };
  };

  if (!isClaudeCliModel(activeModel)) return viaClient(activeModel, "openai-compatible", false);

  const cfgFb = config.llm?.claudeCliFallbackModel;
  const gwModel = fallbackGateway ? gatewayModel(cfgFb, FALLBACK_LLM_MODEL) : null;
  const lastResort = fallbackGateway ? FALLBACK_LLM_MODEL : (cfgFb && !isClaudeCliModel(cfgFb)) ? cfgFb : FALLBACK_LLM_MODEL;
  const cliMs = Math.round((timeoutMs * 2) / 3);
  const t0 = Date.now();
  let claudeText = null;
  try {
    const { text, usage } = await runClaudeCliDetailed(activeModel, user, { systemPrompt: system, effort: CLAUDE_EFFORT_BY_ROLE[role] || "medium", timeoutMs: cliMs });
    if (!text) throw new Error("Empty response from Claude CLI");
    recordClaudeSuccess({ role, model: activeModel });
    recordLlmUsage({ role, step: label, provider: "claude-cli", model: activeModel, usage, wallMs: Date.now() - t0, promptChars });
    claudeText = text;
  } catch (cliErr) {
    // Our own short deadline is not evidence that Claude is down: it raises no alert.
    const ownDeadline = /timed out after/i.test(String(cliErr?.message)) && cliMs < (config.llm?.claudeCliTimeoutMs ?? 240000);
    const fb = gwModel && fallbackGateway.available() ? gwModel : lastResort;
    log("agent", `[CLAUDE_CLI] ${label}: falling back to ${fb}: ${cliErr?.message || cliErr}`);
    if (!ownDeadline) recordClaudeFailure({ role, model: activeModel, error: cliErr, fallbackModel: fb, cooldown: getClaudeCliCooldown() });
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
      recordProviderSuccess({ role, model: gwModel, viaFallback: true });
      recordLlmUsage({ role, step: label, provider: "fallback-primary", model: gwModel, usage: () => normalizeOpenAiUsage(gw.usage), wallMs: Date.now() - t1, promptChars });
      return { text, model: gwModel };
    }
    log("agent", `[LLM_FALLBACK] ${label}: ${gwModel} failed: ${gw.reason}${gw.detail ? ` — ${gw.detail}` : ""}; using ${lastResort}`);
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
  // toolGate(name, run): optional wrapper around each executeTool call (efficiency review Q1: the
  // screening cycle passes one only with screeningPollerMode=enforce, to run transaction tools in
  // its exclusive section). Absent → executeTool is called directly, exactly as before.
  const { interactive = false, onToolStart = null, onToolFinish = null, toolGate = null } = options;
  const { defaultRangeDeploys = false } = options;
  const resolvedModel = normalizeLlmModel(model) || DEFAULT_MODEL;
  // Build dynamic system prompt with the current wallet and position state (not read for
  // SCREENER — see loadPromptPortfolio)
  const [portfolio, positions] = await loadPromptPortfolio(agentType);
  const stateSummary = getStateSummary();
  const lessons = getLessonsForPrompt({ agentType });
  const perfSummary = getPerformanceSummary();
  const decisionSummary = getDecisionSummary();
  let weightsSummary = null;
  if (agentType === "SCREENER") {
    try {
      const { getWeightsSummary } = await import("./signal-weights.js");
      const { config } = await import("./config.js");
      if (config.darwin?.enabled) weightsSummary = getWeightsSummary();
    } catch { /* signal-weights not critical */ }
  }
  const systemPrompt = buildSystemPrompt(agentType, portfolio, positions, stateSummary, lessons, perfSummary, weightsSummary, decisionSummary);

  let providerMode = "system";
  let messages = buildMessages(systemPrompt, sessionHistory, goal, providerMode);

  // Track write tools fired this session — prevent the model from calling the same
  // destructive tool twice (e.g. deploy twice, swap twice after auto-swap)
  const ONCE_PER_SESSION = new Set(["deploy_position", "swap_token", "close_position"]);
  // These lock after first attempt regardless of success — retrying them is always wrong
  const NO_RETRY_TOOLS = new Set(["deploy_position"]);
  const firedOnce = new Set();
  const mustUseRealTool = shouldRequireRealToolUse(goal, agentType, interactive);
  const offeredTools = getToolsForRole(agentType, goal); // the schemas every provider is sent
  const permitted = permittedTools(agentType); // what may run
  let sawToolCall = false; // a permitted tool was called (a refused one is not tool use)
  let sawTxCall = false; // a transaction tool was called (executed or refused by its checks)
  let noToolRetryCount = 0;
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

  let emptyStreak = 0;
  for (let step = 0; step < maxSteps; step++) {
    log("agent", `Step ${step + 1}/${maxSteps}`);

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
      let toolChoice = (agentType === "GENERAL" && step === 0 && (ACTION_INTENTS.test(goal) || mustUseRealTool)) ? "required" : "auto";
      if (toolChoice === "required" && _unsupportedRequiredModels.has(usedModel)) {
        toolChoice = "auto";
      }

      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          // ── Claude Code CLI backend ──────────────────────────────────────
          // When the resolved model is prefixed `claude-cli/`, route this
          // completion through `claude -p` instead of the OpenAI client. On
          // CLI failure/rate-limit: one attempt on the fallback gateway when it
          // is configured and its breaker allows it, then (or directly, without
          // a gateway) the existing retry loop re-issues via the OpenAI client.
          // Dormant when no claude-cli/ model is configured.
          if (isClaudeCliModel(usedModel)) {
            try {
              const t0 = Date.now();
              const cli = await createClaudeCliMessage(messages, usedModel, agentType, offeredTools, ++cliCallCounter);
              response = { choices: [{ message: cli.message }] };
              recordClaudeSuccess({ role: agentType, model: usedModel });
              recordLlmUsage({ role: agentType, step, provider: "claude-cli", model: usedModel, usage: cli.usage, wallMs: Date.now() - t0, promptChars: () => cli.promptChars });
            } catch (cliErr) {
              // The fallback MUST be a non-CLI model, else we'd loop the CLI path
              // and never obtain a response. Ignore a misconfigured claude-cli/ fallback.
              const cfgFb = config.llm?.claudeCliFallbackModel;
              const gwModel = fallbackGateway ? gatewayModel(cfgFb, FALLBACK_MODEL) : null;
              const useGateway = !!gwModel && fallbackGateway.available();
              // With a gateway configured, cfgFb is ITS model and never goes to `client`.
              const lastResort = fallbackGateway ? FALLBACK_MODEL
                : (cfgFb && !isClaudeCliModel(cfgFb)) ? cfgFb : FALLBACK_MODEL;
              const fb = useGateway ? gwModel : lastResort;
              log("agent", `[CLAUDE_CLI] falling back to ${fb}: ${cliErr?.message || cliErr}`);
              recordClaudeFailure({ role: agentType, model: usedModel, error: cliErr, fallbackModel: fb, cooldown: getClaudeCliCooldown() });
              response = undefined;
              if (useGateway) {
                const t0 = Date.now();
                const gw = await fallbackGateway.attempt({
                  model: gwModel, messages, tools: offeredTools, toolChoice,
                  temperature: config.llm.temperature, maxTokens: fallbackOutputTokens(maxOutputTokens ?? config.llm.maxTokens),
                });
                if (gw.ok) {
                  usedModel = gwModel;
                  response = { choices: [{ message: gw.message }] };
                  recordProviderSuccess({ role: agentType, model: usedModel, viaFallback: true });
                  recordLlmUsage({ role: agentType, step, provider: "fallback-primary", model: usedModel, usage: () => normalizeOpenAiUsage(gw.usage), wallMs: Date.now() - t0, promptChars: () => messagesChars(messages) });
                  break;
                }
                log("agent", `[LLM_FALLBACK] ${gwModel} failed after ${((Date.now() - t0) / 1000).toFixed(1)}s: ${gw.reason}${gw.detail ? ` — ${gw.detail}` : ""}${gw.outage ? "" : " (request refused, not an outage)"}; using ${lastResort}`);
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
          response = await client.chat.completions.create(reqParams);
          if (response?.choices?.length) {
            recordProviderSuccess({ role: agentType, model: usedModel, viaFallback: usedModel !== activeModel });
            recordLlmUsage({ role: agentType, step, provider: fallbackGateway && usedModel !== activeModel ? "fallback-last" : "openai-compatible", model: usedModel, usage: () => normalizeOpenAiUsage(response.usage), wallMs: Date.now() - t0, promptChars: () => messagesChars(messages) });
          }
          }
        } catch (error) {
          if (providerMode === "system" && isSystemRoleError(error)) {
            providerMode = "user_embedded";
            messages = buildMessages(systemPrompt, sessionHistory, goal, providerMode);
            log("agent", "Provider rejected system role — retrying with embedded system instructions");
            attempt -= 1;
            continue;
          }
          if (toolChoice === "required" && isToolChoiceRequiredError(error)) {
            toolChoice = "auto";
            _unsupportedRequiredModels.add(usedModel);
            log("agent", `Provider rejected tool_choice=required — retrying with tool_choice=auto (cached for ${usedModel})`);
            attempt -= 1;
            continue;
          }
          if (!omitToolChoice && isThinkingModeToolChoiceError(error)) {
            omitToolChoice = true;
            _unsupportedToolChoiceModels.add(usedModel);
            log("agent", `Provider thinking mode does not support tool_choice — retrying without it (cached for ${usedModel})`);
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
              log("agent", `Fallback model ${usedModel} was refused (HTTP ${error.status}) — using ${FALLBACK_MODEL}; set claudeCliFallbackModel to a model this endpoint has (logged once)`);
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
          if (isTransient && attempt < 2) {
            const wait = (attempt + 1) * 3000;
            log("agent", `Transient LLM error (${errMsg}), retrying in ${wait / 1000}s (attempt ${attempt + 1}/3)`);
            await new Promise((r) => setTimeout(r, wait));
            continue;
          }
          recordProviderFailure({ role: agentType, model: usedModel, error });
          throw error;
        }
        if (response.choices?.length) break;
        const errCode = response.error?.code;
        if (errCode === 502 || errCode === 503 || errCode === 529) {
          const wait = (attempt + 1) * 5000;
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
        log("error", `Bad API response: ${JSON.stringify(response).slice(0, 200)}`);
        throw new Error(`API returned no choices: ${response.error?.message || JSON.stringify(response)}`);
      }
      const msg = response.choices[0].message;
      const fromClaude = isClaudeCliModel(usedModel);
      // Checked before any argument repair below. Claude's wrapper serialises the arguments itself
      // (actionToMessage), so they are always valid there; a gateway answer was checked already.
      const callProblem = fromClaude ? null : toolCallProblem(response.choices[0], TX_TOOLS);
      if (callProblem) {
        log("agent", `Answer from ${usedModel} dropped, no tool executed: ${callProblem}`);
        msg.content = null;
        msg.tool_calls = undefined;
      }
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
          log("agent", `Accepted structured NO DEPLOY final (${fromClaude ? "claude-cli" : usedModel}, no retry)`);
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
            content: providerMode === "system"
              ? "You have not used any tool yet. This request requires real tool execution or live tool-backed data. Do not answer from memory or inference. Call the appropriate tool first, then report only the real result."
              : "[SYSTEM REMINDER]\nYou have not used any tool yet. This request requires real tool execution or live tool-backed data. Do not answer from memory or inference. Call the appropriate tool first, then report only the real result.",
          });
          continue;
        }
        log("agent", "Final answer reached");
        log("agent", msg.content);
        return { content: msg.content, userMessage: goal };
      }
      if (msg.tool_calls.some((tc) => permitted.has(toolNameOf(tc)))) sawToolCall = true;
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

        // Block once-per-session tools from firing a second time
        if (ONCE_PER_SESSION.has(functionName) && firedOnce.has(functionName)) {
          // A second call in the SAME answer gets no callback: callers read the outcome of the
          // cycle's deploy from the last one, and this refusal says nothing about that deploy.
          const sameAnswer = !firedBefore.has(functionName);
          log("agent", `Blocked duplicate ${functionName} call — already executed ${sameAnswer ? "by an earlier call in the same answer" : "this session"}`);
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
            content: JSON.stringify({ blocked: true, reason: `${functionName} already attempted this session — do not retry. If it failed, report the error and stop.` }),
          };
        }

        // Lock deploy_position at its first attempt, before it runs, regardless of outcome —
        // retrying is never right, and an answer can carry several calls.
        if (NO_RETRY_TOOLS.has(functionName)) firedOnce.add(functionName);

        await onToolStart?.({ name: functionName, args: functionArgs, step });

        // defaultRangeDeploys: the goal left the range to the bot (a screening cycle), so the bins in
        // the call are the formula's and the executor may open its own shape (runup-entry.js).
        const execute = () => (defaultRangeDeploys && functionName === "deploy_position"
          ? executeTool(functionName, functionArgs, { defaultRange: true })
          : executeTool(functionName, functionArgs));
        const result = typeof toolGate === "function" ? await toolGate(functionName, execute) : await execute();
        await onToolFinish?.({
          name: functionName,
          args: functionArgs,
          result,
          success: result?.success !== false && !result?.error && !result?.blocked,
          step,
        });

        // For close/swap: only lock on success so genuine failures can be retried
        if (ONCE_PER_SESSION.has(functionName) && result.success === true) firedOnce.add(functionName);

        return {
          role: "tool",
          tool_call_id: toolCall.id,
          // jsonForModel: the display-only market-price fields (market-pnl.js) never reach a model.
          content: jsonForModel(result),
        };
      };
      // Tools that send transactions run one at a time in the order of the calls, so each one's
      // checks (free slots, duplicates, balance) see what the previous one did. The rest run in parallel.
      let lastTx = null;
      const toolResults = await Promise.all(msg.tool_calls.map((toolCall) => {
        if (!permitted.has(toolNameOf(toolCall))) return refuseToolCall(toolCall);
        if (!TX_TOOLS.has(toolNameOf(toolCall))) return runToolCall(toolCall);
        sawTxCall = true;
        lastTx = lastTx ? lastTx.then(() => runToolCall(toolCall)) : runToolCall(toolCall);
        return lastTx;
      }));

      messages.push(...toolResults);
    } catch (error) {
      log("error", `Agent loop error at step ${step}: ${error.message}`);

      // If it's a rate limit, wait and retry
      if (error.status === 429) {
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
  const failed = agentType === "SCREENER" && !sawToolCall;
  return { content: "Max steps reached. Review logs for partial progress.", userMessage: goal, ...(failed ? { noToolFallback: true } : {}) };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
