process.env.OPENAI_API_KEY = "mock-key";
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";

import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Stand-in `claude` binary answering with a full usage envelope (no real CLI / LLM is run).
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fake-claude-usage-"));
const fake = path.join(dir, "claude");
fs.writeFileSync(fake, `#!/usr/bin/env node
console.log(JSON.stringify({ type: "result", is_error: false, result: '{"action":"respond","content":"ok"}',
  total_cost_usd: 0.0421, duration_ms: 9480, duration_api_ms: 9120, num_turns: 1,
  usage: { input_tokens: 3234, cache_read_input_tokens: 38000, cache_creation_input_tokens: 0, output_tokens: 512 } }));
`);
fs.chmodSync(fake, 0o755);
process.env.CLAUDE_CLI_PATH = fake;
process.env.CLAUDE_PATH = fake;

const { extractCliUsage, runClaudeCli, runClaudeCliDetailed } = await import("../llm-cli.js");
const S = await import("../llm-status.js");
S.setLlmStatusNotifier(() => {});
beforeEach(() => { S.resetLlmUsage(); });

const NULLS = { input_tokens: null, cache_read_tokens: null, cache_creation_tokens: null, output_tokens: null, cost_usd: null, duration_ms: null, duration_api_ms: null, num_turns: null };

test("extractCliUsage: full envelope", () => {
  const u = extractCliUsage({
    type: "result", result: "x", total_cost_usd: 0.0421, duration_ms: 9480, duration_api_ms: 9120, num_turns: 2,
    usage: { input_tokens: 41234, cache_read_input_tokens: 38000, cache_creation_input_tokens: 10, output_tokens: 512 },
  });
  assert.deepEqual(u, { input_tokens: 41234, cache_read_tokens: 38000, cache_creation_tokens: 10, output_tokens: 512, cost_usd: 0.0421, duration_ms: 9480, duration_api_ms: 9120, num_turns: 2 });
});

test("extractCliUsage: partial envelope keeps what is there", () => {
  const u = extractCliUsage({ usage: { output_tokens: 7 }, total_cost_usd: 0 });
  assert.deepEqual(u, { ...NULLS, output_tokens: 7, cost_usd: 0 });
});

test("extractCliUsage: garbage never throws and yields nulls", () => {
  for (const g of [null, undefined, "str", 42, [], { usage: null }, { usage: "x" }, { usage: { input_tokens: NaN, output_tokens: -3, cache_read_input_tokens: "", cache_creation_input_tokens: {} }, total_cost_usd: Infinity, duration_ms: "abc", num_turns: true }]) {
    assert.deepEqual(extractCliUsage(g), NULLS);
  }
  assert.equal(extractCliUsage({ usage: { input_tokens: "12" } }).input_tokens, 12, "numeric strings are accepted");
});

test("extractor stub check: the full-envelope expectation would fail on {}", () => {
  // Documents the mutation check: a stub returning {} cannot satisfy the deepEqual above.
  assert.notDeepEqual({}, extractCliUsage({ usage: { input_tokens: 1 } }));
});

test("llm-cli: runClaudeCli still resolves the plain text; the detailed form adds usage", async () => {
  const text = await runClaudeCli("claude-cli/opus", "hi");
  assert.equal(text, '{"action":"respond","content":"ok"}');
  const r = await runClaudeCliDetailed("claude-cli/opus", "hi");
  assert.equal(r.text, text);
  assert.equal(r.usage.cache_read_tokens, 38000);
  assert.equal(r.usage.input_tokens, 3234);
  assert.equal(r.usage.cost_usd, 0.0421);
});

test("normalizeOpenAiUsage: cached tokens are subtracted so input means uncached", () => {
  const u = S.normalizeOpenAiUsage({ prompt_tokens: 1000, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 400 } });
  assert.deepEqual(u, { ...NULLS, input_tokens: 600, cache_read_tokens: 400, output_tokens: 50 });
  assert.equal(S.normalizeOpenAiUsage({ prompt_tokens: 100, completion_tokens: 5 }).input_tokens, 100);
  assert.equal(S.normalizeOpenAiUsage({ prompt_tokens: 10, prompt_tokens_details: { cached_tokens: 99 } }).input_tokens, 0);
  for (const g of [null, undefined, "x", 3, {}, { prompt_tokens: "abc" }]) assert.deepEqual(S.normalizeOpenAiUsage(g), NULLS);
});

test("log line format: nulls print as -, no text content", () => {
  const line = S.formatLlmUsageLine({
    role: "SCREENER", step: 0, provider: "claude-cli", model: "claude-cli/claude-opus-5-5",
    usage: { input_tokens: 41234, cache_read_tokens: 38000, cache_creation_tokens: 0, output_tokens: 512, cost_usd: 0.0421, duration_api_ms: 9120 },
    wallMs: 9480, promptChars: 45210,
  });
  assert.equal(line, "[LLM_USAGE] role=SCREENER step=0 provider=claude-cli model=claude-cli/claude-opus-5-5 input=41234 cache_read=38000 cache_write=0 output=512 cost_usd=0.0421 api_ms=9120 wall_ms=9480 prompt_chars=45210");
  const bare = S.formatLlmUsageLine({ role: "MANAGER", step: 2, provider: "openai-compatible", model: "m", usage: null, wallMs: null, promptChars: null });
  assert.equal(bare, "[LLM_USAGE] role=MANAGER step=2 provider=openai-compatible model=m input=- cache_read=- cache_write=- output=- cost_usd=- api_ms=- wall_ms=- prompt_chars=-");
});

