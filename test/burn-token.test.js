import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { Keypair, Connection } from "@solana/web3.js";
import { TOKEN_2022_PROGRAM_ID } from "@solana/spl-token";
import bs58 from "bs58";
import path from "node:path";

const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const walletSource = fs.readFileSync(path.join(repoRoot, "tools/wallet.js"), "utf8");
const burnScript = fs.readFileSync(path.join(repoRoot, "scripts/burn_token.js"), "utf8");

assert.match(walletSource, /export async function burnAndCloseTokenAccount\(mintAddress\)/);
assert.match(walletSource, /createBurnCheckedInstruction/);
assert.match(walletSource, /createCloseAccountInstruction/);
assert.match(walletSource, /TOKEN_2022_PROGRAM_ID/);

assert.match(burnScript, /import \{ burnAndCloseTokenAccount \} from "\.\.\/tools\/wallet\.js"/);
assert.match(burnScript, /burnAndCloseTokenAccount\(mint\)/);

// Behaviour: the last barrier under /burn and the script, and under a swap asked for by hand.
const keypair = Keypair.generate();
process.env.OPENAI_API_KEY = "mock-key";
process.env.PERSIST_BACKEND = "json";
process.env.DRY_RUN = "false";
process.env.RPC_URL = "http://127.0.0.1:1";
process.env.WALLET_PRIVATE_KEY = bs58.encode(keypair.secretKey);

const { burnAndCloseTokenAccount, swapToken } = await import("../tools/wallet.js");
const { closedAccounts } = await import("../ata-close-ledger.js");

let amount, sends = 0;
const proto = Connection.prototype;
proto.getAccountInfo = async () => ({ owner: TOKEN_2022_PROGRAM_ID, lamports: 1, data: Buffer.alloc(0) });
proto.getTokenAccountBalance = async () => ({ value: amount });
proto.getParsedAccountInfo = async () => ({ value: { data: { parsed: { info: { decimals: amount.decimals } } } } });
proto.getLatestBlockhash = async () => ({ blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 1 });
proto.sendTransaction = async () => "sig" + ++sends;
proto.confirmTransaction = async () => ({ value: { err: null } });

test("burnAndCloseTokenAccount refuses a position / order NFT, also with unreadable decimals", async () => {
  for (const value of [{ amount: "1", decimals: 0, uiAmount: 1 }, { amount: "1" }]) {
    amount = value;
    const r = await burnAndCloseTokenAccount(Keypair.generate().publicKey.toString());
    assert.equal(r.success, false, JSON.stringify(value));
    assert.match(r.reason, /NFT/);
    assert.equal(sends, 0);
  }
});

test("burnAndCloseTokenAccount burns ordinary tokens as before", async () => {
  for (const value of [{ amount: "1", decimals: 6 }, { amount: "5", decimals: 0 }, { amount: "0", decimals: 0 }]) {
    closedAccounts.clear();
    amount = value;
    const before = sends;
    const r = await burnAndCloseTokenAccount(Keypair.generate().publicKey.toString());
    assert.equal(r.success, true, JSON.stringify(value));
    assert.equal(sends, before + 1);
  }
});

test("swapToken refuses to sell one unit of a 0-decimals mint, before any order is asked", async () => {
  amount = { decimals: 0 };
  let asked = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => { asked++; throw new Error("no network in this test"); };
  try {
    const r = await swapToken({ input_mint: Keypair.generate().publicKey.toString(), output_mint: "SOL", amount: 1 });
    assert.equal(r.success, false);
    assert.match(r.error, /NFT/);
    assert.equal(asked, 0);
  } finally { globalThis.fetch = realFetch; }
});
