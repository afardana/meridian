/**
 * env-snapshot.js — the bot's situation as every model role reads it (2026-12-29, plan "agent gets full context").
 *
 * Pure: buildEnvSnapshot() turns injected getters into one object with an id, renderSnapshot() turns that into
 * text, contextManifest() says which parts of a question are present, stale or missing. The live getters are in
 * env-readers.js. Code decides what is STALE or unknown, never the model. Facts only: no advice, no outcome
 * statistics, no address, no URL, no free text (names strangers chose are reduced to letters and digits).
 */
import { createHash } from "node:crypto";
import { fmtWib, wibParts } from "./wib-time.js";

export const CONTEXT_MODES = Object.freeze(["off", "shadow", "on"]);
/** llm.contextSnapshotMode: anything but the exact words shadow / on is off. */
export const contextMode = (raw) => (raw === "shadow" || raw === "on" ? raw : "off");

export const STALE_MS = Object.freeze({ wallet: 120_000, positions: 60_000, prices: 5 * 60_000 });
const MAX_POSITIONS = 6;
const LAST_CLOSES = 2;
const DAY_MS = 86_400_000;

// ── Text helpers ─────────────────────────────────────────────────────────────
const finite = (v) => (v == null || v === "" || typeof v === "boolean" || !Number.isFinite(Number(v)) ? null : Number(v));
const trimZeros = (s) => (s.includes(".") && !s.includes("e") ? s.replace(/\.?0+$/, "") : s);
/** A figure with at most `d` decimals, "?" when unknown; an absurd one stays short. */
export function figure(v, d = 2) {
  const n = finite(v);
  if (n == null) return "?";
  if (Math.abs(n) >= 1e9) return n.toExponential(2);
  const s = trimZeros(n.toFixed(d));
  return s === "-0" ? "0" : s;
}
export const signed = (v, d = 1) => { const s = figure(v, d); return s === "?" || s.startsWith("-") ? s : `+${s}`; };
export const pct = (v, d = 1) => (finite(v) == null ? "?" : `${signed(v, d)}%`);
export function usdShort(v) {
  const n = finite(v);
  if (n == null) return "?";
  const a = Math.abs(n);
  const [div, unit] = a >= 999_950_000 ? [1e9, "B"] : a >= 999_950 ? [1e6, "M"] : a >= 9_999.5 ? [1e3, "k"] : [1, ""];
  return `$${figure(n / div, unit ? 1 : 0)}${unit}`;
}
export const usdFull = (v) => (finite(v) == null ? "?" : `$${Math.round(Number(v)).toLocaleString("en-US")}`);
export function ageText(ms) {
  const n = finite(ms);
  if (n == null) return "age unknown";
  const s = Math.max(0, n) / 1000;
  if (s < 120) return `${Math.round(s)} s`;
  if (s < 7200) return `${Math.round(s / 60)}m`;
  return s < 172_800 ? `${Math.round(s / 3600)}h` : `${Math.round(s / 86_400)}d`;
}
/** A token / pool name: letters, digits, symbols and _ $ - only, 16 at most. */
export function safeName(v) {
  const s = typeof v === "string" ? v.slice(0, 200).normalize("NFKC").replace(/[^\p{L}\p{N}\p{So}_$-]/gu, "") : "";
  return Array.from(s).slice(0, 16).join("") || "unnamed";
}
/** A reason written by our own code: without URLs, hosts and long keys, one line, short. */
export function safeWhy(v, max = 60) {
  const s = String(v ?? "").slice(0, 400)
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, "")
    .replace(/\b(?:[a-z0-9-]+\.)+[a-z]{2,}(?::\d+)?(?:\/\S*)?/gi, "").replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, "")
    .replace(/[A-Za-z0-9_-]{25,}/g, "").replace(/[^A-Za-z0-9 ,.:%()/+-]/g, " ").replace(/\s+/g, " ").trim().slice(0, max).trim();
  return s || "reason unknown";
}
/** An error's text may quote a stranger's server: only its kind is told. */
export function errorKind(e) {
  const t = String(e?.message ?? e ?? "").slice(0, 400);
  const http = /\b(?:HTTP|error:?|status)\s*:?\s*([1-5]\d\d)\b/i.exec(t);
  if (http) return `HTTP ${http[1]}`;
  if (/time[d ]*out|timeout|abort|deadline|no time left/i.test(t)) return "timeout";
  if (/rate.?limit|too many requests/i.test(t)) return "rate limited";
  if (/ECONN|ENOT|EAI_|fetch failed|network|socket/i.test(t)) return "network error";
  return /not configured/i.test(t) ? "not configured" : "read failed";
}
const word = (v) => (typeof v === "string" && /^[a-z][a-z0-9_]{0,23}$/i.test(v) ? v.replace(/_/g, " ") : "other");
const msOf = (v) => (typeof v === "number" ? v : v instanceof Date ? v.getTime() : Date.parse(v ?? ""));

