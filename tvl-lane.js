// tvl-lane.js — the "degen lane" (2026-12-27, operator: a second entry path for pools with TVL
// between $15k and the normal minimum, with a shorter profit grace and a size capped by pool TVL).
//
// Leaf module (rule-mode.js, owner-tag.js + the rug-floor constant of tvl-floor-exit.js). One place for:
//   - which lane an entry TVL belongs to (tvlLaneOf) and the lane settings (degenLaneConfig);
//   - the profit-grace length in force for a position (graceMinutesFor) — EVERY reader of
//     adoptedProfitGraceMinutes / harvestStraddleGraceMinutes goes through it;
//   - the size cap of a degen deploy (degenSizeCap);
//   - the card fields (laneCardFields); the Telegram mark laneTag lives in owner-tag.js.
//
// Position / perf-record field: `tvl_lane` = "degen" | "normal", stamped once from the pool's TVL
// at entry and never changed (absent = unknown entry TVL, a BOT position under the degen minimum, or
// mode off: behaves as normal). The degen minimum bounds what the bot may enter; a position the
// OPERATOR opened (owner-tag.js) is degen at any entry TVL under minTvl (operator, 2026-12-27). NOT the older `lane` field ("straddle" / "steady" / "top_performer").
//
// Settings (flat user-config keys): degenLaneMode off | shadow | enforce, degenMinTvlUsd,
// degenMaxPoolSharePct (config.screening) and degenGraceMinutes (config.management).
// config.management.degenLaneMode is a read-only mirror of the EFFECTIVE screening mode
// (config.js), so the functions that only receive the management section can read it.

import { modeFor } from "./rule-mode.js";
import { isManualOwner, laneTag } from "./owner-tag.js";
import { RUG_FLOOR_TVL_USD } from "./tvl-floor-exit.js";

export { laneTag };

export const DEGEN_LANE_MODES = Object.freeze(["off", "shadow", "enforce"]);
export const DEGEN_DEFAULT_MIN_TVL_USD = 15_000;
export const DEGEN_DEFAULT_MAX_SHARE_PCT = 2;
export const DEGEN_MIN_SHARE_PCT = 0.1;
export const DEGEN_MAX_SHARE_PCT = 20;
export const DEGEN_DEFAULT_GRACE_MIN = 5; // study 2026-12-27: the registered default rule's pick, not a proven optimum (docs/experiments/degen-lane.md)
const DEFAULT_NORMAL_MIN_TVL_USD = 100_000; // config.js default of minTvl

/** A strict finite number from a number or a non-blank numeric string, else null. */
function strictNumber(raw) {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
  if (typeof raw === "string" && raw.trim() !== "") { const n = Number(raw); return Number.isFinite(n) ? n : null; }
  return null;
}

const usd = (v) => `$${Math.round(Number(v)).toLocaleString("en-US")}`;

const _warned = new Set();
let _defaultWarn = null;
/** The warning sink used when a call passes none (config.js registers its config_warn logger). */
export function setDegenLaneWarn(fn) { _defaultWarn = typeof fn === "function" ? fn : null; }
function warnOnce(warn, msg) {
  if (typeof warn !== "function" || _warned.has(msg)) return;
  _warned.add(msg);
  try { warn(msg); } catch { /* never breaks the reader */ }
}

/**
 * The lane's settings from config.screening (or a raw user-config object — config.js load and hot
 * reload go through here too). `mode` is the EFFECTIVE mode: "off" when the band is unusable
 * (degenMinTvlUsd not a number, under the $10k rug floor, or not under minTvl) — `inert` says so
 * and one warning per distinct cause is written. An invalid share reads as the default 2 %.
 */
