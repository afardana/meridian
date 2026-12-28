/**
 * LLM fallback chain (2026-12-24): Claude CLI → primary fallback gateway → last resort.
 *
 * When a `claude-cli/…` step fails, it goes to a second OpenAI-compatible endpoint
 * (LLM_FALLBACK_BASE_URL + LLM_FALLBACK_API_KEY, model config.llm.claudeCliFallbackModel)
 * and, on ANY failure there, to the existing client with FALLBACK_LLM_MODEL. Without both
 * env values nothing here is used and agent.js behaves as it did before.
 *
 * PRIVACY: prompts sent to the primary fallback (system prompt, wallet and position state,
 * lessons, chat text, tool results) pass through that gateway's operator.
 *
 * It is an internal gateway that disappears with connect TIMEOUTS, so three limits keep a
 * dead one cheap: a TCP connect check (FALLBACK_CONNECT_TIMEOUT_MS), one deadline over the
 * whole attempt incl. the body (llm.fallbackTimeoutMs), and a circuit breaker.
 *
 * Its host name is internal and its key secret: only describeGatewayError() (built from error
 * codes, never from raw text) may reach Telegram, and maskGatewayText() cleans the log detail.
 *
 * Leaf module: no project import, everything else is passed in.
 */
import net from "node:net";

export const FALLBACK_TIMEOUT_DEFAULT_MS = 45_000;
export const FALLBACK_TIMEOUT_MIN_MS = 10_000;
export const FALLBACK_TIMEOUT_MAX_MS = 300_000;
export const FALLBACK_CONNECT_TIMEOUT_MS = 4_000;
export const FALLBACK_PROBE_GRACE_MS = 30_000;
export const FALLBACK_BREAKER_FAILURES = 2;
export const FALLBACK_BREAKER_COOLDOWN_MS = 10 * 60_000;
// Reasoning models spend max_tokens on reasoning first: 2,048 for the visible answer (what the
// cycles ask for) + 8,192 for reasoning. At the reported ~400 tokens/s that is ~26 s, inside the
// 45 s default deadline; a much larger budget would turn long thoughts into timeouts, which count
// as an outage.
export const FALLBACK_MIN_OUTPUT_TOKENS = 10_240;

/** max_tokens for a fallback step: what the caller asked for, but never below the minimum. */
export function fallbackOutputTokens(requested) {
  return Math.max(Number(requested) || 0, FALLBACK_MIN_OUTPUT_TOKENS);
}

/** llm.fallbackTimeoutMs: a finite number > 0 clamped to 10 s … 5 min, anything else → `fallback` (45 s). */
export function fallbackTimeoutFrom(value, fallback = FALLBACK_TIMEOUT_DEFAULT_MS) {
  const n = typeof value === "number" ? value
    : typeof value === "string" && value.trim() ? Number(value) : NaN;
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(FALLBACK_TIMEOUT_MAX_MS, Math.max(FALLBACK_TIMEOUT_MIN_MS, Math.round(n)));
}

/** { baseUrl, apiKey } when BOTH env values are set, else null. */
export function gatewayEnv(env = process.env) {
  const baseUrl = String(env.LLM_FALLBACK_BASE_URL ?? "").trim();
  const apiKey = String(env.LLM_FALLBACK_API_KEY ?? "").trim();
  return baseUrl && apiKey ? { baseUrl, apiKey } : null;
}

/**
 * The model for the gateway, or null when the configured one must not be sent there: unset, a
 * claude-cli/ id, or the last-resort model itself (the config default — it exists only on the
 * last-resort endpoint).
 */
export function gatewayModel(configuredModel, lastResortModel) {
  const m = typeof configuredModel === "string" ? configuredModel.trim() : "";
  if (!m || m.startsWith("claude-cli/") || m === lastResortModel) return null;
  return m;
}

/** What the settings page prints: null without the env pair, else { primary (null = unusable), lastResort }. */
export function fallbackChainModels({ configuredModel, lastResortModel, env = process.env }) {
  if (!gatewayEnv(env)) return null;
  return { primary: gatewayModel(configuredModel, lastResortModel), lastResort: lastResortModel };
}

// ── Error text ───────────────────────────────────────────────────────────────

function errorCodes(error) {
  const out = [];
  const seen = new Set();
  const walk = (e) => {
    if (!e || typeof e !== "object" || seen.has(e) || seen.size > 10) return;
    seen.add(e);
    if (typeof e.code === "string") out.push(e.code);
    for (const inner of Array.isArray(e.errors) ? e.errors : []) walk(inner);
    walk(e.cause);
  };
  walk(error);
  return out;
}

