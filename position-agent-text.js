/** Position agent: operator texts (Telegram HTML; `esc` escapes) and the command shapes. No I/O, no state. */
import { familyLabel, signed } from "./position-agent-gate.js";
import { fmtWib } from "./wib-time.js";
import { llmTookText } from "./llm-timing.js";

const ENDS = {
  expired: "time is up, the rule still applies: closing", recovered: "the rule no longer applies: position kept", floor: "loss limit reached: closing",
  no_reading: "no usable reading for too long: closing", unjudged: "time is up without a usable reading: a stop closes, another rule decides on its next reading",
  harder_rule: "a stop rule took over", capital_change: "the capital changed: the rules decide again", range_change: "the range changed: the rules decide again",
  operator: "changed by you: the rules decide again", mode_off: "agent switched off: the rules decide again",
};

/** One Telegram line per event of the gate / runner, or null (nothing to send). */
export function agentEventHtml(e, pairHtml, esc) {
  const took = llmTookText(e.took) && ` · 🤖 ${llmTookText(e.took)}`; // the wait for the model behind this event
  if (e.type === "granted") {
    const d = e.deferral;
    return `⏳ <b>Deferred ${esc(familyLabel(d.family))}</b> ${pairHtml} at ${signed(d.grant_pnl_pct)}%, until ${fmtWib(d.until, "time")} or ${signed(d.floor_pnl_pct)}% — ${esc(d.reason || "no reason given")}${took}`;
  }
  if (e.type === "ended") {
    if (!ENDS[e.end]) return null;
    return `⏱ <b>Deferral ended</b> ${pairHtml}: ${ENDS[e.end]}${e.pnl != null ? ` (${signed(e.pnl)}%, was ${signed(e.deferral.grant_pnl_pct)}% when deferred)` : ""}`;
  }
  if (e.type === "close") return `🧠 <b>Position agent closes</b> ${pairHtml} at ${signed(e.p.pnl_pct)}%${e.held ? " (HOLD)" : ""} — ${esc(e.reason || "no reason given")}${took}`;
  if (e.type === "tripwire") return `⚠️ <b>Position agent: stop deferrals switched themselves off</b>\n${e.book.worse} of ${e.book.scored} deferred stops closed worse than the rule would have. Stops act at once again; /agent reset allows them once more.`;
  if (e.type === "stuck") return `🚨 <b>Stop close still not done</b> — ${pairHtml}: ${esc(familyLabel(e.family))} has been due for ${e.minutes} min and the close has not completed (last error: ${esc(e.error ?? "none reported")}). The bot keeps trying; screening goes on. Close it yourself if this lasts.`;
  if (e.type === "limit") return `⚠️ <b>Position agent</b> wanted to close ${pairHtml}: ${esc(e.why)} reached, nothing done${took}`;
  return null;
}

/** "/agent …" → { cmd: "status" | "reset" | "mode", mode? } | { error } ; null = not this command. */
export function parseAgentCommand(text) {
  const m = /^\/agent(?:@\w+)?(?:\s+(.*))?$/is.exec(String(text ?? "").trim());
  if (!m) return null;
  const arg = (m[1] || "status").trim().toLowerCase();
  if (arg === "status") return { cmd: "status" };
  if (arg === "reset") return { cmd: "reset" };
  if (["on", "off", "shadow"].includes(arg)) return { cmd: "mode", mode: arg };
  return { error: "Use /agent on, /agent off, /agent shadow, /agent status or /agent reset" };
}

