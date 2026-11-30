/**
 * GET /command/settings — the Telegram /settings table, for the dashboard's Settings page
 * (2026-11-30, dashboard API-key / Settings work, step 2; design note
 * meridian-dashboard docs/plans/2026-11-30-api-key-and-settings.md §B2). READ-ONLY: nothing
 * here writes, and there is no write endpoint yet.
 *
 * The item list is built from the SAME functions the Telegram menu uses — allMenuKeys() for the
 * keys and their order, settingHelp() for label / explanation / accepted input,
 * settingValue() / storedSettingValue() for the values — so the dashboard can never show a
 * setting the menu does not offer, and the two cannot drift. A key without a help entry is
 * left out (the menu test already fails on one).
 *
 * Exclusions (defence in depth; none of these is in the table today, test-guarded): anything
 * of the skimmer, the flow guard, hands-off or the HOLD flag is never served, even if a later
 * table entry named one. These are operator-only in the bot (Telegram /skim, POST
 * /command/set-flow-guard, /command/set-hands-off, /command/set-hold).
 *
 * Values are served only in the shape the item's kind allows — toggle: boolean; number: a
 * finite number (null only where the item is nullable); choice: one of the item's own choices —
 * and only as a finite number, boolean, null or short plain label in any case. Anything else
 * is replaced by null with `hidden: true`, so a later free-text item could not leak a value
 * (the table holds numbers, toggles and choices, so this never fires today).
 *
 * config_version fingerprints only the served items' stored values (not the whole
 * user-config.json, which also holds operator-only settings): it changes when, and only when,
 * a value this document serves changes.
 */
import { createHash } from "node:crypto";
import { SETTINGS_PAGES, settingHelp } from "./settings-help.js";
import { allMenuKeys, settingValue, storedSettingValue } from "./settings-menu.js";

// Operator-only families. Deliberately narrow: `maxPositionsExcludeHold` (a Risk-page item that
// only decides whether held positions count toward Max positions) must stay offered.
const EXCLUDED_KEY_PATTERNS = Object.freeze([
  /skim/i,               // profit skimmer: autoSkim*, skim destination, …
  /^flowGuard/i,         // flowGuardMode, flowGuardShadowMode, flow-guard params
  /hands_?off/i,         // hands-off
  /^hold(_?mode)?$/i,    // the per-position HOLD flag
]);

export function isExcludedSettingKey(key) {
  return EXCLUDED_KEY_PATTERNS.some((re) => re.test(String(key)));
}

const LABEL_VALUE = /^[A-Za-z0-9_.:-]{1,40}$/;

/** A value as it may be served: number / boolean / null / short label, else undefined. */
export function servableSettingValue(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return Number.isFinite(v) ? v : undefined;
  if (typeof v === "string") return LABEL_VALUE.test(v) ? v : undefined;
  return undefined;
}

function plainCheck(check) {
  if (!check || typeof check !== "object") return null;
  const out = {};
  for (const k of ["min", "max", "minExclusive", "maxExclusive", "integer"]) {
    if (Object.prototype.hasOwnProperty.call(check, k)) out[k] = check[k];
  }
  return out;
}

/** A served value in the shape its help entry's kind allows, else undefined. */
export function valueForKind(entry, v) {
  if (v === null || v === undefined) return null; // unset / "off": null reveals nothing
  const base = servableSettingValue(v);
  if (base === undefined) return undefined;
  if (entry.kind === "toggle") return typeof base === "boolean" ? base : undefined;
  if (entry.kind === "number") return typeof base === "number" ? base : undefined;
  if (entry.kind === "choice") return Array.isArray(entry.choices) && entry.choices.includes(base) ? base : undefined;
  return undefined; // an unknown kind serves nothing
}

/** Short fingerprint of the served items' stored values (null when there are none). */
export function configVersion(items) {
  if (!Array.isArray(items) || !items.length) return null;
  const basis = JSON.stringify(items.map((i) => [i.key, i.stored]));
  return createHash("sha256").update(basis, "utf8").digest("hex").slice(0, 16);
}

/**
 * The document served by GET /command/settings.
 * @param cfg        the live config object (settings-menu.js reads it)
 * @param opts.draining    true once the bot is shutting down
 */
export function buildSettingsDoc(cfg, { draining = false } = {}) {
  const items = [];
  for (const key of allMenuKeys(cfg)) {
    if (isExcludedSettingKey(key)) continue;
    const h = settingHelp(key);
    if (!h) continue;
    const item = {
      key,
      page: h.page,
      label: h.label,
      kind: h.kind,
      unit: h.unit ?? "",
      digits: Number.isInteger(h.digits) ? h.digits : null,
      choices: Array.isArray(h.choices) ? [...h.choices] : null,
      nullable: h.nullable === true,
      check: plainCheck(h.check),
      help: String(h.help ?? ""),
      accepts: String(h.accepts ?? ""),
    };
    const value = valueForKind(h, settingValue(key, cfg));
    const stored = valueForKind(h, storedSettingValue(key, cfg));
    item.value = value === undefined ? null : value;
    item.stored = stored === undefined ? null : stored;
    if (value === undefined || stored === undefined) item.hidden = true;
    items.push(item);
  }
  return {
    pages: { ...SETTINGS_PAGES },
    items,
    config_version: configVersion(items),
    draining: draining === true,
  };
}
