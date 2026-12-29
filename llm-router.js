/**
 * LLM router (2026-12-28): which providers a role's model id stands for, and in what order.
 *
 *   gateway/default   internal gateway → Claude CLI → last resort   (this module)
 *   claude-cli/<id>   Claude CLI → internal gateway → last resort   (unchanged, agent.js)
 *   <plain id>        the OpenAI-compatible client only              (unchanged, agent.js)
 *
 * `gateway/default` is a placeholder on purpose: the repo is public, so the gateway's real model id
 * lives only in the gitignored user-config.json (`gatewayModel`, operator only: no update_config key,
 * and never taken from `claudeCliFallbackModel`, which a model can change) and its URL / key only in .env (LLM_FALLBACK_BASE_URL / LLM_FALLBACK_API_KEY). Whatever follows
 * `gateway/` in a role key is read as `default`, so a real id pasted there never reaches a log line,
 * Telegram or the served settings.
 *
 * Without the env pair or a usable id the role runs exactly as `claude-cli/<its Claude fallback>`.
 * Also here: what a request to the gateway as PRIMARY must look like, and how its answer is
 * normalised. Leaf module (imports llm-fallback.js only).
 */
import { fallbackTimeoutFrom, gatewayModel, toolNameOf } from "./llm-fallback.js";

export const GATEWAY_ROLE_ID = "gateway/default";
export const GATEWAY_LABEL = "Gateway model";

/** Breaker cooldown of the gateway as primary: 10 min (the fallback's) is too long for the main engine. */
export const PRIMARY_BREAKER_COOLDOWN_MS = 2 * 60_000;
/** Reads of one answer that run at the same time (Claude's wrapper gives one call per step). */
export const PRIMARY_MAX_PARALLEL_READS = 6;
/** Claude behind the gateway gets less than claudeCliTimeoutMs, the last resort one attempt: a step ends within ≈ 45 + 90 + 60 s. */
export const CLAUDE_FALLBACK_TIMEOUT_DEFAULT_MS = 90_000;
export const ROUTER_LAST_RESORT_TIMEOUT_MS = 60_000;
const PRIMARY_MIN_OUTPUT_TOKENS = 16_384; // reasoning counts; 4,096 came back empty on hard questions
const PRIMARY_MIN_OUTPUT_TOKENS_NO_REASONING = 2_048;

export const GATEWAY_EFFORTS = Object.freeze(["none", "minimal", "low", "medium", "high"]);

/** Per role: config keys and defaults (efforts as CLAUDE_EFFORT_BY_ROLE, llm-cli.js). */
export const ROUTER_ROLES = Object.freeze({
  SCREENER: Object.freeze({ name: "screening", modelKey: "screeningModel", claudeKey: "screeningClaudeFallbackModel", effortKey: "screeningGatewayEffort", claude: "claude-cli/claude-opus-5-6", effort: "medium" }),
  MANAGER: Object.freeze({ name: "management", modelKey: "managementModel", claudeKey: "managementClaudeFallbackModel", effortKey: "managementGatewayEffort", claude: "claude-cli/claude-sonnet-5-6", effort: "low" }),
  GENERAL: Object.freeze({ name: "chat", modelKey: "generalModel", claudeKey: "generalClaudeFallbackModel", effortKey: "generalGatewayEffort", claude: "claude-cli/claude-sonnet-5-6", effort: "medium" }),
});
const roleOf = (role) => ROUTER_ROLES[role] ?? ROUTER_ROLES.GENERAL;

export function isGatewayRoleModel(model) {
  return typeof model === "string" && /^gateway(?:\/|$)/i.test(model.trim());
}

/** The Claude model behind the gateway for a role: a `claude-cli/<id>`, anything else → the default. */
export function claudeStandbyFrom(value, role) {
  const m = typeof value === "string" ? value.trim() : "";
  return /^claude-cli\/\S+$/.test(m) ? m : roleOf(role).claude;
}

