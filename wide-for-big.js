// wide-for-big.js — a bigger deploy opens a WIDE SOL ladder (2027-01-01, operator: "open wide range
// (-70% up to -60%) instead for bigger positions").
//
// wideRangeForBigMode enforce: a NEW deploy of at least wideRangeForBigMinSol (its FINAL size) ends between
// wideRangeForBigMinDropPct and wideRangeForBigMaxDropPct under the price. The model picks a width inside that
// band; the executor brings anything else into it. Smaller deploys, config bounds, straddles and
// rebalances keep the 69-bin limit: the wider one travels with this one deploy only.
//
// Keys: user-config.json only (strategy section), never update_config. Pure: no I/O, no config import.

import { modeFor } from "./rule-mode.js";
import { WIDE_RANGE } from "./wide-range.js";

export const WIDE_FOR_BIG_DEFAULTS = Object.freeze({ minSol: 3, minDropPct: 60, maxDropPct: 70 });
const KEYS = ["wideRangeForBigMode", "wideRangeForBigMinSol", "wideRangeForBigMinDropPct", "wideRangeForBigMaxDropPct"];

const num = (v) => (typeof v === "number" ? (Number.isFinite(v) ? v : null)
  : typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : null);
const given = (v) => v != null && String(v).trim() !== "";
const warned = new Set();

/** The four keys as config.strategy holds them, from a raw user-config object (load and hot reload). */
export function wideForBigSettings(raw = {}, warn = null) {
  const D = WIDE_FOR_BIG_DEFAULTS;
  const bad = (text) => {
    if (typeof warn !== "function" || warned.has(text)) return;
    warned.add(text);
    warn(`[WIDE_FOR_BIG] ${text}`);
  };
  let minSol = raw.wideRangeForBigMinSol == null ? D.minSol : num(raw.wideRangeForBigMinSol);
  if (!(minSol > 0)) { bad(`wideRangeForBigMinSol ${JSON.stringify(raw.wideRangeForBigMinSol)} is invalid (above 0 expected) — using ${D.minSol}`); minSol = D.minSol; }
  let lo = raw.wideRangeForBigMinDropPct == null ? D.minDropPct : num(raw.wideRangeForBigMinDropPct);
  let hi = raw.wideRangeForBigMaxDropPct == null ? D.maxDropPct : num(raw.wideRangeForBigMaxDropPct);
  if (!(lo > 0 && lo <= hi && hi < 90)) {
    bad(`wideRangeForBigMinDropPct ${JSON.stringify(raw.wideRangeForBigMinDropPct)} / wideRangeForBigMaxDropPct ${JSON.stringify(raw.wideRangeForBigMaxDropPct)} are invalid (0 < min <= max < 90 expected) — using ${D.minDropPct} / ${D.maxDropPct}`);
    lo = D.minDropPct; hi = D.maxDropPct;
  }
  return {
    wideRangeForBigMode: modeFor("wideRangeForBigMode", raw.wideRangeForBigMode),
    wideRangeForBigMinSol: minSol, wideRangeForBigMinDropPct: lo, wideRangeForBigMaxDropPct: hi,
  };
}
/** Did a partial reload name one of the keys? */
export const namesWideForBig = (o) => KEYS.some((k) => o?.[k] !== undefined);

/** The rule in force (config.strategy), or null while it is off. */
export function wideForBig(strategy) {
  if (strategy?.wideRangeForBigMode !== "enforce") return null;
  return { minSol: strategy.wideRangeForBigMinSol, minDropPct: strategy.wideRangeForBigMinDropPct, maxDropPct: strategy.wideRangeForBigMaxDropPct };
}

const stepOf = (binStep) => (num(binStep) > 0 ? 1 + Number(binStep) / 1e4 : null);
const exactBins = (pct, binStep) => -Math.log(1 - pct / 100) / Math.log(stepOf(binStep));
/** How far `bins` bins under the price lie, in percent. */
export const dropOfBins = (bins, binStep) => (1 - stepOf(binStep) ** -bins) * 100;
const r2 = (v) => Math.round(v * 100) / 100;