export function degenLaneConfig(cfg = {}, { warn = _defaultWarn } = {}) {
  const configuredMode = modeFor("degenLaneMode", cfg?.degenLaneMode);
  const minRaw = cfg?.degenMinTvlUsd === undefined ? DEGEN_DEFAULT_MIN_TVL_USD : cfg.degenMinTvlUsd;
  const minTvlUsd = strictNumber(minRaw);
  const normalMinTvlUsd = strictNumber(cfg?.minTvl === undefined ? DEFAULT_NORMAL_MIN_TVL_USD : cfg.minTvl);
  let inertReason = null;
  if (minTvlUsd == null) inertReason = `degenMinTvlUsd ${JSON.stringify(minRaw)} is not a number`;
  else if (minTvlUsd < RUG_FLOOR_TVL_USD) inertReason = `degenMinTvlUsd ${minTvlUsd} is under the ${RUG_FLOOR_TVL_USD} rug floor`;
  else if (normalMinTvlUsd == null || !(minTvlUsd < normalMinTvlUsd)) inertReason = `degenMinTvlUsd ${minTvlUsd} is not under minTvl ${cfg?.minTvl === undefined ? DEFAULT_NORMAL_MIN_TVL_USD : cfg.minTvl}`;
  if (inertReason && configuredMode !== "off") warnOnce(warn, `[DEGEN_LANE] ${inertReason} — the degen lane is inert (acts as off)`);

  let sharePct = DEGEN_DEFAULT_MAX_SHARE_PCT;
  if (cfg?.degenMaxPoolSharePct !== undefined) {
    if (isValidDegenValue("degenMaxPoolSharePct", cfg.degenMaxPoolSharePct)) sharePct = strictNumber(cfg.degenMaxPoolSharePct);
    else warnOnce(warn, `[DEGEN_LANE] degenMaxPoolSharePct ${JSON.stringify(cfg.degenMaxPoolSharePct)} is invalid (${degenRangeText("degenMaxPoolSharePct")} expected) — using ${DEGEN_DEFAULT_MAX_SHARE_PCT}`);
  }
  return {
    mode: inertReason ? "off" : configuredMode,
    configuredMode,
    inert: inertReason != null,
    inertReason,
    minTvlUsd,
    normalMinTvlUsd,
    sharePct,
  };
}

/** update_config validation of one key; `minTvl` = the normal minimum the band must stay under. */
export function isValidDegenValue(key, raw, { minTvl } = {}) {
  if (key === "degenLaneMode") return DEGEN_LANE_MODES.includes(raw);
  if (key === "degenMaxBotHoldersPct" && raw === null) return true; // cleared: maxBotHoldersPct applies
  const n = strictNumber(raw);
  if (n == null) return false;
  if (key === "degenMaxBotHoldersPct") return n >= 1 && n <= 100;
  if (key === "degenMinTvlUsd") return n >= RUG_FLOOR_TVL_USD && (minTvl === undefined || n < Number(minTvl));
  if (key === "degenMaxPoolSharePct") return n >= DEGEN_MIN_SHARE_PCT && n <= DEGEN_MAX_SHARE_PCT;
  if (key === "degenGraceMinutes") return n > 0;
  return false;
}

/** The accepted range in words (settings menu + warnings). */
export function degenRangeText(key) {
  if (key === "degenMinTvlUsd") return `${RUG_FLOOR_TVL_USD.toLocaleString("en-US")} or more and under minTvl`;
  if (key === "degenMaxPoolSharePct") return `${DEGEN_MIN_SHARE_PCT} … ${DEGEN_MAX_SHARE_PCT}`;
  if (key === "degenGraceMinutes") return "above 0";
  if (key === "degenMaxBotHoldersPct") return "1 … 100";
  return DEGEN_LANE_MODES.join(", ");
}

/** degenMaxBotHoldersPct as stored in config: a number 1–100, else null (absent, null or invalid). */
export function readDegenBotHolders(raw, { warn = _defaultWarn } = {}) {
  if (raw === undefined || raw === null) return null;
  if (isValidDegenValue("degenMaxBotHoldersPct", raw)) return strictNumber(raw);
  warnOnce(warn, `[DEGEN_LANE] degenMaxBotHoldersPct ${JSON.stringify(raw)} is invalid (${degenRangeText("degenMaxBotHoldersPct")} expected) — maxBotHoldersPct applies`);
  return null;
}

/** The degen lane's own bot-holder limit while it is in force (lane in enforce, key set), else null. */
export function degenBotHolderLimit(cfg = {}) {
  return degenLaneConfig(cfg, { warn: null }).mode === "enforce" ? readDegenBotHolders(cfg?.degenMaxBotHoldersPct, { warn: null }) : null;
}

