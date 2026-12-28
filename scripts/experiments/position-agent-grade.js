/**
 * Grade of the position agent (docs/experiments/position-agent.md, registered 2026-12-28 before any
 * data). Pure; the weekly table (position-agent-table.js) prints it. Report only: the operator decides.
 */
import { postClosePath } from "../replay/post_close_path.js";

export const REVIEW_AT_DEFERRALS = 20;
export const REVIEW_AFTER_DAYS = 14;
export const MIN_CASES = 5;
export const PRICE_BAND_PCT = 5;
export const OFFSETS_MIN = Object.freeze([30, 60, 180]);
export const TRIPWIRES = Object.freeze({ stopWorse: 5, softN: 15, closesN: 20, badShare: 0.2 });

const num = (v) => (v == null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));
const round = (v, d) => (v == null ? null : Number(v.toFixed(d)) + 0);
const sum = (a) => a.reduce((x, y) => x + y, 0);
const msOf = (v) => (typeof v === "number" ? v : Date.parse(v ?? ""));

/** Every ended deferral of the records, scored against the rule's PnL at the grant. */
export function deferralRows(records) {
  const out = [];
  for (const r of Array.isArray(records) ? records : []) {
    const list = Array.isArray(r?.agent?.deferrals) ? r.agent.deferrals.filter((d) => d && typeof d === "object") : [];
    list.forEach((d, i) => {
      const rule = num(d.grant_pnl_pct), capital = num(r.amount_sol);
      // `recovered` = the position lived on: scored where it ended, or where the next one starts.
      const end = d.ended_by === "recovered" ? num(list[i + 1]?.grant_pnl_pct) ?? num(r.pnl_pct) : num(d.end_pnl_pct) ?? num(r.pnl_pct);
      const pp = rule != null && end != null ? end - rule : null;
      out.push({ position: r.position ?? null, pair: r.pool_name ?? null, class: d.class ?? null, family: d.family ?? null, at: d.started_at ?? d.granted_at ?? null, rule_pnl_pct: rule, end_pnl_pct: end, ended_by: d.ended_by ?? null, delta_pp: round(pp, 2), delta_sol: pp != null && capital > 0 ? round((pp / 100) * capital, 6) : null });
    });
  }
  return out;
}

function deferralPart(rows, { needsHalf = false } = {}) {
  const graded = rows.filter((r) => r.delta_sol != null);
  const total = sum(graded.map((r) => r.delta_sol));
  const best = graded.length ? Math.max(...graded.map((r) => r.delta_sol)) : 0;
  const worse = graded.filter((r) => r.delta_pp < 0).length;
  const checks = { sum_positive: total > 0, positive_without_best: total - best > 0, ...(needsHalf ? { at_most_half_worse: worse * 2 <= graded.length } : {}) };
  return {
    n: rows.length, graded: graded.length, sum_sol: round(total, 6), sum_without_best_sol: round(total - best, 6), worse, worse_share: graded.length ? round(worse / graded.length, 3) : null,
    at_floor: rows.filter((r) => r.ended_by === "floor").length, recovered: rows.filter((r) => r.ended_by === "recovered").length, checks,
    verdict: graded.length < MIN_CASES ? "too_few" : Object.values(checks).every(Boolean) ? "keep" : "propose_off",
  };
}

/** Pool price change after one agent close, in % at each offset (tick path first, else the record's probes). */
export function closeRow(r, ticks) {
  const pool = r.pool ?? r.pool_address ?? null, closedAt = r.recorded_at ?? r.closed_at;
  const at = {};
  const path = pool && Array.isArray(ticks) && ticks.length ? postClosePath({ position_address: r.position, pool_address: pool, closed_at: closedAt }, ticks, { exitBin: num(r.exit_bin), offsetsMin: OFFSETS_MIN }) : null;
  for (const m of OFFSETS_MIN) {
    const ratio = path?.at_offsets[String(m)]?.price_ratio;
    at[m] = ratio != null ? round((ratio - 1) * 100, 2) : num(r.post_close?.[`m${m}`]?.pct);
  }
  const p = at[60];
  return { position: r.position ?? null, pair: r.pool_name ?? null, closed_at: closedAt ?? null, pnl_pct: num(r.pnl_pct), capital_sol: num(r.amount_sol), price_after_pct: at, verdict: p == null ? null : p >= PRICE_BAND_PCT ? "early" : p <= -PRICE_BAND_PCT ? "good" : "flat" };
}

function journalPart(rows, sinceMs) {
  const asked = (Array.isArray(rows) ? rows : []).filter((r) => r?.outcome && r.outcome !== "not_asked" && msOf(r.asked_at) >= sinceMs);
  const lane = (name) => {
    const x = asked.filter((r) => r.lane === name);
    const n = (o) => x.filter((r) => r.outcome === o).length;
    const ms = x.filter((r) => r.outcome === "answered" && num(r.latency_ms) != null).map((r) => Number(r.latency_ms)).sort((a, b) => a - b);
    const pct = (p) => (ms.length ? ms[Math.ceil(p * ms.length) - 1] : null);
    const by = {};
    for (const r of x) if (r.outcome === "answered") by[r.action] = (by[r.action] || 0) + 1;
    return { questions: x.length, answered: n("answered"), unusable: n("unusable"), late: n("late"), failed: n("failed"), dropped: n("dropped"), bad_share: x.length ? round((n("unusable") + n("late")) / x.length, 3) : null, p50_ms: pct(0.5), p95_ms: pct(0.95), by_action: by };
  };
  const bad = asked.filter((r) => r.outcome === "unusable" || r.outcome === "late").length;
  return { questions: asked.length, bad_share: asked.length ? round(bad / asked.length, 3) : null, urgent: lane("urgent"), standard: lane("standard") };
}

