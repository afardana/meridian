/**
 * screening-cycles.js — what became of each pool in every screening cycle, for the dashboard (2026-12-31).
 *
 * One kv document, "screening-cycles" (contract: meridian-dashboard docs/plans/screening-cycles-contract.md;
 * cyclesProblems below checks it). RECORD ONLY: no rule, prompt or tool result reads it. runScreeningCycle
 * (index.js) puts plain facts on an object as it goes and hands it over once, after the screening flag is
 * released. endCycle is synchronous, bounded and never throws, so a fault here cannot reach a cycle.
 *
 * The bot's reason texts are read back, not changed: a new reject text in tools/screening.js or index.js needs a
 * line in REASONS (test/screening-cycles.test.js fails for one it does not know).
 */
import { randomBytes } from "node:crypto";
import { makeDocStore } from "./db/doc-store.js";
import { cleanText, reportReason } from "./llm-decision-feed.js";
import { log } from "./logger.js";
import { dataPath } from "./repo-root.js";
import { isAddressShaped } from "./tool-args.js";

export const CYCLE_LIMITS = Object.freeze({ cycles: 96, bytes: 280_000, pools: 40, note: 200, name: 40, reason: 160 });
export const RESULTS = Object.freeze(["deployed", "declined", "kept_back", "no_answer", "not_asked", "no_candidates", "skipped", "failed"]);
export const STAGES = Object.freeze(["safety", "entry", "checks", "model", "deployed"]);
const LOG_EVERY_MS = 10 * 60_000;

// ── Reasons ──────────────────────────────────────────────────────────────────

const N = "([-−+]?\\d+(?:\\.\\d+)?)";
const rx = (s) => new RegExp(s.replaceAll("#", N), "i");
/** [text, stage, code, figures]. `figures`: which groups are value and limit (default 1 and 2; null: the text compares none). */
const REASONS = [
  // applyRankSafetyGates
  [rx("^quote token "), "safety", "quote_not_sol", null],
  [rx("^blacklisted token"), "safety", "blacklisted", null],
  [rx("^blocked deployer"), "safety", "blocked_deployer", null],
  [rx("^already have an open position in this pool"), "safety", "position_open", null],
  [rx("^already holding this base token"), "safety", "token_held", null],
  [rx("^pool cooldown"), "safety", "pool_cooldown", null],
  [rx("^token cooldown"), "safety", "token_cooldown", null],
  [rx("^post-stop cooldown: .*? # ?h ago \\(# h rule\\)"), "safety", "post_stop_cooldown"],
  [rx("^volatility .* unusable"), "safety", "volatility_unusable", null],
  [rx("^TVL drain"), "safety", "tvl_drain", null],
  [rx("^tvl above maxTvl"), "safety", "tvl_too_high", null],
  [rx("^(?:blocked )?launchpad"), "safety", "launchpad", null],
  // admitByFeeRate
  [rx("^TVL \\$# below the # rug floor"), "entry", "low_tvl"], // the drain guard says the same: see buildCycle
  [rx("^TVL \\$# below minTvl \\$#"), "entry", "tvl_under_minimum"],
  [rx("^critical token warnings"), "entry", "other", null],
  [rx("^high single ownership"), "entry", "other", null],
  [rx("^holders # < #"), "entry", "other"],
  [rx("^mcap \\$# outside #–#"), "entry", "other", "range"],
  [rx("^bin step # outside #–#"), "entry", "bin_step", "range"],
  [rx("^DLMM Pro: price step # % > # %"), "entry", "bin_step"],
  [rx("^DLMM Pro: "), "entry", "other", null],
  [rx("^window dump #% ≤ #%"), "entry", "price_falling"],
  [rx("^volume/TVL # < #"), "entry", "low_volume"],
  [rx("^volume/TVL "), "entry", "low_volume", null],
  [rx("^tx/min # here, # token: under the # "), "entry", "low_trades", [1, 3]],
  [rx("^tx/min # here, # token < #"), "entry", "low_trades", [2, 3]],
  [rx("^tx/min # < #"), "entry", "low_trades"],
  [rx("^tx/min "), "entry", "low_trades", null],
  [rx("^same base token as a higher-fee pool \\(# % over # %\\)"), "entry", "other_pool_chosen", [2, 1]],
  [rx("^same base token as "), "entry", "other_pool_chosen", null],
  [rx("^ranked \\D# by fee rate .*top # admitted"), "entry", "ranked_out"],
  // the gates behind admission
  [rx("^PVP hard filter"), "entry", "symbol_rival", null],
  [rx("^pump gate: .*?#% ≥ #%"), "entry", "pump_gate"],
  [rx("^pump gate"), "entry", "pump_gate", null],
  [rx("^re-entry gate"), "entry", "reentry_gate", null],
  // the cycle's own checks
  [rx("^rug filter: .*?=#>#"), "checks", "rug_signals"],
  [rx("^rug filter"), "checks", "rug_signals", null],
  [rx("^CRI filter: CRI # > #"), "checks", "rug_signals"],
  [rx("^CRI filter"), "checks", "rug_signals", null],
];