/**
 * The bot-holder limit (%) of one screening candidate — the ONE reader for the filter and the
 * lone-candidate check: the degen limit for a candidate admitted on that lane, else
 * maxBotHoldersPct as it is. `note` marks the degen limit in log lines and reasons.
 */
export function botHolderLimitFor(pool, cfg = {}) {
  const degen = pool?._degenLane === true ? degenBotHolderLimit(cfg) : null;
  return degen != null ? { limit: degen, note: " (degen lane)" } : { limit: cfg?.maxBotHoldersPct, note: "" };
}

/** "a% > b%[ (degen lane)]" when the candidate is over its limit, else null (unknown % passes). */
export function botHolderExcess(pool, botPct, cfg = {}) {
  const { limit, note } = botHolderLimitFor(pool, cfg);
  return botPct != null && limit != null && botPct > limit ? `${botPct}% > ${limit}%${note}` : null;
}

/**
 * The lane of a TVL by the thresholds alone, whatever the mode: "degen" | "normal" | null.
 * `operator`: the operator opened the position — the degen minimum does not apply to it.
 */
function laneByThresholds(tvlUsd, c, operator = false) {
  const tvl = strictNumber(tvlUsd);
  if (tvl == null || c.inert) return null;
  if (tvl >= c.normalMinTvlUsd) return "normal";
  return tvl >= (operator ? 0 : c.minTvlUsd) ? "degen" : null;
}

/**
 * "degen" | "normal" | null (unknown TVL, under the degen minimum, or mode off / inert). `owner` =
 * the position the TVL belongs to: one the operator opened has no degen minimum. Without it (pool
 * admission, the deploy checks) the bot's band applies.
 */
export function tvlLaneOf(entryTvlUsd, cfg = {}, owner = null) {
  const c = degenLaneConfig(cfg);
  return c.mode === "off" ? null : laneByThresholds(entryTvlUsd, c, isManualOwner(owner));
}

/**
 * The lane of a closed record for analysis: the stamp, else derived from entry_tvl with the current
 * thresholds and the record's owner (`derived: true`, also while the mode is off). lane null =
 * unknown entry TVL, or a bot record under the band. Owner = the record's `owner` field ("bot" |
 * "operator", perf-record.js), else owner-tag.js on the record.
 */
export function laneOfRecord(rec, cfg = {}) {
  if (rec?.tvl_lane === "degen" || rec?.tvl_lane === "normal") return { lane: rec.tvl_lane, derived: false };
  const operator = rec?.owner === "operator" || (rec?.owner !== "bot" && isManualOwner(rec));
  return { lane: laneByThresholds(rec?.entry_tvl, degenLaneConfig(cfg, { warn: null }), operator), derived: true };
}

/**
 * THE profit-grace length (minutes) for a position. kind "adoption" → adoptedProfitGraceMinutes,
 * "straddle" → harvestStraddleGraceMinutes; a position stamped degen gets degenGraceMinutes instead
 * while the lane is in enforce — only when that is > 0 and shorter than the length it replaces
 * (`ignoreMode` answers what enforce would give, for the shadow line).
 */
export function graceMinutesFor(pos, mgmt = {}, kind = "adoption", { ignoreMode = false } = {}) {
  const normal = kind === "straddle"
    ? Number(mgmt?.harvestStraddleGraceMinutes ?? 60)
    : Number(mgmt?.adoptedProfitGraceMinutes ?? 0);
  if (pos?.tvl_lane !== "degen") return normal;
  if (!ignoreMode && modeFor("degenLaneMode", mgmt?.degenLaneMode) !== "enforce") return normal;
  const degen = strictNumber(mgmt?.degenGraceMinutes === undefined ? DEGEN_DEFAULT_GRACE_MIN : mgmt.degenGraceMinutes);
  return degen != null && degen > 0 && degen < normal ? degen : normal;
}

/**
 * Is the adoption grace over for good, whatever the settings say now? Either the operator released
 * it, or it ended on a position stamped degen (`profit_grace_ended_at`, noteAdoptionGraceEnded):
 * its length is recomputed from live settings, so without the latch a rollback of the lane would
 * reopen a finished grace and pause the stops again. Every reader of the adoption window asks this.
 */
