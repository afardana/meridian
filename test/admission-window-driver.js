// Runs the real candidate fetch of the checkout in argv[2] over the universes in argv[3] (JSON) and writes to
// argv[4] everything admission and the opportunity poll derive from them. No network.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Keypair } from "@solana/web3.js";
import bs58 from "bs58";
Object.assign(process.env, { OPENAI_API_KEY: "x", DRY_RUN: "true", PERSIST_BACKEND: "json", WALLET_PRIVATE_KEY: bs58.encode(Keypair.generate().secretKey), RPC_URL: "http://127.0.0.1:9" });
delete process.env.TELEGRAM_BOT_TOKEN;
const root = path.resolve(process.argv[2]);
const load = (f) => import(pathToFileURL(path.join(root, f)));
const { now, universes } = JSON.parse(fs.readFileSync(process.argv[3], "utf8"));
Date.now = () => now;
let U = null;
const requests = [];
globalThis.fetch = async (url) => {
  const u = decodeURIComponent(String(url));
  if (!u.includes("pool-discovery-api")) throw new Error("no network in tests");
  requests.push(u.replace(/created_at[<>]=\d+/g, "created_at"));
  const one = /filter_by=pool_address=(\w+)/.exec(u)?.[1];
  const hour = u.includes("timeframe=1h") || u.includes("timeframe=5m");
  let data;
  if (one) data = U.pools.filter((p) => p.pool_address === one).map((p) => ({ ...p, ...(hour ? U.hour[one] : {}) }));
  else if (u.includes("filter_by=pool_type=dlmm")) data = U.top.map((a) => U.pools.find((p) => p.pool_address === a)); // Top Performers, 24h
  else if (hour) data = U.envelope.map((a) => ({ ...U.pools.find((p) => p.pool_address === a), ...U.hour[a] }));
  else data = U.steady.map((a) => U.pools.find((p) => p.pool_address === a));
  return { ok: true, status: 200, statusText: "OK", headers: new Headers(), json: async () => ({ data: structuredClone(data) }) };
};
const { config } = await load("config.js");
const scr = await load("tools/screening.js");
const same = await load("same-token-pool.js");
const logs = [];
console.log = console.error = (...a) => logs.push(a.join(" "));
const out = [];
for (U of universes) {
  Object.assign(config.screening, U.screening);
  const r = await scr.getTopCandidates({ limit: 10 });
  const degen = (p) => scr.degenScore(p, config.opportunity);
  const score = (c) => same.tokenBestScore(c, degen);
  const sorted = [...r.candidates].sort((a, b) => score(b) - score(a)); // the opportunity poll's order and bar
  const trigger = sorted.find((c) => score(c) >= config.opportunity.minScore)?.pool ?? null;
  out.push({ r, degen: r.candidates.map(degen), best: r.candidates.map(score), trigger, text: r.candidates.map((c) => same.tokenScoreText(c, degen)) });
}
const dropLabel = (k, v) => (k === "metrics_window" ? undefined : v);
fs.writeFileSync(process.argv[4], JSON.stringify({ out, requests, funnel: logs.filter((l) => /funnel\[rank\]|DEGEN_LANE|TOP_PERFORMERS|SCOUT|POOL_FEE/.test(l)).map((l) => l.replace(/^\[[^\]]+\] /, "")) }, dropLabel));
process.exit(0);
