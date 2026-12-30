/**
 * LLM provider status for Telegram (2026-09-30).
 *
 * Every role runs Claude through the Claude Code CLI (llm-cli.js) and drops to
 * the OpenAI-compatible fallback (OpenRouter) when the CLI is rate-limited,
 * logged out or erroring. That switch used to be visible only in the agent log,
 * so a dead login could run the bot on the fallback for days unnoticed. This
 * module keeps a small state machine fed by agent.js and:
 *   - sends ONE Telegram alert per state change (Claude unavailable, Claude
 *     back, LLM down, fallback answering again) — never one per call;
 *   - renders a one-line status for the rolling management/screening messages;
 *   - renders the /llm command reply.
 *
 * States: "ok" (Claude answering), "degraded" (fallback answering),
 * "down" (the last step failed on every model). A single transient CLI error is
 * not a state change; CLI_ERROR_ALERT_STREAK consecutive errors are, as is any
 * rejected login or rate limit (those set a cooldown in llm-cli.js).
 * With a fallback gateway configured (llm-fallback.js) it also sends one alert when
 * the gateway's breaker opens and one when it answers again, and shows the chain.
 * Roles on gateway/default (llm-router.js) start on the gateway instead, with Claude behind it. For
 * those the state above says nothing about Claude: its failures count only when it was needed
 * (recordStandbyFailure), and the gateway has its own unavailable / back pair.
 * Never throws into the agent loop.
 */
import { log } from "./logger.js";
import { sendHTML, escapeHTML } from "./telegram.js";
import { fmtWib } from "./wib-time.js";
import { llmTookShort, llmTookText } from "./llm-timing.js";
import { GATEWAY_LABEL, GATEWAY_ROLE_ID, isGatewayRoleModel, ROUTER_ROLES } from "./llm-router.js";

const CLI_PREFIX = "claude-cli/";
const CLI_ERROR_ALERT_STREAK = 3;
// A "down" alert for the same cause is not repeated within this window: a flapping
// provider would otherwise alternate down/answering alerts every cycle.
const DOWN_REPEAT_MS = 30 * 60_000;

const _status = {
  state: "ok",
  since: Date.now(),
  reason: null,        // "login" | "rate_limit" | "error" | "provider"
  detail: null,        // last error text (trimmed)
  retryAt: null,       // Claude cooldown end (ms)
  fallbackModel: null,
  cliErrorStreak: 0,
  fallbackCalls: 0,    // answered by the fallback since leaving "ok"
  lastCall: null,      // { at, role, model, via: "claude" | "fallback" | "direct", took (llm-timing.js) }
  lastDownAlertAt: 0,
  lastDownDetail: null,
  cliReason: null,     // the degraded reason to return to when "down" clears via the fallback
};

let _notify = (html) => sendHTML(html);

// () => { primary, lastResort, open, since, retryAt, reason } — set by agent.js only when a
// fallback gateway is configured; null = no gateway (every text below is then unchanged).
let _chainSource = null;

export function setFallbackChainSource(fn) {
  _chainSource = typeof fn === "function" ? fn : null;
}

function fallbackChain() {
  try { return _chainSource?.() ?? null; } catch { return null; }
}

// () => { problem, claude: { SCREENER, … }, lastResort, open, since, retryAt, reason, lastFailure } — agent.js.
let _routerSource = null;

export function setRouterSource(fn) {
  _routerSource = typeof fn === "function" ? fn : null;
}

function routerState() {
  try { return _routerSource?.() ?? null; } catch { return null; }
}

// Steps of gateway/default roles: who answered last, and Claude's health as their fallback.
const freshRouter = () => ({ last: null, gateway: 0, claude: 0, lastResort: 0 });
const freshStandby = () => ({ broken: false, kind: null, detail: null, retryAt: null, streak: 0, alertedAt: null });
const _router = freshRouter();
const _standby = freshStandby();
const STANDBY_ALERT_WINDOW_MS = 60 * 60_000;

let _noCacheRefused = false;
const NO_CACHE_LINE = "• ⚠️ The gateway refused the no-cache field: an identical question may get a stored answer";

/** The gateway does not accept `cache: {"no-cache": true}`: said once per process, then shown by /llm. */
export function recordNoCacheRefused() {
  try {
    if (_noCacheRefused) return;
    _noCacheRefused = true;
    log("llm_status", "[LLM_FALLBACK] gateway refused the no-cache field — sending without it; identical requests may return a stored answer");
    send("⚠️ <b>Gateway refused the no-cache field</b> — requests go without it now. If it stores answers, a repeated question about a position can get an old one.\n" +
      "• Check with <code>scripts/research/gateway-preflight.mjs</code>, or put the roles back on Claude in /settings → LLM models");
  } catch (e) {
    log("llm_status", `recordNoCacheRefused failed (ignored): ${e.message}`);
  }
}

