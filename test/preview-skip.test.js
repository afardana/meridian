// How often the model is asked when the deploy check would refuse a shown pool: the cycle's three "do not ask
// again" checks and its bookkeeping, driven with the real functions in index.js's order (pinned below).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
const { screeningSkipDecision, declinedSetDecision, verdictCacheDecision, pruneVerdictCache, previewSkipDecision, rememberRefusals, refusalKey, REFUSAL_MEMORY_MAX } = await import("../screening-skip.js");
const { screeningOutcomeBookkeeping } = await import("../screening-poller.js");

const MIN = 60_000, T0 = Date.parse("2026-12-29T00:00:00Z"), TTL = 30;
const cand = (addr) => ({ pool: { pool: addr, name: addr, mcap: 1e6, holders: 2000, fee_active_tvl_ratio: 0.5 } });
const TX = (n = 1.3) => ({ status: "refused", reason: `Pool tx/min ${n} is below minTxPerMin 2.` });
const OK = { status: "ok" }, UNKNOWN = { status: "unknown" };

/** The model declines whatever it is shown. rule: "now" | "4474fd3" (no preview) | "c06876c" (a refused pool = nothing stored). */
function simulate(statusOf, { minutes = 120, every = 3, rule = "now", onCycle = () => {} } = {}) {
  let last = { fp: null, at: 0 };
  const cache = new Map(), memory = new Map(), asked = [];
  const s = { cooldownMin: TTL, verdictCacheEnabled: true, verdictTtlMin: TTL };
  for (let m = 0; m < minutes; m += every) {
    const now = T0 + m * MIN, checks = new Map(Object.entries(statusOf(m))), passing = [...checks.keys()].map(cand);
    const ask = (() => {
      if (screeningSkipDecision({ passing, lastDeclined: last, verdictCache: cache, ...s, now, marginMs: 5 * MIN }).kind) return false;
      const late = declinedSetDecision({ passing, last, cooldownMin: TTL, now });
      if (late.skip) return false;
      const verdict = verdictCacheDecision({ passing, cache, enabled: true, ttlMin: TTL, now });
      pruneVerdictCache(cache, { ttlMs: verdict.ttlMs, now });
      if (verdict.skip) return false;
      const refused = [...checks].filter(([, c]) => c.status === "refused").map(([p]) => p);
      let fp = late.fp;
      if (rule === "now") {
        const p = previewSkipDecision({ candidateFp: fp, passing, checks, memory, last, verdictCache: cache, ...s, now });
        if (p.skip) { rememberRefusals({ passing, checks, memory, declined: false, now }); return false; }
        fp = p.fp;
      }
      const o = screeningOutcomeBookkeeping({ candidateFp: fp, verdictCacheEnabled: true, passing, content: "⛔ NO DEPLOY", now: () => now, refusedPools: rule === "now" ? refused : [] });
      if (rule === "c06876c" && refused.length) { last = { fp: null, at: 0 }; return true; }
      last = o.declined;
      if (rule === "now") rememberRefusals({ passing, checks, memory, declined: true, now });
      for (const [k, v] of o.verdictEntries) cache.set(k, v);
      return true;
    })();
    if (ask) asked.push(m);
    onCycle({ m, ask, checks });
  }
  return asked;
}

test("questions over two hours, one cycle per 3 minutes", () => {
  const flap = (m) => ({ A: (m / 3) % 2 ? OK : TX(m / 100) });
  // name: [statuses, now, c06876c, 4474fd3]. Flapping costs at most two per 30 min: the change to OK is asked.
  const cases = {
    "A refused, alone": [(m) => ({ A: TX(m / 100) }), 1, 40, 4],
    "A refused + B healthy, both declined": [(m) => ({ A: TX(m / 100), B: OK }), 4, 40, 4],
    "A flapping every cycle, alone": [flap, 5, 8, 4],
    "A flapping + B healthy": [(m) => ({ ...flap(m), B: OK }), 8, 8, 4],
    "A refused, OK from minute 60": [(m) => ({ A: m < 60 ? TX() : OK }), 3, 22, 4],
    "two reasons in turn": [(m) => ({ A: (m / 3) % 2 ? TX() : { status: "refused", reason: "Pool TVL $9 is above configured maxTvl $8." } }), 2, 40, 4],
  };
  const table = {};
  for (const [name, [fn]] of Object.entries(cases)) table[name] = ["now", "c06876c", "4474fd3"].map((rule) => simulate(fn, { rule }).length);
  assert.deepEqual(table, Object.fromEntries(Object.entries(cases).map(([k, v]) => [k, v.slice(1)])));
  assert.equal(simulate(cases["A refused, OK from minute 60"][0])[1], 60, "asked in the very cycle it turns OK");
});

test("no pool the executor would accept waits longer than on 4474fd3: 30 min since a question showed it", () => {
  let seed = 5; const rnd = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
  let skips = 0, blind = 0;
  for (let run = 0; run < 400; run++) {
    const pools = ["A", "B", "C"].slice(0, 1 + Math.floor(rnd() * 3)), p = rnd(), shown = {}, refusedAt = {};
    let state = {};
    const next = () => { for (const x of pools) if (!state[x] || rnd() < p) state = { ...state, [x]: [OK, OK, TX(rnd()), { status: "refused", reason: "Token on cooldown." }, UNKNOWN][Math.floor(rnd() * 5)] }; return Object.fromEntries(pools.filter(() => rnd() < 0.9).map((x) => [x, state[x]])); };
    simulate(next, {
      minutes: 300,
      onCycle: ({ m, ask, checks }) => {
        for (const [x, c] of checks) {
          if (c.status === "refused") refusedAt[x] = m;
          if (ask) shown[x] = m;
          else if (c.status !== "refused") {
            skips++;
            const since = m - (shown[x] ?? -Infinity);
            if (c.status === "unknown" && since > TTL) { blind++; assert.ok(m - refusedAt[x] < TTL, `${x} unread at ${m}, last refused ${refusedAt[x]}`); }
            else assert.ok(since <= TTL, `${x} hidden at ${m}, last shown ${shown[x]}`);
          }
        }
      },
    });
  }
  assert.ok(skips > 5000 && blind > 0, `${skips} ${blind}`);
});

test("memory is bounded; figures do not make a new status; index.js uses the order simulated here", () => {
  assert.equal(refusalKey("tx/min 1.32 is below 2."), refusalKey("tx/min 0.12 is below 2."));
  const memory = new Map();
  for (let i = 0; i < 1000; i++) rememberRefusals({ passing: [cand(`P${i}`)], checks: new Map([[`P${i}`, TX()]]), memory, declined: true, now: T0 });
  assert.ok(memory.size <= REFUSAL_MEMORY_MAX && memory.has("P999"));
  rememberRefusals({ passing: [], checks: new Map(), memory, declined: true, now: T0 + 25 * 60 * MIN }); assert.equal(memory.size, 0);
  const src = fs.readFileSync(new URL("../index.js", import.meta.url), "utf8"), body = src.slice(src.indexOf("export async function runScreeningCycle("));
  const order = ["screeningSkipDecision({", "declinedSetDecision({", "verdictCacheDecision({", "await previewDeploys(", "previewSkipDecision({", "if (preview.skip) {", "declined: false,", "onlyExpired: true", "await agentLoop(goal", "screeningOutcomeBookkeeping({", "candidateFp: preview.fp", "declined: outcome.declined !== \"keep\" && !deploySucceeded", "of outcome.verdictEntries"].map((x) => body.indexOf(x));
  assert.ok(order.every((x, i) => x > (order[i - 1] ?? 0)), String(order));
});
