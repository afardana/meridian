// An extreme_divergence reading has Meteora's record fetched again after 20 s, not after the
// cache's 300 s (divergence-refetch.js). The sequences of test/divergence-refetch-driver.js run
// through the real valuation read of this tree and of the commit before the change.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createDivergenceRefetch, DIVERGENCE_FORGET_MS, DIVERGENCE_REFETCH_MAX_TRIES } from "../divergence-refetch.js";

const BASE_COMMIT = "668ff336";
const WT = fileURLToPath(new URL("..", import.meta.url));
const DRIVER = fileURLToPath(new URL("./divergence-refetch-driver.js", import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "divrefetch-"));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const run = (root, name) => {
  const out = path.join(tmp, `${name}.json`);
  execFileSync(process.execPath, [DRIVER, root, out], { env: { ...process.env, MERIDIAN_DATA_DIR: path.join(tmp, `${name}-data`) }, stdio: ["ignore", "ignore", "pipe"] });
  return JSON.parse(fs.readFileSync(out, "utf8"));
};
const now = run(WT, "new");
let base = null;
const baseRun = (t) => {
  if (base) return base;
  const git = { stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1 << 28 };
  try { execFileSync("git", ["--version"], git); } catch { t.skip("no git"); return null; }
  const dir = path.join(tmp, "base");
  fs.mkdirSync(dir);
  execFileSync("tar", ["-x", "-C", dir], { input: execFileSync("git", ["-C", WT, "archive", "--format=tar", BASE_COMMIT], git) });
  fs.symlinkSync(fs.realpathSync(path.join(WT, "node_modules")), path.join(dir, "node_modules"));
  return (base = run(dir, "base"));
};
const untrusted = (s, i = 0) => s.ticks.filter((t) => t.rows[i].pnl_management_ready !== true).map((t) => t.t);
const ends = (s) => s.lines.filter((l) => l.includes("asked again"));
const every20 = (from, to) => Array.from({ length: (to - from) / 20 + 1 }, (_, i) => from + 20 * i);

test("one bad answer: the rules are off for 20 s instead of 300 s, for one more request", (t) => {
  const s = now.production;
  assert.deepEqual(untrusted(s), [300, 305, 310, 315]);
  assert.ok(s.ticks.find((x) => x.t === 300).rows[0].pnl_quality === "extreme_divergence");
  assert.deepEqual(s.calls, [0, 300, 320, 620]);
  assert.deepEqual(ends(s), ["[PNL_WARN] Max-SOL: Meteora's own figure was wrong for 20 s (1395 pp off), asked again — readings trusted again"]);
  const b = baseRun(t); if (!b) return;
  const before = untrusted(b.production);
  assert.deepEqual([before[0], before.at(-1), before.length], [300, 595, 60]);
  assert.deepEqual(b.production.calls, [0, 300, 600]);
});

test("a lasting divergence: a request every 20 s for 10 minutes, then the normal lifetime; never trusted meanwhile", () => {
  const s = now.lasting;
  assert.deepEqual(s.calls, [...every20(0, 600), 900, 1200, 1500]);
  assert.equal(untrusted(s).length, s.ticks.length);
  assert.deepEqual(ends(s), []);
});

test("a top-up Meteora books after 90 s is trusted at the next request, and the line does not call its figure wrong", () => {
  const s = now.topUpIndexed;
  assert.equal(untrusted(s).at(-1), 95);
  assert.equal(ends(s).length, 1);
  assert.match(ends(s)[0], /100 pp apart for 100 s, asked again \(its deposits, withdrawals or fees have changed since\)/);
});

test("a failed refetch keeps the record and waits 60 s", () => {
  const s = now.failing;
  assert.deepEqual(s.calls, [0, 300, 320, 380, 440]);
  assert.equal(untrusted(s).at(-1), 435);
  for (const x of s.ticks.filter((k) => k.t >= 320 && k.t < 440)) {
    assert.equal(x.rows[0].pnl_pct_reported, 1395.11);
    assert.equal(x.rows[0].meteora_basis_stale_sec, null);
  }
});

test("two positions in one pool share the record and the request", () => {
  assert.deepEqual(now.twoOneBad.calls, now.production.calls);
  assert.deepEqual([untrusted(now.twoOneBad, 0).length, untrusted(now.twoOneBad, 1).length], [4, 0]);
  assert.deepEqual(now.twoLasting.calls, [...every20(0, 600), 900, 1200]);
});

test("a bad answer with wrong deposits is caught the same way; one that is wrong but agrees with itself is not", (t) => {
  assert.deepEqual(untrusted(now.badDeposits), [300, 305, 310, 315]);
  assert.match(ends(now.badDeposits)[0], /91 pp apart for 20 s/);
  assert.deepEqual(untrusted(now.badConsistent), []);
  const b = baseRun(t); if (!b) return;
  assert.deepEqual(now.badConsistent, { ...b.badConsistent, runs: 0 });
});

test("no extreme divergence: the same requests, rows and log lines as before", (t) => {
  const b = baseRun(t); if (!b) return;
  assert.deepEqual(now.calm, { ...b.calm, runs: 0 });
  assert.ok(now.calm.ticks.length > 700 && now.calm.calls.length > 10);
});

test("a figure that flaps gets no new allowance each time; runs are forgotten; odd input does not throw", () => {
  const d = createDivergenceRefetch();
  let tries = 0;
  let at = 0; // fetch time of the record held
  let bad = true;
  for (let now = 0; now < 7200_000; now += 5000) {
    if (d.due("A", at, now)) { d.noteTry("A"); tries += 1; at = now; bad = !bad; }
    if (now % 60_000 === 0) { at = now; bad = true; }
    d.note("A", { divergent: bad, diffPp: 90, reportedPct: bad ? 90 : 0, fetchedAt: at, now });
  }
  assert.equal(tries, DIVERGENCE_REFETCH_MAX_TRIES);
  d.note("B", { divergent: false, now: 7200_000 + DIVERGENCE_FORGET_MS });
  assert.equal(d.size(), 0);
  assert.equal(d.due(undefined, undefined), false);
  assert.equal(d.due("A", NaN, 1), false);
  d.noteTry("x"); d.noteFetchFailed("x", 1, 1);
});