// A flapping gateway sends at most one unavailable / back pair per window; further outages are
// counted and named in the next alert. Log lines are not limited.
const GATEWAY_ALERT_WINDOW_MS = 60 * 60_000;
const freshAlerts = () => ({ lastDownAt: null, announced: false, suppressed: 0 });
const _gatewayAlerts = freshAlerts(); // as the fallback behind Claude
const _primaryAlerts = freshAlerts(); // as the first provider (gateway/default roles)

function suppressedNote(a) {
  const n = a.suppressed;
  a.suppressed = 0;
  return n ? ` (${n} more flap${n === 1 ? "" : "s"} suppressed)` : "";
}

/**
 * The gateway's breaker opened, or (`probe`) a later probe failed too. A probe only matters for
 * an outage whose alert was suppressed: it is announced once the window is over.
 * `reason` is describeGatewayError() text.
 */
export function recordGatewayDown({ model, lastResortModel, reason, retryAt, probe = false, primary = false, kind = null }) {
  try {
    const refusing = primary && kind === "refusing"; // it answers, but every request with an HTTP 4xx
    log("llm_status", primary ? `[LLM_STATUS] gateway model ${probe ? "still " : ""}${refusing ? "refusing requests" : "unavailable"} (${reason}) — using Claude`
      : `[LLM_STATUS] fallback gateway ${probe ? "still " : ""}unavailable (${model}: ${reason}) — using ${lastResortModel}`);
    const a = primary ? _primaryAlerts : _gatewayAlerts;
    if (probe && a.announced) return;
    if (a.lastDownAt != null && Date.now() - a.lastDownAt < GATEWAY_ALERT_WINDOW_MS) {
      if (!probe) a.suppressed += 1;
      return;
    }
    if (probe && a.suppressed) a.suppressed -= 1; // this outage was counted when it opened
    a.lastDownAt = Date.now();
    a.announced = true;
    send((refusing ? `⚠️ <b>Gateway model keeps refusing requests</b> (${escapeHTML(reason || "?")}) — using Claude`
      : (primary ? "⚠️ <b>Gateway model unavailable</b> — using Claude · "
        : `⚠️ <b>Fallback gateway unavailable</b> — using <code>${escapeHTML(shortModelName(lastResortModel))}</code> · `) + escapeHTML(reason || "?")) +
      ` · skipped until <code>${hhmm(retryAt)}</code>${suppressedNote(a)}`);
  } catch (e) {
    log("llm_status", `recordGatewayDown failed (ignored): ${e.message}`);
  }
}

/** The gateway is reachable again after its breaker had opened; alerted only when the outage was. */
export function recordGatewayBack({ model, since, primary = false }) {
  try {
    log("llm_status", primary ? "[LLM_STATUS] gateway model reachable again" : `[LLM_STATUS] fallback gateway reachable again (${model})`);
    const a = primary ? _primaryAlerts : _gatewayAlerts;
    if (!a.announced) return;
    a.announced = false;
    send((primary ? "✅ <b>Gateway model back</b> — first in line again"
      : `✅ <b>Fallback gateway back</b> — <code>${escapeHTML(shortModelName(model))}</code> reachable again`) +
      ` · down since <code>${hhmm(since)}</code>${suppressedNote(a)}`);
  } catch (e) {
    log("llm_status", `recordGatewayBack failed (ignored): ${e.message}`);
  }
}

/** "Claude ✗ → gw-general ✓ → gemini-helium": ✗ = not answering, ✓ = gave the last answer. */
function chainText(chain) {
  const last = _status.lastCall;
  const name = (model, down) => {
    const answered = last?.via === "fallback" && last.model === model;
    return `<code>${escapeHTML(shortModelName(model))}</code>${down ? " ✗" : answered ? " ✓" : ""}`;
  };
  const claude = `Claude${_status.state !== "ok" ? " ✗" : last?.via === "claude" ? " ✓" : ""}`;
  return [claude, ...(chain.primary ? [name(chain.primary, chain.open)] : []), name(chain.lastResort, false)].join(" → ");
}

/** Test hook: replace the Telegram sender. */
export function setLlmStatusNotifier(fn) {
  _notify = typeof fn === "function" ? fn : (html) => sendHTML(html);
}

/** Test hook: back to the initial state. */
export function resetLlmStatus() {
  Object.assign(_status, {
    state: "ok", since: Date.now(), reason: null, detail: null, retryAt: null,
    fallbackModel: null, cliErrorStreak: 0, fallbackCalls: 0, lastCall: null,
    lastDownAlertAt: 0, lastDownDetail: null, cliReason: null,
  });
  Object.assign(_gatewayAlerts, freshAlerts());
  Object.assign(_primaryAlerts, freshAlerts());
  Object.assign(_router, freshRouter());
  Object.assign(_standby, freshStandby());
  _noCacheRefused = false;
}

