import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  extractVerdictReason, noteScreenVerdict, skipReportWithVerdict, resetScreenVerdict, VERDICT_MAX_AGE_MS,
} from "../screen-verdict-memo.js";

const BASE = "Screening skipped — same candidate set already declined 6m ago.";
const T0 = Date.UTC(2026, 11, 8, 21, 36); // 04:36 WIB on the 9th

test("no verdict leaves the base text unchanged", () => {
  resetScreenVerdict();
  assert.equal(skipReportWithVerdict({ base: BASE, now: T0 }), BASE);
});

test("declined-set report carries cooldown and the verdict", () => {
  resetScreenVerdict();
  noteScreenVerdict({ at: T0, text: "**NO DEPLOY**: The only candidate, ETCHY-SOL, is skipped.", candidates: [{ pool: { name: "ETCHY-SOL" } }] });
  const out = skipReportWithVerdict({ base: BASE, now: T0 + 6 * 60000, cooldownMinLeft: 25 });
  assert.match(out, /^Screening skipped — same candidate set already declined 6m ago \(re-ask in 25m\)\./);
  assert.match(out, /Last model verdict · 04:36 WIB \(6m ago\) · ETCHY: NO DEPLOY: The only candidate/);
});

test("verdict cache base is kept verbatim", () => {
  resetScreenVerdict();
  noteScreenVerdict({ at: T0, text: "NO DEPLOY — weak.", candidates: ["A-SOL"] });
  const base = "Screening skipped — all 1 candidate(s) recently declined with unchanged metrics (verdict cache).";
  assert.ok(skipReportWithVerdict({ base, now: T0 + 60000 }).startsWith(`${base}\n\n`));
});

test("deploy verdict wording", () => {
  resetScreenVerdict();
  noteScreenVerdict({ at: T0, text: "Deployed FOO.", deployed: true, candidates: ["FOO-SOL"] });
  assert.match(skipReportWithVerdict({ base: BASE, now: T0 + 60000 }), /· FOO: DEPLOYED — Deployed FOO\./);
});

test("age limit", () => {
  resetScreenVerdict();
  noteScreenVerdict({ at: T0, text: "NO DEPLOY — x" });
  assert.equal(skipReportWithVerdict({ base: BASE, now: T0 + VERDICT_MAX_AGE_MS + 1 }), BASE);
  assert.notEqual(skipReportWithVerdict({ base: BASE, now: T0 + VERDICT_MAX_AGE_MS - 1 }), BASE);
});

test("extraction: think tags, markdown, whitespace, truncation, names cap", () => {
  const long = `<think>secret</think>## NO DEPLOY\n\n${"Word ".repeat(200)}`;
  const r = extractVerdictReason(long);
  assert.ok(!r.includes("secret") && !r.includes("#") && !r.includes("\n"));
  assert.ok(r.length <= 281 && r.endsWith("…"));
  assert.equal(extractVerdictReason("Short one."), "Short one.");
  const sentence = extractVerdictReason(`First sentence here. ${"filler ".repeat(60)}`);
  assert.equal(sentence.startsWith("First sentence here."), true);
  resetScreenVerdict();
  noteScreenVerdict({ at: T0, text: "x y", candidates: Array.from({ length: 9 }, (_, i) => `T${i}-SOL`) });
  assert.match(skipReportWithVerdict({ base: BASE, now: T0 }), /T0, T1, T2, T3, T4, T5: x y/);
});

test("empty text or bad time is not recorded", () => {
  resetScreenVerdict();
  assert.equal(noteScreenVerdict({ at: T0, text: "  " }), false);
  assert.equal(noteScreenVerdict({ at: NaN, text: "x" }), false);
  assert.equal(skipReportWithVerdict({ base: BASE, now: T0 }), BASE);
});

test("index.js wiring: noteScreenVerdict only on the model-answer path; skip report uses the memo", () => {
  const src = readFileSync(new URL("../index.js", import.meta.url), "utf8");
  assert.equal(src.match(/noteScreenVerdict\(/g).length, 1);
  const i = src.indexOf("noteScreenVerdict({");
  assert.ok(src.indexOf("const { content, noToolFallback } = await agentLoop") < i);
  assert.match(src.slice(i - 400, i), /funnelAppend \? /);
  const f = src.slice(src.indexOf("function reportScreeningSkip"), src.indexOf("function stageCandidateSignals"));
  assert.equal(f.match(/skipReportWithVerdict\(/g).length, 2);
});