// ── The object ───────────────────────────────────────────────────────────────
/** One getter → part { status: ok | stale | missing, … }. A throw or an `error` field is a missing part with its cause. */
function part(get, make, { now, staleMs = null } = {}) {
  try {
    const raw = get();
    if (raw == null) return { status: "missing", why: "not read" };
    if (raw.error) return { status: "missing", why: errorKind(raw.error) };
    const at = finite(msOf(raw.at));
    const body = make(raw);
    if (body?.missing) return { status: "missing", why: body.missing };
    const age_ms = at == null ? null : Math.max(0, now - at);
    // A reading whose time is not known is not presented as fresh.
    const stale = staleMs != null && (age_ms == null || age_ms > staleMs);
    return { status: stale ? "stale" : "ok", age_ms, ...body };
  } catch (e) { return { status: "missing", why: errorKind(e) }; }
}

function positionFact(p, t, now) {
  const active = finite(p.active_bin), lo = finite(p.lower_bin), hi = finite(p.upper_bin);
  const side = active == null || lo == null || hi == null ? null : active > hi ? "above" : active < lo ? "below" : "in";
  const opened = msOf(t.row?.deployed_at);
  return {
    name: safeName(p.pair ?? t.row?.pool_name), owner: !t.row ? "not adopted yet" : t.manual ? "operator" : "bot", tags: (t.tags || []).slice(0, 4), hold: t.row?.hold_mode === true || p.hold_mode === true,
    pnl_pct: finite(p.pnl_pct), verified: p.pnl_management_ready !== false && !p.pnl_pct_suspicious,
    side, out_min: side && side !== "in" ? finite(p.minutes_out_of_range) : null,
    age_ms: Number.isFinite(opened) ? Math.max(0, now - opened) : finite(p.age_minutes) == null ? null : Number(p.age_minutes) * 60_000,
  };
}

/**
 * @param get getters, each may throw or return null / { error }:
 *   wallet() { sol, at, gasReserveSol, minDeploySol, sizeSol, slotsUsed, slotsMax, heldExcluded }
 *   positions() { rows, at } · tracked(address) { row (null: not in the registry), manual, tags (what changes its rules) }
 *   closes() { rows: [{ name, manual, leg, at, pnl_pct, net_sol, family }] }
 *   limits() (tools/executor.js entryLimitsInForce) · rules() { live, graceWaits, adoptionWaits, graceOnly, onHold, handsOff } (texts; env-readers.js exitRulesInForce)
 *   services() { list: [{ name, state: ok | degraded | down | none | off | unknown, why?, at? }] }
 */