export function getLlmStatus() {
  return { ..._status, lastCall: _status.lastCall ? { ..._status.lastCall } : null };
}

/** "claude-cli/claude-opus-5-5" → "Claude Opus 5.5"; "google/gemini-helium" → "gemini-helium". */
export function shortModelName(model) {
  if (typeof model !== "string" || !model) return "?";
  if (model === GATEWAY_ROLE_ID) return GATEWAY_LABEL;
  let m = model.startsWith(CLI_PREFIX) ? model.slice(CLI_PREFIX.length) : model;
  const full = m.match(/^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?$/i);
  if (full) {
    const family = full[1][0].toUpperCase() + full[1].slice(1);
    return `Claude ${family} ${full[2]}${full[3] ? `.${full[3]}` : ""}`;
  }
  if (model.startsWith(CLI_PREFIX)) return `Claude ${m[0].toUpperCase()}${m.slice(1)}`;
  const slash = m.lastIndexOf("/");
  return slash >= 0 ? m.slice(slash + 1) : m;
}

// "06:12 WIB" — the CLI's own "resets 10pm (America/New_York)" text stays quoted in the
// detail; retryAt is that reset already converted to an instant (llm-cli.js).
function hhmm(ms) {
  return fmtWib(ms, "time") ?? "?";
}

function ago(ms) {
  const min = Math.max(0, Math.round((Date.now() - ms) / 60_000));
  if (min < 1) return "just now";
  if (min < 60) return `${min}m ago`;
  const h = Math.floor(min / 60);
  return `${h}h ${min % 60}m ago`;
}