/**
 * Outage-class failures count toward the breaker: no HTTP answer (connect, timeout, network),
 * 408, 429, 5xx, 401 / 403. Any other answer (400 / 404 / 422, an empty or malformed reply)
 * shows the gateway is up and only fails this step.
 */
export function isGatewayOutage(error) {
  if (error?.gatewayAnswered) return false;
  const status = Number(error?.status);
  if (!Number.isInteger(status) || status < 100) return true;
  return status >= 500 || [401, 403, 408, 429].includes(status);
}

/** A short cause built only from the status, known error codes and our own messages. */
export function describeGatewayError(error) {
  if (error?.gatewayReason) return error.gatewayReason;
  const status = Number(error?.status);
  if (Number.isInteger(status) && status >= 100) {
    // A plain word such as invalid_request_error; anything that could be a key, hash or host is dropped.
    const type = [error?.code, error?.type].find((t) => typeof t === "string" && /^[a-z_]{1,40}$/i.test(t));
    return `HTTP ${status}${type ? ` (${type})` : ""}`;
  }
  if (error?.name === "APIConnectionTimeoutError" || error?.constructor?.name === "APIConnectionTimeoutError") return "timeout";
  const code = errorCodes(error).find((c) => /^E?[A-Z_]{3,40}$/.test(c));
  return code ? `connection error [${code}]` : "request failed";
}

function reasonError(gatewayReason, extra = {}) {
  return Object.assign(new Error(gatewayReason), { gatewayReason, ...extra });
}

const ERROR_TEXT_MAX = 4_000; // some patterns below are quadratic; an error page can be large
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The id's letters and digits with any separator, or none, between them: Name-Chat-9 = name_chat_9 = NameChat9. */
const spellingRe = (chars) => new RegExp([...chars].map(escapeRe).join("[-_./\\s]*"), "gi");

/** `text` without the given model ids, in any letter case or spelling, nor their last path segment (vendor/NAME). */
export function maskModelIds(text, ids) {
  let s = String(text ?? "");
  for (const id of ids) {
    if (typeof id !== "string") continue;
    const [full, tail] = [id, id.trim().split("/").at(-1)].map((v) => v.replace(/[-_./\s]/g, ""));
    if (full) s = s.replace(spellingRe(full), "<model>");
    if (tail.length >= 5) s = s.replace(spellingRe(tail), "<model>");
  }
  return s;
}

