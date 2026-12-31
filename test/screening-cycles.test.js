import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { buildCycle, classifyReason, createScreeningCycles, cyclesProblems, CYCLE_LIMITS, RESULTS } from "../screening-cycles.js";
import { admitByFeeRate } from "../tools/screening.js";
import { config } from "../config.js";
import { indexSource } from "./index-source.js";

const ROOT = path.resolve(import.meta.dirname, "..");
const read = (f) => fs.readFileSync(path.join(ROOT, f), "utf8");
const T0 = Date.parse("2026-12-31T03:00:00Z");
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
/** Valid 32-byte addresses, all different. */
const addr = (n) => "So1111111111111111111111111111111111111" + B58[Math.floor(n / 58) % 58] + B58[n % 58] + "12";
const pool = (n, name, more = {}) => ({ pool: addr(n), name, ...more });

// ── Reasons ──

const TEXTS = [
  ["quote token is not SOL (USDC)", "safety", "quote_not_sol"],
  ["quote token is not SOL (USDC; SOL is the base token)", "safety", "quote_not_sol"],
  ["quote token mint unknown (cannot confirm a SOL-quoted pool)", "safety", "quote_not_sol"],
  ["blacklisted token", "safety", "blacklisted"],
  ["blocked deployer", "safety", "blocked_deployer"],
  ["already have an open position in this pool", "safety", "position_open"],
  ["already holding this base token in another pool", "safety", "token_held"],
  ["pool cooldown active", "safety", "pool_cooldown"],
  ["token cooldown active", "safety", "token_cooldown"],
  ["post-stop cooldown: stop_loss close 7.2h ago (24 h rule)", "safety", "post_stop_cooldown", 7.2, 24],
  ["volatility 0 unusable", "safety", "volatility_unusable"],
  ["volatility unknown unusable", "safety", "volatility_unusable"],
  ["TVL drain: -36% drop from peak", "safety", "tvl_drain"],
  ["tvl above maxTvl", "safety", "tvl_too_high"],
  ["blocked launchpad (pump.fun)", "safety", "launchpad"],
  ["launchpad moonshot not in allow-list", "safety", "launchpad"],
  ["TVL $242 below the 10000 rug floor", "entry", "low_tvl", 242, 10000],
  ["TVL $64531 below minTvl $100000", "entry", "tvl_under_minimum", 64531, 100000],
  ["critical token warnings", "entry", "other"],
  ["high single ownership", "entry", "other"],
  ["holders 312 < 500", "entry", "other", 312, 500],
  ["mcap $25000000 outside 100000–20000000", "entry", "other", 25000000, 20000000],
  ["mcap $50000 outside 100000–20000000", "entry", "other", 50000, 100000],
  ["bin step 200 outside 80–125", "entry", "bin_step", 200, 125],
  ["bin step 20 outside 80–125", "entry", "bin_step", 20, 80],
  ["window dump -23.4% ≤ −20%", "entry", "price_falling", -23.4, -20],
  ["volume/TVL 0.0123 < 0.05", "entry", "low_volume", 0.0123, 0.05],
  ["volume/TVL unknown < 0.05", "entry", "low_volume"],
  ["tx/min 0.97 < 2", "entry", "low_trades", 0.97, 2],
  ["tx/min unknown < 2", "entry", "low_trades"],
  ["tx/min 0.48 here, 1.56 token < 2", "entry", "low_trades", 1.56, 2],
  ["tx/min 0.10 here, 4.56 token: under the 0.2 a pool needs itself", "entry", "low_trades", 0.1, 0.2],
  ["same base token as a better-ranked pool", "entry", "other_pool_chosen"],
  ["same base token as another pool, and refused at deploy in the last 30 min", "entry", "other_pool_chosen"],
  ["same base token as a higher-fee pool (5 % over 1.5 %)", "entry", "other_pool_chosen", 1.5, 5],
  ["same base token as a higher-fee pool (5 % over ? %)", "entry", "other_pool_chosen"],
  ["ranked #7 by fee rate (12.40%/d), top 5 admitted", "entry", "ranked_out", 7, 5],
  ["ranked #6 by fee rate (?%/d), top 5 admitted", "entry", "ranked_out", 6, 5],
  ["PVP hard filter", "entry", "symbol_rival"],
  ["pump gate: 24h price change +312% ≥ +100% (pumped token)", "entry", "pump_gate", 312, 100],
  ["re-entry gate: previous close here +3.1% 70 min ago (re-entry 60–240 min after a win)", "entry", "reentry_gate"],
  ["rug filter: insider_pct=34.00>20, bundler_pct=61.20>50", "checks", "rug_signals", 34, 20],
  ["rug filter: ", "checks", "rug_signals"],
  ["CRI filter: CRI 81.2 > 75", "checks", "rug_signals", 81.2, 75],
];

