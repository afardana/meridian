// position-cap.js — how many open positions count against risk.maxPositions.
//
// `maxPositionsExcludeHold` (Telegram: "Excl HOLD from Max Pos") leaves held positions out of
// the count. The screener honoured it but the executor's deploy check counted every position,
// so with the toggle on the screener saw free slots the executor then refused. One function for
// every site keeps them in agreement.
export function countPositionsTowardCap(positions, { excludeHold = false, isHeld = () => false } = {}) {
  const list = Array.isArray(positions) ? positions : [];
  if (!excludeHold) return list.length;
  return list.filter((p) => p?.hold_mode !== true && isHeld(p?.position) !== true).length;
}

// A position read that FAILED is not "no positions" (2026-12-21). getMyPositions does not throw
// when its reads fail — it answers { positions: [], error } — so a caller that counts slots or
// looks for a duplicate pool / base token on that list passes vacuously. → null when the result
// is usable, else a short reason safe for a log line or the operator chat (the error text comes
// from the RPC layer: URLs, with their api keys, become "<url>"; addresses are shortened).
const URL_RUN = /\b(?:https?|wss?):\/\/\S+/gi;
const BASE58_RUN = /(?<![1-9A-HJ-NP-Za-km-z])[1-9A-HJ-NP-Za-km-z]{32,44}(?![1-9A-HJ-NP-Za-km-z])/g;
const safeReason = (text) => String(text ?? "")
  .replace(URL_RUN, "<url>")
  .replace(BASE58_RUN, (m) => `${m.slice(0, 4)}…${m.slice(-4)}`)
  .replace(/\s+/g, " ").trim().slice(0, 160);

export function positionReadProblem(result) {
  if (!result || typeof result !== "object") return "no result";
  if (result.error) return safeReason(typeof result.error === "string" ? result.error : result.error?.message ?? "read failed") || "read failed";
  if (!Array.isArray(result.positions)) return "position list missing";
  return null;
}