export function gradePositionAgent({ records = [], journal = [], ticks = [], now = Date.now(), days = 7 } = {}) {
  const mine = records.filter((r) => r?.agent && typeof r.agent === "object");
  const rows = deferralRows(mine);
  const soft = deferralPart(rows.filter((r) => r.class === "soft")), stop = deferralPart(rows.filter((r) => r.class === "stop"), { needsHalf: true });
  const closes = records.filter((r) => r?.exit_family === "agent").map((r) => closeRow(r, ticks));
  const count = (v) => closes.filter((c) => c.verdict === v).length;
  const early = count("early"), good = count("good"), judged = closes.filter((c) => c.verdict).length;
  const starts = [...journal.filter((r) => r?.mode === "on").map((r) => msOf(r.asked_at)), ...rows.map((r) => msOf(r.at)), ...closes.map((c) => msOf(c.closed_at))].filter(Number.isFinite);
  const first = starts.length ? starts.reduce((a, b) => Math.min(a, b)) : null;
  const daysLive = first == null ? null : (now - first) / 86_400_000;
  const answers = journalPart(journal, now - days * 86_400_000);
  const windows = mine.reduce((o, r) => ({ count: o.count + (num(r.agent.windows?.count) ?? 0), timeouts: o.timeouts + (num(r.agent.windows?.timeouts) ?? 0), wait_ms: o.wait_ms + (num(r.agent.windows?.total_wait_ms) ?? 0) }), { count: 0, timeouts: 0, wait_ms: 0 });
  const tripwires = [
    stop.worse >= TRIPWIRES.stopWorse ? `1: ${stop.worse} stop-class deferrals ended worse than the rule — check that the gate has switched stop deferral off` : null,
    soft.graded >= TRIPWIRES.softN && soft.sum_sol < 0 ? `2: ${soft.graded} soft deferrals, Σ ◎${soft.sum_sol} — propose switching soft deferral off` : null,
    judged >= TRIPWIRES.closesN && early > good ? `3: ${early} early against ${good} good agent closes — propose closes only at a rule breach` : null,
    answers.bad_share > TRIPWIRES.badShare ? `4: ${Math.round(answers.bad_share * 100)} % of the questions unusable or late in ${days} days` : null,
  ].filter(Boolean);
  return {
    positions: mine.length, first_at: first == null ? null : new Date(first).toISOString(), days_live: round(daysLive, 1),
    review_due: rows.length >= REVIEW_AT_DEFERRALS || (daysLive != null && daysLive >= REVIEW_AFTER_DAYS),
    deferrals: { n: rows.length, soft, stop, rows },
    closes: { n: closes.length, judged, early, good, flat: count("flat"), verdict: judged < MIN_CASES ? "too_few" : good >= early ? "keep" : "propose_off", rows: closes },
    windows, answers, tripwires,
    note: "report at 20 deferrals or 14 days; the operator decides, never automatic",
  };
}

const show = (v, unit = "") => (v == null ? "—" : `${v}${unit}`);

export function formatTable(g, days = 7) {
  const part = (name, p) => `| ${name} | ${p.graded}/${p.n} | ${show(p.sum_sol)} | ${show(p.sum_without_best_sol)} | ${p.worse} (${show(p.worse_share == null ? null : Math.round(p.worse_share * 100), " %")}) | ${p.at_floor} | ${p.recovered} | ${p.verdict} |`;
  const lane = (name, l) => `| ${name} | ${l.questions} | ${l.answered} | ${l.unusable} | ${l.late} | ${l.failed} | ${show(l.p50_ms)} | ${show(l.p95_ms)} | ${Object.entries(l.by_action).map(([k, v]) => `${k} ${v}`).join(", ") || "—"} |`;
  const c = g.closes;
  return [
    `# Position agent — ${g.positions} closed position(s) with agent activity, first decision ${show(g.first_at)}, ${show(g.days_live)} days, review ${g.review_due ? "DUE" : "not due"}`, "",
    "## Deferrals (end − rule)", "| class | graded | Σ ◎ | without best | worse | at floor | recovered | verdict |", "|---|---|---|---|---|---|---|---|", part("soft", g.deferrals.soft), part("stop", g.deferrals.stop), "",
    "## Agent closes (pool price +60 min)", `${c.n} closes, ${c.judged} judged: ${c.good} good, ${c.early} early, ${c.flat} flat → ${c.verdict}`,
    ...c.rows.map((r) => `- ${show(r.pair)} ${show(r.closed_at)}: closed at ${show(r.pnl_pct, " %")}; price ${OFFSETS_MIN.map((m) => `+${m}m ${show(r.price_after_pct[m], " %")}`).join(", ")}`), "",
    `## Questions, last ${days} days`, "| lane | asked | answered | unusable | late | failed | p50 ms | p95 ms | actions |", "|---|---|---|---|---|---|---|---|---|", lane("urgent", g.answers.urgent), lane("standard", g.answers.standard), "",
    `Windows: ${g.windows.count}, without an answer in time ${g.windows.timeouts}.`,
    g.tripwires.length ? `TRIPWIRES:\n${g.tripwires.map((t) => `- ${t}`).join("\n")}` : "Tripwires: none.",
  ].join("\n");
}