const number = (v) => { const n = v == null || v === "" ? NaN : Number(String(v).replace("−", "-")); return Number.isFinite(n) ? n : null; };

/** A reject text → { stage, code, value, limit }. Unknown: code "other", stage null (the caller knows where it was). */
export function classifyReason(reason) {
  const text = String(reason ?? "").trim().slice(0, 600);
  for (const [re, stage, code, figures = [1, 2]] of REASONS) {
    const m = re.exec(text);
    if (!m) continue;
    let value = null, limit = null;
    if (figures === "range") {
      value = number(m[1]);
      limit = value > number(m[3]) ? number(m[3]) : number(m[2]); // the end that was passed
    } else if (figures) [value, limit] = figures.map((i) => number(m[i]));
    if (value == null || limit == null) value = limit = null;
    return { stage, code, value, limit };
  }
  return { stage: null, code: "other", value: null, limit: null };
}

// ── One cycle ────────────────────────────────────────────────────────────────

const list = (v) => (Array.isArray(v) ? v.filter((x) => x && typeof x === "object") : []);
const iso = (v) => { const d = new Date(v); return Number.isFinite(d.getTime()) ? d.toISOString() : null; };
const plainName = (v) => String(v ?? "").replace(/-SOL$/i, "").trim();
const minutes = (ms) => (Number.isFinite(ms) ? `${Math.round(ms / 60_000)} min ago` : "recently");

/** Why the model was not asked although pools passed: one sentence. */
function notAskedNote(n, passing) {
  const names = passing.map((c) => plainName(c.pool?.name)).filter(Boolean).join(", ");
  if (n.kind === "lone") return `Only ${names || "one pool"} passed, and it was left out: ${n.reason}`;
  if (n.kind === "declined_set") return `The model declined the same pools ${minutes(n.declined?.ageMs)}`;
  if (n.kind === "verdict_cache") return "The model declined these pools recently and their figures have not changed much";
  if (n.kind === "preview_refused") {
    const why = passing.filter((c) => Array.isArray(n.refused) && n.refused.includes(c.pool?.pool))
      .map((c) => `${plainName(c.pool?.name)}: ${n.checks?.get?.(c.pool.pool)?.reason ?? "no fresh reading"}`);
    return `The deploy check would refuse ${why.length} of ${passing.length}${why.length < passing.length ? ", the rest were declined recently" : ""}: ${why.join("; ")}`;
  }
  return "The model was not asked";
}

/** What the cycle came to. The order matters: a deploy stays a deploy whatever failed after it. */
function resultOf(f, passing) {
  const refusal = f.refusal?.() ?? null;
  if (f.deploy?.ok) return { result: "deployed", note: null, pool: f.deploy.pool };
  if (f.attempted || f.deploy || refusal) {
    const pool = f.deploy?.pool ?? refusal?.pool ?? f.attempted ?? null;
    const r = f.deploy?.result;
    const why = refusal?.reason ?? r?.reason ?? r?.error ?? r?.message ?? "the deploy did not succeed";
    const name = plainName(passing.find((c) => c.pool?.pool === pool)?.pool?.name);
    return { result: "kept_back", note: `${name ? `${name}: ` : ""}${why}`, pool };
  }
  if (f.skipped) return { result: "skipped", note: f.skipped };
  // Every provider failing is an exception out of the model loop, or one of agent.js's own texts.
  if (f.asked && (!f.answer || f.answer.failed || !reportReason(f.answer.content))) return { result: "no_answer", note: null };
  if (f.answer) return { result: "declined", note: null };
  if (f.failed) return { result: "failed", note: f.failed };
  if (f.notAsked) return { result: "not_asked", note: notAskedNote(f.notAsked, passing) };
  if (Array.isArray(f.passing) && !f.passing.length) return { result: "no_candidates", note: null };
  return { result: "failed", note: "The cycle ended without a result" };
}