test("every reason text has its stage, code and figures", () => {
  for (const [text, stage, code, value = null, limit = null] of TEXTS) assert.deepEqual(classifyReason(text), { stage, code, value, limit }, text);
  for (const odd of [null, undefined, "", 7, {}, "something new 3 < 4", "x".repeat(1e6)]) assert.deepEqual(classifyReason(odd), { stage: null, code: "other", value: null, limit: null });
});

test("no reject text in the source is unknown: a new one needs a line in REASONS", () => {
  const src = read("tools/screening.js"), idx = read("index.js");
  const cycle = idx.slice(idx.indexOf("export async function runScreeningCycle("), idx.indexOf("async function maybeRelaxOnStarvation("));
  const gates = src.slice(src.indexOf("export function applyRankSafetyGates("), src.indexOf("export async function getTopCandidates("));
  const entry = src.slice(src.indexOf("function onePoolPerToken("), src.indexOf("// Shadow: what enforce would have put"));
  const filter = src.slice(src.indexOf("async function applyPoolGates("), src.indexOf("Funnel telemetry (rank variant)"));
  const texts = [];
  for (const block of [gates, entry, filter, cycle.slice(cycle.indexOf("const filteredOut = []"), cycle.indexOf("funnelRan = true;"))]) {
    for (const line of block.split("\n")) {
      if (!/pushFilteredReason\(|\breject\(|rejected\.push|filteredOut\.push|return `(?:volume|tx)|return `\$\{tokenTxText/.test(line)) continue;
      const code = line.slice(line.search(/pushFilteredReason\(|\breject\(|reason: |return `/));
      for (const m of code.matchAll(/`((?:\$\{[^}]*\}|[^`$]|\$(?!\{))*)`|"([^"]{6,})"/g)) texts.push((m[1] ?? m[2]).replace(/\$\{tokenTxText[^}]*\}/, "tx/min 5 here, 5 token").replace(/\$\{[^}]*\}/g, "5"));
    }
  }
  assert.ok(texts.length >= 33, `${texts.length} texts found`);
  assert.deepEqual(texts.filter((t) => classifyReason(t).stage === null), []);
});

test("the real admission's texts are read back", () => {
  const base = { base: { mint: "m" }, quote: { mint: config.tokens.SOL }, tvl: 200_000, holders: 900, mcap: 1e6, bin_step: 100, price_change_pct: 1, volume_tvl_ratio: 1, tx_per_min: 9, fee_active_tvl_ratio: 1, fee_pct: 1 };
  const s = { ...config.screening, timeframe: "1h", minTvl: 100_000, minBinStep: 80, maxBinStep: 125, minTxPerMin: 5, minVolumeTvlRatio: 0.05, scoutTierEnabled: false, degenLaneMode: "off" };
  const changes = { low_tvl: { tvl: 242 }, tvl_under_minimum: { tvl: 60_000 }, bin_step: { bin_step: 20 }, price_falling: { price_change_pct: -31 }, low_volume: { volume_tvl_ratio: 0.01 }, low_trades: { tx_per_min: 0.97 }, quote_not_sol: { quote: { mint: "x", symbol: "USDC" } }, other_pool_chosen: { fee_pct: 0.5, base: { mint: "keep" } } };
  const rows = Object.entries(changes).map(([code, c], i) => ({ ...base, base: { mint: `m${i}` }, ...c, name: code, pool: addr(i) }));
  const r = admitByFeeRate([{ ...base, base: { mint: "keep" }, name: "ok", pool: addr(90) }, { ...base, base: { mint: "last" }, fee_active_tvl_ratio: 0.1, name: "ranked_out", pool: addr(91) }, ...rows], { screening: s, limit: 1 });
  assert.equal(r.rejected.length, rows.length + 1);
  for (const x of r.rejected) { const w = classifyReason(x.reason); assert.equal(w.code, x.name, x.reason); }
});

// ── One cycle ──

const A = pool(1, "AINN-SOL"), B = pool(2, "Max-SOL", { _degenLane: true }), C = pool(3, "SOLC-SOL");
const c = (p) => ({ pool: p });
const rejects = [
  { name: "JUP-USDC", reason: "quote token is not SOL (USDC)", pool_address: addr(10) },
  { name: "HELD-SOL", reason: "already have an open position in this pool", pool_address: addr(11) },
  { name: "DRY-SOL", reason: "TVL $242 below the 10000 rug floor", pool_address: addr(12) },
  { name: "DUST-SOL", reason: "TVL $900 below the 10000 rug floor", pool_address: addr(13) },
  { name: "SLOW-SOL", reason: "tx/min 0.97 < 2", pool_address: addr(14) },
  { name: "LATE-SOL", reason: "ranked #4 by fee rate (3.00%/d), top 3 admitted", pool_address: addr(15), _candidate: { _degenLane: true } },
];
const search = { candidates: [A, B, C], total_screened: 9, stage_counts: { universe: 9, safety: 6 }, all_filtered: rejects };
const searched = { startedAt: T0 - 20_000, search, all: [c(A), c(B), c(C)], passing: [c(A), c(B)], filteredOut: [{ name: "SOLC-SOL", reason: "CRI filter: CRI 81.2 > 75" }] };
const asked = { ...searched, asked: true, refusal: () => null };
const answered = (content, failed = false) => ({ content, failed });
const CASES = {
  deployed: { ...asked, attempted: A.pool, deploy: { pool: A.pool, result: { success: true }, ok: true }, answer: answered("Deployed AINN") },
  declined: { ...asked, answer: answered("⛔ NO DEPLOY\nboth fading") },
  kept_back: { ...asked, attempted: B.pool, deploy: { pool: B.pool, result: { blocked: true, reason: "Pool tx/min 1.32 is below minTxPerMin 2" }, ok: false }, answer: answered("NO DEPLOY") },
  no_answer: { ...asked, failed: "The cycle stopped on an error: 503" },
  not_asked: { ...searched, notAsked: { kind: "declined_set", declined: { ageMs: 12 * 60_000 } } },
  no_candidates: { ...searched, all: [c(C)], passing: [] },
  skipped: { startedAt: T0 - 900, skipped: "Insufficient SOL (0.312 < 0.7)" },
  failed: { startedAt: T0 - 900, failed: "Pre-check failed: Balance check failed: timeout" },
};
const build = (f) => buildCycle(f, { now: T0, id: "s_1" });
const docOf = (...cycles) => ({ schema_version: 1, updated_at: cycles[0].ended_at, cycles });

test("each result is built as the contract says", () => {
  assert.deepEqual(Object.keys(CASES), [...RESULTS]);
  for (const [result, f] of Object.entries(CASES)) {
    const x = build(f);
    assert.equal(x.result, result);
    assert.deepEqual(cyclesProblems(docOf(x)), [], result);
  }
  const notes = Object.fromEntries(Object.entries(CASES).map(([k, f]) => [k, build(f).note]));
  assert.deepEqual(notes, {
    deployed: null, declined: null, kept_back: "Max: Pool tx/min 1.32 is below minTxPerMin 2", no_answer: null, not_asked: "The model declined the same pools 12 min ago",
    no_candidates: null, skipped: "Insufficient SOL (0.312 < 0.7)", failed: "Pre-check failed: Balance check failed: timeout",
  });
  assert.deepEqual([build(CASES.deployed).deployed_name, build(CASES.deployed).scanned, build(CASES.skipped).scanned, build(CASES.skipped).pools.length], ["AINN", 9, null, 0]);
});

test("pools: furthest first, each with the stage it stopped at", () => {
  assert.deepEqual(build(CASES.deployed).pools.map((p) => [p.name, p.stage, p.code, p.degen]), [
    ["AINN-SOL", "deployed", null, false], ["Max-SOL", "model", null, true], ["SOLC-SOL", "checks", "rug_signals", false],
    ["LATE-SOL", "entry", "ranked_out", true], ["DUST-SOL", "entry", "low_tvl", false], ["SLOW-SOL", "entry", "low_trades", false],
    // the first three rejects are the safety gates' (universe 9, 6 left): the drain guard's low TVL counts there
    ["JUP-USDC", "safety", "quote_not_sol", false], ["HELD-SOL", "safety", "position_open", false], ["DRY-SOL", "safety", "low_tvl", false],
  ]);
  assert.equal(build(CASES.kept_back).pools[0].name, "Max-SOL", "the pool the model wanted leads");
  const many = { ...CASES.declined, search: { ...search, all_filtered: Array.from({ length: 500 }, (_, i) => ({ name: `T${i}-SOL`, reason: "tx/min 0.97 < 2", pool_address: addr(100 + i) })) } };
  const x = build(many);
  assert.equal(x.pools.length, CYCLE_LIMITS.pools);
  assert.deepEqual(x.pools.slice(0, 3).map((p) => p.stage), ["model", "model", "checks"]);
  // an unknown reason is "other", with its text, at the stage it was found
  const y = build({ ...CASES.declined, search: { ...search, all_filtered: [{ name: "N-SOL", reason: "a brand new rule", pool_address: addr(9) }] } });
  assert.deepEqual(y.pools.at(-1), { name: "N-SOL", pool: addr(9), stage: "safety", code: "other", value: null, limit: null, reason: "a brand new rule", degen: false });
});

test("the outcome: what counts when several things happened", () => {
  const r = (f) => { const x = build(f); assert.deepEqual(cyclesProblems(docOf(x)), []); return [x.result, x.note]; };
  assert.deepEqual(r({ ...CASES.deployed, answer: undefined, failed: "The cycle stopped on an error: x" }), ["deployed", null]);
  assert.deepEqual(r({ ...asked, attempted: A.pool, answer: answered("", true) }), ["kept_back", "AINN: the deploy did not succeed"]);
  assert.deepEqual(r({ ...asked, refusal: () => ({ reason: "the price ran off", pool: A.pool }), answer: answered("x") }), ["kept_back", "AINN: the price ran off"]);
  assert.deepEqual(r({ ...asked, answer: answered("anything", true) }), ["no_answer", null]);
  assert.deepEqual(r({ ...asked, answer: answered("Max steps reached. Review logs for partial progress.") }), ["no_answer", null]);
  assert.deepEqual(r({ ...CASES.declined, failed: "a fault after the answer" }), ["declined", null]);
  assert.deepEqual(r({ ...searched, notAsked: { kind: "lone", reason: "token fees 12 SOL below minimum 30 SOL" }, passing: [c(A)] }), ["not_asked", "Only AINN passed, and it was left out: token fees 12 SOL below minimum 30 SOL"]);
  assert.equal(r({ ...searched, notAsked: { kind: "verdict_cache" } })[0], "not_asked");
  assert.deepEqual(r({ ...searched, notAsked: { kind: "preview_refused", refused: [B.pool], checks: new Map([[B.pool, { status: "refused", reason: "tx/min 1.1 < 2" }]]) } }),
    ["not_asked", "The deploy check would refuse 1 of 2, the rest were declined recently: Max: tx/min 1.1 < 2"]);
  assert.deepEqual(r({ search: { _error: "x" }, failed: "The pool search failed: 502" }), ["failed", "The pool search failed: 502"]);
  // stopped while the pools were being looked up
  const x = build({ search, failed: "The cycle stopped on an error: x" });
  assert.deepEqual([x.result, x.scanned, x.pools.filter((p) => p.stage === "checks").length], ["failed", 9, 3]);
});

test("no address, URL, host, key or model id gets into a note or a reason", () => {
  const dirty = `failed at https://rpc.example.com/?api-key=abcdef123456 for ${addr(5)} with claude-opus-5-6`;
  const x = build({ ...CASES.declined, filteredOut: [{ name: "x", reason: dirty }] }), y = build({ failed: dirty });
  for (const t of [x.pools.find((p) => p.stage === "checks").reason, y.note]) {
    assert.ok(t.startsWith("failed at"), t);
    assert.doesNotMatch(t, /https?:|example|abcdef|So1111|opus/);
  }
  assert.ok(build({ failed: "word ".repeat(200) }).note.length <= CYCLE_LIMITS.note);
});

// ── The document ──

const rig = (doc = { schema_version: 1, updated_at: null, cycles: [] }, limits) => {
  const x = { doc, at: T0, warned: [] };
  x.api = createScreeningCycles({ store: { get: () => x.doc, set: (d) => { x.doc = d; } }, now: () => x.at, warn: (t) => x.warned.push(t), ...(limits ? { limits } : {}) });
  return x;
};

test("newest first, within 96 cycles and 150 KB", () => {
  const x = rig();
  for (let i = 0; i < 120; i++) { x.at += 60_000; assert.equal(x.api.endCycle({ ...CASES.no_candidates, startedAt: x.at - 5000 }, `r${i}`), `r${i}`); }
  assert.equal(x.doc.cycles.length, CYCLE_LIMITS.cycles);
  assert.deepEqual(cyclesProblems(x.doc), []);
  const big = { ...CASES.declined, search: { ...search, all_filtered: Array.from({ length: 60 }, (_, i) => ({ name: `LONGNAME${i}-SOL`, reason: "tx/min 0.48 here, 1.56 token < 2", pool_address: addr(100 + i) })) } };
  for (let i = 0; i < 96; i++) { x.at += 60_000; x.api.endCycle({ ...big, startedAt: x.at - 5000 }); }
  assert.deepEqual(cyclesProblems(x.doc), []);
  assert.ok(x.doc.cycles.length >= 12 && x.doc.cycles.length < 96, `${x.doc.cycles.length} full cycles fit`);
  assert.deepEqual(x.warned, []);
});

test("the same skip again is one entry with a count; anything between them ends it", () => {
  const x = rig(), skip = (skipped) => { x.at += 60_000; x.api.endCycle({ startedAt: x.at - 100, skipped }); };
  skip("Insufficient SOL (0.312 < 0.7)"); const first = x.doc.cycles[0];
  skip("Insufficient SOL (0.298 < 0.7)"); skip("Insufficient SOL (1.5 < 12)");
  assert.equal(x.doc.cycles.length, 1);
  assert.deepEqual(x.doc.cycles[0], { ...first, ended_at: new Date(x.at).toISOString(), note: "Insufficient SOL (1.5 < 12)", repeats: 3 });
  skip("Max positions reached (3/3)"); skip("Insufficient SOL (0.3 < 0.7)");
  assert.deepEqual(x.doc.cycles.map((k) => k.repeats), [1, 1, 3]);
  x.at += 1000; x.api.endCycle({ ...CASES.failed }); x.at += 1000; x.api.endCycle({ ...CASES.failed });
  assert.equal(x.doc.cycles.length, 5, "only skips are counted together");
  assert.deepEqual(cyclesProblems(x.doc), []);
});

test("whatever is wrong, the report comes back and nothing is thrown", () => {
  const hostile = new Proxy({}, { get() { throw new Error("no"); } });
  const odd = [null, undefined, 7, "x", hostile, {}, { passing: [null, 3, {}, { pool: null }], all: [null, { pool: null }], filteredOut: "x", search: { all_filtered: [null, 1, {}], candidates: 5, stage_counts: 3, total_screened: "many" } },
    { startedAt: "never" }, { asked: true, refusal: () => { throw new Error("x"); } }, { deploy: { ok: true, pool: 5 } }, { attempted: "?", deploy: null }, { notAsked: { kind: "preview_refused" }, passing: [c(A)] }, { skipped: Symbol("x") }];
  for (const f of odd) { const x = rig(); assert.equal(x.api.endCycle(f, "report"), "report"); if (x.doc.cycles.length) assert.deepEqual(cyclesProblems(x.doc), []); }
  for (const doc of [null, 5, { cycles: "x" }, { cycles: [null, 4] }]) { const x = rig(doc); x.api.endCycle(CASES.declined); assert.deepEqual(cyclesProblems(x.doc), []); }
  const broken = createScreeningCycles({ store: { get() { throw new Error("not initialised"); }, set() {} }, warn: () => { throw new Error("disk full"); } });
  assert.equal(broken.endCycle(CASES.declined, "report"), "report");
  const x = rig(); x.api.endCycle(null); x.api.endCycle(null);
  assert.equal(x.warned.length, 1, "one line per 10 minutes");
});

test("the facts are only read", () => {
  const f = structuredClone({ ...CASES.declined, refusal: undefined });
  const before = structuredClone(f);
  rig().api.endCycle(f);
  assert.deepEqual(f, before);
});

// ── Wiring ──

test("index.js: every way out of a cycle that started records it once, after the flag is released", () => {
  for (const src of [read("index.js"), indexSource()]) {
    const body = src.slice(src.indexOf("export async function runScreeningCycle("), src.indexOf("\n}\n", src.indexOf("export async function runScreeningCycle(")));
    const started = body.slice(body.indexOf("_screeningBusy = true;"));
    const main = started.indexOf("\n  try {\n    // First in the main try");
    assert.ok(main > 0);
    const pre = started.slice(0, main), rest = started.slice(main);
    // before the main try there is no finally: each return hands the report through endCycle, the release first
    const returns = [...pre.matchAll(/\n *return ([^\n]+)/g)].map((m) => m[1]);
    assert.deepEqual(returns, Array(4).fill("endCycle(cycle, screenReport);"));
    assert.equal(pre.match(/releaseScreeningBusy\(\);\n +return endCycle\(/g).length, 3);
    assert.match(pre, /releaseScreeningBusy\(\); \/\/[^\n]*\n {4}\}\n {4}return endCycle\(cycle, screenReport\);/);
    // the main part: only its finally records
    assert.equal(rest.match(/endCycle\(/g).length, 1);
    assert.match(rest, /\n {2}\} finally \{\n {4}releaseScreeningBusy\(\);\n {4}endCycle\(cycle\);/);
    // every early return of the main part said why
    const early = rest.slice(0, rest.indexOf("\n  } catch (error) {"));
    const blocks = early.split(/\n *return (?:screenReport|msg);/);
    assert.equal(blocks.length, 9);
    blocks.slice(0, -1).forEach((b, i) => assert.match(b, i === 2 ? /passing\.length === 0/ : /cycle\.(?:skipped|failed|notAsked) = /, `early return ${i + 1}`));
    assert.match(rest, /\} catch \(error\) \{\n {4}cycle\.failed = /);
    // the refusals before the flag record nothing
    assert.doesNotMatch(body.slice(0, body.indexOf("_screeningBusy = true;")), /endCycle/);
    // the facts are written, never read, by the cycle
    assert.doesNotMatch(started.replace(/Object\.assign\(cycle, \{|endCycle\(cycle\b/g, "").replace(/\bcycle\.\w+ (?:\?\?)?= /g, ""), /\bcycle\.\w/);
  }
});

test("no model, rule or tool can reach the document", () => {
  const users = ["", "tools", "db"].flatMap((d) => fs.readdirSync(path.join(ROOT, d)).filter((f) => f.endsWith(".js")).map((f) => path.join(d, f)))
    .filter((f) => f !== "screening-cycles.js" && /screening-cycles/.test(read(f)));
  assert.deepEqual(users, ["index.js"]);
  assert.match(read("index.js"), /^import \{ endCycle \} from "\.\/screening-cycles\.js";/m);
  assert.match(read(".gitignore"), /^screening-cycles\.json$/m);
});
