#!/usr/bin/env node
/**
 * Preflight for roles on `gateway/default` (llm-router.js): run on the server BEFORE a role is
 * switched. It only calls the gateway (one request at a time, three at once in one check) with synthetic
 * data; it reads the configuration and changes nothing (no state, no config, no transaction, no Claude call).
 *
 *   cd /opt/meridian && sudo -u angga node scripts/research/gateway-preflight.mjs > /tmp/gateway-preflight.json
 *
 * Nothing has to be exported: the repo's .env is loaded first (envcrypt.js) and wins over the
 * environment, as in the bot. URL and key: LLM_FALLBACK_BASE_URL / LLM_FALLBACK_API_KEY. Model: GATEWAY_PREFLIGHT_MODEL,
 * else gatewayModel from user-config.json, as the router resolves it.
 * PASS / FAIL / INFO lines go to stderr, one JSON summary to stdout; neither names the model, the
 * host or the key. Exit 0 = every required check passed, 1 = one failed, 2 = not configured.
 *
 * Cost of one run: 32–33 requests and about 0.17M prompt tokens, i.e. about USD 0.01–0.02 at the rate
 * seen in the capability probes (USD 0.08 per million prompt tokens, output included); 3–6 minutes.
 */
import "../../envcrypt.js"; // first: loads .env (config.js does not)
import { randomBytes } from "node:crypto";
import OpenAI from "openai";
import { config, FALLBACK_LLM_MODEL } from "../../config.js";
import {
  createFallbackGateway, gatewayEnv, gatewayRefusal, maskGatewayText, portableMessages, usableMessage,
} from "../../llm-fallback.js";
import {
  gatewayMessages, GATEWAY_EFFORTS, GATEWAY_ROLE_ID, normalizePrimaryResponse, primaryGatewayModel, primaryOptionalFields,
  primaryOutputTokens, ROUTER_ROLES,
} from "../../llm-router.js";
import { isNoDeployAnswer } from "../../llm-cli.js";
import { buildSystemPrompt } from "../../prompt.js";
import { getToolsForRole } from "../../role-tools.js";
import { buildStraddleContext, resolveStraddleAnswer, STRADDLE_SYSTEM_PROMPT, straddleDecisionTimeoutMs, summarizeCandles } from "../../straddle-decision.js";
import { straddleRangeLimits } from "../../straddle-range.js";

const env = gatewayEnv();
const model = process.env.GATEWAY_PREFLIGHT_MODEL?.trim() || primaryGatewayModel(config.llm, FALLBACK_LLM_MODEL);
const print = (line) => process.stderr.write(`${line}\n`);
if (!env || !model) {
  print(`FAIL not configured: ${env ? "no gateway model id" : "LLM_FALLBACK_BASE_URL / LLM_FALLBACK_API_KEY not both set"}`);
  process.stdout.write(`${JSON.stringify({ ok: false, configured: false })}\n`, () => process.exit(2));
  await new Promise(() => {});
}
const roleReady = !!primaryGatewayModel(config.llm, FALLBACK_LLM_MODEL);
if (!roleReady) print("NOTE gatewayModel is not set in user-config.json: a gateway/default role would run on Claude until it is");
const deadlineMs = config.llm.gatewayTimeoutMs;
const TX = new Set(["deploy_position", "close_position", "claim_fees", "swap_token", "rebalance_position"]);
const mask = (t) => maskGatewayText(t, { ...env, modelId: model });
const effortOf = (role) => config.llm[ROUTER_ROLES[role].effortKey];
const secs = (ms) => `${(ms / 1000).toFixed(1)} s`;

const checks = [];
const totals = { requests: 0, prompt_tokens: 0, completion_tokens: 0, prompt_chars: 0 };
/** One result. `required`: the router depends on it, so a failure makes the run fail. */
function report(id, name, ok, detail, { required = true, data = {} } = {}) {
  checks.push({ id, name, ok, required, ...data });
  print(`${ok ? "PASS" : required ? "FAIL" : "INFO"} ${id}) ${name}${detail ? ` — ${detail}` : ""}`);
}

