/**
 * decision-outcomes.js — how the bot's own earlier deploy decisions ended, for the screener's question (2026-12-30;
 * llm.decisionOutcomesMode off | shadow | on, shown only while llm.contextSnapshotMode is on).
 *
 * Pure: reads the lists it is given (performance records, the decision feed's entries, open positions, screening
 * snapshots); no request, no store. Result = 100 × pnl_sol_net / amount_sol, after all costs (never a *_usd field,
 * which may hold SOL). The operator's positions are not in it. The headline counts EVERY deploy the bot opened: leaving
 * out those the operator later touched would flatter the record (they hold some of the worst losses); how many
 * those are and the figures without them follow. Earlier reasons are not quoted: a model would read its own
 * sales pitch. Figures with their count, no advice. (Harvests: recentre-history.js.)
 */
import { ageText, figure, pct, safeName, usdShort } from "./env-snapshot.js";
import { exitFamilyOf } from "./exit-family.js";
import { POST_STOP_FAMILIES } from "./post-stop-cooldown.js";
import { modeFor } from "./rule-mode.js";

export const decisionOutcomesMode = (raw) => modeFor("decisionOutcomesMode", raw);

export const OWN_LAST = 50, OWN_DAYS = 60, TOKEN_DAYS = 30, SPLIT_MIN = 15, SHOWN = 3;
const DAY_MS = 86_400_000, SNAP_NEAR_MS = 10 * 60_000, SAME_MS = 2 * 60_000;

const num = (v) => (v == null || v === "" || typeof v === "boolean" || !Number.isFinite(Number(v)) ? null : Number(v));
const list = (v) => (Array.isArray(v) ? v : []);
const byChat = (e) => list(e?.facts).some((f) => f?.label === "Asked by" && f.value === "operator chat");

/** Rules that end a losing position: the result is the decision's, whatever the operator did before. */
const STOPS = new Set([...POST_STOP_FAMILIES, "hold_limit", "tvl_floor"]);

/** What the operator did to a bot position, or null: then the result is not the bot's alone. */
export function operatorHand(r, asked = false) {
  if (asked) return "opened on the operator's order";
  if (STOPS.has(exitFamilyOf(r))) return null;
  const by = ["manual", "external"].includes(exitFamilyOf(r)) ? "closed by the operator" : null;
  const also = r.was_held === true ? "put on HOLD by the operator" : num(r.rebalance_count) > 0 ? "re-ranged by the operator" : num(r.capital_rebase?.count) > 0 ? "capital changed by the operator" : null;
  return [also, by].filter(Boolean).join(", ") || null;
}

/** Closed bot deploys, newest first: { pool, mint, position, closed, opened, minutes, net_pct, sol, low, family, recentred, hand }. */
export function closedDeploys(records, { isOperator, feed = [], now = Date.now(), days = OWN_DAYS }) {
  const asked = new Set(list(feed).filter((e) => e?.kind === "deploy" && e.position && byChat(e)).map((e) => e.position));
  const out = [];
  for (const r of list(records)) {
    const closed = Date.parse(r?.recorded_at ?? "");
    if (!Number.isFinite(closed) || closed > now || now - closed > days * DAY_MS) continue;
    if (r.rebalance_leg === true || exitFamilyOf(r) === "rebalance_leg" || isOperator(r)) continue;
    const net = num(r.pnl_sol_net), sol = num(r.amount_sol), minutes = num(r.minutes_held);
    out.push({
      pool: r.pool, mint: r.base_mint ?? null, position: r.position, closed, opened: minutes == null ? closed : closed - minutes * 60_000, minutes,
      net_pct: net == null || !(sol > 0) ? null : (100 * net) / sol, sol, low: r.low_conviction === true, family: exitFamilyOf(r), recentred: num(r.straddle_count) > 0, hand: operatorHand(r, asked.has(r.position)),
    });
  }
  return out.sort((a, b) => b.closed - a.closed);
}

function summary(rows) {
  const v = rows.map((r) => r.net_pct).sort((a, b) => a - b), n = v.length, mid = n >> 1;
  return n ? { n, median: n % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2, mean: v.reduce((s, x) => s + x, 0) / n, bad: v.filter((x) => x <= -10).length } : { n };
}
const stats = (rows) => { const s = summary(rows); return `median ${pct(s.median)}, mean ${pct(s.mean)}, ${s.bad} of ${s.n} at -10% or worse`; };
const short = (rows) => { const s = summary(rows); return `${s.n}, mean ${pct(s.mean)}, ${s.bad} at -10% or worse`; };
const counted = (rows) => rows.filter((r) => r.net_pct != null);
/** The same figures without the positions the operator stepped in on; "" when there are none. */
function without(rows) {
  const left = rows.filter((r) => !r.hand), n = rows.length - left.length;
  return !n ? "" : `; the operator stepped in on ${n} of them${left.length ? `, without ${n === 1 ? "it" : "those"}: ${stats(left)}` : ""}`;
}