/** reasoning_effort for a role: key absent → the default; an accepted value; anything else → null (field omitted). */
export function gatewayEffortFrom(value, role) {
  if (value === undefined) return roleOf(role).effort;
  return GATEWAY_EFFORTS.includes(value) ? value : null;
}

/** The router's part of config.llm, from user-config.json. Operator only: none is an update_config key. */
export function routerConfig(u = {}) {
  const id = typeof u.gatewayModel === "string" ? u.gatewayModel.trim() : "";
  return {
    gatewayModel: id || null,
    gatewayTimeoutMs: fallbackTimeoutFrom(u.gatewayTimeoutMs),
    gatewayClaudeFallbackTimeoutMs: fallbackTimeoutFrom(u.gatewayClaudeFallbackTimeoutMs, CLAUDE_FALLBACK_TIMEOUT_DEFAULT_MS),
    gatewayNoCache: u.gatewayNoCache !== false && u.gatewayNoCache !== "false",
    screeningClaudeFallbackModel: claudeStandbyFrom(u.screeningClaudeFallbackModel, "SCREENER"),
    managementClaudeFallbackModel: claudeStandbyFrom(u.managementClaudeFallbackModel, "MANAGER"),
    generalClaudeFallbackModel: claudeStandbyFrom(u.generalClaudeFallbackModel, "GENERAL"),
    screeningGatewayEffort: gatewayEffortFrom(u.screeningGatewayEffort, "SCREENER"),
    managementGatewayEffort: gatewayEffortFrom(u.managementGatewayEffort, "MANAGER"),
    generalGatewayEffort: gatewayEffortFrom(u.generalGatewayEffort, "GENERAL"),
  };
}

/** The gateway's real model id as primary (`gatewayModel` only), or null when none is usable. */
export function primaryGatewayModel(llm, lastResortModel) {
  const id = gatewayModel(llm?.gatewayModel, lastResortModel);
  return id && !isGatewayRoleModel(id) ? id : null;
}

/** Why a gateway/… role cannot use the gateway, or null. `hasEnv` = both LLM_FALLBACK_* values are set. */
export function gatewayRoleProblem({ llm, hasEnv, lastResortModel }) {
  if (!hasEnv) return "LLM_FALLBACK_BASE_URL / LLM_FALLBACK_API_KEY are not both set";
  if (!primaryGatewayModel(llm, lastResortModel)) return "gatewayModel is not set to a model of the gateway in user-config.json (by hand, then restart)";
  return null;
}

/**
 * What a role's model id means now.
 * → { kind: "gateway", model: "gateway/default", gatewayModel, claudeModel, effort }
 * | { kind: "direct", model, problem? } — run as a claude-cli/ or plain id; `problem` = a gateway/…
 *   role that cannot use the gateway and runs on its Claude fallback instead.
 */
export function resolveRoute({ model, role, llm, hasEnv, lastResortModel }) {
  if (!isGatewayRoleModel(model)) return { kind: "direct", model };
  const r = roleOf(role);
  const claudeModel = claudeStandbyFrom(llm?.[r.claudeKey], role);
  const problem = gatewayRoleProblem({ llm, hasEnv, lastResortModel });
  if (problem) return { kind: "direct", model: claudeModel, problem };
  const effort = llm?.[r.effortKey];
  return {
    kind: "gateway", model: GATEWAY_ROLE_ID, claudeModel,
    gatewayModel: primaryGatewayModel(llm, lastResortModel),
    effort: effort === undefined ? r.effort : effort,
  };
}

/** Whether a role is configured on gateway/…: the gateway's real id is then never printed. */
export function gatewayRoleConfigured(llm) {
  return Object.values(ROUTER_ROLES).some((r) => isGatewayRoleModel(llm?.[r.modelKey]));
}

// ── The request ──────────────────────────────────────────────────────────────

/** max_tokens for the gateway as primary; reasoning tokens count toward it. */
export function primaryOutputTokens(requested, effort) {
  return Math.max(Number(requested) || 0, effort === "none" ? PRIMARY_MIN_OUTPUT_TOKENS_NO_REASONING : PRIMARY_MIN_OUTPUT_TOKENS);
}