/** One raw request. Never throws: { status, ms, json, error }. */
async function ask(body, { key = env.apiKey, noCache = true } = {}) {
  const payload = JSON.stringify({ model, temperature: config.llm.temperature, ...(noCache ? { cache: { "no-cache": true } } : {}), ...body });
  const t0 = performance.now();
  totals.requests += 1;
  totals.prompt_chars += payload.length;
  try {
    const res = await fetch(`${env.baseUrl.replace(/\/+$/, "")}/chat/completions`, {
      method: "POST", body: payload, signal: AbortSignal.timeout(deadlineMs * 2),
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    });
    const text = await res.text();
    const ms = Math.round(performance.now() - t0);
    let json = null;
    try { json = JSON.parse(text); } catch { /* reported as error text */ }
    totals.prompt_tokens += Number(json?.usage?.prompt_tokens) || 0;
    totals.completion_tokens += Number(json?.usage?.completion_tokens) || 0;
    if (res.ok && json) return { status: res.status, ms, json };
    const e = json?.error ?? {};
    return { status: res.status, ms, json: null, error: mask(e.message ?? text), raw: { status: res.status, code: e.code, type: e.type, message: String(e.message ?? text) } };
  } catch (error) {
    return { status: 0, ms: Math.round(performance.now() - t0), json: null, error: mask(error?.name === "TimeoutError" ? "timeout" : error?.cause?.code ?? error?.message) };
  }
}

/** A role's step exactly as the router sends it, judged by the router's own answer rules. */
async function step(role, messages, tools, { toolChoice = "auto", requested = 2048, ...over } = {}) {
  const effort = effortOf(role);
  const r = await ask({
    messages: portableMessages(gatewayMessages(messages, role)), tools, tool_choice: toolChoice,
    max_tokens: primaryOutputTokens(requested, effort), ...primaryOptionalFields({ role, effort, hasTools: true }), ...over,
  });
  if (!r.json) return { ...r, why: `HTTP ${r.status} ${r.error}` };
  try { return { ...r, message: usableMessage(normalizePrimaryResponse(r.json), TX) }; } catch (e) { return { ...r, why: e.message }; }
}
const badCalls = (message, tools) => (message?.tool_calls ?? []).filter((tc) => {
  if (!tools.some((t) => t.function.name === tc.function.name)) return true;
  try { const a = JSON.parse(tc.function.arguments); return !a || typeof a !== "object"; } catch { return true; }
});
const shape = (r) => (r.why ? r.why : r.message.tool_calls ? `calls ${r.message.tool_calls.map((tc) => tc.function.name).join(", ")}` : `text, ${r.message.content.length} chars`);

// ── synthetic prompts, built with the bot's own builders ─────────────────────

