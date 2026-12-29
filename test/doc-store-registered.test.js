import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { makeDocStore } from "../db/doc-store.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Files reached from `entry` through static imports only. */
function staticGraph(entry) {
  const seen = new Set();
  const todo = [entry];
  while (todo.length) {
    const file = todo.pop();
    if (seen.has(file) || !fs.existsSync(file)) continue;
    seen.add(file);
    const src = fs.readFileSync(file, "utf8");
    for (const m of src.matchAll(/^\s*(?:import|export)\b[^;()]*?["'](\.[^"']+)["']/gm)) todo.push(path.resolve(path.dirname(file), m[1]));
  }
  return seen;
}

test("every doc store the bot uses is registered before initAllDocStores()", () => {
  const files = execFileSync("git", ["ls-files", "*.js", "tools/*.js", "db/*.js"], { cwd: ROOT, encoding: "utf8" }).split("\n")
    .filter((f) => f && !/^(test|scripts|docs)\//.test(f) && f !== "db/doc-store.js");
  const stores = files.filter((f) => /makeDocStore\(\s*"/.test(fs.readFileSync(path.join(ROOT, f), "utf8")));
  assert.ok(stores.length >= 12, `found ${stores.length}`);
  const graph = staticGraph(path.join(ROOT, "index.js"));
  assert.deepEqual(stores.filter((f) => !graph.has(path.join(ROOT, f))), []);
});

test("under pg a store that was never read refuses to be written", () => {
  const before = process.env.PERSIST_BACKEND;
  process.env.PERSIST_BACKEND = "pg";
  try {
    const store = makeDocStore("never-read", path.join(ROOT, "never-read.json"), () => ({}));
    assert.throws(() => store.get(), /not initialised/);
    assert.throws(() => store.set({ a: 1 }), /write refused/);
    assert.throws(() => store.stage({ a: 1 }), /change refused/);
    assert.equal(store.stats().writes, 0);
  } finally {
    if (before === undefined) delete process.env.PERSIST_BACKEND; else process.env.PERSIST_BACKEND = before;
  }
});