export function buildEnvSnapshot(get, { now = Date.now() } = {}) {
  const parts = {
    wallet: part(get.wallet, (w) => (finite(w.sol) == null ? { missing: "no balance figure" } : {
      sol: Number(w.sol), reserve: finite(w.gasReserveSol), size: finite(w.sizeSol), min_size: finite(w.minDeploySol),
      used: finite(w.slotsUsed), max: finite(w.slotsMax), held_excluded: w.heldExcluded === true,
    }), { now, staleMs: STALE_MS.wallet }),
    positions: part(get.positions, (r) => (Array.isArray(r.rows) ? {
      count: r.rows.length,
      rows: r.rows.slice(0, MAX_POSITIONS).map((p) => { let t = null; try { t = get.tracked?.(p.position); } catch { /* unknown row */ } return positionFact(p, t || {}, now); }),
    } : { missing: "no position list" }), { now, staleMs: STALE_MS.positions }),
    closes: part(get.closes, (r) => {
      const rows = (r.rows || []).map((c) => ({ ...c, at: msOf(c.at) })).filter((c) => Number.isFinite(c.at) && c.at <= now && !c.leg).sort((a, b) => b.at - a.at);
      const day = rows.filter((c) => !c.manual && now - c.at <= DAY_MS);
      const net = day.filter((c) => finite(c.net_sol) != null);
      const worst = day.filter((c) => finite(c.pnl_pct) != null).sort((a, b) => a.pnl_pct - b.pnl_pct)[0];
      const fact = (c) => ({ name: safeName(c.name), owner: c.manual ? "operator" : "bot", pnl_pct: finite(c.pnl_pct), family: word(c.family), ago_ms: now - c.at });
      return { bot_24h: { n: day.length, net_sol: net.reduce((s, c) => s + Number(c.net_sol), 0), without_figure: day.length - net.length, worst: worst ? fact(worst) : null }, last: rows.slice(0, LAST_CLOSES).map(fact) };
    }, { now }),
    limits: part(get.limits, (l) => ({ limits: l }), { now }),
    rules: part(get.rules, (r) => ({ rules: r }), { now }),
    services: part(get.services, (r) => ({ list: r.list.map((s) => ({ name: s.name, state: s.state, why: s.why ? safeWhy(s.why) : null, age_ms: finite(s.at) == null ? null : Math.max(0, now - s.at) })) }), { now }),
  };
  return { id: `#${createHash("sha256").update(JSON.stringify([now, parts])).digest("hex").slice(0, 6)}`, at: now, parts };
}

// ── The text ─────────────────────────────────────────────────────────────────
const aged = (p) => `(${p.age_ms == null ? "age unknown" : `${ageText(p.age_ms)} old`}${p.status === "stale" ? ", STALE" : ""})`;
const unknown = (label, p) => `${label}: unknown (${p.why})`;

