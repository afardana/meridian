// Efficiency review L1 (2026-12-01): (A) the SCREENER agentLoop no longer reads the wallet
// snapshot and positions its prompt never uses; (B) the two "do not ask the model again"
// checks also run before the active-bin reads / LP study / candidate blocks.
// Everything here runs offline: fakes for reads and requests, no LLM, no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

process.env.OPENROUTER_API_KEY ||= "test-not-a-key"; // agent.js builds an OpenAI client at import

const { buildSystemPrompt } = await import("../prompt.js");
const { promptReadsPortfolio, loadPromptPortfolio } = await import("../agent.js");
const {
  candidateFingerprint, declinedSetDecision, verdictCacheDecision, pruneVerdictCache, screeningSkipDecision,
} = await import("../screening-skip.js");

const ROOT = new URL("../", import.meta.url);
const src = (f) => fs.readFileSync(new URL(f, ROOT), "utf8");

// ─── seeded RNG ───────────────────────────────────────────────
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = (r, xs) => xs[Math.floor(r() * xs.length)];

// ═══════════════════════════════════════════
//  PART A — unused pre-read for the SCREENER
// ═══════════════════════════════════════════

const PORTFOLIO = { wallet: "W111", sol: 3.21, sol_price: 151.2, tokens: [{ mint: "M1", balance: 5 }], aum: { total_sol: 9.9 }, total_usd: 1500 };
const POSITIONS = { wallet: "W111", total_positions: 2, positions: [{ position: "P1", pair: "AAA-SOL", pnl_pct: 1.2 }, { position: "P2", pair: "BBB-SOL", pnl_pct: -3 }] };

test("A: the SCREENER system prompt is byte-identical with and without the portfolio / positions", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-01T05:00:00Z") });
  const rest = [{ open: 2 }, "- lesson one\n- lesson two", { total: 9, win_rate: 0.5 }, "decision summary"];
  const withReads = buildSystemPrompt("SCREENER", PORTFOLIO, POSITIONS, ...rest);
  const without = buildSystemPrompt("SCREENER", null, null, ...rest);
  assert.equal(without, withReads);
  assert.ok(!withReads.includes("W111") && !withReads.includes("AAA-SOL"));
  // The fixture is effective: a role that DOES read them changes with them.
  assert.notEqual(buildSystemPrompt("MANAGER", PORTFOLIO, POSITIONS, ...rest), buildSystemPrompt("MANAGER", null, null, ...rest));
  assert.notEqual(buildSystemPrompt("GENERAL", PORTFOLIO, POSITIONS, ...rest), buildSystemPrompt("GENERAL", null, null, ...rest));
});

test("A: the reads are skipped for SCREENER only; MANAGER and GENERAL still read both", async () => {
  for (const [role, expectReads] of [["SCREENER", false], ["MANAGER", true], ["GENERAL", true], [undefined, true]]) {
    const calls = { bal: 0, pos: 0 };
    const readers = {
      getWalletBalances: async () => { calls.bal++; return PORTFOLIO; },
      getMyPositions: async () => { calls.pos++; return POSITIONS; },
    };
    const [portfolio, positions] = await loadPromptPortfolio(role, readers);
    assert.equal(promptReadsPortfolio(role), expectReads, role);
    assert.deepEqual(calls, expectReads ? { bal: 1, pos: 1 } : { bal: 0, pos: 0 }, role);
    assert.equal(portfolio, expectReads ? PORTFOLIO : null);
    assert.equal(positions, expectReads ? POSITIONS : null);
  }
});

