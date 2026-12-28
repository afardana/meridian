// The two hooks of the real swapToken that the run-up entry relies on (tools/wallet.js, 2026-12-28), with
// a fake Jupiter: the order is judged before signing, the signature is handed over before sending.
import { test } from "node:test";
import assert from "node:assert/strict";
import bs58 from "bs58";
import { Keypair, SystemProgram, TransactionMessage, VersionedTransaction } from "@solana/web3.js";

const me = Keypair.generate(), maker = Keypair.generate();
Object.assign(process.env, { PERSIST_BACKEND: "json", RPC_URL: "http://127.0.0.1:9", DRY_RUN: "false", TELEGRAM_BOT_TOKEN: "", WALLET_PRIVATE_KEY: bs58.encode(me.secretKey) });
const { swapToken } = await import("../tools/wallet.js");
const SOL = "So11111111111111111111111111111111111111112", MINT = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";

async function swap(payer, hooks) {
  const seq = [], out = { seq };
  const msg = new TransactionMessage({ payerKey: payer.publicKey, recentBlockhash: maker.publicKey.toBase58(), instructions: [SystemProgram.transfer({ fromPubkey: me.publicKey, toPubkey: maker.publicKey, lamports: 1 })] });
  const tx = new VersionedTransaction(msg.compileToV0Message());
  globalThis.fetch = async (url, init) => {
    url = String(url);
    if (url.includes("/order")) { seq.push("order"); out.url = url; return Response.json({ transaction: Buffer.from(tx.serialize()).toString("base64"), requestId: "r", outAmount: "123" }); }
    if (url.includes("/execute")) { seq.push("execute"); out.sent = bs58.encode(VersionedTransaction.deserialize(Buffer.from(JSON.parse(init.body).signedTransaction, "base64")).signatures[0]); return Response.json({ status: "Failed", code: 1 }); }
    throw new Error("no network in tests");
  };
  out.res = await swapToken({ input_mint: SOL, output_mint: MINT, amount: 0.08, slippage_bps: 300, ...hooks(seq) });
  return out;
}
const both = (over = {}) => (seq) => ({
  before_sign: (o) => { seq.push(`before ${o.out_amount}`); return over.refuse ?? null; },
  on_signed: (sig) => { seq.push(`signed ${sig}`); if (over.fail) throw new Error("disk full"); },
});

test("order → judged → signed → handed over → sent, with the signature that is sent", async () => {
  const r = await swap(me, both());
  assert.deepEqual(r.seq, ["order", "before 123", `signed ${r.sent}`, "execute"]);
});
test("a refused order is not signed; a record that cannot be written stops the send", async () => {
  const no = await swap(me, both({ refuse: "too dear" }));
  assert.deepEqual(no.seq, ["order", "before 123"]); assert.match(no.res.error, /refused before signing: too dear/);
  const disk = await swap(me, both({ fail: true }));
  assert.ok(!disk.seq.includes("execute")); assert.match(disk.res.error, /disk full/);
});
test("another fee payer: the hook gets null, so the caller can refuse", async () => {
  assert.deepEqual((await swap(maker, both())).seq.slice(0, 3), ["order", "before 123", "signed null"]);
});
test("own_fee_payer leaves the market-maker router out; other swaps ask as before", async () => {
  assert.equal(new URL((await swap(me, () => ({ own_fee_payer: true }))).url).searchParams.get("excludeRouters"), "jupiterz");
  assert.equal(new URL((await swap(me, () => ({}))).url).searchParams.get("excludeRouters"), null);
});