// Shapes in which a provider names other models. After "model": a quoted word, a value behind = or :, a
// comma, or a word joined by - or /. Anywhere: a joined word that carries a digit, stands in a list, or
// follows = or :. A lone "name-chat" elsewhere is not recognised (it looks like any hyphenated word).
const NAMES_A_MODEL = [
  /\bmodels?(?:\b|_).*?(?:["'`“”‘’]|[=:]\s*\S|,|\w[-/]\w)/i,
  /(?<!\w)[a-z][\w.]*(?:[-/][\w.]+)*[-/][\w.]*\d|(?<!\w)[a-z][\w.]*\d[\w.]*[-/]\w/i,
  /\w[-/][\w.]+["'`]?\s*(?:,|\||\bor\b|\band\b)\s*["'`]?\w|\w["'`]?\s*(?:,|\||\bor\b|\band\b)\s*["'`]?[\w.]+[-/]\w/i,
  /[=:]\s*["'`[]?[\w.]+[-/]\w/,
];
const WITHHELD = "provider text withheld";

/**
 * Log detail without URLs, the gateway's domain, IP addresses or anything shaped like a key. With
 * `modelId` also without that id; a text that seems to name another model (NAMES_A_MODEL) is withheld
 * as a whole.
 */
export function maskGatewayText(text, { baseUrl = "", apiKey = "", modelId = "" } = {}) {
  let s = String(text ?? "").slice(0, ERROR_TEXT_MAX);
  if (modelId) s = maskModelIds(s, [modelId]);
  if (apiKey) s = s.split(apiKey).join("***");
  if (baseUrl) s = s.split(baseUrl).join("<url>");
  s = s.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'`<>)\]}]+/gi, "<url>");
  let host = "";
  try { host = new URL(baseUrl).hostname; } catch { /* unparsable base URL: replaced whole above */ }
  if (host) {
    const labels = host.split(".");
    const domain = labels.length > 2 && !net.isIP(host) ? labels.slice(-2).join(".") : host;
    s = s.replace(new RegExp(`(?:[\\w-]+\\.)*${escapeRe(domain)}(?::\\d+)?`, "gi"), "<host>");
  }
  s = s
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b/g, "<ip>")
    .replace(/\bBearer\s+\S+/gi, "Bearer ***")
    .replace(/\bsk-[\w.*-]+/gi, "***")
    .replace(/\b[0-9a-f]{24,}\b/gi, "***")
    .replace(/\s+/g, " ")
    .trim();
  if (modelId) {
    const rest = s.replace(/<(?:model|url|host|ip)>|\*\*\*/g, " ");
    if (NAMES_A_MODEL.some((re) => re.test(rest))) return WITHHELD;
  }
  return s.slice(0, 200);
}

export const GATEWAY_REFUSED_COOLDOWN_MS = 30 * 60_000;
/** So many refused requests in a row (HTTP 4xx that is no outage) and the primary is skipped for a while. */
export const GATEWAY_REFUSAL_STREAK = 5;
export const GATEWAY_REFUSAL_STREAK_COOLDOWN_MS = 2 * 60_000;
// Says that money ran out. "quota" alone is a rate limit on many providers ("quota metric 'requests per
// minute'"), and a rate-limit text may link to a billing page, so links are cut before the test.
const BUDGET_RE = new RegExp([
  "budget[^.]{0,60}(?:exceed|exhaust|reached|used up)", "(?:exceed|exhaust|over )[^.]{0,60}budget",
  "insufficient[ _](?:credit|fund|balance|quota)", "out of credit", "credits?\\b[^.]{0,40}(?:exhaust|exceed|deplet|used up|too low|required)",
  "spend(?:ing)?[ _-]?(?:cap|limit)", "billing[ _](?:hard[ _])?limit", "plan and billing",
].join("|"), "i");
const TOKEN_BUDGET_RE = /(?:thinking|reasoning|token)[ _]budget|budget[ _]tokens/i; // a request parameter, not money

/**
 * A rejected key or a used-up budget: { reason } when no retry can help for a while, else null.
 * 402 is always the budget; any other 4xx only when its text says so (a 429 is a rate limit otherwise).
 */
export function gatewayRefusal(error) {
  const status = Number(error?.status);
  if (!(status >= 400 && status < 500)) return null;
  const text = `${error?.code ?? ""} ${error?.type ?? ""} ${errText(error)}`.slice(0, ERROR_TEXT_MAX).replace(/\bhttps?:\/\/\S+|\b[\w-]+(?:\.[\w-]+)+\/\S*/gi, " ");
  if (status === 402 || (BUDGET_RE.test(text) && !TOKEN_BUDGET_RE.test(text))) return { reason: `spend cap reached (HTTP ${status})` };
  return status === 401 || status === 403 ? { reason: `${describeGatewayError(error)} — key refused` } : null;
}

// ── Circuit breaker ──────────────────────────────────────────────────────────

/**
 * closed → (N failures in a row) → open for the cooldown → one probe → closed | open again.
 * acquire() returns a ticket or null (skip); settle every ticket with success / failure. A probe
 * not settled within probeMaxMs counts as failed. Waits run on a monotonic clock (`now`); the
 * times handed out (since, retryAt) are wall-clock.
 * onDown runs on the opening and, with `probe: true`, on every failed probe; onBack on recovery.
 */
export function createBreaker({
  failures = FALLBACK_BREAKER_FAILURES, cooldownMs = FALLBACK_BREAKER_COOLDOWN_MS,
  probeMaxMs = FALLBACK_TIMEOUT_DEFAULT_MS + FALLBACK_PROBE_GRACE_MS,
  now = () => performance.now(), wall = () => Date.now(), onDown = null, onBack = null,
} = {}) {
  let consecutive = 0;
  let open = false;
  let since = null;
  let retryAt = null;
  let reason = null;
  let probe = null;
  const call = (fn, arg) => { try { fn?.(arg); } catch { /* an alert never breaks a step */ } };
  const toWall = (t) => (t == null ? null : Math.round(wall() + (t - now())));
  const probeFailed = (why, waitMs = cooldownMs, kind = null) => {
    probe = null;
    retryAt = now() + waitMs;
    reason = why;
    call(onDown, { reason, retryAt: toWall(retryAt), probe: true, kind });
  };
  return {
    /** Whether acquire() would hand out a ticket now (no state change). */
    available: () => !open || (!probe && now() >= retryAt),
    acquire() {
      if (!open) return {};
      if (probe && now() - probe.at > probeMaxMs) probeFailed("probe never finished");
      if (probe || now() < retryAt) return null;
      probe = { at: now() };
      return probe;
    },
    success(ticket) {
      if (ticket === probe) probe = null;
      consecutive = 0;
      if (!open) return;
      const downSince = toWall(since);
      open = false; since = null; retryAt = null; reason = null;
      call(onBack, { since: downSince });
    },
    /** `immediate`: open at once, for `waitMs` (a refused key does not get better by asking again). `kind` goes to onDown. */
    failure(ticket, why, { immediate = false, waitMs = cooldownMs, kind = null } = {}) {
      consecutive += 1;
      if (open) {
        // A step that started before the opening says nothing new; a failed probe restarts the wait.
        if (probe !== null && ticket === probe) probeFailed(why, waitMs, kind);
        return;
      }
      if (consecutive < failures && !immediate) return;
      open = true; since = now(); retryAt = since + waitMs; reason = why;
      call(onDown, { reason, retryAt: toWall(retryAt), probe: false, kind });
    },
    /** The attempt was given up without a result: a probe is free to be made again. */
    abandon(ticket) { if (ticket === probe) probe = null; },
    state: () => ({ open, since: toWall(since), retryAt: toWall(retryAt), reason, consecutive }),
  };
}

// ── One attempt on the gateway ───────────────────────────────────────────────

/** Resolves once a TCP connection to the URL's host opens; rejects within timeoutMs. */
export function tcpConnectCheck(baseUrl, timeoutMs = FALLBACK_CONNECT_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const u = new URL(baseUrl);
    const socket = net.connect({
      host: u.hostname.replace(/^\[|\]$/g, ""),
      port: Number(u.port) || (u.protocol === "http:" ? 80 : 443),
    });
    const timer = setTimeout(() => done(reasonError(`connect timeout (${timeoutMs / 1000} s)`)), timeoutMs);
    function done(err) {
      clearTimeout(timer);
      socket.destroy();
      if (err) reject(err); else resolve();
    }
    socket.once("connect", () => done(null));
    socket.on("error", done); // stays attached: an error after destroy() must not be unhandled
  });
}

