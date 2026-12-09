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
 * finite number (a plain decimal string such as "3", which update_config and config.js can
 * leave in user-config.json, is served as the number); choice: one of the item's own choices.
 * Exception (2026-12-09, LLM page): a choice item marked allowCustom (screening / management /
 * chat model) serves its own choices (full model ids, which contain "/") and any stored
 * lower-case provider/model id (servedValueForEntry); such items also carry choice_labels.
 * Unset (null / absent) is served as null for any item. Anything else is withheld: the field
 * becomes null and `value_hidden` / `stored_hidden` says which one, so a later free-text item
 * could not leak a value. A consumer must never write a withheld null back.
 *
 * config_version fingerprints the served items' stored values (not the whole
 * user-config.json, which also holds operator-only settings); a withheld value enters it as a
 * hash of its raw form, so the fingerprint still changes when a withheld value changes.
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
const PLAIN_DECIMAL = /^[-+]?(\d+(\.\d*)?|\.\d+)$/; // the menu's own number syntax (parseMenuInput)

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
  if (entry.kind === "number") {
    if (typeof base === "number") return base;
    if (typeof base === "string" && PLAIN_DECIMAL.test(base) && Number.isFinite(Number(base))) return Number(base);
    return undefined;
  }
  if (entry.kind === "choice") return Array.isArray(entry.choices) && entry.choices.includes(base) ? base : undefined;
  return undefined; // an unknown kind serves nothing
}

// A model id in provider/model form ("claude-cli/claude-opus-5-5", "google/gemini-3.7-flash"):
// lower-case, one or two slashes, ≤ 80 chars. Only for choice items marked allowCustom (the LLM
// page). A slashless string (e.g. a key-shaped value) is withheld.
const MODEL_ID = /^[a-z0-9][a-z0-9._-]*(\/[a-z0-9][a-z0-9._:-]*){1,2}$/;

/**
 * valueForKind, plus the LLM page's choice items: their own choices are model ids with a "/",
 * which the generic label rule refuses, and a stored id outside the choices (a legacy alias,
 * an OpenRouter id, LLM_MODEL from .env) is a legitimate "custom" value.
 */
export function servedValueForEntry(entry, v) {
  if (entry?.kind === "choice" && entry.allowCustom === true && typeof v === "string") {
    if (Array.isArray(entry.choices) && entry.choices.includes(v)) return v;
    return v.length <= 80 && MODEL_ID.test(v) ? v : undefined;
  }
  return valueForKind(entry, v);
}

const sha = (s) => createHash("sha256").update(s, "utf8").digest("hex");

/**
 * Short fingerprint of the served stored values (null when there are none). `rows` are
 * [key, servedStored, rawStored]; a withheld value contributes a hash of its raw form.
 */
export function configVersion(rows) {
  if (!Array.isArray(rows) || !rows.length) return null;
  const basis = rows.map(([key, stored, raw, hidden]) => (hidden ? [key, "withheld", sha(JSON.stringify(raw ?? null) ?? "undefined")] : [key, stored]));
  return sha(JSON.stringify(basis)).slice(0, 16);
}

/**
 * The document served by GET /command/settings.
 * @param cfg        the live config object (settings-menu.js reads it)
 * @param opts.draining    true once the bot is shutting down
 */
export function buildSettingsDoc(cfg, { draining = false } = {}) {
  const items = [];
  const versionRows = [];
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
      choice_labels: h.choiceLabels && typeof h.choiceLabels === "object" ? { ...h.choiceLabels } : null,
      allow_custom: h.allowCustom === true,
      nullable: h.nullable === true,
      check: plainCheck(h.check),
      help: String(h.help ?? ""),
      accepts: String(h.accepts ?? ""),
    };
    const rawStored = storedSettingValue(key, cfg);
    const value = servedValueForEntry(h, settingValue(key, cfg));
    const stored = servedValueForEntry(h, rawStored);
    item.value = value === undefined ? null : value;
    item.stored = stored === undefined ? null : stored;
    if (value === undefined) item.value_hidden = true;
    if (stored === undefined) item.stored_hidden = true;
    items.push(item);
    versionRows.push([key, item.stored, rawStored, stored === undefined]);
  }
  return {
    pages: { ...SETTINGS_PAGES },
    items,
    config_version: configVersion(versionRows),
    draining: draining === true,
  };
}