test("A: agentLoop takes its prompt inputs from loadPromptPortfolio; nothing else in it reads them", () => {
  const agent = src("agent.js");
  const loop = agent.slice(agent.indexOf("export async function agentLoop("));
  assert.match(loop, /const \[portfolio, positions\] = await loadPromptPortfolio\(agentType\);/);
  assert.doesNotMatch(loop, /getWalletBalances\(|getMyPositions\(/);
  // portfolio / positions appear only in the read, the environment snapshot (which never reads itself) and the buildSystemPrompt call
  assert.equal((loop.match(/\bportfolio\b/g) || []).length, 3);
  assert.equal((loop.match(/\bpositions\b/g) || []).length, 3);
  // The CLI backend's prompt is built from the role and the tool list only.
  assert.match(agent, /const systemPrompt = buildClaudeSystemPrompt\(agentType, toolSummaries\);/);
});

test("A: a deploy from a SCREENER loop still triggers the executor's own fresh reads", () => {
  const ex = src("tools/executor.js");
  const start = ex.indexOf('case "deploy_position": {');
  const end = ex.indexOf('case "rebalance_position": {', start);
  assert.ok(start > 0 && end > start);
  const deployCase = ex.slice(start, end);
  assert.match(deployCase, /await getMyPositions\(\{ force: true \}\)/);   // position cap, duplicates
  assert.match(deployCase, /await getWalletBalances\(\)/);                 // SOL ≥ amount + gasReserve (default freshPositions)
  assert.match(src("tools/wallet.js"), /export async function getWalletBalances\(\{ freshPositions = true/);
});

// ═══════════════════════════════════════════
//  PART B — skip checks before the work that cannot change them
// ═══════════════════════════════════════════

// The fingerprint expression of the code BEFORE the 2026-12-01 fix (candidate OBJECTS stringify,
// so it encodes only the count) and the corrected reference (sorted pool addresses; null when
// any candidate has no usable address or the set is empty).
const oldBuggyFingerprint = (passing) => passing.map((p) => p.pool).sort().join(",");
function refFingerprint(passing) {
  if (!passing.length) return null;
  const addrs = [];
  for (const p of passing) {
    const a = p?.pool?.pool;
    if (typeof a !== "string" || a.trim() === "") return null;
    addrs.push(a);
  }
  return addrs.sort().join(",");
}

// Reference: the inline code runScreeningCycle had before the L1 change, copied verbatim
// (config / Date.now() / the module map turned into parameters), with the fingerprint expression
// corrected (refFingerprint) — the L1 tests compare the extraction against it, not the old bug.
// `cache` is mutated (prune).
function oldInlineChecks({ passing, last, cache, cfg, nowFp, nowVc }) {
  const candidateFp = refFingerprint(passing);
  {
    const cooldownMs = Math.max(0, Number(cfg.retriggerCooldownMin ?? 30)) * 60 * 1000;
    const age = nowFp - last.at;
    if (candidateFp && candidateFp === last.fp && age < cooldownMs) {
      const minLeft = Math.ceil((cooldownMs - age) / 60000);
      return { kind: "declined_set", candidateFp, log: `Screening: identical candidate set declined ${Math.round(age / 60000)}m ago — skipping LLM re-ask (${minLeft}m cooldown left)` };
    }
  }
  if (cfg.verdictCacheEnabled !== false) {
    const ttlMin = Math.max(1, Number(cfg.verdictCacheTtlMin ?? 30));
    const ttlMs = ttlMin * 60_000;
    const now = nowVc;
    for (const [k, v] of cache) if (now - v.at > ttlMs) cache.delete(k); // prune expired
    const needsJudgment = passing.filter(({ pool }) => {
      const cached = cache.get(pool.pool);
      if (!cached) return true;
      const mcapNow = Number(pool.mcap) || 0;
      const holdersNow = Number(pool.holders) || 0;
      const mcapDrift = mcapNow > 0 && cached.mcap > 0 ? Math.abs(mcapNow / cached.mcap - 1) : 1;
      const holderDrift = holdersNow > 0 && cached.holders > 0 ? Math.abs(holdersNow / cached.holders - 1) : 0;
      const feeNow = Number(pool.fee_active_tvl_ratio) || 0;
      const feeFlowRecovered = feeNow > 0 && cached.fee_tvl > 0 && feeNow / cached.fee_tvl >= 1.6;
      return mcapDrift > 0.20 || holderDrift > 0.30 || feeFlowRecovered;
    });
    if (needsJudgment.length === 0) {
      return { kind: "verdict_cache", candidateFp, log: `[VERDICT_CACHE] all ${passing.length} candidate(s) carry a fresh NO-DEPLOY verdict (<${ttlMin}m, mcap ±20% / holders ±30% unmoved) — skipping LLM re-ask` };
    }
    if (needsJudgment.length < passing.length) {
      return { kind: null, candidateFp, log: `[VERDICT_CACHE] ${passing.length - needsJudgment.length}/${passing.length} candidate(s) cached NO-DEPLOY, ${needsJudgment.length} changed/new — running LLM on the full set` };
    }
  }
  return { kind: null, candidateFp, log: null };
}

// The late call as index.js now wires it (screening-skip.js, margin 0) — same output shape.
function newLateChecks({ passing, last, cache, cfg, nowFp, nowVc }) {
  const d = declinedSetDecision({ passing, last, cooldownMin: cfg.retriggerCooldownMin, now: nowFp });
  if (d.skip) return { kind: "declined_set", candidateFp: d.fp, log: `Screening: identical candidate set declined ${Math.round(d.ageMs / 60000)}m ago — skipping LLM re-ask (${d.minLeft}m cooldown left)` };
  if (cfg.verdictCacheEnabled !== false) {
    const v = verdictCacheDecision({ passing, cache, enabled: cfg.verdictCacheEnabled, ttlMin: cfg.verdictCacheTtlMin, now: nowVc });
    pruneVerdictCache(cache, { ttlMs: v.ttlMs, now: nowVc });
    if (v.skip) return { kind: "verdict_cache", candidateFp: d.fp, log: `[VERDICT_CACHE] all ${passing.length} candidate(s) carry a fresh NO-DEPLOY verdict (<${v.ttlMin}m, mcap ±20% / holders ±30% unmoved) — skipping LLM re-ask` };
    if (v.needsJudgment.length < passing.length) {
      return { kind: null, candidateFp: d.fp, log: `[VERDICT_CACHE] ${passing.length - v.needsJudgment.length}/${passing.length} candidate(s) cached NO-DEPLOY, ${v.needsJudgment.length} changed/new — running LLM on the full set` };
    }
  }
  return { kind: null, candidateFp: d.fp, log: null };
}

const MIN = 60_000;
const ADDRS = ["PoolA", "PoolB", "PoolC", "PoolD", "PoolE", "PoolF"];

function randPool(r, addr) {
  return {
    pool: addr,
    name: `${addr}-SOL`,
    mcap: pick(r, [0, undefined, "abc", 150_000, 400_000, 400_000, 1_000_000, 1_000_000, 2_500_000]),
    holders: pick(r, [0, undefined, 500, 900, 2000, 5000]),
    fee_active_tvl_ratio: pick(r, [0, undefined, 0.1, 0.35, 0.8, 2.4]),
  };
}
function randCache(r, pools, now) {
  const cache = new Map();
  for (const p of pools) {
    if (r() < 0.15) continue;
    if (r() < 0.5) { // an undrifted verdict, so the skip branch is well covered
      cache.set(p.pool, { at: now - pick(r, [1, 5, 20, 24, 25, 26, 28, 29, 29.5, 30, 31]) * MIN, mcap: Number(p.mcap) || 0, holders: Number(p.holders) || 0, fee_tvl: Number(p.fee_active_tvl_ratio) || 0, name: p.name });
      continue;
    }
    const drift = () => pick(r, [-0.5, -0.31, -0.3, -0.2, -0.19, -0.05, 0, 0.05, 0.19, 0.2, 0.21, 0.29, 0.3, 0.31, 1]);
    const base = (v, d) => (Number(v) > 0 ? Number(v) * (1 + d) : pick(r, [0, 100_000, 800]));
    cache.set(p.pool, {
      at: pick(r, [now - r() * 40 * MIN, now - 29 * MIN, now - 30 * MIN, now - 30 * MIN - 1, now - 59 * MIN, now, now + MIN, undefined]),
      mcap: base(p.mcap, drift()),
      holders: base(p.holders, drift()),
      fee_tvl: pick(r, [0, 0.1, 0.2, 0.5, 1.5, Number(p.fee_active_tvl_ratio) / 1.6 || 0]),
      name: p.name,
    });
  }
  // a stale foreign entry, which only the prune removes
  if (r() < 0.5) cache.set("PoolZ", { at: now - 45 * MIN, mcap: 1, holders: 1, fee_tvl: 1 });
  return cache;
}
function randCase(r, now) {
  const n = 1 + Math.floor(r() * 5);
  const shuffled = [...ADDRS].sort(() => r() - 0.5).slice(0, n);
  const candidates = shuffled.map((a) => ({ pool: randPool(r, a) }));
  // The stored declined set: the same pools (any order), a same-size set with one pool swapped,
  // a smaller / larger prefix, or nothing — so sets differ in pools but not in count.
  const mode = pick(r, ["same", "same", "same", "swap", "swap", "smaller", "larger", "none"]);
  const others = ADDRS.filter((a) => !shuffled.includes(a));
  let lastAddrs = [...shuffled].sort(() => r() - 0.5);
  if (mode === "swap" && others.length) lastAddrs[Math.floor(r() * lastAddrs.length)] = pick(r, others);
  else if (mode === "smaller") lastAddrs = lastAddrs.slice(0, Math.max(0, lastAddrs.length - 1));
  else if (mode === "larger" && others.length) lastAddrs = [...lastAddrs, others[0]];
  else if (mode === "none") lastAddrs = [];
  const last = r() < 0.15 ? { fp: null, at: 0 }
    : { fp: lastAddrs.length ? candidateFingerprint(lastAddrs.map((a) => ({ pool: { pool: a } }))) : "", at: now - pick(r, [0, 1, 5, 20, 24, 25, 25.5, 28.5, 29, 29.5, 30, 31, 45]) * MIN - Math.floor(r() * 30_000) };
  const cfg = {
    retriggerCooldownMin: pick(r, [undefined, 30, 30, 10, 5, 1, 0, -3, "abc", null]),
    verdictCacheEnabled: pick(r, [undefined, true, true, false]),
    verdictCacheTtlMin: pick(r, [undefined, 30, 30, 10, 1, 0.5, "x", null]),
  };
  return { candidates, last, cfg, cache: randCache(r, candidates.map((c) => c.pool), now) };
}
const cloneCache = (m) => new Map([...m].map(([k, v]) => [k, { ...v }]));

test("B: the extracted checks equal the old inline code with the corrected fingerprint (≥ 3,000 seeded cases, margin 0)", () => {
  const r = rng(20261201);
  const now0 = Date.parse("2026-12-01T05:00:00Z");
  let skips = { declined_set: 0, verdict_cache: 0, partial: 0 };
  for (let i = 0; i < 3000; i++) {
    const c = randCase(r, now0);
    const passing = c.candidates;
    const nowFp = now0 + Math.floor(r() * 5);
    const nowVc = nowFp + Math.floor(r() * 3);
    const oldCache = cloneCache(c.cache), newCache = cloneCache(c.cache);
    const o = oldInlineChecks({ passing, last: c.last, cache: oldCache, cfg: c.cfg, nowFp, nowVc });
    const n = newLateChecks({ passing, last: c.last, cache: newCache, cfg: c.cfg, nowFp, nowVc });
    assert.deepEqual(n, o, `case ${i}`);
    assert.deepEqual([...newCache.keys()], [...oldCache.keys()], `prune ${i}`);
    if (o.kind) skips[o.kind]++;
    else if (o.log) skips.partial++;
  }
  // every branch is exercised
  assert.ok(skips.declined_set > 50 && skips.verdict_cache > 50 && skips.partial > 50, JSON.stringify(skips));
});

test("B: the pre-fix fingerprint expression gives equal values for different same-size sets (the bug)", () => {
  const a = [{ pool: { pool: "PoolA" } }, { pool: { pool: "PoolB" } }];
  const b = [{ pool: { pool: "PoolC" } }, { pool: { pool: "PoolD" } }];
  assert.equal(oldBuggyFingerprint(a), "[object Object],[object Object]");
  assert.equal(oldBuggyFingerprint(a), oldBuggyFingerprint(b));
  assert.notEqual(candidateFingerprint(a), candidateFingerprint(b)); // the fix
  assert.equal(candidateFingerprint(a), "PoolA,PoolB");
});

// The screening cycle after the token lookups, as a model with request counters.
// order "old": filter → lone skip → active-bin + LP → checks (at t0 + Δ) → model.
// order "new": filter → lone skip → early checks (at t0, margin) → [active-bin + LP → checks at t0 + Δ] → model.
const MARGIN = 5 * MIN; // index.js SCREENING_EARLY_SKIP_MARGIN_MS
function modelCycle(order, { candidates, tokenInfo, cfg, last, cache, t0, delta, lpMax = 4, preLookup = false }) {
  const req = { token: 0, activeBin: 0, lp: 0 };
  if (preLookup) { // the REJECTED wider variant: checks on the fetched set, before any lookup
    const e = screeningSkipDecision({ passing: candidates, lastDeclined: last, verdictCache: cache, cooldownMin: cfg.retriggerCooldownMin, verdictCacheEnabled: cfg.verdictCacheEnabled, verdictTtlMin: cfg.verdictCacheTtlMin, now: t0, marginMs: MARGIN });
    if (e.kind) return { outcome: e.kind, reachedLLM: true, req };
  }
  const withTi = candidates.map((c) => { req.token += 3; return { ...c, ti: tokenInfo[c.pool.pool] }; });
  const passing = withTi.filter(({ ti }) => !(ti?.bots > 30) && !ti?.blockedLaunchpad);
  if (passing.length === 0) return { outcome: "no_candidates", reachedLLM: false, req };
  if (passing.length === 1 && passing[0].ti?.loneSkip) return { outcome: "lone_skip", reachedLLM: false, req };
  if (order === "new") {
    const e = screeningSkipDecision({ passing, lastDeclined: last, verdictCache: cache, cooldownMin: cfg.retriggerCooldownMin, verdictCacheEnabled: cfg.verdictCacheEnabled, verdictTtlMin: cfg.verdictCacheTtlMin, now: t0, marginMs: MARGIN });
    if (e.kind) return { outcome: e.kind, reachedLLM: true, req, early: true };
  }
  req.activeBin += passing.length;
  req.lp += Math.min(passing.length, lpMax);
  const late = (order === "old" ? oldInlineChecks : newLateChecks)({ passing, last, cache, cfg, nowFp: t0 + delta, nowVc: t0 + delta });
  if (late.kind) return { outcome: late.kind, reachedLLM: true, req };
  return { outcome: "llm", reachedLLM: true, req };
}
function randTokenInfo(r, candidates) {
  const ti = {};
  for (const c of candidates) {
    ti[c.pool.pool] = r() < 0.1 ? null : { bots: pick(r, [5, 12, 25, 31, 60]), blockedLaunchpad: r() < 0.05, loneSkip: r() < 0.3 };
  }
  return ti;
}

test("B: seeded property — the early skip fires only where the old order skips with the same kind, and saves the active-bin reads and the LP study (≥ 5,000 cases)", () => {
  const r = rng(424242);
  const t0 = Date.parse("2026-12-01T05:00:00Z");
  const tally = { early: 0, fellThrough: 0, llm: 0, noCand: 0, lone: 0 };
  for (let i = 0; i < 5000; i++) {
    const c = randCase(r, t0);
    const tokenInfo = randTokenInfo(r, c.candidates);
    const delta = pick(r, [0, 250, 1500, 8000, 33_000, 61_000, 4 * MIN, MARGIN]); // Δ ≤ margin: the moved work's duration
    const base = { candidates: c.candidates, tokenInfo, cfg: c.cfg, last: c.last, t0, delta };
    const o = modelCycle("old", { ...base, cache: cloneCache(c.cache) });
    const n = modelCycle("new", { ...base, cache: cloneCache(c.cache) });
    assert.equal(n.outcome, o.outcome, `case ${i}: ${JSON.stringify({ o, n, cfg: c.cfg })}`);
    assert.equal(n.reachedLLM, o.reachedLLM, `case ${i}`);
    assert.equal(n.req.token, o.req.token, `case ${i}: token lookups are not skipped`);
    if (n.early) {
      tally.early++;
      assert.deepEqual([n.req.activeBin, n.req.lp], [0, 0], `case ${i}: early skip issues no active-bin / LP request`);
      assert.ok(o.req.activeBin > 0 && o.req.lp >= 0);
    } else {
      assert.deepEqual(n.req, o.req, `case ${i}`);
      if (o.outcome === "declined_set" || o.outcome === "verdict_cache") tally.fellThrough++;
      else if (o.outcome === "llm") tally.llm++;
      else if (o.outcome === "no_candidates") tally.noCand++;
      else tally.lone++;
    }
  }
  // observed with the address-based generator: early 231, fellThrough 98, llm 3685, noCand 599, lone 387
  assert.ok(tally.early > 150 && tally.fellThrough > 50 && tally.llm > 300 && tally.noCand > 50 && tally.lone > 50, JSON.stringify(tally));
});

test("B: table — candidate sets × cache states × gate outcomes", () => {
  const t0 = Date.parse("2026-12-01T05:00:00Z");
  const A = { pool: { pool: "PoolA", mcap: 1_000_000, holders: 2000, fee_active_tvl_ratio: 0.5 } };
  const B = { pool: { pool: "PoolB", mcap: 400_000, holders: 900, fee_active_tvl_ratio: 0.4 } };
  const fresh = (p, ageMin = 5, over = {}) => [p.pool.pool, { at: t0 - ageMin * MIN, mcap: p.pool.mcap, holders: p.pool.holders, fee_tvl: p.pool.fee_active_tvl_ratio, ...over }];
  const cfg = { retriggerCooldownMin: 30, verdictCacheEnabled: true, verdictCacheTtlMin: 30 };
  const clean = { bots: 5, loneSkip: false };
  const rows = [
    // [name, candidates, tokenInfo, cache entries, last, expected outcome, early?]
    ["both cached, both pass", [A, B], { PoolA: clean, PoolB: clean }, [fresh(A), fresh(B)], { fp: null, at: 0 }, "verdict_cache", true],
    ["both cached, one fails the bot filter", [A, B], { PoolA: clean, PoolB: { bots: 60 } }, [fresh(A), fresh(B)], { fp: null, at: 0 }, "verdict_cache", true],
    ["both cached, bot filter empties the set", [A, B], { PoolA: { bots: 60 }, PoolB: { bots: 60 } }, [fresh(A), fresh(B)], { fp: null, at: 0 }, "no_candidates", false],
    ["one cached, lone survivor skipped by the lone rule", [A, B], { PoolA: { bots: 5, loneSkip: true }, PoolB: { bots: 60 } }, [fresh(A)], { fp: null, at: 0 }, "lone_skip", false],
    ["one cached, other new", [A, B], { PoolA: clean, PoolB: clean }, [fresh(A)], { fp: null, at: 0 }, "llm", false],
    ["cached but mcap drifted 25 %", [A], { PoolA: clean }, [fresh(A, 5, { mcap: 800_000 })], { fp: null, at: 0 }, "llm", false],
    ["cached but fee flow recovered (×1.6)", [A], { PoolA: clean }, [fresh(A, 5, { fee_tvl: 0.3 })], { fp: null, at: 0 }, "llm", false],
    ["cached 24 min ago (≥ 5 min of the window left): early skip", [A], { PoolA: clean }, [fresh(A, 24)], { fp: null, at: 0 }, "verdict_cache", true],
    ["cached 26 min ago: late call still skips, early leaves it (margin)", [A], { PoolA: clean }, [fresh(A, 26)], { fp: null, at: 0 }, "verdict_cache", false],
    ["cached 29.5 min ago: late call still skips, early leaves it (margin)", [A], { PoolA: clean }, [fresh(A, 29.5)], { fp: null, at: 0 }, "verdict_cache", false],
    ["cached 31 min ago: expired", [A], { PoolA: clean }, [fresh(A, 31)], { fp: null, at: 0 }, "llm", false],
    ["same-size set declined 10 min ago", [A, B], { PoolA: clean, PoolB: clean }, [], { fp: candidateFingerprint([A, B]), at: t0 - 10 * MIN }, "declined_set", true],
    ["same-size set declined 26 min ago (inside margin), verdicts fresh: late reports declined_set", [A, B], { PoolA: clean, PoolB: clean }, [fresh(A), fresh(B)], { fp: candidateFingerprint([A, B]), at: t0 - 26 * MIN }, "declined_set", false],
    ["same-size set declined 29.5 min ago (inside margin), verdicts fresh: late reports declined_set", [A, B], { PoolA: clean, PoolB: clean }, [fresh(A), fresh(B)], { fp: candidateFingerprint([A, B]), at: t0 - 29.5 * MIN }, "declined_set", false],
    ["declined set of another size", [A, B], { PoolA: clean, PoolB: { bots: 60 } }, [], { fp: candidateFingerprint([A, B]), at: t0 - 10 * MIN }, "llm", false],
  ];
  for (const [name, candidates, tokenInfo, entries, last, expected, early] of rows) {
    const base = { candidates, tokenInfo, cfg, last, t0, delta: 1500 };
    const o = modelCycle("old", { ...base, cache: new Map(entries) });
    const n = modelCycle("new", { ...base, cache: new Map(entries) });
    assert.equal(o.outcome, expected, `${name} (old)`);
    assert.equal(n.outcome, expected, `${name} (new)`);
    assert.equal(!!n.early, early, `${name} (early)`);
    if (early) assert.deepEqual([n.req.activeBin, n.req.lp], [0, 0], name);
  }
});

test("B: why the checks cannot move ahead of the token lookups — the wider variant changes outcomes", () => {
  const t0 = Date.parse("2026-12-01T05:00:00Z");
  const A = { pool: { pool: "PoolA", mcap: 1_000_000, holders: 2000, fee_active_tvl_ratio: 0.5 } };
  const cache = () => new Map([["PoolA", { at: t0 - 5 * MIN, mcap: 1_000_000, holders: 2000, fee_tvl: 0.5 }]]);
  const base = { candidates: [A], tokenInfo: { PoolA: { bots: 60 } }, cfg: { retriggerCooldownMin: 30 }, last: { fp: null, at: 0 }, t0, delta: 0 };
  const o = modelCycle("old", { ...base, cache: cache() });
  const wide = modelCycle("new", { ...base, cache: cache(), preLookup: true });
  // old: the bot-holder filter empties the set → "no candidates" (not reached: starvation counter
  // counts it, a no_deploy decision is logged); the wider variant would report a cache skip.
  assert.equal(o.outcome, "no_candidates");
  assert.equal(o.reachedLLM, false);
  assert.equal(wide.outcome, "verdict_cache");
  assert.equal(wide.reachedLLM, true);
});

test("B: early-vs-late timing — with Δ ≤ the 5-min margin an early skip always has the late call's kind; with a larger Δ, not guaranteed", () => {
  const r = rng(7);
  const t0 = Date.parse("2026-12-01T05:00:00Z");
  let beyondCounterexample = false;
  for (let i = 0; i < 3000; i++) {
    const c = randCase(r, t0);
    const passing = c.candidates;
    const e = screeningSkipDecision({ passing, lastDeclined: c.last, verdictCache: c.cache, cooldownMin: c.cfg.retriggerCooldownMin, verdictCacheEnabled: c.cfg.verdictCacheEnabled, verdictTtlMin: c.cfg.verdictCacheTtlMin, now: t0, marginMs: MARGIN });
    if (!e.kind) continue;
    for (const delta of [0, 1, 999, 30_000, 61_000, 4 * MIN, MARGIN]) {
      const late = oldInlineChecks({ passing, last: c.last, cache: cloneCache(c.cache), cfg: c.cfg, nowFp: t0 + delta, nowVc: t0 + delta });
      assert.equal(late.kind, e.kind, `case ${i} Δ=${delta}`);
    }
    const lateBeyond = oldInlineChecks({ passing, last: c.last, cache: cloneCache(c.cache), cfg: c.cfg, nowFp: t0 + MARGIN + 61_000, nowVc: t0 + MARGIN + 61_000 });
    if (lateBeyond.kind !== e.kind) beyondCounterexample = true;
  }
  assert.ok(beyondCounterexample, "the margin is load-bearing: a Δ of margin + 61 s breaks the guarantee");
});

test("B: the early check sits after the lone-candidate skip and before the active-bin reads, LP study and model call", () => {
  const idx = src("index.js");
  const body = idx.slice(idx.indexOf("export async function runScreeningCycle("), idx.indexOf("async function maybeRelaxOnStarvation("));
  const at = (needle) => { const i = body.indexOf(needle); assert.ok(i > 0, needle); return i; };
  const order = [
    "getTokenInfo({ query: mint })",
    "const passing = allCandidates.filter(",
    "getLoneCandidateSkipReason(passing[0])",
    "const early = screeningSkipDecision({",
    "getActiveBin({ pool_address: pool.pool })",
    "getLpStudiesForCycle(passing",
    "stageCandidateSignals({ pool, sw, n, ti }, lpStudies[pool.pool])",
    "const declinedLate = declinedSetDecision({",
    "verdictCacheDecision({",
    "previewDeploys(",
    "await agentLoop(goal, ",
  ];
  for (let i = 1; i < order.length; i++) assert.ok(at(order[i - 1]) < at(order[i]), `${order[i - 1]} before ${order[i]}`);
  // the early branch keeps the late branch's bookkeeping and capture
  const early = body.slice(at("const early = screeningSkipDecision({"), at("// Pre-fetch active_bin for all passing candidates"));
  for (const needle of ["marginMs: SCREENING_EARLY_SKIP_MARGIN_MS", "stageCandidateSignals(c,", "peekCachedLpStudy(", "candidatesReachedLLM = true;", "reportScreeningSkip(", "recordFunnel();", "return screenReport;"]) {
    assert.ok(early.includes(needle), needle);
  }
  assert.ok(!/await /.test(early), "the early branch issues no request");
  assert.match(idx, /const SCREENING_EARLY_SKIP_MARGIN_MS = 5 \* 60_000;/);
});

// What the proof rests on: between the early check and the late check nothing writes either
// store or changes the passing set / the fields the checks read. A future edit that does fails here.
export function earlyToLateGuardViolations(idxSource) {
  const body = idxSource.slice(idxSource.indexOf("export async function runScreeningCycle("), idxSource.indexOf("async function maybeRelaxOnStarvation("));
  const iEarly = body.indexOf("const early = screeningSkipDecision({");
  const iBranch = body.indexOf("if (early.kind) {", iEarly);
  const iAfter = body.indexOf("// Pre-fetch active_bin for all passing candidates", iBranch); // first line after the early block
  const iLate = body.indexOf("const declinedLate = declinedSetDecision({", iAfter);
  if (!(iEarly > 0 && iBranch > iEarly && iAfter > iBranch && iLate > iAfter)) return ["anchors not found in order"];
  const decision = body.slice(iEarly, iBranch); // the early decision itself (reads only)
  const moved = body.slice(iAfter, iLate);       // the non-skip path up to the late check
  const bad = [];
  for (const [name, text] of [["early decision", decision], ["moved work", moved]]) {
    const literal = name === "moved work"
      ? ["_verdictCache", "_lastDeclinedCandidates"]
      : ["_verdictCache.", "_lastDeclinedCandidates =", "_lastDeclinedCandidates.fp =", "_lastDeclinedCandidates.at ="];
    for (const needle of [...literal, "passing.push", "passing.splice", "passing.sort(", "passing.pop(", "passing.shift(", "passing.unshift(", "passing.reverse(", "passing.fill(", "passing.copyWithin(", "passing.length ="]) {
      if (text.includes(needle)) bad.push(`${name}: ${needle}`);
    }
    const patterns = [
      /\bpassing\s*=(?!=)/,
      /\.(mcap|holders|fee_active_tvl_ratio)\s*(=(?!=)|\+=|-=|\*=|\/=|\?\?=|\|\|=|&&=|\+\+|--)/,
      /\bpool\.pool\s*(=(?!=)|\?\?=|\|\|=)/,
      /\bdelete\s+[\w.?\[\]"']*\.(mcap|holders|fee_active_tvl_ratio|pool)\b/,
      /Object\.assign\(\s*(pool|c\.pool|p\.pool|passing)\b/,
    ];
    for (const re of patterns) { const m = text.match(re); if (m) bad.push(`${name}: ${m[0]}`); }
  }
  return bad;
}

test("B: source guard — nothing between the early and the late check writes a store or changes the passing set", () => {
  const idx = src("index.js");
  assert.deepEqual(earlyToLateGuardViolations(idx), []);
  // The guard bites: each of these lines, inserted just before the late check, is reported.
  const at = idx.indexOf("    const declinedLate = declinedSetDecision({");
  for (const line of [
    "    _verdictCache.clear();",
    "    _lastDeclinedCandidates = { fp: null, at: 0 };",
    "    passing.push(allCandidates[0]);",
    "    passing.splice(0, 1);",
    "    passing.sort((a, b) => 0);",
    "    passing.length = 0;",
    "    passing[0].pool.mcap = 1;",
    "    for (const c of passing) c.pool.holders += 1;",
    "    passing[0].pool.fee_active_tvl_ratio = 9;",
    "    passing[0].pool.pool = \"x\";",
  ]) {
    const mutated = idx.slice(0, at) + line + "\n" + idx.slice(at);
    assert.ok(earlyToLateGuardViolations(mutated).length > 0, `not caught: ${line}`);
  }
});

test("B: peekCachedLpStudy answers from the cache only — never a request", async (t) => {
  let fetches = 0;
  t.mock.method(globalThis, "fetch", async () => { fetches++; throw new Error("offline"); });
  const { getCachedLpStudy, peekCachedLpStudy } = await import("../lper-signal.js");
  assert.deepEqual(peekCachedLpStudy("PoolNotStudied"), { hit: false });
  assert.equal(fetches, 0);
  const data = await getCachedLpStudy("PoolStudied"); // fetch fails → cached null, as getCachedLpStudy caches it
  const before = fetches;
  assert.deepEqual(peekCachedLpStudy("PoolStudied"), { hit: true, data });
  assert.equal(fetches, before);
  assert.deepEqual(peekCachedLpStudy(null), { hit: true, data: null }); // getCachedLpStudy(null) → null, no request
});
