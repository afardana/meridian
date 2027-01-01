// token-amount.js — the REAL quantity of a token balance (2026-12-21). Leaf module, pure.
//
// What was wrong. Balances were read as jsonParsed `tokenAmount.uiAmountString ?? uiAmount`. For
// a Token-2022 mint with the ScaledUiAmount extension the RPC multiplies that figure by the
// mint's current multiplier: OPENAI-SOL 2026-12-21 (mint PreweJYE…, decimals 9, multiplier
// 1.4861347) held raw 7,789,511 = 0.007789511 tokens, and the RPC said 0.011576262. swapToken
// turned the UI figure back into raw units (× 10^decimals → 11,576,262), more than the wallet
// held, and Jupiter answered "Insufficient funds" on every attempt of the after-close swap.
//
// The quantity a transaction moves is the RAW integer `tokenAmount.amount`; the real token
// quantity is raw ÷ 10^decimals. For a mint without the extension that equals the UI figure, and
// the conversion below is exact (a decimal string built from the integer, parsed once), so the
// number is the SAME double as Number(uiAmountString) — nothing changes for ordinary mints.

const DIGITS = /^\d+$/;

/** A raw amount (digit string, bigint or non-negative safe integer) as a BigInt, else null. */
export function toRawBigInt(raw) {
  try {
    if (typeof raw === "bigint") return raw >= 0n ? raw : null;
    if (typeof raw === "number") return Number.isSafeInteger(raw) && raw >= 0 ? BigInt(raw) : null;
    if (typeof raw === "string" && DIGITS.test(raw.trim())) return BigInt(raw.trim());
    return null;
  } catch {
    return null;
  }
}

const validDecimals = (d) => Number.isInteger(d) && d >= 0 && d <= 30;

/** raw ÷ 10^decimals as an exact decimal string ("7789511", 9 → "0.007789511"), else null. */
export function rawToDecimalString(raw, decimals) {
  const r = toRawBigInt(raw);
  if (r == null || !validDecimals(decimals)) return null;
  const s = r.toString();
  if (decimals === 0) return s;
  const padded = s.padStart(decimals + 1, "0");
  const whole = padded.slice(0, padded.length - decimals);
  const frac = padded.slice(padded.length - decimals).replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole;
}

/** raw ÷ 10^decimals as a number (the correctly rounded double of the exact value), else null. */
export function rawToNumber(raw, decimals) {
  const s = rawToDecimalString(raw, decimals);
  return s == null ? null : Number(s);
}

/**
 * One jsonParsed `tokenAmount` → { raw: bigint|null, decimals: number|null, ui: number }.
 * `ui` is the RPC's UI figure (scaled by a ScaledUiAmount multiplier when the mint has one) —
 * what the code used before; `raw` / `decimals` are null when the answer carries no usable
 * raw amount (the caller then falls back to `ui`, the old behaviour).
 */
export function parsedTokenQuantity(tokenAmount) {
  const uiRaw = Number(tokenAmount?.uiAmountString ?? tokenAmount?.uiAmount ?? 0);
  const ui = Number.isFinite(uiRaw) ? uiRaw : 0;
  const amount = tokenAmount?.amount;
  const raw = typeof amount === "string" ? toRawBigInt(amount) : null;
  const decimals = validDecimals(tokenAmount?.decimals) ? tokenAmount.decimals : null;
  if (raw == null || decimals == null) return { raw: null, decimals: null, ui };
  return { raw, decimals, ui };
}

/**
 * Sum of several token accounts of ONE mint → { balance, amount_raw, decimals, ui_balance }.
 * `balance` is the real quantity (raw ÷ 10^decimals) when every account carried a raw amount
 * with the same decimals, else the UI sum (old behaviour; `amount_raw` / `decimals` null).
 * `ui_balance` is always the UI sum.
 */
export function sumTokenQuantities(parts) {
  let raw = 0n;
  let decimals = null;
  let rawKnown = true;
  let ui = 0;
  let n = 0;
  for (const p of parts || []) {
    if (!p) continue;
    n++;
    ui += Number.isFinite(p.ui) ? p.ui : 0;
    if (p.raw == null || p.decimals == null || (decimals != null && p.decimals !== decimals)) { rawKnown = false; continue; }
    decimals = p.decimals;
    raw += p.raw;
  }
  if (n === 0) return { balance: 0, amount_raw: null, decimals: null, ui_balance: 0 };
  if (!rawKnown || decimals == null) return { balance: ui, amount_raw: null, decimals: null, ui_balance: ui };
  // one account: the UI figure of an unscaled mint is this same number
  return { balance: rawToNumber(raw, decimals), amount_raw: raw.toString(), decimals, ui_balance: ui };
}

/**
 * Why a wallet token must never be burned or sold: it is, or may be, the NFT that holds a DLMM
 * Pro position or a limit order (decimals 0, raw amount exactly 1) — destroying or selling it
 * loses what it stands for. Another NFT has the same shape and is refused too. null = an
 * ordinary token. `token` = { amount_raw, decimals, balance, usd } (a wallet snapshot row).
 * With unreadable decimals it is refused only when nothing else rules an NFT out: no price, and
 * a quantity that is exactly 1 or unreadable.
 */
export function positionNftReason(token) {
  const raw = toRawBigInt(token?.amount_raw);
  if (raw != null && validDecimals(token.decimals)) {
    return token.decimals === 0 && raw === 1n ? "position or order NFT (or another NFT)" : null;
  }
  if (Number(token?.usd) > 0) return null;
  const quantity = Number(token?.balance ?? token?.amount_raw);
  return Number.isFinite(quantity) && quantity !== 1 ? null : "position or order NFT (or another NFT): decimals unreadable, no price";
}

/** Does the UI figure differ from the real quantity (a scaled-UI mint)? Tolerates float dust. */
export function isScaledUiBalance(balance, uiBalance) {
  const b = Number(balance);
  const u = Number(uiBalance);
  if (!Number.isFinite(b) || !Number.isFinite(u)) return false;
  return Math.abs(u - b) > 1e-9 * Math.max(Math.abs(b), Math.abs(u), 1e-300);
}