/** Only standard fields: extras one provider adds (reasoning_details, …) may be refused by the other. */
export function portableMessages(messages) {
  return messages.map((m) => {
    const out = { role: m.role, content: m.content ?? null };
    if (m.tool_call_id != null) out.tool_call_id = m.tool_call_id;
    if (Array.isArray(m.tool_calls) && m.tool_calls.length) {
      out.tool_calls = m.tool_calls.map((tc) => ({
        id: tc.id, type: "function",
        function: { name: tc.function?.name, arguments: tc.function?.arguments ?? "{}" },
      }));
    }
    return out;
  });
}

let _callSeq = 0;

/** The called tool without model artifacts like "<|channel|>commentary". */
export function toolNameOf(toolCall) {
  return toolCall.function.name.replace(/<.*$/, "").trim();
}

/**
 * Why the tool calls of an answer must not be run, or null. "Repairing" arguments runs a tool with
 * whatever happened to survive (`"conviction":` cut off became null, a full-size deploy), so a
 * transaction tool needs a valid JSON object, whatever finish_reason says. When the output cap ended
 * the answer, a transaction tool is refused even with valid arguments: a provider can close the object
 * at the cut (seen on the gateway: a deploy call at max_tokens 12 came back as valid JSON), and an
 * optional field such as `conviction` is then silently missing. The same goes for `stateTools`, the
 * tools that change settings, lists or files without a transaction: half of an update_config must not
 * be applied. Reads still run, and other tools may be repaired by the caller unless the cap cut them.
 */
export function toolCallProblem(choice, txTools = new Set(), stateTools = new Set()) {
  const calls = Array.isArray(choice?.message?.tool_calls) ? choice.message.tool_calls : [];
  for (const tc of calls) {
    let args;
    try { args = JSON.parse(tc?.function?.arguments); } catch { args = undefined; }
    if (args === undefined && choice.finish_reason === "length") return "tool call cut off by the output token cap";
    const name = typeof tc?.function?.name === "string" ? toolNameOf(tc) : "";
    if ((txTools.has(name) || stateTools.has(name)) && choice.finish_reason === "length") return `${name} in an answer cut off by the output token cap`;
    if (txTools.has(name) && (!args || typeof args !== "object" || Array.isArray(args))) return `invalid arguments for ${name}`;
  }
  return null;
}