function walletLine(p) {
  if (p.status === "missing") return unknown("wallet", p);
  const need = p.min_size != null && p.reserve != null ? p.min_size + p.reserve : null;
  const size = need != null && p.sol < need ? `no deploy possible, it needs ◎${figure(need, 3)}` : `deploy size now ◎${figure(p.size, 3)}`;
  return `wallet ${aged(p)}: ◎${figure(p.sol, 3)} free | gas reserve ◎${figure(p.reserve, 3)} | ${size} | slots ${figure(p.used, 0)}/${figure(p.max, 0)} used${p.held_excluded ? ", HOLD not counted" : ""}`;
}
function openLine(p) {
  if (p.status === "missing") return unknown("open", p);
  if (!p.count) return `open ${aged(p)}: none`;
  const one = (row) => `${row.name} ${row.owner}${row.hold ? " HOLD" : ""}${row.tags.length ? ` [${row.tags.join(", ")}]` : ""} ${pct(row.pnl_pct)}${row.verified ? "" : " (unverified)"} ${row.side == null ? "range side unknown" : row.side === "in" ? "in range" : `${row.side} range${row.out_min == null ? "" : ` ${ageText(row.out_min * 60_000)}`}`}, ${row.age_ms == null ? "age unknown" : `open ${ageText(row.age_ms)}`}`;
  return `open ${aged(p)}: ${p.rows.map(one).join(" | ")}${p.count > p.rows.length ? ` | +${p.count - p.rows.length} more` : ""}`;
}
const closeText = (c) => `${c.name} ${c.owner} ${pct(c.pnl_pct)} ${c.family} ${ageText(c.ago_ms)} ago`;
function closesLines(p) {
  if (p.status === "missing") return [unknown("closes", p)];
  const d = p.bot_24h;
  return [
    `bot closes 24h: ${d.n}${d.n ? ` | net ◎${signed(d.net_sol, 3)}${d.without_figure ? ` (${d.without_figure} without a SOL figure)` : ""}${d.worst ? ` | worst ${d.worst.name} ${pct(d.worst.pnl_pct)} ${d.worst.family} ${ageText(d.worst.ago_ms)} ago` : ""}` : ""}`,
    p.last.length ? `last closes (context, not a rule): ${p.last.map(closeText).join(" | ")}` : null,
  ];
}
export function limitsLines(p) {
  if (p.status === "missing") return [unknown("entry limits", p)];
  const l = p.limits;
  const has = (v) => finite(v) != null && Number(v) > 0;
  const floor = l.degen ? l.degen.minTvlUsd : l.minTvl;
  const notes = [l.degen ? `under ${usdFull(l.minTvl)}: size ≤ ${figure(l.degen.sharePct)}% of pool TVL` : null, l.scoutSol != null ? `under ${usdFull(floor)}: size ◎${figure(l.scoutSol, 3)}` : null].filter(Boolean);
  const tvl = has(floor) ? `TVL ≥ ${usdFull(floor)}${notes.length ? ` (${notes.join("; ")})` : ""}` : null;
  return [`entry limits: ${[
    tvl, has(l.maxTvl) ? `TVL ≤ ${usdFull(l.maxTvl)}` : null, has(l.minTx) ? `tx/min ≥ ${figure(l.minTx)}` : null,
    has(l.minFee) ? `fee/TVL ≥ ${figure(l.minFee, 3)}% per ${l.window} or ≥ ${figure(l.minFee24h, 2)}% per 24h` : null,
    has(l.minVolumeTvl) ? `volume/TVL ≥ ${figure(l.minVolumeTvl, 3)} per ${l.window}` : null,
    `bin step ${figure(l.minBinStep, 0)}-${figure(l.maxBinStep, 0)}${l.proMaxStepPct ? ` (DLMM Pro pools instead: price step ≤ ${figure(l.proMaxStepPct)}%)` : ""}`,
    l.postStopHours != null ? `no pool within ${figure(l.postStopHours)}h of a stop there` : null,
  ].filter(Boolean).join(" | ")}`,
  `one deploy attempt per cycle, refused ones count; also refused if the price moves > ${figure(l.slippagePct)}% before it lands`];
}
const listed = (xs) => (xs?.length ? xs.join(", ") : "none");
export function rulesLine(p) {
  if (p.status === "missing") return unknown("exit rules", p);
  const r = p.rules;
  return `exit rules run by code (others off): ${[
    listed(r.live),
    r.graceWaits.length || r.adoptionWaits.length || r.graceOnly.length ? `waiting in a grace: ${listed(r.graceWaits)}${r.adoptionWaits.length ? `; after adoption also ${r.adoptionWaits.join(", ")}` : ""}${r.graceOnly.length ? `; acting instead: ${r.graceOnly.join(", ")}` : ""}` : null,
    `on HOLD only: ${listed(r.onHold)}`, `hands-off: ${listed(r.handsOff)}`,
  ].filter(Boolean).join(" | ")}`;
}
function serviceText(s) {
  const extra = [s.why, s.age_ms != null ? `${ageText(s.age_ms)} ago` : null].filter(Boolean).join(", ");
  return `${s.name} ${s.state === "down" || s.state === "none" ? s.state.toUpperCase() : s.state}${extra ? ` (${extra})` : ""}`;
}
const servicesLine = (p) => {
  if (p.status === "missing") return unknown("services", p);
  const fine = p.list.filter((s) => s.state === "ok").map((s) => `${s.name}${s.age_ms == null ? "" : ` (${ageText(s.age_ms)})`}`);
  return `services: ${[...p.list.filter((s) => s.state !== "ok").map(serviceText), fine.length ? `ok: ${fine.join(", ")}` : null].filter(Boolean).join(" | ")}`;
};