/** One line over the last closed deploys, whatever the token. */
export function calibrationLine(rows) {
  const last = counted(rows).slice(0, OWN_LAST);
  if (!last.length) return `the bot's closed deploys, ${OWN_DAYS} days: none on record`;
  const re = last.filter((r) => r.recentred), rest = last.filter((r) => !r.recentred), low = last.filter((r) => r.low), full = last.filter((r) => !r.low);
  const parts = [
    re.length && rest.length ? `re-centred at a harvest: ${short(re)}; all others: ${short(rest)}` : null,
    low.length >= SPLIT_MIN && full.length >= SPLIT_MIN ? `full conviction: ${short(full)}; low: ${short(low)}` : null,
  ].filter(Boolean).map((p) => ` | ${p}`).join("");
  return `the bot's last ${last.length} closed deploys (every one it opened, all tokens; result after all costs in % of capital): ${stats(last)}${without(last)}${parts}. Small samples prove nothing: one result, or a handful on one token, does not tell how the next one ends.`;
}

/** For the log: all bot deploys of the window, so that shadow can be graded. */
export function gradeText(rows) {
  const all = counted(rows);
  return all.length ? `all bot deploys closed in ${OWN_DAYS} days: n ${all.length}, ${stats(all)}${without(all)}` : `no bot deploy closed in ${OWN_DAYS} days`;
}

/** "$2.11M" (the feed's own rounding) → 2110000. */
const dollars = (s) => { const m = /^\$([\d.,]+)([KM])?$/.exec(String(s ?? "").trim()); const n = m ? num(m[1].replace(/,/g, "")) : null; return n == null ? null : n * ({ K: 1e3, M: 1e6 }[m[2]] ?? 1); };

/** The pool's market cap at a decision, from what was stored then; null = not stored. */
function capThen(e, pool, { snaps, last }) {
  if (last?.figures?.mcap > 0 && Math.abs(last.at - e.at) <= SAME_MS) return last.figures.mcap;
  const near = list(snaps).map((s) => ({ off: Math.abs(Date.parse(s?.ts ?? "") - e.at), mcap: num(s?.mcap) })).filter((s) => s.off <= SNAP_NEAR_MS && s.mcap > 0).sort((a, b) => a.off - b.off)[0];
  return near?.mcap ?? (e.about === pool ? dollars(list(e.facts).find((f) => f?.label === "Market cap")?.value) : null);
}

/**
 * The bot's earlier decisions on this pool or, where the stores know the token, another pool of it; newest first.
 * `feed` = llm-decisions entries, `open` = tracked bot positions, `last` = the dossier's memory of this pool.
 */
export function decisionsOn({ pool, mint, deploys, feed = [], open = [], isOperator, now = Date.now() }) {
  const mints = new Map([...deploys, ...open.map((r) => ({ pool: r.pool, mint: r.base_mint }))].filter((x) => x.pool && x.mint).map((x) => [x.pool, x.mint]));
  const here = (p) => p === pool || (!!mint && mints.get(p) === mint);
  const entries = list(feed).filter((e) => e?.kind === "deploy").map((e) => ({ ...e, at: Date.parse(e.at), about: e.pool })).filter((e) => Number.isFinite(e.at) && e.at <= now && now - e.at <= TOKEN_DAYS * DAY_MS);
  const said = new Map(entries.filter((e) => e.position).map((e) => [e.position, e.at]));
  const out = deploys.filter((r) => r.pool === pool || (mint && r.mint === mint)).filter((r) => now - r.closed <= TOKEN_DAYS * DAY_MS)
    .map((r) => ({ what: "closed", at: said.get(r.position) ?? r.opened, pool: r.pool, r }));
  for (const r of open) {
    if (!here(r.pool) || isOperator(r)) continue;
    const at = said.get(r.position) ?? Date.parse(r.deployed_at ?? "");
    if (at <= now) out.push({ what: "open", at, pool: r.pool, held: r.hold_mode === true, sol: num(r.amount_sol) });
  }
  for (const e of entries) {
    if (byChat(e) || e.decided_by !== "model") continue;
    if (e.action === "refused" && here(e.pool)) out.push({ what: "refused", at: e.at, pool: e.pool });
    const seen = list(e.candidates).filter((c) => c?.chosen !== true && here(c?.pool));
    const c = seen.find((x) => x.pool === pool) ?? seen[0];
    // A pool the bot's own deploy check had refused was not the model's to take: no choice, and no price told.
    if (c?.check === "refused") { if (["declined", "deployed", "refused"].includes(e.action)) out.push({ what: "check", at: e.at, pool: c.pool }); }
    else if (c && e.action === "declined") out.push({ what: "declined", at: e.at, pool: c.pool, e });
    else if (c && ["deployed", "refused"].includes(e.action) && !here(e.pool)) out.push({ what: "passed", at: e.at, pool: c.pool, e, other: e.pair });
  }
  out.sort((a, b) => b.at - a.at);
  // The same pool declined, or refused by the check, again and again is one line with a count.
  return out.reduce((acc, d) => { const p = acc.at(-1); if (["declined", "check"].includes(d.what) && p?.what === d.what && p.pool === d.pool) p.times = (p.times ?? 1) + 1; else acc.push({ ...d }); return acc; }, []);
}

