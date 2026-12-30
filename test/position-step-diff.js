// Shared by the differentials that use test/position-step-driver.js: trees, segments, comparison.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

export const WT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DRIVER = path.join(WT, "test/position-step-driver.js");
const dirs = [];
const tmp = (name) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), name)); dirs.push(d); return d; };
export const cleanup = () => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); };
export function hasCommit(commit) {
  try { execFileSync("git", ["-C", WT, "cat-file", "-e", `${commit}^{commit}`], { stdio: "ignore" }); return true; } catch { return false; }
}
export function treeAt(commit) {
  const dir = tmp("pstree-");
  execFileSync("tar", ["-x", "-C", dir], { input: execFileSync("git", ["-C", WT, "archive", "--format=tar", commit], { maxBuffer: 1 << 28 }) });
  fs.symlinkSync(fs.realpathSync(path.join(WT, "node_modules")), path.join(dir, "node_modules"));
  return dir;
}
const node = (args, env) => new Promise((resolve, reject) => {
  const c = spawn(process.execPath, args, { env, stdio: ["ignore", "ignore", "pipe"] });
  let err = "";
  c.stderr.on("data", (d) => { err = (err + d).slice(-4000); });
  c.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`driver exit ${code}: ${err}`))));
});
/** Runs `books` through `root` in segments (a new process each: a restart) → [{ out, records }, …]. */
export async function runTree(root, books, { steps = 144, segments = 2, agent = null, userConfig = null, management = {} } = {}) {
  const dir = tmp("psdrv-");
  if (userConfig) { fs.mkdirSync(path.join(dir, "data"), { recursive: true }); fs.writeFileSync(path.join(dir, "data", "user-config.json"), JSON.stringify(userConfig)); }
  const res = [];
  for (let i = 0; i < segments; i++) {
    const cfg = path.join(dir, `cfg${i}.json`), out = path.join(dir, `out${i}.json`);
    fs.writeFileSync(cfg, JSON.stringify({ root, out, world: path.join(dir, "world.json"), books, from: Math.round((steps * i) / segments), to: Math.round((steps * (i + 1)) / segments), agent, management }));
    await node([DRIVER, cfg], { ...process.env, MERIDIAN_DATA_DIR: path.join(dir, "data"), NODE_TEST_CONTEXT: "" });
    res.push(JSON.parse(fs.readFileSync(out, "utf8")));
  }
  return res;
}
/** startCronJobs of `root` for `minutes` simulated minutes (test/cron-jobs-driver.js) → its events. Memory lines vary by themselves. */
export async function runCron(root, seed, userConfig, minutes = 20) {
  const dir = tmp("cron-");
  fs.mkdirSync(path.join(dir, "data"));
  fs.writeFileSync(path.join(dir, "data", "user-config.json"), JSON.stringify({ pnlPollIntervalSec: 5, managementIntervalMin: 2, solMode: false, stopLossPct: -15, opportunityEnabled: false, dustSweepEnabled: false, stopConfirmShadowMode: "off", trailStartShadowMode: "off", ...userConfig }));
  const out = path.join(dir, "out.json");
  fs.writeFileSync(path.join(dir, "cfg.json"), JSON.stringify({ root, out, seed, minutes }));
  await node([path.join(WT, "test/cron-jobs-driver.js"), path.join(dir, "cfg.json")], { ...process.env, MERIDIAN_DATA_DIR: path.join(dir, "data"), NODE_TEST_CONTEXT: "" });
  return JSON.parse(fs.readFileSync(out, "utf8")).filter((e) => !(e[1] === "log" && e[2] === "memory"));
}
/** Without the agent's own log lines and those of candle reads, which it makes too (what is left must equal a run without the agent). */
export const withoutAgentLog = (runs) => runs.map((r) => ({ ...r, out: r.out.filter((o) => !(o[0] === "log" && /^(position_agent|candle_error)/.test(o[1]))) }));
/** First difference between two runs as text, or null. */
export function firstDifference(a, b) {
  for (let s = 0; s < Math.max(a.length, b.length); s++) {
    for (const part of ["out", "records"]) {
      const x = a[s]?.[part] ?? [], y = b[s]?.[part] ?? [];
      let where = null;
      for (let i = 0; i < Math.max(x.length, y.length); i++) {
        if (x[i]?.[0] === "step") where = x[i];
        if (JSON.stringify(x[i]) !== JSON.stringify(y[i])) return `segment ${s} ${part}[${i}] (${JSON.stringify(where)}):\n${JSON.stringify(x[i])?.slice(0, 1500)}\n${JSON.stringify(y[i])?.slice(0, 1500)}`;
      }
    }
  }
  return null;
}
/** What a run exercised, for the "this compares something" assertions. */
export function coverage(runs) {
  const c = { ticks: 0, exits: {}, closes: 0, failed: 0, held: 0, handsOff: 0, adopted: 0, straddled: 0, records: 0 };
  for (const r of runs) {
    c.records += r.records.length;
    for (const o of r.out) {
      if (o[0] === "row") { c.ticks++; if (o[1].hold_mode) c.held++; if (o[1].hands_off_until) c.handsOff++; if (o[1].adopted) c.adopted++; if (o[1].straddle_count) c.straddled++; }
      if (o[0] === "tool" && o[1] === "close_position") c.closes++;
    }
    for (const rec of r.records) c.exits[rec.close_reason?.split(":")[0].slice(0, 24)] = (c.exits[rec.close_reason?.split(":")[0].slice(0, 24)] || 0) + 1;
  }
  return c;
}
export const batches = (count, per) => Array.from({ length: Math.ceil(count / per) }, (_, i) => Array.from({ length: Math.min(per, count - i * per) }, (_, j) => i * per + j + 1));