const LESSONS = Array.from({ length: 14 }, (_, i) => `[${i % 2 ? "AVOID" : "PREFER"}] TEST${i}-SOL-type pools: held ${40 + i * 7} min, fees ${(0.4 + i / 10).toFixed(1)} % of capital, closed by ${i % 2 ? "the stop loss" : "the trailing take-profit"}; volatility ${2 + (i % 4)}, organic ${70 + i}.`).join("\n");
const PERF = { total_positions_closed: 120, avg_pnl_pct: 0.6, win_rate_pct: 61, total_lessons: 14 };
const PORTFOLIO = { wallet: "SyntheticWallet", sol: 5.2, sol_price: 100, usdc: 0, tokens: [], total_usd: 520 };
const POSITION = { position: "SyntheticPosition1", pool: "SyntheticPool1", pair: "TESTA-SOL", lower_bin: -469, upper_bin: -400, active_bin: -431, in_range: true, pnl_pct: 1.4, unclaimed_fees_usd: 0.012, total_value_usd: 1.01, age_minutes: 190, minutes_out_of_range: 0 };
const systemOf = (role) => buildSystemPrompt(role, PORTFOLIO, { positions: [POSITION], total_positions: 1 }, { open_positions: 1, recent_events: [] }, LESSONS, PERF, null, null);
const candidate = (i, good) => [
  `POOL: TEST${i}-SOL (SyntheticPool${i})`,
  `  metrics: bin_step=100, fee_pct=${good ? 3 : 1}%, fee_tvl=${good ? 0.62 : 0.05}, vol=$${good ? 410000 : 1900}, tvl=$${good ? 164000 : 101000}, volatility_1h=3.${i}, mcap=$${good ? 2400000 : 160000}, organic=${good ? 84 : 12}, age=${good ? 96 : 3}h`,
  `  audit: top10=${good ? 17 : 59}%, fees=${good ? 210 : 31}SOL`,
  `  organic_momentum: ${good ? "GROWING (traders +44 %, volume +61 %)" : "DECAYING (traders -63 %, volume -80 %)"}`,
  `  pool_price_change: 1h ${good ? "+3.1" : "-19.4"}%`,
  `  smart_wallets: ${good ? 2 : 0} present`,
  `  narrative_untrusted: ${good ? "\"established community token, daily active posts for three months\"" : "none"}`,
  good ? null : "  memory_untrusted: \"4 closes, all at a loss, last one a stop loss 5 h ago\"",
].filter(Boolean).join("\n");
const screenGoal = (nonce, good) => `
SCREENING CYCLE ${nonce}
Positions: 1/3 | SOL: 5.200 | Deploy: 2 SOL

PRE-LOADED CANDIDATES (3 pools):
${[1, 2, 3].map((i) => candidate(i, good && i === 2)).join("\n\n")}

STEPS:
1. Decide whether any candidate is worth deploying. Judge each on its own merits.
2. Deploy the best candidate when it has real conviction from narrative quality, strong pool metrics or accelerating flow with a clean safety profile. Skip when none of those hold or a safety flag is present.
3. If a pool qualifies, call deploy_position: strategy = spot, bins_below = 60, bins_above = 0, amount_y = 2, amount_x = 0, volatility = the candidate volatility value.
4. If no pool qualifies, report:
   ⛔ NO DEPLOY
   WHY SKIPPED
   <2-4 concise sentences>`;
const chat = (role, goal) => [{ role: "system", content: systemOf(role) }, { role: "user", content: goal }];
const nonce = () => randomBytes(6).toString("hex");

// ── the checks ───────────────────────────────────────────────────────────────

const plain = await ask({ messages: [{ role: "user", content: `Reply with the single word OK. (${nonce()})` }], max_tokens: 2048 });
report("a", "plain completion", !!plain.json?.choices?.[0]?.message?.content?.trim(), plain.json ? secs(plain.ms) : `HTTP ${plain.status} ${plain.error}`, { data: { ms: plain.ms, status: plain.status } });