/** Fields a gateway may refuse; each is dropped (and remembered) when it does. */
export function primaryOptionalFields({ role, effort, hasTools, parallelReads = false }) {
  return {
    ...(effort ? { reasoning_effort: effort } : {}),
    // A screening answer is one decision; the code allows one deploy per cycle anyway.
    // While it researches (deploy-research.js) one answer can carry several reads.
    ...(hasTools && role === "SCREENER" ? { parallel_tool_calls: parallelReads } : {}),
  };
}

// The rules Claude gets from buildClaudeSystemPrompt (llm-cli.js), without its JSON-action protocol.
const NOTE = "Never invent tool outputs, transaction results or on-chain state. Call a tool that deploys, closes, claims, swaps or changes settings only when you intend the real action.";
const SCREENER_NOTE = "If your decision is NOT to deploy, answer with text that BEGINS with exactly 'NO DEPLOY:' followed by the reasons, and call no further tool. Never claim to have deployed without calling deploy_position.";
export const gatewayNote = (role) => (role === "SCREENER" ? `${NOTE}\n${SCREENER_NOTE}` : NOTE);

function pushUser(out, content) {
  const prev = out.at(-1);
  if (prev?.role === "user" && typeof prev.content === "string") out[out.length - 1] = { ...prev, content: `${prev.content}\n\n${content}` };
  else out.push({ role: "user", content });
}

/** The transcript as the gateway gets it: one leading system message (with the role's note), later ones as user reminders. */
export function gatewayMessages(messages, role) {
  const [first, ...rest] = messages;
  const out = first?.role === "system"
    ? [{ ...first, content: `${first.content}\n\n${gatewayNote(role)}` }]
    : [{ role: "system", content: gatewayNote(role) }, ...(first ? [first] : [])];
  for (const m of rest) {
    if (m.role === "system") pushUser(out, `[SYSTEM REMINDER]\n${m.content}`); else out.push(m);
  }
  return out;
}

/** The same transcript for a provider without a system role; nothing of the history is lost. */
export function withoutSystemRole(messages) {
  const out = [];
  messages.forEach((m, i) => {
    if (m.role === "system") pushUser(out, `[SYSTEM ${i === 0 ? "INSTRUCTIONS" : "REMINDER"}]\n${m.content}`);
    else if (m.role === "user" && typeof m.content === "string") pushUser(out, m.content);
    else out.push(m);
  });
  return out;
}

// ── The answer ───────────────────────────────────────────────────────────────

/** Reasoning written into the text is not the answer; an unclosed block leaves nothing. */
export function stripThinking(text) {
  if (typeof text !== "string") return text;
  const end = text.lastIndexOf("</think>");
  if (end >= 0 && (/^\s*<think>/i.test(text) || !text.includes("<think>"))) return text.slice(end + "</think>".length).trim();
  return /^\s*<think>/i.test(text) ? "" : text;
}

let _seq = 0;

/** Applied before an answer is judged: no reasoning text, clean tool names, ids unique across the whole conversation. */
export function normalizePrimaryResponse(response) {
  const choice = response?.choices?.[0];
  if (!choice?.message) return response;
  const message = { ...choice.message, content: stripThinking(choice.message.content) };
  if (Array.isArray(message.tool_calls)) {
    message.tool_calls = message.tool_calls.map((tc) => ({
      ...tc,
      id: `call_gw_${++_seq}`,
      ...(typeof tc?.function?.name === "string" ? { function: { ...tc.function, name: toolNameOf(tc) } } : {}),
    }));
  }
  return { ...response, choices: [{ ...choice, message }] };
}

/** run(fn): at most `max` at a time, in order. */
export function createLimiter(max) {
  let active = 0;
  const waiting = [];
  const next = () => { active -= 1; waiting.shift()?.(); };
  return async (fn) => {
    if (active >= max) await new Promise((resolve) => waiting.push(resolve));
    active += 1;
    try { return await fn(); } finally { next(); }
  };
}