export function adoptionGraceClosed(pos) {
  return !!(pos?.profit_grace_released_at || pos?.profit_grace_ended_at);
}

/**
 * Latch the end of the adoption grace of a degen-lane position; mutates `pos`, true when it wrote.
 * Positions never stamped degen are left alone (their grace follows the settings as it always
 * has). A straddle's window is an absolute time (`profit_grace_until`) and needs no latch. WRITTEN in
 * enforce only: in shadow / off the grace has its normal length and must follow the settings exactly
 * as before the lane. A latch written in enforce is honoured in every mode (adoptionGraceClosed).
 */
export function noteAdoptionGraceEnded(pos, mgmt = {}, nowMs = Date.now()) {
  if (pos?.tvl_lane !== "degen" || !pos.adopted || !pos.adopted_at || pos.closed || adoptionGraceClosed(pos)) return false;
  if (modeFor("degenLaneMode", mgmt?.degenLaneMode) !== "enforce") return false;
  const min = graceMinutesFor(pos, mgmt, "adoption");
  const elapsed = (nowMs - new Date(pos.adopted_at).getTime()) / 60_000;
  if (!(min > 0) || !Number.isFinite(elapsed) || elapsed < min) return false;
  pos.profit_grace_ended_at = new Date(nowMs).toISOString();
  pos.profit_grace_ended_min = min; // the length it had: what the card keeps showing
  return true;
}

/**
 * Size of a new degen deploy: the requested SOL, capped at sharePct % of the pool's TVL.
 * Fails closed without a SOL price; refuses when the cap is under the minimum deploy size.
 * → { ok, amount, capSol, capped, reason }
 */
export function degenSizeCap({ requestedSol, tvlUsd, sharePct, solPriceUsd, minDeploySol }) {
  const price = strictNumber(solPriceUsd);
  const tvl = strictNumber(tvlUsd);
  const requested = Number(requestedSol);
  if (!(price > 0) || !(tvl > 0)) {
    return { ok: false, amount: null, capSol: null, capped: false, reason: "Degen lane: no SOL price to size the deploy against the pool's TVL — deploy refused." };
  }
  const capSol = Math.floor(((tvl * sharePct) / 100 / price) * 1000) / 1000;
  if (capSol < Number(minDeploySol)) {
    return { ok: false, amount: null, capSol, capped: false, reason: `Degen lane: ${sharePct}% of the pool's TVL ${usd(tvl)} is ${capSol} SOL, under the minimum deploy amount (${minDeploySol} SOL) — deploy refused.` };
  }
  const capped = requested > capSol;
  return { ok: true, amount: capped ? capSol : requested, capSol, capped, reason: null };
}

/**
 * Scan-row fields for the dashboard: { tvl_lane, profit_grace_minutes }; nothing while the lane is
 * off. `graceMinutes` = profitGraceMinutes(tracked, mgmt) (grace-release-shadow.js).
 */
export function laneCardFields(tracked, mgmt = {}, graceMinutes = null) {
  if (modeFor("degenLaneMode", mgmt?.degenLaneMode) === "off") return {};
  return { tvl_lane: tracked?.tvl_lane ?? null, profit_grace_minutes: graceMinutes ?? null };
}

/** The candidate-block line the screener sees for a degen candidate. */
export function degenCandidateLine(tvlUsd, sharePct) {
  return `  tvl_lane: degen — TVL ${usd(tvlUsd)}, size capped at ${sharePct} % of pool TVL`;
}

/** The one sentence about the lane in the screener's prompt / goal (enforce only). */
export function degenPromptSentence(cfg = {}) {
  const c = degenLaneConfig(cfg, { warn: null });
  if (c.mode !== "enforce") return null;
  return `DEGEN LANE: a candidate with a "tvl_lane: degen" line comes from a pool with TVL ${usd(c.minTvlUsd)}–${usd(c.normalMinTvlUsd)}, admitted on purpose by the operator although it is under the normal minimum; the executor caps its size at ${c.sharePct} % of pool TVL, and it is a normal candidate otherwise: apply the usual conviction bar, not the scout rule.`;
}
