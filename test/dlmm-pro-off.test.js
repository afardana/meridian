// dlmmProMode off (absent or unknown) = the commit before DLMM Pro positions; manage without a Pro
// position = the same DLMM rows, requests, exits, texts and prompts, plus the listing of the wallet's NFTs.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import * as D from "./position-step-diff.js";

const BASE_COMMIT = "41bfcdf"; // the last commit whose live code does not know a Pro position
const dirs = [];
after(() => { D.cleanup(); for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });
const MODES = [{}, { dlmmProMode: "Manage", dlmmProHoldOpenedBefore: "2026-12-01T00:00:00Z" }, { dlmmProMode: "manage", dlmmProHoldOpenedBefore: "2026-12-01T00:00:00Z" }];

// "boot" is a random id of the process (trailing re-read shadow).
const text = (v) => JSON.stringify(v, (k, x) => (k === "boot" ? undefined : x));
const drive = (root, seed, config) => new Promise((resolve, reject) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pro-off-")); dirs.push(dir);
  const out = path.join(dir, "out.json");
  fs.writeFileSync(path.join(dir, "cfg.json"), JSON.stringify({ root: fs.realpathSync(root), out, seed, config }));
  execFile(process.execPath, [path.join(D.WT, "test/dlmm-pro-off-driver.js"), path.join(dir, "cfg.json")], { env: { ...process.env, NODE_TEST_CONTEXT: "" }, maxBuffer: 1 << 28 }, (e, _o, err) => (e ? reject(new Error(String(err).slice(-3000))) : resolve(JSON.parse(fs.readFileSync(out, "utf8")))));
});

test("reads, rows, requests, adoption, exits, report, tool texts and prompts", async (t) => {
  if (!D.hasCommit(BASE_COMMIT)) { t.skip(`commit ${BASE_COMMIT} is not in this checkout`); return; }
  const base = D.treeAt(BASE_COMMIT);
  const seen = { rows: 0, adopted: 0, discovery: 0, fallback: 0, sent: 0, listings: 0 };
  for (let seed = 1; seed <= 3; seed++) {
    const [x, ...mine] = await Promise.all([drive(base, seed, {}), ...MODES.map((m) => drive(D.WT, seed, m))]);
    for (const [k, y] of mine.entries()) {
      for (const o of y) {
        const listed = (o.calls ?? []).filter((c) => c === "getTokenAccountsByOwner").length;
        if (k < 2) assert.equal(listed, 0); else if (listed) { seen.listings += listed; o.calls = o.calls.filter((c) => c !== "getTokenAccountsByOwner"); }
      }
      assert.equal(y.length, x.length);
      for (let i = 0; i < x.length; i++) for (const f of Object.keys(x[i])) assert.equal(text(y[i][f]), text(x[i][f]), `seed ${seed}, mode ${JSON.stringify(MODES[k])}, event ${i}, ${f}`);
    }
    for (const o of x) { seen.rows += o.result?.positions?.length ?? 0; seen.discovery += o.discovery ? 1 : 0; seen.sent += o.sent?.length ?? 0; seen.fallback += o.result?.source === "meteora" ? 1 : 0; seen.adopted = Math.max(seen.adopted, (o.rows ?? []).filter((r) => r.adopted).length); }
  }
  assert.ok(seen.rows > 300 && seen.adopted >= 2 && seen.discovery > 30 && seen.listings >= 30, JSON.stringify(seen));
});

test("the real poller and cycle steps over random books, and the real startCronJobs", async (t) => {
  if (!D.hasCommit(BASE_COMMIT)) { t.skip(`commit ${BASE_COMMIT} is not in this checkout`); return; }
  const base = D.treeAt(BASE_COMMIT);
  for (const [i, b] of D.batches(18, 6).entries()) {
    const [x, y] = await Promise.all([D.runTree(base, b), D.runTree(D.WT, b, { userConfig: MODES[i] })]);
    assert.equal(D.firstDifference(x, y), null, `${JSON.stringify(MODES[i])}, books ${b.join(",")}`);
    assert.ok(D.coverage(x).records > 3);
  }
  for (const [i, mode] of MODES.entries()) {
    const [x, y] = await Promise.all([D.runCron(base, i + 1, {}), D.runCron(D.WT, i + 1, mode)]);
    for (let k = 0; k < Math.max(x.length, y.length); k++) assert.equal(JSON.stringify(y[k]), JSON.stringify(x[k]), `${JSON.stringify(mode)}, event ${k}`);
  }
});

test("off: the SDK is not loaded; the keys are in no prompt, no tool text and not settable", async () => {
  const { config } = await import("../config.js");
  const { buildSystemPrompt } = await import("../prompt.js");
  const { proManaged } = await import("../venues/dlmm-pro/venue.js");
  assert.equal(config.management.dlmmProMode, "off");
  for (const [v, on] of [["manage", true], ["deploy", true], ["off", false], ["MANAGE", false], [true, false], [undefined, false]]) assert.equal(proManaged({ dlmmProMode: v }), on, `${v}`);
  for (const role of ["SCREENER", "MANAGER", "GENERAL"]) assert.doesNotMatch(await buildSystemPrompt(role, {}, { positions: [] }, null, null, null), /dlmmPro/);
  for (const f of ["tools/definitions.js", "tools/executor.js", "settings-help.js"]) assert.doesNotMatch(fs.readFileSync(path.join(D.WT, f), "utf8"), /dlmmPro(Mode|Hold)/, f);
  const index = fs.readFileSync(path.join(D.WT, "index.js"), "utf8");
  assert.doesNotMatch(index, /dlmmProMode: |management\.dlmmProMode = /, "no hot reload");
});
