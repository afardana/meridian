// tx-version.js — reading a wallet transaction whose version is above 0 (2026-11-30). Leaf module.
//
// Every reader asks `getTransaction` with `maxSupportedTransactionVersion: 0`. A version-1
// transaction (seen 2026-11-30: a Jupiter swap signed by the bot wallet) is then refused by the
// RPC node with JSON-RPC error -32015 "Transaction version (1) is not supported by the requesting
// client …". That answer is deterministic: every endpoint gives it, retrying never helps. The
// baseline deposit scan stopped at such a signature for 6 hourly scans and then skipped it
// unclassified.
//
// @solana/web3.js 1.98 cannot take the answer at version 1 either: its response struct only
// accepts `version: 0 | "legacy"` (TransactionVersionStruct), so `getParsedTransaction(…, 1)`
// would fail validation. The higher-version read is therefore a RAW JSON-RPC request
// (`encoding: "jsonParsed"`), whose result carries plain strings (account keys, programIds) where
// web3.js returns PublicKey objects — the baseline classifiers read both (`keyOf`).
//
// Shared by the hourly scan (tools/wallet.js getBaselineDeposits),
// scripts/backfill_baseline_payments.js and (2026-11-30, second step) the readers behind the close
// records: tools/wallet.js fetchSwapTxOutcome, close-audit.js fetchCloseFlows, close-audit-group.js
// fetchGroupFlows, net-cost.js fetchEntryCostTxs. Those keep their version-0 loops byte for byte
// and call `readAfterVersionRefusal` only on the refusal: ONE raw read, no retry loop.
//
// Shape: the raw answer is NOT normalised to web3.js' PublicKey objects. Every function these
// readers call already compares keys as strings (`(k?.pubkey ?? k)?.toString?.()`: walletDeltas,
// swapLandedOutput, the group's keysOf, net-cost's token-account lookup, decodeDlmmActiveBins'
// programId), and every other field they read (balances, token balances with accountIndex / owner /
// mint / uiTokenAmount, logMessages, fee, innerInstructions with base58 `data`, blockTime, slot) is
// the same plain JSON in both shapes. Normalising would need web3.js in leaf modules and would
// change nothing they compute.

/** JSON-RPC server error: transaction version above the requested maxSupportedTransactionVersion. */
export const UNSUPPORTED_TX_VERSION_CODE = -32015;
/** Highest transaction version the scan reads (the raw jsonParsed shape was checked for 1 only). */
export const MAX_SUPPORTED_TX_VERSION = 1;

const VERSION_MSG = /Transaction version \((\d+)\) is not supported/i;

/**
 * Is `err` the RPC's "transaction version not supported" refusal? Pure.
 * @returns {{ version: number|null }|null} the version the node reported, or null for any other error
 */
export function unsupportedTxVersion(err) {
  if (!err) return null;
  const code = Number(err?.rpcCode ?? err?.code);
  const msg = String(err?.message ?? err ?? "");
  const m = msg.match(VERSION_MSG);
  if (code !== UNSUPPORTED_TX_VERSION_CODE && !m) return null;
  const v = m ? Number(m[1]) : NaN;
  return { version: Number.isInteger(v) && v >= 0 ? v : null };
}

/** Params of a raw jsonParsed `getTransaction` request. */
export function getTransactionParams(signature, version, commitment = "confirmed") {
  return [signature, { encoding: "jsonParsed", maxSupportedTransactionVersion: version, commitment }];
}

const isArr = Array.isArray;
const isNum = (v) => typeof v === "number" && Number.isFinite(v);

/**
 * One raw JSON-RPC request on `connection` (web3.js' `_rpcRequest`), without web3.js' response
 * validation. Throws an Error carrying `rpcCode` on an RPC error. Used by tools/rpc.js
 * callRpcMethod and by the readers here, whose answer web3.js cannot validate (a version-1
 * transaction). Lives in this leaf so close-audit.js / net-cost.js need not import tools/rpc.js.
 */