test("aggregate: 24 h window with an injected clock, cache share, zero denominator", () => {
  const T = 1_800_000_000_000;
  const u = (i, cr, o, c) => ({ input_tokens: i, cache_read_tokens: cr, cache_creation_tokens: 0, output_tokens: o, cost_usd: c });
  S.recordLlmUsage({ role: "SCREENER", step: 0, provider: "claude-cli", model: "m", usage: u(100, 900, 10, 0.1), now: T - 25 * 3600_000 });
  S.recordLlmUsage({ role: "SCREENER", step: 0, provider: "claude-cli", model: "m", usage: u(100, 300, 20, 0.2), now: T - 3600_000 });
  S.recordLlmUsage({ role: "MANAGER", step: 0, provider: "openai-compatible", model: "m", usage: u(0, 0, 0, null), now: T });
  const s = S.getLlmUsageSummary({ now: T });
  assert.equal(s.since_start.SCREENER.steps, 2);
  assert.equal(s.last_24h.SCREENER.steps, 1);
  assert.equal(s.last_24h.SCREENER.input, 100);
  assert.equal(s.last_24h.SCREENER.cache_read, 300);
  assert.equal(s.last_24h.SCREENER.cache_share, 0.75);
  assert.ok(Math.abs(s.last_24h.SCREENER.cost - 0.2) < 1e-9);
  assert.equal(s.last_24h.MANAGER.cache_share, null, "zero denominator");
  assert.equal(s.last_24h.MANAGER.cost_steps, 0);
});

test("aggregate: ring is bounded at 2000 records, running totals are not", () => {
  const T = 1_800_000_000_000;
  for (let i = 0; i < 2100; i++) S.recordLlmUsage({ role: "GENERAL", provider: "p", model: "m", usage: { input_tokens: 1 }, now: T });
  const s = S.getLlmUsageSummary({ now: T });
  assert.equal(s.last_24h.GENERAL.steps, 2000);
  assert.equal(s.since_start.GENERAL.steps, 2100);
});

test("/llm text: nothing new without records, short lines with them", () => {
  const before = S.formatLlmStatusReport({});
  assert.doesNotMatch(before, /Usage 24h/);
  S.recordLlmUsage({ role: "SCREENER", step: 0, provider: "claude-cli", model: "m", usage: { input_tokens: 40_000, cache_read_tokens: 440_000, cache_creation_tokens: 0, output_tokens: 6000, cost_usd: 0.52 } });
  const after = S.formatLlmStatusReport({});
  assert.match(after, /Usage 24h: SCREENER 1 steps · in 480k \(cache 92 %\) · out 6\.0k · \$0\.52/);
});

test("agent.js wiring: usage is logged from every path, nothing else changed in the call shape", () => {
  const agent = fs.readFileSync(new URL("../agent.js", import.meta.url), "utf8");
  assert.match(agent, /recordLlmUsage\(\{ role: agentType, step, provider: "claude-cli"/);
  assert.match(agent, /recordLlmUsage\(\{ role: agentType, step, provider: fallbackGateway && usedModel !== activeModel \? "fallback-last" : "openai-compatible"/);
  assert.match(agent, /recordLlmUsage\(\{ role: agentType, step, provider: "fallback-primary"/);
});

test("recordLlmUsage never throws: throwing logger, throwing getters and thunks", () => {
  const calls = [];
  S.__setLlmUsageLoggerForTests((...a) => { calls.push(a); throw new Error("disk full"); });
  try {
    assert.doesNotThrow(() => S.recordLlmUsage({ role: "SCREENER", step: 0, provider: "p", model: "m", usage: { input_tokens: 5 } }));
    assert.ok(calls.length >= 1, "the logger was invoked (and threw)");
    // a usage object whose property access throws
    const bad = { get input_tokens() { throw new Error("boom"); } };
    assert.doesNotThrow(() => S.recordLlmUsage({ role: "SCREENER", provider: "p", model: "m", usage: bad }));
    // thunks that throw
    assert.doesNotThrow(() => S.recordLlmUsage({ role: "SCREENER", provider: "p", model: "m", usage: () => { throw new Error("x"); }, promptChars: () => { throw new Error("y"); } }));
    // a messages object whose property access throws, computed by the caller's thunk
    const msgs = new Proxy([], { get() { throw new Error("proxy"); } });
    assert.doesNotThrow(() => S.recordLlmUsage({ role: "GENERAL", provider: "p", model: "m", promptChars: () => msgs.length }));
  } finally {
    S.__setLlmUsageLoggerForTests(null);
  }
});

test("recordLlmUsage evaluates thunks inside the guard and still records good ones", () => {
  S.__setLlmUsageLoggerForTests(() => {});
  try {
    S.recordLlmUsage({ role: "MANAGER", provider: "p", model: "m", usage: () => ({ input_tokens: 3, output_tokens: 4 }), promptChars: () => 10 });
    assert.equal(S.getLlmUsageSummary().since_start.MANAGER.input, 3);
  } finally { S.__setLlmUsageLoggerForTests(null); }
});
