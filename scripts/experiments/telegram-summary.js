#!/usr/bin/env node
/**
 * Compact Telegram HTML for the daily experiment-loop message (2026-12-08, plan 18; operator:
 * "hard-to-read Experiments message"). Reads the grader JSON (`grade.js --json`, the
 * `.experiments/status/<date>.json` file) and prints the message on stdout:
 *
 *   🧪 Experiments · 8 Dec 08:53 WIB · 1,623 closes
 *   Needs a decision            ← promote / escalate / build_enforce / drop, revert checks
 *   Open (6)                    ← one line each: closes so far, what is still missing, by when
 *   Done this run               ← --done lines (actions the session took)
 *   Waiting on you              ← --waiting lines
 *   footer: finished / report-only / enforced counts
 *
 *   node scripts/experiments/telegram-summary.js --status .experiments/status/2026-12-08.json \
 *     [--done "text"]... [--waiting "text"]... [--note "text"]... \
 *     | node scripts/experiments/notify.js --html
 *
 * Free text from --done / --waiting / --note is escaped. Pure formatter exported for tests;
 * also: promotionNoticeHtml / revertNoticeHtml for the one-off auto-promotion / revert notices.
 * Exit 2 on an unreadable status file.
 */
import fs from "fs";
import { fileURLToPath } from "url";
import { fmtWib, wibDayKey } from "../../wib-time.js";

const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "2026-12-19" → "19 Dec" (same year as `nowIso`) or "19 Dec 2027". */
function shortDate(iso, nowYear) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!m) return iso;
  const d = `${Number(m[3])} ${MONTHS[Number(m[2]) - 1]}`;
  return Number(m[1]) === nowYear ? d : `${d} ${m[1]}`;
}

/** Grader "missing" text → short: "8 more tagged closes or until 2026-12-19 (11 d)" → "8 more closes or until 19 Dec (11 d)". */
export function compactMissing(text, nowYear) {
  return String(text ?? "")
    .replace(/\btagged closes\b/g, "closes")
    .replace(/\btagged\b\s*/g, "")
    .replace(/\b(\d{4}-\d{2}-\d{2})\b/g, (iso) => shortDate(iso, nowYear))
    .replace(/^0 more \S+ and (.+)$/, "count reached; waits for $1")
    .replace(/\s+/g, " ")
    .trim();
}

function progressText(e, nowYear) {
  const n = e.sample?.n_tagged;
  const need = e.threshold?.need ?? "";
  const m = /^(\d+)\s+(tagged|closes|fires|would-fires|episodes|disagreements)\b/.exec(need);
  const head = Number.isFinite(n) && m ? `${n}/${m[1]}` : (Number.isFinite(n) ? `${n} so far` : null);
  const short = e.threshold?.missing ? compactMissing(e.threshold.missing, nowYear) : null;
  const missing = short ? (short.startsWith("count reached") ? short : `needs ${short}`) : null;
  return [head, missing].filter(Boolean).join(" · ") || "waiting";
}

const ACTION_LINE = {
  promote: (e) => `🚀 <b>${esc(e.id)}</b> — met, robust re-run passes → promote to enforce (pre-approved)`,
  escalate: (e) => `❓ <b>${esc(e.id)}</b> — met, but not without its largest record → your call`,
  build_enforce: (e) => `🛠 <b>${esc(e.id)}</b> — met, no enforce path built yet → build it?`,
  drop: (e) => `🗑 <b>${esc(e.id)}</b> — fails its rule → drop`,
};

/**
 * @param {object} report  grader JSON (gradeAll)
 * @param {{done?: string[], waiting?: string[], notes?: string[]}} [opts]
 * @returns {string} Telegram HTML
 */
