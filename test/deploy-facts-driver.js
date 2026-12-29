// Runs deploy_position through the executor of the checkout in argv[2] for the cases in argv[3] (a JSON file)
// and writes what the deploy tool received, or the refusal, to argv[4]. No network: every fetch is stubbed.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Keypair } from "@solana/web3.js";
import bs58 from "bs58";
Object.assign(process.env, { OPENAI_API_KEY: "x", DRY_RUN: "true", PERSIST_BACKEND: "json", WALLET_PRIVATE_KEY: bs58.encode(Keypair.generate().secretKey), RPC_URL: "http://127.0.0.1:9" });
delete process.env.TELEGRAM_BOT_TOKEN;
const root = path.resolve(process.argv[2]);
const load = (f) => import(pathToFileURL(path.join(root, f)));
const { cases, viaModel } = JSON.parse(fs.readFileSync(process.argv[3], "utf8"));
let row = null;
globalThis.fetch = async (url) => {
  if (!String(url).includes("pool-discovery-api")) throw new Error("no network in tests");
  return { ok: true, status: 200, statusText: "OK", headers: new Headers(), json: async () => ({ data: [row] }) };
};
const { config } = await load("config.js");
const ex = await load("tools/executor.js");
const { setSolPriceUsd } = await load("sol-price.js");
const out = [];
let got = null;
ex._setToolForTests("deploy_position", async (args) => { got = { ...args }; return { success: true, dry_run: true }; });
for (const c of cases) {
  row = c.row; got = null;
  setSolPriceUsd(c.solPrice);
  Object.assign(config.screening, c.screening);
  Object.assign(config.management, { deployAmountSol: 0.4 });
  config.risk.maxDeployAmount = 50;
  // viaModel: the arguments a model may still send + the shown candidate's figures as call context
  const facts = c.facts;
  const args = viaModel ? { ...c.args } : { ...c.args, ...facts };
  const res = await ex.executeTool("deploy_position", args, viaModel ? { defaultRange: true, modelCall: { poolFacts: facts } } : { defaultRange: true });
  out.push(got ? { args: got } : { blocked: res.blocked, reason: res.reason });
}
fs.writeFileSync(process.argv[4], JSON.stringify(out));
process.exit(0);