/**
 * The assistant message of a usable answer in standard fields; throws a reason error otherwise.
 * Reasoning fields are never the answer: a reply that has only those is an empty one.
 */
export function usableMessage(response, txTools, stateTools) {
  const msg = response?.choices?.[0]?.message;
  if (!msg) {
    const code = Number(response?.error?.code);
    const known = Number.isInteger(code) && code >= 100;
    throw reasonError(`no choices in the answer${known ? ` (error ${code})` : ""}`, known ? { status: code } : { gatewayAnswered: true });
  }
  const calls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
  if (calls.some((tc) => typeof tc?.function?.name !== "string" || !tc.function.name)) throw reasonError("malformed tool call in the answer", { gatewayAnswered: true });
  const choice = response.choices[0];
  const problem = toolCallProblem(choice, txTools, stateTools);
  if (problem) throw reasonError(problem, { gatewayAnswered: true });
  const content = (typeof msg.content === "string" ? msg.content.trim() && msg.content : msg.content) || null;
  if (!content && !calls.length) {
    throw reasonError(choice.finish_reason === "length" ? "empty answer (output token cap reached)" : "empty answer", { gatewayAnswered: true });
  }
  const [out] = portableMessages([{ role: "assistant", content, tool_calls: calls }]);
  for (const tc of out.tool_calls ?? []) tc.id ||= `call_fallback_${++_callSeq}`;
  return out;
}

const errText = (e) => String(e?.message || e?.error?.message || e || "");

const UNKNOWN_FIELD_RE = /unrecogni[sz]ed (?:request )?(?:argument|field|parameter)|unknown (?:request )?(?:argument|field|parameter)|extra (?:fields|inputs)/i;

/** Whether a 400 / 422 is about the no-cache field: it names `cache`, or an unknown field that is none of the others sent. */
function refusesCacheField(error, params) {
  const text = errText(error);
  if (/\bcache\b|\bno-cache\b/i.test(text)) return true;
  return UNKNOWN_FIELD_RE.test(text) && !Object.keys(params).some((k) => k !== "cache" && new RegExp(`\\b${k}\\b`).test(text));
}

/**
 * @param client       { chat: { completions: { create(params, { signal, timeout }) } } }
 * @param connectCheck (baseUrl) => Promise
 * @param txTools      names of the tools that send transactions (see toolCallProblem)
 * @param stateTools   names of the tools that change something else
 * attempt(request) takes and settles its own breaker ticket and never throws:
 * { ok: true, message, usage } | { ok: false, reason, detail, outage } (`skipped` = breaker open).
 * request.optional: extra body fields; one the gateway refuses by name is dropped and remembered.
 * noCache ()=>bool: the gateway stores whole answers and would serve an identical question an old
 * one, so every request asks for a fresh one. A gateway that refuses the field gets the same request
 * without it; only when exactly that request is answered does the field stay off, and
 * onNoCacheRefused() is called (once). Any other change to the request asks with the field again.
 * As PRIMARY (llm-router.js): `normalize` runs on the raw answer, `maskModel` keeps the model id out
 * of the log detail, `strictRefusals` opens the breaker at once on a refused key / used-up budget and
 * for a short while after GATEWAY_REFUSAL_STREAK refused requests in a row (onDown kind "refusing").
 */