export function formatExperimentsTelegram(report, { done = [], waiting = [], notes = [] } = {}) {
  const at = report?.generated_at ?? null;
  const nowYear = Number((wibDayKey(at ?? Date.now()) ?? "").slice(0, 4)) || new Date().getUTCFullYear();
  const exps = Array.isArray(report?.experiments) ? report.experiments : [];
  const actions = new Map((report?.action_list ?? []).map((a) => [a.id, a]));
  const L = [];
  const closes = Number(report?.input_records);
  L.push(`🧪 <b>Experiments</b>${at ? ` · ${fmtWib(at, "datetime")}` : ""}${Number.isFinite(closes) ? ` · ${closes.toLocaleString("en-US")} closes` : ""}`);

  const decide = [];
  for (const e of exps) {
    const a = actions.get(e.id)?.action;
    if (ACTION_LINE[a]) decide.push(ACTION_LINE[a](e));
  }
  for (const r of report?.revert_checks ?? []) {
    if (r.verdict === "revert") decide.push(`↩️ <b>${esc(r.id)}</b> — revert to shadow (${esc(r.reason)})`);
    else if (r.verdict === "keep") decide.push(`✅ <b>${esc(r.id)}</b> — keeps enforce (${esc(r.reason)})`);
    else decide.push(`⚠️ <b>${esc(r.id)}</b> — revert check ${esc(String(r.verdict ?? "?").replace(/_/g, " "))}${r.reason ? ` (${esc(r.reason)})` : ""}`);
  }
  if (decide.length) L.push("", "<b>Needs a decision</b>", ...decide);

  const open = exps.filter((e) => actions.get(e.id)?.action === "wait");
  if (open.length) {
    L.push("", `<b>Open (${open.length})</b>`);
    for (const e of open) L.push(`⏳ ${esc(e.id)} — ${esc(progressText(e, nowYear))}`);
  }
  if (done.length) L.push("", "<b>Done this run</b>", ...done.map((d) => `• ${esc(d)}`));
  if (waiting.length) L.push("", "<b>Waiting on you</b>", ...waiting.map((w) => `• ${esc(w)}`));
  if (notes.length) L.push("", ...notes.map((n) => esc(n)));

  const count = (pred) => exps.filter(pred).length;
  const finished = count((e) => actions.get(e.id)?.decided);
  const reportOnly = count((e) => e.verdict === "report_only");
  const enforced = count((e) => e.verdict === "already_enforced");
  const foot = [finished && `${finished} finished`, reportOnly && `${reportOnly} report-only`, enforced && `${enforced} enforced`].filter(Boolean);
  if (!decide.length && !done.length) L.push("", "No promotion, revert or config change.");
  if (foot.length) L.push(`<i>${foot.join(" · ")} — details on the dashboard.</i>`);
  return L.join("\n");
}

/** One-off notice when the loop promotes a rule (shadow → enforce). */
export function promotionNoticeHtml({ id, title = null, reason = null, revertBy = null }) {
  return `🧪🚀 <b>Experiment promoted: ${esc(id)}</b>${title ? `\n${esc(title)}` : ""}\n` +
    `Now enforced (was shadow).${reason ? ` ${esc(reason)}` : ""}` +
    `${revertBy ? `\nRevert check: ${esc(revertBy)}.` : ""}\n<i>Write "revert ${esc(id)}" on the board to undo.</i>`;
}

/** One-off notice when the loop puts a promoted rule back to shadow. */
export function revertNoticeHtml({ id, reason = null }) {
  return `🧪↩️ <b>Experiment reverted: ${esc(id)}</b>\nBack to shadow (logs only).${reason ? ` ${esc(reason)}` : ""}`;
}

// ── CLI ───────────────────────────────────────────────────────────────────────────────────────
if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  const args = process.argv.slice(2);
  let status = null;
  const done = [], waiting = [], notes = [];
  for (let i = 0; i < args.length; i++) {
    const k = args[i];
    const v = () => {
      const x = args[++i];
      if (x == null) { console.error(`telegram-summary.js: ${k} needs a value`); process.exit(2); }
      return x;
    };
    if (k === "--status") status = v();
    else if (k === "--done") done.push(v());
    else if (k === "--waiting") waiting.push(v());
    else if (k === "--note") notes.push(v());
    else { console.error(`telegram-summary.js: unknown argument ${k}`); process.exit(2); }
  }
  if (!status) { console.error("telegram-summary.js: --status <grader json> is required"); process.exit(2); }
  let report;
  try { report = JSON.parse(fs.readFileSync(status, "utf8")); } catch (e) {
    console.error(`telegram-summary.js: cannot read ${status}: ${e.message}`);
    process.exit(2);
  }
  console.log(formatExperimentsTelegram(report, { done, waiting, notes }));
}