/** MANAGER: open positions, live rules, services. Everybody else: all of it. */
export const ROLE_PARTS = Object.freeze({ MANAGER: Object.freeze(["positions", "rules", "services"]) });
export const partsOf = (role) => ROLE_PARTS[role] || ["wallet", "positions", "closes", "limits", "rules", "services"];

export function renderSnapshot(snap, role = "GENERAL") {
  const w = wibParts(snap.at), iso = new Date(snap.at).toISOString();
  const lines = {
    wallet: walletLine, positions: openLine, closes: closesLines, limits: limitsLines, rules: rulesLine, services: servicesLine,
  };
  return [`ENV ${snap.id} | ${w.weekday} ${fmtWib(snap.at, "datetime")} (${iso.slice(11, 16)} UTC)`, ...partsOf(role).flatMap((k) => lines[k](snap.parts[k]))].filter(Boolean).join("\n");
}

/** The few facts the straddle question gets, as data for its JSON (plain names, no address). */
export function straddleFacts(snap) {
  const { wallet: w, closes: c, services: s } = snap.parts;
  const off = s.status === "missing" ? null : s.list.filter((x) => !["ok", "off", "unknown"].includes(x.state)).map((x) => `${x.name} ${x.state}`);
  return {
    free_sol: w.status === "missing" ? null : Number(figure(w.sol, 3)), free_sol_age_s: w.age_ms == null ? null : Math.round(w.age_ms / 1000),
    last_closes: c.status === "missing" ? null : c.last.map(closeText),
    services_down: off,
  };
}

// ── Completeness ─────────────────────────────────────────────────────────────
/** Snapshot parts of a role as manifest entries { part, status, why? }. */
export const snapshotEntries = (snap, role) => partsOf(role).map((k) => ({ part: k, status: snap.parts[k].status, why: snap.parts[k].why }));

/**
 * entries: [{ part, of? (candidate name), status: ok | stale | missing, why?, safety? }] → { role, total, ok, line, log }.
 * The same part missing for the same reason is said once.
 */
export function contextManifest(role, entries) {
  const total = entries.length, ok = entries.filter((e) => e.status === "ok").length;
  const say = (status) => {
    const groups = new Map();
    for (const e of entries.filter((x) => x.status === status)) {
      const why = e.why ? safeWhy(e.why) : null;
      const k = `${e.part}|${why ?? ""}`;
      if (!groups.has(k)) groups.set(k, { part: e.part, why, of: [] });
      if (e.of) groups.get(k).of.push(safeName(e.of));
    }
    return [...groups.values()].map((g) => {
      const asked = entries.filter((e) => e.part === g.part && e.of).length;
      const who = !g.of.length ? "" : g.of.length === asked ? (asked > 1 ? " of all candidates" : "") : ` of ${g.of.join(", ")}`;
      return `${g.part}${who}${g.why ? ` (${g.why})` : ""}`;
    });
  };
  const missing = say("missing"), stale = say("stale");
  const safety = entries.some((e) => e.safety && e.status !== "ok");
  return {
    role, total, ok,
    log: `[CONTEXT] role=${role} parts ok ${ok}/${total}${missing.length ? ` missing: ${missing.join(", ")}` : ""}${stale.length ? ` stale: ${stale.join(", ")}` : ""}`,
    line: missing.length || stale.length
      ? `CONTEXT: ${ok} of ${total} parts present.${missing.length ? ` NOT AVAILABLE: ${missing.join("; ")}.` : ""}${stale.length ? ` STALE: ${stale.join("; ")}.` : ""} ${safety ? "An unknown audit figure is a reason for caution, never a pass; any" : "A"} missing or stale part ${safety ? "other than that " : ""}says nothing about any candidate: do not count it for or against one.`
      : `CONTEXT: all ${total} parts present.`,
  };
}
