// dlmmProMode off and manage = the commit before the bot opened Pro positions itself (release B), in search,
// admission, texts, deploy checks, deploy calls and requests; deploy differs (so this compares something).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import * as D from "./position-step-diff.js";

const BASE_COMMIT = "32abb2d0";
const dirs = [];
after(() => { D.cleanup(); for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });
const drive = (root, seed, config) => new Promise((resolve, reject) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pro-dep-")); dirs.push(dir);
  const out = path.join(dir, "out.json");
  fs.writeFileSync(path.join(dir, "cfg.json"), JSON.stringify({ root: fs.realpathSync(root), out, seed, config }));
  execFile(process.execPath, [path.join(D.WT, "test/dlmm-pro-deploy-off-driver.js"), path.join(dir, "cfg.json")], { env: { ...process.env, NODE_TEST_CONTEXT: "" }, maxBuffer: 1 << 28 }, (e, _o, err) => (e ? reject(new Error(String(err).slice(-3000))) : resolve(JSON.parse(fs.readFileSync(out, "utf8")))));
});

test("off and manage equal release B", async (t) => {
  if (!D.hasCommit(BASE_COMMIT)) { t.skip(`commit ${BASE_COMMIT} is not in this checkout`); return; }
  const base = D.treeAt(BASE_COMMIT);
  const seen = { candidates: 0, blocks: 0, ok: 0, errors: 0 };
  for (const [seed, mode] of [[1, undefined], [2, "Deploy"], [3, "manage"], [4, "manage"]]) {
    const [x, y] = await Promise.all([drive(base, seed, { dlmmProMode: mode }), drive(D.WT, seed, { dlmmProMode: mode })]);
    assert.equal(y.length, x.length);
    for (let i = 0; i < x.length; i++) for (const f of new Set([...Object.keys(x[i]), ...Object.keys(y[i])])) assert.equal(JSON.stringify(y[i][f]), JSON.stringify(x[i][f]), `seed ${seed}, mode ${mode}, round ${i}, ${f}`);
    for (const o of x) { seen.candidates += o.r?.candidates?.length ?? 0; seen.blocks += o.blocks?.length ?? 0; seen.ok += (o.checks ?? []).filter(([, c]) => c.status === "ok").length; seen.errors += o.error || o.r?.search_error ? 1 : 0; }
  }
  assert.ok(seen.candidates > 40 && seen.blocks > 40 && seen.ok > 5, JSON.stringify(seen));
  const on = await drive(D.WT, 3, { dlmmProMode: "deploy" });
  assert.ok(on.some((o) => o.r?.candidates?.some((c) => c.venue === "dlmm_pro")));
  assert.match(JSON.stringify(on.at(-2).tools), /DLMM Pro/);
});
