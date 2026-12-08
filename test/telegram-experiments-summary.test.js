// Compact daily Experiments message (plan 18, 2026-12-08).
import { test } from "node:test";
import assert from "node:assert/strict";
import { formatExperimentsTelegram, compactMissing, promotionNoticeHtml, revertNoticeHtml } from "../scripts/experiments/telegram-summary.js";
import { sanitizeTelegramHTML } from "../telegram.js";

const exp = (id, verdict, extra = {}) => ({ id, title: `${id} title`, verdict, mode: "shadow", sample: { n_tagged: null }, ...extra });
const REPORT = {
  generated_at: "2026-12-08T01:53:13.847Z",
  input_records: 1623,
  experiments: [
    exp("reentry-gate", "drop", { sample: { n_tagged: 23 } }),
    exp("max-hold", "insufficient", { sample: { n_tagged: 22 }, threshold: { need: "30 tagged or 42 days", missing: "8 more tagged closes or until 2026-12-19 (11 d)" } }),
    exp("tvl-relative-exit", "insufficient", { sample: { n_tagged: 19 }, threshold: { need: "21 days AND 10 disagreements, or 90 days", missing: "0 more disagreements and 2026-12-18, or until 2027-02-25" } }),
    exp("grace-shadow", "report_only"),
    exp("post-stop-cooldown", "already_enforced", { mode: "enforce" }),
    exp("x<y>", "met"),
  ],
  action_list: [
    { id: "reentry-gate", action: "none", verdict: "drop", decided: { decision: "dropped", at: "2026-11-23" } },
    { id: "max-hold", action: "wait", verdict: "insufficient" },
    { id: "tvl-relative-exit", action: "wait", verdict: "insufficient" },
    { id: "grace-shadow", action: "none", verdict: "report_only" },
    { id: "post-stop-cooldown", action: "none", verdict: "already_enforced" },
    { id: "x<y>", action: "escalate", verdict: "met" },
  ],
  revert_checks: [{ id: "old-rule", verdict: "revert", reason: "early_exit 5 > good_exit 3 over 8 scored closes" }, { id: "gate-x", verdict: "not_gradable_from_records", reason: "needs <counterfactual>" }],
  ungraded: [],
};

test("one line per open experiment, decisions first, footer counts; WIB time; escaped", () => {
  const out = formatExperimentsTelegram(REPORT, { waiting: ["decide <trailing-threshold> on 9 Dec"], done: ["config backup & promote"] });
  assert.equal(out, [
    "🧪 <b>Experiments</b> · 8 Dec 08:53 WIB · 1,623 closes",
    "",
    "<b>Needs a decision</b>",
    "❓ <b>x&lt;y&gt;</b> — met, but not without its largest record → your call",
    "↩️ <b>old-rule</b> — revert to shadow (early_exit 5 &gt; good_exit 3 over 8 scored closes)",
    "⚠️ <b>gate-x</b> — revert check not gradable from records (needs &lt;counterfactual&gt;)",
    "",
    "<b>Open (2)</b>",
    "⏳ max-hold — 22/30 · needs 8 more closes or until 19 Dec (11 d)",
    "⏳ tvl-relative-exit — 19 so far · count reached; waits for 18 Dec, or until 25 Feb 2027",
    "",
    "<b>Done this run</b>",
    "• config backup &amp; promote",
    "",
    "<b>Waiting on you</b>",
    "• decide &lt;trailing-threshold&gt; on 9 Dec",
    "<i>1 finished · 1 report-only · 1 enforced — details on the dashboard.</i>",
  ].join("\n"));
  assert.equal(sanitizeTelegramHTML(out), out);
});

test("a quiet day says so", () => {
  const quiet = { ...REPORT, experiments: REPORT.experiments.slice(0, 2), action_list: REPORT.action_list.slice(0, 2), revert_checks: [] };
  const out = formatExperimentsTelegram(quiet);
  assert.match(out, /\nNo promotion, revert or config change\.\n<i>1 finished — details on the dashboard\.<\/i>$/);
  assert.doesNotMatch(out, /Needs a decision|Waiting on you/);
});

test("compactMissing", () => {
  assert.equal(compactMissing("8 more tagged closes or until 2026-12-19 (11 d)", 2026), "8 more closes or until 19 Dec (11 d)");
  assert.equal(compactMissing("needs 3 more tagged", 2026), "needs 3 more");
});

test("promotion / revert notices are short and escaped", () => {
  const p = promotionNoticeHtml({ id: "max-hold", title: "Max hold (close at the cap, 360 min)", reason: "22/30 closes, Σ Δ ◎+0.28", revertBy: "8 scored closes by the rule" });
  assert.equal(p, "🧪🚀 <b>Experiment promoted: max-hold</b>\nMax hold (close at the cap, 360 min)\nNow enforced (was shadow). 22/30 closes, Σ Δ ◎+0.28\nRevert check: 8 scored closes by the rule.\n<i>Write \"revert max-hold\" on the board to undo.</i>");
  assert.equal(revertNoticeHtml({ id: "a<b", reason: "early > good" }), "🧪↩️ <b>Experiment reverted: a&lt;b</b>\nBack to shadow (logs only). early &gt; good");
  for (const t of [p]) assert.equal(sanitizeTelegramHTML(t), t);
});