function decisionText(d, { pool, mcap, snaps, last, now }) {
  const where = d.pool === pool ? "this pool" : "another pool of it";
  const when = `${ageText(now - d.at)} ago`;
  const size = (sol) => (sol > 0 ? ` ◎${figure(sol, 2)}` : "");
  if (d.what === "closed") {
    const { r } = d;
    const held = r.minutes == null ? "" : ` after ${ageText(r.minutes * 60_000)}`;
    return `${when}: deployed${size(r.sol)}${r.low ? " at low conviction" : ""} into ${where}, closed${held}: ${r.net_pct == null ? "result not recorded" : `${pct(r.net_pct)} net`}, ${r.hand ? `${r.hand} (not the bot's result alone)` : r.family.replace(/_/g, " ")}`;
  }
  if (d.what === "open") return `${when}: deployed${size(d.sol)} into ${where}, still open${d.held ? ", put on HOLD by the operator" : ""}`;
  if (d.what === "refused") return `${when}: called a deploy into ${where}, nothing was opened`;
  const again = d.times > 1 ? ` (${d.times} times in a row, this the latest)` : "";
  if (d.what === "check") return `${when}: the bot's own deploy check refused ${where}, there was no choice to make${again}`;
  const then = d.pool === pool ? capThen(d.e, pool, { snaps, last }) : null, cur = num(mcap);
  const since = then > 0 && cur > 0 ? `its market cap went from ${usdShort(then)} to ${usdShort(cur)} in the ${ageText(now - d.at)} since (${pct((cur / then - 1) * 100, 0)})` : "the price change since is not known";
  if (d.what === "passed" && !(then > 0 && cur > 0)) return null; // says nothing about how the choice turned out
  return `${when}: ${d.what === "passed" ? `took ${safeName(d.other)} instead of ${where}` : `declined ${where}${again}`}; ${since}`;
}

/** The lines of one candidate. */
export function outcomeLines({ pool, mint = null, mcap = null, deploys, feed, open, snaps, last, isOperator, now = Date.now() }) {
  const all = decisionsOn({ pool, mint, deploys, feed, open, isOperator, now });
  if (!all.length) return ["the bot's earlier decisions on this token: none on record"];
  const closed = counted(all.filter((d) => d.what === "closed").map((d) => d.r)), here = closed.filter((r) => r.pool === pool).length;
  return [
    `the bot's earlier decisions on this token: ${closed.length ? `${closed.length} closed deploy${closed.length === 1 ? "" : "s"} in ${TOKEN_DAYS} days (${here} in this pool), ${stats(closed)}${without(closed)}` : "no closed deploy"}`,
    ...all.map((d) => decisionText(d, { pool, mcap, snaps, last, now })).filter(Boolean).slice(0, SHOWN).map((t) => `- ${t}`),
  ];
}

/** The outcomes as a part of the cycle's context (candidate-dossier.js assembleContext). `read()` → { records, feed, open, rejected }. */
export function outcomesPart(mode, { read, isOperator, lastOf = () => null, now = Date.now() }) {
  if (mode === "off") return null;
  const { records, feed, open, rejected } = read();
  const deploys = closedDeploys(records, { isOperator, feed, now });
  return {
    name: "own decisions", mode, note: calibrationLine(deploys), grade: gradeText(deploys),
    lines: (c) => outcomeLines({ pool: c.pool.pool, mint: c.pool.base?.mint, mcap: c.pool.mcap, deploys, feed, open: list(open), snaps: rejected?.[c.pool.pool]?.snaps, last: lastOf(c.pool.pool), isOperator, now }),
    status: () => ({ status: "ok" }),
  };
}
