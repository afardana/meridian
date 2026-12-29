// Arguments of a MODEL-issued tool call (2026-12-27). A model may pass only what the tool's schema
// (tools/definitions.js) declares: everything else is an internal option of the bot's own callers
// (`_operator_override`, `hold_override`, `straddle`, `urgent`, `mintOverride`, …). agent.js runs every
// call through sanitizeModelToolArgs before anything reads the arguments; callers inside the bot
// (index.js, settings-menu.js, cli.js) call executeTool directly and are not touched.
import { PublicKey } from "@solana/web3.js";
import { tools } from "./tools/definitions.js";

// Undeclared arguments that are still read from a model on purpose. `tier: "probe"` is the retired
// spelling of conviction="low" (deploy-sizing.js): dropping it would turn that call into a full-size deploy.
const LEGACY_MODEL_ARGS = { deploy_position: ["tier"] };

const SCHEMAS = new Map(tools.map(({ function: f }) => [f.name, f]));
// Read per call: deploy_position's fields depend on the settings (tools/definitions.js).
const allowedOf = (tool, own) => (own ? new Set(Object.keys(own.parameters?.properties ?? {})) : SCHEMAS.has(tool) ? new Set([...Object.keys(SCHEMAS.get(tool).parameters?.properties ?? {}), ...(LEGACY_MODEL_ARGS[tool] ?? [])]) : null);

/**
 * { args, dropped }: a new object with only the arguments a model may pass, and the names left out.
 * A tool without a schema gets no arguments; anything but a plain object becomes {}. Pure.
 * `schemas`: the only definitions that count for this call (the research reads, deploy-research-config.js).
 */
export function sanitizeModelToolArgs(tool, args, schemas = null) {
  if (!args || typeof args !== "object" || Array.isArray(args)) return { args: {}, dropped: [] };
  const allowed = allowedOf(tool, schemas && (schemas.find((t) => t.function.name === tool)?.function ?? {}));
  const out = {};
  const dropped = [];
  for (const key of Object.keys(args)) {
    if (allowed?.has(key)) out[key] = args[key];
    else dropped.push(key);
  }
  return { args: out, dropped };
}

/** A model-written name made safe for a log line or a message. */
export const cleanName = (name) => String(name).replace(/[^\w.-]/g, "?").slice(0, 40);

/** The log line for dropped arguments: names only (model-written, so cleaned and capped), never values. */
export function droppedArgsLogLine(tool, dropped) {
  const names = dropped.slice(0, 10).map(cleanName);
  const more = dropped.length > names.length ? ` (+${dropped.length - names.length} more)` : "";
  return `[TOOL_ARGS] ${tool}: dropped non-schema argument(s) ${names.join(", ")}${more} from a model call`;
}

/** Answers to a deploy_position call without a usable address, per loop; after that the attempt is used. */
export const MAX_DEPLOY_ADDRESS_REFUSALS = 2;

/**
 * Can this value be a pool's address (base58, 32 bytes)? Shape only: whether the pool exists is the
 * executor's check. Strict: surrounding whitespace is refused, never trimmed. Pure.
 */
export function isAddressShaped(value) {
  if (typeof value !== "string" || value.trim() !== value) return false;
  try { return new PublicKey(value).toBase58() === value; } catch { return false; }
}
