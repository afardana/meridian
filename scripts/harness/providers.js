/**
 * The two providers of a replay, in the bot's own request shapes: `gateway` = the gateway as PRIMARY
 * (llm-router.js + llm-fallback.js, as askPrimaryGateway in agent.js), `claude` = the Claude CLI
 * (llm-cli.js, as createClaudeCliMessage in agent.js). Clients are injected. Each only asks: no tool can run.
 *
 * provider: { name, params(case) → the request parameters the bot would use, call(request) → result (runJobs) }.
 */
import { createFallbackGateway, fallbackTimeoutFrom } from "../../llm-fallback.js";
import { claudeStandbyFrom, gatewayMessages, normalizePrimaryResponse, primaryOptionalFields, primaryOutputTokens, ROUTER_ROLES } from "../../llm-router.js";
import { CLAUDE_EFFORT_BY_ROLE } from "../../llm-cli.js";
import { STATE_TOOL_NAMES, TX_TOOL_NAMES } from "./replay-lib.js";

// The position agent asks on the management role's model, without reasoning at a rule's breach, else low (index.js agentCompletion).
const modelRole = (role) => (ROUTER_ROLES[role] ? role : role === "AGENT" ? "MANAGER" : "GENERAL");
const agentEffort = (kind) => (kind === "position_agent_urgent" ? "none" : "low");
/** What the cycles pass as maxOutputTokens (index.js); chat passes nothing and gets llm.maxTokens. */
const loopTokens = (role, llm) => (role === "SCREENER" || role === "MANAGER" ? 2048 : llm.maxTokens);
const baseParams = (kase, llm, reasoning_effort) => ({ max_tokens: kase.params.max_tokens ?? loopTokens(kase.role, llm), temperature: kase.params.temperature ?? llm.temperature, reasoning_effort });

/** A breaker that never opens: every case is asked, whatever happened to the others. */
const NO_BREAKER = { available: () => true, acquire: () => ({}), success() {}, failure() {}, abandon() {}, state: () => ({}) };

function retryAfterMs(error) {
  const h = error?.headers;
  const v = Number(typeof h?.get === "function" ? h.get("retry-after") : h?.["retry-after"]);
  return Number.isFinite(v) && v > 0 ? v * 1000 : null;
}

/** `client` = an OpenAI client for `env.baseUrl`; `note(text)` hears once what the gateway refused. */
export function createGatewayProvider({ env, model, llm, client, connectCheck, timeoutMs = llm.gatewayTimeoutMs, note = () => {} }) {
  const noted = new Set();
  const once = (text) => { if (!noted.has(text)) { noted.add(text); note(text); } };
  return {
    name: "gateway",
    params: (kase) => baseParams(kase, llm, kase.role === "AGENT" ? agentEffort(kase.kind) : llm[ROUTER_ROLES[modelRole(kase.role)].effortKey]),
    async call({ messages, tools, params, role }) {
      const asRole = modelRole(role), hasTools = tools.length > 0;
      let response = null, error = null, sent = null;
      // One gateway object per call: it hands back only the usable message, so the raw answer is noted on the way.
      const gateway = createFallbackGateway({
        ...env, ...(connectCheck ? { connectCheck } : {}), timeoutMs: fallbackTimeoutFrom(timeoutMs), breaker: NO_BREAKER, txTools: TX_TOOL_NAMES, stateTools: STATE_TOOL_NAMES,
        noCache: () => true, maskModel: () => true, strictRefusals: true, normalize: normalizePrimaryResponse,
        onFieldRefused: (field) => once(`the gateway refused ${field}: it was left out, so variants that differ only in it are the same request`),
        onNoCacheRefused: () => once("the gateway refused the no-cache field: repeats can be stored answers"),
        client: { chat: { completions: { async create(body, options) {
          sent = body; response = null; error = null;
          try { return response = await client.chat.completions.create(body, options); } catch (e) { error = e; throw e; }
        } } } },
      });
      const r = await gateway.attempt({
        model, messages: gatewayMessages(messages, asRole), tools: hasTools ? tools : undefined, toolChoice: hasTools ? params.tool_choice ?? "auto" : undefined,
        temperature: params.temperature, maxTokens: primaryOutputTokens(params.max_tokens, params.reasoning_effort),
        optional: primaryOptionalFields({ role: asRole, effort: params.reasoning_effort, hasTools }),
      });
      const u = response?.usage;
      const refused = !r.ok && /key refused|spend cap/.test(r.reason);
      return {
        message: r.ok ? r.message : null, reason: r.reason, detail: r.detail, finish: response?.choices?.[0]?.finish_reason ?? null,
        unusable: !r.ok && !!response?.choices?.length, // it answered, but nothing the bot would act on
        rateLimited: !r.ok && error?.status === 429 && !refused, retryAfterMs: retryAfterMs(error), fatal: refused,
        usage: u ? { prompt: u.prompt_tokens ?? null, output: u.completion_tokens ?? null, reasoning: u.completion_tokens_details?.reasoning_tokens ?? null } : null,
        sent: sent && { max_tokens: sent.max_tokens, reasoning_effort: sent.reasoning_effort ?? null },
      };
    },
  };
}

