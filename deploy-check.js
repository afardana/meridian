/**
 * deploy-check.js — the candidate block's deploy_check line (2026-12-29). Text only.
 *
 * What the line says is decided by previewDeploy (tools/executor.js) with the functions deploy_position's own
 * check runs. The line marks a candidate; nothing is dropped, and the check at the call stays the authority.
 */
import { tokenTxText } from "./same-token-pool.js";

const money = (n) => (n == null || !Number.isFinite(Number(n)) ? "?" : `$${Math.round(Number(n)).toLocaleString("en-US")}`);
const fixed = (n, d) => (n == null || !Number.isFinite(Number(n)) ? "?" : String(Number(Number(n).toFixed(d))));

export function deployCheckLine(check, now = Date.now()) {
  if (!check) return "deploy_check: not checked (no fresh reading)";
  const age = Math.max(0, Math.round((now - check.at) / 1000));
  if (check.status === "unknown") return `deploy_check: not checked (${check.reason})`;
  if (check.status === "refused") return `deploy_check (${age} s old): WOULD BE REFUSED — ${check.reason}`;
  const r = check.readings || {};
  return `deploy_check (${age} s old): OK | ${[
    `TVL ${money(r.tvl)}${Number(r.minTvl) > 0 ? ` ≥ ${money(r.minTvl)}` : ""}`,
    Number(r.minTx) > 0 ? `${r.tokenTxPerMin != null ? tokenTxText(r.txPerMin, r.tokenTxPerMin) : `tx/min ${fixed(r.txPerMin, 2)}`} ≥ ${fixed(r.minTx, 2)}` : null,
    `free slots ${check.free}`,
    `size ◎${fixed(check.amountSol, 3)}${check.cap ? ` (${check.cap})` : ""}`,
  ].filter(Boolean).join(" | ")}`;
}

/** One sentence for the goal: what the line is, and what cannot be checked ahead. */
export function deployCheckNote({ slippagePct }) {
  return `deploy_check = the executor's own deploy checks, run on a fresh read of the pool just before this message; the executor runs them again at the call. Not checkable ahead: a deploy is also refused when the price moves more than ${slippagePct} % before it lands.`;
}
