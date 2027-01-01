// The only module that imports the DLMM Pro SDK and @solana/kit. Both load on first use, so a bot
// with the feature off (or a wallet without a Pro position) never pays for them.
import { PublicKey, TransactionInstruction } from "@solana/web3.js";
import { rawRpcRequest } from "../../tx-version.js";

export const PRO_PROGRAM_ID = "dPro1D5wiqnGMH8vMDG23jh35btTHoWdyqXjqkqxe8n";
const MAX_KEYS_PER_CALL = 100;

let _loading = null;
/** → { pro, kit }: the two modules. A failed load is not remembered. */
export function loadProSdk() {
  _loading ??= Promise.all([import("@meteora-ag/dlmm-pro-sdk"), import("@solana/kit")])
    .then(([pro, kit]) => ({ pro, kit }))
    .catch((e) => { _loading = null; throw e; });
  return _loading;
}
export const proSdkLoaded = () => _loading !== null;

/** A web3.js Connection, or a function (method, params) → JSON-RPC result, as the latter. */
export function toRequest(rpc) {
  if (typeof rpc === "function") return rpc;
  if (typeof rpc?._rpcRequest === "function") return (method, params) => rawRpcRequest(rpc, method, params);
  throw new TypeError("rpc must be a web3.js Connection or a function (method, params) => result");
}

/**
 * Accounts as the RPC returns them (base64 JSON; null = the node says there is none).
 * → { accounts: Map(address → raw|null), slot, slot_max }. Throws on a failed or malformed answer.
 */
export async function fetchRawAccounts(request, addresses, { minContextSlot = null } = {}) {
  const keys = [...new Set(addresses)];
  const accounts = new Map();
  let slot = null;
  let slotMax = null;
  for (let i = 0; i < keys.length; i += MAX_KEYS_PER_CALL) {
    const chunk = keys.slice(i, i + MAX_KEYS_PER_CALL);
    const res = await request("getMultipleAccounts", [chunk, {
      encoding: "base64", commitment: "confirmed", ...(minContextSlot ? { minContextSlot } : {}),
    }]);
    const s = Number(res?.context?.slot);
    if (!Array.isArray(res?.value) || res.value.length !== chunk.length || !Number.isFinite(s)) {
      throw new Error("getMultipleAccounts: malformed answer");
    }
    chunk.forEach((key, n) => {
      const a = res.value[n];
      // Anything that is not a clean "no account" must not read as one.
      if (a !== null && (typeof a?.owner !== "string" || typeof a?.data?.[0] !== "string")) {
        throw new Error("getMultipleAccounts: malformed account");
      }
      accounts.set(key, a);
    });
    slot = slot === null ? s : Math.min(slot, s);
    slotMax = slotMax === null ? s : Math.max(slotMax, s);
  }
  return { accounts, slot, slot_max: slotMax };
}

/**
 * A Kit RPC over `request`. Account reads are answered from `snapshot` (Map address → raw|null);
 * what is missing there is fetched once and added, so one build works on one view of the chain.
 */
export async function createKitRpc({ request, snapshot = new Map(), slot = 0 }) {
  const { kit } = await loadProSdk();
  const read = async (addresses) => {
    const missing = addresses.filter((a) => !snapshot.has(a));
    if (missing.length) for (const [k, v] of (await fetchRawAccounts(request, missing)).accounts) snapshot.set(k, v);
    return addresses.map((a) => snapshot.get(a));
  };
  return kit.createSolanaRpcFromTransport(async ({ payload }) => {
    const { method, params = [], id } = payload;
    let result;
    if (method === "getAccountInfo") result = { context: { slot }, value: (await read([params[0]]))[0] };
    else if (method === "getMultipleAccounts") result = { context: { slot }, value: await read([...params[0]]) };
    else result = await request(method, params);
    return { jsonrpc: "2.0", id, result };
  });
}

export async function createProClient({ request, snapshot, slot }) {
  const { pro } = await loadProSdk();
  return new pro.DlmmProClient(await createKitRpc({ request, snapshot, slot }));
}

// Kit's AccountRole: bit 0 = writable, bit 1 = signer.
export function toWeb3Instruction(ix) {
  return new TransactionInstruction({
    programId: new PublicKey(ix.programAddress),
    keys: (ix.accounts ?? []).map((a) => {
      if (a.lookupTableAddress) throw new Error("lookup-table accounts cannot go into a legacy transaction");
      return { pubkey: new PublicKey(a.address), isSigner: (a.role & 2) !== 0, isWritable: (a.role & 1) !== 0 };
    }),
    data: Buffer.from(ix.data ?? []),
  });
}