export function createFallbackGateway({
  baseUrl, apiKey, client, timeoutMs = FALLBACK_TIMEOUT_DEFAULT_MS,
  connectCheck = tcpConnectCheck, breaker = createBreaker(), txTools = new Set(), stateTools = new Set(),
  noCache = () => false, normalize = (r) => r, maskModel = () => false, strictRefusals = false, onFieldRefused = null, onNoCacheRefused = null,
}) {
  const noRequired = new Set(); // models that refused tool_choice=required
  const noToolChoice = new Set(); // models that refused tool_choice at all
  const refusedFields = new Set(); // optional fields the gateway refused
  let cacheRefused = false;
  let refusals = 0; // refused requests in a row
  let lastFailure = null; // reason of the last attempt when it failed (shown by /llm)

  async function complete({ model, messages, tools, temperature, maxTokens, toolChoice, optional = {} }, signal) {
    await connectCheck(baseUrl);
    let choice = noToolChoice.has(model) ? null : toolChoice;
    if (choice === "required" && noRequired.has(model)) choice = "auto";
    let dropCache = false;
    for (;;) {
      signal.throwIfAborted();
      const params = { model, messages: portableMessages(messages), tools, temperature, max_tokens: maxTokens };
      if (choice) params.tool_choice = choice;
      if (noCache() && !cacheRefused && !dropCache) params.cache = { "no-cache": true };
      for (const [k, v] of Object.entries(optional)) if (!refusedFields.has(k)) params[k] = v;
      try {
        const response = await client.chat.completions.create(params, { signal, timeout: timeoutMs });
        // Learned only now, from a request that lacked nothing but the field.
        if (dropCache && !cacheRefused) { cacheRefused = true; onNoCacheRefused?.(); }
        const message = usableMessage(normalize(response), txTools, stateTools);
        if (toolChoice === "required" && choice === "auto") noRequired.add(model);
        if (toolChoice && !choice) noToolChoice.add(model);
        return { message, usage: response.usage };
      } catch (error) {
        // A refusal of the tool_choice value is not an outage: same request, weaker choice.
        const refused = error?.status === 400 || error?.status === 422;
        const field = refused && Object.keys(optional).find((k) => k in params && errText(error).includes(k));
        if (field) { refusedFields.add(field); onFieldRefused?.(field); dropCache = false; continue; }
        if (refused && params.cache && refusesCacheField(error, params)) { dropCache = true; continue; }
        if (refused && choice === "required") { choice = "auto"; dropCache = false; continue; }
        if (refused && choice && /tool_choice/i.test(errText(error))) { choice = null; dropCache = false; continue; }
        throw error;
      }
    }
  }

  return {
    available: () => breaker.available(),
    state: () => ({ ...breaker.state(), lastFailure }),
    async attempt(request) {
      const ticket = breaker.acquire();
      if (!ticket) return { ok: false, skipped: true, reason: "skipped", detail: "", outage: true };
      let settled = false;
      let timer;
      const cancel = request.signal; // a caller that no longer wants the answer: the request is stopped
      let onCancel = null;
      try {
        const ac = new AbortController();
        if (cancel) {
          onCancel = () => ac.abort();
          if (cancel.aborted) ac.abort(); else cancel.addEventListener("abort", onCancel, { once: true });
        }
        // The SDK's own timeout ends when the headers arrive; this one covers the whole attempt.
        const deadline = new Promise((_, reject) => {
          timer = setTimeout(() => {
            reject(reasonError(`timeout (${timeoutMs / 1000} s)`));
            ac.abort();
          }, timeoutMs);
        });
        const work = complete(request, ac.signal);
        work.catch(() => {}); // it may still reject after the deadline won
        const result = await Promise.race([work, deadline]);
        settled = true;
        breaker.success(ticket);
        refusals = 0;
        lastFailure = null;
        return { ok: true, ...result };
      } catch (error) {
        if (cancel?.aborted) {
          settled = true;
          // Stopped because its time was up: too slow is a failure. For any other reason it says nothing.
          if (cancel.reason === "late") breaker.failure(ticket, "no answer in the caller's time"); else breaker.abandon(ticket);
          return { ok: false, reason: "cancelled", outage: false, detail: "" };
        }
        const refusal = strictRefusals ? gatewayRefusal(error) : null;
        const reason = refusal?.reason ?? describeGatewayError(error);
        const outage = !!refusal || isGatewayOutage(error);
        const status = Number(error?.status);
        refusals = strictRefusals && !outage && status >= 400 && status < 500 ? refusals + 1 : 0;
        lastFailure = reason;
        settled = true;
        // An answer that only refuses this request still shows the gateway is reachable.
        if (refusals >= GATEWAY_REFUSAL_STREAK) breaker.failure(ticket, reason, { immediate: true, waitMs: GATEWAY_REFUSAL_STREAK_COOLDOWN_MS, kind: "refusing" });
        else if (outage) breaker.failure(ticket, reason, refusal ? { immediate: true, waitMs: GATEWAY_REFUSED_COOLDOWN_MS } : {}); else breaker.success(ticket);
        return { ok: false, reason, outage, detail: error?.gatewayReason ? "" : maskGatewayText(errText(error), { baseUrl, apiKey, modelId: maskModel() ? request?.model : "" }) };
      } finally {
        clearTimeout(timer);
        if (onCancel) cancel.removeEventListener("abort", onCancel);
        if (!settled) breaker.failure(ticket, "request failed");
      }
    },
  };
}