// Inside one stage: what went further comes first, so the cut at 40 pools drops the least telling ones.
const LATE = ["reentry_gate", "pump_gate", "symbol_rival", "ranked_out", "other_pool_chosen"];
const depth = (r) => STAGES.indexOf(r.stage) * 10 + (LATE.includes(r.code) ? LATE.length - LATE.indexOf(r.code) : 0);

/**
 * The contract's Cycle from the facts runScreeningCycle left:
 *   startedAt; skipped / failed (text); search (getTopCandidates' result); all, passing ({ pool }), filteredOut
 *   ({ name, reason }, one per pool of `all` that did not pass, in order); notAsked { kind, … }; asked (true from the
 *   question on), answer { content, failed }; attempted (address), deploy { pool, result, ok } (the FIRST call: a second
 *   one is only refused), refusal() → { reason, pool } | null.
 */
export function buildCycle(f, { now = Date.now(), id = `s_${now.toString(36)}_${randomBytes(3).toString("hex")}` } = {}) {
  const line = (v, max) => cleanText(v, max);
  const passing = list(f.passing), search = f.search && !f.search._error ? f.search : null;
  const { result, note, pool: wanted } = resultOf(f, passing);

  const rows = [];
  const add = (stage, p, reason = null, why = null) => rows.push({ stage, pool: p?.pool ?? p?.pool_address ?? null, name: p?.name, degen: p?._degenLane === true, reason, code: null, value: null, limit: null, ...why, ...(stage ? { stage } : {}) });
  for (const { pool } of passing) add(result === "deployed" && pool?.pool === wanted ? "deployed" : "model", pool);
  const out = list(f.filteredOut);
  const known = Array.isArray(f.passing);
  const admitted = f.all ? list(f.all).map((c) => c.pool) : list(search?.candidates);
  const stopped = admitted.filter((p) => !passing.some((c) => c.pool === p));
  stopped.forEach((p, i) => {
    const reason = known ? out[i]?.reason ?? null : "the cycle stopped before its pool checks were done";
    add("checks", p, reason, classifyReason(reason));
  });
  // The first rejects are the safety gates' (one per pool): the drain guard and the entry rules share a text.
  const counts = search?.stage_counts, safety = Number(counts?.universe) - Number(counts?.safety);
  list(search?.all_filtered).forEach((r, i) => {
    const why = classifyReason(r.reason);
    const stage = why.code === "low_tvl" || !why.stage ? (i < safety ? "safety" : "entry") : why.stage;
    add(stage, { pool: r.pool_address, name: r.name, _degenLane: r._candidate?._degenLane }, r.reason, why);
  });

  const seen = new Set();
  const pools = rows.map((r, i) => ({ r, i })).sort((a, b) => (b.r.pool === wanted && !!wanted) - (a.r.pool === wanted && !!wanted) || depth(b.r) - depth(a.r) || a.i - b.i)
    .map(({ r }) => r).filter((r) => !r.pool || (!seen.has(r.pool) && seen.add(r.pool))).slice(0, CYCLE_LIMITS.pools)
    .map((r) => ({
      name: line(r.name, CYCLE_LIMITS.name) ?? "?", pool: isAddressShaped(r.pool) ? r.pool : null, stage: r.stage, code: r.code,
      value: r.value, limit: r.limit, reason: r.code ? line(r.reason, CYCLE_LIMITS.reason) : null, degen: r.degen,
    }));
  const scanned = search ? number(search.total_screened) : null;
  const deployed = result === "deployed" ? passing.find((c) => c.pool?.pool === wanted)?.pool?.name ?? f.deploy.result?.pool_name : null;
  return {
    id, started_at: iso(f.startedAt ?? now) ?? iso(now), ended_at: iso(now), scanned, result,
    note: note == null ? null : line(note, CYCLE_LIMITS.note) ?? "No detail recorded", deployed_name: deployed ? line(plainName(deployed), CYCLE_LIMITS.name) : null, repeats: 1, pools,
  };
}

// ── The document ─────────────────────────────────────────────────────────────

const emptyDoc = () => ({ schema_version: 1, updated_at: null, cycles: [] });
const withoutFigures = (s) => String(s ?? "").replace(/[-−+]?\d+(?:[.,]\d+)*/g, "#");