export async function rawRpcRequest(connection, method, params = []) {
  if (typeof connection?._rpcRequest !== "function") {
    throw new Error(`RPC method ${method} is unavailable on this web3.js version`);
  }
  const response = await connection._rpcRequest(method, params);
  if (response?.error) {
    const code = response.error.code != null ? ` (${response.error.code})` : "";
    const error = new Error(`${method}${code}: ${response.error.message || "RPC error"}`);
    error.rpcCode = response.error.code;
    throw error;
  }
  return response?.result;
}

/**
 * Why a RAW jsonParsed transaction cannot be classified reliably, or null when it can. Pure.
 * Checks every field the baseline classifiers read (baseline-classify.js, close-audit.js
 * walletDeltas / isPositionOperation, the deposit branch of getBaselineDeposits): account keys
 * with a string pubkey and a signer flag, one pre/post SOL balance per account key (so accounts
 * loaded from address tables are in the key list — the classifiers index balances by key
 * position), token balances with an in-range account index, owner and mint, the log messages
 * (position operations and limit orders are recognised from them), the fee, the instructions
 * with their programId. Token amounts: the raw `amount` (classifiers, swapLandedOutput) and
 * `uiAmountString` (walletDeltas sums it).
 * `{ innerInstructions: true }` (net-cost.js: decodeDlmmActiveBins reads the DLMM events from the
 * inner instructions) also requires `meta.innerInstructions` as an array of groups whose
 * instructions all carry a programId string. No other reader reads inner instructions.
 */
export function rawParsedTxProblem(tx, { innerInstructions = false } = {}) {
  if (!tx || typeof tx !== "object") return "empty answer";
  const meta = tx.meta;
  if (!meta || typeof meta !== "object") return "no status metadata (meta)";
  const msg = tx.transaction?.message;
  const keys = msg?.accountKeys;
  if (!isArr(keys) || keys.length === 0) return "no account keys";
  if (keys.some((k) => typeof k?.pubkey !== "string" || typeof k?.signer !== "boolean")) return "account keys without a pubkey string and signer flag (not jsonParsed)";
  if (!isArr(msg.instructions)) return "no instructions";
  if (msg.instructions.some((ix) => typeof ix?.programId !== "string")) return "an instruction without a programId";
  for (const f of ["preBalances", "postBalances"]) {
    if (!isArr(meta[f]) || meta[f].some((b) => !isNum(b))) return `${f} missing or not numeric`;
    if (meta[f].length !== keys.length) return `${f} cover ${meta[f].length} accounts but ${keys.length} account keys are listed (address-table accounts missing from the keys?)`;
  }
  const keySet = new Set(keys.map((k) => k.pubkey));
  const loaded = meta.loadedAddresses;
  if (loaded && [...(loaded.writable || []), ...(loaded.readonly || [])].some((a) => !keySet.has(String(a)))) {
    return "an address-table account is not in the account keys";
  }
  for (const f of ["preTokenBalances", "postTokenBalances"]) {
    if (!isArr(meta[f])) return `${f} missing`;
    for (const b of meta[f]) {
      if (!Number.isInteger(b?.accountIndex) || b.accountIndex < 0 || b.accountIndex >= keys.length) return `${f} entry with an account index outside the account keys`;
      if (typeof b.mint !== "string" || typeof b.owner !== "string") return `${f} entry without a mint or owner`;
      if (typeof b.uiTokenAmount?.amount !== "string") return `${f} entry without a raw amount`;
      if (typeof b.uiTokenAmount?.uiAmountString !== "string") return `${f} entry without uiAmountString`;
    }
  }
  if (!isArr(meta.logMessages)) return "no log messages (position operations cannot be told apart)";
  if (!isNum(meta.fee)) return "no fee";
  if (innerInstructions) {
    if (!isArr(meta.innerInstructions)) return "no inner instructions";
    for (const g of meta.innerInstructions) {
      if (!isArr(g?.instructions) || g.instructions.some((ix) => typeof ix?.programId !== "string")) return "an inner instruction without a programId";
    }
  }
  return null;
}