/** `cli` = the functions of llm-cli.js. */
export function createClaudeProvider({ cli, llm, timeoutMs = llm.gatewayClaudeFallbackTimeoutMs }) {
  // The CLI has no effort below low.
  const cliEffort = (v) => (v === "none" || v === "minimal" ? "low" : v ?? undefined);
  return {
    name: "claude",
    params: (kase) => baseParams(kase, llm, CLAUDE_EFFORT_BY_ROLE[modelRole(kase.role)]),
    async call({ messages, tools, params, role }) {
      const asRole = modelRole(role);
      const model = claudeStandbyFrom(llm[ROUTER_ROLES[asRole].claudeKey], asRole);
      const effort = cliEffort(params.reasoning_effort);
      const sent = { max_tokens: null, reasoning_effort: effort ?? null };
      let systemPrompt, prompt;
      if (tools.length) {
        // cache:false — a variant that only rewords a tool must not be sent the first one's cached prompt.
        systemPrompt = cli.buildClaudeSystemPrompt(asRole, tools.map(({ function: f }) => ({ name: f.name, description: f.description, parameters: f.parameters || { type: "object", properties: {} } })), { cache: false });
        prompt = `CONVERSATION TRANSCRIPT:\n${cli.buildTranscript(messages)}\n\nRespond now with a single raw JSON action object.`;
      } else {
        const [first, ...rest] = messages;
        systemPrompt = first.role === "system" ? first.content : null;
        prompt = (systemPrompt == null ? messages : rest).map((m) => m.content ?? "").join("\n\n");
      }
      try {
        const { text, usage } = await cli.runClaudeCliDetailed(model, prompt, { systemPrompt, effort, timeoutMs });
        const n = (v) => v ?? 0;
        return {
          message: !text ? null : tools.length ? cli.actionToMessage(cli.parseClaudeAction(text), "replay") : { role: "assistant", content: text },
          reason: "empty answer", unusable: !text, sent,
          usage: usage && { prompt: n(usage.input_tokens) + n(usage.cache_read_tokens) + n(usage.cache_creation_tokens), output: usage.output_tokens, reasoning: null },
        };
      } catch (e) {
        const text = String(e?.message ?? e);
        const cooldown = cli.getClaudeCliCooldown(); // the login or the subscription's limit: no call can succeed for a while
        const reason = cooldown ? `Claude is not available (${cooldown.reason === "login" ? "login rejected" : "usage limit"})` : /timed out after/i.test(text) ? "timeout" : "the CLI failed";
        return { message: null, reason, detail: text.slice(0, 300), fatal: !!cooldown, rateLimited: !cooldown && /\b429\b|rate.?limit|overloaded/i.test(text), sent };
      }
    },
  };
}