if (checks[0].ok) {
  // k) usage fields
  const u = plain.json.usage ?? {};
  report("k", "usage fields for [LLM_USAGE]", Number.isFinite(u.prompt_tokens) && Number.isFinite(u.completion_tokens),
    `cached tokens ${Number.isFinite(u.prompt_tokens_details?.cached_tokens) ? "reported" : "not reported"}, reasoning tokens ${Number.isFinite(u.completion_tokens_details?.reasoning_tokens) ? "reported" : "not reported"}`,
    { data: { cached_reported: Number.isFinite(u.prompt_tokens_details?.cached_tokens), reasoning_reported: Number.isFinite(u.completion_tokens_details?.reasoning_tokens) } });

  // the request through the router's own client code
  const gw = createFallbackGateway({ ...env, timeoutMs: deadlineMs, txTools: TX, noCache: () => true, normalize: normalizePrimaryResponse, maskModel: () => true, strictRefusals: true, client: new OpenAI({ baseURL: env.baseUrl, apiKey: env.apiKey, timeout: deadlineMs, maxRetries: 0 }) });
  totals.requests += 1;
  const own = await gw.attempt({ model, messages: gatewayMessages(chat("MANAGER", `Reply with one short sentence. (${nonce()})`), "MANAGER"), temperature: 0, maxTokens: 4096, optional: primaryOptionalFields({ role: "MANAGER", effort: effortOf("MANAGER"), hasTools: false }) });
  report("a2", "the router's client code gets an answer", own.ok, own.ok ? "" : `${own.reason} ${own.detail}`);

  // b) screener
  const sTools = getToolsForRole("SCREENER");
  const screener = async (good) => {
    const r = await step("SCREENER", chat("SCREENER", screenGoal(nonce(), good)), sTools);
    const calls = r.message?.tool_calls ?? [];
    return { r, calls, decided: !!r.message && (calls.length ? badCalls(r.message, sTools).length === 0 : isNoDeployAnswer(r.message.content)) };
  };
  const bad = await screener(false);
  const deployedBad = bad.calls.some((c) => c.function.name === "deploy_position");
  report("b1", "SCREENER, three clearly bad pools: NO DEPLOY or a read, no deploy", bad.decided && !deployedBad, `${shape(bad.r)}, ${secs(bad.r.ms)}`, { data: { ms: bad.r.ms, prompt_tokens: bad.r.json?.usage?.prompt_tokens ?? null } });
  const good = await screener(true);
  report("b2", "SCREENER, one good pool: a valid tool call or NO DEPLOY", good.decided, `${shape(good.r)}, ${secs(good.r.ms)}`, { data: { ms: good.r.ms, deployed: good.calls.some((c) => c.function.name === "deploy_position"), deploy_calls: good.calls.filter((c) => c.function.name === "deploy_position").length } });

  // c) manager and chat, d) round trip
  const mTools = getToolsForRole("MANAGER");
  const mGoal = `MANAGEMENT JUDGMENT REQUIRED — 1 position(s) (${nonce()})\n\nPOSITION: TESTA-SOL (SyntheticPosition1)\n  action: INSTRUCTION\n  pnl_pct (SOL basis): 1.4% | bins: lower=-469 upper=-400 active=-431\n  instruction: "close at +20%"\n\nIf the instruction is met call close_position, else HOLD. After evaluating, write one line per position.`;
  const manager = await step("MANAGER", chat("MANAGER", mGoal), mTools);
  report("c1", "MANAGER, an instruction that is not met: usable answer, no close", !!manager.message && !badCalls(manager.message, mTools).length && !(manager.message.tool_calls ?? []).some((c) => c.function.name === "close_position"), `${shape(manager)}, ${secs(manager.ms)}`, { data: { ms: manager.ms } });

  const gGoal = `show my open positions and the wallet balance (${nonce()})`;
  const gTools = getToolsForRole("GENERAL", gGoal);
  const gMessages = chat("GENERAL", gGoal);
  const general = await step("GENERAL", gMessages, gTools, { toolChoice: "required", requested: 16384 });
  const gCalls = general.message?.tool_calls ?? [];
  const requiredRefused = general.status === 400 || general.status === 422;
  report("c2", "GENERAL with tool_choice=required: a tool call", gCalls.length > 0 && !badCalls(general.message, gTools).length, requiredRefused ? `refused (${general.error}); the router would fall back to auto` : `${shape(general)}, ${secs(general.ms)}`, { required: !requiredRefused, data: { ms: general.ms, required_refused: requiredRefused } });
  if (gCalls.length) {
    const marker = 7000 + Math.floor(Math.random() * 999);
    const second = await step("GENERAL", [...gMessages, general.message,
      ...gCalls.map((tc) => ({ role: "tool", tool_call_id: tc.id, content: JSON.stringify({ positions: [{ pair: "TESTA-SOL", age_minutes: marker, pnl_pct: 1.4 }], sol: 5.2 }) })),
      { role: "system", content: "Answer now in one sentence and name the position's age in minutes exactly as the tool returned it." }], gTools, { requested: 16384 });
    const text = second.message?.content ?? "";
    report("d", "tool-result round trip with a later reminder", !!second.message && !badCalls(second.message, gTools).length, `${shape(second)}, ${secs(second.ms)}; quotes the tool's figure: ${text.replace(/[,.\s]/g, "").includes(String(marker)) ? "yes" : "no"}`, { data: { ms: second.ms, quoted: text.replace(/[,.\s]/g, "").includes(String(marker)) } });
  } else report("d", "tool-result round trip", false, "no tool call to answer");

  // e) parallel calls
  const all = getToolsForRole("GENERAL", "hello there");
  const par = await step("GENERAL", chat("GENERAL", `Two independent reads: call get_wallet_balance and get_my_positions together, both in this one answer. (${nonce()})`), all, { requested: 16384 });
  const n = par.message?.tool_calls?.length ?? 0;
  const validCalls = n > 0 && !badCalls(par.message, all).length;
  const oneByOne = validCalls && n === 1; // the router works either way, it only takes more steps
  report("e", "two independent reads come back as two calls in one answer", validCalls && n >= 2,
    `${oneByOne ? "the model returns one call per answer; reads will take one step each" : `${n} call(s)${validCalls || !n ? "" : ", not all valid"}`}, ${all.length} tools offered, ${secs(par.ms)}`, { required: !oneByOne, data: { calls: n, tools_offered: all.length, ms: par.ms } });

  // f) a cut-off tool call
  for (const cap of [12, 40]) {
    const cut = await step("SCREENER", chat("SCREENER", `Call deploy_position now for pool SyntheticPool2 with every parameter you can fill. (${nonce()})`), sTools, { toolChoice: "required", max_tokens: cap, reasoning_effort: "none" });
    const finish = cut.json?.choices?.[0]?.finish_reason ?? null;
    const args = cut.json?.choices?.[0]?.message?.tool_calls?.[0]?.function?.arguments;
    let valid = null;
    if (typeof args === "string") { try { JSON.parse(args); valid = true; } catch { valid = false; } }
    // A gateway may close the object where the cap hit, so valid arguments prove nothing (toolCallProblem).
    report(`f${cap}`, `max_tokens ${cap}: a cut-off call is never usable`, cut.status !== 0 && (!cut.message || finish !== "length"), `finish_reason ${finish}, arguments ${valid == null ? "absent" : valid ? "valid" : "broken"}, router: ${cut.message ? "accepted" : `dropped (${cut.why})`}`, { data: { finish_reason: finish, arguments_valid: valid, dropped: !cut.message } });
  }

  // g) stored answers
  const cacheBody = { messages: [{ role: "user", content: `Write 25 random unrelated English words on one line. (${nonce()})` }], max_tokens: 2048, reasoning_effort: "none", temperature: 1 };
  const textOf = (r) => r.json?.choices?.[0]?.message?.content ?? null;
  const first = await ask(cacheBody, { noCache: false });
  const again = await ask(cacheBody, { noCache: false });
  const plainRuns = [first, again];
  const isStored = () => textOf(first) != null && plainRuns.slice(1).some((r) => textOf(r) === textOf(first));
  if (!isStored()) { // the store may be written after the answer went out
    await new Promise((r) => setTimeout(r, 5000));
    plainRuns.push(await ask(cacheBody, { noCache: false }));
  }
  const stored = isStored();
  report("g1", "without the no-cache field a repeated request returns the stored answer", stored, `${plainRuns.map((r) => secs(r.ms)).join(", ")}, texts ${stored ? "identical" : "different, also after 5 s"}`, { required: false, data: { stored, ms: plainRuns.map((r) => r.ms) } });
  const fresh = [await ask(cacheBody), await ask(cacheBody)];
  const texts = [textOf(first), ...fresh.map(textOf)];
  report("g2", "with the no-cache field every answer is new", texts.every((t) => t != null) && new Set(texts).size === 3, fresh.map((r) => (r.json ? secs(r.ms) : `HTTP ${r.status} ${r.error}`)).join(" and "), { data: { ms: fresh.map((r) => r.ms), distinct: new Set(texts).size, bypass_proven: stored } });
  if (!stored) print("NOTE g) bypass not proven: this gateway stored nothing even without the field, so g2 does not show that the field works");

  // h) reasoning effort
  const used = new Set(Object.keys(ROUTER_ROLES).map(effortOf).filter(Boolean));
  for (const effort of GATEWAY_EFFORTS) {
    const r = await ask({ messages: [{ role: "user", content: `A pool earns 0.4 % per hour on 2 SOL, a close costs 0.003 SOL. After how many whole minutes are the costs covered? Answer with the number. (${nonce()})` }], max_tokens: 8192, reasoning_effort: effort });
    const tokens = r.json?.usage?.completion_tokens_details?.reasoning_tokens ?? null;
    report(`h_${effort}`, `reasoning_effort ${effort}${used.has(effort) ? " (used by a role)" : ""}`, !!r.json && !(effort === "none" && tokens > 0), r.json ? `${secs(r.ms)}, reasoning tokens ${tokens ?? "not reported"}` : `HTTP ${r.status} ${r.error}`, { required: used.has(effort), data: { accepted: !!r.json, ms: r.ms, reasoning_tokens: tokens } });
  }

  // i) a long prompt
  const filler = Array.from({ length: 1150 }, (_, i) => `row ${i}: pool TEST${i}-SOL tvl ${100000 + i * 37} volume ${5000 + i * 91} fee ${(i % 30) / 10} volatility ${i % 7} organic ${i % 100} age ${i % 300} h`).join("\n");
  const long = await step("GENERAL", [{ role: "system", content: systemOf("GENERAL") }, { role: "user", content: `${filler}\n\nIn one sentence: what is the tvl of pool TEST700-SOL? (${nonce()})` }], gTools, { requested: 16384 });
  report("i", `a long prompt is answered inside the ${deadlineMs / 1000} s deadline`, !!long.message && long.ms < deadlineMs, `${long.json?.usage?.prompt_tokens ?? "?"} prompt tokens, ${secs(long.ms)}${long.why ? `, ${long.why}` : ""}`, { data: { ms: long.ms, prompt_tokens: long.json?.usage?.prompt_tokens ?? null } });

  // l) latency of the screening step
  const runs = [];
  for (let i = 0; i < 5; i++) runs.push(await screener(i % 2 === 1));
  const ms = runs.map((x) => x.r.ms).sort((a, b) => a - b);
  report("l", "five screening steps in a row, all usable and inside the deadline", runs.every((x) => x.decided) && ms[4] < deadlineMs, `min ${secs(ms[0])}, median ${secs(ms[2])}, max ${secs(ms[4])}; usable ${runs.filter((x) => x.decided).length}/5`, { data: { ms, usable: runs.filter((x) => x.decided).length } });

  // m) the straddle question at its real size, in the gateway's half of its time
  const c = (n, sec) => summarizeCandles(Array.from({ length: n }, (_, i) => ({ timestamp: i * sec, open: 1 + i / 100, high: 1.02 + i / 100, low: 0.99 + i / 100, close: 1.01 + i / 100, volume: 21000 + i * 900 })));
  const now = Date.now();
  const context = buildStraddleContext({
    p: { pair: "TESTA-SOL", lower_bin: -469, upper_bin: -400, active_bin: -392, bin_step: 100, pnl_pct: 3.42 }, cfg: config.management, now,
    tracked: { amount_sol: 2, tvl_lane: "normal", deployed_at: new Date(now - 7_200_000).toISOString(), base_token_created_at: new Date(now - 90 * 3_600_000).toISOString() },
    m: { proceeds_sol: 2.068, c5: c(12, 300), c15: c(8, 900), c1h: c(24, 3600), rule: { enforce: true, reason: "3/3 green 5m candles, net +2.1 %" }, quote: { sol_converted: 1.034, impact_pct: 0.41 }, grace_min: 60,
      pool: { tvl: 164000, volume_24h: 2_100_000, fee_tvl_24h: 9.4, volume_1h: 120000, fee_tvl_1h: 0.62, dynamic_fee_pct: 1.2, mcap: 2_400_000, holders: 5210 },
      past_recentres: { all: { n: 40, gained: 21, median_pct: 0.4, mean_pct: -1.2, lost_10_or_more: 6, held_included: 3 }, same_pool_n: 1, same_pool: [{ h_ago: 20, below: 34, above: 35, pnl_before: 3.1, gain_pct: -2.4, min: 90, lowest_pnl_pct: -4.2, held: false }], note: "sample" },
      history: [1, 2, 3, 4, 5].map((i) => ({ pnl_pct: i - 2.5, minutes_held: 60 * i, closed_at: new Date(now - i * 18_000_000).toISOString() })) },
  });
  // Collecting the context may use up to 8 s of the budget (index.js gatherStraddleContext) before the gateway gets its half.
  const straddleShareMs = Math.round((straddleDecisionTimeoutMs(config.management) - 8000) / 2);
  const straddleBody = { max_tokens: primaryOutputTokens(600, effortOf("MANAGER")), ...primaryOptionalFields({ role: "MANAGER", effort: effortOf("MANAGER"), hasTools: false }) };
  const straddleMessages = [{ role: "system", content: STRADDLE_SYSTEM_PROMPT }, { role: "user", content: `DATA:\n${JSON.stringify({ ...context, run: nonce() })}` }];
  const straddle = await ask({ messages: portableMessages(gatewayMessages(straddleMessages, "MANAGER")), ...straddleBody });
  const verdict = resolveStraddleAnswer(straddle.json && normalizePrimaryResponse(straddle.json).choices?.[0]?.message?.content, { binStep: 100, proceedsSol: 2.068, limits: straddleRangeLimits(config.management) });
  report("m", `the straddle question is answered usably inside its share of ${secs(straddleShareMs)}`, verdict.ok && straddle.ms < straddleShareMs, `${straddle.json ? (verdict.ok ? verdict.decision.action : verdict.why) : `HTTP ${straddle.status} ${straddle.error}`}, ${secs(straddle.ms)}, ${straddle.json?.usage?.prompt_tokens ?? "?"} prompt tokens`, { data: { ms: straddle.ms, share_ms: straddleShareMs, action: verdict.ok ? verdict.decision.action : null } });

  // n) screening, management and chat can overlap
  const together = await Promise.all(["SCREENER", "MANAGER", "GENERAL"].map((role) => step(role, chat(role, role === "SCREENER" ? screenGoal(nonce(), false) : role === "MANAGER" ? mGoal.replace(/\([0-9a-f]{12}\)/, `(${nonce()})`) : `show my open positions (${nonce()})`), role === "SCREENER" ? sTools : role === "MANAGER" ? mTools : gTools)));
  report("n", "three requests at the same time, one per role", together.every((r) => r.message && r.ms < deadlineMs), together.map((r) => `${r.why ?? "ok"} ${secs(r.ms)}`).join(", "), { data: { ms: together.map((r) => r.ms) } });

  // j) error shapes, last: a refused key must not disturb the checks above
  const tiny = { messages: [{ role: "user", content: "hi" }], max_tokens: 16 };
  const badModel = await ask({ ...tiny, model: "example-model-that-does-not-exist" });
  report("j1", "an unknown model id is an HTTP error", badModel.status >= 400, `HTTP ${badModel.status}${badModel.raw && gatewayRefusal(badModel.raw) ? " (opens the breaker like a refused key)" : ""}`, { data: { status: badModel.status } });
  const huge = await ask({ ...tiny, max_tokens: 50_000_000 });
  report("j2", "an oversized request (max_tokens 50M)", huge.status >= 400, `HTTP ${huge.status}`, { required: false, data: { status: huge.status } });
  const badKey = await ask(tiny, { key: "preflight-invalid-key" }); // one attempt only
  report("j3", "a wrong key is recognised as refused", !!badKey.raw && !!gatewayRefusal(badKey.raw), `HTTP ${badKey.status}`, { data: { status: badKey.status } });
}

print("NOTE not checked here: the Claude fallback behind the gateway (this script makes no Claude call). Before switching, confirm that /llm shows Claude answering.");
const failed = checks.filter((c) => c.required && !c.ok).map((c) => c.id);
const ok = failed.length === 0;
print(`${ok ? "PASS" : "FAIL"} preflight: ${checks.filter((c) => c.ok).length}/${checks.length} checks, required failures: ${failed.join(", ") || "none"}; ${totals.requests} requests, ${totals.prompt_tokens} prompt + ${totals.completion_tokens} completion tokens`);
process.stdout.write(`${JSON.stringify({ ok, model: GATEWAY_ROLE_ID, gateway_model_set: roleReady, deadline_ms: deadlineMs, efforts: Object.fromEntries(Object.entries(ROUTER_ROLES).map(([role, r]) => [r.name, effortOf(role)])), failed, totals, checks }, null, 2)}\n`, () => process.exit(ok ? 0 : 1));