const row = (k, v) => `• ${k}: <code>${v}</code>`;
/** `s` = the status object of GET / POST /command/agent. */
export function agentStatusHtml(s, esc) {
  const lines = [`🧠 <b>Position agent: ${esc(s.mode)}</b>${s.core ? "" : " (not running: no agent core installed)"}`];
  if (s.core) lines.push(row("answers urgent questions", s.urgent_available ? "yes" : "no, the rules act alone"));
  lines.push(row("closes in 24 h", `${s.closes_24h} of ${s.limits.closes_per_day}`));
  lines.push(row("stop deferrals", s.tripped_at ? `off since ${esc(fmtWib(s.tripped_at, "datetime"))} (tripwire, /agent reset)` : `up to ${s.limits.stop.maxMin} min / ${s.limits.stop.maxLossPp} pp, ${s.limits.stop.maxCount}× per position`));
  lines.push(row("other deferrals", `up to ${s.limits.soft.maxMin} min / ${s.limits.soft.maxLossPp} pp, ${s.limits.soft.maxCount}× per rule`));
  lines.push(row("positions on HOLD", s.on_hold ? "included (hands-off excluded)" : "left alone"));
  for (const d of s.deferrals) lines.push(`⏳ ${esc(d.pair)}: ${esc(familyLabel(d.family))} until ${esc(fmtWib(d.until, "time"))} or ${signed(d.floor_pnl_pct)}%`);
  for (const [k, v] of Object.entries(s.core_status || {}).slice(0, 12)) if (["string", "number", "boolean"].includes(typeof v)) lines.push(row(esc(k.replace(/_/g, " ")), esc(String(v))));
  return lines.join("\n");
}

/** "/why <n>": the last decisions about a position (rows of contract §9). */
export function agentWhyHtml(pairHtml, tracked, rows, esc) {
  const out = [`🧠 <b>Position agent on</b> ${pairHtml}`];
  const last = tracked?.agent_last;
  if (!rows?.length && !last) return `${out[0]}\nNo decision yet.`;
  if (rows?.length) {
    for (const r of rows.slice(0, 3)) {
      const what = `${esc(String(r.action ?? "no usable answer").replace(/_/g, " "))}${r.family ? ` (${esc(familyLabel(r.family))})` : ""}`;
      out.push(`${esc(fmtWib(r.at, "datetime") || "?")} · <b>${what}</b>${r.pnl_shown_pct != null ? ` at ${signed(r.pnl_shown_pct)}%` : ""}${r.executed ? "" : r.refused_why ? ` · not carried out: ${esc(r.refused_why)}` : ""}${r.latency_ms != null ? ` · ${llmTookText({ ms: Number(r.latency_ms), calls: 1 })}` : ""}\n${esc(r.reason || "")}`);
    }
  } else out.push(`${esc(fmtWib(last.at, "datetime") || "?")} · <b>${esc(String(last.action).replace(/_/g, " "))}</b>\n${esc(last.reason || "")}`);
  return out.join("\n\n");
}

/** Briefing line from the day's perf records, or null without any agent activity. */
export function agentBriefingLine(records, summary = null) {
  const list = (records || []).filter((r) => r?.agent);
  const pct = (r) => (Number(r.amount_sol) > 0 && Number.isFinite(Number(r.pnl_sol)) ? (Number(r.pnl_sol) / Number(r.amount_sol)) * 100 : null);
  const closes = list.filter((r) => r.agent.closed_by_agent);
  const defs = list.flatMap((r) => (r.agent.deferrals || []).map((d) => ({ d, pnl: pct(r) }))).filter((x) => x.pnl != null && x.d.grant_pnl_pct != null);
  const parts = [];
  if (summary?.decisions) parts.push(`${summary.decisions} looks`);
  if (closes.length) parts.push(`${closes.length} closed (◎${closes.reduce((s, r) => s + (Number(r.pnl_sol_net ?? r.pnl_sol) || 0), 0).toFixed(3)})`);
  if (defs.length) { const diff = defs.reduce((s, x) => s + x.pnl - Number(x.d.grant_pnl_pct), 0) / defs.length; parts.push(`${defs.length} deferral${defs.length > 1 ? "s" : ""}, on average ${signed(diff)} pp against closing at once`); }
  return parts.length ? `🧠 Position agent: ${parts.join(" · ")}` : null;
}
