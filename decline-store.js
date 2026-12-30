/**
 * The screener's memory of declines across a restart (operator, 2026-12-30). AINN-SOL 2026-12-30: NO DEPLOY at 14:36,
 * restart at 14:38, the same pool put to the model again four seconds later, and deployed.
 *
 * screening-declines.json in the data dir (written by the agent process alone): the declined set, the per-pool
 * NO-DEPLOY verdicts, the refusals the model was shown, the pools refused at deploy and the last verdict for the
 * "skipped" messages. Every entry keeps its own time, so each check goes on counting from the decline; the drift
 * checks run on the restored figures as on any other. A copy only: the running process never reads it.
 *
 * A file and not a state_meta singleton or a document store: nobody else writes it, and a kill leaves the old or the
 * new file, never a torn one. Writes run beside the cycle, one at a time, the newest state last.
 */
import { promises as fsp, readFileSync } from "node:fs";
import { dataPath } from "./repo-root.js";
import { REFUSAL_MEMORY_MAX, REFUSAL_MEMORY_MS } from "./screening-skip.js";
import { DEPLOY_REFUSAL_TTL_MS } from "./same-token-pool.js";
import { VERDICT_MAX_AGE_MS } from "./screen-verdict-memo.js";

export const declineFile = () => dataPath("screening-declines.json");

const text = (v) => typeof v === "string" && v !== "";
const figure = (v) => Number.isFinite(v) && v >= 0;
const list = (v) => (Array.isArray(v) ? v.filter((e) => Array.isArray(e) && text(e[0])) : []);

/**
 * What still counts at `now`; anything damaged, too old or from the future is left out. Never throws.
 * → { declined: { fp, at }, verdicts: [[pool, entry]], refusals: [[pool, Map]], marks: [[pool, { at, reason }]], last }
 */
export function readDeclines({ now = Date.now(), cooldownMin = 30, verdictTtlMin = 30, file = declineFile() } = {}) {
  const out = { declined: { fp: null, at: 0 }, verdicts: [], refusals: [], marks: [], last: null };
  let v;
  try { v = JSON.parse(readFileSync(file, "utf8")); } catch { return out; }
  if (!v || typeof v !== "object" || !figure(v.saved_at) || v.saved_at > now) return out; // a clock that was wrong then or is now
  const live = (at, lifeMs) => figure(at) && at <= now && now - at < lifeMs;
  const minutes = (m, least) => Math.max(least, Number(m ?? 30)) * 60_000; // as the checks read their settings
  if (text(v.declined?.fp) && live(v.declined.at, minutes(cooldownMin, 0))) out.declined = { fp: v.declined.fp, at: v.declined.at };
  for (const [pool, e] of list(v.verdicts)) {
    if (live(e?.at, minutes(verdictTtlMin, 1)) && [e.mcap, e.holders, e.fee_tvl].every(figure)) {
      out.verdicts.push([pool, { at: e.at, mcap: e.mcap, holders: e.holders, fee_tvl: e.fee_tvl, name: text(e.name) ? e.name : null }]);
    }
  }
  for (const [pool, seen] of list(v.refusals).slice(-REFUSAL_MEMORY_MAX)) {
    const keys = list(seen).filter(([, at]) => live(at, REFUSAL_MEMORY_MS)).map(([key, at]) => [key, at]);
    if (keys.length) out.refusals.push([pool, new Map(keys)]);
  }
  for (const [pool, e] of list(v.marks)) if (live(e?.at, DEPLOY_REFUSAL_TTL_MS) && text(e.reason)) out.marks.push([pool, { at: e.at, reason: e.reason }]);
  const l = v.last;
  if (live(l?.at, VERDICT_MAX_AGE_MS) && text(l.reason) && Array.isArray(l.names) && l.names.every(text)) {
    out.last = { at: l.at, reason: l.reason, deployed: l.deployed === true, names: l.names, took: l.took && typeof l.took === "object" ? l.took : null };
  }
  return out;
}

/**
 * → save(): write what `state()` holds ({ declined, verdicts: Map, refusals: Map of Maps, marks, last }), soon and
 * without being waited for; calls that come while one waits are one write. Never throws. `save.idle()`: for tests.
 */
export function createDeclineWriter(state, { file = declineFile(), io = fsp, now = Date.now, onError = () => {} } = {}) {
  let queued = false, chain = Promise.resolve();
  const write = async () => {
    queued = false;
    try {
      const s = state();
      const body = JSON.stringify({
        saved_at: now(), declined: s.declined, verdicts: [...s.verdicts],
        refusals: [...s.refusals].map(([pool, seen]) => [pool, [...seen]]), marks: [...s.marks], last: s.last,
      });
      const tmp = `${file}.tmp`;
      const f = await io.open(tmp, "w", 0o600);
      try { await f.writeFile(body); await f.sync(); } finally { await f.close(); }
      await io.rename(tmp, file);
    } catch (e) { try { onError(e); } catch { /* record only */ } }
  };
  const save = () => {
    if (queued) return;
    queued = true;
    chain = chain.then(write);
  };
  save.idle = () => chain;
  return save;
}