/**
 * The band in bins_below for a bin step, or null without one. Both ends lie inside the two drops (70 % at step
 * 100 is 120.998 bins, which counts as 121). Never over what one deploy transaction can open.
 * `pro`: a DLMM Pro range begins and ends at a usable tick, each up to one price step (≤ 3 %) lower than
 * asked, so the far end keeps that distance where the band has room for it.
 */
export function wideBand(rule, binStep, { pro = false } = {}) {
  if (!rule || stepOf(binStep) == null) return null;
  const most = WIDE_RANGE.deployMaxTotal - 1, slack = 0.01;
  let min = Math.ceil(exactBins(rule.minDropPct, binStep) - slack);
  let max = Math.floor(exactBins(rule.maxDropPct, binStep) + slack);
  if (max < min) min = max = Math.round(exactBins((rule.minDropPct + rule.maxDropPct) / 2, binStep)); // narrower than one bin
  if (pro) max = Math.max(min, max - 6);
  return { min: Math.min(min, most), max: Math.min(max, most) };
}

const RANGE_ARGS = ["bins_below", "downside_pct", "shape", "strategy"];

/**
 * What the call says about its range, read before the executor fills in defaults. null = this deploy can never be
 * widened (it asks for bins above the price, which is refused as before).
 * free: the caller left the range to the bot — a screening cycle, /deploy <n> (`defaultRange`, from the call
 * context), or no bins, drop or shape named. Naming the configured strategy is no choice.
 */
export function wideRequest(args = {}, { defaultRange = false, botStrategy = null } = {}) {
  if (Number(args.upside_pct ?? 0) > 0 || Number(args.bins_above ?? 0) > 0) return null;
  const named = RANGE_ARGS.filter((k) => given(args[k]) && !(k === "strategy" && args[k] === botStrategy));
  return {
    free: defaultRange === true || named.length === 0,
    bins: given(args.bins_below) && !given(args.downside_pct) ? args.bins_below : null,
    dropPct: given(args.downside_pct) ? args.downside_pct : null,
  };
}

/**
 * The width of this deploy, or null = exactly the usual rule. `amountSol`: the final size.
 * A range the operator named is taken over only when it already lies in the band (the 69-bin cap would
 * have cut it); named outside the band it stays what it was.
 * → { bins, band, rule, asked: what the call named | null, why: what was changed | null }
 */
export function planWide({ rule, request, amountSol, binStep, pro = false }) {
  const band = wideBand(rule, binStep, { pro });
  if (!band || !request || !(Number(amountSol) >= rule.minSol)) return null;
  const drop = num(request.dropPct);
  const asked = request.dropPct != null ? (drop > 0 && drop < 100 ? Math.ceil(exactBins(drop, binStep) - 0.01) : null) : num(request.bins);
  const inside = Number.isInteger(asked) && asked >= band.min && asked <= band.max;
  if (!request.free && !inside) return null;
  const said = request.dropPct ?? request.bins;
  const out = { band, rule, pro, asked: said == null ? null : request.dropPct != null ? `${String(said).slice(0, 20)} % down` : typeof said === "number" ? said : String(said).slice(0, 20) };
  if (inside) return { ...out, bins: asked, why: null };
  if (asked != null && Number.isFinite(asked)) return { ...out, bins: Math.min(band.max, Math.max(band.min, Math.round(asked))), why: "set to the nearest end of the band" };
  return { ...out, bins: Math.round((band.min + band.max) / 2), why: said == null ? "no width named: the middle of the band" : "not a usable width: the middle of the band" };
}

const bandText = (b) => (b.min === b.max ? `${b.min}` : `${b.min}-${b.max}`);
const dropText = (r) => (r.minDropPct === r.maxDropPct ? `${r.minDropPct} %` : `${r.minDropPct}-${r.maxDropPct} %`);

/** `106 bins below (bottom −65.2 %), asked 57: set to the nearest end of the band 93-121` */
export function planText(plan, binStep) {
  return `${plan.bins} ${plan.pro ? "steps of 1 %" : "bins"} below (bottom about −${dropOfBins(plan.bins, binStep).toFixed(1)} %)${plan.why ? `; ${plan.asked == null ? "" : `asked ${plan.asked}, `}${plan.why} ${bandText(plan.band)}` : ""}`;
}

