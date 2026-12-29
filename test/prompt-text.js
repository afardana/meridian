// For whole-tree comparisons of agentLoop (test/llm-fallback-driver.js output): the prompt's wording and the
// tools' descriptions changed on 2026-12-29 (harness facts, test/harness-facts.test.js pins them); what these
// comparisons are about — order, routes, waits, tool calls, results — must still be equal.
const embedded = /^\[SYSTEM INSTRUCTIONS\]\n[\s\S]*?\n\n\[USER REQUEST\]\n/;
export function withoutPromptText(out) {
  const o = structuredClone(out);
  for (const { body } of o.requests || []) {
    for (const m of body.messages || []) {
      if (typeof m.content !== "string") continue;
      if (m.role === "system" && /^You are an autonomous DLMM/.test(m.content)) m.content = "SYSTEM PROMPT";
      m.content = m.content.replace(embedded, "[SYSTEM PROMPT] ");
    }
    if (body.tools) body.tools = body.tools.map((t) => t.function.name);
  }
  for (const c of o.cliInputs || []) c.stdin = c.stdin.replace(/AVAILABLE TOOLS:\n[\s\S]*?\n\nUSER:\n/, "PROMPT\n\nUSER:\n");
  o.logs = o.logs?.map((l) => l.replace(/prompt_chars=\d+/g, "prompt_chars=N"));
  return o;
}