/**
 * After a version-0 read was refused for its version, read the transaction once at the version the
 * node reported (≤ MAX_SUPPORTED_TX_VERSION) with a raw jsonParsed request and check it is
 * complete. `request(method, params)` performs one raw JSON-RPC call and throws an Error carrying
 * `rpcCode` on an RPC error.
 *
 * @returns {Promise<null | { tx: object, version: number } | { tx: null, version: number|null, reason: string, deterministic: boolean, raw?: object }>}
 *   null when `err` is not a version refusal (the caller handles it as before); `deterministic`
 *   = asking again cannot help (version too new, the answer is incomplete). An incomplete answer
 *   is handed back as `raw` (never to be classified — only to see which accounts it names). A
 *   transient failure of the request itself (timeout, 429, all endpoints down) is thrown to the
 *   caller. `innerInstructions` is passed to rawParsedTxProblem.
 */
export async function readHigherVersionTransaction(err, signature, request, { commitment = "confirmed", innerInstructions = false } = {}) {
  const refused = unsupportedTxVersion(err);
  if (!refused) return null;
  const version = refused.version ?? MAX_SUPPORTED_TX_VERSION;
  if (version > MAX_SUPPORTED_TX_VERSION) {
    return { tx: null, version, reason: `transaction version ${version} is newer than the scan reads (max ${MAX_SUPPORTED_TX_VERSION})`, deterministic: true };
  }
  let tx;
  try {
    tx = await request("getTransaction", getTransactionParams(signature, version, commitment));
  } catch (e) {
    const again = unsupportedTxVersion(e);
    if (again) return { tx: null, version: again.version ?? version, reason: `transaction version ${again.version ?? "?"} is not readable even at maxSupportedTransactionVersion ${version}`, deterministic: true };
    throw e;
  }
  if (!tx) return { tx: null, version, reason: `the version-${version} read returned no transaction`, deterministic: false };
  const problem = rawParsedTxProblem(tx, { innerInstructions });
  if (problem) return { tx: null, version, raw: tx, reason: `version-${version} transaction cannot be classified: ${problem}`, deterministic: true };
  return { tx, version };
}

/**
 * readHigherVersionTransaction for a reader that reads once and does not loop on the refusal
 * (the close-record readers): never throws — a transient failure of the raw read comes back as
 * `{ tx: null, reason, deterministic: false }` and the reader treats it like any unreadable
 * transaction (its audit is retried next cycle / the swap falls back to the quote).
 * @returns {Promise<null | { tx, version } | { tx: null, version, reason, deterministic, raw? }>} null = not a version refusal
 */
export async function readAfterVersionRefusal(err, signature, request, opts = {}) {
  const refused = unsupportedTxVersion(err);
  if (!refused) return null;
  try {
    return await readHigherVersionTransaction(err, signature, request, opts);
  } catch (e) {
    return { tx: null, version: refused.version, reason: `version-${refused.version ?? "?"} read failed: ${e?.message ?? e}`, deterministic: false };
  }
}

/**
 * Does a raw answer that could not be classified name any of `addresses` (account keys, plus
 * address-table accounts and token-balance mints when present)? true / false, or null when it
 * cannot tell (no answer, or no readable account keys). A reader may drop an unreadable wallet
 * transaction as unrelated only on `false`.
 */
export function rawTxMentions(raw, addresses) {
  const keys = raw?.transaction?.message?.accountKeys;
  if (!isArr(keys) || keys.length === 0) return null;
  const names = [];
  for (const k of keys) {
    const s = (k?.pubkey ?? k);
    if (typeof s !== "string") return null;
    names.push(s);
  }
  const loaded = raw?.meta?.loadedAddresses;
  for (const a of [...(loaded?.writable || []), ...(loaded?.readonly || [])]) names.push(String(a));
  for (const b of [...(raw?.meta?.preTokenBalances || []), ...(raw?.meta?.postTokenBalances || [])]) if (typeof b?.mint === "string") names.push(b.mint);
  const want = new Set((addresses || []).filter(Boolean).map(String));
  return names.some((n) => want.has(n));
}