/** deps: { store (get / set), now, warn }. endCycle(facts, report) → report, always. */
export function createScreeningCycles({ store, now = Date.now, warn = (t) => log("screening_cycles", t), limits = CYCLE_LIMITS }) {
  let lastWarn = -Infinity;
  const sizes = new WeakMap();
  const sizeOf = (c) => { let n = sizes.get(c); if (n == null) sizes.set(c, n = Buffer.byteLength(JSON.stringify(c)) + 1); return n; };

  function put(cycle) {
    const before = list(store.get()?.cycles), last = before[0];
    let cycles;
    // Stopped before the search for the same reason again: one entry with a count, its note the latest one.
    if (cycle.result === "skipped" && last?.result === "skipped" && withoutFigures(last.note) === withoutFigures(cycle.note)) {
      cycles = [{ ...last, ended_at: cycle.ended_at, note: cycle.note, repeats: (number(last.repeats) ?? 1) + 1 }, ...before.slice(1)];
    } else cycles = [cycle, ...before];
    let keep = 0, bytes = 200;
    while (keep < cycles.length && keep < limits.cycles && (bytes += sizeOf(cycles[keep])) <= limits.bytes) keep++;
    store.set({ schema_version: 1, updated_at: cycle.ended_at, cycles: cycles.slice(0, keep) });
  }

  function endCycle(facts, report) {
    try { put(buildCycle(facts, { now: now() })); } catch (e) {
      try {
        if (now() - lastWarn >= LOG_EVERY_MS) { lastWarn = now(); warn(`[SCREENING_CYCLES] cycle not recorded: ${String(e?.name || "error")} (screening is not affected)`); }
      } catch { /* nothing left to do */ }
    }
    return report;
  }
  return { endCycle };
}

const CYCLE_KEYS = ["id", "started_at", "ended_at", "scanned", "result", "note", "deployed_name", "repeats", "pools"];
const POOL_KEYS = ["name", "pool", "stage", "code", "value", "limit", "reason", "degen"];
/** The contract, for tests: what is wrong with `doc`, [] when nothing is. */
export function cyclesProblems(doc) {
  const out = [];
  const is = (ok, what) => { if (!ok) out.push(what); };
  const text = (v, max) => v === null || (typeof v === "string" && v.length > 0 && Array.from(v).length <= max);
  const figure = (v) => v === null || Number.isFinite(v);
  const time = (v) => typeof v === "string" && iso(v) === v;
  is(doc?.schema_version === 1 && time(doc.updated_at), "head");
  if (!Array.isArray(doc?.cycles)) return [...out, "cycles"];
  is(doc.cycles.length <= CYCLE_LIMITS.cycles && Buffer.byteLength(JSON.stringify(doc)) <= CYCLE_LIMITS.bytes, "too large");
  is(new Set(doc.cycles.map((c) => c.id)).size === doc.cycles.length, "ids repeat");
  is(doc.cycles.every((c, i) => !i || c.ended_at <= doc.cycles[i - 1].ended_at), "not newest first");
  doc.cycles.forEach((c, i) => {
    const at = (ok, field) => is(ok, `cycles[${i}].${field}`);
    at(JSON.stringify(Object.keys(c)) === JSON.stringify(CYCLE_KEYS), "keys");
    at(typeof c.id === "string" && !!c.id, "id"); at(time(c.started_at) && time(c.ended_at) && c.started_at <= c.ended_at, "times");
    at(figure(c.scanned), "scanned"); at(RESULTS.includes(c.result), "result"); at(Number.isInteger(c.repeats) && c.repeats >= 1, "repeats");
    at(text(c.note, CYCLE_LIMITS.note) && (c.note === null) === !["skipped", "not_asked", "kept_back", "failed"].includes(c.result), "note");
    at(text(c.deployed_name, CYCLE_LIMITS.name) && (c.deployed_name === null || c.result === "deployed"), "deployed_name");
    at(Array.isArray(c.pools) && c.pools.length <= CYCLE_LIMITS.pools && c.pools.every((p) => JSON.stringify(Object.keys(p)) === JSON.stringify(POOL_KEYS)
      && !!p.name && text(p.name, CYCLE_LIMITS.name) && (p.pool === null || isAddressShaped(p.pool)) && STAGES.includes(p.stage) && (p.code === null || typeof p.code === "string")
      && (p.code === null) === ["model", "deployed"].includes(p.stage) && figure(p.value) && figure(p.limit) && (p.value === null) === (p.limit === null)
      && text(p.reason, CYCLE_LIMITS.reason) && typeof p.degen === "boolean"), "pools");
  });
  return out;
}

const _cycles = createScreeningCycles({ store: makeDocStore("screening-cycles", dataPath("screening-cycles.json"), emptyDoc) });
/** Record a finished cycle and hand `report` back. Never throws. */
export const endCycle = _cycles.endCycle;