/**
 * Row and perf-record fields. `dropPct`: the real bottom under the price at the deploy. `used`: bins below
 * after narrowing. wide_bins only when something was changed.
 */
export function wideStamp(plan, { dropPct, used }) {
  const clipped = used < plan.bins;
  const why = [plan.why, clipped ? `narrowed from ${plan.bins} to ${used}: no bin array beyond` : null].filter(Boolean).join("; ");
  return {
    wide_for_big: true,
    range_drop_pct: r2(dropPct),
    ...(why ? { wide_bins: { asked: plan.asked, used, why } } : {}),
    ...(dropPct < plan.rule.minDropPct - 0.05 ? { wide_short_of_band: true } : {}),
  };
}
export const WIDE_ROW_FIELDS = Object.freeze(["wide_for_big", "range_drop_pct", "wide_bins", "wide_short_of_band"]);
/** Only what the position carries: absent on every other record. */
export const wideRecordFields = (tracked) => Object.fromEntries(WIDE_ROW_FIELDS.filter((k) => tracked?.[k] != null).map((k) => [k, tracked[k]]));

/** Telegram's "Entry:" line. */
export const wideEntryText = (o) => (o?.wide_for_big ? `wide range for a bigger deploy: bottom ${o.range_drop_pct} % under the price${o.wide_short_of_band ? " (no bin arrays further down)" : ""}` : null);

/** Why a deploy that rose into the run-up rule was opened as the wide ladder (record and log). */
export const wideReplacesRunup = (rule) => `a deploy of ◎${rule.minSol} or more opens the wide SOL-only range instead`;

// ─── What the model reads (enforce only) ─────────────────────────────────────

/** Candidate-block line for the size this deploy would have; null under the threshold. */
export function wideCandidateLine({ amountSol, binStep, pro = false, runup = null, minDeploySol }, rule) {
  const band = rule && Number(amountSol) >= rule.minSol ? wideBand(rule, binStep, { pro }) : null;
  if (!band) return null;
  const low = minDeploySol < rule.minSol;
  return `wide_range: at ◎${amountSol} a deploy here takes bins_below ${bandText(band)}${pro ? " (steps of 1 %)" : ""}, a bottom ${dropText(rule)} under the price${low ? `; with conviction="low" (◎${minDeploySol}) the normal range applies` : ""}`
    + (runup ? `. The pool is up ${runup.changePct.toFixed(1)} % in ${runup.timeframe}: at ◎${amountSol} it still gets this SOL-only range${low ? `, only a conviction="low" deploy gets the run-up entry (${runup.below} below / ${runup.above} above${runup.named ? " unless you name runup_bins_*" : ""})` : ""}` : "");
}

/** The rule in words, for the SCREENER prompt and the goal; null while it is off. */
export function widePromptSentence(rule, { minDeploySol }) {
  if (!rule) return null;
  return `WIDE RANGE FROM ◎${rule.minSol}: a deploy of ◎${rule.minSol} or more has its bottom ${dropText(rule)} under the price. The candidate's "wide_range:" line gives that band as bins_below for its bin step; choose a value inside it (the system moves any other value into it). A wider range stays in range through deeper falls and holds less SOL per bin, so it earns less in fees while the price stays near the top.${minDeploySol < rule.minSol ? ` Every smaller deploy, conviction="low" (◎${minDeploySol}) included, keeps the normal range below.` : ""}`;
}

/** The same for the deploy_position schema, where no pool is known: the band per bin step. */
export function wideToolText(rule, steps) {
  const list = [...new Set(steps.map(Number).filter((s) => s > 0))].sort((a, b) => a - b);
  return `A deploy of ◎${rule.minSol} or more takes a bottom ${dropText(rule)} under the price: bins_below ${list.map((s) => `${bandText(wideBand(rule, s))} at bin step ${s}`).join(", ")}`;
}