function trim(text, n = 160) {
  const s = String(text ?? "").replace(/\s+/g, " ").trim();
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

function send(html) {
  try {
    Promise.resolve(_notify(html)).catch((e) => log("telegram_error", `LLM status alert failed: ${e.message}`));
  } catch (e) {
    log("telegram_error", `LLM status alert failed: ${e.message}`);
  }
}

function setState(state, patch = {}) {
  if (_status.state !== state) _status.since = Date.now();
  _status.state = state;
  Object.assign(_status, patch);
}

function unavailableAlert(reason, detail, fallbackModel, retryAt) {
  const fb = `<code>${escapeHTML(fallbackModel || "fallback")}</code>`;
  if (reason === "login") {
    return `⚠️ <b>Claude unavailable</b> — login rejected\n` +
      `<code>${escapeHTML(trim(detail))}</code>\n` +
      `• Using fallback ${fb}; Claude is retried${retryAt ? ` at <code>${hhmm(retryAt)}</code>` : " every 15m"}\n` +
      `• Fix on the VM as <code>angga</code>: <code>claude setup-token</code> → <code>CLAUDE_CODE_OAUTH_TOKEN</code> in <code>/opt/meridian/.env</code> → restart`;
  }
  if (reason === "rate_limit") {
    return `⏳ <b>Claude rate-limited</b>${retryAt ? ` until <code>${hhmm(retryAt)}</code>` : ""}\n` +
      `• Using fallback ${fb} until then\n<code>${escapeHTML(trim(detail))}</code>`;
  }
  return `⚠️ <b>Claude CLI failing</b> — ${CLI_ERROR_ALERT_STREAK} errors in a row\n` +
    `<code>${escapeHTML(trim(detail))}</code>\n• Using fallback ${fb} for each step until Claude answers`;
}

function classifyCliError(message, cooldown) {
  if (/^Claude CLI unavailable/i.test(message)) return "cooldown";
  if (cooldown?.reason) return cooldown.reason;
  return "error";
}

function countRouted(via, took = null) {
  _router[via] += 1;
  _router.last = { at: Date.now(), via, took };
}

/** The gateway answered as the first provider of a gateway/default role. */
export function recordGatewayAnswer({ role, took = null }) {
  try {
    countRouted("gateway", took);
    _status.lastCall = { at: Date.now(), role, model: GATEWAY_ROLE_ID, via: "gateway", took };
    if (_status.state !== "down") return;
    setState("ok", { reason: null, detail: null, retryAt: null });
    log("llm_status", "[LLM_STATUS] LLM answering again via the gateway model");
    send(`✅ <b>LLM answering again</b> via <code>${GATEWAY_LABEL}</code>`);
  } catch (e) {
    log("llm_status", `recordGatewayAnswer failed (ignored): ${e.message}`);
  }
}

/**
 * The gateway did not answer a step and Claude, its fallback, failed too. Login and rate-limit
 * failures alert at once, others after CLI_ERROR_ALERT_STREAK in a row; the same cause at most
 * once an hour, and not when a claude-cli/ role has already reported it.
 */
export function recordStandbyFailure({ role, model, error, lastResortModel, cooldown = null }) {
  try {
    const message = String(error?.message || error || "");
    let kind = classifyCliError(message, cooldown);
    if (kind === "cooldown") {
      if (_standby.broken) return; // a known outage, no new information
      kind = cooldown?.reason ?? "error";
    }
    _standby.streak += 1;
    if (kind === "error" && _standby.streak < CLI_ERROR_ALERT_STREAK) return;
    const now = Date.now();
    const repeat = _standby.kind === kind && _standby.alertedAt != null && now - _standby.alertedAt < STANDBY_ALERT_WINDOW_MS;
    const known = _status.state === "degraded" && _status.reason === kind;
    Object.assign(_standby, { broken: true, kind, detail: trim(message, 300), retryAt: cooldown?.until ?? null });
    if (repeat || known) return;
    _standby.alertedAt = now;
    log("llm_status", `[LLM_STATUS] Claude unavailable as the gateway's fallback (${kind}) — using ${lastResortModel} (${role} ${model})`);
    const why = { login: "login rejected", rate_limit: "rate-limited" }[kind] ?? `${CLI_ERROR_ALERT_STREAK} errors in a row`;
    send(`⚠️ <b>Claude fallback unavailable</b> — ${why}\n<code>${escapeHTML(trim(message))}</code>\n` +
      `• The gateway model did not answer either: using <code>${escapeHTML(shortModelName(lastResortModel))}</code>` +
      `${_standby.retryAt ? `; Claude is retried after <code>${hhmm(_standby.retryAt)}</code>` : ""}` +
      (kind === "login" ? "\n• Fix on the VM as <code>angga</code>: <code>claude setup-token</code> → <code>CLAUDE_CODE_OAUTH_TOKEN</code> in <code>/opt/meridian/.env</code> → restart" : ""));
  } catch (e) {
    log("llm_status", `recordStandbyFailure failed (ignored): ${e.message}`);
  }
}

/** A claude-cli/ model answered; `router`: as the fallback of a gateway/default role. */
export function recordClaudeSuccess({ role, model, router = false, took = null }) {
  try {
    if (router) countRouted("claude", took);
    const standbyBack = _standby.broken && _standby.alertedAt != null && _status.state === "ok";
    Object.assign(_standby, freshStandby());
    if (standbyBack) send(`✅ <b>Claude fallback back</b> — <code>${escapeHTML(shortModelName(model))}</code> answering again`);
    const wasState = _status.state;
    const since = _status.since;
    const fallbackCalls = _status.fallbackCalls;
    _status.lastCall = { at: Date.now(), role, model, via: "claude", took };
    _status.cliErrorStreak = 0;
    if (wasState !== "ok") {
      setState("ok", { reason: null, detail: null, retryAt: null, fallbackCalls: 0 });
      log("llm_status", `[LLM_STATUS] Claude answering again (${shortModelName(model)})`);
      send(`✅ <b>Claude back</b> — <code>${escapeHTML(shortModelName(model))}</code> answering again\n` +
        `• ${wasState === "down" ? "LLM was down" : "Fallback was in use"} since <code>${hhmm(since)}</code>` +
        (fallbackCalls ? ` · ${fallbackCalls} step(s) answered by the fallback` : ""));
    }
  } catch (e) {
    log("llm_status", `recordClaudeSuccess failed (ignored): ${e.message}`);
  }
}

/**
 * A claude-cli/ call failed and the step goes to `fallbackModel`.
 * `cooldown` is llm-cli's getClaudeCliCooldown() after the failure.
 */
export function recordClaudeFailure({ role, model, error, fallbackModel, cooldown = null }) {
  try {
    const message = String(error?.message || error || "");
    const kind = classifyCliError(message, cooldown);
    _status.fallbackModel = fallbackModel || _status.fallbackModel;
    if (kind === "cooldown") return; // a known outage, no new information
    _status.cliErrorStreak += 1;
    const alertable = kind === "login" || kind === "rate_limit" || _status.cliErrorStreak >= CLI_ERROR_ALERT_STREAK;
    if (!alertable) return;
    const retryAt = cooldown?.until ?? null;
    if (_status.state === "ok" || (_status.state === "degraded" && _status.reason !== kind)) {
      setState("degraded", { reason: kind, detail: trim(message, 300), retryAt });
      log("llm_status", `[LLM_STATUS] Claude unavailable (${kind}) — fallback ${fallbackModel} (${role} ${model})`);
      send(unavailableAlert(kind, message, fallbackModel, retryAt));
    } else {
      _status.detail = trim(message, 300);
      _status.retryAt = retryAt;
    }
  } catch (e) {
    log("llm_status", `recordClaudeFailure failed (ignored): ${e.message}`);
  }
}

/** A non-CLI model answered: the fallback (after a CLI failure) or a role configured without claude-cli/. */
export function recordProviderSuccess({ role, model, viaFallback = false, router = false, took = null }) {
  try {
    if (router) countRouted("lastResort", took);
    _status.lastCall = { at: Date.now(), role, model, via: viaFallback ? "fallback" : "direct", took };
    if (viaFallback) _status.fallbackCalls += 1;
    if (_status.state === "down") {
      const next = viaFallback && !router ? "degraded" : "ok";
      setState(next, next === "ok" ? { reason: null, detail: null, retryAt: null } : { reason: _status.cliReason ?? "error" });
      log("llm_status", `[LLM_STATUS] LLM answering again via ${model}`);
      send(`✅ <b>LLM answering again</b> via <code>${escapeHTML(shortModelName(model))}</code>` +
        (router ? "\n• On the last resort — neither the gateway model nor Claude is answering yet"
          : viaFallback ? "\n• Still on the fallback — Claude is not answering yet" : ""));
    }
  } catch (e) {
    log("llm_status", `recordProviderSuccess failed (ignored): ${e.message}`);
  }
}

/** The step failed on its last model (fallback or a direct provider) after retries. */
export function recordProviderFailure({ role, model, error }) {
  try {
    const message = trim(error?.message || error || "", 300);
    const now = Date.now();
    const repeat = _status.state === "down"
      || (_status.lastDownDetail === message && now - _status.lastDownAlertAt < DOWN_REPEAT_MS);
    if (_status.state !== "down") _status.cliReason = _status.reason;
    setState("down", { reason: "provider", detail: message });
    if (repeat) return;
    _status.lastDownAlertAt = now;
    _status.lastDownDetail = message;
    log("llm_status", `[LLM_STATUS] LLM down — ${role} step failed on ${model}: ${message}`);
    send(`🛑 <b>LLM down</b> — ${escapeHTML(role || "agent")} step failed on <code>${escapeHTML(shortModelName(model))}</code>\n` +
      `<code>${escapeHTML(trim(message))}</code>\n` +
      `• Screening and LLM management decisions fail until a model answers; mechanical exits (stop loss, trailing, OOR, crash) keep running`);
  } catch (e) {
    log("llm_status", `recordProviderFailure failed (ignored): ${e.message}`);
  }
}

/** "Gateway model ✓ → Claude → gemini-helium" for a gateway/default role. */
function routerChainText(src, claude = "Claude") {
  const via = _router.last?.via;
  const mark = (name, id, down) => `${escapeHTML(name)}${down ? " ✗" : via === id ? " ✓" : ""}`;
  return [
    mark(GATEWAY_LABEL, "gateway", src.open),
    mark(claude, "claude", _standby.broken || _status.state === "degraded"),
    mark(shortModelName(src.lastResort), "lastResort", false),
  ].join(" → ");
}

/** The models' state in our own words, without a model name or an error text (env-snapshot.js). `roleModel` = the role's setting. */
export function llmServiceState(roleModel = null) {
  const s = _status;
  const claudeWhy = (kind) => ({ login: "Claude login rejected", rate_limit: "Claude rate-limited" }[kind] ?? "Claude CLI failing");
  if (s.state === "down") return { state: "down", why: "no model answered the last step", at: s.since };
  if (isGatewayRoleModel(roleModel)) {
    const src = routerState();
    if (!src || src.problem) return { state: "degraded", why: "gateway model not configured, using Claude" };
    if (src.open) return { state: "degraded", why: "gateway model not answering, using Claude", at: src.since ?? null };
    if (_standby.broken) return { state: "degraded", why: `the fallback is out: ${claudeWhy(_standby.kind)}` };
  } else if (s.state === "degraded") return { state: "degraded", why: `${claudeWhy(s.reason)}, using the fallback`, at: s.since };
  return s.lastCall ? { state: "ok", at: s.lastCall.at } : { state: "unknown", why: "not asked since the start" };
}

/**
 * One line for the rolling management/screening messages. `took` (llm-timing.js): this message's own wait for the
 * model; null when it asked none, then the last answer is shown with the time that one took.
 */
export function formatLlmStatusLine({ roleModel = null, took = null } = {}) {
  const s = _status;
  const own = llmTookText(took);
  const answer = (call) => {
    if (own) return ` · ${own}`;
    if (!call) return "";
    const d = llmTookShort(call.took);
    return ` · last answer ${ago(call.at)}${d ? ` (${d})` : ""}`;
  };
  const last = answer(s.lastCall);
  if (s.state === "down") {
    return `🤖 <b>LLM down</b> since <code>${hhmm(s.since)}</code> — <code>${escapeHTML(trim(s.detail, 80))}</code>${own ? ` · ${own}` : ""}`;
  }
  if (isGatewayRoleModel(roleModel)) {
    const src = routerState();
    if (!src || src.problem) return `${formatLlmStatusLine({ roleModel: src?.claude?.SCREENER, took })} · ⚠️ gateway model not configured`;
    const r = _router.last;
    if (!r) return `🤖 ${routerChainText(src)}${own ? ` · ${own}` : " · no LLM call since restart"}`;
    const retry = src.open && src.retryAt > Date.now() ? ` · retry <code>${hhmm(src.retryAt)}</code>` : "";
    return `🤖 ${r.via === "gateway" && !src.open ? "" : "⚠️ "}${routerChainText(src)}${retry}${answer(r)}`;
  }
  if (s.state === "degraded") {
    const why = s.reason === "login" ? "Claude login rejected"
      : s.reason === "rate_limit" ? "Claude rate-limited"
        : "Claude CLI failing";
    const retry = s.retryAt && s.retryAt > Date.now() ? ` · retry <code>${hhmm(s.retryAt)}</code>` : "";
    const chain = fallbackChain();
    if (chain) return `🤖 ⚠️ fallback ${chainText(chain)} — ${why}${retry}${last}`;
    return `🤖 ⚠️ fallback <code>${escapeHTML(shortModelName(s.fallbackModel))}</code> — ${why}${retry}${last}`;
  }
  if (!s.lastCall) return `🤖 ${escapeHTML(shortModelName(roleModel))}${last || " · no LLM call since restart"}`;
  const model = s.lastCall.via === "claude" ? s.lastCall.model : roleModel;
  const chain = String(model ?? "").startsWith(CLI_PREFIX) ? fallbackChain() : null;
  const standby = chain
    ? ` → ${[...(chain.primary ? [`${shortModelName(chain.primary)}${chain.open ? " ✗" : ""}`] : []), shortModelName(chain.lastResort)].map(escapeHTML).join(" → ")}`
    : "";
  return `🤖 ${escapeHTML(shortModelName(model))} ✓${standby}${last}`;
}

/** /llm command reply. */
export function formatLlmStatusReport(llmConfig = {}) {
  const s = _status;
  if (Object.values(ROUTER_ROLES).some((r) => isGatewayRoleModel(llmConfig[r.modelKey]))) return routerReport(llmConfig);
  const header = s.state === "ok" ? "✅ <b>LLM: Claude answering</b>"
    : s.state === "degraded" ? "⚠️ <b>LLM: on the fallback</b>"
      : "🛑 <b>LLM: down</b>";
  const chain = fallbackChain();
  const fallbackLines = chain ? [
    `• Chain: ${chainText(chain)}`,
    chain.primary
      ? `• Fallback gateway: <code>${escapeHTML(chain.primary)}</code> — ${chain.open
        ? `unavailable since <code>${hhmm(chain.since)}</code> (${escapeHTML(chain.reason || "?")}), ${s.state === "ok" || chain.retryAt <= Date.now()
          ? "probed on the next Claude failure" : `retried at <code>${hhmm(chain.retryAt)}</code>`}`
        : chain.lastFailure ? `last attempt failed: ${escapeHTML(chain.lastFailure)}` : "no failure recorded"}`
      : "• Fallback gateway: not used — claudeCliFallbackModel names no model of it",
    `• Last resort: <code>${escapeHTML(chain.lastResort)}</code>`,
  ] : [`• Fallback: <code>${escapeHTML(llmConfig.claudeCliFallbackModel || s.fallbackModel || "?")}</code>`];
  const lines = [
    header,
    "",
    `• Screening: <code>${escapeHTML(llmConfig.screeningModel || "?")}</code>`,
    `• Management: <code>${escapeHTML(llmConfig.managementModel || "?")}</code>`,
    `• General: <code>${escapeHTML(llmConfig.generalModel || "?")}</code>`,
    ...fallbackLines,
    "",
    `• State since <code>${hhmm(s.since)}</code>${s.reason ? ` (${escapeHTML(s.reason)})` : ""}`,
    ...(_noCacheRefused ? [NO_CACHE_LINE] : []),
  ];
  if (s.retryAt && s.retryAt > Date.now()) lines.push(`• Claude retried at <code>${hhmm(s.retryAt)}</code>`);
  if (s.detail) lines.push(`• Last error: <code>${escapeHTML(trim(s.detail, 200))}</code>`);
  if (s.fallbackCalls) lines.push(`• Steps answered by the fallback: ${s.fallbackCalls}`);
  lines.push(s.lastCall
    ? `• Last answer: ${escapeHTML(s.lastCall.role || "?")} · <code>${escapeHTML(shortModelName(s.lastCall.model))}</code> · ${ago(s.lastCall.at)}`
    : "• No LLM call since the last restart");
  try {
    const usage = formatLlmUsageLines();
    if (usage.length) lines.push("", ...usage.map((l) => `• ${l}`));
  } catch { /* telemetry never breaks /llm */ }
  return lines.join("\n");
}

/** /llm when at least one role runs on gateway/default: the chain of every role, never the gateway's id. */
function routerReport(llmConfig) {
  const s = _status;
  const src = routerState() ?? { problem: "the agent is not loaded", claude: {}, lastResort: "?" };
  const via = _router.last?.via;
  const header = s.state === "down" ? "🛑 <b>LLM: down</b>"
    : src.problem ? "⚠️ <b>LLM: gateway model not configured</b>"
      : via === "claude" ? "⚠️ <b>LLM: on the Claude fallback</b>"
        : via === "lastResort" ? "⚠️ <b>LLM: on the last resort</b>"
          : via === "gateway" ? "✅ <b>LLM: gateway model answering</b>" : "<b>LLM: gateway model first</b>";
  const chainOf = (role, r) => {
    const model = llmConfig[r.modelKey];
    const last = shortModelName(src.lastResort);
    if (!isGatewayRoleModel(model)) return String(model || "?").startsWith(CLI_PREFIX) ? [model, ...(src.problem ? [] : [GATEWAY_LABEL]), last] : [model || "?"];
    const claude = shortModelName(src.claude?.[role]);
    return src.problem ? [claude, last] : [GATEWAY_LABEL, claude, last];
  };
  const lines = [
    header, "",
    ...Object.entries(ROUTER_ROLES).map(([role, r]) => `• ${r.name[0].toUpperCase()}${r.name.slice(1)}: ${chainOf(role, r).map((m) => `<code>${escapeHTML(m)}</code>`).join(" → ")}`),
    src.problem ? `• Gateway model: not used — ${escapeHTML(src.problem)}`
      : `• Gateway model: ${src.open ? `unavailable since <code>${hhmm(src.since)}</code> (${escapeHTML(src.reason || "?")}), ${src.retryAt > Date.now() ? `retried at <code>${hhmm(src.retryAt)}</code>` : "tried on the next step"}`
        : src.lastFailure ? `last attempt failed: ${escapeHTML(src.lastFailure)}` : "no failure recorded"}`,
    ...(_noCacheRefused ? [NO_CACHE_LINE] : []),
    `• Claude: ${_standby.broken ? `failed when last needed (${escapeHTML(_standby.kind)})` : s.state === "degraded" ? `unavailable (${escapeHTML(s.reason || "?")})` : "no failure recorded"}`,
    `• Steps since restart: gateway ${_router.gateway} · Claude ${_router.claude} · last resort ${_router.lastResort}`,
  ];
  const detail = _standby.broken ? _standby.detail : s.detail;
  if (detail) lines.push(`• Last error: <code>${escapeHTML(trim(detail, 200))}</code>`);
  lines.push(s.lastCall
    ? `• Last answer: ${escapeHTML(s.lastCall.role || "?")} · <code>${escapeHTML(shortModelName(s.lastCall.model))}</code> · ${ago(s.lastCall.at)}`
    : "• No LLM call since the last restart");
  try {
    const usage = formatLlmUsageLines();
    if (usage.length) lines.push("", ...usage.map((l) => `• ${l}`));
  } catch { /* telemetry never breaks /llm */ }
  return lines.join("\n");
}

// ── Token usage telemetry (efficiency review L4, 2026-12-01) ─────────────────
// One record per LLM step that produced an answer. In memory only (lost on restart).
// Convention for every record: `input_tokens` is UNCACHED input. The Anthropic /
// Claude CLI usage object already reports it that way (cache reads and writes are
// separate fields); the OpenAI-compatible `prompt_tokens` INCLUDES cached tokens, so
// the fallback normaliser subtracts `cached_tokens`. Null = not reported.
const USAGE_RING_MAX = 2000;
const USAGE_WINDOW_MS = 24 * 3600_000;
const _usageRing = [];
const _usageTotals = new Map(); // role -> running totals since process start (not ring-bounded)

function nn(v) {
  const n = typeof v === "string" && v.trim() === "" ? NaN : Number(v);
  return v != null && typeof v !== "boolean" && Number.isFinite(n) && n >= 0 ? n : null;
}

/** OpenAI-compatible `response.usage` → the shared usage shape (cost null). Never throws. */
export function normalizeOpenAiUsage(usage) {
  const u = usage && typeof usage === "object" ? usage : {};
  const prompt = nn(u.prompt_tokens);
  const cached = nn(u.prompt_tokens_details?.cached_tokens);
  return {
    input_tokens: prompt == null ? null : Math.max(0, prompt - (cached ?? 0)),
    cache_read_tokens: cached,
    cache_creation_tokens: null,
    output_tokens: nn(u.completion_tokens),
    cost_usd: null,
    duration_ms: null,
    duration_api_ms: null,
    num_turns: null,
  };
}

const dash = (v) => (v == null ? "-" : String(v));

/** The one log line (no prompt, tool-argument or response text). Pure. */
export function formatLlmUsageLine({ role, step, provider, model, usage, wallMs, promptChars }) {
  const u = usage || {};
  const cost = nn(u.cost_usd);
  return `[LLM_USAGE] role=${dash(role)} step=${dash(step)} provider=${dash(provider)} model=${dash(model)}` +
    ` input=${dash(nn(u.input_tokens))} cache_read=${dash(nn(u.cache_read_tokens))} cache_write=${dash(nn(u.cache_creation_tokens))}` +
    ` output=${dash(nn(u.output_tokens))} cost_usd=${cost == null ? "-" : cost.toFixed(4)}` +
    ` api_ms=${dash(nn(u.duration_api_ms))} wall_ms=${dash(nn(wallMs))} prompt_chars=${dash(nn(promptChars))}`;
}

const emptyTotals = () => ({ steps: 0, input: 0, cache_read: 0, cache_write: 0, output: 0, cost: 0, cost_steps: 0 });
function addInto(t, r) {
  t.steps += 1;
  t.input += r.input_tokens ?? 0;
  t.cache_read += r.cache_read_tokens ?? 0;
  t.cache_write += r.cache_creation_tokens ?? 0;
  t.output += r.output_tokens ?? 0;
  t.cost += r.cost_usd ?? 0;
  if (r.cost_usd != null) t.cost_steps += 1;
}
function finish(t) {
  const denom = t.input + t.cache_read + t.cache_write;
  return { ...t, cache_share: denom > 0 ? t.cache_read / denom : null };
}

let _usageLog = log;
/** Test seam: replace the logger recordLlmUsage uses (null restores the real one). */
export function __setLlmUsageLoggerForTests(fn) {
  _usageLog = typeof fn === "function" ? fn : log;
}

/**
 * Log one answered step and add it to the aggregate. NOTHING can leave this function:
 * `usage` and `promptChars` may be passed as thunks, evaluated inside the guard, so a
 * throw while computing them cannot reach the agent step; the error path's own log is
 * guarded too.
 */
export function recordLlmUsage({ role, step = null, provider, model, usage = null, wallMs = null, promptChars = null, now = Date.now() }) {
  try {
    const rawUsage = typeof usage === "function" ? usage() : usage;
    const chars = typeof promptChars === "function" ? promptChars() : promptChars;
    const u = { ...normalizeOpenAiUsage(null), ...(rawUsage || {}) };
    const key = role || "?";
    const rec = {
      at: now, role: key,
      input_tokens: nn(u.input_tokens), cache_read_tokens: nn(u.cache_read_tokens),
      cache_creation_tokens: nn(u.cache_creation_tokens), output_tokens: nn(u.output_tokens), cost_usd: nn(u.cost_usd),
    };
    _usageRing.push(rec);
    if (_usageRing.length > USAGE_RING_MAX) _usageRing.splice(0, _usageRing.length - USAGE_RING_MAX);
    if (!_usageTotals.has(key)) _usageTotals.set(key, emptyTotals());
    addInto(_usageTotals.get(key), rec);
    _usageLog("llm_usage", formatLlmUsageLine({ role: key, step, provider, model, usage: u, wallMs, promptChars: chars }));
  } catch (e) {
    try { _usageLog("llm_usage", `recordLlmUsage failed (ignored): ${e?.message}`); } catch { /* nothing may escape */ }
  }
}

/** { since_start: {role: totals}, last_24h: {role: totals} }; cache_share = cache_read / (input + cache_read + cache_write), null when that is 0. */
export function getLlmUsageSummary({ now = Date.now(), windowMs = USAGE_WINDOW_MS } = {}) {
  const since_start = {};
  for (const [role, t] of _usageTotals) since_start[role] = finish(t);
  const win = new Map();
  for (const r of _usageRing) {
    if (now - r.at > windowMs) continue;
    if (!win.has(r.role)) win.set(r.role, emptyTotals());
    addInto(win.get(r.role), r);
  }
  const last_24h = {};
  for (const [role, t] of win) last_24h[role] = finish(t);
  return { since_start, last_24h };
}

export function resetLlmUsage() {
  _usageRing.length = 0;
  _usageTotals.clear();
}

function compact(n) {
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e5) return `${Math.round(n / 1e3)}k`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
  return String(Math.round(n));
}

function usageLine(label, role, t) {
  const total = t.input + t.cache_read + t.cache_write;
  const cache = t.cache_share == null ? "" : ` (cache ${Math.round(t.cache_share * 100)} %)`;
  const cost = t.cost_steps > 0 ? ` · $${t.cost.toFixed(2)}` : "";
  return `${label}: ${role} ${t.steps} steps · in ${compact(total)}${cache} · out ${compact(t.output)}${cost}`;
}

/** Lines appended to /llm; empty array when nothing was recorded. */
export function formatLlmUsageLines({ now = Date.now() } = {}) {
  const sum = getLlmUsageSummary({ now });
  const lines = [];
  for (const [role, t] of Object.entries(sum.last_24h)) lines.push(usageLine("Usage 24h", escapeHTML(role), t));
  if (!lines.length) return lines;
  for (const [role, t] of Object.entries(sum.since_start)) lines.push(usageLine("Since restart", escapeHTML(role), t));
  return lines;
}
